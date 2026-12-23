/* ==============================================================================
   SUB Tool — 時間軸渲染與互動模組 (Timeline Engine)
   ==============================================================================
   
   【架構與職責總覽】
   本檔案是唯一的時間軸引擎：將「時間」視覺化，並處理所有時間軸 DOM/Canvas 互動與操作。
   包含尺規 (Ruler)、音訊波形 (Waveform)、軌道容器 (Tracks)、與片段區塊 (Cues)。
   
   1. 高 DPI Canvas 渲染
      波形與尺規是透過 HTML5 Canvas 繪製。為了在不同螢幕縮放 (devicePixelRatio)
      下保持清晰度，本模組實作了物理像素與邏輯 CSS 像素的解耦，所有的 Canvas
      繪製在 `drawRuler` 與 `drawWave` 中都已包含 Scale 縮放修正。
      
   2. 座標系統轉換
      時間與像素的互轉是本模組核心 (`timeToX`, `xToTime`)。
      牽扯到 Zoom Level 的變化時，為了維持播放頭 (Playhead) 的視覺穩定，
      `layoutTimeline` 與 `setZoom` 內部處理了複雜的 Scroll Left 數學補償。
      
   3. 高效能局部重繪 (DOM 虛擬化概念)
      因為軌道上可能有數千個字幕片段，如果每次 `requestAnimationFrame` 都重繪整個 DOM
      將會嚴重卡頓。本模組實作了選擇性的狀態更新，例如透過 `updatePlayhead` 只平移
      指標，而不會觸發重新排版。

   【維護鐵律】
   - 繪製函式中 (特別是 requestAnimationFrame 的迴圈)，【絕對禁止】頻繁呼叫
     引起 Reflow 的屬性 (如 offsetWidth, clientHeight)。請改讀取緩存的 `viewportW` 變數。
============================================================================== */
import { $, video, tlScroll, tlLayer, tlTracks, rulerCv } from './dom.js';
import { fitScale } from './image-compositor-engine.js'; // 「符合視窗」與匯出共用同一條 contain 公式
import { State, trackVisible, newTrack, syncTrackCount, isSel, isClipSel, cueSuffix, newVideoTrack, ensureVideoTrackCount, videoTrackVisible, resetVideoTracks, newId,
  setSelection, deselect, pruneSelection, focusTrackKind, clearSelection,
  WAVE_GAIN_PRESETS, normalizeWaveGain, saveConfig } from './state.js';
import { clamp, pad, escapeHTML, escapeHTMLWithSpaces } from './util.js';
import { Media, Wave } from './media.js';
import { selectCue, refreshSelectionUI, renderSubRow } from './subtitles.js';
import { sortCues, sweepContainedCues, planContainedCueRemovals, trackLocked, cueTrackLocked, cuesTrackLocked, moveCuesToTrack } from './subtitle-model.js';
import { encoreParts, snapTimeToFrame, fmtClock, secToSRT, secToASS, secToEncore, getExactFps } from './time.js';
import { emit } from './events.js';
import { isProjectGuardDone, ensureProjectSaved, Project } from './project.js';
import { showToast, openModal, closeModal } from './ui.js';
import { jklReset, nudge } from './keyboard.js';
import { History, recordHistory } from './history.js';
import { requestSubtitleRemoval } from './subtitle-removal-guard.js';
import { refreshMpvSubs } from './video-renderer.js';
import { subtitlePreviewIndex } from './subtitle-preview-index.js';
import { subtitleOverlapRanges } from './subtitle-audit.js';
import { getNoteCategoryMeta } from './note-categories.js';
import { beginTimelineTrackEdit, updateTimelineTrack, ABSENT } from './timeline-edit-transaction.js';
import {
  beginTimelineGestureLifecycle,
  planCueGesturePreview,
  planClipGesturePreview,
  planClipGroupGesturePreview,
  planAudioGesturePreview,
} from './timeline-gesture-transaction.js';
import { hideCtx, showCueMenu, refreshOpenWaveMenu } from './menus.js';
import { waveOptionLabel } from './timeline-context-menu-model.js';
import { Seq } from './sequence.js';
import { timeToX, xToTime, snapTargets, snapVal, cueNeighborBounds, groupCueNeighborBounds, requestPointerSeek } from './timeline-interaction-engine.js';
import { parseTimecodeInput, setupTimecodeInput } from './tcparse.js';
import { planCueStyleAssignment } from './subtitle-style-engine.js';
import { effStyle } from './substyle.js';
import { assetRange, externalSourceTime } from './external-audio.js';
import { getProvisionalSourceWaveform } from './provisional-source-waveform.js';
import { getActiveTimelineSceneCutTimes, clipTimelineSceneCuts } from './scene-cuts.js';
import {
  findHoveredTimelineSceneCut,
  updateSceneCutHoverPreview,
  hideSceneCutHoverPreview,
} from './scene-cut-preview.js';

import { on as _onEvent } from './events.js';
import { selectClip, selectClips, clearClipSelection } from './clip-model.js';
function syncAudioClipSelectionClasses(){
  if(!tlAtracks) return;
  for(const el of tlAtracks.querySelectorAll('.audio-clip-block:not(.external-audio-block)')){
    el.classList.toggle('selected', isClipSel(el.dataset.clipId));
  }
}
_onEvent('clip:blocksChanged', ()=>{ renderClipBlocks(); syncAudioClipSelectionClasses(); });
_onEvent('timeline:waveGain', value => setWaveGain(value));

/* ===== 5. 時間軸 ====================================================== */
import * as L from './timeline-interaction-engine.js';
const { RULER_H, ROW_H } = L;
const PROVISIONAL_WAVE_HEIGHT=48;

/* 影片序列：獨立視訊軌列容器（在專案音訊軌上方），與字幕軌列同一套「列＋列頭」機制。
   容器 pointer-events:none、片段本身 auto——空白處仍可拖曳捲動/框選。 */
const tlVtracks = typeof document !== 'undefined' ? document.getElementById('tlVtracks') : null;
const tlAtracks = typeof document !== 'undefined' ? document.getElementById('tlAtracks') : null;
function trackH(tk){ return L.trackH(State.tracks, tk); }
function _tracksHeight(){ return L.tracksHeight(State.tracks, State.trackCount); }
function yToTrack(y){ return L.yToTrack(State.tracks, State.trackCount, y); }
/* 視訊軌：數量、每軌高度、總高（無影片序列時為 0＝不佔空間，維持純字幕版面）。
   顯示由上而下：disp0＝最高軌（vtrack 最大）；vtrackTop 回傳某軌在容器內的 y。 */
function vtrackCount(){ return L.vtrackCount(State.videoTracks); }
function vtrackH(v){ return L.vtrackH(State.videoTracks, v); }
function vtracksHeight(){ return L.vtracksHeight(State.videoTracks, Seq.active(), State.vtracksCollapsed); }
function vtrackTop(v){ return L.vtrackTop(State.videoTracks, v); }
/* 補足 videoTracks 以涵蓋現有片段的最高軌（只增不減；每次全繪前呼叫，確保軌列與片段一致） */
function syncVideoTracks(){ let m=0; for(const c of State.clips) m=Math.max(m,(c.vtrack||0)+1); ensureVideoTrackCount(m); }
/* 音訊時間軸：一個匯入素材＝一條可視音訊軌；專案 A bus 只留在 mixer／配線資料。
   這樣 8 聲道素材不會在 A1～A8 複製出八張一樣的波形。右鍵可決定這條素材
   顯示 MIX 或任一來源聲道；大量素材仍以獨立捲動區避免擠掉字幕。 */
function audioRowsHeight(){ return L.audioRowsHeight(audioRowLayout()); }
/* 每列為一個實際匯入的影音／音檔 source；同一檔切成多段仍共用同一列。 */
function audioRowLayout(){
  let y0=0;
  const rows=audioSourceLanes().map((lane,index)=>{
    const h=L.sourceAudioRowH(lane.source);
    const row={...lane,kind:'source',index,y0,h}; y0+=h; return row;
  });
  const preview=getProvisionalSourceWaveform();
  if(preview) rows.push({provisional:true,preview,y0,h:PROVISIONAL_WAVE_HEIGHT,index:rows.length});
  return rows;
}
function atracksHeight(){ return L.atracksHeight(audioRowLayout(), tlLayer?.clientHeight||tlScroll?.clientHeight||0, vtracksHeight()); }
function tracksTop(){return L.tracksTop(vtracksHeight(), atracksHeight());}
function tracksScrollTop(){ return tlTracks?tlTracks.scrollTop:0; }

function viewportW(){return tlScroll.clientWidth;}
function snapFrame(t){
  return snapTimeToFrame(t, State.fps, State.dropFrame);
}


function tlTotal(){
  const maxCueEnd=State.cues.reduce((m,c)=>c.end>m?c.end:m, 0);
  const base=Math.max(State.duration, maxCueEnd);
  const extra=Math.max(30, base*0.15);
  // 無影片且無字幕時給 10 分鐘預設空間，讓使用者可先移動播放點、新增空白字幕
  return (base > 0 ? base : 600) + extra;
}
function layoutTimeline(){
  const total=tlTotal();
  $('tlSpacer').style.width=(total*State.pxPerSec)+'px';
  const vw=viewportW();
  tlLayer.style.width=vw+'px';
  $('timelinePanel')?.style.setProperty('--timeline-ruler-height',RULER_H+'px');
  rulerCv.width=vw*devicePixelRatio; rulerCv.height=RULER_H*devicePixelRatio;
  rulerCv.style.width=vw+'px'; rulerCv.style.height=RULER_H+'px';
  const vh=vtracksHeight();
  if(tlVtracks){ tlVtracks.style.top=RULER_H+'px'; tlVtracks.style.height=vh+'px'; tlVtracks.style.display=vh>0?'block':'none'; }
  layoutAudioLanes(vh);
}
function layoutAudioLanes(vh){
  const ah=atracksHeight();
  if(tlAtracks){
    tlAtracks.style.top=(RULER_H+vh)+'px';
    tlAtracks.style.height=ah+'px';
    tlAtracks.style.display=ah>0?'block':'none';
  }
  tlTracks.style.top=L.tracksTop(vh,ah)+'px';
  const gutWave=document.querySelector('.tl-gutter-wave'); if(gutWave) gutWave.style.display='none';
  const gutA=$('tlGutterAtracks'); if(gutA){ gutA.style.height=ah+'px'; gutA.style.display=ah>0?'block':'none'; }
}
// 次刻度等分數：依 step 與 fps 動態計算，確保每個次刻度落在格邊界
function minorDiv(step){
  const fps=State.fps||25; 
  let exactFps = getExactFps(fps);
  const nf=Math.round(step*exactFps);
  if(step<1&&Math.abs(nf-step*exactFps)<0.01){
    if(nf<=1)return 1; // 1格步距：不畫次刻度
    for(const d of[5,4,3,2,1])if(nf%d===0)return d; // 最大整除數 ≤5
    return 1;
  }
  const t={1:4,2:4,5:5,10:5,15:3,30:6,60:4,120:4,300:5,600:5,1800:6,3600:6};
  return t[step]||5;
}

function findRulerNoteHit(x){
  if(!State.notes.length)return null;
  const groups=new Map();
  const eps=0.5/(State.fps||24);
  for(const n of State.notes){
    let bucket=null;
    for(const [bt,arr] of groups){ if(Math.abs(bt-n.time)<=eps){ bucket=arr; break; } }
    if(bucket) bucket.push(n);
    else groups.set(n.time,[n]);
  }
  let best=null,bestDist=Infinity;
  for(const arr of groups.values()){
    const count=arr.length;
    for(let i=0;i<count;i++){
      const n=arr[i];
      const offset=count===1?0:(i-(count-1)/2)*6;
      const d=Math.abs(timeToX(n.time)+offset-x);
      if(d<=9&&d<bestDist){ bestDist=d; best=n; }
    }
  }
  return best;
}

