// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mediaMocks = vi.hoisted(() => ({
  externalAudioList: [],
  externalAudioById: new Map(),
}));

vi.mock('../src/dom.js', () => ({
  $: id => document.getElementById(id),
  video: document.getElementById('video'),
  tlScroll: document.getElementById('tlScroll'),
  tlLayer: document.getElementById('tlLayer'),
  tlTracks: document.getElementById('tlTracks'),
  rulerCv: document.getElementById('rulerCanvas'),
  sublist: document.getElementById('sublist'),
  imageLayer: document.getElementById('imageLayer'),
}));
vi.mock('../src/events.js', () => ({ emit: vi.fn(), on: vi.fn() }));
vi.mock('../src/media.js', () => ({
  Media: {
    displayTime: () => 0,
    seek: vi.fn(),
    externalAudio: {
      list: () => mediaMocks.externalAudioList,
      get: id => mediaMocks.externalAudioById.get(id) || null,
    },
    mpvMode: false
  },
  Wave: {},
}));

vi.mock('../src/timeline-renderer.js', async importOriginal => ({
  ...(await importOriginal()),
  renderCueBlocks: vi.fn(),
}));


const project = vi.hoisted(() => ({ guardDone: true, ensureProjectSaved: vi.fn() }));
vi.mock('../src/project.js', () => ({
  Project: { captureWorkspaceOwnership:()=>()=>true },
  ensureProjectSaved: project.ensureProjectSaved,
  isProjectGuardDone: () => project.guardDone,
}));
vi.mock('../src/ui.js', () => ({renderCurrentTimecode:vi.fn(), showToast: vi.fn(), openModal: vi.fn(), closeModal: vi.fn() }));
vi.mock('../src/history.js', () => ({
  recordHistory: vi.fn(),
  History: {
    beginPreview: vi.fn(() => {
      let active=true;
      const release=()=>{active=false;};
      release.isCurrent=()=>active;
      release.addTarget=vi.fn();
      return release;
    }),
  },
}));
vi.mock('../src/menus.js', () => ({ hideCtx: vi.fn(), showCueMenu: vi.fn() }));
vi.mock('../src/keyboard.js', () => ({ jklReset: vi.fn(), nudge: vi.fn() }));
vi.mock('../src/tcparse.js', () => ({ parseTimecodeInput: vi.fn(), setupTimecodeInput: vi.fn() }));
vi.mock('../src/subtitle-audit.js', async importOriginal => ({
  ...(await importOriginal()),
  analyzeSubtitles: () => ({
    overlapNums: [], multiNums: [], twoNums: [], blankNums: [], bNums: [], iNums: [], uNums: [],
    fontNums: [], posNums: [], trimNums: [], overLenNums: [], containsNums: [], dictionaryIssues: [],
    noTimeNums: [], consecutiveIdenticalNums: [], consecutiveIdenticalGroups: [],
  }),
}));
vi.mock('../src/subtitle-model.js', async importOriginal => ({
  ...(await importOriginal()),
  snapAllCuesToFrames: vi.fn(), swapAdjacentCues: vi.fn(), mergeAdjacentCues: vi.fn(),
  detectOverlaps: () => new Set(), sweepContainedCues: vi.fn(), addCue: vi.fn(), addCueRelative: vi.fn(),
  deleteSelectedCues: vi.fn(), deleteCue: vi.fn(), clearSelectedCuesTime: vi.fn(), shiftTextsDown: vi.fn(),
  shiftTextsUp: vi.fn(), sortCues: vi.fn(), copyCues: vi.fn(), pasteCues: vi.fn(), trimTrackSpaces: vi.fn(),
  trackLocked: (tk) => !!state?.State?.tracks?.[tk]?.locked,
  cueTrackLocked: (c) => !!state?.State?.tracks?.[c?.track || 0]?.locked,
  splitCue: vi.fn(),
}));
vi.mock('../src/subtitle-search.js', () => ({
  searchSelectAll: vi.fn(), txtHTML: value => String(value ?? ''), isSearchHit: () => false,
  getSearchCountText: () => '', searchUpdate: vi.fn(), searchNav: vi.fn(), searchReplace: vi.fn(),
  setSelectCueHandler: vi.fn(), getSelectCueHandler: vi.fn(), searchNext: vi.fn(), searchPrev: vi.fn(),
}));

