/* ==============================================================================
   SUB Tool — UI 基本元件 (src/ui.js)
   ==============================================================================
   狀態列 / Toast / OSD / 對話框 / 面板開合 / 快取管理對話框
   ============================================================================== */
import { $, isTextEntry, setEnterDefault } from './dom.js';
import { State } from './state.js';
import { Media } from './media.js';
import { emit, on } from './events.js';
import { getNativePreviewRuntime } from './media-player-adapter.js';
import { secToEncore } from './time.js';
import { recordStatusError } from './status-error-report.js';
import { cancelConfirmation } from './confirmation-dialog.js';
import { showKeyFeedback } from './key-feedback.js';

/* 狀態列 / toast / modal */
export function renderProjectIdentity({name}={}) {
  const label=name||'未命名專案';
  document.title=label+' — SUB TOOL';
}

// 播放讀數與使用者的時碼草稿共用同一位置；背景更新不能移除正在輸入的節點。
export function renderCurrentTimecode(time) {
  const label = $('tcCur');
  if (!label || label.querySelector('input')) return;
  const text = secToEncore(time, State.fps, State.dropFrame);
  if (label.textContent !== text) label.textContent = text;
}

// X6：狀態點除顏色外提供文字等價（aria-label），供報讀器與非顏色辨識
const _DOT_LABEL = { ok: '就緒', err: '錯誤', busy: '處理中', '': '閒置' };
let _statusLocked = false;
let _mediaIntakeStatus = null;
let _processingTimer = null;
let _processingOwner = null;
function setStatus(msg, kind, force = false, detail = null) {
  if(kind==='err')recordStatusError(msg,detail);
  if (_statusLocked && !force) return;
  if (force === 'lock') _statusLocked = true;
  else if (force === 'unlock') _statusLocked = false;
  if (_mediaIntakeStatus && kind === 'err') showToast(msg);
  const msgEl=$('stMsg');
  if(msgEl){
    msgEl.textContent=msg;
    msgEl.title=detail||msg;
    msgEl.setAttribute('aria-label',detail||msg);
  }
  const dot=$('stDot');
  if(dot){
    dot.className='dot'+(kind?' '+kind:'');
    dot.setAttribute('aria-label',_DOT_LABEL[kind||'']??'');
  }
}

// 工作進度與一般操作有各自的顯示區，匯出的 lock 只管左側。
export function setMediaIntakeStatus(msg, kind = 'busy', detail = null, parts = null) {
  if(kind==='err'&&(_mediaIntakeStatus?.kind!==kind||_mediaIntakeStatus.msg!==msg||_mediaIntakeStatus.detail!==detail))
    recordStatusError(msg,detail);
  if(msg==null&&!_mediaIntakeStatus)return;
  _mediaIntakeStatus = msg == null ? null : {msg,kind,detail,parts};
  clearTimeout(_processingTimer);
  _processingOwner=null;
  renderMediaProcessing(msg,kind,detail,parts);
}

// Supplemental operations have no intake lease. A terminal notice expires back
// to the current clip's live Proxy state. An active intake always owns this slot.
export function setMediaProcessingStatus(msg,kind='busy',_force=false,detail=null){
  if(kind==='err')recordStatusError(msg,detail);
  if(_mediaIntakeStatus)return;
  clearTimeout(_processingTimer);
  _processingOwner=null;
  renderMediaProcessing(msg,kind,detail);
  if(msg==null)return;
  const message=$('stIntakeMsg');
  const clear=()=>{
    if(_processingOwner===clear&&message===$('stIntakeMsg'))setMediaProcessingStatus(null);
  };
  _processingOwner=clear;
  if(kind!=='busy')_processingTimer=setTimeout(clear,3500);
  return clear;
}

function renderMediaProcessing(msg,kind,detail,parts) {
  const proxy=$('stProxy');
  if(proxy) proxy.hidden=msg!=null;
  const msgEl = $('stIntakeMsg');
  if (msgEl) {
    msgEl.hidden=msg==null;
    msgEl.dataset.tone=kind||'';
    msgEl.classList.toggle('status-pair',Array.isArray(parts));
    if(Array.isArray(parts)){
      msgEl.replaceChildren(...parts.map((text,index)=>{
        const span=document.createElement('span');span.className=index===1?'status-pair-separator':'status-pair-item';span.textContent=text;return span;
      }));
    }else msgEl.textContent=msg||'';
    msgEl.title=detail||msg||'';
    msgEl.setAttribute('aria-label',msgEl.title);
  }
}

// 音訊平衡可與匯出、波形及 Proxy 同時進行，各工作保留自己的狀態與按鈕。
let effectNoticeTimer;
export function bindAudioEffectStatusView(refreshClips,refreshDialog) {
  on('media:audioEffectStatus', state => {
    renderAudioEffectStatus(state);
    refreshClips();
    refreshDialog();
  });
}
function renderAudioEffectStatus({active,result}) {
  const el = $('stAudioEffect');
  if (!el) return;
  clearTimeout(effectNoticeTimer);
  el.hidden = !active.length && !result;
  if (active.length) {
    const percent = job => Number.isFinite(job.pct) ? ' ' + Math.round(job.pct) + '%' : '';
    const first = active[0];
    el.textContent = '音訊平衡' + percent(first) + (active.length > 1 ? '（' + active.length + ' 項）' : '') + ' · ' + first.label;
    el.title = active.map(job => job.name + ' · ' + job.label + percent(job)).join('\n');
    el.dataset.tone = 'busy';
  } else if (result) {
    const text = {completed:'已套用', restored:'已還原原音', failed:'失敗'}[result.status];
    el.textContent = '音訊平衡 · ' + text;
    el.title = [result.name, text, result.detail].filter(Boolean).join(' · ');
    el.dataset.tone = result.status === 'failed' ? 'err' : 'ok';
    effectNoticeTimer = setTimeout(() => { el.hidden = true; }, 5000);
  } else {
    el.textContent = '';
    el.title = '';
  }
}

