// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi, beforeAll, beforeEach } from 'vitest';

let State;
let deselect;
let Media;
let getPrevOfNextUntimedOrOverlappingCue;
let dispatchWorkspaceAction;

beforeAll(async () => {
  document.body.innerHTML = new DOMParser()
    .parseFromString(fs.readFileSync(path.resolve('index.html'), 'utf8'), 'text/html')
    .body.innerHTML;
  ({ State, deselect } = await import('../src/state.js'));
  ({ Media } = await import('../src/media.js'));
  ({ getPrevOfNextUntimedOrOverlappingCue } = await import('../src/transport-controller.js'));
  ({ dispatchWorkspaceAction } = await import('../src/keyboard.js'));
});

describe('Y 鍵跳至下一個無時間碼或重疊字幕的上一句並切換播放點', () => {
  beforeEach(() => {
    State.fps = 24;
    State.dropFrame = false;
    State.listTrack = 0;
    State.tracks = [{ name: 'CH_對白', visible: true, locked: false }];
    State.cues = [];
    deselect('sub');
    Media.playing = false;
  });

  it('空軌道與無問題軌道分別回傳 no-cues 與 clean', () => {
    expect(getPrevOfNextUntimedOrOverlappingCue({ cues: [], listTrack: 0 }).status).toBe('no-cues');
    const clean = [
      { id: 'c1', track: 0, start: 1, end: 2, text: 'A', timed: true },
      { id: 'c2', track: 0, start: 2.5, end: 4, text: 'B', timed: true },
    ];
    expect(getPrevOfNextUntimedOrOverlappingCue({ cues: clean, listTrack: 0 }).status).toBe('clean');
  });

  it('第 1 句無時間碼時，選中第 1 句且目標播放點為 0', () => {
    const cues = [
      { id: 'c1', track: 0, start: 0, end: 0, text: 'Untimed First', timed: false },
      { id: 'c2', track: 0, start: 2, end: 4, text: 'Second', timed: true },
    ];
    const res = getPrevOfNextUntimedOrOverlappingCue({ cues, listTrack: 0, fps: 24 });
    expect(res.status).toBe('found');
    expect(res.targetCue.id).toBe('c1');
    expect(res.targetIndex).toBe(0);
    expect(res.issueIndex).toBe(0);
    expect(res.reason).toBe('untimed');
    expect(res.targetTime).toBe(0);
  });

  it('第 1 句與第 2 句時間碼重疊時，選中第 1 句且切換播放點至第 1 句起點', () => {
    const cues = [
      { id: 'c1', track: 0, start: 1.5, end: 4.0, text: 'Overlap 1', timed: true },
      { id: 'c2', track: 0, start: 3.25, end: 5.0, text: 'Overlap 2', timed: true },
      { id: 'c3', track: 0, start: 6.0, end: 8.0, text: 'Clean 3', timed: true },
    ];
    const res = getPrevOfNextUntimedOrOverlappingCue({ cues, listTrack: 0, fps: 24 });
    expect(res.status).toBe('found');
    expect(res.targetCue.id).toBe('c1');
    expect(res.targetIndex).toBe(0);
    expect(res.issueIndex).toBe(0);
    expect(res.reason).toBe('overlap');
    expect(res.targetTime).toBeCloseTo(1.5, 6);
  });

  it('多處重疊（含相鄰兩對獨立重疊）與無時間碼段落依序循環選取上一句並切換播放點', () => {
    State.cues = [
      { id: 'c1', track: 0, start: 0.5, end: 1.5, text: '#1 Clean', timed: true },
      { id: 'c2', track: 0, start: 2.0, end: 3.0, text: '#2 Before Overlap A', timed: true },
      { id: 'c3', track: 0, start: 4.0, end: 6.0, text: '#3 Overlap A1', timed: true },
      { id: 'c4', track: 0, start: 5.0, end: 7.0, text: '#4 Overlap A2 / Before Overlap B', timed: true },
      { id: 'c5', track: 0, start: 8.0, end: 10.0, text: '#5 Overlap B1', timed: true },
      { id: 'c6', track: 0, start: 9.0, end: 11.0, text: '#6 Overlap B2', timed: true },
      { id: 'c7', track: 0, start: 12.0, end: 13.5, text: '#7 Before Untimed', timed: true },
      { id: 'c8', track: 0, start: 0, end: 0, text: '#8 Untimed 1', timed: false },
      { id: 'c9', track: 0, start: 0, end: 0, text: '#9 Untimed 2', timed: false },
      { id: 'other-track', track: 1, start: 0, end: 0, text: 'Other Track Untimed', timed: false },
    ];
    const seekSpy = vi.spyOn(Media, 'seek').mockImplementation(() => {});

    // 第 1 次按 Y：跳至 #3/#4 重疊的上一句 #2 (2.0s)
    expect(dispatchWorkspaceAction('jump_prev_untimed_or_overlap')).toBe(true);
    expect(State.selectedId).toBe('c2');
    expect(State.selectedIds).toEqual(['c2']);
    expect(seekSpy).toHaveBeenLastCalledWith(2.0);

    // 第 2 次按 Y：跳至 #5/#6 獨立重疊的上一句 #4 (5.0s)
    expect(dispatchWorkspaceAction('jump_prev_untimed_or_overlap')).toBe(true);
    expect(State.selectedId).toBe('c4');
    expect(seekSpy).toHaveBeenLastCalledWith(5.0);

    // 第 3 次按 Y：跳至 #8..#9 無時間碼段落的上一句 #7 (12.0s)
    expect(dispatchWorkspaceAction('jump_prev_untimed_or_overlap')).toBe(true);
    expect(State.selectedId).toBe('c7');
    expect(seekSpy).toHaveBeenLastCalledWith(12.0);

    // 第 4 次按 Y：已是最後一個問題點，循環回第一個問題點的上一句 #2 (2.0s)
    expect(dispatchWorkspaceAction('jump_prev_untimed_or_overlap')).toBe(true);
    expect(State.selectedId).toBe('c2');
    expect(seekSpy).toHaveBeenLastCalledWith(2.0);

    seekSpy.mockRestore();
  });
});
