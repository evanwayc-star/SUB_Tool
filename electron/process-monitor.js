'use strict';

const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const UTILITY_ROLES = Object.freeze({
  'audio.mojom.AudioService': { suffix: '音訊混音服務', detail: 'WebAudio 多聲道混音器、音量表與獨立聲道播放' },
  'network.mojom.NetworkService': { suffix: '網路與本機串流', detail: '本機媒體協定讀取與串流服務' },
  'storage.mojom.StorageService': { suffix: '本機儲存服務', detail: '應用設定與本機快取狀態儲存' },
  'video_capture.mojom.VideoCaptureService': { suffix: '影像擷取服務', detail: '視訊畫面擷取輔助服務' },
  'data_decoder.mojom.DataDecoderService': { suffix: '資料解碼服務', detail: '沙箱內安全解析媒體與影像資料' },
});

const TELEM_PREFIX = '__SUBTOOL_TELEM__';

const WIN_POWERSHELL_SCRIPT = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$hasNvSmi = [bool](Get-Command 'nvidia-smi' -ErrorAction SilentlyContinue)
$gpuAdapterName = $null
if (-not $hasNvSmi) {
  try {
    $vc = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($vc -and $vc.Name) { $gpuAdapterName = [string]$vc.Name }
  } catch {}
}

