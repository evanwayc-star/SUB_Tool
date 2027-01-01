/* ==============================================================================
   SUB Tool — 右鍵選單與互動對話框 ("src/menus.js")
   ============================================================================== */
import { $, tlScroll, tlLayer } from './dom.js';
import { escapeHTML } from './util.js';
import { State, isSel, setSelection, deselect, IS_DESKTOP } from './state.js';
import { Media, Wave } from './media.js';
import { selectCue, refreshSelectionUI, filteredSubtitleCues, enterSwapMode, deleteSelected } from './subtitles.js';
import { addCue, addCueRelative, clearSelectedCuesTime, shiftTextsDown, shiftTextsUp, swapAdjacentCues, mergeAdjacentCues, mergeSelectedCues, copyCues, pasteCues } from './subtitle-model.js';
import {
  moveSelectedToTrack,
  moveSelectedToNewTrack,
  trackFromY,
  tracksTop,
  RULER_H,
  drawTimeline,
  selectExternalAudioClip,
  hideTimelineAudioLane,
  restoreHiddenAudioLanes,
  hiddenAudioLaneSummary,
} from './timeline-renderer.js';
import { xToTime } from './timeline-interaction-engine.js';
import { selectClip, fitClipToStage, crossfadeWithPrev, captureClipEdit, setClipDuration, setClipSpeed, clipFreezeTarget, setClipFreeze, setClipFade, resetClipTrim } from './clip-model.js';
import { Seq } from './sequence.js';
import { showToast, promptModal, openModal, closeModal } from './ui.js';
import { secToEncore, getExactFps } from './time.js';
import { parseTimecodeInput, setupTimecodeInput } from './tcparse.js';
import { History, recordHistory } from './history.js';
import { Project } from './project.js';
import { addNotesFromCues } from './notes.js';
import { NOTE_CATEGORIES } from './note-categories.js';
import { requestSubtitleRemoval } from './subtitle-removal-guard.js';
import { beginGeometryEdit } from './timeline-edit-transaction.js';
import { emit, on } from './events.js';
import { AudioRouting } from './audio-routing.js';
import { setManualPlaybackSpeed } from './keyboard.js';
import { splitMenuLabel } from './menu-label.js';
import { menuLabel } from './ui-icons.js';
import { copySelectedStyle, pasteStyleToSelected, hasClipboardStyle } from './subtitles.js';
import { openSpeechRecognitionDialog } from './speech-recognition.js';
import { openScreenTextRecognitionDialog } from './screen-text-recognition-dialog.js';
import { screenTextSourcePath } from './screen-text-recognition.js';
import { openHardLimiterDialog } from './audio-normalizer-dialog.js';
import { requestPointerSeek } from './timeline-interaction-engine.js';
import { ASPECT_GUIDE_PRESETS, normalizePreviewGuides } from './preview-guides.js';
import {
  clipSceneCutSourceKey,
  resolveSceneCutClipAtTimelineTime,
  addManualSceneCutAtTimelineTime,
  findRemovableSceneCutAt,
  removeSceneCutAtTimelineTime,
  planSceneCutClipSplits,
} from './scene-cuts.js';
import { lastSourceFrameIndex } from '../shared/clip-visual.cjs';
import {
  buildAudioClipMenu,
  buildAudioTrackMenu,
  buildVideoClipMenu,
  normalizeWaveOptions,
} from './timeline-context-menu-model.js';