function drawRuler(){
  const ctx=rulerCv.getContext('2d'); const dpr=devicePixelRatio;
  ctx.save();ctx.scale(dpr,dpr);
  const vw=viewportW();
  ctx.clearRect(0,0,vw,RULER_H);
  // 中性深灰保留明確的「可點擊跳轉帶」，近白文字與兩級刻度兼顧辨識與長時間舒適度。
  ctx.fillStyle='rgb(65,65,65)';ctx.fillRect(0,0,vw,RULER_H);
  const targetPx=80;
  const step=niceStep(targetPx/State.pxPerSec);
  const t0=State.viewStart, t1=State.viewStart+vw/State.pxPerSec;
  ctx.lineWidth=1;

  // 次刻度（用整數索引避免浮點累積誤差）
  const div=minorDiv(step);
  if(div>1){
    ctx.beginPath();ctx.strokeStyle='#9299a3';
    const firstMinorIdx=Math.ceil(t0*div/step);
    for(let mi=firstMinorIdx;;mi++){
      let t=(mi*step)/div;
      t = snapFrame(t);
      if(t>t1+step/(div*2))break;
      if(mi%div===0)continue; // 主刻度位置跳過，下方另行繪製
      const x=timeToX(t); if(x<0||x>vw)continue;
      ctx.moveTo(x,RULER_H-4);ctx.lineTo(x,RULER_H);
    }
    ctx.stroke();
  }

  // 主刻度 + 時間標籤（同樣用整數索引）
  ctx.beginPath();ctx.strokeStyle='#d8dde5';
  ctx.fillStyle='#f2f4f7';ctx.font='600 11px Consolas,"Courier New",monospace';ctx.textBaseline='middle';
  const firstMajorIdx=Math.ceil(t0/step);
  for(let mi=firstMajorIdx;;mi++){
    let t=mi*step;
    t = snapFrame(t);
    if(t>t1+step*0.01)break;
    const x=timeToX(t);
    ctx.moveTo(x,RULER_H-9);ctx.lineTo(x,RULER_H);
    ctx.fillText(fmtTick(t,step),x+3,RULER_H/2);
  }
  ctx.stroke();

  // 鏡頭切換標記（青色切鏡刻度針，與橘色備註三角、藍色輸出範圍區隔）
  if(State.sceneCutGuides){
    const cutTimes=getActiveTimelineSceneCutTimes();
    if(cutTimes.length){
      ctx.strokeStyle='rgba(34, 211, 238, 0.88)';
      ctx.fillStyle='#22d3ee';
      ctx.lineWidth=1.25;
      for(let i=0;i<cutTimes.length;i++){
        const ct=cutTimes[i];
        if(ct<t0)continue;
        if(ct>t1)break;
        const cx=timeToX(ct);
        if(cx<-6||cx>vw+6)continue;
        ctx.beginPath();
        ctx.moveTo(cx,RULER_H);
        ctx.lineTo(cx,RULER_H-11);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(cx,RULER_H-14);
        ctx.lineTo(cx+3.5,RULER_H-10.5);
        ctx.lineTo(cx,RULER_H-7);
        ctx.lineTo(cx-3.5,RULER_H-10.5);
        ctx.closePath();
        ctx.fill();
      }
    }
  }
  // 備忘標記（依類別分色三角：備註用橘／字卡用藍／翻譯用綠；同時間點多類別微錯開以便辨識）
  if(State.notes.length){
    const groups=new Map();
    const eps=0.5/(State.fps||24);
    for(const n of State.notes){
      let bucket=null;
      for(const [bt,arr] of groups){ if(Math.abs(bt-n.time)<=eps){ bucket=arr; break; } }
      if(bucket) bucket.push(n);
      else groups.set(n.time,[n]);
    }
    for(const arr of groups.values()){
      const count=arr.length;
      for(let i=0;i<count;i++){
        const n=arr[i];
        const offset=count===1?0:(i-(count-1)/2)*6;
        const nx=timeToX(n.time)+offset; if(nx<-10||nx>vw+10)continue;
        const meta=getNoteCategoryMeta(n.category);
        ctx.fillStyle=meta.rulerFill;
        ctx.beginPath();ctx.moveTo(nx,RULER_H);ctx.lineTo(nx-8,RULER_H-14);ctx.lineTo(nx+8,RULER_H-14);ctx.closePath();ctx.fill();
        ctx.strokeStyle=meta.rulerStroke;ctx.lineWidth=1;ctx.stroke();
      }
    }
  }
  // 輸出範圍標記
  if(State.exportIn != null || State.exportOut != null){
    const inX = State.exportIn != null ? timeToX(State.exportIn) : 0;
    const outX = State.exportOut != null ? timeToX(State.exportOut) : vw;
    ctx.fillStyle = 'rgba(60, 140, 255, 0.2)';
    if (outX > inX) {
      const sx = Math.max(0, inX), ex = Math.min(vw, outX);
      if (ex > sx) ctx.fillRect(sx, 0, ex - sx, RULER_H);
    }
    ctx.strokeStyle = '#3c8cff'; ctx.lineWidth = 2;
    if(State.exportIn != null && inX >= -10 && inX <= vw + 10){
      ctx.beginPath(); ctx.moveTo(inX, 0); ctx.lineTo(inX, RULER_H); ctx.stroke();
      ctx.fillStyle = '#3c8cff';
      ctx.beginPath(); ctx.moveTo(inX, RULER_H); ctx.lineTo(inX+6, RULER_H-6); ctx.lineTo(inX, RULER_H-12); ctx.fill();
    }
    if(State.exportOut != null && outX >= -10 && outX <= vw + 10){
      ctx.beginPath(); ctx.moveTo(outX, 0); ctx.lineTo(outX, RULER_H); ctx.stroke();
      ctx.fillStyle = '#3c8cff';
      ctx.beginPath(); ctx.moveTo(outX, RULER_H); ctx.lineTo(outX-6, RULER_H-6); ctx.lineTo(outX, RULER_H-12); ctx.fill();
    }
  }
  ctx.restore();
}
function niceStep(s){ // 給定目標秒數，回傳漂亮刻度間隔（次秒用格對齊步距）
  const fps=State.fps||25;
  let exactFps = getExactFps(fps);
  const f=1/exactFps;
  // 次秒範圍：用格倍數確保刻度落在格邊界
  if(s<0.95){
    for(const n of[1,2,3,5,6,10,12,15,20,24,25,30]){
      const step=n*f; if(step>0.95)break; if(step>=s)return step;
    }
  }
  for(const v of[1,2,5,10,15,30,60,120,300,600,1800,3600])if(v>=s)return v;
  return 3600;
}
// FPS-SYNC（詳見 FPS_時碼一致性.md）：時間軸刻度標籤，依縮放層級自動選擇精度。
// 時:分:秒:格 一律走 encoreParts（與播放器同一套數影格換算），
// 確保刻度標籤與播放器時碼完全一致 —— 29.97 非DF 等漂移情況也對得上。
// 格對齊步距（step*fps≈整數 且 step<1）→ SS:FF；step>=1 → SS s / M:SS / H:MM:SS
function fmtTick(s, step){
  const fps=State.fps||25;
  const p=encoreParts(s, fps, State.dropFrame);
  // 格精度：step<1 且為格倍數（允許浮點誤差 1%）
  if(step!=null&&step<1&&Math.abs(step*fps-Math.round(step*fps))<0.01){
    const fr=pad(p.ff);
    if(p.hh>0)return`${p.hh}:${pad(p.mm)}:${pad(p.ss)}:${fr}`;
    if(p.mm>0)return`${p.mm}:${pad(p.ss)}:${fr}`;
    return`${p.ss}:${fr}`;
  }
  if(p.hh>0)return`${p.hh}:${pad(p.mm)}:${pad(p.ss)}`;
  if(p.mm>0)return`${p.mm}:${pad(p.ss)}`;
  return`${p.ss}s`;
}
/* 專案 bus 的波形是 DOM 區塊內的小 canvas；保留此入口，讓既有的縮放、捲動與媒體載入重繪路徑繼續有效。 */
function drawWave(){
  renderAudioTrackRows();
}
// Progress can arrive several times per frame. Read the current wave at paint
// time so a reset, split or replacement cannot paint the previous workspace.
let waveFramePending=false, waveControlsDirty=false, ownsWaveRows=null;
const clipWavePainters=[], waveGutterPainters=[];
const clipEffectPainters=[];
export function refreshClipEffectBadges(){
  if(ownsWaveRows?.())for(const paint of clipEffectPainters)paint();
}
_onEvent('media:waveform',({controls=false}={})=>{
  if(!tlAtracks)return;
  waveControlsDirty||=controls;
  if(waveFramePending)return;
  waveFramePending=true;
  requestAnimationFrame(()=>{
    waveFramePending=false;
    const refreshControls=waveControlsDirty;waveControlsDirty=false;
    if(ownsWaveRows?.()){
      for(const paint of clipWavePainters)paint();
      if(refreshControls)for(const paint of waveGutterPainters)paint();
    }
    if(refreshControls) refreshOpenWaveMenu();
    syncProvisionalWave();
  });
});
function activateTrackNameEdit(nm, e){
  if(e){ e.preventDefault(); e.stopPropagation(); }
  if(nm.contentEditable==='true') return;
  nm.contentEditable='true';
  nm.focus();
  try{const r=document.createRange(),s=window.getSelection();r.selectNodeContents(nm);s.removeAllRanges();s.addRange(r);}catch(_){}
}
function renderTrackRows(){
  tlTracks.innerHTML='';
  const gut=$('tlGutterTracks');
  let activeEditRow=null, keptActiveEdit=false;
  if(gut){
    activeEditRow=[...gut.children].find(el=>el._trackMeta && el.querySelector('.gname')?.contentEditable==='true')||null;
    for(const ch of [...gut.children]){ if(ch!==activeEditRow) ch.remove(); }
  }
  for(let tk=0;tk<State.trackCount;tk++){
    const meta=State.tracks[tk];
    const update=(field,value)=>updateTimelineTrack({kind:'subtitle',index:State.tracks.indexOf(meta),expectedTarget:meta,field,value});
    const vis=trackVisible(tk);
    const row=document.createElement('div');
    row.className='tl-track'+(vis?'':' hidden-tk')+(tk===State.listTrack?' tl-active':''); row.style.height=trackH(tk)+'px'; row.dataset.track=tk;
    tlTracks.appendChild(row);
    if(gut){
      if(activeEditRow && activeEditRow._trackMeta===meta){
        keptActiveEdit=true;
        activeEditRow.className='tl-gtrack'+(vis?'':' hidden-tk')+(tk===State.listTrack?' tl-active':'');
        activeEditRow.style.height=trackH(tk)+'px';
        activeEditRow.dataset.track=tk;
        continue;
      }
      const g=document.createElement('div');
      g._trackMeta=meta;
      g.className='tl-gtrack'+(vis?'':' hidden-tk')+(tk===State.listTrack?' tl-active':''); g.style.height=trackH(tk)+'px'; g.dataset.track=tk;
      const isLocked=!!State.tracks[tk].locked;
      g.innerHTML=`<span class="drag-handle" title="拖曳重排">⠿</span>`+
        `<button class="eye" title="顯示/隱藏此軌">${vis?'👁':'<svg viewBox="0 0 640 512" width="13" height="13" fill="currentColor" style="vertical-align:-2px"><path d="M38.8 5.1C28.4-3.1 13.3-1.2 5.1 9.2S-1.2 34.7 9.2 42.9l592 464c10.4 8.2 25.5 6.3 33.7-4.1s6.3-25.5-4.1-33.7L525.6 386.7c39.6-40.6 66.4-86.1 79.9-118.4c3.3-7.9 3.3-16.7 0-24.6c-14.9-35.7-46.2-87.7-93-131.1C465.5 68.8 400.8 32 320 32c-68.2 0-125 26.3-169.3 60.8L38.8 5.1zM223.1 149.5C248.6 126.2 282.7 112 320 112c79.5 0 144 64.5 144 144c0 24.9-6.3 48.3-17.4 68.7L408 294.5c8.4-19.3 10.6-41.4 4.8-63.3c-11.1-41.5-47.8-69.4-88.6-71.1c-5.8-.2-9.2 6.1-7.4 11.7c2.1 6.4 3.3 13.2 3.3 20.3c0 10.2-2.4 19.8-6.6 28.3l-90.3-70.8zM373 389.9c-16.4 6.5-34.3 10.1-53 10.1c-79.5 0-144-64.5-144-144c0-6.9 .5-13.6 1.4-20.2L83.1 161.5C60.3 191.2 44 220.8 34.5 243.7c-3.3 7.9-3.3 16.7 0 24.6c14.9 35.7 46.2 87.7 93 131.1C174.5 443.2 239.2 480 320 480c47.8 0 89.9-12.9 126.2-32.5L373 389.9z"/></svg>'}</button>`+
        `<span class="gname" contenteditable="false" spellcheck="false" title="${escapeHTML(meta.name)}">${escapeHTML(meta.name)}</span>`+
        `<button class="gdel" title="刪除此軌">✕</button>`+
        `<button class="glock${isLocked?' locked':''}" title="${isLocked?'解鎖':'鎖定'}此軌">${isLocked?'🔒':'🔓'}</button>`;
      g.querySelector('.eye').onclick=(e)=>{
        e.stopPropagation();
        update('visible',meta.visible===false);
      };
      const nm = g.querySelector('.gname');
      g.addEventListener('click', e => {
        if (e.target.closest('.eye,.glock,.gdel,.drag-handle') || nm.contentEditable === 'true') return;
        e.stopPropagation();
        const curTk = State.tracks.indexOf(meta);
        if (curTk < 0) return;
        const alreadyActiveEmpty = State.activeTrackKind === 'sub' && State.listTrack === curTk
          && !State.selectedIds.length && !State.selectedClipId && !State.selectedAudioClipId;
        setSelection({ kind: 'sub', ids: [] });   // 切到字幕軌並清空三種選取（互斥由 setSelection 保證）
        focusTrackKind('sub', curTk);             // 焦點類別＋哪一軌一次寫入（同一條不變量）
        const sel = $('listTrackSel'); if (sel) sel.value = String(curTk);
        refreshTrackGutterActive();
        if (!alreadyActiveEmpty) {
          refreshSelectionUI();
          renderClipBlocks();
          emit('render:trackStyle');
          emit('render:all');
        }
        const stSel = $('stSel'); if (stSel) stSel.textContent = '已切換至字幕軌：' + (State.tracks[curTk]?.name || ('軌道 ' + (curTk + 1)));
      });
      nm.addEventListener('mousedown',e=>{
        if(e.button===0 && e.detail>=2) activateTrackNameEdit(nm,e);
      });
      nm.addEventListener('dblclick',e=>activateTrackNameEdit(nm,e));
      nm.onkeydown=(e)=>{ e.stopPropagation(); if(e.isComposing||e.keyCode===229)return; if(e.key==='Enter'){e.preventDefault();nm.blur();} else if(e.key==='Escape'){e.preventDefault();nm.innerText=meta.name;nm.blur();} };
      nm.onblur=()=>{
        nm.contentEditable='false';
        update('name',nm.innerText);
      };
      g.querySelector('.glock').onclick=(e)=>{
        e.stopPropagation();
        update('locked',!meta.locked);
      };
      g.querySelector('.gdel').onclick=(e)=>{e.stopPropagation();removeTrack(State.tracks.indexOf(meta),meta);};
      // 高度縮放把手
      const resH=document.createElement('div');
      resH.className='tl-resize-handle';
      resH.addEventListener('mousedown',e=>{
        if(e.button!==0)return;
        e.preventDefault();e.stopPropagation();
        const curTk=State.tracks.indexOf(meta);
        if(curTk<0)return;
        const now=performance.now();
        if(_lastHandleClick.tk===curTk && now-_lastHandleClick.t<400){
          _lastHandleClick={tk:-1,t:0};
          update('height',undefined);
          return;
        }
        _lastHandleClick={tk:curTk,t:now};
        _rowResize={type:'track',tk:curTk,startY:e.clientY,startH:trackH(curTk),
          edit:beginTimelineTrackEdit({kind:'subtitle',index:curTk,expectedTarget:meta,field:'height',beginPreview:targets=>History.beginPreview(targets,()=>true,cancelRowResize)})};
        document.addEventListener('mousemove',_onRowResizeMove);
        document.addEventListener('mouseup',_onRowResizeUp,{once:true});
      });
      g.appendChild(resH);
      // 拖曳重排
      g.querySelector('.drag-handle').addEventListener('mousedown',e=>{
        if(e.button!==0)return;
        e.preventDefault(); e.stopPropagation();
        cancelTrackDrag();
        _trackDrag={track:meta,owns:Project.captureWorkspaceOwnership(),g,gut:gut};
        g.classList.add('tl-dragging');
        document.addEventListener('mousemove',_onTrackDragMove);
        document.addEventListener('mouseup',_onTrackDragUp,{once:true});
      });
      if(activeEditRow && !keptActiveEdit && activeEditRow.parentNode===gut) gut.insertBefore(g,activeEditRow);
      else gut.appendChild(g);
    }
  }
  if(activeEditRow && !keptActiveEdit) activeEditRow.remove();
  if(gut)gut.scrollTop=tlTracks.scrollTop;
  renderCueBlocks();
}
function refreshTrackGutterActive(){
  const gut=$('tlGutterTracks');
  if(gut) {
    gut.querySelectorAll('.tl-gtrack').forEach(g=>{
      g.classList.toggle('tl-active', State.activeTrackKind === 'sub' && +g.dataset.track===State.listTrack);
    });
  }
  
  const vgut=$('tlGutterVtracks');
  if(vgut) {
    vgut.querySelectorAll('.vgtrack').forEach(g=>{
      g.classList.toggle('tl-active', State.activeTrackKind === 'video' && +g.dataset.vtrack===State.activeVtrack);
    });
  }
  
  const agut=$('tlGutterAtracks');
  if(agut) {
    agut.querySelectorAll('.agtrack').forEach(g=>{
      g.classList.toggle('tl-active', State.activeTrackKind === 'audio' && g.dataset.audioSourceId===String(State.activeAudioTrackId));
    });
  }
  
  tlTracks.querySelectorAll('.tl-track').forEach(r=>{
    r.classList.toggle('tl-active', State.activeTrackKind === 'sub' && +r.dataset.track===State.listTrack);
  });
}

/* 軌道拖曳重排 */
let _trackDrag=null;
function cancelTrackDrag(){
  document.removeEventListener('mousemove',_onTrackDragMove);
  document.removeEventListener('mouseup',_onTrackDragUp);
  if(!_trackDrag)return;
  _trackDrag.g.classList.remove('tl-dragging');
  _trackDrag.gut.querySelectorAll('.tl-gtrack').forEach(g=>g.classList.remove('tl-drag-target'));
  _trackDrag=null;
}
if(typeof window!=='undefined'){
  window.addEventListener('blur',cancelTrackDrag);
  window.addEventListener('pointercancel',cancelTrackDrag,true);
}
function _onTrackDragMove(e){
  if(!_trackDrag)return;
  const gut=_trackDrag.gut;
  const gutRect=gut.getBoundingClientRect();
  const relY=e.clientY-gutRect.top+gut.scrollTop;
  let targetTk=clamp(yToTrack(relY),0,State.trackCount-1);
  const fromTk=State.tracks.indexOf(_trackDrag.track);
  gut.querySelectorAll('.tl-gtrack').forEach((g,i)=>{
      g.classList.toggle('tl-drag-target',i===targetTk&&i!==fromTk);
  });
  _trackDrag.toTrack=State.tracks[targetTk];
}
function _onTrackDragUp(){
  if(!_trackDrag)return;
  const {track,toTrack,owns}=_trackDrag;
  const fromTk=State.tracks.indexOf(track),toTk=State.tracks.indexOf(toTrack);
  cancelTrackDrag();
  if(owns() && fromTk>=0 && toTk>=0 && toTk!==fromTk){
    // 重排 tracks 陣列
    const [moved]=State.tracks.splice(fromTk,1);
    State.tracks.splice(toTk,0,moved);
    // 重新對應字幕的 track 索引
    for(const c of State.cues){
      const tk=c.track||0;
      if(fromTk<toTk){ if(tk===fromTk)c.track=toTk; else if(tk>fromTk&&tk<=toTk)c.track=tk-1; }
      else { if(tk===fromTk)c.track=toTk; else if(tk>=toTk&&tk<fromTk)c.track=tk+1; }
    }
    // listTrack 也用同一套規則重對應——否則列表會停在「舊索引位置」上、顯示成搬進來的另一條軌
    { const lt=State.listTrack;
      if(lt===fromTk) State.listTrack=toTk;
      else if(fromTk<toTk && lt>fromTk && lt<=toTk) State.listTrack=lt-1;
      else if(fromTk>toTk && lt>=toTk && lt<fromTk) State.listTrack=lt+1; }
    syncTrackCount(); recordHistory('軌道重排'); emit('render:all'); emit('render:listTrackSel'); drawTimeline();
  }
}

/* 軌道/波形高度拖曳縮放 */
let _rowResize=null;
let _lastHandleClick={tk:-1,t:0};
function _doResize(type,tk){
  // .cue-block uses top:4px;bottom:4px, .cue-overlap uses top:0;bottom:0 →
  // both auto-scale with row height via CSS — no renderCueBlocks() needed during drag.
  // Playhead is left-positioned, unaffected by height changes.
  if(type==='vtrack' || type==='atrack'){
    // 視訊與音訊軌高度改變會牽動整體佈局與波形繪製 → 直接整體重繪
    drawTimeline();
  }else{
    const h=trackH(tk);
    const rows=tlTracks.querySelectorAll('.tl-track'); if(rows[tk])rows[tk].style.height=h+'px';
    const gRows=$('tlGutterTracks')?.querySelectorAll('.tl-gtrack'); if(gRows&&gRows[tk])gRows[tk].style.height=h+'px';
  }
}
function _onRowResizeMove(e){
  if(!_rowResize)return;
  const {type,tk,startY,startH}=_rowResize;
  const dy=e.clientY-startY;
  if(type==='vtrack') _rowResize.edit?.preview(Math.max(24,startH+dy));
  else if(type==='atrack') _rowResize.edit?.preview(Math.max(32,startH+dy));
  else _rowResize.edit?.preview(Math.max(20,startH+dy));
  if(!_rowResize._raf){
    _rowResize._raf=requestAnimationFrame(()=>{ _rowResize&&(_rowResize._raf=null); _doResize(type,tk); });
  }
}
function _onRowResizeUp(){
  document.removeEventListener('mousemove',_onRowResizeMove);
  const resize=_rowResize;
  if(resize?._raf){ cancelAnimationFrame(resize._raf); resize._raf=null; }
  _rowResize=null;
  if(resize?.edit) resize.edit.commit();
  else drawTimeline();
}
function cancelRowResize(){
  const resize=_rowResize;
  if(!resize) return;
  document.removeEventListener('mousemove',_onRowResizeMove);
  document.removeEventListener('mouseup',_onRowResizeUp);
  if(resize._raf) cancelAnimationFrame(resize._raf);
  _rowResize=null;
  resize.edit?.cancel();
  drawTimeline();
}
if(typeof window!=='undefined') window.addEventListener('blur',cancelRowResize);
/* 影片序列：把各段畫進「對應視訊軌列」（各軌獨立成列，比照字幕軌）。
   先在 tlVtracks 內建立每軌的列 .vtrack-row（由上而下：最高軌在最上面），再把片段放入其列。
   片段位置＝offset、寬＝修剪後長度；拖曳移動、拖邊緣修剪、右鍵選單。 */
