import { State, newId, setSelection, pruneSelection, ensureTrackCount, cueSuffix, saveConfig } from './state.js';
import { emit } from './events.js';
import { Media, Wave } from './media.js';
import { snapTimeToFrame, getExactFps, SUBTITLE_FRAME_TOLERANCE_SEC } from './time.js';
import { History, recordHistory } from './history.js';
import { showToast, openModal, closeModal, setStatus } from './ui.js';
import { planCueStyleAssignment } from './subtitle-style-engine.js';
import { effStyle, trackStyleSnapshot, CUE_STYLE_KEYS } from './substyle.js';
import { subtitleTrackMetadataSnapshot } from './subtitle-groups.js';
import { Project } from './project.js';
import { Seq } from './sequence.js';
import { assetRange } from './external-audio.js';
import { getActiveTimelineSceneCutTimes, hasDetectedSceneCuts, normalizeShotChangeQcRules, planShotChangeAlignments } from './scene-cuts.js';
import { planFlashGapBridges } from './subtitle-audit.js';
import { buildTimelineEnergyEnvelope, planSpeechEnergyAlignments, snapSinglePointToSpeech } from './speech-energy-align.js';
import { fixDoubleSpacesInText, fixBracketSpacesInText, planSafeOverlapTrims } from './subtitle-audit.js';

// FPS-SYNC：定時字幕的兩個端點以數值一起落格，至少保留一個可顯示的影格。
export function snapCueToFrames(cue, {fps=State.fps,dropFrame=State.dropFrame}={}) {
  if (!cue || cue.timed === false || !fps) return false;
  const frame=1/getExactFps(fps);
  const start=subtitleTimeOnFrame(cue.start,0,Infinity,{fps,dropFrame});
  const end=subtitleTimeOnFrame(cue.end,start+frame,Infinity,{fps,dropFrame});
  // 舊專案可有已在格網上的數字字串；相減會隱式轉型，不能據此略過數值准入。
  if (typeof cue.start==='number' && typeof cue.end==='number'
    && Math.abs(start-cue.start)<=SUBTITLE_FRAME_TOLERANCE_SEC
    && Math.abs(end-cue.end)<=SUBTITLE_FRAME_TOLERANCE_SEC) return false;
  cue.start=start; cue.end=end;
  return true;
}

export function snapAllCuesToFrames() {
  let changed=false;
  for (const cue of State.cues) if(snapCueToFrames(cue)) changed=true;
  return changed;
}

// 新字幕提交只延長可定位範圍；不縮短虛擬片長，也不讀取其他 live 手勢的預覽。
export function extendDurationForCues(cues=[]) {
  const duration=Number(State.duration)||0;
  let end=duration;
  for(const cue of cues){
    if(!cue || cue.timed===false) continue;
    const cueEnd=Number(cue.end);
    if(Number.isFinite(cueEnd)) end=Math.max(end,cueEnd);
  }
  if(end<=duration) return false;
  State.duration=end;
  emit('duration:known');
  return true;
}

export function moveCuesToTrack(cues,target) {
  const targets=[...new Set(cues)].filter(cue=>State.cues.includes(cue));
  if (!State.tracks[target] || !targets.length || trackLocked(target,'移動字幕') || cuesTrackLocked(targets,'移動字幕')) return false;
  const moves=targets.filter(cue=>(cue.track||0)!==target);
  if (!moves.length) return false;
  const plans=moves.map(cue=>({cue,style:planCueStyleAssignment({
    cue,targetTrack:State.tracks[target],desiredStyle:effStyle(cue,State.tracks[cue.track||0]),
  }).style}));
  for (const {cue,style} of plans) {
    cue.track=target;
    if(style) cue.style=style; else delete cue.style;
  }
  emit('render:all'); recordHistory('移動至軌道');
  return true;
}

export function swapAdjacentCues(id, dir){
  const cue = State.cues.find(c => c.id === id);
  if (!cue) return;
  if (cueTrackLocked(cue, '交換字幕順序')) return;
  const tk = cue.track || 0;
  const list = State.cues.filter(c => (c.track || 0) === tk);
  const idx = list.findIndex(c => c.id === id);
  if (idx < 0) return;
  
  let targetIdx = idx + dir;
  if (targetIdx < 0 || targetIdx >= list.length) return;
  
  const targetCue = list[targetIdx];
  if (cue.timed === false || targetCue.timed === false) {
    const tmp = cue.text; cue.text = targetCue.text; targetCue.text = tmp;
    emit('render:all'); recordHistory('相鄰換位');
    return;
  }
  
  const cue1 = dir === -1 ? targetCue : cue;
  const cue2 = dir === -1 ? cue : targetCue;
  
  const dur1 = cue1.end - cue1.start;
  const dur2 = cue2.end - cue2.start;
  const gap = cue2.start - cue1.end;
  
  const newStart2 = cue1.start;
  const newEnd2 = newStart2 + dur2;
  // 重疊區間沒有可沿用的正間隙；交換原有起點並保留各自時長。
  // 尤其包含關係的 signed gap 可能比短句還長，不能把它當作負間距回推。
  const newStart1 = gap < 0 ? cue2.start : newEnd2 + gap;
  const newEnd1 = newStart1 + dur1;
  
  if (newStart2 !== cue2.start || newEnd2 !== cue2.end) delete cue2._tempEnd;
  cue2.start = newStart2;
  cue2.end = newEnd2;
  
  if (newStart1 !== cue1.start || newEnd1 !== cue1.end) delete cue1._tempEnd;
  cue1.start = newStart1;
  cue1.end = newEnd1;
  
  sortCues();
  emit('render:all');
  recordHistory('相鄰換位');
}

export function mergeAdjacentCues(id, dir){
  const cue = State.cues.find(c => c.id === id);
  if (!cue) return;
  if (cueTrackLocked(cue, '合併字幕')) return;
  const tk = cue.track || 0;
  const list = State.cues.filter(c => (c.track || 0) === tk);
  const idx = list.findIndex(c => c.id === id);
  if (idx < 0) return;
  
  let targetIdx = idx + dir;
  if (targetIdx < 0 || targetIdx >= list.length) return;
  
  const targetCue = list[targetIdx];
  // 合併會移除其中一個成員，也會採用兩句時間；先撤回相交手勢的草稿。
  History.cancelPreviewsForTargets([cue,targetCue]);
  const currentTrack=cue.track||0;
  const currentList=State.cues.filter(item=>(item.track||0)===currentTrack);
  const currentIndex=currentList.indexOf(cue);
  if(currentIndex<0 || currentList[currentIndex+dir]!==targetCue || cueTrackLocked(cue,'合併字幕')) return;
  const cue1 = dir === -1 ? targetCue : cue;
  const cue2 = dir === -1 ? cue : targetCue;
  
  const t1 = (cue1.text || '').trim();
  const t2 = (cue2.text || '').trim();
  const newText = t1 && t2 ? `${t1} ${t2}` : `${t1}${t2}`;

  cue1.text = newText;
  
  if (cue1.timed !== false && cue2.timed !== false) {
    const start = Math.min(cue1.start, cue2.start), end = Math.max(cue1.end, cue2.end);
    if (start !== cue1.start || end !== cue1.end) delete cue1._tempEnd;
    cue1.start = start;
    cue1.end = end;
  } else if (cue1.timed === false && cue2.timed !== false) {
    cue1.start = cue2.start;
    cue1.end = cue2.end;
    cue1.timed = true;
    delete cue1._tempEnd;
  }
  
  const idx2 = State.cues.findIndex(c => c.id === cue2.id);
  if (idx2 >= 0) State.cues.splice(idx2, 1);
  
  if (State.selectedId === cue2.id) {
    setSelection({ kind:'sub', ids:[cue1.id] });
  } else if (State.selectedIds.includes(cue2.id)) {
    const kept = State.selectedIds.filter(x => x !== cue2.id);
    if (!kept.includes(cue1.id)) kept.push(cue1.id);
    setSelection({ kind:'sub', ids:kept, primary:State.selectedId });
  }

  sortCues();
  emit('render:all');
  recordHistory('合併字幕');
}

