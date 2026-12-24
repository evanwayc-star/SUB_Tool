/* clip-model.js — 影片段域邏輯（選取、刪除、轉場、幾何）
   從 timeline-renderer.js 抽出，使渲染引擎不再包含域操作。
   渲染需求透過 emit() 事件觸發，由 timeline-renderer.js 訂閱。 */
import { State, IS_DESKTOP, setSelection, deselect, focusTrackKind, ensureVideoTrackCount } from './state.js';
import { $ } from './dom.js';
import { Media } from './media.js';
import { Seq } from './sequence.js';
import { emit } from './events.js';
import { refreshSelectionUI } from './subtitles.js';
import { refreshTrackGutterActive } from './timeline-renderer.js';
import { secToEncore, snapTimeToFrame, getExactFps } from './time.js';
import { showToast, openModal, closeModal } from './ui.js';
import { escapeHTML } from './util.js';
import { History, recordHistory } from './history.js';
import { fitScale } from './image-compositor-engine.js';
import { parseTimecodeInput, setupTimecodeInput } from './tcparse.js';
import { Project } from './project.js';
import { projectCanvasSize } from './project-canvas.js';
import { lastSourceFrameIndex } from '../shared/clip-visual.cjs';

function clipEditable(c){
  if(!c || Seq.byId(c.id)!==c) return false;
  if(c.locked){ showToast('此素材已鎖定，無法修改片段'); return false; }
  if(State.videoTracks[c.vtrack||0]?.locked){ showToast('此視訊軌已鎖定，無法修改片段'); return false; }
  return true;
}

/* 對話框只保留這個 owner：workspace、實際片段與來源軌都必须仍是同一個。 */
export function captureClipEdit(c){
  const track=State.videoTracks[c?.vtrack||0];
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const isCurrent=()=>!!c && ownsWorkspace() && Seq.byId(c.id)===c && State.videoTracks[c.vtrack||0]===track;
  const canEdit=()=>isCurrent() && clipEditable(c);
  // 鎖定會撤銷後續寫入資格，但取消仍須能還原自己已做的預覽。
  canEdit.isCurrent=isCurrent;
  return canEdit;
}

export function clipDurationLimit(c){
  const speed=Number(c.speed)>0?Number(c.speed):1;
  const available=c.reverse?(+c.out||0):(Seq.sourceDuration(c)-(+c.in||0));
  return Math.min(Math.max(0,available/speed),Seq.maxLengthOnTrack(c));
}

function refreshClipEdit(){
  emit('media:timeline'); emit('render:videoSub'); emit('mpv:refreshSubs');
}

export function setClipDuration(c,seconds){
  if(!clipEditable(c) || !Number.isFinite(seconds) || seconds<=0) return null;
  const maximum=c.offset+clipDurationLimit(c);
  const frame=1/getExactFps(State.fps||25),epsilon=frame*1e-7;
  let latest=snapTimeToFrame(maximum,State.fps,State.dropFrame);
  if(latest>maximum+epsilon) latest=snapTimeToFrame(latest-frame,State.fps,State.dropFrame);
  let earliest=snapTimeToFrame(c.offset+frame,State.fps,State.dropFrame);
  if(earliest<c.offset+frame-epsilon) earliest=snapTimeToFrame(earliest+frame,State.fps,State.dropFrame);
  if(latest<earliest-epsilon){ showToast('同軌鄰段之間沒有可用的一格長度'); return null; }
  const end=Math.min(latest,Math.max(earliest,snapTimeToFrame(c.offset+seconds,State.fps,State.dropFrame)));
  const speed=Number(c.speed)>0?Number(c.speed):1;
  if(c.reverse) c.in=Math.max(0,(+c.out||0)-(end-c.offset)*speed);
  else c.out=Math.min(Seq.sourceDuration(c),(+c.in||0)+(end-c.offset)*speed);
  Seq.commitSourceExtent(c);
  Seq.recomputeDuration(); recordHistory('修改持續時間：'+(c.name||''));
  Media.seek(Math.min(Media.displayTime(),State.duration||0)); refreshClipEdit();
  return end-c.offset;
}

