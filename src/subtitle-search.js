import { State, setSelection } from './state.js';
import { emit, on } from './events.js';
import { recordHistory } from './history.js';
import { showToast } from './ui.js';
import { escapeHTMLWithSpaces } from './util.js';
import { trackLocked } from './subtitle-model.js';

let _searchRawQuery = '';
let _searchTerms = [];
let _searchMatches = [];
let _matchedTracks = new Set();
let searchHitIds = new Set();
let _searchIdx = -1;
let _selectCueHandler = null;
let _searchAllTracks = false;
let _searchCaseSensitive = false;
let _searchRegex = false;
let _searchSelectionOnly = false;
let _lockedSelectionIds = null;
let _regexError = '';
let searchDirty = true;
let searchCues = null, searchTrack = null, searchTrackIndex = null, searchTracksRef = null, searchAllTracksCached = false, searchCaseCached = false, searchRegexCached = false, searchSelOnlyCached = false, searchSelScopeKey = '';

// Render events are the editor mutation seam. Rebuild once per invalidation,
// never once per rendered row, and never change selection during a rebuild.
for(const event of ['render:all','render:subList','render:subRow','render:selection']) on(event,()=>{
  if(_searchSelectionOnly && Array.isArray(State.selectedIds) && State.selectedIds.length > 1){
    _lockedSelectionIds = new Set(State.selectedIds);
  }
  searchDirty=true;
  if(_searchTerms.length || _searchRawQuery) emit('render:searchCount');
});

function regexFlags(global = false) {
  return (global ? 'g' : '') + (_searchCaseSensitive ? '' : 'i');
}

function activeSelectionScopeSet() {
  if (!_searchSelectionOnly) return null;
  if (Array.isArray(State.selectedIds) && State.selectedIds.length > 1) {
    _lockedSelectionIds = new Set(State.selectedIds);
  } else if (!_lockedSelectionIds || !_lockedSelectionIds.size) {
    const fallback = Array.isArray(State.selectedIds) && State.selectedIds.length
      ? State.selectedIds
      : (State.selectedId ? [State.selectedId] : []);
    _lockedSelectionIds = fallback.length ? new Set(fallback) : new Set();
  }
  if (_lockedSelectionIds.size) {
    const validIds = new Set((State.cues || []).map(c => c.id));
    for (const id of [..._lockedSelectionIds]) {
      if (!validIds.has(id)) _lockedSelectionIds.delete(id);
    }
  }
  return _lockedSelectionIds;
}

function compileSearchPattern(global = false) {
  _regexError = '';
  if (_searchRegex) {
    if (!_searchRawQuery) return null;
    try {
      return new RegExp(_searchRawQuery, regexFlags(global));
    } catch {
      _regexError = '正規表達式語法無效';
      return null;
    }
  }
  if (!_searchTerms.length) return null;
  return new RegExp(_searchTerms.map(escRe).join('|'), regexFlags(global));
}

function refreshSearch(force=false){
  const scopeSet = activeSelectionScopeSet();
  const nextScopeKey = scopeSet ? [...scopeSet].join(',') : '';
  const sameScope = _searchAllTracks
    ? (searchAllTracksCached && searchCues===State.cues && searchTracksRef===State.tracks)
    : (!searchAllTracksCached && searchCues===State.cues && searchTrack===State.tracks[State.listTrack] && searchTrackIndex===State.listTrack);
  if(!force && !searchDirty && sameScope && searchCaseCached===_searchCaseSensitive && searchRegexCached===_searchRegex && searchSelOnlyCached===_searchSelectionOnly && searchSelScopeKey===nextScopeKey) return;
  const previous=_searchMatches[_searchIdx];
  const pattern=compileSearchPattern(false);
  _matchedTracks = new Set();
  if (!pattern || (scopeSet && scopeSet.size === 0)) {
    _searchMatches = [];
  } else if (!_searchAllTracks) {
    const hits = State.cues.filter(c =>
      (c.track||0)===State.listTrack
      && (!scopeSet || scopeSet.has(c.id))
      && pattern.test(String(c.text||''))
    );
    _searchMatches = hits.map(c=>c.id);
    if (hits.length) _matchedTracks.add(State.listTrack || 0);
  } else {
    const hits = State.cues
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => (!scopeSet || scopeSet.has(c.id)) && pattern.test(String(c.text||'')))
      .sort((a, b) => ((a.c.track||0) - (b.c.track||0)) || (a.idx - b.idx));
    _searchMatches = hits.map(({ c }) => {
      _matchedTracks.add(c.track || 0);
      return c.id;
    });
  }
  searchHitIds=new Set(_searchMatches);
  const selected=_searchMatches.indexOf(State.selectedId);
  const retained=_searchMatches.indexOf(previous);
  _searchIdx=selected>=0 ? selected : retained>=0 ? retained : _searchMatches.length ? 0 : -1;
  searchCues=State.cues;
  searchTrack=State.tracks[State.listTrack];
  searchTrackIndex=State.listTrack;
  searchTracksRef=State.tracks;
  searchAllTracksCached=_searchAllTracks;
  searchCaseCached=_searchCaseSensitive;
  searchRegexCached=_searchRegex;
  searchSelOnlyCached=_searchSelectionOnly;
  searchSelScopeKey=nextScopeKey;
  searchDirty=false;
}

