import { $ } from './dom.js';
import { State, cueSuffix, cuesHistorySuffix } from './state.js';
import { effStyle, styleNumberBounds, STYLE_DEFAULTS, CUE_STYLE_KEYS, screenYToSafeFrameY, safeFrameYToScreenY, getAllPresets, getPresets, getFonts, loadFonts, ensureFontLoaded, isBuiltinPresetName, savePresets, styleSnapshot, presetIdentity, capturePresetUpdate } from './substyle.js';
import { GEOMETRY_STYLE_KEYS, planCueStyleAssignment, planTrackStyleAssignment } from './subtitle-style-engine.js';
import { applyCueStylePatch, applyTrackStylePlan, subtitleRow } from './subtitles.js';
import { History, recordHistory, syncCompareSnapshot } from './history.js';
import { openModal, closeModal, showToast } from './ui.js';
import { secToEncore } from './time.js';
import { escapeHTML, clamp } from './util.js';
import { Media } from './media.js';
import { requestPointerSeek } from './timeline-interaction-engine.js';
import { emit } from './events.js';
import { ensureProjectSaved, Project } from './project.js';
import { beginCueEdit } from './subtitle-model.js';
import { showCtx, hideCtx } from './menus.js';
import { initFontCombobox, syncFontCombobox } from './font-combobox.js';
import { initPresetCombobox, syncPresetCombobox } from './preset-combobox.js';

let renderAll, renderVideoSub, refreshMpvSubs, drawTimeline, refreshStyleSummaries, initPresetLibrary, styleChanged;

State.presetEdit = null;
let cueEditRequest = 0;
let fontImportRequest = 0;


function styleDisplayTarget(){
  // 編輯常用樣式期間：攔截樣式目標，導向獨立的草稿 (draft)
  if(State.presetEdit) return { i: State.presetEdit.trackIdx, trk: State.presetEdit.draft, cues: [], cue: null };
  const i=State.listTrack, trk=State.tracks[i];
  if(!trk) return null;
  const ids=State.selectedIds && State.selectedIds.length ? State.selectedIds
          : (State.selectedId ? [State.selectedId] : []);
  const cues=ids.length ? State.cues.filter(c=>(c.track||0)===i && ids.includes(c.id)) : [];
  return { i, trk, cues, cue: cues[0] || null };
}

function styleTargetLocked(target){
  if(State.presetEdit || !target?.cue) return false;
  return !!State.tracks[target.cue.track || 0]?.locked;
}

function styleTarget(){
  const target=styleDisplayTarget();
  if(!target || (!State.presetEdit && (!target.cues.length || styleTargetLocked(target)))) return null;
  return target;
}

function captureTrackStyleConfirmation({i,trk,cue}){
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const trackCues=State.cues.filter(c=>(c.track||0)===i);
  return {
    trackCues,
    isCurrent(){
      const currentIndex=State.tracks.indexOf(trk);
      if(!ownsWorkspace() || currentIndex<0 || trk.locked) return false;
      if(cue && (!State.cues.includes(cue) || State.tracks[cue.track||0]!==trk)) return false;
      const currentCues=new Set(State.cues.filter(c=>(c.track||0)===currentIndex));
      return currentCues.size===trackCues.length && trackCues.every(c=>currentCues.has(c));
    },
  };
}

const CUE_SOURCE_CONTROL_IDS=new Set(['tsPresetSel','tsPresetInput','tsPresetToggle','tsPresetSave','tsPresetMgr','tsResetCueStyle','tsUnify','tsUnifyExclude']);

function normalizeAngleDeg(value){
  const [lo,hi]=styleNumberBounds('angle')||[-180,180];
  const raw=Number.isFinite(value)?value:0;
  const clamped=clamp(raw,lo,hi);
  return Object.is(clamped,-0)||clamped===0?0:clamped;
}

function syncAngleDial(angle){
  const dial=$('tsAngleDial');
  if(!dial)return;
  const deg=normalizeAngleDeg(Number(angle));
  dial.style.setProperty('--angle',`${deg}deg`);
  dial.classList.toggle('is-rotated',deg!==0);
  dial.setAttribute('aria-valuenow',String(deg));
  dial.setAttribute('aria-valuetext',`${deg}°`);
}

function setStylePanelInteractivity(panel, { hasCue, editingPreset }){
  const enabled=hasCue || editingPreset;
  panel.classList.toggle('selection-disabled', !enabled);
  panel.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  panel.querySelectorAll('button, input, select, textarea').forEach(control=>{
    control.disabled=!enabled || (editingPreset && CUE_SOURCE_CONTROL_IDS.has(control.id));
  });
  syncFontCombobox();
  syncPresetCombobox();
}

