// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSubtitleGroups,
  buildTimelineSubtitleLayout,
  findSubtitleGroupByIndices,
  isMultiLanguageSubtitleTracks,
  parseSubtitleTrackName,
  resolveSubtitleTrackMeta,
  selectAudioStreamsForLanguage,
  shouldShowTimelineSubtitleGroups,
  subtitleTrackMetadataSnapshot,
} from '../src/subtitle-groups.js';
import { createDeliveryList } from '../src/delivery-list.js';
import { createDeliverySubmission, freezeExportSubmission } from '../src/delivery-submission.js';

let State, normalizeAudioProject, Timeline, Mixer, Project, History, UI, util;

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

  ({ State, normalizeAudioProject } = await import('../src/state.js'));
  Timeline = await import('../src/timeline-renderer.js');
  Mixer = await import('../src/mixer.js');
  ({ Project } = await import('../src/project.js'));
  util = await import('../src/util.js');
  ({ History } = await import('../src/history.js'));
  UI = await import('../src/ui.js');

  for (const el of [document.getElementById('tlLayer'), document.getElementById('tlScroll')]) {
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 800 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: 600 });
  }
});

const SAMPLE_MULTI_TRACK_NAMES = [
  'CH_國語_對白01', 'CH_國語_對白02', 'CH_國語_字卡01', 'CH_國語_字卡02', 'CH_國語_歌詞01', 'CH_國語_歌詞02',
  'CH_英語_對白01', 'CH_英語_對白02', 'CH_英語_字卡01', 'CH_英語_字卡02', 'CH_英語_歌詞01', 'CH_英語_歌詞02',
  'EN_英語_對白01', 'EN_英語_對白02', 'EN_英語_字卡01', 'EN_英語_字卡02', 'EN_英語_歌詞01', 'EN_英語_歌詞02',
];

beforeEach(() => {
  UI.closeModal();
  Object.assign(State, {
    tracks: [{ name: '軌道 1', visible: true, locked: false }],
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
    subtitleGroupCollapsed: {},
    audioProject: normalizeAudioProject({ buses: [], sourceMaps: {}, exportLayout: { streams: [] } }),
  });
  History.reset();
});

afterAll(() => {
  UI.closeModal();
});

