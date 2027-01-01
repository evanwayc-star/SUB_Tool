'use strict';

function clampMixerBounds(bounds, workArea, { minWidth = 520, minHeight = 490 } = {}) {
  const raw = bounds && typeof bounds === 'object' ? bounds : {};
  let width = Number.isFinite(raw.width) && raw.width > 0 ? Math.round(raw.width) : 1420;
  let height = Number.isFinite(raw.height) && raw.height > 0 ? Math.round(raw.height) : 580;
  const hasPos = Number.isFinite(raw.x) && Number.isFinite(raw.y);
  let x = hasPos ? Math.round(raw.x) : undefined;
  let y = hasPos ? Math.round(raw.y) : undefined;

  if (workArea && Number.isFinite(workArea.x) && Number.isFinite(workArea.y)
    && Number.isFinite(workArea.width) && workArea.width > 0
    && Number.isFinite(workArea.height) && workArea.height > 0) {
    const effMinW = Math.min(minWidth, workArea.width);
    const effMinH = Math.min(minHeight, workArea.height);
    width = Math.round(Math.max(effMinW, Math.min(width, workArea.width)));
    height = Math.round(Math.max(effMinH, Math.min(height, workArea.height)));
    if (hasPos) {
      const maxX = workArea.x + Math.max(0, workArea.width - width);
      const maxY = workArea.y + Math.max(0, workArea.height - height);
      x = Math.round(Math.max(workArea.x, Math.min(x, maxX)));
      y = Math.round(Math.max(workArea.y, Math.min(y, maxY)));
    }
  }
  return hasPos ? { x, y, width, height } : { width, height };
}

// 獨立音量表原生視窗生命週期管理：比照 compare-window.js 採隔離 sandbox 與受限 IPC；
// 狀態與音訊計算仍由主 renderer 的 src/mixer.js 單一權威持有，本檔只負責視窗與雙向轉送。
function createMixerWindow({ createWindow, document, preload, protectWindow, onClosed, clampBounds }) {
  let current = null;
  let savedBounds = null;
  let alwaysOnTop = false;

  const applyClamp = candidate => {
    if (typeof clampBounds !== 'function') return candidate;
    try {
      const next = clampBounds(candidate);
      if (next && typeof next === 'object') return next;
    } catch (_) {}
    return candidate;
  };

  const live = owned => current === owned && !owned.window.isDestroyed();
  const sendState = owned => {
    if (!live(owned) || !owned.ready || !owned.payload) return;
    owned.window.webContents.send('mixer:state', {
      ...owned.payload,
      alwaysOnTop,
    });
  };
  const captureBounds = win => {
    try {
      if (!win || win.isDestroyed() || win.isMinimized?.() || win.isMaximized?.()) return;
      const b = win.getBounds?.();
      if (b && Number.isFinite(b.width) && Number.isFinite(b.height) && b.width >= 480 && b.height >= 350) {
        savedBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      }
    } catch (_) {}
  };

  function open(payload) {
    const requestedBounds = payload?.bounds && Number.isFinite(payload.bounds.x) && Number.isFinite(payload.bounds.y)
      ? { x: Math.round(payload.bounds.x), y: Math.round(payload.bounds.y) }
      : null;
    if (current && live(current)) {
      if (payload && typeof payload === 'object') current.payload = payload;
      if (requestedBounds) {
        const cur = current.window.getBounds?.() || {};
        const clampedPos = applyClamp({
          x: requestedBounds.x,
          y: requestedBounds.y,
          width: Number.isFinite(cur.width) && cur.width > 0 ? cur.width : (savedBounds?.width || 1420),
          height: Number.isFinite(cur.height) && cur.height > 0 ? cur.height : (savedBounds?.height || 580),
        });
        const nx = Number.isFinite(clampedPos?.x) ? clampedPos.x : requestedBounds.x;
        const ny = Number.isFinite(clampedPos?.y) ? clampedPos.y : requestedBounds.y;
        current.window.setPosition?.(nx, ny);
      }
      if (current.window.isMinimized?.()) current.window.restore?.();
      current.window.show();
      current.window.focus();
      sendState(current);
      return;
    }
    const desired = {
      width: savedBounds?.width || 1420,
      height: savedBounds?.height || 580,
    };
    if (requestedBounds) {
      desired.x = requestedBounds.x;
      desired.y = requestedBounds.y;
    } else if (savedBounds && Number.isFinite(savedBounds.x) && Number.isFinite(savedBounds.y)) {
      desired.x = savedBounds.x;
      desired.y = savedBounds.y;
    }
    const resolved = applyClamp(desired);
    const width = Number.isFinite(resolved?.width) && resolved.width > 0 ? resolved.width : desired.width;
    const height = Number.isFinite(resolved?.height) && resolved.height > 0 ? resolved.height : desired.height;
    const opts = {
      width,
      height,
      minWidth: Math.min(520, width),
      minHeight: Math.min(490, height),
      backgroundColor: '#141822',
      title: '音量表 — SUB TOOL',
      autoHideMenuBar: true,
      alwaysOnTop,
      webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true },
    };
    if (Number.isFinite(resolved?.x) && Number.isFinite(resolved?.y)) {
      opts.x = resolved.x;
      opts.y = resolved.y;
    }
    const window = createWindow(opts);
    const owned = { window, payload: payload || null, ready: false };
    current = owned;
    window.setMenu?.(null);
    protectWindow(window, { document });
    window.on?.('move', () => captureBounds(window));
    window.on?.('resize', () => captureBounds(window));
    window.on?.('close', () => captureBounds(window));
    window.webContents.once('did-finish-load', () => {
      if (!live(owned)) return;
      owned.ready = true;
      sendState(owned);
    });
    window.on('closed', () => {
      if (current !== owned) return;
      current = null;
      onClosed?.();
    });
    window.loadFile(document);
  }

  return Object.freeze({
    open,
    syncState(payload) {
      if (!current || !live(current)) return false;
      current.payload = payload;
      sendState(current);
      return true;
    },
    syncLevels(levels) {
      if (!current || !live(current) || !current.ready) return false;
      current.window.webContents.send('mixer:levels', levels);
      return true;
    },
    setAlwaysOnTop(flag) {
      alwaysOnTop = !!flag;
      if (current && live(current)) {
        current.window.setAlwaysOnTop?.(alwaysOnTop);
        sendState(current);
      }
      return alwaysOnTop;
    },
    isOpen() {
      return !!(current && live(current));
    },
    isSender(sender) {
      return !!(current && live(current) && sender === current.window.webContents);
    },
    close() {
      if (current && live(current)) {
        captureBounds(current.window);
        current.window.close();
      }
    },
  });
}

module.exports = { createMixerWindow, clampMixerBounds };
