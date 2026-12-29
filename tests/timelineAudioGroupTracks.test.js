// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

let State, normalizeAudioProject, registerAudioSource;
let Media, Wave, Timeline, AudioRoutingModel, History, UI;

beforeAll(async () => {
  document.body.innerHTML = new DOMParser().parseFromString(
    fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8'),
    'text/html'
  ).body.innerHTML;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => new Proxy(
    { measureText: () => ({ width: 1 }), createLinearGradient: () => ({ addColorStop() {} }) },
    { get: (target, key) => target[key] || (() => {}), set: (target, key, value) => ((target[key] = value), true) }
  );

  ({ State, normalizeAudioProject, registerAudioSource } = await import('../src/state.js'));
  ({ Media, Wave } = await import('../src/media.js'));
  ({ AudioRoutingModel } = await import('../src/audio-routing-engine.js'));
  ({ History } = await import('../src/history.js'));
  Timeline = await import('../src/timeline-renderer.js');
  UI = await import('../src/ui.js');

  const { on } = await import('../src/events.js');
  on('history:record', label => History.record(label));
  vi.spyOn(Media, 'seek').mockResolvedValue(true);

  for (const element of [document.getElementById('tlLayer'), document.getElementById('tlScroll')]) {
    element.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
    Object.defineProperty(element, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: 600 });
  }
});

function createBlankProject(busCount = 2) {
  const adapter = AudioRoutingModel.createProjectAdapter(
    normalizeAudioProject({ buses: [], sourceMaps: {}, exportLayout: { streams: [] } })
  );
  adapter.setBusCount(busCount);
  return adapter.current();
}

function setupEightChannelClip() {
  const clip = {
    id: 'clip-8ch',
    name: 'movie.mxf',
    path: 'C:/movie.mxf',
    audioSourceId: 'src-8ch',
    audioSrc: 'video',
    dur: 10,
    in: 0,
    out: 10,
    offset: 0,
    vtrack: 0,
    primary: true,
  };
  const channels = Array.from({ length: 8 }, (_, ch) => ({ sourceStream: 0, sourceChannel: ch }));
  const project = registerAudioSource(createBlankProject(8), 'src-8ch', channels);
  State.clips = [clip];
  State.audioProject = project;
  State.duration = 10;
  return { clip, project };
}

beforeEach(() => {
  UI.closeModal();
  Media.externalAudio.clear();
  Object.assign(State, {
    tracks: [{ name: 'CH', visible: true, locked: false }],
    trackCount: 1,
    cues: [],
    notes: [],
    externalAudioState: [],
    externalAudioEnd: 0,
    clips: [],
    videoTracks: [{ name: 'V1', visible: true, locked: false }],
    fps: 25,
    dropFrame: false,
    duration: 10,
    pxPerSec: 60,
    viewStart: 0,
    vtracksCollapsed: false,
    timelineTrackFilter: 'all',
    timelineLangTab: '',
    timelineSequences: [],
    activeSequenceId: 'seq1',
    audioProject: createBlankProject(2),
  });
  History.reset();
});

afterAll(() => {
  UI.closeModal();
  Media.externalAudio.clear();
});