describe('多語字幕分組純規則（CH_國語 / CH_英語 / EN_英語 / CH_對白）', () => {
  it('精確區分字幕文字語言與對應發音語言，並支援單獨 CH_對白', () => {
    expect(parseSubtitleTrackName('CH_國語_對白01')).toEqual({
      group: 'CH_國語', subtitleLanguage: 'cmn', audioLanguage: 'cmn', rolePart: '對白01', parsed: true,
    });
    expect(parseSubtitleTrackName('CH_英語_字卡02')).toEqual({
      group: 'CH_英語', subtitleLanguage: 'cmn', audioLanguage: 'eng', rolePart: '字卡02', parsed: true,
    });
    expect(parseSubtitleTrackName('EN_英語_歌詞01')).toEqual({
      group: 'EN_英語', subtitleLanguage: 'eng', audioLanguage: 'eng', rolePart: '歌詞01', parsed: true,
    });
    expect(parseSubtitleTrackName('CH_對白')).toEqual({
      group: 'CH', subtitleLanguage: 'cmn', audioLanguage: '', rolePart: '對白', parsed: true,
    });
  });

  it('18 軌多語專案分成 CH_國語／CH_英語／EN_英語 三組各 6 軌，單獨 CH_對白 維持扁平不顯示分組列', () => {
    const tracks = SAMPLE_MULTI_TRACK_NAMES.map(name => ({ name, visible: true, locked: false }));
    expect(shouldShowTimelineSubtitleGroups(tracks)).toBe(true);

    const { groups, ungrouped } = buildSubtitleGroups(tracks);
    expect(ungrouped).toEqual([]);
    expect(groups.map(g => ({
      name: g.name,
      count: g.trackIndices.length,
      sub: g.subtitleLanguage,
      aud: g.audioLanguage,
      effAud: g.effectiveAudioLanguage,
    }))).toEqual([
      { name: 'CH_國語', count: 6, sub: 'cmn', aud: 'cmn', effAud: 'cmn' },
      { name: 'CH_英語', count: 6, sub: 'cmn', aud: 'eng', effAud: 'eng' },
      { name: 'EN_英語', count: 6, sub: 'eng', aud: 'eng', effAud: 'eng' },
    ]);

    expect(findSubtitleGroupByIndices(tracks, [6, 7, 8, 9, 10, 11])?.name).toBe('CH_英語');

    // 單獨 CH_對白：保持扁平顯示，不增加多餘列頭
    const singleTrack = [{ name: 'CH_對白', visible: true, locked: false }];
    expect(shouldShowTimelineSubtitleGroups(singleTrack)).toBe(false);
    expect(buildTimelineSubtitleLayout(singleTrack)).toHaveLength(1);
    expect(buildTimelineSubtitleLayout(singleTrack)[0].kind).toBe('track');
  });

  it('手動分組、明確取消分組 (group: "") 與發音語言配對音軌皆運作正確', () => {
    const ungrouped = resolveSubtitleTrackMeta({ name: 'CH_英語_對白01', group: '' });
    expect(ungrouped.groupName).toBe('');
    expect(ungrouped.isExplicitUngrouped).toBe(true);
    expect(ungrouped.effectiveAudioLanguage).toBe('eng');

    const manual = resolveSubtitleTrackMeta({ name: '備用軌', group: 'CH_英語', audioLanguage: 'eng' });
    expect(manual.groupName).toBe('CH_英語');
    expect(manual.isManualGroup).toBe(true);
    expect(manual.effectiveAudioLanguage).toBe('eng');

    expect(subtitleTrackMetadataSnapshot({ name: 'A', language: 'cmn', audioLanguage: 'eng', group: '' })).toEqual({
      language: 'cmn', audioLanguage: 'eng', group: '',
    });

    const projectStreams = [
      { id: 'g-cmn-51', role: '5.1FM', language: 'cmn', layout: '5.1', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
      { id: 'g-eng-51', role: '5.1FM', language: 'eng', layout: '5.1', busIds: ['b7', 'b8', 'b9', 'b10', 'b11', 'b12'] },
      { id: 'g-me-20', role: '2.0ME', language: 'zxx', layout: 'stereo', busIds: ['b13', 'b14'] },
    ];
    expect(selectAudioStreamsForLanguage(projectStreams, 'eng').map(s => s.id)).toEqual(['g-eng-51']);
    expect(selectAudioStreamsForLanguage(projectStreams, 'eng', { includeMe: true }).map(s => s.id)).toEqual(['g-eng-51', 'g-me-20']);
  });
});

describe('時間軸字幕分組渲染、摺疊、只看此組與混音器監聽連動', () => {
  it('18 軌自動顯示三組摺疊列頭；摺疊不漏繪字幕塊；只看 CH_英語 時連動監聽英語音軌', () => {
    State.tracks = SAMPLE_MULTI_TRACK_NAMES.map(name => ({ name, visible: true, locked: false }));
    State.trackCount = State.tracks.length;
    State.cues = [
      { id: 'cue-cmn', track: 0, start: 1, end: 3, text: '國語對白', timed: true },
      { id: 'cue-ch-eng', track: 6, start: 1, end: 3, text: '中字英音', timed: true },
      { id: 'cue-en-eng', track: 12, start: 1, end: 3, text: 'English dialogue', timed: true },
    ];
    State.audioProject = normalizeAudioProject({
      buses: Array.from({ length: 12 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1 })),
      exportLayout: {
        streams: [
          { id: 'g-cmn', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
          { id: 'g-eng', role: '5.1FM', language: 'eng', layout: '5.1', name: '5.1FM-英語', busIds: ['b7', 'b8', 'b9', 'b10', 'b11', 'b12'] },
        ],
      },
      monitor: { mode: 'group', groupIds: ['g-cmn'], followSubtitleLanguage: true },
    });

    Timeline.drawTimeline();

    const heads = [...document.querySelectorAll('#tlGutterTracks .tl-subgrp-head')];
    expect(heads).toHaveLength(3);
    expect(heads.map(h => h.querySelector('.tl-subgrp-name').textContent)).toEqual(['CH_國語', 'CH_英語', 'EN_英語']);
    expect(heads.map(h => h.querySelector('.tl-subgrp-meta').textContent)).toEqual(['6軌·國語', '6軌·英語', '6軌·英語']);
    const trackBadges = [...document.querySelectorAll('#tlGutterTracks .tl-gtrack .glang')];
    expect(trackBadges[0].textContent).toBe('繁中/國語');
    expect(trackBadges[0].style.getPropertyValue('--sub-color')).toBe('#f59e0b');
    expect(trackBadges[0].style.getPropertyValue('--aud-color')).toBe('#f59e0b');
    expect(trackBadges[6].textContent).toBe('繁中/英語');
    expect(trackBadges[6].style.getPropertyValue('--sub-color')).toBe('#f59e0b');
    expect(trackBadges[6].style.getPropertyValue('--aud-color')).toBe('#38bdf8');
    expect(trackBadges[12].textContent).toBe('英文/英語');
    expect(trackBadges[12].style.getPropertyValue('--sub-color')).toBe('#38bdf8');
    expect(trackBadges[12].style.getPropertyValue('--aud-color')).toBe('#38bdf8');
    expect(document.querySelectorAll('#tlGutterTracks .tl-gtrack')).toHaveLength(18);
    expect(document.querySelectorAll('#tlTracks .cue-block')).toHaveLength(3);

    // 摺疊 CH_英語 → 該組 6 軌收起，CH_國語 與 EN_英語 的字幕塊仍各歸其軌且不漏畫 CH_英語 字幕塊
    heads[1].querySelector('.tl-subgrp-toggle').click();
    expect(document.querySelectorAll('#tlGutterTracks .tl-gtrack')).toHaveLength(12);
    expect([...document.querySelectorAll('#tlTracks .cue-block')].map(el => el.dataset.id)).toEqual(['cue-cmn', 'cue-en-eng']);
    expect(document.querySelector('#tlTracks .tl-track[data-track="12"] .cue-block')?.dataset.id).toBe('cue-en-eng');

    // 點擊 CH_英語 的「只看」→ 自動展開並僅顯示 CH_英語 6 軌、切換至該組首軌、並連動監聽 5.1FM-英語
    // 先把第 17 軌（EN_英語 末軌）設為使用者原本手動隱藏的草稿軌，驗證解除「只看」後不會把原本隱藏的軌強制打開
    State.tracks[17].visible = false;
    document.querySelectorAll('#tlGutterTracks .tl-subgrp-head')[1].querySelector('.tl-subgrp-solo').click();
    expect(State.tracks.slice(0, 6).every(t => t.visible === false)).toBe(true);
    expect(State.tracks.slice(6, 12).every(t => t.visible === true)).toBe(true);
    expect(State.tracks.slice(12, 18).every(t => t.visible === false)).toBe(true);
    expect(State.listTrack).toBe(6);
    Mixer.syncMonitorToSubtitleTrack({ silent: true });
    expect(State.audioProject.monitor.groupIds).toEqual(['g-eng']);

    // 再次點擊 CH_英語 的「只看」解除獨顯 → 先前可見軌恢復顯示，但原本手動隱藏的第 17 軌維持隱藏
    document.querySelectorAll('#tlGutterTracks .tl-subgrp-head')[1].querySelector('.tl-subgrp-solo').click();
    expect(State.tracks.slice(0, 17).every(t => t.visible === true)).toBe(true);
    expect(State.tracks[17].visible).toBe(false);
  });
});

describe('多語分組字幕交付燒錄與專案存檔還原', () => {
  it('交付清單選擇整組 CH_英語 (6 軌) 時燒錄全 6 軌對白／字卡／歌詞，且不混入他組', async () => {
    const tracks = SAMPLE_MULTI_TRACK_NAMES.map((name, i) => ({ name, visible: i < 6, locked: false }));
    const cues = [
      { id: 'q-cmn-d', track: 0, start: 0.5, end: 2, text: '國語對白01' },
      { id: 'q-che-d', track: 6, start: 0.5, end: 2, text: '英音中文對白01' },
      { id: 'q-che-c', track: 8, start: 0.5, end: 2, text: '英音中文字卡01' },
      { id: 'q-che-l', track: 10, start: 0.5, end: 2, text: '英音中文歌詞01' },
      { id: 'q-ene-d', track: 12, start: 0.5, end: 2, text: 'English Line 01' },
    ];
    const compiledPlan = {
      buses: [{ id: 'b1', inputs: [] }, { id: 'b2', inputs: [] }],
      streams: [{ id: 's1', layout: 'stereo', name: '2.0FM', busIds: ['b1', 'b2'] }],
    };
    const frozen = freezeExportSubmission({
      clips: [{ id: 'c1', path: 'C:/vid.mov', in: 0, out: 5, offset: 0, vtrack: 0 }],
      videoTracks: [{ vt: 0, visible: true }],
      duration: 5,
      timelineStart: 0,
      audioPlan: compiledPlan,
    }, {
      tracks, cues, fps: 24, mediaName: 'FILM.mov',
      defaultAudioLayout: { streams: compiledPlan.streams },
    });

    const list = createDeliveryList({
      projectTag: 'FILM', fps: 24, canvasW: 1920, canvasH: 1080,
      defaultAudioLayout: { streams: compiledPlan.streams }, desktop: true,
    });
    list.setOutDir(0, 'C:\\out');
    list.setName(0, 'FILM_CH_ENG.mp4');
    // 選整組 CH_英語（索引 6..11，即使目前時間軸隱藏）
    list.setSubtitleSelection(0, [6, 7, 8, 9, 10, 11]);

    const submitted = [];
    const submission = createDeliverySubmission({
      list, initialProject: frozen, readProject: () => frozen, isCurrent: () => true,
      desktop: {
        listDir: async () => [],
        exportVideo: async job => { submitted.push(job); return 'job-1'; },
      },
      confirmOverwrite: async () => true,
    });
    const res = await submission.submit();
    expect(res.status).toBe('submitted');
    expect(submitted).toHaveLength(1);
    expect(submitted[0].assText).toContain('英音中文對白01');
    expect(submitted[0].assText).toContain('英音中文字卡01');
    expect(submitted[0].assText).toContain('英音中文歌詞01');
    expect(submitted[0].assText).not.toContain('國語對白01');
    expect(submitted[0].assText).not.toContain('English Line 01');
  });

  it('專案檔 .subtool 往返保存並還原字幕軌的 language、audioLanguage 與 group（含明確未分組 ""）', async () => {
    const raw = {
      version: 3,
      fps: 24,
      tracks: [
        { name: 'CH_英語_對白01', visible: true, locked: false, language: 'cmn', audioLanguage: 'eng', group: 'CH_英語' },
        { name: 'CH_國語_備註', visible: true, locked: false, group: '' },
      ],
      cues: [{ start: 0, end: 1, text: '測試', track: 1 }],
    };
    const ok = await Project.apply(raw);
    expect(ok).toBe(true);
    expect(State.tracks[0]).toMatchObject({ language: 'cmn', audioLanguage: 'eng', group: 'CH_英語' });
    expect(State.tracks[1].group).toBe('');

    const download = vi.spyOn(util, 'downloadBytes').mockImplementation(() => {});
    try {
      await Project.saveAs();
      const savedBytes = download.mock.calls.at(-1)?.[0];
      expect(savedBytes).toBeTruthy();
      const saved = JSON.parse(Buffer.from(savedBytes).subarray(2).toString('utf16le'));
      expect(saved.tracks[0]).toMatchObject({ language: 'cmn', audioLanguage: 'eng', group: 'CH_英語' });
      expect(saved.tracks[1].group).toBe('');

      // 再讀回一次確認完全無損往返
      expect(await Project.apply(saved)).toBe(true);
      expect(State.tracks[0]).toMatchObject({ language: 'cmn', audioLanguage: 'eng', group: 'CH_英語' });
      expect(State.tracks[1].group).toBe('');
    } finally {
      download.mockRestore();
    }
  });

  it('字幕預設語言清單僅保留繁中／英文，影片發音清單僅保留國語／英語／粵語／原音（其餘歸入其他自己標注）', async () => {
    const audioGroups = (await import('../shared/audio-groups.cjs')).default;
    expect(audioGroups.SUBTITLE_LANGUAGES.map(l => [l.code, l.label])).toEqual([
      ['cmn', '繁中'],
      ['eng', '英文'],
    ]);
    expect(audioGroups.subtitleLanguageLabel('cmn')).toBe('繁中');
    expect(audioGroups.subtitleLanguageLabel('eng')).toBe('英文');
    expect(audioGroups.AUDIO_LANGUAGES.map(l => [l.code, l.label])).toEqual([
      ['', '未指定'],
      ['cmn', '國語'],
      ['eng', '英語'],
      ['yue', '粵語'],
      ['und', '原音'],
    ]);
    // 舊專案與其他自訂發音語言仍可正規化並寫入標準語言代碼
    expect(audioGroups.normalizeAudioLanguage('日語')).toBe('jpn');
    expect(audioGroups.audioLanguageLabel('jpn')).toBe('日語');
  });

  it('isMultiLanguageSubtitleTracks 準確區分未設語言、單一語言多軌與多語言多軌', () => {
    expect(isMultiLanguageSubtitleTracks([{ name: '軌道 1' }, { name: 'ENCORE 字幕' }, { name: 'ENCORE 字幕' }])).toBe(false);
    expect(isMultiLanguageSubtitleTracks([{ name: 'CH-對白' }, { name: 'CH-字卡' }])).toBe(false);
    expect(isMultiLanguageSubtitleTracks([
      { name: 'CH_英語-01' }, { name: 'CH_英語-02' },
      { name: 'CH_國語-01' }, { name: 'CH_國語-02' },
    ])).toBe(true);
    expect(isMultiLanguageSubtitleTracks([
      { name: '軌道 1', group: '', language: 'cmn', audioLanguage: 'eng' },
      { name: '軌道 2', group: '', language: 'cmn', audioLanguage: 'cmn' },
    ])).toBe(true);
  });

  it('播放時間點落在字幕半開區間 [start, end) 時，對應字幕軌標頭 (.tl-gtrack) 自動亮起 has-playhead-cue', () => {
    State.fps = 24;
    State.tracks = [
      { name: 'CH-對白', visible: true, locked: true, language: 'cmn', audioLanguage: 'cmn', group: 'CH' },
      { name: 'CH-歌詞', visible: true, locked: true, language: 'cmn', audioLanguage: 'cmn', group: 'CH' },
    ];
    State.trackCount = 2;
    State.listTrack = 0;
    State.cues = [
      { id: 'c1', track: 0, start: 1.0, end: 3.0, text: '一份辣椒刀豆' },
      { id: 'c2', track: 1, start: 2.5, end: 4.0, text: '副歌歌詞' },
      { id: 'c3', track: 1, timed: false, start: 1.0, end: 3.0, text: '未定時字幕不應亮燈' },
    ];
    Timeline.drawTimeline();

    const rows = () => [...document.querySelectorAll('#tlGutterTracks .tl-gtrack')];
    expect(rows()).toHaveLength(2);

    // 0.5s：兩軌皆無字幕
    Timeline.updatePlayhead(0.5);
    expect(rows().map(r => r.classList.contains('has-playhead-cue'))).toEqual([false, false]);

    // 1.5s：僅 CH-對白 有字幕（未定時 timed:false 不觸發）
    Timeline.updatePlayhead(1.5);
    expect(rows().map(r => r.classList.contains('has-playhead-cue'))).toEqual([true, false]);

    // 2.75s：CH-對白 與 CH-歌詞 同時有字幕
    Timeline.updatePlayhead(2.75);
    expect(rows().map(r => r.classList.contains('has-playhead-cue'))).toEqual([true, true]);

    // 3.0s（精確 Out 半開邊界）：CH-對白 結束熄燈，僅 CH-歌詞 亮起
    Timeline.updatePlayhead(3.0);
    expect(rows().map(r => r.classList.contains('has-playhead-cue'))).toEqual([false, true]);

    // 摺疊 CH 分組時，摺疊分組標題列亦同步反映組內當下是否有字幕
    document.querySelector('#tlGutterTracks .tl-subgrp-toggle')?.click();
    Timeline.updatePlayhead(3.0);
    expect(document.querySelector('#tlGutterTracks .tl-subgrp-head.is-collapsed')?.classList.contains('has-playhead-cue')).toBe(true);
    Timeline.updatePlayhead(5.0);
    expect(document.querySelector('#tlGutterTracks .tl-subgrp-head.is-collapsed')?.classList.contains('has-playhead-cue')).toBe(false);
  });
});
