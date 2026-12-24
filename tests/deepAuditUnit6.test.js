// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installDialogMethods } from './fixtures/native-dialog.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { PNG } = require('pngjs');
const { createNativeAudioMeter } = require('../electron/native-audio-meter.js');
const {
  runLocalScreenTextJob,
  extractPreviewJpegBase64,
  extractSingleFrameRgb24,
} = require('../electron/local-screen-text-engine.js');

vi.mock('../src/timeline-renderer.js', () => ({ drawTimeline: vi.fn() }));

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function buildRf64WavBuffer({ sampleRate = 16000, channels = 1, samples = [16384, -16384, 8192, -8192] } = {}) {
  const dataBytes = samples.length * 2;
  const ds64Size = 28;
  const fmtSize = 16;
  const totalSize = 12 + (8 + ds64Size) + (8 + fmtSize) + (8 + dataBytes);
  const buf = new ArrayBuffer(totalSize);
  const view = new DataView(buf);
  const writeAscii = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  let pos = 0;
  writeAscii(pos, 'RF64'); pos += 4;
  view.setUint32(pos, 0xffffffff, true); pos += 4;
  writeAscii(pos, 'WAVE'); pos += 4;

  // ds64 chunk
  writeAscii(pos, 'ds64'); pos += 4;
  view.setUint32(pos, ds64Size, true); pos += 4;
  view.setBigUint64(pos, BigInt(totalSize - 8), true); pos += 8; // riffSize
  view.setBigUint64(pos, BigInt(dataBytes), true); pos += 8;     // dataSize
  view.setBigUint64(pos, BigInt(samples.length / channels), true); pos += 8; // sampleCount
  view.setUint32(pos, 0, true); pos += 4; // tableLength

  // fmt chunk
  writeAscii(pos, 'fmt '); pos += 4;
  view.setUint32(pos, fmtSize, true); pos += 4;
  view.setUint16(pos, 1, true); pos += 2; // PCM
  view.setUint16(pos, channels, true); pos += 2;
  view.setUint32(pos, sampleRate, true); pos += 4;
  view.setUint32(pos, sampleRate * channels * 2, true); pos += 4;
  view.setUint16(pos, channels * 2, true); pos += 2;
  view.setUint16(pos, 16, true); pos += 2;

  // data chunk with 0xFFFFFFFF marker (real length comes from ds64)
  writeAscii(pos, 'data'); pos += 4;
  view.setUint32(pos, 0xffffffff, true); pos += 4;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(pos, samples[i], true);
    pos += 2;
  }
  return buf;
}

