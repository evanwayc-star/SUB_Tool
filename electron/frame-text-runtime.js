'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { PNG } = require('pngjs');
const {
  FRAME_TEXT_LANGUAGES,
  FRAME_TEXT_LOCAL_MODELS,
  SCREEN_TEXT_DEFAULT_MODELS,
  SCREEN_TEXT_CLOUD_PROVIDERS,
  SCREEN_TEXT_HYBRID_PROVIDERS,
  isHybridScreenTextProvider,
  cloudKeyProviderFor,
} = require('../shared/screen-text-options.cjs');
const {
  composeDetectedBoxesPng,
  recognizeCroppedBoxesViaCloud,
  recognizeSingleImageViaCloud,
} = require('./hybrid-cloud-ocr');

const VALID_PROVIDERS = new Set(['local', ...SCREEN_TEXT_HYBRID_PROVIDERS, ...SCREEN_TEXT_CLOUD_PROVIDERS]);
const LOCAL_MODEL_SET = new Set(FRAME_TEXT_LOCAL_MODELS);

function validateFrame(request) {
  if (typeof request?.requestId !== 'string' || !request.requestId.trim() || request.requestId.length > 128) {
    throw new Error('單格辨識工作編號無效');
  }
  const png = request.pngBase64;
  if (typeof png !== 'string' || png.length < 44 || png.length > 64 * 1024 * 1024 || png.length % 4 !== 0) {
    throw new Error('單格辨識需要有效的 PNG 圖片（最多 48 MiB）');
  }
  const header = Buffer.from(png.slice(0, 44), 'base64');
  if (header.length < 33 || header.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
      header.readUInt32BE(8) !== 13 || header.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('單格辨識需要有效的 PNG 圖片');
  }
  const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
  if (!width || !height || width > 16384 || height > 16384 || width * height > 16 * 1024 * 1024) {
    throw new Error('辨識影格過大或圖片尺寸無效');
  }
  const languages = request.languages ?? [];
  if (!Array.isArray(languages) || languages.length > Object.keys(FRAME_TEXT_LANGUAGES).length ||
      languages.some(id => typeof id !== 'string' || !Object.hasOwn(FRAME_TEXT_LANGUAGES, id))) {
    throw new Error('未支援的本機辨識語言');
  }
  const provider = request.provider ?? 'local';
  if (typeof provider !== 'string' || !VALID_PROVIDERS.has(provider)) {
    throw new Error('請選擇有效的單格辨識引擎');
  }
  let model;
  if (provider === 'local') {
    model = request.model ?? 'auto';
    if (typeof model !== 'string' || !LOCAL_MODEL_SET.has(model)) {
      throw new Error('請選擇有效的本機辨識模型');
    }
  } else {
    model = request.model ?? SCREEN_TEXT_DEFAULT_MODELS[provider];
    if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model)) {
      throw new Error('請輸入有效的雲端視覺模型名稱');
    }
  }
  return { png, width, height, languages: [...new Set(languages)], provider, model };
}

function mapLanguagesToLocalSourceLang(languages) {
  if (!languages.length) return 'auto';
  const hasZh = languages.includes('chi_tra') || languages.includes('chi_sim');
  const hasJa = languages.includes('jpn');
  const hasKo = languages.includes('kor');
  const hasEn = languages.includes('eng');
  const picked = [hasZh && 'zh', hasJa && 'ja', hasKo && 'ko', hasEn && 'en'].filter(Boolean);
  if (picked.length === 1) return picked[0];
  return 'auto';
}

