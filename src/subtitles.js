/* ==============================================================================
   SUB Tool — 字幕列表視圖配接器 (Subtitle List View DOM Adapter)
   ==============================================================================
   【架構與職責】
   負責字幕列表 (Sublist) 的 DOM 渲染、行內編輯、選取視窗滾動、文字檢查面板及交換模式 UI。
   純領域邏輯（新增/刪除/排序/時間計算）請使用 `subtitle-model.js`。
   搜尋邏輯請使用 `subtitle-search.js`。
   ============================================================================== */
import { $, sublist } from './dom.js';
import { subtitleListViewport } from './subtitle-list-viewport.js';
import { State, isSel, trackVisible, cueSuffix, cuesHistorySuffix, setSelection, deselect, pruneSelection } from './state.js';
import { hasActiveSubtitleTrackInWorkspace, resolveSubtitleTrackMeta, visibleSubtitleTrackIndicesInTab } from './subtitle-groups.js';
import audioGroups from '../shared/audio-groups.cjs';

const { audioLanguageInfo, audioLanguageLabel, subtitleLanguageLabel } = audioGroups;
import { escapeHTML, escapeHTMLWithSpaces } from './util.js';
import { getSubtitleDictionaryMatcher } from './subtitle-dictionary-dialog.js';
import { secToEncore, snapTimeToFrame } from './time.js';
import { Media } from './media.js';
import { requestPointerSeek } from './timeline-interaction-engine.js';
import { renderCueBlocks, drawTimeline, updatePlayhead, refreshTrackGutterActive, selectTimelineLanguageTab } from './timeline-renderer.js';
import { emit } from './events.js';
import { getActiveTimelineSceneCutTimes, hasDetectedSceneCuts } from './scene-cuts.js';
import { parseTimecodeInput, setupTimecodeInput } from './tcparse.js';
import { Project, ensureProjectSaved } from './project.js';
import { showToast, openModal, closeModal, setStatus } from './ui.js';
import { History, recordHistory } from './history.js';
import { requestSubtitleRemoval } from './subtitle-removal-guard.js';
import { effStyle, getAllPresets, STYLE_DEFAULTS, colorName, styleMatchesPreset, screenYToSafeFrameY } from './substyle.js';
import {
  planCueStyleAssignment,
  applyCueStyleAssignment,
  applyTrackStylePlan as applyTrackStylePlanEngine,
  hasClipboardStyle,
  copyCueStyle,
  pasteClipboardStyle,
} from './subtitle-style-engine.js';
import { showCueMenu } from './menus.js';
import {
  analyzeSubtitles,
  consecutiveIdenticalGroups,
  DOUBLE_SPACE_PATTERNS,
  BRACKET_SYMBOL_PATTERNS,
  BRACKET_SPACE_PATTERNS,
} from './subtitle-audit.js';

// Domain imports
import { 
  snapAllCuesToFrames, swapAdjacentCues, mergeAdjacentCues, detectOverlaps, sweepContainedCues,
  addCue as _addCue, addCueRelative as _addCueRelative, deleteSelectedCues, deleteCue, clearSelectedCuesTime, 
  shiftTextsDown, shiftTextsUp, sortCues, copyCues, pasteCues as _pasteCues, trimTrackSpaces,
  trackLocked, cueTrackLocked, cuesTrackLocked, editCue, planCueTimeEdit, planContainedCueRemovals, captureCueDeletion, captureCueTextSwap, beginCueEdit, finalizeCueTimeEdit, finalizeProvisionalCueEnds
} from './subtitle-model.js';

// Search imports
import {
  searchSelectAll, searchMatchRanges, txtHTML, isSearchHit, getSearchCountText, getSearchStats,
  getSearchOptions, setSearchOptions, toggleSearchAllTracks, toggleSearchCaseSensitive,
  searchUpdate as _searchUpdate, searchNav as _searchNav, searchReplace as _searchReplace,
} from './subtitle-search.js';

const _presetNameCache = new Map();
const _customCodeMap = new Map();
let _customCodeCounter = 1;
let _selectionRevealSeq = 0;
let trackIndices = new Map(), rowOverlaps = new Set(), identicalById = new Map();
let expandedStyleCue = null;
const viewport = subtitleListViewport(sublist, id => paintSubtitleWindow(false, id));

function clearPresetNameCache(){ 
  _presetNameCache.clear(); 
  const activeKeys = new Set();
  const keys = Object.keys(STYLE_DEFAULTS);
  const presets = getAllPresets();
  for (const c of State.cues) {
      const st = effStyle(c, State.tracks[c.track || 0] || null);
      let name = '';
      for (const p of presets) {
        if (styleMatchesPreset(st, p)) { name = p.name; break; }
      }
      if (!name) {
        let key = '';
        for (const k of keys) key += st[k] + '|';
        activeKeys.add(key);
      }
  }
  for (const oldKey of _customCodeMap.keys()) {
    if (!activeKeys.has(oldKey)) _customCodeMap.delete(oldKey);
  }
  const usedNumbers = new Set();
  for (const code of _customCodeMap.values()) {
    const m = code.match(/自訂-(\d+)/);
    if (m) usedNumbers.add(parseInt(m[1], 10));
  }
  for (const key of activeKeys) {
    if (!_customCodeMap.has(key)) {
      let num = 1;
      while (usedNumbers.has(num)) num++;
      _customCodeMap.set(key, '自訂-' + String(num).padStart(2, '0'));
      usedNumbers.add(num);
    }
  }
}

function _getCustomCodeForStyle(st){
  let key = '';
  const keys = Object.keys(STYLE_DEFAULTS);
  for(const k of keys) key += st[k] + '|';
  if(_customCodeMap.has(key)) return _customCodeMap.get(key);
  const code = '自訂-' + String(_customCodeCounter).padStart(2, '0');
  _customCodeCounter++;
  _customCodeMap.set(key, code);
  return code;
}

function _getPresetNameForStyle(st){
  let key = '';
  const keys = Object.keys(STYLE_DEFAULTS);
  for(const k of keys) key += st[k] + '|';
  if(_presetNameCache.has(key)) return _presetNameCache.get(key);
  let name = '';
  for(const p of getAllPresets()){
    if(styleMatchesPreset(st, p)){ name = p.name; break; }
  }
  _presetNameCache.set(key, name);
  return name;
}

function styleNameHtml(c){
  const isOv = c.style && Object.keys(c.style).length > 0;
  const st = effStyle(c, State.tracks[c.track || 0] || null);
  const n = _getPresetNameForStyle(st);
  if (n) {
    const isCustom = n !== '預設';
    const cls = isCustom ? 'nm custom' : 'nm';
    if (isOv) return `<span class="${cls}" title="此句有逐句樣式覆蓋，等同常用樣式：${escapeHTML(n)}">✱ ${escapeHTML(n)}</span>`;
    return `<span class="${cls}" title="常用樣式：${escapeHTML(n)}">${escapeHTML(n)}</span>`;
  }
  const code = _getCustomCodeForStyle(st);
  return `<span class="nm ${isOv?'ov-custom':'custom'}" title="${isOv?'此句有逐句樣式覆蓋':'繼承軌道自訂樣式'}">${isOv?'✱ ':''}${code}</span>`;
}

function styleFilterInfo(c){
  const st=effStyle(c,State.tracks[c.track||0]||null);
  const name=_getPresetNameForStyle(st);
  const override=!!c.style && Object.keys(c.style).length>0;
  return {
    custom:!styleMatchesPreset(st,STYLE_DEFAULTS),
    label:(override?'✱ ':'')+(name||_getCustomCodeForStyle(st)),
  };
}

function currentWorkspaceSubtitleTracks(){
  const list=Array.isArray(State.tracks)?State.tracks:[];
  return State.trackCount>0 ? list.slice(0, State.trackCount) : list;
}

function hasSubtitleTrackForCurrentTab(track=State.listTrack){
  const activeTracks=currentWorkspaceSubtitleTracks();
  if(!State.timelineLangTab && activeTracks.length===0){
    return State.cues.some(c=>(c.track||0)===track);
  }
  return hasActiveSubtitleTrackInWorkspace(activeTracks, track, State.timelineLangTab);
}

function filteredSubtitleCues(track=State.listTrack){
  if(!hasSubtitleTrackForCurrentTab(track)) return [];
  const filter=track===State.listTrack ? $('subStyleFilter')?.value||'' : '';
  return State.cues.filter(c=>{
    if((c.track||0)!==track) return false;
    if(!filter) return true;
    const info=styleFilterInfo(c);
    return filter==='__non_default' ? info.custom : info.label===filter;
  });
}

function inkOn(hex){
  const h=String(hex||'').replace('#','');
  const r=parseInt(h.slice(0,2),16)||0, g=parseInt(h.slice(2,4),16)||0, b=parseInt(h.slice(4,6),16)||0;
  return (0.299*r + 0.587*g + 0.114*b) > 140 ? '#111' : '#fff';
}

function styleSummaryHtml(c){
  const st=effStyle(c, State.tracks[c.track||0]||null);
  const tSt=effStyle({style:{}}, State.tracks[c.track||0]||null);
  const cp=(label,hex,t,on)=>`<b class="cp${on===false?' off':''}" style="background:${hex};color:${inkOn(hex)}"`+
    ` title="${t}：${colorName(hex)||hex}${on===false?'（未啟用）':''}">${label}</b>`;
  const tg=(label,on,t,cls)=>`<b class="tg${on?' on':''}${cls?' '+cls:''}" title="${t}：${on?'開':'關'}">${label}</b>`;
  const n=(v,t)=>`<b class="n" title="${t}">${v}</b>`;
  const lbl=t=>`<span class="lbl">${t}</span>`;
  const sep=`<span class="sp">|</span>`;
  const valignKey=st.valign||'bottom';
  const alignKey=st.align||'center';
  const va={top:'上對齊',middle:'中對齊',bottom:'下對齊'}[valignKey]||'下對齊';
  const al={left:'左對齊',center:'中對齊',right:'右對齊'}[alignKey]||'中對齊';
  const vaColor={top:'align-red',middle:'align-blue',bottom:'align-green'}[valignKey]||'align-green';
  const alColor={left:'align-red',center:'align-green',right:'align-blue'}[alignKey]||'align-green';
  const posX=Number.isFinite(st.posX)?st.posX:(Number.isFinite(STYLE_DEFAULTS.posX)?STYLE_DEFAULTS.posX:50);
  const posY=Number.isFinite(st.posY)?st.posY:(Number.isFinite(STYLE_DEFAULTS.posY)?STYLE_DEFAULTS.posY:90);
  const xPct=Number(posX.toFixed(1));
  const yPct=screenYToSafeFrameY(posY);
  const xOff=xPct!==50;
  const yOff=yPct!==80;
  const fsCls = st.fontSize !== tSt.fontSize ? 'g sty-size warn' : 'g sty-size';
  return `<span class="r1">`+
      `<span class="${fsCls}" title="字級">${lbl('字')}<b class="n sty-size-val" title="字級">${st.fontSize}</b></span>`+sep+
      tg('B',st.bold,'粗體')+' '+tg('I',st.italic,'斜體','it')+sep+
      `<span class="sty-align ${vaColor}" title="多行／多句的垂直對齊">${va}</span>`+sep+
      `<span class="sty-align ${alColor}" title="多行／多句的水平對齊">${al}</span>`+sep+
      (st.vertical ? `<span title="排版方向" class="tg on">直</span>`+sep : '')+
      cp('色',st.color,'文字顏色')+sep+
      `<span class="fn" title="字型：${escapeHTML(st.font)}">${escapeHTML(st.font)}</span>`+
    `</span>`+
    `<span class="r2">`+
      `<span class="g sty-coord" title="座標（文字塊${al==='中對齊'&&va==='中對齊'?'中心':'錨點'}；X 基準 50%；Y：10%=白框上緣、20%=黃框上緣、50%=中間線、基準 80%=黃框下緣、90%=白框下緣）">座標(<b class="coord-val coord-x${xOff?' is-off':''}">${xPct}%</b>,<b class="coord-val coord-y${yOff?' is-off':''}">${yPct}%</b>)</span>`+sep+
      `<span class="g" title="旋轉角度">${lbl('旋轉')}${n(st.angle,'旋轉')}</span>`+sep+
      `<span class="g" title="字距／行距">${lbl('距')}${n(st.letterSpacing,'字距')}<span class="sp2">/</span>${n(st.lineSpacing,'行距')}</span>`+sep+
      `<span class="g" title="框線粗細 ${st.outline}">${cp('框',st.outlineColor,'框線顏色')}${n(st.outline,'框線粗細')}</span>`+sep+
      `<span class="g" title="陰影 ${st.shadow}">${lbl('影')}${n(st.shadow,'陰影')}</span>`+sep+
      `<span class="g" title="底色／不透明度">${cp('底',st.bgColor,'背景色塊',!!st.bgBox)}${n(Math.round(st.bgAlpha*100),'不透明度')}${lbl('%')}</span>`+
    `</span>`;
}