const defaultStyle = {
  fontSize: 70, bold: false, italic: false, valign: 'bottom', align: 'center', vertical: false,
  color: '#ffffff', font: 'sans-serif', posX: 50, posY: 90, angle: 0, letterSpacing: 0,
  lineSpacing: 0, outlineColor: '#000000', outline: 2, shadow: 0, bgColor: '#000000',
  bgAlpha: 0, bgBox: false,
};
vi.mock('../src/substyle.js', async importOriginal => ({
  ...(await importOriginal()),
  effStyle: cue => ({ ...defaultStyle, ...(cue?.style || {}) }),
  getAllPresets: () => [], STYLE_DEFAULTS: defaultStyle, colorName: () => '',
  posToPx: style => ({ x: Math.round(style.posX), y: Math.round(style.posY) }), styleMatchesPreset: () => false,
}));
vi.mock('../src/time.js', () => ({
  secToEncore: value => String(value), snapTimeToFrame: value => value,
  encoreParts: () => ({ hh: 0, mm: 0, ss: 0, ff: 0 }), fmtClock: String,
  secToSRT: String, secToASS: String, getExactFps: value => value || 25,
}));
vi.mock('../src/timeline-edit-transaction.js', async importOriginal => ({
  ...(await importOriginal()),
  beginTimelineTrackEdit: vi.fn(),
  updateTimelineTrack: vi.fn(),
}));
vi.mock('../src/sequence.js', async importOriginal => ({
  Seq: { ...(await importOriginal()).Seq, active: vi.fn(() => false), byId: vi.fn(), neighborBounds: vi.fn(), clipEnd: vi.fn(), snapEdges: () => [] },
}));
vi.mock('../src/timeline-interaction-engine.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    timeToX: value => value * 80, xToTime: value => value / 80, snapTargets: () => [],
    snapVal: value => value, cueNeighborBounds: () => ({ prevEnd: -Infinity, nextStart: Infinity }),
  };
});
vi.mock('../src/subtitle-style-engine.js', () => ({ planCueStyleAssignment: ({ cue }) => ({ style: cue.style }) }));

function mount() {
  Element.prototype.scrollIntoView = vi.fn();
  document.body.innerHTML = `
    <video id="video"></video><div id="imageLayer"></div>
    <select id="listTrackSel"></select><span id="subCount"></span><input type="number" id="subJumpInput" min="1" step="1"><span id="stSel"></span>
    <div id="sublist"></div><div id="checkPanel"></div>
    <div id="tlScroll"><div id="tlSpacer"></div><div id="tlLayer"><canvas id="rulerCanvas"></canvas>
      <div id="tlVtracks"></div><div id="tlAtracks"></div>
      <div id="tlTracks">
        <div class="tl-track" data-track="0"><div class="cue-block" data-id="a"><i>A</i></div></div>
        <div class="tl-track" data-track="1"><div class="cue-block" data-id="b"><i>B</i></div></div>
      </div>
      <div id="tlPlayhead"></div><div id="tlInpoint"></div><div id="tlRubber"></div><div id="tlSnapGuide"></div>
    </div></div>
    <div id="tlGutterTracks"></div><div id="tlGutterVtracks"></div><div id="tlGutterAtracks"></div>`;
  document.getElementById('tlLayer').getBoundingClientRect = () => (
    { top: 0, left: 0, right: 1000, bottom: 400, width: 1000, height: 400 }
  );
}

function pressBlock(block, { ctrlKey = false, shiftKey = false, altKey = false } = {}) {
  block.dispatchEvent(new MouseEvent('mousedown', {
    bubbles: true, button: 0, detail: 1, clientX: 260, clientY: 120, ctrlKey, shiftKey, altKey,
  }));
}

function releaseBlock({ clientX = 260, clientY = 120, ctrlKey = false, shiftKey = false, altKey = false } = {}) {
  window.dispatchEvent(new MouseEvent('mouseup', {
    bubbles: true, button: 0, detail: 1, clientX, clientY, ctrlKey, shiftKey, altKey,
  }));
}

function clickBlock(block, options = {}) {
  pressBlock(block, options);
  releaseBlock(options);
}