export function mergeSelectedCues() {
  const rawIds = State.selectedIds.length ? State.selectedIds : [State.selectedId].filter(Boolean);
  if (rawIds.length < 2) {
    showToast('請先選取至少 2 條要合併的字幕');
    return false;
  }
  const idSet = new Set(rawIds);
  const selected = State.cues.filter(c => idSet.has(c.id));
  if (selected.length < 2) {
    showToast('請先選取至少 2 條要合併的字幕');
    return false;
  }
  const tracks = new Set(selected.map(c => c.track || 0));
  if (tracks.size > 1) {
    showToast('跨軌道選取無法直接合併，請選取同一軌道的字幕');
    return false;
  }
  if (cuesTrackLocked(selected, '合併字幕')) return false;
  History.cancelPreviewsForTargets(selected);
  const current = State.cues.filter(c => idSet.has(c.id));
  if (current.length < 2 || new Set(current.map(c => c.track || 0)).size > 1 || cuesTrackLocked(current, '合併字幕')) {
    return false;
  }
  const first = current[0];
  const mergedText = current.map(c => (c.text || '').trim()).filter(Boolean).join(' ');
  first.text = mergedText;
  const timedMembers = current.filter(c => c.timed !== false);
  if (timedMembers.length > 0) {
    const minStart = Math.min(...timedMembers.map(c => c.start));
    const maxEnd = Math.max(...timedMembers.map(c => c.end));
    if (first.timed === false || minStart !== first.start || maxEnd !== first.end) delete first._tempEnd;
    first.start = minStart;
    first.end = maxEnd;
    first.timed = true;
  }
  const removeSet = new Set(current.slice(1).map(c => c.id));
  State.cues = State.cues.filter(c => !removeSet.has(c.id));
  setSelection({ kind: 'sub', ids: [first.id] });
  sortCues();
  emit('render:all');
  emit('render:selection');
  recordHistory(`合併 ${current.length} 條字幕`);
  showToast(`已合併 ${current.length} 條字幕`);
  return true;
}

export { detectOverlaps } from './subtitle-audit.js';

function sweepCueList(changedCues,cues,splitId=newId) {
  let changed = false;
  const removed=[];
  const snapF = (t) => snapTimeToFrame(t, State.fps, State.dropFrame);
  for (const c of changedCues) {
    if (!c || c.timed === false) continue;
    const tk = c.track || 0;
    for (let i = cues.length - 1; i >= 0; i--) {
      const b = cues[i];
      if (b.id === c.id || (b.track || 0) !== tk || b.timed === false) continue;
      
      if (b.end > c.start + 0.001 && b.start < c.end - 0.001) {
        if (b.start >= c.start - 0.001 && b.end <= c.end + 0.001) {
          removed.push(b);cues.splice(i, 1);
          changed = true;
        } else if (b.start < c.start - 0.001 && b.end > c.end + 0.001) {
          const newB = JSON.parse(JSON.stringify(b));
          newB.id = splitId();
          newB.start = snapF(c.end);
          b.end = snapF(c.start);
          cues.splice(i + 1, 0, newB);
          changed = true;
        } else if (b.end > c.start + 0.001 && b.start <= c.start + 0.001) {
          b.end = snapF(c.start);
          changed = true;
        } else if (b.start < c.end - 0.001 && b.end >= c.end - 0.001) {
          b.start = snapF(c.end);
          changed = true;
        }
      }
    }
  }
  return {changed,removed};
}

// The same sweep plans consent against private copies; it must not allocate ids
// or preview any user data before approval. Partial trims do not remove a cue.
export function planContainedCueRemovals(changedCues,cues=State.cues){
  if(!State.overwriteMode||State.overwriteKeep) return [];
  const originals=new Map(cues.map(cue=>[cue.id,cue]));
  const copies=new Map(cues.map(cue=>[cue.id,{...cue}]));
  const changed=changedCues.filter(Boolean).map(cue=>{
    const copy=copies.get(cue.id)||{...cue};Object.assign(copy,cue);return copy;
  });
  let sequence=0;
  const result=sweepCueList(changed,[...copies.values()],()=>{
    let id;do{id=`__removal-plan-${sequence++}`;}while(originals.has(id));return id;
  });
  return [...new Set(result.removed.map(cue=>originals.get(cue.id)).filter(Boolean))];
}

export function sweepContainedCues(changedCues) {
  if (!State.overwriteMode || State.overwriteKeep) return false;
  const {changed}=sweepCueList(changedCues,State.cues);
  if(changed) pruneSelection();
  return changed;
}

export function addCue(start, end, text, track, { historyLabel = '新增字幕' } = {}){
  const targetTrack = track || 0;
  if (trackLocked(targetTrack, '在此軌新增字幕')) return null;
  const added = ensureTrackCount(targetTrack + 1);
  /* 'render:timeline' 沒有任何訂閱者（註解說「using general timeline event」，
     但通用的那個叫 'timeline:invalidate'，app.js 有訂閱→drawTimeline）。
     新增軌道後不重繪時間軸，新軌的軌列不會出現。改用既有名稱，
     不再替 drawTimeline 增加第三個別名。 */
  if(added){ emit('timeline:invalidate'); emit('render:listTrackSel'); }
  const c={id:newId(),start:start||0,end:end!=null?end:(start||0),text:text||'',track:targetTrack,timed:(start!=null&&end!=null)};
  // FPS-SYNC：所有新增入口在發布與 History 前共用落格／至少一格的規則。
  snapCueToFrames(c);
  State.cues.push(c);
  sortCues();
  setSelection({ kind:'sub', ids:[c.id] });
  State.activeEdge='start';
  extendDurationForCues([c]);
  emit('render:all');
  emit('render:selection');
  recordHistory(historyLabel);
  return c;
}

export function addCueRelative(dir){
  const sel=State.cues.find(c=>c.id===State.selectedId);
  const historyLabel=dir>0?'下方新增字幕':'上方新增字幕';
  if(sel && cueTrackLocked(sel, '新增字幕')) return null;
  if(sel && sel.timed===false){
    const c={id:newId(),start:sel.start,end:sel.end,text:'',track:sel.track||0,timed:false};
    State.cues.splice(State.cues.indexOf(sel)+(dir>0?1:0),0,c);
    setSelection({ kind:'sub', ids:[c.id] });
    State.activeEdge='start';
    emit('render:all');
    emit('render:selection');
    recordHistory(historyLabel);
    return c;
  }
  const tk=sel?(sel.track||0):(State.listTrack||0);
  let start,end;
  if(sel){ if(dir>0){ start=sel.end; end=snapTimeToFrame(sel.end+2, State.fps, State.dropFrame); } else { end=sel.start; start=Math.max(0,snapTimeToFrame(sel.start-2, State.fps, State.dropFrame)); } }
  else { start=snapTimeToFrame(Media.displayTime(), State.fps, State.dropFrame); end=snapTimeToFrame(start+2, State.fps, State.dropFrame); }
  return addCue(start,end,'',tk,{ historyLabel });
}

export function _doDeleteCues(ids){
  const idxs=ids.map(id=>State.cues.findIndex(c=>c.id===id)).filter(i=>i>=0);
  const firstIdx=idxs.length?Math.min(...idxs):0;
  State.cues=State.cues.filter(c=>!ids.includes(c.id));
  const next=[...State.cues.slice(firstIdx),...State.cues.slice(0,firstIdx).reverse()]
    .find(c=>!State.tracks[c.track||0]?.locked);
  setSelection({ kind:'sub', ids:next?[next.id]:[] }); State.activeEdge='start';
  if(next && (next.track||0)!==State.listTrack){
    State.listTrack=next.track||0; emit('render:listTrackSel');
  }
  emit('render:all'); emit('render:selection'); recordHistory('刪除字幕');
}

export function trackLocked(tk, action = '修改'){
  const t = State.tracks[tk || 0];
  if(!t?.locked) return false;
  showToast(`🔒「${t.name || ('軌道 ' + ((tk || 0) + 1))}」已鎖定，無法${action}`);
  return true;
}

export function cueTrackLocked(c, action = '修改'){ 
  return trackLocked(c?.track || 0, action); 
}

export function cuesTrackLocked(cues, action = '修改'){
  const lockedCue = (Array.isArray(cues) ? cues : []).find(c => State.tracks[c?.track || 0]?.locked);
  return lockedCue ? cueTrackLocked(lockedCue, action) : false;
}

export function deleteSelectedCues(ids){
  if(!ids || !ids.length) return false;
  const cues=ids.map(id=>State.cues.find(c=>c.id===id)).filter(Boolean);
  if(cuesTrackLocked(cues, '刪除字幕')) return false;
  History.cancelPreviewsForTargets(cues);
  // 取消 copy-drag 可能已移除預覽新增項目；只能刪仍是原物件的句子。
  const current=cues.filter(cue=>State.cues.includes(cue));
  if(!current.length) return false;
  _doDeleteCues(current.map(cue=>cue.id));
  return true;
}

