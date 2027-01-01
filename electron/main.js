/* ==============================================================================
   SUB Tool — Module Architecture Protection ("electron/main.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作或狀態覆寫。
============================================================================== */
/* SUB Tool — Electron 主程序
   提供：原生檔案對話框、平台原生 ffmpeg/ffprobe（MXF 轉檔、多音軌抽取、波形）、
         專案/字幕直接讀寫磁碟。前端沿用同一份 index.html。 */
const { app, BrowserWindow, Menu, ipcMain, dialog, protocol, session, webContents, screen, safeStorage, powerSaveBlocker, Notification } = require('electron');
const { createPowerSaveGuard, createQueueDesktopFeedback } = require('./power-save-guard');
const { ALLOWED_NATIVE_EDIT_ACTIONS, installMacApplicationMenu } = require('./macos-menu');
const { applyWindowUiZoom, attachUiZoomShortcuts } = require('./ui-zoom');
const { runNativeFileDialogChildMode, createNativeFileDialogRunner } = require('./native-file-dialog');
const IS_DIALOG_HELPER = runNativeFileDialogChildMode({ app, BrowserWindow, dialog });
const path = require('path');
const fs = require('fs');
/* RecentProjects 的 missing probe 會觸及 SMB 路徑，不可用同步 stat 阻塞
   Electron 主行程；快取與 fragmented-MP4 輪詢的非同步 I/O 在 media-intake-runtime。 */
const fsp = require('fs/promises');

const os = require('os');
const url = require('url');
const net = require('net');
const { spawn } = require('child_process');
const crypto = require('crypto');
const QueueStore = require('./queue-store');
const QueueHistory = QueueStore.QueueHistory;
const { createDeliveryRunner } = require('./delivery-runner');
const { createDeliveryConsent } = require('./delivery-consent');
const { createDeliveryPreparation } = require('./delivery-preparation');
const ExportLease = require('./export-lease');
const ExportWatchdog = require('./export-watchdog');
const { FileAuthority } = require('./file-authority');
const { createLocalResourceServer, registerLocalResourceScheme } = require('./local-resource');
const { createProjectWorkspace, createAtomicProjectWriter, createBoundProjectReader, authorizeDroppedMediaPath } = require('./project-file-authority-engine');
const { createProjectDraftStore } = require('./project-draft-store');
const { createSettingsFile } = require('./settings-file');
const { collectStyleDirectoryFiles } = require('./style-directory-import');
const { createDirectoryOutputRuntime } = require('./directory-output');
const { fileCommitCoordinator } = require('./file-commit-coordinator');
const { createScreenshotOutput } = require('./screenshot-output');

const { createIpcGuards, expectedExportExtension, mergeRendererConfig, sanitizeKeyBindings } = require('./ipc-guards');
const { resolvePerformanceProfile } = require('../shared/performance-profile.cjs');
const { supportsDeliveryChapters } = require('../shared/delivery-chapters.cjs');
const { createExportQueue, createExportAdmission, JOB_STATUS, reservesOutput, isRetryable, isLiveWork } = require('./export-queue');
const { requestQueueConfirmation } = require('./queue-confirmation');
const { createMpvHost } = require('./mpv-host');
const { createProcessMonitor } = require('./process-monitor');
const { createMediaIntakeRuntime, createMediaIngestCoordinator, createSourceWaveformCoordinator, sourceAudioClockFilter } = require('./media-intake-runtime');
const { createCompareWindow } = require('./compare-window');
const { createMixerWindow, clampMixerBounds } = require('./mixer-window');
const { createMediaProbe } = require('./media-probe');
const { createClipFrameCache, validateClipFrameRequest } = require('./clip-frame-cache');
const { createClipAudioCache, validateReverseAudioRequest } = require('./clip-audio-cache');
const {
  createSpeechAudioCompressor,
  createSpeechCompressionRuntime,
} = require('./speech-audio-compressor');
const { createSpeechAudioReader, validateSpeechAudioRequest } = require('./speech-audio-reader');
const { createScreenTextRuntime } = require('./screen-text-runtime');
const { createLocalVisionGpuEngine } = require('./local-vision-gpu');
const { createPaddleServerManager } = require('./paddle-server-models');
const { createFrameTextRuntime } = require('./frame-text-runtime');
const { createScreenTextSettings } = require('./screen-text-settings');
const { createSpeechCloud } = require('./speech-cloud');
const { createAudioNormalizationRuntime } = require('./audio-normalization-runtime');
const { createNativeAudioMeter } = require('./native-audio-meter');
const { motherSourceFingerprint } = require('./mother-source-evidence');
const { createVocalWaveformRuntime, validateChunkRequest } = require('./vocal-waveform-runtime');
const { vocalSourceFingerprint } = require('./vocal-waveform-fingerprint');
const { accessVocalPeaks } = require('./vocal-waveform-sidecar');
const { createSceneCutRuntime, validateSceneCutRequest } = require('./scene-cut-runtime');
/* 交付規格派生與 renderer 共用同一份（見 shared/README.md）。已入列工作的
   時間碼起點仍使用送出時凍結的值，不從目前專案狀態重算。 */
const { deriveDeliverySpec, deliveryEstimateDimensions } = require('../shared/delivery-resolution.cjs');
const { exactDeliveryFrameRate } = require('../shared/delivery-frame-rate.cjs');
const { deliverySizeLabel, MP3_BITRATES, normalizeMp3Kbps, DELIVERY_FORMAT_PRESETS, getDeliveryFormatPreset, normalizeDeliveryPresetAudio, deliveryPresetAudioProblem, bdVideoMode, xdcamVideoMode } = require('../shared/delivery-formats.cjs');
const {
  buildIngestArgs,
  createFFmpegExecution,
  createDeliveryCapabilities,
  deliveryVideoDecodeArgs,
  deliveryVideoEncoderArgs,
  detectNativeTool,
  mpvEmbeddingSupported,
  previewVideoEncoderArgs,
} = require('./ffmpeg-execution-engine');

// 自訂 scheme 的 privileges 必須在 app ready 前註冊；實際 handler 於 ready 後安裝。
registerLocalResourceScheme(protocol);
// 啟用 HTMLMediaElement.audioTracks，使無 mpv 平台（如 macOS）在背景逐聲道快取完成前，
// 也能由獨立 <audio> 元素直接選取母素材各音訊串流並分頻監聽。
app.commandLine?.appendSwitch?.('enable-blink-features', 'AudioVideoTracks');

let mainWin = null;
let _allowMainWindowClose = false;
let _allowQueueWindowClose = false;
let _quitAfterMainClose = false;
let _quitAfterQueueClose = false;
let _isAppQuitting = false;
let _mainHiddenForQueue = false;
let _quitReady = false;
let _quitSequenceStarted = false;
const directoryOutput = createDirectoryOutputRuntime({ coordinator:fileCommitCoordinator });
let FFMPEG = null, FFPROBE = null, VENC = null, CACHE = null, WAVEFORM_RECOVERY = null;
let FFMPEG_DETECTION = null, FFPROBE_DETECTION = null;
let mediaProbe = null;
let projectOpenReady = false;
const IS_TRANSPORT_ACCEPTANCE = process.argv.includes('--subtool-transport-acceptance');
function prepareApplicationSharedLeaseRoot() {
  if (!IS_TRANSPORT_ACCEPTANCE) return ExportLease.prepareSharedLeaseRoot(app.getPath('appData'));
  const explicitProfile = app.commandLine.getSwitchValue('user-data-dir');
  const profile = app.getPath('userData');
  const canonical = value => {
    const resolved = path.resolve(value);
    let real = resolved;
    try { real = fs.realpathSync.native(resolved); } catch {}
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  if (!explicitProfile || canonical(explicitProfile) !== canonical(profile)) {
    throw new Error('桌面驗收缺少明確隔離的 userData 目錄，無法建立共用鎖');
  }
  return ExportLease.prepareAcceptanceSharedLeaseRoot(profile);
}
/* 每個主程序獨占暫存根；不同 userData（或尚未取得單例鎖的程序）仍共用 OS temp，
   不能用共同目錄讓同毫秒檔名碰撞，或在退出時清掉另一個程序的中間檔。 */
const TMP = IS_DIALOG_HELPER ? os.tmpdir() : fs.mkdtempSync(path.join(os.tmpdir(), 'subtool_cache-'));
// The name alone is not authority: another process can replace this directory.
const TMP_OWNER = ExportLease.captureOutputDirectory(TMP);
const tempFiles = new Set();
let tmpSeq = 0;
/* proxy、聲道與波形都共用 per-source cache；streamIngest 回傳「可播放」後仍持有
   writer lease，直到 ffmpeg 完整結束才讓下一個 queued ingest 寫入。 */
const mediaIngestCoordinator = createMediaIngestCoordinator();
const mediaWaveformCoordinator = createSourceWaveformCoordinator();

/* S1：唯一的 IPC 檔案能力權威。
   renderer 路徑不會因 fs:fileURL／stat 等查詢被靜默升格；只接受原生對話框、OS 開檔、
   preload 驗證過的拖放 File 與內部快取。專案內已宣告的媒體則只給「那一個檔案」的唯讀能力。 */
const fileAuthority = new FileAuthority({ internalDirectories: [TMP] });
const screenshotOutput = createScreenshotOutput({ fileAuthority, tempDir: TMP, coordinator: fileCommitCoordinator });
const localResourceServer = createLocalResourceServer({
  fileAuthority,
  protocolModule: protocol,
  sessionModule: session,
});
const projectWorkspace = createProjectWorkspace({
  saveMetadata: () => ({ appVersion: app.getVersion(), computerName: os.hostname() }),
  captureProjectRoot: projectFile => ExportLease.captureOutputDirectory(path.dirname(projectFile)),
  readFile: createBoundProjectReader(),
  writeFile: createAtomicProjectWriter(),
  grantProjectFile: (projectFile, root) => fileAuthority.grantProjectFile(projectFile, root),
  grantMediaFile: mediaPath => fileAuthority.grantTrustedFile(mediaPath, { read: true, write: false }),
  canReadMedia: mediaPath => fileAuthority.canRead(mediaPath),
  readRecent: () => loadRecentProjects(),
  writeRecent: list => saveRecentProjects(list),
  stat: projectFile => fsp.stat(projectFile),
});
const projectDraftStore = createProjectDraftStore({
  getDraftDir: () => path.join(app.getPath('userData'), 'project-drafts'),
  canReadMedia: mediaPath => fileAuthority.canRead(mediaPath),
  grantMediaFile: mediaPath => fileAuthority.grantTrustedFile(mediaPath, { read: true, write: false }),
});

/* 三個守衛與 expectedExportExtension 的實作在 ipc-guards.js（可獨立測試，
   不需要整個 Electron 主行程）；這裡只建立跟 fileAuthority 綁定的實例。 */
const { requireReadablePath, requirePermittedShellOpenPath, requirePermittedDeliveryRevealPath, requirePermittedSourceRevealPath } = createIpcGuards(fileAuthority);
/* S5：不可猜測的交付 job id；串流 id 由 media-intake-runtime 自行持有。 */
function newJobId(prefix) { return prefix + crypto.randomBytes(12).toString('hex'); }

function ensureTmp() { try { fs.mkdirSync(TMP, { recursive: true }); } catch (e) {} }
function tmpPath(ext) { ensureTmp(); const p = path.join(TMP, `t${Date.now()}_${tmpSeq++}.${ext}`); tempFiles.add(p); return p; }
/* WebContents 可能在視窗關閉後仍被呼叫（例如 mpv pipe close 回呼），必須先確認未銷毀 */
function safeSend(wc, ch, ...args) {
  try { if (wc && !wc.isDestroyed()) wc.send(ch, ...args); } catch (e) {}
}
function safeWinSend(win, ch, ...args) {
  try { if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) win.webContents.send(ch, ...args); } catch (e) {}
}

/* ---- 偵測平台可用的硬體視訊編碼器（VideoToolbox／NVENC／QSV／AMF），否則退回 libx264 ---- */
let encoderDetection = null;
function ensureVideoEncoder() {
  if (!encoderDetection) {
    encoderDetection = deliveryCapabilities.selectVideoEncoder().then(name => (VENC = name), () => {
      // A cancelled shutdown can resume the capability owner and probe again.
      encoderDetection = null;
      return 'libx264';
    });
  }
  return encoderDetection;
}
/* 依選定編碼器回傳「轉檔預覽影片」用的視訊參數（品質導向、yuv420p 由呼叫端的 -vf 負責） */

/* 鐵律 §0.8 的守門員。規則本身在 export-queue.js 的 createExportAdmission（可測），這裡只是轉呼叫，
   保留原名讓既有呼叫端不動。_admission 在下方建立；本函式的呼叫點都在那之後。 */
function assertMasterExportMedia(file, kind) {
  return _admission.assertMasterMedia(file, kind);
}

/* 正式交付來源解碼策略（見 ffmpeg-execution-engine.js 的 deliveryVideoDecodeArgs） */
function hwdecArgs() { return deliveryVideoDecodeArgs(VENC); }

/* ---- 視窗 ---- */
function createWindow() {
  if (mainWin && !mainWin.isDestroyed()) return mainWin;
  const win = new BrowserWindow({
    width: 1480, height: 920, minWidth: 1024, minHeight: 640,
    backgroundColor: '#0d1017',
    title: `SUB TOOL v${app.getVersion()}`,
    icon: path.join(__dirname, 'logo.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
      webSecurity: true
    }
  });
  mainWin = win;
  win.webContents.on('did-start-loading', () => { projectOpenReady = false; });
  win.setMenu(null);
  win.setAutoHideMenuBar(false);
  win.setMenuBarVisibility(false);
  attachUiZoomShortcuts(win, { onAfterZoom: () => { mpvHost.reapplyBounds(); } });

  win.maximize();
  // 讓嵌入式 mpv 覆蓋視窗跟著主視窗移動 / 縮放 / 最小化
  const reapplyMpv = () => { mpvHost.reapplyBounds(); };
  win.on('move', reapplyMpv);
  win.on('resize', reapplyMpv);
  win.on('maximize', reapplyMpv);
  win.on('unmaximize', reapplyMpv);
  win.on('restore', () => { mpvHost.showForParentRestore(); });
  win.on('close', (e) => {
    if (!_allowMainWindowClose && !_isAppQuitting && !win.webContents.isDestroyed()) {
      e.preventDefault();
      safeWinSend(win, 'app:request-close');
    }
  });
  win.on('closed', () => {
    if (mainWin === win) {
      mainWin = null;
      _mainHiddenForQueue = false;
    }
    if (typeof compareWindow !== 'undefined') compareWindow.close?.();
    if (typeof mixerWindow !== 'undefined') mixerWindow.close?.();
    mpvHost.dispose();
    if (typeof localVisionGpu !== 'undefined' && localVisionGpu) void localVisionGpu.stop();
  });
  const built = path.join(__dirname, '..', 'dist', 'index.html');
  const developmentURL = process.argv.includes('--dev') ? 'http://localhost:8777/' : null;
  localResourceServer.protectApplicationWindow(win, {
    document: built,
    developmentURL,
    openExternal: value => require('electron').shell.openExternal(value),
  });
  win.webContents.once('did-finish-load', () => {
    try { QueueManager.refreshViews(); } catch (e) {}
  });
  if (developmentURL) {
    win.loadURL(developmentURL); // 需先執行 npm run dev
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    void localResourceServer.loadApplicationDocument(win, built).catch(error => {
      console.error('[app] 無法載入 application document：', error);
    });
  }
  return win;
}

function showMainWindow() {
  if (_isAppQuitting) return false;
  const win = mainWin && !mainWin.isDestroyed?.() ? mainWin : createWindow();
  if (!win) return false;
  if (win.isMinimized?.()) win.restore?.();
  win.show?.();
  win.focus?.();
  _mainHiddenForQueue = false;
  if (typeof mpvHost !== 'undefined') mpvHost?.showForParentRestore?.();
  return true;
}

function hideMainWindow() {
  if (!mainWin || mainWin.isDestroyed?.()) return false;
  if (typeof compareWindow !== 'undefined') compareWindow?.close?.();
  if (typeof mixerWindow !== 'undefined') mixerWindow?.close?.();
  if (typeof nativeAudioMeter !== 'undefined') nativeAudioMeter?.stop?.();
  if (typeof mpvHost !== 'undefined') {
    mpvHost?.pause?.();
    mpvHost?.hideForParent?.();
  }
  mainWin.hide?.();
  _mainHiddenForQueue = true;
  return true;
}

function isMainWindowSender(event) {
  return !!(mainWin && !mainWin.isDestroyed() && event?.sender === mainWin.webContents);
}

function isQueueWindowSender(event) {
  return !!(queueWin && !queueWin.isDestroyed() && event?.sender === queueWin.webContents);
}

ipcMain.handle('app:cancelClose', event => {
  if (!isMainWindowSender(event)) return false;
  _quitAfterMainClose = false;
  return true;
});

ipcMain.handle('app:close', event => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) return false;
  const shouldQuit = _quitAfterMainClose;
  _quitAfterMainClose = false;
  if (!mainWin || mainWin.isDestroyed()) {
    if (shouldQuit) app.quit();
    return false;
  }
  const liveCount = QueueManager.liveWorkCount();
  if (shouldQuit) {
    if (liveCount > 0) {
      openQueueWindow();
      hideMainWindow();
      _quitAfterQueueClose = true;
      queueWin?.close();
      return true;
    }
    if (queueWin && !queueWin.isDestroyed()) {
      _allowQueueWindowClose = true;
      try { queueWin.close(); } finally { _allowQueueWindowClose = false; }
    }
  } else {
    // 監控視窗還在時保留 renderer 與未儲存專案，只隱藏主視窗；監控視窗可再叫回來。
    if (queueWin && !queueWin.isDestroyed()) return hideMainWindow();
    /* 還有工作正在轉檔時不結束程式：關閉主視窗會一路走到 app.quit() →
       before-quit → prepareForShutdown()，把執行中的 ffmpeg 全部停掉並清掉半成品。
       使用者按的是「關閉編輯視窗」，不是「放棄這幾個小時的轉檔」。
       改成把監控視窗叫出來、主視窗收起來，轉檔繼續跑，程式也還活著。 */
    if (liveCount > 0) {
      openQueueWindow();
      return hideMainWindow();
    }
  }
  if (typeof compareWindow !== 'undefined') compareWindow.close?.();
  if (typeof mixerWindow !== 'undefined') mixerWindow.close?.();
  _allowMainWindowClose = true;
  try { mainWin.close(); } finally { _allowMainWindowClose = false; }
  if (shouldQuit && process.platform === 'darwin') app.quit();
  return true;
});

ipcMain.handle('app:minimize', event => {
  if (!isMainWindowSender(event)) return false;
  mainWin.minimize();
  return mainWin.isMinimized();
});

ipcMain.handle('app:showMainWindow', event => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(event) && !isQueueWindowSender(event)) return false;
  return showMainWindow();
});

ipcMain.handle('app:native-edit', (event, action) => {
  if (!isMainWindowSender(event) || !ALLOWED_NATIVE_EDIT_ACTIONS.includes(action)) return false;
  if (typeof event.sender[action] !== 'function') return false;
  event.sender[action]();
  return true;
});

async function deliverExternalProjectOpen(projectPath) {
  if (!projectOpenReady || !mainWin || mainWin.isDestroyed()) {
    projectWorkspace.stageStartup(projectPath);
    return;
  }
  const opened = await projectWorkspace.open(projectPath);
  if (!opened) return;
  if (!projectOpenReady || !mainWin || mainWin.isDestroyed()) {
    projectWorkspace.stageStartup(projectPath);
    return;
  }
  safeWinSend(mainWin, 'app:open-file', opened);
}

app.on('open-file', (e, projectPath) => {
  e.preventDefault();
  void deliverExternalProjectOpen(projectPath);
});

