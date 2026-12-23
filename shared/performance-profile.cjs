'use strict';

const PERFORMANCE_MODES = Object.freeze(['auto', 'balanced', 'low-spec']);
const LOW_SPEC_CPU_THRESHOLD = 4;
const LOW_SPEC_MEMORY_BYTES = Math.round(8.5 * 1024 * 1024 * 1024);

function normalizePerformanceMode(value) {
  return value === 'balanced' || value === 'low-spec' || value === 'auto' ? value : 'auto';
}

function detectLowSpecHardware(info = {}) {
  const cpuCount = Number(info?.cpuCount);
  const totalMemBytes = Number(info?.totalMemBytes);
  const lowCpu = Number.isFinite(cpuCount) && cpuCount > 0 && cpuCount <= LOW_SPEC_CPU_THRESHOLD;
  const lowMem = Number.isFinite(totalMemBytes) && totalMemBytes > 0 && totalMemBytes <= LOW_SPEC_MEMORY_BYTES;
  const reasons = [];
  if (lowCpu) reasons.push('cpu');
  if (lowMem) reasons.push('memory');
  return {
    isLowSpec: lowCpu || lowMem,
    lowCpu,
    lowMem,
    reasons,
  };
}

function resolvePerformanceProfile({ mode = 'auto', cpuCount = null, totalMemBytes = null } = {}) {
  const normalizedMode = normalizePerformanceMode(mode);
  const hw = detectLowSpecHardware({ cpuCount, totalMemBytes });
  const lowSpec = normalizedMode === 'low-spec' || (normalizedMode === 'auto' && hw.isLowSpec);
  const cores = Number.isFinite(Number(cpuCount)) && Number(cpuCount) > 0 ? Math.floor(Number(cpuCount)) : 0;
  const bgFfmpegThreads = lowSpec ? Math.max(1, Math.min(2, cores > 0 ? Math.floor(cores / 2) : 2)) : 0;

  return Object.freeze({
    mode: normalizedMode,
    effectiveMode: lowSpec ? 'low-spec' : 'balanced',
    lowSpec,
    hardwareLowSpec: hw.isLowSpec,
    hardwareReasons: Object.freeze(hw.reasons.slice()),
    proxyHeight: lowSpec ? 480 : 720,
    proxyKbps: lowSpec ? 1000 : 2000,
    proxyMaxKbps: lowSpec ? 1500 : 3000,
    proxyGop: lowSpec ? 4 : 2,
    proxyProfileId: lowSpec ? '480p-1000k-fast-v5' : '720p-2000k-fast-v4',
    bgFfmpegThreads,
    sceneCutMaxWorkers: lowSpec ? 1 : null,
    mpvDemuxerLocal: lowSpec ? '96MiB' : '256MiB',
    mpvDemuxerNetwork: lowSpec ? '192MiB' : '512MiB',
    mpvDemuxerBack: lowSpec ? '64MiB' : '192MiB',
    mpvReadaheadSecs: lowSpec ? 12 : 30,
    mpvFastScale: lowSpec,
    webCodecsMaxBackward: lowSpec ? 12 : 45,
    webCodecsMaxTotal: lowSpec ? 24 : 75,
    wholeMediaByteLimit: lowSpec ? 384 * 1024 * 1024 : 1500 * 1024 * 1024,
    canvasMaxDpr: lowSpec ? 1 : 1.5,
    meterIntervalMs: lowSpec ? 66 : 33,
    aiWorkerIdleMs: lowSpec ? 30000 : 90000,
  });
}

module.exports = {
  PERFORMANCE_MODES,
  LOW_SPEC_CPU_THRESHOLD,
  LOW_SPEC_MEMORY_BYTES,
  normalizePerformanceMode,
  detectLowSpecHardware,
  resolvePerformanceProfile,
};