let _swapEdit = null;
let _checkLenLimit = 0;
let _checkContains = [];

function enterSwapMode(id){
  const cue=State.cues.find(c=>c.id===id);
  if(!cue || cueTrackLocked(cue, '交換字幕文字')) return;
  _swapEdit?.cancel();
  _swapEdit = captureCueTextSwap(cue);
  sublist.querySelectorAll('.sub-row').forEach(r=>r.classList.remove('swap-src'));
  const srcRow=sublist.querySelector(`.sub-row[data-id="${id}"]`);
  if(srcRow)srcRow.classList.add('swap-src');
  sublist.classList.add('swap-mode');
  showToast('文字交換模式：點選目標字幕（Esc 取消）');
}
function cancelSwapMode(){
  _swapEdit?.cancel();
  _swapEdit=null;
  sublist.querySelectorAll('.sub-row').forEach(r=>r.classList.remove('swap-src'));
  sublist.classList.remove('swap-mode');
}

const inlineTimeEditors=new Map();
function openInlineTimeEdit(el, curSec, onCommit, {isCurrent=()=>true,onStale=()=>{},cue=null,onTab=null}={}){
  if(el.querySelector('input')) return;
  const origText = el.textContent;
  const inp = document.createElement('input');
  inp.className = 'tc-edit'; inp.style.width = '80px'; inp.value = origText;
  setupTimecodeInput(inp,{allowSign:true});
  el.textContent = ''; el.appendChild(inp); inp.focus(); inp.select();
  let done = false;
  if(cue) inlineTimeEditors.set(inp,{cue,row:el.closest('.sub-row'),isCurrent,discard:()=>{
    done=true;inlineTimeEditors.delete(inp);inp.remove();
  }});
  const fin = (commit) => {
    if(done) return; done = true;
    inlineTimeEditors.delete(inp);
    if(!isCurrent()){
      inp.remove(); el.textContent = origText; onStale(commit); return;
    }
    if(commit){
      const raw = inp.value.trim();
      if(raw === origText){
        inp.remove(); el.textContent = origText; return;
      }
      if(raw === '--:--:--:--' || raw === ''){
        inp.remove(); el.textContent = origText; onCommit(null); return;
      }
      let t = null;
      const isSigned = raw.startsWith('+') || raw.startsWith('-');
      const targetRaw = isSigned ? raw.slice(1) : raw;
      const parsed = parseTimecodeInput(targetRaw);
      if(isSigned){
        const sign = raw.startsWith('-') ? -1 : 1;
        if(parsed !== null){
          t = curSec + sign * parsed;
          if(t < 0){ showToast('時間不能早於 00:00:00:00'); inp.remove(); el.textContent = origText; return; }
        } else {
          const info = parseTimecodeInput.inspect?.(targetRaw);
          if(info && !info.ok && info.reason === 'range'){
            showToast(info.message); inp.remove(); el.textContent = origText; return;
          }
        }
      } else if(parsed !== null) {
        t = parsed;
      } else {
        const info = parseTimecodeInput.inspect?.(targetRaw);
        if(info && !info.ok && info.reason === 'range'){
          showToast(info.message); inp.remove(); el.textContent = origText; return;
        }
      }
      if(t !== null){ inp.remove(); el.textContent = origText; onCommit(t); return; }
    }
    inp.remove(); el.textContent = origText;
  };
  inp.addEventListener('keydown', e=>{ e.stopPropagation();
    if(e.key==='Enter'){ e.preventDefault(); fin(true); }
    else if(e.key==='Escape'){ e.preventDefault(); fin(false); }
    else if(e.key==='Tab' && !e.ctrlKey && !e.metaKey && !e.altKey && typeof onTab==='function'){
      e.preventDefault();
      fin(true);
      onTab(e.shiftKey ? -1 : 1);
    }
  });
  inp.addEventListener('blur', ()=>fin(true));
  inp.addEventListener('mousedown', e=>e.stopPropagation());
}

// Relative time input and clamping depend on both endpoints and the grid that
// were visible when the edit began. A later timing edit owns its own History
// entry and must not be replaced by this older input.
function captureInlineTimeEdit(cue,track,row){
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const ownsHistory=History.captureOwnership();
  const start=cue.start,end=cue.end,timed=cue.timed,trackIndex=cue.track;
  const fps=State.fps,dropFrame=State.dropFrame;
  return ()=>ownsWorkspace() && ownsHistory() && row.isConnected && State.cues.find(item=>item.id===cue.id)===cue
    && cue.track===trackIndex && State.tracks[cue.track||0]===track && !track?.locked
    && cue.start===start && cue.end===end && cue.timed===timed
    && State.fps===fps && State.dropFrame===dropFrame;
}

function subtitleTrackLangPairParts(track){
  if(!track) return null;
  const resolved = resolveSubtitleTrackMeta(track);
  const subCode = resolved.subtitleLanguage || '';
  const audCode = resolved.audioLanguage || '';
  const subLabel = subCode ? subtitleLanguageLabel(subCode) : '';
  const audLabel = audCode ? audioLanguageLabel(audCode) : '';
  if(!subLabel && !audLabel) return null;
  return {
    subLabel,
    subColor: subCode ? (audioLanguageInfo(subCode)?.color || '#94a3b8') : '',
    audLabel,
    audColor: audCode ? (audioLanguageInfo(audCode)?.color || '#94a3b8') : '',
  };
}

function formatSubSelectionHTML(){
  if(!State.selectedIds || !State.selectedIds.length) return '';
  const pc = State.cues.find(x => x.id === State.selectedId);
  let extra = '';
  if(pc){
    const tk = pc.track || 0;
    const track = State.tracks[tk];
    const tkName = track?.name || ('軌道 ' + (tk + 1));
    const parts = subtitleTrackLangPairParts(track);
    const tkCues = State.cues.filter(c => (c.track || 0) === tk);
    const cueIdx = tkCues.indexOf(pc) + 1;
    let langPart = '';
    if(parts){
      if(parts.subLabel && parts.audLabel){
        langPart = ` - <span class="sel-track-lang"><span class="sel-lang-part sel-lang-sub" style="--lang-color:${parts.subColor}">${escapeHTML(parts.subLabel)}</span><span class="sel-lang-sep"> / </span><span class="sel-lang-part sel-lang-aud" style="--lang-color:${parts.audColor}">${escapeHTML(parts.audLabel)}</span></span>`;
      }else{
        const lbl = parts.subLabel || parts.audLabel;
        const col = parts.subLabel ? parts.subColor : parts.audColor;
        langPart = ` - <span class="sel-track-lang"><span class="sel-lang-part" style="--lang-color:${col}">${escapeHTML(lbl)}</span></span>`;
      }
    }
    extra = ` · <span class="sel-track-name">[${escapeHTML(tkName)}]</span>${langPart} - <span class="sel-cue-idx">#${cueIdx}</span>`;
  }
  return `已選取 ${State.selectedIds.length} 句${extra}`;
}

function formatSubSelectionText(){
  if(!State.selectedIds || !State.selectedIds.length) return '';
  const pc = State.cues.find(x => x.id === State.selectedId);
  let extra = '';
  if(pc){
    const tk = pc.track || 0;
    const track = State.tracks[tk];
    const tkName = track?.name || ('軌道 ' + (tk + 1));
    const parts = subtitleTrackLangPairParts(track);
    const tkCues = State.cues.filter(c => (c.track || 0) === tk);
    const cueIdx = tkCues.indexOf(pc) + 1;
    const langPair = parts
      ? (parts.subLabel && parts.audLabel ? `${parts.subLabel} / ${parts.audLabel}` : (parts.subLabel || parts.audLabel))
      : '';
    const langPart = langPair ? ` - ${langPair}` : '';
    extra = ` · [${tkName}]${langPart} - #${cueIdx}`;
  }
  return `已選取 ${State.selectedIds.length} 句${extra}`;
}


function updateTlSel(){
  const el = $('stSel');
  if(!el) return;
  if(State.activeTrackKind === 'sub' || (State.selectedIds && State.selectedIds.length > 0)){
    el.innerHTML = formatSubSelectionHTML();
  }
}

const IDENTICAL_GROUP_COLORS=['red','green','blue'];
function refreshIdenticalGroupMarkers(){
  const cues=hasSubtitleTrackForCurrentTab(State.listTrack)
    ? State.cues.filter(c=>(c.track||0)===State.listTrack)
    : [];
  identicalById=new Map();
  consecutiveIdenticalGroups(cues).forEach((group,index)=>{
    for(const number of group)identicalById.set(cues[number-1].id,{number:index+1,color:IDENTICAL_GROUP_COLORS[index%3]});
  });
  for(const row of sublist.querySelectorAll('.sub-row')){
    for(const color of IDENTICAL_GROUP_COLORS)row.classList.remove('identical-group-'+color);
    const group=identicalById.get(row.dataset.id),index=row.querySelector('.idx');
    if(group){row.classList.add('identical-group-'+group.color);row.dataset.identicalGroup=String(group.number);}
    else delete row.dataset.identicalGroup;
    if(index)index.title=group?`第 ${group.number} 組相同字幕`:'';
  }
}

