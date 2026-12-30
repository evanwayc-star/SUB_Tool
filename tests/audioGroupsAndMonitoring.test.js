// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import audioGroups from '../shared/audio-groups.cjs';
import mpvMix from '../electron/mpv-audio-mix.js';
import { createProjectAudioInterpretation } from '../src/project-audio.js';
import { AudioRoutingModel, resizeProjectAudioBuses, MAX_AUDIO_BUSES } from '../src/audio-routing-engine.js';
import { normalizeAudioProject, State } from '../src/state.js';
import { createAudioEngineForTest } from '../src/audio-engine.js';

const {
  AUDIO_GROUP_ROLES,
  MAX_PROJECT_AUDIO_BUSES,
  INV_SQRT2,
  computeProjectMonitorMap,
  inferGroupFromStream,
  hasStructuredAudioGroups,
  normalizeMonitorState,
  audioLanguageContainerCode,
  audioGroupDisposition,
} = audioGroups;
const { buildMpvAudioMix } = mpvMix;

describe('ADR-0004 64 軌音訊群組模型與角色語言規則', () => {
  it('支援 1–64 軌專案 Bus 擴充與縮減清理，並涵蓋 11 種廣播角色', () => {
    expect(MAX_PROJECT_AUDIO_BUSES).toBe(64);
    expect(MAX_AUDIO_BUSES).toBe(64);
    expect(AUDIO_GROUP_ROLES.map(r => r.role)).toEqual([
      'mono', '2.0FM', '2.0ME', '2.1FM', '2.1ME', '5.1FM', '5.1ME', '7.1FM', '7.1ME', 'HI', 'VI-N',
    ]);

    const grown = resizeProjectAudioBuses({ buses: [], sourceMaps: {}, exportLayout: { streams: [] } }, 64);
    expect(grown.changed).toBe(true);
    expect(grown.project.buses).toHaveLength(64);

    const hi = AUDIO_GROUP_ROLES.find(r => r.role === 'HI');
    const vin = AUDIO_GROUP_ROLES.find(r => r.role === 'VI-N');
    expect(hi.allowedLayouts).toEqual(['mono', 'stereo']);
    expect(vin.allowedLayouts).toEqual(['mono', 'stereo']);
    expect(audioGroupDisposition({ role: 'HI' })).toBe('hearing_impaired');
    expect(audioGroupDisposition({ role: 'VI-N' })).toBe('visual_impaired');
    expect(audioLanguageContainerCode('cmn')).toBe('zho');
    expect(audioLanguageContainerCode('yue')).toBe('yue');
    expect(audioLanguageContainerCode('eng')).toBe('eng');
    expect(audioLanguageContainerCode('jpn')).toBe('jpn');
  });

  it('能從 ffprobe stream 中繼資料自動推斷多語言 5.1/2.0/ME 與無障礙群組', () => {
    const s1 = inferGroupFromStream({ channels: 6, title: '5.1FM-國語', lang: 'cmn' }, 0);
    expect(s1).toMatchObject({ role: '5.1FM', layout: '5.1', language: 'cmn' });

    const s2 = inferGroupFromStream({ channels: 2, title: '2.0ME International', lang: 'und' }, 1);
    expect(s2).toMatchObject({ role: '2.0ME', layout: 'stereo', language: 'zxx' });

    const s3 = inferGroupFromStream({ channels: 1, title: 'Audio Description', disposition: { visual_impaired: 1 }, lang: 'eng' }, 2);
    expect(s3).toMatchObject({ role: 'VI-N', layout: 'mono', language: 'eng', disposition: 'visual_impaired' });

    const s4 = inferGroupFromStream({ channels: 8, channelLayout: '7.1(side)', title: '7.1FM-粵語' }, 3);
    expect(s4).toMatchObject({ role: '7.1FM', layout: '7.1', language: 'yue', channelOrder: 'sideFirst' });
  });

  it('舊版 v10.2.0 專案（無 role/language/monitor）可無損正規化並正常監聽', () => {
    const legacy = {
      mode: 'manual',
      buses: [
        { id: 'ab1', name: 'A1', muted: false, solo: false, volume: 1 },
        { id: 'ab2', name: 'A2', muted: false, solo: false, volume: 0.8 },
      ],
      sourceMaps: {
        main: {
          channels: [
            { sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['ab1'] },
            { sourceStream: 0, sourceChannel: 1, enabled: true, gain: 1, busIds: ['ab2'] },
          ],
        },
      },
      exportLayout: {
        streams: [{ id: 'out1', layout: 'stereo', name: '2.0-FM', busIds: ['ab1', 'ab2'] }],
      },
    };
    const normalized = normalizeAudioProject(legacy);
    expect(normalized.buses).toHaveLength(2);
    expect(normalized.exportLayout.streams[0]).toMatchObject({ id: 'out1', layout: 'stereo', name: '2.0-FM' });
    const map = computeProjectMonitorMap(normalized);
    expect(map.get('ab1')).toMatchObject({ audible: true, gainL: 1, gainR: 0 });
    expect(map.get('ab2')).toMatchObject({ audible: true, gainL: 0, gainR: 0.8 });
  });
});

