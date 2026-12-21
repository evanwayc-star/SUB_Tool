// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/timeline-renderer.js', () => ({ drawTimeline: vi.fn(), updatePlayhead: vi.fn() }));
vi.mock('../src/notes.js', () => ({ renderNotes: vi.fn() }));

let Media, State, resetPlayerAdapter, desk, finishIngest;
let brokenUrls = new Set();

function installVideoStub(video) {
  let srcValue = '';
  let currentTimeValue = 0;
  let readyStateValue = 4;
  Object.defineProperty(video, 'src', {
    configurable: true,
    get() { return srcValue; },
    set(value) {
      srcValue = String(value || '');
      if (!srcValue) {
        readyStateValue = 0;
        return;
      }
      if (brokenUrls.has(srcValue)) {
        readyStateValue = 0;
        queueMicrotask(() => video.dispatchEvent(new Event('error')));
      } else {
        readyStateValue = 4;
        queueMicrotask(() => {
          video.dispatchEvent(new Event('loadedmetadata'));
          video.dispatchEvent(new Event('loadeddata'));
        });
      }
    },
  });
  Object.defineProperty(video, 'currentSrc', {
    configurable: true,
    get() { return srcValue; },
  });
  Object.defineProperty(video, 'readyState', {
    configurable: true,
    get() { return readyStateValue; },
    set(value) { readyStateValue = value; },
  });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get() { return currentTimeValue; },
    set(value) {
      currentTimeValue = Number(value) || 0;
      queueMicrotask(() => video.dispatchEvent(new Event('seeked')));
    },
  });
  Object.defineProperty(video, 'duration', { configurable: true, writable: true, value: 60 });
  Object.defineProperty(video, 'videoWidth', { configurable: true, writable: true, value: 1920 });
  Object.defineProperty(video, 'videoHeight', { configurable: true, writable: true, value: 1080 });
  video.pause = vi.fn();
  video.play = vi.fn(async () => {});
  video.load = vi.fn();
}

beforeAll(async () => {
  document.body.innerHTML = readFileSync('index.html', 'utf8');
  installVideoStub(document.getElementById('video'));
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  window.AudioContext = class {
    constructor() { this.state = 'running'; this.destination = {}; this.currentTime = 0; }
    createGain() { return { ...node(), gain: { value: 1 } }; }
    createAnalyser() { return { ...node(), fftSize: 2048, getFloatTimeDomainData: buf => buf.fill(0) }; }
    createMediaElementSource() { return { ...node(), channelCount: 2 }; }
    createChannelSplitter() { return node(); }
    createChannelMerger() { return node(); }
    resume() {}
  };
  desk = {
    isDesktop: true,
    stat: async () => ({ exists: true, size: 250_000_000 }),
    probe: vi.fn(async () => ({
      duration: 60,
      video: { codec: 'h264', fps: 29.97, width: 1920, height: 1080 },
      audio: [{ channels: 2, title: 'Stereo' }],
    })),
    fileURL: async p => 'file://' + encodeURI(p),
    ingest: vi.fn(() => new Promise(resolve => { finishIngest = resolve; })),
    waveAudio: async () => { throw new Error('no legacy wave'); },
    mpv: { detect: async () => ({ available: false, supported: false, exe: null }) },
  };
  Object.defineProperty(window, 'subtool', { configurable: true, value: desk });
  ({ Media } = await import('../src/media.js'));
  ({ State } = await import('../src/state.js'));
  ({ resetPlayerAdapter } = await import('../src/media-player-adapter.js'));
});

beforeEach(() => {
  brokenUrls = new Set();
  State.previewMode = 'smooth';
  desk.probe.mockReset();
  desk.probe.mockResolvedValue({
    duration: 60,
    video: { codec: 'h264', fps: 29.97, width: 1920, height: 1080 },
    audio: [{ channels: 2, title: 'Stereo' }],
  });
  desk.ingest.mockReset();
  desk.ingest.mockImplementation(() => new Promise(resolve => { finishIngest = resolve; }));
  delete desk.streamIngest;
  Object.defineProperty(window, 'subtool', { configurable: true, value: desk });
  resetPlayerAdapter(desk);
  vi.stubGlobal('Audio', class FakeAudio {
    constructor() {
      this.readyState = 4;
      this.duration = 60;
      this.paused = true;
      this.src = '';
      this.currentTime = 0;
      this.volume = 1;
      this.audioTracks = [{ enabled: true }, { enabled: false }];
    }
    addEventListener() {}
    removeEventListener() {}
    pause() { this.paused = true; }
    load() {}
    play() { this.paused = false; return Promise.resolve(); }
  });
});

