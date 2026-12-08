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
import { sourceTime, timelineTime } from './sequence-time.js';
import { getExactFps, snapTimeToFrame } from './time.js';
import { emit } from './events.js';
import { audioMotherPath } from '../shared/audio-loudness.cjs';
import { fixedFrameTime, isStillClip } from '../shared/clip-visual.cjs';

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

function findSceneCutRecordIndexForClip(clip, records, state = State) {
  if (!clip || isStillClip(clip) || !Array.isArray(records) || !records.length) return -1;
  const mother = cleanFilePath(audioMotherPath(clip) || (clip.primary ? state?.mediaPath : null));
  if (mother) {
    const normMother = normalizePathKey(mother);
    const exactIdx = records.findIndex(rec => rec?.path && normalizePathKey(rec.path) === normMother);
    if (exactIdx >= 0) return exactIdx;
  }

  const clipName = extractBaseName(clip.name)
    || extractBaseName(mother)
    || (clip.primary ? extractBaseName(state?.mediaName) : '');
  if (clipName) {
    const lowerName = clipName.toLowerCase();
    const nameIdx = records.findIndex(rec => {
      const recName = extractBaseName(rec?.name) || extractBaseName(rec?.path);
      return recName && recName.toLowerCase() === lowerName;
    });
    if (nameIdx >= 0) return nameIdx;
  }
  return -1;
}

