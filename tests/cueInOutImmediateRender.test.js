// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

let State, SM, History, Subtitles, Timeline, Transport, Media, VideoRenderer, UI;

const clickModal = label => [...document.querySelectorAll('#modalFoot button')]
  .find(button => button.textContent === label)?.click();

beforeAll(async () => {
  document.body.innerHTML = new DOMParser()
    .parseFromString(fs.readFileSync(path.resolve('index.html'), 'utf8'), 'text/html')
    .body.innerHTML;
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() { return this.textContent; },
    set(v) { this.textContent = v; },
  });
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get() { return this.getAttribute('contenteditable') === 'true'; },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => new Proxy(
    { measureText: () => ({ width: 1 }), createLinearGradient: () => ({ addColorStop() {} }) },
    { get: (t, k) => t[k] || (() => {}) },
  );

  SM = await import('../src/state.js');
  ({ State } = SM);
  ({ History } = await import('../src/history.js'));
  Subtitles = await import('../src/subtitles.js');
  Timeline = await import('../src/timeline-renderer.js');
  Transport = await import('../src/transport-controller.js');
  ({ Media } = await import('../src/media.js'));
  VideoRenderer = await import('../src/video-renderer.js');
  UI = await import('../src/ui.js');
  const { on } = await import('../src/events.js');
  on('history:record', label => History.record(label));
  on('render:videoSub', (...args) => VideoRenderer.renderVideoSub(...args));
  on('render:all', () => {
    Subtitles.renderSubList();
    Timeline.renderCueBlocks();
    VideoRenderer.renderVideoSub();
  });

  const { ensureProjectSaved } = await import('../src/project.js');
  const guard = ensureProjectSaved();
  clickModal('稍後再說');
  await guard;
});

beforeEach(() => {
  UI.closeModal();
  document.getElementById('subStyleFilter').value = '';
  const layer = document.getElementById('tlLayer');
  const scroll = document.getElementById('tlScroll');
  for (const el of [layer, scroll]) {
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 900, bottom: 500, width: 900, height: 500 });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 900 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 500 });
  }
  const wrap = document.getElementById('videoWrap');
  Object.defineProperty(wrap, 'clientWidth', { configurable: true, value: 640 });
  Object.defineProperty(wrap, 'clientHeight', { configurable: true, value: 360 });

  Object.assign(State, {
    cues: [
      { id: 'a', start: 1, end: 2, text: '第一句', track: 0, timed: true },
      { id: 'b', start: 6, end: 7, text: '第二句', track: 0, timed: true },
    ],
    tracks: [{ name: '對白', visible: true, locked: false }],
    trackCount: 1,
    listTrack: 0,
    clips: [],
    notes: [],
    externalAudioState: [],
    externalAudioEnd: 0,
    videoTracks: [{ name: 'V1', visible: true, locked: false }],
    audioProject: { buses: [], sourceMaps: {}, exportLayout: { streams: [] } },
    fps: 25,
    dropFrame: false,
    duration: 20,
    pxPerSec: 80,
    viewStart: 0,
    subMode: false,
    _subModeSequence: null,
    overwriteMode: false,
    overwriteKeep: true,
    presetEdit: null,
    sceneCutIoSnapFrames: 0,
    speechIoSnap: false,
  });
  SM.setSelection({ kind: 'sub', ids: ['a'], primary: 'a' });
  History.reset();
  Subtitles.renderSubList();
  Timeline.drawTimeline();
  VideoRenderer.renderVideoSub(false, 0);
});

afterAll(() => {
  UI.closeModal();
});

