// @subtool-ci windows
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { AudioRoutingModel, DELIVERY_PRESETS, resizeProjectAudioBuses } from '../src/audio-routing-engine.js';
import { normalizeAudioProject } from '../src/state.js';
import { createDeliveryList, defaultDeliveryName } from '../src/delivery-list.js';
import {
  applyDeliveryAudioSpec,
  composeDeliveryAudioPlan,
  createDeliveryAudioSpec,
  renameStreamForDownmix,
  toggleDelivery51Downmix,
} from '../src/export-job-engine.js';
import { nativeTestTools } from './fixtures/native-tools.cjs';

const require = createRequire(import.meta.url);
const { DOWNMIX_51_TO_20_SPEC, buildDownmix51To20Filter } = require('../shared/audio-loudness.cjs');
const { deliveryPresetAudioProblem, estimateDeliveryBytes } = require('../shared/delivery-formats.cjs');
const { buildDeliveryArgv, prepareDeliveryPayload } = require('../electron/export-plan.js');
const { discEncoding } = require('../electron/disc-encoding.js');
const { QueueHistory } = require('../electron/queue-store.js');
const { verifyDeliveryMedia } = require('../electron/delivery-verification.js');

const { ffmpeg, ffprobe } = nativeTestTools();
const nativeIt = existsSync(ffmpeg) && existsSync(ffprobe) ? it : it.skip;
const fsHz = 48000;
const frequencies = [240, 360, 480, 60, 720, 840]; // L, R, C, LFE, Ls, Rs
const busIds = frequencies.map((_, i) => `ab${i + 1}`);

function dftAmplitude(pcm, channels, channel, hz, startSample = fsHz / 4, count = fsHz / 2) {
  let re = 0;
  let im = 0;
  for (let i = 0; i < count; i++) {
    const sample = pcm.readFloatLE(((i + startSample) * channels + channel) * 4);
    const phase = (2 * Math.PI * hz * i) / fsHz;
    re += sample * Math.cos(phase);
    im += sample * Math.sin(phase);
  }
  return (2 * Math.hypot(re, im)) / count;
}

function measureTruePeak(filePath) {
  const res = spawnSync(ffmpeg, ['-hide_banner', '-i', filePath, '-af', 'ebur128=peak=true', '-f', 'null', 'NUL'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
  });
  expect(res.error || res.status, res.stderr).toBe(0);
  const summary = res.stderr.slice(res.stderr.lastIndexOf('Summary:'));
  const raw = summary.match(/Peak:\s+([^\s]+)\s+dBFS/)?.[1];
  return raw === '-inf' ? -Infinity : Number(raw);
}