describe('廣播級監聽群組切換、2.1/5.1/7.1 自動 2.0 降混與獨奏規則', () => {
  function makeMultiGroupProject() {
    const buses = Array.from({ length: 16 }, (_, i) => ({
      id: `b${i + 1}`, name: `A${i + 1}`, muted: false, solo: false, volume: 1,
    }));
    return {
      mode: 'manual',
      buses,
      sourceMaps: {
        src: {
          channels: buses.map((b, i) => ({
            sourceStream: 0, sourceChannel: i, enabled: true, gain: 1, busIds: [b.id],
          })),
        },
      },
      exportLayout: {
        streams: [
          { id: 'g51', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
          { id: 'g71', role: '7.1FM', language: 'eng', layout: '7.1', name: '7.1FM-英語', busIds: ['b7', 'b8', 'b9', 'b10', 'b11', 'b12', 'b13', 'b14'] },
          { id: 'gme', role: '2.0ME', language: 'zxx', layout: 'stereo', name: '2.0ME', busIds: ['b15', 'b16'] },
        ],
      },
    };
  }

  it('有結構化群組時預設只監聽第 1 組（5.1FM 降混 2.0），未編組全 Mono 素材預設全軌可聽', () => {
    const p = makeMultiGroupProject();
    expect(hasStructuredAudioGroups(p.exportLayout.streams)).toBe(true);
    const map = computeProjectMonitorMap(p);
    // 第 1 組 (5.1FM) 監聽中且具備精確 ITU-R 係數
    expect(map.get('b1')).toMatchObject({ audible: true, gainL: 1, gainR: 0 });
    expect(map.get('b2')).toMatchObject({ audible: true, gainL: 0, gainR: 1 });
    expect(map.get('b3').gainL).toBeCloseTo(INV_SQRT2, 5);
    expect(map.get('b3').gainR).toBeCloseTo(INV_SQRT2, 5);
    expect(map.get('b4')).toMatchObject({ audible: true, gainL: 0.5, gainR: 0.5, isLfe: true });
    expect(map.get('b5').gainL).toBeCloseTo(INV_SQRT2, 5);
    expect(map.get('b5').gainR).toBe(0);
    expect(map.get('b6').gainL).toBe(0);
    expect(map.get('b6').gainR).toBeCloseTo(INV_SQRT2, 5);
    // 第 2、3 組預設不在監聽中，避免多語重疊吵雜
    expect(map.get('b7').audible).toBe(false);
    expect(map.get('b15').audible).toBe(false);

    // 未編組全 Mono 新素材：全軌可聽（mode: 'all'）
    const rawMono = {
      buses: [{ id: 'm1', volume: 1 }, { id: 'm2', volume: 1 }],
      exportLayout: {
        streams: [
          { id: 's1', layout: 'mono', name: 'A1 Mono', busIds: ['m1'] },
          { id: 's2', layout: 'mono', name: 'A2 Mono', busIds: ['m2'] },
        ],
      },
    };
    expect(hasStructuredAudioGroups(rawMono.exportLayout.streams)).toBe(false);
    expect(normalizeMonitorState(null, rawMono.exportLayout.streams).mode).toBe('all');
    const rawMap = computeProjectMonitorMap(rawMono);
    expect(rawMap.get('m1')).toMatchObject({ audible: true, gainL: 1, gainR: 1 });
    expect(rawMap.get('m2')).toMatchObject({ audible: true, gainL: 1, gainR: 1 });
  });

  it('支援單群組切換、多群組疊聽、LFE 監聽開關、Mono Check 與單軌 Solo 優先保留原聲像', () => {
    const p = makeMultiGroupProject();
    // 切換監聽 7.1FM
    p.monitor = { mode: 'group', groupIds: ['g71'], lfeEnabled: true, monoCheck: false };
    let map = computeProjectMonitorMap(p);
    expect(map.get('b1').audible).toBe(false);
    expect(map.get('b7')).toMatchObject({ audible: true, gainL: 1, gainR: 0 });
    expect(map.get('b10')).toMatchObject({ audible: true, gainL: 0.5, gainR: 0.5, isLfe: true });
    // 7.1 側/後環繞各 -6 dB (0.5)
    expect(map.get('b11')).toMatchObject({ audible: true, gainL: 0.5, gainR: 0 });
    expect(map.get('b12')).toMatchObject({ audible: true, gainL: 0, gainR: 0.5 });
    expect(map.get('b13')).toMatchObject({ audible: true, gainL: 0.5, gainR: 0 });
    expect(map.get('b14')).toMatchObject({ audible: true, gainL: 0, gainR: 0.5 });

    // LFE 一律固定開啟（即使舊專案或輸入為 lfeEnabled: false，仍維持常開 -6 dB 均分左右）
    p.monitor.lfeEnabled = false;
    expect(normalizeMonitorState(p.monitor, p.exportLayout.streams).lfeEnabled).toBe(true);
    map = computeProjectMonitorMap(p);
    expect(map.get('b10')).toMatchObject({ audible: true, gainL: 0.5, gainR: 0.5, isLfe: true });

    // 開啟 Mono Check：L/R 折疊為 (L+R)/2
    p.monitor.monoCheck = true;
    map = computeProjectMonitorMap(p);
    expect(map.get('b7')).toMatchObject({ audible: true, gainL: 0.5, gainR: 0.5 });
    expect(map.get('b8')).toMatchObject({ audible: true, gainL: 0.5, gainR: 0.5 });

    // Ctrl 多組疊聽 (5.1FM + 2.0ME)
    p.monitor = { mode: 'group', groupIds: ['g51', 'gme'], lfeEnabled: true, monoCheck: false };
    map = computeProjectMonitorMap(p);
    expect(map.get('b1').audible).toBe(true);
    expect(map.get('b15').audible).toBe(true);
    expect(map.get('b7').audible).toBe(false);

    // 單軌 Solo (b12 = 7.1 Rb) 優先於監聽群組，且保留原右聲道聲像
    p.buses[11].solo = true;
    map = computeProjectMonitorMap(p);
    expect(map.get('b1').audible).toBe(false);
    expect(map.get('b15').audible).toBe(false);
    expect(map.get('b12')).toMatchObject({ audible: true, gainL: 0, gainR: 0.5 });
  });

  it('1 對多複製配線（Mono → A1 L + A2 R）在監聽與交付編譯同時正確', () => {
    const project = normalizeAudioProject({
      buses: [{ id: 'b1', name: 'A1', volume: 1 }, { id: 'b2', name: 'A2', volume: 0.5 }],
      sourceMaps: {
        monoSrc: {
          channels: [{ sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['b1'] }],
        },
      },
      exportLayout: {
        streams: [{ id: 's1', role: '2.0FM', layout: 'stereo', busIds: ['b1', 'b2'] }],
      },
    });
    let committed = project;
    const editor = AudioRoutingModel.editProject(project, { owns: () => true, preview: draft => { committed = draft; }, record: () => {} });
    editor.setRoutes('monoSrc', [{ sourceStream: 0, sourceChannel: 0, busIds: ['b1', 'b2'] }]);
    const res = editor.commit();
    expect(res.saved).toBe(true);
    expect(committed.sourceMaps.monoSrc.channels[0].busIds).toEqual(['b1', 'b2']);

    const track = { audioSourceId: 'monoSrc', sourceStream: 0, sourceChannel: 0, kind: 'element', volume: 1 };
    const interp = createProjectAudioInterpretation({ audioProject: committed, mediaTracks: [track] });
    const mon = interp.monitorTrackState(track);
    expect(mon).toEqual({ audible: true, gain: 1, gainL: 1, gainR: 0.5 });
  });
});

describe('mpv 原生立體聲降混與 WebAudio 雙路徑輸出', () => {
  it('buildMpvAudioMix 支援 64 軌、真立體聲 gainL/gainR 與多聲道透明防爆音 alimiter', () => {
    // 5.1 降混 2.0：左聲道總和 > 1.0，自動掛載防爆音 alimiter
    const graph51 = buildMpvAudioMix([{ channels: 6 }], [
      { sourceStream: 0, sourceChannel: 0, gain: 1, gainL: 1, gainR: 0 },
      { sourceStream: 0, sourceChannel: 1, gain: 1, gainL: 0, gainR: 1 },
      { sourceStream: 0, sourceChannel: 2, gain: 1, gainL: 0.7071, gainR: 0.7071 },
      { sourceStream: 0, sourceChannel: 3, gain: 1, gainL: 0.5, gainR: 0.5 },
      { sourceStream: 0, sourceChannel: 4, gain: 1, gainL: 0.7071, gainR: 0 },
      { sourceStream: 0, sourceChannel: 5, gain: 1, gainL: 0, gainR: 0.7071 },
    ]);
    expect(graph51).toContain('pan=stereo|c0=1*c0+0*c1+0.7071*c2+0.5*c3+0.7071*c4+0*c5|c1=0*c0+1*c1+0.7071*c2+0.5*c3+0*c4+0.7071*c5[mixpre]');
    expect(graph51).toContain('[mixpre]alimiter=limit=0.891251');

    // 支援 64 條單聲道 stream
    const audio64 = Array.from({ length: 64 }, () => ({ channels: 1 }));
    const ch64 = Array.from({ length: 64 }, (_, i) => ({
      sourceStream: i, sourceChannel: 0, gain: i === 0 ? 1 : 0, gainL: i === 0 ? 1 : 0, gainR: 0,
    }));
    const graph64 = buildMpvAudioMix(audio64, ch64);
    expect(graph64).toContain('amix=inputs=64:normalize=0[ao]');
  });

  it('AudioEngine.createTrackMonitorOutput 與 applyTrackMonitorGains 精準分配左右增益並清理節點', () => {
    const mkNode = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } });
    const limiter = { ...mkNode(), threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 } };
    const merger = mkNode();
    const fakeCtx = {
      state: 'running',
      currentTime: 0,
      destination: {},
      resume: vi.fn(),
      createGain: vi.fn(() => mkNode()),
      createAnalyser: vi.fn(() => ({ ...mkNode(), fftSize: 2048, getFloatTimeDomainData: vi.fn() })),
      createChannelMerger: vi.fn(() => merger),
      createDynamicsCompressor: vi.fn(() => limiter),
    };
    const engine = createAudioEngineForTest({ createContext: () => fakeCtx });
    const out = engine.createTrackMonitorOutput();
    expect(limiter.threshold.value).toBe(-1);
    expect(out.gainL).toBeTruthy();
    expect(out.gainR).toBeTruthy();

    // 5.1 C 聲道（bus vol 0.5 -> gain=0.5, gainL=0.35355, gainR=0.35355）
    engine.applyTrackMonitorGains(out, { audible: true, gain: 0.5, gainL: 0.5 * INV_SQRT2, gainR: 0.5 * INV_SQRT2 });
    expect(out.gain.gain.value).toBeCloseTo(0.5, 5);
    expect(out.gainL.gain.value).toBeCloseTo(INV_SQRT2, 5);
    expect(out.gainR.gain.value).toBeCloseTo(INV_SQRT2, 5);

    // 1 對多 (gain=1, gainL=1, gainR=0.5)
    engine.applyTrackMonitorGains(out, { audible: true, gain: 1, gainL: 1, gainR: 0.5 });
    expect(out.gain.gain.value).toBe(1);
    expect(out.gainL.gain.value).toBe(1);
    expect(out.gainR.gain.value).toBe(0.5);

    // 靜音清理
    engine.applyTrackMonitorGains(out, { audible: false, gain: 0, gainL: 0, gainR: 0 });
    expect(out.gain.gain.value).toBe(0);
    expect(out.gainL.gain.value).toBe(0);
    expect(out.gainR.gain.value).toBe(0);

    out.gain.disconnect();
    expect(out.gainL.disconnect).toHaveBeenCalled();
    expect(out.gainR.disconnect).toHaveBeenCalled();
  });
});

