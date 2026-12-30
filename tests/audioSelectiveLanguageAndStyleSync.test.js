// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import audioGroups from '../shared/audio-groups.cjs';

const {
  SOURCE_GROUP_PRESETS,
  inferSourceGroupsFromMap,
  parseSourceGroupsFromFilename,
  groupAudioItemsByLanguage,
  shouldGroupAudioByLanguage,
  formatDistinctiveSourceName,
} = audioGroups;

let State, normalizeAudioProject, registerAudioSource, resetAudioProject;
let Media, Timeline, Mixer, AudioRouting, AudioRoutingModel, allocateIndependentExternalAudioTrack, History, UI, Subtitles, StylePanelController, createDeliveryAudioSpec;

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
    { get: (target, key) => target[key] || (() => {}), set: (target, key, value) => ((target[key] = value), true) },
  );

  ({ State, normalizeAudioProject, registerAudioSource, resetAudioProject } = await import('../src/state.js'));
  ({ Media } = await import('../src/media.js'));
  ({ AudioRoutingModel, allocateIndependentExternalAudioTrack } = await import('../src/audio-routing-engine.js'));
  ({ AudioRouting } = await import('../src/audio-routing.js'));
  ({ History } = await import('../src/history.js'));
  Timeline = await import('../src/timeline-renderer.js');
  Mixer = await import('../src/mixer.js');
  Subtitles = await import('../src/subtitles.js');
  ({ StylePanelController } = await import('../src/style-panel-controller.js'));
  ({ createDeliveryAudioSpec } = await import('../src/export-job-engine.js'));
  UI = await import('../src/ui.js');

  const { on } = await import('../src/events.js');
  on('history:record', label => History.record(label));
  vi.spyOn(Media, 'seek').mockResolvedValue(true);
  vi.spyOn(Media, 'applyGains').mockImplementation(() => {});

  for (const el of [document.getElementById('tlLayer'), document.getElementById('tlScroll')]) {
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600 });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 900 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 600 });
  }
});

beforeEach(() => {
  vi.useFakeTimers();
  UI.closeModal({ committed: true });
  Media.externalAudio.clear();
  resetAudioProject();
  Object.assign(State, {
    tracks: [{ name: 'CH_國語-01', visible: true, locked: false }],
    trackCount: 1,
    listTrack: 0,
    cues: [],
    notes: [],
    clips: [],
    externalAudioState: [],
    externalAudioEnd: 0,
    videoTracks: [{ name: 'V1', visible: true, locked: false }],
    fps: 24,
    dropFrame: false,
    duration: 20,
    pxPerSec: 40,
    viewStart: 0,
    vtracksCollapsed: false,
    timelineTrackFilter: 'all',
    subtitleGroupCollapsed: {},
    audioLanguageCollapsed: {},
    selectedId: null,
    selectedIds: [],
    presetEdit: null,
  });
  document.getElementById('mixerPanel')?.classList.remove('show');
  History.reset();
});

afterAll(() => {
  vi.useRealTimers();
  UI.closeModal({ committed: true });
  Media.externalAudio.clear();
});

const modalBtn = label => [...document.querySelectorAll('#modalFoot button')].find(el => el.textContent === label);

