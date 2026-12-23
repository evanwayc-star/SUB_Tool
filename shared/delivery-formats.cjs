'use strict';

// 來源：Carbon CPF 與使用者提供的設定畫面。固定交付規格由 UI 與 main 共用。
const MOD_FHD = Object.freeze({
  format: 'mod-fhd', label: 'MOD-FHD', extension: '.ts',
  scan: 'interlaced', audioLabel: 'MPEG-2 AAC-LC / ADTS',
  width: 1920, height: 1080, fps: 29.97, videoKbps: 7280,
  muxKbps: 7980, audioKbps: 256, sampleRate: 48000,
  videoPid: 4131, audioPid: 4130, pmtPid: 1280,
});

const AIRLINE_EXW = Object.freeze({
  format: 'airline-exw', label: '航空-exW-H264-500K (立體聲)', fileLabel: '航空-exW-H264-500K', extension: '.mpg', transport: 'airline',
  displayAspect: '16:9', scan: 'progressive', audioLabel: 'AAC-LC / ADTS',
  width: 640, height: 360, fps: 29.97, videoKbps: 500, videoMaxKbps: 2000,
  videoBufferBytes: 125000, audioKbps: 64, sampleRate: 48000,
});

const AIRLINE_DMPES = Object.freeze({
  format: 'airline-dmpes', label: '航空-DMPES-H264-1.5M (立體聲)', fileLabel: '航空-DMPES-H264-1.5M', extension: '.mpg', transport: 'airline',
  displayAspect: '16:9',
  scan: 'progressive', audioLabel: 'AAC-LC / ADTS',
  width: 720, height: 480, fps: 29.97, videoKbps: 1500, muxBps: 1855594, audioKbps: 128, sampleRate: 48000,
});

const AIRLINE_DMPES_4M = Object.freeze({
  ...AIRLINE_DMPES,
  format: 'airline-dmpes-4m', label: '航空-DMPES-H264-4M (立體聲)', fileLabel: '航空-DMPES-H264-4M', videoKbps: 4000, muxBps: 4600000,
});

const DVD_ISO = Object.freeze({
  format: 'dvd-iso', label: 'DVD-ISO (4.5G)', fileLabel: 'DVD-ISO-4.5G', extension: '.iso', kind: 'disc',
  capacityBytes: 4500000000, maxVideoKbps: 8500, displayAspect: '16:9',
  scan: 'interlaced', width: 720, height: 480, fps: 29.97, videoKbps: null,
  audioLabel: 'AC-3', audioKbps: 384, sampleRate: 48000, maxAudioStreams: 8,
});

const BD_ISO = Object.freeze({
  format: 'bd-iso', label: 'BD-ISO (24G)', fileLabel: 'BD-ISO-24G', extension: '.iso', kind: 'disc',
  capacityBytes: 24000000000, maxVideoKbps: 30000, displayAspect: '16:9',
  scan: 'progressive', width: 1920, height: 1080, fps: 24, videoKbps: null,
  audioLabel: 'AC-3', audioKbps: 640, sampleRate: 48000, maxAudioStreams: 32,
});

// BD-ROM 1080p 僅支援電影格率；25／29.97 以 1080i 交付。產品上限為 29.97 FPS。
const BD_VIDEO_MODES = Object.freeze([
  [23.976, 1920, 1080, 'progressive', '1080p'],
  [24, 1920, 1080, 'progressive', '1080p'],
  [25, 1920, 1080, 'interlaced', '1080i50'],
  [29.97, 1920, 1080, 'interlaced', '1080i59.94'],
].map(([fps, width, height, scan, label]) => Object.freeze({ fps, width, height, scan, label })));

function bdVideoMode(fps) {
  const rate = Number(fps);
  return Number.isFinite(rate) ? BD_VIDEO_MODES.find(mode => Math.abs(mode.fps - rate) < 0.01) || null : null;
}

function availableBdVideoModes(projectFps) {
  const source = Number(projectFps);
  return BD_VIDEO_MODES.filter(mode => !Number.isFinite(source) || mode.fps + 0.001 >= source);
}

const MP3_BITRATES = Object.freeze([96, 128, 160, 192, 224, 256, 320]);

function normalizeMp3Kbps(value) {
  if (value == null) return 320;
  const kbps = Number(value);
  if (!MP3_BITRATES.includes(kbps)) throw new Error('MP3 音訊碼率不在支援範圍內。');
  return kbps;
}

const XDCAM_HD50 = Object.freeze({
  format: 'xdcam-hd50', label: 'XDCAM HD 50 NTSC (MXF)', fileLabel: 'XDCAM-HD50', extension: '.mxf', kind: 'mxf',
  displayAspect: '16:9', scan: 'progressive', audioLabel: '24-bit PCM 離散單聲道',
  width: 1920, height: 1080, fps: 29.97, videoKbps: 50000,
  sampleRate: 48000, maxAudioChannels: 16,
});

