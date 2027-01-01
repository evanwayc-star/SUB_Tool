/* ==============================================================================
   SUB Tool — Master UI Contract Searchable Style Preset Combobox ("src/preset-combobox.js")
   ==============================================================================
   遵循 Master UI `combobox` + `listbox` 原生 HTML / ARIA 契約：
   - 與隱藏的權威 `<select id="tsPresetSel">` 雙向同步，保留既有套用與 History 紀錄管線
   - 支援輸入關鍵字即時篩選常用樣式名稱與資料夾群組
   - 每個選項提供即時雙層色票（字色／框線色／底框色）與字級標示，一眼辨識視覺差異
   - 浮動清單自動偵測視窗上下邊界翻轉（flip-block），並通報 `mpv:sync` 讓 Windows mpv 原生子視窗讓位
============================================================================== */
import { $ } from './dom.js';
import { State } from './state.js';
import { STYLE_DEFAULTS, effStyle, getAllPresets, presetIdentity, styleMatchesPreset } from './substyle.js';
import { escapeHTML } from './util.js';
import { emit } from './events.js';

let _isOpen = false;
let _activeIndex = -1;
let _statusTimer = null;
let _visibleOptionEls = [];

function getElements() {
  return {
    select: $('tsPresetSel'),
    root: $('tsPresetCombobox'),
    input: $('tsPresetInput'),
    toggle: $('tsPresetToggle'),
    listbox: $('tsPresetListbox'),
    status: $('tsPresetStatus'),
  };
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
  const minWidth = Math.max(216, Math.round(anchor.width));
  const maxWidth = Math.min(310, Math.max(minWidth, vw - margin * 2));

  listbox.style.minWidth = `${minWidth}px`;
  listbox.style.maxWidth = `${maxWidth}px`;

  const spaceBelow = vh - anchor.bottom - gap - margin;
  const spaceAbove = anchor.top - gap - margin;
  const flipUp = spaceBelow < 220 && spaceAbove > spaceBelow;
  const maxH = Math.max(120, Math.min(290, flipUp ? spaceAbove : spaceBelow));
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

function sanitizeHexColor(raw, fallback) {
  const val = String(raw || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(val) ? val : fallback;
}

function buildSwatchMarkup(preset) {
  const st = { ...STYLE_DEFAULTS, ...(preset?.style || {}) };
  const fg = sanitizeHexColor(st.color, '#ffffff');
  const outline = Number(st.outline) > 0 ? sanitizeHexColor(st.outlineColor, '#000000') : '';
  const hasBg = Boolean(st.bgBox);
  const bg = hasBg ? sanitizeHexColor(st.bgColor, '#000000') : 'rgba(255,255,255,0.06)';
  const outlineShadow = outline
    ? `text-shadow:-1px -1px 0 ${outline},1px -1px 0 ${outline},-1px 1px 0 ${outline},1px 1px 0 ${outline};`
    : '';
  const borderColor = hasBg ? bg : (outline || 'rgba(255,255,255,0.2)');
  const weight = st.bold ? '700' : '500';
  const fontStyle = st.italic ? 'italic' : 'normal';
  const size = Number(st.fontSize) || STYLE_DEFAULTS.fontSize;
  return `<span class="preset-swatch" aria-hidden="true" style="color:${fg};background:${bg};border-color:${borderColor};font-weight:${weight};font-style:${fontStyle};${outlineShadow}">Aa</span>`
    + `<span class="preset-meta-size" aria-hidden="true">${escapeHTML(String(size))}</span>`;
}

function renderListboxOptions(filterQuery = '') {
  const { select, listbox } = getElements();
  if (!select || !listbox) return;

  const query = String(filterQuery || '').trim().toLocaleLowerCase();
  const presets = getAllPresets();
  const orphans = [];
  const groups = new Map();

  for (const preset of presets) {
    const val = presetIdentity(preset);
    const name = String(preset.name || val);
    const group = preset.builtin ? '' : String(preset.group || '');
    const matched = !query
      || name.toLocaleLowerCase().includes(query)
      || group.toLocaleLowerCase().includes(query);
    if (!matched) continue;
    const entry = { preset, val, name, group };
    if (group) {
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(entry);
    } else {
      orphans.push(entry);
    }
  }

  let html = '';
  let optIdx = 0;
  const selectedIds = Array.isArray(State.selectedIds) && State.selectedIds.length
    ? State.selectedIds
    : (State.selectedId ? [State.selectedId] : []);
  const trackIdx = State.listTrack || 0;
  const selectedCues = selectedIds.length
    ? (State.cues || []).filter(c => (c.track || 0) === trackIdx && selectedIds.includes(c.id))
    : [];
  const activeCue = selectedCues[0] || (State.selectedId ? State.cues?.find(c => c.id === State.selectedId) : null);
  const activeTrack = State.tracks?.[activeCue ? (activeCue.track || 0) : trackIdx] || null;
  const effectivePeerStyles = selectedCues.length > 1 && activeTrack
    ? selectedCues.map(c => effStyle(c, activeTrack))
    : ((activeCue || activeTrack) ? [effStyle(activeCue, activeTrack)] : []);

  const renderEntry = entry => {
    const id = `tsPresetOpt-${optIdx++}`;
    const isVertical = Boolean(entry.preset?.style?.vertical ?? entry.preset?.vertical);
    const isCurrent = Boolean(
      effectivePeerStyles.length > 0
      && effectivePeerStyles.every(st => styleMatchesPreset(st, entry.preset)),
    );
    return `<div class="listbox-option preset-listbox-option" role="option" id="${id}" data-value="${escapeHTML(entry.val)}" aria-selected="false" aria-checked="${isCurrent}">`
      + `<span class="listbox-check" aria-hidden="true">${isCurrent ? '✓' : ''}</span>`
      + buildSwatchMarkup(entry.preset)
      + `<span class="listbox-option-label">${escapeHTML(entry.name)}</span>`
      + (isVertical ? `<span class="preset-meta-tag" aria-hidden="true">直</span>` : '')
      + `</div>`;
  };

  for (const entry of orphans) html += renderEntry(entry);
  for (const [groupName, entries] of groups) {
    html += `<div class="listbox-group-label" role="presentation">📁 ${escapeHTML(groupName)}</div>`;
    for (const entry of entries) html += renderEntry(entry);
  }

  const matchCount = optIdx;
  html += `<div class="listbox-empty"${matchCount === 0 ? '' : ' hidden'}>${
    query ? `找不到符合「${escapeHTML(filterQuery.trim())}」的常用樣式` : '尚無常用樣式'
  }</div>`;

  listbox.innerHTML = html;
  _visibleOptionEls = [...listbox.querySelectorAll('.listbox-option:not([hidden])')];

  if (_visibleOptionEls.length) {
    let initialIdx = 0;
    if (!query) {
      const checkedIdx = _visibleOptionEls.findIndex(el => el.getAttribute('aria-checked') === 'true');
      if (checkedIdx >= 0) initialIdx = checkedIdx;
    }
    setActiveIndex(initialIdx, { scroll: true });
  } else {
    setActiveIndex(-1, { scroll: false });
  }

  if (query) {
    scheduleStatusAnnouncement(matchCount === 0 ? '找不到相符的常用樣式' : `找到 ${matchCount} 組常用樣式`);
  } else if ($('tsPresetStatus')) {
    $('tsPresetStatus').textContent = '';
  }
}

export function closePresetCombobox({ clearInput = true } = {}) {
  const { input, listbox, status } = getElements();
  if (!_isOpen && listbox?.hidden !== false) {
    if (clearInput && input && document.activeElement !== input) input.value = '';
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
    if (clearInput) input.value = '';
  }
  emit('mpv:sync');
}

export function openPresetCombobox({ filter = '' } = {}) {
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
  const { select, input } = getElements();
  if (!optionEl || !select) return;
  const val = optionEl.dataset.value;
  if (!val) return;

  closePresetCombobox({ clearInput: true });
  if (input) input.value = '';

  if (![...select.options].some(o => o.value === val)) {
    const o = document.createElement('option');
    o.value = val;
    o.textContent = val;
    select.appendChild(o);
  }
  select.value = val;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

export function syncPresetCombobox() {
  const { select, input, toggle } = getElements();
  if (!select || !input || !toggle) return;
  const isDisabled = !!select.disabled;
  input.disabled = isDisabled;
  toggle.disabled = isDisabled;
  if (isDisabled && _isOpen) {
    closePresetCombobox({ clearInput: true });
    return;
  }
  if (!_isOpen && document.activeElement !== input) {
    input.value = '';
  } else if (_isOpen) {
    renderListboxOptions(input.value);
    positionListbox();
  }
}

export function initPresetCombobox() {
  const { select, root, input, toggle, listbox } = getElements();
  if (!select || !root || !input || !toggle || !listbox || root.dataset.comboboxBound === '1') return;
  root.dataset.comboboxBound = '1';

  syncPresetCombobox();

  input.addEventListener('click', () => {
    if (input.disabled) return;
    if (!_isOpen) openPresetCombobox({ filter: input.value });
  });

  input.addEventListener('input', () => {
    if (input.disabled) return;
    if (!_isOpen) openPresetCombobox({ filter: input.value });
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
      if (!_isOpen) openPresetCombobox({ filter: input.value });
      else setActiveIndex(_activeIndex + 1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (!_isOpen) {
        openPresetCombobox({ filter: input.value });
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
        closePresetCombobox({ clearInput: true });
        input.blur();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (_isOpen) {
        e.preventDefault();
        e.stopPropagation();
        closePresetCombobox({ clearInput: true });
      } else {
        e.preventDefault();
        e.stopPropagation();
        input.value = '';
        input.blur();
      }
    }
  });

  toggle.addEventListener('mousedown', e => {
    e.preventDefault();
  });
  toggle.addEventListener('click', e => {
    e.preventDefault();
    if (toggle.disabled) return;
    if (_isOpen) {
      closePresetCombobox({ clearInput: true });
    } else {
      input.focus({ preventScroll: true });
      openPresetCombobox({ filter: '' });
    }
  });

  listbox.addEventListener('mousedown', e => {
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
    setTimeout(() => {
      if (!root.contains(document.activeElement)) {
        closePresetCombobox({ clearInput: true });
      }
    }, 0);
  });

  document.addEventListener('pointerdown', e => {
    if (!_isOpen) return;
    if (!root.contains(e.target)) closePresetCombobox({ clearInput: true });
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
