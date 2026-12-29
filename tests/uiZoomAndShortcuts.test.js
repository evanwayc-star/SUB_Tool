// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  isReservedUiZoomBind,
  isReservedUiZoomEvent,
  mergeImportedKeymap,
} from '../src/keybinding-engine.js';

const require = createRequire(import.meta.url);
const {
  UI_ZOOM_STEPS,
  uiZoomActionFromInput,
  nextUiZoomFactor,
  applyWindowUiZoom,
  attachUiZoomShortcuts,
} = require('../electron/ui-zoom.js');

describe('介面縮放快捷鍵（Ctrl + + / Ctrl + - / Ctrl + 0）', () => {
  it('Electron ui-zoom 正確識別 Windows 與 macOS 的主鍵盤與數字鍵盤縮放組合鍵', () => {
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, key: '=', code: 'Equal' }, { platform: 'win32' })).toBe('in');
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, shift: true, key: '+', code: 'Equal' }, { platform: 'win32' })).toBe('in');
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, key: '+', code: 'NumpadAdd' }, { platform: 'win32' })).toBe('in');
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, key: '-', code: 'Minus' }, { platform: 'win32' })).toBe('out');
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, key: '-', code: 'NumpadSubtract' }, { platform: 'win32' })).toBe('out');
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, key: '0', code: 'Digit0' }, { platform: 'win32' })).toBe('reset');
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, key: '0', code: 'Numpad0' }, { platform: 'win32' })).toBe('reset');

    // 不含 Ctrl 或帶 Alt 或 keyUp 不觸發
    expect(uiZoomActionFromInput({ type: 'keyDown', control: false, key: '=', code: 'Equal' }, { platform: 'win32' })).toBeNull();
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, alt: true, key: '=', code: 'Equal' }, { platform: 'win32' })).toBeNull();
    expect(uiZoomActionFromInput({ type: 'keyUp', control: true, key: '=', code: 'Equal' }, { platform: 'win32' })).toBeNull();

    // macOS 使用 Command（meta），忽略純 control
    expect(uiZoomActionFromInput({ type: 'keyDown', meta: true, key: '=', code: 'Equal' }, { platform: 'darwin' })).toBe('in');
    expect(uiZoomActionFromInput({ type: 'keyDown', meta: true, key: '-', code: 'Minus' }, { platform: 'darwin' })).toBe('out');
    expect(uiZoomActionFromInput({ type: 'keyDown', meta: true, key: '0', code: 'Digit0' }, { platform: 'darwin' })).toBe('reset');
    expect(uiZoomActionFromInput({ type: 'keyDown', control: true, key: '=', code: 'Equal' }, { platform: 'darwin' })).toBeNull();
  });

  it('縮放步階於 50%–200% 間單調進退，重設回到 1.0 並同步呼叫 onAfterZoom', () => {
    expect(nextUiZoomFactor(1, 'in')).toBe(1.1);
    expect(nextUiZoomFactor(1.1, 'in')).toBe(1.25);
    expect(nextUiZoomFactor(2, 'in')).toBe(UI_ZOOM_STEPS.at(-1));
    expect(nextUiZoomFactor(1, 'out')).toBe(0.9);
    expect(nextUiZoomFactor(0.5, 'out')).toBe(UI_ZOOM_STEPS[0]);
    expect(nextUiZoomFactor(1.5, 'reset')).toBe(1);

    let zoom = 1;
    const listeners = [];
    const onAfterZoom = vi.fn();
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        getZoomFactor: () => zoom,
        setZoomFactor: vi.fn(v => { zoom = v; }),
        on: (ev, fn) => { if (ev === 'before-input-event') listeners.push(fn); },
        removeListener: vi.fn(),
      },
    };
    attachUiZoomShortcuts(fakeWin, { platform: 'win32', onAfterZoom });
    expect(listeners).toHaveLength(1);

    const ev1 = { preventDefault: vi.fn() };
    listeners[0](ev1, { type: 'keyDown', control: true, shift: true, key: '+', code: 'Equal' });
    expect(ev1.preventDefault).toHaveBeenCalledOnce();
    expect(zoom).toBe(1.1);
    expect(onAfterZoom).toHaveBeenLastCalledWith(1.1, fakeWin);

    const ev2 = { preventDefault: vi.fn() };
    listeners[0](ev2, { type: 'keyDown', control: true, key: '-', code: 'Minus' });
    expect(ev2.preventDefault).toHaveBeenCalledOnce();
    expect(zoom).toBe(1);

    const ev3 = { preventDefault: vi.fn() };
    listeners[0](ev3, { type: 'keyDown', control: true, key: '-', code: 'NumpadSubtract' });
    expect(zoom).toBe(0.9);

    expect(applyWindowUiZoom(fakeWin, 'reset', { onAfterZoom })).toBe(1);
    expect(zoom).toBe(1);
  });

  it('renderer 快捷鍵引擎保留 Ctrl/⌘ + + / - / 0，匯入舊鍵位時自動剔除', () => {
    expect(isReservedUiZoomBind({ ctrl: true, key: '+' })).toBe(true);
    expect(isReservedUiZoomBind({ ctrl: true, key: '=' })).toBe(true);
    expect(isReservedUiZoomBind({ ctrl: true, key: '-' })).toBe(true);
    expect(isReservedUiZoomBind({ ctrl: true, code: 'NumpadAdd' })).toBe(true);
    expect(isReservedUiZoomBind({ ctrl: true, code: 'NumpadSubtract' })).toBe(true);
    expect(isReservedUiZoomBind({ ctrl: true, key: '0' })).toBe(true);
    expect(isReservedUiZoomBind({ key: '=' })).toBe(false);
    expect(isReservedUiZoomBind({ key: '-' })).toBe(false);

    expect(isReservedUiZoomEvent({ ctrlKey: true, key: '+', code: 'Equal', shiftKey: true })).toBe(true);
    expect(isReservedUiZoomEvent({ ctrlKey: true, key: '-', code: 'Minus' })).toBe(true);
    expect(isReservedUiZoomEvent({ ctrlKey: false, key: '-', code: 'Minus' })).toBe(false);

    const { keymap } = mergeImportedKeymap(
      { zoom_in: [{ key: '=' }], zoom_out: [{ key: '-' }] },
      {
        zoom_in: [{ ctrl: true, key: '=' }, { ctrl: true, code: 'NumpadAdd' }, { key: '=' }],
        zoom_out: [{ ctrl: true, key: '-' }, { key: '-' }],
      },
    );
    expect(keymap.zoom_in).toEqual([{ key: '=' }]);
    expect(keymap.zoom_out).toEqual([{ key: '-' }]);
  });
});

