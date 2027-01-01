/* ==============================================================================
   SUB Tool — Module Architecture Protection ("src/notes.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作。
============================================================================== */
/* SUB Tool — 備註面板（時間點標記）
   每條 note = {id,time,text,done,category}，存於 State.notes 並隨專案存檔。
   類別：note（備註用 V）、card（字卡用 M）、translate（翻譯用 N），可隨時單筆／批次互轉。
   功能：新增(記下目前播放點)、分類篩選、內嵌編輯時間/文字、多選(Ctrl+左鍵加選/切換、Ctrl+右鍵取消該項、Shift+左鍵範圍)、
   右鍵批次轉類/編輯/標記/刪除、播放中高亮最接近的 note(updateNoteActive)、時間尺分色三角標記(drawRuler)、
   匯出 CSV(一般 + EDIUS Marker list 兩種)。
   public：addNote / addNotesFromCues / renderNotes / exportNotes / setNoteActive / updateNoteActive / clearAllNotes / setNoteCategoryFilter / getNoteCategoryFilter */
import { $ } from './dom.js';
import { State, newId, getFpsRevision, newTrack, syncTrackCount, setSelection, focusTrackKind } from './state.js';
import { secToEncore, snapTimeToFrame, getExactFps } from './time.js';
import { escapeHTML } from './util.js';
import { Media } from './media.js';
import { requestPointerSeek } from './timeline-interaction-engine.js';
import { updatePlayhead, drawRuler } from './timeline-renderer.js';
import { History, recordHistory } from './history.js';
import { emit } from './events.js';
import { parseTimecodeInput, setupTimecodeInput } from './tcparse.js';
import { showToast, setStatus, openModal, closeModal } from './ui.js';
import { showCtx } from './menus.js';
import { prepareSubtitleFileExport } from './subtitle-file-export.js';
import { extendDurationForCues, sortCues, trackLocked } from './subtitle-model.js';
import { Project } from './project.js';
import { uiIcon, menuLabel } from './ui-icons.js';
import {
  DEFAULT_NOTE_CATEGORY,
  NOTE_CATEGORIES,
  isNoteCategory,
  normalizeNoteCategory,
  getNoteCategoryMeta,
} from './note-categories.js';

/* ===== 備註 active 與篩選狀態 ===== */
let _activeNoteId=null;
let _selectedNoteIds=new Set(); // 多選集合
let _lastSelectedNoteId=null; // 用於 Shift 多選
let _noteCategoryFilter='all'; // 'all' | 'note' | 'card' | 'translate'
let _hideDoneNotes=false;
let _noteSearchQuery='';
let _subFilterBoundEl=null;
// Rows can survive a list redraw only while their original workspace and note
// still own an active editor. Retaining that DOM also retains focus and draft.
const noteRowOwners=new WeakMap();
function captureNotes(targets=State.notes.slice()){
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const ownsHistory=History.captureOwnership();
  return {targets,current:()=>ownsWorkspace() && ownsHistory() && targets.every(note=>State.notes.includes(note))};
}
// Deletion consent covers the contents of the displayed notes, not just their
// object identity. Unrelated new notes remain outside the captured targets.
function captureNoteRemoval(owner){
  const snapshot=JSON.stringify(owner.targets);
  return ()=>owner.current() && JSON.stringify(owner.targets)===snapshot;
}
// DOM 草稿不寫 State。確認前一次核對全部欄位，取消與衝突都保留已提交資料。
function beginNoteEdit(targets, field){
  const owner=captureNotes(targets), baseline=targets.map(note=>note[field]);
  const fpsRevision=getFpsRevision(), fps=State.fps, dropFrame=State.dropFrame;
  let active=true;
  const current=()=>active && owner.current() && (field!=='time' ||
    (getFpsRevision()===fpsRevision && State.fps===fps && State.dropFrame===dropFrame));
  return {
    cancel:()=>{active=false;},
    commit(value){
      if(!current()){active=false;return {ok:false,changed:false};}
      // 單句未改的草稿不會把背景合法更新還原；批次確認則明確作用於所有目標。
      if(targets.length===1 && Object.is(value,baseline[0])){active=false;return {ok:true,changed:false};}
      if(targets.some((note,index)=>!Object.is(note[field],baseline[index]) && !Object.is(note[field],value))){
        active=false;showToast('備註已被其他編輯更新，請重新開啟編輯');return {ok:false,changed:false};
      }
      active=false;
      const changed=targets.some(note=>!Object.is(note[field],value));
      if(changed) for(const note of targets) note[field]=value;
      return {ok:true,changed};
    },
  };
}
function removeNotes(targets){
  const removed=new Set(targets);
  State.notes=State.notes.filter(note=>!removed.has(note));
  renderNotes();drawRuler();recordHistory('刪除備註');
}