const gotTheLock = IS_DIALOG_HELPER ? false : app.requestSingleInstanceLock();
if (!IS_DIALOG_HELPER && !gotTheLock) {
  app.quit();
} else if (!IS_DIALOG_HELPER) {
  app.on('second-instance', async (event, commandLine, workingDirectory) => {
    const fileArg = commandLine.find(a => !a.startsWith('-') && (a.endsWith('.subtool') || a.endsWith('.json')));
    if (fileArg) await deliverExternalProjectOpen(fileArg);
    if (app.isReady()) showMainWindow();
  });

  app.whenReady().then(async () => {
    localResourceServer.allowInternalDocument(path.join(__dirname, 'queue-confirmation.html'));
    localResourceServer.install();
    FFMPEG_DETECTION = detectNativeTool('ffmpeg', {
      moduleDir: __dirname,
      resourcesPath: process.resourcesPath,
      homeDir: os.homedir(),
    });
    FFPROBE_DETECTION = detectNativeTool('ffprobe', {
      moduleDir: __dirname,
      resourcesPath: process.resourcesPath,
      homeDir: os.homedir(),
    });
    FFMPEG = FFMPEG_DETECTION.path;
    FFPROBE = FFPROBE_DETECTION.path;
    mediaProbe = createMediaProbe({ executable: FFPROBE });
    CACHE = path.join(app.getPath('userData'), 'mediacache');
    fileAuthority.grantInternalDirectory(CACHE);
    WAVEFORM_RECOVERY = path.join(app.getPath('userData'), 'waveform-recovery');
    fileAuthority.grantInternalDirectory(WAVEFORM_RECOVERY);
    if (fs.existsSync(WAVEFORM_RECOVERY)) mediaIntakeRuntime.registerCleanupRoot(WAVEFORM_RECOVERY);
    EXPORT_QUEUE_DIR = path.join(app.getPath('userData'), 'export-queue');
    try { SHARED_OUTPUT_LOCK = prepareApplicationSharedLeaseRoot(); }
    catch (error) { SHARED_OUTPUT_LOCK = null; console.error('[Export watchdog] 無法建立共用輸出鎖目錄', error); }
    fileAuthority.grantQueueLogDirectory(EXPORT_QUEUE_DIR);
    try {
      if (IS_TRANSPORT_ACCEPTANCE) fs.mkdirSync(CACHE, { recursive: true });
      if (fs.existsSync(CACHE) && !mediaIntakeRuntime.registerCleanupRoot(CACHE)) console.error('[Cache] 無法確認清理根目錄身分');
    } catch (e) { console.error('[Cache] 無法建立清理根目錄', e); }
    // 舊中央快取只供使用者明確清理；開檔不掃描或複製它的媒體內容。
    if (IS_TRANSPORT_ACCEPTANCE) void mediaIntakeRuntime.cleanOrphans().catch(() => {});
    let recoveryWarnings = [];
    try {
      const recovery = await ExportWatchdog.recoverExportLeases(EXPORT_QUEUE_DIR);
      recoveryWarnings = recovery.warnings || [];
      for (const warning of recovery.warnings || []) {
        console.error(`[Export watchdog] ${warning.message || JSON.stringify(warning)}`);
      }
    } catch (e) {
      // 無法確認舊工作身份時 export lease 會保留並 fail closed；不可憑 owner 內的舊 PID 直接 taskkill。
      console.error('[Export watchdog] 無法復原上次中斷的匯出：', e);
    }
    void ensureVideoEncoder();
    try { QueueManager.restoreJobs(); } catch (e) { console.error('[Queue] 無法恢復匯出佇列：', e); }
    installMacApplicationMenu({
      Menu,
      appName: 'SUB Tool',
      isDev: process.argv.includes('--dev'),
      onRequestQuit: () => {
        if (mainWin && !mainWin.isDestroyed() && !_mainHiddenForQueue) {
          _quitAfterMainClose = true;
          mainWin.close();
          return;
        }
        if (queueWin && !queueWin.isDestroyed()) {
          _quitAfterQueueClose = true;
          queueWin.close();
          return;
        }
        app.quit();
      },
      onEditAction: (action, focusedWin) => {
        if (focusedWin && !focusedWin.isDestroyed() && focusedWin === mainWin) {
          safeWinSend(mainWin, 'app:mac-edit-action', action);
          return;
        }
        if (focusedWin && !focusedWin.isDestroyed() && ALLOWED_NATIVE_EDIT_ACTIONS.includes(action)) {
          focusedWin.webContents?.[action]?.();
        }
      },
      onZoomAction: (action, focusedWin) => {
        const target = focusedWin && !focusedWin.isDestroyed() ? focusedWin : mainWin;
        if (!target || target.isDestroyed()) return;
        applyWindowUiZoom(target, action, {
          onAfterZoom: target === mainWin ? () => { mpvHost.reapplyBounds(); } : undefined,
        });
      },
    });
    createWindow();
    showExportRecoveryWarnings(recoveryWarnings);
    app.on('activate', () => { showMainWindow(); });
  });
}
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', (event) => {
  if (_quitReady) return;
  if (typeof process === 'object' && process?.platform === 'darwin' && !_quitSequenceStarted) {
    const canAskMainRenderer = typeof mainWin !== 'undefined' && mainWin && !mainWin.isDestroyed()
      && (typeof _mainHiddenForQueue === 'undefined' || !_mainHiddenForQueue)
      && (typeof _allowMainWindowClose === 'undefined' || !_allowMainWindowClose)
      && (typeof projectOpenReady === 'undefined' || projectOpenReady)
      && !mainWin.webContents?.isDestroyed?.()
      && !mainWin.webContents?.isCrashed?.();
    if (canAskMainRenderer) {
      event.preventDefault();
      _quitAfterMainClose = true;
      mainWin.close();
      return;
    }
    const canAskQueueWin = typeof queueWin !== 'undefined' && queueWin && !queueWin.isDestroyed()
      && (typeof _allowQueueWindowClose === 'undefined' || !_allowQueueWindowClose)
      && typeof QueueManager !== 'undefined' && QueueManager?.liveWorkCount?.() > 0;
    if (canAskQueueWin) {
      event.preventDefault();
      _quitAfterQueueClose = true;
      queueWin.close();
      return;
    }
  }
  event.preventDefault();
  if (_quitSequenceStarted) return;
  _quitSequenceStarted = true;
  _isAppQuitting = true;
  Promise.resolve()
    .then(async () => {
      for (const controller of audioNormalizationJobs.values()) controller.abort();
      if (typeof paddleServerManager !== 'undefined') paddleServerManager?.cancelDownload?.();
      await Promise.all([
        mediaProbe?.cancelAllAndWait(),
        ffmpegExecution.cancelAllAndWait(),
        deliveryCapabilities.cancelAllAndWait(),
        speechCompressionRuntime.cancelAllAndWait(),
        speechAudioReader.cancelAllAndWait(),
        screenTextRuntime.cancelAllAndWait(),
        frameTextRuntime.close(),
        typeof localVisionGpu !== 'undefined' ? localVisionGpu?.stop?.() : undefined,
        vocalWaveformRuntime.cancelAllAndWait(),
        typeof sceneCutRuntime !== 'undefined' ? sceneCutRuntime.cancelAllAndWait() : undefined,
        nativeAudioMeter.stop(),
        typeof processMonitor !== 'undefined' ? processMonitor.stop?.() : undefined,
        typeof nativeFileDialogRunner !== 'undefined' ? nativeFileDialogRunner.dispose() : undefined,
        mediaIngestCoordinator.cancelAllAndWait(),
        mediaWaveformCoordinator.cancelAllAndWait(),
        directoryOutput.close(),
        QueueManager.prepareForShutdown(),
      ]);
      // execution 確認程序 close 後，快取 owner 還須完成來源核對與 staging 清理。
      await Promise.all([clipAudioCache.waitForIdle(), clipFrameCache.waitForIdle()]);
      await screenshotOutput.close();
      // 已受理的專案存檔可能仍在寫入或清除暫存檔；先停截圖入口，再排空共用提交。
      await fileCommitCoordinator.close();
      // Drain mpv's process and log stream before its owned files are removed.
      await mpvHost.disposeAndWait?.();
      // Keep active HTTP readers/URLs intact if a fallible cleanup aborts quit.
      await mediaIntakeRuntime.close();
      if (typeof queueDesktopFeedback !== 'undefined') queueDesktopFeedback.reset();
      if (typeof powerSaveGuard !== 'undefined') powerSaveGuard.dispose();
    })
    .then(() => {
      _quitReady = true;
      app.quit();
    })
    .catch(async e => {
      /* outcome journal 尚未 durable 時不能「照樣退出」：那會遺失唯一知道 ffmpeg
         已結束的 intent，重啟後把舊 running snapshot 當 queued 重新以 -y 執行。 */
      console.error('[Shutdown] 原生工作或匯出狀態尚未安全結清，已取消退出：', e);
      const failedResumes = [];
      const recover = async (label, action) => {
        try { await action(); }
        catch (error) {
          failedResumes.push(`${label}：${error?.message || error}`);
          console.error(`[Shutdown] ${label}無法恢復：`, error);
        }
      };
      try {
        await recover('檔案提交', () => fileCommitCoordinator.resume());
        await recover('截圖', () => screenshotOutput.resume());
        await recover('播放器', () => mpvHost.resume?.());
        await recover('媒體串流', () => mediaIntakeRuntime.resume?.());
        await recover('媒體探測', () => mediaProbe?.resume());
        await recover('轉檔', () => ffmpegExecution.resume());
        await recover('交付能力', () => deliveryCapabilities.resume());
        await recover('辨識壓縮', () => speechCompressionRuntime.resume());
        await recover('辨識音訊', () => speechAudioReader.resume());
        await recover('媒體匯入', () => mediaIngestCoordinator.resume());
        await recover('媒體波形', () => mediaWaveformCoordinator.resume());
        await recover('人聲波形', () => vocalWaveformRuntime.resume());
        if (typeof sceneCutRuntime !== 'undefined') await recover('鏡頭切換偵測', () => sceneCutRuntime.resume());
        await recover('字幕與樣式輸出', () => directoryOutput.resume());
        await recover('匯出佇列', () => QueueManager.cancelShutdown());
      } finally {
        _quitSequenceStarted = false;
        _isAppQuitting = false;
      }
      const options = {
        type: 'error',
        title: '尚未能安全關閉',
        message: '原生媒體工作尚未結束，或匯出恢復狀態尚未保存，已取消關閉。',
        detail: `${e.message || e}${failedResumes.length ? `\n尚未恢復：\n${failedResumes.join('\n')}` : ''}\n請確認儲存空間或檔案鎖定狀態後，再次嘗試關閉。`,
      };
      try {
        const owner = mainWin && !mainWin.isDestroyed() ? mainWin : null;
        await (owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options));
      } catch (dialogError) { console.error('[Shutdown] 無法顯示退出失敗訊息：', dialogError); }
    });
});
app.on('quit', () => {
  if (typeof queueDesktopFeedback !== 'undefined') queueDesktopFeedback.reset();
  if (typeof powerSaveGuard !== 'undefined') powerSaveGuard.dispose();
  mpvHost.dispose();
  void mediaIntakeRuntime.close();
  const ownsTmp = () => {
    try { ExportLease.captureOutputAuthority(path.join(TMP, '.quit-owner-check'), TMP_OWNER); return true; }
    catch (e) { return false; }
  };
  if (!ownsTmp()) return;
  for (const f of tempFiles) {
    if (!ownsTmp()) return;
    try {
      if (mediaIntakeRuntime.isOwnedTemporary(f)) mediaIntakeRuntime.cleanupGeneratedFile(f);
    } catch (e) {}
  }
  if (!ownsTmp()) return;
  // Unknown entries and replacements have no owner: retain them and only
  // remove the root when every producer has safely removed its own files.
  try { fs.rmdirSync(TMP); } catch (e) {}
});

/* ============ IPC ============ */
ipcMain.handle('app:getStartupFile', async (event) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) return null;
  const args = (process.platform === 'win32' || process.platform === 'linux')
    ? process.argv.slice(app.isPackaged ? 1 : 2)
    : [];
  const opened = await projectWorkspace.openStartup(args);
  projectOpenReady = true;
  return opened;
});
ipcMain.handle('app:openPath', async (e, p) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的視窗請求');
  const { shell } = require('electron');
  const permitted = requirePermittedShellOpenPath(p);
  return shell.openPath(path.resolve(permitted || p));
});
ipcMain.handle('app:openExternal', async (e, url) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof url !== 'string' || !(url.startsWith('https://') || url.startsWith('http://'))) {
    throw new TypeError('url must be http or https');
  }
  const { shell } = require('electron');
  return shell.openExternal(url);
});
ipcMain.handle('app:showItemInFolder', async (e, p) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的視窗請求');
  const { shell } = require('electron');
  const permitted = requirePermittedDeliveryRevealPath(p);
  shell.showItemInFolder(path.resolve(permitted || p));
  return true;
});
ipcMain.handle('app:showSourceInFolder', async (e, p) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const { shell } = require('electron');
  const permitted = requirePermittedSourceRevealPath(p);
  shell.showItemInFolder(path.resolve(permitted || p));
  return true;
});
ipcMain.handle('ffmpeg:stopExport', (event, requestedJobId) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  if (typeof requestedJobId === 'string') {
    return QueueManager.activeJob(requestedJobId) ? QueueManager.stopJob(requestedJobId) : false;
  }
  const activeJobIds = QueueManager.activeJobIds();
  const latestJobId = activeJobIds[activeJobIds.length - 1];
  return latestJobId ? QueueManager.stopJob(latestJobId) : false;
});
ipcMain.handle('app:status', async (event, waitForEncoder) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  const perf = currentPerformanceProfile();
  return {
    isDesktop: true, ffmpeg: !!FFMPEG, ffprobe: !!FFPROBE,
    ffmpegPath: FFMPEG, ffprobePath: FFPROBE, venc: waitForEncoder === true ? await ensureVideoEncoder() : VENC,
    platform: process.platform, arch: process.arch,
    cpuCount: os.cpus().length,
    totalMemBytes: os.totalmem(),
    performanceMode: perf.mode,
    lowSpec: perf.lowSpec,
    ffmpegDetection: FFMPEG_DETECTION, ffprobeDetection: FFPROBE_DETECTION,
  };
});

const processMonitor = createProcessMonitor({
  getAppMetrics: () => app.getAppMetrics(),
  getWindows: () => BrowserWindow.getAllWindows(),
  getMainWindow: () => mainWin,
  getQueueWindow: () => queueWin,
  getMpvSnapshot: () => (typeof mpvHost !== 'undefined' && mpvHost ? mpvHost.snapshot() : null),
  getFFmpegProcesses: () => [
    ...(typeof ffmpegExecution !== 'undefined' && ffmpegExecution ? ffmpegExecution.activeProcesses() : []),
    ...(typeof sceneCutRuntime !== 'undefined' && sceneCutRuntime?.activeProcesses ? sceneCutRuntime.activeProcesses() : []),
  ],
});

ipcMain.handle('app:processes', event => {
  if (!isMainWindowSender(event)) throw new Error('處理程序監看請求來源無效');
  return processMonitor.snapshot();
});

ipcMain.handle('fs:fileURL', (e, p) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const resourceURL = localResourceServer.urlFor(p);
  if (!resourceURL) console.warn('[sec] fileURL blocked:', p);
  return resourceURL;
});
ipcMain.handle('fs:stat', (e, p) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!fileAuthority.canStat(p)) { console.warn('[sec] stat blocked:', p); return { exists: false }; }
  try { const s = fs.statSync(p); return { exists: true, size: s.size }; } catch (err) { return { exists: false }; }
});
ipcMain.handle('fs:listDir', (e, p) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!fileAuthority.canListDirectory(p)) {
    console.warn('[sec] listDir blocked:', p);
    throw new Error('無法檢查交付資料夾：目錄未授權或已變更，請重新選擇。');
  }
  let files;
  try { files = fs.readdirSync(p); }
  catch (error) { throw new Error('無法檢查交付資料夾：請確認目錄存在且可讀取。', { cause: error }); }
  if (!fileAuthority.canListDirectory(p)) throw new Error('無法檢查交付資料夾：目錄已變更，請重新選擇。');
  return files;
});

async function findFileRecursively(dir, targetName, maxDepth, captureDirectory, isCurrent, ancestors = []) {
  if (maxDepth < 0) return null;
  const directory = captureDirectory(dir);
  if (!directory) return null;
  const snapshots = [...ancestors, directory];
  const stillCurrent = () => snapshots.every(isCurrent);
  if (!stillCurrent()) return null;
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    if (!stillCurrent()) return null;
    for (const entry of entries) {
      if (!stillCurrent()) return null;
      if (entry.isFile() && entry.name === targetName) {
        return { path: path.join(dir, entry.name), snapshots };
      }
    }
    for (const entry of entries) {
      if (!stillCurrent()) return null;
      if (entry.isDirectory()) {
        const found = await findFileRecursively(path.join(dir, entry.name), targetName, maxDepth - 1, captureDirectory, isCurrent, snapshots);
        if (found) return found;
      }
    }
  } catch(e) {}
  return null;
}

ipcMain.handle('fs:findRelinkTarget', async (e, { projectPath, oldMediaPath }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!projectPath || !oldMediaPath) return null;
  if (!fileAuthority.canRead(projectPath)) return null;
  /* The basename must come from this exact project's main-read bytes.  A
     renderer-supplied arbitrary name is never authority to search/grant a
     sibling file. */
  if (!projectWorkspace.canRelink(projectPath, oldMediaPath)) return null;
  const ticket = projectWorkspace.captureRelinkTicket(projectPath, oldMediaPath);
  if (!ticket) return null;
  
  const targetName = path.basename(oldMediaPath);
  const startDir = path.dirname(projectPath);
  
  const captureDirectory = directory => {
    if (!projectWorkspace.isRelinkTicketCurrent(projectPath, oldMediaPath, ticket)) return null;
    try { return fileAuthority.captureProjectRelinkOutput(projectPath, path.join(directory, '.subtool-relink-check')); }
    catch (error) { return null; }
  };
  const isCurrent = evidence => projectWorkspace.isRelinkTicketCurrent(projectPath, oldMediaPath, ticket)
    && fileAuthority.isProjectRelinkOutputCurrent(projectPath, evidence);
  const found = await findFileRecursively(startDir, targetName, 3, captureDirectory, isCurrent);
  if (found) {
    if (!found.snapshots.every(isCurrent)) return null;
    const newPath = found.path;
    try {
      fileAuthority.captureProjectRelinkOutput(projectPath, newPath);
      const stat = fs.lstatSync(newPath);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
    } catch (error) { return null; }
    fileAuthority.grantTrustedFile(newPath, { read: true, write: false });
    return newPath;
  }
  return null;
});
// preload 只會從真實的拖放／選檔 File 物件取得 p；不可提供接收任意字串的授權 IPC。
ipcMain.handle('fs:authorizeDroppedFile', (e, p) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return authorizeDroppedMediaPath(p, {
    grantRead: file => fileAuthority.grantTrustedFile(file, { read: true, write: false }),
    grantScreenshotDirectory: directory => fileAuthority.grantScreenshotDirectory(directory),
  });
});
ipcMain.handle('fs:reserveScreenshotPath', (e, { directory, suffix } = {}) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return screenshotOutput.reserve(directory, suffix);
});
ipcMain.handle('fs:releaseScreenshotPath', (e, { path: filePath, token } = {}) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return typeof token === 'string' && token ? screenshotOutput.release(filePath, token) : false;
});





/* 上一次在各種對話框裡實際挑到檔案的資料夾。

   ── 為什麼要自己記，而不是交給 Windows ──
   沒有給 defaultPath 時，Windows 會從自己的 MRU（ComDlg32\OpenSavePidlMRU）
   還原上次的位置，而那是【PIDL 解析】——會走 shell namespace，對網路位置要做
   名稱解析。這台機器的 DNS 只有公用伺服器（168.95.1.1／8.8.8.8／1.1.1.1），
   解析不到 \\Storage、\\Avjet-Server 這種內網主機名，只能退回 LLMNR／NetBIOS
   廣播——實測 Avjet-Server 冷解析要 7.3 秒、Storage 2.7 秒，而 MRU 裡有幾十筆
   指向這兩台。

   直接給一個【字串路徑】當 defaultPath 就不必走那條路。
   行為對使用者是一樣的（還是回到上次的資料夾），但由我們自己記。

   實測背景：開啟影音的對話框花了 42.6／43.3 秒，而同一次啟動裡「開啟專案」
   （本機路徑）不到 3 秒；期間主行程事件迴圈只被擋住 32ms，我們這一側到呼叫
   showOpenDialog 為止 <5ms——也就是那 43 秒完全在原生對話框裡面。 */
let _lastDirs = null;
function lastDir(kind) {
  if (!_lastDirs) {
    try {
      _lastDirs = settingsFile.read().lastDirs || {};
    } catch (e) { return undefined; }
  }
  const d = _lastDirs[kind];
  /* 存在才用：資料夾被刪掉或磁碟沒接時給了不存在的 defaultPath，
     對話框的行為會變得難以預期。 */
  try { return d && fs.statSync(d).isDirectory() ? d : undefined; } catch (e) { return undefined; }
}
function rememberDir(kind, filePath) {
  if (typeof filePath !== 'string' || !filePath) return;
  try {
    const dir = path.dirname(filePath);
    if (!_lastDirs) {
      try {
        _lastDirs = settingsFile.read().lastDirs || {};
      } catch (e) {}
    }
    if (_lastDirs?.[kind] === dir) return;
    // 顯示快取可能尚未讀取成功；合併須使用這次交易實際讀到的完整設定。
    const saved = settingsFile.update(current => ({ ...current, lastDirs: { ...current.lastDirs, [kind]: dir } }));
    _lastDirs = saved.lastDirs;
  } catch (e) {}
}


const nativeFileDialogRunner = createNativeFileDialogRunner({
  app,
  dialog,
  tempRoot: () => TMP,
});
const showIsolatedOpenDialog = (owner, opts) => nativeFileDialogRunner.showOpenDialog(owner, opts);
const showIsolatedSaveDialog = (owner, opts) => nativeFileDialogRunner.showSaveDialog(owner, opts);

