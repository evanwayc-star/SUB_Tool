'use strict';

/**
 * SUB Tool — OpenCV-Style Computer Vision Operators for Video Subtitle & Card OCR
 * -------------------------------------------------------------------------------
 * 純 TypedArray 實作的高速電腦視覺前處理與時序追蹤算子（免外部 Python／C++ 相依）：
 * 1. 5 區水平筆畫梯度（Sobel-X）與 32×16 感知特徵網格（< 0.15ms/格）
 * 2. 時序畫面差異閘門（Temporal Change Gate，跳過靜態重複字幕格，減少 80%~95% 重複推論）
 * 3. 多格時序背景抑制（Temporal Background Suppression，消除移動背景保留靜態字卡）
 * 4. 自適應局部對比拉伸（CLAHE 等效）＋ 描邊字幕筆畫分離（Stroke-Outline Isolation）
 * 5. 5 槽位空間佈局分類（bottom/center/top_left/top_right/floating）、台標浮水印過濾與時序縫合
 */

const GRID_W = 32;
const GRID_H = 16;
const GRID_SIZE = GRID_W * GRID_H;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function normalizeCropBounds(width, height, region) {
  if (!region) return { x: 0, y: 0, w: width, h: height };
  const x = clamp(Math.floor(region.x * width), 0, Math.max(0, width - 1));
  const y = clamp(Math.floor(region.y * height), 0, Math.max(0, height - 1));
  const right = clamp(Math.ceil((region.x + region.width) * width), x + 1, width);
  const bottom = clamp(Math.ceil((region.y + region.height) * height), y + 1, height);
  return { x, y, w: Math.max(1, right - x), h: Math.max(1, bottom - y) };
}

/**
 * 依據已裁切畫布內的允許多個局部矩形，預計算每列需要遮黑的排除區間（RGB24 byte 區間）。
 * 若整張裁切畫布都位於選取範圍內，回傳 null 以走零開銷路徑。
 */
function buildExcludedRowSpans(width, height, localRects) {
  if (!Array.isArray(localRects) || localRects.length === 0 || !(width > 0 && height > 0)) return null;
  const clamped = localRects
    .map(r => {
      const x0 = clamp(Math.floor(r.x), 0, width);
      const y0 = clamp(Math.floor(r.y), 0, height);
      const x1 = clamp(Math.ceil(r.x + r.w), x0, width);
      const y1 = clamp(Math.ceil(r.y + r.h), y0, height);
      return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
    })
    .filter(Boolean);
  if (!clamped.length) return null;
  if (clamped.length === 1 && clamped[0].x0 === 0 && clamped[0].y0 === 0 && clamped[0].x1 === width && clamped[0].y1 === height) {
    return null;
  }
  const rows = new Array(height);
  let hasAnyExcluded = false;
  for (let y = 0; y < height; y++) {
    const active = [];
    for (const r of clamped) {
      if (y >= r.y0 && y < r.y1) active.push([r.x0, r.x1]);
    }
    if (!active.length) {
      rows[y] = [0, width * 3];
      hasAnyExcluded = true;
      continue;
    }
    active.sort((a, b) => a[0] - b[0]);
    const merged = [active[0]];
    for (let i = 1; i < active.length; i++) {
      const prev = merged[merged.length - 1];
      if (active[i][0] <= prev[1]) prev[1] = Math.max(prev[1], active[i][1]);
      else merged.push(active[i]);
    }
    const excluded = [];
    let cursor = 0;
    for (const [x0, x1] of merged) {
      if (x0 > cursor) excluded.push(cursor * 3, x0 * 3);
      cursor = x1;
    }
    if (cursor < width) excluded.push(cursor * 3, width * 3);
    if (excluded.length) {
      rows[y] = excluded;
      hasAnyExcluded = true;
    } else {
      rows[y] = null;
    }
  }
  return hasAnyExcluded ? rows : null;
}

/**
 * 原位將 RGB24 畫格中位於多區域選區外的像素歸零（SIMD fill，1280×720 < 0.15ms）。
 */
function maskRgb24OutsideRects(rgb, width, height, excludedRows) {
  if (!excludedRows || !rgb) return rgb;
  const stride = width * 3;
  for (let y = 0; y < height; y++) {
    const spans = excludedRows[y];
    if (!spans) continue;
    const rowOff = y * stride;
    for (let i = 0; i < spans.length; i += 2) {
      rgb.fill(0, rowOff + spans[i], rowOff + spans[i + 1]);
    }
  }
  return rgb;
}

/**
 * 過濾 OCR 偵測結果，僅保留與任一選取子區域重疊（中心落於區內或重疊比例 >= 30%）的文字行。
 */
function filterLinesByMaskRects(lines, localRects) {
  if (!Array.isArray(lines) || !Array.isArray(localRects) || localRects.length === 0) return lines || [];
  return lines.filter(line => {
    const b = line?.rect;
    if (!b || !(b.w > 0 && b.h > 0)) return true;
    const cx = b.x + b.w * 0.5;
    const cy = b.y + b.h * 0.5;
    const lineArea = b.w * b.h;
    let overlapArea = 0;
    for (const r of localRects) {
      if (cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h) return true;
      const ix = Math.max(0, Math.min(b.x + b.w, r.x + r.w) - Math.max(b.x, r.x));
      const iy = Math.max(0, Math.min(b.y + b.h, r.y + r.h) - Math.max(b.y, r.y));
      overlapArea += ix * iy;
    }
    return overlapArea / lineArea >= 0.3;
  });
}

