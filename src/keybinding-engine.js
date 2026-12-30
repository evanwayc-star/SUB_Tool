/* ==============================================================================
   SUB Tool — Keybinding & Navigation Engine ("src/keybinding-engine.js")
   ==============================================================================
   深層鍵盤快捷鍵調度與互動引擎 (Keybinding & Navigation Engine)。
   負責鍵盤事件匹配、修飾鍵正規化、數字鍵盤分離與數值滾輪步進：
   1. 數字鍵盤判定與事件錄製 (isNumpadCode / bindFromEvent / sameBind / findConflict / formatBind)
   2. 兩輪優先權動作比對 (matchAction - code 優先，防範 key 覆蓋)
   3. 快捷鍵設定檔合併與清理 (mergeImportedKeymap / stripEmptyBinds)
   4. 數值輸入框滾輪步進運算與監聽綁定 (nextWheelNumberValue / bindNumberInputWheel)
   ============================================================================== */

/** 數字鍵盤的 code？（`NumpadAdd`、`Numpad2`、`NumpadEnter`…） */
export function isNumpadCode(code) {
  return typeof code === 'string' && code.startsWith('Numpad');
}

const STANDALONE_MODIFIERS = ['Control', 'Shift', 'Alt', 'Meta'];
const WHEEL_DIRS = new Set(['up', 'down', 'left', 'right']);
const MOUSE_BUTTONS = { 1: 'middle', 3: 'back', 4: 'forward' };
const VALID_MOUSE_BUTTONS = new Set(Object.values(MOUSE_BUTTONS));
const MIDI_ID_RE = /^(?:cc:(?:[1-9]|1[0-6]):(?:[0-9]|[1-9][0-9]|1[01][0-9]|12[0-7]):(?:inc|dec)|note:(?:[1-9]|1[0-6]):(?:[0-9]|[1-9][0-9]|1[01][0-9]|12[0-7]))$/;
const RESERVED_UI_ZOOM_KEYS = new Set(['+', '=', '-', '_']);
const RESERVED_UI_ZOOM_CODES = new Set(['Equal', 'Minus', 'NumpadAdd', 'NumpadSubtract']);

/** 是否為系統保留給介面縮放（Ctrl/⌘ + + / - / 0）的綁定。 */
export function isReservedUiZoomBind(bind) {
  if (!bind || !bind.ctrl || bind.alt || bind.wheel || bind.mouse || bind.midi) return false;
  if (bind.code && RESERVED_UI_ZOOM_CODES.has(bind.code)) return true;
  if (bind.key && RESERVED_UI_ZOOM_KEYS.has(bind.key)) return true;
  if (!bind.shift && (bind.code === 'Digit0' || bind.code === 'Numpad0' || bind.key === '0')) return true;
  return false;
}

/** 是否為介面縮放按鍵事件（保留給 Electron／瀏覽器原生縮放，不應被編輯器快捷鍵吞掉）。 */
export function isReservedUiZoomEvent(ev) {
  if (!ev || !(ev.ctrlKey || ev.metaKey) || ev.altKey) return false;
  const code = typeof ev.code === 'string' ? ev.code : '';
  const key = typeof ev.key === 'string' ? ev.key : '';
  if (RESERVED_UI_ZOOM_CODES.has(code) || RESERVED_UI_ZOOM_KEYS.has(key)) return true;
  if (!ev.shiftKey && (code === 'Digit0' || code === 'Numpad0' || key === '0')) return true;
  return false;
}

function applyModifiers(bind, e) {
  if (e?.ctrlKey || e?.metaKey) bind.ctrl = true;
  if (e?.shiftKey) bind.shift = true;
  if (e?.altKey) bind.alt = true;
  return bind;
}

/**
 * 從一個 keydown 事件錄出綁定；單獨的修飾鍵回 null。
 */
export function bindFromEvent(e) {
  if (!e || typeof e.key !== 'string') return null;
  if (STANDALONE_MODIFIERS.includes(e.key)) return null;
  const bind = isNumpadCode(e.code) ? { code: e.code } : { key: e.key.toLowerCase() };
  return applyModifiers(bind, e);
}

/**
 * 從滑鼠滾輪／水平滾輪／旋鈕 wheel 事件錄出綁定；無有效位移回 null。
 */
