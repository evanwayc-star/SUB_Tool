/* ==============================================================================
   SUB Tool — 播放控制器與時鐘穿梭核心 (Transport Controller)
   ==============================================================================
   
   【架構與職責】
   深層模組：封裝播放狀態、JKL 穿梭速率計算、反向逐格定時器、
   時間軸微調 (Nudge)、邊界步進、字幕 In/Out 點設定與輸出範圍標記。
   
   對外提供小介面，完全隱藏定時器與跨領域同步細節。
   ============================================================================== */
import { $, video } from './dom.js';
import { State, deselect, focusTrackKind, cueSuffix } from './state.js';
import { fmtClock, snapTimeToFrame, getExactFps } from './time.js';
import { Media } from './media.js';
import { Seq } from './sequence.js';
import { selectCue, selectCueSingle, commitCueTimeEdit } from './subtitles.js';
import { detectOverlaps } from './subtitle-audit.js';
import { addCue, cueTrackLocked, subtitleTimeOnFrame, finalizeProvisionalCueEnds, planContainedCueRemovals, maybeSnapIoToSpeech } from './subtitle-model.js';
import { requestSubtitleRemoval } from './subtitle-removal-guard.js';
import { Project, ensureProjectSaved } from './project.js';
import { updatePlayhead, drawTimeline } from './timeline-renderer.js';
import { renderExportRangeIndicators } from './timeline-interaction-engine.js';
import { recordHistory } from './history.js';
import { updateNoteActive } from './notes.js';
import { emit, on } from './events.js';
import { setStatus, showOsd, showToast, renderCurrentTimecode } from './ui.js';
import {
  getActiveTimelineSceneCutTimes,
  hasDetectedSceneCuts,
  findNearestSceneCutWithinFrames,
  getSceneCutJump,
} from './scene-cuts.js';

/* 倒帶工作階段：集中管理方向、速率、取消、呈現節流與持續健康檢查。
   對外與 presentation port 一律使用時間軸時間；播放器來源時間只存在 Media 邊界內。 */
