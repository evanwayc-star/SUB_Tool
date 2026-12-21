// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/timeline-renderer.js', () => ({
  updatePlayhead: vi.fn(),
  drawTimeline: vi.fn(),
  zoomFit: vi.fn(),
  zoomFitVideo: vi.fn(),
  setZoom: vi.fn(),
  alignTimelineToPlayhead: vi.fn(),
}));
vi.mock('../src/notes.js', () => ({
  addNote: vi.fn(),
  updateNoteActive: vi.fn(),
}));
vi.mock('../src/ui.js', () => ({
  renderCurrentTimecode: vi.fn(),
  setStatus: vi.fn(),
  showOsd: vi.fn(),
  showToast: vi.fn(),
  openModal: vi.fn(),
  closeModal: vi.fn(),
}));
vi.mock('../src/subtitles.js', () => ({
  selectCueSingle: vi.fn(),
  commitCueTimeEdit: vi.fn(),
  deleteSelected: vi.fn(),
  cancelSwapMode: vi.fn(),
  refreshSelectionUI: vi.fn(),
  filteredSubtitleCues: vi.fn(() => []),
}));
vi.mock('../src/history.js', () => ({
  History: { undo: vi.fn(), redo: vi.fn() },
  recordHistory: vi.fn(),
}));

import {
  bindFromEvent,
  bindFromWheelEvent,
  bindFromMouseEvent,
  bindFromMidiId,
  findConflict,
  formatBind,
  matchWheelAction,
  matchMouseAction,
  matchMidiAction,
  mergeImportedKeymap,
  normalizeKeyBinding,
  sameBind,
} from '../src/keybinding-engine.js';
import {
  createWheelDetentAccumulator,
  createMidiDecoder,
  createRotaryMidiRuntime,
  RotaryMidi,
} from '../src/rotary-input.js';
import { State } from '../src/state.js';
import { Media } from '../src/media.js';
import { showSettingsModal } from '../src/settings.js';
import '../src/keyboard.js';
import {
  BETACAM_SHUTTLE_STEPS,
  createReverseShuttleSession,
  jklClear,
  nextShuttleSpeed,
  shuttleStep,
  getJklSpeed,
  setJklSpeed,
  getJogShuttleMode,
  setJogShuttleMode,
  toggleJogShuttleMode,
  jogShuttleTurn,
} from '../src/transport-controller.js';
import { getExactFps, snapTimeToFrame } from '../src/time.js';
import { showOsd } from '../src/ui.js';

