// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const fs = require('node:fs');
  const parsed = new DOMParser().parseFromString(fs.readFileSync('index.html', 'utf8'), 'text/html');
  document.body.innerHTML = parsed.body.innerHTML;
  HTMLElement.prototype.scrollIntoView = () => {};
  const sl = document.getElementById('sublist');
  if (sl) Object.defineProperty(sl, 'clientHeight', { configurable: true, value: 400 });
});

vi.mock('../src/timeline-renderer.js', () => ({
  drawTimeline: vi.fn(),
  updatePlayhead: vi.fn(),
  renderCueBlocks: vi.fn(),
  refreshTrackGutterActive: vi.fn(),
}));
import { prepareSubtitleFileExport } from '../src/subtitle-file-export.js';
import { b64ToBytes } from '../src/util.js';
import { State, setSelection } from '../src/state.js';
import { editCue, beginCueEdit, mergeAdjacentCues, alignTrackShotChanges, toggleSubMode, toggleAutoSelect } from '../src/subtitle-model.js';
import { getAdjacentCue, setOut } from '../src/transport-controller.js';
import { searchUpdate, searchReplace, setSelectCueHandler } from '../src/subtitle-search.js';
import { createSubtitleCompareSession } from '../src/subtitle-comparison-engine.js';
import { Project } from '../src/project.js';
import { on } from '../src/events.js';

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  if (State.subMode) toggleSubMode();
  State.presetEdit = null;
  vi.restoreAllMocks();
});

