'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');

const UTILITY_ROLES = Object.freeze({
  'audio.mojom.AudioService': { suffix: '音訊混音服務', detail: 'WebAudio 多聲道混音器、音量表與獨立聲道播放' },
  'network.mojom.NetworkService': { suffix: '網路與本機串流', detail: '本機媒體協定讀取與串流服務' },
  'storage.mojom.StorageService': { suffix: '本機儲存服務', detail: '應用設定與本機快取狀態儲存' },
  'video_capture.mojom.VideoCaptureService': { suffix: '影像擷取服務', detail: '視訊畫面擷取輔助服務' },
  'data_decoder.mojom.DataDecoderService': { suffix: '資料解碼服務', detail: '沙箱內安全解析媒體與影像資料' },
});

function cleanTag(text, fallback) {
  const normalized = String(text || '').replace(/\s+/g, '').replace(/[\\/:*?"<>|]/g, '／').slice(0, 24);
  return normalized || fallback;
}

function parseTasklistCsv(stdout, targetPids) {
  const wanted = new Set(targetPids);
  const result = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const cols = line.slice(1, -1).split('","');
    if (cols.length < 5) continue;
    const pid = Number(cols[1]);
    if (!wanted.has(pid)) continue;
    const digits = cols[4].replace(/[^\d]/g, '');
    if (digits) result.set(pid, { memoryBytes: Number(digits) * 1024, cpuPercent: null });
  }
  return result;
}

function parsePosixPs(stdout, targetPids) {
  const wanted = new Set(targetPids);
  const result = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    if (!wanted.has(pid)) continue;
    const cpu = Number(parts[1]);
    const rssKb = Number(parts[2]);
    result.set(pid, {
      memoryBytes: Number.isFinite(rssKb) && rssKb >= 0 ? rssKb * 1024 : null,
      cpuPercent: Number.isFinite(cpu) && cpu >= 0 ? cpu : null,
    });
  }
  return result;
}

function defaultReadExternalStats(pids, platform = process.platform) {
  const valid = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
  if (!valid.length) return Promise.resolve(new Map());
  return new Promise(resolve => {
    if (platform === 'win32') {
      execFile('tasklist.exe', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 1500, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) { resolve(new Map()); return; }
        resolve(parseTasklistCsv(stdout, valid));
      });
      return;
    }
    execFile('ps', ['-o', 'pid=,pcpu=,rss=', '-p', valid.join(',')], { timeout: 1500, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) { resolve(new Map()); return; }
      resolve(parsePosixPs(stdout, valid));
    });
  });
}