// 非同步帶逾時探測目錄，避免離線／慢速 NAS 的 fs.statSync 卡死主行程，
// 並確保 Windows 對話框始終帶有實體目錄字串，不落回 ComDlg32\OpenSavePidlMRU 網路列舉。
async function resolveLastDir(kind, { fallbackKinds = [], timeoutMs = 450 } = {}) {
  const probeDir = async (dirPath, ms) => {
    if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
    let timer;
    try {
      const st = await Promise.race([
        fsp.stat(dirPath),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('__timeout__')), ms);
        }),
      ]);
      return Boolean(st?.isDirectory?.());
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
  if (!_lastDirs) {
    try {
      _lastDirs = settingsFile.read().lastDirs || {};
    } catch (_) {
      _lastDirs = null;
    }
  }
  const seen = new Set();
  const candidates = [];
  for (const key of [kind, ...fallbackKinds]) {
    const dir = _lastDirs?.[key];
    if (typeof dir === 'string' && dir.trim()) {
      const norm = dir.trim();
      if (!seen.has(norm)) {
        seen.add(norm);
        candidates.push(norm);
      }
    }
  }
  for (const dir of candidates) {
    if (await probeDir(dir, timeoutMs)) return dir;
  }
  const fallbacks = [];
  try {
    const docs = typeof app?.getPath === 'function' ? app.getPath('documents') : null;
    if (typeof docs === 'string' && docs.trim()) fallbacks.push(docs.trim());
  } catch (_) {}
  try {
    const home = typeof os?.homedir === 'function' ? os.homedir() : null;
    if (typeof home === 'string' && home.trim()) fallbacks.push(home.trim());
  } catch (_) {}
  for (const dir of fallbacks) {
    if (!seen.has(dir) && await probeDir(dir, 250)) return dir;
  }
  return undefined;
}

async function resolveSaveDefaultPath(kind, rawName, options = {}) {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  const base = trimmed ? path.basename(trimmed) : '';
  const dir = await resolveLastDir(kind, options);
  if (dir && base) return path.join(dir, base);
  return base || dir;
}

let _nativeFileDialogBusy = false;
ipcMain.handle('dialog:openMedia', async (e) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (_nativeFileDialogBusy) return null;
  _nativeFileDialogBusy = true;
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveLastDir === 'function'
      ? await resolveLastDir('media', { fallbackKinds: ['project'] })
      : lastDir('media');
    const opts = {
      title: '匯入影片或音訊檔', properties: ['openFile', 'multiSelections'],
      defaultPath,   // 繞開 Windows shell 的 MRU／PIDL 網路名稱解析
      filters: [
        { name: '影音或圖片', extensions: ['mp4', 'mov', 'm4v', 'mkv', 'mxf', 'avi', 'm2ts', 'mts', 'ts', 'wmv', 'webm', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aif', 'aiff', 'jpg', 'jpeg', 'png'] },
        { name: '全部', extensions: ['*'] }
      ]
    };
    r = await (typeof showIsolatedOpenDialog === 'function'
      ? showIsolatedOpenDialog(owner, opts)
      : (owner ? dialog.showOpenDialog(owner, opts) : dialog.showOpenDialog(opts)));
  } finally {
    _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled) return null;
  rememberDir('media', r.filePaths[0]);
  r.filePaths.forEach(p => {
    fileAuthority.grantTrustedFile(p, { read: true, write: false });
    fileAuthority.grantScreenshotDirectory(path.dirname(p));
  });
  // 保持單選時的舊字串回傳值，讓專案遺失主影片的既有重選流程可無修改地繼續使用。
  return r.filePaths.length===1 ? r.filePaths[0] : r.filePaths;
});
ipcMain.handle('dialog:openAudio', async (e) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (_nativeFileDialogBusy) return [];
  _nativeFileDialogBusy = true;
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveLastDir === 'function'
      ? await resolveLastDir('audio', { fallbackKinds: ['media', 'project'] })
      : undefined;
    const opts = {
      title: '加入音軌檔', properties: ['openFile', 'multiSelections'],
      ...(defaultPath ? { defaultPath } : {}),
      filters: [{ name: '音訊', extensions: ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg'] }]
    };
    r = await (typeof showIsolatedOpenDialog === 'function'
      ? showIsolatedOpenDialog(owner, opts)
      : (owner ? dialog.showOpenDialog(owner, opts) : dialog.showOpenDialog(opts)));
  } finally {
    _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled) return [];
  if (typeof rememberDir === 'function') rememberDir('audio', r.filePaths[0]);
  r.filePaths.forEach(p => {
    fileAuthority.grantTrustedFile(p, { read: true, write: false });
    fileAuthority.grantScreenshotDirectory(path.dirname(p));
  });
  return r.filePaths;
});

/* ── 最近開啟的專案 ────────────────────────────────────────────────────────
   清單由【主程序】持有並持久化，renderer 只拿得到「顯示用的字串」與索引。

   為什麼不讓 renderer 存路徑再送回來開：那等於給了它一條
   「叫主程序讀任意檔案」的路。fileAuthority 的授權是【每次工作階段】的，
   重開程式後舊路徑本來就不再被授權——正確的作法是主程序自己記得使用者
   確實開過哪些檔，並且只在從這份清單開啟時才重新授予那一個檔案。 */
function loadRecentProjects() {
  // 讀取失敗不是空清單；交給 workspace 決定略過顯示或放棄本次合併。
  return settingsFile.read().recentProjects || [];
}

function saveRecentProjects(list) {
  // 失敗交回 workspace，才能讓 clearRecent 回報 false，而非假裝清除成功。
  settingsFile.update(current => ({ ...current, recentProjects: list }));
}

/* 清單本身不含能力授予——只是給選單顯示用。
   `missing` 讓選單可以把已經不在的檔案標灰，而不是讓使用者點了才失敗。 */
ipcMain.handle('project:recentList', e => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return projectWorkspace.listRecent();
});

/* renderer 只送【索引】，路徑由主程序自己的清單決定——沒有路徑注入空間。
   讀取前才授予那一個檔案的能力（fileAuthority 是每次工作階段的）。 */
ipcMain.handle('project:openRecent', (e, token) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return projectWorkspace.openRecent(token);
});

ipcMain.handle('project:clearRecent', (e, options) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return projectWorkspace.clearRecent(options && typeof options === 'object' ? { keepPinned: Boolean(options.keepPinned) } : undefined);
});

ipcMain.handle('project:pinRecent', (e, payload) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const token = typeof payload === 'string' ? payload : payload?.token;
  const pinned = typeof payload === 'object' && payload !== null && typeof payload.pinned === 'boolean' ? payload.pinned : undefined;
  return projectWorkspace.pinRecent(token, pinned);
});

ipcMain.handle('project:pruneMissingRecent', e => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return projectWorkspace.pruneMissingRecent();
});

ipcMain.handle('project:draftSave', (e, record) => {
  if (!isMainWindowSender(e) || _isAppQuitting) return false;
  return projectDraftStore.save(record);
});
ipcMain.handle('project:draftList', (e) => {
  if (!isMainWindowSender(e)) return [];
  return projectDraftStore.list();
});
ipcMain.handle('project:draftOpen', (e, id) => {
  if (!isMainWindowSender(e) || _isAppQuitting) return null;
  return projectDraftStore.open(id);
});
ipcMain.handle('project:draftRemove', (e, id) => {
  if (!isMainWindowSender(e)) return false;
  return projectDraftStore.remove(id);
});

ipcMain.handle('dialog:openProject', async (e) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof _nativeFileDialogBusy !== 'undefined' && _nativeFileDialogBusy) return null;
  if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = true;
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveLastDir === 'function'
      ? await resolveLastDir('project', { fallbackKinds: ['media'] })
      : lastDir('project');
    const opts = {
      title: '開啟專案', properties: ['openFile'],
      defaultPath,
      filters: [{ name: 'SUB Tool 專案', extensions: ['subtool', 'json'] }]
    };
    r = await (typeof showIsolatedOpenDialog === 'function'
      ? showIsolatedOpenDialog(owner, opts)
      : (owner ? dialog.showOpenDialog(owner, opts) : dialog.showOpenDialog(opts)));
  } finally {
    if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled) return null;
  rememberDir('project', r.filePaths[0]);
  return projectWorkspace.open(r.filePaths[0]);
});
ipcMain.handle('dialog:saveProject', async (e, { name, b64 }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!projectWorkspace.acceptsRendererProject(b64)) return null;
  if (typeof _nativeFileDialogBusy !== 'undefined' && _nativeFileDialogBusy) return null;
  if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = true;
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveSaveDefaultPath === 'function'
      ? await resolveSaveDefaultPath('project', name, { fallbackKinds: ['media'] })
      : name;
    const opts = { title: '儲存專案', defaultPath, filters: [{ name: 'SUB Tool 專案', extensions: ['subtool'] }] };
    r = await (typeof showIsolatedSaveDialog === 'function'
      ? showIsolatedSaveDialog(owner, opts)
      : (owner ? dialog.showSaveDialog(owner, opts) : dialog.showSaveDialog(opts)));
  } finally {
    if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled) return null;
  if (typeof rememberDir === 'function') rememberDir('project', r.filePath);
  /* 儲存時的 JSON 來自 renderer；只授權使用者剛在原生對話框選定的專案檔，
     不可據此替其中任意宣告的 media path 升權。重新從原生開啟該專案時，才會走
     projectWorkspace 解析已取得的檔案內容。 */
  try {
    const projectRoot = ExportLease.captureOutputDirectory(path.dirname(r.filePath));
    return await projectWorkspace.writeRendererProject(r.filePath, b64, { remember: true, projectRoot });
  }
  catch (error) { return error?.code === 'PROJECT_DESTINATION_CHANGED' ? { code: 'PROJECT_DESTINATION_CHANGED' } : null; }
});

ipcMain.handle('dialog:importSub', async (e, kind) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof _nativeFileDialogBusy !== 'undefined' && _nativeFileDialogBusy) return null;
  if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = true;
  const filt = {
    any: ['srt', 'vtt', 'ass', 'ssa', 'txt'],
    srt: ['srt'],
    vtt: ['vtt'],
    ass: ['ass', 'ssa'],
    encore: ['txt'],
    txt: ['txt'],
  }[kind] || ['*'];
  const filterLabel = kind === 'any' ? '字幕檔 (SRT / VTT / ASS / SSA / TXT)' : String(kind || 'SUB').toUpperCase();
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveLastDir === 'function'
      ? await resolveLastDir('sub', { fallbackKinds: ['project', 'media'] })
      : undefined;
    const opts = {
      title: '匯入字幕', properties: ['openFile'],
      ...(defaultPath ? { defaultPath } : {}),
      filters: [{ name: filterLabel, extensions: filt }, { name: '全部', extensions: ['*'] }]
    };
    r = await (typeof showIsolatedOpenDialog === 'function'
      ? showIsolatedOpenDialog(owner, opts)
      : (owner ? dialog.showOpenDialog(owner, opts) : dialog.showOpenDialog(opts)));
  } finally {
    if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled) return null;
  if (typeof rememberDir === 'function') rememberDir('sub', r.filePaths[0]);
  const buf = fs.readFileSync(r.filePaths[0]);
  return { path: r.filePaths[0], name: path.basename(r.filePaths[0]), b64: buf.toString('base64') };
});
ipcMain.handle('dialog:exportSub', async (e, { name, b64, ext }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof _nativeFileDialogBusy !== 'undefined' && _nativeFileDialogBusy) return null;
  if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = true;
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveSaveDefaultPath === 'function'
      ? await resolveSaveDefaultPath('export', name, { fallbackKinds: ['project', 'media'] })
      : name;
    const opts = { title: '匯出字幕', defaultPath, filters: [{ name: (ext || 'txt').toUpperCase(), extensions: [ext || 'txt'] }] };
    r = await (typeof showIsolatedSaveDialog === 'function'
      ? showIsolatedSaveDialog(owner, opts)
      : (owner ? dialog.showSaveDialog(owner, opts) : dialog.showSaveDialog(opts)));
  } finally {
    if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled) return null;
  if (typeof rememberDir === 'function') rememberDir('export', r.filePath);
  // 單檔與批次共用完整寫入後才發布的交易，失敗不可先截斷使用者的舊字幕。
  const { written, conflicted } = await directoryOutput.write(path.dirname(r.filePath), [{ name: path.basename(r.filePath), b64 }]);
  if (conflicted) throw new Error('匯出期間目的檔已變更，請重新選擇輸出位置並確認');
  if (written !== 1) throw new Error('無法寫入所選字幕檔案');
  return r.filePath;
});
ipcMain.handle('dialog:importFont', async (e) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof _nativeFileDialogBusy !== 'undefined' && _nativeFileDialogBusy) return null;
  if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = true;
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveLastDir === 'function'
      ? await resolveLastDir('font', { fallbackKinds: ['project', 'media'] })
      : undefined;
    const opts = {
      title: '匯入字型', properties: ['openFile'],
      ...(defaultPath ? { defaultPath } : {}),
      filters: [{ name: '字型檔', extensions: ['ttf', 'otf', 'woff', 'woff2', 'ttc'] }, { name: '全部', extensions: ['*'] }]
    };
    r = await (typeof showIsolatedOpenDialog === 'function'
      ? showIsolatedOpenDialog(owner, opts)
      : (owner ? dialog.showOpenDialog(owner, opts) : dialog.showOpenDialog(opts)));
  } finally {
    if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled || !r.filePaths[0]) return null;
  if (typeof rememberDir === 'function') rememberDir('font', r.filePaths[0]);
  const src = r.filePaths[0];
  const root = userFontsDir();
  try {
    const name = path.basename(src);
    const dest = path.join(root, name);
    fs.copyFileSync(src, dest);
    return name.replace(/\.(ttf|otf|ttc|woff2?)$/i, '');
  } catch (e) {
    console.error('[fonts] import error', e);
    return null;
  }
});

/* ---- 匯出影片序列（ProRes 422 HQ / MP4 H.264；燒錄可見軌字幕；各段原音混入其時段） ----
   items：依時間軸順序的陣列，clip={type:'clip',path,in,out} 或 gap={type:'gap',dur}。
   單一 filtergraph：各段 trim→fps→scale/pad 到 WxH，間隙用 color/anullsrc 生成，concat 串接，
   最後以 ass 濾鏡燒字幕（用 cwd 讓字幕檔以 basename 引用，避開 Windows 路徑跳脫地獄）。 */
// ProRes 母帶的音訊也必須保留交付品質。24-bit PCM 不經 AAC cache／有損重編，
// 並與多聲道 WAV 匯出的 pcm_s24le 保持一致。
function proresArgs() { return ['-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le', '-c:a', 'pcm_s24le']; }
/* 匯出用的 H.264 參數：以「目標位元率」編碼（vencArgs() 是畫質模式 CQ/CRF，供轉檔 proxy 用，不可混用）。
   各編碼器的速率控制旗標不同；maxrate=目標、bufsize=2×目標 → 近似封頂 VBR，位元率穩定可預測。 */
function vencArgsBitrate(kbps) {
  return deliveryVideoEncoderArgs(VENC, kbps);
}
/* 匯出的純決策邏輯由 export-plan.js 擁有；這裡只取准入時實際需要的規則。
   找交付用字型仍在 main，因為它需要讀取檔案系統。 */
const {
  prepareDeliveryPayload,
} = require('./export-plan');

/* 交付用 TC 必須固定使用專案隨附的更紗黑體等寬版本。
   不能再掃到 font/ 裡第一個字型：目錄順序會讓匯出回退至比例數字，
   導致例如 1 與 8 的寬度不同，時間碼在每格更新時左右跳動。 */
function _findExportTimecodeFont() {
  const roots = typeof fontsRoots === 'function' ? fontsRoots() : [fontsRoot()].filter(Boolean);
  for (const root of roots) {
    const font = root && path.join(root, '更紗黑體', 'sarasa-mono-tc-nerd-regular.ttf');
    try { if (font && fs.existsSync(font)) return font; } catch (e) {}
  }
  return null;
}

/* ===== 背景匯出佇列與 QueueManager ===== */
let EXPORT_QUEUE_DIR = null;
let SHARED_OUTPUT_LOCK = null;
let queueWin = null;
let exportRecoveryWarningsShown = false;
function showExportRecoveryWarnings(warnings) {
  if (exportRecoveryWarningsShown || !warnings?.length || _isAppQuitting || !mainWin || mainWin.isDestroyed()) return;
  exportRecoveryWarningsShown = true;
  const details = warnings.slice(0, 5).map(warning =>
    `${String(warning.outPath || '').slice(0, 256)}\n${String(warning.message || '無法確認舊交付身分').slice(0, 256)}`);
  if (warnings.length > 5) details.push(`另有 ${warnings.length - 5} 筆；詳細內容請查看應用程式記錄。`);
  // This notification never owns initialization, queue persistence or quit.
  try {
    void dialog.showMessageBox(mainWin, { type: 'warning', title: '未完成交付檔案已保留',
      message: '部分交付暫存檔與輸出鎖無法安全清理，已保留原檔案。',
      detail: `${details.join('\n\n')}\n\n請檢查保留檔案；在佇列重新選擇原輸出資料夾後重試。若舊鎖仍無法清理，請以新檔名建立交付工作。`,
      buttons: ['知道了'], noLink: true,
    }).catch(error => console.error('[Export watchdog] 無法顯示復原提示：', error));
  } catch (error) { console.error('[Export watchdog] 無法顯示復原提示：', error); }
}
let QueueManager = null;
/* 分類的唯一來源在 export-queue.js */
const OUTPUT_RESERVED_STATUSES = { has: reservesOutput };

function ensureExportQueueDir() {
  if (!EXPORT_QUEUE_DIR) throw new Error('匯出佇列目錄尚未初始化');
  QueueStore.ensureDir(EXPORT_QUEUE_DIR);
}

/* 交付與可重建快取共用同一個 execution outcome；module 內部保留兩個真實 adapters：
   交付由獨立 watchdog 持有，可重建的 proxy／ingest 則由 Electron main 直接持有。 */
const ffmpegExecution = createFFmpegExecution({
  getFFmpegPath: () => FFMPEG,
  getFFprobePath: () => FFPROBE,
  getUserDataDir: () => app.getPath('userData'),
  getQueueDir: () => EXPORT_QUEUE_DIR,
  getSharedOutputLock: () => SHARED_OUTPUT_LOCK,
  ensureQueueDir: ensureExportQueueDir,
  moduleDir: __dirname,
  isPackaged: () => app.isPackaged,
  getResourcesPath: () => process.resourcesPath,
  send: safeSend,
  onLogRetained: logPath => fileAuthority.grantDiagnosticLogFile(logPath),
  onLogError: (logPath, error) => {
    console.error(`[Queue] 無法寫入 ffmpeg 記錄 ${logPath}：`, error);
  },
});
const runFF = (args, options) => ffmpegExecution.execute(args, { ...options, executionKind: 'direct' });
const deliveryEncoder = { ready: ensureVideoEncoder, name: () => VENC, hwdecArgs, bitrateArgs: vencArgsBitrate, proresArgs };
const deliveryCapabilities = createDeliveryCapabilities({
  getFFmpegPath: () => FFMPEG,
  checkSpace: spec => require('./delivery-space').inspectDeliverySpace(spec, EXPORT_QUEUE_DIR, {
    pending: (QueueManager?.jobs() || []).filter(job => job.status === 'queued' || job.status === 'running').map(job => job.payload),
  }),
  encoder: deliveryEncoder,
  getDiscPaths: () => require('./disc-authoring').nativeDiscPaths(app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'disc')
    : path.join(__dirname, 'disc')),
});
const clipFrameCache = createClipFrameCache({
  cacheRoot: source => IS_TRANSPORT_ACCEPTANCE ? path.join(app.getPath('userData'), 'clip-frames')
    : path.join(path.dirname(source), '.subtool_Cache', 'clip-frames'),
  fileAuthority,
  probe: source => {
    if (!mediaProbe) throw new Error('找不到 ffprobe');
    return mediaProbe.describe(source);
  },
  execute: runFF,
  isPreviewCacheMedia: source => mediaIntakeRuntime.isPreviewCacheMedia(source),
  isClosing: () => _isAppQuitting,
});
const clipAudioCache = createClipAudioCache({
  cacheRoot: source => IS_TRANSPORT_ACCEPTANCE ? path.join(app.getPath('userData'), 'clip-audio')
    : path.join(path.dirname(source), '.subtool_Cache', 'clip-audio'),
  fileAuthority,
  probe: source => {
    if (!mediaProbe) throw new Error('找不到 ffprobe');
    return mediaProbe.describe(source);
  },
  execute: runFF,
  isClosing: () => _isAppQuitting,
});
const deliveryRunner = createDeliveryRunner({
  queue: {
    assertJobCapabilities: job => QueueManager.assertJobCapabilities(job),
    reportProgress: (jobId, progress) => QueueManager.reportProgress(jobId, progress),
    registerActiveJob: (jobId, active) => QueueManager.registerActiveJob(jobId, active),
    clearActiveJob: jobId => QueueManager.clearActiveJob(jobId),
    activeJob: jobId => QueueManager.activeJob(jobId),
  },
  queueDir: () => EXPORT_QUEUE_DIR,
  tempDir: TMP,
  tempRootAuthority: TMP_OWNER,
  mediaProbe: () => mediaProbe,
  runFfmpeg: (args, options) => ffmpegExecution.execute(args, options),
  nativeCapabilities: deliveryCapabilities,
  encoder: deliveryEncoder,
  fonts: {
    root: fontsRoot,
    timecodeFile: _findExportTimecodeFont,
  },
  events: {
    senderForId: senderId => {
      try {
        const sender = webContents.fromId(senderId);
        return sender && !sender.isDestroyed() ? sender : null;
      } catch (error) { return null; }
    },
    fallbackSender: () => mainWin && !mainWin.isDestroyed() ? mainWin.webContents : null,
    send: safeSend,
  },
});

