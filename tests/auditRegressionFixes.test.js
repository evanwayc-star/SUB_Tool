// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDeliveryList } from '../src/delivery-list.js';
import { createDeliverySubmission } from '../src/delivery-submission.js';

const require = createRequire(import.meta.url);
const { computeProjectMonitorMap } = require('../shared/audio-groups.cjs');

describe('P0：交付清單 perGroup WAV 之後列與分段重試對齊', () => {
  const twoGroupAudioPlan = {
    projectTrackCount: 4,
    buses: [
      { id: 'bus-1', name: 'A1', volume: 1, muted: false, solo: false },
      { id: 'bus-2', name: 'A2', volume: 1, muted: false, solo: false },
      { id: 'bus-3', name: 'A3', volume: 1, muted: false, solo: false },
      { id: 'bus-4', name: 'A4', volume: 1, muted: false, solo: false },
    ],
    streams: [
      { id: 'grp-1', name: '國語 2.0-FM', role: 'FM', lang: 'zh-TW', layout: 'stereo', busIds: ['bus-1', 'bus-2'], enabled: true },
      { id: 'grp-2', name: '英語 2.0-FM', role: 'FM', lang: 'en', layout: 'stereo', busIds: ['bus-3', 'bus-4'], enabled: true },
    ],
    routes: [],
  };

  function makeProject() {
    return {
      clips: [
        { id: 'c1', name: 'clip1.mov', path: 'C:/src/clip1.mov', type: 'video', in: 0, out: 5, offset: 0, dur: 5, duration: 5, vtrack: 0, primary: true },
        { id: 'c2', name: 'clip2.mov', path: 'C:/src/clip2.mov', type: 'video', in: 0, out: 5, offset: 6, dur: 5, duration: 5, vtrack: 0 },
      ],
      videoTracks: [{ name: 'V1', visible: true, locked: false }],
      tracks: [{ name: '中文', visible: true, locked: false }],
      cues: [],
      notes: [],
      duration: 11,
      exportIn: null,
      exportOut: null,
      fps: 24,
      dropFrame: false,
      canvasW: 1920,
      canvasH: 1080,
      audioPlan: twoGroupAudioPlan,
      audioOnly: false,
    };
  }

  it('full 模式：Row 0 為 perGroup WAV（2 群組）時，Row 1 H.264 與 Row 2 ProRes 皆完整提交且不誤刪他列', async () => {
    const project = makeProject();
    const list = createDeliveryList({
      projectName: 'Feature',
      fps: 24,
      canvasW: 1920,
      canvasH: 1080,
      desktop: true,
      defaultDir: 'C:/out',
      audioPlan: twoGroupAudioPlan,
    });
    list.applyRow(0, { ...list.get(0), format: 'wav', outDir: 'C:/out', audioPlan: { ...twoGroupAudioPlan, wavPackagingMode: 'perGroup' } });
    list.add();
    list.setFormat(1, 'h264');
    list.setName(1, 'Feature_H264.mp4');
    list.add();
    list.setFormat(2, 'prores');
    list.setName(2, 'Feature_ProRes.mov');
    list.applyOutDirToAll('C:/out');

    const submitted = [];
    const submission = createDeliverySubmission({
      list,
      initialProject: project,
      readProject: () => project,
      isCurrent: () => true,
      confirmOverwrite: async () => true,
      desktop: {
        listDir: async () => [],
        exportVideo: async job => {
          submitted.push({ format: job.format, name: job.defaultName });
          return `job-${submitted.length}`;
        },
      },
    });

    const res = await submission.submit();
    expect(res.status).toBe('submitted');
    expect(res.complete).toBe(true);
    expect(list.count()).toBe(0);
    expect(submitted.map(s => s.format)).toEqual(['wav', 'wav', 'h264', 'prores']);
    expect(submitted.map(s => s.name)).toContain('Feature_H264.mp4');
    expect(submitted.map(s => s.name)).toContain('Feature_ProRes.mov');
  });

  it('clips 分段模式：perGroup WAV 後方列不遺漏，且部分失敗重試時 outPaths 只送尚未送出的輸出', async () => {
    const project = makeProject();
    const list = createDeliveryList({
      projectName: 'Feature',
      fps: 24,
      canvasW: 1920,
      canvasH: 1080,
      desktop: true,
      defaultDir: 'C:/out',
      audioPlan: twoGroupAudioPlan,
    });
    list.setSplitMode('clips', 2);
    list.applyRow(0, { ...list.get(0), format: 'wav', outDir: 'C:/out', audioPlan: { ...twoGroupAudioPlan, wavPackagingMode: 'perGroup' } });
    list.add();
    list.setFormat(1, 'h264');
    list.setName(1, 'Feature_H264.mp4');
    list.applyOutDirToAll('C:/out');

    const preparedBatches = [];
    const submittedNames = [];
    let failOnCall = 2; // 第 1 個 (seg1 grp1) 成功，第 2 個 (seg1 grp2) 失敗
    const submission = createDeliverySubmission({
      list,
      initialProject: project,
      readProject: () => project,
      isCurrent: () => true,
      confirmOverwrite: async () => true,
      desktop: {
        listDir: async () => [],
        beginDeliveryTargetRequest: async () => 'ticket-1',
        prepareDeliveryTargets: async paths => {
          preparedBatches.push(paths.slice());
          return { id: `rcpt-${preparedBatches.length}`, existing: [] };
        },
        releaseDeliveryTargets: async () => {},
        exportVideo: async job => {
          if (failOnCall === 1) {
            failOnCall = -1;
            throw new Error('模擬第二份輸出暫時失敗');
          }
          failOnCall--;
          submittedNames.push(job.defaultName);
          return `job-${submittedNames.length}`;
        },
      },
    });

    const first = await submission.submit();
    expect(first.status).toBe('failed');
    expect(submittedNames).toHaveLength(1);

    const second = await submission.submit();
    expect(second.status).toBe('submitted');
    expect(second.complete).toBe(true);
    // 2 segments × 2 WAV groups + 2 segments × 1 H.264 = 6 total jobs
    expect(submittedNames).toHaveLength(6);
    expect(submittedNames.filter(n => n.endsWith('.mp4'))).toHaveLength(2);
    // 重試時必須包含第 1 段的第 2 個 WAV 群組（共 5 份未送出），而非錯把同段另一群組一起過濾掉
    expect(preparedBatches[1]).toHaveLength(5);
    expect(preparedBatches[1]).not.toContain(`C:/out/${submittedNames[0]}`);
  });
});