function createReverseShuttleSession({
  media,
  presentation,
  getExactFps,
  getMonitorRate = () => 1,
  onPresented,
  onReachedStart,
  onRestoreFailed,
  onAbandoned,
  now = () => performance.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  nativeStallMs = 400,
  nativeStartupGraceMs = 1200,
  snapFrame,
} = {}) {
  let active = false;
  let mode = 'idle';
  let rate = 1;
  let generation = 0;
  let fallbackTimer = null;
  let healthTimer = null;
  let anchorTime = 0;
  let anchorWallTime = 0;
  let lastZeroPresented = null;
  let lastNativePresented = null;
  let lastNativeProgressAt = 0;
  let nativeProgressSeen = false;
  let lastStopPromise = null;
  let lastStopFailed = false;
  let pendingDirectionRestore = null;
  let startingDirectionPromise = null;
  let ownsPlayback = () => true;

  function exactFps() {
    return Math.max(1, Number(getExactFps?.()) || 30);
  }

  function normalizedRate(value) {
    return Math.min(5, Math.max(0.1, Math.abs(Number(value) || 1)));
  }

  function clearTimers() {
    if (fallbackTimer != null) clearIntervalFn(fallbackTimer);
    if (healthTimer != null) clearIntervalFn(healthTimer);
    fallbackTimer = null;
    healthTimer = null;
  }

  function abandonStalePlayback(notify = false) {
    if (ownsPlayback()) return false;
    // reset／新定位已接管播放器；只清自己的工作，不能暫停或定位新工作區。
    active = false; mode = 'idle'; generation += 1;
    clearTimers();
    lastStopPromise = null; lastStopFailed = false;
    lastZeroPresented = null;
    pendingDirectionRestore = null; startingDirectionPromise = null;
    ownsPlayback = () => true;
    if (notify) onAbandoned?.();
    return true;
  }

  function current(token) {
    return active && token === generation && !abandonStalePlayback(true);
  }

  function latestPresentedTime({ allowDisplayFallback = true } = {}) {
    const rawObserved = presentation?.presentedTime?.();
    const observed = Number(rawObserved);
    if (rawObserved != null && rawObserved !== '' && Number.isFinite(observed)) return Math.max(0, observed);
    if (!allowDisplayFallback) return null;
    return Math.max(0, Number(media?.displayTime?.()) || 0);
  }

  function restoreForwardDirection() {
    return Promise.resolve(media?.setPlaybackDirection?.('forward')).catch(() => false);
  }

  function rememberStop(promise) {
    lastStopFailed = false;
    const stopping = Promise.resolve(promise).catch(() => false);
    lastStopPromise = stopping;
    stopping.then(restored => {
      if (lastStopPromise === stopping) lastStopFailed = restored === false;
    });
  }

  function finishAtStart(token, presentedTime) {
    if (!current(token)) return;
    onPresented?.(presentedTime);
    stop();
    onReachedStart?.();
  }

  function requestFallbackFrame(token) {
    if (!current(token) || mode !== 'fallback') return;
    const fps = exactFps();
    const elapsedSeconds = Math.max(0, (now() - anchorWallTime) / 1000);
    const rawTarget = Math.max(0, anchorTime - elapsedSeconds * rate);
    // FPS-SYNC (I3): 依格網吸附，若提供 snapFrame 則使用其精確 frame metadata
    const targetTime = Math.max(0, typeof snapFrame === 'function' ? snapFrame(rawTarget) : (Math.round(rawTarget * fps) / fps));
    Promise.resolve(presentation.request(targetTime)).then(result => {
      if (!current(token) || mode !== 'fallback') return;
      if (result?.status !== 'presented') return;
      const presentedTime = Number(result.presentedTime);
      if (!Number.isFinite(presentedTime)) return;
      if (targetTime === 0) {
        const stalledAtZero = lastZeroPresented != null && presentedTime >= lastZeroPresented - 1e-6;
        lastZeroPresented = presentedTime;
        if (presentedTime <= 1.5 / fps || stalledAtZero) {
          finishAtStart(token, Math.max(0, presentedTime));
          return;
        }
      } else {
        lastZeroPresented = null;
      }
      onPresented?.(presentedTime);
    }).catch(() => {});
  }

  function beginFallback(token, { restoreDirection = false } = {}) {
    if (!current(token)) return;
    if (healthTimer != null) clearIntervalFn(healthTimer);
    healthTimer = null;
    if (restoreDirection) {
      media?.pause?.();
      pendingDirectionRestore = restoreForwardDirection();
    } else {
      media?.pause?.();
    }
    media?.setRate?.(1);
    media?.setReverseShuttleMuted?.(true);
    presentation?.cancel?.('reverse-fallback-start');
    mode = 'fallback';
    lastZeroPresented = null;
    anchorTime = latestPresentedTime();
    anchorWallTime = now();
    const frameInterval = 1000 / Math.min(60, exactFps());
    const startFallback = restored => {
      if (!current(token) || mode !== 'fallback') return;
      if (restored === false) {
        stop();
        onRestoreFailed?.();
        return;
      }
      // 原生倒播必須先完全恢復正向，否則 fallback 的 seek 仍可能從後往前解讀。
      anchorTime = latestPresentedTime();
      anchorWallTime = now();
      fallbackTimer = setIntervalFn(() => requestFallbackFrame(token), frameInterval);
    };
    if (pendingDirectionRestore) {
      const restoring = pendingDirectionRestore;
      restoring.then(startFallback).finally(() => {
        if (pendingDirectionRestore === restoring) pendingDirectionRestore = null;
      });
    } else {
      startFallback();
    }
  }

  function monitorNative(token) {
    if (!current(token) || mode !== 'native') return;
    const observed = latestPresentedTime({ allowDisplayFallback: false });
    const currentWallTime = now();
    const minimumProgress = 0.25 / exactFps();
    if (observed != null && (lastNativePresented == null || observed < lastNativePresented - minimumProgress)) {
      lastNativePresented = observed;
      lastNativeProgressAt = currentWallTime;
      nativeProgressSeen = true;
      if (observed <= 0.5 / exactFps()) finishAtStart(token, Math.max(0, observed));
      return;
    }
    const frameAwareStallMs = Math.max(nativeStallMs, Math.ceil((3 / exactFps()) / Math.max(0.1, rate) * 1000));
    const allowedStall = nativeProgressSeen ? frameAwareStallMs : nativeStartupGraceMs;
    if (currentWallTime - lastNativeProgressAt >= allowedStall) {
      beginFallback(token, { restoreDirection: true });
    }
  }

  async function start(nextRate = -1) {
    abandonStalePlayback();
    if (active) return update(nextRate);
    ownsPlayback = media?.capturePlaybackTargetOwnership?.() || (() => true);
    active = true;
    rate = normalizedRate(nextRate);
    const token = ++generation;
    mode = 'starting';
    clearTimers();
    presentation?.cancel?.('reverse-started');
    // 前一輪 J/K 已停止時，先等來源與方向切回母素材，再開始新倒播。
    // 否則兩個非同步 loadfile 會交錯，舊來源的 file-loaded 會被新請求接走。
    if (lastStopPromise) await lastStopPromise;
    if (!current(token)) return false;
    media?.setReverseShuttleMuted?.(true);
    media?.pause?.();

    if (!media?.supportsNativeReverse?.()) {
      beginFallback(token);
      return false;
    }

    mode = 'starting-native';
    const directionPromise = Promise.resolve()
      .then(() => current(token) ? media.setPlaybackDirection('backward') : false)
      .catch(() => false);
    startingDirectionPromise = directionPromise;
    const enabled = await directionPromise;
    if (startingDirectionPromise === directionPromise) startingDirectionPromise = null;
    if (!current(token)) {
      // stop() 已接手等待這輪 backward 完成後恢復正向。
      return false;
    }
    if (enabled === false) {
      beginFallback(token);
      return false;
    }

    mode = 'native';
    media.setRate?.(rate);
    media.play?.();
    lastNativePresented = latestPresentedTime();
    lastNativeProgressAt = now();
    nativeProgressSeen = false;
    healthTimer = setIntervalFn(() => monitorNative(token), 100);
    return true;
  }

  function update(nextRate) {
    abandonStalePlayback();
    if (!active) return start(nextRate);
    rate = normalizedRate(nextRate);
    if (mode === 'native') {
      media?.setRate?.(rate);
    } else if (mode === 'fallback') {
      presentation?.cancel?.('reverse-speed-changed');
      lastZeroPresented = null;
      anchorTime = latestPresentedTime();
      anchorWallTime = now();
    }
    return Promise.resolve(mode === 'native');
  }

  function stop() {
    if (abandonStalePlayback()) return false;
    if (!active && mode === 'idle') {
      // 已失敗的還原不能當成可播放來源；下一次明確操作才重試。
      if (lastStopFailed) rememberStop(restoreForwardDirection());
      return false;
    }
    const stoppingMode = mode;
    const previousStop = lastStopPromise;
    active = false;
    generation += 1;
    lastZeroPresented = null;
    clearTimers();
    presentation?.cancel?.('reverse-stopped');
    media?.pause?.();
    if (stoppingMode === 'starting-native' && startingDirectionPromise) {
      rememberStop(startingDirectionPromise.then(enabled => enabled === false ? false : restoreForwardDirection()));
    } else if (stoppingMode === 'native') {
      rememberStop(restoreForwardDirection());
    } else {
      rememberStop(pendingDirectionRestore || previousStop || true);
    }
    media?.setRate?.(getMonitorRate());
    media?.setReverseShuttleMuted?.(false);
    mode = 'idle';
    return true;
  }

  function isActive() {
    abandonStalePlayback();
    return active || mode !== 'idle';
  }

  function stopPromise() {
    abandonStalePlayback();
    return lastStopPromise || Promise.resolve(true);
  }

  return { start, update, stop, isActive, stopPromise };
}

/* ===== JKL 與 Betacam 旋鈕穿梭狀態 ========================================= */
const BETACAM_SHUTTLE_STEPS = Object.freeze([-5, -3, -2, -1.5, -1, -0.5, -0.25, 0, 0.25, 0.5, 1, 1.5, 2, 3, 5]);
let _jklSpeed = 0;
let _jklIntentVersion = 0;
let _pendingForwardPlay = null;
let _jogShuttleMode = 'jog'; // 'jog'（逐格微調） | 'shuttle'（Betacam 變速穿梭）

function reportShuttleRestoreFailure() {
  _jklIntentVersion += 1;
  _jklSpeed = 0;
  Media.setRate(State.monitorPlaybackRate);
  setStatus('無法還原正向播放，已暫停；請重新嘗試', 'err');
  updateSpeedIndicator();
}

function playAfterShuttleStop() {
  const intent = _jklIntentVersion;
  const ownsTarget = Media.capturePlaybackTargetOwnership?.() || (() => true);
  const request = { intent, ownsTarget };
  _pendingForwardPlay = request;
  // L 與播放鍵共用同一份來源還原結果；連按也不能跳過它。
  Promise.resolve(_reverseSession.stopPromise()).then(restored => {
    if (_pendingForwardPlay !== request || intent !== _jklIntentVersion || Media.playing || !ownsTarget()) return;
    if (restored === false) reportShuttleRestoreFailure();
    else {
      Media.play();
    }
  }).finally(() => {
    if (_pendingForwardPlay === request) _pendingForwardPlay = null;
  });
}