describe('Deep Audit Unit 6 — Audio, Waveforms, OCR, ASR, Acceptance', () => {
  it('1. local-vision-gpu bypasses box cache when jobKey is null and resets on sourceLang/smartRescue/fastMode change', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'electron', 'local-vision-gpu.js'), 'utf8');
    const startIdx = src.indexOf('let activeJobKey = null;');
    const endIdx = src.indexOf('// 預熱 detector', startIdx);
    expect(startIdx).toBeGreaterThan(0);
    expect(endIdx).toBeGreaterThan(startIdx);
    const snippet = src.slice(startIdx, endIdx)
      .replace(/\\\\p\{/g, '\\p{')
      .replace(/\\`/g, '`')
      .replace(/\\\$/g, '$');

    const w = 64, h = 32;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = (x % 4 < 2) ? 245 : 15;
        const p = (y * w + x) * 4;
        rgba[p] = rgba[p + 1] = rgba[p + 2] = v;
        rgba[p + 3] = 255;
      }
    }
    let recCalls = 0;
    const fn = new Function(
      'deps',
      `
      const { recognizeCrop, enhanceSubtitleRgbaRect, padRgbaForSubtitleDetector, tensorInput, runTensor,
        mergeCloseHorizontalSubtitleBoxes, subtitleDetectorBoxes, rgb24ToRgbaCrop, paceGpu, extractBoxPatch,
        computePatchSsim, boxIoU, DET_SIDE, gpuDesc } = deps;
      ${snippet}
      return { processFrame };
      `,
    );
    const { processFrame } = fn({
      recognizeCrop: async (_img, rect, mode) => {
        recCalls++;
        return { text: `txt-${mode}-${recCalls}`, confidence: 0.95, rect };
      },
      enhanceSubtitleRgbaRect: img => img,
      padRgbaForSubtitleDetector: image => ({ image, padTop: 0 }),
      tensorInput: () => new Float32Array(1),
      runTensor: async (_m, _d, _w, _h, post) => post(),
      mergeCloseHorizontalSubtitleBoxes: b => b,
      subtitleDetectorBoxes: () => [{ x: 4, y: 4, w: 56, h: 24 }],
      rgb24ToRgbaCrop: () => ({ data: rgba }),
      paceGpu: async () => {},
      extractBoxPatch: (data, imgW, imgH, rect) => {
        const patch = new Uint8Array(64 * 16);
        let sum = 0, sumSq = 0;
        for (let i = 0; i < patch.length; i++) {
          const l = (i % 4 < 2) ? 245 : 15;
          patch[i] = l;
          sum += l;
          sumSq += l * l;
        }
        const mean = sum / patch.length;
        return { patch, mean, variance: sumSq / patch.length - mean * mean };
      },
      computePatchSsim: () => 0.99,
      boxIoU: () => 1.0,
      DET_SIDE: 960,
      gpuDesc: 'WebGPU',
    });

    // Unkeyed single-frame test calls must NOT reuse or pollute the cache across language changes
    const r1 = await processFrame({ rgba, width: w, height: h, sourceLang: 'zh', jobKey: null });
    const r2 = await processFrame({ rgba, width: w, height: h, sourceLang: 'en', jobKey: null });
    expect(r1.lines[0].text).toContain('cjk');
    expect(r2.lines[0].text).toContain('english');
    expect(recCalls).toBe(2);

    // Keyed calls must reuse on identical config, and invalidate when sourceLang/smartRescue/fastMode changes
    const k1 = await processFrame({ rgba, width: w, height: h, sourceLang: 'zh', smartRescue: true, fastMode: false, jobKey: 'job-1' });
    const k2 = await processFrame({ rgba, width: w, height: h, sourceLang: 'zh', smartRescue: true, fastMode: false, jobKey: 'job-1' });
    expect(k2.lines[0].text).toBe(k1.lines[0].text);
    expect(recCalls).toBe(3);

    const k3 = await processFrame({ rgba, width: w, height: h, sourceLang: 'en', smartRescue: true, fastMode: false, jobKey: 'job-1' });
    expect(k3.lines[0].text).toContain('english');
    expect(recCalls).toBe(4);
  });

  it('2. speech-energy-align reads real sourceMaps.channels, audioDetached, hidden video tracks, and external asset.enabled', async () => {
    const { buildTimelineEnergyEnvelope } = await import('../src/speech-energy-align.js');
    const peaks = new Float32Array(200);
    for (let i = 0; i < 100; i++) { peaks[i * 2] = -0.5; peaks[i * 2 + 1] = 0.5; }

    // Hidden video track MUST keep its audio (Architecture §0.8)
    const hiddenVidEnv = buildTimelineEnergyEnvelope({
      clips: [{ id: 'c1', audioSourceId: 'src1', in: 0, out: 1, offset: 0, dur: 1, speed: 1, vtrack: 0 }],
      videoTracks: [{ visible: false }],
      audioProject: {
        buses: [{ id: 'b1', volume: 1, muted: false, solo: false }],
        sourceMaps: { src1: { channels: [{ sourceStream: 0, sourceChannel: 0, busIds: ['b1'], enabled: true, gain: 1 }] } },
        exportLayout: { streams: [{ id: 'g1', layout: 'mono', busIds: ['b1'] }] },
      },
      getPeaksForSource: () => ({ peaks, resolution: 100 }),
      startSec: 0,
      endSec: 1,
    });
    expect(hiddenVidEnv.hasSignal).toBe(true);

    // Muted bus in real sourceMaps.channels MUST silence the source
    const mutedBusEnv = buildTimelineEnergyEnvelope({
      clips: [{ id: 'c1', audioSourceId: 'src1', in: 0, out: 1, offset: 0, dur: 1, speed: 1, vtrack: 0 }],
      videoTracks: [{ visible: true }],
      audioProject: {
        buses: [{ id: 'b1', volume: 1, muted: true, solo: false }],
        sourceMaps: { src1: { channels: [{ sourceStream: 0, sourceChannel: 0, busIds: ['b1'], enabled: true, gain: 1 }] } },
        exportLayout: { streams: [{ id: 'g1', layout: 'mono', busIds: ['b1'] }] },
      },
      getPeaksForSource: () => ({ peaks, resolution: 100 }),
      startSec: 0,
      endSec: 1,
    });
    expect(mutedBusEnv.hasSignal).toBe(false);

    // audioDetached clip and enabled:false external audio MUST be skipped
    const detachedAndDisabledEnv = buildTimelineEnergyEnvelope({
      clips: [{ id: 'c1', audioSourceId: 'src1', audioDetached: true, in: 0, out: 1, offset: 0, dur: 1, speed: 1, vtrack: 0 }],
      externalAudioSources: [{ id: 'ext1', audioSourceId: 'ext1', enabled: false, in: 0, out: 1, offset: 0, duration: 1, speed: 1 }],
      videoTracks: [{ visible: true }],
      getPeaksForSource: () => ({ peaks, resolution: 100 }),
      startSec: 0,
      endSec: 1,
    });
    expect(detachedAndDisabledEnv.hasSignal).toBe(false);
  });

  it('3. native-audio-meter supports up to 64 streams and 256 total channels (matching mpv-audio-mix)', async () => {
    const spawn = vi.fn((_exe, args) => {
      const child = new EventEmitter();
      child.stderr = new PassThrough();
      child.stdio = [null, null, child.stderr];
      for (let s = 0; s < 36; s++) {
        const pipe = new PassThrough();
        const buf = Buffer.alloc(2400 * 4);
        for (let f = 0; f < 2400; f++) buf.writeFloatLE(s === 35 ? 0.5 : 0.1, f * 4);
        pipe.write(buf);
        child.stdio[s + 3] = pipe;
      }
      child.kill = () => { child.emit('close', 0); };
      return child;
    });
    let t = 1000;
    const meter = createNativeAudioMeter({
      spawn,
      ffmpeg: 'ffmpeg',
      describeSource: async () => ({ audio: Array.from({ length: 36 }, () => ({ channels: 1 })) }),
      now: () => t,
    });
    const snap = await meter.read({
      path: 'C:/media/36streams.mxf',
      time: 0.025,
      rate: 1,
      mixes: [{ busId: 'b36', inputs: [{ sourceStream: 35, sourceChannel: 0, gain: 1 }] }],
    });
    expect(snap).not.toBeNull();
    expect(snap.busLevels).toEqual([{ busId: 'b36', level: expect.closeTo(0.5, 4) }]);

    // Out-of-bounds stream >= 64 is still rejected
    const bad = await meter.read({
      path: 'C:/media/36streams.mxf',
      time: 0.025,
      rate: 1,
      mixes: [{ busId: 'b65', inputs: [{ sourceStream: 64, sourceChannel: 0, gain: 1 }] }],
    });
    expect(bad).toBeNull();
    await meter.dispose();
  });

  it('4. syncSourceGroupsToProject(append) on 0-stream project does not create colliding out1 + grp-1', async () => {
    const { AudioRoutingModel } = await import('../src/audio-routing-engine.js');
    const draft = {
      buses: [],
      exportLayout: { streams: [] },
      sourceMaps: {
        src1: {
          channels: [
            { sourceStream: 0, sourceChannel: 0, busIds: [], gain: 1, enabled: false },
            { sourceStream: 0, sourceChannel: 1, busIds: [], gain: 1, enabled: false },
          ],
          groups: [{
            id: 'sg1',
            name: '2.0FM',
            role: '2.0FM',
            layout: 'stereo',
            channels: [
              { sourceStream: 0, sourceChannel: 0 },
              { sourceStream: 0, sourceChannel: 1 },
            ],
          }],
        },
      },
    };
    const adapter = AudioRoutingModel.createProjectAdapter(draft);
    const res = adapter.syncSourceGroupsToProject('src1', { mode: 'append' });
    expect(res.ok).toBe(true);
    const streams = adapter.current().exportLayout.streams;
    expect(streams).toHaveLength(1);
    expect(streams[0].busIds).toEqual(adapter.current().buses.map(b => b.id));
  });

  it('5. waveform-decoder Wave.calcFromWav and speech-wave-source openSpeechWaveSource decode RF64/ds64 WAVs', async () => {
    const { Wave } = await import('../src/waveform-decoder.js');
    const { openSpeechWaveSource } = await import('../src/speech-wave-source.js');
    const samples = Array.from({ length: 1600 }, (_, i) => (i % 2 === 0 ? 16384 : -16384));
    const rf64Buf = buildRf64WavBuffer({ sampleRate: 16000, channels: 1, samples });

    const peaks = Wave.calcFromWav(rf64Buf, 0.1);
    expect(peaks).toBeInstanceOf(Float32Array);
    expect(peaks.length).toBeGreaterThan(0);
    expect(Math.max(...peaks)).toBeCloseTo(0.5, 2);

    const fileLike = {
      size: rf64Buf.byteLength,
      slice: (s, e) => ({ arrayBuffer: async () => rf64Buf.slice(s, e) }),
    };
    const waveSrc = await openSpeechWaveSource(fileLike);
    expect(waveSrc).not.toBeNull();
    expect(waveSrc.duration).toBeCloseTo(0.1, 4);
    const range = await waveSrc.readRange(0, 0.05);
    expect(range.sampleRate).toBe(16000);
    expect(range.getChannelData(0).length).toBe(800);
    expect(Math.max(...range.getChannelData(0))).toBeGreaterThan(0.45);
  });

  it('6. local-screen-text-engine detects pop-in variety card outside locked dialogue box via hasNewStrokeClusterOutsideBoxes', async () => {
    const w = 160, h = 96;
    const makeFrame = ({ card = false, flicker = 0 } = {}) => {
      const rgb = new Uint8Array(w * h * 3).fill(20);
      // Persistent bottom dialogue stroke bar
      for (let y = 74; y < 88; y++) {
        for (let x = 24; x < 136; x++) {
          const v = (x % 4 < 2) ? 245 : 10;
          const p = (y * w + x) * 3;
          rgb[p] = rgb[p + 1] = rgb[p + 2] = v;
        }
      }
      // Subtle background motion so run aggregator starts a fresh short run
      if (flicker) {
        for (let y = 2; y < 12; y++) {
          for (let x = 2; x < 12; x++) {
            const p = (y * w + x) * 3;
            rgb[p] = rgb[p + 1] = rgb[p + 2] = 20 + flicker;
          }
        }
      }
      // Pop-in top-right variety card outside bottom dialogue box
      if (card) {
        for (let y = 16; y < 38; y++) {
          for (let x = 80; x < 152; x++) {
            const v = (x % 4 < 2) ? 250 : 5;
            const p = (y * w + x) * 3;
            rgb[p] = rgb[p + 1] = rgb[p + 2] = v;
          }
        }
      }
      return Buffer.from(rgb);
    };

    const frames = [];
    for (let fi = 0; fi < 16; fi++) {
      // Frames 5..7 show a brief 3-frame (~0.10s) variety pop-in card while bottom dialogue stays locked
      const isCard = fi >= 5 && fi <= 7;
      frames.push(makeFrame({ card: isCard, flicker: (fi % 2) * 140 }));
    }

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-u6-ocr-'));
    tempDirs.push(cacheDir);

    const spawnChild = (exe, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      setImmediate(() => {
        if (exe.includes('ffprobe')) {
          child.stdout.end(JSON.stringify({ streams: [{ index: 0, width: w, height: h }] }));
        } else {
          for (const f of frames) child.stdout.write(f);
          child.stdout.end();
        }
        child.emit('close', 0);
      });
      return child;
    };

    let sawCardFrame = false;
    const visionGpu = {
      getBackendLabel: () => 'mock',
      recognizeRgbaFrame: async ({ rgb }) => {
        // Check if top-right card region has white stroke pixels
        const hasCard = rgb[(24 * w + 100) * 3] > 200;
        if (hasCard) sawCardFrame = true;
        const lines = [{ text: '持續對白', confidence: 0.96, rect: { x: 24, y: 74, w: 112, h: 14 } }];
        const boxes = [{ x: 24, y: 74, w: 112, h: 14 }];
        if (hasCard) {
          lines.push({ text: '突發字卡', confidence: 0.95, rect: { x: 80, y: 16, w: 72, h: 22 } });
          boxes.push({ x: 80, y: 16, w: 72, h: 22 });
        }
        return { lines, boxes, backend: 'mock' };
      },
    };

    const res = await runLocalScreenTextJob({
      request: {
        path: 'C:/video/variety.mp4',
        start: 0,
        end: 16 / (30000 / 1001),
        samplesPerSecond: 29.97,
        frameWidth: w,
        sourceLang: 'zh',
        model: 'ppocr-v5-mobile',
        smartAccuracy: true,
        contentMode: 'variety',
        provider: 'local',
      },
      cacheDir,
      ffmpegPath: 'ffmpeg',
      ffprobePath: 'ffprobe',
      sourceEvidence: { size: 100, mtimeMs: 1, ino: 1 },
      visionGpu,
      spawnChild,
    });
    expect(sawCardFrame).toBe(true);
    expect(res.cues.some(c => c.text.includes('突發字卡'))).toBe(true);
  });

  it('7. transcript-alignment aligns short 3-token transcript against 2000-token evidence without band disconnection', async () => {
    const { alignTranscriptToEvidence } = await import('../src/transcript-alignment.js');
    const evidenceSegments = [];
    for (let i = 0; i < 400; i++) {
      const text = i === 240 ? 'alpha bravo charlie delta echo' : `filler${i} word${i} noise${i} sample${i} track${i}`;
      evidenceSegments.push({ start: i * 1.0, end: i * 1.0 + 0.9, text });
    }
    const result = alignTranscriptToEvidence({
      transcript: 'bravo charlie delta',
      evidenceSegments,
    });
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].timed).toBe(true);
    expect(result.segments[0].start).toBeGreaterThanOrEqual(239.5);
    expect(result.segments[0].end).toBeLessThanOrEqual(241.5);
  });

  it('8. ExternalAudioLibrary.trim(start) clamps offset to head slack and keeps fadeSourceOffset non-negative', async () => {
    const { ExternalAudioLibrary } = await import('../src/external-audio.js');
    const lib = new ExternalAudioLibrary();
    const fwd = lib.add({ audioSourceId: 'a1', name: 'fwd.wav', duration: 10, in: 1, out: 8, offset: 10, speed: 1, fadeSourceOffset: 0.5, fadeSourceLength: 2 });
    lib.trim(fwd.id, 'start', 2); // 8s left, but only 1s of head slack (in=1) exists!
    expect(fwd.in).toBeCloseTo(0, 6);
    expect(fwd.offset).toBeCloseTo(9, 6);
    expect(fwd.fadeSourceOffset).toBeGreaterThanOrEqual(0);

    const rev = lib.add({ audioSourceId: 'a2', name: 'rev.wav', duration: 10, in: 2, out: 9, offset: 10, speed: 1, reverse: true, fadeSourceOffset: 0.2, fadeSourceLength: 2 });
    lib.trim(rev.id, 'start', 2); // only 1s head slack (duration 10 - out 9 = 1)
    expect(rev.out).toBeCloseTo(10, 6);
    expect(rev.offset).toBeCloseTo(9, 6);
    expect(rev.fadeSourceOffset).toBeGreaterThanOrEqual(0);
  });

  it('9. extractPreviewJpegBase64 and extractSingleFrameRgb24 forward -map 0:<streamIndex> and subtract timestampOffset', async () => {
    const calls = [];
    const spawnChild = (_exe, args) => {
      calls.push(args);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      setImmediate(() => {
        if (args.includes('mjpeg')) {
          child.stdout.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
        } else {
          child.stdout.end(Buffer.alloc(32 * 16 * 3, 128));
        }
        child.emit('close', 0);
      });
      return child;
    };

    await extractPreviewJpegBase64('ffmpeg', 'C:/v.mxf', 12.5, 640, 360, null, {
      spawnChild,
      streamIndex: 2,
      timestampOffset: 10.0,
    });
    expect(calls[0]).toContain('-map');
    expect(calls[0][calls[0].indexOf('-map') + 1]).toBe('0:2');
    expect(Number(calls[0][calls[0].indexOf('-ss') + 1])).toBeCloseTo(2.5, 4);

    await extractSingleFrameRgb24('ffmpeg', 'C:/v.mxf', 12.5, 32, 16, null, null, {
      spawnChild,
      streamIndex: 2,
      timestampOffset: 10.0,
    });
    expect(calls[1]).toContain('-map');
    expect(calls[1][calls[1].indexOf('-map') + 1]).toBe('0:2');
    expect(Number(calls[1][calls[1].indexOf('-ss') + 1])).toBeCloseTo(2.5, 4);
  });

  it('10. verify-native-cue-boundaries readRaster ignores 2px outer blue guide border', () => {
    const script = fs.readFileSync(path.join(ROOT, 'scripts', 'acceptance', 'verify-native-cue-boundaries.js'), 'utf8');
    const match = script.match(/function readRaster\([\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const readRaster = vm.runInNewContext(`(${match[0]})`, { fs, PNG, assert: require('node:assert/strict') });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-u6-raster-'));
    tempDirs.push(dir);
    const w = 64, h = 36;
    const rawPng = new PNG({ width: w, height: h });
    const shownPng = new PNG({ width: w, height: h });
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        rawPng.data[p] = 20; rawPng.data[p + 1] = 20; rawPng.data[p + 2] = 20; rawPng.data[p + 3] = 255;
        const isBorder = x < 2 || x >= w - 2 || y < 2 || y >= h - 2;
        shownPng.data[p] = isBorder ? 56 : 20;
        shownPng.data[p + 1] = isBorder ? 189 : 20;
        shownPng.data[p + 2] = isBorder ? 248 : 20;
        shownPng.data[p + 3] = 255;
      }
    }
    const rawPath = path.join(dir, 'raw.png');
    const shownPath = path.join(dir, 'shown.png');
    fs.writeFileSync(rawPath, PNG.sync.write(rawPng));
    fs.writeFileSync(shownPath, PNG.sync.write(shownPng));
    expect(readRaster(rawPath, shownPath).changed).toBe(0);
  });

  it('11. mixer syncMonitorToSubtitleTrack prunes stale solo and emits timeline:invalidate', async () => {
    document.body.innerHTML = '<div id="mixerPanel"></div><div id="mixerMonitorBar"></div><div id="audioTracks"></div><div id="toast"></div>';
    const { State } = await import('../src/state.js');
    const { emit, on } = await import('../src/events.js');
    await import('../src/mixer.js');

    State.tracks = [
      { name: 'CH_國語_對白', language: 'cmn', audioLanguage: 'cmn', visible: true, locked: false },
      { name: 'CH_英語_對白', language: 'cmn', audioLanguage: 'eng', visible: true, locked: false },
    ];
    State.listTrack = 1;
    State.audioProject = {
      buses: [
        { id: 'b1', name: 'A1', volume: 1, muted: false, solo: true },
        { id: 'b2', name: 'A2', volume: 1, muted: false, solo: false },
        { id: 'b3', name: 'A3', volume: 1, muted: false, solo: false },
        { id: 'b4', name: 'A4', volume: 1, muted: false, solo: false },
      ],
      exportLayout: {
        streams: [
          { id: 'g-cmn', name: '2.0FM-國語', role: '2.0FM', language: 'cmn', layout: 'stereo', busIds: ['b1', 'b2'], solo: true },
          { id: 'g-eng', name: '2.0FM-英語', role: '2.0FM', language: 'eng', layout: 'stereo', busIds: ['b3', 'b4'], solo: false },
        ],
      },
      monitor: { mode: 'group', groupIds: ['g-cmn'], lfeEnabled: true, monoCheck: false, followSubtitleLanguage: true },
    };

    let invalidated = 0;
    on('timeline:invalidate', () => { invalidated++; });
    emit('subtitle:trackChanged');
    expect(State.audioProject.monitor.groupIds).toEqual(['g-eng']);
    expect(State.audioProject.buses[0].solo).toBe(false);
    expect(State.audioProject.exportLayout.streams[0].solo).toBe(false);
    expect(invalidated).toBeGreaterThan(0);

    // Also verify timeline-renderer.js Ctrl+click monitor toggle prunes solo consistently
    const tlSrc = fs.readFileSync(path.join(ROOT, 'src', 'timeline-renderer.js'), 'utf8');
    const monDotIdx = tlSrc.indexOf("g.querySelector('.aggrp-mon-dot')?.addEventListener('click'");
    const monDotBlock = tlSrc.slice(monDotIdx, monDotIdx + 2000);
    expect(monDotBlock).toContain('nextMonitor.mode');
    expect(monDotBlock).toContain('if((singleGroup||!inMonitor)&&item.solo) item.solo=false;');
    expect(monDotBlock).toContain('for(const b of buses) if(b.solo&&!keepBuses.has(String(b.id))) b.solo=false;');
  });

  it('12. audio-routing Auto/Clear rerender multi-bus checkboxes and OutputSettings preserves disposition when role is empty', async () => {
    installDialogMethods();
    document.body.innerHTML = '<div id="modalBg"><div class="modal"><div id="modalTitle"></div><div id="modalBody"></div><div id="modalFoot"></div></div></div><div id="historyList"></div><div id="toast"></div>';
    vi.useFakeTimers();
    try {
      const { State, resetAudioProject, ensureAudioSourceMap } = await import('../src/state.js');
      const { AudioRouting } = await import('../src/audio-routing.js');
      const { closeModal } = await import('../src/ui.js');
      State.clips = [{ id: 'c1', audioSourceId: 's1', path: 'C:/a.mov', name: 'a.mov', in: 0, out: 5, offset: 0, dur: 5 }];
      resetAudioProject();
      ensureAudioSourceMap('s1', [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }]);
      const [b1, b2] = State.audioProject.buses.map(b => b.id);
      State.audioProject.sourceMaps.s1.channels[0].busIds = [b1, b2];
      State.audioProject.sourceMaps.s1.channels[0].enabled = true;

      AudioRouting.openForClip('c1');
      vi.runAllTimers();
      document.getElementById('audioRouteClear').click();
      vi.runAllTimers();
      const ch0Row = document.querySelector('.audio-route-table tr[data-channel="0"]');
      const checkedAfterClear = [...ch0Row.querySelectorAll('.audio-multi-bus-chk:checked')].map(el => el.value);
      expect(checkedAfterClear).toEqual([]);
      expect(ch0Row.querySelector('.audio-route-multi-btn').classList.contains('on')).toBe(false);
      closeModal();
      vi.runAllTimers();

      // Disposition preserved when role is empty/untouched and name is edited
      State.audioProject.exportLayout = {
        streams: [{ id: 'out1', layout: 'stereo', busIds: [b1, b2], name: 'Stereo', disposition: 'hearing_impaired' }],
      };
      AudioRouting.openOutputSettings();
      vi.runAllTimers();
      const nameInput = document.querySelector('.audio-output-name');
      nameInput.value = 'Stereo HI';
      const saveBtn = [...document.querySelectorAll('#modalFoot button')].find(el => el.textContent === '儲存輸出設定');
      saveBtn.click();
      vi.runAllTimers();
      expect(State.audioProject.exportLayout.streams[0].name).toBe('Stereo HI');
      expect(State.audioProject.exportLayout.streams[0].disposition).toBe('hearing_impaired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('13. screen-text-recognition-dialog saveKeyBtn preserves regions and shows cloud multi-region warning', async () => {
    document.body.innerHTML = '<div id="modalBg"><div class="modal"><div id="modalTitle"></div><div id="modalBody"></div><div id="modalFoot"></div></div></div><div id="toast"></div>';
    const savedCalls = [];
    Object.defineProperty(window, 'subtool', {
      configurable: true,
      value: {
        isDesktop: true,
        getScreenTextSettings: vi.fn().mockResolvedValue({
          provider: 'openai',
          model: 'gpt-4.1-mini',
          sourceLang: 'zh',
          sampleFps: 2,
          frameWidth: 960,
          smartAccuracy: true,
          contentMode: 'faithful',
          regions: [
            { x: 0.1, y: 0.1, width: 0.3, height: 0.15 },
            { x: 0.1, y: 0.75, width: 0.8, height: 0.2 },
          ],
          hasApiKey: {},
        }),
        saveScreenTextSettings: vi.fn(async payload => {
          savedCalls.push(payload);
          return { hasApiKey: { openai: true } };
        }),
        previewScreenTextFrame: vi.fn().mockResolvedValue({ previewJpeg: '/9j/AA==' }),
      },
    });
    const { State } = await import('../src/state.js');
    const clip = { id: 'c1', path: 'C:/v.mp4', name: 'v.mp4', in: 0, out: 10, offset: 0, dur: 10, videoWidth: 1920, videoHeight: 1080 };
    State.clips = [clip];
    State.selectedClipId = 'c1';
    const { openScreenTextRecognitionDialog } = await import('../src/screen-text-recognition-dialog.js');
    openScreenTextRecognitionDialog(clip, () => true, () => true);
    await vi.waitFor(() => expect(document.getElementById('ocrSaveKeyBtn').disabled).toBe(false));

    // Pure-cloud multi-region warning should be visible
    const warn = document.getElementById('ocrCloudRegionNote');
    expect(warn).not.toBeNull();
    expect(warn.hidden).toBe(false);

    // Saving API key must preserve regions
    document.getElementById('ocrApiKey').value = 'sk-test-key-12345';
    document.getElementById('ocrSaveKeyBtn').click();
    await vi.waitFor(() => expect(savedCalls.length).toBe(1));
    expect(savedCalls[0].regions).toHaveLength(2);
    expect(savedCalls[0].region).toBeDefined();

    // Switching to local hides cloud multi-region warning
    const providerSel = document.getElementById('ocrProvider');
    providerSel.value = 'local';
    providerSel.dispatchEvent(new Event('change'));
    expect(warn.hidden).toBe(true);
  });

  it('14. speech-recognition dialog filters still/detached clips, merges live Media.externalAudioSources, and forwards preferredBuiltinModel on rerun', async () => {
    document.body.innerHTML = '<div id="modalBg"><div class="modal"><div id="modalTitle"></div><div id="modalBody"></div><div id="modalFoot"></div></div></div><div id="toast"></div>';
    vi.useFakeTimers();
    try {
      const { State } = await import('../src/state.js');
      const { Media } = await import('../src/media.js');
      const { openSpeechRecognitionDialog } = await import('../src/speech-recognition.js');
      const { closeModal } = await import('../src/ui.js');

      State.clips = [
        { id: 'img1', type: 'image', path: 'C:/card.png', name: 'card.png', in: 0, out: 5, offset: 0, dur: 5 },
        { id: 'det1', path: 'C:/muted.mp4', name: 'muted.mp4', audioDetached: true, in: 0, out: 10, offset: 0, dur: 10 },
      ];
      State.selectedClipId = 'img1';
      State.selectedAudioClipId = null;
      State.externalAudioState = [];
      Media.externalAudioSources = [
        { id: 'live-ext', audioSourceId: 'live-ext', path: 'C:/live.wav', name: 'live.wav', enabled: true, in: 0, out: 8, offset: 0, duration: 8, speed: 1 },
      ];

      openSpeechRecognitionDialog();
      vi.runAllTimers();
      const opts = [...document.querySelectorAll('#asrClipSelect option')].map(o => o.value);
      expect(opts).toEqual(['live-ext']);
      expect(document.querySelector('.asr-source-name')?.textContent).toBe('live.wav');
      closeModal({ committed: true });
      vi.runAllTimers();

      // Verify review rerun forwards preferredBuiltinModel in speech-recognition.js
      const srSrc = fs.readFileSync(path.join(ROOT, 'src', 'speech-recognition.js'), 'utf8');
      const rerunBlock = srSrc.slice(srSrc.indexOf('rerun:async(group,index,signal)=>{'), srSrc.indexOf('rebase:groups=>{'));
      expect(rerunBlock).toContain('preferredBuiltinModel');
    } finally {
      vi.useRealTimers();
    }
  });
});