function renderClipBlocks(){
  if(!tlVtracks) return;
  if(!Seq.active()){
    paintClipBlocks(tlVtracks, { rows: [], clips: [] });
    return;
  }
  const N = vtrackCount();
  const displayList = { rows: [], clips: [] };
  
  for(let disp=0; disp<N; disp++){
    const v = N - 1 - disp;
    displayList.rows.push({
      vtrack: v,
      top: vtrackTop(v),
      height: vtrackH(v),
      visible: videoTrackVisible(v)
    });
  }

  const vw = viewportW();
  const t0 = State.viewStart;
  const t1 = State.viewStart + vw / State.pxPerSec;

  for(const c of State.clips){
    const s = c.offset, e = Seq.clipEnd(c);
    if(e < t0 || s > t1) continue;
    const v = c.vtrack || 0;
    
    displayList.clips.push({
      id: c.id,
      vtrack: v,
      active: c.id === Media.activeClipId,
      selected: isClipSel(c.id),
      locked: !!State.videoTracks[v]?.locked,
      x: timeToX(s),
      w: timeToX(e) - timeToX(s),
      trimmed: c.in > 0.01 || c.out < Seq.sourceDuration(c) - 0.01,
      hasFade: c.fadeIn > 0 || c.fadeOut > 0,
      isImg: c.type === 'image',
      frozen:Seq.isFrozen(c),
      speed: c.speed,
      reverse: !!c.reverse,
      hasAudioLimiter: Boolean(c.hasAudioLimiter),
      audioNormalizing: Boolean(c.audioNormalizing),
      name: c.name,
      escapedName: escapeHTML(c.name || ''),
      trackName: State.videoTracks[v]?.name || ('視訊軌 V' + (v+1)),
      timeRangeStr: secToEncore(s, State.fps, State.dropFrame) + ' → ' + secToEncore(e, State.fps, State.dropFrame),
      inStr: Number(c.in).toFixed(2),
      outStr: Number(c.out).toFixed(2),
      durStr: Seq.sourceDuration(c).toFixed(2),
      sceneCutOffsetsPx: State.sceneCutGuides
        ? clipTimelineSceneCuts(c)
            .filter(ct => ct >= Math.max(s, t0) - 0.01 && ct <= Math.min(e, t1) + 0.01)
            .map(ct => Math.round((timeToX(ct) - timeToX(s)) * 10) / 10)
        : [],
    });
  }
  paintClipBlocks(tlVtracks, displayList);
  emit('scenecuts:panelRefresh');
}
const waveformPeakMaxCache = new WeakMap();
function waveformPeakMax(pk, live = false){
  if(!pk?.length) return 0;
  if(!live && waveformPeakMaxCache.has(pk)) return waveformPeakMaxCache.get(pk);
  let maxAbs = 0;
  const len = pk.length;
  // 超過 200 萬點時以均勻步進抽樣，維持重繪 O(1) 體驗同時不漏掉峰值。
  const stride = len > 2000000 ? Math.max(2, Math.floor(len / 1000000) * 2) : 2;
  for(let i = 0; i < len; i += stride){
    const a = Math.abs(pk[i]);
    const b = i + 1 < len ? Math.abs(pk[i + 1]) : 0;
    if(a > maxAbs) maxAbs = a;
    if(b > maxAbs) maxAbs = b;
  }
  if(!live) waveformPeakMaxCache.set(pk, maxAbs);
  return maxAbs;
}
/* 音波視覺顯示倍率：純畫面放大，絕不改變混音、監聽或匯出音量。
   'auto' 模式依該段素材峰值將波峰拉至約 96% 軌道半高（最高 32× / +30 dB），不放大純靜音底噪也不縮小正常音量素材。 */
export function resolveWaveformDisplayGain(pk, mode = State.waveGain, { live = false } = {}){
  const normalized = normalizeWaveGain(mode);
  if(normalized === 'auto'){
    const maxAbs = waveformPeakMax(pk, live);
    if(!(maxAbs > 0.0005)) return 1;
    return clamp(0.40 / maxAbs, 1, 32);
  }
  return normalized;
}
export function refreshWaveGainUI(){
  const sel = $('waveGainSel');
  if(!sel) return;
  const val = String(normalizeWaveGain(State.waveGain));
  if(sel.value !== val) sel.value = val;
  sel.classList.toggle('is-boosted', val !== '1');
}
export function setWaveGain(value, { persist = true } = {}){
  const next = normalizeWaveGain(value);
  State.waveGain = next;
  refreshWaveGainUI();
  if(persist) saveConfig();
  drawTimeline();
}
export function stepWaveGain(delta){
  const cur = normalizeWaveGain(State.waveGain);
  let idx = WAVE_GAIN_PRESETS.indexOf(cur);
  if(idx < 0) idx = 0;
  const nextIdx = clamp(idx + (delta > 0 ? 1 : -1), 0, WAVE_GAIN_PRESETS.length - 1);
  if(nextIdx !== idx) setWaveGain(WAVE_GAIN_PRESETS[nextIdx]);
}
/* 在片段區塊內畫該段音波：畫布覆蓋片段的【可視範圍】，x0abs＝畫布左緣的絕對時間軸 px；
   逐畫布像素以 xToTime 反推來源時間 → 取 peaks（縮放時畫布寬≤視窗，不會超過 canvas 上限）。 */
function _drawClipWave(cv, c, pk, cvw, Hpx, x0abs, external=false){
  const hasLimiter = !!(c.hasAudioLimiter || c.asset?.hasAudioLimiter);
  const res = Wave.resolution, n = pk.length / 2;
  const gain = resolveWaveformDisplayGain(pk, State.waveGain, { live: Wave.live && pk === Wave.peaks });
  const timeToXMap = new Float64Array(cvw + 1);
  for (let cx = 0; cx <= cvw; cx++) {
    const timelineTime=xToTime(x0abs + cx);
    timeToXMap[cx] = external ? externalSourceTime(c,timelineTime) : Seq.toSource(timelineTime,c);
  }
  
  const displayList = {
    Hpx, cvw, res, n, pk, 
    startIn: c.in, startOffset: c.offset, x0abs,
    dpr: devicePixelRatio,
    timeToXMap,
    hasLimiter,
    gain
  };
  paintClipWave(cv.getContext('2d'), displayList);
}
/* ===== 專案音訊 bus（來源路由＋時間軸） ==================================
   clip.audioSourceId 是可儲存的來源識別；audioSrc 是舊版即時播放識別，兩者並存時以前者為準。
   sourceMaps[sourceId].channels 的每一筆可將一個來源聲道送到多個 bus。 */
function clipAudioSourceId(c){
  if(!c) return null;
  return c.audioSourceId || c.audioSrc || (c.primary ? 'video' : ('clip:'+c.id));
}
/* audioSourceId 是專案檔中穩定的配線 ID，audioSrc 才是目前播放器內
   Media.tracks 使用的 source ID。時間軸上的喇叭需要操作後者；遇到舊專案或
   尚在載入中的來源時，依序嘗試所有合理的 runtime ID，避免按鈕變成裝飾。 */
function runtimeAudioSourceId(source,fallbackSourceId=null){
  const candidates=[
    source?.audioSrc,
    source?.source,
    source?.primary ? 'video' : null,
    source?.id && !String(source.id).startsWith('external:') ? ('clip:'+source.id) : null,
    fallbackSourceId
  ].filter((id,index,list)=>typeof id==='string'&&id&&list.indexOf(id)===index);
  if(typeof Media?.sourceChannels==='function'){
    for(const id of candidates){
      try{ if(Media.sourceChannels(id).length) return id; }catch(_){}
    }
  }
  return candidates[0]||null;
}
function timelineSourceMuted(source,external,fallbackSourceId=null){
  if(external) return source?.enabled===false;
  if(source?.muted) return true;
  const runtimeId=runtimeAudioSourceId(source,fallbackSourceId);
  try{ return !!(runtimeId&&typeof Media?.sourceMuted==='function'&&Media.sourceMuted(runtimeId)); }
  catch(_){ return false; }
}
function muteButtonMarkup(muted,scope='素材'){
  const action=muted?'開啟':'關閉';
  const title=`${action}此${scope}聲音（目前${muted?'已關閉':'已開啟'}）`;
  return `<button type="button" class="audio-clip-mute${muted?' on':''}" aria-pressed="${muted?'true':'false'}" aria-label="${title}" title="${title}">${muted?'🔇':'🔊'}</button>`;
}
function toggleTimelineSourceMute(source,{external=false,fallbackSourceId=null,select=false}={}){
  if(external){
    if(select) selectExternalAudioClip(source.id,{redraw:false});
    return runExternalAudioAction('toggleExternalAudioEnabled',[source.id]);
  }
  const runtimeId=runtimeAudioSourceId(source,fallbackSourceId);
  let channels=[];
  try{ channels=runtimeId&&typeof Media?.sourceChannels==='function' ? Media.sourceChannels(runtimeId) : []; }catch(_){}
  if(!runtimeId||!channels.length||typeof Media?.toggleSourceMute!=='function'){
    showToast('此素材的音訊仍在準備中');
    return false;
  }
  Media.toggleSourceMute(runtimeId);
  drawTimeline();
  return true;
}
function openAudioRoutingForSource(source){
  if(!source) return;
  const isExternal=source.kind==='external-audio';
  const detail={
    ...(isExternal?{}:{clipId:source.id}),
    audioSourceId:clipAudioSourceId(source),
    audioSrc:source.audioSrc||null
  };
  const routing=typeof window!=='undefined' ? window.AudioRouting : null;
  if(routing){
    if(isExternal && typeof routing.openForSource==='function'){
      routing.openForSource(detail.audioSourceId); return;
    }
    if(!isExternal && typeof routing.openForClip==='function'){
      routing.openForClip(source.id); return;
    }
  }
  if(typeof window!=='undefined' && typeof window.CustomEvent==='function'){
    window.dispatchEvent(new CustomEvent('audio-routing:open',{detail}));
  }
}
function openAudioRoutingForClip(c){ openAudioRoutingForSource(c); }
function externalAudioTimelineEntries(){
  const assets=Media.externalAudio?.list?.() || [];
  // 靜音只影響預覽／輸出，不能把素材從剪輯時間軸藏掉；否則使用者無法再開回來。
  return assets.filter(asset=>asset).map(asset=>{
    const range=assetRange(asset);
    return {source:asset,start:range.offset,end:range.offset+range.length,external:true};
  }).filter(entry=>entry.end>entry.start);
}
function audioTimelineEntries(){
  return [
    // 已解除影音連結的影片只保留畫面；它的聲音已成為可獨立編輯的 external audio block。
    ...State.clips.filter(clip=>!clip.audioDetached && !Seq.isStill(clip)).map(clip=>({source:clip,start:clip.offset,end:Seq.clipEnd(clip),external:false})),
    ...externalAudioTimelineEntries()
  ];
}
function audioSourceLanes(){
  const lanes=new Map();
  let orderCounter=0;
  for(const entry of audioTimelineEntries()){
    const source=entry.source;
    const sourceId=clipAudioSourceId(source);
    if(!sourceId) continue;
    // 一個外部音檔被切開後，為了能讓兩段同時播放，runtime 會給每段獨立的
    // audioSourceId／AudioElement；但在剪輯介面上它們仍應留在同一條「素材列」。
    // timelineLaneId 只影響顯示分列，不影響來源聲道路由或輸出。
    const laneId=entry.external && source.timelineLaneId ? String(source.timelineLaneId) : sourceId;
    let lane=lanes.get(laneId);
    if(!lane){
      lane={
        laneId,
        sourceId,
        source,
        height: source.height,
        external:!!entry.external,
        label:source.name||(entry.external?'外部音檔':'影音素材'),
        order: orderCounter++,
        entries:[]
      };
      lanes.set(laneId,lane);
    }
    lane.entries.push(entry);
  }
  return [...lanes.values()].sort((a,b)=>a.order-b.order);
}
function sourceWaveFallback(source,external){
  if(source?.peaks) return source.peaks;
  if(!external&&(source?.primary||source?.audioSrc==='video'||source?.audioSourceId==='video')) return Wave.peaks||null;
  return null;
}
function sourceWaveDetail(source,external){
  const fallback=sourceWaveFallback(source,external);
  if(typeof Wave.getSourceWaveform==='function') return Wave.getSourceWaveform(source,fallback);
  return {peaks:fallback,selection:'mix',fallback:false};
}
/* 外部音檔是可獨立剪輯的素材。selectedAudioClipId 只保存 runtime 選取狀態，
   不與影片 clip / 字幕選取混用，讓 Delete 與右鍵操作可明確知道目標。 */
let _ignoreAudioClickUntil=0;
export function selectExternalAudioClip(assetId,{seek=false,redraw=true}={}){
  if(!assetId) return;
  const asset=Media.externalAudio?.get?.(assetId) || null;
  if(!asset || asset.locked) return;
  setSelection({ kind:'audio', ids:assetId });
  refreshSelectionUI();
  if(asset) focusTrackKind('audio', asset.audioSourceId || asset.audioSrc || asset.id);
  refreshTrackGutterActive();
  const label=asset?.name||'音訊素材';
  const status=$('stSel'); if(status) status.textContent='已選音訊：'+label;
  if(seek&&asset) Media.seek(Math.max(0,Number(asset.offset)||0));
  if(redraw) drawTimeline();
}
function runExternalAudioAction(method,args=[],{clearSelection=false}={}){
  const fn=Media?.[method];
  if(typeof fn!=='function'){
    showToast('音訊素材編輯功能尚未準備完成');
    return false;
  }
  let result;
  try{ result=fn.apply(Media,args); }
  catch(err){ console.warn('external audio '+method+':',err); showToast('無法更新音訊素材'); return false; }
  Promise.resolve(result).then(value=>{
    if(value===false||value==null){ drawTimeline(); return; }
    if(clearSelection) deselect('audio');
    drawTimeline();
    emit('render:videoSub'); emit('mpv:refreshSubs');
  }).catch(err=>{
    console.warn('external audio '+method+':',err);
    showToast('無法更新音訊素材');
  });
  return true;
}
function seekLockedMediaAtClientX(clientX){
  const rect=tlLayer.getBoundingClientRect();
  requestPointerSeek(xToTime(clientX-rect.left));
  updatePlayhead();
  emit('render:videoSub');
}
function beginLockedMediaScrub(ev){
  if(drag) cancelTimelineDrag();
  seekLockedMediaAtClientX(ev.clientX);
  drag={
    mode:'scrub',
    snaps:[],
    gesture:beginRendererGesture('scrub',{context:{
      startPoint:{x:ev.clientX,y:ev.clientY},
      modifiers:{alt:ev.altKey,ctrl:ev.ctrlKey||ev.metaKey,shift:ev.shiftKey},
    }}),
  };
  ev.preventDefault();
  ev.stopPropagation();
}
function beginExternalAudioDrag(ev,asset,entry,block){
  if(ev.button!==0 || ev.target.closest('button')) return;
  if(drag) cancelTimelineDrag();
  const assetId=asset?.id||asset?.audioSourceId||asset?.audioSrc;
  if(!assetId) return;
  const mode=ev.target.classList.contains('edge')
    ? (ev.target.classList.contains('l')?'audio-l':'audio-r') : 'audio-move';
  selectExternalAudioClip(assetId,{redraw:false});
  block.classList.add('selected');
  const range=assetRange(asset);
  drag={
    mode, audioAssetId:assetId, audioEl:block,
    pointerId:block._audioPointerId,
    startX:ev.clientX,startY:ev.clientY,startScroll:tlScroll.scrollLeft,
    os:entry.start,oin:range.in,oout:range.out,duration:range.duration,speed:range.speed,reverse:range.reverse,
    preview:{offset:entry.start,in:range.in,out:range.out},
    snaps:snapTargets(new Set()),
    gesture:beginRendererGesture(mode,{context:{
      startPoint:{x:ev.clientX,y:ev.clientY},
      modifiers:{alt:ev.altKey,ctrl:ev.ctrlKey||ev.metaKey,shift:ev.shiftKey},
    }}),
  };
  jklReset();
  ev.preventDefault(); ev.stopPropagation();
}
const provisionalPainted=new WeakMap();
function paintProvisionalRow(el,preview){
  const cv=el.firstChild,width=Math.max(1,Math.round(viewportW())),height=PROVISIONAL_WAVE_HEIGHT-6;
  const gainKey=String(normalizeWaveGain(State.waveGain));
  const prev=provisionalPainted.get(cv);
  if(prev && prev.peaks===preview.peaks && prev.gainKey===gainKey)return;
  cv.width=Math.max(1,Math.round(width*devicePixelRatio));cv.height=Math.round(height*devicePixelRatio);
  cv.style.width=width+'px';cv.style.height=height+'px';
  _drawClipWave(cv,{in:0,out:preview.duration,offset:0,speed:1},preview.peaks,width,height,0);
  provisionalPainted.set(cv,{peaks:preview.peaks,gainKey});
}
function makeProvisionalRow(preview,gutter=false){
  const el=document.createElement('div');
  el.className=gutter?'agtrack provisional-source-wave-label':'audio-project-row provisional-source-wave';
  el.style.height=PROVISIONAL_WAVE_HEIGHT+'px';
  if(gutter){
    el.textContent='來源時間波形（準備中）';el.title=preview.name+'：來源時間，尚未可播放';
  }else{
    el.title='來源時間波形，素材尚未準備好播放';el.setAttribute('aria-label',el.title);
    el.appendChild(document.createElement('canvas'));paintProvisionalRow(el,preview);
  }
  for(const type of ['mousedown','click','contextmenu'])el.addEventListener(type,event=>{event.preventDefault();event.stopPropagation();});
  return el;
}
function syncProvisionalWave(){
  const preview=getProvisionalSourceWaveform(),row=tlAtracks.querySelector('.provisional-source-wave');
  const gutter=$('tlGutterAtracks'),label=gutter?.querySelector('.provisional-source-wave-label');
  if(!preview&&!row&&!label)return;
  if(preview&&row&&(!gutter||label)){
    paintProvisionalRow(row,preview);
    if(label)label.title=preview.name+'：來源時間，尚未可播放';
    return;
  }
  let content=tlAtracks.querySelector('.audio-project-content');
  if(preview){
    if(!content){content=document.createElement('div');content.className='audio-project-content';tlAtracks.appendChild(content);}
    if(!row)content.appendChild(makeProvisionalRow(preview));
    if(!label)gutter?.appendChild(makeProvisionalRow(preview,true));
  }else{row?.remove();label?.remove();}
  if(content)content.style.height=audioRowsHeight()+'px';
  layoutAudioLanes(vtracksHeight());
}
function paintClipEffect(block,source){
  const running=source.audioNormalizing?source:source.asset?.audioNormalizing?source.asset:null;
  const applied=source.hasAudioLimiter?source:source.asset?.hasAudioLimiter?source.asset:null;
  block.classList.toggle('is-normalizing',!!running);
  block.classList.toggle('has-limiter',!!applied&&!running);
  let badge=block.querySelector('.audio-clip-fx-badge');
  let bar=block.querySelector('.audio-clip-progress-bar');
  if(!running){bar?.remove();bar=null;}
  if(!running&&!applied){badge?.remove();return;}
  if(!badge){
    badge=document.createElement('span');badge.className='audio-clip-fx-badge';
    block.querySelector('.audio-clip-label').after(badge);
  }
  badge.classList.toggle('processing',!!running);
  if(running){
    const pct=Number.isFinite(running.audioNormalizeProgress)?Math.round(running.audioNormalizeProgress):null;
    const text=(running.audioNormalizeLabel||'運算中')+(pct==null?'':' '+pct+'%');
    if(badge.textContent!==text)badge.textContent=text;
    badge.title='音訊平衡 · '+text;
    if(!bar){bar=document.createElement('div');bar.className='audio-clip-progress-bar';block.appendChild(bar);}
    bar.style.width=(pct??0)+'%';
  }else{
    const label=applied.audioLimiterLabel||'平衡化';
    badge.textContent='🎚 濾鏡 '+label;
    const spec=applied.audioLimiterSpec;
    badge.title=spec
      ? (spec.isTruePeak!==false
        ? `已套用音訊平衡 · 峰值上限 ${spec.max??-6} dBTP · 目標響度 ${spec.min??-12} LUFS`
        : `已套用音訊平衡 · 峰值上限 ${spec.max??-6} dBFS · 增益計算基準 ${spec.min??-12} dB`)
      : '已套用音訊平衡 · '+label;
  }
}