/* 延遲刪除認的是確認當下的實際句子；Undo 可還原同 id 的另一個物件。 */
export function captureCueDeletion(ids){
  const targets=ids.map(id=>State.cues.find(c=>c.id===id)).filter(Boolean);
  const tracks=targets.map(c=>State.tracks[c.track||0]);
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  return ()=>{
    if(!ownsWorkspace() || targets.length!==ids.length || !targets.every((c,i)=>
      State.cues.find(item=>item.id===c.id)===c && State.tracks[c.track||0]===tracks[i])) return false;
    return deleteSelectedCues(targets.map(c=>c.id));
  };
}

// 待定交換認實際來源與文字，不讓 Undo 的同 id 還原物件接手舊操作。
export function captureCueTextSwap(source){
  const track=State.tracks[source?.track||0], text=source?.text||'';
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  let active=!!source && State.cues.includes(source);
  return Object.freeze({
    cancel(){ active=false; },
    commit(target){
      if(!active) return false;
      active=false;
      if(!ownsWorkspace() || !State.cues.includes(source) || State.tracks[source.track||0]!==track
        || (source.text||'')!==text || !State.cues.includes(target) || target===source) return false;
      if(cuesTrackLocked([source,target],'交換字幕文字')) return false;
      source.text=target.text||'';
      target.text=text;
      emit('render:all'); recordHistory('文字交換');
      return true;
    },
  });
}

export function deleteCue(id){ 
  if(id) setSelection({ kind:'sub', ids:[id] }); 
  const ids = State.selectedIds.length ? State.selectedIds.slice() : [State.selectedId].filter(Boolean);
  deleteSelectedCues(ids);
}

export function clearSelectedCuesTime() {
  const ids=State.selectedIds.length?State.selectedIds.slice():[State.selectedId].filter(Boolean);
  if(!ids.length)return;
  const cues=ids.map(id=>State.cues.find(c=>c.id===id)).filter(Boolean);
  if(cuesTrackLocked(cues, '清除字幕時間點')) return;
  let changed = false;
  cues.forEach(c => {
    if (c && c.timed !== false) {
      c.timed = false;
      delete c._tempEnd;
      changed = true;
    }
  });
  if (changed) {
    emit('render:all');
    recordHistory('清除字幕時間點');
  }
}

export function shiftTextsDown(id){
  const c=State.cues.find(x=>x.id===id); if(!c||(c.text||'').trim())return;
  if(cueTrackLocked(c, '移動字幕內容')) return;
  const tk=c.track||0;
  const list=State.cues.filter(x=>(x.track||0)===tk);
  const i=list.findIndex(x=>x.id===id); if(i<=0||!(list[i-1].text||'').trim())return;
  let start=i-1;
  while(start>0&&(list[start-1].text||'').trim())start--;
  for(let j=i;j>start;j--)list[j].text=list[j-1].text;
  list[start].text='';
  emit('render:all'); recordHistory('上方字幕文字往下移動');
}

export function shiftTextsUp(id){
  const c=State.cues.find(x=>x.id===id); if(!c||(c.text||'').trim())return;
  if(cueTrackLocked(c, '移動字幕內容')) return;
  const tk=c.track||0;
  const list=State.cues.filter(x=>(x.track||0)===tk);
  const i=list.findIndex(x=>x.id===id); if(i>=list.length-1||!(list[i+1].text||'').trim())return;
  let end=i+1;
  while(end<list.length-1&&(list[end+1].text||'').trim())end++;
  for(let j=i;j<end;j++)list[j].text=list[j+1].text;
  list[end].text='';
  emit('render:all'); recordHistory('下方字幕文字往上移動');
}

export function sortCues() {
  if (State.subMode) return;
  const trackTime = {};
  const anchorIdx = {};

  const mapped = State.cues.map((c, i) => {
    const tk = c.track || 0;
    if (c.timed !== false) {
      trackTime[tk] = c.start;
      anchorIdx[tk] = i;
    }
    const effectiveTime = trackTime[tk] !== undefined ? trackTime[tk] : -Infinity;
    const anchor = anchorIdx[tk] !== undefined ? anchorIdx[tk] : -1;
    return { c, i, effectiveTime, anchor };
  });

  mapped.sort((a, b) => {
    if (a.effectiveTime !== b.effectiveTime) return a.effectiveTime - b.effectiveTime;
    if (a.anchor !== b.anchor) {
      const anchorCueA = a.anchor === -1 ? null : State.cues[a.anchor];
      const anchorCueB = b.anchor === -1 ? null : State.cues[b.anchor];
      if (anchorCueA && anchorCueB && anchorCueA.start === anchorCueB.start) {
          return anchorCueA.id < anchorCueB.id ? -1 : 1;
      }
      return a.anchor - b.anchor;
    }
    return a.i - b.i;
  });

  for (let i = 0; i < mapped.length; i++) {
    State.cues[i] = mapped[i].c;
  }
}

// FPS-SYNC：先將上下限收斂到合法格網，再 snap 與限制；不能在 snap 後加減 .001。
export function subtitleTimeOnFrame(value, min=0, max=Infinity, {fps=State.fps,dropFrame=State.dropFrame}={}) {
  const frame=1/getExactFps(fps || 25), epsilon=frame*1e-7;
  let lower=snapTimeToFrame(min,fps,dropFrame);
  if(lower<min-epsilon) lower=snapTimeToFrame(lower+frame,fps,dropFrame);
  let upper=max;
  if(Number.isFinite(max)) {
    upper=snapTimeToFrame(max,fps,dropFrame);
    if(upper>max+epsilon) upper=snapTimeToFrame(upper-frame,fps,dropFrame);
  }
  if(upper<lower-epsilon) return null;
  return Math.min(upper,Math.max(lower,snapTimeToFrame(value,fps,dropFrame)));
}

// 用同一份已提交快照推導時間軸邊界，避免播放器等待中的速度預覽污染存檔。
// 沒有素材時，保留純字幕工作區原本的虛擬片長；未復原素材由呼叫端一併提供。
export function snapshotTimelineDuration(snapshot, fallback=State.duration) {
  const endOf=({clips=[],externalAudioState: sources=[],cues=[]})=>{
    const videoEnd=clips.reduce((end,clip)=>Math.max(end,Math.max(0,Number(clip.offset)||0)+Seq.len(clip)),0);
    const audioEnd=sources.reduce((end,source)=>{const range=assetRange(source);return Math.max(end,range.offset+range.length);},0);
    const cueEnd=cues.reduce((end,cue)=>cue?.timed===false?end:Math.max(end,Math.max(0,Number(cue?.end)||0)),0);
    return Math.max(videoEnd,audioEnd,cueEnd);
  };
  if(!(snapshot.clips?.length||snapshot.externalAudioState?.length)) return fallback;
  // 若 live duration 並非目前素材計算出的值，表示它可能是純工作區／載入期的
  // 虛擬片長；既有值不能因為推導資料不完整而縮短。
  const liveEnd=endOf(State);
  if(!Number.isFinite(fallback)||Math.abs(liveEnd-fallback)>1e-9) return fallback;
  return endOf(snapshot);
}

// I 尚未收到 O 時，畫面上的長終點只是打點用的暫存值。輸出純快照採用
// 與離開字幕相同的收尾規則，不修改 live cue、手勢或 History 的暫存資格。
export function snapshotProvisionalCueEnds(cues, {fps=State.fps,dropFrame=State.dropFrame,duration=State.duration}={}) {
  const frame=1/getExactFps(fps || 25);
  return cues.map(cue=>{
    if(!cue._tempEnd) return cue;
    const saved={...cue};
    // I 允許在片尾建立尚未指定 O 的字幕；此時片長容不下一格，
    // 與其保存一小時的預覽值，不如在時間軸延長時使用正常兩秒收尾。
    const end=subtitleTimeOnFrame(cue.start+2,cue.start+frame,duration||Infinity,{fps,dropFrame})
      ?? subtitleTimeOnFrame(cue.start+2,cue.start+frame,Infinity,{fps,dropFrame});
    if(end!=null) saved.end=end;
    delete saved._tempEnd;
    return saved;
  });
}