export function getSearchOptions() {
  return {
    allTracks: _searchAllTracks,
    caseSensitive: _searchCaseSensitive,
    regex: _searchRegex,
    selectionOnly: _searchSelectionOnly,
  };
}

export function setSearchOptions(options = {}, selectCueCb) {
  let changed = false;
  if (typeof options.allTracks === 'boolean' && options.allTracks !== _searchAllTracks) {
    _searchAllTracks = options.allTracks;
    changed = true;
  }
  if (typeof options.caseSensitive === 'boolean' && options.caseSensitive !== _searchCaseSensitive) {
    _searchCaseSensitive = options.caseSensitive;
    changed = true;
  }
  if (typeof options.regex === 'boolean' && options.regex !== _searchRegex) {
    _searchRegex = options.regex;
    changed = true;
  }
  if (typeof options.selectionOnly === 'boolean' && options.selectionOnly !== _searchSelectionOnly) {
    _searchSelectionOnly = options.selectionOnly;
    if (_searchSelectionOnly) {
      const curIds = Array.isArray(State.selectedIds) && State.selectedIds.length
        ? State.selectedIds
        : (State.selectedId ? [State.selectedId] : []);
      _lockedSelectionIds = new Set(curIds);
    } else {
      _lockedSelectionIds = null;
    }
    changed = true;
  }
  if (!changed) {
    emit('render:searchCount');
    return getSearchOptions();
  }
  searchDirty = true;
  refreshSearch(true);
  emit('render:searchHighlights');
  const cb = typeof selectCueCb === 'function' ? selectCueCb : _selectCueHandler;
  if ((_searchTerms.length || _searchRawQuery) && _searchIdx >= 0 && cb) {
    cb(_searchMatches[_searchIdx], { seek: false });
  }
  emit('render:searchCount');
  return getSearchOptions();
}

export function toggleSearchAllTracks(selectCueCb) {
  return setSearchOptions({ allTracks: !_searchAllTracks }, selectCueCb);
}

export function toggleSearchCaseSensitive(selectCueCb) {
  return setSearchOptions({ caseSensitive: !_searchCaseSensitive }, selectCueCb);
}

export function toggleSearchRegex(selectCueCb) {
  return setSearchOptions({ regex: !_searchRegex }, selectCueCb);
}

export function toggleSearchSelectionOnly(selectCueCb) {
  return setSearchOptions({ selectionOnly: !_searchSelectionOnly }, selectCueCb);
}

export function setSelectCueHandler(fn) {
  _selectCueHandler = typeof fn === 'function' ? fn : null;
}

export function getSelectCueHandler() {
  return _selectCueHandler;
}