const clipSpeedEdits=new WeakMap();

function clipSpeedPlan(c,rate){
  const oldEnd=Seq.clipEnd(c),nextEnd=c.offset+(c.out-c.in)/rate;
  const shift=nextEnd-oldEnd;
  const later=Seq.trackClips(c.vtrack||0).filter(other=>other!==c&&other.offset>=oldEnd-1e-6);
  const ripple=shift>1e-9&&later.length>0&&nextEnd>later[0].offset+1e-9;
  if(ripple&&later.some(other=>other.locked)){
    showToast('後續片段已鎖定，無法自動往右推'); return null;
  }
  return {later:ripple?later:[],shift};
}

/* 一次套用擁有資格、未提交預覽、播放器完成與 History；UI 只提供草稿和取消訊號。
   同片段的新套用先等待舊套用清理，不能讓舊 rollback 蓋掉新草稿。 */
export function setClipSpeed(c,speed,reverse=false,{isCurrent=()=>true,signal}={}){
  if(!c) return Promise.resolve(false);
  const previous=clipSpeedEdits.get(c);
  previous?.controller.abort();
  const controller=new AbortController();
  const cancel=()=>controller.abort();
  signal?.addEventListener('abort',cancel,{once:true});
  if(signal?.aborted) controller.abort();
  const entry={controller,pending:null};
  clipSpeedEdits.set(c,entry);
  const apply=()=>applyClipSpeed(c,speed,reverse,{
    isCurrent:()=>clipSpeedEdits.get(c)===entry&&isCurrent(),signal:controller.signal,cancel:()=>controller.abort(),
  });
  entry.pending=(previous?previous.pending.then(apply,apply):apply()).finally(()=>{
    signal?.removeEventListener('abort',cancel);
    if(clipSpeedEdits.get(c)===entry) clipSpeedEdits.delete(c);
  });
  return entry.pending;
}