describe('Unit 5: Hidden-track ASS export, inline edit, navigation, subMode, preset edit, search, compare, settings', () => {
  it('exporting a hidden subtitle track to ASS outputs all timed Dialogue lines', () => {
    const { files } = prepareSubtitleFileExport({
      mediaName: 'Show_EP01.mov',
      fps: 24,
      dropFrame: false,
      canvasW: 1920,
      canvasH: 1080,
      tracks: [
        { name: 'CH_國語_對白', visible: true },
        { name: 'EN_英語_對白', visible: false },
      ],
      cues: [
        { id: 'c1', track: 0, start: 1, end: 3, text: '你好', timed: true },
        { id: 'c2', track: 1, start: 1, end: 3, text: 'Hello', timed: true },
      ],
      notes: [],
    }, { formats: ['ass'], trackIndices: [1] });
    expect(files.length).toBe(1);
    const decoded = new TextDecoder('utf-8').decode(b64ToBytes(files[0].content));
    expect(decoded).toContain('Dialogue:');
    expect(decoded).toContain('Hello');
  });

  it('editCue text commit reverting live preview back to baseline emits render:all without recording history', () => {
    State.tracks = [{ name: 'CH', visible: true, locked: false }];
    const cue = { id: 'esc1', track: 0, start: 1, end: 3, text: 'Original', timed: true };
    State.cues = [cue];
    const renderAllSpy = vi.fn();
    on('render:all', renderAllSpy);

    const owner = beginCueEdit(cue, { preview: true });
    owner.previewText('Modified\nLine2\nLine3');
    expect(cue.text).toBe('Modified\nLine2\nLine3');
    renderAllSpy.mockClear();

    // Simulate Escape: commit original baseline text after live preview had changed cue.text.
    const res = editCue({ cueId: 'esc1', operation: 'text', value: 'Original', baseline: 'Original' });
    expect(res.ok).toBe(true);
    expect(res.changed).toBe(false);
    expect(cue.text).toBe('Original');
    expect(renderAllSpy).toHaveBeenCalled();
    owner.cancel();
  });

  it('getAdjacentCue navigates State.listTrack instead of stale activeSubTrack=0 when unselected', () => {
    const cues = [
      { id: 't0', track: 0, start: 2, end: 4, text: 'CH', timed: true },
      { id: 't1', track: 1, start: 5, end: 7, text: 'EN', timed: true },
    ];
    // Even if activeSubTrack is still 0 (never updated), navigating on listTrack=1 must hit EN.
    const target = getAdjacentCue({
      cues,
      selectedId: null,
      listTrack: 1,
      activeSubTrack: 0,
      currentTime: 0,
      isPlaying: false,
      dir: 1,
    });
    expect(target?.id).toBe('t1');
  });

  it('Project.apply exits subMode cleanly and toggleSubMode does not clobber persisted autoSelect preference', () => {
    localStorage.clear();
    State.tracks = [{ name: 'CH', visible: true, locked: false }];
    State.cues = [{ id: 'a', track: 0, start: 1, end: 2, text: 'A', timed: true }];
    State.autoSelect = false;
    toggleAutoSelect(); // persists autoSelect = true to localStorage
    const readSavedCfg = () => {
      for (let i = 0; i < localStorage.length; i++) {
        const val = localStorage.getItem(localStorage.key(i));
        try {
          const parsed = JSON.parse(val);
          if (parsed && typeof parsed === 'object' && 'autoSelect' in parsed) return parsed;
        } catch {}
      }
      return {};
    };
    const beforeCfg = readSavedCfg();
    expect(beforeCfg.autoSelect).toBe(true);

    toggleSubMode(); // enters subMode, forces autoSelect=false in runtime only
    expect(State.subMode).toBe(true);
    expect(State.autoSelect).toBe(false);
    const duringCfg = readSavedCfg();
    expect(duringCfg.autoSelect).toBe(true); // persisted preference must NOT be clobbered!

    // Opening another project while in subMode must exit subMode cleanly.
    const applied = Project.apply({
      app: 'SUB Tool',
      version: 3,
      fps: 24,
      tracks: [{ name: 'NewTrack', visible: true }],
      cues: [{ start: 2, end: 4, text: 'New', track: 1 }],
    });
    expect(applied).toBe(true);
    expect(State.subMode).toBe(false);
    expect(State._subModeSequence).toBeUndefined();
    expect(State.autoSelect).toBe(true);
  });

  it('mergeAdjacentCues preserves timecode when merging an untimed cue with a following timed cue', () => {
    State.tracks = [{ name: 'CH', visible: true, locked: false }];
    const c1 = { id: 'u1', track: 0, start: 0, end: 0, text: 'Line 1', timed: false };
    const c2 = { id: 't2', track: 0, start: 5, end: 7, text: 'Line 2', timed: true };
    State.cues = [c1, c2];
    setSelection({ kind: 'sub', ids: ['u1'] });
    mergeAdjacentCues('u1', 1);
    expect(State.cues.length).toBe(1);
    expect(State.cues[0].timed).toBe(true);
    expect(State.cues[0].start).toBe(5);
    expect(State.cues[0].end).toBe(7);
  });

  it('setOut rejects setting Out at 00:00:00:00 on an untimed cue instead of creating a zero-duration cue', async () => {
    const { Media } = await import('../src/media.js');
    vi.spyOn(Media, 'displayTime').mockReturnValue(0);
    State.fps = 24;
    State.dropFrame = false;
    State.tracks = [{ name: 'CH', visible: true, locked: false }];
    const untimed = { id: 'u0', track: 0, start: 0, end: 0, text: 'Untimed', timed: false };
    State.cues = [untimed];
    setSelection({ kind: 'sub', ids: ['u0'] });
    await setOut();
    expect(untimed.timed).toBe(false);
  });

  it('searchReplace single match advances to the next match rather than jumping back to match 1', () => {
    State.tracks = [{ name: 'CH', visible: true, locked: false }];
    State.listTrack = 0;
    State.cues = [
      { id: 'm1', track: 0, start: 1, end: 2, text: 'foo 1', timed: true },
      { id: 'm2', track: 0, start: 3, end: 4, text: 'foo 2', timed: true },
      { id: 'm3', track: 0, start: 5, end: 6, text: 'foo 3', timed: true },
    ];
    const selected = [];
    setSelectCueHandler(id => {
      selected.push(id);
      setSelection({ kind: 'sub', ids: [id] });
    });
    // Start search with m2 already selected (user skipped m1).
    setSelection({ kind: 'sub', ids: ['m2'] });
    searchUpdate('foo');
    selected.length = 0;
    searchReplace(false, 'bar');
    expect(State.cues[1].text).toBe('bar 2');
    // Must advance to m3, NOT jump back to m1!
    expect(State.selectedId).toBe('m3');
  });

  it('Compare Window preserves track selection identity when an earlier track is deleted', () => {
    const synced = [];
    const session = createSubtitleCompareSession({
      port: { open: p => synced.push(p), sync: p => synced.push(p), close: () => {} },
    });
    session.open({
      fps: 24,
      tracks: [{ name: 'CH' }, { name: 'EN' }, { name: 'JP' }],
      cues: [
        { id: 'c0', track: 0, start: 1, end: 2, text: '中' },
        { id: 'c1', track: 1, start: 1, end: 2, text: 'En' },
        { id: 'c2', track: 2, start: 1, end: 2, text: '日' },
      ],
    }, { leftTrack: 1, rightTrack: 2 });
    expect(synced.at(-1).plan.selection).toEqual({ leftTrack: 1, rightTrack: 2 });

    // Delete Track 0 ('CH') -> tracks shift to ['EN' (0), 'JP' (1)].
    session.sync({
      fps: 24,
      tracks: [{ name: 'EN' }, { name: 'JP' }],
      cues: [
        { id: 'c1', track: 0, start: 1, end: 2, text: 'En' },
        { id: 'c2', track: 1, start: 1, end: 2, text: '日' },
      ],
    });
    expect(synced.at(-1).plan.selection).toEqual({ leftTrack: 0, rightTrack: 1 });
  });

  it('alignTrackShotChanges clears _tempEnd on aligned cues', () => {
    State.fps = 24;
    State.dropFrame = false;
    State.listTrack = 0;
    State.tracks = [{ name: 'CH', visible: true, locked: false }];
    State.videoTracks = [{ name: 'V1', visible: true, locked: false }];
    State.clips = [{ id: 'v1', name: 'v.mp4', path: 'C:\\v.mp4', in: 0, out: 10, dur: 10, offset: 0, vtrack: 0, speed: 1 }];
    State.sceneCuts = [{ name: 'v.mp4', path: 'C:\\v.mp4', cuts: [{ t: 2.0, s: 0.9 }] }];
    const cue = { id: 'sc1', track: 0, start: 0.5, end: 2.0833333333333335, text: 'Cut', timed: true, _tempEnd: true };
    State.cues = [cue];
    const applied = alignTrackShotChanges();
    expect(applied).toBe(1);
    expect(cue._tempEnd).toBeUndefined();
  });

  it('behavioral checks: split search+over-len highlight, closed-panel badge update, self-matching replace advance, compare collapse guard, and presetEdit target without tracks', async () => {
    const { State } = await import('../src/state.js');
    const { renderSubList, renderCheckPanel } = await import('../src/subtitles.js');
    const { StylePanelController } = await import('../src/style-panel-controller.js');

    // 1. Search match spanning across line-length limit renders both .search-match and .over-len
    State.tracks = [{ name: 'T1', visible: true, locked: false }];
    State.listTrack = 0;
    State.styleFilter = '';
    State.cues = [{ id: 'hl1', track: 0, start: 0, end: 2, text: '你好世界超過' }];
    const sublistEl = document.getElementById('sublist');
    Object.defineProperty(sublistEl, 'clientHeight', { configurable: true, value: 400 });
    document.getElementById('cpLenInput').value = '3';
    document.getElementById('checkPanel').classList.add('show');
    renderCheckPanel();
    searchUpdate('世界');
    renderSubList();
    const txtHtml = document.querySelector('#sublist .sub-row .txt')?.innerHTML || '';
    expect(txtHtml).toContain('class="search-match">世</span>');
    expect(txtHtml).toContain('class="over-len"><span class="search-match">界</span>超過</span>');
    searchUpdate('');
    document.getElementById('cpLenInput').value = '';

    // 2. Closed #checkPanel still updates #checkPanelBadge
    const panel = document.getElementById('checkPanel');
    const badge = document.getElementById('checkPanelBadge');
    panel.classList.remove('show');
    State.cues = [{ id: 'bad1', track: 0, start: 0, end: 2, text: '雙重  空白' }];
    renderCheckPanel();
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('1');

    // 3. Single replace where replacement still matches search term advances to next cue
    State.cues = [
      { id: 'r1', track: 0, start: 0, end: 1, text: 'foo one' },
      { id: 'r2', track: 0, start: 1, end: 2, text: 'foo two' },
    ];
    const selected = [];
    setSelectCueHandler(id => selected.push(id));
    searchUpdate('foo');
    searchReplace(false, 'foobar');
    expect(State.cues[0].text).toBe('foobar one');
    expect(selected.at(-1)).toBe('r2');
    searchUpdate('');

    // 4. SubtitleCompareSession prevents leftTrack === rightTrack collapse when deleting left track ('A' deleted -> both remap to 0)
    const bridge = { open: vi.fn(), sync: vi.fn(), close: vi.fn() };
    const cmp = createSubtitleCompareSession({ port: bridge });
    cmp.open(
      { tracks: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], cues: [], fps: 24, dropFrame: false },
      { leftTrack: 0, rightTrack: 1 },
    );
    cmp.sync({ tracks: [{ name: 'B' }, { name: 'C' }], cues: [], fps: 24, dropFrame: false });
    const syncedPayload = bridge.sync.mock.lastCall[0];
    expect(syncedPayload.plan.selection).toEqual({ leftTrack: 0, rightTrack: 1 });

    // 5. StylePanelController.styleTarget() returns State.presetEdit.draft even when State.tracks is empty
    State.tracks = [];
    const draft = { name: 'P1', fontSize: 56 };
    State.presetEdit = { trackIdx: 0, draft };
    expect(StylePanelController.styleTarget()).toEqual({ i: 0, trk: draft, cues: [], cue: null });
    State.presetEdit = null;
  });
});
