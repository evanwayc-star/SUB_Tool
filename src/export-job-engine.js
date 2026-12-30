/* ==============================================================================
   SUB Tool — Export Job & Safety Engine ("src/export-job-engine.js")
   ==============================================================================
   深層匯出作業規劃、檔案路徑安全與能力檢查引擎 (Export Job Engine)。
   負責匯出檔名淨化、平台視訊匯出能力判定與交付音訊規格合成：
   1. 樣式與檔案匯出路徑安全淨化 (sanitizeFolderSegment / sanitizeFileNameSegment / presetExportRelativePath)
   2. 桌面版能力檢查與命令執行 (videoExportCapability / runVideoExportCommand / WEB_VIDEO_EXPORT_MESSAGE)
   3. 交付列音訊規格合成與 WAV 萃取判定 (MAX_DELIVERY_AUDIO_BUSES / createDeliveryAudioSpec / composeDeliveryAudioPlan / resizeDeliveryAudioBuses / ensureDeliveryAudioExportDefaults / applyDeliveryAudioSpec)
   ============================================================================== */

import audioGroups from '../shared/audio-groups.cjs';

const { defaultDeliveryAudioStreams } = audioGroups;
const FORBIDDEN_CHARS = /[<>:"/\\|?*]/g;

/**
 * 淨化資料夾/分組名稱段落（去除禁用字元，將純點 `.` 或 `..` 替換為底線）。
 */
export function sanitizeFolderSegment(name) {
  return String(name || '').replace(FORBIDDEN_CHARS, '_').replace(/^\.+$/, '_');
}

/**
 * 淨化檔案名稱段落（去除禁用字元）。
 */
export function sanitizeFileNameSegment(name) {
  return String(name || '').replace(FORBIDDEN_CHARS, '_');
}

/**
 * 產生樣式匯出時的相對路徑字串 (`分組/樣式名稱.json`)。
 */
export function presetExportRelativePath(preset) {
  const safeGroup = sanitizeFolderSegment(preset?.group || '');
  const folder = safeGroup ? `${safeGroup}/` : '';
  const safeName = sanitizeFileNameSegment(preset?.name || '');
  return `${folder}${safeName}.json`;
}

// 名稱先由各領域淨化；此處只避免同一批次互相覆寫，不探測或改變磁碟上
// 既有檔案的覆寫行為。先保留原始名稱及資料夾前綴，避免新序號搶走別份名稱，
// 也避免 A.json 檔案擋住另一份 A.json/樣式.json 的資料夾。
export function allocateExportFileNames(files) {
  const key = name => name.replace(/\\/g, '/').toLowerCase();
  const reserved = new Set(files.map(file => key(file.name)));
  const directories = new Set();
  for (const name of reserved) {
    const parts = name.split('/');
    while (parts.length > 1) { parts.pop(); directories.add(parts.join('/')); }
  }
  const used = new Set();
  return files.map(file => {
    let name = file.name;
    if (used.has(key(name)) || directories.has(key(name))) {
      const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
      const dot = name.lastIndexOf('.');
      const extension = dot > slash + 1 ? name.slice(dot) : '';
      const stem = extension ? name.slice(0, dot) : name;
      let number = 2;
      do { name = `${stem} (${number++})${extension}`; }
      while (used.has(key(name)) || reserved.has(key(name)) || directories.has(key(name)));
    }
    used.add(key(name));
    return { ...file, name };
  });
}

export const WEB_VIDEO_EXPORT_MESSAGE = '影片、WAV 與 MP3 交付請使用 Electron 桌面版';

/**
 * 檢查當前平台是否具備視訊交付匯出能力。
 */
export function videoExportCapability(isDesktop) {
  return isDesktop
    ? Object.freeze({ supported: true, message: '' })
    : Object.freeze({ supported: false, message: WEB_VIDEO_EXPORT_MESSAGE });
}

/**
 * 執行開啟視訊匯出對話框之命令。
 */
export async function runVideoExportCommand({
  isDesktop,
  openExport,
  notify = () => {},
  reportError = () => {},
} = {}) {
  const capability = videoExportCapability(isDesktop);
  if (!capability.supported) {
    notify(capability.message);
    return false;
  }
  try {
    if (typeof openExport === 'function') {
      await openExport();
    }
    return true;
  } catch (error) {
    reportError(error);
    return false;
  }
}

export const MAX_DELIVERY_AUDIO_BUSES = 1024;

function clone(value) {
  return value == null ? value : structuredClone(value);
}

/**
 * 建立交付列音訊規格草稿。
 */
export function createDeliveryAudioSpec(projectAudio, deliveryRecord = {}) {
  const availableBuses = Array.isArray(projectAudio?.buses) ? projectAudio.buses : [];
  const availableById = new Map(availableBuses.map(bus => [String(bus?.id), bus]));
  const savedBuses = Array.isArray(deliveryRecord?.audioBuses) ? deliveryRecord.audioBuses : null;
  const buses = savedBuses
    ? savedBuses.filter(bus => availableById.has(String(bus?.id))).map(bus => ({ ...availableById.get(String(bus.id)), ...bus }))
    : availableBuses;
  const streams = Array.isArray(deliveryRecord?.audioPlan?.streams)
    ? deliveryRecord.audioPlan.streams
    : defaultDeliveryAudioStreams(projectAudio?.exportLayout?.streams);
  const spec = { buses: clone(buses), streams: clone(streams), availableBuses: clone(availableBuses) };
  if (Array.isArray(deliveryRecord?.wavBusIds)) spec.wavBusIds = clone(deliveryRecord.wavBusIds);
  if (deliveryRecord?.audioPlan?.proresAudioMode === 'discrete') spec.proresAudioMode = 'discrete';
  if (deliveryRecord?.audioPlan?.wavPackagingMode === 'perGroup') spec.wavPackagingMode = 'perGroup';
  return spec;
}

/**
 * 將編譯後的音訊計畫與特定交付列設定進行合成。
 */
export function composeDeliveryAudioPlan(compiledPlan, deliveryRecord = {}) {
  if (!compiledPlan) return null;
  const finalPlan = clone(compiledPlan);
  const savedBuses = deliveryRecord?.audioBuses;
  if (Array.isArray(savedBuses)) {
    const inputsById = new Map(finalPlan.buses.map(bus => [String(bus.id), bus.inputs]));
    const unknownIds = savedBuses
      .map(bus => String(bus?.id || ''))
      .filter(id => id && !inputsById.has(id));
    if (unknownIds.length) {
      throw new Error(`交付音訊設定引用不存在的專案音軌：${unknownIds.join(', ')}`);
    }
    finalPlan.buses = savedBuses.map(bus => ({
      ...clone(bus),
      inputs: clone(inputsById.get(String(bus?.id)) || []),
    }));
  }
  if (Array.isArray(deliveryRecord?.audioPlan?.streams)) {
    finalPlan.streams = clone(deliveryRecord.audioPlan.streams);
  }
  if (deliveryRecord?.audioPlan?.proresAudioMode === 'discrete') {
    finalPlan.proresAudioMode = 'discrete';
  }
  if (deliveryRecord?.audioPlan?.wavPackagingMode === 'perGroup') {
    finalPlan.wavPackagingMode = 'perGroup';
  }
  const effectiveWavBusIds = Array.isArray(deliveryRecord?.wavBusIds)
    ? deliveryRecord.wavBusIds
    : (!Array.isArray(deliveryRecord?.audioBuses)
      && Array.isArray(deliveryRecord?.audioPlan?.streams)
      && deliveryRecord.audioPlan.streams.length
        ? deliveryRecord.audioPlan.streams.flatMap(stream => Array.isArray(stream?.busIds) ? stream.busIds : [])
        : null);
  if (deliveryRecord?.format === 'wav' && Array.isArray(effectiveWavBusIds) && effectiveWavBusIds.length) {
    const busesById = new Map(finalPlan.buses.map(bus => [String(bus.id), bus]));
    const seen = new Set();
    const filteredBuses = effectiveWavBusIds
      .map(id => String(id))
      .filter(id => id && !seen.has(id) && (seen.add(id), true))
      .map(id => busesById.get(id))
      .filter(Boolean);
    if (filteredBuses.length) finalPlan.buses = filteredBuses;
  }
  return finalPlan;
}

function _nextDeliveryId(prefix, values) {
  const used = new Set(values.map(value => String(value?.id || value)));
  let index = 1;
  let id = `${prefix}${index}`;
  while (used.has(id)) id = `${prefix}${++index}`;
  return id;
}

export function resizeDeliveryAudioBuses(spec, rawCount) {
  const next = clone(spec || { buses: [], streams: [] });
  next.buses = Array.isArray(next.buses) ? next.buses : [];
  next.streams = Array.isArray(next.streams) ? next.streams : [];
  next.availableBuses = Array.isArray(next.availableBuses) ? next.availableBuses : [];
  const availableById = new Map(next.availableBuses.map(bus => [String(bus?.id), bus]));
  next.buses = next.buses.filter(bus => availableById.has(String(bus?.id)));
  const count = Math.max(0, Math.min(MAX_DELIVERY_AUDIO_BUSES, availableById.size, Math.floor(Number(rawCount) || 0)));
  if (count < next.buses.length) {
    next.buses = next.buses.slice(0, count);
    const available = new Set(next.buses.map(bus => String(bus.id)));
    next.streams = next.streams
      .map(stream => ({ ...stream, busIds: (Array.isArray(stream?.busIds) ? stream.busIds : []).filter(id => available.has(String(id))) }))
      .filter((stream, index) => stream.busIds.length || index === 0);
  }
  while (next.buses.length < count) {
    const existing = new Set(next.buses.map(bus => String(bus.id)));
    const available = next.availableBuses.find(bus => !existing.has(String(bus?.id)));
    if (!available) break;
    next.buses.push(clone(available));
  }
  return next;
}

export function ensureDeliveryAudioExportDefaults(spec, { appendMissing = true } = {}) {
  const next = clone(spec || { buses: [], streams: [] });
  next.buses = Array.isArray(next.buses) ? next.buses : [];
  next.streams = Array.isArray(next.streams) ? next.streams : [];
  if (!next.streams.length) {
    const used = [];
    next.streams = next.buses.map(bus => {
      const id = _nextDeliveryId('delivery-stream-', used);
      used.push({ id });
      return { id, layout: 'mono', busIds: [bus.id] };
    });
    return next;
  }
  if (appendMissing) {
    const assigned = new Set(next.streams.flatMap(stream => Array.isArray(stream?.busIds) ? stream.busIds.map(String) : []));
    for (const bus of next.buses) {
      if (!assigned.has(String(bus.id))) {
        const id = _nextDeliveryId('delivery-stream-', next.streams);
        next.streams.push({ id, layout: 'mono', busIds: [bus.id] });
        assigned.add(String(bus.id));
      }
    }
  }
  return next;
}

export function applyDeliveryAudioSpec(deliveryRecord = {}, spec = {}) {
  const next = clone(deliveryRecord) || {};
  next.audioBuses = clone(Array.isArray(spec.buses) ? spec.buses : []);
  next.audioPlan = {
    ...(clone(deliveryRecord?.audioPlan) || {}),
    streams: clone(Array.isArray(spec.streams) ? spec.streams : []),
  };
  if (spec.proresAudioMode === 'discrete') next.audioPlan.proresAudioMode = 'discrete';
  else delete next.audioPlan.proresAudioMode;
  if (spec.wavPackagingMode === 'perGroup') next.audioPlan.wavPackagingMode = 'perGroup';
  else delete next.audioPlan.wavPackagingMode;
  if (Array.isArray(spec.wavBusIds)) next.wavBusIds = clone(spec.wavBusIds);
  return next;
}

/**
 * 在原始環繞／2.1 與降混格式之間切換時，同步更新常見命名（例：5.1-FM ↔ 2.0-FM、7.1FM ↔ 5.1FM／2.0FM），
 * 若使用者填寫的是自訂名稱則原樣保留。
 */
export function renameStreamForDownmix(name, fromLayout, toLayout) {
  const raw = typeof name === 'string' ? name.trim() : '';
  const pairs = [
    ['5.1', 'stereoFrom51', /5\.1/g, /51/g, '2.0', '20', '2.0-FM'],
    ['stereoFrom51', '5.1', /2\.0/g, /20/g, '5.1', '51', '5.1-FM'],
    ['2.1', 'stereoFrom21', /2\.1/g, /21/g, '2.0', '20', '2.0-FM'],
    ['stereoFrom21', '2.1', /2\.0/g, /20/g, '2.1', '21', '2.1-FM'],
    ['7.1', 'stereoFrom71', /7\.1/g, /71/g, '2.0', '20', '2.0-FM'],
    ['stereoFrom71', '7.1', /2\.0/g, /20/g, '7.1', '71', '7.1-FM'],
    ['7.1', 'surround51From71', /7\.1/g, /71/g, '5.1', '51', '5.1-FM'],
    ['surround51From71', '7.1', /5\.1/g, /51/g, '7.1', '71', '7.1-FM'],
  ];
  for (const [from, to, reDot, reFlat, repDot, repFlat, fallback] of pairs) {
    if (fromLayout === from && toLayout === to) {
      if (!raw) return fallback;
      if (reDot.test(raw)) return raw.replace(reDot, repDot);
      if (reFlat.test(raw)) return raw.replace(reFlat, repFlat);
      return raw;
    }
  }
  return raw;
}

/**
 * 一鍵轉換交付列的指定來源格式至目標降混格式（或還原回原格式），保留完整原始 bus 對應。
 */
export function toggleDeliveryDownmix(audioSpec, fromLayout, toLayout, { wav = false } = {}) {
  const spec = clone(audioSpec || { buses: [], streams: [], availableBuses: [] });
  const expectedWidth = fromLayout === '2.1' || fromLayout === 'stereoFrom21' ? 3
    : fromLayout === '5.1' || fromLayout === 'stereoFrom51' ? 6
      : (fromLayout === '7.1' || fromLayout === 'stereoFrom71' || fromLayout === 'surround51From71') ? 8 : 0;
  if (!expectedWidth) return null;
  let changed = false;
  spec.streams = (Array.isArray(spec.streams) ? spec.streams : []).map(stream => {
    if (!stream || stream.layout !== fromLayout || !Array.isArray(stream.busIds) || stream.busIds.length !== expectedWidth) {
      return stream;
    }
    changed = true;
    const renamed = renameStreamForDownmix(stream.name, fromLayout, toLayout);
    return { ...stream, layout: toLayout, ...(renamed ? { name: renamed } : {}) };
  });
  if (!changed) return null;
  const available = Array.isArray(spec.availableBuses) && spec.availableBuses.length
    ? spec.availableBuses : (spec.buses || []);
  const byId = new Map(available.map(bus => [String(bus?.id), bus]));
  const seen = new Set();
  const selectedIds = spec.streams
    .flatMap(stream => Array.isArray(stream?.busIds) ? stream.busIds : [])
    .map(id => String(id))
    .filter(id => id && byId.has(id) && !seen.has(id) && (seen.add(id), true));
  spec.buses = selectedIds.map(id => clone(byId.get(id)));
  if (wav || Array.isArray(spec.wavBusIds)) spec.wavBusIds = selectedIds;
  return spec;
}

/**
 * 一鍵切換交付列的 5.1 串流為「5.1 → 2.0 降混」（或還原回 5.1），保留原始 6 軌 bus 對應。
 */
export function toggleDelivery51Downmix(audioSpec, toDownmix, { wav = false } = {}) {
  return toggleDeliveryDownmix(audioSpec, toDownmix ? '5.1' : 'stereoFrom51', toDownmix ? 'stereoFrom51' : '5.1', { wav });
}

export function isSingleDeliveryJobWavAudioOnly(job) {
  return job?.format === 'wav';
}

export const DELIVERY_SPLIT_MODES = Object.freeze(['full', 'clips', 'gaps']);

export function normalizeDeliverySplitMode(mode) {
  return DELIVERY_SPLIT_MODES.includes(mode) ? mode : 'full';
}

/**
 * 為分段匯出的輸出檔名加上補零序號（如 `ST_片名_24fps.mp4` -> `ST_片名_24fps_01.mp4`）。
 */
export function formatSplitDeliveryName(baseName, segmentNumber, totalSegments = 1) {
  const raw = String(baseName || '').trim();
  if (!raw) return '';
  const digits = Math.max(2, String(Math.max(1, Math.trunc(Number(totalSegments) || 1))).length);
  const tag = `_${String(Math.max(1, Math.trunc(Number(segmentNumber) || 1))).padStart(digits, '0')}`;
  const dot = raw.lastIndexOf('.');
  if (dot > 0) {
    return `${raw.slice(0, dot)}${tag}${raw.slice(dot)}`;
  }
  return `${raw}${tag}`;
}

const SLICE_EPS = 1e-6;

function _clipTimelineSpan(clip) {
  const inPt = Number(clip?.in) || 0;
  const outPt = Number(clip?.out) || 0;
  const speed = clip?.type === 'image' ? 1 : (Number(clip?.speed) > 0 ? Number(clip.speed) : 1);
  const len = Math.max(0, (outPt - inPt) / speed);
  const start = Math.max(0, Number(clip?.offset) || 0);
  return { start, end: start + len, len, speed };
}

function _audioInputTimelineSpan(inp) {
  const inPt = Number(inp?.trimStart) || 0;
  const outPt = Number(inp?.trimEnd) || 0;
  const speed = Number(inp?.speed) > 0 ? Number(inp.speed) : 1;
  const len = Math.max(0, (outPt - inPt) / speed);
  const start = Math.max(0, Number(inp?.offset) || 0);
  return { start, end: start + len, len, speed };
}

function _collectAudioPlacementIntervals(audioPlan, maxDur) {
  const buses = Array.isArray(audioPlan?.buses) ? audioPlan.buses : [];
  const seen = new Set();
  const out = [];
  for (const bus of buses) {
    for (const inp of (Array.isArray(bus?.inputs) ? bus.inputs : [])) {
      const { start, end } = _audioInputTimelineSpan(inp);
      const s = Math.max(0, start);
      const e = maxDur > 0 ? Math.min(maxDur, end) : end;
      if (e - s <= SLICE_EPS) continue;
      const key = `${inp.file || ''}|${s.toFixed(6)}|${e.toFixed(6)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ start: s, end: e, name: inp.file ? String(inp.file).replaceAll('\\', '/').split('/').pop() : '' });
    }
  }
  return out.sort((a, b) => (a.start - b.start) || (a.end - b.end));
}

/**
 * 依據匯出模式（`full` 整支合併 / `clips` 各片段獨立 / `gaps` 空白區塊當切割點）
 * 計算凍結專案快照的分段區間清單。
 */
export function planExportSegments(project, splitMode = 'full') {
  if (!project) return [];
  const mode = normalizeDeliverySplitMode(splitMode);
  const baseStart = Number(project.timelineStart) || 0;
  const totalDur = Math.max(0, Number(project.duration) || 0);

  if (mode === 'full') {
    if (totalDur <= 0) return [];
    return [Object.freeze({
      index: 0,
      localStart: 0,
      localEnd: totalDur,
      timelineStart: baseStart,
      timelineEnd: baseStart + totalDur,
      duration: totalDur,
    })];
  }

  const clips = Array.isArray(project.clips) ? project.clips : [];
  const visByVt = new Map((Array.isArray(project.videoTracks) ? project.videoTracks : []).map(t => [t.vt, t.visible !== false]));
  let activeClips = clips
    .map((clip, clipIndex) => ({ clip, clipIndex, ..._clipTimelineSpan(clip) }))
    .filter(item => item.len > SLICE_EPS && visByVt.get(item.clip.vtrack || 0) !== false);
  if (!activeClips.length && clips.length) {
    activeClips = clips
      .map((clip, clipIndex) => ({ clip, clipIndex, ..._clipTimelineSpan(clip) }))
      .filter(item => item.len > SLICE_EPS);
  }

  if (mode === 'clips') {
    if (activeClips.length) {
      const videoItems = activeClips.filter(item => item.clip.type !== 'image');
      const primaryItems = videoItems.length ? videoItems : activeClips;
      const sorted = primaryItems
        .map(item => ({
          ...item,
          s: Math.max(0, item.start),
          e: totalDur > 0 ? Math.min(totalDur, item.end) : item.end,
        }))
        .filter(item => item.e - item.s > SLICE_EPS)
        .sort((a, b) => (a.s - b.s) || ((a.clip.vtrack || 0) - (b.clip.vtrack || 0)) || (a.clipIndex - b.clipIndex));
      return sorted.map((item, idx) => Object.freeze({
        index: idx,
        localStart: item.s,
        localEnd: item.e,
        timelineStart: baseStart + item.s,
        timelineEnd: baseStart + item.e,
        duration: item.e - item.s,
        clipIndex: item.clipIndex,
        clipType: item.clip.type === 'image' ? 'image' : 'video',
        name: item.clip.name || '',
      }));
    }
    const audioSpans = _collectAudioPlacementIntervals(project.audioPlan, totalDur);
    return audioSpans.map((span, idx) => Object.freeze({
      index: idx,
      localStart: span.start,
      localEnd: span.end,
      timelineStart: baseStart + span.start,
      timelineEnd: baseStart + span.end,
      duration: span.end - span.start,
      name: span.name || '',
    }));
  }

  // mode === 'gaps'：將時間中有空白的區塊當作切割點（合併相接或重疊片段區間）
  const rawIntervals = activeClips.length
    ? activeClips.map(item => ({
        start: Math.max(0, item.start),
        end: totalDur > 0 ? Math.min(totalDur, item.end) : item.end,
      })).filter(it => it.end - it.start > SLICE_EPS)
    : _collectAudioPlacementIntervals(project.audioPlan, totalDur);

  if (!rawIntervals.length) return [];
  rawIntervals.sort((a, b) => (a.start - b.start) || (a.end - b.end));

  const fps = Number(project.fps) > 0 ? Number(project.fps) : 25;
  const gapTolerance = Math.min(1e-3, 0.25 / fps);
  const merged = [{ start: rawIntervals[0].start, end: rawIntervals[0].end }];
  for (let i = 1; i < rawIntervals.length; i++) {
    const cur = merged[merged.length - 1];
    const next = rawIntervals[i];
    if (next.start <= cur.end + gapTolerance) {
      if (next.end > cur.end) cur.end = next.end;
    } else {
      merged.push({ start: next.start, end: next.end });
    }
  }

  return merged.map((seg, idx) => Object.freeze({
    index: idx,
    localStart: seg.start,
    localEnd: seg.end,
    timelineStart: baseStart + seg.start,
    timelineEnd: baseStart + seg.end,
    duration: seg.end - seg.start,
  }));
}

function _sliceMediaWindow(item, localStart, localEnd, { startKey, endKey, isImage = false, roundFade = false }) {
  const startProp = Number(item[startKey]) || 0;
  const endProp = Number(item[endKey]) || 0;
  const speed = isImage ? 1 : (Number(item.speed) > 0 ? Number(item.speed) : 1);
  const reverse = !!item.reverse && !isImage;
  const itemDur = (endProp - startProp) / speed;
  const itemOffset = Number(item.offset) || 0;
  const itemEnd = itemOffset + itemDur;
  if (itemEnd <= localStart + SLICE_EPS || itemOffset >= localEnd - SLICE_EPS) return null;

  let newIn = startProp;
  let newOut = endProp;
  let newOffset = itemOffset - localStart;
  const frontCut = Math.max(0, -newOffset);
  if (frontCut > 0) {
    if (reverse) newOut -= frontCut * speed;
    else newIn += frontCut * speed;
    newOffset = 0;
  }
  const available = (localEnd - localStart) - newOffset;
  if ((newOut - newIn) / speed > available) {
    if (reverse) newIn = newOut - available * speed;
    else newOut = newIn + available * speed;
  }
  const finalDur = (newOut - newIn) / speed;
  if (finalDur <= SLICE_EPS) return null;

  const origFadeOffset = Math.max(0, Number(item.fadeSourceOffset) || 0);
  const origFadeLength = Number.isFinite(Number(item.fadeSourceLength)) && Number(item.fadeSourceLength) > 0
    ? Number(item.fadeSourceLength)
    : itemDur;
  const sourceOffset = origFadeOffset + frontCut;
  const backCut = origFadeLength - (sourceOffset + finalDur);
  const fadeInVal = Number(item.fadeIn) || 0;
  const fadeOutVal = Number(item.fadeOut) || 0;

  return {
    ...clone(item),
    [startKey]: roundFade ? +newIn.toFixed(6) : newIn,
    [endKey]: roundFade ? +newOut.toFixed(6) : newOut,
    offset: roundFade ? +newOffset.toFixed(6) : newOffset,
    fadeIn: sourceOffset < fadeInVal ? fadeInVal : 0,
    fadeOut: backCut < fadeOutVal ? fadeOutVal : 0,
    fadeSourceOffset: +sourceOffset.toFixed(6),
    fadeSourceLength: +origFadeLength.toFixed(6),
  };
}

function _videoPlacementSignature(clip) {
  return `${clip.path || ''}|${(Number(clip.offset) || 0).toFixed(4)}|${(Number(clip.in) || 0).toFixed(4)}|${(Number(clip.out) || 0).toFixed(4)}`;
}

function _audioPlacementSignature(inp) {
  return `${inp.file || ''}|${(Number(inp.offset) || 0).toFixed(4)}|${(Number(inp.trimStart) || 0).toFixed(4)}|${(Number(inp.trimEnd) || 0).toFixed(4)}`;
}

/**
 * 將已凍結的整份匯出快照裁切為單一分段快照（offset 相對該段歸零，保留精確 timelineStart 與音訊路由）。
 */
export function sliceFrozenSubmission(project, segment) {
  if (!project) return null;
  if (!segment) return clone(project);
  const localStart = Math.max(0, Number(segment.localStart) || 0);
  const localEnd = Math.max(localStart, Number(segment.localEnd) || 0);
  const hasClipFilter = Number.isInteger(segment.clipIndex);

  const rawClips = Array.isArray(project.clips) ? project.clips : [];
  const excludedVideoSigs = new Set();
  const candidateClips = rawClips.filter((clip, idx) => {
    if (!hasClipFilter) return true;
    if (idx === segment.clipIndex) return true;
    if (segment.clipType !== 'image' && clip.type === 'image') return true;
    if (clip.type !== 'image') excludedVideoSigs.add(_videoPlacementSignature(clip));
    return false;
  });

  const slicedClips = candidateClips
    .map(clip => _sliceMediaWindow(clip, localStart, localEnd, {
      startKey: 'in',
      endKey: 'out',
      isImage: clip.type === 'image',
      roundFade: false,
    }))
    .filter(Boolean);

  const vtSet = new Set(slicedClips.map(c => c.vtrack || 0));
  const videoTracks = (Array.isArray(project.videoTracks) ? project.videoTracks : [])
    .filter(t => vtSet.has(t.vt))
    .map(clone);

  let audioPlan = null;
  if (project.audioPlan) {
    audioPlan = clone(project.audioPlan);
    if (Array.isArray(audioPlan.buses)) {
      audioPlan.buses = audioPlan.buses.map(bus => ({
        ...bus,
        inputs: (Array.isArray(bus.inputs) ? bus.inputs : [])
          .filter(inp => !excludedVideoSigs.has(_audioPlacementSignature(inp)))
          .map(inp => _sliceMediaWindow(inp, localStart, localEnd, {
            startKey: 'trimStart',
            endKey: 'trimEnd',
            isImage: false,
            roundFade: true,
          }))
          .filter(Boolean),
      }));
    }
  }

  return {
    ...clone(project),
    clips: slicedClips,
    videoTracks,
    timelineStart: (Number(project.timelineStart) || 0) + localStart,
    duration: Math.max(0, localEnd - localStart),
    audioPlan,
    audioOnly: slicedClips.length === 0,
  };
}
