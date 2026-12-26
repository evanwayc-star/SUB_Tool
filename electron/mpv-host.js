'use strict';

/* ============================================================================
   SUB Tool — Windows mpv 原生宿主（electron/mpv-host.js）
   ============================================================================

   mpv 不是 renderer 裡的一個 <video>：它是一個 child process，透過 named pipe
   控制，並嵌在兩個透明 BrowserWindow（畫面宿主與 guide）之間。把這些生命週期
   狀態留在 main.js，會讓一般 IPC handler 不得不同時知道 process、socket、HWND、
   視窗層級、字幕暫存與水印重建的細節。

   本模組只管理那一個 Windows-native aggregate；main.js 保留授權檢查、IPC 通道與
   主視窗本身。所有 Electron／Node 副作用均由建構時注入，因此可用假 child、pipe、
   BrowserWindow 測 launch/replace/quit/guide lifecycle，不需要真的安裝 mpv。
============================================================================ */

const MPV_TIMECODE_RE = /^\d{1,6}:[0-5]\d:[0-5]\d[:;]\d{2,3}$/;
const MPV_BUFFERING_PROPERTIES = ['core-idle', 'paused-for-cache', 'seeking'];
const { StringDecoder } = require('node:string_decoder');
const { randomBytes } = require('node:crypto');
const { captureOutputDirectory, captureOutputAuthority, assertOutputAuthority } = require('./export-lease');
const { sourceClockTime, playerClockTime } = require('../shared/media-source-clock.cjs');
const { validProjectCanvas } = require('../shared/project-canvas.cjs');
const { buildMpvAudioMix } = require('./mpv-audio-mix');
const { normaliseMpvRect, normaliseMpvViewport, mpvWindowRegion } = require('./mpv-window-region');

const canonicalMpvPath = value => typeof value === 'string' ? value.replace(/\\/g, '/').toLowerCase() : null;
const isNetworkMediaPath = filePath => typeof filePath === 'string' && /^(\\\\|\/\/)/.test(filePath);
const isPartitionIndexedContainer = filePath => typeof filePath === 'string' && /\.mxf$/i.test(filePath);
// OP1a MXF 開啟時會自檔尾逆向逐一 seek 每個 partition 標頭；4MiB stream buffer
// 會把每次數 KB 的索引讀取放大 32 倍，在大型 NAS MXF 上累積數 GB 隨機讀取而逾時。
// MXF 改回 mpv 預設 128KiB，連續播放仍由 512MiB demuxer cache 與 30 秒預讀負責。
const streamBufferSizeForSource = filePath => isPartitionIndexedContainer(filePath) ? '128KiB' : '4MiB';
const demuxerMaxBytesForSource = filePath => isNetworkMediaPath(filePath) ? '512MiB' : '256MiB';
const fileLoadTimeoutMs = (filePath, { firstFrame = false } = {}) => {
  const base = firstFrame ? 15000 : 8000;
  // 網芳大型 MXF 在冷快取下逐一走訪數百至上千個 partition 仍需數秒磁碟尋道時間。
  if (isNetworkMediaPath(filePath) && isPartitionIndexedContainer(filePath)) return Math.max(base, 30000);
  return base;
};

function createMpvTemporaryFiles(fs, path, tmpDir, ensureTmp, rootAuthority) {
  const records = new Set();
  let root = rootAuthority || null;
  function check(record, fd) {
    assertOutputAuthority(record.authority, record.file, fs);
    const entry = fs.lstatSync(record.file, { bigint: true });
    const opened = fd == null ? entry : fs.fstatSync(fd, { bigint: true });
    if (!entry.isFile() || entry.isSymbolicLink() || !opened.isFile()
      || entry.dev !== record.dev || entry.ino !== record.ino
      || opened.dev !== record.dev || opened.ino !== record.ino) throw new Error('mpv 暫存檔身分已變更');
  }
  function create(extension) {
    ensureTmp?.();
    root ||= captureOutputDirectory(tmpDir, fs);
    const file = path.join(tmpDir, 'subtool-mpv-' + randomBytes(16).toString('hex') + '.' + extension);
    const authority = captureOutputAuthority(file, root, fs);
    const fd = fs.openSync(file, 'wx+');
    let record;
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      record = { file, authority, dev: stat.dev, ino: stat.ino, busy: false };
      records.add(record);
      check(record, fd);
    } finally { fs.closeSync(fd); }
    return record;
  }
  function write(record, content) {
    check(record);
    const fd = fs.openSync(record.file, 'r+');
    try { check(record, fd); fs.ftruncateSync(fd, 0); fs.writeFileSync(fd, content, 'utf8'); check(record, fd); }
    finally { fs.closeSync(fd); }
  }
  function stream(record) {
    check(record);
    const fd = fs.openSync(record.file, 'r+');
    try {
      check(record, fd);
      const result = fs.createWriteStream(record.file, { fd, autoClose: true });
      record.busy = true;
      result.once('close', () => { record.busy = false; });
      return result;
    } catch (error) { fs.closeSync(fd); throw error; }
  }
  function remove(record) {
    if (!record || record.busy || !records.has(record)) return false;
    try { check(record); fs.unlinkSync(record.file); records.delete(record); return true; }
    catch (error) {
      if (error.code === 'ENOENT') { records.delete(record); return true; }
      return false;
    }
  }
  function cleanup() { for (const record of records) remove(record); return records.size === 0; }
  function owns(record) { try { check(record); return true; } catch (error) { return false; } }
  return { create, write, stream, remove, cleanup, owns };
}

