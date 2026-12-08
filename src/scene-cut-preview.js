/* ==============================================================================
   SUB Tool — 鏡頭切點懸停雙格畫面比對預覽 ("src/scene-cut-preview.js")
   ==============================================================================
   職責：
   1. 計算時間軸切鏡點「前一格（藍框）」與「切點當格（紅框）」對應的母素材來源秒數
      （遵守 FPS-SYNC I3/I4/I7，支援修剪、變速、反轉、多軌疊層與已切開的片段接縫）。
   2. 透過桌面端 DESK.clipFrame 母素材快取或網頁端離線 video 取樣擷取雙格縮圖，
      搭配記憶體 LRU 快取、75ms 停駐防抖與單組佇列節流，快速滑過不塞爆解碼程序。
   3. 將藍／紅雙框比對預覽精準對齊時間軸切點垂直線（永不覆蓋上方 mpv 原生播放視窗）。
   ============================================================================== */

import * as StateMod from './state.js';
import { sourceTime } from './sequence-time.js';
import { getExactFps, snapTimeToFrame, secToEncore } from './time.js';
import { getActiveTimelineSceneCutTimes } from './scene-cuts.js';
import { audioMotherPath } from '../shared/audio-loudness.cjs';
import { fixedFrameTime, isStillClip } from '../shared/clip-visual.cjs';

const MAX_FRAME_CACHE_ENTRIES = 240;
const HOVER_SETTLE_MS = 75;
const RULER_HIT_RADIUS_PX = 7;
const VTRACK_HIT_RADIUS_PX = 6;

const _frameUrlCache = new Map();
const _inFlightFrames = new Map();

let _activeCutKey = null;
let _debounceTimer = null;
let _pairBusy = false;
let _queuedPairTask = null;
let _guardsBound = false;
let _cacheEpoch = 0;

let _webProbeVideo = null;
let _webProbeUrl = null;
let _webProbeChain = Promise.resolve();

function getState() {
  return StateMod.State;
}

function getDesk() {
  return StateMod.DESK || (typeof window !== 'undefined' ? window.subtool : null) || null;
}

function isDesktopEnv() {
  const desk = getDesk();
  return Boolean(StateMod.IS_DESKTOP || desk?.isDesktop);
}