let toastT;
let _toastHovered = false;
let _toastDuration = 3500;
let _toastLastKey = '';
function _scheduleToastHide(t, delay) {
  clearTimeout(toastT);
  toastT = setTimeout(() => {
    if (_toastHovered) return;
    t.classList.remove('show', 'toast-bump', 'has-action');
    _toastLastKey = '';
    emit('mpv:sync');
  }, delay);
}
function showToast(msg, kindOrOptions) {
  const opts = (kindOrOptions && typeof kindOrOptions === 'object')
    ? kindOrOptions
    : { tone: typeof kindOrOptions === 'string' ? kindOrOptions : '' };
  const tone = typeof opts.tone === 'string' ? opts.tone : '';
  const action = opts.action && typeof opts.action.label === 'string' && typeof opts.action.onClick === 'function'
    ? opts.action
    : null;
  const duration = Number.isFinite(Number(opts.duration)) && Number(opts.duration) > 0
    ? Number(opts.duration)
    : (action ? 6000 : 3500);
  if (tone === 'error') recordStatusError(msg);
  const t = $('toast');
  if (!t) return;
  if (!t._toastHoverBound) {
    t._toastHoverBound = true;
    const pause = () => {
      if (!t.classList.contains('has-action')) return;
      _toastHovered = true;
      clearTimeout(toastT);
    };
    const resume = () => {
      if (!_toastHovered) return;
      _toastHovered = false;
      if (t.classList.contains('show')) _scheduleToastHide(t, Math.min(_toastDuration, 2200));
    };
    t.addEventListener('mouseenter', pause);
    t.addEventListener('mouseleave', resume);
    t.addEventListener('focusin', pause);
    t.addEventListener('focusout', e => {
      if (!t.contains(e.relatedTarget)) resume();
    });
  }
  const text = String(msg ?? '');
  const dedupeKey = `${tone}|${text}|${action?.label || ''}`;
  const isRepeat = t.classList.contains('show') && _toastLastKey === dedupeKey;
  _toastLastKey = dedupeKey;
  _toastDuration = duration;
  if (action) {
    t.classList.add('has-action');
    const msgSpan = document.createElement('span');
    msgSpan.className = 'toast-msg';
    msgSpan.textContent = text;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      _toastHovered = false;
      clearTimeout(toastT);
      t.classList.remove('show', 'toast-bump', 'has-action');
      _toastLastKey = '';
      emit('mpv:sync');
      action.onClick();
    });
    t.replaceChildren(msgSpan, btn);
  } else {
    _toastHovered = false;
    t.classList.remove('has-action');
    t.textContent = text;
  }
  if (tone) t.dataset.tone = tone;
  else delete t.dataset.tone;
  t.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  t.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
  t.classList.add('show');
  if (isRepeat) {
    t.classList.remove('toast-bump');
    void t.offsetWidth;
    t.classList.add('toast-bump');
  }
  emit('mpv:sync');
  if (!_toastHovered) _scheduleToastHide(t, duration);
}

let _osdT;
function showOsd(text) {
  const el = $('speedOsd');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(_osdT);
  _osdT = setTimeout(() => el.classList.remove('show'), 1000);
}

let _modalKeepVideo = false;
let _modalPrevFocus = null;
let _modalDismiss = null;
let _modalReplaced = null;
let _modalGeneration = 0;
let _modalCloseOnBackdrop = true;

function openModal(title, html, buttons, opts = {}) {
  emit('contextmenu:dismiss');
  cancelConfirmation();
  const replaced = _modalReplaced;
  const generation = ++_modalGeneration;
  const session = {
    isCurrent: () => generation === _modalGeneration,
    close: arg => { if (generation === _modalGeneration) closeModal(arg); },
  };
  _modalDismiss = typeof opts.onDismiss === 'function' ? opts.onDismiss : null;
  _modalReplaced = typeof opts.onReplaced === 'function' ? opts.onReplaced : null;
  // Replacement is opt-in: routing dialogs intentionally redraw the same draft.
  if (replaced) replaced();
  _modalCloseOnBackdrop = opts.closeOnBackdrop !== false;
  const titleEl = $('modalTitle');
  if (titleEl) {
    titleEl.textContent = title;
    titleEl.title = title;
  }
  const bodyEl = $('modalBody');
  if (bodyEl) bodyEl.innerHTML = html;
  const foot = $('modalFoot');
  const buttonDefs = buttons || [{ label: '關閉', primary: true, act: closeModal }];
  if (foot) {
    foot.innerHTML = '';
    buttonDefs.forEach(b => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = b.label;
      if (b.primary) btn.className = 'primary';
      if (b.danger) btn.className = (btn.className ? btn.className + ' ' : '') + 'danger';
      if (b.enterDefault) setEnterDefault(btn, true);
      if (b.id) btn.id = b.id;
      if (b.className) btn.className = (btn.className ? btn.className + ' ' : '') + b.className;
      if (b.hidden) {
        btn.hidden = true;
        btn.style.display = 'none';
      }
      if (b.style && typeof b.style === 'object') Object.assign(btn.style, b.style);
      btn.onclick = b.act;
      foot.appendChild(btn);
    });
  }
  const bg = $('modalBg');
  if (!bg) return session;
  const modalEl = bg.querySelector('.modal');
  if (modalEl) {
    modalEl.style.width = opts.width || '';
    modalEl.style.transform = '';
  }
  _modalKeepVideo = !!opts.keepVideo;
  bg.classList.toggle('dock-right', _modalKeepVideo || opts.dock === 'right');
  bg.classList.toggle('clear-bg', _modalKeepVideo);
  if (!bg.classList.contains('show')) {
    _modalPrevFocus = isTextEntry(document.activeElement) ? document.activeElement : null;
  }
  bg.classList.add('show');
  if (bodyEl) {
    bodyEl.scrollTop = 0;
    bodyEl.scrollLeft = 0;
  }
  modalEl?.focus({ preventScroll: true });
  if (Media.mpvMode) emit('mpv:sync');
  return session;
}