// FPS-SYNC：I、切換句子與退出上字幕模式共用暫存終點收尾；不要把合法格再限制回原秒數。
export function finalizeProvisionalCueEnds(exceptId=null, {history=true}={}) {
  let changed=false;
  for(const cue of State.cues){
    if(!cue._tempEnd || cue.id===exceptId || State.tracks[cue.track||0]?.locked) continue;
    cue.end=snapshotProvisionalCueEnds([cue])[0].end;
    delete cue._tempEnd;
    changed=true;
  }
  if(changed && history){
    emit('render:videoSub'); emit('mpv:refreshSubs'); emit('render:all');
    recordHistory('完成暫存字幕時間');
  }
  return changed;
}

export function shiftCueTimes(cues, delta) {
  if(cuesTrackLocked(cues,'修改字幕時間')) return false;
  const frame=1/getExactFps(State.fps || 25);
  let clampedZeroCount = 0;
  for(const c of cues) {
    if(c.timed===false) continue;
    if(c.start + delta < -1e-6) clampedZeroCount++;
    const start=subtitleTimeOnFrame(Math.max(0,c.start+delta));
    const end=subtitleTimeOnFrame(c.end+delta,start+frame);
    if(start!==c.start || end!==c.end) delete c._tempEnd;
    c.start=start;c.end=end;
  }
  if(clampedZeroCount > 0) {
    showToast(`有 ${clampedZeroCount} 條字幕已觸及 00:00:00:00 起點上限`);
  }
  return true;
}

export function finalizeCueTimeEdit(cue, edge, {select=true,render=true}={}) {
  const track = cue.track || 0;
  sweepContainedCues([cue]);

  if (edge === 'start' || edge === 'both' || !edge) {
    const index = State.cues.indexOf(cue);
    let nextIndex = index + 1;
    let offset = 0.001;
    while (index >= 0 && nextIndex < State.cues.length) {
      const nextCue = State.cues[nextIndex];
      if ((nextCue.track || 0) !== track) { nextIndex += 1; continue; }
      if (nextCue.timed !== false) break;
      nextCue.start = cue.start + offset;
      nextCue.end = nextCue.start;
      offset += 0.001;
      nextIndex += 1;
    }
  }

  sortCues();
  if(select) {
    setSelection({ kind: 'sub', ids: [cue.id] });
    State.activeEdge = edge;
  }
  if(render) { emit('render:all'); emit('render:selection'); }
}

export function planCueTimeEdit(cue,operation,value){
  const next={...cue},frame=1/getExactFps(State.fps||25);
  let edge=operation;
  if(value===null){next.timed=false;edge='both';}
  else if(operation==='start'){
    const start=subtitleTimeOnFrame(Number(value)||0,0,next.timed===false?Infinity:next.end-frame);
    if(start==null) return {ok:false,reason:'no-frame-room'};
    next.start=start;
    if(next.timed===false){next.end=subtitleTimeOnFrame(next.start+1,next.start+frame);next.timed=true;}
  }else if(operation==='end'){
    next.end=subtitleTimeOnFrame(Number(value)||0,next.timed===false?frame:(next.start||0)+frame);
    if(next.timed===false){next.start=subtitleTimeOnFrame(Math.max(0,next.end-1),0,next.end-frame);next.timed=true;edge='both';}
  }else return {ok:false,reason:'unsupported-operation'};
  const changed=next.start!==cue.start||next.end!==cue.end||(next.timed!==false)!==(cue.timed!==false)||!!cue._tempEnd;
  delete next._tempEnd;
  return {ok:true,next,edge,changed};
}

/* 一般字幕編輯的單一 public seam。UI adapter 只提供「要改什麼」；
   鎖軌、時間不變量、選取、History 與 invalidation 都在同一筆交易內完成。 */
export function editCue({ cueId, operation, value, baseline }) {
  const cue = State.cues.find(item => item.id === cueId);
  if (!cue) return { ok: false, reason: 'cue-not-found' };

  if (operation === 'text-preview' || operation === 'text') {
    if (cueTrackLocked(cue, '編輯字幕')) return { ok: false, reason: 'track-locked' };
    const nextText = String(value ?? '');
    const prevLiveText = String(cue.text ?? '');
    const changed = operation === 'text'
      ? nextText !== String(baseline ?? cue.text ?? '')
      : nextText !== prevLiveText;
    cue.text = nextText;
    if (!changed) {
      if (operation === 'text' && prevLiveText !== nextText) {
        emit('render:all');
        emit('mpv:refreshSubs');
      }
      return { ok: true, changed: false, cue };
    }
    if (operation === 'text-preview') {
      emit('render:videoSub');
      emit('mpv:refreshSubs');
    } else {
      emit('render:all');
      recordHistory('編輯字幕文字' + cueSuffix(cue));
    }
    return { ok: true, changed: true, cue };
  }

  if (operation === 'text-style') {
    if (cueTrackLocked(cue, '編輯字幕')) return { ok: false, reason: 'track-locked' };
    const nextText = String(value?.text ?? '');
    const nextStyle = value?.style && Object.keys(value.style).length
      ? structuredClone(value.style)
      : null;
    const originalText = String(baseline?.text ?? cue.text ?? '');
    const originalStyle = baseline?.style || null;
    const textChanged = nextText !== originalText;
    const styleChanged = JSON.stringify(nextStyle) !== JSON.stringify(originalStyle);
    cue.text = nextText;
    if (nextStyle) cue.style = nextStyle;
    else delete cue.style;
    if (!textChanged && !styleChanged) return { ok: true, changed: false, cue };
    emit('render:all');
    recordHistory('編輯字幕' + (styleChanged ? '（含樣式）' : '文字') + cueSuffix(cue));
    return { ok: true, changed: true, cue, styleChanged };
  }

  if (operation === 'start' || operation === 'end') {
    const action = operation === 'start' ? '修改字幕起點' : '修改字幕終點';
    if (cueTrackLocked(cue, action)) return { ok: false, reason: 'track-locked' };
    const plan=planCueTimeEdit(cue,operation,value);
    if(!plan.ok) return plan;
    Object.assign(cue,plan.next);
    // 明確編輯時間後，舊 In 的暫存終點不得在下次選取時重新收尾。
    delete cue._tempEnd;
    if (!plan.changed) return { ok: true, changed: false, cue };
    finalizeCueTimeEdit(cue, plan.edge);
    const label = value === null ? '清除時間碼' : operation === 'start' ? '修改起點' : '修改終點';
    recordHistory(label + cueSuffix(cue));
    return { ok: true, changed: true, cue };
  }

  return { ok: false, reason: 'unsupported-operation' };
}

/* 文字草稿與 live preview 的 owner。回復與 History 投影都只認最後一次
   自己寫入的值；同物件上的背景合法提交不能被舊 editor 取消或確認蓋掉。 */
const activeCueEditors = new Set();
export function hasActiveCueEdit() {
  for (const owns of activeCueEditors) {
    if (owns()) return true;
    activeCueEditors.delete(owns);
  }
  return false;
}

