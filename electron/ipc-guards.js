/* ==============================================================================
   SUB Tool — IPC 輸入能力守衛 (IPC Input Capability Guards)
   ==============================================================================
   【架構與職責】
   主行程接收到渲染端（Renderer）傳入之路徑、檔案或匯出格式時，在執行具體動作
   （讀檔、開檔、外殼喚起、寫入匯出）前強制通過的權限與格式校驗。
   
   【安全性與設計原因】
   Renderer 傳來的路徑僅代表「外部請求」，不可直接作為執行參數。
   抽離成獨立模組使 `tests/fileAuthority.test.js` 與 `tests/clipFrameCache.test.js`
   能對真實授權狀態進行單元驗證，而非僅靠靜態字面掃描。
   ============================================================================== */
const { getDeliveryFormatOption } = require('../shared/delivery-formats.cjs');

/**
 * 建立 IPC 呼叫的檔案存取守衛集合。
 * 
 * @param {import('./file-authority').FileAuthority} fileAuthority 檔案能力權威管理實例
 * @returns {{
 *   requireReadablePath: (operation: string, file: string) => void,
 *   requirePermittedShellOpenPath: (file: string) => void,
 *   requirePermittedDeliveryRevealPath: (file: string) => void,
 *   requirePermittedSourceRevealPath: (file: string) => void
 * }} 守衛檢查函式物件
 */
function createIpcGuards(fileAuthority) {
  /**
   * 驗證路徑是否具備可讀取能力（例如載入媒體、專案檔、讀取 Base64）。
   * 若未授權則記錄警告並拋出 UNAUTHORIZED_PATH 例外。
   * 
   * @param {string} operation 操作識別名稱（用於紀錄 log）
   * @param {string} file 請求存取的檔案路徑
   * @throws {Error} 若未授權存取
   */
  function requireReadablePath(operation, file) {
    if (fileAuthority && typeof fileAuthority.canRead === 'function' && fileAuthority.canRead(file)) {
      return;
    }
    console.warn(`[sec] ${operation} blocked (unauthorized path):`, file);
    const error = new Error('未授權存取此檔案');
    error.code = 'UNAUTHORIZED_PATH';
    throw error;
  }

  /**
   * 驗證路徑是否允許由作業系統 Shell 開啟（受控佇列或主程序保留的精確 .log）。
   * 
   * @param {string} file 請求開啟的記錄檔路徑
   * @throws {Error} 若未獲授權
   */
  function requirePermittedShellOpenPath(file) {
    if (fileAuthority && typeof fileAuthority.canOpenQueueLog === 'function' && fileAuthority.canOpenQueueLog(file)) {
      return;
    }
    console.warn('[sec] app:openPath blocked (unauthorized log):', file);
    const error = new Error('未授權開啟此檔案');
    error.code = 'UNAUTHORIZED_PATH';
    throw error;
  }

  /**
   * 驗證路徑是否允許在檔案總管/Finder 中定位顯示（僅限正式交付輸出的完成檔案）。
   * 
   * @param {string} file 交付產物路徑
   * @throws {Error} 若未獲授權
   */
  function requirePermittedDeliveryRevealPath(file) {
    if (fileAuthority && typeof fileAuthority.canRevealDeliveryOutput === 'function' && fileAuthority.canRevealDeliveryOutput(file)) {
      return;
    }
    console.warn('[sec] app:showItemInFolder blocked (unauthorized delivery):', file);
    const error = new Error('未授權顯示此交付檔案');
    error.code = 'UNAUTHORIZED_OUTPUT_PATH';
    throw error;
  }

  /**
   * 驗證路徑是否允許在檔案總管中顯示來源素材。
   * 
   * @param {string} file 來源素材路徑
   * @throws {Error} 若未獲授權
   */
  function requirePermittedSourceRevealPath(file) {
    if (fileAuthority && typeof fileAuthority.canRead === 'function' && fileAuthority.canRead(file)) {
      return;
    }
    console.warn('[sec] app:showSourceInFolder blocked (unauthorized source):', file);
    const error = new Error('未授權顯示此來源檔案');
    error.code = 'UNAUTHORIZED_SOURCE_PATH';
    throw error;
  }

  return {
    requireReadablePath,
    requirePermittedShellOpenPath,
    requirePermittedDeliveryRevealPath,
    requirePermittedSourceRevealPath,
  };
}

