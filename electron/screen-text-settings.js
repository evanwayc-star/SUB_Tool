'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createSettingsFile } = require('./settings-file');
const { SCREEN_TEXT_MODELS, SCREEN_TEXT_CLOUD_PROVIDERS = ['openai', 'gemini'],
  SCREEN_TEXT_DEFAULT_MODELS: DEFAULT_MODELS,
  SCREEN_TEXT_DEFAULTS: DEFAULTS,
  SCREEN_TEXT_MAX_SAMPLE_FPS = 120,
  SCREEN_TEXT_MAX_REGIONS = 64,
  cloudKeyProviderFor,
  isValidNormalizedRect,
  boundingScreenTextRegion } = require('../shared/screen-text-options.cjs');

const QUALITY_DEFAULTS_VERSION = 2;
const retiredGemini = new Map([['gemini-2.5-flash', 'gemini-3.5-flash-lite'], ['gemini-2.5-pro', 'gemini-3.8-flash']]);

function validateScreenTextOptions(input = {}) {
  const { provider = DEFAULTS.provider, sourceLang = DEFAULTS.sourceLang, sampleFps = DEFAULTS.sampleFps,
    frameWidth = DEFAULTS.frameWidth, smartAccuracy = DEFAULTS.smartAccuracy } = input;
  if (!Object.hasOwn(DEFAULT_MODELS, provider)) throw new Error('請選擇本機離線、混合高精度、OpenAI 或 Google Gemini');
  const rawModel = input.model ?? DEFAULT_MODELS[provider];
  const model = (provider === 'local' && (rawModel === 'auto' || rawModel === 'tesseract'))
    ? DEFAULT_MODELS.local
    : rawModel;
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model)) throw new Error('請輸入有效的視覺模型名稱');
  if (provider === 'local' && !SCREEN_TEXT_MODELS.local.includes(model)) throw new Error('請選擇有效的本機辨識模型');
  if (!['auto', 'ko', 'ja', 'zh', 'en'].includes(sourceLang)) throw new Error('請選擇有效的來源語言');
  if (!Number.isFinite(sampleFps) || sampleFps < 0.1 || sampleFps > SCREEN_TEXT_MAX_SAMPLE_FPS) {
    throw new Error(`每秒取樣數必須介於 0.1 與 ${SCREEN_TEXT_MAX_SAMPLE_FPS}`);
  }
  if (![960, 1024, 1280, 1440, 1920].includes(frameWidth)) throw new Error('請選擇有效的畫面寬度');
  if (typeof smartAccuracy !== 'boolean') throw new Error('智慧精準強化設定無效');
  const options = { provider, model, sourceLang, sampleFps, frameWidth, smartAccuracy };
  if (input.contentMode !== undefined) {
    if (!['faithful', 'variety'].includes(input.contentMode)) throw new Error('畫面文字保留方式無效');
    options.contentMode = input.contentMode;
  }
  if (input.regions != null) {
    if (!Array.isArray(input.regions) || input.regions.length > SCREEN_TEXT_MAX_REGIONS) {
      throw new Error('辨識區域數量無效');
    }
    if (input.regions.length > 0) {
      const cleaned = [];
      for (const item of input.regions) {
        if (!isValidNormalizedRect(item)) throw new Error('辨識區域必須位於畫面內');
        cleaned.push({
          x: Math.max(0, Math.min(1, item.x)),
          y: Math.max(0, Math.min(1, item.y)),
          width: Math.min(1 - Math.max(0, item.x), item.width),
          height: Math.min(1 - Math.max(0, item.y), item.height),
        });
      }
      if (cleaned.length === 1) {
        options.region = cleaned[0];
      } else {
        options.regions = cleaned;
        options.region = boundingScreenTextRegion(cleaned);
      }
    }
  } else if (input.region != null) {
    const { x, y, width, height } = input.region;
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 ||
        width <= 0 || height <= 0 || x + width > 1 + 1e-6 || y + height > 1 + 1e-6) throw new Error('辨識區域必須位於畫面內');
    options.region = { x, y, width: Math.min(1 - x, width), height: Math.min(1 - y, height) };
  }
  return options;
}