function closeModal(arg) {
  emit('contextmenu:dismiss');
  cancelConfirmation();
  const committed = !!(arg && arg.committed === true);
  const dismiss = _modalDismiss;
  const generation = ++_modalGeneration;
  _modalDismiss = null;
  _modalReplaced = null;
  _modalCloseOnBackdrop = true;
  const prev = _modalPrevFocus;
  _modalPrevFocus = null;
  const bg = $('modalBg');
  if (bg?.contains(document.activeElement)) document.activeElement.blur();
  if (bg) bg.classList.remove('show', 'dock-right', 'clear-bg');
  _modalKeepVideo = false;
  if (prev?.isConnected) {
    setTimeout(() => {
      const focused = document.activeElement;
      if (generation === _modalGeneration && prev.isConnected && isTextEntry(prev) && focused === document.body) {
        prev.focus({preventScroll:true});
      }
    }, 0);
  }
  if (Media.mpvMode) emit('mpv:sync');
  if (!committed && dismiss) {
    try { dismiss(); } catch (e) { console.warn('modal onDismiss:', e); }
  }
}

const modalBg = $('modalBg');
if (modalBg) {
  modalBg.addEventListener('mousedown', e => {
    if (e.target === $('modalBg') && !_modalKeepVideo && _modalCloseOnBackdrop) closeModal();
  });
}

function promptModal(title, label, defVal = '', { placeholder = '', okLabel = '確定' } = {}) {
  return new Promise(resolve => {
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    let done = false;
    const cancel = () => { if (!done) { done = true; resolve(null); } };
    const finish = v => { if (done) return; done = true; closeModal({ committed: true }); resolve(v); };
    openModal(title,
      `<label class="prompt-label" for="__promptInput">${esc(label)}</label>` +
      `<input class="prompt-input" type="text" id="__promptInput" value="${esc(defVal)}" placeholder="${esc(placeholder)}">`,
      [{ label: okLabel, primary: true, enterDefault: true, act: () => { const v = ($('__promptInput')?.value || '').trim(); finish(v || null); } },
       { label: '取消', act: () => finish(null) }], { onDismiss: cancel, onReplaced: cancel });
    const input = $('__promptInput');
    setTimeout(() => { if (!done && input?.isConnected) { input.focus(); input.select(); } }, 30);
  });
}

// Keep the whole overlay, including its close control, within reach after dragging or resizing.
function viewportOverlayPosition(rect, left, top) {
  const margin = 12;
  return {
    left: Math.max(margin, Math.min(left, window.innerWidth - rect.width - margin)),
    top: Math.max(margin, Math.min(top, window.innerHeight - rect.height - margin)),
  };
}

export function keepPanelInViewport(panel, left, top) {
  const rect = panel.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const position = viewportOverlayPosition(rect, left ?? rect.left, top ?? rect.top);
  if (position.left === rect.left && position.top === rect.top) return;
  Object.assign(panel.style, { right:'auto', bottom:'auto', left:position.left+'px', top:position.top+'px' });
}

// Search can stay open alongside one tool panel. Keep hit testing and keyboard focus on the same surface.
function raiseFloatingPanel(panel) {
  if (panel.classList.contains('panel-front')) return;
  document.querySelector('.panel-front')?.classList.remove('panel-front');
  panel.classList.add('panel-front');
}

