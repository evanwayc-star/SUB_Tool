/* ==============================================================================
   SUB Tool — 內部處理程序監看對話框 ("src/process-monitor-dialog.js")
   ==============================================================================
   以「程式名稱_處理項目」呈現 Electron 各子系統與外部原生工具（ffmpeg、mpv）之角色、
   PID、真實 CPU %、GPU 硬體引擎使用率（3D／硬編／硬解）、記憶體用量與即時轉檔倍速／FPS。
   僅於對話框開啟期間每 2 秒輪詢，關閉即停止。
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

export function formatProcessCpu(cpuPercent) {
  if (Number.isFinite(cpuPercent) && cpuPercent >= 0) return `${cpuPercent.toFixed(1)}%`;
  return '—';
}

export function formatProcessGpu(gpuPercent, gpuEngineLabel = '') {
  if (!Number.isFinite(gpuPercent) || gpuPercent < 0) return '—';
  const pct = `${gpuPercent.toFixed(1)}%`;
  if (gpuPercent >= 0.5 && gpuEngineLabel) return `${pct} ${gpuEngineLabel}`;
  return pct;
}

function heatClass(percent) {
  if (!Number.isFinite(percent)) return '';
  if (percent >= 40) return ' proc-val-hot';
  if (percent >= 5) return ' proc-val-active';
  return '';
}

function renderProcessName(displayName) {
  const raw = String(displayName || '');
  const idx = raw.indexOf('_');
  if (idx <= 0) return `<span class="proc-name-base">${esc(raw)}</span>`;
  const base = raw.slice(0, idx);
  const role = raw.slice(idx);
  return `<span class="proc-name-base">${esc(base)}</span><span class="proc-name-role">${esc(role)}</span>`;
}

export function renderHardwareSummaryCards(snapshot) {
  const cpuPct = Number.isFinite(snapshot?.totalCpuPercent) ? Math.max(0, Math.min(100, snapshot.totalCpuPercent)) : null;
  const cores = Number.isInteger(snapshot?.logicalCores) && snapshot.logicalCores > 0 ? snapshot.logicalCores : null;
  const threads = Number.isFinite(snapshot?.totalCpuThreads) ? snapshot.totalCpuThreads : null;
  const cpuHeadline = cpuPct !== null ? `${cpuPct.toFixed(1)}%` : '—';
  const cpuSub = (threads !== null && cores !== null)
    ? `約動用 ${threads.toFixed(1)} / ${cores} 邏輯執行緒`
    : '本程式與背景轉檔／播放合計';
  const cpuWidth = cpuPct !== null ? Math.max(0, Math.min(100, cpuPct)).toFixed(1) : '0';

  const gpu = snapshot?.gpuSummary || null;
  const totalGpu = Number.isFinite(snapshot?.totalGpuPercent) ? Math.max(0, Math.min(100, snapshot.totalGpuPercent)) : null;
  const gpuTitle = gpu?.name ? `GPU · ${gpu.name}` : 'GPU 硬體加速';
  const gpuHeadline = totalGpu !== null ? `${Math.round(totalGpu)}%` : '—';
  const gpuWidth = totalGpu !== null ? Math.max(0, Math.min(100, totalGpu)).toFixed(1) : '0';

  let gpuSub = '尚無 GPU 引擎活動或平台未提供計數器';
  if (gpu) {
    const parts = [];
    if (Number.isFinite(gpu.encodePercent)) parts.push(`硬編(ENC) ${Math.round(gpu.encodePercent)}%`);
    if (Number.isFinite(gpu.decodePercent)) parts.push(`硬解(DEC) ${Math.round(gpu.decodePercent)}%`);
    if (Number.isFinite(gpu.corePercent)) parts.push(`3D/核心 ${Math.round(gpu.corePercent)}%`);
    if (Number.isFinite(gpu.memoryUsedBytes) && Number.isFinite(gpu.memoryTotalBytes) && gpu.memoryTotalBytes > 0) {
      parts.push(`顯存 ${formatProcessMemory(gpu.memoryUsedBytes)} / ${formatProcessMemory(gpu.memoryTotalBytes)}`);
    }
    if (parts.length) gpuSub = parts.join(' · ');
  } else if (totalGpu !== null) {
    gpuSub = `本程式子行程峰值引擎負載 ${totalGpu.toFixed(1)}%`;
  }

  return (
    `<div class="proc-hw-card">` +
      `<div class="proc-hw-head"><span class="proc-hw-title">CPU 運算負載</span><span class="proc-hw-val${heatClass(cpuPct)}">${esc(cpuHeadline)}</span></div>` +
      `<div class="proc-hw-bar" aria-hidden="true"><div class="proc-hw-fill proc-hw-fill--cpu" style="inline-size:${cpuWidth}%"></div></div>` +
      `<div class="proc-hw-sub">${esc(cpuSub)}</div>` +
    `</div>` +
    `<div class="proc-hw-card">` +
      `<div class="proc-hw-head"><span class="proc-hw-title" title="${esc(gpuTitle)}">${esc(gpuTitle)}</span><span class="proc-hw-val${heatClass(totalGpu)}">${esc(gpuHeadline)}</span></div>` +
      `<div class="proc-hw-bar" aria-hidden="true"><div class="proc-hw-fill proc-hw-fill--gpu" style="inline-size:${gpuWidth}%"></div></div>` +
      `<div class="proc-hw-sub">${esc(gpuSub)}</div>` +
    `</div>`
  );
}

export function renderProcessMonitorRows(snapshot) {
  const list = Array.isArray(snapshot?.processes) ? snapshot.processes : [];
  if (!list.length) {
    return '<tr><td colspan="6" class="proc-empty">目前沒有可顯示的處理程序資訊。</td></tr>';
  }
  return list.map(item => {
    const rowClass = item.group === 'native' ? ' class="proc-row-native"' : '';
    const cpuCls = heatClass(item.cpuPercent);
    const gpuCls = heatClass(item.gpuPercent);
    return `<tr${rowClass}>` +
      `<th scope="row" class="proc-name-cell">${renderProcessName(item.displayName)}</th>` +
      `<td class="proc-num-cell">${Number.isInteger(item.pid) ? item.pid : '—'}</td>` +
      `<td class="proc-num-cell${cpuCls}">${esc(formatProcessCpu(item.cpuPercent))}</td>` +
      `<td class="proc-num-cell proc-gpu-cell${gpuCls}">${esc(formatProcessGpu(item.gpuPercent, item.gpuEngineLabel))}</td>` +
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
    `<div class="proc-hw-grid" id="procHwGrid">${renderHardwareSummaryCards(null)}</div>` +
    `<div tabindex="0" role="region" aria-labelledby="procTableCaption" class="proc-table-wrap" id="procTableWrap">` +
    `<table class="proc-table">` +
    `<caption id="procTableCaption" class="proc-table-caption">正在讀取處理程序與硬體效率資訊…</caption>` +
    `<thead><tr>` +
    `<th scope="col">名稱_處理項目</th>` +
    `<th scope="col" class="proc-col-num">PID</th>` +
    `<th scope="col" class="proc-col-num">CPU</th>` +
    `<th scope="col" class="proc-col-num">GPU</th>` +
    `<th scope="col" class="proc-col-num">記憶體</th>` +
    `<th scope="col">目前工作與轉檔效率</th>` +
    `</tr></thead>` +
    `<tbody id="procTableBody">` +
    `<tr><td colspan="6" class="proc-empty">讀取中…</td></tr>` +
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
      const hwGrid = $('procHwGrid');
      const caption = $('procTableCaption');
      const tbody = $('procTableBody');
      if (hwGrid) hwGrid.innerHTML = renderHardwareSummaryCards(data);
      if (caption) {
        const count = Number.isInteger(data?.count) ? data.count : 0;
        caption.textContent = `共 ${count} 個處理程序 · 總記憶體 ${formatProcessMemory(data?.totalMemoryBytes)} · 每 2 秒自動更新（轉檔倍速與硬體管線即時顯示於右側說明欄）`;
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
    '內部處理程序與 CPU／GPU 轉檔效率監看（Shift+Esc）',
    html,
    [
      { label: '立即更新', id: 'procRefreshBtn', act: () => { void refresh(); } },
      { label: '關閉', primary: true, act: closeModal },
    ],
    { width: '900px', onDismiss: stopPolling, onReplaced: stopPolling },
  );
  activeSession = session;
  await refresh();
  if (session.isCurrent()) {
    timer = setInterval(() => { void refresh(); }, 2000);
  }
}
