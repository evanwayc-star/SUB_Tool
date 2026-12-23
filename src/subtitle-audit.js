/* ==============================================================================
   SUB Tool — Subtitle Quality & Audit Engine (src/subtitle-audit.js)
   ==============================================================================
   深層字幕品質診斷與版本比對模組（Subtitle Audit Engine）。
   提供單次遍歷（Single-pass）的結構化診斷分析：
   1. 時間碼完整性與重疊碰撞檢測 (Timecode & Overlap Collision)
   2. 行數、字數長度與 CPS 字元速率檢查 (Line count, Length, CPS)
   3. 特殊標籤、字型樣式、空白與連續無縫相同句檢測 (Tags, Trimming, Duplicates)
   4. 字庫字詞與其他字元檢查
   5. 匯出防呆驗證 (Pre-export Validation)
   ============================================================================== */

import { State } from './state.js';
import { secToEncore } from './time.js';
import { createSubtitleDictionaryMatcher } from './subtitle-text-check.js';

const matchDefaultDictionary = createSubtitleDictionaryMatcher();

export const DOUBLE_SPACE_PATTERNS = Object.freeze([
  '  ',
  '\u3000\u3000',
  ' \u3000',
  '\u3000 ',
]);

export const BRACKET_SYMBOL_PATTERNS = Object.freeze([
  '(',
  ')',
  '（',
  '）',
  '"',
  '＂',
]);

export const BRACKET_SPACE_PATTERNS = Object.freeze([
  ' (',
  '( ',
  '\u3000(',
  '(\u3000',
  ' )',
  ') ',
  '\u3000)',
  ')\u3000',
  ' （',
  '（ ',
  '\u3000（',
  '（\u3000',
  ' ）',
  '） ',
  '\u3000）',
  '）\u3000',
  ' "',
  '" ',
  '\u3000＂',
  '＂\u3000',
]);

/**
 * 計算字幕可見閱讀字數（剝除 HTML/ASS 標籤、換行與半全形空格，並以 Unicode 字元碼點計數）。
 */
export function countSubtitleVisibleChars(text = '') {
  if (!text) return 0;
  const cleaned = String(text)
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/\\[Nn]/g, '')
    .replace(/[\r\n \t\u3000]+/g, '');
  return [...cleaned].length;
}

/**
 * 檢測字幕時間重疊集合
 */
function overlapPredecessors(cues,eps){
  const overlaps=new Map(),latestByTrack=new Map();
  const sorted = cues.filter(c => c && c.timed !== false).slice().sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
  for(const cue of sorted){
    if(!Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end<=cue.start) continue;
    const track=cue.track||0,previous=latestByTrack.get(track);
    if(previous && cue.start<previous.end-eps) overlaps.set(cue,previous);
    if(!previous || cue.end>previous.end) latestByTrack.set(track,cue);
  }
  return overlaps;
}

export function detectOverlaps(cues, eps = 0.001) {
  const set=new Set();
  for(const [cue,previous] of overlapPredecessors(cues,eps)){
    set.add(cue.id); set.add(previous.id);
  }
  return set;
}

// Each cue intersects the earlier cue with the furthest end. That intersection
// covers its overlap with every earlier cue, without listing all O(N²) pairs.
// Keep one genuine pair on each range for timeline click-to-select behavior.
export function subtitleOverlapRanges(cues, { start = -Infinity, end = Infinity, eps = 0.001 } = {}) {
  const ranges = [];
  if (!(end > start)) return ranges;
  for (const [cue, previous] of overlapPredecessors(cues, eps)) {
    const from = Math.max(cue.start, start), to = Math.min(cue.end, previous.end, end);
    if (to > from) ranges.push({ track: cue.track || 0, start: from, end: to, id1: previous.id, id2: cue.id });
  }
  return ranges;
}

// Consecutive equal text forms one editing group. Separated repetitions and
// another track start new groups; blank subtitles never form a text group.
export function consecutiveIdenticalGroups(cues=[]){
  const groups=[];
  for(let start=0;start<cues.length;){
    const text=(cues[start].text||'').trim(),track=cues[start].track||0;
    let end=start+1;
    while(text&&end<cues.length&&(cues[end].track||0)===track&&(cues[end].text||'').trim()===text)end++;
    if(end-start>1)groups.push(Array.from({length:end-start},(_,index)=>start+index+1));
    start=end;
  }
  return groups;
}