export function bindFromWheelEvent(e) {
  if (!e) return null;
  const dx = Number(e.deltaX) || 0;
  const dy = Number(e.deltaY) || 0;
  let wheel = null;
  if (Math.abs(dx) > Math.abs(dy) && dx !== 0) wheel = dx < 0 ? 'left' : 'right';
  else if (dy !== 0) wheel = dy < 0 ? 'up' : 'down';
  if (!wheel) return null;
  return applyModifiers({ wheel }, e);
}

/**
 * 從滑鼠中鍵／側鍵 mousedown 事件錄出綁定；左右鍵不攔截並回 null。
 */
export function bindFromMouseEvent(e) {
  if (!e || typeof e.button !== 'number') return null;
  const mouse = MOUSE_BUTTONS[e.button];
  if (!mouse) return null;
  return applyModifiers({ mouse }, e);
}

/**
 * 從標準 MIDI 訊號識別碼建立綁定（`cc:ch:num:inc|dec` 或 `note:ch:num`）。
 */
export function bindFromMidiId(midiId) {
  if (typeof midiId !== 'string' || !MIDI_ID_RE.test(midiId)) return null;
  return { midi: midiId };
}

/** 兩個綁定是同一個按鍵組合嗎？（沒寫的修飾鍵 ≡ false） */
export function sameBind(a, b) {
  if (!a || !b) return false;
  return !!a.ctrl === !!b.ctrl
    && !!a.shift === !!b.shift
    && !!a.alt === !!b.alt
    && (a.key || null) === (b.key || null)
    && (a.code || null) === (b.code || null)
    && (a.wheel || null) === (b.wheel || null)
    && (a.mouse || null) === (b.mouse || null)
    && (a.midi || null) === (b.midi || null);
}

/**
 * 這個綁定已經被指派給誰了？回 `{ action, index }`，沒有則 null。
 */
export function findConflict(keymap, bind) {
  if (!keymap || !bind) return null;
  for (const [action, binds] of Object.entries(keymap)) {
    if (!Array.isArray(binds)) continue;
    for (let i = 0; i < binds.length; i++) {
      if (sameBind(binds[i], bind)) return { action, index: i };
    }
  }
  return null;
}

const NUMPAD_LABELS = {
  NumpadAdd: 'Num +',
  NumpadSubtract: 'Num -',
  NumpadMultiply: 'Num *',
  NumpadDivide: 'Num /',
  NumpadEnter: 'Num Enter',
  NumpadDecimal: 'Num .',
};

const KEY_LABELS = {
  ' ': 'Space',
  tab: 'Tab',
  escape: 'Esc',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  audiovolumeup: '音量 +',
  audiovolumedown: '音量 -',
  audiovolumemute: '靜音鍵',
  mediatracknext: '下一首',
  mediatrackprevious: '上一首',
  mediaplaypause: '媒體播放',
  mediastop: '媒體停止',
  browserback: '瀏覽器上一頁',
  browserforward: '瀏覽器下一頁',
};

const WHEEL_LABELS = {
  up: '滾輪 ↑',
  down: '滾輪 ↓',
  left: '滾輪 ←',
  right: '滾輪 →',
};

const MOUSE_LABELS = {
  middle: '滑鼠中鍵',
  back: '滑鼠側鍵 1',
  forward: '滑鼠側鍵 2',
};

function formatMidiId(id) {
  const parts = String(id).split(':');
  if (parts[0] === 'cc' && parts.length === 4) {
    return `MIDI Ch${parts[1]} CC${parts[2]} ${parts[3] === 'inc' ? '↻' : '↺'}`;
  }
  if (parts[0] === 'note' && parts.length === 3) {
    return `MIDI Ch${parts[1]} Note ${parts[2]}`;
  }
  return id;
}

function isMacDisplay(options) {
  if (typeof options?.isMac === 'boolean') return options.isMac;
  if (typeof window === 'undefined') return false;
  if (window.subtool?.platform === 'darwin') return true;
  return /MacIntel|MacPPC|Mac68K/i.test(globalThis.navigator?.platform || '');
}

