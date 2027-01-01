/* ==============================================================================
   SUB Tool — 最近開啟的專案（"src/recent-projects.js"）
   ==============================================================================

   工具列上「開啟專案」右邊那個選單。

   【清單不在這裡】
   路徑由【主程序】持有並持久化（`electron/main.js` 的 project:recentList /
   project:openRecent / project:pinRecent / project:pruneMissingRecent）。
   這一支只負責顯示，開啟或釘選時送出去的是**固定項目身分**，不是路徑。

   網頁版沒有這個功能（沒有可持久化的檔案路徑），按鈕整個隱藏。
============================================================================== */
import { $ } from './dom.js';
import { State, IS_DESKTOP, DESK } from './state.js';
import { on } from './events.js';
import { showToast, closeMenus, syncMenuOverlay } from './ui.js';
import { Project } from './project.js';

let _renderGeneration = 0;

/* 8月6日 · 11:05 am —— 與匯出佇列監控的「加入時間」同一種寫法。 */
function fmtWhen(ms) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return '';
  const d = new Date(t);
  const pad2 = n => String(n).padStart(2, '0');
  const h24 = d.getHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${d.getMonth() + 1}月${d.getDate()}日 · ${pad2(h12)}:${pad2(d.getMinutes())} ${h24 < 12 ? 'am' : 'pm'}`;
}

function formatDraftMeta(draft) {
  const parts = [];
  const timeText = fmtWhen(draft?.savedAt);
  if (timeText) parts.push(timeText);
  if (Number(draft?.cueCount) > 0) parts.push(`${draft.cueCount} 句字幕`);
  if (Number(draft?.clipCount) > 0) parts.push(`${draft.clipCount} 段素材`);
  if (Number(draft?.noteCount) > 0) parts.push(`${draft.noteCount} 則備註`);
  return parts.join(' · ') || '未存檔自動草稿';
}

function recoverableDrafts(rawDrafts) {
  if (!Array.isArray(rawDrafts) || !rawDrafts.length) return [];
  const activeId = Project.activeDraftId?.() || null;
  return rawDrafts.filter(d => d && typeof d.id === 'string' && d.id !== activeId);
}

async function openDraftById(draftId) {
  try {
    await Project.openDraft(draftId);
    await renderRecentMenu();
  } catch (err) {
    showToast(String(err?.message || err).replace(/^Error:\s*/, ''));
    await renderRecentMenu();
  }
}

function renderNoVideoDraftBanner(drafts) {
  const banner = $('noVideoDraftBanner');
  if (!banner) return;
  const workspaceEmpty = !State.mediaPath && !State.mediaName
    && !(Array.isArray(State.clips) && State.clips.length)
    && !(Array.isArray(State.cues) && State.cues.length)
    && !Project.identity?.()?.path;
  if (!workspaceEmpty || !drafts.length) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  const latest = drafts[0];
  banner.replaceChildren();
  const label = document.createElement('span');
  label.className = 'no-video-draft-text';
  const displayName = String(latest.name || latest.projectName || '未命名專案').replace(/\.subtool$/i, '');
  const metaParts = [];
  if (Number(latest.cueCount) > 0) metaParts.push(`${latest.cueCount} 句`);
  const whenText = fmtWhen(latest.savedAt);
  if (whenText) metaParts.push(whenText);
  label.textContent = `偵測到未存檔草稿「${displayName}」${metaParts.length ? `（${metaParts.join(' · ')}）` : ''}`;

  const actions = document.createElement('span');
  actions.className = 'no-video-draft-actions';

  const recoverBtn = document.createElement('button');
  recoverBtn.type = 'button';
  recoverBtn.className = 'draft-recover-btn';
  recoverBtn.textContent = '復原草稿';
  recoverBtn.addEventListener('click', () => { void openDraftById(latest.id); });

  const discardBtn = document.createElement('button');
  discardBtn.type = 'button';
  discardBtn.className = 'draft-discard-btn';
  discardBtn.textContent = '捨棄';
  discardBtn.title = '刪除此筆未存檔草稿';
  discardBtn.addEventListener('click', async () => {
    try { await DESK.removeProjectDraft?.(latest.id); } catch (_) {}
    await renderRecentMenu();
  });

  actions.append(recoverBtn, discardBtn);
  banner.append(label, actions);
  banner.hidden = false;
}

async function openByToken(token) {
  /* 與工具列的「開啟專案」同一道守衛：沒存檔就先問，不可以直接蓋掉。 */
  try {
    await Project.open(async () => {
      const input = await DESK.openRecentProject(token);
      if (!input) throw new Error('無法開啟專案，請確認檔案或儲存裝置後重試');
      return input;
    });
  } catch (err) {
    /* 目前的開啟失敗須告知使用者；過期讀取錯誤由 Project.open 攔下。
       清單仍保留項目，讓暫時離線的儲存裝置恢復後可重試。 */
    showToast(String(err?.message || err).replace(/^Error:\s*/, ''));
    await renderRecentMenu();
  }
}

export async function renderRecentMenu() {
  const generation = ++_renderGeneration;
  const box = $('recentItems');
  const canListDrafts = typeof DESK?.listProjectDrafts === 'function';
  if (!box && !$('noVideoDraftBanner')) return;
  let list = [];
  let rawDrafts = [];
  try {
    [list, rawDrafts] = await Promise.all([
      typeof DESK?.recentProjects === 'function' ? DESK.recentProjects() : Promise.resolve([]),
      canListDrafts ? DESK.listProjectDrafts() : Promise.resolve([]),
    ]);
  } catch (e) {
    list = [];
    rawDrafts = [];
  }
  const drafts = recoverableDrafts(rawDrafts);

  if (generation !== _renderGeneration) return;
  renderNoVideoDraftBanner(drafts);
  const recentBtn = $('recentBtn');
  if (recentBtn) {
    recentBtn.classList.toggle('has-recoverable-draft', drafts.length > 0);
  }
  if (!box || $('recentItems') !== box) return;
  const focusToken = box.contains(document.activeElement) ? document.activeElement.dataset.recentToken : null;
  box.replaceChildren();
  if (!list.length && !drafts.length) {
    const empty = document.createElement('div');
    empty.className = 'lbl';
    empty.textContent = '還沒有開啟過專案';
    box.appendChild(empty);
    syncMenuOverlay();
    return;
  }

  if (drafts.length) {
    const hdr = document.createElement('div');
    hdr.className = 'lbl recent-drafts-header';
    hdr.textContent = `未存檔自動草稿（${drafts.length}）`;
    box.appendChild(hdr);
    for (const draft of drafts) {
      const row = document.createElement('div');
      row.className = 'recent-item-row recent-draft-row';
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'recent-open-btn recent-draft-btn';
      b.tabIndex = -1;
      b.dataset.recentToken = `draft:${draft.id}`;
      b.style.cssText = 'display:block;text-align:left;line-height:1.3;';
      const cleanName = String(draft.name || draft.projectName || '未命名專案').replace(/\.subtool$/i, '');
      b.title = `復原未存檔草稿：${cleanName}`;
      const name = document.createElement('div');
      name.className = 'recent-item-name';
      name.textContent = `📝 ${cleanName}`;
      const meta = document.createElement('div');
      meta.className = 'recent-item-meta';
      meta.style.cssText = 'font-size:10px;color:var(--accent);';
      meta.textContent = formatDraftMeta(draft);
      b.append(name, meta);
      b.addEventListener('click', () => {
        closeMenus();
        void openDraftById(draft.id);
      });

      if (typeof DESK?.removeProjectDraft === 'function') {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'recent-pin-btn recent-draft-del-btn';
        delBtn.tabIndex = -1;
        delBtn.dataset.recentAction = 'remove-draft';
        delBtn.dataset.recentToken = `remove-draft:${draft.id}`;
        delBtn.setAttribute('aria-label', `捨棄草稿 ${cleanName}`);
        delBtn.title = '捨棄此筆未存檔草稿';
        delBtn.textContent = '✕';
        delBtn.addEventListener('click', async e => {
          e.stopPropagation();
          if ($('recentItems') !== box) return;
          ++_renderGeneration;
          try { await DESK.removeProjectDraft(draft.id); } catch (_) {}
          await renderRecentMenu();
        });
        row.append(b, delBtn);
        box.appendChild(row);
      } else {
        box.appendChild(b);
      }
    }
    if (list.length) {
      const draftSep = document.createElement('div');
      draftSep.className = 'msep';
      box.appendChild(draftSep);
    }
  }

  const canPin = typeof DESK?.pinRecentProject === 'function';
  const canPruneMissing = typeof DESK?.pruneMissingRecentProjects === 'function';

  for (const item of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'recent-open-btn';
    b.tabIndex = -1;
    b.dataset.recentToken = item.token;
    /* 無法找到時標灰但仍可點，儲存裝置恢復後可用相同項目重試。 */
    b.style.cssText = 'display:block;text-align:left;line-height:1.3;'
      + (item.missing ? 'opacity:.45;' : '');
    b.title = item.missing ? `找不到檔案，請確認儲存裝置後重試：${item.path}` : item.path;
    const name = document.createElement('div');
    name.className = 'recent-item-name';
    name.textContent = (item.pinned ? '📌 ' : '') + (item.missing ? '⚠ ' : '') + item.name;
    const when = document.createElement('div');
    when.className = 'recent-item-meta';
    when.style.cssText = 'font-size:10px;color:var(--text-faint);';
    const timeText = fmtWhen(item.at);
    when.textContent = item.missing
      ? (timeText ? `${timeText} · 找不到檔案` : '找不到檔案')
      : timeText;
    b.append(name, when);
    b.addEventListener('click', () => {
      closeMenus();
      void openByToken(item.token);
    });

    if (canPin) {
      const row = document.createElement('div');
      row.className = 'recent-item-row';
      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'recent-pin-btn';
      pinBtn.tabIndex = -1;
      pinBtn.dataset.recentAction = 'pin';
      pinBtn.dataset.recentToken = `pin:${item.token}`;
      pinBtn.setAttribute('aria-pressed', String(!!item.pinned));
      pinBtn.setAttribute('aria-label', item.pinned ? `取消釘選 ${item.name}` : `釘選 ${item.name}`);
      pinBtn.title = item.pinned ? '取消釘選' : '釘選常駐於清單頂端';
      pinBtn.textContent = '📌';
      pinBtn.addEventListener('click', async e => {
        e.stopPropagation();
        if ($('recentItems') !== box) return;
        ++_renderGeneration;
        try { await DESK.pinRecentProject(item.token, !item.pinned); } catch (_) {}
        await renderRecentMenu();
      });
      row.append(b, pinBtn);
      box.appendChild(row);
    } else {
      box.appendChild(b);
    }
  }

  const sep = document.createElement('div');
  sep.className = 'msep';
  box.appendChild(sep);

  if (canPruneMissing && list.some(item => item.missing && !item.pinned)) {
    const prune = document.createElement('button');
    prune.type = 'button';
    prune.tabIndex = -1;
    prune.dataset.recentAction = 'prune-missing';
    prune.dataset.recentToken = 'prune-missing';
    prune.textContent = '清除失效紀錄';
    prune.title = '移除目前已確認找不到檔案的未釘選失效專案紀錄';
    prune.addEventListener('click', async () => {
      if ($('recentItems') !== box) return;
      ++_renderGeneration;
      closeMenus();
      let res = null;
      try { res = await DESK.pruneMissingRecentProjects(); } catch (_) {}
      if (res?.removedCount > 0) showToast(`已清除 ${res.removedCount} 筆失效專案紀錄`);
      await renderRecentMenu();
    });
    box.appendChild(prune);
  }

  const hasPinned = canPin && list.some(item => item.pinned);
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.tabIndex = -1;
  clear.dataset.recentToken = 'clear';
  clear.textContent = hasPinned ? '清除未釘選清單' : '清除清單';
  if (hasPinned) clear.title = '清除一般最近開啟紀錄，保留已釘選（📌）的常駐專案';
  clear.addEventListener('click', async () => {
    if ($('recentItems') !== box) return;
    ++_renderGeneration;
    closeMenus();
    if (hasPinned) {
      for (const item of list) {
        if (!item.pinned) continue;
      }
      // 保留釘選項目：若後端 clearRecent 尚無參數則由釘選狀態保護，或清未釘選
      try { await DESK.clearRecentProjects({ keepPinned: true }); } catch (e) {}
    } else {
      try { await DESK.clearRecentProjects(); } catch (e) {}
    }
    await renderRecentMenu();
  });
  box.appendChild(clear);
  if(focusToken && box.closest('.menu.open')) {
    const buttons=[...box.querySelectorAll('button')];
    (buttons.find(button=>button.dataset.recentToken===focusToken)||buttons[0])?.focus();
  }
  /* 內容是非同步填進來的，選單高度到這一刻才確定；填完必須重算 mpv 讓位。 */
  syncMenuOverlay();
}

let _draftEventsBound = false;

export function initRecentProjects() {
  const menu = $('recentMenu');
  if (!menu) return;
  if (!IS_DESKTOP || typeof DESK?.recentProjects !== 'function') {
    menu.hidden = true;
    return;
  }
  $('recentBtn')?.addEventListener('click', () => { void renderRecentMenu(); });
  if (!_draftEventsBound) {
    _draftEventsBound = true;
    on('project:draftsChanged', () => { void renderRecentMenu(); });
  }
  void renderRecentMenu();
}
