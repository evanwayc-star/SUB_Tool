/* ==============================================================================
   SUB Tool — 全域狀態管理與單一真相來源 (State Management)
   ==============================================================================
   
   【架構與職責總覽】
   本檔案 (state.js) 是本專案的「資料核心 (Single Source of Truth)」。
   所有關於字幕資料 (Cues)、多媒體片段 (Clips)、軌道設定 (Tracks)、
   與專案設定 (Config) 的結構都定義於此。
   
   1. 無渲染相依性
      本檔案純粹負責狀態的讀寫與基本的 Helper Function，【絕對不可】在此檔案中
      引入 `app.js` 或直接操作 DOM (如 document.getElementById)。
      
   2. 與 History (Undo/Redo) 的配合
      專案狀態的異動，如果需要被記錄在歷史堆疊中，會交由 `history.js` 
      進行深拷貝 (Deep Copy) 保存。因此本檔案中輸出的 State 物件，
      其內層屬性必須是可序列化的 (Serializable JSON Object)。

   【維護鐵律】
============================================================================== */


/**
 * @typedef {Object} Cue
 * @property {string} id - 字幕唯一識別碼
 * @property {number} start - 起始時間 (秒)
 * @property {number} end - 結束時間 (秒)
 * @property {string} text - 字幕內文
 * @property {number} [track=0] - 所屬字幕軌索引 (0-based)
 * @property {boolean} [timed=true] - 是否具有有效時間碼
 * @property {Object} [style] - 逐句覆蓋樣式
 */

/**
 * @typedef {Object} Track
 * @property {string} name - 字幕軌名稱
 * @property {boolean} [visible=true] - 是否顯示
 * @property {boolean} [locked=false] - 是否鎖定
 * @property {number} [height] - 軌道顯示高度
 */

/**
 * @typedef {Object} VideoTrack
 * @property {string} name - 視訊軌名稱
 * @property {boolean} [visible=true] - 是否顯示
 * @property {boolean} [locked=false] - 是否鎖定
 * @property {number} [height] - 軌道高度
 */

/**
 * @typedef {Object} AppState
 * @property {Cue[]} cues - 全專案字幕列表
 * @property {Track[]} tracks - 字幕軌道定義
 * @property {VideoTrack[]} videoTracks - 視訊軌道定義
 * @property {Array} notes - 專案備忘錄
 * @property {string|null} selectedId - 單選的字幕 ID
 * @property {string[]} selectedIds - 多選的字幕 ID 集合
 * @property {number} listTrack - 當前控制台檢視的軌道
 * @property {number} fps - 專案影格率
 * @property {boolean} dropFrame - 是否使用 Drop Frame 時間碼
 */

/* SUB Tool — 全域狀態 + 軌道/影格率 模型
   State：唯一的可變狀態來源（cues 字幕、tracks 軌道、notes 備忘、選取集、fps/dropFrame、
   時間軸視窗 viewStart/pxPerSec、媒體資訊…）。各模組直接讀寫 State，再 emit 觸發重繪。
   工具：newTrack/syncTrackCount/ensureTrackCount(軌道)、snapFps/setFps(影格率，setFps 會一併
   更新 UI 並依 'df' 後綴設定 dropFrame)、newId(遞增 cue id)、isSel/cueSuffix、DESK/IS_DESKTOP(Electron 偵測)。 */
import { emit } from './events.js';
import { makeSettingsStore } from './settings-store.js';
import { repairAudioExportStreams } from './audio-routing-engine.js';
import { mergeImportedKeymap } from './keybinding-engine.js';
import { DEFAULT_PREVIEW_GUIDES, normalizePreviewGuides } from './preview-guides.js';
import { normalizePerformanceMode, resolvePerformanceProfile } from '../shared/performance-profile.cjs';
import {
  normalizeAudioLanguage,
  normalizeGroupRole,
  channelOrderForLayout,
  audioGroupDisposition,
  normalizeMonitorState,
  normalizeSourceGroups,
} from '../shared/audio-groups.cjs';

/* ===== 專案音訊路由 ====================================================
   音訊資料刻意與 Media（AudioContext、HTMLAudioElement、ffmpeg 暫存檔）分離：
   - buses 是專案層的單聲道軌；
   - sourceMaps 是每個匯入音源的來源聲道 -> bus 路由；
   - exportLayout 是專案 bus -> 匯出音訊 stream 的編組。
   sourceStream / sourceChannel 均採 0-based，畫面顯示時再 +1。
   這些 helper 只操作可序列化的 State.audioProject，讓媒體載入、時間軸與匯出可共用同一份設定。 */
// 持久 ID 是字串；內部序號也必須精確遞增，不能被載入的大數 ID 卡住。
let _audioBusSeq = 1n;
let _audioStreamSeq = 1n;

function _finiteNumber(v, fallback){ const n=Number(v); return Number.isFinite(n)?n:fallback; }
function _nonNegativeInt(v, fallback){ return Math.max(0, Math.floor(_finiteNumber(v, fallback))); }
function _cleanId(v){ return typeof v==='string' ? v.trim() : (v==null ? '' : String(v).trim()); }
function _cleanName(v, fallback){ const s=typeof v==='string'?v.trim():''; return s||fallback; }

function _reserveAudioBusId(id){
  const m=/^ab(\d+)$/i.exec(id||'');
  if(m){ const next=BigInt(m[1])+1n; if(next>_audioBusSeq) _audioBusSeq=next; }
}
function _reserveAudioStreamId(id){
  const m=/^out(\d+)$/i.exec(id||'');
  if(m){ const next=BigInt(m[1])+1n; if(next>_audioStreamSeq) _audioStreamSeq=next; }
}
function _nextAudioBusId(used){
  let id='';
  do { id='ab'+(_audioBusSeq++); } while(used.has(id));
  used.add(id); return id;
}
function _nextAudioStreamId(used){
  let id='';
  do { id='out'+(_audioStreamSeq++); } while(used.has(id));
  used.add(id); return id;
}
function _claimAudioBusId(rawId, used){
  const id=_cleanId(rawId);
  if(id&&!used.has(id)){ used.add(id); _reserveAudioBusId(id); return id; }
  return _nextAudioBusId(used);
}
function _claimAudioStreamId(rawId, used){
  const id=_cleanId(rawId);
  if(id&&!used.has(id)){ used.add(id); _reserveAudioStreamId(id); return id; }
  return _nextAudioStreamId(used);
}

function _normalBus(raw, index, used, forceName, forceId){
  raw=(raw&&typeof raw==='object')?raw:{};
  const id=_claimAudioBusId(forceId!=null?forceId:raw.id,used);
  return {
    id,
    name:_cleanName(forceName!=null?forceName:raw.name,'音訊軌 '+(index+1)),
    visible:raw.visible!==false,
    locked:!!raw.locked,
    muted:!!raw.muted,
    solo:!!raw.solo,
    volume:Math.max(0,_finiteNumber(raw.volume,1)),
    height:Math.max(24,_finiteNumber(raw.height,42))
  };
}

function _normalBusIds(value, validIds){
  const list=Array.isArray(value)?value:(value==null?[]:[value]);
  const seen=new Set(), out=[];
  for(const v of list){
    const id=_cleanId(v);
    if(id&&validIds.has(id)&&!seen.has(id)){ seen.add(id); out.push(id); }
  }
  return out;
}