// 來源：Premiere Pro / Sony XDCAM HD422 50 Mbps NTSC (MXF OP1a)。
// 29.97 支援漸進式 (30p) 與上圖場優先 (60i)，23.976 固定漸進式 (24p)。
const XDCAM_VIDEO_MODES = Object.freeze([
  Object.freeze({ id: '29.97p', fps: 29.97, width: 1920, height: 1080, scan: 'progressive', gop: 15, label: '1080p 漸進式 (30p)' }),
  Object.freeze({ id: '29.97i', fps: 29.97, width: 1920, height: 1080, scan: 'interlaced', gop: 15, label: '1080i 上圖場優先 (60i)' }),
  Object.freeze({ id: '23.976p', fps: 23.976, width: 1920, height: 1080, scan: 'progressive', gop: 12, label: '1080p 漸進式 (24p)' }),
]);

function xdcamVideoMode(fps, scan) {
  if (typeof fps === 'string') {
    const byId = XDCAM_VIDEO_MODES.find(mode => mode.id === fps.trim().toLowerCase());
    if (byId) return byId;
  }
  const rate = Number(fps);
  if (!Number.isFinite(rate)) return null;
  if (Math.abs(rate - 23.976) < 0.01) {
    if (scan === 'interlaced') return null;
    return XDCAM_VIDEO_MODES.find(mode => mode.id === '23.976p') || null;
  }
  if (Math.abs(rate - 29.97) < 0.01) {
    const wantScan = scan === 'interlaced' ? 'interlaced' : 'progressive';
    return XDCAM_VIDEO_MODES.find(mode => mode.scan === wantScan && Math.abs(mode.fps - 29.97) < 0.01) || null;
  }
  return null;
}

const DELIVERY_FORMAT_PRESETS = Object.freeze([XDCAM_HD50, DVD_ISO, BD_ISO, MOD_FHD, AIRLINE_DMPES, AIRLINE_DMPES_4M, AIRLINE_EXW]);
const DELIVERY_FORMAT_OPTIONS = Object.freeze([
  Object.freeze({ format: 'prores', label: 'ProRes422HQ-MOV', extension: '.mov' }),
  Object.freeze({ format: 'h264', label: 'H264-MP4', extension: '.mp4' }),
  Object.freeze({ format: 'wav', label: 'WAV', extension: '.wav' }),
  Object.freeze({ format: 'mp3', label: 'MP3', extension: '.mp3' }),
  ...DELIVERY_FORMAT_PRESETS,
]);

function getDeliveryFormatPreset(format) {
  return DELIVERY_FORMAT_PRESETS.find(preset => preset.format === format) || null;
}

function getDeliveryFormatOption(format) {
  return DELIVERY_FORMAT_OPTIONS.find(option => option.format === format) || null;
}

function isAudioDeliveryFormat(format) {
  return format === 'wav' || format === 'mp3';
}

// 留 64 MiB 給光碟結構，並為封裝保留 8%。預估與實際編碼共用這個容量預算。
function discVideoKbps(preset, duration, streamCount) {
  const audioKbps = preset.audioKbps * streamCount;
  const budget = (preset.capacityBytes - 64 * 1024 * 1024) * 0.92 * 8 / duration / 1000 - audioKbps;
  const peak = preset.format === 'dvd-iso' ? 10080 - audioKbps - 500 : 48000 - audioKbps - 2000;
  return Math.floor(Math.min(preset.maxVideoKbps, budget, peak) / 100) * 100;
}

function aacKbps(channels) {
  return channels >= 8 ? 768 : channels >= 6 ? 640 : channels >= 3 ? 384 : channels >= 2 ? 320 : 192;
}

const STREAM_INPUT_CHANNELS = Object.freeze({
  mono: 1,
  stereo: 2,
  stereoLtRt: 2,
  '2.1': 3,
  stereoFrom21: 3,
  '5.1': 6,
  stereoFrom51: 6,
  '7.1': 8,
  stereoFrom71: 8,
  surround51From71: 8,
});

const STREAM_OUTPUT_CHANNELS = Object.freeze({
  mono: 1,
  stereo: 2,
  stereoLtRt: 2,
  '2.1': 3,
  stereoFrom21: 2,
  '5.1': 6,
  stereoFrom51: 2,
  '7.1': 8,
  stereoFrom71: 2,
  surround51From71: 6,
});

function validStreamBuses(stream, count) {
  return Number.isInteger(count) && Array.isArray(stream?.busIds) && stream.busIds.length === count
    && stream.busIds.every(id => typeof id === 'string' && id.trim().length > 0)
    && new Set(stream.busIds).size === count;
}

