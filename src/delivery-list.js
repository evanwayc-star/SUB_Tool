/* ==============================================================================
   SUB Tool — 交付清單（Delivery List）
   ==============================================================================

   使用者在「匯出交付清單」對話框裡編輯的那份清單，以及它全部的規則：
   預設檔名、副檔名、交付解析度推導、建議碼率、驗證、以及送出時要交給
   主程序的參數。

   【為什麼獨立成一支】
   這些規則原本住在 subio.js 的 showExportVideoDialog() 裡（415 行的閉包）。
   `draft` 是閉包變數，模組外完全取不到，於是：
     - 唯一的測試途徑是啟 jsdom、mock 六個模組、再戳 DOM；
     - 要以程式送出一份交付時，只能照著送出迴圈把參數重抄一份。
   規則與 DOM 綁死＝沒有接縫。這支模組就是那個接縫。

   【鐵律】
   - **零 DOM、零 I/O；import 只准 `shared/` 底下的零相依純模組。**
     需要的東西一律由呼叫端傳進來（專案名、fps、專案畫布尺寸…）。
     這是它能被直接測試的唯一原因，不要為了方便而 import State 或 Media。
     ── v6.1.5 之前這裡寫的是「零 import」。那是用來代替真正想守的東西
        （沒有副作用、不必起 DOM 就能測）的一個近似；交付解析度的規則要與
        主行程共用時就得放寬。放寬到 `shared/`【不會】動搖那個目的，
        因為那些模組本身也不准 require 任何東西（見 shared/README.md）。
   - 磁碟上的同名檔案檢查**不在這裡**——那是 I/O，由交付提交 module 擁有。
     這裡只做純規則的驗證（缺目錄／缺檔名／同一目錄內重複檔名）。
   - 自訂交付解析度的寬度必須是偶數（H.264 要求），推導公式只有 deliveryResolution()
     一份。MOD-FHD 的固定規格則由 shared/delivery-formats.cjs 提供。
============================================================================== */
import { normalizeDeliveryFrameRate } from '../shared/delivery-frame-rate.cjs';
import { normalizeMp3Kbps, getDeliveryFormatPreset, getDeliveryFormatOption, isAudioDeliveryFormat, normalizeDeliveryPresetAudio, deliveryPresetAudioProblem, bdVideoMode, availableBdVideoModes, XDCAM_VIDEO_MODES, xdcamVideoMode } from '../shared/delivery-formats.cjs';
import { deliveryResolution, suggestKbps, deriveDeliverySpec, normalizeTargetHeight, validCustomDeliverySize } from '../shared/delivery-resolution.cjs';
import { supportsDeliveryChapters } from '../shared/delivery-chapters.cjs';

/** 交付格式對應的副檔名；未知格式一律當 MP4。 */
export function extensionFor(format) {
  return getDeliveryFormatOption(format)?.extension || '.mp4';
}

/** 分段匯出時在副檔名前補上補零序號（如 `_01`、`_02`）。 */
export function formatSplitDeliveryName(baseName, segmentNumber, totalSegments = 1) {
  const raw = String(baseName || '').trim();
  if (!raw) return '';
  const digits = Math.max(2, String(Math.max(1, Math.trunc(Number(totalSegments) || 1))).length);
  const tag = `_${String(Math.max(1, Math.trunc(Number(segmentNumber) || 1))).padStart(digits, '0')}`;
  const dot = raw.lastIndexOf('.');
  return dot > 0 ? `${raw.slice(0, dot)}${tag}${raw.slice(dot)}` : `${raw}${tag}`;
}

/* 專案代號：檔名慣例是 `ST_<代號>_<fps>fps…`，而素材檔名常常已經帶了
   `ST_` 或 `V_` 前綴，取第二段才是真正的代號。 */
export function projectTagFrom(mediaName) {
  const raw = (mediaName ? String(mediaName).replace(/\.[^.]+$/, '') : 'sequence').split('_');
  if ((raw[0] === 'V' || raw[0] === 'ST') && raw.length > 1) return raw[1];
  return raw[0];
}

