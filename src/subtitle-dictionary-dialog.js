import { $ } from './dom.js';
import { emit } from './events.js';
import { State, IS_DESKTOP, DESK, saveConfig } from './state.js';
import { openModal, showToast } from './ui.js';
import { downloadBytes, pickFile, readFile, decodeText, encodeUTF16LE } from './util.js';
import { DEFAULT_SUBTITLE_DICTIONARY, createSubtitleDictionaryMatcher } from './subtitle-text-check.js';

const STORAGE_KEY = 'subtool_subtitle_check_dictionary';
let dictionary;
let matcher;
let syncedConfigRef;

function validDictionaryShape(candidate) {
  return Boolean(
    candidate
    && typeof candidate === 'object'
    && Array.isArray(candidate.entries)
    && candidate.entries.every(entry => typeof entry === 'string')
    && typeof candidate.includeUnsupported === 'boolean'
  );
}

function parseEntriesText(raw) {
  return [...new Set(String(raw ?? '').replace(/\r\n?/g, '\n').split('\n').filter(Boolean))];
}

function readDictionary() {
  if (validDictionaryShape(State.subtitleDictionary)) {
    syncedConfigRef = State.subtitleDictionary;
    return State.subtitleDictionary;
  }
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (validDictionaryShape(saved)) return saved;
  } catch { /* An unavailable store leaves the built-in dictionary usable. */ }
  return DEFAULT_SUBTITLE_DICTIONARY;
}

export function getSubtitleDictionaryMatcher() {
  if (validDictionaryShape(State.subtitleDictionary) && State.subtitleDictionary !== syncedConfigRef) {
    syncedConfigRef = State.subtitleDictionary;
    dictionary = State.subtitleDictionary;
    matcher = createSubtitleDictionaryMatcher(dictionary);
  }
  dictionary ??= readDictionary();
  matcher ??= createSubtitleDictionaryMatcher(dictionary);
  return matcher;
}

