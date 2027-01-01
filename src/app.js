import { StylePanelController } from './style-panel-controller.js';
import { bindNumberInputWheel } from './keybinding-engine.js';
import { initMediaView } from './video-renderer.js';
import { bindPlayerFullscreen } from './media-player-adapter.js';
import {
  buildSubtitleGroups,
  hasActiveSubtitleTrackInWorkspace,
  isSubtitleTrackInLanguageTab,
  shouldShowTimelineSubtitleGroups,
  visibleSubtitleTrackIndicesInTab,
} from './subtitle-groups.js';
import audioGroups from '../shared/audio-groups.cjs';
const { subtitleLanguageLabel } = audioGroups;
/* ==============================================================================
   SUB Tool — 應用程式協調層與 UI 進入點 (App Layer / Entry Point)
   ==============================================================================
   
   【架構與職責總覽】
   本檔案 (app.js) 是本專案最頂層的協調與 UI 接線層。
   為了避免循環依賴 (Circular Dependency) 導致模組掛點，所有子模組 (如 media,
   subtitles, timeline) 均「不可直接 import app.js」。
   
   1. 單向事件綁定與派發
      各子模組透過 `events.js` 以 `emit(...)` 發送狀態變更；
      本檔透過 `on(...)` 訂閱並負責串接對應的渲染函式或邏輯。
      
   2. DOM 與全域事件管理
      負責初始化使用者介面、快捷鍵、頂層對話框與 Electron 事件接線。
      時間軸手勢、播放器指標互動與樣式面板各自位於專責模組。
      
   3. 跨進程介面介接 (Electron Bridge)
      當運行於桌面版 (DESK = true) 時，本檔會監聽來自 `main.js` 的 IPC 推播
      （如: mpv:event），將播放器事件映射回前端 DOM 的行為。

   【維護鐵律】
   - 切勿在此檔案中直接修改底層的 State (應交由 state.js 或 subtitles.js 提供之 Action)。
   - 新增功能時，繪圖進 `timeline-renderer.js` 或 `video-renderer.js`，資料規則進純領域模組；
     `subio.js` 只保留字幕 I/O 與匯出對話框協調。保持 app.js 單純負責「接線」。
============================================================================== */
"use strict";
import { refreshMpvSubs, renderVideoSub, _syncMpvPanel, renderImageOverlays, _selectImageClip, _imageBoxOf, _stageRect, drawSafeFrame, renderTimecodeWatermark, _setSubtitleHover, previewDrag, _firstLoad, setFirstLoad } from './video-renderer.js';
const _videoSub = document.getElementById('videoSub');
const _videoWrap = document.getElementById('videoWrap');
import _logoUrl from './logo.png';
import { clamp, pad, decodeText, encodeUTF16LE, readFile, pickFile, b64ToBytes, bytesToB64, baseName, escapeHTML } from './util.js';
import { fmtClock, secToSRT, secToASS, secToEncore, encoreParts, getExactFps, srtToSec, assToSec, encoreToSec, snapTimeToFrame } from './time.js';
import { SubFormats, splitN } from './formats.js';
import { $, isTextEntry, video, tlScroll, tlLayer, tlTracks, rulerCv, sublist } from './dom.js';
import { createCommands } from './commands.js';
import { renderPointerSeekControl, requestPointerSeek, timeToX, xToTime, snapTargets, snapVal, cueNeighborBounds } from './timeline-interaction-engine.js';
import { getAsrSession, onAsrSessionChange } from './speech-recognition-session.js';
import { getScreenTextSession, onScreenTextSessionChange } from './screen-text-session.js';
import { initSceneCutPanel, renderSceneCutPanel } from './scene-cut-panel.js';
import { togglePanel, bindOverlayDrag, bindOverlayResize, createViewportLayoutSync, keepPanelInViewport, renderQueueMonitorIndicator, renderAsrIndicator, bindScreenTextIndicator, renderProjectIdentity, renderCurrentTimecode, bindAudioEffectStatusView } from './ui.js';
import { State, syncTrackCount, FPS_SET, snapFps, setFps, ensureTrackCount, trackVisible, videoTrackVisible, newId, DESK, IS_DESKTOP, isSel, cueSuffix, loadConfig, saveConfig, loadKeys, saveKeys, clearSelection, setSelection, deselect, focusTrackKind, syncPerformanceModeClass, setHardwareInfo, getPerformanceProfile } from './state.js';
import { Media, Wave } from './media.js';
import { bindMediaIntakeView, handleMediaIntakeProgress } from './media-intake-view.js';
import { refreshAudioNormalizerDialog } from './audio-normalizer-dialog.js';
import { bindPreviewStatusView, bindProxyStatusView } from './preview-status-view.js';
import { renderProjectCanvasButton } from './project-canvas-preview.js';
import { AudioRouting } from './audio-routing.js';
import { RULER_H, ROW_H, tracksTop, tracksScrollTop, viewportW, layoutTimeline, drawRuler, niceStep, fmtTick, drawWave, renderTrackRows, renderCueBlocks, trackFromY, addTrack, removeTrack, moveSelectedToTrack, updatePlayhead, drawTimeline, setZoom, zoomFit, zoomFitVideo, refreshTrackGutterActive, refreshClipEffectBadges, setWaveGain, stepWaveGain, refreshWaveGainUI, selectTimelineLanguageTab } from './timeline-renderer.js';
import { renderSubList, renderCheckPanel, renderSubRow, selectCue, selectCueSingle, bindSubtitleJumpInput, refreshSelectionUI, updateTlSel, deleteSelected, refreshStyleSummaries, updateSearchCount, refreshSearchHighlights, subtitleRow, applyCueStylePatch } from './subtitles.js';
import { addCue, addCueRelative, deleteCue, sortCues, trimTrackSpaces, applyCompareCueTime, applyCompareCueText, snapAllCuesToFrames, hasActiveCueEdit } from './subtitle-model.js';
import { searchUpdate, searchNav, searchReplace, searchSelectAll, setSelectCueHandler } from './subtitle-search.js';
import { initRecentProjects, renderRecentMenu } from './recent-projects.js';
import { activeModal, setIn, setOut, nudge, stepBoundary, dispatchWorkspaceAction } from './keyboard.js';
import { Project, isProjectDirty } from './project.js';
import { Seq } from './sequence.js';
import { showCtx, hideCtx, showCueMenu, showPlayerMenu } from './menus.js';
import { menuLabel } from './ui-icons.js';
import { History, recordHistory, renderHistory, syncCompareSnapshot } from './history.js';
import { pocTest as _wcPocTest, demuxFile as _wcDemux, TrackDecoder as _wcTrackDecoder, demuxIndex as _wcDemuxIndex, SampleReader as _wcSampleReader } from './decode/diagnostics.js'; // WebCodecs 診斷入口（掛 window.SUB.WC）
import { WCPreview } from './decode/player.js'; // 階段1：WebCodecs 接管原生預覽畫面（rafLoop 每幀 tick）
import { subtitlePreviewIndex } from './subtitle-preview-index.js';
import { effStyle, styleToCss, verticalChars, STYLE_DEFAULTS, CUE_STYLE_KEYS, ASS_PLAY_RES, loadPresets, getPresets, getAllPresets, BUILTIN_PRESETS, isBuiltinPresetName, savePresets, styleSnapshot, loadFonts, getFonts, posToPx, anchorPct, styleMatchesPreset, pruneRedundantCueStyle } from './substyle.js'; // v4.23 字幕樣式系統
import { closeSubtitleCompareSession, configureSubtitleCompareSession, handleSubtitleCompareCommand } from './subtitle-comparison-engine.js';
import { addNote, renderNotes, setNoteActive, updateNoteActive, setNoteCategoryFilter, getNoteCategoryFilter } from './notes.js';
import { normalizeNoteCategory } from './note-categories.js';
import { createPreviewDrag } from './timeline-interaction-engine.js';
import { setStatus, showToast, showOsd, openModal, closeModal, promptModal, closeMenus, openMenu } from './ui.js';
import {
  renderAudioTracks,
  renderMixer,
  updateMeters,
  isMixerVisible,
  detachMixerWindow,
  handleDetachedMixerCommand,
  handleDetachedMixerClosed,
} from './mixer.js';
import { toASSFromState } from './subio.js';
import {
  inspectTimecodeInput,
  parseTimecodeInput,
  clampTimecodeToProjectFps,
  timecodeNominalFps,
  setupTimecodeInput,
} from './tcparse.js';
import { imageBoxOnStage, fadeAlphaAtTimeline } from './image-compositor-engine.js'; // 圖片疊層幾何與淡入淡出：三路共用同一份規格
import { initPresetLibrary } from './preset-library.js';
import { renderSeekBar, renderExportRangeIndicators, setTimelineToolbarCollapsed, toggleTimelineToolbar } from './timeline-interaction-engine.js';
import { on, emit } from './events.js';

if (typeof __APP_VERSION__ !== 'undefined') {
  const el = document.getElementById('appVersion');
  if (el) el.textContent = 'v' + __APP_VERSION__;
}

const previewStatusView=bindPreviewStatusView({
  root:$('previewStatus'),readState:()=>Media.previewState(),setMode:mode=>Media.setPreviewMode(mode),
  seekBar:$('seekBar'),seek:time=>Media.seek(time),
});
const proxyStatusView=bindProxyStatusView({root:$('stProxy'),readState:()=>Media.proxyStatus()});
bindAudioEffectStatusView(refreshClipEffectBadges,refreshAudioNormalizerDialog);
renderProjectCanvasButton();
function updatePreviewViews(){previewStatusView.update();proxyStatusView.update();}
on('media:preview-state',updatePreviewViews);
video.addEventListener('progress',()=>previewStatusView.update());

/* app.js 為協調層：訂閱各模組發送的事件並呼叫對應的渲染/指令函式。
   各模組只 emit、不再反向 import app.js，藉此切斷雙向相依。
   （函式宣告會被 hoist，於此處註冊安全；emit 為同步呼叫，語意不變。） */