const _reverseSession = createReverseShuttleSession({
  media: Media,
  presentation: {
    request: targetTime => Media.requestPresentation(targetTime),
    cancel: reason => Media.cancelPresentation(reason),
    presentedTime: () => Media.presentedTime(),
  },
  getExactFps: () => getExactFps(State.fps || 30),
  getMonitorRate: () => State.monitorPlaybackRate,
  snapFrame: t => snapTimeToFrame(t, State.fps, State.dropFrame),
  onPresented() {
    updatePlayhead();
    emit('playhead:ensure');
    emit('render:videoSub');
    if (!video.src) {
      const displayT = Media.displayTime();
      renderCurrentTimecode(displayT);
      const sb = $('seekBar'); if (sb) sb.value = Math.round(displayT * 1000);
    }
  },
  onReachedStart() {
    _jklSpeed = 0;
    setStatus('已到開頭', '');
    updateSpeedIndicator();
  },
  onRestoreFailed: reportShuttleRestoreFailure,
  onAbandoned() {
    _jklIntentVersion += 1;
    _jklSpeed = 0;
    updateSpeedIndicator();
  },
});

function jklClear() {
  return _reverseSession.stop();
}

function updateSpeedIndicator() {
  const el = document.getElementById('speedIndicator');
  if (!el) return;
  const shuttlePrefix = _jogShuttleMode === 'shuttle' ? 'SHTL ' : '';
  if (_jklSpeed === 0 || _jklSpeed === 1) {
    const rate = _jklSpeed || State.monitorPlaybackRate;
    if (_jogShuttleMode === 'shuttle' && _jklSpeed === 0) {
      el.textContent = 'SHTL 0x';
      el.style.color = 'var(--accent)';
    } else {
      el.textContent = shuttlePrefix + rate + 'x';
      el.style.color = (_jogShuttleMode === 'shuttle' || Math.abs(rate - 1) >= 0.001) ? 'var(--accent)' : 'var(--text-faint)';
    }
  } else if (_jklSpeed < 0) {
    el.textContent = shuttlePrefix + _jklSpeed + 'x';
    el.style.color = '#ff4444';
  } else {
    el.textContent = shuttlePrefix + _jklSpeed + 'x';
    el.style.color = '#44ff44';
  }
}

function getJklSpeed() {
  return _jklSpeed;
}

function setJklSpeed(speed) {
  _jklIntentVersion += 1;
  _jklSpeed = speed;
}

function resetPlaybackSpeed() {
  _jklIntentVersion += 1;
  if (!jklClear()) Media.setRate(State.monitorPlaybackRate);
  _jklSpeed = 0;
  updateSpeedIndicator();
}

function jklReset() {
  resetPlaybackSpeed();
}

// 方向鍵長按是暫時性的逐格 shuttle，不同於 J/K 的持續穿梭：實體按鍵放開時
// 必須停在目前畫格。只在它真的已啟動時才暫停，避免單次逐格的 keyup 影響播放狀態。
function stopFrameShuttle() {
  if (_jklSpeed === 0) return false;
  _jklSpeed = 0;
  jklApply();
  return true;
}

/* 「跳轉暫停」只在互動發生當下停止已在運作的 transport。
   反向 seek fallback 期間 Media.playing=false，但 _jklSpeed 仍非 0，
   所以不能只看 Media.playing，否則計時器會在滑鼠定位後繼續往回拉。 */
function pauseForPointerSeek(options) {
  if (!Media.playing && _jklSpeed === 0) return false;
  resetPlaybackSpeed();
  if (Media.playing) Media.pause({ seekOnPause: options?.seekOnPause !== false });
  return true;
}

on('transport:pointerSeekPause', pauseForPointerSeek);


function setManualPlaybackSpeed(rate) {
  State.monitorPlaybackRate = rate;
  resetPlaybackSpeed();
}

function jklApply() {
  _jklIntentVersion += 1;
  if (_jklSpeed === 0) {
    if (!jklClear()) {
      Media.pause();
      Media.setRate(State.monitorPlaybackRate);
    }
  } else if (_jklSpeed > 0) {
    jklClear();
    Media.setRate(_jklSpeed);
    if (!Media.playing) {
      playAfterShuttleStop();
    }
  } else {
    _reverseSession.start(_jklSpeed).catch(() => {});
  }
  const spd = Math.abs(_jklSpeed);
  const osd = _jklSpeed === 0 ? '⏸' : (_jklSpeed > 0 ? `▶ ${spd}×` : `◀ ${spd}×`);
  showOsd(osd);
  updateSpeedIndicator();
}

function shuttleRewind() {
  if (_jklSpeed >= 0) _jklSpeed = -1;
  else _jklSpeed = Math.max(-5, _jklSpeed - 0.5);
  jklApply();
}

function shuttlePause() {
  _jklSpeed = 0;
  jklApply();
}

function shuttleForward() {
  if (_jklSpeed <= 0) _jklSpeed = 1;
  else _jklSpeed = Math.min(5, _jklSpeed + 0.5);
  jklApply();
}

function nextShuttleSpeed(currentSpeed, dir) {
  const cur = Number.isFinite(Number(currentSpeed)) ? Number(currentSpeed) : 0;
  if (dir > 0) {
    for (const step of BETACAM_SHUTTLE_STEPS) {
      if (step > cur + 1e-6) return step;
    }
    return BETACAM_SHUTTLE_STEPS[BETACAM_SHUTTLE_STEPS.length - 1];
  }
  if (dir < 0) {
    for (let i = BETACAM_SHUTTLE_STEPS.length - 1; i >= 0; i--) {
      if (BETACAM_SHUTTLE_STEPS[i] < cur - 1e-6) return BETACAM_SHUTTLE_STEPS[i];
    }
    return BETACAM_SHUTTLE_STEPS[0];
  }
  return cur;
}

function shuttleStep(dir) {
  const stepDir = dir > 0 ? 1 : -1;
  const currentSpeed = _jklSpeed !== 0
    ? _jklSpeed
    : (Media.playing ? (Number(State.monitorPlaybackRate) || 1) : 0);
  _jklSpeed = nextShuttleSpeed(currentSpeed, stepDir);
  jklApply();
  return _jklSpeed;
}

function getJogShuttleMode() {
  return _jogShuttleMode;
}

function setJogShuttleMode(mode, { announce = false } = {}) {
  const next = mode === 'shuttle' ? 'shuttle' : 'jog';
  const changed = _jogShuttleMode !== next;
  _jogShuttleMode = next;
  if (next === 'jog' && _jklSpeed !== 0) {
    _jklSpeed = 0;
    jklApply();
  } else {
    updateSpeedIndicator();
  }
  if (announce && changed) {
    if (next === 'shuttle') {
      showOsd('SHTL 變速');
      setStatus('旋鈕模式：SHTL（Betacam 變速穿梭）', 'ok');
    } else {
      showOsd('JOG 逐格');
      setStatus('旋鈕模式：JOG（逐格微調）', 'ok');
    }
  }
  return _jogShuttleMode;
}

function toggleJogShuttleMode() {
  return setJogShuttleMode(_jogShuttleMode === 'jog' ? 'shuttle' : 'jog', { announce: true });
}