/* ===== 右鍵選單 ===== */
const ctx=$('ctxmenu');
const ctxHome=ctx?.parentElement;
let ctxHomeInert=false;
let ctxReturnFocus=null,ctxSelection=null,ctxPreservesFocus=false,ctxActiveIndex=-1,ctxReturnAria=null,ctxItemSerial=0;
let ctxSub=null,ctxSubTrigger=null,ctxSubCloseTimer=null;
let updateWaveMenu=null;
function clearSubmenuTimer(){
  if(ctxSubCloseTimer){clearTimeout(ctxSubCloseTimer);ctxSubCloseTimer=null;}
}
function ensureCtxSub(){
  if(ctxSub) return ctxSub;
  if(typeof document==='undefined') return null;
  ctxSub=document.createElement('div');
  ctxSub.id='ctxsubmenu';
  ctxSub.className='ctxmenu ctxsubmenu';
  ctxSub.setAttribute('role','menu');
  ctxSub.tabIndex=-1;
  ctxSub.addEventListener('mouseenter',()=>clearSubmenuTimer());
  ctxSub.addEventListener('mouseleave',e=>{
    if(ctxSubTrigger && (e.relatedTarget===ctxSubTrigger || ctxSubTrigger.contains?.(e.relatedTarget))) return;
    scheduleHideSubmenu();
  });
  return ctxSub;
}
function hideSubmenu({restoreTriggerFocus=false}={}){
  clearSubmenuTimer();
  const prevTrigger=ctxSubTrigger;
  ctxSubTrigger=null;
  if(prevTrigger){
    prevTrigger.classList.remove('sub-open');
    prevTrigger.setAttribute('aria-expanded','false');
  }
  const was=Boolean(ctxSub?.classList.contains('show'));
  if(ctxSub){
    ctxSub.classList.remove('show');
    ctxSub.innerHTML='';
    delete ctxSub.dataset.ownerId;
  }
  if(restoreTriggerFocus && prevTrigger?.isConnected){
    prevTrigger.focus({preventScroll:true});
  }
  if(was && ctx?.classList.contains('show')){ emit('mpv:sync'); }
}
function scheduleHideSubmenu(){
  clearSubmenuTimer();
  ctxSubCloseTimer=setTimeout(()=>{
    ctxSubCloseTimer=null;
    hideSubmenu();
  },120);
}
function positionSubmenu(trigger){
  if(!ctxSub || !trigger) return;
  const rect=trigger.getBoundingClientRect();
  const menuRect=ctx?.getBoundingClientRect?.() || rect;
  const subW=ctxSub.offsetWidth||150;
  const subH=ctxSub.offsetHeight||110;
  const preferredLeft=Math.max(rect.right,menuRect.right)-1;
  const fitsRight=preferredLeft+subW<=window.innerWidth-6;
  const left=fitsRight
    ? preferredLeft
    : Math.max(6,Math.min(rect.left,menuRect.left)-subW+1);
  const top=Math.max(6,Math.min(rect.top-4,window.innerHeight-subH-6));
  ctxSub.style.left=left+'px';
  ctxSub.style.top=top+'px';
  ctxSub.style.transformOrigin=fitsRight ? '0px 10px' : '100% 10px';
}
function openSubmenu(trigger,subItems,{focusFirst=false}={}){
  clearSubmenuTimer();
  const sub=ensureCtxSub();
  if(!sub || !trigger || !Array.isArray(subItems) || !subItems.length) return;
  if(ctxSubTrigger && ctxSubTrigger!==trigger){
    ctxSubTrigger.classList.remove('sub-open');
    ctxSubTrigger.setAttribute('aria-expanded','false');
  }
  ctxSubTrigger=trigger;
  trigger.classList.add('sub-open');
  trigger.setAttribute('aria-expanded','true');
  const host=ctx?.parentElement || document.body;
  if(sub.parentElement!==host) host.appendChild(sub);
  if(ctx?.dataset.ownerId) sub.dataset.ownerId=ctx.dataset.ownerId;
  else delete sub.dataset.ownerId;
  sub.replaceChildren(...subItems.map(item=>createCtxItem(item,{inSubmenu:true})));
  sub.classList.add('show');
  sub.scrollTop=0;
  sub.scrollLeft=0;
  positionSubmenu(trigger);
  if(focusFirst){
    const first=sub.querySelector('[role="menuitem"]:not([aria-disabled="true"])');
    first?.focus({preventScroll:true});
  }
  emit('mpv:sync');
}
function selectCtxItem(items,index){
  ctxActiveIndex=index;
  items.forEach((item,i)=>item.classList.toggle('keyboard-active',ctxPreservesFocus&&i===index));
  if(ctxPreservesFocus) ctxReturnFocus?.setAttribute('aria-activedescendant',items[index].id);
  else items[index].focus({preventScroll:true});
}
function hideCtx({restoreFocus=true}={}){
  updateWaveMenu=null;
  hideSubmenu();
  const was=ctx.classList.contains('show');
  const previous=ctxReturnFocus,selection=ctxSelection,aria=ctxReturnAria;
  ctxReturnFocus=null;ctxSelection=null;ctxPreservesFocus=false;ctxActiveIndex=-1;ctxReturnAria=null;
  if(aria&&previous) for(const [name,value] of Object.entries(aria)){
    if(value===null) previous.removeAttribute(name);else previous.setAttribute(name,value);
  }
  ctx.scrollTop=0;
  ctx.scrollLeft=0;
  ctx.classList.remove('show'); ctx.innerHTML='';
  if(ctx.dataset.ownerId){
    delete ctx.dataset.ownerId;
    ctx.inert=ctxHomeInert;
    ctxHome.appendChild(ctx);
  }
  if(was&&restoreFocus&&previous?.isConnected){
    previous.focus({preventScroll:true});
    if(selection?.input) previous.setSelectionRange?.(...selection.input);
    else if(selection?.range){const current=window.getSelection();current?.removeAllRanges();current?.addRange(selection.range);}
  }
  if(was) { window._ctxOpen=false; emit('mpv:sync'); emit('render:videoSub'); } // 選單若曾讓 mpv 讓位，關閉時恢復（僅在真的有開過才發，避免每次 mousedown 都打 IPC）
}
function createCtxItem(it,{inSubmenu=false}={}){
  const node=document.createElement('div');
  if(it.id) node.dataset.menuId=it.id;
  if(it.title) node.title=it.title;
  if(it.sep){node.className='msep';node.setAttribute('aria-hidden','true');return node;}
  if(it.heading){
    const {icon:hIcon,text:hText}=splitMenuLabel(it.label);
    node.className=it.section?'lbl ctx-section-lbl':(hIcon?'lbl ctx-title-lbl':'lbl');
    node.setAttribute('role','presentation');
    if(hIcon){
      node.innerHTML=`<span class="c-hicon">${hIcon}</span><span class="c-htext">${escapeHTML(hText)}</span>`;
    }else{
      node.textContent=hText;
    }
    return node;
  }
  const hasSubmenu=Array.isArray(it.submenu)&&it.submenu.length>0;
  const {icon,text}=splitMenuLabel(it.label);
  const iconHtml=it.dotClass?`<span class="nt-dot ${escapeHTML(it.dotClass)}" aria-hidden="true"></span>`:icon;
  node.innerHTML=`<span class="c-icon">${iconHtml}</span><span class="c-text">${escapeHTML(text)}</span>`
    +(it.checked?'<span class="chk" aria-hidden="true">✓</span>':'')
    +(hasSubmenu?'<span class="c-sub-arrow" aria-hidden="true">▸</span>':'');
  if(it.note){
    node.className='ctx-note'+(it.tone?' '+it.tone:'');
    node.setAttribute('role','status');
    return node;
  }
  node.className=(hasSubmenu?'ci has-submenu':'ci')+(it.danger?' danger':'');
  node.setAttribute('role','menuitem');
  if(typeof it.checked==='boolean') node.setAttribute('aria-checked',String(it.checked));
  node.tabIndex=-1;
  node.id=`ctx-item-${++ctxItemSerial}`;
  // 輸入框的複製／貼上選單需保留游標及 inline editor。
  if(ctxPreservesFocus) node.addEventListener('mousedown',e=>{if(e.button===0)e.preventDefault();});
  if(hasSubmenu){
    node._submenuItems=it.submenu;
    node.setAttribute('aria-haspopup','menu');
    node.setAttribute('aria-expanded','false');
    node.addEventListener('mouseenter',()=>openSubmenu(node,it.submenu));
    node.addEventListener('mouseleave',e=>{
      if(ctxSub && (e.relatedTarget===ctxSub || ctxSub.contains?.(e.relatedTarget))) return;
      scheduleHideSubmenu();
    });
    node.onclick=e=>{
      e?.stopPropagation?.();
      openSubmenu(node,it.submenu);
    };
  }else{
    if(!inSubmenu) node.addEventListener('mouseenter',()=>hideSubmenu());
    if(typeof it.act==='function') node.onclick=()=>{
      if(!ctx.classList.contains('show')) return;
      hideCtx();
      it.act();
    };
    else{node.classList.add('disabled');node.setAttribute('aria-disabled','true');}
  }
  return node;
}
function positionCtx(x,y){
  const menuW=ctx.offsetWidth||0;
  const menuH=ctx.offsetHeight||0;
  const left=Math.max(6,Math.min(x,window.innerWidth-menuW-6));
  const top=Math.max(6,Math.min(y,window.innerHeight-menuH-6));
  ctx.style.left=left+'px';
  ctx.style.top=top+'px';
  const originX=Math.max(0,Math.min(menuW||210,x-left));
  const originY=Math.max(0,Math.min(menuH||120,y-top));
  ctx.style.transformOrigin=`${Math.round(originX)}px ${Math.round(originY)}px`;
}
function showCtx(x,y,items,{preserveFocus=false}={}){
  if(ctx.classList.contains('show')) hideCtx();
  ctxReturnFocus=document.activeElement;
  const owner=ctxReturnFocus?.closest('#modalBg.show, #settingsModal');
  if(owner){
    ctxHomeInert=ctx.inert;
    owner.appendChild(ctx);
    ctx.inert=false;
    ctx.dataset.ownerId=owner.id;
  }
  ctxPreservesFocus=preserveFocus;
  if(preserveFocus){
    const active=ctxReturnFocus,selection=window.getSelection();
    ctxReturnAria=Object.fromEntries(['aria-controls','aria-activedescendant'].map(name=>[name,active.getAttribute(name)]));
    active.setAttribute('aria-controls',ctx.id);
    if(typeof active?.selectionStart==='number') ctxSelection={input:[active.selectionStart,active.selectionEnd,active.selectionDirection]};
    else if(selection?.rangeCount) ctxSelection={range:selection.getRangeAt(0).cloneRange()};
  }
  ctx.replaceChildren(...items.map(createCtxItem));
  ctx.setAttribute('role','menu');
  ctx.classList.add('show');
  ctx.scrollTop=0;
  ctx.scrollLeft=0;
  positionCtx(x,y);
  ctx.tabIndex=-1;
  if(!preserveFocus) ctx.focus({preventScroll:true});
  ctx.scrollTop=0;
  window._ctxOpen=true;
  emit('mpv:sync'); // 定位完成後重算：選單若與影片重疊，讓 mpv 讓位（否則 mpv 為 OS 子視窗會蓋住選單）
  emit('render:videoSub');
}
if (typeof document !== 'undefined') {
  ctx?.addEventListener('scroll',()=>hideSubmenu(),{passive:true});
  on('contextmenu:dismiss',()=>{if(ctx?.classList.contains('show'))hideCtx({restoreFocus:false});});
  document.addEventListener('focusin',e=>{
    if(ctx?.classList.contains('show') && e.target!==ctxReturnFocus && !ctx.contains(e.target) && !ctxSub?.contains(e.target)) hideCtx({restoreFocus:false});
  },true);
  document.addEventListener('mousedown',e=>{ if(e.button===2)return; if(ctx && !ctx.contains(e.target) && !ctxSub?.contains(e.target))hideCtx(); },true);
  document.addEventListener('keydown',e=>{
    if(!ctx?.classList.contains('show')||e.isComposing||e.keyCode===229) return;
    const modal=document.querySelector('dialog[data-top-dialog][open], dialog[data-confirmation-dialog][open]') || document.getElementById('settingsModal') || document.querySelector('#modalBg.show');
    if(!ctxReturnFocus?.isConnected || (modal ? !modal.id || modal.id!==ctx.dataset.ownerId : ctx.dataset.ownerId)){
      hideCtx({restoreFocus:false});return;
    }
    const inSub=Boolean(ctxSub?.classList.contains('show') && ctxSub.contains(document.activeElement));
    if(e.key==='Escape'){
      e.preventDefault();e.stopImmediatePropagation();
      if(inSub) hideSubmenu({restoreTriggerFocus:true});
      else hideCtx();
      return;
    }
    if(e.key==='ArrowLeft' && ctxSub?.classList.contains('show')){
      e.preventDefault();e.stopPropagation();
      hideSubmenu({restoreTriggerFocus:true});
      return;
    }
    if(e.key==='ArrowRight' && !inSub && document.activeElement?._submenuItems){
      e.preventDefault();e.stopPropagation();
      openSubmenu(document.activeElement,document.activeElement._submenuItems,{focusFirst:true});
      return;
    }
    if(e.key==='Tab'||e.key==='Enter'||e.key===' '){e.preventDefault();e.stopImmediatePropagation();return;}
    const container=inSub?ctxSub:ctx;
    const items=[...container.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])')];
    const index=(!inSub&&ctxPreservesFocus)?ctxActiveIndex:items.indexOf(document.activeElement);
    if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){
      e.preventDefault();e.stopPropagation();
      if(!items.length) return;
      const next=e.key==='Home'?0:e.key==='End'?items.length-1:e.key==='ArrowDown'?(index+1)%items.length:(index<=0?items.length:index)-1;
      if(inSub) items[next].focus({preventScroll:true});
      else selectCtxItem(items,next);
      return;
    }
    // 複製／貼上的游標仍屬於編輯器；開始輸入便結束選單，不還原過時的選取範圍。
    if(ctxPreservesFocus&&!ctx.contains(e.target)&&!ctxSub?.contains(e.target)){hideCtx({restoreFocus:false});return;}
    e.stopPropagation();
  },true);
  window.addEventListener('blur',()=>hideCtx({restoreFocus:false}));
  window.addEventListener('resize',hideCtx);
}

/* 播放窗右鍵：播放速度。音訊素材波形改由時間軸素材區塊右鍵選擇，
   不能再用這裡切換唯一音源，否則會破壞專案 A bus 的混音。 */
