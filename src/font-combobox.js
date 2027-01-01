/* ==============================================================================
   SUB Tool — Master UI Contract Searchable Font Combobox ("src/font-combobox.js")
   ==============================================================================
   遵循 Master UI `combobox` + `listbox` 原生 HTML / ARIA 契約：
   - 狀態完全由原生與 ARIA 屬性驅動（`aria-expanded`、`aria-selected`、`aria-checked`、`hidden`、`disabled`）
   - 與隱藏的權威 `<select id="tsFont">` 雙向同步，完整保留匯入自訂字型（`listbox-action`，永不被篩除）與舊專案字型補項
   - 浮動清單自動偵測視窗上下邊界翻轉（flip-block），並通報 `mpv:sync` 讓 Windows mpv 原生子視窗讓位
============================================================================== */
import { $ } from './dom.js';
import { ensureFontLoaded } from './substyle.js';
import { escapeHTML } from './util.js';
import { emit } from './events.js';

const CUSTOM_FONT_VALUE = '__custom';

let _isOpen = false;
let _activeIndex = -1;
let _statusTimer = null;
let _visibleOptionEls = [];

function getElements() {
  return {
    select: $('tsFont'),
    root: $('tsFontCombobox'),
    input: $('tsFontInput'),
    toggle: $('tsFontToggle'),
    listbox: $('tsFontListbox'),
    status: $('tsFontStatus'),
  };
}

function selectedDisplayLabel(select) {
  if (!select) return '';
  const val = select.value;
  if (!val || val === CUSTOM_FONT_VALUE) {
    const firstFont = [...select.options].find(o => o.value !== CUSTOM_FONT_VALUE);
    return firstFont ? (firstFont.value || firstFont.textContent || '') : '';
  }
  const opt = [...select.options].find(o => (o.value || o.textContent) === val);
  return opt ? (opt.textContent || opt.value || val) : val;
}