function consecutiveIdenticalRanges(cues,groups){
  const ranges=[];
  const timed=cue=>cue.timed!==false && Number.isFinite(cue.start) && Number.isFinite(cue.end)
    && cue.start>=0 && cue.end>cue.start;
  const joined=(previous,next)=>{
    if(!timed(previous)||!timed(next))return false;
    // FPS-SYNC: these are timeline seconds, not rounded frame labels. Absorb
    // floating-point representation error only; a real gap/overlap stays split.
    const roundoff=Number.EPSILON*Math.max(1,Math.abs(previous.end),Math.abs(next.start));
    return Math.abs(previous.end-next.start)<=roundoff;
  };
  for(const group of groups){
    let start=group[0],end=start;
    for(const number of group.slice(1)){
      if(joined(cues[end-1],cues[number-1]))end=number;
      else {ranges.push([start,end]);start=end=number;}
    }
    ranges.push([start,end]);
  }
  return ranges;
}

/**
 * 對字幕清單進行單次遍歷的完整品質診斷分析。
 * 
 * @param {Array} cues - 待分析的字幕陣列
 * @param {Object} [options={}] - 分析選項
 * @param {number} [options.checkLenLimit=0] - 單行長度上限
 * @param {string[]} [options.checkContains=[]] - 包含關鍵字檢查清單
 * @param {(text:string) => string[]} [options.dictionaryMatcher] - 本機字庫的單句比對函式
 * @returns {Object} 結構化品質診斷報告
 */
export function auditSubtitles(cues = [], options = {}) {
  if (!Array.isArray(cues)) cues = [];
  const checkLenLimit = options.checkLenLimit || 0;
  const checkContains = options.checkContains || [];
  const matchDictionary = options.dictionaryMatcher ?? matchDefaultDictionary;
  const identicalGroups=consecutiveIdenticalGroups(cues);
  const identicalRanges=consecutiveIdenticalRanges(cues,identicalGroups);

  const overlapSet = detectOverlaps(cues);
  const result = {
    overlapNums: [],
    multiNums: [],
    twoNums: [],
    blankNums: [],
    bNums: [],
    iNums: [],
    uNums: [],
    fontNums: [],
    posNums: [],
    trimNums: [],
    doubleSpaceNums: [],
    bracketSymbolNums: [],
    bracketSpaceNums: [],
    overLenNums: [],
    containsNums: [],
    dictionaryIssues: [],
    noTimeNums: [],
    consecutiveIdenticalNums: identicalGroups.flat(),
    consecutiveIdenticalJoinedNums: identicalRanges.filter(([start,end])=>end>start)
      .flatMap(([start,end])=>Array.from({length:end-start+1},(_,index)=>start+index)),
    consecutiveIdenticalGroups: identicalGroups,
    consecutiveIdenticalRanges: identicalRanges,
  };

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const num = i + 1;
    const t = c.text || '';
    const trimmed = t.trim();
    const lower = t.toLowerCase();

    if (c.timed === false) result.noTimeNums.push(num);
    if (overlapSet.has(c.id)) result.overlapNums.push(num);

    if (!trimmed) {
      result.blankNums.push(num);
    } else {
      const lineCnt = (t.match(/\n/g) || []).length;
      if (lineCnt >= 2) result.multiNums.push(num);
      else if (lineCnt === 1) result.twoNums.push(num);
    }

    if (/<\/?b>/i.test(t)) result.bNums.push(num);
    if (/<\/?i>/i.test(t)) result.iNums.push(num);
    if (/<\/?u>/i.test(t)) result.uNums.push(num);
    if (/<\/?font/i.test(t)) result.fontNums.push(num);
    if (/\{\\an\d\}/i.test(t)) result.posNums.push(num);

    if (/^[ 　]+|[ 　]+$/m.test(t)) result.trimNums.push(num);
    if (DOUBLE_SPACE_PATTERNS.some(pat => t.includes(pat))) result.doubleSpaceNums.push(num);
    if (BRACKET_SYMBOL_PATTERNS.some(pat => t.includes(pat))) result.bracketSymbolNums.push(num);
    if (BRACKET_SPACE_PATTERNS.some(pat => t.includes(pat))) result.bracketSpaceNums.push(num);

    if (checkLenLimit && trimmed && t.split(/\n/).some(ln => ln.length > checkLenLimit)) {
      result.overLenNums.push(num);
    }

    if (checkContains.length && checkContains.some(kw => lower.includes(kw.toLowerCase()))) {
      result.containsNums.push(num);
    }

    const matches = matchDictionary(t);
    if (matches.length) result.dictionaryIssues.push({ num, matches });
  }

  return result;
}

