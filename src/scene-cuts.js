/* ==============================================================================
   SUB Tool — 鏡頭切換偵測映射、專案持久化、吸附與導航核心 ("src/scene-cuts.js")
   ==============================================================================
   職責：
   1. 正規化與管理隨專案保存的來源切鏡清單 State.sceneCuts（支援 .subtool 存讀檔與 Undo/Redo）。
   2. 將來源時間切鏡點依目前視訊軌片段（含修剪、變速、反轉、多段配置）映射至時間軸影格格網，
      並支援跨電腦／網頁版以母素材路徑或檔名自動匹配，重開專案免再次辨識。
   3. 提供時間軸拖曳吸附點、I/O 打點微距貼齊與上／下一個切鏡跳轉計算。
   4. 協調桌面端 FFmpeg 自適應多特徵偵測與網頁端離線自適應畫格分析。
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
  low: 0.48,
});

const MAX_CUTS_PER_SOURCE = 25000;

export function thresholdForSensitivity(sensitivity = 'medium') {
  return SCENE_SENSITIVITY_THRESHOLDS[sensitivity] ?? SCENE_SENSITIVITY_THRESHOLDS.medium;
}

function cleanFilePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  return rawPath.trim();
}

function normalizePathKey(rawPath) {
  const cleaned = cleanFilePath(rawPath);
  if (!cleaned) return '';
  return cleaned.replace(/\\/g, '/').toLowerCase();
}

function extractBaseName(rawNameOrPath) {
  if (typeof rawNameOrPath !== 'string') return '';
  const trimmed = rawNameOrPath.trim();
  if (!trimmed) return '';
  const base = trimmed.replace(/\\/g, '/').split('/').pop() || '';
  return base.trim();
}

export function normalizeSceneCutEntries(rawCuts) {
  if (!Array.isArray(rawCuts) || !rawCuts.length) return [];
  const out = [];
  for (let i = 0; i < rawCuts.length && out.length < MAX_CUTS_PER_SOURCE; i++) {
    const item = rawCuts[i];
    if (!item || typeof item !== 'object') continue;
    const t = Number(item.t);
    const s = Number(item.s);
    if (!Number.isFinite(t) || t < 0 || !Number.isFinite(s) || s <= 0) continue;
    out.push({
      t: Math.round(t * 1e6) / 1e6,
      s: Math.round(Math.min(1, s) * 10000) / 10000,
    });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/**
 * 正規化可寫入 .subtool 專案檔與 State.sceneCuts 的切鏡資料集合。
 * 網頁版不保留本機絕對路徑（keepPaths=false），改以檔名 name 對應重開後的素材。
 */
export function normalizeProjectSceneCuts(rawRecords, { keepPaths = true } = {}) {
  if (!Array.isArray(rawRecords) || !rawRecords.length) return [];
  const byIdentity = new Map();
  for (const rec of rawRecords) {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const rawPath = cleanFilePath(rec.path);
    const name = extractBaseName(rec.name) || extractBaseName(rawPath) || null;
    const pathVal = keepPaths && rawPath ? rawPath : null;
    if (!pathVal && !name) continue;
    const cuts = normalizeSceneCutEntries(rec.cuts);
    const idKey = pathVal ? `p:${normalizePathKey(pathVal)}` : `n:${name.toLowerCase()}`;
    const size = Number.isFinite(Number(rec.size)) && Number(rec.size) > 0 ? Math.floor(Number(rec.size)) : undefined;
    byIdentity.set(idKey, {
      ...(pathVal ? { path: pathVal } : {}),
      ...(name ? { name } : {}),
      ...(size ? { size } : {}),
      cuts,
    });
  }
  return [...byIdentity.values()];
}

export function clipSceneCutSourceKey(clip, state = State) {
  if (!clip || isStillClip(clip)) return null;
  const mother = audioMotherPath(clip) || (clip.primary ? state?.mediaPath : null);
  if (typeof mother === 'string' && mother.trim()) return `path:${mother.trim()}`;
  const webUrl = clip?.web?.url;
  if (typeof webUrl === 'string' && webUrl.trim()) return `web:${webUrl.trim()}`;
  const name = extractBaseName(clip?.name) || (clip.primary ? extractBaseName(state?.mediaName) : '');
  if (name) return `name:${name}`;
  return null;
}

