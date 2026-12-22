import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const { parse } = require('acorn');
const {
  PADDLE_SERVER_MODELS,
  modelDownloadUrl,
  createPaddleServerManager,
} = require('../electron/paddle-server-models');
const {
  composeDetectedBoxesPng,
  recognizeCroppedBoxesViaCloud,
} = require('../electron/hybrid-cloud-ocr');
const { createScreenTextSettings, validateScreenTextOptions } = require('../electron/screen-text-settings');
const { createScreenTextRuntime } = require('../electron/screen-text-runtime');
const { createFrameTextRuntime } = require('../electron/frame-text-runtime');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSender() {
  return Object.assign(new EventEmitter(), { isDestroyed: () => false });
}

function makeSyntheticRgbFrame(width, height) {
  const buf = Buffer.alloc(width * height * 3, 20);
  // 製造高對比橫向筆畫帶，讓 Sobel-X 文字候選門檻穩定觸發
  for (let y = Math.floor(height * 0.6); y < Math.floor(height * 0.85); y++) {
    for (let x = 4; x < width - 4; x++) {
      const bright = (x % 3) === 0;
      const off = (y * width + x) * 3;
      buf[off] = buf[off + 1] = buf[off + 2] = bright ? 245 : 10;
    }
  }
  return buf;
}

function makeTinyPngBase64(width = 64, height = 32) {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 240;
    png.data[i + 1] = 240;
    png.data[i + 2] = 240;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png).toString('base64');
}