function resolveRawCutsForClip(clip, sourceCuts, state = State) {
  if (!clip || isStillClip(clip)) return null;
  if (sourceCuts instanceof Map) {
    const key = clipSceneCutSourceKey(clip, state);
    return key ? (sourceCuts.get(key) || null) : null;
  }
  const records = Array.isArray(sourceCuts) ? sourceCuts : [];
  const idx = findSceneCutRecordIndexForClip(clip, records, state);
  return idx >= 0 ? (records[idx].cuts || []) : null;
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
  const visibleClips = [];
  for (const clip of list) {
    if (!clip || clip.timelineVisible === false || isStillClip(clip)) continue;
    const vt = clip.vtrack || 0;
    if (videoTracks?.[vt] && videoTracks[vt].visible === false) continue;
    visibleClips.push(clip);
  }
  if (!visibleClips.length) return [];

  // 若已依切點將一段影片切分為相接的多段，兩段接縫處仍應保留切鏡刻度、導航與跨鏡檢查；
  // 單一片段的外側修剪頭尾則不計入。
  const seamFrames = new Set();
  if (visibleClips.length > 1) {
    const startFrames = new Set();
    const endFrames = new Set();
    for (const clip of visibleClips) {
      const inSec = Number(clip.in) || 0;
      const outSec = Number(clip.out) || 0;
      const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
      if (outSec <= inSec) continue;
      const startSec = Number(clip.offset) || 0;
      const endSec = startSec + (outSec - inSec) / speed;
      startFrames.add(Math.round(snapTimeToFrame(startSec, fps, dropFrame) * exactFps));
      endFrames.add(Math.round(snapTimeToFrame(endSec, fps, dropFrame) * exactFps));
    }
    for (const frame of startFrames) {
      if (endFrames.has(frame)) seamFrames.add(frame);
    }
  }

  const byFrame = new Map();

  for (const clip of visibleClips) {
    const rawCuts = resolveRawCutsForClip(clip, sourceCuts, state);
    if (!Array.isArray(rawCuts) || !rawCuts.length) continue;

    const inSec = Number(clip.in) || 0;
    const outSec = Number(clip.out) || 0;
    const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
    const edgeMargin = (0.6 / exactFps) * speed;
    if (outSec <= inSec) continue;
    const allowInterior = outSec > inSec + edgeMargin * 2;
    if (!allowInterior && !seamFrames.size) continue;

    for (const item of rawCuts) {
      if (!item || item.s < threshold) continue;
      const isInterior = allowInterior && item.t > inSec + edgeMargin && item.t < outSec - edgeMargin;
      if (!isInterior) {
        if (!seamFrames.size || item.t < inSec - edgeMargin || item.t > outSec + edgeMargin) continue;
      }
      const rawTimeline = timelineTime(item.t, clip);
      if (!Number.isFinite(rawTimeline) || rawTimeline < 0) continue;
      const snapped = snapTimeToFrame(rawTimeline, fps, dropFrame);
      const frame = Math.round(snapped * exactFps);
      if (!isInterior && !seamFrames.has(frame)) continue;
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

/* ===== 切鏡防跨鏡檢查與批次安全對齊（Shot-Change QC） ==================== */

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeShotChangeQcRules({
  dangerFrames = State.sceneCutQcDangerFrames,
  outGapFrames = State.sceneCutQcOutGapFrames,
  inGapFrames = State.sceneCutQcInGapFrames,
} = {}) {
  return {
    dangerFrames: clampInt(dangerFrames, 1, 12, 4),
    outGapFrames: clampInt(outGapFrames, 0, 6, 2),
    inGapFrames: clampInt(inGapFrames, 0, 6, 0),
  };
}

function sortedUniqueCutFrames(cutTimes, exactFps) {
  if (!Array.isArray(cutTimes) || !cutTimes.length) return [];
  const frames = [];
  for (const item of cutTimes) {
    const t = typeof item === 'number' ? item : item?.time;
    if (!Number.isFinite(t) || t < 0) continue;
    frames.push(Math.round(t * exactFps));
  }
  if (!frames.length) return [];
  frames.sort((a, b) => a - b);
  const unique = [frames[0]];
  for (let i = 1; i < frames.length; i++) {
    if (frames[i] !== frames[i - 1]) unique.push(frames[i]);
  }
  return unique;
}

function nearestCutFrame(frame, cutFrames) {
  const len = cutFrames.length;
  if (!len) return null;
  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cutFrames[mid] < frame) lo = mid + 1;
    else hi = mid;
  }
  let best = cutFrames[lo];
  if (lo > 0 && Math.abs(cutFrames[lo - 1] - frame) < Math.abs(best - frame)) {
    best = cutFrames[lo - 1];
  }
  return best;
}

/**
 * 檢查字幕軌中進點或出點落於切鏡危險區（尷尬跨鏡／緊貼切鏡）的字幕。
 * 嚴格於整數專案影格空間計算（FPS-SYNC I3）。
 */
export function auditShotChanges({
  cues = [],
  cutTimes = [],
  fps = State.fps,
  dangerFrames = State.sceneCutQcDangerFrames,
  outGapFrames = State.sceneCutQcOutGapFrames,
  inGapFrames = State.sceneCutQcInGapFrames,
} = {}) {
  const rules = normalizeShotChangeQcRules({ dangerFrames, outGapFrames, inGapFrames });
  const exactFps = getExactFps(fps || 24);
  const cutFrames = sortedUniqueCutFrames(cutTimes, exactFps);
  if (!cutFrames.length || !Array.isArray(cues) || !cues.length) return [];

  const issues = [];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue || cue.timed === false) continue;
    const start = Number(cue.start);
    const end = Number(cue.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const startFrame = Math.round(start * exactFps);
    const endFrame = Math.round(end * exactFps);
    if (endFrame <= startFrame) continue;

    let startIssue = null;
    const cIn = nearestCutFrame(startFrame, cutFrames);
    if (cIn != null) {
      const targetIn = Math.max(0, cIn + rules.inGapFrames);
      const delta = startFrame - cIn;
      if (startFrame !== targetIn && startFrame >= cIn - rules.dangerFrames && startFrame <= cIn + rules.dangerFrames) {
        const reason = delta < 0
          ? `進點早於切鏡 ${-delta} 格`
          : (delta === 0 ? `進點落於切鏡格（建議後留 ${rules.inGapFrames} 格）` : `進點晚於切鏡 ${delta} 格`);
        startIssue = { cutFrame: cIn, currentFrame: startFrame, targetFrame: targetIn, deltaFrames: delta, reason };
      }
    }

    let endIssue = null;
    const cOut = nearestCutFrame(endFrame, cutFrames);
    if (cOut != null) {
      const targetOut = Math.max(0, cOut - rules.outGapFrames);
      const delta = endFrame - cOut;
      const inOutDanger = rules.outGapFrames > 0
        ? (endFrame > targetOut && endFrame <= cOut + rules.dangerFrames)
        : (endFrame !== cOut && endFrame >= cOut - rules.dangerFrames && endFrame <= cOut + rules.dangerFrames);
      if (inOutDanger) {
        const reason = delta > 0
          ? `出點跨切鏡 +${delta} 格`
          : (delta === 0
            ? `出點落於切鏡格（建議前收 ${rules.outGapFrames} 格）`
            : (rules.outGapFrames > 0 ? `出點緊貼切鏡前 ${-delta} 格` : `出點早於切鏡 ${-delta} 格`));
        endIssue = { cutFrame: cOut, currentFrame: endFrame, targetFrame: targetOut, deltaFrames: delta, reason };
      }
    }

    if (startIssue || endIssue) {
      const parts = [];
      if (startIssue) parts.push(startIssue.reason);
      if (endIssue) parts.push(endIssue.reason);
      issues.push({
        num: i + 1,
        cueId: cue.id || null,
        startIssue,
        endIssue,
        detail: parts.join('；'),
      });
    }
  }
  return issues;
}

