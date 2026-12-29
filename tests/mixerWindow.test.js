// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createMixerWindow } = require('../electron/mixer-window.js');

function createFakeWindow(options) {
  const listeners = new Map();
  const wcListeners = new Map();
  let destroyed = false;
  let bounds = {
    x: options.x ?? 100,
    y: options.y ?? 120,
    width: options.width,
    height: options.height,
  };
  const sent = [];
  const win = {
    options,
    sent,
    alwaysOnTop: !!options.alwaysOnTop,
    isDestroyed: () => destroyed,
    isMinimized: () => false,
    isMaximized: () => false,
    getBounds: () => ({ ...bounds }),
    setBounds: (b) => { bounds = { ...bounds, ...b }; },
    setMenu: vi.fn(),
    setAlwaysOnTop: vi.fn((flag) => { win.alwaysOnTop = !!flag; }),
    show: vi.fn(),
    focus: vi.fn(),
    restore: vi.fn(),
    loadFile: vi.fn(),
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    emit: (ev, ...args) => {
      for (const fn of listeners.get(ev) || []) fn(...args);
    },
    close: vi.fn(() => {
      if (destroyed) return;
      destroyed = true;
      win.emit('closed');
    }),
    webContents: {
      send: (ch, payload) => sent.push({ ch, payload }),
      once: (ev, fn) => {
        if (!wcListeners.has(ev)) wcListeners.set(ev, []);
        wcListeners.get(ev).push(fn);
      },
      emit: (ev, ...args) => {
        const list = wcListeners.get(ev) || [];
        wcListeners.delete(ev);
        for (const fn of list) fn(...args);
      },
    },
  };
  return win;
}