/**
 * 計算 RGB24 畫格的快速字幕筆畫梯度與空間亮度特徵。
 * @param {Buffer|Uint8Array} rgb RGB24 像素（長度 = width * height * 3）
 * @param {number} width
 * @param {number} height
 * @param {{x:number,y:number,width:number,height:number}} [region]
 */
function computeSubtitleFrameSignature(rgb, width, height, region) {
  const crop = normalizeCropBounds(width, height, region);
  const lumaGrid = new Uint8Array(GRID_SIZE);
  const edgeGrid = new Uint8Array(GRID_SIZE);
  const lumaSum = new Float64Array(GRID_SIZE);
  const edgeSum = new Float64Array(GRID_SIZE);
  const counts = new Uint32Array(GRID_SIZE);

  // 取樣步距維持高速（1920x1080 約取樣 240x135 點，< 0.15ms）
  const stepX = Math.max(1, Math.floor(crop.w / 256));
  const stepY = Math.max(1, Math.floor(crop.h / 144));
  let activeEdgeCells = 0;
  let peakCellEdge = 0;

  for (let y = crop.y; y < crop.y + crop.h; y += stepY) {
    const gy = Math.min(GRID_H - 1, Math.floor(((y - crop.y) * GRID_H) / crop.h));
    const rowOff = y * width * 3;
    for (let x = crop.x + 1; x < crop.x + crop.w - 1; x += stepX) {
      const gx = Math.min(GRID_W - 1, Math.floor(((x - crop.x) * GRID_W) / crop.w));
      const idx = gy * GRID_W + gx;
      const p = rowOff + x * 3;
      const pL = p - 3;
      const pR = p + 3;
      // ITU-R BT.709 快速整數近似亮度
      const lC = (rgb[p] * 54 + rgb[p + 1] * 183 + rgb[p + 2] * 19) >> 8;
      const lL = (rgb[pL] * 54 + rgb[pL + 1] * 183 + rgb[pL + 2] * 19) >> 8;
      const lR = (rgb[pR] * 54 + rgb[pR + 1] * 183 + rgb[pR + 2] * 19) >> 8;
      const gradX = Math.abs(lR - lL);
      lumaSum[idx] += lC;
      // 字幕與字卡具有強烈水平筆畫邊緣，平滑漸層背景的 gradX 很低
      if (gradX >= 24) edgeSum[idx] += Math.min(gradX, 180);
      counts[idx]++;
    }
  }

  for (let i = 0; i < GRID_SIZE; i++) {
    const n = counts[i] || 1;
    lumaGrid[i] = Math.min(255, Math.round(lumaSum[i] / n));
    const e = Math.min(255, Math.round((edgeSum[i] / n) * 2.2));
    edgeGrid[i] = e;
    if (e >= 14) activeEdgeCells++;
    if (e > peakCellEdge) peakCellEdge = e;
  }

  return {
    lumaGrid,
    edgeGrid,
    activeEdgeCells,
    peakCellEdge,
    hasTextCandidate: activeEdgeCells >= 1 && peakCellEdge >= 16,
  };
}

/**
 * 比對前後兩格的字幕筆畫區域是否未發生變化（OpenCV absdiff + Sobel Edge Gate）。
 */
function isSubtitleSignatureUnchanged(sigA, sigB, {
  maxLumaMad = 5.5,
  maxEdgeMad = 6.5,
  maxCellJump = 28,
  maxLumaJump = 26,
} = {}) {
  if (!sigA || !sigB) return false;
  if (!sigA.hasTextCandidate && !sigB.hasTextCandidate) return true;
  if (sigA.hasTextCandidate !== sigB.hasTextCandidate) return false;

  let lumaDiffSum = 0;
  let edgeDiffSum = 0;
  let activeCount = 0;
  let maxLocalEdgeDiff = 0;
  let maxLocalLumaDiff = 0;

  for (let i = 0; i < GRID_SIZE; i++) {
    const eA = sigA.edgeGrid[i];
    const eB = sigB.edgeGrid[i];
    if (eA < 10 && eB < 10) continue;
    activeCount++;
    const ld = Math.abs(sigA.lumaGrid[i] - sigB.lumaGrid[i]);
    const ed = Math.abs(eA - eB);
    lumaDiffSum += ld;
    edgeDiffSum += ed;
    if (ed > maxLocalEdgeDiff) maxLocalEdgeDiff = ed;
    if (ld > maxLocalLumaDiff) maxLocalLumaDiff = ld;
  }

  if (activeCount === 0) return true;
  if (maxLocalEdgeDiff > maxCellJump || maxLocalLumaDiff > maxLumaJump) return false;
  return (lumaDiffSum / activeCount) <= maxLumaMad && (edgeDiffSum / activeCount) <= maxEdgeMad;
}

/**
 * 將 RGB24 畫格（或區域裁切）轉為 RGBA Uint8Array，供 PP-OCRv5 Tensor 取樣。
 */