function renderTrackStyle(){
  const panel=$('trackStyle'); const t=styleDisplayTarget();
  const editingPreset=!!t && !!State.presetEdit;
  const locked=styleTargetLocked(t);
  setStylePanelInteractivity(panel, { hasCue:!!t?.cues.length && !locked, editingPreset });
  if(!t){ panel.classList.add('disabled'); $('tsTitle').textContent='字幕樣式｜請先選取字幕'; return; }
  panel.classList.remove('disabled');
  const { trk, cue, cues }=t;
  const idx=cue ? State.cues.filter(c=>(c.track||0)===State.listTrack).indexOf(cue)+1 : 0;
  const multi=cues.length>1;
  const st=effStyle(cue, trk); // 生效值（缺欄位以預設後援）
  const mixedKeys=new Set();
  if(multi && !editingPreset){
    const peerStyles=cues.map(c=>effStyle(c,trk));
    for(const key of CUE_STYLE_KEYS){
      const baseVal=peerStyles[0][key];
      const norm=v=>typeof v==='string'?v.toLowerCase():(typeof v==='number'?Math.round(v*1000)/1000:Boolean(v));
      const bNorm=norm(baseVal);
      if(peerStyles.some(ps=>norm(ps[key])!==bNorm)) mixedKeys.add(key);
    }
  }
  const labelStr = editingPreset ? `編輯常用樣式：${State.presetEdit.name}`
                           : locked ? '字幕樣式｜軌道已鎖定'
                           : multi ? `已選 ${cues.length} 句${mixedKeys.size ? `（混用 ${mixedKeys.size} 項）` : `（第 ${idx} 句）`}`
                           : cue ? `第 ${idx} 句樣式` : '字幕樣式｜請先選取字幕';
  $('tsTitle').textContent = labelStr;
  $('tsTitle').title = multi ? `同時套用至已選 ${cues.length} 句${mixedKeys.size ? `；標示虛線框者表示各句目前數值不同` : ''}`
                     : '';
  panel.classList.toggle('per-cue', !!cue);
  const resetBtn=$('tsResetCueStyle');
  if(resetBtn){
    const hasCustomOverride=!editingPreset && !locked && cues.some(c=>c.style && Object.keys(c.style).length>0);
    resetBtn.hidden=!hasCustomOverride;
  }
  const FIELD_MIX_MAP=[
    ['tsSize','fontSize'],['tsColor','color'],['tsPosX','posX'],['tsPosY','posY'],['tsAngle','angle'],['tsAngleDial','angle'],
    ['tsOutline','outline'],['tsOutlineColor','outlineColor'],['tsShadow','shadow'],
    ['tsSpacing','letterSpacing'],['tsLineSp','lineSpacing'],['tsBgColor','bgColor'],['tsBgAlpha','bgAlpha'],
    ['tsFont','font'],['tsBold','bold'],['tsItalic','italic'],['tsVertical','vertical'],['tsBgBox','bgBox'],
    ['tsAlign','align'],['tsValign','valign'],
  ];
  for(const [elId,key] of FIELD_MIX_MAP){
    $(elId)?.classList.toggle('is-mixed',mixedKeys.has(key));
  }
  $('tsFontCombobox')?.classList.toggle('is-mixed',mixedKeys.has('font'));
  const setV=(id,v)=>{ const el=$(id); if(el&&document.activeElement!==el) el.value=v; };
  const setPressed=(button,pressed)=>{
    if(!button)return;
    button.classList.toggle('active',pressed);button.setAttribute('aria-pressed',String(pressed));
  };
  $('tsSize')?.setAttribute('aria-label','字幕字級（px）');
  setV('tsSize',st.fontSize); setV('tsColor',(st.color||'#ffffff').toLowerCase());
  setV('tsPosX',(st.posX!=null?st.posX:STYLE_DEFAULTS.posX).toFixed(1));
  setV('tsPosY',screenYToSafeFrameY(st.posY!=null?st.posY:STYLE_DEFAULTS.posY).toFixed(1)); // X＝畫面百分比，Y＝0%～100% 安全框對齊刻度
  setV('tsAngle',st.angle);
  syncAngleDial(st.angle);
  setV('tsOutline',st.outline); setV('tsOutlineColor',st.outlineColor); setV('tsShadow',st.shadow);
  setV('tsSpacing',st.letterSpacing); setV('tsLineSp',st.lineSpacing);
  setV('tsBgColor',st.bgColor); setV('tsBgAlpha',Math.round(st.bgAlpha*100));
  // 字型不在清單時動態補一個 option（舊專案存過已移除／改名的字型；不補的話下拉會顯示
  // 別的字型，看起來像被偷改）
  const fsel=$('tsFont');
  if(fsel){ if(![...fsel.options].some(o=>o.value===st.font||o.text===st.font)){
      const o=document.createElement('option'); o.text=st.font; o.value=st.font; fsel.appendChild(o); }
    if(document.activeElement!==fsel) fsel.value=st.font; }
  syncFontCombobox();
  for(const [id,key] of [['tsBold','bold'],['tsItalic','italic'],['tsVertical','vertical'],['tsBgBox','bgBox']]){
    const button=$(id);setPressed(button,!!st[key]);
    if(button?.title)button.setAttribute('aria-label',button.title);
  }
  panel.querySelectorAll('.ts-preset[data-ts-size]').forEach(button=>{
    setPressed(button,+button.dataset.tsSize===st.fontSize);
    button.setAttribute('aria-label',`字幕字級 ${button.dataset.tsSize} px`);
  });
  setV('tsAlign', st.align||'center'); setV('tsValign', st.valign||'bottom');
  // 底色未啟用時把色框/透明度變暗（消除「改了 bgColor 卻沒反應」的困惑——需先按「底」）
  const bgOn=!!st.bgBox; ['tsBgColor','tsBgAlpha'].forEach(id=>{ const el=$(id); if(el){ el.style.opacity=bgOn?'1':'.4'; el.title=(el.title||'').replace(/（未啟用.*$/,'')+(bgOn?'':'（未啟用：先按「底」）'); } });
  panel.querySelectorAll('.ts-clr').forEach(button=>setPressed(button,button.dataset.color===(st.color||'').toLowerCase()));
  // 常用樣式下拉重建
  const psel=$('tsPresetSel');
  if(psel){
    const cur=psel.value; 
    let html = '<option value="">— 套用 —</option>';
    const list = getAllPresets();
    const groups = new Map();
    const orphans = [];
    for (const p of list) {
      if (p.builtin) {
        orphans.push({ val: presetIdentity(p), text: p.name });
        continue;
      }
      if (p.group) {
        if (!groups.has(p.group)) groups.set(p.group, []);
        groups.get(p.group).push({ val: presetIdentity(p), text: p.name });
      } else {
        orphans.push({ val: presetIdentity(p), text: p.name });
      }
    }
    for (const o of orphans) html += `<option value="${escapeHTML(o.val)}">${escapeHTML(o.text)}</option>`;
    for (const [g, entries] of groups) {
      html += `<optgroup label="📁 ${escapeHTML(g)}">`;
      for (const o of entries) html += `<option value="${escapeHTML(o.val)}">${escapeHTML(o.text)}</option>`;
      html += `</optgroup>`;
    }
    psel.innerHTML = html; 
    psel.value=cur||''; 
  }
  syncPresetCombobox();
}

