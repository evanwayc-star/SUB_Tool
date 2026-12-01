/* ==============================================================================
   SUB Tool — 母素材自適應多特徵鏡頭切換偵測與快取引擎 ("electron/scene-cut-runtime.js")
   ==============================================================================
   演算法設計：
   以 FFmpeg 解碼 96×54 YUV420p 串流並搭配 showinfo 取得逐格精確容器 PTS（完整支援 VFR、
   23.976/29.97 有理數時基與非零 timestampOffset）。對每格計算：
     1. 亮度平均絕對差（yMad）＋ 暗場動態增益補償（解決夜景／室內低對比整段漏檢）
     2. 色度平均絕對差（uvMad，捕捉同亮度不同色調的正反打切換）
     3. 4×3 十二宮格空間亮度與四象限色度直方圖差（抗平移搖鏡假陽性，捕捉構圖切換）
   最後以滾動視窗（前後 ±10 格截尾均值）計算局部突波倍率（Adaptive Peak Ratio），
   解決運動跟拍鏡頭切換被傳統 FFmpeg select='gt(scene)' 相消漏檢的問題。
   ============================================================================== */
'use strict';

const { spawn: nativeSpawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createClipCacheArtifact } = require('./clip-cache-artifact');
const { readRecord, writeRecord } = require('./audio-effect-cache');
const { sourceVideoTimestampFilter } = require('./media-source-clock');
const { sourceClockTime } = require('../shared/media-source-clock.cjs');

const CACHE_RECIPE_VERSION = 'scene-cuts-v2';
const BASE_SCENE_THRESHOLD = 0.14;
const MAX_STORED_SCENE_CUTS = 25000;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;

const FRAME_W = 96;
const FRAME_H = 54;
const Y_LEN = FRAME_W * FRAME_H; // 5184
const UV_LEN = (FRAME_W >> 1) * (FRAME_H >> 1); // 1296
const FRAME_BYTES = Y_LEN + UV_LEN * 2; // 7776 bytes
const HIST_BINS = 12 * 16 + 4 * 8 * 2; // 256 bins

const recipeKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function requireRequestId(requestId) {
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
    throw new TypeError('鏡頭切換偵測 requestId 格式不正確');
  }
  return requestId;
}

function validateSceneCutRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('缺少鏡頭切換偵測參數');
  }
  const { path: srcPath, requestId, force = false } = request;
  if (typeof srcPath !== 'string' || !srcPath.trim() || srcPath.length > 32767 || srcPath.includes('\0')) {
    throw new TypeError('缺少有效的母素材路徑');
  }
  requireRequestId(requestId);
  if (typeof force !== 'boolean') {
    throw new TypeError('鏡頭切換偵測 force 必須為布林值');
  }
  return { path: srcPath, requestId, force };
}

function buildSceneCutArgs(filePath, videoClock = null) {
  const tsPrefix = sourceVideoTimestampFilter(videoClock);
  const vf = `${tsPrefix}scale=${FRAME_W}:${FRAME_H}:flags=fast_bilinear,format=yuv420p,showinfo`;
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'info',
    '-i', filePath,
    '-map', '0:v:0',
    '-an', '-sn', '-dn',
    '-vf', vf,
    '-f', 'rawvideo',
    'pipe:1',
  ];
}

function parseShowinfoPtsLine(line) {
  if (!line || !line.includes('pts_time:')) return null;
  const m = /\bn:\s*(\d+)\s+pts:\s*\S+\s+pts_time:([+-]?\d+(?:\.\d+)?)/.exec(line);
  if (!m) return null;
  const index = Number(m[1]);
  const ptsTime = Number(m[2]);
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isFinite(ptsTime)) return null;
  return { index, ptsTime };
}