describe('P1：audio-groups 單軌 Solo 覆寫群組靜音一致性', () => {
  it('群組靜音且單軌 Solo 時，busAudible 與 audible 一致為 true', () => {
    const map = computeProjectMonitorMap({
      buses: [
        { id: 'b1', volume: 1, muted: false, solo: true },
        { id: 'b2', volume: 1, muted: false, solo: false },
      ],
      groups: [
        { id: 'g1', layout: 'stereo', busIds: ['b1', 'b2'], muted: true, solo: false, volume: 1 },
      ],
      monitor: { mode: 'all', groupIds: [], lfeEnabled: true, monoCheck: false },
    });
    expect(map.get('b1').audible).toBe(true);
    expect(map.get('b1').busAudible).toBe(true);
    expect(map.get('b2').audible).toBe(false);
    expect(map.get('b2').busAudible).toBe(false);
  });
});

describe('P1：macOS 結束程式意圖不被 focus 清掉，且僅留佇列視窗時 Cmd+Q 會結束', () => {
  it('electron/main.js 與 src/app.js 保持 _quitAfterMainClose／_quitAfterQueueClose 完整', () => {
    const mainSrc = readFileSync(path.resolve('electron/main.js'), 'utf8');
    const appSrc = readFileSync(path.resolve('src/app.js'), 'utf8');

    expect(mainSrc).not.toMatch(/win\.on\(['"]focus['"],\s*\(\)\s*=>\s*\{\s*_quitAfterMainClose\s*=\s*false;\s*\}\)/);
    const reqQuitMatch = mainSrc.match(/onRequestQuit:\s*\(\)\s*=>\s*\{[\s\S]*?\n\s*\},/);
    expect(reqQuitMatch?.[0]).toContain('_quitAfterQueueClose = true');
    expect(appSrc).toMatch(/onDismiss:\s*\(\)\s*=>\s*\{\s*DESK\.cancelCloseApp\?\.\(\);\s*\},\s*onReplaced:\s*\(\)\s*=>\s*\{\s*DESK\.cancelCloseApp\?\.\(\);\s*\}/);
  });
});

describe('P1/P2：混音器、時間軸群組 M/S、WCPreview、字型預載與離屏檢查同步', () => {
  beforeAll(() => {
    document.body.innerHTML = readFileSync(path.resolve('index.html'), 'utf8');
    HTMLCanvasElement.prototype.getContext = function () {
      return {
        save: vi.fn(), restore: vi.fn(), scale: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
        beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fill: vi.fn(),
        fillText: vi.fn(), drawImage: vi.fn(), setLineDash: vi.fn(), rect: vi.fn(), clip: vi.fn(),
        measureText: () => ({ width: 0 }),
        fillStyle: '', strokeStyle: '', font: '', textAlign: '', textBaseline: '', lineWidth: 1, globalAlpha: 1,
      };
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('mixerAdjustAllDb 不寫入 ANaN，且群組音量滾輪連滾多格只記一筆 History', async () => {
    vi.useFakeTimers();
    try {
      const { State } = await import('../src/state.js');
      const { History } = await import('../src/history.js');
      const { renderMixer, mixerAdjustAllDb } = await import('../src/mixer.js');
      const { on } = await import('../src/events.js');
      const historyLabels = [];
      let listening = true;
      on('history:record', label => { if (listening) historyLabels.push(label); });

      State.audioProject = {
        trackCount: 2,
        buses: [
          { id: 'b1', name: 'A1', volume: 1, muted: false, solo: false },
          { id: 'b2', name: 'A2', volume: 1, muted: false, solo: false },
        ],
        exportLayout: {
          streams: [
            { id: 'g1', name: '國語 2.0', role: 'FM', lang: 'zh-TW', layout: 'stereo', busIds: ['b1', 'b2'], enabled: true, volume: 1, muted: false, solo: false },
          ],
        },
        sourceMaps: {},
        monitor: { mode: 'all', groupIds: [], lfeEnabled: true, monoCheck: false },
      };
      document.getElementById('mixerPanel').classList.add('show');
      renderMixer();

      mixerAdjustAllDb(1);
      expect(historyLabels.at(-1)).toBe('所有音訊軌音量增加 1 dB');
      expect(historyLabels.at(-1)).not.toContain('ANaN');

      History.reset();
      const baselineLen = History.stack.length;
      for (let i = 0; i < 4; i++) {
        const volEl = document.querySelector('.mx-grp-vol');
        volEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
      }
      expect(History.stack).toHaveLength(baselineLen + 1);
      vi.advanceTimersByTime(400);
      expect(History.stack).toHaveLength(baselineLen + 1);
      expect(History.stack.at(-1)?.label).toBe('調整群組音量：國語 2.0');
      listening = false;
    } finally {
      vi.useRealTimers();
    }
  });

  it('時間軸音訊群組表頭 M/S 在成員 bus 被全靜音或單獨獨奏時仍可點擊解除', async () => {
    const { State, normalizeAudioProject } = await import('../src/state.js');
    const { drawTimeline } = await import('../src/timeline-renderer.js');

    State.duration = 10;
    State.pxPerSec = 40;
    State.tracks = [{ name: '中文', visible: true, locked: false }];
    State.videoTracks = [{ name: 'V1', visible: true, locked: false }];
    State.clips = [{ id: 'c-aud', name: 'aud.mov', path: 'C:/aud.mov', type: 'video', in: 0, out: 10, offset: 0, dur: 10, vtrack: 0, primary: true, audioSourceId: 'src-1' }];
    const groups = [
      { id: 'g1', name: '2.0-FM', role: '2.0fm', layout: 'stereo', language: '', busIds: ['b1', 'b2'], volume: 1, muted: false, solo: false },
      { id: 'g2', name: '2.0-ME', role: '2.0me', layout: 'stereo', language: '', busIds: ['b3', 'b4'], volume: 1, muted: false, solo: false },
    ];
    State.audioProject = normalizeAudioProject({
      mode: 'manual',
      buses: [
        { id: 'b1', name: 'A1', volume: 1, muted: true, solo: true },
        { id: 'b2', name: 'A2', volume: 1, muted: true, solo: false },
        { id: 'b3', name: 'A3', volume: 1, muted: false, solo: false },
        { id: 'b4', name: 'A4', volume: 1, muted: false, solo: false },
      ],
      groups,
      exportLayout: { streams: groups },
      sourceMaps: {
        'src-1': {
          channels: [
            { sourceStream: 0, sourceChannel: 0, busIds: ['b1'], gain: 1, enabled: true },
            { sourceStream: 0, sourceChannel: 1, busIds: ['b2'], gain: 1, enabled: true },
            { sourceStream: 0, sourceChannel: 2, busIds: ['b3'], gain: 1, enabled: true },
            { sourceStream: 0, sourceChannel: 3, busIds: ['b4'], gain: 1, enabled: true },
          ],
        },
      },
      monitor: { mode: 'all', groupIds: [], lfeEnabled: true, monoCheck: false },
    });
    drawTimeline();
    expect(document.querySelectorAll('.agtrack-group .aggrp-mute, .agtrack-group .aggrp-solo')).toHaveLength(0);
    expect(document.querySelectorAll('.agtrack-group .aggrp-lock')).toHaveLength(2);

    const { renderMixer } = await import('../src/mixer.js');
    document.getElementById('mixerPanel')?.classList.add('show');
    renderMixer();

    const muteBtn = document.querySelector('#mixerStrips .mx-grp-mute');
    expect(muteBtn?.classList.contains('on')).toBe(true);
    muteBtn.click();
    expect(State.audioProject.buses.slice(0, 2).every(b => !b.muted)).toBe(true);
    expect(State.audioProject.exportLayout.streams[0].muted).toBe(false);

    renderMixer();
    const soloBtn = document.querySelector('#mixerStrips .mx-grp-solo');
    expect(soloBtn?.classList.contains('on')).toBe(true);
    soloBtn.click();
    expect(State.audioProject.buses.slice(0, 2).every(b => !b.solo)).toBe(true);
    expect(State.audioProject.exportLayout.streams[0].solo).toBe(false);
  });

  it('WCPreview 在 mpv 合成層缺 proxy URL 時不設 _needsMoreTicks 避免暫停空轉', async () => {
    const { WCPreview } = await import('../src/decode/player.js');
    const { State } = await import('../src/state.js');
    const { Media } = await import('../src/media.js');

    const canvas = document.getElementById('previewCanvas');
    canvas.getBoundingClientRect = () => ({ width: 640, height: 360, left: 0, top: 0, right: 640, bottom: 360 });
    canvas.getContext = () => ({
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      fillStyle: '#000',
      globalAlpha: 1,
    });

    State.videoTracks = [
      { name: 'V1', visible: true, locked: false, opacity: 1 },
      { name: 'V2', visible: true, locked: false, opacity: 0.8 },
    ];
    State.clips = [
      { id: 'v1', type: 'video', in: 0, out: 10, offset: 0, dur: 10, vtrack: 0, primary: true },
      { id: 'v2', type: 'video', in: 0, out: 10, offset: 0, dur: 10, vtrack: 1 },
    ];
    const mpvSpy = vi.spyOn(Media, 'mpvMode', 'get').mockReturnValue(true);
    const displaySpy = vi.spyOn(Media, 'displayTime').mockReturnValue(1);
    const gapSpy = vi.spyOn(Media, 'inGap').mockReturnValue(false);
    try {
      WCPreview.canvas = canvas;
      WCPreview.ctx = canvas.getContext('2d');
      WCPreview.tick();
      expect(WCPreview.needsTick()).toBe(false);

      const { on } = await import('../src/events.js');
      let wakes = 0;
      let listening = true;
      on('ticker:wake', () => { if (listening) wakes++; });
      try {
        Media._syncClipProxyUrl(State.clips[0], 'http://127.0.0.1/proxy.mp4');
        expect(wakes).toBeGreaterThan(0);
      } finally {
        listening = false;
      }
    } finally {
      mpvSpy.mockRestore();
      displaySpy.mockRestore();
      gapSpy.mockRestore();
    }
  });

  it('commitCueTimeEdit 同序快徑在目標字幕列離屏（虛擬捲動未掛載）時仍更新檢查面板與角標', async () => {
    const { State } = await import('../src/state.js');
    const { commitCueTimeEdit, renderSubList, renderCheckPanel } = await import('../src/subtitles.js');

    State.tracks = [{ name: '中文', visible: true, locked: false }];
    State.listTrack = 0;
    State.fps = 25;
    State.cues = Array.from({ length: 120 }, (_, i) => ({
      id: `cue-${i}`,
      track: 0,
      start: i === 0 ? 0.2 : i * 2,
      end: i === 0 ? 2.5 : i * 2 + 1,
      timed: true,
      text: `第 ${i + 1} 句`,
    }));
    const sublist = document.getElementById('sublist');
    Object.defineProperty(sublist, 'clientHeight', { configurable: true, value: 300 });
    sublist.scrollTop = 3000;
    renderSubList();
    // 確認 cue-0 不在目前虛擬視窗 DOM 內
    expect(sublist.querySelector('[data-id="cue-0"]')).toBeNull();

    const checkPanel = document.getElementById('checkPanel');
    checkPanel.classList.add('show');
    renderCheckPanel();
    expect(Number(document.getElementById('checkPanelBadge')?.textContent)).toBeGreaterThan(0);

    // 縮短離屏 cue-0 的終點解除重疊，不改變排序位置，驗證同序快徑離屏更新檢查面板
    State.cues[0].end = 1.5;
    commitCueTimeEdit(State.cues[0], 'start');
    expect(document.getElementById('checkPanelBadge')?.hidden).toBe(true);
  });

  it('refreshMpvSubs 應為軌道或字幕引用的非預設內建字型預先觸發 ensureFontLoaded', async () => {
    const src = readFileSync(path.resolve('src/video-renderer.js'), 'utf8');
    const refreshBlock = src.slice(src.indexOf('export function refreshMpvSubs'), src.indexOf('export function _stageRect'));
    expect(refreshBlock).toContain('ensureFontLoaded(');
  });

  it('暫停後重新開啟混音器面板不殘留上一次播放的凍結高電平', async () => {
    const { State } = await import('../src/state.js');
    const { Media } = await import('../src/media.js');
    const { renderMixer, updateMeters } = await import('../src/mixer.js');

    State.audioProject = {
      trackCount: 1,
      buses: [{ id: 'b1', name: 'A1', volume: 1, muted: false, solo: false }],
      exportLayout: { streams: [] },
      sourceMaps: {},
      monitor: { mode: 'all', groupIds: [], lfeEnabled: true, monoCheck: false },
    };
    const panel = document.getElementById('mixerPanel');
    panel.classList.add('show');
    renderMixer();

    // 模擬播放中出現高電平，接著隱藏面板後暫停，再重新開啟面板
    const origPlaying = Media.playing;
    const origInterp = Media.projectAudioInterpretation;
    const origTracks = Media.tracks;
    try {
      Media.playing = true;
      const fakeAnalyser = { fftSize: 256, getFloatTimeDomainData: buf => buf.fill(0.5) };
      Media.tracks = [{ id: 't1', audioSourceId: 's1', sourceStream: 0, sourceChannel: 0, analyser: fakeAnalyser }];
      Media.projectAudioInterpretation = () => ({
        busState: () => ({ audible: true, gain: 1 }),
        routedTrackStatesForBus: () => [{ track: Media.tracks[0], audible: true, gain: 1 }],
      });
      updateMeters();
      const maskDuringPlay = parseFloat(document.querySelector('.mx-mask').style.height);
      expect(maskDuringPlay).toBeLessThan(95);

      // 關閉混音器面板、停止播放，再重新打開混音器
      panel.classList.remove('show');
      updateMeters();
      Media.playing = false;
      panel.classList.add('show');
      renderMixer();
      const maskAfterReopen = parseFloat(document.querySelector('.mx-mask').style.height);
      expect(maskAfterReopen).toBe(100);
    } finally {
      Media.playing = origPlaying;
      Media.projectAudioInterpretation = origInterp;
      Media.tracks = origTracks;
    }
  });
});
