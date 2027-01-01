/* ==============================================================================
   SUB Tool — 指令註冊與派送中心 (Command Registry & Dispatch)
   ==============================================================================
   深層模組：集中註冊並派送全專案指令，直接串接各領域核心模組。
   ============================================================================== */
import { emit } from './events.js';
import { State, IS_DESKTOP, DESK, saveConfig } from './state.js';
import { Media } from './media.js';
import { AudioRouting } from './audio-routing.js';
import { runVideoExportCommand } from './export-job-engine.js';
import { showToast, setStatus, openModal, closeModal, togglePanel, closePanel, openCacheDialog, openSearchPanel } from './ui.js';
import { showSettingsModal } from './settings.js';
import { showProjectSettings } from './project-settings.js';
import { openStatusErrorReport } from './status-error-report.js';
import { openProcessMonitorDialog } from './process-monitor-dialog.js';
import { openSpeechRecognitionDialog } from './speech-recognition.js';
import { openScreenTextMonitorDialog } from './screen-text-recognition-dialog.js';
import { openPlayheadOcr } from './playhead-ocr-dialog.js';
import { importSub, showExportDialog, showExportVideoDialog, showFpsConvertDialog, applyTcShift, applyDurAdjTc, applyDurAdjPct, prepareShiftPanelUI } from './subio.js';
import { renderCheckPanel, deleteSelected } from './subtitles.js';
import { openSubtitleDictionaryDialog } from './subtitle-dictionary-dialog.js';
import {
  addCueRelative,
  trimTrackSpaces,
  fixTrackDoubleSpaces,
  fixTrackBracketSpaces,
  fixTrackOverlaps,
  fixTrackFlashGaps,
  alignTrackShotChanges,
  removeTrackSrtTags,
  toggleSubMode,
  toggleAutoSelect,
  toggleOverwriteMode,
  toggleOverwriteKeep,
  doCopyTrack,
  doCompareTrack,
} from './subtitle-model.js';
import {
  searchNext,
  searchPrev,
  searchClear,
  doSearchSelectAll,
  toggleSearchAllTracks,
  toggleSearchCaseSensitive,
  toggleSearchRegex,
  toggleSearchSelectionOnly,
  replaceOne,
  replaceAll,
} from './subtitle-search.js';
import {
  togglePlayPause,
  nudge,
  jumpToSceneCut,
  setIn,
  setOut,
  setExportIn,
  setExportOut,
  clearExport,
} from './transport-controller.js';
import {
  renderSceneCutPanel,
  startSceneCutDetection,
  stopSceneCutDetection,
  clearSceneCutDisplay,
  addSceneCutAtPlayhead,
  removeSceneCutAtPlayhead,
  splitClipsBySceneCuts,
} from './scene-cut-panel.js';
import {
  doAddTrack,
  zoomIn,
  zoomOut,
  toggleZoomFit,
  stepWaveGain,
  alignTimelineToPlayhead,
  toggleTimelineTrackFilter,
  toggleVideoTracks,
  toggleAllVisibility,
  toggleAllLock,
} from './timeline-renderer.js';
import {
  openMedia,
  openProject,
  saveProject,
  saveAsProject,
  startNewProject,
} from './project.js';
import { copySelectedStyle, pasteStyleToSelected } from './subtitles.js';
import { addNote, renderNotes, clearAllNotes, exportNotes } from './notes.js';
import {
  renderMixer,
  toggleMixer,
  detachMixerWindow,
  mixerReset,
  mixerMuteAll,
  mixerZeroFaders,
  mixerClearClips,
  mixerAdjustAllDb,
} from './mixer.js';
import { toggleSafeFrame, toggleTimecodeWatermark } from './video-renderer.js';
import { togglePointerSeekMode } from './timeline-interaction-engine.js';
import { History, renderHistory } from './history.js';
import { $ } from './dom.js';

const CLOSE_PANELS = {
  'close-shift': 'shiftPanel',
  'close-history': 'historyPanel',
  'close-notes': 'notesPanel',
  'close-mixer': 'mixerPanel',
  'close-scenecuts': 'sceneCutPanel',
};