const checkResultMarkup=new WeakMap();
function setCheckResult(id, html){
  const result=$(id)?.querySelector('.cp-nums');
  if(!result || checkResultMarkup.get(result)===html)return;
  result.innerHTML=html;
  checkResultMarkup.set(result,html);
}

function renderCheckPanel(){
  const panel=$('checkPanel');
  const checkBadge=$('checkPanelBadge');
  const panelOpen=!!(panel && panel.classList.contains('show'));
  if(!panelOpen && !checkBadge) return;
  const list=hasSubtitleTrackForCurrentTab(State.listTrack)
    ? State.cues.filter(c=>(c.track||0)===State.listTrack)
    : [];
  const lenEl=$('cpLenInput');
  const previousLimit=_checkLenLimit;
  _checkLenLimit = lenEl ? (parseInt(lenEl.value)||0) : 0;
  const containsRaw=($('cpContainsInput')||{}).value||'';
  const previousContains=_checkContains;
  _checkContains=containsRaw.split('||').filter(s=>s.length>0);
  const cpsEl=$('cpCpsInput');
  const checkCpsLimit=cpsEl ? (parseFloat(cpsEl.value)||0) : 15;

  const activeCutTimes = panelOpen && hasDetectedSceneCuts() ? getActiveTimelineSceneCutTimes() : [];
  const report = analyzeSubtitles(list, {
    checkLenLimit: _checkLenLimit,
    checkContains: _checkContains,
    checkCpsLimit: panelOpen ? checkCpsLimit : 0,
    dictionaryMatcher: panelOpen ? getSubtitleDictionaryMatcher() : null,
    badgeOnly: !panelOpen,
    fps: State.fps,
    dropFrame: State.dropFrame,
    cutTimes: activeCutTimes,
  });
  const {
    overlapNums, multiNums, twoNums, blankNums, bNums, iNums, uNums, fontNums, posNums, trimNums,
    doubleSpaceNums = [], bracketSymbolNums = [], bracketSpaceNums = [],
    overLenNums, containsNums, dictionaryIssues, noTimeNums,
    shortDurNums = [], shortDurIssues = [], highCpsNums = [], highCpsIssues = [],
    flashGapNums = [], flashGapIssues = [],
    consecutiveIdenticalRanges=[],
  } = report;
  if(checkBadge){
    const issueSet=new Set([
      ...noTimeNums,...overlapNums,...multiNums,...trimNums,
      ...doubleSpaceNums,...bracketSpaceNums,
      ...(_checkLenLimit?overLenNums:[]),
      ...(_checkContains.length?containsNums:[]),
    ]);
    const issueTotal=issueSet.size;
    checkBadge.hidden=issueTotal===0;
    checkBadge.textContent=issueTotal>99?'99+':String(issueTotal);
  }
  if(!panelOpen) return;
  panel.classList.toggle('empty-track', list.length === 0);
  const summary=$('checkSummary');
  if(summary){
    const trackName=State.tracks[State.listTrack]?.name||'目前字幕軌';
    const label=list.length?`${trackName} - 共 ${list.length} 句`:`${trackName}尚無字幕，請先匯入或新增字幕。`;
    if(summary.textContent!==label)summary.textContent=label;
  }
  
  const mkNums=nums=>nums.length?nums.map(n=>`<button type="button" class="cp-num" data-idx="${n}" aria-label="前往第 ${n} 句字幕">${n}</button>`).join(' '):'無';
  const formatPatternReadable=pat=>[...pat].map(ch=>ch===' '?'[半形空白]':ch==='\u3000'?'[全形空白]':ch).join('');
  const mkPatternNums=(nums,patterns)=>nums.length?nums.map(n=>{
    const txt=list[n-1]?.text||'';
    const hits=patterns.filter(pat=>txt.includes(pat)).map(formatPatternReadable);
    const detail=hits.length?` title="${escapeHTML('命中：'+hits.join('、'))}"`:'';
    return `<button type="button" class="cp-num" data-idx="${n}" aria-label="前往第 ${n} 句字幕"${detail}>${n}</button>`;
  }).join(' '):'無';
  const identicalGroups=new Map();
  report.consecutiveIdenticalGroups.forEach((group,index)=>{
    for(const number of group)identicalGroups.set(number,{number:index+1,color:IDENTICAL_GROUP_COLORS[index%3]});
  });
  const mkConsecutiveIdenticalNums=ranges=>ranges.length?ranges.map(([start,end])=>{
    const group=identicalGroups.get(start),joined=end>start;
    const label=joined?`${start}–${end}`:String(start);
    const action=joined?`選取第 ${start} 至 ${end} 句字幕，前往第 ${start} 句`:`前往第 ${start} 句字幕`;
    return `<button type="button" class="cp-num identical-group-${group.color}${joined?' cp-joined-identical':''}" data-idx="${start}" data-end-idx="${end}" data-identical-group="${group.number}" title="第 ${group.number} 組相同字幕${joined?'（頭尾相接）':''}" aria-label="${action}">${label}</button>`;
  }).join(' '):'無';
  const dictionaryNumbers=dictionaryIssues.map(({num,matches})=>{
    const detail=escapeHTML(matches.join('、').replace(/[\p{Cf}\p{Cc}]/gu,ch=>`U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4,'0')}`));
    return `<button type="button" class="cp-num" data-idx="${num}" aria-label="前往第 ${num} 句字幕，含 ${detail}" title="${detail}">${num}</button>`;
  }).join(' ');
  const shortDurMarkup=shortDurIssues.length
    ? shortDurIssues.map(({num,duration})=>`<button type="button" class="cp-num" data-idx="${num}" title="顯示時長：${duration.toFixed(2)} 秒" aria-label="前往第 ${num} 句字幕（時長 ${duration.toFixed(2)} 秒）">${num}</button>`).join(' ')
    : '無';
  const highCpsMarkup=!checkCpsLimit
    ? '未設定'
    : highCpsIssues.length
      ? highCpsIssues.map(({num,cps,chars,duration})=>`<button type="button" class="cp-num" data-idx="${num}" title="語速：${cps.toFixed(1)} 字/秒（${chars} 字 / ${duration.toFixed(2)} 秒）" aria-label="前往第 ${num} 句字幕（${cps.toFixed(1)} 字/秒）">${num}</button>`).join(' ')
      : '無';
  const flashGapMarkup = flashGapIssues.length
    ? flashGapIssues.map(({num,nextNum,gapFrames})=>`<button type="button" class="cp-num" data-idx="${num}" title="與第 ${nextNum} 句僅隔 ${gapFrames} 格（易產生畫面閃爍）" aria-label="前往第 ${num} 句字幕（與第 ${nextNum} 句僅隔 ${gapFrames} 格）">${num}</button>`).join(' ')
    : '無';
  setCheckResult('cpNoTime',mkNums(noTimeNums));
  setCheckResult('cpOverlap',mkNums(overlapNums));
  setCheckResult('cpMulti',mkNums(multiNums));
  setCheckResult('cpTrim',mkNums(trimNums));
  setCheckResult('cpDoubleSpace',mkPatternNums(doubleSpaceNums,DOUBLE_SPACE_PATTERNS));
  setCheckResult('cpBracketSymbol',mkPatternNums(bracketSymbolNums,BRACKET_SYMBOL_PATTERNS));
  setCheckResult('cpBracketSpace',mkPatternNums(bracketSpaceNums,BRACKET_SPACE_PATTERNS));
  setCheckResult('cpTwo',mkNums(twoNums));
  setCheckResult('cpBlank',mkNums(blankNums));
  setCheckResult('cpShortDur',shortDurMarkup);
  setCheckResult('cpHighCps',highCpsMarkup);
  setCheckResult('cpFlashGap',flashGapMarkup);
  setCheckResult('cpConsecutiveIdentical',mkConsecutiveIdenticalNums(consecutiveIdenticalRanges));
  setCheckResult('cpSrtB',mkNums(bNums));
  setCheckResult('cpSrtI',mkNums(iNums));
  setCheckResult('cpSrtU',mkNums(uNums));
  setCheckResult('cpSrtFont',mkNums(fontNums));
  setCheckResult('cpSrtPos',mkNums(posNums));
  setCheckResult('cpOverLen',_checkLenLimit?mkNums(overLenNums):'未設定');
  setCheckResult('cpContains',_checkContains.length?mkNums(containsNums):'未設定');
  setCheckResult('cpDictionary',`<span class="cp-dictionary-count">${dictionaryIssues.length} 句</span>${dictionaryNumbers ? ' '+dictionaryNumbers : ''}`);
  const limitChanged=previousLimit!==_checkLenLimit;
  const containsChanged=previousContains.length!==_checkContains.length || previousContains.some((word,i)=>word!==_checkContains[i]);
  if(limitChanged||containsChanged){
    const byId=new Map(list.map(cue=>[cue.id,cue]));
    const hits=new Set(containsNums.map(num=>list[num-1].id));
    for(const row of sublist.children){
      const cue=byId.get(row.dataset.id);
      if(!cue)continue;
      if(containsChanged)row.classList.toggle('contains-match',hits.has(cue.id));
      if(limitChanged){
        const text=row.querySelector('.txt'), value=cue.text||'';
        if(text && text.contentEditable!=='true'){
          const html=_txtInner(value);
          if(html!==_txtInner(value,previousLimit))text.innerHTML=html;
        }
      }
    }
  }
  const locked=!!State.tracks[State.listTrack]?.locked;
  const trimButton=panel.querySelector('[data-act="trim-track"]');
  if(trimButton)trimButton.disabled=locked||!trimNums.length;
  const fixOverlapsBtn=panel.querySelector('[data-act="fix-overlaps"]');
  if(fixOverlapsBtn)fixOverlapsBtn.disabled=locked||!overlapNums.length;
  const fixDoubleSpacesBtn=panel.querySelector('[data-act="fix-double-spaces"]');
  if(fixDoubleSpacesBtn)fixDoubleSpacesBtn.disabled=locked||!doubleSpaceNums.length;
  const fixBracketSpacesBtn=panel.querySelector('[data-act="fix-bracket-spaces"]');
  if(fixBracketSpacesBtn)fixBracketSpacesBtn.disabled=locked||!bracketSpaceNums.length;
  const fixFlashGapsBtn=panel.querySelector('[data-act="fix-flash-gaps"]');
  if(fixFlashGapsBtn)fixFlashGapsBtn.disabled=locked||!flashGapNums.length;
  const dictionaryNums=dictionaryIssues.map(item=>item.num);
  const consecutiveIdenticalAllNums=[...new Set(report.consecutiveIdenticalNums||[])];
  const selectAllGroups={
    cpNoTime:{label:'無時間碼',nums:noTimeNums},
    cpOverlap:{label:'時間碼重疊',nums:overlapNums},
    cpMulti:{label:'字幕 3 行以上',nums:multiNums},
    cpDoubleSpace:{label:'雙重空白符號',nums:doubleSpaceNums},
    cpBracketSymbol:{label:'括號符號',nums:bracketSymbolNums},
    cpBracketSpace:{label:'括號+空白',nums:bracketSpaceNums},
    cpOverLen:{label:'超過字數上限',nums:_checkLenLimit?overLenNums:[]},
    cpContains:{label:'包含文字',nums:_checkContains.length?containsNums:[]},
    cpDictionary:{label:'含字庫文字',nums:dictionaryNums},
    cpBlank:{label:'空白字幕',nums:blankNums},
    cpTwo:{label:'字幕 2 行',nums:twoNums},
    cpShortDur:{label:'過短字幕',nums:shortDurNums},
    cpHighCps:{label:'語速過快',nums:checkCpsLimit?highCpsNums:[]},
    cpFlashGap:{label:'極短間隙',nums:flashGapNums},
    cpConsecutiveIdentical:{label:'連續相同',nums:consecutiveIdenticalAllNums},
    cpSrtB:{label:'粗體 <b>',nums:bNums},
    cpSrtI:{label:'斜體 <i>',nums:iNums},
    cpSrtU:{label:'底線 <u>',nums:uNums},
    cpSrtFont:{label:'顏色 <font>',nums:fontNums},
    cpSrtPos:{label:'定位 {\\an}',nums:posNums},
  };
  for(const [key,group] of Object.entries(selectAllGroups)){
    const btn=panel.querySelector(`.cp-select-all[data-select-check="${key}"]`);
    if(!btn) continue;
    const count=group.nums.length;
    btn.disabled=count===0;
    btn.title=count?`全選所有「${group.label}」字幕（共 ${count} 句）`:`目前沒有「${group.label}」字幕`;
  }
  const srtBadge=$('cpSrtSummaryBadge');
  if(srtBadge){
    const srtHits=new Set([...bNums,...iNums,...uNums,...fontNums,...posNums]).size;
    srtBadge.textContent=srtHits?`${srtHits} 句`:'無';
    srtBadge.classList.toggle('has-hits',srtHits>0);
  }
  panel.onclick=event=>{
    const selectBtn=event.target.closest('.cp-select-all[data-select-check]');
    if(selectBtn){
      const group=selectAllGroups[selectBtn.dataset.selectCheck];
      if(!group||!group.nums.length) return;
      const ids=group.nums.map(n=>list[n-1]?.id).filter(Boolean);
      if(!ids.length) return;
      const filterEl=$('subStyleFilter');
      if(filterEl&&filterEl.value){
        filterEl.value='';
        renderSubList();
      }
      selectCue(ids[0],{seek:true,pointer:true,alignPlayhead:true,revealBlock:'center',group:ids});
      showToast(`已全選 ${ids.length} 句「${group.label}」字幕`);
      return;
    }
    const button=event.target.closest('.cp-num');
    if(!button)return;
    const index=Number(button.dataset.idx)-1, cue=list[index];
    if(!cue)return;
    const end=Number(button.dataset.endIdx);
    selectCue(cue.id,{seek:true,pointer:true,alignPlayhead:true,revealBlock:'center',
      group:end>index+1?list.slice(index,end).map(item=>item.id):null});
  };
}

