/* ==============================================================================
   SUB Tool — 時間碼文字輸入解析與按鍵微調 (Timecode Input Parser & Stepper)
   ==============================================================================
   【架構與職責】
   1. `inspectTimecodeInput` / `parseTimecodeInput`：驗證並解析使用者輸入的字串
      （時／分／秒須小於 60，格數須小於目前專案 FPS）為浮點秒數。
   2. `handleTimecodeArrowKeys`：在輸入欄位中按上下方向鍵（ArrowUp / ArrowDown）時，
      針對當前游標所在分量（時/分/秒/格）進行智慧進位微調並限制於合法範圍內。
   3. `setupTimecodeInput`：數字草稿、欄位內即時範圍約束、自動分隔、組字／貼上與上下鍵微調。
   ============================================================================== */
import { State } from './state.js';
import { pad } from './util.js';
import { encoreToSec, encoreParts, getExactFps, getDropFrameCount } from './time.js';
import { showCtx } from './menus.js';
import { menuLabel } from './ui-icons.js';

const MAX_TC_UNIT = 59; // 時、分、秒皆須小於 60（有效 00–59）

function timecodeNominalFps(fps = State?.fps) {
  return Math.max(1, Math.round(getExactFps(fps || 24)));
}

function formatFpsTag(fps = State?.fps) {
  const value = Number(fps) || 24;
  return Number.isInteger(value) ? String(value) : String(value);
}

/**
 * 檢查並解析時間碼字串，強制執行「時分秒 < 60」與「格 < 專案 FPS」規則。
 *
 * @param {string|number} str 時間碼字串
 * @returns {{ok:boolean, seconds?:number, h?:number, m?:number, sec?:number, f?:number, fpsR:number, reason?:string, field?:string, message?:string}}
 */
function inspectTimecodeInput(str) {
  const s = String(str || '').trim();
  const fpsR = timecodeNominalFps(State?.fps);
  if (!s) return { ok: false, reason: 'empty', fpsR, message: '' };

  let h = 0;
  let m = 0;
  let sec = 0;
  let f = 0;

  if (s.includes(':') || s.includes(';')) {
    const tokens = s.split(/[:;]/);
    if (tokens.length > 4 || tokens.some(token => !/^\d+$/.test(token))) {
      return { ok: false, reason: 'format', fpsR, message: '請輸入有效的時間碼（時:分:秒:格）' };
    }
    const p = tokens.map(Number);
    if (p.some(value => !Number.isSafeInteger(value))) {
      return { ok: false, reason: 'format', fpsR, message: '請輸入有效的時間碼（時:分:秒:格）' };
    }
    // 由右至左：格, 秒, 分, 時
    f = p[p.length - 1] || 0;
    sec = p[p.length - 2] || 0;
    m = p[p.length - 3] || 0;
    h = p[p.length - 4] || 0;
  } else {
    if (!/^\d+$/.test(s) || s.length > 8) {
      return { ok: false, reason: 'format', fpsR, message: '請輸入有效的時間碼（時:分:秒:格）' };
    }
    const g = [];
    let r = s;
    while (r.length > 2) {
      g.unshift(r.slice(-2));
      r = r.slice(0, -2);
    }
    g.unshift(r);
    // g = [..., mm, ss, ff]（由右至左對應 格/秒/分/時）
    f = +(g[g.length - 1] || 0);
    sec = +(g[g.length - 2] || 0);
    m = +(g[g.length - 3] || 0);
    h = +(g[g.length - 4] || 0);
  }

  if (h > MAX_TC_UNIT) {
    return { ok: false, reason: 'range', field: 'hh', value: h, limit: 60, fpsR, message: `小時 ${h} 須小於 60（有效 00–59）` };
  }
  if (m > MAX_TC_UNIT) {
    return { ok: false, reason: 'range', field: 'mm', value: m, limit: 60, fpsR, message: `分鐘 ${m} 須小於 60（有效 00–59）` };
  }
  if (sec > MAX_TC_UNIT) {
    return { ok: false, reason: 'range', field: 'ss', value: sec, limit: 60, fpsR, message: `秒數 ${sec} 須小於 60（有效 00–59）` };
  }
  if (f >= fpsR) {
    const fpsTag = formatFpsTag(State?.fps);
    return { ok: false, reason: 'range', field: 'ff', value: f, limit: fpsR, fpsR, message: `格數 ${f} 須小於目前專案 ${fpsTag} fps（有效 00–${pad(fpsR - 1)}）` };
  }
  const dropFrames = getDropFrameCount(State?.fps, State?.dropFrame);
  if (dropFrames > 0 && sec === 0 && m % 10 !== 0 && f < dropFrames) {
    return {
      ok: false,
      reason: 'range',
      field: 'ff',
      value: f,
      min: dropFrames,
      limit: fpsR,
      fpsR,
      message: `Drop-Frame 非整十分鐘無 00–${pad(dropFrames - 1)} 格（起始格為 ${pad(dropFrames)}）`,
    };
  }

  const seconds = encoreToSec(
    `${pad(h)}:${pad(m)}:${pad(sec)}${State?.dropFrame ? ';' : ':'}${pad(f)}`,
    State?.fps,
    State?.dropFrame,
  );
  return { ok: true, seconds, h, m, sec, f, fpsR };
}