describe('Tab 依序切換目前時間軸字幕列表軌道', () => {
  let State, UI, Menus, on;
  const selectTrackSpy = vi.fn();

  const pressKey = (target, key, options = {}) => {
    const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
    target.dispatchEvent(ev);
    return ev;
  };

  beforeAll(async () => {
    document.body.innerHTML = new DOMParser().parseFromString(
      fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8'),
      'text/html',
    ).body.innerHTML;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    HTMLCanvasElement.prototype.getContext = () => new Proxy(
      { measureText: () => ({ width: 1 }), createLinearGradient: () => ({ addColorStop() {} }) },
      { get: (t, k) => t[k] || (() => {}), set: (t, k, v) => (t[k] = v, true) },
    );
    ({ State } = await import('../src/state.js'));
    UI = await import('../src/ui.js');
    Menus = await import('../src/menus.js');
    ({ on } = await import('../src/events.js'));
    await import('../src/keyboard.js');
    on('subtitle:selectTrack', selectTrackSpy);
  });

  beforeEach(() => {
    UI.closeModal();
    Menus.hideCtx();
    selectTrackSpy.mockClear();
    State.keymap = structuredClone(State.defaultKeymap);
    State.tracks = [
      { name: 'CH_英語-01', visible: true, locked: false },
      { name: 'CH_英語-02', visible: true, locked: false },
      { name: 'CH_國語-01', visible: true, locked: false },
    ];
    State.trackCount = 3;
    State.listTrack = 0;
    State.timelineLangTab = '';
    const sel = document.getElementById('listTrackSel');
    sel.disabled = false;
    sel.innerHTML = State.tracks.map((t, i) => `<option value="${i}">${t.name}</option>`).join('');
    sel.value = '0';
    document.activeElement?.blur();
  });

  afterAll(() => {
    Menus.hideCtx();
    UI.closeModal();
  });

  it('在工作區按 Tab 依序往下切換字幕軌並循環，Shift+Tab 反向切換', () => {
    const sel = document.getElementById('listTrackSel');

    expect(pressKey(document.body, 'Tab').defaultPrevented).toBe(true);
    expect(State.listTrack).toBe(1);
    expect(sel.value).toBe('1');
    expect(selectTrackSpy).toHaveBeenLastCalledWith({ trackIndex: 1 });

    pressKey(document.body, 'Tab');
    expect(State.listTrack).toBe(2);
    expect(sel.value).toBe('2');

    pressKey(document.body, 'Tab');
    expect(State.listTrack).toBe(0);
    expect(sel.value).toBe('0');

    pressKey(document.body, 'Tab', { shiftKey: true });
    expect(State.listTrack).toBe(2);
    expect(sel.value).toBe('2');
  });

  it('只會切換目前時間軸字幕列表下拉選單內的可見字幕軌，且在文字輸入框或對話框內不誤切', () => {
    const sel = document.getElementById('listTrackSel');
    // 模擬目前時間軸只顯示英語分頁的兩條軌（索引 0 與 1）
    sel.innerHTML = '<option value="0">CH_英語-01</option><option value="1">CH_英語-02</option>';
    sel.value = '0';
    State.listTrack = 0;

    pressKey(document.body, 'Tab');
    expect(State.listTrack).toBe(1);
    pressKey(document.body, 'Tab');
    expect(State.listTrack).toBe(0);

    // 文字輸入框聚焦時 Tab 不切換軌道
    const searchInput = document.getElementById('searchInput');
    searchInput.focus();
    pressKey(searchInput, 'Tab');
    expect(State.listTrack).toBe(0);
    searchInput.blur();

    // 對話框開啟時 Tab 不切換軌道
    UI.openModal('測試', '<p>內容</p>');
    pressKey(document.body, 'Tab');
    expect(State.listTrack).toBe(0);
    UI.closeModal();
  });

  it('設定視窗內顯示 Tab／Shift+Tab 切換字幕軌道項目，且使用者改綁其他按鍵後立即依新按鍵切換', async () => {
    const { showSettingsModal } = await import('../src/settings.js');
    showSettingsModal();
    const nextRow = document.getElementById('settings-row-next_subtitle_track');
    const prevRow = document.getElementById('settings-row-prev_subtitle_track');
    expect(nextRow?.textContent).toContain('依序切換至下一條字幕軌道');
    expect(prevRow?.textContent).toContain('依序切換至上一條字幕軌道');

    const nextInput = document.getElementById('settings-input-next_subtitle_track-0');
    const prevInput = document.getElementById('settings-input-prev_subtitle_track-0');
    expect(nextInput?.value).toBe('Tab');
    expect(prevInput?.value).toBe('Shift + Tab');

    // 使用者在設定視窗將「下一條字幕軌道」改綁為 F6 並儲存
    nextInput.focus();
    nextInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6', code: 'F6', bubbles: true, cancelable: true }));
    expect(nextInput.value).toBe('F6');
    await document.getElementById('settingsSaveBtn').onclick();

    // 改綁後按 Tab 不再切換字幕軌，按 F6 才會依序切換字幕軌
    expect(State.listTrack).toBe(0);
    pressKey(document.body, 'Tab');
    expect(State.listTrack).toBe(0);

    pressKey(document.body, 'F6', { code: 'F6' });
    expect(State.listTrack).toBe(1);
  });

  it('Ctrl + = / Ctrl + - 不會被工作區鍵盤攔截掉', () => {
    State.keymap.zoom_in = [{ key: '=' }];
    State.keymap.zoom_out = [{ key: '-' }];
    expect(pressKey(document.body, '=', { ctrlKey: true, code: 'Equal' }).defaultPrevented).toBe(false);
    expect(pressKey(document.body, '+', { ctrlKey: true, shiftKey: true, code: 'Equal' }).defaultPrevented).toBe(false);
    expect(pressKey(document.body, '-', { ctrlKey: true, code: 'Minus' }).defaultPrevented).toBe(false);
  });
});
