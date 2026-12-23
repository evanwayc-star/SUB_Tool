// @subtool-ci windows
import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildDeliveryArgv } from '../electron/export-plan.js';
import { nativeTestTools } from './fixtures/native-tools.cjs';

const { ffmpeg, ffprobe } = nativeTestTools();
const fsHz = 48000;
const frequencies = [240, 360, 480, 60, 720, 840]; // L, R, C, LFE, Ls, Rs
const ids = frequencies.map((_, i) => 'bus-' + i);

function amplitude(bytes, channels, channel, Hz) {
  let re = 0, im = 0;
  const n = fsHz / 2;
  for (let i = 0; i < n; i++) {
    const sample = bytes.readFloatLE(((i + fsHz / 4) * channels + channel) * 4);
    const phase = 2 * Math.PI * Hz * i / fsHz;
    re += sample * Math.cos(phase);
    im += sample * Math.sin(phase);
  }
  return 2 * Math.hypot(re, im) / n;
}

it.skipIf(!existsSync(ffmpeg) || !existsSync(ffprobe))('MP3 解碼保留 Mono、左右編組及 5.1 各聲道的方向與電平', () => {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), 'subtool-mp3-delivery-'));
  const options = { windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 };
  try {
    const source = path.join(dir, 'tones.wav');
    const tones = frequencies.map(f => `0.15*sin(2*PI*${f}*t)`).join('|');
    execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `aevalsrc=${tones}:s=48000:d=1:c=5.1`,
      '-metadata', 'title=original mother title', '-c:a', 'pcm_s24le', source], options);
    const buses = ids.map((id, sourceChannel) => ({ id, inputs: [{ file: source, sourceStream: 0, sourceChannel, trimEnd: 1 }] }));
    for (const [streams, gains, mp3Kbps] of [
      ...[96, 128, 160, 192, 224, 256, 320].map(rate =>
        [[{ layout: 'mono', busIds: [ids[2]] }], [[0, 0, 1, 0, 0, 0]], rate]),
      [[{ layout: 'mono', busIds: [ids[5]] }, { layout: 'mono', busIds: [ids[3]] }], [[0, 0, 0, 0, 0, 1], [0, 0, 0, 1, 0, 0]]],
      // ADR-0004 §3：5.1 → 2.0 統一採用 ITU-R BS.775-3 (Lo/Ro + LFE 均分) 係數與 -1.0 dBTP 真峰值限制器，
      // 測試音合成峰值低於門檻時維持 1:1 精確權重（L/R 0 dB、C/Ls/Rs -3 dB、LFE -6 dB）。
      [[{ layout: '5.1', busIds: ids }], [[1, 0, 0.707107, 0.5, 0.707107, 0], [0, 1, 0.707107, 0.5, 0, 0.707107]]],
    ]) {
      const outPath = path.join(dir, 'output.mp3');
      const plan = buildDeliveryArgv({ format: 'mp3', mp3Kbps, audioPlan: { buses, streams }, duration: 1, outPath });
      execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...plan.args], options);
      const meta = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-show_chapters', '-show_format', '-of', 'json', outPath], options));
      expect(meta.streams).toHaveLength(1);
      expect(meta.streams[0]).toMatchObject({ codec_name: 'mp3', codec_type: 'audio', sample_rate: '48000', bit_rate: String((mp3Kbps ?? 320) * 1000), channels: gains.length });
      expect(meta.chapters).toEqual([]);
      expect(meta.format.tags?.title).toBeUndefined();
      const samples = execFileSync(ffmpeg, ['-v', 'error', '-i', outPath, '-map', '0:a:0', '-f', 'f32le', 'pipe:1'], options);
      expect(samples.length).toBe(fsHz * gains.length * 4);
      gains.forEach((weights, side) => weights.forEach((gain, i) => {
        const measured = amplitude(samples, gains.length, side, frequencies[i]);
        // LAME 在較低碼率可能衰減約 0.45 dB；保留 320 kbps 與靜音聲道的原精度。
        if (gain && mp3Kbps < 320) expect(Math.abs(measured / (0.15 * gain) - 1)).toBeLessThan(0.06);
        else expect(measured, `聲道 ${side + 1} 的 ${frequencies[i]} Hz`).toBeCloseTo(0.15 * gain, 2);
      }));
    }
  } finally {
    const resolved = realpathSync(dir);
    if (path.dirname(resolved) !== realpathSync(tmpdir()) || !path.basename(resolved).startsWith('subtool-mp3-delivery-')) throw new Error('MP3 測試目錄不符');
    rmSync(resolved, { recursive: true, force: true });
  }
});