describe('通用旋鈕綁定引擎（滾輪／水平滾輪／中側鍵／MIDI／多媒體鍵）', () => {
  it('錄製與顯示垂直、水平滾輪及修飾鍵組合', () => {
    const wLeft = bindFromWheelEvent({ deltaX: -120, deltaY: 0 });
    const wRight = bindFromWheelEvent({ deltaX: 120, deltaY: 0 });
    const wAltUp = bindFromWheelEvent({ deltaX: 0, deltaY: -100, altKey: true });

    expect(wLeft).toEqual({ wheel: 'left' });
    expect(wRight).toEqual({ wheel: 'right' });
    expect(wAltUp).toEqual({ wheel: 'up', alt: true });
    expect(bindFromWheelEvent({ deltaX: 0, deltaY: 0 })).toBe(null);

    expect(formatBind(wLeft)).toBe('滾輪 ←');
    expect(formatBind(wRight)).toBe('滾輪 →');
    expect(formatBind(wAltUp)).toBe('Alt + 滾輪 ↑');
  });

  it('錄製滑鼠中鍵與側鍵但忽略左右鍵', () => {
    expect(bindFromMouseEvent({ button: 0 })).toBe(null);
    expect(bindFromMouseEvent({ button: 2 })).toBe(null);
    expect(bindFromMouseEvent({ button: 1 })).toEqual({ mouse: 'middle' });
    expect(bindFromMouseEvent({ button: 3, ctrlKey: true })).toEqual({ mouse: 'back', ctrl: true });
    expect(bindFromMouseEvent({ button: 4 })).toEqual({ mouse: 'forward' });

    expect(formatBind({ mouse: 'middle' })).toBe('滑鼠中鍵');
    expect(formatBind({ mouse: 'back', ctrl: true })).toBe('Ctrl + 滑鼠側鍵 1');
    expect(formatBind({ mouse: 'forward' })).toBe('滑鼠側鍵 2');
  });

  it('支援 MIDI CC 旋轉、MIDI Note 按鍵與多媒體旋鈕鍵顯示', () => {
    expect(bindFromMidiId('cc:1:16:inc')).toEqual({ midi: 'cc:1:16:inc' });
    expect(bindFromMidiId('cc:16:127:dec')).toEqual({ midi: 'cc:16:127:dec' });
    expect(bindFromMidiId('note:1:36')).toEqual({ midi: 'note:1:36' });
    expect(bindFromMidiId('cc:0:16:inc')).toBe(null);
    expect(bindFromMidiId('cc:1:128:inc')).toBe(null);
    expect(bindFromMidiId('bogus')).toBe(null);

    expect(formatBind({ midi: 'cc:1:16:inc' })).toBe('MIDI Ch1 CC16 ↻');
    expect(formatBind({ midi: 'cc:1:16:dec' })).toBe('MIDI Ch1 CC16 ↺');
    expect(formatBind({ midi: 'note:1:36' })).toBe('MIDI Ch1 Note 36');
    expect(formatBind(bindFromEvent({ key: 'AudioVolumeUp', code: 'VolumeUp' }))).toBe('音量 +');
    expect(formatBind(bindFromEvent({ key: 'AudioVolumeDown', code: 'VolumeDown' }))).toBe('音量 -');
  });

  it('比對、衝突檢查與匯入匯出完整保留旋鈕綁定並拒絕非法資料', () => {
    const km = {
      nudge_right_1f: [{ wheel: 'left' }, { midi: 'cc:1:16:dec' }],
      nudge_left_1f: [{ wheel: 'right' }, { midi: 'cc:1:16:inc' }],
      toggle_jog_shuttle: [{ mouse: 'middle' }, { midi: 'note:1:36' }],
    };

    expect(sameBind({ wheel: 'left' }, { wheel: 'right' })).toBe(false);
    expect(sameBind({ wheel: 'left' }, { wheel: 'left' })).toBe(true);
    expect(findConflict(km, { wheel: 'left' })).toEqual({ action: 'nudge_right_1f', index: 0 });
    expect(findConflict(km, { midi: 'note:1:36' })).toEqual({ action: 'toggle_jog_shuttle', index: 1 });

    expect(matchWheelAction(km, { deltaX: -120, deltaY: 0 })).toBe('nudge_right_1f');
    expect(matchWheelAction(km, { deltaX: 120, deltaY: 0 })).toBe('nudge_left_1f');
    expect(matchMouseAction(km, { button: 1 })).toBe('toggle_jog_shuttle');
    expect(matchMidiAction(km, 'cc:1:16:dec')).toBe('nudge_right_1f');

    expect(normalizeKeyBinding({ wheel: 'diagonal' })).toBe(null);
    expect(normalizeKeyBinding({ mouse: 'left' })).toBe(null);
    expect(normalizeKeyBinding({ midi: 'cc:99:1:inc' })).toBe(null);

    const defaults = {
      nudge_right_1f: [{ key: 'arrowright' }],
      nudge_left_1f: [{ key: 'arrowleft' }],
      toggle_jog_shuttle: [],
    };
    const { keymap, applied } = mergeImportedKeymap(defaults, { keymap: km });
    expect(applied).toBe(3);
    expect(keymap).toEqual(km);
  });
});