async function applyClipSpeed(c,speed,reverse,{isCurrent,signal,cancel}){
  if(signal.aborted||!isCurrent()) return false;
  if(!clipEditable(c) || c.type==='image') return false;
  if(reverse&&!IS_DESKTOP){ showToast('反轉影片預覽目前需要桌面版'); return false; }
  if(reverse&&!Media.supportsClipReverse()){ showToast('此素材目前未使用支援反向播放的 mpv 預覽'); return false; }
  const rate=Number(speed);
  if(!Number.isFinite(rate)||rate<0.25||rate>4) return false;
  const plan=clipSpeedPlan(c,rate);
  if(!plan) return false;
  const canEdit=captureClipEdit(c),ownsWorkspace=Project.captureWorkspaceOwnership();
  const track=State.videoTracks[c.vtrack||0];
  const fps=State.fps,dropFrame=State.dropFrame;
  const playbackOwner={};
  const position=Media.displayTime(),ownsTarget=Media.capturePlaybackTargetOwnership(playbackOwner);
  if(Media.playing) Media.pause({seekOnPause:false});
  const fields=['speed','reverse','fadeSourceOffset','fadeSourceLength'];
  const targets=[{target:c,fields},...plan.later.map(target=>({target,fields:['offset']}))];
  const saved=targets.map(({target,fields:keys})=>({target,values:keys.map(field=>({
    field,present:Object.hasOwn(target,field),value:target[field],draft:undefined,draftPresent:false,
  }))}));
  const members=Seq.trackClips(c.vtrack||0);
  const guardKeys=['in','out','offset','dur','vtrack','speed','reverse','path','web','freezeTime','locked','audioDetached'];
  let expected;
  let rolledBack=false;
  const stillHere=()=>ownsWorkspace()&&Seq.byId(c.id)===c&&State.videoTracks[c.vtrack||0]===track;
  const owns=()=>!signal.aborted&&isCurrent()&&canEdit.isCurrent()&&!c.locked&&!track?.locked
    &&State.fps===fps&&State.dropFrame===dropFrame
    &&release.isCurrent()&&members.length===Seq.trackClips(c.vtrack||0).length
    &&expected.every(({target,values})=>Seq.byId(target.id)===target
      &&values.every(([key,value])=>target[key]===value));
  // 背景紀錄與存檔只投影本次持有的欄位，不排除後來的字幕、音訊或其他片段編輯。
  for(let index=0;index<targets.length;index++) targets[index].ownsField=field=>{
    const value=saved[index].values.find(item=>item.field===field);
    return saved[index].target[field]===value.draft&&Object.hasOwn(saved[index].target,field)===value.draftPresent;
  };
  const release=History.beginPreview(targets,stillHere,cancel);
  const oldRate=Number(c.speed)>0?Number(c.speed):1;
  c.speed=rate;
  c.reverse=!!reverse;
  if(Math.abs(rate-oldRate)>1e-9){
    delete c.fadeSourceOffset; delete c.fadeSourceLength;
  }
  for(const other of plan.later) other.offset+=plan.shift;
  for(const entry of saved) for(const value of entry.values){
    value.draft=entry.target[value.field];value.draftPresent=Object.hasOwn(entry.target,value.field);
  }
  expected=members.map(target=>({target,values:guardKeys.map(key=>[key,target[key]])}));
  Seq.sort(); Seq.recomputeDuration();
  refreshClipEdit();
  const rollback=()=>{
    if(rolledBack) return;
    rolledBack=true;
    if(stillHere()) for(const entry of saved){
      if(Seq.byId(entry.target.id)!==entry.target) continue;
      for(const {field,present,value,draft,draftPresent} of entry.values){
        if(entry.target[field]!==draft||Object.hasOwn(entry.target,field)!==draftPresent) continue;
        if(present) entry.target[field]=value; else delete entry.target[field];
      }
    }
    release();
    if(stillHere()){Seq.sort();Seq.recomputeDuration();refreshClipEdit();}
  };
  // 取消立即撤回資料預覽；已送出的原生 load 仍由 Media 等待後還原實際來源。
  signal.addEventListener('abort',rollback,{once:true});
  let committed=false;
  try{
    const ready=await Media.refreshClipPlayback(c,{owns,signal,playbackOwner,position:Math.min(position,State.duration||0)});
    if(!ready||!owns()) return false;
    release();
    recordHistory('修改片段速度／反轉：'+(c.name||''));
    committed=true;
    return true;
  }catch(error){
    if(owns()) showToast('影片播放方向切換失敗：'+(error?.message||error));
    return false;
  }finally{
    signal.removeEventListener('abort',rollback);
    if(!committed){
      rollback();
      if(stillHere()) await Media.refreshClipPlayback(c,{
        owns:stillHere,playbackOwner,position:ownsTarget()?position:null,
      }).catch(()=>false);
    }
  }
}

export function clipFreezeTarget(c,timelineTime){
  const fps=getExactFps(c.fps||State.fps||25);
  // FPS-SYNC：先映射來源，再限制半開 Out 與 EOF；時間軸先扣來源一格會選錯變速片尾。
  const time=Math.max(c.offset,Math.min(Seq.clipEnd(c),timelineTime));
  const source=Seq.toSource(time,c);
  const last=Math.min(lastSourceFrameIndex(c.out,fps),lastSourceFrameIndex(c.dur,fps));
  return Math.max(0,Math.min(last,Math.round(source*fps)))/fps;
}

export function setClipFreeze(c,time,preview=null){
  if(!clipEditable(c)||c.type==='image') return false;
  if(time!=null){
    if(!Number.isFinite(time)||time<0||time>=c.dur||!preview?.url) return false;
    c.freezeTime=time;c.freezeWeb={...preview,time};
    if(!(c.natW>0&&c.natH>0)&&preview.width>0&&preview.height>0){c.natW=preview.width;c.natH=preview.height;}
  }else{delete c.freezeTime;delete c.freezeWeb;}
  const position=Math.min(Media.displayTime(),State.duration||0);
  recordHistory((time==null?'解除固定畫面：':'固定畫面：')+(c.name||''));
  void Media.restoreSequenceEditState(position);
  refreshClipEdit();
  return true;
}

