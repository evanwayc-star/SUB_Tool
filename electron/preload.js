/* ==============================================================================
   SUB Tool — Module Architecture Protection ("electron/preload.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作或狀態覆寫。
============================================================================== */
/* SUB Tool — preload：以 contextBridge 安全暴露桌面能力給前端 (window.subtool) */
const { contextBridge, ipcRenderer, webUtils } = require('electron');
const isProjectFilePath = filePath => typeof filePath === 'string' && /\.(subtool|json)$/i.test(filePath);
const MAX_SPEECH_WAV_BYTES = 20_000_000;
const isSpeechCompressionRequestId = value => typeof value === 'string' && /^speech-[A-Za-z0-9_-]{1,96}$/.test(value);
const isSpeechAudioRequestId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const isVocalWaveRequestId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const readSourceFingerprint = (channel,source) => {
  if (typeof source !== 'string' || !source.trim() || source.length > 32767 || source.includes('\0')) throw new TypeError('缺少有效的母素材路徑');
  return ipcRenderer.invoke(channel, source);
};

contextBridge.exposeInMainWorld('subtool', {
  isDesktop: true,
  platform: typeof process === 'object' && process ? process.platform : '',
  status:       waitForEncoder => ipcRenderer.invoke('app:status', waitForEncoder === true),
  processes:    () => ipcRenderer.invoke('app:processes'),
  // 拖放的 File 物件 → 絕對路徑（Electron 32 起 File.path 已移除，官方替代為 webUtils.getPathForFile）。
  // 只接受真正的 File 物件，無法被字串偽造；解析失敗回 null，呼叫端退回瀏覽器路徑。
  getFilePath:  (file) => { try { return webUtils.getPathForFile(file) || null; } catch (e) { return null; } },
  // 由 preload 自真實 File 取路徑後才送主程序授權，renderer 無法傳入任意字串擴張能力範圍。
  authorizeDroppedFile: (file) => {
    try {
      const p = webUtils.getPathForFile(file);
      return p && !isProjectFilePath(p) ? ipcRenderer.invoke('fs:authorizeDroppedFile', p) : Promise.resolve(null);
    } catch (e) { return Promise.resolve(null); }
  },
  openDroppedProject: (file) => {
    try {
      const projectPath = webUtils.getPathForFile(file);
      return projectPath && isProjectFilePath(projectPath)
        ? ipcRenderer.invoke('project:openDroppedFile', projectPath)
        : Promise.resolve(null);
    } catch (error) { return Promise.resolve(null); }
  },
  fileURL:      (p) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('fs:fileURL', p); },
  stat:         (p) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('fs:stat', p); },
  listDir:      (p) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('fs:listDir', p); },
  findRelinkTarget: (projectPath, oldMediaPath) => ipcRenderer.invoke("fs:findRelinkTarget", { projectPath, oldMediaPath }),
  showItemInFolder: (p) => { if(typeof p!=="string") throw new TypeError("path must be a string"); return ipcRenderer.invoke("app:showItemInFolder", p); },
  showSourceInFolder: (p) => { if(typeof p!=="string") throw new TypeError("path must be a string"); return ipcRenderer.invoke("app:showSourceInFolder", p); },
  fontsList:    () => ipcRenderer.invoke('fonts:list'), // v4.25.4 字幕字型：掃 <專案根>/font/
  openMedia:    () => ipcRenderer.invoke('dialog:openMedia'),
  openAudio:    () => ipcRenderer.invoke('dialog:openAudio'),
  openProject:  () => ipcRenderer.invoke('dialog:openProject'),
  /* 最近開啟：清單由主程序持有並持久化。開啟時只送【索引】——
     renderer 給不了路徑，所以沒有「叫主程序讀任意檔案」的路。 */
  recentProjects:   () => ipcRenderer.invoke('project:recentList'),
  openRecentProject: (token) => ipcRenderer.invoke('project:openRecent', token),
  pinRecentProject: (token, pinned) => ipcRenderer.invoke('project:pinRecent', { token, pinned }),
  pruneMissingRecentProjects: () => ipcRenderer.invoke('project:pruneMissingRecent'),
  clearRecentProjects: (options) => ipcRenderer.invoke('project:clearRecent', options && typeof options === 'object' ? { keepPinned: Boolean(options.keepPinned) } : undefined),
  saveProjectDraft: (record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('草稿資料格式無效');
    return ipcRenderer.invoke('project:draftSave', {
      id: record.id,
      name: record.name,
      projectName: record.projectName,
      savedAt: record.savedAt,
      payload: record.payload,
    });
  },
  listProjectDrafts: () => ipcRenderer.invoke('project:draftList'),
  openProjectDraft: (id) => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new TypeError('無效的草稿識別碼');
    return ipcRenderer.invoke('project:draftOpen', id);
  },
  removeProjectDraft: (id) => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new TypeError('無效的草稿識別碼');
    return ipcRenderer.invoke('project:draftRemove', id);
  },
  saveProject:  (name, b64) => ipcRenderer.invoke('dialog:saveProject', { name, b64 }),
  importSub:    (kind) => ipcRenderer.invoke('dialog:importSub', kind),
  exportSub:    (name, b64, ext) => ipcRenderer.invoke('dialog:exportSub', { name, b64, ext }),
  exportDirectory: (files) => ipcRenderer.invoke('dialog:exportDirectory', files),
  importDirectory: () => ipcRenderer.invoke('dialog:importDirectory'),
  importFont:   () => ipcRenderer.invoke('dialog:importFont'),
  exportVideo:  (opts) => ipcRenderer.invoke('ffmpeg:exportVideo', opts),
  beginDeliveryTargetRequest: requestId => ipcRenderer.invoke('delivery:beginTargetRequest', requestId),
  prepareDeliveryTargets: (paths, requestId, ticket) => ipcRenderer.invoke('delivery:prepareTargets', { paths, requestId, ticket }),
  cancelDeliveryTargetRequest: (requestId, ticket) => ipcRenderer.invoke('delivery:cancelTargetRequest', { requestId, ticket }),
  finishDeliveryTargetRequest: (requestId, ticket) => ipcRenderer.invoke('delivery:finishTargetRequest', { requestId, ticket }),
  releaseDeliveryTargets: id => ipcRenderer.invoke('delivery:releaseTargets', id),
  stopExport:   (jobId) => ipcRenderer.invoke('ffmpeg:stopExport', jobId),
  openQueueMonitor: () => ipcRenderer.invoke('queue:openMonitor'),
  probe:        (p) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('ffprobe', p); },
  readAudioMeter: ({ path, time, rate, mixes }) => ipcRenderer.invoke('audio:meterRead', { path, time, rate, mixes }),
  stopAudioMeter: () => ipcRenderer.invoke('audio:meterStop'),
  clipFrame:    (request) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('缺少固定畫面參數');
    const { path, time, fps } = request;
    if (typeof path !== 'string' || !path.trim() || path.length > 32767 || path.includes('\0')) throw new TypeError('缺少有效的母素材路徑');
    if (typeof time !== 'number' || !Number.isFinite(time) || time < 0) throw new RangeError('固定畫面來源時間必須是非負有限秒數');
    if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0 || fps > 240) throw new RangeError('固定畫面 FPS 必須大於 0 且不超過 240');
    return ipcRenderer.invoke('ffmpeg:clipFrame', { path, time, fps });
  },
  makeProxy:    (p, duration) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('ffmpeg:proxy', { path: p, duration }); },
  reverseAudio: (request) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('缺少反向音訊參數');
    const { path, in: start, out: end, sourceStream = 0 } = request;
    if (typeof path !== 'string' || !path.trim() || path.length > 32767 || path.includes('\0')) throw new TypeError('缺少有效的來源路徑');
    if (typeof start !== 'number' || !Number.isFinite(start) || start < 0
      || typeof end !== 'number' || !Number.isFinite(end) || end <= start) throw new RangeError('反向音訊來源範圍必須是遞增的有限秒數');
    if (!Number.isInteger(sourceStream) || sourceStream < 0 || sourceStream > 255) throw new TypeError('無效的來源音訊串流');
    return ipcRenderer.invoke('audio:reverse-clip', { path, in: start, out: end, sourceStream });
  },
  extractAudio: (p, idx, duration, codec) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('ffmpeg:extractAudio', { path: p, idx, duration, codec }); },
  waveAudio:    (p, duration) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('ffmpeg:waveAudio', { path: p, duration }); },
  vocalWaveFingerprint: source => readSourceFingerprint('audio:vocal-wave-fingerprint',source),
  vocalWavePeaks: (source, descriptor, peaks) => {
    if (typeof source !== 'string' || !source.trim() || source.length > 32767 || source.includes('\0')
      || typeof descriptor !== 'string' || descriptor.length > 2048) throw new TypeError('人聲波形參數無效');
    if (peaks !== undefined && (!(peaks instanceof Float32Array) || peaks.byteLength > 86400 * 100 * 8))
      throw new TypeError('人聲波形大小無效');
    return ipcRenderer.invoke('audio:vocal-wave-peaks', {path:source,descriptor,peaks});
  },
  audioSourceFingerprint: source => readSourceFingerprint('audio:source-fingerprint',source),
  vocalWaveChunk: (request) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('缺少人聲波形片段參數');
    const { path, start, duration, requestId, sourceStream = 0, sourceChannel = null } = request;
    if (typeof path !== 'string' || !path.trim() || path.length > 32767 || path.includes('\0')) throw new TypeError('缺少有效的母素材路徑');
    if (!isVocalWaveRequestId(requestId)) throw new TypeError('人聲波形 requestId 格式不正確');
    if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) throw new RangeError('人聲波形開始時間必須是非負有限秒數');
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || duration > 36) throw new RangeError('人聲波形片段必須大於 0 且不超過 36 秒');
    if (!Number.isInteger(sourceStream) || sourceStream < 0 || sourceStream > 255) throw new TypeError('無效的來源音訊串流');
    if (sourceChannel !== null && (!Number.isInteger(sourceChannel) || sourceChannel < 0 || sourceChannel > 63)) throw new TypeError('無效的來源音訊聲道');
    return ipcRenderer.invoke('audio:vocal-wave-chunk', { path, start, duration, requestId, sourceStream, sourceChannel });
  },
  cancelVocalWaveChunk: (requestId) => {
    if (!isVocalWaveRequestId(requestId)) throw new TypeError('人聲波形 requestId 格式不正確');
    return ipcRenderer.invoke('audio:vocal-wave-cancel', { requestId });
  },
  detectSceneCuts: (request) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('缺少鏡頭切換偵測參數');
    const { path, requestId, force = false } = request;
    if (typeof path !== 'string' || !path.trim() || path.length > 32767 || path.includes('\0')) throw new TypeError('缺少有效的母素材路徑');
    if (!isVocalWaveRequestId(requestId)) throw new TypeError('鏡頭切換偵測 requestId 格式不正確');
    if (typeof force !== 'boolean') throw new TypeError('鏡頭切換偵測 force 必須是布林值');
    return ipcRenderer.invoke('video:scene-cuts', { path, requestId, force });
  },
  cancelSceneCuts: (requestId) => {
    if (!isVocalWaveRequestId(requestId)) throw new TypeError('鏡頭切換偵測 requestId 格式不正確');
    return ipcRenderer.invoke('video:scene-cuts-cancel', { requestId });
  },
  onSceneCutProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('video:scene-cuts-progress', listener);
    return () => ipcRenderer.removeListener('video:scene-cuts-progress', listener);
  },
  normalizeAudio: (p, options, duration, requestId) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('audio:normalize', { path: p, options, duration, requestId }); },
  audioNormalizationSourceEvidence: true,
  cancelAudioNormalization: requestId => ipcRenderer.invoke('audio:normalize-cancel', { requestId }),
  releaseAudioEffect: id => ipcRenderer.invoke('audio:release-effect',id),
  audioEffectPeaks: options => ipcRenderer.invoke('audio:effect-peaks',options),
  analyzeAudioLoudness: (p, duration, requestId) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('audio:analyzeLoudness', { path: p, duration, requestId }); },
  onAudioNormalizeProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('audio:normalize-progress', handler);
    return () => ipcRenderer.removeListener('audio:normalize-progress', handler);
  },
  cleanupAudio: (p) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('ffmpeg:cleanup', { path: p }); },
  speechKeyStatus: () => ipcRenderer.invoke('speech:keys-status'),
  saveSpeechKeys: keys => ipcRenderer.invoke('speech:keys-save', keys),
  speechCloudRequest: request => ipcRenderer.invoke('speech:cloud-request', request),
  cancelSpeechCloudRequest: id => ipcRenderer.invoke('speech:cloud-cancel', id),
  getScreenTextSettings: () => ipcRenderer.invoke('ocr:settings-get'),
  recognizeFrameText: ({ pngBase64, requestId, languages, provider, model }) =>
    ipcRenderer.invoke('ocr:frame', {
      pngBase64, requestId, languages,
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
    }),
  cancelFrameText: requestId => ipcRenderer.invoke('ocr:frame-cancel', requestId),
  saveScreenTextSettings: ({provider, keyProvider, model, sourceLang, sampleFps, frameWidth, smartAccuracy, contentMode, region, regions, apiKey}) =>
    ipcRenderer.invoke('ocr:settings-save', {
      provider, ...(keyProvider !== undefined ? { keyProvider } : {}),
      model, sourceLang, sampleFps, frameWidth, smartAccuracy, contentMode, region,
      ...(regions !== undefined ? { regions } : {}), apiKey,
    }),
  planScreenText: request => ipcRenderer.invoke('ocr:plan', request),
  previewScreenTextFrame: request => ipcRenderer.invoke('ocr:preview-frame', request),
  testScreenTextFrame: request => ipcRenderer.invoke('ocr:test-frame', request),
  recognizeScreenText: request => ipcRenderer.invoke('ocr:recognize', request),
  cancelScreenText: (requestId, keepPartial = false) => ipcRenderer.invoke('ocr:cancel', requestId, keepPartial === true),
  onScreenTextProgress: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, update) => callback(update);
    ipcRenderer.on('ocr:progress', listener);
    return () => ipcRenderer.removeListener('ocr:progress', listener);
  },
  getPaddleServerStatus: () => ipcRenderer.invoke('ocr:server-model-status'),
  downloadPaddleServerModels: () => ipcRenderer.invoke('ocr:server-model-download'),
  cancelPaddleServerDownload: () => ipcRenderer.invoke('ocr:server-model-cancel'),
  onPaddleServerProgress: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, info) => callback(info);
    ipcRenderer.on('ocr:server-model-progress', listener);
    return () => ipcRenderer.removeListener('ocr:server-model-progress', listener);
  },
  speechAudioMix: true,
  speechAudioRead: (request) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('缺少辨識音訊片段參數');
    const { path, start, duration, sourceStream = 0, sourceChannel = null, processed = false, requestId } = request;
    if (typeof path !== 'string' || !path.trim() || path.length > 32767 || path.includes('\0')) throw new TypeError('缺少有效的音訊來源路徑');
    if (!isSpeechAudioRequestId(requestId)) throw new TypeError('辨識音訊 requestId 格式不正確');
    if (typeof start !== 'number' || !Number.isFinite(start) || start < 0
      || start > Number.MAX_SAFE_INTEGER / 16000 - 600) throw new RangeError('辨識音訊開始時間必須是有效的非負秒數');
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 || duration > 600
      || Math.round(duration * 16000) < 1) throw new RangeError('辨識音訊片段必須至少一個 sample 且不超過 600 秒');
    if (!Number.isInteger(sourceStream) || sourceStream < 0 || sourceStream > 255) throw new TypeError('無效的來源音訊串流');
    if (sourceChannel !== null && (!Number.isInteger(sourceChannel) || sourceChannel < 0 || sourceChannel > 127)) throw new TypeError('無效的來源音訊聲道');
    if (typeof processed !== 'boolean') throw new TypeError('辨識音訊 processed 必須是布林值');
    const mix=request.mixChannels;
    if(mix!==undefined&&(!Array.isArray(mix)||!mix.length||mix.length>256||mix.some(row=>!row||
      !Number.isInteger(row.sourceStream)||row.sourceStream<0||row.sourceStream>255||
      (row.sourceChannel!==null&&(!Number.isInteger(row.sourceChannel)||row.sourceChannel<0||row.sourceChannel>127)))))
      throw new TypeError('無效的辨識混音聲道');
    return ipcRenderer.invoke('speech:audioRead', { path, start, duration, sourceStream, sourceChannel, processed, requestId,
      ...(mix?{mixChannels:mix.map(({sourceStream,sourceChannel})=>({sourceStream,sourceChannel}))}:{}) });
  },
  speechAudioCancel: requestId => {
    if (!isSpeechAudioRequestId(requestId)) throw new TypeError('辨識音訊 requestId 格式不正確');
    return ipcRenderer.invoke('speech:audioCancel', { requestId });
  },
  compressSpeechAudio: (bytes, requestId) => {
    if (!(bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(bytes)) {
      throw new TypeError('speech WAV bytes must be an ArrayBuffer or typed array');
    }
    if (bytes.byteLength < 44 || bytes.byteLength > MAX_SPEECH_WAV_BYTES) {
      throw new RangeError('speech WAV bytes must be between 44 and 20,000,000 bytes');
    }
    if (!isSpeechCompressionRequestId(requestId)) {
      throw new TypeError('speech compression requestId is invalid');
    }
    return ipcRenderer.invoke('speech:compressAudio', { bytes, requestId });
  },
  cancelSpeechAudioCompression: (requestId) => {
    if (!isSpeechCompressionRequestId(requestId)) {
      throw new TypeError('speech compression requestId is invalid');
    }
    return ipcRenderer.invoke('speech:cancelCompression', { requestId });
  },
  ingest:       (opts) => ipcRenderer.invoke('ffmpeg:ingest', opts),
  streamIngest: (opts) => ipcRenderer.invoke('ffmpeg:streamIngest', opts),
  mediaSourceKey: source => {
    if (typeof source !== 'string' || !source.trim() || source.length > 32767 || source.includes('\0')) throw new TypeError('缺少有效的母素材路徑');
    return ipcRenderer.invoke('ffmpeg:sourceKey', source);
  },
  prepareSourceWaveform: (opts) => ipcRenderer.invoke('ffmpeg:prepareSourceWaveform', opts),
  sourceWaveformContinuous: true,
  cancelMediaIntake: (opts) => ipcRenderer.invoke('ffmpeg:cancelIntake', opts),
  releaseStream: (streamLeaseId) => ipcRenderer.invoke('ffmpeg:releaseStream', streamLeaseId),
  readB64:      (p) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('fs:readB64', p); },
  reserveScreenshotPath: (directory, suffix = '') => {
    if(typeof directory!=='string') throw new TypeError('directory must be a string');
    return ipcRenderer.invoke('fs:reserveScreenshotPath', { directory, suffix });
  },
  releaseScreenshotPath: (p, token) => { if(typeof p!=='string'||typeof token!=='string') throw new TypeError('path and token must be strings'); return ipcRenderer.invoke('fs:releaseScreenshotPath', { path:p, token }); },
  writeProject: (p, b64) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('fs:writeProject', { path: p, b64 }); },
  writeScreenshot: (p, b64, token) => { if(typeof p!=='string'||typeof token!=='string') throw new TypeError('path and token must be strings'); return ipcRenderer.invoke('fs:writeScreenshot', { path: p, b64, token }); },
  openPath:     (p) => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('app:openPath', p); },
  openExternal: (url) => { if(typeof url!=='string') throw new TypeError('url must be a string'); return ipcRenderer.invoke('app:openExternal', url); },
  cacheInfo:    sourcePath => ipcRenderer.invoke('cache:info', sourcePath),
  configLoad:   () => ipcRenderer.invoke('config:load'),
  configSave:   (data) => ipcRenderer.invoke('config:save', data),
  keysLoad:     () => ipcRenderer.invoke('keys:load'),
  keysSave:     (data) => ipcRenderer.invoke('keys:save', data),
  cacheClearAll: (src) => { if(typeof src!=='string'||!src.trim()) throw new TypeError('source path must be a nonempty string'); return ipcRenderer.invoke('cache:clearAll', src); },
  getStartupFile: () => ipcRenderer.invoke('app:getStartupFile'),
  openCompareWindow: (payload) => ipcRenderer.send('open-compare-window', payload),
  syncCompareWindow: (payload) => ipcRenderer.send('sync-compare-window', payload),
  onCompareCommand: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, command) => cb(command);
    ipcRenderer.on('compare:command', listener);
    return () => ipcRenderer.removeListener('compare:command', listener);
  },
  onCompareClosed: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = () => cb();
    ipcRenderer.on('compare:closed', listener);
    return () => ipcRenderer.removeListener('compare:closed', listener);
  },
  openMixerWindow: (payload) => ipcRenderer.send('open-mixer-window', payload),
  closeMixerWindow: () => ipcRenderer.send('close-mixer-window'),
  syncMixerState: (payload) => ipcRenderer.send('sync-mixer-state', payload),
  syncMixerLevels: (levels) => ipcRenderer.send('sync-mixer-levels', levels),
  onMixerCommand: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, command) => cb(command);
    ipcRenderer.on('mixer:command', listener);
    return () => ipcRenderer.removeListener('mixer:command', listener);
  },
  onMixerClosed: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = () => cb();
    ipcRenderer.on('mixer:closed', listener);
    return () => ipcRenderer.removeListener('mixer:closed', listener);
  },
  onAppRequestClose: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = () => cb();
    ipcRenderer.on('app:request-close', listener);
    return () => ipcRenderer.removeListener('app:request-close', listener);
  },
  onMacEditAction: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, action) => cb(action);
    ipcRenderer.on('app:mac-edit-action', listener);
    return () => ipcRenderer.removeListener('app:mac-edit-action', listener);
  },
  performNativeEdit: (action) => ipcRenderer.invoke('app:native-edit', action),
  minimizeApp: () => ipcRenderer.invoke('app:minimize'),
  cancelCloseApp: () => ipcRenderer.invoke('app:cancelClose'),
  closeApp: () => ipcRenderer.invoke('app:close'),
  onOpenFile:    (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, path) => cb(path);
    ipcRenderer.on('app:open-file', listener);
    return () => ipcRenderer.removeListener('app:open-file', listener);
  },
  queueResume:  () => ipcRenderer.invoke('queue:resume'),
  onQueueStatus:(cb) => {
    if (typeof cb !== 'function') return () => {};
    ipcRenderer.removeAllListeners('queue-status');
    const listener = (_e, d) => cb(d);
    ipcRenderer.on('queue-status', listener);
    ipcRenderer.invoke('queue:getStatus').then(d => cb(d)).catch(() => {});
    return () => ipcRenderer.removeListener('queue-status', listener);
  },
  onProgress:   (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, d) => cb(d);
    ipcRenderer.on('task-progress', listener);
    return () => ipcRenderer.removeListener('task-progress', listener);
  },
  mpv: {
    detect:    ()      => ipcRenderer.invoke('mpv:detect'),
    launch:    (opts)  => ipcRenderer.invoke('mpv:launch', opts),
    seek:      (t, options) => ipcRenderer.invoke('mpv:seek', t, {
      exact: options?.exact === true, subtitleTarget: Number.isFinite(options?.subtitleTarget) ? options.subtitleTarget : undefined,
    }),
    present:   (t, options) => ipcRenderer.invoke('mpv:present', t, {
      exact: options?.exact === true,
      waitForFrame: options?.waitForFrame === true,
      tolerance: Number.isFinite(Number(options?.tolerance)) ? Number(options.tolerance) : undefined,
      frameTarget: Number.isFinite(Number(options?.frameTarget)) ? Number(options.frameTarget) : undefined,
      frameStart: options?.frameStart!=null&&Number.isFinite(Number(options.frameStart)) ? Number(options.frameStart) : undefined,
      frameDuration: Number.isFinite(Number(options?.frameDuration)) ? Number(options.frameDuration) : undefined,
    }),
    cancelPresent: () => ipcRenderer.invoke('mpv:cancelPresent'),
    loadfile:  (p)     => { if(typeof p!=='string') throw new TypeError('path must be a string'); return ipcRenderer.invoke('mpv:loadfile', p); },
    screenshot:(p)     => ipcRenderer.invoke('mpv:screenshot', p),
    captureOcrFrame:() => ipcRenderer.invoke('mpv:captureOcrFrame'),
    play:      (options) => ipcRenderer.invoke('mpv:play', options),
    pause:     (options) => ipcRenderer.invoke('mpv:pause', options),
    direction: (v)     => ipcRenderer.invoke('mpv:direction', v),
    mute:      (v)     => ipcRenderer.invoke('mpv:mute', v),
    audioMix:  (request) => ipcRenderer.invoke('mpv:audioMix', request),
    rate:      (r)     => ipcRenderer.invoke('mpv:rate', r),
    brightness:(v)     => ipcRenderer.invoke('mpv:brightness', v),
    setBounds: (b)     => ipcRenderer.invoke('mpv:setBounds', b),
    setViewport: (view) => ipcRenderer.invoke('mpv:setViewport', view),
    setProjectCanvas: (canvas) => ipcRenderer.invoke('mpv:setProjectCanvas', canvas),
    show:      (v)     => ipcRenderer.invoke('mpv:show', v),
    setGuide:  (g)     => ipcRenderer.invoke('mpv:setGuide', g),
    setImageGuide: (h) => ipcRenderer.invoke('mpv:setImageGuide', h),
    // 監看用時間碼：標準型態為 { text:'HH:MM:SS:FF', rect:{x,y,w,h} }；null／空字串清除。
    // 由主程序再次白名單驗證，preload 僅作受限 IPC 入口。
    setTimecodeWatermark: (data) => ipcRenderer.invoke('mpv:setTimecodeWatermark', data),
    clearTimecodeWatermark: () => ipcRenderer.invoke('mpv:clearTimecodeWatermark'),
    subSet:    (ass, sourceSessionId, clock) => ipcRenderer.invoke('mpv:subSet', ass, sourceSessionId, clock),
    subVisible:(v)     => ipcRenderer.invoke('mpv:subVisible', v),
    quit:      ()      => ipcRenderer.invoke('mpv:quit'),
    onEvent:   (cb)    => {
      if (typeof cb !== 'function') return () => {};
      ipcRenderer.removeAllListeners('mpv:event');
      const listener = (_e, d) => cb(d);
      ipcRenderer.on('mpv:event', listener);
      return () => ipcRenderer.removeListener('mpv:event', listener);
    },
  },
});
