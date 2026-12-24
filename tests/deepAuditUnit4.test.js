import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createLocalResourceServer } = require('../electron/local-resource.js');
const { createCompareWindow } = require('../electron/compare-window.js');
const { QueueHistory } = require('../electron/queue-store.js');
const { createMpvHost } = require('../electron/mpv-host.js');
const { createNativeFileDialogRunner } = require('../electron/native-file-dialog.js');
const { resolvePerformanceProfile } = require('../shared/performance-profile.cjs');

const mainSrc = fs.readFileSync(path.resolve('electron/main.js'), 'utf8');

function extractMainFunction(name) {
  const start = mainSrc.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let depth = 0, i = mainSrc.indexOf('{', start), end = -1;
  for (; i < mainSrc.length; i++) {
    if (mainSrc[i] === '{') depth++;
    else if (mainSrc[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  return mainSrc.slice(start, end);
}

const tempDirs = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) {
    try { fs.rmSync(tempDirs.pop(), { recursive: true, force: true }); } catch {}
  }
});

describe('Unit 4: Electron main queue confirmation, delivery updates, low-spec mode, compare window, history, dialogs, fonts', () => {
  it('electron/main.js allows queue-confirmation.html in localResourceServer so file:// loads are not blocked', () => {
    expect(mainSrc).toMatch(/allowInternalDocument\(\s*path\.join\(__dirname,\s*['"]queue-confirmation\.html['"]\)\s*\)/);
    // Also prove the real localResourceServer permits queue-confirmation.html once allowed.
    const { FileAuthority } = require('../electron/file-authority.js');
    let beforeRequestHook = null;
    const server = createLocalResourceServer({
      sessionModule: {
        defaultSession: {
          webRequest: { onBeforeRequest: (filter, cb) => { beforeRequestHook = cb; } },
          setPermissionRequestHandler: () => {},
          setPermissionCheckHandler: () => {},
        },
      },
      protocolModule: { handle: () => {} },
      ResponseClass: globalThis.Response,
      fileAuthority: new FileAuthority(),
    });
    const docPath = path.resolve('electron/queue-confirmation.html');
    server.install();
    const { pathToFileURL } = require('node:url');
    const url = pathToFileURL(docPath).href;
    const beforeAllow = [];
    beforeRequestHook({ url, resourceType: 'mainFrame' }, res => beforeAllow.push(res));
    expect(beforeAllow).toEqual([{ cancel: true }]);
    server.allowInternalDocument(docPath);
    const afterAllow = [];
    beforeRequestHook({ url, resourceType: 'mainFrame' }, res => afterAllow.push(res));
    expect(afterAllow).toEqual([{ cancel: false }]);
  });

  it('prepareQueueDeliveryUpdate strips chapters when switching to wav and rejects wav->h264 when audioPlan has no streams', () => {
    const exportPlan = require('../electron/export-plan.js');
    const ipcGuards = require('../electron/ipc-guards.js');
    const deliveryFormats = require('../shared/delivery-formats.cjs');
    const deliverySpec = require('../shared/delivery-resolution.cjs');
    const deliveryChapters = require('../shared/delivery-chapters.cjs');
    const ExportLease = require('../electron/export-lease.js');
    const fnSrc = extractMainFunction('prepareQueueDeliveryUpdate');
    const ctx = {
      JOB_STATUS: { QUEUED: 'queued' },
      ...ipcGuards,
      ...exportPlan,
      ...deliveryFormats,
      ...deliverySpec,
      ...deliveryChapters,
      ExportLease: {
        retargetOutputAuthority: (auth, nextPath) => ({ ...auth, outPath: nextPath, destinationEvidence: { identity: null } }),
        normalizeOutputPath: p => p.toLowerCase(),
      },
      _admission: { assertOutputFormat: () => {}, assertOutputAvailable: () => {} },
      fileAuthority: { restoreDeliveryFile: () => {} },
    };
    const prepareQueueDeliveryUpdate = vm.runInNewContext(`(${fnSrc})`, ctx);

    // Case A: h264 with note chapters -> wav must strip chapters so delivery-runner won't throw.
    const h264Job = {
      id: 'j1',
      status: 'queued',
      outputAuthority: { outPath: 'C:\\out\\a.mp4' },
      payload: {
        format: 'h264',
        outPath: 'C:\\out\\a.mp4',
        width: 1920,
        height: 1080,
        fps: 24,
        duration: 10,
        clips: [{ path: 'C:\\src\\a.mp4', in: 0, out: 10, offset: 0, dur: 10, vtrack: 0 }],
        chapters: [{ start: 1, title: 'Ch1', kind: 'note' }],
        audioPlan: {
          buses: [{ id: 'bus-1', inputs: [{ file: 'C:\\src\\a.mp4', sourceStream: 0, sourceChannel: 0, in: 0, out: 10, offset: 0 }] }],
          streams: [{ id: 's1', layout: 'mono', busIds: ['bus-1'] }],
        },
      },
    };
    const toWav = prepareQueueDeliveryUpdate(h264Job, { format: 'wav' });
    expect(toWav.payload.format).toBe('wav');
    expect(toWav.payload.chapters).toBeUndefined();

    // Case B: wav with empty streams -> h264 must be rejected at edit time rather than failing at runtime.
    const wavJob = {
      id: 'j2',
      status: 'queued',
      outputAuthority: { outPath: 'C:\\out\\b.wav' },
      payload: {
        format: 'wav',
        outPath: 'C:\\out\\b.wav',
        width: 1920,
        height: 1080,
        fps: 24,
        duration: 10,
        clips: [{ path: 'C:\\src\\a.mp4', in: 0, out: 10, offset: 0, dur: 10, vtrack: 0 }],
        audioPlan: {
          buses: [{ id: 'bus-1', inputs: [{ file: 'C:\\src\\a.mp4', sourceStream: 0, sourceChannel: 0, in: 0, out: 10, offset: 0 }] }],
          streams: [],
        },
      },
    };
    expect(() => prepareQueueDeliveryUpdate(wavJob, { format: 'h264' })).toThrow();
  });

  it('backgroundIngest passes performanceProfile to source-waveform-task worker and mpvHost.loadFile honors low-spec demuxer cap', async () => {
    const intakeSrc = fs.readFileSync(path.resolve('electron/media-intake-runtime.js'), 'utf8');
    const taskSrc = fs.readFileSync(path.resolve('electron/source-waveform-task.js'), 'utf8');
    expect(intakeSrc).toMatch(/performanceProfile:\s*getPerformanceProfile\(\)/);
    expect(taskSrc).toMatch(/getPerformanceProfile:\s*\(\)\s*=>\s*workerData\.performanceProfile/);

    // Behavioral check on mpvHost.loadFile applying low-spec demuxer-max-bytes (96MiB local, 192MiB network).
    const commands = [];
    let sockRef = null;
    let entryId = 0;
    let loadedPath = null;
    class FakeWin {
      constructor() {
        this.destroyed = false;
        this.webContents = { executeJavaScript: vi.fn(async () => {}), setZoomFactor: vi.fn() };
      }
      isDestroyed() { return this.destroyed; }
      getNativeWindowHandle() { return Buffer.from([1, 2, 0, 0, 0, 0, 0, 0]); }
      setIgnoreMouseEvents() {} setMenu() {} loadURL() { return Promise.resolve(); }
      setBounds() {} setShape() {} show() {} showInactive() {} hide() {} moveTop() {}
      destroy() { this.destroyed = true; }
    }
    const lowSpec = resolvePerformanceProfile({ mode: 'low-spec' });
    const host = createMpvHost({
      BrowserWindow: FakeWin,
      getMainWindow: () => ({ isDestroyed: () => false, getContentBounds: () => ({ x: 0, y: 0 }) }),
      supported: () => true,
      findExecutable: () => 'C:/mpv.exe',
      fontsDir: () => 'C:/fonts',
      getPerformanceProfile: () => lowSpec,
      ensureTmp: vi.fn(),
      tmpDir: 'C:/tmp',
      tempFiles: new Set(),
      guideHtml: '<!doctype html>',
      temporaryFiles: { create: ext => ({ file: `C:/tmp/f.${ext}` }), write: vi.fn(), stream: () => null, remove: vi.fn() },
      fs: { writeFileSync: vi.fn(), createWriteStream: () => null },
      path: { join: (...p) => p.join('/') },
      url: { pathToFileURL: p => ({ href: 'file:///' + p }) },
      log: vi.fn(),
      delay: async () => {},
      setTimer: () => 0,
      clearTimer: vi.fn(),
      describeSource: async () => ({ duration: 30, video: { fps: 24 }, audio: [] }),
      spawn: () => {
        const child = new EventEmitter();
        child.pid = 9999;
        child.kill = vi.fn(() => child.emit('close', 0));
        return child;
      },
      createConnection: () => {
        const sock = new EventEmitter();
        sockRef = sock;
        sock.destroy = vi.fn(() => sock.emit('close'));
        sock.write = raw => {
          for (const line of raw.trim().split('\n')) {
            const msg = JSON.parse(line);
            commands.push(msg.command);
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
              : prop === 'track-list' ? []
              : prop === 'path' ? loadedPath
              : prop === 'time-pos' ? 0
              : prop === 'pause' ? true
              : 30;
            queueMicrotask(() => sock.emit('data', Buffer.from(JSON.stringify({ request_id: msg.request_id, error: 'success', data }) + '\n')));
          }
        };
        queueMicrotask(() => sock.emit('connect'));
        return sock;
      },
    });
    await host.launch({ src: 'C:\\a.mp4', bounds: { x: 0, y: 0, w: 640, h: 360 } });
    commands.length = 0;
    await host.loadFile('C:\\b.mp4');
    const localCap = commands.find(c => c[0] === 'set_property' && c[1] === 'demuxer-max-bytes');
    expect(localCap?.[2]).toBe(lowSpec.mpvDemuxerLocal);
    commands.length = 0;
    await host.loadFile('\\\\NAS\\share\\c.mov');
    const netCap = commands.find(c => c[0] === 'set_property' && c[1] === 'demuxer-max-bytes');
    expect(netCap?.[2]).toBe(lowSpec.mpvDemuxerNetwork);
    await host.quit();
    void sockRef;
  });

  it('createCompareWindow exposes close() and electron/main.js closes compareWindow with mainWin', () => {
    let winClosed = false;
    const fakeWin = {
      isDestroyed: () => winClosed,
      setMenu() {},
      loadFile() {},
      close: vi.fn(() => { winClosed = true; }),
      webContents: { once() {}, send() {} },
      on() {},
    };
    const cw = createCompareWindow({
      createWindow: () => fakeWin,
      document: 'compare.html',
      preload: 'preload.js',
      protectWindow: () => {},
      onClosed: () => {},
    });
    cw.open({ rows: [] });
    expect(typeof cw.close).toBe('function');
    cw.close();
    expect(fakeWin.close).toHaveBeenCalledTimes(1);
    expect(mainSrc).toMatch(/compareWindow\??\.close\??\.\(\)|compareWindow\.close\(\)/);
  });

  it('QueueHistory handles malformed mp3Kbps entries cleanly via corrupt backup instead of throwing permanently', () => {
    const dir = makeTmp('subtool-hist-');
    const file = path.join(dir, 'history.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      entries: [
        { id: 'bad-mp3', status: 'done', completedAt: 1000, payload: { outPath: 'C:\\bad.mp3', format: 'mp3', mp3Kbps: 64 } },
      ],
    }));
    expect(() => QueueHistory.load(dir)).not.toThrow();
    const res = QueueHistory.append(dir, {
      id: 'good-mp4',
      status: 'done',
      completedAt: 2000,
      payload: { outPath: 'C:\\good.mp4', format: 'h264', width: 1920, height: 1080, fps: 24, duration: 5 },
    });
    expect(res.some(e => e.id === 'good-mp4')).toBe(true);
    const corruptBackups = fs.readdirSync(dir).filter(n => n.startsWith('history.json.corrupt-'));
    expect(corruptBackups.length).toBe(1);
  });

  it('native-file-dialog tracks multiple overlapping child processes and kills all of them on dispose()', () => {
    const children = [];
    const runner = createNativeFileDialogRunner({
      app: { getAppPath: () => process.cwd(), isPackaged: false },
      dialog: {},
      platform: 'win32',
      spawnImpl: () => {
        const c = new EventEmitter();
        c.stdout = new EventEmitter();
        c.stderr = new EventEmitter();
        c.stdout.setEncoding = () => {};
        c.stderr.setEncoding = () => {};
        c.killed = false;
        c.pid = 1000 + children.length;
        c.kill = vi.fn(() => { c.killed = true; });
        children.push(c);
        return c;
      },
    });
    const p1 = runner.showSaveDialog(null, { title: 'A' });
    const p2 = runner.showSaveDialog(null, { title: 'B' });
    runner.dispose();
    expect(children.length).toBe(2);
    expect(children[0].kill).toHaveBeenCalled();
    expect(children[1].kill).toHaveBeenCalled();
    for (const c of children) c.emit('close', 0);
    return Promise.all([p1, p2]);
  });

  it('_findExportTimecodeFont searches all fontsRoots and syncs missing bundled font files at file level', () => {
    const userDir = makeTmp('subtool-user-fonts-');
    const bundledDir = makeTmp('subtool-bundled-fonts-');
    // Simulate existing user folder missing the sarasa mono ttf (old folder-level existsSync skipped it!).
    fs.mkdirSync(path.join(userDir, '更紗黑體'), { recursive: true });
    fs.mkdirSync(path.join(bundledDir, '更紗黑體'), { recursive: true });
    const bundledTtf = path.join(bundledDir, '更紗黑體', 'sarasa-mono-tc-nerd-regular.ttf');
    fs.writeFileSync(bundledTtf, 'fake-ttf');

    const findSrc = extractMainFunction('_findExportTimecodeFont');
    const findFn = vm.runInNewContext(`(${findSrc})`, {
      fs,
      path,
      fontsRoot: () => userDir,
      fontsRoots: () => [userDir, bundledDir],
    });
    expect(findFn()).toBe(bundledTtf);

    // Also run syncMissingFontFiles + syncBundledFontsToUserDir to verify file-level copy into existing folder
    const syncFilesSrc = extractMainFunction('syncMissingFontFiles');
    const syncDirSrc = extractMainFunction('syncBundledFontsToUserDir');
    const ctx = vm.createContext({
      fs,
      path,
      _bundledFontsSynced: false,
      fontsRoots: () => [userDir, bundledDir],
      userFontsDir: () => userDir,
    });
    vm.runInContext(`${syncFilesSrc}\n${syncDirSrc}\nsyncBundledFontsToUserDir();`, ctx);
    const copiedTtf = path.join(userDir, '更紗黑體', 'sarasa-mono-tc-nerd-regular.ttf');
    expect(fs.existsSync(copiedTtf)).toBe(true);
    expect(fs.readFileSync(copiedTtf, 'utf8')).toBe('fake-ttf');
    expect(ctx._bundledFontsSynced).toBe(true);
  });
});
