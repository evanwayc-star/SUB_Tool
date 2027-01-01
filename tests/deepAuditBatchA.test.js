import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { parse } from 'acorn';
import yaml from 'js-yaml';
import { JSDOM } from 'jsdom';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

const { createCompareWindow } = require('../electron/compare-window.js');
const { createLocalResourceServer } = require('../electron/local-resource.js');
const { FileAuthority } = require('../electron/file-authority.js');
const {
  BOOLEAN_KEYS,
  MAX_KEY_ACTIONS,
  MAX_SUB_PRESETS,
  mergeRendererConfig,
  sanitizeKeyBindings,
} = require('../electron/ipc-guards.js');
const { runLocalScreenTextJob } = require('../electron/local-screen-text-engine.js');
const { createLocalVisionGpuEngine } = require('../electron/local-vision-gpu.js');
const { createFrameTextRuntime } = require('../electron/frame-text-runtime.js');
const { createDeliveryCapabilities, deliveryVideoEncoderArgs } = require('../electron/ffmpeg-execution-engine.js');
const ExportLease = require('../electron/export-lease.js');
const { createExportAdmission, createExportQueue } = require('../electron/export-queue.js');
const QueueStore = require('../electron/queue-store.js');
const { createFileCommitCoordinator } = require('../electron/file-commit-coordinator.js');
const { writeDirectoryFiles } = require('../electron/directory-output.js');
const { createNativeFileDialogRunner } = require('../electron/native-file-dialog.js');