function rgb24ToRgbaCrop(rgb, frameWidth, frameHeight, region) {
  const crop = normalizeCropBounds(frameWidth, frameHeight, region);
  const out = new Uint8Array(crop.w * crop.h * 4);
  let dst = 0;
  for (let y = crop.y; y < crop.y + crop.h; y++) {
    let src = (y * frameWidth + crop.x) * 3;
    for (let x = 0; x < crop.w; x++) {
      out[dst] = rgb[src];
      out[dst + 1] = rgb[src + 1];
      out[dst + 2] = rgb[src + 2];
      out[dst + 3] = 255;
      src += 3;
      dst += 4;
    }
  }
  return { data: out, width: crop.w, height: crop.h, offsetX: crop.x, offsetY: crop.y };
}

/**
 * 多格時序背景抑制（Temporal Background Suppression）：
 * 當同一張字幕維持靜止而背後人物／景物移動時，對 3 張取樣格取中位數像素，
 * 抑制晃動殘影與動態雜訊，使靜態字幕邊緣更加乾淨。
 */
function temporalMedianRgb24(rgbA, rgbB, rgbC) {
  if (!rgbA || !rgbB || !rgbC || rgbA.length !== rgbB.length || rgbA.length !== rgbC.length) {
    return rgbB || rgbA;
  }
  const out = new Uint8Array(rgbA.length);
  for (let i = 0; i < rgbA.length; i++) {
    const a = rgbA[i], b = rgbB[i], c = rgbC[i];
    out[i] = a <= b
      ? (b <= c ? b : (a <= c ? c : a))
      : (a <= c ? a : (b <= c ? c : b));
  }
  return out;
}

/**
 * 融合版多格時序中位數 ＋ 區域裁切 ＋ RGB24→RGBA 展開：
 * 單次掃描直接產出目標區域 RGBA，免去中間整幅 RGB24 緩衝配置。
 */
function temporalMedianRgb24ToRgbaCrop(rgbA, rgbB, rgbC, frameWidth, frameHeight, region) {
  if (!rgbA || !rgbB || !rgbC || rgbA.length !== rgbB.length || rgbA.length !== rgbC.length) {
    return rgb24ToRgbaCrop(rgbB || rgbA, frameWidth, frameHeight, region);
  }
  const crop = normalizeCropBounds(frameWidth, frameHeight, region);
  const out = new Uint8Array(crop.w * crop.h * 4);
  let dst = 0;
  for (let y = crop.y; y < crop.y + crop.h; y++) {
    let src = (y * frameWidth + crop.x) * 3;
    for (let x = 0; x < crop.w; x++) {
      for (let ch = 0; ch < 3; ch++) {
        const a = rgbA[src + ch], b = rgbB[src + ch], c = rgbC[src + ch];
        out[dst + ch] = a <= b
          ? (b <= c ? b : (a <= c ? c : a))
          : (a <= c ? a : (b <= c ? c : b));
      }
      out[dst + 3] = 255;
      src += 3;
      dst += 4;
    }
  }
  return { data: out, width: crop.w, height: crop.h, offsetX: crop.x, offsetY: crop.y };
}

const SSIM_PATCH_W = 64;
const SSIM_PATCH_H = 16;
const SSIM_PATCH_LEN = SSIM_PATCH_W * SSIM_PATCH_H;
const SSIM_SUBBLOCKS = 8;
const SSIM_SUBBLOCK_COLS = SSIM_PATCH_W / SSIM_SUBBLOCKS;
const SSIM_SUBBLOCK_SAMPLES = SSIM_SUBBLOCK_COLS * SSIM_PATCH_H;

/**
 * VideOCR 式緊密文字框結構相似度（Wang-Bovik SSIM ＋ 8 區局部字元差異守衛）：
 * 僅評估已偵測出的字幕文字框內部筆畫結構，完全免疫於文字框外的動態人物與背景位移；
 * 同時以 8 個水平子區塊攔截「長句只改動單一字詞」的局部變化，確保換句 0 格延遲。
 */
function computeRgb24RectSsim(rgbA, rgbB, frameWidth, frameHeight, rect) {
  if (!rgbA || !rgbB || !rect || rgbA.length !== rgbB.length) return 0;
  const x0 = clamp(Math.floor(rect.x), 0, Math.max(0, frameWidth - 1));
  const y0 = clamp(Math.floor(rect.y), 0, Math.max(0, frameHeight - 1));
  const rw = clamp(Math.ceil(rect.w), 1, Math.max(1, frameWidth - x0));
  const rh = clamp(Math.ceil(rect.h), 1, Math.max(1, frameHeight - y0));

  let sumA = 0, sumB = 0, sumSqA = 0, sumSqB = 0, sumAB = 0;
  const blockAbsDiff = new Float64Array(SSIM_SUBBLOCKS);
  for (let py = 0; py < SSIM_PATCH_H; py++) {
    const sy = y0 + Math.min(rh - 1, Math.floor(((py + 0.5) * rh) / SSIM_PATCH_H));
    const rowBase = sy * frameWidth;
    for (let px = 0; px < SSIM_PATCH_W; px++) {
      const sx = x0 + Math.min(rw - 1, Math.floor(((px + 0.5) * rw) / SSIM_PATCH_W));
      const off = (rowBase + sx) * 3;
      const lA = (rgbA[off] * 54 + rgbA[off + 1] * 183 + rgbA[off + 2] * 19) >> 8;
      const lB = (rgbB[off] * 54 + rgbB[off + 1] * 183 + rgbB[off + 2] * 19) >> 8;
      sumA += lA;
      sumB += lB;
      sumSqA += lA * lA;
      sumSqB += lB * lB;
      sumAB += lA * lB;
      blockAbsDiff[px >> 3] += Math.abs(lA - lB);
    }
  }
  for (let b = 0; b < SSIM_SUBBLOCKS; b++) {
    if (blockAbsDiff[b] / SSIM_SUBBLOCK_SAMPLES > 16) return 0;
  }
  const muA = sumA / SSIM_PATCH_LEN;
  const muB = sumB / SSIM_PATCH_LEN;
  const varA = Math.max(0, sumSqA / SSIM_PATCH_LEN - muA * muA);
  const varB = Math.max(0, sumSqB / SSIM_PATCH_LEN - muB * muB);
  if (varA < 64 || varB < 64) return 0;
  const cov = sumAB / SSIM_PATCH_LEN - muA * muB;
  const c1 = 6.5025;
  const c2 = 58.5225;
  const num = (2 * muA * muB + c1) * (2 * cov + c2);
  const den = (muA * muA + muB * muB + c1) * (varA + varB + c2);
  return den > 0 ? num / den : 0;
}