on('render:all', ()=>{ renderAll(); renderSceneCutPanel(); Project.scheduleUnsavedDraftBackup?.(8000); wakeAppTicker(); });
on('render:exportRange', renderExportRange);
on('project:identity', identity => { renderProjectIdentity(identity); renderSceneCutPanel(); if (IS_DESKTOP && typeof DESK?.listProjectDrafts === 'function') void renderRecentMenu(); wakeAppTicker(); });
renderProjectIdentity(Project.identity());
on('render:videoSub', (...args) => { renderVideoSub(...args); wakeAppTicker(); });
on('ticker:wake', () => wakeAppTicker());
on('render:listTrackSel', renderListTrackSel);
on('render:trackStyle', StylePanelController.renderTrackStyle); // 換選取字幕 → 樣式面板換對象（v4.31）
/* ── 以下四條原本【只有發送端、沒有訂閱者】────────────────────────────
   events.js 的 emit 在沒有 handler 時是靜默 no-op，eslint 看不到字串、
   rollup 沒有模組邊，所以半條邊不會有任何徵兆。實際後果：
     render:searchCount → #searchCount 永遠不更新（搜尋結果計數是死的）
     render:subList     → 搜尋後字幕列不重繪，.search-match 高亮出不來
     render:selection   → 刪除／貼上後選取列的 UI 不同步
     render:checkPanel  → Trim 後字元檢查面板不刷新
   由 tests/eventBusContract.test.js 擋住往後再出現半條邊。 */
on('render:subList', renderSubList);
on('render:searchHighlights', refreshSearchHighlights);
on('render:searchCount', updateSearchCount);
on('render:selection', refreshSelectionUI);
on('render:checkPanel', renderCheckPanel);
on('timeline:invalidate', ()=>{ drawTimeline(); wakeAppTicker(); }); // 軌道 metadata 交易只發事件，不反向 import renderer
on('selection:clipCleared', ()=>{ const el=$('stSel'); if(el) el.textContent=''; });
on('playhead:ensure', ensurePlayheadVisible);
on('duration:known', onDurationKnown);
on('mpv:refreshSubs', refreshMpvSubs);
bindPlayerFullscreen({
  element: _videoWrap,
  onChange: () => requestAnimationFrame(() => {
    renderVideoSub();
    _syncMpvPanel();
    refreshMpvSubs();
  }),
});
/* 這裡曾有 on('panel:toggle', togglePanel)，但全專案零個 emit——收了沒人發的死訂閱。
   面板開關實際是 doAction() 直接呼叫 togglePanel()（見 'history'／'notes'／'mixer' 等 case）。
   日後若真需要跨模組開面板，請【同時】加上發送端，不要只留一半（見 docs/技術架構說明.md 的 events.js 章節）。 */
on('note:openInPanel', n => focusNoteInPanel(n, { open: true }));
on('note:selectInPanel', n => focusNoteInPanel(n, { open: false }));
on('cue:openEdit', StylePanelController.openCueEditModal);
on('action', doAction);
// 原生視窗讓位／回歸時，來源提示與監看時間碼也須改讀目前可見的 presenter。
on('mpv:sync', ()=>{_syncMpvPanel();updatePreviewViews();renderTimecodeWatermark();wakeAppTicker();});
on('history:record', recordHistory); // 供 media.js 等低階模組記錄歷史（避免 media→history 循環相依）
on('history:inspect', target => {
  if (!target) return;
  const { index, label, cueId, time } = target;
  if (cueId && State.cues.some(c => c.id === cueId)) {
    selectCue(cueId, { seek: true, pointer: true, alignPlayhead: true, revealBlock: 'center' });
    setStatus(`檢視動作 #${index}：${label}（未還原）`, '');
    return;
  }
  if (Number.isFinite(time)) {
    requestPointerSeek(time);
    emit('playhead:align');
    emit('render:videoSub');
    setStatus(`檢視動作 #${index}：${label}（未還原）`, '');
    return;
  }
  setStatus(`動作 #${index}「${label}」不對應單一字幕位置；若要還原請按右側「恢復」`, '');
});
on('project:relinkBrowserMedia', (generation, projectRestore)=>{
  void Commands.run('open-media', { relink: { generation, plan: projectRestore } })
    .catch(error=>console.warn('relink browser project media:',error));
});
// 還原專案音訊設定後，Web Audio 的實際 gain、混音器與時間軸音軌列也要回到同一份快照。
on('audio:projectRestored', ()=>{ Media.applyGains(); renderAudioTracks(); drawTimeline(); Project.scheduleUnsavedDraftBackup?.(8000); });
let syncShiftTcInputsForFps = () => {};
// A1：fps 變更後的 DOM 同步（原本在 state.setFps 內，現下沉到此處，state.js 不再相依 DOM）
on('fps:changed', ()=>{
  const sel=$('fpsSel'); if(sel) sel.value=State.dropFrame?String(State.fps)+'df':String(State.fps);
  const t=Media.displayTime();
  renderCurrentTimecode(t);
  renderDurationReadout();
  renderTimecodeWatermark(t);
  syncShiftTcInputsForFps();
  
  setTimeout(() => {
    if(snapAllCuesToFrames()){
      renderSubList();
      drawTimeline();
    }
    renderVideoSub();
    refreshMpvSubs();
    renderSceneCutPanel();
  }, 0);
});
on('duration:display', renderDurationReadout);

function renderExportRange(){
  renderExportRangeIndicators({
    seekBar: $('seekBar'),
    statusEl: $('previewExportRange'),
  });
}

function renderDurationReadout(){
  // FPS-SYNC：總長度的時碼仍由 encoreParts/秒→格唯一入口產生。
  // 29.97 NDF 數影格，兩小時約比實際經過時間少 7 秒；另列牆鐘長度避免誤判截短。
  const duration=$('tcDur');
  const clock=$('tcClock');
  duration.textContent=secToEncore(State.duration,State.fps,State.dropFrame);
  const showClock=State.fps===29.97&&!State.dropFrame&&State.duration>=60;
  clock.hidden=!showClock;
  clock.textContent=showClock?`實際 ${fmtClock(State.duration)}`:'';
  duration.title=showClock
    ? `29.97 NDF 時碼是影格編號；實際片長 ${fmtClock(State.duration)}。可在上方 FPS 選擇 29.97 (DF) 讓時碼接近實際時間。`
    : '時間軸總長度時碼';
  renderExportRange();
}

/* ============================================================================
   SUB TOOL — 線上上字幕工具  (single-file, vanilla JS)
   區段：
     0. 全域狀態
     1. 工具函式（時間/編碼/檔案）
     2. 字幕格式 解析 / 序列化  (SRT / ASS / Encore / TXT)
     3. 媒體引擎（影片 + Web Audio 多音軌混音 + ffmpeg.wasm）
     4. 波形
     5. 時間軸 渲染 / 互動
     6. 字幕列表
     7. 鍵盤 (I/O 上字幕)
     8. 專案 存/讀 (.subtool)
     9. UI 接線 / 初始化
   ============================================================================ */

/* ===== 0. 全域狀態 ===================================================== */







/* 工具/時間/格式 已拆分至 util.js / time.js / formats.js */





/* ===== 9. UI 接線 / 渲染 / 初始化 ==================================== */
let syncPresetDraft = () => {};
function renderAll(){ syncPresetDraft(); renderSubList(); renderCueBlocks(); renderVideoSub(); updateTlSel(); renderExportRange(); refreshMpvSubs(); }
/* render:trackStyle 的訂閱在上面（第 78 行附近），這裡曾經【又註冊一次】。
   events.js 的 on() 是 push、不去重，所以每次 emit 都會把整個樣式面板
   （含 preset 的 <optgroup> DOM）重建兩遍——選取一變更就發生，完全無徵兆。
   訂閱只留一處；重複訂閱由 tests/eventBusContract.test.js 擋住。 */
on('render:styleSummaries', () => { if(typeof refreshStyleSummaries === 'function') refreshStyleSummaries(); });
/* mpv 嵌入模式：字幕改由 mpv/libass 渲染（DOM 疊層被覆蓋）。cue 變動時重建 .ass 餵給 mpv（防抖） */
function styleChanged(){
  if(State.presetEdit){
    renderVideoSub(); refreshMpvSubs(false, true); StylePanelController.renderTrackStyle();
    return;
  }
  renderVideoSub(); refreshMpvSubs(); StylePanelController.renderTrackStyle(); renderCueBlocks(); refreshStyleSummaries();
}

/* 在預覽窗裡直接擺放【單一句】字幕（v4.30）：拖字幕＝移動、拖頂端把手＝旋轉（Shift 吸附 15°，Alt 直接旋轉）。
   ── 寫的是【該句的逐句覆蓋】(cue.style.posX/posY/angle)，不動軌道樣式：拖哪一句就只有那句跑，
      其餘不受影響（列表標 ✱ 自訂）。整軌的標準位置仍用面板的 X／Y。
   ── 換算基準是畫面實際顯示區 _stageRect()（非 videoWrap）：不同比例的片拖起來才等效。
   ── 旋轉支點取【錨點】而非方塊中心，與 ASS 的 \frz 繞 \org(=\pos) 同構（見 substyle.originOf）。 */