export function beginCueEdit(cue, { preview = false } = {}) {
  const track = State.tracks[cue?.track || 0];
  if (!cue || !State.cues.includes(cue) || cueTrackLocked(cue, '編輯字幕')) return null;
  const ownsWorkspace = Project.captureWorkspaceOwnership();
  const baseline = { text:String(cue.text || ''), style:structuredClone(cue.style || {}) };
  let active = true, latestText = baseline.text;
  const ownsIdentity = () => active && ownsWorkspace() && State.cues.includes(cue) && State.tracks[cue.track || 0] === track;
  let releasePreview=null;
  const isCurrent = () => ownsIdentity() && (!releasePreview || releasePreview.isCurrent());
  const ownsText = () => isCurrent() && String(cue.text || '') === latestText;
  releasePreview = preview ? History.beginPreview([
    {target:cue, fields:['text'], ownsField:ownsText},
  ], ownsIdentity,()=>{cancel();emit('render:subList');}) : null;
  const release = () => { releasePreview?.(); active=false; activeCueEditors.delete(ownsEditing); };
  const cancel = () => {
    const reverted = preview && ownsText() && String(cue.text ?? '') !== baseline.text;
    if (preview && ownsText()) cue.text=baseline.text;
    release();
    if (reverted) {
      emit('render:all');
      emit('mpv:refreshSubs');
    }
  };
  // 一般確認與切句共用樣式草稿准入；未修改欄位保留期間的背景提交。
  const resolveStyle = style => {
    const currentStyle=structuredClone(cue.style || {}), resolvedStyle={...currentStyle};
    if (style !== undefined) {
      for (const key of CUE_STYLE_KEYS) {
        const original=baseline.style[key], desired=style?.[key], current=currentStyle[key];
        if (Object.is(desired,original)) continue;
        if (!Object.is(current,original) && !Object.is(current,desired)) {
          showToast('字幕樣式已被其他編輯更新，請重新開啟編輯');
          return {ok:false,reason:'edit-conflict'};
        }
        if(desired==null) delete resolvedStyle[key]; else resolvedStyle[key]=desired;
      }
    }
    return {ok:true,currentStyle,resolvedStyle};
  };
  const editor = Object.freeze({
    baseline, isCurrent: () => isCurrent() && (!preview || ownsText()),
    release, cancel,
    split({textBefore, textAfter, timelineTime, style, beforeCommit} = {}) {
      if (!isCurrent()) { release(); return {ok:false,reason:'stale-edit'}; }
      if (cueTrackLocked(cue,'拆分字幕')) { cancel(); return {ok:false,reason:'track-locked'}; }
      const nextText=String(textBefore ?? '')+String(textAfter ?? '');
      const currentText=String(cue.text || '');
      if ((preview && !ownsText()) || (!preview && currentText!==baseline.text && nextText!==currentText)) {
        if(preview) cancel();
        showToast('字幕已被其他編輯更新，請重新開啟編輯');
        return {ok:false,reason:'edit-conflict'};
      }
      const resolved=resolveStyle(style);
      if(!resolved.ok) return resolved;
      return splitCue({cueId:cue.id,textBefore,textAfter,timelineTime,beforeCommit:()=>{
        // splitCue 先檢查空白及時間範圍，通過後才一併提交樣式、文字與 History。
        if(style!==undefined){
          if(Object.keys(resolved.resolvedStyle).length) cue.style=resolved.resolvedStyle;
          else delete cue.style;
        }
        release();beforeCommit?.();
      }});
    },
    previewText(value) {
      if (!isCurrent()) return {ok:false,reason:'stale-edit'};
      if (!ownsText()) { cancel(); return {ok:false,reason:'edit-conflict'}; }
      const result=editCue({cueId:cue.id,operation:'text-preview',value});
      if(result.ok) latestText=String(cue.text || '');
      else cancel();
      return result;
    },
    commit({text, style} = {}) {
      if (!isCurrent()) { release(); return {ok:false,reason:'stale-edit'}; }
      if (track?.locked) { cancel(); cueTrackLocked(cue,'編輯字幕'); return {ok:false,reason:'track-locked'}; }
      const currentText=String(cue.text || '');
      const nextText=String(text ?? baseline.text);
      if ((preview && !ownsText()) || (!preview && nextText!==baseline.text && currentText!==baseline.text && nextText!==currentText)) {
        if(preview) cancel();
        showToast('字幕已被其他編輯更新，請重新開啟編輯');
        return {ok:false,reason:'edit-conflict'};
      }
      const resolvedText=preview || nextText!==baseline.text ? nextText : currentText;
      const resolved=resolveStyle(style);
      if(!resolved.ok) return resolved;
      const {currentStyle,resolvedStyle}=resolved;
      release();
      return editCue({cueId:cue.id, operation:style===undefined ? 'text' : 'text-style',
        value:style===undefined ? resolvedText : {text:resolvedText,style:resolvedStyle},
        baseline:style===undefined ? (preview ? baseline.text : currentText) : {text:currentText,style:currentStyle},
      });
    },
  });
  const ownsEditing = () => editor.isCurrent() && !track?.locked;
  activeCueEditors.add(ownsEditing);
  return editor;
}

export function splitCue({ cueId, textBefore, textAfter, timelineTime, beforeCommit }) {
  const cue = State.cues.find(c => c.id === cueId);
  if (!cue) return { ok: false, reason: 'cue-not-found' };
  if (cueTrackLocked(cue, '拆分字幕')) return { ok: false, reason: 'track-locked' };
  if (!String(textBefore ?? '').trim() || !String(textAfter ?? '').trim()) {
    showToast('不能在句首或句尾切分，以免產生空白字幕');
    return { ok: false, reason: 'blank-side' };
  }

  const isTimed = cue.timed !== false;
  const splitTime=isTimed ? snapTimeToFrame(timelineTime,State.fps,State.dropFrame) : 0;
  if (isTimed && (splitTime < cue.start + 0.05 || splitTime > cue.end - 0.05)) {
    showToast('切分點距離起訖太近，或是超出了字幕範圍');
    return { ok: false, reason: 'split-time-out-of-range' };
  }
  const originalEnd = cue.end;
  beforeCommit?.();
  cue.text = textBefore;
  if (isTimed) { cue.end = splitTime; delete cue._tempEnd; }

  const newCue = {
    id: newId(),
    start: splitTime,
    end: isTimed ? originalEnd : 0,
    text: textAfter,
    track: cue.track || 0,
    timed: isTimed,
    ...(cue.style ? { style: structuredClone(cue.style) } : {}),
  };
  const index = State.cues.indexOf(cue);
  State.cues.splice(index + 1, 0, newCue);
  sortCues();
  setSelection({ kind: 'sub', ids: [newCue.id] });
  State.activeEdge = 'start';
  emit('render:all');
  emit('render:selection');
  recordHistory('拆分字幕');
  return { ok: true, cue: newCue };
}

const clipboardStyles = new WeakMap();
export function copyCues(){
  const ids=State.selectedIds.length?State.selectedIds:[State.selectedId].filter(Boolean);
  if(!ids.length){ showToast('沒有選取的字幕'); return; }
  State.clipboard=structuredClone(State.cues.filter(c=>ids.includes(c.id)));
  for(const cue of State.clipboard){
    const track=State.tracks[cue.track||0];
    clipboardStyles.set(cue,{track,style:structuredClone(effStyle(cue,track))});
  }
  showToast(`已複製 ${State.clipboard.length} 條字幕`);
}

export function pasteCues(){
  if(!State.clipboard?.length){ showToast('剪貼簿是空的'); return; }
  if(State.listTrack < 0 || !State.tracks[State.listTrack]){ showToast('請先建立或選擇字幕軌道'); return; }
  if(trackLocked(State.listTrack, '貼上字幕')) return;
  const timedClip=State.clipboard.filter(c=>c.timed!==false);
  const minStart=timedClip.length ? Math.min(...timedClip.map(c=>c.start)) : 0;
  const delta=Media.displayTime()-minStart;
  const newCues=State.clipboard.map(c=>{
    const oldTrack = c.track || 0;
    const newTrack = State.listTrack;
    let newStyle = c.style ? structuredClone(c.style) : undefined;
    const copied=clipboardStyles.get(c);
    
    if (copied ? copied.track !== State.tracks[newTrack] : oldTrack !== newTrack) {
      const oldEffStyle = copied?.style || effStyle({ style: newStyle }, State.tracks[oldTrack]);
      const plan = planCueStyleAssignment({
        cue: { style: newStyle },
        targetTrack: State.tracks[newTrack],
        desiredStyle: oldEffStyle
      });
      newStyle = plan.style;
    }
    
    if(c.timed===false) return {...c, id:newId(), track:newTrack, style: newStyle};
    const s=subtitleTimeOnFrame(Math.max(0,c.start+delta));
    const end=subtitleTimeOnFrame(c.end+delta,s+1/getExactFps(State.fps||25));
    const pasted={...c, id:newId(), track:newTrack, start:s, end, style:newStyle};
    delete pasted._tempEnd;
    return pasted;
  });
  State.cues.push(...newCues);
  sortCues();
  setSelection({ kind:'sub', ids:newCues.map(c=>c.id), primary:newCues[0].id });
  extendDurationForCues(newCues);
  emit('render:all'); emit('render:selection'); recordHistory('貼上字幕');
  showToast(`已貼上 ${newCues.length} 條字幕`);
}

export function trimTrackSpaces() {
  if(trackLocked(State.listTrack, '整理字幕頭尾空白')) return;
  let changed = 0;
  State.cues.forEach(c => {
    if ((c.track || 0) === State.listTrack) {
      const orig = c.text || '';
      const trimmed = orig.replace(/^[ 　]+|[ 　]+$/gm, '');
      if (orig !== trimmed) {
        c.text = trimmed;
        changed++;
      }
    }
  });
  if (changed) {
    emit('render:all');
    emit('render:videoSub');
    recordHistory(`Trim頭尾空白 (${changed}條)`);
    emit('render:checkPanel');
  } else {
    showToast('目前軌道沒有需要 Trim 的空白');
  }
}

