/* ==============================================================================
   SUB Tool — 專案檔案讀寫與狀態快照模組 (Project I/O Layer)
   ==============================================================================
   
   【架構與職責總覽】
   本檔案 (project.js) 負責將記憶體中的 `State` 序列化並寫入硬碟的 `.subtool` 專案檔，
   同時也負責專案載入時的逆向還原與資料結構升級。
   
   1. 序列化與 Base64 封裝
      `.subtool` 是一個純 JSON 檔案。但為了讓專案能夠單檔流傳，
      若使用者載入了圖片或小型字型檔，本模組會將這類小型二進位檔案轉為
      Base64 字串並直接包裹進 JSON 中存檔。大型影音檔則僅儲存絕對路徑。
      
   2. 自動備份機制 (Auto Save)
      每三分鐘比較已提交的專案內容與原檔及最近一次成功備份，只有新變更才寫入備份。

   【維護鐵律】
   - 當您在 `state.js` 新增了任何專案層級的欄位時，請務必回來這裡確認
     `makeProjectData` (存檔) 與 `loadProjectData` (讀檔) 是否有涵蓋到該欄位。
     尤其是讀檔時，必須做好舊版專案檔缺乏該欄位的防呆保護 (Fallback)。
============================================================================== */
import { normalizeRecognitionTerms } from './recognition-terms.js';
import { normalizeRecognitionEvidence } from './recognition-evidence.js';
import { State, IS_DESKTOP, DESK, snapFps, setFps, newId, ensureTrackCount, ensureVideoTrackCount, resetVideoTracks,
  normalizeAudioProject, registerAudioSource, resetAudioProject, deselect } from './state.js';
import { $ } from './dom.js';
import { encodeUTF16LE, decodeText, bytesToB64, b64ToBytes, downloadBytes, readFile, escapeHTML } from './util.js';
import { Media } from './media.js';
import { Seq } from './sequence.js';
import { drawTimeline } from './timeline-renderer.js';
import { History } from './history.js';
import { snapAllCuesToFrames, snapshotProvisionalCueEnds, snapshotTimelineDuration, exitSubModeForProjectSwitch } from './subtitle-model.js';
import { renderNotes } from './notes.js';
import { normalizeNoteCategory } from './note-categories.js';
import { emit, on } from './events.js';
import { openModal, closeModal, showToast, setStatus } from './ui.js';
import { getAllPresets, effStyle, trackStyleSnapshot, STYLE_DEFAULTS, isBuiltinPresetName, savePresets, getPresets, loadFonts, ensureFontLoaded,
  presetIdentity, validPresetList, normalizeStyleRecord, normalizeStyleValue, styleMatchesPreset } from './substyle.js';