function createScreenTextSettings({ configDir, safeStorage, env = process.env }) {
  const directory = () => typeof configDir === 'function' ? configDir() : configDir;
  const file = createSettingsFile({ filePath: () => path.join(directory(), 'screen-text-settings.json') });
  const envKey = provider => provider === 'openai' ? env.OPENAI_API_KEY : (env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
  const encryptionAvailable = () => safeStorage.isEncryptionAvailable()
    && safeStorage.getSelectedStorageBackend?.() !== 'basic_text';

  function apiKey(provider, data = file.read()) {
    if (provider === 'local') return '';
    const keyProvider = cloudKeyProviderFor(provider);
    if (!keyProvider || !SCREEN_TEXT_CLOUD_PROVIDERS.includes(keyProvider)) throw new Error('辨識供應商無效');
    const encrypted = data.encryptedKeys?.[keyProvider];
    if (encrypted) {
      if (!encryptionAvailable()) throw new Error('系統金鑰保護尚未就緒，無法讀取畫面辨識金鑰');
      try { return safeStorage.decryptString(Buffer.from(encrypted, 'base64')); }
      catch { throw new Error('無法解密畫面辨識金鑰，請在目前電腦重新儲存'); }
    }
    return typeof envKey(keyProvider) === 'string' ? envKey(keyProvider).trim() : '';
  }

  function readSettings() {
    const data = file.read();
    if (Number.isInteger(data.qualityDefaultsVersion) && data.qualityDefaultsVersion >= QUALITY_DEFAULTS_VERSION) return data;
    fs.mkdirSync(directory(), { recursive: true });
    return file.update(current => {
      if (Number.isInteger(current.qualityDefaultsVersion) && current.qualityDefaultsVersion >= QUALITY_DEFAULTS_VERSION) return current;
      const provider = current.provider ?? DEFAULTS.provider;
      const currentQuality = current.qualityDefaultsVersion === 1;
      const builtIn = Object.values(SCREEN_TEXT_MODELS).some(models => models.includes(current.model)) || retiredGemini.has(current.model);
      let model = current.model;
      if (currentQuality && provider === 'gemini') model = retiredGemini.get(model) ?? model;
      if (!currentQuality && (model == null || builtIn)) model = DEFAULT_MODELS[provider];
      const options = validateScreenTextOptions({ ...current, model,
        ...(!currentQuality && {sampleFps:DEFAULTS.sampleFps, frameWidth:DEFAULTS.frameWidth, smartAccuracy:DEFAULTS.smartAccuracy}) });
      return { ...options, qualityDefaultsVersion: QUALITY_DEFAULTS_VERSION, encryptedKeys: { ...current.encryptedKeys } };
    });
  }

  function publicSettings(data = readSettings()) {
    const hasApiKey = {};
    for (const provider of SCREEN_TEXT_CLOUD_PROVIDERS) {
      try { hasApiKey[provider] = !!apiKey(provider, data); }
      catch { hasApiKey[provider] = false; }
    }
    return { ...validateScreenTextOptions(data), hasApiKey };
  }

  function save(input) {
    const options = validateScreenTextOptions(input);
    const keyProvider = cloudKeyProviderFor(input?.keyProvider) || cloudKeyProviderFor(options.provider);
    let encrypted;
    if (input.apiKey !== undefined && input.apiKey !== '' && keyProvider && SCREEN_TEXT_CLOUD_PROVIDERS.includes(keyProvider)) {
      if (typeof input.apiKey !== 'string' || !/^[!-~]{1,4096}$/.test(input.apiKey.trim())) throw new Error('API 金鑰格式無效');
      if (!encryptionAvailable()) throw new Error('系統金鑰保護尚未就緒，無法安全儲存 API 金鑰');
      encrypted = safeStorage.encryptString(input.apiKey.trim()).toString('base64');
    }
    fs.mkdirSync(directory(), { recursive: true });
    const saved = file.update(current => ({ ...options, qualityDefaultsVersion: QUALITY_DEFAULTS_VERSION, encryptedKeys: {
      ...current.encryptedKeys, ...(encrypted ? { [keyProvider]: encrypted } : {}),
    } }));
    return publicSettings(saved);
  }

  return { get: publicSettings, save, apiKey };
}

module.exports = { createScreenTextSettings, validateScreenTextOptions };