function isSafeGuideImageSrc(value) {
  if (typeof value !== 'string' || !value || value.length > 32768) return false;
  if (/[\u0000-\u001f\u007f<>]/.test(value)) return false;
  return /^subtool-local:\/\/resource\/[a-f0-9]{48}$/i.test(value)
    || /^file:\/\/\/[^\s"'<>]+$/i.test(value)
    || /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(value);
}

function unescapeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseLegacyImageGuideHtml(rawHtml) {
  if (typeof rawHtml !== 'string' || !rawHtml.includes('img-wrap')) return [];
  const items = [];
  const wrapRe = /<div\b([^>]*\bclass=["'][^"']*\bimg-wrap\b[^"']*["'][^>]*)>([\s\S]*?)<\/div>(?=\s*<div\b[^>]*\bimg-wrap\b|\s*$)/gi;
  let match;
  let seq = 0;
  while ((match = wrapRe.exec(rawHtml)) && items.length < 128) {
    const attrs = match[1] || '';
    const inner = match[2] || '';
    const classMatch = /\bclass=["']([^"']*)["']/i.exec(attrs);
    const classes = (classMatch?.[1] || '').split(/\s+/);
    const selected = classes.includes('selected');
    const idMatch = /\bdata-id=["']([^"']{1,256})["']/i.exec(attrs);
    const id = idMatch ? unescapeHtmlEntities(idMatch[1]) : `legacy-${++seq}`;
    const styleMatch = /\bstyle=["']([^"']*)["']/i.exec(attrs);
    const wrapStyle = styleMatch?.[1] || '';
    const readPx = name => {
      const m = new RegExp(`\\b${name}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px`, 'i').exec(wrapStyle);
      return m ? Number(m[1]) : null;
    };
    const left = readPx('left'), top = readPx('top'), width = readPx('width'), height = readPx('height');
    const box = [left, top, width, height].every(v => v !== null && Number.isFinite(v))
      ? { x: left, y: top, w: Math.max(0, width), h: Math.max(0, height) }
      : null;
    const opMatch = /\bopacity\s*:\s*(\d+(?:\.\d+)?)/i.exec(wrapStyle);
    const opacity = opMatch ? Math.max(0, Math.min(1, Number(opMatch[1]))) : null;

    let src = '', hidden = false, crop = null;
    const imgMatch = /<img\b([^>]*)>/i.exec(inner);
    if (imgMatch) {
      const imgAttrs = imgMatch[1] || '';
      const srcMatch = /\bsrc=["']([^"']*)["']/i.exec(imgAttrs);
      const candSrc = srcMatch ? unescapeHtmlEntities(srcMatch[1]) : '';
      if (isSafeGuideImageSrc(candSrc)) src = candSrc;
      const imgStyleMatch = /\bstyle=["']([^"']*)["']/i.exec(imgAttrs);
      const imgStyle = imgStyleMatch?.[1] || '';
      hidden = /\bvisibility\s*:\s*hidden\b/i.test(imgStyle);
      const cropMatch = /\bclip-path\s*:\s*inset\(\s*(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px\s*\)/i.exec(imgStyle);
      if (cropMatch) crop = [Number(cropMatch[1]), Number(cropMatch[2]), Number(cropMatch[3]), Number(cropMatch[4])].map(v => Math.max(0, v));
    }

    const handles = {};
    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      const hm = new RegExp(`<div\\b[^>]*\\brh-${corner}\\b[^>]*\\bstyle=["']([^"']*)["'][^>]*>`, 'i').exec(inner);
      if (hm) {
        const hl = /\bleft\s*:\s*(-?\d+(?:\.\d+)?)px/i.exec(hm[1]);
        const ht = /\btop\s*:\s*(-?\d+(?:\.\d+)?)px/i.exec(hm[1]);
        if (hl && ht) handles[corner] = { left: Number(hl[1]), top: Number(ht[1]) };
      }
    }

    items.push({
      id,
      selected,
      box,
      opacity,
      src,
      hidden,
      crop,
      handles: Object.keys(handles).length ? handles : null,
    });
  }
  return items;
}

function normaliseImageGuideItems(data) {
  if (!data) return [];
  if (typeof data === 'string') return parseLegacyImageGuideHtml(data);
  if (typeof data !== 'object') return [];
  if (Array.isArray(data.items)) {
    const out = [];
    for (let i = 0; i < Math.min(data.items.length, 128); i++) {
      const raw = data.items[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rawId = typeof raw.id === 'string' ? raw.id : String(raw.id ?? '');
      if (!rawId || rawId.length > 256 || /[\u0000-\u001f\u007f]/.test(rawId)) continue;
      const b = raw.box;
      const box = b && typeof b === 'object' && [b.x, b.y, b.w, b.h].every(v => typeof v === 'number' && Number.isFinite(v))
        ? { x: +b.x, y: +b.y, w: Math.max(0, +b.w), h: Math.max(0, +b.h) }
        : null;
      const opacity = typeof raw.opacity === 'number' && Number.isFinite(raw.opacity)
        ? Math.max(0, Math.min(1, +raw.opacity))
        : null;
      const src = isSafeGuideImageSrc(raw.src) ? raw.src : '';
      const hidden = raw.hidden === true;
      const crop = Array.isArray(raw.crop) && raw.crop.length === 4 && raw.crop.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)
        ? raw.crop.map(Number)
        : null;
      let handles = null;
      if (raw.handles && typeof raw.handles === 'object') {
        const cleanHandles = {};
        for (const corner of ['nw', 'ne', 'sw', 'se']) {
          const h = raw.handles[corner];
          if (h && typeof h === 'object' && Number.isFinite(h.left) && Number.isFinite(h.top)) {
            cleanHandles[corner] = { left: +h.left, top: +h.top };
          }
        }
        if (Object.keys(cleanHandles).length) handles = cleanHandles;
      }
      out.push({ id: rawId, selected: raw.selected === true, box, opacity, src, hidden, crop, handles });
    }
    return out;
  }
  if (typeof data.html === 'string') return parseLegacyImageGuideHtml(data.html);
  return [];
}

function createMpvHost(deps) {
  const {
    BrowserWindow, spawn, createConnection, fs, path, url, allowInternalDocument, revokeInternalDocument,
    getMainWindow, supported, findExecutable, ensureTmp, tmpDir, tempRootAuthority,
    guideHtml, fontsDir, onEvent, describeSource, getPerformanceProfile = () => null, log = () => {},
    now = () => Date.now(), delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
    setTimer = setTimeout, clearTimer = clearTimeout,
  } = deps;
  const temporaryFiles = deps.temporaryFiles || createMpvTemporaryFiles(fs, path, tmpDir, ensureTmp, tempRootAuthority);

  let executable = null;
  let disposed = false;
  let resumeWhenIdle = false;
  let draining = 0;
  let proc = null;
  let processLog = null;
  let lastLogFile = null;
  let client = null;
  let requestId = 0;
  const callbacks = new Map();
  let pendingPresentation = null;
  let pendingPlaybackReady = null;
  let pendingFileLoad = null;
  let fileLoadSession = null;
  let fileLoadPhase = null;
  let nextSourceObserverId = 10;
  const sourceObserverSessions = new Set();
  // mpv 由 --pause 啟動。暫停中的 seek 會更新 time-pos／畫格，卻不保證在
  // unpause 前送 playback-restart；播放中的 seek 則仍要等 restart 才能視為呈現完成。
  let playerPaused = true;
  let playbackCommandGeneration = 0;
  let directionGeneration = 0;
  let sourceAudioGraph = '';
  let buffer = '';
  let generation = 0;
  let sourceClock = null;
  let projectCanvas = null;
  let canvasRevision = 0;
  let pendingCanvas = null;
  let canvasFilter = '';
  let confirmedCanvasFilter = '';
  let confirmedCanvasSession = null;
  let canvasCommand = 0;
  let canvasFrame = null;
  let canvasFrameReady = true;
  const playerTime = time => Math.max(0, playerClockTime(time, sourceClock));
  const sourceTime = time => sourceClockTime(time, sourceClock);
  const sourceDuration = time => Math.max(0, sourceTime(time)) || 0;
  // ffprobe already reports duration from video source zero; unlike mpv's
  // player-clock duration it must not be converted through sourceClock again.
  const readySourceDuration = (duration, info) => {
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
      const observed = sourceDuration(duration);
      if (Number.isFinite(observed) && observed > 0) return observed;
    }
    return typeof info?.duration === 'number' && Number.isFinite(info.duration) && info.duration > 0 ? info.duration : 0;
  };

  let hostWin = null;
  let guideWin = null;
  let rect = null;
  let appliedBounds = null;
  let visible = true;
  let occluders = [];
  let covered = false;
  let shapeFailed = false;
  let parentHidden = false;
  let hostShown = false;
  let guide = null;
  let imageItems = [];
  let timecodeWatermark = '';
  let timecodeWatermarkRect = null;
  let subOwner = null;
  let subtitleWork = null;
  let guideOwner = null;
  const liveChildren = new Set();
  const liveLogs = new Set();
  const retiredFiles = new Set();

  function resumeIfIdle() {
    if (!resumeWhenIdle || draining || liveChildren.size || liveLogs.size) return false;
    disposed = false;
    resumeWhenIdle = false;
    return true;
  }

  function resume() {
    resumeWhenIdle = true;
    return resumeIfIdle();
  }

  function cleanRetiredFiles() {
    if (liveChildren.size) return;
    for (const owner of retiredFiles) {
      if (temporaryFiles.remove(owner)) retiredFiles.delete(owner);
    }
  }

  const alive = win => !!(win && !win.isDestroyed());
  const mainWindow = () => {
    const win = getMainWindow?.();
    return alive(win) ? win : null;
  };
  const sendEvent = event => { try { onEvent?.(event); } catch (error) {} };
  const safeDestroy = win => { try { if (alive(win)) win.destroy(); } catch (error) {} };
  const safeHide = win => { try { if (alive(win)) win.hide(); } catch (error) {} };

  function normaliseTimecodeRect(raw) {
    if (raw == null) return { ok: true, rect: null };
    if (!raw || typeof raw !== 'object') return { ok: false, rect: null };
    const x = Number(raw.x), y = Number(raw.y), w = Number(raw.w), h = Number(raw.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return { ok: false, rect: null };
    return {
      ok: true,
      rect: {
        x: Math.round(Math.max(-10000, Math.min(10000, x))),
        y: Math.round(Math.max(-10000, Math.min(10000, y))),
        w: Math.round(Math.max(1, Math.min(20000, w))),
        h: Math.round(Math.max(1, Math.min(20000, h))),
      },
    };
  }

  function normaliseTimecodeWatermark(raw) {
    if (raw == null || raw === '') return { ok: true, text: '', rect: null };
    const data = typeof raw === 'string' ? { text: raw } : raw;
    if (!data || typeof data !== 'object' || typeof data.text !== 'string') return { ok: false, text: '', rect: null };
    const text = data.text.trim();
    if (!text) return { ok: true, text: '', rect: null };
    const checkedRect = normaliseTimecodeRect(data.rect);
    if (!MPV_TIMECODE_RE.test(text) || !checkedRect.ok) return { ok: false, text: '', rect: null };
    return { ok: true, text, rect: checkedRect.rect };
  }

  function sameRect(a, b) {
    return a === b || !!(a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
  }

  function guideHasVisibleContent() {
    return !!(guide || imageItems.length || timecodeWatermark);
  }

  function executeGuide(script) {
    if (!alive(guideWin)) return false;
    try {
      guideWin.webContents.executeJavaScript(script, true).catch(() => {});
      return true;
    } catch (error) { return false; }
  }

  function showGuide() {
    if (!canShowWindows() || !guideHasVisibleContent() || !alive(guideWin)) return false;
    try { guideWin.showInactive(); guideWin.moveTop(); return true; } catch (error) { return false; }
  }

  function canShowWindows() {
    if (!visible || covered || shapeFailed || parentHidden) return false;
    const parent = mainWindow();
    try { return !!parent && !parent.isMinimized?.() && parent.isVisible?.() !== false; }
    catch (error) { return false; }
  }

  function hideWindows() {
    safeHide(hostWin);
    safeHide(guideWin);
    hostShown = false;
  }

  function syncWindowVisibility() {
    if (!canShowWindows()) { hideWindows(); return; }
    if (!hostShown && alive(hostWin)) {
      hostWin.show();
      hostWin.moveTop();
      hostShown = true;
    }
    showGuide();
  }

  function applyBounds(nextRect) {
    const checked = normaliseMpvRect(nextRect);
    if (!alive(hostWin) || !checked) return false;
    rect = checked;
    const parent = mainWindow();
    if (!parent) { shapeFailed = true; hideWindows(); return false; }
    try {
      const content = parent.getContentBounds();
      let zoom = 1;
      try { zoom = parent.webContents?.getZoomFactor?.() ?? 1; } catch (error) {}
      const region = mpvWindowRegion(rect, occluders, zoom);
      const next = { ...region.bounds, x: Math.round(content.x + region.bounds.x), y: Math.round(content.y + region.bounds.y) };
      const same = appliedBounds && appliedBounds.x === next.x && appliedBounds.y === next.y
        && appliedBounds.width === next.width && appliedBounds.height === next.height;
      covered = region.covered;
      // Never reset a fully covered shape: [] restores the whole native HWND.
      if (covered) hideWindows();
      if (!same) {
        hostWin.setBounds(next);
        if (alive(guideWin)) guideWin.setBounds(next);
        appliedBounds = next;
      }
      if (alive(guideWin)) guideWin.webContents.setZoomFactor?.(region.zoom);
      // Reapply even when CSS bounds are unchanged: Windows can rebuild the
      // physical region after moving to a monitor with a different DPI.
      if (!covered) {
        hostWin.setShape(region.shape);
        if (alive(guideWin)) guideWin.setShape(region.shape);
      }
      shapeFailed = false;
      syncWindowVisibility();
      return true;
    } catch (error) { shapeFailed = true; hideWindows(); return false; }
  }

  function setViewport(value) {
    const checked = normaliseMpvViewport(value);
    if (!checked || !alive(hostWin)) return false;
    visible = checked.visible;
    occluders = checked.occluders;
    return applyBounds(checked.bounds);
  }

  function clearCallbacks(value = null) {
    for (const { resolve, reject, requireSuccess, timer } of callbacks.values()) {
      try {
        clearTimer(timer);
        if (requireSuccess) reject(new Error('mpv 已中斷，命令未完成'));
        else resolve(value);
      } catch (error) {}
    }
    callbacks.clear();
  }

  function settlePresentation(request, value = null) {
    if (!request || request !== pendingPresentation) return false;
    pendingPresentation = null;
    request.resolve(value);
    return true;
  }

  function cancelPresent() {
    return settlePresentation(pendingPresentation, null);
  }

  function settlePlaybackReady(request, error, value) {
    if (!request || request !== pendingPlaybackReady) return;
    pendingPlaybackReady = null;
    clearTimer(request.timer);
    if (request.client === client && request.generation === generation) {
      for (const id of Object.values(request.observers)) void send(['unobserve_property', id]).catch(() => {});
    }
    if (error) request.reject(error);
    else request.resolve(value);
  }

  function cancelPlaybackReady() {
    settlePlaybackReady(pendingPlaybackReady, new Error('mpv 播放準備已取消或被新操作取代'));
  }

  function ownsPlaybackReady(request) {
    return request === pendingPlaybackReady && request.client === client && request.generation === generation
      && request.session === fileLoadSession && !request.session?.loading
      && request.positioningGeneration === (fileLoadSession?.positioningGeneration || 0)
      && request.commandGeneration === playbackCommandGeneration;
  }

  function refreshPlaybackReady(request = pendingPlaybackReady, controlChanged = true) {
    if (!request || !ownsPlaybackReady(request) || !request.acknowledged || !request.observing) return;
    if (request.reading) {
      // A progressing clock is compatible with the in-flight playback-state
      // proof. Invalidating on every frame can starve replies on a busy pipe.
      if (controlChanged) request.revision++;
      return;
    }
    request.reading = true;
    const revision = ++request.revision;
    // pause=false only acknowledges intent. mpv documents core-idle=false as
    // actual playback, while seeking also covers decoder restart. Notifications
    // only wake this source/seek/play-owned query; their payload cannot qualify it.
    void Promise.all(['pause', 'seeking', 'core-idle', 'eof-reached', 'time-pos']
      .map(name => send(['get_property', name], true, { requireSuccess: true })))
      .then(([paused, seeking, idle, ended, position]) => {
        if (!ownsPlaybackReady(request) || revision !== request.revision) return;
        if (ended === true) return settlePlaybackReady(request, new Error('mpv 播放已結束'));
        if (paused === false && seeking === false && idle === false && ended === false
          && typeof position === 'number' && Number.isFinite(position)) {
          settlePlaybackReady(request, null, { ready: true, sourceTime: sourceTime(position) });
        }
      }).catch(error => { if (ownsPlaybackReady(request)) settlePlaybackReady(request, error); })
      .finally(() => {
        request.reading = false;
        if (ownsPlaybackReady(request) && revision !== request.revision) refreshPlaybackReady(request);
      });
  }

  function beginPlaybackReady(session, commandGeneration) {
    const request = {
      session, commandGeneration, client, generation,
      positioningGeneration: session?.positioningGeneration || 0,
      observers: {}, observing: false, acknowledged: false, reading: false, revision: 0,
    };
    const promise = new Promise((resolve, reject) => { request.resolve = resolve; request.reject = reject; });
    pendingPlaybackReady = request;
    request.timer = setTimer(() => settlePlaybackReady(request, new Error('mpv 等待實際播放逾時')), 10000);
    for (const name of ['pause', 'seeking', 'core-idle', 'eof-reached', 'time-pos']) request.observers[name] = nextSourceObserverId++;
    void Promise.all(Object.entries(request.observers)
      .map(([name, id]) => send(['observe_property', id, name], true, { requireSuccess: true })))
      .then(() => {
        if (!ownsPlaybackReady(request)) return;
        request.observing = true;
        refreshPlaybackReady(request);
      }).catch(error => { if (ownsPlaybackReady(request)) settlePlaybackReady(request, error); });
    return { request, promise };
  }

  function effectiveDemuxerMaxBytes(filePath) {
    const perf = getPerformanceProfile?.() || null;
    if (perf) return isNetworkMediaPath(filePath) ? perf.mpvDemuxerNetwork : perf.mpvDemuxerLocal;
    return demuxerMaxBytesForSource(filePath);
  }

  function effectiveDemuxerBackBytes() {
    return getPerformanceProfile?.()?.mpvDemuxerBack || '192MiB';
  }

  function loadFailure(code, message, details = {}) {
    return { code, message, ...details };
  }

  function failedLoadResult(session) {
    return { ok: false, duration: 0, ...(session?.loadError ? { error: session.loadError } : {}) };
  }

  function settleFileLoad(ready, error = null) {
    const waiter = pendingFileLoad;
    if (!waiter) return;
    pendingFileLoad = null;
    clearTimer(waiter.timer);
    if (error) waiter.session.loadError = error;
    waiter.resolve(ready);
  }

  function waitForFileLoad(session, { firstFrame = false } = {}) {
    settleFileLoad(false);
    return new Promise(resolve => {
      const waiter = { resolve, timer: null, session, firstFrame, entryId: null, reading: false };
      pendingFileLoad = waiter;
      waiter.timer = setTimer(() => {
        if (pendingFileLoad === waiter) settleFileLoad(false,
          loadFailure('MPV_LOAD_TIMEOUT', firstFrame ? 'mpv 初始畫格等待逾時' : 'mpv 來源載入逾時'));
      }, fileLoadTimeoutMs(session?.path, { firstFrame }));
    });
  }

  function acknowledgeFileLoad(session, receipt) {
    const waiter = pendingFileLoad;
    if (!waiter || waiter.session !== session || session !== fileLoadSession) return;
    const entryId = receipt?.playlist_entry_id;
    if (!Number.isSafeInteger(entryId) || entryId < 0) return settleFileLoad(false,
      loadFailure('MPV_LOAD_FAILED', 'mpv 載入回覆缺少有效來源識別', { reason: 'invalid-receipt' }));
    session.entryId = entryId;
    waiter.entryId = entryId;
    maybeFinishFileLoad(waiter);
  }

  function releaseSourceObservers(session) {
    const observers=session?.observers;
    if (!observers) return;
    session.observers=null;
    sourceObserverSessions.delete(session);
    if (session.client!==client || session.generation!==generation) return;
    for (const id of Object.values(observers)) void send(['unobserve_property',id]).catch(()=>{});
  }

  async function installSourceObservers(session) {
    const owns=()=>session===fileLoadSession&&session.client===client&&session.generation===generation;
    if (!owns()) return false;
    const observers={ 'time-pos':nextSourceObserverId++, pause:nextSourceObserverId++ };
    for (const name of MPV_BUFFERING_PROPERTIES) observers[name] = nextSourceObserverId++;
    session.observers=observers;
    sourceObserverSessions.add(session);
    session.observersReady=false;
    session.pendingObserverEvents={};
    try {
      for (const [name,id] of Object.entries(observers)) {
        await send(['observe_property',id,name],true,{requireSuccess:true});
        if (!owns()) { releaseSourceObservers(session); return false; }
      }
      session.observersReady=true;
      return true;
    } catch (error) {
      releaseSourceObservers(session);
      throw error;
    }
  }

  function publishSourceProperty(session,message) {
    if (MPV_BUFFERING_PROPERTIES.includes(message.name) && typeof message.data !== 'boolean') return;
    const event={...message,sourceSessionId:session.sourceSessionId};
    if(event.name==='time-pos'&&session.awaitingPositioning) event.beforeSourcePositioning=true;
    if(event.name==='time-pos'&&typeof event.data==='number') {
      event.data=sourceTime(event.data);
      if (!event.beforeSourcePositioning) {
        session.subtitlePosition = event.data;
        if (playerPaused && !pendingPresentation && session.subtitleTarget != null) {
          // A paused seek can acknowledge its requested position before the
          // decoder settles on the actual PTS. The committed UI frame stays put.
          session.subtitleHold = event.data - session.subtitleTarget;
        }
        if ((!playerPaused || !pendingPresentation) && session.subtitleClock) {
          void syncSubtitleDelay(session)?.catch(error => log('[mpv] 字幕時鐘更新失敗：', error.message));
        }
      }
    }
    if(!event.beforeSourcePositioning) observePresentationEvent(event);
    sendEvent(event);
  }

  function refreshPauseForSession(session) {
    const current=()=>session===fileLoadSession&&!session.loading&&session.observersReady
      &&session.client===client&&session.generation===generation;
    if(!current()) return;
    if(session.pauseQuery){session.pauseAgain=true;return;}
    const intent=session.playbackIntentId??null;
    const commandGeneration=playbackCommandGeneration;
    session.pauseQuery=true;
    void send(['get_property','pause'],true,{requireSuccess:true}).then(value=>{
      if(!current()||commandGeneration!==playbackCommandGeneration
        ||intent!==(session.playbackIntentId??null)||typeof value!=='boolean') return;
      playerPaused=value;
      sendEvent({event:'property-change',name:'pause',data:value,sourceSessionId:session.sourceSessionId,playbackIntentId:intent});
    }).catch(()=>{}).finally(()=>{
      session.pauseQuery=false;
      if(session.pauseAgain){session.pauseAgain=false;if(current())refreshPauseForSession(session);}
    });
  }

  function publishPendingSourceProperties(session) {
    const pending=session.pendingObserverEvents;
    session.pendingObserverEvents={};
    if(pending?.pause) refreshPauseForSession(session);
    for (const name of MPV_BUFFERING_PROPERTIES) if (pending?.[name]) publishSourceProperty(session,pending[name]);
    if(pending?.['time-pos']) publishSourceProperty(session,pending['time-pos']);
  }

  // mpv property notifications carry no source identity. A late notification
  // is only a reason to query the *currently confirmed* source; its payload is
  // never used as evidence. Bind the query and reply to the same load session
  // and playlist entry, including when the same path is loaded again.
  function refreshDurationForSession(session) {
    if (session && session === fileLoadSession && session.loading
      && session.client === client && session.generation === generation) {
      // The initial get_property may already be in flight. Re-query after the
      // matched load completes so its older snapshot cannot hide this update.
      session.durationAgain = true;
      return;
    }
    const phase = fileLoadPhase;
    const current = () => !!session && session === fileLoadSession && !session.loading
      && session.client === client && session.generation === generation
      && phase === fileLoadPhase && phase?.loaded && !phase.ended && phase.entryId === session.entryId;
    if (!current()) return;
    if (session.durationQuery) { session.durationAgain = true; return; }
    session.durationQuery = true;
    void send(['get_property', 'duration'], true, { requireSuccess: true }).then(raw => {
      if (!current() || typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return;
      const duration = sourceDuration(raw);
      if (Number.isFinite(duration) && duration > 0) {
        sendEvent({ event: 'property-change', name: 'duration', data: duration, sourceSessionId: session.sourceSessionId });
      }
    }).catch(() => {}).finally(() => {
      session.durationQuery = false;
      if (session.durationAgain) {
        session.durationAgain = false;
        if (current()) refreshDurationForSession(session);
      }
    });
  }

  function maybeFinishFileLoad(waiter) {
    if (!waiter) return;
    const phase = fileLoadPhase;
    const owns = () => waiter === pendingFileLoad && waiter?.session === fileLoadSession
      && waiter.session.client === client && waiter.session.generation === generation
      && phase === fileLoadPhase && waiter.entryId != null && waiter.entryId === phase?.entryId;
    if (!owns()) return;
    if (phase.ended) return settleFileLoad(false, phase.loadError);
    if (!phase.loaded || (waiter.firstFrame && !phase.restarted) || waiter.reading) return;
    waiter.reading = true;
    // path 是查詢當下的來源，不能替排隊的舊 file-loaded 作證。先以 loadfile
    // ACK 的 entry ID 配對 start-file 後的事件，再核對路徑；同路徑重載也分開。
    void send(['get_property', 'path'], true, { requireSuccess: true }).then(async loadedPath => {
      if (!owns()) return;
      if (canonicalMpvPath(loadedPath) !== canonicalMpvPath(waiter.session.path)) {
        waiter.reading = false;
        return;
      }
      if (!waiter.firstFrame) return settleFileLoad(true);
      // launch 原有首幀契約：同 entry 的 restart 後才讀回有限來源時鐘。
      const time = await send(['get_property', 'time-pos'], true, { requireSuccess: true });
      if (owns()) {
        const valid = typeof time === 'number' && Number.isFinite(time);
        settleFileLoad(valid, valid ? null : loadFailure('MPV_LOAD_FAILED', 'mpv 初始畫格尚未就緒：無有效來源時鐘', { reason: 'invalid-frame' }));
      }
    }).catch(error => {
      if (owns()) settleFileLoad(false, loadFailure('MPV_LOAD_FAILED', 'mpv 來源驗證失敗：' + error.message, { reason: 'verification' }));
    });
  }

  function maybeFinishPresentation(request) {
    if (!request || request !== pendingPresentation) return;
    if (request.waitForFrame) {
      if (!request.commandAcknowledged || !request.restarted) return;
      if (!request.frameReady) {
        if (request.readingFrame) return;
        request.readingFrame = true;
        // A paused seek ACK/time-pos can describe only the requested position
        // while mpv is still seeking and the VO retains the previous frame.
        // Capture waits for restart, then reads the actual stopped source PTS.
        void send(['get_property', 'time-pos'], true, { requireSuccess: true }).then(raw => {
          if (request !== pendingPresentation) return;
          const observed = typeof raw === 'number' ? sourceTime(raw) : raw;
          if (!Number.isFinite(observed) || !presentationMatches(request, observed)) return;
          request.presentedSourceTime = observed;
          request.frameReady = true;
          maybeFinishPresentation(request);
        }).catch(() => settlePresentation(request));
        return;
      }
    }
    if (!request.commandAcknowledged || request.presentedSourceTime == null) return;
    if (!request.waitForFrame && !request.confirmedAfterAck) return;
    if (!playerPaused && !request.restarted) return;
    const session = fileLoadSession;
    if (playerPaused && session && !request.subtitleAligned) {
      if (request.aligningSubtitles) return;
      // An indexed frame can cover several paused project positions. Without
      // that interval the renderer commits the observed PTS on its grid.
      session.subtitleTarget = request.knownFrame ? request.frameTarget : request.presentedSourceTime;
      session.subtitleHold = request.presentedSourceTime - session.subtitleTarget;
      session.subtitlePosition = request.presentedSourceTime;
      const write = syncSubtitleDelay(session);
      if (write) {
        request.aligningSubtitles = true;
        void write.then(() => {
          request.subtitleAligned = true;
          maybeFinishPresentation(request);
        }).catch(() => settlePresentation(request));
        return;
      }
    }
    settlePresentation(request, {
      backend: 'mpv',
      presentedSourceTime: request.presentedSourceTime,
      ...(request.knownFrame?{presentedSourceDuration:request.frameDuration}:{}),
    });
  }

  function observePresentationEvent(message) {
    if (message.event === 'property-change' && message.name === 'pause') {
      playerPaused = !!message.data;
    }
    const request = pendingPresentation;
    if (!request) return;
    if (message.event === 'property-change' && message.name === 'time-pos' && request.commandAcknowledged) {
      const presented = typeof message.data === 'number' ? message.data : NaN;
      if (Number.isFinite(presented) && presentationMatches(request,presented)) {
        request.presentedSourceTime = presented;
      }
    } else if (message.event === 'playback-restart' && request.commandAcknowledged) {
      request.restarted = true;
    }
    maybeFinishPresentation(request);
  }

  function detachClient({ destroy = true, emitDisconnected = false } = {}) {
    cancelCanvas();
    canvasFilter = '';
    confirmedCanvasFilter = '';
    confirmedCanvasSession = null;
    canvasFrame = null;
    canvasFrameReady = true;
    cancelPlaybackReady();
    playbackCommandGeneration++;
    directionGeneration++;
    cancelAudioMix(fileLoadSession);
    sourceAudioGraph = '';
    const current = client;
    const sourceSessionId = fileLoadSession?.sourceSessionId;
    const disconnectError = emitDisconnected ? loadFailure('MPV_DISCONNECTED', 'mpv 播放連線已中斷') : null;
    // The source may still be probing, before a file-load waiter exists.
    if (fileLoadSession && disconnectError) fileLoadSession.loadError = disconnectError;
    client = null;
    buffer = '';
    playerPaused = true;
    clearCallbacks(null);
    cancelPresent();
    settleFileLoad(false, disconnectError);
    fileLoadSession = null;
    sourceObserverSessions.clear();
    fileLoadPhase = null;
    sourceClock = null;
    if (destroy && current) { try { current.destroy(); } catch (error) {} }
    if (emitDisconnected) sendEvent({ event: 'disconnected', ...(sourceSessionId ? { sourceSessionId } : {}) });
  }

  function destroyWindows() {
    safeDestroy(hostWin);
    safeDestroy(guideWin);
    hostWin = null;
    guideWin = null;
    rect = null;
    appliedBounds = null;
    visible = true;
    occluders = [];
    covered = false;
    shapeFailed = false;
    parentHidden = false;
    hostShown = false;
    guide = null;
    imageItems = [];
  }

  function stopProcess() {
    const current = proc;
    proc = null;
    if (current) { try { current.kill(); } catch (error) {} }
  }

  function openProcessLog() {
    let stream;
    let fileOwner;
    try { fileOwner = temporaryFiles.create('log'); stream = temporaryFiles.stream(fileOwner); }
    catch (error) { log('[mpv] 無法建立記錄：', error.message); }
    if (!stream) { temporaryFiles.remove(fileOwner); return null; }
    const previousLog = lastLogFile;
    lastLogFile = fileOwner;
    temporaryFiles.remove(previousLog);
    stream.once('close', () => { if (lastLogFile !== fileOwner) temporaryFiles.remove(fileOwner); });
    const closed = new Promise(resolve => stream.once('close', resolve));
    liveLogs.add(closed);
    void closed.then(() => { liveLogs.delete(closed); resumeIfIdle(); });
    const owner = { stream, source: null, closed: false };
    // WriteStream open/write failures are asynchronous. Diagnostic I/O must
    // never become an unhandled error that takes down the native player host.
    stream.on('error', error => {
      log('[mpv] 無法寫入記錄：', error.message);
      closeProcessLog(owner);
    });
    return owner;
  }

  function closeProcessLog(owner = processLog) {
    if (!owner || owner.closed) return;
    owner.closed = true;
    if (processLog === owner) processLog = null;
    try { owner.source?.unpipe(owner.stream); } catch (error) {}
    // Continue draining stderr after a log failure so a full pipe cannot stall mpv.
    try { owner.source?.resume(); } catch (error) {}
    try { owner.stream.destroy(); } catch (error) {}
  }

  function quit() {
    generation++;
    detachClient();
    stopProcess();
    closeProcessLog();
    destroyWindows();
    if (guideOwner?.file) {
      try { revokeInternalDocument?.(guideOwner.file); } catch (error) {}
    }
    temporaryFiles.remove(guideOwner);
    if (subOwner) retiredFiles.add(subOwner);
    guideOwner = null;
    subOwner = null;
    cleanRetiredFiles();
  }

  async function disposeAndWait() {
    disposed = true;
    resumeWhenIdle = false;
    draining++;
    try {
      quit();
      const pending = [...liveChildren, ...liveLogs];
      if (pending.length) {
        let timer;
        const timedOut = await Promise.race([
          Promise.all(pending).then(() => false),
          new Promise(resolve => { timer = setTimeout(() => resolve(true), 2000); }),
        ]);
        clearTimeout(timer);
        if (timedOut) { log('[mpv] 等待程序或記錄關閉逾時，保留尚未安全回收的暫存檔'); return false; }
      }
      cleanRetiredFiles();
      const removed = temporaryFiles.cleanup?.() ?? true;
      lastLogFile = null;
      if (!removed) log('[mpv] 部分暫存檔已變更或無法移除，保留原狀');
      return liveChildren.size === 0 && liveLogs.size === 0 && retiredFiles.size === 0 && removed;
    } finally { draining--; resumeIfIdle(); }
  }

  function detect() {
    if (!supported?.()) return null;
    if (executable) return executable;
    executable = findExecutable?.() || null;
    return executable;
  }

  function send(command, wantReply = false, { requireSuccess = false, onSuccess = null } = {}) {
    if (!client) return requireSuccess ? Promise.reject(new Error('mpv 尚未連線')) : Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const id = ++requestId;
      if (wantReply) {
        const timer = setTimer(() => {
          const callback = callbacks.get(id);
          if (!callback) return;
          callbacks.delete(id);
          if (requireSuccess) callback.reject(new Error('mpv 命令逾時'));
          else callback.resolve(null);
        }, 5000);
        callbacks.set(id, { resolve, reject, requireSuccess, onSuccess, timer });
      } else {
        resolve(null);
      }
      try {
        client.write(JSON.stringify(wantReply ? { command, request_id: id } : { command }) + '\n');
      } catch (error) {
        const callback = callbacks.get(id);
        if (callback) {
          callbacks.delete(id);
          clearTimer(callback.timer);
          if (requireSuccess) callback.reject(error);
          else callback.resolve(null);
        }
      }
    });
  }

  function ownsReadySource(session) {
    return !!session && session === fileLoadSession && session.client === client
      && session.generation === generation && !session.loading;
  }

  function audioMixState(session) {
    const prior = session.mix;
    if (prior && !prior.canceled) return prior;
    // A rejected source probe can restore this session. Canceled commands may
    // have failed meanwhile, so its desired graph needs a fresh confirmation.
    return (session.mix = { desired: prior?.desired ?? sourceAudioGraph, confirmed: prior ? null : sourceAudioGraph,
      active: null, pending: null, suspended: prior?.suspended || false, epoch: 0, canceled: false });
  }

  function cancelAudioMix(session) {
    const mix = session?.mix;
    if (!mix) return;
    mix.canceled = true;
    mix.active?.resolve(false);
    mix.pending?.resolve(false);
    mix.pending = null;
  }

  function pumpAudioMix(session, mix) {
    if (mix.active || !mix.pending || mix.suspended || mix.canceled || !ownsReadySource(session)) return;
    const job = mix.pending;
    mix.pending = null;
    mix.active = job;
    const epoch = mix.epoch;
    void send(['set_property', 'lavfi-complex', job.graph], true, { requireSuccess: true }).then(() => {
      const current = !mix.canceled && ownsReadySource(session) && epoch === mix.epoch;
      if (current) mix.confirmed = job.graph;
      job.resolve(current && mix.desired === job.graph && !mix.suspended);
    }, error => {
      if (!mix.canceled && ownsReadySource(session) && epoch === mix.epoch && mix.desired === job.graph) job.reject(error);
      else job.resolve(false);
    }).finally(() => {
      mix.active = null;
      pumpAudioMix(session, mix);
    });
  }

  function requestAudioGraph(session, graph) {
    const mix = audioMixState(session);
    sourceAudioGraph = mix.desired = graph;
    if (mix.suspended) return Promise.resolve(true);
    if (mix.pending?.graph === graph) return mix.pending.promise;
    mix.pending?.resolve(false);
    mix.pending = null;
    if (mix.active?.graph === graph && mix.active.epoch === mix.epoch) return mix.active.promise;
    if (!mix.active && mix.confirmed === graph) return Promise.resolve(true);
    const job = { graph, epoch: mix.epoch };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    mix.pending = job;
    pumpAudioMix(session, mix);
    return job.promise;
  }

  async function audioMix(request) {
    const session = fileLoadSession;
    if (!ownsReadySource(session) || request?.sourceSessionId !== session.sourceSessionId) return false;
    return requestAudioGraph(session, buildMpvAudioMix(session.audio, request.channels));
  }

  const ownsCanvas = request => pendingCanvas === request && request.revision === canvasRevision
    && request.session === fileLoadSession && request.session.client === client && request.session.generation === generation;

  function finishCanvas(request, error) {
    if (!request || pendingCanvas !== request) return;
    pendingCanvas = null;
    clearTimer(request.timer);
    if (error) request.reject(error);
    else {
      canvasFrame = request.frame;
      canvasFrameReady = true;
      confirmedCanvasFilter = request.filter;
      confirmedCanvasSession = request.session;
      request.resolve({ ok: true });
    }
  }

  function cancelCanvas() {
    finishCanvas(pendingCanvas, new Error('mpv 畫布操作已被新的來源或設定取代'));
  }

  function refreshCanvas(request) {
    if (!request || !ownsCanvas(request) || !request.acknowledged || !request.restarted) return;
    if (request.querying) { request.queryAgain = true; return; }
    request.querying = true;
    void send(['get_property', 'video-out-params'], true, { requireSuccess: true }).then(params => {
      if (!ownsCanvas(request)) return;
      if (params?.w === request.width && params?.h === request.height
        && (params.rotate || 0) === request.rotation) finishCanvas(request);
    }).catch(error => finishCanvas(request, error)).finally(() => {
      request.querying = false;
      if (request.queryAgain && ownsCanvas(request)) { request.queryAgain = false; refreshCanvas(request); }
    });
  }

  function applyProjectCanvas(session) {
    if (pendingCanvas?.session === session && pendingCanvas.revision === canvasRevision) return pendingCanvas.promise;
    cancelCanvas();
    if (!projectCanvas && !canvasFilter && !confirmedCanvasFilter && canvasFrameReady) { canvasFrame = null; return Promise.resolve({ ok: true }); }
    const request = { session, revision: canvasRevision, canvas: projectCanvas, frame: null,
      acknowledged: false, restarted: false, commandSent: false, querying: false, queryAgain: false };
    request.promise = new Promise((resolve, reject) => { request.resolve = resolve; request.reject = reject; });
    pendingCanvas = request;
    request.timer = setTimer(() => finishCanvas(request, new Error('mpv 畫布畫格未在期限內就緒')), 5000);
    void (async () => {
      const input = await send(['get_property', 'video-params'], true, { requireSuccess: true });
      if (!ownsCanvas(request)) return;
      if (![input?.w, input?.h, input?.dw, input?.dh].every(value => Number.isFinite(value) && value > 0)) {
        throw new Error('mpv 來源畫面尺寸無效');
      }
      const canvas = request.canvas, dar = input.par > 0 ? input.w * input.par / input.h : input.dw / input.dh;
      const rotation = ((input.rotate || 0) % 360 + 360) % 360;
      if (![0, 90, 180, 270].includes(rotation)) throw new Error('目前來源旋轉角度無法套用專案畫布');
      const swapped = rotation === 90 || rotation === 270;
      const displayDar = swapped ? 1 / dar : dar;
      let filter = '';
      request.width = input.w; request.height = input.h; request.rotation = rotation;
      if (canvas && Math.abs(displayDar - canvas.width / canvas.height) > 1e-6 * Math.max(1, displayDar)) {
        // mpv applies the source's rotation after vf. Pad in its pre-rotation
        // pixel domain so the final canvas (and ASS/screenshot) keeps its axes.
        const targetWidth = swapped ? canvas.height : canvas.width, targetHeight = swapped ? canvas.width : canvas.height;
        const width = Math.max(1, Math.min(targetWidth, Math.floor(targetHeight * dar)));
        const height = Math.max(1, Math.min(targetHeight, Math.floor(targetWidth / dar)));
        const x = Math.floor((targetWidth - width) / 2), y = Math.floor((targetHeight - height) / 2);
        // 4:4:4 admits odd / one-pixel contain rectangles without chroma rounding.
        // Let libavfilter choose an equivalent depth; never force a 10/12-bit source to 8-bit.
        filter = '@subtool-canvas:lavfi=[scale=' + width + ':' + height + ',setsar=1,'
          + 'format=pix_fmts=yuv444p|yuv444p10le|yuv444p12le|yuv444p16le|gbrp|gbrp10le|gbrp12le|gbrp16le,'
          + 'pad=' + targetWidth + ':' + targetHeight + ':' + x + ':' + y + ']';
        request.width = targetWidth; request.height = targetHeight;
        const contentRect = rotation === 90 ? { x: targetHeight - y - height, y: x, width: height, height: width }
          : rotation === 270 ? { x: y, y: targetWidth - x - width, width: height, height: width }
            : rotation === 180 ? { x: targetWidth - x - width, y: targetHeight - y - height, width, height } : { x, y, width, height };
        request.frame = { contentRect, canvasSize: { ...canvas } };
      }
      request.filter = filter;
      if (canvasFrameReady && filter === canvasFilter && filter === confirmedCanvasFilter
        && (!filter || confirmedCanvasSession === session)) { finishCanvas(request); return; }
      if (filter === canvasFilter && filter === confirmedCanvasFilter && session.loading) {
        // loadFile already waited for this source's first frame. A retained
        // identical vf needs fresh geometry proof, not a redundant reconfigure.
        request.acknowledged = true; request.restarted = true;
        refreshCanvas(request); return;
      }
      const previous = canvasFilter, previousFrameReady = canvasFrameReady, command = ++canvasCommand;
      canvasFilter = filter;
      canvasFrameReady = false;
      request.commandSent = true;
      try {
        await send(filter ? ['no-osd', 'vf', 'add', filter] : ['no-osd', 'vf', 'remove', '@subtool-canvas'], true, { requireSuccess: true });
      } catch (error) {
        // Only a native rejection proves that mpv rolled back its vf operation.
        // Timeout/write/disconnect failures leave the frame uncertain and must
        // go through a real restore command before a screenshot is allowed.
        if (error.code === 'MPV_COMMAND_REJECTED' && command === canvasCommand
          && session.client === client && session.generation === generation) {
          canvasFilter = previous;
          canvasFrameReady = previousFrameReady;
        }
        throw error;
      }
      if (!ownsCanvas(request)) return;
      // vf ACK only accepts the new chain. Paused screenshot can still contain
      // the old frame until this command's restart and matching output geometry.
      request.acknowledged = true;
      refreshCanvas(request);
    })().catch(error => finishCanvas(request, error));
    return request.promise;
  }

  async function applyLatestProjectCanvas(session) {
    while (session === fileLoadSession && session.client === client && session.generation === generation) {
      const revision = canvasRevision;
      try { await applyProjectCanvas(session); }
      catch (error) { if (revision === canvasRevision) throw error; }
      if (revision === canvasRevision) return;
    }
    throw new Error('mpv 畫布來源已被取代');
  }

  async function setProjectCanvas(value) {
    if (value !== null && !validProjectCanvas(value)) throw new TypeError('專案畫布尺寸無效');
    if (pendingCanvas && value?.width === projectCanvas?.width && value?.height === projectCanvas?.height) return pendingCanvas.promise;
    const previous = projectCanvas, session = fileLoadSession;
    projectCanvas = value === null ? null : { width: value.width, height: value.height };
    const revision = ++canvasRevision;
    cancelCanvas();
    // A loading source is not yet capturable; its launch/load completion applies
    // the latest desired canvas after the first decoded frame has been observed.
    if (!session || session.loading || !client) return { ok: true };
    try { return await applyProjectCanvas(session); }
    catch (error) {
      if (revision === canvasRevision) {
        projectCanvas = previous;
        canvasRevision++;
        const current = fileLoadSession;
        if (current && !current.loading && current.client === client) {
          try { await applyProjectCanvas(current); } catch (restoreError) { log('[mpv] 畫布還原失敗:', restoreError.message); }
        }
      }
      throw error;
    }
  }

  function presentationMatches(request,presented){
    // time-pos is actual player evidence; a duration never widens the symmetric
    // seek tolerance. It only permits the source frame containing this target.
    return request.knownFrame
      ? Math.abs(presented-request.frameStart)<=2e-6
      : Math.abs(presented-request.targetTime)<=request.tolerance;
  }

  function present(time, { exact = false, tolerance = 1.5 / 30, frameTarget = time, frameStart = null, frameDuration = 0, waitForFrame = false } = {}) {
    cancelPlaybackReady();
    cancelPresent();
    const startedAt = now();
    const targetTime = Math.max(0, Number(time) || 0);
    const request = {
      targetTime,
      tolerance: Math.max(0, Number(tolerance) || 0),
      frameTarget: Number(frameTarget),
      frameStart: frameStart==null?null:Number(frameStart),
      frameDuration: Math.max(0,Number(frameDuration)||0),
      knownFrame:frameStart!=null&&Number.isFinite(Number(frameStart))&&frameDuration>0
        &&frameTarget>=Number(frameStart)-1e-9&&frameTarget<Number(frameStart)+frameDuration-1e-9,
      commandAcknowledged: false,
      confirmedAfterAck: false,
      waitForFrame,
      frameReady: false,
      readingFrame: false,
      restarted: false,
      presentedSourceTime: null,
      resolve: null,
    };
    const promise = new Promise(resolve => { request.resolve = resolve; });
    const session=fileLoadSession;
    const positioningGeneration=session?(session.positioningGeneration=(session.positioningGeneration||0)+1):0;
    pendingPresentation = request;
    const command = exact
      ? ['seek', playerTime(targetTime), 'absolute+exact']
      : ['set_property', 'time-pos', playerTime(targetTime)];
    send(command, true, { requireSuccess: true, onSuccess:()=>{
      if (request !== pendingPresentation) return;
      request.commandAcknowledged = true;
      if(session===fileLoadSession&&session?.positioningGeneration===positioningGeneration) session.awaitingPositioning=false;
    } }).then(async () => {
      if (request !== pendingPresentation) return;
      maybeFinishPresentation(request);
      if (request.waitForFrame) return;
      if (request !== pendingPresentation) return;
      // 定位到「已經正在顯示的同一格」時，mpv 可以只回覆 command 而不再送
      // property-change。向播放器讀回實際 time-pos，避免這種有效定位占住 session。
      const raw = await send(['get_property', 'time-pos'], true, { requireSuccess: true });
      const observed = typeof raw === 'number' ? sourceTime(raw) : raw;
      if (request !== pendingPresentation) return;
      request.confirmedAfterAck = true;
      if (Number.isFinite(observed) && presentationMatches(request,observed)) {
        request.presentedSourceTime = observed;
      } else request.presentedSourceTime = null;
      maybeFinishPresentation(request);
    }).catch(() => settlePresentation(request));
    return promise.then(result => {
      const elapsed = now() - startedAt;
      if (elapsed >= 1000) log('[mpv] slow present:', Math.round(elapsed) + 'ms', 'target=' + targetTime);
      return result;
    });
  }

  async function setDirection(value) {
    cancelPlaybackReady();
    const backward = value === 'backward';
    const token = ++directionGeneration;
    const directionClient = client;
    const directionSource = fileLoadSession;
    const owns = () => token === directionGeneration && directionClient === client
      && directionSource === fileLoadSession;
    if (!directionClient || !directionSource || directionSource.loading) return false;
    const mix = audioMixState(directionSource);
    mix.suspended = true;
    mix.epoch++;
    if (mix.desired || mix.active) mix.confirmed = null;
    mix.pending?.resolve(false);
    mix.pending = null;
    const command = args => send(args, true, { requireSuccess: true });
    const restore = async () => {
      await command(['set_property', 'play-direction', 'forward']);
      if (!owns()) return false;
      await command(['set_property', 'hwdec', 'auto']);
      if (!owns()) return false;
      mix.suspended = false;
      // Faders may have changed during reverse or either direction command.
      // The latest graph must be confirmed before forward playback can unmute.
      while (owns() && mix.confirmed !== mix.desired) {
        await requestAudioGraph(directionSource, mix.desired);
      }
      return owns();
    };
    try {
      if (!backward) return await restore();
      // Reverse shuttle is silent. An explicit multi-aid amix graph still
      // decodes every input while muted and can stall MPEG-2 MXF reversal.
      // Keep the latest requested graph with its source while it is suspended.
      if (mix.desired) await command(['set_property', 'lavfi-complex', '']);
      if (!owns()) return false;
      // mpv 官方明確說明硬體解碼的 frame ownership 會讓 reversal buffer
      // 失去約束，甚至耗盡 GPU 記憶體。只在倒播期間切軟解；正播仍保留 auto。
      await command(['set_property', 'hwdec', 'no']);
      if (!owns()) return false;
      await command(['set_property', 'play-direction', 'backward']);
      return owns();
    } catch (error) {
      // A failed backward setup must not strand the forward source with its
      // graph removed. A newer direction/source owns its own recovery.
      if (backward && owns()) {
        try { await restore(); } catch (restoreError) {}
      }
      throw error;
    }
  }

  function attachClient(connected, token) {
    client = connected;
    buffer = '';
    // Pipe chunk 不是 UTF-8 字元邊界；每條連線持有自己的半字元，
    // 避免中文 path 損毀後無法確認 file-loaded，也不沿用舊連線殘留。
    const decoder = new StringDecoder('utf8');
    connected.on('data', chunk => {
      if (connected !== client || token !== generation) return;
      buffer += decoder.write(chunk);
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (pendingCanvas?.commandSent && (message.event === 'playback-restart' || message.event === 'video-reconfig')) {
            if (message.event === 'playback-restart') pendingCanvas.restarted = true;
            refreshCanvas(pendingCanvas);
          }
          if (typeof message.request_id === 'number' && callbacks.has(message.request_id)) {
            const callback = callbacks.get(message.request_id);
            callbacks.delete(message.request_id);
            clearTimer(callback.timer);
            if (callback.requireSuccess && message.error !== 'success') {
              const error = new Error('mpv 命令失敗：' + (message.error || '無效的命令回覆'));
              error.code = 'MPV_COMMAND_REJECTED';
              callback.reject(error);
            } else {
              callback.onSuccess?.();
              callback.resolve(message.data ?? null);
            }
          } else if (message.event === 'start-file') {
            fileLoadPhase = { entryId: message.playlist_entry_id, loaded: false, restarted: false, ended: false };
          } else if (message.event === 'file-loaded') {
            if (fileLoadPhase) fileLoadPhase.loaded = true;
            maybeFinishFileLoad(pendingFileLoad);
            sendEvent(message);
          } else if (message.event === 'property-change' || message.event === 'end-file' || message.event === 'playback-restart') {
            const ready = pendingPlaybackReady;
            if (message.event === 'property-change' && ready && Object.hasOwn(ready.observers, message.name)
              && ready.observers[message.name] === message.id) {
              refreshPlaybackReady(ready, message.name !== 'time-pos');
              continue;
            }
            if (message.event === 'playback-restart') refreshPlaybackReady(ready);
            if (message.event === 'playback-restart' && fileLoadPhase?.loaded && !fileLoadPhase.ended) {
              fileLoadPhase.restarted = true;
              maybeFinishFileLoad(pendingFileLoad);
            } else if (message.event === 'end-file' && fileLoadPhase && message.playlist_entry_id === fileLoadPhase.entryId) {
              fileLoadPhase.ended = true;
              const reason = typeof message.reason === 'string' ? message.reason : 'end-file';
              const mpvError = typeof message.file_error === 'string' ? message.file_error : null;
              fileLoadPhase.loadError = loadFailure('MPV_LOAD_FAILED', 'mpv 來源載入失敗：' + (mpvError || reason),
                { reason, ...(mpvError ? { mpvError } : {}) });
              maybeFinishFileLoad(pendingFileLoad);
            }
            if (message.event === 'property-change' && message.name === 'duration') {
              refreshDurationForSession(fileLoadSession);
              continue;
            }
            if (message.event === 'property-change' && (message.name === 'time-pos' || message.name === 'pause'
              || MPV_BUFFERING_PROPERTIES.includes(message.name))) {
              const session=fileLoadSession;
              if(!session||session.client!==client||session.generation!==generation
                ||session.observers?.[message.name]!==message.id) continue;
              if(session.loading||!session.observersReady) session.pendingObserverEvents[message.name]=message;
              else if(message.name==='pause') refreshPauseForSession(session);
              else publishSourceProperty(session,message);
              continue;
            }
            if (message.event === 'property-change' && typeof message.data === 'number') {
              if (message.name === 'time-pos') message.data = sourceTime(message.data);
            }
            if (message.event === 'end-file') {
              const session = fileLoadSession;
              // A replaced entry may finish after the new entry has started.
              // Only the loadfile ACK's entry can identify this source, even
              // when two successive loads use exactly the same path.
              if (!session || session.client !== client || session.generation !== generation
                || session.entryId == null || message.playlist_entry_id !== session.entryId) continue;
              message.sourceSessionId = session.sourceSessionId;
              settlePlaybackReady(pendingPlaybackReady, new Error('mpv 播放已結束：' + (message.reason || 'end-file')));
            }
            observePresentationEvent(message);
            sendEvent(message);
          }
        } catch (error) {}
      }
    });
    connected.on('close', () => {
      if (connected !== client) return;
      detachClient({ destroy: false, emitDisconnected: true });
    });
  }

  function connectPipe(pipeName, token) {
    return new Promise((resolve, reject) => {
      let attempts = 0;
      let settled = false;
      const pipePath = '\\\\.\\pipe\\' + pipeName;
      const fail = error => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const tryConnect = () => {
        if (settled) return;
        if (token !== generation) return fail(new Error('mpv 啟動已被新的媒體取代'));
        let next;
        try { next = createConnection(pipePath); } catch (error) { next = null; }
        if (!next) {
          if (attempts++ < 20) { setTimer(tryConnect, 300); return; }
          return fail(new Error('mpv pipe connect timeout'));
        }
        next.once('connect', () => {
          if (settled) return;
          if (token !== generation) {
            try { next.destroy(); } catch (error) {}
            return fail(new Error('mpv 啟動已被新的媒體取代'));
          }
          settled = true;
          attachClient(next, token);
          resolve(next);
        });
        next.once('error', () => {
          try { next.destroy(); } catch (error) {}
          if (settled) return;
          if (attempts++ < 20) { setTimer(tryConnect, 300); return; }
          fail(new Error('mpv pipe connect timeout'));
        });
      };
      tryConnect();
    });
  }

  function createHostWindows() {
    const parent = mainWindow();
    if (!parent) throw new Error('mpv：主視窗尚未初始化');
    hostWin = new BrowserWindow({
      parent, frame: false, show: true, transparent: true,
      hasShadow: false, skipTaskbar: true, thickFrame: false,
      resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, focusable: false, acceptFirstMouse: false,
      webPreferences: {
        offscreen: false, backgroundThrottling: false,
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    hostShown = true;
    try { hostWin.setIgnoreMouseEvents(true, { forward: true }); } catch (error) {}
    try { hostWin.setMenu(null); } catch (error) {}
    hostWin.loadURL('data:text/html,<body style="margin:0;background:transparent"></body>');

    guideWin = new BrowserWindow({
      parent, frame: false, show: false, transparent: true,
      hasShadow: false, skipTaskbar: true, thickFrame: false,
      resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, focusable: false,
      webPreferences: {
        offscreen: false, backgroundThrottling: false, webSecurity: true,
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    /* guide 只有原生畫面上的視覺職責；所有 pointer 都穿透到主 renderer 的
       #imageLayer，避免兩條拖曳 state machine 競爭同一個 gesture。 */
    try { guideWin.setIgnoreMouseEvents(true, { forward: true }); } catch (error) {}
    try { guideWin.setMenu(null); } catch (error) {}
  }

  async function loadGuideDocument() {
    guideOwner = temporaryFiles.create('html');
    temporaryFiles.write(guideOwner, guideHtml);
    const guidePath = guideOwner.file;
    allowInternalDocument?.(guidePath);
    await guideWin.loadURL(url.pathToFileURL(guidePath).href);
  }

  async function launch(options = {}) {
    const { src, bounds, audio } = options;
    if (disposed) throw new Error('mpv 宿主已關閉');
    if (!supported?.()) throw new Error('目前 macOS 版不啟用 Windows 專用的 mpv 嵌入');
    if (typeof src !== 'string' || !src) throw new Error('mpv：來源路徑無效');
    if (Object.hasOwn(options, 'projectCanvas')) {
      const canvas = options.projectCanvas;
      if (canvas !== null && !validProjectCanvas(canvas)) throw new TypeError('專案畫布尺寸無效');
      // Receive this source's snapshot before quit cancels old setters. Their
      // rollback is now stale; any later UI setter still advances this revision.
      projectCanvas = canvas === null ? null : { width: canvas.width, height: canvas.height };
      canvasRevision++;
    }
    quit();
    const token = ++generation;
    const exe = detect();
    if (!exe) throw new Error('找不到 mpv，請安裝 mpv 或設定 MPV_PATH 環境變數（https://mpv.io）');

    let startupSession = null;
    try {
      const info = describeSource ? await describeSource(src) : null;
      if (token !== generation) throw new Error('mpv 啟動已被新的媒體取代');
      sourceClock = info?.video || null;
      createHostWindows();
      await loadGuideDocument();
      // loadURL yields while quit()/launch() can transfer ownership of the shared
      // windows. A stale launch must stop before touching that newer host or spawning.
      if (token !== generation) throw new Error('mpv 啟動已被新的媒體取代');
      visible = true;
      applyBounds(bounds);
      if (timecodeWatermark) {
        applyTimecodeWatermark();
        showGuide();
      }

      const handle = hostWin.getNativeWindowHandle();
      const hwnd = handle.length >= 8 ? handle.readBigUInt64LE(0).toString() : handle.readUInt32LE(0).toString();
      ensureTmp?.();
      const logOwner = openProcessLog();
      processLog = logOwner;
      // quit() 會先要求舊 child 結束，但舊 named pipe 可能還活著。同一毫秒
      // 換片時必須使用新的位址，否則新連線可能接到舊 mpv。
      const pipeName = 'subtool-mpv-' + process.pid + '-' + token + '-' + now();
      const perf = getPerformanceProfile?.() || null;
      const demuxerMaxBytes = effectiveDemuxerMaxBytes(src);
      const demuxerBackBytes = effectiveDemuxerBackBytes();
      const readaheadSecs = perf?.mpvReadaheadSecs || 30;
      const args = [
        '--wid=' + hwnd,
        '--input-ipc-server=\\\\.\\pipe\\' + pipeName,
        '--no-config', '--no-terminal', '--no-osc',
        '--no-input-default-bindings', '--input-vo-keyboard=no', '--cursor-autohide=no',
        '--vo=gpu', '--gpu-context=d3d11', '--hwdec=auto',
        ...(perf?.mpvFastScale ? ['--scale=bilinear', '--dscale=bilinear'] : []),
        '--keep-open=always', '--idle=yes', '--pause', '--hr-seek=yes', '--hr-seek-framedrop=no',
        '--sub-delay=' + playerTime(0),
        // 反向播放需要把 GOP 先正向解碼再倒序交給 VO。cache 與 decode queue
        // 若未明確開啟，長 GOP／廣播容器會在每一批之間反覆停住。
        // NAS／SMB 原片以 512MiB demuxer cache、30 秒預讀與音訊解碼佇列吸收網路抖動；
        // 低配備模式則縮減快取上限與預讀秒數以減少 8 GB 機器的分頁交換。
        '--cache=yes', '--vd-queue-enable=yes', '--ad-queue-enable=yes', '--ad-queue-max-secs=3',
        `--stream-buffer-size=${streamBufferSizeForSource(src)}`, '--cache-pause-wait=0.35',
        `--demuxer-max-bytes=${demuxerMaxBytes}`,
        `--demuxer-max-back-bytes=${demuxerBackBytes}`,
        `--demuxer-readahead-secs=${readaheadSecs}`, '--demuxer-backward-playback-step=10', '--sid=no',
      ];
      const fontDir = fontsDir?.();
      if (fontDir) args.push('--sub-fonts-dir=' + fontDir, '--embeddedfonts=no');
      const sourceAudio = Array.isArray(info?.audio) ? info.audio : audio;
      if (Array.isArray(sourceAudio) && sourceAudio.length > 1) {
        const aids = [];
        for (let i = 0; i < sourceAudio.length; i++) aids.push(`[aid${i + 1}]`);
        sourceAudioGraph = `${aids.join('')}amix=inputs=${sourceAudio.length}:normalize=0[ao]`;
        args.push('--lavfi-complex=' + sourceAudioGraph);
      }
      const spawned = spawn(exe, args, { windowsHide: true, detached: false, stdio: ['ignore', 'ignore', logOwner ? 'pipe' : 'ignore'] });
      proc = spawned;
      const childClosed = new Promise(resolve => spawned.once('close', resolve));
      liveChildren.add(childClosed);
      void childClosed.then(() => { liveChildren.delete(childClosed); cleanRetiredFiles(); resumeIfIdle(); });
      if (logOwner && spawned.stderr) {
        logOwner.source = spawned.stderr;
        spawned.stderr.pipe(logOwner.stream);
      }
      log('[mpv] launch wid=' + hwnd + ' bounds=' + JSON.stringify(rect) + ' src=' + src);
      spawned.on('error', error => {
        log('[mpv] spawn error:', error && error.message);
        closeProcessLog(logOwner);
      });
      spawned.on('close', code => {
        closeProcessLog(logOwner);
        if (proc !== spawned) return;
        log('[mpv] proc closed, code=' + code);
        proc = null;
        // child 自行崩潰／結束時，pipe 的 close 有時不會及時到；不能讓原生
        // host／guide 留在主視窗上方變成一塊透明卻攔截 z-order 的殼。
        generation++;
        detachClient({ emitDisconnected: true });
        destroyWindows();
      });
      await connectPipe(pipeName, token);
      if (token !== generation) throw new Error('mpv 啟動已被新的媒體取代');
      client.write(JSON.stringify({ command: ['observe_property', 3, 'duration'] }) + '\n');
      // Load only after attaching the pipe: CLI playback could finish its initial
      // file-loaded/restart before a client connects. --pause stays in force, and
      // the first load preserves the launch's multi-aid graph (unlike loadFile).
      startupSession = { client, generation: token, path: src, audio: info?.audio, loading: true, awaitingPositioning:false, sourceSessionId: randomBytes(16).toString('hex') };
      fileLoadSession = startupSession;
      const ready = waitForFileLoad(startupSession, { firstFrame: true });
      const receipt = await send(['loadfile', src, 'replace'], true, { requireSuccess: true });
      acknowledgeFileLoad(startupSession, receipt);
      const loaded = await ready;
      if (token !== generation || fileLoadSession !== startupSession) throw new Error('mpv 啟動已被新的媒體取代');
      if (!loaded) {
        const error = new Error('mpv 初始畫格未就緒' + (startupSession.loadError ? '：' + startupSession.loadError.message : ''));
        error.code = startupSession.loadError?.code || 'MPV_LOAD_FAILED';
        throw error;
      }
      if (!await installSourceObservers(startupSession)) throw new Error('mpv 啟動已被新的媒體取代');
      const duration = await send(['get_property', 'duration'], true);
      if (token !== generation || fileLoadSession !== startupSession) throw new Error('mpv 啟動已被新的媒體取代');
      await applyLatestProjectCanvas(startupSession);
      if (token !== generation || fileLoadSession !== startupSession) throw new Error('mpv 啟動已被新的媒體取代');
      startupSession.loading = false;
      publishPendingSourceProperties(startupSession);
      if (startupSession.durationAgain) { startupSession.durationAgain = false; refreshDurationForSession(startupSession); }
      return { ok: true, duration: readySourceDuration(duration, info), sourceSessionId: startupSession.sourceSessionId };
    } catch (error) {
      if (token === generation && (!startupSession || fileLoadSession === startupSession)) quit();
      throw error;
    }
  }

  function setVisible(nextVisible) {
    visible = !!nextVisible;
    if (!alive(hostWin)) return false;
    if (visible) {
      if (rect) return applyBounds(rect);
      try { syncWindowVisibility(); } catch (error) { hideWindows(); return false; }
    } else hideWindows();
    return true;
  }

  function reapplyBounds() {
    return !!(alive(hostWin) && rect && applyBounds(rect));
  }

  function showForParentRestore() {
    parentHidden = false;
    if (!alive(hostWin) || !visible) return false;
    // Electron can automatically hide owned windows on minimize without going
    // through hideWindows(), so our last requested state is not evidence here.
    hostShown = false;
    return reapplyBounds();
  }

  function hideForParent() {
    parentHidden = true;
    hideWindows();
  }

  function setGuide(raw) {
    const values = raw && [raw.x, raw.y, raw.w, raw.h];
    if (!values || values.some(value => !Number.isFinite(value)) || raw.w <= 0 || raw.h <= 0) {
      guide = null;
      if (alive(guideWin)) {
        executeGuide('window.setGuide(null)');
        if (!guideHasVisibleContent()) safeHide(guideWin);
      }
      return false;
    }
    guide = { x: +raw.x, y: +raw.y, w: +raw.w, h: +raw.h };
    if (!alive(guideWin)) return true;
    executeGuide(`window.setGuide(${JSON.stringify(guide)})`);
    showGuide();
    return true;
  }

  function setImageGuide(data) {
    imageItems = normaliseImageGuideItems(data);
    const rawRect = data && typeof data === 'object' ? data.rect : null;
    const imageRect = rawRect && [rawRect.x, rawRect.y, rawRect.w, rawRect.h].every(Number.isFinite)
      ? { x: +rawRect.x, y: +rawRect.y, w: +rawRect.w, h: +rawRect.h }
      : null;
    if (!alive(guideWin)) return true;
    executeGuide(`window.setImages(${JSON.stringify(imageItems)}, ${JSON.stringify(imageRect)})`);
    if (guideHasVisibleContent()) {
      showGuide();
    } else {
      safeHide(guideWin);
    }
    return true;
  }

  function applyTimecodeWatermark() {
    return executeGuide(`window.setTimecodeWatermark(${JSON.stringify(timecodeWatermark)}, ${JSON.stringify(timecodeWatermarkRect)})`);
  }

  function setTimecodeWatermark(raw) {
    const next = normaliseTimecodeWatermark(raw);
    if (!next.ok) return false;
    const changed = timecodeWatermark !== next.text || !sameRect(timecodeWatermarkRect, next.rect);
    timecodeWatermark = next.text;
    timecodeWatermarkRect = next.rect;
    if (!alive(guideWin)) return true;
    if (changed) applyTimecodeWatermark();
    if (timecodeWatermark) showGuide();
    else if (!guideHasVisibleContent()) safeHide(guideWin);
    return true;
  }

  function writeSubtitleFile(assText) {
    if (subOwner) {
      try { temporaryFiles.write(subOwner, assText || ''); return subOwner.file; }
      catch (error) {
        // A replaced or unavailable file must never be reopened for writing.
        // Give mpv a fresh track instead of losing future live updates.
        retiredFiles.add(subOwner);
        subOwner = null;
      }
    }
    try {
      subOwner = temporaryFiles.create('ass');
      temporaryFiles.write(subOwner, assText || '');
      return subOwner.file;
    } catch (error) {
      temporaryFiles.remove(subOwner);
      subOwner = null;
      throw error;
    }
  }

  async function applySubtitles(assText, current) {
    const file = writeSubtitleFile(assText);
    for (let attempt = 0; ; attempt++) {
      // sub-add 的 ACK 不帶字幕軌 ID。以此來源真正載入的外部檔辨認自己的軌，
      // 才能在 sid 已切換、失敗重試或同一個 mpv 換片後，仍更新正確的字幕。
      const tracks = await send(['get_property', 'track-list'], true, { requireSuccess: true });
      if (!current()) return false;
      const track = tracks.find(t => t.type === 'sub' && t.external
        && canonicalMpvPath(t['external-filename']) === canonicalMpvPath(file));
      try {
        if (track) {
          // mpv 在執行期修改 lavfi-complex（多音軌混音／倒播切回）後會將外掛字幕的
          // selected 清成 false 但殘留舊的 sid 指標；若直接 sub-reload，mpv 會把 sid 設成
          // 無效值並停留在舊 ASS（導致安全框與字幕編輯均無法刷新）。當目前無任何字幕軌被
          // 選取時，先重置 sid=no → sid=track.id 再執行 sub-reload。
          if (track.selected === false && !tracks.some(t => t.type === 'sub' && t.selected)) {
            await send(['set_property', 'sid', 'no'], true, { requireSuccess: true });
            if (!current()) return false;
            await send(['set_property', 'sid', track.id], true, { requireSuccess: true });
            if (!current()) return false;
          }
          // mpv 會選取重新載入的軌；若另有字幕，重載後的 ID 也可能改變。
          await send(['sub-reload', track.id], true, { requireSuccess: true });
        } else {
          await send(['sub-add', file, 'select'], true, { requireSuccess: true });
        }
        return current();
      } catch (error) {
        if (!current()) return false;
        if (attempt || error.code !== 'MPV_COMMAND_REJECTED') throw error;
      }
    }
  }

  function subtitleProperty(session, key, value, initial) {
    const properties = session.subtitleProperties ??= new Map();
    const previous = properties.get(key);
    if (previous?.value === value) return previous.pending;
    if (!previous && value === initial) return null;
    const entry = { value, pending: null };
    properties.set(key, entry);
    entry.pending = send(['set_property', key, value], true, { requireSuccess: true }).then(() => {
      entry.pending = null;
    }).catch(error => {
      // The write may have reached mpv. Retry this unconfirmed property even
      // for its default value, without touching a newer in-flight write.
      if (properties.get(key) === entry) entry.value = null;
      throw error;
    });
    return entry.pending;
  }

  function syncSubtitleDelay(session) {
    if (!session) return null;
    const clock = session.subtitleClock;
    let delay = playerTime(0);
    if (clock) {
      const hold = session.subtitleHold || 0;
      const sample = (session.subtitlePosition ?? clock.origin) - hold;
      // mpv stores sub-speed as float32 and sub-delay as double. Correct the
      // accumulated rate error at the current source PTS for long timelines.
      const drift = (sample - clock.origin) * (1 - Math.fround(clock.speed) / clock.speed);
      delay = playerClockTime(clock.origin, sourceClock) + hold + drift;
    }
    return subtitleProperty(session, 'sub-delay', Number(delay.toFixed(7)), clock ? null : playerTime(0));
  }

  function releaseSubtitleHold(session) {
    if (!session) return;
    session.subtitleTarget = null;
    if (!session.subtitleHold) return;
    session.subtitleHold = 0;
    void syncSubtitleDelay(session)?.catch(error => log('[mpv] 字幕時鐘更新失敗：', error.message));
  }

  async function setSubtitles(assText, sourceSessionId = fileLoadSession?.sourceSessionId, clock) {
    const session = fileLoadSession;
    if (!ownsReadySource(session) || sourceSessionId !== session.sourceSessionId) return false;
    if (clock != null && (!Number.isFinite(clock.origin) || !Number.isFinite(clock.speed)
      || clock.speed < 0.1 || clock.speed > 10)) return false;
    const request = Symbol();
    session.subtitleRequest = request;
    const current = () => ownsReadySource(session) && session.subtitleRequest === request;
    // ASS 暫存檔直到上一筆 ACK 才能覆寫；等待期間只提交最新一次面板輸入。
    if (subtitleWork) await subtitleWork;
    if (!current()) return false;
    const work = (async () => {
      session.subtitleClock = clock;
      const speed = subtitleProperty(session, 'sub-speed', clock?.speed ?? 1, clock ? null : 1);
      const delay = syncSubtitleDelay(session);
      if (speed || delay) await Promise.all([speed, delay]);
      return current() && applySubtitles(assText, current);
    })().catch(error => {
      if (current()) log('[mpv] 字幕更新失敗：', error.message);
      return false;
    });
    subtitleWork = work;
    try { return await work; }
    finally { if (subtitleWork === work) subtitleWork = null; }
  }

  async function loadFile(filePath) {
    cancelCanvas();
    cancelPlaybackReady();
    if (!client) return failedLoadResult({ loadError: loadFailure('MPV_DISCONNECTED', 'mpv 播放連線已中斷') });
    directionGeneration++;
    settleFileLoad(false);
    const previousSource = fileLoadSession?.loading ? null : fileLoadSession;
    cancelAudioMix(fileLoadSession);
    if(fileLoadSession?.loading) releaseSourceObservers(fileLoadSession);
    const session = { client, generation, path: filePath, loading: true, awaitingPositioning:true, sourceSessionId: randomBytes(16).toString('hex') };
    fileLoadSession = session;
    const current = () => session === fileLoadSession && session.client === client && session.generation === generation;
    const superseded = () => failedLoadResult(session);
    // 同一個 mpv process 會沿用 pipe，但舊來源的呈現請求絕不可由新來源的
    // time-pos／playback-restart 完成。
    cancelPresent();
    let info;
    try {
      info = describeSource ? await describeSource(filePath) : null;
    } catch (error) {
      // A rejected probe has not changed mpv's source or its saved audio graph.
      if (current()) {
        fileLoadSession = previousSource;
        if(!previousSource) for(const old of [...sourceObserverSessions]) releaseSourceObservers(old);
      }
      throw error;
    }
    if (!current()) return superseded();
    session.audio = info?.audio;
    await send(['set_property', 'pause', true]);
    if (!current()) return superseded();
    sourceAudioGraph = '';
    await send(['set_property', 'lavfi-complex', '']);
    if (!current()) return superseded();
    log('[mpv] loadfile:', filePath);
    sourceClock = info?.video || null;
    // A superseded probe can leave no previous ready session while mpv still
    // carries that file's speed. Every replacement takes its own baseline.
    await send(['set_property', 'sub-speed', 1]);
    if (!current()) return superseded();
    await send(['set_property', 'sub-delay', playerTime(0)]);
    if (!current()) return superseded();
    await send(['set_property', 'stream-buffer-size', streamBufferSizeForSource(filePath)]);
    if (!current()) return superseded();
    await send(['set_property', 'demuxer-max-bytes', effectiveDemuxerMaxBytes(filePath)]);
    if (!current()) return superseded();
    for(const old of [...sourceObserverSessions]) if(old!==session) releaseSourceObservers(old);
    // 建立 waiter 後才送命令，避免快速載入的 file-loaded 先於 command ack 到達。
    const ready = waitForFileLoad(session, { firstFrame: !!projectCanvas || !!canvasFilter });
    try {
      const receipt = await send(['loadfile', filePath, 'replace'], true, { requireSuccess: true });
      acknowledgeFileLoad(session, receipt);
    } catch (error) {
      if (!current()) return failedLoadResult(session);
      settleFileLoad(false);
      throw error;
    }
    if (!await ready || !current()) {
      log('[mpv] loadfile: matching source load did not complete:', filePath);
      return failedLoadResult(session);
    }
    // loadfile reuses the process, but every input graph belongs to one source.
    // Rebuild all native streams while still paused, before accepting mixer IPC.
    if (Array.isArray(session.audio) && session.audio.length > 1) {
      const inputs = session.audio.map((_, index) => `[aid${index + 1}]`).join('');
      const graph = `${inputs}amix=inputs=${session.audio.length}:normalize=0[ao]`;
      await send(['set_property', 'lavfi-complex', graph], true, { requireSuccess: true });
      if (!current()) return superseded();
      sourceAudioGraph = graph;
    }
    if (!await installSourceObservers(session)) return superseded();
    const duration = await send(['get_property', 'duration'], true);
    if (!current()) return superseded();
    await applyLatestProjectCanvas(session);
    if (!current()) return superseded();
    session.loading = false;
    publishPendingSourceProperties(session);
    if (session.durationAgain) { session.durationAgain = false; refreshDurationForSession(session); }
    return { ok: true, duration: readySourceDuration(duration, info), sourceSessionId: session.sourceSessionId };
  }

  return {
    detect,
    audioMix,
    logPath: () => lastLogFile && (temporaryFiles.owns?.(lastLogFile) ?? true) ? lastLogFile.file : null,
    launch,
    quit,
    dispose: quit,
    disposeAndWait,
    resume,
    setBounds: applyBounds,
    setViewport,
    setProjectCanvas,
    setVisible,
    reapplyBounds,
    showForParentRestore,
    hideForParent,
    setGuide,
    setImageGuide,
    setTimecodeWatermark,
    clearTimecodeWatermark: () => setTimecodeWatermark(null),
    setSubtitles,
    setSubVisible: value => send(['set_property', 'sub-visibility', !!value]),
    loadFile,
    // time-pos 讓最新目標立即取代舊目標，適合一般連續逐格；少數 HEVC MP4 在
    // frame boundary 會把 time-pos 呈現到下一格，改用 mpv 的 absolute+exact command。
    seek: async (time, { exact = false, subtitleTarget = time } = {}) => {
      cancelPlaybackReady();
      const session=fileLoadSession;
      if (playerPaused && session) session.subtitleTarget = subtitleTarget;
      else releaseSubtitleHold(session);
      const positioningGeneration=session?(session.positioningGeneration=(session.positioningGeneration||0)+1):0;
      const command=exact?['seek',playerTime(time),'absolute+exact']:['set_property','time-pos',playerTime(time)];
      const result=await send(command,true,{requireSuccess:true,onSuccess:()=>{
        if(session===fileLoadSession&&session?.positioningGeneration===positioningGeneration) session.awaitingPositioning=false;
      }});
      if (playerPaused && session?.subtitleClock && session === fileLoadSession && session.positioningGeneration === positioningGeneration) {
        const raw = await send(['get_property','time-pos'],true,{requireSuccess:true});
        if (Number.isFinite(raw) && playerPaused && session === fileLoadSession && session.positioningGeneration === positioningGeneration) {
          session.subtitlePosition = sourceTime(raw);
          session.subtitleHold = session.subtitlePosition - subtitleTarget;
          await syncSubtitleDelay(session);
        }
      }
      return result;
    },
    present,
    cancelPresent,
    screenshot: async (filePath, { videoOnly = false } = {}) => {
      while (pendingCanvas) await pendingCanvas.promise;
      const session = fileLoadSession, revision = canvasRevision, frame = canvasFrame;
      const canvas = projectCanvas && { ...projectCanvas };
      if (session?.loading || !canvasFrameReady) throw new Error('mpv 來源或畫布畫格尚未就緒');
      await send(['screenshot-to-file', filePath, videoOnly ? 'video' : 'subtitles'], true, { requireSuccess: true });
      if (session !== fileLoadSession || revision !== canvasRevision) throw new Error('mpv 截圖來源或畫布已變更');
      return { ok: true, projectCanvas: canvas, ...(frame || {}) };
    },
    play: (options = {}) => {
      cancelPlaybackReady();
      const commandGeneration=++playbackCommandGeneration,session=fileLoadSession,previousPaused=playerPaused;
      if (options?.waitForReady === true && (!client || !session || session.loading)) {
        return Promise.reject(new Error('mpv 尚未連線或來源尚未完成載入'));
      }
      if(fileLoadSession) fileLoadSession.playbackIntentId=typeof options?.intentId==='string'?options.intentId:null;
      // Keep the ordered play/pause intent for presentation; a late ACK must
      // not overwrite a newer pause. Normal play proves command acceptance;
      // external audio followers opt into actual playback-core readiness.
      playerPaused = false;
      releaseSubtitleHold(session);
      const ready = options?.waitForReady === true ? beginPlaybackReady(session, commandGeneration) : null;
      const accepted = send(['set_property', 'pause', false], true, { requireSuccess: true }).catch(error=>{
        if(commandGeneration===playbackCommandGeneration&&session===fileLoadSession) playerPaused=previousPaused;
        throw error;
      });
      if (!ready) return accepted;
      void accepted.then(() => {
        if (!ownsPlaybackReady(ready.request)) return;
        ready.request.acknowledged = true;
        refreshPlaybackReady(ready.request);
      }).catch(error => settlePlaybackReady(ready.request, error));
      return ready.promise;
    },
    pause: (options = {}) => {
      cancelPlaybackReady();
      const commandGeneration=++playbackCommandGeneration,session=fileLoadSession,previousPaused=playerPaused;
      if(fileLoadSession) fileLoadSession.playbackIntentId=typeof options?.intentId==='string'?options.intentId:null;
      playerPaused = true;
      return send(['set_property', 'pause', true],true,{requireSuccess:true}).catch(error=>{
        if(commandGeneration===playbackCommandGeneration&&session===fileLoadSession) playerPaused=previousPaused;
        throw error;
      });
    },
    direction: setDirection,
    // The renderer uses this acknowledgment as the handoff boundary before
    // starting another audio carrier. Pipe writes alone do not prove mpv has
    // applied the mute, and a disconnected player must not report success.
    mute: value => send(['set_property', 'mute', value], true, { requireSuccess: true }),
    rate: value => send(['set_property', 'speed', value]),
    brightness: value => send(['set_property', 'brightness', Math.max(-100, Math.min(0, Math.round(value)))]),
    isPresent: () => alive(hostWin),
    snapshot: () => {
      let hostRendererPid = null, guideRendererPid = null;
      try { if (alive(hostWin)) hostRendererPid = hostWin.webContents?.getOSProcessId?.() || null; } catch (_) {}
      try { if (alive(guideWin)) guideRendererPid = guideWin.webContents?.getOSProcessId?.() || null; } catch (_) {}
      return {
        visible,
        hasHostWindow: alive(hostWin),
        hasGuideWindow: alive(guideWin),
        hostRendererPid,
        guideRendererPid,
        hasClient: !!client,
        hasProcess: !!proc,
        mpvPid: proc?.pid || null,
        sourcePath: fileLoadSession?.path || null,
        rect,
      };
    },
  };
}

module.exports = { createMpvHost };