function setNoteActive(id){
  if(_activeNoteId===id)return;
  _activeNoteId=id;
  _refreshNoteSelectionUI();
}
function _refreshNoteSelectionUI(){
  const list=$('notesList'); if(!list)return;
  list.querySelectorAll('.note-item').forEach(r=>{
    const id=r.dataset.id;
    r.classList.toggle('nt-active',id===_activeNoteId);
    r.classList.toggle('nt-selected',_selectedNoteIds.has(id));
  });
}
function getCategoryScopedNotes(){
  if(_noteCategoryFilter==='all') return State.notes;
  return State.notes.filter(n=>normalizeNoteCategory(n.category)===_noteCategoryFilter);
}
function getVisibleNotes(){
  let list=getCategoryScopedNotes();
  if(_hideDoneNotes) list=list.filter(n=>!n.done);
  const q=_noteSearchQuery.trim().toLowerCase();
  if(q){
    list=list.filter(n=>{
      const text=String(n.text||'').toLowerCase();
      if(text.includes(q)) return true;
      const tc=secToEncore(n.time,State.fps,State.dropFrame).toLowerCase();
      return tc.includes(q);
    });
  }
  return list;
}
function setNoteCategoryFilter(filter){
  _noteCategoryFilter=(filter==='all'||isNoteCategory(filter))?filter:'all';
  renderNotes();
}
function getNoteCategoryFilter(){
  return _noteCategoryFilter;
}
function setHideDoneNotes(flag){
  _hideDoneNotes=Boolean(flag);
  renderNotes();
}
function setNoteSearchQuery(query){
  _noteSearchQuery=String(query??'');
  renderNotes();
}
function _bindSubFilterBar(){
  if(typeof document==='undefined') return;
  const subBar=$('notesSubFilterBar');
  if(!subBar || typeof subBar.addEventListener!=='function' || _subFilterBoundEl===subBar) return;
  _subFilterBoundEl=subBar;
  const searchInp=$('notesSearchInput');
  const hideBtn=$('notesHideDoneBtn');
  if(searchInp && typeof searchInp.addEventListener==='function'){
    searchInp.value=_noteSearchQuery;
    searchInp.addEventListener('input',()=>{
      _noteSearchQuery=searchInp.value;
      renderNotes();
    });
    searchInp.addEventListener('keydown',e=>{
      e.stopPropagation();
      if(e.key==='Escape' && searchInp.value){
        e.preventDefault();
        searchInp.value='';
        _noteSearchQuery='';
        renderNotes();
      }
    });
  }
  if(hideBtn && typeof hideBtn.addEventListener==='function'){
    hideBtn.addEventListener('click',()=>{
      _hideDoneNotes=!_hideDoneNotes;
      renderNotes();
    });
  }
}
function _renderNoteFilterBar(){
  if(typeof document==='undefined') return;
  _bindSubFilterBar();
  const hideBtn=$('notesHideDoneBtn');
  if(hideBtn && typeof hideBtn.classList?.toggle==='function'){
    hideBtn.classList.toggle('active',_hideDoneNotes);
    hideBtn.setAttribute?.('aria-pressed',String(_hideDoneNotes));
  }
  const doneBadge=$('notesDoneBadge');
  if(doneBadge && 'textContent' in doneBadge){
    const scoped=getCategoryScopedNotes();
    const doneCnt=scoped.filter(n=>n.done).length;
    doneBadge.hidden=scoped.length===0;
    doneBadge.textContent=scoped.length?`完成 ${doneCnt}/${scoped.length}`:'';
  }
  const bar=$('notesFilterBar'); if(!bar || typeof bar.appendChild!=='function') return;
  const counts={all:State.notes.length,note:0,card:0,translate:0};
  for(const n of State.notes) counts[normalizeNoteCategory(n.category)]++;
  const tabs=[
    {id:'all',label:'全部',dotClass:''},
    ...NOTE_CATEGORIES.map(c=>({id:c.id,label:c.label,keyHint:c.keyHint,dotClass:`nt-dot-${c.id}`})),
  ];
  bar.innerHTML='';
  for(const tab of tabs){
    const btn=document.createElement('button');
    btn.type='button';
    btn.className='nt-filter-btn'+(_noteCategoryFilter===tab.id?' active':'');
    btn.dataset.filter=tab.id;
    btn.setAttribute('role','tab');
    btn.setAttribute('aria-selected',String(_noteCategoryFilter===tab.id));
    if(tab.keyHint) btn.title=`篩選「${tab.label}」（快捷鍵 ${tab.keyHint} 建立）`;
    btn.innerHTML=`${tab.dotClass?`<span class="nt-dot ${tab.dotClass}" aria-hidden="true"></span>`:''}`
      +`<span>${escapeHTML(tab.label)}</span>`
      +`<span class="nt-filter-cnt">${counts[tab.id]||0}</span>`;
    btn.addEventListener('click',()=>setNoteCategoryFilter(tab.id));
    bar.appendChild(btn);
  }
}
function _changeNotesCategory(owner, nextCategory){
  if(!owner?.current?.()) return false;
  const cat=normalizeNoteCategory(nextCategory);
  const label=getNoteCategoryMeta(cat).label;
  const changed=[];
  let skipped=0;
  for(const n of owner.targets){
    if(normalizeNoteCategory(n.category)===cat) continue;
    const dup=findNoteAtTime(n.time, State.fps || 24, cat, { exclude: n });
    if(dup){ skipped++; continue; }
    n.category=cat;
    changed.push(n);
  }
  if(!changed.length){
    if(skipped) showToast(`該時間點已有「${label}」備註，同時間點不可有重複類別`);
    return false;
  }
  renderNotes(); drawRuler();
  recordHistory(changed.length===1?`變更備註類別：${label}`:`批次變更備註類別：${label}（${changed.length} 則）`);
  if(skipped){
    showToast(`已將 ${changed.length} 則備註轉換為「${label}」（略過 ${skipped} 則同時間點同類別重複）`);
  } else {
    showToast(changed.length===1?`已轉換為「${label}」`:`已將 ${changed.length} 則備註轉換為「${label}」`);
  }
  return true;
}
function _openCategoryPicker(anchorEl, owner){
  if(!owner?.current?.()) return;
  const currentCat=owner.targets.length===1?normalizeNoteCategory(owner.targets[0].category):null;
  const rect=anchorEl.getBoundingClientRect();
  const items=[
    {heading:true,label:'轉換備註類別'},
    ...NOTE_CATEGORIES.map(cat=>({
      label:`${cat.label}（${cat.keyHint}）`,
      checked: currentCat===cat.id,
      act:()=>{ _changeNotesCategory(owner, cat.id); },
    })),
  ];
  showCtx(rect.left, rect.bottom + 2, items);
}
function findNoteAtTime(t, fps = State.fps || 24, category = null, { exclude = null } = {}){
  const W = 0.5 / fps;
  const targetCat = category != null ? normalizeNoteCategory(category) : null;
  let best = null, bd = Infinity;
  for(const n of State.notes){
    if(exclude && n === exclude) continue;
    if(targetCat != null && normalizeNoteCategory(n.category) !== targetCat) continue;
    const d = Math.abs(n.time - t);
    if(d <= W && d < bd){ bd = d; best = n; }
  }
  return best;
}

