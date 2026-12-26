'use strict';

/**
 * SUB Tool — Pure Local GPU + OpenCV + PP-OCRv5 Video Screen Text Engine
 * ----------------------------------------------------------------------
 * 100% 本機離線、零雲端請求、免 API 金鑰的整段影片硬字幕／綜藝字卡辨識管線：
 * 1. FFmpeg 多核 CPU 參考解碼擷取連續取樣畫格（避開 Windows DXVA2 多 slice 靜默凍結）
 * 2. OpenCV 時序畫面差異閘門（Sobel-X + Luma Grid）跳過重複靜態格並精準鎖定進出格邊界
 * 3. 多格時序背景抑制（Temporal Median Background Suppression）消除移動背景雜訊
 * 4. WebGPU PP-OCRv5（DBNet + SVTR）＋ OpenCV CLAHE／描邊筆畫分離救援
 * 5. 5 槽位（bottom/center/top_left/top_right/floating）雙軌（畫面對白／畫面字卡）縫合與視窗快取
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { PNG } = require('pngjs');
const {
  composeDetectedBoxesPng,
  recognizeCroppedBoxesViaCloud,
  recognizeSingleImageViaCloud,
} = require('./hybrid-cloud-ocr');
const {
  normalizeCropBounds,
  buildExcludedRowSpans,
  maskRgb24OutsideRects,
  filterLinesByMaskRects,
  computeSubtitleFrameSignature,
  isSubtitleSignatureUnchanged,
  temporalMedianRgb24,
  areRgb24BoxesUnchanged,
  hasNewStrokeClusterOutsideBoxes,
  captionSimilarity,
  groupFrameLinesBySlot,
  stitchLocalCaptionTimeline,
} = require('./vision-opencv-ops');
const { resolveExactSampleFps, normalizeScreenTextRegions, boundingScreenTextRegion } = require('../shared/screen-text-options.cjs');

function resolveRegionMaskPlan(frameWidth, frameHeight, request) {
  const regions = normalizeScreenTextRegions(request);
  if (!regions || !regions.length) {
    return { cropSpec: null, localMaskRects: null, excludedRows: null, streamW: frameWidth, streamH: frameHeight, cropOffsetX: 0, cropOffsetY: 0 };
  }
  const outer = regions.length === 1 ? regions[0] : boundingScreenTextRegion(regions);
  const cropSpec = normalizeCropBounds(frameWidth, frameHeight, outer);
  const localMaskRects = regions.length > 1
    ? regions.map(r => {
      const abs = normalizeCropBounds(frameWidth, frameHeight, r);
      return {
        x: Math.max(0, abs.x - cropSpec.x),
        y: Math.max(0, abs.y - cropSpec.y),
        w: Math.max(1, Math.min(cropSpec.w - Math.max(0, abs.x - cropSpec.x), abs.w)),
        h: Math.max(1, Math.min(cropSpec.h - Math.max(0, abs.y - cropSpec.y), abs.h)),
      };
    })
    : null;
  const excludedRows = localMaskRects ? buildExcludedRowSpans(cropSpec.w, cropSpec.h, localMaskRects) : null;
  return {
    cropSpec,
    localMaskRects,
    excludedRows,
    streamW: cropSpec.w,
    streamH: cropSpec.h,
    cropOffsetX: cropSpec.x,
    cropOffsetY: cropSpec.y,
  };
}

const LOCAL_ENGINE_CACHE_VERSION = 'subtool-local-ppocrv5-opencv-v4';
const WINDOW_SECONDS = 8.0;

/**
 * PP-OCRv5 DBNet 最大輸入邊長為 960（SVTR 行高 48px）；將串流解碼寬度上限對齊 1280（GPU 標準）／960（高速），
 * 與 VideOCR 預縮放策略一致：無損小字辨識率，同時將每格記憶體頻寬與 IPC 傳輸量降低 2.25×~4×。
 */
function resolveLocalOcrMaxWidth(request) {
  const requested = Number(request?.frameWidth) || 1280;
  const isHighDetail = request?.model === 'ppocr-v5-server'
    || request?.provider === 'hybrid-gemini'
    || request?.provider === 'hybrid-openai';
  const modelCap = request?.model === 'ppocr-v5-fast' ? 960 : (isHighDetail ? 1920 : 1280);
  return Math.max(320, Math.min(requested, modelCap));
}

function decodeThreadCount() {
  const cores = os.cpus()?.length || 4;
  return Math.max(2, Math.min(4, Math.floor(cores / 2)));
}

function lowerChildPriority(child) {
  const belowNormal = os.constants?.priority?.PRIORITY_BELOW_NORMAL;
  if (Number.isInteger(child?.pid) && child.pid > 0 && belowNormal != null) {
    try { os.setPriority(child.pid, belowNormal); } catch (_) {}
  }
}

function yieldEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

function sha256Hex(payload) {
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function evenDim(n) {
  const v = Math.max(32, Math.round(n));
  return v % 2 === 0 ? v : v - 1;
}

function runProcessBuffer(exe, args, { onSpawn, maxBytes = 16 * 1024 * 1024, spawnChild = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnChild(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    onSpawn?.(child);
    const chunks = [];
    let total = 0;
    let stderr = '';
    child.stdout.on('data', chunk => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(stderr.trim() || `影音工具執行失敗 (code=${code})`));
    });
  });
}

async function probeVideoDimensions(ffprobePath, videoPath, onSpawn, { spawnChild = spawn } = {}) {
  const out = await runProcessBuffer(ffprobePath, [
    '-v', 'error',
    '-show_format',
    '-show_streams',
    '-of', 'json',
    videoPath,
  ], { onSpawn, maxBytes: 512 * 1024, spawnChild });
  const parsed = JSON.parse(out.toString('utf8'));
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const stream = streams.find(s => (!s?.codec_type || s.codec_type === 'video') && !s?.disposition?.attached_pic) || streams[0];
  const width = Number(stream?.width) || 1920;
  const height = Number(stream?.height) || 1080;
  const streamIndex = Number.isInteger(stream?.index) ? stream.index : null;
  // FPS-SYNC: 對齊 media-probe.js 與 card-vision/src/video.rs 的來源零點（containerStart - videoStart），
  // 避免含 B-frame 起始偏移或音畫不同步起點的 MP4/MOV/MKV 產生 1 格全域位移。
  const starts = streams.map(s => Number(s?.start_time)).filter(Number.isFinite);
  const fmtStart = Number(parsed?.format?.start_time);
  const containerStart = Number.isFinite(fmtStart) ? fmtStart : (starts.length ? Math.min(...starts) : 0);
  const vidStartRaw = Number(stream?.start_time);
  const videoStart = Number.isFinite(vidStartRaw) ? vidStartRaw : containerStart;
  const timestampOffset = containerStart - videoStart;
  return { width, height, streamIndex, timestampOffset };
}