function makeChunkStreamResponse(bytes, { status = 200, chunkSize = 16 } = {}) {
  let offset = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    body: {
      getReader() {
        return {
          async read() {
            if (offset >= bytes.length) return { done: true, value: undefined };
            const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
            offset += slice.length;
            return { done: false, value: slice };
          },
        };
      },
    },
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

describe('PP-OCRv5 Server 模型下載與 SHA-256 驗證', () => {
  it('官方鎖定版本的 HuggingFace 模型清單與下載連結正確', () => {
    expect(Object.keys(PADDLE_SERVER_MODELS)).toEqual(['server-detector.onnx', 'server-recognizer.onnx']);
    for (const entry of Object.values(PADDLE_SERVER_MODELS)) {
      expect(entry.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.size).toBeGreaterThan(50_000_000);
      expect(modelDownloadUrl(entry)).toBe(`https://huggingface.co/${entry.repo}/resolve/${entry.revision}/${entry.file}`);
    }
  });

  it('串流下載、SHA-256 校驗、原子落盤、並發合併與校驗失敗自動清除暫存檔', async () => {
    const dir = makeTempDir('subtool-paddle-server-');
    const detBytes = Buffer.from('FAKE-SERVER-DETECTOR-ONNX-PAYLOAD-1234567890');
    const recBytes = Buffer.from('FAKE-SERVER-RECOGNIZER-ONNX-PAYLOAD-ABCDEFGHIJ');
    const models = {
      'server-detector.onnx': {
        label: 'Det',
        repo: 'PaddlePaddle/test-det',
        revision: 'a'.repeat(40),
        file: 'inference.onnx',
        size: detBytes.length,
        sha256: crypto.createHash('sha256').update(detBytes).digest('hex'),
      },
      'server-recognizer.onnx': {
        label: 'Rec',
        repo: 'PaddlePaddle/test-rec',
        revision: 'b'.repeat(40),
        file: 'inference.onnx',
        size: recBytes.length,
        sha256: crypto.createHash('sha256').update(recBytes).digest('hex'),
      },
    };

    // 1. 篡改內容時 SHA-256 校驗必須拒絕並清除暫存檔
    const badMgr = createPaddleServerManager({
      dir,
      models,
      requestFn: vi.fn(async () => makeChunkStreamResponse(Buffer.alloc(detBytes.length, 0x78))),
    });
    expect(badMgr.isReady()).toBe(false);
    await expect(badMgr.ensureDownloaded()).rejects.toThrow(/SHA-256/);
    expect(fs.readdirSync(dir)).toEqual([]);

    // 2. 正常串流下載 + 同時兩次呼叫只發起一組下載請求 + 進度回報
    const broadcastEvents = [];
    const requestFn = vi.fn(async url => {
      await new Promise(resolve => setTimeout(resolve, 10));
      if (url.includes('test-det')) return makeChunkStreamResponse(detBytes, { chunkSize: 8 });
      if (url.includes('test-rec')) return makeChunkStreamResponse(recBytes, { chunkSize: 8 });
      throw new Error('unexpected url');
    });
    const okMgr = createPaddleServerManager({
      dir,
      models,
      requestFn,
      onBroadcastProgress: info => broadcastEvents.push(info),
    });
    const [stA, stB] = await Promise.all([okMgr.ensureDownloaded(), okMgr.ensureDownloaded()]);
    expect(stA.ready).toBe(true);
    expect(stB.ready).toBe(true);
    expect(requestFn).toHaveBeenCalledTimes(2);
    expect(okMgr.isReady()).toBe(true);
    expect(broadcastEvents.at(-1)).toMatchObject({ downloading: false, ready: true, percent: 1 });
    expect(fs.readFileSync(path.join(dir, 'server-detector.onnx'))).toEqual(detBytes);
    expect(fs.readFileSync(path.join(dir, 'server-recognizer.onnx'))).toEqual(recBytes);

    // 3. main.js 的三個 Server 模型 IPC 必須驗證主視窗與退出狀態
    const code = fs.readFileSync('electron/main.js', 'utf8');
    const ast = parse(code, { ecmaVersion: 'latest' });
    const mainWinSender = makeSender();
    for (const channel of ['ocr:server-model-status', 'ocr:server-model-download', 'ocr:server-model-cancel']) {
      const node = ast.body.find(item => item.expression?.arguments?.[0]?.value === channel);
      expect(node).toBeTruthy();
      let handler;
      const mgr = { getStatus: vi.fn(() => ({ ready: false })), ensureDownloaded: vi.fn(), cancelDownload: vi.fn(() => true) };
      const ctx = {
        ipcMain: { handle: (_, fn) => { handler = fn; } },
        paddleServerManager: mgr,
        _isAppQuitting: false,
        isMainWindowSender: e => e.sender === mainWinSender,
      };
      runInNewContext(code.slice(node.start, node.end), ctx);
      if (channel === 'ocr:server-model-cancel') {
        expect(handler({ sender: makeSender() })).toBe(false);
        expect(handler({ sender: mainWinSender })).toBe(true);
      } else {
        expect(() => handler({ sender: makeSender() })).toThrow(/視窗/);
        if (channel === 'ocr:server-model-download') {
          ctx._isAppQuitting = true;
          expect(() => handler({ sender: mainWinSender })).toThrow(/視窗/);
          ctx._isAppQuitting = false;
        }
        handler({ sender: mainWinSender });
      }
    }
  });
});

describe('混合高精度管線：裁切堆疊、Gemini／OpenAI Rec. 與設定共用金鑰', () => {
  it('composeDetectedBoxesPng 依由上到下排序裁切並堆疊為合法 PNG，recognizeCroppedBoxesViaCloud 支援單框與多框 JSON', async () => {
    const w = 120, h = 80;
    const rgb = Buffer.alloc(w * h * 3, 30);
    // 上方框區域 (y=8..24) 填紅色，下方框區域 (y=52..68) 填藍色
    for (let y = 8; y < 24; y++) {
      for (let x = 20; x < 70; x++) {
        const off = (y * w + x) * 3;
        rgb[off] = 250; rgb[off + 1] = 20; rgb[off + 2] = 20;
      }
    }
    for (let y = 52; y < 68; y++) {
      for (let x = 10; x < 100; x++) {
        const off = (y * w + x) * 3;
        rgb[off] = 20; rgb[off + 1] = 30; rgb[off + 2] = 250;
      }
    }
    // 刻意顛倒傳入順序以驗證由上而下排序
    const composed = composeDetectedBoxesPng({
      rgb,
      width: w,
      height: h,
      boxes: [
        { x: 10, y: 52, w: 90, h: 16 },
        { x: 20, y: 8, w: 50, h: 16 },
      ],
    });
    expect(composed.orderedBoxes[0].y).toBe(8);
    expect(composed.orderedBoxes[1].y).toBe(52);
    const decoded = PNG.sync.read(Buffer.from(composed.pngBase64, 'base64'));
    expect(decoded.width).toBe(composed.width);
    expect(decoded.height).toBe(composed.height);
    expect(decoded.width).toBeLessThanOrEqual(w);
    expect(decoded.height).toBeLessThan(h);

    const requestFn = vi.fn(async (url, init) => {
      if (url.includes('generativelanguage.googleapis.com')) {
        expect(url).not.toContain('gem-secret');
        expect(init.headers['x-goog-api-key']).toBe('gem-secret');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ lines: ['頂部字卡', '底部對白'] }) }] } }],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 25, cachedContentTokenCount: 40 },
          }),
        };
      }
      if (url.includes('api.openai.com')) {
        expect(init.headers.Authorization).toBe('Bearer oa-secret');
        const body = JSON.parse(init.body);
        expect(body.store).toBe(false);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            output_text: '單行辨識結果',
            usage: { input_tokens: 90, output_tokens: 12, input_tokens_details: { cached_tokens: 10 } },
          }),
        };
      }
      throw new Error('unexpected url');
    });

    const gemOut = await recognizeCroppedBoxesViaCloud({
      cloudProvider: 'gemini',
      model: 'gemini-3.8-flash',
      apiKey: 'gem-secret',
      pngBase64: composed.pngBase64,
      boxCount: 2,
      sourceLang: 'zh',
      requestFn,
    });
    expect(gemOut).toEqual({
      texts: ['頂部字卡', '底部對白'],
      usage: { inputTokens: 120, outputTokens: 25, cachedInputTokens: 40 },
    });

    const oaOut = await recognizeCroppedBoxesViaCloud({
      cloudProvider: 'openai',
      model: 'gpt-5.4',
      apiKey: 'oa-secret',
      pngBase64: composed.pngBase64,
      boxCount: 1,
      sourceLang: 'zh',
      requestFn,
    });
    expect(oaOut).toEqual({
      texts: ['單行辨識結果'],
      usage: { inputTokens: 90, outputTokens: 12, cachedInputTokens: 10 },
    });

    // 錯誤不可洩漏 API 金鑰
    requestFn.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'boom gem-secret' });
    await expect(recognizeCroppedBoxesViaCloud({
      cloudProvider: 'gemini',
      model: 'gemini-3.8-flash',
      apiKey: 'gem-secret',
      pngBase64: composed.pngBase64,
      boxCount: 1,
      requestFn,
    })).rejects.toThrow(/\[已隱藏金鑰\]/);
  });

  it('screen-text-settings 支援 hybrid-gemini／hybrid-openai 與 ppocr-v5-server，並與純雲端共用加密金鑰', () => {
    const configDir = makeTempDir('subtool-hybrid-settings-');
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: key => Buffer.from([...key].reverse().join('')),
      decryptString: bytes => [...bytes.toString()].reverse().join(''),
    };
    const store = createScreenTextSettings({ configDir, safeStorage, env: {} });

    expect(validateScreenTextOptions({ provider: 'local', model: 'ppocr-v5-server' })).toMatchObject({
      provider: 'local',
      model: 'ppocr-v5-server',
    });
    const saved = store.save({ provider: 'hybrid-gemini', apiKey: 'gem-shared-key', sourceLang: 'zh' });
    expect(saved).toMatchObject({
      provider: 'hybrid-gemini',
      model: 'gemini-3.8-flash',
      hasApiKey: { openai: false, gemini: true },
    });
    expect(store.apiKey('hybrid-gemini')).toBe('gem-shared-key');
    expect(store.apiKey('gemini')).toBe('gem-shared-key');

    store.save({ provider: 'hybrid-openai', apiKey: 'oa-shared-key' });
    expect(store.apiKey('hybrid-openai')).toBe('oa-shared-key');
    expect(store.apiKey('openai')).toBe('oa-shared-key');
  });
});