let _styleSumT = null;
function refreshStyleSummaries(){
  clearTimeout(_styleSumT);
  _styleSumT = setTimeout(() => {
    clearPresetNameCache();

    const filterEl = $('subStyleFilter');
    if (filterEl) {
      const allList = State.cues.filter(c=>(c.track||0)===State.listTrack);
      const oldVal = filterEl.value;
      const newVal = updateStyleFilterOptions(allList);
      const expected=filteredSubtitleCues().map(c=>c.id);
      const shown=viewport.cues.map(cue=>cue.id);
      if (oldVal !== newVal || expected.length!==shown.length || expected.some((id,i)=>id!==shown[i])) {
        renderSubList();
        return;
      }
    }

    const rows=sublist.querySelectorAll('.sub-row'); if(!rows.length)return;
    const byId=new Map(State.cues.map(c=>[c.id,c]));
    for(const row of rows){
      const c=byId.get(row.dataset.id); if(!c)continue;
      const sty=row.querySelector('.sub-sty'); if(sty)sty.innerHTML=styleSummaryHtml(c);
      const nm=row.querySelector('.sub-styname'); if(nm)nm.innerHTML=styleDisclosureHtml(c);
    }
    renderCueBlocks();
  }, 50);
}

function updateStyleFilterOptions(allList) {
  const filterEl = $('subStyleFilter');
  if (!filterEl) return '';
  
  const usedStyles = new Set();
  for (const c of allList) {
    usedStyles.add(styleFilterInfo(c).label);
  }
  
  const curVal = filterEl.value;
  let html = `<option value="">所有樣式</option><option value="__non_default">自訂樣式（非預設）</option>`;
  const sorted = Array.from(usedStyles).sort();
  for (const s of sorted) {
    html += `<option value="${escapeHTML(s)}">${escapeHTML(s)}</option>`;
  }
  filterEl.innerHTML = html;
  filterEl.style.display = 'inline-block';
  
  if (curVal === '__non_default' || usedStyles.has(curVal)) {
    filterEl.value = curVal;
  } else {
    filterEl.value = '';
  }
  return filterEl.value;
}

function renderSubList(){
  clearPresetNameCache();
  
  const filterEl = $('subStyleFilter');
  const hasTabTrack = hasSubtitleTrackForCurrentTab(State.listTrack);
  const allList = hasTabTrack ? State.cues.filter(c=>(c.track||0)===State.listTrack) : [];
  
  if (filterEl) {
    updateStyleFilterOptions(allList);
    filterEl.disabled = !hasTabTrack;
  }

  const list = hasTabTrack ? filteredSubtitleCues() : [];
  trackIndices = new Map(allList.map((cue,i)=>[cue.id,i]));
  rowOverlaps = detectOverlaps(allList.filter(c=>c.timed!==false), 0.001);
  viewport.setCues(list);
  refreshIdenticalGroupMarkers();
  if(!list.includes(expandedStyleCue)) expandedStyleCue=null;
  $('subCount').textContent = hasTabTrack
    ? (`共 ${list.length} 句` + (allList.length !== list.length ? ` / ${allList.length} 句` : ''))
    : '無字幕軌';
  const jumpEl=$('subJumpInput');
  if(jumpEl){
    jumpEl.max=String(Math.max(1,allList.length));
    jumpEl.disabled=!hasTabTrack || allList.length===0;
    if(!hasTabTrack || allList.length===0){ jumpEl.value=''; jumpEl.classList.remove('out-of-range'); }
  }
  paintSubtitleWindow(true);
  if(list.length===0){
    const noSubInTab = !hasTabTrack;
    const title = allList.length
      ? '沒有符合樣式的字幕'
      : noSubInTab
        ? '尚無字幕'
        : '此字幕軌尚無字幕';
    const nextStep = allList.length
      ? `改選上方「所有樣式」，即可顯示此軌的 ${allList.length} 句字幕。`
      : noSubInTab
        ? (State.timelineLangTab
          ? '此序列目前沒有字幕軌；如需上字幕，可點下方時間軸的「＋ 字幕軌」。'
          : '匯入字幕檔，或點上方新增空白按鈕在播放點新增字幕。')
        : State.tracks[State.listTrack]?.locked
          ? '此字幕軌已鎖定。請先在時間軸解鎖，再新增字幕。'
          : '匯入字幕檔，或點上方新增空白按鈕在播放點新增字幕。';
    sublist.innerHTML=`<div class="empty"><strong>${title}</strong><p>${nextStep}</p></div>`;
  }
  renderCheckPanel();
}

function paintSubtitleWindow(refresh, revealId){
  const list=viewport.cues;
  const editingRows = new Map();
  const timeEditingRows = new Set();
  for(const [txt, {cue, owner}] of textEditors){
    const row=txt.closest('.sub-row');
    if(owner.isCurrent() && !State.tracks[cue.track||0]?.locked && list.includes(cue) && row?.parentElement===sublist)
      editingRows.set(cue.id,row);
    else endTextEditor(txt,true);
  }
  for(const [input,editor] of inlineTimeEditors){
    if(input.isConnected && editor.row?.contains(input) && editor.isCurrent()
      && list.includes(editor.cue) && editor.row.parentElement===sublist){
      editingRows.set(editor.cue.id,editor.row);timeEditingRows.add(editor.row);
    } else editor.discard();
  }

  const oldRows=new Map([...sublist.querySelectorAll('.sub-row')].map(row=>[row.dataset.id,row]));
  const focusedRow=document.activeElement?.closest?.('.sub-row');
  const slots=viewport.slots([...editingRows.keys(),focusedRow?.dataset.id,revealId]);
  const template=document.createElement('template');
  const newSlots=slots.filter(slot=>slot.cue && (refresh||!oldRows.has(slot.cue.id)));
  template.innerHTML=newSlots.map(({cue})=>_subRowHTML(cue,trackIndices.get(cue.id),rowOverlaps)).join('');
  const newRows=new Map([...template.content.children].map(row=>[row.dataset.id,row]));
  const gaps=[...sublist.querySelectorAll('.sub-list-gap')];
  const wanted=slots.map(({cue,gap})=>{
    if(!cue){
      const spacer=gaps.shift()||document.createElement('div');
      spacer.className='sub-list-gap';
      spacer.setAttribute('aria-hidden','true');
      spacer.style.height=gap+'px';
      return spacer;
    }
    const rendered=newRows.get(cue.id);
    if(!rendered)return oldRows.get(cue.id);
    const row=editingRows.get(cue.id);
    if(!row)return rendered;
    row.className=rendered.className;
    for(const selector of ['.idx',...(timeEditingRows.has(row)?[]:['.times']),'.sub-sty','.sub-styname'])
      row.querySelector(selector).innerHTML=rendered.querySelector(selector).innerHTML;
    const txt=row.querySelector('.txt');
    if(txt?.contentEditable!=='true') txt.innerHTML=rendered.querySelector('.txt').innerHTML;
    return row;
  });
  {
    let cursor=sublist.firstChild;
    for(const row of wanted){
      // Move the other rows around the focused editor; moving the editor node
      // itself can blur it and commit or discard a still-active draft.
      if(row===focusedRow && row!==cursor && row.parentElement===sublist){
        while(cursor && cursor!==row){const next=cursor.nextSibling;sublist.insertBefore(cursor,row.nextSibling);cursor=next;}
      }
      if(row===cursor) cursor=cursor.nextSibling;
      else sublist.insertBefore(row,cursor);
    }
    while(cursor){ const next=cursor.nextSibling; cursor.remove(); cursor=next; }
  }
  viewport.observeRows(wanted.filter(row=>row.dataset.id));
}

function subtitleRow(id){
  if(id==null)return null;
  const find=()=>[...sublist.querySelectorAll('.sub-row')].find(item=>item.dataset.id===String(id));
  let row=find();
  if(!row){viewport.reveal(id);row=find();}
  return row;
}