function _normalChannels(value){
  if(typeof value==='number'){
    const count=_nonNegativeInt(value,0);
    return Array.from({length:count},(_,i)=>({sourceStream:0,sourceChannel:i}));
  }
  if(!Array.isArray(value)) return [];
  const out=[];
  value.forEach((raw,index)=>{
    if(raw&&typeof raw==='object'){
      out.push({
        sourceStream:_nonNegativeInt(raw.sourceStream,0),
        sourceChannel:_nonNegativeInt(raw.sourceChannel,index)
      });
    } else if(typeof raw==='number') {
      out.push({sourceStream:0,sourceChannel:_nonNegativeInt(raw,index)});
    }
  });
  const seen=new Set();
  return out.filter(ch=>{
    const key=ch.sourceStream+':'+ch.sourceChannel;
    if(seen.has(key)) return false;
    seen.add(key); return true;
  }).sort((a,b)=>a.sourceStream-b.sourceStream||a.sourceChannel-b.sourceChannel);
}

function _normalSourceStreams(rawStreams){
  if(!Array.isArray(rawStreams)||!rawStreams.length) return null;
  const out=[];
  rawStreams.forEach((raw,index)=>{
    if(!raw||typeof raw!=='object') return;
    const sourceStream=_nonNegativeInt(raw.sourceStream??raw.index,index);
    const channels=Math.max(1,_nonNegativeInt(raw.channels,1));
    const entry={sourceStream,channels};
    if(typeof raw.channelLayout==='string'&&raw.channelLayout.trim()) entry.channelLayout=raw.channelLayout.trim();
    if(typeof raw.lang==='string'&&raw.lang.trim()) entry.lang=raw.lang.trim();
    if(typeof raw.title==='string'&&raw.title.trim()) entry.title=raw.title.trim();
    if(raw.disposition&&typeof raw.disposition==='object'){
      const disp={};
      if(raw.disposition.hearing_impaired) disp.hearing_impaired=1;
      if(raw.disposition.visual_impaired) disp.visual_impaired=1;
      if(Object.keys(disp).length) entry.disposition=disp;
    }
    out.push(entry);
  });
  return out.length?out:null;
}

function _normalSourceMaps(rawMaps, buses){
  const validIds=new Set(buses.map(b=>b.id));
  const out={};
  if(!rawMaps||typeof rawMaps!=='object'||Array.isArray(rawMaps)) return out;
  for(const [rawSourceId,rawMap] of Object.entries(rawMaps)){
    const sourceId=_cleanId(rawSourceId);
    if(!sourceId) continue;
    const rawChannels=Array.isArray(rawMap)?rawMap:rawMap?.channels;
    const streams=!Array.isArray(rawMap)?_normalSourceStreams(rawMap?.streams):null;
    if(!Array.isArray(rawChannels)) { out[sourceId]={channels:[],...(streams?{streams}:{})}; continue; }
    const byKey=new Map();
    rawChannels.forEach((raw,index)=>{
      raw=(raw&&typeof raw==='object')?raw:{};
      const sourceStream=_nonNegativeInt(raw.sourceStream,0);
      const sourceChannel=_nonNegativeInt(raw.sourceChannel,index);
      const key=sourceStream+':'+sourceChannel;
      const route={
        sourceStream,
        sourceChannel,
        busIds:_normalBusIds(raw.busIds,validIds),
        gain:Math.max(0,_finiteNumber(raw.gain,1)),
        enabled:raw.enabled!==false
      };
      const prior=byKey.get(key);
      if(prior){
        // 同一來源聲道的複製路由以 busIds 表示；讀取重複列時合併，避免靜默遺失輸出。
        for(const id of route.busIds) if(!prior.busIds.includes(id)) prior.busIds.push(id);
      } else byKey.set(key,route);
    });
    const sortedChannels=[...byKey.values()].sort((a,b)=>a.sourceStream-b.sourceStream||a.sourceChannel-b.sourceChannel);
    const groups=!Array.isArray(rawMap)?normalizeSourceGroups(rawMap?.groups,sortedChannels):null;
    out[sourceId]={
      channels:sortedChannels,
      ...(streams?{streams}:{}),
      ...(groups?{groups}:{})
    };
  }
  return out;
}

function _normalExportLayout(rawLayout, buses){
  const validIds=new Set(buses.map(b=>b.id));
  const rawStreams=Array.isArray(rawLayout?.streams)?rawLayout.streams:[];
  const used=new Set(), streams=[];
  rawStreams.forEach(raw=>{
    raw=(raw&&typeof raw==='object')?raw:{};
    const layout=_cleanName(raw.layout,'mono');
    // Stream labels are optional metadata.  Keep only a trimmed string so
    // project JSON remains safe and old unnamed layouts stay unchanged.
    const name=_cleanName(raw.name,'');
    const stream={
      id:_claimAudioStreamId(raw.id,used),
      layout,
      busIds:_normalBusIds(raw.busIds,validIds)
    };
    if(name) stream.name=name;
    if(typeof raw.role==='string'&&raw.role.trim()) stream.role=normalizeGroupRole(raw.role,layout,name,raw.disposition);
    const language=normalizeAudioLanguage(raw.language);
    if(language) stream.language=language;
    const channelOrder=channelOrderForLayout(layout,raw.channelOrder);
    if(channelOrder==='sideFirst') stream.channelOrder='sideFirst';
    const disposition=audioGroupDisposition({role:stream.role,disposition:raw.disposition,layout});
    if(disposition) stream.disposition=disposition;
    if(raw.muted===true) stream.muted=true;
    if(raw.solo===true) stream.solo=true;
    if(raw.volume!=null&&Number.isFinite(Number(raw.volume))&&Math.abs(Number(raw.volume)-1)>0.0001){
      stream.volume=Math.max(0,Math.min(4,Number(raw.volume)));
    }
    if(raw.collapsed===true) stream.collapsed=true;
    const derivedFrom=_cleanId(raw.derivedFrom);
    if(derivedFrom) stream.derivedFrom=derivedFrom;
    streams.push(stream);
  });
  return {streams};
}

function _emptyAudioProject(){ return {mode:'auto',buses:[],sourceMaps:{},exportLayout:{streams:[]}}; }

/* 回傳全新的、可序列化且已去除無效 bus 參照的音訊專案物件。
   不帶參數時同時正規化 State.audioProject。 */
function normalizeAudioProject(project){
  const raw=(project&&typeof project==='object'&&!Array.isArray(project))?project:{};
  const used=new Set();
  const buses=(Array.isArray(raw.buses)?raw.buses:[]).map((bus,index)=>_normalBus(bus,index,used));
  const normalized={
    mode:raw.mode==='manual'?'manual':'auto',
    buses,
    sourceMaps:_normalSourceMaps(raw.sourceMaps,buses),
    exportLayout:_normalExportLayout(raw.exportLayout,buses)
  };
  normalized.exportLayout.streams=repairAudioExportStreams(normalized.exportLayout.streams);
  // 有 bus 卻沒有輸出設定時，使用「每條 bus 一個 mono stream」的安全預設。
  if(!normalized.exportLayout.streams.length&&buses.length){
    const streamIds=new Set();
    normalized.exportLayout.streams=buses.map(bus=>({id:_nextAudioStreamId(streamIds),layout:'mono',busIds:[bus.id]}));
  }
  if(raw.monitor&&typeof raw.monitor==='object'&&!Array.isArray(raw.monitor)){
    normalized.monitor=normalizeMonitorState(raw.monitor,normalized.exportLayout.streams);
  }
  if(arguments.length===0) return normalizeStateAudioProject(normalized);
  return normalized;
}

