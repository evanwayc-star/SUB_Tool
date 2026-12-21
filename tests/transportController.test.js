// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/timeline-renderer.js', () => ({
  updatePlayhead: vi.fn(),
  drawTimeline: vi.fn(),
}));
vi.mock('../src/notes.js', () => ({
  updateNoteActive: vi.fn(),
}));
vi.mock('../src/ui.js', () => ({
  renderCurrentTimecode: vi.fn(),
  setStatus: vi.fn(),
  showOsd: vi.fn(),
  showToast: vi.fn(),
}));
vi.mock('../src/subtitles.js', () => ({ selectCueSingle: vi.fn(), commitCueTimeEdit: vi.fn() }));
vi.mock('../src/history.js', () => ({
  recordHistory: vi.fn(),
}));
vi.mock('../src/project.js', async importOriginal => ({
  ...await importOriginal(),
  ensureProjectSaved: vi.fn(async () => {}),
}));

import { State, setSelection } from '../src/state.js';
import { getExactFps, snapTimeToFrame, secToEncore } from '../src/time.js';
import { stepFrame, getJklSpeed, setJklSpeed, setExportIn, setExportOut, clearExport, getCueInMinusFrames, setIn, setOut, jumpToAdjacentCue, jumpToCueInMinusFrames, jumpToNote } from '../src/transport-controller.js';
import { setStatus, showToast } from '../src/ui.js';
import { Media } from '../src/media.js';
import { ensureProjectSaved } from '../src/project.js';
import { recordHistory } from '../src/history.js';
import { selectCueSingle } from '../src/subtitles.js';

describe('下一句導航不意外回繞', () => {
  afterEach(() => { Media.playing = false; });
  beforeEach(() => {
    vi.restoreAllMocks(); vi.clearAllMocks();
    State.fps = 25; State.dropFrame = false;
    State.listTrack = 0; State.activeSubTrack = 0;
    State.tracks = [{ name: '字幕', locked: false }];
    State.cues = [
      { id: 'first', start: 1, end: 2, track: 0 },
      { id: 'last', start: 5, end: 6, track: 0 },
    ];
    setSelection({ kind: 'sub', ids: [] });
    Media.playing = false;
    vi.spyOn(Media, 'seek').mockImplementation(() => {});
  });

  const next = withPreroll => withPreroll ? jumpToCueInMinusFrames(1, 5) : jumpToAdjacentCue(1);

  it.each([false, true])('無選取且位於末句起點或之後，下一句不跳回首句（提前五格=%s）', withPreroll => {
    const time = vi.spyOn(Media, 'displayTime');
    for (const position of [5, 8]) {
      time.mockReturnValue(position);
      next(withPreroll);
    }
    expect(Media.seek).not.toHaveBeenCalled();
    expect(selectCueSingle).not.toHaveBeenCalled();
  });

  it.each([false, true])('無選取仍可前進到後方字幕（提前五格=%s）', withPreroll => {
    vi.spyOn(Media, 'displayTime').mockReturnValue(2);
    next(withPreroll);
    expect(Media.seek).toHaveBeenCalledWith(withPreroll ? 4.8 : 5);
    expect(selectCueSingle).toHaveBeenCalledWith('last', false);
  });

  it.each([false, true])('已選末句維持原有停在末句的規則（提前五格=%s）', withPreroll => {
    setSelection({ kind: 'sub', ids: ['last'] });
    vi.spyOn(Media, 'displayTime').mockReturnValue(5);
    next(withPreroll);
    expect(Media.seek).toHaveBeenCalledWith(withPreroll ? 4.8 : 5);
    expect(selectCueSingle).toHaveBeenCalledWith('last', false);
  });

  it('播放中前進至末句取消選取後，再按下一句仍停在末句', () => {
    Media.playing = true;
    let time = 2;
    vi.spyOn(Media, 'displayTime').mockImplementation(() => time);
    Media.seek.mockImplementation(target => { time = target; });
    jumpToAdjacentCue(1);
    expect(State.selectedId).toBeNull();
    jumpToAdjacentCue(1);
    expect(Media.seek).toHaveBeenCalledTimes(1);
    expect(time).toBe(5);
    Media.playing = false;
  });
});