describe('時間軸依音訊群組分軌渲染與控制（5.1FM + 2.0FM）', () => {
  it('素材設定 Ch 1–6 = 5.1FM-國語、Ch 7–8 = 2.0FM-國語 後，尚未同步專案前時間軸即分成兩條音頻軌道', () => {
    const { project } = setupEightChannelClip();
    const adapter = AudioRoutingModel.createProjectAdapter(project);
    adapter.setSourceGroups('src-8ch', [
      {
        id: 'sg-51', role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語',
        channels: [0, 1, 2, 3, 4, 5].map(c => ({ sourceStream: 0, sourceChannel: c })),
      },
      {
        id: 'sg-20', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語',
        channels: [6, 7].map(c => ({ sourceStream: 0, sourceChannel: c })),
      },
    ]);
    State.audioProject = adapter.current();

    Timeline.drawTimeline();

    const gutters = [...document.querySelectorAll('#tlGutterAtracks .agtrack-group')];
    const rows = [...document.querySelectorAll('#tlAtracks .audio-group-row')];
    const blocks = [...document.querySelectorAll('#tlAtracks .audio-clip-block')];

    expect(gutters).toHaveLength(2);
    expect(rows).toHaveLength(2);
    expect(blocks).toHaveLength(2);

    expect(gutters[0].dataset.audioTrackKind).toBe('source-group');
    expect(gutters[0].querySelector('.aggrp-name').textContent).toBe('5.1FM-國語');
    expect(gutters[0].querySelector('.aggrp-range').textContent).toBe('Ch 1–6');
    expect(gutters[1].querySelector('.aggrp-name').textContent).toBe('2.0FM-國語');
    expect(gutters[1].querySelector('.aggrp-range').textContent).toBe('Ch 7–8');

    expect(blocks[0].querySelector('.audio-clip-label').textContent).toBe('movie.mxf · 5.1FM-國語');
    expect(blocks[1].querySelector('.audio-clip-label').textContent).toBe('movie.mxf · 2.0FM-國語');

    // 展開第一軌（5.1FM-國語）只展開 6 個聲道，第二軌仍收合
    gutters[0].querySelector('.audio-expand-btn').click();
    let subRows = [...document.querySelectorAll('#tlGutterAtracks .agtrack-channel')];
    expect(subRows).toHaveLength(6);
    expect(subRows.map(el => el.querySelector('.agch-label').textContent)).toEqual([
      'Ch 1 · L', 'Ch 2 · R', 'Ch 3 · C', 'Ch 4 · LFE', 'Ch 5 · Ls', 'Ch 6 · Rs',
    ]);

    // 再展開第二軌（2.0FM-國語）額外展開 2 個聲道，合計 8 個子聲道列
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[1].querySelector('.audio-expand-btn').click();
    subRows = [...document.querySelectorAll('#tlGutterAtracks .agtrack-channel')];
    expect(subRows).toHaveLength(8);
    expect(subRows.slice(6).map(el => el.querySelector('.agch-label').textContent)).toEqual([
      'Ch 7 · L', 'Ch 8 · R',
    ]);

    // 收合恢復乾淨狀態
    document.querySelectorAll('#tlGutterAtracks .agtrack-group').forEach(g => g.querySelector('.audio-expand-btn').click());
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack-channel')).toHaveLength(0);
  });

  it('同步至專案音軌後，時間軸依專案群組顯示 A1–A6 (5.1FM-國語) 與 A7–A8 (2.0FM-國語)，支援監聽切換、M/S、逐軌展開與衍生降混去重', () => {
    const { project } = setupEightChannelClip();
    const adapter = AudioRoutingModel.createProjectAdapter(project);
    adapter.setSourceGroups('src-8ch', [
      {
        id: 'sg-51', role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語',
        channels: [0, 1, 2, 3, 4, 5].map(c => ({ sourceStream: 0, sourceChannel: c })),
      },
      {
        id: 'sg-20', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語',
        channels: [6, 7].map(c => ({ sourceStream: 0, sourceChannel: c })),
      },
    ]);
    const synced = adapter.syncSourceGroupsToProject('src-8ch', { mode: 'replace' });
    expect(synced.ok).toBe(true);
    State.audioProject = adapter.current();

    Timeline.drawTimeline();

    const gutters = [...document.querySelectorAll('#tlGutterAtracks .agtrack-group')];
    expect(gutters).toHaveLength(2);
    expect(gutters[0].dataset.audioTrackKind).toBe('group');
    expect(gutters[0].querySelector('.aggrp-name').textContent).toBe('5.1FM-國語');
    expect(gutters[0].querySelector('.aggrp-range').textContent).toBe('A1–A6');
    expect(gutters[1].querySelector('.aggrp-name').textContent).toBe('2.0FM-國語');
    expect(gutters[1].querySelector('.aggrp-range').textContent).toBe('A7–A8');

    const [g51, g20] = State.audioProject.exportLayout.streams;
    expect(gutters[0].querySelector('.aggrp-mon-dot').classList.contains('on')).toBe(true);
    expect(gutters[1].querySelector('.aggrp-mon-dot').classList.contains('on')).toBe(false);
    // 時間軸群組列頭僅保留左方藍色監聽開關與右方鎖頭，不放重複的 M/S 按鈕（混音 M/S 交由音量表）
    expect(document.querySelectorAll('#tlGutterAtracks .aggrp-mute')).toHaveLength(0);
    expect(document.querySelectorAll('#tlGutterAtracks .aggrp-solo')).toHaveLength(0);
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group .aggrp-lock')).toHaveLength(2);

    // 點擊第二軌監聽燈 → 切換監聽至 2.0FM-國語
    gutters[1].querySelector('.aggrp-mon-dot').click();
    expect(State.audioProject.monitor.mode).toBe('group');
    expect(State.audioProject.monitor.groupIds).toEqual([g20.id]);

    // Ctrl+點擊第一軌監聽燈 → 疊聽 2.0FM-國語 + 5.1FM-國語
    Timeline.drawTimeline();
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[0]
      .querySelector('.aggrp-mon-dot')
      .dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    expect(State.audioProject.monitor.groupIds).toEqual([g20.id, g51.id]);

    // 專案群組軌亦保留鎖頭可鎖定／解鎖來源素材
    Timeline.drawTimeline();
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[0].querySelector('.aggrp-lock').click();
    expect(State.clips[0].locked).toBe(true);
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[0].querySelector('.aggrp-lock').click();
    expect(State.clips[0].locked).toBe(false);

    // 展開第一軌（5.1FM-國語）→ 顯示 A1..A6 專案聲道並可單軌 M/S
    Timeline.drawTimeline();
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[0].querySelector('.audio-expand-btn').click();
    const subRows = [...document.querySelectorAll('#tlGutterAtracks .agtrack-channel')];
    expect(subRows).toHaveLength(6);
    expect(subRows.map(el => el.querySelector('.agch-label').textContent)).toEqual([
      'A1 · L', 'A2 · R', 'A3 · C', 'A4 · LFE', 'A5 · Ls', 'A6 · Rs',
    ]);
    subRows[2].querySelector('.agch-solo').click();
    expect(State.audioProject.buses[2].solo).toBe(true);

    // 清理展開狀態
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[0].querySelector('.audio-expand-btn').click();

    // 加入衍生降混（5.1 → 2.0，與 A1–A6 共軌）後，時間軸仍維持 2 條主群組軌，不重複長出假軌
    const adapter2 = AudioRoutingModel.createProjectAdapter(State.audioProject);
    adapter2.setStreams([
      ...State.audioProject.exportLayout.streams,
      {
        id: 'grp-downmix',
        role: '2.0FM',
        layout: 'stereoFrom51',
        language: 'cmn',
        name: '2.0FM-國語 (5.1 降混)',
        busIds: [...g51.busIds],
        derivedFrom: g51.id,
      },
    ]);
    State.audioProject = adapter2.current();
    Timeline.drawTimeline();
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(2);

    // 新增第 3 條空專案群組 2.0ME (A9–A10)：未配素材的空專案群組留由「專案音軌設定」管理，
    // 不在時間軸音軌列長出空軌或黃色專案配置鈕，避免與單檔藍色素材配線混淆
    const adapter3 = AudioRoutingModel.createProjectAdapter(State.audioProject);
    adapter3.setBusCount(10);
    const cur = adapter3.current();
    adapter3.setStreams([
      ...cur.exportLayout.streams,
      { id: 'grp-me', role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME', busIds: [cur.buses[8].id, cur.buses[9].id] },
    ]);
    State.audioProject = adapter3.current();
    Timeline.drawTimeline();
    const visibleGutters = [...document.querySelectorAll('#tlGutterAtracks .agtrack-group')];
    expect(visibleGutters).toHaveLength(2);
    expect(visibleGutters.every(g => g.querySelector('.audio-config-btn').classList.contains('is-source'))).toBe(true);
    expect(document.querySelectorAll('#tlGutterAtracks .audio-config-btn.is-project')).toHaveLength(0);
    expect(document.querySelectorAll('#tlAtracks .audio-group-empty-hint')).toHaveLength(0);
    expect(State.audioProject.exportLayout.streams.map(s => s.name)).toContain('2.0ME');
  });

  it('群組專用波形合成為 5.1FM 與 2.0FM 各自產出對應聲道範圍的包絡並維持快取參考穩定', () => {
    const { clip, project } = setupEightChannelClip();
    const adapter = AudioRoutingModel.createProjectAdapter(project);
    adapter.setSourceGroups('src-8ch', [
      {
        id: 'sg-51', role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語',
        channels: [0, 1, 2, 3, 4, 5].map(c => ({ sourceStream: 0, sourceChannel: c })),
      },
      {
        id: 'sg-20', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語',
        channels: [6, 7].map(c => ({ sourceStream: 0, sourceChannel: c })),
      },
    ]);
    adapter.syncSourceGroupsToProject('src-8ch', { mode: 'replace' });
    State.audioProject = adapter.current();

    const channels = Array.from({ length: 8 }, (_, ch) => ({
      sourceStream: 0,
      sourceChannel: ch,
      peaks: ch < 6
        ? Float32Array.of(-0.2, 0.2, -0.3, 0.25)
        : Float32Array.of(-0.85, 0.9, -0.75, 0.8),
    }));
    Wave.registerSourceWaveforms(clip, { mixPeaks: Float32Array.of(-0.5, 0.5, -0.5, 0.5), channels });
    try {
      const w51a = Wave.getSourceGroupWaveform(clip, [0, 1, 2, 3, 4, 5].map(c => ({ sourceStream: 0, sourceChannel: c })));
      const w51b = Wave.getSourceGroupWaveform(clip, [0, 1, 2, 3, 4, 5].map(c => ({ sourceStream: 0, sourceChannel: c })));
      const w20 = Wave.getSourceGroupWaveform(clip, [6, 7].map(c => ({ sourceStream: 0, sourceChannel: c })));

      expect(w51a.ready).toBe(true);
      expect(w51a.peaks).toBe(w51b.peaks); // 快取回傳同一 Float32Array 參考
      expect(Array.from(w51a.peaks).map(v => +v.toFixed(2))).toEqual([-0.2, 0.2, -0.3, 0.25]);
      expect(Array.from(w20.peaks).map(v => +v.toFixed(2))).toEqual([-0.85, 0.9, -0.75, 0.8]);

      Timeline.drawTimeline();
      const blocks = [...document.querySelectorAll('#tlAtracks .audio-clip-block')];
      expect(blocks).toHaveLength(2);
      expect(blocks[0].dataset.waveSelection).toMatch(/^group:/);
      expect(blocks[1].dataset.waveSelection).toMatch(/^group:/);
      expect(blocks[0].dataset.waveSelection).not.toBe(blocks[1].dataset.waveSelection);
    } finally {
      Wave.forgetSourceWaveforms(clip);
    }
  });

  it('單一群組一般立體聲素材仍維持單列素材顯示，不影響既有操作列', () => {
    const clip = {
      id: 'clip-2ch',
      name: 'stereo.mp4',
      path: 'C:/stereo.mp4',
      audioSourceId: 'src-2ch',
      audioSrc: 'video',
      dur: 8,
      in: 0,
      out: 8,
      offset: 0,
      vtrack: 0,
      primary: true,
    };
    const project = registerAudioSource(createBlankProject(2), 'src-2ch', [
      { sourceStream: 0, sourceChannel: 0 },
      { sourceStream: 0, sourceChannel: 1 },
    ]);
    State.clips = [clip];
    State.audioProject = project;
    State.duration = 8;

    Timeline.drawTimeline();
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(0);
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack.has-vocal-control')).toHaveLength(1);
    expect(document.querySelectorAll('#tlAtracks .audio-clip-block')).toHaveLength(1);
  });

  it('多語言時間軸分頁：切換語言同步篩選音軌（保留 M&E）與字幕軌、切換監聽、維持當下播放時間碼並定位字幕列表且不計入 History', async () => {
    const clip = {
      id: 'clip-multilang',
      name: 'Feature_24fps_20FM+20ME+20FM.mov',
      path: 'C:/Feature_24fps_20FM+20ME+20FM.mov',
      audioSourceId: 'src-multilang',
      audioSrc: 'video',
      dur: 3600,
      in: 0,
      out: 3600,
      offset: 0,
      vtrack: 0,
      primary: true,
    };
    const channels = Array.from({ length: 6 }, (_, ch) => ({ sourceStream: 0, sourceChannel: ch }));
    const project = registerAudioSource(createBlankProject(6), 'src-multilang', channels);
    const bid = idx => project.buses[idx].id;
    project.exportLayout = {
      streams: [
        { id: 'out-eng', name: '2.0FM-英語', role: '2.0FM', language: 'eng', layout: 'stereo', busIds: [bid(0), bid(1)] },
        { id: 'out-me', name: '2.0ME', role: '2.0ME', language: 'zxx', layout: 'stereo', busIds: [bid(2), bid(3)] },
        { id: 'out-cmn', name: '2.0FM-國語', role: '2.0FM', language: 'cmn', layout: 'stereo', busIds: [bid(4), bid(5)] },
      ],
    };
    project.monitor = { mode: 'all', groupIds: [], lfeEnabled: true, monoCheck: false, followSubtitleLanguage: true };

    State.fps = 24;
    State.duration = 3600;
    State.clips = [clip];
    State.audioProject = project;
    // 模擬先前對 CH_國語 按過「只看」，導致 CH_英語 visible 為 false
    State.tracks = [
      { name: 'CH_英語-01', visible: false, locked: false },
      { name: 'CH_英語-02', visible: false, locked: false },
      { name: 'CH_國語-01', visible: true, locked: false },
      { name: 'CH_國語-02', visible: true, locked: false },
    ];
    State.trackCount = 4;
    State.listTrack = 2;
    State.cues = [
      { id: 'eng-early', track: 0, start: 10, end: 14, timed: true, text: 'Early English' },
      { id: 'eng-at-42m', track: 0, start: 2530, end: 2535, timed: true, text: 'Welcome to Sometimes (42:12)' },
      { id: 'cmn-early', track: 2, start: 10, end: 14, timed: true, text: '前段國語' },
      { id: 'cmn-at-42m', track: 2, start: 2530, end: 2535, timed: true, text: '歡迎來到有時之國（42:12）' },
    ];
    History.reset();

    const playheadSec = 42 * 60 + 12 + 6 / 24; // 00:42:12:06
    const displaySpy = vi.spyOn(Media, 'displayTime').mockReturnValue(playheadSec);
    Media.seek.mockClear();

    Timeline.drawTimeline();
    const bar = document.getElementById('tlLangTabsBar');
    expect(bar.hidden).toBe(false);
    const tabs = [...document.querySelectorAll('#tlLangTabs button[role="tab"]')];
    expect(tabs.map(b => b.dataset.langTab)).toEqual(['', 'eng', 'cmn', 'zxx']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');

    // 點擊「英語」分頁：時間碼保持 00:42:12:06、不觸發 Media.seek、不改動 State.tracks[i].visible、不寫入 History
    tabs[1].click();
    expect(State.timelineLangTab).toBe('eng');
    expect(Media.seek).not.toHaveBeenCalled();
    expect(History.stack).toHaveLength(1);
    expect(State.tracks[0].visible).toBe(false);

    // 時間軸音軌僅顯示「英語」（M&E 獨立為專屬分頁，不再混入語音分頁）；字幕軌僅顯示 CH_英語-01/02 且自動預覽可見
    expect([...document.querySelectorAll('#tlGutterAtracks .agtrack-group .aggrp-name')].map(n => n.textContent)).toEqual([
      '2.0FM-英語',
    ]);
    expect([...document.querySelectorAll('#tlGutterTracks .tl-gtrack .gname')].map(n => n.textContent)).toEqual([
      'CH_英語-01',
      'CH_英語-02',
    ]);
    expect([...document.querySelectorAll('#tlGutterTracks .tl-gtrack')].every(el => !el.classList.contains('hidden-tk'))).toBe(true);

    // 監聽自動切換至 2.0FM-英語，字幕列表自動切換至 CH_英語-01 並選中 00:42:12:06 當下的對白句
    expect(State.audioProject.monitor.mode).toBe('group');
    expect(State.audioProject.monitor.groupIds).toEqual(['out-eng']);
    expect(State.listTrack).toBe(0);
    expect(State.selectedId).toBe('eng-at-42m');

    // 鍵盤 ArrowRight 切換至「國語」分頁：同樣保持 00:42:12:06，自動跳轉選中 42:12 的國語對白句並切換監聽
    const tablist = document.getElementById('tlLangTabs');
    tablist.querySelector('button[data-lang-tab="eng"]').focus();
    tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(State.timelineLangTab).toBe('cmn');
    expect([...document.querySelectorAll('#tlGutterAtracks .agtrack-group .aggrp-name')].map(n => n.textContent)).toEqual([
      '2.0FM-國語',
    ]);
    expect([...document.querySelectorAll('#tlGutterTracks .tl-gtrack .gname')].map(n => n.textContent)).toEqual([
      'CH_國語-01',
      'CH_國語-02',
    ]);
    expect(State.audioProject.monitor.groupIds).toEqual(['out-cmn']);
    expect(State.listTrack).toBe(2);
    expect(State.selectedId).toBe('cmn-at-42m');

    // 再按 ArrowRight 切換至「M&E」專屬分頁：只顯示 2.0ME 音軌、切換監聽至 out-me、無字幕軌時右上角字幕視窗清空不顯示對白
    tablist.querySelector('button[data-lang-tab="cmn"]').focus();
    tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(State.timelineLangTab).toBe('zxx');
    expect([...document.querySelectorAll('#tlGutterAtracks .agtrack-group .aggrp-name')].map(n => n.textContent)).toEqual([
      '2.0ME',
    ]);
    expect(document.querySelectorAll('#tlGutterTracks .tl-gtrack')).toHaveLength(0);
    expect(document.querySelectorAll('#sublist .sub-row')).toHaveLength(0);
    expect(document.getElementById('sublist').textContent).toContain('尚無字幕');
    expect(document.getElementById('subCount').textContent).toBe('無字幕軌');
    expect(State.selectedId).toBeNull();
    expect(State.audioProject.monitor.groupIds).toEqual(['out-me']);

    // 切回「全部」分頁：還原全部音軌／字幕軌與進分頁前的監聽狀態，時間碼仍維持 00:42:12:06
    Timeline.selectTimelineLanguageTab('');
    expect(State.timelineLangTab).toBe('');
    expect(State.audioProject.monitor.mode).toBe('all');
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(3);
    expect(document.querySelectorAll('#tlGutterTracks .tl-gtrack')).toHaveLength(4);
    expect(Media.displayTime()).toBe(playheadSec);

    displaySpy.mockRestore();
  });

  it('多版本序列分頁：可從現有語言或版本複製新分頁，獨立剪輯影片與修改字幕互不影響，切換自動對齊時間碼且支援專案存取', async () => {
    const { Project, isProjectDirty } = await import('../src/project.js');
    const clip = {
      id: 'clip-master',
      name: 'Master_24fps.mov',
      path: 'C:/Master_24fps.mov',
      proxyUrl: 'file:///C:/Master_proxy.mp4',
      peaks: new Float32Array([0.2, 0.5, -0.3, 0.6]),
      audioSourceId: 'src-master',
      audioSrc: 'video',
      dur: 3600,
      in: 0,
      out: 3600,
      offset: 0,
      vtrack: 0,
      primary: true,
    };
    const channels = Array.from({ length: 6 }, (_, ch) => ({ sourceStream: 0, sourceChannel: ch }));
    const project = registerAudioSource(createBlankProject(6), 'src-master', channels);
    const bid = idx => project.buses[idx].id;
    project.sourceMaps['src-master'].groups = [
      { id: 'sg-eng', name: '2.0FM-英語', role: '2.0FM', layout: 'stereo', language: 'eng', enabled: true, channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] },
      { id: 'sg-me', name: '2.0ME', role: '2.0ME', layout: 'stereo', language: 'zxx', enabled: true, channels: [{ sourceStream: 0, sourceChannel: 2 }, { sourceStream: 0, sourceChannel: 3 }] },
      { id: 'sg-cmn', name: '2.0FM-國語', role: '2.0FM', layout: 'stereo', language: 'cmn', enabled: true, channels: [{ sourceStream: 0, sourceChannel: 4 }, { sourceStream: 0, sourceChannel: 5 }] },
    ];
    project.exportLayout = {
      streams: [
        { id: 'out-eng', name: '2.0FM-英語', role: '2.0FM', language: 'eng', layout: 'stereo', busIds: [bid(0), bid(1)] },
        { id: 'out-me', name: '2.0ME', role: '2.0ME', language: 'zxx', layout: 'stereo', busIds: [bid(2), bid(3)] },
        { id: 'out-cmn', name: '2.0FM-國語', role: '2.0FM', language: 'cmn', layout: 'stereo', busIds: [bid(4), bid(5)] },
      ],
    };

    State.mediaName = 'Master_24fps.mov';
    State.mediaPath = 'C:/Master_24fps.mov';
    State.fps = 24;
    State.duration = 3600;
    State.clips = [clip];
    State.audioProject = project;
    State.tracks = [
      { name: 'CH_英語-01', visible: true, locked: false },
      { name: 'CH_國語-01', visible: true, locked: false },
    ];
    State.trackCount = 2;
    State.cues = [
      { id: 'm-eng-1', track: 0, start: 60, end: 66, timed: true, text: 'Original English Line' },
      { id: 'm-cmn-1', track: 1, start: 60, end: 66, timed: true, text: '原版國語台詞' },
    ];
    History.reset();

    let currentPlayhead = 64; // 00:01:04:00
    const displaySpy = vi.spyOn(Media, 'displayTime').mockImplementation(() => currentPlayhead);
    Media.seek.mockImplementation(async t => { currentPlayhead = t; return true; });

    Timeline.drawTimeline();
    expect([...document.querySelectorAll('#tlSeqTabs button[role="tab"]')].map(b => b.textContent)).toEqual(['主序列']);

    // 1. 從「英語」序列複製一份到新序列「英語修剪版」
    const engSeq = Timeline.createTimelineSequence({
      name: '英語修剪版',
      mode: 'lang:eng',
      onAfterSwitch: Timeline.afterSequenceWorkspaceChanged,
    });
    expect(engSeq.name).toBe('英語修剪版');
    expect(State.activeSequenceId).toBe(engSeq.id);
    expect(currentPlayhead).toBe(64);
    expect([...document.querySelectorAll('#tlSeqTabs button[role="tab"]')].map(b => b.textContent)).toEqual(['主序列', '英語修剪版']);

    // 新英語序列只保留英語字幕軌與英語音軌（M&E 與國語皆已排除）
    expect(State.tracks.map(t => t.name)).toEqual(['CH_英語-01']);
    expect(State.cues).toHaveLength(1);
    expect(State.cues[0].text).toBe('Original English Line');
    expect(State.audioProject.exportLayout.streams.map(s => s.name)).toEqual(['2.0FM-英語']);

    // 1b. 從主序列將「M&E」當作獨立語言序列放到新的序列「M&E序列」
    const meSeq = Timeline.createTimelineSequence({
      sourceSequenceId: 'seq1',
      mode: 'lang:zxx',
      onAfterSwitch: Timeline.afterSequenceWorkspaceChanged,
    });
    expect(meSeq.name).toBe('M&E序列');
    expect(State.activeSequenceId).toBe(meSeq.id);
    expect(State.audioProject.exportLayout.streams.map(s => s.name)).toEqual(['2.0ME']);
    expect(State.tracks).toEqual([]);
    expect(State.cues).toHaveLength(0);
    expect(document.querySelectorAll('#sublist .sub-row')).toHaveLength(0);
    expect(document.getElementById('sublist').textContent).toContain('尚無字幕');

    // 切回英語修剪版繼續編輯測試
    Timeline.switchTimelineSequence(engSeq.id, { onAfterSwitch: Timeline.afterSequenceWorkspaceChanged });

    // 2. 在「英語修剪版」中修剪影片長度為 120 秒並改寫字幕，驗證不影響「主時間軸」
    State.clips[0].out = 120;
    State.cues[0].text = 'Edited Trailer English Line';
    History.record('修剪英語版本');

    currentPlayhead = 90; // 00:01:30:00
    Timeline.switchTimelineSequence('seq1', { onAfterSwitch: Timeline.afterSequenceWorkspaceChanged });
    expect(State.activeSequenceId).toBe('seq1');
    expect(currentPlayhead).toBe(90); // 自動跳轉並保留 00:01:30:00 播放時間
    expect(State.clips[0].out).toBe(3600); // 主時間軸仍為完整 3600 秒未剪輯原片
    expect(State.tracks.map(t => t.name)).toEqual(['CH_英語-01', 'CH_國語-01']);
    expect(State.cues.find(c => c.track === 0).text).toBe('Original English Line');
    expect(State.cues[1].text).toBe('原版國語台詞');

    // 3. 建立「空白時間軸」再切回「主時間軸」，驗證影片波形 peaks 與 proxyUrl 快取不遺失
    const blankSeq = Timeline.createTimelineSequence({
      name: '空白測試版',
      mode: 'blank',
      onAfterSwitch: Timeline.afterSequenceWorkspaceChanged,
    });
    expect(State.clips).toHaveLength(0);
    Timeline.switchTimelineSequence('seq1', { onAfterSwitch: Timeline.afterSequenceWorkspaceChanged });
    expect(State.clips).toHaveLength(1);
    expect(State.clips[0].proxyUrl).toBe('file:///C:/Master_proxy.mp4');
    expect(State.clips[0].peaks).toBeInstanceOf(Float32Array);

    // 刪除空白版後建立乾淨存檔基準，驗證單純切換版本分頁不會讓乾淨專案變 dirty
    Timeline.deleteTimelineSequence(blankSeq.id, { onAfterSwitch: Timeline.afterSequenceWorkspaceChanged });
    Project.establishCleanBaseline();
    expect(isProjectDirty()).toBe(false);

    // 在 00:40:00:00（2400s）從主時間軸切到僅 120s 的「英語修剪版」，自動安全夾至片尾 120s，且不產生 dirty
    currentPlayhead = 2400;
    Timeline.switchTimelineSequence(engSeq.id, { onAfterSwitch: Timeline.afterSequenceWorkspaceChanged });
    expect(currentPlayhead).toBe(120);
    expect(State.clips[0].out).toBe(120);
    expect(State.cues[0].text).toBe('Edited Trailer English Line');
    expect(isProjectDirty()).toBe(false);

    // 一旦在「英語修剪版」修改內容，專案立即標記為 dirty
    State.cues[0].text = 'Edited Trailer v2';
    History.record('二修預告字幕');
    expect(isProjectDirty()).toBe(true);

    displaySpy.mockRestore();
    Media.seek.mockResolvedValue(true);
  });

  it('＋ 新序列直接建立空白序列、右鍵序列才顯示複製選項、刪除確認視窗無 [object Object]、切換不同素材序列時徹底替換音軌且同步右側語言分類', async () => {
    const { confirmDeleteTimelineSequence, showSequenceTabContextMenu } = await import('../src/timeline-sequences.js');
    // 準備多語 FTR 序列
    const ftrClip = {
      id: 'clip-ftr',
      name: 'Feature_FTR_24fps.mov',
      path: 'C:/Feature_FTR_24fps.mov',
      audioSourceId: 'src-ftr',
      audioSrc: 'video',
      dur: 600,
      in: 0,
      out: 600,
      offset: 0,
      vtrack: 0,
      primary: true,
    };
    const ftrCh = Array.from({ length: 4 }, (_, ch) => ({ sourceStream: 0, sourceChannel: ch }));
    const ftrProj = registerAudioSource(createBlankProject(4), 'src-ftr', ftrCh);
    ftrProj.exportLayout = {
      streams: [
        { id: 'ftr-eng', name: '2.0FM-英語', role: '2.0FM', language: 'eng', layout: 'stereo', busIds: [ftrProj.buses[0].id, ftrProj.buses[1].id] },
        { id: 'ftr-cmn', name: '2.0FM-國語', role: '2.0FM', language: 'cmn', layout: 'stereo', busIds: [ftrProj.buses[2].id, ftrProj.buses[3].id] },
      ],
    };
    State.mediaName = ftrClip.name;
    State.mediaPath = ftrClip.path;
    State.fps = 24;
    State.duration = 600;
    State.clips = [ftrClip];
    State.audioProject = ftrProj;
    State.tracks = [
      { name: 'CH_英語-01', visible: true, locked: false },
      { name: 'CH_國語-01', visible: true, locked: false },
    ];
    State.trackCount = 2;
    State.cues = [];
    History.reset();

    // 模擬 FTR 的 element 音軌
    const ftrEl = { pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), src: 'file:///ftr_ch0.m4a' };
    const ftrGain = { disconnect: vi.fn(), gain: { value: 1 } };
    Media.tracks = [
      Media.bindTrackRouting({ id: 'el0', kind: 'element', source: 'video', el: ftrEl, gain: ftrGain, muted: false, solo: false, volume: 1 }, ftrClip, ftrCh[0], 0),
    ];

    Timeline.drawTimeline();
    // 主序列右側語言分類顯示「全部 / 英語 / 國語」
    expect(document.getElementById('tlLangTabsBar').hidden).toBe(false);
    expect([...document.querySelectorAll('#tlLangTabs button[role="tab"]')].map(b => b.dataset.langTab)).toEqual(['', 'eng', 'cmn']);

    // 1. 點擊「＋ 新序列」按鈕直接建立空白序列（不跳出複製對話框）
    document.getElementById('btnAddTimelineSeq').click();
    expect(document.getElementById('modalBg')?.classList.contains('show')).toBe(false);
    expect(State.timelineSequences).toHaveLength(2);
    const blankId = State.activeSequenceId;
    expect(State.clips).toHaveLength(0);
    // 切到空白序列後：FTR 的舊 'video' 音軌必須被立即卸載，不可殘留播放；右側語言分類自動隱藏
    expect(Media.tracks.filter(t => (t.source || 'video') === 'video' && t.kind === 'element')).toHaveLength(0);
    expect(ftrEl.pause).toHaveBeenCalled();
    expect(document.getElementById('tlLangTabsBar').hidden).toBe(true);

    // 2. 在空白序列載入完全不同的素材 TLR.mp4（僅英語），取代 'video' 音軌
    const tlrClip = {
      id: 'clip-tlr',
      name: 'Trailer_TLR_2997.mp4',
      path: 'C:/Trailer_TLR_2997.mp4',
      audioSourceId: 'src-tlr',
      audioSrc: 'video',
      dur: 150,
      in: 0,
      out: 150,
      offset: 0,
      vtrack: 0,
      primary: true,
    };
    const tlrCh = Array.from({ length: 2 }, (_, ch) => ({ sourceStream: 0, sourceChannel: ch }));
    const tlrProj = registerAudioSource(createBlankProject(2), 'src-tlr', tlrCh);
    tlrProj.exportLayout = {
      streams: [
        { id: 'tlr-eng', name: '2.0FM-英語', role: '2.0FM', language: 'eng', layout: 'stereo', busIds: [tlrProj.buses[0].id, tlrProj.buses[1].id] },
      ],
    };
    State.mediaName = tlrClip.name;
    State.mediaPath = tlrClip.path;
    State.duration = 150;
    State.clips = [tlrClip];
    State.audioProject = tlrProj;
    State.tracks = [{ name: 'CH_英語-TLR', visible: true, locked: false }];
    State.trackCount = 1;
    const tlrEl = { pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), src: 'file:///tlr_ch0.m4a' };
    const tlrGain = { disconnect: vi.fn(), gain: { value: 1 } };
    Media.tracks = [
      Media.bindTrackRouting({ id: 'el0', kind: 'element', source: 'video', el: tlrEl, gain: tlrGain, muted: false, solo: false, volume: 1 }, tlrClip, tlrCh[0], 0),
    ];
    Media.activeClipId = tlrClip.id;
    Timeline.drawTimeline();
    // TLR 序列為單一英語：多序列模式下右側語言分類直接顯示目前序列的「英語」
    expect(document.getElementById('tlLangTabsBar').hidden).toBe(false);
    expect([...document.querySelectorAll('#tlLangTabs button[role="tab"]')].map(b => b.dataset.langTab)).toEqual(['eng']);

    // 3. 從 TLR 切回主序列（FTR）：必須立即卸載 TLR 的 'video' 音軌、切換 mediaPath 為 FTR、並透過 ensureClipRuntime 重建 FTR 音軌！
    const ensureSpy = vi.spyOn(Media, 'ensureClipRuntime').mockResolvedValue();
    try {
      Timeline.switchTimelineSequence('seq1', { onAfterSwitch: Timeline.afterSequenceWorkspaceChanged });
      expect(State.activeSequenceId).toBe('seq1');
      expect(State.mediaPath).toBe('C:/Feature_FTR_24fps.mov');
      expect(State.mediaName).toBe('Feature_FTR_24fps.mov');
      expect(tlrEl.pause).toHaveBeenCalled();
      expect(tlrGain.disconnect).toHaveBeenCalled();
      expect(Media.tracks.some(t => t.audioSourceId === 'src-tlr')).toBe(false);
      expect(ensureSpy).toHaveBeenCalledWith(expect.objectContaining({ path: 'C:/Feature_FTR_24fps.mov', audioSourceId: 'src-ftr' }));
      // 右側語言分類自動切回主序列的「全部 / 英語 / 國語」
      expect([...document.querySelectorAll('#tlLangTabs button[role="tab"]')].map(b => b.dataset.langTab)).toEqual(['', 'eng', 'cmn']);
    } finally {
      ensureSpy.mockRestore();
    }

    // 4. 在序列分頁上按右鍵：出現「複製…為新序列…」與「抽出語言」選項
    showSequenceTabContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 50 }, 'seq1', {
      onChanged: Timeline.afterSequenceWorkspaceChanged,
    });
    const ctxText = document.getElementById('ctxmenu')?.textContent || '';
    expect(ctxText).toContain('複製「主序列」為新序列');
    expect(ctxText).toContain('抽出「英語」建立新序列');

    // 5. 刪除序列確認視窗：標題與按鈕文字正確，絕不出現 [object Object]
    HTMLDialogElement.prototype.showModal = HTMLDialogElement.prototype.showModal || function () { this.open = true; };
    HTMLDialogElement.prototype.close = HTMLDialogElement.prototype.close || function () { this.open = false; };
    const delPromise = confirmDeleteTimelineSequence(blankId, { onDeleted: Timeline.afterSequenceWorkspaceChanged });
    const dlg = document.querySelector('dialog[data-confirmation-dialog]');
    expect(dlg).not.toBeNull();
    expect(dlg.querySelector('h2')?.textContent).not.toContain('[object Object]');
    expect(dlg.querySelector('h2')?.textContent).toContain('刪除序列');
    expect(dlg.querySelector('[data-approve]')?.textContent).toBe('刪除序列');
    dlg.querySelector('[data-approve]').click();
    const deleted = await delPromise;
    expect(deleted).toBe(true);
    expect(State.timelineSequences).toHaveLength(1);

    Media.tracks = [];
  });
});