/* 同專案的背景 descriptor／reader 正規化保留 project 與既有 bus identity。
   匯入與 Undo 仍直接替換整份專案，舊 editor 因而照常失效。 */
function normalizeStateAudioProject(value=State.audioProject){
  const normalized=normalizeAudioProject(value),project=State.audioProject;
  if(!project || typeof project!=='object' || Array.isArray(project)) return State.audioProject=normalized;
  const existing=new Map((Array.isArray(project.buses)?project.buses:[])
    .filter(bus=>bus && typeof bus==='object').map(bus=>[bus.id,bus]));
  normalized.buses=normalized.buses.map(bus=>{
    const target=existing.get(bus.id);
    if(!target) return bus;
    for(const key of Object.keys(target)) if(!Object.hasOwn(bus,key)) delete target[key];
    return Object.assign(target,bus);
  });
  for(const key of Object.keys(project)) if(!Object.hasOwn(normalized,key)) delete project[key];
  Object.assign(project,normalized);
  return project;
}

function newAudioBus(name, id){
  const used=new Set((State.audioProject?.buses||[]).map(bus=>bus?.id).filter(Boolean));
  return _normalBus({},used.size,used,name,id);
}

function resetAudioProject(){
  _audioBusSeq=1n; _audioStreamSeq=1n;
  State.audioProject=_emptyAudioProject();
  return State.audioProject;
}

function _isDefaultMonoLayout(streams, buses){
  if(streams.length!==buses.length) return false;
  return buses.every((bus,index)=>{
    const stream=streams[index];
    return stream&&stream.layout==='mono'&&stream.busIds.length===1&&stream.busIds[0]===bus.id;
  });
}

/* 補足專案單聲道 bus（只增不減）。若輸出仍是系統預設 mono 配置，新 bus 也會加入預設輸出；
   已被使用者改成 5.1/stereo 等配置時，則不覆寫其編組。 */
function ensureAudioBusCount(count, options={}){
  return appendAudioBuses(normalizeStateAudioProject(),count,options);
}
function appendAudioBuses(project,count,options={},allocation=null){
  const wanted=_nonNegativeInt(count,0);
  const before=project.buses.slice();
  const wasDefault=_isDefaultMonoLayout(project.exportLayout.streams,before);
  let added=false;
  while(project.buses.length<wanted){
    const used=new Set(project.buses.map(bus=>bus.id));
    project.buses.push(_normalBus({},project.buses.length,used,undefined,allocation?.buses?.[project.buses.length]?.id));
    added=true;
  }
  if(added&&options.exportDefaults!==false&&(wasDefault||options.appendExportDefaults===true))
    appendAudioExportDefaults(project,{appendMissing:true},allocation);
  return added;
}

/* 補足匯出預設：每個尚未被任何 stream 使用的 project bus 都會得到一條 mono stream。
   UI 在使用者建立自訂編組後可傳 {appendMissing:false}，僅確保空設定有可用預設。 */
function ensureAudioExportDefaults(options={}){
  return appendAudioExportDefaults(normalizeStateAudioProject(),options);
}
function appendAudioExportDefaults(project,options={},allocation=null){
  const streams=project.exportLayout.streams;
  const appendMissing=options.appendMissing!==false;
  if(appendMissing || !streams.length){
    const assigned=new Set(streams.flatMap(stream=>stream.busIds));
    const used=new Set(streams.map(stream=>stream.id));
    for(const bus of project.buses){
      if(!assigned.has(bus.id)){
        const shared=allocation?.exportLayout?.streams?.find(stream=>stream.layout==='mono' && stream.busIds.length===1 && stream.busIds[0]===bus.id);
        const id=shared && !used.has(shared.id) ? shared.id : _nextAudioStreamId(used);
        used.add(id);
        streams.push({id,layout:'mono',busIds:[bus.id]});
      }
    }
  }
  return project.exportLayout;
}

/* 減少專案音軌數之後，把指向已消失 bus 的參照全部清乾淨。

   §0.8：素材聲道／專案音軌／輸出 stream 是三件事。刪掉一條專案音軌時，
   **兩個地方**會留下指向它的 id——來源聲道的 `sourceMaps[].channels[].busIds`
   與輸出編組的 `exportLayout.streams[].busIds`。漏掉任一個都不會報錯：
   配線面板看起來正常，匯出時那條 stream 卻對應到一個不存在的 bus，
   結果是靜音或聲道數不對，而且要把成品放進播放器才聽得出來。

   輸出 stream 清空後要移除，但**至少保留一條**——一條都不留的話，
   匯出會產生沒有音訊軌的檔案。

   純函式（只動傳進來的 project 物件，不碰 State）：這條規則以前住在
   audio-routing.js 的 setBusCount 裡，和對話框 DOM 綁在一起，沒有測試。 */
function pruneRemovedAudioBuses(project, removedIds){
  if(!project) return project;
  const gone = removedIds instanceof Set ? removedIds : new Set(removedIds || []);
  if(!gone.size) return project;
  const drop = ids => (Array.isArray(ids) ? ids.filter(id => !gone.has(id)) : ids);

  Object.values(project.sourceMaps || {}).forEach(map => {
    if(map && Array.isArray(map.channels))
      map.channels.forEach(route => { if(route.busIds) route.busIds = drop(route.busIds); });
  });

  const streams = project.exportLayout && project.exportLayout.streams;
  if(Array.isArray(streams)){
    streams.forEach(stream => { if(stream.busIds) stream.busIds = drop(stream.busIds); });
    project.exportLayout.streams = streams.filter((stream, index) => (stream.busIds || []).length > 0 || index === 0);
  }
  return project;
}

/* 為指定音源建立不覆寫既有設定的一對一路由。channels 可為聲道數字或
   [{sourceStream,sourceChannel}]；兩個索引皆為 0-based。auto 模式會依聲道數自動補足 bus。 */
