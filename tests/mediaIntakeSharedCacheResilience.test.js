import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeFullSourceOpen } from './fixtures/full-source-reads.js';

const require = createRequire(import.meta.url);
const { FileAuthority } = require('../electron/file-authority.js');
const { createMediaIntakeRuntime, cacheKeyFor } = require('../electron/media-intake-runtime.js');
const { sharedSourceFingerprintSync } = require('../electron/mother-source-evidence.js');

const roots = [];
const runtimes = [];
const sourceBytes = Buffer.alloc(256 * 1024, 0x5a);
const proxyBytes = Buffer.alloc(65536, 0x37);
const outputsOf = args => args.filter(value => typeof value === 'string' && /\.(?:mp4|m4a|wav)$/.test(value));
const outputBytes = file => file.endsWith('proxy.mp4') ? proxyBytes : Buffer.from('complete ' + path.basename(file));
const cacheDirectory = file => path.basename(path.dirname(file)).startsWith('generation-')
  ? path.dirname(path.dirname(file)) : path.dirname(file);

function createNasFixture(uncPath = '\\\\Storage\\252\\我們僅有一次的人生\\20261116_EMS_HD_XX_709_422HQ_V01_51_30P.mxf') {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'subtool-shared-resilience-'));
  roots.push(root);
  const mediaDir = path.join(root, 'media');
  const tempRoot = path.join(root, 'tmp');
  const cacheRoot = path.join(root, 'central-cache');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(tempRoot, { recursive: true });
  fs.mkdirSync(cacheRoot, { recursive: true });

  const src = path.join(mediaDir, '20261116_EMS_HD_XX_709_422HQ_V01_51_30P.mxf');
  fs.writeFileSync(src, sourceBytes);

  const origNative = fs.realpathSync.native;
  const target = path.resolve(src).toLowerCase();
  vi.spyOn(fs.realpathSync, 'native').mockImplementation((file, ...args) => {
    if (typeof file === 'string' && path.resolve(file).toLowerCase() === target) return uncPath;
    return origNative(file, ...args);
  });

  const makeRuntime = ({ onExecute, backgroundWaveforms = false } = {}) => {
    const fileAuthority = new FileAuthority({ internalDirectories: [tempRoot, cacheRoot] });
    fileAuthority.grantTrustedFile(src, { read: true, write: false });
    const execute = vi.fn(async (args, opts) => {
      await onExecute?.(args, opts);
      for (const output of outputsOf(args)) fs.writeFileSync(output, outputBytes(output));
    });
    const runtime = createMediaIntakeRuntime({
      backgroundWaveforms,
      tempRoot,
      cacheRoot: () => cacheRoot,
      allowSidecarCache: true,
      fileAuthority,
      delay: async () => {},
      ffmpegExecution: { execute },
    });
    runtime.registerCleanupRoot(cacheRoot);
    runtimes.push(runtime);
    return { runtime, execute };
  };

  return { root, mediaDir, src, makeRuntime };
}