function dragBlock(block, { dx = 80, dy = 0 } = {}) {
  pressBlock(block);
  window.dispatchEvent(new MouseEvent('mousemove', {
    bubbles: true, button: 0, detail: 1, clientX: 260 + dx, clientY: 120 + dy,
  }));
  releaseBlock({ clientX: 260 + dx, clientY: 120 + dy });
}

let state;
let subtitles;
let timelineRenderer;
let sequence;
let blockB;

function resetScenario() {
  Object.assign(state.State, {
    tracks: [{ name: 'T0', visible: true, locked: false }, { name: 'T1', visible: true, locked: false }],
    trackCount: 2,
    cues: [
      { id: 'a', text: 'A', start: 1, end: 2, track: 0, timed: true },
      { id: 'b', text: 'B', start: 3, end: 4, track: 1, timed: true },
    ],
    listTrack: 0, selectedId: null, selectedIds: [], activeTrackKind: 'sub', activeEdge: 'start',
    videoTracks: [{ name: 'V1', visible: true, locked: false }], clips: [],
    selectedClipId: null, selectedAudioClipId: null,
    duration: 10, fps: 25, dropFrame: false, pxPerSec: 80, viewStart: 0, overwriteMode: false,
  });
  subtitles.renderSubList();
  for(const block of document.querySelectorAll('.cue-block')) block.removeAttribute('style');
}

function makeCrossTrackSelection() {
  subtitles.selectCue('a');
  clickBlock(blockB, { ctrlKey: true });
  expect({
    listTrack: state.State.listTrack,
    selectedId: state.State.selectedId,
    selectedIds: [...state.State.selectedIds],
  }).toEqual({ listTrack: 0, selectedId: 'b', selectedIds: ['a', 'b'] });
}

beforeAll(async () => {
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.requestAnimationFrame = vi.fn(() => 1);
  globalThis.cancelAnimationFrame = vi.fn();
  mount();
  document.getElementById('tlScroll').getBoundingClientRect = () => (
    { top: 0, left: 0, right: 1000, bottom: 400, width: 1000, height: 400 }
  );
  state = await import('../src/state.js');
  subtitles = await import('../src/subtitles.js');
  timelineRenderer = await import('../src/timeline-renderer.js');
  sequence = await import('../src/sequence.js');
  blockB = document.querySelector('.cue-block[data-id="b"]');
});

beforeEach(() => {
  vi.clearAllMocks();
  mediaMocks.externalAudioList.length = 0;
  mediaMocks.externalAudioById.clear();
  project.guardDone = true;
  resetScenario();
  sequence.Seq.active.mockReturnValue(false);
  sequence.Seq.byId.mockReturnValue(null);
  sequence.Seq.clipEnd.mockImplementation(c => c.offset + (c.out - c.in));
});

it('未辨識句保留原編號並在列表顯示雙重無時間碼', () => {
  state.State.cues = [
    { id: 'line-1', text: '第一句', start: 1, end: 2, track: 0, timed: true },
    { id: 'line-2', text: '無法辨識句', start: 0, end: 0, track: 0, timed: false },
    { id: 'line-3', text: '第三句', start: 3, end: 4, track: 0, timed: true },
  ];

  subtitles.renderSubList();

  const rows = [...document.querySelectorAll('.sub-row')];
  expect(rows.map(row => row.querySelector('.idx').textContent)).toEqual(['1', '2', '3']);
  expect(rows.map(row => row.querySelector('.txt').textContent)).toEqual(['第一句', '無法辨識句', '第三句']);
  expect(rows[1].classList.contains('no-time')).toBe(true);
  expect(rows[1].querySelector('.times').textContent.replace(/\s+/g, ' ').trim())
    .toBe('--:--:--:-- → --:--:--:--');
});