describe('16 軌 20FM+20ME+51FM+51ME 自動辨識與選擇性配置（僅配 20FM + 51FM）', () => {
  it('從檔名自動解析 20FM+20ME+51FM+51ME 為 4 組，不再誤判單一 16 軌串流為 Ch 1-8 7.1FM', () => {
    const ch16 = Array.from({ length: 16 }, (_, i) => ({
      sourceStream: 0, sourceChannel: i, enabled: true, gain: 1, busIds: [],
    }));
    const sourceMap = {
      channels: ch16,
      streams: [{ sourceStream: 0, channels: 16, lang: 'eng' }],
    };

    const parsed = inferSourceGroupsFromMap(sourceMap, {
      sourceName: 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
    });
    expect(parsed.map(g => [g.role, g.layout, g.language || '', g.channels.length, g.channels[0].sourceChannel])).toEqual([
      ['2.0FM', 'stereo', '', 2, 0],
      ['2.0ME', 'stereo', 'zxx', 2, 2],
      ['5.1FM', '5.1', '', 6, 4],
      ['5.1ME', '5.1', 'zxx', 6, 10],
    ]);

    // 沒有檔名規格提示的單一 16 軌 packed stream 不得截斷成 8 軌 7.1FM
    const unhinted = inferSourceGroupsFromMap(sourceMap, { sourceName: 'master_16ch.mov' });
    expect(unhinted).toEqual([]);

    // 內建 16 軌範本已涵蓋 2.0FM + 2.0ME + 5.1FM + 5.1ME
    expect(SOURCE_GROUP_PRESETS.some(p => p.id === 'src-16-20fm-20me-51fm-51me' && p.count === 16)).toBe(true);
    expect(parseSourceGroupsFromFilename('V_拼桌_FTR_24FPS_51FM+20FM_30P.mxf', ch16.slice(0, 8))?.map(g => g.role)).toEqual([
      '5.1FM', '2.0FM',
    ]);
  });

  it('可僅勾選 20FM + 51FM 配置為 8 軌專案，保留 20ME + 51ME 暫不配置並於日後一鍵追加 20ME', () => {
    const ch16 = Array.from({ length: 16 }, (_, i) => ({ sourceStream: 0, sourceChannel: i }));
    State.clips = [{
      id: 'land-clip',
      name: 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
      path: 'C:/The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
      audioSourceId: 'land',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    State.audioProject = registerAudioSource(
      normalizeAudioProject({ buses: [], sourceMaps: {}, exportLayout: { streams: [] } }),
      'land',
      ch16,
      { streams: [{ sourceStream: 0, channels: 16, lang: 'eng' }] },
    );

    AudioRouting.openForClip('land-clip');
    vi.runAllTimers();

    // 自動拆出 4 組，點「僅勾選 FM」後 2.0ME 與 5.1ME 變為暫不配置
    let rows = [...document.querySelectorAll('.audio-src-grp-table tbody tr[data-sg-index]')];
    expect(rows).toHaveLength(4);
    document.getElementById('audioSgSelectFmOnly').click();
    vi.runAllTimers();

    rows = [...document.querySelectorAll('.audio-src-grp-table tbody tr[data-sg-index]')];
    expect(rows.map(r => r.querySelector('.audio-sg-enable').checked)).toEqual([true, false, true, false]);
    expect(rows[1].classList.contains('is-skipped')).toBe(true);
    expect(rows[3].classList.contains('is-skipped')).toBe(true);

    // 套用已勾選至專案 → 只建立 2 組共 8 軌（不建立 16 軌，不產生多餘未編組空軌）
    document.getElementById('audioSyncSourceGroupsToProject').click();
    vi.runAllTimers();
    modalBtn('儲存配線').click();
    vi.runAllTimers();

    expect(State.audioProject.buses).toHaveLength(8);
    expect(State.audioProject.exportLayout.streams.map(s => [s.name, s.role, s.language || '', s.busIds.length])).toEqual([
      ['2.0FM', '2.0FM', '', 2],
      ['5.1FM', '5.1FM', '', 6],
    ]);

    // Ch 1-2 -> A1-A2，Ch 3-4 (2.0ME) 未配線，Ch 5-10 -> A3-A8，Ch 11-16 (5.1ME) 未配線
    const map = State.audioProject.sourceMaps.land;
    expect(map.channels[0].busIds).toEqual([State.audioProject.buses[0].id]);
    expect(map.channels[1].busIds).toEqual([State.audioProject.buses[1].id]);
    expect(map.channels[2].busIds).toEqual([]);
    expect(map.channels[3].busIds).toEqual([]);
    expect(map.channels[4].busIds).toEqual([State.audioProject.buses[2].id]);
    expect(map.channels[9].busIds).toEqual([State.audioProject.buses[7].id]);
    expect(map.channels[10].busIds).toEqual([]);
    expect(map.channels[15].busIds).toEqual([]);

    // 4 組素材定義仍完整保留，其中 2.0ME / 5.1ME 標記 enabled: false
    expect(map.groups.map(g => [g.role, g.enabled !== false])).toEqual([
      ['2.0FM', true],
      ['2.0ME', false],
      ['5.1FM', true],
      ['5.1ME', false],
    ]);

    // 刻意標記暫不配置的 ME 聲道不會讓混音器誤報「未配置素材」
    document.getElementById('mixerPanel').classList.add('show');
    Mixer.renderMixer();
    expect(document.getElementById('mixerUnroutedBar').hidden).toBe(true);

    // 日後回來決定再啟用 2.0ME：勾選 2.0ME 後點「追加至專案後方」，只追加 2.0ME（A9-A10），不重複建立 2.0FM / 5.1FM
    AudioRouting.openForClip('land-clip');
    vi.runAllTimers();
    const me20Chk = document.querySelectorAll('.audio-src-grp-table tbody tr[data-sg-index]')[1].querySelector('.audio-sg-enable');
    me20Chk.checked = true;
    me20Chk.dispatchEvent(new Event('change'));
    vi.runAllTimers();

    document.getElementById('audioAppendSourceGroupsToProject').click();
    vi.runAllTimers();
    modalBtn('儲存配線').click();
    vi.runAllTimers();

    expect(State.audioProject.buses).toHaveLength(10);
    expect(State.audioProject.exportLayout.streams.map(s => [s.role, s.busIds.length])).toEqual([
      ['2.0FM', 2],
      ['5.1FM', 6],
      ['2.0ME', 2],
    ]);
    expect(State.audioProject.sourceMaps.land.channels[2].busIds).toEqual([State.audioProject.buses[8].id]);
    expect(State.audioProject.sourceMaps.land.channels[3].busIds).toEqual([State.audioProject.buses[9].id]);
    expect(State.audioProject.sourceMaps.land.channels[10].busIds).toEqual([]);
  });
});

describe('依發音語言分組（時間軸／音量表／專案音軌設定）與未配線素材提示', () => {
  function setupBilingualProject() {
    const buses = Array.from({ length: 16 }, (_, i) => ({
      id: `b${i + 1}`, name: `A${i + 1}`, muted: false, solo: false, volume: 1,
    }));
    State.clips = [{
      id: 'main-video',
      name: 'The Land of Sometimes_FTR_24fps_ENG.mov',
      path: 'C:/eng.mov',
      audioSourceId: 'src-eng',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    Media.externalAudio.add({
      id: 'external:src-cmn',
      audioSourceId: 'src-cmn',
      audioSrc: 'ext-src-cmn',
      name: 'The Land of Sometimes_FTR_24fps_CMN.wav',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    });
    State.audioProject = normalizeAudioProject({
      mode: 'manual',
      buses,
      sourceMaps: {
        'src-eng': {
          channels: Array.from({ length: 8 }, (_, ch) => ({
            sourceStream: 0, sourceChannel: ch, enabled: true, gain: 1, busIds: [buses[ch].id],
          })),
        },
        'src-cmn': {
          channels: Array.from({ length: 8 }, (_, ch) => ({
            sourceStream: 0, sourceChannel: ch, enabled: true, gain: 1, busIds: [buses[8 + ch].id],
          })),
        },
      },
      exportLayout: {
        streams: [
          { id: 'g-eng-20', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['b1', 'b2'] },
          { id: 'g-cmn-20', role: '2.0FM', language: 'cmn', layout: 'stereo', name: '2.0FM-國語', busIds: ['b9', 'b10'] },
          { id: 'g-eng-51', role: '5.1FM', language: 'eng', layout: '5.1', name: '5.1FM-英語', busIds: ['b3', 'b4', 'b5', 'b6', 'b7', 'b8'] },
          { id: 'g-cmn-51', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b11', 'b12', 'b13', 'b14', 'b15', 'b16'] },
        ],
      },
    });
  }

  it('時間軸與音量表自動依發音語言分組並顯示全部 16 軌，支援語言摺疊與一鍵監聽', () => {
    setupBilingualProject();

    expect(shouldGroupAudioByLanguage(State.audioProject.exportLayout.streams)).toBe(true);
    expect(groupAudioItemsByLanguage(State.audioProject.exportLayout.streams).map(b => [b.label, b.items.length, b.channelCount])).toEqual([
      ['英語', 2, 8],
      ['國語', 2, 8],
    ]);

    // 1. 時間軸呈現 2 個發音語言分組標頭（英語、國語）與 4 條音軌群組
    Timeline.drawTimeline();
    const langHeads = [...document.querySelectorAll('#tlGutterAtracks .tl-audlang-head')];
    expect(langHeads.map(el => el.querySelector('.tl-audlang-name').textContent)).toEqual(['英語', '國語']);
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(4);

    // 摺疊英語分組 → 僅隱藏英語的 2 組，且不讓英語素材誤掉到未配置區
    langHeads[0].querySelector('.tl-audlang-toggle').click();
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(2);
    expect(document.querySelectorAll('#tlGutterAtracks .agtrack.has-vocal-control')).toHaveLength(0);
    expect(document.querySelector('#tlAtracks .tl-audlang-lane-summary').textContent).toContain('英語');

    // 展開回原狀：語言標頭不重複放「監聽」按鈕，改由各群組軌頭監聽圓點切換監聽
    document.querySelectorAll('#tlGutterAtracks .tl-audlang-head')[0].querySelector('.tl-audlang-toggle').click();
    expect(document.querySelector('#tlGutterAtracks .tl-audlang-mon')).toBeNull();
    document.querySelector('#tlGutterAtracks .agtrack-group[data-audio-group-id="g-cmn-20"] .aggrp-mon-dot').click();
    expect(State.audioProject.monitor.groupIds).toEqual(['g-cmn-20']);

    // 2. 音量表顯示全部 16 軌並以發音語言分組（英語 8 軌 + 國語 8 軌）
    document.getElementById('mixerPanel').classList.add('show');
    Mixer.renderMixer();
    expect(document.getElementById('mixerTrackCountBadge').textContent).toBe('16 軌');
    expect(document.querySelectorAll('#mixerStrips .mx-strip')).toHaveLength(16);
    const clusters = [...document.querySelectorAll('#mixerStrips .mx-lang-cluster')];
    expect(clusters.map(c => c.querySelector('.mx-lang-title').textContent)).toEqual(['英語', '國語']);
    expect(document.querySelectorAll('#mixerMonitorBar .mx-mon-lang-grp')).toHaveLength(2);

    // 3. 主專案音軌設定支援一鍵「依語言分組排列」
    AudioRouting.openOutputSettings();
    vi.runAllTimers();
    expect(document.querySelector('.audio-project-lang-bar')).not.toBeNull();
    document.getElementById('audioOutputGroupByLang').click();
    vi.runAllTimers();
    modalBtn('儲存輸出設定').click();
    vi.runAllTimers();
    expect(State.audioProject.exportLayout.streams.map(s => s.id)).toEqual([
      'g-eng-20', 'g-eng-51', 'g-cmn-20', 'g-cmn-51',
    ]);
  });

  it('當時間軸存在尚未配線至專案音軌的素材（如 S2 16ch 未配置）時，音量表底部明確列出並提供配置入口', () => {
    const buses = [
      { id: 'b1', name: 'A1', muted: false, solo: false, volume: 1 },
      { id: 'b2', name: 'A2', muted: false, solo: false, volume: 1 },
    ];
    State.clips = [{
      id: 'clip-unrouted',
      name: 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
      path: 'C:/land.mov',
      audioSourceId: 'src-unrouted',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    State.audioProject = normalizeAudioProject({
      mode: 'manual',
      buses,
      sourceMaps: {
        'src-unrouted': {
          channels: Array.from({ length: 16 }, (_, ch) => ({
            sourceStream: 0, sourceChannel: ch, enabled: false, gain: 1, busIds: [],
          })),
        },
      },
      exportLayout: {
        streams: [{ id: 'out1', role: '2.0FM', layout: 'stereo', name: '2.0-FM', busIds: ['b1', 'b2'] }],
      },
    });

    document.getElementById('mixerPanel').classList.add('show');
    Mixer.renderMixer();
    const unroutedBar = document.getElementById('mixerUnroutedBar');
    expect(unroutedBar.hidden).toBe(false);
    expect(unroutedBar.textContent).toContain('16 聲道未配置');
    expect(unroutedBar.querySelector('.mx-unrouted-cfg')).not.toBeNull();
  });

  it('貼合實務專案（16ch 20FM+20ME+51FM+51ME.mov ＋ 英語 20FM.wav ＋ 國語 20FM.wav 共用 A1–A2）：檔名依詞彙切齊、時間軸依發音語言分組且不擅自展開未配置 ME、音量表可一鍵獨立建軌', () => {
    const n1 = 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov';
    const n2 = 'The Land of Sometimes_FTR_24fps_20FM.wav';
    const n3 = 'The Land of Sometimes_FTR_24fps_20FM_國語.wav';
    expect([n1, n2, n3].map(n => formatDistinctiveSourceName(n, [n1, n2, n3], { maxLen: 26 }))).toEqual([
      '…20FM+20ME+51FM+51ME.mov',
      '…20FM.wav',
      '…20FM_國語.wav',
    ]);

    const buses = [
      { id: 'ab1', name: 'A1', muted: false, solo: false, volume: 1 },
      { id: 'ab2', name: 'A2', muted: false, solo: false, volume: 1 },
    ];
    State.clips = [{
      id: 'clip-land',
      name: n1,
      path: `C:/${n1}`,
      audioSourceId: 'asset-mov',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    const extEng = {
      id: 'ext-eng',
      kind: 'external-audio',
      name: n2,
      audioSourceId: 'asset-eng',
      audioSrc: 'external:ext-eng',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extCmn = {
      id: 'ext-cmn',
      kind: 'external-audio',
      name: n3,
      audioSourceId: 'asset-cmn',
      audioSrc: 'external:ext-cmn',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue([extEng, extCmn]);
    try {
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses,
        sourceMaps: {
          'asset-mov': {
            channels: Array.from({ length: 16 }, (_, ch) => ({
              sourceStream: 0, sourceChannel: ch, enabled: false, gain: 1, busIds: [],
            })),
            streams: [{ sourceStream: 0, channels: 16, lang: 'eng' }],
          },
          'asset-eng': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{
              id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語',
              channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
            }],
          },
          'asset-cmn': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{
              id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語',
              channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
            }],
          },
        },
        exportLayout: {
          streams: [{ id: 'delivery-2-fm-1', layout: 'stereo', name: '2.0-FM', busIds: ['ab1', 'ab2'] }],
        },
      });

      // 1. 時間軸：不擅自把尚未配置的 16ch 拆出 20ME/51ME，也不把未配置新素材誤標為英語，依已設定的發音語言分成「英語」與「國語」，未配置素材列於下方且不產生未指定語言標題
      Timeline.drawTimeline();
      const langHeads = [...document.querySelectorAll('#tlGutterAtracks .tl-audlang-head .tl-audlang-name')].map(el => el.textContent);
      expect(langHeads).toEqual(['英語', '國語']);
      expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(0);
      const flatNames = [...document.querySelectorAll('#tlGutterAtracks .agtrack.has-vocal-control .aname')].map(el => el.textContent);
      expect(flatNames).toEqual(['…20FM.wav', '…20FM_國語.wav', '…20FM+20ME+51FM+51ME.mov']);
      const statusTexts = [...document.querySelectorAll('#tlGutterAtracks .audio-src-status')].map(el => el.textContent);
      expect(statusTexts).toEqual(['A1–A2', 'A1–A2', '16ch 未配置']);

      // 2. 音量表：同時揭露「16 聲道未配置」與「…20FM_國語.wav 與 …20FM.wav 共用 A1–A2」
      document.getElementById('mixerPanel').classList.add('show');
      Mixer.renderMixer();
      const bar = document.getElementById('mixerUnroutedBar');
      expect(bar.hidden).toBe(false);
      expect(bar.textContent).toContain('16 聲道未配置');
      expect(bar.textContent).toContain('與 …20FM.wav 共用 A1–A2');

      // 3. 點擊「獨立建軌」：自動於 A3–A4 建立 2.0FM-國語 並將原 A1–A2 標明 2.0FM-英語，混音器立即呈現 4 軌雙語分組
      const splitBtn = bar.querySelector('.mx-unrouted-split');
      expect(splitBtn).not.toBeNull();
      splitBtn.click();

      expect(State.audioProject.buses).toHaveLength(4);
      expect(State.audioProject.exportLayout.streams.map(s => [s.name, s.language, s.busIds.length])).toEqual([
        ['2.0FM-英語', 'eng', 2],
        ['2.0FM-國語', 'cmn', 2],
      ]);
      expect(document.querySelectorAll('#mixerStrips .mx-strip')).toHaveLength(4);
      expect([...document.querySelectorAll('#mixerStrips .mx-lang-cluster .mx-lang-title')].map(el => el.textContent)).toEqual(['英語', '國語']);
      expect(document.querySelector('#mixerUnroutedBar .mx-stacked-item')).toBeNull();
    } finally {
      extSpy.mockRestore();
    }
  });

  it('使用者在步驟 1 勾選 20FM + 51FM 後直接按「儲存配線」（免另點同步鈕）即自動建立專案音軌，且步驟 2 預設摺疊不滿頁顯示不輸出；混有多組與單組外掛音檔時時間軸跨來源統一依英語／國語分組', () => {
    const n1 = 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov';
    const n2 = 'The Land of Sometimes_FTR_24fps_20FM.wav';
    const n3 = 'The Land of Sometimes_FTR_24fps_20FM_國語.wav';
    State.clips = [{
      id: 'clip-land',
      name: n1,
      path: `C:/${n1}`,
      audioSourceId: 'asset-mov',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    const extEng = {
      id: 'ext-eng',
      kind: 'external-audio',
      name: n2,
      audioSourceId: 'asset-eng',
      audioSrc: 'external:ext-eng',
      offset: 0, in: 0, out: 20, duration: 20, enabled: false,
    };
    const extCmn = {
      id: 'ext-cmn',
      kind: 'external-audio',
      name: n3,
      audioSourceId: 'asset-cmn',
      audioSrc: 'external:ext-cmn',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue([extEng, extCmn]);
    try {
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses: [
          { id: 'ab1', name: 'A1', muted: false, solo: false, volume: 1 },
          { id: 'ab2', name: 'A2', muted: false, solo: false, volume: 1 },
        ],
        sourceMaps: {
          'asset-mov': {
            channels: Array.from({ length: 16 }, (_, ch) => ({
              sourceStream: 0, sourceChannel: ch, enabled: false, gain: 1, busIds: [],
            })),
            streams: [{ sourceStream: 0, channels: 16, lang: 'eng' }],
            groups: [
              { id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] },
              { id: 'sg-2', role: '2.0ME', layout: 'stereo', language: 'zxx', enabled: false, name: '2.0ME', channels: [{ sourceStream: 0, sourceChannel: 2 }, { sourceStream: 0, sourceChannel: 3 }] },
              { id: 'sg-3', role: '5.1FM', layout: '5.1', language: 'eng', name: '5.1FM-英語', channels: [4, 5, 6, 7, 8, 9].map(c => ({ sourceStream: 0, sourceChannel: c })) },
              { id: 'sg-4', role: '5.1ME', layout: '5.1', language: 'zxx', enabled: false, name: '5.1ME', channels: [10, 11, 12, 13, 14, 15].map(c => ({ sourceStream: 0, sourceChannel: c })) },
            ],
          },
          'asset-eng': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{ id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] }],
          },
          'asset-cmn': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{ id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] }],
          },
        },
        exportLayout: {
          streams: [{ id: 'delivery-2-fm-1', layout: 'stereo', name: '2.0-FM', busIds: ['ab1', 'ab2'] }],
        },
      });

      // 1. 混有「2 組 source-group (英語)」＋「單組英語 WAV」＋「單組國語 WAV」時，時間軸統一分成「英語 (3 項)」與「國語 (1 項)」，絕無孤立外漏軌
      Timeline.drawTimeline();
      const children = [...document.querySelectorAll('#tlGutterAtracks > *')];
      const outline = children.map(el => {
        if (el.classList.contains('tl-audlang-head')) return `HEAD:${el.querySelector('.tl-audlang-name').textContent}`;
        if (el.classList.contains('agtrack-group')) return `GRP:${el.querySelector('.aggrp-name').textContent}`;
        return `SRC:${el.querySelector('.aname')?.textContent}`;
      });
      expect(outline).toEqual([
        'HEAD:英語',
        'GRP:2.0FM-英語',
        'GRP:5.1FM-英語',
        'SRC:…20FM.wav',
        'HEAD:國語',
        'SRC:…20FM_國語.wav',
      ]);

      // 2. 開啟素材配置視窗：步驟 2 預設摺疊、已勾選未配軌顯示「儲存時自動配軌」而非「不輸出」、暫不配置列隱藏；直接按「儲存配線」自動追加 8 軌完成配線
      AudioRouting.openForClip('clip-land');
      vi.runAllTimers();
      const details = document.getElementById('audioRouteStep2Details');
      expect(details.open).toBe(false);
      expect(document.querySelectorAll('.audio-route-table tbody tr.is-skipped[hidden]')).toHaveLength(8);
      const firstEmptyOpt = document.querySelector('.audio-route-table tbody tr[data-channel="0"] .audio-route-target option[value=""]');
      expect(firstEmptyOpt.textContent).toContain('儲存時自動配軌');

      modalBtn('儲存配線').click();
      vi.runAllTimers();

      // 原本 2 軌 + 自動追加 2.0FM(2) + 5.1FM(6) = 10 軌，且 2.0ME / 5.1ME 維持暫不配置（無 busIds）
      expect(State.audioProject.buses).toHaveLength(10);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[0].busIds).toHaveLength(1);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[2].busIds).toEqual([]);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[4].busIds).toHaveLength(1);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[10].busIds).toEqual([]);

      // 3. 開啟主專案音軌設定並點「依發音語言分類配置」：自動拆開共軌的英語／國語並把所有專案軌依語言集中排列
      AudioRouting.openOutputSettings();
      vi.runAllTimers();
      document.getElementById('audioOutputGroupByLang').click();
      vi.runAllTimers();
      modalBtn('儲存輸出設定').click();
      vi.runAllTimers();

      expect(State.audioProject.buses).toHaveLength(12);
      expect(State.audioProject.exportLayout.streams.map(s => [s.name, s.language])).toEqual([
        ['2.0FM-英語', 'eng'],
        ['2.0FM-英語', 'eng'],
        ['5.1FM-英語', 'eng'],
        ['2.0FM-國語', 'cmn'],
      ]);
    } finally {
      extSpy.mockRestore();
    }
  });

  it('獨立音檔隔離保護：同語言多個獨立音檔（如 2.0FM 與 5.1FM 分屬不同檔案）或更動上方 16ch 音軌時，絕不刪除、覆蓋或隱藏下方其他獨立檔案', () => {
    const n1 = 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov';
    const n2 = 'The Land of Sometimes_FTR_24fps_20FM.wav';
    const n3 = 'The Land of Sometimes_FTR_24fps_20FM_國語.wav';
    State.clips = [{
      id: 'clip-land',
      name: n1,
      path: `C:/${n1}`,
      audioSourceId: 'asset-mov',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    const extEng = {
      id: 'ext-eng',
      kind: 'external-audio',
      name: n2,
      audioSourceId: 'asset-eng',
      audioSrc: 'external:ext-eng',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extCmn = {
      id: 'ext-cmn',
      kind: 'external-audio',
      name: n3,
      audioSourceId: 'asset-cmn',
      audioSrc: 'external:ext-cmn',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue([extEng, extCmn]);
    try {
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses: [
          { id: 'ab1', name: 'A1', muted: false, solo: false, volume: 1 },
          { id: 'ab2', name: 'A2', muted: false, solo: false, volume: 1 },
        ],
        sourceMaps: {
          'asset-mov': {
            channels: Array.from({ length: 16 }, (_, ch) => ({
              sourceStream: 0, sourceChannel: ch, enabled: false, gain: 1, busIds: [],
            })),
            streams: [{ sourceStream: 0, channels: 16, lang: 'eng' }],
          },
          'asset-eng': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{
              id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語',
              channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
            }],
          },
          'asset-cmn': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{
              id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語',
              channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
            }],
          },
        },
        exportLayout: {
          streams: [{ id: 'delivery-2-fm-1', layout: 'stereo', name: '2.0-FM', busIds: ['ab1', 'ab2'] }],
        },
      });

      // 1. 更動上方 S1 (16ch MOV)：新素材預設為未指定語言，手動套用英語並點「僅勾選 FM」與「更新本素材專案軌（#audioSyncSourceGroupsToProject）」儲存後，
      //    下方兩個獨立 WAV 的 A1–A2 群組與配線必須完整保留，且時間軸上兩個獨立 WAV 都不得消失！
      AudioRouting.openForClip('clip-land');
      vi.runAllTimers();
      expect(document.querySelector('.audio-src-grp-table .audio-sg-lang').value).toBe('');
      expect(document.getElementById('audioSyncSourceGroupsToProject').textContent).toContain('更新本素材專案軌');
      const batchLang = document.getElementById('audioSgBatchLang');
      batchLang.value = 'eng';
      batchLang.dispatchEvent(new Event('change'));
      vi.runAllTimers();
      document.getElementById('audioSgSelectFmOnly').click();
      vi.runAllTimers();
      document.getElementById('audioSyncSourceGroupsToProject').click();
      vi.runAllTimers();
      modalBtn('儲存配線').click();
      vi.runAllTimers();

      // S2 / S3 的 A1–A2 配線與原 delivery-2-fm-1 絲毫未動，S1 獲配全新 A3–A10
      expect(State.audioProject.buses).toHaveLength(10);
      expect(State.audioProject.sourceMaps['asset-eng'].channels.map(c => c.busIds)).toEqual([['ab1'], ['ab2']]);
      expect(State.audioProject.sourceMaps['asset-cmn'].channels.map(c => c.busIds)).toEqual([['ab1'], ['ab2']]);
      expect(State.audioProject.exportLayout.streams.map(s => [s.id, s.name, s.busIds.length])).toEqual([
        ['delivery-2-fm-1', '2.0-FM', 2],
        ['grp-2', '2.0FM-英語', 2],
        ['grp-3', '5.1FM-英語', 6],
      ]);

      // 時間軸上：S1 的 2.0FM-英語 / 5.1FM-英語（帶來源檔名提示）與獨立的 …20FM.wav（英語）、…20FM_國語.wav（國語）全部可見！
      Timeline.drawTimeline();
      const outline1 = [...document.querySelectorAll('#tlGutterAtracks > *')].map(el => {
        if (el.classList.contains('tl-audlang-head')) return `HEAD:${el.querySelector('.tl-audlang-name').textContent}`;
        if (el.classList.contains('agtrack-group')) return `GRP:${el.querySelector('.aggrp-name').textContent}|${el.querySelector('.aggrp-meta').textContent}`;
        return `SRC:${el.querySelector('.aname')?.textContent}`;
      });
      expect(outline1).toEqual([
        'HEAD:英語',
        'GRP:2.0FM-英語|2.0 · …20FM+20ME+51FM+51ME.mov',
        'GRP:5.1FM-英語|5.1 · …20FM+20ME+51FM+51ME.mov',
        'SRC:…20FM.wav',
        'HEAD:國語',
        'SRC:…20FM_國語.wav',
      ]);

      // 2. 再次開啟 S1，取消勾選 S1 的 2.0FM（因為 2.0FM 改由獨立 WAV 提供，S1 僅留 5.1FM）並按「儲存配線」：
      //    只移除 S1 自己的 2.0FM 專案群組並回收其空軌，絕不影響 S2/S3（A1–A2）！
      AudioRouting.openForClip('clip-land');
      vi.runAllTimers();
      const s1Row0Chk = document.querySelectorAll('.audio-src-grp-table tbody tr[data-sg-index]')[0].querySelector('.audio-sg-enable');
      s1Row0Chk.checked = false;
      s1Row0Chk.dispatchEvent(new Event('change'));
      vi.runAllTimers();
      modalBtn('儲存配線').click();
      vi.runAllTimers();

      expect(State.audioProject.buses).toHaveLength(8);
      expect(State.audioProject.exportLayout.streams.map(s => [s.name, s.busIds.length])).toEqual([
        ['2.0-FM', 2],
        ['5.1FM-英語', 6],
      ]);
      expect(State.audioProject.sourceMaps['asset-eng'].channels.map(c => c.busIds)).toEqual([['ab1'], ['ab2']]);
      expect(State.audioProject.sourceMaps['asset-cmn'].channels.map(c => c.busIds)).toEqual([['ab1'], ['ab2']]);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[0].busIds).toEqual([]);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[4].busIds).toHaveLength(1);
    } finally {
      extSpy.mockRestore();
    }
  });

  it('同語言多檔案各自獨立配置（獨立 2.0FM-英語.wav 與獨立 5.1FM-英語.wav）：改名／換語言／取消配置其中一檔，另一檔設定與時間軸完全不動', () => {
    const f20 = 'Film_20FM_ENG.wav';
    const f51 = 'Film_51FM_ENG.wav';
    const fCmn = 'Film_20FM_CMN.wav';
    const ext20 = {
      id: 'external:src-20',
      kind: 'external-audio',
      name: f20,
      audioSourceId: 'src-20',
      audioSrc: 'ext-src-20',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const ext51 = {
      id: 'external:src-51',
      kind: 'external-audio',
      name: f51,
      audioSourceId: 'src-51',
      audioSrc: 'ext-src-51',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extCmn = {
      id: 'external:src-cmn',
      kind: 'external-audio',
      name: fCmn,
      audioSourceId: 'src-cmn',
      audioSrc: 'ext-src-cmn',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue([ext20, ext51, extCmn]);
    const getExtSpy = vi.spyOn(Media, 'getExternalAudioSource').mockImplementation(
      key => [ext20, ext51, extCmn].find(item => item.id === key || item.audioSourceId === key) || null
    );
    try {
      const buses = Array.from({ length: 10 }, (_, i) => ({
        id: `b${i + 1}`, name: `音訊軌 ${i + 1}`, muted: false, solo: false, volume: 1,
      }));
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses,
        sourceMaps: {
          'src-20': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['b1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['b2'] },
            ],
            groups: [{
              id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語',
              channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
            }],
          },
          'src-51': {
            channels: [0, 1, 2, 3, 4, 5].map(ch => ({
              sourceStream: 0, sourceChannel: ch, enabled: true, gain: 1, busIds: [`b${3 + ch}`],
            })),
            groups: [{
              id: 'sg-1', role: '5.1FM', layout: '5.1', language: 'eng', name: '5.1FM-英語',
              channels: [0, 1, 2, 3, 4, 5].map(ch => ({ sourceStream: 0, sourceChannel: ch })),
            }],
          },
          'src-cmn': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['b9'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['b10'] },
            ],
            groups: [{
              id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語',
              channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
            }],
          },
        },
        exportLayout: {
          streams: [
            { id: 'grp-20-eng', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['b1', 'b2'] },
            { id: 'grp-51-eng', role: '5.1FM', language: 'eng', layout: '5.1', name: '5.1FM-英語', busIds: ['b3', 'b4', 'b5', 'b6', 'b7', 'b8'] },
            { id: 'grp-20-cmn', role: '2.0FM', language: 'cmn', layout: 'stereo', name: '2.0FM-國語', busIds: ['b9', 'b10'] },
          ],
        },
      });

      const snapshot51 = structuredClone(State.audioProject.sourceMaps['src-51']);
      const snapshotCmn = structuredClone(State.audioProject.sourceMaps['src-cmn']);

      // 1. 編輯 Film_20FM_ENG.wav（改名為「2.0FM-英語 (母帶)」）並直接按「儲存配線」：
      //    就地更新 grp-20-eng，5.1FM-英語 與 2.0FM-國語 絲毫不動！
      AudioRouting.openForSource('external:src-20');
      vi.runAllTimers();
      const nameInput = document.querySelector('.audio-src-grp-table .audio-sg-name');
      nameInput.value = '2.0FM-英語 (母帶)';
      nameInput.dispatchEvent(new Event('input'));
      modalBtn('儲存配線').click();
      vi.runAllTimers();

      expect(State.audioProject.exportLayout.streams.map(s => [s.id, s.name, s.busIds])).toEqual([
        ['grp-20-eng', '2.0FM-英語 (母帶)', ['b1', 'b2']],
        ['grp-51-eng', '5.1FM-英語', ['b3', 'b4', 'b5', 'b6', 'b7', 'b8']],
        ['grp-20-cmn', '2.0FM-國語', ['b9', 'b10']],
      ]);
      expect(State.audioProject.sourceMaps['src-51']).toEqual(snapshot51);
      expect(State.audioProject.sourceMaps['src-cmn']).toEqual(snapshotCmn);

      // 時間軸 3 條獨立檔案軌道皆顯示對應來源檔名，清楚區分 20FM 與 51FM 是不同檔案
      Timeline.drawTimeline();
      const metas = [...document.querySelectorAll('#tlGutterAtracks .agtrack-group .aggrp-meta')].map(el => el.textContent);
      expect(metas).toEqual([
        '2.0 · Film_20FM_ENG.wav',
        '5.1 · Film_51FM_ENG.wav',
        '2.0 · Film_20FM_CMN.wav',
      ]);

      // 2. 暫不配置 Film_20FM_ENG.wav 並按「儲存配線」：僅移除 grp-20-eng（與空出的 b1, b2），
      //    5.1FM-英語（b3..b8）與 2.0FM-國語（b9..b10）完全保留且 Film_20FM_ENG.wav 仍留在時間軸待命！
      AudioRouting.openForSource('external:src-20');
      vi.runAllTimers();
      const chk = document.querySelector('.audio-src-grp-table .audio-sg-enable');
      chk.checked = false;
      chk.dispatchEvent(new Event('change'));
      vi.runAllTimers();
      modalBtn('儲存配線').click();
      vi.runAllTimers();

      expect(State.audioProject.exportLayout.streams.map(s => [s.id, s.name, s.busIds])).toEqual([
        ['grp-51-eng', '5.1FM-英語', ['b3', 'b4', 'b5', 'b6', 'b7', 'b8']],
        ['grp-20-cmn', '2.0FM-國語', ['b9', 'b10']],
      ]);
      expect(State.audioProject.buses).toHaveLength(8);
      expect(State.audioProject.sourceMaps['src-51']).toEqual(snapshot51);
      expect(State.audioProject.sourceMaps['src-cmn']).toEqual(snapshotCmn);
      expect(State.audioProject.sourceMaps['src-20'].channels.every(c => c.busIds.length === 0)).toBe(true);

      // 混音器不會殘留任何無用「未編組音軌」
      document.getElementById('mixerPanel').classList.add('show');
      Mixer.renderMixer();
      expect(document.querySelector('#mixerStrips .mx-group-unassigned')).toBeNull();
      expect(document.querySelectorAll('#mixerStrips .mx-strip')).toHaveLength(8);
    } finally {
      extSpy.mockRestore();
      getExtSpy.mockRestore();
    }
  });

  it('兩層音訊操作簡化：新匯入獨立音檔自動各自開軌不撞軌、空專案軌不在時間軸出現且可於主專案音軌設定一鍵清除、素材視窗進階設定預設收合', () => {
    // 1. 已有英語 2.0FM (A1–A2) 時，新匯入國語 2.0FM WAV 與英語 5.1FM WAV 自動各自取得獨立專案軌，不撞進 A1–A2
    let proj = normalizeAudioProject({
      mode: 'manual',
      buses: [
        { id: 'ab1', name: 'A1', muted: false, solo: false, volume: 1 },
        { id: 'ab2', name: 'A2', muted: false, solo: false, volume: 1 },
      ],
      sourceMaps: {
        'src-eng-20': {
          channels: [
            { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
            { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
          ],
          groups: [{
            id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語',
            channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
          }],
        },
      },
      exportLayout: {
        streams: [{ id: 'g1', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['ab1', 'ab2'] }],
      },
    });
    proj = registerAudioSource(proj, 'src-cmn-20', 2);
    expect(allocateIndependentExternalAudioTrack(proj, 'src-cmn-20', { sourceName: 'Movie_20FM_國語.wav' })).toBe(true);
    proj = registerAudioSource(proj, 'src-eng-51', 6);
    expect(allocateIndependentExternalAudioTrack(proj, 'src-eng-51', { sourceName: 'Movie_51FM_ENG.wav' })).toBe(true);
    // 複合 16 軌 20FM+20ME+51FM+51ME 匯入時不強制撞進既有軌，保持未配置待使用者勾選
    proj = registerAudioSource(proj, 'src-16ch', 16);
    expect(allocateIndependentExternalAudioTrack(proj, 'src-16ch', { sourceName: 'Movie_20FM+20ME+51FM+51ME.wav' })).toBe(true);

    expect(proj.buses).toHaveLength(10);
    expect(proj.exportLayout.streams.map(s => [s.name, s.language || '', s.busIds.length])).toEqual([
      ['2.0FM-英語', 'eng', 2],
      ['2.0FM', '', 2],
      ['5.1FM', '', 6],
    ]);
    expect(proj.sourceMaps['src-eng-20'].channels.map(c => c.busIds)).toEqual([['ab1'], ['ab2']]);
    expect(proj.sourceMaps['src-cmn-20'].channels.every(c => c.busIds.length === 1 && !['ab1', 'ab2'].includes(c.busIds[0]))).toBe(true);
    expect(proj.sourceMaps['src-eng-51'].channels.every(c => c.busIds.length === 1)).toBe(true);
    expect(proj.sourceMaps['src-16ch'].channels.every(c => c.busIds.length === 0)).toBe(true);

    // 2. 專案含一組未配素材空軌 (ghost 2.0FM A11-A12)：時間軸不顯示它也不出現黃色專案鈕；主專案音軌設定可一鍵「清除空軌」
    proj.buses.push(
      { id: 'ab11', name: 'A11', muted: false, solo: false, volume: 1 },
      { id: 'ab12', name: 'A12', muted: false, solo: false, volume: 1 },
    );
    proj.exportLayout.streams.push({
      id: 'ghost-empty', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['ab11', 'ab12'],
    });
    State.audioProject = proj;

    AudioRouting.openOutputSettings();
    vi.runAllTimers();
    expect(document.querySelectorAll('.audio-output-empty-badge')).toHaveLength(1);
    const pruneBtn = document.getElementById('audioOutputPruneEmpty');
    expect(pruneBtn).not.toBeNull();
    expect(pruneBtn.textContent).toContain('清除空軌 (1)');
    pruneBtn.click();
    vi.runAllTimers();
    modalBtn('儲存輸出設定').click();
    vi.runAllTimers();

    expect(State.audioProject.buses).toHaveLength(10);
    expect(State.audioProject.exportLayout.streams.map(s => s.id)).not.toContain('ghost-empty');

    // 3. 單檔配置視窗進階設定預設收合（含專案軌數與手動同步鈕皆收在 #audioRouteStep2Details 內）
    State.clips = [{
      id: 'clip-16',
      name: 'Movie_20FM+20ME+51FM+51ME.wav',
      path: 'C:/Movie_20FM+20ME+51FM+51ME.wav',
      audioSourceId: 'src-16ch',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    AudioRouting.openForClip('clip-16');
    vi.runAllTimers();
    const advDetails = document.getElementById('audioRouteStep2Details');
    expect(advDetails.open).toBe(false);
    expect(advDetails.contains(document.getElementById('audioBusCount'))).toBe(true);
    expect(advDetails.contains(document.getElementById('audioRouteOutput'))).toBe(true);
    expect(advDetails.contains(document.getElementById('audioSyncSourceGroupsToProject'))).toBe(true);
  });

  it('同語言多檔完整呈現（MOV 2.0FM+5.1FM 加上獨立 2.0FM WAV）：即使 MOV 2.0FM 暫與 WAV 共用 A1–A2，英語分組仍完整顯示 3 條軌，按儲存配線即自動拆入獨立空軌 A3–A4', () => {
    const nMov = 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov';
    const nWavEng = 'The Land of Sometimes_FTR_24fps_20FM.wav';
    const nWavCmn = 'The Land of Sometimes_FTR_24fps_20FM_國語.wav';
    State.clips = [{
      id: 'clip-land',
      name: nMov,
      path: `C:/${nMov}`,
      audioSourceId: 'asset-mov',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    const extEng = {
      id: 'external:asset-eng',
      kind: 'external-audio',
      name: nWavEng,
      audioSourceId: 'asset-eng',
      audioSrc: 'ext-asset-eng',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extCmn = {
      id: 'external:asset-cmn',
      kind: 'external-audio',
      name: nWavCmn,
      audioSourceId: 'asset-cmn',
      audioSrc: 'ext-asset-cmn',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue([extEng, extCmn]);
    try {
      const buses = Array.from({ length: 10 }, (_, i) => ({
        id: `ab${i + 1}`, name: `A${i + 1}`, muted: false, solo: false, volume: 1,
      }));
      // 重現使用者截圖的狀態：MOV Ch 1-2 暫指到 A1-A2（與兩個 WAV 共用）、A3-A4 為空 2.0FM-英語、MOV Ch 5-10 在 A5-A10
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses,
        sourceMaps: {
          'asset-mov': {
            channels: Array.from({ length: 16 }, (_, ch) => {
              if (ch === 0) return { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] };
              if (ch === 1) return { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] };
              if (ch >= 4 && ch <= 9) return { sourceStream: 0, sourceChannel: ch, enabled: true, gain: 1, busIds: [`ab${ch + 1}`] };
              return { sourceStream: 0, sourceChannel: ch, enabled: false, gain: 1, busIds: [] };
            }),
            streams: [{ sourceStream: 0, channels: 16, lang: 'eng' }],
            groups: [
              { id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] },
              { id: 'sg-2', role: '2.0ME', layout: 'stereo', language: 'zxx', enabled: false, name: '2.0ME', channels: [{ sourceStream: 0, sourceChannel: 2 }, { sourceStream: 0, sourceChannel: 3 }] },
              { id: 'sg-3', role: '5.1FM', layout: '5.1', language: 'eng', name: '5.1FM-英語', channels: [4, 5, 6, 7, 8, 9].map(c => ({ sourceStream: 0, sourceChannel: c })) },
              { id: 'sg-4', role: '5.1ME', layout: '5.1', language: 'zxx', enabled: false, name: '5.1ME', channels: [10, 11, 12, 13, 14, 15].map(c => ({ sourceStream: 0, sourceChannel: c })) },
            ],
          },
          'asset-eng': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{ id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] }],
          },
          'asset-cmn': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{ id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] }],
          },
        },
        exportLayout: {
          streams: [
            { id: 'delivery-2-fm-1', layout: 'stereo', name: '2.0-FM', busIds: ['ab1', 'ab2'] },
            { id: 'grp-empty-20', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['ab3', 'ab4'] },
            { id: 'grp-mov-51', role: '5.1FM', language: 'eng', layout: '5.1', name: '5.1FM-英語', busIds: ['ab5', 'ab6', 'ab7', 'ab8', 'ab9', 'ab10'] },
          ],
        },
      });

      // 1. 就算尚未重新儲存，時間軸英語分組也絕不能吞掉 MOV 的 2.0FM：必須同時看到 MOV-5.1FM、MOV-2.0FM、WAV-2.0FM（共 3 軌）＋ 國語 WAV（1 軌）
      Timeline.drawTimeline();
      const outlineBefore = [...document.querySelectorAll('#tlGutterAtracks > *')].map(el => {
        if (el.classList.contains('tl-audlang-head')) return `HEAD:${el.querySelector('.tl-audlang-name').textContent}`;
        if (el.classList.contains('agtrack-group')) return `GRP:${el.querySelector('.aggrp-name').textContent}|${el.querySelector('.aggrp-meta').textContent}`;
        return `SRC:${el.querySelector('.aname')?.textContent}`;
      });
      expect(outlineBefore).toEqual([
        'HEAD:英語',
        'GRP:5.1FM-英語|5.1 · …20FM+20ME+51FM+51ME.mov',
        'GRP:2.0FM-英語|Ch 1–2→A1–A2 · …20FM+20ME+51FM+51ME.mov',
        'SRC:…20FM.wav',
        'HEAD:國語',
        'SRC:…20FM_國語.wav',
      ]);

      // 2. 開啟 MOV 配置視窗直接按「儲存配線」：自動將撞軌的 MOV 2.0FM 承接進原本空的 A3–A4（總軌數維持 10 不膨脹），
      //    英語分組仍完整呈現 3 軌（MOV 2.0FM A3–A4 + MOV 5.1FM A5–A10 + WAV 2.0FM A1–A2），且不動到兩個 WAV！
      AudioRouting.openForClip('clip-land');
      vi.runAllTimers();
      const row0TargetText = document.querySelectorAll('.audio-src-grp-table .audio-sg-project-target')[0].selectedOptions[0].textContent;
      expect(row0TargetText).toContain('儲存時獨立建軌');
      modalBtn('儲存配線').click();
      vi.runAllTimers();

      expect(State.audioProject.buses).toHaveLength(10);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[0].busIds).toEqual(['ab3']);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[1].busIds).toEqual(['ab4']);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[4].busIds).toEqual(['ab5']);
      expect(State.audioProject.sourceMaps['asset-eng'].channels.map(c => c.busIds)).toEqual([['ab1'], ['ab2']]);
      expect(State.audioProject.sourceMaps['asset-cmn'].channels.map(c => c.busIds)).toEqual([['ab1'], ['ab2']]);

      Timeline.drawTimeline();
      const outlineAfter = [...document.querySelectorAll('#tlGutterAtracks > *')].map(el => {
        if (el.classList.contains('tl-audlang-head')) return `HEAD:${el.querySelector('.tl-audlang-name').textContent}`;
        if (el.classList.contains('agtrack-group')) return `GRP:${el.querySelector('.aggrp-name').textContent}|${el.querySelector('.aggrp-range').textContent}|${el.querySelector('.aggrp-meta').textContent}`;
        return `SRC:${el.querySelector('.aname')?.textContent}`;
      });
      expect(outlineAfter).toEqual([
        'HEAD:英語',
        'GRP:2.0FM-英語|A3–A4|2.0 · …20FM+20ME+51FM+51ME.mov',
        'GRP:5.1FM-英語|A5–A10|5.1 · …20FM+20ME+51FM+51ME.mov',
        'SRC:…20FM.wav',
        'HEAD:國語',
        'SRC:…20FM_國語.wav',
      ]);
    } finally {
      extSpy.mockRestore();
    }
  });

  it('單檔編組下拉可直接指定連續 A 軌並自動擴充與順移本檔（A1–A2 2.0FM + A3–A4 2.0ME + A5–A10 5.1FM），且絕不動其他獨立檔案', () => {
    const ch16 = Array.from({ length: 16 }, (_, i) => ({ sourceStream: 0, sourceChannel: i }));
    State.clips = [{
      id: 'land-slot-clip',
      name: 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
      path: 'C:/The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
      audioSourceId: 'land',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    State.audioProject = registerAudioSource(
      normalizeAudioProject({ buses: [], sourceMaps: {}, exportLayout: { streams: [] } }),
      'land',
      ch16,
      { streams: [{ sourceStream: 0, channels: 16, lang: 'eng' }] },
    );

    // 1. 先只啟用 2.0FM (A1-A2) 與 5.1FM (A3-A8)，共 8 軌
    AudioRouting.openForClip('land-slot-clip');
    vi.runAllTimers();
    document.getElementById('audioSgSelectFmOnly').click();
    vi.runAllTimers();
    modalBtn('儲存配線').click();
    vi.runAllTimers();
    expect(State.audioProject.buses).toHaveLength(8);
    expect(State.audioProject.exportLayout.streams.map(s => [s.role, s.busIds.length])).toEqual([
      ['2.0FM', 2],
      ['5.1FM', 6],
    ]);

    // 2. 重開視窗：此時只有 8 軌，5.1FM 下拉仍可直接看到「A5–A10（自動擴充至 10 軌）」；
    //    而在 2.0ME 直接選「A3–A4（順移本檔：5.1FM-英語）」，一鍵達成 A1–A2 = 2.0FM、A3–A4 = 2.0ME、A5–A10 = 5.1FM！
    AudioRouting.openForClip('land-slot-clip');
    vi.runAllTimers();
    const sel51 = document.querySelectorAll('.audio-src-grp-table .audio-sg-project-target')[2];
    const optA5A10 = [...sel51.options].find(o => o.value === 'slot:4');
    expect(optA5A10).toBeTruthy();
    expect(optA5A10.textContent).toContain('A5–A10');
    expect(optA5A10.textContent).toContain('自動擴充至 10 軌');

    const sel20Me = document.querySelectorAll('.audio-src-grp-table .audio-sg-project-target')[1];
    const optA3A4 = [...sel20Me.options].find(o => o.value === 'slot:2');
    expect(optA3A4).toBeTruthy();
    expect(optA3A4.textContent).toContain('A3–A4');
    expect(optA3A4.textContent).toContain('順移本檔');

    sel20Me.value = 'slot:2';
    sel20Me.dispatchEvent(new Event('change'));
    vi.runAllTimers();
    modalBtn('儲存配線').click();
    vi.runAllTimers();

    expect(State.audioProject.buses).toHaveLength(10);
    const ids = State.audioProject.buses.map(b => b.id);
    expect(State.audioProject.exportLayout.streams.map(s => [s.role, s.busIds])).toEqual([
      ['2.0FM', ids.slice(0, 2)],
      ['2.0ME', ids.slice(2, 4)],
      ['5.1FM', ids.slice(4, 10)],
    ]);
    expect(State.audioProject.sourceMaps.land.channels[0].busIds).toEqual([ids[0]]);
    expect(State.audioProject.sourceMaps.land.channels[2].busIds).toEqual([ids[2]]);
    expect(State.audioProject.sourceMaps.land.channels[4].busIds).toEqual([ids[4]]);
    expect(State.audioProject.sourceMaps.land.channels[9].busIds).toEqual([ids[9]]);
    expect(State.audioProject.sourceMaps.land.channels[10].busIds).toEqual([]);

    // 3. 反過來測試先移動 5.1FM 到 A11–A16（自動擴充至 16 軌），再把 5.1ME 放到 A5–A10，中間 A5–A10 不會被誤刪壓縮
    AudioRouting.openForClip('land-slot-clip');
    vi.runAllTimers();
    const sel51Again = document.querySelectorAll('.audio-src-grp-table .audio-sg-project-target')[2];
    sel51Again.value = 'slot:10';
    sel51Again.dispatchEvent(new Event('change'));
    vi.runAllTimers();
    const sel51Me = document.querySelectorAll('.audio-src-grp-table .audio-sg-project-target')[3];
    sel51Me.value = 'slot:4';
    sel51Me.dispatchEvent(new Event('change'));
    vi.runAllTimers();
    modalBtn('儲存配線').click();
    vi.runAllTimers();

    expect(State.audioProject.buses).toHaveLength(16);
    const ids16 = State.audioProject.buses.map(b => b.id);
    expect(State.audioProject.exportLayout.streams.map(s => [s.role, s.busIds])).toEqual([
      ['2.0FM', ids16.slice(0, 2)],
      ['2.0ME', ids16.slice(2, 4)],
      ['5.1ME', ids16.slice(4, 10)],
      ['5.1FM', ids16.slice(10, 16)],
    ]);
  });

  it('時間軸不再顯示重複的綠色人聲按鈕（改由右鍵選單操作）、ME 顯示 M&E 而非未指定、主專案音軌設定可直接選用哪個素材的哪個編組並自動消除未指定語言', () => {
    const nMov = 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov';
    const nWavEng = 'The Land of Sometimes_FTR_24fps_20FM.wav';
    const nWavCmn = 'The Land of Sometimes_FTR_24fps_20FM_國語.wav';
    State.clips = [{
      id: 'clip-land',
      name: nMov,
      path: `C:/${nMov}`,
      audioSourceId: 'asset-mov',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    const extEng = {
      id: 'external:asset-eng',
      kind: 'external-audio',
      name: nWavEng,
      audioSourceId: 'asset-eng',
      audioSrc: 'ext-asset-eng',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extCmn = {
      id: 'external:asset-cmn',
      kind: 'external-audio',
      name: nWavCmn,
      audioSourceId: 'asset-cmn',
      audioSrc: 'ext-asset-cmn',
      offset: 0, in: 0, out: 20, duration: 20, enabled: true,
    };
    const extSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue([extEng, extCmn]);
    try {
      const buses = Array.from({ length: 10 }, (_, i) => ({
        id: `ab${i + 1}`, name: `A${i + 1}`, muted: false, solo: false, volume: 1,
      }));
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses,
        sourceMaps: {
          'asset-mov': {
            channels: Array.from({ length: 16 }, (_, ch) => {
              if (ch === 0) return { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] };
              if (ch === 1) return { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] };
              if (ch >= 4 && ch <= 9) return { sourceStream: 0, sourceChannel: ch, enabled: true, gain: 1, busIds: [`ab${ch - 1}`] };
              return { sourceStream: 0, sourceChannel: ch, enabled: false, gain: 1, busIds: [] };
            }),
            streams: [{ sourceStream: 0, channels: 16, lang: 'eng' }],
            groups: [
              { id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] },
              { id: 'sg-2', role: '2.0ME', layout: 'stereo', language: 'zxx', enabled: false, name: '2.0ME', channels: [{ sourceStream: 0, sourceChannel: 2 }, { sourceStream: 0, sourceChannel: 3 }] },
              { id: 'sg-3', role: '5.1FM', layout: '5.1', language: 'eng', name: '5.1FM-英語', channels: [4, 5, 6, 7, 8, 9].map(c => ({ sourceStream: 0, sourceChannel: c })) },
              { id: 'sg-4', role: '5.1ME', layout: '5.1', language: 'zxx', enabled: false, name: '5.1ME', channels: [10, 11, 12, 13, 14, 15].map(c => ({ sourceStream: 0, sourceChannel: c })) },
            ],
          },
          'asset-eng': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab9'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab10'] },
            ],
            groups: [{ id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] }],
          },
          'asset-cmn': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{ id: 'sg-1', role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] }],
          },
        },
        exportLayout: {
          streams: [
            { id: 's-untagged', role: '2.0FM', layout: 'stereo', name: '2.0-FM', busIds: ['ab1', 'ab2'] },
            { id: 's-mov-51', role: '5.1FM', language: 'eng', layout: '5.1', name: '5.1FM-英語', busIds: ['ab3', 'ab4', 'ab5', 'ab6', 'ab7', 'ab8'] },
            { id: 's-wav-20', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['ab9', 'ab10'] },
          ],
        },
      });

      // 1. 時間軸上每條音軌皆保留「配置」按鈕與鎖頭、不放多餘的綠色「人聲」按鈕（右鍵選單已有「人聲（分離配樂）」）及 M/S 按鈕
      Timeline.drawTimeline();
      const flatRow = document.querySelector('#tlGutterAtracks .agtrack.has-vocal-control');
      expect(flatRow).not.toBeNull();
      const flatBtns = [...flatRow.querySelectorAll('.audio-wave-controls > button')].map(b => b.className);
      expect(flatBtns).toHaveLength(1);
      expect(flatBtns[0]).toContain('audio-config-btn');
      const groupRows = [...document.querySelectorAll('#tlGutterAtracks .agtrack-group')];
      expect(groupRows.length).toBeGreaterThanOrEqual(2);
      expect(groupRows.every(r => r.querySelector('.aggrp-lock') !== null)).toBe(true);
      expect(document.querySelectorAll('#tlGutterAtracks .audio-vocal-toggle, #tlGutterAtracks .aggrp-vocal-btn, #tlGutterAtracks .aggrp-mute, #tlGutterAtracks .aggrp-solo, #tlGutterAtracks .tl-audlang-mute')).toHaveLength(0);

      // 2. 單檔配置視窗裡 2.0ME / 5.1ME 語言顯示「M&E」而非「未指定」或「國際音」
      AudioRouting.openForClip('clip-land');
      vi.runAllTimers();
      const meLangSel = document.querySelectorAll('.audio-src-grp-table .audio-sg-lang')[1];
      expect(meLangSel.selectedOptions[0].textContent).toBe('M&E');
      modalBtn('取消').click();
      vi.runAllTimers();

      // 3. 主專案音軌設定：每條軌都顯示選用哪個素材的哪個編組；
      //    第 1 軌原本共用 2 來源顯示警告，點選「…20FM_國語.wav · 2.0FM-國語」後自動解除撞軌並轉成「國語 / 2.0FM-國語」！
      AudioRouting.openOutputSettings();
      vi.runAllTimers();
      const srcSelects = [...document.querySelectorAll('.audio-output-source-group')];
      expect(srcSelects).toHaveLength(3);
      expect(srcSelects[0].classList.contains('is-stacked')).toBe(true);
      expect(srcSelects[0].selectedOptions[0].textContent).toContain('共用 2 來源');
      expect(srcSelects[1].selectedOptions[0].textContent).toContain('…20FM+20ME+51FM+51ME.mov · 5.1FM-英語');
      expect(srcSelects[2].selectedOptions[0].textContent).toContain('…20FM.wav · 2.0FM-英語');

      // 在第 1 軌直接指定選用國語 WAV 的 2.0FM-國語
      srcSelects[0].value = 'src:asset-cmn:0';
      srcSelects[0].dispatchEvent(new Event('change'));
      vi.runAllTimers();

      // 再從底部「＋ 從素材編組加入專案軌…」直接加入 MOV 的 2.0ME (Ch 3–4)
      const addFromSrc = document.getElementById('audioOutputAddFromSource');
      expect(addFromSrc).not.toBeNull();
      addFromSrc.value = 'src:asset-mov:1';
      addFromSrc.dispatchEvent(new Event('change'));
      vi.runAllTimers();

      modalBtn('儲存輸出設定').click();
      vi.runAllTimers();

      expect(State.audioProject.exportLayout.streams.map(s => [s.name, s.role, s.language])).toEqual([
        ['2.0FM-國語', '2.0FM', 'cmn'],
        ['5.1FM-英語', '5.1FM', 'eng'],
        ['2.0FM-英語', '2.0FM', 'eng'],
        ['2.0ME', '2.0ME', 'zxx'],
      ]);
      // MOV 的 Ch 1-2 已從 A1-A2 解除，Ch 3-4 已接上新開的 A11-A12，國語 WAV 獨佔 A1-A2！
      expect(State.audioProject.sourceMaps['asset-mov'].channels[0].busIds).toEqual([]);
      expect(State.audioProject.sourceMaps['asset-mov'].channels[2].busIds).toHaveLength(1);
      expect(State.audioProject.sourceMaps['asset-cmn'].channels.map(c => c.busIds)).toEqual([['ab1'], ['ab2']]);
    } finally {
      extSpy.mockRestore();
    }
  });

  it('舊專案素材靜音陷阱防護（clips[0].muted=true 與 external.enabled=false）＋ 主專案音軌改寬度（2.0 → 5.1FM）必分配連續 A 軌不撞鄰軌', async () => {
    const { buildProjectAudioPlan } = await import('../src/project-audio.js');
    const movName = 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov';
    const engWavName = 'The Land of Sometimes_FTR_24fps_20FM.wav';
    const cmnWavName = 'The Land of Sometimes_FTR_24fps_20FM_國語.wav';

    State.clips = [{
      id: 'clip-muted-mov',
      name: movName,
      path: 'C:/media/land.mov',
      vtrack: 0,
      offset: 0,
      in: 0,
      out: 100,
      dur: 100,
      primary: true,
      muted: true,
      locked: true,
      audioSrc: 'video',
      audioSourceId: 'asset-mov',
    }];
    Media.tracks = Array.from({ length: 16 }, (_, ch) => ({
      id: `tr-mov-${ch}`,
      kind: 'element',
      source: 'video',
      audioSourceId: 'asset-mov',
      sourceStream: 0,
      sourceChannel: ch,
      muted: true,
      solo: false,
      volume: 1,
    }));
    const extAssets = [
      {
        id: 'external:asset-eng',
        kind: 'external-audio',
        name: engWavName,
        path: 'C:/media/eng20.wav',
        audioSourceId: 'asset-eng',
        audioSrc: 'ext-asset-eng',
        offset: 0, in: 0, out: 100, duration: 100, speed: 1,
        enabled: false,
        locked: true,
      },
      {
        id: 'external:asset-cmn',
        kind: 'external-audio',
        name: cmnWavName,
        path: 'C:/media/cmn20.wav',
        audioSourceId: 'asset-cmn',
        audioSrc: 'ext-asset-cmn',
        offset: 0, in: 0, out: 100, duration: 100, speed: 1,
        enabled: true,
        locked: false,
      },
    ];
    const extSpy = vi.spyOn(Media.externalAudio, 'list').mockImplementation(() => extAssets);
    const setEnabledSpy = vi.spyOn(Media.externalAudio, 'setEnabled').mockImplementation((key, val) => {
      const hit = extAssets.find(a => a.id === key || a.audioSourceId === key);
      if (hit) hit.enabled = val !== false;
      return hit || null;
    });

    try {
      State.audioProject = normalizeAudioProject({
        version: 2,
        mode: 'manual',
        buses: [
          { id: 'ab1', name: '音訊軌 1', muted: false, solo: false, volume: 1 },
          { id: 'ab2', name: '音訊軌 2', muted: false, solo: false, volume: 1 },
        ],
        sourceMaps: {
          'asset-mov': {
            channels: Array.from({ length: 16 }, (_, ch) => ({
              sourceStream: 0,
              sourceChannel: ch,
              enabled: ch >= 2,
              gain: 1,
              busIds: [],
            })),
          },
          'asset-eng': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
          },
          'asset-cmn': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
          },
        },
        exportLayout: {
          streams: [{ id: 's-1', role: '2.0FM', layout: 'stereo', name: '2.0-FM', busIds: ['ab1', 'ab2'] }],
        },
      });

      // 1. 開啟 MOV 配置並僅勾選 FM 後按「儲存配線」→ MOV 的 legacy clip.muted 與 Media.tracks[].muted 自動解除！
      AudioRouting.openForClip('clip-muted-mov');
      vi.runAllTimers();
      document.getElementById('audioSgBatchLang').value = 'eng';
      document.getElementById('audioSgBatchLang').dispatchEvent(new Event('change'));
      vi.runAllTimers();
      document.getElementById('audioSgSelectFmOnly').click();
      vi.runAllTimers();
      modalBtn('儲存配線').click();
      vi.runAllTimers();

      expect(State.clips[0].muted).toBe(false);
      expect(Media.tracks.every(t => t.muted === false)).toBe(true);

      // 2. 在主專案音軌設定中，先將第 1 軌指定給國語 WAV，再用「＋ 從素材編組加入專案軌…」加入原本 enabled=false 的英語 WAV，
      //    接著測試把第 1 軌（A1–A2，後方 A3–A10 已佔用）改選為 MOV 的 5.1ME（6ch）→ 必分配尾端連續 6 軌且「儲存輸出設定」一次成功！
      AudioRouting.openOutputSettings();
      vi.runAllTimers();
      let srcSelects = [...document.querySelectorAll('.audio-output-source-group')];
      srcSelects[0].value = 'src:asset-cmn:0';
      srcSelects[0].dispatchEvent(new Event('change'));
      vi.runAllTimers();

      const addFromSrc = document.getElementById('audioOutputAddFromSource');
      addFromSrc.value = 'src:asset-eng:0';
      addFromSrc.dispatchEvent(new Event('change'));
      vi.runAllTimers();

      // 測試將位於中間的既有 2.0 專案軌（後方鄰軌已被佔用）直接改寬度為 6ch（MOV 的 5.1ME groupIndex=3），
      // 必自動分配尾端連續 6 軌，不會產出非連續 [A1,A2,A13..A16] 導致儲存時撞鄰軌失敗！
      document.getElementById('audioOutputAdd').click();
      vi.runAllTimers();
      srcSelects = [...document.querySelectorAll('.audio-output-source-group')];
      // 先在最後一軌（2.0 / mono）選 5.1ME，再驗證將中間 2.0 軌改 6ch 也能連續分配：
      // 這裡先把新增的空軌指派給國語 WAV，接著把第 1 軌（原本 A1–A2，後方 A3–A12 已佔用）直接改為 6ch 5.1ME！
      srcSelects.at(-1).value = 'src:asset-cmn:0';
      srcSelects.at(-1).dispatchEvent(new Event('change'));
      vi.runAllTimers();

      srcSelects = [...document.querySelectorAll('.audio-output-source-group')];
      srcSelects[0].value = 'src:asset-mov:3';
      srcSelects[0].dispatchEvent(new Event('change'));
      vi.runAllTimers();

      const startLabels = [...document.querySelectorAll('.audio-output-start')].map(
        sel => sel.selectedOptions?.[0]?.textContent || ''
      );
      expect(startLabels.every(lbl => /^A\d+ – A\d+$/.test(lbl))).toBe(true);

      modalBtn('儲存輸出設定').click();
      vi.runAllTimers();
      // Modal 成功提交關閉（無重疊錯誤），且原本 enabled:false 的英語 WAV 已自動開啟聲音！
      expect(document.getElementById('modalBg')?.classList.contains('show')).toBe(false);
      expect(extAssets[0].enabled).toBe(true);

      // 3. 驗證交付音訊編譯結果：國語 WAV、英語 WAV、MOV 2.0FM/5.1FM/5.1ME 全部都有真實母素材 inputs（絕無靜音空軌）！
      const plan = buildProjectAudioPlan({
        audioProject: State.audioProject,
        mediaTracks: Media.tracks,
        clips: State.clips,
        externalSources: extAssets,
      });
      expect(plan.streams.length).toBe(5);
      for (const stream of plan.streams) {
        for (const bid of stream.busIds) {
          const busEntry = plan.buses.find(b => String(b.id) === String(bid));
          expect(busEntry?.inputs?.length).toBe(1);
          expect(busEntry.inputs[0].volume).toBeGreaterThan(0);
        }
      }
    } finally {
      extSpy.mockRestore();
      setEnabledSpy.mockRestore();
      Media.tracks = [];
    }
  });
});

