// @subtool-ci windows
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDeliveryList } from '../src/delivery-list.js';
import { createDeliverySubmission, freezeExportSubmission } from '../src/delivery-submission.js';
import { composeDeliveryAudioPlan } from '../src/export-job-engine.js';
import { nativeTestTools } from './fixtures/native-tools.cjs';

const require = createRequire(import.meta.url);
const { buildDeliveryArgv } = require('../electron/export-plan.js');
const { verifyDeliveryMedia } = require('../electron/delivery-verification.js');
const { discEncoding } = require('../electron/disc-encoding.js');
const { deliveryPresetAudioProblem } = require('../shared/delivery-formats.cjs');

const { ffmpeg, ffprobe } = nativeTestTools();
const hasNativeFfmpeg = existsSync(ffmpeg) && existsSync(ffprobe);

function runFfmpeg(args) {
  execFileSync(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', ...args], {
    windowsHide: true,
    timeout: 60000,
    stdio: 'pipe',
  });
}

function probeFile(filePath) {
  const out = execFileSync(ffprobe, [
    '-v', 'error', '-of', 'json',
    '-show_entries', 'format=format_name,duration:stream=index,codec_type,codec_name,channels,channel_layout,sample_rate:stream_tags=title,handler_name,language:stream_disposition=hearing_impaired,visual_impaired',
    filePath,
  ], { windowsHide: true, timeout: 30000, encoding: 'utf8' });
  return JSON.parse(out);
}

function measureChannelStats(filePath) {
  const res = spawnSync(ffmpeg, [
    '-hide_banner', '-nostdin', '-i', filePath,
    '-af', 'astats=metadata=0:reset=0',
    '-f', 'null', '-',
  ], { windowsHide: true, timeout: 30000, encoding: 'utf8' });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  const peaks = [];
  let current = null;
  for (const line of out.split(/\r?\n/)) {
    const ch = /Channel:\s*(\d+)/.exec(line);
    if (ch) {
      current = { channel: Number(ch[1]), peakDb: -Infinity, rmsDb: -Infinity };
      peaks.push(current);
    } else if (current && /Peak level dB:/.test(line)) {
      const m = /Peak level dB:\s*([-\d.inf]+)/i.exec(line);
      if (m) current.peakDb = m[1].toLowerCase().includes('inf') ? -Infinity : Number(m[1]);
    } else if (current && /RMS level dB:/.test(line)) {
      const m = /RMS level dB:\s*([-\d.inf]+)/i.exec(line);
      if (m) current.rmsDb = m[1].toLowerCase().includes('inf') ? -Infinity : Number(m[1]);
    }
  }
  return peaks;
}

