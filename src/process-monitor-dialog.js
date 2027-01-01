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
      `<meter class="meter proc-hw-meter" min="0" max="100" low="50" high="85" optimum="0" value="${cpuWidth}" aria-label="CPU 運算負載">${esc(cpuHeadline)}</meter>` +
      `<div class="proc-hw-sub">${esc(cpuSub)}</div>` +
    `</div>` +
    `<div class="proc-hw-card">` +
      `<div class="proc-hw-head"><span class="proc-hw-title" title="${esc(gpuTitle)}">${esc(gpuTitle)}</span><span class="proc-hw-val${heatClass(totalGpu)}">${esc(gpuHeadline)}</span></div>` +
      `<meter class="meter proc-hw-meter" min="0" max="100" low="55" high="88" optimum="0" value="${gpuWidth}" aria-label="${esc(gpuTitle)}">${esc(gpuHeadline)}</meter>` +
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

export function formatProcessDiagnosticSnapshot(snapshot) {
  const cpuPct = Number.isFinite(snapshot?.totalCpuPercent) ? Math.max(0, Math.min(100, snapshot.totalCpuPercent)) : null;
  const cores = Number.isInteger(snapshot?.logicalCores) && snapshot.logicalCores > 0 ? snapshot.logicalCores : null;
  const threads = Number.isFinite(snapshot?.totalCpuThreads) ? snapshot.totalCpuThreads : null;
  const cpuLine = `CPU：${cpuPct !== null ? `${cpuPct.toFixed(1)}%` : '—'}${(threads !== null && cores !== null) ? `（約 ${threads.toFixed(1)} / ${cores} 邏輯執行緒）` : ''}`;

  const gpu = snapshot?.gpuSummary || null;
  const totalGpu = Number.isFinite(snapshot?.totalGpuPercent) ? Math.max(0, Math.min(100, snapshot.totalGpuPercent)) : null;
  const gpuParts = [];
  if (gpu) {
    if (Number.isFinite(gpu.encodePercent)) gpuParts.push(`硬編(ENC) ${Math.round(gpu.encodePercent)}%`);
    if (Number.isFinite(gpu.decodePercent)) gpuParts.push(`硬解(DEC) ${Math.round(gpu.decodePercent)}%`);
    if (Number.isFinite(gpu.corePercent)) gpuParts.push(`3D/核心 ${Math.round(gpu.corePercent)}%`);
    if (Number.isFinite(gpu.memoryUsedBytes) && Number.isFinite(gpu.memoryTotalBytes) && gpu.memoryTotalBytes > 0) {
      gpuParts.push(`顯存 ${formatProcessMemory(gpu.memoryUsedBytes)} / ${formatProcessMemory(gpu.memoryTotalBytes)}`);
    }
  }
  const gpuName = gpu?.name ? `${gpu.name} · ` : '';
  const gpuLine = `GPU：${gpuName}${totalGpu !== null ? `${Math.round(totalGpu)}%` : '—'}${gpuParts.length ? `（${gpuParts.join(' · ')}）` : ''}`;

  const list = Array.isArray(snapshot?.processes) ? snapshot.processes : [];
  const count = Number.isInteger(snapshot?.count) ? snapshot.count : list.length;
  const memLine = `記憶體：總計 ${formatProcessMemory(snapshot?.totalMemoryBytes)}（共 ${count} 個處理程序）`;

  const lines = [
    `SUB Tool 處理程序診斷快照（${new Date().toLocaleString('zh-TW', { hour12: false })}）`,
    cpuLine,
    gpuLine,
    memLine,
    '',
    '程序／項目\tPID\tCPU\tGPU\t記憶體\t狀態與效率',
  ];
  if (!list.length) {
    lines.push('（目前沒有可顯示的處理程序資訊）');
  } else {
    for (const item of list) {
      lines.push([
        String(item.displayName || '—'),
        Number.isInteger(item.pid) ? String(item.pid) : '—',
        formatProcessCpu(item.cpuPercent),
        formatProcessGpu(item.gpuPercent, item.gpuEngineLabel),
        formatProcessMemory(item.memoryBytes),
        String(item.detail || ''),
      ].join('\t'));
    }
  }
  return lines.join('\n');
}