it('字幕列表以淺綠 Enter 記號標出真正換行，但不把記號混進字幕文字或編輯器', async () => {
  state.State.cues = [
    { id: 'multi', text: '第一行\n第二行\n第三行', start: 1, end: 2, track: 0, timed: true },
    { id: 'single', text: '單行字幕', start: 3, end: 4, track: 0, timed: true },
  ];

  subtitles.renderSubList();

  const multiText = document.querySelector('.sub-row[data-id="multi"] .txt');
  const markers = [...multiText.querySelectorAll('.line-break-mark')];
  expect(markers).toHaveLength(2);
  expect(markers.map(marker => ({
    symbol: marker.dataset.symbol,
    label: marker.getAttribute('aria-label'),
    text: marker.textContent,
    followedByBreak: marker.nextElementSibling?.tagName === 'BR',
  }))).toEqual([
    { symbol: '↵', label: '換行', text: '', followedByBreak: true },
    { symbol: '↵', label: '換行', text: '', followedByBreak: true },
  ]);
  expect(multiText.textContent).toBe('第一行第二行第三行');
  expect(document.querySelector('.sub-row[data-id="single"] .line-break-mark')).toBeNull();

  multiText.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  await Promise.resolve();
  expect(multiText.contentEditable).toBe('true');
  expect(multiText.querySelector('.line-break-mark')).toBeNull();
  expect(multiText.querySelectorAll('br')).toHaveLength(2);
});

it('第一次點字幕會先顯示選取，再開啟專案儲存守衛', () => {
  project.guardDone = false;

  pressBlock(blockB);

  expect(project.ensureProjectSaved).toHaveBeenCalledOnce();
  expect({
    listTrack: state.State.listTrack,
    selectedId: state.State.selectedId,
    selectedIds: [...state.State.selectedIds],
  }).toEqual({ listTrack: 1, selectedId: 'b', selectedIds: ['b'] });
});

it('普通點跨軌多選中的字幕，會在 mouseup 切換列表並收斂成該句單選', () => {
  makeCrossTrackSelection();

  pressBlock(blockB);
  expect({
    listTrack: state.State.listTrack,
    selectedId: state.State.selectedId,
    selectedIds: [...state.State.selectedIds],
  }).toEqual({ listTrack: 0, selectedId: 'b', selectedIds: ['a', 'b'] });

  releaseBlock();

  expect({
    listTrack: state.State.listTrack,
    selectedId: state.State.selectedId,
    selectedIds: [...state.State.selectedIds],
    visibleRows: [...document.querySelectorAll('.sub-row')].map(row => ({
      id: row.dataset.id, yellow: row.classList.contains('sel'), primary: row.classList.contains('primary'),
    })),
  }).toEqual({
    listTrack: 1, selectedId: 'b', selectedIds: ['b'],
    visibleRows: [{ id: 'b', yellow: true, primary: true }],
  });
});

it('普通點已選字幕，仍會把該列捲入字幕列表可視範圍', () => {
  subtitles.selectCue('b');
  Element.prototype.scrollIntoView.mockClear();
  requestAnimationFrame.mockClear();

  clickBlock(blockB);

  const selectedRow = document.querySelector('.sub-row[data-id="b"]');
  expect({
    selectedId: state.State.selectedId,
    yellow: selectedRow.classList.contains('sel'),
    primary: selectedRow.classList.contains('primary'),
  }).toEqual({ selectedId: 'b', yellow: true, primary: true });
  expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  expect(Element.prototype.scrollIntoView.mock.instances).toContain(selectedRow);
  expect(requestAnimationFrame).toHaveBeenCalledOnce();

  const revealAfterLayout = requestAnimationFrame.mock.calls[0][0];
  Element.prototype.scrollIntoView.mockClear();
  revealAfterLayout();
  expect(Element.prototype.scrollIntoView.mock.instances).toContain(selectedRow);
});

it('後續 preventScroll 會取消同一句字幕尚未執行的延後揭示', () => {
  subtitles.selectCue('b');
  expect(requestAnimationFrame).toHaveBeenCalledOnce();
  const staleReveal = requestAnimationFrame.mock.calls[0][0];

  subtitles.selectCue('b', { preventScroll: true });
  Element.prototype.scrollIntoView.mockClear();
  staleReveal();

  expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
});

it('普通拖曳跨軌多選中的字幕，會保留群組並讓全部字幕一起移動', () => {
  makeCrossTrackSelection();

  dragBlock(blockB);

  expect({
    listTrack: state.State.listTrack,
    selectedId: state.State.selectedId,
    selectedIds: [...state.State.selectedIds],
    cues: state.State.cues.map(cue => ({
      id: cue.id, start: cue.start, end: cue.end, track: cue.track,
    })),
  }).toEqual({
    listTrack: 0,
    selectedId: 'b',
    selectedIds: ['a', 'b'],
    cues: [
      { id: 'a', start: 2, end: 3, track: 0 },
      { id: 'b', start: 4, end: 5, track: 1 },
    ],
  });
});