import { ProjectLoadSession } from './project-intake-engine.js';
import { clearAsrSession } from './speech-recognition-session.js';
import { captureSubtitleRemovalOwnership } from './subtitle-removal-guard.js';
import { normalizeExternalAudioData, assetRange } from './external-audio.js';
import { audioLimiterSnapshot, audioMotherPath } from '../shared/audio-loudness.cjs';
import { validProjectCanvas } from './project-canvas.js';
import { normalizeProjectSceneCuts } from './scene-cuts.js';
import {
  DEFAULT_SEQUENCE_ID,
  DEFAULT_SEQUENCE_NAME,
  hasMultipleOrRenamedSequences,
  resetTimelineSequences,
  restoreProjectSequences,
  syncActiveSequenceRecord,
} from './timeline-sequences.js';
import { subtitleTrackMetadataSnapshot } from './subtitle-groups.js';
export const CURRENT_PROJECT_SCHEMA_VERSION = 3;
const PROJECT_APP = 'SUB Tool';
const projectHeader = { app: PROJECT_APP, version: CURRENT_PROJECT_SCHEMA_VERSION };

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneProjectValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function arrayOrEmpty(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * 將已由 project.js 蒐集好的專案純資料封裝為目前 .subtool 格式。
 * 不加儲存時間，否則 dirty 判斷會在未編輯時持續變動。
 */
function createProjectSnapshot(document = {}) {
  const data = isRecord(document) ? cloneProjectValue(document) : {};
  return { ...data, ...projectHeader };
}

/**
 * 將歷史檔案整理成 Project.apply 可消費的資料形狀；不改寫既有欄位語意。
 * 缺少版本的舊檔保留為 v1，讓既有字幕軌索引轉換繼續生效。
 */
function migrateProjectSchema(rawProject) {
  if (!isRecord(rawProject)) return null;
  const data = cloneProjectValue(rawProject);
  const rawVersion = data.version;
  if (rawVersion === undefined || rawVersion === null) data.version = 1;
  else {
    const version = Number(rawVersion);
    data.version = Number.isFinite(version) && version >= 1 ? Math.floor(version) : 1;
  }

  data.tracks = arrayOrEmpty(data.tracks);
  if (!data.tracks.length) data.tracks = [{ name: '軌道 1', visible: true, locked: false }];
  data.cues = arrayOrEmpty(data.cues);
  data.clips = arrayOrEmpty(data.clips);
  data.videoTracks = arrayOrEmpty(data.videoTracks);
  data.notes = arrayOrEmpty(data.notes);
  data.usedPresets = arrayOrEmpty(data.usedPresets);
  data.externalAudioSources = arrayOrEmpty(data.externalAudioSources);
  if (data.sceneCuts !== undefined) data.sceneCuts = arrayOrEmpty(data.sceneCuts);
  if (data.sequences !== undefined) data.sequences = arrayOrEmpty(data.sequences);
  if (!isRecord(data.media)) data.media = {};
  if (!isRecord(data.audioProject)) delete data.audioProject;
  return data;
}

/** 驗證正規化後仍可安全套用的最低契約；不以嚴格 schema 阻斷舊檔。 */
function validateProjectIntegrity(projectData) {
  const errors = [];
  if (!isRecord(projectData)) return { valid: false, errors: ['專案資料必須是 JSON 物件'] };
  if (!Number.isFinite(Number(projectData.version)) || Number(projectData.version) < 1) {
    errors.push('專案版本必須是大於等於 1 的數值');
  }
  if (projectData.fps !== undefined && (!Number.isFinite(Number(projectData.fps)) || Number(projectData.fps) <= 0)) {
    errors.push('專案 FPS 必須為大於 0 的數值');
  }
  if (projectData.projectCanvas != null && !validProjectCanvas(projectData.projectCanvas)) {
    errors.push('專案畫布寬高必須為 2–8192 的整數，總像素不得超過 8192 × 4320');
  }
  for (const key of ['tracks', 'cues', 'clips', 'videoTracks', 'notes']) {
    if(projectData[key]===undefined && ['videoTracks','notes'].includes(key)) continue;
    if (!Array.isArray(projectData[key])) errors.push(`專案 ${key} 必須為陣列`);
    else if(projectData[key].some(item=>!isRecord(item))) errors.push(`專案 ${key} 成員必須為 JSON 物件`);
  }
  if (projectData.sceneCuts !== undefined) {
    if (!Array.isArray(projectData.sceneCuts)) errors.push('專案 sceneCuts 必須為陣列');
    else if (projectData.sceneCuts.some(item => !isRecord(item))) errors.push('專案 sceneCuts 成員必須為 JSON 物件');
  }
  if (projectData.sequences !== undefined) {
    if (!Array.isArray(projectData.sequences)) errors.push('專案 sequences 必須為陣列');
    else if (projectData.sequences.some(item => !isRecord(item))) errors.push('專案 sequences 成員必須為 JSON 物件');
  }
  // 列表文字與字幕檔名需要字串；不能套用後才讓列表或匯出失敗。
  // 缺值與 null 仍沿舊檔規則還原成空文字／預設軌名。
  for (const [key, field] of [['cues', 'text'], ['notes', 'text'], ['notes', 'category'], ['tracks', 'name']]) {
    if (Array.isArray(projectData[key]) && projectData[key].some(item =>
      isRecord(item) && item[field] != null && typeof item[field] !== 'string')) {
      errors.push(`專案 ${key}.${field} 必須為字串`);
    }
  }
  // State stores tracks as dense Arrays: index + 1 must fit the maximum
  // Array length. This is a representation limit, not a UI track-count cap.
  const maxTrackCount=0xffffffff;
  const fitsTrackDomain=(value,max)=>Number.isSafeInteger(Number(value))&&Number(value)<=max;
  const maxCueTrack=Number(projectData.version)===1?maxTrackCount-1:maxTrackCount;
  if(projectData.trackCount!=null && !fitsTrackDomain(projectData.trackCount,maxTrackCount)) errors.push('專案字幕軌數超出可表示的整數範圍');
  if(projectData.videoTrackCount!=null && !fitsTrackDomain(projectData.videoTrackCount,maxTrackCount)) errors.push('專案視訊軌數超出可表示的整數範圍');
  if(Array.isArray(projectData.cues) && projectData.cues.some(cue=>isRecord(cue) && cue.track!=null && !fitsTrackDomain(cue.track,maxCueTrack))) errors.push('字幕軌索引超出可表示的整數範圍');
  if(Array.isArray(projectData.clips) && projectData.clips.some(clip=>isRecord(clip) && clip.vtrack!=null && !fitsTrackDomain(clip.vtrack,maxTrackCount-1))) errors.push('片段視訊軌索引超出可表示的整數範圍');
  if(!errors.length){
    const plan=_projectTrackExpansion(projectData);
    if(plan.implicitCount>MAX_IMPLICIT_PROJECT_TRACKS)
      errors.push(`專案需要補建 ${plan.implicitCount} 筆未宣告的空軌，超過 ${MAX_IMPLICIT_PROJECT_TRACKS} 筆載入額度；請在 tracks／videoTracks 提供完整軌道資料`);
  }
  return { valid: errors.length === 0, errors };
}

// Legacy projects can omit empty track records. Bound that implicit work rather
// than all tracks: explicitly saved records remain linear in the input size and
// are never truncated to the UI's suggested track count. This is an allocation
// budget shared by subtitle and video restoration, not an Array or UI limit.
const MAX_IMPLICIT_PROJECT_TRACKS=1024;
function _restoredCueTrack(cue,version){
  const track=Number(cue.track)||0;
  return Number(version)===1?track:Math.max(0,track-1);
}
function _projectTrackExpansion(data){
  const subtitleRecords=data.tracks.length,videoRecords=arrayOrEmpty(data.videoTracks).length;
  let trackCount=Math.max(1,subtitleRecords,Number(data.trackCount)||0);
  let videoTrackCount=Math.max(1,videoRecords,Number(data.videoTrackCount)||0);
  for(const cue of data.cues) trackCount=Math.max(trackCount,_restoredCueTrack(cue,data.version)+1);
  for(const clip of data.clips) videoTrackCount=Math.max(videoTrackCount,(Number(clip.vtrack)||0)+1);
  return {trackCount,videoTrackCount,implicitCount:trackCount-subtitleRecords+videoTrackCount-videoRecords};
}


/* ===== 自動備份狀態 ===== */
let _editGuardDone = false;  // 本 session 是否已顯示過「請先儲存」提示
let _savePath      = null;   // 上次儲存的完整路徑（desktop only）
let _saveBaseName  = null;   // 基礎名稱（不含副檔名），自動備份用
let _autoSaveTimer = null;
let _lastBackupContent = null;
let _backupInFlight = null;
let _lastSavedContent = null; // 已儲存的內容投影，排除播放點、縮放與來源 FPS
let _savedWriteRevision = 0; // 相同 bytes 的成功寫入，也是一份不能被載入 completion 取代的回覆。
let _autoRelinkNeedsSave = false; // 載入時找到新素材路徑，但磁碟上的專案尚未寫入新路徑
let _draftId = null;
let _lastDraftContent = null;
let _draftDebounceTimer = null;
let _restoredUnsavedDraft = false;
const DRAFT_ID_FORMAT = /^[A-Za-z0-9_-]{1,80}$/;

function _ensureDraftId(){
  if(typeof _draftId === 'string' && DRAFT_ID_FORMAT.test(_draftId)) return _draftId;
  _draftId = `draft_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return _draftId;
}

function _clearDraftTimer(){
  if(_draftDebounceTimer){ clearTimeout(_draftDebounceTimer); _draftDebounceTimer = null; }
}

async function _discardActiveDraft(){
  _clearDraftTimer();
  const id = _draftId;
  _draftId = null;
  _lastDraftContent = null;
  _restoredUnsavedDraft = false;
  if(id && IS_DESKTOP && typeof DESK?.removeProjectDraft === 'function'){
    try{ await DESK.removeProjectDraft(id); }catch(_){}
    emit('project:draftsChanged');
  }
}
const _projectLoadSession = new ProjectLoadSession({
  media: Media,
  desktop: IS_DESKTOP,
  stat: DESK?.stat ? path => DESK.stat(path) : null,
  normalizeExternalSources: _normalExternalAudioSources,
  publishExternalSources: sources => {
    State.externalAudioState = sources;
    State.externalAudioEnd = _externalAudioEnd(sources);
  },
  finishProject: _finishProjectLoad,
  beginProject: _beginProjectLoad,
  report: (stage, error, path) => console.warn(stage, path || '', error || ''),
});
let _openRequestGeneration = 0;
let _saveEpoch = 0;
const _workspaceInvalidationListeners = new Set();
function _notifyWorkspaceInvalidated() {
  for (const listener of [..._workspaceInvalidationListeners]) {
    try { listener(); } catch (error) { console.error('專案失權通知失敗', error); }
  }
}
on('workspace:sequenceSwitched', () => _notifyWorkspaceInvalidated());
let _saveTail = Promise.resolve();
let _cancelFontPrompt = null;

function _defaultSaveName(){
  return (_saveBaseName || (State.mediaName ? State.mediaName.replace(/\.[^.]+$/,'') : 'project'))+'.subtool';
}

function _projectIdentity(){ return {name:_saveBaseName||null,path:_savePath||null}; }
function _publishProjectIdentity(){ emit('project:identity',_projectIdentity()); }

export function getProjectDir() {
  if (!_savePath) return null;
  return _savePath.replace(/[^\\/]+$/, '');
}

/* 專案檔只保留外部音檔可重建所需的純資料；Audio / WebAudio / wave cache 等 runtime
   物件一律不寫入。瀏覽器版不保留本機絕對路徑，與主影片的儲存規則一致。 */
function _normalExternalAudioSources(rawSources){
  const seen=new Set();
  const sources=[];
  for(const raw of (Array.isArray(rawSources)?rawSources:[])){
    if(!raw||typeof raw!=='object') continue;
    const audioSourceId=typeof raw.audioSourceId==='string'?raw.audioSourceId.trim():'';
    if(!audioSourceId||seen.has(audioSourceId)) continue;
    seen.add(audioSourceId);
    const normalized=normalizeExternalAudioData(raw);
    sources.push({
      ...normalized,
      // 網頁版不會保存或重開本機路徑；使用者仍可自行重新匯入。
      path:IS_DESKTOP?audioMotherPath(raw):null,
      audioSourceId,
    });
  }
  return sources;
}
function _externalAudioEnd(sources){
  return (Array.isArray(sources)?sources:[]).reduce((end,source)=>{
    const range=assetRange(source);
    return Math.max(end,range.offset+range.length);
  },0);
}

function _savedExternalAudioSources(){
  let live=[];
  try{ live=Media.externalAudio?.list?.() || []; }catch(e){}
  // 尚未能重新開啟（例如暫時找不到檔案）的來源也要繼續留在專案檔，避免下一次儲存遺失。
  const pending=_projectLoadSession.activePlan?.pendingExternalAudioSources?.()||[];
  // Undo 可能已更新期望的純資料，但尚在非同步重建 runtime asset。
  // 已存在的 runtime 資料優先，其餘由 History 狀態與復原計畫補足。
  const wanted=Array.isArray(State.externalAudioState)?State.externalAudioState:[];
  return _normalExternalAudioSources([...(Array.isArray(live)?live:[]), ...wanted, ...pending]);
}
/* 開啟專案到主影片尚未重建的短暫期間，clip 會保存在 ProjectLoadSession 的 restore plan。
   儲存／dirty 判斷都必須把它們算進去，否則純圖片專案會在重開後尚未還原
   畫面前就被當成空專案覆寫。 */
function _unrestoredClips(){
  const live=Array.isArray(State.clips)?State.clips:[];
  const plan=_projectLoadSession.activePlan;
  const pending=plan?.pendingClipsForSave?.()??plan?.pendingClips?.()??[];
  const liveIds=new Set(live.map(clip=>clip?.id).filter(Boolean));
  return pending.filter(clip=>!clip?.id||!liveIds.has(clip.id));
}
function _savedClips(){
  return [...(Array.isArray(State.clips)?State.clips:[]),..._unrestoredClips()];
}

function _projectClip(clip){
  const metadata=Seq.persistentMetadata(clip);
  delete metadata.id;delete metadata.audioSrc;delete metadata.web;
  if(!metadata.audioSourceId&&clip.audioSrc) metadata.audioSourceId=String(clip.audioSrc);
  return metadata;
}

function _normalisedProjectData(rawData){
  const data=migrateProjectSchema(rawData);
  const integrity=validateProjectIntegrity(data);
  if(integrity.valid){
    // The same plan is idempotent when load* passes its document to apply again.
    // All expansion is admitted before generation, font dialogs or live state.
    const plan=_projectTrackExpansion(data);
    data.trackCount=plan.trackCount;
    data.videoTrackCount=plan.videoTrackCount;
    // Persisted numeric strings are legal legacy input, but `vtrack + 1`
    // must mean the next track, not string concatenation during restoration.
    for(const clip of data.clips) if(clip.vtrack!=null) clip.vtrack=Number(clip.vtrack);
    for(const cue of data.cues) if(cue.track!=null) cue.track=Number(cue.track);
    return data;
  }
  console.warn('invalid project document:',integrity.errors);
  showToast(integrity.errors.find(error=>error.includes('補建'))||'專案檔格式不完整，無法開啟','error');
  return null;
}

function _buildProjectData({snapshot=null,workspace=null}={}){
  // 先合併 pending 素材，再由 History 的同一 seam 排除尚未提交的預覽。
  // 輸入只含純 metadata；runtime Audio / File / waveform 不跨這個 interface。
  const savedClips=_savedClips().map(c=>Seq.persistentMetadata(c));
  const savedAudio=_savedExternalAudioSources();
  const original=snapshot||History.committedSnapshot({clips:savedClips,externalAudioState:savedAudio});
  const committed={...original,cues:snapshotProvisionalCueEnds(original.cues,{
    fps:original.fps,dropFrame:original.dropFrame,duration:snapshotTimelineDuration(original,workspace?.duration??State.duration),
  })};
  const cueEnd=committed.cues.reduce((end,cue)=>cue.timed!==false?Math.max(end,Number(cue.end)||0):end,0);
  const clipEnd=committed.clips.reduce((end,c)=>Math.max(end,Math.max(0,Number(c.offset)||0)+Seq.len(c)),0);
  const hasAssets=snapshot ? committed.clips.length||committed.externalAudioState.length : savedClips.length||savedAudio.length;
  const duration=hasAssets
    ? Math.max(cueEnd,_externalAudioEnd(committed.externalAudioState),clipEnd)
    : workspace?.duration??State.duration;
  const usedPresets = [];
  const customPresets = getAllPresets().filter(preset=>!preset.builtin);
  
  const checkStyle = (st) => {
    for (const p of customPresets) {
      if (styleMatchesPreset(st,p) && !usedPresets.some(x => presetIdentity(x) === presetIdentity(p))) {
        usedPresets.push({ name: p.name, ...(p.group?{group:p.group}:{}), style: structuredClone(p.style) });
      }
    }
  };
  
  if(customPresets.length){
    const inspectStylesIn = (tracksList, cuesList) => {
      for (const t of tracksList || []) checkStyle(effStyle(null, t));
      for (const c of cuesList || []){
        const track=(tracksList || [])[c.track || 0];
        if(c.style || !track) checkStyle(effStyle(c,track));
      }
    };
    inspectStylesIn(committed.tracks, committed.cues);
    if (hasMultipleOrRenamedSequences()) {
      for (const seq of State.timelineSequences || []) {
        if (seq.id !== State.activeSequenceId && seq.snapshot) {
          inspectStylesIn(seq.snapshot.tracks, seq.snapshot.cues);
        }
      }
    }
  }

  const serializeSequenceFields = (seqSnap) => {
    const seqTracks = (seqSnap.tracks || []).map(t => {
      const st = trackStyleSnapshot(t);
      return { name: t.name, visible: t.visible !== false, locked: !!t.locked, ...subtitleTrackMetadataSnapshot(t), ...trackHeight(t, 20), ...st, posPct: st.posY };
    });
    const seqVideoTracks = (seqSnap.videoTracks || []).map(t => ({
      name: t.name, visible: t.visible !== false, locked: !!t.locked, ...trackHeight(t, 24),
      ...(t.scale != null ? { scale: t.scale } : {}), ...(t.opacity != null ? { opacity: t.opacity } : {}),
      ...(t.posX != null ? { posX: t.posX } : {}), ...(t.posY != null ? { posY: t.posY } : {}),
    }));
    const seqSc = normalizeProjectSceneCuts(seqSnap.sceneCuts, { keepPaths: IS_DESKTOP });
    const seqCueEnd = (seqSnap.cues || []).reduce((end, cue) => cue.timed !== false ? Math.max(end, Number(cue.end) || 0) : end, 0);
    const seqClipEnd = (seqSnap.clips || []).reduce((end, c) => Math.max(end, Math.max(0, Number(c.offset) || 0) + Seq.len(c)), 0);
    const seqDur = Math.max(seqCueEnd, _externalAudioEnd(seqSnap.externalAudioState), seqClipEnd);
    const finalizedCues = snapshotProvisionalCueEnds(seqSnap.cues || [], {
      fps: committed.fps, dropFrame: committed.dropFrame, duration: seqDur,
    });
    return {
      trackCount: seqTracks.length,
      tracks: seqTracks,
      ...(seqSnap.exportIn != null ? { exportIn: seqSnap.exportIn } : {}),
      ...(seqSnap.exportOut != null ? { exportOut: seqSnap.exportOut } : {}),
      videoTracks: seqVideoTracks,
      videoTrackCount: seqVideoTracks.length || 1,
      vtracksCollapsed: !!seqSnap.vtracksCollapsed,
      clips: (seqSnap.clips || []).map(_projectClip),
      audioProject: seqSnap.audioProject,
      externalAudioSources: _normalExternalAudioSources(seqSnap.externalAudioState),
      ...(seqSc.length ? { sceneCuts: seqSc } : {}),
      notes: (seqSnap.notes || []).map(n => ({ time: n.time, text: n.text, done: !!n.done, category: normalizeNoteCategory(n.category) })),
      cues: finalizedCues.map(c => ({
        start: c.start, end: c.end, text: c.text, track: (c.track || 0) + 1, timed: c.timed !== false,
        recognition: normalizeRecognitionEvidence(c.recognition),
        ...(c.style && Object.keys(c.style).length ? { style: c.style } : {}),
      })),
    };
  };

  let multiSequencesPayload = null;
  if (hasMultipleOrRenamedSequences()) {
    if (!snapshot) syncActiveSequenceRecord({ includeHistory: false });
    multiSequencesPayload = {
      activeSequenceId: State.activeSequenceId || DEFAULT_SEQUENCE_ID,
      sequences: (State.timelineSequences || []).map(seq => {
        const srcSnap = (seq.id === State.activeSequenceId || !seq.snapshot)
          ? { ...committed, vtracksCollapsed: !!State.vtracksCollapsed }
          : seq.snapshot;
        const seqHidden = seq.id === State.activeSequenceId ? State.audioHiddenLanes : seq.view?.audioHiddenLanes;
        const seqMonOnly = seq.id === State.activeSequenceId ? State.audioOnlyMonitoredByLang : seq.view?.audioOnlyMonitoredByLang;
        const cleanSeqHidden = _cleanViewBoolMap(seqHidden);
        const cleanSeqMonOnly = _cleanViewBoolMap(seqMonOnly);
        return {
          id: seq.id,
          name: seq.name || DEFAULT_SEQUENCE_NAME,
          ...serializeSequenceFields(srcSnap),
          ...(Object.keys(cleanSeqHidden).length ? { audioHiddenLanes: cleanSeqHidden } : {}),
          ...(Object.keys(cleanSeqMonOnly).length ? { audioOnlyMonitoredByLang: cleanSeqMonOnly } : {}),
        };
      }),
    };
  }

  // committed 已經與即時 State 隔離，這份新文件可直接拿來編碼及建立存檔基準。
  return {
    playhead: Math.max(0, Media.displayTime() || 0),
    media:{name:State.mediaName,size:State.mediaSize,path:IS_DESKTOP?State.mediaPath:null},
    fps:committed.fps, dropFrame:committed.dropFrame, duration, trackCount:committed.trackCount,
    projectCanvas:committed.projectCanvas??null,
    recognitionTerms:normalizeRecognitionTerms(committed.recognitionTerms),
    ...(function(){const sc=normalizeProjectSceneCuts(committed.sceneCuts,{keepPaths:IS_DESKTOP});return sc.length?{sceneCuts:sc}:{};})(),
    // 存檔時固定展開「當下生效樣式」，避免日後 STYLE_DEFAULTS 調整後讓既有專案外觀漂移。
    // posPct 僅供舊版 SUB Tool 讀取；新版以同值的 posY 為準。
    tracks:committed.tracks.map(t=>{
      const st=trackStyleSnapshot(t);
      return {name:t.name,visible:t.visible!==false,locked:!!t.locked,...subtitleTrackMetadataSnapshot(t),...trackHeight(t,20),...st,posPct:st.posY};
    }),
    pxPerSec:State.pxPerSec,
    ...(committed.exportIn!=null?{exportIn:committed.exportIn}:{}),
    ...(committed.exportOut!=null?{exportOut:committed.exportOut}:{}),
    // 影片序列（v4.5.0；v4.10.0 起含多視訊軌）：各段的來源路徑與幾何；網頁版無路徑（開啟時需手動重加）
    videoTracks:committed.videoTracks.map(t=>({name:t.name,visible:t.visible!==false,locked:!!t.locked,...trackHeight(t,24),
      ...(t.scale!=null?{scale:t.scale}:{}),...(t.opacity!=null?{opacity:t.opacity}:{}),...(t.posX!=null?{posX:t.posX}:{}),...(t.posY!=null?{posY:t.posY}:{})})),
    videoTrackCount:committed.videoTracks.length||1, // 向下相容：舊版讀取用
    vtracksCollapsed:!!State.vtracksCollapsed,
    clips:committed.clips.map(_projectClip),
    // v3：只存純資料的 project bus / source routing / export stream；Media 的 runtime 資源絕不寫入專案檔。
    audioProject:committed.audioProject,
    // v3：外部音檔獨立於影片 clip，路徑只在桌面版用來重開。
    externalAudioSources:committed.externalAudioState,
    notes:committed.notes.map(n=>({time:n.time,text:n.text,done:!!n.done,category:normalizeNoteCategory(n.category)})),
    cues:committed.cues.map(c=>({start:c.start,end:c.end,text:c.text,track:(c.track||0)+1,timed:c.timed!==false,
      recognition:normalizeRecognitionEvidence(c.recognition),
      ...(c.style&&Object.keys(c.style).length?{style:c.style}:{})})), // v4.23 逐句樣式覆蓋（有才存）
    ...(Object.keys(_cleanViewBoolMap(State.audioHiddenLanes)).length ? { audioHiddenLanes: _cleanViewBoolMap(State.audioHiddenLanes) } : {}),
    ...(Object.keys(_cleanViewBoolMap(State.audioOnlyMonitoredByLang)).length ? { audioOnlyMonitoredByLang: _cleanViewBoolMap(State.audioOnlyMonitoredByLang) } : {}),
    ...(multiSequencesPayload || {}),
    usedPresets,
    ...projectHeader
  };
}
function _buildBytes(data=_buildProjectData()){
  // 桌面資訊由主程序在寫檔時加入；瀏覽器無權讀取作業系統的電腦名稱。
  const document=IS_DESKTOP?data:{
    'SUB Tool':typeof __APP_VERSION__==='undefined'?'未知版本':__APP_VERSION__,
    'User Name':'網頁版（無法取得電腦名稱）',
    ...data,
  };
  return encodeUTF16LE(JSON.stringify(document,null,1));
}

function _timestamp(){
  const n=new Date();
  return String(n.getMonth()+1).padStart(2,'0')+String(n.getDate()).padStart(2,'0')+
         '-'+String(n.getHours()).padStart(2,'0')+String(n.getMinutes()).padStart(2,'0');
}

function _onSaved(fullPath, webName, snapshot){
  if(fullPath){
    _savePath=fullPath;
    _saveBaseName=fullPath.replace(/\\/g,'/').split('/').pop().replace(/\.subtool$/i,'');
    void _discardActiveDraft();
    setStatus('專案已儲存：'+fullPath,'ok');
  } else {
    _saveBaseName=(webName||'').replace(/\.subtool$/i,'');
    _restoredUnsavedDraft = false;
    setStatus('專案已儲存：'+webName,'ok');
  }
  _lastSavedContent = snapshot;
  _lastBackupContent = null;
  _savedWriteRevision++;
  _autoRelinkNeedsSave = false;
  startBackupTimer();
  _publishProjectIdentity();
}

function _saveProject(asNew){
  History.setExternalAudioSnapshotProvider(_savedExternalAudioSources);
  // Capture the bytes and dirty baseline together, before any picker or disk IO.
  const data=_buildProjectData();
  const snapshot=_projectContentString(data);
  const bytes=_buildBytes(data);
  const name=_defaultSaveName();
  const epoch=_saveEpoch, generation=_projectLoadSession.generation;
  const owns=()=>epoch===_saveEpoch&&_isCurrentProjectLoad(generation);
  const result=_saveTail.then(async()=>{
    if(!owns()) return null;
    try{
      const saveAs=asNew||!_savePath;
      let pth=null;
      if(IS_DESKTOP){
        const response=await (saveAs?DESK.saveProject(name,bytesToB64(bytes)):DESK.writeProject(_savePath,bytesToB64(bytes)));
        if(!owns()) return null;
        if(response?.code==='PROJECT_DESTINATION_CHANGED'){
          showToast('專案檔在儲存期間已變更，請另存新檔','error');
          return null;
        }
        if(typeof response!=='string'||!response){
          if(!saveAs||response) showToast('儲存專案失敗，請嘗試「另存新檔」','error');
          return null;
        }
        pth=response;
      }else downloadBytes(bytes,name,'application/json');
      _onSaved(pth,name,snapshot);
      showToast(saveAs?'已另存新檔':'已儲存專案');
      return pth||name;
    }catch{
      if(owns()) showToast('儲存專案失敗，請嘗試「另存新檔」','error');
      return null;
    }
  });
  // One writer per project: a slower older save must never overwrite a newer save.
  _saveTail=result.catch(()=>{});
  return result;
}

function scheduleUnsavedDraftBackup(delayMs = 8000){
  if(!IS_DESKTOP || typeof DESK?.saveProjectDraft !== 'function' || _savePath) return;
  _clearDraftTimer();
  _draftDebounceTimer = setTimeout(() => {
    _draftDebounceTimer = null;
    void _saveUnsavedDraft();
  }, Math.max(0, Number(delayMs) || 0));
}

async function _saveUnsavedDraft(){
  if(!IS_DESKTOP || typeof DESK?.saveProjectDraft !== 'function' || _savePath || _backupInFlight?.()) return false;
  const data = _buildProjectData();
  const content = _projectContentString(data);
  if(content === _lastDraftContent || content === _lastSavedContent) return false;
  const hasAnyContent = (Array.isArray(data.cues) && data.cues.length > 0)
    || (Array.isArray(data.clips) && data.clips.length > 0)
    || (Array.isArray(data.externalAudioSources) && data.externalAudioSources.length > 0)
    || (Array.isArray(data.notes) && data.notes.length > 0)
    || (Array.isArray(data.sceneCuts) && data.sceneCuts.length > 0)
    || (Array.isArray(data.sequences) && data.sequences.some(s => (s?.cues?.length || s?.clips?.length || s?.notes?.length)));
  if(!hasAnyContent) return false;

  const ownsWorkspace = Project.captureWorkspaceOwnership();
  const draftId = _ensureDraftId();
  const ownsTarget = () => ownsWorkspace() && !_savePath && _draftId === draftId;
  const mediaLabel = State.mediaName ? State.mediaName.replace(/\.[^.]+$/, '') : '';
  const baseLabel = _saveBaseName || mediaLabel || '未命名專案';
  const payload = bytesToB64(_buildBytes(data));
  _backupInFlight = ownsTarget;
  try {
    let ok = false;
    try {
      ok = await DESK.saveProjectDraft({
        id: draftId,
        name: baseLabel,
        projectName: `${baseLabel}.subtool`,
        savedAt: Date.now(),
        payload,
      });
    } catch (_) {
      ok = false;
    }
    if(!ownsTarget() || !ok) return false;
    _lastDraftContent = content;
    setStatus(`自動暫存草稿：${baseLabel}`, 'ok');
    emit('project:draftsChanged');
    return true;
  } finally {
    if(_backupInFlight === ownsTarget) _backupInFlight = null;
  }
}

function startBackupTimer(){
  if (IS_DESKTOP && _savePath) {
    _clearDraftTimer();
    if (!_autoSaveTimer) _autoSaveTimer = setInterval(_autoSave, 3*60*1000);
  } else if (IS_DESKTOP && typeof DESK?.saveProjectDraft === 'function') {
    scheduleUnsavedDraftBackup(4000);
  }
}

async function _autoSave(){
  if(!IS_DESKTOP || !DESK?.writeProject || !_savePath || _backupInFlight?.()) return;
  const data=_buildProjectData();
  const content=_projectContentString(data);
  if(content===_lastBackupContent || !_needsProjectSave(content)) return;

  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const savePath=_savePath,saveBaseName=_saveBaseName;
  const ownsTarget=()=>ownsWorkspace()&&_savePath===savePath&&_saveBaseName===saveBaseName;
  const revision=_savedWriteRevision;
  const mediaLabel=State.mediaName?State.mediaName.replace(/\.[^.]+$/,''):'';
  const baseLabel=saveBaseName || mediaLabel || '未命名專案';
  const name=`${baseLabel}_${_timestamp()}.subtool`;
  const payload=bytesToB64(_buildBytes(data));
  _backupInFlight=ownsTarget;
  try{
    const dir=savePath.replace(/[^\\/]+$/,'');
    let res;
    try{res=await DESK.writeProject(dir+'.subtool_AutoSave/'+name,payload);}
    catch{res=null;}
    if(!ownsTarget() || revision!==_savedWriteRevision) return;
    if(typeof res!=='string' || !res){
      if(res?.code==='PROJECT_DESTINATION_CHANGED') showToast('自動備份失敗：專案檔在儲存期間已變更，請另存新檔','error');
      else setStatus('自動備份失敗，請手動儲存專案','err');
      return;
    }
    setStatus('自動備份：'+name,'ok');
    _lastBackupContent=content;
  }finally{
    if(_backupInFlight===ownsTarget) _backupInFlight=null;
  }
}

/* 第一次編輯前的儲存提示（非同步，await 使用） */
function ensureProjectSaved(){
  if(_editGuardDone) return Promise.resolve();
  _editGuardDone=true;
  return new Promise(resolve=>{
    openModal('開始前先儲存專案',
      `<p class="dlg-hint" style="color:var(--text)">${IS_DESKTOP
        ? '建議先儲存專案檔（儲存後將每 3 分鐘自動備份）。'
        : '建議先下載儲存專案檔。'}</p>`,
      [{label:'立即儲存',primary:true,enterDefault:true,act:async()=>{
        closeModal({committed:true});
        await Project.saveAs();
        resolve();
      }},
      {label:'稍後再說',act:()=>{ startBackupTimer(); closeModal(); resolve(); }}],
      {onDismiss:()=>{ startBackupTimer(); resolve(); },onReplaced:()=>{ startBackupTimer(); resolve(); }}
    );
  });
}

/* 同步版本：用於不適合 await 的地方（timeline 拖曳） */
function isProjectGuardDone(){ return _editGuardDone; }

/* 會丟棄目前專案的動作（開啟另一個專案）之前的確認。
   回傳 true＝可以繼續，false＝使用者取消。

   為什麼要有這個：關閉視窗時會問「要不要存」（app.js 的 onAppRequestClose），
   但「開啟另一個專案」原本【完全沒有問】——三條開啟路徑（選單開啟、Explorer 雙擊
   .subtool、瀏覽器版選檔）都直接 Project.load*()，未存檔的內容就這樣沒了，
   而且沒有任何提示。這裡把那個提示補上，並讓三條路徑共用同一份。 */
function confirmDiscardUnsaved(title = '開啟另一個專案'){
  if(!isProjectDirty()) return Promise.resolve(true);
  const owns=captureSubtitleRemovalOwnership();
  return new Promise(resolve=>{
    let done=false;
    const cancel=()=>{ done=true; resolve(false); };
    const finish=value=>{
      if(done || !session.isCurrent()) return;
      done=true;
      const accepted=value&&owns();
      if(value&&!accepted) showToast('專案內容已變更，請重新確認開啟');
      session.close({committed:true}); resolve(accepted);
    };
    const session=openModal(title,
      '<p>目前的專案有未儲存的變更。要先儲存嗎？</p>',
      [
        // 等儲存真正完成（拿到路徑）才繼續；使用者取消存檔對話框則留在原專案，
        // 與關閉視窗時的處理一致，避免「以為存好了其實沒有」。
        {label:'儲存後開啟',primary:true,enterDefault:true,act:async()=>{
          const pth=await Project.save();
          finish(!!pth&&!isProjectDirty());
        }},
        {label:'不儲存直接開啟',act:()=>{ void _discardActiveDraft(); finish(true); }},
        {label:'取消',act:()=>finish(false)},
      ],{onDismiss:cancel,onReplaced:cancel});
  });
}

/* 開新專案時重置所有儲存狀態 */
function resetProject(){
  clearAsrSession();
  State.presetEdit=null;
  emit('render:all');
  ++_openRequestGeneration;
  _saveEpoch++;
  _notifyWorkspaceInvalidated();
  _editGuardDone=false;
  _savePath=null;
  _saveBaseName=null;
  void _discardActiveDraft();
  _publishProjectIdentity();
  _lastSavedContent=null;
  _lastBackupContent=null;
  _autoRelinkNeedsSave=false;
  if(_autoSaveTimer){ clearInterval(_autoSaveTimer); _autoSaveTimer=null; }
  resetAudioProject();
  State.vtracksCollapsed=false;
  State.timelineTrackFilter='all';
  State.timelineLangTab='';
  resetTimelineSequences();
  State.timelineAudioSplitH=null;
  State.subtitleGroupCollapsed={};
  State.audioLanguageCollapsed={};
  State.audioHiddenLanes={};
  State.audioOnlyMonitoredByLang={};
  State.projectCanvas=null;
  State.recognitionTerms=[];
  State.sceneCuts=[];
  emit('scenecuts:changed');
  State.videoWidth=0; State.videoHeight=0;
  emit('project:canvasChanged');
  State.exportIn=null;
  State.exportOut=null;
  _projectLoadSession.clearPlan();
}

// 播放點、縮放與軌道收合仍隨專案保存，方便下次還原檢視；它們不是內容編輯。
// clip.fps 是母素材來源影格率，瀏覽器會在播放後非同步偵測，並非使用者
// 修改專案格網。保留實測值供播放器及手動存檔，但不讓測量本身產生 dirty。
// 未儲存判斷與等待 picker 時的丟棄同意使用相同投影，避免兩處規則分歧。
function _cleanViewBoolMap(raw){
  if(!raw || typeof raw!=='object' || Array.isArray(raw)) return {};
  const out={};
  for(const [k,v] of Object.entries(raw)){
    const key=typeof k==='string'?k.trim():'';
    if(key && key.length<=160 && v===true) out[key]=true;
  }
  return out;
}
function _clipContent({fps,...clip}){ return clip; }
function _streamContent(stream){
  if(!stream || typeof stream!=='object' || Array.isArray(stream)) return stream;
  const {collapsed:_collapsed,...rest}=stream;
  return rest;
}
function _audioProjectContent(audioProject){
  if(!audioProject || typeof audioProject!=='object' || Array.isArray(audioProject)) return audioProject;
  const {monitor:_monitor,...rest}=audioProject;
  if(rest.exportLayout && typeof rest.exportLayout==='object' && !Array.isArray(rest.exportLayout)){
    const streams=Array.isArray(rest.exportLayout.streams)
      ? rest.exportLayout.streams.map(_streamContent)
      : rest.exportLayout.streams;
    rest.exportLayout={...rest.exportLayout,streams};
  }
  return rest;
}
function _sequenceDirtyProjection(seq){
  if(!seq || typeof seq!=='object') return seq;
  const clips=Array.isArray(seq.clips)?seq.clips.map(_clipContent):seq.clips;
  const audioProject=_audioProjectContent(seq.audioProject);
  return {
    id:seq.id||'',
    name:seq.name||'',
    tracks:seq.tracks,
    cues:seq.cues,
    clips,
    videoTracks:seq.videoTracks,
    ...(seq.audioProject!==undefined?{audioProject}:{}),
    externalAudioSources:seq.externalAudioSources,
    notes:seq.notes,
    ...(seq.sceneCuts!==undefined?{sceneCuts:seq.sceneCuts}:{}),
    ...(seq.exportIn!=null?{exportIn:seq.exportIn}:{}),
    ...(seq.exportOut!=null?{exportOut:seq.exportOut}:{}),
  };
}
function _projectContentString(data){
  if(Array.isArray(data.sequences) && data.sequences.length > 0){
    const sequences=data.sequences.map(_sequenceDirtyProjection);
    const {
      tracks:_t, cues:_c, clips:_cl, videoTracks:_vt, audioProject:_ap,
      externalAudioSources:_ea, notes:_n, sceneCuts:_sc, exportIn:_ei, exportOut:_eo,
      duration:_dur, trackCount:_tc, videoTrackCount:_vtc, activeSequenceId:_asid,
      audioHiddenLanes:_ahl, audioOnlyMonitoredByLang:_aom,
      ...projectWide
    }=data;
    return JSON.stringify({...projectWide,sequences,playhead:0,pxPerSec:0,vtracksCollapsed:false});
  }
  const clips=Array.isArray(data.clips)?data.clips.map(_clipContent):data.clips;
  const audioProject=_audioProjectContent(data.audioProject);
  const {audioHiddenLanes:_ahl,audioOnlyMonitoredByLang:_aom,...restData}=data;
  return JSON.stringify({...restData,clips,...(data.audioProject!==undefined?{audioProject}:{}),playhead:0,pxPerSec:0,vtracksCollapsed:false});
}

// 開啟同意要涵蓋選檔後的 FileReader、字型與素材查詢，直到真正取代 State。
// 只移動播放點等檢視變更不撤銷同意；Undo 重建的字幕物件仍須重新核對。
function _captureProjectOpenConsent(){
  const content=_projectContentString(_buildProjectData());
  const cues=[...State.cues],tracks=[...State.tracks];
  const subtitles=JSON.stringify({cues:State.cues,tracks:State.tracks});
  return ()=>{
    if(State.cues.length!==cues.length||!cues.every((cue,i)=>State.cues[i]===cue)
      ||State.tracks.length!==tracks.length||!tracks.every((track,i)=>State.tracks[i]===track)
      ||subtitles!==JSON.stringify({cues:State.cues,tracks:State.tracks})) return false;
    const current=_projectContentString(_buildProjectData());
    return content===current || !_needsProjectSave(current);
  };
}
async function _confirmProjectReplacement(consent,generation){
  const current=()=>_isCurrentProjectLoad(generation);
  if(!current()) return null;
  if(!consent||consent()) return ()=>current()&&(!consent||consent());
  const unchanged=_captureProjectOpenConsent();
  return await confirmDiscardUnsaved()?()=>current()&&unchanged():null;
}

function _needsProjectSave(content) {
  if (_autoRelinkNeedsSave) return true;
  if (_restoredUnsavedDraft && !_savePath) return true;
  // 空軌道的名稱、樣式、格網與交付範圍也是持久內容，與有無字幕／片段無關。
  // 新工作區和磁碟存檔都以同一份 committed snapshot 作為乾淨基準。
  return content !== _lastSavedContent;
}

function isProjectDirty() {
  return _needsProjectSave(_projectContentString(_buildProjectData()));
}

function _beginProjectLoad(){
  History.setExternalAudioSnapshotProvider(_savedExternalAudioSources);
  const sourceIds=[..._savedClips(),..._savedExternalAudioSources()].map(source=>source.audioSourceId);
  const finishHistory=History.beginProjectRestore({sourceIds});
  const workspace=_buildProjectData();
  _lastSavedContent=_projectContentString(workspace);
  return {finishHistory,workspace,savedRevision:_savedWriteRevision};
}
function _finishProjectLoad(context){
  const initial=context?.finishHistory();
  if(!initial) return;
  // 基準只取原始文件的編輯欄位；媒體在物件化時已補入 History。
  // 期間若真正儲存過，保存回覆所持有的 bytes 才是新的乾淨基準。
  if(_savedWriteRevision===context.savedRevision){
    const {clipGeo,...snapshot}=initial;
    const plan=_projectLoadSession.activePlan;
    const pending=plan?.pendingClipsForSave?.()??plan?.pendingClips?.()??[];
    snapshot.clips=[...(clipGeo||[]),...pending].map(clip=>Seq.persistentMetadata(clip));
    snapshot.externalAudioState=_normalExternalAudioSources(snapshot.externalAudioState);
    _lastSavedContent=_projectContentString(_buildProjectData({snapshot,workspace:context.workspace}));
  }
  _projectLoadSession.activePlan?.setBaselineRevision?.(context.savedRevision);
  setStatus('專案已載入','ok');
}

// Browser relink can materialize legacy source IDs only after the deferred
// baseline. Replay just that plan-owned source registration into the original
// saved projection; never adopt unrelated live edits or an intervening save.
function _rebaseLegacyBrowserSources(plan){
  if(IS_DESKTOP||!plan?.owns?.()||plan!==_projectLoadSession.activePlan
    ||plan.baselineRevision?.()!==_savedWriteRevision||!_lastSavedContent) return;
  const baseline=JSON.parse(_lastSavedContent);
  if(!Array.isArray(baseline.clips)) return;
  // The browser cannot reopen the original path. Require its saved name and
  // byte length to match the file explicitly selected for this handoff; these
  // checks reject obvious replacements, but are not a content fingerprint.
  if(!baseline.media?.name||baseline.media.name!==State.mediaName
    ||!(Number(baseline.media.size)>0)||Number(baseline.media.size)!==Number(State.mediaSize)) return;
  let changed=false;
  for(const handoff of plan.legacyHandoffs?.()||[]){
    const {saved,clip,sourceId,evidence}=handoff;
    if(!evidence||!State.clips.includes(clip)||clip.audioSourceId!==sourceId) continue;
    const expected=JSON.stringify(_clipContent(_projectClip(saved)));
    const matches=baseline.clips.filter(item=>!item.audioSourceId&&JSON.stringify(item)===expected);
    if(matches.length!==1) continue;
    matches[0].audioSourceId=sourceId;
    baseline.audioProject=registerAudioSource(baseline.audioProject,sourceId,evidence.channels,evidence.options,evidence.allocation);
    History.rebaseRestoredSource?.(clip.id,sourceId,{...evidence,allocation:baseline.audioProject});
    changed=true;
  }
  if(changed) _lastSavedContent=_projectContentString(baseline);
}

/* ProjectLoadSession owns the latest-wins generation, serial runtime tail, and
   temporary restore material. Project and Media exchange the plan explicitly
   instead of smuggling it through State. */
function _isCurrentProjectLoad(generation){ return _projectLoadSession.isCurrent(generation); }
function _appendProjectLoad(generation,work){ return _projectLoadSession.append(generation,work); }
function _queueProjectLoad(work){
  const generation=_projectLoadSession.begin({preserveMaterial:true});
  _notifyWorkspaceInvalidated();
  _cancelFontPrompt?.();
  return _appendProjectLoad(generation,()=>work(generation));
}

async function _confirmProjectFonts(data,generation){
  while(_isCurrentProjectLoad(generation)){
    const missing=await Project._checkMissingFonts(data);
    if(!_isCurrentProjectLoad(generation)) return false;
    if(!missing.length) return true;
    const proceed=await new Promise(resolve=>{
      let done=false, session;
      const finish=(value,close=true)=>{
        if(done) return;
        done=true;
        if(_cancelFontPrompt===cancel) _cancelFontPrompt=null;
        if(close){
          if(session) session.close({committed:true});
          else closeModal({committed:true});
        }
        resolve(value);
      };
      const cancel=()=>finish('cancel');
      _cancelFontPrompt=cancel;
      const buttons=[];
      if(IS_DESKTOP&&DESK?.importFont){
        buttons.push({label:'匯入字體檔案',act:async()=>{
          try{
            const imported=await DESK.importFont();
            if(done||!_isCurrentProjectLoad(generation)) return;
            if(imported){
              await loadFonts(true);
              if(!done&&_isCurrentProjectLoad(generation)) finish('recheck');
            }
          }catch(error){
            if(!done&&_isCurrentProjectLoad(generation)) showToast('匯入字體失敗：'+error.message,'error');
          }
        }});
      }
      buttons.push({label:'先退出',primary:true,act:cancel});
      buttons.push({label:'強制繼續開啟',act:()=>finish('continue')});
      const dismiss=()=>finish('cancel',false);
      session=openModal('缺少字體',
        `<div class="dlg-stack"><p>系統未安裝以下字體：</p><div class="dlg-meta"><b>${missing.map(escapeHTML).join('、')}</b></div><p class="dlg-hint">直接開啟可能影響字幕外觀。</p></div>`,
        buttons,{onDismiss:dismiss,onReplaced:dismiss});
    });
    if(proceed==='cancel') return false;
    if(proceed==='continue') return _isCurrentProjectLoad(generation);
  }
  return false;
}

function trackHeight(track,minimum){
  const height=track?.height;
  return typeof height==='number' && Number.isFinite(height) ? {height:Math.max(minimum,height)} : {};
}

function _restoreSubtitleTrack(raw,index){
  const saved=raw&&typeof raw==='object'?raw:{};
  const track={
    name:saved.name||('軌道 '+(index+1)),
    visible:saved.visible!==false,
    locked:!!saved.locked,
    ...subtitleTrackMetadataSnapshot(saved),
    ...trackHeight(saved,20)
  };
  // 只還原專案內實際存在的 canonical 欄位；缺值繼續交由 effStyle 的單一預設來源處理。
  Object.assign(track,normalizeStyleRecord(saved));
  // 舊格式別名只在 canonical 欄位不存在時遷移，不能覆蓋使用者曾明確存下的 65／91.2037。
  if(track.fontSize==null&&saved.fontScale!=null){
    const scale=Number(saved.fontScale);
    const size=normalizeStyleValue('fontSize',Math.round(60*scale));
    if(size!=null) track.fontSize=size;
  }
  if(track.posY==null&&saved.posPct!=null){
    const position=normalizeStyleValue('posY',saved.posPct);
    if(position!=null) track.posY=position;
  }
  return track;
}

/* ===== 8. 專案 .subtool ============================================== */

async function _autoRelinkMissingMedia(data, projectPath, owns = () => true) {
  if (!IS_DESKTOP || typeof DESK.findRelinkTarget !== 'function') return false;
  let changed = false;
  
  async function checkAndRelink(obj, pathKey) {
    if (!owns()) return false;
    if (!obj || !obj[pathKey]) return true;
    const p = obj[pathKey];
    try {
      const stat = await DESK.stat(p);
      if (!owns()) return false;
      if (!stat.exists) {
        const newPath = await DESK.findRelinkTarget(projectPath, p);
        if (!owns()) return false;
        if (newPath && newPath !== p) {
          obj[pathKey] = newPath;
          changed = true;
        }
      }
    } catch(e) {}
    return owns();
  }
  
  if (data.media && !await checkAndRelink(data.media, 'path')) return changed;
  
  if (Array.isArray(data.clips)) {
    for (const clip of data.clips) {
      if (!await checkAndRelink(clip, 'path')) return changed;
      if (!await checkAndRelink(clip, 'audioSrc')) return changed;
    }
  }
  
  if (Array.isArray(data.sceneCuts)) {
    for (const sc of data.sceneCuts) {
      if (!await checkAndRelink(sc, 'path')) return changed;
    }
  }
  if (Array.isArray(data.externalAudioSources)) {
    for (const src of data.externalAudioSources) {
      if (!await checkAndRelink(src, 'path')) return changed;
    }
  }
  if (Array.isArray(data.sequences)) {
    for (const seq of data.sequences) {
      for (const clip of seq?.clips || []) {
        if (!await checkAndRelink(clip, 'path')) return changed;
      }
      for (const sc of seq?.sceneCuts || []) {
        if (!await checkAndRelink(sc, 'path')) return changed;
      }
      for (const src of seq?.externalAudioSources || []) {
        if (!await checkAndRelink(src, 'path')) return changed;
      }
    }
  }
  return changed;
}

const Project = {
  /* 開啟意圖從確認／picker／IPC 等待前開始。runtime load generation 仍只在
     真正接受檔案時啟動，取消 picker 不清掉目前專案的 restore plan。 */
  async open(read, { confirm = true } = {}){
    const request=++_openRequestGeneration, generation=_projectLoadSession.generation;
    // 同一 generation 的既有 runtime 完成並 apply 時可增加 save epoch；它並非
    // 較新的開啟意圖，不能因此撤銷本次尚在等待 reader 的請求。
    const current=()=>request===_openRequestGeneration&&_isCurrentProjectLoad(generation);
    if(confirm&&!await confirmDiscardUnsaved()) return false;
    if(!current()) return false;
    const consent=_captureProjectOpenConsent();
    let input;
    try{ input=await read(); }
    catch(error){ if(!current()) return false; throw error; }
    if(!current()||!input) return false;
    if(typeof input.b64==='string'){
      if(!input.b64) return false;
      return this.loadDesktop(input,consent);
    }
    return this.load(input,consent);
  },
  captureWorkspaceOwnership(){
    const epoch=_saveEpoch,generation=_projectLoadSession.generation,seqId=State.activeSequenceId||'seq1';
    return ()=>epoch===_saveEpoch&&_isCurrentProjectLoad(generation)&&(State.activeSequenceId||'seq1')===seqId;
  },
  onWorkspaceInvalidated(listener){
    if(typeof listener!=='function') throw new TypeError('缺少專案失權通知');
    _workspaceInvalidationListeners.add(listener);
    return ()=>_workspaceInvalidationListeners.delete(listener);
  },
  // 交付准入也必須看見離線／尚未完成復原的 placement；不交出 restore plan owner。
  unrestoredClips(){ return _unrestoredClips().map(clip=>Seq.persistentMetadata(clip)); },
  identity: _projectIdentity,
  activeDraftId(){ return _draftId; },
  scheduleUnsavedDraftBackup,
  saveUnsavedDraftNow(){ return _saveUnsavedDraft(); },
  discardActiveDraft(){ return _discardActiveDraft(); },
  openDraft(draftId){
    if(!IS_DESKTOP || typeof DESK?.openProjectDraft !== 'function') return Promise.resolve(false);
    return this.open(async () => {
      const input = await DESK.openProjectDraft(draftId);
      if (!input) throw new Error('找不到此未存檔草稿，可能已被移除');
      return input;
    });
  },
  // save/saveAs 回傳 Promise<路徑|名稱|null>：null=失敗或使用者取消。
  // 呼叫端（如關閉前儲存流程）可 await 確認真正寫入完成後再繼續。
  continueLoad(generation,work){
    return _appendProjectLoad(generation,()=>work(()=>_isCurrentProjectLoad(generation)));
  },
  /* 專案主媒體暫時找不到、使用者按稍後或取消檔案選擇器時，restore plan 必須保留到
     下一次真正載入主影片。這是顯式 hand-off，不再把 pending material 塞回 State。 */
  pendingMediaRelink(){
    const plan=_projectLoadSession.activePlan;
    if(!plan?.needsMediaRelink?.()) return null;
    return { generation:_projectLoadSession.generation, plan };
  },
  /* 瀏覽器版重選媒體沒有桌面版的 loadDesktopMedia await 鏈。
     由 app 在同一個 latest-wins transaction 內呼叫，等 Media 已完成其 pending
     restore 後才還原播放點；不能再靠已移除的全域 media:projectReady 訂閱。 */
  async finishMediaRelink(generation,plan){
    if(!_isCurrentProjectLoad(generation)||_projectLoadSession.activePlan!==plan) return false;
    const restored=await _projectLoadSession.restoreMedia(generation,{kind:'ready'});
    if(restored&&_isCurrentProjectLoad(generation)&&_projectLoadSession.activePlan===plan) _rebaseLegacyBrowserSources(plan);
    return restored;
  },
  // 保留明確名稱給既有 browser 呼叫端；實際語意由同一個跨平台 completion 收斂。
  finishBrowserMediaRelink(generation,plan){ return this.finishMediaRelink(generation,plan); },
  startNewProject(work){
    // 準備新工作區仍可能因期間編輯或例外而取消；先轉交未重連資料，
    // 實際完成清空後才解除舊計畫，避免取消時把離線素材從存檔中移除。
    const generation=_projectLoadSession.begin({preserveMaterial:true});
    _notifyWorkspaceInvalidated();
    _cancelFontPrompt?.();
    return _appendProjectLoad(generation,async()=>{
      const result=await work();
      if(result!==false && _isCurrentProjectLoad(generation)){
        _projectLoadSession.clearPlan();
        this.establishCleanBaseline();
      }
      return result;
    });
  },
  establishCleanBaseline(){
    History.setExternalAudioSnapshotProvider(_savedExternalAudioSources);
    _lastSavedContent=_projectContentString(_buildProjectData());
  },
  async _checkMissingFonts(data) {
    await loadFonts({ eagerOnly: true });
    const requiredFonts = new Set();
    const collectFonts = (tracksList, cuesList) => {
      if (Array.isArray(tracksList) && tracksList.length > 0) {
        for (const t of tracksList) {
          if (t?.font) requiredFonts.add(t.font);
          else requiredFonts.add(STYLE_DEFAULTS.font);
        }
      } else {
        requiredFonts.add(STYLE_DEFAULTS.font);
      }
      if (Array.isArray(cuesList)) {
        for (const c of cuesList) {
          if (c?.style && c.style.font) requiredFonts.add(c.style.font);
        }
      }
    };
    collectFonts(data.tracks, data.cues);
    if (Array.isArray(data.sequences)) {
      for (const seq of data.sequences) {
        if (seq && typeof seq === 'object') collectFonts(seq.tracks, seq.cues);
      }
    }
    for (const font of requiredFonts) {
      await ensureFontLoaded(font);
    }
    const missing = [];
    for (const font of requiredFonts) {
      if (!this._isFontAvailable(font)) {
        missing.push(font);
      }
    }
    return missing;
  },
  _isFontAvailable(fontName) {
    if (!fontName) return true;
    if (typeof document === 'undefined') return true;
    
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return true;
    
    // FontFaceSet.check() also returns true when no matching face exists; it only
    // describes loading readiness. Compare actual glyph metrics against fallbacks.
    const text = "abcdefghijklmnopqrstuvwxyz0123456789字幕字型測試";
    
    context.font = "72px monospace";
    const baselineMono = context.measureText(text).width;
    context.font = `72px "${fontName}", monospace`;
    const newMono = context.measureText(text).width;
    if (newMono !== baselineMono) return true;
    
    context.font = "72px sans-serif";
    const baselineSans = context.measureText(text).width;
    context.font = `72px "${fontName}", sans-serif`;
    const newSans = context.measureText(text).width;
    if (newSans !== baselineSans) return true;
    
    return false;
  },
  save(){
    return _saveProject(false);
  },
  saveAs(){
    return _saveProject(true);
  },
  apply(data,generation=null){
    if(generation!=null&&!_isCurrentProjectLoad(generation)) return false;
    data=_normalisedProjectData(data);
    if(!data) return false;
    if(generation==null) ++_openRequestGeneration;
    clearAsrSession();
    exitSubModeForProjectSwitch();
    State.presetEdit=null;
    _saveEpoch++;
    _notifyWorkspaceInvalidated();
    _lastBackupContent=null;
    _autoRelinkNeedsSave = false;
    _editGuardDone = true; // 開啟舊檔後不需再次跳出存檔提示
    // Media.reset() 會釋放播放器資源，但不覆寫專案顯示名稱／路徑；讀取新專案時
    // 必須以檔案內 metadata 取代它，否則「純音訊」或主影片遺失的專案下次儲存
    // 可能錯把前一個專案的影片路徑寫回去。
    const savedMedia=(data.media&&typeof data.media==='object')?data.media:{};
    State.mediaName=typeof savedMedia.name==='string'&&savedMedia.name?savedMedia.name:null;
    State.mediaSize=Math.max(0,Number(savedMedia.size)||0);
    State.mediaPath=IS_DESKTOP&&typeof savedMedia.path==='string'&&savedMedia.path?savedMedia.path:null;
    const mediaRelink=!!(State.mediaPath||State.mediaName);
    State.cues=(data.cues||[]).map(c=>{
      const tk=_restoredCueTrack(c,data.version);
      const style=normalizeStyleRecord(c.style);
      const recognition=normalizeRecognitionEvidence(c.recognition);
      return {id:newId(),start:c.start||0,end:c.end||0,text:c.text||'',track:tk,timed:c.timed!==false,
        ...(recognition && {recognition}),
        ...(style&&Object.keys(style).length?{style}:{})}; // v4.23 逐句樣式覆蓋
    });
    setFps(data.dropFrame?String(data.fps||24)+'df':String(data.fps||24));
    State.projectCanvas=data.projectCanvas?{width:data.projectCanvas.width,height:data.projectCanvas.height}:null;
    State.recognitionTerms=normalizeRecognitionTerms(data.recognitionTerms);
    State.sceneCuts=normalizeProjectSceneCuts(data.sceneCuts,{keepPaths:IS_DESKTOP});
    State.videoWidth=0; State.videoHeight=0;
    snapAllCuesToFrames();
    if(Array.isArray(data.tracks)&&data.tracks.length) State.tracks=data.tracks.map(_restoreSubtitleTrack);
    else State.tracks=[];
    ensureTrackCount(data.trackCount);
    State.notes=(data.notes||[]).map(n=>({id:newId(),time:n.time||0,text:n.text||'',done:!!n.done,category:normalizeNoteCategory(n.category)}));

    // v3 專案音訊資料；v1/v2 沒有可可靠還原的來源聲道資訊，安全遷移為空的 auto 專案。
    // 待媒體重新載入時，Media 會以來源 metadata 呼叫 ensureAudioSourceMap 建立一對一預設路由。
    if(data.audioProject&&typeof data.audioProject==='object') State.audioProject=normalizeAudioProject(data.audioProject);
    else resetAudioProject();
    // 外部音檔不屬於 video clip，先保留成 pending；桌面版在主影片完成載入後再依 path 還原。
    // 瀏覽器版刻意不自動重開本機檔案，讓使用者自行重新選取。
    // 舊專案若曾單獨停用外部音檔（enabled:false），統一由監聽藍點與輸出設定控制，載入時自動恢復有聲。
    const pendingExternal=_normalExternalAudioSources(data.externalAudioSources).map(src=>src.enabled===false?{...src,enabled:true}:src);
    State.externalAudioState=pendingExternal;
    State.externalAudioEnd=_externalAudioEnd(pendingExternal);
    
    if (Array.isArray(data.usedPresets) && data.usedPresets.length > 0) {
      const list = [...getPresets()];
      let changed = false;
      for (const p of validPresetList(data.usedPresets)) {
        if (!isRecord(p.style) || isBuiltinPresetName(p.name)) continue;
        const originalName = p.name, style = { ...STYLE_DEFAULTS, ...p.style };
        let existing = list.find(x => presetIdentity(x) === presetIdentity(p)), suffix = 1;
        // 載入專案只能補入樣式，不能覆寫既有常用樣式；重開時沿同一路徑重用相同內容。
        while (existing && !styleMatchesPreset(style, existing)) {
          p.name = `${originalName} (專案${suffix === 1 ? '' : ` ${suffix}`})`;
          suffix++;
          existing = list.find(x => presetIdentity(x) === presetIdentity(p));
        }
        if (!existing) {
          list.push(p);
          changed = true;
        }
      }
      if (changed) {
        savePresets(list);
        emit('render:trackStyle');
      }
    }

    // 影片序列：先暫存，待第一支影片載入完成（Media._registerPrimary）時還原幾何並補載其餘段
    // 視訊軌：新版存 videoTracks 陣列（名稱/顯示/鎖定）；舊版只有 videoTrackCount → 補足空軌
    if(Array.isArray(data.videoTracks) && data.videoTracks.length)
      State.videoTracks = data.videoTracks.map((t,i)=>({name:t.name||('視訊軌 '+(i+1)),visible:t.visible!==false,locked:!!t.locked,...trackHeight(t,24),
        ...(t.scale!=null?{scale:t.scale}:{}),...(t.opacity!=null?{opacity:t.opacity}:{}),...(t.posX!=null?{posX:t.posX}:{}),...(t.posY!=null?{posY:t.posY}:{})}));
    else resetVideoTracks();
    ensureVideoTrackCount(data.videoTrackCount);
    // 視訊軌收合屬於專案工作區狀態；舊專案沒有此欄位時維持原本的展開預設。
    State.vtracksCollapsed=data.vtracksCollapsed===true;
    State.timelineTrackFilter='all';
    State.timelineLangTab='';
    State.timelineAudioSplitH=null;
    State.subtitleGroupCollapsed={};
    State.audioLanguageCollapsed={};
    State.audioHiddenLanes=_cleanViewBoolMap(data.audioHiddenLanes);
    State.audioOnlyMonitoredByLang=_cleanViewBoolMap(data.audioOnlyMonitoredByLang);
    const pendingClips = (Array.isArray(data.clips) && data.clips.length) ? data.clips.map(raw=>{
      const clip=(raw&&typeof raw==='object')?{...raw}:{};
      // audioSrc 是 v4.35 runtime 名稱；v3 專案檔改存 audioSourceId，讀舊資料時保留相同來源識別。
      if(clip.audioSourceId==null&&clip.audioSrc!=null) clip.audioSourceId=String(clip.audioSrc);
      if(clip.muted===true) clip.muted=false;
      return clip;
    }) : [];
    State.duration=data.duration||State.duration;
    State.pxPerSec=data.pxPerSec||80;
    State._explicitZoomRestored=Number.isFinite(Number(data.pxPerSec))&&Number(data.pxPerSec)>0;
    State.exportIn=data.exportIn!=null?data.exportIn:null;
    State.exportOut=data.exportOut!=null?data.exportOut:null;
    State.listTrack=0;
    deselect('sub'); // 開啟專案後預設不選取任何字幕

    if(Array.isArray(data.sequences) && data.sequences.length > 0){
      const parsedSeqs = data.sequences.map((rawSeq, idx) => {
        const explicitZero = Number(rawSeq.trackCount) === 0 && (!Array.isArray(rawSeq.tracks) || rawSeq.tracks.length === 0);
        const seqTracks = explicitZero
          ? []
          : (Array.isArray(rawSeq.tracks) && rawSeq.tracks.length
            ? rawSeq.tracks.map(_restoreSubtitleTrack)
            : [{ name: '軌道 1', visible: true, locked: false }]);
        const targetTkCount = explicitZero ? 0 : Math.max(seqTracks.length, Number(rawSeq.trackCount) || 1);
        while (seqTracks.length < targetTkCount) seqTracks.push({ name: '軌道 ' + (seqTracks.length + 1), visible: true, locked: false });
        const seqCues = (Array.isArray(rawSeq.cues) ? rawSeq.cues : []).map(c => {
          const tk = _restoredCueTrack(c, data.version);
          const style = normalizeStyleRecord(c.style);
          const recognition = normalizeRecognitionEvidence(c.recognition);
          return {
            id: newId(),
            start: c.start || 0,
            end: c.end || 0,
            text: c.text || '',
            track: tk,
            timed: c.timed !== false,
            ...(recognition && { recognition }),
            ...(style && Object.keys(style).length ? { style } : {}),
          };
        });
        const seqVideoTracks = Array.isArray(rawSeq.videoTracks) && rawSeq.videoTracks.length
          ? rawSeq.videoTracks.map((t, i) => ({
            name: t.name || ('視訊軌 ' + (i + 1)), visible: t.visible !== false, locked: !!t.locked, ...trackHeight(t, 24),
            ...(t.scale != null ? { scale: t.scale } : {}), ...(t.opacity != null ? { opacity: t.opacity } : {}),
            ...(t.posX != null ? { posX: t.posX } : {}), ...(t.posY != null ? { posY: t.posY } : {}),
          }))
          : [{ name: '視訊軌 1', visible: true, locked: false }];
        const seqClips = (Array.isArray(rawSeq.clips) ? rawSeq.clips : []).map(raw => {
          const clip = (raw && typeof raw === 'object') ? { ...raw } : {};
          if (clip.vtrack != null) clip.vtrack = Number(clip.vtrack) || 0;
          if (clip.audioSourceId == null && clip.audioSrc != null) clip.audioSourceId = String(clip.audioSrc);
          if (clip.muted === true) clip.muted = false;
          return clip;
        });
        return {
          id: typeof rawSeq.id === 'string' && rawSeq.id.trim() ? rawSeq.id.trim() : `seq${idx + 1}`,
          name: typeof rawSeq.name === 'string' && rawSeq.name.trim() ? rawSeq.name.trim() : (idx === 0 ? DEFAULT_SEQUENCE_NAME : `序列 ${idx + 1}`),
          snapshot: {
            tracks: seqTracks,
            trackCount: seqTracks.length,
            cues: seqCues,
            clips: seqClips,
            videoTracks: seqVideoTracks,
            audioProject: rawSeq.audioProject && typeof rawSeq.audioProject === 'object'
              ? normalizeAudioProject(rawSeq.audioProject)
              : normalizeAudioProject({ buses: [], sourceMaps: {}, exportLayout: { streams: [] } }),
            externalAudioState: _normalExternalAudioSources(rawSeq.externalAudioSources).map(src => src.enabled === false ? { ...src, enabled: true } : src),
            notes: (Array.isArray(rawSeq.notes) ? rawSeq.notes : []).map(n => ({
              id: newId(), time: n.time || 0, text: n.text || '', done: !!n.done, category: normalizeNoteCategory(n.category),
            })),
            sceneCuts: normalizeProjectSceneCuts(rawSeq.sceneCuts, { keepPaths: IS_DESKTOP }),
            exportIn: rawSeq.exportIn != null ? rawSeq.exportIn : null,
            exportOut: rawSeq.exportOut != null ? rawSeq.exportOut : null,
            vtracksCollapsed: rawSeq.vtracksCollapsed === true,
          },
          ...((rawSeq.audioHiddenLanes || rawSeq.audioOnlyMonitoredByLang) ? {
            view: {
              audioHiddenLanes: _cleanViewBoolMap(rawSeq.audioHiddenLanes),
              audioOnlyMonitoredByLang: _cleanViewBoolMap(rawSeq.audioOnlyMonitoredByLang),
            },
          } : {}),
        };
      });
      restoreProjectSequences(parsedSeqs, data.activeSequenceId);
    } else {
      resetTimelineSequences();
    }
    const playhead=data.playhead != null&&typeof data.playhead==='number' ? Math.max(0,data.playhead) : null;
    _projectLoadSession.createRestorePlan(generation,{clips:pendingClips,externalAudioSources:pendingExternal,playhead,mediaRelink});
    emit('render:listTrackSel'); emit('render:all'); drawTimeline(); renderNotes(); emit('scenecuts:changed');
    emit('project:canvasChanged');
    return true;
  },
  async load(file,consent=null){
    const request=++_openRequestGeneration,generation=_projectLoadSession.generation;
    const buf=await readFile(file);
    if(request!==_openRequestGeneration || !_isCurrentProjectLoad(generation)) return false;
    let data; try{ data=_normalisedProjectData(JSON.parse(decodeText(buf))); }catch(e){ showToast('無法解析專案檔：'+e.message,'error'); return false; }
    if(!data) return false;
    return _queueProjectLoad(next=>this._load(data,next,file.name,consent));
  },
  async _load(data,generation,fileName,consent=null){
    if(!await _confirmProjectFonts(data,generation)) return;
    const canReplace=await _confirmProjectReplacement(consent,generation);
    if(!canReplace?.()) return false;

    // 載入另一個專案必須先清掉舊的 runtime 媒體。尤其當新專案的主影片暫時
    // 找不到時，後續還原外部音檔不能和前一個專案殘留的 asset 混在一起。
    try{ Media.reset(); }catch(e){ console.warn('reset media before project load:',e); }
    if(!this.apply(data,generation)) return;
    if(!_isCurrentProjectLoad(generation)) return;
    _saveBaseName=(fileName||'').replace(/\.subtool$/i,'')||null;
    _publishProjectIdentity();
    if(data.media&&data.media.name){
      const plan=_projectLoadSession.activePlan;
      const extCount=plan?.pendingExternalAudioSources?.().length||0;
      openModal('請重新選取影音檔',
        `<div class="dlg-stack"><div class="dlg-meta"><span>對應影音檔</span><b>${escapeHTML(data.media.name)}</b></div>`+
        `<p class="dlg-hint">瀏覽器無法自動讀取原路徑，請重新選取影音檔以還原預覽（字幕已還原）。`+
        (extCount?`另有 ${extCount} 支外部音檔需手動匯入。`:``)+`</p></div>`,
        [{label:'立即匯入影音',primary:true,act:()=>{
          closeModal();
          if(_isCurrentProjectLoad(generation)) emit('project:relinkBrowserMedia',generation,plan);
        }},{label:'稍後',act:closeModal}]);
    }
    await _projectLoadSession.restoreMedia(generation,{kind:'deferred'});
  },
  loadDesktop(r,consent=null){
    let data; try{ data=_normalisedProjectData(JSON.parse(decodeText(b64ToBytes(r.b64).buffer))); }catch(e){ showToast('無法解析專案檔：'+e.message,'error'); return Promise.resolve(false); }
    if(!data) return Promise.resolve(false);
    return _queueProjectLoad(generation=>this._loadDesktop(r,data,generation,consent));
  },
  async _loadDesktop(r,data,generation,consent=null){
    if(!await _confirmProjectFonts(data,generation)) return;

    const autoRelinked = await _autoRelinkMissingMedia(data, r.path, () => _isCurrentProjectLoad(generation));
    if(!_isCurrentProjectLoad(generation)) return;
    const mp=data.media&&data.media.path;
    // stat 是唯讀，可在碰 State 之前先完成；若期間有更新請求，舊專案完全不進入 runtime。
    let mediaStat=null;
    if(mp){
      mediaStat=await DESK.stat(mp);
      if(!_isCurrentProjectLoad(generation)) return;
    }
    const canReplace=await _confirmProjectReplacement(consent,generation);
    if(!canReplace?.()) return false;
    // 同上：即使原主影片不存在或使用者選擇「稍後」，也不能讓舊專案的
    // externalAudioSources 留在目前專案、造成播放或匯出重複音訊。
    try{ Media.reset(); }catch(e){ console.warn('reset media before desktop project load:',e); }
    if(!this.apply(data,generation)) return;
    _autoRelinkNeedsSave = autoRelinked;
    const plan=_projectLoadSession.activePlan;
    // 載入既有專案時記錄儲存路徑，自動備份用
    if(r.path){
      _savePath=r.path;
      _saveBaseName=r.path.replace(/\\/g,'/').split('/').pop().replace(/\.subtool$/i,'');
      void _discardActiveDraft();
      startBackupTimer();
    } else {
      _savePath=null;
      _saveBaseName=(r.projectName||r.name||'').replace(/\.subtool$/i,'')||null;
      if(typeof r.id==='string' && DRAFT_ID_FORMAT.test(r.id)){
        _draftId = r.id;
        _restoredUnsavedDraft = true;
        _lastDraftContent = _projectContentString(_buildProjectData());
      } else {
        _draftId = null;
        _restoredUnsavedDraft = false;
        _lastDraftContent = null;
      }
    }
    _publishProjectIdentity();
    if(mp){
      if(mediaStat?.exists){
        await _projectLoadSession.restoreMedia(generation,{kind:'load',path:mp});
        return;
      }
      else openModal('找不到原影片',
        `<div class="dlg-stack"><p class="cache-path">${escapeHTML(mp)}</p><p class="dlg-hint">找不到上述影片路徑，請重新選取檔案（字幕已還原）。</p></div>`,
        [{label:'匯入影音',primary:true,act:()=>{
          if(!_isCurrentProjectLoad(generation)){ closeModal(); return Promise.resolve(); }
          return _appendProjectLoad(generation,async()=>{
          closeModal();
          const picked=await DESK.openMedia();
          if(!_isCurrentProjectLoad(generation)) return;
          // 開啟影音現在可多選；這個「找回原主影片」流程只需要第一個檔案。
          const p=Array.isArray(picked)?picked[0]:picked;
          await _projectLoadSession.restoreMedia(generation,p?{kind:'load',path:p}:{kind:'audio'});
          });
        }},{label:'稍後',act:()=>{
          if(!_isCurrentProjectLoad(generation)){ closeModal(); return Promise.resolve(); }
          return _appendProjectLoad(generation,async()=>{
            closeModal();
            await _projectLoadSession.restoreMedia(generation,{kind:'audio'});
          });
        }}]);
    }else{
      // runtime 已在 apply 前清除；此時再 reset 會抹掉剛還原的視訊軌設定。
      await _projectLoadSession.restoreMedia(generation,{kind:'images'});
      return;
    }
    await _projectLoadSession.restoreMedia(generation,{kind:'deferred'});
  }
};

async function openMedia({ relink: requestedRelink = null } = {}) {
  const ownsWorkspace = Project.captureWorkspaceOwnership();
  const { pickMediaFiles, importDesktopMediaFiles, importBrowserMediaFiles } = await import('./media-loader.js');
  if (!ownsWorkspace()) return;
  const relink = requestedRelink || Project.pendingMediaRelink?.() || null;
  if (relink) {
    await Project.continueLoad(relink.generation, async isCurrent => {
      if (!ownsWorkspace() || !isCurrent()) return;
      const picked = IS_DESKTOP ? await DESK.openMedia() : await pickMediaFiles($('fileMedia'));
      const owns = () => ownsWorkspace() && isCurrent();
      if (!owns() || !picked || (Array.isArray(picked) && !picked.length)) return;
      if (IS_DESKTOP) await importDesktopMediaFiles(picked, relink, owns);
      else await importBrowserMediaFiles(picked, relink, owns);
    });
  } else {
    const picked = IS_DESKTOP ? await DESK.openMedia() : await pickMediaFiles($('fileMedia'));
    if (!ownsWorkspace() || !picked || (Array.isArray(picked) && !picked.length)) return;
    if (IS_DESKTOP) await importDesktopMediaFiles(picked, null, ownsWorkspace);
    else await importBrowserMediaFiles(picked, null, ownsWorkspace);
  }
}

function openProject() {
  return Project.open(async()=>{
    if(IS_DESKTOP) return DESK.openProject();
    const { pickFile }=await import('./util.js');
    return pickFile($('fileProject'));
  });
}

function saveProject() { Project.save(); }
function saveAsProject() { Project.saveAs(); }

function startNewProject() {
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const ownsSubtitles=captureSubtitleRemovalOwnership(),count=State.cues.length;
  const session=openModal('開新專案',
    `<p>確定清空目前專案（含 <b>${count}</b> 條既有字幕、備註與影音）？</p>`,
    [{ label: '取消', act: () => session.close() },
     { label: '確定清空', primary: true, danger: true, act: () => {
       if(!session.isCurrent() || !ownsWorkspace() || !ownsSubtitles()) return;
       session.close({committed:true});
       return Project.startNewProject(async () => {
         const ownsClear=captureSubtitleRemovalOwnership();
         const { clearSelection, ensureTrackCount: ensureTk } = await import('./state.js');
         const { video } = await import('./dom.js');
         const { setFirstLoad } = await import('./video-renderer.js');
         const { renderAudioTracks } = await import('./mixer.js');
         const { toggleSubMode } = await import('./subtitle-model.js');
         if(!ownsClear()) return false;
         State.cues = []; State.notes = [];
         clearSelection();
         State.listTrack = 0; State.tracks = []; ensureTk(1);
         if (State.subMode) toggleSubMode();
         resetProject(); setFirstLoad(true);
         video.pause(); video.removeAttribute('src'); video.load();
         State.mediaName = null; State.mediaPath = null; State.mediaSize = 0;
         Media.reset();
         History.reset();
         const nv = $('noVideo'); if (nv) nv.style.display = '';
         emit('duration:known'); renderAudioTracks();
         emit('render:listTrackSel'); emit('render:all'); renderNotes(); drawTimeline();
         setStatus('新專案', 'ok');
       });
     } }]);
}

export {
  Project,
  ensureProjectSaved,
  isProjectGuardDone,
  resetProject,
  isProjectDirty,
  confirmDiscardUnsaved,
  openMedia,
  openProject,
  saveProject,
  saveAsProject,
  startNewProject,
  createProjectSnapshot,
  migrateProjectSchema,
  validateProjectIntegrity,
};

