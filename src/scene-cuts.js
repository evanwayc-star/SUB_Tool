/* ==============================================================================
   SUB Tool — 鏡頭切換偵測映射、吸附與導航核心 ("src/scene-cuts.js")
   ==============================================================================
   職責：
   1. 保存各母素材來源時間域的切鏡分數清單（{ t, s }[]）。
   2. 將來源時間切鏡點依目前視訊軌片段（含修剪、變速、反轉、多段配置）映射至時間軸影格格網。
   3. 提供時間軸拖曳吸附點、I/O 打點微距貼齊與上／下一個切鏡跳轉計算。
   4. 協調桌面端 FFmpeg 原生偵測（含 .subtool_Cache 快取）與網頁端離線畫格差分析。
   ============================================================================== */

import { State, IS_DESKTOP, DESK } from './state.js';
import { timelineTime } from './sequence-time.js';
import { getExactFps, snapTimeToFrame } from './time.js';
import { emit } from './events.js';
import { audioMotherPath } from '../shared/audio-loudness.cjs';
import { isStillClip } from '../shared/clip-visual.cjs';

export const SCENE_SENSITIVITY_THRESHOLDS = Object.freeze({
  high: 0.22,
  medium: 0.32,
  low: 0.45,
});

export function thresholdForSensitivity(sensitivity = 'medium') {
  return SCENE_SENSITIVITY_THRESHOLDS[sensitivity] ?? SCENE_SENSITIVITY_THRESHOLDS.medium;
}

export function clipSceneCutSourceKey(clip, state = State) {
  if (!clip || isStillClip(clip)) return null;
  const mother = audioMotherPath(clip) || (clip.primary ? state?.mediaPath : null);
  if (typeof mother === 'string' && mother.trim()) return `path:${mother.trim()}`;
  const webUrl = clip?.web?.url;
  if (typeof webUrl === 'string' && webUrl.trim()) return `web:${webUrl.trim()}`;
  return null;
}

/**
 * 將母素材來源切鏡點投影到專案時間軸並吸附至專案影格格網。
 * 嚴格遵守 FPS I3（snapTimeToFrame）與 I7（timelineTime 支援 offset/speed/reverse）。
 */
export function projectSceneCutsToTimeline({
  clips = State.clips,
  videoTracks = State.videoTracks,
  sourceCuts = _sourceCutStore,
  sensitivity = State.sceneCutSensitivity,
  fps = State.fps,
  dropFrame = State.dropFrame,
  state = State,
} = {}) {
  const list = Array.isArray(clips) ? clips : [];
  if (!list.length) return [];
  const threshold = thresholdForSensitivity(sensitivity);
  const exactFps = getExactFps(fps || 24);
  const byFrame = new Map();

  for (const clip of list) {
    if (!clip || clip.timelineVisible === false || isStillClip(clip)) continue;
    const vt = clip.vtrack || 0;
    if (videoTracks?.[vt] && videoTracks[vt].visible === false) continue;
    const key = clipSceneCutSourceKey(clip, state);
    if (!key) continue;
    const rawCuts = sourceCuts.get(key);
    if (!Array.isArray(rawCuts) || !rawCuts.length) continue;

    const inSec = Number(clip.in) || 0;
    const outSec = Number(clip.out) || 0;
    // 忽略緊貼片段自身剪接端點 1 格內的切鏡（片段端點本身已是時間軸邊界）
    const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
    const edgeMargin = (0.6 / exactFps) * speed;
    if (outSec <= inSec + edgeMargin * 2) continue;

    for (const item of rawCuts) {
      if (!item || item.s < threshold) continue;
      if (item.t <= inSec + edgeMargin || item.t >= outSec - edgeMargin) continue;
      const rawTimeline = timelineTime(item.t, clip);
      if (!Number.isFinite(rawTimeline) || rawTimeline < 0) continue;
      const snapped = snapTimeToFrame(rawTimeline, fps, dropFrame);
      const frame = Math.round(snapped * exactFps);
      const existing = byFrame.get(frame);
      if (!existing || item.s > existing.score) {
        byFrame.set(frame, {
          time: snapped,
          frame,
          score: item.s,
          clipId: clip.id || null,
        });
      }
    }
  }

  return [...byFrame.values()].sort((a, b) => a.frame - b.frame);
}

