import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { FileAuthority } = require('../electron/file-authority.js');
const { createMediaIntakeRuntime } = require('../electron/media-intake-runtime.js');
const { parseMacSmbMounts, sharedSourceFingerprintSync } = require('../electron/mother-source-evidence.js');
const { previewPipelineCandidates, previewFallbackAllowed } = require('../electron/ffmpeg-execution-engine.js');

const tempDirs = [];
const sourceBytes = Buffer.concat([
  Buffer.from('cross-platform-mother-header-'),
  Buffer.alloc(32 * 1024, 0x4b),
  Buffer.from('-cross-platform-mother-tail'),
]);
const proxyBytes = Buffer.from('cross-platform-proxy-mp4-bytes');
const waveBytes = Buffer.from('cross-platform-wave-f32-bytes');
const channelBytes = index => Buffer.from(`cross-platform-channel-${index}-m4a`);

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRuntime(root, name, execute = null) {
  const cacheRoot = path.join(root, `${name}-cache`);
  const tempRoot = path.join(root, `${name}-tmp`);
  fs.mkdirSync(cacheRoot, { recursive: true });
  fs.mkdirSync(tempRoot, { recursive: true });
  const run = vi.fn(async (args, options = {}) => {
    if (execute) return execute(args, options);
    let ch = 0;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-i') { i++; continue; }
      const arg = args[i];
      if (typeof arg !== 'string') continue;
      if (arg.endsWith('.mp4')) fs.writeFileSync(arg, proxyBytes);
      else if (arg.endsWith('.f32') || arg.endsWith('.wav')) fs.writeFileSync(arg, waveBytes);
      else if (arg.endsWith('.m4a')) fs.writeFileSync(arg, channelBytes(ch++));
    }
  });
  const runtime = createMediaIntakeRuntime({
    cacheRoot,
    tempRoot,
    allowSidecarCache: true,
    delay: async () => {},
    describeVideo: async () => ({
      codec: 'h264',
      width: 1920,
      height: 1080,
      pixelFormat: 'yuv420p',
      fps: 29.97,
    }),
    fileAuthority: new FileAuthority({ internalDirectories: [cacheRoot, tempRoot] }),
    ffmpegExecution: { execute: run },
  });
  return { runtime, run };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Windows 與 macOS 跨平台 Proxy 快取共用', () => {
  it('parseMacSmbMounts 解析標準、.local、含空格與子目錄的 smbfs 掛載，並忽略本機磁碟', () => {
    const sample = [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      '//evan@StudioNAS.local/Media%20Pool on /Volumes/Media Pool (smbfs, nodev, nosuid, mounted by evan)',
      '//evan@StudioNAS.local:445/Media%20Pool/ShowA on /Volumes/Media Pool/ShowA (smbfs, nodev, nosuid, mounted by evan)',
      '//guest@192.168.1.20/Archive on /Volumes/Archive (smbfs, nodev, nosuid)',
      '/dev/disk4s2 on /Volumes/USB_SSD (exfat, local, nodev, nosuid, noowners)',
    ].join('\n');

    expect(parseMacSmbMounts(sample)).toEqual([
      { host: 'studionas', share: 'media pool', mountPoint: '/Volumes/Media Pool/ShowA' },
      { host: 'studionas', share: 'media pool', mountPoint: '/Volumes/Media Pool' },
      { host: '192.168.1.20', share: 'archive', mountPoint: '/Volumes/Archive' },
    ]);
  });

  it('macOS /Volumes/<share> SMB 掛載與 Windows UNC 對同一 NAS 檔案算出相同的 sharedSourceKey', () => {
    const dir = makeTempDir('subtool-smb-scope-');
    const localFile = path.join(dir, 'clip.mp4');
    fs.writeFileSync(localFile, sourceBytes);

    const fixedStat = {
      isFile: () => true,
      dev: 100n,
      ino: 9876543210n,
      size: BigInt(sourceBytes.length),
      mtimeNs: 1700000000123456700n,
      ctimeNs: 1700000000123456700n,
      birthtimeNs: 1699999999000000000n,
    };

    const makeMockFs = (physicalPath, dev) => ({
      realpathSync: { native: () => physicalPath },
      openSync: () => fs.openSync(localFile, 'r'),
      fstatSync: () => ({ ...fixedStat, dev }),
      statSync: () => ({ ...fixedStat, dev }),
      readSync: (fd, buf, offset, length, position) => fs.readSync(fd, buf, offset, length, position),
      closeSync: fd => fs.closeSync(fd),
    });

    const mountOutput = '//evan@StudioNAS.local/Media%20Pool on /Volumes/Media Pool (smbfs, nodev, nosuid, mounted by evan)\n';
    const winKey = sharedSourceFingerprintSync(localFile, {
      fileSystem: makeMockFs('\\\\StudioNAS\\Media Pool\\Ep01\\clip.mp4', 11n),
      networkOnly: true,
      platform: 'win32',
    });
    const winLocalDomainKey = sharedSourceFingerprintSync(localFile, {
      fileSystem: makeMockFs('\\\\?\\UNC\\StudioNAS.local\\Media Pool\\Ep01\\clip.mp4', 12n),
      networkOnly: true,
      platform: 'win32',
    });
    const macKey = sharedSourceFingerprintSync(localFile, {
      fileSystem: makeMockFs('/Volumes/Media Pool/Ep01/clip.mp4', 22n),
      networkOnly: true,
      platform: 'darwin',
      readMounts: () => mountOutput,
    });
    const usbKey = sharedSourceFingerprintSync(localFile, {
      fileSystem: makeMockFs('/Volumes/USB_SSD/Ep01/clip.mp4', 33n),
      networkOnly: true,
      platform: 'darwin',
      readMounts: () => mountOutput,
    });

    expect(winKey).toMatch(/^[a-f0-9]{64}$/);
    expect(macKey).toBe(winKey);
    expect(winLocalDomainKey).toBe(winKey);
    expect(usbKey).toBeNull();
  });

  it('外接硬碟／搬移資料夾上的 .subtool_Cache 在另一端直接零重轉命中（含舊版 Windows 反斜線 meta.json）', async () => {
    const root = makeTempDir('subtool-portable-xplat-');
    const winDir = path.join(root, 'win-drive');
    const macDir = path.join(root, 'mac-drive');
    fs.mkdirSync(winDir, { recursive: true });
    fs.mkdirSync(macDir, { recursive: true });

    const winSource = path.join(winDir, 'episode.mp4');
    fs.writeFileSync(winSource, sourceBytes);

    const writer = makeRuntime(root, 'win-writer');
    const created = await writer.runtime.ingest({
      src: winSource,
      duration: 5,
      needsProxy: true,
      audio: [{ channels: 2 }],
    });
    expect(writer.run).toHaveBeenCalledOnce();
    expect(created.cached).toBe(false);

    // 複製母片與 .subtool_Cache 到新位置（不同路徑與 inode，模擬跨 Windows/macOS 交換）
    const macSource = path.join(macDir, 'episode.mp4');
    fs.copyFileSync(winSource, macSource);
    fs.cpSync(path.join(winDir, '.subtool_Cache'), path.join(macDir, '.subtool_Cache'), { recursive: true });

    // 將 sidecar 的 meta.json 與 cache-meta.json 改寫成 Windows 反斜線格式，驗證 macOS 端可正常解析
    const sidecarRoot = path.join(macDir, '.subtool_Cache');
    const bucketName = fs.readdirSync(sidecarRoot).find(name => /^[a-f0-9]{16}$/.test(name));
    const bucketDir = path.join(sidecarRoot, bucketName);
    const metaPath = path.join(bucketDir, 'meta.json');
    const rawMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    rawMeta.proxy = rawMeta.proxy.replaceAll('/', '\\');
    rawMeta.wave = rawMeta.wave.replaceAll('/', '\\');
    rawMeta.channels = rawMeta.channels.map(ch => ({ ...ch, file: ch.file.replaceAll('/', '\\') }));
    fs.writeFileSync(metaPath, JSON.stringify(rawMeta));
    const genDir = fs.readdirSync(bucketDir).find(name => name.startsWith('generation-'));
    const pubPath = path.join(bucketDir, genDir, 'cache-meta.json');
    const rawPub = JSON.parse(fs.readFileSync(pubPath, 'utf8'));
    rawPub.proxy = rawPub.proxy.replaceAll('/', '\\');
    rawPub.wave = rawPub.wave.replaceAll('/', '\\');
    rawPub.channels = rawPub.channels.map(ch => ({ ...ch, file: ch.file.replaceAll('/', '\\') }));
    fs.writeFileSync(pubPath, JSON.stringify(rawPub));

    const reader = makeRuntime(root, 'mac-reader');
    const reused = await reader.runtime.ingest({
      src: macSource,
      duration: 5,
      needsProxy: true,
      audio: [{ channels: 2 }],
    });

    expect(reader.run).not.toHaveBeenCalled();
    expect(reused.cached).toBe(true);
    expect(fs.readFileSync(reused.proxy)).toEqual(proxyBytes);
    expect(fs.readFileSync(reused.wave)).toEqual(waveBytes);
    expect(reused.channels).toHaveLength(2);
    expect(fs.readFileSync(reused.channels[0].file)).toEqual(channelBytes(0));
    expect(fs.readFileSync(reused.channels[1].file)).toEqual(channelBytes(1));

    // 確保跨平台路徑正規化不會放行 .. 逃逸
    const escapeMeta = { ...rawMeta, proxy: '..\\outside.mp4' };
    fs.writeFileSync(metaPath, JSON.stringify(escapeMeta));
    fs.writeFileSync(pubPath, JSON.stringify({ ...rawPub, proxy: '..\\outside.mp4' }));
    const escapedReader = makeRuntime(root, 'escape-check');
    const rebuilt = await escapedReader.runtime.ingest({
      src: macSource,
      duration: 5,
      needsProxy: true,
      audio: [{ channels: 2 }],
    });
    expect(escapedReader.run).toHaveBeenCalledOnce();
    expect(path.resolve(rebuilt.proxy).startsWith(path.resolve(sidecarRoot) + path.sep)).toBe(true);
    expect(crypto.createHash('sha256').update(fs.readFileSync(rebuilt.proxy)).digest('hex'))
      .toBe(crypto.createHash('sha256').update(proxyBytes).digest('hex'));
  });

  it('VideoToolbox 硬體編碼失敗時允許降級至 libx264，但磁碟滿或權限錯不誤降級', () => {
    const video = { codec: 'h264', width: 1920, height: 1080, pixelFormat: 'yuv420p' };
    const candidates = previewPipelineCandidates({ encoder: 'h264_videotoolbox', video, needsProxy: true });
    expect(candidates[0]).toMatchObject({ encoder: 'h264_videotoolbox', mode: 'compatible' });
    expect(candidates.at(-1)).toMatchObject({ encoder: 'libx264', mode: 'software' });

    const exitErr = Object.assign(new Error('ffmpeg exited 1'), { code: 'FFMPEG_EXIT' });
    expect(previewFallbackAllowed(candidates[0], exitErr, '[h264_videotoolbox] Error creating compression session: -12908')).toBe(true);
    expect(previewFallbackAllowed(candidates[0], exitErr, 'Failed to initialize videotoolbox encoder')).toBe(true);
    expect(previewFallbackAllowed(candidates[0], exitErr, 'No space left on device')).toBe(false);
    expect(previewFallbackAllowed(candidates[0], exitErr, 'Permission denied')).toBe(false);
  });

  it('同時輸出 Proxy 與獨立聲道時，previewmix 的 apad 具備 whole_dur 上限，避免 FFmpeg 6.x 卡死在 99%', async () => {
    const root = makeTempDir('subtool-apad-bound-');
    const src = path.join(root, 'clip.mp4');
    fs.writeFileSync(src, sourceBytes);
    const { runtime, run } = makeRuntime(root, 'apad-check');
    await runtime.ingest({
      src,
      duration: 6,
      needsProxy: true,
      audio: [{ channels: 6 }, { channels: 2 }],
    });
    expect(run).toHaveBeenCalledOnce();
    const args = run.mock.calls[0][0];
    const fc = args[args.indexOf('-filter_complex') + 1];
    expect(fc).toContain('aresample=48000,apad=packet_size=480:whole_dur=8.000[previewmix]');
  });
});