it('選取字幕時狀態列格式為「已選取 N 句 · [軌道名稱] - #編號」，含語言設定時於軌名與句數間顯示字幕語言 / 發音語言', () => {
  subtitles.selectCue('a');
  const stSel = document.getElementById('stSel');
  expect(stSel.textContent).toBe('已選取 1 句 · [T0] - #1');
  expect(stSel.innerHTML).toContain('<span class="sel-track-name">[T0]</span>');
  expect(stSel.innerHTML).toContain('<span class="sel-cue-idx">#1</span>');

  subtitles.selectCue('b');
  expect(stSel.textContent).toBe('已選取 1 句 · [T1] - #1');
  expect(stSel.innerHTML).toContain('<span class="sel-track-name">[T1]</span>');
  expect(stSel.innerHTML).toContain('<span class="sel-cue-idx">#1</span>');

  makeCrossTrackSelection();
  expect(stSel.textContent).toBe('已選取 2 句 · [T1] - #1');

  // 字幕軌具字幕語言與發音語言時，在 [軌道名稱] 與 #編號 之間顯示「繁中 / 英語」
  const origName = state.State.tracks[0].name;
  state.State.tracks[0].name = 'CH_英語-01';
  try {
    subtitles.selectCue('a');
    expect(stSel.textContent).toBe('已選取 1 句 · [CH_英語-01] - 繁中 / 英語 - #1');
    expect(stSel.querySelector('.sel-lang-sub')?.textContent).toBe('繁中');
    expect(stSel.querySelector('.sel-lang-sub')?.style.getPropertyValue('--lang-color')).toBe('#f59e0b');
    expect(stSel.querySelector('.sel-lang-aud')?.textContent).toBe('英語');
    expect(stSel.querySelector('.sel-lang-aud')?.style.getPropertyValue('--lang-color')).toBe('#38bdf8');
    expect(subtitles.formatSubSelectionText()).toBe('已選取 1 句 · [CH_英語-01] - 繁中 / 英語 - #1');

    state.State.tracks[0].name = 'CH_國語-01';
    subtitles.selectCue('a');
    expect(stSel.textContent).toBe('已選取 1 句 · [CH_國語-01] - 繁中 / 國語 - #1');
    expect(stSel.querySelector('.sel-lang-sub')?.style.getPropertyValue('--lang-color')).toBe('#f59e0b');
    expect(stSel.querySelector('.sel-lang-aud')?.style.getPropertyValue('--lang-color')).toBe('#f59e0b');
  } finally {
    state.State.tracks[0].name = origName;
  }
});


it('拖曳字幕時不可移入已鎖定的軌道', () => {
  state.State.tracks[1].locked = true;
  const blockA = document.querySelector('.cue-block[data-id="a"]');
  // 嘗試將 track 0 的 a 拖曳至 track 1（dy = 50px）
  dragBlock(blockA, { dx: 0, dy: 50 });
  const cueA = state.State.cues.find(c => c.id === 'a');
  expect(cueA.track).toBe(0); // 仍維持在 track 0，未被移入 track 1
});

it('moveSelectedToTrack 嘗試移動字幕至鎖定軌道時被擋下', async () => {
  const { moveSelectedToTrack } = await import('../src/timeline-renderer.js');
  state.State.tracks[1].locked = true;
  state.State.selectedId = 'a';
  state.State.selectedIds = ['a'];
  moveSelectedToTrack(1);
  const cueA = state.State.cues.find(c => c.id === 'a');
  expect(cueA.track).toBe(0);
});

it('鎖定字幕軌本身也不能被刪除', () => {
  state.State.tracks.push({ name: '鎖定空軌', visible: true, locked: true });
  state.State.trackCount = state.State.tracks.length;
  document.getElementById('rulerCanvas').getContext = () => ({
    save: vi.fn(), scale: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(),
    stroke: vi.fn(), fill: vi.fn(), fillText: vi.fn(), restore: vi.fn(),
  });

  timelineRenderer.removeTrack(2);

  expect(state.State.tracks.map(track => track.name)).toEqual(['T0', 'T1', '鎖定空軌']);
});