export function openSubtitleDictionaryDialog() {
  dictionary = readDictionary();
  const session = openModal('編輯字庫', `
    <div class="subtitle-dictionary-editor">
      <div class="dlg-row dictionary-head-row" style="justify-content:space-between">
        <label class="dlg-label" for="cpDictionaryEntries">字詞清單</label>
        <span id="cpDictionaryCount" class="dictionary-count-badge" role="status">共 0 詞</span>
      </div>
      <div class="dictionary-search-row">
        <input id="cpDictionarySearch" type="search" placeholder="搜尋字詞…" aria-label="搜尋字庫字詞" autocomplete="off">
        <span id="cpDictionarySearchStatus" class="dictionary-search-status" role="status"></span>
      </div>
      <textarea id="cpDictionaryEntries" placeholder="每行一詞" spellcheck="false"></textarea>
      <label class="dictionary-options"><input id="cpDictionaryOther" type="checkbox">
        <span>檢查外文與特殊字元（假名、韓文、俄文、零寬空白）</span>
      </label>
      <div class="dictionary-tools">
        <button id="cpDictionaryImport" type="button">匯入</button>
        <button id="cpDictionaryExport" type="button">匯出</button>
        <span class="spacer"></span>
        <button id="cpDictionaryClear" type="button">清空字庫</button>
        <button id="cpDictionaryRestore" type="button">還原預設</button>
      </div>
      <p id="cpDictionaryError" role="alert" hidden></p>
    </div>`, [
    { label: '取消', act: () => session.close() },
    { label: '儲存字庫', primary: true, enterDefault: true, act: save },
  ]);
  const entries = $('cpDictionaryEntries');
  const other = $('cpDictionaryOther');
  const error = $('cpDictionaryError');
  const countEl = $('cpDictionaryCount');
  const searchInput = $('cpDictionarySearch');
  const searchStatus = $('cpDictionarySearchStatus');

  function updateSearch() {
    if (!searchInput || !searchStatus) return;
    const q = searchInput.value.trim();
    if (!q) {
      searchStatus.textContent = '';
      return;
    }
    const list = parseEntriesText(entries.value);
    const lower = q.toLowerCase();
    const hits = list.filter(item => item.toLowerCase().includes(lower));
    searchStatus.textContent = hits.length ? `${hits.length} 筆符合` : '無符合';
    if (hits.length) {
      const raw = entries.value;
      const idx = raw.toLowerCase().indexOf(lower);
      if (idx >= 0 && document.activeElement === searchInput) {
        const linesBefore = raw.slice(0, idx).split('\n').length - 1;
        const lineHeight = 18;
        entries.scrollTop = Math.max(0, linesBefore * lineHeight - 36);
      }
    }
  }

  function updateCount() {
    if (countEl) {
      const count = parseEntriesText(entries.value).length;
      countEl.textContent = `共 ${count} 詞`;
    }
    updateSearch();
  }

  function showDraft(value) {
    entries.value = value.entries.join('\n');
    entries.setSelectionRange(0, 0);
    entries.scrollTop = 0;
    other.checked = value.includeUnsupported;
    error.hidden = true;
    updateCount();
  }

  entries.addEventListener('input', updateCount);
  searchInput?.addEventListener('input', updateSearch);
  searchInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && searchInput.value.trim()) {
      e.preventDefault();
      e.stopPropagation();
      const raw = entries.value;
      const lower = searchInput.value.trim().toLowerCase();
      const from = Math.max(0, (entries.selectionEnd || 0));
      let idx = raw.toLowerCase().indexOf(lower, from);
      if (idx < 0) idx = raw.toLowerCase().indexOf(lower, 0);
      if (idx >= 0) {
        entries.focus();
        entries.setSelectionRange(idx, idx + searchInput.value.trim().length);
      }
    }
  });

  async function save() {
    const next = { entries: parseEntriesText(entries.value), includeUnsupported: other.checked };
    const useDesktopStore = Boolean(IS_DESKTOP && typeof DESK?.configSave === 'function');
    if (useDesktopStore) {
      const prevConfigDict = State.subtitleDictionary;
      State.subtitleDictionary = next;
      const ok = await saveConfig();
      if (!session.isCurrent()) return;
      if (!ok) {
        State.subtitleDictionary = prevConfigDict;
        error.textContent = '無法儲存字庫。請確認設定檔寫入權限後重試。';
        error.hidden = false;
        return;
      }
      syncedConfigRef = next;
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* optional mirror */ }
    } else {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        error.textContent = '無法儲存字庫。請確認應用程式可使用本機儲存空間後重試。';
        error.hidden = false;
        return;
      }
      State.subtitleDictionary = next;
      syncedConfigRef = next;
    }
    dictionary = next;
    matcher = createSubtitleDictionaryMatcher(next);
    session.close({ committed: true });
    emit('render:checkPanel');
  }

  showDraft(dictionary);
  $('cpDictionaryClear').onclick = () => {
    showDraft({ entries: [], includeUnsupported: false });
    entries.focus();
  };
  $('cpDictionaryRestore').onclick = () => {
    showDraft(DEFAULT_SUBTITLE_DICTIONARY);
    entries.focus();
  };
  $('cpDictionaryExport').onclick = () => {
    const draft = { entries: parseEntriesText(entries.value), includeUnsupported: other.checked };
    const payload = JSON.stringify(draft, null, 2);
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
    downloadBytes(encodeUTF16LE(payload), `subtitle_dictionary_${stamp}.json`, 'application/json;charset=utf-16le');
    showToast(`已匯出字庫（${draft.entries.length} 詞）`);
  };
  $('cpDictionaryImport').onclick = async () => {
    const file = await pickFile('.json,.txt,text/plain,application/json');
    if (!file || !session.isCurrent()) return;
    try {
      const text = decodeText(await readFile(file));
      if (!session.isCurrent()) return;
      let importedEntries = [];
      let includeUnsupported = other.checked;
      const trimmed = text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          importedEntries = parsed.filter(x => typeof x === 'string' && x.length > 0);
        } else if (validDictionaryShape(parsed)) {
          importedEntries = parsed.entries.filter(Boolean);
          includeUnsupported = parsed.includeUnsupported;
        } else {
          throw new Error('JSON 格式不符');
        }
      } else {
        importedEntries = parseEntriesText(text);
      }
      const merged = [...new Set([...parseEntriesText(entries.value), ...importedEntries])];
      showDraft({ entries: merged, includeUnsupported });
      showToast(`已匯入字庫（目前共 ${merged.length} 詞，按「儲存字庫」生效）`);
    } catch (err) {
      if (!session.isCurrent()) return;
      error.textContent = '匯入失敗：' + (err?.message || '檔案格式無效');
      error.hidden = false;
    }
  };
}
