/* ==============================================================================
   SUB Tool — Module Architecture Protection ("src/history.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作。
============================================================================== */
/* SUB Tool — 動作紀錄（復原 / 重做） */
import { State, syncTrackCount, setFps, normalizeAudioProject, registerAudioSource, pruneSelection } from './state.js';
import { Seq } from './sequence.js';
import { $ } from './dom.js';
import { escapeHTML } from './util.js';
import { drawTimeline } from './timeline-renderer.js';
import { renderNotes } from './notes.js';
import { getNoteCategoryMeta, normalizeNoteCategory } from './note-categories.js';
import { emit, on } from './events.js';
import { setStatus } from './ui.js';
import { syncSubtitleCompareSession } from './subtitle-comparison-engine.js';
import { secToEncore } from './time.js';
import { effStyle, screenYToSafeFrameY } from './substyle.js';

export function syncCompareSnapshot(){
  return syncSubtitleCompareSession({
    tracks: State.tracks,
    cues: State.cues,
    fps: State.fps,
    dropFrame: State.dropFrame,
  });
}

/* ===== 動作紀錄（復原 / 重做） ===== */
// 即時配線預覽仍供播放器讀 State；其他背景工作的快照只收已提交的配線。
// token 由 History 持有，舊編輯的解除函式不能移除較新的投影。
let audioPreview = null;
const editPreviews = new Set();
let historyEpoch = 0;
let projectRestore = null;
let externalAudioSnapshot = () => State.externalAudioState || [];
function cancelPreviews(){
  audioPreview?.cancel?.();
  for(const preview of [...editPreviews]) preview.cancel?.();
  audioPreview=null;editPreviews.clear();
}
function rebaseRestoredAudio({sourceId,channels,options={},project=State.audioProject}){
  if(!projectRestore?.sources.has(sourceId)) return;
  for(const entry of new Set([projectRestore.entry,...History.stack]))
    entry.snap.audioProject=registerAudioSource(entry.snap.audioProject,sourceId,channels,options,project);
}
function previewLocation(target){
  for (const [live, saved] of [['cues','cues'],['tracks','tracks'],['videoTracks','videoTracks'],['clips','clipGeo'],['externalAudioState','externalAudioState']]) {
    const index = State[live]?.indexOf(target) ?? -1;
    if (index >= 0) return { live, saved, index };
  }
  const index = State.audioProject?.buses?.indexOf(target) ?? -1;
  if (index >= 0) return { live: 'audioProject', saved: 'audioProject', collection: 'buses', index };
  return null;
}
function previewCollection(source, location, key){
  const value = source[key];
  return location.collection ? value?.[location.collection] : value;
}
function previewTargetPresent(entry){
  const list=previewCollection(State,entry.location,entry.location.live);
  const target=entry.resolveTarget ? entry.resolveTarget() : entry.target;
  if(!list) return false;
  return (target!=null && list[entry.location.index]===target) || list.includes(target);
}
function previewTargetIndex(list,target,location){
  // 大量字幕一起拖曳時，多數仍在按下滑鼠時的槽位。插入或重排後才依 ID 重找。
  if(location.live==='cues' && target.id && list[location.index]?.id===target.id) return location.index;
  if(location.live==='externalAudioState' && target.audioSourceId) return list.findIndex(item=>item.audioSourceId===target.audioSourceId);
  if(target.id) return list.findIndex(item=>item.id===target.id);
  return previewCollection(State,location,location.live).indexOf(target);
}
function projectEditPreviews(snapshot, collectionKeys={}){
  for (const preview of editPreviews) {
    if (!preview.current()) { editPreviews.delete(preview); continue; }
    for (const entry of preview.entries) {
      const list = previewCollection(snapshot, entry.location, collectionKeys[entry.location.saved] || entry.location.saved);
      if (!list) continue;
      const liveTarget=entry.resolveTarget ? entry.resolveTarget() : entry.target;
      const index=previewTargetIndex(list,liveTarget,entry.location);
      if (index < 0) continue;
      if (entry.added) { list.splice(index, 1); continue; }
      for (const { field, present, value } of entry.values) {
        if (entry.ownsField?.(field) === false) continue;
        // 複合欄位的預覽 owner 可只投影自己擁有的子欄位；History 不解讀領域內容。
        const projected=entry.projectField?.(field,{present,value,current:list[index][field]});
        if (projected) {
          if(projected.present) list[index][field]=structuredClone(projected.value);
          else delete list[index][field];
        } else if (present) list[index][field] = structuredClone(value);
        else delete list[index][field];
      }
    }
  }
  return snapshot;
}
function audioProjectForSnapshot(){
  if(audioPreview && !audioPreview.owns()) audioPreview=null;
  return audioPreview ? audioPreview.initial() : State.audioProject;
}

// 字幕、樣式與逐字辨識結果都是純資料。即時編輯會原地修改巢狀欄位，
// 因此必須核對內容，不能只依 cue 身分或 id 判斷它有沒有改過。
function sameCueData(a,b){
  if(a===b) return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object') return false;
  if(Array.isArray(a)) return Array.isArray(b)&&a.length===b.length&&a.every((item,i)=>sameCueData(item,b[i]));
  if(Array.isArray(b)||Object.prototype.toString.call(a)!=='[object Object]'||Object.prototype.toString.call(b)!=='[object Object]') return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length && keys.every(key=>Object.hasOwn(b,key)&&sameCueData(a[key],b[key]));
}

function snapshotCues(cues,previous){
  let byId;
  return cues.map((cue,i)=>{
    let saved=previous[i];
    if(saved?.id!==cue.id){
      byId??=new Map(previous.map(item=>[item.id,item]));
      saved=byId.get(cue.id);
    }
    return sameCueData(cue,saved)?saved:structuredClone(cue);
  });
}

function sameSceneCutEntryList(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (!x || !y || x.t !== y.t || x.s !== y.s) return false;
  }
  return true;
}

function sameSceneCutRecord(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return a.path === b.path && a.name === b.name && a.size === b.size && sameSceneCutEntryList(a.cuts, b.cuts);
}

function snapshotSceneCuts(list, previous) {
  const cur = Array.isArray(list) ? list : [];
  if (!Array.isArray(previous)) return structuredClone(cur);
  if (cur.length === 0 && previous.length === 0) return previous;
  let allSame = cur.length === previous.length;
  const out = cur.map((rec, i) => {
    const saved = previous[i];
    if (saved && sameSceneCutRecord(rec, saved)) return saved;
    allSame = false;
    return structuredClone(rec);
  });
  return allSame ? previous : out;
}

function snapshotRecognitionTerms(terms, previous) {
  const cur = Array.isArray(terms) ? terms : [];
  if (Array.isArray(previous) && sameCueData(cur, previous)) return previous;
  return structuredClone(cur);
}

function snapshotAudioProject(normalized, previous) {
  if (previous && sameCueData(normalized, previous)) return previous;
  return normalized;
}

function sameHistoryField(x, y) {
  return x === y || JSON.stringify(x) === JSON.stringify(y);
}

function sameHistorySnapshot(a,b){
  const {cues:first, sceneCuts:scA, audioProject:apA, recognitionTerms:rtA, ...otherFirst}=a;
  const {cues:second, sceneCuts:scB, audioProject:apB, recognitionTerms:rtB, ...otherSecond}=b;
  // 未設定與 undefined 沿用既有 JSON 判準，拖曳回原點等操作不留下空步驟；結構共享欄位優先以參考相等快速短路。
  return first.length===second.length
    && first.every((cue,i)=>cue===second[i]||JSON.stringify(cue)===JSON.stringify(second[i]))
    && sameHistoryField(scA, scB)
    && sameHistoryField(apA, apB)
    && sameHistoryField(rtA, rtB)
    && JSON.stringify(otherFirst)===JSON.stringify(otherSecond);
}