function formatPlaybackRate(rate){ return (Math.round(rate * 100) / 100).toString() + 'x'; }
function setPlayerSpeed(rate){
  const value=Math.round(Number(rate)*100)/100;
  if(!Number.isFinite(value)||value<0.1||value>16){ showToast('播放速度需介於 0.1 和 16 之間'); return false; }
  setManualPlaybackSpeed(value);
  showToast('播放速度：'+formatPlaybackRate(value));
  return true;
}
async function setCustomPlayerSpeed(){
  const raw=await promptModal(
    '自訂播放速度',
    '播放速度（0.1–16×）',
    String(State.monitorPlaybackRate),
    { placeholder:'如 0.75、1.25、2', okLabel:'套用' }
  );
  if(raw==null) return;
  const value=Number(String(raw).replace(/[x×\s]/gi,''));
  setPlayerSpeed(value);
}
function showPlayerMenu(x,y){
  const items=[{heading:true,label:menuLabel('speed','播放速度')}];
  [0.25,0.5,0.75,1,1.25,1.5,2].forEach(r=>items.push({label:r+'×',
    checked:State.monitorPlaybackRate===r,act:()=>setPlayerSpeed(r)}));
  items.push({sep:true},{label:menuLabel('settings','自訂速度'),act:setCustomPlayerSpeed});
  showCtx(x,y,items);
}
function setCustomSubtitleBaseline(){
  const current = normalizePreviewGuides(State.previewGuides).subtitleBaselineY;
  const presets = [10, 20, 50, 80, 90];
  const presetBtns = presets.map(v =>
    `<button type="button" class="ts-preset${Math.abs(current - v) < 0.05 ? ' active' : ''}" data-baseline-preset="${v}">${v}%</button>`
  ).join('');
  const session = openModal('字幕基準線位置',
    `<div class="dlg-stack">` +
    `<div class="dlg-field"><label for="baselineYInput">垂直位置 Y（0–100%）</label><input id="baselineYInput" type="number" min="0" max="100" step="0.1" value="${current}"></div>` +
    `<div class="dlg-row" style="gap:5px;flex-wrap:wrap">${presetBtns}</div>` +
    `</div>`,
    [
      { label: '取消', act: () => session.close() },
      { label: '套用', primary: true, enterDefault: true, act: () => {
        if (!session.isCurrent()) return;
        const raw = $('baselineYInput')?.value ?? '';
        const value = Number(String(raw).replace(/[%\s]/g, ''));
        if (!Number.isFinite(value) || value < 0 || value > 100) {
          showToast('基準線位置需介於 0% 和 100% 之間');
          return;
        }
        session.close({ committed: true });
        emit('previewGuides:apply', { subtitleBaseline: true, subtitleBaselineY: Math.round(value * 10) / 10 });
      } },
    ],
    { width: '360px' },
  );
  setTimeout(() => {
    if (!session.isCurrent()) return;
    const inp = $('baselineYInput');
    inp?.focus?.();
    inp?.select?.();
    document.querySelectorAll('[data-baseline-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!inp) return;
        inp.value = btn.dataset.baselinePreset;
        document.querySelectorAll('[data-baseline-preset]').forEach(b => b.classList.toggle('active', b === btn));
        inp.focus?.();
      });
    });
  }, 0);
}
function showSafeFrameMenu(x, y){
  const g = normalizePreviewGuides(State.previewGuides);
  const items = [
    { heading: true, label: menuLabel('safe-frame', '畫面參考線') },
    { label: '顯示畫面參考線（Ctrl+H）', checked: !!State.safeFrame, act: () => emit('action', 'safe-frame') },
    { sep: true },
    { heading: true, section: true, label: '安全區與構圖' },
    { label: '90% 動作安全框', checked: g.actionSafe90, act: () => emit('previewGuides:apply', { actionSafe90: !g.actionSafe90 }) },
    { label: '80% 字幕安全框', checked: g.titleSafe80, act: () => emit('previewGuides:apply', { titleSafe80: !g.titleSafe80 }) },
    { label: '中心十字線', checked: g.centerCross, act: () => emit('previewGuides:apply', { centerCross: !g.centerCross }) },
    { label: '三分構圖線', checked: g.thirdsGrid, act: () => emit('previewGuides:apply', { thirdsGrid: !g.thirdsGrid }) },
    { sep: true },
    { heading: true, section: true, label: '遮幅比例' },
    ...ASPECT_GUIDE_PRESETS.map(preset => ({
      label: preset.label,
      checked: g.aspectRatio === preset.id,
      act: () => emit('previewGuides:apply', { aspectRatio: preset.id }),
    })),
    { label: '遮幅外壓暗黑幕', checked: g.aspectMask, act: () => emit('previewGuides:apply', { aspectMask: !g.aspectMask }) },
    { sep: true },
    { heading: true, section: true, label: '字幕高度參考' },
    { label: `顯示字幕基準線（Y = ${g.subtitleBaselineY}%）`, checked: g.subtitleBaseline, act: () => emit('previewGuides:apply', { subtitleBaseline: !g.subtitleBaseline }) },
    { label: menuLabel('settings', '設定字幕基準線位置'), act: () => setCustomSubtitleBaseline() },
    { sep: true },
    { label: menuLabel('reset', '還原預設參考線'), act: () => emit('previewGuides:apply', { __reset: true }) },
  ];
  showCtx(x, y, items);
}
$('videoWrap')?.addEventListener('contextmenu',e=>{ e.preventDefault(); });
$('speedIndicator')?.addEventListener('contextmenu',e=>{ e.preventDefault(); e.stopPropagation(); showPlayerMenu(e.clientX,e.clientY); });
$('safeFrameBtn')?.addEventListener('contextmenu',e=>{ e.preventDefault(); e.stopPropagation(); showSafeFrameMenu(e.clientX,e.clientY); });

/* 字幕右鍵：移到軌道 / 上下新增 / 刪除 */
function confirmMerge(cue,dir){
  const list=State.cues.filter(item=>(item.track||0)===(cue.track||0));
  const index=list.indexOf(cue),other=list[index+dir];
  if(!other) return;
  return requestSubtitleRemoval({targets:[dir<0?cue:other],title:'合併字幕',
    detail:'合併兩句文字與時間碼，並移除其中一句。',confirmLabel:'確認合併',
    commit:()=>mergeAdjacentCues(cue.id,dir)});
}