function refreshSearchHighlights(){
  for(const row of sublist.querySelectorAll('.sub-row')){
    const id=row.dataset.id,cue=viewport.cue(id);
    if(!cue)continue;
    row.classList.toggle('search-hit',isSearchHit(id));
    const text=row.querySelector('.txt');
    if(text.contentEditable!=='true')text.innerHTML=_txtInner(cue.text);
  }
}

function lineCountClass(text){
  // 舊式換行由匯入 parser 正規化；runtime 的 URL／字面斜線不是換行。
  const n=((text||'').match(/\n/g)||[]).length;
  return n>=2?' multi-line':n===1?' two-line':'';
}

function _rowClass(c){
  const classes = [];
  if(c.timed===false) classes.push('no-time');
  if(!(c.text||'').trim()) classes.push('blank');
  else {
    const lc = lineCountClass(c.text).trim();
    if(lc) classes.push(lc);
  }
  return classes.join(' ');
}

function _highlightSlice(text, start, end, ranges) {
  let out = '', pos = start;
  for (const [s, e] of ranges) {
    if (e <= start) continue;
    if (s >= end) break;
    const cs = Math.max(s, start), ce = Math.min(e, end);
    if (cs > pos) out += escapeHTMLWithSpaces(text.slice(pos, cs));
    out += `<span class="search-match">${escapeHTMLWithSpaces(text.slice(cs, ce))}</span>`;
    pos = ce;
  }
  if (pos < end) out += escapeHTMLWithSpaces(text.slice(pos, end));
  return out;
}

function _lineLenHTML(line,limit){
  const ranges = searchMatchRanges(line);
  if(line.length<=limit) return _highlightSlice(line, 0, line.length, ranges);
  return _highlightSlice(line, 0, limit, ranges)+`<span class="over-len">${_highlightSlice(line, limit, line.length, ranges)}</span>`;
}

const LINE_BREAK_MARK_HTML = '<span class="line-break-mark" role="img" aria-label="換行" title="換行" data-symbol="↵"></span><br>';

function _txtInner(text,limit=_checkLenLimit){
  if(!(text||'').trim()) return '<span class="blank-label">(空白字幕)</span>';
  if(!limit) return txtHTML(text||'').replace(/\r?\n/g, LINE_BREAK_MARK_HTML);
  return (text||'').split(/\r?\n/).map(line=>_lineLenHTML(line,limit)).join(LINE_BREAK_MARK_HTML);
}

function _subRowHTML(c,i,overlaps){
  const rc=_rowClass(c);
  const containsHit=_checkContains.length&&_checkContains.some(kw=>(c.text||'').toLowerCase().includes(kw.toLowerCase()));
  const cls='sub-row'+(rc?' '+rc:'')+(isSearchHit(c.id)?' search-hit':'')+(isSel(c.id)?' sel':'')+(c.id===State.selectedId?' primary':'')+(c.id===State.activeId?' active':'')+(overlaps?.has(c.id)?' overlap':'')+(containsHit?' contains-match':'');
  const timed=c.timed!==false;
  const group=identicalById.get(c.id);
  return `<div class="${cls}${group?' identical-group-'+group.color:''}${expandedStyleCue===c?' style-expanded':''}" data-id="${escapeHTML(c.id)}" tabindex="-1"${group?` data-identical-group="${group.number}"`:''}>`+
    `<div class="idx"${group?` title="第 ${group.number} 組相同字幕"`:''}>${i+1}</div>`+
    `<div class="body">`+
      `<div class="times">`+
         (timed?`<span class="tin">${secToEncore(c.start,State.fps,State.dropFrame)}</span> → <span class="tout">${secToEncore(c.end,State.fps,State.dropFrame)}</span>`
               :`<span class="tin untimed">--:--:--:--</span> → <span class="tout untimed">--:--:--:--</span>`)+
        (timed?`<span class="dur">${(c.end-c.start).toFixed(2)}s</span>`:``)+
      `</div>`+
      `<div class="txt" contenteditable="false" spellcheck="false">${_txtInner(c.text)}</div>`+
    `</div>`+
    `<div class="sub-sty">${styleSummaryHtml(c)}</div>`+
    `<div class="sub-styname">${styleDisclosureHtml(c)}</div>`+
  `</div>`;
}

function styleDisclosureHtml(cue){
  const label=styleNameHtml(cue),expanded=expandedStyleCue===cue;
  return `${label}<button type="button" class="style-disclosure" aria-expanded="${expanded}" aria-label="此句的樣式詳情" title="顯示或收合此句的樣式詳情"><span aria-hidden="true">⌄</span></button>`;
}

function renderSubRow(id, { check = true } = {}){
  const row=sublist.querySelector(`.sub-row[data-id="${id}"]`); if(!row)return;
  const c=State.cues.find(x=>x.id===id); if(!c)return;
  const timed=c.timed!==false;
  const times=row.querySelector('.times');
  const input=times?.querySelector('input.tc-edit'), editor=inlineTimeEditors.get(input);
  const keepTimeEditor=!!editor && editor.isCurrent();
  if(editor && !keepTimeEditor) editor.discard();
  if(!keepTimeEditor){
   if(timed)times.innerHTML=`<span class="tin">${secToEncore(c.start,State.fps,State.dropFrame)}</span> → <span class="tout">${secToEncore(c.end,State.fps,State.dropFrame)}</span><span class="dur">${(c.end-c.start).toFixed(2)}s</span>`;
   else times.innerHTML=`<span class="tin untimed">--:--:--:--</span> → <span class="tout untimed">--:--:--:--</span>`;
  }
  const rc = _rowClass(c);
  row.classList.remove('no-time', 'blank', 'two-line', 'multi-line');
  if (rc) rc.split(' ').filter(Boolean).forEach(cls => row.classList.add(cls));
  const txt=row.querySelector('.txt');
  if(txt&&txt.contentEditable!=='true') txt.innerHTML=_txtInner(c.text);
  refreshIdenticalGroupMarkers();
  if(check) renderCheckPanel();
}

function seekCueFromSelection(target, pointer, alignPlayhead = false) {
  if(pointer) requestPointerSeek(target); else Media.seek(target);
  emit(alignPlayhead ? 'playhead:align' : 'playhead:ensure');
  emit('render:videoSub');
}

function selectCue(id,opts){
  opts=opts||{};
  const target=State.cues.find(c=>c.id===id);
  if(id!=null && !target) return false;
  // Selection/reveal is read-only. The edit transactions enforce track locks.
  finalizeProvisionalCueEnds(id);

  if(id==null){
    deselect('sub');
    State.activeEdge='start';
    refreshSelectionUI(opts);
    const status=$('stSel');
    if(status) status.innerHTML=formatSubSelectionHTML();
    updatePlayhead();
    return true;
  }

  let picked, primary;
  if(opts.additive){
    picked=[...State.selectedIds];
    const i=picked.indexOf(id);
    if(i>=0)picked.splice(i,1); else picked.push(id);
    primary=picked[picked.length-1]??null;
  }else if(opts.range && State.selectedId){
    const ids=filteredSubtitleCues(target.track||0).map(c=>c.id);
    const a=ids.indexOf(State.selectedId), b=ids.indexOf(id);
    picked = (a>=0&&b>=0) ? ids.slice(Math.min(a,b),Math.max(a,b)+1) : [...State.selectedIds];
    primary=State.selectedId; 
  }else{ picked=opts.group || [id]; primary=id; }
  
  setSelection({ kind:'sub', ids:picked, primary });
  State.activeEdge='start';
  const c=State.cues.find(x=>x.id===id);
  if(c && !opts.additive && !opts.range){
    const tk=c.track||0;
    if(State.timelineLangTab && !visibleSubtitleTrackIndicesInTab(State.tracks, State.timelineLangTab).includes(tk)){
      selectTimelineLanguageTab('', { announce: false });
    }
    if(tk!==State.listTrack){ State.listTrack=tk; emit('render:listTrackSel'); renderSubList(); refreshTrackGutterActive(); }
  }
  refreshSelectionUI(opts);
  let alignedPlayhead = false;
  if(opts.seek&&c){
    if(c.timed!==false){
      const t = Media.displayTime();
      if(t < c.start || t >= c.end){
        const target=snapTimeToFrame(c.start, State.fps, State.dropFrame);
        seekCueFromSelection(target, opts.pointer, !!opts.alignPlayhead);
        alignedPlayhead = !!opts.alignPlayhead;
      }
    }else{
      const tkCues = State.cues.filter(x=>(x.track||0)===(c.track||0));
      const idx = tkCues.findIndex(x=>x.id===c.id);
      if(idx>0){
        let prev = tkCues[idx-1];
        if(prev.timed!==false){
          const target=snapTimeToFrame(prev.end, State.fps, State.dropFrame);
          seekCueFromSelection(target, opts.pointer, !!opts.alignPlayhead);
          alignedPlayhead = !!opts.alignPlayhead;
        }
      }
    }
  }
  if (opts.alignPlayhead && c && !alignedPlayhead) {
    emit('playhead:align');
  }
  const stSelEl = $('stSel');
  if (stSelEl) stSelEl.innerHTML = formatSubSelectionHTML();
  updatePlayhead();
}

function selectCueSingle(id,seek){ selectCue(id,{seek}); }

function jumpToSubtitleNumber(rawValue, { clampOutOfRange = false, revealBlock = 'center' } = {}){
  const text=String(rawValue ?? '').trim();
  if(!text) return { status:'empty' };
  const parsed=Number(text);
  if(!Number.isInteger(parsed) || parsed < 1) return { status:'invalid' };
  const allList=State.cues.filter(c=>(c.track||0)===State.listTrack);
  if(!allList.length) return { status:'no-cues', total:0 };
  if(parsed > allList.length){
    if(!clampOutOfRange) return { status:'out-of-range', total:allList.length };
    const target=allList[allList.length - 1];
    selectCue(target.id, { seek:true, alignPlayhead:true, revealBlock });
    return { status:'clamped', index:allList.length, total:allList.length, cue:target };
  }
  const target=allList[parsed - 1];
  selectCue(target.id, { seek:true, alignPlayhead:true, revealBlock });
  return { status:'selected', index:parsed, total:allList.length, cue:target };
}