function computeYuv420FrameFeatures(frameBuf, histOut) {
  histOut.fill(0);
  let ySum = 0;
  for (let r = 0; r < FRAME_H; r++) {
    const gr = r < 18 ? 0 : (r < 36 ? 4 : 8);
    const rowOff = r * FRAME_W;
    for (let c = 0; c < FRAME_W; c++) {
      const y = frameBuf[rowOff + c];
      ySum += y;
      const gc = gr + (c < 24 ? 0 : (c < 48 ? 1 : (c < 72 ? 2 : 3)));
      histOut[(gc << 4) | (y >> 4)]++;
    }
  }
  const uOff = Y_LEN;
  const vOff = uOff + UV_LEN;
  const hw = FRAME_W >> 1;
  const hh = FRAME_H >> 1;
  const baseUv = 192;
  for (let r = 0; r < hh; r++) {
    const qr = r < (hh >> 1) ? 0 : 2;
    const rowU = uOff + r * hw;
    const rowV = vOff + r * hw;
    for (let c = 0; c < hw; c++) {
      const q = qr + (c < (hw >> 1) ? 0 : 1);
      histOut[baseUv + (q << 4) + (frameBuf[rowU + c] >> 5)]++;
      histOut[baseUv + (q << 4) + 8 + (frameBuf[rowV + c] >> 5)]++;
    }
  }
  return ySum / Y_LEN;
}

function computeFrameDeltaMetric(prevFrame, currFrame, prevHist, currHist, prevLuma, currLuma) {
  let yDiff = 0;
  for (let i = 0; i < Y_LEN; i++) yDiff += Math.abs(currFrame[i] - prevFrame[i]);
  let uvDiff = 0;
  for (let i = Y_LEN; i < FRAME_BYTES; i++) uvDiff += Math.abs(currFrame[i] - prevFrame[i]);

  let yHistDiff = 0;
  for (let i = 0; i < 192; i++) yHistDiff += Math.abs(currHist[i] - prevHist[i]);
  let uvHistDiff = 0;
  for (let i = 192; i < HIST_BINS; i++) uvHistDiff += Math.abs(currHist[i] - prevHist[i]);

  const yMad = yDiff / Y_LEN;
  const uvMad = uvDiff / (UV_LEN * 2);
  const histDelta = (yHistDiff / (2 * Y_LEN)) * 100 + (uvHistDiff / (4 * UV_LEN)) * 80;

  const avgLuma = (prevLuma + currLuma) * 0.5;
  const darkGain = avgLuma < 85 ? Math.min(1.9, 85 / Math.max(34, avgLuma)) : 1.0;
  const rawMetric = (yMad * 0.55 + uvMad * 1.35 + histDelta * 0.55) * darkGain;

  return { rawMetric, yMad, uvMad, histDelta };
}

/**
 * 對逐格變化指標序列執行滾動視窗自適應尖峰偵測，輸出母素材來源秒數與 [0, 1] 分數。
 */