function updateNoteActive(t){
  const best = findNoteAtTime(t);
  setNoteActive(best?.id ?? null);
}

/* ===== 備註 ===== */
function addNote({toggle=true, category=null}={}){
  const explicitCategory = category != null;
  const cat = normalizeNoteCategory(category ?? (_noteCategoryFilter === 'all' ? DEFAULT_NOTE_CATEGORY : _noteCategoryFilter));
  const meta = getNoteCategoryMeta(cat);
  const t = Media.displayTime();
  const existing = findNoteAtTime(t, State.fps || 24, cat);
  if(explicitCategory) setNoteCategoryFilter(cat);
  if(existing){
    if(toggle){
      State.notes = State.notes.filter(x => x.id !== existing.id);
      _selectedNoteIds.delete(existing.id);
      if(_activeNoteId === existing.id) _activeNoteId = null;
      if(_lastSelectedNoteId === existing.id) _lastSelectedNoteId = null;
      renderNotes(); drawRuler();
      recordHistory(cat === DEFAULT_NOTE_CATEGORY ? '刪除備註' : `刪除${meta.label}備註`);
      showToast(cat === DEFAULT_NOTE_CATEGORY ? '已刪除該時間點的備註' : `已刪除該時間點的「${meta.label}」備註`);
      return;
    }
    _selectedNoteIds.clear(); _selectedNoteIds.add(existing.id); _lastSelectedNoteId = existing.id;
    setNoteActive(existing.id);
    renderNotes();
    if($('notesPanel')?.classList.contains('show')){
      $('notesList')?.querySelector(`[data-id="${existing.id}"]`)?.scrollIntoView?.({block:'nearest'});
    }
    showToast(`該時間點已有「${meta.label}」備註，同時間點僅可新增不同類別`);
    return;
  }
  const n = { id: newId(), time: t, text: '', done: false, category: cat };
  State.notes.push(n); State.notes.sort((a,b) => a.time - b.time);
  _selectedNoteIds.clear(); _selectedNoteIds.add(n.id); _lastSelectedNoteId = n.id;
  setNoteActive(n.id);
  renderNotes(); drawRuler();
  if($('notesPanel')?.classList.contains('show')){
    $('notesList')?.querySelector(`[data-id="${n.id}"]`)?.scrollIntoView?.({block:'nearest'});
  }
  recordHistory(cat === DEFAULT_NOTE_CATEGORY ? '新增備註' : `新增${meta.label}備註`);
}
function addNotesFromCues(cues, {category=DEFAULT_NOTE_CATEGORY}={}){
  const cat = normalizeNoteCategory(category);
  const meta = getNoteCategoryMeta(cat);
  const targets=[...new Set(cues)];
  if(!targets.length){showToast('請先選取字幕');return 0;}
  if(targets.some(cue=>!State.cues.includes(cue))){showToast('字幕已變更，請重新選取');return 0;}
  const invalid=targets.filter(cue=>cue.timed===false||!Number.isFinite(cue.start)||cue.start<0);
  if(invalid.length){
    showToast(`有 ${invalid.length} 條字幕未定時或 IN 無效，請先設定時間碼；未建立任何備註。`);
    return 0;
  }
  // Cue IN and notes share timeline seconds. OUT is irrelevant, and this
  // explicit creation must never toggle an existing note at the same time;
  // same-timestamp same-category duplicates are skipped while different categories remain allowed.
  const fps = State.fps || 24;
  const W = 0.5 / fps;
  const created=[];
  let skipped=0;
  const ordered=[...targets].sort((a,b)=>a.start-b.start);
  for(const cue of ordered){
    const dupExisting=findNoteAtTime(cue.start, fps, cat);
    const dupCreated=created.some(item=>Math.abs(item.time-cue.start)<=W);
    if(dupExisting||dupCreated){ skipped++; continue; }
    created.push({id:newId(),time:cue.start,text:cue.text||'',done:false,category:cat});
  }
  if(!created.length){
    showToast(`該時間點已有「${meta.label}」備註，同時間點不可重複建立`);
    return 0;
  }
  State.notes.push(...created);State.notes.sort((a,b)=>a.time-b.time);
  if(_noteCategoryFilter!=='all' && _noteCategoryFilter!==cat) _noteCategoryFilter=cat;
  _selectedNoteIds=new Set(created.map(note=>note.id));_lastSelectedNoteId=created[0].id;
  setNoteActive(created[0].id);renderNotes();drawRuler();
  recordHistory(cat === DEFAULT_NOTE_CATEGORY ? '從字幕建立備註' : `從字幕建立${meta.label}備註`);
  showToast(skipped
    ? `已建立 ${created.length} 條備註（${meta.label}，略過 ${skipped} 條同時間點同類別重複）`
    : `已建立 ${created.length} 條備註（${meta.label}）`);
  return created.length;
}
function clearAllNotes(){
  const filter=_noteCategoryFilter;
  const isAll=filter==='all';
  const label=isAll?null:getNoteCategoryMeta(filter).label;
  const targets=isAll
    ? State.notes.slice()
    : State.notes.filter(note=>normalizeNoteCategory(note.category)===filter);
  if(!targets.length){
    showToast(isAll?'沒有備註可清除':`「${label}」沒有備註可清除`);
    return;
  }
  const owner=captureNotes(targets);
  const ownsRemoval=captureNoteRemoval(owner);
  const title=isAll?'清除所有備註':`清除「${label}」備註`;
  const bodyHtml=isAll
    ? `<p>確定要清除全部 <b>${targets.length}</b> 條備註嗎？</p>`
    : `<p>確定要清除「<b>${escapeHTML(label)}</b>」的 <b>${targets.length}</b> 條備註嗎？其他類別的備註會保留。</p>`;
  // Fix #15：改用 openModal，風格一致且在 Electron 中不會被系統 confirm 截取
  const session=openModal(title,
    bodyHtml,
    [{label:'取消',act:()=>session.close()},
     {label:'確定清除',primary:true,danger:true,act:()=>{
       if(!session.isCurrent()) return;
       if(!ownsRemoval()){session.close();showToast('備註已變更，請重新確認');return;}
       session.close({committed:true});
       const removed=new Set(owner.targets);
       State.notes=State.notes.filter(note=>!removed.has(note));
       renderNotes(); drawRuler();
       recordHistory(isAll?'清除所有備註':`清除${label}備註`);
       showToast(isAll?'已清除所有備註':`已清除「${label}」備註（${targets.length} 條）`);
     }}]);
}