function showCueMenu(x,y,contextCue=null){
  const target=contextCue || State.cues.find(c=>c.id===State.selectedId);
  if(target && State.tracks[target.track||0]?.locked){
    showCtx(x,y,[{note:true,label:menuLabel('lock','此字幕軌已鎖定'),tone:'locked'}]);
    return;
  }
  // A menu describes the selection at pointer-down. Playback, background ASR,
  // Undo or a new workspace must not redirect one of its commands to new cues.
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const selectedIds=State.selectedIds.slice(),primary=State.selectedId;
  const listTrack=State.listTrack,track=State.tracks[listTrack];
  const targets=[...new Set([...selectedIds,primary].filter(Boolean))].map(id=>{
    const cue=State.cues.find(item=>item.id===id);
    return {cue,track:State.tracks[cue?.track||0]};
  });
  const ownsSelection=()=>ownsWorkspace()&&State.listTrack===listTrack&&State.tracks[listTrack]===track&&!track?.locked
    &&State.selectedId===primary&&State.selectedIds.length===selectedIds.length
    &&selectedIds.every((id,index)=>State.selectedIds[index]===id)
    &&targets.every(({cue,track})=>cue&&State.cues.find(item=>item.id===cue.id)===cue
      &&State.tracks[cue.track||0]===track&&!track?.locked);
  const n=State.selectedIds.length||(State.selectedId?1:0);
  const items=[{heading:true,label:menuLabel('subtitles',`已選 ${n} 條字幕`)}];

  // 1. 新增與剪貼
  items.push({heading:true,section:true,label:'新增與剪貼'});
  items.push({label:menuLabel('add-above','上方新增空白字幕'),act:()=>addCueRelative(-1)});
  items.push({label:menuLabel('add-below','下方新增空白字幕'),act:()=>addCueRelative(1)});
  if(n===1 && State.selectedId){
    const selCue=State.cues.find(c=>c.id===State.selectedId);
    if(selCue && !(selCue.text||'').trim()){
      const tk=selCue.track||0;
      const list=State.cues.filter(c=>(c.track||0)===tk);
      const i=list.findIndex(c=>c.id===State.selectedId);
      const hasAbove=i>0&&!!(list[i-1].text||'').trim();
      const hasBelow=i<list.length-1&&!!(list[i+1].text||'').trim();
      if(hasAbove){
        const raw=(list[i-1].text||'').trim();
        const preview=raw.length>10?raw.slice(0,10):raw;
        items.push({label:menuLabel('shift-text-down',`上方「${preview}」往下移動`),act:()=>shiftTextsDown(selCue.id)});
      }
      if(hasBelow){
        const raw=(list[i+1].text||'').trim();
        const preview=raw.length>10?raw.slice(0,10):raw;
        items.push({label:menuLabel('shift-text-up',`下方「${preview}」往上移動`),act:()=>shiftTextsUp(selCue.id)});
      }
    }
  }
  items.push({label:menuLabel('copy',`複製 ${n} 條字幕`),act:()=>copyCues()});
  if(State.clipboard?.length) items.push({label:menuLabel('paste',`貼上 ${State.clipboard.length} 條字幕`),act:()=>pasteCues()});

  // 2. 合併與調序
  const selectedCuesForMerge = n >= 2 ? targets.map(t => t.cue).filter(Boolean) : [];
  const canBatchMerge = selectedCuesForMerge.length >= 2 && new Set(selectedCuesForMerge.map(c => c.track || 0)).size === 1;
  const selCue = State.selectedId ? State.cues.find(c => c.id === State.selectedId) : null;
  if(canBatchMerge || selCue){
    items.push({sep:true},{heading:true,section:true,label:'合併與調序'});
    if(canBatchMerge){
      const orderedSelected = State.cues.filter(c => selectedIds.includes(c.id));
      items.push({
        label:menuLabel('merge-down',`合併已選的 ${orderedSelected.length} 條字幕`),
        act:()=>requestSubtitleRemoval({
          targets:orderedSelected.slice(1),
          title:`合併 ${orderedSelected.length} 條字幕`,
          detail:`將已選取的 ${orderedSelected.length} 條字幕合併為一句，並移除其餘 ${orderedSelected.length - 1} 句。`,
          confirmLabel:'確認合併',
          commit:()=>{ if(!ownsSelection()) return false; return mergeSelectedCues(); },
        }),
      });
    }
    if(selCue){
      const tk=selCue.track||0;
      const list=State.cues.filter(c=>(c.track||0)===tk);
      const i=list.findIndex(c=>c.id===State.selectedId);
      const hasPrev = i > 0;
      const hasNext = i >= 0 && i < list.length - 1;
      if (hasPrev) items.push({label:menuLabel('merge-up','與上句合併'),act:()=>confirmMerge(selCue, -1)});
      if (hasNext) items.push({label:menuLabel('merge-down','與下句合併'),act:()=>confirmMerge(selCue, 1)});
      if (n < 2) {
        if (hasPrev) items.push({label:menuLabel('swap-up','與上一句相鄰換位'),act:()=>swapAdjacentCues(selCue.id, -1)});
        if (hasNext) items.push({label:menuLabel('swap-down','與下一句相鄰換位'),act:()=>swapAdjacentCues(selCue.id, 1)});
        items.push({label:menuLabel('swap-text','文字交換'),act:()=>enterSwapMode(State.selectedId)});
      }
    }
  }

  // 3. 樣式與歸屬
  items.push({sep:true},{heading:true,section:true,label:'樣式與歸屬'});
  items.push({label:menuLabel('palette','拷貝樣式'),act:()=>copySelectedStyle()});
  if(hasClipboardStyle()) items.push({label:menuLabel('paste-style','貼上樣式'),act:()=>pasteStyleToSelected()});
  if(n){
    const currentTrackSet=new Set(targets.map(({cue})=>cue?.track||0));
    const moveTrackSubmenu=State.tracks.map((tk,i)=>{
      const allInThis=currentTrackSet.size===1&&currentTrackSet.has(i);
      if(tk.locked){
        return {id:`move-subtitles-to-track:${i}`,label:menuLabel('lock',tk.name),title:'此字幕軌已鎖定'};
      }
      if(allInThis){
        return {id:`move-subtitles-to-track:${i}`,label:tk.name,checked:true,title:'選取的字幕已在此軌道'};
      }
      return {
        id:`move-subtitles-to-track:${i}`,
        label:tk.name,
        act:()=>{
          if(moveSelectedToTrack(i)) showToast(`已移動 ${n} 條字幕至「${tk.name}」`);
        },
      };
    });
    moveTrackSubmenu.push({sep:true},{
      id:'move-subtitles-to-new-track',
      label:menuLabel('plus','新增字幕軌道並移動'),
      act:async ()=>{
        const defaultName=`軌道 ${State.tracks.length+1}`;
        const raw=await promptModal(
          '移動到新字幕軌道',
          '請輸入新字幕軌道名稱',
          defaultName,
          { placeholder:'例如：字卡、雙語、歌詞', okLabel:'建立並移動' }
        );
        if(raw===null) return;
        const trimmed=String(raw).trim();
        if(!trimmed){ showToast('請輸入字幕軌道名稱'); return; }
        if(!ownsSelection()){
          showToast('字幕選取或軌道已變更，請重新開啟右鍵選單');
          return;
        }
        const res=moveSelectedToNewTrack(trimmed,targets.map(({cue})=>cue));
        if(res) showToast(`已建立軌道「${res.track.name}」並移動 ${res.count} 條字幕`);
      },
    });
    items.push({
      id:'move-subtitles-to-track',
      label:menuLabel('move-track','移動到字幕軌道'),
      submenu:moveTrackSubmenu,
    });

    const ownsHistory=History.captureOwnership();
    const noteSources=targets.map(({cue})=>({cue,start:cue?.start,text:cue?.text,timed:cue?.timed}));
    const createNotesInCategory=category=>{
      if(!ownsHistory()||noteSources.some(({cue,start,text,timed})=>!Object.is(cue.start,start)||cue.text!==text||cue.timed!==timed)){
        showToast('字幕已變更，請重新開啟右鍵選單');return;
      }
      addNotesFromCues(targets.map(({cue})=>cue),{category});
    };
    items.push({
      id:'create-notes-from-subtitles',
      label:menuLabel('note-plus','建立備註'),
      submenu:NOTE_CATEGORIES.map(cat=>({
        id:`create-notes-from-subtitles:${cat.id}`,
        label:cat.label,
        dotClass:`nt-dot-${cat.id}`,
        act:()=>createNotesInCategory(cat.id),
      })),
    });
  }

  // 4. 範圍選取
  if(State.selectedId){
    const _c=State.cues.find(c=>c.id===State.selectedId);
    if(_c){
      const _tk=_c.track||0;
      const _track=State.tracks[_tk];
      const _list=filteredSubtitleCues(_tk);
      const _i=_list.findIndex(c=>c.id===State.selectedId);
      const selectRange=above=>{
        if(!(_track && State.tracks[_tk]===_track && !_track.locked)
          || State.cues.find(c=>c.id===_c.id)!==_c || (_c.track||0)!==_tk) return;
        const current=filteredSubtitleCues(_tk);
        const index=current.indexOf(_c);
        if(index<0) return;
        const ids=(above ? current.slice(0,index+1) : current.slice(index)).map(c=>c.id);
        setSelection({ kind:'sub', ids, primary:_c.id }); State.activeEdge='start';
        refreshSelectionUI();
      };
      const hasAbove=_i>0, hasBelow=_i>=0 && _i<_list.length-1;
      if(hasAbove||hasBelow){
        items.push({sep:true},{heading:true,section:true,label:'範圍選取'});
        if(hasAbove) items.push({label:menuLabel('select-above','將以上字幕選取'),act:()=>selectRange(true)});
        if(hasBelow) items.push({label:menuLabel('select-below','將以下字幕選取'),act:()=>selectRange(false)});
      }
    }
  }

  // 5. 時間碼與刪除
  items.push({sep:true});
  items.push({label:menuLabel('clock-off','清除字幕時間點'),act:()=>clearSelectedCuesTime()});
  items.push({label:menuLabel('trash','刪除字幕'),danger:true,act:()=>deleteSelected()});
  const wrapSelectionGuard=item=>{
    if(Array.isArray(item.submenu)){
      return {...item,submenu:item.submenu.map(wrapSelectionGuard)};
    }
    if(typeof item.act==='function'){
      return {...item,act:()=>{
        if(!ownsSelection()){
          showToast('字幕選取或軌道已變更，請重新開啟右鍵選單');
          return;
        }
        return item.act();
      }};
    }
    return item;
  };
  showCtx(x,y,items.map(wrapSelectionGuard));
}
/* 外部音訊素材的幾何與播放狀態都由 Media 持有。選單只負責意圖／重繪，
   以支援 split 的非同步載入流程，也不重複記錄 History。 */
function runExternalAudioMenuAction(method,args=[],{clearSelection=false}={}){
  const fn=Media?.[method];
  if(typeof fn!=='function') { showToast('音訊素材編輯功能尚未準備完成'); return; }
  let result;
  try{ result=fn.apply(Media,args); }
  catch(err){ console.warn('external audio '+method+':',err); showToast('無法更新音訊素材'); return; }
  Promise.resolve(result).then(value=>{
    if(value===false||value==null) return;
    if(clearSelection) deselect('audio');
    drawTimeline(); emit('render:videoSub'); emit('mpv:refreshSubs');
  }).catch(err=>{
    console.warn('external audio '+method+':',err);
    showToast('無法更新音訊素材');
  });
}

function clipSourcePath(clip){
  if(typeof clip?.path==='string'&&clip.path) return clip.path;
  return clip?.primary&&typeof State.mediaPath==='string'&&State.mediaPath ? State.mediaPath : null;
}

function revealSourceInFolder(filePath){
  if(!IS_DESKTOP||!filePath) return;
  Promise.resolve(window.subtool?.showSourceInFolder?.(filePath)).catch(err=>{
    console.warn(err);
    showToast('無法顯示檔案位置');
  });
}

function sourceIdMatches(source, sourceId){
  if(!source||!sourceId) return false;
  return [source.id,source.audioSourceId,source.audioSrc,source.timelineLaneId]
    .some(value=>value!=null&&String(value)===String(sourceId));
}

function audioMenuContext(audioEl){
  const declaredExternal=audioEl.dataset.audioKind==='external';
  const assetId=audioEl.dataset.audioAssetId||'';
  const sourceId=audioEl.dataset.audioSourceId||audioEl.dataset.sourceId||'';
  const clipId=audioEl.dataset.clipId||'';
  let source=null;
  if(declaredExternal||assetId){
    source=Media.getExternalAudioSource?.(assetId||sourceId)
      || State.externalAudioState?.find(item=>sourceIdMatches(item,assetId||sourceId))
      || null;
  }else{
    source=State.clips?.find(item=>item.id===clipId)
      || State.clips?.find(item=>sourceIdMatches(item,sourceId))
      || null;
  }
  const external=declaredExternal||source?.kind==='external-audio';
  const runtimeSourceId=audioEl.dataset.audioSrc||source?.audioSrc||sourceId;
  const sourceName=(audioEl.dataset.audioSourceName||source?.name||audioEl.querySelector('.audio-clip-label')?.textContent||'音訊素材')
    .trim().replace(/^[🔊🎵🔇]\s*/u,'');
  return {
    source,
    external,
    assetId:assetId||source?.id||sourceId,
    sourceId:sourceId||source?.audioSourceId||source?.audioSrc||'',
    runtimeSourceId,
    sourceName,
    filePath:clipSourcePath(source),
    locked:source?.locked===true,
  };
}

/* 延遲選單只能操作開啟時的來源；Undo／重載可用相同 ID 建立不同物件。
   將資格留在選單 module，Media 仍負責實際編輯與提交時的鎖定檢查。 */
function captureAudioMenuOwnership(context,sourceIds){
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const resolve=id=>context.external
    ? Media.getExternalAudioSource?.(id)||State.externalAudioState?.find(source=>sourceIdMatches(source,id))||null
    : State.clips?.find(source=>sourceIdMatches(source,id))||null;
  const identity=source=>JSON.stringify([
    source?.id,source?.audioSourceId,source?.audioSrc,source?.timelineLaneId,clipSourcePath(source),
    source?.name,source?.offset,source?.in,source?.out,source?.dur,source?.duration,
    source?.speed,source?.reverse,source?.locked,source?.enabled,
  ]);
  const targets=[...new Set([context.assetId,context.sourceId,...sourceIds].filter(Boolean))]
    .map(id=>{const source=resolve(id);return {id,source,identity:identity(source),file:source?._file||source?.blob};});
  const fallback=[State.mediaPath,State.mediaName,State.mediaFile,State.mediaBlob];
  return ()=>ownsWorkspace()
    &&(!context.external||!!context.source)
    &&targets.every(target=>{const source=resolve(target.id);return source===target.source&&identity(source)===target.identity&&(source?._file||source?.blob)===target.file;})
    &&(!!context.source||fallback.every((value,i)=>value===[State.mediaPath,State.mediaName,State.mediaFile,State.mediaBlob][i]));
}