/* cache identity / metadata / fragmented-MP4 HTTP registry / ingest commit 由同一個
   runtime 持有；main 只保留 Electron IPC、FileAuthority 與原生工具的組裝點。 */
const mediaIntakeRuntime = createMediaIntakeRuntime({
  backgroundWaveforms: true,
  clipCacheRoots: () => ['clip-frames', 'clip-audio'].map(name => path.join(app.getPath('userData'), name)),
  cacheRoot: () => CACHE,
  waveformRecoveryRoot: () => WAVEFORM_RECOVERY,
  tempRoot: TMP,
  tempRootAuthority: TMP_OWNER,
  // 真機驗收必須維持母素材唯讀；所有衍生檔只進隔離 profile 的中央 cache。
  allowSidecarCache: !IS_TRANSPORT_ACCEPTANCE,
  fileAuthority,
  ffmpegExecution,
  getPerformanceProfile: () => (typeof currentPerformanceProfile === 'function' ? currentPerformanceProfile() : null),
  getEncoder: () => VENC,
  readyEncoder: ensureVideoEncoder,
  describeVideo: async src => (await mediaProbe.describe(src,{reusePreview:true})).video,
  // 桌面版一律由單一連續 FFmpeg 轉出含音訊的單檔 Proxy，避免長片分段重複開檔與重組停頓。
  describeAudio: async src => (await mediaProbe.describe(src,{reusePreview:true})).audio,
  createTempPath: tmpPath,
  sendProgress: (target, payload) => safeSend(target, 'task-progress', payload),
  forgetTemporaryFile: file => tempFiles.delete(file),
  log: (message, ...args) => {
    if (String(message).startsWith('[HTTP]')) console.error(message, ...args);
    else console.warn(message, ...args);
  },
});
const speechAudioCompressor = createSpeechAudioCompressor({
  createTempPath: tmpPath,
  produceTemporaryFile: (file, produce) => mediaIntakeRuntime.produceTemporaryFile(file, produce),
  withTemporaryDescriptor: (file, owner, work) => mediaIntakeRuntime.withTemporaryDescriptor(file, owner, work),
  cleanupGeneratedFile: file => mediaIntakeRuntime.cleanupGeneratedFile(file),
  execute: (args, options) => runFF(args, options)
});
const speechCompressionRuntime = createSpeechCompressionRuntime({ compressor: speechAudioCompressor });
// 桌面版預設不從外部環境變數預填金鑰，確保首次開啟時欄位空白並由使用者自行輸入儲存。
const screenTextSettings = createScreenTextSettings({ configDir: getConfigDir, safeStorage, env: {} });
const frameOcrResourcesDir = app.isPackaged ? path.join(process.resourcesPath, 'frame-ocr') : undefined;
const paddleServerManager = createPaddleServerManager({
  dir: () => path.join(app.getPath('userData'), 'paddle-server'),
  requestFn: (url, init) => session.defaultSession.fetch(url, { ...init, credentials: 'omit' }),
  onBroadcastProgress: info => safeWinSend(mainWin, 'ocr:server-model-progress', info),
});
const localVisionGpu = createLocalVisionGpuEngine({
  BrowserWindow,
  ipcMain,
  resourcesDir: frameOcrResourcesDir,
  serverPaddleDir: () => paddleServerManager.resolveDir(),
});
const frameTextRuntime = createFrameTextRuntime({
  resourcesDir: frameOcrResourcesDir,
  visionGpu: localVisionGpu,
  paddleServer: paddleServerManager,
  settings: screenTextSettings,
  request: (url, init) => session.defaultSession.fetch(url, { ...init, credentials: 'omit' }),
});
const speechCloud = createSpeechCloud({configDir:getConfigDir, safeStorage,
  request:(url, init) => session.defaultSession.fetch(url, { ...init, credentials:'omit' })});
const screenTextRuntime = createScreenTextRuntime({
  executable: () => path.join(app.isPackaged ? path.join(process.resourcesPath, 'card-vision')
    : path.join(__dirname, 'card-vision', 'bin', `${process.platform}-${process.arch}`),
  process.platform === 'win32' ? 'subtool-card-vision.exe' : 'subtool-card-vision'),
  settings: screenTextSettings,
  cacheDir: () => path.join(getConfigDir(), 'card-vision-cache'),
  ffmpegPath: () => FFMPEG,
  ffprobePath: () => FFPROBE,
  visionGpu: localVisionGpu,
  paddleServer: paddleServerManager,
  request: (url, init) => session.defaultSession.fetch(url, { ...init, credentials: 'omit' }),
  onProgress: (sender, update) => safeSend(sender, 'ocr:progress', update),
});
const speechAudioReader = createSpeechAudioReader({
  getFFmpegPath: () => FFMPEG,
  probe: (source, options) => {
    if (!mediaProbe) throw new Error('找不到 ffprobe');
    return mediaProbe.describe(source, options);
  },
});
const nativeAudioMeter = createNativeAudioMeter({
  spawn,
  ffmpeg: () => FFMPEG,
  describeSource: source => mediaProbe?.describe(source),
});
const vocalWaveformRuntime = createVocalWaveformRuntime({
  getFFmpegPath: () => FFMPEG,
  probe: (source, options) => {
    if (!mediaProbe) throw new Error('找不到 ffprobe');
    return mediaProbe.describe(source, options);
  },
});
const sceneCutRuntime = createSceneCutRuntime({
  getFFmpegPath: () => FFMPEG,
  getPerformanceProfile: () => (typeof currentPerformanceProfile === 'function' ? currentPerformanceProfile() : null),
  fingerprintSource: motherSourceFingerprint,
  withEffectCache: IS_TRANSPORT_ACCEPTANCE ? null : (src, work) => mediaIntakeRuntime.withAudioEffectCache(src, work),
  probe: (source, options) => {
    if (!mediaProbe) throw new Error('找不到 ffprobe');
    return mediaProbe.describe(source, options);
  },
});
const audioNormalizationRuntime = createAudioNormalizationRuntime({
  createTempPath: tmpPath,
  withEffectCache: IS_TRANSPORT_ACCEPTANCE ? null : (src,work) => mediaIntakeRuntime.withAudioEffectCache(src,work),
  grantRead: file => fileAuthority.grantTrustedFile(file,{read:true,write:false}),
  produceTemporaryFile: (file, produce) => mediaIntakeRuntime.produceTemporaryFile(file, produce),
  withTemporaryDescriptor: (file, owner, work) => mediaIntakeRuntime.withTemporaryDescriptor(file, owner, work),
  fingerprintSource: motherSourceFingerprint,
  execute: (args, options) => runFF(args, options),
  probe: (source, options) => {
    if (!mediaProbe) throw new Error('找不到 ffprobe');
    return mediaProbe.describe(source, options);
  },
  removeFile: async file => {
    try {
      await fs.promises.unlink(file);
      tempFiles.delete(file);
    } catch (error) {
      if (error?.code === 'ENOENT') tempFiles.delete(file);
    }
  },
});

/* 准入政策（能不能進佇列、需要哪些檔案能力）由 export-queue.js 的 createExportAdmission 擁有——
   那四條規則原本散在這裡，與 BrowserWindow／dialog／spawn 糾纏，因此一行測試都沒有，
   而其中一條正是鐵律 §0.8 的守門員（不可拿 proxy.mp4／chNN.m4a 匯出）。
   外部能力全部由這裡注入，本檔只留「接線」。 */
const _admission = createExportAdmission({
  expectedExtensionFor: expectedExportExtension,
  outputKeyFor: outPath => ExportLease.outputKey(outPath),
  mergeSourcePaths: (payload, sourcePaths) => QueueStore.mergeSourcePaths(payload, sourcePaths),
  currentJobs: () => QueueManager ? QueueManager.jobs() : [],
  reservesOutput: status => OUTPUT_RESERVED_STATUSES.has(status),
  canReadSource: file => fileAuthority.canRead(file),
  canWriteDelivery: file => fileAuthority.canWriteDelivery(file),
  isPreviewCacheMedia: file => mediaIntakeRuntime.isPreviewCacheMedia(file),
});

/* 以下維持原本的名字，呼叫端不動——它們現在只是轉呼叫。 */
const queueOutputKey = job => _admission.outputKey(job);
const assertQueueOutputFormat = job => _admission.assertOutputFormat(job);
/* 匯出 payload 是 renderer 的資料快照，不能因為進了佇列就自動升格成檔案能力。
   sourcePaths 在 enqueue 時凍結，重啟時則只從 app 自己持久化的 job snapshot 重新授予
   精確檔案能力；任何後來摻入 payload 的路徑都仍會被這裡拒絕。 */
const queueSourcePaths = job => _admission.sourcePathsOf(job);

function grantPersistedQueueJobCapabilities(job) {
  const sourcePaths = queueSourcePaths(job);
  for (const sourcePath of sourcePaths) {
    try {
      if (!fs.statSync(sourcePath).isFile()) continue;
      assertMasterExportMedia(sourcePath, '恢復匯出來源');
      fileAuthority.grantTrustedFile(sourcePath, { read: true, write: false });
    } catch (error) {}
  }
  try {
    assertQueueOutputFormat(job);
    if (job.outputAuthority) fileAuthority.restoreDeliveryFile(job.payload.outPath, job.outputAuthority);
  } catch (error) {}
}

function openQueueWindow() {
  if (queueWin && !queueWin.isDestroyed()) {
    if (queueWin.isMinimized()) queueWin.restore();
    queueWin.show();
    queueWin.focus();
    return;
  }
  const display = mainWin && !mainWin.isDestroyed()
    ? screen.getDisplayMatching(mainWin.getBounds())
    : screen.getPrimaryDisplay();
  const { x, y, width: availableWidth, height: availableHeight } = display.workArea;
  const width = Math.min(1240, availableWidth);
  const height = Math.min(availableHeight, Math.max(760, Math.round(availableHeight * 0.92)));
  queueWin = new BrowserWindow({
    x: x + Math.round((availableWidth - width) / 2),
    y: y + Math.round((availableHeight - height) / 2),
    width,
    height,
    minWidth: Math.min(960, availableWidth),
    minHeight: Math.min(600, availableHeight),
    backgroundColor: '#0d1017',
    title: '匯出佇列監控',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'queue-preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    }
  });
  /* 主視窗有 setMenu(null)，這裡先前沒有——於是佇列視窗留著 Electron 的
     預設應用選單（autoHideMenuBar 只是把它藏起來，加速鍵仍然是活的）。
     兩個視窗對鍵盤的行為不一致本身就是意外的來源，補齊。 */
  queueWin.setMenu(null);
  attachUiZoomShortcuts(queueWin);
  const queueDocument = path.join(__dirname, 'queue.html');
  localResourceServer.protectApplicationWindow(queueWin, { document: queueDocument });
  queueWin.loadFile(queueDocument);
  if (typeof queueDesktopFeedback !== 'undefined') queueDesktopFeedback?.reapplyTaskbar?.();
  /* 關掉監控視窗如果會順帶結束整個程式，而且還有工作在轉檔，就先問過使用者。
     這裡不能只看「有沒有在轉檔」——主視窗還開著時，關監控視窗只是收起監控畫面，
     轉檔照跑，這種情況跳確認視窗只會擾民。 */
  queueWin.on('close', (e) => {
    if (_isAppQuitting || _allowQueueWindowClose) return;
    if (!queueWindowCloseEndsApp()) return;
    const liveCount = QueueManager.liveWorkCount();
    if (liveCount === 0) return;
    e.preventDefault();
    const win = queueWin;
    const attempts = new Map(QueueManager.jobs().filter(job => isLiveWork(job.status)).map(job => [job.id, job.attempt]));
    requestQueueConfirmation(win, {
      cancel:'繼續轉檔', accept:'中斷並關閉',
      title: '仍有匯出工作進行中',
      message: `還有 ${liveCount} 個匯出工作正在轉檔`,
      detail: '這是最後一個視窗，關閉它會結束程式並中斷轉檔，已寫出的半成品會被清除。\n確定要關閉嗎？',
    }).then(approved => {
      if (!approved) { _quitAfterQueueClose = false; return; }
      if (queueWin !== win || win.isDestroyed() || !queueWindowCloseEndsApp()) { _quitAfterQueueClose = false; return; }
      if (QueueManager.jobs().some(job => isLiveWork(job.status) && (!attempts.has(job.id) || attempts.get(job.id) !== job.attempt))) {
        _quitAfterQueueClose = false;
        return;
      }
      _allowQueueWindowClose = true;
      try { if (win && !win.isDestroyed()) win.close(); } finally { _allowQueueWindowClose = false; }
    }).catch(error => {
      _quitAfterQueueClose = false;
      console.error('[Queue] 關閉確認對話框失敗：', error);
    });
  });
  queueWin.on('closed', () => {
    const quitNow = _quitAfterQueueClose;
    _quitAfterQueueClose = false;
    queueWin = null;
    // 主視窗已由使用者關閉（目前是隱藏）後，再關監控視窗就等同整個程式都關閉。
    if (!_isAppQuitting && ((_mainHiddenForQueue && mainWin && !mainWin.isDestroyed()) || (quitNow && process.platform === 'darwin'))) {
      app.quit();
    }
  });
}

/* 關閉監控視窗會不會順帶結束程式：主視窗不在了（window-all-closed → quit），
   或主視窗只是為了讓監控視窗獨自存在而被隱藏（closed handler 會 app.quit()）。 */
function queueWindowCloseEndsApp() {
  if (!mainWin || mainWin.isDestroyed()) return true;
  return _mainHiddenForQueue;
}

function queueStatusSnapshot() {
  return QueueManager.statusSnapshot();
}

/* 匯出佇列（排程／持久化／恢復／關機收尾）住在 electron/export-queue.js。

   那一整段原本就長在這裡，而它需要的狀態是【模組層的 let】——
   EXPORT_QUEUE_DIR / _queuePaused / _queueConcurrency / _activeQueueCount。
   於是 main.js 成為唯一持有狀態的地方，同時還持有媒體快取、字型掃描、
   本機 HTTP 伺服器、mpv 整合⋯⋯十種互不相關的狀態。

   現在佇列【自己擁有】那些狀態；單份工作的完整執行交易則由
   delivery-runner.js 持有。這裡只負責 Electron adapters 與事件接線。 */
const powerSaveGuard = createPowerSaveGuard({ powerSaveBlocker });
const queueDesktopFeedback = createQueueDesktopFeedback({
  powerSaveGuard,
  setProgressBar: (progress, options) => {
    for (const win of [mainWin, queueWin]) {
      if (!win || win.isDestroyed?.() || typeof win.setProgressBar !== 'function') continue;
      if (progress < 0) win.setProgressBar(-1);
      else win.setProgressBar(progress, options);
    }
  },
  notify: ({ title, body }) => {
    if (IS_TRANSPORT_ACCEPTANCE || !Notification || typeof Notification.isSupported !== 'function' || !Notification.isSupported()) return;
    const n = new Notification({ title, body, silent: false });
    n.on('click', () => {
      showMainWindow();
      openQueueWindow();
    });
    n.show();
  },
});

QueueManager = createExportQueue({
  dir: () => EXPORT_QUEUE_DIR,
  store: QueueStore,
  history: QueueHistory,
  admission: _admission,
  grantPersistedCapabilities: grantPersistedQueueJobCapabilities,
  grantCompletedOutputReveal: file => fileAuthority.grantDeliveryReveal(file),
  canReadSource: file => fileAuthority.canRead(file),
  canWriteDelivery: file => fileAuthority.canWriteDelivery(file),
  captureOutputAuthority: file => fileAuthority.captureDeliveryOutput(file),
  isFile: p => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } },
  runJob: job => deliveryRunner.run(job),
  prepareDeliveryUpdate: prepareQueueDeliveryUpdate,
  onChanged: () => {
    safeWinSend(mainWin, 'queue:update');
    safeWinSend(mainWin, 'queue-status', queueStatusSnapshot());
    if (queueWin && !queueWin.isDestroyed()) safeWinSend(queueWin, 'queue:update');
    if (typeof queueDesktopFeedback !== 'undefined') {
      queueDesktopFeedback.sync({
        jobs: QueueManager.jobs(),
        isPaused: QueueManager.isPaused,
        shuttingDown: QueueManager.shuttingDown || _isAppQuitting,
      });
    }
  },
  onJobFailed: () => openQueueWindow(), // 失敗時把監控視窗叫出來
});

ipcMain.handle('project:openDroppedFile', (e, projectFile) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  /* Only preload can derive this path from an actual dropped File.  Do not
     pre-authorize it through fs:authorizeDroppedFile: a malformed project must
     leave no read/screenshot capability behind. */
  return projectWorkspace.open(projectFile);
});

// 僅限佇列視窗的同步純數值查詢；returnValue 賦值就會送出回覆，每條路徑只能寫一次。
ipcMain.on('queue:exactFrameRate', (event, value) => {
  if (!queueWin || queueWin.isDestroyed() || event.sender !== queueWin.webContents) {
    event.returnValue = null;
    return;
  }
  if (typeof value !== 'number' && typeof value !== 'string') {
    event.returnValue = null;
    return;
  }
  event.returnValue = exactDeliveryFrameRate(value);
});

ipcMain.handle('queue:getAll', e => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  return {
    jobs: QueueManager.jobs().map(job => {
      let actualSizeBytes = null;
      let outputExists = false;
      if (job.status === JOB_STATUS.DONE && typeof job.payload?.outPath === 'string' && job.payload.outPath) {
        try {
          const st = fs.statSync(job.payload.outPath);
          if (st.isFile()) {
            outputExists = true;
            if (Number.isFinite(st.size) && st.size >= 0) actualSizeBytes = st.size;
          }
        } catch (_) {}
      }
      return {
        ...job,
        ...(job.status === JOB_STATUS.DONE ? { outputExists, ...(actualSizeBytes !== null ? { actualSizeBytes } : {}) } : {}),
        payload: {
          ...job.payload,
          audioSummary: QueueHistory.audioSummary(job.payload),
          ...(job.status === JOB_STATUS.QUEUED || job.status === JOB_STATUS.RUNNING ? { sizeLabel: deliverySizeLabel(job.payload) } : {}),
        },
      };
    }),
    isPaused: QueueManager.isPaused,
    concurrency: QueueManager.concurrency,
    deliveryFormatPresets: DELIVERY_FORMAT_PRESETS,
    mp3Bitrates: MP3_BITRATES,
  };
});
ipcMain.handle('queue:getStatus', e => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  return queueStatusSnapshot();
});

ipcMain.handle('queue:openOutput', async (e, jobId) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  if (typeof jobId !== 'string' || !jobId || jobId.length > 128) throw new TypeError('無效的佇列工作識別');
  const job = QueueManager.jobs().find(current => current.id === jobId);
  if (!job || job.status !== JOB_STATUS.DONE) throw new Error('僅能開啟已完成的匯出成品');
  assertQueueOutputFormat(job);
  const outPath = path.resolve(job.payload.outPath);
  const permitted = requirePermittedDeliveryRevealPath(outPath);
  const targetPath = path.resolve(permitted || outPath);
  let st;
  try { st = fs.lstatSync(targetPath); } catch (_) { st = null; }
  if (!st || !st.isFile() || st.isSymbolicLink()) throw new Error('找不到已完成的輸出檔案，可能已被移動或刪除');
  const { shell } = require('electron');
  const errMsg = await shell.openPath(targetPath);
  if (errMsg) throw new Error(errMsg);
  return true;
});

ipcMain.handle('queue:estimateSize', (event, id, draft) => {
  if (event.sender !== queueWin?.webContents) return null;
  const p = QueueManager.jobs().find(job => job.id === id && job.status === JOB_STATUS.QUEUED)?.payload;
  if (!p || !draft) return null;
  return deliverySizeLabel({ ...p, format: draft.format, mp3Kbps: draft.mp3Kbps,
    ...deliveryEstimateDimensions({ canvasW: p.canvasW || p.width, canvasH: p.canvasH || p.height,
      format: draft.format, targetH: draft.targetH, targetW: draft.targetW, videoKbps: draft.videoKbps }) });
});

ipcMain.handle('queue:pause', (e, paused) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  QueueManager.setPaused(paused);
});

ipcMain.handle('queue:resume', e => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  if (QueueManager.shuttingDown) return false;
  QueueManager.setPaused(false);
  return true;
});

ipcMain.handle('queue:setConcurrency', (e, c) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  QueueManager.setConcurrency(c);
});

ipcMain.handle('queue:stopJob', (e, jobId) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  return QueueManager.stopJob(jobId);
});

ipcMain.handle('queue:retryJob', (e, jobId) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  return QueueManager.retryJob(jobId);
});