function writeNewClipFade(c,fadeIn,fadeOut){
  const maximum=Math.max(0,Seq.len(c));
  c.fadeIn=Math.min(maximum,Math.max(0,Number(fadeIn)||0));
  c.fadeOut=Math.min(maximum,Math.max(0,Number(fadeOut)||0));
  // 明確修改淡化是當前片段的新視窗；切割保存的母段時鐘不再適用。
  delete c.fadeSourceOffset;
  delete c.fadeSourceLength;
}

export function setClipFade(c,fadeIn,fadeOut){
  if(!clipEditable(c)) return false;
  writeNewClipFade(c,fadeIn,fadeOut);
  recordHistory('轉場：'+(c.name||'')); refreshClipEdit();
  void Media.restoreSequenceEditState(Math.min(Media.displayTime(),State.duration||0));
  return true;
}

export function resetClipTrim(c){
  if(!clipEditable(c)) return false;
  const duration=Seq.sourceDuration(c);
  const end=c.offset+duration/(Number(c.speed)>0?Number(c.speed):1);
  if(Seq.trackClips(c.vtrack||0).some(other=>other!==c && other.offset<end-1e-6 && Seq.clipEnd(other)>c.offset+1e-6)){
    showToast('還原完整長度會與相鄰影片重疊，請先移開再重設'); return false;
  }
  c.in=0; c.out=duration; Seq.commitSourceExtent(c);
  Seq.recomputeDuration(); recordHistory('重設修剪：'+c.name);
  Media.seek(Math.min(Media.displayTime(),State.duration||0)); refreshClipEdit();
  return true;
}



/* 「符合視窗」：縮放倍率由 image-compositor-engine.js 的 fitScale() 計算，
   這裡只負責套用結果與回報。 */
function fitClipToStage(c){
  if(!clipEditable(c)) return null;
  const {width,height}=projectCanvasSize();
  const { scale, recentred } = fitScale({
    stageW: width, stageH: height,
    natW: c.natW, natH: c.natH, posX: c.posX ?? 0.5, posY: c.posY ?? 0.5,
  });
  if (recentred) { c.posX = 0.5; c.posY = 0.5; }
  c.scale = scale;
  showToast(recentred
    ? `已置中並符合視窗（大小 ${Math.round(scale * 100)}%）`
    : `已符合視窗（大小 ${Math.round(scale * 100)}%）`);
  return scale;
}




/* 交叉溶接（階段5.1）：把此片段移到上一層視訊軌、提前與「同軌前一段」尾端重疊 T 秒，
   前段淡出／此段淡入＝交叉溶接。完全複用「多軌 overlay＋淡變」的匯出（不改 filtergraph）。 */
