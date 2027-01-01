/* ==============================================================================
   SUB Tool — 播放器安全框與遮幅參考線幾何模型 ("src/preview-guides.js")
   ==============================================================================
   純函式模組：計算播放器預覽專用的安全框、構圖線、遮幅（Aspect Matte）與字幕基準線。
   同時輸出正規化百分比（供 HTML #safeFrame 對齊 _stageRect）與 1920×1080 ASS 繪圖指令
   （供桌面版 mpv 原生視窗疊層），絕不參與正式影片匯出燒錄。
   ============================================================================== */

import { clamp } from './util.js';

/* ASS 虛擬畫布：專案固定基準解析度 (1920x1080)。所有 UI 上的字級、邊界百分比都相對於這個固定尺寸。
   - 確保不論影片片段是 2.35:1 寬銀幕還是 16:9，字幕在預覽與匯出時大小 100% 絕對固定。 */
export const ASS_PLAY_RES = { x: 1920, y: 1080 };
export function assPlayResX(canvasW = ASS_PLAY_RES.x, canvasH = ASS_PLAY_RES.y) {
  const w = Number(canvasW), h = Number(canvasH);
  if (!(w > 0 && h > 0)) return ASS_PLAY_RES.x;
  return Math.max(2, Math.round(ASS_PLAY_RES.y * (w / h)));
}

/* 垂直座標轉換（唯一真理）：
   內部儲存與 ASS／HTML 渲染維持標準畫面百分比（0%=頂端、5%=白框上緣、10%=黃框上緣、50%=中間線、90%=黃框下緣、95%=白框下緣、100%=底端），
   UI 與字幕基準線採用 0%～100% 安全框對齊刻度（無負值）：
     0%=藍框上緣(0%)、10%=白框上緣(5%)、20%=黃框上緣(10%)、50%=中間線(50%)、
     80%=黃框下緣(90%)、90%=白框下緣(95%)、100%=藍框下緣(100%)。
   分段線性、嚴格遞增且中心對稱，確保舊專案字幕位置完全不位移且 0.1% 精度無損往返。 */