export function bindOverlayDrag(panel, handle, place = keepPanelInViewport, { onDragOut = null } = {}) {
  let drag;
  if (panel.matches('.float-panel, .search-dialog')) {
    panel.addEventListener('focusin', () => raiseFloatingPanel(panel));
    panel.addEventListener('pointerdown', () => {
      raiseFloatingPanel(panel);
      if (!panel.contains(document.activeElement)) panel.focus({preventScroll:true});
    }, true);
  }
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button, input, select, textarea, a[href]')) return;
    const { left, top } = panel.getBoundingClientRect();
    drag = { pointerId:event.pointerId, x:event.clientX - left, y:event.clientY - top };
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.pointerId) return;
    if (typeof onDragOut === 'function') {
      const margin = 16;
      const out = event.clientX < -margin || event.clientX > window.innerWidth + margin
        || event.clientY < -margin || event.clientY > window.innerHeight + margin;
      if (out) {
        const snapshot = {
          screenX: event.screenX,
          screenY: event.screenY,
          offsetX: drag.x,
          offsetY: drag.y,
        };
        const pid = drag.pointerId;
        drag = null;
        try { if (handle.hasPointerCapture?.(pid)) handle.releasePointerCapture(pid); } catch (_) {}
        if (onDragOut(snapshot) !== false) return;
      }
    }
    place(panel, event.clientX - drag.x, event.clientY - drag.y);
    emit('mpv:sync');
  });
  handle.addEventListener('lostpointercapture', () => { drag = null; });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => {
    if (!panel.classList.contains('is-resizing')) place(panel);
    emit('mpv:sync');
  }).observe(panel);
}

const RESIZE_DIRECTIONS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

export function bindOverlayResize(panel, { minWidth = 340, minHeight = 200, storageKey = '' } = {}) {
  if (!panel || panel.dataset.resizeBound === '1') return;
  panel.dataset.resizeBound = '1';
  panel.classList.add('is-resizable');
  const margin = 12;
  const maxWidth = () => Math.max(minWidth, (window.innerWidth || 1280) - margin * 2);
  const maxHeight = () => Math.max(minHeight, (window.innerHeight || 800) - margin * 2);
  const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

  const saveSize = (width, height) => {
    if (!storageKey) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify({
        width: Math.round(width),
        height: Math.round(height),
      }));
    } catch (_) {}
  };

  if (storageKey) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
      const w = Number(saved?.width);
      const h = Number(saved?.height);
      if (Number.isFinite(w) && w >= minWidth && Number.isFinite(h) && h >= minHeight) {
        panel.dataset.userResized = '1';
        panel.style.width = clamp(w, minWidth, maxWidth()) + 'px';
        panel.style.height = clamp(h, minHeight, maxHeight()) + 'px';
      }
    } catch (_) {}
  }

  let active = null;
  const finish = commit => {
    if (!active) return;
    const { handle, pointerId, lastW, lastH } = active;
    active = null;
    panel.classList.remove('is-resizing');
    if (pointerId != null && handle.hasPointerCapture?.(pointerId)) {
      handle.releasePointerCapture(pointerId);
    }
    if (commit) saveSize(lastW, lastH);
    keepPanelInViewport(panel);
    emit('mpv:sync');
  };

  for (const dir of RESIZE_DIRECTIONS) {
    const handle = document.createElement('div');
    handle.className = `fp-resize-handle fp-resize-${dir}`;
    handle.dataset.dir = dir;
    handle.setAttribute('aria-hidden', 'true');
    if (dir === 'se') handle.title = '拖曳調整視窗大小（雙擊重設）';

    handle.addEventListener('pointerdown', event => {
      if ((event.button != null && event.button !== 0) || event.isPrimary === false) return;
      event.preventDefault();
      event.stopPropagation();
      raiseFloatingPanel(panel);
      const rect = panel.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return;
      panel.dataset.userResized = '1';
      panel.classList.add('is-resizing');
      Object.assign(panel.style, {
        right: 'auto',
        bottom: 'auto',
        left: rect.left + 'px',
        top: rect.top + 'px',
        width: rect.width + 'px',
        height: rect.height + 'px',
      });
      active = {
        dir,
        handle,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: rect.left,
        startTop: rect.top,
        startRight: rect.right,
        startBottom: rect.bottom,
        startW: rect.width,
        startH: rect.height,
        lastW: rect.width,
        lastH: rect.height,
      };
      handle.setPointerCapture?.(event.pointerId);
    });

    handle.addEventListener('pointermove', event => {
      if (!active || active.handle !== handle) return;
      if (event.pointerId != null && active.pointerId != null && event.pointerId !== active.pointerId) return;
      const dx = event.clientX - active.startX;
      const dy = event.clientY - active.startY;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;

      let nextLeft = active.startLeft;
      let nextTop = active.startTop;
      let nextW = active.startW;
      let nextH = active.startH;

      if (dir.includes('e')) {
        const capW = Math.max(minWidth, vw - margin - active.startLeft);
        nextW = clamp(active.startW + dx, minWidth, capW);
      } else if (dir.includes('w')) {
        const maxLeft = active.startRight - minWidth;
        nextLeft = clamp(active.startLeft + dx, margin, Math.max(margin, maxLeft));
        nextW = active.startRight - nextLeft;
      }

      if (dir.includes('s')) {
        const capH = Math.max(minHeight, vh - margin - active.startTop);
        nextH = clamp(active.startH + dy, minHeight, capH);
      } else if (dir.includes('n')) {
        const maxTop = active.startBottom - minHeight;
        nextTop = clamp(active.startTop + dy, margin, Math.max(margin, maxTop));
        nextH = active.startBottom - nextTop;
      }

      active.lastW = nextW;
      active.lastH = nextH;
      Object.assign(panel.style, {
        left: nextLeft + 'px',
        top: nextTop + 'px',
        width: nextW + 'px',
        height: nextH + 'px',
      });
      emit('mpv:sync');
    });

    handle.addEventListener('pointerup', event => {
      if (!active || active.handle !== handle) return;
      if (event.pointerId != null && active.pointerId != null && event.pointerId !== active.pointerId) return;
      finish(true);
    });
    handle.addEventListener('pointercancel', () => {
      if (active?.handle === handle) finish(false);
    });
    handle.addEventListener('lostpointercapture', () => {
      if (active?.handle === handle) finish(true);
    });

    if (dir === 'se') {
      handle.addEventListener('dblclick', event => {
        event.preventDefault();
        event.stopPropagation();
        delete panel.dataset.userResized;
        panel.style.width = '';
        panel.style.height = '';
        if (storageKey) {
          try { localStorage.removeItem(storageKey); } catch (_) {}
        }
        keepPanelInViewport(panel);
        emit('mpv:sync');
      });
    }

    panel.appendChild(handle);
  }
}

