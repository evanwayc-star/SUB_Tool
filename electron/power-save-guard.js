/* ==============================================================================
   SUB Tool — 背景工作防休眠、工作列進度與批次完成通知 ("electron/power-save-guard.js")
   ==============================================================================
   職責：
   1. createPowerSaveGuard：追蹤匯出佇列、FFmpeg 轉檔／波形、鏡頭切鏡、語音／畫面辨識與響度正規化等
      長時間背景工作，有活動工作時啟動 Electron powerSaveBlocker('prevent-app-suspension')，
      全部結束或程式關閉時立即釋放，絕不常駐阻擋系統休眠。
   2. computeQueueTaskbarProgress / createQueueDesktopFeedback：依匯出佇列目前批次計算 Windows / macOS
      工作列／Dock 進度條比例與狀態（normal / paused / 清除 -1），並於批次工作全數結束時發送原生通知。
============================================================================== */
'use strict';

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function createPowerSaveGuard({ powerSaveBlocker, mode = 'prevent-app-suspension' } = {}) {
  const activeSources = new Set();
  const activeLeases = new Map();
  let nextLeaseId = 1;
  let blockerId = null;

  function syncBlocker() {
    const shouldBlock = activeSources.size > 0 || activeLeases.size > 0;
    if (shouldBlock && blockerId === null) {
      try {
        const started = powerSaveBlocker?.start?.(mode);
        if (typeof started === 'number' && Number.isFinite(started)) {
          blockerId = started;
        } else {
          blockerId = -1;
        }
      } catch (_) {
        blockerId = null;
      }
      return;
    }
    if (!shouldBlock && blockerId !== null) {
      const id = blockerId;
      blockerId = null;
      if (id >= 0) {
        try {
          if (typeof powerSaveBlocker?.isStarted !== 'function' || powerSaveBlocker.isStarted(id)) {
            powerSaveBlocker?.stop?.(id);
          }
        } catch (_) {}
      }
    }
  }

  function setSourceActive(sourceName, active) {
    if (typeof sourceName !== 'string' || !sourceName) return blockerId !== null;
    if (active) activeSources.add(sourceName);
    else activeSources.delete(sourceName);
    syncBlocker();
    return blockerId !== null;
  }

  function acquire(reason = 'background-task') {
    const id = nextLeaseId++;
    activeLeases.set(id, String(reason || 'background-task'));
    syncBlocker();
    let released = false;
    return () => {
      if (released) return false;
      released = true;
      const existed = activeLeases.delete(id);
      if (existed) syncBlocker();
      return existed;
    };
  }

  function trackPromise(reason, action) {
    const release = acquire(reason);
    let result;
    try {
      result = typeof action === 'function' ? action() : action;
    } catch (error) {
      release();
      throw error;
    }
    if (result && typeof result.then === 'function') {
      return result.then(
        value => {
          release();
          return value;
        },
        error => {
          release();
          throw error;
        },
      );
    }
    release();
    return result;
  }

  function dispose() {
    activeSources.clear();
    activeLeases.clear();
    syncBlocker();
  }

  function snapshot() {
    return {
      blocking: blockerId !== null,
      blockerId,
      sources: [...activeSources],
      leaseCount: activeLeases.size,
      reasons: [...activeLeases.values()],
    };
  }

  return Object.freeze({
    setSourceActive,
    acquire,
    trackPromise,
    dispose,
    isBlocking: () => blockerId !== null,
    snapshot,
  });
}

function computeQueueTaskbarProgress({ jobs = [], isPaused = false, baselineTerminalIds = null } = {}) {
  const list = Array.isArray(jobs) ? jobs.filter(Boolean) : [];
  const runningJobs = list.filter(job => job.status === 'running' || job.status === 'stopping');
  const queuedJobs = list.filter(job => job.status === 'queued');
  const activeCount = runningJobs.length + queuedJobs.length;
  if (activeCount === 0) {
    return {
      active: false,
      hasRunningProcess: false,
      progress: -1,
      mode: 'none',
      doneCount: 0,
      failedCount: 0,
    };
  }

  const excluded = baselineTerminalIds instanceof Set ? baselineTerminalIds : new Set();
  const waveTerminalJobs = list.filter(
    job => !excluded.has(job.id) && (job.status === 'done' || job.status === 'failed' || job.status === 'stopped'),
  );
  const doneCount = waveTerminalJobs.filter(job => job.status === 'done').length;
  const failedCount = waveTerminalJobs.filter(job => job.status === 'failed').length;
  const settledUnits = waveTerminalJobs.length;
  const runningUnits = runningJobs.reduce(
    (sum, job) => sum + clamp((Number(job.pct) || 0) / 100, 0, 1),
    0,
  );
  const totalUnits = Math.max(1, settledUnits + activeCount);
  const progress = clamp((settledUnits + runningUnits) / totalUnits, 0.02, 0.99);
  const hasRunningProcess = runningJobs.length > 0;
  const mode = (isPaused && !hasRunningProcess) ? 'paused' : 'normal';

  return {
    active: true,
    hasRunningProcess,
    progress,
    mode,
    doneCount,
    failedCount,
  };
}