function Read-Sample($targetPids) {
  $wall = [DateTime]::UtcNow.Ticks.ToString()
  $procs = @{}
  foreach ($id in $targetPids) {
    try {
      $p = [Diagnostics.Process]::GetProcessById([int]$id)
      $procs["$id"] = @{
        cpu = $p.TotalProcessorTime.Ticks.ToString()
        mem = [double]$p.WorkingSet64
      }
    } catch {}
  }
  $gpu = @{}
  for ($offset = 0; $offset -lt $targetPids.Count; $offset += 10) {
    $sliceEnd = [Math]::Min($offset + 9, $targetPids.Count - 1)
    $chunk = $targetPids[$offset..$sliceEnd]
    $filter = ($chunk | ForEach-Object { "Name LIKE 'pid_\${_}_%'" }) -join ' OR '
    if (-not $filter) { continue }
    $rows = Get-CimInstance Win32_PerfRawData_GPUPerformanceCounters_GPUEngine -Filter $filter -ErrorAction SilentlyContinue
    foreach ($r in $rows) {
      if ($r.Name -match '^pid_(\\d+)_.*_engtype_([A-Za-z0-9_]+)') {
        $gpid = $Matches[1]
        $etype = $Matches[2]
        $cat = if ($etype -match 'VideoEncode|Codec') { 'enc' }
               elseif ($etype -match 'VideoDecode|VideoProcessing|JPEG') { 'dec' }
               elseif ($etype -match 'Copy') { 'copy' }
               else { 'core' }
        if (-not $gpu.ContainsKey($gpid)) {
          $gpu[$gpid] = @{ ts = [int64]0; enc = [int64]0; dec = [int64]0; core = [int64]0; copy = [int64]0 }
        }
        $gpu[$gpid][$cat] += [int64]$r.RunningTime
        $rts = [int64]$r.Timestamp_Sys100NS
        if ($rts -gt $gpu[$gpid].ts) { $gpu[$gpid].ts = $rts }
      }
    }
  }
  $gpuStr = @{}
  foreach ($k in $gpu.Keys) {
    $g = $gpu[$k]
    $gpuStr[$k] = @{
      ts = $g.ts.ToString()
      enc = $g.enc.ToString()
      dec = $g.dec.ToString()
      core = $g.core.ToString()
      copy = $g.copy.ToString()
    }
  }
  return @{ wall = $wall; procs = $procs; gpu = $gpuStr }
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $line = $line.Trim()
  if (-not $line) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $pids = @($req.pids | ForEach-Object { [int]$_ } | Where-Object { $_ -gt 0 })
    $waitMs = [int]$req.waitMs
    $s1 = Read-Sample $pids
    $s2 = $null
    if ($waitMs -gt 0 -and $pids.Count -gt 0) {
      Start-Sleep -Milliseconds $waitMs
      $s2 = Read-Sample $pids
    }
    $nvCsv = $null
    if ($hasNvSmi) {
      try {
        $nvOut = & 'nvidia-smi' --query-gpu=name,utilization.gpu,utilization.encoder,utilization.decoder,memory.used,memory.total --format=csv,noheader,nounits 2>$null
        if ($nvOut) { $nvCsv = ($nvOut | Select-Object -First 1) -as [string] }
      } catch {}
    }
    $resp = @{
      id = $req.id
      cores = [Environment]::ProcessorCount
      adapterName = $gpuAdapterName
      nvCsv = $nvCsv
      s1 = $s1
      s2 = $s2
    } | ConvertTo-Json -Compress -Depth 6
    [Console]::Out.WriteLine('${TELEM_PREFIX}' + $resp)
    [Console]::Out.Flush()
  } catch {
    $errResp = @{ id = $req.id; error = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine('${TELEM_PREFIX}' + $errResp)
    [Console]::Out.Flush()
  }
}
`;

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

function parseNvidiaSmiCsv(csvLine) {
  if (!csvLine || typeof csvLine !== 'string') return null;
  const parts = csvLine.split(',').map(s => s.trim());
  if (parts.length < 6) return null;
  const name = parts[0];
  const corePercent = Number(parts[1]);
  const encodePercent = Number(parts[2]);
  const decodePercent = Number(parts[3]);
  const memUsedMiB = Number(parts[4]);
  const memTotalMiB = Number(parts[5]);
  if (!name) return null;
  return {
    name,
    corePercent: Number.isFinite(corePercent) ? Math.max(0, Math.min(100, corePercent)) : null,
    encodePercent: Number.isFinite(encodePercent) ? Math.max(0, Math.min(100, encodePercent)) : null,
    decodePercent: Number.isFinite(decodePercent) ? Math.max(0, Math.min(100, decodePercent)) : null,
    memoryUsedBytes: Number.isFinite(memUsedMiB) && memUsedMiB >= 0 ? Math.round(memUsedMiB * 1024 * 1024) : null,
    memoryTotalBytes: Number.isFinite(memTotalMiB) && memTotalMiB > 0 ? Math.round(memTotalMiB * 1024 * 1024) : null,
  };
}

function safeBigInt(value) {
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
    if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  } catch (_) {}
  return null;
}

function formatGpuEngineLabel(engines) {
  if (!engines) return '';
  const active = [];
  if (engines.dec >= 0.5) active.push('硬解');
  if (engines.enc >= 0.5) active.push('硬編');
  if (engines.core >= 0.5) active.push('3D');
  if (!active.length && engines.copy >= 0.5) active.push('複製');
  return active.join('+');
}

function computeWindowsTelemetryDelta(prevSample, currSample, logicalCores = 1) {
  const result = new Map();
  if (!currSample || typeof currSample !== 'object') return result;
  const cores = Math.max(1, Number(logicalCores) || 1);
  const prevWall = safeBigInt(prevSample?.wall);
  const currWall = safeBigInt(currSample?.wall);
  const wallDelta = prevWall !== null && currWall !== null && currWall > prevWall ? Number(currWall - prevWall) : 0;

  const currProcs = currSample.procs || {};
  const prevProcs = prevSample?.procs || {};
  const currGpu = currSample.gpu || {};
  const prevGpu = prevSample?.gpu || {};

  const allPidKeys = new Set([...Object.keys(currProcs), ...Object.keys(currGpu)]);
  for (const key of allPidKeys) {
    const pid = Number(key);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const cp = currProcs[key];
    const pp = prevProcs[key];
    const memoryBytes = Number.isFinite(cp?.mem) && cp.mem >= 0 ? Math.round(cp.mem) : null;

    let cpuPercent = null;
    let cpuThreads = null;
    if (cp && pp && wallDelta > 0) {
      const cTicks = safeBigInt(cp.cpu);
      const pTicks = safeBigInt(pp.cpu);
      if (cTicks !== null && pTicks !== null && cTicks >= pTicks) {
        const cpuDelta = Number(cTicks - pTicks);
        cpuThreads = Math.max(0, Math.min(cores, cpuDelta / wallDelta));
        cpuPercent = Math.max(0, Math.min(100, (cpuThreads / cores) * 100));
      }
    }

    let gpuPercent = null;
    let gpuEngines = null;
    let gpuEngineLabel = '';
    const cg = currGpu[key];
    const pg = prevGpu[key];
    if (cg && pg) {
      const cTs = safeBigInt(cg.ts);
      const pTs = safeBigInt(pg.ts);
      const gDelta = (cTs !== null && pTs !== null && cTs > pTs) ? Number(cTs - pTs) : wallDelta;
      if (gDelta > 0) {
        const calcCat = cat => {
          const cv = safeBigInt(cg[cat]);
          const pv = safeBigInt(pg[cat]);
          if (cv === null || pv === null || cv < pv) return 0;
          return Math.max(0, Math.min(100, (Number(cv - pv) / gDelta) * 100));
        };
        gpuEngines = {
          enc: calcCat('enc'),
          dec: calcCat('dec'),
          core: calcCat('core'),
          copy: calcCat('copy'),
        };
        gpuPercent = Math.max(gpuEngines.enc, gpuEngines.dec, gpuEngines.core, gpuEngines.copy);
        gpuEngineLabel = formatGpuEngineLabel(gpuEngines);
      }
    } else if (pp && cp && wallDelta > 0) {
      // 該行程未建立任何 GPU context（例如純音訊解碼 ffmpeg），明確為 0.0%
      gpuPercent = 0;
      gpuEngines = { enc: 0, dec: 0, core: 0, copy: 0 };
    }

    result.set(pid, {
      memoryBytes,
      cpuPercent,
      cpuThreads,
      gpuPercent,
      gpuEngines,
      gpuEngineLabel,
    });
  }
  return result;
}

function fallbackTasklistStats(pids) {
  return new Promise(resolve => {
    execFile('tasklist.exe', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 1500, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) { resolve(new Map()); return; }
      resolve(parseTasklistCsv(stdout, pids));
    });
  });
}

function createWindowsTelemetrySampler({ idleMs = 6000 } = {}) {
  let child = null;
  let idleTimer = null;
  let reqSeq = 0;
  let carry = '';
  let prevRawSample = null;
  let prevSampleAt = 0;
  const pending = new Map();

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function armIdleTimer() {
    clearIdleTimer();
    idleTimer = setTimeout(() => { stop(); }, idleMs);
    idleTimer.unref?.();
  }

  function settleAllPending(error) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function stop() {
    clearIdleTimer();
    prevRawSample = null;
    prevSampleAt = 0;
    carry = '';
    const proc = child;
    child = null;
    settleAllPending(new Error('telemetry stopped'));
    if (proc) {
      try { proc.stdin?.end(); } catch (_) {}
      try { proc.kill(); } catch (_) {}
    }
  }

  function ensureProcess() {
    if (child && child.exitCode == null && child.signalCode == null) return child;
    carry = '';
    const proc = spawn('powershell.exe', [
      '-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_POWERSHELL_SCRIPT,
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    proc.unref?.();
    proc.stdin?.on?.('error', () => {});
    if (Number.isInteger(proc.pid) && proc.pid > 0) {
      try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) {}
    }
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      carry += chunk;
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() || '';
      for (const raw of lines) {
        const idx = raw.indexOf(TELEM_PREFIX);
        if (idx < 0) continue;
        try {
          const parsed = JSON.parse(raw.slice(idx + TELEM_PREFIX.length));
          const waiter = pending.get(parsed.id);
          if (!waiter) continue;
          pending.delete(parsed.id);
          clearTimeout(waiter.timer);
          if (parsed.error) waiter.reject(new Error(parsed.error));
          else waiter.resolve(parsed);
        } catch (_) {}
      }
    });
    proc.once('error', err => {
      if (child === proc) child = null;
      settleAllPending(err);
    });
    proc.once('close', () => {
      if (child === proc) child = null;
      settleAllPending(new Error('telemetry closed'));
    });
    child = proc;
    return proc;
  }

  async function sample(allPids, mustHaveImmediateDeltaPids = []) {
    const valid = [...new Set(allPids.filter(pid => Number.isInteger(pid) && pid > 0))];
    if (!valid.length) return { stats: new Map(), logicalCores: os.cpus()?.length || 1, gpuSummary: null };
    armIdleTimer();

    const now = Date.now();
    const stale = !prevRawSample || (now - prevSampleAt > 5500);
    const missingNewNative = mustHaveImmediateDeltaPids.some(pid => !prevRawSample?.procs?.[String(pid)]);
    const waitMs = (stale || missingNewNative) ? 160 : 0;

    try {
      const proc = ensureProcess();
      const id = ++reqSeq;
      const resp = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('telemetry timeout'));
        }, 2200);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        proc.stdin.write(JSON.stringify({ id, pids: valid, waitMs }) + '\n');
      });

      const logicalCores = Math.max(1, Number(resp.cores) || os.cpus()?.length || 1);
      let stats;
      if (resp.s2) {
        // 若部分舊 PID 已有 ~2s 長視窗歷史，優先用長視窗；新出現的 PID 則用 160ms 即時雙採樣
        const shortDelta = computeWindowsTelemetryDelta(resp.s1, resp.s2, logicalCores);
        const longDelta = (!stale && prevRawSample)
          ? computeWindowsTelemetryDelta(prevRawSample, resp.s2, logicalCores)
          : null;
        stats = new Map();
        for (const pid of valid) {
          const fromLong = longDelta?.get(pid);
          const fromShort = shortDelta.get(pid);
          stats.set(pid, (fromLong && fromLong.cpuPercent !== null) ? fromLong : (fromShort || { memoryBytes: null, cpuPercent: null }));
        }
        prevRawSample = resp.s2;
      } else {
        stats = computeWindowsTelemetryDelta(prevRawSample, resp.s1, logicalCores);
        prevRawSample = resp.s1;
      }
      prevSampleAt = Date.now();

      let gpuSummary = parseNvidiaSmiCsv(resp.nvCsv);
      if (!gpuSummary) {
        let sumCore = 0, sumEnc = 0, sumDec = 0;
        for (const st of stats.values()) {
          if (st?.gpuEngines) {
            sumCore += st.gpuEngines.core || 0;
            sumEnc += st.gpuEngines.enc || 0;
            sumDec += st.gpuEngines.dec || 0;
          }
        }
        if (resp.adapterName || sumCore > 0 || sumEnc > 0 || sumDec > 0) {
          gpuSummary = {
            name: resp.adapterName || '系統 GPU',
            corePercent: Math.min(100, sumCore),
            encodePercent: Math.min(100, sumEnc),
            decodePercent: Math.min(100, sumDec),
            memoryUsedBytes: null,
            memoryTotalBytes: null,
          };
        }
      }
      return { stats, logicalCores, gpuSummary };
    } catch (_) {
      const fallback = await fallbackTasklistStats(valid);
      return { stats: fallback, logicalCores: os.cpus()?.length || 1, gpuSummary: null };
    }
  }

  return { sample, stop };
}

function defaultReadPosixStats(pids) {
  const valid = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
  if (!valid.length) return Promise.resolve(new Map());
  return new Promise(resolve => {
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
  if (run.jobId === 'source-channel-wave') return '產生聲道波形';
  if (run.jobId === 'scene-cuts') return '鏡頭切換分析';
  if (typeof run.jobId === 'string' && run.jobId.startsWith('l-')) return '邊轉邊播串流';
  if (run.kind === 'watchdog') return '匯出交付影片';
  return cleanTag(run.label, '影音轉檔處理');
}

function formatFFmpegDetail(run, role) {
  const pctText = Number.isFinite(run.pct) ? ` · ${Math.max(0, Math.min(100, Math.round(run.pct)))}%` : '';
  const speedParts = [];
  if (Number.isFinite(run.speedX) && run.speedX > 0) {
    speedParts.push(`${run.speedX >= 10 ? run.speedX.toFixed(1) : run.speedX.toFixed(2)}x`);
  }
  if (Number.isFinite(run.fps) && run.fps > 0) {
    speedParts.push(`${Math.round(run.fps)} fps`);
  }
  const speedText = speedParts.length ? ` · ${speedParts.join(' / ')}` : '';
  const hwText = run.hwSummary ? ` · [${run.hwSummary}]` : '';
  const baseDetail = run.label || role;
  return `${baseDetail}${pctText}${speedText}${hwText}`;
}

function createProcessMonitor({
  getAppMetrics = () => [],
  getWindows = () => [],
  getMainWindow = () => null,
  getQueueWindow = () => null,
  getMpvSnapshot = () => null,
  getFFmpegProcesses = () => [],
  readExternalStats = null,
  platform = process.platform,
} = {}) {
  const winSampler = (!readExternalStats && platform === 'win32') ? createWindowsTelemetrySampler() : null;
  let inflightSnapshot = null;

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
      if (/gpu-vision-host\.html/i.test(url) || title === 'GPU文字辨識引擎') {
        roles.set(pid, { suffix: 'GPU文字辨識引擎', detail: 'WebGPU 硬體加速 PP-OCRv5 與 OpenCV 字幕辨識', order: 7 });
      } else if (/compare\.html/i.test(url) || title.includes('比對')) {
        roles.set(pid, { suffix: '字幕比對視窗', detail: '雙欄字幕差異比對視窗', order: 7 });
      } else if (/mixer\.html/i.test(url) || title.includes('音量表')) {
        roles.set(pid, { suffix: '獨立音量表視窗', detail: '多聲道即時電平監看與混音推子視窗', order: 7 });
      } else if (title) {
        roles.set(pid, { suffix: cleanTag(title, '輔助視窗'), detail: `對話視窗（${title}）`, order: 8 });
      } else {
        roles.set(pid, { suffix: '輔助畫面渲染', detail: '獨立子視窗渲染行程', order: 8 });
      }
    }
    return roles;
  }

  async function runSnapshot() {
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
          gpuPercent: null,
          gpuEngineLabel: '',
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
          gpuPercent: null,
          gpuEngineLabel: '',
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
          gpuPercent: null,
          gpuEngineLabel: '',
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
          gpuPercent: null,
          gpuEngineLabel: '',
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
          gpuPercent: null,
          gpuEngineLabel: '',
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
        detail: sourceName ? `即時解碼播放：${sourceName} · [D3D11 硬解輸出]` : '內嵌原生影音播放器',
        cpuPercent: null,
        gpuPercent: null,
        gpuEngineLabel: '',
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
          gpuPercent: null,
          gpuEngineLabel: '',
          memoryBytes: null,
        });
      }
      if (Number.isInteger(run.pid) && run.pid > 0 && !seenPids.has(run.pid)) {
        seenPids.add(run.pid);
        const role = ffmpegRoleFor(run);
        externalEntries.push({
          pid: run.pid,
          group: 'native',
          order: 12,
          displayName: `ffmpeg${exeSuffix}_${role}`,
          detail: formatFFmpegDetail(run, role),
          cpuPercent: null,
          gpuPercent: null,
          gpuEngineLabel: '',
          memoryBytes: null,
          speedX: Number.isFinite(run.speedX) ? run.speedX : null,
          fps: Number.isFinite(run.fps) ? run.fps : null,
          hwSummary: run.hwSummary || null,
        });
      }
    }

    let logicalCores = Math.max(1, os.cpus()?.length || 1);
    let gpuSummary = null;

    if (readExternalStats) {
      if (externalEntries.length) {
        const extStats = await readExternalStats(externalEntries.map(entry => entry.pid), platform);
        for (const entry of externalEntries) {
          const stat = extStats.get(entry.pid);
          if (stat) {
            if (stat.memoryBytes !== null && stat.memoryBytes !== undefined) entry.memoryBytes = stat.memoryBytes;
            if (stat.cpuPercent !== null && stat.cpuPercent !== undefined) entry.cpuPercent = stat.cpuPercent;
            if (stat.gpuPercent !== null && stat.gpuPercent !== undefined) entry.gpuPercent = stat.gpuPercent;
            if (stat.gpuEngineLabel) entry.gpuEngineLabel = stat.gpuEngineLabel;
          }
        }
      }
    } else if (winSampler) {
      const allPids = [...items.map(i => i.pid), ...externalEntries.map(e => e.pid)];
      const sampled = await winSampler.sample(allPids, externalEntries.map(e => e.pid));
      logicalCores = sampled.logicalCores;
      gpuSummary = sampled.gpuSummary;
      for (const item of items) {
        const stat = sampled.stats.get(item.pid);
        if (stat && stat.gpuPercent !== null && stat.gpuPercent !== undefined) {
          item.gpuPercent = stat.gpuPercent;
          item.gpuEngineLabel = stat.gpuEngineLabel || '';
        }
      }
      for (const entry of externalEntries) {
        const stat = sampled.stats.get(entry.pid);
        if (stat) {
          if (stat.memoryBytes !== null && stat.memoryBytes !== undefined) entry.memoryBytes = stat.memoryBytes;
          if (stat.cpuPercent !== null && stat.cpuPercent !== undefined) entry.cpuPercent = stat.cpuPercent;
          if (stat.gpuPercent !== null && stat.gpuPercent !== undefined) entry.gpuPercent = stat.gpuPercent;
          if (stat.gpuEngineLabel) entry.gpuEngineLabel = stat.gpuEngineLabel;
        }
      }
    } else if (externalEntries.length) {
      const extStats = await defaultReadPosixStats(externalEntries.map(entry => entry.pid));
      for (const entry of externalEntries) {
        const stat = extStats.get(entry.pid);
        if (stat) {
          if (stat.memoryBytes !== null) entry.memoryBytes = stat.memoryBytes;
          if (stat.cpuPercent !== null) {
            // POSIX ps pcpu 為單核 100% 制（多核可超過 100%），換算為全機 0-100% 與 Windows 一致
            entry.cpuPercent = Math.max(0, Math.min(100, stat.cpuPercent / logicalCores));
          }
        }
      }
    }

    const processes = [...items, ...externalEntries].sort((a, b) => a.order - b.order || a.pid - b.pid);
    const totalMemoryBytes = processes.reduce((sum, item) => sum + (Number.isFinite(item.memoryBytes) ? item.memoryBytes : 0), 0);
    const totalCpuPercent = Math.min(
      100,
      processes.reduce((sum, item) => sum + (Number.isFinite(item.cpuPercent) ? item.cpuPercent : 0), 0),
    );
    const totalCpuThreads = (totalCpuPercent / 100) * logicalCores;
    const totalGpuPercent = gpuSummary
      ? Math.max(gpuSummary.corePercent || 0, gpuSummary.encodePercent || 0, gpuSummary.decodePercent || 0)
      : processes.some(item => Number.isFinite(item.gpuPercent))
        ? Math.min(100, processes.reduce((mx, item) => Math.max(mx, Number.isFinite(item.gpuPercent) ? item.gpuPercent : 0), 0))
        : null;

    return {
      updatedAt: Date.now(),
      count: processes.length,
      logicalCores,
      totalCpuPercent,
      totalCpuThreads,
      totalGpuPercent,
      gpuSummary,
      totalMemoryBytes,
      processes,
    };
  }

  function snapshot() {
    if (inflightSnapshot) return inflightSnapshot;
    inflightSnapshot = runSnapshot().finally(() => {
      inflightSnapshot = null;
    });
    return inflightSnapshot;
  }

  return Object.freeze({
    snapshot,
    stop: () => winSampler?.stop(),
  });
}

module.exports = {
  createProcessMonitor,
  parseTasklistCsv,
  parsePosixPs,
  parseNvidiaSmiCsv,
  computeWindowsTelemetryDelta,
};
