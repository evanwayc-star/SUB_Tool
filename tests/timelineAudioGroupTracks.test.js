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
    // 單組監聽 5.1FM 時，時間軸群組列頭不顯示 S 按鈕
    expect(document.querySelectorAll('#tlGutterAtracks .aggrp-solo')).toHaveLength(0);

    // 點擊第二軌監聽燈 → 切換監聽至 2.0FM-國語
    gutters[1].querySelector('.aggrp-mon-dot').click();
    expect(State.audioProject.monitor.mode).toBe('group');
    expect(State.audioProject.monitor.groupIds).toEqual([g20.id]);

    // Ctrl+點擊第一軌監聽燈 → 疊聽 2.0FM-國語 + 5.1FM-國語（多組同時監聽才顯示群組 S）
    Timeline.drawTimeline();
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[0]
      .querySelector('.aggrp-mon-dot')
      .dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    expect(State.audioProject.monitor.groupIds).toEqual([g20.id, g51.id]);

    // 群組 Mute / Solo
    Timeline.drawTimeline();
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[0].querySelector('.aggrp-mute').click();
    expect(g51.muted).toBe(true);
    document.querySelectorAll('#tlGutterAtracks .agtrack-group')[1].querySelector('.aggrp-solo').click();
    expect(g20.solo).toBe(true);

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

    // 新增第 3 條空專案群組 2.0ME (A9–A10) → 時間軸顯示第 3 條待命音軌列
    const adapter3 = AudioRoutingModel.createProjectAdapter(State.audioProject);
    adapter3.setBusCount(10);
    const cur = adapter3.current();
    adapter3.setStreams([
      ...cur.exportLayout.streams,
      { id: 'grp-me', role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME', busIds: [cur.buses[8].id, cur.buses[9].id] },
    ]);
    State.audioProject = adapter3.current();
    Timeline.drawTimeline();
    const threeGutters = [...document.querySelectorAll('#tlGutterAtracks .agtrack-group')];
    expect(threeGutters).toHaveLength(3);
    expect(threeGutters[0].classList.contains('is-project-group')).toBe(true);
    expect(threeGutters[0].querySelector('.audio-config-btn').classList.contains('is-source')).toBe(true);
    expect(threeGutters[2].classList.contains('is-project-group')).toBe(true);
    expect(threeGutters[2].querySelector('.audio-config-btn').classList.contains('is-project')).toBe(true);
    expect(threeGutters[2].querySelector('.aggrp-name').textContent).toBe('2.0ME');
    expect(threeGutters[2].querySelector('.aggrp-range').textContent).toBe('A9–A10');
    expect(document.querySelectorAll('#tlAtracks .audio-group-empty-hint')).toHaveLength(1);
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
});