function cleanPath(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

function disposeWebProbe() {
  if (!_webProbeVideo) return;
  try {
    _webProbeVideo.pause();
    _webProbeVideo.removeAttribute('src');
    _webProbeVideo.load();
  } catch (_) {}
  _webProbeVideo = null;
  _webProbeUrl = null;
}

export function resetSceneCutPreviewCache() {
  _cacheEpoch += 1;
  hideSceneCutHoverPreview();
  _frameUrlCache.clear();
  _inFlightFrames.clear();
  _queuedPairTask = null;
  disposeWebProbe();
}

function lruGet(key) {
  if (!key || !_frameUrlCache.has(key)) return null;
  const val = _frameUrlCache.get(key);
  _frameUrlCache.delete(key);
  _frameUrlCache.set(key, val);
  return val;
}

function lruSet(key, url) {
  if (!key || !url) return;
  if (_frameUrlCache.has(key)) _frameUrlCache.delete(key);
  _frameUrlCache.set(key, url);
  while (_frameUrlCache.size > MAX_FRAME_CACHE_ENTRIES) {
    const oldest = _frameUrlCache.keys().next().value;
    if (oldest === undefined) break;
    _frameUrlCache.delete(oldest);
  }
}

function findVisibleDynamicClipAt(timelineSec, state = getState()) {
  const clips = Array.isArray(state?.clips) ? state.clips : [];
  if (!clips.length) return null;
  let best = null;
  let bestTrack = -Infinity;
  for (const clip of clips) {
    if (!clip || clip.timelineVisible === false || isStillClip(clip)) continue;
    const vt = clip.vtrack || 0;
    if (state?.videoTracks?.[vt] && state.videoTracks[vt].visible === false) continue;
    const inSec = Number(clip.in) || 0;
    const outSec = Number(clip.out) || 0;
    const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
    if (outSec <= inSec) continue;
    const startSec = Number(clip.offset) || 0;
    const endSec = startSec + (outSec - inSec) / speed;
    if (timelineSec >= startSec - 1e-6 && timelineSec < endSec - 1e-6) {
      if (vt >= bestTrack) {
        best = clip;
        bestTrack = vt;
      }
    }
  }
  return best;
}

/**
 * 計算指定時間軸切點處「前一格（prev）」與「切點格（curr）」的精確來源取樣目標。
 * 以影格區間內側 1/4 格處取樣，避開片段接縫浮點邊界與 MKV 毫秒時基量化抖動。
 */
export function resolveSceneCutComparisonTargets(cutTimelineTime, { state = getState() } = {}) {
  const fps = state?.fps || 24;
  const dropFrame = Boolean(state?.dropFrame);
  const projectFps = getExactFps(fps);
  const snappedCut = snapTimeToFrame(Math.max(0, Number(cutTimelineTime) || 0), fps, dropFrame);
  const cutFrame = Math.max(0, Math.round(snappedCut * projectFps));

  const buildSide = frameIndex => {
    if (frameIndex < 0) {
      return {
        frame: -1,
        timelineTime: 0,
        timecode: '—',
        hasClip: false,
        clipId: null,
        cacheKey: null,
      };
    }
    const frameStartSec = frameIndex / projectFps;
    const displaySec = snapTimeToFrame(frameStartSec, fps, dropFrame);
    const timecode = secToEncore(displaySec, fps, dropFrame);
    const probeSec = (frameIndex + 0.25) / projectFps;
    const clip = findVisibleDynamicClipAt(probeSec, state);
    if (!clip) {
      return {
        frame: frameIndex,
        timelineTime: displaySec,
        timecode,
        hasClip: false,
        clipId: null,
        cacheKey: null,
      };
    }

    const sourceFps = getExactFps(clip.fps || fps);
    const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
    const frozen = fixedFrameTime(clip);
    let srcTime;
    if (frozen != null) {
      srcTime = frozen;
    } else {
      const deltaTimeline = Math.min(0.25 / projectFps, 0.25 / (sourceFps * speed));
      srcTime = sourceTime(frameStartSec + deltaTimeline, clip);
    }

    const minBound = Math.max(0, Number(clip.in) || 0);
    const rawOut = Number(clip.out) > 0 ? Number(clip.out) : Infinity;
    const rawDur = Number(clip.dur) > 0 ? Number(clip.dur) : Infinity;
    const rawMax = Math.min(rawOut, rawDur);
    const maxBound = Number.isFinite(rawMax)
      ? Math.max(minBound, rawMax - 1e-5)
      : Math.max(minBound, srcTime);
    srcTime = Math.round(Math.min(maxBound, Math.max(minBound, srcTime)) * 1e6) / 1e6;

    const motherPath = cleanPath(audioMotherPath(clip) || (clip.primary ? state?.mediaPath : null));
    const webUrl = typeof clip?.web?.url === 'string' && clip.web.url.trim() ? clip.web.url.trim() : null;
    const desk = getDesk();
    const useDesktop = Boolean(isDesktopEnv() && typeof desk?.clipFrame === 'function' && motherPath);
    const cacheKey = useDesktop
      ? `desk:${motherPath}|${srcTime.toFixed(6)}|${sourceFps}`
      : (webUrl ? `web:${webUrl}|${srcTime.toFixed(6)}` : null);

    return {
      frame: frameIndex,
      timelineTime: displaySec,
      timecode,
      hasClip: Boolean(cacheKey),
      clipId: clip.id || null,
      sourceTime: srcTime,
      sourceFps,
      motherPath: motherPath || null,
      webUrl,
      useDesktop,
      cacheKey,
    };
  };

  return {
    cutFrame,
    cutTime: snapTimeToFrame(cutFrame / projectFps, fps, dropFrame),
    prev: buildSide(cutFrame - 1),
    curr: buildSide(cutFrame),
  };
}

/**
 * 判斷時間軸游標是否停留在某個生效中的鏡頭切點標記上（時間尺菱形針或視訊軌切鏡虛線）。
 */
export function findHoveredTimelineSceneCut({
  x,
  y,
  rulerHeight = 26,
  vtracksHeight = 0,
  isOnTrimEdge = false,
  timeToX,
  state = getState(),
} = {}) {
  if (!state?.sceneCutGuides || typeof timeToX !== 'function') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || y < 0) return null;
  const onRuler = y <= rulerHeight;
  const onVtrack = !onRuler && y <= rulerHeight + Math.max(0, vtracksHeight);
  if (!onRuler && (!onVtrack || isOnTrimEdge)) return null;

  const cutTimes = getActiveTimelineSceneCutTimes();
  if (!cutTimes.length) return null;
  const maxPx = onRuler ? RULER_HIT_RADIUS_PX : VTRACK_HIT_RADIUS_PX;

  let best = null;
  let bestDist = maxPx;
  for (let i = 0; i < cutTimes.length; i++) {
    const ct = cutTimes[i];
    const dist = Math.abs(timeToX(ct) - x);
    if (dist <= bestDist) {
      bestDist = dist;
      best = ct;
    }
  }
  return best;
}

