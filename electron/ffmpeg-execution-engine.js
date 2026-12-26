/* ==============================================================================
   SUB Tool — FFmpeg Execution & Native Tooling Engine ("electron/ffmpeg-execution-engine.js")
   ==============================================================================
   深層 FFmpeg 執行緒排程、管線建構與原生工具引擎 (FFmpeg Execution Engine)。
   負責跨平台原生工具發現、管線參數組合、進度錯誤解析與行程執行守衛：
   1. 原生執行檔與編碼器偵測 (detectNativeTool / nativeToolCandidates / videoEncoderCandidates / deliveryVideoEncoderArgs / previewVideoEncoderArgs)
   2. FFmpeg 輸出進度與錯誤解析 (FFmpegOutputParser / FFmpegErrorAnalyzer)
   3. 素材 Ingest 管線參數建構 (buildIngestArgs)
   4. FFmpeg 執行管理與 Watchdog 協調器 (createFFmpegExecution)
   ============================================================================== */
'use strict';

const path = require('path');
const nodeFs = require('fs');
const { randomUUID } = require('crypto');
const { spawn: nodeSpawn, spawnSync: nodeSpawnSync } = require('child_process');
const { StringDecoder } = require('string_decoder');
const DiagnosticLog = require('./diagnostic-log');
const ExportWatchdog = require('./export-watchdog');
const { artifactProgress, isDiscOutput } = require('./export-artifact');
const discTools = require('./disc-tools.json');
const { nativeDiscPaths } = require('./disc-authoring');
const { buildDeliveryArgv } = require('./export-plan');
const { isAudioDeliveryFormat } = require('../shared/delivery-formats.cjs');

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function nativeToolCandidates(tool, options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const moduleDir = options.moduleDir || __dirname;
  const resourcesPath = options.resourcesPath || process.resourcesPath || '';
  const env = options.env || process.env;
  const homeDir = options.homeDir || '';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const envPath = env[`${tool.toUpperCase()}_PATH`];

  if (platform === 'win32') {
    if (tool === 'mpv') {
      return unique([
        pathApi.join(moduleDir, 'mpv', 'mpv.exe'),
        pathApi.join(resourcesPath, 'app.asar.unpacked', 'electron', 'mpv', 'mpv.exe'),
        pathApi.join(resourcesPath, 'mpv', 'mpv.exe'),
        pathApi.join(resourcesPath, 'app', 'electron', 'mpv', 'mpv.exe'),
        envPath,
        'mpv',
        'C:\\Program Files\\mpv\\mpv.exe',
        pathApi.join(env.LOCALAPPDATA || '', 'Programs', 'mpv', 'mpv.exe'),
        homeDir && pathApi.join(homeDir, 'scoop', 'shims', 'mpv.exe'),
        homeDir && pathApi.join(homeDir, 'scoop', 'apps', 'mpv', 'current', 'mpv.exe'),
      ]);
    }
    const executable = `${tool}.exe`;
    return unique([
      pathApi.join(moduleDir, 'ffmpeg', executable),
      pathApi.join(resourcesPath, 'app.asar.unpacked', 'electron', 'ffmpeg', executable),
      envPath,
      tool,
      `C:\\Program Files\\FFMPEG\\bin\\${executable}`,
      `C:\\Program Files\\ffmpeg\\bin\\${executable}`,
      `C:\\ffmpeg\\bin\\${executable}`,
    ]);
  }

  const platformArch = `${platform}-${arch}`;
  return unique([
    pathApi.join(moduleDir, 'ffmpeg', platformArch, tool),
    pathApi.join(resourcesPath, 'app.asar.unpacked', 'electron', 'ffmpeg', platformArch, tool),
    envPath,
    tool,
    pathApi.join('/opt/homebrew/bin', tool),
    pathApi.join('/usr/local/bin', tool),
    pathApi.join('/opt/local/bin', tool),
    homeDir && pathApi.join(homeDir, '.local', 'bin', tool),
  ]);
}

function detectNativeTool(tool, options = {}) {
  const spawnSync = options.spawnSync || nodeSpawnSync;
  const versionArgs = options.versionArgs || (tool === 'mpv' ? ['--version'] : ['-version']);
  const attempts = [];

  for (const candidate of nativeToolCandidates(tool, options)) {
    let result;
    try {
      result = spawnSync(candidate, versionArgs, { windowsHide: true, timeout: 5000, stdio: 'pipe' });
    } catch (error) {
      result = { status: null, signal: null, error };
    }
    const attempt = {
      candidate,
      ok: result?.status === 0,
      status: Number.isInteger(result?.status) ? result.status : null,
      signal: result?.signal || null,
      errorCode: result?.error?.code || null,
      errorMessage: result?.error?.message || null,
    };
    attempts.push(attempt);
    if (attempt.ok) return { path: candidate, attempts };
  }

  return { path: null, attempts };
}

function bundledNativeRequirements(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;

  if (platform === 'darwin' && arch === 'arm64') {
    return [
      { relativePath: 'electron/ffmpeg/darwin-arm64/ffmpeg', executable: true },
      { relativePath: 'electron/ffmpeg/darwin-arm64/ffprobe', executable: true },
    ];
  }

  if (platform === 'win32' && arch === 'x64') {
    return [
      { relativePath: 'electron/ffmpeg/ffmpeg.exe', executable: true },
      { relativePath: 'electron/ffmpeg/ffprobe.exe', executable: true },
      { relativePath: 'electron/mpv/mpv.exe', executable: true },
      { relativePath: 'electron/mpv/d3dcompiler_43.dll', executable: false },
      ...discTools.files.map(file => ({
        relativePath: `electron/disc/${file.name}`, executable: !!file.executable, sha256: file.sha256,
      })),
    ];
  }

  throw new Error(`尚未支援 ${platform}/${arch} 的原生工具封裝`);
}

function videoEncoderCandidates(platform = process.platform) {
  if (platform === 'darwin') return ['h264_videotoolbox'];
  if (platform === 'win32') return ['h264_nvenc', 'h264_qsv', 'h264_amf'];
  return [];
}

const { PREVIEW_PROXY_HEIGHT, PREVIEW_PROXY_KBPS, PREVIEW_PROXY_MAX_KBPS } = require('../shared/preview-proxy.cjs');
const PREVIEW_PROXY_PROFILE = '720p-2000k-fast-v4';
const PREVIEW_PROXY_LOW_SPEC_PROFILE = '480p-1000k-fast-v5';
// A source timecode tag otherwise makes the MP4 muxer create a tmcd sample
// spanning the entire video. Preview uses video PTS as its clock.
const PREVIEW_MP4_TIMECODE_ARGS = Object.freeze(['-write_tmcd', '0']);
function previewVideoEncoderArgs(encoderName, { kbps = PREVIEW_PROXY_KBPS, maxKbps = PREVIEW_PROXY_MAX_KBPS } = {}) {
  const rate = ['-b:v', `${kbps}k`, '-maxrate', `${maxKbps}k`, '-bufsize', `${2 * maxKbps}k`];
  switch (encoderName) {
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', ...rate, '-realtime', '1', '-allow_sw', '1', '-bf', '0'];
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p1', '-rc', 'vbr', ...rate, '-forced-idr', '1', '-bf', '0', '-delay', '0'];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'veryfast', ...rate, '-bf', '0'];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'vbr_peak', ...rate, '-bf', '0'];
    default:
      return ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', ...rate];
  }
}

