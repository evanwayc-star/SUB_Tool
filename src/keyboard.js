/* ==============================================================================
   SUB Tool — 快捷鍵控制與防抖攔截模組 (Keyboard Layer)
   ==============================================================================
   
   【架構與職責總覽】
   本檔案 (keyboard.js) 是全站的鍵盤事件集散地。
   負責：快捷鍵映射 (Key Mapping)、打字輸入防抖 (Typing Debounce)、
   以及按鍵事件的分派。
   
   所有播放控制、JKL 穿梭定時器與時碼導航邏輯，均封裝在 transport-controller 模組中。
   ============================================================================== */
import { $, isTextEntry } from './dom.js';
import { State, IS_DESKTOP, setSelection, deselect, focusTrackKind } from './state.js';
import { visibleSubtitleTrackIndicesInTab } from './subtitle-groups.js';
import { Media } from './media.js';
import { selectCueSingle, deleteSelected, cancelSwapMode, refreshSelectionUI, filteredSubtitleCues, editSelectedCueText } from './subtitles.js';
import { sortCues, copyCues, pasteCues, shiftCueTimes } from './subtitle-model.js';
import { updatePlayhead, zoomFit, zoomFitVideo, setZoom, drawTimeline, alignTimelineToPlayhead } from './timeline-renderer.js';
import { deleteSelectedClip, clearClipSelection, closeClipGapLeft } from './clip-model.js';
import { Project } from './project.js';
import { History, recordHistory } from './history.js';
import { addNote } from './notes.js';
import { emit } from './events.js';
import { setStatus, openModal, closeModal, showToast } from './ui.js';
import { showKeyFeedback } from './key-feedback.js';
import { openProcessMonitorDialog } from './process-monitor-dialog.js';
import {
  bindFromWheelEvent,
  isReservedUiZoomEvent,
  matchAction,
  matchWheelAction,
  matchMouseAction,
  matchMidiAction,
} from './keybinding-engine.js';
import { createWheelDetentAccumulator, RotaryMidi } from './rotary-input.js';
import {
  jklClear,
  jklApply,
  jklReset,
  stopFrameShuttle,
  getJklSpeed,
  setJklSpeed,
  shuttleRewind,
  shuttlePause,
  shuttleForward,
  shuttleStep,
  toggleJogShuttleMode,
  jogShuttleTurn,
  togglePlayPause,
  stepFrame,
  resetPlaybackSpeed,
  setManualPlaybackSpeed,
  updateSpeedIndicator,
  nudge,
  seekHome,
  seekEnd,
  jumpToNote,
  jumpToSceneCut,
  jumpToFirstLastCue,
  jumpToAdjacentCue,
  jumpToPrevOfNextUntimedOrOverlappingCue,
  jumpToCueInMinusFrames,
  stepBoundary,
  stepMediaBoundary,
  setIn,
  setOut,
} from './transport-controller.js';

const _keysPressed = new Set();
const _wheelDetent = createWheelDetentAccumulator();
let _suppressedAuxButton = null;
const ACTION_CONTROL = 'button, a[href], summary, [role="button"], [role="menuitem"], input[type="button"], input[type="submit"], input[type="reset"]';
const NON_TEXT_CONTROL = ACTION_CONTROL + ', input[type="checkbox"], input[type="radio"], input[type="range"], input[type="color"]';
const SCROLLABLE_PANEL_SELECTOR = '#sublist, .float-panel, .track-style, .menu-dropdown, #ctxmenu';

function releaseControlFocus(control) {
  if (!control || isTextEntry(control)) return;
  const scope = control.closest?.('[role="dialog"], dialog, [data-enter-scope], .float-panel');
  if (scope?.hasAttribute('tabindex')) scope.focus({ preventScroll: true });
  else control.blur();
}