function resolveHistoryFocusTarget(prevSnap, nextSnap, preferredCueId = null) {
  if (!prevSnap || !nextSnap) return null;
  const prevCues = Array.isArray(prevSnap.cues) ? prevSnap.cues : [];
  const nextCues = Array.isArray(nextSnap.cues) ? nextSnap.cues : [];
  const prevById = new Map(prevCues.map(cue => [cue.id, cue]));
  const changed = [];
  for (const cue of nextCues) {
    const old = prevById.get(cue.id);
    if (!old || !sameCueData(cue, old)) changed.push(cue);
  }
  if (changed.length) {
    const picked = (preferredCueId && changed.find(c => c.id === preferredCueId)) || changed[0];
    return {
      cueId: picked.id,
      track: picked.track || 0,
      time: picked.timed !== false && Number.isFinite(picked.start) ? picked.start : null,
    };
  }
  const nextIds = new Set(nextCues.map(cue => cue.id));
  const removed = prevCues.find(cue => !nextIds.has(cue.id));
  if (removed) {
    return {
      cueId: null,
      track: removed.track || 0,
      time: removed.timed !== false && Number.isFinite(removed.start) ? removed.start : null,
    };
  }
  const prevNotes = Array.isArray(prevSnap.notes) ? prevSnap.notes : [];
  const nextNotes = Array.isArray(nextSnap.notes) ? nextSnap.notes : [];
  const prevNotesById = new Map(prevNotes.map(n => [n.id, n]));
  const changedNote = nextNotes.find(n => !sameCueData(n, prevNotesById.get(n.id)))
    || prevNotes.find(n => !nextNotes.some(x => x.id === n.id));
  const changedNoteTime = changedNote?.time ?? changedNote?.t;
  if (changedNote && Number.isFinite(changedNoteTime)) {
    return { cueId: null, track: null, time: changedNoteTime };
  }
  const prevClips = Array.isArray(prevSnap.clipGeo) ? prevSnap.clipGeo : [];
  const nextClips = Array.isArray(nextSnap.clipGeo) ? nextSnap.clipGeo : [];
  const prevClipsById = new Map(prevClips.map(c => [c.id, c]));
  const changedClip = nextClips.find(c => !sameCueData(c, prevClipsById.get(c.id)))
    || prevClips.find(c => !nextClips.some(x => x.id === c.id));
  if (changedClip && Number.isFinite(changedClip.offset)) {
    return { cueId: null, track: null, time: changedClip.offset };
  }
  return null;
}

const HISTORY_TIME_EPS = 1e-6;
const HISTORY_STYLE_EPS = 1e-4;
const MAX_HISTORY_DETAIL_LINES = 8;
const VALIGN_TEXT = { top: '上', middle: '中', bottom: '下' };
const ALIGN_TEXT = { left: '左', center: '中', right: '右' };

function fmtHistoryNum(v, maxDecimals = 2) {
  if (!Number.isFinite(v)) return String(v);
  const factor = Math.pow(10, maxDecimals);
  const rounded = Math.round(v * factor) / factor;
  return String(rounded === 0 ? 0 : rounded);
}

function fmtHistoryTc(sec, snap) {
  if (!Number.isFinite(sec)) return '未設定';
  const fps = Number(snap?.fps) > 0 ? Number(snap.fps) : 25;
  return secToEncore(sec, fps, !!snap?.dropFrame);
}

function snipHistoryText(text, maxLen = 18) {
  const clean = String(text ?? '').replace(/\r?\n/g, '↵');
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + '…';
}

function historyTrackName(tracks, index) {
  return tracks?.[index]?.name || `軌道 ${index + 1}`;
}

function buildCueNumberMap(cues) {
  const counts = new Map();
  const map = new Map();
  for (const cue of cues) {
    const tk = cue.track || 0;
    const n = (counts.get(tk) || 0) + 1;
    counts.set(tk, n);
    map.set(cue.id, n);
  }
  return map;
}

const STYLE_DIFF_SPECS = [
  { key: 'fontSize', label: '字體', fmt: v => fmtHistoryNum(v, 1) },
  { key: 'font', label: '字型', fmt: v => String(v || '') },
  { key: 'bold', label: '粗體', fmt: v => (v ? '開' : '關') },
  { key: 'italic', label: '斜體', fmt: v => (v ? '開' : '關') },
  { key: 'vertical', label: '直書', fmt: v => (v ? '開' : '關') },
  { key: 'valign', label: '垂直對齊', fmt: v => VALIGN_TEXT[v] || String(v) },
  { key: 'align', label: '水平對齊', fmt: v => ALIGN_TEXT[v] || String(v) },
  { key: 'posX', label: '座標 X', fmt: v => `${fmtHistoryNum(v, 1)}%`, pct: true },
  { key: 'posY', label: '座標 Y', map: screenYToSafeFrameY, fmt: v => `${fmtHistoryNum(v, 1)}%`, pct: true },
  { key: 'angle', label: '旋轉', fmt: v => `${fmtHistoryNum(v, 1)}°` },
  { key: 'color', label: '字色', fmt: v => String(v || '').toUpperCase() },
  { key: 'outline', label: '框線', fmt: v => fmtHistoryNum(v, 1) },
  { key: 'outlineColor', label: '框色', fmt: v => String(v || '').toUpperCase() },
  { key: 'shadow', label: '陰影', fmt: v => fmtHistoryNum(v, 1) },
  { key: 'letterSpacing', label: '字距', fmt: v => fmtHistoryNum(v, 1) },
  { key: 'lineSpacing', label: '行距', fmt: v => fmtHistoryNum(v, 2) },
  { key: 'bgBox', label: '底色', fmt: v => (v ? '開' : '關') },
  { key: 'bgColor', label: '底色顏色', fmt: v => String(v || '').toUpperCase() },
  { key: 'bgAlpha', label: '底色不透明度', fmt: v => `${Math.round(Number(v) * 100)}%` },
];

function sameStyleVal(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= HISTORY_STYLE_EPS;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return false;
}

function diffStyleFields(oldStyle, newStyle) {
  const diffs = [];
  for (const spec of STYLE_DIFF_SPECS) {
    const a = oldStyle[spec.key];
    const b = newStyle[spec.key];
    if (sameStyleVal(a, b)) continue;
    const da = spec.map ? spec.map(a) : a;
    const db = spec.map ? spec.map(b) : b;
    let from = spec.fmt(da);
    let to = spec.fmt(db);
    if (from === to && typeof da === 'number' && typeof db === 'number') {
      from = spec.pct ? `${fmtHistoryNum(da, 2)}%` : fmtHistoryNum(da, 2);
      to = spec.pct ? `${fmtHistoryNum(db, 2)}%` : fmtHistoryNum(db, 2);
      if (from === to) continue;
    }
    diffs.push({ key: spec.key, label: spec.label, from, to, text: `${spec.label} ${from} → ${to}` });
  }
  return diffs;
}