function renderAudioTrackRows(){
  if(!tlAtracks) return;
  ownsWaveRows=Project.captureWorkspaceOwnership();
  clipWavePainters.length=0;
  clipEffectPainters.length=0;
  const rows=audioRowLayout();
  const oldScroll=tlAtracks.scrollTop;
  tlAtracks.innerHTML='';
  if(!rows.length) return;


  const content=document.createElement('div');
  content.className='audio-project-content';
  content.style.height=audioRowsHeight()+'px';
  tlAtracks.appendChild(content);

  const vw=viewportW(), t0=State.viewStart, t1=State.viewStart+vw/State.pxPerSec;
  for(const row of rows){
    if(row.provisional){
      content.appendChild(makeProvisionalRow(row.preview));continue;
    }
    const {sourceId,h}=row;
    const rowEl=document.createElement('div');
    rowEl.className='audio-project-row'+(row.source?.locked?' locked':'');
    rowEl.style.height=h+'px'; rowEl.dataset.audioSourceId=sourceId;
    rowEl.dataset.audioWaveSourceIds=JSON.stringify([...new Set(row.entries.map(entry=>clipAudioSourceId(entry.source)).filter(Boolean))]);
    rowEl.dataset.audioKind=row.external?'external':'clip';
    rowEl.dataset.audioAssetId=row.external?(row.source?.id||row.source?.audioSourceId||row.source?.audioSrc||''):'';
    rowEl.dataset.clipId=row.external?'':(row.source?.id||'');
    rowEl.dataset.audioSrc=row.source?.audioSrc||'';
    rowEl.dataset.audioSourceName=row.label||row.source?.name||'';
    content.appendChild(rowEl);
    for(const entry of row.entries){
      const c=entry.source;
      const {external}=entry;
      const s=entry.start, e=entry.end;
      if(e<t0||s>t1) continue;
      const x1=timeToX(s), x2=timeToX(e);
      const muted=timelineSourceMuted(c,external,sourceId);
      const externalSelected=external&&State.selectedAudioClipId===c.id;
      const block=document.createElement('div');
      const isLocked=!!c.locked;
      block.className='audio-clip-block'+(external?' external-audio-block':'')+(!external&&isClipSel(c.id)?' selected':'')+(external&&(externalSelected||Media.activeSource===c.audioSrc)?' selected':'')+(muted?' muted':'')+(isLocked?' locked':'');
      block.style.left=x1+'px'; block.style.width=Math.max(6,x2-x1)+'px';
      block.dataset.clipId=c.id||'';
      block.dataset.audioAssetId=external?(c.id||c.audioSourceId||c.audioSrc||''):'';
      block.dataset.audioSourceId=clipAudioSourceId(c)||'';
      block.dataset.audioSrc=c.audioSrc||'';
      block.dataset.audioKind=external?'external':'clip';
      block.dataset.audioStart=String(s);
      block.dataset.audioEnd=String(e);
      block.dataset.audioEnabled=String(!muted);
      block.dataset.audioSourceName=c.name||row.label||'';
      block.innerHTML=`${external?'<div class="edge l" title="修剪音訊開頭"></div>':''}<span class="audio-clip-label">${escapeHTML(c.name||'')}</span>${external?'<div class="edge r" title="修剪音訊結尾"></div>':''}`;
      const effectSource=external?Media.externalAudio?.find?.(c.id)||c:c;
      const paintEffect=()=>paintClipEffect(block,effectSource);
      clipEffectPainters.push(paintEffect);paintEffect();
      const vx0=Math.max(0,x1),cvw=Math.round(Math.min(vw,x2)-vx0),Hpx=Math.max(10,h-6);
      let previousPeaks=null,previousGainKey=null,cv=null;
      const paintWave=()=>{
        const wave=sourceWaveDetail(c,external);
        const selection=wave.selection||'mix';
        if(block.dataset.waveSelection!==selection)block.dataset.waveSelection=selection;
        const peak=wave.peaks;
        const gainKey=String(normalizeWaveGain(State.waveGain));
        if(peak===previousPeaks && gainKey===previousGainKey && !(Wave.live&&peak===Wave.peaks))return;
        previousPeaks=peak;
        previousGainKey=gainKey;
        if(!peak?.length||cvw<1){cv?.remove();cv=null;return;}
        if(!cv){
          cv=document.createElement('canvas');cv.className='audio-clip-wave';
          cv.style.left=(vx0-x1)+'px';cv.style.width=cvw+'px';
          cv.height=Math.max(1,Math.round(Hpx*devicePixelRatio));block.prepend(cv);
        }
        cv.width=Math.max(1,Math.round(cvw*devicePixelRatio)); // reset the previous bitmap
        _drawClipWave(cv,c,peak,cvw,Hpx,vx0,external);
      };
      clipWavePainters.push(paintWave);paintWave();
      // 音檔拖到區塊外（甚至快速移過其他 DOM）時仍保有事件目標，避免拖曳中途失效。
      if(external){
        block.addEventListener('pointerdown',ev=>{
          if(ev.button!==0||ev.target.closest('button')) return;
          if(c.locked) return;
          try{ block.setPointerCapture(ev.pointerId); block._audioPointerId=ev.pointerId; }catch(_){}
        });
      }
      block.addEventListener('mousedown',ev=>{
        if(c.locked){
          beginLockedMediaScrub(ev);
          return;
        }
        if(external){ beginExternalAudioDrag(ev,c,entry,block); return; }
        if(ev.button!==0) return;
        const clip = Seq.byId(c.id);
        if(clip){
          startVideoClipPointerDown(ev, clip, null);
          ev.stopPropagation();
          return;
        }
        ev.stopPropagation();
      });
      block.addEventListener('click',ev=>{
        if(performance.now()<_ignoreAudioClickUntil) return;
        ev.preventDefault();
        if(c.locked){ ev.stopPropagation(); return; }
        if(external) selectExternalAudioClip(c.id);
      });
      rowEl.appendChild(block);
    }
  }
  tlAtracks.scrollTop=oldScroll;
}
/* 由 tlVtracks 內的 y 座標推算滑鼠所在的 vtrack（由上而下逐列量測，支援各軌不同高度） */
function clipTrackFromY(clientY){
  if(!tlVtracks) return 0;
  const rect=tlVtracks.getBoundingClientRect();
  const N=vtrackCount();
  let y=clientY-rect.top; if(y<0)y=0;
  let acc=0;
  for(let disp=0; disp<N; disp++){ const v=N-1-disp; const h=vtrackH(v); if(y<acc+h) return v; acc+=h; }
  return 0; // 落在最底層
}

/* 視訊軌列頭：只處理影像軌的可見、鎖定與排序；音訊 M/S/音量已移到中間的專案 bus 區。 */
function renderVtrackGutter(){
  const gut=$('tlGutterVtracks'); if(!gut) return;
  const toggle=$('btnToggleVtracks');
  if(toggle) toggle.style.opacity=State.vtracksCollapsed?'0.4':'1';
  if(!Seq.active() || State.vtracksCollapsed) { gut.innerHTML=''; gut.style.display = 'none'; return; }
  const activeEditRow=[...gut.children].find(el=>el._trackMeta && el.querySelector('.gname')?.contentEditable==='true')||null;
  let keptActiveEdit=false;
  for(const ch of [...gut.children]){ if(ch!==activeEditRow) ch.remove(); }
  gut.style.display = 'block';
  const N=vtrackCount();
  for(let disp=0; disp<N; disp++){
    const v=N-1-disp;
    const meta=State.videoTracks[v]||(State.videoTracks[v]={name:'視訊軌 '+(v+1),visible:true,locked:false});
    const update=(field,value)=>updateTimelineTrack({kind:'video',index:State.videoTracks.indexOf(meta),expectedTarget:meta,field,value});
    const vis=videoTrackVisible(v);
    if(activeEditRow && activeEditRow._trackMeta===meta){
      keptActiveEdit=true;
      activeEditRow.className='vgtrack'+(vis?'':' hidden-tk')+(State.activeTrackKind==='video'&&v===State.activeVtrack?' tl-active':'');
      activeEditRow.style.height=vtrackH(v)+'px';
      activeEditRow.dataset.vtrack=v;
      const vlabel=activeEditRow.querySelector('.vlabel');
      if(vlabel) vlabel.textContent='V'+(v+1);
      continue;
    }
    const g=document.createElement('div');
    g._trackMeta=meta;
    g.className='vgtrack'+(vis?'':' hidden-tk')+(State.activeTrackKind==='video'&&v===State.activeVtrack?' tl-active':''); g.style.height=vtrackH(v)+'px'; g.dataset.vtrack=v;
    const isLocked = !!meta.locked;
    const lockBtn = `<button class="glock${isLocked?' locked':''}" title="${isLocked?'解鎖此軌':'鎖定此軌（禁止移動／修剪／切割／選取片段）'}">${isLocked?'🔒':'🔓'}</button>`;
    g.innerHTML=`<div class="vgrow1">`+
        `<span class="vlabel">V${v+1}</span>`+
        `<button class="eye" title="顯示/隱藏此軌（預覽）">${vis?'👁':'🚫'}</button>`+
        `<span class="gname" contenteditable="false" spellcheck="false" title="${escapeHTML(meta.name)}">${escapeHTML(meta.name)}</span>`+
        `<button class="gadd" title="在上方新增軌">＋</button>`+
        `<button class="gdel" title="刪除此軌">✕</button>`+
        lockBtn+
      `</div>`;
    const nm=g.querySelector('.gname');
    g.addEventListener('click', e => {
      if (e.target.closest('.eye,.glock,.gdel,.gadd') || nm?.contentEditable === 'true') return;
      const curV = State.videoTracks.indexOf(meta);
      if (curV < 0) return;
      const alreadyActiveEmpty = State.activeTrackKind === 'video' && State.activeVtrack === curV
        && !State.selectedClipId && !State.selectedIds.length && !State.selectedAudioClipId;
      setSelection({ kind: 'video', ids: [] });
      focusTrackKind('video', curV);
      refreshTrackGutterActive();
      if (!alreadyActiveEmpty) {
        refreshSelectionUI();
        renderClipBlocks();
        renderAudioTrackRows();
      }
      const stSel = $('stSel'); if (stSel) stSel.textContent = '已切換至視訊軌：' + (meta.name || ('視訊軌 ' + (curV + 1)));
    });
    g.querySelector('.eye').onclick=(e)=>{
      e.stopPropagation();
      update('visible',meta.visible===false);
    };
    nm.addEventListener('mousedown',e=>{
      if(e.button===0 && e.detail>=2) activateTrackNameEdit(nm,e);
    });
    nm.addEventListener('dblclick',e=>activateTrackNameEdit(nm,e));
    nm.onkeydown=(e)=>{ e.stopPropagation(); if(e.isComposing||e.keyCode===229)return; if(e.key==='Enter'){e.preventDefault();nm.blur();} else if(e.key==='Escape'){e.preventDefault();nm.innerText=meta.name;nm.blur();} };
    nm.onblur=()=>{
      nm.contentEditable='false';
      update('name',nm.innerText);
    };
    g.querySelector('.glock').onclick=(e)=>{
      e.stopPropagation();
      update('locked',!meta.locked);
    };
    g.querySelector('.gadd').onclick=(e)=>{ e.stopPropagation(); const index=State.videoTracks.indexOf(meta);if(index>=0)addVideoTrack(index+1); };
    g.querySelector('.gdel').onclick=(e)=>{ e.stopPropagation(); removeVideoTrack(State.videoTracks.indexOf(meta),meta); };
    const resH=document.createElement('div');
    resH.className='tl-resize-handle';
    resH.addEventListener('mousedown',e=>{
      if(e.button!==0)return;
      e.preventDefault();e.stopPropagation();
      const curV=State.videoTracks.indexOf(meta);
      if(curV<0)return;
      const now=performance.now();
      if(_lastHandleClick.tk==='v'+curV && now-_lastHandleClick.t<400){
        _lastHandleClick={tk:-1,t:0};
        update('height',undefined);
        return;
      }
      _lastHandleClick={tk:'v'+curV,t:now};
      _rowResize={type:'vtrack',tk:curV,startY:e.clientY,startH:vtrackH(curV),
        edit:beginTimelineTrackEdit({kind:'video',index:curV,expectedTarget:meta,field:'height',beginPreview:targets=>History.beginPreview(targets,()=>true,cancelRowResize)})};
      document.addEventListener('mousemove',_onRowResizeMove);
      document.addEventListener('mouseup',_onRowResizeUp,{once:true});
    });
    g.appendChild(resH);
    if(activeEditRow && !keptActiveEdit && activeEditRow.parentNode===gut) gut.insertBefore(g,activeEditRow);
    else gut.appendChild(g);
  }
  if(activeEditRow && !keptActiveEdit) activeEditRow.remove();
}
/* 在指定索引插入一條新視訊軌（idx＝插入位置；原本 vtrack≥idx 的片段整體上移一軌） */
function addVideoTrack(idx){
  idx=clamp(idx==null?State.videoTracks.length:idx, 0, State.videoTracks.length);
  State.videoTracks.splice(idx,0,newVideoTrack());
  for(const c of State.clips){ if((c.vtrack||0)>=idx) c.vtrack=(c.vtrack||0)+1; }
  Seq.sort(); drawTimeline(); recordHistory('新增視訊軌'); emit('render:videoSub');
}
/* 刪除指定視訊軌（連同其片段）；畫面列至少保留一軌，但主影片素材本身可被刪除。 */
function removeVideoTrack(v,expectedTrack=State.videoTracks[v]){
  if(!expectedTrack || State.videoTracks[v]!==expectedTrack || expectedTrack.locked) return;
  if(State.videoTracks.length<=1){ showToast('至少保留一條視訊軌'); return; }
  const clipsOn=State.clips.filter(c=>(c.vtrack||0)===v);
  if(clipsOn.some(c=>c.locked)){ showToast('此視訊軌包含鎖定素材，無法刪除'); return; }
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const doRemove=()=>{
    if(!ownsWorkspace() || expectedTrack.locked) return false;
    v=State.videoTracks.indexOf(expectedTrack);
    if(v<0 || State.videoTracks.length<=1) return false;
    const current=State.clips.filter(c=>(c.vtrack||0)===v);
    if(current.length!==clipsOn.length || !clipsOn.every(c=>current.includes(c))){showToast('軌道內容已變更，請重新確認刪除');return false;}
    if(current.some(c=>c.locked)){showToast('此視訊軌包含鎖定素材，無法刪除');return false;}
    for(const c of clipsOn) Media.removeClip(c.id);         // removeClip 會處理 Seq 與音軌清理
    for(const c of State.clips){ if((c.vtrack||0)>v) c.vtrack=(c.vtrack||0)-1; } // 上方軌下移一軌
    State.videoTracks.splice(v,1);
    if(!State.videoTracks.length) resetVideoTracks();
    Seq.sort(); Seq.recomputeDuration();
    drawTimeline(); recordHistory('刪除視訊軌'); emit('render:videoSub'); emit('mpv:refreshSubs');
    return true;
  };
  if(clipsOn.length){
    const session=openModal(`刪除視訊軌「${escapeHTML(State.videoTracks[v].name)}」`,
      `<p>此視訊軌有 <b>${clipsOn.length}</b> 段影片，刪除後一併移除。確定繼續？</p>`,
      [{label:'取消',act:()=>session.close()},
       {label:'確定刪除',primary:true,danger:true,act:()=>{ if(session.isCurrent() && doRemove()) session.close({committed:true}); }}]);
  } else doRemove();
}

/* 圖片大小與位置（v4.7）：預覽拖曳之外的數值備援。
   ── 之前唯一入口是在預覽畫面拖四角把手，一旦把手抓不到（框畫錯、被播放列蓋住…）
      就完全無法調整。數值輸入不依賴任何命中測試，永遠可用，也方便精確對位。
   ── 單位刻意用「％」：scale 是相對輸出畫框的比例，位置是畫面上的百分比座標，
      與匯出 filtergraph（electron/main.js 圖片分支）同一組語意。 */
/* 大小與位置（圖片與影片共用）。v5.7.0 起影片也適用：
   逐片段幾何在匯出（export-plan.js）、WebCodecs 合成器（decode/player.js）
   三路都已支援，所以這個對話框對影片不再是空的。 */