function registerAudioSource(rawProject,audioSourceId,channels,options={},allocation=null){
  // 同次 runtime 註冊的 allocation 供編輯基準／草稿重播，不可各自重新產生 ID。
  const sourceId=_cleanId(audioSourceId);
  const project=normalizeAudioProject(rawProject);
  if(!sourceId) return project;
  const descriptors=_normalChannels(channels);
  if((project.mode==='auto'||options.forceBusCount===true)&&options.ensureBuses!==false)
    appendAudioBuses(project,descriptors.length,options,allocation);
  // Replay the inheritance intent against each editor's own project, so a live
  // routing draft cannot leak into its committed baseline or be lost on cancel.
  const inherited=project.sourceMaps[_cleanId(options.copyFromSourceId)];
  const existing=options.reset?[]:(inherited?.channels||project.sourceMaps[sourceId]?.channels||[]);
  const existingStreams=_normalSourceStreams(options.streams) || _normalSourceStreams(inherited?.streams) || _normalSourceStreams(project.sourceMaps[sourceId]?.streams);
  const existingGroups=options.reset?null:(inherited?.groups||project.sourceMaps[sourceId]?.groups||null);
  const byKey=new Map(existing.map(route=>[route.sourceStream+':'+route.sourceChannel,route]));
  descriptors.forEach((channel,index)=>{
    const key=channel.sourceStream+':'+channel.sourceChannel;
    if(!byKey.has(key)){
      const bus=project.buses[index];
      byKey.set(key,{sourceStream:channel.sourceStream,sourceChannel:channel.sourceChannel,busIds:bus?[bus.id]:[],gain:1,enabled:true});
    }
  });
  const sortedChannels=[...byKey.values()].sort((a,b)=>a.sourceStream-b.sourceStream||a.sourceChannel-b.sourceChannel);
  const normalizedGroups=normalizeSourceGroups(existingGroups,sortedChannels);
  project.sourceMaps[sourceId]={
    channels:sortedChannels,
    ...(existingStreams?{streams:existingStreams}:{}),
    ...(normalizedGroups?{groups:normalizedGroups}:{})
  };
  return normalizeAudioProject(project);
}
function ensureAudioSourceMap(audioSourceId,channels,options={},onRegistered=null){
  const sourceId=_cleanId(audioSourceId);
  if(!sourceId) return null;
  const project=normalizeStateAudioProject(registerAudioSource(State.audioProject,sourceId,channels,options));
  // Capture the exact allocation before synchronous listeners can edit it.
  if(typeof onRegistered==='function' && onRegistered({project,sourceId,channels,options})===false) return null;
  emit('audio:sourceRegistered',{project,sourceId,channels,options});
  return State.audioProject.sourceMaps[sourceId];
}

/* 取得單一來源聲道的 route；不存在（或尚未匯入此音源）時回傳 null。 */
function routeForChannel(audioSourceId, sourceStream=0, sourceChannel=0){
  const sourceId=_cleanId(audioSourceId);
  if(!sourceId) return null;
  const project=normalizeStateAudioProject();
  const stream=_nonNegativeInt(sourceStream,0);
  const channel=_nonNegativeInt(sourceChannel,0);
  return project.sourceMaps[sourceId]?.channels.find(route=>
    route.sourceStream===stream&&route.sourceChannel===channel
  )||null;
}

const WAVE_GAIN_PRESETS = Object.freeze([1, 2, 4, 8, 16, 32, 'auto']);
function normalizeWaveGain(value) {
  if (value === 'auto') return 'auto';
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 1) return 1;
  return Math.min(32, Math.round(n * 100) / 100);
}

const State = {
  cues: [],            // {id,start,end,text,track}
  tracks: [],          // 字幕軌道
  notes: [],           // 備註 {id,time,text,done}
  trackCount: 0,       // = tracks.length（同步用）
  listTrack: 0,        // 字幕列表顯示的軌道
  fps: 24,
  dropFrame: false,
  duration: 0,
  // 外部音訊素材的最右緣（時間軸秒數）。它是 Media runtime registry 的可讀摘要，
  // 讓 sequence.js 不必反向 import media.js，也不會在移動／刪除影片片段時把
  // 時間軸長度縮回影片結尾。
  externalAudioEnd: 0,
  // 僅保存外部音訊的可編輯資料（不含 Audio / Web Audio / 波形等 runtime 物件）。
  // Media 每次編輯時同步它，供 History 還原幾何與靜音狀態。
  externalAudioState: [],
  autoSelect: false,   // 播放時是否自動選取對應字幕
  // 滑鼠點選／拖曳到新時間點時，true＝定位後暫停；false＝保持目前播放。
  // 屬於程式偏好，不寫入 .subtool 專案。
  pointerSeekPauses: false,
  selectedId: null,    // 主選取（鍵盤/IO 對象）
  selectedIds: [],     // 多選集合
  activeEdge: 'start', // 上下鍵步進中目前停在 start 或 end
  activeId: null,      // 目前播放位置對應的字幕
  pxPerSec: 80,
  waveGain: 1,         // 時間軸音波視覺放大倍率：1..32 或 'auto'（僅影響顯示，不改變播放與匯出音量）
  viewStart: 0,        // 時間軸左緣對應秒數
  // 輸出範圍（播放器的 [In]／[Out]）；必須是可復原的專案狀態。
  exportIn: null,
  exportOut: null,
  inPoint: null,       // I 標記但尚未 O 的暫存起點
  subMode: false,      // 上字幕模式（O 後自動前進到下一句）
  mediaName: null,
  mediaSize: 0,
  videoWidth: 0,
  videoHeight: 0,
  projectCanvas: null, // null = source-derived canvas; explicit dimensions belong to the project.
  recognitionTerms: [],
  sceneCuts: [],       // 隨專案保存的母素材來源切鏡紀錄（[{path,name,size,cuts:[{t,s}]}]），下次開啟免重算。
  muted:false, lastVol:1,
  mediaPath:null,
  clipboard:[],  // copied cues for paste
  overwriteMode: false, // 允許重疊（不可覆蓋/可覆蓋）
  overwriteKeep: true,  // 可覆蓋模式下：true=保留被包含句, false=刪除被包含句
  // 播放器監看用疊層。這是使用者偏好，不屬於專案／匯出資料，故只由 config 保存。
  safeFrame: false,
  previewGuides: { ...DEFAULT_PREVIEW_GUIDES },
  timecodeWatermark: false,
  // 鏡頭切換輔助（顯示切鏡標記線、拖曳吸附、I/O 打點微距貼齊格數與靈敏度）。
  sceneCutGuides: true,
  sceneCutSnap: true,
  sceneCutIoSnapFrames: 0,
  sceneCutSensitivity: 'medium',
  // 切鏡防跨鏡檢查規則（偵測容許範圍 ±N 格、切鏡前保留 N 格收、切鏡後保留 N 格進）。
  sceneCutQcDangerFrames: 4,
  sceneCutQcOutGapFrames: 2,
  sceneCutQcInGapFrames: 0,
  // 離線語音能量起訖吸附與對齊規則（I/O 即時吸附開關、搜尋範圍 ±N 格、開口前留 N 格、收尾後延 N 格）。
  speechIoSnap: false,
  speechSnapRangeFrames: 12,
  speechLeadInFrames: 2,
  speechTailOutFrames: 4,
  mixerDetached: false, // 桌面版音量表是否以獨立 OS 視窗彈出（可移至副螢幕或主視窗外）
  previewMode: 'smooth',
  monitorPlaybackRate: 1, // 此次使用期間選定的監看倍率，獨立於片段變速及 JKL 穿梭。
  activeTrackKind: 'sub', // 目前焦點軌道類型：'sub' | 'video' | 'audio'
  activeSubTrack: 0,      // 目前選取的字幕軌道（用於上下鍵導航）
  clips: [],            // 影片序列（時間軸上的影片區塊，含 vtrack 視訊轨）：見 sequence.js
  selectedClipId: null, // 目前選取的主影片段（點選後可用上下鍵切換、Del 刪除；多選時為錨點）
  selectedClipIds: [],  // 多選的影片段 ID 集合
  selectedAudioClipId: null, // 目前選取的外部音訊素材（與影片／字幕選取互斥）
  clipRippleMove: false, // 影片移動模式：false＝僅移動選取項目；true＝同軌後面片段一起前後移動（拖曳時按 Shift 臨時切換）
  videoTracks: [{name:'視訊軌 1',visible:true,locked:false}], // 視訊軌（獨立成列，比照字幕軌 tracks[]；索引越大越上層＝越優先覆蓋）
  vtracksCollapsed: false, // 是否收合視訊軌區塊
  timelineTrackFilter: 'all', // 時間軸軌道檢視篩選：'all' | 'audio' | 'sub'（純檢視切換，不改實際播放與輸出）
  timelineLangTab: '',    // 時間軸語言工作區分頁：''＝全部｜'cmn'／'eng'／'yue'…（純檢視與監聽對齊，不計 dirty）
  timelineSequences: [],  // 多版本序列時間軸清單（如主時間軸、修剪版、英語版本等獨立序列）
  activeSequenceId: 'seq1', // 目前作用中的時間軸版本 ID
  timelineAudioSplitH: null, // 使用者手動拖曳音軌／字幕分界線的高度（px；null 為自動配置）
  subtitleGroupCollapsed: {}, // 字幕語言分組在時間軸是否摺疊：{ 'subgrp:CH_國語': true }
  audioLanguageCollapsed: {}, // 音軌發音語言分組在時間軸／混音器是否摺疊：{ 'lang:eng': true }
  audioHiddenLanes: {}, // 時間軸手動隱藏的音軌列：{ 'group:out2': true }（純檢視，不影響配線與匯出）
  audioOnlyMonitoredByLang: {}, // 音軌語言分組「只看監聽」模式：{ 'lang:eng': true }（純檢視，自動跟隨監聽）
  audioExpanded: {},    // 音訊軌（每音源一列）是否展開成各聲道控制列：{ srcId: true }
  audioProject: _emptyAudioProject(), // 專案音訊 bus / 來源路由 / 匯出 stream（不存 Media runtime）
  performanceMode: 'auto', // 'auto' | 'balanced' | 'low-spec'
  hardwareInfo: null,   // { cpuCount, totalMemBytes } 由桌面 status 或瀏覽器硬體資訊填入
};
/* 軌道工具 */
function newTrack(name, language, options = {}){
  const lang=normalizeAudioLanguage(language);
  const audioLang=normalizeAudioLanguage(options?.audioLanguage);
  const group=typeof options?.group==='string'?options.group.trim().slice(0,64):undefined;
  return {
    name:name||('軌道 '+(State.tracks.length+1)),
    visible:true,
    locked:false,
    ...(lang?{language:lang}:{}),
    ...(audioLang?{audioLanguage:audioLang}:{}),
    ...(group!==undefined?{group}:{}),
  };
}
function syncTrackCount(){ State.trackCount=State.tracks.length; }
/* 視訊軌工具（比照字幕軌）：newVideoTrack 建一條、ensureVideoTrackCount 補足數量（只增不減）、
   videoTrackVisible 顯示查詢、resetVideoTracks 回到單軌初始。索引 0＝最底/基底，越大越上層。 */
