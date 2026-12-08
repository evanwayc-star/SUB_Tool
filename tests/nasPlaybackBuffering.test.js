// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindPreviewStatusView } from '../src/preview-status-view.js';

const require = createRequire(import.meta.url);
const { createMpvHost } = require('../electron/mpv-host.js');

vi.mock('../src/ui.js', () => ({
  renderCurrentTimecode: vi.fn(),
  setStatus: vi.fn(),
  setMediaProcessingStatus: vi.fn(),
  showToast: vi.fn(),
  showOsd: vi.fn(),
  openModal: vi.fn(),
  closeModal: vi.fn(),
}));
vi.mock('../src/timeline-renderer.js', () => ({
  drawTimeline: vi.fn(),
  updatePlayhead: vi.fn(),
}));

const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
const flush = async () => { for (let n = 0; n < 16; n++) await Promise.resolve(); };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function createNasPlaybackFixture({ channelCount = 6, seekLatencyMs = 180 } = {}) {
  vi.useFakeTimers();
  vi.resetModules();
  document.head.innerHTML = `<style>${readFileSync('src/styles.css', 'utf8')}</style>`;
  document.body.innerHTML = readFileSync('index.html', 'utf8');
  const video = document.getElementById('video');
  video.pause = vi.fn();
  video.play = vi.fn(async () => {});
  video.load = vi.fn();

  const elements = [];
  const seekCounts = [];
  let nativeEvent;
  let mpvTime = 4.0;
  let mpvPaused = true;

  class NasAudioElement extends EventTarget {
    constructor() {
      super();
      const idx = elements.length;
      this.idx = idx;
      this.src = `file:////NAS/Share/.subtool_Cache/channel-${idx}.m4a`;
      this._time = 0;
      this.duration = 120;
      this.readyState = 4;
      this.seeking = false;
      this.paused = true;
      seekCounts[idx] = 0;
      elements.push(this);
    }
    get currentTime() { return this._time; }
    set currentTime(value) {
      this._time = value;
      seekCounts[this.idx]++;
      this.seeking = true;
      this.readyState = 1;
      setTimeout(() => {
        this.seeking = false;
        this.readyState = 4;
        this.dispatchEvent(new Event('seeked'));
        this.dispatchEvent(new Event('canplay'));
      }, seekLatencyMs);
    }
    play = vi.fn(async () => { this.paused = false; });
    pause = vi.fn(() => { this.paused = true; });
    load = vi.fn();
    advance(sec) { if (!this.paused && !this.seeking && this.readyState >= 3) this._time += sec; }
  }

  const context = {
    state: 'running',
    currentTime: 0,
    destination: {},
    resume: vi.fn(),
    createGain: () => ({ ...node(), gain: { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() } }),
    createAnalyser: () => ({ ...node(), fftSize: 2048, getFloatTimeDomainData: buf => buf.fill(0) }),
    createMediaElementSource: () => node(),
    createChannelSplitter: () => node(),
    createChannelMerger: () => node(),
  };
  window.AudioContext = function () { return context; };
  vi.stubGlobal('Audio', NasAudioElement);

  const mpv = {
    launch: vi.fn(async () => ({ ok: true, duration: 120, sourceSessionId: 'nas-mother-1' })),
    loadfile: vi.fn(async () => ({ ok: true, duration: 120, sourceSessionId: 'nas-mother-1' })),
    play: vi.fn(async () => {
      await new Promise(r => setTimeout(r, 25));
      mpvPaused = false;
      return { ready: true, sourceTime: mpvTime };
    }),
    pause: vi.fn(async () => {
      mpvPaused = true;
    }),
    seek: vi.fn(async t => { mpvTime = t; return true; }),
    direction: vi.fn(async () => true),
    present: vi.fn(async t => { mpvTime = t; return { backend: 'mpv', presentedSourceTime: t }; }),
    audioMix: vi.fn(async () => true),
    mute: vi.fn(async () => {}),
    quit: vi.fn(async () => {}),
    onEvent: vi.fn(cb => { nativeEvent = cb; }),
  };
  const desktop = { isDesktop: true, mpv };
  Object.defineProperty(window, 'subtool', { configurable: true, value: desktop });

  const { Media } = await import('../src/media.js');
  const { State, resetAudioProject, ensureAudioSourceMap } = await import('../src/state.js');
  const { activateMpvTransport } = await import('../src/media-player-adapter.js');
  const { Seq } = await import('../src/sequence.js');
  const { on } = await import('../src/events.js');

  Media.reset();
  resetAudioProject();
  State.duration = 120;
  State.fps = 24;
  State.dropFrame = false;
  State.muted = false;
  State.previewMode = 'original';

  const root = document.getElementById('previewStatus');
  const statusView = bindPreviewStatusView({
    root,
    readState: () => Media.previewState(),
    setMode: m => Media.setPreviewMode(m),
    now: () => Date.now(),
  });
  on('media:preview-state', () => statusView.update());

  const nasPath = '\\\\NAS\\Movies\\MightyTrucks_FTR_24p_51FM+ME51.mov';
  const adapter = activateMpvTransport(desktop, video);
  adapter.onEvent(e => Media.observeMpvEvent(e));
  await adapter.enterMpv({ src: nasPath });

  const clip = Seq.add({
    id: 'nas-clip',
    name: 'MightyTrucks_FTR_24p_51FM+ME51.mov',
    path: nasPath,
    primary: true,
    dur: 120,
    in: 0,
    out: 120,
    offset: 0,
    vtrack: 0,
    audioSrc: 'video',
    audioSourceId: 'nas-audio',
  });
  Media.activeClipId = clip.id;
  Media._mpvPath = nasPath;
  Media.ensureCtx();

  if (channelCount > 0) {
    const chDesc = Array.from({ length: channelCount }, (_, i) => ({ sourceStream: 0, sourceChannel: i }));
    ensureAudioSourceMap(clip.audioSourceId, chDesc);
    for (let c = 0; c < channelCount; c++) {
      Media.tracks.push({
        kind: 'element',
        source: 'video',
        audioSourceId: clip.audioSourceId,
        sourceStream: 0,
        sourceChannel: c,
        el: new NasAudioElement(),
        gain: context.createGain(),
        muted: false,
        solo: false,
        volume: 1,
      });
    }
  }

  const emitMpv = (name, data) => nativeEvent({
    event: 'property-change',
    name,
    data,
    sourceSessionId: 'nas-mother-1',
  });

  const stepWorld = async (dtSec = 0.04) => {
    await vi.advanceTimersByTimeAsync(Math.round(dtSec * 1000));
    if (!mpvPaused) {
      mpvTime = Number((mpvTime + dtSec).toFixed(4));
      emitMpv('time-pos', mpvTime);
    }
    for (const el of elements) el.advance(dtSec);
    context.currentTime += dtSec;
    Media.seqTick();
    Media.syncAudioDrift();
    statusView.update();
  };

  return {
    Media, State, Seq, clip, adapter, mpv, elements, seekCounts, root, statusView,
    getMpvTime: () => mpvTime,
    setMpvTime: v => { mpvTime = v; },
    setMpvPaused: v => { mpvPaused = v; },
    emitMpv,
    stepWorld,
    dispose: () => {
      statusView.dispose();
      Media.reset();
      delete window.subtool;
    },
  };
}