function convertNotesToCues(targets){
  const list=Array.isArray(targets)?targets.filter(n=>n && State.notes.includes(n)):[];
  if(!list.length){showToast('請先選取備註');return 0;}
  let targetTrack=Number.isInteger(State.listTrack)&&State.tracks?.[State.listTrack]?State.listTrack:0;
  if(!State.tracks?.length){
    State.tracks=[newTrack('字幕 1')];
    targetTrack=0;
    State.listTrack=0;
  } else if(trackLocked(targetTrack,'轉為字幕')){
    return 0;
  }
  const fps=State.fps||24;
  const dropFrame=!!State.dropFrame;
  const frameSec=1/getExactFps(fps);
  const ordered=[...list].sort((a,b)=>a.time-b.time);
  const created=[];
  for(let i=0;i<ordered.length;i++){
    const note=ordered[i];
    const start=Math.max(0,snapTimeToFrame(Number(note.time)||0,fps,dropFrame));
    const charLen=[...String(note.text||'').replace(/\s+/gu,'')].length;
    const estDur=Math.max(1.5,Math.min(5,charLen>0?charLen*0.22:2));
    const nextNoteStart=i+1<ordered.length?snapTimeToFrame(Number(ordered[i+1].time)||0,fps,dropFrame):Infinity;
    let rawEnd=start+estDur;
    if(nextNoteStart>start+frameSec*1.5) rawEnd=Math.min(rawEnd,nextNoteStart);
    const end=Math.max(snapTimeToFrame(start+frameSec,fps,dropFrame),snapTimeToFrame(rawEnd,fps,dropFrame));
    created.push({
      id:newId(),
      start,
      end:end>start?end:start+frameSec,
      text:String(note.text||''),
      style:null,
      timed:true,
      track:targetTrack,
    });
  }
  State.cues.push(...created);
  sortCues();
  syncTrackCount();
  extendDurationForCues(created);
  focusTrackKind('sub',targetTrack);
  setSelection({kind:'sub',ids:created.map(c=>c.id),primary:created[0].id});
  recordHistory(created.length===1?'備註轉為字幕':`備註轉為字幕（${created.length} 句）`);
  emit('timeline:invalidate');
  emit('render:listTrackSel');
  emit('render:all');
  const tkName=State.tracks[targetTrack]?.name||`軌道 ${targetTrack+1}`;
  showToast(`已轉為「${tkName}」${created.length} 句字幕`);
  return created.length;
}

const noteTextHtml = text => escapeHTML(text || '').replace(/\n/g, '<br>');