const tempDirs = [];
function makeTmp(prefix = 'subtool-batch-a-') {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function createMockIpcRenderer() {
  const emitter = new EventEmitter();
  const ipcRenderer = {
    __isRawIpcRenderer: true,
    invoke: vi.fn(async () => ({})),
    send: vi.fn(),
    sendSync: vi.fn(() => 30),
    on: vi.fn((channel, listener) => {
      emitter.on(channel, listener);
      return ipcRenderer;
    }),
    removeListener: vi.fn((channel, listener) => {
      emitter.removeListener(channel, listener);
      return ipcRenderer;
    }),
    removeAllListeners: vi.fn(channel => {
      emitter.removeAllListeners(channel);
      return ipcRenderer;
    }),
  };
  return { emitter, ipcRenderer };
}

function loadPreloadInVm(relPath, exposedKey) {
  const { emitter, ipcRenderer } = createMockIpcRenderer();
  let exposed = null;
  const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  vm.runInNewContext(code, {
    require: name => {
      if (name !== 'electron') throw new Error(`unexpected require(${name}) in ${relPath}`);
      return {
        contextBridge: {
          exposeInMainWorld: (key, api) => {
            if (key === exposedKey) exposed = api;
          },
        },
        ipcRenderer,
        webUtils: { getPathForFile: f => f?.__trustedPath || null },
      };
    },
    process: { platform: process.platform },
    ArrayBuffer,
    Uint8Array,
    Float32Array,
    Promise,
    TypeError,
    RangeError,
    Error,
    Map,
    Number,
  });
  expect(exposed).toBeTruthy();
  return { api: exposed, emitter, ipcRenderer };
}

function makeTinyPngBase64() {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(255);
  return PNG.sync.write(png).toString('base64');
}

describe('Batch A 深度稽核修復回歸測試', () => {
  describe('[H-1] Preload 不洩漏 ipcRenderer、IPC sender 嚴格邊界與視窗 sandbox', () => {
    it('preload / compare-preload / queue-preload 所有 on* 監聽器皆驗證 callback、回傳取消函式且絕不洩漏 ipcRenderer', () => {
      const mainPreload = loadPreloadInVm('electron/preload.js', 'subtool');
      const mainListeners = [
        ['onSceneCutProgress', 'video:scene-cuts-progress', { pct: 50 }],
        ['onAudioNormalizeProgress', 'audio:normalize-progress', { pct: 20 }],
        ['onScreenTextProgress', 'ocr:progress', { progress: 0.4 }],
        ['onPaddleServerProgress', 'ocr:server-model-progress', { percent: 0.8 }],
        ['onCompareCommand', 'compare:command', { type: 'seek', time: 1.5 }],
        ['onCompareClosed', 'compare:closed', undefined],
        ['onMixerCommand', 'mixer:command', { type: 'dock' }],
        ['onMixerClosed', 'mixer:closed', undefined],
        ['onAppRequestClose', 'app:request-close', undefined],
        ['onMacEditAction', 'app:mac-edit-action', 'undo'],
        ['onOpenFile', 'app:open-file', 'C:/test.subtool'],
        ['onQueueStatus', 'queue-status', { liveCount: 1 }],
        ['onProgress', 'task-progress', { pct: 80 }],
      ];

      for (const [method, channel, samplePayload] of mainListeners) {
        const noopUnsub = mainPreload.api[method](null);
        expect(typeof noopUnsub).toBe('function');
        expect(noopUnsub).not.toBe(mainPreload.ipcRenderer);
        expect(() => noopUnsub()).not.toThrow();

        const received = [];
        const unsub = mainPreload.api[method]((...args) => received.push(args));
        expect(typeof unsub).toBe('function');
        expect(unsub).not.toBe(mainPreload.ipcRenderer);
        expect(unsub.__isRawIpcRenderer).toBeUndefined();

        const fakeEvent = { sender: { secret: true } };
        mainPreload.emitter.emit(channel, fakeEvent, samplePayload);
        expect(received.length).toBeGreaterThanOrEqual(1);
        expect(received.at(-1)[0]).not.toBe(fakeEvent);
        if (samplePayload !== undefined) {
          expect(received.at(-1)[0]).toEqual(samplePayload);
        }

        const countBeforeUnsub = received.length;
        unsub();
        mainPreload.emitter.emit(channel, fakeEvent, samplePayload);
        expect(received.length).toBe(countBeforeUnsub);
      }

      // mpv.onEvent
      expect(typeof mainPreload.api.mpv.onEvent(null)).toBe('function');
      const mpvEvents = [];
      const unsubMpv = mainPreload.api.mpv.onEvent(ev => mpvEvents.push(ev));
      expect(typeof unsubMpv).toBe('function');
      expect(unsubMpv).not.toBe(mainPreload.ipcRenderer);
      mainPreload.emitter.emit('mpv:event', { sender: {} }, { event: 'file-loaded' });
      expect(mpvEvents).toEqual([{ event: 'file-loaded' }]);
      unsubMpv();
      mainPreload.emitter.emit('mpv:event', { sender: {} }, { event: 'end-file' });
      expect(mpvEvents).toHaveLength(1);

      // compare-preload
      const comparePreload = loadPreloadInVm('electron/compare-preload.js', 'subtool');
      expect(typeof comparePreload.api.onUpdateData('not-fn')).toBe('function');
      const compareUpdates = [];
      const unsubCompare = comparePreload.api.onUpdateData(d => compareUpdates.push(d));
      expect(typeof unsubCompare).toBe('function');
      expect(unsubCompare).not.toBe(comparePreload.ipcRenderer);
      comparePreload.emitter.emit('compare:update-data', { sender: {} }, { revision: 3 });
      expect(compareUpdates).toEqual([{ revision: 3 }]);
      unsubCompare();
      comparePreload.emitter.emit('compare:update-data', { sender: {} }, { revision: 4 });
      expect(compareUpdates).toHaveLength(1);

      // mixer-preload
      const mixerPreload = loadPreloadInVm('electron/mixer-preload.js', 'subtool');
      expect(typeof mixerPreload.api.onState('not-fn')).toBe('function');
      expect(typeof mixerPreload.api.onLevels('not-fn')).toBe('function');
      const mixerStates = [];
      const unsubMixerState = mixerPreload.api.onState(d => mixerStates.push(d));
      expect(unsubMixerState).not.toBe(mixerPreload.ipcRenderer);
      mixerPreload.emitter.emit('mixer:state', { sender: {} }, { busCount: 8 });
      expect(mixerStates).toEqual([{ busCount: 8 }]);
      unsubMixerState();
      mixerPreload.emitter.emit('mixer:state', { sender: {} }, { busCount: 10 });
      expect(mixerStates).toHaveLength(1);

      // queue-preload
      const queuePreload = loadPreloadInVm('electron/queue-preload.js', 'queueAPI');
      expect(typeof queuePreload.api.onUpdate(undefined)).toBe('function');
      let queueTicks = 0;
      const unsubQueue = queuePreload.api.onUpdate(() => { queueTicks++; });
      expect(typeof unsubQueue).toBe('function');
      expect(unsubQueue).not.toBe(queuePreload.ipcRenderer);
      queuePreload.emitter.emit('queue:update', { sender: {} });
      expect(queueTicks).toBe(1);
      unsubQueue();
      queuePreload.emitter.emit('queue:update', { sender: {} });
      expect(queueTicks).toBe(1);
    });

    it('main.js 對主視窗專屬 IPC 拒絕佇列／比對／未知視窗 sender，佇列 IPC 僅允許主視窗與佇列視窗', async () => {
      const source = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
      const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });

      const helperNodes = ast.body.filter(node =>
        node.type === 'FunctionDeclaration' && ['isMainWindowSender', 'isQueueWindowSender'].includes(node.id?.name));
      expect(helperNodes).toHaveLength(2);

      const handleNodes = ast.body.filter(node =>
        node.type === 'ExpressionStatement'
        && node.expression?.callee?.object?.name === 'ipcMain'
        && node.expression.callee.property?.name === 'handle');

      const mainSender = { id: 1, mainFrame: {}, isDestroyed: () => false };
      const queueSender = { id: 2, mainFrame: {}, isDestroyed: () => false };
      const compareSender = { id: 3, mainFrame: {}, isDestroyed: () => false };

      const handlers = new Map();
      const spies = {
        authorizeDropped: vi.fn(() => true),
        openProject: vi.fn(async () => ({ ok: true })),
        keysUpdate: vi.fn(),
        settingsUpdate: vi.fn(),
        mpvQuit: vi.fn(() => true),
        queuePause: vi.fn(),
        queueJobs: vi.fn(() => []),
        cacheClear: vi.fn(async () => ({ bytes: 0 })),
        dialogOpen: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      };

      const selectedChannels = new Set([
        'fs:authorizeDroppedFile',
        'project:openDroppedFile',
        'app:close',
        'keys:save',
        'config:save',
        'mpv:quit',
        'mpv:seek',
        'fs:stat',
        'dialog:openMedia',
        'ffmpeg:stopExport',
        'audio:meterStop',
        'speech:compressAudio',
        'cache:clearAll',
        'queue:pause',
        'queue:getAll',
        'queue:stopJob',
      ]);

      const targetNodes = handleNodes.filter(n => selectedChannels.has(n.expression.arguments[0]?.value));
      expect(targetNodes).toHaveLength(selectedChannels.size);

      const ctx = {
        mainWin: { isDestroyed: () => false, webContents: mainSender, close: vi.fn() },
        queueWin: { isDestroyed: () => false, webContents: queueSender, close: vi.fn() },
        compareWindow: { close: vi.fn() },
        _quitAfterMainClose: false,
        _allowMainWindowClose: false,
        _allowQueueWindowClose: false,
        _nativeFileDialogBusy: false,
        FFMPEG: 'ffmpeg',
        JOB_STATUS: { QUEUED: 'queued', RUNNING: 'running' },
        DELIVERY_FORMAT_PRESETS: [],
        MP3_BITRATES: [192],
        ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
        authorizeDroppedMediaPath: spies.authorizeDropped,
        projectWorkspace: { open: spies.openProject },
        keysFile: { update: spies.keysUpdate },
        settingsFile: { update: spies.settingsUpdate },
        sanitizeKeyBindings,
        mergeRendererConfig,
        mpvHost: { quit: spies.mpvQuit, seek: vi.fn(() => true) },
        fileAuthority: {
          canStat: () => true,
          grantTrustedFile: vi.fn(),
          grantScreenshotDirectory: vi.fn(),
        },
        fs,
        path,
        BrowserWindow: { fromWebContents: () => null },
        showIsolatedOpenDialog: spies.dialogOpen,
        resolveLastDir: async () => undefined,
        rememberDir: vi.fn(),
        QueueManager: {
          liveWorkCount: () => 0,
          activeJob: () => null,
          activeJobIds: () => [],
          stopJob: vi.fn(() => true),
          setPaused: spies.queuePause,
          jobs: spies.queueJobs,
          isPaused: false,
          concurrency: 1,
        },
        QueueHistory: { audioSummary: () => '' },
        deliverySizeLabel: () => '',
        nativeAudioMeter: { stop: vi.fn(() => true) },
        speechCompressionRuntime: { compress: vi.fn(async () => new Uint8Array(8)) },
        requireReadablePath: () => {},
        mediaIntakeRuntime: { clearSource: spies.cacheClear },
        console: { warn() {}, error() {} },
        Error,
        TypeError,
        RangeError,
        Number,
      };

      vm.runInNewContext(
        [...helperNodes, ...targetNodes].map(n => source.slice(n.start, n.end)).join('\n'),
        ctx,
      );

      // 主視窗專屬 IPC：佇列視窗與比對視窗皆必須被阻擋
      for (const badSender of [queueSender, compareSender]) {
        expect(() => handlers.get('fs:authorizeDroppedFile')({ sender: badSender }, 'C:/a.mp4')).toThrow(/未授權/);
        expect(() => handlers.get('project:openDroppedFile')({ sender: badSender }, 'C:/a.subtool')).toThrow(/未授權/);
        expect(handlers.get('app:close')({ sender: badSender })).toBe(false);
        expect(() => handlers.get('keys:save')({ sender: badSender }, { playPause: [{ key: 'k' }] })).toThrow(/未授權/);
        expect(() => handlers.get('config:save')({ sender: badSender }, { safeFrame: true })).toThrow(/未授權/);
        expect(() => handlers.get('mpv:quit')({ sender: badSender })).toThrow(/未授權/);
        expect(() => handlers.get('mpv:seek')({ sender: badSender }, 1, {})).toThrow(/未授權/);
        expect(() => handlers.get('fs:stat')({ sender: badSender }, 'C:/a.mp4')).toThrow(/未授權/);
        await expect(handlers.get('dialog:openMedia')({ sender: badSender })).rejects.toThrow(/未授權/);
        expect(() => handlers.get('ffmpeg:stopExport')({ sender: badSender }, 'job-1')).toThrow(/未授權/);
        expect(() => handlers.get('audio:meterStop')({ sender: badSender })).toThrow(/未授權/);
        await expect(handlers.get('speech:compressAudio')({ sender: badSender }, {})).rejects.toThrow(/未授權/);
        expect(() => handlers.get('cache:clearAll')({ sender: badSender }, 'C:/a.mp4')).toThrow(/未授權/);
      }
      expect(spies.authorizeDropped).not.toHaveBeenCalled();
      expect(spies.openProject).not.toHaveBeenCalled();
      expect(spies.keysUpdate).not.toHaveBeenCalled();
      expect(spies.settingsUpdate).not.toHaveBeenCalled();
      expect(spies.mpvQuit).not.toHaveBeenCalled();

      // 主視窗 sender 正常放行
      expect(handlers.get('keys:save')({ sender: mainSender }, { playPause: [{ key: 'k' }] })).toBe(true);
      expect(spies.keysUpdate).toHaveBeenCalledTimes(1);
      expect(handlers.get('config:save')({ sender: mainSender }, { safeFrame: true })).toBe(true);
      expect(spies.settingsUpdate).toHaveBeenCalledTimes(1);
      expect(handlers.get('mpv:quit')({ sender: mainSender })).toBe(true);
      expect(spies.mpvQuit).toHaveBeenCalledTimes(1);

      // 佇列操作 IPC：拒絕比對視窗，放行主視窗與佇列視窗
      expect(() => handlers.get('queue:pause')({ sender: compareSender }, true)).toThrow(/未授權/);
      expect(() => handlers.get('queue:getAll')({ sender: compareSender })).toThrow(/未授權/);
      expect(() => handlers.get('queue:stopJob')({ sender: compareSender }, 'j1')).toThrow(/未授權/);
      expect(spies.queuePause).not.toHaveBeenCalled();

      handlers.get('queue:pause')({ sender: queueSender }, true);
      handlers.get('queue:pause')({ sender: mainSender }, false);
      expect(spies.queuePause).toHaveBeenCalledTimes(2);
      expect(handlers.get('queue:getAll')({ sender: queueSender })).toMatchObject({ isPaused: false, concurrency: 1 });
    });

    it('compareWindow 與 queueWin 皆強制啟用 sandbox: true', () => {
      let capturedOpts = null;
      const cw = createCompareWindow({
        document: '/app/compare.html',
        preload: '/app/compare-preload.js',
        protectWindow: () => {},
        onClosed: () => {},
        createWindow(opts) {
          capturedOpts = opts;
          return Object.assign(new EventEmitter(), {
            isDestroyed: () => false,
            isMinimized: () => false,
            setMenu: () => {},
            loadFile: () => {},
            webContents: Object.assign(new EventEmitter(), { send: () => {} }),
          });
        },
      });
      cw.open({ rows: [] });
      expect(capturedOpts.webPreferences).toMatchObject({
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      });

      const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
      const queueFnBlock = mainSrc.slice(
        mainSrc.indexOf('function openQueueWindow()'),
        mainSrc.indexOf('function queueWindowCloseEndsApp()'),
      );
      expect(queueFnBlock).toMatch(/preload:\s*path\.join\(__dirname,\s*['"]queue-preload\.js['"]\)/);
      expect(queueFnBlock).toMatch(/sandbox:\s*true/);
    });
  });

  describe('[H-2] macOS/Linux 畫面文字辨識 ffmpeg 子程序終止與 stdout 管線防死鎖', () => {
    it('screen-text-runtime terminateWorker 在非 Windows 平台遇 process.kill(-pid) 拋出 ESRCH 時仍補呼叫 child.kill(SIGKILL)', async () => {
      const src = fs.readFileSync(path.join(ROOT, 'electron/screen-text-runtime.js'), 'utf8');
      const start = src.indexOf('function terminateWorker(child)');
      const end = src.indexOf('\nfunction readCues(', start);
      const fnCode = src.slice(start, end);

      const processKill = vi.fn(() => {
        throw Object.assign(new Error('No such process group'), { code: 'ESRCH' });
      });
      const terminateWorker = vm.runInNewContext(`(${fnCode})`, {
        process: { platform: 'darwin', kill: processKill },
        Promise,
      });

      const child = { pid: 43210, kill: vi.fn() };
      await terminateWorker(child);
      expect(processKill).toHaveBeenCalledWith(-43210, 'SIGKILL');
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('streamWindowRgbFrames 在 onFrame 非同步暫停 stdout 期間遭遇取消時，finally 主動 destroy stdout 並 SIGKILL 子程序防死鎖', async () => {
      let cancelled = false;
      const tmp = makeTmp('subtool-h2-');
      const probeJson = JSON.stringify({ streams: [{ width: 64, height: 64 }] });
      const streamFrameBytes = 64 * 64 * 3;
      const textFrame = Buffer.alloc(streamFrameBytes, 10);
      for (let i = Math.floor(streamFrameBytes * 0.7); i < Math.floor(streamFrameBytes * 0.85); i += 6) {
        textFrame[i] = 250; textFrame[i + 1] = 250; textFrame[i + 2] = 250;
      }

      let ffmpegChild = null;
      const customSpawn = vi.fn(exe => {
        const child = new EventEmitter();
        child.pid = 0;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        const origDestroy = child.stdout.destroy.bind(child.stdout);
        child.stdout.destroy = vi.fn((...args) => origDestroy(...args));
        child.kill = vi.fn(() => {
          queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
        });
        if (exe === 'mock-ffprobe') {
          queueMicrotask(() => {
            child.stdout.end(Buffer.from(probeJson, 'utf8'));
            child.emit('close', 0);
          });
        } else {
          ffmpegChild = child;
          queueMicrotask(() => {
            // 送出有字格 + 空白格觸發 onRunComplete async Promise（內部使 stdout.pause()），不主動 end stdout！
            child.stdout.write(Buffer.concat([textFrame, textFrame, textFrame, Buffer.alloc(streamFrameBytes, 0)]));
          });
        }
        return child;
      });

      const visionGpu = {
        getBackendLabel: () => 'WebGPU',
        recognizeRgbaFrame: vi.fn(async () => {
          // 在 async 推論進行中（此時 child.stdout 處於 paused 狀態）觸發取消
          cancelled = true;
          return { lines: [], boxes: [], backend: 'WebGPU' };
        }),
      };

      await runLocalScreenTextJob({
        request: {
          path: '/tmp/v.mp4',
          start: 0,
          end: 4,
          samplesPerSecond: 10,
          frameWidth: 320,
          provider: 'local',
          model: 'ppocr-v5-mobile',
          sourceLang: 'auto',
          smartAccuracy: false,
          requestId: 'req-h2',
        },
        cacheDir: tmp,
        ffmpegPath: 'mock-ffmpeg',
        ffprobePath: 'mock-ffprobe',
        sourceEvidence: { size: 100n, mtimeNs: 1n, ino: 2n },
        visionGpu,
        spawnChild: customSpawn,
        isCancelled: () => cancelled,
      });

      expect(ffmpegChild).toBeTruthy();
      expect(ffmpegChild.stdout.destroy).toHaveBeenCalled();
      expect(ffmpegChild.kill).toHaveBeenCalledWith('SIGKILL');
    });
  });

  describe('[H-3, L-7 & M-1] GitHub Actions release-mac.yml 與 ci.yml 契約驗證', () => {
    it('release-mac.yml 先在 Ubuntu 檢查條件並排開進行中 CI macOS 驗證，再於預設即時可用的 macos-15-intel（可切換 runner）核對版號、共用 Cargo 快取並冪等上傳單一 DMG', () => {
      const raw = fs.readFileSync(path.join(ROOT, '.github/workflows/release-mac.yml'), 'utf8');
      const doc = yaml.load(raw);
      expect(doc.permissions).toEqual({ contents: 'write', actions: 'read' });

      const prepareJob = doc.jobs.prepare;
      expect(prepareJob['runs-on']).toBe('ubuntu-latest');
      const checkStep = prepareJob.steps.find(s => s.id === 'check');
      expect(checkStep.run).toContain('--json isDraft,isPrerelease,assets');
      expect(checkStep.run).toContain('IS_DRAFT');
      expect(checkStep.run).toContain('IS_PRERELEASE');
      expect(checkStep.run).toContain('^SUB[ .]Tool-${ESCAPED_VERSION}-mac-arm64\\\\.dmg$');
      expect(checkStep.run).not.toContain('HAS_ZIP');

      const waitStep = prepareJob.steps.find(s => s.run?.includes('workflows/ci.yml/runs'));
      expect(waitStep).toBeTruthy();
      expect(waitStep.run).toContain('MAX_WAIT_SECONDS=');
      expect(waitStep.run).toContain('test("macOS"; "i")');

      const buildJob = doc.jobs['build-and-upload-mac'];
      expect(buildJob.needs).toBe('prepare');
      expect(buildJob.if).toContain("needs.prepare.outputs.skip != 'true'");
      expect(buildJob['runs-on']).toBe("${{ inputs.runner || 'macos-15-intel' }}");
      expect(doc.on.workflow_dispatch.inputs.runner.default).toBe('macos-15-intel');
      const steps = buildJob.steps;

      // 實證該正則同時命中空白與 GitHub 正規化句點，且絕不誤配舊版或其他附件
      const ver = '10.3.9'.replace(/\./g, '\\.');
      const dmgRe = new RegExp(`^SUB[ .]Tool-${ver}-mac-arm64\\.dmg$`);
      expect(dmgRe.test('SUB Tool-10.3.9-mac-arm64.dmg')).toBe(true);
      expect(dmgRe.test('SUB.Tool-10.3.9-mac-arm64.dmg')).toBe(true);
      expect(dmgRe.test('SUB.Tool-10.3.8-mac-arm64.dmg')).toBe(false);
      expect(dmgRe.test('SUB.Tool.Setup.10.3.9.exe')).toBe(false);

      const verStep = steps.find(s => s.name?.includes('package-lock.json'));
      expect(verStep).toBeTruthy();
      expect(verStep.run).toContain("require('./package-lock.json').version");
      expect(verStep.run).toContain("packages?.['']?.version");

      const cacheStep = steps.find(s => s.uses === 'actions/cache@v5');
      expect(cacheStep).toBeTruthy();
      expect(cacheStep.with.path).toContain('electron/card-vision/target');

      expect(steps.some(s => s.run?.includes('npm run test:card-vision'))).toBe(true);
      expect(steps.some(s => s.run?.includes('native:prepare:frame-ocr'))).toBe(false);

      const uploadStep = steps.at(-1);
      expect(uploadStep.run).toContain('gh release delete-asset "$TAG" "$ASSET_NAME" -R "$GITHUB_REPOSITORY" --yes');
      expect(uploadStep.run).not.toContain('--clobber');
      expect(uploadStep.run).toContain('UPLOAD_FILES=()');
    });

    it('ci.yml 具備最小權限、concurrency 搶占取消、paths-ignore、合理 timeout-minutes 與 Node 24 Cargo 快取', () => {
      const raw = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
      const doc = yaml.load(raw);

      expect(doc.permissions).toEqual({ contents: 'read' });
      expect(doc.concurrency).toEqual({
        group: 'ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
        'cancel-in-progress': true,
      });
      expect(doc.on.push['paths-ignore']).toEqual(['docs/**', '*.md', '.github/workflows/release-mac.yml']);
      expect(doc.on.pull_request['paths-ignore']).toEqual(['docs/**', '*.md', '.github/workflows/release-mac.yml']);

      expect(doc.jobs.portable['timeout-minutes']).toBe(20);
      expect(doc.jobs['windows-desktop']['timeout-minutes']).toBe(45);
      expect(doc.jobs['macos-arm64']['runs-on']).toBe('macos-15-intel');
      expect(doc.jobs['macos-arm64']['timeout-minutes']).toBe(35);

      for (const jobName of ['windows-desktop', 'macos-arm64']) {
        const cacheStep = doc.jobs[jobName].steps.find(s => s.uses === 'actions/cache@v5');
        expect(cacheStep).toBeTruthy();
        expect(cacheStep.with.path).toContain('electron/card-vision/target');
      }
    });
  });

  describe('[M-2] mpv:setImageGuide 結構化 DOM 渲染、hostWin/guideWin sandbox 與 guidePath 撤銷', () => {
    it('MPV_GUIDE_HTML 徹底移除 innerHTML，以 DOM API 渲染結構化圖片疊層與時間碼浮水印並攔截 XSS / 非法協定', () => {
      const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
      const decl = mainSrc.match(/(const MPV_GUIDE_HTML = (?:String\.raw)?`[\s\S]*?`;)\s*\/\* Windows/);
      expect(decl).not.toBeNull();
      // 必須以 JS 實際求值後的字串建立 JSDOM，防止一般 template literal 吞掉跳脫字元導致執行期 SyntaxError
      const html = new Function(`${decl[1]}\nreturn MPV_GUIDE_HTML;`)();
      expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);

      const dom = new JSDOM(html, { runScripts: 'dangerously' });
      try {
        expect(typeof dom.window.setTimecodeWatermark).toBe('function');
        dom.window.setTimecodeWatermark('00:22:16:12', { x: 40, y: 10, w: 1280, h: 720 });
        const tcEl = dom.window.document.getElementById('timecodeWatermark');
        const tcVal = dom.window.document.getElementById('timecodeWatermarkValue');
        expect(tcEl.classList.contains('visible')).toBe(true);
        expect(tcVal.textContent).toBe('00:22:16:12');
        expect(tcEl.style.left).toBe('50px'); // 40 + round(720 * 0.014 = 10)
        expect(tcEl.style.top).toBe('20px');  // 10 + 10
        dom.window.setTimecodeWatermark('', null);
        expect(tcEl.classList.contains('visible')).toBe(false);
        const tokenUrl = `subtool-local://resource/${'a1b2c3'.repeat(8)}`;
        dom.window.setImages([
          {
            id: 'clip-1',
            selected: true,
            box: { x: 12.5, y: 24, w: 320, h: 180 },
            opacity: 0.75,
            src: tokenUrl,
            hidden: false,
            crop: [2, 4.5, 2, 4.5],
            handles: {
              nw: { left: 0, top: 0 },
              ne: { left: 310, top: 0 },
              sw: { left: 0, top: 170 },
              se: { left: 310, top: 170 },
            },
          },
          {
            id: 'evil-clip',
            selected: false,
            box: { x: 0, y: 0, w: 50, h: 50 },
            opacity: 1,
            src: 'javascript:window.__xss=1',
            hidden: true,
            crop: [0, 0, 0, 0],
          },
        ], { x: 10, y: 20, w: 1280, h: 720 });

        const wrap1 = dom.window.document.querySelector('[data-id="clip-1"]');
        expect(wrap1.classList.contains('img-wrap')).toBe(true);
        expect(wrap1.classList.contains('selected')).toBe(true);
        expect(wrap1.style.left).toBe('12.5px');
        expect(wrap1.style.opacity).toBe('0.75');
        const img1 = wrap1.querySelector('img');
        expect(img1.getAttribute('src')).toBe(tokenUrl);
        expect(img1.style.visibility).toBe('visible');
        expect(img1.style.clipPath).toBe('inset(2px 4.5px 2px 4.5px)');
        expect(wrap1.querySelector('.rh-se').style.left).toBe('310px');

        const evilWrap = dom.window.document.querySelector('[data-id="evil-clip"]');
        expect(evilWrap.querySelector('img').getAttribute('src')).toBeNull();
        expect(evilWrap.querySelector('img').style.visibility).toBe('hidden');

        // 嘗試餵入惡意 HTML 字串：不得執行 script 或插入 script/onerror
        dom.window.setImages('<script>window.__xss=2</script><div class="img-wrap" data-id="x"><img src="https://evil.test/track.png" onerror="window.__xss=3"></div>', { x: 0, y: 0, w: 100, h: 100 });
        expect(dom.window.__xss).toBeUndefined();
        expect(dom.window.document.querySelectorAll('script')).toHaveLength(1); // 僅原本內建 script
        const xImg = dom.window.document.querySelector('[data-id="x"] img');
        expect(xImg.getAttribute('src')).toBeNull();
        expect(xImg.getAttribute('onerror')).toBeNull();
      } finally {
        dom.window.close();
      }
    });

    it('mpv-host 為 hostWin/guideWin 設 sandbox: true，並於 quit() 透過 localResourceServer 撤銷 guidePath', async () => {
      const { createMpvHost } = require('../electron/mpv-host.js');
      const tmp = makeTmp('subtool-mpv-m2-');
      let beforeReqHook = null;
      const resourceServer = createLocalResourceServer({
        fileAuthority: new FileAuthority(),
        protocolModule: { handle: () => {} },
        sessionModule: {
          defaultSession: {
            webRequest: { onBeforeRequest: (_filter, cb) => { beforeReqHook = cb; } },
          },
        },
        ResponseClass: globalThis.Response,
      });
      resourceServer.install();

      const createdWindows = [];
      class FakeBrowserWindow {
        constructor(opts) {
          this.options = opts;
          this.destroyed = false;
          this.webContents = {
            executeJavaScript: vi.fn(async () => {}),
            setZoomFactor: vi.fn(),
          };
          createdWindows.push(this);
        }
        isDestroyed() { return this.destroyed; }
        getNativeWindowHandle() { return Buffer.alloc(8, 1); }
        setIgnoreMouseEvents() {}
        setMenu() {}
        loadURL() { return Promise.resolve(); }
        setBounds() {}
        setShape() {}
        show() {}
        showInactive() {}
        hide() {}
        moveTop() {}
        destroy() { this.destroyed = true; }
      }

      let entryId = 0;
      let loadedPath = '';
      const host = createMpvHost({
        BrowserWindow: FakeBrowserWindow,
        allowInternalDocument: f => resourceServer.allowInternalDocument(f),
        revokeInternalDocument: f => resourceServer.revokeInternalDocument(f),
        getMainWindow: () => ({ isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0 }) }),
        supported: () => true,
        findExecutable: () => 'C:/mpv.exe',
        fontsDir: () => null,
        ensureTmp: () => {},
        tmpDir: tmp,
        guideHtml: '<!doctype html><html><body></body></html>',
        fs,
        path,
        url: { pathToFileURL },
        describeSource: async () => ({ duration: 10, video: { fps: 24 }, audio: [] }),
        spawn: () => {
          const child = new EventEmitter();
          child.pid = 7777;
          child.kill = vi.fn(() => child.emit('close', 0));
          return child;
        },
        createConnection: () => {
          const sock = new EventEmitter();
          sock.destroy = vi.fn(() => sock.emit('close'));
          sock.write = raw => {
            for (const line of raw.trim().split('\n')) {
              const msg = JSON.parse(line);
              const [cmd, prop] = msg.command;
              if (cmd === 'loadfile') {
                loadedPath = msg.command[1];
                const id = ++entryId;
                queueMicrotask(() => sock.emit('data', Buffer.from(
                  JSON.stringify({ event: 'start-file', playlist_entry_id: id }) + '\n'
                  + '{"event":"file-loaded"}\n{"event":"playback-restart"}\n',
                )));
              }
              if (typeof msg.request_id !== 'number') continue;
              const data = cmd === 'loadfile' ? { playlist_entry_id: entryId }
                : prop === 'path' ? loadedPath
                : prop === 'time-pos' ? 0
                : prop === 'pause' ? true
                : 10;
              queueMicrotask(() => sock.emit('data', Buffer.from(JSON.stringify({ request_id: msg.request_id, error: 'success', data }) + '\n')));
            }
          };
          queueMicrotask(() => sock.emit('connect'));
          return sock;
        },
      });

      await host.launch({ src: 'C:/video.mp4', bounds: { x: 0, y: 0, w: 640, h: 360 } });
      expect(createdWindows).toHaveLength(2);
      const [hostWin, guideWin] = createdWindows;
      expect(hostWin.options.webPreferences.sandbox).toBe(true);
      expect(guideWin.options.webPreferences.sandbox).toBe(true);

      const guideFiles = fs.readdirSync(tmp).filter(n => n.endsWith('.html'));
      expect(guideFiles).toHaveLength(1);
      const guideUrl = pathToFileURL(path.join(tmp, guideFiles[0])).href;

      let blockedBeforeQuit = null;
      beforeReqHook({ url: guideUrl, resourceType: 'mainFrame' }, r => { blockedBeforeQuit = r.cancel; });
      expect(blockedBeforeQuit).toBe(false);

      await host.disposeAndWait();

      let blockedAfterQuit = null;
      beforeReqHook({ url: guideUrl, resourceType: 'mainFrame' }, r => { blockedAfterQuit = r.cancel; });
      expect(blockedAfterQuit).toBe(true);
    });
  });

  describe('[M-3] local-vision-gpu 與 frame-text-runtime 啟動中 stop() 保護、sender 驗證與取消跳過佇列', () => {
    it('模型啟動中被 stop() 銷毀不寫入 gpuPermanentFailure，下次推論仍可啟動新 GPU 視窗，且拒絕偽造 sender 與通知取消舊 id', async () => {
      const ipcMain = new EventEmitter();
      const windows = [];
      let blockFirstBoot = true;
      let rejectBoot = null;

      class MockGpuWindow extends EventEmitter {
        constructor() {
          super();
          this.destroyed = false;
          this.sentMessages = [];
          this.bootScript = '';
          this.webContents = Object.assign(new EventEmitter(), {
            session: { webRequest: { onBeforeRequest: () => {} } },
            setWindowOpenHandler: () => {},
            send: vi.fn((ch, payload) => {
              this.sentMessages.push({ ch, payload });
            }),
            executeJavaScript: vi.fn(async script => {
              this.bootScript = script;
              return { backend: 'WebGPU · TestAdapter', provider: 'webgpu' };
            }),
          });
          windows.push(this);
        }
        isDestroyed() { return this.destroyed; }
        destroy() {
          this.destroyed = true;
          this.emit('closed');
          if (rejectBoot) {
            const r = rejectBoot;
            rejectBoot = null;
            r(new Error('Window destroyed during loadFile'));
          }
        }
        loadFile() {
          if (blockFirstBoot) {
            blockFirstBoot = false;
            return new Promise((_resolve, reject) => { rejectBoot = reject; });
          }
          return Promise.resolve();
        }
      }

      const engine = createLocalVisionGpuEngine({
        BrowserWindow: MockGpuWindow,
        ipcMain,
      });

      try {
        // 1. 第一次啟動卡在 loadFile 時主動呼叫 stop()
        const firstCall = engine.recognizeRgbaFrame({
          rgba: new Uint8Array(16 * 16 * 4),
          width: 16,
          height: 16,
        });
        await vi.waitFor(() => expect(windows).toHaveLength(1));
        await engine.stop();
        await expect(firstCall).rejects.toThrow();

        // 2. 第二次呼叫不可被鎖死在 CPU 模式，應建立第 2 個 GPU BrowserWindow！
        const ac = new AbortController();
        const secondCall = engine.recognizeRgbaFrame({
          rgba: new Uint8Array(16 * 16 * 4),
          width: 16,
          height: 16,
          signal: ac.signal,
        });
        await vi.waitFor(() => expect(windows).toHaveLength(2));
        await vi.waitFor(() => expect(windows[1].sentMessages.some(m => m.ch === 'subtool-gpu-ocr:request')).toBe(true));

        const reqId = windows[1].sentMessages.find(m => m.ch === 'subtool-gpu-ocr:request').payload.id;

        // 3. 偽造 sender 送出 response 必須被完全忽略
        ipcMain.emit('subtool-gpu-ocr:response', { sender: { fake: true } }, {
          id: reqId,
          result: { lines: [{ text: 'SPOOFED', confidence: 0.99 }], boxes: [], backend: 'FAKE' },
        });

        // 4. 取消請求（如 frame-text-runtime cancel 或逾時）應立即通知 gpuWin subtool-gpu-ocr:cancel 跳過舊 id
        ac.abort(new Error('使用者取消單格辨識'));
        await expect(secondCall).rejects.toThrow('使用者取消單格辨識');
        expect(windows[1].sentMessages).toContainEqual({
          ch: 'subtool-gpu-ocr:cancel',
          payload: { id: reqId },
        });

        // 5. 驗證 frame-text-runtime 單格 GPU 辨識取消時確實傳遞 abort signal 至 visionGpu
        const gpuSignals = [];
        const mockVisionGpu = {
          recognizeRgbaFrame: vi.fn(({ signal }) => new Promise((_res, rej) => {
            gpuSignals.push(signal);
            signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
          })),
        };
        const ftRuntime = createFrameTextRuntime({ visionGpu: mockVisionGpu });
        const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false });
        const ftPromise = ftRuntime.recognize(owner, {
          requestId: 'frame-1',
          pngBase64: makeTinyPngBase64(),
          languages: ['chi_tra'],
          provider: 'local',
          model: 'ppocr-v5-gpu',
        });
        await vi.waitFor(() => expect(gpuSignals).toHaveLength(1));
        expect(gpuSignals[0].aborted).toBe(false);
        await expect(ftRuntime.cancel(owner, 'frame-1')).resolves.toBe(true);
        expect(gpuSignals[0].aborted).toBe(true);
        await expect(ftPromise).rejects.toThrow('取消');
      } finally {
        await engine.stop();
      }
    });
  });

  describe('[M-4] macOS drawtext（燒入時間碼）預檢與快取', () => {
    const baseVideoSpec = {
      format: 'h264',
      outPath: '/tmp/out.mp4',
      width: 1920,
      height: 1080,
      fps: 30,
      duration: 5,
      videoKbps: 6000,
      clips: [{ type: 'clip', path: '/tmp/master.mov', in: 0, out: 5, offset: 0 }],
      timecodeWatermark: { start: '01:00:00:00' },
    };

    it('啟用 timecodeWatermark 時檢查 -filters 是否含 drawtext（支援超長輸出串流且快取結果），不支援則拋出 DELIVERY_ENCODER_UNAVAILABLE', async () => {
      const noDrawtextCalls = [];
      const capMissing = createDeliveryCapabilities({
        getFFmpegPath: () => '/opt/ffmpeg-minimal',
        encoder: {
          name: () => 'libx264',
          bitrateArgs: kbps => deliveryVideoEncoderArgs('libx264', kbps),
        },
        spawn: (_exe, args) => {
          noDrawtextCalls.push(args);
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = vi.fn();
          queueMicrotask(() => {
            if (args.includes('-filters')) {
              child.stdout.emit('data', Buffer.from('Filters:\n  .. ass  V->V\n  .. drawbox  V->V\n'));
            } else {
              child.stdout.emit('data', Buffer.from('frame=3\nout_time_us=100000\nprogress=end\n'));
            }
            child.emit('close', 0, null);
          });
          return child;
        },
      });

      await expect(capMissing.assertReady(baseVideoSpec)).rejects.toMatchObject({
        code: 'DELIVERY_ENCODER_UNAVAILABLE',
        message: expect.stringMatching(/drawtext/),
      });
      // 第二次呼叫命中快取，不再重複 spawn -filters
      await expect(capMissing.assertReady(baseVideoSpec)).rejects.toMatchObject({
        code: 'DELIVERY_ENCODER_UNAVAILABLE',
      });
      expect(noDrawtextCalls.filter(a => a.includes('-filters'))).toHaveLength(1);

      // 驗證真實超過 40KB 的 -filters 輸出（drawtext 在前段、尾段超過 20KB 其他濾鏡）不會因截斷而誤判，且快取成功
      const withDrawtextCalls = [];
      const capPresent = createDeliveryCapabilities({
        getFFmpegPath: () => '/opt/ffmpeg-full',
        encoder: {
          name: () => 'libx264',
          bitrateArgs: kbps => deliveryVideoEncoderArgs('libx264', kbps),
        },
        spawn: (_exe, args) => {
          withDrawtextCalls.push(args);
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = vi.fn();
          queueMicrotask(() => {
            if (args.includes('-filters')) {
              child.stdout.emit('data', Buffer.from('Filters:\n T.. drawtext          V->V       Draw text\n'));
              child.stdout.emit('data', Buffer.from(' ... scale             V->V       Scale video\n'.repeat(600)));
            } else {
              child.stdout.emit('data', Buffer.from('frame=3\nout_time_us=100000\nprogress=end\n'));
            }
            child.emit('close', 0, null);
          });
          return child;
        },
      });

      await expect(capPresent.assertReady(baseVideoSpec)).resolves.toBeUndefined();
      await expect(capPresent.assertReady(baseVideoSpec)).resolves.toBeUndefined();
      expect(withDrawtextCalls.filter(a => a.includes('-filters'))).toHaveLength(1);
    });
  });

  describe('[M-5] macOS 不分大小寫 APFS 卷宗輸出互斥、提交協調與批次匯出衝突偵測', () => {
    function makeMockPosixCaseFs({ caseInsensitive }) {
      let lstatCount = 0;
      const dirStat = {
        dev: 88n,
        ino: 999n,
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
      };
      const canonicalExportDir = path.resolve('/Users/Evan/Exports');
      const matchDir = p => {
        const norm = String(p).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
        return caseInsensitive
          ? norm.toLowerCase() === '/users/evan/exports'
          : norm === '/Users/Evan/Exports';
      };
      return {
        getLstatCount: () => lstatCount,
        realpathSync: Object.assign(
          p => (matchDir(p) ? canonicalExportDir : p),
          { native: p => (matchDir(p) ? canonicalExportDir : p) },
        ),
        lstatSync(p) {
          lstatCount++;
          if (matchDir(p)) return dirStat;
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        statSync(p) {
          if (matchDir(p)) return dirStat;
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      };
    }

    it('ExportLease 與 ExportQueue 在不分大小寫 APFS 摺疊檔名鍵（且快取卷宗探測），在區分大小寫卷宗保留差異', () => {
      const apfsIo = makeMockPosixCaseFs({ caseInsensitive: true });
      const ext4Io = makeMockPosixCaseFs({ caseInsensitive: false });

      const k1 = ExportLease.outputKey('/Users/Evan/Exports/Master_Cut.mp4', { io: apfsIo, platform: 'darwin' });
      const k2 = ExportLease.outputKey('/Users/Evan/Exports/master_cut.MP4', { io: apfsIo, platform: 'darwin' });
      const statsAfterTwo = apfsIo.getLstatCount();
      const k3 = ExportLease.outputKey('/Users/Evan/Exports/OTHER.mp4', { io: apfsIo, platform: 'darwin' });
      expect(k1).toBe(k2);
      expect(k1).not.toBe(k3);
      // 第三次同目錄查詢命中快取，不額外增加探測 lstatSync 次數
      expect(apfsIo.getLstatCount()).toBe(statsAfterTwo);

      const s1 = ExportLease.outputKey('/Users/Evan/Exports/Master_Cut.mp4', { io: ext4Io, platform: 'darwin' });
      const s2 = ExportLease.outputKey('/Users/Evan/Exports/master_cut.MP4', { io: ext4Io, platform: 'darwin' });
      expect(s1).not.toBe(s2);

      // 驗證佇列准入攔截同卷宗大小寫不同的重複輸出
      const jobs = [];
      const admission = createExportAdmission({
        expectedExtensionFor: () => 'mp4',
        outputKeyFor: p => ExportLease.outputKey(p, { io: apfsIo, platform: 'darwin' }),
        mergeSourcePaths: QueueStore.mergeSourcePaths,
        currentJobs: () => jobs,
        canReadSource: () => true,
        canWriteDelivery: () => true,
        isPreviewCacheMedia: () => false,
      });
      const jobA = { id: 'j1', status: 'queued', payload: { format: 'h264', outPath: '/Users/Evan/Exports/Film.mp4', clips: [] } };
      const jobB = { id: 'j2', status: 'queued', payload: { format: 'h264', outPath: '/Users/Evan/Exports/film.MP4', clips: [] } };
      jobs.push(jobA);
      expect(() => admission.assertOutputAvailable(jobB)).toThrow(/同一個輸出檔案已在匯出佇列中/);

      // 驗證 createExportQueue 內部 outputKeyOf 亦一致阻擋執行中收尾的同路徑不同大小寫工作
      const qDir = makeTmp('subtool-apfs-q-');
      let finishRunner = null;
      const queue = createExportQueue({
        dir: () => qDir,
        store: QueueStore,
        history: QueueStore.QueueHistory,
        admission,
        grantPersistedCapabilities: () => {},
        canReadSource: () => true,
        canWriteDelivery: () => true,
        isFile: () => true,
        runJob: () => new Promise(res => { finishRunner = res; }),
        onChanged: () => {},
      });
      queue.addJob({ ...jobA, createdAt: 1 });
      expect(() => queue.addJob({ ...jobB, createdAt: 2 })).toThrow();
      finishRunner?.();
    });

    it('fileCommitCoordinator 在 darwin 不分大小寫卷宗自動序列化大小寫不同但指向同一檔案的並行提交', async () => {
      const dirStat = {
        dev: 55n,
        ino: 777n,
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
      };
      const matchDir = p => String(p).replace(/\\/g, '/').toLowerCase().endsWith('/apfs_out');
      const asyncIo = {
        async realpath(p) {
          if (matchDir(p)) return path.resolve('/Apfs_Out');
          return path.resolve(p);
        },
        async lstat(p) {
          if (matchDir(p)) return dirStat;
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      };

      const coordinator = createFileCommitCoordinator({ io: asyncIo, platform: 'darwin' });
      const trace = [];
      let releaseFirst;
      const firstGate = new Promise(r => { releaseFirst = r; });

      const op1 = coordinator.withCommitTargets([path.resolve('/Apfs_Out/Caption.srt')], async () => {
        trace.push('op1:start');
        await firstGate;
        trace.push('op1:end');
      });
      const op2 = coordinator.withCommitTargets([path.resolve('/Apfs_Out/caption.SRT')], async () => {
        trace.push('op2:start');
        trace.push('op2:end');
      });

      await vi.waitFor(() => expect(trace).toEqual(['op1:start']));
      await new Promise(r => setTimeout(r, 25));
      expect(trace).toEqual(['op1:start']);
      releaseFirst();
      await Promise.all([op1, op2]);
      expect(trace).toEqual(['op1:start', 'op1:end', 'op2:start', 'op2:end']);
    });

    it('writeDirectoryFiles 在不分大小寫卷宗偵測同批次大小寫撞名並保護首檔不被靜默覆寫', () => {
      const dir = makeTmp('subtool-dir-case-');
      const files = [
        { name: 'Subtitle_CH.srt', b64: Buffer.from('第一軌繁中內容', 'utf8').toString('base64') },
        { name: 'subtitle_ch.SRT', b64: Buffer.from('撞名覆寫內容', 'utf8').toString('base64') },
      ];
      const realRoot = fs.realpathSync(dir);
      const apfsFs = {
        ...fs,
        lstatSync(target, opts) {
          if (String(target).toLowerCase() === realRoot.toLowerCase()) {
            return fs.lstatSync(realRoot, opts);
          }
          return fs.lstatSync(target, opts);
        },
        statSync(target, opts) {
          if (String(target).toLowerCase() === realRoot.toLowerCase()) {
            return fs.statSync(realRoot, opts);
          }
          return fs.statSync(target, opts);
        },
      };
      expect(ExportLease.isCaseInsensitiveDirectory(dir, { io: apfsFs, platform: 'darwin' })).toBe(true);
      const apfsResult = writeDirectoryFiles(dir, files, { fsModule: apfsFs, platform: 'darwin' });
      expect(apfsResult).toEqual({ written: 1, blocked: 1, conflicted: 1 });
      const writtenFiles = fs.readdirSync(dir);
      expect(writtenFiles).toHaveLength(1);
      expect(fs.readFileSync(path.join(dir, writtenFiles[0]), 'utf8')).toBe('第一軌繁中內容');

      // 實機檔案系統驗證：NTFS/APFS 阻擋第二筆撞名；Linux ext4 區分大小寫則允許兩檔並存
      const nativeDir = makeTmp('subtool-dir-native-');
      const nativeCaseInsensitive = ExportLease.isCaseInsensitiveDirectory(nativeDir);
      const nativeResult = writeDirectoryFiles(nativeDir, files);
      if (nativeCaseInsensitive) {
        expect(nativeResult).toEqual({ written: 1, blocked: 1, conflicted: 1 });
        expect(fs.readdirSync(nativeDir)).toHaveLength(1);
      } else {
        expect(nativeResult).toEqual({ written: 2, blocked: 0 });
        expect(fs.readdirSync(nativeDir)).toHaveLength(2);
      }
    });
  });

  describe('[M-6] keys:save 與 config:save (subPresets) 白名單淨化', () => {
    it('sanitizeKeyBindings 僅允許純物件、限制鍵數與快捷鍵長度並剝除未知污染欄位', () => {
      for (const invalid of [null, undefined, [], 'space', 123, new Date()]) {
        expect(() => sanitizeKeyBindings(invalid)).toThrow();
      }

      const tooMany = Object.fromEntries(
        Array.from({ length: MAX_KEY_ACTIONS + 1 }, (_, i) => [`act_${i}`, [{ key: 'a' }]]),
      );
      expect(() => sanitizeKeyBindings(tooMany)).toThrow(RangeError);
      expect(() => sanitizeKeyBindings({ act: 'x'.repeat(65) })).toThrow(RangeError);
      expect(() => sanitizeKeyBindings({ act: Array.from({ length: 17 }, () => ({ key: 'a' })) })).toThrow(RangeError);
      expect(() => sanitizeKeyBindings({ ['bad key!']: [{ key: 'a' }] })).toThrow(TypeError);

      const cleaned = sanitizeKeyBindings({
        playPause: [{ key: ' ', injectedField: 'evil-payload' }],
        zoomIn: [{ code: 'NumpadAdd', ctrl: true, shift: false }],
        scrub: [{ wheel: 'up', alt: true }, { midi: 'cc:1:16:inc' }],
        legacyStr: 'Space',
      });
      expect(cleaned).toEqual({
        playPause: [{ key: ' ' }],
        zoomIn: [{ code: 'NumpadAdd', ctrl: true }],
        scrub: [{ wheel: 'up', alt: true }, { midi: 'cc:1:16:inc' }],
        legacyStr: 'Space',
      });
    });

    it('mergeRendererConfig 對 subPresets 限制最多 200 筆並淨化純物件樣式欄位，且完整保留 speechIoSnap 等既有白名單', () => {
      expect(BOOLEAN_KEYS).toContain('speechIoSnap');

      const oversizedPresets = Array.from({ length: MAX_SUB_PRESETS + 35 }, (_, i) => ({
        name: `樣式-${i}`,
        group: '常用組',
        arbitraryRootSecret: 'C:/secret.subtool',
        style: {
          font: '更紗黑體',
          fontSize: 80,
          color: '#AABBCC',
          bold: true,
          align: 'center',
          evilNested: { pwn: true },
          fontSizeBad: -10,
        },
      }));
      oversizedPresets.unshift(null, 'bad', { name: '' }, { name: 'bad-style', style: ['not-obj'] });

      const merged = mergeRendererConfig({ recentProjects: [{ path: 'C:/keep.subtool' }] }, {
        speechIoSnap: true,
        speechSnapRangeFrames: 12,
        subPresets: oversizedPresets,
      });

      expect(merged.speechIoSnap).toBe(true);
      expect(merged.speechSnapRangeFrames).toBe(12);
      expect(merged.recentProjects).toEqual([{ path: 'C:/keep.subtool' }]);
      expect(merged.subPresets).toHaveLength(MAX_SUB_PRESETS);
      expect(merged.subPresets[0]).toEqual({
        name: '樣式-0',
        group: '常用組',
        style: {
          font: '更紗黑體',
          fontSize: 80,
          color: '#aabbcc',
          bold: true,
          align: 'center',
        },
      });
      expect(merged.subPresets[0].arbitraryRootSecret).toBeUndefined();
      expect(merged.subPresets[0].style.evilNested).toBeUndefined();
    });
  });

  describe('[L-5] native-file-dialog 退出清理競態防護', () => {
    it('子行程於 stdout 回傳結果後、close 前呼叫 dispose()，仍能追蹤並終止子行程、等待關閉並同步清除 workDir', async () => {
      const tmp = makeTmp('subtool-nfd-race-');
      let spawned = null;

      const runner = createNativeFileDialogRunner({
        app: { isPackaged: true },
        dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
        tempRoot: tmp,
        platform: 'win32',
        spawnImpl: () => {
          const child = new EventEmitter();
          child.pid = 5566;
          child.stdout = new EventEmitter();
          child.stdout.setEncoding = () => {};
          child.stderr = new EventEmitter();
          child.stderr.setEncoding = () => {};
          child.killed = false;
          child.exitCode = null;
          child.signalCode = null;
          child.kill = vi.fn(() => {
            child.killed = true;
            // 模擬收到 SIGKILL 後非同步關閉
            setTimeout(() => {
              child.exitCode = 0;
              child.emit('close', 0);
            }, 30);
          });
          spawned = child;
          queueMicrotask(() => {
            // 先從 stdout 送回結果（此時子行程尚未 close！）
            child.stdout.emit('data', `__SUBTOOL_DLG_JSON__:${JSON.stringify({ ok: true, result: { canceled: true, filePaths: [] } })}\n`);
          });
          return child;
        },
      });

      const dialogResult = await runner.showOpenDialog(null, { title: '測試退出競態' });
      expect(dialogResult).toEqual({ canceled: true, filePaths: [] });
      // 此刻對話框 Promise 已完成，但子行程尚未 close，暫存目錄仍在
      const helperDirsBefore = fs.readdirSync(tmp).filter(n => n.startsWith('dlg-helper-'));
      expect(helperDirsBefore).toHaveLength(1);
      expect(spawned.killed).toBe(false);

      // 立即觸發應用程式退出 dispose()
      let disposeResolved = false;
      const disposePromise = runner.dispose().then(() => { disposeResolved = true; });
      // dispose() 必須同步送出 kill，並等待 close 完成後才 resolve
      expect(spawned.kill).toHaveBeenCalledWith('SIGKILL');
      expect(disposeResolved).toBe(false);

      await disposePromise;
      expect(disposeResolved).toBe(true);
      const helperDirsAfter = fs.readdirSync(tmp).filter(n => n.startsWith('dlg-helper-'));
      expect(helperDirsAfter).toEqual([]);
    });
  });

  describe('[L-6] compare.html、mixer.html 與 queue.html 嚴格 CSP 標頭', () => {
    it.each(['electron/compare.html', 'electron/mixer.html', 'electron/queue.html'])('%s 包含完整嚴格 Content-Security-Policy meta 標籤', relPath => {
      const html = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
      const dom = new JSDOM(html);
      try {
        const meta = dom.window.document.querySelector('head meta[http-equiv="Content-Security-Policy"]');
        expect(meta).not.toBeNull();
        expect(meta.getAttribute('content')).toBe(
          "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:;",
        );
      } finally {
        dom.window.close();
      }
    });
  });
});