/**
 * 查詢某個影片片段區間內的時間軸切鏡秒數（供視訊區塊局部刻度繪製）。
 */
export function clipTimelineSceneCuts(clip, {
  sourceCuts = _sourceCutStore,
  sensitivity = State.sceneCutSensitivity,
  fps = State.fps,
  dropFrame = State.dropFrame,
  state = State,
} = {}) {
  if (!clip || isStillClip(clip)) return [];
  return projectSceneCutsToTimeline({
    clips: [clip],
    videoTracks: [],
    sourceCuts,
    sensitivity,
    fps,
    dropFrame,
    state,
  }).map(item => item.time);
}

/**
 * 若目標時間落在切鏡點 ±maxFrames 格內，回傳該切鏡點時間；否則回傳 null。
 */
export function findNearestSceneCutWithinFrames(time, cutTimes, fps = 24, maxFrames = 0) {
  const frames = Math.floor(Number(maxFrames) || 0);
  if (frames <= 0 || !Number.isFinite(time) || !Array.isArray(cutTimes) || !cutTimes.length) {
    return null;
  }
  const exactFps = getExactFps(fps || 24);
  const maxDelta = (frames + 0.05) / exactFps;
  let best = null;
  let bestDist = maxDelta;
  for (const cutTime of cutTimes) {
    const t = typeof cutTime === 'number' ? cutTime : cutTime?.time;
    if (!Number.isFinite(t)) continue;
    const dist = Math.abs(t - time);
    if (dist <= bestDist) {
      bestDist = dist;
      best = t;
    }
  }
  return best;
}

/**
 * 計算上一個／下一個切鏡跳轉目標時間（秒）。
 */
export function getSceneCutJump({ cutTimes = [], currentTime = 0, dir = 1, fps = 24 } = {}) {
  if (!Array.isArray(cutTimes) || !cutTimes.length) return null;
  const exactFps = getExactFps(fps || 24);
  const eps = 0.45 / exactFps;
  const times = cutTimes
    .map(item => (typeof item === 'number' ? item : item?.time))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (!times.length) return null;
  if (dir > 0) {
    return times.find(t => t > currentTime + eps) ?? null;
  }
  for (let i = times.length - 1; i >= 0; i--) {
    if (times[i] < currentTime - eps) return times[i];
  }
  return null;
}

/* ===== 執行期狀態與背景分析工作管理 ======================================== */

const _sourceCutStore = new Map();
let _jobSeq = 1;
let _activeJob = null;
let _unsubscribeProgress = null;

function ensureDesktopProgressSubscribed() {
  if (_unsubscribeProgress || !IS_DESKTOP || typeof DESK?.onSceneCutProgress !== 'function') return;
  _unsubscribeProgress = DESK.onSceneCutProgress(update => {
    if (!_activeJob || !update || update.requestId !== _activeJob.currentRequestId) return;
    const basePct = (_activeJob.completedSources / Math.max(1, _activeJob.totalSources)) * 100;
    const stepShare = 100 / Math.max(1, _activeJob.totalSources);
    const localPct = Number.isFinite(update.pct) ? update.pct : 0;
    _activeJob.pct = update.phase === 'cache-check'
      ? Math.round(basePct)
      : Math.min(99, Math.round(basePct + (localPct / 100) * stepShare));
    _activeJob.phase = update.phase || 'scanning';
    emit('scenecuts:changed');
  });
}

