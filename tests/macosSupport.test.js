import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { parse } from 'acorn';
import { describe, expect, it, vi } from 'vitest';
import { formatBind } from '../src/keybinding-engine.js';
import { BuiltinAsrWorkerClient } from '../src/speech-recognition-worker-client.js';
import { VocalWaveformClient } from '../src/vocal-waveform-worker-client.js';
import { pcmPeakCalculation } from '../src/waveform-decoder.js';

const require = createRequire(import.meta.url);
const {
  buildMacApplicationMenuTemplate,
  installMacApplicationMenu,
} = require('../electron/macos-menu.js');
const { verifyMacosBundle, createBuiltInAsarReader } = require('../scripts/release/verify-macos-bundle.js');
const { peaksForPCM } = require('../electron/waveform-display-peaks.js');

describe('macOS 應用程式選單契約', () => {
  it('正式版移除 Reload／DevTools／Cmd+H，並將 Cmd+Q 與編輯快捷鍵導向安全防線', () => {
    const onRequestQuit = vi.fn();
    const onEditAction = vi.fn();
    const template = buildMacApplicationMenuTemplate({ isDev: false, onRequestQuit, onEditAction });
    const allItems = template.flatMap(menu => menu.submenu || []);

    expect(allItems.some(item => item.role === 'reload' || item.role === 'forceReload' || item.role === 'toggleDevTools')).toBe(false);
    expect(allItems.some(item => item.role === 'hide' || item.accelerator === 'Command+H')).toBe(false);

    const quit = allItems.find(item => item.accelerator === 'Command+Q');
    expect(quit).toBeTruthy();
    expect(quit.role).toBeUndefined();
    quit.click();
    expect(onRequestQuit).toHaveBeenCalledOnce();

    const fakeWin = { id: 'main' };
    const undo = allItems.find(item => item.accelerator === 'Command+Z');
    const copy = allItems.find(item => item.accelerator === 'Command+C');
    undo.click({}, fakeWin);
    copy.click({}, fakeWin);
    expect(onEditAction).toHaveBeenNthCalledWith(1, 'undo', fakeWin);
    expect(onEditAction).toHaveBeenNthCalledWith(2, 'copy', fakeWin);

    const devTemplate = buildMacApplicationMenuTemplate({ isDev: true });
    expect(devTemplate.flatMap(m => m.submenu || []).some(i => i.role === 'toggleDevTools')).toBe(true);
  });

  it('非 darwin 平台呼叫 installMacApplicationMenu 為安全 no-op', () => {
    const Menu = { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() };
    expect(installMacApplicationMenu({ Menu, platform: 'win32' })).toBeNull();
    expect(Menu.setApplicationMenu).not.toHaveBeenCalled();

    Menu.buildFromTemplate.mockReturnValue({ ok: true });
    expect(installMacApplicationMenu({ Menu, platform: 'darwin' })).toEqual({ ok: true });
    expect(Menu.setApplicationMenu).toHaveBeenCalledWith({ ok: true });
  });

  it('formatBind 在 macOS 顯示 ⌘、在 Windows/Linux 顯示 Ctrl', () => {
    expect(formatBind({ ctrl: true, shift: true, key: 'z' }, { isMac: true })).toBe('⌘ + Shift + Z');
    expect(formatBind({ ctrl: true, key: 's' }, { isMac: false })).toBe('Ctrl + S');
  });
});