export function fixTrackDoubleSpaces() {
  if (trackLocked(State.listTrack, '修正雙重空白')) return 0;
  let changed = 0;
  for (const c of State.cues) {
    if ((c.track || 0) !== State.listTrack) continue;
    const orig = c.text || '';
    const next = fixDoubleSpacesInText(orig);
    if (next !== orig) {
      c.text = next;
      changed++;
    }
  }
  if (changed) {
    emit('render:all');
    emit('render:videoSub');
    recordHistory(`修正雙重空白 (${changed}條)`);
    emit('render:checkPanel');
    showToast(`已修正 ${changed} 句雙重空白`);
  } else {
    showToast('目前軌道沒有需要修正的雙重空白');
  }
  return changed;
}

export function fixTrackBracketSpaces() {
  if (trackLocked(State.listTrack, '修正括號旁空白')) return 0;
  let changed = 0;
  for (const c of State.cues) {
    if ((c.track || 0) !== State.listTrack) continue;
    const orig = c.text || '';
    const next = fixBracketSpacesInText(orig);
    if (next !== orig) {
      c.text = next;
      changed++;
    }
  }
  if (changed) {
    emit('render:all');
    emit('render:videoSub');
    recordHistory(`修正括號旁空白 (${changed}條)`);
    emit('render:checkPanel');
    showToast(`已修正 ${changed} 句括號旁空白`);
  } else {
    showToast('目前軌道沒有需要修正的括號旁空白');
  }
  return changed;
}

export function fixTrackOverlaps() {
  if (trackLocked(State.listTrack, '裁齊重疊時間碼')) return 0;
  const trackCues = State.cues.filter(c => (c.track || 0) === State.listTrack);
  const { trims, skippedCount } = planSafeOverlapTrims(trackCues, {
    fps: State.fps,
    dropFrame: State.dropFrame,
  });
  if (!trims.length) {
    showToast(skippedCount ? `有 ${skippedCount} 處同起點重疊無法自動裁齊，請手動調整` : '目前軌道沒有可裁齊的時間碼重疊');
    return 0;
  }
  for (const item of trims) {
    item.cue.end = item.newEnd;
  }
  sortCues();
  emit('render:all');
  emit('render:videoSub');
  recordHistory(`裁齊時間碼重疊 (${trims.length}條)`);
  emit('render:checkPanel');
  showToast(
    skippedCount
      ? `已裁齊 ${trims.length} 句重疊終點（另有 ${skippedCount} 處同起點重疊請手動確認）`
      : `已自動裁齊 ${trims.length} 句重疊終點`,
  );
  return trims.length;
}

export function fixTrackFlashGaps() {
  if (trackLocked(State.listTrack, '消除極短閃格間隙')) return 0;
  const trackCues = State.cues.filter(c => (c.track || 0) === State.listTrack);
  const cutTimes = hasDetectedSceneCuts() ? getActiveTimelineSceneCutTimes() : [];
  const bridges = planFlashGapBridges(trackCues, {
    fps: State.fps,
    dropFrame: State.dropFrame,
    cutTimes,
  });
  if (!bridges.length) {
    showToast('目前軌道沒有需要消除的 1–2 格極短閃格間隙');
    return 0;
  }
  for (const item of bridges) {
    item.cue.end = item.newEnd;
    delete item.cue._tempEnd;
  }
  sortCues();
  emit('render:all');
  emit('render:videoSub');
  recordHistory(`消除極短閃格 (${bridges.length}處)`);
  emit('render:checkPanel');
  showToast(`已消除 ${bridges.length} 處極短閃格間隙（前句收尾貼齊下句起點）`);
  return bridges.length;
}

export function applyCompareCueTime({ targetCueId, sourceCueId } = {}) {
  const targetCue = State.cues.find(item => item.id === targetCueId);
  const sourceCue = State.cues.find(item => item.id === sourceCueId);
  if (!targetCue || !sourceCue || sourceCue.timed === false) return { ok: false, changed: false };
  if (trackLocked(targetCue.track || 0, '套用另一側時間碼')) return { ok: false, changed: false };
  const safeFps = Math.max(1, State.fps || 30);
  const nextStart = snapTimeToFrame(sourceCue.start, safeFps, State.dropFrame);
  const nextEnd = Math.max(
    snapTimeToFrame(sourceCue.end, safeFps, State.dropFrame),
    snapTimeToFrame(nextStart + 1 / safeFps, safeFps, State.dropFrame),
  );
  if (
    targetCue.timed !== false
    && Math.abs((targetCue.start || 0) - nextStart) < 1e-6
    && Math.abs((targetCue.end || 0) - nextEnd) < 1e-6
  ) {
    return { ok: true, changed: false };
  }
  History.cancelPreviewsForTargets([targetCue]);
  targetCue.start = nextStart;
  targetCue.end = nextEnd;
  targetCue.timed = true;
  sortCues();
  sweepContainedCues([targetCue]);
  recordHistory('套用另一側時間碼');
  return { ok: true, changed: true };
}

export function applyCompareCueText({ targetCueId, sourceCueId } = {}) {
  const targetCue = State.cues.find(item => item.id === targetCueId);
  const sourceCue = State.cues.find(item => item.id === sourceCueId);
  if (!targetCue || !sourceCue) return { ok: false, changed: false };
  if (trackLocked(targetCue.track || 0, '套用另一側字幕文字')) return { ok: false, changed: false };
  const nextText = String(sourceCue.text || '');
  if (String(targetCue.text || '') === nextText) {
    return { ok: true, changed: false };
  }
  History.cancelPreviewsForTargets([targetCue]);
  targetCue.text = nextText;
  recordHistory('套用另一側字幕文字');
  return { ok: true, changed: true };
}

export function alignTrackShotChanges() {
  if (trackLocked(State.listTrack, '切鏡對齊字幕')) return 0;
  if (!hasDetectedSceneCuts()) {
    showToast('尚未偵測鏡頭切換，請先在「切鏡」面板執行偵測');
    return 0;
  }
  const cutTimes = getActiveTimelineSceneCutTimes();
  if (!cutTimes.length) {
    showToast('目前靈敏度下沒有可用的切鏡點');
    return 0;
  }
  const trackCues = State.cues.filter(c => (c.track || 0) === State.listTrack);
  const { updates, skipped } = planShotChangeAlignments({
    cues: trackCues,
    cutTimes,
    fps: State.fps,
    dropFrame: State.dropFrame,
  });
  if (!updates.length) {
    showToast(skipped
      ? `有 ${skipped} 句因鄰近字幕重疊或過短而略過，請手動微調`
      : '目前軌道沒有需要切鏡對齊的字幕');
    return 0;
  }
  const byId = new Map(trackCues.map(c => [c.id, c]));
  let applied = 0;
  for (const u of updates) {
    const cue = byId.get(u.cueId);
    if (!cue) continue;
    cue.start = u.start;
    cue.end = u.end;
    delete cue._tempEnd;
    applied++;
  }
  if (applied) {
    sortCues();
    emit('render:all');
    emit('render:videoSub');
    recordHistory(`切鏡對齊字幕 (${applied}條)`);
    emit('render:checkPanel');
    showToast(`已切鏡對齊 ${applied} 句字幕${skipped ? `（另有 ${skipped} 句因鄰近限制略過）` : ''}`);
  }
  return applied;
}

function resolveBestSpeechPeaks(source, isExternal = false) {
  if (!source) return null;
  const res = Wave?.resolution || 100;
  const state = typeof Wave?._sourceState === 'function' ? Wave._sourceState(source, false) : null;
  if (state?.vocals?.peaks instanceof Float32Array && state.vocals.peaks.length >= 2) {
    return { peaks: state.vocals.peaks, resolution: res };
  }
  const fallback = source?.peaks instanceof Float32Array
    ? source.peaks
    : (!isExternal && (source?.primary || source?.audioSrc === 'video' || source?.audioSourceId === 'video') ? (Wave?.peaks || null) : null);
  const detail = typeof Wave?.getSourceWaveform === 'function'
    ? Wave.getSourceWaveform(source, fallback)
    : { peaks: fallback };
  if (detail?.peaks instanceof Float32Array && detail.peaks.length >= 2) {
    return { peaks: detail.peaks, resolution: res };
  }
  return null;
}