function createCommands() {
  const run = (id, opts) => registry.run(id, opts);

  const table = {
    // Project & Media
    'open-media': openMedia,
    'open-project': openProject,
    'save-project': saveProject,
    'save-as-project': saveAsProject,
    'new': startNewProject,
    'cache-manage': openCacheDialog,
    'project-settings': showProjectSettings,
    'status-errors': () => openStatusErrorReport(openModal),
    'process-monitor': () => openProcessMonitorDialog({ openModal, closeModal, showToast }),

    // Subtitle I/O
    'imp-auto': importSub,
    'exp-dialog': showExportDialog,
    'exp-video': () => runVideoExportCommand({
      isDesktop: IS_DESKTOP,
      openExport: () => showExportVideoDialog(),
      notify: showToast,
      reportError: err => { console.error('匯出影片錯誤', err); showToast('匯出影片錯誤：' + err.message,'error'); },
    }),
    'export-notes': exportNotes,
    'queue-monitor': () => {
      if (!IS_DESKTOP || typeof DESK?.openQueueMonitor !== 'function') { showToast('匯出佇列只在桌面版提供'); return; }
      DESK.openQueueMonitor();
    },
    'asr-monitor': () => {
      openSpeechRecognitionDialog();
    },
    'screen-text-monitor': () => openScreenTextMonitorDialog(),
    'playhead-ocr': openPlayheadOcr,
    'audio-project-settings': () => {
      AudioRouting.openOutputSettings();
    },

    // Clips
    'split-clip': () => {
      if (State.selectedAudioClipId && typeof Media.splitExternalAudio === 'function')
        void Media.splitExternalAudio(State.selectedAudioClipId, Media.displayTime());
      else Media.splitClipAt(Media.displayTime());
    },
    'unlink-clip-audio': () => {
      const id = State.selectedClipId || Media.activeClip?.()?.id;
      if (!id) { showToast('請先選取要解除連結的影片段'); return; }
      if (typeof Media.detachClipAudio !== 'function') { showToast('影音解除連結功能尚未就緒'); return; }
      void Media.detachClipAudio(id);
    },
    'toggle-clip-ripple': () => {
      State.clipRippleMove = !State.clipRippleMove;
      const btn = $('clipRippleBtn');
      if (btn) {
        btn.classList.remove('primary');
        btn.classList.toggle('on', State.clipRippleMove);
        btn.setAttribute('aria-pressed', String(State.clipRippleMove));
        const lbl = btn.querySelector('.lbl');
        if (lbl) lbl.textContent = State.clipRippleMove ? '連鎖移動' : '僅移選取';
      }
      saveConfig();
      setStatus(
        State.clipRippleMove
          ? '影片移動模式：連鎖移動（拖曳與 Backspace 時後面同軌片段一起移動；按住 Shift 暫時僅移選取）'
          : '影片移動模式：僅移選取（拖曳與 Backspace 時只移動選取項目；按住 Shift 暫時連鎖移動）',
        'ok'
      );
    },

    // Timecode
    'fps-convert': showFpsConvertDialog,
    'shift-tc': () => {
      const panel = document.getElementById('shiftPanel');
      const willOpen = !panel?.classList.contains('show');
      if (willOpen) prepareShiftPanelUI();
      togglePanel('shiftPanel');
    },
    'shift-back': () => applyTcShift(-1),
    'shift-fwd': () => applyTcShift(1),
    'dur-adj-sub': () => applyDurAdjTc(-1),
    'dur-adj-add': () => applyDurAdjTc(1),
    'dur-adj-pct': () => applyDurAdjPct(),

    // Subtitle Mode
    'sub-mode': () => toggleSubMode(false),

    // Playback
    'playpause': togglePlayPause,
    'back1': () => nudge(-1),
    'fwd1': () => nudge(1),
    'frame-back': () => nudge(-1 / (State.fps || 30)),
    'frame-fwd': () => nudge(1 / (State.fps || 30)),
    'set-in': setIn,
    'set-out': setOut,

    // Export Range
    'exp-in': setExportIn,
    'exp-out': setExportOut,
    'exp-clear': clearExport,

    // Subtitle Edit
    'add-cue-above': () => addCueRelative(-1),
    'add-cue-below': () => addCueRelative(1),
    'del-cue': () => deleteSelected(),
    'trim-track': () => trimTrackSpaces(),
    'fix-double-spaces': () => fixTrackDoubleSpaces(),
    'fix-bracket-spaces': () => fixTrackBracketSpaces(),
    'fix-overlaps': () => fixTrackOverlaps(),
    'fix-flash-gaps': () => fixTrackFlashGaps(),
    'align-shot-changes': () => alignTrackShotChanges(),
    'copy-style': copySelectedStyle,
    'paste-style': pasteStyleToSelected,
    'remove-track-srt-tags': removeTrackSrtTags,

    // Timeline & Tracks
    'add-track': doAddTrack,
    'copy-track': doCopyTrack,
    'compare-track': doCompareTrack,
    'zoom-in': zoomIn,
    'zoom-out': zoomOut,
    'zoom-fit': toggleZoomFit,
    'wave-gain-down': () => stepWaveGain(-1),
    'wave-gain-up': () => stepWaveGain(1),
    'scroll-playhead': alignTimelineToPlayhead,
    'tl-filter-audio': () => toggleTimelineTrackFilter('audio'),
    'tl-filter-sub': () => toggleTimelineTrackFilter('sub'),
    'toggle-vtracks': toggleVideoTracks,
    'toggle-all-vis': toggleAllVisibility,
    'toggle-all-lock': toggleAllLock,

    // History
    'undo': () => History.undo(),
    'redo': () => History.redo(),
    'history': () => { togglePanel('historyPanel'); renderHistory(); },

    // Notes
    'notes': () => { togglePanel('notesPanel'); renderNotes(); },
    'add-note': () => addNote({toggle:false}),
    'add-note-general': () => addNote({toggle:false, category:'note'}),
    'clear-notes': clearAllNotes,

    // Scene Cuts
    'scene-cuts': () => {
      togglePanel('sceneCutPanel');
      renderSceneCutPanel();
    },
    'scene-cut-detect': () => {
      const force = $('sceneCutDetectBtn')?.dataset.force === 'true';
      void startSceneCutDetection({ force });
    },
    'scene-cut-cancel': () => stopSceneCutDetection(),
    'scene-cut-clear': () => clearSceneCutDisplay(),
    'scene-cut-prev': () => jumpToSceneCut(-1),
    'scene-cut-next': () => jumpToSceneCut(1),
    'scene-cut-add': () => addSceneCutAtPlayhead(),
    'scene-cut-remove': () => removeSceneCutAtPlayhead(),
    'scene-cut-split-clips': () => splitClipsBySceneCuts(),

    // Mixer
    'mixer': toggleMixer,
    'mixer-detach': detachMixerWindow,
    'mixer-reset': mixerReset,
    'mixer-muteall': mixerMuteAll,
    'mixer-zero-faders': mixerZeroFaders,
    'mixer-clear-clips': mixerClearClips,
    'mixer-step-down': () => mixerAdjustAllDb(-1),
    'mixer-step-up': () => mixerAdjustAllDb(1),

    // Preview Tools
    'safe-frame': toggleSafeFrame,
    'timecode-watermark': toggleTimecodeWatermark,
    'screenshot': () => takeScreenshot(),
    'screenshot_tc': () => takeScreenshot(true),

    // Search and Validation
    'check-panel': () => {
      const btn = $('checkPanelBtn');
      const willShow = !$('checkPanel').classList.contains('show');
      togglePanel('checkPanel');
      if (btn) btn.classList.toggle('sub-active', willShow);
      if (willShow) renderCheckPanel();
    },
    'close-check': () => {
      closePanel('checkPanel');
    },
    'edit-subtitle-dictionary': openSubtitleDictionaryDialog,
    'search-open': openSearchPanel,
    'search-close': () => {
      searchClear();
      closePanel('searchDialog');
    },
    'search-next': searchNext,
    'search-prev': searchPrev,
    'search-clear': searchClear,
    'search-select-all': doSearchSelectAll,
    'search-toggle-all-tracks': () => toggleSearchAllTracks(),
    'search-toggle-case-sensitive': () => toggleSearchCaseSensitive(),
    'search-toggle-regex': () => toggleSearchRegex(),
    'search-toggle-selection-only': () => toggleSearchSelectionOnly(),
    'replace-one': replaceOne,
    'replace-all': replaceAll,

    // Settings / Dialogs
    'settings': showSettingsModal,
    'modal-close': closeModal,

    // Toggles
    'toggle-auto-select': toggleAutoSelect,
    'toggle-overwrite': toggleOverwriteMode,
    'toggle-ow-keep': toggleOverwriteKeep,
    'toggle-pointer-seek': togglePointerSeekMode,
  };

  for (const [id, panel] of Object.entries(CLOSE_PANELS)) {
    table[id] = () => closePanel(panel);
  }

  const registry = {
    ids() { return Object.keys(table); },
    has(id) { return Object.prototype.hasOwnProperty.call(table, id); },
    run(id, opts = {}) {
      const fn = table[id];
      if (!fn) return undefined;
      return fn(opts);
    },
  };
  return registry;
}

