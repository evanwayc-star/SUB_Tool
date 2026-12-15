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
const { resolveExactSampleFps } = require('../shared/screen-text-options.cjs');

const LOCAL_ENGINE_CACHE_VERSION = 'subtool-local-ppocrv5-opencv-v1';
const WINDOW_SECONDS = 8.0;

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
 * O(1) 低記憶體串流字幕區段聚合器：
 * - 無文字候選格不保留任何 RGB 緩衝（0 bytes）
 * - 有文字候選的連續穩定區段僅保留首／中／尾代表格供時序中位數去噪，避免 24~60 FPS 逐格取樣佔用數 GB 記憶體
 */
function createStreamingRunAggregator(width, height, region) {
  const runs = [];
  let frameCount = 0;
  return {
    pushFrame(frame) {
      const fi = frameCount++;
      const sig = computeSubtitleFrameSignature(frame, width, height, region);
      const prev = runs.at(-1);
      if (prev && isSubtitleSignatureUnchanged(prev.sig, sig)) {
        prev.endIdx = fi;
        if (prev.sig.hasTextCandidate) {
          const rel = fi - prev.startIdx;
          prev.lastRgb = frame;
          if (rel === 1) {
            prev.midRgb = frame;
            prev.candRgb = frame;
            prev.candRel = 1;
          } else {
            if (rel >= prev.candRel + Math.max(1, Math.floor(rel / 4))) {
              prev.midRgb = prev.candRgb;
            }
            if ((rel & (rel - 1)) === 0) {
              prev.candRgb = frame;
              prev.candRel = rel;
            }
          }
        }
        return;
      }
      runs.push({
        startIdx: fi,
        endIdx: fi,
        sig,
        firstRgb: sig.hasTextCandidate ? frame : null,
        midRgb: sig.hasTextCandidate ? frame : null,
        lastRgb: sig.hasTextCandidate ? frame : null,
        candRgb: sig.hasTextCandidate ? frame : null,
        candRel: 0,
      });
    },
    finish() {
      for (const r of runs) {
        r.candRgb = null;
      }
      return { runs, frameCount };
    },
  };
}

function streamWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, fpsFilter, width, height, onFrame, { useHwaccel = false, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const frameBytes = width * height * 3;
    const args = [
      '-hide_banner', '-loglevel', 'error',
      ...(useHwaccel ? ['-hwaccel', 'auto'] : []),
      '-ss', winStart.toFixed(6),
      '-t', winDur.toFixed(6),
      '-i', videoPath,
      '-vf', `fps=${fpsFilter},scale=${width}:${height}:flags=bicubic`,
      '-pix_fmt', 'rgb24',
      '-f', 'rawvideo',
      'pipe:1',
    ];
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    onSpawn?.(child);

    let carry = Buffer.alloc(0);
    let stderr = '';

    child.stdout.on('data', chunk => {
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      while (carry.length >= frameBytes) {
        const frame = Uint8Array.prototype.slice.call(carry, 0, frameBytes);
        carry = carry.subarray(frameBytes);
        onFrame(frame);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `FFmpeg 擷取取樣畫格失敗 (code=${code})`));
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

async function streamWindowSubtitleRuns(ffmpegPath, videoPath, winStart, winDur, fpsRatio, width, height, region, opts = {}) {
  const runOnce = async useHwaccel => {
    const agg = createStreamingRunAggregator(width, height, region);
    await streamWindowRgbFrames(ffmpegPath, videoPath, winStart, winDur, fpsRatio, width, height, f => agg.pushFrame(f), { ...opts, useHwaccel });
    return agg.finish();
  };
  if (!opts?.useHwaccel) return runOnce(false);
  try {
    return await runOnce(true);
  } catch (err) {
    if (opts?.isCancelled?.()) throw err;
    return runOnce(false);
  }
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

async function extractPreviewJpegBase64(ffmpegPath, videoPath, previewTime, width, height, onSpawn, { spawnChild = spawn } = {}) {
  const maxWidth = Math.max(320, Math.min(1920, Math.round(Number(width) || 960)));
  const vf = width && height
    ? `scale=${width}:${height}:flags=bicubic`
    : `scale='min(iw,${maxWidth})':-2:flags=bicubic`;
  const runAt = async time => {
    const buf = await runProcessBuffer(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-ss', Math.max(0, time).toFixed(6),
      '-i', videoPath,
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
  const { rate: exactSampleFps, ratio: sampleFpsRatio } = resolveExactSampleFps(request.samplesPerSecond);
  const windows = buildWindows(request.start, request.end, exactSampleFps);
  const step = 1 / exactSampleFps;
  let cachedCount = 0;
  const cachePaths = windows.map(win => {
    const p = windowCacheFile(cacheDir, request, sourceEvidence, win);
    if (fs.existsSync(p)) cachedCount++;
    return p;
  });

  const srcDims = await probeVideoDimensions(ffprobePath, request.path, registerChild);
  if (isCancelled?.()) throw new Error('已取消畫面文字辨識');
  const dims = targetDimensions(srcDims.width, srcDims.height, request.frameWidth);
  const totalSampledFrames = Math.max(1, Math.ceil((request.end - request.start) * exactSampleFps - 1e-6));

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
      const { runs, frameCount } = await streamWindowSubtitleRuns(
        ffmpegPath,
        request.path,
        win.start,
        winDur,
        sampleFpsRatio,
        dims.width,
        dims.height,
        request.region,
        { onSpawn: registerChild, isCancelled }
      );
      if (isCancelled?.() || isSavingPartial?.()) break;

      const windowFrames = new Array(frameCount);
      let winOcrPasses = 0;

      // 每個穩定字幕區段只執行一次多格時序去噪 ＋ WebGPU PP-OCRv5 推論
      for (const run of runs) {
        if (isCancelled?.() || isSavingPartial?.()) break;
        let events = [];
        if (run.sig.hasTextCandidate && run.midRgb) {
          const spanLen = run.endIdx - run.startIdx + 1;
          const cleanRgb = spanLen >= 3 && run.firstRgb && run.lastRgb
            ? temporalMedianRgb24(run.firstRgb, run.midRgb, run.lastRgb)
            : run.midRgb;
          // 推論前立即釋放原始 RGB 緩衝，降低高 FPS 視窗峰值記憶體
          run.firstRgb = null;
          run.midRgb = null;
          run.lastRgb = null;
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
          const t = win.start + fi * step;
          if (t >= win.end - step * 1e-4) break;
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
  buildWindows,
  createStreamingRunAggregator,
  extractPreviewJpegBase64,
  extractWindowRgbFramesWithFallback,
  runLocalScreenTextJob,
};