describe('electron/mixer-window.js 獨立音量表視窗控制器', () => {
  it('以 sandbox 隔離建立視窗、記憶位置尺寸、支援置頂與嚴格驗證 IPC sender', () => {
    const windows = [];
    const protectWindow = vi.fn();
    const onClosed = vi.fn();
    const ctrl = createMixerWindow({
      createWindow: (opts) => {
        const w = createFakeWindow(opts);
        windows.push(w);
        return w;
      },
      document: '/app/electron/mixer.html',
      preload: '/app/electron/mixer-preload.js',
      protectWindow,
      onClosed,
    });

    ctrl.open({ busCount: 8 });
    expect(windows).toHaveLength(1);
    const w1 = windows[0];
    expect(w1.options.webPreferences).toEqual({
      preload: '/app/electron/mixer-preload.js',
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    });
    expect(protectWindow).toHaveBeenCalledWith(w1, { document: '/app/electron/mixer.html' });
    expect(w1.loadFile).toHaveBeenCalledWith('/app/electron/mixer.html');
    expect(ctrl.isOpen()).toBe(true);
    expect(ctrl.isSender(w1.webContents)).toBe(true);
    expect(ctrl.isSender({})).toBe(false);

    // 未完成 did-finish-load 前不提前發送
    expect(w1.sent).toHaveLength(0);
    expect(ctrl.syncLevels([{ id: 'ab1', mask: '50%' }])).toBe(false);

    // 載入完成後立即同步最新狀態與即時電平
    w1.webContents.emit('did-finish-load');
    expect(w1.sent.at(-1)).toEqual({ ch: 'mixer:state', payload: { busCount: 8, alwaysOnTop: false } });
    expect(ctrl.syncLevels([{ id: 'ab1', mask: '50%' }])).toBe(true);
    expect(w1.sent.at(-1)).toEqual({ ch: 'mixer:levels', payload: [{ id: 'ab1', mask: '50%' }] });

    // 切換置頂
    expect(ctrl.setAlwaysOnTop(true)).toBe(true);
    expect(w1.setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(w1.sent.at(-1)).toEqual({ ch: 'mixer:state', payload: { busCount: 8, alwaysOnTop: true } });

    // 拖移到副螢幕（x=2100）並縮放後關閉，重開應記住座標尺寸與置頂設定
    w1.setBounds({ x: 2100, y: 80, width: 1280, height: 520 });
    w1.emit('move');
    ctrl.close();
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(ctrl.isOpen()).toBe(false);

    ctrl.open({ busCount: 12 });
    expect(windows).toHaveLength(2);
    expect(windows[1].options.x).toBe(2100);
    expect(windows[1].options.y).toBe(80);
    expect(windows[1].options.width).toBe(1280);
    expect(windows[1].options.height).toBe(520);
    expect(windows[1].options.alwaysOnTop).toBe(true);
  });
});

describe('src/mixer.js 彈出獨立視窗、指令同步與收回主視窗', () => {
  let State, normalizeAudioProject, resetProject, Mixer, Media;
  let openSpy, closeSpy, syncStateSpy, syncLevelsSpy;

  beforeAll(async () => {
    document.body.innerHTML = readFileSync('index.html', 'utf8');
    const video = document.getElementById('video');
    video.pause = vi.fn();
    video.play = vi.fn(async () => {});
    video.load = vi.fn();
    ({ State, normalizeAudioProject } = await import('../src/state.js'));
    ({ resetProject } = await import('../src/project.js'));
    ({ Media } = await import('../src/media.js'));
    Mixer = await import('../src/mixer.js');
  });

  beforeEach(() => {
    resetProject();
    openSpy = vi.fn();
    closeSpy = vi.fn();
    syncStateSpy = vi.fn();
    syncLevelsSpy = vi.fn();
    window.subtool = {
      openMixerWindow: openSpy,
      closeMixerWindow: closeSpy,
      syncMixerState: syncStateSpy,
      syncMixerLevels: syncLevelsSpy,
      configSave: vi.fn(async () => true),
      configLoad: vi.fn(async () => ({})),
    };
    State.mixerDetached = false;
    State.audioProject = normalizeAudioProject({
      mode: 'manual',
      buses: [
        { id: 'ab1', name: '音訊軌 1', visible: true, locked: false, muted: false, solo: false, volume: 1, height: 42 },
        { id: 'ab2', name: '音訊軌 2', visible: true, locked: false, muted: false, solo: false, volume: 1, height: 42 },
      ],
      groups: [
        { id: 'g-en', name: '2.0FM-英語', role: '2.0fm', layout: 'stereo', language: 'en', busIds: ['ab1', 'ab2'] },
      ],
      exportLayout: {
        streams: [
          { id: 'g-en', name: '2.0FM-英語', role: '2.0fm', layout: 'stereo', language: 'en', busIds: ['ab1', 'ab2'] },
        ],
      },
    });
    Mixer.handleDetachedMixerClosed();
    document.getElementById('mixerPanel')?.classList.remove('show');
  });

  it('彈出獨立視窗會關閉主視窗面板、推送快照、即時執行靜音／推子指令並能收回主視窗', () => {
    const panel = document.getElementById('mixerPanel');
    panel.classList.add('show');
    Mixer.renderMixer();

    expect(Mixer.detachMixerWindow()).toBe(true);
    expect(panel.classList.contains('show')).toBe(false);
    expect(Mixer.isMixerVisible()).toBe(true);
    expect(State.mixerDetached).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    const firstSnapshot = openSpy.mock.calls[0][0];
    expect(firstSnapshot.busCount).toBe(2);
    expect(firstSnapshot.monitorBar.hasGroups).toBe(true);

    // 模擬獨立視窗傳回靜音與推子提交指令
    Mixer.handleDetachedMixerCommand({ type: 'bus-mute', busId: 'ab1' });
    expect(State.audioProject.buses[0].muted).toBe(true);
    expect(syncStateSpy).toHaveBeenCalled();

    Mixer.handleDetachedMixerCommand({ type: 'bus-volume-commit', busId: 'ab2', volume: 0.5 });
    expect(State.audioProject.buses[1].volume).toBeCloseTo(0.5, 4);

    // 模擬拖出主視窗邊緣自動彈出並指定落點座標（例如副螢幕 x=2040, y=90）
    expect(Mixer.detachMixerWindow({ x: 2040, y: 90 })).toBe(true);
    expect(openSpy.mock.calls.at(-1)[0].bounds).toEqual({ x: 2040, y: 90 });

    // 模擬獨立視窗點擊「收回主視窗」
    Mixer.handleDetachedMixerCommand({ type: 'dock' });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(State.mixerDetached).toBe(false);
    expect(panel.classList.contains('show')).toBe(true);
    expect(Mixer.isMixerVisible()).toBe(true);
  });

  it('同語言包含不同素材檔案的同名群組（WAV + MOV 兩組 2.0FM-英語）時，音量表監聽鈕與群組標頭皆清楚標示精簡來源檔名', () => {
    State.clips = [{
      id: 'v1',
      name: 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
      path: 'C:/mock/film.mov',
      dur: 60, in: 0, out: 60, offset: 0, vtrack: 0, primary: true,
      audioSourceId: 'src-mov',
    }];
    const extListSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue([{
      id: 'ext-1',
      audioSourceId: 'src-wav',
      name: 'The Land of Sometimes_FTR_24fps_20FM.wav',
      enabled: true,
    }]);
    try {
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses: [
          { id: 'ab1', name: '音訊軌 1', visible: true, locked: false, muted: false, solo: false, volume: 1, height: 42 },
          { id: 'ab2', name: '音訊軌 2', visible: true, locked: false, muted: false, solo: false, volume: 1, height: 42 },
          { id: 'ab3', name: '音訊軌 3', visible: true, locked: false, muted: false, solo: false, volume: 1, height: 42 },
          { id: 'ab4', name: '音訊軌 4', visible: true, locked: false, muted: false, solo: false, volume: 1, height: 42 },
        ],
        sourceMaps: {
          'src-wav': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, busIds: ['ab1'], gain: 1, enabled: true },
              { sourceStream: 0, sourceChannel: 1, busIds: ['ab2'], gain: 1, enabled: true },
            ],
          },
          'src-mov': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, busIds: ['ab3'], gain: 1, enabled: true },
              { sourceStream: 0, sourceChannel: 1, busIds: ['ab4'], gain: 1, enabled: true },
            ],
          },
        },
        exportLayout: {
          streams: [
            { id: 'g-en-wav', name: '2.0FM-英語', role: '2.0fm', layout: 'stereo', language: 'en', busIds: ['ab1', 'ab2'] },
            { id: 'g-en-mov', name: '2.0FM-英語', role: '2.0fm', layout: 'stereo', language: 'en', busIds: ['ab3', 'ab4'] },
          ],
        },
      });
      const panel = document.getElementById('mixerPanel');
      panel.classList.add('show');
      Mixer.renderMixer();

      const pillSources = [...document.querySelectorAll('#mixerMonitorBar .mx-mon-pill-src')].map(el => el.textContent.trim());
      expect(pillSources).toHaveLength(2);
      expect(pillSources[0]).toContain('20FM.wav');
      expect(pillSources[1]).toContain('mov');

      const groupSources = [...document.querySelectorAll('#mixerStrips .mx-grp-source')].map(el => el.textContent.trim());
      expect(groupSources).toHaveLength(2);
      expect(groupSources[0]).toContain('20FM.wav');
      expect(groupSources[1]).toContain('mov');

      // 獨立視窗快照同步包含來源標記
      expect(Mixer.detachMixerWindow()).toBe(true);
      const snap = openSpy.mock.calls.at(-1)[0];
      const snapGroups = snap.layoutMode === 'lang-clusters' ? snap.langClusters[0].groups : snap.groups;
      expect(snapGroups[0].showSourceBar).toBe(true);
      expect(snapGroups[0].sourceShort).toContain('20FM.wav');
      expect(snapGroups[1].sourceShort).toContain('.mov');
      expect(snap.monitorBar.buckets[0].items[0].sourceShort).toContain('20FM.wav');
      expect(snap.monitorBar.buckets[0].items[1].sourceShort).toContain('.mov');
    } finally {
      extListSpy.mockRestore();
    }
  });
});