/**
 * 將使用者輸入的時間碼字串解析為精確秒數。
 *
 * 支援格式：
 * - 冒號/分號分隔：`01:02:03:04` 或 `01:02:03;04`
 * - 緊湊數字：`1020304` (自動兩兩分段為 時/分/秒/格)
 * - 範圍檢核：時／分／秒須小於 60（00–59），格數須小於專案名義 FPS（00–(fps-1)）
 *
 * @param {string|number} str 時間碼字串
 * @returns {number|null} 解析出的時間（秒），若無法解析或超界則回傳 null
 */
function parseTimecodeInput(str) {
  const res = inspectTimecodeInput(str);
  return res.ok ? res.seconds : null;
}
parseTimecodeInput.inspect = inspectTimecodeInput;

/**
 * 依目前專案 FPS 與 DF 設定收斂既有的 HH:MM:SS:FF 字串（切換 FPS 時避免殘留超界格數）。
 * @param {string} str
 * @returns {string}
 */
function clampTimecodeToProjectFps(str) {
  const match = String(str || '').trim().match(/^([+-]?)(\d{2})[:;](\d{2})[:;](\d{2})[:;](\d{2})$/);
  if (!match) return String(str || '');
  const [, sign, h, m, s, f] = match;
  const fps = State?.fps || 24;
  const fpsR = timecodeNominalFps(fps);
  const hh = Math.min(MAX_TC_UNIT, parseInt(h, 10));
  const mm = Math.min(MAX_TC_UNIT, parseInt(m, 10));
  const ss = Math.min(MAX_TC_UNIT, parseInt(s, 10));
  let ff = Math.min(fpsR - 1, parseInt(f, 10));
  const dropFrames = getDropFrameCount(fps, State?.dropFrame);
  if (dropFrames > 0 && ss === 0 && mm % 10 !== 0 && ff < dropFrames) {
    ff = dropFrames;
  }
  const sep = encoreParts(0, fps, State?.dropFrame).df ? ';' : ':';
  return `${sign}${pad(hh)}:${pad(mm)}:${pad(ss)}${sep}${pad(ff)}`;
}

/**
 * 處理時間碼輸入框中的上下方向鍵微調（時/分/秒/格進位，範圍鎖定於 00:00:00:00 至 59:59:59:(fps-1)）。
 * @param {KeyboardEvent} e
 */