/**
 * 規劃整軌切鏡安全邊界批次對齊方案：
 * - 不製造與前後字幕重疊
 * - 不反轉時間碼，且不將字幕壓縮至低於安全最短格數
 * - 所有時間以 snapTimeToFrame 寫回專案影格格網（FPS-SYNC I3）
 */
export function planShotChangeAlignments({
  cues = [],
  cutTimes = [],
  fps = State.fps,
  dropFrame = State.dropFrame,
  dangerFrames = State.sceneCutQcDangerFrames,
  outGapFrames = State.sceneCutQcOutGapFrames,
  inGapFrames = State.sceneCutQcInGapFrames,
} = {}) {
  const issues = auditShotChanges({ cues, cutTimes, fps, dangerFrames, outGapFrames, inGapFrames });
  if (!issues.length) return { updates: [], skipped: 0 };

  const exactFps = getExactFps(fps || 24);
  const issueByNum = new Map(issues.map(item => [item.num, item]));

  const timedEntries = [];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue || cue.timed === false) continue;
    const start = Number(cue.start);
    const end = Number(cue.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const startFrame = Math.round(start * exactFps);
    const endFrame = Math.round(end * exactFps);
    if (endFrame <= startFrame) continue;
    timedEntries.push({
      cue,
      num: i + 1,
      origStartFrame: startFrame,
      origEndFrame: endFrame,
      plannedStartFrame: startFrame,
      plannedEndFrame: endFrame,
      issue: issueByNum.get(i + 1) || null,
    });
  }
  timedEntries.sort((a, b) => a.origStartFrame - b.origStartFrame || a.origEndFrame - b.origEndFrame);

  const defaultMinDurFrames = Math.max(2, Math.round(exactFps * 0.25));
  const updates = [];
  let skipped = 0;

  for (let idx = 0; idx < timedEntries.length; idx++) {
    const entry = timedEntries[idx];
    const issue = entry.issue;
    if (!issue) continue;

    const prevEntry = idx > 0 ? timedEntries[idx - 1] : null;
    const nextEntry = idx + 1 < timedEntries.length ? timedEntries[idx + 1] : null;
    const origDur = entry.origEndFrame - entry.origStartFrame;
    const minDur = Math.max(1, Math.min(origDur, defaultMinDurFrames));

    let nextStart = entry.origStartFrame;
    let nextEnd = entry.origEndFrame;
    let wantedStart = false;
    let wantedEnd = false;

    if (issue.startIssue) {
      wantedStart = true;
      const target = issue.startIssue.targetFrame;
      const minAllowed = prevEntry ? prevEntry.plannedEndFrame : 0;
      if (target >= minAllowed) {
        nextStart = target;
      }
    }

    if (issue.endIssue) {
      wantedEnd = true;
      const target = issue.endIssue.targetFrame;
      const maxAllowed = nextEntry ? nextEntry.origStartFrame : Number.POSITIVE_INFINITY;
      if (target <= maxAllowed) {
        nextEnd = target;
      }
    }

    // 若雙邊同時調整導致反轉或過短，先嘗試僅修正單邊（優先修出點跨鏡），仍不安全則略過
    if (nextEnd - nextStart < minDur) {
      if (wantedEnd && nextEnd - entry.origStartFrame >= minDur) {
        nextStart = entry.origStartFrame;
      } else if (wantedStart && entry.origEndFrame - nextStart >= minDur) {
        nextEnd = entry.origEndFrame;
      } else {
        skipped += 1;
        continue;
      }
    }

    const startChanged = nextStart !== entry.origStartFrame;
    const endChanged = nextEnd !== entry.origEndFrame;
    if (!startChanged && !endChanged) {
      skipped += 1;
      continue;
    }

    entry.plannedStartFrame = nextStart;
    entry.plannedEndFrame = nextEnd;
    updates.push({
      cueId: entry.cue.id || null,
      num: entry.num,
      start: startChanged ? snapTimeToFrame(nextStart / exactFps, fps, dropFrame) : entry.cue.start,
      end: endChanged ? snapTimeToFrame(nextEnd / exactFps, fps, dropFrame) : entry.cue.end,
      startChanged,
      endChanged,
    });
  }

  return { updates, skipped };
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
    emit('scenecuts:progress');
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