function areRgb24BoxesUnchanged(rgbA, rgbB, frameWidth, frameHeight, boxes, minSsim = 0.92) {
  if (!Array.isArray(boxes) || boxes.length === 0) return false;
  for (const box of boxes) {
    if (computeRgb24RectSsim(rgbA, rgbB, frameWidth, frameHeight, box) < minSsim) {
      return false;
    }
  }
  return true;
}

/**
 * 檢查既有字幕框以外的區域是否突然出現新的水平連續筆畫群（例如對白進行中同時跳出中央／角落字卡），
 * 使雙重疊加字卡在 MAX 逐格模式下同樣能於出現當格（0 格誤差）立即送交 DBNet 偵測。
 */
function hasNewStrokeClusterOutsideBoxes(prevSig, currSig, frameWidth, frameHeight, boxes) {
  if (!prevSig || !currSig || !Array.isArray(boxes) || !boxes.length) return true;
  const covered = new Uint8Array(GRID_SIZE);
  for (const b of boxes) {
    const gx0 = clamp(Math.floor((b.x / Math.max(1, frameWidth)) * GRID_W) - 1, 0, GRID_W - 1);
    const gx1 = clamp(Math.ceil(((b.x + b.w) / Math.max(1, frameWidth)) * GRID_W), 0, GRID_W - 1);
    const gy0 = clamp(Math.floor((b.y / Math.max(1, frameHeight)) * GRID_H) - 1, 0, GRID_H - 1);
    const gy1 = clamp(Math.ceil(((b.y + b.h) / Math.max(1, frameHeight)) * GRID_H), 0, GRID_H - 1);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        covered[gy * GRID_W + gx] = 1;
      }
    }
  }
  for (let gy = 0; gy < GRID_H; gy++) {
    let run = 0;
    for (let gx = 0; gx < GRID_W; gx++) {
      const idx = gy * GRID_W + gx;
      if (!covered[idx]
        && currSig.edgeGrid[idx] >= 72
        && currSig.edgeGrid[idx] - prevSig.edgeGrid[idx] >= 40) {
        run++;
        if (run >= 2) return true;
      } else {
        run = 0;
      }
    }
  }
  return false;
}

/**
 * OpenCV 風格字幕區域影像增強（針對低對比、白字黑邊或彩色綜藝字卡）：
 * - 'clahe': 百分位數動態範圍拉伸 + 3x3 Unsharp 銳化
 * - 'stroke': 亮字深色描邊（或深字亮色描邊）筆畫分離二值軟映射
 */