function formatCueTimingSummary(timingDiffs, lines) {
  if (!timingDiffs.length) return;
  if (timingDiffs.length === 1) {
    const t = timingDiffs[0];
    if (t.kind === 'set') {
      lines.push(`時間 IN 設為 ${t.newIn}`);
      lines.push(`時間 OUT 設為 ${t.newOut}`);
      return;
    }
    if (t.kind === 'clear') {
      lines.push(`清除時間（原 ${t.oldIn} – ${t.oldOut}）`);
      return;
    }
    if (t.startChanged) {
      lines.push(t.oldIn !== t.newIn ? `時間 IN ${t.oldIn} → ${t.newIn}` : `時間 IN 對齊 ${t.newIn}`);
    }
    if (t.endChanged) {
      lines.push(t.oldOut !== t.newOut ? `時間 OUT ${t.oldOut} → ${t.newOut}` : `時間 OUT 對齊 ${t.newOut}`);
    }
    return;
  }
  if (timingDiffs.length <= 3) {
    for (const t of timingDiffs) {
      if (t.kind === 'set') {
        lines.push(`第${t.num}句 時間 設為 ${t.newIn} – ${t.newOut}`);
      } else if (t.kind === 'clear') {
        lines.push(`第${t.num}句 清除時間（原 ${t.oldIn} – ${t.oldOut}）`);
      } else {
        if (t.startChanged) {
          lines.push(`第${t.num}句 時間 IN ${t.oldIn !== t.newIn ? `${t.oldIn} → ${t.newIn}` : `對齊 ${t.newIn}`}`);
        }
        if (t.endChanged) {
          lines.push(`第${t.num}句 時間 OUT ${t.oldOut !== t.newOut ? `${t.oldOut} → ${t.newOut}` : `對齊 ${t.newOut}`}`);
        }
      }
    }
    return;
  }
  if (timingDiffs.every(t => t.kind === 'clear')) {
    lines.push(`共 ${timingDiffs.length} 句清除時間碼`);
    return;
  }
  if (timingDiffs.every(t => t.kind === 'change' && t.startChanged && t.endChanged)) {
    const delta = timingDiffs[0].newStart - timingDiffs[0].oldStart;
    const uniform = timingDiffs.every(t =>
      Math.abs((t.newStart - t.oldStart) - delta) < 0.002 && Math.abs((t.newEnd - t.oldEnd) - delta) < 0.002
    );
    if (uniform && Math.abs(delta) > HISTORY_TIME_EPS) {
      const sign = delta >= 0 ? '+' : '-';
      lines.push(`共 ${timingDiffs.length} 句時間位移 ${sign}${fmtHistoryNum(Math.abs(delta), 2)} 秒`);
      const first = timingDiffs[0];
      lines.push(`第${first.num}句 IN ${first.oldIn} → ${first.newIn}`);
      return;
    }
  }
  for (const t of timingDiffs.slice(0, 2)) {
    if (t.kind === 'set') {
      lines.push(`第${t.num}句 時間 設為 ${t.newIn} – ${t.newOut}`);
    } else if (t.kind === 'clear') {
      lines.push(`第${t.num}句 清除時間`);
    } else if (t.startChanged) {
      lines.push(`第${t.num}句 IN ${t.oldIn} → ${t.newIn}`);
    } else if (t.endChanged) {
      lines.push(`第${t.num}句 OUT ${t.oldOut} → ${t.newOut}`);
    }
  }
  lines.push(`…其餘 ${timingDiffs.length - 2} 句時間變更`);
}

function formatCueStyleSummary(styleDiffs, lines) {
  if (!styleDiffs.length) return;
  if (styleDiffs.length === 1) {
    for (const d of styleDiffs[0].diffs) lines.push(d.text);
    return;
  }
  const byKey = new Map();
  for (const entry of styleDiffs) {
    for (const d of entry.diffs) {
      let group = byKey.get(d.key);
      if (!group) {
        group = { label: d.label, froms: new Set(), tos: new Set(), count: 0 };
        byKey.set(d.key, group);
      }
      group.froms.add(d.from);
      group.tos.add(d.to);
      group.count++;
    }
  }
  for (const spec of STYLE_DIFF_SPECS) {
    const group = byKey.get(spec.key);
    if (!group) continue;
    if (group.tos.size === 1) {
      const onlyTo = [...group.tos][0];
      if (group.froms.size === 1) {
        lines.push(`${group.label} ${[...group.froms][0]} → ${onlyTo}`);
      } else {
        lines.push(`${group.label} 改為 ${onlyTo}`);
      }
    } else {
      lines.push(`${group.label} 變更（${group.count} 句）`);
    }
  }
}

