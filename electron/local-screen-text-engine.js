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
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const {
  computeSubtitleFrameSignature,
  isSubtitleSignatureUnchanged,
  rgb24ToRgbaCrop,
  temporalMedianRgb24,
  groupFrameLinesBySlot,
  stitchLocalCaptionTimeline,
} = require('./vision-opencv-ops');

const LOCAL_ENGINE_CACHE_VERSION = 'subtool-local-ppocrv5-opencv-v1';
const WINDOW_SECONDS = 8.0;

function sha256Hex(payload) {
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function evenDim(n) {
  const v = Math.max(32, Math.round(n));
  return v % 2 === 0 ? v : v - 1;
}

function runProcessBuffer(exe, args, { onSpawn, maxBytes = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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

async function probeVideoDimensions(ffprobePath, videoPath, onSpawn) {
  const out = await runProcessBuffer(ffprobePath, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'json',
    videoPath,
  ], { onSpawn, maxBytes: 256 * 1024 });
  const parsed = JSON.parse(out.toString('utf8'));
  const stream = parsed?.streams?.[0];
  const width = Number(stream?.width) || 1920;
  const height = Number(stream?.height) || 1080;
  return { width, height };
}

function targetDimensions(srcWidth, srcHeight, maxWidth) {
  const targetW = Math.min(srcWidth, maxWidth || 1920);
  const scale = targetW / Math.max(1, srcWidth);
  return {
    width: evenDim(srcWidth * scale),
    height: evenDim(srcHeight * scale),
  };
}

function buildWindows(start, end) {
  const windows = [];
  let cursor = start;
  let index = 0;
  while (cursor < end - 1e-6) {
    const winEnd = Math.min(end, cursor + WINDOW_SECONDS);
    windows.push({ index: index++, start: cursor, end: winEnd });
    cursor = winEnd;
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
    model: request.model,
    smartAccuracy: request.smartAccuracy,
    contentMode: request.contentMode || 'faithful',
    region: request.region || null,
  };
  return path.join(cacheDir, 'local-ocr-v1', `${sha256Hex(JSON.stringify(keyObj))}.json`);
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
 * 以 FFmpeg 串流讀取一個視窗內的所有 RGB24 取樣畫格。
 * 預設採多核 CPU 軟解：避免 Windows `-hwaccel auto`（DXVA2）在多 slice（>32）
 * 螢幕錄影 H.264 上靜默凍結 P 幀，且省略 GPU→CPU 回傳開銷。
 */
function extractWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, fps, width, height, { useHwaccel = false, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const frameBytes = width * height * 3;
    const args = [
      '-hide_banner', '-loglevel', 'error',
      ...(useHwaccel ? ['-hwaccel', 'auto'] : []),
      '-ss', winStart.toFixed(6),
      '-t', winDur.toFixed(6),
      '-i', videoPath,
      '-vf', `fps=${fps},scale=${width}:${height}:flags=bicubic`,
      '-pix_fmt', 'rgb24',
      '-f', 'rawvideo',
      'pipe:1',
    ];
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    onSpawn?.(child);

    const frames = [];
    let carry = Buffer.alloc(0);
    let stderr = '';

    child.stdout.on('data', chunk => {
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      while (carry.length >= frameBytes) {
        const frame = Uint8Array.prototype.slice.call(carry, 0, frameBytes);
        frames.push(frame);
        carry = carry.subarray(frameBytes);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve(frames);
      else reject(new Error(stderr.trim() || `FFmpeg 擷取取樣畫格失敗 (code=${code})`));
    });
  });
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

async function extractPreviewJpegBase64(ffmpegPath, videoPath, previewTime, width, height, onSpawn) {
  const buf = await runProcessBuffer(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error',
    '-ss', previewTime.toFixed(6),
    '-i', videoPath,
    '-frames:v', '1',
    '-vf', `scale=${width}:${height}:flags=bicubic`,
    '-q:v', '3',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1',
  ], { onSpawn, maxBytes: 4 * 1024 * 1024 });
  const b64 = buf.toString('base64');
  if (!b64.startsWith('/9j/')) throw new Error('無法擷取有效的本機預覽 JPEG 畫格');
  return b64;
}

/**
 * 執行本機離線預覽估計或整段畫面文字辨識。
 */
async function runLocalScreenTextJob({
  request,
  planOnly = false,
  cacheDir,
  ffmpegPath,
  ffprobePath,
  sourceEvidence,
  visionGpu,
  onProgress,
  onCheckpoint,
  isCancelled,
  isSavingPartial,
  registerChild,
}) {
  const windows = buildWindows(request.start, request.end);
  const step = 1 / request.samplesPerSecond;
  let cachedCount = 0;
  const cachePaths = windows.map(win => {
    const p = windowCacheFile(cacheDir, request, sourceEvidence, win);
    if (fs.existsSync(p)) cachedCount++;
    return p;
  });

  const srcDims = await probeVideoDimensions(ffprobePath, request.path, registerChild);
  if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
  const dims = targetDimensions(srcDims.width, srcDims.height, request.frameWidth);
  const totalSampledFrames = Math.max(1, Math.ceil((request.end - request.start) * request.samplesPerSecond));

  if (planOnly) {
    const previewTime = Math.min(request.end, request.start + Math.min(0.5, (request.end - request.start) * 0.5));
    const previewJpeg = await extractPreviewJpegBase64(ffmpegPath, request.path, previewTime, dims.width, dims.height, registerChild);
    const metrics = {
      stage: '本機離線',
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
      estimatedCostUsd: 0,
    };
    return { metrics, previewJpeg, previewTime };
  }

  const smartRescue = request.smartAccuracy !== false && request.model !== 'ppocr-v5-fast';
  const contentMode = request.contentMode || 'faithful';
  const allFrames = [];
  let completedWindows = 0;
  let runtimeCachedWindows = 0;
  let uniqueOcrPasses = 0;

  const currentMetrics = () => ({
    stage: `本機離線 (${visionGpu.getBackendLabel()})`,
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
    newRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    estimatedCostUsd: 0,
  });

  onProgress?.({
    progress: 0.01,
    metrics: currentMetrics(),
    message: '正在啟動本機 GPU 與 OpenCV 畫面文字辨識…',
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
    } else if (request.maxNewRequests === 0) {
      // maxNewRequests === 0 代表僅讀取既有快取
    } else {
      const winDur = win.end - win.start;
      const rawFrames = await extractWindowRgbFramesWithFallback(
        ffmpegPath,
        request.path,
        win.start,
        winDur,
        request.samplesPerSecond,
        dims.width,
        dims.height,
        { onSpawn: registerChild, isCancelled }
      );
      if (isCancelled?.() || isSavingPartial?.()) break;

      // 1. 計算每張取樣格的 OpenCV 字幕梯度特徵並將連續相同字幕格聚合成穩定區段
      const signatures = rawFrames.map(rgb => computeSubtitleFrameSignature(rgb, dims.width, dims.height, request.region));
      const runs = [];
      for (let i = 0; i < rawFrames.length; i++) {
        const prev = runs.at(-1);
        if (prev && isSubtitleSignatureUnchanged(prev.sig, signatures[i])) {
          prev.endIdx = i;
        } else {
          runs.push({ startIdx: i, endIdx: i, sig: signatures[i] });
        }
      }

      const windowFrames = new Array(rawFrames.length);
      let winOcrPasses = 0;

      // 2. 每個穩定字幕區段只執行一次多格時序去噪 ＋ WebGPU PP-OCRv5 推論
      for (const run of runs) {
        if (isCancelled?.() || isSavingPartial?.()) break;
        let events = [];
        if (run.sig.hasTextCandidate) {
          const spanLen = run.endIdx - run.startIdx + 1;
          const midIdx = run.startIdx + Math.floor(spanLen / 2);
          const cleanRgb = spanLen >= 3
            ? temporalMedianRgb24(rawFrames[run.startIdx], rawFrames[midIdx], rawFrames[run.endIdx])
            : rawFrames[midIdx];
          const crop = rgb24ToRgbaCrop(cleanRgb, dims.width, dims.height, request.region);
          const ocr = await visionGpu.recognizeRgbaFrame({
            rgba: crop.data,
            width: crop.width,
            height: crop.height,
            sourceLang: request.sourceLang,
            smartRescue,
          });
          winOcrPasses++;
          uniqueOcrPasses++;

          // 將區域裁切座標還原回完整畫面座標，確保 5 槽位分類精確無誤
          const mappedLines = (ocr.lines || []).map(line => ({
            text: line.text,
            confidence: line.confidence,
            rect: {
              x: line.rect.x + crop.offsetX,
              y: line.rect.y + crop.offsetY,
              w: line.rect.w,
              h: line.rect.h,
            },
          }));
          events = groupFrameLinesBySlot(mappedLines, dims.width, dims.height, contentMode);
        }

        for (let fi = run.startIdx; fi <= run.endIdx; fi++) {
          const t = Math.min(win.end, win.start + fi * step);
          windowFrames[fi] = { time: t, step, events };
        }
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
      message: `本機 ${visionGpu.getBackendLabel()} 辨識中（已完成 ${completedWindows}/${windows.length} 段，${cuesSoFar.length} 則字幕）…`,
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

module.exports = {
  LOCAL_ENGINE_CACHE_VERSION,
  extractWindowRgbFramesWithFallback,
  runLocalScreenTextJob,
};