async function extractDesktopFrameUrl(target) {
  const desk = getDesk();
  if (!desk?.clipFrame || !target?.motherPath) return null;
  const result = await desk.clipFrame({
    path: target.motherPath,
    time: target.sourceTime,
    fps: target.sourceFps,
  });
  if (!result?.ok || !result.path) return null;
  if (typeof desk.fileURL === 'function') {
    return (await desk.fileURL(result.path)) || null;
  }
  return result.path;
}

function extractWebFrameUrl(target) {
  if (typeof document === 'undefined' || !target?.webUrl) return Promise.resolve(null);
  const run = async () => {
    if (!_webProbeVideo) {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.crossOrigin = 'anonymous';
      _webProbeVideo = v;
    }
    const video = _webProbeVideo;
    if (_webProbeUrl !== target.webUrl) {
      _webProbeUrl = target.webUrl;
      video.src = target.webUrl;
      await new Promise((resolve, reject) => {
        let timer = null;
        const onReady = () => { cleanup(); resolve(); };
        const onErr = () => { cleanup(); reject(new Error('無法載入影片縮圖')); };
        const cleanup = () => {
          clearTimeout(timer);
          video.removeEventListener('loadeddata', onReady);
          video.removeEventListener('error', onErr);
        };
        timer = setTimeout(() => { cleanup(); reject(new Error('影片縮圖載入逾時')); }, 6000);
        video.addEventListener('loadeddata', onReady, { once: true });
        video.addEventListener('error', onErr, { once: true });
      });
    }

    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
    const seekTime = Math.max(0, Math.min(dur - 0.001, target.sourceTime));
    if (Math.abs(video.currentTime - seekTime) > 1e-4 || video.readyState < 2) {
      await new Promise(resolve => {
        let timer = null;
        const finish = () => {
          clearTimeout(timer);
          video.removeEventListener('seeked', finish);
          video.removeEventListener('error', finish);
          resolve();
        };
        timer = setTimeout(finish, 4000);
        video.addEventListener('seeked', finish, { once: true });
        video.addEventListener('error', finish, { once: true });
        video.currentTime = seekTime;
      });
    }

    const vw = Number(video.videoWidth) || 0;
    const vh = Number(video.videoHeight) || 0;
    if (!vw || !vh || video.readyState < 2) return null;
    const outW = Math.min(360, vw);
    const outH = Math.max(1, Math.round((outW * vh) / vw));
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, outW, outH);
    return canvas.toDataURL('image/jpeg', 0.86);
  };

  const next = _webProbeChain.then(run, run);
  _webProbeChain = next.catch(() => null);
  return next;
}

function requestSingleFrameUrl(target) {
  if (!target?.hasClip || !target.cacheKey) return Promise.resolve(null);
  const cached = lruGet(target.cacheKey);
  if (cached) return Promise.resolve(cached);
  const existing = _inFlightFrames.get(target.cacheKey);
  if (existing) return existing;

  const task = (target.useDesktop ? extractDesktopFrameUrl(target) : extractWebFrameUrl(target))
    .then(url => {
      if (url) lruSet(target.cacheKey, url);
      return url || null;
    })
    .catch(() => null)
    .finally(() => {
      _inFlightFrames.delete(target.cacheKey);
    });

  _inFlightFrames.set(target.cacheKey, task);
  return task;
}

function scheduleLatestPairTask(fn) {
  if (!_pairBusy) {
    _pairBusy = true;
    Promise.resolve()
      .then(fn)
      .catch(() => {})
      .finally(() => {
        _pairBusy = false;
        const next = _queuedPairTask;
        _queuedPairTask = null;
        if (next) scheduleLatestPairTask(next);
      });
    return;
  }
  _queuedPairTask = fn;
}

function ensureDismissGuards() {
  if (_guardsBound || typeof window === 'undefined') return;
  _guardsBound = true;
  const dismiss = () => hideSceneCutHoverPreview();
  window.addEventListener('mousedown', dismiss, true);
  window.addEventListener('contextmenu', dismiss, true);
  window.addEventListener('keydown', dismiss, true);
  window.addEventListener('wheel', dismiss, { capture: true, passive: true });
  window.addEventListener('blur', dismiss);
  window.addEventListener('resize', dismiss);
}