ipcMain.handle('queue:retryWithOutputConfirmation', async (e, jobId) => {
  const fail = message => ({ status: 'failed', message });
  const job = QueueManager.jobs().find(current => current.id === jobId);
  if (!job || !isRetryable(job.status) || QueueManager.shuttingDown
    || !ExportLease.needsDeliveryDestinationConfirmation(job.outputAuthority)) return fail('這份工作不需要或不能重新確認輸出');
  if (typeof job.outputAuthority?.outPath !== 'string' || !Array.isArray(job.outputAuthority.parents) || !job.outputAuthority.parents.length) {
    return fail('此舊工作缺少原輸出目錄身分，無法安全重新確認；請從原專案建立新交付。原工作與字幕快照仍保留。');
  }
  const win = queueWin, sender = e.sender, frame = e.senderFrame;
  if (!win || win.isDestroyed() || sender !== win.webContents || sender.isDestroyed() || !frame || sender.mainFrame !== frame) return fail('佇列視窗已變更');
  const status = job.status, attempt = job.attempt, payload = job.payload;
  const snapshot = JSON.stringify({ payload, sourcePaths: job.sourcePaths, assRef: job.assRef, authority: job.outputAuthority });
  let queueLeaseProof = null;
  try {
    const queueRoot = ExportLease.captureOutputDirectory(EXPORT_QUEUE_DIR);
    queueLeaseProof = ExportLease.captureOutputAuthority(path.join(ExportLease.leaseRoot(EXPORT_QUEUE_DIR), '.subtool-queue-proof'), queueRoot);
  } catch (error) { /* A missing or replaced lease root cannot prove old writers are gone. */ }
  let navigated = false;
  const confirmationAbort = new AbortController();
  const onNavigation = (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) { navigated = true; confirmationAbort.abort(); } };
  const onDestroyed = () => confirmationAbort.abort();
  sender.on('did-start-navigation', onNavigation);
  sender.on('destroyed', onDestroyed);
  const owns = () => !QueueManager.shuttingDown && queueWin === win && !win.isDestroyed()
    && !navigated && !sender.isDestroyed() && sender.mainFrame === frame && e.senderFrame === frame
    && QueueManager.jobs().find(current => current.id === jobId) === job
    && job.status === status && job.attempt === attempt && job.payload === payload
    && JSON.stringify({ payload: job.payload, sourcePaths: job.sourcePaths, assRef: job.assRef, authority: job.outputAuthority }) === snapshot;
  try {
    const extension = expectedExportExtension(payload.format);
    const saveOpts = { title: '重新確認舊交付的輸出檔案', defaultPath: payload.outPath,
      filters: [{ name: extension.toUpperCase(), extensions: [extension] }] };
    let selected;
    const useBusy = typeof _nativeFileDialogBusy !== 'undefined';
    if (useBusy && _nativeFileDialogBusy) return fail('另一個檔案視窗正在開啟中，請稍候再試');
    if (useBusy) _nativeFileDialogBusy = true;
    try {
      selected = await (typeof showIsolatedSaveDialog === 'function'
        ? showIsolatedSaveDialog(win, saveOpts)
        : dialog.showSaveDialog(win, saveOpts));
    } finally {
      if (useBusy) _nativeFileDialogBusy = false;
    }
    if (selected.canceled || !selected.filePath) return { status: 'cancelled', message: '已取消選擇，原工作與字幕快照仍保留' };
    if (!owns()) return fail('工作或佇列視窗已變更，本次選擇未套用');
    const target = path.resolve(selected.filePath);
    if (path.extname(target).toLowerCase() !== `.${extension.toLowerCase()}`) return fail(`請選擇副檔名為 .${extension} 的輸出檔案`);
    const root = ExportLease.captureOutputDirectory(path.dirname(target));
    const evidence = await ExportLease.captureDestinationEvidenceAsync(ExportLease.captureOutputAuthority(target, root), {signal:confirmationAbort.signal});
    if (!owns()) return fail('工作或佇列視窗已變更，本次選擇未套用');
    if (evidence.destinationEvidence.identity !== null) {
      const approved = await requestQueueConfirmation(win, { title: '確認覆寫舊交付的輸出',
        message: '此舊交付缺少原始覆寫確認。是否覆寫目前選擇的檔案？',
        detail:target, accept:'覆寫並重試', cancel:'取消' }, confirmationAbort.signal);
      if (!approved) return { status: 'cancelled', message: '已取消覆寫，原工作與字幕快照仍保留' };
    }
    if (!owns()) return fail('工作或佇列視窗已變更，本次確認未套用');
    let oldDirectoryUnavailable = false;
    try { ExportLease.assertOutputAuthority(job.outputAuthority, payload.outPath); }
    catch (error) { oldDirectoryUnavailable = true; }
    ExportLease.assertOutputAuthority(evidence, target);
    await ExportLease.assertDeliveryDestinationEvidenceAsync(evidence, {signal:confirmationAbort.signal});
    if (!owns()) return fail('工作或佇列視窗已變更，本次確認未套用');
    if (!queueLeaseProof || !SHARED_OUTPUT_LOCK) return fail('無法確認舊交付的輸出鎖目錄；請先確認原工作是否仍在轉檔並恢復原佇列資料。若無法恢復，請從原專案重新建立交付並選擇新檔名；原工作與字幕快照仍保留。');
    ExportLease.assertOutputAuthority(queueLeaseProof, queueLeaseProof.requestedPath);
    ExportLease.assertOutputAuthority(SHARED_OUTPUT_LOCK.sharedAuthority, SHARED_OUTPUT_LOCK.sharedAuthority.requestedPath);
    if (oldDirectoryUnavailable) {
      const oldParent = job.outputAuthority?.parents?.at(-1), selectedParent = evidence.parents.at(-1);
      if (!oldParent || (oldParent.dev === selectedParent.dev && oldParent.ino === selectedParent.ino)) {
        return fail('原輸出目錄無法確認；請選擇不同的實體資料夾');
      }
    }
    const originalKey = ExportLease.outputKey(job.outputAuthority.outPath);
    const guardedKeys = new Set([originalKey, ExportLease.outputKey(target)]);
    const selectedEntry = ExportLease.outputReservationEntry(target);
    if (selectedEntry) guardedKeys.add(ExportLease.outputKey(selectedEntry));
    if (!oldDirectoryUnavailable) {
      const originalEntry = ExportLease.outputReservationEntry(job.outputAuthority.outPath);
      if (originalEntry) guardedKeys.add(ExportLease.outputKey(originalEntry));
    }
    for (const directory of [EXPORT_QUEUE_DIR, SHARED_OUTPUT_LOCK.sharedQueueDir]) {
      for (const entry of ExportLease.listLeases(directory)) {
        if (!entry.valid) return fail('無法確認既有輸出鎖；請先檢查佇列中的保留成品');
        if (entry.owner.jobId === job.id || guardedKeys.has(entry.key) || guardedKeys.has(entry.owner.aliasOf?.key)) {
          return fail('舊工作仍有輸出鎖或保留成品；請先確認原程序已停止並檢查保留檔案');
        }
      }
    }
    ExportLease.assertOutputAuthority(queueLeaseProof, queueLeaseProof.requestedPath);
    ExportLease.assertOutputAuthority(SHARED_OUTPUT_LOCK.sharedAuthority, SHARED_OUTPUT_LOCK.sharedAuthority.requestedPath);
    if (!owns()) return fail('工作或佇列視窗已變更，本次確認未套用');
    if (!QueueManager.retryJob(jobId, { confirmedOutput: evidence, oldDirectoryUnavailable })) return fail('無法重新加入佇列；請檢查來源、輸出衝突與保留的輸出鎖');
    return { status: 'retried', message: '已確認輸出並重新加入佇列' };
  } catch (error) { return fail(error?.message || '無法確認輸出檔案'); }
  finally { sender.removeListener('did-start-navigation', onNavigation); sender.removeListener('destroyed', onDestroyed); }
});

ipcMain.handle('queue:retryWithOutputDirectory', async (e, jobId) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) return { status: 'failed', message: '未授權的佇列視窗請求' };
  const job = QueueManager.jobs().find(current => current.id === jobId);
  const fail = message => ({ status: 'failed', message });
  if (!job || !isRetryable(job.status) || QueueManager.shuttingDown) return fail('這份工作目前不能重試');
  const { status, attempt, payload } = job;
  const outPath = payload?.outPath;
  if (typeof outPath !== 'string' || !outPath) return fail('工作缺少輸出路徑');
  const directory = path.dirname(outPath);
  const owns = () => !QueueManager.shuttingDown && QueueManager.jobs().find(current => current.id === jobId) === job
    && job.status === status && job.attempt === attempt && job.payload === payload && job.payload.outPath === outPath;
  try {
    const openOpts = {
      title: '重新選擇原輸出資料夾並重試', defaultPath: directory, properties: ['openDirectory'],
    };
    let result;
    const useBusy = typeof _nativeFileDialogBusy !== 'undefined';
    if (useBusy && _nativeFileDialogBusy) return fail('另一個檔案視窗正在開啟中，請稍候再試');
    if (useBusy) _nativeFileDialogBusy = true;
    try {
      result = await (typeof showIsolatedOpenDialog === 'function'
        ? showIsolatedOpenDialog(queueWin || mainWin, openOpts)
        : dialog.showOpenDialog(queueWin || mainWin, openOpts));
    } finally {
      if (useBusy) _nativeFileDialogBusy = false;
    }
    if (result.canceled || !result.filePaths?.length) return { status: 'cancelled', message: '已取消重新選擇，原工作與字幕快照仍保留' };
    if (!owns()) return fail('工作已變更，本次選擇未套用');
    const selected = ExportLease.captureOutputDirectory(result.filePaths[0]);
    const original = ExportLease.captureOutputDirectory(directory);
    const key = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (key(selected.path) !== key(original.path) || selected.dev !== original.dev || selected.ino !== original.ino) {
      return fail(`請選擇原輸出資料夾：${directory}；如需其他位置，請建立新的交付工作`);
    }
    fileAuthority.grantDeliveryDirectory(directory);
    try { fileAuthority.grantCompletedDeliveryReveal(outPath); } catch (_) {}
    if (!QueueManager.retryJob(jobId,{reauthorizedOutput:true})) return fail('無法重試：請檢查來源與保留的輸出鎖；舊鎖無法安全清理時，請以新檔名建立交付工作');
    return { status: 'retried', message: '已重新授權原輸出資料夾並重試' };
  } catch (error) { return fail(error?.message || '無法重新選擇輸出資料夾'); }
});

ipcMain.handle('queue:clearJob', (e, jobId) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  return QueueManager.clearJob(jobId);
});

ipcMain.handle('queue:clearCompleted', e => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  return QueueManager.clearCompleted();
});

ipcMain.handle('queue:reorderJob', (e, jobId, newIndex) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  return QueueManager.reorderJob(jobId, newIndex);
});

/* 改變【還沒開始轉檔】的工作的交付格式。

   安全性：renderer 只送 format 字串，**輸出路徑一律由這裡從既有的 outPath 推導**
   （同資料夾、同主檔名、只換副檔名）。renderer 給不了路徑，所以沒有注入空間；
   未知格式由 expectedExportExtension 直接擋掉（fail-closed）。

   delivery runner 在執行時從更新後的快照建立交付計畫；純音訊格式不燒錄 TC。 */
ipcMain.handle('queue:updateDelivery', (e, jobId, patch) => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  return QueueManager.updateDelivery(jobId, patch);
});

function prepareQueueDeliveryUpdate(job, patch) {
  if (!job) throw new Error('找不到這份匯出工作');
  if (job.status !== JOB_STATUS.QUEUED) throw new Error('只有等待中的工作可以修改交付設定');

  const p = job.payload || {};
  const format = String(patch?.format != null ? patch.format : (p.format || '')).trim().toLowerCase();
  const ext = expectedExportExtension(format); // 未知格式在這裡就丟 INVALID_EXPORT_FORMAT
  const preset = getDeliveryFormatPreset(format);
  // 已入列工作的 TC 起點依原交付 FPS 凍結；切入固定 FPS 必須從交付清單重建。
  if (preset && p.format !== format) throw new Error(`請回交付清單新增 ${preset.label}，以重新套用影格率、時間碼與音軌設定`);
  if ((p.format === 'mp3' || p.format === 'wav') && format !== 'mp3' && format !== 'wav' && !p.clips?.length)
    throw new Error('這份純音訊工作沒有影像片段，請選擇 MP3 或 WAV。');
  const audioPlan = normalizeDeliveryPresetAudio(format, p.audioPlan);
  const audioProblem = deliveryPresetAudioProblem(format, audioPlan);
  if (audioProblem) throw new Error(audioProblem);

  /* 解析度：以【專案畫布】的比例重算，不是拿目前的交付尺寸回推——
     交付尺寸的寬度已經取過偶數，反覆換算會累積誤差。畫布原值在入列時就存進 payload。
     舊工作沒有 canvasW/H 時退回目前的交付尺寸，比例仍然正確。 */
  const canvasW = Number(p.canvasW) > 0 ? Number(p.canvasW) : Number(p.width) || 1920;
  const canvasH = Number(p.canvasH) > 0 ? Number(p.canvasH) : Number(p.height) || 1080;
  const wantsTc = patch?.burnTimecode != null ? !!patch.burnTimecode : !!p.timecodeWatermark;
  const spec = deriveDeliverySpec({
    format, preset, canvasW, canvasH,
    targetW: patch?.targetW ?? (patch?.targetH == null ? p.targetW : undefined),
    targetH: patch?.targetH ?? p.targetH ?? 0,
    fps: p.fps, projectFps: p.projectFps, bdMode: format === 'bd-iso' ? bdVideoMode(p.fps) : null,
    xdcamMode: format === 'xdcam-hd50' ? xdcamVideoMode(p.fps, p.scan) : null,
    videoKbps: p.videoKbps, previousWidth: p.width, previousHeight: p.height,
    resetVideoBitrate: p.format !== format && !!getDeliveryFormatPreset(p.format),
    kbpsOverride: patch?.kbps, burnTimecode: wantsTc,
    timecodeStart: p.timecodeWatermark?.start ?? p.timelineStartTimecode,
  });

  const oldPath = String(p.outPath || '');
  if (!oldPath) throw new Error('這份工作沒有輸出路徑');
  /* 檔名的 _TC 後綴要跟著 TC 開關走（defaultDeliveryName 就是這樣命名的）。
     不同步的話，關掉 TC 之後檔名還叫 …_TC.mp4，交付出去會被誤認。 */
  const stem = oldPath.replace(/\.[^.\\/]*$/, '').replace(/_TC$/, '');
  const derivedPath = stem + (spec.timecodeWatermark ? '_TC' : '') + '.' + ext;
  // 此介面不提供重新命名。只有大小寫不同的推導結果沿用原路徑，
  // 不猜測磁碟是否區分大小寫，也不把不同目錄項目當成原授權。
  const newPath = derivedPath.toLowerCase() === oldPath.toLowerCase() ? oldPath : derivedPath;

  /* 先用候選物件跑一次准入檢查，通過才真的改到 job 上——
     失敗時 job 必須維持原狀，不可以留下改到一半的狀態。 */
  const nextPayload = { ...p, format, outPath: newPath, ...spec, audioPlan, canvasW, canvasH };
  if (spec.targetW == null) delete nextPayload.targetW;
  if (spec.scan == null) delete nextPayload.scan;
  if (!supportsDeliveryChapters(format)) delete nextPayload.chapters;
  if (format === 'mp3') {
    nextPayload.mp3Kbps = normalizeMp3Kbps(patch?.mp3Kbps ?? p.mp3Kbps);
  } else delete nextPayload.mp3Kbps;
  if (p.format === 'wav' && format !== 'wav' && format !== 'mp3'
    && Array.isArray(audioPlan?.buses) && audioPlan.buses.length > 0
    && (!Array.isArray(audioPlan?.streams) || audioPlan.streams.length === 0)) {
    throw new Error('這份 WAV 工作未保存影片音軌編組，請回交付清單重新建立影片交付');
  }
  prepareDeliveryPayload(nextPayload);
  const outputAuthority = ExportLease.retargetOutputAuthority(job.outputAuthority, newPath);
  // 修改格式或 TC 自動衍生的檔名沒有經過交付清單的覆寫確認。
  // 即使檔案身分可驗證，也不能把它當成使用者同意覆蓋。
  if (ExportLease.normalizeOutputPath(oldPath) !== ExportLease.normalizeOutputPath(newPath)
    && outputAuthority.destinationEvidence?.identity !== null) {
    throw new Error('新輸出檔已存在，請從交付清單重新送出並確認是否覆寫');
  }
  const candidate = { ...job, payload: nextPayload };
  _admission.assertOutputFormat(candidate);
  _admission.assertOutputAvailable(candidate, job.id); // 排除自己；擋同路徑撞車
  return {
    payload: nextPayload,
    outputAuthority,
    result: { format, outPath: newPath, width: spec.width, height: spec.height, targetH: spec.targetH,
      ...(spec.targetW ? { targetW: spec.targetW } : {}),
      videoKbps: spec.videoKbps, fps: spec.fps, burnTimecode: !!spec.timecodeWatermark },
    /* 同資料夾、同主檔名，只換副檔名。能力只在 job 快照成功落盤後才擴張，
       失敗時不留下 renderer 看不到的半份授權。 */
    onCommitted: newPath !== oldPath ? () => fileAuthority.restoreDeliveryFile(newPath, outputAuthority) : undefined,
  };
}

ipcMain.handle('queue:openMonitor', e => {
  if (typeof isMainWindowSender === 'function' && typeof isQueueWindowSender === 'function'
    && !isMainWindowSender(e) && !isQueueWindowSender(e)) throw new Error('未授權的佇列視窗請求');
  openQueueWindow();
});

const deliveryConsent = createDeliveryConsent({ captureOutputAuthority: file => fileAuthority.captureDeliveryOutput(file) });
const deliveryPreparation = createDeliveryPreparation(deliveryConsent);
ipcMain.handle('delivery:beginTargetRequest', (e, id) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return deliveryPreparation.begin(e.sender, id);
});
ipcMain.handle('delivery:prepareTargets', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return deliveryPreparation.prepare(e.sender, request?.paths, request?.requestId, request?.ticket);
});
ipcMain.handle('delivery:cancelTargetRequest', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return deliveryPreparation.cancel(e.sender, request?.requestId, request?.ticket);
});
ipcMain.handle('delivery:finishTargetRequest', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return deliveryPreparation.finish(e.sender, request?.requestId, request?.ticket);
});
ipcMain.handle('delivery:releaseTargets', (e, id) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return deliveryConsent.release(e.sender, id);
});