function sourceWaveLaneIds(row,sourceId){
  try{
    const ids=JSON.parse(row.dataset.audioWaveSourceIds||'null');
    if(Array.isArray(ids)){
      const unique=[...new Set(ids.filter(value=>typeof value==='string'&&value))];
      if(unique.length) return unique;
    }
  }catch(_){ /* Older/single-source rows have no lane metadata. */ }
  return [sourceId];
}

function sourceWaveMenuState(sourceId,sourceIds){
  if(sourceIds?.length>1&&typeof Wave.getSourceWaveLaneState==='function'){
    const lane=Wave.getSourceWaveLaneState(sourceIds);
    return {options:normalizeWaveOptions(lane.options),selected:lane.selection};
  }
  const rawOptions=typeof Wave.getSourceWaveOptions==='function' ? Wave.getSourceWaveOptions(sourceId) : [];
  const selected=typeof Wave.getSourceWaveSelection==='function' ? Wave.getSourceWaveSelection(sourceId) : 'mix';
  return {options:normalizeWaveOptions(rawOptions),selected};
}

async function selectSourceWave(sourceId,selection,sourceIds,owns){
  try{
    if(sourceIds.length>1) await Wave.setSourceWaveLaneSelection(sourceIds,selection);
    else await Wave.setSourceWaveSelection(sourceId,selection);
  }catch(err){
    if(!owns())return;
    console.warn('source wave selection:',err);
    showToast(selection==='vocals'
      ? `人聲分離未完成：${err?.message||'請重試'}`
      : `無法載入此聲道的波形：${err?.message||'請重試'}`);
  }
}

export function refreshOpenWaveMenu(){ updateWaveMenu?.(); }

function showAudioCtx(e,context,sourceIds,buildMenu){
  const {clientX:x,clientY:y}=e;
  const owns=captureAudioMenuOwnership(context,sourceIds);
  const selectWave=selection=>selectSourceWave(context.sourceId,selection,sourceIds,owns);
  const readItems=()=>buildMenu(sourceWaveMenuState(context.sourceId,sourceIds),selectWave);
  const guard=item=>typeof item.act==='function'?{...item,act:()=>{
    if(!owns()){showToast('音訊來源或專案已變更，請重新開啟右鍵選單');return;}
    return item.act();
  }}:item;
  showCtx(x,y,readItems().map(guard));
  updateWaveMenu=()=>{
    if(!owns()){hideCtx();return;}
    const isWave=id=>id?.startsWith('wave:')||id?.startsWith('wave_');
    const old=[...ctx.children].filter(node=>isWave(node.dataset.menuId));
    const items=readItems().filter(item=>isWave(item.id));
    if(items.length!==old.length||items.some((item,i)=>item.id!==old[i].dataset.menuId)){
      // 探測結果可能在開啟選單後才列出完整串流。
      const prevScrollTop=ctx.scrollTop;
      const activeId=old.includes(document.activeElement)?document.activeElement.dataset.menuId:null;
      old[0].before(...items.map(item=>createCtxItem(guard(item))));
      old.forEach(node=>node.remove());
      if(activeId){
        const enabled=[...ctx.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])')];
        selectCtxItem(enabled,Math.max(0,enabled.findIndex(node=>node.dataset.menuId===activeId)));
      }
      ctx.scrollTop=prevScrollTop;
      positionCtx(x,y);
      emit('mpv:sync');
      return;
    }
    let resized=false;
    items.forEach((item,i)=>{
      const node=old[i],label=node.querySelector('.c-text, .c-htext')||node;
      const nextText=item.sep?'':splitMenuLabel(item.label).text;
      if(!item.sep&&label.textContent!==nextText){label.textContent=nextText;resized=true;}
      if(node.title!==(item.title||'')) node.title=item.title||'';
      const check=node.querySelector('.chk');
      if(!!check!==!!item.checked){
        if(check) check.remove();
        else{const mark=document.createElement('span');mark.className='chk';mark.setAttribute('aria-hidden','true');mark.textContent='✓';node.append(mark);}
        resized=true;
      }
      if(typeof item.checked==='boolean') node.setAttribute('aria-checked',String(item.checked));
    });
    if(resized){
      positionCtx(x,y);
      emit('mpv:sync');
    }
  };
}
/* 時間軸區塊右鍵 / 空白軌道區右鍵 */
tlScroll?.addEventListener?.('contextmenu', tlContextMenuHandler);
tlLayer?.addEventListener?.('contextmenu', tlContextMenuHandler);
$('tlAtracks')?.addEventListener?.('contextmenu', tlContextMenuHandler);
$('tlGutterAtracks')?.addEventListener?.('contextmenu', tlContextMenuHandler);

