/* ==============================================================================
   SUB Tool — 通用外接旋鈕與 MIDI 輸入模組 ("src/rotary-input.js")
   ==============================================================================
   提供不綁定特定廠牌的通用旋鈕訊號正規化：
   1. 滾輪／高解析旋鈕格段累加器（createWheelDetentAccumulator）：
      - 傳統有段滾輪／旋鈕（單格 >= 40px 或行模式）立即單格觸發，零延遲且不連跳。
      - 精密無段旋鈕／觸控板微幅位移依方向累積達門檻才觸發一格，反向或停頓即重置。
   2. 通用 USB MIDI 旋鈕解碼器（createMidiDecoder）：
      - 自動辨識絕對 CC（0..127）、相對二補數（1..31 / 97..127）、
        相對二進位偏移（65..95 / 33..63）以及 Note On 旋鈕按鍵。
   3. 熱插拔 Web MIDI 監聽（createRotaryMidiRuntime / RotaryMidi）：
      - 免裝額外驅動，偵測並接收任何標準 USB-MIDI 旋鈕控制器，支援快捷鍵錄製攔截。
   ============================================================================== */
import { bindFromWheelEvent, bindFromMidiId } from './keybinding-engine.js';

/**
 * 建立滾輪／無段旋鈕格段累加器。
 * 單次傳統有段滾輪事件觸發 1 格；精密微幅事件累積達 threshold 才觸發 1 格。
 */
export function createWheelDetentAccumulator({
  threshold = 40,
  resetMs = 180,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
} = {}) {
  let acc = 0;
  let lastKey = '';
  let lastAt = 0;

  function reset() {
    acc = 0;
    lastKey = '';
    lastAt = 0;
  }

  function consume(e) {
    const bind = bindFromWheelEvent(e);
    if (!bind) return null;
    const axisDelta = (bind.wheel === 'left' || bind.wheel === 'right')
      ? Math.abs(Number(e.deltaX) || 0)
      : Math.abs(Number(e.deltaY) || 0);
    const t = now();
    const key = `${bind.wheel}|${bind.ctrl ? 1 : 0}${bind.shift ? 1 : 0}${bind.alt ? 1 : 0}`;
    const isLineOrPage = Number(e.deltaMode) === 1 || Number(e.deltaMode) === 2;

    if (isLineOrPage || axisDelta >= threshold) {
      acc = 0;
      lastKey = key;
      lastAt = t;
      return { bind, steps: 1 };
    }

    if (key !== lastKey || (lastAt > 0 && t - lastAt > resetMs)) {
      acc = 0;
    }
    lastKey = key;
    lastAt = t;
    acc += axisDelta;

    if (acc >= threshold) {
      acc = Math.min(threshold - 1, acc - threshold);
      return { bind, steps: 1 };
    }
    return null;
  }

  return { consume, reset };
}

/**
 * 建立標準 MIDI CC / Note 旋鈕解碼器。
 * 自動相容絕對式旋鈕、相對二補數（2's complement）與相對偏移（binary offset）編碼器。
 */
export function createMidiDecoder() {
  const ccState = new Map();

  function reset() {
    ccState.clear();
  }

  function decode(data, portId = 'default') {
    if (!data || data.length < 2) return null;
    const status = data[0] & 0xFF;
    const type = status & 0xF0;
    const channel = (status & 0x0F) + 1;
    const d1 = data[1] & 0x7F;
    const d2 = data.length >= 3 ? (data[2] & 0x7F) : 0;

    // Note On (velocity > 0)：旋鈕按下或輔助按鍵
    if (type === 0x90 && d2 > 0) {
      const midi = `note:${channel}:${d1}`;
      const bind = bindFromMidiId(midi);
      return bind ? { midi, bind, kind: 'button', channel, number: d1 } : null;
    }

    // Control Change：旋鈕轉動
    if (type !== 0xB0 || data.length < 3) return null;

    const stateKey = `${portId}:${channel}:${d1}`;
    const entry = ccState.get(stateKey);
    let dir = null;

    if (!entry) {
      ccState.set(stateKey, { prev: d2, mode: 'unknown' });
      if (d2 === 1) dir = 'inc';
      else if (d2 === 127) dir = 'dec';
      else return null; // 首次讀值先建立基準，下一格即可確定方向
    } else if (entry.mode === 'rel-2s') {
      entry.prev = d2;
      if (d2 >= 1 && d2 <= 63) dir = 'inc';
      else if (d2 >= 65 && d2 <= 127) dir = 'dec';
    } else if (entry.mode === 'rel-bin') {
      entry.prev = d2;
      if (d2 >= 65 && d2 <= 127) dir = 'inc';
      else if (d2 >= 1 && d2 <= 63) dir = 'dec';
    } else {
      const prev = entry.prev;
      entry.prev = d2;
      if (d2 === prev) {
        if (d2 >= 1 && d2 <= 31) {
          entry.mode = 'rel-2s';
          dir = 'inc';
        } else if (d2 >= 97 && d2 <= 127) {
          entry.mode = 'rel-2s';
          dir = 'dec';
        } else if (d2 >= 65 && d2 <= 95) {
          entry.mode = 'rel-bin';
          dir = 'inc';
        } else if (d2 >= 33 && d2 <= 63) {
          entry.mode = 'rel-bin';
          dir = 'dec';
        } else if (d2 === 0) {
          dir = 'dec';
        }
      } else if (Math.abs(d2 - prev) >= 64) {
        // 相對二補數在順／逆時針切換時會從 1..31 直接跳至 97..127
        entry.mode = 'rel-2s';
        dir = d2 < 64 ? 'inc' : 'dec';
      } else {
        dir = d2 > prev ? 'inc' : 'dec';
      }
    }

    if (!dir) return null;
    const midi = `cc:${channel}:${d1}:${dir}`;
    const bind = bindFromMidiId(midi);
    return bind ? { midi, bind, kind: 'rotary', direction: dir, channel, number: d1 } : null;
  }

  return { decode, reset };
}