/**
 * 驗證並取得匯出格式所預期的副檔名（不含小數點）。
 * 
 * 支援格式：
 * - `wav` -> `wav`
 * - `prores` -> `mov`
 * - `h264` -> `mp4`
 * - `mod-fhd` -> `ts`
 * 
 * @param {string} format 請求之匯出格式識別字串
 * @returns {string} 預期的副檔名
 * @throws {Error} 若為未支援的匯出格式
 */
function expectedExportExtension(format) {
  const fmt = typeof format === 'string' ? format.trim().toLowerCase() : '';
  const option = getDeliveryFormatOption(fmt);
  if (option) return option.extension.replace(/^\./, '');
  const error = new Error(`不支援的匯出格式：${format || '(empty)'}`);
  error.code = 'INVALID_EXPORT_FORMAT';
  throw error;
}

/** 允許由渲染端更新之布林開關設定鍵名 */
const BOOLEAN_KEYS = Object.freeze([
  'autoSelect',
  'pointerSeekPauses',
  'overwriteMode',
  'overwriteKeep',
  'clipRippleMove',
  'safeFrame',
  'timecodeWatermark',
  'sceneCutGuides',
  'sceneCutSnap',
  'speechIoSnap',
  'mixerDetached',
]);

const VALID_WAVE_GAINS = new Set(['auto', 1, 2, 4, 8, 16, 32]);
const MAX_DICTIONARY_ENTRIES = 10000;
const MAX_DICTIONARY_ENTRY_LENGTH = 160;

const VALID_ASPECT_RATIOS = new Set(['none', '2.39:1', '2.00:1', '1.85:1', '16:9', '4:3', '1:1', '9:16']);
const VALID_SCENE_SENSITIVITIES = new Set(['high', 'medium', 'low']);
const MAX_SUB_PRESETS = 200;
const MAX_PRESET_NAME_LENGTH = 120;
const MAX_KEY_ACTIONS = 256;
const MAX_KEY_ACTION_NAME_LENGTH = 80;
const MAX_BINDS_PER_ACTION = 16;
const MAX_SHORTCUT_STRING_LENGTH = 64;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PRESET_STYLE_BOOL_KEYS = new Set(['bold', 'italic', 'vertical', 'bgBox']);
const PRESET_STYLE_COLOR_KEYS = new Set(['color', 'outlineColor', 'bgColor']);
const PRESET_STYLE_NUMBER_KEYS = new Set([
  'fontSize', 'letterSpacing', 'lineSpacing', 'outline', 'shadow',
  'bgAlpha', 'posX', 'posY', 'posPct', 'angle',
]);
const KEY_BIND_STRING_FIELDS = ['key', 'code', 'wheel', 'mouse', 'midi'];
const KEY_BIND_BOOL_FIELDS = ['ctrl', 'shift', 'alt', 'meta'];

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Object.prototype.toString.call(value) !== '[object Object]') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function sanitizePresetStyleValue(key, value) {
  if (PRESET_STYLE_BOOL_KEYS.has(key)) return typeof value === 'boolean' ? value : undefined;
  if (PRESET_STYLE_COLOR_KEYS.has(key)) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
  }
  if (key === 'font') {
    return typeof value === 'string' && value.length <= 200 && !/[\u0000-\u001f\u007f'"{}\\]/.test(value)
      ? value
      : undefined;
  }
  if (key === 'align') return ['left', 'center', 'right'].includes(value) ? value : undefined;
  if (key === 'valign') return ['top', 'middle', 'bottom'].includes(value) ? value : undefined;
  if (PRESET_STYLE_NUMBER_KEYS.has(key)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    if (key === 'bgAlpha' && (value < 0 || value > 1)) return undefined;
    if ((key === 'fontSize' || key === 'lineSpacing') && value <= 0) return undefined;
    if ((key === 'outline' || key === 'shadow') && value < 0) return undefined;
    return value;
  }
  return undefined;
}