async function analyzeWebVideoSceneCuts(url, durationHint, signal, onProgress) {
  if (typeof document === 'undefined' || !url) return [];
  const probeVideo = document.createElement('video');
  probeVideo.muted = true;
  probeVideo.playsInline = true;
  probeVideo.preload = 'auto';
  probeVideo.crossOrigin = 'anonymous';

  const W = 64;
  const H = 36;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];

  const abortErr = () => {
    const err = new Error('鏡頭切換偵測已取消');
    err.name = 'AbortError';
    return err;
  };

  try {
    probeVideo.src = url;
    await new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortErr()); return; }
      const onLoaded = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); reject(new Error('瀏覽器無法讀取此影片畫面進行切鏡偵測')); };
      const onAbort = () => { cleanup(); reject(abortErr()); };
      const cleanup = () => {
        probeVideo.removeEventListener('loadeddata', onLoaded);
        probeVideo.removeEventListener('error', onErr);
        signal?.removeEventListener('abort', onAbort);
      };
      probeVideo.addEventListener('loadeddata', onLoaded, { once: true });
      probeVideo.addEventListener('error', onErr, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    const duration = Math.min(
      7200,
      Number.isFinite(probeVideo.duration) && probeVideo.duration > 0
        ? probeVideo.duration
        : (Number(durationHint) || 0),
    );
    if (!(duration > 0.25)) return [];

    const sampleStep = 0.1; // 10 Hz 取樣供網頁版快速分析
    const totalPixels = W * H;
    let prevLuma = null;
    const cuts = [];

    for (let t = 0; t < duration; t += sampleStep) {
      if (signal?.aborted) throw abortErr();
      await new Promise((resolve, reject) => {
        const onSeeked = () => { cleanup(); resolve(); };
        const onErr = () => { cleanup(); resolve(); };
        const onAbort = () => { cleanup(); reject(abortErr()); };
        const cleanup = () => {
          probeVideo.removeEventListener('seeked', onSeeked);
          probeVideo.removeEventListener('error', onErr);
          signal?.removeEventListener('abort', onAbort);
        };
        probeVideo.addEventListener('seeked', onSeeked, { once: true });
        probeVideo.addEventListener('error', onErr, { once: true });
        signal?.addEventListener('abort', onAbort, { once: true });
        probeVideo.currentTime = Math.min(duration - 0.001, t);
      });

      ctx.drawImage(probeVideo, 0, 0, W, H);
      const data = ctx.getImageData(0, 0, W, H).data;
      const currLuma = new Uint8Array(totalPixels);
      let diffSum = 0;
      for (let i = 0, p = 0; p < totalPixels; i += 4, p++) {
        const y = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
        currLuma[p] = y;
        if (prevLuma) diffSum += Math.abs(y - prevLuma[p]);
      }
      if (prevLuma && t > 0) {
        const score = diffSum / (totalPixels * 255);
        if (score >= 0.14) {
          cuts.push({
            t: Math.round(t * 1e6) / 1e6,
            s: Math.round(Math.min(1, score * 1.35) * 10000) / 10000,
          });
        }
      }
      prevLuma = currLuma;
      onProgress?.({ phase: 'scanning', pct: Math.min(99, Math.round((t / duration) * 100)) });
    }
    return cuts;
  } finally {
    probeVideo.pause();
    probeVideo.removeAttribute('src');
    probeVideo.load();
  }
}

export function getTimelineSceneCuts() {
  return projectSceneCutsToTimeline();
}

export function getActiveTimelineSceneCutTimes() {
  if (!_sourceCutStore.size) return [];
  return projectSceneCutsToTimeline().map(item => item.time);
}

export function hasDetectedSceneCuts() {
  return _sourceCutStore.size > 0;
}

export function getSceneCutStatus() {
  const cuts = _sourceCutStore.size ? projectSceneCutsToTimeline() : [];
  return {
    running: !!_activeJob,
    pct: _activeJob ? _activeJob.pct : null,
    phase: _activeJob ? _activeJob.phase : 'idle',
    hasData: _sourceCutStore.size > 0,
    cutCount: cuts.length,
    cuts,
  };
}

export function cancelSceneCutDetection() {
  if (!_activeJob) return false;
  const job = _activeJob;
  _activeJob = null;
  job.cancelled = true;
  job.abortController.abort();
  if (IS_DESKTOP && job.currentRequestId && typeof DESK?.cancelSceneCuts === 'function') {
    DESK.cancelSceneCuts(job.currentRequestId).catch(() => {});
  }
  emit('scenecuts:changed');
  return true;
}