function bindSubtitleJumpInput(input = $('subJumpInput')){
  if(!input || input.dataset.jumpBound === '1') return;
  input.dataset.jumpBound='1';
  input.addEventListener('focus',()=>{
    if(input.value) input.select();
  });
  input.addEventListener('input',()=>{
    const res=jumpToSubtitleNumber(input.value, { clampOutOfRange:false });
    input.classList.toggle('out-of-range', res.status === 'out-of-range');
  });
  input.addEventListener('keydown',e=>{
    if(e.isComposing || e.keyCode===229) return;
    if(e.key==='Enter'){
      e.preventDefault();
      e.stopPropagation();
      const res=jumpToSubtitleNumber(input.value, { clampOutOfRange:true });
      input.classList.remove('out-of-range');
      if(res.status==='clamped'){
        input.value=String(res.index);
        showToast(`目前軌道共 ${res.total} 句，已前往第 ${res.index} 句`);
      } else if(res.status==='no-cues'){
        showToast('目前字幕軌尚無字幕');
      }
      input.blur();
    } else if(e.key==='Escape'){
      e.preventDefault();
      e.stopPropagation();
      input.classList.remove('out-of-range');
      input.blur();
    }
  });
  input.addEventListener('blur',()=>{
    input.classList.remove('out-of-range');
  });
  input.addEventListener('wheel',e=>{
    if(!(e.deltaY || e.deltaX)) return;
    e.preventDefault();
    const allList=State.cues.filter(c=>(c.track||0)===State.listTrack);
    if(!allList.length) return;
    const step=e.shiftKey ? 5 : 1;
    const delta=(e.deltaY || e.deltaX) < 0 ? step : -step;
    const curParsed=Number.parseInt(String(input.value||'').trim(),10);
    const activeIdx=State.selectedId ? allList.findIndex(c=>c.id===State.selectedId)+1 : 0;
    const base=Number.isInteger(curParsed) && curParsed>=1 ? curParsed : (activeIdx || 1);
    const nextIdx=Math.max(1,Math.min(allList.length,base+delta));
    input.value=String(nextIdx);
    input.classList.remove('out-of-range');
    jumpToSubtitleNumber(nextIdx, { clampOutOfRange:true });
  },{ passive:false });
}

function requestTimeEdit(cue,operation,value){
  const plan=planCueTimeEdit(cue,operation,value);
  if(!plan.ok) return plan;
  return requestSubtitleRemoval({targets:plan.changed?planContainedCueRemovals([plan.next]):[],
    title:'調整時間會覆蓋字幕',detail:'這次時間調整會完整覆蓋並移除其他字幕。',confirmLabel:'確認調整',
    commit:()=>editCue({cueId:cue.id,operation,value})});
}

function commitCueTimeEdit(c, edge, { touchedIds = [] } = {}){
  const tk=c.track||0;
  const trackCues=()=>State.cues.filter(x=>(x.track||0)===tk);
  const timingKey=x=>(x.timed===false ? 'untimed' : `${x.start}|${x.end}`);
  const beforeList=trackCues();
  const before=beforeList.map(x=>x.id).join(',');
  const beforeTiming=new Map(beforeList.map(x=>[x.id,timingKey(x)]));
  finalizeCueTimeEdit(c,edge,{select:false,render:false});
  const afterList=trackCues();
  if(tk===State.listTrack && before===afterList.map(x=>x.id).join(',')){
    const dirtyIds=new Set([c.id, ...(Array.isArray(touchedIds) ? touchedIds : [])]);
    for(const x of afterList){
      if(beforeTiming.get(x.id)!==timingKey(x)) dirtyIds.add(x.id);
    }
    for(const id of dirtyIds) renderSubRow(id, { check: false });
    renderCheckPanel();
    const ov=detectOverlaps(afterList.filter(x=>x.timed!==false), 0.001);
    rowOverlaps=ov;
    for(const row of sublist.children){ const id=row.dataset?.id; if(id) row.classList.toggle('overlap', ov.has(id)); }
    renderCueBlocks();
    emit('render:videoSub'); emit('mpv:refreshSubs');
  } else {
    emit('render:all');
  }
  selectCue(c.id, { preventScroll: edge === 'start' });
  State.activeEdge=edge;
}

function refreshSelectionUI(opts={}){
  const revealSeq=++_selectionRevealSeq;
  const filter=$('subStyleFilter');
  if(!opts.preventScroll && filter?.value){
    const visible=new Set(filteredSubtitleCues().map(c=>c.id));
    if(State.cues.some(c=>(c.track||0)===State.listTrack && isSel(c.id) && !visible.has(c.id))){
      filter.value='';renderSubList();
    }
  }
  sublist.querySelectorAll('.sub-row').forEach(r=>{
    r.classList.toggle('sel',isSel(r.dataset.id));
    r.classList.toggle('primary',r.dataset.id===State.selectedId);
  });
  const row=State.selectedId&&!opts.preventScroll&&subtitleRow(State.selectedId);
  if(row && !opts.preventScroll){
    const selectedId=State.selectedId;
    const reveal=()=>{
      if(_selectionRevealSeq!==revealSeq||State.selectedId!==selectedId)return;
      const currentRow=sublist.querySelector(`.sub-row[data-id="${selectedId}"]`);
      if(!currentRow)return;
      if(State.subMode && !opts.revealBlock){
        const allRows = Array.from(sublist.querySelectorAll('.sub-row'));
        const idx = allRows.indexOf(currentRow);
        if (idx !== -1) {
          const targetRow = allRows[Math.max(0, idx - 4)];
          sublist.scrollTop = targetRow.offsetTop;
        }
      } else {
        currentRow.scrollIntoView?.({block:opts.revealBlock || 'nearest'});
      }
    };
    reveal();
    // content-visibility:auto 會分批把離屏列的估計高度換成實際高度。
    // 下一幀看似穩定後仍可能再重排。短暫追蹤實際 viewport，僅在目標
    // 被推出可視範圍時重捲；較新的選取會取消舊工作，最多八幀便停止。
    let remaining=8;
    const reconcile=()=>{
      if(_selectionRevealSeq!==revealSeq || State.selectedId!==selectedId)return;
      const currentRow=sublist.querySelector(`.sub-row[data-id="${selectedId}"]`);
      if(!currentRow)return;
      const box=currentRow.getBoundingClientRect(), viewport=sublist.getBoundingClientRect();
      const fits=box.top>=viewport.top-1 && (box.height>viewport.height || box.bottom<=viewport.bottom+1);
      if(remaining===8 || !fits)reveal();
      if(--remaining>0)requestAnimationFrame(reconcile);
    };
    requestAnimationFrame(reconcile);
  }
  renderCueBlocks({ selectionOnly: true });
  updateTlSel();
  emit('render:trackStyle'); 
}

function syncSubListToTime(targetTime, { selectActive = true } = {}) {
  const t = Number.isFinite(Number(targetTime)) ? Math.max(0, Number(targetTime)) : 0;
  if (!hasSubtitleTrackForCurrentTab(State.listTrack)) {
    setSelection({ kind: 'sub', ids: [] });
    renderSubList();
    if (sublist) {
      refreshSelectionUI({ preventScroll: true });
      sublist.querySelectorAll('.sub-row.active').forEach(r => r.classList.remove('active'));
      sublist.scrollTop = 0;
    }
    return { activeCue: null, nearestCue: null, trackIndex: State.listTrack };
  }
  const timed = State.cues
    .filter(c => (c.track || 0) === State.listTrack && c.timed !== false)
    .sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const activeCue = timed.find(c => t >= c.start - 1e-4 && t <= c.end + 1e-4) || null;
  const nearestCue = activeCue || timed.find(c => c.start >= t) || timed.at(-1) || null;
  const filter = $('subStyleFilter');
  if (filter?.value && nearestCue) {
    filter.value = '';
  }
  if (activeCue && selectActive) {
    setSelection({ kind: 'sub', ids: [activeCue.id], primary: activeCue.id });
    renderSubList();
    if (!sublist) return { activeCue, nearestCue, trackIndex: State.listTrack };
    subtitleRow(activeCue.id);
    refreshSelectionUI({ revealBlock: 'center' });
    sublist.querySelectorAll('.sub-row').forEach(r => {
      r.classList.toggle('active', !State.subMode && r.dataset.id === String(activeCue.id));
    });
    return { activeCue, nearestCue, trackIndex: State.listTrack };
  }

  setSelection({ kind: 'sub', ids: [] });
  renderSubList();
  if (!sublist) return { activeCue: null, nearestCue, trackIndex: State.listTrack };
  refreshSelectionUI({ preventScroll: true });
  sublist.querySelectorAll('.sub-row.active').forEach(r => r.classList.remove('active'));
  if (nearestCue) {
    const revealSeq = ++_selectionRevealSeq;
    const targetId = String(nearestCue.id);
    const revealNearest = () => {
      if (_selectionRevealSeq !== revealSeq) return;
      const row = subtitleRow(targetId);
      row?.scrollIntoView?.({ block: 'center' });
    };
    revealNearest();
    let remaining = 6;
    const reconcile = () => {
      if (_selectionRevealSeq !== revealSeq) return;
      const row = sublist.querySelector(`.sub-row[data-id="${targetId}"]`);
      if (!row) return;
      const box = row.getBoundingClientRect();
      const vp = sublist.getBoundingClientRect();
      const fits = box.top >= vp.top - 1 && (box.height > vp.height || box.bottom <= vp.bottom + 1);
      if (remaining === 6 || !fits) revealNearest();
      if (--remaining > 0) requestAnimationFrame(reconcile);
    };
    requestAnimationFrame(reconcile);
  } else {
    sublist.scrollTop = 0;
  }
  return { activeCue: null, nearestCue, trackIndex: State.listTrack };
}

const _splittingTextEditors=new WeakSet();

const textEditors=new Map();
function beginTextEditor(txt,c){
  const owner=beginCueEdit(c,{preview:true});
  if(!owner){ txt.contentEditable='false'; return null; }
  const entry={cue:c,owner};
  textEditors.set(txt,entry);
  return entry;
}
function ownedTextEditor(txt,c){
  const entry=textEditors.get(txt);
  return entry?.cue===c && entry.owner.isCurrent() ? entry : null;
}
function endTextEditor(txt,cancel=false){
  const entry=textEditors.get(txt);
  if(!entry) return;
  if(cancel) entry.owner.cancel(); else entry.owner.release();
  textEditors.delete(txt);
}
function discardUnownedTextEditor(txt,c){
  endTextEditor(txt);
  txt.contentEditable='false';
  if(c) {
    cueTrackLocked(c,'編輯字幕');
    txt.innerHTML=_txtInner(c.text);
  }
}