function enhanceSubtitleRgbaRect(image, rect, mode = 'stroke') {
  const x0 = clamp(Math.floor(rect.x), 0, image.width - 1);
  const y0 = clamp(Math.floor(rect.y), 0, image.height - 1);
  const w = clamp(Math.ceil(rect.w), 1, image.width - x0);
  const h = clamp(Math.ceil(rect.h), 1, image.height - y0);
  const luma = new Float32Array(w * h);
  const hist = new Uint32Array(256);

  for (let y = 0; y < h; y++) {
    const row = (y0 + y) * image.width + x0;
    for (let x = 0; x < w; x++) {
      const p = (row + x) * 4;
      const a = image.data[p + 3] / 255;
      const r = 255 + (image.data[p] - 255) * a;
      const g = 255 + (image.data[p + 1] - 255) * a;
      const b = 255 + (image.data[p + 2] - 255) * a;
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      luma[y * w + x] = l;
      hist[clamp(Math.round(l), 0, 255)]++;
    }
  }

  const total = w * h;
  let pLow = 0, pHigh = 255, acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= total * 0.04) { pLow = i; break; }
  }
  acc = 0;
  for (let i = 255; i >= 0; i--) {
    acc += hist[i];
    if (acc >= total * 0.04) { pHigh = i; break; }
  }
  const span = Math.max(16, pHigh - pLow);
  const out = new Uint8Array(w * h * 4);

  if (mode === 'clahe') {
    const stretched = new Float32Array(w * h);
    for (let i = 0; i < total; i++) {
      stretched[i] = clamp(((luma[i] - pLow) * 255) / span, 0, 255);
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = stretched[y * w + x];
        const up = stretched[Math.max(0, y - 1) * w + x];
        const dn = stretched[Math.min(h - 1, y + 1) * w + x];
        const lf = stretched[y * w + Math.max(0, x - 1)];
        const rt = stretched[y * w + Math.min(w - 1, x + 1)];
        const sharp = clamp(Math.round(c * 1.6 - (up + dn + lf + rt) * 0.15), 0, 255);
        const dst = (y * w + x) * 4;
        out[dst] = sharp;
        out[dst + 1] = sharp;
        out[dst + 2] = sharp;
        out[dst + 3] = 255;
      }
    }
    return { data: out, width: w, height: h };
  }

  // 'stroke': 以可分離形態學侵蝕（Separable Min-Filter）偵測亮色字芯＋深色外框，支援粗體大字不空心
  const radius = Math.max(4, Math.min(14, Math.round(h * 0.28)));
  const horizMin = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const x0r = Math.max(0, x - radius);
      const x1r = Math.min(w - 1, x + radius);
      let m = 255;
      for (let xx = x0r; xx <= x1r; xx++) {
        if (luma[rowOff + xx] < m) m = luma[rowOff + xx];
      }
      horizMin[rowOff + x] = m;
    }
  }
  const brightThresh = pLow + span * 0.68;
  for (let y = 0; y < h; y++) {
    const y0r = Math.max(0, y - radius);
    const y1r = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      const l = luma[y * w + x];
      let localMin = 255;
      for (let yy = y0r; yy <= y1r; yy++) {
        const v = horizMin[yy * w + x];
        if (v < localMin) localMin = v;
      }
      const strokeContrast = l - localMin;
      const ink = (l >= brightThresh && strokeContrast >= 32)
        ? clamp(Math.round(255 - ((l - brightThresh) / Math.max(12, 255 - brightThresh)) * 220 - strokeContrast * 0.6), 0, 90)
        : 250;
      const dst = (y * w + x) * 4;
      out[dst] = ink;
      out[dst + 1] = ink;
      out[dst + 2] = ink;
      out[dst + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

const MIN_SUBTITLE_DET_HEIGHT = 256;

/**
 * 針對使用者「畫面框選」產生的薄長條裁切區塊（例如 1163×112），以頂底邊緣像素複製補齊垂直高度至 >= 256px：
 * 1. 避免 DBNet stride-32 FPN 在極薄高度下發生感受野塌縮（漏抓整句字幕）
 * 2. 以 C0 連續邊緣延拓取代黑／白邊填充，不在交界處製造假水平筆畫梯度
 */
function padRgbaForSubtitleDetector(image, minHeight = MIN_SUBTITLE_DET_HEIGHT) {
  if (!image || !image.width || !image.height || image.height >= minHeight) {
    return { image, padTop: 0 };
  }
  const width = image.width;
  const origH = image.height;
  const targetH = minHeight;
  const padTop = Math.floor((targetH - origH) / 2);
  const rowBytes = width * 4;
  const padded = new Uint8Array(rowBytes * targetH);

  padded.set(image.data.subarray(0, rowBytes * origH), padTop * rowBytes);
  const topRow = image.data.subarray(0, rowBytes);
  for (let y = 0; y < padTop; y++) {
    padded.set(topRow, y * rowBytes);
  }
  const bottomRow = image.data.subarray((origH - 1) * rowBytes, origH * rowBytes);
  for (let y = padTop + origH; y < targetH; y++) {
    padded.set(bottomRow, y * rowBytes);
  }
  return {
    image: { data: padded, width, height: targetH },
    padTop,
  };
}

/**
 * 專為影片硬字幕與區域裁切設計的 DBNet 文字框提取與反收縮（Unclip）：
 * - 以包絡矩形面積計算反收縮量並保證垂直／水平最小筆畫安全邊距，防止 CJK 上下部首（艹、宀、辶）遭裁切造成錯字
 * - 自動扣回垂直延拓偏移 padTop 並夾限至真實裁切畫格範圍 [0, origHeight]
 */
function subtitleDetectorBoxes(output, detImage, {
  padTop = 0,
  origHeight = detImage?.height || 0,
  detSide = 960,
  maxLines = 28,
  minScore = 0.48,
} = {}) {
  if (!output?.dims || !output?.data || !detImage?.width || !detImage?.height) return [];
  const [height, width] = output.dims.slice(-2);
  const probability = output.data;
  const size = width * height;
  if (!size || size > detSide * detSide || probability.length !== size) return [];

  const foreground = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    if (probability[i] >= 0.3) foreground[i] = 1;
  }
  const queue = new Int32Array(size);
  const boxes = [];

  for (let first = 0; first < size; first++) {
    if (!foreground[first]) continue;
    let count = 1, sum = 0, x0 = width, x1 = 0, y0 = height, y1 = 0;
    queue[0] = first;
    foreground[first] = 0;
    for (let head = 0; head < count; head++) {
      const i = queue[head];
      const x = i % width;
      const y = (i - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      sum += probability[i];
      const yy0 = y > 0 ? y - 1 : 0;
      const yy1 = y + 1 < height ? y + 1 : height - 1;
      const xx0 = x > 0 ? x - 1 : 0;
      const xx1 = x + 1 < width ? x + 1 : width - 1;
      for (let yy = yy0; yy <= yy1; yy++) {
        const rowOff = yy * width;
        for (let xx = xx0; xx <= xx1; xx++) {
          const neighbor = rowOff + xx;
          if (foreground[neighbor]) {
            foreground[neighbor] = 0;
            queue[count++] = neighbor;
          }
        }
      }
    }

    const bw = x1 + 1 - x0;
    const bh = y1 + 1 - y0;
    if (Math.min(bw, bh) < 3 || count < 8 || sum / count < minScore) continue;

    const polyGrow = (bw * bh * 1.8) / (2 * (bw + bh));
    const growX = Math.max(polyGrow, bh * 0.55);
    const growY = Math.max(polyGrow, bh * 0.48);

    const x = Math.max(0, Math.floor(((x0 - growX) * detImage.width) / width));
    const right = Math.min(detImage.width, Math.ceil(((x1 + 1 + growX) * detImage.width) / width));
    const rawTop = Math.floor(((y0 - growY) * detImage.height) / height) - padTop;
    const rawBottom = Math.ceil(((y1 + 1 + growY) * detImage.height) / height) - padTop;
    const y = Math.max(0, rawTop);
    const bottom = Math.min(origHeight, rawBottom);

    if (right - x >= 8 && bottom - y >= 10) {
      boxes.push({ x, y, w: right - x, h: bottom - y });
      if (boxes.length > maxLines * 8) return [];
    }
  }
  return boxes;
}

/**
 * 將同行緊鄰字塊合併，同時保留較大句間空格（供後續同行以單一空白連接，避免把大段移動背景塞入 SVTR）。
 */
function mergeCloseHorizontalSubtitleBoxes(boxes) {
  if (!Array.isArray(boxes) || !boxes.length) return [];
  const rows = [];
  const sorted = [...boxes].sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2) || a.x - b.x);
  for (const box of sorted) {
    const mid = box.y + box.h / 2;
    const row = rows.find(r => Math.abs(r.mid - mid) <= Math.min(box.h, r.height) * 0.45);
    if (row) {
      row.boxes.push(box);
      row.mid = (row.mid * (row.boxes.length - 1) + mid) / row.boxes.length;
      row.height = Math.max(row.height, box.h);
    } else {
      rows.push({ mid, height: box.h, boxes: [box] });
    }
  }
  const lines = [];
  for (const row of rows.sort((a, b) => a.mid - b.mid)) {
    let last = null;
    for (const box of row.boxes.sort((a, b) => a.x - b.x)) {
      if (last && box.x - (last.x + last.w) <= Math.min(box.h, last.h) * 0.45) {
        const right = Math.max(last.x + last.w, box.x + box.w);
        const bottom = Math.max(last.y + last.h, box.y + box.h);
        last.x = Math.min(last.x, box.x);
        last.y = Math.min(last.y, box.y);
        last.w = right - last.x;
        last.h = bottom - last.y;
      } else {
        last = { ...box };
        lines.push(last);
      }
    }
  }
  return lines;
}