// subtitle dragging logic lives in timeline-interaction-engine.js createPreviewDrag()
_videoSub?.addEventListener('contextmenu', e => {
  const subEl = e.target.closest('.vsub-track');
  if(!subEl) return;
  e.preventDefault();
  e.stopPropagation();
  const cid = subEl.dataset.cue;
  const cue = State.cues.find(item => item.id === cid);
  const track = State.tracks[cue?.track || 0];
  const preset = State.presetEdit, draft = preset?.draft;
  const ownsWorkspace = Project.captureWorkspaceOwnership();
  const alignPreview = (patch, label) => {
    if (!ownsWorkspace() || State.presetEdit !== preset
      || (preset ? preset.draft !== draft
        : !cue || State.cues.find(item => item.id === cid) !== cue || State.tracks[cue.track || 0] !== track)) {
      showToast('字幕或樣式草稿已變更，請重新開啟右鍵選單');
      return;
    }
    const changed = preset ? Object.assign(draft, patch) : applyCueStylePatch(cue, patch);
    if (changed) { styleChanged(); recordHistory(preset ? label : label + cueSuffix(cue)); }
  };

  const items = [
    { heading: true, label: menuLabel('subtitles', '字幕對齊') },
    { label: menuLabel('align-center-h', '水平置中'), act:()=>alignPreview({ posX:50, align:'center' }, '字幕水平置中') },
    { label: menuLabel('align-center-v', '垂直置中'), act:()=>alignPreview({ posY:50, valign:'middle' }, '字幕垂直置中') },
  ];
  
  showCtx(e.clientX, e.clientY, items);
});
_videoWrap?.addEventListener('pointermove', e => { if(!previewDrag.subtitleDrag()) _setSubtitleHover(e.target.closest?.('.vsub-track.drag')||null); });
_videoWrap?.addEventListener('pointerleave', () => { if(!previewDrag.subtitleDrag()) _setSubtitleHover(null); });

function onDurationKnown(){
  renderProjectCanvasButton();
  renderDurationReadout();
  $('seekBar').max=Math.max(1,Math.round(State.duration*1000));
  renderSeekBar($('seekBar'), Media.displayTime());
  $('stMedia').textContent=State.mediaName?(State.mediaName+(State.mediaSize?(' · '+(State.mediaSize/1e6).toFixed(1)+'MB'):'')):'';
  const vw=viewportW();
  if(vw && State.duration>0){
    const minPps = (vw-40)/State.duration;
    $('zoomBar').min = Math.min(10, minPps).toFixed(3);
  }
  if(_firstLoad && State.duration>0){
    setFirstLoad(false);
    if(!State._explicitZoomRestored) zoomFitVideo();
    State._explicitZoomRestored=false;
  }
  else if(State.pxPerSec*State.duration < vw) zoomFitVideo();
  else drawTimeline();
}
function ensurePlayheadVisible(){
  const t=Media.displayTime();
  const vw=viewportW();
  if(!vw) return;
  const x=timeToX(t);
  if(x<40 || x>vw-40){
    const newLeft=Math.max(0, t*State.pxPerSec - vw*0.3);
    const previousLeft=tlScroll.scrollLeft, previousStart=State.viewStart;
    if(newLeft!==previousLeft) tlScroll.scrollLeft=newLeft;
    const actualLeft=tlScroll.scrollLeft; // browser may clamp either end
    State.viewStart=actualLeft/State.pxPerSec;
    // A playhead near a scroll limit still moves, but its viewport may not.
    // Keep stale-state correction without rebuilding every timeline frame.
    if(actualLeft===previousLeft && State.viewStart===previousStart) return;
    drawRuler(); drawWave(); renderCueBlocks(); updatePlayhead(); // sync immediately; don't wait for passive scroll event
  }
}

/* 影片事件 */
video.addEventListener('timeupdate',()=>{
  // FPS-SYNC（詳見 FPS_時碼一致性.md）：tcCur/seekBar/播放點都以 displayTime() 為唯一來源
  let t = Media.displayTime();
  renderCurrentTimecode(t);
  renderSeekBar($('seekBar'), t);
  renderTimecodeWatermark(t);
  if(!Media.playing) updatePlayhead();
});
window._ensurePlayheadVisible = ensurePlayheadVisible;
window._markActiveRow = markActiveRow;

function markActiveRow(id){
  sublist.querySelectorAll('.sub-row.active').forEach(r=>r.classList.remove('active'));
  if (State.subMode) return;
  
  const row=subtitleRow(id);
  if(row){
    row.classList.add('active');
    row.scrollIntoView({block:'nearest'});
  }
}
video.addEventListener('play',()=>{
  Media.playing=true;
  $('playBtn').textContent='⏸';
  wakeAppTicker();
  // 播放中不要取消目前選擇的字幕
});
video.addEventListener('pause',()=>{
  $('playBtn').textContent='▶';
  const t=Media.displayTime();
  renderCurrentTimecode(t);
  renderSeekBar($('seekBar'), t);
  renderTimecodeWatermark(t);
  updatePlayhead();
});
video.addEventListener('seeked',()=>{updatePlayhead();renderVideoSub();updateNoteActive(Media.displayTime());wakeAppTicker();});
window.addEventListener('mpv:seeked',e=>{updatePlayhead();renderVideoSub();updateNoteActive(e.detail);wakeAppTicker();});
video.addEventListener('ended',()=>{
  // 間隙與純音訊的時間軸由虛擬時鐘驅動，舊影片晚到的 ended 不得停掉外音。
  // 真正發生在 presentation 等待中的 ended 仍交給 session 裁定並取消該工作。
  if(!Media.playbackTransitionPending()&&(Media.inGap()||Media.audioOnlyTimeline())) return;
  if(Media.seqContinueAtEnd()) return;
  Media.observePlayerPlaybackState(false,{source:'html5',reason:'ended'});
}); // 兩種 presenter 的實際結束都回到 presentation session

/* 影片視窗與時間碼 滾輪逐格播放 */
['videoWrap', 'tcCur'].forEach(id => {
  $(id)?.addEventListener('wheel', e => {
    e.preventDefault();
    const frames = e.deltaY > 0 ? 1 : -1;
    nudge(frames / getExactFps(State.fps || 30));
  }, {passive: false});
});

/* seek bar */
$('seekBar').addEventListener('input',e=>{ renderSeekBar(e.target); const t=(+e.target.value)/1000; requestPointerSeek(t); updateNoteActive(t); });
// rateSel removed from UI — speed controlled via JKL keys
$('fpsSel').addEventListener('change',e=>{
  const prev=State.fps,prevDf=State.dropFrame;
  const requested=e.target.value;
  const nextFps=snapFps(parseFloat(requested)||24),nextDf=requested.endsWith('df');
  if(nextFps!==prev || nextDf!==prevDf){
    const owns=Project.captureWorkspaceOwnership();
    History.cancelPreviewsForTargets([...State.cues]);
    if(!owns() || State.fps!==prev || State.dropFrame!==prevDf) return;
  }
  setFps(requested);
  snapAllCuesToFrames();
  State.notes.forEach(n => {
    n.time = snapTimeToFrame(n.time, State.fps, State.dropFrame);
  });
  renderAll();
  renderNotes();
  Media.seek(Media.displayTime());
  drawTimeline();
  recordHistory(`切換 FPS ${prevDf?prev+'df':prev}→${State.fps+(State.dropFrame?'df':'')}`);
  e.target.blur();
});
$('zoomBar').addEventListener('input',e=>setZoom(+e.target.value));
$('waveGainSel')?.addEventListener('change',e=>setWaveGain(e.target.value));
$('waveGainCtrl')?.addEventListener('wheel',e=>{
  e.preventDefault();
  stepWaveGain(e.deltaY < 0 ? 1 : -1);
},{passive:false});




// A4：純關閉面板的 case 改用資料表，消除重複的 classList.remove('show')+_syncMpvPanel()
/* 指令表住在 commands.js —— 82 個 case 的 switch 攤成一張可列舉的表之後，
   tests/commands.test.js 才有辦法回答「index.html 上這顆按鈕真的有實作嗎」。
   指令的 production actions 由 commands.js 直接組裝；app.js 只保留事件入口。 */
const Commands = createCommands();
function doAction(act, force = false){ return Commands.run(act, { force }); }
const WINDOW_CONTROLS='.modal, #settingsModal, .float-panel, .search-dialog';

let _repTimer=null, _repInterval=null, _repFired=false;
const REP_ACTS=['back1','frame-back','frame-fwd','fwd1'];
document.addEventListener('mousedown',e=>{
  if(e.button!==0)return;
  const b=e.target.closest('[data-act]');
  if(b && REP_ACTS.includes(b.dataset.act)){
    _repFired=false;
    _repTimer=setTimeout(()=>{
      _repInterval=setInterval(()=>{ doAction(b.dataset.act); _repFired=true; }, 100);
    }, 400);
  }
});
const stopRep=()=>{ clearTimeout(_repTimer); clearInterval(_repInterval); };
document.addEventListener('mouseup', stopRep);
document.addEventListener('mouseout', e=>{ if(e.target.closest&&e.target.closest('[data-act]'))stopRep(); });

document.addEventListener('click',e=>{
  const b=e.target.closest('[data-act]');
  if(b){
    if(_repFired && REP_ACTS.includes(b.dataset.act)){ _repFired=false; return; }
    doAction(b.dataset.act);
  }
  // 關閉下拉選單
  closeMenus(e.target);
});
document.querySelectorAll('.menu>button').forEach(btn=>{
  btn.addEventListener('click',e=>{
    e.stopPropagation();
    const m=btn.parentElement;
    if(m.classList.contains('open')) closeMenus();
    else openMenu(m);
  });
});
// 選單項目點擊後關閉
document.querySelectorAll('.menu .items button').forEach(b=>b.addEventListener('click',()=>closeMenus()));