describe('混音器跟隨字幕軌語言自動切換監聽群組', () => {
  beforeEach(() => {
    document.body.innerHTML = '<video id="video"></video><div id="toast"></div><div id="mixerPanel" class="show"><div id="mixerMonitorBar"></div><div id="mixerStrips"></div></div>';
  });

  it('開啟跟隨字幕語言後，切到粵語字幕軌自動切換監聽 5.1FM-粵語', async () => {
    const { syncMonitorToSubtitleTrack } = await import('../src/mixer.js');
    State.tracks = [
      { name: '中文字幕', visible: true, language: 'cmn' },
      { name: '粵語字幕', visible: true, language: 'yue' },
    ];
    State.listTrack = 1;
    State.audioProject = normalizeAudioProject({
      buses: Array.from({ length: 14 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1 })),
      exportLayout: {
        streams: [
          { id: 'g-cmn', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
          { id: 'g-yue', role: '5.1FM', language: 'yue', layout: '5.1', name: '5.1FM-粵語', busIds: ['b7', 'b8', 'b9', 'b10', 'b11', 'b12'] },
          { id: 'g-me', role: '2.0ME', language: 'zxx', layout: 'stereo', name: '2.0ME', busIds: ['b13', 'b14'] },
        ],
      },
      monitor: { mode: 'group', groupIds: ['g-cmn'], followSubtitleLanguage: true },
    });
    const switched = syncMonitorToSubtitleTrack({ silent: true });
    expect(switched).toBe(true);
    expect(State.audioProject.monitor.groupIds).toEqual(['g-yue']);
  });

  it('未監聽的群組電平表標記為 is-unmonitored（灰階顯示），單軌 Solo 或切到全部監聽時即時恢復彩色', async () => {
    const { renderMixer } = await import('../src/mixer.js');
    State.audioProject = normalizeAudioProject({
      buses: Array.from({ length: 8 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1 })),
      exportLayout: {
        streams: [
          { id: 'g-51', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
          { id: 'g-20', role: '2.0FM', language: 'cmn', layout: 'stereo', name: '2.0FM-國語', busIds: ['b7', 'b8'] },
        ],
      },
      monitor: { mode: 'group', groupIds: ['g-20'] },
    });

    renderMixer();
    const strips = [...document.querySelectorAll('#mixerStrips .mx-strip')];
    expect(strips).toHaveLength(8);
    // 5.1FM (A1–A6) 未監聽 → 灰階 is-unmonitored；2.0FM (A7–A8) 監聽中 → 彩色
    expect(strips.slice(0, 6).every(el => el.classList.contains('is-unmonitored'))).toBe(true);
    expect(strips.slice(6, 8).every(el => !el.classList.contains('is-unmonitored'))).toBe(true);

    // 單軌 Solo A3（位於未監聽的 5.1FM 內）→ 僅 A3 亮彩色，其餘 7 軌皆灰階
    State.audioProject.buses[2].solo = true;
    renderMixer();
    const afterSolo = [...document.querySelectorAll('#mixerStrips .mx-strip')];
    expect(afterSolo.map(el => el.classList.contains('is-unmonitored'))).toEqual([
      true, true, false, true, true, true, true, true,
    ]);

    // 取消 Solo 並切到「全部」監聽 → 8 軌全亮彩色
    State.audioProject.buses[2].solo = false;
    State.audioProject.monitor = { mode: 'all', groupIds: [], lfeEnabled: true, monoCheck: false, followSubtitleLanguage: false };
    renderMixer();
    expect([...document.querySelectorAll('#mixerStrips .mx-strip')].every(el => !el.classList.contains('is-unmonitored'))).toBe(true);
  });

  it('單選監聽 5.1FM 時不顯示任何群組 S 與未監聽組的單軌 S；切到全部或疊聽才顯示群組 S 且黃框跟隨獨奏', async () => {
    const { renderMixer } = await import('../src/mixer.js');
    State.audioProject = normalizeAudioProject({
      buses: Array.from({ length: 8 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1 })),
      exportLayout: {
        streams: [
          { id: 'g-51', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
          { id: 'g-20', role: '2.0FM', language: 'cmn', layout: 'stereo', name: '2.0FM-國語', busIds: ['b7', 'b8'] },
        ],
      },
      monitor: { mode: 'group', groupIds: ['g-51'] },
    });

    renderMixer();
    // 監聽控制列不提供 LFE 關閉按鈕（LFE 一律常開）
    expect(document.querySelector('#mixerMonitorBar .mx-mon-lfe')).toBeNull();
    // 單組監聽 5.1FM：兩組群組列頭都沒有 S；僅監聽中的 5.1FM (A1–A6) 保留單軌 S，未監聽的 2.0FM (A7–A8) 不顯示 S
    expect(document.querySelectorAll('#mixerStrips .mx-grp-solo')).toHaveLength(0);
    const strips = [...document.querySelectorAll('#mixerStrips .mx-strip')];
    expect(strips.slice(0, 6).every(el => !!el.querySelector('.mx-solo'))).toBe(true);
    expect(strips.slice(6, 8).every(el => !el.querySelector('.mx-solo'))).toBe(true);

    // 切到「全部」監聽 → 兩組列頭與 8 軌都顯示 S
    document.querySelector('#mixerMonitorBar [data-monitor-mode="all"]').click();
    expect(document.querySelectorAll('#mixerStrips .mx-grp-solo')).toHaveLength(2);
    expect(document.querySelectorAll('#mixerStrips .mx-solo')).toHaveLength(8);

    // 在「全部」模式下對 2.0FM 按群組 S → 黃框轉移到 2.0FM
    document.querySelectorAll('#mixerStrips .mx-group-section')[1].querySelector('.mx-grp-solo').click();
    const sections = [...document.querySelectorAll('#mixerStrips .mx-group-section')];
    expect(sections[0].classList.contains('is-monitored')).toBe(false);
    expect(sections[1].classList.contains('is-monitored')).toBe(true);

    // 點回單選監聽 5.1FM → 自動清除殘留群組 Solo，黃框回到 5.1FM 且群組 S 隱藏
    document.querySelector('#mixerMonitorBar [data-monitor-group-id="g-51"]').click();
    expect(State.audioProject.exportLayout.streams[1].solo).toBe(false);
    expect(document.querySelectorAll('#mixerStrips .mx-grp-solo')).toHaveLength(0);
    const finalSections = [...document.querySelectorAll('#mixerStrips .mx-group-section')];
    expect(finalSections[0].classList.contains('is-monitored')).toBe(true);
    expect(finalSections[1].classList.contains('is-monitored')).toBe(false);
  });
});