/* ===== 手動新增／刪除鏡頭切點與一鍵切分片段規劃 ============================ */

function isDynamicVisibleClip(clip, state = State) {
  if (!clip || clip.timelineVisible === false || isStillClip(clip) || fixedFrameTime(clip) != null) return false;
  const vt = clip.vtrack || 0;
  if (state?.videoTracks?.[vt] && state.videoTracks[vt].visible === false) return false;
  return true;
}

function classifyClipCutPosition(clip, snappedTime, exactFps) {
  const inSec = Number(clip.in) || 0;
  const outSec = Number(clip.out) || 0;
  const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
  if (outSec <= inSec) return null;
  const startSec = Number(clip.offset) || 0;
  const endSec = startSec + (outSec - inSec) / speed;
  const eps = 0.05 / exactFps;
  if (snappedTime < startSec - eps || snappedTime > endSec + eps) return null;
  const edgeMargin = (0.6 / exactFps) * speed;
  const srcT = sourceTime(snappedTime, clip);
  if (srcT <= inSec + edgeMargin || srcT >= outSec - edgeMargin) {
    return { status: 'near-edge', clip, sourceTime: srcT };
  }
  return { status: 'inside', clip, sourceTime: srcT };
}

export function resolveSceneCutClipAtTimelineTime(timelineSec, { targetClip = null, state = State } = {}) {
  if (!Number.isFinite(timelineSec) || timelineSec < 0) return { status: 'no-clip', clip: null };
  const fps = state?.fps || 24;
  const dropFrame = Boolean(state?.dropFrame);
  const exactFps = getExactFps(fps);
  const snapped = snapTimeToFrame(timelineSec, fps, dropFrame);

  if (targetClip) {
    if (!isDynamicVisibleClip(targetClip, state)) return { status: 'no-clip', clip: null, time: snapped };
    const hit = classifyClipCutPosition(targetClip, snapped, exactFps);
    return hit ? { ...hit, time: snapped } : { status: 'no-clip', clip: null, time: snapped };
  }

  const clips = Array.isArray(state?.clips) ? state.clips : [];
  const selectedIds = new Set(
    Array.isArray(state?.selectedClipIds) && state.selectedClipIds.length
      ? state.selectedClipIds
      : (state?.selectedClipId ? [state.selectedClipId] : []),
  );

  let edgeFallback = null;
  // 優先檢查已選取的動態影片片段
  for (const clip of clips) {
    if (!selectedIds.has(clip?.id) || !isDynamicVisibleClip(clip, state)) continue;
    const hit = classifyClipCutPosition(clip, snapped, exactFps);
    if (hit?.status === 'inside') return { ...hit, time: snapped };
    if (hit && !edgeFallback) edgeFallback = { ...hit, time: snapped };
  }

  // 再依視訊軌由上而下找涵蓋該時間點的可見動態片段
  const ordered = clips
    .filter(clip => isDynamicVisibleClip(clip, state))
    .sort((a, b) => ((b.vtrack || 0) - (a.vtrack || 0)) || ((a.offset || 0) - (b.offset || 0)));
  for (const clip of ordered) {
    const hit = classifyClipCutPosition(clip, snapped, exactFps);
    if (hit?.status === 'inside') return { ...hit, time: snapped };
    if (hit && !edgeFallback) edgeFallback = { ...hit, time: snapped };
  }

  return edgeFallback || { status: 'no-clip', clip: null, time: snapped };
}