/* ===== 字幕列表：軌道切換下拉 + 樣式面板 ===== */
function renderListTrackSel(){
  const sel=$('listTrackSel'); if(!sel)return;
  const activeTracks = State.trackCount > 0 ? State.tracks.slice(0, State.trackCount) : State.tracks;
  const allowedIndices = visibleSubtitleTrackIndicesInTab(activeTracks, State.timelineLangTab);
  const allowedSet = new Set(allowedIndices);
  sel.disabled = allowedIndices.length === 0;
  if(sel.disabled){
    sel.innerHTML = State.tracks.length === 0
      ? '<option value="">尚無字幕軌</option>'
      : '<option value="">無字幕軌</option>';
  }else{
    const prev = allowedSet.has(State.listTrack)
      ? State.listTrack
      : clamp(allowedIndices[0], 0, State.tracks.length - 1);
    State.listTrack = prev;
    if(shouldShowTimelineSubtitleGroups(activeTracks)){
      const { groups, ungrouped } = buildSubtitleGroups(activeTracks);
      const parts=[];
      for(const grp of groups){
        const visMembers = grp.trackIndices.filter(i => allowedSet.has(i));
        if(!visMembers.length) continue;
        const label=`${grp.name}（${visMembers.length} 軌${grp.metaLabel?` · ${grp.metaLabel}`:''}）`;
        const opts=visMembers.map(i=>{
          const t=State.tracks[i];
          return `<option value="${i}">${escapeHTML(t?.name||`軌道 ${i+1}`)}</option>`;
        }).join('');
        parts.push(`<optgroup label="${escapeHTML(label)}">${opts}</optgroup>`);
      }
      const visUngrouped = ungrouped.filter(({trackIndex:i}) => allowedSet.has(i));
      if(visUngrouped.length){
        const opts=visUngrouped.map(({trackIndex:i,track:t})=>{
          const lang=t?.language?subtitleLanguageLabel(t.language):'';
          return `<option value="${i}">${escapeHTML(t?.name||`軌道 ${i+1}`)}${lang?` [${escapeHTML(lang)}]`:''}</option>`;
        }).join('');
        parts.push(parts.length ? `<optgroup label="其他字幕軌">${opts}</optgroup>` : opts);
      }
      sel.innerHTML=parts.join('');
    }else{
      sel.innerHTML=allowedIndices.map(i=>{
        const t=State.tracks[i];
        const lang=t?.language?subtitleLanguageLabel(t.language):'';
        return `<option value="${i}">${escapeHTML(t?.name||`軌道 ${i+1}`)}${lang?` [${escapeHTML(lang)}]`:''}</option>`;
      }).join('');
    }
    sel.value=String(prev);
  }
  StylePanelController.renderTrackStyle();
  updateSearchCount();
}
/* 「編輯常用樣式」模式（v4.34.0）。
   做法：暫借目前軌道當草稿——把該常用樣式套上去，使用者就能用原本那套面板控制項邊調邊
   看即時預覽（三路照常運作，不必為編輯模式另做一份 UI）。按「完成」才寫回 preset。
   entry: { name, before, trackIdx, targets:{tracks:[i], cues:[cue]} }
   targets ＝【進入編輯前】就已符合舊樣式的軌與句，完成時一起改成新樣式（＝使用者說的
   「改完所有套用這個名字的也跟著變」）。名稱比對本來就是「樣式完全相符」，判準見
   substyle.js styleMatchesPreset()——所以這裡也只能用相符來判定，沒有存名稱的欄位。 */

/* 樣式面板的編輯對象（v4.31）：【選取中的那一句】；沒選任何句子時才退回整軌。
   ── 使用者要的是「改樣式只影響這一句，要套到全部才按『全軌統一』」。 */
/* 面板要改的對象。
   cues＝【本軌所有被選取的句子】——多選時樣式要全部一起改（v4.34.0 前只改到 selectedId
   那一句，使用者多選了三句卻只有第一句變）；cue＝其中第一句，只作為面板顯示的代表值。
   完全沒選任何句子時 cues 為空陣列 ＝ 改的是整軌。 */




/* ===== 時間軸：雙擊字幕區塊內嵌編輯文字 ===== */


function handleCheckInputKeydown(e) {
  if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.blur();
    return;
  }
  e.stopPropagation();
}

/* ===== UI 接線（區塊切換 / 樣式 / 分隔線 / 捲動同步 / 雙擊） ===== */
function initUI(){
  // 搜尋 → 字幕選取是 UI 接線；待模組初始化完成後再註冊，避免循環載入時回寫 TDZ。
  setSelectCueHandler(selectCue);
  // 軌道切換下拉（滑鼠選單與 Tab 循環切軌共用同一入口）
  const selectListSubtitleTrack = trackIndex => {
    const idx = Number(trackIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= State.tracks.length) return;
    focusTrackKind('sub', idx);
    const sel = $('listTrackSel');
    if (sel && sel.value !== String(idx)) sel.value = String(idx);
    deselect('sub');
    const stSel = $('stSel'); if (stSel) stSel.textContent = '';
    const jump = $('subJumpInput'); if (jump) { jump.value = ''; jump.classList.remove('out-of-range'); }
    searchUpdate();
    renderSubList();
    StylePanelController.renderTrackStyle();
    refreshSelectionUI();
    refreshTrackGutterActive();
    emit('subtitle:trackChanged', { trackIndex: State.listTrack });
  };
  $('listTrackSel').addEventListener('change', e => selectListSubtitleTrack(+e.target.value));
  on('subtitle:selectTrack', ({ trackIndex } = {}) => selectListSubtitleTrack(trackIndex));
  bindSubtitleJumpInput($('subJumpInput'));
  const sf = $('subStyleFilter');
  if (sf) {
    sf.addEventListener('change', () => { deselect('sub'); $('stSel').textContent=''; renderSubList(); refreshSelectionUI({preventScroll:true}); });
  }
  const waveGlobalSrcSel=$('waveGlobalSrcSel');
  if(waveGlobalSrcSel) waveGlobalSrcSel.addEventListener('change',e=>{ Media.switchSource(e.target.value==='__all__'?null:e.target.value); renderMixer(); e.target.blur(); });

  /* 唯一的樣式寫入點（v4.31）：有選取字幕 → 寫該句的逐句覆蓋；沒選 → 寫整軌。
     ── 面板九個控件本來各自 `State.tracks[i][k]=v`，等於「改樣式一律套全軌」。 */
    StylePanelController.bindStylePanelEvents({ renderAll, renderVideoSub, refreshMpvSubs, drawTimeline, refreshStyleSummaries, initPresetLibrary: () => { syncPresetDraft = initPresetLibrary({ styleChanged }); }, styleChanged });
  ;
  // 字幕檢查：字數上限輸入
  $('cpLenInput').addEventListener('input',renderCheckPanel);
  $('cpLenInput').addEventListener('keydown',handleCheckInputKeydown);
  // 全域數值輸入框滾輪微調：每個欄位遵守自己的 step（行距＝0.1、字距＝0.5）。
  bindNumberInputWheel(document);
  // 字幕檢查：包含文字與 CPS 語速上限輸入
  $('cpContainsInput').addEventListener('input',renderCheckPanel);
  $('cpContainsInput').addEventListener('keydown',handleCheckInputKeydown);
  $('cpCpsInput')?.addEventListener('input',renderCheckPanel);
  $('cpCpsInput')?.addEventListener('keydown',handleCheckInputKeydown);
  // 搜尋浮動視窗
  const searchInput=$('searchInput');
  searchInput.addEventListener('input',event=>{if(!event.isComposing)searchUpdate(searchInput.value);});
  searchInput.addEventListener('compositionend',()=>searchUpdate(searchInput.value));
  searchInput.addEventListener('keydown',e=>{
    if(e.key==='Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing && e.keyCode!==229){
      e.preventDefault();e.stopPropagation();if(!e.repeat)searchNav(-1);
    }
  });
  $('replaceInput')?.addEventListener('keydown',e=>{
    if(e.key==='Enter' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !e.isComposing && e.keyCode!==229){
      e.preventDefault();e.stopPropagation();
      if(!e.repeat) doAction('replace-one');
    }
  });
  $('searchDialog').addEventListener('keydown',e=>{
    if(e.isComposing||e.keyCode===229||e.key!=='Escape')return;
    e.preventDefault();e.stopPropagation();doAction('search-clear');doAction('search-close');
  },{capture:true});
  const searchPanel=$('searchDialog'), searchHead=$('searchDialogHead');
  if(searchPanel&&searchHead) bindOverlayDrag(searchPanel,searchHead);
  // 軌道區垂直捲動：時間軸 <-> 左欄 同步
  let _sync=false; const gt=$('tlGutterTracks');
  tlTracks.addEventListener('scroll',()=>{ if(_sync)return; _sync=true; gt.scrollTop=tlTracks.scrollTop; _sync=false; },{passive:true});
  gt.addEventListener('scroll',()=>{ if(_sync)return; _sync=true; tlTracks.scrollTop=gt.scrollTop; _sync=false; },{passive:true});
  // 維護預覽狀態列右側選取徽章（#stSel）的單選／多選／未選取樣式與完整提示文字
  const stSel = $('stSel');
  if(stSel) {
    const updateSelBadge = () => {
      const txt = stSel.textContent;
      stSel.title = txt || '未選取';
      if(!txt || txt === '未選取') {
        if(stSel.className !== 'sel-none') stSel.className = 'sel-none';
        if(txt !== '未選取') stSel.textContent = '未選取';
      } else {
        const isSingle = /已選(取)?\s*1\s*[句條]/.test(txt) ||
                         txt.startsWith('已選圖片') ||
                         txt.startsWith('已選音訊') ||
                         txt.startsWith('已選影片段') ||
                         txt.startsWith('已切換至');
        const nextClass = isSingle ? 'sel-one' : 'sel-multi';
        if(stSel.className !== nextClass) stSel.className = nextClass;
      }
    };
    new MutationObserver(updateSelBadge).observe(stSel, { childList: true, characterData: true, subtree: true });
    updateSelBadge();
  }
  // 區塊分隔線：拖曳調整 字幕列表寬度 / 時間軸高度
  const _LAYOUT_KEY='sub_layout_v2';
  const saveLayout=()=>{
    const gt=$('tlGutter');
    localStorage.setItem(_LAYOUT_KEY,JSON.stringify({
      rw:$('rightPanel').style.width||'',
      th:$('timelinePanel').style.height||'',
      gw:gt?gt.style.width||'':'',
      tc:!!$('tlToolbarOptions')?.hidden
    }));
  };
  const loadLayout=()=>{
    try{
      const d=JSON.parse(localStorage.getItem(_LAYOUT_KEY)||'{}');
      if(d.rw) $('rightPanel').style.width=d.rw;
      if(d.th) $('timelinePanel').style.height=d.th;
      const gt=$('tlGutter'); if(d.gw&&gt) gt.style.width=d.gw;
      setTimelineToolbarCollapsed({ button:$('tlToolbarToggle'), options:$('tlToolbarOptions') }, d.tc===true);
    }catch(_){}
  };
  const dragSplit=(handle,onMove)=>{
    let activeId=null;
    const stop=()=>{
      if(activeId===null) return;
      if(handle.hasPointerCapture?.(activeId)) handle.releasePointerCapture(activeId);
      activeId=null;
      handle.classList.remove('dragging');
      viewportLayoutSync?.flush({ timeline:true, video:true });
      saveLayout();
    };
    handle.addEventListener('pointerdown',e=>{
      if(e.button!==0 || e.isPrimary===false) return;
      e.preventDefault();
      activeId=e.pointerId;
      handle.setPointerCapture?.(e.pointerId);
      handle.classList.add('dragging');
    });
    handle.addEventListener('pointermove',e=>{
      if(e.pointerId!==activeId) return;
      onMove(e);
    });
    handle.addEventListener('pointerup',e=>{ if(e.pointerId===activeId) stop(); });
    handle.addEventListener('pointercancel',e=>{ if(e.pointerId===activeId) stop(); });
    handle.addEventListener('lostpointercapture',stop);
  };
  const right=$('rightPanel'), tl=$('timelinePanel');
  dragSplit($('splitV'),ev=>{
    right.style.width=clamp(window.innerWidth-ev.clientX-3,260,Math.max(260,window.innerWidth-360))+'px';
    viewportLayoutSync?.schedule({ timeline:true, video:true });
  });
  dragSplit($('splitH'),ev=>{
    const r=tl.getBoundingClientRect();
    tl.style.height=clamp(r.bottom-ev.clientY,140,Math.max(140,window.innerHeight-140))+'px';
    viewportLayoutSync?.schedule({ timeline:true, video:true });
  });
  $('splitH')?.addEventListener('dblclick',()=>{
    const maxH=Math.max(140,window.innerHeight-140);
    const def=clamp(Math.round(window.innerHeight*0.36),220,Math.min(360,maxH));
    const tall=clamp(Math.round(window.innerHeight*0.62),140,maxH);
    const cur=tl.getBoundingClientRect().height;
    tl.style.height=(tall-def>=24 && Math.abs(cur-tall)<24 ? def : tall)+'px';
    viewportLayoutSync?.flush({ timeline:true, video:true });
    saveLayout();
  });
  // 軌道欄寬度調整
  { const sp=$('tlGutterSplitter'), gt=$('tlGutter');
    if(sp&&gt){ let sx=0,sw=0,activeId=null;
      const stop=()=>{
        if(activeId===null) return;
        if(sp.hasPointerCapture?.(activeId)) sp.releasePointerCapture(activeId);
        activeId=null;
        sp.classList.remove('dragging');
        viewportLayoutSync?.flush({ timeline:true });
        saveLayout();
      };
      sp.addEventListener('pointerdown',e=>{
        if(e.button!==0 || e.isPrimary===false) return;
        e.preventDefault(); sx=e.clientX; sw=gt.offsetWidth; activeId=e.pointerId;
        sp.setPointerCapture?.(e.pointerId);
        sp.classList.add('dragging');
      });
      sp.addEventListener('pointermove',e=>{
        if(e.pointerId!==activeId) return;
        gt.style.width=clamp(sw+(e.clientX-sx),184,360)+'px';
        viewportLayoutSync?.schedule({ timeline:true });
      });
      sp.addEventListener('pointerup',e=>{ if(e.pointerId===activeId) stop(); });
      sp.addEventListener('pointercancel',e=>{ if(e.pointerId===activeId) stop(); });
      sp.addEventListener('lostpointercapture',stop);
    }
  }
  $('tlToolbarToggle')?.addEventListener('click',()=>{
    toggleTimelineToolbar({ button:$('tlToolbarToggle'), options:$('tlToolbarOptions') });
    viewportLayoutSync?.schedule({ timeline:true, video:true });
    saveLayout();
  });
  loadLayout();
  renderListTrackSel();
  // 點擊時間軸時解除輸入框焦點
  $('timelinePanel').addEventListener('mousedown',()=>{ const ae=document.activeElement; if(ae&&(ae.tagName==='INPUT'||ae.tagName==='SELECT'))ae.blur(); },{capture:true});

}