async function startInlineEdit(block,c){
  const request = ++cueEditRequest;
  const track = State.tracks[c.track || 0];
  await ensureProjectSaved();
  if (request !== cueEditRequest || !block.isConnected || State.cues.find(item=>item.id===c.id)!==c || State.tracks[c.track||0]!==track) return;
  const owner=beginCueEdit(c);
  if(!owner) return;
  hideCtx();
  const ed=document.createElement('textarea'); ed.className='cue-inline-edit'; ed.value=c.text||'';
  const r=block.getBoundingClientRect(), lr=$('tlLayer').getBoundingClientRect();
  ed.style.left=(r.left-lr.left)+'px'; ed.style.top=(r.top-lr.top)+'px';
  ed.style.width=Math.max(90,r.width)+'px'; ed.style.minHeight=r.height+'px';
  $('tlLayer').appendChild(ed); ed.focus(); ed.select();
  let done=false;
  const commit=(save)=>{
    if(done)return;
    done=true;
    const value=ed.value;
    ed.remove();
    if(!save || !owner.commit({text:value}).ok) owner.cancel();
  };
  ed.addEventListener('keydown',ev=>{ ev.stopPropagation();
    if(ev.isComposing || ev.keyCode===229) return;
    if(ev.key==='Enter'&&!ev.shiftKey){ ev.preventDefault(); commit(true); }
    else if(ev.key==='Escape'){ ev.preventDefault(); commit(false); } });
  ed.addEventListener('blur',()=>commit(true));
  ed.addEventListener('mousedown',ev=>ev.stopPropagation());
  ed.addEventListener('dblclick',ev=>ev.stopPropagation());
}