function jogShuttleTurn(dir) {
  const stepDir = dir > 0 ? 1 : -1;
  if (_jogShuttleMode === 'shuttle') return shuttleStep(stepDir);
  stepFrame(stepDir, false, { rotary: true });
  return 0;
}

function togglePlayPause() {
  const wasPlaying = Media.playing;
  const wasShuttling = _jklSpeed > 0 || (_jklSpeed < 0 && _reverseSession.isActive());
  const wasStarting = _pendingForwardPlay?.intent === _jklIntentVersion && _pendingForwardPlay.ownsTarget();
  resetPlaybackSpeed();
  // 原生倒播的 reset 會先暫停並恢復 forward；此時不能再 toggle 一次，否則
  // 空白鍵會從「倒播」意外變成「立刻正播」。
  if (wasPlaying || wasShuttling || wasStarting) {
    if (Media.playing) Media.pause();
  } else {
    playAfterShuttleStop();
  }
}

let _lastRepeatDir = 0;
let _lastRepeatTime = 0;
let _lastRotaryScrubAt = 0;

function stepFrame(dir, repeat = false, options = {}) {
  const rotary = !!options?.rotary;
  if (_jklSpeed !== 0) resetPlaybackSpeed();
  if (Media.playing) Media.pause({ seekOnPause: false });

  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  // 方向鍵長按 (repeat=true) 維持純粹的連續逐格步進，節流在 50ms（約 20fps），
  // 嚴禁切換成 JKL 倒帶/快轉穿梭，徹底消除誤轉倒播與放開按鍵時 loadfile 造成的劇烈抖動。
  if (repeat) {
    if (dir === _lastRepeatDir && now - _lastRepeatTime < 50) return;
    _lastRepeatDir = dir;
    _lastRepeatTime = now;
  } else {
    _lastRepeatDir = 0;
  }

  // FPS-SYNC (I5): 以目前權威呈現位置 displayTime() 的整數影格為基準加減整數格
  // 嚴禁從浮點相加微小殘差，徹底防止右鍵跳兩格或左鍵不動
  const exactFps = getExactFps(State.fps || 30);
  const currentT = Media.displayTime();
  const currentFrame = Math.round(currentT * exactFps);
  const targetFrame = Math.max(0, currentFrame + dir);
  const t = snapTimeToFrame(targetFrame / exactFps, State.fps, State.dropFrame);
  const frameDuration = 1 / exactFps;
  Media.seek(t, { presentationTolerance: 0.45 * frameDuration });
  updatePlayhead();
  emit('playhead:ensure');
  updateNoteActive(t);
  // 長按連續逐格（repeat=true）期間專注於畫面極速切換，不堆疊音訊切片；
  // 外接旋鈕高速連續轉動時以 85ms 節流 scrub 音訊，慢轉仍保留逐格聽氣口手感。
  if (!Media.playing && !repeat) {
    if (!rotary || now - _lastRotaryScrubAt >= 85) {
      if (rotary) _lastRotaryScrubAt = now;
      Media.scrubAudio(t, 0.08);
    }
  }
}

/* ===== 播放頭微調 (Nudge) ================================================= */
function nudge(d) {
  if (_jklSpeed !== 0) resetPlaybackSpeed();
  if (Media.playing) Media.pause({ seekOnPause: false });
  // FPS-SYNC（詳見 FPS_時碼一致性.md）：以權威播放點為基準，並精確吸附至影格格網
  const exactFps = getExactFps(State.fps || 30);
  const currentT = Media.displayTime();
  const rawTarget = currentT + d;
  const t = snapTimeToFrame(rawTarget, State.fps, State.dropFrame);
  const frameDuration = 1 / exactFps;
  const frameDistance = Math.abs(t - currentT) * exactFps;
  const isSingleFrame = frameDistance > 0.5 && frameDistance <= 1.01;
  if (isSingleFrame) {
    // 單格微調的上一格距目標只有一格；一般 seek 的 1.5 格完成容差會讓 mpv
    // 偶爾把舊畫格誤判成新目標。縮到半格內，必須真的跨到目標格才算完成。
    Media.seek(t, { presentationTolerance: 0.45 * frameDuration });
  } else {
    Media.seek(t);
  }
  updatePlayhead();
  emit('playhead:ensure');
  updateNoteActive(t);
  if (!Media.playing && Math.abs(d) < 0.2) {
    Media.scrubAudio(t, 0.08);
  }
}

function seekHome() {
  Media.seek(0);
  updatePlayhead();
  emit('playhead:ensure');
  updateNoteActive(0);
}

function seekEnd() {
  const t = State.duration || 0;
  Media.seek(t);
  updatePlayhead();
  emit('playhead:ensure');
  updateNoteActive(t);
}

/* ===== 備註與字幕跳轉 ===================================================== */
function jumpToNote(dir) {
  if (!State.notes || !State.notes.length) {
    const msg = '目前沒有備註';
    showToast(msg);
    setStatus(msg, '');
    return;
  }
  const targetTime = getNoteJump({ notes: State.notes, currentTime: Media.displayTime(), dir, fps: State.fps });
  if (targetTime === null) {
    const msg = dir > 0 ? '已經是最後一則備註' : '已經是最前面一則備註';
    showToast(msg);
    setStatus(msg, 'ok');
    return;
  }
  Media.seek(targetTime);
  updatePlayhead();
  emit('playhead:ensure');
  updateNoteActive(targetTime);
  const eps = 0.5 / (State.fps || 24);
  const hitNote = State.notes.find(n => Math.abs(n.time - targetTime) <= eps);
  if (hitNote) emit('note:selectInPanel', hitNote);
}

function jumpToFirstLastCue(dir) {
  const target = getFirstLastCue({ cues: State.cues, listTrack: State.listTrack, dir });
  if (!target) return;
  selectCueSingle(target.id, false);
  Media.seek(target.start);
  updatePlayhead();
  emit('playhead:ensure');
}

function jumpToAdjacentCue(dir) {
  const target = getAdjacentCue({
    cues: State.cues,
    selectedId: State.selectedId,
    listTrack: State.listTrack,
    activeSubTrack: State.activeSubTrack,
    currentTime: Media.displayTime(),
    isPlaying: Media.playing,
    dir,
  });
  if (!target) return;
  if (Media.playing) {
    deselect('sub');
    emit('render:selection');
    const stSel = document.getElementById('stSel');
    if (stSel) stSel.textContent = '';
  } else {
    selectCueSingle(target.id, false);
  }
  if (target.timed !== false) {
    Media.seek(target.start);
    updatePlayhead();
    emit('playhead:ensure');
  }
}