function focusNoteInPanel(n, { open = false } = {}){
  if(!n) return;
  const panel=$('notesPanel');
  if(open) panel?.classList.add('show');
  const targetCat=normalizeNoteCategory(n.category);
  const curFilter=getNoteCategoryFilter();
  if(curFilter!=='all' && curFilter!==targetCat){
    setNoteCategoryFilter(targetCat);
  }
  setNoteActive(n.id);
  renderNotes();
  if(panel?.classList.contains('show')){
    setTimeout(()=>{
      $('notesList')?.querySelector(`[data-id="${n.id}"]`)?.scrollIntoView({block:'nearest'});
    },30);
  }
}
/* ===== 播放時間數字：雙擊輸入 / 右鍵複製 ===== */
function startTimeEdit(){
  const span=$('tcCur'); if(span.querySelector('input'))return;
  const old=span.textContent;
  const inp=document.createElement('input'); inp.className='tc-edit'; inp.value=''; inp.placeholder=old;
  span.textContent=''; span.appendChild(inp); inp.focus();
  setupTimecodeInput(inp,{allowSign:true});
  let done=false;
  const fin=(commit)=>{ if(done)return; done=true; inp.remove(); renderCurrentTimecode(Media.displayTime());
    if(commit){
      const raw=inp.value.trim(); let t=null;
      const isSigned=raw.startsWith('+')||raw.startsWith('-');
      const targetRaw=isSigned?raw.slice(1):raw;
      const check=inspectTimecodeInput(targetRaw);
      if(isSigned){
        const sign=raw.startsWith('-')?-1:1;
        if(check.ok){ t=Media.displayTime()+sign*check.seconds;
          if(t<0){ showToast('時間不能早於 00:00:00:00'); return; } }
        else if(check.reason==='range'){ showToast(check.message); return; }
      } else {
        if(check.ok) t=check.seconds;
        else if(check.reason==='range'){ showToast(check.message); return; }
      }
      if(t==null){ /* 空：不變 */ }
      else if(t>State.duration+1e-6){ showToast('超過片長'); }
      else { Media.seek(t); updatePlayhead(); ensurePlayheadVisible(); } } };
  inp.addEventListener('tcpaste',e=>{ if(e.detail?.structuredClock) fin(true); });
  inp.addEventListener('tcpasteerror',e=>{ if(e.detail?.reason==='range'&&e.detail?.message) showToast(e.detail.message); });
  inp.addEventListener('keydown',e=>{ e.stopPropagation(); if(e.key==='Enter'){e.preventDefault();fin(true);} else if(e.key==='Escape'){e.preventDefault();fin(false);} });
  inp.addEventListener('blur',()=>fin(true));
}
function initExtras(){
  // 調整面板：分頁切換
  document.querySelectorAll('.shift-tab').forEach(tab=>{
    tab.addEventListener('click',e=>{
      e.stopPropagation();
      document.querySelectorAll('.shift-tab').forEach(t=>{
        t.classList.toggle('active',t===tab);
        t.setAttribute('aria-pressed',String(t===tab));
      });
      const mode=tab.dataset.tab;
      if($('shiftPageTc')) $('shiftPageTc').style.display=mode==='tc'?'':'none';
      if($('shiftPageDur')) $('shiftPageDur').style.display=mode==='dur'?'':'none';
    });
  });
  // 調整持續時間：增減時長 vs 百分比 切換
  $('durAdjMode')?.addEventListener('change',()=>{
    const isTc=$('durAdjMode').value==='tc';
    $('durAdjTcRow').style.display=isTc?'':'none';
    if($('shiftDurHint')) $('shiftDurHint').style.display=isTc?'':'none';
    $('durAdjPctRow').style.display=isTc?'none':'';
  });
  // 調整時間碼輸入框：即時提示目前專案 FPS 上限與超界錯誤，切換 FPS 時同步收斂
  const shiftTcPairs = [
    { inputId: 'tcShiftInput', hintId: 'shiftTcHint' },
    { inputId: 'durAdjTcInput', hintId: 'shiftDurHint' },
  ];
  const defaultShiftHint = () => {
    const fps = State.fps || 24;
    const fpsR = timecodeNominalFps(fps);
    const sep = encoreParts(0, fps, State.dropFrame).df ? ';' : ':';
    const fpsLabel = Number.isInteger(fps) ? String(fps) : String(fps);
    return `${fpsLabel} fps · 上限 59:59:59${sep}${String(fpsR - 1).padStart(2, '0')}`;
  };
  const setShiftHint = (hintEl, detail) => {
    if (!hintEl) return;
    if (detail && !detail.ok && detail.reason === 'range' && detail.message) {
      hintEl.textContent = detail.message;
      hintEl.classList.add('is-error');
    } else {
      hintEl.textContent = defaultShiftHint();
      hintEl.classList.remove('is-error');
    }
  };
  const formatTcInput = (el, hintEl, { toastOnInvalid = false } = {}) => {
    if (!el) return;
    const raw = el.value.trim();
    if (!raw) { setShiftHint(hintEl, null); return; }
    const check = inspectTimecodeInput(raw);
    if (check.ok) {
      el.value = secToEncore(check.seconds, State.fps, State.dropFrame);
      el.dispatchEvent(new Event('tc-revalidate'));
    } else if (check.reason === 'range') {
      el.setAttribute('aria-invalid', 'true');
      el.dataset.tcError = check.message;
      setShiftHint(hintEl, check);
      if (toastOnInvalid) showToast(check.message);
    }
  };
  syncShiftTcInputsForFps = () => {
    for (const { inputId, hintId } of shiftTcPairs) {
      const el = $(inputId);
      const hintEl = $(hintId);
      if (el) {
        el.value = clampTimecodeToProjectFps(el.value);
        el.dispatchEvent(new Event('tc-revalidate'));
      } else {
        setShiftHint(hintEl, null);
      }
    }
  };
  shiftTcPairs.forEach(({ inputId, hintId }) => {
    const el = $(inputId);
    const hintEl = $(hintId);
    if (el) {
      el.addEventListener('tcvalidation', e => setShiftHint(hintEl, e.detail));
      el.addEventListener('tcclamped', e => {
        if (!hintEl || !e.detail) return;
        const maxStr = String(e.detail.maxVal).padStart(2, '0');
        hintEl.textContent = e.detail.field === 'ff'
          ? `格數已限制為目前 ${State.fps || 24} fps 上限（${maxStr}）`
          : `時分秒已限制為上限（${maxStr}）`;
        hintEl.classList.remove('is-error');
      });
      el.addEventListener('blur', () => formatTcInput(el, hintEl));
      setupTimecodeInput(el);
      el.addEventListener('keydown', e => {
        if(e.isComposing||e.keyCode===229){e.stopPropagation();return;}
        if(e.key==='Escape')return;
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); formatTcInput(el, hintEl, { toastOnInvalid: true }); }
      });
    }
    setShiftHint(hintEl, null);
  });
  $('durAdjMode')?.addEventListener('keydown',e=>{if(e.key!=='Escape'||e.isComposing||e.keyCode===229)e.stopPropagation();});
  $('waveSrcSel')?.addEventListener('change',e=>{ Wave.selectSource(+e.target.value); e.target.blur(); });
  $('tcCur').addEventListener('dblclick',e=>{ e.preventDefault(); startTimeEdit(); });
  $('tcCur').addEventListener('contextmenu',e=>{ e.preventDefault();
    try{ navigator.clipboard.writeText(secToEncore(Media.displayTime(),State.fps,State.dropFrame)); showToast('已複製時間碼'); }catch(err){} });
  document.querySelectorAll('.float-panel').forEach(panel=>{
    const head=panel.querySelector('.fp-head');
    if(head){
      if(panel.id==='mixerPanel'){
        bindOverlayDrag(panel,head,keepPanelInViewport,{
          onDragOut:({ screenX, screenY, offsetX, offsetY })=>{
            if(!IS_DESKTOP || !DESK?.openMixerWindow) return false;
            return detachMixerWindow({
              x: Number.isFinite(screenX) ? Math.round(screenX - (Number(offsetX) || 0)) : undefined,
              y: Number.isFinite(screenY) ? Math.round(screenY - (Number(offsetY) || 0)) : undefined,
            });
          },
        });
      }else{
        bindOverlayDrag(panel,head);
      }
    }
    if(panel.id==='checkPanel'){
      bindOverlayResize(panel,{minWidth:340,minHeight:200,storageKey:'subtool_panel_size_checkPanel'});
    }else if(panel.id==='mixerPanel'){
      bindOverlayResize(panel,{minWidth:360,minHeight:320,storageKey:'subtool_panel_size_mixerPanel'});
    }else if(panel.id==='historyPanel'){
      bindOverlayResize(panel,{minWidth:280,minHeight:220,storageKey:'subtool_panel_size_historyPanel'});
    }else if(panel.id==='notesPanel'){
      bindOverlayResize(panel,{minWidth:320,minHeight:240,storageKey:'subtool_panel_size_notesPanel'});
    }
    panel.addEventListener('keydown',e=>{
      if(e.key!=='Escape'||e.isComposing||e.keyCode===229)return;
      e.preventDefault();
      e.stopPropagation();
      panel.querySelector('.fp-close')?.click();
    });
  });
}