it('鎖定字幕軌不能進入文字交換模式或交換軌內內容', () => {
  state.State.tracks[1].locked = true;
  state.State.listTrack = 1;
  state.State.cues = [
    { id: 'b1', text: '第一句', start: 1, end: 2, track: 1, timed: true },
    { id: 'b2', text: '第二句', start: 3, end: 4, track: 1, timed: true },
  ];
  subtitles.renderSubList();

  subtitles.enterSwapMode('b1');
  document.querySelector('.sub-row[data-id="b2"] .txt').dispatchEvent(new MouseEvent('mousedown', {
    bubbles: true, button: 0,
  }));

  expect(state.State.cues.map(cue => cue.text)).toEqual(['第一句', '第二句']);
  expect(document.getElementById('sublist').classList.contains('swap-mode')).toBe(false);
});

it('鎖定影像軌的區塊左鍵點擊不改變既有字幕選取', () => {
  const lockedClip = {
    id: 'locked-video', name: '鎖定影片', offset: 0, in: 0, out: 2, dur: 2, vtrack: 1,
  };
  state.State.videoTracks = [
    { name: 'V1', visible: true, locked: false },
    { name: 'V2', visible: true, locked: true },
  ];
  state.State.clips = [lockedClip];
  subtitles.selectCue('a');
  sequence.Seq.active.mockReturnValue(true);
  sequence.Seq.byId.mockImplementation(id => state.State.clips.find(clip => clip.id === id) || null);
  document.getElementById('rulerCanvas').getContext = () => ({
    save: vi.fn(), scale: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(),
    stroke: vi.fn(), fill: vi.fn(), fillText: vi.fn(), restore: vi.fn(),
  });
  timelineRenderer.drawTimeline();

  const block = document.querySelector('.clip-block[data-clip-id="locked-video"]');
  expect(block).toBeTruthy();
  block.dispatchEvent(new MouseEvent('mousedown', {
    bubbles: true, cancelable: true, button: 0, detail: 1, clientX: 100, clientY: 100,
  }));

  expect({
    selectedId: state.State.selectedId,
    selectedIds: [...state.State.selectedIds],
    selectedClipId: state.State.selectedClipId,
    selectedAudioClipId: state.State.selectedAudioClipId,
  }).toEqual({ selectedId: 'a', selectedIds: ['a'], selectedClipId: null, selectedAudioClipId: null });
});

it('鎖定的影片來源音訊區塊左鍵點擊不改變既有字幕選取', () => {
  const lockedSource = {
    id: 'locked-linked-audio', name: '影片內音訊', type: 'video', audioSourceId: 'linked-source',
    offset: 0, in: 0, out: 2, dur: 2, vtrack: 0, locked: true, audioDetached: false,
  };
  state.State.clips = [lockedSource];
  subtitles.selectCue('b');
  sequence.Seq.byId.mockImplementation(id => state.State.clips.find(clip => clip.id === id) || null);
  document.getElementById('rulerCanvas').getContext = () => ({
    save: vi.fn(), scale: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(),
    stroke: vi.fn(), fill: vi.fn(), fillText: vi.fn(), restore: vi.fn(),
  });
  timelineRenderer.drawTimeline();

  const block = document.querySelector('.audio-clip-block[data-clip-id="locked-linked-audio"]');
  expect(block).toBeTruthy();
  block.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  block.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

  expect({
    selectedId: state.State.selectedId,
    selectedIds: [...state.State.selectedIds],
    selectedClipId: state.State.selectedClipId,
    selectedAudioClipId: state.State.selectedAudioClipId,
  }).toEqual({ selectedId: 'b', selectedIds: ['b'], selectedClipId: null, selectedAudioClipId: null });
});