export function clearDetectedSceneCuts() {
  cancelSceneCutDetection();
  if (!_sourceCutStore.size) return false;
  _sourceCutStore.clear();
  emit('scenecuts:changed');
  return true;
}

export async function runSceneCutDetection({ targetClip = null, force = false, ownsWorkspace = () => true } = {}) {
  if (_activeJob) return { status: 'busy' };

  const candidates = targetClip
    ? [targetClip]
    : (Array.isArray(State.clips) ? State.clips : []);

  const sources = [];
  const seenKeys = new Set();
  for (const clip of candidates) {
    if (!clip || isStillClip(clip) || clip.timelineVisible === false) continue;
    const key = clipSceneCutSourceKey(clip, State);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const motherPath = audioMotherPath(clip) || (clip.primary ? State.mediaPath : null);
    const webUrl = clip?.web?.url || null;
    sources.push({
      key,
      path: typeof motherPath === 'string' && motherPath.trim() ? motherPath.trim() : null,
      webUrl,
      duration: Number(clip.dur) || Number(State.duration) || 0,
    });
  }

  if (!sources.length) {
    return { status: 'no-video' };
  }

  ensureDesktopProgressSubscribed();
  const job = {
    id: `sc-${Date.now()}-${_jobSeq++}`,
    cancelled: false,
    abortController: new AbortController(),
    totalSources: sources.length,
    completedSources: 0,
    currentRequestId: null,
    pct: 0,
    phase: 'starting',
  };
  _activeJob = job;
  emit('scenecuts:changed');

  let anyCached = false;
  try {
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      if (job.cancelled || !ownsWorkspace()) return { status: 'cancelled' };
      job.completedSources = i;
      if (!force && _sourceCutStore.has(source.key)) {
        anyCached = true;
        continue;
      }

      if (IS_DESKTOP && source.path && typeof DESK?.detectSceneCuts === 'function') {
        const reqId = `${job.id}-${i + 1}`;
        job.currentRequestId = reqId;
        const res = await DESK.detectSceneCuts({
          path: source.path,
          requestId: reqId,
          force: !!force,
        });
        if (job.cancelled || !ownsWorkspace()) return { status: 'cancelled' };
        _sourceCutStore.set(source.key, Array.isArray(res?.cuts) ? res.cuts : []);
        if (res?.cached) anyCached = true;
      } else if (source.webUrl) {
        const cuts = await analyzeWebVideoSceneCuts(
          source.webUrl,
          source.duration,
          job.abortController.signal,
          update => {
            if (_activeJob !== job) return;
            const basePct = (i / sources.length) * 100;
            job.pct = Math.min(99, Math.round(basePct + ((update.pct || 0) / 100) * (100 / sources.length)));
            job.phase = update.phase || 'scanning';
            emit('scenecuts:changed');
          },
        );
        if (job.cancelled || !ownsWorkspace()) return { status: 'cancelled' };
        _sourceCutStore.set(source.key, cuts);
      } else {
        throw new Error('找不到可讀取的影片來源，請確認母素材已連結');
      }
    }

    if (job.cancelled || !ownsWorkspace()) return { status: 'cancelled' };
    const projected = projectSceneCutsToTimeline();
    return { status: 'completed', count: projected.length, cached: anyCached };
  } catch (error) {
    if (job.cancelled || error?.name === 'AbortError' || !ownsWorkspace()) {
      return { status: 'cancelled' };
    }
    throw error;
  } finally {
    if (_activeJob === job) {
      _activeJob = null;
    }
    emit('scenecuts:changed');
  }
}

export function pruneSceneCutStore() {
  const activeKeys = new Set((State.clips || []).map(c => clipSceneCutSourceKey(c, State)).filter(Boolean));
  let changed = false;
  for (const key of [..._sourceCutStore.keys()]) {
    if (!activeKeys.has(key)) {
      _sourceCutStore.delete(key);
      changed = true;
    }
  }
  if (changed) emit('scenecuts:changed');
}
