// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  normalizeProjectSceneCuts,
  projectSceneCutsToTimeline,
  findNearestSceneCutWithinFrames,
  getSceneCutJump,
  clearDetectedSceneCuts,
} from '../src/scene-cuts.js';
import { buildVideoClipMenu } from '../src/timeline-context-menu-model.js';

const require = createRequire(import.meta.url);
const {
  parseShowinfoPtsLine,
  scoreAdaptiveSceneCuts,
  createSceneCutRuntime,
} = require('../electron/scene-cut-runtime.js');
const { createMediaProbe } = require('../electron/media-probe.js');
const { motherSourceFingerprint } = require('../electron/mother-source-evidence.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN_FFMPEG = path.join(ROOT, 'electron', 'ffmpeg', 'ffmpeg.exe');
const WIN_FFPROBE = path.join(ROOT, 'electron', 'ffmpeg', 'ffprobe.exe');
const HAS_NATIVE_FFMPEG = process.platform === 'win32' && fs.existsSync(WIN_FFMPEG) && fs.existsSync(WIN_FFPROBE);

let State, History, Project, validateProjectIntegrity, migrateProjectSchema;

beforeAll(async () => {
  const parsed = new DOMParser().parseFromString(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), 'text/html');
  document.body.innerHTML = parsed.body.innerHTML;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => {
    const target = {
      measureText() { return { width: 1 }; },
      createLinearGradient: () => ({ addColorStop() {} }),
    };
    return new Proxy(target, {
      get: (object, key) => object[key] || (() => {}),
      set: (object, key, value) => ((object[key] = value), true),
    });
  };
  Object.defineProperty(window, 'subtool', {
    configurable: true,
    value: {
      isDesktop: true,
      fontsList: vi.fn().mockResolvedValue({ fonts: [] }),
      stat: vi.fn().mockResolvedValue({ exists: false }),
    },
  });
  ({ State } = await import('../src/state.js'));
  const { on } = await import('../src/events.js');
  const histMod = await import('../src/history.js');
  History = histMod.History;
  on('history:record', histMod.recordHistory);
  ({ Project, validateProjectIntegrity, migrateProjectSchema } = await import('../src/project.js'));
});