function renderNotes(){
  _renderNoteFilterBar();
  const validIds=new Set(State.notes.map(note=>note.id));
  _selectedNoteIds=new Set([..._selectedNoteIds].filter(id=>validIds.has(id)));
  if(!validIds.has(_activeNoteId)) _activeNoteId=null;
  if(!validIds.has(_lastSelectedNoteId)) _lastSelectedNoteId=null;
  const el=$('notesList'); if(!el)return;
  const visibleNotes=getVisibleNotes();
  if(!State.notes.length){ el.innerHTML='<div class="empty">尚無備註</div>'; return; }
  if(!visibleNotes.length){
    if(_noteSearchQuery.trim() || _hideDoneNotes){
      el.innerHTML='<div class="empty">無符合篩選條件的備註</div>';
    } else {
      const label=getNoteCategoryMeta(_noteCategoryFilter).label;
      el.innerHTML=`<div class="empty">尚無「${escapeHTML(label)}」備註</div>`;
    }
    return;
  }
  const focused=document.activeElement;
  const candidate=focused?.closest?.('.note-item');
  const candidateOwner=candidate&&el.contains(candidate)?noteRowOwners.get(candidate):null;
  const editingTime=focused?.classList?.contains('nt-te');
  const editingText=focused?.classList?.contains('nt-text')&&focused.contentEditable==='true';
  const kept=(editingTime||editingText)&&candidateOwner?.current()&&visibleNotes.includes(candidateOwner.note)?candidate:null;
  for(const child of [...el.children]) if(child!==kept) child.remove();
  let beforeKept=!!kept;
  for(const n of visibleNotes){
    const cat=normalizeNoteCategory(n.category);
    const catMeta=getNoteCategoryMeta(cat);
    if(kept && candidateOwner.note===n){
      kept.className=`note-item nt-item-${cat}`+(n.done?' done':'')+(n.id===_activeNoteId?' nt-active':'')+(_selectedNoteIds.has(n.id)?' nt-selected':'');
      kept.dataset.category=cat;
      kept.querySelector('.nt-done-cb').checked=!!n.done;
      const catBtn=kept.querySelector('.nt-cat');
      if(catBtn){
        catBtn.className=`nt-cat nt-cat-${cat}`;
        catBtn.textContent=catMeta.shortLabel;
        catBtn.title=`類別：${catMeta.label}（點擊轉換類別）`;
        catBtn.setAttribute('aria-label',`備註類別：${catMeta.label}，點擊轉換`);
      }
      if(!editingTime){
        const time=kept.querySelector('.nt-time'),label=secToEncore(n.time,State.fps,State.dropFrame);
        time.textContent=label;time.setAttribute('aria-label',`備註時間 ${label}，雙擊或 F2 編輯`);
      }
      if(!editingText){
        const text=kept.querySelector('.nt-text');text.innerHTML=noteTextHtml(n.text);
        text.setAttribute('aria-label',`編輯備註文字：${n.text||'空白備註'}`);
      }
      beforeKept=false;
      continue;
    }
    const owner=captureNotes([n]);
    const isSel=_selectedNoteIds.has(n.id);
    const row=document.createElement('div');
    noteRowOwners.set(row,{note:n,current:owner.current});
    row.className=`note-item nt-item-${cat}`+(n.done?' done':'')+(n.id===_activeNoteId?' nt-active':'')+(isSel?' nt-selected':'');
    row.dataset.id=n.id;
    row.dataset.category=cat;
    row.innerHTML=
      `<input type="checkbox" class="nt-done-cb" ${n.done?'checked':''} title="完成" aria-label="備註完成狀態">`+
      `<button type="button" class="nt-cat nt-cat-${cat}" title="類別：${escapeHTML(catMeta.label)}（點擊轉換類別）" aria-label="備註類別：${escapeHTML(catMeta.label)}，點擊轉換">${escapeHTML(catMeta.shortLabel)}</button>`+
      `<span class="nt-time" tabindex="-1" role="button" title="點選前往時間；雙擊或 F2 編輯時間" aria-label="備註時間 ${escapeHTML(secToEncore(n.time,State.fps,State.dropFrame))}，雙擊或 F2 編輯">${escapeHTML(secToEncore(n.time,State.fps,State.dropFrame))}</span>`+
      `<span class="nt-text" tabindex="-1" role="button" title="雙擊或 F2 編輯備註文字（Enter 儲存、Shift+Enter 換行）" aria-label="編輯備註文字：${escapeHTML(n.text||'空白備註')}" contenteditable="false" spellcheck="false">${noteTextHtml(n.text)}</span>`+
      `<button type="button" class="nt-to-cue" title="轉為目前軌道字幕" aria-label="轉為目前軌道字幕">${uiIcon('plus')}</button>`+
      `<button type="button" class="nt-del" title="刪除備註" aria-label="刪除備註">${uiIcon('trash')}</button>`;

    // 勾選（完成狀態）
    row.querySelector('.nt-done-cb').onchange=e=>{ if(!owner.current())return; n.done=e.target.checked; row.classList.toggle('done',n.done); renderNotes(); recordHistory('備註打勾'); };
    row.querySelector('.nt-to-cue').onclick=e=>{ e.stopPropagation(); if(owner.current()) convertNotesToCues([n]); };

    // 類別膠囊按鈕：點擊立即開啟類別轉換選單
    const catBtn=row.querySelector('.nt-cat');
    catBtn.addEventListener('click',e=>{
      e.stopPropagation();
      if(!owner.current()) return;
      _openCategoryPicker(catBtn, owner);
    });

    // 時間點：單擊 → 跳到時間點；Ctrl/Shift 點擊交由整列處理多選；雙擊 → 內嵌編輯時間
    const timeEl=row.querySelector('.nt-time');
    timeEl.addEventListener('click',e=>{
      if(e.ctrlKey||e.metaKey||e.shiftKey) return;
      e.stopPropagation();
      if(!owner.current()||timeEl.querySelector('input')) return;
      setNoteActive(n.id); requestPointerSeek(n.time); updatePlayhead(); emit('playhead:ensure');
    });
    const beginTimeEdit=()=>{
      if(!owner.current()) return;
      if(timeEl.querySelector('input')) return;
      const edit=beginNoteEdit([n],'time');
      const origText=timeEl.textContent;
      const inp=document.createElement('input');
      inp.className='nt-te'; inp.value=origText;inp.setAttribute('aria-label','編輯備註時間');
      timeEl.textContent='';timeEl.removeAttribute('role');timeEl.tabIndex=-1;
      timeEl.appendChild(inp); inp.focus(); inp.select();
      setupTimecodeInput(inp);
      let done=false;
      const fin=(commit,restoreFocus=false)=>{
        if(done)return; done=true;
        const returnToField=restoreFocus&&document.activeElement===inp&&owner.current();
        if(commit){
          const t=parseTimecodeInput(inp.value);
          if(t===null){
            const info=parseTimecodeInput.inspect?.(inp.value);
            if(info && !info.ok && info.reason==='range') showToast(info.message);
          }
          const noteCat=normalizeNoteCategory(n.category);
          if(t!==null && findNoteAtTime(t, State.fps || 24, noteCat, { exclude: n })){
            showToast(`該時間點已有「${getNoteCategoryMeta(noteCat).label}」備註，同時間點不可有重複類別`);
          } else if(t!==null && edit.commit(t).changed){
            // This editor has committed; remove it before redraw so draft
            // preservation cannot retain an already-finished input.
            inp.remove();
            State.notes.sort((a,b)=>a.time-b.time); renderNotes(); drawRuler(); recordHistory('修改備註時間');
            if(returnToField) [...el.querySelectorAll('.note-item')].find(item=>item.dataset.id===n.id)?.querySelector('.nt-time')?.focus();
            return;
          }
        }
        edit.cancel();inp.remove(); timeEl.textContent=secToEncore(n.time,State.fps,State.dropFrame);
        timeEl.setAttribute('role','button');timeEl.tabIndex=-1;
        timeEl.setAttribute('aria-label',`備註時間 ${timeEl.textContent}，雙擊或 F2 編輯`);
        if(returnToField&&timeEl.isConnected)timeEl.focus();
      };
      inp.addEventListener('keydown',e=>{ e.stopPropagation(); if(e.isComposing||e.keyCode===229)return; if(e.key==='Enter'){e.preventDefault();fin(true,true);} else if(e.key==='Escape'){e.preventDefault();fin(false,true);} });
      inp.addEventListener('blur',()=>fin(true));
      inp.addEventListener('mousedown',e=>e.stopPropagation());
    };
    timeEl.addEventListener('dblclick',e=>{e.stopPropagation();beginTimeEdit();});
    timeEl.addEventListener('keydown',e=>{
      if(e.isComposing||e.keyCode===229||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey)return;
      if(e.key==='F2'){e.preventDefault();e.stopPropagation();if(!e.repeat)beginTimeEdit();}
    });

    // 備註文字：預設唯讀；雙擊或 F2 進入編輯（Enter 儲存，Shift+Enter 換行）
    const txt=row.querySelector('.nt-text');
    let edit=null;
    const beginTextEdit=()=>{
      if(!owner.current()||txt.contentEditable==='true') return;
      edit=beginNoteEdit([n],'text');
      txt.dataset.orig=n.text||'';
      txt.innerHTML=noteTextHtml(n.text);
      txt.contentEditable='true';txt.setAttribute('role','textbox');txt.setAttribute('aria-label','編輯備註文字');txt.focus();
      try{
        const r=document.createRange(),s=window.getSelection();
        r.selectNodeContents(txt);r.collapse(false);
        s?.removeAllRanges();s?.addRange(r);
      }catch(_){}
    };
    const finishTextEdit=commit=>{
      if(txt.contentEditable!=='true')return;
      let val=(txt.innerText||'').replace(/\r\n?/g,'\n');
      if(val.endsWith('\n')&&!(txt.dataset.orig||'').endsWith('\n')) val=val.slice(0,-1);
      const result=commit?edit?.commit(val):null;
      if(!commit)edit?.cancel();
      edit=null;txt.contentEditable='false';txt.setAttribute('role','button');txt.setAttribute('aria-label',`編輯備註文字：${n.text||'空白備註'}`);txt.innerHTML=noteTextHtml(n.text);
      if(result?.changed) recordHistory('編輯備註');
    };
    txt.addEventListener('dblclick',e=>{e.stopPropagation();beginTextEdit();});
    txt.addEventListener('keydown',e=>{
      // 唯讀備註的空白鍵交回工作區播放；只有編輯中才保留給文字輸入。
      if(txt.contentEditable!=='true'&&e.key===' ')return;
      if(txt.contentEditable!=='true'&&(e.key==='ContextMenu'||(e.key==='F10'&&e.shiftKey)))return;
      if(txt.contentEditable!=='true'&&e.key==='Escape'&&!e.isComposing&&e.keyCode!==229)return;
      e.stopPropagation();if(e.isComposing||e.keyCode===229)return;
      if(txt.contentEditable==='true'){
        if(e.key==='Enter'&&e.shiftKey){
          e.preventDefault();
          const inserted = typeof document.execCommand==='function' && document.execCommand('insertLineBreak');
          if(!inserted){
            const sel=window.getSelection?.();
            if(sel&&sel.rangeCount>0){
              const range=sel.getRangeAt(0);
              range.deleteContents();
              const br=document.createElement('br');
              range.insertNode(br);
              range.setStartAfter(br);
              range.collapse(true);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          }
        }else if(e.key==='Enter'){e.preventDefault();finishTextEdit(true);}
        else if(e.key==='Escape'){e.preventDefault();finishTextEdit(false);}
      }else if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&e.key==='F2'){
        e.preventDefault();if(!e.repeat)beginTextEdit();
      }
    });
    txt.addEventListener('blur',()=>finishTextEdit(true));

    // Shift+左鍵防瀏覽器誤反白文字
    row.addEventListener('mousedown',e=>{
      if(e.button!==0||!e.shiftKey) return;
      if(e.target.closest('.nt-te')||(e.target===txt && txt.contentEditable==='true')) return;
      e.preventDefault();
    });

    // 整列點擊 → 多選支援（Ctrl+左鍵加選／切換，Shift+左鍵範圍多選，普通單選）
    row.addEventListener('click',e=>{
      if(e.target.closest('.nt-done-cb')||e.target.closest('.nt-cat')||e.target.closest('.nt-to-cue')||e.target.closest('.nt-del')) return;
      if(e.target.closest('.nt-time')&&!(e.ctrlKey||e.metaKey||e.shiftKey)) return;
      if(e.target.closest('.nt-te')||(e.target===txt && txt.contentEditable==='true')) return;

      if(e.shiftKey){
        window.getSelection?.()?.removeAllRanges?.();
        const visibleIds=getVisibleNotes().map(x=>x.id);
        const anchorId=_lastSelectedNoteId||_activeNoteId||[..._selectedNoteIds][0];
        const idx1=anchorId?visibleIds.indexOf(anchorId):-1;
        const idx2=visibleIds.indexOf(n.id);
        if(idx1!==-1 && idx2!==-1){
          const start=Math.min(idx1,idx2);
          const end=Math.max(idx1,idx2);
          if(!e.ctrlKey && !e.metaKey) _selectedNoteIds.clear();
          for(let i=start; i<=end; i++) _selectedNoteIds.add(visibleIds[i]);
        } else {
          if(!e.ctrlKey && !e.metaKey) _selectedNoteIds.clear();
          _selectedNoteIds.add(n.id);
          _lastSelectedNoteId=n.id;
        }
      } else if(e.ctrlKey||e.metaKey){
        if(_selectedNoteIds.has(n.id)){
          _selectedNoteIds.delete(n.id);
          if(_lastSelectedNoteId===n.id) _lastSelectedNoteId=[..._selectedNoteIds].at(-1)||null;
        } else {
          _selectedNoteIds.add(n.id);
          _lastSelectedNoteId=n.id;
        }
      } else {
        _selectedNoteIds.clear(); _selectedNoteIds.add(n.id); _lastSelectedNoteId=n.id;
        requestPointerSeek(n.time); updatePlayhead(); emit('playhead:ensure');
      }
      setNoteActive(n.id);
      _refreshNoteSelectionUI();
    });

    // 右鍵 → Ctrl+右鍵取消該項選取；一般右鍵開啟備註右鍵選單
    const openNoteMenu=(x,y)=>{
      if(!owner.current())return;
      // 如果右鍵的這條不在選取集合中，先選取它
      if(!_selectedNoteIds.has(n.id)){
        _selectedNoteIds.clear(); _selectedNoteIds.add(n.id); _lastSelectedNoteId=n.id;
        setNoteActive(n.id); _refreshNoteSelectionUI();
      }
      _showNoteCtx(x,y);
    };
    row.addEventListener('contextmenu',e=>{
      if(e.target.closest('.nt-te')||(e.target===txt && txt.contentEditable==='true')) return;
      e.preventDefault();e.stopPropagation();
      if(e.ctrlKey||e.metaKey){
        if(_selectedNoteIds.has(n.id)){
          _selectedNoteIds.delete(n.id);
          if(_lastSelectedNoteId===n.id) _lastSelectedNoteId=[..._selectedNoteIds].at(-1)||null;
          _refreshNoteSelectionUI();
        }
        return;
      }
      openNoteMenu(e.clientX,e.clientY);
    });
    row.addEventListener('keydown',e=>{
      if(e.isComposing||e.keyCode===229||e.target.classList.contains('nt-te')||txt.contentEditable==='true')return;
      if(e.key==='ContextMenu'||(e.key==='F10'&&e.shiftKey)){
        e.preventDefault();e.stopPropagation();const rect=e.target.getBoundingClientRect();openNoteMenu(rect.left,rect.bottom);
      }
    });

    row.querySelector('.nt-del').onclick=e=>{ e.stopPropagation(); if(owner.current()) removeNotes([n]); };
    if(beforeKept) el.insertBefore(row,kept); else el.appendChild(row);
  }
}