it('鎖定音訊區塊的完整左鍵點擊不改變既有影片選取，也不冒泡成時間軸手勢', () => {
  const asset = {
    id: 'locked-audio', audioSourceId: 'locked-source', timelineLaneId: 'locked-lane',
    name: '鎖定音訊', offset: 0, in: 0, out: 2, duration: 2, locked: true
  };
  mediaMocks.externalAudioList.push(asset);
  mediaMocks.externalAudioById.set(asset.id, asset);
  state.setSelection({ kind: 'video', ids: 'current-video' });
  document.getElementById('rulerCanvas').getContext = () => ({
    save: vi.fn(), scale: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(),
    stroke: vi.fn(), fill: vi.fn(), fillText: vi.fn(), restore: vi.fn(),
  });
  timelineRenderer.drawTimeline();

  const block = document.querySelector('.external-audio-block[data-audio-asset-id="locked-audio"]');
  expect(block).toBeTruthy();
  block.setPointerCapture = vi.fn();
  let bubbled = 0;
  const onTimelineMouseDown = () => { bubbled += 1; };
  document.getElementById('tlScroll').addEventListener('mousedown', onTimelineMouseDown);

  block.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
  block.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  block.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

  expect(block.setPointerCapture).not.toHaveBeenCalled();
  expect({
    selectedId: state.State.selectedId,
    selectedIds: [...state.State.selectedIds],
    selectedClipId: state.State.selectedClipId,
    selectedAudioClipId: state.State.selectedAudioClipId,
  }).toEqual({ selectedId: null, selectedIds: [], selectedClipId: 'current-video', selectedAudioClipId: null });
  expect(bubbled).toBe(0);
  document.getElementById('tlScroll').removeEventListener('mousedown', onTimelineMouseDown);
});

it('字幕列樣式摘要依規格顯示醒目字級、上中下與左中右對齊底色，以及安全框比例 Y 座標與 X=50%／Y=80% 獨立紅字標示', () => {
  state.State.listTrack = 0;
  state.State.cues = [
    // 下對齊(綠) + 中對齊(綠) + X=50%(原樣) + 內部 posY=90(Y=80%＝黃框下緣→原樣)
    { id: 's-ok', text: '基準句', start: 0, end: 2, track: 0, timed: true, style: { fontSize: 80, valign: 'bottom', align: 'center', posX: 50, posY: 90 } },
    // 上對齊(紅) + 左對齊(紅) + X=25.5%(偏離→紅) + 內部 posY=10(Y=20%＝黃框上緣→偏離80%→紅)
    { id: 's-tl', text: '上左句', start: 2, end: 4, track: 0, timed: true, style: { fontSize: 96, valign: 'top', align: 'left', posX: 25.5, posY: 10 } },
    // 中對齊(藍) + 右對齊(藍) + X=50%(原樣) + 內部 posY=95(Y=90%＝白框下緣→偏離80%→紅)
    { id: 's-mr', text: '中右句', start: 4, end: 6, track: 0, timed: true, style: { fontSize: 80, valign: 'middle', align: 'right', posX: 50, posY: 95 } },
  ];
  subtitles.renderSubList();

  const inspect = id => {
    const row = document.querySelector(`.sub-row[data-id="${id}"]`);
    const aligns = [...row.querySelectorAll('.sty-align')];
    return {
      sizeVal: row.querySelector('.sty-size-val')?.textContent,
      vaText: aligns[0]?.textContent,
      vaClasses: [...(aligns[0]?.classList || [])],
      alText: aligns[1]?.textContent,
      alClasses: [...(aligns[1]?.classList || [])],
      coordText: row.querySelector('.sty-coord')?.textContent,
      xOff: row.querySelector('.coord-x')?.classList.contains('is-off'),
      yOff: row.querySelector('.coord-y')?.classList.contains('is-off'),
    };
  };

  expect(inspect('s-ok')).toEqual({
    sizeVal: '80',
    vaText: '下對齊',
    vaClasses: ['sty-align', 'align-green'],
    alText: '中對齊',
    alClasses: ['sty-align', 'align-green'],
    coordText: '座標(50%,80%)',
    xOff: false,
    yOff: false,
  });
  expect(inspect('s-tl')).toEqual({
    sizeVal: '96',
    vaText: '上對齊',
    vaClasses: ['sty-align', 'align-red'],
    alText: '左對齊',
    alClasses: ['sty-align', 'align-red'],
    coordText: '座標(25.5%,20%)',
    xOff: true,
    yOff: true,
  });
  expect(inspect('s-mr')).toEqual({
    sizeVal: '80',
    vaText: '中對齊',
    vaClasses: ['sty-align', 'align-blue'],
    alText: '右對齊',
    alClasses: ['sty-align', 'align-blue'],
    coordText: '座標(50%,90%)',
    xOff: false,
    yOff: true,
  });
});