function newVideoTrack(name){ return {name:name||('視訊軌 '+(State.videoTracks.length+1)),visible:true,locked:false}; }
function ensureVideoTrackCount(n){ let added=false; while(State.videoTracks.length<n){ State.videoTracks.push(newVideoTrack()); added=true; } return added; }
function videoTrackVisible(i){ return !State.videoTracks[i] || State.videoTracks[i].visible!==false; }
function resetVideoTracks(){ State.videoTracks=[{name:'視訊軌 1',visible:true,locked:false}]; }
/* 允許的影格率（下拉選單） */
const FPS_SET=[23.976,24,25,29.97,30];
function snapFps(v){ let best=24,bd=1e9; for(const f of FPS_SET){const d=Math.abs(f-v);if(d<bd){bd=d;best=f;}} return best; }
// A1：純函式 — 只改 State、零 DOM 相依，可在 node 環境單元測試
let fpsRevision=0;
function getFpsRevision(){ return fpsRevision; }
function applyFps(v){
  fpsRevision+=1; // 同值的明確選擇也會撤銷背景 FPS 初始化權。
  let df=false;
  if(typeof v==='string'&&v.endsWith('df')){ df=true; v=parseFloat(v); }
  State.fps=snapFps(typeof v==='number'?v:parseFloat(v)||24); State.dropFrame=df;
  return { fps:State.fps, dropFrame:State.dropFrame };
}
// 套用後發出事件；DOM 同步（fpsSel/tcCur/tcDur）改由 app.js 的 'fps:changed' 訂閱負責，
// 切斷 state.js → dom.js 的隱性相依。
function setFps(v){ const r=applyFps(v); emit('fps:changed', r); return r; }
function ensureTrackCount(n){ 
  let added = false;
  while(State.tracks.length<n){ State.tracks.push(newTrack()); added = true; }
  syncTrackCount();
  return added;
}
function trackVisible(i){ return !State.tracks[i] || State.tracks[i].visible!==false; }
let cueSeq = 1;
const newId = () => 'c' + (cueSeq++);

/* 桌面 (Electron) 整合：偵測 preload 暴露的 window.subtool */
const _subtool = (typeof window !== 'undefined') ? window.subtool : null;
const DESK = (_subtool && _subtool.isDesktop) ? _subtool : null;
const IS_DESKTOP = !!DESK;

/* 設定的落點（桌面 IPC vs localStorage）已收斂到 settings-store.js。
   這裡只剩「哪些欄位、什麼型別」——而且【只寫一份】，不再桌面／網頁各一份。 */
const _settings = makeSettingsStore(DESK);

/* conf 物件 → State 的欄位映射。抽成純函式：以前這段在 loadConfig 裡寫了兩次
   （DESK 一份、localStorage 一份），改欄位漏改一處就會兩邊行為不一致。 */