function legacyCopyText(text) {
  if (typeof document === 'undefined' || !document.body) return false;
  const previousFocus = document.activeElement;
  const field = Object.assign(document.createElement('textarea'), { value: text });
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand?.('copy') === true;
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

async function writeDiagnosticClipboard(text) {
  try {
    if (!navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return legacyCopyText(text);
  }
}

function hasActiveDialogSelection() {
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
  if (!sel || sel.toString().length === 0) return false;
  const root = typeof document !== 'undefined' ? document.querySelector('.proc-monitor-dialog') : null;
  if (!root || (!sel.anchorNode && !sel.focusNode)) return true;
  return Boolean(
    (sel.anchorNode && root.contains(sel.anchorNode))
    || (sel.focusNode && root.contains(sel.focusNode)),
  );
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
  let latestSnapshot = null;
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
    `<caption id="procTableCaption" class="proc-table-caption">處理程序清單（每 2 秒自動更新）</caption>` +
    `<thead><tr>` +
    `<th scope="col">程序／項目</th>` +
    `<th scope="col" class="proc-col-num">PID</th>` +
    `<th scope="col" class="proc-col-num">CPU</th>` +
    `<th scope="col" class="proc-col-num">GPU</th>` +
    `<th scope="col" class="proc-col-num">記憶體</th>` +
    `<th scope="col">狀態與效率</th>` +
    `</tr></thead>` +
    `<tbody id="procTableBody">` +
    `<tr><td colspan="6" class="proc-empty">正在讀取處理程序資訊…</td></tr>` +
    `</tbody>` +
    `</table>` +
    `</div>` +
    `</div>`;

  const refresh = async ({ forceDom = false } = {}) => {
    if (fetching || !session.isCurrent()) return;
    fetching = true;
    try {
      const data = await DESK.processes();
      if (!session.isCurrent()) return;
      latestSnapshot = data;
      if (!forceDom && hasActiveDialogSelection()) return;
      const hwGrid = $('procHwGrid');
      const caption = $('procTableCaption');
      const tbody = $('procTableBody');
      if (hwGrid) hwGrid.innerHTML = renderHardwareSummaryCards(data);
      if (caption) {
        const count = Number.isInteger(data?.count) ? data.count : 0;
        caption.textContent = `共 ${count} 個處理程序 · 總記憶體 ${formatProcessMemory(data?.totalMemoryBytes)} · 每 2 秒更新`;
      }
      if (tbody) tbody.innerHTML = renderProcessMonitorRows(data);
    } catch (error) {
      if (!session.isCurrent()) return;
      if (!forceDom && hasActiveDialogSelection()) return;
      const caption = $('procTableCaption');
      if (caption) caption.textContent = '無法讀取處理程序資訊：' + (error?.message || String(error));
    } finally {
      fetching = false;
    }
  };

  const copyDiagnosticSnapshot = async () => {
    if (!session.isCurrent()) return;
    if (!latestSnapshot) {
      await refresh({ forceDom: false });
      if (!session.isCurrent()) return;
    }
    if (!latestSnapshot) {
      showToast?.('目前尚無可複製的處理程序診斷資料', 'error');
      return;
    }
    const text = formatProcessDiagnosticSnapshot(latestSnapshot);
    const ok = await writeDiagnosticClipboard(text);
    if (!session.isCurrent()) return;
    showToast?.(ok ? '已複製診斷快照' : '複製診斷快照失敗，請重試', ok ? undefined : 'error');
  };

  const session = openModal(
    '處理程序監看（Shift+Esc）',
    html,
    [
      { label: '複製診斷快照', id: 'procCopyBtn', act: () => { void copyDiagnosticSnapshot(); } },
      { label: '立即更新', id: 'procRefreshBtn', act: () => { void refresh({ forceDom: true }); } },
      { label: '關閉', primary: true, enterDefault: true, act: closeModal },
    ],
    { width: '900px', onDismiss: stopPolling, onReplaced: stopPolling },
  );
  activeSession = session;
  await refresh();
  if (session.isCurrent()) {
    timer = setInterval(() => { void refresh(); }, 2000);
  }
}
