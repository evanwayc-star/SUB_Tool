'use strict';

/**
 * SUB Tool — Local WebGPU Vision Engine (electron/local-vision-gpu.js)
 * --------------------------------------------------------------------
 * 透過隱藏的獨立 Electron BrowserWindow（file:// 安全環境）啟動 Chromium WebGPU
 * （Windows D3D12 / NVIDIA Tensor & Shader f16 / macOS Metal），以硬體 GPU 執行
 * PP-OCRv5 DBNet 偵測與 SVTR 多語系辨識，並結合 OpenCV 描邊／對比增強二次救援。
 *
 * 若執行環境不支援 WebGPU 或處於無視窗測試環境，自動平滑退回本機 WASM SIMD 推論。
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createPaddleReader } = require('./frame-text-paddle');
const { enhanceSubtitleRgbaRect } = require('./vision-opencv-ops');

function resolveUnpackedPath(filePath) {
  return String(filePath).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

function resolvePaddleDir(resourcesDir) {
  const dir = typeof resourcesDir === 'function' ? resourcesDir() : resourcesDir;
  if (dir) return path.join(dir, 'paddle');
  return path.join(__dirname, 'frame-ocr', 'paddle');
}

function primaryModeForLang(sourceLang) {
  if (sourceLang === 'ko') return 'korean';
  if (sourceLang === 'en') return 'english';
  return 'cjk';
}

function createLocalVisionGpuEngine({
  BrowserWindow,
  ipcMain,
  resourcesDir,
  idleMs = 60000,
} = {}) {
  let gpuWin = null;
  let gpuReadyPromise = null;
  let idleTimer = null;
  let cpuFallback = null;
  let reqSeq = 0;
  let lastDeviceLabel = 'WebGPU';
  const pending = new Map();

  function touchIdle() {
    clearTimeout(idleTimer);
    if (idleMs > 0) {
      idleTimer = setTimeout(() => { void stop(); }, idleMs);
      idleTimer.unref?.();
    }
  }

  function rejectAllPending(err) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  const onIpcResponse = (_event, payload) => {
    if (!payload || !pending.has(payload.id)) return;
    const entry = pending.get(payload.id);
    pending.delete(payload.id);
    clearTimeout(entry.timer);
    if (payload.error) entry.reject(new Error(payload.error));
    else entry.resolve(payload.result);
  };

  if (ipcMain && typeof ipcMain.on === 'function') {
    ipcMain.on('subtool-gpu-ocr:response', onIpcResponse);
  }

  async function ensureGpuWindow() {
    if (!BrowserWindow || !ipcMain) return null;
    if (gpuWin && !gpuWin.isDestroyed() && gpuReadyPromise) return gpuReadyPromise;

    const hostHtml = resolveUnpackedPath(path.join(__dirname, 'gpu-vision-host.html'));
    const paddleDir = resolvePaddleDir(resourcesDir);
    const paddleJsPath = resolveUnpackedPath(path.join(__dirname, 'frame-text-paddle.js'));
    const opencvJsPath = resolveUnpackedPath(path.join(__dirname, 'vision-opencv-ops.js'));
    let ortWebgpuPath;
    try {
      ortWebgpuPath = resolveUnpackedPath(require.resolve('onnxruntime-web/webgpu'));
    } catch {
      return null;
    }
    const wasmDirUrl = pathToFileURL(path.dirname(ortWebgpuPath) + path.sep).href;

    const win = new BrowserWindow({
      show: false,
      width: 64,
      height: 64,
      skipTaskbar: true,
      title: 'GPU文字辨識引擎',
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        backgroundThrottling: false,
      },
    });
    gpuWin = win;
    win.once('closed', () => {
      if (gpuWin === win) {
        gpuWin = null;
        gpuReadyPromise = null;
        rejectAllPending(new Error('GPU 文字辨識視窗已關閉'));
      }
    });

    gpuReadyPromise = (async () => {
      await win.loadFile(hostHtml);
      const bootInfo = await win.webContents.executeJavaScript(`(async () => {
        const fs = require('node:fs/promises');
        const path = require('node:path');
        const { ipcRenderer } = require('electron');
        const ort = require(${JSON.stringify(ortWebgpuPath)});
        const {
          DET_SIDE, REC_HEIGHT, MAX_REC_WIDTH, MAX_LINES, REC_MODELS,
          tensorInput, singleLineStrip, decodeCtc, detectorBoxes, readingOrder
        } = require(${JSON.stringify(paddleJsPath)});
        const { enhanceSubtitleRgbaRect } = require(${JSON.stringify(opencvJsPath)});

        ort.env.wasm.wasmPaths = ${JSON.stringify(wasmDirUrl)};
        ort.env.wasm.numThreads = 1;
        ort.env.logLevel = 'error';

        const paddleDir = ${JSON.stringify(paddleDir)};
        let hasWebGpu = false;
        let gpuDesc = 'CPU WASM';
        try {
          const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
          if (adapter) {
            hasWebGpu = true;
            const info = adapter.info || (await adapter.requestAdapterInfo?.()) || {};
            const vendor = String(info.vendor || '').toUpperCase();
            gpuDesc = vendor ? ('WebGPU · ' + vendor) : 'WebGPU GPU';
          }
        } catch (_) {}

        const sessions = new Map();
        const dictionaries = new Map();
        let activeProvider = hasWebGpu ? 'webgpu' : 'wasm';

        async function getSession(modelName) {
          if (!sessions.has(modelName)) {
            const p = (async () => {
              const bytes = await fs.readFile(path.join(paddleDir, modelName + '.onnx'));
              if (activeProvider === 'webgpu') {
                try {
                  return await ort.InferenceSession.create(bytes, {
                    executionProviders: ['webgpu', 'wasm'],
                    graphOptimizationLevel: 'all',
                  });
                } catch (_) {
                  activeProvider = 'wasm';
                  gpuDesc = 'CPU SIMD';
                }
              }
              return ort.InferenceSession.create(bytes, {
                executionProviders: ['wasm'],
                graphOptimizationLevel: 'all',
              });
            })();
            sessions.set(modelName, p);
          }
          return sessions.get(modelName);
        }

        async function getDictionary(config) {
          if (!dictionaries.has(config.model)) {
            dictionaries.set(config.model, fs.readFile(path.join(paddleDir, config.dictionary), 'utf8')
              .then(raw => ['', ...JSON.parse(raw), ' ']));
          }
          return dictionaries.get(config.model);
        }

        async function runTensor(modelName, data, w, h, consume) {
          const engine = await getSession(modelName);
          const input = new ort.Tensor('float32', data, [1, 3, h, w]);
          let outputs;
          try {
            outputs = await engine.run({ [engine.inputNames[0]]: input });
            return consume(outputs[engine.outputNames[0]]);
          } finally {
            input.dispose();
            for (const t of Object.values(outputs || {})) t.dispose();
          }
        }

        async function recognizeCrop(image, rect, mode) {
          const config = REC_MODELS.get(mode);
          const labels = await getDictionary(config);
          const actual = Math.max(1, Math.min(MAX_REC_WIDTH, Math.ceil(REC_HEIGHT * rect.w / Math.max(1, rect.h))));
          const w = Math.max(320, Math.ceil(actual / 32) * 32);
          const data = tensorInput(image, rect, actual, REC_HEIGHT, w, false);
          const line = await runTensor(config.model, data, w, REC_HEIGHT, out => decodeCtc(out, labels));
          return { ...line, rect };
        }

        async function recognizeLineWithOpenCvRescue(image, rect, primaryMode, sourceLang, smartRescue) {
          let best = await recognizeCrop(image, rect, primaryMode);
          // 自動語言模式下，若 CJK 信心偏低則嘗試韓文專用模型比對
          if (sourceLang === 'auto' && (!best.text || best.confidence < 0.86)) {
            const ko = await recognizeCrop(image, rect, 'korean');
            if (ko.text && /\\p{Script=Hangul}/u.test(ko.text) && ko.confidence > best.confidence + 0.04) {
              best = ko;
            }
          }
          // OpenCV 二次救援：針對背景複雜、描邊白字或半透明低對比字卡進行筆畫分離與局部對比銳化
          if (smartRescue && (!best.text || best.confidence < 0.88)) {
            for (const cvMode of ['clahe', 'stroke']) {
              const enhanced = enhanceSubtitleRgbaRect(image, rect, cvMode);
              const subRect = { x: 0, y: 0, w: enhanced.width, h: enhanced.height };
              const cand = await recognizeCrop(enhanced, subRect, primaryMode);
              if (cand.text && cand.confidence > best.confidence + 0.03) {
                best = { text: cand.text, confidence: cand.confidence, rect };
              }
            }
          }
          return best;
        }

        async function processFrame({ rgba, width, height, sourceLang = 'auto', smartRescue = true }) {
          const image = { data: rgba, width, height };
          const full = { x: 0, y: 0, w: width, h: height };
          const primaryMode = sourceLang === 'ko' ? 'korean' : sourceLang === 'en' ? 'english' : 'cjk';

          if (singleLineStrip(image)) {
            const direct = await recognizeLineWithOpenCvRescue(image, full, primaryMode, sourceLang, smartRescue);
            if (direct.text && direct.confidence >= 0.88) {
              return { lines: [direct], backend: gpuDesc };
            }
          }

          const scale = Math.min(2, DET_SIDE / Math.max(width, height));
          const dw = Math.max(32, Math.round((width * scale) / 32) * 32);
          const dh = Math.max(32, Math.round((height * scale) / 32) * 32);
          const detData = tensorInput(image, full, dw, dh, dw, true);
          const rawBoxes = await runTensor('detector', detData, dw, dh, out => readingOrder(detectorBoxes(out, image)));
          const boxes = rawBoxes.filter(r => r.w >= 8 && r.h >= 10).slice(0, 36);
          if (!boxes.length) return { lines: [], backend: gpuDesc };

          const lines = [];
          for (const rect of boxes) {
            const line = await recognizeLineWithOpenCvRescue(image, rect, primaryMode, sourceLang, smartRescue);
            if (line.text && line.confidence >= 0.58) {
              lines.push(line);
            }
          }
          return { lines, backend: gpuDesc };
        }

        // 預熱 detector 以驗證 WebGPU pipeline
        await getSession('detector');

        ipcRenderer.on('subtool-gpu-ocr:request', async (_e, msg) => {
          try {
            const result = await processFrame(msg);
            ipcRenderer.send('subtool-gpu-ocr:response', { id: msg.id, result });
          } catch (err) {
            ipcRenderer.send('subtool-gpu-ocr:response', { id: msg.id, error: String(err?.message || err) });
          }
        });

        return { backend: gpuDesc, provider: activeProvider };
      })()`);

      lastDeviceLabel = bootInfo?.backend || 'WebGPU';
      return win;
    })().catch(err => {
      try { if (!win.isDestroyed()) win.destroy(); } catch (_) {}
      if (gpuWin === win) {
        gpuWin = null;
        gpuReadyPromise = null;
      }
      throw err;
    });

    return gpuReadyPromise;
  }

  async function recognizeRgbaCpuFallback({ rgba, width, height, sourceLang = 'auto', smartRescue = true }) {
    cpuFallback ||= createPaddleReader(resolvePaddleDir(resourcesDir));
    const primaryMode = primaryModeForLang(sourceLang);
    let rows = await cpuFallback.readRgba(rgba, width, height, primaryMode);
    if (sourceLang === 'auto' && (!rows.length || rows.some(r => r.confidence < 0.85))) {
      const koRows = await cpuFallback.readRgba(rgba, width, height, 'korean');
      const koAvg = koRows.length ? koRows.reduce((s, r) => s + r.confidence, 0) / koRows.length : 0;
      const baseAvg = rows.length ? rows.reduce((s, r) => s + r.confidence, 0) / rows.length : 0;
      if (koRows.some(r => /\p{Script=Hangul}/u.test(r.text)) && koAvg > baseAvg + 0.04) {
        rows = koRows;
      }
    }
    if (smartRescue && !rows.length) {
      const enhanced = enhanceSubtitleRgbaRect({ data: rgba, width, height }, { x: 0, y: 0, w: width, h: height }, 'clahe');
      rows = await cpuFallback.readRgba(enhanced.data, enhanced.width, enhanced.height, primaryMode);
    }
    return {
      lines: rows.filter(r => r.text && r.confidence >= 0.58),
      backend: 'CPU WASM',
    };
  }

  async function recognizeRgbaFrame({ rgba, width, height, sourceLang = 'auto', smartRescue = true, timeoutMs = 30000 }) {
    touchIdle();
    let win = null;
    try {
      win = await ensureGpuWindow();
    } catch {
      win = null;
    }

    if (!win || win.isDestroyed()) {
      return recognizeRgbaCpuFallback({ rgba, width, height, sourceLang, smartRescue });
    }

    const id = ++reqSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('本機 GPU 文字辨識逾時'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      win.webContents.send('subtool-gpu-ocr:request', {
        id,
        rgba,
        width,
        height,
        sourceLang,
        smartRescue,
      });
    });
  }

  async function stop() {
    clearTimeout(idleTimer);
    idleTimer = null;
    rejectAllPending(new Error('已停止本機 GPU 文字辨識'));
    const win = gpuWin;
    gpuWin = null;
    gpuReadyPromise = null;
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch (_) {}
    }
  }

  return {
    recognizeRgbaFrame,
    stop,
    getBackendLabel: () => lastDeviceLabel,
  };
}

module.exports = { createLocalVisionGpuEngine };
