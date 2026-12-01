import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  projectSceneCutsToTimeline,
  findNearestSceneCutWithinFrames,
  getSceneCutJump,
} from '../src/scene-cuts.js';
import { buildVideoClipMenu } from '../src/timeline-context-menu-model.js';

const require = createRequire(import.meta.url);
const {
  parseMetadataLineFactory,
  parseFfmpegProgressTimeSeconds,
  createSceneCutRuntime,
} = require('../electron/scene-cut-runtime.js');
const { createMediaProbe } = require('../electron/media-probe.js');
const { motherSourceFingerprint } = require('../electron/mother-source-evidence.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN_FFMPEG = path.join(ROOT, 'electron', 'ffmpeg', 'ffmpeg.exe');
const WIN_FFPROBE = path.join(ROOT, 'electron', 'ffmpeg', 'ffprobe.exe');
const HAS_NATIVE_FFMPEG = process.platform === 'win32' && fs.existsSync(WIN_FFMPEG) && fs.existsSync(WIN_FFPROBE);

describe('scene-cuts 時間域映射、打點貼齊與導航', () => {
  it('支援修剪、偏移、變速與反轉片段映射至專案影格格網，並排除隱藏軌與靜態圖片', () => {
    const sourceCuts = new Map([
      ['path:/media/a.mp4', [
        { t: 1.0, s: 0.5 },  // clip1 修剪起點外
        { t: 3.0, s: 0.42 }, // clip1 內：2x 變速，offset=10 -> 10 + (3 - 2)/2 = 10.5s
        { t: 4.0, s: 0.25 }, // 僅 high 靈敏度可見
        { t: 5.0, s: 0.6 },  // clip1 修剪終點邊緣（忽略）
      ]],
      ['path:/media/rev.mp4', [
        { t: 2.0, s: 0.55 }, // 反轉片段 in=1, out=5, offset=20 -> 20 + (5 - 2)/1 = 23.0s
      ]],
    ]);

    const clips = [
      { id: 'c1', path: '/media/a.mp4', in: 2, out: 5, offset: 10, speed: 2, reverse: false, vtrack: 0 },
      { id: 'c2', path: '/media/rev.mp4', in: 1, out: 5, offset: 20, speed: 1, reverse: true, vtrack: 1 },
      { id: 'c3', path: '/media/a.mp4', in: 2, out: 5, offset: 30, speed: 1, type: 'image', vtrack: 0 },
      { id: 'c4', path: '/media/a.mp4', in: 2, out: 5, offset: 40, speed: 1, vtrack: 2 },
    ];
    const videoTracks = [
      { visible: true },
      { visible: true },
      { visible: false },
    ];

    const medium = projectSceneCutsToTimeline({
      clips,
      videoTracks,
      sourceCuts,
      sensitivity: 'medium',
      fps: 24,
      dropFrame: false,
    });
    expect(medium.map(c => ({ time: c.time, clipId: c.clipId }))).toEqual([
      { time: 10.5, clipId: 'c1' },
      { time: 23.0, clipId: 'c2' },
    ]);

    const high = projectSceneCutsToTimeline({
      clips,
      videoTracks,
      sourceCuts,
      sensitivity: 'high',
      fps: 24,
      dropFrame: false,
    });
    expect(high.map(c => c.time)).toEqual([10.5, 11.0, 23.0]);
  });

  it('I/O 打點微距貼齊只吸附指定格數內的最近切鏡點', () => {
    const cuts = [2.0, 5.0];
    // 25 fps -> 1 格 = 0.04s，±2 格 = ±0.08s
    expect(findNearestSceneCutWithinFrames(2.08, cuts, 25, 2)).toBe(2.0);
    expect(findNearestSceneCutWithinFrames(2.12, cuts, 25, 2)).toBeNull();
    expect(findNearestSceneCutWithinFrames(2.04, cuts, 25, 0)).toBeNull();
  });

  it('上／下一個切鏡跳轉精準跨越目前所在格而不原地踏步', () => {
    const cuts = [1.0, 3.5, 8.0];
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 0, dir: 1, fps: 25 })).toBe(1.0);
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 1.0, dir: 1, fps: 25 })).toBe(3.5);
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 3.5, dir: -1, fps: 25 })).toBe(1.0);
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 8.0, dir: 1, fps: 25 })).toBeNull();
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 1.0, dir: -1, fps: 25 })).toBeNull();
  });

  it('影片右鍵選單在可讀取動態影片時顯示「偵測鏡頭切換」，圖片與固定畫面不顯示', () => {
    let triggered = 0;
    const menu = buildVideoClipMenu(
      { name: 'clip.mp4', canDetectSceneCuts: true, locked: true },
      { detectSceneCuts: () => { triggered += 1; } },
    );
    const item = menu.find(entry => entry.id === 'detect_scene_cuts');
    expect(item?.label).toBe('🎞 偵測鏡頭切換');
    item.act();
    expect(triggered).toBe(1);

    expect(buildVideoClipMenu({ isImage: true, canDetectSceneCuts: true }).some(i => i.id === 'detect_scene_cuts')).toBe(false);
    expect(buildVideoClipMenu({ frozen: true, canDetectSceneCuts: true }).some(i => i.id === 'detect_scene_cuts')).toBe(false);
  });
});