function resolveRawCutsForClip(clip, sourceCuts, state = State) {
  if (!clip || isStillClip(clip)) return null;
  if (sourceCuts instanceof Map) {
    const key = clipSceneCutSourceKey(clip, state);
    return key ? (sourceCuts.get(key) || null) : null;
  }
  const records = Array.isArray(sourceCuts) ? sourceCuts : [];
  if (!records.length) return null;

  const mother = cleanFilePath(audioMotherPath(clip) || (clip.primary ? state?.mediaPath : null));
  if (mother) {
    const normMother = normalizePathKey(mother);
    const exactMatch = records.find(rec => rec?.path && normalizePathKey(rec.path) === normMother);
    if (exactMatch) return exactMatch.cuts || [];
  }

  const clipName = extractBaseName(clip.name)
    || extractBaseName(mother)
    || (clip.primary ? extractBaseName(state?.mediaName) : '');
  if (clipName) {
    const lowerName = clipName.toLowerCase();
    const nameMatch = records.find(rec => {
      const recName = extractBaseName(rec?.name) || extractBaseName(rec?.path);
      return recName && recName.toLowerCase() === lowerName;
    });
    if (nameMatch) return nameMatch.cuts || [];
  }
  return null;
}

/**
 * 將母素材來源切鏡點投影到專案時間軸並吸附至專案影格格網。
 * 嚴格遵守 FPS I3（snapTimeToFrame）與 I7（timelineTime 支援 offset/speed/reverse）。
 */
export function projectSceneCutsToTimeline({
  clips = State.clips,
  videoTracks = State.videoTracks,
  sourceCuts = State.sceneCuts,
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
    const rawCuts = resolveRawCutsForClip(clip, sourceCuts, state);
    if (!Array.isArray(rawCuts) || !rawCuts.length) continue;

    const inSec = Number(clip.in) || 0;
    const outSec = Number(clip.out) || 0;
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
  sourceCuts = State.sceneCuts,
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

/* ===== 執行期背景分析工作管理 ============================================== */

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

  const W = 96;
  const H = 54;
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

    const sampleStep = 1 / 12; // 12 Hz 離線取樣
    const totalPixels = W * H;
    let prevY = null;
    let prevHist = null;
    let prevLuma = 0;
    const samples = [];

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
      const currY = new Uint8Array(totalPixels);
      const currHist = new Uint16Array(12 * 16 + 48);
      let ySum = 0;
      let chromaDiff = 0;

      for (let r = 0, p = 0, i = 0; r < H; r++) {
        const gr = r < 18 ? 0 : (r < 36 ? 4 : 8);
        for (let c = 0; c < W; c++, p++, i += 4) {
          const R = data[i], G = data[i + 1], B = data[i + 2];
          const y = (R * 77 + G * 150 + B * 29) >> 8;
          currY[p] = y;
          ySum += y;
          const gc = gr + (c < 24 ? 0 : (c < 48 ? 1 : (c < 72 ? 2 : 3)));
          currHist[(gc << 4) | (y >> 4)]++;
          currHist[192 + (R >> 4)]++;
          currHist[208 + (G >> 4)]++;
          currHist[224 + (B >> 4)]++;
        }
      }
      const currLuma = ySum / totalPixels;
      if (prevY && prevHist) {
        let yDiff = 0;
        for (let p = 0; p < totalPixels; p++) yDiff += Math.abs(currY[p] - prevY[p]);
        let histDiff = 0;
        for (let b = 0; b < 192; b++) histDiff += Math.abs(currHist[b] - prevHist[b]);
        for (let b = 192; b < 240; b++) chromaDiff += Math.abs(currHist[b] - prevHist[b]);
        const yMad = yDiff / totalPixels;
        const histDelta = (histDiff / (2 * totalPixels)) * 100 + (chromaDiff / (6 * totalPixels)) * 90;
        const avgLuma = (prevLuma + currLuma) * 0.5;
        const darkGain = avgLuma < 85 ? Math.min(1.9, 85 / Math.max(34, avgLuma)) : 1.0;
        const raw = (yMad * 0.65 + histDelta * 0.65) * darkGain;
        samples.push({ t, raw, yMad, histDelta });
      } else {
        samples.push({ t, raw: 0, yMad: 0, histDelta: 0 });
      }
      prevY = currY;
      prevHist = currHist;
      prevLuma = currLuma;
      onProgress?.({ phase: 'scanning', pct: Math.min(99, Math.round((t / duration) * 100)) });
    }

    // 自適應局部尖峰評分
    const cuts = [];
    const WND = 6;
    for (let i = 1; i < samples.length; i++) {
      const cur = samples[i];
      if (cur.raw < 4.2 || (cur.yMad < 1.8 && cur.histDelta < 3.5)) continue;
      if (i > 1 && cur.raw < samples[i - 1].raw) continue;
      if (i + 1 < samples.length && cur.raw < samples[i + 1].raw) continue;
      const nb = [];
      for (let k = Math.max(1, i - WND); k <= Math.min(samples.length - 1, i + WND); k++) {
        if (Math.abs(k - i) <= 1) continue;
        nb.push(samples[k].raw);
      }
      nb.sort((a, b) => a - b);
      const trimLen = Math.max(1, Math.floor(nb.length * 0.75));
      let sum = 0;
      for (let j = 0; j < trimLen; j++) sum += nb[j];
      const baseline = nb.length ? Math.max(1.8, sum / trimLen) : 1.8;
      const ratio = cur.raw / baseline;
      if (ratio < 1.75 && !(cur.raw >= 75 && ratio >= 1.35)) continue;
      const ratioScore = Math.min(1, Math.max(0, (ratio - 1.55) / 4.8));
      const magScore = Math.min(1, Math.max(0, (cur.raw - 4.5) / 30.0));
      const score = Math.round(Math.min(1, ratioScore * 0.58 + magScore * 0.42) * 10000) / 10000;
      if (score >= 0.14) {
        cuts.push({ t: Math.round(cur.t * 1e6) / 1e6, s: score });
      }
    }
    return cuts;
  } finally {
    probeVideo.pause();
    probeVideo.removeAttribute('src');
    probeVideo.load();
  }
}