export function escRe(s){ return s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'); }

export function searchMatchRanges(text){
  const raw = text||'';
  if(!raw) return [];
  const ranges=[];
  const flags = regexFlags(true);
  if (_searchRegex) {
    if (!_searchRawQuery) return [];
    let re;
    try { re = new RegExp(_searchRawQuery, flags); } catch { return []; }
    let m;
    while ((m = re.exec(raw))) {
      if (!m[0].length) { re.lastIndex++; if (re.lastIndex > raw.length) break; continue; }
      ranges.push([m.index, m.index + m[0].length]);
    }
  } else {
    if(!_searchTerms.length) return [];
    for(const term of _searchTerms){
      if(!term) continue;
      const re = new RegExp(escRe(term), flags);
      let m; while((m=re.exec(raw))){ if(!m[0].length){ re.lastIndex++; continue; } ranges.push([m.index, m.index+m[0].length]); }
    }
  }
  if(!ranges.length) return [];
  ranges.sort((a,b)=>a[0]-b[0]);
  const merged=[ranges[0].slice()];
  for(let i=1;i<ranges.length;i++){
    const last=merged[merged.length-1];
    if(ranges[i][0]<=last[1]) last[1]=Math.max(last[1],ranges[i][1]);
    else merged.push(ranges[i].slice());
  }
  return merged;
}

export function txtHTML(text){
  const raw = text||'';
  const merged = searchMatchRanges(raw);
  if(!merged.length) return escapeHTMLWithSpaces(raw);
  let out='', pos=0;
  for(const [s,e] of merged){
    out+=escapeHTMLWithSpaces(raw.slice(pos,s))+`<span class="search-match">${escapeHTMLWithSpaces(raw.slice(s,e))}</span>`;
    pos=e;
  }
  return out+escapeHTMLWithSpaces(raw.slice(pos));
}

export function isSearchHit(id) {
  refreshSearch();
  return searchHitIds.has(id);
}

export function searchUpdate(raw, selectCueCb){
  if(raw == null) raw = typeof document === 'undefined' ? '' : (document.getElementById('searchInput')?.value ?? '');
  if(!raw){ _searchRawQuery=''; _searchTerms=[]; _regexError=''; _searchMatches=[]; _matchedTracks.clear(); searchHitIds.clear(); _searchIdx=-1; emit('render:searchCount'); emit('render:searchHighlights'); return; }
  _searchRawQuery=String(raw);
  _searchTerms=_searchRawQuery.split('||').filter(s=>s.length>0);
  refreshSearch(true);
  if(_searchMatches.length){
    if(State.selectedId && _searchMatches.includes(State.selectedId)){
      _searchIdx = _searchMatches.indexOf(State.selectedId);
    } else if (_searchAllTracks) {
      const localIdx = _searchMatches.findIndex(id => (State.cues.find(c => c.id === id)?.track || 0) === State.listTrack);
      _searchIdx = localIdx >= 0 ? localIdx : 0;
    } else {
      _searchIdx = 0;
    }
  } else {
    _searchIdx = -1;
  }
  emit('render:searchHighlights');
  const cb = (typeof selectCueCb === 'function' ? selectCueCb : _selectCueHandler);
  if(_searchIdx>=0 && cb){
    const targetId = _searchMatches[_searchIdx];
    const targetCue = State.cues.find(c => c.id === targetId);
    // 跨軌搜尋逐字輸入期間不強制搶跳離開目前軌道與語言分頁；按 Enter / 上下箭頭（searchNav）才跨軌跳轉。
    if (!_searchAllTracks || !targetCue || (targetCue.track || 0) === State.listTrack) {
      cb(targetId, { seek: false });
    }
  }
  emit('render:searchCount');
}

export function searchNav(dir, selectCueCb){
  refreshSearch(true);
  if(!_searchMatches.length) return;
  if(State.selectedId && _searchMatches.includes(State.selectedId)){
    const curIdx = _searchMatches.indexOf(State.selectedId);
    if(curIdx !== -1) {
      _searchIdx = curIdx;
    }
  }
  _searchIdx=(_searchIdx+dir+_searchMatches.length)%_searchMatches.length;
  const cb = (typeof selectCueCb === 'function' ? selectCueCb : _selectCueHandler);
  if(cb) cb(_searchMatches[_searchIdx],{seek:true});
  emit('render:searchCount');
}

export function searchReplace(all, repText){
  if(!_searchTerms.length && !_searchRawQuery) return;
  refreshSearch(true);
  const pattern = compileSearchPattern(true);
  if (!pattern) return;
  const scopeSet = activeSelectionScopeSet();
  const prevIdx = _searchIdx;
  const replacedId = !all && prevIdx >= 0 ? _searchMatches[prevIdx] : null;

  let cues = [];
  let skippedLockedTracks = 0;
  if (!all) {
    const target = _searchIdx >= 0 ? State.cues.find(c => c.id === _searchMatches[_searchIdx]) : null;
    if (!target) return;
    if (trackLocked(target.track || 0, '取代字幕內容')) return;
    cues = [target];
  } else if (!_searchAllTracks) {
    if (trackLocked(State.listTrack, '取代字幕內容')) return;
    cues = State.cues.filter(c => (c.track || 0) === State.listTrack && (!scopeSet || scopeSet.has(c.id)));
  } else {
    const hitSet = searchHitIds;
    const lockedSeen = new Set();
    let firstLockedIdx = -1;
    for (const c of State.cues) {
      if (!c || !hitSet.has(c.id) || (scopeSet && !scopeSet.has(c.id))) continue;
      const tk = c.track || 0;
      if (State.tracks?.[tk]?.locked) {
        if (!lockedSeen.has(tk)) {
          lockedSeen.add(tk);
          if (firstLockedIdx < 0) firstLockedIdx = tk;
        }
        continue;
      }
      cues.push(c);
    }
    skippedLockedTracks = lockedSeen.size;
    if (!cues.length) {
      if (firstLockedIdx >= 0) trackLocked(firstLockedIdx, '取代字幕內容');
      return;
    }
  }

  let count = 0;
  const touchedTracks = new Set();
  for (const c of cues) {
    if (!c || State.tracks?.[c.track || 0]?.locked) continue;
    const orig = c.text || '';
    const text = _searchRegex ? orig.replace(pattern, repText) : orig.replace(pattern, () => repText);
    if (text !== orig) {
      c.text = text;
      count++;
      touchedTracks.add(c.track || 0);
    }
  }
  if (count) {
    const historyLabel = !all
      ? '取代字幕'
      : (_searchAllTracks && touchedTracks.size > 1 ? `跨軌全部取代 (${touchedTracks.size}軌/${count}條)` : '全部取代');
    recordHistory(historyLabel);
    if (all && _searchAllTracks && skippedLockedTracks > 0) {
      showToast(`已跨軌取代 ${count} 句（略過 ${skippedLockedTracks} 條已鎖定軌道）`);
    }
    refreshSearch(true);
    if (_searchMatches.length) {
      if (all) {
        _searchIdx = 0;
      } else if (replacedId && _searchMatches[prevIdx] === replacedId) {
        _searchIdx = (prevIdx + 1) % _searchMatches.length;
      } else {
        _searchIdx = Math.min(Math.max(0, prevIdx), _searchMatches.length - 1);
      }
      emit('render:searchHighlights');
      if (_selectCueHandler) _selectCueHandler(_searchMatches[_searchIdx], { seek: !all });
    } else {
      _searchIdx = -1;
      emit('render:searchHighlights');
      if (!all && replacedId && _selectCueHandler) _selectCueHandler(replacedId, { seek: true });
    }
    emit('render:searchCount');
    emit('render:all');
  }
}

export function getSearchStats() {
  refreshSearch();
  const currentId = _searchIdx >= 0 ? _searchMatches[_searchIdx] : null;
  const currentCue = currentId ? State.cues.find(c => c.id === currentId) : null;
  const scopeSet = activeSelectionScopeSet();
  return {
    hasTerms: _searchRegex ? _searchRawQuery.length > 0 : _searchTerms.length > 0,
    current: _searchMatches.length ? _searchIdx + 1 : 0,
    total: _searchMatches.length,
    trackCount: _matchedTracks.size,
    currentTrack: currentCue ? (currentCue.track || 0) : (State.listTrack || 0),
    allTracks: _searchAllTracks,
    caseSensitive: _searchCaseSensitive,
    regex: _searchRegex,
    regexError: _regexError,
    selectionOnly: _searchSelectionOnly,
    selectionScopeCount: scopeSet ? scopeSet.size : 0,
  };
}

export function getSearchCountText(){
  refreshSearch();
  const hasQuery = _searchRegex ? _searchRawQuery.length > 0 : _searchTerms.length > 0;
  if(!hasQuery) return '';
  if(_regexError) return '語法錯誤';
  return _searchMatches.length?`${_searchIdx+1}/${_searchMatches.length}`:'無結果';
}

export function searchSelectAll(){
  refreshSearch(true);
  if(!_searchMatches.length) return;
  if (!_searchAllTracks) {
    setSelection({ kind:'sub', ids:_searchMatches.slice() });
    State.activeEdge='start';
    emit('render:selection');
    return;
  }
  const byId = new Map(State.cues.map(c => [c.id, c]));
  let targetTrack = State.listTrack || 0;
  let trackMatches = _searchMatches.filter(id => (byId.get(id)?.track || 0) === targetTrack);
  if (!trackMatches.length) {
    const pivotId = _searchMatches[_searchIdx >= 0 ? _searchIdx : 0];
    const pivotCue = byId.get(pivotId);
    if (pivotCue) {
      targetTrack = pivotCue.track || 0;
      if (_selectCueHandler) _selectCueHandler(pivotCue.id, { seek: false });
      trackMatches = _searchMatches.filter(id => (byId.get(id)?.track || 0) === targetTrack);
    }
  }
  if (!trackMatches.length) return;
  setSelection({ kind:'sub', ids:trackMatches });
  State.activeEdge='start';
  emit('render:selection');
  if (trackMatches.length < _searchMatches.length) {
    const tkName = State.tracks?.[targetTrack]?.name || (`軌道 ${targetTrack + 1}`);
    showToast(`已全選「${tkName}」${trackMatches.length} 句（跨軌共 ${_searchMatches.length} 句命中）`);
  }
}

export function searchNext(selectCueCb) {
  searchNav(1, selectCueCb);
}

export function searchPrev(selectCueCb) {
  searchNav(-1, selectCueCb);
}

export function searchClear() {
  const si = (typeof document !== 'undefined') ? document.getElementById('searchInput') : null;
  if (si) si.value = '';
  searchUpdate('');
}

export function doSearchSelectAll() {
  searchSelectAll();
}

export function replaceOne() {
  const ri = (typeof document !== 'undefined') ? document.getElementById('replaceInput') : null;
  const repText = ri ? ri.value : '';
  searchReplace(false, repText);
}

export function replaceAll() {
  const ri = (typeof document !== 'undefined') ? document.getElementById('replaceInput') : null;
  const repText = ri ? ri.value : '';
  searchReplace(true, repText);
}
