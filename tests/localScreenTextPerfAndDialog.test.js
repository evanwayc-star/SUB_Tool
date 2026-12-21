import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { parse } from 'acorn';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
  createStreamingRunAggregator,
  resolveLocalOcrMaxWidth,
  runLocalScreenTextJob,
} = require('../electron/local-screen-text-engine.js');
const {
  GPU_VISION_PARTITION,
  createLocalVisionGpuEngine,
  isFileInsideRoots,
  normalizeFsRoot,
} = require('../electron/local-vision-gpu.js');
const {
  temporalMedianRgb24,
  rgb24ToRgbaCrop,
  temporalMedianRgb24ToRgbaCrop,
  areRgb24BoxesUnchanged,
} = require('../electron/vision-opencv-ops.js');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTextPatternRgb(w, h, marker, yStart = Math.floor(h * 0.72), yEnd = Math.floor(h * 0.88)) {
  const buf = new Uint8Array(w * h * 3);
  buf[0] = marker & 255;
  for (let y = yStart; y < yEnd; y++) {
    for (let x = Math.floor(w * 0.2); x < Math.floor(w * 0.8); x++) {
      const on = ((x + marker) % 4) < 2;
      const off = (y * w + x) * 3;
      buf[off] = buf[off + 1] = buf[off + 2] = on ? 245 : 12;
    }
  }
  return buf;
}

function makeMockChild(onStart) {
  const child = new EventEmitter();
  child.pid = 0;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    child.stdout.end();
    child.emit('close', 1);
  });
  queueMicrotask(() => onStart(child));
  return child;
}

