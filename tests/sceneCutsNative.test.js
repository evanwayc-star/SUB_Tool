// @subtool-ci windows
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { nativeTestTools } from './fixtures/native-tools.cjs';

const require = createRequire(import.meta.url);
const { createSceneCutRuntime } = require('../electron/scene-cut-runtime.js');
const { createMediaProbe } = require('../electron/media-probe.js');
const { motherSourceFingerprint } = require('../electron/mother-source-evidence.js');

const { ffmpeg: FFMPEG, ffprobe: FFPROBE } = nativeTestTools();

describe('electron/scene-cut-runtime 暗場低對比真 FFmpeg 整合驗證', () => {
  it('以真實 FFmpeg 合成低亮度暗場三段影片（Y≈28–45），準確偵測傳統 gt(scene) 漏檢的暗場切鏡並命中快取', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-scenecut-dark-'));
    const videoPath = path.join(tmpDir, 'dark-cuts.mp4');
    const cacheDir = path.join(tmpDir, '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    try {
      execFileSync(FFMPEG, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=#19202a:s=320x180:r=24:d=1,drawbox=x=20:y=30:w=90:h=110:color=#2e3948@1:t=fill',
        '-f', 'lavfi', '-i', 'color=c=#261b20:s=320x180:r=24:d=1,drawbox=x=200:y=40:w=95:h=100:color=#3d2c33@1:t=fill',
        '-f', 'lavfi', '-i', 'color=c=#18241d:s=320x180:r=24:d=1,drawbox=x=110:y=20:w=100:h=130:color=#2b3e33@1:t=fill',
        '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]',
        '-map', '[v]', '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-g', '24',
        videoPath,
      ]);

      const probe = createMediaProbe({ executable: FFPROBE });
      const runtime = createSceneCutRuntime({
        getFFmpegPath: () => FFMPEG,
        probe: (src, opts) => probe.describe(src, opts),
        fingerprintSource: motherSourceFingerprint,
        withEffectCache: async (_src, work) => work({
          directory: cacheDir,
          sharedSourceKey: null,
          verify: () => {},
        }),
      });

      const fakeSender = { isDestroyed: () => false, once: () => {}, removeListener: () => {} };
      const first = await runtime.detect(fakeSender, { path: videoPath, requestId: 'req-dark-1' });
      expect(first.cached).toBe(false);
      const mediumCuts = first.cuts.filter(c => c.s >= 0.32).map(c => c.t);
      expect(mediumCuts).toHaveLength(2);
      expect(mediumCuts[0]).toBeCloseTo(1.0, 2);
      expect(mediumCuts[1]).toBeCloseTo(2.0, 2);

      const second = await runtime.detect(fakeSender, { path: videoPath, requestId: 'req-dark-2' });
      expect(second.cached).toBe(true);
      expect(second.cuts).toEqual(first.cuts);

      // 驗證多段平行掃描（3 段平行 + 邊界重疊拼接）與單路完整掃描結果一致
      const parallelRuntime = createSceneCutRuntime({
        getFFmpegPath: () => FFMPEG,
        probe: (src, opts) => probe.describe(src, opts),
        minParallelDurationSec: 2,
        maxParallelWorkers: 3,
        segmentOverlapSec: 0.45,
      });
      const parallel = await parallelRuntime.detect(fakeSender, { path: videoPath, requestId: 'req-dark-parallel', force: true });
      const parallelMedium = parallel.cuts.filter(c => c.s >= 0.32).map(c => c.t);
      expect(parallelMedium).toHaveLength(2);
      expect(parallelMedium[0]).toBeCloseTo(1.0, 2);
      expect(parallelMedium[1]).toBeCloseTo(2.0, 2);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  it('35-slice H.264 單一長 GOP 中的非關鍵影格切鏡也能準確偵測，不被 Windows DXVA2 凍結漏檢', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-scenecut-slices-'));
    const videoPath = path.join(tmpDir, 'multislice-cuts.mp4');
    const probe = createMediaProbe({ executable: FFPROBE });
    try {
      execFileSync(FFMPEG, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=#203060:s=1920x1028:r=30:d=1',
        '-f', 'lavfi', '-i', 'color=c=#a03030:s=1920x1028:r=30:d=1',
        '-f', 'lavfi', '-i', 'color=c=#208040:s=1920x1028:r=30:d=1',
        '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]',
        '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline',
        '-refs', '1', '-g', '150', '-keyint_min', '150', '-sc_threshold', '0',
        '-x264-params', 'slices=35', '-pix_fmt', 'yuv420p', '-an',
        videoPath,
      ]);
      const runtime = createSceneCutRuntime({
        getFFmpegPath: () => FFMPEG,
        probe: (src, opts) => probe.describe(src, opts),
      });
      const fakeSender = { isDestroyed: () => false, once: () => {}, removeListener: () => {} };
      const res = await runtime.detect(fakeSender, { path: videoPath, requestId: 'req-multislice-1' });
      const mediumCuts = res.cuts.filter(c => c.s >= 0.32).map(c => c.t);
      expect(mediumCuts).toHaveLength(2);
      expect(mediumCuts[0]).toBeCloseTo(1.0, 2);
      expect(mediumCuts[1]).toBeCloseTo(2.0, 2);
    } finally {
      await probe.cancelAllAndWait();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  }, 30000);
});