afterEach(() => {
  Media.reset();
  delete document.getElementById('video').audioTracks;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('macOS HTML5 原生模式 Proxy 建置與原片切換', () => {
  it('立體聲原生 MP4 秒開原片並背景建立 Proxy，完成後升級獨立聲道且可於 Proxy 預覽／原始畫質間即時切換', async () => {
    const video = document.getElementById('video');
    const sourcePath = '/Users/evan/Movies/測試 影片 (01).mp4';
    const proxyPath = '/Users/evan/Movies/.subtool_Cache/1111111111111111/generation-aaaaaaaaaaaaaaaaaaaaaaaa/proxy.mp4';

    await Media.loadDesktopMedia(sourcePath);

    expect(Media.mpvMode).toBe(false);
    expect(desk.ingest).toHaveBeenCalledWith(expect.objectContaining({
      path: sourcePath,
      needsProxy: true,
    }));
    expect(Media.previewState()).toMatchObject({
      mode: 'smooth',
      available: true,
      sourceKind: 'original',
      proxyAvailable: false,
    });
    expect(video.src).toBe('file://' + encodeURI(sourcePath));

    finishIngest({
      proxy: proxyPath,
      channels: [
        { file: '/cache/ch_01.m4a', label: 'L', sourceStream: 0, sourceChannel: 0 },
        { file: '/cache/ch_02.m4a', label: 'R', sourceStream: 0, sourceChannel: 1 },
      ],
    });

    await vi.waitFor(() => {
      expect(Media.previewState()).toMatchObject({
        mode: 'smooth',
        available: true,
        sourceKind: 'proxy',
        proxyAvailable: true,
      });
    });
    expect(video.src).toBe('file://' + encodeURI(proxyPath));
    // 獨立單聲道 element 聲道已接管，避免 Proxy 單聲道混音覆蓋立體聲分離或與原片重疊出聲
    expect(Media.tracks.map(t => t.kind)).toEqual(['element', 'element']);
    expect(video.muted).toBe(true);

    // 切換回「原始畫質」
    const toOriginal = await Media.setPreviewMode('original');
    expect(toOriginal).toBe(true);
    expect(video.src).toBe('file://' + encodeURI(sourcePath));
    expect(Media.previewState()).toMatchObject({
      mode: 'original',
      available: true,
      sourceKind: 'original',
      proxyAvailable: true,
    });
    expect(video.muted).toBe(true);

    // 再切回「Proxy 預覽」
    const toSmooth = await Media.setPreviewMode('smooth');
    expect(toSmooth).toBe(true);
    expect(video.src).toBe('file://' + encodeURI(proxyPath));
    expect(Media.previewState()).toMatchObject({
      mode: 'smooth',
      available: true,
      sourceKind: 'proxy',
      proxyAvailable: true,
    });
  });

  it('5.1 + 2.0 多音軌 MP4 在 macOS 下同時保留 8 條獨立聲道與 Proxy 切換能力', async () => {
    const video = document.getElementById('video');
    Object.defineProperty(video, 'audioTracks', {
      configurable: true,
      value: [{ enabled: true }, { enabled: false }],
    });
    desk.probe.mockResolvedValue({
      duration: 60,
      video: { codec: 'h264', fps: 29.97, width: 1920, height: 1080 },
      audio: [{ channels: 6, title: '5.1' }, { channels: 2, title: '2.0' }],
    });

    const sourcePath = '/Users/evan/Movies/show_51_20.mp4';
    const proxyPath = '/Users/evan/Movies/.subtool_Cache/2222222222222222/generation-bbbbbbbbbbbbbbbbbbbbbbbb/proxy.mp4';
    await Media.loadDesktopMedia(sourcePath);

    expect(desk.ingest).toHaveBeenCalledWith(expect.objectContaining({
      path: sourcePath,
      needsProxy: true,
    }));
    expect(Media.tracks).toHaveLength(8);
    expect(Media.previewState().available).toBe(true);

    finishIngest({
      proxy: proxyPath,
      channels: [
        ...Array.from({ length: 6 }, (_, ch) => ({ file: `/cache/ch_0${ch + 1}.m4a`, sourceStream: 0, sourceChannel: ch })),
        { file: '/cache/ch_07.m4a', sourceStream: 1, sourceChannel: 0 },
        { file: '/cache/ch_08.m4a', sourceStream: 1, sourceChannel: 1 },
      ],
    });

    await vi.waitFor(() => expect(Media.previewState().sourceKind).toBe('proxy'));
    expect(Media.tracks).toHaveLength(8);
    expect(video.src).toBe('file://' + encodeURI(proxyPath));
    expect(video.muted).toBe(true);
  });

  it('Proxy 檔無法被 <video> 讀取時自動標記失敗並回退至原始影片', async () => {
    const video = document.getElementById('video');
    const sourcePath = '/Users/evan/Movies/fallback_test.mp4';
    const badProxyPath = '/Users/evan/Movies/.subtool_Cache/3333333333333333/generation-cccccccccccccccccccccccc/proxy.mp4';
    brokenUrls.add('file://' + encodeURI(badProxyPath));

    await Media.loadDesktopMedia(sourcePath);
    finishIngest({
      proxy: badProxyPath,
      channels: [
        { file: '/cache/ch_01.m4a', label: 'L', sourceStream: 0, sourceChannel: 0 },
        { file: '/cache/ch_02.m4a', label: 'R', sourceStream: 0, sourceChannel: 1 },
      ],
    });

    await vi.waitFor(() => {
      expect(Media.previewState()).toMatchObject({
        available: true,
        sourceKind: 'original',
        proxyAvailable: false,
        proxyFailed: true,
      });
    });
    expect(video.src).toBe('file://' + encodeURI(sourcePath));
  });

  it('非原生格式（無 originalUrl）的 streamIngest 預覽不會錯誤開啟原片切換按鈕', async () => {
    desk.probe.mockResolvedValue({
      duration: 60,
      video: { codec: 'prores', fps: 29.97, width: 1920, height: 1080 },
      audio: [{ channels: 2 }],
    });
    desk.streamIngest = vi.fn(async () => ({
      streamUrl: 'file:///cache/stream.mp4',
      cached: true,
      channels: [
        { file: '/cache/ch_01.m4a', sourceStream: 0, sourceChannel: 0 },
        { file: '/cache/ch_02.m4a', sourceStream: 0, sourceChannel: 1 },
      ],
    }));

    await Media.loadDesktopMedia('/Users/evan/Movies/master.mov');
    expect(Media.previewState()).toMatchObject({
      available: false,
      sourceKind: 'proxy',
    });
  });
});