describe('I/O 打點等待儲存提示的工作歸屬', () => {
  beforeEach(() => {
    vi.restoreAllMocks(); vi.clearAllMocks();
    document.body.innerHTML = '';
    State.fps = 25; State.dropFrame = false; State.subMode = false;
    State.listTrack = 0;
    State.tracks = [{ name: 'Original', locked: false }];
    State.cues = [{ id: 'original', start: 1, end: 3, track: 0, text: '' }, { id: 'other', start: 20, end: 30, track: 0, text: '' }];
    setSelection({ kind: 'sub', ids: ['original'], primary: 'original' });
  });

  it.each(['setIn', 'setOut'])('%s 保留按鍵瞬間時間，容許同專案背景新增字幕', async action => {
    let release;
    ensureProjectSaved.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    let time = 2;
    vi.spyOn(Media, 'displayTime').mockImplementation(() => time);
    const result = action === 'setIn' ? setIn() : setOut();
    time = 10;
    State.cues.push({ id: 'background', start: 4, end: 5, text: '', track: 0 });
    release(); await result;
    expect(State.cues[0][action === 'setIn' ? 'start' : 'end']).toBe(2);
    expect(recordHistory).toHaveBeenCalledTimes(1);
    expect(State.cues[2].id).toBe('background');
  });

  it.each(['selection', 'workspace', 'fps', 'lock'])('延遲打點的 %s 已變更時不得修改目前字幕', async change => {
    let release;
    ensureProjectSaved.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    vi.spyOn(Media, 'displayTime').mockReturnValue(2);
    const result = setIn();
    if (change === 'selection') setSelection({ kind: 'sub', ids: ['other'], primary: 'other' });
    if (change === 'workspace') {
      State.tracks = [{ name: 'Replacement', locked: false }];
      State.cues = [{ id: 'original', start: 20, end: 30, text: 'Replacement', track: 0 }];
    }
    if (change === 'fps') State.fps = 24;
    if (change === 'lock') State.tracks[0].locked = true;
    const expected = JSON.stringify(State.cues);
    release(); await result;
    expect(JSON.stringify(State.cues)).toBe(expected);
    expect(recordHistory).not.toHaveBeenCalled();
  });
});

describe('TransportController 與 FPS/時碼不變量', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = `
      <div id="speedIndicator"></div>
      <div id="tcCur"></div>
      <input id="seekBar" type="range" />
    `;
    State.fps = 29.97;
    State.dropFrame = false;
    State.notes = [];
    setJklSpeed(0);
  });

  it('I5: 單格步進 (stepFrame) 在 29.97 NDF 下嚴格加減整數格，且容差小於半格', () => {
    const exactFps = getExactFps(29.97);
    const halfFrame = 0.5 / exactFps;
    let seekTarget = null;
    let seekOptions = null;

    vi.spyOn(Media, 'displayTime').mockReturnValue(10.0);
    vi.spyOn(Media, 'seek').mockImplementation((t, opts) => {
      seekTarget = t;
      seekOptions = opts;
    });
    vi.spyOn(Media, 'scrubAudio').mockImplementation(() => {});

    // 前進一格
    stepFrame(1, false);
    const expectedFrame = Math.round(10.0 * exactFps) + 1;
    const expectedTime = snapTimeToFrame(expectedFrame / exactFps, 29.97, false);

    expect(seekTarget).toBeCloseTo(expectedTime, 8);
    expect(seekOptions?.presentationTolerance).toBeLessThan(halfFrame);

    // 後退一格
    stepFrame(-1, false);
    const expectedPrevFrame = Math.round(10.0 * exactFps) - 1;
    const expectedPrevTime = snapTimeToFrame(expectedPrevFrame / exactFps, 29.97, false);
    expect(seekTarget).toBeCloseTo(expectedPrevTime, 8);
  });

  it('I5: 在 23.976 FPS 下連續前進再連續倒退相同格數，時碼讀數零漂移', () => {
    State.fps = 23.976;
    const exactFps = getExactFps(23.976);
    let currentTime = 0;

    vi.spyOn(Media, 'displayTime').mockImplementation(() => currentTime);
    vi.spyOn(Media, 'seek').mockImplementation((t) => {
      currentTime = t;
    });
    vi.spyOn(Media, 'scrubAudio').mockImplementation(() => {});

    // 前進 10 格
    for (let i = 0; i < 10; i++) {
      stepFrame(1, false);
    }
    expect(secToEncore(currentTime, 23.976, false)).toBe('00:00:00:10');

    // 倒退 10 格
    for (let i = 0; i < 10; i++) {
      stepFrame(-1, false);
    }
    expect(currentTime).toBe(0);
    expect(secToEncore(currentTime, 23.976, false)).toBe('00:00:00:00');
  });

  it('I3: getCueInMinusFrames 計算倒退影格時，目標時間精確吸附影格格網', () => {
    const cues = [
      { id: 'c1', start: 10.0, end: 12.0, timed: true, track: 0 }
    ];
    const result = getCueInMinusFrames({
      cues,
      selectedId: 'c1',
      listTrack: 0,
      currentTime: 10.0,
      fps: 29.97,
      dropFrame: false,
      dir: 0,
      frames: 5
    });

    expect(result).not.toBeNull();
    const exactFps = getExactFps(29.97);
    const expected = snapTimeToFrame(10.0 - (5 / exactFps), 29.97, false);
    expect(result.targetTime).toBeCloseTo(expected, 8);
  });

  it('I3: setExportIn 與 setExportOut 寫入之時間經 snapTimeToFrame 吸附格網，並同步更新 seekBar 範圍與狀態列長度', () => {
    document.body.innerHTML += '<span id="previewExportRange" hidden></span>';
    State.fps = 25;
    State.dropFrame = false;
    State.duration = 20;
    const seekBar = document.getElementById('seekBar');
    const rangeEl = document.getElementById('previewExportRange');

    vi.spyOn(Media, 'displayTime').mockReturnValue(5.00123);
    setExportIn();
    expect(State.exportIn).toBe(snapTimeToFrame(5.00123, 25, false));
    expect(seekBar.style.getPropertyValue('--seek-export-range')).toContain('25.0000%');
    expect(seekBar.style.getPropertyValue('--seek-export-range')).toContain('100.0000%');
    expect(seekBar.style.getPropertyValue('--seek-export-ticks')).toContain('25.0000%');
    expect(rangeEl.hidden).toBe(false);
    expect(rangeEl.textContent).toBe('範圍長度 00:00:15:00');

    vi.spyOn(Media, 'displayTime').mockReturnValue(8.77777);
    setExportOut();
    const snappedOut = snapTimeToFrame(8.77777, 25, false);
    expect(State.exportOut).toBe(snappedOut);
    expect(seekBar.style.getPropertyValue('--seek-export-range')).toContain('25.0000%');
    expect(seekBar.style.getPropertyValue('--seek-export-ticks')).toContain('43.8000%');
    expect(rangeEl.textContent).toBe(`範圍長度 ${secToEncore(snappedOut - 5, 25, false)}`);
    expect(rangeEl.classList.contains('invalid')).toBe(false);

    // Out <= In 時顯示無效範圍提示
    vi.spyOn(Media, 'displayTime').mockReturnValue(3);
    setExportOut();
    expect(rangeEl.textContent).toBe('In/Out 範圍無效');
    expect(rangeEl.classList.contains('invalid')).toBe(true);

    clearExport();
    expect(State.exportIn).toBeNull();
    expect(State.exportOut).toBeNull();
    expect(seekBar.style.getPropertyValue('--seek-export-range')).toBe('');
    expect(seekBar.style.getPropertyValue('--seek-export-ticks')).toBe('');
    expect(rangeEl.hidden).toBe(true);
    expect(rangeEl.textContent).toBe('');
  });
});