ipcMain.handle('ffmpeg:exportVideo', async (e, payload) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!FFMPEG) throw new Error('找不到 ffmpeg');
  const senderScope = deliveryPreparation.senderScope(e.sender);
  try {
  const admissionError = error => ['DELIVERY_DESTINATION_CHANGED', 'DELIVERY_DESTINATION_UNVERIFIABLE'].includes(error?.code)
    ? Object.assign(new Error('輸出檔在確認後變更或無法核對，請重新檢查目的檔並再次送出'), { code: error.code }) : error;
  const deliveryReceipt = payload?.deliveryReceipt;
  const deliveryRequestId = payload?.deliveryRequestId;
  const deliveryRequestTicket = payload?.deliveryRequestTicket;
  const preparationSignal = deliveryPreparation.signal(e.sender, deliveryRequestId, deliveryRequestTicket,
    deliveryRequestId == null ? null : deliveryReceipt) || senderScope.signal;
  preparationSignal?.throwIfAborted();
  payload = prepareDeliveryPayload({ ...payload, format: String(payload?.format || '').trim().toLowerCase() });
  delete payload.outputAuthority;
  delete payload.deliveryReceipt;
  delete payload.deliveryRequestId;
  delete payload.deliveryRequestTicket;
  const preset = getDeliveryFormatPreset(payload?.format);
  if (preset) payload = { ...payload, targetH: preset.height };
  const { assText, format, defaultName, outPath: presetOut } = payload;
  const ext = expectedExportExtension(format);
  let outPath = presetOut || null;
  let admittedOutput;
  if (!outPath) {
    const names = { wav: 'WAV 多聲道 PCM', mp3: 'MP3 音訊', prores: 'ProRes 422 HQ (MOV)', h264: 'MP4 (H.264)' };
    const name = preset ? `${preset.label} (${preset.kind === 'mxf' ? 'MXF OP1a' : preset.kind === 'disc' ? 'ISO' : 'MPEG-TS'})` : names[format];
    const bareName = (defaultName || 'sequence') + '.' + ext;
    const defaultPath = typeof resolveSaveDefaultPath === 'function'
      ? await resolveSaveDefaultPath('export', bareName, { fallbackKinds: ['project', 'media'] })
      : bareName;
    const saveOpts = {
      title: format === 'wav' || format === 'mp3' ? '匯出音訊' : '匯出影片', defaultPath,
      filters: [{ name, extensions: [ext] }],
    };
    let r;
    const useBusy = typeof _nativeFileDialogBusy !== 'undefined';
    if (useBusy && _nativeFileDialogBusy) return null;
    if (useBusy) _nativeFileDialogBusy = true;
    try {
      r = await (typeof showIsolatedSaveDialog === 'function'
        ? showIsolatedSaveDialog(mainWin, saveOpts)
        : dialog.showSaveDialog(mainWin, saveOpts));
    } finally {
      if (useBusy) _nativeFileDialogBusy = false;
    }
    preparationSignal?.throwIfAborted();
    if (!r || r.canceled) return null;
    outPath = r.filePath;
    if (typeof rememberDir === 'function') rememberDir('export', outPath);
    fileAuthority.grantDeliveryFile(outPath);
    admittedOutput = await ExportLease.captureDestinationEvidenceAsync(fileAuthority.captureDeliveryOutput(outPath), { signal: preparationSignal });
    preparationSignal?.throwIfAborted();
    if (e.sender.isDestroyed?.()) throw new Error('交付視窗已關閉，請重新送出');
  }

  // 先驗證來源與輸出能力，再消耗收據；兩者都未授權時保留來源錯誤。
  const authorizationPayload = { ...payload, outPath };
  QueueManager.assertJobCapabilities({ payload: authorizationPayload });
  if (deliveryReceipt != null && deliveryRequestId == null) throw new Error('交付確認工作已失效，請重新送出');
  if (presetOut && deliveryReceipt != null) {
    admittedOutput = deliveryConsent.take(e.sender, deliveryReceipt, outPath);
  } else if (presetOut) {
    // 舊版直接指定路徑沒有確認紀錄，只允許尚不存在的目標。
    admittedOutput = ExportLease.captureDestinationEvidence(fileAuthority.captureDeliveryOutput(outPath));
    preparationSignal?.throwIfAborted();
    if (e.sender.isDestroyed?.()) throw new Error('交付視窗已關閉，請重新送出');
    if (admittedOutput.destinationEvidence.identity !== null)
      throw new Error('輸出檔已存在，請從交付清單重新送出並確認是否覆寫');
  }

  // 證據在第一個能力探測等待前凍結；失敗不留下半份 queue artifact。
  const spaceNote = await deliveryCapabilities.assertReady(authorizationPayload, { signal: preparationSignal });
  preparationSignal?.throwIfAborted();
  if (e.sender.isDestroyed?.()) throw new Error('交付視窗已關閉，請重新送出');
  try {
    ExportLease.assertOutputAuthority(admittedOutput, outPath);
    await ExportLease.assertDestinationEvidenceAsync(admittedOutput, { signal: preparationSignal });
    preparationSignal?.throwIfAborted();
    if (e.sender.isDestroyed?.()) throw new Error('交付視窗已關閉，請重新送出');
  } catch (error) { throw admissionError(error); }
  // 交付目錄能力只代表「可建立候選檔」；工作通過格式、來源與路徑驗證後，
  // 才給這一個成品 shell reveal 的精確能力。
  fileAuthority.grantDeliveryReveal(outPath);

  const jobId = newJobId('export-');
  // 分離 assText 存為獨立檔案
  let assRef = null;
  if (assText && assText.trim()) {
    assRef = jobId + '.ass';
    QueueManager.ensureDir();
    QueueStore.writeAssFile(EXPORT_QUEUE_DIR, assRef, assText);
  }
  
  // 佇列顯示與 runFF 必須共用同一個實際交付時長：音訊 plan 的尾端若較長，
  // ffmpeg 會以它延長成品，不能讓等待中的列仍顯示較短的前端宣告值。
  const savedPayload = { ...payload, assText: null, outPath, spaceNote: typeof spaceNote === 'string' ? spaceNote : '' };
  const job = { id: jobId, status: JOB_STATUS.QUEUED, createdAt: Date.now(), payload: savedPayload, assRef, senderId: e.sender.id };
  try {
    preparationSignal?.throwIfAborted();
    QueueManager.addJob(job, admittedOutput);
  } catch (error) {
    if (assRef) {
      try { QueueStore.removeAssFile(EXPORT_QUEUE_DIR, assRef); } catch (cleanupError) {}
    }
    throw admissionError(error);
  }
  openQueueWindow();
  return jobId;
  } finally { senderScope.dispose(); }
});

ipcMain.handle('dialog:importDirectory', async (e) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof _nativeFileDialogBusy !== 'undefined' && _nativeFileDialogBusy) return null;
  if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = true;
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveLastDir === 'function'
      ? await resolveLastDir('style', { fallbackKinds: ['project', 'media'] })
      : undefined;
    const opts = {
      title: '選擇匯入資料夾',
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory']
    };
    r = await (typeof showIsolatedOpenDialog === 'function'
      ? showIsolatedOpenDialog(owner, opts)
      : (owner ? dialog.showOpenDialog(owner, opts) : dialog.showOpenDialog(opts)));
  } finally {
    if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled || r.filePaths.length === 0) return null;
  const dir = r.filePaths[0];
  if (typeof rememberDir === 'function') rememberDir('style', path.join(dir, '_'));
  /* name 必須是【相對於所選資料夾】的路徑：呼叫端（app.js 匯入樣式）就是靠 name 的第一段
     還原「樣式資料夾」。之前這裡只回檔名，遞迴進子目錄後資料夾資訊就沒了 → 匯出時建好的
     資料夾結構再匯入回來全部被攤平、group 全部遺失。此處已直接讀取 JSON，
     不必把整個資料夾授予 renderer 的 fileURL／readB64 能力。 */
  return collectStyleDirectoryFiles(dir);
});

ipcMain.handle('dialog:exportDirectory', async (e, files) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof _nativeFileDialogBusy !== 'undefined' && _nativeFileDialogBusy) return null;
  if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = true;
  const owner = (typeof BrowserWindow !== 'undefined' && e?.sender && BrowserWindow.fromWebContents(e.sender))
    || (typeof mainWin !== 'undefined' && mainWin && (typeof mainWin.isDestroyed !== 'function' || !mainWin.isDestroyed()) ? mainWin : null);
  let r;
  try {
    const defaultPath = typeof resolveLastDir === 'function'
      ? await resolveLastDir('export', { fallbackKinds: ['project', 'media'] })
      : undefined;
    const opts = {
      title: '選擇匯出資料夾',
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory']
    };
    r = await (typeof showIsolatedOpenDialog === 'function'
      ? showIsolatedOpenDialog(owner, opts)
      : (owner ? dialog.showOpenDialog(owner, opts) : dialog.showOpenDialog(opts)));
  } finally {
    if (typeof _nativeFileDialogBusy !== 'undefined') _nativeFileDialogBusy = false;
    if (owner && (typeof owner.isDestroyed !== 'function' || !owner.isDestroyed())) { try { owner.focus?.(); } catch (_) {} }
  }
  if (!r || r.canceled || r.filePaths.length === 0) return null;
  const dir = r.filePaths[0];
  if (typeof rememberDir === 'function') rememberDir('export', path.join(dir, '_'));
  // 空清單是交付視窗的「選擇輸出目錄」；只有使用者在這個 native picker
  // 明示選取時才授予 ffmpeg 的 delivery capability。樣式包匯出帶實際 files，
  // 由本 handler 直接寫入即可，不能順便升格成後續影片覆寫權。
  const isDeliveryDirectory = !Array.isArray(files) || files.length === 0;
  if (isDeliveryDirectory) fileAuthority.grantDeliveryDirectory(dir);
  const { written, blocked, conflicted = 0 } = await directoryOutput.write(dir, files);
  if (blocked > conflicted) console.warn(`[sec] exportDirectory: ${blocked - conflicted} 個檔案因路徑越界或連結被略過（已寫入 ${written} 個）`);
  // renderer 以回傳目錄表示整批完成；無效內容也可能被 writer 略過，不能只查 blocked。
  if (!isDeliveryDirectory && written !== files.length) {
    if (conflicted) throw new Error(`匯出未完成：已寫入 ${written} 個檔案，略過 ${files.length - written} 個；其中 ${conflicted} 個目的檔在匯出期間變更，請重新確認後重試。`);
    throw new Error(`匯出未完成：已寫入 ${written} 個檔案，略過 ${files.length - written} 個；請檢查檔名、路徑與內容。`);
  }
  return dir;
});

/* ---- 快取管理 ---- */
ipcMain.handle('cache:info', (e, sourcePath) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (sourcePath == null) return { source: null };
  requireReadablePath('cache:info', sourcePath);
  return mediaIntakeRuntime.cacheInfo(sourcePath, { sourceOnly: true });
});
ipcMain.handle('cache:clearAll', (e, currentSrc) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof currentSrc !== 'string' || !currentSrc.trim()) throw new Error('請先開啟要清除快取的素材');
  requireReadablePath('cache:clearAll', currentSrc);
  return mediaIntakeRuntime.clearSource(currentSrc);
});

ipcMain.handle('ffprobe', (e, p) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!mediaProbe) throw new Error('找不到 ffprobe');
  requireReadablePath('ffprobe', p);
  return mediaProbe.describe(p,{reusePreview:true});
});

ipcMain.handle('ffmpeg:clipFrame', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const frame = validateClipFrameRequest(request);
  requireReadablePath('ffmpeg:clipFrame', frame.path);
  return clipFrameCache.frame(frame);
});

ipcMain.handle('audio:reverse-clip', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const input = validateReverseAudioRequest(request);
  requireReadablePath('audio:reverse-clip', input.path);
  return clipAudioCache.reverse(input);
});

ipcMain.handle('ffmpeg:proxy', async (e, { path: src, duration }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  requireReadablePath('ffmpeg:proxy', src);
  return mediaIntakeRuntime.produceTemporaryFile(tmpPath('mp4'), async (out, owner) => {
    const [description] = await Promise.all([mediaProbe.describe(src), VENC || ensureVideoEncoder()]);
    const video = description.video;
    const args = buildIngestArgs({ src, needsProxy: true, proxyPath: out, encoder: VENC, isStream: false, video, performanceProfile: typeof currentPerformanceProfile === 'function' ? currentPerformanceProfile() : null });
    // faststart reopens the output by name and corrupts a seekable fd: output;
    // this legacy IPC returns only after completion, unlike streamIngest.
    const faststart = args.lastIndexOf('-movflags');
    if (faststart >= 0 && args[faststart + 1] === '+faststart') args.splice(faststart, 2);
    await mediaIntakeRuntime.withTemporaryDescriptor(out, owner, fd =>
      runFF([...args.slice(0, -1), '-f', 'mp4', 'fd:'],
        { sender: e.sender, duration, jobId: 'proxy', label: '轉檔預覽影片', outputDescriptor: fd }));
  });
});

ipcMain.handle('ffmpeg:extractAudio', async (e, { path: src, idx, duration, codec }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  requireReadablePath('ffmpeg:extractAudio', src);
  return mediaIntakeRuntime.produceTemporaryFile(tmpPath('m4a'), async (out, owner) => {
    const write = (codecArgs, label) => mediaIntakeRuntime.withTemporaryDescriptor(out, owner, fd =>
      runFF(['-y', '-i', src, '-map', `0:a:${idx}`, '-vn', ...codecArgs, '-f', 'ipod', 'fd:'],
        { sender: e.sender, duration, jobId: 'a' + idx, label, outputDescriptor: fd }), { truncate: true });
    // PCM 無法 copy 進 m4a（一定失敗），直接編 AAC；其餘編碼先試無損 copy，失敗才編 AAC
    if (!/^pcm/i.test(codec || '')) {
      try {
        await write(['-c:a', 'copy'], '抽取音軌 ' + (idx + 1));
        return;
      } catch (err) {
        // A failed copy may be followed by AAC only while this job still owns
        // the reserved entry; do not retry into a replacement file.
        mediaIntakeRuntime.assertTemporaryOutput(out, owner);
      }
    }
    await write(['-c:a', 'aac', '-b:a', '128k'], '抽取音軌 ' + (idx + 1));
  });
});

ipcMain.handle('ffmpeg:waveAudio', async (e, { path: src, duration }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  requireReadablePath('ffmpeg:waveAudio', src);
  const audio = mediaProbe ? (await mediaProbe.describe(src)).audio[0] : null;
  return mediaIntakeRuntime.produceTemporaryFile(tmpPath('wav'), (out, owner) =>
    mediaIntakeRuntime.withTemporaryDescriptor(out, owner, fd =>
      runFF(['-y', '-i', src, '-map', '0:a:0', '-af', sourceAudioClockFilter(audio), '-ar', '4000', '-c:a', 'pcm_s16le', '-f', 'wav', 'fd:'],
        { sender: e.sender, duration, jobId: 'wave', label: '產生波形', outputDescriptor: fd })));
});

// 電平取樣只讀已授權的母素材，與播放／波形快取的工作資格分開。
ipcMain.handle('audio:meterRead', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (_isAppQuitting) return null;
  const { path: source, time, rate = 1 } = request || {};
  requireReadablePath('audio:meterRead', source);
  if (!Number.isFinite(time) || time < 0 || !Number.isFinite(rate) || rate <= 0 || rate > 16)
    throw new TypeError('無效的音量表來源時間或速度');
  return nativeAudioMeter.read({ path: source, time, rate, mixes: request?.mixes });
});
ipcMain.handle('audio:meterStop', e => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return nativeAudioMeter.stop();
});

ipcMain.handle('audio:source-fingerprint', (e, source) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof source !== 'string' || !source.trim() || source.length > 32767 || source.includes('\0')) throw new TypeError('缺少有效的母素材路徑');
  requireReadablePath('audio:source-fingerprint', source);
  return motherSourceFingerprint(source);
});

/* 人聲模型只讀母素材的一小段 PCM；主程序核對原有 read capability，不授權新路徑。 */
ipcMain.handle('audio:vocal-wave-fingerprint', (e, source) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof source !== 'string' || !source.trim() || source.length > 32767 || source.includes('\0')) throw new TypeError('缺少有效的母素材路徑');
  requireReadablePath('audio:vocal-wave-fingerprint', source);
  return vocalSourceFingerprint(source);
});
ipcMain.handle('audio:vocal-wave-chunk', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const chunk = validateChunkRequest(request);
  requireReadablePath('audio:vocal-wave-chunk', chunk.path);
  const exec = () => vocalWaveformRuntime.readChunk(e.sender, chunk);
  return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('audio:vocal-wave-chunk', exec) : exec();
});
ipcMain.handle('audio:vocal-wave-peaks', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  requireReadablePath('audio:vocal-wave-peaks', request?.path);
  return accessVocalPeaks(request, mediaIntakeRuntime.withAudioEffectCache);
});
ipcMain.handle('audio:vocal-wave-cancel', (e, { requestId } = {}) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return vocalWaveformRuntime.cancel(e.sender, requestId);
});

ipcMain.handle('video:scene-cuts', (e, request) => {
  if (!isMainWindowSender(e) || _isAppQuitting) throw new Error('無法在此視窗開始鏡頭切換偵測');
  const validated = validateSceneCutRequest(request);
  requireReadablePath('video:scene-cuts', validated.path);
  const exec = () => sceneCutRuntime.detect(e.sender, validated, {
    onProgress: update => {
      try {
        if (!e.sender.isDestroyed()) {
          e.sender.send('video:scene-cuts-progress', {
            ...update,
            path: validated.path,
            requestId: validated.requestId,
          });
        }
      } catch (_) {}
    },
  });
  return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('video:scene-cuts', exec) : exec();
});
ipcMain.handle('video:scene-cuts-cancel', (e, { requestId } = {}) =>
  isMainWindowSender(e) ? sceneCutRuntime.cancel(e.sender, requestId) : false);

const audioNormalizationJobs = new Map();
const audioEffectLeases = new Map();
function retainAudioEffect(sender,release){
  if(sender.isDestroyed()){release();throw new Error('音訊平衡工作已取消');}
  let leases=audioEffectLeases.get(sender);
  if(!leases){
    leases=new Map();audioEffectLeases.set(sender,leases);
    sender.once('destroyed',()=>{
      for(const stop of leases.values())stop();
      audioEffectLeases.delete(sender);
    });
  }
  const id=crypto.randomUUID();
  leases.set(id,release);return id;
}
ipcMain.handle('audio:release-effect', (e,id)=>{
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const leases=audioEffectLeases.get(e.sender);
  const release=leases?.get(id);
  if(!release)return false;
  leases.delete(id);release();return true;
});
ipcMain.handle('audio:effect-peaks', (e,request)=>{
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  requireReadablePath('audio:effect-peaks',request?.path);
  return audioNormalizationRuntime.displayPeaks?.(request.path,request)??{peaks:null};
});
function audioNormalizationKey(sender, requestId) {
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(requestId)) throw new TypeError('無效的音訊工作識別');
  return `${sender.id}:${requestId}`;
}
ipcMain.handle('audio:normalize-cancel', (e, { requestId }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const controller = audioNormalizationJobs.get(audioNormalizationKey(e.sender, requestId));
  controller?.abort();
  return !!controller;
});
async function runAudioNormalizationJob(e, src, duration, requestId, work) {
  const key = requestId == null ? Symbol('legacy-audio-normalization') : audioNormalizationKey(e.sender, requestId);
  if (audioNormalizationJobs.has(key)) throw new Error('音訊工作識別重複');
  const controller = new AbortController();
  audioNormalizationJobs.set(key, controller);
  const cancel = () => controller.abort();
  e.sender.once('destroyed', cancel);
  const releasePowerSave = typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.acquire('audio:normalization') : () => {};
  try { return await work({
    signal: controller.signal,
    duration,
    onProgress: p => {
      try {
        if (!controller.signal.aborted && !e.sender.isDestroyed()) {
          e.sender.send('audio:normalize-progress', { ...p, src, requestId });
        }
      } catch (_) {}
    },
  }); } finally {
    releasePowerSave();
    audioNormalizationJobs.delete(key);
    e.sender.removeListener('destroyed', cancel);
  }
}

ipcMain.handle('audio:normalize', async (e, { path: src, options, duration, requestId }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!FFMPEG) throw new Error('找不到 ffmpeg，無法執行音訊平衡化');
  requireReadablePath('audio:normalize', src);
  return runAudioNormalizationJob(e, src, duration, requestId,
    lifecycle => audioNormalizationRuntime.normalize(src, options, {...lifecycle,retainPreview:release=>retainAudioEffect(e.sender,release)}));
});

ipcMain.handle('audio:analyzeLoudness', async (e, { path: src, duration, requestId }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!FFMPEG) throw new Error('找不到 ffmpeg，無法執行音訊聲量分析');
  requireReadablePath('audio:analyzeLoudness', src);
  return runAudioNormalizationJob(e, src, duration, requestId,
    lifecycle => audioNormalizationRuntime.analyze(src, lifecycle));
});

/* 辨識只讀已授權來源的有界 PCM，不建立新檔或接受 renderer 自訂 filter。 */
ipcMain.handle('speech:audioRead', (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (_isAppQuitting) throw new Error('程式正在結束，無法讀取辨識音訊');
  const chunk = validateSpeechAudioRequest(request);
  requireReadablePath('speech:audioRead', chunk.path);
  const exec = () => speechAudioReader.read(e.sender, chunk);
  return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('speech:audioRead', exec) : exec();
});
ipcMain.handle('speech:audioCancel', (e, { requestId } = {}) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return speechAudioReader.cancel(e.sender, requestId);
});

function speechCloudSender(event) {
  if (!isMainWindowSender(event) || event.senderFrame !== event.sender.mainFrame || _isAppQuitting)
    throw new Error('無法在此視窗使用語音雲端服務');
  return event.sender;
}
ipcMain.handle('speech:keys-status', event => {
  speechCloudSender(event);
  return speechCloud.status();
});
ipcMain.handle('speech:keys-save', (event, keys) => {
  speechCloudSender(event);
  return speechCloud.save(keys);
});
ipcMain.handle('speech:cloud-request', (event, input) => {
  const sender = speechCloudSender(event);
  const exec = () => speechCloud.send(sender, input);
  return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('speech:cloud-request', exec) : exec();
});
ipcMain.handle('speech:cloud-cancel', (event, id) => speechCloud.cancel(speechCloudSender(event), id));
ipcMain.handle('ocr:settings-get', event => {
  if (!isMainWindowSender(event)) throw new Error('無法在此視窗讀取畫面文字辨識設定');
  return screenTextSettings.get();
});
ipcMain.handle('ocr:frame', (event, request) => {
  if (!isMainWindowSender(event) || _isAppQuitting) throw new Error('無法在此視窗開始單格辨識');
  const exec = () => frameTextRuntime.recognize(event.sender, request);
  return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('ocr:frame', exec) : exec();
});
ipcMain.handle('ocr:frame-cancel', (event, requestId) =>
  isMainWindowSender(event) && frameTextRuntime.cancel(event.sender, requestId));