/* resize：即時同步視窗縮放、分隔線拖曳、工具列折行與全螢幕切換 */
const viewportLayoutSync = createViewportLayoutSync({
  videoWrap: _videoWrap,
  timelineScroll: tlScroll,
  onVideoResize: () => { renderVideoSub(); _syncMpvPanel(); },
  onTimelineResize: () => drawTimeline(),
  onWindowResize: () => {
    document.querySelectorAll('.float-panel.show, #searchDialog').forEach(panel => keepPanelInViewport(panel));
  },
});

/* 下拉選單、核取方塊、滑桿與色票變更後立刻交回焦點，避免鎖定控制項。 */
document.addEventListener('change',(e)=>{
  const t=e.target;
  if(t.tagName==='SELECT' || (t.tagName==='INPUT' && (t.type==='checkbox' || t.type==='radio' || t.type==='range' || t.type==='color'))){
    setTimeout(()=>{
      if(document.activeElement!==t) return;
      const scope=t.closest?.('[role="dialog"], dialog, [data-enter-scope], .float-panel');
      if(scope?.hasAttribute('tabindex')) scope.focus({preventScroll:true});
      else t.blur();
    },0);
    return;
  }
  if(t.closest?.(WINDOW_CONTROLS)) return;
  if(t.tagName==='INPUT' && t.type==='number'){
    setTimeout(()=>t.blur(),0);
  }
});

/* 初始化 */
function applyAriaLabels(){
  // X1：純圖示按鈕多半只有 title，報讀器在 button 模式下不穩定念出 title；
  // 啟動時把 title 複製成 aria-label，一次覆蓋整份靜態工具列。
  document.querySelectorAll('button[title]:not([aria-label])').forEach(b=>{
    const t=(b.getAttribute('title')||'').trim();
    if(t) b.setAttribute('aria-label', t);
  });
}

function updateConfigUI() {
  document.querySelectorAll('.auto-select-btn').forEach(btn => {
    btn.textContent = State.autoSelect ? '自動選取' : '不自動選取';
    btn.classList.toggle('on', State.autoSelect);
  });
  document.querySelectorAll('.ow-toggle-btn').forEach(btn => {
    btn.textContent = State.overwriteMode ? '可覆蓋' : '不覆蓋';
    btn.classList.remove('primary');
    btn.classList.toggle('on', State.overwriteMode);
  });
  document.querySelectorAll('.ow-keep-btn').forEach(btn => {
    btn.classList.toggle('inactive-mode', !State.overwriteMode);
    btn.disabled = !State.overwriteMode;
    btn.textContent = State.overwriteKeep ? '保留' : '裁切';
    btn.classList.toggle('keep', State.overwriteKeep);
    btn.classList.toggle('del', !State.overwriteKeep);
  });
  renderPointerSeekControl();
  const rippleBtn = $('clipRippleBtn');
  if (rippleBtn) {
    const on = !!State.clipRippleMove;
    rippleBtn.classList.remove('primary');
    rippleBtn.classList.toggle('on', on);
    rippleBtn.setAttribute('aria-pressed', String(on));
    const lbl = rippleBtn.querySelector('.lbl');
    if (lbl) lbl.textContent = on ? '連鎖移動' : '僅移選取';
  }
  refreshWaveGainUI();
}

let _rafFrame = 0, _rafLastIdx = 0;
let _rafId = null;
let _lastCurTcStr = ''; // 記錄上一影格渲染之時碼字串，確保換格時才寫入 DOM

/**
 * 應用程式核心動畫與狀態監看迴圈（Ticker Loop）。
 * 
 * 【FPS-SYNC 規範與渲染流暢度保證】
 * 1. 播放期間每個動畫幀（約 60fps/120fps）依據權威 Media.displayTime() 計算影格時碼。
 * 2. 採用 _lastCurTcStr 字串值快取：同畫格內零 DOM 寫入，跨畫格瞬間以 0ms 延遲即時更新，
 *    徹底消除過去依賴 HTML5 video timeupdate（每秒僅 4 次）造成的時間碼頓挫跳動感。
 * 3. seekBar 進度條隨播放即時滑動，保持與時間軸播放頭完全同步。
 */
let _rafCallback = null;
let _lastMeterRafAt = 0;
let _lastMetersActive = false;
let _pendingMeterRefresh = false;
function _runAppRaf() {
  _rafId = null;
  if (!_rafCallback) return;
  rafLoop(_rafCallback);
}

function wakeAppTicker() {
  if (_rafId !== null || !_rafCallback) return;
  _rafId = requestAnimationFrame(_runAppRaf);
}

function rafLoop(renderVideoSubCallback) {
  if (Media.playing) {
    Media.seqTick();
    const t = Media.displayTime();
    const tcStr = secToEncore(t, State.fps, State.dropFrame);
    if (tcStr !== _lastCurTcStr) {
      _lastCurTcStr = tcStr;
      renderCurrentTimecode(t);
      renderTimecodeWatermark(t);
    }
    renderSeekBar($('seekBar'), t);
    if (window._ensurePlayheadVisible) window._ensurePlayheadVisible();
    updatePlayhead(t);
    renderVideoSubCallback(true,t);
    if (Wave.live || Wave.liveElementSources.size) { Wave.captureLive(); if ((_rafFrame++ % 6) === 0) emit('media:waveform'); }
    
    const hasTabSub = hasActiveSubtitleTrackInWorkspace(
      State.trackCount > 0 ? State.tracks.slice(0, State.trackCount) : State.tracks,
      State.listTrack || 0,
      State.timelineLangTab,
    );
    const active = hasTabSub
      ? subtitlePreviewIndex.activeAtTime(State.cues,getExactFps(State.fps||25),t,_rafLastIdx,State.listTrack)
      : null;
    const act=active?.cue||null;
    _rafLastIdx=active?.index??-1;
    const activeId=act?.id??null;
    if (activeId !== State.activeId) {
      State.activeId = activeId;
      if (window._markActiveRow) window._markActiveRow(activeId);
    }

    if (State.autoSelect && hasTabSub) {
      const tk = State.listTrack || 0;
      if (act && (act.track || 0) === tk && act.id !== State.selectedId) {
        const editing = hasActiveCueEdit();
        if (!editing) {
          selectCueSingle(act.id, false);
        }
      }
    }

    if (State.notes.length && $('notesPanel').classList.contains('show')) updateNoteActive(t);
    Media.syncAudioDrift();
  }
  try { WCPreview.tick(); } catch (e) {}
  try { Media.applyPreviewFade(); } catch (e) {}
  const now = performance.now();
  const meterInterval = getPerformanceProfile().meterIntervalMs || 33;
  const mixerVisible = isMixerVisible();
  if (now - _lastMeterRafAt >= meterInterval) {
    _lastMeterRafAt = now;
    _pendingMeterRefresh = false;
    _lastMetersActive = !!updateMeters();
  } else if (mixerVisible) {
    _pendingMeterRefresh = true;
  }
  if (Media.playing || WCPreview.needsTick?.() || _lastMetersActive || (_pendingMeterRefresh && mixerVisible)) {
    wakeAppTicker();
  }
}