/**
 * 收集匯出前字幕防呆驗證的結構化問題清單（供點擊跳轉至對應軌道與句號使用）。
 * 只掃描目前可見的字幕軌（隱藏備份／草稿軌不阻擋匯出），單行字數與 #checkPanel 一致採逐行計算。
 *
 * @param {number|null} [wordLimit=null] 單行最大字數限制（若為 null 或 0 則不檢查字數）
 * @returns {Array<{trackIndex:number, trackName:string, cueId:string, cueNumber:number, start:number|undefined, kind:string, message:string}>}
 */
export function collectSubtitleExportIssues(wordLimit = null) {
  const issues = [];
  if (!State || !Array.isArray(State.cues)) return issues;

  // 分軌整理 cues 以便精確檢查同一軌道之重疊；隱藏軌不阻擋匯出
  const tracksMap = new Map();
  for (const c of State.cues) {
    if (c.timed === false) continue;
    const tk = c.track || 0;
    if (State.tracks?.[tk]?.visible === false) continue;
    if (!tracksMap.has(tk)) tracksMap.set(tk, []);
    tracksMap.get(tk).push(c);
  }

  for (const [tk, cues] of tracksMap.entries()) {
    cues.sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
    const overlaps = overlapPredecessors(cues, 0.01);
    const rawName = typeof State.tracks?.[tk]?.name === 'string' ? State.tracks[tk].name.trim() : '';
    const trackLabel = rawName && rawName !== `軌道 ${tk + 1}` ? `軌道 ${tk + 1}「${rawName}」` : `軌道 ${tk + 1}`;
    const trackName = rawName || `軌道 ${tk + 1}`;

    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const text = (c.text || '').trim();
      const plainText = text.replace(/<[^>]+>/g, '').replace(/\\N/g, '\n');

      const timecode = typeof c.start === 'number' ? secToEncore(c.start, State.fps, State.dropFrame) : '??:??:??:??';
      const timeLabel = `[${timecode} 第 ${i + 1} 句]`;
      const prefix = `${trackLabel} ${timeLabel}`;
      const base = { trackIndex: tk, trackName, cueId: c.id || '', cueNumber: i + 1, start: c.start };

      // 1. 無效時間碼 (缺失或 start >= end)
      if (typeof c.start !== 'number' || typeof c.end !== 'number' || c.end <= c.start) {
        issues.push({ ...base, kind: 'invalid-timecode', message: `${prefix}: 無效的時間碼 (開始 >= 結束或缺失)` });
        continue;
      }

      // 2. 時間碼重疊檢查（含 0.01 秒微小浮點容差）
      if (overlaps.has(c)) {
        const prevC = overlaps.get(c);
        const currentStart = typeof c.start === 'number' ? secToEncore(c.start, State.fps, State.dropFrame) : '??:??:??:??';
        const prevEnd = typeof prevC.end === 'number' ? secToEncore(prevC.end, State.fps, State.dropFrame) : '??:??:??:??';
        issues.push({ ...base, kind: 'overlap', message: `${prefix}: 時間碼與前一句重疊 (本句開始 ${currentStart}, 前句結束 ${prevEnd})` });
      }

      // 3. 行數過多檢查（3 行以上）
      const lines = plainText.split('\n');
      if (lines.length >= 3) {
        issues.push({ ...base, kind: 'multi-line', message: `${prefix}: 字幕超過 3 行 (${lines.length} 行)` });
      }

      // 4. 單行字數過多檢查（與 #checkPanel 逐行上限一致，避免正常雙行字幕被相加誤判）
      if (wordLimit && !isNaN(wordLimit) && wordLimit > 0) {
        const maxLineChars = lines.reduce((max, ln) => Math.max(max, ln.trim().length), 0);
        if (maxLineChars > wordLimit) {
          issues.push({ ...base, kind: 'over-length', message: `${prefix}: 字數過多 (單行達 ${maxLineChars} 字，上限 ${wordLimit} 字)` });
        }
      }
    }
  }

  return issues;
}

/**
 * 執行匯出前字幕防呆驗證掃描。
 *
 * @param {number|null} [wordLimit=null] 單行最大字數限制（若為 null 或 0 則不檢查字數）
 * @returns {string[]} 錯誤與警告訊息清單（若完全無誤則回傳空陣列）
 */
export function validateSubtitlesBeforeExport(wordLimit = null) {
  return collectSubtitleExportIssues(wordLimit).map(item => item.message);
}

export const analyzeSubtitles = auditSubtitles;