export function addManualSceneCutAtTimelineTime(timelineSec, { targetClip = null, record = true } = {}) {
  if (!Number.isFinite(timelineSec) || timelineSec < 0) {
    return { ok: false, status: 'no-clip' };
  }
  const fps = State.fps || 24;
  const dropFrame = Boolean(State.dropFrame);
  const exactFps = getExactFps(fps);
  const snapped = snapTimeToFrame(timelineSec, fps, dropFrame);
  const targetFrame = Math.round(snapped * exactFps);

  // 先檢查該格是否已存在生效中的切鏡點
  const activeProjected = targetClip
    ? projectSceneCutsToTimeline({ clips: [targetClip], videoTracks: [] })
    : projectSceneCutsToTimeline();
  if (activeProjected.some(item => item.frame === targetFrame)) {
    return { ok: false, status: 'already-exists', time: snapped, frame: targetFrame };
  }

  const resolved = resolveSceneCutClipAtTimelineTime(snapped, { targetClip, state: State });
  if (resolved.status !== 'inside' || !resolved.clip) {
    return { ok: false, status: resolved.status || 'no-clip', time: snapped, clip: resolved.clip || null };
  }

  const clip = resolved.clip;
  const motherPath = cleanFilePath(audioMotherPath(clip) || (clip.primary ? State.mediaPath : null));
  const name = extractBaseName(clip.name)
    || extractBaseName(motherPath)
    || (clip.primary ? extractBaseName(State.mediaName) : '')
    || 'video';
  const size = clip.primary && State.mediaSize > 0 ? State.mediaSize : 0;
  const srcT = Math.round(resolved.sourceTime * 1e6) / 1e6;

  const records = normalizeProjectSceneCuts(State.sceneCuts, { keepPaths: true });
  const recIdx = findSceneCutRecordIndexForClip(clip, records, State);
  const existingCuts = recIdx >= 0 ? (records[recIdx].cuts || []) : [];

  const inSec = Number(clip.in) || 0;
  const outSec = Number(clip.out) || 0;
  const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
  const edgeMargin = (0.6 / exactFps) * speed;

  // 若該格原本有低於目前靈敏度門檻的微弱切點，直接升級為手動切點 (s: 1)
  const keptCuts = existingCuts.filter(item => {
    if (!item || item.t <= inSec + edgeMargin || item.t >= outSec - edgeMargin) return true;
    const f = Math.round(snapTimeToFrame(timelineTime(item.t, clip), fps, dropFrame) * exactFps);
    return f !== targetFrame;
  });
  keptCuts.push({ t: srcT, s: 1 });

  let nextRecords;
  if (recIdx >= 0) {
    nextRecords = records.slice();
    nextRecords[recIdx] = {
      ...records[recIdx],
      cuts: normalizeSceneCutEntries(keptCuts),
    };
  } else {
    nextRecords = upsertSceneCutRecord(records, {
      path: motherPath || null,
      name,
      size,
      cuts: keptCuts,
    });
  }

  State.sceneCuts = nextRecords;
  if (!State.sceneCutGuides) {
    State.sceneCutGuides = true;
  }
  if (record) emit('history:record', '新增鏡頭切點');
  emit('scenecuts:changed');
  return { ok: true, status: 'added', time: snapped, frame: targetFrame, sourceTime: srcT, clip };
}

export function findRemovableSceneCutAt(timelineSec, { maxFrames = 2, targetClip = null } = {}) {
  if (!Number.isFinite(timelineSec) || timelineSec < 0) return null;
  const projected = targetClip
    ? projectSceneCutsToTimeline({ clips: [targetClip], videoTracks: [] })
    : projectSceneCutsToTimeline();
  if (!projected.length) return null;
  const exactFps = getExactFps(State.fps || 24);
  const frames = Math.max(0, Math.floor(Number(maxFrames) || 0));
  const maxDelta = (frames + 0.45) / exactFps;
  let best = null;
  let bestDist = maxDelta;
  for (const item of projected) {
    const dist = Math.abs(item.time - timelineSec);
    if (dist <= bestDist) {
      bestDist = dist;
      best = item;
    }
  }
  return best;
}