describe('通用旋鈕防抖與 MIDI 解碼器', () => {
  it('有段旋鈕單次立即觸發 1 格；無段微幅旋鈕累積達門檻觸發，反向或停頓即重置', () => {
    let clock = 1000;
    const acc = createWheelDetentAccumulator({ threshold: 40, resetMs: 180, now: () => clock });

    // 傳統有段旋鈕：120px 一次只觸發 1 格
    expect(acc.consume({ deltaX: -120, deltaY: 0, deltaMode: 0 })).toEqual({ bind: { wheel: 'left' }, steps: 1 });
    expect(acc.consume({ deltaX: 0, deltaY: 3, deltaMode: 1 })).toEqual({ bind: { wheel: 'down' }, steps: 1 });

    // 無段微幅累積：15 + 15 + 15 = 45 -> 觸發 1 格，剩 5
    expect(acc.consume({ deltaX: -15, deltaY: 0, deltaMode: 0 })).toBe(null);
    clock += 20;
    expect(acc.consume({ deltaX: -15, deltaY: 0, deltaMode: 0 })).toBe(null);
    clock += 20;
    expect(acc.consume({ deltaX: -15, deltaY: 0, deltaMode: 0 })).toEqual({ bind: { wheel: 'left' }, steps: 1 });

    // 停頓超過 180ms 重置殘值
    clock += 250;
    expect(acc.consume({ deltaX: -35, deltaY: 0, deltaMode: 0 })).toBe(null);
    // 反向也重置殘值
    clock += 20;
    expect(acc.consume({ deltaX: 20, deltaY: 0, deltaMode: 0 })).toBe(null);
    clock += 20;
    expect(acc.consume({ deltaX: 20, deltaY: 0, deltaMode: 0 })).toEqual({ bind: { wheel: 'right' }, steps: 1 });
  });

  it('MIDI 解碼器自動相容絕對 CC、相對二補數、相對偏移與 Note On', () => {
    const dec = createMidiDecoder();

    // 1) 絕對旋鈕 CC 10：50(基準) -> 51 -> 52 -> 51 -> 50
    expect(dec.decode([0xB0, 10, 50], 'abs')).toBe(null);
    expect(dec.decode([0xB0, 10, 51], 'abs')?.midi).toBe('cc:1:10:inc');
    expect(dec.decode([0xB0, 10, 52], 'abs')?.midi).toBe('cc:1:10:inc');
    expect(dec.decode([0xB0, 10, 51], 'abs')?.midi).toBe('cc:1:10:dec');
    expect(dec.decode([0xB0, 10, 50], 'abs')?.midi).toBe('cc:1:10:dec');

    // 2) 相對二補數編碼器 CC 16：1 -> 1 -> 2 -> 1 -> 127 -> 126
    expect(dec.decode([0xB0, 16, 1], 'r2s')?.midi).toBe('cc:1:16:inc');
    expect(dec.decode([0xB0, 16, 1], 'r2s')?.midi).toBe('cc:1:16:inc');
    expect(dec.decode([0xB0, 16, 2], 'r2s')?.midi).toBe('cc:1:16:inc');
    expect(dec.decode([0xB0, 16, 1], 'r2s')?.midi).toBe('cc:1:16:inc');
    expect(dec.decode([0xB0, 16, 127], 'r2s')?.midi).toBe('cc:1:16:dec');
    expect(dec.decode([0xB0, 16, 126], 'r2s')?.midi).toBe('cc:1:16:dec');

    // 3) 相對偏移編碼器 CC 17：65 -> 65 -> 66 -> 63 -> 62
    expect(dec.decode([0xB0, 17, 65], 'rbin')).toBe(null);
    expect(dec.decode([0xB0, 17, 65], 'rbin')?.midi).toBe('cc:1:17:inc');
    expect(dec.decode([0xB0, 17, 66], 'rbin')?.midi).toBe('cc:1:17:inc');
    expect(dec.decode([0xB0, 17, 63], 'rbin')?.midi).toBe('cc:1:17:dec');
    expect(dec.decode([0xB0, 17, 62], 'rbin')?.midi).toBe('cc:1:17:dec');

    // 4) Note On 旋鈕按下與 Note Off 忽略
    expect(dec.decode([0x90, 36, 127], 'btn')?.midi).toBe('note:1:36');
    expect(dec.decode([0x90, 36, 0], 'btn')).toBe(null);
  });

  it('MIDI runtime 支援熱插拔與錄製攔截不誤觸工作區動作', async () => {
    const fakeInput = { id: 'p1', name: 'X-Touch Mini', state: 'connected', onmidimessage: null };
    const fakeAccess = { inputs: new Map([['p1', fakeInput]]), onstatechange: null };
    const runtime = createRotaryMidiRuntime({
      getNavigator: () => ({ requestMIDIAccess: vi.fn().mockResolvedValue(fakeAccess) }),
    });
    const received = [];
    const recorded = [];
    runtime.onMidi(d => received.push(d.midi));

    await runtime.init();
    expect(runtime.getDevices()).toEqual(['X-Touch Mini']);

    fakeInput.onmidimessage({ data: [0x90, 36, 127] });
    expect(received).toEqual(['note:1:36']);

    runtime.setRecorder(d => recorded.push(d.midi));
    fakeInput.onmidimessage({ data: [0xB0, 16, 1] });
    expect(recorded).toEqual(['cc:1:16:inc']);
    expect(received).toEqual(['note:1:36']);

    runtime.setRecorder(null);
    fakeInput.onmidimessage({ data: [0xB0, 16, 127] });
    expect(received).toEqual(['note:1:36', 'cc:1:16:dec']);
  });
});