/**
 * Web MIDI 熱插拔監聽器工廠。
 * 沒有 MIDI 裝置或不支援 Web MIDI 時靜默待機，不阻礙主流程。
 */
export function createRotaryMidiRuntime({
  getNavigator = () => (typeof navigator !== 'undefined' ? navigator : null),
} = {}) {
  const decoder = createMidiDecoder();
  const actionListeners = new Set();
  const deviceListeners = new Set();
  let recorder = null;
  let access = null;
  let initPromise = null;
  const boundInputs = new Map();

  function getDevices() {
    if (!access?.inputs) return [];
    const names = [];
    for (const input of access.inputs.values()) {
      if (input.state !== 'disconnected') {
        const name = String(input.name || input.manufacturer || 'USB MIDI').trim();
        if (name && !names.includes(name)) names.push(name);
      }
    }
    return names;
  }

  function notifyDevices() {
    const devices = getDevices();
    for (const fn of deviceListeners) {
      try { fn(devices); } catch (_) {}
    }
  }

  function handleMessage(portId, event) {
    const decoded = decoder.decode(event?.data, portId);
    if (!decoded) return;
    if (typeof recorder === 'function') {
      try { recorder(decoded); } catch (_) {}
      return;
    }
    for (const fn of actionListeners) {
      try { fn(decoded); } catch (_) {}
    }
  }

  function syncPorts() {
    if (!access?.inputs) return;
    const liveIds = new Set();
    for (const input of access.inputs.values()) {
      const id = input.id || input.name || 'midi';
      if (input.state === 'disconnected') continue;
      liveIds.add(id);
      if (boundInputs.get(id) === input) continue;
      boundInputs.set(id, input);
      input.onmidimessage = ev => handleMessage(id, ev);
    }
    for (const [id, input] of boundInputs.entries()) {
      if (!liveIds.has(id)) {
        try { input.onmidimessage = null; } catch (_) {}
        boundInputs.delete(id);
      }
    }
    notifyDevices();
  }

  function init() {
    if (initPromise) return initPromise;
    const nav = getNavigator();
    if (!nav || typeof nav.requestMIDIAccess !== 'function') {
      initPromise = Promise.resolve(false);
      return initPromise;
    }
    initPromise = Promise.resolve()
      .then(() => nav.requestMIDIAccess({ sysex: false }))
      .then(midiAccess => {
        access = midiAccess;
        if (access) {
          access.onstatechange = () => syncPorts();
          syncPorts();
        }
        return !!access;
      })
      .catch(() => false);
    return initPromise;
  }

  function onMidi(fn) {
    if (typeof fn !== 'function') return () => {};
    actionListeners.add(fn);
    return () => actionListeners.delete(fn);
  }

  function onDevicesChanged(fn) {
    if (typeof fn !== 'function') return () => {};
    deviceListeners.add(fn);
    return () => deviceListeners.delete(fn);
  }

  function setRecorder(fn) {
    recorder = typeof fn === 'function' ? fn : null;
  }

  return {
    init,
    onMidi,
    onDevicesChanged,
    setRecorder,
    getDevices,
    resetDecoder: () => decoder.reset(),
  };
}

export const RotaryMidi = createRotaryMidiRuntime();