/* 素材音訊列頭：每個檔案只出現一次；M/S/音量是 project bus 的 mixer 職責。
   右側 block 的右鍵選單切換波形後，這裡同步顯示目前的 MIX / Ch 選擇。 */
function renderAtrackGutter(){
  const gut=$('tlGutterAtracks'); if(!gut) return;
  waveGutterPainters.length=0;
  const rows=audioRowLayout();
  const oldScroll=gut.scrollTop;
  gut.innerHTML='';
  if(!rows.length) return;

  for(const row of rows){
    if(row.provisional){
      gut.appendChild(makeProvisionalRow(row.preview,true));continue;
    }
    const g=document.createElement('div');
    const source=row.source;
    const laneSources=row.entries.map(entry=>entry.source);
    let vocalPending,vocalSelected;
    const muted=timelineSourceMuted(source,row.external,row.sourceId);
    const selected=row.external&&State.selectedAudioClipId===source.id;
    const isLocked=!!source.locked;
    g.className='agtrack has-vocal-control'+(row.external?' external-audio-gutter':'')+(muted?' muted':'')+(selected?' selected':'')+(isLocked?' locked':'');
    g.style.height=row.h+'px';
    g.dataset.audioSourceId=row.sourceId;
    g.dataset.audioWaveSourceIds=JSON.stringify([...new Set(laneSources.map(item=>clipAudioSourceId(item)).filter(Boolean))]);
    g.dataset.audioAssetId=row.external?(source.id||source.audioSourceId||source.audioSrc||''):'';
    g.dataset.audioKind=row.external?'external':'clip';
    g.dataset.clipId=row.external?'':(source.id||'');
    g.dataset.audioSrc=source.audioSrc||'';
    g.dataset.audioSourceName=row.label||source.name||'';
    g.innerHTML=`<span class="alabel">S${row.index+1}</span>`+
      muteButtonMarkup(muted,row.external?'音檔':'影音素材')+
      `<span class="aname" title="${escapeHTML(row.label)}">${escapeHTML(row.label)}</span>`+
      '<span class="audio-wave-controls"><span class="audio-clip-route"></span><button type="button" class="audio-vocal-toggle"></button></span>'+
      `<button class="alock${isLocked?' locked':''}" title="${isLocked?'解鎖此軌':'鎖定此軌'}">${isLocked?'🔒':'🔓'}</button>`;
    g.addEventListener('click', ev => {
      if (ev.target.closest('.audio-clip-mute,.audio-vocal-toggle,.alock')) return;
      setSelection({ kind: 'audio', ids: [] });
      focusTrackKind('audio', row.sourceId);
      refreshSelectionUI();
      renderClipBlocks();
      renderAudioTrackRows();
      refreshTrackGutterActive();
      const stSel = $('stSel'); if (stSel) stSel.textContent = '已切換至音訊軌：' + row.label;
    });
    const mute=g.querySelector('.audio-clip-mute');
    mute?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
    mute?.addEventListener('click',ev=>{
      ev.preventDefault(); ev.stopPropagation();
      toggleTimelineSourceMute(source,{external:row.external,fallbackSourceId:row.sourceId,select:row.external});
    });
    const vocalBtn=g.querySelector('.audio-vocal-toggle');
    const routeLabel=g.querySelector('.audio-clip-route');
    const updateWaveControls=()=>{
      const laneWave=Wave.getSourceWaveLaneState?.(laneSources);
      const waveSelection=laneWave?.selection||(Wave.getSourceWaveSelection?.(source)||'mix');
      const waveOptions=laneWave?.options||Wave.getSourceWaveOptions?.(source)||[];
      const selectedOption=waveOptions.find(item=>item.id===waveSelection);
      const waveLabel=selectedOption?waveOptionLabel(selectedOption):laneWave?.label||'MIX（所有聲道）';
      const waveError=selectedOption?.error;
      const waveTitle=waveError?`${waveLabel}\n${waveError.message||waveError}`:waveLabel;
      const vocalOption=waveOptions.find(item=>item.id==='vocals');
      vocalPending=laneWave?.pending??!!vocalOption?.preparing;
      vocalSelected=laneWave?.vocalsSelected??waveSelection==='vocals';
      const vocalButtonLabel=vocalPending?`取消 ${laneWave?.progress??vocalOption.progress}%`:vocalSelected?'原音':'人聲';
      const vocalButtonTitle=vocalPending
        ? `${laneWave?.detail||vocalOption?.detail||'分離人聲'}；目前保留既有波形，完成後切換；點擊取消整列分析`
        : vocalSelected?'顯示整列原音波形':'分離配樂，顯示整列人聲波形（首次需要下載模型）';
      const title=`${row.label}\n聲音：${muted?'已關閉':'已開啟'}（點喇叭按鈕切換）\n波形：${waveLabel}\n點人聲按鈕分離配樂；按右鍵可切換 MIX／來源聲道／人聲`;
      if(g.title!==title)g.title=title;
      if(routeLabel.title!==waveTitle)routeLabel.title=waveTitle;
      if(routeLabel.textContent!==waveLabel)routeLabel.textContent=waveLabel;
      vocalBtn.classList.toggle('on',vocalSelected);
      vocalBtn.setAttribute('aria-pressed',laneWave?.mixed?'mixed':String(vocalSelected));
      if(vocalBtn.title!==vocalButtonTitle)vocalBtn.title=vocalButtonTitle;
      if(vocalBtn.textContent!==vocalButtonLabel)vocalBtn.textContent=vocalButtonLabel;
    };
    waveGutterPainters.push(updateWaveControls);updateWaveControls();
    vocalBtn?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
    vocalBtn?.addEventListener('click',ev=>{
      ev.preventDefault(); ev.stopPropagation();
      const liveLane=Wave.getSourceWaveLaneState?.(laneSources);
      const liveOptions=liveLane?.options||Wave.getSourceWaveOptions?.(source)||[];
      const liveVocal=liveOptions.find(item=>item.id==='vocals');
      const livePending=liveLane?.pending??!!liveVocal?.preparing;
      const liveSelected=liveLane?.vocalsSelected??((Wave.getSourceWaveSelection?.(source)||'mix')==='vocals');
      const next=livePending?'cancel-vocals':liveSelected?'mix':'vocals';
      const changed=Wave.setSourceWaveLaneSelection
        ? Wave.setSourceWaveLaneSelection(laneSources,next) : Wave.setSourceWaveSelection?.(source,next);
      updateWaveControls();
      Promise.resolve(changed).catch(error=>{
        showToast(`人聲分離未完成：${error?.message||'請重試'}`);
      }).finally(()=>updateWaveControls());
    });
    const lockBtn=g.querySelector('.alock');
    lockBtn?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
    lockBtn?.addEventListener('click',ev=>{
      ev.preventDefault(); ev.stopPropagation();
      const newState=!source.locked;
      if(row.external){
        Media.setExternalAudioLocked(row.sourceId, newState);
      } else {
        for(const c of State.clips){
          if(clipAudioSourceId(c)===row.sourceId){
            c.locked=newState;
          }
        }
        source.locked=newState;
      }
      recordHistory((newState?'鎖定':'解鎖')+'音訊軌：'+row.label);
      drawTimeline();
    });

    // 高度縮放把手
    const resH=document.createElement('div');
    resH.className='tl-resize-handle';
    resH.addEventListener('mousedown',e=>{
      if(e.button!==0)return;
      e.preventDefault(); e.stopPropagation();
      const now=performance.now();
      const applyAudioHeight = (val) => {
        if (row.external) {
          Media.setExternalAudioHeight(row.sourceId, val === ABSENT ? undefined : val);
        } else {
          for (const c of State.clips) {
            if (clipAudioSourceId(c) === row.sourceId) {
              if (val === ABSENT) delete c.height;
              else c.height = val;
            }
          }
        }
      };
      if(_lastHandleClick.tk===row.sourceId && now-_lastHandleClick.t<400){
        _lastHandleClick={tk:-1,t:0};
        updateTimelineTrack({
          kind:'audio',
          id:row.sourceId,
          field:'height',
          value:undefined,
          onApply:applyAudioHeight
        });
        drawTimeline(); return;
      }
      _lastHandleClick={tk:row.sourceId,t:now};
      const audioTarget = row.external
        ? (Media.externalAudio?.find?.(row.sourceId) || source)
        : source;
      const previewTargets = row.external
        ? State.externalAudioState.filter(item => item.id === audioTarget.id)
        : State.clips.filter(item => clipAudioSourceId(item) === row.sourceId);
      _rowResize={
        type:'atrack',
        tk:row.sourceId,
        startY:e.clientY,
        startH:row.h,
        edit:beginTimelineTrackEdit({
          kind:'audio',
          id:row.sourceId,
          field:'height',
          target:audioTarget,
          onApply:applyAudioHeight,
          beginPreview:targets=>History.beginPreview(previewTargets.map(target=>({
            target, fields:['height'],
            ownsField:targets[0].ownsField,
            ...(row.external ? {resolveTarget:()=>State.externalAudioState.find(item=>item.id===target.id)} : {}),
          })),()=>row.external ? Media.externalAudio?.find?.(row.sourceId)===audioTarget : State.clips.includes(audioTarget),cancelRowResize)
        })
      };
      document.addEventListener('mousemove',_onRowResizeMove);
      document.addEventListener('mouseup',_onRowResizeUp,{once:true});
    });
    g.appendChild(resH);

    gut.appendChild(g);
  }
  gut.scrollTop=oldScroll;
}
/* 右側 bus 波形與左側控制列各自捲動，但必須保持同一列對齊。 */
let _syncingAudioScroll=false;
function syncAudioScroll(from,to){
  if(_syncingAudioScroll || !from || !to) return;
  _syncingAudioScroll=true; to.scrollTop=from.scrollTop; _syncingAudioScroll=false;
}
if(tlAtracks){
  tlAtracks.addEventListener('scroll',()=>syncAudioScroll(tlAtracks,$('tlGutterAtracks')),{passive:true});
}
const _audioGutter=$('tlGutterAtracks');
if(_audioGutter){
  _audioGutter.addEventListener('scroll',()=>syncAudioScroll(_audioGutter,tlAtracks),{passive:true});
}
function renderCueBlocks(){
  renderClipBlocks();
  const rows = [...tlTracks.querySelectorAll('.tl-track')];
  const vw = viewportW();
  const t0 = State.viewStart, t1 = State.viewStart + vw / State.pxPerSec;
  
  const displayList = { cues: [], overlaps: [] };
  const trackIndices = new Map();
  const trackTotals = new Map();
  
  for(const c of State.cues){
    const tk = c.track || 0;
    trackTotals.set(tk, (trackTotals.get(tk) || 0) + 1);
  }
  
  for(const c of State.cues){
    const tk = c.track || 0;
    let idx = trackIndices.get(tk) || 0;
    trackIndices.set(tk, idx + 1);
    const cueIndex = idx + 1;

    if(c.timed === false) continue;
    if(c.end < t0 || c.start > t1) continue;
    
    displayList.cues.push({
      id: c.id,
      track: tk,
      selected: isSel(c.id),
      selectedMulti: isSel(c.id) && State.selectedIds.length > 1,
      primary: c.id === State.selectedId,
      x: timeToX(c.start),
      w: timeToX(c.end) - timeToX(c.start),
      hasStyle: !!c.style,
      htmlText: escapeHTMLWithSpaces(c.text || '').replace(/\n/g, '<br>'),
      cueIndex: cueIndex,
      isLast: cueIndex === trackTotals.get(tk)
    });
  }
  
  for(const range of subtitleOverlapRanges(State.cues,{start:t0,end:t1})){
    displayList.overlaps.push({track:range.track,x:timeToX(range.start),
      w:timeToX(range.end)-timeToX(range.start),id1:range.id1,id2:range.id2});
  }
  
  paintSubtitleBlocks(rows, displayList);
}
/* y 座標 -> 軌道索引（含垂直捲動位移） */



/* 把選取的字幕移到指定軌道（或位移 delta） */


function updatePlayhead(t=Media.displayTime()){
  const x=timeToX(t);
  $('tlPlayhead').style.left=x+'px';
  if(State.inPoint!=null){ const ip=$('tlInpoint'); ip.style.display='block'; ip.style.left=timeToX(State.inPoint)+'px'; }
  else $('tlInpoint').style.display='none';
}
export function alignTimelineToPlayhead(){
  const width=viewportW(),scale=State.pxPerSec,time=Media.displayTime();
  if(!(width>0)||!Number.isFinite(scale)||scale<=0||!Number.isFinite(time))return;
  // FPS-SYNC: viewport navigation reads timeline time only. The track gutter
  // lies outside tlScroll; manual alignment is 15% into its content viewport.
  tlScroll.scrollLeft=Math.max(0,time*scale-width*.15);
  State.viewStart=tlScroll.scrollLeft/scale; // preserve the browser's end clamp
  drawRuler();drawWave();renderCueBlocks();updatePlayhead();
}
_onEvent('playhead:align', alignTimelineToPlayhead);
function drawTimeline(){
  syncVideoTracks(); layoutTimeline(); drawRuler(); drawWave(); renderVtrackGutter(); renderAtrackGutter(); renderTrackRows(); updatePlayhead();
}
/* 時間軸捲動 */
tlScroll?.addEventListener?.('scroll',()=>{
  hideSceneCutHoverPreview();
  State.viewStart=tlScroll.scrollLeft/State.pxPerSec;
  drawRuler();drawWave();
  // 重新定位 layer 內容（sticky 已固定，重畫即可）
  tlTracks.style.left='0px';
  renderCueBlocks();updatePlayhead();
},{passive:true});

/* 時間軸縮放 */




/* 點擊任何地方都會確認正在編輯的軌道名稱（capture 階段先於 preventDefault） */
if (typeof document !== 'undefined') document.addEventListener('mousedown',e=>{
  const gn=document.querySelector('.gname[contenteditable="true"]');
  if(gn&&!gn.contains(e.target)) gn.blur();
},true);

/* 時間軸滑鼠互動：時間尺拖曳=移動播放點 / 軌道空白拖曳=框選 / 拖區塊=移動換軌或縮放 */
let drag=null;
let _noteClickState=null; // 備註標記雙擊偵測 { id, t }

/* Gesture module 擁有 start／preview／commit／cancel 的順序；這裡只提供
   timeline 專屬的 model 與 DOM adapters。 */
function beginRendererGesture(mode,{targets=[],context={}}={}){
  const tracks=mode.startsWith('clip-') ? State.videoTracks : State.tracks;
  const trackOwners=[...tracks];
  const trackField=mode.startsWith('clip-') ? 'vtrack' : 'track';
  const sourceTracks=targets.map(({target})=>({index:target[trackField]||0,track:tracks[target[trackField]||0]}));
  const sourceOwners=mode.startsWith('clip-')?targets.map(({target})=>Seq.captureSourceOwnership(target)):[];
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const owns=()=>ownsWorkspace() && (mode.startsWith('clip-') ? State.videoTracks : State.tracks)===tracks
    && sourceTracks.every(({index,track})=>tracks[index]===track);
  return beginTimelineGestureLifecycle({
    mode,targets,context,
    effects:{
      beginPreview:targets=>History.beginPreview(targets,owns,cancelTimelineDrag),
      canEdit:()=>sourceOwners.every(owns=>owns()) && sourceTracks.every(({track})=>!track?.locked)
        && targets.every(({target})=>(!mode.startsWith('clip-') || !target.locked)
          && tracks[target[trackField]||0]===trackOwners[target[trackField]||0]
          && !tracks[target[trackField]||0]?.locked)
        && (!context.isCopyDrag || !drag?.grp?.some(({c})=>tracks[c.track||0]?.locked)),
      canCommit:()=>mode!=='clip-move' || !drag?.gesture.hasMoved() || (drag.rippleActive ? true : Seq.canResolveOverlaps(drag.grpClips || drag.clip)),
      clearSnapGuide:()=>updateSnapGuide(null),
      stopAutoScroll:stopTimelineAutoScroll,
      hideRubberBand:()=>{ $('tlRubber').style.display='none'; },
      releaseAudioPointer:pending=>{
        try{
          if(pending.pointerId!=null&&pending.audioEl?.hasPointerCapture?.(pending.pointerId)) pending.audioEl.releasePointerCapture(pending.pointerId);
        }catch(_){ }
      },
      restoreClipMapping:()=>{
        Seq.sort(); Seq.recomputeDuration();
        Media.seek(Math.min(Media.displayTime(),State.duration||0));
      },
      redraw:drawTimeline,
      refreshPreview:()=>{ emit('render:videoSub'); emit('mpv:refreshSubs'); },
      refreshSelection:refreshSelectionUI,
    },
  });
}

function collectClipRippleFollowers(grpClips){
  const selSet = new Set(grpClips);
  const byTrack = new Map();
  for(const clip of grpClips){
    const v = clip.vtrack || 0;
    if(!byTrack.has(v)) byTrack.set(v, []);
    byTrack.get(v).push(clip);
  }
  const followers = [];
  let rippleMinDelta = -Infinity;
  let rippleMaxDelta = Infinity;
  for(const [v, selOnTrack] of byTrack){
    const trackClips = Seq.trackClips(v).sort((a,b) => a.offset - b.offset);
    const firstSelOffset = Math.min(...selOnTrack.map(c => c.offset));
    let leftBound = 0;
    for(const other of trackClips){
      if(selSet.has(other)) continue;
      if(other.offset < firstSelOffset - 1e-6){
        leftBound = Math.max(leftBound, Seq.clipEnd(other));
      }
    }
    rippleMinDelta = Math.max(rippleMinDelta, leftBound - firstSelOffset);

    let lastMovingEnd = Math.max(...selOnTrack.map(c => Seq.clipEnd(c)));
    for(const other of trackClips){
      if(selSet.has(other) || other.offset < firstSelOffset - 1e-6) continue;
      if(other.locked){
        rippleMaxDelta = Math.min(rippleMaxDelta, other.offset - lastMovingEnd);
        break;
      }
      followers.push(other);
      lastMovingEnd = Math.max(lastMovingEnd, Seq.clipEnd(other));
    }
  }
  return { followers, rippleMinDelta, rippleMaxDelta };
}