function splitCueAtCursor(c, txtEl){
  if(!ownedTextEditor(txtEl,c)) return;
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const track=State.tracks[c.track||0];
  const sel=window.getSelection();
  if(!sel.rangeCount)return;

  const range=sel.getRangeAt(0).cloneRange();
  range.collapse(true);
  const MARK='\x01';
  const markerNode=document.createTextNode(MARK);
  range.insertNode(markerNode);

  let raw=txtEl.innerText;
  markerNode.parentNode.removeChild(markerNode);

  let markerPos=raw.indexOf(MARK);
  if(markerPos<0) markerPos=raw.length;

  let full=raw.replace(MARK,'');
  if(full.endsWith('\n')&&!(c.text||'').endsWith('\n')){
    full=full.slice(0,-1);
    if(markerPos>full.length) markerPos=full.length;
  }

  const textBefore=full.slice(0,markerPos);
  const textAfter=full.slice(markerPos);

  _splittingTextEditors.add(txtEl);
  let result;
  try{
    result=ownedTextEditor(txtEl,c).owner.split({
      textBefore,
      textAfter,
      timelineTime:Media.displayTime(),
      beforeCommit:()=>endTextEditor(txtEl),
    });
    if(!result.ok)return;
    // splitCue 會同步觸發 render:all 並重建列表。交易期間的舊 editor 若先
    // focusout，會把尚未切除的全文寫回模型；上方 WeakSet 讓該次失焦略過提交。
    // 同時同步舊節點與重建後的現行節點，讓沒有 render:all 訂閱者的環境也一致。
    const currentTxt=sublist.querySelector(`.sub-row[data-id="${c.id}"] .txt`);
    for(const editor of new Set([txtEl,currentTxt])){
      if(!editor)continue;
      editor.dataset.orig=textBefore;
      editor.innerHTML=_txtInner(textBefore);
      editor.contentEditable='false';
    }
  }finally{
    _splittingTextEditors.delete(txtEl);
  }
  const newCue=result.cue;
  const focusedAfterSplit=document.activeElement;

  requestAnimationFrame(()=>{
    if(!ownsWorkspace() || !State.cues.includes(newCue) || State.tracks[newCue.track||0]!==track ||
      track?.locked || newCue.text!==textAfter || State.selectedId!==newCue.id ||
      document.activeElement!==focusedAfterSplit) return;
    const nr=subtitleRow(newCue.id);
    if(!nr)return;
    const nt=nr.querySelector('.txt');
    if(!nt || nt.contentEditable==='true' || !beginTextEditor(nt,newCue))return;
    nt.innerText=textAfter;
    nt.dataset.orig=textAfter;
    nt.contentEditable='true';
    nt.focus();
    try{
      const r=document.createRange(),s=window.getSelection();
      r.setStart(nt,0); r.collapse(true);
      s.removeAllRanges(); s.addRange(r);
    }catch(_){}
  },30);
}

sublist?.addEventListener?.('click', e => {
  const button=e.target.closest('.style-disclosure');
  if(!button)return;
  const row=button.closest('.sub-row'),cue=State.cues.find(item=>item.id===row.dataset.id);
  expandedStyleCue=expandedStyleCue===cue?null:cue;
  for(const item of sublist.querySelectorAll('.sub-row')){
    const expanded=item.dataset.id===expandedStyleCue?.id;
    item.classList.toggle('style-expanded',expanded);
    item.querySelector('.style-disclosure')?.setAttribute('aria-expanded',String(expanded));
  }
});

sublist?.addEventListener?.('mousedown', e => {
  if (e.button === 2) return;
  const row = e.target.closest('.sub-row');
  if (!row) return;
  if(e.target.closest('.style-disclosure'))return;
  const c = State.cues.find(x => x.id === row.dataset.id);
  if (!c) return;

  if (_swapEdit !== null) {
    e.preventDefault();
    _swapEdit.commit(c);
    cancelSwapMode(); return;
  }
  const txtEl = row.querySelector('.txt');
  if (txtEl && txtEl.contentEditable === 'true' && (e.target === txtEl || txtEl.contains(e.target))) return;
  if (e.shiftKey) e.preventDefault();
  if (document.activeElement === txtEl) txtEl.blur();
  const _noMod = !(e.ctrlKey || e.metaKey || e.shiftKey);
  const _alreadySel = _noMod && State.selectedId === c.id && State.selectedIds.length === 1;
  const _pt = Media.displayTime();
  const _ptInside = _alreadySel && c.timed !== false && _pt >= c.start && _pt <= c.end;
  selectCue(c.id, { additive: e.ctrlKey || e.metaKey, range: e.shiftKey, seek: _noMod && !_ptInside, pointer: true, alignPlayhead: _noMod });
});

async function openInlineCueTextEditor(c) {
  if (!c) return false;
  const track = State.tracks[c.track || 0];
  if (cueTrackLocked(c, '編輯字幕')) return false;
  await ensureProjectSaved();
  if (State.cues.find(item => item.id === c.id) !== c || State.tracks[c.track || 0] !== track || cueTrackLocked(c, '編輯字幕')) return false;
  let row = subtitleRow(c.id);
  if (!row || !row.isConnected) {
    selectCue(c.id, { seek: false, alignPlayhead: false });
    row = subtitleRow(c.id);
  }
  if (!row || !row.isConnected) return false;
  const t = row.querySelector('.txt');
  if (!t) return false;
  endTextEditor(t, true);
  t.dataset.orig = c.text || '';
  t.innerHTML = escapeHTML(c.text || '').replace(/\n/g, '<br>');
  t.contentEditable = 'true';
  t.focus();
  if (!beginTextEditor(t, c)) return false;
  try {
    const r = document.createRange(), s = window.getSelection();
    r.selectNodeContents(t);
    r.collapse(false);
    s.removeAllRanges();
    s.addRange(r);
  } catch (_) {}
  return true;
}

function editSelectedCueText() {
  const id = State.selectedId || (State.selectedIds && State.selectedIds[0]) || null;
  if (!id) return false;
  const c = State.cues.find(x => x.id === id);
  if (!c) return false;
  if (cueTrackLocked(c, '編輯字幕')) return true;
  selectCue(c.id, { seek: false, alignPlayhead: false });
  void openInlineCueTextEditor(c);
  return true;
}

async function startCueInlineTimeEdit(c, field) {
  if (!c) return false;
  const track = State.tracks[c.track || 0];
  if (cueTrackLocked(c, '編輯字幕時間')) return false;
  const row = subtitleRow(c.id);
  if (!row) return false;
  const el = row.querySelector(field === 'tin' ? '.tin' : '.tout');
  if (!el) return false;
  const isCurrent = captureInlineTimeEdit(c, track, row);
  await ensureProjectSaved();
  if (!isCurrent()) return false;
  const options = {
    cue: c,
    isCurrent,
    onStale: commit => {
      if (row.isConnected && State.cues.find(item => item.id === c.id) === c) {
        if (commit && State.tracks[c.track || 0] === track) {
          cueTrackLocked(c, field === 'tin' ? '修改字幕起點' : '修改字幕終點');
        }
        renderSubRow(c.id);
      }
    },
    onTab: dir => {
      if ($('modalBg')?.classList.contains('show') || document.querySelector('dialog[open]')) return;
      if (State.cues.find(item => item.id === c.id) !== c || State.tracks[c.track || 0] !== track || track?.locked) return;
      if (field === 'tin' && dir > 0) {
        void startCueInlineTimeEdit(c, 'tout');
        return;
      }
      if (field === 'tout' && dir < 0) {
        void startCueInlineTimeEdit(c, 'tin');
        return;
      }
      const list = State.cues.filter(item => (item.track || 0) === (c.track || 0));
      const idx = list.indexOf(c);
      if (idx < 0) return;
      const neighbor = list[idx + dir];
      if (!neighbor) return;
      selectCue(neighbor.id, { seek: false, alignPlayhead: false });
      const nextRow = subtitleRow(neighbor.id);
      nextRow?.scrollIntoView?.({ block: 'nearest' });
      void startCueInlineTimeEdit(neighbor, dir > 0 ? 'tin' : 'tout');
    },
  };
  if (field === 'tin') {
    openInlineTimeEdit(el, c.start || 0, t => {
      if (State.cues.find(item => item.id === c.id) === c && State.tracks[c.track || 0] === track) requestTimeEdit(c, 'start', t);
    }, options);
  } else {
    openInlineTimeEdit(el, c.end || 0, t => {
      if (State.cues.find(item => item.id === c.id) === c && State.tracks[c.track || 0] === track) requestTimeEdit(c, 'end', t);
    }, options);
  }
  return true;
}

sublist?.addEventListener?.('dblclick', async e => {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return;
  const tin = e.target.closest('.tin');
  const tout = e.target.closest('.tout');
  if (tin || tout) {
    e.stopPropagation();
    const row = e.target.closest('.sub-row');
    if (!row) return;
    const c = State.cues.find(x => x.id === row.dataset.id);
    if (!c) return;
    await startCueInlineTimeEdit(c, tin ? 'tin' : 'tout');
    return;
  }
  const row = e.target.closest('.sub-row');
  if (!row) return;
  const existingTxt = row.querySelector('.txt');
  if (existingTxt?.contentEditable === 'true' && (e.target === existingTxt || existingTxt.contains(e.target))) return;
  const c = State.cues.find(x => x.id === row.dataset.id);
  if (!c) return;
  e.preventDefault();
  await openInlineCueTextEditor(c);
});

sublist?.addEventListener?.('contextmenu', e => {
  const row = e.target.closest('.sub-row');
  if (!row) return;
  const existingTxt = row.querySelector('.txt');
  if (existingTxt?.contentEditable === 'true' && (e.target === existingTxt || existingTxt.contains(e.target))) return;
  const c = State.cues.find(x => x.id === row.dataset.id);
  if (!c) return;

  const txtEl = e.target.closest('.txt');
  if (txtEl && txtEl.contentEditable === 'true') {
    e.stopPropagation();
    return;
  }

  e.preventDefault();
  if(State.tracks[c.track||0]?.locked){
    showCueMenu(e.clientX,e.clientY,c);
    return;
  }
  if (!isSel(c.id)) selectCue(c.id);
  else { setSelection({ kind:'sub', ids:State.selectedIds, primary:c.id }); refreshSelectionUI(); }
  showCueMenu(e.clientX, e.clientY);
});

let _heavyEditT = null;
function _debouncedHeavyEdit() {
  clearTimeout(_heavyEditT);
  _heavyEditT = setTimeout(() => { _heavyEditT = null; renderCueBlocks(); renderCheckPanel(); }, 50);
}
sublist?.addEventListener?.('input', e => {
  const txt = e.target.closest('.txt');
  if (!txt) return;

  const row = txt.closest('.sub-row');
  if (!row) return;
  const c = State.cues.find(x => x.id === row.dataset.id);
  if (!c || !ownedTextEditor(txt,c)) { discardUnownedTextEditor(txt,c); return; }

  let val = txt.innerText;
  if(val.endsWith('\n') && !(txt.dataset.orig||'').endsWith('\n')) val = val.slice(0, -1);
  const preview=ownedTextEditor(txt,c).owner.previewText(val);
  if(!preview.ok){ val=c.text||''; txt.innerText=val; }
  const rc2 = _rowClass(c);
  row.classList.remove('no-time', 'blank', 'two-line', 'multi-line'); 
  if (rc2) rc2.split(' ').filter(Boolean).forEach(cls => row.classList.add(cls));
  _debouncedHeavyEdit();
});