function _prevTrackClip(c){
  return Seq.trackClips(c.vtrack||0).filter(x=>x!==c && x.offset < c.offset - 1e-4).sort((a,b)=>b.offset-a.offset)[0] || null;
}
function crossfadeWithPrev(c, T, expectedPrevious=null){
  if(!clipEditable(c)) return false;
  const prev=_prevTrackClip(c);
  if(!prev){ showToast('前面沒有可溶接的片段（同一視訊軌）'); return; }
  if(expectedPrevious && prev!==expectedPrevious) return false;
  const nv=(c.vtrack||0)+1;
  if(State.videoTracks[nv]?.locked){ showToast('目標視訊軌已鎖定，無法移入'); return false; }
  if(!Number.isFinite(T)||T<=0) return false;
  const maxT=Math.min(Seq.len(c),Seq.len(prev));
  if(!Number.isFinite(maxT)||maxT<=0) return false;
  T=Math.min(T,maxT);
  const prevEnd=Seq.clipEnd(prev);
  const offset=Math.max(0,prevEnd-T);
  if(Seq.trackClips(nv).some(other=>other!==c && other.offset<offset+Seq.len(c)-1e-6 && Seq.clipEnd(other)>offset+1e-6)){
    showToast('目標視訊軌已有重疊片段，請先移開再溶接'); return false;
  }
  c.vtrack=nv; ensureVideoTrackCount(nv+1);
  c.offset=Math.max(0, prevEnd - T);
  // 只淡入上層（此段）：下層(前段)維持不透明當底，重疊處 50%A+50%B＝乾淨溶接（避免經過黑而變暗）
  writeNewClipFade(c,T,c.fadeOut);
  Seq.sort(); Seq.recomputeDuration();
  recordHistory('交叉溶接：'+(prev.name||'')+'→'+(c.name||''));
  Media.seek(Math.min(Media.displayTime(), State.duration||0));
  emit('media:timeline'); emit('render:videoSub'); emit('mpv:refreshSubs');
  showToast(`已建立交叉溶接 ${T.toFixed(1)}s（${prev.name} → ${c.name}）`);
  return true;
}


function _selectedClipList(){
  const ids = Array.isArray(State.selectedClipIds) && State.selectedClipIds.length
    ? State.selectedClipIds
    : (State.selectedClipId ? [State.selectedClipId] : []);
  return ids.map(id => Seq.byId(id)).filter(Boolean);
}

function _clipSelectionLabel(ids){
  if(!ids.length) return '';
  if(ids.length === 1){
    const c = Seq.byId(ids[0]);
    return c ? ('已選影片段：' + c.name) : '';
  }
  return '已選 ' + ids.length + ' 個影片段';
}

function selectClips(ids, opts={}){
  const raw = Array.isArray(ids) ? ids : (ids == null ? [] : [ids]);
  const valid = [];
  const seen = new Set();
  for(const id of raw){
    if(seen.has(id)) continue;
    const c = Seq.byId(id);
    if(!c) continue;
    if(!opts.force && (c.locked || State.videoTracks[c.vtrack||0]?.locked)) continue;
    seen.add(id);
    valid.push(id);
  }
  if(!valid.length){
    if(opts.clearOnEmpty !== false) clearClipSelection();
    return;
  }
  const primary = opts.primary !== undefined && valid.includes(opts.primary)
    ? opts.primary
    : valid[valid.length - 1];
  const primaryClip = Seq.byId(primary);
  setSelection({ kind:'video', ids:valid, primary });
  if(primaryClip) focusTrackKind('video', primaryClip.vtrack || 0);
  refreshSelectionUI();
  const st = $('stSel'); if(st) st.textContent = _clipSelectionLabel(valid);
  refreshTrackGutterActive();
  if(opts.seek && primaryClip){ Media.seek(primaryClip.offset); emit('playhead:ensure'); emit('render:videoSub'); }
  emit('clip:blocksChanged');
}