function cssFontFamilyValue(fontName) {
  const safe = String(fontName || '').replace(/["\\]/g, '\\$&');
  return `"${safe}", "更紗黑體", "Noto Sans TC", sans-serif`;
}

function positionListbox() {
  const { root, listbox } = getElements();
  if (!root || !listbox || listbox.hidden) return;
  const anchor = root.getBoundingClientRect();
  if (anchor.width <= 0 && anchor.height <= 0) return;

  const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement.clientHeight || 800;
  const gap = 4;
  const margin = 8;
  const minWidth = Math.max(188, Math.round(anchor.width));
  const maxWidth = Math.min(280, Math.max(minWidth, vw - margin * 2));

  listbox.style.minWidth = `${minWidth}px`;
  listbox.style.maxWidth = `${maxWidth}px`;

  const spaceBelow = vh - anchor.bottom - gap - margin;
  const spaceAbove = anchor.top - gap - margin;
  const flipUp = spaceBelow < 210 && spaceAbove > spaceBelow;
  const maxH = Math.max(120, Math.min(280, flipUp ? spaceAbove : spaceBelow));
  listbox.style.maxHeight = `${Math.round(maxH)}px`;

  const measuredW = Math.max(minWidth, Math.min(maxWidth, listbox.offsetWidth || minWidth));
  let left = Math.round(anchor.left);
  if (left + measuredW > vw - margin) left = Math.max(margin, vw - margin - measuredW);
  if (left < margin) left = margin;

  listbox.style.left = `${left}px`;
  if (flipUp) {
    listbox.style.top = 'auto';
    listbox.style.bottom = `${Math.max(margin, Math.round(vh - anchor.top + gap))}px`;
  } else {
    listbox.style.bottom = 'auto';
    listbox.style.top = `${Math.round(anchor.bottom + gap)}px`;
  }
}

function setActiveIndex(nextIdx, { scroll = true } = {}) {
  const { input } = getElements();
  if (!_visibleOptionEls.length) {
    _activeIndex = -1;
    input?.removeAttribute('aria-activedescendant');
    return;
  }
  const len = _visibleOptionEls.length;
  const clamped = ((nextIdx % len) + len) % len;
  _activeIndex = clamped;
  _visibleOptionEls.forEach((el, idx) => {
    const active = idx === clamped;
    el.setAttribute('aria-selected', String(active));
    if (active) {
      if (input && el.id) input.setAttribute('aria-activedescendant', el.id);
      if (scroll) el.scrollIntoView?.({ block: 'nearest' });
    }
  });
}

function scheduleStatusAnnouncement(text) {
  const { status } = getElements();
  if (!status) return;
  clearTimeout(_statusTimer);
  _statusTimer = setTimeout(() => {
    if (status.isConnected) status.textContent = text;
  }, 140);
}

function renderListboxOptions(filterQuery = '') {
  const { select, listbox } = getElements();
  if (!select || !listbox) return;

  const currentVal = select.value;
  const query = String(filterQuery || '').trim().toLocaleLowerCase();
  const options = [...select.options];
  const fontOpts = options.filter(o => o.value !== CUSTOM_FONT_VALUE);
  const customOpt = options.find(o => o.value === CUSTOM_FONT_VALUE);

  let html = '';
  let matchCount = 0;

  fontOpts.forEach((opt, idx) => {
    const val = opt.value || opt.textContent || '';
    const label = opt.textContent || val;
    const matched = !query || label.toLocaleLowerCase().includes(query) || val.toLocaleLowerCase().includes(query);
    if (matched) {
      matchCount++;
      if (matchCount <= 16) void ensureFontLoaded(val);
    }
    const checked = val === currentVal;
    html += `<div class="listbox-option" role="option" id="tsFontOpt-${idx}" data-value="${escapeHTML(val)}"`
      + ` aria-selected="false" aria-checked="${checked}"${matched ? '' : ' hidden'}>`
      + `<span class="listbox-check" aria-hidden="true">${checked ? '✓' : ''}</span>`
      + `<span class="listbox-option-label" style="font-family:${escapeHTML(cssFontFamilyValue(val))}">${escapeHTML(label)}</span>`
      + `</div>`;
  });

  html += `<div class="listbox-empty"${matchCount === 0 ? '' : ' hidden'}>找不到符合「${escapeHTML(filterQuery.trim())}」的字型</div>`;

  if (customOpt) {
    const customLabel = (customOpt.textContent || '匯入自訂字型').replace(/\.{3}|…$/u, '');
    html += `<div class="listbox-option listbox-action" role="option" id="tsFontOpt-custom" data-value="${CUSTOM_FONT_VALUE}" aria-selected="false">`
      + `<span class="listbox-action-plus" aria-hidden="true">＋</span>`
      + `<span class="listbox-option-label">${escapeHTML(customLabel)}</span>`
      + `</div>`;
  }

  listbox.innerHTML = html;
  _visibleOptionEls = [...listbox.querySelectorAll('.listbox-option:not([hidden])')];

  // Master UI contract: when filtering, first match becomes active; if no match, listbox-action is active.
  let initialIdx = 0;
  if (!query) {
    const checkedIdx = _visibleOptionEls.findIndex(el => el.getAttribute('aria-checked') === 'true');
    if (checkedIdx >= 0) initialIdx = checkedIdx;
  }
  setActiveIndex(initialIdx, { scroll: true });

  if (query) {
    scheduleStatusAnnouncement(matchCount === 0 ? '找不到符合的字型，可按 Enter 匯入自訂字型' : `找到 ${matchCount} 種相符字型`);
  } else if ($('tsFontStatus')) {
    $('tsFontStatus').textContent = '';
  }
}

export function closeFontCombobox({ restoreText = true } = {}) {
  const { select, input, listbox, status } = getElements();
  if (!_isOpen && listbox?.hidden !== false) {
    if (restoreText && input && select && document.activeElement !== input) {
      input.value = selectedDisplayLabel(select);
    }
    return;
  }
  _isOpen = false;
  _activeIndex = -1;
  _visibleOptionEls = [];
  clearTimeout(_statusTimer);
  if (status) status.textContent = '';
  if (listbox) listbox.hidden = true;
  if (input) {
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    if (restoreText) input.value = selectedDisplayLabel(select);
  }
  emit('mpv:sync');
}

export function openFontCombobox({ filter = '' } = {}) {
  const { select, input, listbox } = getElements();
  if (!select || !input || !listbox || select.disabled || input.disabled) return false;
  _isOpen = true;
  input.setAttribute('aria-expanded', 'true');
  listbox.hidden = false;
  renderListboxOptions(filter);
  positionListbox();
  emit('mpv:sync');
  return true;
}

function chooseOptionElement(optionEl) {
  const { select, root, input } = getElements();
  if (!optionEl || !select) return;
  const val = optionEl.dataset.value;
  if (!val) return;

  closeFontCombobox({ restoreText: false });

  if (val === CUSTOM_FONT_VALUE) {
    if (input) input.value = selectedDisplayLabel(select);
    select.value = CUSTOM_FONT_VALUE;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  if (![...select.options].some(o => o.value === val || o.textContent === val)) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = val;
    select.appendChild(o);
  }
  const changed = select.value !== val;
  const isMixed = Boolean(root?.classList?.contains('is-mixed') || select.classList?.contains('is-mixed'));
  select.value = val;
  if (input) input.value = selectedDisplayLabel(select);
  if (changed || isMixed) {
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

export function syncFontCombobox() {
  const { select, input, toggle } = getElements();
  if (!select || !input || !toggle) return;
  const isDisabled = !!select.disabled;
  input.disabled = isDisabled;
  toggle.disabled = isDisabled;
  if (isDisabled && _isOpen) {
    closeFontCombobox({ restoreText: true });
    return;
  }
  if (!_isOpen && document.activeElement !== input) {
    input.value = selectedDisplayLabel(select);
  } else if (_isOpen) {
    const curLabel = selectedDisplayLabel(select);
    const filter = input.value === curLabel ? '' : input.value;
    renderListboxOptions(filter);
    positionListbox();
  }
}

export function initFontCombobox() {
  const { select, root, input, toggle, listbox } = getElements();
  if (!select || !root || !input || !toggle || !listbox || root.dataset.comboboxBound === '1') return;
  root.dataset.comboboxBound = '1';

  syncFontCombobox();

  input.addEventListener('focus', () => {
    if (input.disabled) return;
    input.select();
  });

  input.addEventListener('click', () => {
    if (input.disabled) return;
    if (!_isOpen) openFontCombobox({ filter: '' });
  });

  input.addEventListener('input', () => {
    if (input.disabled) return;
    if (!_isOpen) openFontCombobox({ filter: input.value });
    else {
      renderListboxOptions(input.value);
      positionListbox();
      emit('mpv:sync');
    }
  });

  input.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      if (!_isOpen) openFontCombobox({ filter: '' });
      else setActiveIndex(_activeIndex + 1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (!_isOpen) {
        openFontCombobox({ filter: '' });
        if (_visibleOptionEls.length) setActiveIndex(_visibleOptionEls.length - 1);
      } else {
        setActiveIndex(_activeIndex - 1);
      }
      return;
    }
    if (e.key === 'Home' && _isOpen) {
      e.preventDefault();
      e.stopPropagation();
      setActiveIndex(0);
      return;
    }
    if (e.key === 'End' && _isOpen) {
      e.preventDefault();
      e.stopPropagation();
      if (_visibleOptionEls.length) setActiveIndex(_visibleOptionEls.length - 1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      if (_isOpen && _activeIndex >= 0 && _visibleOptionEls[_activeIndex]) {
        chooseOptionElement(_visibleOptionEls[_activeIndex]);
      } else {
        closeFontCombobox({ restoreText: true });
        input.blur();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (_isOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeFontCombobox({ restoreText: true });
        input.select();
      } else {
        e.preventDefault();
        e.stopPropagation();
        input.value = selectedDisplayLabel(select);
        input.blur();
      }
    }
  });

  toggle.addEventListener('mousedown', e => {
    // 維持 input 焦點，避免 blur 先關又馬上重開
    e.preventDefault();
  });
  toggle.addEventListener('click', e => {
    e.preventDefault();
    if (toggle.disabled) return;
    if (_isOpen) {
      closeFontCombobox({ restoreText: true });
    } else {
      input.focus({ preventScroll: true });
      input.select();
      openFontCombobox({ filter: '' });
    }
  });

  listbox.addEventListener('mousedown', e => {
    // 點擊選項時不觸發 input blur 提前收合
    e.preventDefault();
  });
  listbox.addEventListener('mousemove', e => {
    const opt = e.target.closest('.listbox-option');
    if (!opt) return;
    const idx = _visibleOptionEls.indexOf(opt);
    if (idx >= 0 && idx !== _activeIndex) setActiveIndex(idx, { scroll: false });
  });
  listbox.addEventListener('click', e => {
    const opt = e.target.closest('.listbox-option');
    if (opt) chooseOptionElement(opt);
  });

  input.addEventListener('blur', () => {
    // 若焦點移出 combobox 外部，收合清單並還原目前生效字型名稱
    setTimeout(() => {
      if (!root.contains(document.activeElement)) {
        closeFontCombobox({ restoreText: true });
      }
    }, 0);
  });

  document.addEventListener('pointerdown', e => {
    if (!_isOpen) return;
    if (!root.contains(e.target)) closeFontCombobox({ restoreText: true });
  }, true);

  window.addEventListener('resize', () => {
    if (_isOpen) {
      positionListbox();
      emit('mpv:sync');
    }
  });
  $('trackStyle')?.addEventListener('scroll', () => {
    if (_isOpen) {
      positionListbox();
      emit('mpv:sync');
    }
  }, { passive: true });
}