function sanitizePresetStyle(raw) {
  if (raw === null) return null;
  if (!isPlainObject(raw)) return undefined;
  const clean = {};
  for (const [key, val] of Object.entries(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    const normalized = sanitizePresetStyleValue(key, val);
    if (normalized !== undefined) clean[key] = normalized;
  }
  return clean;
}

function sanitizeSubPresets(rawList) {
  const out = [];
  for (const entry of rawList) {
    if (out.length >= MAX_SUB_PRESETS) break;
    if (!isPlainObject(entry)) continue;
    if (typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > MAX_PRESET_NAME_LENGTH || entry.name.includes('\0')) {
      continue;
    }
    if (entry.group != null && (typeof entry.group !== 'string' || entry.group.length > MAX_PRESET_NAME_LENGTH || entry.group.includes('\0'))) {
      continue;
    }
    if (entry.style !== undefined && entry.style !== null && !isPlainObject(entry.style)) {
      continue;
    }
    const preset = { name: entry.name };
    if (typeof entry.group === 'string' && entry.group) preset.group = entry.group;
    if (entry.style === null) preset.style = null;
    else if (entry.style !== undefined) preset.style = sanitizePresetStyle(entry.style);
    out.push(preset);
  }
  return out;
}

function sanitizeSingleKeyBind(item) {
  if (typeof item === 'string') {
    if (!item || item.length > MAX_SHORTCUT_STRING_LENGTH || item.includes('\0')) {
      throw new RangeError('快捷鍵字串長度無效');
    }
    return item;
  }
  if (!isPlainObject(item)) {
    throw new TypeError('快捷鍵綁定項目格式無效');
  }
  const clean = {};
  let hasTrigger = false;
  for (const field of KEY_BIND_STRING_FIELDS) {
    if (item[field] === undefined || item[field] === null) continue;
    if (typeof item[field] !== 'string' || !item[field] || item[field].length > MAX_SHORTCUT_STRING_LENGTH || item[field].includes('\0')) {
      throw new RangeError(`快捷鍵欄位 ${field} 長度或型別無效`);
    }
    clean[field] = item[field];
    hasTrigger = true;
  }
  if (!hasTrigger) {
    throw new TypeError('快捷鍵綁定缺少有效按鍵或輸入欄位');
  }
  for (const mod of KEY_BIND_BOOL_FIELDS) {
    if (item[mod] === undefined || item[mod] === null || item[mod] === false) continue;
    if (typeof item[mod] !== 'boolean') {
      throw new TypeError(`快捷鍵修飾鍵 ${mod} 必須為布林值`);
    }
    clean[mod] = true;
  }
  return clean;
}

/**
 * 驗證並白名單淨化渲染端儲存至 key.json 的快捷鍵表。
 *
 * @param {unknown} raw 渲染端傳入的快捷鍵物件
 * @returns {Record<string, string | Array<string | object>>} 淨化後的純物件
 */
function sanitizeKeyBindings(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('快捷鍵設定必須為純物件');
  }
  const keys = Object.keys(raw);
  if (keys.length > MAX_KEY_ACTIONS) {
    throw new RangeError(`快捷鍵動作數量不可超過 ${MAX_KEY_ACTIONS} 筆`);
  }
  const clean = {};
  for (const action of keys) {
    if (FORBIDDEN_OBJECT_KEYS.has(action)
      || !action
      || action.length > MAX_KEY_ACTION_NAME_LENGTH
      || !/^[A-Za-z0-9_.:-]+$/.test(action)) {
      throw new TypeError('快捷鍵動作識別碼無效');
    }
    const value = raw[action];
    if (typeof value === 'string') {
      clean[action] = sanitizeSingleKeyBind(value);
    } else if (Array.isArray(value)) {
      if (value.length > MAX_BINDS_PER_ACTION) {
        throw new RangeError('單一動作快捷鍵綁定數量超出上限');
      }
      clean[action] = value.map(sanitizeSingleKeyBind);
    } else {
      throw new TypeError('快捷鍵綁定值必須為字串或陣列');
    }
  }
  return clean;
}

function sanitizePreviewGuides(raw, fallback) {
  const base = fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? { ...fallback } : {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  for (const key of ['frame100', 'actionSafe90', 'titleSafe80', 'centerCross', 'thirdsGrid', 'aspectMask', 'subtitleBaseline']) {
    if (typeof raw[key] === 'boolean') base[key] = raw[key];
  }
  if (typeof raw.aspectRatio === 'string' && VALID_ASPECT_RATIOS.has(raw.aspectRatio)) {
    base.aspectRatio = raw.aspectRatio;
  }
  const y = Number(raw.subtitleBaselineY);
  if (Number.isFinite(y)) {
    base.subtitleBaselineY = Math.round(Math.min(100, Math.max(0, y)) * 10) / 10;
  }
  if (raw.subtitleBaselineCoord === 'safeFrame') {
    base.subtitleBaselineCoord = 'safeFrame';
  }
  return base;
}

function sanitizeSubtitleDictionary(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.entries)) return undefined;
  const seen = new Set();
  const entries = [];
  for (const item of raw.entries) {
    if (entries.length >= MAX_DICTIONARY_ENTRIES) break;
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/\0/g, '').trim();
    if (!cleaned || cleaned.length > MAX_DICTIONARY_ENTRY_LENGTH || seen.has(cleaned)) continue;
    seen.add(cleaned);
    entries.push(cleaned);
  }
  return {
    entries,
    includeUnsupported: raw.includeUnsupported === true,
  };
}