function scoreAdaptiveSceneCuts({
  rawMetrics,
  yMads,
  uvMads,
  histDeltas,
  ptsSeconds,
  frameCount,
  videoClock = null,
  windowRadius = 10,
  minGapFrames = 5,
  baseThreshold = BASE_SCENE_THRESHOLD,
}) {
  const n = Math.min(frameCount, rawMetrics.length);
  if (n < 2) return [];
  const cuts = [];
  const scratchNeighbors = new Float64Array(windowRadius * 2 + 2);

  for (let i = 1; i < n; i++) {
    const raw = rawMetrics[i];
    if (raw < 4.2) continue;
    if (yMads[i] < 1.8 && uvMads[i] < 1.0 && histDeltas[i] < 3.5) continue;

    // 局部峰值條件（相等時取前一格，即新鏡頭的第一格）
    if (i > 1 && raw < rawMetrics[i - 1]) continue;
    if (i + 1 < n && raw < rawMetrics[i + 1]) continue;

    let nbCount = 0;
    const left = Math.max(1, i - windowRadius);
    const right = Math.min(n - 1, i + windowRadius);
    for (let k = left; k <= right; k++) {
      if (Math.abs(k - i) <= 1) continue;
      scratchNeighbors[nbCount++] = rawMetrics[k];
    }

    let baseline = 1.8;
    if (nbCount > 0) {
      const sub = scratchNeighbors.subarray(0, nbCount);
      sub.sort();
      const trimLen = Math.max(1, Math.floor(nbCount * 0.75));
      let sum = 0;
      for (let j = 0; j < trimLen; j++) sum += sub[j];
      baseline = Math.max(1.8, sum / trimLen);
    }

    const ratio = raw / baseline;
    // 搖鏡與連續爆閃抑制：除非是極巨幅全畫面切換（raw >= 75 且 ratio >= 1.35），否則局部突波須 >= 1.75 倍
    if (ratio < 1.75 && !(raw >= 75 && ratio >= 1.35)) continue;

    const ratioScore = Math.min(1, Math.max(0, (ratio - 1.55) / 4.8));
    const magScore = Math.min(1, Math.max(0, (raw - 4.5) / 30.0));
    const score = Math.round(Math.min(1, ratioScore * 0.58 + magScore * 0.42) * 10000) / 10000;
    if (score < baseThreshold) continue;

    const pts = i < ptsSeconds.length && Number.isFinite(ptsSeconds[i])
      ? ptsSeconds[i]
      : null;
    if (pts === null) continue;
    const sourceSec = Math.max(0, sourceClockTime(pts, videoClock));
    if (!Number.isFinite(sourceSec) || sourceSec <= 0) continue;

    const entry = {
      idx: i,
      t: Math.round(sourceSec * 1e6) / 1e6,
      s: score,
    };

    if (cuts.length && i - cuts[cuts.length - 1].idx < minGapFrames) {
      if (entry.s > cuts[cuts.length - 1].s) {
        cuts[cuts.length - 1] = entry;
      }
    } else if (cuts.length < MAX_STORED_SCENE_CUTS) {
      cuts.push(entry);
    }
  }

  return cuts.map(({ t, s }) => ({ t, s })).sort((a, b) => a.t - b.t);
}

class GrowableFloatArray {
  constructor(ArrayType = Float32Array, initialCapacity = 4096) {
    this.ArrayType = ArrayType;
    this.buf = new ArrayType(initialCapacity);
    this.length = 0;
  }

