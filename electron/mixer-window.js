'use strict';

// 獨立音量表原生視窗生命週期管理：比照 compare-window.js 採隔離 sandbox 與受限 IPC；
// 狀態與音訊計算仍由主 renderer 的 src/mixer.js 單一權威持有，本檔只負責視窗與雙向轉送。
function createMixerWindow({ createWindow, document, preload, protectWindow, onClosed }) {
  let current = null;
  let savedBounds = null;
  let alwaysOnTop = false;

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
      if (requestedBounds) current.window.setPosition?.(requestedBounds.x, requestedBounds.y);
      if (current.window.isMinimized?.()) current.window.restore?.();
      current.window.show();
      current.window.focus();
      sendState(current);
      return;
    }
    const opts = {
      width: savedBounds?.width || 1420,
      height: savedBounds?.height || 580,
      minWidth: 520,
      minHeight: 490,
      backgroundColor: '#141822',
      title: '音量表 — SUB TOOL',
      autoHideMenuBar: true,
      alwaysOnTop,
      webPreferences: { preload, nodeIntegration: false, contextIsolation: true, sandbox: true },
    };
    if (requestedBounds) {
      opts.x = requestedBounds.x;
      opts.y = requestedBounds.y;
    } else if (savedBounds && Number.isFinite(savedBounds.x) && Number.isFinite(savedBounds.y)) {
      opts.x = savedBounds.x;
      opts.y = savedBounds.y;
    }
    const window = createWindow(opts);
    const owned = { window, payload: payload || null, ready: false };
    current = owned;
    window.setMenu?.(null);
    protectWindow(window, { document });
    window.on?.('move', () => captureBounds(window));
    window.on?.('resize', () => captureBounds(window));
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

module.exports = { createMixerWindow };