describe('scene-cuts 時間域映射、專案持久化與導航', () => {
  it('支援修剪、偏移、變速、反轉與跨路徑檔名匹配映射至專案影格格網，並排除隱藏軌與靜態圖片', () => {
    const sourceCuts = [
      {
        path: 'D:/Archive/a.mp4',
        name: 'a.mp4',
        cuts: [
          { t: 1.0, s: 0.5 },  // clip1 修剪起點外
          { t: 3.0, s: 0.42 }, // clip1 內：2x 變速，offset=10 -> 10 + (3 - 2)/2 = 10.5s
          { t: 4.0, s: 0.25 }, // 僅 high 靈敏度可見
          { t: 5.0, s: 0.6 },  // clip1 修剪終點邊緣（忽略）
        ],
      },
      {
        // 無絕對路徑（模擬網頁版或跨機搬移後以檔名匹配）
        name: 'rev.mp4',
        cuts: [
          { t: 2.0, s: 0.55 }, // 反轉片段 in=1, out=5, offset=20 -> 20 + (5 - 2)/1 = 23.0s
        ],
      },
    ];

    const clips = [
      // 路徑已從 D:/Archive 搬移到 E:/NewFolder，應透過 name 自動匹配切鏡資料免重跑
      { id: 'c1', path: 'E:/NewFolder/a.mp4', name: 'a.mp4', in: 2, out: 5, offset: 10, speed: 2, reverse: false, vtrack: 0 },
      { id: 'c2', path: '/media/rev.mp4', name: 'rev.mp4', in: 1, out: 5, offset: 20, speed: 1, reverse: true, vtrack: 1 },
      { id: 'c3', path: 'D:/Archive/a.mp4', name: 'a.mp4', in: 2, out: 5, offset: 30, speed: 1, type: 'image', vtrack: 0 },
      { id: 'c4', path: 'D:/Archive/a.mp4', name: 'a.mp4', in: 2, out: 5, offset: 40, speed: 1, vtrack: 2 },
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

  it('normalizeProjectSceneCuts 於桌面模式保留路徑、網頁模式剝除本機路徑僅留檔名', () => {
    const raw = [
      { path: '\\\\Storage\\DCP\\Film_FTR.mov', size: 1024, cuts: [{ t: 12.5, s: 0.65432 }] },
    ];
    const desktopSaved = normalizeProjectSceneCuts(raw, { keepPaths: true });
    expect(desktopSaved).toEqual([
      { path: '\\\\Storage\\DCP\\Film_FTR.mov', name: 'Film_FTR.mov', size: 1024, cuts: [{ t: 12.5, s: 0.6543 }] },
    ]);

    const webSaved = normalizeProjectSceneCuts(raw, { keepPaths: false });
    expect(webSaved).toEqual([
      { name: 'Film_FTR.mov', size: 1024, cuts: [{ t: 12.5, s: 0.6543 }] },
    ]);
    expect(webSaved[0]).not.toHaveProperty('path');
  });

  it('.subtool 專案讀寫完整保存與還原切鏡標記，且清除標記支援 History.undo 復原', () => {
    const savedDoc = {
      app: 'SUB Tool',
      version: 3,
      fps: 24,
      tracks: [{ name: '軌道 1', visible: true, locked: false }],
      cues: [{ track: 1, start: 1, end: 3, text: '對白' }],
      clips: [{ name: 'MightyTrucks.mov', path: 'D:/Films/MightyTrucks.mov', dur: 100, in: 0, out: 100, offset: 0, vtrack: 0, primary: true }],
      media: { name: 'MightyTrucks.mov', path: 'D:/Films/MightyTrucks.mov', size: 9999 },
      notes: [],
      sceneCuts: [
        {
          path: 'D:/Films/MightyTrucks.mov',
          name: 'MightyTrucks.mov',
          cuts: [{ t: 10.0, s: 0.82 }, { t: 42.5, s: 0.61 }],
        },
      ],
    };

    const migrated = migrateProjectSchema(savedDoc);
    expect(validateProjectIntegrity(migrated).valid).toBe(true);
    expect(validateProjectIntegrity({ ...migrated, sceneCuts: ['bad'] }).valid).toBe(false);

    expect(Project.apply(migrated)).toBe(true);
    History.reset();

    expect(State.sceneCuts).toHaveLength(1);
    expect(State.sceneCuts[0].cuts).toEqual([{ t: 10, s: 0.82 }, { t: 42.5, s: 0.61 }]);

    // 清除切鏡標記並驗證 Ctrl+Z 復原
    expect(clearDetectedSceneCuts()).toBe(true);
    expect(State.sceneCuts).toEqual([]);
    History.undo();
    expect(State.sceneCuts).toHaveLength(1);
    expect(State.sceneCuts[0].cuts).toEqual([{ t: 10, s: 0.82 }, { t: 42.5, s: 0.61 }]);
  });

  it('I/O 打點微距貼齊只吸附指定格數內的最近切鏡點', () => {
    const cuts = [2.0, 5.0];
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

describe('electron/scene-cut-runtime 自適應多特徵解析與暗場 FFmpeg 整合驗證', () => {
  it('解析 showinfo 逐格 pts_time 並於運動基底中依 timestampOffset 精準評分突波切鏡', () => {
    expect(parseShowinfoPtsLine('[Parsed_showinfo_2 @ 000] n:   24 pts:  12288 pts_time:1.000000 fmt:yuv420p')).toEqual({
      index: 24,
      ptsTime: 1.0,
    });

    const n = 50;
    const rawMetrics = new Float32Array(n).fill(5.0); // 模擬持續平順跟拍鏡頭基底
    const yMads = new Float32Array(n).fill(3.2);
    const uvMads = new Float32Array(n).fill(0.8);
    const histDeltas = new Float32Array(n).fill(2.4);
    const ptsSeconds = new Float64Array(n);
    for (let i = 0; i < n; i++) ptsSeconds[i] = 0.5 + i * 0.04;

    // 在第 25 格（pts = 1.50s，timestampOffset = -0.5 -> 來源時間 1.00s）發生運動鏡頭硬切
    rawMetrics[25] = 28.0;
    yMads[25] = 14.0;
    histDeltas[25] = 18.0;

    const cuts = scoreAdaptiveSceneCuts({
      rawMetrics,
      yMads,
      uvMads,
      histDeltas,
      ptsSeconds,
      frameCount: n,
      nominalFps: 25,
      videoClock: { timestampOffset: -0.5 },
    });
    expect(cuts).toHaveLength(1);
    expect(cuts[0].t).toBeCloseTo(1.0, 4);
    expect(cuts[0].s).toBeGreaterThanOrEqual(0.32);
  });

  it.skipIf(!HAS_NATIVE_FFMPEG)('以真實 FFmpeg 合成低亮度暗場三段影片（Y≈28–45），準確偵測傳統 gt(scene) 漏檢的暗場切鏡並命中快取', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-scenecut-dark-'));
    const videoPath = path.join(tmpDir, 'dark-cuts.mp4');
    const cacheDir = path.join(tmpDir, '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    try {
      // 模擬夜景／室內低亮度鏡頭切換：
      // Shot 1 (0–1s): 深藍灰室內 + 左側暗光塊
      // Shot 2 (1–2s): 深褐紅反打 + 右側暗光塊（整體亮度差極小，舊版 FFmpeg scene < 0.15 全數漏檢）
      // Shot 3 (2–3s): 深墨綠夜景 + 中央暗光塊
      execFileSync(WIN_FFMPEG, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=#19202a:s=320x180:r=24:d=1,drawbox=x=20:y=30:w=90:h=110:color=#2e3948@1:t=fill',
        '-f', 'lavfi', '-i', 'color=c=#261b20:s=320x180:r=24:d=1,drawbox=x=200:y=40:w=95:h=100:color=#3d2c33@1:t=fill',
        '-f', 'lavfi', '-i', 'color=c=#18241d:s=320x180:r=24:d=1,drawbox=x=110:y=20:w=100:h=130:color=#2b3e33@1:t=fill',
        '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]',
        '-map', '[v]', '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-g', '24',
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
      const first = await runtime.detect(fakeSender, { path: videoPath, requestId: 'req-dark-1' });
      expect(first.cached).toBe(false);
      const mediumCuts = first.cuts.filter(c => c.s >= 0.32).map(c => c.t);
      expect(mediumCuts).toHaveLength(2);
      expect(mediumCuts[0]).toBeCloseTo(1.0, 2);
      expect(mediumCuts[1]).toBeCloseTo(2.0, 2);

      const second = await runtime.detect(fakeSender, { path: videoPath, requestId: 'req-dark-2' });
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