function createQueueDesktopFeedback({
  powerSaveGuard = null,
  setProgressBar = () => {},
  notify = () => {},
} = {}) {
  let waveActive = false;
  let waveHadRunningWork = false;
  let baselineTerminalIds = new Set();
  let lastProgress = -1;
  let lastMode = 'none';

  function applyTaskbar(progress, mode, { force = false } = {}) {
    if (!force && progress === lastProgress && mode === lastMode) return;
    lastProgress = progress;
    lastMode = mode;
    try {
      if (progress < 0) setProgressBar(-1);
      else setProgressBar(progress, { mode });
    } catch (_) {}
  }

  function reapplyTaskbar() {
    applyTaskbar(lastProgress, lastMode, { force: true });
  }

  function sync({ jobs = [], isPaused = false, shuttingDown = false } = {}) {
    const list = Array.isArray(jobs) ? jobs.filter(Boolean) : [];
    const hasPendingOrRunning = list.some(
      job => job.status === 'running' || job.status === 'stopping' || job.status === 'queued',
    );

    if (hasPendingOrRunning && !waveActive) {
      waveActive = true;
      waveHadRunningWork = false;
      baselineTerminalIds = new Set(
        list
          .filter(job => job.status === 'done' || job.status === 'failed' || job.status === 'stopped')
          .map(job => job.id),
      );
    }

    const state = computeQueueTaskbarProgress({
      jobs: list,
      isPaused,
      baselineTerminalIds,
    });

    if (state.active) {
      if (state.hasRunningProcess) waveHadRunningWork = true;
      powerSaveGuard?.setSourceActive?.('export-queue', state.hasRunningProcess && !shuttingDown);
      applyTaskbar(shuttingDown ? -1 : state.progress, state.mode);
      return state;
    }

    powerSaveGuard?.setSourceActive?.('export-queue', false);
    applyTaskbar(-1, 'none');

    if (waveActive) {
      const waveTerminal = list.filter(
        job => !baselineTerminalIds.has(job.id) && (job.status === 'done' || job.status === 'failed'),
      );
      const doneCount = waveTerminal.filter(job => job.status === 'done').length;
      const failedCount = waveTerminal.filter(job => job.status === 'failed').length;
      const shouldNotify = waveHadRunningWork && !shuttingDown && (doneCount > 0 || failedCount > 0);
      waveActive = false;
      waveHadRunningWork = false;
      baselineTerminalIds = new Set();

      if (shouldNotify) {
        const title = failedCount === 0
          ? 'SUB Tool 匯出完成'
          : doneCount === 0
            ? 'SUB Tool 匯出失敗'
            : 'SUB Tool 匯出佇列已結束';
        const body = failedCount === 0
          ? `已完成 ${doneCount} 項交付工作。`
          : doneCount === 0
            ? `有 ${failedCount} 項交付工作失敗，請檢查匯出佇列。`
            : `完成 ${doneCount} 項、失敗 ${failedCount} 項，請檢查匯出佇列。`;
        try { notify({ title, body, doneCount, failedCount }); } catch (_) {}
      }
    }

    return state;
  }

  function reset() {
    waveActive = false;
    waveHadRunningWork = false;
    baselineTerminalIds = new Set();
    powerSaveGuard?.setSourceActive?.('export-queue', false);
    applyTaskbar(-1, 'none');
  }

  return Object.freeze({
    sync,
    reset,
    reapplyTaskbar,
  });
}

module.exports = {
  createPowerSaveGuard,
  computeQueueTaskbarProgress,
  createQueueDesktopFeedback,
};