function startAppTicker(renderVideoSubCallback) {
  _rafCallback = renderVideoSubCallback;
  if (_rafId !== null) {
    cancelAnimationFrame(_rafId);
    _rafId = null;
  }
  wakeAppTicker();
}

async function init(){
  await loadConfig();
  syncPerformanceModeClass();
  previewStatusView.update();
  proxyStatusView.update();
  await loadKeys();
  $('safeFrameBtn')?.classList.toggle('active', !!State.safeFrame); // 安全框開關狀態還原（v4.33）
  $('safeFrameBtn')?.setAttribute('aria-pressed', String(!!State.safeFrame));
  $('timecodeWatermarkBtn')?.classList.toggle('active', !!State.timecodeWatermark);
  $('timecodeWatermarkBtn')?.setAttribute('aria-pressed', String(!!State.timecodeWatermark));
  updateConfigUI();
  State.fps=+$('fpsSel').value||24;
  const brandLogo=$('brandLogo'); if(brandLogo) brandLogo.src=_logoUrl;
  initUI();
  initSceneCutPanel();
  initMediaView(); initExtras(); initRecentProjects(); applyAriaLabels();
  renderAll(); layoutTimeline(); drawTimeline(); startAppTicker(renderVideoSub);
  loadPresets().then(()=>StylePanelController.renderTrackStyle()).catch(()=>{}); // v4.23 常用樣式庫（config 持久化）
  // v4.25.4 字幕字型：啟動先載預設字型，其餘字型清單即時可選、用到時再按需載入 FontFace（省低配備啟動 I/O 與常駐記憶體）
  loadFonts({ eagerOnly: true }).then(fonts=>{
    const sel=$('tsFont'); if(!sel) return;
    const cur=sel.value;
    let html = '';
    if(fonts.length){
      html = fonts.map(f=>`<option value="${escapeHTML(f.name)}">${escapeHTML(f.name)}</option>`).join('');
    } else {
      // 若 font/ 資料夾為空，保留預設選項
      html = '<option>更紗黑體</option><option>台北黑體</option><option>思源黑體</option><option>思源宋體</option><option>粉圓字體</option><option>標楷體</option>';
    }
    sel.innerHTML = html + '<option value="__custom">匯入自訂字型...</option>';
    if(cur && [...sel.options].some(o=>o.value===cur)) sel.value=cur;
    StylePanelController.renderTrackStyle();
  }).catch(()=>{});
  History.reset();
  Project.establishCleanBaseline();
  if(IS_DESKTOP) initDesktop();
  else {
    setStatus('就緒 — 匯入影音或字幕開始','ok');
  }
}
async function initDesktop(){
  const desktopStatus = Promise.resolve().then(() => DESK.status());
  // 啟動開檔的意圖先於引擎等待；Project.open 統一保護等待期間的新修改與較新開檔。
  // reader 仍等狀態初始化完成才讀啟動檔，空啟動不會產生捨棄確認。
  const handleStartupFile = async incoming => {
    if (!incoming) return;
    try {
      await Project.open(async () => {
        const file = await incoming;
        if (!file) return null;
        const opened = typeof file === 'object' && typeof file.path === 'string'
          ? file
          : { path: file, b64: await DESK.readB64(file) };
        if (!opened.b64) throw new Error('無法讀取專案檔內容');
        return opened;
      });
    } catch(e) { console.error(e); setStatus(e?.message || '無法讀取專案檔內容','err'); }
  };
  if (DESK.getStartupFile) {
    void handleStartupFile(desktopStatus.catch(() => {}).then(() => DESK.getStartupFile()));
  }
  if (DESK.onOpenFile) DESK.onOpenFile(file => handleStartupFile(file));
  bindScreenTextIndicator($('screenTextMonitorBtn'), getScreenTextSession(), onScreenTextSessionChange);
  const brand=document.querySelector('.brand');
  if(brand && !brand.querySelector('small')){ const sm=document.createElement('small'); sm.style.cssText='opacity:.55;font-size:11px;margin-left:6px;vertical-align:middle'; sm.textContent='桌面版'; brand.appendChild(sm); }
  document.querySelectorAll('.desktop-only').forEach(el=>{ el.style.display=''; }); // 顯示桌面專屬功能（匯出影片等）
  viewportLayoutSync.schedule({ timeline:true, video:true });
  try{
    const s=await desktopStatus;
    setHardwareInfo(s);
    const eng=$('stEngine');
    const renderEngine = s => {
      if(!eng)return;
      if(s.ffmpeg && s.venc===null){
        eng.textContent='引擎：ffmpeg ✓ · 偵測 GPU 中';
        return;
      }
      const hasGpu = !!(s.venc && s.venc !== 'libx264');
      eng.innerHTML = '引擎：' + (s.ffmpeg
        ? 'ffmpeg ✓' + (hasGpu
            ? ` · <b style="color:var(--green)">GPU ${String(s.venc).replace('h264_','').toUpperCase()}</b>`
            : ' · <span style="color:var(--text-faint)">CPU 編碼</span>')
        : '⚠ 未偵測到 ffmpeg');
      eng.title = s.ffmpeg
        ? (hasGpu
            ? `已偵測到 GPU 編碼器：${s.venc}\n· MP4（H.264）匯出：使用 GPU 編碼\n· ProRes 422 HQ 匯出：CPU 編碼（ffmpeg 無 GPU ProRes 編碼器）\n· 來源解碼：嘗試硬體加速\n匯出完成後，狀態列會顯示本次「實際使用」的編碼器。`
            : '未偵測到 GPU 編碼器，H.264 將以 CPU（libx264）編碼。')
        : '未偵測到 ffmpeg';
    };
    renderEngine(s);
    if(s.ffmpeg && s.venc===null) void DESK.status(true).then(renderEngine).catch(()=>{});
    if(!s.ffmpeg){
      const isMac=s.platform==='darwin';
      openModal('未偵測到 ffmpeg', `<div class="dlg-stack"><p>無法啟動內建 <b>ffmpeg</b>，MXF、Proxy、多音軌與影片匯出暫時停用。</p><p class="dlg-hint">${isMac
        ? '請重新安裝 arm64 版 SUB Tool、以 Homebrew 安裝 ffmpeg，或設定 FFMPEG_PATH。'
        : '請重新安裝 SUB Tool，或將 ffmpeg 加入 PATH／設定 FFMPEG_PATH。'}</p></div>`,
        [{label:'知道了', primary:true, enterDefault:true, act:closeModal}]);
    }
    setStatus(s.ffmpeg ? '就緒（桌面模式）— 可直接讀 MXF 與多音軌' : '桌面模式 — ffmpeg 無法使用',s.ffmpeg?'ok':'err');
  }catch(e){ setStatus('就緒（桌面模式）','ok'); }
  let _visibleExportJobId = null;
  if ($('stStopBtn')) $('stStopBtn').onclick = () => {
    if (DESK.stopExport) DESK.stopExport(_visibleExportJobId);
  };
  if ($('stResumeBtn')) $('stResumeBtn').onclick = () => { if (DESK.queueResume) DESK.queueResume(); };

  let _queueStatus = { waitingCount: 0, missingCount: 0, liveCount: 0, isPaused: false };
  renderQueueMonitorIndicator($('stMonitorBtn'), _queueStatus);
  const asrMonitorBtn = $('asrMonitorBtn');
  if (asrMonitorBtn) {
    renderAsrIndicator(asrMonitorBtn, getAsrSession());
    onAsrSessionChange(session => {
      renderAsrIndicator(asrMonitorBtn, session);
    });
  }
  if (DESK.onQueueStatus) {
    DESK.onQueueStatus(s => {
      _queueStatus = s;
      _updateQueueStatusUI();
    });
  }

  function _updateQueueStatusUI() {
    renderQueueMonitorIndicator($('stMonitorBtn'), _queueStatus);
    if (_queueStatus.missingCount > 0) {
      showToast(`佇列中有 ${_queueStatus.missingCount} 份工作來源遺失，已被中止`,'error');
      _queueStatus.missingCount = 0; // only show once per update
    }
    
    // 如果沒有執行中的任務，但有等待中且暫停，就顯示在狀態列
    if (_queueStatus.isPaused && _queueStatus.waitingCount > 0) {
      setStatus(`佇列已暫停（還有 ${_queueStatus.waitingCount} 份等待中）`, '', 'unlock');
      if ($('stResumeBtn')) $('stResumeBtn').style.display = 'inline-block';
    } else {
      if ($('stResumeBtn')) $('stResumeBtn').style.display = 'none';
    }
  }

  bindMediaIntakeView(()=>Media.cancelProxyJobs(),updatePreviewViews);
  DESK.onProgress(d=>{
    if (d.jobId && String(d.jobId).startsWith('export-')) {
      if (!d.error && !d.stopped && !d.done) _visibleExportJobId = d.jobId;
      else if (_visibleExportJobId === d.jobId) _visibleExportJobId = null;
      if (d.error) {
        if ($('stStopBtn')) $('stStopBtn').style.display = 'none';
        let msg = d.errorMsg || '';
        let logPath = null;
        const m = msg.match(/\[LOG_PATH\](.*?)\[\/LOG_PATH\]/);
        if (m) {
          logPath = m[1];
          msg = msg.replace(/\[LOG_PATH\].*?\[\/LOG_PATH\]/, '').trim();
        }
        setStatus('匯出失敗','err','unlock',logPath?[msg,logPath].filter(Boolean).join('\n'):msg);
        const modalBody = `<div style="font-size:13px;line-height:1.6;white-space:pre-wrap;">${msg.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</div>`;
        const session = openModal(`匯出失敗`, modalBody, [{ label: '關閉', primary: true, act: closeModal }]);
        if (logPath) {
          const row = document.createElement('div');
          row.style.marginTop = '16px';
          const button = document.createElement('button');
          button.textContent = '開啟完整記錄';
          button.style.cssText = 'padding:4px 8px;cursor:pointer';
          button.onclick = () => { if (session.isCurrent()) DESK.openPath(logPath); };
          row.appendChild(button);
          $('modalBody')?.appendChild(row);
        }
        setTimeout(_updateQueueStatusUI, 100);
      } else if (d.stopped) {
        if ($('stStopBtn')) $('stStopBtn').style.display = 'none';
        setStatus('已停止匯出', '', 'unlock');
        showToast('已停止匯出，半成品已刪除');
        setTimeout(_updateQueueStatusUI, 100);
      } else if (d.done) {
        if ($('stStopBtn')) $('stStopBtn').style.display = 'none';
        const r = d.result;
        if (!r) return;
        const isMp3 = r.encoder === 'libmp3lame';
        const audioOnly = isMp3 || r.encoder === 'pcm_s24le';
        const kindLabel = audioOnly ? '音訊' : '影片';
        const acc = audioOnly ? `${r.audioChannels} 聲道 ${isMp3 ? 'MP3' : r.encoder}` : (r.gpu ? `GPU ${r.encoder}` : `CPU ${r.encoder}`);
        const br = r.videoKbps ? `，${(r.videoKbps / 1000).toFixed(1)}Mbps` : '';
        const actualAbr = Array.isArray(r.audioActualBitrates) && r.audioActualBitrates.length
          ? r.audioActualBitrates.map(stream => stream?.kbps > 0 ? `${stream.kbps}k` : '?').join('/') : '';
        const targetAbr = Array.isArray(r.audioBitrates) && r.audioBitrates.length ? r.audioBitrates.join('/') : '';
        const codec = isMp3 ? 'MP3' : 'AAC';
        const abr = actualAbr ? `，音訊 ${codec} 實測 ${actualAbr}` : (targetAbr ? `，音訊 ${codec} 目標 ${targetAbr}` : '');
        const secs = (r.elapsedMs / 1000).toFixed(1);
        setStatus(`已匯出${kindLabel}（${acc}${br}${abr}，耗時 ${secs}s）`, 'ok', 'unlock');
        const outPath = typeof r.outPath === 'string' && r.outPath.trim() ? r.outPath : null;
        showToast(`${kindLabel}已匯出（${acc}${br}${abr}）`, {
          tone: 'ok',
          duration: outPath ? 6500 : 4000,
          ...(outPath && typeof DESK.showItemInFolder === 'function' ? {
            action: {
              label: '在檔案總管中顯示',
              onClick: () => { Promise.resolve(DESK.showItemInFolder(outPath)).catch(() => {}); },
            },
          } : {}),
        });
        setTimeout(_updateQueueStatusUI, 100);
      } else {
        if ($('stStopBtn')) $('stStopBtn').style.display = 'inline-block';
        let tStr = '';
        const elS = Math.floor((d.elapsedMs || 0) / 1000);
        const fmt = s => `${Math.floor(s/60).toString().padStart(2,'0')}:${(s%60).toString().padStart(2,'0')}`;
        if (d.etaS !== null && d.etaS !== undefined) {
           tStr = ` [已用 ${fmt(elS)} / 剩餘 ${fmt(Math.floor(d.etaS))}]`;
        } else {
           tStr = ` [已用 ${fmt(elS)} / 估算中]`;
        }
        setStatus((d.label || '匯出中') + '… ' + d.pct + '%' + tStr, 'busy');
      }
      return;
    }

    handleMediaIntakeProgress(d);
  });
  
  configureSubtitleCompareSession({
    port: {
      open: payload => DESK.openCompareWindow(payload),
      sync: payload => DESK.syncCompareWindow(payload),
    },
    onSeek: ({ cueId }) => {
      const cue = State.cues.find(item => item.id === cueId);
      if (!cue) return false;
      const trackIndex = cue.track || 0;
      if (State.timelineLangTab && !isSubtitleTrackInLanguageTab(State.tracks, trackIndex, State.timelineLangTab)) {
        selectTimelineLanguageTab('', { announce: false });
      }
      if (State.listTrack !== trackIndex) {
        State.listTrack = trackIndex;
        renderListTrackSel();
        StylePanelController.renderTrackStyle();
        refreshTrackGutterActive();
        renderSubList();
      }
      selectCueSingle(cueId, false);
      if (cue.timed !== false) requestPointerSeek(cue.start);
      return true;
    },
    onMatchStyle: ({ targetCueId, sourceCueId }) => {
      const targetCue = State.cues.find(item => item.id === targetCueId);
      const sourceCue = State.cues.find(item => item.id === sourceCueId);
      if (!targetCue || !sourceCue) return false;
      const sourceStyle = effStyle(sourceCue, State.tracks[sourceCue.track || 0] || null);
      if (!applyCueStylePatch(targetCue, sourceStyle)) return true;
      recordHistory('匹配樣式');
      renderAll();
      return true;
    },
    onMatchTime: ({ targetCueId, sourceCueId }) => {
      const res = applyCompareCueTime({ targetCueId, sourceCueId });
      if (!res.ok) return false;
      if (res.changed) renderAll();
      return true;
    },
    onMatchText: ({ targetCueId, sourceCueId }) => {
      const res = applyCompareCueText({ targetCueId, sourceCueId });
      if (!res.ok) return false;
      if (res.changed) renderAll();
      return true;
    },
  });
  if (DESK.onCompareCommand) {
    DESK.onCompareCommand(command => {
      const result = handleSubtitleCompareCommand(command);
      if (!result.accepted) console.warn('[compare] command rejected:', result.reason);
    });
  }
  if (DESK.onCompareClosed) DESK.onCompareClosed(() => closeSubtitleCompareSession());
  if (DESK.onMixerCommand) DESK.onMixerCommand(command => handleDetachedMixerCommand(command));
  if (DESK.onMixerClosed) DESK.onMixerClosed(() => handleDetachedMixerClosed());
  on('mixer:openProjectSettings', () => AudioRouting.openOutputSettings?.());
  on('mixer:transportKey', ({ action } = {}) => { if (action) dispatchWorkspaceAction(action); });
  if (DESK.onMacEditAction) {
    const WORKSPACE_MAC_EDIT_MAP = {
      undo: 'undo',
      redo: 'redo',
      copy: 'copy_cues',
      paste: 'paste_cues',
      selectAll: 'select_all',
    };
    DESK.onMacEditAction(action => {
      const active = document.activeElement;
      if (activeModal() || (active && (isTextEntry(active) || active.tagName === 'TEXTAREA'))) {
        void DESK.performNativeEdit?.(action);
        return;
      }
      const mapped = WORKSPACE_MAC_EDIT_MAP[action];
      if (mapped) dispatchWorkspaceAction(mapped, {});
    });
  }
  if (DESK.onAppRequestClose) {
    const closeDesktopApp = () => {
      if (State.playing) Media.pause();
      DESK.closeApp();
    };
    DESK.onAppRequestClose(() => {
      if (isProjectDirty()) {
        const dialog = openModal('儲存變更', '關閉前是否要儲存專案？', [
          // 等儲存真正完成（拿到路徑）才關閉；使用者取消存檔對話框則回到編輯畫面，避免資料遺失
          {label: '儲存', primary: true, enterDefault: true, act: async () => {
            const pth = await Project.save();
            if (!dialog.isCurrent()) return;
            dialog.close({ committed: true });
            if (pth && !isProjectDirty()) closeDesktopApp();
            else DESK.cancelCloseApp?.();
          }},
          {label: '不儲存', act: async () => { closeModal({ committed: true }); await Project.discardActiveDraft?.(); closeDesktopApp(); }},
          {label: '取消', act: () => { DESK.cancelCloseApp?.(); closeModal(); }}
        ], { onDismiss: () => { DESK.cancelCloseApp?.(); }, onReplaced: () => { DESK.cancelCloseApp?.(); } });
      } else {
        closeDesktopApp();
      }
    });
  }
}

