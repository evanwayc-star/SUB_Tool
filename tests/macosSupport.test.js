import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { formatBind } from '../src/keybinding-engine.js';
import { BuiltinAsrWorkerClient } from '../src/speech-recognition-worker-client.js';
import { VocalWaveformClient } from '../src/vocal-waveform-worker-client.js';

const require = createRequire(import.meta.url);
const {
  buildMacApplicationMenuTemplate,
  installMacApplicationMenu,
} = require('../electron/macos-menu.js');
const { verifyMacosBundle, createBuiltInAsarReader } = require('../scripts/release/verify-macos-bundle.js');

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
    mkdirSync(path.join(appPath, 'Contents', 'Resources', 'frame-ocr'), { recursive: true });

    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }), 'utf8');
    writeFileSync(path.join(root, 'dist', 'index.html'), '<html>subtool</html>', 'utf8');
    writeFileSync(path.join(releaseDir, `SUB Tool-${version}-mac-arm64.dmg`), 'fake-dmg-bytes');
    writeFileSync(path.join(releaseDir, `SUB Tool-${version}-mac-arm64.zip`), 'fake-zip-bytes');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'app.asar'), 'fake-asar');
    writeFileSync(path.join(appPath, 'Contents', 'MacOS', 'SUB Tool'), 'arm64-app');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'electron', 'ffmpeg', 'darwin-arm64', 'ffmpeg'), 'arm64-ffmpeg');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'electron', 'ffmpeg', 'darwin-arm64', 'ffprobe'), 'arm64-ffprobe');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'card-vision', 'subtool-card-vision'), 'arm64-vision');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'card-vision', 'THIRD_PARTY_NOTICES.txt'), 'notices');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'card-vision', 'RUST_STANDARD_LIBRARY_NOTICES.html'), 'rust');
    writeFileSync(path.join(appPath, 'Contents', 'Resources', 'frame-ocr', 'THIRD_PARTY_NOTICES.txt'), 'ocr');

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
      expect(result.artifacts.zip.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(result.uploadCommand).toBe('gh release upload "v10.3.2" "release/SUB Tool-10.3.2-mac-arm64.dmg" "release/SUB Tool-10.3.2-mac-arm64.zip"');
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
    const asrClient = new BuiltinAsrWorkerClient({ createWorker: () => asrWorker, idleMs: 25 });
    await asrClient.transcribe({ audioFloat32: new Float32Array([0.1, 0.2]), taskMode: 'transcribe' });
    expect(asrWorker.terminated).toBe(false);
    await new Promise(r => setTimeout(r, 60));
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
    const vocalClient = new VocalWaveformClient({ createWorker: () => vocalWorker, idleMs: 25 });
    await vocalClient.chunk([new Float32Array(4), new Float32Array(4)], { offsetSamples: 0, lengthSamples: 4 });
    expect(vocalWorker.terminated).toBe(false);
    await new Promise(r => setTimeout(r, 60));
    expect(vocalWorker.terminated).toBe(true);
  });
});