function applyConfig(conf) {
  if (!conf || typeof conf !== 'object') return;
  if (typeof conf.autoSelect === 'boolean') State.autoSelect = conf.autoSelect;
  if (typeof conf.pointerSeekPauses === 'boolean') State.pointerSeekPauses = conf.pointerSeekPauses;
  if (typeof conf.overwriteMode === 'boolean') State.overwriteMode = conf.overwriteMode;
  if (typeof conf.overwriteKeep === 'boolean') State.overwriteKeep = conf.overwriteKeep;
  if (typeof conf.clipRippleMove === 'boolean') State.clipRippleMove = conf.clipRippleMove;
  if (typeof conf.safeFrame === 'boolean') State.safeFrame = conf.safeFrame;
  if (conf.previewGuides && typeof conf.previewGuides === 'object') {
    State.previewGuides = normalizePreviewGuides({
      ...State.previewGuides,
      ...conf.previewGuides,
      subtitleBaselineCoord: conf.previewGuides.subtitleBaselineCoord,
    });
  }
  if (typeof conf.timecodeWatermark === 'boolean') State.timecodeWatermark = conf.timecodeWatermark;
  if (typeof conf.sceneCutGuides === 'boolean') State.sceneCutGuides = conf.sceneCutGuides;
  if (typeof conf.sceneCutSnap === 'boolean') State.sceneCutSnap = conf.sceneCutSnap;
  if (Number.isInteger(conf.sceneCutIoSnapFrames) && conf.sceneCutIoSnapFrames >= 0 && conf.sceneCutIoSnapFrames <= 8) {
    State.sceneCutIoSnapFrames = conf.sceneCutIoSnapFrames;
  }
  if (['high', 'medium', 'low'].includes(conf.sceneCutSensitivity)) {
    State.sceneCutSensitivity = conf.sceneCutSensitivity;
  }
  if (Number.isInteger(conf.sceneCutQcDangerFrames) && conf.sceneCutQcDangerFrames >= 1 && conf.sceneCutQcDangerFrames <= 12) {
    State.sceneCutQcDangerFrames = conf.sceneCutQcDangerFrames;
  }
  if (Number.isInteger(conf.sceneCutQcOutGapFrames) && conf.sceneCutQcOutGapFrames >= 0 && conf.sceneCutQcOutGapFrames <= 6) {
    State.sceneCutQcOutGapFrames = conf.sceneCutQcOutGapFrames;
  }
  if (Number.isInteger(conf.sceneCutQcInGapFrames) && conf.sceneCutQcInGapFrames >= 0 && conf.sceneCutQcInGapFrames <= 6) {
    State.sceneCutQcInGapFrames = conf.sceneCutQcInGapFrames;
  }
  // 語音對齊 UI 已移除：啟動時固定關閉，避免舊設定檔靜默啟用 I/O 語音吸附
  State.speechIoSnap = false;
  if (Number.isInteger(conf.speechSnapRangeFrames) && conf.speechSnapRangeFrames >= 4 && conf.speechSnapRangeFrames <= 36) {
    State.speechSnapRangeFrames = conf.speechSnapRangeFrames;
  }
  if (Number.isInteger(conf.speechLeadInFrames) && conf.speechLeadInFrames >= 0 && conf.speechLeadInFrames <= 8) {
    State.speechLeadInFrames = conf.speechLeadInFrames;
  }
  if (Number.isInteger(conf.speechTailOutFrames) && conf.speechTailOutFrames >= 0 && conf.speechTailOutFrames <= 12) {
    State.speechTailOutFrames = conf.speechTailOutFrames;
  }
  if (conf.previewMode === 'smooth' || conf.previewMode === 'original') State.previewMode = conf.previewMode;
  if (typeof conf.mixerDetached === 'boolean') State.mixerDetached = conf.mixerDetached;
  if (conf.performanceMode !== undefined) State.performanceMode = normalizePerformanceMode(conf.performanceMode);
  if (conf.waveGain !== undefined) State.waveGain = normalizeWaveGain(conf.waveGain);
  if (conf.subtitleDictionary && typeof conf.subtitleDictionary === 'object'
      && Array.isArray(conf.subtitleDictionary.entries)
      && conf.subtitleDictionary.entries.every(item => typeof item === 'string')
      && typeof conf.subtitleDictionary.includeUnsupported === 'boolean') {
    State.subtitleDictionary = {
      entries: [...new Set(conf.subtitleDictionary.entries.filter(Boolean))],
      includeUnsupported: conf.subtitleDictionary.includeUnsupported,
    };
  }
}

function getHardwareInfo() {
  if (State.hardwareInfo && typeof State.hardwareInfo === 'object') return State.hardwareInfo;
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const cpuCount = Number(nav?.hardwareConcurrency) || null;
  const devMemGiB = Number(nav?.deviceMemory) || null;
  return {
    cpuCount,
    totalMemBytes: devMemGiB ? devMemGiB * 1024 * 1024 * 1024 : null,
  };
}

function getPerformanceProfile() {
  const hw = getHardwareInfo();
  return resolvePerformanceProfile({
    mode: State.performanceMode,
    cpuCount: hw.cpuCount,
    totalMemBytes: hw.totalMemBytes,
  });
}

function syncPerformanceModeClass() {
  const profile = getPerformanceProfile();
  if (typeof document !== 'undefined' && document.body?.classList) {
    document.body.classList.toggle('low-spec', !!profile.lowSpec);
  }
  return profile;
}

function setHardwareInfo(info) {
  if (!info || typeof info !== 'object') return getPerformanceProfile();
  const cpuCount = Number(info.cpuCount);
  const totalMemBytes = Number(info.totalMemBytes);
  if ((Number.isFinite(cpuCount) && cpuCount > 0) || (Number.isFinite(totalMemBytes) && totalMemBytes > 0)) {
    State.hardwareInfo = {
      cpuCount: Number.isFinite(cpuCount) && cpuCount > 0 ? cpuCount : null,
      totalMemBytes: Number.isFinite(totalMemBytes) && totalMemBytes > 0 ? totalMemBytes : null,
    };
  }
  return syncPerformanceModeClass();
}

async function loadConfig() {
  applyConfig(await _settings.load('config'));
}

function saveConfig() {
  return _settings.save('config', {
    autoSelect: State.autoSelect,
    pointerSeekPauses: State.pointerSeekPauses,
    overwriteMode: State.overwriteMode,
    overwriteKeep: State.overwriteKeep,
    clipRippleMove: State.clipRippleMove,
    safeFrame: State.safeFrame,
    previewGuides: normalizePreviewGuides(State.previewGuides),
    timecodeWatermark: State.timecodeWatermark,
    sceneCutGuides: State.sceneCutGuides,
    sceneCutSnap: State.sceneCutSnap,
    sceneCutIoSnapFrames: State.sceneCutIoSnapFrames,
    sceneCutSensitivity: State.sceneCutSensitivity,
    sceneCutQcDangerFrames: State.sceneCutQcDangerFrames,
    sceneCutQcOutGapFrames: State.sceneCutQcOutGapFrames,
    sceneCutQcInGapFrames: State.sceneCutQcInGapFrames,
    speechIoSnap: State.speechIoSnap,
    speechSnapRangeFrames: State.speechSnapRangeFrames,
    speechLeadInFrames: State.speechLeadInFrames,
    speechTailOutFrames: State.speechTailOutFrames,
    mixerDetached: !!State.mixerDetached,
    previewMode: State.previewMode,
    performanceMode: normalizePerformanceMode(State.performanceMode),
    waveGain: normalizeWaveGain(State.waveGain),
    ...(State.subtitleDictionary && Array.isArray(State.subtitleDictionary.entries)
      ? { subtitleDictionary: State.subtitleDictionary }
      : {}),
  });
}

