'use strict';

const SCREEN_TEXT_MODELS = Object.freeze({
  local: Object.freeze(['ppocr-v5-gpu', 'ppocr-v5-server', 'ppocr-v5-fast']),
  'hybrid-gemini': Object.freeze(['gemini-3.5-flash-lite', 'gemini-3.8-flash']),
  'hybrid-openai': Object.freeze(['gpt-5.4-mini', 'gpt-5.4']),
  openai: Object.freeze(['gpt-5.4-mini', 'gpt-5.4']),
  gemini: Object.freeze(['gemini-3.5-flash-lite', 'gemini-3.8-flash']),
});
const SCREEN_TEXT_CLOUD_PROVIDERS = Object.freeze(['openai', 'gemini']);
const SCREEN_TEXT_HYBRID_PROVIDERS = Object.freeze(['hybrid-gemini', 'hybrid-openai']);
const SCREEN_TEXT_DEFAULT_MODELS = Object.freeze({
  local: 'ppocr-v5-gpu',
  'hybrid-gemini': 'gemini-3.8-flash',
  'hybrid-openai': 'gpt-5.4',
  openai: 'gpt-5.4',
  gemini: 'gemini-3.8-flash',
});
function isHybridScreenTextProvider(provider) {
  return provider === 'hybrid-gemini' || provider === 'hybrid-openai';
}
function cloudKeyProviderFor(provider) {
  if (provider === 'openai' || provider === 'hybrid-openai') return 'openai';
  if (provider === 'gemini' || provider === 'hybrid-gemini') return 'gemini';
  return null;
}
const SCREEN_TEXT_DEFAULTS = Object.freeze({
  provider: 'openai', model: SCREEN_TEXT_DEFAULT_MODELS.openai, sourceLang: 'auto',
  sampleFps: 10, frameWidth: 1920, smartAccuracy: true,
});

// These model IDs are installed with the desktop application. Empty selection
// enables the broader automatic script detection in the local frame worker.
const FRAME_TEXT_LANGUAGES = Object.freeze({
  chi_tra:'繁中', chi_sim:'簡中', eng:'英文', jpn:'日文', kor:'韓文', tha:'泰文',
  fra:'法文', deu:'德文', spa:'西班牙文', rus:'俄文', ara:'阿拉伯文', hin:'印地文', ell:'希臘文', heb:'希伯來文',
});
const FRAME_TEXT_LOCAL_MODELS = Object.freeze([
  'auto',
  'ppocr-v5-gpu',
  'ppocr-v5-server',
  'ppocr-v5-fast',
  'tesseract',
]);

const SCREEN_TEXT_MAX_SAMPLE_FPS = 120;
const SCREEN_TEXT_MAX_REGIONS = 64;

function isValidNormalizedRect(rect) {
  if (!rect || typeof rect !== 'object') return false;
  const { x, y, width, height } = rect;
  return [x, y, width, height].every(Number.isFinite)
    && x >= 0 && y >= 0 && width > 0 && height > 0
    && x + width <= 1 + 1e-6 && y + height <= 1 + 1e-6;
}

function clampNormalizedRect(rect) {
  const x = Math.max(0, Math.min(1, rect.x));
  const y = Math.max(0, Math.min(1, rect.y));
  const width = Math.max(0, Math.min(1 - x, rect.width));
  const height = Math.max(0, Math.min(1 - y, rect.height));
  return { x, y, width, height };
}

function normalizeScreenTextRegions(input) {
  if (!input) return null;
  if (Array.isArray(input.regions) && input.regions.length > 0) {
    const valid = input.regions.filter(isValidNormalizedRect).map(clampNormalizedRect);
    return valid.length > 0 ? valid : null;
  }
  if (input.region && isValidNormalizedRect(input.region)) {
    return [clampNormalizedRect(input.region)];
  }
  return null;
}