ipcMain.handle('ocr:settings-save', (event, settings) => {
  if (!isMainWindowSender(event) || _isAppQuitting) throw new Error('無法在此視窗儲存畫面文字辨識設定');
  return screenTextSettings.save(settings);
});
ipcMain.handle('ocr:recognize', (event, request) => {
  if (!isMainWindowSender(event) || _isAppQuitting) throw new Error('無法在此視窗開始畫面文字辨識');
  requireReadablePath('ocr:recognize', request?.path);
  const exec = () => screenTextRuntime.recognize(event.sender, request);
  return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('ocr:recognize', exec) : exec();
});
ipcMain.handle('ocr:plan', (event, request) => {
  if (!isMainWindowSender(event) || _isAppQuitting) throw new Error('無法在此視窗預覽辨識範圍');
  requireReadablePath('ocr:plan', request?.path);
  return screenTextRuntime.recognize(event.sender, request, true);
});
ipcMain.handle('ocr:preview-frame', (event, request) => {
  if (!isMainWindowSender(event) || _isAppQuitting) throw new Error('無法在此視窗擷取預覽畫格');
  requireReadablePath('ocr:preview-frame', request?.path);
  return screenTextRuntime.capturePreviewFrame(event.sender, request);
});
ipcMain.handle('ocr:test-frame', (event, request) => {
  if (!isMainWindowSender(event) || _isAppQuitting) throw new Error('無法在此視窗測試單格文字');
  requireReadablePath('ocr:test-frame', request?.path);
  return screenTextRuntime.testPreviewFrame(event.sender, request);
});
ipcMain.handle('ocr:cancel', (event, requestId, keepPartial) =>
  isMainWindowSender(event) && screenTextRuntime.cancel(event.sender, requestId, keepPartial === true));
ipcMain.handle('ocr:server-model-status', event => {
  if (!isMainWindowSender(event)) throw new Error('無法在此視窗查詢本機高精度模型狀態');
  return paddleServerManager.getStatus();
});
ipcMain.handle('ocr:server-model-download', event => {
  if (!isMainWindowSender(event) || _isAppQuitting) throw new Error('無法在此視窗下載本機高精度模型');
  const exec = () => paddleServerManager.ensureDownloaded();
  return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('ocr:server-model-download', exec) : exec();
});
ipcMain.handle('ocr:server-model-cancel', event =>
  isMainWindowSender(event) && paddleServerManager.cancelDownload());

/* Renderer 只能交付程式自己編出的 16 kHz mono PCM WAV bytes，不能指定輸入／輸出路徑。
   64 kbps MP3 只活在這次辨識呼叫期間；成功、失敗都由 compressor 清掉暫存檔。 */
ipcMain.handle('speech:compressAudio', async (e, { bytes, requestId } = {}) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!FFMPEG) throw new Error('找不到 ffmpeg，無法建立辨識用 MP3');
  const exec = () => speechCompressionRuntime.compress(bytes, requestId);
  return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('speech:compressAudio', exec) : exec();
});
ipcMain.handle('speech:cancelCompression', async (e, { requestId } = {}) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return speechCompressionRuntime.cancel(requestId);
});

/* ---- 字幕字型（v4.25.4）：掃描 <專案根>/font/ ----
   每個子資料夾名＝字型名（如「台北黑體」），內含 .ttf/.otf/.ttc/.woff2 任一即採用；
   根目錄下的字型檔也收（檔名去副檔名當字型名）。renderer 用它注入 @font-face（預覽），
   匯出（libass）則以 fontsdir 指向同一資料夾 → 預覽與燒錄同一份字型。 */
function userFontsDir() {
  const d = path.join(app.getPath('userData'), 'font');
  try { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); } catch (e) {}
  return d;
}

function fontsRoots() {
  const cands = [
    userFontsDir(),
    path.join(__dirname, '..', 'font'),
    path.join(process.resourcesPath || '', 'font'),
    path.join(path.dirname(app.getPath('exe')), 'font'),
  ];
  const list = [];
  for (const d of cands) {
    try {
      if (d && fs.existsSync(d) && fs.statSync(d).isDirectory()) {
        if (!list.includes(d)) list.push(d);
      }
    } catch (e) {}
  }
  return list;
}

let _bundledFontsSynced = false;
function syncMissingFontFiles(srcDir, destDir) {
  try {
    fs.mkdirSync(destDir, { recursive: true });
    for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = path.join(srcDir, ent.name);
      const destPath = path.join(destDir, ent.name);
      if (ent.isDirectory()) {
        syncMissingFontFiles(srcPath, destPath);
      } else if (!fs.existsSync(destPath)) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  } catch (e) {}
}

function syncBundledFontsToUserDir() {
  const roots = fontsRoots();
  const targetRoot = userFontsDir();
  for (const root of roots) {
    if (root === targetRoot) continue;
    syncMissingFontFiles(root, targetRoot);
  }
  _bundledFontsSynced = true;
  return targetRoot;
}

function fontsRoot() {
  if (!_bundledFontsSynced) syncBundledFontsToUserDir();
  return userFontsDir();
}
const FONT_EXT = /\.(ttf|otf|ttc|woff2?)$/i;

/* 讀出字型檔【內部的家族名】（sfnt name table）供 ASS Fontname 使用。
   ── 為什麼非讀不可（v4.29.3 修）：ASS 的 Fontname 是給 libass／fontconfig 比對用的，它們只認
      字型檔內部的家族名；我們 UI 顯示的是【資料夾名】（使用者自己取，例如「台北黑體」，
      而檔案內部其實叫 "Taipei Sans TC Beta"）。直接把資料夾名填進 ASS → libass 找不到 →
      靜默退回系統字型（實測全部退到微軟正黑體）→ 匯出/mpv 與預覽字型不同，且毫無錯誤訊息。
   ── 為什麼是 nameID 1 而非 16：libass 的目錄字型供應者走 FreeType 的 face->family_name，
      那就是 nameID 1。取 16（typographic family）會漏掉權重字尾——例如思源黑體的
      nameID1="Noto Sans CJK TC Regular"、nameID16="Noto Sans CJK TC"，填 16 一樣配不到（實測）。
   ── 取英文（Windows platform 3 / lang 0x0409）：FreeType 亦以英文名為 family_name。 */
function fontNamesOf(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const read = (pos, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos); return b; };
    let base = 0;
    if (read(0, 4).toString('latin1') === 'ttcf') base = read(12, 4).readUInt32BE(0); // TTC＝字型集合，取第一個 face
    const numTables = read(base + 4, 2).readUInt16BE(0);
    let nameOff = 0, nameLen = 0, os2Off = 0;
    for (let i = 0; i < numTables; i++) {
      const e = read(base + 12 + i * 16, 16);
      const tag = e.toString('latin1', 0, 4);
      if (tag === 'name') { nameOff = e.readUInt32BE(8); nameLen = e.readUInt32BE(12); }
      else if (tag === 'OS/2') { os2Off = e.readUInt32BE(8); }
    }
    // OS/2：usWeightClass（400=Regular／700=Bold）＋ fsSelection bit0＝斜體。
    // ── 為什麼不能只看 name table 的 subfamily：CJK 字型每個字重各自是一個「家族」，
    //    subfamily 一律寫 Regular（例如 Noto Sans CJK TC Black 的 nameID2 也是 "Regular"），
    //    光看它分不出 Black 與 Regular。
    let weight = 0, italic = false;
    if (os2Off) {
      const o = read(os2Off, 64);
      weight = o.readUInt16BE(4);
      italic = !!(o.readUInt16BE(62) & 1);
    }
    if (!nameOff || !nameLen) return { family: null, subfamily: '', weight, italic };
    const t = read(nameOff, nameLen);
    const count = t.readUInt16BE(2), strOff = t.readUInt16BE(4);
    const cand = {}; // `${nameID}|${英文?1:0}` → 字串
    for (let i = 0; i < count; i++) {
      const r = 6 + i * 12;
      if (r + 12 > t.length) break;
      const pid = t.readUInt16BE(r), lid = t.readUInt16BE(r + 4);
      const nid = t.readUInt16BE(r + 6), len = t.readUInt16BE(r + 8), off = t.readUInt16BE(r + 10);
      if (nid !== 1 && nid !== 2 && nid !== 16) continue; // 1=家族 2=樣式(Regular/Bold/Italic…) 16=排版家族
      const raw = t.subarray(strOff + off, strOff + off + len);
      if (!raw.length) continue;
      // platform 3(Windows)/0(Unicode) 為 UTF-16BE；1(Mac) 為單 byte
      const s = (pid === 3 || pid === 0)
        ? Buffer.from(raw).swap16().toString('utf16le').replace(/\0/g, '')
        : raw.toString('latin1');
      if (!s.trim()) continue;
      const en = (pid === 3 && lid === 0x0409) || (pid === 1 && lid === 0) ? 1 : 0;
      const k = `${nid}|${en}`;
      if (!cand[k]) cand[k] = s.trim();
    }
    return {
      family: cand['1|1'] || cand['16|1'] || cand['1|0'] || cand['16|0'] || null,
      subfamily: cand['2|1'] || cand['2|0'] || '',
      weight, italic,
    };
  } catch (e) { console.error('[fonts] names', file, e.message); return null; }
  finally { if (fd != null) try { fs.closeSync(fd); } catch (e2) {} }
}
const fontFamilyOf = f => (fontNamesOf(f) || {}).family || null;

/* 一個資料夾放了多個字重時，挑【最接近 Regular(400) 且非斜體】那一個當代表。
   ── 舊版是 readdir 的第一個＝按檔名排序的第一個。使用者把整組字重丟進資料夾後：
      思源黑體／宋體挑到 Black（連 ASS 家族名都變成 "Noto Sans CJK TC Black"）、
      更紗黑體挑到 bold.ttf——而更紗各字重的家族名相同，於是【預覽是粗體、匯出卻是 Regular】，
      三路當場不一致，且毫無徵兆（實測）。
   ── 判準用 OS/2 的 usWeightClass 而非 subfamily：見 fontNamesOf 的說明。 */
function pickRegularFace(dir, files) {
  const cands = files.filter(f => FONT_EXT.test(f));
  if (cands.length <= 1) return cands[0] || null;
  let best = null, bestScore = Infinity;
  for (const f of cands) {
    const m = fontNamesOf(path.join(dir, f)) || {};
    const italic = m.italic || /italic|oblique/i.test(f);
    // 距離 400 越近越好；斜體重罰（大於任何字重差距）；讀不到 OS/2 時以檔名含 regular 為輔
    const w = m.weight || (/(^|[-_ ])regular([-_. ]|$)/i.test(f) ? 400 : 1000);
    const score = Math.abs(w - 400) + (italic ? 10000 : 0);
    if (score < bestScore) { bestScore = score; best = f; }
  }
  return best || cands[0];
}

ipcMain.handle('fonts:list', e => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const targetRoot = syncBundledFontsToUserDir();

  const out = [];
  const pushFile = (name, file) => {
    if (out.some(f => f.name === name)) return;
    out.push({ name, file, family: fontFamilyOf(file) || name });
  };

  const finalRoots = fontsRoots();
  for (const root of finalRoots) {
    fileAuthority.grantTrustedDirectory(root, { read: true, write: false });
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        const full = path.join(root, ent.name);
        if (ent.isDirectory()) {
          let hit = null;
          try { hit = pickRegularFace(full, fs.readdirSync(full)); } catch (e) {}
          if (hit) pushFile(ent.name, path.join(full, hit));
        } else if (FONT_EXT.test(ent.name)) {
          pushFile(ent.name.replace(FONT_EXT, ''), full);
        }
      }
    } catch (e) { console.error('[fonts] list', e); }
  }
  return { root: targetRoot, fonts: out };
});

/* 只清自己產生的暫存／快取檔。呼叫端傳的一律是 ffmpeg 寫進 CACHE/TMP 的中繼檔
   （見 media.js 的 cleanupAudio(wavPath)），所以限制在這兩個根目錄底下不影響任何既有流程；
   少了這道檢查，這支 handler 就是一個「刪除磁碟上任意檔案」的原語，而 unlinkSync 不進資源回收筒。 */
ipcMain.handle('ffmpeg:cleanup', async (e, { path: p }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  mediaIntakeRuntime.cleanupGeneratedFile(p);
});

/* ---- 單次讀取多輸出：整個來源檔只讀一遍，同時產生 proxy + 每聲道音訊 + 混音波形 ----
   每聲道以 asplit 分流（不直接 -map 同一條 stream，避免 filtergraph 與 -map 雙重消費而 deadlock）。
   結果由 media-intake-runtime 存入持久快取，重開同檔直接命中、秒開。 */
function getConfigDir() {
  return app.isPackaged || IS_TRANSPORT_ACCEPTANCE
    ? path.join(app.getPath('userData'), 'config')
    : path.join(app.getAppPath(), '.config');
}

function getConfigPath() {
  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
  return path.join(configDir, 'settings.json');
}

const settingsFile = createSettingsFile({ filePath: getConfigPath });

function currentPerformanceProfile() {
  let mode = 'auto';
  try { mode = settingsFile.read()?.performanceMode || 'auto'; } catch {}
  return resolvePerformanceProfile({
    mode,
    cpuCount: os.cpus().length,
    totalMemBytes: os.totalmem(),
  });
}

ipcMain.handle('config:load', e => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  try {
    return settingsFile.read();
  } catch(err) { console.error('[config] load err', err); }
  return {};
});

ipcMain.handle('config:save', (e, data) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  try {
    settingsFile.update(current => mergeRendererConfig(current, data));
    return true;
  } catch(err) { console.error('[config] save err', err); return false; }
});

function getKeysPath() {
  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
  return path.join(configDir, 'key.json');
}

const keysFile = createSettingsFile({ filePath: getKeysPath });

ipcMain.handle('keys:load', e => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  try {
    return keysFile.read();
  } catch(err) { console.error('[keys] load err', err); }
  return {};
});

ipcMain.handle('keys:save', (e, data) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  try {
    const clean = typeof sanitizeKeyBindings === 'function' ? sanitizeKeyBindings(data) : data;
    keysFile.update(() => clean);
    return true;
  } catch(err) { console.error('[keys] save err', err); return false; }
});

function mediaIntakeOwner(event, request, { cancel = false } = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('媒體工作缺少 sessionId');
  const { sessionId, requestId } = request;
  const validId = value => typeof value === 'string' && !!value.trim() && value.length <= 128;
  if (cancel || sessionId !== undefined || requestId !== undefined) {
    if (!validId(sessionId)) throw new TypeError('媒體工作 sessionId 必須是非空且不超過 128 字元的字串');
    if ((!cancel || requestId !== undefined) && !validId(requestId)) {
      throw new TypeError('媒體工作 requestId 必須是非空且不超過 128 字元的字串');
    }
  }
  return { sender: event.sender, sessionId, requestId };
}

function mediaIntakeSession(event, lease, owner) {
  return {
    owner,
    progressTarget: event.sender,
    isCancelled: () => !!lease?.isCancelled?.(),
    ownProcess: process => lease?.setProcess?.(process),
  };
}

ipcMain.handle('ffmpeg:ingest', async (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const owner = mediaIntakeOwner(e, request);
  const { path: src, duration, needsProxy, audio, queue } = request;
  requireReadablePath('ffmpeg:ingest', src);
  const run = lease => {
    const exec = () => mediaIntakeRuntime.ingest({ src, duration, needsProxy, audio, failedProxy: request.failedProxy }, mediaIntakeSession(e, lease, owner));
    return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('ffmpeg:ingest', exec) : exec();
  };
  /* queue=false 是同視窗新的主素材，會淘汰其舊主素材及尚未開始的背景工作；queue=true
     則排在連 streamIngest 的完整 completion 後面，絕不與它同時寫 cache。 */
  return queue ? mediaIngestCoordinator.enqueue(run, owner, request.interactive === true) : mediaIngestCoordinator.replace(run, owner);
});

ipcMain.handle('ffmpeg:cancelIntake', async (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const owner = mediaIntakeOwner(e, request, { cancel: true });
  const completion = Promise.all([mediaIngestCoordinator.cancel(owner), mediaWaveformCoordinator.cancel(owner)]);
  mediaIntakeRuntime.cancel(owner);
  return (await completion).reduce((count, value) => count + value, 0);
});

ipcMain.handle('ffmpeg:sourceKey', async (e, source) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (typeof source !== 'string' || !source.trim() || source.length > 32767 || source.includes('\0')) throw new TypeError('缺少有效的母素材路徑');
  requireReadablePath('ffmpeg:sourceKey', source);
  const key = await mediaIntakeRuntime.sourceKey(source);
  requireReadablePath('ffmpeg:sourceKey', source);
  return key;
});

ipcMain.handle('ffmpeg:prepareSourceWaveform', async (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const owner = mediaIntakeOwner(e, request);
  if (owner.sessionId === undefined) throw new TypeError('波形工作缺少 sessionId/requestId');
  const { path: src, duration, audio, start, length, ignoreCached, continuous, channel, displayPeaks } = request;
  requireReadablePath('ffmpeg:prepareSourceWaveform', src);
  let prepared;
  const cancel = () => { void mediaWaveformCoordinator.cancel(owner); };
  e.sender.once?.('destroyed', cancel);
  if (e.sender.isDestroyed?.()) cancel();
  try {
    return await mediaWaveformCoordinator.enqueue(async lease => {
      const exec = async () => {
        prepared = await mediaIntakeRuntime.waveform({ src, duration, audio, start, length, ignoreCached, continuous, channel, displayPeaks }, mediaIntakeSession(e, lease, owner));
        return prepared;
      };
      return typeof powerSaveGuard !== 'undefined' ? powerSaveGuard.trackPromise('ffmpeg:prepareSourceWaveform', exec) : exec();
    }, owner, channel);
  } catch (error) {
    // native 已交回但 coordinator 尚未發布時若失權，renderer 不會取得路徑，仍由 main 回收。
    if (prepared?.temporary) mediaIntakeRuntime.cleanupGeneratedFile(prepared.wave);
    throw error;
  } finally { e.sender.removeListener?.('destroyed', cancel); }
});

/* 讀取快取檔案內容（base64）給 renderer（例如波形 wav） */
ipcMain.handle('fs:readB64', async (e, p) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  if (!fileAuthority.canRead(p)) { console.warn('[sec] readB64 blocked:', p); return null; }
  try { return (await fs.promises.readFile(p)).toString('base64'); } catch (err) { return null; }
});
ipcMain.handle('fs:writeProject', async (e, { path: p, b64 }) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  // autosave 落在使用者已選取的專案／媒體資料夾旁；不可讓 renderer 自行擴張寫入根。
  if (!fileAuthority.canWriteProject(p)) { console.warn('[sec] writeProject blocked:', p); return null; }
  try {
    const projectRoot = fileAuthority.captureProjectWriteRoot(p);
    return await projectWorkspace.writeRendererProject(p, b64, { ensureParent: true, projectRoot });
  }
  catch (err) { return err?.code === 'PROJECT_DESTINATION_CHANGED' ? { code: 'PROJECT_DESTINATION_CHANGED' } : null; }
});
ipcMain.handle('fs:writeScreenshot', async (e, { path: p, b64, token } = {}) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  try { return typeof token === 'string' && token ? await screenshotOutput.write(p, b64, token) : null; }
  catch (err) { console.error('[writeScreenshot] error:', err.message); return null; }
});

/* ---- 邊轉邊播 ingest（MXF 等非原生格式秒開）：fragmented MP4 + 本機 HTTP 伺服器 ----
   video 轉成 fragmented MP4（empty_moov），前幾秒輸出後就可播放；音軌/波形同一 pass 在背景繼續。
   快取命中時行為與 ffmpeg:ingest 相同（秒開）。 */
ipcMain.handle('ffmpeg:streamIngest', async (e, request) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  const owner = mediaIntakeOwner(e, request);
  const { path: src, duration, audio } = request;
  requireReadablePath('ffmpeg:streamIngest', src);
  return mediaIngestCoordinator.replace(lease => {
    const exec = () => mediaIntakeRuntime.stream({ src, duration, audio, failedProxy: request.failedProxy }, mediaIntakeSession(e, lease, owner));
    if (typeof powerSaveGuard === 'undefined') return exec();
    const release = powerSaveGuard.acquire('ffmpeg:streamIngest');
    let pending;
    try {
      pending = Promise.resolve(exec());
    } catch (err) {
      release();
      throw err;
    }
    return pending.then(
      res => {
        if (res && typeof res.completion?.then === 'function') {
          Promise.resolve(res.completion).catch(() => {}).finally(release);
        } else {
          release();
        }
        return res;
      },
      err => {
        release();
        throw err;
      },
    );
  }, owner);
});
ipcMain.handle('ffmpeg:releaseStream', (e, streamLeaseId) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(e)) throw new Error('未授權的視窗請求');
  return mediaIntakeRuntime.releaseStream(streamLeaseId, { sender: e.sender });
});

/* ============ mpv 媒體播放器整合（秒開非原生格式，無需等待 ffmpeg proxy 轉檔） ============
   原生 child process、named pipe 與兩個透明宿主視窗均由 mpv-host 擁有；本檔只保留
   主視窗／檔案能力／IPC adapter。MPV_GUIDE_HTML 是 guide 的靜態 view template。 */

