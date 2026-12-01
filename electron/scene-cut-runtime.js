/* ==============================================================================
   SUB Tool — 母素材鏡頭切換偵測與快取引擎 ("electron/scene-cut-runtime.js")
   ==============================================================================
   以唯讀方式透過 FFmpeg 分析已授權母素材的鏡頭切換分數，經容器時鐘對齊為母素材來源秒數，
   並將候選切鏡清單安全保存於素材旁 .subtool_Cache，供不同靈敏度即時篩選與跨專案重用。
   ============================================================================== */
'use strict';

const { spawn: nativeSpawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createClipCacheArtifact } = require('./clip-cache-artifact');
const { readRecord, writeRecord } = require('./audio-effect-cache');
const { sourceVideoTimestampFilter } = require('./media-source-clock');
const { sourceClockTime } = require('../shared/media-source-clock.cjs');

const BASE_SCENE_THRESHOLD = 0.14;
const MAX_STORED_SCENE_CUTS = 20000;
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;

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

function buildSceneCutArgs(filePath, videoClock = null, threshold = BASE_SCENE_THRESHOLD) {
  const tsPrefix = sourceVideoTimestampFilter(videoClock);
  const thr = Number(threshold).toFixed(3);
  const vf = `${tsPrefix}scale=min(320\\,iw):-2:flags=fast_bilinear,select=gt(scene\\,${thr}),metadata=print:file=-`;
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'info',
    '-stats',
    '-stats_period', '0.25',
    '-i', filePath,
    '-map', '0:v:0',
    '-an', '-sn', '-dn',
    '-vf', vf,
    '-f', 'null',
    '-',
  ];
}

function parseMetadataLineFactory(videoClock, outCuts) {
  let pendingPtsTime = null;
  return line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const ptsMatch = /\bpts_time:([+-]?\d+(?:\.\d+)?)/.exec(trimmed);
    if (ptsMatch) {
      const pts = Number(ptsMatch[1]);
      pendingPtsTime = Number.isFinite(pts) ? pts : null;
      return;
    }
    const scoreMatch = /^lavfi\.scene_score=([+-]?\d+(?:\.\d+)?)/.exec(trimmed);
    if (scoreMatch && pendingPtsTime !== null) {
      const score = Number(scoreMatch[1]);
      const sourceSec = Math.max(0, sourceClockTime(pendingPtsTime, videoClock));
      pendingPtsTime = null;
      if (Number.isFinite(score) && score >= BASE_SCENE_THRESHOLD && Number.isFinite(sourceSec) && sourceSec > 0) {
        if (outCuts.length < MAX_STORED_SCENE_CUTS) {
          outCuts.push({
            t: Math.round(sourceSec * 1e6) / 1e6,
            s: Math.round(Math.min(1, score) * 10000) / 10000,
          });
        }
      }
    }
  };
}

function parseFfmpegProgressTimeSeconds(chunkText) {
  let latest = null;
  const re = /\btime=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g;
  let m;
  while ((m = re.exec(chunkText))) {
    const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    if (Number.isFinite(sec) && sec >= 0) latest = sec;
  }
  return latest;
}

function validCachedReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || receipt.version !== 1 || !Array.isArray(receipt.cuts)) return false;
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
  timeoutMs = 15 * 60 * 1000,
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
    const cuts = [];
    const feedLine = parseMetadataLineFactory(media?.video, cuts);
    let stdoutRest = '';
    let stderrTail = '';
    const duration = Number(media?.duration) > 0 ? Number(media.duration) : 0;

    const finish = (err = null) => {
      if (entry.settled) return;
      entry.settled = true;
      clearTimeout(entry.timer);
      clearTimeout(entry.killTimer);
      if (err) { reject(err); return; }
      if (stdoutRest) {
        feedLine(stdoutRest);
        stdoutRest = '';
      }
      cuts.sort((a, b) => a.t - b.t);
      resolve(cuts);
    };

    try {
      entry.child = spawn(binary, buildSceneCutArgs(req.path, media?.video, BASE_SCENE_THRESHOLD), {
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
      entry.child.stdout.setEncoding('utf8');
      entry.child.stdout.on('data', chunk => {
        if (entry.settled || entry.failure) return;
        stdoutRest += chunk;
        const lines = stdoutRest.split(/\r?\n/);
        stdoutRest = lines.pop() || '';
        for (const line of lines) feedLine(line);
      });
      entry.child.stderr.setEncoding('utf8');
      entry.child.stderr.on('data', chunk => {
        if (entry.settled) return;
        stderrTail = (stderrTail + chunk).slice(-16384);
        if (duration > 0 && typeof onProgress === 'function' && !entry.failure) {
          const sec = parseFfmpegProgressTimeSeconds(chunk);
          if (sec !== null) {
            const pct = Math.max(0, Math.min(99, Math.round((sec / duration) * 100)));
            onProgress({ phase: 'scanning', pct, found: cuts.length });
          }
        }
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
        const makeStore = (folder, id) => createClipCacheArtifact(folder, recipeKey('scene-cuts-v1', BASE_SCENE_THRESHOLD, id), 'json');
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
          onProgress?.({ phase: 'cache-check', pct: null, found: 0 });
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

      onProgress?.({ phase: 'scanning', pct: 0, found: 0 });
      const cuts = await runFfmpegScan(entry, sender, req, media, onProgress);
      if (identity && typeof fingerprintSource === 'function' && await fingerprintSource(req.path) !== identity) {
        throw new Error('母素材在鏡頭切換分析期間已變更');
      }

      if (typeof withEffectCache === 'function' && identity) {
        const receipt = { version: 1, baseThreshold: BASE_SCENE_THRESHOLD, cuts };
        try {
          await withEffectCache(req.path, async ({ directory, verify, sharedSourceKey }) => {
            const store = createClipCacheArtifact(directory, recipeKey('scene-cuts-v1', BASE_SCENE_THRESHOLD, sharedSourceKey || identity), 'json');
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
  BASE_SCENE_THRESHOLD,
  MAX_STORED_SCENE_CUTS,
  validateSceneCutRequest,
  buildSceneCutArgs,
  parseMetadataLineFactory,
  parseFfmpegProgressTimeSeconds,
  createSceneCutRuntime,
};
