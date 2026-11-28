// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/timeline-renderer.js', () => ({ drawTimeline: vi.fn(), updatePlayhead: vi.fn() }));
vi.mock('../src/notes.js', () => ({ renderNotes: vi.fn() }));

let Media, State, WCPreview, desk, finishIngest;

beforeAll(async () => {
  document.body.innerHTML = readFileSync('index.html', 'utf8');
  const video = document.getElementById('video');
  for (const [key, value] of Object.entries({
    duration: 120,
    readyState: 4,
    videoWidth: 1920,
    videoHeight: 1080,
  })) {
    Object.defineProperty(video, key, { configurable: true, writable: true, value });
  }
  video.pause = vi.fn();
  video.play = vi.fn(async () => {});
  video.load = vi.fn();
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  window.AudioContext = class {
    constructor() { this.state = 'running'; this.destination = {}; this.currentTime = 0; }
    createGain() { return { ...node(), gain: { value: 1 } }; }
    createAnalyser() { return { ...node(), fftSize: 2048, getFloatTimeDomainData: buf => buf.fill(0) }; }
    createMediaElementSource() { return { ...node(), channelCount: 6 }; }
    createChannelSplitter() { return node(); }
    createChannelMerger() { return node(); }
    resume() {}
  };
  desk = {
    isDesktop: true,
    stat: async () => ({ exists: true, size: 6_000_000_000 }),
    probe: async () => ({
      duration: 120,
      video: { codec: 'h264', fps: 29.97, width: 1920, height: 1080 },
      audio: [{ channels: 6, title: '5.1 FM' }, { channels: 2, title: '2.0 FM' }],
    }),
    fileURL: async p => 'subtool-local://resource/' + encodeURIComponent(p),
    ingest: vi.fn(() => new Promise(resolve => { finishIngest = resolve; })),
    waveAudio: async () => { throw new Error('no legacy wave'); },
    mpv: { detect: async () => ({ available: false, supported: false, exe: null }) },
  };
  Object.defineProperty(window, 'subtool', { configurable: true, value: desk });
  ({ Media } = await import('../src/media.js'));
  ({ State } = await import('../src/state.js'));
  ({ WCPreview } = await import('../src/decode/player.js'));
});

beforeEach(() => {
  desk.ingest.mockImplementation(() => new Promise(resolve => { finishIngest = resolve; }));
  Object.defineProperty(window, 'subtool', { configurable: true, value: desk });
  State.audioProject = null;
  State.projectCanvas = null;
  State.clips = [];
  State.cues = [];
  State.notes = [];
});