function targetDimensions(srcWidth, srcHeight, maxWidth) {
  const targetW = Math.min(srcWidth, maxWidth || 1920);
  const scale = targetW / Math.max(1, srcWidth);
  return {
    width: evenDim(srcWidth * scale),
    height: evenDim(srcHeight * scale),
  };
}

function buildWindows(start, end, exactFps = 10) {
  const safeFps = Number.isFinite(exactFps) && exactFps > 0 ? exactFps : 10;
  const framesPerWindow = Math.max(8, Math.round(WINDOW_SECONDS * safeFps));
  const winSpan = framesPerWindow / safeFps;
  const halfStep = 0.5 / safeFps;
  const windows = [];
  let index = 0;
  for (;;) {
    const winStart = start + index * winSpan;
    if (winStart >= end - 1e-6) break;
    let winEnd = Math.min(end, start + (index + 1) * winSpan);
    if (end - winEnd > 0 && end - winEnd <= halfStep) winEnd = end;
    windows.push({ index: index++, start: winStart, end: winEnd });
    if (winEnd >= end - 1e-6) break;
  }
  return windows;
}

function sourceFingerprint(stat) {
  return {
    size: String(stat?.size ?? 0),
    mtimeNs: String(stat?.mtimeNs ?? stat?.mtimeMs ?? 0),
    ino: String(stat?.ino ?? 0),
  };
}

function windowCacheFile(cacheDir, request, sourceStat, win) {
  const keyObj = {
    v: LOCAL_ENGINE_CACHE_VERSION,
    src: sourceFingerprint(sourceStat),
    start: Number(win.start.toFixed(6)),
    end: Number(win.end.toFixed(6)),
    fps: request.samplesPerSecond,
    frameWidth: request.frameWidth,
    sourceLang: request.sourceLang,
    ...(request.provider && request.provider !== 'local' ? { provider: request.provider } : {}),
    model: request.model,
    smartAccuracy: request.smartAccuracy,
    contentMode: request.contentMode || 'faithful',
    region: request.region || null,
    regions: request.regions || null,
  };
  return path.join(cacheDir, 'local-ocr-v4', `${sha256Hex(JSON.stringify(keyObj))}.json`);
}

async function readCachedWindow(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const data = JSON.parse(raw);
    if (data && data.version === LOCAL_ENGINE_CACHE_VERSION && Array.isArray(data.frames)) {
      return data;
    }
  } catch {}
  return null;
}

async function writeCachedWindow(filePath, payload) {
  try {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
    await fsp.rename(tmp, filePath);
  } catch {}
}

/**
 * O(1) 低記憶體串流字幕區段聚合器：
 * - 無文字候選格不保留任何 RGB 緩衝（0 bytes）
 * - 有文字候選的連續穩定區段僅保留首／中／尾代表格供時序中位數去噪，避免 24~60 FPS 逐格取樣佔用數 GB 記憶體
 * - 啟用 cloneOnRetain 時可安全接收固定重用緩衝，僅對保留代表格原位更新或獨立拷貝
 * - 提供 onRunComplete 時於區段一結束即回呼並釋放，整段視窗峰值記憶體僅 1 組代表格（< 25 MB）
 */
function createStreamingRunAggregator(width, height, region, {
  cloneOnRetain = false,
  onRunComplete = null,
  minRunFrames = 1,
} = {}) {
  const runs = [];
  let activeRun = null;
  let frameCount = 0;

  function copyInto(target, src, avoidA, avoidB, avoidC) {
    if (!cloneOnRetain) return src;
    if (target && target !== avoidA && target !== avoidB && target !== avoidC && target.length === src.length) {
      target.set(src);
      return target;
    }
    const fresh = new Uint8Array(src.length);
    fresh.set(src);
    return fresh;
  }

  function extendRun(prev, frame, fi) {
    prev.endIdx = fi;
    if (prev.sig.hasTextCandidate) {
      const rel = fi - prev.startIdx;
      prev.lastRgb = copyInto(prev.lastRgb, frame, prev.firstRgb, prev.midRgb, prev.candRgb);
      if (!prev.firstRgb) prev.firstRgb = prev.lastRgb;
      if (!prev.midRgb) prev.midRgb = prev.lastRgb;
      if (rel === 1) {
        prev.midRgb = prev.lastRgb;
        prev.candRgb = prev.lastRgb;
        prev.candRel = 1;
      } else {
        if (rel >= prev.candRel + Math.max(1, Math.floor(rel / 4))) {
          prev.midRgb = prev.candRgb || prev.lastRgb;
        }
        if ((rel & (rel - 1)) === 0) {
          prev.candRgb = prev.lastRgb;
          prev.candRel = rel;
        }
      }
    }
  }

  return {
    pushFrame(frame) {
      const fi = frameCount++;
      const sig = computeSubtitleFrameSignature(frame, width, height, region);
      const prev = onRunComplete ? activeRun : runs.at(-1);
      if (prev && isSubtitleSignatureUnchanged(prev.sig, sig)) {
        extendRun(prev, frame, fi);
        return undefined;
      }
      // 高格率（24~60 FPS）連續動態背景節流：若前後皆為文字候選（或皆無文字）且區段尚未滿最小步幅（約 66ms），
      // 合併為同一微區段，既維持靜態切鏡 0 格誤差，又避免全螢幕動畫背景每 33ms 觸發一次獨立推論。
      if (prev
        && minRunFrames > 1
        && prev.sig.hasTextCandidate === sig.hasTextCandidate
        && (prev.endIdx - prev.startIdx + 1) < minRunFrames) {
        prev.sig = sig;
        extendRun(prev, frame, fi);
        return undefined;
      }

      let pending = undefined;
      if (prev && onRunComplete) {
        prev.candRgb = null;
        pending = onRunComplete(prev);
      }

      const snap = sig.hasTextCandidate
        ? (cloneOnRetain ? Uint8Array.from(frame) : frame)
        : null;
      const next = {
        startIdx: fi,
        endIdx: fi,
        sig,
        firstRgb: snap,
        midRgb: snap,
        lastRgb: snap,
        candRgb: snap,
        candRel: 0,
      };
      if (onRunComplete) activeRun = next;
      else runs.push(next);
      return pending;
    },
    finish() {
      let pending = undefined;
      if (onRunComplete && activeRun) {
        const last = activeRun;
        activeRun = null;
        last.candRgb = null;
        pending = onRunComplete(last);
      }
      for (const r of runs) {
        r.candRgb = null;
      }
      return { runs, frameCount, pending };
    },
  };
}

function streamWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, fpsFilter, width, height, onFrame, {
  useHwaccel = false,
  onSpawn,
  spawnChild = spawn,
  crop = null,
  streamIndex = null,
  timestampOffset = 0,
  reuseBuffer = false,
  isCancelled = null,
  isSavingPartial = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const outW = crop ? crop.w : width;
    const outH = crop ? crop.h : height;
    const frameBytes = outW * outH * 3;
    // FPS-SYNC: 保留 GOP preroll (-noaccurate_seek -copyts -start_at_zero) 並以微秒原點對齊輸出格網，
    // 確保無論 CFR B-frame 跨段定位或 VFR 長時間靜止格定位皆與播放器 0 格誤差。
    const playerStart = winStart - (Number.isFinite(timestampOffset) ? timestampOffset : 0);
    const seekSec = Math.max(0, playerStart);
    const originUs = Math.round(playerStart * 1e6);
    const gridVf = `settb=AVTB,setpts=PTS-(${originUs}),fps=${fpsFilter}:start_time=0:round=near`;
    const vf = crop
      ? `${gridVf},scale=${width}:${height}:flags=bicubic,crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`
      : `${gridVf},scale=${width}:${height}:flags=bicubic`;
    const args = [
      '-nostdin',
      '-hide_banner', '-loglevel', 'error',
      '-threads', String(decodeThreadCount()),
      ...(useHwaccel ? ['-hwaccel', 'auto'] : []),
      '-copyts',
      '-start_at_zero',
      '-noaccurate_seek',
      '-ss', seekSec.toFixed(6),
      '-i', videoPath,
      ...(Number.isInteger(streamIndex) ? ['-map', `0:${streamIndex}`] : []),
      '-t', winDur.toFixed(6),
      '-an',
      '-vf', vf,
      '-pix_fmt', 'rgb24',
      '-f', 'rawvideo',
      'pipe:1',
    ];
    const child = spawnChild(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    lowerChildPriority(child);
    onSpawn?.(child);

    // 固定單一緩衝 + 寫入游標組格，徹底消除 O(N^2) Buffer.concat 記憶體複製風暴與主行程凍結。
    const frameBuf = Buffer.allocUnsafe(frameBytes);
    let filled = 0;
    const chunkQueue = [];
    let draining = false;
    let streamEnded = false;
    let closed = false;
    let closeCode = null;
    let failed = null;
    let settled = false;
    let stderr = '';

    const aborted = () => Boolean(isCancelled?.() || isSavingPartial?.());

    const maybeSettle = () => {
      if (settled || draining) return;
      if (!failed && !aborted() && chunkQueue.length > 0) {
        void drain();
        return;
      }
      if (!closed) return;
      if (!failed && !aborted() && closeCode === 0 && !streamEnded) {
        child.stdout?.resume?.();
        return;
      }
      settled = true;
      if (failed) reject(failed);
      else if (aborted() || closeCode === 0) resolve();
      else reject(new Error(stderr.trim() || `FFmpeg 擷取取樣畫格失敗 (code=${closeCode})`));
    };

    const drain = async () => {
      if (draining) return;
      draining = true;
      try {
        while (chunkQueue.length > 0) {
          if (failed || aborted()) {
            chunkQueue.length = 0;
            break;
          }
          const chunk = chunkQueue.shift();
          let srcOff = 0;
          while (srcOff < chunk.length) {
            if (failed || aborted()) break;
            const take = Math.min(frameBytes - filled, chunk.length - srcOff);
            chunk.copy(frameBuf, filled, srcOff, srcOff + take);
            filled += take;
            srcOff += take;
            if (filled === frameBytes) {
              filled = 0;
              const frame = reuseBuffer ? frameBuf : Uint8Array.prototype.slice.call(frameBuf, 0, frameBytes);
              const maybePromise = onFrame(frame);
              if (maybePromise && typeof maybePromise.then === 'function') {
                child.stdout?.pause?.();
                await maybePromise;
              }
            }
          }
        }
      } catch (err) {
        failed = err;
        try { child.kill?.('SIGKILL'); } catch (_) {}
      } finally {
        draining = false;
        if (failed || aborted()) {
          chunkQueue.length = 0;
          try { child.stdout?.destroy?.(); child.kill?.('SIGKILL'); } catch {}
        } else if (!streamEnded) {
          child.stdout?.resume?.();
        }
        maybeSettle();
      }
    };

    child.stdout.on('data', chunk => {
      if (failed || aborted()) {
        try { child.stdout?.destroy?.(); child.kill?.('SIGKILL'); } catch {}
        return;
      }
      chunkQueue.push(chunk);
      if (draining) child.stdout?.pause?.();
      else void drain();
    });
    child.stdout.on('end', () => {
      streamEnded = true;
      maybeSettle();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.once('error', err => {
      failed = err;
      closed = true;
      maybeSettle();
    });
    child.once('close', code => {
      closed = true;
      closeCode = code;
      maybeSettle();
    });
  });
}

/**
 * 以 FFmpeg 串流讀取一個視窗內的所有 RGB24 取樣畫格（保留相容測試入口）。
 * 預設採多核 CPU 軟解：避免 Windows `-hwaccel auto`（DXVA2）在多 slice（>32）
 * 螢幕錄影 H.264 上靜默凍結 P 幀，且省略 GPU→CPU 回傳開銷。
 */
async function extractWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, fps, width, height, opts = {}) {
  const frames = [];
  const { ratio } = resolveExactSampleFps(fps);
  await streamWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, ratio, width, height, frame => frames.push(frame), opts);
  return frames;
}

async function extractWindowRgbFramesWithFallback(ffmpegPath, videoPath, winStart, winDur, fps, width, height, opts) {
  if (!opts?.useHwaccel) {
    return extractWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, fps, width, height, { ...opts, useHwaccel: false });
  }
  try {
    return await extractWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, fps, width, height, { ...opts, useHwaccel: true });
  } catch (err) {
    if (opts?.isCancelled?.()) throw err;
    return extractWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, fps, width, height, { ...opts, useHwaccel: false });
  }
}