describe('字幕列表修改樣式即時同步時間軸區塊', () => {
  it('在樣式面板修改顏色、直書或套用樣式後，時間軸 .cue-block 同步更新不需捲動或重繪', () => {
    State.cues = [{ id: 'cue-1', start: 1, end: 4, text: '測試字幕', track: 0, timed: true }];
    State.selectedId = 'cue-1';
    State.selectedIds = ['cue-1'];

    const styleChanged = () => {
      StylePanelController.renderTrackStyle();
      Timeline.renderCueBlocks();
      Subtitles.refreshStyleSummaries();
    };
    StylePanelController.bindStylePanelEvents({
      renderAll: () => { Subtitles.renderSubList(); Timeline.renderCueBlocks(); },
      renderVideoSub: () => {},
      refreshMpvSubs: () => {},
      drawTimeline: Timeline.drawTimeline,
      refreshStyleSummaries: Subtitles.refreshStyleSummaries,
      initPresetLibrary: () => {},
      styleChanged,
    });

    Timeline.drawTimeline();
    Subtitles.renderSubList();
    StylePanelController.renderTrackStyle();

    let block = document.querySelector('#tlTracks .cue-block[data-id="cue-1"]');
    expect(block).not.toBeNull();
    expect(block.dataset.hasStyle).toBeUndefined();
    expect(block.querySelector('.cue-style-dot')).toBeNull();

    // 1. 修改文字顏色為黃色 → 時間軸區塊立即出現 ✱ 與黃色標記點（同步，未等 timer）
    const colorInput = document.getElementById('tsColor');
    colorInput.value = '#facc15';
    colorInput.dispatchEvent(new Event('input', { bubbles: true }));

    block = document.querySelector('#tlTracks .cue-block[data-id="cue-1"]');
    expect(block.dataset.hasStyle).toBe('1');
    expect(block.dataset.styleColor).toBe('#facc15');
    expect(block.querySelector('.cue-style-star')?.textContent).toContain('✱');
    expect(block.querySelector('.cue-style-dot')).not.toBeNull();

    // 2. 切換直書 → 時間軸區塊立即顯示「直」標記
    document.getElementById('tsVertical').click();
    block = document.querySelector('#tlTracks .cue-block[data-id="cue-1"]');
    expect(block.dataset.styleVertical).toBe('1');
    expect(block.querySelector('.cue-style-vert')?.textContent).toBe('直');

    // 3. 修改字級（白字橫排一樣即時同步 .has-style、data-style-sig 與含句數／字級／座標／樣式名的 title）
    const sizeInput = document.getElementById('tsSize');
    sizeInput.value = '64';
    sizeInput.dispatchEvent(new Event('input', { bubbles: true }));
    block = document.querySelector('#tlTracks .cue-block[data-id="cue-1"]');
    expect(block.classList.contains('has-style')).toBe(true);
    expect(block.dataset.styleSig).toContain('64|');
    expect(block.title).toContain('#1');
    expect(block.title).toContain('字 64');
    expect(block.title).toContain('座標(50%,80%)');
    expect(block.title).toContain('✱ 自訂-01');
  });
});

