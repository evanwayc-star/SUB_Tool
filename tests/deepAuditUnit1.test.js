// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SampleReader } from '../src/decode/demux.js';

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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Unit 1: WebCodecs paused prewarm/eviction, backward-seek reseek, and native buffering recovery', () => {
  it('SampleReader notifies onReady when a Range window finishes loading so paused ticks wake up', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(payload, {
      status: 206,
      headers: { 'content-range': 'bytes 0-7/8', 'content-length': '8' },
    })));
    const onReady = vi.fn();
    const index = [{ offset: 0, size: 8, timestamp: 0, duration: 41667, type: 'key' }];
    const reader = new SampleReader('http://127.0.0.1/test.mp4', index, 8, { onReady });
    expect(reader.data(0)).toBeNull();
    reader.ensure(0);
    await vi.waitFor(() => {
      expect(reader.data(0)).not.toBeNull();
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    reader.dispose();
  });

  it('WCPreview schedules delayed eviction of the last idle source while paused with no further ticks', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const { WCPreview } = await import('../src/decode/player.js');
    const { on } = await import('../src/events.js');
    const wakes = vi.fn();
    on('ticker:wake', wakes);
    const disposed = vi.fn();
    WCPreview.disposeAll();
    WCPreview.sources.set('stale#0', { url: 'http://127.0.0.1/stale.mp4', state: 'ready', dispose: disposed });
    WCPreview._sourceUse.set('stale#0', performance.now());

    WCPreview._pruneSources(new Set());
    expect(WCPreview.sources.has('stale#0')).toBe(true);
    expect(disposed).not.toHaveBeenCalled();

    // Even with zero external rAF ticks while paused, the 2s idle deadline must wake/evict.
    await vi.advanceTimersByTimeAsync(2100);
    expect(disposed.mock.calls.length > 0 || wakes.mock.calls.length > 0).toBe(true);

    WCPreview.disposeAll();
  });

  it('SourceStream reseeks on backward target within half a frame before earliest retained frame after eviction', async () => {
    vi.resetModules();
    const index = Array.from({ length: 60 }, (_, i) => ({
      type: i === 0 ? 'key' : 'delta',
      timestamp: i * 40000,
      duration: 40000,
      offset: i * 16,
      size: 16,
      data: new Uint8Array(16),
    }));
    vi.doMock('../src/decode/demux.js', () => ({
      demuxIndex: vi.fn(async () => ({
        config: { codec: 'avc1.64001f' },
        index,
        keyIdx: [0],
        maxEnd: 60 * 16,
        info: { presentationOffsetUs: 0, presentationStartUs: 0 },
      })),
      demuxFile: vi.fn(),
      presentationSamples: samples => samples,
      SampleReader: class FakeReader {
        data(i) { return index[i]?.data || null; }
        ensure() {}
        failure() { return null; }
        dispose() {}
      },
      MemReader: class FakeMemReader {},
    }));

    let outputCb = null;
    class FakeVideoDecoder {
      constructor({ output }) {
        outputCb = output;
        this.decodeQueueSize = 0;
        this.resetCount = 0;
      }
      static async isConfigSupported() { return { supported: true }; }
      configure() {}
      reset() { this.resetCount++; }
      decode(chunk) {
        outputCb({ timestamp: chunk.timestamp, duration: chunk.duration, displayWidth: 320, displayHeight: 180, close() {} });
      }
      async flush() {}
      close() {}
    }
    class FakeEncodedVideoChunk {
      constructor(init) { Object.assign(this, init); }
    }
    vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
    vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);

    const { WCPreview } = await import('../src/decode/player.js');
    const { State } = await import('../src/state.js');
    State.performanceMode = 'low-spec'; // webCodecsMaxBackward = 12
    WCPreview.disposeAll();
    const ss = WCPreview._sourceFor('http://127.0.0.1/clip.mp4', 'clip#0');
    await ss.load();
    // Advance forward past backward window so early frames are trimmed and _discarded becomes true.
    ss.request(20 * 40000);
    ss.request(35 * 40000);
    expect(ss._discarded).toBe(true);
    const earliest = ss.frames[0].timestamp;
    expect(earliest).toBeGreaterThan(0);

    // Step backward by less than half a source frame (10ms < 20ms) before earliest retained frame.
    const target = earliest - 10000;
    const frame = ss.request(target);
    // The returned frame MUST cover target (frame.timestamp <= target), never return earliest > target.
    expect(frame).not.toBeNull();
    expect(frame.timestamp).toBeLessThanOrEqual(target);
    expect(target).toBeLessThan(frame.timestamp + frame.duration);
    WCPreview.disposeAll();
    vi.doUnmock('../src/decode/demux.js');
  });

  it('adapter.play({ waitForReady: true }) clears stale pre-play coreIdle in nativePlaybackState', async () => {
    vi.resetModules();
    document.body.innerHTML = readFileSync('index.html', 'utf8');
    const video = document.getElementById('video');
    let onEventCb = null;
    const mpv = {
      launch: vi.fn(async () => ({ ok: true, duration: 60, sourceSessionId: 'sess-1' })),
      play: vi.fn(async () => ({ ready: true, sourceTime: 10 })),
      pause: vi.fn(async () => true),
      seek: vi.fn(async () => true),
      mute: vi.fn(async () => {}),
      quit: vi.fn(async () => {}),
      onEvent: vi.fn(cb => { onEventCb = cb; }),
    };
    const { activateMpvTransport } = await import('../src/media-player-adapter.js');
    const adapter = activateMpvTransport({ isDesktop: true, mpv }, video);
    adapter.onEvent(() => {});
    await adapter.enterMpv({ src: 'C:\\clip.mp4' });
    onEventCb({ event: 'property-change', name: 'core-idle', data: true, sourceSessionId: 'sess-1' });
    expect(adapter.nativePlaybackState().coreIdle).toBe(true);

    const res = await adapter.play({ waitForReady: true });
    expect(res.ready).toBe(true);
    expect(adapter.nativePlaybackState().coreIdle).toBe(false);
    expect(adapter.nativePlaybackState().seeking).toBe(false);
    expect(adapter.nativePlaybackState().pause).toBe(false);
  });

  it('app.js rafLoop delegates continuation to wakeAppTicker instead of overwriting _rafId directly', () => {
    const src = readFileSync('src/app.js', 'utf8');
    const rafIdx = src.indexOf('function rafLoop(');
    const endIdx = src.indexOf('function startAppTicker(', rafIdx);
    const body = src.slice(rafIdx, endIdx);
    expect(body).not.toMatch(/_rafId\s*=\s*requestAnimationFrame\(_runAppRaf\)/);
    expect(body).toContain('wakeAppTicker()');
  });

  it('_startPresenterPlayback({ pauseBeforePrepare: true }) anchors displayTime at current live playhead instead of flashing back to old pausedTime', async () => {
    vi.resetModules();
    document.body.innerHTML = readFileSync('index.html', 'utf8');
    const video = document.getElementById('video');
    video.pause = vi.fn();
    video.play = vi.fn(async () => {});
    let resolvePause;
    const mpv = {
      launch: vi.fn(async () => ({ ok: true, duration: 60, sourceSessionId: 'sess-anchor' })),
      play: vi.fn(async () => ({ ready: true, sourceTime: 31.625 })),
      pause: vi.fn(() => new Promise(r => { resolvePause = r; })),
      seek: vi.fn(async () => true),
      present: vi.fn(async t => ({ backend: 'mpv', presentedSourceTime: t })),
      mute: vi.fn(async () => {}),
      quit: vi.fn(async () => {}),
      onEvent: vi.fn(),
    };
    Object.defineProperty(window, 'subtool', { configurable: true, value: { isDesktop: true, mpv } });
    const { Media } = await import('../src/media.js');
    const { State } = await import('../src/state.js');
    const { Seq } = await import('../src/sequence.js');
    const { activateMpvTransport } = await import('../src/media-player-adapter.js');
    Media.reset();
    State.duration = 60;
    State.fps = 24;
    const adapter = activateMpvTransport(window.subtool, video);
    await adapter.enterMpv({ src: 'C:\\clip.mp4' });
    const clip = Seq.add({ id: 'c1', name: 'clip.mp4', path: 'C:\\clip.mp4', primary: true, dur: 60, in: 0, out: 60, offset: 0, vtrack: 0 });
    Media.activeClipId = clip.id;
    Media._mpvPath = 'C:\\clip.mp4';
    // User originally seeked to 30.0s, then played live to 31.625s.
    Media._transport.seek(30, { duration: 60, fps: 24, dropFrame: false });
    Media.playing = true;
    Media._mpvTime = 31.625;
    expect(Media.displayTime()).toBeCloseTo(31.625, 3);

    // Background audio ingest finishes and restarts presenter playback with pauseBeforePrepare: true.
    const restart = Media._startPresenterPlayback({ pauseBeforePrepare: true });
    // While awaiting pause/prepare, displayTime() must stay at ~31.625s, NEVER flash back to 30.0s!
    expect(Math.abs(Media.displayTime() - 31.625)).toBeLessThan(0.05);
    resolvePause();
    await restart;
    Media.reset();
    delete window.subtool;
  });
});