/* 除錯把手：一律暴露（單機工具無安全疑慮）。
   桌面版遇到問題時可開 DevTools 以 window.SUB 檢視狀態，遠端診斷也依賴它。 */
{
  window.SUB = { State, Media, Wave, SubFormats, Project,
    selectCue, selectCueSingle, refreshSelectionUI, isSel, stepBoundary, setIn, setOut,
    addCue, addCueRelative, deleteSelected, moveSelectedToTrack, addTrack, removeTrack,
    renderAll, drawTimeline, renderVideoSub, renderSubList, renderListTrackSel, renderTrackStyle: StylePanelController.renderTrackStyle,
    renderCueBlocks, trackFromY, secToEncore, secToSRT, secToASS, newId, ensureTrackCount,
    syncTrackCount, sortCues, onDurationKnown, setZoom, zoomFit, zoomFitVideo, showCueMenu, showPlayerMenu,
    History, recordHistory, renderHistory, addNote, renderNotes, togglePanel,
    parseTimecodeInput, snapVal, snapTargets, cueNeighborBounds, setFps, snapFps, FPS_SET,
    toASSFromState, _stageRect }; // 三路一致診斷：ASS 產出＋字幕層座標基準（畫面實際顯示區）
  window.SUB.WC = { pocTest: _wcPocTest, demuxFile: _wcDemux, TrackDecoder: _wcTrackDecoder, preview: WCPreview,
    demuxIndex: _wcDemuxIndex, SampleReader: _wcSampleReader }; // 階段0 PoC＋階段1 預覽＋v4.29 串流式 demux（驗證/診斷入口）
  window.SUB.SubStyle = { effStyle, styleToCss, styleMatchesPreset, pruneRedundantCueStyle, verticalChars, STYLE_DEFAULTS, CUE_STYLE_KEYS, ASS_PLAY_RES, loadPresets, getPresets, getAllPresets, BUILTIN_PRESETS, isBuiltinPresetName, savePresets, styleSnapshot, loadFonts, getFonts, anchorPct }; // v4.23 字幕樣式（驗證/診斷入口）
}

init();