export {
  createCommands,
  CLOSE_PANELS,
  timecodeSuffix,
  screenshotDir,
  fallbackScreenshotName,
  takeScreenshot,
};

/* ==============================================================================
   截圖檔名規則與編排實作 (Screenshot Target & Capture)
   ============================================================================== */

function timecodeSuffix(timecode) {
  if (!timecode) return '';
  return '_' + String(timecode).replace(/[:;]/g, '-');
}

function screenshotDir({ projectDir, mediaPath }) {
  let dir = projectDir || '';
  if (!dir && mediaPath) {
    const norm = String(mediaPath).replace(/\\/g, '/');
    const sep = norm.lastIndexOf('/');
    if (sep >= 0) dir = String(mediaPath).substring(0, sep + 1);
  }
  if (!dir) return null;
  // 磁碟根的分隔符不能移除，否則 C:\\ 會變成目前磁碟目錄 C:；
  // POSIX 根也必須保留，普通目錄與 UNC share 仍可移除結尾分隔符。
  const driveRoot = /^([a-z]:)([\\/])[\\/]*$/i.exec(dir);
  if (driveRoot) return driveRoot[1] + driveRoot[2];
  if (/^[\\/]+$/.test(dir)) return dir[0];
  return dir.replace(/[\\/]+$/, '');
}

