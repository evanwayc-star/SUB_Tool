/* ==============================================================================
   SUB Tool — Module Architecture Protection ("src/sequence.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作。
============================================================================== */
/* SUB Tool — 影片序列模型（時間軸上的影片區塊，v4.10.0 起支援多視訊軌）
   每個 clip = { id, name, path(桌面)|web:{url}(網頁), dur(來源總長), in, out(修剪), offset(時間軸位置),
                 vtrack(視訊軌索引，0=最底/基底，數字越大越上層＝越優先覆蓋),
                 fps(來源實測), peaks(波形 Float32Array|null), primary(第一支影片) }
   時間域約定：
     - 「時間軸時間 t」= 全工具的權威時間（字幕/播放頭/時碼都用它）
     - 「來源時間 s」 = 影片檔內部時間；s = t - offset + in
   不變量：同一 vtrack 的 clip 彼此不重疊（不同軌可重疊＝疊層）；offset ≥ 0；0 ≤ in < out ≤ dur。
   單一 clip 且 offset=0、in=0、vtrack=0 時映射為恆等 → 與舊版行為完全相容。
   ★ clipAt(t) 回傳「最上層」的作用中 clip（top-occludes）；播放預覽即顯示它。 */
import { State, ensureVideoTrackCount, videoTrackVisible } from './state.js';
import { emit } from './events.js';
import { audioLimiterSnapshot, audioMotherPath, restoreAudioLimiterState } from '../shared/audio-loudness.cjs';
import { fadeWindow } from '../shared/clip-fade.cjs';
import { fixedFrameTime, isStillClip } from '../shared/clip-visual.cjs';
import { sourceTime, timelineTime } from './sequence-time.js';

let _clipSeq = 1;
const EPS = 1e-6;
const vt = c => c.vtrack || 0;
// Presenter metadata is evidence about the source, not an edit to a clip.
// Bind it to the live object and source identity; it never enters History or
// the saved project until the user explicitly extends the clip.
const sourceDurations = new WeakMap();
// A deleted placement can be recreated by History. Only the explicit restore
// path can reattach this evidence; arbitrary same-id objects cannot claim it.
const sourceDurationsForUndo = new Map();
const MAX_DURATION_UNDO_EVIDENCE = 4096;
let sourceDurationEpoch = 0;
const runtimeClipAssets = new Map();
function cacheClipRuntime(c){
  const k = c?.path || c?.web?.url;
  if(!k) return;
  const prev = runtimeClipAssets.get(k) || {};
  const next = {
    peaks: c.peaks || prev.peaks || null,
    proxyUrl: c.proxyUrl || prev.proxyUrl || null,
    web: c.web ? { ...c.web } : (prev.web || null),
  };
  if(next.peaks || next.proxyUrl || next.web) runtimeClipAssets.set(k, next);
}
const sourceLocator = c => audioMotherPath(c)||c?.web?.url||null;
const sourceIdentity = c => JSON.stringify([audioMotherPath(c)||null, c?.path ? null : c?.web?.url||null, c?.audioSourceId||null]);

/* 插入先計算整條同軌的連鎖位移；任何一段受鎖保護，就不可套用部分計畫。
   gesture 與換軌 command 共用同一個准入，避免 caller 各自猜需要移動的鄰片。 */
function overlapPlan(moved, v){
  const list = Array.isArray(moved)
    ? moved.filter(Boolean)
    : (moved instanceof Set ? [...moved].filter(Boolean) : (moved ? [moved] : []));
  if (!list.length) return [];
  const hasExplicitTrack = list.length === 1 && v !== undefined;
  const targetTrackFor = clip => (hasExplicitTrack ? v : vt(clip));
  for (const c of list) {
    const dest = targetTrackFor(c);
    if (!State.clips.includes(c) || c.locked
      || State.videoTracks[vt(c)]?.locked || State.videoTracks[dest]?.locked) return null;
  }
  const movedSet = new Set(list);
  const affectedTracks = [...new Set(list.map(targetTrackFor))];
  const changes = [];
  for (const trackIdx of affectedTracks) {
    const sorted = State.clips
      .filter(c => (movedSet.has(c) ? targetTrackFor(c) === trackIdx : vt(c) === trackIdx))
      .sort((a, b) => (a.offset - b.offset) || (movedSet.has(a) === movedSet.has(b) ? 0 : (movedSet.has(a) ? -1 : 1)));
    let prevEnd = -Infinity;
    for (const c of sorted) {
      const offset = c.offset < prevEnd - EPS ? prevEnd : c.offset;
      if (offset !== c.offset) {
        if (c.locked) return null;
        changes.push({ clip: c, offset });
      }
      prevEnd = Math.max(prevEnd, offset + Seq.len(c));
    }
  }
  return changes;
}