/**
 * 依據安全白名單將渲染端設定安全合併進現有設定中。
 * 
 * @param {object} [current] 目前主行程儲存之完整設定物件
 * @param {object} [incoming] 渲染端請求更新之設定補丁
 * @returns {object} 合併後之安全新設定物件
 */
function mergeRendererConfig(current, incoming) {
  const next = current && typeof current === 'object' && !Array.isArray(current)
    ? { ...current }
    : {};
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return next;
  }

  for (const key of BOOLEAN_KEYS) {
    if (typeof incoming[key] === 'boolean') {
      next[key] = incoming[key];
    }
  }
  if (incoming.previewMode === 'smooth' || incoming.previewMode === 'original') {
    next.previewMode = incoming.previewMode;
  }
  if (incoming.performanceMode === 'auto' || incoming.performanceMode === 'balanced' || incoming.performanceMode === 'low-spec') {
    next.performanceMode = incoming.performanceMode;
  }
  if (incoming.previewGuides && typeof incoming.previewGuides === 'object' && !Array.isArray(incoming.previewGuides)) {
    next.previewGuides = sanitizePreviewGuides(incoming.previewGuides, next.previewGuides);
  }
  if (typeof incoming.sceneCutSensitivity === 'string' && VALID_SCENE_SENSITIVITIES.has(incoming.sceneCutSensitivity)) {
    next.sceneCutSensitivity = incoming.sceneCutSensitivity;
  }
  if (Number.isInteger(incoming.sceneCutIoSnapFrames) && incoming.sceneCutIoSnapFrames >= 0 && incoming.sceneCutIoSnapFrames <= 8) {
    next.sceneCutIoSnapFrames = incoming.sceneCutIoSnapFrames;
  }
  if (Number.isInteger(incoming.sceneCutQcDangerFrames) && incoming.sceneCutQcDangerFrames >= 1 && incoming.sceneCutQcDangerFrames <= 12) {
    next.sceneCutQcDangerFrames = incoming.sceneCutQcDangerFrames;
  }
  if (Number.isInteger(incoming.sceneCutQcOutGapFrames) && incoming.sceneCutQcOutGapFrames >= 0 && incoming.sceneCutQcOutGapFrames <= 6) {
    next.sceneCutQcOutGapFrames = incoming.sceneCutQcOutGapFrames;
  }
  if (Number.isInteger(incoming.sceneCutQcInGapFrames) && incoming.sceneCutQcInGapFrames >= 0 && incoming.sceneCutQcInGapFrames <= 6) {
    next.sceneCutQcInGapFrames = incoming.sceneCutQcInGapFrames;
  }
  if (Number.isInteger(incoming.speechSnapRangeFrames) && incoming.speechSnapRangeFrames >= 4 && incoming.speechSnapRangeFrames <= 36) {
    next.speechSnapRangeFrames = incoming.speechSnapRangeFrames;
  }
  if (Number.isInteger(incoming.speechLeadInFrames) && incoming.speechLeadInFrames >= 0 && incoming.speechLeadInFrames <= 8) {
    next.speechLeadInFrames = incoming.speechLeadInFrames;
  }
  if (Number.isInteger(incoming.speechTailOutFrames) && incoming.speechTailOutFrames >= 0 && incoming.speechTailOutFrames <= 12) {
    next.speechTailOutFrames = incoming.speechTailOutFrames;
  }
  if (Array.isArray(incoming.subPresets)) {
    next.subPresets = sanitizeSubPresets(incoming.subPresets);
  }
  if (VALID_WAVE_GAINS.has(incoming.waveGain)) {
    next.waveGain = incoming.waveGain;
  }
  if (incoming.subtitleDictionary !== undefined) {
    const cleanDict = sanitizeSubtitleDictionary(incoming.subtitleDictionary);
    if (cleanDict) next.subtitleDictionary = cleanDict;
  }
  return next;
}

module.exports = {
  createIpcGuards,
  expectedExportExtension,
  BOOLEAN_KEYS,
  MAX_SUB_PRESETS,
  MAX_DICTIONARY_ENTRIES,
  MAX_KEY_ACTIONS,
  mergeRendererConfig,
  sanitizeKeyBindings,
  sanitizeSubtitleDictionary,
};
