import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { buildIngestArgs } = require('../electron/ffmpeg-execution-engine.js');
const { encodeCheckpointedProxy } = require('../electron/preview-proxy-checkpoints.js');
const { streamPrefixStore } = require('../electron/preview-stream-prefix.js');

afterEach(() => {
  vi.restoreAllMocks();
});

const option = (args, name) => args[args.indexOf(name) + 1];
const input = {
  src: 'camera.mov', needsProxy: true, proxyPath: 'proxy.mp4', encoder: 'libx264',
  channels: [{ file: 'channel.m4a' }], chMaps: ['0:a:0'],
};

describe('preview MP4 timecode tracks', () => {
  it.each([false, true])('suppresses the synthetic timecode track only for the preview output (stream=%s)', isStream => {
    const args = buildIngestArgs({ ...input, isStream });
    const proxy = args.indexOf(input.proxyPath);
    expect(option(args.slice(0, proxy), '-write_tmcd')).toBe('0');
    expect(args.slice(proxy + 1)).not.toContain('-write_tmcd');
    expect(buildIngestArgs({ ...input, needsProxy: false })).not.toContain('-write_tmcd');
  });

  it('suppresses tmcd when copying a prefix, encoding parts and joining with old checkpoint receipts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-proxy-tmcd-'));
    try {
      const proxy = path.join(dir, 'proxy.mp4');
      const args = buildIngestArgs({ ...input, proxyPath: proxy });
      const plan = { dir, args, meta: { proxy }, assertRetryOwner() {} };
      const execute = vi.fn(async (argv, { outputDescriptor }) => {
        if (argv.includes('-vf')) {
          const firstTick = option(argv, '-vf').match(/trim=start_pts=(\d+)/)[1];
          fs.writeFileSync(outputDescriptor, firstTick);
        }
      });
      const job = {
        plan, request: { src: input.src, duration: 2.002 }, video: { streamStart: 0 },
        sourceContent: { sha256: 'camera' }, seconds: 1, execute,
        prefix: { path: path.join(dir, 'stream.mp4'), end: 0.5005, verify() {} },
        describe: file => ({ video: { presentationTimestampOffset: -Number(fs.readFileSync(file, 'utf8')) / 1e6 } }),
        verify() {}, progress() {},
      };
      // Seed the receipt with the previous unmodified ingest argv.
      const legacyArgs = args.slice();
      legacyArgs.splice(legacyArgs.indexOf('-write_tmcd'), 2);
      await encodeCheckpointedProxy({ ...job, plan: { ...plan, args: legacyArgs } });
      const firstPass = execute.mock.calls.map(([argv]) => argv);
      expect(firstPass).toHaveLength(4); // prefix, two parts, assembly
      for (const argv of firstPass) {
        const outputIndex = argv.indexOf(proxy);
        const mp4 = outputIndex < 0 ? argv : argv.slice(0, outputIndex);
        expect(option(mp4, '-write_tmcd')).toBe('0');
        expect(option(mp4, '-video_track_timescale')).toBe('1000000');
        expect(option(mp4, '-movie_timescale')).toBe('1000000');
      }
      expect(firstPass.at(-1).slice(firstPass.at(-1).indexOf(proxy) + 1)).not.toContain('-write_tmcd');

      execute.mockClear();
      await encodeCheckpointedProxy(job);
      expect(execute.mock.calls.map(([argv]) => option(argv, '-c:v'))).toEqual(['copy', 'copy']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([null, 'ENOTSUP', 'EISDIR', 'EINVAL'])('SMB 在關閉寫入 handle 時才更新 mtimeNs 且硬連結錯誤為 %s 時，一次完成分段交接與合併', async linkErrorCode => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-proxy-smb-close-'));
    try {
      const openSync = fs.openSync.bind(fs);
      const closeSync = fs.closeSync.bind(fs);
      const openAsync = fs.promises.open.bind(fs.promises);
      const linkAsync = fs.promises.link.bind(fs.promises);
      const writers = new Map();
      const bumpMtime = (target, before) => {
        if (before && fs.existsSync(target)) {
          fs.utimesSync(target, before.atime, new Date(Number(before.mtimeMs) + 2000));
        }
      };
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, ...rest) => {
        const fd = openSync(file, flags, ...rest);
        if (typeof flags === 'string' && /[wa+]/.test(flags)) writers.set(fd, String(file));
        return fd;
      });
      vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
        const target = writers.get(fd);
        writers.delete(fd);
        let before = null;
        if (target) {
          try { before = fs.fstatSync(fd, { bigint: true }); } catch (_) {}
        }
        const res = closeSync(fd);
        if (target) bumpMtime(target, before);
        return res;
      });
      vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, ...rest) => {
        const handle = await openAsync(file, flags, ...rest);
        if (typeof flags === 'string' && /[wa+]/.test(flags)) {
          const closeHandle = handle.close.bind(handle);
          let closed = false;
          handle.close = async () => {
            if (closed) return closeHandle();
            closed = true;
            let before = null;
            try { before = await handle.stat({ bigint: true }); } catch (_) {}
            await closeHandle();
            bumpMtime(String(file), before);
          };
        }
        return handle;
      });
      if (linkErrorCode) {
        vi.spyOn(fs.promises, 'link').mockImplementation(async () => {
          throw Object.assign(new Error(`link unsupported: ${linkErrorCode}`), { code: linkErrorCode });
        });
      } else {
        vi.spyOn(fs.promises, 'link').mockImplementation((existing, target) => linkAsync(existing, target));
      }

      const staging = path.join(dir, 'generation-a');
      fs.mkdirSync(staging);
      const proxy = path.join(staging, 'proxy.mp4');
      const args = buildIngestArgs({ ...input, proxyPath: proxy });
      const plan = { dir, args, meta: { proxy }, assertRetryOwner() {} };
      const execute = vi.fn(async (argv, { outputDescriptor, cwd }) => {
        if (argv.includes('-vf')) {
          const firstTick = option(argv, '-vf').match(/trim=start_pts=(\d+)/)[1];
          fs.writeFileSync(outputDescriptor, firstTick.padStart(8, '0'));
        } else if (outputDescriptor !== undefined) {
          fs.writeFileSync(outputDescriptor, '00000000');
        } else {
          expect(cwd).toBe(staging);
          expect(argv[argv.indexOf('concat') + 4]).toBe('parts.ffconcat');
          const manifest = fs.readFileSync(path.join(staging, 'parts.ffconcat'), 'utf8');
          expect(manifest).toContain('file prefix.mp4');
          expect(manifest).toContain('file part-0.mp4');
          expect(manifest).toContain('file part-1.mp4');
          fs.writeFileSync(proxy, 'joined-proxy');
        }
      });
      const prefixRaw = path.join(dir, 'raw-stream.mp4');
      fs.writeFileSync(prefixRaw, 'stream-prefix-bytes');
      // Also exercise streamPrefixStore.pin fallback under linkErrorCode & SMB close
      const prefixStore = streamPrefixStore(plan, { sha256: 'camera' }, { streamStart: 0 }, [], 3);
      const writer = prefixStore.writer(prefixRaw, () => {}, 1);
      await writer.finish(false);
      await encodeCheckpointedProxy({
        plan, request: { src: input.src, duration: 3 }, video: { streamStart: 0 },
        sourceContent: { sha256: 'camera' }, seconds: 1, execute,
        prefix: { path: prefixRaw, end: 1, verify() {} },
        describe: file => ({ video: { presentationTimestampOffset: -Number(fs.readFileSync(file, 'utf8')) / 1e6 } }),
        verify() {}, progress() {},
      });
      expect(fs.readFileSync(proxy, 'utf8')).toBe('joined-proxy');
      expect(fs.readdirSync(staging)).toEqual(['proxy.mp4']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('分段 writer 關閉時若內容遭同長度改寫，不可當成 SMB 時間戳更新放行', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-proxy-tamper-'));
    try {
      const openSync = fs.openSync.bind(fs);
      const closeSync = fs.closeSync.bind(fs);
      const writers = new Map();
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, ...rest) => {
        const fd = openSync(file, flags, ...rest);
        if (flags === 'wx+' && String(file).endsWith('content.mp4')) writers.set(fd, String(file));
        return fd;
      });
      vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
        const target = writers.get(fd);
        writers.delete(fd);
        const res = closeSync(fd);
        if (target && fs.existsSync(target)) {
          const bytes = fs.readFileSync(target);
          bytes[bytes.length - 1] ^= 0x01;
          fs.writeFileSync(target, bytes);
        }
        return res;
      });
      const proxy = path.join(dir, 'proxy.mp4');
      const args = buildIngestArgs({ ...input, proxyPath: proxy });
      const plan = { dir, args, meta: { proxy }, assertRetryOwner() {} };
      await expect(encodeCheckpointedProxy({
        plan, request: { src: input.src, duration: 2 }, video: { streamStart: 0 },
        sourceContent: { sha256: 'camera' }, seconds: 1,
        execute: async (_argv, { outputDescriptor }) => {
          if (outputDescriptor !== undefined) fs.writeFileSync(outputDescriptor, '00000000');
        },
        describe: () => ({ video: { presentationTimestampOffset: 0 } }),
        verify() {}, progress() {},
      })).rejects.toThrow();
      const readyMarkers = fs.readdirSync(dir, { recursive: true }).filter(name => path.basename(name) === 'ready');
      expect(readyMarkers).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