/* 備註右鍵選單 */
function _showNoteCtx(x,y){
  const owner=captureNotes(State.notes.filter(note=>_selectedNoteIds.has(note.id)));
  const ownsRemoval=captureNoteRemoval(owner);
  const cnt=owner.targets.length;
  const items=[{heading:true,label:menuLabel('note',`已選 ${cnt} 條備註`)}];
  if(cnt>=1){
    items.push({label:menuLabel('plus',cnt>1?`轉為目前軌道字幕（${cnt} 句）`:'轉為目前軌道字幕'),act:()=>{if(owner.current()) convertNotesToCues(owner.targets);}});
    items.push({label:menuLabel('edit','統一編輯文字'),act:()=>{if(owner.current()) _batchEditNotes(owner);}});
    if(cnt>=2){
      items.push({label:menuLabel('check-square','全部標記完成'),act:()=>{
        if(!owner.current()) return;
        for(const n of owner.targets) n.done=true;
        renderNotes(); recordHistory('批次標記完成');
      }});
      items.push({label:menuLabel('square','全部取消完成'),act:()=>{
        if(!owner.current()) return;
        for(const n of owner.targets) n.done=false;
        renderNotes(); recordHistory('批次取消完成');
      }});
    }
    items.push({sep:true});
    items.push({heading:true,section:true,label:'轉換類別'});
    const allSameCat=cnt>0 && owner.targets.every(n=>normalizeNoteCategory(n.category)===normalizeNoteCategory(owner.targets[0].category))
      ? normalizeNoteCategory(owner.targets[0].category)
      : null;
    for(const cat of NOTE_CATEGORIES){
      items.push({
        id:`note-cat-${cat.id}`,
        dotClass:`nt-dot-${cat.id}`,
        label:`轉為「${cat.label}」（${cat.keyHint}）`,
        checked: allSameCat===cat.id,
        act:()=>{ _changeNotesCategory(owner, cat.id); },
      });
    }
  }
  items.push({sep:true});
  items.push({label:menuLabel('trash','刪除選取備註'),danger:true,act:()=>{
    if(!ownsRemoval()){showToast('備註已變更，請重新確認');return;}
    // Fix #15：cnt>1 時改用 openModal 取代 confirm()，風格一致
    if(cnt>1){
      const session=openModal(`刪除 ${cnt} 條備註`,
        `<p>確定要刪除選取的 <b>${cnt}</b> 條備註嗎？</p>`,
        [{label:'取消',act:()=>session.close()},
         {label:'確定刪除',primary:true,danger:true,act:()=>{
           if(!session.isCurrent()) return;
           if(!ownsRemoval()){session.close();showToast('備註已變更，請重新確認');return;}
           session.close({committed:true}); removeNotes(owner.targets);
         }}]);
    } else {
      removeNotes(owner.targets);
    }
  }});
  showCtx(x,y,items);
}