function boundingScreenTextRegion(regions) {
  if (!Array.isArray(regions) || regions.length === 0) return null;
  let left = 1, top = 1, right = 0, bottom = 0;
  for (const r of regions) {
    if (!isValidNormalizedRect(r)) continue;
    const c = clampNormalizedRect(r);
    left = Math.min(left, c.x);
    top = Math.min(top, c.y);
    right = Math.max(right, c.x + c.width);
    bottom = Math.max(bottom, c.y + c.height);
  }
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: Math.min(1 - left, right - left), height: Math.min(1 - top, bottom - top) };
}
const STANDARD_NOMINAL_FPS = Object.freeze([
  [23.976, 24000 / 1001],
  [24, 24],
  [25, 25],
  [29.97, 30000 / 1001],
  [30, 30],
  [48, 48],
  [50, 50],
  [59.94, 60000 / 1001],
  [60, 60],
]);

function roundSampleFps(value) {
  return Math.round(value * 1000) / 1000;
}

function formatSampleFpsLabel(value) {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

/**
 * 依專案／來源影片 FPS 計算 MAX（逐格）／MID（半格率）／MIN（2 張/秒）三段取樣檔位，
 * 讓硬字幕辨識的時間碼直接對齊來源與專案影格格網（時:分:秒:格）。
 */
function computeFpsAlignedSampleTiers(fps = 24) {
  const raw = Number(fps);
  const safe = Number.isFinite(raw) && raw >= 1 && raw <= 240 ? raw : 24;
  const hit = STANDARD_NOMINAL_FPS.find(([nom]) => Math.abs(nom - safe) < 0.01);
  const nominal = hit ? hit[0] : safe;
  const clampedNominal = Math.min(SCREEN_TEXT_MAX_SAMPLE_FPS, Math.max(1, nominal));
  const clampedHit = STANDARD_NOMINAL_FPS.find(([nom]) => Math.abs(nom - clampedNominal) < 0.01);
  const exact = clampedHit ? clampedHit[1] : clampedNominal;
  const maxVal = roundSampleFps(clampedNominal);
  const midRaw = clampedNominal / 2;
  const midVal = roundSampleFps(Math.max(1, midRaw));
  const minVal = roundSampleFps(Math.min(2, midVal));
  return {
    nominalFps: clampedNominal,
    exactFps: exact,
    max: { tier: 'max', value: maxVal, label: `MAX ${formatSampleFpsLabel(clampedNominal)}` },
    mid: { tier: 'mid', value: midVal, label: `MID ${formatSampleFpsLabel(midVal)}` },
    min: { tier: 'min', value: minVal, label: `MIN ${formatSampleFpsLabel(minVal)}` },
  };
}

/**
 * 將使用者輸入或檔位小數（如 29.97、14.985、23.976、11.988）還原為精確有理數格率與 FFmpeg fps 字串。
 */
function resolveExactSampleFps(sampleFps) {
  const n = Number(sampleFps);
  if (!Number.isFinite(n) || n <= 0) return { rate: 10, ratio: '10' };
  const ntscPairs = [
    [24000 / 1001, '24000/1001', 0.012],
    [12000 / 1001, '12000/1001', 0.008],
    [30000 / 1001, '30000/1001', 0.015],
    [15000 / 1001, '15000/1001', 0.01],
    [60000 / 1001, '60000/1001', 0.03],
  ];
  for (const [rate, ratio, tol] of ntscPairs) {
    if (Math.abs(n - rate) <= tol) return { rate, ratio };
  }
  return { rate: n, ratio: String(n) };
}

module.exports = {
  SCREEN_TEXT_MODELS,
  SCREEN_TEXT_CLOUD_PROVIDERS,
  SCREEN_TEXT_HYBRID_PROVIDERS,
  SCREEN_TEXT_DEFAULT_MODELS,
  SCREEN_TEXT_DEFAULTS,
  SCREEN_TEXT_MAX_SAMPLE_FPS,
  SCREEN_TEXT_MAX_REGIONS,
  FRAME_TEXT_LANGUAGES,
  FRAME_TEXT_LOCAL_MODELS,
  isHybridScreenTextProvider,
  cloudKeyProviderFor,
  isValidNormalizedRect,
  normalizeScreenTextRegions,
  boundingScreenTextRegion,
  computeFpsAlignedSampleTiers,
  resolveExactSampleFps,
};