function handleTimecodeArrowKeys(e) {
  if (!e || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  const input = e.target;
  let val = input?.value || '';
  let pos = input?.selectionStart ?? 0;
  let match = val.match(/^([+-]?)(\d{2}):(\d{2}):(\d{2})([:.;])(\d{2,3})$/);
  if (!match && val.trim() && !val.includes('.')) {
    const signMatch = val.match(/^([+-])(.*)$/);
    const prefix = signMatch ? signMatch[1] : '';
    const parsed = parseTimecodeInput(signMatch ? signMatch[2] : val);
    if (parsed !== null) {
      const parts = encoreParts(parsed, State.fps || 24, State.dropFrame);
      const sepChar = parts.df ? ';' : ':';
      val = prefix + pad(parts.hh) + ':' + pad(parts.mm) + ':' + pad(parts.ss) + sepChar + pad(parts.ff);
      pos = val.length;
      match = val.match(/^([+-]?)(\d{2}):(\d{2}):(\d{2})([:.;])(\d{2,3})$/);
    }
  }
  if (!match) return;
  e.preventDefault();

  const [_, sign, h, m, s, sep, f] = match;
  const fps = State.fps || 24;
  const exactFps = getExactFps(fps);
  const fpsR = timecodeNominalFps(fps);
  const dropFrame = State.dropFrame;

  let hh = Math.min(MAX_TC_UNIT, parseInt(h, 10));
  let mm = Math.min(MAX_TC_UNIT, parseInt(m, 10));
  let ss = Math.min(MAX_TC_UNIT, parseInt(s, 10));
  let ff = Math.min(fpsR - 1, parseInt(f, 10));

  let part = -1; // 0=hh, 1=mm, 2=ss, 3=ff
  if (pos <= sign.length + 2) part = 0;
  else if (pos <= sign.length + 5) part = 1;
  else if (pos <= sign.length + 8) part = 2;
  else part = 3;

  const dir = e.key === 'ArrowUp' ? 1 : -1;

  if (part === 3) {
    // FPS-SYNC: 上下鍵加減實際影格，而非進位不存在的 DF 標籤；上限為 59:59:59:(fps-1)。
    const maxSec = encoreToSec(`59:59:59:${pad(fpsR - 1)}`, fps, dropFrame);
    const maxFrame = Math.round(maxSec * exactFps);
    const seconds = encoreToSec(`${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`, fps, dropFrame);
    const frame = Math.max(0, Math.min(maxFrame, Math.round(seconds * exactFps) + dir));
    const next = encoreParts(frame / exactFps, fps, dropFrame);
    input.value = sign + pad(next.hh) + ':' + pad(next.mm) + ':' + pad(next.ss) + sep + pad(next.ff, f.length);
    input.setSelectionRange(pos, pos);
    return;
  }

  if (part === 0) {
    hh = Math.max(0, Math.min(MAX_TC_UNIT, hh + dir));
  } else if (part === 1) {
    mm += dir;
    if (mm < 0) {
      if (hh > 0) { mm = MAX_TC_UNIT; hh--; } else { mm = 0; }
    } else if (mm > MAX_TC_UNIT) {
      if (hh < MAX_TC_UNIT) { mm = 0; hh++; } else { mm = MAX_TC_UNIT; }
    }
  } else if (part === 2) {
    ss += dir;
    if (ss < 0) {
      if (mm > 0 || hh > 0) {
        ss = MAX_TC_UNIT;
        mm--;
        if (mm < 0) { mm = MAX_TC_UNIT; hh--; }
      } else {
        ss = 0;
      }
    } else if (ss > MAX_TC_UNIT) {
      if (mm < MAX_TC_UNIT || hh < MAX_TC_UNIT) {
        ss = 0;
        mm++;
        if (mm > MAX_TC_UNIT) { mm = 0; hh++; }
      } else {
        ss = MAX_TC_UNIT;
      }
    }
  }

  // 時／分／秒維持文字分量意圖；遇跳號則前進至該秒第一個有效標籤。
  if (dropFrame) {
    let seconds = encoreToSec(`${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`, fps, dropFrame);
    let next = encoreParts(seconds, fps, dropFrame);
    const targetClock = hh * 3600 + mm * 60 + ss;
    while (next.hh * 3600 + next.mm * 60 + next.ss < targetClock) {
      seconds += 1 / exactFps;
      next = encoreParts(seconds, fps, dropFrame);
    }
    hh = next.hh; mm = next.mm; ss = next.ss; ff = next.ff;
  }

  const frameStr = pad(ff, f.length);
  input.value = sign + pad(hh) + ':' + pad(mm) + ':' + pad(ss) + sep + frameStr;
  input.setSelectionRange(pos, pos);
}

const timecodeInputs=new WeakSet();
const asciiTimecode=text=>String(text).replace(/[０-９：；．＋－]/g,char=>String.fromCharCode(char.charCodeAt(0)-0xfee0));
const digitCount=text=>(text.match(/\d/g)||[]).length;

// Draft formatting only. Compact drafts may temporarily pass intermediate pairs
// through lower slots while typing (e.g. 4500 → 45 → 4:50 → 45:00); validation
// flags out-of-range states live without swallowing keystrokes.
function timecodeDraft(text,{allowSign,allowSeconds,maxDigits=8,structured=false,decimalInput=false}){
  let body=asciiTimecode(text),sign='';
  if(/^[+-]/.test(body)){
    if(!allowSign)return null;
    sign=body[0];body=body.slice(1);
  }
  if(allowSeconds&&body.includes('.')){
    // Only an explicitly typed decimal point can switch an auto-grouped digit
    // draft (123 → 1:23) to seconds. Pasted clock+decimal text is ambiguous.
    if(decimalInput)body=body.replace(/[:;]/g,'');
    return /^\d*\.\d*$/.test(body)&&digitCount(body)<=Math.max(16,maxDigits)?sign+body:null;
  }
  if(!/^[\d:;]*$/.test(body))return null;
  if(structured&&/[:;]/.test(body)){
    const parts=body.split(/[:;]/);
    if(parts.length>4||parts.some(part=>!/^\d+$/.test(part)))return null;
    if(parts.slice(1).some(part=>part.length>2))return null;
    body=parts.map(part=>part.padStart(2,'0')).join('');
  }else body=body.replace(/[:;]/g,'');
  if(body.length>maxDigits)return null;
  const groups=[];
  while(body.length>2&&groups.length<3){groups.unshift(body.slice(-2));body=body.slice(0,-2);}
  if(body)groups.unshift(body);
  const df=encoreParts(0,State.fps,State.dropFrame).df;
  return sign+groups.map((part,index)=>index?`${index===groups.length-1&&df?';':':'}${part}`:part).join('');
}

function draftCursor(before,after,position){
  const editable=/[\d.+-]/;
  let remaining=[...asciiTimecode(before.slice(0,position))].filter(char=>editable.test(char)).length;
  if(!remaining)return 0;
  for(let i=0;i<after.length;i++){
    if(editable.test(after[i])&&!--remaining){
      const end=i+1;
      return /[:;]/.test(before[position-1]||'')&&/[:;]/.test(after[end]||'')?end+1:end;
    }
  }
  return after.length;
}

/**
 * 滿八位 HH:MM:SS:FF 欄位內覆寫：即時套用「時分秒 < 60」與「格 < 專案 FPS」規則。
 * - 十位輸入超過該欄最大十位（例如時分秒打 6–9、24fps 格數打 3–9）自動補零為 0d 並跳往下一欄。
 * - 十位合法但與原個位組合超界（例如 24fps 原 08 改打 2）先將個位夾至上限（23）並停在個位，不吞鍵。
 * - 個位組合超界（例如 24fps 原 20 改打 9）即時夾至上限（23）並回報 clamped。
 */
function overwriteFieldDigitInPlace(value, cursorPos, digitChar) {
  const match = value.match(/^([+-]?)(\d{2})([:;])(\d{2})([:;])(\d{2})([:;])(\d{2})$/);
  if (!match) return null;
  const [, sign, hStr, sep1, mStr, sep2, sStr, sep3, fStr] = match;
  let pos = cursorPos;
  if (pos < sign.length) pos = sign.length;
  if (/[:;]/.test(value[pos] || '')) pos++;
  if (pos >= value.length || !/\d/.test(value[pos])) return null;

  const rel = pos - sign.length; // 0,1 | 3,4 | 6,7 | 9,10
  const fieldIdx = Math.floor(rel / 3);
  const isTens = (rel % 3) === 0;
  const fields = [hStr, mStr, sStr, fStr];
  const fpsR = timecodeNominalFps(State?.fps);
  const maxVal = fieldIdx === 3 ? fpsR - 1 : MAX_TC_UNIT;
  const maxTens = Math.floor(maxVal / 10);
  const maxOnes = maxVal % 10;
  const d = Number(digitChar);
  const curTens = Number(fields[fieldIdx][0]);
  const curOnes = Number(fields[fieldIdx][1]);

  let nextPos = pos + 1;
  let clamped = false;

  if (isTens) {
    if (d > maxTens) {
      fields[fieldIdx] = `0${d}`;
      nextPos = fieldIdx < 3 ? sign.length + (fieldIdx + 1) * 3 : value.length;
    } else {
      const ones = d * 10 + curOnes > maxVal ? maxOnes : curOnes;
      fields[fieldIdx] = `${d}${ones}`;
      nextPos = pos + 1;
    }
  } else {
    const combined = curTens * 10 + d;
    if (combined <= maxVal) {
      fields[fieldIdx] = `${curTens}${d}`;
    } else {
      fields[fieldIdx] = pad(maxVal);
      clamped = true;
    }
    nextPos = fieldIdx < 3 ? sign.length + (fieldIdx + 1) * 3 : value.length;
  }

  const dropFrames = getDropFrameCount(State?.fps, State?.dropFrame);
  if (dropFrames > 0) {
    const mm = Number(fields[1]);
    const ss = Number(fields[2]);
    const ff = Number(fields[3]);
    if (ss === 0 && mm % 10 !== 0 && ff < dropFrames) {
      fields[3] = pad(dropFrames);
    }
  }
  const outSep3 = dropFrames > 0 ? ';' : sep3;
  const nextValue = `${sign}${fields[0]}${sep1}${fields[1]}${sep2}${fields[2]}${outSep3}${fields[3]}`;
  return {
    value: nextValue,
    cursor: nextPos,
    clamped,
    field: ['hh', 'mm', 'ss', 'ff'][fieldIdx],
    maxVal,
    fpsR,
  };
}

/** Bind once. Signs and decimal seconds are enabled only for existing callers. */
function setupTimecodeInput(inp,{allowSign=false,allowSeconds=false}={}) {
  if (!inp||timecodeInputs.has(inp)) return;
  timecodeInputs.add(inp);
  inp.inputMode=allowSeconds?'decimal':'numeric';inp.spellcheck=false;
  let composing=false,decimalInput=false,selectOnMouseUp=false;
  const snapshot=()=>({value:inp.value,start:inp.selectionStart,end:inp.selectionEnd});
  let previous=snapshot();
  const options=()=>({allowSign,allowSeconds,maxDigits:Math.max(8,digitCount(previous.value))});
  const writable=()=>!inp.disabled&&!inp.readOnly;
  const syncValidation=()=>{
    const text=inp.value.trim();
    if(!text||text==='--:--:--:--'){
      inp.removeAttribute('aria-invalid');
      delete inp.dataset.tcError;
      inp.dispatchEvent(new CustomEvent('tcvalidation',{detail:{ok:true,reason:'empty',fpsR:timecodeNominalFps(State?.fps)}}));
      return;
    }
    const unsigned=allowSign?text.replace(/^[+-]/,''):text;
    if(allowSeconds&&unsigned.includes('.')){
      const validDecimal=/^\d*\.\d*$/.test(unsigned)&&/\d/.test(unsigned);
      if(validDecimal){
        inp.removeAttribute('aria-invalid');
        delete inp.dataset.tcError;
        inp.dispatchEvent(new CustomEvent('tcvalidation',{detail:{ok:true,fpsR:timecodeNominalFps(State?.fps)}}));
      }
      return;
    }
    const res=inspectTimecodeInput(unsigned);
    if(!res.ok&&res.reason==='range'){
      inp.setAttribute('aria-invalid','true');
      inp.dataset.tcError=res.message;
    }else{
      inp.removeAttribute('aria-invalid');
      delete inp.dataset.tcError;
    }
    inp.dispatchEvent(new CustomEvent('tcvalidation',{detail:res}));
  };
  // 前導為 00: 的滿八位時碼在尾端續打數字時，改由右側推入並捨棄前導零，避免 00:00:00:00 直接吞鍵。
  const shiftLeftZeroPrefixed=(base,digits,opts)=>{
    if(!/^[+-]?00[:;]/.test(base)||!/^\d+$/.test(digits))return null;
    const signLen=/^[+-]/.test(base)?1:0;
    let body=base.slice(signLen).replace(/[:;]/g,'');
    for(const d of digits){
      if(body[0]!=='0')return null;
      body=body.slice(1)+d;
    }
    return timecodeDraft(base.slice(0,signLen)+body,{...opts,decimalInput:false});
  };
  const normalize=()=>{
    if(!writable())return;
    const raw=inp.value,start=inp.selectionStart,end=inp.selectionEnd;
    const opts=options();
    let next=timecodeDraft(raw,{...opts,decimalInput});decimalInput=false;
    if(next===null && previous.start===previous.end && previous.start===previous.value.length && raw.startsWith(previous.value)){
      const tail=asciiTimecode(raw.slice(previous.value.length));
      const shifted=shiftLeftZeroPrefixed(previous.value,tail,opts);
      if(shifted!==null){
        inp.value=shifted;
        inp.setSelectionRange(shifted.length,shifted.length);
        previous=snapshot();
        syncValidation();
        return;
      }
    }
    if(next===null){inp.value=previous.value;inp.setSelectionRange(previous.start,previous.end);}
    else if(next!==raw){inp.value=next;inp.setSelectionRange(draftCursor(raw,next,start),draftCursor(raw,next,end));}
    previous=snapshot();
    syncValidation();
  };
  const expandPastedClock=foldedText=>{
    let body=foldedText,sign='';
    if(/^[+-]/.test(body)){
      if(!allowSign)return null;
      sign=body[0];body=body.slice(1);
    }
    if(!/[:;]/.test(body)||body.includes('.'))return foldedText;
    const parts=body.split(/[:;]/);
    if(parts.length<2||parts.length>4||parts.some(p=>!/^\d+$/.test(p)))return foldedText;
    const df=encoreParts(0,State?.fps,State?.dropFrame).df;
    const dropFrames=getDropFrameCount(State?.fps,State?.dropFrame);
    const frameSep=df?';':':';
    const padToken=tok=>tok.length>=2?tok:tok.padStart(2,'0');
    const defaultFrameFor=(mm,ss)=>(dropFrames>0&&ss===0&&mm%10!==0)?pad(dropFrames):'00';
    // 純冒號貼上短時碼時依標準時鐘補齊 00 格：MM:SS → 00:MM:SS:00，HH:MM:SS → HH:MM:SS:00
    if(!body.includes(';')){
      if(parts.length===2){
        const mm=Number(parts[0]),ss=Number(parts[1]);
        return `${sign}00:${padToken(parts[0])}:${padToken(parts[1])}${frameSep}${defaultFrameFor(mm,ss)}`;
      }
      if(parts.length===3){
        const mm=Number(parts[1]),ss=Number(parts[2]);
        return `${sign}${padToken(parts[0])}:${padToken(parts[1])}:${padToken(parts[2])}${frameSep}${defaultFrameFor(mm,ss)}`;
      }
    }
    return foldedText;
  };
  const paste=text=>{
    if(!writable())return;
    previous=snapshot();
    const folded=asciiTimecode(text.trim());
    if(!folded)return;
    const hasSep=/[:;]/.test(folded);
    const isFullReplace=previous.start===0&&previous.end===previous.value.length;
    const normalizedFolded=(hasSep&&isFullReplace)?expandPastedClock(folded):folded;
    if(normalizedFolded===null)return;
    const unsignedFolded=allowSign?normalizedFolded.replace(/^[+-]/,''):normalizedFolded;
    if(hasSep){
      const check=inspectTimecodeInput(unsignedFolded);
      if(!check.ok){
        syncValidation();
        inp.dispatchEvent(new CustomEvent('tcpasteerror',{detail:check}));
        return;
      }
    }
    const maxDigits=options().maxDigits;
    const next=timecodeDraft(normalizedFolded,{...options(),maxDigits,structured:true});
    if(next===null)return;
    const raw=previous.value.slice(0,previous.start)+next+previous.value.slice(previous.end);
    if(timecodeDraft(raw,{...options(),maxDigits})===null)return;
    inp.setRangeText(next,previous.start,previous.end,'end');
    previous={...previous,value:raw};
    inp.dispatchEvent(new Event('input',{bubbles:true}));
    inp.dispatchEvent(new CustomEvent('tcpaste',{detail:{raw:folded,normalized:next,structuredClock:hasSep&&isFullReplace}}));
  };
  let pasteGeneration=0;
  const cancelPaste=()=>{pasteGeneration++;};
  const clearSelectOnMouseUp=()=>{selectOnMouseUp=false;};
  inp.addEventListener('mousedown',e=>{
    if(typeof window!=='undefined') window.removeEventListener('mouseup',clearSelectOnMouseUp);
    selectOnMouseUp=e.button===0 && writable() && document.activeElement!==inp && Boolean(inp.value);
    if(selectOnMouseUp && typeof window!=='undefined'){
      window.addEventListener('mouseup',clearSelectOnMouseUp,{once:true});
    }
  });
  inp.addEventListener('focus',()=>{
    if(!writable())return;
    if(inp.value) inp.select();
    previous=snapshot();
  });
  inp.addEventListener('mouseup',e=>{
    if(typeof window!=='undefined') window.removeEventListener('mouseup',clearSelectOnMouseUp);
    if(!selectOnMouseUp || e.button!==0){selectOnMouseUp=false;return;}
    selectOnMouseUp=false;
    if(writable() && inp.value && inp.selectionStart===inp.selectionEnd){
      inp.select();
      previous=snapshot();
    }
  });
  inp.addEventListener('beforeinput',e=>{
    cancelPaste();selectOnMouseUp=false;
    if(composing||e.isComposing||!writable())return;
    decimalInput=false;
    previous=snapshot();
    if(e.inputType==='insertText'||e.inputType==='insertReplacementText'){
      const text=asciiTimecode(e.data||'');
      const allowed=/^\d+$/.test(text)||(allowSign&&/^[+-]$/.test(text))||(allowSeconds&&text==='.');
      const pos=inp.selectionStart;
      const raw=inp.value.slice(0,pos)+text+inp.value.slice(inp.selectionEnd);
      const decimal=allowSeconds&&text==='.';
      const opts=options();
      if(!allowed){e.preventDefault();return;}
      if(timecodeDraft(raw,{...opts,decimalInput:decimal})===null){
        // 滿八位且游標未選取時：在欄位內依 時分秒<60 與 格<專案FPS 覆寫；在 00: 尾端則從右側推入。
        if(/^\d$/.test(text) && pos===inp.selectionEnd && !inp.value.includes('.')){
          const inPlace=overwriteFieldDigitInPlace(inp.value,pos,text);
          if(inPlace){
            e.preventDefault();
            inp.value=inPlace.value;
            inp.setSelectionRange(inPlace.cursor,inPlace.cursor);
            previous=snapshot();
            syncValidation();
            inp.dispatchEvent(new Event('input',{bubbles:true}));
            if(inPlace.clamped){
              inp.dispatchEvent(new CustomEvent('tcclamped',{detail:inPlace}));
            }
            return;
          }
          if(pos===inp.value.length){
            const shifted=shiftLeftZeroPrefixed(inp.value,text,opts);
            if(shifted!==null){
              e.preventDefault();
              inp.value=shifted;
              inp.setSelectionRange(shifted.length,shifted.length);
              previous=snapshot();
              syncValidation();
              inp.dispatchEvent(new Event('input',{bubbles:true}));
              return;
            }
          }
        }
        e.preventDefault();
      } else decimalInput=decimal;
    }else if(inp.selectionStart===inp.selectionEnd){
      const pos=inp.selectionStart;
      // Deleting a generated separator would otherwise appear to do nothing.
      // Include the adjacent digit, preserving the usual text-edit direction.
      if(e.inputType==='deleteContentBackward'&&/[:;]/.test(inp.value[pos-1]||''))inp.setSelectionRange(Math.max(0,pos-2),pos);
      if(e.inputType==='deleteContentForward'&&/[:;]/.test(inp.value[pos]||''))inp.setSelectionRange(pos,Math.min(inp.value.length,pos+2));
    }
  });
  inp.addEventListener('input',e=>{cancelPaste();if(!composing&&!e.isComposing)normalize();},true);
  inp.addEventListener('compositionstart',()=>{cancelPaste();selectOnMouseUp=false;previous=snapshot();composing=true;});
  inp.addEventListener('compositionend',()=>{composing=false;normalize();});
  inp.addEventListener('paste',e=>{if(!writable()||!e.clipboardData)return;e.preventDefault();cancelPaste();selectOnMouseUp=false;paste(e.clipboardData.getData('text/plain'));});
  inp.addEventListener('blur',()=>{
    cancelPaste();selectOnMouseUp=false;
    // Blur can precede the final composition event. Normalize before callers'
    // blur-to-commit listeners see the text; never submit an IME draft as zero.
    if(composing){composing=false;normalize();}
    else syncValidation();
  },true);
  inp.addEventListener('keydown', e=>{
    cancelPaste();selectOnMouseUp=false;
    // 組字的 Enter／方向鍵屬於輸入法；先於各 caller 的確認 handler 攔下，保留原生預設動作。
    if(composing||e.isComposing||e.keyCode===229){ e.stopImmediatePropagation();return; }
    if(!writable())return;
    if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&e.key.length===1){
      const key=asciiTimecode(e.key);
      if(!/^\d$/.test(key)&&!(allowSign&&/^[+-]$/.test(key))&&!(allowSeconds&&key==='.'))e.preventDefault();
    }
    handleTimecodeArrowKeys(e);
    if(e.key==='ArrowUp'||e.key==='ArrowDown') syncValidation();
    previous=snapshot();
  },true);
  inp.addEventListener('tc-revalidate',()=>{
    previous=snapshot();
    syncValidation();
  });
  inp.addEventListener('contextmenu', e => {
    e.preventDefault();
    e.stopPropagation();
    showCtx(e.clientX, e.clientY, [
      {
        label: menuLabel('copy', '複製'),
        act: async () => {
          try {
            const sel = inp.value.substring(inp.selectionStart, inp.selectionEnd);
            await navigator.clipboard.writeText(sel || inp.value);
          } catch (err) {}
        },
      },
      {
        label: menuLabel('paste', '貼上'),
        act: async () => {
          const generation=++pasteGeneration;
          const value=inp.value, start=inp.selectionStart, end=inp.selectionEnd;
          if(!inp.isConnected || inp.disabled || inp.readOnly) return;
          try {
            const txt = await navigator.clipboard.readText();
            if (txt && generation===pasteGeneration && inp.isConnected && !inp.disabled && !inp.readOnly
              && inp.value===value && inp.selectionStart===start && inp.selectionEnd===end) {
              paste(txt);
            }
          } catch (err) {}
        },
      },
    ],{preserveFocus:true});
  });
}

export {
  inspectTimecodeInput,
  parseTimecodeInput,
  clampTimecodeToProjectFps,
  timecodeNominalFps,
  setupTimecodeInput,
};