export function screenYToSafeFrameY(screenY) {
  const v = Number(screenY);
  if (!Number.isFinite(v)) return 80;
  let safeY;
  if (v <= 10) safeY = v * 2;
  else if (v < 90) safeY = 20 + (v - 10) * 0.75;
  else safeY = 80 + (v - 90) * 2;
  const rounded = Math.round(safeY * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}
export function safeFrameYToScreenY(safeY) {
  const v = Number(safeY);
  if (!Number.isFinite(v)) return 90;
  let screenY;
  if (v <= 20) screenY = v * 0.5;
  else if (v < 80) screenY = 10 + ((v - 20) * 4) / 3;
  else screenY = 90 + (v - 80) * 0.5;
  return Math.round(screenY * 10000) / 10000;
}

export const ASPECT_GUIDE_PRESETS = Object.freeze([
  { id: 'none', label: '無遮幅', ratio: null },
  { id: '2.39:1', label: '2.39:1（寬銀幕院線）', ratio: 2.39 },
  { id: '2.00:1', label: '2.00:1（串流寬銀幕）', ratio: 2.0 },
  { id: '1.85:1', label: '1.85:1（美規院線）', ratio: 1.85 },
  { id: '16:9', label: '16:9（HD 標準）', ratio: 16 / 9 },
  { id: '4:3', label: '4:3（傳統電視／DVD）', ratio: 4 / 3 },
  { id: '1:1', label: '1:1（方形社群）', ratio: 1 },
  { id: '9:16', label: '9:16（直式短影音）', ratio: 9 / 16 },
]);

const VALID_ASPECT_IDS = new Set(ASPECT_GUIDE_PRESETS.map(item => item.id));

export const DEFAULT_PREVIEW_GUIDES = Object.freeze({
  frame100: true,
  actionSafe90: true,
  titleSafe80: true,
  centerCross: true,
  thirdsGrid: false,
  aspectRatio: 'none',
  aspectMask: true,
  subtitleBaseline: false,
  subtitleBaselineY: 80,
  subtitleBaselineCoord: 'safeFrame',
});

export function normalizePreviewGuides(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const aspectRatio = typeof src.aspectRatio === 'string' && VALID_ASPECT_IDS.has(src.aspectRatio)
    ? src.aspectRatio
    : DEFAULT_PREVIEW_GUIDES.aspectRatio;
  const isSafeFrameCoord = src.subtitleBaselineCoord === 'safeFrame';
  const rawY = Number(src.subtitleBaselineY);
  // 舊版預設值 88（畫面百分比）平滑遷移為新版預設 80（安全框比例，貼齊 80% 黃色安全框下緣）
  const migratedLegacyDefault = !isSafeFrameCoord && rawY === 88;
  const subtitleBaselineY = Number.isFinite(rawY) && !migratedLegacyDefault
    ? Math.round(clamp(rawY, 0, 100) * 10) / 10
    : DEFAULT_PREVIEW_GUIDES.subtitleBaselineY;
  return {
    frame100: typeof src.frame100 === 'boolean' ? src.frame100 : DEFAULT_PREVIEW_GUIDES.frame100,
    actionSafe90: typeof src.actionSafe90 === 'boolean' ? src.actionSafe90 : DEFAULT_PREVIEW_GUIDES.actionSafe90,
    titleSafe80: typeof src.titleSafe80 === 'boolean' ? src.titleSafe80 : DEFAULT_PREVIEW_GUIDES.titleSafe80,
    centerCross: typeof src.centerCross === 'boolean' ? src.centerCross : DEFAULT_PREVIEW_GUIDES.centerCross,
    thirdsGrid: typeof src.thirdsGrid === 'boolean' ? src.thirdsGrid : DEFAULT_PREVIEW_GUIDES.thirdsGrid,
    aspectRatio,
    aspectMask: typeof src.aspectMask === 'boolean' ? src.aspectMask : DEFAULT_PREVIEW_GUIDES.aspectMask,
    subtitleBaseline: typeof src.subtitleBaseline === 'boolean' ? src.subtitleBaseline : DEFAULT_PREVIEW_GUIDES.subtitleBaseline,
    subtitleBaselineY,
    subtitleBaselineCoord: 'safeFrame',
  };
}

export function aspectGuidePreset(id) {
  return ASPECT_GUIDE_PRESETS.find(item => item.id === id) || ASPECT_GUIDE_PRESETS[0];
}

/**
 * 計算目標遮幅在目前專案畫布內的正規化矩形（0–100%）。
 * 當目標比例與畫布比例極接近（差距 < 0.3%）時，仍回傳完整邊界但無額外黑遮罩。
 */
export function computeAspectGuideBox(aspectId, canvasWidth = 1920, canvasHeight = 1080) {
  const preset = aspectGuidePreset(aspectId);
  if (!preset.ratio) return null;
  const w = Number(canvasWidth) > 0 ? Number(canvasWidth) : 1920;
  const h = Number(canvasHeight) > 0 ? Number(canvasHeight) : 1080;
  const canvasRatio = w / h;
  const targetRatio = preset.ratio;

  if (Math.abs(canvasRatio - targetRatio) / targetRatio < 0.003) {
    return {
      id: preset.id,
      label: preset.label,
      mode: 'exact',
      leftPct: 0,
      topPct: 0,
      widthPct: 100,
      heightPct: 100,
      barSizePct: 0,
    };
  }

  if (targetRatio > canvasRatio) {
    // 目標更寬扁 → 上下遮幅 (Letterbox)
    const activeHeightPct = clamp((canvasRatio / targetRatio) * 100, 1, 100);
    const barSizePct = (100 - activeHeightPct) / 2;
    return {
      id: preset.id,
      label: preset.label,
      mode: 'letterbox',
      leftPct: 0,
      topPct: barSizePct,
      widthPct: 100,
      heightPct: activeHeightPct,
      barSizePct,
    };
  }

  // 目標更窄高 → 左右遮幅 (Pillarbox)
  const activeWidthPct = clamp((targetRatio / canvasRatio) * 100, 1, 100);
  const barSizePct = (100 - activeWidthPct) / 2;
  return {
    id: preset.id,
    label: preset.label,
    mode: 'pillarbox',
    leftPct: barSizePct,
    topPct: 0,
    widthPct: activeWidthPct,
    heightPct: 100,
    barSizePct,
  };
}

export function describePreviewGuidesSummary(guides, enabled = true) {
  if (!enabled) return '安全框與參考線：關';
  const g = normalizePreviewGuides(guides);
  const parts = [];
  const safeParts = [];
  if (g.frame100) safeParts.push('100%');
  if (g.actionSafe90) safeParts.push('90%');
  if (g.titleSafe80) safeParts.push('80%');
  if (safeParts.length) parts.push(safeParts.join('／'));
  if (g.centerCross) parts.push('中心十字');
  if (g.thirdsGrid) parts.push('三分線');
  if (g.aspectRatio !== 'none') parts.push(`遮幅 ${g.aspectRatio}`);
  if (g.subtitleBaseline) parts.push(`字幕基準 ${g.subtitleBaselineY}%`);
  return parts.length ? `安全框：開（${parts.join('＋')}）` : '安全框：開（尚未勾選參考線項目）';
}

/**
 * 預覽畫面拖曳字幕座標時，於畫面參考線開啟期間對作用中參考線進行柔和磁吸（Alt／Ctrl 旁路）。
 */
export function snapSubtitlePreviewPosition(posX, posY, guides, {
  enabled = false,
  bypass = false,
  thresholdPct = 1.2,
} = {}) {
  const rawX = clamp(Number(posX) || 0, 0, 100);
  const rawY = clamp(Number(posY) || 0, 0, 100);
  if (!enabled || bypass || !(thresholdPct > 0)) {
    return { posX: rawX, posY: rawY, snappedX: false, snappedY: false };
  }
  const g = normalizePreviewGuides(guides);
  const xTargets = [];
  const yTargets = [];
  if (g.centerCross) {
    xTargets.push(50);
    yTargets.push(50);
  }
  if (g.titleSafe80) {
    xTargets.push(10, 90);
    yTargets.push(10, 90);
  }
  if (g.actionSafe90) {
    xTargets.push(5, 95);
    yTargets.push(5, 95);
  }
  if (g.subtitleBaseline) {
    yTargets.push(safeFrameYToScreenY(g.subtitleBaselineY));
  }
  const snapAxis = (val, targets) => {
    let best = val;
    let bestDist = thresholdPct;
    let hit = false;
    for (const target of targets) {
      const dist = Math.abs(val - target);
      if (dist <= bestDist) {
        bestDist = dist;
        best = target;
        hit = true;
      }
    }
    return { value: best, hit };
  };
  const sx = snapAxis(rawX, xTargets);
  const sy = snapAxis(rawY, yTargets);
  return {
    posX: sx.value,
    posY: sy.value,
    snappedX: sx.hit,
    snappedY: sy.hit,
  };
}

function assRectOutline(x0, y0, x1, y1, colorBgr, alphaHex, borderWidth = 2) {
  const left = Math.round(x0);
  const top = Math.round(y0);
  const right = Math.round(x1);
  const bottom = Math.round(y1);
  return `{\\an7\\pos(0,0)\\p1\\1a&HFF&\\3c&H${colorBgr}&\\3a&H${alphaHex}&\\bord${borderWidth}\\shad0}m ${left} ${top} l ${right} ${top} l ${right} ${bottom} l ${left} ${bottom}`;
}

function assFilledRect(x0, y0, x1, y1, colorBgr, alphaHex) {
  const left = Math.round(x0);
  const top = Math.round(y0);
  const right = Math.round(x1);
  const bottom = Math.round(y1);
  if (right <= left || bottom <= top) return null;
  return `{\\an7\\pos(0,0)\\p1\\1c&H${colorBgr}&\\1a&H${alphaHex}&\\bord0\\shad0}m ${left} ${top} l ${right} ${top} l ${right} ${bottom} l ${left} ${bottom}`;
}

/**
 * 產生 mpv ASS 預覽專用 Dialogue 行（映射至目前專案比例的 PlayResX × 1080）。
 * 視窗模式下 100% 藍色畫布邊界常駐，全螢幕播放時隱藏；其餘遮幅、安全框、構圖線與字幕基準線僅在 enabled 為 true 時輸出。
 */
export function buildMpvPreviewGuideEvents({
  guides,
  enabled = true,
  fullscreen = false,
  safeEnd = '9:59:59.99',
  canvasWidth = 1920,
  canvasHeight = 1080,
} = {}) {
  const g = normalizePreviewGuides(guides);
  const W = assPlayResX(canvasWidth, canvasHeight);
  const H = ASS_PLAY_RES.y;
  const lines = [];
  const pushEvent = (layer, body) => {
    if (body) lines.push(`Dialogue: ${layer},0:00:00.00,${safeEnd},Default,subtool_guide,0,0,0,,${body}`);
  };

  if (enabled) {
    const aspect = computeAspectGuideBox(g.aspectRatio, canvasWidth, canvasHeight);
    if (aspect) {
      const ax0 = (aspect.leftPct / 100) * W;
      const ay0 = (aspect.topPct / 100) * H;
      const ax1 = ((aspect.leftPct + aspect.widthPct) / 100) * W;
      const ay1 = ((aspect.topPct + aspect.heightPct) / 100) * H;
      if (g.aspectMask && aspect.barSizePct > 0) {
        if (aspect.mode === 'letterbox') {
          pushEvent(0, assFilledRect(0, 0, W, ay0, '000000', '58'));
          pushEvent(0, assFilledRect(0, ay1, W, H, '000000', '58'));
        } else if (aspect.mode === 'pillarbox') {
          pushEvent(0, assFilledRect(0, 0, ax0, H, '000000', '58'));
          pushEvent(0, assFilledRect(ax1, 0, W, H, '000000', '58'));
        }
      }
      pushEvent(1, assRectOutline(ax0, ay0, ax1, ay1, '8CF038', '38', 2));
    }
  }

  // 100% 藍色畫布外框於視窗模式常駐顯示畫面邊界；全螢幕播放時不顯示藍色外框
  if (!fullscreen) {
    pushEvent(1, assRectOutline(2, 2, W - 2, H - 2, 'FFA300', '00', 2));
  }
  if (!enabled) return lines;

  if (g.actionSafe90) {
    pushEvent(1, assRectOutline(W * 0.05, H * 0.05, W * 0.95, H * 0.95, 'FFFFFF', '77', 1));
  }
  if (g.titleSafe80) {
    pushEvent(1, assRectOutline(W * 0.1, H * 0.1, W * 0.9, H * 0.9, '5ADCF0', '55', 2));
  }
  if (g.thirdsGrid) {
    for (const frac of [1 / 3, 2 / 3]) {
      const vx = Math.round(W * frac);
      const hy = Math.round(H * frac);
      pushEvent(1, assFilledRect(vx - 1, 0, vx + 1, H, 'FFFFFF', 'A4'));
      pushEvent(1, assFilledRect(0, hy - 1, W, hy + 1, 'FFFFFF', 'A4'));
    }
  }
  if (g.centerCross) {
    const cx = Math.round(W * 0.5);
    const cy = Math.round(H * 0.5);
    pushEvent(1, assFilledRect(cx - 1, 0, cx + 1, H, 'FFFFFF', '77'));
    pushEvent(1, assFilledRect(0, cy - 1, W, cy + 1, 'FFFFFF', '77'));
  }
  if (g.subtitleBaseline) {
    const by = Math.round((safeFrameYToScreenY(g.subtitleBaselineY) / 100) * H);
    pushEvent(2, assFilledRect(0, by - 1, W, by + 1, '9948EC', '35'));
  }

  return lines;
}
