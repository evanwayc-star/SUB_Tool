'use strict';

// 標準瀏覽器等級縮放步階（50%–200%），供主視窗與獨立工具視窗共用。
const UI_ZOOM_STEPS = Object.freeze([0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);
const ZOOM_EPS = 1e-4;

function uiZoomActionFromInput(input, { platform = process.platform } = {}) {
  if (!input || input.type !== 'keyDown') return null;
  const isMac = platform === 'darwin';
  const primary = isMac ? !!input.meta && !input.control : !!input.control && !input.meta;
  if (!primary || input.alt) return null;

  const code = typeof input.code === 'string' ? input.code : '';
  const key = typeof input.key === 'string' ? input.key : '';

  if (code === 'Equal' || code === 'NumpadAdd' || key === '+' || key === '=') return 'in';
  if (code === 'Minus' || code === 'NumpadSubtract' || key === '-' || key === '_') return 'out';
  if (!input.shift && (code === 'Digit0' || code === 'Numpad0' || key === '0')) return 'reset';
  return null;
}

function nextUiZoomFactor(current, action) {
  const cur = Number.isFinite(current) && current > 0 ? current : 1;
  if (action === 'reset') return 1;
  if (action === 'in') {
    for (const step of UI_ZOOM_STEPS) {
      if (step > cur + ZOOM_EPS) return step;
    }
    return UI_ZOOM_STEPS[UI_ZOOM_STEPS.length - 1];
  }
  if (action === 'out') {
    for (let i = UI_ZOOM_STEPS.length - 1; i >= 0; i--) {
      if (UI_ZOOM_STEPS[i] < cur - ZOOM_EPS) return UI_ZOOM_STEPS[i];
    }
    return UI_ZOOM_STEPS[0];
  }
  return cur;
}

function applyWindowUiZoom(win, action, { onAfterZoom } = {}) {
  if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) return null;
  const cur = typeof win.webContents.getZoomFactor === 'function' ? win.webContents.getZoomFactor() : 1;
  const next = nextUiZoomFactor(cur, action);
  if (typeof win.webContents.setZoomFactor === 'function') {
    win.webContents.setZoomFactor(next);
  }
  if (typeof onAfterZoom === 'function') onAfterZoom(next, win);
  return next;
}

function attachUiZoomShortcuts(win, { platform = process.platform, onAfterZoom } = {}) {
  if (!win || win.isDestroyed?.() || !win.webContents || typeof win.webContents.on !== 'function') return () => {};
  const listener = (event, input) => {
    const action = uiZoomActionFromInput(input, { platform });
    if (!action) return;
    event?.preventDefault?.();
    applyWindowUiZoom(win, action, { onAfterZoom });
  };
  win.webContents.on('before-input-event', listener);
  return () => {
    if (!win.isDestroyed?.() && !win.webContents?.isDestroyed?.()) {
      win.webContents.removeListener?.('before-input-event', listener);
    }
  };
}

module.exports = {
  UI_ZOOM_STEPS,
  uiZoomActionFromInput,
  nextUiZoomFactor,
  applyWindowUiZoom,
  attachUiZoomShortcuts,
};