describe('字幕設定 In / Out 點即時更新時間軸、字幕列表與預覽', () => {
  it('對既有字幕按 I / O（順序不變）時，時間軸方塊位置與寬度及預覽字幕立即同步更新', async () => {
    let now = 2;
    const clock = vi.spyOn(Media, 'displayTime').mockImplementation(() => now);
    try {
      // 起點從 1s 調到 2s（原 end=2s 會自動補為 2.5s -> 25fps 吸附至 2.52s = 63 格）
      await Transport.setIn();
      let block = document.querySelector('#tlTracks .cue-block[data-id="a"]');
      expect(block).toBeTruthy();
      expect(parseFloat(block.style.left)).toBeCloseTo(160, 1);
      expect(parseFloat(block.style.width)).toBeCloseTo((2.52 - 2) * 80, 1);
      expect(document.querySelector('#sublist .sub-row[data-id="a"] .tin').textContent).toBe('00:00:02:00');
      expect(document.getElementById('videoSub').textContent).toContain('第一句');

      // 終點從 2.52s 拉長到 4.4s（110 格整數格）
      now = 4.4;
      await Transport.setOut();
      block = document.querySelector('#tlTracks .cue-block[data-id="a"]');
      expect(parseFloat(block.style.left)).toBeCloseTo(160, 1);
      expect(parseFloat(block.style.width)).toBeCloseTo((4.4 - 2) * 80, 1);
      expect(document.querySelector('#sublist .sub-row[data-id="a"] .tout').textContent).toBe('00:00:04:10');
    } finally {
      clock.mockRestore();
    }
  });

  it('上字幕模式（Shift+Y）連續對未定時字幕按 I / O，每筆方塊立即出現並更新收尾長度', async () => {
    State.cues = [
      { id: 'u1', start: 0, end: 0, text: '一句', track: 0, timed: false },
      { id: 'u2', start: 0, end: 0, text: '二句', track: 0, timed: false },
      { id: 'u3', start: 0, end: 0, text: '三句', track: 0, timed: false },
    ];
    State.subMode = true;
    State._subModeSequence = ['u1', 'u2', 'u3'];
    SM.setSelection({ kind: 'sub', ids: ['u1'], primary: 'u1' });
    History.reset();
    Subtitles.renderSubList();
    Timeline.drawTimeline();

    let now = 1;
    const clock = vi.spyOn(Media, 'displayTime').mockImplementation(() => now);
    try {
      // 記錄後續未定時列原本的 .tin DOM 節點，確認 I 不會因隱藏排序錨點重繪所有後續未定時列
      const u2UntimedSpanBefore = document.querySelector('#sublist .sub-row[data-id="u2"] .tin');
      const u3UntimedSpanBefore = document.querySelector('#sublist .sub-row[data-id="u3"] .tin');

      // 第一句按 I（暫存終點拉到片尾 20s）
      await Transport.setIn();
      const b1AfterIn = document.querySelector('#tlTracks .cue-block[data-id="u1"]');
      expect(b1AfterIn).toBeTruthy();
      expect(parseFloat(b1AfterIn.style.left)).toBeCloseTo(80, 1);
      expect(document.querySelector('#sublist .sub-row[data-id="u2"] .tin')).toBe(u2UntimedSpanBefore);
      expect(document.querySelector('#sublist .sub-row[data-id="u3"] .tin')).toBe(u3UntimedSpanBefore);

      // 第一句按 O（2.4s = 60 格），方塊寬度應立即縮回 112px，並自動選取第二句
      now = 2.4;
      await Transport.setOut();
      const b1AfterOut = document.querySelector('#tlTracks .cue-block[data-id="u1"]');
      expect(b1AfterOut).toBeTruthy();
      expect(parseFloat(b1AfterOut.style.width)).toBeCloseTo((2.4 - 1) * 80, 1);
      expect(State.selectedId).toBe('u2');

      // 第二句按 I（3s），即使時間軸已有 u1 方塊，u2 方塊也必須立即出現
      now = 3;
      await Transport.setIn();
      const b2AfterIn = document.querySelector('#tlTracks .cue-block[data-id="u2"]');
      expect(b2AfterIn).toBeTruthy();
      expect(parseFloat(b2AfterIn.style.left)).toBeCloseTo(240, 1);

      // 直接選第三句按 I（6s，第二句僅設 I 未按 O）：第二句應自動收尾為 5s 並同步更新列表與時間軸
      SM.setSelection({ kind: 'sub', ids: ['u3'], primary: 'u3' });
      now = 6;
      await Transport.setIn();
      const b2Final = document.querySelector('#tlTracks .cue-block[data-id="u2"]');
      const b3AfterIn = document.querySelector('#tlTracks .cue-block[data-id="u3"]');
      expect(b3AfterIn).toBeTruthy();
      expect(parseFloat(b3AfterIn.style.left)).toBeCloseTo(480, 1);
      expect(parseFloat(b2Final.style.width)).toBeCloseTo(160, 1);
      expect(document.querySelector('#sublist .sub-row[data-id="u2"] .tout').textContent).toBe('00:00:05:00');
    } finally {
      clock.mockRestore();
    }
  });

  it('覆蓋模式用 O 點修剪相鄰字幕起點時，相鄰字幕的時間軸方塊與列表時碼也立即更新', async () => {
    State.cues = [
      { id: 'a', start: 1, end: 2, text: '前句', track: 0, timed: true },
      { id: 'b', start: 2.5, end: 5, text: '後句', track: 0, timed: true },
    ];
    State.overwriteMode = true;
    State.overwriteKeep = false;
    SM.setSelection({ kind: 'sub', ids: ['a'], primary: 'a' });
    Subtitles.renderSubList();
    Timeline.drawTimeline();

    const clock = vi.spyOn(Media, 'displayTime').mockReturnValue(3.6);
    try {
      await Transport.setOut();
      const blockA = document.querySelector('#tlTracks .cue-block[data-id="a"]');
      const blockB = document.querySelector('#tlTracks .cue-block[data-id="b"]');
      expect(parseFloat(blockA.style.width)).toBeCloseTo((3.6 - 1) * 80, 1);
      expect(parseFloat(blockB.style.left)).toBeCloseTo(3.6 * 80, 1);
      expect(parseFloat(blockB.style.width)).toBeCloseTo((5 - 3.6) * 80, 1);
      expect(document.querySelector('#sublist .sub-row[data-id="b"] .tin').textContent).toBe('00:00:03:15');
    } finally {
      clock.mockRestore();
    }
  });

  it('從影片段改選字幕時，selectionOnly 快徑會同步清除時間軸影片段的 selected 樣式', () => {
    State.clips = [{ id: 'clip1', name: 'main.mp4', type: 'video', offset: 0, in: 0, out: 10, dur: 10, duration: 10, vtrack: 0, primary: true }];
    State.vtracksCollapsed = false;
    SM.setSelection({ kind: 'video', ids: ['clip1'], primary: 'clip1' });
    Timeline.drawTimeline();

    const clipEl = document.querySelector('#tlVtracks .clip-block[data-clip-id="clip1"]');
    expect(clipEl).toBeTruthy();
    expect(clipEl.classList.contains('selected')).toBe(true);

    Subtitles.selectCueSingle('a', false);
    expect(clipEl.classList.contains('selected')).toBe(false);
    expect(document.querySelector('#tlTracks .cue-block[data-id="a"]').classList.contains('sel')).toBe(true);
  });
});
