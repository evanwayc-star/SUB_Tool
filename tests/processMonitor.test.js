// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
  createProcessMonitor,
  parseTasklistCsv,
  parsePosixPs,
  parseNvidiaSmiCsv,
  computeWindowsTelemetryDelta,
} = require('../electron/process-monitor.js');
const { summarizeFFmpegHardware } = require('../electron/ffmpeg-execution-engine.js');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.subtool;
  document.body.innerHTML = '';
});

describe('process monitor naming and telemetry', () => {
  it('將所有 Electron 子行程與外部 mpv / ffmpeg 轉換為「程式名稱_處理項目」並合併外部記憶體', async () => {
    const win = (pid, title = '', url = '') => ({
      isDestroyed: () => false,
      getTitle: () => title,
      webContents: { getOSProcessId: () => pid, getURL: () => url },
    });
    const mainWin = win(15504, 'SUB TOOL v9.8.2', 'subtool-local://app/index.html');
    const queueWin = win(22001, '匯出佇列監控', 'subtool-local://app/queue.html');
    const compareWin = win(22002, '字幕比對', 'subtool-local://app/compare.html');

    const monitor = createProcessMonitor({
      platform: 'win32',
      getMainWindow: () => mainWin,
      getQueueWindow: () => queueWin,
      getWindows: () => [mainWin, queueWin, compareWin],
      getMpvSnapshot: () => ({
        hasProcess: true,
        mpvPid: 61020,
        hostRendererPid: 41616,
        guideRendererPid: 56904,
        sourcePath: '\\\\Storage\\DCP\\#Mighty Trucks\\Original\\MightyTrucks_FTR_24p_51FM+ME51.mov',
      }),
      getFFmpegProcesses: () => [
        { kind: 'direct', jobId: 'ingest', label: 'GPU 縮放／編碼', pid: 77100, watchdogPid: null, pct: 42.4 },
        { kind: 'watchdog', jobId: 'q-1', label: 'H.264 MP4', pid: 77200, watchdogPid: 77199, pct: 88.9 },
      ],
      getAppMetrics: () => [
        { pid: 48120, type: 'Browser', cpu: { percentCPUUsage: 0.4 }, memory: { workingSetSize: 140 * 1024 } },
        { pid: 83708, type: 'GPU', cpu: { percentCPUUsage: 1.2 }, memory: { workingSetSize: 52 * 1024 } },
        { pid: 74744, type: 'Utility', serviceName: 'network.mojom.NetworkService', cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 15 * 1024 } },
        { pid: 60068, type: 'Utility', serviceName: 'audio.mojom.AudioService', cpu: { percentCPUUsage: 0.3 }, memory: { workingSetSize: 90 * 1024 } },
        { pid: 15504, type: 'Tab', cpu: { percentCPUUsage: 2.5 }, memory: { workingSetSize: 252 * 1024 } },
        { pid: 41616, type: 'Tab', cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 14 * 1024 } },
        { pid: 56904, type: 'Tab', cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 16 * 1024 } },
        { pid: 22001, type: 'Tab', cpu: { percentCPUUsage: 0.1 }, memory: { workingSetSize: 30 * 1024 } },
        { pid: 22002, type: 'Tab', cpu: { percentCPUUsage: 0.1 }, memory: { workingSetSize: 28 * 1024 } },
      ],
      readExternalStats: async () => new Map([
        [61020, { memoryBytes: 1094 * 1024 * 1024, cpuPercent: null }],
        [77100, { memoryBytes: 373 * 1024 * 1024, cpuPercent: null }],
        [77199, { memoryBytes: 24 * 1024 * 1024, cpuPercent: null }],
        [77200, { memoryBytes: 210 * 1024 * 1024, cpuPercent: null }],
      ]),
    });

    const snap = await monitor.snapshot();
    expect(snap.processes.map(p => p.displayName)).toEqual([
      'SUB Tool_主控制核心',
      'SUB Tool_主視窗介面',
      'SUB Tool_GPU硬體合成',
      'SUB Tool_音訊混音服務',
      'SUB Tool_網路與本機串流',
      'SUB Tool_mpv影像載體',
      'SUB Tool_mpv導引疊層',
      'SUB Tool_匯出佇列視窗',
      'SUB Tool_字幕比對視窗',
      'mpv_原生影音播放',
      'SUB Tool_匯出守護行程',
      'ffmpeg.exe_Proxy與音軌轉檔',
      'ffmpeg.exe_匯出交付影片',
    ]);
    const mpvRow = snap.processes.find(p => p.pid === 61020);
    expect(mpvRow.detail).toContain('MightyTrucks_FTR_24p_51FM+ME51.mov');
    expect(mpvRow.memoryBytes).toBe(1094 * 1024 * 1024);

    const proxyRow = snap.processes.find(p => p.pid === 77100);
    expect(proxyRow.detail).toBe('GPU 縮放／編碼 · 42%');
    expect(snap.count).toBe(13);
  });

  it('計算 Windows 64-bit CPU / GPU 引擎差值、解析 nvidia-smi 摘要與 FFmpeg 硬體管線標籤', () => {
    const prev = {
      wall: '639317916800000000',
      procs: {
        '77100': { cpu: '100000000', mem: 400 * 1024 * 1024 },
        '79224': { cpu: '20000000', mem: 35 * 1024 * 1024 },
      },
      gpu: {
        '77100': { ts: '134406680000000000', enc: '50000000', dec: '20000000', core: '5000000', copy: '0' },
      },
    };
    // 經過 2.0 秒 (20,000,000 個 100ns ticks)，20 邏輯核心：
    // 77100 消耗 120,000,000 cpu ticks = 6.0 執行緒 = 30.0% CPU；GPU enc 消耗 16,000,000 ticks = 80.0%，dec 消耗 7,000,000 ticks = 35.0%
    // 79224 (純音訊) 消耗 20,000,000 cpu ticks = 1.0 執行緒 = 5.0% CPU；無 GPU context = 0.0% GPU
    const curr = {
      wall: '639317916820000000',
      procs: {
        '77100': { cpu: '220000000', mem: 420 * 1024 * 1024 },
        '79224': { cpu: '40000000', mem: 36 * 1024 * 1024 },
      },
      gpu: {
        '77100': { ts: '134406680020000000', enc: '66000000', dec: '27000000', core: '5000000', copy: '0' },
      },
    };
    const delta = computeWindowsTelemetryDelta(prev, curr, 20);
    const encStat = delta.get(77100);
    expect(encStat.cpuPercent).toBeCloseTo(30.0, 2);
    expect(encStat.cpuThreads).toBeCloseTo(6.0, 2);
    expect(encStat.gpuPercent).toBeCloseTo(80.0, 2);
    expect(encStat.gpuEngineLabel).toBe('硬解+硬編');

    const waveStat = delta.get(79224);
    expect(waveStat.cpuPercent).toBeCloseTo(5.0, 2);
    expect(waveStat.gpuPercent).toBe(0);

    const nv = parseNvidiaSmiCsv('NVIDIA GeForce RTX 5060 Ti, 36, 84, 42, 3753, 16311');
    expect(nv).toMatchObject({
      name: 'NVIDIA GeForce RTX 5060 Ti',
      corePercent: 36,
      encodePercent: 84,
      decodePercent: 42,
    });

    expect(summarizeFFmpegHardware([
      '-y', '-hwaccel', 'cuda', '-i', 'in.mp4', '-vf', 'scale_cuda=-2:720', '-c:v', 'h264_nvenc', 'out.mp4',
    ])).toBe('NVDEC 硬解 + CUDA 縮放 → GPU NVENC 硬編');
    expect(summarizeFFmpegHardware([
      '-y', '-threads', '1', '-i', 'in.mov', '-vn', '-c:a', 'pcm_s16le', 'pipe:1',
    ])).toBe('純音訊精確解碼 (I/O 導向)');
  });

  it('正確解析 Windows tasklist CSV 與 POSIX ps 輸出', () => {
    const csv = '"mpv.exe","61020","Console","1","1,094,700 K"\r\n"ffmpeg.exe","77100","Console","1","373,600 K"\r\n';
    const winMap = parseTasklistCsv(csv, [61020, 77100]);
    expect(winMap.get(61020)?.memoryBytes).toBe(1094700 * 1024);
    expect(winMap.get(77100)?.memoryBytes).toBe(373600 * 1024);

    const ps = ' 61020  4.5 524288\n 77100 185.2 262144\n';
    const posixMap = parsePosixPs(ps, [61020, 77100]);
    expect(posixMap.get(61020)).toEqual({ cpuPercent: 4.5, memoryBytes: 524288 * 1024 });
    expect(posixMap.get(77100)).toEqual({ cpuPercent: 185.2, memoryBytes: 262144 * 1024 });
  });

  it('前端監看對話框呈現語意表格、每 2 秒自動更新，並在關閉後立即停止輪詢', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const processes = vi.fn()
      .mockResolvedValueOnce({
        count: 2,
        logicalCores: 20,
        totalCpuPercent: 46.2,
        totalCpuThreads: 9.24,
        totalGpuPercent: 84,
        gpuSummary: {
          name: 'NVIDIA GeForce RTX 5060 Ti',
          corePercent: 22,
          encodePercent: 84,
          decodePercent: 38,
          memoryUsedBytes: 3800 * 1024 * 1024,
          memoryTotalBytes: 16311 * 1024 * 1024,
        },
        totalMemoryBytes: 300 * 1024 * 1024,
        processes: [
          { pid: 100, group: 'app', displayName: 'SUB Tool_主視窗介面', cpuPercent: 1.2, gpuPercent: 0.4, gpuEngineLabel: '', memoryBytes: 200 * 1024 * 1024, detail: '主畫面' },
          { pid: 200, group: 'native', displayName: 'ffmpeg.exe_Proxy與音軌轉檔', cpuPercent: 45.0, gpuPercent: 84.0, gpuEngineLabel: '硬解+硬編', memoryBytes: 100 * 1024 * 1024, detail: 'GPU 縮放／編碼 · 55% · 16.4x / 394 fps <script>' },
        ],
      })
      .mockResolvedValue({
        count: 2,
        logicalCores: 20,
        totalCpuPercent: 52.0,
        totalCpuThreads: 10.4,
        totalGpuPercent: 91,
        totalMemoryBytes: 310 * 1024 * 1024,
        processes: [
          { pid: 100, group: 'app', displayName: 'SUB Tool_主視窗介面', cpuPercent: 0.8, gpuPercent: 0.2, gpuEngineLabel: '', memoryBytes: 205 * 1024 * 1024, detail: '主畫面' },
          { pid: 200, group: 'native', displayName: 'ffmpeg.exe_Proxy與音軌轉檔', cpuPercent: 51.2, gpuPercent: 91.0, gpuEngineLabel: '硬編', memoryBytes: 105 * 1024 * 1024, detail: 'GPU 縮放／編碼 · 90% · 18.2x / 437 fps' },
        ],
      });
    window.subtool = { isDesktop: true, processes };

    const { openProcessMonitorDialog, isProcessMonitorOpen } = await import('../src/process-monitor-dialog.js');
    let current = true;
    let onDismiss = null;
    const openModal = vi.fn((title, html, _buttons, opts) => {
      onDismiss = opts.onDismiss;
      document.body.innerHTML = `<h1>${title}</h1>${html}`;
      return { isCurrent: () => current, close: () => { current = false; onDismiss?.(); } };
    });
    const closeModal = vi.fn(() => { current = false; onDismiss?.(); });

    await openProcessMonitorDialog({ openModal, closeModal, showToast: vi.fn() });
    expect(isProcessMonitorOpen()).toBe(true);
    expect(processes).toHaveBeenCalledTimes(1);
    expect(document.getElementById('procTableCaption')?.textContent).toContain('共 2 個處理程序');
    expect(document.getElementById('procHwGrid')?.textContent).toContain('NVIDIA GeForce RTX 5060 Ti');
    expect(document.getElementById('procHwGrid')?.textContent).toContain('硬編(ENC) 84%');
    expect(document.getElementById('procHwGrid')?.textContent).toContain('9.2 / 20 邏輯執行緒');
    const headers = [...document.querySelectorAll('#procTableBody th[scope="row"]')].map(el => el.textContent);
    expect(headers).toEqual(['SUB Tool_主視窗介面', 'ffmpeg.exe_Proxy與音軌轉檔']);
    expect(document.querySelector('#procTableBody script')).toBeNull();
    expect(document.getElementById('procTableBody')?.textContent).toContain('45.0%');
    expect(document.getElementById('procTableBody')?.textContent).toContain('84.0% 硬解+硬編');
    expect(document.getElementById('procTableBody')?.textContent).toContain('55% · 16.4x / 394 fps <script>');

    await vi.advanceTimersByTimeAsync(2000);
    expect(processes).toHaveBeenCalledTimes(2);
    expect(document.getElementById('procTableBody')?.textContent).toContain('90%');

    closeModal();
    expect(isProcessMonitorOpen()).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(processes).toHaveBeenCalledTimes(2);
  });
});
