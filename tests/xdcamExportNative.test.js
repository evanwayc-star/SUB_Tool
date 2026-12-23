// @subtool-ci windows
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  XDCAM_HD50,
  XDCAM_VIDEO_MODES,
  xdcamVideoMode,
  deliveryPresetAudioProblem,
  estimateDeliveryBytes,
} = require('../shared/delivery-formats.cjs');
const { buildDeliveryArgv, prepareDeliveryPayload } = require('../electron/export-plan.js');
const { verifyDeliveryMedia } = require('../electron/delivery-verification.js');
const { nativeTestTools } = require('./fixtures/native-tools.cjs');

const { ffmpeg, ffprobe } = nativeTestTools();
const fsHz = 48000;

function amplitude(bytes, Hz) {
  let re = 0, im = 0;
  const n = Math.min(fsHz / 2, Math.floor(bytes.length / 4) - Math.floor(fsHz / 4));
  for (let i = 0; i < n; i++) {
    const sample = bytes.readFloatLE((i + Math.floor(fsHz / 4)) * 4);
    const phase = 2 * Math.PI * Hz * i / fsHz;
    re += sample * Math.cos(phase);
    im += sample * Math.sin(phase);
  }
  return 2 * Math.hypot(re, im) / n;
}

describe('XDCAM HD 50 NTSC 規格與參數規劃', () => {
  it('解析三種合法模式（29.97p / 29.97i / 23.976p），拒絕不合規的格率與掃描組合', () => {
    expect(XDCAM_VIDEO_MODES.map(m => m.id)).toEqual(['29.97p', '29.97i', '23.976p']);
    expect(xdcamVideoMode('29.97p')).toMatchObject({ fps: 29.97, scan: 'progressive', gop: 15, width: 1920, height: 1080 });
    expect(xdcamVideoMode('29.97i')).toMatchObject({ fps: 29.97, scan: 'interlaced', gop: 15, width: 1920, height: 1080 });
    expect(xdcamVideoMode('23.976p')).toMatchObject({ fps: 23.976, scan: 'progressive', gop: 12, width: 1920, height: 1080 });
    expect(xdcamVideoMode(29.97, 'progressive')?.id).toBe('29.97p');
    expect(xdcamVideoMode(29.97, 'interlaced')?.id).toBe('29.97i');
    expect(xdcamVideoMode(23.976, 'progressive')?.id).toBe('23.976p');
    expect(xdcamVideoMode(23.976, 'interlaced')).toBeNull();
    expect(xdcamVideoMode(25, 'progressive')).toBeNull();
    expect(xdcamVideoMode(30, 'progressive')).toBeNull();
  });

  it('音訊驗證接受最多 16 聲道多群組組合，超過 16 聲道時明確阻擋', () => {
    const mkBus = n => Array.from({ length: n }, (_, i) => `b${i + 1}`);
    expect(deliveryPresetAudioProblem('xdcam-hd50', {
      streams: [
        { layout: '5.1', busIds: mkBus(6) },
        { layout: 'stereo', busIds: mkBus(2) },
      ],
    })).toBeNull();
    expect(deliveryPresetAudioProblem('xdcam-hd50', {
      streams: [
        { layout: '7.1', busIds: mkBus(8) },
        { layout: '7.1', busIds: mkBus(8) },
      ],
    })).toBeNull();
    expect(deliveryPresetAudioProblem('xdcam-hd50', {
      streams: [
        { layout: '7.1', busIds: mkBus(8) },
        { layout: '7.1', busIds: mkBus(8) },
        { layout: 'mono', busIds: ['b17'] },
      ],
    })).toMatch(/1–16 聲道/);
    expect(estimateDeliveryBytes({
      format: 'xdcam-hd50', duration: 10,
      audioPlan: { streams: [{ layout: '5.1', busIds: mkBus(6) }, { layout: 'stereo', busIds: mkBus(2) }] },
    })).toBeGreaterThan(70_000_000);
  });

  it('prepareDeliveryPayload 固定 1920×1080 與 50000 kbps 並保留 scan，拒絕不支援的模式', () => {
    const baseSpec = {
      format: 'xdcam-hd50',
      width: 1280,
      height: 720,
      fps: 29.97,
      scan: 'interlaced',
      duration: 2,
      outPath: 'D:/out/master.mxf',
      clips: [{ path: 'D:/in/src.mov', type: 'video', in: 0, out: 2, offset: 0 }],
      audioPlan: {
        buses: [{ id: 'b1', inputs: [] }, { id: 'b2', inputs: [] }],
        streams: [{ layout: 'stereo', busIds: ['b1', 'b2'] }],
      },
    };
    const prepared = prepareDeliveryPayload(baseSpec);
    expect(prepared).toMatchObject({
      format: 'xdcam-hd50',
      width: 1920,
      height: 1080,
      fps: 29.97,
      scan: 'interlaced',
      videoKbps: XDCAM_HD50.videoKbps,
    });
    expect(() => prepareDeliveryPayload({ ...baseSpec, fps: 25 })).toThrow(/29\.97p、29\.97i 或 23\.976p/);
    expect(() => prepareDeliveryPayload({ ...baseSpec, fps: 23.976, scan: 'interlaced' })).toThrow(/29\.97p、29\.97i 或 23\.976p/);
  });
});