  push(val) {
    if (this.length >= this.buf.length) {
      const next = new this.ArrayType(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.length++] = val;
  }

  setAt(index, val) {
    while (index >= this.buf.length) {
      const next = new this.ArrayType(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[index] = val;
    if (index >= this.length) this.length = index + 1;
  }

  view() {
    return this.buf.subarray(0, this.length);
  }
}

function validCachedReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || receipt.version !== 2 || !Array.isArray(receipt.cuts)) return false;
  if (receipt.cuts.length > MAX_STORED_SCENE_CUTS) return false;
  return receipt.cuts.every(item =>
    item && typeof item === 'object'
    && typeof item.t === 'number' && Number.isFinite(item.t) && item.t >= 0
    && typeof item.s === 'number' && Number.isFinite(item.s) && item.s >= 0 && item.s <= 1
  );
}

function abortError() {
  const error = new Error('鏡頭切換偵測已取消');
  error.name = 'AbortError';
  return error;
}

function createSceneCutRuntime({
  getFFmpegPath,
  probe,
  fingerprintSource,
  withEffectCache,
  spawn = nativeSpawn,
  timeoutMs = 20 * 60 * 1000,
} = {}) {
  if (typeof getFFmpegPath !== 'function' || typeof spawn !== 'function') {
    throw new TypeError('鏡頭切換偵測 runtime 缺少必要 adapter');
  }
  const active = new Map();
  let closing = false;

  const stop = (entry, error) => {
    if (entry.settled || entry.failure) return false;
    entry.failure = error;
    entry.abort.abort();
    try { entry.child?.kill('SIGTERM'); } catch (_) {}
    entry.killTimer = setTimeout(() => {
      if (!entry.settled) { try { entry.child?.kill('SIGKILL'); } catch (_) {} }
    }, 1000);
    entry.killTimer.unref?.();
    return true;
  };

  const cancel = (sender, requestId) => {
    const id = requireRequestId(requestId);
    const entry = active.get(sender)?.get(id);
    return entry ? stop(entry, abortError()) : false;
  };

  const runFfmpegScan = (entry, sender, req, media, onProgress) => new Promise((resolve, reject) => {
    const binary = getFFmpegPath();
    if (!binary) {
      reject(new Error('找不到內建 ffmpeg，無法偵測鏡頭切換'));
      return;
    }

    const rawMetrics = new GrowableFloatArray(Float32Array, 8192);
    const yMads = new GrowableFloatArray(Float32Array, 8192);
    const uvMads = new GrowableFloatArray(Float32Array, 8192);
    const histDeltas = new GrowableFloatArray(Float32Array, 8192);
    const ptsSeconds = new GrowableFloatArray(Float64Array, 8192);

    let carry = Buffer.alloc(0);
    let prevFrame = Buffer.alloc(FRAME_BYTES);
    let hasPrev = false;
    let prevHist = new Uint16Array(HIST_BINS);
    let currHist = new Uint16Array(HIST_BINS);
    let prevLuma = 0;
    let frameCount = 0;

    let stderrRest = '';
    let stderrTail = '';
    let lastProgressReportAt = 0;
    const duration = Number(media?.duration) > 0 ? Number(media.duration) : 0;
    const nominalFps = Number(media?.video?.fps) > 0 ? Number(media.video.fps) : 24;

    const finish = (err = null) => {
      if (entry.settled) return;
      entry.settled = true;
      clearTimeout(entry.timer);
      clearTimeout(entry.killTimer);
      if (err) { reject(err); return; }
      if (stderrRest) {
        const parsed = parseShowinfoPtsLine(stderrRest);
        if (parsed) ptsSeconds.setAt(parsed.index, parsed.ptsTime);
        stderrRest = '';
      }
      // 若極少數尾端格未收到 showinfo 行，以名義格率安全補齊，不遺失尾格
      for (let i = 0; i < frameCount; i++) {
        if (i >= ptsSeconds.length || !Number.isFinite(ptsSeconds.buf[i])) {
          const prevT = i > 0 ? ptsSeconds.buf[i - 1] : 0;
          ptsSeconds.setAt(i, prevT + 1 / nominalFps);
        }
      }
      const cuts = scoreAdaptiveSceneCuts({
        rawMetrics: rawMetrics.view(),
        yMads: yMads.view(),
        uvMads: uvMads.view(),
        histDeltas: histDeltas.view(),
        ptsSeconds: ptsSeconds.view(),
        frameCount,
        videoClock: media?.video,
        baseThreshold: BASE_SCENE_THRESHOLD,
      });
      resolve(cuts);
    };

    const handleStderrLine = line => {
      const parsed = parseShowinfoPtsLine(line);
      if (parsed) {
        ptsSeconds.setAt(parsed.index, parsed.ptsTime);
        if (duration > 0 && typeof onProgress === 'function' && !entry.failure) {
          const now = Date.now();
          if (now - lastProgressReportAt >= 220) {
            lastProgressReportAt = now;
            const srcSec = Math.max(0, sourceClockTime(parsed.ptsTime, media?.video));
            const pct = Math.max(0, Math.min(99, Math.round((srcSec / duration) * 100)));
            onProgress({ phase: 'scanning', pct });
          }
        }
        return;
      }
      if (!line.includes('Parsed_showinfo')) {
        stderrTail = (stderrTail + '\n' + line).slice(-8192);
      }
    };

    try {
      entry.child = spawn(binary, buildSceneCutArgs(req.path, media?.video), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      entry.child.on('error', error => {
        if (entry.settled) return;
        if (Number.isInteger(entry.child.pid) && entry.child.pid > 0
          && entry.child.exitCode == null && entry.child.signalCode == null) {
          stop(entry, error);
          return;
        }
        finish(entry.failure || error);
      });
      entry.child.stdout.on('data', chunk => {
        if (entry.settled || entry.failure) return;
        const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        let pos = 0;
        while (pos + FRAME_BYTES <= buf.length) {
          const frame = buf.subarray(pos, pos + FRAME_BYTES);
          const currLuma = computeYuv420FrameFeatures(frame, currHist);
          if (hasPrev) {
            const delta = computeFrameDeltaMetric(prevFrame, frame, prevHist, currHist, prevLuma, currLuma);
            rawMetrics.push(delta.rawMetric);
            yMads.push(delta.yMad);
            uvMads.push(delta.uvMad);
            histDeltas.push(delta.histDelta);
          } else {
            rawMetrics.push(0);
            yMads.push(0);
            uvMads.push(0);
            histDeltas.push(0);
            hasPrev = true;
          }
          frame.copy(prevFrame, 0, 0, FRAME_BYTES);
          const tmpHist = prevHist;
          prevHist = currHist;
          currHist = tmpHist;
          prevLuma = currLuma;
          frameCount++;
          pos += FRAME_BYTES;
        }
        carry = pos < buf.length ? Buffer.from(buf.subarray(pos)) : Buffer.alloc(0);
      });
      entry.child.stderr.setEncoding('utf8');
      entry.child.stderr.on('data', chunk => {
        if (entry.settled) return;
        stderrRest += chunk;
        const lines = stderrRest.split(/\r?\n/);
        stderrRest = lines.pop() || '';
        for (const line of lines) handleStderrLine(line);
      });
      entry.child.once('close', code => {
        if (entry.failure) { finish(entry.failure); return; }
        if (code !== 0) {
          const reason = stderrTail.trim().split(/\r?\n/).slice(-4).join(' ').trim();
          finish(new Error(`鏡頭切換分析失敗 (${code})${reason ? '：' + reason : ''}`));
          return;
        }
        finish();
      });
      entry.timer = setTimeout(() => stop(entry, new Error('鏡頭切換分析逾時')), timeoutMs);
      entry.timer.unref?.();
      if (sender?.isDestroyed?.() || entry.failure) {
        entry.failure ||= abortError();
        try { entry.child.kill('SIGTERM'); } catch (_) {}
      }
    } catch (error) {
      finish(entry.failure || error);
    }
  });

  const detect = async (sender, rawRequest, { onProgress } = {}) => {
    const req = validateSceneCutRequest(rawRequest);
    if (closing || !sender || sender.isDestroyed?.()) throw abortError();
    let jobs = active.get(sender);
    if (!jobs) { jobs = new Map(); active.set(sender, jobs); }
    if (jobs.has(req.requestId)) throw new Error('鏡頭切換偵測 requestId 重複');

    const entry = {
      child: null,
      settled: false,
      failure: null,
      killTimer: null,
      timer: null,
      finished: null,
      abort: new AbortController(),
    };
    jobs.set(req.requestId, entry);
    const destroyed = () => stop(entry, abortError());
    sender.once?.('destroyed', destroyed);

    const work = async () => {
      const identity = typeof fingerprintSource === 'function' ? await fingerprintSource(req.path) : null;
      if (entry.failure || closing || sender.isDestroyed?.()) throw entry.failure || abortError();

      const readCached = async ({ directory, verify, sharedSourceKey, readLegacy }) => {
        const makeStore = (folder, id) => createClipCacheArtifact(folder, recipeKey(CACHE_RECIPE_VERSION, BASE_SCENE_THRESHOLD, id), 'json');
        const store = makeStore(directory, sharedSourceKey || identity);
        const bytes = await readRecord(store, MAX_CACHE_BYTES, verify)
          || await readLegacy?.(old => readRecord(makeStore(old.directory, identity), MAX_CACHE_BYTES, old.verify));
        if (!bytes) return null;
        let parsed = null;
        try { parsed = JSON.parse(bytes.toString('utf8')); } catch (_) { return null; }
        if (!validCachedReceipt(parsed)) return null;
        if (identity && typeof fingerprintSource === 'function' && await fingerprintSource(req.path) !== identity) {
          throw new Error('母素材在讀取切鏡快取期間已變更');
        }
        verify();
        return parsed;
      };

      if (!req.force && typeof withEffectCache === 'function' && identity) {
        try {
          onProgress?.({ phase: 'cache-check', pct: null });
          const hit = await withEffectCache(req.path, readCached);
          if (hit) {
            return { cuts: hit.cuts, cached: true, baseThreshold: BASE_SCENE_THRESHOLD };
          }
        } catch (error) {
          if (entry.failure || error?.name === 'AbortError') throw entry.failure || error;
        }
      }

      const media = typeof probe === 'function'
        ? await probe(req.path, { signal: entry.abort.signal })
        : null;
      if (entry.failure || closing || sender.isDestroyed?.()) throw entry.failure || abortError();
      if (media && !media.video) {
        return { cuts: [], cached: false, baseThreshold: BASE_SCENE_THRESHOLD };
      }

      onProgress?.({ phase: 'scanning', pct: 0 });
      const cuts = await runFfmpegScan(entry, sender, req, media, onProgress);
      if (identity && typeof fingerprintSource === 'function' && await fingerprintSource(req.path) !== identity) {
        throw new Error('母素材在鏡頭切換分析期間已變更');
      }

      if (typeof withEffectCache === 'function' && identity) {
        const receipt = { version: 2, baseThreshold: BASE_SCENE_THRESHOLD, cuts };
        try {
          await withEffectCache(req.path, async ({ directory, verify, sharedSourceKey }) => {
            const store = createClipCacheArtifact(directory, recipeKey(CACHE_RECIPE_VERSION, BASE_SCENE_THRESHOLD, sharedSourceKey || identity), 'json');
            await writeRecord(store, Buffer.from(JSON.stringify(receipt), 'utf8'), verify);
          });
        } catch (error) {
          if (!['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'SIDECAR_CACHE_UNAVAILABLE'].includes(error?.code)) {
            console.warn('[scene-cuts] 無法保存切鏡快取，仍回傳本次結果：', error?.message || error);
          }
        }
      }

      return { cuts, cached: false, baseThreshold: BASE_SCENE_THRESHOLD };
    };

    entry.finished = work();
    try {
      return await entry.finished;
    } finally {
      entry.settled = true;
      clearTimeout(entry.timer);
      clearTimeout(entry.killTimer);
      sender.removeListener?.('destroyed', destroyed);
      if (jobs.get(req.requestId) === entry) jobs.delete(req.requestId);
      if (!jobs.size && active.get(sender) === jobs) active.delete(sender);
    }
  };

  const cancelAllAndWait = async ({ timeoutMs: shutdownTimeoutMs = 10000 } = {}) => {
    closing = true;
    const entries = [...active.values()].flatMap(jobs => [...jobs.values()]);
    for (const entry of entries) stop(entry, abortError());
    let timer;
    try {
      await Promise.race([
        Promise.allSettled(entries.map(entry => entry.finished)),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error('鏡頭切換 FFmpeg 尚未確認關閉');
            error.code = 'SCENE_CUT_TERMINATION_PENDING';
            reject(error);
          }, shutdownTimeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  };

  return Object.freeze({
    detect,
    cancel,
    cancelAllAndWait,
    resume: () => { closing = false; },
    activeCount: () => [...active.values()].reduce((sum, jobs) => sum + jobs.size, 0),
  });
}

module.exports = {
  CACHE_RECIPE_VERSION,
  BASE_SCENE_THRESHOLD,
  MAX_STORED_SCENE_CUTS,
  FRAME_W,
  FRAME_H,
  FRAME_BYTES,
  validateSceneCutRequest,
  buildSceneCutArgs,
  parseShowinfoPtsLine,
  computeYuv420FrameFeatures,
  computeFrameDeltaMetric,
  scoreAdaptiveSceneCuts,
  createSceneCutRuntime,
};