async function openCueEditModal(c){
  const request = ++cueEditRequest;
  const track = State.tracks[c.track || 0];
  await ensureProjectSaved();
  if (request !== cueEditRequest || State.cues.find(item=>item.id===c.id)!==c || State.tracks[c.track||0]!==track) return;
  const owner=beginCueEdit(c);
  if(!owner) return;
  const ownsCue = () => request===cueEditRequest && owner.isCurrent();
  const current = () => session.isCurrent() && ownsCue();
  const orig=c.text||'';
  const trackIdx=c.track||0;
  const trackName=State.tracks[trackIdx]?.name||'';
  const cueNumber=State.cues.filter(cue=>(cue.track||0)===trackIdx).indexOf(c)+1;
  const timecode=value=>c.timed===false || !Number.isFinite(value) ? '--:--:--:--' : secToEncore(value,State.fps,State.dropFrame);
  // 和字幕字數限制相同，空白、換行不計；以 Unicode 字元避免 emoji 被拆成兩個 UTF-16 單位。
  const countText=text=>Array.from(String(text).replace(/\s/gu,'')).length+' 字';
  const doConfirm=()=>{
    if(!current()) return;
    const ta=$('cueEditTa');
    if(!ta) return;
    let val=ta.innerText;
    if(val.endsWith('\n') && !orig.endsWith('\n')) val=val.slice(0,-1);
    const result=owner.commit({text:val});
    if(result.ok) session.close({committed:true});
  };
  const session = openModal('修改字幕文字',
    `<div class="cue-edit-dialog">`+
    `<div class="cue-edit-meta"><span class="cue-edit-track">${escapeHTML(trackName)}</span><span class="cue-edit-number">第 ${cueNumber} 句</span></div>`+
    `<div class="cue-edit-timecodes"><span>IN <time id="cueEditIn">${timecode(c.start)}</time></span><span>OUT <time id="cueEditOut">${timecode(c.end)}</time></span></div>`+
    `<section class="cue-edit-section" aria-labelledby="cueEditOrigLabel"><div class="cue-edit-heading"><span id="cueEditOrigLabel">原文</span><span id="cueEditOrigCount" class="cue-edit-count" title="不含空白與換行">${countText(orig)}</span><button type="button" id="cueEditCopy" aria-label="複製原文">複製</button></div>`+
    `<div id="cueEditOrig" class="cue-edit-text cue-edit-original" role="textbox" aria-readonly="true" aria-multiline="true" aria-labelledby="cueEditOrigLabel" tabindex="0">${escapeHTML(orig)}</div></section>`+
    `<section class="cue-edit-section" aria-labelledby="cueEditLabel"><div class="cue-edit-heading"><span id="cueEditLabel">修改文字</span><span id="cueEditCount" class="cue-edit-count" title="不含空白與換行" aria-live="polite">${countText(orig)}</span></div>`+
    `<div id="cueEditTa" class="cue-edit-text" contenteditable="true" role="textbox" aria-multiline="true" aria-labelledby="cueEditLabel" aria-describedby="cueEditCount" title="Enter 確認 · Shift+Enter 換行 · Ctrl+Enter 於播放點切分"></div></section></div>`,
    [{label:'確認',primary:true,enterDefault:true,act:doConfirm},{label:'取消',act:()=>session.close()}],
    { keepVideo:true, onDismiss:owner.cancel, onReplaced:owner.cancel }); // 對話框靠右停、遮罩透明、不隱藏 mpv → 編輯時看得到後面的畫面
  // seek 到這句的起點，讓後面顯示的正是這句對應的畫面（方便對著影像改字）
  try{ if(c.timed!==false && Number.isFinite(c.start)) requestPointerSeek(c.start); }catch(e){}
  setTimeout(()=>{
    if(!current()) return;
    const ta=$('cueEditTa');
    if(ta){
      ta.dataset.orig=orig;
      ta.innerHTML=escapeHTML(orig).replace(/\n/g, '<br>');
      ta.addEventListener('input',()=>{if(current()) $('cueEditCount').textContent=countText(ta.innerText);});
      ta.focus();
      try { const r = document.createRange(), s = window.getSelection(); r.selectNodeContents(ta); s.removeAllRanges(); s.addRange(r); } catch (_) {}
      
      ta.addEventListener('keydown',e=>{
      if(!current()) return;
      if(e.isComposing || e.keyCode===229){ e.stopPropagation(); return; }
      if(e.key==='Enter'){
        e.stopPropagation();
        if(e.repeat && !e.shiftKey){e.preventDefault();return;}
      }
      if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){
        e.preventDefault();
        const sel=window.getSelection();
        if(!sel.rangeCount)return;
        const range=sel.getRangeAt(0).cloneRange();
        range.collapse(true);
        const MARK='\x01';
        const markerNode=document.createTextNode(MARK);
        range.insertNode(markerNode);
        let raw=ta.innerText;
        markerNode.parentNode.removeChild(markerNode);
        let markerPos=raw.indexOf(MARK);
        if(markerPos<0) markerPos=raw.length;
        let full=raw.replace(MARK,'');
        if(full.endsWith('\n')&&!orig.endsWith('\n')){
          full=full.slice(0,-1);
          if(markerPos>full.length) markerPos=full.length;
        }
        const textBefore=full.slice(0,markerPos);
        const textAfter=full.slice(markerPos);
        const result=owner.split({
          textBefore,
          textAfter,
          timelineTime:Media.displayTime(),
        });
        if(!result.ok)return;
        const nc=result.cue;
        session.close({committed:true});
        setTimeout(()=>{
          if(request!==cueEditRequest || $('modalBg')?.classList.contains('show') || !State.cues.includes(nc)) return;
          const nr=subtitleRow(nc.id);
          if(nr)nr.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,view:window}));
        },30);
      } else if(e.key==='Enter'&&!e.shiftKey&&!e.altKey){e.preventDefault();doConfirm();}
    });
    }
    const copyBtn=$('cueEditCopy');
    if(copyBtn) copyBtn.addEventListener('click',async()=>{
      if(!current()) return;
      try {
        await navigator.clipboard.writeText(orig);
        if(!current()) return;
        copyBtn.textContent='已複製';
        setTimeout(()=>{if(current()) copyBtn.textContent='複製';},1500);
      } catch(_) {
        if(current()) showToast('複製失敗，請選取原文後使用 Ctrl+C');
      }
    });
  },30);
}