export function createViewportLayoutSync({
  videoWrap = null,
  timelineScroll = null,
  onVideoResize = () => {},
  onTimelineResize = () => {},
  onWindowResize = () => {},
  windowTarget = typeof window !== 'undefined' ? window : null,
  ResizeObserverCtor = typeof ResizeObserver === 'function' ? ResizeObserver : null,
  requestFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb => setTimeout(cb, 0)),
  cancelFrame = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout,
  settleMs = 80,
} = {}) {
  let rafId = null;
  let settleTimer = null;
  let needVideo = false;
  let needTimeline = false;

  const flush = ({ video = false, timeline = false } = {}) => {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
    const runTimeline = timeline || needTimeline;
    const runVideo = video || needVideo;
    needTimeline = false;
    needVideo = false;
    if (runTimeline) onTimelineResize();
    if (runVideo) onVideoResize();
  };

  const schedule = ({ video = false, timeline = false } = {}) => {
    if (video) needVideo = true;
    if (timeline) needTimeline = true;
    if (rafId !== null) return;
    rafId = requestFrame(() => {
      rafId = null;
      const runTimeline = needTimeline;
      const runVideo = needVideo;
      needTimeline = false;
      needVideo = false;
      if (runTimeline) onTimelineResize();
      if (runVideo) onVideoResize();
    });
  };

  const observeSize = (el, onChange) => {
    if (!el || !ResizeObserverCtor) return null;
    let lastW = Math.round(el.clientWidth || 0);
    let lastH = Math.round(el.clientHeight || 0);
    const observer = new ResizeObserverCtor(entries => {
      const entry = entries[entries.length - 1];
      const w = Math.round(entry?.contentRect?.width ?? el.clientWidth ?? 0);
      const h = Math.round(entry?.contentRect?.height ?? el.clientHeight ?? 0);
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      onChange();
    });
    observer.observe(el);
    return observer;
  };

  const observers = [
    observeSize(videoWrap, () => schedule({ video: true })),
    observeSize(timelineScroll, () => schedule({ timeline: true })),
  ].filter(Boolean);

  const handleWindowResize = () => {
    onWindowResize();
    schedule({ video: true, timeline: true });
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => flush({ video: true, timeline: true }), settleMs);
  };
  windowTarget?.addEventListener?.('resize', handleWindowResize);

  const dispose = () => {
    if (rafId !== null) { cancelFrame(rafId); rafId = null; }
    clearTimeout(settleTimer);
    settleTimer = null;
    windowTarget?.removeEventListener?.('resize', handleWindowResize);
    observers.forEach(obs => obs.disconnect());
  };

  return { schedule, flush, dispose };
}

function moveModalInViewport(modal, left, top) {
  const rect = modal.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const position = viewportOverlayPosition(rect, left ?? rect.left, top ?? rect.top);
  if (position.left === rect.left && position.top === rect.top) return;
  modal.style.transform = `translate(${position.left - modal.offsetLeft}px, ${position.top - modal.offsetTop}px)`;
}
const modal = modalBg?.querySelector('.modal');
const titleBar = modal?.querySelector('.mhead') || $('modalTitle');
if (titleBar && modal) {
  bindOverlayDrag(modal, titleBar, moveModalInViewport);
  window.addEventListener('resize', () => {
    if (modal.style.transform && modalBg.classList.contains('show')) moveModalInViewport(modal);
  });
}

function setMpvWindowVisible(v) {
  getNativePreviewRuntime().setNativeVisible(!!v).catch(() => {});
}

function closeMenus(keepFor) {
  let changed = false;
  document.querySelectorAll('.menu.open').forEach(m => {
    if (keepFor && m.contains(keepFor)) return;
    m.classList.remove('open');
    changed = true;
  });
  if (changed) emit('mpv:sync');
  return changed;
}

function openMenu(m) {
  if (!m) return;
  closeMenus();
  m.classList.add('open');
  emit('mpv:sync');
}

function syncMenuOverlay() {
  emit('mpv:sync');
}

function _ensurePanelInRightArea(panel) {
  if (!Media.mpvMode || !getNativePreviewRuntime().isAvailable) return;
  const vr = $('videoWrap')?.getBoundingClientRect();
  if (!vr) return;
  const pr = panel.getBoundingClientRect();
  if (pr.left < vr.right + 4) {
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.left = (vr.right + 8) + 'px';
    panel.style.top = Math.max(50, Math.min(pr.top, window.innerHeight - 120)) + 'px';
  }
}