describe('Betacam 變速穿梭與旋鈕逐格模式', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    document.body.innerHTML = '<div id="speedIndicator">1x</div><div id="tcCur"></div><input id="seekBar" type="range" />';
    State.fps = 24;
    State.dropFrame = false;
    State.monitorPlaybackRate = 1;
    State.notes = [];
    Media.playing = false;
    vi.spyOn(Media, 'setRate').mockImplementation(() => {});
    vi.spyOn(Media, 'pause').mockImplementation(() => { Media.playing = false; });
    vi.spyOn(Media, 'setReverseShuttleMuted').mockImplementation(() => {});
    setJogShuttleMode('jog');
    setJklSpeed(0);
  });

  afterEach(() => {
    jklClear();
    setJklSpeed(0);
    setJogShuttleMode('jog');
    Media.playing = false;
  });

  it('Betacam 穿梭階梯對稱支援 -5x ～ +5x 且經過 0 定格', () => {
    expect(BETACAM_SHUTTLE_STEPS).toEqual([-5, -3, -2, -1.5, -1, -0.5, -0.25, 0, 0.25, 0.5, 1, 1.5, 2, 3, 5]);
    expect(nextShuttleSpeed(0, 1)).toBe(0.25);
    expect(nextShuttleSpeed(0.25, 1)).toBe(0.5);
    expect(nextShuttleSpeed(0.25, -1)).toBe(0);
    expect(nextShuttleSpeed(0, -1)).toBe(-0.25);
    expect(nextShuttleSpeed(-0.25, 1)).toBe(0);
    expect(nextShuttleSpeed(5, 1)).toBe(5);
    expect(nextShuttleSpeed(-5, -1)).toBe(-5);
  });

  it('shuttleStep 從一般 1x 正播往倒帶方向可平滑減速至 0.5x → 0.25x → 0 定格 → -0.25x 倒播', () => {
    vi.spyOn(Media, 'setRate').mockImplementation(() => {});
    vi.spyOn(Media, 'play').mockImplementation(() => { Media.playing = true; });
    vi.spyOn(Media, 'pause').mockImplementation(() => { Media.playing = false; });
    vi.spyOn(Media, 'supportsNativeReverse').mockReturnValue(false);
    vi.spyOn(Media, 'requestPresentation').mockResolvedValue({ status: 'presented', presentedTime: 5 });
    vi.spyOn(Media, 'cancelPresentation').mockImplementation(() => {});
    vi.spyOn(Media, 'displayTime').mockReturnValue(5);

    Media.playing = true;
    setJklSpeed(0);

    expect(shuttleStep(-1)).toBe(0.5);
    expect(Media.setRate).toHaveBeenLastCalledWith(0.5);

    expect(shuttleStep(-1)).toBe(0.25);
    expect(Media.setRate).toHaveBeenLastCalledWith(0.25);

    expect(shuttleStep(-1)).toBe(0);
    expect(Media.pause).toHaveBeenCalled();

    expect(shuttleStep(-1)).toBe(-0.25);
    expect(getJklSpeed()).toBe(-0.25);

    // 往正播一檔回到 0 定格
    expect(shuttleStep(1)).toBe(0);
    expect(getJklSpeed()).toBe(0);
  });

  it('JOG / SHTL 切換：JOG 模式精準逐格並節流高速 scrub，SHTL 模式以 Betacam 階梯變速，切回 JOG 自動定格', () => {
    let time = 10;
    const exactFps = getExactFps(24);
    vi.spyOn(Media, 'displayTime').mockImplementation(() => time);
    vi.spyOn(Media, 'seek').mockImplementation(t => { time = t; });
    const scrubSpy = vi.spyOn(Media, 'scrubAudio').mockImplementation(() => {});
    vi.spyOn(Media, 'setRate').mockImplementation(() => {});
    vi.spyOn(Media, 'play').mockImplementation(() => { Media.playing = true; });
    vi.spyOn(Media, 'pause').mockImplementation(() => { Media.playing = false; });

    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    expect(getJogShuttleMode()).toBe('jog');
    // 高速連轉 3 格（間隔 20ms）：每一格精準累加，scrub 音訊節流不堆疊
    jogShuttleTurn(1);
    nowMs += 20;
    jogShuttleTurn(1);
    nowMs += 20;
    jogShuttleTurn(1);
    expect(time).toBeCloseTo(snapTimeToFrame((Math.round(10 * exactFps) + 3) / exactFps, 24, false), 8);
    expect(scrubSpy).toHaveBeenCalledTimes(1);

    // 慢轉（間隔 >= 85ms）再次提供 scrub 聲音反饋
    nowMs += 100;
    jogShuttleTurn(-1);
    expect(time).toBeCloseTo(snapTimeToFrame((Math.round(10 * exactFps) + 2) / exactFps, 24, false), 8);
    expect(scrubSpy).toHaveBeenCalledTimes(2);

    // 切換到 SHTL 模式
    expect(toggleJogShuttleMode()).toBe('shuttle');
    expect(showOsd).toHaveBeenLastCalledWith('SHTL 變速');
    expect(document.getElementById('speedIndicator').textContent).toBe('SHTL 0x');

    jogShuttleTurn(1);
    expect(getJklSpeed()).toBe(0.25);
    expect(document.getElementById('speedIndicator').textContent).toBe('SHTL 0.25x');

    // 切回 JOG 模式自動定格
    expect(toggleJogShuttleMode()).toBe('jog');
    expect(getJklSpeed()).toBe(0);
    expect(document.getElementById('speedIndicator').textContent).toBe('1x');
  });

  it('慢速 Betacam 倒播（-0.25x @ 24fps）放寬原生停滯門檻，不誤判切回 fallback', async () => {
    let nowMs = 0;
    let presented = 10;
    const timers = [];
    const media = {
      displayTime: () => presented,
      pause: vi.fn(),
      play: vi.fn(),
      setRate: vi.fn(),
      supportsNativeReverse: () => true,
      setPlaybackDirection: vi.fn().mockResolvedValue(true),
      setReverseShuttleMuted: vi.fn(),
    };
    const presentation = {
      request: vi.fn(),
      cancel: vi.fn(),
      presentedTime: () => presented,
    };
    const session = createReverseShuttleSession({
      media,
      presentation,
      getExactFps: () => 24,
      now: () => nowMs,
      setIntervalFn: cb => { const h = { cb, active: true }; timers.push(h); return h; },
      clearIntervalFn: h => { if (h) h.active = false; },
    });

    await session.start(-0.25);
    const health = timers[0];
    // 200ms 時送出第一格進度（0.25x @ 24fps 每格 ~167ms）
    presented = 9.95;
    nowMs = 200;
    health.cb();
    // 間隔 420ms（大於預設 400ms，但小於 3 格所需 500ms）仍應維持 native，不切 fallback
    nowMs = 620;
    health.cb();
    expect(timers).toHaveLength(1);
    expect(media.setPlaybackDirection).toHaveBeenCalledTimes(1);
    session.stop();
  });
});

