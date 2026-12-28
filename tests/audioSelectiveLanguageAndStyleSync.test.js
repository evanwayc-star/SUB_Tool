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
let Media, Timeline, Mixer, AudioRouting, AudioRoutingModel, History, UI, Subtitles, StylePanelController;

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
  ({ AudioRoutingModel } = await import('../src/audio-routing-engine.js'));
  ({ AudioRouting } = await import('../src/audio-routing.js'));
  ({ History } = await import('../src/history.js'));
  Timeline = await import('../src/timeline-renderer.js');
  Mixer = await import('../src/mixer.js');
  Subtitles = await import('../src/subtitles.js');
  ({ StylePanelController } = await import('../src/style-panel-controller.js'));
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
      ['2.0FM', 'stereo', 'eng', 2, 0],
      ['2.0ME', 'stereo', 'zxx', 2, 2],
      ['5.1FM', '5.1', 'eng', 6, 4],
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
    expect(State.audioProject.exportLayout.streams.map(s => [s.name, s.role, s.language, s.busIds.length])).toEqual([
      ['2.0FM-英語', '2.0FM', 'eng', 2],
      ['5.1FM-英語', '5.1FM', 'eng', 6],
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

    // 展開回原狀並點「國語」的監聽鈕
    document.querySelectorAll('#tlGutterAtracks .tl-audlang-head')[0].querySelector('.tl-audlang-toggle').click();
    document.querySelectorAll('#tlGutterAtracks .tl-audlang-head')[1].querySelector('.tl-audlang-mon').click();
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

      // 1. 時間軸：不擅自把尚未配置的 16ch 拆出 20ME/51ME，並直接依發音語言分成「英語 (S1, S2)」與「國語 (S3)」
      Timeline.drawTimeline();
      const langHeads = [...document.querySelectorAll('#tlGutterAtracks .tl-audlang-head .tl-audlang-name')].map(el => el.textContent);
      expect(langHeads).toEqual(['英語', '國語']);
      expect(document.querySelectorAll('#tlGutterAtracks .agtrack-group')).toHaveLength(0);
      const flatNames = [...document.querySelectorAll('#tlGutterAtracks .agtrack.has-vocal-control .aname')].map(el => el.textContent);
      expect(flatNames).toEqual(['…20FM+20ME+51FM+51ME.mov', '…20FM.wav', '…20FM_國語.wav']);
      const statusTexts = [...document.querySelectorAll('#tlGutterAtracks .audio-src-status')].map(el => el.textContent);
      expect(statusTexts).toEqual(['16ch 未配置', 'A1–A2', 'A1–A2']);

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

      // 1. 更動上方 S1 (16ch MOV)：點「僅勾選 FM」後即使直接點「更新本素材專案軌（#audioSyncSourceGroupsToProject）」並儲存，
      //    下方兩個獨立 WAV 的 A1–A2 群組與配線必須完整保留，且時間軸上兩個獨立 WAV 都不得消失！
      AudioRouting.openForClip('clip-land');
      vi.runAllTimers();
      expect(document.getElementById('audioSyncSourceGroupsToProject').textContent).toContain('更新本素材專案軌');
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

    // 3. 修改字級（白字橫排一樣即時同步 .has-style、data-style-sig 與 title）
    const sizeInput = document.getElementById('tsSize');
    sizeInput.value = '64';
    sizeInput.dispatchEvent(new Event('input', { bubbles: true }));
    block = document.querySelector('#tlTracks .cue-block[data-id="cue-1"]');
    expect(block.classList.contains('has-style')).toBe(true);
    expect(block.dataset.styleSig).toContain('64|');
    expect(block.title).toContain('字 64');
  });
});