describe('輸出語言多選與拖曳排序、音量表 Ctrl 多選提示與無字幕分頁空白清單', () => {
  function setupThreeLanguageProject() {
    const buses = Array.from({ length: 20 }, (_, i) => ({
      id: `b${i + 1}`, name: `A${i + 1}`, muted: false, solo: false, volume: 1,
    }));
    State.clips = [{
      id: 'ftr-mov',
      name: 'The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
      path: 'C:/The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov',
      audioSourceId: 'src-mov',
      audioSrc: 'video',
      primary: true,
      dur: 20, in: 0, out: 20, offset: 0, vtrack: 0,
    }];
    State.audioProject = normalizeAudioProject({
      mode: 'manual',
      buses,
      sourceMaps: {
        'src-mov': {
          channels: Array.from({ length: 20 }, (_, ch) => ({
            sourceStream: 0, sourceChannel: ch, enabled: true, gain: 1, busIds: [buses[ch].id],
          })),
        },
      },
      exportLayout: {
        streams: [
          { id: 'eng-20-a', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['b1', 'b2'] },
          { id: 'eng-20-b', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['b3', 'b4'] },
          { id: 'eng-51', role: '5.1FM', language: 'eng', layout: '5.1', name: '5.1FM-英語', busIds: ['b7', 'b8', 'b9', 'b10', 'b11', 'b12'] },
          { id: 'cmn-20', role: '2.0FM', language: 'cmn', layout: 'stereo', name: '2.0FM-國語', busIds: ['b19', 'b20'] },
          { id: 'me-20', role: '2.0ME', language: 'zxx', layout: 'stereo', name: '2.0ME', busIds: ['b5', 'b6'] },
          { id: 'me-51', role: '5.1ME', language: 'zxx', layout: '5.1', name: '5.1ME', busIds: ['b13', 'b14', 'b15', 'b16', 'b17', 'b18'] },
        ],
      },
    });
  }

  function simulateChipDrag(fromKey, toKey) {
    const fromChip = document.querySelector(`.audio-lang-order-chip[data-lang-key="${fromKey}"]`);
    const toChip = document.querySelector(`.audio-lang-order-chip[data-lang-key="${toKey}"]`);
    expect(fromChip).not.toBeNull();
    expect(toChip).not.toBeNull();
    const store = new Map();
    const dataTransfer = {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: (type, val) => store.set(type, val),
      getData: type => store.get(type) || '',
    };
    const startEv = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(startEv, 'dataTransfer', { value: dataTransfer });
    fromChip.dispatchEvent(startEv);

    const overEv = new Event('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(overEv, 'dataTransfer', { value: dataTransfer });
    toChip.dispatchEvent(overEv);

    const dropEv = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEv, 'dataTransfer', { value: dataTransfer });
    toChip.dispatchEvent(dropEv);

    const endEv = new Event('dragend', { bubbles: true, cancelable: true });
    fromChip.dispatchEvent(endEv);
    vi.runAllTimers();
  }

  it('輸出檔案音軌設定將 M&E 預設為不勾選，並支援使用者手動勾選 M&E、多選語言、拖曳與方向鍵調整輸出順序且禁止取消最後一個語言', () => {
    setupThreeLanguageProject();
    const spec = createDeliveryAudioSpec(State.audioProject, {});
    const onBack = vi.fn();
    AudioRouting.openDeliveryOutputSettings(spec, onBack, { deliveryFormat: 'prores' });
    vi.runAllTimers();

    // 舊的單選篩選按鈕已移除，改為統一多選＋拖曳排序列
    expect(document.querySelector('.audio-lang-filter-btn')).toBeNull();
    const readChips = () => [...document.querySelectorAll('.audio-lang-order-chip')].map(el => ({
      key: el.dataset.langKey,
      checked: el.querySelector('.audio-lang-order-chk').checked,
      rank: el.querySelector('.audio-lang-order-num').textContent,
      meta: el.querySelector('.audio-lang-order-meta').textContent,
    }));
    const readStreamIds = () => [...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')]
      .map(tr => tr.dataset.streamId);

    // M&E (lang:zxx) 預設為不勾選（未輸出），只勾選語音語言（英語、國語）
    expect(readChips()).toEqual([
      { key: 'lang:eng', checked: true, rank: '1', meta: '3組 · 10軌' },
      { key: 'lang:cmn', checked: true, rank: '2', meta: '1組 · 2軌' },
      { key: 'lang:zxx', checked: false, rank: '—', meta: '2組 · 8軌' },
    ]);
    expect(readStreamIds()).toEqual(['eng-20-a', 'eng-20-b', 'eng-51', 'cmn-20']);

    // 使用者有需要時可手動勾選「M&E」加入輸出
    const meChkOn = document.querySelector('.audio-lang-order-chk[data-lang-key="lang:zxx"]');
    meChkOn.checked = true;
    meChkOn.dispatchEvent(new Event('change', { bubbles: true }));
    vi.runAllTimers();
    expect(readChips()).toEqual([
      { key: 'lang:eng', checked: true, rank: '1', meta: '3組 · 10軌' },
      { key: 'lang:cmn', checked: true, rank: '2', meta: '1組 · 2軌' },
      { key: 'lang:zxx', checked: true, rank: '3', meta: '2組 · 8軌' },
    ]);

    // 1. 拖曳「國語」到「英語」前面 → 國語變第 1 順位、英語變第 2 順位、M&E 第 3 順位
    simulateChipDrag('lang:cmn', 'lang:eng');
    expect(readChips().map(c => [c.key, c.rank])).toEqual([
      ['lang:cmn', '1'],
      ['lang:eng', '2'],
      ['lang:zxx', '3'],
    ]);
    expect(readStreamIds()).toEqual(['cmn-20', 'eng-20-a', 'eng-20-b', 'eng-51', 'me-20', 'me-51']);

    // 2. 拖曳「M&E」到「英語」前面 → M&E 也可自由排在語音語言之前（第 2 順位），不受預設順位限制
    simulateChipDrag('lang:zxx', 'lang:eng');
    expect(readChips().map(c => [c.key, c.rank])).toEqual([
      ['lang:cmn', '1'],
      ['lang:zxx', '2'],
      ['lang:eng', '3'],
    ]);
    expect(readStreamIds()).toEqual(['cmn-20', 'me-20', 'me-51', 'eng-20-a', 'eng-20-b', 'eng-51']);

    // 3. 多選勾選：取消勾選「英語」，只輸出「國語 + M&E」；未勾選的「英語」保留原位顯示 —
    const engChk = document.querySelector('.audio-lang-order-chk[data-lang-key="lang:eng"]');
    engChk.checked = false;
    engChk.dispatchEvent(new Event('change', { bubbles: true }));
    vi.runAllTimers();
    expect(readChips()).toEqual([
      { key: 'lang:cmn', checked: true, rank: '1', meta: '1組 · 2軌' },
      { key: 'lang:zxx', checked: true, rank: '2', meta: '2組 · 8軌' },
      { key: 'lang:eng', checked: false, rank: '—', meta: '3組 · 10軌' },
    ]);
    expect(readStreamIds()).toEqual(['cmn-20', 'me-20', 'me-51']);
    expect(document.getElementById('audioLangSelectAll')).not.toBeNull();

    // 4. 再取消「M&E」只剩「國語」；嘗試取消最後一個「國語」時自動攔截並保持勾選
    const meChk = document.querySelector('.audio-lang-order-chk[data-lang-key="lang:zxx"]');
    meChk.checked = false;
    meChk.dispatchEvent(new Event('change', { bubbles: true }));
    vi.runAllTimers();
    expect(readStreamIds()).toEqual(['cmn-20']);

    const cmnChk = document.querySelector('.audio-lang-order-chk[data-lang-key="lang:cmn"]');
    cmnChk.checked = false;
    cmnChk.dispatchEvent(new Event('change', { bubbles: true }));
    vi.runAllTimers();
    expect(document.querySelector('.audio-lang-order-chk[data-lang-key="lang:cmn"]').checked).toBe(true);
    expect(readStreamIds()).toEqual(['cmn-20']);

    // 5. 點「全選語言」依使用者排好的順序（國語 → M&E → 英語）一次恢復全部語言
    document.getElementById('audioLangSelectAll').click();
    vi.runAllTimers();
    expect(readChips().map(c => [c.key, c.checked, c.rank])).toEqual([
      ['lang:cmn', true, '1'],
      ['lang:zxx', true, '2'],
      ['lang:eng', true, '3'],
    ]);

    // 6. 鍵盤無障礙排序：在「國語」拖曳把手按 ArrowRight → 移到 M&E 後方（M&E → 國語 → 英語）
    const cmnHandle = document.querySelector('.audio-lang-order-chip[data-lang-key="lang:cmn"] .audio-lang-drag-handle');
    cmnHandle.focus();
    cmnHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    vi.runAllTimers();
    expect(readChips().map(c => [c.key, c.rank])).toEqual([
      ['lang:zxx', '1'],
      ['lang:cmn', '2'],
      ['lang:eng', '3'],
    ]);
    expect(document.activeElement).toBe(
      document.querySelector('.audio-lang-order-chip[data-lang-key="lang:cmn"] .audio-lang-drag-handle'),
    );

    // 儲存後透過 onBack 回傳的交付規格串流順序完全符合拖曳／鍵盤排序結果，且原 spec 不被意外變異
    modalBtn('儲存輸出設定').click();
    vi.runAllTimers();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onBack.mock.calls[0][0].saved).toBe(true);
    expect(onBack.mock.calls[0][0].spec.streams.map(s => s.id)).toEqual([
      'me-20', 'me-51', 'cmn-20', 'eng-20-a', 'eng-20-b', 'eng-51',
    ]);
  });

  it('在下方表格刪減音軌、切換 5.1→2.0 降混、或點選語言卡片內編組與「僅選 2.0」時，上方總軌數與語言卡片即時同步且可隨時點回', () => {
    setupThreeLanguageProject();
    const spec = createDeliveryAudioSpec(State.audioProject, {});
    const onBack = vi.fn();
    AudioRouting.openDeliveryOutputSettings(spec, onBack, { deliveryFormat: 'prores' });
    vi.runAllTimers();

    // 初始總計：M&E 預設不勾選，僅含英語 3組·10軌 + 國語 1組·2軌 = 4 組 · 12 軌
    expect(document.getElementById('audioLiveTotalReadout')?.textContent).toBe('4 組 · 12 軌');
    expect(document.querySelector('.audio-lang-order-chk[data-lang-key="lang:zxx"]')?.checked).toBe(false);
    // 輸出設定不再顯示固定配置範本區塊
    expect(document.querySelector('.audio-output-presets')).toBeNull();

    // 使用者手動勾選 M&E 後，總計變為 6 組 · 20 軌
    const meChk = document.querySelector('.audio-lang-order-chk[data-lang-key="lang:zxx"]');
    meChk.checked = true;
    meChk.dispatchEvent(new Event('change', { bubbles: true }));
    vi.runAllTimers();
    expect(document.getElementById('audioLiveTotalReadout')?.textContent).toBe('6 組 · 20 軌');

    // 1. 在下方明細表直接點「−」移除 eng-51 (6軌) 與 eng-20-b (2軌) → 上方「本次輸出」與「英語」卡片軌數 0ms 即時連動減少！
    const removeRowById = id => {
      const btn = document.querySelector(`.audio-output-table tbody tr[data-stream-id="${id}"] .audio-output-remove`);
      expect(btn).not.toBeNull();
      btn.click();
    };
    removeRowById('eng-51');
    expect(document.getElementById('audioLiveTotalReadout')?.textContent).toBe('5 組 · 14 軌');
    expect(document.querySelector('.audio-lang-order-chip[data-lang-key="lang:eng"] .audio-lang-order-meta')?.textContent).toBe('2組 · 4軌');
    expect(document.querySelector('.audio-lang-order-chk[data-lang-key="lang:eng"]')?.indeterminate).toBe(true);
    expect(document.querySelector('.audio-lang-order-chip[data-lang-key="lang:eng"] .audio-lang-partial-tag')?.textContent).toBe('2/3');
    expect(document.querySelector('tr.audio-output-lang-divider[data-lang-divider="lang:eng"] .audio-lang-div-meta')?.textContent).toBe('2 組 · 4 軌');

    removeRowById('eng-20-b');
    expect(document.getElementById('audioLiveTotalReadout')?.textContent).toBe('4 組 · 12 軌');
    expect(document.querySelector('.audio-lang-order-chip[data-lang-key="lang:eng"] .audio-lang-order-meta')?.textContent).toBe('1組 · 2軌');
    expect(document.querySelector('.audio-lang-order-chip[data-lang-key="lang:eng"] .audio-lang-partial-tag')?.textContent).toBe('1/3');

    // 被下方移除的 5.1FM 並未永久消失，而是變成英語卡片內的待命編組膠囊（.is-off），點一下即可無損恢復！
    const eng51Pill = document.querySelector('.audio-lang-subpill[data-stream-toggle-id="eng-51"]');
    expect(eng51Pill?.classList.contains('is-off')).toBe(true);
    eng51Pill.click();
    vi.runAllTimers();
    expect(document.getElementById('audioLiveTotalReadout')?.textContent).toBe('5 組 · 18 軌');
    expect(document.querySelector('.audio-lang-order-chip[data-lang-key="lang:eng"] .audio-lang-order-meta')?.textContent).toBe('2組 · 8軌');

    // 2. 將下方 eng-51 改為「5.1 → 2.0 降混 (stereoFrom51)」→ 輸出聲道為 2 軌（非輸入 6 軌），上方即時從 18 軌降為 14 軌！
    const eng51Layout = document.querySelector('.audio-output-table tbody tr[data-stream-id="eng-51"] .audio-output-layout');
    eng51Layout.value = 'stereoFrom51';
    eng51Layout.dispatchEvent(new Event('change', { bubbles: true }));
    vi.runAllTimers();
    expect(document.getElementById('audioLiveTotalReadout')?.textContent).toBe('5 組 · 14 軌');
    expect(document.querySelector('.audio-lang-order-chip[data-lang-key="lang:eng"] .audio-lang-order-meta')?.textContent).toBe('2組 · 4軌');

    // 3. 在下方把「國語」唯一的一組 cmn-20 移除 → 上方「國語」卡片自動變為未勾選（未輸出），M&E 自動遞補為第 2 順位！
    removeRowById('cmn-20');
    expect(document.getElementById('audioLiveTotalReadout')?.textContent).toBe('4 組 · 12 軌');
    const cmnChip = document.querySelector('.audio-lang-order-chip[data-lang-key="lang:cmn"]');
    expect(cmnChip.querySelector('.audio-lang-order-chk').checked).toBe(false);
    expect(cmnChip.querySelector('.audio-lang-order-num').textContent).toBe('—');
    expect(cmnChip.querySelector('.audio-lang-off-tag')?.textContent).toBe('未輸出');
    expect(document.querySelector('.audio-lang-order-chip[data-lang-key="lang:zxx"] .audio-lang-order-num')?.textContent).toBe('2');

    // 4. 點「僅選 2.0」快速篩選 → 自動排除 M&E 的 5.1ME (6軌)，只留已選語言中的 2.0 編組（共 3 組 · 6 軌）！
    document.getElementById('audioLangOnlyStereo').click();
    vi.runAllTimers();
    expect(document.getElementById('audioLiveTotalReadout')?.textContent).toBe('3 組 · 6 軌');
    expect(document.querySelector('.audio-lang-order-chip[data-lang-key="lang:zxx"] .audio-lang-order-meta')?.textContent).toBe('1組 · 2軌');
    UI.closeModal({ committed: true });
  });

  it('音量表顯示按住 Ctrl 增加監聽類別提示並支援 Ctrl 點選語言標籤，且切到無字幕的 M&E 分頁時字幕視窗清空', () => {
    setupThreeLanguageProject();
    State.tracks = [
      { name: 'CH_英語-01', visible: true, locked: false, language: 'eng' },
      { name: 'CH_國語-01', visible: false, locked: false, language: 'cmn' },
    ];
    State.trackCount = 2;
    State.listTrack = 0;
    State.cues = [
      { id: 'c-eng-1', track: 0, start: 1, end: 3, text: '那陣濃霧嗆得我胸口好悶', timed: true },
      { id: 'c-cmn-1', track: 1, start: 1, end: 3, text: '國語台詞', timed: true },
    ];

    // 1. 本檔案音訊配置與配線：檔名顯示於 .audio-route-source b
    AudioRouting.openForClip('ftr-mov');
    vi.runAllTimers();
    const fileBadge = document.querySelector('.audio-route-source b');
    expect(fileBadge?.textContent).toBe('The Land of Sometimes_FTR_24fps_20FM+20ME+51FM+51ME.mov');
    UI.closeModal();
    vi.runAllTimers();

    // 2. 音量表：顯示「按住 Ctrl 點選可增加監聽類別」並可按 Ctrl 點擊語言標籤將整個語言類別加入監聽
    document.getElementById('mixerPanel').classList.add('show');
    State.audioProject.monitor = { mode: 'group', groupIds: ['eng-20-b'], lfeEnabled: true, monoCheck: false, followSubtitleLanguage: false };
    Mixer.renderMixer();
    const ctrlTip = document.querySelector('#mixerMonitorBar .mx-mon-ctrl-tip');
    expect(ctrlTip?.textContent).toContain('Ctrl');
    expect(ctrlTip?.textContent).toContain('監聽');

    const meLangTag = [...document.querySelectorAll('#mixerMonitorBar .mx-mon-lang-tag')]
      .find(btn => btn.textContent.trim() === 'M&E');
    expect(meLangTag).not.toBeUndefined();
    meLangTag.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    expect(State.audioProject.monitor.mode).toBe('group');
    expect(State.audioProject.monitor.groupIds).toEqual(['eng-20-b', 'me-20', 'me-51']);

    // 3. 時間軸切換到「M&E」語言分頁（無任何字幕軌）→ 字幕列表必須清空，不再殘留英語字幕
    Timeline.drawTimeline();
    Subtitles.renderSubList();
    expect(document.querySelectorAll('#sublist .sub-row').length).toBe(1);

    const meTab = [...document.querySelectorAll('#tlLangTabs button[role="tab"]')]
      .find(btn => btn.dataset.langTab === 'zxx');
    expect(meTab).not.toBeUndefined();
    meTab.click();
    vi.runAllTimers();

    expect(State.timelineLangTab).toBe('zxx');
    expect(document.querySelectorAll('#sublist .sub-row').length).toBe(0);
    expect(document.getElementById('subCount')?.textContent).toBe('無字幕軌');
    expect(document.querySelector('#sublist .empty')?.textContent).toContain('尚無字幕');

    // 4. 輸出檔案音軌設定：上方語言卡片與下方表格列皆清楚標示各自來源素材檔名（區分 MOV 與 WAV 兩組 2.0FM-英語）
    State.audioProject.sourceMaps['src-mov'].channels = State.audioProject.sourceMaps['src-mov'].channels.filter(c => c.sourceChannel >= 2 && c.sourceChannel < 18);
    State.audioProject.sourceMaps['src-wav-en'] = {
      channels: [
        { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['b1'] },
        { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['b2'] },
      ],
    };
    State.audioProject.sourceMaps['src-wav-zh'] = {
      channels: [
        { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['b19'] },
        { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['b20'] },
      ],
    };
    const extListSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue([
      { id: 'ext-en', audioSourceId: 'src-wav-en', name: 'The Land of Sometimes_FTR_24fps_20FM.wav', enabled: true },
      { id: 'ext-zh', audioSourceId: 'src-wav-zh', name: 'The Land of Sometimes_FTR_24fps_20FM_國語.wav', enabled: true },
    ]);
    try {
      const spec = createDeliveryAudioSpec(State.audioProject, {});
      AudioRouting.openDeliveryOutputSettings(spec, vi.fn(), { deliveryFormat: 'prores' });
      vi.runAllTimers();
      const pillSrcs = [...document.querySelectorAll('.audio-lang-order-chip[data-lang-key="lang:eng"] .audio-subpill-src')].map(el => el.textContent.trim());
      expect(pillSrcs.length).toBeGreaterThanOrEqual(2);
      expect(pillSrcs.join(' | ')).toContain('20FM.wav');
      expect(pillSrcs.join(' | ')).toContain('.mov');

      const rowTags = [...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id] .audio-output-source-name')].map(el => el.textContent.trim());
      expect(rowTags.join(' | ')).toContain('20FM.wav');
      expect(rowTags.join(' | ')).toContain('.mov');
      expect(rowTags.join(' | ')).toContain('國語.wav');

      // 改選 eng-20-a 的 A 軌到 b19/b20（國語 WAV）→ 下方來源標籤與上方膠囊即時同步切換
      const engARow = document.querySelector('.audio-output-table tbody tr[data-stream-id="eng-20-a"]');
      const [busL, busR] = engARow.querySelectorAll('.audio-output-bus');
      busL.value = 'b19';
      busR.value = 'b20';
      busR.dispatchEvent(new Event('change', { bubbles: true }));
      vi.runAllTimers();
      expect(engARow.querySelector('.audio-output-source-name')?.textContent.trim()).toContain('國語.wav');
      expect(document.querySelector('.audio-lang-subpill[data-stream-toggle-id="eng-20-a"] .audio-subpill-src')?.textContent.trim()).toContain('國語.wav');

      UI.closeModal();
      vi.runAllTimers();
    } finally {
      extListSpy.mockRestore();
    }
  });

  it('新素材匯入預設為「未指定」語言（忽略容器預設 eng 與檔名文字），且改回「未指定」時時間軸語言標籤即時與儲存後皆完全移除', () => {
    // 模擬多序列下在「空白序列 3」載入容器預設帶 lang:'eng' 且檔名含「(國語)」的新影片素材
    State.timelineSequences = [
      { id: 'seq1', name: '主序列', snapshot: null },
      { id: 'seq2', name: '空白序列 2', snapshot: null },
      { id: 'seq3', name: '空白序列 3', snapshot: null },
    ];
    State.activeSequenceId = 'seq3';
    State.timelineLangTab = '';
    State.tracks = [{ name: '軌道 1', visible: true, locked: false }];
    State.trackCount = 1;
    State.clips = [{
      id: 'hail-clip',
      name: 'V_九品芝麻官 (國語) Hail the Judge | 預告 Trailer.mp4',
      path: 'C:/V_九品芝麻官 (國語) Hail the Judge _ 預告 Trailer.mp4',
      audioSourceId: 'video',
      audioSrc: 'video',
      primary: true,
      dur: 151, in: 0, out: 151, offset: 0, vtrack: 0,
    }];
    State.audioProject = registerAudioSource(
      normalizeAudioProject({ buses: [], sourceMaps: {}, exportLayout: { streams: [] } }),
      'video',
      [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
      { streams: [{ sourceStream: 0, channels: 2, lang: 'eng' }] },
    );

    // 1. 新素材剛進入：時間軸不得出現「英語 1音」或「國語 1音」標籤
    Timeline.drawTimeline();
    const langBar = document.getElementById('tlLangTabsBar');
    expect(langBar.hidden).toBe(true);
    expect(document.querySelectorAll('#tlLangTabs button[role="tab"]')).toHaveLength(0);

    // 開啟「配置」：語言預設為「未指定」（''），群組名稱為「2.0FM」
    AudioRouting.openForClip('hail-clip');
    vi.runAllTimers();
    let langSel = document.querySelector('.audio-src-grp-table .audio-sg-lang');
    let nameInput = document.querySelector('.audio-src-grp-table .audio-sg-name');
    expect(langSel.value).toBe('');
    expect(nameInput.value).toBe('2.0FM');

    // 2. 使用者手動將語言設為「英語」並儲存 → 時間軸顯示「英語 1音」
    langSel.value = 'eng';
    langSel.dispatchEvent(new Event('change'));
    vi.runAllTimers();
    expect(document.querySelector('.audio-src-grp-table .audio-sg-name').value).toBe('2.0FM-英語');
    modalBtn('儲存配線').click();
    vi.runAllTimers();

    Timeline.drawTimeline();
    expect(langBar.hidden).toBe(false);
    expect(document.querySelector('#tlLangTabs')?.textContent).toContain('英語');
    expect(State.audioProject.exportLayout.streams[0].language).toBe('eng');

    // 3. 再次開啟「配置」並改回「未指定」→ 視窗尚未關閉的即時預覽與按「儲存配線」後，背景「英語 1音」皆立即消失！
    AudioRouting.openForClip('hail-clip');
    vi.runAllTimers();
    langSel = document.querySelector('.audio-src-grp-table .audio-sg-lang');
    expect(langSel.value).toBe('eng');
    langSel.value = '';
    langSel.dispatchEvent(new Event('change'));
    vi.runAllTimers();

    // 視窗開啟當下背景時間軸的「英語 1音」已即時移除，群組名稱同步退回「2.0FM」
    expect(document.querySelector('.audio-src-grp-table .audio-sg-name').value).toBe('2.0FM');
    expect(langBar.hidden).toBe(true);
    expect(document.querySelectorAll('#tlLangTabs button[role="tab"]')).toHaveLength(0);

    modalBtn('儲存配線').click();
    vi.runAllTimers();
    Timeline.drawTimeline();
    expect(langBar.hidden).toBe(true);
    expect(document.querySelectorAll('#tlLangTabs button[role="tab"]')).toHaveLength(0);
    expect(State.audioProject.sourceMaps.video.groups[0].language).toBeUndefined();
    expect(State.audioProject.exportLayout.streams[0].language).toBeUndefined();
    expect(State.audioProject.exportLayout.streams[0].name).toBe('2.0FM');

    // 4. 從「專案音軌設定」設為英語後再改回「未指定」，同樣雙向清除不殘留
    AudioRouting.openOutputSettings();
    vi.runAllTimers();
    let outLangSel = document.querySelector('.audio-output-table .audio-output-lang');
    outLangSel.value = 'eng';
    outLangSel.dispatchEvent(new Event('change', { bubbles: true }));
    vi.runAllTimers();
    modalBtn('儲存輸出設定').click();
    vi.runAllTimers();
    Timeline.drawTimeline();
    expect(langBar.hidden).toBe(false);
    expect(document.querySelector('#tlLangTabs')?.textContent).toContain('英語');

    AudioRouting.openOutputSettings();
    vi.runAllTimers();
    outLangSel = document.querySelector('.audio-output-table .audio-output-lang');
    outLangSel.value = '';
    outLangSel.dispatchEvent(new Event('change', { bubbles: true }));
    vi.runAllTimers();
    expect(langBar.hidden).toBe(true);
    modalBtn('儲存輸出設定').click();
    vi.runAllTimers();
    Timeline.drawTimeline();
    expect(langBar.hidden).toBe(true);
    expect(State.audioProject.sourceMaps.video.groups[0].language).toBeUndefined();
    expect(State.audioProject.exportLayout.streams[0].language).toBeUndefined();

    State.timelineSequences = [];
    State.activeSequenceId = 'seq1';
  });

  it('同語言多組音軌支援「只看監聽」（跟隨監聽切換）與單組「眼睛」隱藏／一鍵及右鍵勾選恢復，不佔時間軸高度且不影響配線匯出', () => {
    State.clips = [{
      id: 'clip-main',
      name: 'The_Land_of_Sometimes_20FM+20ME+51FM+51ME.mov',
      path: 'D:/DCP/Land.mov',
      in: 0,
      out: 30,
      dur: 30,
      offset: 0,
      vtrack: 0,
      primary: true,
      audioSrc: 'video',
      audioSourceId: 'asset-mov',
    }];
    const extAssets = [{
      id: 'ext-en-wav',
      name: 'The_Land_of_Sometimes_20FM.wav',
      path: 'D:/DCP/Land_20FM.wav',
      audioSrc: 'ext:en-wav',
      audioSourceId: 'asset-en-wav',
      in: 0,
      out: 30,
      dur: 30,
      offset: 0,
      enabled: true,
      kind: 'external-audio',
    }];
    const extSpy = vi.spyOn(Media.externalAudio, 'list').mockReturnValue(extAssets);
    try {
      State.audioHiddenLanes = {};
      State.audioOnlyMonitoredByLang = {};
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses: Array.from({ length: 10 }, (_, idx) => ({ id: `ab${idx + 1}`, name: `音訊軌 ${idx + 1}` })),
        sourceMaps: {
          'asset-en-wav': {
            channels: [
              { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
              { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
            ],
            groups: [{ id: 'sg-wav', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] }],
          },
          'asset-mov': {
            channels: Array.from({ length: 8 }, (_, idx) => ({
              sourceStream: 0,
              sourceChannel: idx,
              enabled: true,
              gain: 1,
              busIds: [`ab${idx + 3}`],
            })),
            groups: [
              { id: 'sg-mov-20', role: '2.0FM', layout: 'stereo', language: 'eng', name: '2.0FM-英語', channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }] },
              { id: 'sg-mov-51', role: '5.1FM', layout: '5.1', language: 'eng', name: '5.1FM-英語', channels: Array.from({ length: 6 }, (_, i) => ({ sourceStream: 0, sourceChannel: i + 2 })) },
            ],
          },
        },
        exportLayout: {
          streams: [
            { id: 'grp-wav-20', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['ab1', 'ab2'] },
            { id: 'grp-mov-20', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['ab3', 'ab4'] },
            { id: 'grp-mov-51', role: '5.1FM', language: 'eng', layout: '5.1', name: '5.1FM-英語', busIds: ['ab5', 'ab6', 'ab7', 'ab8', 'ab9', 'ab10'] },
          ],
        },
        monitor: { mode: 'group', groupIds: ['grp-wav-20'] },
      });

      Timeline.drawTimeline();
      expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(3);
      expect(document.querySelectorAll('#tlAtracks .audio-group-row')).toHaveLength(3);

      // 1. 點擊標題列「只看監聽」：只保留亮藍燈監聽中的 A1–A2（wav），隱藏其餘 2 組且時間軸列同步收起
      const monOnlyBtn = document.querySelector('#tlGutterAtracks .tl-audlang-mon-only');
      expect(monOnlyBtn).not.toBeNull();
      expect(monOnlyBtn.getAttribute('aria-pressed')).toBe('false');
      monOnlyBtn.click();

      const afterMonOnly = [...document.querySelectorAll('#tlGutterAtracks .agtrack-group')];
      expect(afterMonOnly).toHaveLength(1);
      expect(afterMonOnly[0].dataset.audioGroupId).toBe('grp-wav-20');
      expect(document.querySelectorAll('#tlAtracks .audio-group-row')).toHaveLength(1);
      expect(document.querySelector('#tlGutterAtracks .tl-audlang-meta')?.textContent).toBe('1/3組·2軌');

      // 2. 切換監聽至 5.1FM（A5–A10）時，「只看監聽」自動跟隨顯示 5.1FM（1/3組·6軌）
      State.audioProject.monitor = { mode: 'group', groupIds: ['grp-mov-51'] };
      Timeline.drawTimeline();
      const followed = [...document.querySelectorAll('#tlGutterAtracks .agtrack-group')];
      expect(followed).toHaveLength(1);
      expect(followed[0].dataset.audioGroupId).toBe('grp-mov-51');
      expect(document.querySelector('#tlGutterAtracks .tl-audlang-meta')?.textContent).toBe('1/3組·6軌');

      // 3. 再點一次「只看監聽」關閉：3 組完整恢復
      document.querySelector('#tlGutterAtracks .tl-audlang-mon-only').click();
      expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(3);

      // 4. 點擊單一組別上的「眼睛」隱藏 A3–A4 與 A5–A10，標題列出現「👁 1/3組」恢復按鈕；底層匯出配線完全不變
      document.querySelector('#tlGutterAtracks .agtrack-group[data-audio-group-id="grp-mov-20"] .aggrp-eye').click();
      document.querySelector('#tlGutterAtracks .agtrack-group[data-audio-group-id="grp-mov-51"] .aggrp-eye').click();
      expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(1);
      expect(document.querySelectorAll('#tlAtracks .audio-group-row')).toHaveLength(1);
      expect(State.audioProject.exportLayout.streams).toHaveLength(3);
      expect(State.audioProject.buses).toHaveLength(10);

      const restoreBtn = document.querySelector('#tlGutterAtracks .tl-audlang-restore');
      expect(restoreBtn?.textContent).toContain('1/3組');
      restoreBtn.click();
      expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(3);
      expect(document.querySelectorAll('#tlAtracks .audio-group-row')).toHaveLength(3);
    } finally {
      State.audioHiddenLanes = {};
      State.audioOnlyMonitoredByLang = {};
      extSpy.mockRestore();
    }
  });
});