it('在字幕列表中左鍵點選字幕會自動觸發 U 鍵定位（playhead:align），多選則不捲動時間軸', async () => {
  const { emit } = await import('../src/events.js');
  const { Media } = await import('../src/media.js');
  state.State.listTrack = 0;
  state.State.cues = [
    { id: 'cue-0', text: '第零句（含 0s）', start: 0, end: 3, track: 0, timed: true },
    { id: 'cue-1', text: '第一句（20s 起）', start: 20, end: 24, track: 0, timed: true },
  ];
  subtitles.renderSubList();

  // 1. 點擊 20s 的字幕：應先 seek 到 20s 並發出 playhead:align（而非僅 playhead:ensure）
  emit.mockClear();
  Media.seek.mockClear();
  document.querySelector('.sub-row[data-id="cue-1"] .txt')
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
  expect(Media.seek).toHaveBeenCalledWith(20);
  expect(emit).toHaveBeenCalledWith('playhead:align');
  expect(emit).not.toHaveBeenCalledWith('playhead:ensure');

  // 2. 點擊播放點已落於其中的字幕（0s 在 [0, 3) 內）：即使不再重送 seek，仍應發出 playhead:align 對齊時間軸
  emit.mockClear();
  Media.seek.mockClear();
  document.querySelector('.sub-row[data-id="cue-0"] .txt')
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
  expect(Media.seek).not.toHaveBeenCalled();
  expect(emit).toHaveBeenCalledWith('playhead:align');

  // 3. Ctrl 加選多句時，不應觸發 playhead:align
  emit.mockClear();
  document.querySelector('.sub-row[data-id="cue-1"] .txt')
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, ctrlKey: true }));
  expect(emit).not.toHaveBeenCalledWith('playhead:align');
});

it('標題列「到」輸入框輸入句號即自動選取對應字幕、同步 U 鍵定位並保留輸入焦點，Enter 夾限並結束輸入', async () => {
  const { emit } = await import('../src/events.js');
  const { Media } = await import('../src/media.js');
  const jumpInput = document.getElementById('subJumpInput');
  subtitles.bindSubtitleJumpInput(jumpInput);

  state.State.listTrack = 0;
  state.State.cues = Array.from({ length: 25 }, (_, i) => ({
    id: `j-${i + 1}`,
    text: `第 ${i + 1} 句`,
    start: (i + 1) * 3,
    end: (i + 1) * 3 + 2,
    track: 0,
    timed: true,
  }));
  subtitles.renderSubList();
  expect(jumpInput.disabled).toBe(false);
  expect(jumpInput.max).toBe('25');

  // 連續輸入 2 -> 25：每次輸入即選取對應句且不搶走焦點
  jumpInput.focus();
  emit.mockClear();
  Media.seek.mockClear();
  jumpInput.value = '2';
  jumpInput.dispatchEvent(new Event('input', { bubbles: true }));
  expect(state.State.selectedId).toBe('j-2');
  expect(document.activeElement).toBe(jumpInput);
  expect(Media.seek).toHaveBeenCalledWith(6);
  expect(emit).toHaveBeenCalledWith('playhead:align');

  emit.mockClear();
  Media.seek.mockClear();
  jumpInput.value = '25';
  jumpInput.dispatchEvent(new Event('input', { bubbles: true }));
  expect(state.State.selectedId).toBe('j-25');
  expect(document.activeElement).toBe(jumpInput);
  expect(Media.seek).toHaveBeenCalledWith(75);
  expect(emit).toHaveBeenCalledWith('playhead:align');

  // 超出總句數時標記 out-of-range，按 Enter 夾限到最後一句並結束聚焦
  jumpInput.value = '999';
  jumpInput.dispatchEvent(new Event('input', { bubbles: true }));
  expect(jumpInput.classList.contains('out-of-range')).toBe(true);
  jumpInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  expect(jumpInput.classList.contains('out-of-range')).toBe(false);
  expect(jumpInput.value).toBe('25');
  expect(state.State.selectedId).toBe('j-25');
  expect(document.activeElement).not.toBe(jumpInput);

  // 空軌道時自動停用並清空
  state.State.cues = [];
  subtitles.renderSubList();
  expect(jumpInput.disabled).toBe(true);
  expect(jumpInput.value).toBe('');
});
