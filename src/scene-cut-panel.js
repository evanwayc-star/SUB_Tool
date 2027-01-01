/* ==============================================================================
   SUB Tool — 鏡頭切換輔助面板控制器 ("src/scene-cut-panel.js")
   ============================================================================== */

import { $ } from './dom.js';
import { State, saveConfig } from './state.js';
import { Project } from './project.js';
import { Media } from './media.js';
import { secToEncore } from './time.js';
import { drawTimeline } from './timeline-renderer.js';
import { showToast, setStatus, togglePanel } from './ui.js';
import { on, emit } from './events.js';
import {
  getSceneCutStatus,
  getActiveTimelineSceneCutTimes,
  auditShotChanges,
  runSceneCutDetection,
  cancelSceneCutDetection,
  clearDetectedSceneCuts,
  addManualSceneCutAtTimelineTime,
  removeSceneCutAtTimelineTime,
  planSceneCutClipSplits,
} from './scene-cuts.js';
import { hideSceneCutHoverPreview, resetSceneCutPreviewCache } from './scene-cut-preview.js';

let _bound = false;

export function renderSceneCutPanel() {
  const status = getSceneCutStatus();
  const hasVideo = Array.isArray(State.clips) && State.clips.some(c => c && c.type !== 'image');

  const toolbarBtn = $('sceneCutToolbarBtn');
  if (toolbarBtn) {
    toolbarBtn.classList.toggle('sub-active', !!$('sceneCutPanel')?.classList.contains('show'));
  }
  const badge = $('sceneCutCountBadge');
  if (badge) {
    if (status.running) {
      badge.textContent = status.pct != null ? `${status.pct}%` : '…';
      badge.hidden = false;
    } else if (status.hasData && State.sceneCutGuides) {
      badge.textContent = String(status.cutCount);
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  const statusText = $('sceneCutStatusText');
  if (statusText) {
    if (status.running) {
      statusText.textContent = status.phase === 'cache-check'
        ? '正在檢查母素材切鏡快取…'
        : `正在分析鏡頭切換${status.pct != null ? `（${status.pct}%）` : '…'}`;
    } else if (status.hasData && !hasVideo) {
      statusText.textContent = '已載入專案切鏡資料（匯入影片後自動套用）';
    } else if (status.hasData) {
      statusText.textContent = status.cutCount > 0
        ? `目前靈敏度共 ${status.cutCount} 個切鏡點`
        : '已完成分析，目前靈敏度下無切鏡點';
    } else if (!hasVideo) {
      statusText.textContent = '請先載入影片素材';
    } else {
      statusText.textContent = '尚未偵測鏡頭切換';
    }
  }

  const detectBtn = $('sceneCutDetectBtn');
  if (detectBtn) {
    detectBtn.disabled = status.running || !hasVideo;
    detectBtn.textContent = status.hasData ? '重新偵測' : '偵測鏡頭切換';
    detectBtn.dataset.force = status.hasData ? 'true' : 'false';
  }
  const cancelBtn = $('sceneCutCancelBtn');
  if (cancelBtn) cancelBtn.hidden = !status.running;

  const clearBtn = $('sceneCutClearBtn');
  if (clearBtn) clearBtn.hidden = status.running || !status.hasData;

  const prevBtn = $('sceneCutPrevBtn');
  const nextBtn = $('sceneCutNextBtn');
  if (prevBtn) prevBtn.disabled = !status.cutCount;
  if (nextBtn) nextBtn.disabled = !status.cutCount;

  const addBtn = $('sceneCutAddBtn');
  if (addBtn) addBtn.disabled = status.running || !hasVideo;

  const removeBtn = $('sceneCutRemoveBtn');
  if (removeBtn) removeBtn.disabled = status.running || !status.cutCount;

  const splitBtn = $('sceneCutSplitBtn');
  if (splitBtn) {
    const splitPlan = hasVideo ? planSceneCutClipSplits() : { scope: 'all', cutCount: 0, clipCount: 0 };
    const dynamicClipsCount = Array.isArray(State.clips)
      ? State.clips.filter(c => c && c.type !== 'image').length
      : 0;
    splitBtn.disabled = status.running || !splitPlan.cutCount;
    if (splitPlan.cutCount > 0) {
      const scoped = splitPlan.scope === 'selected' && dynamicClipsCount > splitPlan.clipCount;
      splitBtn.textContent = scoped
        ? `✂ 依切點切分選取片段（${splitPlan.cutCount}）`
        : `✂ 依切點切分片段（${splitPlan.cutCount}）`;
    } else {
      splitBtn.textContent = '✂ 依切點切分片段';
    }
  }

  const alignSubsBtn = $('sceneCutAlignSubsBtn');
  if (alignSubsBtn) {
    const tkLocked = !!State.tracks?.[State.listTrack]?.locked;
    const trackCues = Array.isArray(State.cues)
      ? State.cues.filter(c => (c.track || 0) === State.listTrack)
      : [];
    const cutTimes = status.cutCount > 0 ? getActiveTimelineSceneCutTimes() : [];
    const shotIssues = cutTimes.length && trackCues.length
      ? auditShotChanges({ cues: trackCues, cutTimes, fps: State.fps })
      : [];
    alignSubsBtn.disabled = status.running || tkLocked || !shotIssues.length;
    alignSubsBtn.textContent = shotIssues.length > 0
      ? `⇥ 對齊本軌跨切鏡字幕（${shotIssues.length} 句）`
      : '⇥ 對齊本軌跨切鏡字幕';
  }

  const sensSel = $('sceneCutSensitivitySel');
  if (sensSel && sensSel.value !== State.sceneCutSensitivity) {
    sensSel.value = State.sceneCutSensitivity;
  }
  const guidesChk = $('sceneCutGuidesChk');
  if (guidesChk) guidesChk.checked = !!State.sceneCutGuides;

  const snapChk = $('sceneCutSnapChk');
  if (snapChk) snapChk.checked = !!State.sceneCutSnap;

  const ioSnapSel = $('sceneCutIoSnapSel');
  if (ioSnapSel && ioSnapSel.value !== String(State.sceneCutIoSnapFrames || 0)) {
    ioSnapSel.value = String(State.sceneCutIoSnapFrames || 0);
  }
}

export async function startSceneCutDetection({ targetClip = null, force = false, openPanelIfNeeded = false } = {}) {
  if (openPanelIfNeeded && !$('sceneCutPanel')?.classList.contains('show')) {
    togglePanel('sceneCutPanel');
  }
  const ownsWorkspace = Project.captureWorkspaceOwnership();
  renderSceneCutPanel();
  try {
    const res = await runSceneCutDetection({ targetClip, force, ownsWorkspace });
    if (res.status === 'busy') {
      showToast('鏡頭切換偵測正在進行中');
      return res;
    }
    if (res.status === 'no-video') {
      showToast('目前沒有可分析的影片素材');
      return res;
    }
    if (res.status === 'cancelled') {
      setStatus('已取消鏡頭切換偵測', 'ok');
      return res;
    }
    if (!State.sceneCutGuides) {
      State.sceneCutGuides = true;
      void saveConfig();
    }
    renderSceneCutPanel();
    drawTimeline();
    const msg = res.cached
      ? `鏡頭切換已就緒（快取，共 ${res.count} 個切鏡點）`
      : `鏡頭切換偵測完成：共 ${res.count} 個切鏡點`;
    showToast(msg);
    setStatus(msg, 'ok');
    return res;
  } catch (error) {
    const msg = `鏡頭切換偵測失敗：${error?.message || error}`;
    showToast(msg, 'error');
    setStatus(msg, 'err');
    renderSceneCutPanel();
    return { status: 'failed', error };
  }
}

export function stopSceneCutDetection() {
  if (cancelSceneCutDetection()) {
    showToast('正在停止鏡頭切換偵測…');
  }
  renderSceneCutPanel();
}

export function clearSceneCutDisplay() {
  if (clearDetectedSceneCuts()) {
    drawTimeline();
    renderSceneCutPanel();
    showToast('已清除切鏡標記（可按 Ctrl+Z 復原）');
  }
}

export function addSceneCutAtPlayhead() {
  const res = addManualSceneCutAtTimelineTime(Media.displayTime());
  if (res.ok) {
    void saveConfig();
    const tc = secToEncore(res.time, State.fps, State.dropFrame);
    showToast(`已新增鏡頭切點 ${tc}`);
    setStatus(`已新增鏡頭切點 ${tc}`, 'ok');
    return res;
  }
  if (res.status === 'already-exists') {
    showToast('目前影格已有鏡頭切點');
  } else if (res.status === 'near-edge') {
    showToast('播放點位於片段邊界，請移至片段內再新增切點');
  } else {
    showToast('播放點不在影片片段上');
  }
  return res;
}

export function removeSceneCutAtPlayhead() {
  const res = removeSceneCutAtTimelineTime(Media.displayTime(), { maxFrames: 2 });
  if (res.ok) {
    const tc = secToEncore(res.time, State.fps, State.dropFrame);
    showToast(`已刪除鏡頭切點 ${tc}`);
    setStatus(`已刪除鏡頭切點 ${tc}`, 'ok');
    return res;
  }
  showToast('播放點附近沒有鏡頭切點');
  return res;
}

export function splitClipsBySceneCuts(options = {}) {
  return Media.splitClipsAtSceneCuts(options);
}

export function initSceneCutPanel() {
  if (_bound || typeof document === 'undefined') return;
  _bound = true;

  $('sceneCutSensitivitySel')?.addEventListener('change', e => {
    const val = e.target.value;
    if (['high', 'medium', 'low'].includes(val)) {
      State.sceneCutSensitivity = val;
      void saveConfig();
      renderSceneCutPanel();
      drawTimeline();
      emit('render:checkPanel');
    }
  });

  $('sceneCutGuidesChk')?.addEventListener('change', e => {
    State.sceneCutGuides = !!e.target.checked;
    void saveConfig();
    renderSceneCutPanel();
    drawTimeline();
  });

  $('sceneCutSnapChk')?.addEventListener('change', e => {
    State.sceneCutSnap = !!e.target.checked;
    void saveConfig();
    renderSceneCutPanel();
  });

  $('sceneCutIoSnapSel')?.addEventListener('change', e => {
    const n = Number(e.target.value);
    if (Number.isInteger(n) && n >= 0 && n <= 8) {
      State.sceneCutIoSnapFrames = n;
      void saveConfig();
      renderSceneCutPanel();
    }
  });

  on('scenecuts:progress', () => {
    renderSceneCutPanel();
  });
  on('scenecuts:changed', () => {
    hideSceneCutHoverPreview();
    renderSceneCutPanel();
    drawTimeline();
    emit('render:checkPanel');
  });
  on('scenecuts:panelRefresh', () => {
    renderSceneCutPanel();
  });
  on('sceneCuts:detectClip', clip => {
    void startSceneCutDetection({ targetClip: clip, openPanelIfNeeded: true });
  });
  Project?.onWorkspaceInvalidated?.(() => resetSceneCutPreviewCache());

  renderSceneCutPanel();
}