/** 顯示成 `Ctrl + Shift + ↑`（macOS 為 `⌘ + Shift + ↑`）、`滾輪 ←`、`MIDI Ch1 CC16 ↻` 這種字串；空綁定回空字串。 */
export function formatBind(bind, options) {
  bind = normalizeKeyBinding(bind);
  if (!bind) return '';
  const parts = [];
  if (bind.ctrl) parts.push(isMacDisplay(options) ? '⌘' : 'Ctrl');
  if (bind.shift) parts.push('Shift');
  if (bind.alt) parts.push('Alt');
  if (bind.wheel) {
    parts.push(WHEEL_LABELS[bind.wheel] || bind.wheel);
  } else if (bind.mouse) {
    parts.push(MOUSE_LABELS[bind.mouse] || bind.mouse);
  } else if (bind.midi) {
    parts.push(formatMidiId(bind.midi));
  } else if (isNumpadCode(bind.code)) {
    parts.push(NUMPAD_LABELS[bind.code] || bind.code.replace('Numpad', 'Num '));
  } else if (bind.code) {
    parts.push(bind.code);
  } else if (bind.key) {
    parts.push(KEY_LABELS[bind.key] || (bind.key.charAt(0).toUpperCase() + bind.key.slice(1)));
  }
  return parts.join(' + ');
}

function modifiersOf(ev) {
  return { ctrl: !!(ev.ctrlKey || ev.metaKey), shift: !!ev.shiftKey, alt: !!ev.altKey };
}

function modifiersMatch(bind, mods) {
  return !!bind.ctrl === mods.ctrl && !!bind.shift === mods.shift && !!bind.alt === mods.alt;
}

/**
 * 這個事件命中哪個動作？兩輪：先比對指定 code 的綁定，再比對 key 綁定。
 */
export function matchAction(keymap, ev) {
  if (!keymap || !ev || typeof ev.key !== 'string') return null;
  const key = ev.key.toLowerCase();
  const code = ev.code;
  const mods = modifiersOf(ev);

  for (const [action, binds] of Object.entries(keymap)) {
    if (!Array.isArray(binds)) continue;
    for (const bind of binds) {
      if (!bind || !bind.code) continue;
      if (modifiersMatch(bind, mods) && bind.code === code) return action;
    }
  }

  if (isNumpadCode(code) && key.length === 1) return null;

  for (const [action, binds] of Object.entries(keymap)) {
    if (!Array.isArray(binds)) continue;
    for (const bind of binds) {
      if (!bind || bind.code || bind.wheel || bind.mouse || bind.midi || !bind.key) continue;
      if (modifiersMatch(bind, mods) && bind.key === key) return action;
    }
  }
  return null;
}

/** 比對滾輪／水平滾輪事件命中的動作。 */
export function matchWheelAction(keymap, ev) {
  if (!keymap || !ev) return null;
  const target = bindFromWheelEvent(ev);
  if (!target) return null;
  const mods = modifiersOf(ev);
  for (const [action, binds] of Object.entries(keymap)) {
    if (!Array.isArray(binds)) continue;
    for (const bind of binds) {
      if (!bind || !bind.wheel) continue;
      if (modifiersMatch(bind, mods) && bind.wheel === target.wheel) return action;
    }
  }
  return null;
}

/** 比對滑鼠中鍵／側鍵事件命中的動作。 */
export function matchMouseAction(keymap, ev) {
  if (!keymap || !ev) return null;
  const target = bindFromMouseEvent(ev);
  if (!target) return null;
  const mods = modifiersOf(ev);
  for (const [action, binds] of Object.entries(keymap)) {
    if (!Array.isArray(binds)) continue;
    for (const bind of binds) {
      if (!bind || !bind.mouse) continue;
      if (modifiersMatch(bind, mods) && bind.mouse === target.mouse) return action;
    }
  }
  return null;
}

/** 比對外接 MIDI 旋鈕／按鈕訊號命中的動作。 */
export function matchMidiAction(keymap, midiId) {
  if (!keymap || typeof midiId !== 'string' || !midiId) return null;
  for (const [action, binds] of Object.entries(keymap)) {
    if (!Array.isArray(binds)) continue;
    for (const bind of binds) {
      if (!bind || !bind.midi) continue;
      if (bind.midi === midiId) return action;
    }
  }
  return null;
}