// 正式交付的 filtergraph（trim/setpts/overlay/ass/drawtext）全程在 CPU 運算；
// Windows 上 `-hwaccel auto` 會選用 DXVA2，在 H.264 單幀超過 32 slice（常見於
// 螢幕錄影與 WebRTC）時會以 exit 0 / 0 decode errors 靜默凍結所有 P 幀。
// 維持多核 CPU 參考解碼並交給 GPU 硬體編碼器輸出，兼具正確性與更快吞吐。
function deliveryVideoDecodeArgs() {
  return [];
}

function deliveryVideoEncoderArgs(encoderName, kbps) {
  const bitrate = `${kbps}k`;
  const maxBitrate = `${Math.round(kbps * 1.5)}k`;
  const bufferSize = `${Math.round(kbps * 2)}k`;
  const rateArgs = ['-b:v', bitrate, '-maxrate', maxBitrate, '-bufsize', bufferSize];

  switch (encoderName) {
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', ...rateArgs, '-allow_sw', '1'];
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p6', '-tune', 'hq', '-profile:v', 'high', '-rc', 'vbr', ...rateArgs];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'medium', '-profile:v', 'high', ...rateArgs];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'quality', '-profile:v', 'high', '-rc', 'vbr_peak', ...rateArgs];
    default:
      return ['-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'high', ...rateArgs];
  }
}

function mpvEmbeddingSupported(platform = process.platform) {
  return platform === 'win32';
}

/* 交付能力由實際純計畫決定，不再另存 format → codec 對照表。
   探針只讀 lavfi、寫 null；不讀母素材、不建成品或工作暫存。同一計畫去重 codec，
   不跨工作快取成功：執行檔沒變，其 DLL、系統 runtime 或 GPU 仍可能變更。
   每個進行中的探針各有 owner，取消一份交付不會終止另一份的能力檢查。 */
function createDeliveryCapabilities(options = {}) {
  const spawn = options.spawn || nodeSpawn;
  const getFFmpegPath = options.getFFmpegPath || (() => null);
  const getDiscPaths = options.getDiscPaths || (() => nativeDiscPaths());
  const encoder = options.encoder || {};
  const timeoutMs = options.timeoutMs ?? 8000;
  const active = new Set();
  const drawtextFilterCache = new Map();
  let shutdown = new AbortController();
  let resumeWhenIdle = false;

  const fail = (code, message, cause) => Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) });

  async function ensureDrawtextFilter(ffmpeg, { signal } = {}) {
    signal?.throwIfAborted();
    if (drawtextFilterCache.has(ffmpeg)) {
      if (!drawtextFilterCache.get(ffmpeg)) {
        throw fail('DELIVERY_ENCODER_UNAVAILABLE', '目前 FFmpeg 不支援 drawtext 濾鏡（缺少 libfreetype），無法燒入時間碼');
      }
      return;
    }
    let child;
    try {
      child = spawn(ffmpeg, ['-hide_banner', '-filters'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (cause) {
      throw fail('DELIVERY_ENCODER_UNAVAILABLE', `無法檢查 FFmpeg drawtext 濾鏡能力：${cause.message || cause}`, cause);
    }
    let processError = null, timedOut = false, matched = false, carry = '', tail = '';
    const tokenRe = /(^|\s)drawtext(\s|$)/m;
    const receive = bytes => {
      const chunk = bytes.toString('utf8');
      tail = (tail + chunk).slice(-4000);
      if (!matched) {
        const windowText = carry + chunk;
        if (tokenRe.test(windowText)) matched = true;
        else carry = windowText.slice(-64);
      }
    };
    child.stdout?.on('data', receive);
    child.stderr?.on('data', receive);
    const closed = new Promise(resolve => {
      child.on('error', error => { processError ||= error; });
      child.once('close', (exitCode, exitSignal) => resolve({ exitCode, exitSignal }));
    });
    const stop = () => { try { child.kill('SIGKILL'); } catch (error) { processError ||= error; } };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      if (signal?.aborted) stop();
      const { exitCode, exitSignal } = await closed;
      signal?.throwIfAborted();
      if (processError || timedOut || exitCode !== 0 || exitSignal) {
        const detail = processError?.message || (timedOut ? '能力探針逾時' : tail.trim() || `結束碼 ${exitCode ?? exitSignal}`);
        throw fail('DELIVERY_ENCODER_UNAVAILABLE', `無法確認 FFmpeg drawtext 濾鏡能力：${detail}`, processError);
      }
      drawtextFilterCache.set(ffmpeg, matched);
      if (!matched) {
        throw fail('DELIVERY_ENCODER_UNAVAILABLE', '目前 FFmpeg 不支援 drawtext 濾鏡（缺少 libfreetype），無法燒入時間碼');
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }

  async function probe(executable, args, { signal, code, label, outputToken } = {}) {
    signal?.throwIfAborted();
    let child;
    try {
      child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (cause) {
      throw fail(code, `${label}：${cause.message || cause}`, cause);
    }
    let processError = null, timedOut = false, output = '';
    const receive = bytes => { output = (output + bytes.toString('utf8')).slice(-4000); };
    child.stdout?.on('data', receive);
    child.stderr?.on('data', receive);
    const closed = new Promise(resolve => {
      child.on('error', error => { processError ||= error; });
      child.once('close', (exitCode, exitSignal) => resolve({ exitCode, exitSignal }));
    });
    const stop = () => { try { child.kill('SIGKILL'); } catch (error) { processError ||= error; } };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      if (signal?.aborted) stop();
      const { exitCode, exitSignal } = await closed;
      signal?.throwIfAborted();
      if (processError || timedOut || exitCode !== 0 || exitSignal || (outputToken && !outputToken.test(output))) {
        const detail = processError?.message || (timedOut ? '能力探針逾時' : output.trim() || `結束碼 ${exitCode ?? exitSignal}`);
        throw fail(code, `${label}：${detail}`, processError);
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }

  async function checkReady(spec, { signal } = {}) {
    signal?.throwIfAborted();
    const spaceNote = options.checkSpace ? await options.checkSpace(spec) : undefined;
    signal?.throwIfAborted();
    const ffmpeg = getFFmpegPath();
    if (!ffmpeg) throw fail('DELIVERY_ENCODER_UNAVAILABLE', '找不到交付所需的 ffmpeg');
    if (!isAudioDeliveryFormat(spec.format) && spec.timecodeWatermark) {
      await ensureDrawtextFilter(ffmpeg, { signal });
      signal?.throwIfAborted();
    }
    if (spec.format === 'h264' && encoder.ready) {
      await encoder.ready();
      signal?.throwIfAborted();
    }
    // Font and chapter staging belong to the real delivery runner. This pass
    // reads codec choices only; neither staged artifact exists at admission.
    const plan = buildDeliveryArgv({ ...spec, timecodeWatermark: null, chapters: null }, {
      hwdecArgs: encoder.hwdecArgs, vencArgsBitrate: encoder.bitrateArgs,
      proresArgs: encoder.proresArgs, encoderName: encoder.name?.() || null,
    });
    const required = new Map();
    for (let index = 0; index < plan.args.length - 1; index++) {
      const type = /^-c:([av])(?::\d+)?$/.exec(plan.args[index]);
      if (type) required.set(`${type[1]}:${plan.args[index + 1]}`, { type: type[1], name: plan.args[index + 1] });
    }
    if (!Array.from(required.values()).some(codec => codec.type === 'a')
      || (!isAudioDeliveryFormat(spec.format) && !Array.from(required.values()).some(codec => codec.type === 'v'))) {
      throw fail('DELIVERY_ENCODER_UNAVAILABLE', '交付計畫缺少明確的影音編碼器');
    }
    for (const { type, name } of required.values()) {
      const video = type === 'v';
      const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-f', 'lavfi', '-i',
        video ? 'color=black:s=320x240:r=30:d=0.1'
          : `anullsrc=r=48000:cl=${spec.format === 'mp3' && plan.audioChannels === 1 ? 'mono' : 'stereo'}`,
        '-t', '0.1', `-c:${type}`, name,
        ...(video ? ['-an', '-pix_fmt', /^prores/.test(name) ? 'yuv422p10le' : spec.format === 'xdcam-hd50' ? 'yuv422p' : 'yuv420p'] : ['-vn']),
        ...(spec.format === 'mp3' ? ['-b:a', plan.audioBitrates[0]] : []),
        '-f', 'null', '-'];
      await probe(ffmpeg, args, {
        signal, code: 'DELIVERY_ENCODER_UNAVAILABLE', label: `此交付的編碼器不可用（${name}）`,
        // Short GPU encodes can finish with a positive frame count and zero
        // muxer time because of reordering delay. Audio has no frame counter.
        outputToken: video ? /frame=[1-9]\d*[\s\S]*progress=end/ : /out_time_us=[1-9]\d*[\s\S]*progress=end/,
      });
    }
    if (isDiscOutput(spec.format)) {
      const paths = getDiscPaths();
      const tools = spec.format === 'dvd-iso'
        ? [['dvdauthor', ['--version']], ['mkisofs', ['-version']]] : [['tsmuxer', ['--version']]];
      for (const [name, args] of tools) {
        if (!paths?.[name]) throw fail('DISC_NATIVE_MISSING', `此交付缺少光碟合成工具：${name}`);
        await probe(paths[name], args, {
          signal, code: 'DISC_NATIVE_MISSING', label: `此交付的光碟合成工具不可用（${name}）`,
          outputToken: new RegExp(name, 'i'),
        });
      }
    }
    signal?.throwIfAborted();
    return spaceNote;
  }

  function resume() {
    resumeWhenIdle = true;
    if (active.size) return false;
    shutdown = new AbortController();
    resumeWhenIdle = false;
    return true;
  }

  function assertReady(spec, { signal } = {}) {
    const combined = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
    return track(checkReady(spec, { signal: combined }));
  }

  function selectVideoEncoder(platform = process.platform) {
    const ffmpeg = getFFmpegPath(), signal = shutdown.signal;
    const select = async () => {
      for (const name of videoEncoderCandidates(platform)) {
        signal.throwIfAborted();
        if (!ffmpeg) break;
        try {
          await probe(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-nostats', '-progress', 'pipe:1',
            '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=5:duration=0.2',
            '-c:v', name, '-f', 'null', '-'], { signal, label: name, outputToken: /frame=[1-9]\d*[\s\S]*progress=end/ });
          return name;
        } catch { signal.throwIfAborted(); }
      }
      return 'libx264';
    };
    return track(select());
  }

  function track(work) {
    active.add(work);
    return work.finally(() => {
      active.delete(work);
      if (resumeWhenIdle && !active.size) resume();
    });
  }

  async function cancelAllAndWait() {
    resumeWhenIdle = false;
    shutdown.abort();
    let timer;
    try {
      await Promise.race([
        Promise.allSettled(Array.from(active)),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(fail('NATIVE_CAPABILITY_TERMINATION_PENDING',
            '交付能力探針尚未確認關閉')), options.shutdownTimeoutMs ?? 5000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  return Object.freeze({ assertReady, selectVideoEncoder, cancelAllAndWait, resume });
}

class FFmpegOutputParser {
  constructor(duration = 0) {
    this.duration = Math.max(0, Number(duration) || 0);
    this.speeds = [];
    this.lastSpeedX = null;
    this.lastFps = null;
    this.maps = [];
    this.carry = '';
    this.discardingRecord = false;
  }

  parseChunk(chunk) {
    if (typeof chunk !== 'string') return null;
    let latest = null;
    let start = 0;
    for (const delimiter of chunk.matchAll(/[\r\n]/g)) {
      this.appendRecord(chunk.slice(start, delimiter.index));
      if (!this.discardingRecord) latest = this.parseRecord(this.carry) || latest;
      this.carry = '';
      this.discardingRecord = false;
      start = delimiter.index + 1;
    }
    this.appendRecord(chunk.slice(start));
    return latest;
  }

  appendRecord(text) {
    if (this.discardingRecord) return;
    // Discard the whole oversized record, including its suffix, until CR/LF.
    if (this.carry.length + text.length > 65536) {
      this.carry = '';
      this.discardingRecord = true;
    } else this.carry += text;
  }

  flush() {
    const progress = this.discardingRecord ? null : this.parseRecord(this.carry);
    this.carry = '';
    this.discardingRecord = false;
    return progress;
  }

  parseRecord(record) {
    const fMatch = /\bfps=\s*([\d.]+)/.exec(record);
    if (fMatch) {
      const fpsVal = parseFloat(fMatch[1]);
      if (Number.isFinite(fpsVal) && fpsVal >= 0) {
        this.lastFps = fpsVal;
      }
    }

    const sMatch = /speed=\s*([\d.]+)x/.exec(record);
    if (sMatch) {
      const speedVal = parseFloat(sMatch[1]);
      if (Number.isFinite(speedVal) && speedVal > 0) {
        this.speeds.push(speedVal);
        if (this.speeds.length > 5) this.speeds.shift();
        this.lastSpeedX = this.speeds.reduce((a, b) => a + b, 0) / this.speeds.length;
      }
    }

    const map = /^\s*Stream #\d+:\d+ -> #\d+:\d+ \((.*)\)\s*$/.exec(record);
    if (map && this.maps.length < 8) {
      let depth = 0;
      for (const char of map[1]) {
        if (char === '(') depth++;
        else if (char === ')') depth--;
        if (depth < 0) break;
      }
      if (depth === 0) this.maps.push(map[1]);
    }

    const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(record);
    if (m && this.duration > 0) {
      const t = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
      let etaS = null;
      if (this.speeds.length > 0) {
        const avgSpeed = this.speeds.reduce((a, b) => a + b, 0) / this.speeds.length;
        if (avgSpeed > 0) {
          etaS = Math.max(0, (this.duration - t) / avgSpeed);
        }
      }
      const pct = Math.max(0, Math.min(99, Math.round((t / this.duration) * 100)));
      return { pct, etaS };
    }
    return null;
  }
}

class FFmpegErrorAnalyzer {
  static analyze(fullLog = '', code, watchdogFailure, watchdogResult, outPath) {
    let summary = '';
    const logStr = typeof fullLog === 'string' ? fullLog : '';
    const mNoSuchFile = logStr.match(/(.*): No such file or directory/);

    if (watchdogFailure?.code === 'OUTPUT_BUSY') {
      summary = `同一個輸出檔案正在由另一份工作使用：${outPath || ''}`;
    } else if (watchdogFailure?.message) {
      summary = watchdogFailure.message;
    } else if (watchdogResult?.cleanup?.retainedLease) {
      summary = watchdogResult.cleanup.error?.message || '半成品尚未安全刪除，輸出鎖已保留';
    } else if (mNoSuchFile) {
      summary = `找不到來源檔：${mNoSuchFile[1]}`;
    } else if (logStr.includes('No space left on device')) {
      summary = '磁碟空間不足';
    } else if (logStr.match(/Unknown encoder '([^']+)'/)) {
      summary = `編碼器不可用：${logStr.match(/Unknown encoder '([^']+)'/)[1]}`;
    } else if (logStr.includes('Permission denied')) {
      const mPerm = logStr.match(/(.*): Permission denied/);
      summary = '輸出路徑無寫入權限' + (mPerm ? `：${mPerm[1]}` : '');
    } else if (logStr.includes('Filtergraph') && (logStr.includes('parse error') || logStr.includes('error parsing'))) {
      summary = 'Filtergraph 解析失敗';
    } else {
      const lines = logStr.split('\n');
      if (lines.length <= 40) {
        summary = lines.join('\n');
      } else {
        summary = lines.slice(0, 20).join('\n') + '\n...\n' + lines.slice(-20).join('\n');
      }
    }

    if (watchdogResult?.cleanup?.retainedLease && watchdogResult.cleanup.releaseError) {
      summary += `\n輸出鎖已保留：${watchdogResult.cleanup.releaseError.message}`;
    }
    const errorCode = watchdogFailure?.code || (watchdogResult?.cleanup?.retainedLease ? 'PARTIAL_CLEANUP_FAILED' : 'FFMPEG_EXIT');
    return { summary, errorCode };
  }
}

// GPU 縮放只處理已確認的 SDR YUV；旋轉、交錯、RGB、HDR 與 full-range
// 沿用原本的軟體色彩／幾何濾鏡。編碼器可用不代表某份來源能硬解。
function previewPipelineCandidates({ encoder = 'libx264', video, needsProxy = true } = {}) {
  encoder ||= 'libx264';
  const software = { encoder, mode: 'software', label: encoder === 'libx264' ? 'CPU 轉檔' : 'GPU 編碼' };
  if (!needsProxy || encoder === 'libx264') return [software];
  const candidates = [];
  const missing = value => !value || ['unknown', 'unspecified', 'reserved'].includes(value);
  const safeTransfer = missing(video?.colorTransfer) || ['bt709', 'smpte170m', 'smpte240m', 'bt470m', 'bt470bg'].includes(video.colorTransfer);
  const safeFieldOrder = video && (video.fieldOrder === undefined || ['progressive', 'unknown'].includes(video.fieldOrder));
  const gpuScale = encoder === 'h264_nvenc' && video?.width > 0 && video?.height > 0
    && !video.displayTransform && safeFieldOrder && safeTransfer
    && video.colorSpace !== 'gbr' && !['pc', 'jpeg', 'full'].includes(video.colorRange)
    && ['yuv420p', 'nv12', 'yuv422p', 'yuv422p10le', 'yuv420p10le', 'p010le', 'yuv444p', 'yuv444p10le'].includes(video.pixelFormat);
  if (gpuScale) {
    const nvdec420 = ['h264', 'hevc'].includes(video.codec) && ['yuv420p', 'nv12'].includes(video.pixelFormat);
    const hevcMain10 = video.codec === 'hevc' && ['yuv420p10le', 'p010le'].includes(video.pixelFormat);
    if (nvdec420 || hevcMain10) {
      candidates.push({ encoder, mode: 'cuda', label: 'GPU 解碼／縮放／編碼' });
    }
    candidates.push({ encoder, mode: 'cuda-upload', label: 'GPU 縮放／編碼' });
  } else {
    candidates.push({ encoder, mode: 'compatible', label: 'GPU 編碼' });
  }
  return [...candidates, software, { encoder: 'libx264', mode: 'software', label: 'CPU 轉檔' }];
}

// 只處理明確的硬體相容性錯誤；來源、磁碟、權限及取消錯誤仍交回原 owner。
// stderr 由同一次 execute 的 onStderr 提供，不重讀或推測其他工作的日誌。
function previewFallbackAllowed(candidate, error, stderr = '') {
  if (!candidate || candidate.encoder === 'libx264' || error?.code !== 'FFMPEG_EXIT' || error.signal) return false;
  const detail = `${stderr}\n${error.message || ''}`;
  if (/permission denied|access (?:is )?denied|no space left|disk (?:is )?full|input\/output error|invalid data found when processing input/i.test(detail)) return false;
  if (/CUDA_ERROR_|cannot load[^\n]*(?:cuda|nvenc|nvencode)|no (?:cuda capable|capable) devices|(?:openencodesessionex|initializeencoder) failed|(?:cuda|nvenc|qsv|amf|videotoolbox)[^\n]*(?:initiali[sz].*(?:fail|error)|not supported|unsupported|device.*(?:fail|error)|cannot create compression session|error creating compression session)|driver[^\n]*(?:nvenc|cuda)|(?:failed|error)[^\n]*(?:initiali[sz].*)?(?:cuda|nvenc|qsv|amf|videotoolbox)/i.test(detail)) return true;
  return ['cuda', 'cuda-upload'].includes(candidate.mode)
    && /no device available for decoder: device type cuda needed for codec|no such filter[^\n]*(?:scale_cuda|hwupload_cuda)|impossible to convert between the formats|failed to configure output pad|error reinitializing filters/i.test(detail);
}

function buildIngestArgs({
  src,
  needsProxy,
  proxyPath,
  fc,
  channels,
  chMaps,
  waveLabel,
  wavePath,
  previewMixLabel,
  encoder,
  video,
  pipeline,
  isStream = false,
  performanceProfile = null,
}) {
  encoder = pipeline?.encoder || encoder;
  let hwdec = [];
  if (pipeline?.mode === 'cuda') {
    hwdec = ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'];
  }

  const threadCap = Number(performanceProfile?.bgFfmpegThreads) > 0
    ? ['-threads', String(Math.floor(performanceProfile.bgFfmpegThreads))]
    : [];
  const args = ['-y', ...threadCap, ...hwdec, '-i', src];

  if (fc && fc.length) args.push('-filter_complex', fc.join(';'));

  if (needsProxy && proxyPath) {
    const proxyHeight = Number(performanceProfile?.proxyHeight) > 0
      ? Math.floor(performanceProfile.proxyHeight)
      : PREVIEW_PROXY_HEIGHT;
    const proxyKbps = Number(performanceProfile?.proxyKbps) > 0
      ? Math.floor(performanceProfile.proxyKbps)
      : PREVIEW_PROXY_KBPS;
    const proxyMaxKbps = Number(performanceProfile?.proxyMaxKbps) > 0
      ? Math.floor(performanceProfile.proxyMaxKbps)
      : PREVIEW_PROXY_MAX_KBPS;
    // Evaluate after autorotation so a low-resolution source keeps its own height.
    const height = `'clip(trunc(ih/2)*2,2,${proxyHeight})'`;
    const cpuScale = `scale=-2:${height}`;
    const upload = pipeline?.mode === 'cuda-upload' ? 'format=yuv420p,hwupload_cuda,' : '';
    const scale = ['cuda', 'cuda-upload'].includes(pipeline?.mode)
      ? `${upload}scale_cuda=-2:${height}:format=yuv420p:interp_algo=bicubic`
      : `${cpuScale},format=yuv420p`;
    let vf = `setpts=PTS-STARTPTS,${scale}`;
    // Freeze the source interpretation before changing its dimensions. Chromium
    // replaces incomplete H.264 color metadata as a whole using source height,
    // even when a matrix alone was tagged; fully specified sources retain theirs.
    // VP9 / AV1 use frame metadata instead of this resolution fallback.
    const missingColor = value => !value || ['unknown', 'unspecified', 'reserved'].includes(value);
    const usesFrameColor = ['vp9', 'av1'].includes(video?.codec);
    const incompleteColor = video && [video.colorSpace, video.colorPrimaries, video.colorTransfer].some(missingColor);
    const vp9FrameMatrix = { bt709: 'bt709', bt470bg: 'smpte170m', smpte170m: 'smpte170m', smpte240m: 'smpte240m' }[video?.colorSpace];
    if (video && (video.colorSpace === 'gbr' || /^(gbr|rgb|bgr)/.test(video.pixelFormat || ''))) {
      // RGB has no YCbCr input matrix. Convert its samples into an explicitly
      // tagged 709 Proxy; relabeling an implicit 601 conversion would alter color.
      const primaries = missingColor(video.colorPrimaries) ? 'bt709' : 'auto';
      const transfer = missingColor(video.colorTransfer) ? 'bt709' : 'auto';
      vf = `setpts=PTS-STARTPTS,${cpuScale}:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=${primaries}:color_trc=${transfer}:range=limited`;
    } else if (video?.codec === 'vp9' && vp9FrameMatrix && incompleteColor) {
      // Chromium's VP9 decoder expands the bitstream's SDR color enum into a
      // complete color space. H.264 would discard this partial tag after resize.
      // Complete the tag after scaling so FFmpeg keeps the decoded sample values.
      const range = missingColor(video.colorRange) ? 'limited' : 'auto';
      vf = `setpts=PTS-STARTPTS,${scale},setparams=colorspace=${vp9FrameMatrix}:color_primaries=${vp9FrameMatrix}:color_trc=${vp9FrameMatrix}:range=${range}`;
    } else if (video?.width > 0 && video?.height > 0
      && (usesFrameColor ? missingColor(video.colorSpace) : incompleteColor)) {
      // Chromium's natural size grows height for narrow pixels (SAR < 1).
      const [sarWidth, sarHeight] = String(video.sampleAspectRatio || '1:1').split(':').map(Number);
      const scaledHeight = sarWidth > 0 && sarHeight > sarWidth ? Math.round(video.height * sarHeight / sarWidth) : video.height;
      const sourceHeight = scaledHeight > 0 && scaledHeight <= 2147483647 ? scaledHeight : video.height;
      const matrix = sourceHeight >= 720 || usesFrameColor ? 'bt709' : 'smpte170m';
      const primaries = usesFrameColor && !missingColor(video.colorPrimaries) ? 'auto' : matrix;
      const transfer = usesFrameColor && !missingColor(video.colorTransfer) ? 'auto' : matrix;
      const range = missingColor(video.colorRange) ? 'limited' : 'auto';
      vf = `setpts=PTS-STARTPTS,setparams=colorspace=${matrix}:color_primaries=${primaries}:color_trc=${transfer}:range=${range},${scale}`;
    }
    const vencArgs = previewVideoEncoderArgs(encoder, { kbps: proxyKbps, maxKbps: proxyMaxKbps });
    args.push('-map', '0:v:0');
    // FLAC has no encoder priming. Each fragment can preserve the first
    // sample and video frame zero without extending the Proxy's clock.
    // Non-streaming single-file Proxy uses standard AAC (+faststart elst) so
    // any player opens it with audio and compact size.
    if (previewMixLabel) {
      if (isStream) {
        args.push('-map', previewMixLabel, '-c:a', 'flac', '-strict', '-2',
          '-frame_size:a', '480', '-compression_level:a', '2', '-shortest');
      } else {
        args.push('-map', previewMixLabel, '-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '128k', '-shortest');
      }
    } else args.push('-an');
    args.push('-vf', vf, ...vencArgs);

    // 極短閉合 GOP (Ultra-Short Closed GOP) 預覽規格：
    // 統一所有硬體／軟體編碼器使用 -g 2、-bf 0、-flags +cgop：
    // 一方面符合 NVIDIA NVENC SDK 強制要求（gopLength > numBFrames + 1），
    // 另一方面在 720p 2000k 碼率下可讓純 CPU libx264 退路與硬體編碼器同樣維持清晰畫質，
    // 同時將隨機 seek 解碼依賴限制在最多 1 張前序 I 幀。
    const gop = String(Number(performanceProfile?.proxyGop) >= 2 ? Math.floor(performanceProfile.proxyGop) : 2);
    args.push('-g', gop, '-keyint_min', gop, ...(vencArgs.includes('-bf') ? [] : ['-bf', '0']), '-flags', '+cgop');

    const movFlags = isStream ? 'frag_keyframe+empty_moov+default_base_moof' : '+faststart';
    args.push('-movflags', movFlags, ...PREVIEW_MP4_TIMECODE_ARGS, proxyPath);
  }

  (channels || []).forEach((c, k) => {
    args.push('-map', chMaps[k], '-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '128k', c.file);
  });

  if (waveLabel && wavePath) {
    args.push('-map', waveLabel, '-ac', '1', '-ar', '4000', '-c:a', 'pcm_s16le', wavePath);
  }

  return args;
}

function summarizeFFmpegHardware(args = []) {
  if (!Array.isArray(args) || !args.length) return null;
  let hwaccel = null;
  let venc = null;
  let hasVn = false;
  let hasVideoFilterCuda = false;
  let singleThread = false;

  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || '');
    const next = i + 1 < args.length ? String(args[i + 1] || '') : '';
    if (a === '-vn') hasVn = true;
    else if (a === '-hwaccel' && next) hwaccel = next.toLowerCase();
    else if (/^-c:v(?::\d+)?$/.test(a) && next) venc = next.toLowerCase();
    else if ((a === '-vf' || a === '-filter_complex') && /scale_cuda|hwupload_cuda/i.test(next)) hasVideoFilterCuda = true;
    else if (a === '-threads' && next === '1') singleThread = true;
  }

  if (hasVn || (!venc && args.includes('pcm_s16le') && !args.includes('rawvideo'))) {
    return singleThread ? '純音訊精確解碼 (I/O 導向)' : '純音訊多聲道解碼';
  }
  if (!venc && args.includes('rawvideo')) {
    return hwaccel ? `GPU 硬解(${hwaccel}) 影像掃描` : 'CPU 多核解碼掃描';
  }
  if (!venc) return null;

  const decLabel = hwaccel === 'cuda'
    ? 'NVDEC 硬解'
    : hwaccel
      ? `GPU 硬解(${hwaccel})`
      : 'CPU 多核解碼';

  let encLabel = venc;
  if (venc.includes('nvenc')) encLabel = 'GPU NVENC 硬編';
  else if (venc.includes('qsv')) encLabel = 'GPU QSV 硬編';
  else if (venc.includes('amf')) encLabel = 'GPU AMF 硬編';
  else if (venc.includes('videotoolbox')) encLabel = 'GPU VideoToolbox 硬編';
  else if (venc === 'libx264' || venc === 'libx265') encLabel = `CPU 多核編碼(${venc})`;
  else if (venc.startsWith('prores')) encLabel = 'CPU 多核 ProRes 編碼';
  else if (venc === 'mpeg2video') encLabel = 'CPU 多核 MPEG-2 編碼';
  else if (venc === 'copy') encLabel = '直接封裝(免重編)';

  const scalePart = hasVideoFilterCuda ? ' + CUDA 縮放' : '';
  return `${decLabel}${scalePart} → ${encLabel}`;
}

function createFFmpegExecution(options = {}) {
  const fs = options.fs || nodeFs;
  const spawnDirect = options.spawnDirect || nodeSpawn;
  const spawnWatchdog = options.spawnWatchdog || ExportWatchdog.spawnExportWatchdog;
  const getFFmpegPath = options.getFFmpegPath || (() => null);
  const getUserDataDir = options.getUserDataDir || (() => process.cwd());
  const getQueueDir = options.getQueueDir || (() => null);
  const getSharedOutputLock = options.getSharedOutputLock || (() => null);
  const now = options.now || (() => Date.now());
  const directExecutions = new Set();
  const activeRuns = new Set();
  let shuttingDown = false;
  let resumeWhenIdle = false;

  // Observers cannot decide native completion or prevent the close barrier from
  // settling. Isolate only their invocation; parser/native failures stay visible.
  const observe = notify => {
    try {
      const result = notify();
      if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
    } catch (ignored) {}
  };

  const shutdownError = () => {
    const error = new Error('FFmpeg 執行環境正在關閉');
    error.code = 'FFMPEG_SHUTTING_DOWN';
    return error;
  };
  function execute(args, executionOptions = {}) {
    const startedAt = now();
    let lastPct = 0;
    const isDirect = executionOptions.executionKind === 'direct';
    const entry = isDirect && !shuttingDown ? { process: null, cancelled: false, completion: null } : null;
    if (entry) directExecutions.add(entry);
    const runInfo = {
      kind: isDirect ? 'direct' : 'watchdog',
      jobId: executionOptions.jobId || null,
      label: executionOptions.label || null,
      pid: null,
      watchdogPid: null,
      pct: null,
      speedX: null,
      fps: null,
      hwSummary: summarizeFFmpegHardware(args),
      startedAt,
    };
    activeRuns.add(runInfo);
    const work = isDirect && shuttingDown ? Promise.reject(shutdownError()) : executeProcess(args, {
      ...executionOptions,
      isCancelled: () => Boolean(entry?.cancelled || (isDirect && executionOptions.isCancelled?.())),
      onTelemetry: telemetry => {
        if (Number.isFinite(telemetry?.speedX) && telemetry.speedX > 0) {
          runInfo.speedX = Math.round(telemetry.speedX * 100) / 100;
        }
        if (Number.isFinite(telemetry?.fps) && telemetry.fps > 0) {
          runInfo.fps = Math.round(telemetry.fps * 10) / 10;
        }
      },
      onProgress: progress => {
        lastPct = progress.pct;
        if (Number.isFinite(progress?.pct)) runInfo.pct = progress.pct;
        return executionOptions.onProgress?.(progress);
      },
      onProcess: process => {
        if (process?.ready && process?.child) {
          runInfo.watchdogPid = process.child.pid || null;
          process.ready.then(msg => { if (msg?.ffmpegPid) runInfo.pid = msg.ffmpegPid; }).catch(() => {});
        } else {
          runInfo.pid = process?.pid || null;
        }
        if (entry) {
          entry.process = process;
          if (entry.cancelled) { try { process.kill(); } catch (error) {} }
        }
        executionOptions.onProcess?.(process);
      },
    });
    const terminal = (outcome, error) => {
      // 媒體快取 owner 還須原子提交索引，由它發布整個工作終態。
      if (executionOptions.deferTerminal) return;
      const payload = {
        jobId: executionOptions.jobId, label: executionOptions.label,
        pct: outcome === 'success' ? 100 : lastPct,
        done: true, outcome, elapsedMs: now() - startedAt,
        ...(error ? { errorCode: error.code || 'FFMPEG_EXIT', errorMsg: error.message || String(error) } : {}),
      };
      // A progress observer cannot change the native result after it has settled.
      observe(() => {
        if (executionOptions.sender && (typeof executionOptions.shouldSend !== 'function' || executionOptions.shouldSend())) {
          return options.send?.(executionOptions.sender, 'task-progress', payload);
        }
      });
      // Queued callbacks describe encoding/authoring; only the artifact owner completes them.
      if (isDirect) observe(() => executionOptions.onProgress?.(payload));
    };
    const completion = work.then(result => {
      activeRuns.delete(runInfo);
      terminal('success');
      return result;
    }, error => {
      activeRuns.delete(runInfo);
      terminal('failed', error);
      throw error;
    });
    if (entry) {
      entry.completion = completion.catch(() => {}).finally(() => {
        directExecutions.delete(entry);
        if (resumeWhenIdle && !directExecutions.size) shuttingDown = false;
      });
    }
    return completion;
  }

  async function cancelAllAndWait({ timeoutMs = 10000 } = {}) {
    shuttingDown = true;
    resumeWhenIdle = false;
    for (const entry of directExecutions) {
      const wasCancelled = entry.cancelled;
      entry.cancelled = true;
      if (entry.process && entry.process.exitCode == null && entry.process.signalCode == null) {
        try { entry.process.kill(wasCancelled ? 'SIGKILL' : 'SIGTERM'); } catch (error) {}
      }
    }
    let timer;
    try {
      await Promise.race([
        Promise.all([...directExecutions].map(entry => entry.completion)),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error('FFmpeg 尚未確認關閉，不能清除暫存檔');
            error.code = 'FFMPEG_TERMINATION_PENDING';
            reject(error);
          }, timeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  function watchdogScriptPath() {
    const moduleDir = options.moduleDir || __dirname;
    const localPath = path.join(moduleDir, 'export-watchdog.js');
    if (!options.isPackaged?.()) return localPath;
    const unpackedPath = path.join(
      options.getResourcesPath?.() || '',
      'app.asar.unpacked',
      'electron',
      'export-watchdog.js',
    );
    return fs.existsSync(unpackedPath) ? unpackedPath : localPath;
  }

  function executeProcess(args, {
    executionKind,
    onStderr,
    onProgress,
    onTelemetry,
    duration,
    sender,
    jobId,
    label,
    onProcess,
    cwd,
    outPath,
    shouldSend,
    outputFormat,
    verification,
    reverseFeeds,
    discAudioPlan,
    discVideoFps,
    outputAuthority,
    sourcePaths,
    inputEvidence,
    inputDescriptor,
    inputBytes,
    outputDescriptor,
    waveformDescriptor,
    isCancelled,
  } = {}) {
    return new Promise((resolve, reject) => {
      if (executionKind !== 'direct' && executionKind !== 'queued-delivery') {
        reject(new TypeError('FFmpeg 執行缺少有效的 executionKind'));
        return;
      }
      const isQueueExport = executionKind === 'queued-delivery';
      let frozenInput;
      if (inputBytes !== undefined) {
        const pipeInputs = Array.isArray(args) ? args.filter((arg, index) => arg === '-i' && args[index + 1] === 'pipe:0').length : 0;
        if (isQueueExport || !Buffer.isBuffer(inputBytes) || !inputBytes.length || inputBytes.length > 20_000_000
          || inputDescriptor !== undefined || pipeInputs !== 1) {
          reject(new TypeError('inputBytes 只接受 direct 工作的單一 pipe:0 輸入，最大 20 MB'));
          return;
        }
        // The caller may mutate its Buffer immediately after execute returns.
        frozenInput = Buffer.from(inputBytes);
      }
      if (inputEvidence !== undefined && (!isQueueExport || !Array.isArray(inputEvidence))) {
        reject(new TypeError('inputEvidence 只接受交付工作建立的證據陣列'));
        return;
      }
      if (inputDescriptor !== undefined && (isQueueExport || !Number.isSafeInteger(inputDescriptor)
        || inputDescriptor < 3 || !Array.isArray(args)
        || !args.some((arg, index) => arg === '-i' && args[index + 1] === 'fd:')
        || inputDescriptor === outputDescriptor)) {
        reject(new TypeError('inputDescriptor 只接受 direct 工作持有且與輸出不同的有效檔案描述符'));
        return;
      }
      if (outputDescriptor !== undefined && (isQueueExport || !Number.isSafeInteger(outputDescriptor)
        || outputDescriptor < 3 || !Array.isArray(args) || args.at(-1) !== 'fd:')) {
        reject(new TypeError('outputDescriptor 只接受 direct 工作持有的有效檔案描述符'));
        return;
      }
      if (waveformDescriptor !== undefined && (outputDescriptor === undefined || !Number.isSafeInteger(waveformDescriptor)
        || waveformDescriptor < 3 || waveformDescriptor === outputDescriptor || waveformDescriptor === inputDescriptor
        || !args.some((arg,index)=>arg === '-fd' && args[index+1] === '3' && args[index+2] === 'fd:'))) {
        reject(new TypeError('波形副輸出須有獨立的檔案描述符'));
        return;
      }
      const queueDir = isQueueExport ? getQueueDir() : null;
      if (isQueueExport && (typeof queueDir !== 'string' || !queueDir.trim()
        || typeof jobId !== 'string' || !jobId.trim()
        || typeof outPath !== 'string' || !outPath.trim())) {
        reject(new Error('匯出 watchdog 缺少佇列目錄、工作識別或輸出路徑'));
        return;
      }
      const sharedLock = isQueueExport ? getSharedOutputLock() : null;
      if (isQueueExport && (!sharedLock || typeof sharedLock.sharedQueueDir !== 'string' || !sharedLock.sharedAuthority)) {
        const error = new Error('共用輸出鎖目錄無法使用，無法開始交付');
        error.code = 'SHARED_OUTPUT_LOCK_UNAVAILABLE';
        reject(error);
        return;
      }
      const ffmpegPath = getFFmpegPath();
      if (!ffmpegPath) {
        reject(new Error('找不到 ffmpeg'));
        return;
      }

      if (isQueueExport) options.ensureQueueDir?.();

      const startedAt = now();
      // 同類背景工作可同毫秒啟動；每份 direct 工作獨占記錄與刪除資格，
      // 不能讓一份成功收尾刪掉另一份仍在寫入的失敗診斷。
      const logPath = isQueueExport
        ? DiagnosticLog.queueLogPath(queueDir, jobId)
        : path.join(getUserDataDir(), `export-${startedAt}-${randomUUID()}-${jobId || 'task'}.log`);
      const logStream = fs.createWriteStream(logPath, { flags: 'wx' });
      let logOwner = null;
      let logError = null;
      logStream.once('open', descriptor => {
        try { logOwner = DiagnosticLog.record(logPath, descriptor, isQueueExport ? jobId : null, fs); }
        catch (error) { logError = error; }
      });
      const ownsLog = () => {
        const current = DiagnosticLog.load(logPath, fs);
        return DiagnosticLog.matchesOwner(current, logOwner);
      };
      const readOwnedLog = fallback => DiagnosticLog.read(logPath, logOwner, fallback, fs);
      const deleteOwnedLog = async () => { try { await DiagnosticLog.remove(logPath, logOwner, fs); } catch (error) {} };
      let logFinishPromise = null;
      // finish 只代表寫入完成，close 才確認 fd 已釋放；錯誤也可能早於 native close。
      const logClosed = new Promise(done => {
        if (logStream.closed) done();
        else logStream.once('close', done);
      });
      let tail = '';
      let settled = false;
      let watchdogFailure = null;
      const parser = new FFmpegOutputParser(duration);
      const stderrDecoder = new StringDecoder('utf8');
      const maySend = () => typeof shouldSend !== 'function' || shouldSend();

      logStream.on('error', error => {
        logError = error;
        try { options.onLogError?.(logPath, error); } catch (ignored) {}
      });
      const writeLog = data => {
        if (logError) return;
        try { logStream.write(data); } catch (error) { logError = error; }
      };
      const finishLog = () => {
        if (logFinishPromise) return logFinishPromise;
        logFinishPromise = logClosed;
        if (!logStream.destroyed && !logStream.writableEnded) {
          try { logStream.end(); }
          catch (error) { logError ||= error; logStream.destroy(); }
        }
        return logFinishPromise;
      };
      const report = data => {
        const payload = { jobId, label, ...data, elapsedMs: now() - startedAt };
        observe(() => {
          if (sender && maySend() && typeof options.send === 'function') {
            return options.send(sender, 'task-progress', payload);
          }
        });
        if (onProgress) observe(() => onProgress(payload));
      };
      const reportParsedProgress = progress => {
        if (progress && (sender || onProgress)) report({ ...progress, pct: artifactProgress(outputFormat, 'encode', progress.pct) });
      };
      const consumeText = text => {
        if (!text) return;
        if (typeof onStderr === 'function') observe(() => onStderr(text));
        tail += text;
        if (tail.length > 8000) tail = tail.slice(-8000);
        const parsed = parser.parseChunk(text);
        if (onTelemetry && (parser.lastSpeedX !== null || parser.lastFps !== null)) {
          observe(() => onTelemetry({ speedX: parser.lastSpeedX, fps: parser.lastFps }));
        }
        reportParsedProgress(parsed);
      };
      const consumeStderr = data => {
        if (settled) return;
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
        writeLog(bytes); // retain the original pipe bytes in the diagnostic log
        consumeText(stderrDecoder.write(bytes));
      };

      const finishProcess = async (code, watchdogResult = null, processError = null, signal = null) => {
        if (settled) return;
        settled = true;
        consumeText(stderrDecoder.end());
        reportParsedProgress(parser.flush());
        await finishLog();
        if (processError) { await deleteOwnedLog(); reject(processError); return; }
        if (isCancelled?.()) {
          await deleteOwnedLog();
          const error = new Error('FFmpeg 工作已取消');
          error.name = 'AbortError'; error.code = 'ABORT_ERR';
          reject(error); return;
        }
        if (code === 0 && !signal && (!watchdogResult || watchdogResult.ok)) {
          // 成功通知也不能早於本次記錄刪除的收尾；刪除失敗仍保留原生結果。
          await deleteOwnedLog();
          resolve({ tail, maps: parser.maps });
          return;
        }

        let fullLog = readOwnedLog(tail);
        // wx 可能因同名外來檔失敗；未取得記錄時只使用自己的 stderr，
        // 不能讀取、刪除或以 LOG_PATH 發布那個不屬於本次執行的檔案。
        if (logError) fullLog += `\n\n[無法寫入完整記錄：${logError.message || logError}]`;
        const { summary, errorCode } = FFmpegErrorAnalyzer.analyze(
          fullLog,
          code,
          watchdogFailure,
          watchdogResult,
          outPath,
        );
        const logReference = ownsLog() ? `[LOG_PATH]${logPath}[/LOG_PATH]` : '';
        const failure = new Error(`${logReference}ffmpeg 結束碼 ${code}\n${summary}`);
        failure.code = errorCode;
        failure.watchdogResult = watchdogResult;
        if (signal) failure.signal = signal;
        // 成功會刪除記錄，從未授予其開啟能力；只讓已關檔且保留下來的
        // 真實失敗診斷交給主程序授權，不能把整個 userData 開放給 shell。
        if (ownsLog()) observe(() => options.onLogRetained?.(logPath));
        reject(failure);
      };

      writeLog(`> ffmpeg ${args.map(value => value.includes(' ') ? `"${value}"` : value).join(' ')}\n\n`);
      if (isQueueExport) {
        let controller;
        try { controller = spawnWatchdog({
          ffmpegPath,
          args,
          cwd,
          outPath,
          jobId,
          queueDir,
          ...sharedLock,
          ...(outputAuthority ? { outputAuthority } : {}),
          ...(sourcePaths ? { sourcePaths } : {}),
          ...(inputEvidence ? { inputEvidence } : {}),
          ...(outputFormat ? { outputFormat } : {}),
          ...(verification && options.getFFprobePath ? { verification, ffprobePath: options.getFFprobePath() } : {}),
          ...(reverseFeeds?.length ? { reverseFeeds } : {}),
          ...(discAudioPlan ? { discAudioPlan } : {}),
          ...(discVideoFps ? { discVideoFps } : {}),
        }, {
          scriptPath: watchdogScriptPath(),
          onStderr: consumeStderr,
          onMessage: message => {
            if (message?.type === 'error' && !watchdogFailure) watchdogFailure = message;
            if (message?.type === 'progress') report(message.progress);
          },
        }); } catch (error) { void finishProcess(1, null, error); return; }
        controller.ready.catch(() => {});
        let processError = null;
        try { onProcess?.(controller); }
        catch (error) { processError = error; try { controller.stop(); } catch (ignored) {} }
        controller.completion.then(result => {
          const code = result.ok ? 0 : (Number.isInteger(result.code) ? result.code : 1);
          return finishProcess(code, result, processError);
        }).catch(error => {
          watchdogFailure ||= error;
          return finishProcess(1, { ok: false, startupError: true });
        });
        return;
      }

      let process;
      try { process = spawnDirect(ffmpegPath, args, {
        windowsHide: true,
        ...(cwd ? { cwd } : {}),
        ...((inputDescriptor !== undefined || frozenInput || outputDescriptor !== undefined)
          ? { stdio: [frozenInput ? 'pipe' : inputDescriptor ?? 'ignore', outputDescriptor ?? 'pipe', 'pipe',
            ...(waveformDescriptor === undefined ? [] : [waveformDescriptor])] } : {}),
      }); }
      catch (error) { void finishProcess(1, null, error); return; }
      if (Number.isInteger(process?.pid) && process.pid > 0 && /ffmpeg/i.test(path.basename(ffmpegPath || ''))) {
        try { require('node:os').setPriority(process.pid, require('node:os').constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
      }
      let processError = null;
      process.stderr?.on('data', consumeStderr);
      // A later SIGKILL/shutdown can fail after the initial SIGTERM error.
      // Keep observing this child until close; the first error remains its result.
      process.on('error', error => { processError ||= error; });
      let inputFinished = !frozenInput, inputStopped = false;
      const stdin = process.stdin;
      const inputFailure = error => {
        if (inputStopped) return;
        inputStopped = true;
        processError ||= error;
        try { stdin?.destroy(); } catch (ignored) {}
        try { if (!process.killed) process.kill(); } catch (ignored) {}
      };
      if (frozenInput && stdin) {
        stdin.on('error', inputFailure);
        stdin.once('finish', () => { inputFinished = true; });
        stdin.once('close', () => {
          if (!inputFinished && !inputStopped) inputFailure(new Error('FFmpeg 輸入管線提前關閉'));
        });
      }
      process.once('close', (code, signal) => {
        if (!inputFinished) {
          inputStopped = true;
          processError ||= new Error('FFmpeg 輸入音訊未完整送達');
          try { stdin?.destroy(); } catch (ignored) {}
        }
        void finishProcess(code, null, processError, signal);
      });
      // listener 必須先裝好：取消可在 onProcess 内同步 kill，仍須等 close 才settle。
      try { onProcess?.(process); }
      catch (error) { processError = error; try { process.kill(); } catch (ignored) {} }
      if (frozenInput) {
        if (!stdin || process.killed || processError || isCancelled?.()) {
          inputFailure(new Error('FFmpeg 輸入管線無法啟動'));
        } else {
          let offset = 0;
          const pump = () => {
            if (inputStopped) return;
            try {
              while (offset < frozenInput.length) {
                const next = Math.min(offset + 64 * 1024, frozenInput.length);
                const writable = stdin.write(frozenInput.subarray(offset, next));
                offset = next;
                if (!writable) { stdin.once('drain', pump); return; }
              }
              stdin.end();
            } catch (error) { inputFailure(error); }
          };
          pump();
        }
      }
    });
  }

  return Object.freeze({
    execute,
    cancelAllAndWait,
    activeProcesses: () => [...activeRuns].map(run => ({ ...run })),
    resume() {
      // 關閉被上層取消時，只在既有 writer 全部 settle 後重新准入。
      resumeWhenIdle = true;
      if (directExecutions.size) return false;
      shuttingDown = false;
      return true;
    },
  });
}

module.exports = {
  PREVIEW_PROXY_PROFILE,
  PREVIEW_PROXY_LOW_SPEC_PROFILE,
  PREVIEW_MP4_TIMECODE_ARGS,
  buildIngestArgs,
  bundledNativeRequirements,
  createFFmpegExecution,
  createDeliveryCapabilities,
  deliveryVideoDecodeArgs,
  deliveryVideoEncoderArgs,
  detectNativeTool,
  FFmpegErrorAnalyzer,
  FFmpegOutputParser,
  mpvEmbeddingSupported,
  nativeToolCandidates,
  previewVideoEncoderArgs,
  previewPipelineCandidates,
  previewFallbackAllowed,
  summarizeFFmpegHardware,
  videoEncoderCandidates,
};