const panelOrigins = new WeakMap();
const panelOpenTokens = new WeakMap();
function syncPanelTriggers(panel, open) {
  document.querySelectorAll(`[aria-controls="${panel.id}"]`).forEach(button => {
    button.setAttribute('aria-expanded', String(open));
    button.classList.toggle('sub-active', open);
  });
  if (panel.id === 'checkPanel') $('checkPanelBtn')?.classList.toggle('sub-active', open);
}

export function openSearchPanel() {
  const panel = $('searchDialog');
  if (!panel) return;
  if (panel.style.display === 'none' && isTextEntry(document.activeElement)) {
    panelOrigins.set(panel, document.activeElement);
  }
  panel.style.display = 'flex';
  syncPanelTriggers(panel, true);
  raiseFloatingPanel(panel);
  keepPanelInViewport(panel);
  emit('render:searchCount');
  const input = $('searchInput');
  input?.focus({preventScroll:true});
  if (input?.value) input.select?.();
  emit('mpv:sync');
}

export function closePanel(id, { restoreFocus = true } = {}) {
  const panel = $(id);
  if (!panel) return;
  const hadFocus = panel.contains(document.activeElement);
  panel.classList.remove('show', 'panel-front');
  if (id === 'searchDialog') panel.style.display = 'none';
  panelOpenTokens.delete(panel);
  syncPanelTriggers(panel, false);
  const origin = panelOrigins.get(panel);
  panelOrigins.delete(panel);
  if (hadFocus) {
    document.activeElement.blur();
    if (restoreFocus) {
      const search = $('searchDialog');
      const exposed = document.querySelector('.float-panel.show') || (search?.style.display === 'flex' ? search : null);
      const originPanel = origin?.closest('.float-panel, .search-dialog');
      if (origin?.isConnected && isTextEntry(origin) && (exposed ? exposed.contains(origin) : !originPanel)) {
        origin.focus({preventScroll:true});
      } else {
        exposed?.focus({preventScroll:true});
      }
    }
  }
  emit('mpv:sync');
}

function togglePanel(id) {
  const p = $(id);
  if (!p) return;
  const willShow = !p.classList.contains('show');
  const focused = document.activeElement;
  const origin = panelOrigins.get(focused?.closest?.('.float-panel')) || (isTextEntry(focused) ? focused : null);
  document.querySelectorAll('.float-panel.show').forEach(x => closePanel(x.id, {restoreFocus:!willShow}));
  if (willShow) {
    const token = {};
    panelOrigins.set(p, origin);
    panelOpenTokens.set(p, token);
    p.classList.add('show');
    raiseFloatingPanel(p);
    syncPanelTriggers(p, true);
    p.tabIndex = -1;
    emit('panel:shown', { id });
    emit('mpv:sync');
    setTimeout(() => {
      if (panelOpenTokens.get(p) !== token || !p.classList.contains('show')) return;
      _ensurePanelInRightArea(p);
      keepPanelInViewport(p);
      if (p.classList.contains('panel-front') && !$('modalBg')?.classList.contains('show') && !$('settingsModal')) {
        // 面板不是表單對話框，不預選歸零、刪除或篩選欄位。
        // Space 控制播放，Esc 關閉面板。
        p.focus({preventScroll:true});
      }
      emit('mpv:sync');
    }, 0);
  } else {
    emit('mpv:sync');
  }
}

function _fmtBytes(n) {
  n = +n || 0;
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i];
}

// A closed dialog relinquishes its UI, not the cleanup already sent to main.
// Reopening the same source observes that work instead of submitting it again.
const cacheClearOperations=new Map();