function fallbackScreenshotName(displaySeconds, suffix = '') {
  return `Shot-${Math.floor(Math.max(0, +displaySeconds || 0))}${suffix}.jpg`;
}

let screenshotQueue=Promise.resolve();
function takeScreenshot(withTimecode=false){
  const task=screenshotQueue.then(()=>captureAndSaveScreenshot(withTimecode));
  screenshotQueue=task.catch(()=>{});
  return task;
}

async function captureAndSaveScreenshot(withTimecode){
  const { getProjectDir }=await import('./project.js');
  const { secToEncore }=await import('./time.js');
  const { setStatus }=await import('./ui.js');
  if(!State.duration&&!State.mediaPath){showToast('尚未載入影音');return;}
  const dir=screenshotDir({projectDir:getProjectDir(),mediaPath:State.mediaPath});
  let fullPath='', reservationToken='';
  try{
    const {capturePreviewFrame}=await import('./video-renderer.js');
    const snapshot=await capturePreviewFrame({
      nativePath:dir&&IS_DESKTOP?dir+'/.subtool_temp_shot.jpg':null,
      readBase64:DESK?.readB64?path=>DESK.readB64(path):null,
    });
    const tc=withTimecode?secToEncore(snapshot.time,snapshot.fps,snapshot.dropFrame):'';
    const suffix=timecodeSuffix(tc);
    let name=fallbackScreenshotName(snapshot.time,suffix);
    if(dir&&IS_DESKTOP&&DESK?.reserveScreenshotPath){
      const reserved=await DESK.reserveScreenshotPath(dir,suffix);
      if(!reserved?.path || !reserved.token) throw new Error('無法保留截圖檔名');
      fullPath=reserved.path;name=reserved.name;reservationToken=reserved.token;
    }
    const canvas=snapshot.canvas;
    if(withTimecode){
      const drawing=canvas.getContext('2d');
      const fontSize=Math.max(1,Math.floor(canvas.height*0.05));
      drawing.font='bold '+fontSize+'px monospace';drawing.textAlign='center';drawing.textBaseline='bottom';
      const x=canvas.width/2,y=canvas.height*0.95,textWidth=drawing.measureText(tc).width;
      drawing.fillStyle='rgba(0, 0, 0, 0.5)';
      drawing.fillRect(x-textWidth/2-10,y-fontSize-5,textWidth+20,fontSize+10);
      drawing.fillStyle='#fff';drawing.fillText(tc,x,y);
    }
    const blob=await new Promise((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(new Error('無法編碼截圖')),'image/jpeg',0.9));
    if(fullPath&&DESK){
      const b64=await new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onloadend=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(new Error('無法讀取截圖'));
        reader.readAsDataURL(blob);
      });
      if(!await DESK.writeScreenshot(fullPath,b64,reservationToken)) throw new Error('截圖儲存失敗');
    }else{
      const url=URL.createObjectURL(blob);
      try{const anchor=document.createElement('a');anchor.href=url;anchor.download=name;anchor.click();}
      finally{URL.revokeObjectURL(url);}
    }
    const message=`截圖已儲存：${name}`;
    setStatus(message,'ok');
    showToast(message);
  }catch(error){
    console.error('[screenshot]',error);showToast('截圖失敗：'+(error.message||String(error)));
  }finally{
    if(fullPath) await DESK?.releaseScreenshotPath?.(fullPath,reservationToken).catch(()=>{});
  }
}