// 兩條 mono 可依序編組為 L/R。MP3 也能將單一 5.1 混為立體聲。
// 多套主混音、語言或 M&E 由使用者選定，不能擷取前兩條 bus 當作輸出。
function normalizeDeliveryPresetAudio(format, plan) {
  const preset = getDeliveryFormatPreset(format);
  if (format === 'mp3' && Array.isArray(plan?.buses) && (plan.streams == null || (Array.isArray(plan.streams) && !plan.streams.length))) {
    // WAV 快照只有選取順序；能無歧義重建的只有一或兩個聲道。
    const busIds = plan.buses.map(bus => bus?.id);
    if (busIds.length === 1 || busIds.length === 2) {
      return { ...plan, streams: [{ id: 'mp3-output', layout: busIds.length === 1 ? 'mono' : 'stereo', busIds }] };
    }
  }
  if ((format !== 'mp3' && !preset) || preset?.kind === 'disc' || preset?.kind === 'mxf' || !Array.isArray(plan?.streams)) return plan;
  const streams = plan.streams;
  if (streams.length !== 2 || !streams.every(s => s?.layout === 'mono' && validStreamBuses(s, 1))) return plan;
  const busIds = streams.flatMap(s => s.busIds);
  if (new Set(busIds).size !== 2) return plan;
  return { ...plan, streams: [{ id: `${format}-stereo`, name: `${preset?.label || 'MP3'} Stereo`, layout: 'stereo', busIds }] };
}

function deliveryPresetAudioProblem(format, plan) {
  const preset = getDeliveryFormatPreset(format);
  if (format === 'mp3') {
    const streams = normalizeDeliveryPresetAudio(format, plan)?.streams;
    const stream = Array.isArray(streams) && streams.length === 1 ? streams[0] : null;
    if (stream && validStreamBuses(stream, STREAM_INPUT_CHANNELS[stream.layout])) return null;
    return 'MP3 需要一組音軌，請在「音軌」選擇 Mono、Stereo、Lt/Rt，或單一 2.1 / 5.1 / 7.1（自動降混為立體聲）。';
  }
  if (!preset || plan == null) return null;
  const normalized = normalizeDeliveryPresetAudio(format, plan);
  const streams = normalized.streams;
  // 只有省略 plan 才能由主程序從母素材選取音訊；空或不合法的編組必須修正。
  if (preset.kind === 'mxf') {
    const totalChannels = Array.isArray(streams)
      ? streams.reduce((sum, stream) => sum + (STREAM_OUTPUT_CHANNELS[stream?.layout] || 0), 0)
      : 0;
    if (Array.isArray(streams) && streams.length > 0 && totalChannels > 0
        && totalChannels <= preset.maxAudioChannels
        && streams.every(stream => validStreamBuses(stream, STREAM_INPUT_CHANNELS[stream?.layout]))) return null;
    return `${preset.label} 需要 1–${preset.maxAudioChannels} 聲道有效音軌編組（自動展開為獨立 24-bit PCM 離散單聲道）。`;
  }
  if (preset.kind === 'disc') {
    if (Array.isArray(streams) && streams.some(stream => stream?.layout === '7.1')) {
      return `${preset.label} 使用 AC-3 編碼（最高 5.1），不支援原生 7.1；請改用一鍵「7.1 → 5.1」或「7.1 → 2.0」降混。`;
    }
    const discChannels = {
      mono: 1, stereo: 2, stereoLtRt: 2, '2.1': 3, stereoFrom21: 3,
      '5.1': 6, stereoFrom51: 6, stereoFrom71: 8, surround51From71: 8,
    };
    if (Array.isArray(streams) && streams.length > 0 && streams.length <= preset.maxAudioStreams
        && streams.every(stream => validStreamBuses(stream, discChannels[stream?.layout]))) return null;
    return `${preset.label} 需要 1–${preset.maxAudioStreams} 條 Mono、2.0、2.1、5.1 或降混音訊串流；請在「音軌」設定完整的交付編組。`;
  }
  const stereoLayouts = { stereo: 2, stereoFrom21: 3, stereoFrom51: 6, stereoFrom71: 8 };
  if (Array.isArray(streams) && streams.length === 1 && validStreamBuses(streams[0], stereoLayouts[streams[0]?.layout])) return null;
  return `${preset.label} 需要單一 Stereo（2 聲道）；請在「音軌」選擇兩條專案音軌，或改用「2.1 / 5.1 / 7.1 → 2.0 降混」。`;
}

