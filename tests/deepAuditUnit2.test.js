// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Unit 2: Playback rates, reverse shuttle, source clock registration, sequence split/restore, clip duration', () => {
  it('_applyClipRate clamps HTMLMediaElement playbackRate to [0.0625, 16] without throwing NotSupportedError', async () => {
    vi.resetModules();
    document.body.innerHTML = readFileSync('index.html', 'utf8');
    const video = document.getElementById('video');
    let videoRate = 1;
    Object.defineProperty(video, 'playbackRate', {
      configurable: true,
      get: () => videoRate,
      set: v => {
        if (v < 0.0625 || v > 16) {
          const err = new Error('The provided playback rate is not in the supported playback range.');
          err.name = 'NotSupportedError';
          throw err;
        }
        videoRate = v;
      },
    });
    let elRate = 1;
    const fakeEl = {
      get playbackRate() { return elRate; },
      set playbackRate(v) {
        if (v < 0.0625 || v > 16) {
          const err = new Error('The provided playback rate is not in the supported playback range.');
          err.name = 'NotSupportedError';
          throw err;
        }
        elRate = v;
      },
      preservesPitch: true,
    };

    const { Media } = await import('../src/media.js');
    const { Seq } = await import('../src/sequence.js');
    Media.reset();
    const clip = Seq.add({ id: 'fast', name: 'fast.mp4', dur: 30, in: 0, out: 30, offset: 0, vtrack: 0, speed: 4, primary: true });
    Media.activeClipId = clip.id;
    Media.tracks.push({ kind: 'element', source: 'video', el: fakeEl });

    // HTML5 mode: 5x transport * 4x clip = 20x must clamp cleanly, never throw NotSupportedError.
    expect(() => Media.setRate(5)).not.toThrow();
    expect(videoRate).toBe(16);
    expect(elRate).toBe(16);

    // Slow bound: 0.2x transport * 0.25x clip = 0.05x must clamp to 0.0625.
    clip.speed = 0.25;
    expect(() => Media.setRate(0.2)).not.toThrow();
    expect(videoRate).toBe(0.0625);
    expect(elRate).toBe(0.0625);
    Media.reset();
  });

  it('_enterNoVideoTimeline resets playbackRate back to transportRate after deleting a speed-changed clip', async () => {
    vi.resetModules();
    document.body.innerHTML = readFileSync('index.html', 'utf8');
    const video = document.getElementById('video');
    video.pause = vi.fn();
    video.play = vi.fn(async () => {});
    const { Media } = await import('../src/media.js');
    const { State } = await import('../src/state.js');
    const { Seq } = await import('../src/sequence.js');
    Media.reset();
    State.duration = 20;
    const clip = Seq.add({ id: 'fast2', name: 'fast2.mp4', dur: 20, in: 0, out: 20, offset: 0, vtrack: 0, speed: 2, primary: true });
    Media.activeClipId = clip.id;
    Media._applyClipRate(clip);
    expect(video.playbackRate).toBe(2);

    State.clips.length = 0;
    Media._enterNoVideoTimeline(5, false);
    expect(video.playbackRate).toBe(1);
    Media.reset();
  });

  it('MediaPlaybackRuntime.tick ignores clip-end pause/gap when native reverse shuttle is active', async () => {
    vi.resetModules();
    const { MediaPlaybackRuntime } = await import('../src/media-playback-runtime.js');
    const { State } = await import('../src/state.js');
    const { Seq } = await import('../src/sequence.js');
    State.clips.length = 0;
    State.duration = 20;
    const clip = Seq.add({ id: 'spd', name: 'spd.mp4', dur: 20, in: 0, out: 20, offset: 0, vtrack: 0, speed: 2, primary: true });
    const pause = vi.fn();
    const seek = vi.fn();
    const enterGap = vi.fn();
    const media = {
      playing: true,
      _seqSwitching: false,
      _nativeReverse: true,
      activeClipId: clip.id,
      presenterClockMoving: () => true,
      capturePlaybackTargetOwnership: () => () => true,
      tlTime: () => Seq.clipEnd(clip),
      audioOnlyTimeline: () => false,
      seqOn: () => true,
      inGap: () => false,
      _activeClip: () => clip,
      _enterGap: enterGap,
      pause,
      seek,
      tracks: [],
      externalAudioSources: [],
      externalAudio: { sourceTime: () => null },
    };
    const runtime = new MediaPlaybackRuntime(media);
    runtime.tick();
    expect(pause).not.toHaveBeenCalled();
    expect(seek).not.toHaveBeenCalled();
    expect(enterGap).not.toHaveBeenCalled();
  });

  it('exiting JKL reverse shuttle on a clip.reverse===true clip keeps reverse proxy active instead of reloading mother file', async () => {
    vi.resetModules();
    document.body.innerHTML = readFileSync('index.html', 'utf8');
    const video = document.getElementById('video');
    const loadfile = vi.fn(async () => ({ ok: true, duration: 30, sourceSessionId: 'rev-1' }));
    const direction = vi.fn(async () => true);
    const mpv = {
      launch: vi.fn(async () => ({ ok: true, duration: 30, sourceSessionId: 'rev-0' })),
      loadfile,
      direction,
      play: vi.fn(async () => ({ ready: true, sourceTime: 10 })),
      pause: vi.fn(async () => true),
      seek: vi.fn(async () => true),
      present: vi.fn(async t => ({ backend: 'mpv', presentedSourceTime: t })),
      mute: vi.fn(async () => {}),
      rate: vi.fn(async () => {}),
      quit: vi.fn(async () => {}),
      onEvent: vi.fn(),
    };
    Object.defineProperty(window, 'subtool', { configurable: true, value: { isDesktop: true, mpv } });
    const { Media } = await import('../src/media.js');
    const { Seq } = await import('../src/sequence.js');
    const { activateMpvTransport } = await import('../src/media-player-adapter.js');
    Media.reset();
    const adapter = activateMpvTransport(window.subtool, video);
    await adapter.enterMpv({ src: 'C:\\proxy.mp4' });
    const clip = Seq.add({ id: 'revclip', name: 'mother.mxf', path: 'C:\\mother.mxf', dur: 30, in: 0, out: 30, offset: 0, vtrack: 0, reverse: true, primary: true });
    Media.activeClipId = clip.id;
    Media._mpvPath = 'C:\\proxy.mp4';
    Media._reverseProxyPath = 'C:\\proxy.mp4';
    Media._reverseProxySourcePath = 'C:\\mother.mxf';
    Media._reverseProxyActive = true;
    Media._nativeReverse = true;
    const restoreSpy = vi.spyOn(Media, '_restoreReverseShuttleSource');

    const ok = await Media.setPlaybackDirection('forward');
    expect(ok).toBe(true);
    expect(direction).toHaveBeenCalledWith('backward');
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(Media._reverseProxyActive).toBe(true);
    Media.reset();
    delete window.subtool;
  });

  it('Seq.planSplit and Seq.restore preserve proxyUrl and web metadata on split/undo', async () => {
    vi.resetModules();
    const { Seq } = await import('../src/sequence.js');
    const { State } = await import('../src/state.js');
    State.clips.length = 0;
    const orig = Seq.add({
      id: 'sec1',
      name: 'sec.mxf',
      path: 'C:\\sec.mxf',
      dur: 20,
      in: 0,
      out: 20,
      offset: 0,
      vtrack: 1,
      proxyUrl: 'http://127.0.0.1/sec-proxy.mp4',
      web: { url: 'http://127.0.0.1/sec-proxy.mp4', originalUrl: 'http://127.0.0.1/sec-orig.mp4', previewKind: 'proxy' },
    });
    const plan = Seq.planSplit(orig, 10);
    expect(plan).not.toBeNull();
    expect(plan.right.proxyUrl).toBe('http://127.0.0.1/sec-proxy.mp4');
    expect(plan.right.web).toEqual({
      url: 'http://127.0.0.1/sec-proxy.mp4',
      originalUrl: 'http://127.0.0.1/sec-orig.mp4',
      previewKind: 'proxy',
    });

    // Apply split, take snapshot, delete right half, and restore (Undo).
    orig.out = plan.left.out;
    const right = Seq.add(plan.right);
    const snap = Seq.snapshot();
    Seq.remove(right.id);
    Seq.restore(snap);
    const restoredRight = Seq.byId(right.id);
    expect(restoredRight.proxyUrl).toBe('http://127.0.0.1/sec-proxy.mp4');
    expect(restoredRight.web.originalUrl).toBe('http://127.0.0.1/sec-orig.mp4');
    expect(restoredRight.web.previewKind).toBe('proxy');
  });

  it('setClipDuration never writes a negative c.in on a reversed clip at maximum duration', async () => {
    vi.resetModules();
    const { setClipDuration } = await import('../src/clip-model.js');
    const { State } = await import('../src/state.js');
    const { Seq } = await import('../src/sequence.js');
    State.clips.length = 0;
    State.fps = 29.97;
    State.dropFrame = false;
    State.videoTracks = [{ name: 'V1', visible: true, locked: false }];
    // Craft a reversed clip whose maximum end sits within epsilon below a frame grid line.
    const exactFps = 30000 / 1001;
    const frame = 1 / exactFps;
    const targetEnd = 300 / exactFps; // 300 frames
    const clip = Seq.add({
      id: 'rev-edge',
      name: 'rev.mp4',
      dur: 20,
      in: 0.5,
      out: targetEnd - frame * 5e-8,
      offset: 0,
      vtrack: 0,
      reverse: true,
      speed: 1,
    });
    const res = setClipDuration(clip, 100);
    expect(res).toBeGreaterThan(0);
    expect(clip.in).toBeGreaterThanOrEqual(0);
  });

  it('_loadViaMpv registers sourceClock even when requiresMpv skips frameAccurateSourceUrl', async () => {
    vi.resetModules();
    document.body.innerHTML = readFileSync('index.html', 'utf8');
    const video = document.getElementById('video');
    const mpv = {
      launch: vi.fn(async () => ({ ok: true, duration: 20, sourceSessionId: 'm-1' })),
      loadfile: vi.fn(async () => ({ ok: true, duration: 20, sourceSessionId: 'm-1' })),
      seek: vi.fn(async () => true),
      pause: vi.fn(async () => true),
      present: vi.fn(async t => ({ backend: 'mpv', presentedSourceTime: t })),
      mute: vi.fn(async () => {}),
      quit: vi.fn(async () => {}),
      onEvent: vi.fn(),
    };
    const fileURL = vi.fn(async () => 'http://127.0.0.1/prores.mov');
    Object.defineProperty(window, 'subtool', {
      configurable: true,
      value: { isDesktop: true, mpv, fileURL },
    });
    const { _loadViaMpv } = await import('../src/media-loader.js');
    const { activateMpvTransport } = await import('../src/media-player-adapter.js');
    const { State } = await import('../src/state.js');
    const { Media } = await import('../src/media.js');
    Media.reset();
    State.mediaName = 'prores.mov';
    const adapter = activateMpvTransport(window.subtool, video);
    const registerSpy = vi.spyOn(adapter, 'registerSourceClock');
    vi.spyOn(Media, '_bgAudioIngest').mockImplementation(() => {});
    vi.spyOn(Media, 'ensureCtx').mockImplementation(() => {});
    const info = {
      duration: 20,
      video: { fps: 24, codec: 'prores', width: 1920, height: 1080, timestampOffset: -0.5, presentationTimestampOffset: -0.5 },
      audio: [{ channels: 6 }],
    };
    const ok = await _loadViaMpv(Media, 'C:\\prores.mov', info, null, null, {
      sourceUrl: null,
      needsProxy: false,
      initializeFps: false,
    });
    expect(ok).toBe(true);
    expect(registerSpy).toHaveBeenCalledWith('C:\\prores.mov', info.video);
    expect(adapter.sourceClock('C:\\prores.mov')).toEqual({ timestampOffset: -0.5 });
    expect(fileURL).not.toHaveBeenCalled();
    Media.reset();
    delete window.subtool;
  });
});