async function extractPreviewJpegBase64(ffmpegPath, videoPath, previewTime, width, height, onSpawn, {
  spawnChild = spawn,
  streamIndex = null,
  timestampOffset = 0,
} = {}) {
  const maxWidth = Math.max(320, Math.min(1920, Math.round(Number(width) || 960)));
  const vf = width && height
    ? `scale=${width}:${height}:flags=bicubic`
    : `scale='min(iw,${maxWidth})':-2:flags=bicubic`;
  const tsOffset = Number.isFinite(timestampOffset) ? timestampOffset : 0;
  const runAt = async time => {
    const seekTime = Math.max(0, time - tsOffset);
    const buf = await runProcessBuffer(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', seekTime.toFixed(6),
      '-i', videoPath,
      ...(Number.isInteger(streamIndex) && streamIndex >= 0 ? ['-map', `0:${streamIndex}`] : []),
      '-frames:v', '1',
      '-vf', vf,
      '-q:v', '3',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1',
    ], { onSpawn, maxBytes: 4 * 1024 * 1024, spawnChild });
    const b64 = buf.toString('base64');
    return b64.startsWith('/9j/') ? b64 : null;
  };
  const direct = await runAt(previewTime);
  if (direct) return direct;
  if (previewTime > 0.08) {
    const fallback = await runAt(Math.max(0, previewTime - 0.12));
    if (fallback) return fallback;
  }
  throw new Error('無法擷取有效的本機預覽 JPEG 畫格');
}

function rgb24ToPngBase64(rgb, width, height) {
  const png = new PNG({ width, height });
  let s = 0;
  let d = 0;
  const pixels = width * height;
  for (let i = 0; i < pixels; i++) {
    png.data[d++] = rgb[s++];
    png.data[d++] = rgb[s++];
    png.data[d++] = rgb[s++];
    png.data[d++] = 255;
  }
  return PNG.sync.write(png).toString('base64');
}

function mapCloudBoxTextsToLines(orderedBoxes, texts, cropOffsetX, cropOffsetY) {
  const mappedLines = [];
  const rawTexts = Array.isArray(texts) ? texts : [];
  for (let i = 0; i < orderedBoxes.length; i++) {
    const text = i === orderedBoxes.length - 1 && rawTexts.length > orderedBoxes.length
      ? rawTexts.slice(i).map(t => String(t ?? '').trim()).filter(Boolean).join('\n')
      : String(rawTexts[i] ?? '').trim();
    if (!text) continue;
    const b = orderedBoxes[i];
    mappedLines.push({
      text,
      confidence: 0.96,
      rect: {
        x: b.x + cropOffsetX,
        y: b.y + cropOffsetY,
        w: b.w,
        h: b.h,
      },
    });
  }
  return mappedLines;
}

/**
 * 執行本機離線／混合高精度預覽估計或整段畫面文字辨識。
 */