function startVideoClipPointerDown(e, c, clipEl){
  if(drag) cancelTimelineDrag();
  hideCtx();
  if(!c) return;
  if(c.locked || State.videoTracks[c.vtrack||0]?.locked){
    beginLockedMediaScrub(e);
    return;
  } // 鎖定軌：保留選取、不允許編輯，但仍可點擊定位播放點
  const mode = (clipEl && e.target.classList.contains('edge'))
    ? (e.target.classList.contains('l') ? 'clip-l' : 'clip-r')
    : 'clip-move';
  const isCtrl = e.ctrlKey || e.metaKey;
  const isShift = e.shiftKey;
  const isPlainClick = !isCtrl && !isShift && !e.altKey;

  if(mode !== 'clip-move'){
    selectClip(c.id);
    if(!isProjectGuardDone()){ ensureProjectSaved(); e.preventDefault(); return; }
    if(e.detail<2) jklReset();
    const nb=Seq.neighborBounds(c);
    const liveEl=(tlVtracks&&tlVtracks.querySelector(`.clip-block[data-clip-id="${c.id}"]`))||clipEl;
    drag={mode, clip:c, clipEl:liveEl, startX:e.clientX, startY:e.clientY, startScroll:tlScroll.scrollLeft,
      os:c.offset, oin:c.in, oout:c.out, ov:c.vtrack||0,
      ofadeSourceOffset:c.fadeSourceOffset, ofadeSourceLength:c.fadeSourceLength,
      leftLim:nb.lo, rightLim:(nb.hi===Infinity?Infinity:nb.hi+Seq.len(c)),
      nb, snaps:[...snapTargets(new Set()), ...Seq.snapEdges(c.id)],
      gesture:beginRendererGesture(mode,{targets:[{target:c,fields:['offset','in','out','vtrack','fadeSourceOffset','fadeSourceLength']}],context:{
        startPoint:{x:e.clientX,y:e.clientY},
        modifiers:{alt:e.altKey,ctrl:isCtrl,shift:isShift},
      }})};
    e.preventDefault(); return;
  }

  const alreadySelected = isClipSel(c.id);
  const shiftRangeOnClick = isShift && !isCtrl && !!State.selectedClipId && State.selectedClipId !== c.id;
  const toggleOnClickRelease = isCtrl;
  const selectOnPlainClickRelease = isPlainClick && alreadySelected;

  if(!isProjectGuardDone()){
    if(isPlainClick && !alreadySelected) selectClip(c.id);
    ensureProjectSaved(); e.preventDefault(); return;
  }
  if(isPlainClick && !alreadySelected) selectClip(c.id);
  if(e.detail<2) jklReset();

  const selectedIds = (isClipSel(c.id) && State.selectedClipIds.length > 1)
    ? [...State.selectedClipIds]
    : [c.id];
  const grpClips = selectedIds
    .map(id => Seq.byId(id))
    .filter(item => item && !item.locked && !State.videoTracks[item.vtrack||0]?.locked);
  if(!grpClips.length) grpClips.push(c);

  const { followers, rippleMinDelta, rippleMaxDelta } = collectClipRippleFollowers(grpClips);
  const allClips = [...grpClips, ...followers];
  const grpById = new Map();
  const clipElById = new Map();
  const audioElById = new Map();
  for(const clip of allClips){
    grpById.set(clip.id, clip);
    const vEl = tlVtracks?.querySelector(`.clip-block[data-clip-id="${clip.id}"]`) || null;
    if(vEl) clipElById.set(clip.id, vEl);
    const aEls = tlAtracks ? [...tlAtracks.querySelectorAll(`.audio-clip-block:not(.external-audio-block)[data-clip-id="${clip.id}"]`)] : [];
    if(aEls.length) audioElById.set(clip.id, aEls);
  }
  const origSelected = grpClips.map(clip => ({
    id: clip.id, offset: clip.offset, in: clip.in, out: clip.out, speed: clip.speed, vtrack: clip.vtrack || 0, length: Seq.len(clip),
  }));
  const origFollowers = followers.map(clip => ({
    id: clip.id, offset: clip.offset, in: clip.in, out: clip.out, speed: clip.speed, vtrack: clip.vtrack || 0, length: Seq.len(clip),
  }));
  const baseSnaps = snapTargets(new Set());
  const snapsNormal = [...baseSnaps, ...Seq.snapEdges(grpClips.map(item => item.id))];
  const snapsRipple = [...baseSnaps, ...Seq.snapEdges(allClips.map(item => item.id))];

  drag = {
    mode: 'clip-move',
    clip: c,
    clipEl: clipElById.get(c.id) || clipEl,
    grpClips,
    followers,
    grpById,
    clipElById,
    audioElById,
    origSelected,
    origFollowers,
    rippleMinDelta,
    rippleMaxDelta,
    rippleActive: Boolean(State.clipRippleMove) !== Boolean(isShift),
    shiftKey: isShift,
    shiftRangeOnClick,
    toggleOnClickRelease,
    selectOnPlainClickRelease,
    startX: e.clientX,
    startY: e.clientY,
    startScroll: tlScroll.scrollLeft,
    os: c.offset,
    ov: c.vtrack || 0,
    snapsNormal,
    snapsRipple,
    snaps: snapsNormal,
    gesture: beginRendererGesture('clip-move', {
      targets: allClips.map(clip => ({ target: clip, fields: ['offset', 'vtrack'] })),
      context: {
        startPoint: { x: e.clientX, y: e.clientY },
        modifiers: { alt: e.altKey, ctrl: isCtrl, shift: isShift },
      },
    }),
  };
  e.preventDefault();
}

tlScroll?.addEventListener?.('mousedown',e=>{
  if(e.button!==0)return;
  if(drag) cancelTimelineDrag();
  hideCtx();
  /* 影片序列區塊：拖曳=移動 offset（支援多選與波紋移動）、拖左右邊緣=修剪 in/out */
  const clipEl=e.target.closest('.clip-block');
  if(clipEl){
    const c=Seq.byId(clipEl.dataset.clipId); if(!c)return;
    startVideoClipPointerDown(e, c, clipEl);
    return;
  }
  const overlap=e.target.closest('.cue-overlap');
  let block=e.target.closest('.cue-block');
  
  if(overlap){
    const id1 = overlap.dataset.id1;
    const id2 = overlap.dataset.id2;
    const idx1 = State.cues.findIndex(c=>c.id===id1);
    const idx2 = State.cues.findIndex(c=>c.id===id2);
    const bottomId = idx1 < idx2 ? id1 : id2;
    const topId = idx1 < idx2 ? id2 : id1;
    
    let targetId = bottomId;
    if(State.selectedId === bottomId) targetId = topId;
    else if(State.selectedId === topId) targetId = bottomId;
    
    block = tlTracks.querySelector(`.cue-block[data-id="${targetId}"]`);
  }

  const rect=tlLayer.getBoundingClientRect();
  const x=e.clientX-rect.left, y=e.clientY-rect.top;
  if(block){
    const c=State.cues.find(z=>z.id===block.dataset.id); if(!c)return;
    if(State.tracks[c.track||0]?.locked){ beginLockedMediaScrub(e); return; }
    if(e.detail>=2 && !e.shiftKey){ selectCue(c.id); emit('cue:openEdit', c); e.preventDefault(); return; }
    const mode = e.target.classList.contains('edge')? (e.target.classList.contains('l')?'l':'r') : 'move';
    const isCtrl = e.ctrlKey||e.metaKey;
    const isPlainClick = !isCtrl && !e.shiftKey && !e.altKey;
    // 第一次拖曳前的儲存守衛（同步，不 await，避免拖曳殘留問題）。選取本身
    // 不會修改專案，所以要先反映；否則第一次點擊只會開提示，看起來像沒點中。
    if(!isProjectGuardDone()){
      if(isPlainClick) selectCue(c.id);
      ensureProjectSaved(); e.preventDefault(); return;
    }
    if(e.shiftKey && State.selectedId){
      // 同軌道範圍多選
      const tk=c.track||0;
      const anchor=State.cues.find(z=>z.id===State.selectedId);
      if(anchor&&(anchor.track||0)===tk){
        const list=State.cues.filter(z=>(z.track||0)===tk);
        const ai=list.findIndex(z=>z.id===State.selectedId), bi=list.findIndex(z=>z.id===c.id);
        if(ai>=0&&bi>=0){
          const lo=Math.min(ai,bi), hi=Math.max(ai,bi);
          // primary 明確保留錨點（範圍多選不換主選取）
          setSelection({ kind:'sub', ids:list.slice(lo,hi+1).map(z=>z.id), primary:State.selectedId });
          State.activeEdge='start';
          refreshSelectionUI();
          e.preventDefault(); return;
        }
      }
      // 不同軌道：保持現有選取不變
      e.preventDefault(); return;
    }
    // Ctrl/Cmd 已有複製行為；Alt 拖曳字幕區塊也複製，但不影響邊緣修剪。
    const isCopyDrag = mode==='move' && (e.altKey||isCtrl);
    // 已選中的字幕要等 mouseup 才判定是點擊或拖曳：多選時點擊會收斂成
    // 單選；已是單選時也要重新揭示列表列，避免使用者捲走後再點時間軸卻
    // 看不到該句。拖曳、修剪與修飾鍵操作都不走這條。
    const selectOnPlainClickRelease = mode==='move' && isPlainClick && isSel(c.id);
    if(isCtrl && mode!=='move'){ selectCue(c.id,{additive:true}); if(!isSel(c.id)){ e.preventDefault(); return; } }
    else if(!isCtrl && !isSel(c.id)) selectCue(c.id);
    const grpIds = (mode==='move' && isSel(c.id) && State.selectedIds.length>1) ? State.selectedIds : [c.id];
    const exSet=new Set(grpIds);
    let grpCues = [c];
    if (grpIds.length > 1) {
      const selected = new Map();
      for (const cue of State.cues) {
        if (exSet.has(cue.id)) selected.set(cue.id, cue);
      }
      grpCues = grpIds.map(id => selected.get(id)).filter(Boolean);
    }
    if(grpCues.some(cc => State.tracks[cc.track || 0]?.locked)){
      // 群組中包含鎖定軌道：僅允許選取，不允許拖曳移動
      e.preventDefault(); return;
    }
    const groupBounds = grpCues.length > 1 ? groupCueNeighborBounds(grpCues, exSet) : null;
    const visible = groupBounds ? new Map(Array.from(tlTracks.querySelectorAll('.cue-block'), el => [el.dataset.id, el])) : null;
    const grp = grpCues.map(cue => {
      const track = cue.track || 0;
      const bounds = groupBounds?.get(cue) || cueNeighborBounds(cue.start, cue.end, track, exSet);
      return { c:cue, el:visible ? visible.get(cue.id) : block, os:cue.start, oe:cue.end, ot:track,
        ...bounds, origStyle:cue.style ? {...cue.style} : undefined };
    });
    const selectionBefore={ids:[...State.selectedIds],primary:State.selectedId,activeEdge:State.activeEdge};
    const gesture=beginRendererGesture(mode,{
      targets:grp.map(item=>({target:item.c,fields:['start','end','track','style']})),
      context:{isCopyDrag,startPoint:{x:e.clientX,y:e.clientY},modifiers:{alt:e.altKey,ctrl:isCtrl,shift:e.shiftKey}},
    });
    // renderSubRow is part of the drag preview.  Cancellation must refresh the
    // same rows after model rollback, otherwise their TC/duration stays stale.
    const previewRowIds=grp.map(item=>item.c.id);
    gesture.addCancelEffect(()=>previewRowIds.forEach(renderSubRow));
    drag={c,mode,startX:e.clientX,startY:e.clientY,startScroll:tlScroll.scrollLeft,os:c.start,oe:c.end,ot:c.track||0,grp,
      snaps:snapTargets(exSet), isCtrl,isCopyDrag,selectOnPlainClickRelease,selectionBefore,
      gesture};
    tlTracks.querySelectorAll('.cue-overlap').forEach(el=>el.style.display='none'); // P3：拖曳開始隱藏重疊一次（拖曳期間不重建），免每 frame 全掃
    e.preventDefault(); return;
  }
  if(y<=RULER_H){ // 時間尺：拖曳移動播放點
    // 備註標記點擊偵測（時間尺範圍內 ±9px，依同時間點錯開位置精準命中該類別三角）
    if(State.notes.length){
      const hitNote=findRulerNoteHit(x);
      if(hitNote){
        const now=performance.now();
        if(_noteClickState&&_noteClickState.id===hitNote.id&&now-_noteClickState.t<400){
          emit('note:openInPanel', hitNote); _noteClickState=null;
        } else {
          _noteClickState={id:hitNote.id,t:now};
          emit('note:selectInPanel', hitNote);
        }
        requestPointerSeek(hitNote.time); updatePlayhead(); emit('render:videoSub'); emit('playhead:ensure');
        e.preventDefault(); return;
      }
    }
    if(State.sceneCutGuides){
      const cutTimes=getActiveTimelineSceneCutTimes();
      const hitCut=cutTimes.find(ct=>Math.abs(timeToX(ct)-x)<=6);
      if(hitCut!=null){
        requestPointerSeek(hitCut); updatePlayhead(); emit('render:videoSub'); emit('playhead:ensure');
        e.preventDefault(); return;
      }
    }
    const snaps = snapTargets(new Set());
    const currentThr = e.altKey ? 0 : 8/State.pxPerSec;
    const t = xToTime(x);
    const sn = snapVal(t, snaps, currentThr);
    requestPointerSeek(sn !== t ? sn : snapFrame(t)); updatePlayhead(); emit('render:videoSub');
    drag={mode:'scrub', snaps, gesture:beginRendererGesture('scrub',{context:{
      modifiers:{alt:e.altKey,ctrl:e.ctrlKey||e.metaKey,shift:e.shiftKey},
    }})}; e.preventDefault(); return;
  }
  const vH = vtracksHeight();
  const startArea = y < RULER_H + vH ? 'video' : (y < tracksTop() ? 'audio' : 'sub');
  drag={mode:'rubber',startArea,startX:e.clientX,startY:e.clientY,startScroll:tlScroll.scrollLeft,x0:x,y0:y,additive:e.ctrlKey||e.metaKey,
    gesture:beginRendererGesture('rubber',{context:{startPoint:{x:e.clientX,y:e.clientY},modifiers:{ctrl:e.ctrlKey||e.metaKey}}})};
  e.preventDefault();
});
let _autoScrollId = null;

function stopTimelineAutoScroll(){
  if(_autoScrollId) { cancelAnimationFrame(_autoScrollId); _autoScrollId = null; }
}

/* blur / pointercancel has no mouseup.  Preview edits must never escape that
   lifecycle: restore the captured fields, remove copy-drag clones, and redraw
   without recording history. */
function cancelTimelineDrag(){
  if(!drag) return;
  const pending=drag;
  try{
    pending.gesture?.cancel(pending);
  }finally{
    drag=null;
  }
}