export function buildCurrentTimelineSpeechEnvelope(startSec, endSec) {
  const externalAudioSources = Array.isArray(Media?.externalAudioSources)
    ? Media.externalAudioSources
    : (Media?.externalAudio?.list?.() || []);
  return buildTimelineEnergyEnvelope({
    clips: State.clips,
    videoTracks: State.videoTracks,
    externalAudioSources,
    audioProject: State.audioProject,
    getPeaksForSource: resolveBestSpeechPeaks,
    startSec,
    endSec,
  });
}

export function maybeSnapIoToSpeech(edge, rawFrameTime, fps = State.fps, { minTime = 0, maxTime = Infinity } = {}) {
  if (!State.speechIoSnap || !Number.isFinite(rawFrameTime)) {
    return { time: rawFrameTime, snappedToSpeech: false };
  }
  const env = buildCurrentTimelineSpeechEnvelope(Math.max(0, rawFrameTime - 2.0), rawFrameTime + 2.0);
  if (!env.hasSignal) return { time: rawFrameTime, snappedToSpeech: false };
  return snapSinglePointToSpeech({
    edge,
    rawFrameTime,
    minTime,
    maxTime,
    envelope: env.envelope,
    envelopeStartSec: env.startSec,
    resolution: env.resolution,
    fps,
    dropFrame: State.dropFrame,
    rules: State,
  });
}

export function alignCuesToSpeechEnergy({ scope = 'track', explicitCues = null } = {}) {
  let targetCues = [];
  if (Array.isArray(explicitCues)) {
    targetCues = explicitCues.filter(c => c && c.timed !== false);
  } else if (scope === 'sel') {
    const selSet = new Set(State.selectedIds?.length ? State.selectedIds : (State.selectedId ? [State.selectedId] : []));
    targetCues = State.cues.filter(c => (c.track || 0) === State.listTrack && selSet.has(c.id) && c.timed !== false);
    if (!targetCues.length) {
      showToast('請先在目前軌道選取至少一條字幕');
      return 0;
    }
  } else if (scope === 'all') {
    targetCues = State.cues.filter(c => c.timed !== false && !State.tracks[c.track || 0]?.locked);
  } else {
    if (trackLocked(State.listTrack, '語音起訖對齊')) return 0;
    targetCues = State.cues.filter(c => (c.track || 0) === State.listTrack && c.timed !== false);
  }

  if (!targetCues.length) {
    showToast('沒有可供語音對齊的定時字幕');
    return 0;
  }
  if (cuesTrackLocked(targetCues, '語音起訖對齊')) return 0;

  let minSec = Infinity;
  let maxSec = 0;
  for (const c of targetCues) {
    if (Number.isFinite(c.start) && c.start < minSec) minSec = c.start;
    if (Number.isFinite(c.end) && c.end > maxSec) maxSec = c.end;
  }
  if (!Number.isFinite(minSec) || maxSec <= minSec) {
    showToast('沒有有效的字幕時間區間可供語音對齊');
    return 0;
  }

  const env = buildCurrentTimelineSpeechEnvelope(Math.max(0, minSec - 2.5), maxSec + 2.5);
  if (!env.hasSignal) {
    showToast('目前時間軸尚無可用的音訊波形資料，請先載入影音並等待波形就緒');
    return 0;
  }

  const cutTimes = hasDetectedSceneCuts() ? getActiveTimelineSceneCutTimes() : [];
  const { updates, skipped } = planSpeechEnergyAlignments({
    cues: targetCues,
    envelope: env.envelope,
    envelopeStartSec: env.startSec,
    resolution: env.resolution,
    fps: State.fps,
    dropFrame: State.dropFrame,
    cutTimes,
    rules: State,
    shotQcRules: State,
    minReadableFrames: 15,
    maxCps: 15,
  });

  if (!updates.length) {
    showToast(skipped
      ? `有 ${skipped} 句因鄰近限制略過，其餘字幕已貼齊語音邊界`
      : '所選範圍內的字幕已貼齊語音邊界，或該區段無明顯說話起訖');
    return 0;
  }

  const byId = new Map(targetCues.map(c => [c.id, c]));
  let applied = 0;
  for (const u of updates) {
    const cue = byId.get(u.cueId);
    if (!cue) continue;
    cue.start = u.start;
    cue.end = u.end;
    delete cue._tempEnd;
    applied++;
  }

  if (applied) {
    sortCues();
    emit('render:all');
    emit('render:videoSub');
    recordHistory(`語音起訖對齊 (${applied}條)`);
    emit('render:checkPanel');
    showToast(`已語音對齊 ${applied} 句字幕${skipped ? `（另有 ${skipped} 句因鄰近限制略過）` : ''}`);
  }
  return applied;
}

export function currentSubtitleCompareSnapshot() {
  return {
    tracks: State.tracks,
    cues: State.cues,
    fps: State.fps,
    dropFrame: State.dropFrame,
  };
}

export function doCompareTrack() {
  if (State.tracks.length < 1) { showToast('沒有足夠的字幕軌道可供比對'); return; }
  const DESK = (typeof window !== 'undefined' && window.subtool) || null;
  if (DESK?.openCompareWindow) {
    import('./subtitle-comparison-engine.js').then(({ openSubtitleCompareSession }) => {
      openSubtitleCompareSession(currentSubtitleCompareSnapshot());
    });
  } else {
    showToast('此功能僅限桌面版使用');
  }
}

function _uniqueCopiedTrackName(srcName, requestedName = '') {
  const names = State.tracks.map(t => t.name);
  const trimmed = String(requestedName || '').trim();
  if (trimmed && !names.includes(trimmed)) return trimmed;
  const base = (trimmed || (srcName + '_複製'));
  let name = base, n = 1;
  while (names.includes(name)) name = base + (n++);
  return name;
}

export function doCopyTrack() {
  const srcIdx = State.listTrack;
  const srcTrack = State.tracks[srcIdx];
  if (!srcTrack) { showToast('請先選擇一個字幕軌道'); return; }
  const srcCues = State.cues.filter(c => (c.track || 0) === srcIdx);
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const suggestedName = _uniqueCopiedTrackName(srcTrack.name);
  const copy=withText=>{
    if(!session.isCurrent() || !ownsWorkspace()) return;
    const index=State.tracks.indexOf(srcTrack);
    if(index<0) return;
    const current=State.cues.filter(c=>(c.track||0)===index);
    if(current.length!==srcCues.length || !srcCues.every(c=>current.includes(c))){
      showToast('軌道內容已變更，請重新確認複製'); return;
    }
    const rawName = typeof document !== 'undefined' ? (document.getElementById('copyTrackNameInput')?.value || '') : '';
    session.close({committed:true});
    _execCopyTrack(index,withText,rawName);
  };
  const escapeHTML = s => String(s).replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
  const session=openModal('複製字幕軌道',
    `<div class="dlg-stack">` +
    `<div class="dlg-meta"><span>來源軌道</span><b>${escapeHTML(srcTrack.name)}（${srcCues.length} 條）</b></div>` +
    `<div class="dlg-field"><label for="copyTrackNameInput">新軌道名稱</label><input id="copyTrackNameInput" type="text" maxlength="64" value="${escapeHTML(suggestedName)}"></div>` +
    `</div>`,
    [
      { label: '含文字內容', primary: true, enterDefault: true, act: () => copy(true) },
      { label: '僅複製時間點（文字清空）', act: () => copy(false) },
      { label: '取消', act: () => session.close() }
    ]
  );
  setTimeout(() => {
    if (!session.isCurrent() || typeof document === 'undefined') return;
    const inp = document.getElementById('copyTrackNameInput');
    inp?.focus?.();
    inp?.select?.();
  }, 0);
}

function _execCopyTrack(srcIdx, withText, requestedName = '') {
  const srcTrack = State.tracks[srcIdx]; if (!srcTrack) return;
  const name = _uniqueCopiedTrackName(srcTrack.name, requestedName);
  
  const heightPatch = typeof srcTrack.height === 'number' && Number.isFinite(srcTrack.height) && srcTrack.height > 0
    ? { height: Math.max(20, srcTrack.height) }
    : {};
  const tk = {
    name,
    visible: true,
    locked: false,
    ...subtitleTrackMetadataSnapshot(srcTrack),
    ...heightPatch,
    ...trackStyleSnapshot(srcTrack),
  };
  const newIdx = State.tracks.length;
  State.tracks.push(tk);
  ensureTrackCount(State.tracks.length);
  
  const srcCues = State.cues.filter(c => (c.track || 0) === srcIdx);
  for (const c of srcCues) {
    State.cues.push({ id: newId(), start: c.start, end: c.end, text: withText ? (c.text || '') : '', track: newIdx, timed: c.timed,
      ...(c.style ? { style: structuredClone(c.style) } : {}) });
  }
  
  sortCues();
  State.listTrack = newIdx;
  
  emit('render:all');
  emit('timeline:invalidate');
  emit('render:listTrackSel');
  
  recordHistory('複製字幕軌道');
  showToast(`已複製到「${name}」（${srcCues.length} 條）`);
}