function renderSideSlot(sidePrefix, sideTarget, url, { loading = false } = {}) {
  if (typeof document === 'undefined') return;
  const img = document.getElementById(`sceneCutHover${sidePrefix}Img`);
  const empty = document.getElementById(`sceneCutHover${sidePrefix}Empty`);
  const tc = document.getElementById(`sceneCutHover${sidePrefix}Tc`);
  if (tc) tc.textContent = sideTarget?.timecode || '—';
  if (!img || !empty) return;
  if (url) {
    if (img.getAttribute('src') !== url) img.setAttribute('src', url);
    img.hidden = false;
    empty.hidden = true;
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    empty.textContent = !sideTarget?.hasClip ? '無畫面' : (loading ? '載入中…' : '無法預覽');
    empty.hidden = false;
  }
}

function positionHoverOverlay(el, { cutClientX = 0, anchorTopClientY = 0, minTopClientY = 0, scrollRect = null } = {}) {
  if (!el || typeof window === 'undefined') return;
  const width = el.offsetWidth || 418;
  const height = el.offsetHeight || 122;
  const minLeft = Math.max(6, Math.round((scrollRect?.left ?? 0) + 6));
  const maxRight = Math.min(window.innerWidth - 6, Math.round((scrollRect?.right ?? window.innerWidth) - 6));
  const maxLeft = Math.max(minLeft, maxRight - width);
  const left = Math.max(minLeft, Math.min(maxLeft, Math.round(cutClientX - width / 2)));

  const minTop = Math.max(6, Math.round((minTopClientY || 0) + 4));
  const maxTop = Math.max(minTop, window.innerHeight - height - 8);
  const top = Math.max(minTop, Math.min(maxTop, Math.round((anchorTopClientY || minTop) + 4)));

  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

export function hideSceneCutHoverPreview() {
  if (_debounceTimer) {
    clearTimeout(_debounceTimer);
    _debounceTimer = null;
  }
  _queuedPairTask = null;
  _activeCutKey = null;
  if (typeof document === 'undefined') return;
  const el = document.getElementById('sceneCutHoverPreview');
  if (el && !el.hidden) {
    el.hidden = true;
    el.setAttribute('aria-hidden', 'true');
  }
}

export function updateSceneCutHoverPreview({
  cutTime,
  cutClientX = 0,
  anchorTopClientY = 0,
  minTopClientY = 0,
  scrollRect = null,
} = {}) {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('sceneCutHoverPreview');
  if (!el) return;
  ensureDismissGuards();

  const targets = resolveSceneCutComparisonTargets(cutTime);
  const cutKey = `${targets.cutFrame}|${targets.prev.cacheKey || 'none'}|${targets.curr.cacheKey || 'none'}`;

  if (_activeCutKey === cutKey && !el.hidden) {
    positionHoverOverlay(el, { cutClientX, anchorTopClientY, minTopClientY, scrollRect });
    return;
  }

  if (_debounceTimer) {
    clearTimeout(_debounceTimer);
    _debounceTimer = null;
  }
  _activeCutKey = cutKey;

  const prevCached = targets.prev.cacheKey ? lruGet(targets.prev.cacheKey) : null;
  const currCached = targets.curr.cacheKey ? lruGet(targets.curr.cacheKey) : null;

  renderSideSlot('Prev', targets.prev, prevCached, { loading: targets.prev.hasClip && !prevCached });
  renderSideSlot('Curr', targets.curr, currCached, { loading: targets.curr.hasClip && !currCached });

  el.hidden = false;
  el.setAttribute('aria-hidden', 'false');
  positionHoverOverlay(el, { cutClientX, anchorTopClientY, minTopClientY, scrollRect });

  const needPrev = targets.prev.hasClip && !prevCached;
  const needCurr = targets.curr.hasClip && !currCached;
  if (!needPrev && !needCurr) return;

  const epoch = _cacheEpoch;

  _debounceTimer = setTimeout(() => {
    _debounceTimer = null;
    if (_activeCutKey !== cutKey || _cacheEpoch !== epoch) return;
    scheduleLatestPairTask(async () => {
      if (_activeCutKey !== cutKey || _cacheEpoch !== epoch) return;
      const [prevUrl, currUrl] = await Promise.all([
        needPrev ? requestSingleFrameUrl(targets.prev) : Promise.resolve(prevCached),
        needCurr ? requestSingleFrameUrl(targets.curr) : Promise.resolve(currCached),
      ]);
      if (_activeCutKey !== cutKey || _cacheEpoch !== epoch) return;
      renderSideSlot('Prev', targets.prev, prevUrl, { loading: false });
      renderSideSlot('Curr', targets.curr, currUrl, { loading: false });
    });
  }, HOVER_SETTLE_MS);
}