function tlContextMenuHandler(e){
  /* 音訊素材區塊：一個檔案／來源一列。這裡只決定該素材要監看 MIX 還是哪個來源聲道；
     專案輸出 bus 的配線與 M/S/音量都在各自的工具中，不能混為同一件事。 */
  const audioEl=e.target.closest('.audio-clip-block');
  if(audioEl){
    e.preventDefault();
    const context=audioMenuContext(audioEl);
    const {source,external,assetId,sourceId,sourceName,filePath,locked}=context;
    if(external) selectExternalAudioClip(assetId,{redraw:false});
    const start=Math.max(0,Number(audioEl.dataset.audioStart)||0);
    const end=Math.max(start,Number(audioEl.dataset.audioEnd)||start);
    const playhead=Media.displayTime();
    const recognitionSource=source || {
      id:external?assetId:'primary-audio',
      name:sourceName||State.mediaName||'主要音訊',
      in:external?start:0,
      out:external?end:State.duration,
      dur:external?Math.max(0,end-start):State.duration,
      offset:external?start:0,
      primary:!external,
      path:filePath||State.mediaPath||State.clips?.[0]?.path||null,
      blob:State.mediaFile||State.mediaBlob||State.clips?.[0]?.blob||null,
    };
    const resolvedTarget = external
      ? (Media.externalAudio?.find?.(assetId) || (State.externalAudioState || []).find(a => a.id === assetId))
      : (source || State.clips?.find(c => c.id === assetId || c.primary || c.audioSrc === 'video') || State.clips?.[0]);
    const hasLimiter = Boolean(resolvedTarget?.hasAudioLimiter || audioEl.classList.contains('has-limiter'));
    const limiterLabel = resolvedTarget?.audioLimiterLabel || '';
    const clipLaneId = audioEl.closest('[data-audio-lane-id]')?.dataset.audioLaneId || '';
    const clipLangKey = audioEl.closest('[data-audio-lang-key]')?.dataset.audioLangKey || null;
    const clipHideInfo = hiddenAudioLaneSummary(clipLangKey);
    showAudioCtx(e,context,[],(wave,selectWave)=>buildAudioClipMenu({
      name:sourceName,
      external,
      locked,
      canReveal:IS_DESKTOP&&!!filePath,
      canSplit:external&&playhead>start+0.0001&&playhead<end-0.0001,
      waveOptions:wave.options,
      selectedWave:wave.selected,
      waveGain:State.waveGain,
      hasLimiter,
      limiterLabel,
      canHideTrack:Boolean(clipLaneId),
      hiddenPeersCount:clipHideInfo.hiddenCount,
    },{
      revealSource:()=>revealSourceInFolder(filePath),
      openSpeechRecognition:()=>openSpeechRecognitionDialog(recognitionSource),
      openHardLimiter:()=>openHardLimiterDialog({
        id:assetId,
        path:filePath,
        name:sourceName,
        duration:end-start,
        asset:external ? resolvedTarget : null,
        target:resolvedTarget,
        isPrimary:!external,
      }),
      seekStart:()=>{ requestPointerSeek(start); emit('playhead:ensure'); },
      splitAtPlayhead:()=>runExternalAudioMenuAction('splitExternalAudio',[assetId,playhead]),
      openAudioRouting:()=>AudioRouting.openForSource(sourceId),
      hideAudioLane:()=>hideTimelineAudioLane(clipLaneId, audioEl.dataset.audioGroupName || sourceName),
      restoreHiddenAudioLanes:()=>restoreHiddenAudioLanes(clipLangKey),
      selectWave,
      setWaveGain: value => emit('timeline:waveGain', value),
      removeAudio:()=>runExternalAudioMenuAction('removeExternalAudio',[assetId],{clearSelection:true}),
    }));
    return;
  }
  
  /* 音訊軌道空白處或標頭右鍵 */
  const audioRow=e.target.closest('.audio-project-row, .agtrack, .tl-source');
  if(audioRow && audioRow.dataset.audioSourceId){
    e.preventDefault();
    const context=audioMenuContext(audioRow);
    const {source,sourceId,sourceName,filePath,external,locked}=context;
    const waveSourceIds=sourceWaveLaneIds(audioRow,sourceId);
    const resolvedTrackTarget=source;
    const hasLimiter = Boolean(resolvedTrackTarget?.hasAudioLimiter);
    const limiterLabel = resolvedTrackTarget?.audioLimiterLabel || '';
    const rowLaneId = audioRow.dataset.audioLaneId || '';
    const rowLangKey = audioRow.dataset.audioLangKey || null;
    const rowHideInfo = hiddenAudioLaneSummary(rowLangKey);
    showAudioCtx(e,context,waveSourceIds,(wave,selectWave)=>buildAudioTrackMenu({
      name:sourceName,
      external,
      locked,
      canReveal:IS_DESKTOP&&!!filePath,
      waveOptions:wave.options,
      selectedWave:wave.selected,
      waveSourceCount:waveSourceIds.length,
      waveGain:State.waveGain,
      hasLimiter,
      limiterLabel,
      canHideTrack:Boolean(rowLaneId),
      hiddenPeersCount:rowHideInfo.hiddenCount,
    },{
      revealSource:()=>revealSourceInFolder(filePath),
      openHardLimiter:()=>openHardLimiterDialog({
        id:sourceId,
        path:filePath,
        name:sourceName,
        asset:external ? resolvedTrackTarget : null,
        target:resolvedTrackTarget,
        isPrimary:!external,
      }),
      openAudioRouting:()=>AudioRouting.openForSource(sourceId),
      hideAudioLane:()=>hideTimelineAudioLane(rowLaneId, audioRow.dataset.audioGroupName || sourceName),
      restoreHiddenAudioLanes:()=>restoreHiddenAudioLanes(rowLangKey),
      selectWave,
      setWaveGain: value => emit('timeline:waveGain', value),
    }));
    return;
  }
  /* 影片序列區塊右鍵 */
  const clipEl=e.target.closest('.clip-block');
  if(clipEl){
    e.preventDefault();
    const c=Seq.byId(clipEl.dataset.clipId); if(!c)return;
    const isLocked = c.locked || State.videoTracks[c.vtrack||0]?.locked;
    const owns=captureClipEdit(c);
    const ownsWorkspace=Project.captureWorkspaceOwnership();
    if(!isLocked) selectClip(c.id); // 右鍵即選取（高亮，之後可直接 Del / 上下鍵切換）
    const isImg = c.type==='image';
    const trimmed=c.in>0.01||c.out<c.dur-0.01;
    const pt=Media.displayTime();
    const filePath=clipSourcePath(c);
    const recognitionPath=screenTextSourcePath(c);
    // 相鄰段交換（同一視訊軌內、依時間軸順序；保留兩段之間的間距）
    const sorted=Seq.trackClips(c.vtrack||0).sort((a,b)=>a.offset-b.offset);
    const idx=sorted.indexOf(c);
    const swap=(a,b)=>{ // a=前段 b=後段
      if(!owns() || !captureClipEdit(a)() || !captureClipEdit(b)() || (a.vtrack||0)!==(b.vtrack||0)) return;
      const current=Seq.trackClips(c.vtrack||0).sort((x,y)=>x.offset-y.offset);
      if(current[current.indexOf(a)+1]!==b) return;
      const gap=b.offset-Seq.clipEnd(a), start=a.offset;
      b.offset=start; a.offset=start+Seq.len(b)+gap;
      Seq.sort(); Seq.recomputeDuration();
      recordHistory('影片段交換');
      Media.seek(Math.min(Media.displayTime(), State.duration||0));
      drawTimeline(); emit('render:videoSub'); emit('mpv:refreshSubs');
    };
    const moveTrack=(dv)=>{
      if(!owns()) return;
      const tv=(c.vtrack||0)+dv;
      if(State.videoTracks[tv]?.locked){ showToast('目標視訊軌已鎖定，無法移入'); return; }
      if(!Seq.moveToTrack(c, tv)){ showToast('目標視訊軌包含鎖定素材，無法移入'); return; }
      recordHistory('影片段移到 V'+((c.vtrack||0)+1));
      Media.seek(Math.min(Media.displayTime(), State.duration||0));
      drawTimeline(); emit('render:videoSub'); emit('mpv:refreshSubs');
    };
    const resetTrim=()=>{
      if(resetClipTrim(c)) drawTimeline();
    };
    const isFrozen = Seq.isFrozen(c);
    const clipSplitPlan = !isImg && !isFrozen && !isLocked
      ? planSceneCutClipSplits({ targetClips: [c] })
      : { cutCount: 0 };
    const playheadHitCut = !isImg && !isFrozen
      ? findRemovableSceneCutAt(pt, { maxFrames: 2, targetClip: c })
      : null;
    const playheadCutPos = !isImg && !isFrozen && !playheadHitCut
      ? resolveSceneCutClipAtTimelineTime(pt, { targetClip: c })
      : null;
    const items=buildVideoClipMenu({
      name:c.name,
      isImage:isImg,
      locked:isLocked,
      canReveal:IS_DESKTOP&&!!filePath,
      canRecognizeScreenText:IS_DESKTOP&&!!recognitionPath,
      canDetectSceneCuts:!isImg&&!isFrozen&&!!clipSceneCutSourceKey(c,State),
      canAddSceneCutAtPlayhead:playheadCutPos?.status==='inside',
      hasSceneCutAtPlayhead:!!playheadHitCut,
      sceneCutSplitCount:clipSplitPlan.cutCount,
      canSplit:Seq.editClipAt(pt)===c,
      trimmed,
      audioDetached:!!c.audioDetached,
      trackIndex:c.vtrack||0,
      hasPrevious:idx>0,
      hasNext:idx>=0&&idx<sorted.length-1,
      hasFade:c.fadeIn>0||c.fadeOut>0,
      frozen:isFrozen,
      hasLimiter:Boolean(c.hasAudioLimiter),
      limiterLabel:c.audioLimiterLabel||'',
    },{
      revealSource:()=>revealSourceInFolder(filePath),
      seekStart:()=>{ requestPointerSeek(c.offset); emit('playhead:ensure'); },
      recognizeScreenText:()=>openScreenTextRecognitionDialog(c,
        ()=>owns.isCurrent() && !Seq.isStill(c) && screenTextSourcePath(c)===recognitionPath, ownsWorkspace),
      detectSceneCuts:()=>{ if(ownsWorkspace()) emit('sceneCuts:detectClip', c); },
      addSceneCutAtPlayhead:()=>{
        if(!ownsWorkspace() || Seq.byId(c.id)!==c) return;
        const res = addManualSceneCutAtTimelineTime(Media.displayTime(), { targetClip: c });
        if(res.ok) showToast(`已新增鏡頭切點 ${secToEncore(res.time, State.fps, State.dropFrame)}`);
      },
      removeSceneCutAtPlayhead:()=>{
        if(!ownsWorkspace() || Seq.byId(c.id)!==c) return;
        const res = removeSceneCutAtTimelineTime(Media.displayTime(), { maxFrames: 2, targetClip: c });
        if(res.ok) showToast(`已刪除鏡頭切點 ${secToEncore(res.time, State.fps, State.dropFrame)}`);
      },
      splitAtPlayhead:()=>{ if(owns() && Seq.editClipAt(pt)===c) Media.splitClipAt(pt); },
      splitAtSceneCuts:()=>{ if(owns()) Media.splitClipsAtSceneCuts?.({ targetClips: [c] }); },
      editDuration:()=>showClipDuration(c),
      editSpeed:()=>showClipSpeed(c),
      freezeClip:()=>showClipFreeze(c),
      unfreezeClip:()=>{if(owns()){if(Media.playing) Media.pause();setClipFreeze(c,null);}},
      editGeometry:()=>showImageGeom(c),
      resetTrim,
      detachAudio:()=>{ if(owns()) void Media.detachClipAudio?.(c.id); },
      openHardLimiter:()=>owns() && openHardLimiterDialog({
        id:c.id,
        path:filePath,
        name:c.name,
        duration:c.dur,
        isPrimary:true,
      }),
      openAudioRouting:()=>{ if(owns()) AudioRouting.openForClip(c.id); },
      moveTrackUp:()=>moveTrack(1),
      moveTrackDown:()=>moveTrack(-1),
      swapPrevious:()=>swap(sorted[idx-1],c),
      swapNext:()=>swap(c,sorted[idx+1]),
      editFade:()=>showClipFade(c),
      editCrossfade:()=>showCrossfade(c),
      removeClip:()=>{
        if(!owns()) return;
        if(Media.removeClip(c.id)){ recordHistory('移除影片段：'+c.name); drawTimeline(); }
      },
    });
    showCtx(e.clientX,e.clientY,items);
    return;
  }
  const block=e.target.closest('.cue-block');
  const rect=tlLayer.getBoundingClientRect();
  const y=e.clientY-rect.top;
  if(!block && (e.target.closest?.('#rulerCanvas') || y<=RULER_H)){
    e.preventDefault();
    hideCtx();
    return;
  }
  if(!block){
    // 在軌道行點右鍵（y > tracksTop()）→ 生成空白字幕；只顯示音軌時不彈出新增字幕選單
    if(State.timelineTrackFilter==='audio'||y<tracksTop())return;
    e.preventDefault();
    const t=xToTime(e.clientX-rect.left);
    const tk=trackFromY(e.clientY);
    if(State.tracks[tk]?.locked){ showCtx(e.clientX,e.clientY,[{note:true,tone:'locked',label:menuLabel('lock','此軌道已鎖定')}]); return; }
    const track=State.tracks[tk],ownsWorkspace=Project.captureWorkspaceOwnership();
    showCtx(e.clientX,e.clientY,[{label:menuLabel('plus','新增空白字幕（1 秒）'),act:()=>{
      if(!ownsWorkspace() || State.tracks[tk]!==track){
        showToast('字幕軌或專案已變更，請重新開啟右鍵選單');return;
      }
      addCue(t,t+1,'',tk,{ historyLabel:'右鍵新增字幕' });
    }}]);
    return;
  }
  e.preventDefault();
  const cue=State.cues.find(c=>c.id===block.dataset.id);
  if(!cue) return;
  if(State.tracks[cue.track||0]?.locked){
    showCueMenu(e.clientX,e.clientY,cue);
    return;
  }
  if(!isSel(block.dataset.id))selectCue(block.dataset.id);
  else { setSelection({ kind:'sub', ids:State.selectedIds, primary:block.dataset.id }); refreshSelectionUI(); }
  showCueMenu(e.clientX,e.clientY);
}

/* 動作分派 */

/* ==============================================================================
   視訊片段設定與轉場互動對話框 (Clip View Modals)
   ============================================================================== */