function describeHistoryDetails(prevSnap, nextSnap) {
  if (!prevSnap || !nextSnap) return [];
  const lines = [];

  // 1. 影格率 (FPS)
  if (prevSnap.fps !== nextSnap.fps || !!prevSnap.dropFrame !== !!nextSnap.dropFrame) {
    const fmtFps = s => `${s.fps}${s.dropFrame ? ' DF' : ''}`;
    lines.push(`FPS ${fmtFps(prevSnap)} → ${fmtFps(nextSnap)}`);
  }

  // 2. 專案畫布
  if (!sameCueData(prevSnap.projectCanvas ?? null, nextSnap.projectCanvas ?? null)) {
    const fmtCanvas = c => (c && c.width && c.height ? `${c.width}×${c.height}` : '自動');
    lines.push(`專案畫布 ${fmtCanvas(prevSnap.projectCanvas)} → ${fmtCanvas(nextSnap.projectCanvas)}`);
  }

  // 3. 輸出範圍 In / Out
  const prevIn = prevSnap.exportIn ?? null;
  const nextIn = nextSnap.exportIn ?? null;
  if (prevIn !== nextIn && (prevIn == null || nextIn == null || Math.abs(prevIn - nextIn) > HISTORY_TIME_EPS)) {
    if (nextIn == null) lines.push(`輸出 IN 清除（原 ${fmtHistoryTc(prevIn, prevSnap)}）`);
    else if (prevIn == null) lines.push(`輸出 IN 設為 ${fmtHistoryTc(nextIn, nextSnap)}`);
    else lines.push(`輸出 IN ${fmtHistoryTc(prevIn, prevSnap)} → ${fmtHistoryTc(nextIn, nextSnap)}`);
  }
  const prevOut = prevSnap.exportOut ?? null;
  const nextOut = nextSnap.exportOut ?? null;
  if (prevOut !== nextOut && (prevOut == null || nextOut == null || Math.abs(prevOut - nextOut) > HISTORY_TIME_EPS)) {
    if (nextOut == null) lines.push(`輸出 OUT 清除（原 ${fmtHistoryTc(prevOut, prevSnap)}）`);
    else if (prevOut == null) lines.push(`輸出 OUT 設為 ${fmtHistoryTc(nextOut, nextSnap)}`);
    else lines.push(`輸出 OUT ${fmtHistoryTc(prevOut, prevSnap)} → ${fmtHistoryTc(nextOut, nextSnap)}`);
  }

  // 4. 字幕軌變化（新增、刪除、名稱、鎖定、顯示、高度、軌道預設樣式）
  const prevTracks = Array.isArray(prevSnap.tracks) ? prevSnap.tracks : [];
  const nextTracks = Array.isArray(nextSnap.tracks) ? nextSnap.tracks : [];
  const trackDefaultChanges = new Map();
  if (nextTracks.length > prevTracks.length) {
    for (let i = prevTracks.length; i < nextTracks.length; i++) {
      lines.push(`新增字幕軌：${historyTrackName(nextTracks, i)}`);
    }
  } else if (nextTracks.length < prevTracks.length) {
    const nextNames = new Set(nextTracks.map(t => t?.name));
    const removedTracks = prevTracks.filter(t => !nextNames.has(t?.name));
    if (removedTracks.length === prevTracks.length - nextTracks.length) {
      for (const t of removedTracks) lines.push(`刪除字幕軌：${t?.name || '未命名'}`);
    } else {
      lines.push(`刪除 ${prevTracks.length - nextTracks.length} 條字幕軌`);
    }
  } else {
    for (let i = 0; i < nextTracks.length; i++) {
      const pt = prevTracks[i];
      const nt = nextTracks[i];
      if (!pt || !nt || sameCueData(pt, nt)) continue;
      const tName = historyTrackName(nextTracks, i);
      if (pt.name !== nt.name) lines.push(`軌道名稱 「${pt.name || ''}」→「${nt.name || ''}」`);
      if (!!pt.locked !== !!nt.locked) lines.push(`軌道 ${tName} 鎖定 ${pt.locked ? '開' : '關'} → ${nt.locked ? '開' : '關'}`);
      if ((pt.visible !== false) !== (nt.visible !== false)) {
        lines.push(`軌道 ${tName} 顯示 ${pt.visible !== false ? '開' : '關'} → ${nt.visible !== false ? '開' : '關'}`);
      }
      if ((pt.height || 0) !== (nt.height || 0)) {
        lines.push(`軌道 ${tName} 高度 ${Math.round(pt.height || 0)} → ${Math.round(nt.height || 0)}px`);
      }
      const prevDefault = effStyle(null, pt);
      const nextDefault = effStyle(null, nt);
      const styleDiffs = diffStyleFields(prevDefault, nextDefault);
      if (styleDiffs.length) {
        trackDefaultChanges.set(i, { prevDefault, nextDefault, keys: new Set(styleDiffs.map(d => d.key)) });
        for (const d of styleDiffs) lines.push(`軌道 ${tName} 預設 ${d.text}`);
      }
    }
  }

  // 5. 字幕內容、時間、樣式、所屬軌道、增減
  const prevCues = Array.isArray(prevSnap.cues) ? prevSnap.cues : [];
  const nextCues = Array.isArray(nextSnap.cues) ? nextSnap.cues : [];
  const prevById = new Map(prevCues.map(c => [c.id, c]));
  const nextById = new Map(nextCues.map(c => [c.id, c]));
  const addedCues = [];
  const removedCues = [];
  const timingDiffs = [];
  const textDiffs = [];
  const styleDiffs = [];
  const trackMoves = [];
  let recognitionChangedCount = 0;
  let nextCueNums = null;
  const getNextNum = id => {
    nextCueNums ??= buildCueNumberMap(nextCues);
    return nextCueNums.get(id) || 0;
  };

  for (const cue of nextCues) {
    const old = prevById.get(cue.id);
    if (!old) {
      addedCues.push(cue);
      continue;
    }
    if (cue === old) continue;

    let anyCueDiff = false;
    const oldTk = old.track || 0;
    const newTk = cue.track || 0;
    if (oldTk !== newTk) {
      anyCueDiff = true;
      trackMoves.push({
        num: getNextNum(cue.id),
        oldTrack: historyTrackName(prevTracks, oldTk),
        newTrack: historyTrackName(nextTracks, newTk),
      });
    }

    const wasTimed = old.timed !== false && Number.isFinite(old.start) && Number.isFinite(old.end);
    const isTimed = cue.timed !== false && Number.isFinite(cue.start) && Number.isFinite(cue.end);
    if (!wasTimed && isTimed) {
      anyCueDiff = true;
      timingDiffs.push({
        kind: 'set',
        num: getNextNum(cue.id),
        newIn: fmtHistoryTc(cue.start, nextSnap),
        newOut: fmtHistoryTc(cue.end, nextSnap),
      });
    } else if (wasTimed && !isTimed) {
      anyCueDiff = true;
      timingDiffs.push({
        kind: 'clear',
        num: getNextNum(cue.id),
        oldIn: fmtHistoryTc(old.start, prevSnap),
        oldOut: fmtHistoryTc(old.end, prevSnap),
      });
    } else if (wasTimed && isTimed) {
      const startChanged = Math.abs(cue.start - old.start) > HISTORY_TIME_EPS;
      const endChanged = Math.abs(cue.end - old.end) > HISTORY_TIME_EPS;
      if (startChanged || endChanged) {
        anyCueDiff = true;
        timingDiffs.push({
          kind: 'change',
          num: getNextNum(cue.id),
          startChanged,
          endChanged,
          oldStart: old.start,
          newStart: cue.start,
          oldEnd: old.end,
          newEnd: cue.end,
          oldIn: fmtHistoryTc(old.start, prevSnap),
          newIn: fmtHistoryTc(cue.start, nextSnap),
          oldOut: fmtHistoryTc(old.end, prevSnap),
          newOut: fmtHistoryTc(cue.end, nextSnap),
        });
      }
    }

    const oldText = String(old.text ?? '');
    const newText = String(cue.text ?? '');
    if (oldText !== newText) {
      anyCueDiff = true;
      textDiffs.push({ num: getNextNum(cue.id), oldText, newText });
    }

    const oldEff = effStyle(old, prevTracks[oldTk]);
    const newEff = effStyle(cue, nextTracks[newTk]);
    let cueStyleDiffs = diffStyleFields(oldEff, newEff);
    if (cueStyleDiffs.length && oldTk === newTk && trackDefaultChanges.has(newTk)) {
      const trkCh = trackDefaultChanges.get(newTk);
      cueStyleDiffs = cueStyleDiffs.filter(d => !(
        trkCh.keys.has(d.key)
        && sameStyleVal(oldEff[d.key], trkCh.prevDefault[d.key])
        && sameStyleVal(newEff[d.key], trkCh.nextDefault[d.key])
      ));
    }
    if (cueStyleDiffs.length) {
      anyCueDiff = true;
      styleDiffs.push({ num: getNextNum(cue.id), diffs: cueStyleDiffs });
    }

    if (!anyCueDiff && !sameCueData(old.recognition ?? null, cue.recognition ?? null)) {
      recognitionChangedCount++;
    }
  }
  for (const old of prevCues) {
    if (!nextById.has(old.id)) removedCues.push(old);
  }

  formatCueTimingSummary(timingDiffs, lines);
  formatCueStyleSummary(styleDiffs, lines);

  if (textDiffs.length === 1) {
    lines.push(`文字 「${snipHistoryText(textDiffs[0].oldText)}」→「${snipHistoryText(textDiffs[0].newText)}」`);
  } else if (textDiffs.length > 1 && textDiffs.length <= 3) {
    for (const t of textDiffs) {
      lines.push(`第${t.num}句 文字 「${snipHistoryText(t.oldText, 14)}」→「${snipHistoryText(t.newText, 14)}」`);
    }
  } else if (textDiffs.length > 3) {
    lines.push(`共 ${textDiffs.length} 句文字變更`);
    for (const t of textDiffs.slice(0, 2)) {
      lines.push(`第${t.num}句 「${snipHistoryText(t.oldText, 12)}」→「${snipHistoryText(t.newText, 12)}」`);
    }
  }

  if (trackMoves.length === 1) {
    lines.push(`軌道 ${trackMoves[0].oldTrack} → ${trackMoves[0].newTrack}`);
  } else if (trackMoves.length > 1) {
    const samePair = trackMoves.every(m => m.oldTrack === trackMoves[0].oldTrack && m.newTrack === trackMoves[0].newTrack);
    lines.push(samePair
      ? `共 ${trackMoves.length} 句移軌：${trackMoves[0].oldTrack} → ${trackMoves[0].newTrack}`
      : `共 ${trackMoves.length} 句變更軌道`);
  }

  if (addedCues.length === 1) {
    const c = addedCues[0];
    const tc = c.timed !== false && Number.isFinite(c.start) && Number.isFinite(c.end)
      ? `（${fmtHistoryTc(c.start, nextSnap)} – ${fmtHistoryTc(c.end, nextSnap)}）`
      : '';
    lines.push(`新增字幕「${snipHistoryText(c.text)}」${tc}`);
  } else if (addedCues.length > 1 && addedCues.length <= 3) {
    for (const c of addedCues) {
      lines.push(`新增第${getNextNum(c.id)}句「${snipHistoryText(c.text, 14)}」`);
    }
  } else if (addedCues.length > 3) {
    lines.push(`新增 ${addedCues.length} 句字幕`);
  }

  if (removedCues.length === 1) {
    const c = removedCues[0];
    const tc = c.timed !== false && Number.isFinite(c.start) && Number.isFinite(c.end)
      ? `（${fmtHistoryTc(c.start, prevSnap)} – ${fmtHistoryTc(c.end, prevSnap)}）`
      : '';
    lines.push(`刪除字幕「${snipHistoryText(c.text)}」${tc}`);
  } else if (removedCues.length > 1) {
    lines.push(`刪除 ${removedCues.length} 句字幕`);
  }

  if (recognitionChangedCount > 0) {
    lines.push(recognitionChangedCount === 1 ? '更新逐字時間資訊' : `更新 ${recognitionChangedCount} 句逐字時間資訊`);
  }

  // 6. 備註變化
  const prevNotes = Array.isArray(prevSnap.notes) ? prevSnap.notes : [];
  const nextNotes = Array.isArray(nextSnap.notes) ? nextSnap.notes : [];
  const prevNotesById = new Map(prevNotes.map(n => [n.id, n]));
  const nextNotesById = new Map(nextNotes.map(n => [n.id, n]));
  const addedNotes = nextNotes.filter(n => !prevNotesById.has(n.id));
  const removedNotes = prevNotes.filter(n => !nextNotesById.has(n.id));
  if (addedNotes.length === 1) {
    const n = addedNotes[0];
    const nt = n.time ?? n.t;
    const cat = normalizeNoteCategory(n.category);
    const catTag = cat === 'note' ? '' : `[${getNoteCategoryMeta(cat).label}] `;
    const textPart = n.text ? `「${snipHistoryText(n.text, 14)}」` : '';
    lines.push(`新增${catTag}備註 @ ${fmtHistoryTc(nt, nextSnap)}${textPart}`);
  } else if (addedNotes.length > 1) {
    lines.push(`新增 ${addedNotes.length} 則備註`);
  }
  if (removedNotes.length === 1) {
    const n = removedNotes[0];
    const nt = n.time ?? n.t;
    const cat = normalizeNoteCategory(n.category);
    const catTag = cat === 'note' ? '' : `[${getNoteCategoryMeta(cat).label}] `;
    const textPart = n.text ? `「${snipHistoryText(n.text, 14)}」` : '';
    lines.push(`刪除${catTag}備註 @ ${fmtHistoryTc(nt, prevSnap)}${textPart}`);
  } else if (removedNotes.length > 1) {
    lines.push(`刪除 ${removedNotes.length} 則備註`);
  }
  let noteDoneChanges = 0;
  let noteDoneTarget = null;
  let noteCatChanges = 0;
  let noteCatFrom = null;
  let noteCatTo = null;
  for (const n of nextNotes) {
    const old = prevNotesById.get(n.id);
    if (!old || sameCueData(old, n)) continue;
    const oldT = old.time ?? old.t;
    const newT = n.time ?? n.t;
    if (Number.isFinite(oldT) && Number.isFinite(newT) && Math.abs(oldT - newT) > HISTORY_TIME_EPS) {
      lines.push(`備註時間 ${fmtHistoryTc(oldT, prevSnap)} → ${fmtHistoryTc(newT, nextSnap)}`);
    }
    if (String(old.text ?? '') !== String(n.text ?? '')) {
      lines.push(`備註文字 「${snipHistoryText(old.text)}」→「${snipHistoryText(n.text)}」`);
    }
    const oldCat = normalizeNoteCategory(old.category);
    const newCat = normalizeNoteCategory(n.category);
    if (oldCat !== newCat) {
      noteCatChanges++;
      noteCatFrom = oldCat;
      noteCatTo = newCat;
    }
    if (!!old.done !== !!n.done) {
      noteDoneChanges++;
      noteDoneTarget = !!n.done;
    }
  }
  if (noteCatChanges === 1) {
    lines.push(`備註類別 ${getNoteCategoryMeta(noteCatFrom).label} → ${getNoteCategoryMeta(noteCatTo).label}`);
  } else if (noteCatChanges > 1) {
    lines.push(`共 ${noteCatChanges} 則備註轉換類別`);
  }
  if (noteDoneChanges === 1) {
    lines.push(`備註狀態 ${noteDoneTarget ? '未完成 → 已完成' : '已完成 → 未完成'}`);
  } else if (noteDoneChanges > 1) {
    lines.push(`共 ${noteDoneChanges} 則備註變更完成狀態`);
  }

  // 7. 影片片段 (clipGeo)
  const prevClips = Array.isArray(prevSnap.clipGeo) ? prevSnap.clipGeo : [];
  const nextClips = Array.isArray(nextSnap.clipGeo) ? nextSnap.clipGeo : [];
  const prevClipsById = new Map(prevClips.map(c => [c.id, c]));
  const nextClipsById = new Map(nextClips.map(c => [c.id, c]));
  const addedClips = nextClips.filter(c => !prevClipsById.has(c.id));
  const removedClips = prevClips.filter(c => !nextClipsById.has(c.id));
  if (addedClips.length === 1) lines.push(`新增片段：${addedClips[0].name || addedClips[0].id}`);
  else if (addedClips.length > 1) lines.push(`新增 ${addedClips.length} 個片段`);
  if (removedClips.length === 1) lines.push(`刪除片段：${removedClips[0].name || removedClips[0].id}`);
  else if (removedClips.length > 1) lines.push(`刪除 ${removedClips.length} 個片段`);
  for (const c of nextClips) {
    const old = prevClipsById.get(c.id);
    if (!old || sameCueData(old, c)) continue;
    if (Math.abs((c.offset || 0) - (old.offset || 0)) > HISTORY_TIME_EPS) {
      lines.push(`片段位置 ${fmtHistoryTc(old.offset || 0, prevSnap)} → ${fmtHistoryTc(c.offset || 0, nextSnap)}`);
    }
    if (Math.abs((c.in || 0) - (old.in || 0)) > HISTORY_TIME_EPS) {
      lines.push(`片段修剪 IN ${fmtHistoryTc(old.in || 0, prevSnap)} → ${fmtHistoryTc(c.in || 0, nextSnap)}`);
    }
    if (Math.abs((c.out || 0) - (old.out || 0)) > HISTORY_TIME_EPS) {
      lines.push(`片段修剪 OUT ${fmtHistoryTc(old.out || 0, prevSnap)} → ${fmtHistoryTc(c.out || 0, nextSnap)}`);
    }
    if ((c.vtrack || 0) !== (old.vtrack || 0)) {
      lines.push(`視訊軌 V${(old.vtrack || 0) + 1} → V${(c.vtrack || 0) + 1}`);
    }
    if ((c.speed || 1) !== (old.speed || 1)) {
      lines.push(`速度 ${fmtHistoryNum(old.speed || 1, 2)}x → ${fmtHistoryNum(c.speed || 1, 2)}x`);
    }
    if (!!c.reverse !== !!old.reverse) {
      lines.push(`反轉 ${old.reverse ? '開' : '關'} → ${c.reverse ? '開' : '關'}`);
    }
    if (Math.abs((c.fadeIn || 0) - (old.fadeIn || 0)) > HISTORY_STYLE_EPS) {
      lines.push(`淡入 ${fmtHistoryNum(old.fadeIn || 0, 2)}s → ${fmtHistoryNum(c.fadeIn || 0, 2)}s`);
    }
    if (Math.abs((c.fadeOut || 0) - (old.fadeOut || 0)) > HISTORY_STYLE_EPS) {
      lines.push(`淡出 ${fmtHistoryNum(old.fadeOut || 0, 2)}s → ${fmtHistoryNum(c.fadeOut || 0, 2)}s`);
    }
    if (c.type === 'image') {
      if (Math.abs((c.scale ?? 1) - (old.scale ?? 1)) > HISTORY_STYLE_EPS) {
        lines.push(`圖片縮放 ${Math.round((old.scale ?? 1) * 100)}% → ${Math.round((c.scale ?? 1) * 100)}%`);
      }
      if (Math.abs((c.posX ?? 0.5) - (old.posX ?? 0.5)) > HISTORY_STYLE_EPS
        || Math.abs((c.posY ?? 0.5) - (old.posY ?? 0.5)) > HISTORY_STYLE_EPS) {
        lines.push(`圖片位置 (${Math.round((old.posX ?? 0.5) * 100)}%, ${Math.round((old.posY ?? 0.5) * 100)}%) → (${Math.round((c.posX ?? 0.5) * 100)}%, ${Math.round((c.posY ?? 0.5) * 100)}%)`);
      }
    }
    if (!!c.locked !== !!old.locked) {
      lines.push(`片段鎖定 ${old.locked ? '開' : '關'} → ${c.locked ? '開' : '關'}`);
    }
  }

  // 8. 視訊軌 / 音訊 / 詞表 / 鏡頭切換（僅在尚無更細項目或獨立變動時補充）
  const prevVTracks = Array.isArray(prevSnap.videoTracks) ? prevSnap.videoTracks : [];
  const nextVTracks = Array.isArray(nextSnap.videoTracks) ? nextSnap.videoTracks : [];
  if (nextVTracks.length > prevVTracks.length) lines.push(`新增視訊軌 V${nextVTracks.length}`);
  else if (nextVTracks.length < prevVTracks.length) lines.push(`刪除視訊軌（剩 ${nextVTracks.length} 軌）`);
  else {
    for (let i = 0; i < nextVTracks.length; i++) {
      const pv = prevVTracks[i], nv = nextVTracks[i];
      if (!pv || !nv || sameCueData(pv, nv)) continue;
      const vName = nv.name || `V${i + 1}`;
      if (!!pv.locked !== !!nv.locked) lines.push(`${vName} 鎖定 ${pv.locked ? '開' : '關'} → ${nv.locked ? '開' : '關'}`);
      if ((pv.visible !== false) !== (nv.visible !== false)) lines.push(`${vName} 顯示 ${pv.visible !== false ? '開' : '關'} → ${nv.visible !== false ? '開' : '關'}`);
      if (Math.abs((pv.opacity ?? 1) - (nv.opacity ?? 1)) > HISTORY_STYLE_EPS) {
        lines.push(`${vName} 不透明度 ${Math.round((pv.opacity ?? 1) * 100)}% → ${Math.round((nv.opacity ?? 1) * 100)}%`);
      }
    }
  }

  if (!sameCueData(prevSnap.recognitionTerms || [], nextSnap.recognitionTerms || [])) {
    lines.push(`辨識詞表 ${(prevSnap.recognitionTerms || []).length} → ${(nextSnap.recognitionTerms || []).length} 項`);
  }
  if (!sameCueData(prevSnap.sceneCuts || [], nextSnap.sceneCuts || [])) {
    const countCuts = list => (list || []).reduce((sum, item) => sum + (item?.cuts?.length || 0), 0);
    lines.push(`鏡頭切換點 ${countCuts(prevSnap.sceneCuts)} → ${countCuts(nextSnap.sceneCuts)} 處`);
  }

  // 9. 專案音訊軌與外部音訊
  const audioChanged = prevSnap.audioProject !== nextSnap.audioProject;
  const prevBuses = audioChanged && Array.isArray(prevSnap.audioProject?.buses) ? prevSnap.audioProject.buses : [];
  const nextBuses = audioChanged && Array.isArray(nextSnap.audioProject?.buses) ? nextSnap.audioProject.buses : [];
  const prevBusesById = new Map(prevBuses.map(b => [b.id, b]));
  const nextBusesById = new Map(nextBuses.map(b => [b.id, b]));
  for (const b of nextBuses) {
    const old = prevBusesById.get(b.id);
    if (!old) { lines.push(`新增音訊軌：${b.name || b.id}`); continue; }
    if (sameCueData(old, b)) continue;
    const bName = b.name || b.id;
    if (old.name !== b.name) lines.push(`音訊軌名稱 「${old.name || ''}」→「${b.name || ''}」`);
    if (!!old.muted !== !!b.muted) lines.push(`音訊軌 ${bName} 靜音 ${old.muted ? '開' : '關'} → ${b.muted ? '開' : '關'}`);
    if (!!old.solo !== !!b.solo) lines.push(`音訊軌 ${bName} 獨奏 ${old.solo ? '開' : '關'} → ${b.solo ? '開' : '關'}`);
    if (Math.abs((old.volume ?? 1) - (b.volume ?? 1)) > HISTORY_STYLE_EPS) {
      lines.push(`音訊軌 ${bName} 音量 ${Math.round((old.volume ?? 1) * 100)}% → ${Math.round((b.volume ?? 1) * 100)}%`);
    }
  }
  for (const old of prevBuses) {
    if (!nextBusesById.has(old.id)) lines.push(`刪除音訊軌：${old.name || old.id}`);
  }
  const prevExt = Array.isArray(prevSnap.externalAudioState) ? prevSnap.externalAudioState : [];
  const nextExt = Array.isArray(nextSnap.externalAudioState) ? nextSnap.externalAudioState : [];
  const extKey = item => item?.audioSourceId || item?.key || item?.id || item?.name;
  const prevExtByKey = new Map(prevExt.map(item => [extKey(item), item]));
  const nextExtByKey = new Map(nextExt.map(item => [extKey(item), item]));
  for (const item of nextExt) {
    const old = prevExtByKey.get(extKey(item));
    if (!old) { lines.push(`新增外部音訊：${item.name || extKey(item)}`); continue; }
    if (sameCueData(old, item)) continue;
    const eName = item.name || extKey(item);
    if (Math.abs((item.offset || 0) - (old.offset || 0)) > HISTORY_TIME_EPS) {
      lines.push(`外部音訊 ${eName} 位置 ${fmtHistoryTc(old.offset || 0, prevSnap)} → ${fmtHistoryTc(item.offset || 0, nextSnap)}`);
    }
    if (Math.abs((item.gain ?? 1) - (old.gain ?? 1)) > HISTORY_STYLE_EPS) {
      lines.push(`外部音訊 ${eName} 音量 ${Math.round((old.gain ?? 1) * 100)}% → ${Math.round((item.gain ?? 1) * 100)}%`);
    }
    if ((old.enabled !== false) !== (item.enabled !== false)) {
      lines.push(`外部音訊 ${eName} 啟用 ${old.enabled !== false ? '開' : '關'} → ${item.enabled !== false ? '開' : '關'}`);
    }
  }
  for (const old of prevExt) {
    if (!nextExtByKey.has(extKey(old))) lines.push(`刪除外部音訊：${old.name || extKey(old)}`);
  }

  if (lines.length > MAX_HISTORY_DETAIL_LINES) {
    const rest = lines.length - (MAX_HISTORY_DETAIL_LINES - 1);
    return [...lines.slice(0, MAX_HISTORY_DETAIL_LINES - 1), `…其餘 ${rest} 項變更`];
  }
  return lines;
}