describe('快捷鍵設定錄製旋鈕與工作區自訂方向整合', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    document.body.innerHTML = `
      <div id="videoWrap"></div>
      <div id="sublist"><div class="sub-row">row</div></div>
      <div id="speedIndicator">1x</div>
    `;
    State.fps = 25;
    State.dropFrame = false;
    State.monitorPlaybackRate = 1;
    State.keymap = structuredClone(State.defaultKeymap);
    vi.spyOn(Media, 'setRate').mockImplementation(() => {});
    vi.spyOn(Media, 'pause').mockImplementation(() => { Media.playing = false; });
    setJogShuttleMode('jog');
    setJklSpeed(0);
    Media.playing = false;
  });

  afterEach(() => {
    document.getElementById('settingsCancelBtn')?.click();
    RotaryMidi.setRecorder(null);
    setJklSpeed(0);
    setJogShuttleMode('jog');
  });

  it('在快捷鍵設定錄製水平滾輪（左轉前進 1 格、右轉倒退 1 格）與滑鼠中鍵，未聚焦欄位時滾輪不誤錄', async () => {
    showSettingsModal();
    const modal = document.getElementById('settingsModal');
    const fwdInput = document.getElementById('settings-input-nudge_right_1f-1');
    const backInput = document.getElementById('settings-input-nudge_left_1f-1');
    const toggleInput = document.getElementById('settings-input-toggle_jog_shuttle-0');

    // 未聚焦欄位時轉滾輪，不得改寫任何欄位
    const tableScroll = modal.querySelector('.settings-table-container');
    const idleWheel = new WheelEvent('wheel', { deltaX: -120, deltaY: 0, bubbles: true, cancelable: true });
    tableScroll.dispatchEvent(idleWheel);
    expect(idleWheel.defaultPrevented).toBe(false);
    expect(fwdInput.value).toBe('');

    // 聚焦「播放點往右平移1格」→ 旋鈕往左轉（deltaX < 0）
    fwdInput.focus();
    const leftWheel = new WheelEvent('wheel', { deltaX: -120, deltaY: 0, bubbles: true, cancelable: true });
    modal.dispatchEvent(leftWheel);
    expect(leftWheel.defaultPrevented).toBe(true);
    expect(fwdInput.value).toBe('滾輪 ←');

    // 聚焦「播放點往左平移1格」→ 旋鈕往右轉（deltaX > 0）
    backInput.focus();
    const rightWheel = new WheelEvent('wheel', { deltaX: 120, deltaY: 0, bubbles: true, cancelable: true });
    modal.dispatchEvent(rightWheel);
    expect(backInput.value).toBe('滾輪 →');

    // 聚焦「切換旋鈕模式」→ 滑鼠中鍵按下
    toggleInput.focus();
    const midDown = new MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true });
    modal.dispatchEvent(midDown);
    expect(midDown.defaultPrevented).toBe(true);
    expect(toggleInput.value).toBe('滑鼠中鍵');

    await document.getElementById('settingsSaveBtn').onclick();
    expect(document.getElementById('settingsModal')).toBeNull();
    expect(State.keymap.nudge_right_1f).toContainEqual({ wheel: 'left' });
    expect(State.keymap.nudge_left_1f).toContainEqual({ wheel: 'right' });
    expect(State.keymap.toggle_jog_shuttle).toEqual([{ mouse: 'middle' }]);

    // 儲存後於工作區驗證：往左轉 = 前進 1 格，往右轉 = 倒退 1 格
    let currentTime = 1.0; // 第 25 格 (@25fps)
    vi.spyOn(Media, 'displayTime').mockImplementation(() => currentTime);
    vi.spyOn(Media, 'seek').mockImplementation(t => { currentTime = t; });
    vi.spyOn(Media, 'scrubAudio').mockImplementation(() => {});

    const videoWrap = document.getElementById('videoWrap');
    const turnLeft = new WheelEvent('wheel', { deltaX: -120, deltaY: 0, bubbles: true, cancelable: true });
    videoWrap.dispatchEvent(turnLeft);
    expect(turnLeft.defaultPrevented).toBe(true);
    expect(currentTime).toBeCloseTo(1.04, 8);

    const turnRight = new WheelEvent('wheel', { deltaX: 120, deltaY: 0, bubbles: true, cancelable: true });
    videoWrap.dispatchEvent(turnRight);
    expect(turnRight.defaultPrevented).toBe(true);
    expect(currentTime).toBeCloseTo(1.0, 8);

    // 滑鼠中鍵切換 Betacam SHTL 模式
    const pressMid = new MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true });
    videoWrap.dispatchEvent(pressMid);
    expect(pressMid.defaultPrevented).toBe(true);
    expect(getJogShuttleMode()).toBe('shuttle');
  });

  it('綁定無修飾鍵的垂直滾輪時：在影片區依自訂方向逐格，在字幕列表保留清單捲動', () => {
    State.keymap.nudge_right_1f = [{ wheel: 'up' }];
    let currentTime = 2.0;
    vi.spyOn(Media, 'displayTime').mockImplementation(() => currentTime);
    vi.spyOn(Media, 'seek').mockImplementation(t => { currentTime = t; });
    vi.spyOn(Media, 'scrubAudio').mockImplementation(() => {});

    // 在字幕列表內不攔截純垂直滾輪
    const subRow = document.querySelector('#sublist .sub-row');
    const listWheel = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
    subRow.dispatchEvent(listWheel);
    expect(listWheel.defaultPrevented).toBe(false);
    expect(currentTime).toBe(2.0);

    // 在影片區攔截並依使用者自訂方向前進 1 格
    const videoWrap = document.getElementById('videoWrap');
    const videoWheel = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
    videoWrap.dispatchEvent(videoWheel);
    expect(videoWheel.defaultPrevented).toBe(true);
    expect(currentTime).toBeCloseTo(2.04, 8);
  });
});