async function openCacheDialog() {
  const DESK = window.subtool;
  if (!DESK || !DESK.cacheInfo) { showToast('快取管理僅在桌面版可用'); return; }
  const displayedSource=State.mediaPath||null;
  const ownsSource=()=> (State.mediaPath||null)===displayedSource;
  const running=cacheClearOperations.get(displayedSource);
  const loading = openModal('轉檔快取', '<p class="cache-loading" role="status">正在讀取快取保存紀錄…</p>', [{ label: '關閉', primary: true, act: closeModal }]);
  
  let info;
  try {
    info = running ? running.info : displayedSource ? await DESK.cacheInfo(displayedSource) : null;
  } catch (e) {
    info = { unavailable: true };
  }
  
  if (!loading.isCurrent()) return;
  if(!ownsSource()){loading.close();showToast('目前影片已變更，請重新開啟快取管理');return;}
  
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const locations=info?.source?.path===displayedSource?(info.source.locations||[]).filter(location=>location.kind==='sidecar'||location.kind==='waveform-recovery'):[];
  const nasNote=info?.source?.path===displayedSource&&info.source.nas?'<p class="cache-note">已辨識 NAS 共享素材，其他工作站可共用同資料夾快取。</p>':'';
  const canRevealSource = Boolean(displayedSource && typeof DESK.showSourceInFolder === 'function');
  const sourceHeadHtml = canRevealSource
    ? `<div class="dlg-row" style="justify-content:space-between;align-items:center;gap:8px"><h3 style="margin:0">目前素材</h3><button type="button" id="cacheRevealSourceBtn" style="min-height:24px;padding:2px 8px;font-size:11.5px">在檔案總管中顯示</button></div>`
    : '<h3>目前素材</h3>';
  const sourceSummary=!displayedSource?'<section class="cache-source-summary"><h3>目前素材</h3><p class="cache-note">請先開啟素材，再查看或清除快取。</p></section>':`<section class="cache-source-summary">${sourceHeadHtml}<p class="cache-path">${esc(displayedSource)}</p>`+nasNote+
    (!info?.source||info.source.path!==displayedSource||info.source.unavailable?'<p class="cache-unavailable">無法確認目前素材的快取紀錄，請檢查來源權限後重新整理。</p>':locations.length?locations.map(location=>{
      const wave=location.waveform||{};
      const progress=Number.isSafeInteger(wave.completedSamples)&&Number.isSafeInteger(wave.totalSamples)
        ?` ${ (wave.completedSamples/4000).toFixed(1)} / ${(wave.totalSamples/4000).toFixed(1)} 秒`:'';
      const waveText=wave.state==='complete'?'紀錄已完成':wave.state==='partial'?'部分保存紀錄'+progress:wave.state==='unknown'?'無法確認':'未找到完成紀錄';
      const localWave=location.kind==='waveform-recovery';
      return `<div class="cache-source-location"><h4>${localWave?'本機波形快取':'同資料夾快取'}</h4>`+
        `<p class="cache-path">${esc(location.directory)}</p><dl class="cache-records"><dt>${wave.hasSourceChannels?'混音波形':'波形'}</dt><dd>${esc(waveText)}</dd>`+
        (Number.isSafeInteger(wave.bytes)?`<dt>波形檔大小</dt><dd>${_fmtBytes(wave.bytes)}</dd>`:'')+
        (wave.hasSourceChannels?'<dt>原音聲道波形</dt><dd>有保存紀錄</dd>':'')+
        (localWave?'':`<dt>Proxy</dt><dd>${location.proxy?'已有完整紀錄':'未找到完整紀錄'}</dd><dt>聲道</dt><dd>${Number(location.channels)||0} 條</dd>`)+
        (location.audioEffects?'<dt>預聽與人聲分析</dt><dd>有快取目錄</dd>':'')+'</dl></div>';
    }).join(''):info.source.incomplete?'':'<p class="cache-note">尚未找到屬於目前素材的保存紀錄。</p>')+
    (info?.source?.path===displayedSource&&info.source.incomplete&&!info.source.unavailable?'<p class="cache-unavailable">部分快取位置目前無法確認，請稍後重新整理。</p>':'')+
    '<p class="cache-note">僅顯示保存紀錄與大小，使用前重新驗證來源。</p></section>';
  const clearScope='目前素材的 Proxy、聲道、波形與音訊分析快取';
  const html =
    `<div class="cache-dialog-content">` +
    sourceSummary+
    '<p id="cacheActionStatus" role="status" hidden></p>'+
    '<p id="cacheActionError" class="cache-unavailable" role="alert" hidden></p>'+
    `</div>`;
  const observeClear=async(session,work,buttonId,confirmation=false)=>{
    const button=document.getElementById(buttonId),status=document.getElementById('cacheActionStatus'),error=document.getElementById('cacheActionError');
    button.disabled=true;button.textContent='清除中…';
    status.textContent='清除中…可關閉此視窗，清除工作會繼續。';status.hidden=false;error.hidden=true;
    const outcome=await work.promise;
    if(!session.isCurrent()||!ownsSource())return;
    const r=outcome.result;
    const message=outcome.error?'清除快取失敗：'+(outcome.error.message||String(outcome.error))+'。請重試。'
      :r?.reason==='busy'?'快取仍在處理或使用中，請完成或停止後再清除'
      :r?.incomplete===true?`已處理部分快取，釋放 ${_fmtBytes(r.bytes)}；部分項目仍在使用或無法確認，已保留`
      :r?.incomplete===false?`已清除快取，釋放 ${_fmtBytes(r.bytes)}`
      :`已處理快取，釋放 ${_fmtBytes(r?.bytes)}`;
    const failed=!!outcome.error||r?.reason==='busy';
    status.hidden=failed;error.hidden=!failed;(failed?error:status).textContent=message;
    const complete=!outcome.error&&r?.incomplete===false;
    if(complete&&!confirmation){
      const summary=document.querySelector('.cache-source-summary');
      if(summary)summary.innerHTML=`<h3>目前素材</h3><p class="cache-path">${esc(displayedSource)}</p><p class="cache-note">快取已清除，重新整理可查看最新保存紀錄。</p>`;
    }
    button.disabled=confirmation&&complete;
    button.textContent=confirmation?(complete?'已完成':'確定清除'):'清除快取';
    showToast(message);
  };
  const buttons = [
    { label: '清除快取', id:'cacheClear', className:'del-btn', act: () => {
        if (!session.isCurrent()||!displayedSource||cacheClearOperations.has(displayedSource)) return;
        // 清除資格屬於使用者看到的母素材，不能在確認後才讀取新專案的路徑。
        if(!ownsSource()){session.close();showToast('目前影片已變更，請重新開啟快取管理並確認');return;}
        let clearing = false;
        const sourceLabel = `<p class="cache-path">${esc(displayedSource)}</p>`;
        const confirmation = openModal('清除快取？', `<div class="cache-dialog-content"><p>將清除${clearScope}。</p>` + sourceLabel + '<p class="cache-note">NAS 共享素材清除後，其他工作站亦需重新轉檔。</p><p id="cacheActionStatus" role="status" hidden></p><p id="cacheActionError" class="cache-unavailable" role="alert" hidden></p></div>', [
          { label: '關閉', act: ()=>confirmation.close() },
          { label: '確定清除', primary: true, danger: true, id:'cacheClearConfirm', act: async () => {
            if (!confirmation.isCurrent() || clearing || cacheClearOperations.has(displayedSource)) return;
            if (!ownsSource()) {
              confirmation.close();
              showToast('目前影片已變更，請重新開啟快取管理並確認');
              return;
            }
            clearing = true;
            const work={info};cacheClearOperations.set(displayedSource,work);
            work.promise=(async()=>{
              try{return {result:await DESK.cacheClearAll(displayedSource)};}
              catch(error){return {error};}
              finally{if(cacheClearOperations.get(displayedSource)===work)cacheClearOperations.delete(displayedSource);}
            })();
            try{await observeClear(confirmation,work,'cacheClearConfirm',true);}
            finally{clearing=false;}
            },
          },
        ]);
      },
    },
    { label: '重新整理', id:'cacheRefresh', act: openCacheDialog },
    { label: '關閉', primary: true, act: closeModal },
  ];
  const session = openModal('轉檔快取', html, buttons, {width:'600px'});
  document.getElementById('cacheClear').disabled=!displayedSource;
  document.getElementById('cacheRevealSourceBtn')?.addEventListener('click', () => {
    if (displayedSource) void DESK.showSourceInFolder?.(displayedSource);
  });
  if(running)void observeClear(session,running,'cacheClear');
}