function createFrameTextRuntime({ resourcesDir, visionGpu, paddleServer = null, settings, request: requestFn = fetch, idleMs = 45000, timeoutMs = 120000 } = {}) {
  let worker, active, idleTimer, stopping = Promise.resolve();
  function settle(error, text) {
    if (!active) return;
    const job = active;
    active = null;
    clearTimeout(job.timer);
    job.owner.removeListener('destroyed', job.destroyed);
    if (error) job.reject(error);
    else job.resolve({ text });
  }
  function stop(error) {
    clearTimeout(idleTimer);
    const currentJob = active;
    if (currentJob?.abortController) {
      try { currentJob.abortController.abort(); } catch (_) {}
    }
    const ended = worker;
    worker = null;
    settle(error);
    if (ended) stopping = ended.terminate();
    return stopping;
  }
  function cancelActiveOnly(error) {
    const currentJob = active;
    if (!currentJob) return Promise.resolve();
    if (currentJob.kind === 'worker') return stop(error);
    if (currentJob.abortController) {
      try { currentJob.abortController.abort(); } catch (_) {}
    }
    settle(error);
    return Promise.resolve();
  }
  function startWorker() {
    const file = require.resolve('./frame-text-worker.js').replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
    const child = new Worker(file, { workerData: { resourcesDir } });
    child.on('error', error => { if (worker === child) void stop(error); });
    child.on('exit', () => {
      if (worker === child) {
        worker = null;
        settle(new Error('本機文字辨識引擎已結束'));
      }
    });
    child.on('message', result => {
      if (worker !== child || !active || result.id !== active.id) return;
      if (typeof result.text !== 'string') { void stop(new Error(result.error || '本機文字辨識失敗')); return; }
      settle(null, result.text);
      idleTimer = setTimeout(() => { void stop(); }, idleMs);
      idleTimer.unref();
    });
    return child;
  }
  async function recognize(owner, request) {
    const input = validateFrame(request);
    if (active) throw new Error('已有單格文字辨識工作正在執行');
    if (owner.isDestroyed()) throw new Error('辨識視窗已關閉');

    // 混合高精度（PP-OCRv5 Det. + Gemini / OpenAI Rec.）或純雲端 VLM（OpenAI / Gemini）
    if (input.provider !== 'local') {
      const keyProvider = cloudKeyProviderFor(input.provider);
      const apiKey = settings?.apiKey?.(keyProvider) || '';
      if (!apiKey) {
        throw new Error(`尚未設定 ${keyProvider === 'openai' ? 'OpenAI' : 'Google Gemini'} API 金鑰，請先於單張 OCR 視窗或辨識畫面文字設定中儲存金鑰。`);
      }
      const isHybrid = isHybridScreenTextProvider(input.provider);
      return new Promise((resolve, reject) => {
        const abortController = new AbortController();
        const destroyed = () => { void cancelActiveOnly(new Error('辨識視窗已關閉')); };
        const id = request.requestId;
        const job = {
          id, kind: 'cloud', owner, resolve, reject, destroyed, abortController,
          timer: setTimeout(() => { void cancelActiveOnly(new Error('雲端文字辨識逾時')); }, timeoutMs),
        };
        active = job;
        owner.once('destroyed', destroyed);
        Promise.resolve().then(async () => {
          if (isHybrid && visionGpu?.recognizeRgbaFrame) {
            const decoded = PNG.sync.read(Buffer.from(input.png, 'base64'));
            if (active !== job) return;
            const det = await visionGpu.recognizeRgbaFrame({
              rgba: decoded.data,
              width: decoded.width,
              height: decoded.height,
              sourceLang: mapLanguagesToLocalSourceLang(input.languages),
              smartRescue: false,
              fastMode: false,
              modelVariant: paddleServer?.isReady?.() ? 'server' : 'mobile',
              detectOnly: true,
              signal: abortController.signal,
              timeoutMs,
            });
            if (active !== job) return;
            const boxes = Array.isArray(det?.boxes) ? det.boxes : [];
            if (boxes.length > 0) {
              const composed = composeDetectedBoxesPng({
                rgba: decoded.data,
                width: decoded.width,
                height: decoded.height,
                boxes,
              });
              const out = await recognizeCroppedBoxesViaCloud({
                cloudProvider: keyProvider,
                model: input.model,
                apiKey,
                pngBase64: composed.pngBase64,
                boxCount: composed.orderedBoxes.length,
                languages: input.languages,
                requestFn,
                signal: abortController.signal,
              });
              if (active !== job) return;
              const text = (out?.texts || []).map(s => String(s ?? '').trim()).filter(Boolean).join('\n').trim();
              settle(null, text);
              return;
            }
          }
          const out = await recognizeSingleImageViaCloud({
            cloudProvider: keyProvider,
            model: input.model,
            apiKey,
            pngBase64: input.png,
            languages: input.languages,
            requestFn,
            signal: abortController.signal,
          });
          if (active !== job) return;
          settle(null, out?.text || '');
        }).catch(err => { if (active === job) settle(err); });
      });
    }

    // 本機 GPU PP-OCRv5（標準視覺增強 / Server 高精度 / 極速單通）
    if (input.model === 'ppocr-v5-gpu' || input.model === 'ppocr-v5-server' || input.model === 'ppocr-v5-fast') {
      if (!visionGpu?.recognizeRgbaFrame) {
        throw new Error('本機 GPU 文字辨識引擎尚未就緒，請改用「自動」或「僅 Tesseract」。');
      }
      if (input.model === 'ppocr-v5-server' && !paddleServer) {
        throw new Error('PP-OCRv5 Server 高精度模型管理員尚未就緒');
      }
      return new Promise((resolve, reject) => {
        const abortController = new AbortController();
        const destroyed = () => { void cancelActiveOnly(new Error('辨識視窗已關閉')); };
        const id = request.requestId;
        const isServer = input.model === 'ppocr-v5-server';
        const job = {
          id, kind: 'gpu', owner, resolve, reject, destroyed, abortController,
          timer: setTimeout(() => { void cancelActiveOnly(new Error('本機 GPU 文字辨識逾時')); }, isServer ? Math.max(timeoutMs, 300000) : timeoutMs),
        };
        active = job;
        owner.once('destroyed', destroyed);
        Promise.resolve().then(async () => {
          if (isServer && !paddleServer.isReady()) {
            await paddleServer.ensureDownloaded();
            if (active !== job) return;
          }
          const decoded = PNG.sync.read(Buffer.from(input.png, 'base64'));
          if (active !== job) return;
          const res = await visionGpu.recognizeRgbaFrame({
            rgba: decoded.data,
            width: decoded.width,
            height: decoded.height,
            sourceLang: mapLanguagesToLocalSourceLang(input.languages),
            smartRescue: input.model !== 'ppocr-v5-fast',
            fastMode: input.model === 'ppocr-v5-fast',
            modelVariant: isServer ? 'server' : 'mobile',
            signal: abortController.signal,
            timeoutMs,
          });
          if (active !== job) return;
          const text = (res?.lines || []).map(l => l.text).filter(Boolean).join('\n').trim();
          settle(null, text);
        }).catch(err => { if (active === job) settle(err); });
      });
    }

    // 本機 Worker（auto: PP-OCRv5 + Tesseract 備援；tesseract: 僅 Tesseract）
    clearTimeout(idleTimer);
    return new Promise((resolve, reject) => {
      const destroyed = () => { void stop(new Error('辨識視窗已關閉')); };
      const id = request.requestId;
      const job = {
        id, kind: 'worker', owner, resolve, reject, destroyed,
        timer: setTimeout(() => { void stop(new Error('本機文字辨識逾時')); }, timeoutMs),
      };
      active = job;
      owner.once('destroyed', destroyed);
      stopping.then(() => {
        if (active !== job) return;
        worker ||= startWorker();
        worker.postMessage({ id, ...input });
      }).catch(error => { if (active === job) void stop(error); });
    });
  }
  return {
    recognize,
    async cancel(owner, id) {
      if (!active || active.owner !== owner || active.id !== id) return false;
      await cancelActiveOnly(new Error('已取消單格文字辨識'));
      return true;
    },
    close: () => stop(new Error('單格文字辨識已停止')),
  };
}

module.exports = { createFrameTextRuntime };