function safeRendererPid(win) {
  try {
    if (!win || win.isDestroyed?.()) return null;
    const pid = win.webContents?.getOSProcessId?.();
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (_) {
    return null;
  }
}

function safeWindowInfo(win) {
  try {
    if (!win || win.isDestroyed?.()) return { title: '', url: '' };
    return {
      title: String(win.getTitle?.() || ''),
      url: String(win.webContents?.getURL?.() || ''),
    };
  } catch (_) {
    return { title: '', url: '' };
  }
}

function ffmpegRoleFor(run) {
  if (run.jobId === 'ingest') return 'Proxy與音軌轉檔';
  if (run.jobId === 'source-wave') return '優先產生波形';
  if (typeof run.jobId === 'string' && run.jobId.startsWith('l-')) return '邊轉邊播串流';
  if (run.kind === 'watchdog') return '匯出交付影片';
  return cleanTag(run.label, '影音轉檔處理');
}

function createProcessMonitor({
  getAppMetrics = () => [],
  getWindows = () => [],
  getMainWindow = () => null,
  getQueueWindow = () => null,
  getMpvSnapshot = () => null,
  getFFmpegProcesses = () => [],
  readExternalStats = defaultReadExternalStats,
  platform = process.platform,
} = {}) {
  function buildWindowRoleMap(mpvSnap) {
    const roles = new Map();
    const mainWin = getMainWindow();
    const queueWin = getQueueWindow();
    const mainPid = safeRendererPid(mainWin);
    if (mainPid) roles.set(mainPid, { suffix: '主視窗介面', detail: '字幕列表、時間軸、波形繪製與編輯介面', order: 1 });
    if (mpvSnap?.hostRendererPid) {
      roles.set(mpvSnap.hostRendererPid, { suffix: 'mpv影像載體', detail: '承載內嵌 mpv 原生畫面的透明母視窗', order: 4 });
    }
    if (mpvSnap?.guideRendererPid) {
      roles.set(mpvSnap.guideRendererPid, { suffix: 'mpv導引疊層', detail: '原生畫面上的安全框與字幕命中圖層', order: 5 });
    }
    const queuePid = safeRendererPid(queueWin);
    if (queuePid) roles.set(queuePid, { suffix: '匯出佇列視窗', detail: '背景影音交付佇列監控視窗', order: 6 });

    for (const win of getWindows()) {
      const pid = safeRendererPid(win);
      if (!pid || roles.has(pid)) continue;
      const { title, url } = safeWindowInfo(win);
      if (/compare\.html/i.test(url) || title.includes('比對')) {
        roles.set(pid, { suffix: '字幕比對視窗', detail: '雙欄字幕差異比對視窗', order: 7 });
      } else if (title) {
        roles.set(pid, { suffix: cleanTag(title, '輔助視窗'), detail: `對話視窗（${title}）`, order: 8 });
      } else {
        roles.set(pid, { suffix: '輔助畫面渲染', detail: '獨立子視窗渲染行程', order: 8 });
      }
    }
    return roles;
  }

  async function snapshot() {
    const mpvSnap = getMpvSnapshot() || {};
    const ffmpegRuns = getFFmpegProcesses() || [];
    const windowRoles = buildWindowRoleMap(mpvSnap);
    const metrics = getAppMetrics() || [];
    const items = [];
    const seenPids = new Set();

    for (const metric of metrics) {
      const pid = metric?.pid;
      if (!Number.isInteger(pid) || pid <= 0 || seenPids.has(pid)) continue;
      seenPids.add(pid);
      const memoryBytes = Number.isFinite(metric.memory?.workingSetSize)
        ? Math.max(0, Math.round(metric.memory.workingSetSize * 1024))
        : null;
      const cpuPercent = Number.isFinite(metric.cpu?.percentCPUUsage)
        ? Math.max(0, Number(metric.cpu.percentCPUUsage))
        : 0;

      if (metric.type === 'Browser') {
        items.push({
          pid,
          group: 'app',
          order: 0,
          displayName: 'SUB Tool_主控制核心',
          detail: '檔案授權、IPC 通訊與背景快取 Worker 調度',
          cpuPercent,
          memoryBytes,
        });
      } else if (metric.type === 'Tab') {
        const winRole = windowRoles.get(pid) || { suffix: '畫面渲染器', detail: '視窗介面渲染行程', order: 8 };
        items.push({
          pid,
          group: 'app',
          order: winRole.order,
          displayName: `SUB Tool_${winRole.suffix}`,
          detail: winRole.detail,
          cpuPercent,
          memoryBytes,
        });
      } else if (metric.type === 'GPU') {
        items.push({
          pid,
          group: 'app',
          order: 2,
          displayName: 'SUB Tool_GPU硬體合成',
          detail: '視窗圖層與預覽畫布硬體加速合成',
          cpuPercent,
          memoryBytes,
        });
      } else if (metric.type === 'Utility') {
        const util = UTILITY_ROLES[metric.serviceName] || {
          suffix: cleanTag(metric.name, '背景輔助服務'),
          detail: metric.serviceName || '內部輔助服務',
        };
        items.push({
          pid,
          group: 'app',
          order: 3,
          displayName: `SUB Tool_${util.suffix}`,
          detail: util.detail,
          cpuPercent,
          memoryBytes,
        });
      } else {
        items.push({
          pid,
          group: 'app',
          order: 9,
          displayName: `SUB Tool_${cleanTag(metric.type, '內部行程')}`,
          detail: metric.name || metric.type || '內部輔助行程',
          cpuPercent,
          memoryBytes,
        });
      }
    }

    const externalEntries = [];
    const exeSuffix = platform === 'win32' ? '.exe' : '';
    if (mpvSnap.hasProcess && Number.isInteger(mpvSnap.mpvPid) && mpvSnap.mpvPid > 0 && !seenPids.has(mpvSnap.mpvPid)) {
      seenPids.add(mpvSnap.mpvPid);
      const sourceName = mpvSnap.sourcePath ? path.basename(String(mpvSnap.sourcePath)) : '';
      externalEntries.push({
        pid: mpvSnap.mpvPid,
        group: 'native',
        order: 10,
        displayName: 'mpv_原生影音播放',
        detail: sourceName ? `即時解碼播放：${sourceName}` : '內嵌原生影音播放器',
        cpuPercent: null,
        memoryBytes: null,
      });
    }

    for (const run of ffmpegRuns) {
      if (Number.isInteger(run.watchdogPid) && run.watchdogPid > 0 && !seenPids.has(run.watchdogPid)) {
        seenPids.add(run.watchdogPid);
        externalEntries.push({
          pid: run.watchdogPid,
          group: 'native',
          order: 11,
          displayName: 'SUB Tool_匯出守護行程',
          detail: '保護背景交付轉檔與中斷清理',
          cpuPercent: null,
          memoryBytes: null,
        });
      }
      if (Number.isInteger(run.pid) && run.pid > 0 && !seenPids.has(run.pid)) {
        seenPids.add(run.pid);
        const role = ffmpegRoleFor(run);
        const pctText = Number.isFinite(run.pct) ? ` · ${Math.max(0, Math.min(100, Math.round(run.pct)))}%` : '';
        const baseDetail = run.label || role;
        externalEntries.push({
          pid: run.pid,
          group: 'native',
          order: 12,
          displayName: `ffmpeg${exeSuffix}_${role}`,
          detail: `${baseDetail}${pctText}`,
          cpuPercent: null,
          memoryBytes: null,
        });
      }
    }

    if (externalEntries.length) {
      const extStats = await readExternalStats(externalEntries.map(entry => entry.pid), platform);
      for (const entry of externalEntries) {
        const stat = extStats.get(entry.pid);
        if (stat) {
          if (stat.memoryBytes !== null) entry.memoryBytes = stat.memoryBytes;
          if (stat.cpuPercent !== null) entry.cpuPercent = stat.cpuPercent;
        }
      }
    }

    const processes = [...items, ...externalEntries].sort((a, b) => a.order - b.order || a.pid - b.pid);
    const totalMemoryBytes = processes.reduce((sum, item) => sum + (Number.isFinite(item.memoryBytes) ? item.memoryBytes : 0), 0);
    return {
      updatedAt: Date.now(),
      count: processes.length,
      totalMemoryBytes,
      processes,
    };
  }

  return Object.freeze({ snapshot });
}

module.exports = {
  createProcessMonitor,
  parseTasklistCsv,
  parsePosixPs,
};