describe('5.1 → 2.0-FM 降混純規則與格式支援', () => {
  it('採用 Lo/Ro + LFE 均分權重（L/R 0 dB、C/Ls/Rs −3 dB、LFE −6 dB 均分左右）與 4× 超取樣 −1.0 dBTP 限制', () => {
    expect(DOWNMIX_51_TO_20_SPEC.coefficients).toEqual({
      FL: 1, FR: 1, FC: 0.707107, LFE: 0.5, BL: 0.707107, BR: 0.707107,
    });
    expect(DOWNMIX_51_TO_20_SPEC.truePeakCeilingDb).toBe(-1.0);
    const filter = buildDownmix51To20Filter({ duration: 2, applyLimiter: true });
    expect(filter).toContain('pan=stereo|FL=1.0*FL+0.707107*FC+0.500000*LFE+0.707107*BL|FR=1.0*FR+0.707107*FC+0.500000*LFE+0.707107*BR');
    expect(filter).toContain('aresample=192000,alimiter=limit=0.891251:attack=5:release=100:asc=1:asc_level=0.5:level=false:latency=true,aresample=48000');
    const noLimiter = buildDownmix51To20Filter({ duration: 2, applyLimiter: false });
    expect(noLimiter).not.toContain('alimiter=');
  });

  it('MOD-FHD、航空、光碟、MP3 接受完整 6 軌 stereoFrom51，仍拒絕殘缺編組與裸 5.1', () => {
    const valid = { streams: [{ layout: 'stereoFrom51', name: '2.0-FM', busIds }] };
    const incomplete = { streams: [{ layout: 'stereoFrom51', busIds: busIds.slice(0, 5) }] };
    const raw51 = { streams: [{ layout: '5.1', busIds }] };
    for (const fmt of ['mod-fhd', 'airline-exw', 'airline-dmpes', 'airline-dmpes-4m', 'dvd-iso', 'bd-iso', 'mp3']) {
      expect(deliveryPresetAudioProblem(fmt, valid), fmt).toBeNull();
      expect(deliveryPresetAudioProblem(fmt, incomplete), fmt).toBeTypeOf('string');
    }
    for (const fmt of ['mod-fhd', 'airline-exw', 'airline-dmpes', 'airline-dmpes-4m']) {
      expect(deliveryPresetAudioProblem(fmt, raw51), fmt).toContain('單一 Stereo');
    }
  });

  it('預估檔案大小與光碟 AC-3 皆以 2 聲道計算（而非 6 聲道）', () => {
    const downmixPlan = {
      buses: busIds.map(id => ({ id })),
      streams: [{ layout: 'stereoFrom51', name: '2.0-FM', busIds }],
    };
    const stereoPlan = {
      buses: busIds.slice(0, 2).map(id => ({ id })),
      streams: [{ layout: 'stereo', name: '2.0-FM', busIds: busIds.slice(0, 2) }],
    };
    for (const format of ['h264', 'prores', 'wav']) {
      expect(estimateDeliveryBytes({ format, duration: 60, width: 1920, height: 1080, fps: 24, videoKbps: 8000, audioPlan: downmixPlan }), format)
        .toBe(estimateDeliveryBytes({ format, duration: 60, width: 1920, height: 1080, fps: 24, videoKbps: 8000, audioPlan: stereoPlan }));
    }
    const dvd = discEncoding('dvd-iso', { duration: 120, audioPlan: downmixPlan, fps: 29.97 });
    expect(dvd.audioArgs).toContain('ac3');
    expect(dvd.audioArgs).not.toContain('-dsur_mode:a:0');
  });

  it('預設檔名、預設集、縮軌修復、一鍵切換與佇列摘要皆正確表達 2.0-FM 降混', () => {
    const project = normalizeAudioProject({
      mode: 'manual',
      buses: Array.from({ length: 6 }, () => ({})),
      exportLayout: { streams: [] },
    });
    const preset = DELIVERY_PRESETS.find(p => p.id === '6-downmix-20');
    expect(preset).toBeTruthy();
    const adapter = AudioRoutingModel.createProjectAdapter(project);
    expect(adapter.applyDeliveryPreset(preset)).toBe(true);
    const configured = adapter.current();
    expect(configured.exportLayout.streams).toEqual([
      expect.objectContaining({ layout: 'stereoFrom51', name: '2.0-FM', busIds: configured.buses.map(b => b.id) }),
    ]);

    expect(defaultDeliveryName({
      projectTag: '電影', fps: 24, format: 'h264', targetH: 0,
      audioPlan: { streams: [{ layout: 'stereoFrom51', busIds }] },
    })).toBe('ST_電影_24fps_20FM.mp4');
    expect(defaultDeliveryName({
      projectTag: '電影', fps: 24, format: 'mp3',
      audioPlan: { streams: [{ layout: 'stereoFrom51', busIds }] },
    })).toBe('ST_電影_24fps_Stereo.mp3');

    expect(renameStreamForDownmix('5.1-FM', '5.1', 'stereoFrom51')).toBe('2.0-FM');
    expect(renameStreamForDownmix('5.1-ME', '5.1', 'stereoFrom51')).toBe('2.0-ME');
    expect(renameStreamForDownmix('2.0-FM', 'stereoFrom51', '5.1')).toBe('5.1-FM');
    expect(renameStreamForDownmix('國語主混音', '5.1', 'stereoFrom51')).toBe('國語主混音');

    // 從 5.1-FM 交付列一鍵切換為 2.0-FM 降混並還原
    const proj51 = normalizeAudioProject({
      mode: 'manual',
      buses: Array.from({ length: 6 }, () => ({})),
      exportLayout: { streams: [] },
    });
    proj51.exportLayout = {
      streams: [{ id: 's1', layout: '5.1', name: '5.1-FM', busIds: proj51.buses.map(b => b.id) }],
    };
    const list = createDeliveryList({
      projectTag: '片名', fps: 24, canvasW: 1920, canvasH: 1080,
      defaultAudioLayout: proj51.exportLayout,
    });
    list.setOutDir(0, 'D:/out');
    list.setFormat(0, 'mod-fhd');
    expect(list.problems()).toHaveLength(1); // 裸 5.1 仍被擋下

    const toggled = toggleDelivery51Downmix(createDeliveryAudioSpec(proj51, list.get(0)), true);
    list.applyRow(0, applyDeliveryAudioSpec(list.get(0), toggled));
    expect(list.problems()).toEqual([]); // 切換成 5.1 → 2.0 降混後可直接交付 MOD-FHD
    expect(list.get(0).audioPlan.streams[0]).toMatchObject({ layout: 'stereoFrom51', name: '2.0-FM' });

    // 縮減專案音軌時安全修復（與 5.1 一致）
    const shrunk = resizeProjectAudioBuses(configured, 4);
    expect(shrunk.project.exportLayout.streams).toHaveLength(4);
    expect(shrunk.project.exportLayout.streams.every(s => s.layout === 'mono')).toBe(true);

    // 佇列歷史摘要
    const order = configured.buses.map(b => b.id);
    const plan = {
      projectBusOrder: order,
      buses: order.map(id => ({ id, inputs: [] })),
      streams: [{ id: 'dm', layout: 'stereoFrom51', name: '2.0-FM', busIds: order }],
    };
    expect(QueueHistory.audioSummary({ format: 'h264', audioPlan: plan }))
      .toBe('2.0（5.1 降混）（2.0-FM） · L ← A1、R ← A2、C ← A3、LFE ← A4、Ls ← A5、Rs ← A6');
    expect(QueueHistory.audioSummary({ format: 'wav', audioPlan: plan }))
      .toBe('Stereo WAV（5.1 降混） · L ← A1、R ← A2、C ← A3、LFE ← A4、Ls ← A5、Rs ← A6');
    expect(QueueHistory.audioSummary({ format: 'mp3', audioPlan: plan }))
      .toBe('Stereo（5.1 降混） MP3 · L ← A1、R ← A2、C ← A3、LFE ← A4、Ls ← A5、Rs ← A6');

    // WAV 交付合成保留全部 6 條 bus 與 stereoFrom51 stream
    const wavSpec = toggleDelivery51Downmix(createDeliveryAudioSpec(proj51, { format: 'wav' }), true, { wav: true });
    const wavRow = applyDeliveryAudioSpec({ format: 'wav' }, wavSpec);
    const compiled = {
      buses: proj51.buses.map((b, i) => ({ id: b.id, inputs: [{ file: 'C:/m.mov', sourceStream: 0, sourceChannel: i, trimStart: 0, trimEnd: 2 }] })),
      streams: proj51.exportLayout.streams,
    };
    const composed = composeDeliveryAudioPlan(compiled, wavRow);
    expect(composed.buses).toHaveLength(6);
    expect(composed.streams[0].layout).toBe('stereoFrom51');
    const preparedWav = prepareDeliveryPayload({ format: 'wav', duration: 2, audioPlan: composed, outPath: 'C:/out.wav' });
    expect(preparedWav.audioPlan.streams[0].layout).toBe('stereoFrom51');
  });
});