/**
 * 匯入的 keymap 併到預設上：只採用本版本認得的動作，其餘一律以預設補齊。
 */
export function normalizeKeyBinding(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (['ctrl', 'shift', 'alt'].some(key => value[key] != null && typeof value[key] !== 'boolean')) return null;

  const hasWheel = typeof value.wheel === 'string' && WHEEL_DIRS.has(value.wheel);
  const hasMouse = typeof value.mouse === 'string' && VALID_MOUSE_BUTTONS.has(value.mouse);
  const hasMidi = typeof value.midi === 'string' && MIDI_ID_RE.test(value.midi);
  const hasKey = typeof value.key === 'string' && value.key.length > 0;
  const hasCode = typeof value.code === 'string' && value.code.length > 0;

  if (value.wheel != null && !hasWheel) return null;
  if (value.mouse != null && !hasMouse) return null;
  if (value.midi != null && !hasMidi) return null;

  let bind = null;
  if (hasWheel) bind = { wheel: value.wheel };
  else if (hasMouse) bind = { mouse: value.mouse };
  else if (hasMidi) bind = { midi: value.midi };
  else if (hasCode) bind = { code: value.code };
  else if (hasKey) bind = { key: value.key.toLowerCase() };
  else return null;

  if (!hasMidi) {
    for (const key of ['ctrl', 'shift', 'alt']) if (value[key]) bind[key] = true;
  }
  return bind;
}

export function mergeImportedKeymap(defaults, imported) {
  const source = (imported && imported.keymap) ? imported.keymap : imported;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('格式不符（不是快捷鍵設定檔）');
  }
  const merged = JSON.parse(JSON.stringify(defaults));
  const inherited = new Set(Object.keys(defaults));
  let applied = 0;
  for (const action of Object.keys(merged)) {
    if (Array.isArray(source[action])) {
      const bindings = source[action].map(normalizeKeyBinding).filter(Boolean);
      if (source[action].length && !bindings.length) continue;
      merged[action] = bindings.filter(bind => {
        if (bind.wheel || bind.mouse || bind.midi) return true;
        if (isReservedUiZoomBind(bind)) return false;
        if (bind.ctrl || bind.alt) return true;
        const key = (bind.code || bind.key).toLowerCase();
        return bind.shift || (key !== 'enter' && key !== 'numpadenter');
      });
      inherited.delete(action);
      applied++;
    }
  }
  if (!applied) throw new Error('檔案裡沒有可用的快捷鍵綁定');
  migrateDefaultBindings(defaults, source, merged, inherited);
  return { keymap: merged, applied };
}