afterEach(() => {
  const video = document.getElementById('video');
  delete video.audioTracks;
  WCPreview.disposeAll();
  Media.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('macOS 無 mpv 環境：多音軌即時監聽與單軌硬體直出', () => {
  it('背景 .m4a 快取尚未完成前，即可分頻監聽 5.1 與第 2 條 2.0 音軌，完成後無縫交接快取檔', async () => {
    const video = document.getElementById('video');
    Object.defineProperty(video, 'audioTracks', {
      configurable: true,
      value: [{ enabled: true }, { enabled: false }],
    });
    const createdAudios = [];
    class MultiTrackAudio {
      constructor() {
        this.readyState = 4;
        this.duration = 120;
        this.paused = true;
        this.src = '';
        this.currentTime = 0;
        this.volume = 1;
        this.audioTracks = [{ enabled: true }, { enabled: false }];
        createdAudios.push(this);
      }
      addEventListener() {}
      removeEventListener() {}
      pause() { this.paused = true; }
      load() {}
      play() { this.paused = false; return Promise.resolve(); }
    }
    vi.stubGlobal('Audio', MultiTrackAudio);

    await Media.loadDesktopMedia('/Users/evan/Desktop/Video/sample_51_20.mp4');

    // 背景 ingest 尚未完成前，8 條聲道（Stream 0 Ch 0..5 + Stream 1 Ch 0..1）已全部就緒可播
    expect(Media.pendingChannels).toEqual([]);
    expect(Media.tracks.map(t => `${t.sourceStream}:${t.sourceChannel}`)).toEqual([
      '0:0', '0:1', '0:2', '0:3', '0:4', '0:5', '1:0', '1:1',
    ]);
    expect(createdAudios).toHaveLength(2);
    expect(createdAudios[0].audioTracks.map(t => t.enabled)).toEqual([true, false]);
    expect(createdAudios[1].audioTracks.map(t => t.enabled)).toEqual([false, true]);
    expect(video.muted).toBe(true);

    // 使用者在聲道設定中只啟用第 2 條音軌（1:0、1:1）並將 5.1 靜音時，1:0 與 1:1 立即有輸出增益
    const sourceId = State.clips[0].audioSourceId;
    const busA1 = State.audioProject.buses[0].id;
    const busA2 = State.audioProject.buses[1].id;
    for (const route of State.audioProject.sourceMaps[sourceId].channels) {
      if (route.sourceStream === 1) {
        route.enabled = true;
        route.busIds = [route.sourceChannel === 0 ? busA1 : busA2];
      } else {
        route.enabled = false;
        route.busIds = [];
      }
    }
    Media.applyGains();
    expect(Media.tracks.slice(0, 6).map(t => t.gain.gain.value)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(Media.tracks.slice(6, 8).map(t => t.gain.gain.value)).toEqual([1, 1]);

    // 背景 ingest 完成後，保留使用者音量／靜音狀態並無縫切換至單聲道快取檔
    Media.tracks[6].volume = 0.75;
    finishIngest({
      channels: [
        ...Array.from({ length: 6 }, (_, ch) => ({ file: `/cache/ch_0${ch + 1}.m4a`, sourceStream: 0, sourceChannel: ch })),
        { file: '/cache/ch_07.m4a', sourceStream: 1, sourceChannel: 0 },
        { file: '/cache/ch_08.m4a', sourceStream: 1, sourceChannel: 1 },
      ],
    });
    await vi.waitFor(() => expect(Media.tracks.every(t => typeof t.file === 'string')).toBe(true));
    expect(Media.tracks[6].file).toBe('/cache/ch_07.m4a');
    expect(Media.tracks[6].volume).toBe(0.75);
  });

  it('單一無疊層片段已由 <video> 就緒呈現時，WCPreview 讓回原生 <video> 避免軟體解碼與雙層 Canvas 卡頓', async () => {
    const video = document.getElementById('video');
    const canvas = document.getElementById('previewCanvas');
    Object.defineProperty(canvas, 'parentElement', {
      configurable: true,
      value: { clientWidth: 1280, clientHeight: 720 },
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillRect: vi.fn(), drawImage: vi.fn(), save: vi.fn(), restore: vi.fn(),
      beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
    });
    WCPreview.canvas = null;
    WCPreview.ctx = null;

    await Media.loadDesktopMedia('/Users/evan/Desktop/Video/sample_51_20.mp4');
    Object.defineProperty(video, 'readyState', { configurable: true, value: 4 });

    WCPreview.tick();
    expect(WCPreview.mode).toBe('video');
    expect(Media.webCodecsTakeover()).toBe(false);
    expect(canvas.style.display).toBe('none');

    // 一旦片段設定淡出（需要合成，且 t=0 時 alpha=1），WCPreview 立即啟動合成流程
    State.clips[0].fadeOut = 1.0;
    WCPreview.sources.set(`${video.src}#0`, {
      state: 'ready',
      request: vi.fn(() => ({ timestamp: 0, duration: 33367, displayWidth: 1920, displayHeight: 1080 })),
    });
    WCPreview.tick();
    expect(WCPreview.mode).toBe('wc');
    expect(Media.webCodecsTakeover()).toBe(true);
  });

  it('NTSC 有理數時基（如 1/11988）微秒無條件捨去落在前一格時，自動推進 2us 完成呈現而不死結於定位中', async () => {
    const { createNativePreviewRuntime } = await import('../src/media-player-adapter.js');
    const callbacks = [];
    const seeks = [];
    let currentTime = 0;
    const videoEl = new EventTarget();
    videoEl.src = 'subtool-local://resource/ntsc_11988.mp4';
    videoEl.duration = 5897.16383;
    videoEl.paused = true;
    videoEl.seeking = false;
    videoEl.readyState = 4;
    Object.defineProperty(videoEl, 'currentTime', {
      get: () => currentTime,
      set: v => {
        // 模擬 Chromium 將 currentTime 截斷為整數微秒
        currentTime = Math.floor(v * 1e6 + 1e-7) / 1e6;
        seeks.push(currentTime);
      },
    });
    videoEl.requestVideoFrameCallback = cb => { callbacks.push(cb); return callbacks.length; };
    videoEl.cancelVideoFrameCallback = vi.fn();

    const runtime = createNativePreviewRuntime({ video: videoEl, mpv: null });
    // 第 2749 格精確 PTS 為 2749 * 400 / 11988 = 91.7250583917...，索引四捨五入為 91.725058
    const frameStart = 91.725058;
    const frameDuration = 0.033367;
    const pending = runtime.present(frameStart, {
      tolerance: 1.5 / (30000 / 1001),
      frameTarget: 91.75833333333334,
      frameStart,
      frameDuration,
    });

    // 初次 currentTime=91.725058 因小於 91.7250583917，Chromium 回報第 2748 格 91.691692
    expect(seeks).toEqual([91.725058]);
    callbacks.shift()(0, { mediaTime: 91.691692 });

    // 必須自動微幅推進 +2us（91.72506）進入第 2749 格區間，避免暫停態永遠等不到下一次 rVFC
    expect(seeks).toEqual([91.725058, 91.72506]);
    callbacks.shift()(0, { mediaTime: 91.725058 });

    await expect(pending).resolves.toEqual({
      backend: 'html5',
      presentedSourceTime: 91.725058,
      presentedSourceDuration: frameDuration,
    });

    // 同位置再次 present（例如開啟專案定位完成後立即按下播放）可直接重用暫停畫格證據
    const second = await runtime.present(frameStart, {
      tolerance: 1.5 / (30000 / 1001),
      frameTarget: 91.75833333333334,
      frameStart,
      frameDuration,
    });
    expect(second.presentedSourceTime).toBe(91.725058);
    expect(seeks).toHaveLength(2);
  });
});