describe('5.1 → 2.0-FM 真實 FFmpeg 聲道分配、防爆音與多格式成品驗收', () => {
  const execOpts = { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 };

  nativeIt('WAV 降混保留精確聲道比例（L/R 1.0、C/Ls/Rs 0.7071、LFE 0.5 均分左右）並通過成品驗證', async () => {
    const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'subtool-dm51-weights-'));
    try {
      const source = path.join(dir, 'src51.wav');
      const outWav = path.join(dir, 'out20.wav');
      const tones = frequencies.map((f, i) => `${i === 3 ? 0.25 : 0.1}*sin(2*PI*${f}*t)`).join('|');
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `aevalsrc=${tones}:s=48000:d=1:c=5.1`,
        '-c:a', 'pcm_s24le', source], execOpts);

      const audioPlan = {
        buses: busIds.map((id, sourceChannel) => ({ id, inputs: [{ file: source, sourceStream: 0, sourceChannel, trimStart: 0, trimEnd: 1 }] })),
        streams: [{ id: 's0', layout: 'stereoFrom51', name: '2.0-FM', busIds }],
      };
      const plan = buildDeliveryArgv({ format: 'wav', duration: 1, audioPlan, outPath: outWav });
      expect(plan.audioChannels).toBe(2);
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...plan.args], execOpts);
      await verifyDeliveryMedia(outWav, { format: 'wav', duration: 1, fps: 25, channels: [2] }, ffprobe);

      const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', outWav, '-map', '0:a:0', '-f', 'f32le', 'pipe:1'], execOpts);
      expect(pcm.length).toBe(fsHz * 2 * 4);
      const expected = [
        [0.1, 0, 0.07071, 0.125, 0.07071, 0], // Left: L + 0.707*C + 0.5*LFE + 0.707*Ls
        [0, 0.1, 0.07071, 0.125, 0, 0.07071], // Right: R + 0.707*C + 0.5*LFE + 0.707*Rs
      ];
      expected.forEach((weights, side) => weights.forEach((target, i) => {
        const measured = dftAmplitude(pcm, 2, side, frequencies[i]);
        expect(measured, `side ${side} @ ${frequencies[i]} Hz`).toBeCloseTo(target, 3);
      }));
      // LFE 必須精準平均分配到左右兩側
      expect(dftAmplitude(pcm, 2, 0, frequencies[3])).toBeCloseTo(dftAmplitude(pcm, 2, 1, frequencies[3]), 4);
    } finally {
      rmSync(realpathSync(dir), { recursive: true, force: true });
    }
  });

  nativeIt('高電平同相 5.1 與高頻樣本間峰值降混為 WAV / H264-MP4 / MP3 絕不爆音，且靜音保持 -inf', async () => {
    const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'subtool-dm51-peak-'));
    try {
      const hotAudio = path.join(dir, 'hot51.wav');
      const ispAudio = path.join(dir, 'isp51.wav');
      const silentAudio = path.join(dir, 'silent51.wav');
      const videoSrc = path.join(dir, 'clip.mp4');

      // 同相 +6.7 dBFS 疊加（含滿載 LFE）
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
        'aevalsrc=0.9*sin(2*PI*1000*t)|0.9*sin(2*PI*1000*t)|0.9*sin(2*PI*1000*t)|0.95*sin(2*PI*55*t)|0.9*sin(2*PI*1000*t)|0.9*sin(2*PI*1000*t):s=48000:d=1:c=5.1',
        '-c:a', 'pcm_s24le', hotAudio], execOpts);
      // 12 kHz 高頻樣本間真峰值測試
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
        'aevalsrc=0.9*sin(2*PI*12000*t+PI/4)|0.9*sin(2*PI*12000*t+PI/4)|0.9*sin(2*PI*12000*t+PI/4)|0|0.9*sin(2*PI*12000*t+PI/4)|0.9*sin(2*PI*12000*t+PI/4):s=48000:d=1:c=5.1',
        '-c:a', 'pcm_s24le', ispAudio], execOpts);
      // 純靜音 5.1
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=5.1:d=1',
        '-c:a', 'pcm_s24le', silentAudio], execOpts);
      // 1 秒測試影片
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=25:d=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoSrc], execOpts);

      const makePlan = file => ({
        buses: busIds.map((id, sourceChannel) => ({ id, inputs: [{ file, sourceStream: 0, sourceChannel, trimStart: 0, trimEnd: 1 }] })),
        streams: [{ id: 's0', layout: 'stereoFrom51', name: '2.0-FM', busIds }],
      });

      // 1) Hot 5.1 → 2.0 WAV：True Peak 精準壓在 <= -0.9 dBTP
      const hotWav = path.join(dir, 'hot20.wav');
      const hotWavPlan = buildDeliveryArgv({ format: 'wav', duration: 1, audioPlan: makePlan(hotAudio), outPath: hotWav });
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...hotWavPlan.args], execOpts);
      await verifyDeliveryMedia(hotWav, { format: 'wav', duration: 1, fps: 25, channels: [2] }, ffprobe);
      expect(measureTruePeak(hotWav)).toBeLessThanOrEqual(-0.9);
      expect(measureTruePeak(hotWav)).toBeGreaterThanOrEqual(-1.3);

      // 2) Inter-sample peak 5.1 → 2.0 WAV：4× 超取樣壓住 True Peak <= -0.9 dBTP
      const ispWav = path.join(dir, 'isp20.wav');
      const ispWavPlan = buildDeliveryArgv({ format: 'wav', duration: 1, audioPlan: makePlan(ispAudio), outPath: ispWav });
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...ispWavPlan.args], execOpts);
      expect(measureTruePeak(ispWav)).toBeLessThanOrEqual(-0.9);

      // 3) Silent 5.1 → 2.0 WAV：不拉底噪
      const silentWav = path.join(dir, 'silent20.wav');
      const silentWavPlan = buildDeliveryArgv({ format: 'wav', duration: 1, audioPlan: makePlan(silentAudio), outPath: silentWav });
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...silentWavPlan.args], execOpts);
      expect(measureTruePeak(silentWav)).toBe(-Infinity);

      // 4) Hot 5.1 → H264-MP4 (AAC 320k 2ch)：成品 2 聲道通過驗證且 True Peak < 0 dBTP
      const hotMp4 = path.join(dir, 'hot20.mp4');
      const mp4Plan = buildDeliveryArgv({
        format: 'h264', width: 320, height: 180, fps: 25, duration: 1, videoKbps: 1000,
        clips: [{ path: videoSrc, type: 'video', in: 0, out: 1, offset: 0, vtrack: 0, natW: 320, natH: 180 }],
        videoTracks: [{ vt: 0 }],
        audioPlan: makePlan(hotAudio),
        outPath: hotMp4,
      }, { vencArgsBitrate: kbps => ['-c:v', 'libx264', '-b:v', `${kbps}k`] });
      expect(mp4Plan.streamChannels).toEqual([2]);
      expect(mp4Plan.audioBitrates).toEqual(['320k']);
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...mp4Plan.args], execOpts);
      await verifyDeliveryMedia(hotMp4, { format: 'h264', duration: 1, fps: 25, channels: [2] }, ffprobe);
      expect(measureTruePeak(hotMp4)).toBeLessThan(0);

      // 5) Hot 5.1 → MP3 (Stereo 320k)：成品 2 聲道通過驗證且 True Peak < 0 dBTP
      const hotMp3 = path.join(dir, 'hot20.mp3');
      const mp3Plan = buildDeliveryArgv({ format: 'mp3', mp3Kbps: 320, duration: 1, audioPlan: makePlan(hotAudio), outPath: hotMp3 });
      expect(mp3Plan.audioChannels).toBe(2);
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...mp3Plan.args], execOpts);
      await verifyDeliveryMedia(hotMp3, { format: 'mp3', duration: 1, fps: 25, channels: [2] }, ffprobe);
      expect(measureTruePeak(hotMp3)).toBeLessThan(0);

      // 6) Hot 5.1 → MOD-FHD：Stereo 輸出套用 −12 dBTP 上限不爆音
      const modTs = path.join(dir, 'hot20.ts');
      const modPlan = buildDeliveryArgv({
        format: 'mod-fhd', width: 320, height: 180, fps: 25, duration: 1, videoKbps: 7280,
        clips: [{ path: videoSrc, type: 'video', in: 0, out: 1, offset: 0, vtrack: 0, natW: 320, natH: 180 }],
        videoTracks: [{ vt: 0 }],
        audioPlan: makePlan(hotAudio),
        outPath: modTs,
      });
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...modPlan.args], execOpts);
      const modProbe = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-of', 'json', '-show_entries', 'stream=codec_type,channels', modTs], execOpts));
      expect(modProbe.streams.find(s => s.codec_type === 'audio')?.channels).toBe(2);
      expect(measureTruePeak(modTs)).toBeLessThanOrEqual(-11.5);
    } finally {
      rmSync(realpathSync(dir), { recursive: true, force: true });
    }
  });
});