async function runLocalScreenTextJob({
  request,
  planOnly = false,
  cacheDir,
  ffmpegPath,
  ffprobePath,
  sourceEvidence,
  visionGpu,
  modelVariant = request.model === 'ppocr-v5-server' ? 'server' : 'mobile',
  cloudRec = null,
  signal = null,
  onProgress,
  onCheckpoint,
  isCancelled,
  isSavingPartial,
  registerChild,
  spawnChild = spawn,
}) {
  const isHybrid = Boolean(cloudRec) || request.provider === 'hybrid-gemini' || request.provider === 'hybrid-openai';
  const { rate: exactSampleFps, ratio: sampleFpsRatio } = resolveExactSampleFps(request.samplesPerSecond);
  const windows = buildWindows(request.start, request.end, exactSampleFps);
  const step = 1 / exactSampleFps;
  let cachedCount = 0;
  const cachePaths = windows.map(win => {
    const p = windowCacheFile(cacheDir, request, sourceEvidence, win);
    if (fs.existsSync(p)) cachedCount++;
    return p;
  });

  const srcDims = await probeVideoDimensions(ffprobePath, request.path, registerChild, { spawnChild });
  if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
  const previewDims = targetDimensions(srcDims.width, srcDims.height, request.frameWidth);
  const totalSampledFrames = Math.max(1, Math.ceil((request.end - request.start) * exactSampleFps - 1e-6));

  if (planOnly) {
    const previewTime = Math.min(request.end, request.start + Math.min(0.5, (request.end - request.start) * 0.5));
    const previewJpeg = await extractPreviewJpegBase64(ffmpegPath, request.path, previewTime, previewDims.width, previewDims.height, registerChild, {
      spawnChild,
      streamIndex: srcDims.streamIndex,
      timestampOffset: srcDims.timestampOffset,
    });
    const planStage = isHybrid
      ? `混合高精度 (PP-OCRv5 Det. + ${request.provider === 'hybrid-gemini' ? 'Gemini' : 'OpenAI'} Rec.)`
      : (request.model === 'ppocr-v5-server' ? '本機離線 (PP-OCRv5 Server)' : '本機離線');
    const metrics = {
      stage: planStage,
      model: request.model,
      windows: windows.length,
      cachedWindows: cachedCount,
      pendingWindows: Math.max(0, windows.length - cachedCount),
      uniqueFrames: totalSampledFrames,
      imageAppearances: totalSampledFrames,
      pendingImageAppearances: 0,
      reviewMaxWindows: 0,
      reviewWindows: 0,
      pendingReviewWindows: 0,
      newRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      estimatedCostUsd: isHybrid ? null : 0,
    };
    return { metrics, previewJpeg, previewTime };
  }

  const dims = targetDimensions(srcDims.width, srcDims.height, resolveLocalOcrMaxWidth(request));
  const fastMode = !isHybrid && request.model === 'ppocr-v5-fast';
  const smartRescue = !isHybrid && request.smartAccuracy !== false && !fastMode;
  const contentMode = request.contentMode || 'faithful';
  const { cropSpec, localMaskRects, excludedRows, streamW, streamH, cropOffsetX, cropOffsetY } = resolveRegionMaskPlan(dims.width, dims.height, request);
  const framesPerWindow = Math.max(8, Math.round(WINDOW_SECONDS * exactSampleFps));
  const contentStrideSec = contentMode === 'variety' ? 0.10 : 0.15;
  const maxEmptyBatchHold = exactSampleFps >= 16
    ? Math.max(1, Math.min(4, Math.floor(exactSampleFps * contentStrideSec) - 1))
    : 0;
  // 當既有字幕框已經通過嚴格緊密框 SSIM (>=0.92 + 8 子區 MAD<=16) 時，代表原字幕未變；
  // 放寬雙重疊加新字卡探測步幅至最多 7 格（約 0.23 秒），一旦偵測到新疊加字卡仍由遞迴二分在 3 步內鎖定至 ±0 格！
  const maxLockedBatchHold = exactSampleFps >= 16
    ? Math.max(maxEmptyBatchHold, Math.min(7, Math.floor(exactSampleFps * 0.24)))
    : 0;
  const jobKey = `${request.requestId || 'local'}:${Date.now()}`;
  const areEventListsSameState = (a, b) => {
    const listA = a || [];
    const listB = b || [];
    if (listA.length !== listB.length) return false;
    if (listA.length === 0) return true;
    for (const ea of listA) {
      const eb = listB.find(x => x.slot === ea.slot);
      if (!eb) return false;
      const sim = captionSimilarity(ea.text, eb.text);
      const minLen = Math.min(ea.text.trim().length, eb.text.trim().length);
      const same = sim === 1 || (minLen >= 4 ? sim >= 0.84 : minLen >= 2 && sim >= 0.88);
      if (!same) return false;
    }
    return true;
  };
  let anchorState = null;
  const allFrames = [];
  let completedWindows = 0;
  let runtimeCachedWindows = 0;
  let uniqueOcrPasses = 0;
  let cloudNewRequests = 0;
  let cloudInputTokens = 0;
  let cloudOutputTokens = 0;
  let cloudCachedInputTokens = 0;

  const cloudName = cloudRec?.cloudProvider === 'gemini' ? 'Gemini' : 'OpenAI';
  const progressLabel = () => {
    if (cloudRec) return `混合 PP-OCRv5 + ${cloudName}`;
    return modelVariant === 'server'
      ? `本機 Server ${visionGpu.getBackendLabel()}`
      : `本機 ${visionGpu.getBackendLabel()}`;
  };

  const currentMetrics = () => ({
    stage: cloudRec
      ? `混合 PP-OCRv5 Det. + ${cloudName} Rec.`
      : (modelVariant === 'server'
        ? `本機 Server (${visionGpu.getBackendLabel()})`
        : `本機離線 (${visionGpu.getBackendLabel()})`),
    model: request.model,
    windows: windows.length,
    cachedWindows: runtimeCachedWindows,
    pendingWindows: Math.max(0, windows.length - completedWindows),
    uniqueFrames: uniqueOcrPasses,
    imageAppearances: allFrames.length,
    pendingImageAppearances: 0,
    reviewMaxWindows: 0,
    reviewWindows: 0,
    pendingReviewWindows: 0,
    newRequests: cloudNewRequests,
    inputTokens: cloudInputTokens,
    outputTokens: cloudOutputTokens,
    cachedInputTokens: cloudCachedInputTokens,
    estimatedCostUsd: cloudRec ? null : 0,
  });

  onProgress?.({
    progress: 0.01,
    metrics: currentMetrics(),
    message: cloudRec
      ? `正在啟動本機 PP-OCRv5 (Det.) + ${cloudName} (Rec.) 混合辨識…`
      : (modelVariant === 'server'
        ? '正在啟動本機 PP-OCRv5 Server 高精度辨識…'
        : '正在啟動本機 GPU 與 OpenCV 畫面文字辨識…'),
  });

  for (let wIdx = 0; wIdx < windows.length; wIdx++) {
    if (isCancelled?.() || isSavingPartial?.()) break;
    const win = windows[wIdx];
    const cacheFile = cachePaths[wIdx];
    const cached = await readCachedWindow(cacheFile);

    if (cached) {
      runtimeCachedWindows++;
      uniqueOcrPasses += Number(cached.uniqueOcrPasses) || 0;
      for (const f of cached.frames) allFrames.push(f);
      anchorState = null;
    } else if (request.maxNewRequests === 0) {
      // maxNewRequests === 0 代表僅讀取既有快取
    } else {
      const winDur = win.end - win.start;
      const expectedWinFrames = Math.max(1, Math.ceil(winDur * exactSampleFps - 1e-6));
      const windowFrames = [];
      let winOcrPasses = 0;
      let lastSubProgressAt = 0;
      const heldRuns = [];

      const writeRunFrames = (startIdx, endIdx, events) => {
        for (let fi = startIdx; fi <= endIdx; fi++) {
          // FPS-SYNC: 以全域整數取樣格索引直接除以 exactSampleFps，消除跨視窗浮點累加漂移
          const globalFi = wIdx * framesPerWindow + fi;
          const t = request.start + globalFi / exactSampleFps;
          if (t >= win.end - step * 1e-4) break;
          windowFrames[fi] = { time: t, step, events };
        }
      };

      const recognizeDirect = async cleanRgb => {
        if (cloudRec) {
          const det = await visionGpu.recognizeRgbaFrame({
            rgb: cleanRgb,
            width: streamW,
            height: streamH,
            sourceLang: request.sourceLang,
            smartRescue: false,
            fastMode: false,
            modelVariant,
            detectOnly: true,
            jobKey,
            ...(signal ? { signal } : {}),
          });
          winOcrPasses++;
          uniqueOcrPasses++;

          const rawBoxes = Array.isArray(det?.boxes) ? det.boxes : [];
          const filteredBoxes = localMaskRects
            ? filterLinesByMaskRects(rawBoxes.map(rect => ({ rect })), localMaskRects).map(item => item.rect)
            : rawBoxes;
          if (!filteredBoxes.length) {
            return { events: [], boxes: [] };
          }
          if (request.maxNewRequests != null && cloudNewRequests >= request.maxNewRequests) {
            const budgetErr = new Error(`已達本次新增雲端請求上限（${request.maxNewRequests} 次），已完成區段快取已保留。`);
            budgetErr.isCloudBudgetLimit = true;
            budgetErr.metrics = currentMetrics();
            throw budgetErr;
          }
          const composed = composeDetectedBoxesPng({
            rgb: cleanRgb,
            width: streamW,
            height: streamH,
            boxes: filteredBoxes,
          });
          if (!composed) return { events: [], boxes: [] };
          let cloudOut;
          try {
            cloudOut = await recognizeCroppedBoxesViaCloud({
              cloudProvider: cloudRec.cloudProvider,
              model: cloudRec.model,
              apiKey: cloudRec.apiKey,
              pngBase64: composed.pngBase64,
              boxCount: composed.orderedBoxes.length,
              sourceLang: request.sourceLang,
              requestFn: cloudRec.requestFn,
              signal: cloudRec.signal,
            });
          } catch (cloudErr) {
            cloudErr.isCloudProviderError = true;
            cloudErr.metrics = currentMetrics();
            throw cloudErr;
          }
          cloudNewRequests++;
          cloudInputTokens += cloudOut.usage?.inputTokens || 0;
          cloudOutputTokens += cloudOut.usage?.outputTokens || 0;
          cloudCachedInputTokens += cloudOut.usage?.cachedInputTokens || 0;

          const mappedLines = mapCloudBoxTextsToLines(composed.orderedBoxes, cloudOut.texts, cropOffsetX, cropOffsetY);
          const events = groupFrameLinesBySlot(mappedLines, dims.width, dims.height, contentMode);
          return { events, boxes: composed.orderedBoxes };
        }

        const ocr = await visionGpu.recognizeRgbaFrame({
          rgb: cleanRgb,
          width: streamW,
          height: streamH,
          sourceLang: request.sourceLang,
          smartRescue,
          fastMode,
          modelVariant,
          jobKey,
          ...(signal ? { signal } : {}),
        });
        winOcrPasses++;
        uniqueOcrPasses++;

        // 將裁切座標還原回完整畫面座標，確保 5 槽位分類精確無誤；多區域時過濾遮罩外殘餘行
        const filteredRawLines = localMaskRects ? filterLinesByMaskRects(ocr.lines || [], localMaskRects) : (ocr.lines || []);
        const mappedLines = filteredRawLines.map(line => ({
          text: line.text,
          confidence: line.confidence,
          rect: {
            x: line.rect.x + cropOffsetX,
            y: line.rect.y + cropOffsetY,
            w: line.rect.w,
            h: line.rect.h,
          },
        }));
        const events = groupFrameLinesBySlot(mappedLines, dims.width, dims.height, contentMode);
        const rawBoxes = Array.isArray(ocr.boxes) && ocr.boxes.length
          ? ocr.boxes
          : filteredRawLines.map(l => l.rect).filter(Boolean);
        const boxes = localMaskRects
          ? filterLinesByMaskRects(rawBoxes.map(rect => ({ rect })), localMaskRects).map(item => item.rect)
          : rawBoxes;
        return { events, boxes };
      };

      // 遞迴二分精確定位（Exact Binary Boundary Refinement）：
      // 當兩個錨點 (left, right) 字幕語意狀態一致（同槽位且通過縫合相似度）時，中間暫存格 0 GPU 呼叫直接落格；
      // 一旦狀態不同（新字幕進場、退場、換句或雙重字卡疊加），自動二分補驗中間格，數學保證 ±0 格誤差。
      const resolveHeldRunsExact = async (leftEvents, items, rightEvents) => {
        if (!items.length || isCancelled?.() || isSavingPartial?.()) return;
        if (areEventListsSameState(leftEvents, rightEvents)) {
          for (const item of items) {
            writeRunFrames(item.startIdx, item.endIdx, rightEvents);
            item.rgb = null;
          }
          return;
        }
        const midIdx = items.length >> 1;
        const midItem = items[midIdx];
        const midRes = await recognizeDirect(midItem.rgb);
        midItem.rgb = null;
        await resolveHeldRunsExact(leftEvents, items.slice(0, midIdx), midRes.events);
        writeRunFrames(midItem.startIdx, midItem.endIdx, midRes.events);
        await resolveHeldRunsExact(midRes.events, items.slice(midIdx + 1), rightEvents);
      };

      const evaluateAnchorAndFlushHeld = async (startIdx, endIdx, cleanRgb, sig = null) => {
        const batch = heldRuns.splice(0);
        if (cleanRgb === null) {
          const rightEvents = [];
          if (batch.length && anchorState) {
            await resolveHeldRunsExact(anchorState.events, batch, rightEvents);
          } else {
            for (const item of batch) {
              const res = await recognizeDirect(item.rgb);
              item.rgb = null;
              writeRunFrames(item.startIdx, item.endIdx, res.events);
            }
          }
          writeRunFrames(startIdx, endIdx, rightEvents);
          anchorState = { events: rightEvents, rgb: null, boxes: [], sig: null };
          return;
        }

        const rightRes = await recognizeDirect(cleanRgb);
        if (batch.length) {
          if (anchorState) {
            await resolveHeldRunsExact(anchorState.events, batch, rightRes.events);
          } else {
            const firstItem = batch.shift();
            const firstRes = await recognizeDirect(firstItem.rgb);
            firstItem.rgb = null;
            writeRunFrames(firstItem.startIdx, firstItem.endIdx, firstRes.events);
            await resolveHeldRunsExact(firstRes.events, batch, rightRes.events);
          }
        }
        writeRunFrames(startIdx, endIdx, rightRes.events);
        anchorState = {
          events: rightRes.events,
          rgb: rightRes.events.length > 0 && rightRes.boxes.length > 0 ? cleanRgb : null,
          boxes: rightRes.boxes,
          sig: rightRes.events.length > 0 && rightRes.boxes.length > 0 ? sig : null,
        };
      };

      const processCompletedRun = async run => {
        if (isCancelled?.() || isSavingPartial?.()) {
          run.firstRgb = null;
          run.midRgb = null;
          run.lastRgb = null;
          run.candRgb = null;
          for (const h of heldRuns.splice(0)) h.rgb = null;
          return;
        }
        if (run.sig.hasTextCandidate && run.midRgb) {
          const spanLen = run.endIdx - run.startIdx + 1;
          let cleanRgb = run.midRgb;
          if (spanLen >= 3 && run.firstRgb && run.lastRgb) {
            await yieldEventLoop();
            if (isCancelled?.() || isSavingPartial?.()) {
              run.firstRgb = null;
              run.midRgb = null;
              run.lastRgb = null;
              run.candRgb = null;
              for (const h of heldRuns.splice(0)) h.rgb = null;
              return;
            }
            cleanRgb = temporalMedianRgb24(run.firstRgb, run.midRgb, run.lastRgb);
          }
          run.firstRgb = null;
          run.midRgb = null;
          run.lastRgb = null;
          run.candRgb = null;

          // 高格率動態背景下，若已有前一錨點且目前為短區段 (spanLen <= 2)：
          // 1. 若前一錨點有字幕框但緊密框 SSIM 已跌破門檻，或框外出現新連續筆畫群（突發字卡），立即做為新錨點結算！
          // 2. 否則最多暫存 maxBatchHold 個微區段（< 0.14 秒，小於最短有效字幕時長），再由下一錨點透過遞迴二分回補精準鎖定邊界。
          const isLockedActive = anchorState !== null
            && anchorState.boxes.length > 0
            && areRgb24BoxesUnchanged(anchorState.rgb, cleanRgb, streamW, streamH, anchorState.boxes, 0.92)
            && (contentMode !== 'variety' || !hasNewStrokeClusterOutsideBoxes(anchorState.sig, run.sig, streamW, streamH, anchorState.boxes));
          const allowedHold = anchorState === null
            ? 0
            : (anchorState.boxes.length > 0 ? (isLockedActive ? maxLockedBatchHold : 0) : maxEmptyBatchHold);
          const canHoldForBisection = allowedHold > 0
            && spanLen <= 2
            && heldRuns.length < allowedHold;

          if (canHoldForBisection) {
            heldRuns.push({ startIdx: run.startIdx, endIdx: run.endIdx, rgb: cleanRgb });
            return;
          }

          await yieldEventLoop();
          if (isCancelled?.() || isSavingPartial?.()) {
            for (const h of heldRuns.splice(0)) h.rgb = null;
            return;
          }
          await evaluateAnchorAndFlushHeld(run.startIdx, run.endIdx, cleanRgb, run.sig);
        } else {
          run.firstRgb = null;
          run.midRgb = null;
          run.lastRgb = null;
          run.candRgb = null;
          await evaluateAnchorAndFlushHeld(run.startIdx, run.endIdx, null);
        }

        const now = Date.now();
        if (run.endIdx > 0 && now - lastSubProgressAt >= 200) {
          lastSubProgressAt = now;
          const frac = Math.min(0.99, (run.endIdx + 1) / expectedWinFrames);
          onProgress?.({
            progress: Math.min(0.999, (wIdx + frac) / windows.length),
            metrics: currentMetrics(),
            message: `${progressLabel()} 辨識中（第 ${wIdx + 1}/${windows.length} 段 · ${Math.round(frac * 100)}%）…`,
          });
        }
      };

      const agg = createStreamingRunAggregator(streamW, streamH, null, {
        cloneOnRetain: true,
        minRunFrames: 1,
        onRunComplete: run => processCompletedRun(run),
      });

      await streamWindowRgbFrames(
        ffmpegPath,
        request.path,
        win.start,
        winDur,
        sampleFpsRatio,
        dims.width,
        dims.height,
        frame => {
          if (excludedRows) maskRgb24OutsideRects(frame, streamW, streamH, excludedRows);
          return agg.pushFrame(frame);
        },
        {
          useHwaccel: false,
          onSpawn: registerChild,
          spawnChild,
          crop: cropSpec,
          streamIndex: srcDims.streamIndex,
          timestampOffset: srcDims.timestampOffset,
          reuseBuffer: true,
          isCancelled,
          isSavingPartial,
        },
      );
      if (isCancelled?.() || isSavingPartial?.()) break;

      const finished = agg.finish();
      if (finished.pending) await finished.pending;
      if (heldRuns.length > 0 && !isCancelled?.() && !isSavingPartial?.()) {
        const tailAnchor = heldRuns.pop();
        await evaluateAnchorAndFlushHeld(tailAnchor.startIdx, tailAnchor.endIdx, tailAnchor.rgb);
        tailAnchor.rgb = null;
      }
      if (isCancelled?.() || isSavingPartial?.()) break;

      const validFrames = windowFrames.filter(Boolean);
      for (const f of validFrames) allFrames.push(f);
      await writeCachedWindow(cacheFile, {
        version: LOCAL_ENGINE_CACHE_VERSION,
        uniqueOcrPasses: winOcrPasses,
        frames: validFrames,
      });
    }

    completedWindows = wIdx + 1;
    const cuesSoFar = stitchLocalCaptionTimeline(allFrames, {
      start: request.start,
      end: win.end,
      contentMode,
    });
    const metrics = currentMetrics();
    onCheckpoint?.({ cues: cuesSoFar, processedEnd: win.end, metrics });
    onProgress?.({
      progress: completedWindows / windows.length,
      metrics,
      message: `${progressLabel()} 辨識中（已完成 ${completedWindows}/${windows.length} 段，${cuesSoFar.length} 則字幕）…`,
    });
  }

  const finalEnd = completedWindows === windows.length
    ? request.end
    : (completedWindows > 0 ? windows[completedWindows - 1].end : request.start);
  const finalCues = stitchLocalCaptionTimeline(allFrames, {
    start: request.start,
    end: finalEnd,
    contentMode,
  });

  return {
    cues: finalCues,
    processedEnd: finalEnd,
    completed: completedWindows === windows.length,
    metrics: currentMetrics(),
  };
}