State.defaultKeymap = {
  // 單按 Enter 留給目前視窗確認或編輯欄位完成輸入。
  'toggle_play_pause': [{key:' '}],
  'rewind': [{key:'j'}],
  'pause': [{key:'k'}],
  'forward': [{key:'l'}],
  'jog_shuttle_back': [],
  'jog_shuttle_fwd': [],
  'toggle_jog_shuttle': [],
  'shuttle_step_down': [],
  'shuttle_step_up': [],
  'zoom_out': [{key:'1'}, {key:'-'}, {code:'NumpadSubtract'}],
  'zoom_in': [{key:'2'}, {key:'='}, {key:'+'}, {code:'NumpadAdd'}],
  'zoom_fit': [{key:'`'}, {key:'\\'}, {code:'NumpadMultiply'}],
  // 主鍵盤與數字鍵盤分離：數字鍵盤一律以 code（NumpadX）綁定，主鍵盤數字以 key 綁定。
  // matchAction（keyboard.js）配合此約定：含 code 的綁定只比對 code；
  // 數字鍵盤產生的字元鍵不會命中 key 綁定（所以 zoom_in 的 '2' 只吃主鍵盤 2）。
  'prev_cue_5f': [{code:'Numpad5'}],
  'next_cue_5f': [{code:'Numpad2'}],
  'toggle_history': [{code:'Numpad7'}],
  'toggle_notes': [{code:'Numpad8'}],
  'toggle_check_panel': [{code:'Numpad9'}],
  'search': [{key:'f', ctrl:true}],
  'toggle_sub_mode': [{key:'y',shift:true}],
  'set_in': [{key:'i'}, {key:'q'}],
  'set_out': [{key:'o'}, {key:'w'}],
  'exp_in': [{key:'['}],
  'exp_out': [{key:']'}],
  'exp_clear': [],
  'nudge_left_1f': [{key:'arrowleft'}],
  'nudge_left_1s': [{key:'arrowleft', shift:true}],
  'nudge_left_5s': [{key:'arrowleft', ctrl:true, shift:true}],
  'nudge_right_1f': [{key:'arrowright'}],
  'nudge_right_1s': [{key:'arrowright', shift:true}],
  'nudge_right_5s': [{key:'arrowright', ctrl:true, shift:true}],
  'prev_note': [{key:'arrowleft', ctrl:true}],
  'next_note': [{key:'arrowright', ctrl:true}],
  'prev_scene_cut': [{key:'arrowleft', alt:true}],
  'next_scene_cut': [{key:'arrowright', alt:true}],
  'seek_home': [{key:'home'}, {key:'arrowup', shift:true}],
  'seek_end': [{key:'end'}, {key:'arrowdown', shift:true}],
  'step_boundary_prev': [{key:'arrowup'}, {key:'e'}],
  'step_boundary_next': [{key:'arrowdown'}, {key:'d'}],
  'first_cue': [{key:'arrowup', ctrl:true, shift:true}],
  'last_cue': [{key:'arrowdown', ctrl:true, shift:true}],
  'prev_cue': [{key:'arrowup', ctrl:true}],
  'next_cue': [{key:'arrowdown', ctrl:true}],
  'jump_prev_untimed_or_overlap': [{key:'y'}],
  'next_subtitle_track': [{key:'tab'}],
  'prev_subtitle_track': [{key:'tab', shift:true}],
  'jump_cue_start': [{key:'a'}],
  'jump_cue_end': [{key:'s'}],
  'select_all': [{key:'a', ctrl:true}],
  'save_project': [{key:'s', ctrl:true}],
  'save_as': [{key:'s', ctrl:true, shift:true}],
  'delete_selected': [{key:'delete'}],
  'cancel': [{key:'escape'}],
  'confirm': [{key:'enter'}],
  'edit_selected_cue': [{key:'f2'}],
  'newline': [{key:'enter', shift:true}],
  'split_cue': [{key:'enter', ctrl:true}],
  'shift_timecode': [{key:'p'}],
  'undo': [{key:'z', ctrl:true}],
  'redo': [{key:'z', ctrl:true, shift:true}],
  'toggle_auto_select': [{key:'z'}],
  'toggle_overwrite': [{key:'x'}],
  'toggle_overwrite_keep': [{key:'c'}],
  'copy_cues': [{key:'c', ctrl:true}],
  'paste_cues': [{key:'v', ctrl:true}],
  'select_current': [{key:'g'}],
  'add_note': [{key:'v'}],
  'add_note_card': [{key:'m'}],
  'add_note_translate': [{key:'n'}],
  'split_clip': [{key:'k', ctrl:true}], // 在播放點切割影片段（影片序列）
  'toggle_safe_frame': [{key:'h', ctrl:true}],
  'toggle_timecode_watermark': [{key:'g', ctrl:true}],
  'toggle_mixer': [{key:'r'}],
  'scroll_playhead': [{key:'u'}],
  'screenshot': [{key:'t'}],
  'screenshot_tc': [{key:'t', ctrl:true}],
  'playhead_ocr': [{key:'e', ctrl:true}],
  'export_video': [{key:'/'}],          // 匯出影片（交付清單）
  /* 監控匯出佇列（桌面版）。`.` 是兩個視窗之間的【切換鍵】：
     主視窗按 . → 佇列監控到前面；佇列監控按 . → 主視窗到前面（見 electron/queue.html）。
     兩邊要綁同一個鍵才有「切換」的手感，改動時請一起改。
     ── 它是可列印字元，但 keyboard.js 在 INPUT／TEXTAREA／contentEditable
        都會先 return，所以打字時不會誤觸。 */
  'open_queue_monitor': [{key:'.'}],
  'copy_style': [{key:'c', ctrl:true, shift:true}],
  'paste_style': [{key:'v', ctrl:true, shift:true}],
};
State.keymap = JSON.parse(JSON.stringify(State.defaultKeymap));

async function loadKeys() {
  const loaded = await _settings.load('keys');
  if (loaded && Object.keys(loaded).length > 0) {
    try {
      const candidate = structuredClone(loaded.keymap || loaded);
      _migrateKeymap(candidate);
      State.keymap = mergeImportedKeymap(State.defaultKeymap, candidate).keymap;
    }
    catch { State.keymap = structuredClone(State.defaultKeymap); }
    _migrateKeymap(State.keymap);
  }
}

/* 鍵位遷移（v4.4.2 主鍵盤/數字鍵盤分離）：舊存檔裡的「舊版預設綁定」改為新的 Numpad code 形式。
   只在綁定仍等於舊版預設值時轉換，使用者自訂過的一律不動。 */
function _migrateKeymap(km){
  const OLD = {
    toggle_history:     '[{"key":"7"}]',
    toggle_notes:       '[{"key":"8"}]',
    toggle_check_panel: '[{"key":"9"}]',
    prev_cue_5f:        '[{"key":"5","code":"Numpad5"}]',
    next_cue_5f:        '[{"key":"2","code":"Numpad2"}]',
  };
  for(const [act, oldJson] of Object.entries(OLD)){
    try{
      if(JSON.stringify(km[act]) === oldJson)
        km[act] = JSON.parse(JSON.stringify(State.defaultKeymap[act]));
    }catch(e){}
  }
  // 舊的 confirm 已移除；確認與編輯由目前視窗處理。
  delete km.confirm;
}

function saveKeys(keymap = State.keymap) {
  return _settings.save('keys', keymap);
}

function isSel(id){ return State.selectedIds.includes(id); }
function isClipSel(id){ return State.selectedClipIds.includes(id) || State.selectedClipId === id; }

/* 選取狀態的單一入口。這裡守兩條【真的不變量】，以前它們散在約 97 個裸賦值裡
   由各處自行維持：

     ① 三種選取互斥 —— 字幕（selectedId/selectedIds）、視訊片段（selectedClipId）、
        音訊片段（selectedAudioClipId）不可同時有值。漏清一個，
        Delete 或 Ctrl+K 就會作用在使用者以為沒選中的東西上。
     ② activeTrackKind 必須與被選中的 id 同類，否則鍵盤導航（↑／↓）會跳到別種軌。

   典型呼叫：
     setSelection({ kind:'sub',   ids:[a,b], primary:b })  多選字幕
     setSelection({ kind:'video', ids:clipId })            選一個視訊片段
     setSelection({ kind:'audio', ids:[] })                切到音訊軌並清空選取

   注意：這裡【只管狀態】，不重繪。呼叫端仍要自己叫 refreshSelectionUI() 等，
   維持與既有程式碼相同的節奏（一次操作可能改多項狀態後才重繪一次）。 */
export const SELECTION_KINDS = new Set(['sub', 'video', 'audio']);
export const FOCUS_INDEX_FIELD = { sub: 'listTrack', video: 'activeVtrack', audio: 'activeAudioTrackId' };