function jumpToPrevOfNextUntimedOrOverlappingCue() {
  const res = getPrevOfNextUntimedOrOverlappingCue({
    cues: State.cues,
    selectedId: State.selectedId,
    listTrack: State.listTrack,
    fps: State.fps,
    dropFrame: State.dropFrame,
  });
  if (res.status === 'no-cues') {
    const msg = '目前字幕軌尚無字幕';
    showToast(msg);
    setStatus(msg, '');
    return false;
  }
  if (res.status === 'clean' || !res.targetCue) {
    const msg = '目前字幕軌沒有無時間碼或重疊的字幕';
    showToast(msg);
    setStatus(msg, 'ok');
    return false;
  }
  if (_jklSpeed !== 0) resetPlaybackSpeed();
  if (Media.playing) Media.pause({ seekOnPause: false });
  focusTrackKind('sub', State.listTrack);
  const filterEl = $('subStyleFilter');
  if (filterEl && filterEl.value) {
    filterEl.value = '';
    emit('render:subList');
  }
  selectCue(res.targetCue.id, { seek: false, revealBlock: 'center' });
  Media.seek(res.targetTime);
  updatePlayhead();
  emit('playhead:ensure');
  emit('render:videoSub');
  updateNoteActive(res.targetTime);
  const reasonLabel = res.reason === 'overlap' ? '時間碼重疊' : '無時間碼';
  if (res.issueIndex === 0) {
    setStatus(`已選取第 1 句（#1 ${reasonLabel}）`, 'ok');
  } else {
    setStatus(`已跳至第 ${res.targetIndex + 1} 句（下一句 #${res.issueIndex + 1} ${reasonLabel}）`, 'ok');
  }
  return true;
}

function jumpToCueInMinusFrames(dir, frames) {
  const result = getCueInMinusFrames({
    cues: State.cues,
    selectedId: State.selectedId,
    listTrack: State.listTrack,
    currentTime: Media.displayTime(),
    fps: State.fps,
    dropFrame: State.dropFrame,
    dir,
    frames,
  });
  if (!result) return;
  selectCueSingle(result.targetCue.id, false);
  if (result.targetCue.timed !== false) {
    Media.seek(result.targetTime);
    updatePlayhead();
    emit('playhead:ensure');
  }
}

function stepBoundary(dir) {
  focusTrackKind('sub');
  const result = getBoundaryStep({
    cues: State.cues,
    selectedId: State.selectedId,
    listTrack: State.listTrack,
    currentTime: Media.displayTime(),
    dir,
    eps: 0.05,
  });

  if (result) {
    selectCueSingle(result.targetId);
    State.activeEdge = result.targetEdge;
    Media.seek(result.targetTime);
    emit('playhead:ensure');
    updatePlayhead();
  }
}

/* ===== 媒體片段邊界步進 =================================================== */
const MEDIA_BOUNDARY_EPS = 0.05;