export function bindStylePanelEvents(deps) {
  renderAll = deps.renderAll;
  renderVideoSub = deps.renderVideoSub;
  refreshMpvSubs = deps.refreshMpvSubs;
  drawTimeline = deps.drawTimeline;
  refreshStyleSummaries = deps.refreshStyleSummaries;
  styleChanged = deps.styleChanged;
  initPresetLibrary = deps.initPresetLibrary;

let _tsSetTimer = null;
let _tsSetOwner = null;
let _tsSetTarget = null;
let _tsDialDragging = false;
  const scheduleTsSetFlush = () => {
    clearTimeout(_tsSetTimer);
    if (_tsDialDragging) return;
    _tsSetTimer = setTimeout(() => { _tsSetOwner = null; _tsSetTarget = null; }, 500);
  };
  const tsSet=(k,v)=>{
    const t=styleTarget(); if(!t)return;
    const changed = t.cues.length
      ? t.cues.reduce((anyChanged, cue) => applyCueStylePatch(cue, { [k]: v }) || anyChanged, false)
      : t.trk[k] !== v;
    if(!t.cues.length && changed) t.trk[k]=v;
    if(k==='angle') syncAngleDial(v);
    if(!changed) return;
    styleChanged();
    // History 立即擁有這筆已提交輸入；只能合併仍是目前 head 的那一步。
    // timer 只關閉輸入批次，不能遲到後再讀已包含其他操作的 State。
    const sameTarget=_tsSetTarget?.trk===t.trk && _tsSetTarget.cues.length===t.cues.length
      && t.cues.every(c=>_tsSetTarget.cues.includes(c));
    const historyLabel = State.presetEdit
      ? `修改常用樣式草稿${State.presetEdit.name ? '：' + State.presetEdit.name : ''}`
      : '修改字幕樣式' + cuesHistorySuffix(t.cues, t.trk);
    _tsSetOwner = History.recordCoalesced(historyLabel, sameTarget ? _tsSetOwner : null);
    _tsSetTarget={trk:t.trk,cues:[...t.cues]};
    syncCompareSnapshot();
    scheduleTsSetFlush();
  };
  // 座標輸入：X 與 Y 皆為 0～100%，其中 Y 採安全框對齊刻度（10%=白框上緣、20%=黃框上緣、50%=正中、80%=黃框下緣、90%=白框下緣）
  ['tsPosX','tsPosY'].forEach(id=>{
    const isX = id==='tsPosX', key = isX ? 'posX' : 'posY';
    const el = $(id);
    if (!el) return;
    el.min = '0';
    el.max = '100';
    el.addEventListener('input',e=>{
      const raw = String(e.target.value ?? '').trim();
      if (raw === '') return;
      const num = Number(raw);
      if (!Number.isFinite(num)) return;
      tsSet(key, isX ? clamp(num, 0, 100) : safeFrameYToScreenY(clamp(num, 0, 100)));
    });
    el.addEventListener('blur',()=>{ renderTrackStyle(); });
    el.addEventListener('keydown',e=>{ if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();e.target.blur();} });
  });
  $('tsColor').addEventListener('input',e=>tsSet('color', e.target.value));
  const tsNum=(id,k)=>{ const el=$(id); if(!el)return;
    const [lo,hi]=styleNumberBounds(k);
    el.min=lo; el.max=hi;
    el.addEventListener('input',e=>tsSet(k, clamp(+e.target.value, lo, hi)));
    el.addEventListener('keydown',e=>{ if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();e.target.blur();} }); };
  const tsToggle=(id,k)=>{ const el=$(id); if(!el)return;
    el.addEventListener('click',()=>{
      const t=styleTarget(); if(!t)return;
      const cur=effStyle(t.cue, t.trk);
      const next=!cur[k];
      tsSet(k, next);
      if(k==='bgBox' && next && (cur.bgAlpha == null || cur.bgAlpha === 0.3)){
        tsSet('bgAlpha', 0.5);
      }
    }); };
  tsNum('tsSize','fontSize'); tsNum('tsOutline','outline'); tsNum('tsShadow','shadow');
  tsNum('tsAngle','angle'); // 旋轉角度（度，順時針為正；繞錨點）
  const angleDial=$('tsAngleDial');
  if(angleDial){
    const applyAngleFromControl=(nextDeg)=>{
      const deg=normalizeAngleDeg(nextDeg);
      const input=$('tsAngle');
      if(input) input.value=String(deg);
      syncAngleDial(deg);
      tsSet('angle',deg);
    };
    const angleFromPointer=(ev,minRadius=0)=>{
      const rect=angleDial.getBoundingClientRect();
      const cx=rect.left+rect.width/2, cy=rect.top+rect.height/2;
      const dx=ev.clientX-cx, dy=ev.clientY-cy;
      if(Math.hypot(dx,dy)<minRadius) return null;
      let deg=Math.atan2(dx,-dy)*180/Math.PI; // 12 點鐘為 0°，順時針為正
      deg=ev.shiftKey ? Math.round(deg/15)*15 : Math.round(deg);
      return normalizeAngleDeg(deg);
    };
    let activePointerId=null;
    const endDialDrag=(ev)=>{
      if(activePointerId===null) return;
      if(ev && ev.pointerId!=null && ev.pointerId!==activePointerId) return;
      const pid=activePointerId;
      activePointerId=null;
      _tsDialDragging=false;
      angleDial.classList.remove('is-dragging');
      try{ if(angleDial.hasPointerCapture?.(pid)) angleDial.releasePointerCapture(pid); }catch(_){}
      scheduleTsSetFlush();
    };
    angleDial.addEventListener('pointerdown',ev=>{
      if(ev.button!==0 || angleDial.disabled || !styleTarget()) return;
      ev.preventDefault();
      const angleInput=$('tsAngle');
      if(document.activeElement===angleInput) angleInput.blur();
      activePointerId=ev.pointerId??0;
      _tsDialDragging=true;
      clearTimeout(_tsSetTimer);
      angleDial.classList.add('is-dragging');
      try{ angleDial.setPointerCapture?.(activePointerId); }catch(_){}
      const deg=angleFromPointer(ev,2);
      if(deg!==null) applyAngleFromControl(deg);
    });
    angleDial.addEventListener('pointermove',ev=>{
      if(activePointerId===null || (ev.pointerId!=null && ev.pointerId!==activePointerId)) return;
      if(!styleTarget()){ endDialDrag(ev); return; }
      const deg=angleFromPointer(ev,0.5);
      if(deg!==null) applyAngleFromControl(deg);
    });
    angleDial.addEventListener('pointerup',endDialDrag);
    angleDial.addEventListener('pointercancel',endDialDrag);
    angleDial.addEventListener('lostpointercapture',endDialDrag);
    angleDial.addEventListener('dblclick',ev=>{
      if(angleDial.disabled || !styleTarget()) return;
      ev.preventDefault();
      applyAngleFromControl(0);
    });
    angleDial.addEventListener('keydown',ev=>{
      if(angleDial.disabled || !styleTarget()) return;
      const t=styleTarget();
      const cur=normalizeAngleDeg(effStyle(t.cue,t.trk).angle);
      const step=ev.shiftKey ? 15 : 1;
      let next=null;
      if(ev.key==='ArrowRight'||ev.key==='ArrowUp') next=cur+step;
      else if(ev.key==='ArrowLeft'||ev.key==='ArrowDown') next=cur-step;
      else if(ev.key==='Home'||ev.key==='0') next=0;
      if(next===null) return;
      ev.preventDefault();
      ev.stopPropagation();
      applyAngleFromControl(next);
    });
  }
  tsNum('tsSpacing','letterSpacing'); tsNum('tsLineSp','lineSpacing');
  $('tsOutlineColor').addEventListener('input',e=>tsSet('outlineColor',e.target.value));
  $('tsBgColor').addEventListener('input',e=>tsSet('bgColor',e.target.value));
  $('tsBgAlpha').addEventListener('input',e=>tsSet('bgAlpha', clamp(+e.target.value,0,100)/100));
  $('tsBgAlpha').addEventListener('keydown',e=>{ if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();e.target.blur();} });
  tsToggle('tsBold','bold'); tsToggle('tsItalic','italic');
  tsToggle('tsVertical','vertical'); tsToggle('tsBgBox','bgBox');
  // 字型只從 font/ 掃出來的清單選（v4.34.4 拿掉「自訂…」——手打系統字型名匯出時常配不到，
  // 見鐵律 §0.3；要多一個字型就往 font/ 放一個資料夾）
  $('tsFont').addEventListener('change', async e => {
    const request=++fontImportRequest;
    if (e.target.value === '__custom') {
      const target=styleTarget(), ownsWorkspace=Project.captureWorkspaceOwnership();
      const current=()=>{
        const selected=styleTarget();
        return request===fontImportRequest && ownsWorkspace() && target && selected && selected.trk===target.trk
          && selected.cues.length===target.cues.length && target.cues.every(c=>selected.cues.includes(c) && State.cues.includes(c));
      };
      if (!window.subtool) {
        showToast('網頁版無法直接匯入字型檔案。請使用桌面版。');
        e.target.value = effStyle().font || STYLE_DEFAULTS.font;
        syncFontCombobox();
        return;
      }
      const imported = await window.subtool.importFont();
      if (imported) {
        await loadFonts(true); // Reload fonts list
        // Update font select HTML
        const sel = $('tsFont');
        sel.innerHTML = getFonts().map(f=>`<option value="${escapeHTML(f.name)}">${escapeHTML(f.name)}</option>`).join('') + '<option value="__custom">匯入自訂字型...</option>';
        if(current()) { sel.value = imported; tsSet('font', imported); }
        renderTrackStyle();
      } else {
        if(current()) renderTrackStyle();
      }
      return;
    }
    void ensureFontLoaded(e.target.value);
    tsSet('font', e.target.value);
  });
  // 常用樣式庫：存 / 套用 / 管理（跨專案，存 config）
  // 正常模式只接受已選取字幕；編輯常用樣式時則寫入明確建立的 draft，不再默默回退到整軌。
  $('tsPresetSave').addEventListener('click',()=>{
    const t=styleTarget(); if(!t)return;
    const curSt = effStyle(t.cue, t.trk);
    const isSameAsDefault = Object.keys(STYLE_DEFAULTS).every(k => 
      (STYLE_DEFAULTS[k]) === (curSt[k] != null ? curSt[k] : STYLE_DEFAULTS[k])
    );
    if (isSameAsDefault) {
      showToast('目前樣式與「預設」完全相同，無須儲存。');
      return;
    }
    
    let saving = false;
    async function doSave(session, write, name, ownsInput = () => true) {
      if(!session.isCurrent() || saving) return;
      saving = true;
      const result = await write();
      saving = false;
      if(!session.isCurrent()) return;
      if(!result.ok || result.presets !== getPresets()) {
        showToast(result.reason === 'save-failed' ? '常用樣式儲存失敗，請重試' : '樣式庫已變更，請重新確認儲存');
        return;
      }
      renderTrackStyle(); refreshStyleSummaries();
      if(!ownsInput()) return;
      showToast('已儲存常用樣式：'+name);
      session.close({committed:true});
    }
    function promptSaveModal(defGroup, defName) {
        const groups = [...new Set(getPresets().filter(p=>p.group).map(p=>p.group))];
        const groupOpts = groups.map(g => `<option value="${escapeHTML(g)}">`).join('');
        
        const session = openModal('存為常用樣式',
          `<div class="dlg-stack">`+
          `<div class="dlg-field"><label for="__presetGroup">資料夾（選填）</label><input type="text" id="__presetGroup" list="__presetGroupList" value="${escapeHTML(defGroup)}"></div>`+
          `<datalist id="__presetGroupList">${groupOpts}</datalist>`+
          `<div class="dlg-field"><label for="__presetName">樣式名稱</label><input type="text" id="__presetName" value="${escapeHTML(defName)}"></div>`+
          `</div>`,
          [
            { label: '儲存', primary: true, enterDefault: true, act: () => {
              if(!session.isCurrent() || saving) return;
              const grp = ($('__presetGroup')?.value || '').trim();
              const nm = ($('__presetName')?.value || '').trim();
              if(!nm) { showToast('名稱不可為空'); return; }
              if(isBuiltinPresetName(nm)){ showToast('這是內建樣式的保留名稱，請換一個'); return; }
              const list=getPresets();
              const existing=list.find(p=>p.name===nm && (p.group||'')===grp);
              const style=styleSnapshot(curSt);
              if(existing) {
                const update=capturePresetUpdate(existing);
                const confirmSession=openModal('名稱已存在', `<div>此資料夾已有「${escapeHTML(nm)}」，是否覆蓋？</div>`, [
                  {label:'取消',act:()=>confirmSession.close()},
                  {label:'更改名稱',act:()=>{if(confirmSession.isCurrent() && !saving) promptSaveModal(grp,nm);}},
                  {label:'覆蓋',primary:true,danger:true,act:()=>doSave(confirmSession,()=>update({style}),nm)},
                ]);
              } else {
                doSave(session,()=>savePresets([...getPresets(),{name:nm,group:grp,style}],{rollbackOnFailure:true}),nm,
                  ()=>($('__presetName')?.value || '').trim()===nm && ($('__presetGroup')?.value || '').trim()===grp);
              }
            }},
            { label: '取消', act: () => session.close() }
          ]
        );
        setTimeout(() => { if(!session.isCurrent()) return; const el = $('__presetName'); if(el){ el.focus(); el.select(); } }, 30);
    }
    promptSaveModal('', t.trk.name+' 樣式');
  });
  $('tsPresetSel').addEventListener('change',e=>{
    const t=styleTarget(), v=e.target.value; e.target.value='';
    if(!v||!t)return;
    const p=getAllPresets().find(x=>presetIdentity(x)===v); if(!p)return;
    const style={...STYLE_DEFAULTS,...p.style};
    const changed = t.cues.length
      ? t.cues.reduce((anyChanged, cue) => applyCueStylePatch(cue, style) || anyChanged, false)
      : Object.keys(style).some(key => t.trk[key] !== style[key]);
    if(!t.cues.length && changed) Object.assign(t.trk, style);
    if(!changed) return;
    styleChanged(); recordHistory('套用常用樣式：'+v+cuesHistorySuffix(t.cues, t.trk));
  });
  /* 常用樣式庫（管理視窗、編輯模式、匯入匯出）：見 initPresetLibrary()。
     這一段與樣式面板的接線互不相干，抽出來讓 initUI 只剩面板本身。 */
  initPresetLibrary();
  $('tsResetCueStyle')?.addEventListener('click',()=>{
    const t=styleTarget(); if(!t || State.presetEdit || !t.cues.length) return;
    let count=0;
    for(const c of t.cues){
      if(c.style && Object.keys(c.style).length>0){
        c.style=null;
        count++;
      }
    }
    if(!count) return;
    styleChanged(); drawTimeline();
    recordHistory('還原軌道預設樣式'+cuesHistorySuffix(t.cues,t.trk));
    showToast(count>1?`已將 ${count} 句還原為軌道預設樣式`:'已還原為軌道預設樣式');
  });
  /* 全軌套用：清掉本軌所有「逐句樣式覆蓋」，讓每句都回到軌道樣式。
     ── 軌道樣式本來就是全軌生效；唯一會脫隊的就是設過覆蓋的句子（列表標 ✱ 自訂）。
        本鈕＝那些句子的一鍵歸隊，而非「把樣式複製到每一句」。 */
  $('tsUnify')?.addEventListener('click',()=>{
    const t=styleTarget(); if(!t)return;
    const { i, trk, cue }=t;
    const confirmation=captureTrackStyleConfirmation(t);
    const others=confirmation.trackCues.filter(c=>c!==cue);
    const ovs=others.filter(c=>c.style && Object.keys(c.style).length).length;
    const st=effStyle(cue, trk);
    const idx=cue ? State.cues.filter(c=>(c.track||0)===i).indexOf(cue)+1 : 0;
    const 來源 = cue ? `第 ${idx} 句` : '目前';
    if(!others.length){ showToast('本軌只有這一句'); return; }
    const session=openModal('全軌套用', `<div class="dlg-stack">`+
      `<p>將 <b style="color:var(--accent)">${來源}樣式</b>（含座標與角度）套用至「${escapeHTML(trk.name)}」共 <b>${others.length+(cue?1:0)} 句</b>。</p>`+
      (ovs ? `<div class="dlg-warn">將覆蓋其中 <b>${ovs}</b> 句的自訂樣式。</div>` : '')+
      `</div>`,
       [{label:'取消',act:()=>session.close()},{label:`套用到全部 ${others.length+(cue?1:0)} 句`,primary:true,enterDefault:true,act:()=>{
         if(!session.isCurrent()) return;
         if(!confirmation.isCurrent()){
           session.close();showToast('軌道或字幕範圍已變更，請重新確認全軌套用');return;
         }
         session.close({committed:true});
         // 生效樣式寫進軌道共同基準，逐句 override 由同一份 plan 最小化。
         applyTrackStylePlan(trk, confirmation.trackCues, st);
         styleChanged(); drawTimeline(); // 摘要就地更新（捲動位置留在原處）；時間軸重畫掉 ✱ 標記
        recordHistory('全軌套用（'+來源+' → 全軌）');
        showToast('已把'+來源+'的樣式套用到整條軌道');
      }}]);
  });

  $('tsUnifyExclude')?.addEventListener('click',()=>{
    const t=styleTarget(); if(!t)return;
    const { i, trk, cue }=t;
    const confirmation=captureTrackStyleConfirmation(t);
    const others=confirmation.trackCues.filter(c=>c!==cue);
    const ovs=others.filter(c=>c.style && Object.keys(c.style).length).length;
    const st=effStyle(cue, trk);
    const idx=cue ? State.cues.filter(c=>(c.track||0)===i).indexOf(cue)+1 : 0;
    const 來源 = cue ? `第 ${idx} 句` : '目前';
    if(!others.length){ showToast('本軌只有這一句'); return; }
    const session=openModal('全軌套用-排除座標', `<div class="dlg-stack">`+
      `<p>將 <b style="color:var(--accent)">${來源}外觀樣式</b> 套用至「${escapeHTML(trk.name)}」共 <b>${others.length+(cue?1:0)} 句</b>（保留原座標與角度）。</p>`+
      (ovs ? `<div class="dlg-warn">將更新其中 <b>${ovs}</b> 句的自訂外觀。</div>` : '')+
      `</div>`,
       [{label:'取消',act:()=>session.close()},{label:`套用到全部 ${others.length+(cue?1:0)} 句`,primary:true,enterDefault:true,act:()=>{
         if(!session.isCurrent()) return;
         if(!confirmation.isCurrent()){
           session.close();showToast('軌道或字幕範圍已變更，請重新確認全軌套用');return;
         }
         session.close({committed:true});
         applyTrackStylePlan(trk, confirmation.trackCues, st, GEOMETRY_STYLE_KEYS);

         styleChanged(); drawTimeline();
        recordHistory('全軌套用-排除座標（'+來源+' → 全軌）');
        showToast('已套用樣式（保留原座標與角度）');
      }}]);
  });
  // 大小快捷鈕 / 顏色色票 — 委派點擊；一律經 tsSet（選取句 or 整軌）
  $('trackStyle').addEventListener('click',e=>{
    const sz=e.target.closest('.ts-preset[data-ts-size]');
    if(sz){ tsSet('fontSize', +sz.dataset.tsSize); return; }
    const cl=e.target.closest('.ts-clr');
    if(cl) tsSet('color', cl.dataset.color);
  });
  // 對齊改下拉（v4.32.2）：左右／上下＝多行多句彼此的對齊方式；位置一律由 X/Y 數值決定
  $('tsAlign')?.addEventListener('change',e=>tsSet('align', e.target.value));
  $('tsValign')?.addEventListener('change',e=>tsSet('valign', e.target.value));
  initFontCombobox();
  initPresetCombobox();
}

export const StylePanelController = {
  renderTrackStyle,
  styleTarget,
  openCueEditModal,
  startInlineEdit,
  bindStylePanelEvents
};