/* 批次編輯備註文字 */
function _batchEditNotes(owner){
  const cnt=owner.targets.length;
  const first=owner.targets[0];
  const defText=first?.text||'';
  const edit=beginNoteEdit(owner.targets,'text');
  const commitBatch=()=>{
    if(!session.isCurrent() || !owner.current()) return;
    const newText = document.getElementById('batchNoteInput').value.replace(/\r\n?/g,'\n');
    const result=edit.commit(newText);
    if(!result.ok) return;
    renderNotes();
    if(result.changed) recordHistory('批次編輯備註');
    showToast(`已更新 ${cnt} 條備註`);
    session.close({committed:true});
  };
  const session=openModal(`統一編輯 ${cnt} 條備註`, `
    <div class="dlg-stack">
      <div class="dlg-field">
        <label for="batchNoteInput">統一備註文字</label>
        <textarea id="batchNoteInput" style="height:96px;resize:vertical" placeholder="輸入備註文字（Enter 儲存 · Shift+Enter 換行）">${escapeHTML(defText)}</textarea>
      </div>
    </div>
  `,[
    {label:'取消', act: ()=>session.close()},
    {label:'儲存變更', primary:true,enterDefault:true, act: commitBatch}
  ],{onDismiss:edit.cancel,onReplaced:edit.cancel});
  const inp=document.getElementById('batchNoteInput');
  if(inp){
    inp.addEventListener('keydown',e=>{
      if(e.key!=='Enter'||e.isComposing||e.keyCode===229||e.shiftKey||e.ctrlKey||e.metaKey||e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      if(!e.repeat) commitBatch();
    });
  }
  setTimeout(()=>{
    if(!session.isCurrent() || !owner.current()) return;
    const el = document.getElementById('batchNoteInput');
    if(el){ el.focus(); el.select(); }
  }, 50);
}

function exportNotes(){
  if(!State.notes.length){ showToast('沒有備註可匯出'); return; }
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const current=()=>{
    if(!session.isCurrent()) return false;
    if(ownsWorkspace()) return true;
    session.close();showToast('專案已變更，請重新開啟匯出視窗');return false;
  };
  const cb=(id,label,chk)=>`<label class="dlg-check"><input type="checkbox" id="${id}"${chk?' checked':''}> <span>${label}</span></label>`;
  const session=openModal('匯出備註',
    `<div class="dlg-stack">${cb('expNoteEdius','Edius 格式',true)}${cb('expNoteGeneral','一般格式',false)}</div>`,
    [{label:'匯出',primary:true,enterDefault:true,act:async()=>{
      if(!current()) return;
      const e=document.getElementById('expNoteEdius')?.checked;
      const g=document.getElementById('expNoteGeneral')?.checked;
      if(!e&&!g){showToast('請至少勾選一種格式');return;}
      let submission;
      try {
        submission=prepareSubtitleFileExport({...History.committedSnapshot(),mediaName:State.mediaName},
          {noteFormats:[...(e?['edius']:[]),...(g?['general']:[])]});
      } catch(error) {
        const message=error?.message||'無法產生備註匯出檔案';
        setStatus(message,'err');showToast(message);return;
      }
      session.close();
      const result=await submission.write();
      if(result.message){setStatus(result.message,result.kind);showToast(result.toast);}
    }},{label:'取消',act:()=>session.close()}],{width:'280px'});
}

export { addNote, addNotesFromCues, convertNotesToCues, renderNotes, exportNotes, setNoteActive, updateNoteActive, clearAllNotes, setNoteCategoryFilter, getNoteCategoryFilter, setHideDoneNotes, setNoteSearchQuery };