// A saved new action (including []) marks an already-upgraded map. Without it,
// only the exact old defaults move; custom alternatives and disabled actions
// stay owned by the user. Loading and importing share this one migration.
function migrateDefaultBindings(defaults, source, merged, inherited) {
  const actions = new Set([
    'playhead_ocr',
    'add_note_card',
    'add_note_translate',
    'next_subtitle_track',
    'prev_subtitle_track',
    'jump_prev_untimed_or_overlap',
  ]);
  for (const [newAction, action, oldBind] of [
    ['scroll_playhead', 'toggle_mixer', {key:'u'}],
    ['scroll_playhead', 'toggle_sub_mode', {key:'y'}],
    ['jump_prev_untimed_or_overlap', 'toggle_mixer', {key:'y'}],
    ['toggle_timecode_watermark', 'toggle_safe_frame', {key:'g', ctrl:true}],
  ]) {
    if (!Array.isArray(defaults[newAction]) || !Array.isArray(defaults[action])) continue;
    actions.add(newAction);
    actions.add(action);
    if (!Object.hasOwn(source, newAction) && !inherited.has(action)
        && merged[action].length === 1 && sameBind(merged[action][0], oldBind)) {
      merged[action] = structuredClone(defaults[action]);
      inherited.add(action);
    }
  }
  // 舊版 shift_timecode 預設同時綁 P 與 R；升版後 R 改為開關音量表、Y 改為跳至無時間碼或重疊句上一句，
  // 若使用者仍為原版預設 P+R 且尚未儲存過 jump_prev_untimed_or_overlap，自動收斂回 P。
  if (Array.isArray(defaults.shift_timecode) && Array.isArray(defaults.jump_prev_untimed_or_overlap)
      && !Object.hasOwn(source, 'jump_prev_untimed_or_overlap') && !inherited.has('shift_timecode')
      && merged.shift_timecode.length === 2
      && sameBind(merged.shift_timecode[0], { key: 'p' })
      && sameBind(merged.shift_timecode[1], { key: 'r' })) {
    merged.shift_timecode = structuredClone(defaults.shift_timecode);
    inherited.add('shift_timecode');
    actions.add('shift_timecode');
  }
  // 舊版 add_note 預設同時綁 V 與 M；升版後 M 改為「字卡用」、N 為「翻譯用」，
  // 若使用者仍為原版預設 V+M 且尚未儲存過 add_note_card，自動收斂回 V。
  if (Array.isArray(defaults.add_note) && Array.isArray(defaults.add_note_card)
      && !Object.hasOwn(source, 'add_note_card') && !inherited.has('add_note')
      && merged.add_note.length === 2
      && sameBind(merged.add_note[0], { key: 'v' })
      && sameBind(merged.add_note[1], { key: 'm' })) {
    merged.add_note = structuredClone(defaults.add_note);
    inherited.add('add_note');
    actions.add('add_note');
  }
  const custom=Object.fromEntries(Object.entries(merged).filter(([action])=>!inherited.has(action)));
  for(const action of actions){
    if(!inherited.has(action) || !Array.isArray(merged[action]))continue;
    merged[action]=merged[action].filter(bind=>{
      if(!bind.key && !bind.code) return true;
      return !matchAction(custom,{
        key:bind.key||'',code:bind.code||( /^[a-z]$/.test(bind.key||'')?'Key'+bind.key.toUpperCase():undefined),
        ctrlKey:!!bind.ctrl,shiftKey:!!bind.shift,altKey:!!bind.alt,
      });
    });
  }
}

/** 存檔前清掉被刪成 null 的空位。原地修改並回傳同一個物件。 */
export function stripEmptyBinds(keymap) {
  for (const action of Object.keys(keymap)) {
    if (Array.isArray(keymap[action])) keymap[action] = keymap[action].filter(Boolean);
  }
  return keymap;
}

function decimalPlaces(value) {
  const text = String(value);
  if (/[eE]/.test(text)) {
    const [, fraction = '', exponent = '0'] = text.match(/^\d*\.?([0-9]*)[eE]([+-]?\d+)$/) || [];
    return Math.max(0, fraction.length - Number(exponent || 0));
  }
  return (text.split('.')[1] || '').length;
}

export function nextWheelNumberValue(input, { deltaY, shiftKey = false } = {}) {
  if (!input || !Number.isFinite(Number(deltaY)) || Number(deltaY) === 0) return null;
  const declaredStep = Number(input.step);
  const baseStep = Number.isFinite(declaredStep) && declaredStep > 0 ? declaredStep : 1;
  const step = baseStep * (shiftKey ? 10 : 1);
  const min = input.min !== '' && Number.isFinite(Number(input.min)) ? Number(input.min) : -Infinity;
  const max = input.max !== '' && Number.isFinite(Number(input.max)) ? Number(input.max) : Infinity;
  const current = Number.isFinite(Number(input.value)) ? Number(input.value) : 0;
  const direction = Number(deltaY) < 0 ? 1 : -1;
  const precision = Math.min(10, decimalPlaces(input.step || baseStep));
  const next = Math.max(min, Math.min(max, current + direction * step));
  return Number(next.toFixed(precision));
}

export function bindNumberInputWheel(root = (typeof document !== 'undefined' ? document : null)) {
  if (!root?.addEventListener) return () => {};
  const onWheel = e => {
    const input = e.target;
    if (!input || input.tagName !== 'INPUT' || (input.type !== 'number' && !input.classList?.contains?.('num-scrubber'))) return;
    if (input.matches(':disabled') || input.readOnly) return;
    const next = nextWheelNumberValue(input, e);
    if (next == null) return;
    e.preventDefault();
    input.value = String(next);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  root.addEventListener('wheel', onWheel, { passive: false });
  return () => root.removeEventListener('wheel', onWheel);
}