sublist?.addEventListener?.('focusout', e => {
  const txt = e.target.closest('.txt');
  if (!txt || txt.contentEditable !== 'true' || _splittingTextEditors.has(txt)) return;
  const row = txt.closest('.sub-row');
  if (!row) return;
  const c = State.cues.find(x => x.id === row.dataset.id);
  if (!c || !ownedTextEditor(txt,c)) { discardUnownedTextEditor(txt,c); return; }
  let val = txt.innerText;
  if(val.endsWith('\n') && !(txt.dataset.orig||'').endsWith('\n')) val = val.slice(0, -1);
  const hadPendingHeavy = _heavyEditT !== null;
  if (hadPendingHeavy) { clearTimeout(_heavyEditT); _heavyEditT = null; }
  txt.contentEditable = 'false';
  const res = ownedTextEditor(txt,c).owner.commit({text:val});
  textEditors.delete(txt);
  if (hadPendingHeavy && (!res || !res.changed)) {
    renderCueBlocks();
    renderCheckPanel();
  }
  const currentTxt=sublist.querySelector(`.sub-row[data-id="${c.id}"] .txt`);
  if(currentTxt&&currentTxt.contentEditable!=='true') currentTxt.innerHTML=_txtInner(c.text);
});

sublist?.addEventListener?.('paste', e => {
  const txt = e.target.closest?.('.txt');
  if (!txt || txt.contentEditable !== 'true') return;
  const plain = e.clipboardData?.getData?.('text/plain');
  if (typeof plain !== 'string') return;
  e.preventDefault();
  const normalized = plain.replace(/\r\n?/g, '\n');
  const sel = window.getSelection();
  if (sel?.rangeCount) {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(normalized);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  } else {
    txt.textContent = (txt.innerText || '') + normalized;
  }
  txt.dispatchEvent(new Event('input', { bubbles: true }));
});

sublist?.addEventListener?.('keydown', e => {
  if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
  const txt = e.target.closest('.txt');
  if (!txt || txt.contentEditable !== 'true') return;
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    // 多行文字由瀏覽器移動游標；仍阻止事件冒泡到播放／字幕導航快捷鍵。
    e.stopPropagation();
    return;
  }
  const row = txt.closest('.sub-row');
  if (!row) return;
  const c = State.cues.find(x => x.id === row.dataset.id);
  if (!c) return;

  if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    e.stopPropagation();
    const list = filteredSubtitleCues();
    const idx = list.findIndex(item => item.id === c.id);
    const nextCue = idx >= 0 ? list[idx + (e.shiftKey ? -1 : 1)] : null;
    txt.blur();
    if (nextCue && State.cues.includes(nextCue) && !State.tracks[nextCue.track || 0]?.locked) {
      selectCue(nextCue.id, { seek: nextCue.timed !== false, alignPlayhead: true });
      void openInlineCueTextEditor(nextCue);
    }
    return;
  }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); splitCueAtCursor(c, txt); }
  else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); txt.blur(); }
  else if (e.key === 'Escape') { e.preventDefault(); txt.innerText = txt.dataset.orig || ''; txt.blur(); }
  e.stopPropagation();
});

function searchUpdate(raw) {
  _searchUpdate(raw, selectCue);
}
function searchNav(dir) {
  _searchNav(dir, selectCue);
}
function searchReplace(all) {
  const ri=$('replaceInput'); const repText=ri?ri.value:'';
  _searchReplace(all, repText);
}
function updateSearchCount() {
  const el=$('searchCount');
  const countText=getSearchCountText();
  const stats=getSearchStats();
  if(el) el.textContent = countText;
  const allTracksBtn=$('searchAllTracksBtn');
  if(allTracksBtn){
    allTracksBtn.classList.toggle('active',stats.allTracks);
    allTracksBtn.setAttribute('aria-pressed',String(stats.allTracks));
  }
  const caseBtn=$('searchCaseSensitiveBtn');
  if(caseBtn){
    caseBtn.classList.toggle('active',stats.caseSensitive);
    caseBtn.setAttribute('aria-pressed',String(stats.caseSensitive));
  }
  const regexBtn=$('searchRegexBtn');
  if(regexBtn){
    regexBtn.classList.toggle('active',!!stats.regex);
    regexBtn.setAttribute('aria-pressed',String(!!stats.regex));
  }
  const selOnlyBtn=$('searchSelectionOnlyBtn');
  if(selOnlyBtn){
    selOnlyBtn.classList.toggle('active',!!stats.selectionOnly);
    selOnlyBtn.setAttribute('aria-pressed',String(!!stats.selectionOnly));
  }
  const feedback=$('searchFeedback');
  const hasCues=stats.allTracks ? State.cues.length>0 : State.cues.some(c=>(c.track||0)===State.listTrack);
  const currentTargetLocked=stats.allTracks
    ? (stats.total>0 ? !!State.tracks?.[stats.currentTrack]?.locked : !!(State.tracks||[]).every(t=>t?.locked))
    : !!State.tracks[State.listTrack]?.locked;
  const allTargetsLocked=stats.allTracks
    ? !(State.tracks||[]).some(t=>!t?.locked)
    : !!State.tracks[State.listTrack]?.locked;
  const feedbackMsg=!hasCues?(stats.allTracks?'目前專案尚無字幕':'此字幕軌尚無字幕')
    : stats.regexError?stats.regexError
    : stats.selectionOnly && stats.selectionScopeCount===0?'尚未選取字幕，請先選取範圍或關閉「選取範圍」'
    : countText==='無結果'?'無符合結果，請調整關鍵字'
    : allTargetsLocked?'軌道已鎖定，請先解鎖再取代'
    : stats.allTracks && stats.trackCount>0
      ? `跨 ${stats.trackCount} 條字幕軌命中`
      : '';
  if(feedback){
    feedback.textContent=feedbackMsg;
    feedback.hidden=!feedbackMsg;
  }
  const searchDialog=$('searchDialog');
  const hasMatches=!!countText&&countText!=='無結果'&&countText!=='語法錯誤';
  searchDialog?.querySelectorAll('[data-act="search-prev"],[data-act="search-next"],[data-act="search-select-all"]').forEach(button=>{button.disabled=!hasMatches;});
  const repOneBtn=searchDialog?.querySelector('[data-act="replace-one"]');
  if(repOneBtn) repOneBtn.disabled=!hasMatches||currentTargetLocked;
  const repAllBtn=searchDialog?.querySelector('[data-act="replace-all"]');
  if(repAllBtn) repAllBtn.disabled=!hasMatches||allTargetsLocked;
  const badge = $('searchDialogTrackBadge');
  if(badge) {
    const selTag = stats.selectionOnly && stats.selectionScopeCount > 0 ? ` · 已選${stats.selectionScopeCount}句` : '';
    if(stats.allTracks){
      const curTkName=State.tracks?.[stats.currentTrack]?.name || (`軌道 ${stats.currentTrack + 1}`);
      badge.textContent = stats.total>0 ? `[全部軌道 · ${curTkName}${selTag}]` : `[全部軌道${selTag}]`;
      badge.title = '目前搜尋與全取代範圍涵蓋全部未鎖定字幕軌道';
    } else {
      const tk = State.listTrack || 0;
      const trackName = State.tracks?.[tk]?.name || ('軌道 ' + (tk + 1));
      badge.textContent = `[${trackName}${selTag}]`;
      badge.title = `目前搜尋範圍作用於「${trackName}」字幕軌`;
    }
  }
}
function addCue(start, end, text, track, options) {
  return _addCue(start, end, text, track, options);
}
function addCueRelative(dir) {
  return _addCueRelative(dir);
}
function pasteCues() {
  _pasteCues();
}

function deleteSelectedWithPrompt() {
  const ids = State.selectedIds.length ? State.selectedIds.slice() : [State.selectedId].filter(Boolean);
  if (!ids.length) return;
  const onLocked = State.cues.find(c => ids.includes(c.id) && State.tracks[c.track||0]?.locked);
  if (onLocked && cueTrackLocked(onLocked, '刪除字幕')) return;

  const targets=ids.map(id=>State.cues.find(cue=>cue.id===id)).filter(Boolean);
  return requestSubtitleRemoval({targets,title:`刪除 ${targets.length} 條字幕`,targetOnly:true,commit:captureCueDeletion(ids)});
}

function applyCueStylePatch(cue, desiredStyle, preserveKeys = []) {
  if (!cue) return false;
  if (cueTrackLocked(cue, '修改字幕樣式')) return false;
  const targetTrack = State?.tracks?.[cue?.track || 0] || null;
  const plan = planCueStyleAssignment({ cue, targetTrack, desiredStyle, preserveKeys });
  applyCueStyleAssignment(cue, plan);
  return plan.changed;
}

function copySelectedStyle() {
  if (!State.selectedId) { showToast('請先選取一條字幕'); return; }
  const c = State.cues.find(x => x.id === State.selectedId);
  if (!c) return;
  const tk = State.tracks[c.track || 0];
  copyCueStyle(c, tk);
  setStatus('已拷貝字幕樣式', 'ok');
}

function pasteStyleToSelected() {
  if (!hasClipboardStyle()) { showToast('尚未拷貝樣式'); return; }
  const ids = State.selectedIds.length ? State.selectedIds : [State.selectedId].filter(Boolean);
  if (!ids.length) { showToast('請先選取字幕'); return; }

  const selectedCues = ids.map(id => State.cues.find(x => x.id === id)).filter(Boolean);
  if (cuesTrackLocked(selectedCues, '貼上字幕樣式')) return;
  const changed = pasteClipboardStyle(selectedCues, State.tracks);

  if (changed) {
    recordHistory('貼上字幕樣式' + cuesHistorySuffix(selectedCues));
    emit('render:all');
    setStatus('已貼上樣式', 'ok');
  }
}

function applyTrackStylePlan(track, cues, desiredStyle, preserveKeys = []) {
  const trackIndex = State.tracks.indexOf(track);
  if (trackIndex >= 0 ? trackLocked(trackIndex, '修改字幕樣式') : cuesTrackLocked(cues, '修改字幕樣式')) return false;
  return applyTrackStylePlanEngine(track, cues, desiredStyle, preserveKeys);
}

export { 
  subtitleRow, refreshSearchHighlights,
  renderSubList, renderCheckPanel, renderSubRow, filteredSubtitleCues, selectCue, selectCueSingle, syncSubListToTime, jumpToSubtitleNumber, bindSubtitleJumpInput, commitCueTimeEdit, refreshSelectionUI, updateTlSel, formatSubSelectionText, formatSubSelectionHTML,
  addCue, addCueRelative, deleteSelectedWithPrompt as deleteSelected, deleteSelectedWithPrompt, deleteCue, clearSelectedCuesTime, sortCues, shiftTextsDown, shiftTextsUp,
  enterSwapMode, cancelSwapMode, swapAdjacentCues, mergeAdjacentCues, trimTrackSpaces,
  searchUpdate, searchNav, searchReplace, updateSearchCount, searchSelectAll,
  getSearchOptions, setSearchOptions, toggleSearchAllTracks, toggleSearchCaseSensitive,
  openInlineTimeEdit, editSelectedCueText, refreshStyleSummaries,
  copyCues, pasteCues, trackLocked, cueTrackLocked, snapAllCuesToFrames, sweepContainedCues,
  applyCueStylePatch, copySelectedStyle, pasteStyleToSelected, applyTrackStylePlan, hasClipboardStyle
};