describe('本機畫面文字辨識防卡頓：固定緩衝組格、FFmpeg 裁切節流與串流背壓', () => {
  it('使用重用單格緩衝餵入 createStreamingRunAggregator 時，保留代表格獨立拷貝且不受後續覆寫污染', () => {
    const w = 64, h = 36;
    const reused = new Uint8Array(w * h * 3);
    const agg = createStreamingRunAggregator(w, h, null, { cloneOnRetain: true });

    for (let i = 0; i < 8; i++) {
      const frame = makeTextPatternRgb(w, h, 0);
      frame[0] = i + 1;
      reused.set(frame);
      agg.pushFrame(reused);
    }
    // 覆寫共用緩衝成全零，已保留的 first/mid/last 不可被污染
    reused.fill(0);
    agg.pushFrame(reused);
    const { runs, frameCount } = agg.finish();
    expect(frameCount).toBe(9);
    expect(runs).toHaveLength(2);
    expect(runs[0].firstRgb[0]).toBe(1);
    expect(runs[0].lastRgb[0]).toBe(8);
    expect(runs[0].midRgb[0]).toBeGreaterThan(1);
    expect(runs[0].midRgb[0]).toBeLessThan(8);
    expect(runs[1].firstRgb).toBeNull();
  });

  it('runLocalScreenTextJob 限制 FFmpeg 執行緒、依 region 預裁切、串流逐區段推論並回報段內進度', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-local-perf-'));
    tempDirs.push(cacheDir);

    const spawnArgs = [];
    const probeJson = JSON.stringify({ streams: [{ width: 320, height: 180 }] });
    // region = bottom 50% (x:0.1, y:0.5, width:0.8, height:0.5) => 256 x 90 at (32, 90)
    const cropW = 256, cropH = 90;
    const frameBytes = cropW * cropH * 3;
    const frameA = makeTextPatternRgb(cropW, cropH, 0, 40, 72);
    const frameB = makeTextPatternRgb(cropW, cropH, 3, 20, 52);
    const blank = new Uint8Array(frameBytes);

    const spawnChild = vi.fn((exe, args) => {
      spawnArgs.push({ exe, args });
      if (exe === 'mock-ffprobe') {
        return makeMockChild(child => {
          child.stdout.end(Buffer.from(probeJson, 'utf8'));
          child.emit('close', 0);
        });
      }
      return makeMockChild(child => {
        // 混合極小與跨格不等長 chunk 驗證固定緩衝組格無資料錯位
        const allFrames = [frameA, frameA, frameA, blank, blank, frameB, frameB, frameB];
        const streamBuf = Buffer.concat(allFrames.map(f => Buffer.from(f)));
        let offset = 0;
        const sizes = [17, 4096, 65536, 13, 12345];
        let si = 0;
        while (offset < streamBuf.length) {
          const take = sizes[si++ % sizes.length];
          child.stdout.write(streamBuf.subarray(offset, Math.min(streamBuf.length, offset + take)));
          offset += take;
        }
        child.stdout.end();
        child.emit('close', 0);
      });
    });

    const ocrCalls = [];
    const progressEvents = [];
    const visionGpu = {
      getBackendLabel: () => 'WebGPU · Test',
      recognizeRgbaFrame: vi.fn(async payload => {
        ocrCalls.push({
          width: payload.width,
          height: payload.height,
          hasRgb: payload.rgb instanceof Uint8Array,
          hasRgba: payload.rgba instanceof Uint8Array,
        });
        return {
          lines: [{
            text: ocrCalls.length === 1 ? '第一句字幕' : '第二句字幕',
            confidence: 0.96,
            rect: { x: 40, y: 42, w: 120, h: 16 },
          }],
        };
      }),
    };

    const result = await runLocalScreenTextJob({
      request: {
        path: 'C:\\fake\\trailer.mp4',
        start: 0,
        end: 2,
        samplesPerSecond: 4,
        frameWidth: 320,
        sourceLang: 'zh',
        model: 'ppocr-v5-gpu',
        smartAccuracy: true,
        contentMode: 'faithful',
        region: { x: 0.1, y: 0.5, width: 0.8, height: 0.5 },
      },
      cacheDir,
      ffmpegPath: 'mock-ffmpeg',
      ffprobePath: 'mock-ffprobe',
      sourceEvidence: { size: 100n, mtimeNs: 1n, ino: 1n },
      visionGpu,
      spawnChild,
      onProgress: p => progressEvents.push(p),
    });

    const ffmpegCall = spawnArgs.find(c => c.exe === 'mock-ffmpeg');
    expect(ffmpegCall).toBeTruthy();
    const threadsIdx = ffmpegCall.args.indexOf('-threads');
    expect(threadsIdx).toBeGreaterThan(-1);
    expect(Number(ffmpegCall.args[threadsIdx + 1])).toBeGreaterThanOrEqual(2);
    expect(Number(ffmpegCall.args[threadsIdx + 1])).toBeLessThanOrEqual(4);

    const vfIdx = ffmpegCall.args.indexOf('-vf');
    expect(ffmpegCall.args[vfIdx + 1]).toContain(`crop=${cropW}:${cropH}:32:90`);

    // 兩段有文字區段均只送出裁切後尺寸（256x90）且走 RGB24 省掉主行程 RGBA 展開
    expect(ocrCalls).toHaveLength(2);
    expect(ocrCalls[0]).toMatchObject({ width: cropW, height: cropH, hasRgb: true });
    // 應於單一視窗內逐步回報進度（不僅只有開頭 1% 與視窗結束 100%）
    expect(progressEvents.length).toBeGreaterThanOrEqual(3);
    // 還原回全畫格座標後 (y=42+90=132, cy=140/180=0.777 >= 0.68) 應歸類為 bottom dialogue
    expect(result.cues.map(c => ({ text: c.text, slot: c.slot, kind: c.kind }))).toEqual([
      { text: '第一句字幕', slot: 'bottom', kind: 'dialogue' },
      { text: '第二句字幕', slot: 'bottom', kind: 'dialogue' },
    ]);
  });

  it('temporalMedianRgb24ToRgbaCrop 與分段 temporalMedianRgb24 + rgb24ToRgbaCrop 逐位元一致', () => {
    const w = 16, h = 10;
    const a = new Uint8Array(w * h * 3);
    const b = new Uint8Array(w * h * 3);
    const c = new Uint8Array(w * h * 3);
    for (let i = 0; i < a.length; i++) {
      a[i] = (i * 37) % 256;
      b[i] = (i * 73 + 11) % 256;
      c[i] = (i * 19 + 200) % 256;
    }
    const region = { x: 0.25, y: 0.2, width: 0.5, height: 0.6 };
    const expected = rgb24ToRgbaCrop(temporalMedianRgb24(a, b, c), w, h, region);
    const fused = temporalMedianRgb24ToRgbaCrop(a, b, c, w, h, region);
    expect(fused.width).toBe(expected.width);
    expect(fused.height).toBe(expected.height);
    expect(fused.offsetX).toBe(expected.offsetX);
    expect(fused.offsetY).toBe(expected.offsetY);
    expect([...fused.data]).toEqual([...expected.data]);
  });

  it('MAX 逐格（29.97 FPS）動畫背景劇烈變化下，奇數格進出點、直接換句與雙重字卡疊加皆維持嚴格 0 格誤差且大幅削減重複 OCR', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-local-ssim-'));
    tempDirs.push(cacheDir);

    const w = 320, h = 180;
    const exactFps = 30000 / 1001;
    const subRect = { x: 64, y: 136, w: 192, h: 24 };
    const cardRect = { x: 80, y: 64, w: 160, h: 24 };
    // 120 格（29.97fps）每格皆有移動動畫背景，刻意將所有轉場設在奇數格驗證 0 格誤差：
    // - 0..16: 無字幕（僅動態背景）
    // - 17..60: 底部字幕 A（於奇數格 17 進場）
    // - 61..92: 底部直接切換為字幕 B（於奇數格 61 換句，無空檔）
    // - 75..92: 中央同時跳出第二張疊加字卡 C（於奇數格 75 疊加進場，底部字幕 B 仍維持不動）
    // - 93..119: 全部字幕於奇數格 93 消失
    const frames = [];
    for (let fi = 0; fi < 120; fi++) {
      const buf = new Uint8Array(w * h * 3);
      // 上頂部 y=6..42 每格橫移的高對比動畫背景（不覆蓋中央字卡與底部字幕）
      const animX0 = (fi * 13) % (w - 48);
      for (let y = 6; y < 42; y++) {
        for (let x = animX0; x < animX0 + 40; x++) {
          const off = (y * w + x) * 3;
          const v = ((x + y + fi) % 5) < 2 ? 250 : 10;
          buf[off] = buf[off + 1] = buf[off + 2] = v;
        }
      }
      // 底部對白：17..60 為相位 0，61..92 為相位 2
      if (fi >= 17 && fi <= 92) {
        const subPhase = fi < 61 ? 0 : 2;
        for (let y = subRect.y; y < subRect.y + subRect.h; y++) {
          for (let x = subRect.x; x < subRect.x + subRect.w; x++) {
            const on = ((x + subPhase) % 4) < 2;
            const off = (y * w + x) * 3;
            buf[off] = buf[off + 1] = buf[off + 2] = on ? 245 : 12;
          }
        }
      }
      // 中央疊加字卡：75..92 出現
      if (fi >= 75 && fi <= 92) {
        for (let y = cardRect.y; y < cardRect.y + cardRect.h; y++) {
          for (let x = cardRect.x; x < cardRect.x + cardRect.w; x++) {
            const on = ((x + 1) % 4) < 2;
            const off = (y * w + x) * 3;
            buf[off] = buf[off + 1] = buf[off + 2] = on ? 250 : 8;
          }
        }
      }
      frames.push(buf);
    }

    expect(areRgb24BoxesUnchanged(frames[17], frames[40], w, h, [subRect])).toBe(true);
    expect(areRgb24BoxesUnchanged(frames[60], frames[61], w, h, [subRect])).toBe(false);
    expect(resolveLocalOcrMaxWidth({ frameWidth: 1920, model: 'ppocr-v5-gpu' })).toBe(1280);
    expect(resolveLocalOcrMaxWidth({ frameWidth: 1920, model: 'ppocr-v5-fast' })).toBe(960);

    const ffmpegInvocations = [];
    const spawnChild = vi.fn((exe, args) => {
      if (exe === 'mock-ffprobe') {
        return makeMockChild(child => {
          // 模擬含 1 格 B-frame 起始偏移 (video.start_time = 0.033367, format.start_time = 0) 的容器
          child.stdout.end(Buffer.from(JSON.stringify({
            format: { start_time: '0.000000' },
            streams: [{ index: 1, codec_type: 'video', width: w, height: h, start_time: '0.033367' }],
          }), 'utf8'));
          child.emit('close', 0);
        });
      }
      ffmpegInvocations.push(args);
      return makeMockChild(child => {
        child.stdout.end(Buffer.concat(frames.map(f => Buffer.from(f))));
        child.emit('close', 0);
      });
    });

    let gpuCalls = 0;
    const visionGpu = {
      getBackendLabel: () => 'WebGPU · NVIDIA',
      recognizeRgbaFrame: vi.fn(async payload => {
        gpuCalls++;
        const boxes = [];
        const lines = [];
        // 偵測底部字幕區是否有高對比筆畫
        const botP0 = ((subRect.y + 4) * payload.width + subRect.x) * 3;
        const botP2 = ((subRect.y + 4) * payload.width + subRect.x + 2) * 3;
        if (Math.abs(payload.rgb[botP0] - payload.rgb[botP2]) > 100) {
          boxes.push(subRect);
          lines.push({
            text: payload.rgb[botP0] > 128 ? '今晚是大日子' : '我準備好成為狼人',
            confidence: 0.97,
            rect: subRect,
          });
        }
        // 偵測中央字卡區是否有高對比筆畫
        const cenP0 = ((cardRect.y + 4) * payload.width + cardRect.x) * 3;
        const cenP2 = ((cardRect.y + 4) * payload.width + cardRect.x + 2) * 3;
        if (Math.abs(payload.rgb[cenP0] - payload.rgb[cenP2]) > 100) {
          boxes.push(cardRect);
          lines.push({
            text: '福來弟登場',
            confidence: 0.98,
            rect: cardRect,
          });
        }
        return { boxes, lines, backend: 'WebGPU · NVIDIA' };
      }),
    };

    const result = await runLocalScreenTextJob({
      request: {
        path: 'C:\\fake\\wolf-trailer.mp4',
        start: 0,
        end: 120 / exactFps,
        samplesPerSecond: 29.97,
        frameWidth: 320,
        sourceLang: 'auto',
        model: 'ppocr-v5-gpu',
        smartAccuracy: true,
        contentMode: 'faithful',
      },
      cacheDir,
      ffmpegPath: 'mock-ffmpeg',
      ffprobePath: 'mock-ffprobe',
      sourceEvidence: { size: 200n, mtimeNs: 2n, ino: 2n },
      visionGpu,
      spawnChild,
    });

    // 驗證 FPS-SYNC 取樣參數：-copyts -noaccurate_seek 與 timestampOffset 補償 (0 - (-0.033367) = +0.033367s = 33367us)
    expect(ffmpegInvocations).toHaveLength(1);
    expect(ffmpegInvocations[0]).toEqual(expect.arrayContaining(['-copyts', '-start_at_zero', '-noaccurate_seek', '-map', '0:1']));
    const ssIdx = ffmpegInvocations[0].indexOf('-ss');
    expect(ffmpegInvocations[0][ssIdx + 1]).toBe('0.033367');
    const vfArg = ffmpegInvocations[0][ffmpegInvocations[0].indexOf('-vf') + 1];
    expect(vfArg).toContain('setpts=PTS-(33367),fps=30000/1001:start_time=0:round=near');

    // 120 格每格移動背景下，遞迴二分錨點確認仍省去約 70% 重複推論（<= 42 次，遠低於 120 次）
    expect(gpuCalls).toBeLessThanOrEqual(42);

    // 嚴格 0 格誤差驗收（±0.000 格！）：所有奇數格 In / Out / 換句 / 疊加字卡邊界分毫不差
    expect(result.cues).toHaveLength(3);
    const byText = Object.fromEntries(result.cues.map(c => [c.text, c]));
    expect(Math.round(byText['今晚是大日子'].start * exactFps)).toBe(17);
    expect(Math.round(byText['今晚是大日子'].end * exactFps)).toBe(61);
    expect(Math.round(byText['我準備好成為狼人'].start * exactFps)).toBe(61);
    expect(Math.round(byText['我準備好成為狼人'].end * exactFps)).toBe(93);
    expect(Math.round(byText['福來弟登場'].start * exactFps)).toBe(75);
    expect(Math.round(byText['福來弟登場'].end * exactFps)).toBe(93);
  });

  it('封裝版 GPU 視窗使用隔離 partition 避開 defaultSession 阻擋、封鎖外部網路，且視窗失敗時快取狀態不重覆建立視窗', async () => {
    const allowed = [normalizeFsRoot(path.resolve('electron'))];
    const hostUrl = new URL(`file:///${path.resolve('electron/gpu-vision-host.html').replaceAll('\\', '/')}`).href;
    expect(isFileInsideRoots(hostUrl, allowed)).toBe(true);
    expect(isFileInsideRoots('https://evil.example/payload.wasm', allowed)).toBe(false);
    expect(isFileInsideRoots('file:///C:/Windows/System32/drivers/etc/hosts', allowed)).toBe(false);

    const createdOpts = [];
    let beforeReqFilter = null;
    class FailingMockBrowserWindow extends EventEmitter {
      constructor(opts) {
        super();
        createdOpts.push(opts);
        this.destroyed = false;
        this.webContents = Object.assign(new EventEmitter(), {
          session: {
            webRequest: {
              onBeforeRequest: fn => { beforeReqFilter = fn; },
            },
          },
          setWindowOpenHandler: vi.fn(),
        });
      }
      isDestroyed() { return this.destroyed; }
      destroy() {
        this.destroyed = true;
        this.emit('closed');
      }
      async loadFile() {
        throw new Error('simulated window load failure');
      }
    }

    const engine = createLocalVisionGpuEngine({
      BrowserWindow: FailingMockBrowserWindow,
      ipcMain: new EventEmitter(),
    });
    try {
      // 送出兩次極小空白格：第一次視窗失敗後應平滑改走背景 Worker，且第二次不可再 new BrowserWindow
      const blank = new Uint8Array(32 * 32 * 3);
      const hasDetectorModel = fs.existsSync(path.resolve('electron/frame-ocr/paddle/detector.onnx'));
      if (hasDetectorModel) {
        const r1 = await engine.recognizeRgbaFrame({ rgb: blank, width: 32, height: 32 });
        const r2 = await engine.recognizeRgbaFrame({ rgb: blank, width: 32, height: 32 });
        expect(r1.backend).toBe('CPU SIMD');
        expect(r2.backend).toBe('CPU SIMD');
      } else {
        // CI 環境不追蹤大型 .onnx 模型檔；兩次呼叫應都只走 CPU Worker 且不重複建立 GPU 視窗
        await expect(engine.recognizeRgbaFrame({ rgb: blank, width: 32, height: 32 })).rejects.toThrow(/ENOENT|detector\.onnx/i);
        await expect(engine.recognizeRgbaFrame({ rgb: blank, width: 32, height: 32 })).rejects.toThrow(/ENOENT|detector\.onnx/i);
      }
      expect(createdOpts).toHaveLength(1);
      expect(createdOpts[0].webPreferences.partition).toBe(GPU_VISION_PARTITION);
      expect(beforeReqFilter).toBeTypeOf('function');
      let netBlocked = false;
      beforeReqFilter({ url: 'https://cdn.jsdelivr.net/npm/onnxruntime-web/dist/ort.wasm' }, res => {
        netBlocked = Boolean(res.cancel);
      });
      expect(netBlocked).toBe(true);
      expect(engine.getBackendLabel()).toBe('CPU SIMD');
    } finally {
      await engine.stop();
    }
  });
});