describe.skipIf(!existsSync(ffmpeg) || !existsSync(ffprobe))('XDCAM HD 50 NTSC 真實 FFmpeg MXF OP1a 轉檔與回讀驗證', () => {
  it('編碼 29.97p（5.1FM + 2.0FM = 8 軌離散 24-bit PCM）、29.97i（上圖場優先）與 23.976p 並完整核對畫格與音訊內容', async () => {
    const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'subtool-xdcam-delivery-'));
    const options = { windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024 };
    try {
      const sourceVideo = path.join(dir, 'source_24p.mov');
      const sourceAudio = path.join(dir, 'tones_8ch.wav');
      const freqs = [220, 330, 440, 110, 550, 660, 770, 880]; // 5.1 (L,R,C,LFE,Ls,Rs) + 2.0 (L,R)

      // 產生 1 秒 1920×1080 23.976fps 測試影片（模擬 24fps 母帶轉 29.97p / 29.97i / 23.976p）
      execFileSync(ffmpeg, [
        '-nostdin', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=24000/1001:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv422p', '-crf', '18',
        sourceVideo,
      ], options);

      // 產生 8 聲道獨立正弦波 48kHz 24-bit WAV
      const tonesExpr = freqs.map(f => `0.2*sin(2*PI*${f}*t)`).join('|');
      execFileSync(ffmpeg, [
        '-nostdin', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', `aevalsrc=${tonesExpr}:s=48000:d=1:c=7.1`,
        '-c:a', 'pcm_s24le',
        sourceAudio,
      ], options);

      const busIds = freqs.map((_, idx) => `bus-${idx + 1}`);
      const buses = busIds.map((id, sourceChannel) => ({
        id,
        inputs: [{ file: sourceAudio, sourceStream: 0, sourceChannel, trimStart: 0, trimEnd: 1 }],
      }));
      const clip = { path: sourceVideo, type: 'video', in: 0, out: 1, offset: 0, natW: 1920, natH: 1080 };

      const cases = [
        {
          name: 'xdcam_2997p_8ch.mxf',
          fps: 29.97,
          scan: 'progressive',
          expectedRate: '30000/1001',
          expectedFieldOrder: 'progressive',
          streams: [
            { id: 's51', name: '5.1FM', layout: '5.1', busIds: busIds.slice(0, 6) },
            { id: 's20', name: '2.0FM', layout: 'stereo', busIds: busIds.slice(6, 8) },
          ],
          expectedFreqs: freqs,
        },
        {
          name: 'xdcam_2997i_2ch.mxf',
          fps: 29.97,
          scan: 'interlaced',
          expectedRate: '30000/1001',
          expectedFieldOrder: 'tt',
          streams: [
            { id: 's20', name: '2.0FM', layout: 'stereo', busIds: busIds.slice(6, 8) },
          ],
          expectedFreqs: freqs.slice(6, 8),
        },
        {
          name: 'xdcam_23976p_2ch.mxf',
          fps: 23.976,
          scan: 'progressive',
          expectedRate: '24000/1001',
          expectedFieldOrder: 'progressive',
          streams: [
            { id: 's20', name: '2.0FM', layout: 'stereo', busIds: busIds.slice(0, 2) },
          ],
          expectedFreqs: freqs.slice(0, 2),
        },
      ];

      for (const tc of cases) {
        const outPath = path.join(dir, tc.name);
        const plan = buildDeliveryArgv({
          format: 'xdcam-hd50',
          clips: [clip],
          width: 1920,
          height: 1080,
          fps: tc.fps,
          scan: tc.scan,
          duration: 1,
          audioPlan: { buses, streams: tc.streams },
          outPath,
        });
        expect(plan.plannedEncoder).toBe('mpeg2video');
        expect(plan.streamChannels).toEqual(tc.expectedFreqs.map(() => 1));

        execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-y', ...plan.args], options);

        const probe = JSON.parse(execFileSync(ffprobe, [
          '-v', 'error', '-show_format', '-show_streams', '-of', 'json', outPath,
        ], options));

        // 通過交付驗證器（確認 MXF 容器、MPEG-2 4:2:2、yuv422p、離散 24-bit PCM、時長與畫格數）
        await verifyDeliveryMedia(outPath, {
          format: 'xdcam-hd50',
          fps: tc.fps,
          duration: 1,
          channels: plan.streamChannels,
        }, ffprobe);

        // 核對 MXF OP1a 廣播標準欄位
        expect(probe.format.format_name).toBe('mxf');
        expect(probe.format.tags?.operational_pattern_ul).toBe('060e2b34.04010101.0d010201.01010900');

        const v = probe.streams.find(s => s.codec_type === 'video');
        expect(v).toMatchObject({
          codec_name: 'mpeg2video',
          profile: '4:2:2',
          level: 2,
          pix_fmt: 'yuv422p',
          width: 1920,
          height: 1080,
          r_frame_rate: tc.expectedRate,
          bit_rate: '50000000',
          field_order: tc.expectedFieldOrder,
          color_range: 'tv',
          color_space: 'bt709',
          color_primaries: 'bt709',
          color_transfer: 'bt709',
        });

        const audios = probe.streams.filter(s => s.codec_type === 'audio');
        expect(audios).toHaveLength(tc.expectedFreqs.length);
        for (const a of audios) {
          expect(a).toMatchObject({
            codec_name: 'pcm_s24le',
            sample_rate: '48000',
            channels: 1,
            bits_per_sample: 24,
          });
        }

        // 解碼每條離散 PCM 音軌並量測主頻與零串音，驗證聲道順序 100% 精確
        tc.expectedFreqs.forEach((expectedHz, trackIdx) => {
          const pcm = execFileSync(ffmpeg, [
            '-v', 'error', '-i', outPath, '-map', `0:a:${trackIdx}`, '-f', 'f32le', 'pipe:1',
          ], options);
          expect(amplitude(pcm, expectedHz), `${tc.name} 音軌 ${trackIdx + 1} 應含 ${expectedHz} Hz`).toBeCloseTo(0.2, 2);
          const otherHz = freqs.find(f => f !== expectedHz);
          expect(amplitude(pcm, otherHz), `${tc.name} 音軌 ${trackIdx + 1} 不應混入 ${otherHz} Hz`).toBeLessThan(0.005);
        });
      }
    } finally {
      const resolved = realpathSync(dir);
      if (path.dirname(resolved) !== realpathSync(tmpdir()) || !path.basename(resolved).startsWith('subtool-xdcam-delivery-')) {
        throw new Error('XDCAM 測試目錄不符');
      }
      rmSync(resolved, { recursive: true, force: true });
    }
  }, 90000);
});