describe('素材音訊編組配置（先編輯素材 1-6 = 5.1FM-國語、7-8 = 2.0FM-國語，再同步或追加到專案）', () => {
  it('可先為 8 軌離散素材套用/編輯分組，一鍵同步建立專案 A1-A8 群組並配線，再追加第二支粵語素材至 A9-A16', () => {
    const {
      SOURCE_GROUP_PRESETS,
      buildSourceGroupsFromPreset,
      sourceChannelGroupLabel,
    } = audioGroups;
    const ch8 = Array.from({ length: 8 }, (_, i) => ({
      sourceStream: i, sourceChannel: 0, enabled: true, gain: 1, busIds: [],
    }));
    const baseProject = normalizeAudioProject({
      buses: [{ id: 'b1', name: 'A1', volume: 1 }, { id: 'b2', name: 'A2', volume: 1 }],
      sourceMaps: {
        'clip-cmn': { channels: ch8 },
        'clip-yue': { channels: structuredClone(ch8) },
      },
      exportLayout: { streams: [{ id: 'out1', layout: 'stereo', busIds: ['b1', 'b2'] }] },
    });

    // 1. 先編輯國語素材：1-6 = 5.1FM-國語、7-8 = 2.0FM-國語
    let committed = baseProject;
    const ed1 = AudioRoutingModel.editProject(baseProject, {
      owns: () => true, preview: draft => { committed = draft; }, record: () => {},
    });
    const preset8 = SOURCE_GROUP_PRESETS.find(p => p.id === 'src-8-51-20');
    const cmnGroups = buildSourceGroupsFromPreset(preset8, ch8);
    expect(cmnGroups.map(g => [g.name, g.channels.length])).toEqual([
      ['5.1FM-國語', 6],
      ['2.0FM-國語', 2],
    ]);
    ed1.setSourceGroups('clip-cmn', cmnGroups);
    const sync1 = ed1.syncSourceGroupsToProject('clip-cmn', { mode: 'replace' });
    expect(sync1).toEqual({ ok: true, count: 2 });
    expect(ed1.commit().saved).toBe(true);

    // 專案自動擴充至 8 軌、建立兩組專案群組並配好 A1-A6 與 A7-A8
    expect(committed.buses).toHaveLength(8);
    expect(committed.exportLayout.streams.map(s => [s.name, s.role, s.language, s.busIds.length])).toEqual([
      ['5.1FM-國語', '5.1FM', 'cmn', 6],
      ['2.0FM-國語', '2.0FM', 'cmn', 2],
    ]);
    expect(committed.sourceMaps['clip-cmn'].channels[0].busIds).toEqual([committed.buses[0].id]);
    expect(committed.sourceMaps['clip-cmn'].channels[5].busIds).toEqual([committed.buses[5].id]);
    expect(committed.sourceMaps['clip-cmn'].channels[6].busIds).toEqual([committed.buses[6].id]);
    expect(committed.sourceMaps['clip-cmn'].channels[7].busIds).toEqual([committed.buses[7].id]);
    expect(sourceChannelGroupLabel(committed.sourceMaps['clip-cmn'], 0, 0)?.fullLabel).toBe('5.1FM-國語 · L');
    expect(sourceChannelGroupLabel(committed.sourceMaps['clip-cmn'], 3, 0)?.fullLabel).toBe('5.1FM-國語 · LFE');
    expect(sourceChannelGroupLabel(committed.sourceMaps['clip-cmn'], 6, 0)?.fullLabel).toBe('2.0FM-國語 · L');
    expect(sourceChannelGroupLabel(committed.sourceMaps['clip-cmn'], 7, 0)?.fullLabel).toBe('2.0FM-國語 · R');

    // 2. 再編輯第二支粵語外掛素材並「追加至專案後方」→ 自動擴充至 16 軌建立 A9-A16
    const ed2 = AudioRoutingModel.editProject(committed, {
      owns: () => true, preview: draft => { committed = draft; }, record: () => {},
    });
    const yueGroups = cmnGroups.map(g => ({
      ...structuredClone(g),
      language: 'yue',
      name: g.name.replace('國語', '粵語'),
    }));
    ed2.setSourceGroups('clip-yue', yueGroups);
    const sync2 = ed2.syncSourceGroupsToProject('clip-yue', { mode: 'append' });
    expect(sync2).toEqual({ ok: true, count: 2 });
    expect(ed2.commit().saved).toBe(true);

    expect(committed.buses).toHaveLength(16);
    expect(committed.exportLayout.streams.map(s => s.name)).toEqual([
      '5.1FM-國語', '2.0FM-國語', '5.1FM-粵語', '2.0FM-粵語',
    ]);
    expect(committed.sourceMaps['clip-yue'].channels[0].busIds).toEqual([committed.buses[8].id]);
    expect(committed.sourceMaps['clip-yue'].channels[7].busIds).toEqual([committed.buses[15].id]);

    // 專案正規化往返保留 sourceMaps[].groups
    const reloaded = normalizeAudioProject(committed);
    expect(reloaded.sourceMaps['clip-cmn'].groups).toHaveLength(2);
    expect(reloaded.sourceMaps['clip-yue'].groups[0].language).toBe('yue');
  });

  it('匯出交付預設將 M&E 排除為不勾選，純 M&E 專屬序列則保留 M&E，且 WAV 預設匯出同步排除未勾選的 M&E 聲道', async () => {
    const { isMeAudioGroup, defaultDeliveryAudioStreams } = audioGroups;
    const { createDeliveryAudioSpec, composeDeliveryAudioPlan } = await import('../src/export-job-engine.js');

    const mixedStreams = [
      { id: 's-eng-20', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['b1', 'b2'] },
      { id: 's-me-20', role: '2.0ME', language: 'zxx', layout: 'stereo', name: '2.0ME', busIds: ['b3', 'b4'] },
      { id: 's-legacy-me', layout: 'stereo', name: '2.0-ME', busIds: ['b5', 'b6'] },
      { id: 's-cmn-51', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b7', 'b8', 'b9', 'b10', 'b11', 'b12'] },
    ];
    expect(mixedStreams.map(isMeAudioGroup)).toEqual([false, true, true, false]);
    expect(defaultDeliveryAudioStreams(mixedStreams).map(s => s.id)).toEqual(['s-eng-20', 's-cmn-51']);

    // 純 M&E 獨立序列不清空，確保該序列仍可匯出 M&E
    const meOnly = [
      { id: 's-me-20', role: '2.0ME', language: 'zxx', layout: 'stereo', name: '2.0ME', busIds: ['b1', 'b2'] },
      { id: 's-me-51', role: '5.1ME', language: 'zxx', layout: '5.1', name: '5.1ME', busIds: ['b3', 'b4', 'b5', 'b6', 'b7', 'b8'] },
    ];
    expect(defaultDeliveryAudioStreams(meOnly).map(s => s.id)).toEqual(['s-me-20', 's-me-51']);

    // WAV 預設交付合成時同步排除未勾選的 M&E bus
    const project = {
      buses: Array.from({ length: 12 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1 })),
      exportLayout: { streams: mixedStreams },
    };
    const defaultSpec = createDeliveryAudioSpec(project, {});
    expect(defaultSpec.streams.map(s => s.id)).toEqual(['s-eng-20', 's-cmn-51']);
    const compiled = {
      buses: project.buses.map(b => ({ id: b.id, inputs: [{ file: 'C:/m.mov' }] })),
      streams: mixedStreams,
    };
    const wavPlan = composeDeliveryAudioPlan(compiled, { format: 'wav', audioPlan: { streams: defaultSpec.streams } });
    expect(wavPlan.buses.map(b => b.id)).toEqual(['b1', 'b2', 'b7', 'b8', 'b9', 'b10', 'b11', 'b12']);
  });
});

