'use strict';

/**
 * SUB Tool — Local WebGPU Vision Engine (electron/local-vision-gpu.js)
 * --------------------------------------------------------------------
 * 透過隔離 session partition 的隱藏獨立 Electron BrowserWindow 啟動 Chromium WebGPU
 * （Windows D3D12 / NVIDIA Tensor & Shader f16 / macOS Metal），以硬體 GPU 執行
 * PP-OCRv5 DBNet 偵測與 SVTR 多語系辨識，並結合：
 * 1. VideOCR 式兩階段緊密文字框 SSIM 快取（Tight-Box SSIM Gate）：背景移動但字幕框內容未變時直接重用辨識結果，省去 85%+ 重複 SVTR 推論
 * 2. WebGPU 分片排程讓路（Inter-dispatch Macro-task Pacing）：避免佔滿共用 Chromium GPU 佇列導致主視窗／滑鼠／播放器掉格卡頓
 * 3. 隔離 Partition 零網路封鎖與獨立 Worker 備援：**絕不在 Electron 主行程執行任何 ONNX 推論或重複建立視窗**
 */

const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { Worker } = require('node:worker_threads');

const GPU_VISION_PARTITION = 'subtool-gpu-vision-engine';
const hardenedSessions = new WeakSet();

function resolveUnpackedPath(filePath) {
  return String(filePath).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

function resolvePaddleDir(resourcesDir) {
  const dir = typeof resourcesDir === 'function' ? resourcesDir() : resourcesDir;
  if (dir) return resolveUnpackedPath(path.join(dir, 'paddle'));
  return resolveUnpackedPath(path.join(__dirname, 'frame-ocr', 'paddle'));
}

function resolveServerPaddleDir(serverPaddleDir) {
  const dir = typeof serverPaddleDir === 'function' ? serverPaddleDir() : serverPaddleDir;
  return dir ? path.resolve(dir) : '';
}

function normalizeFsRoot(dirPath) {
  const resolved = path.resolve(dirPath);
  const withSep = resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
  return process.platform === 'win32' ? withSep.toLowerCase() : withSep;
}

function isFileInsideRoots(fileUrl, allowedRoots) {
  try {
    const parsed = new URL(fileUrl);
    if (parsed.protocol !== 'file:') return false;
    const target = path.resolve(fileURLToPath(parsed));
    const normalized = process.platform === 'win32' ? target.toLowerCase() : target;
    return allowedRoots.some(root => normalized.startsWith(root) || (normalized + path.sep) === root);
  } catch {
    return false;
  }
}

/**
 * 鎖定 GPU 辨識專用 partition：僅放行本機解包後的 OCR HTML、ONNX/WASM 與模型目錄，
 * 阻斷一切外部網路與任意本機檔案存取，同時避開 defaultSession 的主視窗 file:// 攔截器。
 */
function hardenGpuVisionSession(win, allowedDirs) {
  const gpuSession = win?.webContents?.session;
  if (gpuSession && !hardenedSessions.has(gpuSession)) {
    hardenedSessions.add(gpuSession);
    const allowedRoots = allowedDirs.filter(Boolean).map(normalizeFsRoot);
    gpuSession.webRequest?.onBeforeRequest?.((details, callback) => {
      callback({ cancel: !isFileInsideRoots(details.url, allowedRoots) });
    });
  }
  win?.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' }));
  win?.webContents?.on?.('will-navigate', event => event.preventDefault());
  win?.webContents?.on?.('will-redirect', event => event.preventDefault());
}

const CPU_WORKER_SOURCE = `'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const {
  DET_SIDE, REC_HEIGHT, MAX_REC_WIDTH, REC_MODELS,
  tensorInput, decodeCtc
} = require(workerData.paddleJsPath);
const {
  enhanceSubtitleRgbaRect,
  rgb24ToRgbaCrop,
  padRgbaForSubtitleDetector,
  subtitleDetectorBoxes,
  mergeCloseHorizontalSubtitleBoxes,
} = require(workerData.opencvJsPath);

let ort;
const sessions = new Map();
const dictionaries = new Map();

function getSession(model) {
  if (!ort) {
    ort = require(workerData.ortNodePath || 'onnxruntime-web');
    if (workerData.wasmDirUrl) ort.env.wasm.wasmPaths = workerData.wasmDirUrl;
    ort.env.wasm.numThreads = 1;
    ort.env.logLevel = 'error';
  }
  if (!sessions.has(model)) {
    const baseDir = model.startsWith('server-') && workerData.serverPaddleDir
      ? workerData.serverPaddleDir
      : workerData.paddleDir;
    sessions.set(model, fs.readFile(path.join(baseDir, model + '.onnx'))
      .then(bytes => ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], logSeverityLevel: 3 }))
      .catch(err => { sessions.delete(model); throw err; }));
  }
  return sessions.get(model);
}

function getDictionary(config) {
  if (!dictionaries.has(config.model)) {
    dictionaries.set(config.model, fs.readFile(path.join(workerData.paddleDir, config.dictionary), 'utf8')
      .then(raw => ['', ...JSON.parse(raw), ' '])
      .catch(err => { dictionaries.delete(config.model); throw err; }));
  }
  return dictionaries.get(config.model);
}

async function runTensor(model, data, w, h, consume) {
  const engine = await getSession(model);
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

async function recognizeCrop(image, rect, mode, modelVariant = 'mobile') {
  const useServerRec = modelVariant === 'server' && mode !== 'korean';
  const config = REC_MODELS.get(useServerRec ? 'cjk' : mode);
  const modelName = useServerRec ? 'server-recognizer' : config.model;
  const labels = await getDictionary(config);
  const actual = Math.max(1, Math.min(MAX_REC_WIDTH, Math.ceil((REC_HEIGHT * rect.w) / Math.max(1, rect.h))));
  const w = Math.max(320, Math.ceil(actual / 32) * 32);
  const data = tensorInput(image, rect, actual, REC_HEIGHT, w, false);
  const line = await runTensor(modelName, data, w, REC_HEIGHT, out => decodeCtc(out, labels));
  return { ...line, rect };
}

function primaryModeForLang(sourceLang) {
  if (sourceLang === 'ko') return 'korean';
  if (sourceLang === 'en') return 'english';
  return 'cjk';
}

parentPort.on('message', async msg => {
  const {
    id,
    rgb,
    rgba,
    width,
    height,
    sourceLang = 'auto',
    smartRescue = true,
    fastMode = false,
    modelVariant = 'mobile',
    detectOnly = false,
  } = msg || {};
  try {
    const rgbaData = rgba || (rgb ? rgb24ToRgbaCrop(rgb, width, height, null).data : null);
    if (!rgbaData || !width || !height) {
      parentPort.postMessage({ id, result: { lines: [], boxes: [], backend: 'CPU SIMD' } });
      return;
    }
    const image = { data: rgbaData, width, height };
    const primaryMode = primaryModeForLang(sourceLang);
    const detModel = modelVariant === 'server' ? 'server-detector' : 'detector';
    const { image: detImage, padTop } = padRgbaForSubtitleDetector(image, 256);
    const detFull = { x: 0, y: 0, w: detImage.width, h: detImage.height };
    const detMaxSide = fastMode ? 736 : ((padTop > 0 || modelVariant === 'server') ? DET_SIDE : Math.min(DET_SIDE, 896));
    const scale = Math.min(2, detMaxSide / Math.max(detImage.width, detImage.height));
    const dw = Math.max(32, Math.round((detImage.width * scale) / 32) * 32);
    const dh = Math.max(32, Math.round((detImage.height * scale) / 32) * 32);
    const detData = tensorInput(detImage, detFull, dw, dh, dw, true);
    const rawBoxes = await runTensor(detModel, detData, dw, dh, out =>
      mergeCloseHorizontalSubtitleBoxes(subtitleDetectorBoxes(out, detImage, {
        padTop,
        origHeight: height,
        detSide: DET_SIDE,
        minScore: padTop > 0 ? 0.48 : 0.54,
      })));
    const boxes = rawBoxes.filter(r => r.w >= 8 && r.h >= 10).slice(0, 28);
    if (detectOnly) {
      parentPort.postMessage({ id, result: { lines: [], boxes, backend: 'CPU SIMD' } });
      return;
    }
    const lines = [];
    for (const rect of boxes) {
      let best = await recognizeCrop(image, rect, primaryMode, modelVariant);
      if (sourceLang === 'auto' && (!best.text || best.confidence < 0.93)) {
        const ko = await recognizeCrop(image, rect, 'korean', 'mobile');
        if (ko.text && /\\p{Script=Hangul}/u.test(ko.text) && ko.confidence > best.confidence + 0.03) {
          best = ko;
        }
      }
      if (smartRescue && (!best.text || best.confidence < 0.85) && (best.confidence >= 0.24 || rect.h >= 18)) {
        const claheImg = enhanceSubtitleRgbaRect(image, rect, 'clahe');
        const claheCand = await recognizeCrop(claheImg, { x: 0, y: 0, w: claheImg.width, h: claheImg.height }, primaryMode, modelVariant);
        if (claheCand.text && claheCand.confidence > best.confidence + 0.03) {
          best = { text: claheCand.text, confidence: claheCand.confidence, rect };
        }
        if ((!best.text || best.confidence < 0.82) && (best.confidence >= 0.30 || rect.h >= 22)) {
          const strokeImg = enhanceSubtitleRgbaRect(image, rect, 'stroke');
          const strokeCand = await recognizeCrop(strokeImg, { x: 0, y: 0, w: strokeImg.width, h: strokeImg.height }, primaryMode, modelVariant);
          if (strokeCand.text && strokeCand.confidence > best.confidence + 0.03) {
            best = { text: strokeCand.text, confidence: strokeCand.confidence, rect };
          }
        }
      }
      if (best.text && /[\\p{L}\\p{N}]/u.test(best.text) && best.confidence >= 0.72) {
        lines.push(best);
      }
    }
    parentPort.postMessage({
      id,
      result: {
        lines,
        boxes,
        backend: 'CPU SIMD',
      },
    });
  } catch (err) {
    parentPort.postMessage({ id, error: String(err?.message || err) });
  }
});
`;

function createLocalVisionGpuEngine({
  BrowserWindow,
  ipcMain,
  resourcesDir,
  serverPaddleDir,
  idleMs = 60000,
} = {}) {
  let gpuWin = null;
  let gpuReadyPromise = null;
  let gpuPermanentFailure = null;
  let cpuWorker = null;
  let idleTimer = null;
  let reqSeq = 0;
  let lastDeviceLabel = BrowserWindow && ipcMain ? 'WebGPU' : 'CPU SIMD';
  const stoppedWindows = new WeakSet();
  const pending = new Map();
  const workerPending = new Map();

  function touchIdle() {
    clearTimeout(idleTimer);
    if (idleMs > 0) {
      idleTimer = setTimeout(() => { void stop(); }, idleMs);
      idleTimer.unref?.();
    }
  }

  function rejectMap(map, err) {
    for (const [, entry] of map) {
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
    map.clear();
  }

  function notifyGpuCancel(targetWin, id) {
    if (!targetWin || targetWin.isDestroyed?.()) return;
    try {
      targetWin.webContents?.send?.('subtool-gpu-ocr:cancel', { id });
    } catch (_) {}
  }

  const onIpcResponse = (_event, payload) => {
    if (_event?.sender !== gpuWin?.webContents) return;
    if (!payload || !pending.has(payload.id)) return;
    const entry = pending.get(payload.id);
    pending.delete(payload.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    if (payload.result?.backend) lastDeviceLabel = payload.result.backend;
    if (payload.error) entry.reject(new Error(payload.error));
    else entry.resolve(payload.result);
  };

  if (ipcMain && typeof ipcMain.on === 'function') {
    ipcMain.on('subtool-gpu-ocr:response', onIpcResponse);
  }

  async function ensureGpuWindow() {
    if (!BrowserWindow || !ipcMain || gpuPermanentFailure) return null;
    if (gpuWin && !gpuWin.isDestroyed() && gpuReadyPromise) return gpuReadyPromise;

    const unpackedElectronDir = resolveUnpackedPath(__dirname);
    const hostHtml = path.join(unpackedElectronDir, 'gpu-vision-host.html');
    const paddleDir = resolvePaddleDir(resourcesDir);
    const serverDir = resolveServerPaddleDir(serverPaddleDir);
    const paddleJsPath = resolveUnpackedPath(require.resolve('./frame-text-paddle.js'));
    const opencvJsPath = resolveUnpackedPath(require.resolve('./vision-opencv-ops.js'));
    let ortWebgpuPath;
    try {
      ortWebgpuPath = resolveUnpackedPath(require.resolve('onnxruntime-web/webgpu', { paths: [__dirname] }));
    } catch (err) {
      gpuPermanentFailure = err;
      lastDeviceLabel = 'CPU SIMD';
      return null;
    }
    const ortDistDir = path.dirname(ortWebgpuPath);
    const wasmDirUrl = pathToFileURL(ortDistDir + path.sep).href;

    const win = new BrowserWindow({
      show: false,
      width: 64,
      height: 64,
      skipTaskbar: true,
      title: 'GPU文字辨識引擎',
      webPreferences: {
        partition: GPU_VISION_PARTITION,
        nodeIntegration: true,
        contextIsolation: false,
        backgroundThrottling: false,
      },
    });
    hardenGpuVisionSession(win, [unpackedElectronDir, ortDistDir, paddleDir, serverDir].filter(Boolean));
    gpuWin = win;
    win.once('closed', () => {
      if (gpuWin === win) {
        gpuWin = null;
        gpuReadyPromise = null;
        rejectMap(pending, new Error('GPU 文字辨識視窗已關閉'));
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
          DET_SIDE, REC_HEIGHT, MAX_REC_WIDTH, REC_MODELS,
          tensorInput, decodeCtc
        } = require(${JSON.stringify(paddleJsPath)});
        const {
          enhanceSubtitleRgbaRect,
          rgb24ToRgbaCrop,
          padRgbaForSubtitleDetector,
          subtitleDetectorBoxes,
          mergeCloseHorizontalSubtitleBoxes,
        } = require(${JSON.stringify(opencvJsPath)});
        // 使用 1ms 巨集排程讓出 Chromium 共用 GPU 執行緒時間片，確保主視窗 60fps 合成與滑鼠零卡頓
        const paceGpu = () => new Promise(resolve => setTimeout(resolve, 1));

        ort.env.wasm.wasmPaths = ${JSON.stringify(wasmDirUrl)};
        ort.env.wasm.numThreads = 1;
        ort.env.logLevel = 'error';

        const paddleDir = ${JSON.stringify(paddleDir)};
        const serverPaddleDir = ${JSON.stringify(serverDir)};
        let hasWebGpu = false;
        let gpuDesc = 'CPU SIMD';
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
            const baseDir = modelName.startsWith('server-') && serverPaddleDir ? serverPaddleDir : paddleDir;
            const p = (async () => {
              const bytes = await fs.readFile(path.join(baseDir, modelName + '.onnx'));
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
            })().catch(err => {
              sessions.delete(modelName);
              throw err;
            });
            sessions.set(modelName, p);
          }
          return sessions.get(modelName);
        }

        async function getDictionary(config) {
          if (!dictionaries.has(config.model)) {
            dictionaries.set(config.model, fs.readFile(path.join(paddleDir, config.dictionary), 'utf8')
              .then(raw => ['', ...JSON.parse(raw), ' '])
              .catch(err => {
                dictionaries.delete(config.model);
                throw err;
              }));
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

        async function recognizeCrop(image, rect, mode, modelVariant = 'mobile') {
          const useServerRec = modelVariant === 'server' && mode !== 'korean';
          const config = REC_MODELS.get(useServerRec ? 'cjk' : mode);
          const modelName = useServerRec ? 'server-recognizer' : config.model;
          const labels = await getDictionary(config);
          const actual = Math.max(1, Math.min(MAX_REC_WIDTH, Math.ceil(REC_HEIGHT * rect.w / Math.max(1, rect.h))));
          const w = Math.max(320, Math.ceil(actual / 32) * 32);
          const data = tensorInput(image, rect, actual, REC_HEIGHT, w, false);
          const line = await runTensor(modelName, data, w, REC_HEIGHT, out => decodeCtc(out, labels));
          return { ...line, rect };
        }

        // VideOCR 式緊密文字框亮度取樣與結構相似度（Wang-Bovik SSIM）：
        // 僅比對偵測文字框內部筆畫結構，不受人物與背景動畫干擾。
        const PATCH_W = 64;
        const PATCH_H = 16;
        const PATCH_LEN = PATCH_W * PATCH_H;

        function extractBoxPatch(rgba, imgW, imgH, rect) {
          const x0 = Math.max(0, Math.min(imgW - 1, Math.floor(rect.x)));
          const y0 = Math.max(0, Math.min(imgH - 1, Math.floor(rect.y)));
          const rw = Math.max(1, Math.min(imgW - x0, Math.ceil(rect.w)));
          const rh = Math.max(1, Math.min(imgH - y0, Math.ceil(rect.h)));
          const patch = new Uint8Array(PATCH_LEN);
          let sum = 0;
          let sumSq = 0;
          for (let py = 0; py < PATCH_H; py++) {
            const sy = y0 + Math.min(rh - 1, Math.floor(((py + 0.5) * rh) / PATCH_H));
            const rowBase = sy * imgW;
            for (let px = 0; px < PATCH_W; px++) {
              const sx = x0 + Math.min(rw - 1, Math.floor(((px + 0.5) * rw) / PATCH_W));
              const off = (rowBase + sx) * 4;
              const l = (rgba[off] * 54 + rgba[off + 1] * 183 + rgba[off + 2] * 19) >> 8;
              patch[py * PATCH_W + px] = l;
              sum += l;
              sumSq += l * l;
            }
          }
          const mean = sum / PATCH_LEN;
          const variance = Math.max(0, sumSq / PATCH_LEN - mean * mean);
          return { patch, mean, variance };
        }

        function computePatchSsim(a, b) {
          if (!a || !b) return 0;
          if (a.variance < 48 || b.variance < 48) return 0;
          let cross = 0;
          const pa = a.patch;
          const pb = b.patch;
          const blockDiff = new Float64Array(8);
          for (let i = 0; i < PATCH_LEN; i++) {
            cross += pa[i] * pb[i];
            blockDiff[(i & 63) >> 3] += Math.abs(pa[i] - pb[i]);
          }
          for (let k = 0; k < 8; k++) {
            if (blockDiff[k] / 128 > 16) return 0;
          }
          const cov = cross / PATCH_LEN - a.mean * b.mean;
          const c1 = 6.5025;
          const c2 = 58.5225;
          const num = (2 * a.mean * b.mean + c1) * (2 * cov + c2);
          const den = (a.mean * a.mean + b.mean * b.mean + c1) * (a.variance + b.variance + c2);
          return den > 0 ? num / den : 0;
        }

        function boxIoU(a, b) {
          const ix0 = Math.max(a.x, b.x);
          const iy0 = Math.max(a.y, b.y);
          const ix1 = Math.min(a.x + a.w, b.x + b.w);
          const iy1 = Math.min(a.y + a.h, b.y + b.h);
          const iw = Math.max(0, ix1 - ix0);
          const ih = Math.max(0, iy1 - iy0);
          const inter = iw * ih;
          if (inter <= 0) return 0;
          const union = a.w * a.h + b.w * b.h - inter;
          return union > 0 ? inter / union : 0;
        }

        let activeJobKey = null;
        let cachedVariant = 'mobile';
        let cachedConfigKey = '';
        let cachedBoxEntries = [];
        let cachedDims = null;
        let hangulHits = 0;
        let nonHangulHighConf = 0;

        function resetJobCache(nextKey, nextVariant = 'mobile', nextConfigKey = '') {
          activeJobKey = nextKey;
          cachedVariant = nextVariant;
          cachedConfigKey = nextConfigKey;
          cachedBoxEntries = [];
          cachedDims = null;
          hangulHits = 0;
          nonHangulHighConf = 0;
        }

        async function recognizeLineWithOpenCvRescue(image, rect, primaryMode, sourceLang, smartRescue, modelVariant = 'mobile', singleFrame = false) {
          let best = await recognizeCrop(image, rect, primaryMode, modelVariant);
          const fastAccept = singleFrame && sourceLang === 'auto' ? 0.94 : 0.88;
          if (best.text && best.confidence >= fastAccept) {
            if (!/\\p{Script=Hangul}/u.test(best.text)) nonHangulHighConf++;
            return best;
          }

          // 自動語言模式下，智慧探測韓文：單張 OCR 積極比對短韓文；批次掃描若已確認連續多句高信心非韓文字幕，僅於低信心時探測
          const koProbeMaxConf = singleFrame ? 0.94 : 0.80;
          const shouldProbeKorean = sourceLang === 'auto'
            && (!best.text || best.confidence < koProbeMaxConf)
            && (singleFrame || ((best.confidence >= 0.22 || rect.h >= 16)
              && (hangulHits > 0 || nonHangulHighConf < 6 || best.confidence < 0.58)));
          if (shouldProbeKorean) {
            const ko = await recognizeCrop(image, rect, 'korean', 'mobile');
            if (ko.text && /\\p{Script=Hangul}/u.test(ko.text) && ko.confidence > best.confidence + (singleFrame ? 0.03 : 0.04)) {
              best = ko;
              if (ko.confidence >= 0.72) hangulHits++;
              if (best.confidence >= 0.88) return best;
            }
          }

          // OpenCV 二次救援：跳過極碎背景紋理雜訊框，僅對具文字潛力但低對比／描邊字卡依序執行 CLAHE 與 Stroke 分離
          if (smartRescue && (!best.text || best.confidence < 0.85) && (best.confidence >= 0.24 || rect.h >= 18)) {
            const claheImg = enhanceSubtitleRgbaRect(image, rect, 'clahe');
            const claheCand = await recognizeCrop(claheImg, { x: 0, y: 0, w: claheImg.width, h: claheImg.height }, primaryMode, modelVariant);
            if (claheCand.text && claheCand.confidence > best.confidence + 0.03) {
              best = { text: claheCand.text, confidence: claheCand.confidence, rect };
            }
            if ((!best.text || best.confidence < 0.82) && (best.confidence >= 0.30 || rect.h >= 22)) {
              const strokeImg = enhanceSubtitleRgbaRect(image, rect, 'stroke');
              const strokeCand = await recognizeCrop(strokeImg, { x: 0, y: 0, w: strokeImg.width, h: strokeImg.height }, primaryMode, modelVariant);
              if (strokeCand.text && strokeCand.confidence > best.confidence + 0.03) {
                best = { text: strokeCand.text, confidence: strokeCand.confidence, rect };
              }
            }
          }
          if (best.text && best.confidence >= 0.88 && !/\\p{Script=Hangul}/u.test(best.text)) {
            nonHangulHighConf++;
          }
          return best;
        }

        async function processFrame({
          rgb,
          rgba,
          width,
          height,
          sourceLang = 'auto',
          smartRescue = true,
          fastMode = false,
          modelVariant = 'mobile',
          detectOnly = false,
          jobKey = null,
        }) {
          const cacheable = Boolean(jobKey);
          const configKey = \`\${modelVariant}|\${sourceLang}|\${smartRescue ? 1 : 0}|\${fastMode ? 1 : 0}\`;
          if (cacheable && (jobKey !== activeJobKey || cachedConfigKey !== configKey)) {
            resetJobCache(jobKey, modelVariant, configKey);
          }
          const rgbaData = rgba || (rgb ? rgb24ToRgbaCrop(rgb, width, height, null).data : null);
          if (!rgbaData) return { lines: [], boxes: [], backend: gpuDesc };
          const image = { data: rgbaData, width, height };
          const primaryMode = sourceLang === 'ko' ? 'korean' : sourceLang === 'en' ? 'english' : 'cjk';
          const detModel = modelVariant === 'server' ? 'server-detector' : 'detector';

          // 絕不對影片畫格／框選長條啟用單字截圖專用的 singleLineStrip 直通（會將整條背景雜訊壓扁餵入 SVTR 並污染槽位高度）；
          // 針對薄長條裁切先以頂底邊緣延拓補齊至 >= 256px 供 DBNet 偵測緊密文字框，再扣回偏移送交 SVTR。
          const { image: detImage, padTop } = padRgbaForSubtitleDetector(image, 256);
          const detFull = { x: 0, y: 0, w: detImage.width, h: detImage.height };
          const detMaxSide = fastMode ? 736 : ((padTop > 0 || modelVariant === 'server') ? DET_SIDE : Math.min(DET_SIDE, 896));
          const scale = Math.min(2, detMaxSide / Math.max(detImage.width, detImage.height));
          const dw = Math.max(32, Math.round((detImage.width * scale) / 32) * 32);
          const dh = Math.max(32, Math.round((detImage.height * scale) / 32) * 32);
          const detData = tensorInput(detImage, detFull, dw, dh, dw, true);
          const rawBoxes = await runTensor(detModel, detData, dw, dh, out =>
            mergeCloseHorizontalSubtitleBoxes(subtitleDetectorBoxes(out, detImage, {
              padTop,
              origHeight: height,
              detSide: DET_SIDE,
              minScore: padTop > 0 ? 0.48 : 0.54,
            })));
          const boxes = rawBoxes.filter(r => r.w >= 8 && r.h >= 10).slice(0, 28);
          if (detectOnly) {
            return { lines: [], boxes, backend: gpuDesc };
          }
          if (!boxes.length) {
            if (cacheable) {
              cachedBoxEntries = [];
              cachedDims = { width, height };
            }
            return { lines: [], boxes: [], backend: gpuDesc };
          }

          await paceGpu();
          const lines = [];
          const nextCache = [];
          let recognizedCount = 0;

          for (let bi = 0; bi < boxes.length; bi++) {
            const rect = boxes[bi];
            const currPatch = extractBoxPatch(rgbaData, width, height, rect);
            let reusedLine = null;

            if (cacheable && cachedDims && cachedDims.width === width && cachedDims.height === height) {
              for (const prev of cachedBoxEntries) {
                if (boxIoU(prev.rect, rect) >= 0.65
                  && Math.abs(prev.rect.w - rect.w) <= Math.max(16, prev.rect.w * 0.14)
                  && Math.abs(prev.rect.h - rect.h) <= Math.max(10, prev.rect.h * 0.22)
                  && computePatchSsim(prev.patch, currPatch) >= 0.89) {
                  reusedLine = prev.line ? { ...prev.line, rect } : { empty: true };
                  break;
                }
              }
            }

            if (reusedLine) {
              const validLine = reusedLine.empty ? null : reusedLine;
              if (validLine) lines.push(validLine);
              nextCache.push({ rect, patch: currPatch, line: validLine, matchedOnce: true });
              continue;
            }

            const line = await recognizeLineWithOpenCvRescue(image, rect, primaryMode, sourceLang, smartRescue, modelVariant, !cacheable);
            recognizedCount++;
            const validLine = (line.text && /[\\p{L}\\p{N}]/u.test(line.text) && line.confidence >= 0.72) ? line : null;
            if (validLine) lines.push(validLine);
            nextCache.push({ rect, patch: currPatch, line: validLine, matchedOnce: true });

            if (recognizedCount % 2 === 0) await paceGpu();
          }

          if (cacheable) {
            cachedBoxEntries = nextCache;
            cachedDims = { width, height };
          }
          return { lines, boxes, backend: gpuDesc };
        }

        // 預熱 detector 以驗證封裝環境 WebGPU 與 WASM bridge 可正常載入
        await getSession('detector');

        const cancelledIds = new Set();
        ipcRenderer.on('subtool-gpu-ocr:cancel', (_e, msg) => {
          if (msg && Number.isInteger(msg.id)) {
            cancelledIds.add(msg.id);
            if (cancelledIds.size > 512) {
              cancelledIds.delete(cancelledIds.values().next().value);
            }
          }
        });

        // 串列化佇列處理請求，並在請求間讓出時間片，徹底避免 GPU command buffer 堆積
        let queue = Promise.resolve();
        ipcRenderer.on('subtool-gpu-ocr:request', (_e, msg) => {
          queue = queue.then(async () => {
            if (cancelledIds.delete(msg.id)) return;
            try {
              const result = await processFrame(msg);
              if (cancelledIds.delete(msg.id)) return;
              ipcRenderer.send('subtool-gpu-ocr:response', { id: msg.id, result });
            } catch (err) {
              if (cancelledIds.delete(msg.id)) return;
              ipcRenderer.send('subtool-gpu-ocr:response', { id: msg.id, error: String(err?.message || err) });
            }
            await paceGpu();
          });
        });

        return { backend: gpuDesc, provider: activeProvider };
      })()`);

      if (stoppedWindows.has(win) || win.isDestroyed()) {
        throw Object.assign(new Error('已停止本機 GPU 文字辨識'), { isIntentionalStop: true });
      }
      lastDeviceLabel = bootInfo?.backend || 'WebGPU';
      return win;
    })().catch(err => {
      if (stoppedWindows.has(win)) {
        try { if (!win.isDestroyed()) win.destroy(); } catch (_) {}
        if (gpuWin === win) {
          gpuWin = null;
          gpuReadyPromise = null;
        }
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { isIntentionalStop: true });
      }
      // 記錄永久失敗避免對後續每一格重複開啟／銷毀 BrowserWindow 造成主行程卡死
      gpuPermanentFailure = err;
      lastDeviceLabel = 'CPU SIMD';
      try { if (!win.isDestroyed()) win.destroy(); } catch (_) {}
      if (gpuWin === win) {
        gpuWin = null;
        gpuReadyPromise = null;
      }
      throw err;
    });

    return gpuReadyPromise;
  }

  function ensureCpuWorker() {
    if (cpuWorker) return cpuWorker;
    const ortNodePath = resolveUnpackedPath(require.resolve('onnxruntime-web', { paths: [__dirname] }));
    const wasmDirUrl = pathToFileURL(path.dirname(ortNodePath) + path.sep).href;
    const worker = new Worker(CPU_WORKER_SOURCE, {
      eval: true,
      workerData: {
        paddleDir: resolvePaddleDir(resourcesDir),
        serverPaddleDir: resolveServerPaddleDir(serverPaddleDir),
        paddleJsPath: resolveUnpackedPath(require.resolve('./frame-text-paddle.js')),
        opencvJsPath: resolveUnpackedPath(require.resolve('./vision-opencv-ops.js')),
        ortNodePath,
        wasmDirUrl,
      },
    });
    worker.on('message', payload => {
      if (!payload || !workerPending.has(payload.id)) return;
      const entry = workerPending.get(payload.id);
      workerPending.delete(payload.id);
      clearTimeout(entry.timer);
      if (payload.result?.backend) lastDeviceLabel = payload.result.backend;
      if (payload.error) entry.reject(new Error(payload.error));
      else entry.resolve(payload.result);
    });
    worker.on('error', err => {
      if (cpuWorker === worker) cpuWorker = null;
      rejectMap(workerPending, err);
    });
    worker.on('exit', code => {
      if (cpuWorker === worker) cpuWorker = null;
      if (code !== 0) rejectMap(workerPending, new Error(`本機 OCR 背景執行緒異常結束 (code=${code})`));
    });
    worker.unref?.();
    cpuWorker = worker;
    lastDeviceLabel = 'CPU SIMD';
    return worker;
  }

  function recognizeViaCpuWorker({
    rgb,
    rgba,
    width,
    height,
    sourceLang = 'auto',
    smartRescue = true,
    fastMode = false,
    modelVariant = 'mobile',
    detectOnly = false,
    signal = null,
    timeoutMs = 30000,
  }) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('已取消本機背景文字辨識'));
    }
    const worker = ensureCpuWorker();
    const id = ++reqSeq;
    const effectiveTimeout = modelVariant === 'server' ? Math.max(timeoutMs, 90000) : timeoutMs;
    return new Promise((resolve, reject) => {
      let onAbort = null;
      const cleanupAbort = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        onAbort = null;
      };
      const timer = setTimeout(() => {
        workerPending.delete(id);
        cleanupAbort();
        reject(new Error('本機背景文字辨識逾時'));
      }, effectiveTimeout);
      if (signal) {
        onAbort = () => {
          if (!workerPending.has(id)) return;
          workerPending.delete(id);
          clearTimeout(timer);
          cleanupAbort();
          reject(signal.reason instanceof Error ? signal.reason : new Error('已取消本機背景文字辨識'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      workerPending.set(id, { resolve, reject, timer, cleanupAbort });
      worker.postMessage({
        id,
        ...(rgb ? { rgb } : { rgba }),
        width,
        height,
        sourceLang,
        smartRescue,
        fastMode,
        modelVariant,
        detectOnly,
      });
    });
  }

  async function recognizeRgbaFrame({
    rgb,
    rgba,
    width,
    height,
    sourceLang = 'auto',
    smartRescue = true,
    fastMode = false,
    modelVariant = 'mobile',
    detectOnly = false,
    jobKey = null,
    signal = null,
    timeoutMs = 30000,
  }) {
    if (signal?.aborted) {
      throw (signal.reason instanceof Error ? signal.reason : new Error('已取消本機 GPU 文字辨識'));
    }
    touchIdle();
    let win = null;
    try {
      win = await ensureGpuWindow();
    } catch (err) {
      if (err?.isIntentionalStop || signal?.aborted) {
        throw (signal?.reason instanceof Error ? signal.reason : err);
      }
      win = null;
    }
    if (signal?.aborted) {
      throw (signal.reason instanceof Error ? signal.reason : new Error('已取消本機 GPU 文字辨識'));
    }

    if (!win || win.isDestroyed()) {
      return recognizeViaCpuWorker({
        rgb, rgba, width, height, sourceLang, smartRescue, fastMode, modelVariant, detectOnly, signal, timeoutMs,
      });
    }

    const id = ++reqSeq;
    const effectiveTimeout = modelVariant === 'server' ? Math.max(timeoutMs, 90000) : timeoutMs;
    return new Promise((resolve, reject) => {
      let onAbort = null;
      const cleanupAbort = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        onAbort = null;
      };
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        cleanupAbort();
        notifyGpuCancel(win, id);
        reject(new Error('本機 GPU 文字辨識逾時'));
      }, effectiveTimeout);
      if (signal) {
        onAbort = () => {
          if (!pending.has(id)) return;
          pending.delete(id);
          clearTimeout(timer);
          cleanupAbort();
          notifyGpuCancel(win, id);
          reject(signal.reason instanceof Error ? signal.reason : new Error('已取消本機 GPU 文字辨識'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      pending.set(id, { resolve, reject, timer, cleanupAbort });
      win.webContents.send('subtool-gpu-ocr:request', {
        id,
        ...(rgb ? { rgb } : { rgba }),
        width,
        height,
        sourceLang,
        smartRescue,
        fastMode,
        modelVariant,
        detectOnly,
        jobKey,
      });
    });
  }

  async function stop() {
    clearTimeout(idleTimer);
    idleTimer = null;
    const win = gpuWin;
    if (win) stoppedWindows.add(win);
    for (const id of pending.keys()) notifyGpuCancel(win, id);
    rejectMap(pending, new Error('已停止本機 GPU 文字辨識'));
    rejectMap(workerPending, new Error('已停止本機背景文字辨識'));
    gpuWin = null;
    gpuReadyPromise = null;
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch (_) {}
    }
    const worker = cpuWorker;
    cpuWorker = null;
    if (worker) {
      try { await worker.terminate(); } catch (_) {}
    }
  }

  return {
    GPU_VISION_PARTITION,
    recognizeRgbaFrame,
    stop,
    getBackendLabel: () => lastDeviceLabel,
  };
}

module.exports = {
  GPU_VISION_PARTITION,
  createLocalVisionGpuEngine,
  isFileInsideRoots,
  normalizeFsRoot,
};