function sourceReadMeter(source) {
  const target = path.resolve(source).toLowerCase();
  const origOpen = fsp.open;
  const stats = { opens: 0, bytes: 0 };
  observeFullSourceOpen(async (file, ...args) => {
    const handle = await origOpen(file, ...args);
    if (typeof file === 'string' && path.resolve(file).toLowerCase() === target) {
      stats.opens++;
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        stats.bytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  });
  return stats;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(runtimes.splice(0).map(runtime => runtime.close().catch(() => {})));
  for (const root of roots.splice(0)) {
    const resolved = fs.realpathSync(root);
    if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('subtool-shared-resilience-')) {
      throw new Error('拒絕清除未核對的共用快取韌性測試目錄');
    }
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('NAS 共用快取在並發與暫時性 SMB 分享拒絕下的穩定性', () => {
  it.each(['ingest', 'stream'])('%s 已有共享收據時掃描遇暫時 EBUSY，不得退回全文 SHA 讀取或以格式衝突中斷', async mode => {
    const f = createNasFixture();
    const key = cacheKeyFor(f.src);
    const shared = sharedSourceFingerprintSync(f.src, { networkOnly: true });
    const bucket = path.join(f.mediaDir, '.subtool_Cache', shared.slice(0, 16));
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(path.join(bucket, `source-${key}.json`), JSON.stringify({
      sourceContent: { format: 'source-v4-shared-file', size: sourceBytes.length, sharedSourceKey: shared },
      sourceKey: key,
      sharedSourceKey: shared,
    }));

    const meter = sourceReadMeter(f.src);
    const origOpen = fsp.open;
    let faulted = false;
    vi.spyOn(fsp, 'open').mockImplementation(async (file, ...args) => {
      if (!faulted && typeof file === 'string' && path.basename(file) === `source-${key}.json`) {
        faulted = true;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return origOpen(file, ...args);
    });

    const { runtime, execute } = f.makeRuntime();
    const work = await runtime[mode]({ src: f.src, duration: 2, needsProxy: true, audio: [{ channels: 1 }] });
    await work.completion;
    const result = work.response || work;

    expect(faulted).toBe(true);
    expect(meter.bytes).toBe(0);
    expect(execute).toHaveBeenCalledOnce();
    expect(fs.readFileSync(result.proxy)).toEqual(proxyBytes);
    expect(path.basename(cacheDirectory(result.proxy))).toBe(shared.slice(0, 16));
    const meta = JSON.parse(fs.readFileSync(path.join(cacheDirectory(result.proxy), 'meta.json'), 'utf8'));
    expect(meta.sourceContent).toEqual({ format: 'source-v4-shared-file', size: sourceBytes.length, sharedSourceKey: shared });
    if (result.streamLeaseId) runtime.releaseStream(result.streamLeaseId);
  });

  it('已存在內容相同的 source-<key>.json 收據時，不再重複以 renameSync 覆寫造成 SMB 分享衝突', async () => {
    const f = createNasFixture();
    const key = cacheKeyFor(f.src);
    const shared = sharedSourceFingerprintSync(f.src, { networkOnly: true });
    const bucket = path.join(f.mediaDir, '.subtool_Cache', shared.slice(0, 16));
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(path.join(bucket, `source-${key}.json`), JSON.stringify({
      sourceContent: { format: 'source-v4-shared-file', size: sourceBytes.length, sharedSourceKey: shared },
      sourceKey: key,
      sharedSourceKey: shared,
    }));

    const origRename = fs.renameSync;
    let receiptRenames = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (typeof to === 'string' && path.basename(to) === `source-${key}.json`) receiptRenames++;
      return origRename(from, to);
    });

    const { runtime } = f.makeRuntime();
    const result = await runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [] });
    expect(receiptRenames).toBe(0);
    expect(fs.readFileSync(result.proxy)).toEqual(proxyBytes);
  });

  it.each(['EPERM', 'EACCES', 'EBUSY'])('commit 驗證期間讀取收據遇單次暫時性 %s，重試後仍成功發布', async code => {
    const f = createNasFixture();
    const key = cacheKeyFor(f.src);
    const origRead = fs.readFileSync;
    let armed = false;
    let faulted = false;
    vi.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (armed && !faulted && typeof file === 'string' && path.basename(file) === `source-${key}.json`) {
        faulted = true;
        throw Object.assign(new Error(`transient ${code}`), { code });
      }
      return origRead(file, ...args);
    });

    const { runtime } = f.makeRuntime({ onExecute: () => { armed = true; } });
    const result = await runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [{ channels: 1 }] });
    expect(faulted).toBe(true);
    expect(fs.readFileSync(result.proxy)).toEqual(proxyBytes);
    expect(fs.existsSync(path.join(cacheDirectory(result.proxy), 'meta.json'))).toBe(true);
  });

  it('同一 .subtool_Cache 同時存在未完成的 shared-file 桶與排序在前的 SHA-256 桶，不因選桶格式分裂失敗', async () => {
    const f = createNasFixture();
    const key = cacheKeyFor(f.src);
    const shared = sharedSourceFingerprintSync(f.src, { networkOnly: true });
    const sha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');

    const netBucket = path.join(f.mediaDir, '.subtool_Cache', shared.slice(0, 16));
    const shaBucket = path.join(f.mediaDir, '.subtool_Cache', '0000000000000001');
    fs.mkdirSync(netBucket, { recursive: true });
    fs.mkdirSync(shaBucket, { recursive: true });

    fs.writeFileSync(path.join(netBucket, `source-${key}.json`), JSON.stringify({
      sourceContent: { format: 'source-v4-shared-file', size: sourceBytes.length, sharedSourceKey: shared },
      sourceKey: key,
      sharedSourceKey: shared,
    }));
    fs.writeFileSync(path.join(shaBucket, `source-${key}.json`), JSON.stringify({
      sourceContent: { format: 'source-v3-sha256', size: sourceBytes.length, sha256 },
      sourceKey: key,
      sharedSourceKey: shared,
    }));

    const { runtime, execute } = f.makeRuntime();
    const result = await runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [{ channels: 1 }] });
    expect(execute).toHaveBeenCalledOnce();
    expect(fs.readFileSync(result.proxy)).toEqual(proxyBytes);
    expect(fs.existsSync(path.join(cacheDirectory(result.proxy), 'meta.json'))).toBe(true);
  });

  it('全新轉檔（未重用目錄舊檔）期間輔助收據 source-<key>.json 被移除，目錄與母素材均未變仍正常發布', async () => {
    const f = createNasFixture();
    const key = cacheKeyFor(f.src);
    const shared = sharedSourceFingerprintSync(f.src, { networkOnly: true });
    const netBucket = path.join(f.mediaDir, '.subtool_Cache', shared.slice(0, 16));

    let removedReceipt = false;
    const { runtime } = f.makeRuntime({
      onExecute: () => {
        const receipt = path.join(netBucket, `source-${key}.json`);
        if (fs.existsSync(receipt)) {
          fs.unlinkSync(receipt);
          removedReceipt = true;
        }
      },
    });

    const result = await runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [{ channels: 1 }] });
    expect(removedReceipt).toBe(true);
    expect(fs.readFileSync(result.proxy)).toEqual(proxyBytes);
    const meta = JSON.parse(fs.readFileSync(path.join(netBucket, 'meta.json'), 'utf8'));
    expect(meta.sourceContent).toEqual({ format: 'source-v4-shared-file', size: sourceBytes.length, sharedSourceKey: shared });
  });

  it('全新轉檔期間目錄遭注入無 sourceContent 的未知舊 meta.json，仍須拒絕發布', async () => {
    const f = createNasFixture();
    const key = cacheKeyFor(f.src);
    const shared = sharedSourceFingerprintSync(f.src, { networkOnly: true });
    const netBucket = path.join(f.mediaDir, '.subtool_Cache', shared.slice(0, 16));

    const { runtime } = f.makeRuntime({
      onExecute: () => {
        const receipt = path.join(netBucket, `source-${key}.json`);
        if (fs.existsSync(receipt)) fs.unlinkSync(receipt);
        fs.writeFileSync(path.join(netBucket, 'meta.json'), JSON.stringify({ proxy: 'proxy.mp4', wave: null, channels: [] }));
      },
    });

    await expect(runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [] }))
      .rejects.toMatchObject({ code: 'CACHE_DIRECTORY_CHANGED' });
  });

  it('補建重用既有 Proxy 期間收據與索引遭移除，仍須拒絕認證舊檔並拋出 CACHE_DIRECTORY_CHANGED', async () => {
    const f = createNasFixture();
    const key = cacheKeyFor(f.src);
    const shared = sharedSourceFingerprintSync(f.src, { networkOnly: true });
    const netBucket = path.join(f.mediaDir, '.subtool_Cache', shared.slice(0, 16));

    const first = f.makeRuntime();
    const saved = await first.runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [] });
    await first.runtime.close();
    const pubMeta = path.join(path.dirname(saved.proxy), 'cache-meta.json');

    const second = f.makeRuntime({
      onExecute: () => {
        for (const p of [path.join(netBucket, `source-${key}.json`), path.join(netBucket, 'meta.json'), pubMeta]) {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        }
      },
    });

    await expect(second.runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [{ channels: 1 }] }))
      .rejects.toMatchObject({ code: 'CACHE_DIRECTORY_CHANGED' });
  });

  it('commit 寫入 cache-meta.json 遇單次暫時性 EBUSY rename 衝突，重試後仍正常發布', async () => {
    const f = createNasFixture();
    const origRename = fs.renameSync;
    let faulted = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!faulted && typeof to === 'string' && path.basename(to) === 'cache-meta.json') {
        faulted = true;
        throw Object.assign(new Error('transient EBUSY rename'), { code: 'EBUSY' });
      }
      return origRename(from, to);
    });

    const { runtime } = f.makeRuntime();
    const result = await runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [] });
    expect(faulted).toBe(true);
    expect(fs.readFileSync(result.proxy)).toEqual(proxyBytes);
    expect(fs.existsSync(path.join(path.dirname(result.proxy), 'cache-meta.json'))).toBe(true);
  });

  it('同一 .subtool_Cache 中 SHA-256 桶已有可用 Proxy、shared-file 桶僅有空收據時，補建音軌沿用既有 Proxy 且不報錯', async () => {
    const f = createNasFixture();
    const key = cacheKeyFor(f.src);
    const shared = sharedSourceFingerprintSync(f.src, { networkOnly: true });
    const sha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');

    const netBucket = path.join(f.mediaDir, '.subtool_Cache', shared.slice(0, 16));
    const shaBucket = path.join(f.mediaDir, '.subtool_Cache', '0000000000000001');
    const genDir = path.join(shaBucket, 'generation-0123456789abcdef01234567');
    fs.mkdirSync(netBucket, { recursive: true });
    fs.mkdirSync(genDir, { recursive: true });
    fs.writeFileSync(path.join(genDir, 'proxy.mp4'), proxyBytes);
    const pub = {
      proxy: 'generation-0123456789abcdef01234567/proxy.mp4',
      wave: null,
      channels: [],
      artifactSizes: { 'generation-0123456789abcdef01234567/proxy.mp4': proxyBytes.length },
      publicationVersion: 1,
      sourceContent: { format: 'source-v3-sha256', size: sourceBytes.length, sha256 },
      sourceKeys: [key],
    };
    fs.writeFileSync(path.join(genDir, 'cache-meta.json'), JSON.stringify(pub));
    fs.writeFileSync(path.join(shaBucket, 'meta.json'), JSON.stringify(pub));
    fs.writeFileSync(path.join(shaBucket, `source-${key}.json`), JSON.stringify({
      sourceContent: pub.sourceContent,
      sourceKey: key,
      sharedSourceKey: shared,
    }));
    fs.writeFileSync(path.join(netBucket, `source-${key}.json`), JSON.stringify({
      sourceContent: { format: 'source-v4-shared-file', size: sourceBytes.length, sharedSourceKey: shared },
      sourceKey: key,
      sharedSourceKey: shared,
    }));

    const { runtime, execute } = f.makeRuntime();
    const result = await runtime.ingest({ src: f.src, duration: 2, needsProxy: true, audio: [{ channels: 1 }] });
    expect(execute).toHaveBeenCalledOnce();
    expect(outputsOf(execute.mock.calls[0][0]).map(file => path.basename(file))).not.toContain('proxy.mp4');
    expect(result.proxy).toBe(path.join(genDir, 'proxy.mp4'));
    expect(result.channels).toHaveLength(1);
    expect(fs.readFileSync(result.proxy)).toEqual(proxyBytes);
  });

  it('backgroundWaveforms worker 真實執行緒路徑在全新轉檔期間失去輔助收據仍成功發布', async () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'subtool-shared-resilience-'));
    roots.push(root);
    const mediaDir = path.join(root, 'media');
    const tempRoot = path.join(root, 'tmp');
    const cacheRoot = path.join(root, 'central-cache');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.mkdirSync(tempRoot, { recursive: true });
    fs.mkdirSync(cacheRoot, { recursive: true });
    const src = path.join(mediaDir, 'worker-clip.mxf');
    fs.writeFileSync(src, sourceBytes);
    const key = cacheKeyFor(src);

    const fileAuthority = new FileAuthority({ internalDirectories: [tempRoot, cacheRoot] });
    fileAuthority.grantTrustedFile(src, { read: true, write: false });
    let removedReceipt = false;
    const runtime = createMediaIntakeRuntime({
      backgroundWaveforms: true,
      tempRoot,
      cacheRoot: () => cacheRoot,
      allowSidecarCache: true,
      fileAuthority,
      ffmpegExecution: {
        execute: async args => {
          const receipt = path.join(mediaDir, '.subtool_Cache', key, `source-${key}.json`);
          if (fs.existsSync(receipt)) {
            fs.unlinkSync(receipt);
            removedReceipt = true;
          }
          for (const output of outputsOf(args)) fs.writeFileSync(output, outputBytes(output));
        },
      },
    });
    runtime.registerCleanupRoot(cacheRoot);
    runtimes.push(runtime);

    const result = await runtime.ingest({ src, duration: 2, needsProxy: true, audio: [{ channels: 1 }] });
    expect(removedReceipt).toBe(true);
    expect(fs.readFileSync(result.proxy)).toEqual(proxyBytes);
    expect(fs.existsSync(path.join(cacheDirectory(result.proxy), 'meta.json'))).toBe(true);
  });
});