const _handleDragUpdate = (e) => {
  if(!drag)return;
  const rect=tlLayer.getBoundingClientRect();
  const currentThr = drag.gesture.intent.modifiers.alt ? 0 : 8 / State.pxPerSec;
  const frameStep = 1 / getExactFps(State.fps || 24);
  if(drag.mode==='scrub'){
    drag.gesture.preview(()=>{
      const t = xToTime(e.clientX-rect.left);
      const sn = snapVal(t, drag.snaps, currentThr);
      requestPointerSeek(sn !== t ? sn : snapFrame(t));
      updatePlayhead(); emit('render:videoSub');
      updateSnapGuide(null);
    });
    return;
  }
  // scrub 已在上方返回；rubber、字幕、影片與音訊都由同一門檻開始 preview lifecycle。
  if (!drag.gesture.hasMoved()) {
    drag.gesture.acceptSample({x:e.clientX,y:e.clientY},()=>{
      if (!(drag.isCopyDrag && drag.mode === 'move' && drag.grp)) return;
        // Clone cues
        const newIds = [];
        const copied = new Set();
        drag.grp.forEach(it => {
           const cloned = { ...it.c, id: newId(), style: it.c.style ? JSON.parse(JSON.stringify(it.c.style)) : undefined };
           State.cues.push(cloned);
           drag.gesture.addPreviewTarget(cloned,[],{added:true});
           copied.add(cloned);
           newIds.push(cloned.id);
           it.c = cloned;
        });
        const before=drag.selectionBefore;
        drag.gesture.addRollback(()=>{
          const ownsSelection=State.activeTrackKind==='sub' && State.selectedIds.length===newIds.length
            && newIds.every(id=>State.selectedIds.includes(id));
          State.cues=State.cues.filter(cue=>!copied.has(cue));
          if(ownsSelection){
            setSelection({kind:'sub',ids:before.ids,primary:before.primary});
            State.activeEdge=before.activeEdge;
          }else pruneSelection();
        });
        setSelection({ kind:'sub', ids:newIds });
        State.activeEdge = 'start';
        // Re-render blocks so drag can update their DOM elements
        drawTimeline();
        drag.grp.forEach(it => {
           it.el = tlTracks.querySelector(`.cue-block[data-id="${it.c.id}"]`);
        });
      refreshSelectionUI();
    });
  }
  if(drag.gesture.kind==='rubber'){
    drag.gesture.preview(()=>{
      const currentX0 = drag.x0 - (tlScroll.scrollLeft - drag.startScroll);
      const x1=clamp(e.clientX-rect.left,0,viewportW()), y1=clamp(e.clientY-rect.top,0,tlLayer.clientHeight);
      const rb=$('tlRubber'); rb.style.display='block';
      rb.style.left=Math.min(currentX0,x1)+'px'; rb.style.top=Math.min(drag.y0,y1)+'px';
      rb.style.width=Math.abs(x1-currentX0)+'px'; rb.style.height=Math.abs(y1-drag.y0)+'px';
    });
    return;
  }
  if(!drag.gesture.hasMoved()) return; // 未超過門檻：單擊不應移動/縮放字幕
  drag.gesture.preview(()=>{
  let dt=(e.clientX-drag.startX + (tlScroll.scrollLeft - drag.startScroll))/State.pxPerSec;
  /* ---- 影片序列區塊拖曳 ---- */
  if(drag.gesture.kind==='clip'){
    if(drag.mode==='clip-move'){
      const shiftNow = typeof e.shiftKey === 'boolean' ? e.shiftKey : !!drag.shiftKey;
      drag.shiftKey = shiftNow;
      const ripple = Boolean(State.clipRippleMove) !== Boolean(shiftNow);
      drag.rippleActive = ripple;
      const targetTrackDelta = clipTrackFromY(e.clientY) - drag.ov;
      const plan = planClipGroupGesturePreview({
        selected: drag.origSelected,
        followers: drag.origFollowers,
        deltaTime: dt,
        targetTrackDelta,
        videoTrackCount: vtrackCount(),
        lockedTracks: State.videoTracks.map(t => !!t?.locked),
        ripple,
        rippleMinDelta: drag.rippleMinDelta,
        rippleMaxDelta: drag.rippleMaxDelta,
        snaps: ripple ? drag.snapsRipple : drag.snapsNormal,
        snapThreshold: currentThr,
        snapFrame,
        frameStep,
      });
      updateSnapGuide(plan.snapTarget);
      for(const item of plan.items){
        const clip = drag.grpById.get(item.id);
        if(!clip) continue;
        clip.offset = item.offset;
        clip.vtrack = item.vtrack;
        const x1 = timeToX(clip.offset), x2 = timeToX(Seq.clipEnd(clip));
        const w = Math.max(6, x2 - x1);
        const vEl = drag.clipElById.get(item.id);
        if(vEl){
          vEl.style.left = x1 + 'px';
          vEl.style.width = w + 'px';
          if(tlVtracks){
            const row = tlVtracks.querySelector(`.vtrack-row[data-vtrack="${clip.vtrack||0}"]`);
            if(row && vEl.parentElement !== row) row.appendChild(vEl);
          }
        }
        const aEls = drag.audioElById.get(item.id);
        if(aEls){
          for(const aEl of aEls){
            aEl.style.left = x1 + 'px';
            aEl.style.width = w + 'px';
          }
        }
      }
      drawWave();
      return;
    }
    const c=drag.clip;
    const targetTrack=clipTrackFromY(e.clientY);
    const plan=planClipGesturePreview({
      mode:drag.mode,
      original:{
        offset:drag.os,in:drag.oin,out:drag.oout,
        duration:Seq.sourceDuration(c),type:c.type,vtrack:drag.ov,speed:c.speed,reverse:c.reverse,
        fadeSourceOffset:drag.ofadeSourceOffset,fadeSourceLength:drag.ofadeSourceLength,
      },
      deltaTime:dt,
      targetTrack,
      targetTrackLocked:!!State.videoTracks[targetTrack]?.locked,
      snaps:drag.snaps,
      snapThreshold:currentThr,
      snapFrame,
      frameStep,
      leftLimit:drag.leftLim,
      rightLimit:drag.rightLim,
    });
    c.offset=plan.offset;
    c.in=plan.in;
    c.out=plan.out;
    c.vtrack=plan.vtrack;
    if(plan.fadeSourceLength!=null){ c.fadeSourceOffset=plan.fadeSourceOffset; c.fadeSourceLength=plan.fadeSourceLength; }
    updateSnapGuide(plan.snapTarget);
    const x1=timeToX(c.offset), x2=timeToX(Seq.clipEnd(c));
    drag.clipEl.style.left=x1+'px'; drag.clipEl.style.width=Math.max(6,x2-x1)+'px';
    drawWave();
    return;
  }
  /* ---- 外部音訊素材拖曳 ----
     拖曳中只更新 DOM 預覽，放開時才寫回 Media；這樣不會每一個 mousemove 都重建
     AudioNode / cache，也避免波形在拖曳期間閃爍。 */
  if(drag.gesture.kind==='audio'){
    const plan=planAudioGesturePreview({
      mode:drag.mode,
      original:{offset:drag.os,in:drag.oin,out:drag.oout,duration:drag.duration,speed:drag.speed,reverse:drag.reverse},
      deltaTime:dt,
      snaps:drag.snaps,
      snapThreshold:currentThr,
      snapFrame,
      frameStep,
    });
    drag.preview={offset:plan.offset,in:plan.in,out:plan.out};
    updateSnapGuide(plan.snapTarget);
    const x1=timeToX(plan.offset), x2=timeToX(plan.offset+Math.max(0,plan.out-plan.in)/drag.speed);
    drag.audioEl.style.left=x1+'px';
    drag.audioEl.style.width=Math.max(6,x2-x1)+'px';
    drag.audioEl.classList.add('dragging');
    return;
  }
  const cuePlan=planCueGesturePreview({
    mode:drag.mode,
    originals:drag.grp.map(item=>({
      start:item.os,end:item.oe,track:item.ot,
      prevEnd:item.prevEnd,nextStart:item.nextStart,
    })),
    deltaTime:dt,
    targetTrackDelta:trackFromY(e.clientY)-drag.ot,
    trackCount:State.trackCount,
    lockedTracks:State.tracks.map(track=>!!track?.locked),
    overwriteMode:State.overwriteMode,
    snaps:drag.snaps,
    snapThreshold:currentThr,
    snapFrame,
    frameStep,
  });
  updateSnapGuide(cuePlan.snapTarget);
  drag.grp.forEach((item,index)=>{
    const next=cuePlan.items[index];
    if(!next)return;
    item.c.start=next.start;
    item.c.end=next.end;
    item.c.track=next.track;
    if(next.track!==item.ot){
      const oldEffStyle=effStyle({style:item.origStyle},State.tracks[item.ot]);
      const stylePlan=planCueStyleAssignment({
        cue:{style:item.origStyle},
        targetTrack:State.tracks[next.track],
        desiredStyle:oldEffStyle,
      });
      item.c.style=stylePlan.style;
    }else{
      item.c.style=item.origStyle;
    }
  });
  // 手勢預覽直接改動 cue 時間且尚未 emit 重繪事件，播放中的作用字幕須立刻更新。
  subtitlePreviewIndex.invalidate();
  
  // P3：拖曳期間只更新樣式，用 mousedown 快取的 element 參照（免每 frame 字串選擇器、免全掃 overlap）
  const rows = tlTracks.querySelectorAll('.tl-track');
  for (const it of drag.grp) {
    const el = it.el;
    if (el) {
      const x1 = timeToX(it.c.start);
      const x2 = timeToX(it.c.end);
      el.style.left = x1 + 'px';
      el.style.width = Math.max(2, x2 - x1) + 'px';
      const targetRow = rows[Math.min(it.c.track || 0, rows.length - 1)];
      if (targetRow && el.parentElement !== targetRow) {
        targetRow.appendChild(el);
      }
    }
  }
  if(drag.c) renderSubRow(drag.c.id);
  });
};

function updateSnapGuide(snTime = null) {
  const sg = document.getElementById('tlSnapGuide');
  if(!sg) return;
  if(snTime !== null) {
    sg.style.display = 'block';
    sg.style.left = timeToX(snTime) + 'px';
  } else {
    sg.style.display = 'none';
  }
}

tlLayer?.addEventListener?.('mousemove', e => {
  if (drag) {
    hideSceneCutHoverPreview();
    return; // dragging handles its own snap guide
  }
  const rect = tlLayer.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const vH = vtracksHeight();
  const hoveredCut = !window._ctxOpen
    ? findHoveredTimelineSceneCut({
        x,
        y,
        rulerHeight: RULER_H,
        vtracksHeight: vH,
        isOnTrimEdge: Boolean(e.target?.closest?.('.edge')),
        timeToX,
      })
    : null;
  if (hoveredCut != null) {
    updateSnapGuide(hoveredCut);
    updateSceneCutHoverPreview({
      cutTime: hoveredCut,
      cutClientX: rect.left + timeToX(hoveredCut),
      anchorTopClientY: rect.top + RULER_H + vH,
      minTopClientY: rect.top + RULER_H,
      scrollRect: tlScroll?.getBoundingClientRect?.() || null,
    });
    return;
  }
  hideSceneCutHoverPreview();
  const t = xToTime(x);
  const currentThr = e.altKey ? 0 : 8 / State.pxPerSec;
  const snaps = snapTargets(new Set());
  const sn = snapVal(t, snaps, currentThr);
  if (sn !== t) updateSnapGuide(sn);
  else updateSnapGuide(null);
});
tlLayer?.addEventListener?.('mouseleave', () => {
  hideSceneCutHoverPreview();
  if (!drag) updateSnapGuide(null);
});

if (typeof window !== 'undefined') {
window.addEventListener('mousemove',e=>{
  if(!drag)return;
  drag.lastEvent = e;
  drag.lastClientX = e.clientX;
  _handleDragUpdate(e);
  if(!drag?.gesture.isActive()){ drag=null; return; }
  if(!_autoScrollId) {
    const _autoScroll = () => {
      if(!drag) { _autoScrollId = null; return; }
      const r = tlScroll.getBoundingClientRect();
      const cx = drag.lastClientX;
      let dx = 0;
      if (cx < r.left + 60) dx = -Math.min(80, Math.max(20, (r.left + 60 - cx)));
      else if (cx > r.right - 60) dx = Math.min(80, Math.max(20, (cx - (r.right - 60))));
      if (dx !== 0) {
        tlScroll.scrollLeft += dx;
        if(drag.lastEvent) _handleDragUpdate(drag.lastEvent);
      }
      _autoScrollId = requestAnimationFrame(_autoScroll);
    };
    _autoScrollId = requestAnimationFrame(_autoScroll);
  }
});

// 只有已接受的時間變更消耗 I 的暫存終點；preview／取消仍保留原收尾資格。
function clearDraggedProvisionalEnds(pending){
  for(const {c,os,oe} of pending.grp){
    if(pending.isCopyDrag || c.start!==os || c.end!==oe) delete c._tempEnd;
  }
}

function confirmSubtitleDragRemoval(pending){
  if(pending.gesture.kind!=='cue'||!pending.gesture.hasMoved()) return false;
  const added=new Set(pending.isCopyDrag?pending.grp.map(item=>item.c):[]);
  const removed=planContainedCueRemovals(pending.grp.map(item=>item.c)).filter(cue=>!added.has(cue));
  if(!removed.length) return false;
  const fields=['start','end','track','style'];
  const patches=pending.grp.map(({c})=>({cue:c,values:new Map(fields.map(field=>[field,
    {present:Object.hasOwn(c,field),value:structuredClone(c[field])}]))}));
  const selection={ids:[...State.selectedIds],primary:State.selectedId,activeEdge:State.activeEdge};
  const label=pending.isCopyDrag?'複製字幕':pending.mode==='move'
    ?(pending.grp.length>1?`移動字幕 (${pending.grp.length}句)`:'移動字幕'+cueSuffix(pending.c))
    :'調整字幕時間'+cueSuffix(pending.c);
  // The completed pointer preview is a proposal. Restore it before showing the
  // count, so cancellation and background History see the original document.
  drag=null;
  pending.gesture.cancel(pending);
  requestSubtitleRemoval({targets:removed,title:'拖曳會覆蓋字幕',
    detail:'這次拖曳會完整覆蓋並移除其他字幕。',confirmLabel:'確認套用',commit:()=>{
      for(const {cue,values} of patches){
        for(const [field,{present,value}] of values){
          if(present) cue[field]=structuredClone(value);else delete cue[field];
        }
        if(added.has(cue)) State.cues.push(cue);
      }
      clearDraggedProvisionalEnds(pending);
      setSelection({kind:'sub',ids:selection.ids,primary:selection.primary});State.activeEdge=selection.activeEdge;
      sweepContainedCues(patches.map(patch=>patch.cue));
      sortCues();emit('render:all');recordHistory(label);
    }});
  return true;
}

window.addEventListener('mouseup',e=>{
  if(!drag)return;
  const pending=drag;
  try{
  pending.gesture.commit(()=>{
  updateSnapGuide(null);
  stopTimelineAutoScroll();
  if(drag.gesture.kind==='rubber'){
    $('tlRubber').style.display='none';
    const rect=tlLayer.getBoundingClientRect();
    if(drag.gesture.hasMoved()){
      const currentX0 = drag.x0 - (tlScroll.scrollLeft - drag.startScroll);
      const x1=clamp(e.clientX-rect.left,0,viewportW()), y1=e.clientY-rect.top;
      const ta=xToTime(Math.min(currentX0,x1)), tb=xToTime(Math.max(currentX0,x1));
      const yMin=Math.min(drag.y0,y1), yMax=Math.max(drag.y0,y1);
      if(drag.startArea==='video' || drag.startArea==='audio'){
        const hitSet = new Set();
        const vH = vtracksHeight();
        if(vH > 0 && yMax >= RULER_H && yMin <= RULER_H + vH){
          const N = vtrackCount();
          for(let v=0; v<N; v++){
            if(State.videoTracks[v]?.locked) continue;
            const top = RULER_H + vtrackTop(v);
            const bot = top + vtrackH(v);
            if(yMax >= top && yMin <= bot){
              for(const c of State.clips){
                if((c.vtrack||0)===v && !c.locked && Seq.clipEnd(c)>=ta && c.offset<=tb) hitSet.add(c.id);
              }
            }
          }
        }
        const aTop = RULER_H + vH;
        const aBot = tracksTop();
        if(tlAtracks && aBot > aTop && yMax >= aTop && yMin <= aBot){
          const rbLeft = rect.left + Math.min(currentX0, x1);
          const rbRight = rect.left + Math.max(currentX0, x1);
          const rbTop = rect.top + yMin;
          const rbBot = rect.top + yMax;
          for(const el of tlAtracks.querySelectorAll('.audio-clip-block:not(.external-audio-block)')){
            const br = el.getBoundingClientRect();
            if(br.right >= rbLeft && br.left <= rbRight && br.bottom >= rbTop && br.top <= rbBot){
              const c = Seq.byId(el.dataset.clipId);
              if(c && !c.locked && !State.videoTracks[c.vtrack||0]?.locked) hitSet.add(c.id);
            }
          }
        }
        const hitIds = [...hitSet];
        const picked = drag.additive
          ? [...new Set([...(State.selectedClipIds||[]), ...hitIds])]
          : hitIds;
        if(picked.length) selectClips(picked);
        else if(!drag.additive) clearClipSelection();
      }else{
        const sc=tracksScrollTop();
        const rowA=yToTrack(Math.max(0,yMin-tracksTop()+sc));
        const rowB=yToTrack(Math.max(0,yMax-tracksTop()+sc));
        const hit=State.cues.filter(c=>!State.tracks[c.track||0]?.locked&&c.timed!==false&&(c.track||0)>=rowA&&(c.track||0)<=rowB&&c.end>=ta&&c.start<=tb).map(c=>c.id);
        const picked = drag.additive
          ? [...State.selectedIds, ...hit.filter(id=>!State.selectedIds.includes(id))]
          : hit;
        setSelection({ kind:'sub', ids:picked });
        State.activeEdge='start';
        refreshSelectionUI();
        clearClipSelection(); // 框選字幕時取消影片段選取
      }
    }else{
      // 點時間軸空白：跳轉（Shift 時保留選取）
      if(drag.startArea==='video'){
        focusTrackKind('video', clipTrackFromY(e.clientY));
      }else if(drag.startArea==='audio'){
        focusTrackKind('audio');
      }else{
        const sc=tracksScrollTop();
        const tkIdx=yToTrack(Math.max(0,drag.y0-tracksTop()+sc));
        if(tkIdx>=0){ focusTrackKind('sub', tkIdx); } // 類別與「哪一軌」是同一條不變量，一次寫入
      }
      requestPointerSeek(xToTime(e.clientX-rect.left)); updatePlayhead(); emit('render:videoSub');
      if(!e.shiftKey){
        deselect('sub'); State.activeEdge='start';
        clearClipSelection();
        deselect('audio');
        refreshSelectionUI(); const st=$('stSel'); if(st) st.textContent='';
      }
    }
    refreshTrackGutterActive();
  }else if(drag.gesture.kind==='clip'){
    const moved=drag.gesture.hasMoved(), m=drag.mode, c=drag.clip;
    if(!moved){
      if(m==='clip-move'){
        if(drag.toggleOnClickRelease) selectClip(c.id, { additive:true });
        else if(drag.shiftRangeOnClick) selectClip(c.id, { range:true });
        else if(drag.selectOnPlainClickRelease || !isClipSel(c.id)) selectClip(c.id);
      }else{
        selectClip(c.id);
      }
      return;
    } // 未拖動＝點選該影片段（高亮，供上下鍵/Del）
    if(m==='clip-move'){
      const movedClips = drag.grpClips || [c];
      for(const clip of movedClips) Seq.commitSourceExtent(clip);
      if(!drag.rippleActive){
        Seq.resolveOverlaps(movedClips);
        Seq.compact();
      }
      Seq.sort(); Seq.recomputeDuration();
      const count = movedClips.length;
      const prefix = drag.rippleActive ? '連鎖移動影片' : '移動影片';
      recordHistory(count > 1 ? `${prefix}（${count} 段）` : `${prefix}：${c.name}`);
    }else{
      Seq.commitSourceExtent(c);
      Seq.sort(); Seq.recomputeDuration();
      recordHistory('修剪影片：'+c.name);
    }
    // 幾何變了 → 以目前播放頭重新解析映射（active clip 可能移走/縮短成間隙）
    Media.seek(Math.min(Media.displayTime(), State.duration||0));
    emit('render:videoSub'); emit('mpv:refreshSubs');
    drawTimeline();
  }else if(drag.gesture.kind==='audio'){
    const moved=drag.gesture.hasMoved(), mode=drag.mode, assetId=drag.audioAssetId, preview=drag.preview;
    try{
      if(drag.pointerId!=null&&drag.audioEl?.hasPointerCapture?.(drag.pointerId)) drag.audioEl.releasePointerCapture(drag.pointerId);
    }catch(_){}
    _ignoreAudioClickUntil=performance.now()+350;
    if(!moved){ selectExternalAudioClip(assetId); return; }
    if(mode==='audio-move'){
      runExternalAudioAction('moveExternalAudio',[assetId,preview.offset]);
    }else if(mode==='audio-l'){
      runExternalAudioAction('trimExternalAudio',[assetId,'start',preview.offset]);
    }else{
      runExternalAudioAction('trimExternalAudio',[assetId,'end',preview.offset+Math.max(0,preview.out-preview.in)/drag.speed]);
    }
  }else if(drag.mode!=='scrub'){
    const moved=drag.gesture.hasMoved(), m=drag.mode;
    if (!moved && drag.selectOnPlainClickRelease) {
      selectCue(drag.c.id);
    } else if (!moved && drag.isCtrl && m==='move') {
      selectCue(drag.c.id, {additive:true});
    } else if (moved) {
      clearDraggedProvisionalEnds(drag);
      sweepContainedCues(drag.grp.map(x=>x.c));
      sortCues(); emit('render:all');
      recordHistory(drag.isCopyDrag ? `複製字幕` : (m==='move'?(drag.grp.length>1?`移動字幕 (${drag.grp.length}句)`:'移動字幕'+cueSuffix(drag.c)):'調整字幕時間'+cueSuffix(drag.c)));
    }
  }
  },()=>!confirmSubtitleDragRemoval(pending));
  }finally{
    drag=null;
  }
});

window.addEventListener('blur',cancelTimelineDrag);
window.addEventListener('pointercancel',cancelTimelineDrag,true);
const _syncClipRippleShift = (e) => {
  if(e.key !== 'Shift' || !drag || drag.mode !== 'clip-move' || !drag.gesture?.hasMoved() || !drag.lastEvent) return;
  const nextShift = e.type === 'keydown';
  if(drag.shiftKey === nextShift) return;
  drag.shiftKey = nextShift;
  _handleDragUpdate({ clientX: drag.lastEvent.clientX, clientY: drag.lastEvent.clientY, shiftKey: nextShift });
};
window.addEventListener('keydown', _syncClipRippleShift);
window.addEventListener('keyup', _syncClipRippleShift);
}