function finiteTimelineTime(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

function externalPlacementBoundaries(asset) {
  if (!asset || asset.timelineVisible === false) return [];
  const placements = Array.isArray(asset.placements) && asset.placements.length ? asset.placements : [asset];
  const points = [];
  for (const placement of placements) {
    if (!placement || placement.timelineVisible === false) continue;
    const start = finiteTimelineTime(placement.offset ?? asset.offset);
    const inPoint = finiteTimelineTime(placement.in ?? asset.in);
    const duration = finiteTimelineTime(placement.duration ?? asset.duration);
    const rawOut = Number(placement.out ?? asset.out);
    const outPoint = Number.isFinite(rawOut) && rawOut >= inPoint ? rawOut : duration;
    const speed=Number(placement.speed??asset.speed)>0?Number(placement.speed??asset.speed):1;
    const end = start + Math.max(0, outPoint - inPoint)/speed;
    points.push(start);
    if (end > start + MEDIA_BOUNDARY_EPS) points.push(end);
  }
  return points;
}

function mediaBoundaryPoints() {
  const points = [];
  
  const onlyVideo = State.activeTrackKind === 'video';
  const vtrackIdx = onlyVideo ? (State.selectedClipId ? (Seq.byId(State.selectedClipId)?.vtrack || 0) : State.activeVtrack) : null;

  const onlyAudio = State.activeTrackKind === 'audio';
  const selectedAudioId = onlyAudio ? (State.selectedAudioClipId || State.activeAudioTrackId) : null;

  const onlySub = State.activeTrackKind === 'sub';
  const subTrackIdx = onlySub ? State.listTrack : null;

  if (onlySub) {
    for (const cue of State.cues) {
      if ((cue.track || 0) !== subTrackIdx) continue;
      if (cue.timed === false) continue;
      points.push(cue.start);
      points.push(cue.end);
    }
  } else {
    for (const clip of State.clips) {
      if (!clip || clip.timelineVisible === false) continue;
      if (onlyVideo && vtrackIdx != null && (clip.vtrack || 0) !== vtrackIdx) continue;
      if (onlyAudio) {
        if (clip.type === 'image' || clip.audioDetached) continue;
        const srcId = clip.audioSourceId || clip.audioSrc || (clip.primary ? 'video' : ('clip:' + clip.id));
        if (selectedAudioId != null && srcId !== selectedAudioId) continue;
      }
      const start = finiteTimelineTime(clip.offset);
      const end = Number(Seq.clipEnd(clip));
      points.push(start);
      if (Number.isFinite(end) && end > start + MEDIA_BOUNDARY_EPS) points.push(end);
    }
    
    for (const asset of (Media.externalAudio?.list?.() || [])) {
      if (onlyVideo) continue;
      if (onlyAudio && selectedAudioId != null && asset.id !== selectedAudioId && asset.audioSourceId !== selectedAudioId && asset.audioSrc !== selectedAudioId) continue;
      points.push(...externalPlacementBoundaries(asset));
    }
  }

  points.sort((a, b) => a - b);
  return points.reduce((unique, point) => {
    if (!Number.isFinite(point)) return unique;
    if (!unique.length || Math.abs(point - unique[unique.length - 1]) > MEDIA_BOUNDARY_EPS) unique.push(point);
    return unique;
  }, []);
}

function stepMediaBoundary(dir) {
  const points = mediaBoundaryPoints();
  if (!points.length) return false;
  const current = Media.displayTime();
  const target = dir > 0
    ? points.find(point => point > current + MEDIA_BOUNDARY_EPS)
    : [...points].reverse().find(point => point < current - MEDIA_BOUNDARY_EPS);
  if (target == null) return false;
  Media.seek(target);
  updatePlayhead();
  emit('playhead:ensure');
  updateNoteActive(target);
  emit('render:videoSub');
  return true;
}

/**
 * 設定字幕起點（In 點）或於當前播放點新建字幕。
 * 
 * 【時間碼精確度保證】
 * 在函式進入點第一時間同步凍結按鍵當下的 Media.displayTime()，
 * 徹底杜絕任何 ensureProjectSaved() 非同步微任務或彈窗延遲所造成的時碼漂移。
 */
function captureCueTimingIntent() {
  const ownsWorkspace = Project.captureWorkspaceOwnership();
  const time = Media.displayTime(), fps = State.fps, dropFrame = State.dropFrame;
  const selectedId = State.selectedId, selectedIds = [...State.selectedIds];
  const listTrack = State.listTrack, kind = State.activeTrackKind, subMode = State.subMode;
  const cue = State.cues.find(item => item.id === selectedId);
  const trackIndex = cue?.track ?? listTrack;
  const track = State.tracks[trackIndex];
  const timing = cue ? { start: cue.start, end: cue.end, timed: cue.timed, track: cue.track } : null;
  return { time, fps, dropFrame, cue, trackIndex, isCurrent: () => ownsWorkspace()
    && State.fps === fps && State.dropFrame === dropFrame && State.subMode === subMode
    && State.selectedId === selectedId && State.listTrack === listTrack && State.activeTrackKind === kind
    && State.selectedIds.length === selectedIds.length && selectedIds.every(id => State.selectedIds.includes(id))
    && State.tracks[trackIndex] === track
    && (!cue || (State.cues.includes(cue) && Object.keys(timing).every(key => cue[key] === timing[key]))) };
}

function jumpToSceneCut(dir) {
  const cutTimes = getActiveTimelineSceneCutTimes();
  if (!cutTimes.length) {
    setStatus(
      hasDetectedSceneCuts()
        ? '目前靈敏度下沒有可跳轉的切鏡點'
        : '尚未偵測鏡頭切換 — 請點時間軸「切鏡」執行分析',
      'err',
    );
    return false;
  }
  const target = getSceneCutJump({
    cutTimes,
    currentTime: Media.displayTime(),
    dir,
    fps: State.fps,
  });
  if (target == null) {
    setStatus(dir > 0 ? '已無下一個切鏡點' : '已無上一個切鏡點', 'ok');
    return false;
  }
  if (Media.playing) Media.pause();
  Media.seek(target);
  updatePlayhead();
  emit('playhead:ensure');
  updateNoteActive(target);
  emit('render:videoSub');
  setStatus(`切鏡點 ${fmtClock(target)}`, 'ok');
  return true;
}

function maybeSnapIoToSceneCut(snappedFrameTime, fps) {
  const frames = Number(State.sceneCutIoSnapFrames) || 0;
  if (frames <= 0) return { time: snappedFrameTime, snappedToCut: false };
  const cutTime = findNearestSceneCutWithinFrames(
    snappedFrameTime,
    getActiveTimelineSceneCutTimes(),
    fps,
    frames,
  );
  if (cutTime == null) return { time: snappedFrameTime, snappedToCut: false };
  return { time: cutTime, snappedToCut: Math.abs(cutTime - snappedFrameTime) > 1e-6 };
}

async function setIn() {
  const intent = captureCueTimingIntent();
  await ensureProjectSaved();
  if (!intent.isCurrent()) return;
  if (State.selectedIds.length > 1) { setStatus('多選模式 — 請用 P 鍵整體位移', 'err'); return; }
  const rawFrameT = snapTimeToFrame(intent.time, intent.fps, intent.dropFrame);
  const { time: cutT, snappedToCut } = maybeSnapIoToSceneCut(rawFrameT, intent.fps);
  let c = intent.cue;
  const speechSnap = !snappedToCut
    ? maybeSnapIoToSpeech('in', rawFrameT, intent.fps, {
      minTime: 0,
      maxTime: (c && c.timed !== false && !State.subMode && c.end > rawFrameT) ? c.end - (1 / getExactFps(intent.fps)) : Infinity,
    })
    : { time: cutT, snappedToSpeech: false };
  const t = snappedToCut ? cutT : speechSnap.time;
  const cutHint = snappedToCut ? '（已貼齊切鏡）' : (speechSnap.snappedToSpeech ? '（已貼齊起音）' : '');
  if (!c) {
    const tk = State.tracks.length === 0 ? 0 : Math.min(State.tracks.length - 1, Math.max(0, State.listTrack));
    c = addCue(t, snapTimeToFrame(t + 2, State.fps, State.dropFrame), '', tk, { historyLabel: '新增字幕(I)' });
    if (!c) return;
    setStatus('已新增字幕，起點 ' + fmtClock(t) + cutHint, 'ok');
    return;
  }
  if (cueTrackLocked(c, '調整字幕起點')) return;
  const wasUntimed = c.timed === false;
  const frame=1/getExactFps(intent.fps);
  const provisionalLimit=(State.duration && State.duration>t) ? State.duration : t+3600;
  const provisionalEnd=State.subMode ? subtitleTimeOnFrame(provisionalLimit,t+frame,provisionalLimit) : null;
  if(State.subMode && provisionalEnd==null) { setStatus('起點之後沒有完整影格', 'err'); return; }
  const next={...c,start:t,timed:true};
  if(State.subMode) next.end=provisionalEnd;
  else if(wasUntimed||c.end<=t) next.end=snapTimeToFrame(t+0.5,State.fps,State.dropFrame);
  return requestSubtitleRemoval({targets:planContainedCueRemovals([next]),title:'設定起點會覆蓋字幕',
    detail:'這次 In 點調整會完整覆蓋並移除其他字幕。',confirmLabel:'確認設定',isCurrent:intent.isCurrent,commit:()=>{
  c.start = t;
  const touchedIds = [];
  if (State.subMode) {
    for (const cue of State.cues) {
      if (cue._tempEnd && cue.id !== c.id && !State.tracks[cue.track || 0]?.locked) touchedIds.push(cue.id);
    }
    finalizeProvisionalCueEnds(c.id,{history:false});
    c.end = provisionalEnd;
    c._tempEnd = true;
  } else if (wasUntimed || c.end <= c.start) {
    c.end = snapTimeToFrame(c.start + 0.5, State.fps, State.dropFrame);
  }
  c.timed = true;
  commitCueTimeEdit(c, 'start', { touchedIds });
  recordHistory('設定起點 I' + cueSuffix(c)); setStatus('起點 ' + fmtClock(t) + cutHint, 'ok');
  }});
}

/**
 * 設定字幕終點（Out 點）。
 * 
 * 【時間碼精確度保證】
 * 同步捕獲按鍵當下的 Media.displayTime()，杜絕邊播邊聽打點時的非同步微任務時間漂移。
 */
async function setOut() {
  const intent = captureCueTimingIntent();
  await ensureProjectSaved();
  if (!intent.isCurrent()) return;
  if (State.selectedIds.length > 1) { setStatus('多選模式 — 請用 P 鍵整體位移', 'err'); return; }
  const rawFrameT = snapTimeToFrame(intent.time, intent.fps, intent.dropFrame);
  const c = intent.cue;
  if (!c) { setStatus('請先選擇字幕（或按 I 新建）', 'err'); return; }
  if (cueTrackLocked(c, '調整字幕終點')) return;

  const wasUntimed = c.timed === false;
  const snapCandidate = maybeSnapIoToSceneCut(rawFrameT, intent.fps);
  const useSnappedOut = wasUntimed || snapCandidate.time > c.start;
  let t = useSnappedOut ? snapCandidate.time : rawFrameT;
  let cutHint = (useSnappedOut && snapCandidate.snappedToCut) ? '（已貼齊切鏡）' : '';
  if (!cutHint) {
    const minOutTime = wasUntimed ? 0 : c.start + (1 / getExactFps(intent.fps));
    const speechOut = maybeSnapIoToSpeech('out', rawFrameT, intent.fps, { minTime: minOutTime });
    if (speechOut.snappedToSpeech && (wasUntimed || speechOut.time > c.start)) {
      t = speechOut.time;
      cutHint = '（已貼齊收音）';
    }
  }
  if (wasUntimed && t < 1 / getExactFps(intent.fps)) {
    setStatus('終點不得在開頭 0 格', 'err');
    return;
  }
  if(!wasUntimed&&t<=c.start){setStatus('終點不得早於或等於起點','err');return;}
  const next={...c,end:t,timed:true};
  if(wasUntimed) next.start=snapTimeToFrame(Math.max(0,t-0.5),State.fps,State.dropFrame);
  return requestSubtitleRemoval({targets:planContainedCueRemovals([next]),title:'設定終點會覆蓋字幕',
    detail:'這次 Out 點調整會完整覆蓋並移除其他字幕。',confirmLabel:'確認設定',isCurrent:intent.isCurrent,commit:()=>{
  if (wasUntimed) {
    c.end = t;
    c.start = snapTimeToFrame(Math.max(0, t - 0.5), State.fps, State.dropFrame);
  } else {
    if (t <= c.start) { setStatus('終點不得早於或等於起點', 'err'); return; }
    c.end = t;
  }

  c.timed = true;
  delete c._tempEnd;
  commitCueTimeEdit(c, 'end');
  recordHistory('設定終點 O' + cueSuffix(c)); setStatus('終點 ' + fmtClock(c.end) + cutHint, 'ok');
  autoAdvanceSubMode();
  }});
}

function autoAdvanceSubMode() {
  if (!State.subMode || !State._subModeSequence) return;

  const seq = State._subModeSequence;
  const currIdx = seq.indexOf(State.selectedId);

  if (currIdx >= 0) {
    let nextIdx = currIdx + 1;
    while (nextIdx < seq.length) {
      const nextId = seq[nextIdx];
      const nextCue = State.cues.find(c => c.id === nextId);
      const currCue = State.cues.find(c => c.id === State.selectedId);
      if (nextCue && currCue && (nextCue.track || 0) === (currCue.track || 0)) {
        selectCueSingle(nextId, false);
        setStatus(`🎯 上字幕 (依原順序) — 按 I 設起點`, 'ok');
        return;
      }
      nextIdx++;
    }
  }

  selectCueSingle(null);
  setStatus('🎯 上字幕模式：已無下一句，取消選取 ✓', 'ok');
}

function syncExportRangeUI() {
  renderExportRangeIndicators({
    seekBar: $('seekBar'),
    statusEl: $('previewExportRange'),
  });
  emit('render:exportRange');
}

function setExportIn() {
  State.exportIn = snapTimeToFrame(Media.displayTime(), State.fps, State.dropFrame);
  drawTimeline();
  syncExportRangeUI();
  recordHistory('設定輸出起點 [In]');
  setStatus(`輸出起點已設為 ${fmtClock(State.exportIn)}`, 'ok');
}

function setExportOut() {
  State.exportOut = snapTimeToFrame(Media.displayTime(), State.fps, State.dropFrame);
  drawTimeline();
  syncExportRangeUI();
  recordHistory('設定輸出終點 [Out]');
  setStatus(`輸出終點已設為 ${fmtClock(State.exportOut)}`, 'ok');
}

function clearExport() {
  State.exportIn = null;
  State.exportOut = null;
  drawTimeline();
  syncExportRangeUI();
  recordHistory('清除輸出範圍');
  setStatus('輸出範圍已清除', 'ok');
}

export {
  BETACAM_SHUTTLE_STEPS,
  createReverseShuttleSession,
  jklClear,
  jklApply,
  jklReset,
  stopFrameShuttle,
  getJklSpeed,
  setJklSpeed,
  shuttleRewind,
  shuttlePause,
  pauseForPointerSeek,
  shuttleForward,
  nextShuttleSpeed,
  shuttleStep,
  getJogShuttleMode,
  setJogShuttleMode,
  toggleJogShuttleMode,
  jogShuttleTurn,
  togglePlayPause,
  stepFrame,
  resetPlaybackSpeed,
  setManualPlaybackSpeed,
  updateSpeedIndicator,
  nudge,
  seekHome,
  seekEnd,
  jumpToNote,
  jumpToSceneCut,
  jumpToFirstLastCue,
  jumpToAdjacentCue,
  jumpToPrevOfNextUntimedOrOverlappingCue,
  jumpToCueInMinusFrames,
  stepBoundary,
  stepMediaBoundary,
  setIn,
  setOut,
  autoAdvanceSubMode,
  setExportIn,
  setExportOut,
  clearExport,
};

/* ==============================================================================
   時間軸導航計算純函式 (Timeline Navigation Logic)
   ============================================================================== */

export function getNoteJump({ notes, currentTime, dir, fps = 0 }) {
  if (!notes || !notes.length) return null;
  const EPS = Number(fps) > 0 ? 0.45 / getExactFps(fps) : 1e-4;
  let target = null;
  if (dir > 0) {
    for (const n of notes) {
      if (n.time > currentTime + EPS && (target === null || n.time < target.time)) {
        target = n;
      }
    }
  } else {
    for (const n of notes) {
      if (n.time < currentTime - EPS && (target === null || n.time > target.time)) {
        target = n;
      }
    }
  }
  return target ? target.time : null;
}

export function getFirstLastCue({ cues, listTrack, dir }) {
  const list = cues.filter(c => (c.track || 0) === listTrack && c.timed !== false);
  if (!list.length) return null;
  return dir < 0 ? list[0] : list[list.length - 1];
}

export function getPrevOfNextUntimedOrOverlappingCue({
  cues,
  selectedId = null,
  listTrack = 0,
  fps = 30,
  dropFrame = false,
  overlapEps = 0.001,
} = {}) {
  const list = (Array.isArray(cues) ? cues : []).filter(c => (c.track || 0) === listTrack);
  if (!list.length) {
    return { status: 'no-cues', targetCue: null, targetIndex: -1, issueCue: null, issueIndex: -1, reason: '', targetTime: null };
  }
  const isUntimed = c => !c || c.timed === false || !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end <= c.start;
  const overlapIds = detectOverlaps(list, overlapEps);
  const overlapsEarlier = idx => {
    const cur = list[idx];
    if (isUntimed(cur)) return false;
    for (let j = 0; j < idx; j++) {
      const prev = list[j];
      if (isUntimed(prev)) continue;
      if (Math.max(prev.start, cur.start) < Math.min(prev.end, cur.end) - overlapEps) return true;
    }
    return false;
  };

  const entries = [];
  const seenTargets = new Set();
  for (let i = 0; i < list.length; i++) {
    let reason = '';
    if (isUntimed(list[i])) {
      if (i === 0 || !isUntimed(list[i - 1])) reason = 'untimed';
    } else if (overlapIds.has(list[i].id) && !overlapsEarlier(i)) {
      reason = 'overlap';
    }
    if (!reason) continue;
    const targetIndex = i === 0 ? 0 : i - 1;
    if (seenTargets.has(targetIndex)) continue;
    seenTargets.add(targetIndex);
    entries.push({ targetIndex, issueIndex: i, reason });
  }

  if (!entries.length) {
    return { status: 'clean', targetCue: null, targetIndex: -1, issueCue: null, issueIndex: -1, reason: '', targetTime: null };
  }

  const selIdx = selectedId != null ? list.findIndex(c => c.id === selectedId) : -1;
  const chosen = selIdx < 0
    ? entries[0]
    : (entries.find(e => e.targetIndex > selIdx) || entries[0]);

  const targetCue = list[chosen.targetIndex];
  let targetTime = 0;
  if (!isUntimed(targetCue)) {
    targetTime = snapTimeToFrame(Math.max(0, targetCue.start), fps || 30, !!dropFrame);
  } else {
    for (let k = chosen.targetIndex - 1; k >= 0; k--) {
      if (!isUntimed(list[k])) {
        targetTime = snapTimeToFrame(Math.max(0, list[k].end), fps || 30, !!dropFrame);
        break;
      }
    }
  }

  return {
    status: 'found',
    targetCue,
    targetIndex: chosen.targetIndex,
    issueCue: list[chosen.issueIndex],
    issueIndex: chosen.issueIndex,
    reason: chosen.reason,
    targetTime,
  };
}

export function getAdjacentCue({ cues, selectedId, listTrack, activeSubTrack, currentTime, isPlaying, dir }) {
  const sel = cues.find(c => c.id === selectedId);
  const track = sel ? (sel.track || 0) : (listTrack !== undefined ? listTrack : (activeSubTrack || 0));
  const list = cues.filter(c => (c.track || 0) === track && (sel || c.timed !== false));
  if (!list.length) return null;

  let idx;
  if (sel) {
    idx = list.findIndex(c => c.id === sel.id) + dir;
  } else {
    if (dir < 0) {
      idx = list.filter(c => c.start < currentTime - 1e-4).length - 1;
      if (isPlaying) idx -= 1;
    } else {
      idx = list.findIndex(c => c.start > currentTime + 1e-4);
      if (idx < 0) return null;
    }
  }

  idx = Math.max(0, Math.min(list.length - 1, idx));
  return list[idx] || null;
}

export function getCueInMinusFrames({ cues, selectedId, listTrack, currentTime, fps, dropFrame = false, dir, frames }) {
  const sel = cues.find(c => c.id === selectedId);
  const track = sel ? (sel.track || 0) : listTrack;
  const list = cues.filter(c => (c.track || 0) === track && (sel || c.timed !== false));
  if (!list.length) return null;

  let idx;
  if (sel) {
    idx = list.findIndex(c => c.id === sel.id) + dir;
  } else {
    if (dir < 0) {
      idx = list.filter(c => c.start < currentTime - 1e-4).length - 1;
    } else {
      idx = list.findIndex(c => c.start > currentTime + 1e-4);
      if (idx < 0) return null;
    }
  }

  idx = Math.max(0, Math.min(list.length - 1, idx));
  const target = list[idx];
  if (!target) return null;

  // FPS-SYNC (I3): 以精確 FPS 計算倒退秒數並吸附至影格格網
  const exactFps = getExactFps(fps || 30);
  const rawTarget = Math.max(0, target.start - (frames / exactFps));
  const targetTime = snapTimeToFrame(rawTarget, fps || 30, dropFrame || false);
  return { targetCue: target, targetTime };
}

export function getBoundaryStep({ cues, selectedId, listTrack, currentTime, dir, eps = 0.05 }) {
  const timed = cues.filter(c => c.timed !== false && (c.track || 0) === listTrack);
  if (!timed.length) return null;

  const selIdx = timed.findIndex(c => c.id === selectedId);
  let c = selIdx >= 0 ? timed[selIdx] : null;
  let cIdx = selIdx;

  if (c && (currentTime < c.start - eps || currentTime > c.end + eps)) {
    c = null;
    cIdx = -1;
  }

  let targetId = null;
  let targetEdge = 'start';
  let targetTime = 0;

  if (dir > 0) {
    if (!c) {
      const bnd = [];
      for (const cue of timed) {
        bnd.push({ id: cue.id, edge: 'start', t: cue.start });
        bnd.push({ id: cue.id, edge: 'end', t: cue.end });
      }
      bnd.sort((a, b) => a.t - b.t);
      const nextBnd = bnd.find(b => b.t > currentTime + eps);
      if (nextBnd) { targetId = nextBnd.id; targetEdge = nextBnd.edge; targetTime = nextBnd.t; }
    } else {
      if (currentTime < c.start - eps) {
        targetId = c.id; targetEdge = 'start'; targetTime = c.start;
      } else if (currentTime < c.end - eps) {
        targetId = c.id; targetEdge = 'end'; targetTime = c.end;
      } else {
        if (cIdx < timed.length - 1) {
          const next = timed[cIdx + 1];
          targetId = next.id; targetEdge = 'start'; targetTime = next.start;
        } else {
          return null;
        }
      }
    }
  } else {
    if (!c) {
      const bnd = [];
      for (const cue of timed) {
        bnd.push({ id: cue.id, edge: 'start', t: cue.start });
        bnd.push({ id: cue.id, edge: 'end', t: cue.end });
      }
      bnd.sort((a, b) => a.t - b.t);
      let prevBnd = null;
      for (let i = bnd.length - 1; i >= 0; i--) {
        if (bnd[i].t < currentTime - eps) { prevBnd = bnd[i]; break; }
      }
      if (prevBnd) { targetId = prevBnd.id; targetEdge = prevBnd.edge; targetTime = prevBnd.t; }
    } else {
      if (currentTime > c.end + eps) {
        targetId = c.id; targetEdge = 'end'; targetTime = c.end;
      } else if (currentTime > c.start + eps) {
        targetId = c.id; targetEdge = 'start'; targetTime = c.start;
      } else {
        if (cIdx > 0) {
          const prev = timed[cIdx - 1];
          targetId = prev.id; targetEdge = 'end'; targetTime = prev.end;
        } else {
          return null;
        }
      }
    }
  }

  if (targetId) {
    return { targetId, targetEdge, targetTime };
  }
  return null;
}