export function applySelection(state, { kind = null, ids = [], primary } = {}) {
  const k = SELECTION_KINDS.has(kind) ? kind : null;
  const rawList = Array.isArray(ids) ? ids.filter(v => v != null) : (ids == null ? [] : [ids]);
  const list = [...new Set(rawList)];

  state.selectedIds = k === 'sub' ? list : [];
  state.selectedId = k === 'sub' ? (primary !== undefined ? primary : (list.length ? list[list.length - 1] : null)) : null;
  state.selectedClipIds = k === 'video' ? list : [];
  state.selectedClipId = k === 'video'
    ? (primary !== undefined && (primary === null || list.includes(primary))
      ? primary
      : (list.length ? list[list.length - 1] : null))
    : null;
  state.selectedAudioClipId = k === 'audio' ? (list.length ? list[0] : null) : null;

  if (k) state.activeTrackKind = k;
  return state;
}

export function deselectItem(state, kind, id) {
  if (!SELECTION_KINDS.has(kind)) return state;
  if (kind === 'sub') {
    if (id == null) {
      state.selectedIds = [];
      state.selectedId = null;
      return state;
    }
    if (!state.selectedIds.includes(id) && state.selectedId !== id) return state;
    state.selectedIds = state.selectedIds.filter(x => x !== id);
    if (state.selectedId === id) {
      state.selectedId = state.selectedIds[state.selectedIds.length - 1] ?? null;
    }
    return state;
  }

  if (kind === 'video') {
    if (id == null) {
      state.selectedClipIds = [];
      state.selectedClipId = null;
      return state;
    }
    const prevIds = Array.isArray(state.selectedClipIds) ? state.selectedClipIds : [];
    if (!prevIds.includes(id) && state.selectedClipId !== id) return state;
    state.selectedClipIds = prevIds.filter(x => x !== id);
    if (state.selectedClipId === id) {
      state.selectedClipId = state.selectedClipIds[state.selectedClipIds.length - 1] ?? null;
    }
    return state;
  }

  if (id == null || state.selectedAudioClipId === id) {
    state.selectedAudioClipId = null;
  }
  return state;
}

export function pruneSelections(state) {
  if (!state) return state;
  const aliveCues = new Set((state.cues || []).map(c => c?.id).filter(Boolean));
  const ids = (state.selectedIds || []).filter(id => aliveCues.has(id));
  state.selectedIds = ids;
  state.selectedId = aliveCues.has(state.selectedId) ? state.selectedId : (ids[0] ?? null);

  const aliveClips = new Set((state.clips || []).map(c => c?.id).filter(Boolean));
  const rawClipIds = Array.isArray(state.selectedClipIds) && state.selectedClipIds.length
    ? state.selectedClipIds
    : (state.selectedClipId ? [state.selectedClipId] : []);
  const clipIds = [...new Set(rawClipIds.filter(id => aliveClips.has(id)))];
  state.selectedClipIds = clipIds;
  state.selectedClipId = aliveClips.has(state.selectedClipId) ? state.selectedClipId : (clipIds[clipIds.length - 1] ?? null);

  const rawAudioClips = Array.isArray(state.externalAudioState)
    ? state.externalAudioState
    : (Array.isArray(state.externalAudioState?.clips) ? state.externalAudioState.clips : null);
  if (state.selectedAudioClipId != null && rawAudioClips) {
    const target = String(state.selectedAudioClipId);
    const hasSelectedAudio = rawAudioClips.some(item =>
      item && (
        String(item.id || '') === target
        || String(item.audioSourceId || '') === target
        || (item.audioSourceId && `external:${item.audioSourceId}` === target)
        || String(item.audioSrc || '') === target
        || String(item.source || '') === target
      )
    );
    if (!hasSelectedAudio) {
      state.selectedAudioClipId = null;
      if (state.activeTrackKind === 'audio') state.activeTrackKind = 'sub';
    }
  }
  return state;
}

export function focusTrack(state, kind, index) {
  if (!SELECTION_KINDS.has(kind)) return state;
  state.activeTrackKind = kind;
  if (index !== undefined) {
    const field = FOCUS_INDEX_FIELD[kind];
    if (field) state[field] = index;
  }
  return state;
}

function setSelection({ kind = null, ids = [], primary } = {}){
  return applySelection(State, { kind, ids, primary });
}

/* 清空三種選取但【保留】activeTrackKind——點時間軸空白處的語意是
   「取消選取，但這一軌仍是目前焦點軌」（見 docs/開發與驗證.md §4.13）。 */
function clearSelection(){ return setSelection({ kind: null }); }

/* 只放掉其中一種選取，其他兩種不動。 */
function deselect(kind, id){
  return deselectItem(State, kind, id);
}

/* 字幕集合變動後（undo/redo、刪除、匯入）把選取修剪回仍然存在的 id。 */
function pruneSelection(){
  return pruneSelections(State);
}

/* 只換焦點軌類別，不動任何選取——點軌道列頭的語意。 */
function focusTrackKind(kind, index){
  return focusTrack(State, kind, index);
}

function cueSuffix(c){
  if(!c) return '';
  const tk=c.track||0;
  const name=State.tracks[tk]?.name||('軌道 '+(tk+1));
  const sorted=State.cues.filter(x=>(x.track||0)===tk);
  const idx=sorted.findIndex(x=>x.id===c.id);
  return ` - ${name} - 第${idx+1}句`;
}

function cuesHistorySuffix(cues, trk = null){
  const list = Array.isArray(cues) ? cues.filter(Boolean) : [];
  if(list.length === 1) return cueSuffix(list[0]);
  if(list.length > 1){
    const trackIds = [...new Set(list.map(c => c.track || 0))];
    if(trackIds.length === 1){
      const tk = trackIds[0];
      const name = State.tracks[tk]?.name || ('軌道 ' + (tk + 1));
      const sorted = State.cues.filter(x => (x.track || 0) === tk);
      const nums = list
        .map(c => sorted.findIndex(x => x.id === c.id) + 1)
        .filter(n => n > 0)
        .sort((a, b) => a - b);
      if(nums.length){
        return nums.length <= 3
          ? ` - ${name} - 第${nums.join('、')}句`
          : ` - ${name} - 第${nums[0]}句等 ${list.length} 句`;
      }
    }
    return `（${list.length} 句）`;
  }
  if(trk){
    const idx = State.tracks.indexOf(trk);
    const name = trk.name || (idx >= 0 ? '軌道 ' + (idx + 1) : '軌道');
    return ` - ${name}（全軌）`;
  }
  return '';
}

export { State, newTrack, syncTrackCount, newVideoTrack, ensureVideoTrackCount, videoTrackVisible, resetVideoTracks,
  newAudioBus, normalizeAudioProject, resetAudioProject, ensureAudioBusCount, ensureAudioExportDefaults,
  ensureAudioSourceMap, registerAudioSource, routeForChannel, pruneRemovedAudioBuses,
  WAVE_GAIN_PRESETS, normalizeWaveGain,
  FPS_SET, snapFps, applyFps, setFps, getFpsRevision, ensureTrackCount, trackVisible, newId, DESK, IS_DESKTOP, isSel, isClipSel,
  setSelection, clearSelection, deselect, pruneSelection, focusTrackKind, cueSuffix, cuesHistorySuffix,
  applyConfig, loadConfig, saveConfig, loadKeys, saveKeys,
  getPerformanceProfile, syncPerformanceModeClass, setHardwareInfo };