export function removeSceneCutAtTimelineTime(timelineSec, { maxFrames = 2, targetClip = null, record = true } = {}) {
  const hit = findRemovableSceneCutAt(timelineSec, { maxFrames, targetClip });
  if (!hit) {
    return { ok: false, status: 'no-cut' };
  }
  const fps = State.fps || 24;
  const dropFrame = Boolean(State.dropFrame);
  const exactFps = getExactFps(fps);
  const targetFrame = hit.frame;

  const records = normalizeProjectSceneCuts(State.sceneCuts, { keepPaths: true });
  if (!records.length) return { ok: false, status: 'no-cut' };

  const candidateClips = targetClip
    ? [targetClip]
    : (Array.isArray(State.clips) ? State.clips : []).filter(clip => isDynamicVisibleClip(clip, State));

  let removedCount = 0;
  for (const clip of candidateClips) {
    const recIdx = findSceneCutRecordIndexForClip(clip, records, State);
    if (recIdx < 0) continue;
    const inSec = Number(clip.in) || 0;
    const outSec = Number(clip.out) || 0;
    const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
    const edgeMargin = (0.6 / exactFps) * speed;
    const beforeLen = records[recIdx].cuts.length;
    records[recIdx] = {
      ...records[recIdx],
      cuts: records[recIdx].cuts.filter(item => {
        if (!item || item.t < inSec - edgeMargin || item.t > outSec + edgeMargin) return true;
        const f = Math.round(snapTimeToFrame(timelineTime(item.t, clip), fps, dropFrame) * exactFps);
        return f !== targetFrame;
      }),
    };
    removedCount += beforeLen - records[recIdx].cuts.length;
  }

  if (!removedCount) {
    return { ok: false, status: 'no-cut' };
  }

  State.sceneCuts = records.filter(rec => Array.isArray(rec.cuts) && rec.cuts.length > 0);
  if (record) emit('history:record', '刪除鏡頭切點');
  emit('scenecuts:changed');
  return { ok: true, status: 'removed', time: hit.time, frame: targetFrame, removedCount };
}

function validSceneCutSplitTimesForClip(clip, state = State) {
  if (!isDynamicVisibleClip(clip, state)) return [];
  if (clip.locked || state?.videoTracks?.[clip.vtrack || 0]?.locked) return [];
  const fps = state?.fps || 24;
  const dropFrame = Boolean(state?.dropFrame);
  const exactFps = getExactFps(fps);
  const minSeg = 0.6 / exactFps;
  const inSec = Number(clip.in) || 0;
  const outSec = Number(clip.out) || 0;
  const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
  if (outSec <= inSec) return [];
  const clipStart = Number(clip.offset) || 0;
  const clipEnd = clipStart + (outSec - inSec) / speed;

  const rawTimes = clipTimelineSceneCuts(clip, {
    sourceCuts: state?.sceneCuts,
    sensitivity: state?.sceneCutSensitivity,
    fps,
    dropFrame,
    state,
  });
  if (!rawTimes.length) return [];

  const accepted = [];
  let prevEdge = clipStart;
  for (const rawT of rawTimes) {
    const t = snapTimeToFrame(rawT, fps, dropFrame);
    if (t - prevEdge < minSeg || clipEnd - t < minSeg) continue;
    accepted.push(t);
    prevEdge = t;
  }
  return accepted;
}

export function planSceneCutClipSplits({ targetClips = null, state = State } = {}) {
  const allClips = Array.isArray(state?.clips) ? state.clips : [];
  if (Array.isArray(targetClips) && targetClips.length) {
    const plans = targetClips
      .filter(clip => clip && allClips.includes(clip))
      .map(clip => ({ clip, cutTimes: validSceneCutSplitTimesForClip(clip, state) }))
      .filter(plan => plan.cutTimes.length > 0);
    const cutCount = plans.reduce((sum, p) => sum + p.cutTimes.length, 0);
    return { scope: 'explicit', plans, cutCount, clipCount: plans.length };
  }

  const selectedIds = new Set(
    Array.isArray(state?.selectedClipIds) && state.selectedClipIds.length
      ? state.selectedClipIds
      : (state?.selectedClipId ? [state.selectedClipId] : []),
  );
  if (selectedIds.size > 0) {
    const selectedPlans = allClips
      .filter(clip => clip && selectedIds.has(clip.id))
      .map(clip => ({ clip, cutTimes: validSceneCutSplitTimesForClip(clip, state) }))
      .filter(plan => plan.cutTimes.length > 0);
    if (selectedPlans.length > 0) {
      const cutCount = selectedPlans.reduce((sum, p) => sum + p.cutTimes.length, 0);
      return { scope: 'selected', plans: selectedPlans, cutCount, clipCount: selectedPlans.length };
    }
  }

  const allPlans = allClips
    .map(clip => ({ clip, cutTimes: validSceneCutSplitTimesForClip(clip, state) }))
    .filter(plan => plan.cutTimes.length > 0);
  const cutCount = allPlans.reduce((sum, p) => sum + p.cutTimes.length, 0);
  return { scope: 'all', plans: allPlans, cutCount, clipCount: allPlans.length };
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
            emit('scenecuts:progress');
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