describe('多語言交付列：獨立字幕軌選擇、WAV 依群組拆檔與光碟 7.1 規範', () => {
  it('同一交付清單可針對不同列分別輸出國語字幕、粵語字幕與無字幕乾淨版', async () => {
    const submitted = [];
    const compiledPlan = {
      buses: [
        { id: 'b1', inputs: [] },
        { id: 'b2', inputs: [] },
      ],
      streams: [{ id: 's1', layout: 'stereo', name: '2.0FM', busIds: ['b1', 'b2'] }],
    };
    const frozen = freezeExportSubmission({
      clips: [{ id: 'c1', path: 'C:/vid.mov', in: 0, out: 5, offset: 0, vtrack: 0 }],
      videoTracks: [{ vt: 0, visible: true }],
      duration: 5,
      timelineStart: 0,
      audioPlan: compiledPlan,
    }, {
      tracks: [
        { name: '國語字幕', visible: true, language: 'cmn' },
        { name: '粵語字幕', visible: false, language: 'yue' },
      ],
      cues: [
        { id: 'q1', track: 0, start: 0.5, end: 2.0, text: '國語台詞' },
        { id: 'q2', track: 1, start: 0.5, end: 2.0, text: '粵語對白' },
      ],
      fps: 25,
      mediaName: 'MOVIE.mov',
      defaultAudioLayout: { streams: compiledPlan.streams },
    });

    const list = createDeliveryList({
      projectTag: 'MOVIE', fps: 25, canvasW: 1920, canvasH: 1080,
      defaultAudioLayout: { streams: compiledPlan.streams }, desktop: true,
    });
    list.setOutDir(0, 'C:\\out');
    list.setName(0, 'MOVIE_CMN.mp4');
    list.setSubtitleSelection(0, [0]);

    list.add();
    list.setName(1, 'MOVIE_YUE.mp4');
    list.setSubtitleSelection(1, [1]); // 即使時間軸上軌道 1 隱藏，指定燒錄仍會燒入粵語！

    list.add();
    list.setName(2, 'MOVIE_CLEAN.mp4');
    list.setSubtitleSelection(2, 'none');

    const submission = createDeliverySubmission({
      list,
      initialProject: frozen,
      readProject: () => frozen,
      isCurrent: () => true,
      desktop: {
        listDir: async () => [],
        exportVideo: async job => { submitted.push(job); return `job-${submitted.length}`; },
      },
      confirmOverwrite: async () => true,
    });

    const result = await submission.submit();
    expect(result.status).toBe('submitted');
    expect(submitted).toHaveLength(3);
    expect(submitted[0].subtitleTracks).toEqual(['國語字幕']);
    expect(submitted[0].assText).toContain('國語台詞');
    expect(submitted[0].assText).not.toContain('粵語對白');

    expect(submitted[1].subtitleTracks).toEqual(['粵語字幕']);
    expect(submitted[1].assText).toContain('粵語對白');
    expect(submitted[1].assText).not.toContain('國語台詞');

    expect(submitted[2].subtitleTracks).toEqual([]);
    expect(submitted[2].assText).toBeNull();
  });

  it('WAV 依群組拆檔模式將 1 列交付展開成 N 份獨立 WAV 工作（符合 ADR-0001）', () => {
    const compiled = {
      buses: Array.from({ length: 8 }, (_, i) => ({ id: `b${i + 1}`, inputs: [] })),
      streams: [
        { id: 'g1', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
        { id: 'g2', role: '2.0ME', language: 'zxx', layout: 'stereo', name: '2.0ME', busIds: ['b7', 'b8'] },
      ],
    };
    const list = createDeliveryList({
      projectTag: 'EP01', fps: 24, canvasW: 1920, canvasH: 1080,
      audioOnly: true,
      defaultAudioLayout: { streams: compiled.streams, wavPackagingMode: 'perGroup' },
      desktop: true,
    });
    list.setOutDir(0, 'C:\\wav_out');
    const paths = list.outPaths();
    expect(paths).toHaveLength(2);
    expect(paths[0].name).toContain('_51FM國語.wav');
    expect(paths[1].name).toContain('_20ME.wav');

    const jobs = list.toJobs({
      clips: [], videoTracks: [], duration: 10,
      compiledAudioPlan: compiled, composeAudioPlan: composeDeliveryAudioPlan,
    });
    expect(jobs).toHaveLength(2);
    expect(jobs[0].audioPlan.buses).toHaveLength(6);
    expect(jobs[1].audioPlan.buses).toHaveLength(2);
  });

  it('DVD-ISO 與 BD-ISO 拒絕裸 7.1（AC-3 限制），但接受 7.1→5.1、7.1→2.0 與 2.1', () => {
    const ids8 = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8'];
    const raw71 = { streams: [{ id: 's1', layout: '7.1', busIds: ids8 }] };
    expect(deliveryPresetAudioProblem('dvd-iso', raw71)).toContain('5.1');
    expect(deliveryPresetAudioProblem('bd-iso', raw71)).toContain('5.1');
    expect(() => discEncoding('bd-iso', { duration: 60, audioPlan: raw71, fps: 24 })).toThrow('5.1');

    const down51 = { streams: [{ id: 's1', layout: 'surround51From71', busIds: ids8 }] };
    const down20 = { streams: [{ id: 's1', layout: 'stereoFrom71', busIds: ids8 }] };
    const plan21 = { streams: [{ id: 's1', layout: '2.1', busIds: ['b1', 'b2', 'b3'] }] };
    expect(deliveryPresetAudioProblem('bd-iso', down51)).toBeNull();
    expect(deliveryPresetAudioProblem('dvd-iso', down20)).toBeNull();
    expect(deliveryPresetAudioProblem('dvd-iso', plan21)).toBeNull();
    expect(discEncoding('bd-iso', { duration: 60, audioPlan: down51, fps: 24 }).audioArgs).toContain('ac3');
  });
});

describe.skipIf(!hasNativeFfmpeg)('真實 FFmpeg 實體成品驗證（衍生降混共存、7.1、HI/VI-N、ProRes 離散音軌、64 軌 RF64 WAV）', () => {
  let tmpDir;
  let videoSrc;
  let audioSrc8;

  beforeAll(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'subtool-adr0004-'));
    videoSrc = path.join(tmpDir, 'src_video.mp4');
    audioSrc8 = path.join(tmpDir, 'src_8ch.wav');
    // 1 秒 320x180 24fps 視訊
    runFfmpeg([
      '-y', '-f', 'lavfi', '-i', 'color=c=navy:s=320x180:r=24:d=1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', videoSrc,
    ]);
    // 1 秒 8 聲道測試音：每聲道不同頻率且高電平 0.45 測試防爆音與聲道映射
    const freqs = [220, 330, 440, 80, 550, 660, 770, 880];
    const inputs = freqs.flatMap(f => ['-f', 'lavfi', '-i', `sine=frequency=${f}:duration=1:sample_rate=48000`]);
    const fc = freqs.map((_, i) => `[${i}:a]volume=0.45[c${i}]`).join(';')
      + ';' + freqs.map((_, i) => `[c${i}]`).join('') + 'amerge=inputs=8[out]';
    runFfmpeg(['-y', ...inputs, '-filter_complex', fc, '-map', '[out]', '-c:a', 'pcm_s24le', audioSrc8]);
  });

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeBuses(count) {
    return Array.from({ length: count }, (_, i) => ({
      id: `b${i + 1}`,
      inputs: [{
        file: audioSrc8,
        sourceStream: 0,
        sourceChannel: i % 8,
        offset: 0,
        trimStart: 0,
        trimEnd: 1,
        volume: 1,
      }],
    }));
  }

  it('同組 A1–A6 同時輸出 5.1FM + 衍生 2.0FM + HI + VI-N，寫入 language 與 disposition 並通過 verifyDeliveryMedia', async () => {
    const outPath = path.join(tmpDir, 'coexist_51_20_hi_vin.mp4');
    const plan = buildDeliveryArgv({
      format: 'h264',
      clips: [{ path: videoSrc, in: 0, out: 1, offset: 0, vtrack: 0 }],
      videoTracks: [{ vt: 0, visible: true }],
      width: 320, height: 180, canvasW: 320, canvasH: 180, fps: 24, duration: 1, videoKbps: 1500,
      audioPlan: {
        buses: makeBuses(8),
        streams: [
          { id: 's51', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
          { id: 's20', role: '2.0FM', language: 'cmn', layout: 'stereoFrom51', name: '2.0FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
          { id: 'shi', role: 'HI', language: 'cmn', layout: 'mono', name: 'HI-國語', busIds: ['b7'] },
          { id: 'svin', role: 'VI-N', language: 'eng', layout: 'mono', name: 'VI-N-英語', busIds: ['b8'] },
        ],
      },
      outPath,
    }, { vencArgsBitrate: kbps => ['-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', `${kbps}k`] });

    expect(plan.args.join(' ')).toContain('asplit=2');
    runFfmpeg(plan.args);
    await verifyDeliveryMedia(outPath, { format: 'h264', duration: 1, fps: 24, channels: plan.streamChannels }, ffprobe);

    const probed = probeFile(outPath);
    const audio = probed.streams.filter(s => s.codec_type === 'audio');
    expect(audio).toHaveLength(4);
    expect(audio.map(s => s.channels)).toEqual([6, 2, 1, 1]);
    expect(audio[0].tags?.language).toBe('zho');
    expect(audio[1].tags?.language).toBe('zho');
    expect(audio[2].disposition?.hearing_impaired).toBe(1);
    expect(audio[3].tags?.language).toBe('eng');
    expect(audio[3].disposition?.visual_impaired).toBe(1);
  });

  it('ProRes MOV 離散單聲道模式將 5.1FM + 2.0ME 拆成 8 條獨立 1ch PCM 串流並帶聲道標題', async () => {
    const outPath = path.join(tmpDir, 'prores_discrete.mov');
    const plan = buildDeliveryArgv({
      format: 'prores',
      clips: [{ path: videoSrc, in: 0, out: 1, offset: 0, vtrack: 0 }],
      videoTracks: [{ vt: 0, visible: true }],
      width: 320, height: 180, canvasW: 320, canvasH: 180, fps: 24, duration: 1,
      audioPlan: {
        buses: makeBuses(8),
        proresAudioMode: 'discrete',
        streams: [
          { id: 's51', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
          { id: 'sme', role: '2.0ME', language: 'zxx', layout: 'stereo', name: '2.0ME', busIds: ['b7', 'b8'] },
        ],
      },
      outPath,
    }, { proresArgs: () => ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le', '-c:a', 'pcm_s24le'] });

    runFfmpeg(plan.args);
    await verifyDeliveryMedia(outPath, { format: 'prores', duration: 1, fps: 24, channels: plan.streamChannels }, ffprobe);

    const probed = probeFile(outPath);
    const audio = probed.streams.filter(s => s.codec_type === 'audio');
    expect(audio).toHaveLength(8);
    expect(audio.every(s => s.channels === 1 && s.codec_name === 'pcm_s24le')).toBe(true);
    const trackTitle = s => s.tags?.title || s.tags?.handler_name;
    expect(trackTitle(audio[0])).toBe('5.1FM-國語 L');
    expect(trackTitle(audio[5])).toBe('5.1FM-國語 Rs');
    expect(trackTitle(audio[6])).toBe('2.0ME L');
    expect(trackTitle(audio[7])).toBe('2.0ME R');
  });

  it('7.1 (SMPTE & sideFirst) 降混 5.1 / 2.0 與 2.1→2.0 真實輸出不爆音（峰值 <= -0.9 dBFS）', async () => {
    const out71To20 = path.join(tmpDir, 'downmix_71_20.wav');
    const out71To51 = path.join(tmpDir, 'downmix_71_51.wav');
    const out21To20 = path.join(tmpDir, 'downmix_21_20.wav');
    const ids8 = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8'];

    const p71to20 = buildDeliveryArgv({
      format: 'wav', duration: 1, fps: 24, outPath: out71To20,
      audioPlan: {
        buses: makeBuses(8),
        streams: [{ id: 'd1', layout: 'stereoFrom71', channelOrder: 'sideFirst', busIds: ids8 }],
      },
    });
    runFfmpeg(p71to20.args);
    await verifyDeliveryMedia(out71To20, { format: 'wav', duration: 1, fps: 24, channels: [2] }, ffprobe);
    const stats71To20 = measureChannelStats(out71To20);
    expect(stats71To20).toHaveLength(2);
    expect(stats71To20[0].peakDb).toBeLessThanOrEqual(-0.9);
    expect(stats71To20[1].peakDb).toBeLessThanOrEqual(-0.9);

    const p71to51 = buildDeliveryArgv({
      format: 'wav', duration: 1, fps: 24, outPath: out71To51,
      audioPlan: {
        buses: makeBuses(8),
        streams: [{ id: 'd2', layout: 'surround51From71', busIds: ids8 }],
      },
    });
    runFfmpeg(p71to51.args);
    await verifyDeliveryMedia(out71To51, { format: 'wav', duration: 1, fps: 24, channels: [6] }, ffprobe);
    const stats71To51 = measureChannelStats(out71To51);
    expect(stats71To51).toHaveLength(6);
    for (const ch of stats71To51) expect(ch.peakDb).toBeLessThanOrEqual(-0.9);

    const p21to20 = buildDeliveryArgv({
      format: 'wav', duration: 1, fps: 24, outPath: out21To20,
      audioPlan: {
        buses: makeBuses(3),
        streams: [{ id: 'd3', layout: 'stereoFrom21', busIds: ['b1', 'b2', 'b3'] }],
      },
    });
    runFfmpeg(p21to20.args);
    await verifyDeliveryMedia(out21To20, { format: 'wav', duration: 1, fps: 24, channels: [2] }, ffprobe);
    const stats21To20 = measureChannelStats(out21To20);
    expect(stats21To20).toHaveLength(2);
    expect(stats21To20[0].peakDb).toBeLessThanOrEqual(-0.9);
  });

  it('單檔 RF64 多軌 WAV 支援高達 64 聲道輸出並通過 verifyDeliveryMedia 驗證', async () => {
    const out64 = path.join(tmpDir, 'master_64ch.wav');
    const plan64 = buildDeliveryArgv({
      format: 'wav', duration: 1, fps: 24, outPath: out64,
      audioPlan: { buses: makeBuses(64), streams: [] },
    });
    expect(plan64.audioChannels).toBe(64);
    runFfmpeg(plan64.args);
    await verifyDeliveryMedia(out64, { format: 'wav', duration: 1, fps: 24, channels: [64] }, ffprobe);
    const probed = probeFile(out64);
    expect(probed.streams[0].channels).toBe(64);
    expect(probed.streams[0].codec_name).toBe('pcm_s24le');
  });

  it('ProRes 7.1 側環繞先 (sideFirst) 離散單聲道精確對應 Lss/Rss/Lrs/Rrs 實體音訊頻率，不顛倒', async () => {
    const outPath = path.join(tmpDir, 'prores_71_sidefirst_discrete.mov');
    const ids8 = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8'];
    const plan = buildDeliveryArgv({
      format: 'prores',
      clips: [{ path: videoSrc, in: 0, out: 1, offset: 0, vtrack: 0 }],
      videoTracks: [{ vt: 0, visible: true }],
      width: 320, height: 180, canvasW: 320, canvasH: 180, fps: 24, duration: 1,
      audioPlan: {
        buses: makeBuses(8),
        proresAudioMode: 'discrete',
        streams: [
          { id: 's71', role: '7.1FM', language: 'cmn', layout: '7.1', channelOrder: 'sideFirst', name: '7.1FM-國語', busIds: ids8 },
        ],
      },
      outPath,
    }, { proresArgs: () => ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le', '-c:a', 'pcm_s24le'] });

    runFfmpeg(plan.args);
    await verifyDeliveryMedia(outPath, { format: 'prores', duration: 1, fps: 24, channels: plan.streamChannels }, ffprobe);
    const probed = probeFile(outPath);
    const audio = probed.streams.filter(s => s.codec_type === 'audio');
    expect(audio).toHaveLength(8);
    const trackTitle = s => s.tags?.title || s.tags?.handler_name;
    expect(audio.map(trackTitle)).toEqual([
      '7.1FM-國語 L', '7.1FM-國語 R', '7.1FM-國語 C', '7.1FM-國語 LFE',
      '7.1FM-國語 Lss', '7.1FM-國語 Rss', '7.1FM-國語 Lrs', '7.1FM-國語 Rrs',
    ]);
    // QuickTime MOV 封裝器僅接受 ISO-639-2/B 書目碼 chi（若寫入 zho 會被 MOV 靜默丟棄為 undefined）
    expect(audio.every(s => s.tags?.language === 'chi')).toBe(true);
    // 讀回第 5 條 (Lss，對應輸入 b5 = 550 Hz) 與第 7 條 (Lrs，對應輸入 b7 = 770 Hz) 的實際 PCM 頻率振幅
    const measureFreq = (streamIndex, freqHz) => {
      const pcm = execFileSync(ffmpeg, ['-v', 'error', '-i', outPath, '-map', `0:a:${streamIndex}`, '-f', 'f32le', 'pipe:1'], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
      let re = 0, im = 0;
      const n = 24000;
      for (let i = 0; i < n; i++) {
        const s = pcm.readFloatLE((i + 12000) * 4);
        const ph = 2 * Math.PI * freqHz * i / 48000;
        re += s * Math.cos(ph);
        im += s * Math.sin(ph);
      }
      return 2 * Math.hypot(re, im) / n;
    };
    expect(measureFreq(4, 550)).toBeGreaterThan(0.05);
    expect(measureFreq(4, 770)).toBeLessThan(0.005);
    expect(measureFreq(6, 770)).toBeGreaterThan(0.05);
    expect(measureFreq(6, 550)).toBeLessThan(0.005);
  });

  it('WAV 依群組拆檔（perGroup）遇到同語言多檔案同名群組（如兩組 2.0FM-英語）自動補 _1、_2 不互蓋', async () => {
    const { wavPerGroupFileNames } = await import('../src/delivery-list.js');
    const names = wavPerGroupFileNames('ST_Land_24fps.wav', [
      { id: 's1', name: '2.0FM-國語', role: '2.0FM', layout: 'stereo' },
      { id: 's2', name: '2.0FM-英語', role: '2.0FM', layout: 'stereo' },
      { id: 's3', name: '5.1FM-英語', role: '5.1FM', layout: '5.1' },
      { id: 's4', name: '2.0FM-英語', role: '2.0FM', layout: 'stereo' },
      { id: 's5', name: '2.0ME', role: '2.0ME', layout: 'stereo' },
    ]);
    expect(names).toEqual([
      'ST_Land_24fps_20FM國語.wav',
      'ST_Land_24fps_20FM英語_1.wav',
      'ST_Land_24fps_51FM英語.wav',
      'ST_Land_24fps_20FM英語_2.wav',
      'ST_Land_24fps_20ME.wav',
    ]);
  });
});