export function showImageGeom(c){
  if(!c || Seq.byId(c.id)!==c) return;
  const canEdit=captureClipEdit(c);
  if(!canEdit()) return;
  const S=Math.round((c.scale??1)*100), X=Math.round((c.posX??0.5)*100), Y=Math.round((c.posY??0.5)*100);
  const row=(id,label,val,min,max,unit)=>
    `<div class="dlg-control-row"><label for="ig${id}">${label}</label><input type="range" id="ig${id}R" aria-label="${label}（${unit}）" min="${min}" max="${max}" step="1" value="${val}">`+
    `<span class="dlg-num-unit"><input type="number" id="ig${id}" aria-label="${label}（${unit}）" min="${min}" max="${max}" step="1" value="${val}"><span>${unit}</span></span></div>`;
  let edit;
  const current = () => session.isCurrent() && canEdit() && edit?.isCurrent();
  const restore=()=>{ if(edit?.cancel()){ emit('media:timeline'); emit('render:videoSub'); } };
  const commit=(label,patch)=>{ if(!edit?.commit(label,patch)) return; session.close({committed:true}); emit('media:timeline'); emit('render:videoSub'); };
  const syncInputs=()=>{
    const set=(id,val)=>{ const r=$('ig'+id+'R'), n=$('ig'+id); if(r)r.value=val; if(n)n.value=val; };
    set('S',Math.round((c.scale??1)*100)); set('X',Math.round((c.posX??0.5)*100)); set('Y',Math.round((c.posY??0.5)*100));
  };
  const session = openModal(`大小與位置 — ${escapeHTML(c.name||'')}`,
    `<div class="dlg-stack">`+
    row('S','大小',S,2,800,'%')+row('X','水平位置',X,0,100,'%')+row('Y','垂直位置',Y,0,100,'%')+
    (c.natW>0?`<div class="dlg-meta"><span>原始尺寸</span><strong>${c.natW} × ${c.natH}</strong></div>`:'')+
    `</div>`,
    [{label:'符合視窗',act:()=>{ if(!current()) return; edit.preview(()=>fitClipToStage(c)); syncInputs(); emit('render:videoSub'); }},
     {label:'重設',act:()=>{ if(!current()) return; commit('重設大小與位置：'+(c.name||''),{scale:1,posX:0.5,posY:0.5}); }},
     {label:'取消',act:()=>session.close()},
     {label:'套用',primary:true,enterDefault:true,act:()=>{
        if(!current()) return;
        const v=(id,d)=>{ const n=+($(('ig'+id))?.value); return Number.isFinite(n)?n:d; };
        commit('大小與位置：'+(c.name||''),{
          scale:Math.max(0.02,Math.min(8, v('S',S)/100)),
          posX:Math.max(0,Math.min(1, v('X',X)/100)),
          posY:Math.max(0,Math.min(1, v('Y',Y)/100)),
        });
     }}],
    { onDismiss:restore, onReplaced:restore });
  edit=beginGeometryEdit({target:c,owns:canEdit.isCurrent,
    beginPreview:(targets,owns)=>History.beginPreview(targets,owns,()=>session.close()),recordHistory});
  syncInputs();
  setTimeout(()=>{
    if(!current()) return;
    for(const id of ['S','X','Y']){
      const r=$('ig'+id+'R'), n=$('ig'+id); if(!r||!n) continue;
      const live=()=>{ if(!current()) return; const val=+n.value;
        edit.preview(id==='S' ? {scale:Math.max(0.02,Math.min(8,val/100))}
          : {[id==='X'?'posX':'posY']:Math.max(0,Math.min(1,val/100))});
        emit('render:videoSub'); };
      r.oninput=()=>{ n.value=r.value; live(); };
      n.oninput=()=>{ r.value=n.value; live(); };
    }
  },0);
}

// 先保留緊湊時碼語意；十進秒數須含小數點且整串有效，不把超界整數時碼改猜成秒數。
function parseDurationInput(raw){
  const time=parseTimecodeInput(raw);
  if(time!==null) return Number.isFinite(time)?time:null;
  const text=String(raw??'').trim();
  if(!text.includes('.')||!/^[+-]?(?:\d+\.\d*|\.\d+)$/.test(text)) return null;
  const seconds=Number(text);
  return Number.isFinite(seconds)?seconds:null;
}

export function showClipFade(c){
  if(!c) return;
  const owns=captureClipEdit(c);
  if(!owns()) return;
  const current=()=>session.isCurrent() && owns();
  const len=Math.max(0.1, Seq.len(c));
  const maxF=Math.max(0.1, +len.toFixed(1));
  const fi=Math.min(+(c.fadeIn||0), maxF), fo=Math.min(+(c.fadeOut||0), maxF);
  const session=openModal(`淡入淡出 — ${escapeHTML(c.name||'')}`,
    `<div class="dlg-stack">`+
    `<div class="dlg-control-row"><label for="cfInV">淡入</label><input type="range" id="cfIn" aria-label="淡入時間（秒）" min="0" max="${maxF}" step="0.001" value="${fi}"><input type="text" id="cfInV" class="dlg-tc-input" aria-label="淡入時間（時:分:秒:格）" value="${secToEncore(fi, State.fps, State.dropFrame)}"></div>`+
    `<div class="dlg-control-row"><label for="cfOutV">淡出</label><input type="range" id="cfOut" aria-label="淡出時間（秒）" min="0" max="${maxF}" step="0.001" value="${fo}"><input type="text" id="cfOutV" class="dlg-tc-input" aria-label="淡出時間（時:分:秒:格）" value="${secToEncore(fo, State.fps, State.dropFrame)}"></div>`+
    `</div>`,
    [{label:'清除',act:()=>{ if(current() && setClipFade(c,0,0)) session.close({committed:true}); }},
     {label:'套用',primary:true,enterDefault:true,act:()=>{
        if(!current()) return;
        const vi = parseDurationInput($('cfInV').value);
        const vo = parseDurationInput($('cfOutV').value);
        if(vi===null || vo===null){ showToast('請輸入有效的淡入淡出時間'); return; }

        if(setClipFade(c,vi,vo)) session.close({committed:true});
     }}]);
  setTimeout(()=>{
    if(!current()) return;
    const a=$('cfIn'), b=$('cfOut'), aV=$('cfInV'), bV=$('cfOutV');
    if(aV) setupTimecodeInput(aV,{allowSeconds:true});
    if(bV) setupTimecodeInput(bV,{allowSeconds:true});
    if(a) a.oninput=()=>{ if(aV){ aV.value=secToEncore(+a.value, State.fps, State.dropFrame); aV.dispatchEvent(new Event('tc-revalidate')); } };
    if(b) b.oninput=()=>{ if(bV){ bV.value=secToEncore(+b.value, State.fps, State.dropFrame); bV.dispatchEvent(new Event('tc-revalidate')); } };
    if(aV) aV.onchange=()=>{
        const v = parseDurationInput(aV.value);
        if(v!==null) { a.value = Math.max(0, Math.min(maxF, v)); aV.value = secToEncore(+a.value, State.fps, State.dropFrame); aV.dispatchEvent(new Event('tc-revalidate')); }
    };
    if(bV) bV.onchange=()=>{
        const v = parseDurationInput(bV.value);
        if(v!==null) { b.value = Math.max(0, Math.min(maxF, v)); bV.value = secToEncore(+b.value, State.fps, State.dropFrame); bV.dispatchEvent(new Event('tc-revalidate')); }
    };
  },0);
}