describe('備註跳轉（Ctrl+左右鍵）邊界提示', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    State.fps = 24;
    State.dropFrame = false;
    State.notes = [
      { id: 'n1', time: 10, text: '第一則', done: false },
      { id: 'n2', time: 20, text: '第二則', done: false },
      { id: 'n3', time: 30, text: '最後一則', done: false },
    ];
  });

  it('跳至最前或最後備註後再繼續往前或往後，應顯示 Toast 與狀態列提示且不移動播放頭', () => {
    const seekSpy = vi.spyOn(Media, 'seek').mockImplementation(() => {});
    const timeSpy = vi.spyOn(Media, 'displayTime');

    // 在第二則按 Ctrl+右 -> 跳到第三則（30s），不顯示邊界提示
    timeSpy.mockReturnValue(20);
    jumpToNote(1);
    expect(seekSpy).toHaveBeenCalledWith(30);
    expect(showToast).not.toHaveBeenCalled();

    // 已在最後一則（含同格些微誤差）再按 Ctrl+右 -> 提示「已經是最後一則備註」
    seekSpy.mockClear();
    timeSpy.mockReturnValue(29.99);
    jumpToNote(1);
    expect(seekSpy).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('已經是最後一則備註');
    expect(setStatus).toHaveBeenCalledWith('已經是最後一則備註', 'ok');

    // 已在最前面一則（含同格些微誤差）再按 Ctrl+左 -> 提示「已經是最前面一則備註」
    showToast.mockClear();
    setStatus.mockClear();
    timeSpy.mockReturnValue(10.01);
    jumpToNote(-1);
    expect(seekSpy).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('已經是最前面一則備註');
    expect(setStatus).toHaveBeenCalledWith('已經是最前面一則備註', 'ok');

    // 專案無任何備註時 -> 提示「目前沒有備註」
    showToast.mockClear();
    setStatus.mockClear();
    State.notes = [];
    jumpToNote(1);
    expect(seekSpy).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('目前沒有備註');
    expect(setStatus).toHaveBeenCalledWith('目前沒有備註', '');
  });
});