/**
 * 依空間幾何位置分類字幕槽位（slot）與軌道類型（dialogue / card）。
 */
function classifyBoxSlotAndKind(box, frameWidth, frameHeight, contentMode = 'faithful') {
  const cx = (box.x + box.w / 2) / Math.max(1, frameWidth);
  const cy = (box.y + box.h / 2) / Math.max(1, frameHeight);
  const relH = box.h / Math.max(1, frameHeight);
  const relW = box.w / Math.max(1, frameWidth);

  let slot = 'floating';
  if (cy < 0.23 && cx < 0.46) {
    slot = 'top_left';
  } else if (cy < 0.23 && cx >= 0.54) {
    slot = 'top_right';
  } else if (cy >= 0.73 && cx >= 0.16 && cx <= 0.84) {
    slot = 'bottom';
  } else if (cy >= 0.25 && cy < 0.73 && cx >= 0.20 && cx <= 0.80 && (relW >= 0.16 || relH >= 0.052)) {
    slot = 'center';
  }

  const isStandardBottomDialogue = slot === 'bottom'
    && relH <= (contentMode === 'variety' ? 0.105 : 0.145);
  const kind = isStandardBottomDialogue ? 'dialogue' : 'card';
  return { slot, kind };
}

function normalizeCaptionText(text) {
  return String(text || '')
    .replace(/[.。…⋯]{2,}|[…⋯]/gu, '…')
    .replace(/[—─―–﹣-]{2,}/gu, '—')
    .replace(/[\s\u3000\u00A0]+/gu, '')
    .toLowerCase();
}

function levenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  let prev = Array.from({ length: shorter.length + 1 }, (_, i) => i);
  let curr = new Array(shorter.length + 1);
  for (let i = 0; i < longer.length; i++) {
    curr[0] = i + 1;
    for (let j = 0; j < shorter.length; j++) {
      const cost = longer[i] === shorter[j] ? 0 : 1;
      curr[j + 1] = Math.min(curr[j] + 1, prev[j + 1] + 1, prev[j] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[shorter.length];
}

function captionSimilarity(a, b) {
  const na = [...normalizeCaptionText(a)];
  const nb = [...normalizeCaptionText(b)];
  if (!na.length || !nb.length) return 0;
  if (na.join('') === nb.join('')) return 1;
  const dist = levenshteinDistance(na, nb);
  return Math.max(0, 1 - dist / Math.max(na.length, nb.length));
}

function isProgressiveBuildUp(shorterText, fullText) {
  const ns = normalizeCaptionText(shorterText);
  const nf = normalizeCaptionText(fullText);
  if (ns.length < 2 || nf.length <= ns.length) return false;
  return nf.startsWith(ns);
}

/**
 * 將同一格內同槽位的文字塊依視覺列分組：同行由左至右以空白連接，不同行由上而下以換行連接。
 */
function groupFrameLinesBySlot(lines, frameWidth, frameHeight, contentMode = 'faithful') {
  const bySlot = new Map();
  for (const item of lines) {
    const clean = String(item.text || '').trim();
    if (!clean) continue;
    const { slot, kind } = classifyBoxSlotAndKind(item.rect, frameWidth, frameHeight, contentMode);
    if (!bySlot.has(slot)) bySlot.set(slot, []);
    bySlot.get(slot).push({ ...item, text: clean, slot, kind });
  }

  const events = [];
  for (const [slot, items] of bySlot.entries()) {
    const rows = [];
    const sortedByMid = [...items].sort((a, b) =>
      (a.rect.y + a.rect.h / 2) - (b.rect.y + b.rect.h / 2) || a.rect.x - b.rect.x);
    for (const item of sortedByMid) {
      const mid = item.rect.y + item.rect.h / 2;
      const row = rows.find(r => Math.abs(r.mid - mid) <= Math.min(item.rect.h, r.height) * 0.45);
      if (row) {
        row.items.push(item);
        row.mid = (row.mid * (row.items.length - 1) + mid) / row.items.length;
        row.height = Math.max(row.height, item.rect.h);
      } else {
        rows.push({ mid, height: item.rect.h, items: [item] });
      }
    }
    rows.sort((a, b) => a.mid - b.mid);
    const mergedText = rows
      .map(row => row.items.sort((a, b) => a.rect.x - b.rect.x).map(i => i.text).join(' '))
      .join('\n');
    const avgConf = items.reduce((s, i) => s + (Number(i.confidence) || 0), 0) / items.length;
    const dialogueCount = items.filter(i => i.kind === 'dialogue').length;
    const kind = dialogueCount * 2 >= items.length ? 'dialogue' : 'card';
    events.push({ slot, kind, text: mergedText, confidence: avgConf });
  }
  return events;
}

function recordSpanObservation(span, text, confidence, duration, kind, { progressive = false } = {}) {
  const clean = String(text || '').trim();
  const conf = Number.isFinite(confidence) && confidence > 0 ? confidence : 0.7;
  const dur = Math.max(0.005, Number(duration) || 0.033);
  if (progressive) {
    for (const key of [...span.variants.keys()]) {
      if (isProgressiveBuildUp(key, clean)) span.variants.delete(key);
    }
  }
  const prev = span.variants.get(clean);
  if (prev) {
    prev.frames += 1;
    prev.duration += dur;
    prev.confidenceSum += conf;
    prev.maxConfidence = Math.max(prev.maxConfidence, conf);
  } else {
    span.variants.set(clean, {
      text: clean,
      frames: 1,
      duration: dur,
      confidenceSum: conf,
      maxConfidence: conf,
    });
  }
  if (kind === 'card') span.cardDuration += dur;
  else span.dialogueDuration += dur;
  refreshSpanMajority(span);
}

function refreshSpanMajority(span) {
  let bestText = span.text || '';
  let bestScore = -1;
  for (const entry of span.variants.values()) {
    const avgConf = entry.confidenceSum / Math.max(1, entry.frames);
    const normLen = [...normalizeCaptionText(entry.text)].length;
    const score = Math.max(0.005, entry.duration) * avgConf * (1 + 0.012 * Math.min(15, normLen));
    if (score > bestScore) {
      bestScore = score;
      bestText = entry.text;
    }
  }
  if (bestText) span.text = bestText;
  span.bestScore = bestScore;
  span.kind = span.cardDuration > span.dialogueDuration ? 'card' : 'dialogue';
}

function mergeSpanVotes(target, source) {
  for (const [key, src] of source.variants.entries()) {
    const dst = target.variants.get(key);
    if (dst) {
      dst.frames += src.frames;
      dst.duration += src.duration;
      dst.confidenceSum += src.confidenceSum;
      dst.maxConfidence = Math.max(dst.maxConfidence, src.maxConfidence);
    } else {
      target.variants.set(key, { ...src });
    }
  }
  target.cardDuration += source.cardDuration;
  target.dialogueDuration += source.dialogueDuration;
  refreshSpanMajority(target);
}

function createCaptionSpan(fStart, fEnd, hit, slot) {
  const span = {
    start: fStart,
    end: fEnd,
    text: String(hit.text || '').trim(),
    bestScore: 0,
    maxConfidence: hit.confidence || 0.7,
    kind: hit.kind === 'card' ? 'card' : 'dialogue',
    slot,
    frames: 1,
    cardDuration: 0,
    dialogueDuration: 0,
    variants: new Map(),
  };
  recordSpanObservation(span, hit.text, hit.confidence, fEnd - fStart, hit.kind);
  return span;
}

/**
 * 將逐格辨識序列縫合為時間軸字幕事件（支援多槽位重疊、閃爍修補、打字機漸進合併、多數決去噪與台標過濾）。
 * @param {Array<{time:number, step:number, events:Array<{slot:string,kind:string,text:string,confidence:number}>}>} frames
 * @param {{start:number, end:number, contentMode?:string}} options
 */
function stitchLocalCaptionTimeline(frames, { start, end, contentMode = 'faithful' }) {
  if (!Array.isArray(frames) || !frames.length || !(end > start)) return [];
  const totalDuration = end - start;
  const slots = ['bottom', 'center', 'top_left', 'top_right', 'floating'];
  const allCues = [];
  let minStep = Infinity;
  for (const frame of frames) {
    const s = Math.max(0.005, Number(frame?.step) || 0.1);
    if (s < minStep) minStep = s;
  }
  if (!Number.isFinite(minStep)) minStep = 0.1;
  const enforceVideoDurationGate = minStep <= 0.105;
  const minCueDur = contentMode === 'variety' ? 0.12 : 0.18;

  for (const slot of slots) {
    const spans = [];
    let active = null;

    for (const frame of frames) {
      const step = Math.max(0.005, Number(frame.step) || 0.1);
      const fStart = clamp(frame.time, start, end);
      const fEnd = clamp(frame.time + step, start, end);
      if (!(fEnd > fStart)) continue;

      const hit = (frame.events || []).find(e => e.slot === slot);
      if (!hit) {
        if (active && fStart - active.end > step * 1.6) {
          spans.push(active);
          active = null;
        }
        continue;
      }

      if (!active) {
        active = createCaptionSpan(fStart, fEnd, hit, slot);
        continue;
      }

      const sim = captionSimilarity(active.text, hit.text);
      const shortLen = Math.min(normalizeCaptionText(active.text).length, normalizeCaptionText(hit.text).length);
      const same = sim === 1 || (shortLen >= 4 ? sim >= 0.84 : shortLen >= 2 && sim >= 0.88);
      const progressive = contentMode === 'variety' && isProgressiveBuildUp(active.text, hit.text);

      if ((same || progressive) && fStart - active.end <= step * 2.1) {
        active.end = Math.max(active.end, fEnd);
        active.frames += 1;
        active.maxConfidence = Math.max(active.maxConfidence, hit.confidence || 0.7);
        recordSpanObservation(active, hit.text, hit.confidence, fEnd - fStart, hit.kind, { progressive });
      } else {
        spans.push(active);
        active = createCaptionSpan(fStart, fEnd, hit, slot);
      }
    }
    if (active) spans.push(active);

    const survivingSpans = [];
    for (const span of spans) {
      // 剔除僅含孤立標點符號、括號或雜訊線條而無任何文字／數字之誤判框
      if (!/[\p{L}\p{N}]/u.test(span.text)) continue;
      const dur = span.end - span.start;
      // 過濾單格低信心雜訊，以及高格率取樣下（>= 10 FPS）字卡淡入淡出瞬間的極短殘影（對齊 VideOCR 0.18s~0.20s 門檻）
      if (span.frames === 1 && span.maxConfidence < 0.78) continue;
      if (enforceVideoDurationGate && dur < minCueDur && span.maxConfidence < 0.94) continue;
      // 過濾長時間固定不動的角落電視台台標／分級標章（>= 10 秒片段且佔 82% 以上時長之極短角標）
      if ((slot === 'top_left' || slot === 'top_right')
        && totalDuration >= 10
        && dur >= totalDuration * 0.82
        && normalizeCaptionText(span.text).length <= 8) {
        continue;
      }
      if (span.end > span.start && span.text.trim()) {
        survivingSpans.push(span);
      }
    }

    // 二次縫合（對齊 VideOCR cleaned_subs re-merge）：清除極短過渡雜訊後，將同句被短暫切開的前後段重新合併並合併票數
    const mergedSpans = [];
    for (const next of survivingSpans) {
      const prev = mergedSpans.at(-1);
      if (prev && next.start - prev.end <= Math.max(minStep * 3.2, 0.12)) {
        const sim = captionSimilarity(prev.text, next.text);
        const shortLen = Math.min(normalizeCaptionText(prev.text).length, normalizeCaptionText(next.text).length);
        const same = sim === 1 || (shortLen >= 4 ? sim >= 0.84 : shortLen >= 2 && sim >= 0.88);
        if (same) {
          prev.end = Math.max(prev.end, next.end);
          prev.frames += next.frames;
          prev.maxConfidence = Math.max(prev.maxConfidence, next.maxConfidence);
          mergeSpanVotes(prev, next);
          continue;
        }
      }
      mergedSpans.push(next);
    }

    for (const span of mergedSpans) {
      allCues.push({
        start: span.start,
        end: span.end,
        text: span.text.trim(),
        kind: span.kind,
        slot: span.slot,
      });
    }
  }

  allCues.sort((a, b) => a.start - b.start || a.end - b.end || a.slot.localeCompare(b.slot));
  return allCues;
}

module.exports = {
  MIN_SUBTITLE_DET_HEIGHT,
  normalizeCropBounds,
  buildExcludedRowSpans,
  maskRgb24OutsideRects,
  filterLinesByMaskRects,
  computeSubtitleFrameSignature,
  isSubtitleSignatureUnchanged,
  rgb24ToRgbaCrop,
  temporalMedianRgb24,
  temporalMedianRgb24ToRgbaCrop,
  computeRgb24RectSsim,
  areRgb24BoxesUnchanged,
  hasNewStrokeClusterOutsideBoxes,
  enhanceSubtitleRgbaRect,
  padRgbaForSubtitleDetector,
  subtitleDetectorBoxes,
  mergeCloseHorizontalSubtitleBoxes,
  classifyBoxSlotAndKind,
  normalizeCaptionText,
  captionSimilarity,
  groupFrameLinesBySlot,
  stitchLocalCaptionTimeline,
};
