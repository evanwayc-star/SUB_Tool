/* ==============================================================================
   SUB Tool — 內部處理程序監看對話框 ("src/process-monitor-dialog.js")
   ==============================================================================
   以「程式名稱_處理項目」呈現 Electron 各子系統與外部原生工具（ffmpeg、mpv）之角色、
   PID、CPU 與記憶體用量。僅於對話框開啟期間每 2 秒輪詢，關閉即停止。
   ============================================================================== */
import { $ } from './dom.js';
import { DESK, IS_DESKTOP } from './state.js';

let activeSession = null;

function esc(value) {
  return String(value ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
}

export function formatProcessMemory(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

export function formatProcessCpu(cpuPercent, group) {
  if (Number.isFinite(cpuPercent) && cpuPercent >= 0) return `${cpuPercent.toFixed(1)}%`;
  return group === 'native' ? '執行中' : '—';
}

function renderProcessName(displayName) {
  const raw = String(displayName || '');
  const idx = raw.indexOf('_');
  if (idx <= 0) return `<span class="proc-name-base">${esc(raw)}</span>`;
  const base = raw.slice(0, idx);
  const role = raw.slice(idx);
  return `<span class="proc-name-base">${esc(base)}</span><span class="proc-name-role">${esc(role)}</span>`;
}

export function renderProcessMonitorRows(snapshot) {
  const list = Array.isArray(snapshot?.processes) ? snapshot.processes : [];
  if (!list.length) {
    return '<tr><td colspan="5" class="proc-empty">目前沒有可顯示的處理程序資訊。</td></tr>';
  }
  return list.map(item => {
    const rowClass = item.group === 'native' ? ' class="proc-row-native"' : '';
    return `<tr${rowClass}>` +
      `<th scope="row" class="proc-name-cell">${renderProcessName(item.displayName)}</th>` +
      `<td class="proc-num-cell">${Number.isInteger(item.pid) ? item.pid : '—'}</td>` +
      `<td class="proc-num-cell">${esc(formatProcessCpu(item.cpuPercent, item.group))}</td>` +
      `<td class="proc-num-cell">${esc(formatProcessMemory(item.memoryBytes))}</td>` +
      `<td class="proc-detail-cell" title="${esc(item.detail || '')}">${esc(item.detail || '')}</td>` +
      `</tr>`;
  }).join('');
}

export function isProcessMonitorOpen() {
  return Boolean(activeSession?.isCurrent?.());
}

export async function openProcessMonitorDialog({ openModal, closeModal, showToast }) {
  if (!IS_DESKTOP || typeof DESK?.processes !== 'function') {
    showToast?.('處理程序監看僅在桌面版提供');
    return;
  }
  if (activeSession?.isCurrent?.()) {
    closeModal?.();
    return;
  }

  let timer = null;
  let fetching = false;
  const stopPolling = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (activeSession === session) activeSession = null;
  };

  const html =
    `<div class="proc-monitor-dialog">` +
    `<p class="proc-monitor-note">Windows 工作管理員左側名稱固定顯示執行檔標頭；此處列出每個 PID 對應的「程式名稱_負責項目」與即時資源。</p>` +
    `<div tabindex="0" role="region" aria-labelledby="procTableCaption" class="proc-table-wrap" id="procTableWrap">` +
    `<table class="proc-table">` +
    `<caption id="procTableCaption" class="proc-table-caption">正在讀取處理程序資訊…</caption>` +
    `<thead><tr>` +
    `<th scope="col">名稱_處理項目</th>` +
    `<th scope="col" class="proc-col-num">PID</th>` +
    `<th scope="col" class="proc-col-num">CPU</th>` +
    `<th scope="col" class="proc-col-num">記憶體</th>` +
    `<th scope="col">目前工作與說明</th>` +
    `</tr></thead>` +
    `<tbody id="procTableBody">` +
    `<tr><td colspan="5" class="proc-empty">讀取中…</td></tr>` +
    `</tbody>` +
    `</table>` +
    `</div>` +
    `</div>`;

  const refresh = async () => {
    if (fetching || !session.isCurrent()) return;
    fetching = true;
    try {
      const data = await DESK.processes();
      if (!session.isCurrent()) return;
      const caption = $('procTableCaption');
      const tbody = $('procTableBody');
      if (caption) {
        const count = Number.isInteger(data?.count) ? data.count : 0;
        caption.textContent = `共 ${count} 個處理程序 · 總記憶體 ${formatProcessMemory(data?.totalMemoryBytes)} · 每 2 秒自動更新`;
      }
      if (tbody) tbody.innerHTML = renderProcessMonitorRows(data);
    } catch (error) {
      if (!session.isCurrent()) return;
      const caption = $('procTableCaption');
      if (caption) caption.textContent = '無法讀取處理程序資訊：' + (error?.message || String(error));
    } finally {
      fetching = false;
    }
  };

  const session = openModal(
    '內部處理程序監看（Shift+Esc）',
    html,
    [
      { label: '立即更新', id: 'procRefreshBtn', act: () => { void refresh(); } },
      { label: '關閉', primary: true, act: closeModal },
    ],
    { width: '760px', onDismiss: stopPolling, onReplaced: stopPolling },
  );
  activeSession = session;
  await refresh();
  if (session.isCurrent()) {
    timer = setInterval(() => { void refresh(); }, 2000);
  }
}