describe('存檔與匯出對話框：非同步預設目錄解析，避免觸發 Windows MRU 網路列舉卡頓', () => {
  function extractMainDialogSlice(channel) {
    const source = fs.readFileSync(path.resolve('electron/main.js'), 'utf8');
    const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
    const nodes = ast.body.filter(node =>
      (node.type === 'VariableDeclaration' && node.declarations.some(d => d.id?.name === '_nativeFileDialogBusy'))
      || (node.type === 'ExpressionStatement'
        && node.expression?.callee?.object?.name === 'ipcMain'
        && node.expression.callee.property?.name === 'handle'
        && node.expression.arguments[0]?.value === channel));
    return nodes.map(node => source.slice(node.start, node.end)).join('\n');
  }

  function loadAsyncDirHelpers({ settingsDirs, statImpl, fallbackDir }) {
    const source = fs.readFileSync(path.resolve('electron/main.js'), 'utf8');
    const begin = source.indexOf('async function resolveLastDir(');
    expect(begin).toBeGreaterThan(-1);
    const end = source.indexOf('let _nativeFileDialogBusy = false;', begin);
    expect(end).toBeGreaterThan(begin);
    const snippet = source.slice(begin, end);
    return vm.runInNewContext(
      `let _lastDirs = ${JSON.stringify(settingsDirs)};\n${snippet}\n({ resolveLastDir, resolveSaveDefaultPath })`,
      {
        path,
        os,
        fsp: { stat: statImpl },
        settingsFile: { read: () => ({ lastDirs: settingsDirs }) },
        app: { getPath: () => fallbackDir },
        setTimeout,
        clearTimeout,
      },
    );
  }

  it('resolveLastDir 以非同步逾時探測目錄，慢速／離線 NAS 不阻塞主行程並自動退回本機目錄', async () => {
    const localMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-local-dir-'));
    const docsFallback = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-docs-dir-'));
    tempDirs.push(localMediaDir, docsFallback);

    const { resolveLastDir, resolveSaveDefaultPath } = loadAsyncDirHelpers({
      settingsDirs: {
        project: '\\\\Storage\\DCP\\OfflineFilm',
        media: localMediaDir,
      },
      statImpl: p => {
        if (String(p).startsWith('\\\\Storage')) {
          return new Promise(() => {}); // 模擬掛起的 SMB/NAS
        }
        return fs.promises.stat(p);
      },
      fallbackDir: docsFallback,
    });

    const t0 = Date.now();
    const resolved = await resolveLastDir('project', { fallbackKinds: ['media'], timeoutMs: 60 });
    expect(Date.now() - t0).toBeLessThan(400);
    expect(resolved).toBe(localMediaDir);

    const savePath = await resolveSaveDefaultPath('project', 'V_100%小狼人.subtool', {
      fallbackKinds: ['media'],
      timeoutMs: 60,
    });
    expect(savePath).toBe(path.join(localMediaDir, 'V_100%小狼人.subtool'));
  });

  it('dialog:saveProject 與 dialog:exportSub 均帶入完整預設目錄並於存檔後記憶目錄', async () => {
    const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-save-dir-'));
    tempDirs.push(saveDir);

    // 1. dialog:saveProject
    {
      const code = extractMainDialogSlice('dialog:saveProject');
      const handlers = new Map();
      const showIsolatedSaveDialog = vi.fn(async (_owner, opts) => ({
        canceled: false,
        filePath: opts.defaultPath,
      }));
      const rememberDir = vi.fn();
      const resolveSaveDefaultPath = vi.fn(async (_kind, name) => path.join(saveDir, name));
      const writeRendererProject = vi.fn(async p => p);

      vm.runInNewContext(code, {
        path,
        BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false, focus: vi.fn() }) },
        mainWin: { isDestroyed: () => false, focus: vi.fn() },
        dialog: { showSaveDialog: vi.fn() },
        showIsolatedSaveDialog,
        resolveSaveDefaultPath,
        rememberDir,
        ExportLease: { captureOutputDirectory: d => ({ requestedPath: d }) },
        projectWorkspace: {
          acceptsRendererProject: () => true,
          writeRendererProject,
        },
        ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      });

      const out = await handlers.get('dialog:saveProject')({ sender: {} }, { name: 'demo.subtool', b64: 'e30=' });
      expect(out).toBe(path.join(saveDir, 'demo.subtool'));
      expect(resolveSaveDefaultPath).toHaveBeenCalledWith('project', 'demo.subtool', expect.any(Object));
      expect(showIsolatedSaveDialog).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ defaultPath: path.join(saveDir, 'demo.subtool') }),
      );
      expect(rememberDir).toHaveBeenCalledWith('project', path.join(saveDir, 'demo.subtool'));
    }

    // 2. dialog:exportSub
    {
      const code = extractMainDialogSlice('dialog:exportSub');
      const handlers = new Map();
      const showIsolatedSaveDialog = vi.fn(async (_owner, opts) => ({
        canceled: false,
        filePath: opts.defaultPath,
      }));
      const rememberDir = vi.fn();
      const resolveSaveDefaultPath = vi.fn(async (_kind, name) => path.join(saveDir, name));

      vm.runInNewContext(code, {
        path,
        BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false, focus: vi.fn() }) },
        mainWin: { isDestroyed: () => false, focus: vi.fn() },
        dialog: { showSaveDialog: vi.fn() },
        showIsolatedSaveDialog,
        resolveSaveDefaultPath,
        rememberDir,
        directoryOutput: { write: vi.fn(async () => ({ written: 1, conflicted: 0 })) },
        ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      });

      const out = await handlers.get('dialog:exportSub')({ sender: {} }, { name: 'sub.srt', b64: 'e30=', ext: 'srt' });
      expect(out).toBe(path.join(saveDir, 'sub.srt'));
      expect(resolveSaveDefaultPath).toHaveBeenCalledWith('export', 'sub.srt', expect.any(Object));
      expect(showIsolatedSaveDialog).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ defaultPath: path.join(saveDir, 'sub.srt') }),
      );
      expect(rememberDir).toHaveBeenCalledWith('export', path.join(saveDir, 'sub.srt'));
    }
  });
});