describe('screen-text-runtime 與 frame-text-runtime 整合 Server 模型與混合高精度模式', () => {
  it('screen-text-runtime：ppocr-v5-server 自動下載後以 modelVariant=server 辨識，hybrid-gemini 跑 Det.+Gemini Rec. 並遵守請求上限', async () => {
    const cacheDir = makeTempDir('subtool-hybrid-cache-');
    const videoPath = path.resolve('測試混合.mp4');
    const rgbFrame = makeSyntheticRgbFrame(64, 32);

    const makeMockSpawn = () => vi.fn((exe, args) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4000,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        kill: vi.fn(),
      });
      queueMicrotask(() => {
        if (exe === 'private-ffprobe') {
          child.stdout.write(JSON.stringify({ streams: [{ codec_type: 'video', index: 0, width: 64, height: 32 }] }));
          child.stdout.end();
          child.emit('close', 0);
        } else {
          // 寫出 4 格（1 秒 @ 4 FPS）
          for (let i = 0; i < 4; i++) child.stdout.write(rgbFrame);
          child.stdout.end();
          child.emit('close', 0);
        }
      });
      return child;
    });

    // 1. Local PP-OCRv5 Server：未就緒時先觸發 ensureDownloaded，並以 modelVariant='server' 呼叫 visionGpu
    let serverReady = false;
    const paddleServer = {
      isReady: vi.fn(() => serverReady),
      ensureDownloaded: vi.fn(async ({ onProgress } = {}) => {
        onProgress?.({ label: 'PP-OCRv5 Server', percent: 0.5 });
        serverReady = true;
        return { ready: true };
      }),
    };
    const visionGpu = {
      recognizeRgbaFrame: vi.fn(async opts => {
        if (opts.detectOnly) {
          return { lines: [], boxes: [{ x: 6, y: 18, w: 50, h: 10 }], backend: 'WebGPU GPU' };
        }
        return {
          lines: [{ text: '高精度本機字幕', confidence: 0.97, rect: { x: 6, y: 18, w: 50, h: 10 } }],
          boxes: [{ x: 6, y: 18, w: 50, h: 10 }],
          backend: 'WebGPU GPU',
        };
      }),
      getBackendLabel: () => 'WebGPU GPU',
      stop: vi.fn(async () => {}),
    };
    const requestFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: '混合高精度字幕' }] } }],
        usageMetadata: { promptTokenCount: 64, candidatesTokenCount: 10, cachedContentTokenCount: 0 },
      }),
    }));
    const onProgress = vi.fn();
    let sourceSeq = 0;
    const evidenceByPath = new Map();
    const readSourceEvidence = vi.fn(async p => {
      if (!evidenceByPath.has(p)) {
        sourceSeq++;
        evidenceByPath.set(p, { dev: 1n, ino: BigInt(sourceSeq), size: 999n, mtimeNs: 1n, ctimeNs: 1n });
      }
      return evidenceByPath.get(p);
    });
    const runtime = createScreenTextRuntime({
      executable: 'unused',
      settings: { apiKey: prov => (prov === 'gemini' ? 'gem-test-key' : '') },
      cacheDir,
      ffmpegPath: 'private-ffmpeg',
      ffprobePath: 'private-ffprobe',
      visionGpu,
      paddleServer,
      request: requestFn,
      onProgress,
      spawnChild: makeMockSpawn(),
      terminateChild: vi.fn(async () => {}),
      readSourceEvidence,
    });

    const serverOut = await runtime.recognize(makeSender(), {
      path: videoPath,
      start: 0,
      end: 1,
      samplesPerSecond: 4,
      requestId: 'server-job-1',
      provider: 'local',
      model: 'ppocr-v5-server',
      sourceLang: 'zh',
      frameWidth: 1920,
      smartAccuracy: true,
    });
    expect(paddleServer.ensureDownloaded).toHaveBeenCalledTimes(1);
    expect(visionGpu.recognizeRgbaFrame).toHaveBeenCalledWith(expect.objectContaining({ modelVariant: 'server' }));
    expect(serverOut.cues[0].text).toBe('高精度本機字幕');
    expect(serverOut.metrics.stage).toContain('Server');

    // 2. Hybrid Gemini：用 detectOnly=true 本機框字（此時 serverReady=true 會自動升級 Server Det.！）再送 Gemini Rec.
    visionGpu.recognizeRgbaFrame.mockClear();
    const hybridOut = await runtime.recognize(makeSender(), {
      path: videoPath,
      start: 0,
      end: 1,
      samplesPerSecond: 4,
      requestId: 'hybrid-job-1',
      provider: 'hybrid-gemini',
      model: 'gemini-3.8-flash',
      sourceLang: 'zh',
      frameWidth: 1920,
      smartAccuracy: true,
    });
    expect(visionGpu.recognizeRgbaFrame).toHaveBeenCalledWith(expect.objectContaining({
      detectOnly: true,
      modelVariant: 'server',
    }));
    expect(requestFn).toHaveBeenCalledTimes(1);
    expect(hybridOut.cues[0].text).toBe('混合高精度字幕');
    expect(hybridOut.metrics).toMatchObject({
      newRequests: 1,
      inputTokens: 64,
      outputTokens: 10,
    });

    // 3. 測試單格預覽：hybrid-gemini 在 Det. 找不到框時自動退回整區雲端辨識
    visionGpu.recognizeRgbaFrame.mockResolvedValueOnce({ lines: [], boxes: [], backend: 'WebGPU GPU' });
    requestFn.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: '藝術字備援辨識' }] } }],
      }),
    });
    const testRes = await runtime.testPreviewFrame(makeSender(), {
      path: videoPath,
      time: 0.25,
      requestId: 'hybrid-test-1',
      provider: 'hybrid-gemini',
      model: 'gemini-3.8-flash',
      sourceLang: 'zh',
      frameWidth: 1920,
    });
    expect(testRes.text).toBe('藝術字備援辨識');
    expect(testRes.backend).toContain('整區備援');

    // 4. 同影片再次執行混合模式時直接命中 SHA-256 視窗快取（0 新增雲端請求）
    const cachedHybrid = await runtime.recognize(makeSender(), {
      path: videoPath,
      start: 0,
      end: 1,
      samplesPerSecond: 4,
      requestId: 'hybrid-cached-1',
      provider: 'hybrid-gemini',
      model: 'gemini-3.8-flash',
      sourceLang: 'zh',
      frameWidth: 1920,
      smartAccuracy: true,
    });
    expect(cachedHybrid.cues[0].text).toBe('混合高精度字幕');
    expect(cachedHybrid.metrics.newRequests).toBe(0);
    expect(cachedHybrid.metrics.cachedWindows).toBe(1);

    // 5. 新影片（2 個視窗）設定 maxNewRequests: 1，第 1 視窗成功、第 2 視窗達上限安全中止並保留前段字幕
    const budgetVideo = path.resolve('預算測試.mp4');
    const budgetRes = await runtime.recognize(makeSender(), {
      path: budgetVideo,
      start: 0,
      end: 10,
      samplesPerSecond: 4,
      requestId: 'hybrid-budget-1',
      provider: 'hybrid-gemini',
      model: 'gemini-3.8-flash',
      sourceLang: 'zh',
      frameWidth: 1920,
      smartAccuracy: true,
      maxNewRequests: 1,
    });
    expect(budgetRes.cancelled).toBe(true);
    expect(budgetRes.error).toContain('請求上限');
    expect(budgetRes.cues[0].text).toBe('混合高精度字幕');
    expect(budgetRes.metrics.newRequests).toBe(1);
  });

  it('frame-text-runtime：支援單張 PP-OCRv5 Server、混合 Gemini 框字與混合 OpenAI 無框整張備援', async () => {
    const pngBase64 = makeTinyPngBase64();
    let ready = false;
    const paddleServer = {
      isReady: vi.fn(() => ready),
      ensureDownloaded: vi.fn(async () => { ready = true; return { ready: true }; }),
    };
    const visionGpu = {
      recognizeRgbaFrame: vi.fn(async opts => {
        if (opts.detectOnly) {
          return { lines: [], boxes: opts.sourceLang === 'en' ? [] : [{ x: 4, y: 6, w: 40, h: 14 }] };
        }
        return { lines: [{ text: `server:${opts.modelVariant}` }] };
      }),
    };
    const requestFn = vi.fn(async url => {
      if (url.includes('generativelanguage.googleapis.com')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '單張混合 Gemini' }] } }] }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ output_text: '單張混合 OpenAI 備援' }),
      };
    });
    const runtime = createFrameTextRuntime({
      visionGpu,
      paddleServer,
      settings: { apiKey: prov => (prov === 'gemini' ? 'g-key' : 'o-key') },
      request: requestFn,
    });

    try {
      expect(await runtime.recognize(makeSender(), {
        requestId: 'f-server',
        pngBase64,
        provider: 'local',
        model: 'ppocr-v5-server',
      })).toEqual({ text: 'server:server' });
      expect(paddleServer.ensureDownloaded).toHaveBeenCalledTimes(1);

      expect(await runtime.recognize(makeSender(), {
        requestId: 'f-hybrid-gem',
        pngBase64,
        provider: 'hybrid-gemini',
        model: 'gemini-3.8-flash',
        languages: ['chi_tra'],
      })).toEqual({ text: '單張混合 Gemini' });
      expect(visionGpu.recognizeRgbaFrame).toHaveBeenLastCalledWith(expect.objectContaining({
        detectOnly: true,
        modelVariant: 'server',
      }));

      // Det. 回空框時，仍自動送原裁切圖至 OpenAI，不回傳假空白
      expect(await runtime.recognize(makeSender(), {
        requestId: 'f-hybrid-oa',
        pngBase64,
        provider: 'hybrid-openai',
        model: 'gpt-5.4',
        languages: ['eng'],
      })).toEqual({ text: '單張混合 OpenAI 備援' });
    } finally {
      await runtime.close();
    }
  });
});
