import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  PERFORMANCE_MODES,
  LOW_SPEC_CPU_THRESHOLD,
  LOW_SPEC_MEMORY_BYTES,
  normalizePerformanceMode,
  detectLowSpecHardware,
  resolvePerformanceProfile,
} = require('../shared/performance-profile.cjs');
const { mergeRendererConfig } = require('../electron/ipc-guards.js');
const { buildIngestArgs } = require('../electron/ffmpeg-execution-engine.js');
const { makePipeName } = require('../electron/export-watchdog.js');
const { buildSceneCutArgs } = require('../electron/scene-cut-runtime.js');

describe('shared/performance-profile.cjs', () => {
  it('auto 模式在 4 核心以下或 8 GB 等級記憶體自動啟用低配備設定', () => {
    expect(PERFORMANCE_MODES).toEqual(['auto', 'balanced', 'low-spec']);
    expect(LOW_SPEC_CPU_THRESHOLD).toBe(4);
    expect(LOW_SPEC_MEMORY_BYTES).toBeGreaterThan(8 * 1024 ** 3);

    const lowCpu = resolvePerformanceProfile({ mode: 'auto', cpuCount: 4, totalMemBytes: 16 * 1024 ** 3 });
    expect(lowCpu.lowSpec).toBe(true);
    expect(lowCpu.effectiveMode).toBe('low-spec');
    expect(lowCpu.proxyHeight).toBe(480);
    expect(lowCpu.proxyGop).toBe(4);
    expect(lowCpu.bgFfmpegThreads).toBe(2);
    expect(lowCpu.sceneCutMaxWorkers).toBe(1);
    expect(lowCpu.mpvDemuxerLocal).toBe('96MiB');
    expect(lowCpu.webCodecsMaxTotal).toBe(24);
    expect(lowCpu.canvasMaxDpr).toBe(1);

    const lowMem = resolvePerformanceProfile({ mode: 'auto', cpuCount: 8, totalMemBytes: 8 * 1024 ** 3 });
    expect(lowMem.lowSpec).toBe(true);
    expect(lowMem.hardwareReasons).toEqual(['memory']);

    const dualCore = resolvePerformanceProfile({ mode: 'auto', cpuCount: 2, totalMemBytes: 4 * 1024 ** 3 });
    expect(dualCore.bgFfmpegThreads).toBe(1);

    const highSpec = resolvePerformanceProfile({ mode: 'auto', cpuCount: 16, totalMemBytes: 32 * 1024 ** 3 });
    expect(highSpec.lowSpec).toBe(false);
    expect(highSpec.effectiveMode).toBe('balanced');
    expect(highSpec.proxyHeight).toBe(720);
    expect(highSpec.proxyGop).toBe(2);
    expect(highSpec.bgFfmpegThreads).toBe(0);
    expect(highSpec.sceneCutMaxWorkers).toBeNull();
    expect(highSpec.mpvDemuxerLocal).toBe('256MiB');
    expect(highSpec.webCodecsMaxTotal).toBe(75);
  });

  it('手動指定 low-spec 或 balanced 會覆寫硬體自動判斷，非法值退回 auto', () => {
    expect(normalizePerformanceMode('low-spec')).toBe('low-spec');
    expect(normalizePerformanceMode('balanced')).toBe('balanced');
    expect(normalizePerformanceMode('turbo')).toBe('auto');
    expect(detectLowSpecHardware({}).isLowSpec).toBe(false);

    const forcedLow = resolvePerformanceProfile({ mode: 'low-spec', cpuCount: 20, totalMemBytes: 64 * 1024 ** 3 });
    expect(forcedLow.lowSpec).toBe(true);
    expect(forcedLow.hardwareLowSpec).toBe(false);

    const forcedBalanced = resolvePerformanceProfile({ mode: 'balanced', cpuCount: 2, totalMemBytes: 4 * 1024 ** 3 });
    expect(forcedBalanced.lowSpec).toBe(false);
    expect(forcedBalanced.hardwareLowSpec).toBe(true);
  });

  it('mergeRendererConfig 白名單允許合法 performanceMode 並攔截未知值', () => {
    expect(mergeRendererConfig({}, { performanceMode: 'low-spec' })).toEqual({ performanceMode: 'low-spec' });
    expect(mergeRendererConfig({ performanceMode: 'low-spec' }, { performanceMode: 'balanced' })).toEqual({ performanceMode: 'balanced' });
    expect(mergeRendererConfig({ performanceMode: 'low-spec' }, { performanceMode: 'auto' })).toEqual({ performanceMode: 'auto' });
    expect(mergeRendererConfig({ performanceMode: 'low-spec' }, { performanceMode: 'invalid' })).toEqual({ performanceMode: 'low-spec' });
  });

  it('低配備模式讓 buildIngestArgs 產生 480p、1000k、GOP 4 與背景執行緒上限，且 videotoolbox 不重複 -bf 0', () => {
    const low = resolvePerformanceProfile({ mode: 'low-spec', cpuCount: 4, totalMemBytes: 8 * 1024 ** 3 });
    const args = buildIngestArgs({
      src: '/media/sample.mov',
      needsProxy: true,
      proxyPath: '/cache/proxy.mp4',
      encoder: 'h264_videotoolbox',
      performanceProfile: low,
    });
    expect(args.slice(0, 3)).toEqual(['-y', '-threads', '2']);
    const vf = args[args.indexOf('-vf') + 1];
    expect(vf).toContain('480');
    expect(args[args.indexOf('-b:v') + 1]).toBe('1000k');
    expect(args[args.indexOf('-g') + 1]).toBe('4');
    expect(args.filter(token => token === '-bf')).toHaveLength(1);

    const scArgs = buildSceneCutArgs('/media/sample.mov', null, { threads: low.bgFfmpegThreads });
    expect(scArgs).toContain('-threads');
    expect(scArgs[scArgs.indexOf('-threads') + 1]).toBe('2');
  });

  it('makePipeName 在長 TMPDIR 的 macOS 環境下維持在 96 bytes 以內，避免超過 sun_path 上限', () => {
    const longMacTmp = '/var/folders/ab/0123456789abcdef0123456789abcdef/T';
    const sock = makePipeName({ platform: 'darwin', pid: 987654, tmpDir: longMacTmp });
    expect(Buffer.byteLength(sock, 'utf8')).toBeLessThanOrEqual(96);
    expect(sock.endsWith('.sock')).toBe(true);

    const superLongTmp = '/var/folders/ab/very-long-container-sandbox-identifier-segment-0123456789abcdef/T';
    const fallback = makePipeName({ platform: 'darwin', pid: 987654, tmpDir: superLongTmp });
    expect(Buffer.byteLength(fallback, 'utf8')).toBeLessThanOrEqual(96);
    expect(fallback.replace(/\\/g, '/').startsWith('/tmp/st-')).toBe(true);
  });
});