describe('electron/scene-cut-runtime 解析與實際 FFmpeg 整合驗證', () => {
  it('將 FFmpeg metadata pts_time 依容器 timestampOffset 換算為母素材來源時間', () => {
    const cuts = [];
    // 容器從 5.0s 開始，視訊從 5.5s 開始 -> timestampOffset = -0.5
    const feed = parseMetadataLineFactory({ timestampOffset: -0.5 }, cuts);
    feed('frame:10   pts:2500   pts_time:2.500000');
    feed('lavfi.scene_score=0.482100');
    expect(cuts).toEqual([{ t: 2.0, s: 0.4821 }]);
    expect(parseFfmpegProgressTimeSeconds('frame= 120 fps=0.0 q=-0.0 time=00:01:05.50 bitrate=N/A')).toBeCloseTo(65.5, 3);
  });

  it.skipIf(!HAS_NATIVE_FFMPEG)('以真實 FFmpeg 合成三段黑白切換影片，準確偵測切鏡秒數並命中快取', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-scenecut-'));
    const videoPath = path.join(tmpDir, 'cuts.mp4');
    const cacheDir = path.join(tmpDir, '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    try {
      // 0–1s 純黑，1–2s 純白，2–3s 純黑（25 fps，切鏡精確位於 1.00s 與 2.00s）
      execFileSync(WIN_FFMPEG, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=25:d=1',
        '-f', 'lavfi', '-i', 'color=c=white:s=160x90:r=25:d=1',
        '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=25:d=1',
        '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]',
        '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25',
        videoPath,
      ]);

      const probe = createMediaProbe({ executable: WIN_FFPROBE });
      const runtime = createSceneCutRuntime({
        getFFmpegPath: () => WIN_FFMPEG,
        probe: (src, opts) => probe.describe(src, opts),
        fingerprintSource: motherSourceFingerprint,
        withEffectCache: async (_src, work) => work({
          directory: cacheDir,
          sharedSourceKey: null,
          verify: () => {},
        }),
      });

      const fakeSender = { isDestroyed: () => false, once: () => {}, removeListener: () => {} };
      const first = await runtime.detect(fakeSender, { path: videoPath, requestId: 'req-1' });
      expect(first.cached).toBe(false);
      const majorCuts = first.cuts.filter(c => c.s >= 0.32).map(c => c.t);
      expect(majorCuts.length).toBe(2);
      expect(majorCuts[0]).toBeCloseTo(1.0, 2);
      expect(majorCuts[1]).toBeCloseTo(2.0, 2);

      const second = await runtime.detect(fakeSender, { path: videoPath, requestId: 'req-2' });
      expect(second.cached).toBe(true);
      expect(second.cuts).toEqual(first.cuts);
    } finally {
      await probeCleanupSafe(tmpDir);
    }
  });
});

async function probeCleanupSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}