export function renderQueueMonitorIndicator(button, snapshot = {}) {
  if (!button?.classList) return false;
  const rawCount = Number(snapshot?.liveCount);
  const liveCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  const running = liveCount > 0;
  const status = running ? `${liveCount} 份正在轉檔` : '目前沒有正在轉檔';

  button.classList.toggle('queue-running', running);
  button.setAttribute('aria-label', `監控匯出佇列，${status}；快捷鍵 .`);
  button.title = `監控匯出佇列（${status}，快捷鍵 .）`;
  return running;
}

export function renderAsrIndicator(button, session = null) {
  if (!button?.classList) return false;
  const status = session?.progress?.status;
  const running = !!(
    session &&
    status !== 'completed' &&
    status !== 'failed' &&
    status !== 'cancelled'
  );
  const reviewable = !!(session && (status === 'completed' || status === 'failed'));
  const visible = running || reviewable;

  button.classList.toggle('asr-running', running);
  button.style.display = visible ? '' : 'none';

  if (!visible) {
    button.removeAttribute('aria-label');
    button.removeAttribute('title');
    return false;
  }

  const rawPercent = session.progress?.percent;
  const isIndeterminate = session.progress?.indeterminate || !Number.isFinite(rawPercent);
  const percentText = isIndeterminate ? '推論中' : `${Math.max(0, Math.min(100, Math.round(rawPercent)))}%`;
  const taskLabel = session.taskMode === 'align' ? '文本匹配' : '語音辨識';

  const labelEl = button.querySelector('#asrMonitorLbl') || button.querySelector('.lbl');
  const stateText = status === 'completed' ? (session.result?.review ? '待複核' : '完成') : (status === 'failed' ? '失敗' : percentText);
  if (labelEl) {
    labelEl.textContent = `🎙 ${taskLabel} ${stateText}`;
  }

  const detail = session.statusText || session.progress?.message || '';
  const tooltip = reviewable
    ? `${taskLabel}${stateText}${detail ? `（${detail}）` : ''}— 點擊查看結果`
    : `${taskLabel}進行中（${percentText}${detail ? ` · ${detail}` : ''}）— 點擊查看進度視窗`;
  button.title = tooltip;
  button.setAttribute('aria-label', tooltip);

  return true;
}

export function bindScreenTextIndicator(button, initialSession, subscribe) {
  if (!button) return;
  const label = button.querySelector('.lbl');
  let previous = null;
  function update(session) {
    const before = previous;
    previous = session;
    const status = session?.status;
    const running = status === 'running' || status === 'cancelling';
    const reviewable = status === 'partial' || status === 'review' || status === 'completed' || status === 'failed';
    button.classList.toggle('ocr-running', running);
    button.style.display = running || reviewable ? '' : 'none';
    if (!running && !reviewable) return;

    const percent = Number.isFinite(session.progress)
      ? Math.round(Math.max(0, Math.min(1, session.progress)) * 100) + '%'
      : '辨識中';
    const state = { running:percent, cancelling:'取消中', partial:'待加入', review:'待複核', completed:'完成', failed:'失敗' }[status];
    label.textContent = '畫面文字 ' + state;
    const action = reviewable ? '查看辨識結果' : '查看辨識進度';
    button.title = ['畫面文字辨識', session.clipName, state, session.message, action].filter(Boolean).join(' · ');
    button.setAttribute('aria-label', button.title);

    if (reviewable && !session.dialogOpen && before?.id === session.id && before.status !== status) {
      if (status === 'failed') showToast('畫面文字辨識失敗：' + session.message, 'error');
      else showToast(session.message);
    }
  }
  update(initialSession);
  return subscribe(update);
}

export {
  setStatus,
  showToast,
  showOsd,
  showKeyFeedback,
  openModal,
  closeModal,
  promptModal,
  closeMenus,
  openMenu,
  syncMenuOverlay,
  setMpvWindowVisible,
  togglePanel,
  _ensurePanelInRightArea,
  openCacheDialog,
};