/* 關閉選取片段前方空白（Backspace）：
   - ripple=false（僅移選取）：將同軌被未選取片段隔開的連續選取子區段各自往左貼齊前一段結尾，未選取片段不動。
   - ripple=true（連鎖移動）：從同軌第一個前方有空白的選取片段起，連同後續未鎖定片段一起往左平移。 */
function closeGapLeftPlan(selected, { ripple = false } = {}) {
  const list = (Array.isArray(selected) ? selected : (selected ? [selected] : []))
    .filter(c => c && State.clips.includes(c));
  if (!list.length) return [];
  for (const c of list) {
    if (c.locked || State.videoTracks[vt(c)]?.locked) return null;
  }
  const selSet = new Set(list);
  const affectedTracks = [...new Set(list.map(vt))];
  const changes = [];
  for (const trackIdx of affectedTracks) {
    const trackClips = State.clips
      .filter(c => vt(c) === trackIdx)
      .sort((a, b) => a.offset - b.offset);
    if (ripple) {
      let searchFrom = 0;
      while (searchFrom < trackClips.length) {
        let anchorIdx = -1;
        let shift = 0;
        for (let i = searchFrom; i < trackClips.length; i++) {
          const c = trackClips[i];
          if (!selSet.has(c)) continue;
          const prevEnd = i > 0 ? Seq.clipEnd(trackClips[i - 1]) : 0;
          if (prevEnd - c.offset < -1e-4) {
            anchorIdx = i;
            shift = prevEnd - c.offset;
            break;
          }
        }
        if (anchorIdx < 0) break;
        let stoppedAt = trackClips.length;
        for (let i = anchorIdx; i < trackClips.length; i++) {
          const other = trackClips[i];
          if (other.locked) { stoppedAt = i + 1; break; }
          changes.push({ clip: other, offset: Math.max(0, other.offset + shift) });
        }
        searchFrom = stoppedAt;
      }
    } else {
      let i = 0;
      while (i < trackClips.length) {
        if (!selSet.has(trackClips[i])) { i++; continue; }
        const runStart = i;
        while (i < trackClips.length && selSet.has(trackClips[i])) i++;
        const runEnd = i;
        for (let k = runStart; k < runEnd; k++) {
          const prevEnd = k > 0 ? Seq.clipEnd(trackClips[k - 1]) : 0;
          const shift = prevEnd - trackClips[k].offset;
          if (shift < -1e-4) {
            for (let m = k; m < runEnd; m++) {
              const targetClip = trackClips[m];
              changes.push({ clip: targetClip, offset: Math.max(0, targetClip.offset + shift) });
            }
            break;
          }
        }
      }
    }
  }
  return changes;
}
const Seq = {
  /* ---- 查詢 ---- */
  active(){ return State.clips.length > 0; },
  multi(){ return State.clips.length > 1; },
  isFrozen(c){ return fixedFrameTime(c)!=null; },
  isStill(c){ return isStillClip(c); },
  len(c){ return Math.max(0, (c.out - c.in) / (Number(c.speed) > 0 ? Number(c.speed) : 1)); },
  clipEnd(c){ return c.offset + this.len(c); },
  /* 序列結尾（所有 clip 的最右緣；無 clip 回 0） */
  end(){ return State.clips.reduce((m, c) => Math.max(m, this.clipEnd(c)), 0); },
  byId(id){ return State.clips.find(c => c.id === id) || null; },
  primary(){ return State.clips.find(c => c.primary && c.type !== 'image') || State.clips.find(c => c.type !== 'image') || null; },
  /* 視訊軌數：至少 State.videoTracks.length，且涵蓋現有 clip 的最高軌 */
  trackCount(){ let m = 0; for(const c of State.clips) m = Math.max(m, vt(c) + 1); return Math.max(State.videoTracks.length || 1, m); },
  trackClips(v){ return State.clips.filter(c => vt(c) === v); },
  trackEnd(v){ return this.trackClips(v).reduce((m, c) => Math.max(m, this.clipEnd(c)), 0); },
  isActiveAt(c, t){ return t >= c.offset - EPS && t < this.clipEnd(c) - EPS; },
  /* 指定軌上，t 所在的 clip */
  clipAtOnTrack(t, v){ for(const c of State.clips){ if(vt(c) === v && this.isActiveAt(c, t)) return c; } return null; },
  /* t 所在、所有軌的作用中 clip（依 vtrack 由下而上排序，供匯出疊層與音訊混音） */
  clipsAt(t){ return State.clips.filter(c => this.isActiveAt(c, t)).sort((a, b) => vt(a) - vt(b)); },
  editClipAt(t){ return this.clipsAt(t).findLast(c=>c.type!=='image'&&videoTrackVisible(vt(c)))||null; },
  /* ★ 最上層「可見」的作用中 clip（top-occludes）：播放預覽顯示它；隱藏的視訊軌不列入（跳到下一層）；圖片不列入 */
  clipAt(t){ const a = this.clipsAt(t); for(let i = a.length - 1; i >= 0; i--){ if(!isStillClip(a[i]) && videoTrackVisible(vt(a[i]))) return a[i]; } return null; },
  /* t 之後（不含）下一個開始的 clip（任一軌）；間隙播放時用來得知何時有內容切入 */
  nextAfter(t){
    let best = null;
    for(const c of State.clips){ if(!isStillClip(c) && c.offset > t + EPS && (!best || c.offset < best.offset)) best = c; }
    return best;
  },
  /* ---- 時間映射 ---- */
  toSource(t, c){
    return sourceTime(t,c);
  },
  toTimeline(s, c){
    return timelineTime(s,c);
  },
  // 反向音訊快取只含目前來源區間；播放器秒數仍由序列層轉換。
  toReverseAudio(t, c){ return c.out - this.toSource(t, c); },
  /* mpv/libass 吃來源時間，但字幕與播放頭都存時間軸時間。
     live window 必須先在時間軸篩選，再做來源映射；反過來會把 offset clip 的字幕全濾掉。 */
  timedRangesForSource(ranges,clip,{center=null,radius=null}={}){
    const list=Array.isArray(ranges)?ranges:[];
    const hasWindow=Number.isFinite(center)&&Number.isFinite(radius)&&radius>=0;
    return list
      .filter(range=>range?.timed===false||!hasWindow
        ||(Number(range?.end)>=center-radius&&Number(range?.start)<=center+radius))
      .map(range=>{
        const copy={...range};
        if(clip&&range?.timed!==false){
          const start=this.toSource(Number(range.start)||0,clip);
          const end=this.toSource(Number(range.end)||0,clip);
          copy.start=Math.min(start,end);
          copy.end=Math.max(start,end);
        }
        return copy;
      });
  },

  /* ---- 變更 ---- */
  persistentMetadata(c){
    return {id:c.id,name:c.name,path:audioMotherPath(c),...audioLimiterSnapshot(c),
      web:c.web?{url:c.web.url}:null,dur:c.dur,fps:c.fps||0,primary:!!c.primary,
      ...(c.type?{type:c.type}:{}),scale:c.scale??1,posX:c.posX??0.5,posY:c.posY??0.5,
      ...(c.natW>0&&c.natH>0?{natW:c.natW,natH:c.natH}:{}),
      ...(c.height!=null?{height:c.height}:{}),
      locked:!!c.locked,muted:!!c.muted,mpvExactSeek:!!c.mpvExactSeek,mpvSeekOffset:c.mpvSeekOffset||0,
      speed:Number(c.speed)>0?Number(c.speed):1,reverse:!!c.reverse,
      ...(fixedFrameTime(c)!=null?{freezeTime:fixedFrameTime(c)}:{}),
      audioSrc:c.audioSrc||null,audioSourceId:c.audioSourceId||null,audioDetached:!!c.audioDetached,
      in:c.in,out:c.out,offset:c.offset,vtrack:vt(c),fadeIn:c.fadeIn||0,fadeOut:c.fadeOut||0,
      ...(c.fadeSourceLength!=null?{fadeSourceOffset:c.fadeSourceOffset||0,fadeSourceLength:c.fadeSourceLength}:{}),
    };
  },
  restoreMetadata(c,s,{restoreDuration=false}={}){
    restoreAudioLimiterState(c,s);
    const metadata=this.persistentMetadata(s);
    if(fixedFrameTime(c)!==fixedFrameTime(s)) delete c.freezeWeb;
    if(fixedFrameTime(s)!=null) c.freezeTime=fixedFrameTime(s);
    else { delete c.freezeTime; delete c.freezeWeb; }
    if(restoreDuration) c.dur=metadata.dur;
    for(const key of ['in','out','offset','vtrack','fadeIn','fadeOut','scale','posX','posY','locked','muted','mpvExactSeek','mpvSeekOffset','audioDetached','speed','reverse']) c[key]=metadata[key];
    for(const key of ['fadeSourceOffset','fadeSourceLength','height']){
      if(s[key]!=null) c[key]=s[key]; else delete c[key];
    }
    if(s.type==='image') c.type='image';
    if(s.natW>0&&s.natH>0){c.natW=s.natW;c.natH=s.natH;}
    return c;
  },
  planSplit(c,t,{minimum=0.2}={}){
    if(!c||c.locked) return null;
    const cut=this.toSource(t,c);
    const minSource=minimum*(Number(c.speed)>0?Number(c.speed):1);
    if(cut<c.in+minSource||cut>c.out-minSource) return null;
    const rawOrigin=Number(c.fadeSourceOffset);
    const origin=Number.isFinite(rawOrigin)?Math.max(0,rawOrigin):0;
    const {length}=fadeWindow(c);
    const metadata=this.persistentMetadata(c);
    delete metadata.id;
    return {
      left:{[c.reverse?'in':'out']:cut,fadeSourceOffset:origin,fadeSourceLength:length},
      right:{...metadata,primary:false,peaks:c.peaks,web:c.web?{...c.web}:null,
        ...(c.proxyUrl?{proxyUrl:c.proxyUrl}:{}),[c.reverse?'out':'in']:cut,offset:t,
        ...(this.isFrozen(c)?{freezeWeb:c.freezeWeb}:{}),
        fadeSourceOffset:origin+t-c.offset,fadeSourceLength:length},
    };
  },
  add(meta){
    const c = { id: 'clip' + (_clipSeq++), in: 0, vtrack: 0, peaks: null, primary: false, ...meta };
    if(c.out == null) c.out = c.dur;
    if(c.offset == null) c.offset = this.trackEnd(vt(c));   // 預設接在「同軌」尾端
    State.clips.push(c);
    cacheClipRuntime(c);
    this.sort(); this.recomputeDuration();
    return c;
  },
  remove(id){
    const i = State.clips.findIndex(c => c.id === id);
    if(i >= 0) State.clips.splice(i, 1);
    this.recomputeDuration();
  },
  clear(){ State.clips.length = 0; sourceDurationsForUndo.clear(); runtimeClipAssets.clear(); sourceDurationEpoch++; },
  sort(){ State.clips.sort((a, b) => (vt(a) - vt(b)) || (a.offset - b.offset)); },
  observeSourceDuration(c,dur){
    dur=Number(dur);
    if(!c||!State.clips.includes(c)||!Number.isFinite(dur)||dur<=0) return;
    const identity=sourceIdentity(c);
    for(const target of State.clips){
      if(target!==c&&(!sourceLocator(c)||sourceIdentity(target)!==identity)) continue;
      const previous=sourceDurations.get(target);
      const known=previous?.identity===identity&&previous.epoch===sourceDurationEpoch?previous.duration:0;
      const evidence={identity,epoch:sourceDurationEpoch,duration:Math.max(known,Number(target.dur)||0,dur)};
      sourceDurations.set(target,evidence);
      if(target.id&&sourceLocator(target)) {
        sourceDurationsForUndo.delete(target.id);
        sourceDurationsForUndo.set(target.id,evidence);
        while(sourceDurationsForUndo.size>MAX_DURATION_UNDO_EVIDENCE)
          sourceDurationsForUndo.delete(sourceDurationsForUndo.keys().next().value);
      }
    }
  },
  sourceDuration(c){
    if(!c)return 0;
    const observed=sourceDurations.get(c);
    const valid=observed?.identity===sourceIdentity(c)&&observed.epoch===sourceDurationEpoch;
    if(observed&&!valid){
      sourceDurations.delete(c);
      if(c.id&&sourceDurationsForUndo.get(c.id)===observed) sourceDurationsForUndo.delete(c.id);
    }
    return Math.max(0,Number(c.dur)||0,valid?observed.duration:0);
  },
  captureSourceOwnership(c){
    const identity=sourceIdentity(c), epoch=sourceDurationEpoch;
    return ()=>!!c&&State.clips.includes(c)&&sourceDurationEpoch===epoch&&sourceIdentity(c)===identity;
  },
  inheritSourceDuration(source,target){
    const current=sourceDurations.get(source);
    if(!current||current.epoch!==sourceDurationEpoch||current.identity!==sourceIdentity(source)||!sourceLocator(source)||sourceLocator(source)!==sourceLocator(target)) return;
    this.observeSourceDuration(target,current.duration);
  },
  commitSourceExtent(c){
    if(c&&Number(c.out)>Number(c.dur)) c.dur=this.sourceDuration(c);
  },
  /* 來源實際長度更新（mpv/元素回報比 probe 準時）：未修剪過的 out 跟著延伸 */
  updateSourceDur(c, dur){
    dur = Number(dur);
    if(!Number.isFinite(dur) || dur <= 0 || Math.abs(dur - c.dur) < 0.01) return;
    const untrimmed = Math.abs(c.out - c.dur) < 0.01;
    // Metadata can arrive after another clip was placed directly to the right.
    // Keep the measured source length, but never extend this clip across its
    // same-track neighbor. Other tracks are intentionally independent.
    const maxOut = c.in + this.maxLengthOnTrack(c) * (Number(c.speed)>0?Number(c.speed):1);
    c.dur = dur;
    if(untrimmed) c.out = Math.min(dur, maxOut);
    else if(c.out > dur) c.out = dur;   // 修剪點超出新長度：夾回
    if(c.in >= c.out) c.in = Math.max(0, c.out - 0.2);
    this.recomputeDuration();
  },
  /* 【同軌鄰居的位置】——這是唯一的鄰居事實，其他上限一律由它導出。
     只看同軌是刻意的：同一視訊軌不可重疊，不同軌重疊＝疊層，是正常用法。

     回傳鄰居本身的座標（prevEnd＝左鄰右緣、nextStart＝右鄰左緣），
     **不預先扣掉自身長度**——扣掉之後就只回答得了「可以移到哪」，
     回答不了「可以多長」。v5.8.0 的「修改持續時間」就是因為前一版的介面
     把移動語義烤進回傳值，只好在 timeline-renderer 裡再手寫第三份同軌掃描。 */
  neighborsOnTrack(c, v){
    v = (v === undefined) ? vt(c) : v;
    let prevEnd = 0, nextStart = Infinity;
    for(const o of State.clips){
      if(o === c || vt(o) !== v) continue;
      const oEnd = this.clipEnd(o);
      if(oEnd <= c.offset + EPS) prevEnd = Math.max(prevEnd, oEnd);          // 左鄰的右緣
      if(o.offset >= this.clipEnd(c) - EPS) nextStart = Math.min(nextStart, o.offset);
    }
    return { prevEnd, nextStart };
  },
  /* 拖曳邊界：clip 於「時間軸」上可移動的 offset 範圍。由鄰居事實導出（右鄰左緣 − 自身長度）。 */
  neighborBounds(c, v){
    const { prevEnd, nextStart } = this.neighborsOnTrack(c, v);
    const hi = (nextStart === Infinity) ? Infinity : nextStart - this.len(c);
    return { lo: prevEnd, hi: Math.max(prevEnd, hi) };
  },
  /* 改長度的上限：同時受【來源長度】與【同軌下一段的起點】限制。
     來源長度對圖片不適用（圖片可自由延長），由呼叫端決定要不要納入。 */
  maxLengthOnTrack(c, v){
    const { nextStart } = this.neighborsOnTrack(c, v);
    if(nextStart === Infinity) return Infinity;
    return Math.max(0.001, nextStart - c.offset);
  },
  /* 自由拖放後的重疊解算（插入語義）：只在【被拖 clip 所在軌】內處理。
     同軌依 offset 排序（同位時被拖段優先），由左至右掃描——真的重疊才把後面段推到前段結尾。
     不同軌可自由重疊（＝疊層），不受影響。 */
  planCloseGapLeft(selected, opts){ return closeGapLeftPlan(selected, opts); },
  closeGapLeft(selected, opts){
    const changes = closeGapLeftPlan(selected, opts);
    if (!changes || !changes.length) return false;
    for (const { clip, offset } of changes) clip.offset = offset;
    this.sort(); this.recomputeDuration();
    return true;
  },
  canResolveOverlaps(moved){ return overlapPlan(moved)!==null; },
  resolveOverlaps(moved){
    const changes=overlapPlan(moved);
    if(!changes) return false;
    for(const {clip,offset} of changes) clip.offset=offset;
    this.sort(); this.recomputeDuration();
    return true;
  },
  /* 把 clip 移到指定 vtrack（並在新軌解算重疊）；不足則補足視訊軌（只增不減） */
  moveToTrack(c, v){
    if(!Number.isFinite(v)) return false;
    v = Math.max(0, Math.round(v));
    const changes=overlapPlan(c,v);
    if(!changes) return false;
    c.vtrack = v;
    for(const {clip,offset} of changes) clip.offset=offset;
    ensureVideoTrackCount(v + 1);
    this.sort(); this.recomputeDuration();
    return true;
  },
  /* 補足視訊軌數以涵蓋現有 clip 的最高軌（只增不減；空軌由使用者手動刪除，比照字幕軌） */
  compact(){ let m = 0; for(const c of State.clips) m = Math.max(m, vt(c) + 1); ensureVideoTrackCount(m); },
  /* 磁吸目標：所有軌 clip 的邊緣（跨軌對齊很實用） */
  snapEdges(excludeIds){
    const arr = [];
    const excluded = excludeIds instanceof Set
      ? excludeIds
      : (Array.isArray(excludeIds) ? new Set(excludeIds) : (excludeIds != null ? new Set([excludeIds]) : null));
    for(const c of State.clips){ if(excluded && excluded.has(c.id)) continue; arr.push(c.offset, this.clipEnd(c)); }
    return arr;
  },
  /* 序列長度改變時同步 State.duration。
     影片與外部音訊都是時間軸素材，任何一方較長都不能被另一方的編輯截短。
     externalAudioEnd 由 Media 維護為純數值摘要，避免 sequence ↔ media 的循環 import。 */
  recomputeDuration(){
    const videoEnd=this.end();
    const audioEnd=Math.max(0,Number(State.externalAudioEnd)||0);
    // 字幕可先於媒體排版；保留既有「字幕最右端可延伸時間軸」的行為。
    const cueEnd=(State.cues||[]).reduce((end,cue)=>{
      return cue&&cue.timed!==false ? Math.max(end,Math.max(0,Number(cue.end)||0)) : end;
    },0);
    const e=Math.max(videoEnd,audioEnd,cueEnd);
    if(Math.abs((State.duration || 0) - e) > 1e-9){ State.duration = e; emit('duration:known'); }
  },
  /* 歷史快照：幾何 + 成員（切割/移除/加入才能正確 undo）。
     peaks（Float32Array）不入快照（大且可再共享）；還原時依來源（path/url）從現存 clip 重新連結。 */
  snapshot(){
    for(const c of State.clips) cacheClipRuntime(c);
    return State.clips.map(c=>this.persistentMetadata(c));
  },
  restore(list){
    if(!Array.isArray(list)) return;
    const old = new Map(State.clips.map(c => [c.id, c]));
    const peaksBySrc = new Map();
    const proxyBySrc = new Map(), webBySrc = new Map();
    for(const c of State.clips){ cacheClipRuntime(c); const k = c.path || (c.web && c.web.url); if(!k) continue; if(c.peaks && !peaksBySrc.has(k)) peaksBySrc.set(k, c.peaks); if(c.proxyUrl && !proxyBySrc.has(k)) proxyBySrc.set(k, c.proxyUrl); if(c.web && !webBySrc.has(k)) webBySrc.set(k, { ...c.web }); }
    State.clips.length = 0;
    for(const s of list){
      const ex = old.get(s.id);
      if(ex){
        this.restoreMetadata(ex,s,{restoreDuration:true});
        State.clips.push(ex);
      }
      else{
        const k = s.path || (s.web && s.web.url);
        const savedWeb = (k && webBySrc.get(k)) || (k && runtimeClipAssets.get(k)?.web) || null;
        const web = s.web ? { ...(savedWeb || {}), url: s.web.url } : (savedWeb ? { ...savedWeb } : null);
        const proxyUrl = s.proxyUrl || (k && proxyBySrc.get(k)) || (k && runtimeClipAssets.get(k)?.proxyUrl) || null;
        const restored={ ...s, vtrack: s.vtrack || 0, web, ...(proxyUrl ? { proxyUrl } : {}), peaks: (k && peaksBySrc.get(k)) || (k && runtimeClipAssets.get(k)?.peaks) || null };
        const evidence=sourceDurationsForUndo.get(s.id);
        if(evidence?.identity===sourceIdentity(restored)) sourceDurations.set(restored,evidence);
        State.clips.push(restored);
      }
    }
    this.sort(); this.compact(); this.recomputeDuration();
  },
};

export { Seq };