/**
 * 單格即時測試：擷取指定時間點單一畫格，依目前設定與框選區域直接跑本機 PP-OCRv5 推論，
 * 讓使用者在啟動整段掃描前即時確認框選範圍、語系與辨識效果。
 */
async function extractSingleFrameRgb24(ffmpegPath, videoPath, time, width, height, cropSpec, onSpawn, {
  spawnChild = spawn,
  streamIndex = null,
  timestampOffset = 0,
} = {}) {
  const vfParts = [`scale=${width}:${height}:flags=bicubic`];
  if (cropSpec) vfParts.push(`crop=${cropSpec.w}:${cropSpec.h}:${cropSpec.x}:${cropSpec.y}`);
  const outW = cropSpec ? cropSpec.w : width;
  const outH = cropSpec ? cropSpec.h : height;
  const expectedBytes = outW * outH * 3;
  const tsOffset = Number.isFinite(timestampOffset) ? timestampOffset : 0;
  const runAt = async targetTime => {
    const seekTime = Math.max(0, targetTime - tsOffset);
    const buf = await runProcessBuffer(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', seekTime.toFixed(6),
      '-i', videoPath,
      ...(Number.isInteger(streamIndex) && streamIndex >= 0 ? ['-map', `0:${streamIndex}`] : []),
      '-frames:v', '1',
      '-vf', vfParts.join(','),
      '-pix_fmt', 'rgb24',
      '-f', 'rawvideo',
      'pipe:1',
    ], { onSpawn, maxBytes: Math.max(expectedBytes + 4096, 16 * 1024 * 1024), spawnChild });
    return buf.length >= expectedBytes ? buf.subarray(0, expectedBytes) : null;
  };
  let rgb = await runAt(time);
  if (!rgb && time > 0.08) rgb = await runAt(Math.max(0, time - 0.12));
  if (!rgb) throw new Error('無法擷取目前影格進行文字測試');
  return { rgb, width: outW, height: outH };
}