export function removeSrtTags(options = {}) {
  const trackOnly = Boolean(options && typeof options === 'object' && options.trackOnly);
  if (trackOnly) {
    if (State.listTrack < 0 || !State.tracks[State.listTrack]) {
      showToast('請先選擇一個字幕軌道');
      return 0;
    }
    if (trackLocked(State.listTrack, '清除本軌 SRT 標籤')) return 0;
    let changedCount = 0;
    for (const c of State.cues) {
      if ((c.track || 0) !== State.listTrack || !c.text) continue;
      const nt = c.text.replace(/<[^>]+>|\{\\[^}]+\}/g, '');
      if (nt !== c.text) {
        c.text = nt;
        changedCount++;
      }
    }
    if (changedCount > 0) {
      recordHistory(`清除本軌 SRT 標籤 (${changedCount}條)`);
      emit('render:all');
      emit('render:checkPanel');
      setStatus(`已清除本軌 ${changedCount} 句 SRT 標籤`, 'ok');
      showToast(`已清除本軌 ${changedCount} 句 SRT 標籤`);
    } else {
      setStatus('目前軌道未發現可清除的標籤', '');
      showToast('目前軌道未發現可清除的標籤');
    }
    return changedCount;
  }

  let changed = false;
  let skippedLocked = false;
  State.cues.forEach(c => {
    if (c.text) {
      const nt = c.text.replace(/<[^>]+>|\{\\[^}]+\}/g, '');
      if (nt !== c.text) {
        if (State.tracks[c.track || 0]?.locked) { skippedLocked = true; return; }
        c.text = nt; changed = true;
      }
    }
  });
  if (changed) {
    recordHistory('清除 SRT 標籤'); emit('render:all');
    setStatus(skippedLocked ? '已清除未鎖定軌標籤，並跳過鎖定軌' : '已清除所有標籤', 'ok');
  } else {
    setStatus(skippedLocked ? '未修改：已跳過鎖定軌字幕' : '未發現可清除的標籤', '');
  }
  return changed ? 1 : 0;
}

export function removeTrackSrtTags() {
  return removeSrtTags({ trackOnly: true });
}

export function exitSubModeForProjectSwitch() {
  if (!State.subMode) return false;
  State.subMode = false;
  const smb = document.getElementById('subModeBtn');
  if (smb) smb.classList.remove('sub-active');
  document.body?.classList?.remove('sub-mode-on');
  if (State._prevAutoSelect !== undefined && State.autoSelect !== State._prevAutoSelect) {
    toggleAutoSelect({ force: true, persist: false });
  }
  if (State._prevOverwriteMode !== undefined && State.overwriteMode !== State._prevOverwriteMode) {
    toggleOverwriteMode({ force: true, persist: false });
  }
  if (State._prevOverwriteKeep !== undefined && State.overwriteKeep !== State._prevOverwriteKeep) {
    toggleOverwriteKeep({ force: true, persist: false });
  }
  delete State._subModeSequence;
  delete State._subModeTouchedIds;
  return true;
}

export function toggleSubMode(force = false) {
  State.subMode = !State.subMode;
  const smb = document.getElementById('subModeBtn');
  if (smb) smb.classList.toggle('sub-active', State.subMode);
  document.body.classList.toggle('sub-mode-on', State.subMode);
  
  if (State.subMode) {
    State._prevAutoSelect = State.autoSelect;
    State._prevOverwriteMode = State.overwriteMode;
    State._prevOverwriteKeep = State.overwriteKeep;
    if (State.autoSelect) toggleAutoSelect({ force: true, persist: false });
    if (State.overwriteMode) toggleOverwriteMode({ force: true, persist: false });
    if (!State.overwriteKeep) toggleOverwriteKeep({ force: true, persist: false });

    State._subModeSequence = State.cues.map(c => c.id);
    setStatus('🎯 上字幕模式 ON — I 設起點，O 設終點後自動前進', 'ok');
  } else {
    if (State._prevAutoSelect !== undefined && State.autoSelect !== State._prevAutoSelect) toggleAutoSelect({ force: true, persist: false });
    if (State._prevOverwriteMode !== undefined && State.overwriteMode !== State._prevOverwriteMode) toggleOverwriteMode({ force: true, persist: false });
    if (State._prevOverwriteKeep !== undefined && State.overwriteKeep !== State._prevOverwriteKeep) toggleOverwriteKeep({ force: true, persist: false });

    finalizeProvisionalCueEnds();
    delete State._subModeSequence;
    delete State._subModeTouchedIds;
    sortCues();
    emit('render:all');
    Media.pause(); setStatus('上字幕模式 OFF', '');
  }
}

/**
 * 切換「播放時自動選取對應字幕」模式。
 * 
 * 附帶防禦：上字幕模式（subMode）期間強制關閉自動選取，避免按鍵與選取狀態互相干擾。
 * 
 * @param {object} [options]
 * @param {boolean} [options.force=false] 是否忽略 subMode 限制強制切換
 * @param {boolean} [options.persist=true] 是否寫入設定檔
 */
export function toggleAutoSelect({ force, persist = true } = {}) {
  if (State.subMode && !force) { setStatus('上字幕模式中強制關閉自動選取', 'err'); return; }
  State.autoSelect = !State.autoSelect;
  document.querySelectorAll('.auto-select-btn').forEach(btn => {
    btn.textContent = State.autoSelect ? '自動選取' : '不自動選取';
    btn.classList.toggle('on', State.autoSelect);
  });
  setStatus(`播放時自動選取：${State.autoSelect ? '開' : '關'}`, 'ok');
  if (persist) saveConfig();
}

/**
 * 切換「字幕覆蓋鎖定」模式（解鎖可自由重疊 vs 鎖定不可覆蓋）。
 * 
 * 附帶防禦：上字幕模式（subMode）期間強制鎖定為不可覆蓋。
 * 
 * @param {object} [options]
 * @param {boolean} [options.force=false] 是否忽略 subMode 限制強制切換
 * @param {boolean} [options.persist=true] 是否寫入設定檔
 */
export function toggleOverwriteMode({ force, persist = true } = {}) {
  if (State.subMode && !force) { setStatus('上字幕模式中強制鎖定不可覆蓋', 'err'); return; }
  State.overwriteMode = !State.overwriteMode;
  document.querySelectorAll('.ow-toggle-btn').forEach(btn => {
    btn.textContent = State.overwriteMode ? '可覆蓋' : '不覆蓋';
    btn.classList.remove('primary');
    btn.classList.toggle('on', State.overwriteMode);
  });
  document.querySelectorAll('.ow-keep-btn').forEach(btn => {
    btn.classList.toggle('inactive-mode', !State.overwriteMode);
    btn.disabled = !State.overwriteMode;
  });
  setStatus(`覆蓋模式：${State.overwriteMode ? '解鎖 (可自由重疊)' : '鎖定 (不可覆蓋)'}`, 'ok');
  if (persist) saveConfig();
}

/**
 * 切換字幕重疊時的行為（保留起點推移 vs 裁切直接截斷）。
 * 
 * 附帶防禦：未開啟覆蓋時不接受使用者切換；上字幕模式期間強制維持保留後方字幕。
 * 
 * @param {object} [options]
 * @param {boolean} [options.force=false] 是否供上字幕模式保存／還原時略過限制
 * @param {boolean} [options.persist=true] 是否寫入設定檔
 */
export function toggleOverwriteKeep({ force, persist = true } = {}) {
  if (State.subMode && !force) { setStatus('上字幕模式中強制保留後方字幕', 'err'); return; }
  if (!State.overwriteMode && !force) return;
  State.overwriteKeep = !State.overwriteKeep;
  document.querySelectorAll('.ow-keep-btn').forEach(btn => {
    btn.textContent = State.overwriteKeep ? '保留' : '裁切';
    btn.classList.toggle('keep', State.overwriteKeep);
    btn.classList.toggle('del', !State.overwriteKeep);
  });
  setStatus(`重疊行為：${State.overwriteKeep ? '保留 (起點推移)' : '裁切 (直接截斷)'}`, 'ok');
  if (persist) saveConfig();
}