/* 聲道編組寫進檔名的邏輯：
   若全為 Mono，顯示 NCH-Mono（例：`_8CH-Mono`）。
   否則優先使用設定的使用者自訂名稱（並移除點、減號與空白，如 `2.0-ME` → `20ME`）；若無名稱則依 layout 給預設：Stereo→20FM、5.1→51FM。
   多條輸出 stream 以 + 相連（例：`_51FM+20ME`）。 */
function audioTagFrom(audioPlan) {
  const streams = audioPlan?.streams || audioPlan?.groups;
  if (!Array.isArray(streams) || streams.length === 0) return '';
  if (streams.every(g => g.layout === 'mono')) {
    return `_${streams.length}CH-Mono`;
  }
  const parts = streams.map(g => {
    let raw = '';
    if (g.name && g.name.trim()) raw = g.name.trim();
    else if (g.layout === 'stereo' || g.layout === 'stereoLtRt' || g.layout === 'stereoFrom51' || g.layout === 'stereoFrom71' || g.layout === 'stereoFrom21') raw = '20FM';
    else if (g.layout === '2.1') raw = '21FM';
    else if (g.layout === '5.1' || g.layout === 'surround51From71') raw = '51FM';
    else if (g.layout === '7.1') raw = '71FM';
    else if (g.layout === 'mono') raw = '10FM';
    else raw = String(g.layout || '20') + 'FM';
    return raw.replace(/[.\-\s<>:"/\\|?*]/g, '');
  });
  return '_' + parts.join('+');
}

function cleanWavGroupTag(stream, index = 0) {
  const tagSource = (stream?.name && stream.name.trim()) || stream?.role || stream?.layout || `G${index + 1}`;
  return String(tagSource).replace(/[.\-\s<>:"/\\|?*]/g, '') || `G${index + 1}`;
}

function appendTagBeforeExtension(baseName, tag) {
  const dot = baseName.lastIndexOf('.');
  if (dot > 0) return `${baseName.slice(0, dot)}_${tag}${baseName.slice(dot)}`;
  return `${baseName}_${tag}`;
}

/** 將單一群組名稱清理為合法檔名尾碼（WAV 依群組拆檔用）。 */
export function wavGroupFileName(baseName, stream, index = 0) {
  const raw = String(baseName || '').trim();
  if (!raw) return '';
  return appendTagBeforeExtension(raw, cleanWavGroupTag(stream, index));
}

/** 展開同一列 WAV 依群組拆檔的全部檔名；若多組同名（如兩支檔案皆為 2.0FM-英語）自動補 _1、_2 避免互蓋。 */
export function wavPerGroupFileNames(baseName, splitStreams) {
  const raw = String(baseName || '').trim();
  const list = Array.isArray(splitStreams) ? splitStreams : [];
  if (!raw) return list.map(() => '');
  const baseTags = list.map((stream, idx) => cleanWavGroupTag(stream, idx));
  const counts = new Map();
  for (const tag of baseTags) {
    const key = tag.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const reserved = new Set(
    baseTags.filter(tag => (counts.get(tag.toLowerCase()) || 0) === 1).map(tag => tag.toLowerCase()),
  );
  const seqByKey = new Map();
  return baseTags.map(tag => {
    const key = tag.toLowerCase();
    if ((counts.get(key) || 0) <= 1) return appendTagBeforeExtension(raw, tag);
    let seq = (seqByKey.get(key) || 0) + 1;
    let candidate = `${tag}_${seq}`;
    while (reserved.has(candidate.toLowerCase())) {
      seq++;
      candidate = `${tag}_${seq}`;
    }
    seqByKey.set(key, seq);
    reserved.add(candidate.toLowerCase());
    return appendTagBeforeExtension(raw, candidate);
  });
}

function wavPerGroupStreams(row) {
  if (row?.format !== 'wav' || row?.audioPlan?.wavPackagingMode !== 'perGroup') return null;
  const streams = Array.isArray(row?.audioPlan?.streams) ? row.audioPlan.streams : [];
  return streams.length > 1 ? streams : null;
}

/** 一列交付的預設檔名。純函式：同樣的輸入永遠得到同樣的名字。 */
export function defaultDeliveryName({ projectTag, fps, scan, format, targetW, targetH, audioPlan, burnTimecode }) {
  const ext = extensionFor(format);
  const preset = getDeliveryFormatPreset(format);
  const audioOnly = isAudioDeliveryFormat(format);
  const tcTag = burnTimecode && !audioOnly ? '_TC' : '';
  if (preset) {
    const mode = format === 'bd-iso'
      ? bdVideoMode(fps) || preset
      : format === 'xdcam-hd50'
        ? xdcamVideoMode(fps, scan) || preset
        : preset;
    const audioTag = format === 'xdcam-hd50' ? audioTagFrom(audioPlan) : '';
    return `ST_${projectTag}_${preset.fileLabel || preset.label}_${mode.height}${mode.scan === 'interlaced' ? 'i' : 'p'}_${mode.fps}fps${audioTag}${tcTag}${ext}`;
  }
  let tag = '';
  if (!audioOnly && targetH > 0) tag = targetW > 0 ? `_${targetW}x${targetH}` : `_${targetH}p`;
  let audioTag = audioTagFrom(audioPlan);
  if (format === 'mp3') {
    const plan = normalizeDeliveryPresetAudio(format, audioPlan);
    audioTag = deliveryPresetAudioProblem(format, plan) ? '' : plan.streams[0].layout === 'mono' ? '_Mono' : '_Stereo';
  }
  return `ST_${projectTag}_${normalizeDeliveryFrameRate(fps)}fps${audioTag}${tag}${tcTag}${ext}`;
}

/* 交付規格派生、解析度與建議碼率的規則住在 `shared/delivery-resolution.cjs`——
   匯出佇列監控（另一個 BrowserWindow）與主行程也要用它來改已入列工作的解析度，
   而那兩邊都拿不到 renderer 的 ES 模組。

   ── import ＋ export 兩件事都要做 ──
   `export { x } from '…'` 只是轉出，【不會】建立本地綁定；而本檔內部
   （setTargetHeight／toJobs）也在呼叫這兩個函式。只寫 export 會讓那些呼叫變成
   未定義——所幸 eslint 的 no-undef 擋得下來，這正是那條規則存在的理由。 */
export { deliveryResolution, suggestKbps };

function joinPath(dir, name) {
  const raw = String(dir || '');
  if (!raw) return name;
  // renderer 不能 import node:path；依原生選擇器回傳的目錄格式保留平台分隔符。
  // Windows dialog 回傳反斜線，macOS/Linux 回傳斜線。固定補 `\\` 會把
  // `/Users/.../output` 組成未獲 fileAuthority 授權的 `output\\file.mp4`。
  const separator = raw.includes('\\') ? '\\' : '/';
  const base = raw.replace(/[/\\]+$/, '');
  return (base || separator) + (base ? separator : '') + name;
}

function newRow({ audioOnly, defaultAudioLayout, canvasW, canvasH, outDir = '' }) {
  const defaultKbps = Math.max(8000, suggestKbps(deliveryResolution({ canvasW, canvasH, targetH: 0 })));
  return {
    format: audioOnly ? 'wav' : 'h264',
    kbps: defaultKbps,
    targetH: 0,
    targetFps: 0,
    burnTimecode: false,
    chapterNotes: false,
    audioPlan: JSON.parse(JSON.stringify(defaultAudioLayout || {})),
    customName: '',
    outDir,
  };
}

function applyFormatPreset(row, projectFps) {
  const preset = getDeliveryFormatPreset(row.format);
  if (preset) delete row.targetW;
  if (row.format !== 'xdcam-hd50') delete row.targetScan;
  if (preset) {
    const mode = row.format === 'bd-iso'
      ? availableBdVideoModes(projectFps).find(item => item.fps === row.targetFps) || availableBdVideoModes(projectFps)[0]
      : row.format === 'xdcam-hd50'
        ? xdcamVideoMode(row.targetFps, row.targetScan) || XDCAM_VIDEO_MODES[0]
        : preset;
    if (!mode) throw new Error('專案 FPS 超出 BD-ISO 支援的影格率');
    row.targetH = mode.height;
    row.targetFps = mode.fps;
    if (row.format === 'xdcam-hd50') row.targetScan = mode.scan;
    row.kbps = preset.videoKbps;
    row.audioPlan = normalizeDeliveryPresetAudio(row.format, row.audioPlan);
  } else if (row.targetW == null) row.targetH = normalizeTargetHeight(row.targetH);
}

function invalidCustomSize(row) {
  return !isAudioDeliveryFormat(row.format) && row.targetW != null && !validCustomDeliverySize(row.targetW, row.targetH);
}

const customSizeError = '自訂寬度與高度請輸入 16 至 8192 的偶數，總像素最多為 8192 × 4320。';

/**
 * 建立一份交付清單。
 *
 * @param {object} o
 * @param {string} o.projectTag        檔名用的專案代號（見 projectTagFrom）
 * @param {number} o.fps               專案 fps
 * @param {number} o.canvasW           專案畫布寬
 * @param {number} o.canvasH           專案畫布高
 * @param {boolean} o.audioOnly        序列內沒有影像時預設使用 WAV
 * @param {object} o.defaultAudioLayout 新列的預設輸出編組
 * @param {boolean} o.desktop          桌面版才需要輸出目錄
 * @param {Array}  [o.initial]         既有的列（從音軌設定視窗折返時帶回來）
 */
export function createDeliveryList({
  projectTag, fps, canvasW, canvasH,
  audioOnly = false, defaultAudioLayout = {}, desktop = true, initial = null,
  splitMode = 'full', segmentCount = 1,
}) {
  const VALID_SPLIT_MODES = new Set(['full', 'clips', 'gaps']);
  let currentSplitMode = VALID_SPLIT_MODES.has(splitMode) ? splitMode : 'full';
  let currentSegmentCount = Math.max(0, Math.trunc(Number(segmentCount) || 0));
  // A row is editable only through this module's methods. Audio plans contain
  // nested arrays, so a shallow copy would still let a dialog bypass presets.
  const copyRow = row => {
    const copy = structuredClone(row);
    delete copy.chapterStyled; delete copy.customStyles;
    return copy;
  };
  const rows = Array.isArray(initial) && initial.length
    ? initial.map(copyRow)
    : [newRow({ audioOnly, defaultAudioLayout, canvasW, canvasH })];

  const nameFor = r => defaultDeliveryName({
    projectTag, fps: isAudioDeliveryFormat(r.format) ? fps : normalizeDeliveryFrameRate(r.targetFps, fps || 25), scan: r.targetScan, format: r.format, targetW: r.targetW, targetH: r.targetH, audioPlan: r.audioPlan, burnTimecode: r.burnTimecode
  });

  /* 使用者沒有自己改過名字的列，要跟著格式／解析度／編組變動重新產生。
     改過的列只換副檔名，不能把使用者打的名字蓋掉。 */
  const refreshName = r => { if (!r.nameModified && !invalidCustomSize(r)) r.customName = nameFor(r); };

  const at = i => rows[i] || null;
  const rowRevisions = new WeakMap();

  const api = {
    rows() { return rows.map(copyRow); },
    count() { return rows.length; },
    get(i) { const r = at(i); return r ? copyRow(r) : null; },
    defaultNameFor(i) { const r = at(i); return r ? nameFor(r) : ''; },
    splitMode() { return currentSplitMode; },
    segmentCount() { return currentSplitMode === 'full' ? 1 : currentSegmentCount; },
    setSplitMode(mode, count) {
      currentSplitMode = VALID_SPLIT_MODES.has(mode) ? mode : 'full';
      if (count !== undefined) currentSegmentCount = Math.max(0, Math.trunc(Number(count) || 0));
    },

    /** Receipt ownership follows the actual row and captured fields, never a shifted index. */
    captureSubmissionRows() {
      const originals = rows.slice();
      const snapshots = originals.map(copyRow);
      const revisions = originals.map(row => rowRevisions.get(row) || 0);
      const currentIndex = index => {
        if (!Number.isInteger(index) || index < 0 || index >= originals.length) return -1;
        const current = rows.indexOf(originals[index]);
        return current >= 0 && (rowRevisions.get(rows[current]) || 0) === revisions[index]
          && JSON.stringify(rows[current]) === JSON.stringify(snapshots[index]) ? current : -1;
      };
      return Object.freeze({
        rows: snapshots.map(copyRow),
        matches: index => currentIndex(index) >= 0,
        removeAccepted(index) {
          const current = currentIndex(index);
          if (current < 0) return false;
          rows.splice(current, 1); return true;
        },
      });
    },

    add() {
      const last = rows[rows.length - 1];
      const row = last
        ? { ...copyRow(last), customName: '', nameModified: false, outDir: last.outDir }
        : newRow({ audioOnly, defaultAudioLayout, canvasW, canvasH });
      applyFormatPreset(row, fps);
      rows.push(row);
      refreshName(row);
      return copyRow(row);
    },

    removeAt(i) { if (at(i)) rows.splice(i, 1); },

    duplicateAt(i) {
      const src = at(i);
      if (!src) return null;
      const copy = copyRow(src);
      if (copy.nameModified && copy.customName) {
        const ext = extensionFor(copy.format);
        const base = copy.customName.toLowerCase().endsWith(ext)
          ? copy.customName.slice(0, -ext.length)
          : copy.customName;
        copy.customName = `${base}_copy${ext}`;
      } else {
        copy.nameModified = false;
        refreshName(copy);
      }
      rows.splice(i + 1, 0, copy);
      return copyRow(copy);
    },

    applyOutDirToAll(dir) {
      const clean = dir || '';
      rows.forEach(row => {
        if (row.outDir !== clean) {
          row.outDir = clean;
          rowRevisions.set(row, (rowRevisions.get(row) || 0) + 1);
        }
      });
    },

    setFormat(i, format) {
      const r = at(i); if (!r) return;
      if (format === 'bd-iso' && !availableBdVideoModes(fps).length)
        throw new Error('專案 FPS 超出 BD-ISO 支援的影格率');
      const leavingPreset = r.format !== format && !!getDeliveryFormatPreset(r.format);
      if (r.format !== format && (format === 'bd-iso' || format === 'xdcam-hd50')) {
        r.targetFps = 0;
        delete r.targetScan;
      }
      r.format = format;
      applyFormatPreset(r, fps);
      // A fixed format's bitrate is not an editable H.264 preference. Drop it
      // even when passing through ProRes/WAV before returning to H.264.
      if (leavingPreset && !getDeliveryFormatPreset(format)) r.kbps = 0;
      if (format === 'h264' && !(r.kbps > 0) && !invalidCustomSize(r)) {
        r.kbps = suggestKbps(deliveryResolution({ canvasW, canvasH, targetW: r.targetW, targetH: r.targetH }));
      }
      if (!r.nameModified) refreshName(r);
      else if (r.customName) r.customName = r.customName.replace(/\.[a-zA-Z0-9]+$/, '') + extensionFor(format);
    },

    /* 換解析度時一併更新 H.264 的碼率——1080p 的碼率套在 720p 上是浪費，
       套在 4K 上則會糊掉（v4.32 使用者回報「輸出像 proxy」的成因）。 */
    setTargetHeight(i, h) {
      const r = at(i); if (!r) return;
      delete r.targetW;
      r.targetH = (r.format === 'bd-iso'
        ? bdVideoMode(r.targetFps)?.height
        : r.format === 'xdcam-hd50'
          ? xdcamVideoMode(r.targetFps, r.targetScan)?.height
          : getDeliveryFormatPreset(r.format)?.height) || normalizeTargetHeight(h);
      if (r.format === 'h264') {
        r.kbps = suggestKbps(deliveryResolution({ canvasW, canvasH, targetH: r.targetH, isWav: false }));
      }
      refreshName(r);
    },

    setCustomResolution(i, width, height) {
      const r = at(i);
      if (!r || isAudioDeliveryFormat(r.format) || getDeliveryFormatPreset(r.format)) return;
      if (r.targetW === width && r.targetH === height) return;
      // 留下未輸入的欄位，讓送出驗證指出問題；清空不代表切回專案畫布。
      r.targetW = Number.isFinite(width) ? width : '';
      r.targetH = Number.isFinite(height) ? height : '';
      if (invalidCustomSize(r)) return;
      if (r.format === 'h264') r.kbps = suggestKbps({ w: width, h: height });
      refreshName(r);
    },

    setTargetFps(i, value) {
      const r = at(i); if (!r) return;
      if (r.format === 'bd-iso') {
        const mode = bdVideoMode(value);
        if (!mode || !availableBdVideoModes(fps).includes(mode)) throw new Error('BD 輸出 FPS 不支援或低於專案 FPS');
        r.targetFps = mode.fps;
        r.targetH = mode.height;
      } else if (r.format === 'xdcam-hd50') {
        const mode = xdcamVideoMode(value);
        if (!mode) throw new Error('XDCAM HD 50 NTSC 不支援此影格率或掃描模式');
        r.targetFps = mode.fps;
        r.targetScan = mode.scan;
        r.targetH = mode.height;
      } else r.targetFps = getDeliveryFormatPreset(r.format)?.fps || normalizeDeliveryFrameRate(value, 0);
      refreshName(r);
    },

    setMp3Kbps(i, value) {
      const row = at(i);
      if (row?.format === 'mp3') row.mp3Kbps = normalizeMp3Kbps(value);
    },

    setKbps(i, kbps) {
      const r = at(i);
      if (!r) return;
      const preset = getDeliveryFormatPreset(r.format);
      r.kbps = preset ? preset.videoKbps : parseInt(kbps, 10) || 0;
    },
    setBurnTimecode(i, on) { 
      const r = at(i); 
      if (r) { 
        r.burnTimecode = !!on; 
        if (!r.nameModified) {
          refreshName(r); 
        } else {
          const ext = extensionFor(r.format);
          let base = r.customName;
          if (base.toLowerCase().endsWith(ext)) {
            base = base.slice(0, -ext.length);
          }
          if (on && !base.endsWith('_TC')) {
            r.customName = base + '_TC' + ext;
          } else if (!on && base.endsWith('_TC')) {
            r.customName = base.slice(0, -3) + ext;
          }
        }
      } 
    },
    setChapterOptions(i, options) {
      const r = at(i); if (!r) return;
      if (typeof options?.chapterNotes === 'boolean') r.chapterNotes = options.chapterNotes;
    },
    setSubtitleSelection(i, selection) {
      const r = at(i); if (!r) return;
      if (selection === 'none') r.subtitleSelection = 'none';
      else if (Array.isArray(selection)) {
        r.subtitleSelection = [...new Set(selection.map(Number).filter(n => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
      } else {
        delete r.subtitleSelection;
      }
    },
    setOutDir(i, dir) { const r = at(i); if (r) r.outDir = dir || ''; },

    setName(i, value) {
      const r = at(i); if (!r) return;
      let v = String(value == null ? '' : value).trim();
      const ext = extensionFor(r.format);
      if (v && !v.toLowerCase().endsWith(ext)) v += ext;
      r.customName = v;
      r.nameModified = (v !== nameFor(r));
    },

    /* 音軌設定視窗回來後套用：編組變了，沒改過名字的列要跟著換掉 `_51FM+20FM` 那一段。 */
    applyRow(i, next) {
      if (!at(i)) return;
      rows[i] = copyRow(next);
      applyFormatPreset(rows[i], fps);
      refreshName(rows[i]);
    },

    /**
     * 純規則驗證。回傳問題陣列（空＝可以送出）。
     * 每一筆帶 kind 供呼叫端決定要不要擋：`blocking` 才是不能送出。
     * 磁碟上是否已有同名檔案不在這裡——那是 I/O。
     */
    problems() {
      const out = [];
      if (rows.length === 0) {
        out.push({ kind: 'blocking', code: 'empty', index: -1, message: '清單不能為空' });
        return out;
      }
      if (currentSplitMode !== 'full' && currentSegmentCount <= 0) {
        out.push({ kind: 'blocking', code: 'empty-segments', index: -1, message: '目前範圍內沒有可分段匯出的片段！' });
        return out;
      }
      const sizeIndex = rows.findIndex(invalidCustomSize);
      if (sizeIndex !== -1) out.push({ kind: 'blocking', code: 'custom-size', index: sizeIndex,
        message: `第 ${sizeIndex + 1} 列：${customSizeError}` });
      if (desktop) {
        const i = rows.findIndex(r => !r.outDir);
        if (i !== -1) out.push({ kind: 'blocking', code: 'missing-dir', index: i, message: `錯誤：第 ${i + 1} 列缺少輸出目錄！` });
      }
      const n = rows.findIndex(r => !r.customName);
      if (n !== -1) out.push({ kind: 'blocking', code: 'missing-name', index: n, message: `錯誤：第 ${n + 1} 列缺少檔名！` });
      rows.forEach((r, index) => {
        const message = deliveryPresetAudioProblem(r.format, r.audioPlan);
        if (message) out.push({ kind: 'blocking', code: 'preset-audio', index, message: `第 ${index + 1} 列：${message}` });
      });

      if (desktop) {
        /* 比對的是「目錄＋檔名」而不是單純檔名——同名但不同目錄是合法的。
           訊息要講清楚是「同一目錄內」重複，否則使用者會以為不同資料夾也不准同名。 */
        const paths = api.outPaths().map(output => output.path.toLowerCase());
        if (new Set(paths).size !== paths.length) {
          out.push({
            kind: 'blocking', code: 'duplicate-path', index: -1,
            message: '錯誤：交付清單在同一目錄內，有重複的檔名！',
            submitMessage: '錯誤：交付清單在同一目錄內，有重複的檔名！比較後面的序列會覆蓋掉前面的，請修改檔名再送出。',
          });
        }
      }
      return out;
    },

    /** 每一列的成品輸出路徑（供 I/O 層檢查覆寫；分段模式與 WAV 依群組拆檔會展開全部實際檔名）。 */
    outPaths() {
      const expandRow = (r, rowIndex, baseName, extra = {}) => {
        const splitStreams = wavPerGroupStreams(r);
        if (!splitStreams) {
          return [{ dir: r.outDir, name: baseName, path: joinPath(r.outDir, baseName), ...extra }];
        }
        const groupNames = wavPerGroupFileNames(baseName, splitStreams);
        return splitStreams.map((stream, groupIndex) => {
          const name = groupNames[groupIndex] || '';
          return { dir: r.outDir, name, path: joinPath(r.outDir, name), rowIndex, groupIndex, ...extra };
        });
      };
      if (currentSplitMode === 'full') {
        return rows.flatMap((r, rowIndex) => {
          const items = expandRow(r, rowIndex, r.customName);
          return wavPerGroupStreams(r)
            ? items.map((item, subIndex) => ({ ...item, segmentIndex: subIndex }))
            : items;
        });
      }
      const out = [];
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
        const r = rows[rowIndex];
        let subIndex = 0;
        for (let segIdx = 0; segIdx < currentSegmentCount; segIdx++) {
          const name = r.customName ? formatSplitDeliveryName(r.customName, segIdx + 1, currentSegmentCount) : '';
          for (const item of expandRow(r, rowIndex, name, { rowIndex })) {
            out.push({ ...item, segmentIndex: subIndex++ });
          }
        }
      }
      return out;
    },

    /**
     * 把清單轉成要交給主程序的匯出工作陣列。
     */
    toJobs({ clips, videoTracks, duration, assText, subtitleTracks, subtitlesForRow, timelineStartTimecode, timecodeForFps, composeAudioPlan, compiledAudioPlan, chaptersForRow, outputNameForRow }) {
      return rows.flatMap((r, rowIndex) => {
        if (invalidCustomSize(r)) throw new Error(customSizeError);
        const audioDelivery = isAudioDeliveryFormat(r.format);
        const preset = getDeliveryFormatPreset(r.format);
        // FPS-SYNC：固定格式以規格的 FPS 換算 TC，專案時間軸的秒數不變。
        const outputFps = (preset && r.format !== 'bd-iso' && r.format !== 'xdcam-hd50' ? preset.fps : null)
          || normalizeDeliveryFrameRate(audioDelivery ? fps : r.targetFps, normalizeDeliveryFrameRate(fps));
        const startTimecode = timecodeForFps ? timecodeForFps(outputFps) : timelineStartTimecode;
        const spec = deriveDeliverySpec({
          format: r.format, preset, canvasW, canvasH, targetW: audioDelivery ? undefined : r.targetW, targetH: audioDelivery ? 0 : r.targetH, projectFps: fps,
          bdMode: r.format === 'bd-iso' ? bdVideoMode(outputFps) : null,
          xdcamMode: r.format === 'xdcam-hd50' ? xdcamVideoMode(outputFps, r.targetScan) : null,
          fps: outputFps, videoKbps: r.kbps,
          burnTimecode: r.burnTimecode, timecodeStart: startTimecode,
        });
        const fullAudioPlan = normalizeDeliveryPresetAudio(r.format,
          composeAudioPlan ? composeAudioPlan(compiledAudioPlan, r) : compiledAudioPlan);
        const audioProblem = deliveryPresetAudioProblem(r.format, fullAudioPlan);
        if (audioProblem) throw new Error(audioProblem);
        const finalName = typeof outputNameForRow === 'function' ? outputNameForRow(r, rowIndex) : r.customName;
        const rowSubtitles = typeof subtitlesForRow === 'function' ? subtitlesForRow(r, spec.fps) : null;
        const jobSubtitleTracks = Array.isArray(rowSubtitles?.subtitleTracks)
          ? rowSubtitles.subtitleTracks.slice()
          : (Array.isArray(subtitleTracks) ? subtitleTracks.slice() : []);
        const jobAssText = rowSubtitles ? rowSubtitles.assText : assText;

        const splitStreams = wavPerGroupStreams(r);
        if (splitStreams && fullAudioPlan) {
          const busesById = new Map((fullAudioPlan.buses || []).map(b => [String(b.id), b]));
          const groupNames = wavPerGroupFileNames(finalName, splitStreams);
          return splitStreams.map((stream, groupIndex) => {
            const seen = new Set();
            const groupBuses = (stream.busIds || [])
              .map(id => String(id))
              .filter(id => id && busesById.has(id) && !seen.has(id) && (seen.add(id), true))
              .map(id => structuredClone(busesById.get(id)));
            const groupPlan = {
              ...structuredClone(fullAudioPlan),
              buses: groupBuses,
              streams: [structuredClone(stream)],
              wavPackagingMode: 'single',
            };
            const groupName = groupNames[groupIndex];
            return {
              clips, videoTracks,
              width: spec.width, height: spec.height,
              canvasW, canvasH, targetH: spec.targetH,
              subtitleTracks: [],
              fps: spec.fps,
              assText: null,
              format: r.format,
              duration,
              videoKbps: spec.videoKbps,
              audioPlan: groupPlan,
              timecodeWatermark: null,
              chapters: [],
              timelineStartTimecode: startTimecode,
              defaultName: groupName,
              outPath: joinPath(r.outDir, groupName),
              _deliveryRowIndex: rowIndex,
            };
          });
        }

        return [{
          clips, videoTracks,
          width: spec.width, height: spec.height,
          canvasW, canvasH, targetH: spec.targetH,
          ...(spec.targetW ? { targetW: spec.targetW } : {}),
          subtitleTracks: jobSubtitleTracks,
          fps: spec.fps,
          ...(r.format === 'bd-iso' ? { projectFps: normalizeDeliveryFrameRate(fps) } : {}),
          ...(r.format === 'xdcam-hd50' ? { scan: spec.scan } : {}),
          assText: jobAssText,
          ...(rowSubtitles?.assTiming ? { assTiming: rowSubtitles.assTiming } : {}),
          format: r.format,
          duration,
          videoKbps: spec.videoKbps,
          ...(r.format === 'mp3' ? { mp3Kbps: normalizeMp3Kbps(r.mp3Kbps) } : {}),
          audioPlan: fullAudioPlan,
          timecodeWatermark: spec.timecodeWatermark,
          chapters: supportsDeliveryChapters(r.format) && chaptersForRow ? chaptersForRow(r) : [],
          timelineStartTimecode: startTimecode,
          defaultName: finalName,
          outPath: joinPath(r.outDir, finalName),
          _deliveryRowIndex: rowIndex,
        }];
      });
    },
  };

  // A later edit owns a new draft even when its fields subsequently return to
  // the captured values. No-op blur/change events do not revoke ownership.
  for (const method of ['setFormat', 'setTargetHeight', 'setCustomResolution', 'setTargetFps', 'setKbps', 'setMp3Kbps', 'setBurnTimecode', 'setChapterOptions', 'setSubtitleSelection', 'setOutDir', 'setName']) {
    const mutate = api[method];
    api[method] = (index, ...args) => {
      const row = at(index), before = row ? JSON.stringify(row) : null;
      const result = mutate(index, ...args);
      if (row && JSON.stringify(row) !== before) rowRevisions.set(row, (rowRevisions.get(row) || 0) + 1);
      return result;
    };
  }

  // 初始列可能是空名字（新建或從音軌視窗折返）→ 補上預設名
  rows.forEach(r => { applyFormatPreset(r, fps); refreshName(r); });
  return api;
}