function consumeKey(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function activeModal() {
  return document.querySelector('dialog[data-top-dialog][open], dialog[data-confirmation-dialog][open]') ||
    document.getElementById('settingsModal') || document.querySelector('#modalBg.show');
}

function defaultButton(scope) {
  const candidates = [...scope.querySelectorAll('button[data-enter-default]')].filter(button => {
    if (button.matches(':disabled') || button.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"]')) return false;
    if (button.checkVisibility) return button.checkVisibility({visibilityProperty:true, opacityProperty:true});
    for (let el = button; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function exportBracketChord(e) {
  if (!['[',']'].includes(e.key) || !_keysPressed.has('[') || !_keysPressed.has(']')) return false;
  const { ctrlKey, metaKey, shiftKey, altKey } = e;
  const modifiers = { ctrlKey, metaKey, shiftKey, altKey };
  return matchAction(State.keymap, { ...modifiers, key:'[', code:'BracketLeft' }) === 'exp_in'
    && matchAction(State.keymap, { ...modifiers, key:']', code:'BracketRight' }) === 'exp_out';
}
function cycleSubtitleListTrack(dir = 1) {
  const sel = $('listTrackSel');
  let orderedIndices = [];
  if (sel && !sel.disabled && sel.options?.length) {
    orderedIndices = [...sel.options]
      .map(opt => (opt.value === '' ? -1 : Number(opt.value)))
      .filter(idx => Number.isInteger(idx) && idx >= 0 && idx < State.tracks.length);
  }
  if (!orderedIndices.length) {
    const activeTracks = State.trackCount > 0 ? State.tracks.slice(0, State.trackCount) : State.tracks;
    orderedIndices = visibleSubtitleTrackIndicesInTab(activeTracks, State.timelineLangTab);
  }
  if (orderedIndices.length <= 1) return false;
  const curPos = orderedIndices.indexOf(State.listTrack);
  const step = dir < 0 ? -1 : 1;
  const nextPos = curPos < 0 ? 0 : (curPos + step + orderedIndices.length) % orderedIndices.length;
  const nextTrack = orderedIndices[nextPos];
  if (nextTrack === State.listTrack) return false;
  focusTrackKind('sub', nextTrack);
  if (sel && [...sel.options].some(opt => opt.value === String(nextTrack))) {
    sel.value = String(nextTrack);
  }
  emit('subtitle:selectTrack', { trackIndex: nextTrack });
  return true;
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', event => {
    const {key, target} = event;
    if (!['Tab', 'Enter', ' ', 'Escape'].includes(key) || event.defaultPrevented) return;
    if (event.isComposing || event.keyCode === 229) {
      event.stopPropagation(); // Native IME handling continues without sending a command to the editor.
      return;
    }
    const modal = activeModal();
    const menu = document.querySelector('#ctxmenu.show');
    if (menu && (modal ? modal.id && menu.dataset.ownerId === modal.id : !menu.dataset.ownerId)) return;
    if (key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (target?.matches?.('#settingsModal .key-input')) return;
      if (target?.closest?.('#sublist .txt[contenteditable="true"], #sublist input.tc-edit')) return;
      consumeKey(event);
      if (!modal && !document.querySelector('.menu.open') && !isTextEntry(target)) {
        const action = matchAction(State.keymap, event);
        if (action) dispatchWorkspaceAction(action, event);
      }
      return;
    }
    if (key === 'Escape') {
      if (modal?.matches('dialog[data-top-dialog], dialog[data-confirmation-dialog]')) event.stopPropagation(); // native dialog cancel
      else if (!modal && target?.matches?.('select, ' + NON_TEXT_CONTROL)) releaseControlFocus(target);
      return;
    }
    if (key !== 'Enter' && key !== ' ') return;
    const inModal = modal?.contains(target?.nodeType ? target : null);
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    let scope = modal || target.closest?.('[data-enter-scope]');
    // A floating tool keeps workspace playback. Only a visible confirmation claims Enter.
    const panel = !scope && plain && key === 'Enter' && target.closest?.('.float-panel');
    const panelDefault = panel && defaultButton(panel);
    if (panelDefault) scope = panel;
    if (scope) {
      if (!modal || inModal) {
        if (target.matches?.('#settingsModal .key-input')) return;
        if (isTextEntry(target) && (key === ' ' || !plain || target.closest('textarea, [contenteditable]'))) return;
      }
      consumeKey(event);
      if (key === 'Enter' && plain && !event.repeat &&
          (!modal || inModal || target === document.body || target === window || target === document)) {
        (panelDefault || defaultButton(scope))?.click();
      }
      return;
    }
    if (isTextEntry(target)) return;
    if (key === 'Enter' && plain) {
      if (target?.matches?.('select, ' + NON_TEXT_CONTROL)) releaseControlFocus(target);
      consumeKey(event);
      return;
    }
    const control = target.closest?.(ACTION_CONTROL) || (target.matches?.('select, input') ? target : null);
    if (control) {
      // 唯讀備註欄位保留焦點（讓使用者按空白鍵預覽後仍可直接按 F2 編輯）；
      // 其他工作區非文字控制項一律釋放焦點，只執行一次工作區綁定。
      if (!control.matches?.('.nt-time, .nt-text')) releaseControlFocus(control);
      handleWorkspaceKey(event);
      consumeKey(event);
    }
  }, true);
  window.addEventListener('keyup', event => {
    if (event.key === ' ' && !event.isComposing && event.keyCode !== 229 &&
        event.target.closest?.(ACTION_CONTROL)) event.preventDefault();
  }, true);
  window.addEventListener('focusin', event => {
    if (event.target.matches?.('.menubar button')) event.target.blur();
  }, true);
  window.addEventListener('click', event => {
    if (event.detail <= 0) return;
    const control = event.target.closest?.(NON_TEXT_CONTROL);
    if (!control || control !== document.activeElement || isTextEntry(event.target)) return;
    releaseControlFocus(control);
  }, true);
  window.addEventListener('pointerup', () => {
    const ae = document.activeElement;
    if (ae?.matches?.(NON_TEXT_CONTROL)) {
      releaseControlFocus(ae);
    }
  }, true);
  window.addEventListener('blur', () => { _keysPressed.clear(); _wheelDetent.reset(); _suppressedAuxButton = null; });
  window.addEventListener('keyup', e => {
    _keysPressed.delete(e.key.toLowerCase());
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      stopFrameShuttle();
    }
  });

  window.addEventListener('keydown', handleWorkspaceKey);
  window.addEventListener('wheel', handleWorkspaceWheel, { capture: true, passive: false });
  window.addEventListener('mousedown', handleWorkspaceMouseButton, true);
  window.addEventListener('auxclick', e => {
    if (_suppressedAuxButton !== null && e.button === _suppressedAuxButton) {
      _suppressedAuxButton = null;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  RotaryMidi.onMidi(handleWorkspaceMidi);
  void RotaryMidi.init();
}

function handleWorkspaceWheel(e) {
  if (e.defaultPrevented) return;
  if (activeModal()) return;
  if (e.target?.matches?.('input, select, textarea') || isTextEntry(e.target)) return;
  if (e.target?.closest?.('.mx-fader-val')) return;

  const action = matchWheelAction(State.keymap, e);
  if (!action) return;

  const bind = bindFromWheelEvent(e);
  const isPlainVertical = !!bind && (bind.wheel === 'up' || bind.wheel === 'down') && !bind.ctrl && !bind.shift && !bind.alt;
  if (isPlainVertical && e.target?.closest?.(SCROLLABLE_PANEL_SELECTOR)) return;

  e.preventDefault();
  e.stopImmediatePropagation();
  const detent = _wheelDetent.consume(e);
  if (!detent) return;
  dispatchWorkspaceAction(action, { rotary: true });
}

function handleWorkspaceMouseButton(e) {
  if (e.button !== 1 && e.button !== 3 && e.button !== 4) return;
  if (e.defaultPrevented || activeModal()) return;
  if (e.target?.matches?.('input, select, textarea') || isTextEntry(e.target)) return;

  const action = matchMouseAction(State.keymap, e);
  if (!action) return;

  _suppressedAuxButton = e.button;
  e.preventDefault();
  e.stopImmediatePropagation();
  dispatchWorkspaceAction(action, { rotary: true });
}

function handleWorkspaceMidi(decoded) {
  if (!decoded?.midi || activeModal()) return;
  const active = document.activeElement;
  if (active && (isTextEntry(active) || active.tagName === 'TEXTAREA')) return;

  const action = matchMidiAction(State.keymap, decoded.midi);
  if (!action) return;
  dispatchWorkspaceAction(action, { rotary: decoded.kind === 'rotary' });
}

function handleWorkspaceKey(e) {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (isReservedUiZoomEvent(e)) return;
  _keysPressed.add(e.key.toLowerCase());
  const modal = activeModal();
  if (modal) {
    if (modal.id === 'modalBg' && e.key === 'Escape') closeModal();
    return;
  }
  if (IS_DESKTOP && e.key === 'Escape' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    void openProcessMonitorDialog({ openModal, closeModal, showToast });
    return;
  }
  if (isTextEntry(e.target) || e.target.tagName === 'TEXTAREA') return;
  const nonTextFocused = e.target.matches?.('select, ' + NON_TEXT_CONTROL) && !e.target.matches?.('.nt-time, .nt-text') ? e.target : null;
  // 影片段已選取：Del 刪除、Backspace 關閉前方空白、Esc 取消。
  // 上下鍵統一交給「媒體片段邊界」快捷鍵，讓已選取影片時也能跳到音訊片段邊界。
  if (State.selectedClipId != null) {
    const k = e.key;
    if (k === 'Backspace') { if (nonTextFocused) releaseControlFocus(nonTextFocused); e.preventDefault(); closeClipGapLeft({ shiftKey: e.shiftKey }); return; } // 移到前一段結尾／序列開頭（依連鎖移動設定，Shift 臨時反轉）
    if (k === 'Delete') { if (nonTextFocused) releaseControlFocus(nonTextFocused); e.preventDefault(); deleteSelectedClip(); return; }
    if (k === 'Escape') { if (nonTextFocused) releaseControlFocus(nonTextFocused); e.preventDefault(); clearClipSelection(); return; }
  }
  // 外部音訊素材與影片段同樣可直接刪除；選取狀態由 timeline 的音訊 block 維護。
  if (State.selectedAudioClipId != null) {
    const k = e.key;
    if (k === 'Delete' || k === 'Backspace') {
      if (nonTextFocused) releaseControlFocus(nonTextFocused);
      e.preventDefault();
      const id = State.selectedAudioClipId;
      if (Media.removeExternalAudio?.(id)) {
        deselect('audio', id);
        const status = $('stSel'); if (status) status.textContent = '';
        drawTimeline(); emit('render:videoSub');
      }
      return;
    }
    if (k === 'Escape') {
      if (nonTextFocused) releaseControlFocus(nonTextFocused);
      e.preventDefault(); deselect('audio');
      const status = $('stSel'); if (status) status.textContent = '';
      drawTimeline(); return;
    }
  }

  const action = matchAction(State.keymap, e);
  if (action === 'edit_selected_cue' && e.target?.closest?.('.nt-time, .nt-text')) {
    return;
  }
  if (!action) {
    // 舊測試或簡化 keymap 未設定 edit_selected_cue 欄位時保留 F2 預設後備
    if (!Object.hasOwn(State.keymap || {}, 'edit_selected_cue')
      && e.key === 'F2' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey
      && !e.target?.closest?.('.nt-time, .nt-text')
      && (State.selectedId || (State.selectedIds && State.selectedIds.length > 0))) {
      if (nonTextFocused) releaseControlFocus(nonTextFocused);
      if (!e.repeat && editSelectedCueText()) e.preventDefault();
      return;
    }
    // MacBook 與精簡鍵盤的主 delete 鍵會送出 Backspace；在已選取字幕且非文字輸入狀態下同步支援刪除。
    if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey
      && (State.selectedId || (State.selectedIds && State.selectedIds.length > 0))) {
      if (nonTextFocused) releaseControlFocus(nonTextFocused);
      if (dispatchWorkspaceAction('delete_selected', e)) e.preventDefault();
    }
    return;
  }

  if (nonTextFocused) releaseControlFocus(nonTextFocused);
  if (dispatchWorkspaceAction(action, e)) {
    e.preventDefault();
  }
}

function formatPressedKeyCap(ev) {
  if (!ev || ev.rotary || ev.repeat || typeof ev.key !== 'string') return '';
  const rawKey = ev.key;
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(rawKey)) return '';
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
  const parts = [];
  if (ev.ctrlKey || ev.metaKey) parts.push(isMac && ev.metaKey ? '⌘' : 'Ctrl');
  if (ev.altKey) parts.push(isMac ? '⌥' : 'Alt');
  const keyMap = {
    Tab: 'Tab',
    Delete: 'Del',
    Backspace: '⌫',
    Escape: 'Esc',
    Enter: 'Enter',
    ' ': 'Space',
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
  };
  let cap = keyMap[rawKey] || (rawKey.length === 1 ? rawKey.toUpperCase() : rawKey);
  if (typeof ev.code === 'string' && ev.code.startsWith('Numpad') && !keyMap[rawKey]) {
    cap = 'Num ' + ev.code.slice(6);
  }
  const showShift = ev.shiftKey && (rawKey.length > 1 || ev.ctrlKey || ev.metaKey || ev.altKey || /^[A-Za-z]$/.test(rawKey));
  if (showShift) parts.push('Shift');
  parts.push(cap);
  return parts.join('+');
}

function feedbackKey(ev, label, targetSelector = '') {
  const cap = formatPressedKeyCap(ev);
  if (!cap || !label) return;
  showKeyFeedback(cap, label, { targetSelector });
}

function dispatchWorkspaceAction(action, ev = {}) {
  const rotary = !!ev.rotary;
  switch (action) {
    case 'toggle_play_pause':
      if (!ev.repeat) togglePlayPause();
      return true;
    case 'rewind':
      shuttleRewind();
      return true;
    case 'pause':
      shuttlePause();
      return true;
    case 'forward':
      shuttleForward();
      return true;
    case 'jog_shuttle_back':
      jogShuttleTurn(-1);
      return true;
    case 'jog_shuttle_fwd':
      jogShuttleTurn(1);
      return true;
    case 'toggle_jog_shuttle':
      if (!ev.repeat) toggleJogShuttleMode();
      return true;
    case 'shuttle_step_down':
      shuttleStep(-1);
      return true;
    case 'shuttle_step_up':
      shuttleStep(1);
      return true;
    case 'zoom_out': setZoom(State.pxPerSec * 0.77); return true;
    case 'zoom_in': setZoom(State.pxPerSec * 1.3); return true;
    case 'zoom_fit':
      if (window._lastZoomMode === 'fit') { zoomFitVideo(); window._lastZoomMode = 'video'; }
      else { zoomFit(); window._lastZoomMode = 'fit'; }
      feedbackKey(ev, window._lastZoomMode === 'video' ? '縮放：全片' : '縮放：字幕範圍', '[data-act="zoom-fit"]');
      return true;
    case 'prev_cue_5f': jumpToCueInMinusFrames(-1, 5); return true;
    case 'next_cue_5f': jumpToCueInMinusFrames(1, 5); return true;
    case 'toggle_history': emit('action', 'history'); return true;
    case 'toggle_notes': emit('action', 'notes'); return true;
    case 'toggle_check_panel': emit('action', 'check-panel'); return true;
    case 'search': {
      const sd = document.getElementById('searchDialog');
      if (sd) emit('action', sd.style.display === 'none' || !sd.style.display ? 'search-open' : 'search-close');
      return true;
    }
    case 'toggle_sub_mode':
      emit('action', 'sub-mode');
      feedbackKey(ev, State.subMode ? '上字幕：開' : '上字幕：關', '#subModeBtn');
      return true;
    case 'toggle_safe_frame':
      if (!ev.repeat) emit('action', 'safe-frame');
      return true;
    case 'toggle_timecode_watermark':
      if (!ev.repeat) emit('action', 'timecode-watermark');
      return true;
    case 'screenshot': emit('action', 'screenshot'); return true;
    case 'screenshot_tc': emit('action', 'screenshot_tc'); return true;
    case 'playhead_ocr':
      if (!ev.repeat) emit('action', 'playhead-ocr');
      return true;
    case 'toggle_mixer': emit('action', 'mixer'); return true;
    case 'scroll_playhead':
      alignTimelineToPlayhead();
      feedbackKey(ev, '對齊播放點', '#scrollPlayheadBtn');
      return true;
    case 'export_video': emit('action', 'exp-video'); return true;
    case 'open_queue_monitor': emit('action', 'queue-monitor'); return true;
    case 'set_in':
      setIn();
      feedbackKey(ev, '字幕起點', '[data-act="set-in"]');
      return true;
    case 'set_out':
      setOut();
      feedbackKey(ev, '字幕終點', '[data-act="set-out"]');
      return true;
    case 'nudge_left_1f':
      stepFrame(-1, !!ev.repeat, { rotary });
      return true;
    case 'nudge_left_1s': nudge(-1); return true;
    case 'nudge_left_5s': nudge(-5); return true;
    case 'nudge_right_1f':
      stepFrame(1, !!ev.repeat, { rotary });
      return true;
    case 'nudge_right_1s': nudge(1); return true;
    case 'nudge_right_5s': nudge(5); return true;
    case 'prev_note': jumpToNote(-1); return true;
    case 'next_note': jumpToNote(1); return true;
    case 'prev_scene_cut': jumpToSceneCut(-1); return true;
    case 'next_scene_cut': jumpToSceneCut(1); return true;
    case 'seek_home': seekHome(); return true;
    case 'seek_end': seekEnd(); return true;
    case 'prev_frame': stepFrame(-1, false, { rotary }); return true;
    case 'next_frame': stepFrame(1, false, { rotary }); return true;
    case 'step_boundary_prev':
      if (Media.playing) Media.pause();
      if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
        stepMediaBoundary(-1);
      } else {
        stepBoundary(-1);
      }
      return true;
    case 'step_boundary_next':
      if (Media.playing) Media.pause();
      if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
        stepMediaBoundary(1);
      } else {
        stepBoundary(1);
      }
      return true;
    case 'first_cue': jumpToFirstLastCue(-1); return true;
    case 'last_cue': jumpToFirstLastCue(1); return true;
    case 'prev_cue': jumpToAdjacentCue(-1); return true;
    case 'next_cue': jumpToAdjacentCue(1); return true;
    case 'jump_prev_untimed_or_overlap':
      if (!ev.repeat && jumpToPrevOfNextUntimedOrOverlappingCue()) {
        feedbackKey(ev, '定位待補／重疊');
      }
      return true;
    case 'next_subtitle_track':
      if (!ev.repeat && cycleSubtitleListTrack(1)) {
        feedbackKey(ev, State.tracks?.[State.listTrack]?.name || `軌道 ${State.listTrack + 1}`, '#listTrackSel');
      }
      return true;
    case 'prev_subtitle_track':
      if (!ev.repeat && cycleSubtitleListTrack(-1)) {
        feedbackKey(ev, State.tracks?.[State.listTrack]?.name || `軌道 ${State.listTrack + 1}`, '#listTrackSel');
      }
      return true;
    case 'jump_cue_start':
      if (State.selectedId) {
        const c = State.cues.find(x => x.id === State.selectedId);
        if (c && c.timed !== false) { Media.seek(c.start); updatePlayhead(); emit('playhead:ensure'); emit('render:videoSub'); }
      }
      return true;
    case 'jump_cue_end':
      if (State.selectedId) {
        const c = State.cues.find(x => x.id === State.selectedId);
        if (c && c.timed !== false) { Media.seek(c.end); updatePlayhead(); emit('playhead:ensure'); emit('render:videoSub'); }
      }
      return true;
    case 'select_all': {
      if (State.tracks[State.listTrack]?.locked) return true;
      const tkCues = filteredSubtitleCues();
      if (tkCues.length) {
        setSelection({ kind: 'sub', ids: tkCues.map(c => c.id), primary: tkCues[0].id });
        refreshSelectionUI();
        feedbackKey(ev, `全選 ${tkCues.length} 句`);
      }
      return true;
    }
    case 'copy_style':
      emit('action', 'copy-style');
      if (State.selectedIds.length || State.selectedId) feedbackKey(ev, '拷貝樣式');
      return true;
    case 'paste_style':
      emit('action', 'paste-style');
      if (State.selectedIds.length || State.selectedId) feedbackKey(ev, '貼上樣式');
      return true;
    case 'save_project':
      Project.save();
      feedbackKey(ev, '儲存專案', '[data-act="save-project"]');
      return true;
    case 'save_as': Project.saveAs(); return true;
    case 'delete_selected':
      if (State.selectedIds.length || State.selectedId) {
        deleteSelected();
        feedbackKey(ev, '刪除字幕', '[data-act="del-cue"]');
        return true;
      }
      return false;
    case 'edit_selected_cue':
      if (!ev.repeat && (State.selectedIds.length || State.selectedId)) {
        return !!editSelectedCueText();
      }
      return false;
    case 'cancel': {
      cancelSwapMode();
      let handled = false;
      if (State.subMode) { emit('action', 'sub-mode'); jklReset(); handled = true; }
      if (State.selectedId || State.selectedIds.length) {
        deselect('sub');
        refreshSelectionUI();
        const stSel = document.getElementById('stSel');
        if (stSel) stSel.textContent = '';
        handled = true;
      }
      if (!handled) {
        const search = document.getElementById('searchDialog');
        if (search && search.style.display === 'flex') {
          emit('action', 'search-close');
          return true;
        }
        const frontPanel = document.querySelector('.float-panel.show.panel-front') || document.querySelector('.float-panel.show');
        if (frontPanel) {
          frontPanel.querySelector('.fp-close')?.click();
          return true;
        }
      }
      return handled;
    }
    case 'shift_timecode': {
      const ids = State.selectedIds.length ? State.selectedIds : [State.selectedId].filter(Boolean);
      if (!ids.length) return true;
      const jCues = ids.map(id => State.cues.find(c => c.id === id)).filter(c => c && c.timed !== false);
      if (!jCues.length) return true;
      const minStart = Math.min(...jCues.map(c => c.start));
      const jt = Media.displayTime(), delta = jt - minStart;
      if (!shiftCueTimes(jCues, delta)) return true;
      // v4.2.0 政策：位移不自動裁切/刪除被重疊的鄰居（與 subio.js applyTcShift 一致）
      sortCues(); emit('render:all'); drawTimeline();
      recordHistory('時間碼位移 P');
      setStatus(`P 位移 ${delta >= 0 ? '+' : ''}${delta.toFixed(3)}s（${jCues.length} 條）`, 'ok');
      feedbackKey(ev, `位移 ${jCues.length} 句`);
      return true;
    }
    case 'undo':
      History.undo();
      feedbackKey(ev, '復原', '[data-act="undo"]');
      return true;
    case 'redo':
      History.redo();
      feedbackKey(ev, '重做', '[data-act="redo"]');
      return true;
    case 'toggle_auto_select':
      emit('action', 'toggle-auto-select');
      feedbackKey(ev, State.autoSelect ? '自動選取' : '不自動選取', '#autoSelectToggleBtnStatus');
      return true;
    case 'toggle_overwrite':
      emit('action', 'toggle-overwrite');
      feedbackKey(ev, State.overwriteMode ? '可覆蓋' : '不覆蓋', '#overwriteToggleBtnStatus');
      return true;
    case 'toggle_overwrite_keep':
      emit('action', 'toggle-ow-keep');
      feedbackKey(ev, State.overwriteKeep ? '覆蓋：保留' : '覆蓋：刪除', '#overwriteKeepBtnStatus');
      return true;
    case 'exp_in': {
      const isClear = !!(ev.key && exportBracketChord(ev));
      emit('action', isClear ? 'exp-clear' : 'exp-in');
      feedbackKey(ev, isClear ? '清除輸出範圍' : '輸出起點', isClear ? '[data-act="exp-clear"]' : '[data-act="exp-in"]');
      return true;
    }
    case 'exp_out': {
      const isClear = !!(ev.key && exportBracketChord(ev));
      emit('action', isClear ? 'exp-clear' : 'exp-out');
      feedbackKey(ev, isClear ? '清除輸出範圍' : '輸出終點', isClear ? '[data-act="exp-clear"]' : '[data-act="exp-out"]');
      return true;
    }
    case 'exp_clear':
      emit('action', 'exp-clear');
      feedbackKey(ev, '清除輸出範圍', '[data-act="exp-clear"]');
      return true;
    case 'copy_cues':
      copyCues();
      if (State.selectedIds.length || State.selectedId) {
        feedbackKey(ev, `複製 ${State.selectedIds.length || 1} 句`);
      }
      return true;
    case 'paste_cues':
      pasteCues();
      feedbackKey(ev, '貼上字幕');
      return true;
    case 'select_current': {
      const t = Media.displayTime();
      const tk = State.listTrack || 0;
      const cx = State.cues.find(item => (item.track || 0) === tk && item.timed !== false && item.start <= t && item.end > t);
      if (cx) { selectCueSingle(cx.id, false); setStatus('已選取目前字幕', 'ok'); }
      else { setStatus('目前時間點沒有字幕', ''); }
      return true;
    }
    case 'add_note':
      addNote({ category: 'note' });
      feedbackKey(ev, '備註標記', '[data-act="add-note-general"]');
      return true;
    case 'add_note_card':
      addNote({ category: 'card' });
      feedbackKey(ev, '字卡標記', '[data-act="add-note-general"]');
      return true;
    case 'add_note_translate':
      addNote({ category: 'translate' });
      feedbackKey(ev, '翻譯標記', '[data-act="add-note-general"]');
      return true;
    case 'split_clip':
      if (State.selectedAudioClipId && typeof Media.splitExternalAudio === 'function') void Media.splitExternalAudio(State.selectedAudioClipId, Media.displayTime());
      else Media.splitClipAt(Media.displayTime());
      feedbackKey(ev, '切割片段', '[data-act="split-clip"]');
      return true;
    default:
      return false;
  }
}

export {
  activeModal,
  setIn,
  setOut,
  nudge,
  stepBoundary,
  stepMediaBoundary,
  jklReset,
  resetPlaybackSpeed,
  setManualPlaybackSpeed,
  dispatchWorkspaceAction,
};