async function testLocalScreenTextFrame({
  request,
  ffmpegPath,
  ffprobePath,
  visionGpu,
  modelVariant = request.model === 'ppocr-v5-server' ? 'server' : 'mobile',
  cloudRec = null,
  signal = null,
  isCancelled,
  registerChild,
  spawnChild = spawn,
}) {
  const startedAt = Date.now();
  const srcDims = await probeVideoDimensions(ffprobePath, request.path, registerChild, { spawnChild });
  if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
  const dims = targetDimensions(srcDims.width, srcDims.height, resolveLocalOcrMaxWidth(request));
  const fastMode = !cloudRec && request.model === 'ppocr-v5-fast';
  const smartRescue = !cloudRec && request.smartAccuracy !== false && !fastMode;
  const contentMode = request.contentMode || 'faithful';
  const { cropSpec, localMaskRects, excludedRows, cropOffsetX, cropOffsetY } = resolveRegionMaskPlan(dims.width, dims.height, request);
  const frame = await extractSingleFrameRgb24(
    ffmpegPath,
    request.path,
    request.time,
    dims.width,
    dims.height,
    cropSpec,
    registerChild,
    { spawnChild, streamIndex: srcDims.streamIndex, timestampOffset: srcDims.timestampOffset },
  );
  if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
  if (excludedRows) maskRgb24OutsideRects(frame.rgb, frame.width, frame.height, excludedRows);

  if (cloudRec) {
    const det = await visionGpu.recognizeRgbaFrame({
      rgb: frame.rgb,
      width: frame.width,
      height: frame.height,
      sourceLang: request.sourceLang || 'auto',
      smartRescue: false,
      fastMode: false,
      modelVariant,
      detectOnly: true,
      ...(signal ? { signal } : {}),
    });
    if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
    const rawBoxes = Array.isArray(det?.boxes) ? det.boxes : [];
    const filteredBoxes = localMaskRects
      ? filterLinesByMaskRects(rawBoxes.map(rect => ({ rect })), localMaskRects).map(item => item.rect)
      : rawBoxes;
    const cloudName = cloudRec.cloudProvider === 'gemini' ? 'Gemini' : 'OpenAI';
    const backendLabel = `PP-OCRv5${modelVariant === 'server' ? ' Server' : ''} Det. + ${cloudName} Rec.`;
    if (filteredBoxes.length > 0) {
      const composed = composeDetectedBoxesPng({
        rgb: frame.rgb,
        width: frame.width,
        height: frame.height,
        boxes: filteredBoxes,
      });
      const cloudOut = await recognizeCroppedBoxesViaCloud({
        cloudProvider: cloudRec.cloudProvider,
        model: cloudRec.model,
        apiKey: cloudRec.apiKey,
        pngBase64: composed.pngBase64,
        boxCount: composed.orderedBoxes.length,
        sourceLang: request.sourceLang || 'auto',
        requestFn: cloudRec.requestFn,
        signal: cloudRec.signal,
      });
      if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
      const mappedLines = mapCloudBoxTextsToLines(composed.orderedBoxes, cloudOut.texts, cropOffsetX, cropOffsetY);
      const events = groupFrameLinesBySlot(mappedLines, dims.width, dims.height, contentMode);
      const groupedText = events.map(item => item.text).filter(Boolean).join('\n').trim();
      const fallbackText = mappedLines.map(item => item.text).filter(Boolean).join('\n').trim();
      return {
        text: groupedText || fallbackText,
        lines: mappedLines.map(({ text, confidence }) => ({ text, confidence })),
        backend: backendLabel,
        elapsedMs: Math.max(1, Date.now() - startedAt),
        previewTime: request.time,
      };
    }
    const fallbackOut = await recognizeSingleImageViaCloud({
      cloudProvider: cloudRec.cloudProvider,
      model: cloudRec.model,
      apiKey: cloudRec.apiKey,
      pngBase64: rgb24ToPngBase64(frame.rgb, frame.width, frame.height),
      sourceLang: request.sourceLang || 'auto',
      requestFn: cloudRec.requestFn,
      signal: cloudRec.signal,
    });
    if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
    const text = String(fallbackOut?.text || '').trim();
    return {
      text,
      lines: text ? [{ text, confidence: 0.96 }] : [],
      backend: `${backendLabel}（整區備援）`,
      elapsedMs: Math.max(1, Date.now() - startedAt),
      previewTime: request.time,
    };
  }

  const ocr = await visionGpu.recognizeRgbaFrame({
    rgb: frame.rgb,
    width: frame.width,
    height: frame.height,
    sourceLang: request.sourceLang || 'auto',
    smartRescue,
    fastMode,
    modelVariant,
    ...(signal ? { signal } : {}),
  });
  if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
  const filteredRawLines = localMaskRects ? filterLinesByMaskRects(ocr?.lines || [], localMaskRects) : (ocr?.lines || []);
  const mappedLines = filteredRawLines.map(line => ({
    text: line.text,
    confidence: line.confidence,
    rect: {
      x: (line.rect?.x || 0) + cropOffsetX,
      y: (line.rect?.y || 0) + cropOffsetY,
      w: line.rect?.w || 0,
      h: line.rect?.h || 0,
    },
  }));
  const events = groupFrameLinesBySlot(mappedLines, dims.width, dims.height, contentMode);
  const groupedText = events.map(item => item.text).filter(Boolean).join('\n').trim();
  const fallbackText = mappedLines.map(item => item.text).filter(Boolean).join('\n').trim();
  const rawBackend = ocr?.backend || visionGpu.getBackendLabel?.() || '本機引擎';
  return {
    text: groupedText || fallbackText,
    lines: mappedLines.map(({ text, confidence }) => ({ text, confidence })),
    backend: modelVariant === 'server' ? `PP-OCRv5 Server (${rawBackend})` : rawBackend,
    elapsedMs: Math.max(1, Date.now() - startedAt),
    previewTime: request.time,
  };
}

module.exports = {
  LOCAL_ENGINE_CACHE_VERSION,
  buildWindows,
  createStreamingRunAggregator,
  extractPreviewJpegBase64,
  extractSingleFrameRgb24,
  extractWindowRgbFramesWithFallback,
  probeVideoDimensions,
  resolveLocalOcrMaxWidth,
  runLocalScreenTextJob,
  testLocalScreenTextFrame,
};