function upsertSceneCutRecord(records, nextRecord) {
  const list = normalizeProjectSceneCuts(records, { keepPaths: true });
  const nextNormPath = nextRecord.path ? normalizePathKey(nextRecord.path) : '';
  const nextLowerName = nextRecord.name ? nextRecord.name.toLowerCase() : '';
  const filtered = list.filter(item => {
    if (nextNormPath && item.path && normalizePathKey(item.path) === nextNormPath) return false;
    if (!nextNormPath && nextLowerName && item.name && item.name.toLowerCase() === nextLowerName) return false;
    return true;
  });
  filtered.push({
    ...(nextRecord.path ? { path: nextRecord.path } : {}),
    ...(nextRecord.name ? { name: nextRecord.name } : {}),
    ...(nextRecord.size ? { size: nextRecord.size } : {}),
    cuts: normalizeSceneCutEntries(nextRecord.cuts),
  });
  return filtered;
}

export function getTimelineSceneCuts() {
  return projectSceneCutsToTimeline();
}

export function getActiveTimelineSceneCutTimes() {
  if (!Array.isArray(State.sceneCuts) || !State.sceneCuts.length) return [];
  return projectSceneCutsToTimeline().map(item => item.time);
}

export function hasDetectedSceneCuts() {
  return Array.isArray(State.sceneCuts) && State.sceneCuts.length > 0;
}

export function getSceneCutStatus() {
  const hasData = hasDetectedSceneCuts();
  const cuts = hasData ? projectSceneCutsToTimeline() : [];
  return {
    running: !!_activeJob,
    pct: _activeJob ? _activeJob.pct : null,
    phase: _activeJob ? _activeJob.phase : 'idle',
    hasData,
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

export function clearDetectedSceneCuts({ record = true } = {}) {
  cancelSceneCutDetection();
  if (!hasDetectedSceneCuts()) return false;
  State.sceneCuts = [];
  if (record) emit('history:record', '清除鏡頭切換標記');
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
    const motherPath = cleanFilePath(audioMotherPath(clip) || (clip.primary ? State.mediaPath : null));
    const name = extractBaseName(clip.name) || extractBaseName(motherPath) || (clip.primary ? extractBaseName(State.mediaName) : '');
    const webUrl = clip?.web?.url || null;
    sources.push({
      clip,
      key,
      path: motherPath || null,
      name: name || null,
      size: clip.primary && State.mediaSize > 0 ? State.mediaSize : 0,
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
  let updatedRecords = normalizeProjectSceneCuts(State.sceneCuts, { keepPaths: true });
  let mutated = false;

  try {
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      if (job.cancelled || !ownsWorkspace()) return { status: 'cancelled' };
      job.completedSources = i;

      if (!force) {
        const existing = resolveRawCutsForClip(source.clip, updatedRecords, State);
        if (Array.isArray(existing) && existing.length > 0) {
          anyCached = true;
          continue;
        }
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
        updatedRecords = upsertSceneCutRecord(updatedRecords, {
          path: source.path,
          name: source.name,
          size: source.size,
          cuts: Array.isArray(res?.cuts) ? res.cuts : [],
        });
        mutated = true;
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
        updatedRecords = upsertSceneCutRecord(updatedRecords, {
          path: null,
          name: source.name || 'video',
          size: source.size,
          cuts,
        });
        mutated = true;
      } else {
        throw new Error('找不到可讀取的影片來源，請確認母素材已連結');
      }
    }

    if (job.cancelled || !ownsWorkspace()) return { status: 'cancelled' };
    if (mutated) {
      State.sceneCuts = updatedRecords;
      emit('history:record', '偵測鏡頭切換');
    }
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