/* 滾輪縮放（Ctrl）/ 平移 / 逐格 */
tlScroll?.addEventListener?.('wheel',e=>{
  if(e.ctrlKey||e.metaKey){
    e.preventDefault();
    const factor = Math.pow(2, -e.deltaY / 500);
    setZoom(State.pxPerSec * factor);
  } else if(e.shiftKey) {
    e.preventDefault();
    tlScroll.scrollLeft += (e.deltaY || e.deltaX);
  } else if(Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    // 原生觸控板水平滑動，讓瀏覽器自然處理平移
  } else {
    e.preventDefault();
    const frames = e.deltaY > 0 ? 1 : -1;
    nudge(frames / (State.fps || 30));
  }
},{passive:false});

/* ===== 磁吸 / 防重疊 工具（時間軸拖曳專用） ===== */

/* 這些操作和渲染共用同一份座標、縮放與重繪語意；保留在同一個時間軸引擎，
   避免 renderer ↔ mutator 相互 import 而形成循環依賴。 */
export function trackFromY(clientY){
  const rect=tlLayer.getBoundingClientRect();
  const y=clientY-rect.top-tracksTop()+tracksScrollTop();
  return yToTrack(Math.max(0,y));
}

export function addTrack(){ State.tracks.push(newTrack()); syncTrackCount(); drawTimeline(); emit('render:listTrackSel'); recordHistory('新增軌道'); }

export function removeTrack(i,expectedTrack=State.tracks[i]){
  if(!expectedTrack || State.tracks[i]!==expectedTrack) return;
  if(trackLocked(i, '刪除軌道')) return;
  const targets=State.cues.filter(c=>(c.track||0)===i),n=targets.length;
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const doRemove=()=>{
    if(!ownsWorkspace() || expectedTrack.locked) return false;
    i=State.tracks.indexOf(expectedTrack);
    if(i<0) return false;
    const current=State.cues.filter(c=>(c.track||0)===i);
    if(current.length!==targets.length || !targets.every(c=>current.includes(c))){showToast('軌道內容已變更，請重新確認刪除');return false;}
    // 刪軌也會改後續軌道的編號；先結束相交預覽，再核對使用者確認的內容。
    History.cancelPreviewsForTargets([...State.tracks.slice(i),...State.cues.filter(c=>(c.track||0)>=i)]);
    i=State.tracks.indexOf(expectedTrack);
    if(i<0 || expectedTrack.locked) return false;
    const afterCancel=State.cues.filter(c=>(c.track||0)===i);
    if(afterCancel.length!==targets.length || !targets.every(c=>afterCancel.includes(c))){showToast('軌道內容已變更，請重新確認刪除');return false;}
    State.cues=State.cues.filter(c=>(c.track||0)!==i);
    State.cues.forEach(c=>{ if((c.track||0)>i)c.track=(c.track||0)-1; });
    State.tracks.splice(i,1); syncTrackCount();
    if(State.listTrack===i)State.listTrack=-1; else if(State.listTrack>i)State.listTrack--;
    if(!State.cues.some(c=>c.id===State.selectedId)) State.activeEdge='start';
    pruneSelection();
    emit('render:listTrackSel'); emit('render:all'); drawTimeline(); recordHistory('刪除軌道');
    return true;
  };
  if(n>0){
    requestSubtitleRemoval({targets,title:`刪除軌道「${State.tracks[i].name}」`,
      detail:'刪除這條軌道時會一併移除其中的所有字幕。',commit:doRemove});
  } else { doRemove(); }
}

export function moveSelectedToTrack(target){
  const ids=State.selectedIds.length?State.selectedIds:[State.selectedId].filter(Boolean);
  if(!ids.length)return false;
  const targetTk=clamp(target,0,State.trackCount-1);
  const cues=ids.map(id=>State.cues.find(x=>x.id===id)).filter(Boolean);
  if(!moveCuesToTrack(cues,targetTk))return false;
  drawTimeline();
  return true;
}

export function moveSelectedToNewTrack(name, explicitCues=null){
  const cues=Array.isArray(explicitCues)
    ? [...new Set(explicitCues)].filter(c=>State.cues.includes(c))
    : (State.selectedIds.length?State.selectedIds:[State.selectedId].filter(Boolean))
      .map(id=>State.cues.find(x=>x.id===id)).filter(Boolean);
  if(!cues.length || cuesTrackLocked(cues,'移動字幕')) return null;
  const trackName=String(name||'').trim() || ('軌道 '+(State.tracks.length+1));
  const created=newTrack(trackName);
  State.tracks.push(created);
  syncTrackCount();
  const targetTk=State.tracks.length-1;
  if(!moveCuesToTrack(cues,targetTk)){
    State.tracks.pop();
    syncTrackCount();
    return null;
  }
  emit('render:listTrackSel');
  drawTimeline();
  return { index:targetTk, track:created, count:cues.length };
}

export function setZoom(px,centerTime){
  const c = centerTime!=null?centerTime:Media.displayTime();
  State.pxPerSec=clamp(px,0.1,4000);
  const zb = $('zoomBar'); if (zb) zb.value = clamp(State.pxPerSec, 0.1, 4000);
  layoutTimeline();
  const target=c*State.pxPerSec - viewportW()/2;
  tlScroll.scrollLeft=clamp(target,0,Math.max(0,tlTotal()*State.pxPerSec-viewportW()));
  State.viewStart=tlScroll.scrollLeft/State.pxPerSec;
  drawTimeline();
}

export function zoomFit(){
  const vw=viewportW(); if(!vw) return;
  const timed=State.cues.filter(c=>c.timed!==false&&c.end>c.start);
  let t0,t1;
  if(timed.length){
    t0=Math.min(...timed.map(c=>c.start));
    t1=Math.max(...timed.map(c=>c.end));
  } else {
    t0=0; t1=State.duration>0?State.duration:1;
  }
  const dur=t1-t0; if(dur<=0)return;
  const MIN_PPS=Math.round(80*Math.pow(1.3,3));
  const ideal=(vw-40)/dur;
  const pps=clamp(Math.max(ideal,MIN_PPS),4,800);
  const vt=Media.displayTime();
  const center=clamp(vt,t0,t1);
  setZoom(pps,center);
}

export function zoomFitVideo(){
  const vw=viewportW(); if(!vw) return;
  const dur=State.duration>0?State.duration:1;
  const pps=(vw-40)/dur;
  setZoom(pps, dur/2);
}



export function doAddTrack() {
  addTrack();
}

export function zoomIn() {
  setZoom(State.pxPerSec * 1.3);
}

export function zoomOut() {
  setZoom(State.pxPerSec * 0.77);
}

export function toggleZoomFit() {
  if (window._lastZoomMode === 'fit') { zoomFitVideo(); window._lastZoomMode = 'video'; }
  else { zoomFit(); window._lastZoomMode = 'fit'; }
}

export function toggleVideoTracks() {
  State.vtracksCollapsed = !State.vtracksCollapsed;
  const btn = document.getElementById('btnToggleVtracks');
  if (btn) btn.style.opacity = State.vtracksCollapsed ? '0.4' : '1';
  drawTimeline();
}

export function toggleAllVisibility() {
  const buses = State.audioProject?.buses || [];
  const anyVis = State.tracks.some(t => t.visible !== false) || State.videoTracks.some(t => t.visible !== false) || buses.some(t => t.visible !== false);
  State.tracks.forEach(t => t.visible = !anyVis);
  State.videoTracks.forEach(t => t.visible = !anyVis);
  buses.forEach(t => t.visible = !anyVis);
  recordHistory(anyVis ? '隱藏全部軌道' : '顯示全部軌道');
  drawTimeline(); emit('render:videoSub'); refreshMpvSubs();
}

export function toggleAllLock() {
  const buses = State.audioProject?.buses || [];
  const extAudio = Media.externalAudioSources || [];
  const anyUnlocked = State.tracks.some(t => !t.locked) || State.videoTracks.some(t => !t.locked) || buses.some(t => !t.locked) || State.clips.some(c => !c.locked) || extAudio.some(a => !a.locked);
  State.tracks.forEach(t => t.locked = anyUnlocked);
  State.videoTracks.forEach(t => t.locked = anyUnlocked);
  buses.forEach(t => t.locked = anyUnlocked);
  State.clips.forEach(c => c.locked = anyUnlocked);
  extAudio.forEach(a => Media.setExternalAudioLocked(a.id,anyUnlocked));
  recordHistory(anyUnlocked ? '鎖定全部軌道' : '解鎖全部軌道');
  if (anyUnlocked) { clearSelection(); const el = document.getElementById('stSel'); if (el) el.textContent = ''; }
  drawTimeline();
  emit('render:checkPanel');
}

export function paintClipBlocks(container, displayList) {
  if (!container) return;
  container.innerHTML = '';
  
  const rowByV = [];
  for (const rowConfig of (displayList.rows || [])) {
    const row = document.createElement('div');
    row.className = 'vtrack-row' + (rowConfig.visible ? '' : ' hidden-tk');
    row.style.top = rowConfig.top + 'px';
    row.style.height = rowConfig.height + 'px';
    row.dataset.vtrack = rowConfig.vtrack;
    container.appendChild(row);
    rowByV[rowConfig.vtrack] = row;
  }

  for (const c of (displayList.clips || [])) {
    const row = rowByV[c.vtrack] || rowByV[0];
    if (!row) continue;
    const el = document.createElement('div');
    let cls = 'clip-block';
    if (c.active) cls += ' active';
    if (c.selected) cls += ' selected';
    if (c.locked) cls += ' locked';
    el.className = cls;
    el.style.left = c.x + 'px';
    el.style.width = Math.max(6, c.w) + 'px';
    el.dataset.clipId = c.id;
    el.dataset.vtrack = c.vtrack;
    
    try {
      const icon = c.frozen ? '🧊' : c.isImg ? '🖼️' : '🎬';
      const trimmedMarker = c.trimmed ? ' ✂' : '';
      const fadeMarker = c.hasFade ? ' ⌁' : '';
      const fxMarker = c.audioNormalizing ? ' ⏳' : (c.hasAudioLimiter ? ' 🎚' : '');
      const effects = [];
      const rate = Number.isFinite(Number(c.speed)) && Number(c.speed) > 0 ? Number(c.speed) : 1;
      if (!c.isImg && rate !== 1) effects.push({
        kind: 'speed', value: `${+rate.toFixed(3)}×`, title: `速度：${+(rate * 100).toFixed(3)}%（${+rate.toFixed(3)} 倍速）`,
        path: 'M4 17a8 8 0 1 1 16 0M12 13l4-4M4 17h16',
      });
      if (!c.isImg && c.reverse) effects.push({
        kind: 'reverse', value: '反轉', title: '反轉影片',
        path: 'm11 6-7 6 7 6V6Zm9 0-7 6 7 6V6Z',
      });
      let effectMarkers = '';
      if (effects.length) {
        el.classList.add('has-playback-effects');
        // 標記不接收 pointer；由區塊提供簡短 tooltip，修剪邊緣與拖曳保持原事件目標。
        el.title = effects.map(effect => effect.title).join('；');
        effectMarkers = `<div class="clip-effect-badges${c.w < 72 ? ' compact' : ''}">${effects.map(effect =>
          `<span class="clip-effect-badge ${effect.kind}" data-clip-effect="${effect.kind}" role="img" aria-label="${escapeHTML(effect.title)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${effect.path}"/></svg><span class="clip-effect-value">${effect.value}</span></span>`
        ).join('')}</div>`;
      }
      const cutMarks = Array.isArray(c.sceneCutOffsetsPx) && c.sceneCutOffsetsPx.length
        ? `<div class="clip-scene-cuts" aria-hidden="true">${c.sceneCutOffsetsPx.map(px => `<span class="clip-scene-cut-line" style="left:${px}px"></span>`).join('')}</div>`
        : '';
      el.innerHTML = `<div class="edge l"></div>${cutMarks}<div class="clip-label">${icon} ${c.escapedName}${trimmedMarker}${fadeMarker}${fxMarker}</div>${effectMarkers}<div class="edge r"></div>`;
      row.appendChild(el);
    } catch(err) {
      console.error('renderClipBlocks error on clip', c, err);
      el.innerHTML = `<div class="edge l"></div><div class="clip-label">⚠️ ERROR</div><div class="edge r"></div>`;
      row.appendChild(el);
    }
  }
}

export function paintSubtitleBlocks(trackRows, displayList) {
  for (const row of trackRows) {
    row.querySelectorAll('.cue-block, .cue-overlap').forEach(e => e.remove());
  }

  for (const c of (displayList.cues || [])) {
    const row = trackRows[Math.min(c.track, trackRows.length - 1)];
    if (!row) continue;
    const el = document.createElement('div');
    let cls = 'cue-block';
    if (c.selected) cls += ' sel';
    if (c.selectedMulti) cls += ' multi';
    if (c.primary) cls += ' primary';
    el.className = cls;
    el.style.left = c.x + 'px';
    el.style.width = Math.max(2, c.w) + 'px';
    el.dataset.id = c.id;
    const styleMarker = c.hasStyle ? '<span title="此句有樣式覆蓋">✱ </span>' : '';
    const displayIndex = c.isLast ? `${c.cueIndex} ＃` : c.cueIndex;
    const idxHtml = c.cueIndex ? `<div style="padding:0 8px 0 12px;font-size:12px;font-weight:600;color:inherit;pointer-events:none;display:flex;align-items:center;">${displayIndex}</div>` : '';
    el.innerHTML = '<div class="edge l"></div><div style="flex:1;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;line-height:1.2;pointer-events:none;padding:0 6px;">' + styleMarker + c.htmlText + '</div>' + idxHtml + '<div class="edge r"></div>';
    row.appendChild(el);
  }

  for (const ov of (displayList.overlaps || [])) {
    const row = trackRows[Math.min(ov.track, trackRows.length - 1)];
    if (!row) continue;
    const el = document.createElement('div');
    el.className = 'cue-overlap';
    el.style.left = ov.x + 'px';
    el.style.width = Math.max(2, ov.w) + 'px';
    el.dataset.id1 = ov.id1;
    el.dataset.id2 = ov.id2;
    row.appendChild(el);
  }
}

export function paintClipWave(ctx, displayList) {
  const { Hpx, cvw, res, n, pk, dpr, timeToXMap, hasLimiter } = displayList;
  const gain = Number.isFinite(displayList.gain) && displayList.gain > 0 ? displayList.gain : 1;
  
  ctx.save();
  ctx.scale(dpr, dpr);
  const mid = Hpx / 2;
  const amp = Hpx * 1.2 * gain;
  
  ctx.strokeStyle = hasLimiter ? 'rgba(165,180,252,0.95)' : 'rgba(190,230,255,.5)';
  ctx.lineWidth = hasLimiter ? 1.2 : 1;
  ctx.beginPath();
  
  for (let cx = 0; cx < cvw; cx++) {
    const t1 = timeToXMap[cx];
    if(!Number.isFinite(t1) || n<=0) continue;
    const t2 = Number.isFinite(timeToXMap[cx + 1]) ? timeToXMap[cx + 1] : t1;
    const first=Math.floor(Math.min(t1,t2)*res),last=Math.floor(Math.max(t1,t2)*res);
    if(last<0 || first>=n) continue;
    const b=Math.max(0,first),b2=Math.min(n-1,last);
    let mn = pk[b * 2];
    let mx = pk[b * 2 + 1];

    for (let k = b + 1; k <= b2; k++) {
      if (pk[k * 2] < mn) mn = pk[k * 2];
      if (pk[k * 2 + 1] > mx) mx = pk[k * 2 + 1];
    }
    
    ctx.moveTo(cx + 0.5, mid - mx * amp);
    ctx.lineTo(cx + 0.5, mid - mn * amp);
  }
  
  ctx.stroke();
  ctx.restore();
}

export { RULER_H, ROW_H, tracksTop, tracksScrollTop, viewportW, 
  layoutTimeline, drawTimeline, drawRuler, niceStep, fmtTick, drawWave, renderTrackRows, renderCueBlocks,
  updatePlayhead,
  refreshTrackGutterActive,
  renderClipBlocks };