// Return a planning estimate in decimal bytes. Encoded payload, mux headers and
// optical-disc authoring vary with the material, especially for ProRes and exW.
function estimateDeliveryBytes(spec) {
  if (!spec || !Number.isFinite(spec.duration) || spec.duration <= 0) return null;
  const { format, duration, audioPlan } = spec;
  const preset = getDeliveryFormatPreset(format);
  const streams = audioPlan?.streams ?? [{ layout: 'stereo' }];
  if (!Array.isArray(streams)) return null;
  const channels = streams.map(s => STREAM_OUTPUT_CHANNELS[s?.layout] || 0);
  const bytes = kbps => Math.round(kbps * 125 * duration);
  if (format === 'wav') {
    const hasDownmix = Array.isArray(audioPlan?.streams) && audioPlan.streams.some(s =>
      ['stereoFrom21', 'stereoFrom51', 'stereoFrom71', 'surround51From71'].includes(s?.layout));
    const streamChannelTotal = channels.reduce((sum, n) => sum + n, 0);
    const hasStreamReuse = Array.isArray(audioPlan?.streams) && (() => {
      const ids = audioPlan.streams.flatMap(s => Array.isArray(s?.busIds) ? s.busIds : []);
      return ids.length > new Set(ids).size;
    })();
    const count = (hasDownmix || hasStreamReuse)
      ? streamChannelTotal
      : (audioPlan?.buses?.length ?? (Array.isArray(audioPlan?.streams) && audioPlan.streams.length > 0 ? streamChannelTotal : 0));
    return count > 0 ? bytes(48 * 24 * count) : null;
  }
  if (format === 'mp3') {
    try { return bytes(normalizeMp3Kbps(spec.mp3Kbps)); } catch { return null; }
  }
  if (preset?.kind === 'mxf') {
    const totalAudioCh = channels.reduce((sum, n) => sum + n, 0) || 2;
    // 50 Mbps MPEG-2 4:2:2 視訊 + 48 kHz 24-bit PCM 離散單聲道 + 約 1.5% MXF OP1a 封裝開銷。
    return bytes((preset.videoKbps + 48 * 24 * totalAudioCh) * 1.015);
  }
  if (preset?.kind === 'disc') {
    const video = discVideoKbps(preset, duration, streams.length);
    if (video < 1000 || !streams.length || streams.length > preset.maxAudioStreams) return null;
    // Modeled 5% mux overhead plus a small filesystem / navigation allowance.
    return Math.min(preset.capacityBytes, bytes((video + preset.audioKbps * streams.length) * 1.05) + 1024 * 1024);
  }
  if (preset?.muxBps) return bytes(preset.muxBps / 1000);
  if (preset?.muxKbps) return bytes(preset.muxKbps);
  if (preset?.transport === 'airline') return bytes((preset.videoKbps + preset.audioKbps) * 1.05);
  if (!(spec.width > 0 && spec.height > 0)) return null;

  if (format === 'h264') {
    const video = spec.videoKbps;
    const encodedKbps = Math.max(100, Math.min(200000, Math.round(video || 5000)));
    return bytes(encodedKbps + channels.reduce((sum, n) => sum + aacKbps(n), 0));
  }
  if (format === 'prores') {
    // ProRes 422 HQ nominal target at 1920×1080 / 29.97 fps, plus 24-bit PCM.
    if (!(spec.fps > 0)) return null;
    const video = 220000 * spec.width * spec.height / (1920 * 1080) * spec.fps / 29.97;
    return bytes(video + channels.reduce((sum, n) => sum + 48 * 24 * n, 0));
  }
  return null;
}

function deliverySizeLabel(spec) {
  const bytes = estimateDeliveryBytes(spec);
  if (!(bytes > 0) || !Number.isFinite(bytes)) return '預估大小待確認';
  const [scale, unit] = bytes >= 1e9 ? [1e9, 'GB'] : bytes >= 1e6 ? [1e6, 'MB'] : [1e3, 'kB'];
  return `預估約 ${Number((bytes / scale).toFixed(1))} ${unit}`;
}

module.exports = {
  estimateDeliveryBytes, deliverySizeLabel,
  MOD_FHD, AIRLINE_EXW, AIRLINE_DMPES, AIRLINE_DMPES_4M, DVD_ISO, BD_ISO, XDCAM_HD50,
  MP3_BITRATES, normalizeMp3Kbps,
  discVideoKbps, aacKbps,
  BD_VIDEO_MODES, bdVideoMode, availableBdVideoModes,
  XDCAM_VIDEO_MODES, xdcamVideoMode,
  DELIVERY_FORMAT_PRESETS, DELIVERY_FORMAT_OPTIONS, getDeliveryFormatPreset, getDeliveryFormatOption,
  isAudioDeliveryFormat, normalizeDeliveryPresetAudio, deliveryPresetAudioProblem,
};