const MPV_GUIDE_HTML = String.raw`<!doctype html><html><head><style>
html,body{width:100%;height:100%;margin:0;padding:0;overflow:hidden;background:transparent;pointer-events:none}
svg{width:100%;height:100%;margin:0;padding:0;overflow:hidden;background:transparent;pointer-events:none}
#imgContainer{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none}
#timecodeWatermark{display:none;position:absolute;top:14px;left:16px;z-index:10;align-items:center;gap:7px;pointer-events:none;user-select:none;white-space:nowrap;min-height:29px;padding:4px 9px 4px 7px;box-sizing:border-box;border:1px solid rgba(255,197,74,.64);border-radius:3px;color:#fff0bf;background:linear-gradient(90deg,rgba(8,10,12,.9),rgba(17,14,8,.73));box-shadow:0 2px 7px rgba(0,0,0,.56),inset 0 1px rgba(255,255,255,.08);font-family:"Cascadia Mono","JetBrains Mono",Consolas,monospace;font-variant-numeric:tabular-nums;letter-spacing:.045em;text-shadow:0 1px 1px rgba(0,0,0,.9)}
#timecodeWatermark.visible{display:inline-flex}
.tc-lbl{padding-right:6px;border-right:1px solid rgba(255,215,128,.38);color:#fbbf24;font-size:10px;font-weight:800;letter-spacing:.13em}
.tc-val{font-size:16px;font-weight:800;line-height:1;color:#fff2c5}
.img-wrap{position:absolute;pointer-events:none;user-select:none}
.img-wrap img{width:100%;height:100%;object-fit:contain;display:block;pointer-events:none}
.img-wrap.selected{outline:1px dashed rgba(255,255,255,.72);outline-offset:3px}
.resize-handle{display:none;position:absolute;width:12px;height:12px;background:#f0a020;border:1px solid #fff;border-radius:50%;z-index:10;pointer-events:none}
.img-wrap.selected .resize-handle{display:block}
/* guide 的把手只有視覺提示；真正的可點 hit area 留在 src/styles.css 的 #imageLayer。 */
.resize-handle::after{content:'';position:absolute;inset:-8px;pointer-events:none}
.rh-nw{top:0;left:0}.rh-ne{top:0;right:0}
.rh-sw{bottom:0;left:0}.rh-se{bottom:0;right:0}
#guide{display:none} rect{fill:none;stroke:rgba(255,255,255,.88);stroke-width:1;stroke-dasharray:5 4}
line{stroke:rgba(255,255,255,.65);stroke-width:1} circle{fill:#f0a020;stroke:#fff;stroke-width:2}
</style></head><body><div id="imgContainer"></div><svg id="svg"><g id="guide"><rect id="box"/><line id="stem"/><circle id="dot" r="7"/></g></svg><div id="timecodeWatermark" aria-hidden="true"><span class="tc-lbl">TC</span><span class="tc-val" id="timecodeWatermarkValue"></span></div><script>
let current=null,stageRect=null;
const svg=document.getElementById('svg'),guide=document.getElementById('guide'),imgContainer=document.getElementById('imgContainer'),timecodeWatermark=document.getElementById('timecodeWatermark'),timecodeWatermarkValue=document.getElementById('timecodeWatermarkValue');
const draw=()=>{ const g=current; if(!g){guide.style.display='none';return;} const w=innerWidth,h=innerHeight;
  svg.setAttribute('viewBox','0 0 '+w+' '+h); document.getElementById('box').setAttribute('x',g.x); document.getElementById('box').setAttribute('y',g.y);
  document.getElementById('box').setAttribute('width',g.w); document.getElementById('box').setAttribute('height',g.h);
  const cx=g.x+g.w/2, cy=g.y-19, stem=document.getElementById('stem'), dot=document.getElementById('dot');
  stem.setAttribute('x1',cx);stem.setAttribute('y1',cy+7);stem.setAttribute('x2',cx);stem.setAttribute('y2',g.y-2);
  dot.setAttribute('cx',cx);dot.setAttribute('cy',cy);guide.style.display='block'; };
window.setGuide=(g)=>{current=g;draw();}; addEventListener('resize',draw);
window.setTimecodeWatermark=(text,rect)=>{const value=typeof text==='string'?text:'';const x=Number(rect&&rect.x),y=Number(rect&&rect.y),w=Number(rect&&rect.w),h=Number(rect&&rect.h);const inset=(Number.isFinite(w)&&Number.isFinite(h)&&w>0&&h>0)?Math.max(8,Math.round(Math.min(w,h)*.014)):null;timecodeWatermark.style.left=(Number.isFinite(x)?Math.round(x)+(inset!==null?inset:16):16)+'px';timecodeWatermark.style.top=(Number.isFinite(y)?Math.round(y)+(inset!==null?inset:14):14)+'px';if(timecodeWatermarkValue)timecodeWatermarkValue.textContent=value;else timecodeWatermark.textContent=value;timecodeWatermark.classList.toggle('visible',!!value);};
const isSafeSrc = s => typeof s === 'string' && s.length > 0 && s.length <= 32768 && !/[\u0000-\u001f\u007f<>]/.test(s)
  && (/^subtool-local:\/\/resource\/[a-f0-9]{48}$/i.test(s) || /^file:\/\/\/[^\s"'<>]+$/i.test(s)
    || /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(s));
const unesc = s => String(s || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const parseLegacy = raw => {
  if (typeof raw !== 'string' || !raw.includes('img-wrap')) return [];
  const out = [], re = /<div\b([^>]*\bclass=["'][^"']*\bimg-wrap\b[^"']*["'][^>]*)>([\s\S]*?)<\/div>(?=\s*<div\b[^>]*\bimg-wrap\b|\s*$)/gi;
  let m, seq = 0;
  while ((m = re.exec(raw)) && out.length < 128) {
    const a = m[1] || '', inner = m[2] || '';
    const cm = /\bclass=["']([^"']*)["']/i.exec(a);
    const selected = (cm ? cm[1] : '').split(/\s+/).includes('selected');
    const idm = /\bdata-id=["']([^"']{1,256})["']/i.exec(a);
    const id = idm ? unesc(idm[1]) : 'legacy-' + (++seq);
    const ws = (/\bstyle=["']([^"']*)["']/i.exec(a) || [])[1] || '';
    const px = k => { const pm = new RegExp('\\b' + k + '\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px', 'i').exec(ws); return pm ? Number(pm[1]) : null; };
    const lx = px('left'), ty = px('top'), wd = px('width'), ht = px('height');
    const box = [lx, ty, wd, ht].every(v => v !== null && Number.isFinite(v)) ? { x: lx, y: ty, w: Math.max(0, wd), h: Math.max(0, ht) } : null;
    const om = /\bopacity\s*:\s*(\d+(?:\.\d+)?)/i.exec(ws);
    const opacity = om ? Math.max(0, Math.min(1, Number(om[1]))) : null;
    let src = '', hidden = false, crop = null;
    const im = /<img\b([^>]*)>/i.exec(inner);
    if (im) {
      const ia = im[1] || '', sm = /\bsrc=["']([^"']*)["']/i.exec(ia);
      const cs = sm ? unesc(sm[1]) : '';
      if (isSafeSrc(cs)) src = cs;
      const is = (/\bstyle=["']([^"']*)["']/i.exec(ia) || [])[1] || '';
      hidden = /\bvisibility\s*:\s*hidden\b/i.test(is);
      const crm = /\bclip-path\s*:\s*inset\(\s*(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px\s+(-?\d+(?:\.\d+)?)px\s*\)/i.exec(is);
      if (crm) crop = [Number(crm[1]), Number(crm[2]), Number(crm[3]), Number(crm[4])].map(v => Math.max(0, v));
    }
    const handles = {};
    for (const c of ['nw', 'ne', 'sw', 'se']) {
      const hm = new RegExp('<div\\b[^>]*\\brh-' + c + '\\b[^>]*\\bstyle=["\']([^"\']*)["\'][^>]*>', 'i').exec(inner);
      if (hm) {
        const hl = /\bleft\s*:\s*(-?\d+(?:\.\d+)?)px/i.exec(hm[1]), htp = /\btop\s*:\s*(-?\d+(?:\.\d+)?)px/i.exec(hm[1]);
        if (hl && htp) handles[c] = { left: Number(hl[1]), top: Number(htp[1]) };
      }
    }
    out.push({ id, selected, box, opacity, src, hidden, crop, handles: Object.keys(handles).length ? handles : null });
  }
  return out;
};
const applyItemToDom = (wrap, item) => {
  const hovering = wrap.classList.contains('hovering');
  wrap.className = 'img-wrap' + (item.selected ? ' selected' : '') + (hovering ? ' hovering' : '');
  wrap.dataset.id = item.id;
  wrap.removeAttribute('style');
  if (item.box && [item.box.x, item.box.y, item.box.w, item.box.h].every(Number.isFinite)) {
    wrap.style.left = Number(item.box.x).toFixed(2) + 'px';
    wrap.style.top = Number(item.box.y).toFixed(2) + 'px';
    wrap.style.width = Number(item.box.w).toFixed(2) + 'px';
    wrap.style.height = Number(item.box.h).toFixed(2) + 'px';
  }
  if (typeof item.opacity === 'number' && Number.isFinite(item.opacity)) {
    wrap.style.opacity = String(Math.max(0, Math.min(1, item.opacity)));
  }
  let img = wrap.querySelector('img');
  if (!img) {
    img = document.createElement('img');
    img.draggable = false;
    img.crossOrigin = 'anonymous';
    wrap.insertBefore(img, wrap.firstChild);
  }
  img.removeAttribute('style');
  if (item.hidden) img.style.visibility = 'hidden';
  else if (item.box) img.style.visibility = 'visible';
  if (Array.isArray(item.crop) && item.crop.length === 4 && item.crop.every(Number.isFinite)) {
    img.style.clipPath = 'inset(' + item.crop.map(v => Number(Number(v).toFixed(2)) + 'px').join(' ') + ')';
  }
  const safeSrc = isSafeSrc(item.src) ? item.src : '';
  if (safeSrc) {
    if (img.getAttribute('src') !== safeSrc) img.setAttribute('src', safeSrc);
  } else {
    img.removeAttribute('src');
  }
  for (const corner of ['nw', 'ne', 'sw', 'se']) {
    let handle = wrap.querySelector('.rh-' + corner);
    if (!handle) {
      handle = document.createElement('div');
      handle.className = 'resize-handle rh-' + corner;
      handle.dataset.corner = corner;
      wrap.appendChild(handle);
    }
    handle.removeAttribute('style');
    const hp = item.handles && item.handles[corner];
    if (hp && Number.isFinite(hp.left) && Number.isFinite(hp.top)) {
      handle.style.left = Number(hp.left).toFixed(1) + 'px';
      handle.style.top = Number(hp.top).toFixed(1) + 'px';
      handle.style.right = 'auto';
      handle.style.bottom = 'auto';
    }
  }
};
window.setImages = (input, r) => {
  stageRect = r && Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h) ? r : null;
  if(stageRect){
    imgContainer.style.left = stageRect.x + 'px';
    imgContainer.style.top = stageRect.y + 'px';
    imgContainer.style.width = stageRect.w + 'px';
    imgContainer.style.height = stageRect.h + 'px';
  }
  const items = Array.isArray(input) ? input : parseLegacy(input);
  const existing = new Map([...imgContainer.querySelectorAll('.img-wrap')].map(el => [el.dataset.id, el]));
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' && raw.id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(raw.id) ? raw.id : '';
    if (!id) continue;
    let node = existing.get(id);
    if (node) existing.delete(id);
    else node = document.createElement('div');
    applyItemToDom(node, { ...raw, id });
    imgContainer.appendChild(node);
  }
  for (const old of existing.values()) old.remove();
};
</script></body></html>`;

/* Windows 原生 mpv 的 aggregate 在 mpv-host；此處只有 Electron／安全 IPC adapter。 */
const mpvHost = createMpvHost({
  BrowserWindow,
  spawn,
  createConnection: net.createConnection,
  fs,
  path,
  url,
  allowInternalDocument: file => localResourceServer.allowInternalDocument(file),
  revokeInternalDocument: file => localResourceServer.revokeInternalDocument(file),
  getMainWindow: () => mainWin,
  supported: () => mpvEmbeddingSupported(process.platform),
  findExecutable: () => detectNativeTool('mpv', {
    moduleDir: __dirname,
    resourcesPath: process.resourcesPath,
    homeDir: os.homedir(),
  }).path,
  ensureTmp,
  tmpDir: TMP,
  tempRootAuthority: TMP_OWNER,
  tempFiles,
  guideHtml: MPV_GUIDE_HTML,
  fontsDir: fontsRoot,
  describeSource: source => {
    if (!mediaProbe) throw new Error('找不到 ffprobe');
    return mediaProbe.describe(source);
  },
  getPerformanceProfile: () => (typeof currentPerformanceProfile === 'function' ? currentPerformanceProfile() : null),
  onEvent: message => safeWinSend(mainWin, 'mpv:event', message),
  log: (...args) => console.error(...args),
});

ipcMain.handle('mpv:detect', event => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  const supported = mpvEmbeddingSupported(process.platform);
  const exe = mpvHost.detect();
  console.error('[mpv] detect ->', exe || (supported ? '(not found)' : `(disabled on ${process.platform})`));
  return { available: !!exe, supported, exe, logPath: mpvHost.logPath() };
});

ipcMain.handle('mpv:launch', async (event, request = {}) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  const src = request?.src;
  if (typeof src !== 'string' || !src) throw new Error('mpv：來源路徑無效');
  requireReadablePath('mpv:launch', src);
  /* 專案載入的來源也要更新「最近使用資料夾」，但檔案能力仍只由可信入口授予。 */
  rememberDir('media', src);
  return mpvHost.launch(request);
});
ipcMain.handle('mpv:setBounds', (event, bounds) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.setBounds(bounds);
});
ipcMain.handle('mpv:setViewport', (event, viewport) => {
  if (!mainWin || mainWin.isDestroyed() || event.sender !== mainWin.webContents) throw new Error('原生畫面範圍請求來源無效');
  return mpvHost.setViewport(viewport);
});
ipcMain.handle('mpv:setProjectCanvas', (event, canvas) => {
  if (!mainWin || mainWin.isDestroyed() || event.sender !== mainWin.webContents) throw new Error('專案畫布請求來源無效');
  return mpvHost.setProjectCanvas(canvas);
});
ipcMain.handle('mpv:show', (event, value) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.setVisible(value);
});
ipcMain.handle('mpv:setGuide', (event, guide) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.setGuide(guide);
});
ipcMain.handle('mpv:setImageGuide', (event, data) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.setImageGuide(data);
});

/* 只有主 renderer 可以改監看水印；透明 guide 自己永遠沒有這個能力。 */
ipcMain.handle('mpv:setTimecodeWatermark', (event, payload) => {
  if (!mainWin || mainWin.isDestroyed() || event.sender !== mainWin.webContents) return false;
  return mpvHost.setTimecodeWatermark(payload);
});
ipcMain.handle('mpv:clearTimecodeWatermark', event => {
  if (!mainWin || mainWin.isDestroyed() || event.sender !== mainWin.webContents) return false;
  return mpvHost.clearTimecodeWatermark();
});

ipcMain.handle('mpv:subSet', (event, assText, sourceSessionId, clock) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.setSubtitles(assText, sourceSessionId, clock);
});
ipcMain.handle('mpv:subVisible', (event, value) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.setSubVisible(value);
});
ipcMain.handle('mpv:loadfile', async (event, filePath) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  if (!fileAuthority.canRead(filePath)) { console.warn('[sec] mpv loadfile blocked:', filePath); return null; }
  return mpvHost.loadFile(filePath);
});
ipcMain.handle('mpv:seek', (event, time, options) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.seek(time, {
    exact: options?.exact === true, subtitleTarget: Number.isFinite(options?.subtitleTarget) ? options.subtitleTarget : undefined,
  });
});
ipcMain.handle('mpv:present', (event, time, options) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.present(time, {
    exact: options?.exact === true,
    waitForFrame: options?.waitForFrame === true,
    tolerance: Number.isFinite(Number(options?.tolerance)) ? Number(options.tolerance) : undefined,
    frameTarget: Number.isFinite(Number(options?.frameTarget)) ? Number(options.frameTarget) : undefined,
    frameStart: options?.frameStart!=null&&Number.isFinite(Number(options.frameStart)) ? Number(options.frameStart) : undefined,
    frameDuration: Number.isFinite(Number(options?.frameDuration)) ? Number(options.frameDuration) : undefined,
  });
});
ipcMain.handle('mpv:cancelPresent', event => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.cancelPresent();
});
ipcMain.handle('mpv:screenshot', (event, filePath) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  if (!fileAuthority.canWriteScreenshot(filePath)) throw new Error('未授權的截圖輸出路徑');
  return screenshotOutput.captureNative(mpvHost);
});
ipcMain.handle('mpv:captureOcrFrame', event => {
  if (!isMainWindowSender(event) || event.senderFrame !== event.sender.mainFrame || _isAppQuitting)
    throw new Error('無法在此視窗擷取播放畫格');
  return screenshotOutput.captureNative(mpvHost, { videoOnly: true });
});
ipcMain.handle('mpv:play', (event, options) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.play(options);
});
ipcMain.handle('mpv:pause', (event, options) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.pause(options);
});
ipcMain.handle('mpv:direction', (event, value) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.direction(value);
});
ipcMain.handle('mpv:mute', (event, value) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.mute(value);
});
ipcMain.handle('mpv:audioMix', (event, request) => {
  if (!mainWin || mainWin.isDestroyed() || event.sender !== mainWin.webContents) throw new Error('原生音訊配線請求來源無效');
  return mpvHost.audioMix(request);
});
ipcMain.handle('mpv:rate', (event, value) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.rate(value);
});
ipcMain.handle('mpv:brightness', (event, value) => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.brightness(value);
});
ipcMain.handle('mpv:quit', event => {
  if (typeof isMainWindowSender === 'function' && !isMainWindowSender(event)) throw new Error('未授權的視窗請求');
  return mpvHost.quit();
});
/* ===== 字幕比對視窗 =====
   比對規則與 revision 住在 renderer 的 SubtitleCompareSession；本檔只做受限 IPC adapter。 */
const compareWindow = createCompareWindow({
  createWindow: options => {
    const win = new BrowserWindow(options);
    attachUiZoomShortcuts(win);
    return win;
  },
  document: path.join(__dirname, 'compare.html'),
  preload: path.join(__dirname, 'compare-preload.js'),
  protectWindow: (window, options) => localResourceServer.protectApplicationWindow(window, options),
  onClosed: () => safeWinSend(mainWin, 'compare:closed'),
});

ipcMain.on('open-compare-window', (event, payload) => {
  if (!isMainWindowSender(event)) return;
  compareWindow.open(payload);
});

ipcMain.on('compare:command', (event, command) => {
  if (!compareWindow.isSender(event?.sender) || !command || typeof command !== 'object' || Array.isArray(command) || typeof command.type !== 'string') return;
  safeWinSend(mainWin, 'compare:command', command);
});

ipcMain.on('sync-compare-window', (event, payload) => {
  if (!isMainWindowSender(event)) return;
  compareWindow.sync(payload);
});

/* ===== 獨立音量表視窗 =====
   讓多軌混音器可移出主視窗外或放置於副螢幕，狀態與音訊計算仍由主 renderer 單一權威持有。 */
const mixerWindow = createMixerWindow({
  createWindow: options => {
    const win = new BrowserWindow(options);
    attachUiZoomShortcuts(win);
    return win;
  },
  clampBounds: bounds => {
    const probe = Number.isFinite(bounds?.x) && Number.isFinite(bounds?.y)
      ? { x: bounds.x, y: bounds.y, width: bounds.width || 1420, height: bounds.height || 580 }
      : (mainWin && !mainWin.isDestroyed() ? mainWin.getBounds() : null);
    const display = probe ? screen.getDisplayMatching(probe) : screen.getPrimaryDisplay();
    return clampMixerBounds(bounds, display?.workArea, { minWidth: 520, minHeight: 490 });
  },
  document: path.join(__dirname, 'mixer.html'),
  preload: path.join(__dirname, 'mixer-preload.js'),
  protectWindow: (window, options) => localResourceServer.protectApplicationWindow(window, options),
  onClosed: () => safeWinSend(mainWin, 'mixer:closed'),
});

ipcMain.on('open-mixer-window', (event, payload) => {
  if (!isMainWindowSender(event)) return;
  mixerWindow.open(payload);
});

ipcMain.on('close-mixer-window', (event) => {
  if (!isMainWindowSender(event)) return;
  mixerWindow.close();
});

ipcMain.on('sync-mixer-state', (event, payload) => {
  if (!isMainWindowSender(event)) return;
  mixerWindow.syncState(payload);
});

ipcMain.on('sync-mixer-levels', (event, levels) => {
  if (!isMainWindowSender(event)) return;
  mixerWindow.syncLevels(levels);
});

ipcMain.on('mixer:command', (event, command) => {
  if (!mixerWindow.isSender(event?.sender) || !command || typeof command !== 'object' || Array.isArray(command) || typeof command.type !== 'string') return;
  if (command.type === 'set-always-on-top') {
    mixerWindow.setAlwaysOnTop(!!command.value);
    return;
  }
  if ((command.type === 'open-project-settings' || command.type === 'open-source-routing' || command.type === 'toggle-mixer') && mainWin && !mainWin.isDestroyed()) {
    showMainWindow();
  }
  safeWinSend(mainWin, 'mixer:command', command);
});