/* ===== 影片段選取（點選高亮、Ctrl 加減選、Shift 同軌範圍選、Del 刪除；行為比照字幕列） ===== */
function selectClip(id, opts={}){
  const c=Seq.byId(id); if(!c) return;
  if(!opts.force && (c.locked || State.videoTracks[c.vtrack||0]?.locked)) return; // 素材與軌道鎖定都保護選取。
  if(opts.range && State.selectedClipId){
    const anchor = Seq.byId(State.selectedClipId);
    if(anchor && (anchor.vtrack || 0) === (c.vtrack || 0)){
      const list = Seq.trackClips(c.vtrack || 0)
        .filter(item => opts.force || (!item.locked && !State.videoTracks[item.vtrack||0]?.locked))
        .sort((a,b) => a.offset - b.offset);
      const ai = list.findIndex(item => item.id === anchor.id);
      const bi = list.findIndex(item => item.id === c.id);
      if(ai >= 0 && bi >= 0){
        const lo = Math.min(ai, bi), hi = Math.max(ai, bi);
        selectClips(list.slice(lo, hi + 1).map(item => item.id), { ...opts, primary: anchor.id });
        return;
      }
    }
  }
  if(opts.additive){
    const cur = Array.isArray(State.selectedClipIds) && State.selectedClipIds.length
      ? [...State.selectedClipIds]
      : (State.selectedClipId ? [State.selectedClipId] : []);
    if(cur.includes(id)){
      const next = cur.filter(x => x !== id);
      if(next.length) selectClips(next, { ...opts, primary: State.selectedClipId === id ? next[next.length - 1] : State.selectedClipId });
      else clearClipSelection();
      return;
    }
    selectClips([...cur, id], { ...opts, primary: id });
    return;
  }
  selectClips([id], { ...opts, primary: id });
}
function clearClipSelection(){
  if(State.selectedClipId==null && !(State.selectedClipIds&&State.selectedClipIds.length)) return;
  deselect('video');
  const st = $('stSel'); if(st) st.textContent='';
  emit('clip:blocksChanged');
}
/* 影片段的上/下鍵導航曾經住在這裡（navigateClip）。v4.37 起上下鍵統一交給
   keyboard.js 的「媒體片段邊界」快捷鍵處理，讓已選取影片時也能跳到音訊片段邊界，
   這個函式就再也沒有呼叫端了；接縫收窄時一併移除，避免看起來還有兩套導航。 */
/* 關閉選取影片段「前方」的空白：把它往左移到緊貼前一段結尾；前面沒有素材則移到 00:00:00:00。
   依 State.clipRippleMove（按住 Shift 可臨時反轉）決定僅移動選取項目或連同後面同軌片段一起往前移。 */
function closeClipGapLeft(opts={}){
  const selected = _selectedClipList();
  if(!selected.length) return;
  if(selected.some(c => !clipEditable(c))) return;
  const ripple = typeof opts.ripple === 'boolean'
    ? opts.ripple
    : (Boolean(State.clipRippleMove) !== Boolean(opts.shiftKey));
  if(!Seq.closeGapLeft(selected, { ripple })) return;
  const prefix = ripple ? '連鎖關閉前方空白' : '關閉前方空白';
  recordHistory(selected.length > 1 ? `${prefix}（${selected.length} 段）` : `${prefix}：${selected[0].name}`);
  Media.seek(Math.min(Media.displayTime(), State.duration||0)); // 幾何變了→重新解析映射
  emit('media:timeline'); emit('render:videoSub'); emit('mpv:refreshSubs');
}
/* 刪除選取的影片段（支援多選），並選取可編輯的相鄰段方便連續刪除。 */
function deleteSelectedClip(){
  const selected = _selectedClipList();
  if(!selected.length) return;
  if(selected.some(c => !clipEditable(c))) return;
  const sorted=[...State.clips].sort((a,b)=>a.offset-b.offset);
  const firstIdx=sorted.findIndex(c=>selected.includes(c));
  const idsToRemove = selected.map(c => c.id);
  let removedCount = 0;
  let lastName = '';
  for(const id of idsToRemove){
    const c = Seq.byId(id);
    if(Media.removeClip(id)){
      removedCount++;
      lastName = c ? c.name : '';
    }
  }
  if(removedCount > 0){
    recordHistory(removedCount > 1 ? ('刪除 ' + removedCount + ' 個影片段') : ('刪除影片段：' + lastName));
    const rest=[...State.clips].sort((a,b)=>a.offset-b.offset);
    const idx = Math.max(0, firstIdx);
    const next=[...rest.slice(idx),...rest.slice(0,idx).reverse()]
      .find(clip=>!clip.locked && !State.videoTracks[clip.vtrack||0]?.locked);
    if(next) selectClip(next.id);
    else clearClipSelection();
    emit('media:timeline');
  }
}


export { selectClip, selectClips, clearClipSelection, deleteSelectedClip, closeClipGapLeft,
  fitClipToStage, crossfadeWithPrev };