export function showClipSpeed(c){
  if(!c || c.type==='image') return;
  const owns=captureClipEdit(c);
  if(!owns()) return;
  const sourceLength=c.out-c.in;
  const currentRate=Number(c.speed)>0?Number(c.speed):1;
  const controller=new AbortController();
  let preparing=false;
  let syncedDurationValue=secToEncore(Seq.len(c),State.fps,State.dropFrame);
  let lastHandledDuration=syncedDurationValue;
  let durationDirty=false;
  const speedPresetsHtml = [50, 75, 100, 150, 200].map(pct =>
    `<button type="button" class="ts-preset${Math.abs(currentRate * 100 - pct) < 0.05 ? ' active' : ''}" data-speed-preset="${pct}">${pct}%</button>`
  ).join('');
  const session=openModal(`速度與反轉 — ${escapeHTML(c.name||'')}`,
    `<div class="dlg-stack">`+
    `<div class="dlg-row" style="gap:5px;flex-wrap:wrap">${speedPresetsHtml}</div>`+
    `<div class="dlg-grid">`+
    `<div class="dlg-field"><label for="clipSpeedPercent">速度（25–400%）</label><input id="clipSpeedPercent" type="number" min="25" max="400" step="0.01" value="${+(currentRate*100).toFixed(3)}"></div>`+
    `<div class="dlg-field"><label for="clipSpeedDuration">持續時間</label><input id="clipSpeedDuration" class="dlg-tc-input" type="text" value="${syncedDurationValue}"></div>`+
    `</div>`+
    `<label class="dlg-check"><input id="clipSpeedReverse" type="checkbox" ${c.reverse?'checked':''}> <span>反轉影片（未分離原音同步反向播放）</span></label>`+
    `</div>`,
    [{label:'取消',act:()=>session.close()},
     {label:'套用',primary:true,enterDefault:true,act:async()=>{
       if(preparing||!session.isCurrent()||!owns()) return;
       const durInput=$('clipSpeedDuration');
       const spdInput=$('clipSpeedPercent');
       const durationModified=durationDirty||(durInput&&durInput.value!==syncedDurationValue);
       if(durInput?.getAttribute('aria-invalid')==='true'){
         showToast(durInput.dataset.tcError||'請輸入有效的持續時間');
         return;
       }
       if(durationModified){
         const durSec=parseDurationInput(durInput?.value);
         if(durSec===null||durSec<=0){
           showToast(durInput?.dataset?.tcError||'請輸入有效的持續時間');
           return;
         }
         if(durInput&&durInput.value!==lastHandledDuration&&spdInput){
           spdInput.value=+(sourceLength/durSec*100).toFixed(3);
           lastHandledDuration=durInput.value;
         }
       }
       const rate=Number(spdInput?.value)/100;
       if(!Number.isFinite(rate)||rate<0.25||rate>4){ showToast('速度須介於 25% 至 400%'); return; }
       const reverse=!!$('clipSpeedReverse')?.checked;
       preparing=true;
       try{
         if(reverse) showToast('正在準備反轉預覽，完成後會套用設定');
         const applied=await setClipSpeed(c,rate,reverse,{
           isCurrent:session.isCurrent,signal:controller.signal,
         });
         if(!session.isCurrent()) return;
         if(applied) session.close({committed:true});
         else if(owns()) showToast('未能完成影片預覽，設定未套用');
       }finally{preparing=false;}
     }}],{onDismiss:()=>controller.abort(),onReplaced:()=>controller.abort()});
  const speed=$('clipSpeedPercent'),duration=$('clipSpeedDuration');
  setupTimecodeInput(duration,{allowSeconds:true});
  speed?.addEventListener('input',()=>{
    const pctNum=Number(speed.value);
    document.querySelectorAll('[data-speed-preset]').forEach(btn=>{
      btn.classList.toggle('active',Math.abs(pctNum-Number(btn.dataset.speedPreset))<0.05);
    });
    const rate=pctNum/100;
    if(Number.isFinite(rate)&&rate>0&&duration){
      syncedDurationValue=secToEncore(sourceLength/rate,State.fps,State.dropFrame);
      lastHandledDuration=syncedDurationValue;
      durationDirty=false;
      duration.value=syncedDurationValue;
      duration.dispatchEvent(new Event('tc-revalidate'));
    }
  });
  document.querySelectorAll('[data-speed-preset]').forEach(btn=>{
    btn.addEventListener('click',()=>{
      if(!speed) return;
      speed.value=btn.dataset.speedPreset;
      speed.dispatchEvent(new Event('input',{bubbles:true}));
      speed.focus?.();
    });
  });
  duration?.addEventListener('input',()=>{
    durationDirty=true;
  });
  duration?.addEventListener('change',()=>{
    durationDirty=true;
    const seconds=parseDurationInput(duration.value);
    if(seconds!==null&&seconds>0){
      lastHandledDuration=duration.value;
      if(speed) speed.value=+(sourceLength/seconds*100).toFixed(3);
    }
  });
  setTimeout(()=>{if(session.isCurrent()&&owns()) speed?.focus();},0);
}

export function showClipFreeze(c){
  if(!c||c.type==='image') return;
  const owns=captureClipEdit(c);
  if(!owns()) return;
  const fps=getExactFps(c.fps||State.fps||25);
  const maximum=lastSourceFrameIndex(c.dur,fps)+1;
  const initial=Seq.isFrozen(c)?c.freezeTime:clipFreezeTarget(c,Media.displayTime());
  let preparing=false;
  const session=openModal(`固定畫面 — ${escapeHTML(c.name||'')}`,
    `<div class="dlg-stack">`+
    `<div class="dlg-field"><label for="clipFreezeFrame">來源影格（1 – ${maximum}）</label><div class="dlg-row" style="gap:6px"><input id="clipFreezeFrame" type="number" min="1" max="${maximum}" step="1" value="${Math.round(initial*fps)+1}" style="flex:1"><button type="button" id="clipFreezeAtPlayhead" title="取目前播放點對應的來源影格">取播放點影格</button></div></div>`+
    `<div id="clipFreezeTime" class="dlg-meta"></div>`+
    `</div>`,
    [{label:'取消',act:()=>session.close()},
     {label:'固定畫面',primary:true,enterDefault:true,act:async()=>{
       if(preparing||!session.isCurrent()||!owns()) return;
       const index=Number($('clipFreezeFrame')?.value);
       if(!Number.isInteger(index)||index<1||index>maximum){showToast('請輸入來源範圍內的影格');return;}
       if(Media.playing) Media.pause();
       preparing=true;
       try{
         const preview=await Media.prepareClipFreeze(c,(index-1)/fps);
         if(!session.isCurrent()||!owns()) return;
         if(!preview){showToast('無法取得來源影格，設定未套用');return;}
         if(setClipFreeze(c,preview.time,preview)) session.close({committed:true});
       }catch(error){if(session.isCurrent()) showToast('無法固定畫面：'+(error?.message||error));}
       finally{preparing=false;}
     }}]);
  const input=$('clipFreezeFrame');
  const nominalFps=c.fps||State.fps||25;
  const update=()=>{
    const sec=Math.max(0,(Number(input.value)-1)/fps);
    $('clipFreezeTime').innerHTML=`<span>來源時碼</span><b>${secToEncore(sec,nominalFps,State.dropFrame)}（${sec.toFixed(3)}s）</b>`;
  };
  input.addEventListener('input',update);
  $('clipFreezeAtPlayhead')?.addEventListener('click',()=>{
    const targetSec=clipFreezeTarget(c,Media.displayTime());
    const idx=Math.max(1,Math.min(maximum,Math.round(targetSec*fps)+1));
    input.value=String(idx);
    update();
    input.focus?.();
  });
  update();
}

export function showClipDuration(c){
  if(!c) return;
  const owns=captureClipEdit(c);
  if(!owns()) return;
  const current=()=>session.isCurrent() && owns();
  const isImg = c.type === 'image';
  const cur = Seq.len(c);
  const maxBySource = Math.max(0.001, (c.reverse?(+c.out||0):(Seq.sourceDuration(c)-(+c.in||0)))/(Number(c.speed)>0?Number(c.speed):1));
  const maxByNeighbor = Seq.maxLengthOnTrack(c);
  const maxLen = Math.min(maxBySource, maxByNeighbor);
  const limitNote = maxByNeighbor < maxBySource
    ? '（受同軌下一段起點限制）'
    : (isImg ? '（圖片可自由延長）' : '（受來源素材長度限制）');

  const session=openModal(`持續時間 — ${escapeHTML(c.name||'')}`,
    `<div class="dlg-stack">`+
    `<div class="dlg-row" style="justify-content:space-between"><label class="dlg-label" for="cdVal">持續時間</label><input type="text" id="cdVal" class="dlg-tc-input" aria-label="片段持續時間（時:分:秒:格）" value="${secToEncore(cur, State.fps, State.dropFrame)}"></div>`+
    `<div class="dlg-meta"><span>可用上限 ${limitNote}</span><b>${secToEncore(Math.min(maxLen, 359999.9), State.fps, State.dropFrame)}</b></div>`+
    `</div>`,
    [{label:'取消',act:()=>session.close()},
     {label:'套用',primary:true,enterDefault:true,act:()=>{
        if(!current()) return;
        const v = parseDurationInput($('cdVal').value);
        if(v===null || v<=0){ showToast('請輸入有效的持續時間'); return; }
        const clamped=setClipDuration(c,v);
        if(clamped===null) return;
        session.close({committed:true});
        if(clamped < v - 1e-6) showToast(`已設為可用的最長 ${secToEncore(clamped, State.fps, State.dropFrame)}`);
     }}]);
  setTimeout(()=>{ if(!current()) return; const el=$('cdVal'); if(el){ setupTimecodeInput(el,{allowSeconds:true}); el.focus(); el.select(); } },0);
}

export function showCrossfade(c){
  if(!c) return;
  const owns=captureClipEdit(c);
  if(!owns()) return;
  const current=()=>session.isCurrent() && owns();
  const prev=Seq.trackClips(c.vtrack||0).filter(x=>x!==c && x.offset < c.offset - 1e-4).sort((a,b)=>b.offset-a.offset)[0] || null;
  if(!prev){ showToast('前面沒有可溶接的片段（同一視訊軌）'); return; }
  const maxT=Math.min(Seq.len(c),Seq.len(prev));
  if(!Number.isFinite(maxT)||maxT<=0) return;
  const minT=Math.min(0.001,maxT);
  const defT=Math.min(1, maxT);
  const session=openModal(`交叉溶接 — ${escapeHTML(prev.name||'')} → ${escapeHTML(c.name||'')}`,
    `<div class="dlg-stack">`+
    `<div class="dlg-control-row"><label for="xfTV">溶接時間</label><input type="range" id="xfT" aria-label="影音溶接時間（秒）" min="${minT}" max="${maxT}" step="0.001" value="${defT}"><input type="text" id="xfTV" class="dlg-tc-input" aria-label="影音溶接時間（時:分:秒:格）" value="${secToEncore(defT, State.fps, State.dropFrame)}"></div>`+
    `</div>`,
    [{label:'取消',act:()=>session.close()},
     {label:'建立溶接',primary:true,enterDefault:true,act:()=>{
         if(!current()) return;
         const T = parseDurationInput($('xfTV').value);
         if(T===null || T<=0){ showToast('請輸入有效的溶接時間'); return; }
         if(crossfadeWithPrev(c,T,prev)) session.close({committed:true});
     }}]);
  setTimeout(()=>{
    if(!current()) return;
    const s=$('xfT'), sV=$('xfTV');
    if(sV) setupTimecodeInput(sV,{allowSeconds:true});
    if(s) s.oninput=()=>{ if(sV){ sV.value=secToEncore(+s.value, State.fps, State.dropFrame); sV.dispatchEvent(new Event('tc-revalidate')); } };
    if(sV) sV.onchange=()=>{
        const v = parseDurationInput(sV.value);
        if(v!==null) { s.value = Math.max(minT, Math.min(maxT, v)); sV.value = secToEncore(+s.value, State.fps, State.dropFrame); sV.dispatchEvent(new Event('tc-revalidate')); }
    };
  },0);
}

export {
  hideCtx,
  showCtx,
  showPlayerMenu,
  showCueMenu,
};