describe('Apple Silicon Mac 封裝驗收腳本（verify-macos-bundle.js）', () => {
  function createMacBundleFixture(version = '10.3.2') {
    const root = mkdtempSync(path.join(tmpdir(), 'verify-mac-bundle-'));
    const releaseDir = path.join(root, 'release');
    const appPath = path.join(releaseDir, 'mac-arm64', 'SUB Tool.app');
    mkdirSync(path.join(root, 'dist'), { recursive: true });
    mkdirSync(path.join(appPath, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'electron', 'ffmpeg', 'darwin-arm64'), { recursive: true });
    mkdirSync(path.join(appPath, 'Contents', 'Resources', 'card-vision'), { recursive: true });
    mkdirSync(path.join(appPath, 'Contents', 'Resources', 'frame-ocr', 'paddle'), { recursive: true });
    mkdirSync(path.join(appPath, 'Contents', 'Resources', 'font', '更紗黑體'), { recursive: true });

    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }), 'utf8');
    writeFileSync(path.join(root, 'dist', 'index.html'), '<html>subtool</html>', 'utf8');
    writeFileSync(path.join(releaseDir, `SUB Tool-${version}-mac-arm64.dmg`), 'fake-dmg-bytes');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'app.asar'), 'fake-asar');
    writeFileSync(path.join(appPath, 'Contents', 'MacOS', 'SUB Tool'), 'arm64-app');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'electron', 'ffmpeg', 'darwin-arm64', 'ffmpeg'), 'arm64-ffmpeg');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'electron', 'ffmpeg', 'darwin-arm64', 'ffprobe'), 'arm64-ffprobe');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'card-vision', 'subtool-card-vision'), 'arm64-vision');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'card-vision', 'THIRD_PARTY_NOTICES.txt'), 'notices');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'card-vision', 'RUST_STANDARD_LIBRARY_NOTICES.html'), 'rust');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'frame-ocr', 'THIRD_PARTY_NOTICES.txt'), 'ocr');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'frame-ocr', 'paddle', 'ppocr_v5_det.onnx'), 'onnx');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'frame-ocr', 'paddle', 'ppocr_v5_rec_characters.json'), '["a"]');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'font', '更紗黑體', 'font.ttf'), 'ttf');

    const fakeAsarFiles = {
      'package.json': Buffer.from(JSON.stringify({ version }), 'utf8'),
      'dist/index.html': Buffer.from('<html>subtool</html>', 'utf8'),
      'shared/performance-profile.cjs': Buffer.from('module.exports = {};', 'utf8'),
      'shared/audio-groups.cjs': Buffer.from('module.exports = {};', 'utf8'),
      'shared/preview-proxy.cjs': Buffer.from('module.exports = {};', 'utf8'),
    };
    const asar = {
      listPackage: () => Object.keys(fakeAsarFiles),
      extractFile: (_p, entry) => {
        if (!fakeAsarFiles[entry]) throw new Error('missing ' + entry);
        return fakeAsarFiles[entry];
      },
    };
    return { root, releaseDir, asar, fakeAsarFiles };
  }

  it('完整 arm64 封裝通過全部檢查並產出安全 gh release upload 命令', () => {
    const fixture = createMacBundleFixture('10.3.2');
    try {
      const result = verifyMacosBundle({
        repositoryRoot: fixture.root,
        releaseDir: fixture.releaseDir,
        platform: 'darwin',
        asar: fixture.asar,
        spawnSync(exe) {
          if (exe === '/usr/bin/file') return { status: 0, stdout: 'Mach-O 64-bit executable arm64' };
          if (exe === '/usr/bin/codesign') return { status: 0, stdout: '' };
          return { status: 1, stderr: 'unexpected' };
        },
      });
      expect(result.ok).toBe(true);
      expect(result.codesignOk).toBe(true);
      expect(result.distHtmlMatch).toBe(true);
      expect(result.artifacts.dmg.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(result.artifacts.zip).toBeUndefined();
      expect(result.uploadCommand).toBe('gh release upload "v10.3.2" "release/SUB Tool-10.3.2-mac-arm64.dmg"');
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('夾帶 Windows exe 或 codesign 驗證失敗時回報明確錯誤', () => {
    const fixture = createMacBundleFixture('10.3.2');
    fixture.fakeAsarFiles['electron/mpv/mpv.exe'] = Buffer.from('win');
    try {
      const result = verifyMacosBundle({
        repositoryRoot: fixture.root,
        releaseDir: fixture.releaseDir,
        platform: 'darwin',
        asar: fixture.asar,
        spawnSync(exe) {
          if (exe === '/usr/bin/file') return { status: 0, stdout: 'Mach-O 64-bit executable x86_64' };
          if (exe === '/usr/bin/codesign') return { status: 1, stderr: 'invalid signature' };
          return { status: 1 };
        },
      });
      expect(result.ok).toBe(false);
      expect(result.failures.some(msg => msg.includes('Windows 專用檔'))).toBe(true);
      expect(result.failures.some(msg => msg.includes('不是 Apple Silicon arm64'))).toBe(true);
      expect(result.failures.some(msg => msg.includes('codesign 驗證失敗'))).toBe(true);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('內建純 Node ASAR 讀取器可正確列出並讀回封裝檔與 unpacked 檔案內容', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'asar-reader-test-'));
    try {
      const asarPath = path.join(root, 'app.asar');
      const unpackedRoot = `${asarPath}.unpacked`;
      mkdirSync(path.join(unpackedRoot, 'bin'), { recursive: true });
      writeFileSync(path.join(unpackedRoot, 'bin', 'tool'), 'unpacked-payload', 'utf8');

      const pkgBuf = Buffer.from('{"version":"10.3.2"}', 'utf8');
      const htmlBuf = Buffer.from('<!doctype html><title>SUB</title>', 'utf8');
      const headerObj = {
        files: {
          'package.json': { size: pkgBuf.length, offset: '0' },
          dist: { files: { 'index.html': { size: htmlBuf.length, offset: String(pkgBuf.length) } } },
          bin: { files: { tool: { size: 16, unpacked: true } } },
        },
      };
      const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
      const paddedJsonLen = Math.ceil(jsonBuf.length / 4) * 4;
      const paddedJson = Buffer.alloc(paddedJsonLen);
      jsonBuf.copy(paddedJson);
      const headerPayloadSize = 8 + paddedJsonLen;
      const preamble = Buffer.alloc(16);
      preamble.writeUInt32LE(4, 0);
      preamble.writeUInt32LE(headerPayloadSize, 4);
      preamble.writeUInt32LE(headerPayloadSize - 4, 8);
      preamble.writeUInt32LE(jsonBuf.length, 12);
      writeFileSync(asarPath, Buffer.concat([preamble, paddedJson, pkgBuf, htmlBuf]));

      const reader = createBuiltInAsarReader();
      expect(reader.listPackage(asarPath).sort()).toEqual(['bin/tool', 'dist/index.html', 'package.json']);
      expect(reader.extractFile(asarPath, 'package.json').toString('utf8')).toBe('{"version":"10.3.2"}');
      expect(reader.extractFile(asarPath, 'dist/index.html').toString('utf8')).toBe('<!doctype html><title>SUB</title>');
      expect(reader.extractFile(asarPath, 'bin/tool').toString('utf8')).toBe('unpacked-payload');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('AI Worker 閒置自動回收記憶體', () => {
  it('BuiltinAsrWorkerClient 與 VocalWaveformClient 完成工作並閒置逾時後自動終止 Worker', async () => {
    const asrListeners = new Map();
    const asrWorker = {
      terminated: false,
      addEventListener(type, fn) { asrListeners.set(type, fn); },
      postMessage(msg) {
        queueMicrotask(() => asrListeners.get('message')?.({ data: { type: 'result', jobId: msg.jobId, segments: [] } }));
      },
      terminate() { this.terminated = true; },
    };
    const asrClient = new BuiltinAsrWorkerClient({ createWorker: () => asrWorker, idleMs: 20, disposeTimeoutMs: 15 });
    await asrClient.transcribe({ audioFloat32: new Float32Array([0.1, 0.2]), taskMode: 'transcribe' });
    expect(asrWorker.terminated).toBe(false);
    await new Promise(r => setTimeout(r, 65));
    expect(asrWorker.terminated).toBe(true);

    const vocalListeners = new Map();
    const vocalWorker = {
      terminated: false,
      addEventListener(type, fn) { vocalListeners.set(type, fn); },
      postMessage(msg) {
        queueMicrotask(() => vocalListeners.get('message')?.({ data: { type: 'result', jobId: msg.jobId, peaks: new Float32Array(2) } }));
      },
      terminate() { this.terminated = true; },
    };
    const vocalClient = new VocalWaveformClient({ createWorker: () => vocalWorker, idleMs: 20, disposeTimeoutMs: 15 });
    await vocalClient.chunk([new Float32Array(4), new Float32Array(4)], { offsetSamples: 0, lengthSamples: 4 });
    expect(vocalWorker.terminated).toBe(false);
    await new Promise(r => setTimeout(r, 65));
    expect(vocalWorker.terminated).toBe(true);
  });

  it('閒置回收先送出 dispose 釋放 WebGPU 資源再 terminate，且回收期間新工作會啟動獨立新 Worker', async () => {
    const events = [];
    const workers = [];
    const createAsrWorker = () => {
      const id = workers.length + 1;
      const listeners = new Map();
      const w = {
        id,
        terminated: false,
        addEventListener(type, fn) {
          const list = listeners.get(type) || [];
          list.push(fn);
          listeners.set(type, list);
        },
        emit(data) {
          for (const fn of listeners.get('message') || []) fn({ data });
        },
        postMessage(msg) {
          events.push(`w${id}:post:${msg.type}`);
          if (msg.type === 'transcribe') {
            queueMicrotask(() => w.emit({ type: 'result', jobId: msg.jobId, segments: [] }));
          }
        },
        terminate() {
          this.terminated = true;
          events.push(`w${id}:terminate`);
        },
      };
      workers.push(w);
      return w;
    };

    const client = new BuiltinAsrWorkerClient({ createWorker: createAsrWorker, idleMs: 15, disposeTimeoutMs: 80 });
    await client.transcribe({ audioFloat32: new Float32Array([0.2, -0.2]), taskMode: 'transcribe' });
    await new Promise(r => setTimeout(r, 25));
    // 已送出 dispose，但尚未收到 disposed 回應前不會提前強殺，且新任務不重用正在釋放的舊 Worker
    expect(events).toEqual(['w1:post:transcribe', 'w1:post:dispose']);
    expect(workers[0].terminated).toBe(false);

    const secondRun = client.transcribe({ audioFloat32: new Float32Array([0.1, 0.3]), taskMode: 'transcribe' });
    expect(workers).toHaveLength(2);
    workers[0].emit({ type: 'disposed' });
    expect(workers[0].terminated).toBe(true);
    await secondRun;
    expect(workers[1].terminated).toBe(false);
    client.terminateWorker();
    expect(workers[1].terminated).toBe(true);
  });
});

describe('macOS Dock before-quit 未存檔與轉檔防線', () => {
  it('主視窗開啟且可見時，darwin before-quit 轉由 mainWin.close() 觸發未存檔／佇列防線；關閉或隱藏後才進入關機結清', () => {
    const src = readFileSync(path.resolve('electron/main.js'), 'utf8');
    const ast = parse(src, { ecmaVersion: 'latest' });
    const node = ast.body.find(item =>
      item.type === 'ExpressionStatement'
      && item.expression?.callee?.object?.name === 'app'
      && item.expression?.callee?.property?.name === 'on'
      && item.expression?.arguments?.[0]?.value === 'before-quit',
    );
    expect(node).toBeTruthy();
    const handlerCode = src.slice(node.expression.arguments[1].start, node.expression.arguments[1].end);

    const runBeforeQuit = (ctxOverrides = {}) => {
      const ctx = {
        process: { platform: 'darwin' },
        _quitReady: false,
        _quitSequenceStarted: false,
        _isAppQuitting: false,
        _quitAfterMainClose: false,
        _mainHiddenForQueue: false,
        _allowMainWindowClose: false,
        mainWin: {
          isDestroyed: () => false,
          webContents: { isDestroyed: () => false },
          close: vi.fn(),
        },
        audioNormalizationJobs: new Map(),
        Promise: { resolve: () => ({ then: () => ({ then: () => ({ catch: () => {} }) }) }) },
        ...ctxOverrides,
      };
      const fn = vm.runInNewContext(`(${handlerCode})`, ctx);
      const event = { preventDefault: vi.fn() };
      fn(event);
      return { ctx, event };
    };

    const intercepted = runBeforeQuit();
    expect(intercepted.event.preventDefault).toHaveBeenCalledOnce();
    expect(intercepted.ctx._quitAfterMainClose).toBe(true);
    expect(intercepted.ctx.mainWin.close).toHaveBeenCalledOnce();
    expect(intercepted.ctx._quitSequenceStarted).toBe(false);
    expect(intercepted.ctx._isAppQuitting).toBe(false);

    const hiddenForQueue = runBeforeQuit({ _mainHiddenForQueue: true });
    expect(hiddenForQueue.ctx.mainWin.close).not.toHaveBeenCalled();
    expect(hiddenForQueue.ctx._quitSequenceStarted).toBe(true);
    expect(hiddenForQueue.ctx._isAppQuitting).toBe(true);

    const notReadyYet = runBeforeQuit({ projectOpenReady: false });
    expect(notReadyYet.ctx.mainWin.close).not.toHaveBeenCalled();
    expect(notReadyYet.ctx._quitSequenceStarted).toBe(true);

    const crashedRenderer = runBeforeQuit({
      mainWin: {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, isCrashed: () => true },
        close: vi.fn(),
      },
    });
    expect(crashedRenderer.ctx.mainWin.close).not.toHaveBeenCalled();
    expect(crashedRenderer.ctx._quitSequenceStarted).toBe(true);

    const queueWinWithLiveWork = runBeforeQuit({
      _mainHiddenForQueue: true,
      _quitAfterQueueClose: false,
      queueWin: { isDestroyed: () => false, close: vi.fn() },
      QueueManager: { liveWorkCount: () => 2 },
    });
    expect(queueWinWithLiveWork.ctx.queueWin.close).toHaveBeenCalledOnce();
    expect(queueWinWithLiveWork.ctx._quitAfterQueueClose).toBe(true);
    expect(queueWinWithLiveWork.ctx._quitSequenceStarted).toBe(false);

    const afterClosed = runBeforeQuit({ mainWin: null });
    expect(afterClosed.ctx._quitSequenceStarted).toBe(true);
    expect(afterClosed.ctx._isAppQuitting).toBe(true);
  });
});

describe('長片波形峰值快速迴圈位元級一致性', () => {
  it('peaksForPCM 在對齊、奇數 byteOffset、極值與尾端不足桶時皆與逐樣本參考公式 float32 位元完全一致', () => {
    const sampleCount = 40 * 17 + 13; // 含尾端不足 40 點之殘桶
    const aligned = Buffer.alloc(sampleCount * 2);
    const unalignedBacking = Buffer.alloc(sampleCount * 2 + 1);
    const unaligned = unalignedBacking.subarray(1, 1 + sampleCount * 2);

    let seed = 0x5a5a1234;
    for (let i = 0; i < sampleCount; i++) {
      seed = (seed * 1664525 + 1013904223) | 0;
      const val = i === 0 ? -32768 : i === 1 ? 32767 : i === 2 ? 0 : ((seed >> 16) & 0xffff) - 32768;
      aligned.writeInt16LE(val, i * 2);
    }
    aligned.copy(unaligned);

    const ref = new Float32Array(Math.ceil(sampleCount / 40) * 2);
    for (let i = 0; i < sampleCount; i++) {
      const v = aligned.readInt16LE(i * 2) / 32768;
      const b = Math.floor(i / 40) * 2;
      if (v < ref[b]) ref[b] = v;
      if (v > ref[b + 1]) ref[b + 1] = v;
    }

    const fastAligned = peaksForPCM(aligned);
    const fastUnaligned = peaksForPCM(unaligned);
    const target = new Float32Array(ref.length + 4);
    peaksForPCM(aligned, target, 4);

    const bits = f32 => Array.from(new Uint32Array(f32.buffer, f32.byteOffset, f32.length));
    expect(bits(fastAligned)).toEqual(bits(ref));
    expect(bits(fastUnaligned)).toEqual(bits(ref));
    expect(bits(target.subarray(4))).toEqual(bits(ref));
  });

  it('pcmPeakCalculation 在單聲道、5.1 單一聲道、5.1 混音與多串流重取樣下皆與逐樣本參考公式位元完全一致', () => {
    const referenceCalc = (streams, duration, res, channel) => {
      const sampleRate = Math.max(...streams.map(s => s.sampleRate));
      const numChannels = channel == null ? streams.reduce((c, s) => c + s.channels, 0) : 1;
      const sourceDuration = Math.max(Number(duration) || 0, ...streams.map(s => s.length / s.sampleRate));
      const numSamples = Math.ceil(sourceDuration * sampleRate);
      const len = Math.ceil(sourceDuration * res);
      const peaks = new Float32Array(len * 2);
      const spb = sampleRate / res;
      for (let i = 0; i < len; i++) {
        const s0 = Math.floor(i * spb), s1 = Math.min(numSamples, Math.floor((i + 1) * spb));
        let mn = 0, mx = 0;
        for (let j = s0; j < s1; j++) {
          let v = 0;
          for (const stream of streams) {
            const frame = Math.floor(j * stream.sampleRate / sampleRate);
            if (frame >= stream.length) continue;
            const base = (frame - stream.firstFrame) * stream.channels;
            if (channel != null) v += stream.samples[base + channel];
            else for (let c = 0; c < stream.channels; c++) v += stream.samples[base + c];
          }
          v = (v / numChannels) / 32768.0;
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        peaks[i * 2] = mn;
        peaks[i * 2 + 1] = mx;
      }
      return peaks;
    };

    const makeSamples = (n, salt) => {
      const arr = new Int16Array(n);
      let s = salt;
      for (let i = 0; i < n; i++) {
        s = (s * 22695477 + 1) | 0;
        arr[i] = s >> 16;
      }
      arr[0] = -32768;
      arr[1] = 32767;
      return arr;
    };
    const bits = f32 => Array.from(new Uint32Array(f32.buffer, f32.byteOffset, f32.length));

    const monoStream = [{ samples: makeSamples(4123, 11), sampleRate: 4000, channels: 1, length: 4123, firstFrame: 0 }];
    const monoFast = pcmPeakCalculation(monoStream, 1.05, 100, null);
    monoFast.fill(0, monoFast.len);
    expect(bits(monoFast.peaks)).toEqual(bits(referenceCalc(monoStream, 1.05, 100, null)));

    const surroundStream = [{ samples: makeSamples(2400 * 6, 29), sampleRate: 48000, channels: 6, length: 2400, firstFrame: 0 }];
    const chFast = pcmPeakCalculation(surroundStream, 0.05, 100, 3);
    chFast.fill(0, chFast.len);
    expect(bits(chFast.peaks)).toEqual(bits(referenceCalc(surroundStream, 0.05, 100, 3)));

    const mixFast = pcmPeakCalculation(surroundStream, 0.05, 100, null);
    mixFast.fill(0, mixFast.len);
    expect(bits(mixFast.peaks)).toEqual(bits(referenceCalc(surroundStream, 0.05, 100, null)));

    const multiStreams = [
      { samples: makeSamples(2400 * 2, 47), sampleRate: 48000, channels: 2, length: 2400, firstFrame: 0 },
      { samples: makeSamples(2205, 83), sampleRate: 44100, channels: 1, length: 2205, firstFrame: 0 },
    ];
    const multiFast = pcmPeakCalculation(multiStreams, 0.05, 100, null);
    multiFast.fill(0, multiFast.len);
    expect(bits(multiFast.peaks)).toEqual(bits(referenceCalc(multiStreams, 0.05, 100, null)));

    // 分段 Range 串流（_loadPcmMix 在每次 fill 前動態更新 firstFrame 與 samples 子區間）
    const fullMono = makeSamples(4000 * 3, 97); // 3 秒 @ 4000 Hz = 300 桶
    const expectedStreamed = referenceCalc([{ samples: fullMono, sampleRate: 4000, channels: 1, length: fullMono.length, firstFrame: 0 }], 3.0, 100, null);
    const mutableInput = { samples: new Int16Array(0), sampleRate: 4000, channels: 1, length: fullMono.length, firstFrame: 0 };
    const streamedCalc = pcmPeakCalculation([mutableInput], 3.0, 100, null);
    for (let first = 0; first < streamedCalc.len; first += 100) {
      const last = Math.min(streamedCalc.len, first + 100);
      const begin = first * 40;
      const end = last * 40;
      mutableInput.firstFrame = begin;
      mutableInput.samples = fullMono.slice(begin, end);
      streamedCalc.fill(first, last);
    }
    expect(bits(streamedCalc.peaks)).toEqual(bits(expectedStreamed));
  });
});