let inspectedHistoryIndex = -1;

const History = {
  stack:[], hi:-1, max:120,
  // Project 持有尚未重新連結的來源；History 與存檔必須取同一份純資料。
  setExternalAudioSnapshotProvider(provider){
    externalAudioSnapshot=typeof provider==='function'?provider:()=>State.externalAudioState||[];
  },
  // 即時手勢可改 State 供預覽；背景紀錄只投影被手勢擁有的欄位，保留其他已提交編輯。
  // 結束函式必須在本次 commit 的 record 之前呼叫；reset/restore 會撤銷所有舊擁有者。
  beginPreview(targets, owns=()=>true, cancel=null){
    const preview = { entries: [], cancel, current: () => editPreviews.has(preview) && owns()
      && preview.entries.every(previewTargetPresent) };
    const add = (target, fields=[], { added=false, resolveTarget=null, ownsField=null, projectField=null }={}) => {
      const location = previewLocation(target);
      if (!location) return;
      // 外部音訊的 runtime asset 可維持 identity，但每次預覽會重新序列化純資料。
      // 該 adapter 可解析目前的純資料；是否仍屬於同一 asset 仍由 owns 判定。
      preview.entries.push({ target, location, added, resolveTarget, ownsField, projectField, values: fields.map(field => ({
        field, present:Object.hasOwn(target,field), value:structuredClone(target[field]),
      })) });
    };
    for (const entry of targets || []) add(entry.target, entry.fields, entry);
    editPreviews.add(preview);
    const release = () => editPreviews.delete(preview);
    release.isCurrent = preview.current;
    release.addTarget = add;
    return release;
  },
  beginAudioPreview(initial, owns=()=>true, cancel=null){
    const saved=typeof initial==='function'?null:structuredClone(initial);
    const token={initial:typeof initial==='function'?initial:()=>saved,owns,cancel};
    audioPreview=token;
    return ()=>{ if(audioPreview===token) audioPreview=null; };
  },
  // 在移除預覽目標前先讓整個交易撤回；否則多選手勢少一個成員後，
  // 其餘成員的暫時值可能被接下來的 History 或存檔當成已提交內容。
  cancelPreviewsForTargets(targets){
    const removed=new Set(targets||[]);
    for(const preview of [...editPreviews]){
      if(preview.entries.some(entry=>removed.has(entry.resolveTarget ? entry.resolveTarget() : entry.target))) preview.cancel?.();
    }
  },
  cancelAllPreviews(){
    cancelPreviews();
  },
  // clipGeo：影片幾何；externalAudioState：外部音訊的可編輯純資料。
  // AudioElement、波形與快取檔都不入 undo，Media 會依這份純資料重用或重建 runtime asset。
  // Project 可補入尚未重新連結的持久資料；預覽排除規則仍只有這一個 owner。
  committedSnapshot({clips=Seq.snapshot(), externalAudioState=State.externalAudioState||[]}={},previousSnapOrCues=null){
    const prevSnap = previousSnapOrCues && !Array.isArray(previousSnapOrCues) && typeof previousSnapOrCues === 'object'
      ? previousSnapOrCues
      : null;
    const previousCues = Array.isArray(previousSnapOrCues) ? previousSnapOrCues : (prevSnap?.cues || null);
    // 手勢投影會覆寫暫時欄位。只有無預覽的歷史步驟能共用先前的字幕與未變動的大型陣列。
    const canShare = !editPreviews.size;
    const reuseCues = previousCues && canShare;
    const normalizedAudio = normalizeAudioProject(audioProjectForSnapshot());
    const snapshot = structuredClone({
      cues: reuseCues ? null : State.cues,
      tracks: State.tracks,
      notes: State.notes,
      trackCount: State.trackCount,
      videoTracks: State.videoTracks,
      audioProject: null,
      externalAudioState,
      recognitionTerms: null,
      sceneCuts: null,
      fps: State.fps,
      dropFrame: State.dropFrame,
      projectCanvas: State.projectCanvas ?? null,
      exportIn: State.exportIn ?? null,
      exportOut: State.exportOut ?? null,
      clips,
    });
    if (reuseCues) snapshot.cues = snapshotCues(State.cues, previousCues);
    snapshot.audioProject = (canShare && !audioPreview && prevSnap?.audioProject)
      ? snapshotAudioProject(normalizedAudio, prevSnap.audioProject)
      : normalizedAudio;
    snapshot.recognitionTerms = (canShare && prevSnap?.recognitionTerms)
      ? snapshotRecognitionTerms(State.recognitionTerms || [], prevSnap.recognitionTerms)
      : structuredClone(State.recognitionTerms || []);
    snapshot.sceneCuts = (canShare && prevSnap?.sceneCuts)
      ? snapshotSceneCuts(State.sceneCuts || [], prevSnap.sceneCuts)
      : structuredClone(State.sceneCuts || []);
    return projectEditPreviews(snapshot,{clipGeo:'clips'});
  },
  snap(previousSnapOrCues=null){
    const {clips,...snapshot}=this.committedSnapshot({externalAudioState:externalAudioSnapshot()},previousSnapOrCues);
    const saved={...snapshot,clipGeo:clips};
    // 純資料仍留在 History；Media 以此快照身分持有網頁 File 的 runtime 資格。
    emit('audio:externalSnapshot',{snapshot:saved});
    return saved;
  },
  // Undo/redo and reset replace the editing context; an unrelated new record
  // may truncate redo by replacing the array without replacing that context.
  captureOwnership(){ const epoch=historyEpoch; return ()=>epoch===historyEpoch; },
  reset(){
    // 切換基準前先讓原 owner 取消自己的欄位及 runtime；媒體 completion 不呼叫 reset。
    cancelPreviews();
    historyEpoch++; projectRestore=null; inspectedHistoryIndex=-1;
    this.stack=[{label:'初始',snap:this.snap(),focus:null,details:[]}]; this.hi=0; renderHistoryIfVisible(); syncCompareSnapshot();
  },
  activateSequenceStack(record){
    cancelPreviews();
    historyEpoch++; projectRestore=null; inspectedHistoryIndex=-1;
    if (record && Array.isArray(record.stack) && record.stack.length) {
      this.stack = record.stack;
      this.hi = Math.min(Math.max(0, Number(record.hi) || 0), this.stack.length - 1);
    } else {
      this.stack = [{label:'初始',snap:this.snap(),focus:null,details:[]}];
      this.hi = 0;
    }
    renderHistoryIfVisible();
    syncCompareSnapshot();
  },
  // 文件顯示後即提供 Undo；completion 清理未提交預覽，但不清除已提交歷史。
  beginProjectRestore({sourceIds=[]}={}){
    this.reset();
    const token={entry:this.stack[0],sources:new Set(sourceIds.filter(Boolean))};projectRestore=token;
    return ()=>{
      if(projectRestore!==token) return null;
      cancelPreviews();
      const live=new Map((State.externalAudioState||[]).map(source=>[source.audioSourceId,source]));
      for(const entry of new Set([token.entry,...this.stack])) for(const source of entry.snap.externalAudioState||[]){
        const restored=live.get(source.audioSourceId);
        if(restored){ source.duration=restored.duration;source.descriptors=structuredClone(restored.descriptors||[]); }
      }
      if(this.stack.length===1&&this.stack[0]===token.entry) token.entry.snap=this.snap();
      projectRestore=null;
      return structuredClone(token.entry.snap);
    };
  },
  /* 專案可先載入字幕、之後才重新連結媒體。媒體真正就緒時，把新出現的
     專案 clip 補進先前「尚無媒體」的歷史步驟，保留期間的字幕 Undo，
     同時避免任何一步復原後把剛重連的影片刪掉。 */
  rebaseSequence(list,{directPrimary=false}={}){
    if(!Array.isArray(list)||!list.length) return;
    const committedAudio=directPrimary?audioProjectForSnapshot():null;
    for(const entry of new Set([...(projectRestore?[projectRestore.entry]:[]),...this.stack])){
      const existing=Array.isArray(entry?.snap?.clipGeo)?entry.snap.clipGeo:[];
      // 已經有影片的歷史屬於另一個完整 runtime，不可在「取代媒體」時把新舊主片合併。
      // rebase 只處理專案載入／第一支影片重連前尚無任何 video clip 的步驟。
      if(!projectRestore&&existing.some(clip=>clip?.type!=='image')) continue;
      const ids=new Set(existing.map(clip=>clip?.id).filter(Boolean));
      const merged=[...existing];
      for(const clip of list){
        if(clip?.id&&ids.has(clip.id)) continue;
        merged.push(structuredClone(clip));
        if(clip?.id) ids.add(clip.id);
        const sourceId=clip?.audioSourceId;
        const map=directPrimary&&!projectRestore&&sourceId?committedAudio?.sourceMaps?.[sourceId]:null;
        if(map&&!entry.snap.audioProject?.sourceMaps?.[sourceId]){
          entry.snap.audioProject=registerAudioSource(entry.snap.audioProject,sourceId,map.channels,{},committedAudio);
        }
      }
      entry.snap.clipGeo=merged;
      if(directPrimary&&!projectRestore){
        entry.snap.fps=State.fps;
        entry.snap.dropFrame=State.dropFrame;
      }
    }
    renderHistoryIfVisible();
  },
  rebaseAutoFps({prevFps,prevDropFrame,fps,dropFrame}={}){
    if(projectRestore||!fps) return;
    for(const entry of this.stack){
      if(entry?.snap?.fps===prevFps && Boolean(entry.snap.dropFrame)===Boolean(prevDropFrame)){
        entry.snap.fps=fps;
        entry.snap.dropFrame=!!dropFrame;
      }
    }
  },
  // A legacy browser project can acquire its first source ID only after the
  // user relinks its original clip. Replaying that source registration against
  // each history entry preserves that entry's own routing edits and bus IDs.
  rebaseRestoredSource(clipId,sourceId,{channels,options={},allocation=null}={}){
    if(!clipId||!sourceId) return;
    for(const entry of this.stack){
      if(!entry.snap.clipGeo?.some(clip=>clip.id===clipId&&clip.audioSourceId===sourceId)) continue;
      entry.snap.audioProject=registerAudioSource(entry.snap.audioProject,sourceId,channels,options,allocation);
    }
  },
  record(label){
    const old=this.stack[this.hi]?.snap;
    const newSnap=this.snap(old);
    if(old && sameHistorySnapshot(newSnap,old)) return;
    if(this.hi<this.stack.length-1)this.stack=this.stack.slice(0,this.hi+1);
    const focus=resolveHistoryFocusTarget(old, newSnap, State.selectedId);
    const details=describeHistoryDetails(old, newSnap);
    this.stack.push({label,snap:newSnap,focus,details});
    if(this.stack.length>this.max){ this.stack.shift(); }
    this.hi=this.stack.length-1; inspectedHistoryIndex=-1; renderHistoryIfVisible();
  },
  // 每次輸入立即留下 Undo；連續輸入只能改寫自己仍位於 head 的那一筆。
  // 其他編輯介入或 reset/restore 後，舊 token 不得把後來的工作合併掉。
  recordCoalesced(label, owner=null){
    if(owner?.epoch===historyEpoch && owner.entry===this.stack[this.hi]
      && owner.cues===State.cues && owner.tracks===State.tracks
      && owner.entry.label===label && this.hi===this.stack.length-1){
      const snapshot=this.snap(owner.entry.snap);
      if(owner.baseline && this.stack[this.hi-1]===owner.baseline
        && sameHistorySnapshot(snapshot,owner.baseline.snap)){
        this.stack.pop(); this.hi--; inspectedHistoryIndex=-1; renderHistoryIfVisible(); return null;
      }
      owner.entry.snap=snapshot;
      owner.entry.focus=resolveHistoryFocusTarget(owner.baseline?.snap, snapshot, State.selectedId);
      owner.entry.details=describeHistoryDetails(owner.baseline?.snap, snapshot);
      renderHistoryIfVisible(); return owner;
    }
    const previous=this.stack[this.hi];
    this.record(label);
    const entry=this.stack[this.hi];
    return entry===previous ? null : {entry,baseline:this.stack[this.hi-1]||null,epoch:historyEpoch,cues:State.cues,tracks:State.tracks};
  },
  inspect(i){
    if(i<0||i>=this.stack.length)return null;
    const entry=this.stack[i];
    const target=entry.focus || (i>0 ? resolveHistoryFocusTarget(this.stack[i-1]?.snap, entry.snap, null) : null);
    inspectedHistoryIndex=i;
    renderHistory();
    emit('history:inspect', { index: i, label: entry.label, ...(target || { cueId: null, track: null, time: null }) });
    return target;
  },
  restore(i){
    if(i<0||i>=this.stack.length)return;
    historyEpoch++;
    const d=structuredClone(this.stack[i].snap);
    // 必須在取消預覽或任何 State mutation 前保存位置；取消也可能改變 duration。
    emit('media:sequenceWillRestore');
    // 復原前結束手勢與配線的 runtime，不能只丟棄快照投影；否則指標
    // 擷取、拖曳狀態或尚在等待呈現的工作會繼續作用於已取代的資料。
    cancelPreviews();
    State.presetEdit=null;
    State.cues=d.cues; State.tracks=d.tracks; State.notes=d.notes||[]; syncTrackCount();
    State.videoTracks = (Array.isArray(d.videoTracks)&&d.videoTracks.length) ? d.videoTracks : [{name:'視訊軌 1',visible:true,locked:false}];
    State.audioProject=normalizeAudioProject(d.audioProject);
    State.projectCanvas=d.projectCanvas??null;
    State.recognitionTerms=[...(d.recognitionTerms || [])];
    State.sceneCuts=Array.isArray(d.sceneCuts)?structuredClone(d.sceneCuts):[];
    emit('scenecuts:changed');
    // 專案音訊路由與 bus M/S/音量不只是畫面資料：還會決定 Web Audio 的實際 gain。
    // 還原快照後通知協調層重新套用，避免 Ctrl+Z/Redo 看起來已變、聲音卻維持舊設定。
    emit('audio:projectRestored', { audioProject: State.audioProject });
    State.externalAudioState=Array.isArray(d.externalAudioState)?d.externalAudioState:[];
    // Media 不反向由 History import；由快照身分取回 File 或依桌面路徑重建。
    emit('audio:externalRestored', { sources: State.externalAudioState, snapshot:this.stack[i].snap });
    Seq.restore(d.clipGeo); // 影片區塊幾何（位置/修剪）；compact 會補足 videoTracks 涵蓋現有片段
    if(d.fps) setFps(d.dropFrame?String(d.fps)+'df':d.fps);
    State.exportIn=d.exportIn??null;
    State.exportOut=d.exportOut??null;
    emit('media:sequenceRestored');
    pruneSelection(); // 還原後選取只留仍存在的字幕（三處各自寫過一次，現在同一條規則）
    this.hi=i; inspectedHistoryIndex=-1; emit('render:listTrackSel'); emit('render:all'); drawTimeline(); renderNotes(); renderHistoryIfVisible();
    emit('project:canvasChanged');
    syncCompareSnapshot();
  },
  undo(){ if(this.hi>0){ this.restore(this.hi-1); setStatus('已復原','ok'); } else setStatus('沒有可復原的動作',''); },
  redo(){ if(this.hi<this.stack.length-1){ this.restore(this.hi+1); setStatus('已重做','ok'); } else setStatus('沒有可重做的動作',''); },
};
let _historyDomDirty = false;
function renderHistoryIfVisible(){
  const panel = $('historyPanel');
  if (typeof panel?.classList?.contains === 'function' && !panel.classList.contains('show')) {
    _historyDomDirty = true;
    return;
  }
  renderHistory();
}
function recordHistory(label, { sync = true } = {}){
  History.record(label); 
  if(sync) syncCompareSnapshot();
}
function renderHistory(){
  _historyDomDirty = false;
  const el=$('historyList'); if(!el)return;
  const focused=document.activeElement?.closest?.('.hist-inspect, .hist-restore');
  const focusedItem=focused?.closest?.('.hist-item');
  const focusedIndex=focusedItem?.parentElement===el?focusedItem.dataset.hi:null;
  const focusedRole=focused?.classList.contains('hist-restore')?'restore':'inspect';
  el.innerHTML=History.stack.map((h,i)=>{
    const isCur=i===History.hi;
    const isFuture=i>History.hi;
    const isInspected=i===inspectedHistoryIndex;
    const cls=['hist-item',isCur?'current':'',isFuture?'future':'',isInspected?'inspected':''].filter(Boolean).join(' ');
    const details=Array.isArray(h.details)?h.details:[];
    const detailHtml=details.length
      ? `<span class="hi-details">${details.map(line=>`<span class="hi-detail-line">${escapeHTML(line)}</span>`).join('')}</span>`
      : '';
    return `<div class="${cls}" data-hi="${i}"${isCur?' aria-current="step"':''}>`+
      `<button type="button" class="hist-inspect" data-hi="${i}" title="點選前往檢視此動作對應位置（不會還原資料）">`+
        `<span class="hi-idx" aria-hidden="true">${i}</span>`+
        `<span class="hi-main"><span class="hi-name">${escapeHTML(h.label)}</span>${detailHtml}</span>`+
      `</button>`+
      (isCur
        ? '<span class="hi-current">目前</span>'
        : `<button type="button" class="hist-restore" data-hi="${i}" aria-label="恢復至第 ${i} 步：${escapeHTML(h.label)}" title="恢復至此動作狀態">恢復</button>`)+
    `</div>`;
  }).join('') || '<p class="empty">編輯後，變更紀錄會顯示在這裡。</p>';
  el.querySelectorAll('.hist-inspect').forEach(button=>{
    button.onclick=()=>History.inspect(+button.dataset.hi);
  });
  el.querySelectorAll('.hist-restore').forEach(button=>{
    button.onclick=e=>{
      e.stopPropagation();
      const idx=+button.dataset.hi;
      const label=History.stack[idx]?.label||'';
      History.restore(idx);
      setStatus(`已恢復至動作 #${idx}：${label}`,'ok');
    };
  });
  if(focusedIndex!=null){
    const targetBtn=el.querySelector(`.hist-item[data-hi="${focusedIndex}"] .hist-${focusedRole}`)
      || el.querySelector(`.hist-item[data-hi="${focusedIndex}"] .hist-inspect`);
    targetBtn?.focus({preventScroll:true});
  }
}
on('media:primaryReplaced',()=>History.reset());
on('media:primaryAudioReady',({clipId,sourceId}={})=>{
  if(!clipId||!sourceId) return;
  const committedAudio=audioProjectForSnapshot();
  const map=committedAudio?.sourceMaps?.[sourceId];
  if(map) History.rebaseRestoredSource(clipId,sourceId,{channels:map.channels,allocation:committedAudio});
});
on('media:projectReady',detail=>History.rebaseSequence(detail?.clips,{directPrimary:detail?.directPrimary===true}));
on('media:autoFpsDetected',detail=>History.rebaseAutoFps(detail));
on('media:projectClipRestored',detail=>{
  if(!projectRestore) return;
  History.rebaseSequence(detail?.clips);
  for(const clip of detail?.clips||[]){
    const sourceId=clip.audioSourceId;
    if(!sourceId) continue;
    projectRestore.sources.add(sourceId);
    const map=State.audioProject?.sourceMaps?.[sourceId];
    if(map) rebaseRestoredAudio({sourceId,channels:map.channels});
  }
});
on('audio:sourceRegistered',rebaseRestoredAudio);
on('panel:shown', ({ id } = {}) => {
  if (id === 'historyPanel' && _historyDomDirty) renderHistory();
});

export { History, recordHistory, renderHistory, describeHistoryDetails };