describe('NAS 原片連續播放緩衝恢復與 mpv 網路串流佇列診斷', () => {
  it('NAS 原片短暫緩衝恢復時：鎖住復原畫格一次對齊 6 聲道，不重複重拉亦不誤閃「等待影片…」', async () => {
    const f = await createNasPlaybackFixture({ channelCount: 6, seekLatencyMs: 180 });
    try {
      f.statusView.update();
      expect(f.root.querySelector('[data-preview-source]').textContent).toBe('NAS 原片');

      const pSeek = f.Media.seek(4.0);
      await vi.advanceTimersByTimeAsync(20);
      await pSeek;
      f.Media.play();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(f.Media.playing).toBe(true);
      expect(f.elements.every(el => !el.paused)).toBe(true);

      f.seekCounts.fill(0);
      const waitTextsSeen = [];
      const recordWait = () => {
        const waitEl = f.root.querySelector('[data-preview-wait]');
        if (waitEl && !waitEl.hidden && waitEl.textContent) {
          waitTextsSeen.push(waitEl.textContent);
        }
      };

      // 播放至 10.00s 時發生 60ms 短暫網路緩衝抖動（paused-for-cache: true -> 60ms 後 false）
      f.setMpvTime(10.0);
      f.emitMpv('time-pos', 10.0);
      f.emitMpv('paused-for-cache', true);
      await vi.advanceTimersByTimeAsync(60);
      recordWait();

      f.emitMpv('paused-for-cache', false);
      for (let step = 1; step <= 15; step++) {
        await f.stepWorld(0.04);
        recordWait();
      }
      await flush();

      // 1. 60ms 抖動恢復後不應誤報「等待影片…」
      expect(waitTextsSeen).not.toContain('等待影片…');
      // 2. 6 條 NAS 聲道只各 seek 1 次，無重複取消與後續漂移重拉風暴
      expect(f.seekCounts).toEqual([1, 1, 1, 1, 1, 1]);
      // 3. 所有聲道與 mpv 時鐘保持鎖定同步前進
      expect(f.elements.every(el => !el.paused)).toBe(true);
      for (const el of f.elements) {
        expect(Math.abs(el.currentTime - f.getMpvTime())).toBeLessThanOrEqual(0.08);
      }
    } finally {
      f.dispose();
    }
  });

  it('低於 120ms 的純 core-idle 微幅抖動不會中斷或重拉 NAS 聲道', async () => {
    const f = await createNasPlaybackFixture({ channelCount: 6, seekLatencyMs: 180 });
    try {
      const pSeek = f.Media.seek(2.0);
      await vi.advanceTimersByTimeAsync(20);
      await pSeek;
      f.Media.play();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(f.elements.every(el => !el.paused)).toBe(true);

      f.seekCounts.fill(0);
      for (const el of f.elements) el.pause.mockClear();

      // D3D11 / WASAPI 常見的 70ms 純 core-idle 瞬態（無 paused-for-cache / seeking）
      f.emitMpv('core-idle', true);
      await vi.advanceTimersByTimeAsync(70);
      f.emitMpv('core-idle', false);
      for (let step = 1; step <= 8; step++) {
        await f.stepWorld(0.04);
      }
      await flush();

      expect(f.seekCounts).toEqual([0, 0, 0, 0, 0, 0]);
      for (const el of f.elements) {
        expect(el.pause).not.toHaveBeenCalled();
        expect(el.paused).toBe(false);
      }
    } finally {
      f.dispose();
    }
  });

  it('背景聲道尚未抽取完成時（純 mpv 原音直出）：緩衝恢復 0ms 直接解除，不送多餘起播往返', async () => {
    const f = await createNasPlaybackFixture({ channelCount: 0 });
    try {
      const pSeek = f.Media.seek(1.0);
      await vi.advanceTimersByTimeAsync(20);
      await pSeek;
      f.Media.play();
      await vi.advanceTimersByTimeAsync(60);
      await flush();
      const playCallsBefore = f.mpv.play.mock.calls.length;
      const pauseCallsBefore = f.mpv.pause.mock.calls.length;

      f.emitMpv('paused-for-cache', true);
      expect(f.Media.previewState().phase).toBe('video');

      f.emitMpv('paused-for-cache', false);
      expect(f.Media.previewState().phase).toBe('playing');
      expect(f.mpv.play).toHaveBeenCalledTimes(playCallsBefore);
      expect(f.mpv.pause).toHaveBeenCalledTimes(pauseCallsBefore);
    } finally {
      f.dispose();
    }
  });

  it('播放途中遇 NAS 180ms 尋道延遲導致初次落後時，syncElements 以前瞻補償單次收斂而不陷入無限重拉', async () => {
    const f = await createNasPlaybackFixture({ channelCount: 2, seekLatencyMs: 180 });
    try {
      const pSeek = f.Media.seek(5.0);
      await vi.advanceTimersByTimeAsync(20);
      await pSeek;
      f.Media.play();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      f.seekCounts.fill(0);

      // 模擬播放中 mpv 持續前進，而聲道發生一次 0.25s 滯後觸發 startElements（每次 NAS seek 耗時 180ms）
      f.setMpvTime(8.0);
      f.emitMpv('time-pos', 8.0);
      for (const el of f.elements) el._time = 7.70;
      f.Media.syncAudioDrift();

      // 推進 20 個 frame（800ms）：第 1 次 seek 測得 180ms 延遲，第 2 次自動前瞻 +0.18s 後即與 mpv 完全貼齊並穩定播放
      for (let step = 1; step <= 20; step++) {
        await f.stepWorld(0.04);
      }
      await flush();

      expect(Math.max(...f.seekCounts)).toBeLessThanOrEqual(2);
      expect(f.elements.every(el => !el.paused)).toBe(true);
      for (const el of f.elements) {
        expect(Math.abs(el.currentTime - f.getMpvTime())).toBeLessThanOrEqual(0.08);
      }
    } finally {
      f.dispose();
    }
  });

  it('mpv-host 對 UNC 網路原片啟用 4MiB 讀取緩衝、30s 預讀、音訊佇列與 512MiB 快取上限', async () => {
    class FakeWindow {
      constructor() {
        this.destroyed = false;
        this.webContents = { executeJavaScript: vi.fn(() => Promise.resolve()), setZoomFactor: vi.fn() };
        this.setIgnoreMouseEvents = vi.fn();
        this.setMenu = vi.fn();
        this.loadURL = vi.fn(() => Promise.resolve());
        this.setBounds = vi.fn();
        this.setShape = vi.fn();
        this.show = vi.fn();
        this.showInactive = vi.fn();
        this.hide = vi.fn();
        this.moveTop = vi.fn();
        this.destroy = vi.fn(() => { this.destroyed = true; });
      }
      isDestroyed() { return this.destroyed; }
      getNativeWindowHandle() { return Buffer.from([0x34, 0x12, 0, 0, 0, 0, 0, 0]); }
    }

    const spawnedArgs = [];
    const ipcCommands = [];
    let entryId = 0;
    let loadedPath = null;
    let tempId = 0;

    const host = createMpvHost({
      BrowserWindow: FakeWindow,
      getMainWindow: () => ({ isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0 }) }),
      supported: () => true,
      findExecutable: () => 'C:/bundle/mpv.exe',
      fontsDir: () => 'C:/fonts',
      ensureTmp: vi.fn(),
      tmpDir: 'C:/tmp',
      tempFiles: new Set(),
      guideHtml: '<!doctype html>',
      temporaryFiles: {
        create: ext => ({ file: `C:/tmp/subtool-${++tempId}.${ext}` }),
        write: vi.fn(),
        stream: () => null,
        remove: vi.fn(),
      },
      fs: { writeFileSync: vi.fn(), createWriteStream: () => null },
      path: { join: (...parts) => parts.join('/') },
      url: { pathToFileURL: filePath => ({ href: 'file:///' + filePath }) },
      log: vi.fn(),
      delay: async () => {},
      setTimer: () => 0,
      clearTimer: vi.fn(),
      describeSource: async () => ({ duration: 60, video: { fps: 24 }, audio: [{}] }),
      spawn: (_exe, args) => {
        spawnedArgs.push(args);
        const child = new EventEmitter();
        child.pid = 4321;
        child.kill = vi.fn(() => child.emit('close', 0));
        return child;
      },
      createConnection: () => {
        const socket = new EventEmitter();
        socket.destroy = vi.fn(() => socket.emit('close'));
        socket.write = vi.fn(raw => {
          const msg = JSON.parse(raw);
          ipcCommands.push(msg.command);
          if (msg.command?.[0] === 'loadfile') {
            loadedPath = msg.command[1];
            entryId++;
            queueMicrotask(() => socket.emit('data', Buffer.from(
              JSON.stringify({ event: 'start-file', playlist_entry_id: entryId }) + '\n' +
              '{"event":"file-loaded"}\n{"event":"playback-restart"}\n',
            )));
          }
          if (typeof msg.request_id !== 'number') return;
          const data = msg.command?.[0] === 'loadfile' ? { playlist_entry_id: entryId }
            : msg.command?.[1] === 'track-list' ? []
            : msg.command?.[1] === 'path' ? loadedPath
            : msg.command?.[1] === 'time-pos' ? 0
            : 60;
          queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify({ request_id: msg.request_id, data, error: 'success' }) + '\n')));
        });
        queueMicrotask(() => socket.emit('connect'));
        return socket;
      },
    });

    await host.launch({ src: '\\\\NAS\\Share\\feature.mov', bounds: { x: 0, y: 0, w: 640, h: 360 } });
    expect(spawnedArgs[0]).toEqual(expect.arrayContaining([
      '--stream-buffer-size=4MiB',
      '--demuxer-readahead-secs=30',
      '--cache-pause-wait=0.35',
      '--ad-queue-enable=yes',
      '--ad-queue-max-secs=3',
      '--demuxer-max-bytes=512MiB',
    ]));

    ipcCommands.length = 0;
    await host.loadFile('\\\\NAS\\Share\\reel2.mov');
    expect(ipcCommands).toContainEqual(['set_property', 'demuxer-max-bytes', '512MiB']);

    host.quit();
  });

  it('MXF 原片改用 128KiB stream buffer 避免 partition 隨機讀取放大，並在換片與網芳冷開逾時正確切換', async () => {
    class FakeWindow {
      constructor() {
        this.destroyed = false;
        this.webContents = { executeJavaScript: vi.fn().mockResolvedValue(undefined) };
        this.loadURL = vi.fn().mockResolvedValue(undefined);
        this.setBounds = vi.fn();
        this.setIgnoreMouseEvents = vi.fn();
        this.setShape = vi.fn();
        this.show = vi.fn();
        this.showInactive = vi.fn();
        this.hide = vi.fn();
        this.moveTop = vi.fn();
        this.destroy = vi.fn(() => { this.destroyed = true; });
      }
      isDestroyed() { return this.destroyed; }
      getNativeWindowHandle() { return Buffer.from([0x34, 0x12, 0, 0, 0, 0, 0, 0]); }
    }

    const spawnedArgs = [];
    const ipcCommands = [];
    const timerDelays = [];
    let entryId = 0;
    let loadedPath = null;
    let tempId = 0;

    const host = createMpvHost({
      BrowserWindow: FakeWindow,
      getMainWindow: () => ({ isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0 }) }),
      supported: () => true,
      findExecutable: () => 'C:/bundle/mpv.exe',
      fontsDir: () => 'C:/fonts',
      ensureTmp: vi.fn(),
      tmpDir: 'C:/tmp',
      tempFiles: new Set(),
      guideHtml: '<!doctype html>',
      temporaryFiles: {
        create: ext => ({ file: `C:/tmp/subtool-${++tempId}.${ext}` }),
        write: vi.fn(),
        stream: () => null,
        remove: vi.fn(),
      },
      fs: { writeFileSync: vi.fn(), createWriteStream: () => null },
      path: { join: (...parts) => parts.join('/') },
      url: { pathToFileURL: filePath => ({ href: 'file:///' + filePath }) },
      log: vi.fn(),
      delay: async () => {},
      setTimer: (_cb, ms) => { timerDelays.push(ms); return timerDelays.length; },
      clearTimer: vi.fn(),
      describeSource: async () => ({ duration: 6861, video: { fps: 29.97 }, audio: [{}] }),
      spawn: (_exe, args) => {
        spawnedArgs.push(args);
        const child = new EventEmitter();
        child.pid = 4322;
        child.kill = vi.fn(() => child.emit('close', 0));
        return child;
      },
      createConnection: () => {
        const socket = new EventEmitter();
        socket.destroy = vi.fn(() => socket.emit('close'));
        socket.write = vi.fn(raw => {
          const msg = JSON.parse(raw);
          ipcCommands.push(msg.command);
          if (msg.command?.[0] === 'loadfile') {
            loadedPath = msg.command[1];
            entryId++;
            queueMicrotask(() => socket.emit('data', Buffer.from(
              JSON.stringify({ event: 'start-file', playlist_entry_id: entryId }) + '\n' +
              '{"event":"file-loaded"}\n{"event":"playback-restart"}\n',
            )));
          }
          if (typeof msg.request_id !== 'number') return;
          const data = msg.command?.[0] === 'loadfile' ? { playlist_entry_id: entryId }
            : msg.command?.[1] === 'track-list' ? []
            : msg.command?.[1] === 'path' ? loadedPath
            : msg.command?.[1] === 'time-pos' ? 0
            : 6861;
          queueMicrotask(() => socket.emit('data', Buffer.from(JSON.stringify({ request_id: msg.request_id, data, error: 'success' }) + '\n')));
        });
        queueMicrotask(() => socket.emit('connect'));
        return socket;
      },
    });

    // 1. 直接啟動網芳大檔 MXF：stream-buffer-size 必為 128KiB，demuxer cache 仍維持 512MiB，逾時放寬至 30 秒
    await host.launch({ src: '\\\\Storage\\252\\feature_50GB.mxf', bounds: { x: 0, y: 0, w: 640, h: 360 } });
    expect(spawnedArgs[0]).toEqual(expect.arrayContaining([
      '--stream-buffer-size=128KiB',
      '--demuxer-max-bytes=512MiB',
      '--demuxer-readahead-secs=30',
      '--cache-pause-wait=0.35',
    ]));
    expect(spawnedArgs[0]).not.toContain('--stream-buffer-size=4MiB');
    expect(timerDelays).toContain(30000);

    // 2. 切到本機 Proxy MP4，再切回網芳 MXF：loadFile 必須在 loadfile 前動態切換 stream-buffer-size 與 demuxer-max-bytes
    ipcCommands.length = 0;
    timerDelays.length = 0;
    await host.loadFile('C:\\cache\\proxy.mp4');
    const mp4BufIdx = ipcCommands.findIndex(c => c[0] === 'set_property' && c[1] === 'stream-buffer-size' && c[2] === '4MiB');
    const mp4MaxIdx = ipcCommands.findIndex(c => c[0] === 'set_property' && c[1] === 'demuxer-max-bytes' && c[2] === '256MiB');
    const mp4LoadIdx = ipcCommands.findIndex(c => c[0] === 'loadfile');
    expect(mp4BufIdx).toBeGreaterThanOrEqual(0);
    expect(mp4MaxIdx).toBeGreaterThanOrEqual(0);
    expect(mp4BufIdx).toBeLessThan(mp4LoadIdx);
    expect(mp4MaxIdx).toBeLessThan(mp4LoadIdx);
    expect(timerDelays).toContain(8000);

    ipcCommands.length = 0;
    timerDelays.length = 0;
    await host.loadFile('\\\\Storage\\252\\feature_50GB.MXF');
    const mxfBufIdx = ipcCommands.findIndex(c => c[0] === 'set_property' && c[1] === 'stream-buffer-size' && c[2] === '128KiB');
    const mxfMaxIdx = ipcCommands.findIndex(c => c[0] === 'set_property' && c[1] === 'demuxer-max-bytes' && c[2] === '512MiB');
    const mxfLoadIdx = ipcCommands.findIndex(c => c[0] === 'loadfile');
    expect(mxfBufIdx).toBeGreaterThanOrEqual(0);
    expect(mxfMaxIdx).toBeGreaterThanOrEqual(0);
    expect(mxfBufIdx).toBeLessThan(mxfLoadIdx);
    expect(mxfMaxIdx).toBeLessThan(mxfLoadIdx);
    expect(timerDelays).toContain(30000);

    // 3. 對應網路磁碟機或本機 MXF 啟動時同樣套用 128KiB（避免磁碟機代號掛載 NAS 仍放大讀取）
    await host.launch({ src: 'Z:\\252\\feature_50GB.mxf', bounds: { x: 0, y: 0, w: 640, h: 360 } });
    expect(spawnedArgs[1]).toContain('--stream-buffer-size=128KiB');
    expect(spawnedArgs[1]).not.toContain('--stream-buffer-size=4MiB');

    host.quit();
  });
});
