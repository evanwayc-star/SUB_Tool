/* ==============================================================================
   SUB Tool — 匯出計畫（純邏輯，無 I/O）
   ==============================================================================
   從 electron/main.js 抽出。這裡只做【決策】：把專案資料算成 ffmpeg 的
   filtergraph 片段、音訊路由與 bitrate。不開檔、不 spawn、不碰 Electron。

   為什麼要有這個接縫：匯出是本工具唯一的交付物，也是最容易「有產出但是錯的」
   的地方（見 docs/技術架構說明.md §0.6）。它原本整段長在 ipcMain.handle 裡，
   與 dialog、ffprobe spawn 糾纏，vitest 起不了 Electron，於是一行測試都沒有。

   本檔只可 require `shared/` 的零相依純規則，以及 airline-encoding／disc-encoding
   的純編碼規則、零相依 media-source-clock。這些 native 規則不帶入 I/O。
   **不可** require electron／fs／child_process，或間接載入有 I/O 的 runtime。
   需要副作用的部分（找字型、探測音軌、硬體編碼器）一律由呼叫端傳入。
   這條由 tests/exportPlan.test.js 守著，而且純淨是【遞移】的：被 require 的
   shared/ 模組自己也不可以 require 任何東西；本機編碼規則也須遞移保持純淨。
============================================================================== */
/* ===== 專案音訊輸出（v4.36） =====
   audioPlan 將「來源檔案」與「專案匯流排」分開：
   - buses：每一條都是單聲道專案輸出，inputs 可在同一 bus 內混音；
   - streams：影片容器內的音訊 stream，將 bus 依 Mono / Stereo / LtRt / 5.1 編組。
   不把使用者提供的 id / 路徑塞進 filtergraph：id 只用於 Map 查找，filter label 一律由索引產生；
   路徑則是獨立的 spawn argv。這同時避免 Windows 路徑跳脫問題與 filter injection。 */
/* 與 renderer 共用的領域規則（零相依純模組，見 shared/README.md）。
   片段幾何是鐵律 §0.9、淡入淡出視窗是 clipFadeContract 守的那條——
   兩者以前在這裡各有一份手抄副本。 */
const { imageBox: sharedImageBox } = require('../shared/image-geometry.cjs');
const { clipLength, fadeWindow } = require('../shared/clip-fade.cjs');
const { fixedFrameTime } = require('../shared/clip-visual.cjs');
const { deliveryFrameRateRatio, exactDeliveryFrameRate, deliveryFrameCount } = require('../shared/delivery-frame-rate.cjs');
const { normalizeDeliveryChapters } = require('../shared/delivery-chapters.cjs');
const { deliveryResolution } = require('../shared/delivery-resolution.cjs');
const { aacKbps, normalizeMp3Kbps, getDeliveryFormatPreset, normalizeDeliveryPresetAudio, deliveryPresetAudioProblem, bdVideoMode, xdcamVideoMode, isAudioDeliveryFormat } = require('../shared/delivery-formats.cjs');
const { buildLimiterFilter, normalizeAudioLimiterSpec, audioLimiterFilter, buildDownmixFilter, HARD_LIMITER_PRESETS } = require('../shared/audio-loudness.cjs');
const {
  MAX_PROJECT_AUDIO_BUSES,
  audioLanguageContainerCode,
  audioGroupDisposition,
  ffmpegInputChannelNames,
  uiChannelLabels,
  isDownmixLayout,
} = require('../shared/audio-groups.cjs');
const { airlineEncoding } = require('./airline-encoding');
const { discEncoding } = require('./disc-encoding');
const { sourceVideoClockSeek, sourceAudioClockFilter, sourceVideoTimestampFilter, sourceFrameSelectionFilter, timestampOffset } = require('./media-source-clock');
const MOD_AUDIO_BALANCE = HARD_LIMITER_PRESETS.find(preset => preset.id === 'limit_minus_12db');

const _EXPORT_LAYOUTS = Object.freeze({
  mono:       { channels: 1, channelLayout: 'mono',   channelNames: ['FC'],                                               title: 'Mono' },
  stereo:     { channels: 2, channelLayout: 'stereo', channelNames: ['FL', 'FR'],                                         title: 'Stereo' },
  stereoLtRt: { channels: 2, channelLayout: 'stereo', channelNames: ['FL', 'FR'],                                         title: 'Stereo Lt/Rt' },
  '2.1':      { channels: 3, channelLayout: '2.1',    channelNames: ['FL', 'FR', 'LFE'],                                  title: '2.1 (L, R, LFE)' },
  // 注意：5.1 聲道在 FFmpeg 必須使用標準的 '5.1' 配置 (搭配 BL, BR) 而非 '5.1(side)' (搭配 SL, SR)。
  // 若使用 '5.1(side)'，AAC 編碼器會被迫啟用 PCE (Program Config Element) 標記非標準聲道位置，
  // 導致極多主流播放器與剪輯軟體（如 Premiere Pro）無法解碼而變成靜音。
  '5.1':      { channels: 6, channelLayout: '5.1',    channelNames: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],                title: '5.1 (L, R, C, LFE, Ls, Rs)' },
  '7.1':      { channels: 8, channelLayout: '7.1',    channelNames: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'],    title: '7.1 (L, R, C, LFE, Lb, Rb, Ls, Rs)' },
  stereoFrom21: {
    channels: 2,
    inputChannels: 3,
    channelLayout: 'stereo',
    inputChannelLayout: '2.1',
    inputChannelNames: ['FL', 'FR', 'LFE'],
    channelNames: ['FL', 'FR'],
    downmix: '2.1->2.0',
    title: '2.0-FM (2.1 Downmix)',
  },
  // 5.1 降混 2.0：吃入 6 條單聲道專案 bus（L, R, C, LFE, Ls, Rs），依 ITU-R BS.775-3 Lo/Ro
  // 混成 2 聲道 Stereo 並套用 4× 超取樣 -1.0 dBTP True-Peak 限制器防止爆音。
  stereoFrom51: {
    channels: 2,
    inputChannels: 6,
    channelLayout: 'stereo',
    inputChannelLayout: '5.1',
    inputChannelNames: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
    channelNames: ['FL', 'FR'],
    downmix: '5.1->2.0',
    downmix51To20: true,
    title: '2.0-FM (5.1 Downmix)',
  },
  stereoFrom71: {
    channels: 2,
    inputChannels: 8,
    channelLayout: 'stereo',
    inputChannelLayout: '7.1',
    inputChannelNames: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'],
    channelNames: ['FL', 'FR'],
    downmix: '7.1->2.0',
    title: '2.0-FM (7.1 Downmix)',
  },
  surround51From71: {
    channels: 6,
    inputChannels: 8,
    channelLayout: '5.1',
    inputChannelLayout: '7.1',
    inputChannelNames: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'],
    channelNames: ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
    downmix: '7.1->5.1',
    title: '5.1-FM (7.1 Downmix)',
  },
});
/* WAV 的多聲道檔本質上仍是一條 interleaved stream；保留 bus 順序並以 WAVEFORMATEXTENSIBLE
   可辨識的 channel mask 寫出。18 軌是使用者明確需要的情境，這份清單涵蓋到 32 軌。 */
const _WAV_CHANNEL_ORDER = Object.freeze([
  'FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'FLC', 'FRC', 'BC', 'SL', 'SR', 'TC',
  'TFL', 'TFC', 'TFR', 'TBL', 'TBC', 'TBR', 'WL', 'WR', 'SDL', 'SDR', 'LFE2',
  'TSL', 'TSR', 'BFC', 'BFL', 'BFR', 'SSL', 'SSR', 'TTL', 'TTR',
]);
function _finiteNumber(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function _filterNumber(v, fallback = 0) { return _finiteNumber(v, fallback).toFixed(6); }
// color duration 與 overlay 的 t 都使用 FFmpeg 微秒時基；向上捨入會跨過半開格界。
function _videoBoundary(v) { return (Math.floor(_finiteNumber(v) * 1e6 + 1e-6) / 1e6).toFixed(6); }
function _audioSpeedFilters(value){
  let speed=Math.max(0.25,Math.min(4,_finiteNumber(value,1)));
  const filters=[];
  while(speed<0.5){filters.push('atempo=0.5');speed/=0.5;}
  while(speed>2){filters.push('atempo=2');speed/=2;}
  if(Math.abs(speed-1)>0.000001) filters.push(`atempo=${_filterNumber(speed)}`);
  return filters.length?','+filters.join(','):'';
}
// Trim in mother-source time first. Direction and speed then produce the
// clip's local timeline; gain/fades/delay operate on that resulting clock.
function _audioPlaybackFilters(input, sourceDuration = null) {
  let direction = '';
  if (input.reverse) {
    // Reverse the entire source interval, including missing audio at EOF.
    // Padding after areverse would put that silence on the wrong end.
    const padding = sourceDuration == null ? ''
      : `,apad=whole_dur=${_filterNumber(sourceDuration)},atrim=duration=${_filterNumber(sourceDuration)}`;
    direction = `,asetpts=PTS-STARTPTS${padding},areverse`;
  }
  return `${direction},asetpts=PTS-STARTPTS${_audioSpeedFilters(input.speed)}`;
}
function _fadeFilters(input, duration, { audio = false, digits = 3, timeOffset = 0 } = {}) {
  const origin = Math.max(0, _finiteNumber(input.fadeSourceOffset, 0));
  const { fadeIn, fadeOut, fadeOutStart } = fadeWindow({ ...input, in: 0, out: duration, speed: 1 });
  if (!fadeIn && !fadeOut) return [];
  const format = n => n.toFixed(digits);
  const pts = audio ? 'asetpts' : 'setpts';
  const fade = audio ? 'afade' : 'fade';
  const alpha = audio ? '' : ':alpha=1';
  const filters = [];
  // ffmpeg fade/afade cannot accept a negative start time. Temporarily move
  // cropped samples back to their original clip clock, then restore PTS.
  if (origin > 0) filters.push(`${pts}=PTS+${format(origin)}/TB`);
  if (fadeIn > 0) filters.push(`${fade}=t=in:st=${format(timeOffset)}:d=${format(fadeIn)}${alpha}`);
  if (fadeOut > 0) filters.push(`${fade}=t=out:st=${format(timeOffset + fadeOutStart)}:d=${format(fadeOut)}${alpha}`);
  if (origin > 0) filters.push(`${pts}=PTS-${format(origin)}/TB`);
  return filters;
}
function _audioTimelineStart(file, streamIndex, startOffsetFor, reverse = false, seekStart = 0, clockFor = null, nativeSeek = 0) {
  if (clockFor) return `${sourceAudioClockFilter({ timestampOffset: timestampOffset(clockFor(file)) + nativeSeek - seekStart })},`;
  // FFmpeg already rebases seeked inputs. Preserve the remaining first-PTS
  // gap before trim, so a delayed source's silence reverses with its samples.
  if (reverse) return 'aresample=48000:async=1:first_pts=0,';
  // 未提供 metadata adapter 時，仍保留 FFmpeg 已重基準的來源 PTS，不可抹掉延後開聲。
  if (!startOffsetFor) return 'aresample=48000:async=1:first_pts=0,';
  const sourceOffset = Number(startOffsetFor(file, streamIndex ?? 0));
  // -ss 已越過 stream 開聲點後，不可再加完整來源 offset；剩餘靜音只計 seek 後的缺口。
  const offset = sourceOffset > 0 ? Math.max(0, sourceOffset - seekStart)
    : seekStart > 0 ? 0 : sourceOffset;
  if (!Number.isFinite(offset) || Math.abs(offset) < 0.000001) return 'asetpts=PTS-STARTPTS,';
  // Keep the source audio/video start relationship before trimming a clip.
  // A negative lead carries encoder priming; resampling removes those samples
  // before timeline time zero. A positive lead becomes initial silence.
  return `asetpts=PTS-STARTPTS${offset > 0 ? '+' : ''}${_filterNumber(offset)}/TB,aresample=first_pts=0,`;
}
/* stream.name 是可持久化的交付預設名稱（例如「M&E」、「5.1 主混音」）；它只作為
   container metadata 傳給 ffmpeg argv，仍移除控制字元並限制長度，絕不進入 filtergraph。 */
function _streamMetadataName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 255);
}
function _exportPlanError(message) { throw new Error('音訊輸出設定錯誤：' + message); }
function _normalizeAudioPlan(raw, { requireStreams = true } = {}) {
  if (raw == null) return null;
  if (!raw || !Array.isArray(raw.buses) || (requireStreams && !Array.isArray(raw.streams)))
    { console.error('AUDIO PLAN FAILED:', JSON.stringify(raw, null, 2)); _exportPlanError(requireStreams ? '缺少 buses 或 streams。' : '缺少 buses。'); }
  if (!raw.buses.length) _exportPlanError('至少需要一條專案音軌。');

  const ids = new Set();
  const buses = raw.buses.map((bus, bi) => {
    const id = typeof bus?.id === 'string' ? bus.id : '';
    if (!id) _exportPlanError(`第 ${bi + 1} 條專案音軌沒有 id。`);
    if (ids.has(id)) _exportPlanError(`專案音軌 id 重複：${id}`);
    ids.add(id);
    const inputs = (Array.isArray(bus.inputs) ? bus.inputs : []).map((input, ii) => {
      if (!input || typeof input.file !== 'string' || !input.file) _exportPlanError(`音軌 ${bi + 1} 的輸入 ${ii + 1} 缺少檔案。`);
      const trimStart = Math.max(0, _finiteNumber(input.trimStart, 0));
      const hasTrimEnd = input.trimEnd != null && input.trimEnd !== '';
      const trimEnd = hasTrimEnd ? Math.max(0, _finiteNumber(input.trimEnd, 0)) : null;
      if (trimEnd != null && trimEnd <= trimStart) _exportPlanError(`音軌 ${bi + 1} 的輸入 ${ii + 1} 範圍無效。`);
      const sourceStream = Number.isInteger(input.sourceStream) && input.sourceStream >= 0 ? input.sourceStream : null;
      const sourceChannel = Number.isInteger(input.sourceChannel) && input.sourceChannel >= 0 ? input.sourceChannel : null;
      if ((sourceStream == null) !== (sourceChannel == null))
        _exportPlanError(`音軌 ${bi + 1} 的輸入 ${ii + 1} 母素材聲道座標不完整。`);
      const audioLimiterSpec = normalizeAudioLimiterSpec(input.audioLimiterSpec);
      return {
        file: input.file,
        ...(audioLimiterSpec ? { audioLimiterSpec } : {}),
        // 有值時從母素材的第 N 個 audio stream / 第 M 個 channel 取單聲道；
        // null 只保留給舊版「未分離聲道」的母素材輸入，絕不表示可用 preview cache。
        sourceStream,
        sourceChannel,
        offset: Math.max(0, _finiteNumber(input.offset, 0)),
        trimStart,
        trimEnd,
        speed: Math.max(0.25,Math.min(4,_finiteNumber(input.speed,1))),
        reverse: !!input.reverse,
        volume: Math.max(0, Math.min(64, _finiteNumber(input.volume, 1))),
        fadeIn: Math.max(0, _finiteNumber(input.fadeIn, 0)),
        fadeOut: Math.max(0, _finiteNumber(input.fadeOut, 0)),
        fadeSourceOffset: Math.max(0, _finiteNumber(input.fadeSourceOffset, 0)),
        fadeSourceLength: input.fadeSourceLength == null ? null : Math.max(0, _finiteNumber(input.fadeSourceLength, 0)),
      };
    });
    return { id, inputs };
  });

  const rawStreams = Array.isArray(raw.streams) ? raw.streams : [];
  if (requireStreams && !rawStreams.length) _exportPlanError('至少需要一條輸出音訊 stream。');
  const streamIds = new Set();
  /* 純 WAV 交付若無降混／共用串流，只取 buses 順序；影片與衍生降混交付則驗證 streams。
     交付層允許不同輸出 stream 共用同一組專案 bus（例如同一份 A1–A6 同時輸出 5.1FM 與 2.0FM 降混），
     但單一 stream 內部不可重複使用同一條 bus。 */
  const streams = (requireStreams ? rawStreams : []).map((stream, si) => {
    const id = typeof stream?.id === 'string' && stream.id ? stream.id : `stream-${si + 1}`;
    if (streamIds.has(id)) _exportPlanError(`輸出 stream id 重複：${id}`);
    streamIds.add(id);
    const layout = String(stream?.layout || '');
    const spec = _EXPORT_LAYOUTS[layout];
    if (!spec) _exportPlanError(`不支援的輸出格式：${layout || '（空白）'}。`);
    const busIds = Array.isArray(stream?.busIds) ? stream.busIds : [];
    const expectedBusCount = spec.inputChannels ?? spec.channels;
    if (busIds.length !== expectedBusCount) _exportPlanError(`${spec.title} 需要 ${expectedBusCount} 條專案音軌。`);
    if (new Set(busIds).size !== busIds.length) _exportPlanError(`${spec.title} 不能重複使用同一條專案音軌。`);
    for (const busId of busIds) {
      if (!ids.has(busId)) _exportPlanError(`輸出 stream 引用了不存在的專案音軌：${String(busId)}`);
    }
    const role = typeof stream?.role === 'string' && stream.role ? stream.role : '';
    const language = typeof stream?.language === 'string' && stream.language ? stream.language.trim() : '';
    const channelOrder = stream?.channelOrder === 'sideFirst' ? 'sideFirst' : 'smpte';
    const disposition = audioGroupDisposition({ role, disposition: stream?.disposition });
    return {
      id,
      name: _streamMetadataName(stream?.name),
      layout,
      busIds,
      spec,
      ...(role ? { role } : {}),
      ...(language ? { language } : {}),
      ...(channelOrder === 'sideFirst' ? { channelOrder } : {}),
      ...(disposition ? { disposition } : {}),
    };
  });
  const order = raw.projectBusOrder;
  const validOrder = Array.isArray(order) && order.length > 0 && order.length <= MAX_PROJECT_AUDIO_BUSES
    && order.every(id => typeof id === 'string' && id.length > 0)
    && new Set(order).size === order.length && buses.every(bus => order.includes(bus.id));
  const proresAudioMode = raw.proresAudioMode === 'discrete' ? 'discrete' : 'packed';
  const wavPackagingMode = raw.wavPackagingMode === 'perGroup' ? 'perGroup' : 'single';
  return {
    buses,
    streams,
    ...(raw.loudness ? { loudness: raw.loudness } : {}),
    ...(proresAudioMode === 'discrete' ? { proresAudioMode } : {}),
    ...(wavPackagingMode === 'perGroup' ? { wavPackagingMode } : {}),
    ...(validOrder ? { projectBusOrder: order.slice() } : {}),
  };
}
function _planDuration(plan) {
  let end = 0;
  for (const bus of plan?.buses || []) for (const input of bus.inputs || []) {
    if (input.trimEnd != null) end = Math.max(end, input.offset + Math.max(0, input.trimEnd - input.trimStart)/input.speed);
  }
  return end;
}
function _joinFilter(inputLabels, channelLayout, channelNames, outputLabel) {
  const mapping = channelNames.map((name, i) => `${i}.0-${name}`).join('|');
  return `${inputLabels.join('')}join=inputs=${inputLabels.length}:channel_layout=${channelLayout}:map=${mapping}${outputLabel}`;
}
/* 將 plan buses 編譯成 ffmpeg filtergraph。每個母素材只開啟一次 -i，再以 a:N / pan 選取
   來源 Stream/Channel；因此輸出不會碰到預覽用 proxy 或單聲道 AAC cache。
   若同一母素材已作為影片輸入開啟，reusableMasterInputs 會直接重用那個 input，避免影片＋音訊
   各自重讀一次大型 MXF/MOV，維持母素材品質的同時縮短匯出時間。 */
function _buildPlannedAudio(plan, inputs, fc, inputIndex, duration, reusableMasterInputs = null, startOffsetFor = null, clockFor = null) {
  const busLabels = new Map();
  let ii = inputIndex;
  const audioInputMap = new Map();
  
  const usedBusIds = new Set();
  if (plan.streams && plan.streams.length > 0) {
    plan.streams.forEach(s => s.busIds.forEach(id => usedBusIds.add(id)));
  } else {
    plan.buses.forEach(b => usedBusIds.add(b.id));
  }

  plan.buses.forEach((bus, bi) => {
    if (!usedBusIds.has(bus.id)) return;
    const parts = [];
    bus.inputs.forEach((input, pi) => {
      const reusable = reusableMasterInputs?.get(input.file);
      // 影片 input 已 seek 至 availableStart；copyts 的 clock origin 不等於
      // 可讀範圍。只有所需 audio 範圍在讀取起點之後才可重用。
      // 否則另開同一母素材的 audio input，保證不會少掉時間軸較前面的外部音訊。
      const effect = normalizeAudioLimiterSpec(input.audioLimiterSpec);
      const canReuse = !effect && reusable && input.trimStart >= reusable.availableStart - 0.000001;
      let mappedIdx, seekStart = 0;
      if (canReuse) {
        mappedIdx = reusable.index;
        seekStart = reusable.seekStart;
      } else {
        mappedIdx = audioInputMap.get(input.file);
        if (mappedIdx === undefined) {
          mappedIdx = ii++;
          inputs.push('-i', input.file);
          audioInputMap.set(input.file, mappedIdx);
        }
      }
      const label = `[apB${bi}I${pi}]`;
      const streamSelector = input.sourceStream == null ? '' : `:${input.sourceStream}`;
      let chain = `[${mappedIdx}:a${streamSelector}]`;
      // 效果屬於完整母素材 stream，必須在聲道擷取與片段裁切之前處理。
      if (effect) chain += `${audioLimiterFilter(effect, input.sourceStream ?? 0)},`;
      // 有來源聲道座標時不可再讓 aformat 自動 downmix，否則路由到 A3/A4 的離散聲道
      // 可能被混入其他 channel。pan 先精準取出單聲道，再做 trim / gain / fade。
      if (input.sourceChannel != null) chain += `pan=mono|c0=c${input.sourceChannel},`;
      const trimStart = Math.max(0, input.trimStart - seekStart);
      const trimEnd = input.trimEnd == null ? null : Math.max(trimStart, input.trimEnd - seekStart);
      chain += `${_audioTimelineStart(input.file, input.sourceStream, startOffsetFor, input.reverse, seekStart, clockFor, canReuse ? reusable.nativeSeek : 0)}atrim=start=${_filterNumber(trimStart)}`;
      if (trimEnd != null) chain += `:end=${_filterNumber(trimEnd)}`;
      const sourceDuration = input.trimEnd == null ? null : input.trimEnd - input.trimStart;
      chain += `${_audioPlaybackFilters(input, sourceDuration)},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono`;
      if (Math.abs(input.volume - 1) > 0.000001) chain += `,volume=${_filterNumber(input.volume, 1)}`;
      const inputDuration = input.trimEnd == null ? null : (input.trimEnd - input.trimStart)/input.speed;
      const fades = _fadeFilters(inputDuration == null ? { ...input, fadeOut: 0 } : input,
        inputDuration ?? duration, { audio: true, digits: 6 });
      if (fades.length) chain += `,${fades.join(',')}`;
      const offMs = Math.max(0, Math.round(input.offset * 1000));
      // adelay 可先送出 PTS=NOPTS 的靜音；用輸出 sample clock 補上完整時間軸，
      // 才能 trim/rebase。否則 STARTPTS 以第一個有 timestamp 的音訊為起點，抹掉 placement offset。
      // 已重採樣為 48 kHz：固定整數 sample timebase，避免 N/SR/TB 浮點除法
      // 在 64.064 秒等位置少一個 sample，轉成航空 90 kHz PTS 後跳動 2 ticks。
      chain += `,adelay=${offMs}:all=1,asettb=1/48000,asetpts=N,atrim=0:${_filterNumber(duration)},asetpts=PTS-STARTPTS${label}`;
      fc.push(chain);
      parts.push(label);
    });
    const busLabel = `[apB${bi}]`;
    if (parts.length) {
      // join ends when a constituent bus reaches EOF. Pad each bus before
      // grouping so a short channel cannot discard another channel's tail.
      fc.push(`${parts.join('')}amix=inputs=${parts.length}:normalize=0:dropout_transition=0,apad=whole_dur=${_filterNumber(duration)},atrim=0:${_filterNumber(duration)},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono${busLabel}`);
    } else {
      fc.push(`anullsrc=r=48000:cl=mono,atrim=0:${_filterNumber(duration)},asetpts=PTS-STARTPTS${busLabel}`);
    }
    busLabels.set(bus.id, busLabel);
  });
  // 當同一條專案 bus 被多條交付 stream 共用（例如 A1–A6 同時輸出 5.1FM 與衍生 2.0FM），
  // FFmpeg filtergraph 的單一輸出 pad 不可被多次消費，必須以 asplit=N 複製出獨立副本。
  const busUseCount = new Map();
  for (const stream of plan.streams || []) {
    for (const id of stream.busIds || []) {
      busUseCount.set(id, (busUseCount.get(id) || 0) + 1);
    }
  }
  const busPools = new Map();
  for (const [id, baseLabel] of busLabels.entries()) {
    const count = busUseCount.get(id) || 0;
    if (count > 1) {
      const stem = baseLabel.slice(1, -1);
      const splits = Array.from({ length: count }, (_, idx) => `[${stem}_s${idx}]`);
      fc.push(`${baseLabel}asplit=${count}${splits.join('')}`);
      busPools.set(id, splits);
    } else {
      busPools.set(id, [baseLabel]);
    }
  }
  const takeBusLabel = (id, si, ci) => {
    const pool = busPools.get(id);
    if (pool && pool.length) return pool.shift();
    const fallback = `[apS${si}M${ci}]`;
    fc.push(`anullsrc=r=48000:cl=mono,atrim=0:${_filterNumber(duration)},asetpts=PTS-STARTPTS${fallback}`);
    return fallback;
  };

  const streamLabels = [];
  plan.streams.forEach((stream, si) => {
    const inputLabels = stream.busIds.map((id, ci) => takeBusLabel(id, si, ci));
    const loudnessOpts = plan.loudness || stream.loudness;
    const inputChannelNames = ffmpegInputChannelNames(stream.layout, stream.channelOrder);
    let label;
    if (stream.spec.downmix) {
      const rawLabel = `[apS${si}Raw]`;
      label = `[apS${si}]`;
      fc.push(_joinFilter(inputLabels, stream.spec.inputChannelLayout, inputChannelNames, rawLabel));
      fc.push(`${rawLabel}${buildDownmixFilter(stream.spec.downmix, { duration, applyLimiter: !loudnessOpts?.enabled })}${label}`);
    } else if (stream.spec.channels === 1) {
      label = inputLabels[0];
    } else {
      label = `[apS${si}]`;
      fc.push(_joinFilter(inputLabels, stream.spec.channelLayout, inputChannelNames, label));
    }
    if (loudnessOpts?.enabled) {
      const normLabel = `[apS${si}Norm]`;
      const filterRes = buildLimiterFilter(loudnessOpts);
      fc.push(`${label}${filterRes.filter}${normLabel}`);
      label = normLabel;
    }
    streamLabels.push({ label, stream });
  });
  return { inputIndex: ii, busLabels, streamLabels };
}
function _expandDiscreteMonoStreams(streamLabels, fc) {
  const expanded = [];
  streamLabels.forEach(({ label, stream }, si) => {
    const baseTitle = stream.name || stream.spec.title;
    const chCount = stream.spec.channels;
    if (chCount <= 1) {
      expanded.push({
        label,
        stream: { ...stream, name: baseTitle, spec: _EXPORT_LAYOUTS.mono },
      });
      return;
    }
    const outputLayout = stream.spec.downmix ? stream.spec.channelLayout : stream.layout;
    const order = stream.spec.downmix ? 'smpte' : stream.channelOrder;
    const shortLabels = uiChannelLabels(outputLayout, order, { short: true });
    const outLabels = Array.from({ length: chCount }, (_, ch) => `[apS${si}D${ch}]`);
    fc.push(`${label}channelsplit=channel_layout=${stream.spec.channelLayout}${outLabels.join('')}`);
    // FFmpeg 7.1 的 channelsplit 依序輸出 [FL, FR, FC, LFE, BL, BR, SL, SR]；
    // 側環繞先 (sideFirst) 須依 [0,1,2,3,6,7,4,5] 重排對應 Lss/Rss/Lrs/Rrs。
    const emitOrder = (!stream.spec.downmix && order === 'sideFirst' && stream.spec.channelLayout === '7.1')
      ? [0, 1, 2, 3, 6, 7, 4, 5]
      : Array.from({ length: chCount }, (_, ch) => ch);
    emitOrder.forEach((splitIdx, outIdx) => {
      const spk = shortLabels[outIdx] || `Ch${outIdx + 1}`;
      expanded.push({
        label: outLabels[splitIdx],
        stream: {
          ...stream,
          name: `${baseTitle} ${spk}`,
          spec: _EXPORT_LAYOUTS.mono,
        },
      });
    });
  });
  return expanded;
}
function _buildWavOutput(busLabels, plan, fc) {
  const labels = plan.buses.map(bus => busLabels.get(bus.id));
  let label;
  let channels = labels.length;
  if (labels.length === 1) label = labels[0];
  else {
    if (labels.length > MAX_PROJECT_AUDIO_BUSES)
      _exportPlanError(`WAV 單檔目前最多可輸出 ${MAX_PROJECT_AUDIO_BUSES} 條獨立 mono 音軌。`);
    label = '[wavOut]';
    if (labels.length <= _WAV_CHANNEL_ORDER.length) {
      const names = _WAV_CHANNEL_ORDER.slice(0, labels.length);
      fc.push(_joinFilter(labels, names.join('+'), names, label));
    } else {
      fc.push(`${labels.join('')}amerge=inputs=${labels.length}${label}`);
    }
  }
  if (plan.loudness?.enabled && label) {
    const normWav = '[wavNorm]';
    const filterRes = buildLimiterFilter(plan.loudness);
    fc.push(`${label}${filterRes.filter}${normWav}`);
    label = normWav;
  }
  return { label, channels };
}
function _buildWavFromStreams(streamLabels, plan, fc) {
  const channels = streamLabels.reduce((sum, item) => sum + item.stream.spec.channels, 0);
  if (channels > MAX_PROJECT_AUDIO_BUSES)
    _exportPlanError(`WAV 單檔目前最多可輸出 ${MAX_PROJECT_AUDIO_BUSES} 條獨立 mono 音軌。`);
  if (streamLabels.length === 1) {
    return { label: streamLabels[0].label, channels };
  }
  let label = '[wavOut]';
  if (channels <= _WAV_CHANNEL_ORDER.length) {
    const names = _WAV_CHANNEL_ORDER.slice(0, channels);
    const mappings = [];
    let outIdx = 0;
    streamLabels.forEach((item, streamIdx) => {
      for (let ch = 0; ch < item.stream.spec.channels; ch++) {
        mappings.push(`${streamIdx}.${ch}-${names[outIdx++]}`);
      }
    });
    fc.push(`${streamLabels.map(item => item.label).join('')}join=inputs=${streamLabels.length}:channel_layout=${names.join('+')}:map=${mappings.join('|')}${label}`);
  } else {
    fc.push(`${streamLabels.map(item => item.label).join('')}amerge=inputs=${streamLabels.length}${label}`);
  }
  if (plan.loudness?.enabled) {
    const normWav = '[wavNorm]';
    const filterRes = buildLimiterFilter(plan.loudness);
    fc.push(`${label}${filterRes.filter}${normWav}`);
    label = normWav;
  }
  return { label, channels };
}
// MP4 仍需 AAC，但不能用所有聲道共用的 192k：5.1 或多條 stereo 會明顯不足。
// 這是輸出編碼位元率；輸入始終由母素材直接解碼（見 _buildPlannedAudio）。
function aacBitrateForChannels(channels) {
  const n = Math.max(1, Math.floor(_finiteNumber(channels, 1)));
  return `${aacKbps(n)}k`;
}

/* 匯出時間碼只接受 renderer 以 secToEncore() 產生的 SMPTE 字串。不要把任意 drawtext
   表達式交給 filtergraph，避免輸出設定成為 filter injection 的入口。 */
const _EXPORT_TIMECODE_RE = /^(\d{1,6}):([0-5]\d):([0-5]\d)([:;])(\d{2,3})$/;
function _exportTimecodeRate(fps) {
  const n = _finiteNumber(fps, 25);
  // drawtext 的 timecode rate 是名義 timebase：23.976→24、29.97→30、59.94→60。
  // 這裡若傳 30000/1001，FFmpeg 內部仍會取整數；明確傳 nominal rate 才能可靠套用 DF 規則。
  if (Math.abs(n - 23.976) < 0.01) return { rate: '24', timebase: 24, supportsDropFrame: false, dropFrames: 0 };
  if (Math.abs(n - 29.97) < 0.01) return { rate: '30', timebase: 30, supportsDropFrame: true, dropFrames: 2 };
  if (Math.abs(n - 59.94) < 0.01) return { rate: '60', timebase: 60, supportsDropFrame: true, dropFrames: 4 };
  const whole = Math.max(1, Math.min(240, Math.round(n)));
  return { rate: String(whole), timebase: whole, supportsDropFrame: false, dropFrames: 0 };
}
function _normaliseExportTimecodeWatermark(raw, fps) {
  if (raw == null || raw === false) return null;
  if (!raw || typeof raw !== 'object' || typeof raw.start !== 'string')
    throw new Error('時間碼浮水印設定無效。');
  // 已凍結工作可能帶著先前正規化的 FFmpeg DF 小數點；重複驗證仍按 SMPTE 處理。
  const start = raw.start.trim().replace(/\.(\d{2,3})$/, ';$1');
  const match = _EXPORT_TIMECODE_RE.exec(start);
  const spec = _exportTimecodeRate(fps);
  if (!match || Number(match[5]) >= spec.timebase)
    throw new Error('時間碼浮水印的起始時間碼無效。');
  const dropFrame = match[4] === ';';
  if (dropFrame && !spec.supportsDropFrame)
    throw new Error('Drop-frame 時碼只支援 29.97 或 59.94 FPS。');
  if (dropFrame && Number(match[2]) % 10 !== 0 && Number(match[3]) === 0 && Number(match[5]) < spec.dropFrames)
    throw new Error('時間碼浮水印的起始時間碼包含不存在的 Drop-frame 跳格編號。');
  // FFmpeg 的 AVTimecode 以 '.' 也表示 drop-frame，輸出仍會使用 SMPTE 的 ';'；
  // 這避免 filtergraph 把未跳脫的分號誤判成下一條 filter 的分隔符。
  return { start: dropFrame ? start.replace(';', '.') : start, rate: spec.rate };
}
function _drawtextValue(value) {
  // 先序列化 option value，再穿過 filtergraph token parser；不要再在外面包引號，
  // 否則合法路徑中的單引號會提早結束 graph 的 quoted token。
  return String(value).replace(/\\/g, '/')
    .replace(/([:'\s])/g, '\\$1')
    .replace(/([\\'\[\],;])/g, '\\$1');
}
/* fontFile 由呼叫端提供（尋找字型要讀檔，是副作用，留在 main.js）。
   本模組刻意保持純函式：不 require 任何東西，才能在 vitest 裡直接測。 */
function _buildExportTimecodeFilter(inputLabel, timecode, width, height, outputLabel, fontFile) {
  const font = fontFile;
  if (!font) throw new Error('找不到更紗黑體，無法壓入時間碼浮水印。');
  const fontSize = Math.max(18, Math.round(Math.min(width, height) * 0.032));
  const margin = Math.max(12, Math.round(Math.min(width, height) * 0.02));
  const padding = Math.max(5, Math.round(fontSize * 0.32));
  return `${inputLabel}drawtext=fontfile=${_drawtextValue(font)}:timecode=${_drawtextValue(timecode.start)}:r=${timecode.rate}:tc24hmax=0:x=${margin}:y=${margin}:fontcolor=0xFFF2C5:fontsize=${fontSize}:box=1:boxcolor=0x080A0CE6:boxborderw=${padding}:borderw=1:bordercolor=0xF59E0B:fix_bounds=1${outputLabel}`;
}

/* 圖片在【軌影格】上的矩形。主程序與 renderer 共用 shared/image-geometry.cjs 的 imageBox()，
   tests/imageGeomContract.test.js 以矩陣驗證各自 adapter 使用同一份幾何規則。

   為什麼不是「renderer 算好最終矩形傳過來」（架構審查原本的提案）：
   圖片是先疊進軌影格、軌影格再帶著自己的透明度與疊層順序疊到畫布。
   直接送畫布座標會繞過那一層，PiP 圖片軌的透明度與遮蔽就會壞掉。
   共用公式、各自套用在自己的那一層，才是這裡正確的接縫。

   為什麼不讓 ffmpeg 用 force_original_aspect_ratio=decrease 自己算：
   那樣兩邊就是兩套實作，沒有任何機制保證它們一致。JS 算完給精確的 scale=w:h，
   contain 的邏輯就只剩一份。 */
/* 片段疊層幾何與預覽共用同一份實作（`shared/image-geometry.cjs`，見鐵律 §0.9）。
   v6.1.2 之前這裡是 `imageBoxForExport()`——與 src/image-geometry.js 的 imageBox()
   逐行相同的手抄副本，靠 imageGeomContract.test.js 比對兩份輸出。
   壞掉的樣子：預覽與匯出差幾十到上百 px，兩邊各自看起來都正常。

   參數名保留 frameW/frameH 的語意（匯出端傳的是【軌影格】尺寸，不是專案畫布）。 */
function imageBoxForExport({ frameW, frameH, natW, natH, scale = 1, posX = 0.5, posY = 0.5 } = {}) {
  return sharedImageBox({ stageW: frameW, stageH: frameH, natW, natH, scale, posX, posY });
}

/* ==============================================================================
   交付規格 → ffmpeg argv
   ==============================================================================
   一份交付規格 ＋ 一份專案快照 → 一組完整的 ffmpeg 參數。ADR-0001 決定「一份交付
   一個 ffmpeg 程序」，所以這裡的單位就是「一組 argv」。

   這整段以前住在 _runJobLogic() 裡，和 fs.readFileSync、spawn、佇列廣播、進度回報
   糾纏在一起，因此鐵律 §0.1（三路一致）與 §0.4（Windows 路徑跳脫【兩層】）最容易
   靜默壞掉的那一段【一行測試都沒有】——音訊那半早就搬進本檔並有測試，影像那半沒有。

   副作用一律由 env 傳入，本函式只做決策：
     hwdecArgs()             硬體解碼參數（依偵測到的編碼器）
     vencArgsBitrate(kbps)   H.264 目標位元率參數
     proresArgs()            ProRes 參數
     encoderName             實際可用的視訊編碼器（VENC；null＝libx264）
     hasAudioStream(path)    ffprobe 探測（僅舊版 stereo 回退路徑用得到）
     fontsDir                字型根目錄（燒錄 ASS 的 fontsdir；null＝不加）
     timecodeFontFile        交付 TC 專用等寬字型檔

   回傳 { args, label, duration, plannedEncoder, isGpu, kbps, audioBitrates,
          audioChannels }；光碟另帶 discAudioPlan，供 authoring 沿用相同輸出串流。
   呼叫端只負責 spawn 與回報，不預先配對 codec／mux 或計算容量時長。 */
function _isSidecarPreviewCachePath(file) {
  if (typeof file !== 'string' || !file) return false;
  const parts = file.toLowerCase().split(/[\\/]+/).filter(Boolean);
  const sidecar = parts.indexOf('.subtool_cache');
  if (sidecar < 0) return false;
  const base = parts[parts.length - 1] || '';
  if (base === 'proxy.mp4' || base === 'wave.wav' || base.endsWith('.source-wave.wav') || /^ch_?\d+\.m4a$/.test(base)) {
    return true;
  }
  if (/\.(png|wav)$/.test(base)) {
    if (['clip-frames', 'clip-audio'].includes(parts[sidecar + 1])) return true;
    if (/^[a-f0-9]{16}$/.test(parts[sidecar + 1] || '') && parts[sidecar + 2] === 'audio-effects') return true;
  }
  return false;
}

function _assertMasterSourcePath(file, kind = '匯出來源') {
  if (_isSidecarPreviewCachePath(file)) {
    const err = new Error(`${kind} 匯出不能使用 Proxy 或播放快取。請重新連結母素材後再匯出。`);
    err.code = 'PREVIEW_CACHE_MEDIA';
    throw err;
  }
}

function prepareDeliveryPayload(spec = {}) {
  for (const clip of (Array.isArray(spec.clips) ? spec.clips : [])) {
    _assertMasterSourcePath(clip?.path, '影片／圖片素材');
    for (const ch of (Array.isArray(clip?.audio) ? clip.audio : [])) {
      _assertMasterSourcePath(ch?.file, '音訊素材');
    }
  }
  for (const bus of (Array.isArray(spec.audioPlan?.buses) ? spec.audioPlan.buses : [])) {
    for (const input of (Array.isArray(bus?.inputs) ? bus.inputs : [])) {
      _assertMasterSourcePath(input?.file, '音訊素材');
    }
  }
  const preset = getDeliveryFormatPreset(spec.format);
  const audioOnly = isAudioDeliveryFormat(spec.format);
  const normalizedAudio = normalizeDeliveryPresetAudio(spec.format, spec.audioPlan);
  const problem = deliveryPresetAudioProblem(spec.format, normalizedAudio);
  if (problem) throw new Error(problem);
  const wavUsesStreams = spec.format === 'wav'
    && Array.isArray(normalizedAudio?.streams)
    && normalizedAudio.streams.length > 0
    && (normalizedAudio.streams.some(s => isDownmixLayout(s?.layout))
      || (() => {
        const seen = new Set();
        return normalizedAudio.streams.some(s => (s?.busIds || []).some(id => seen.has(id) ? true : (seen.add(id), false)));
      })());
  const normalizedPlan = _normalizeAudioPlan(normalizedAudio, { requireStreams: spec.format !== 'wav' || wavUsesStreams });
  const bdMode = spec.format === 'bd-iso' ? bdVideoMode(spec.fps) : null;
  if (spec.format === 'bd-iso' && (!bdMode || (spec.projectFps != null && bdMode.fps + 0.001 < Number(spec.projectFps)))) {
    throw new Error('BD 輸出影格率必須是支援的光碟格式，且不得低於專案 FPS');
  }
  const xdcamMode = spec.format === 'xdcam-hd50' ? xdcamVideoMode(spec.fps ?? preset?.fps ?? 29.97, spec.scan) : null;
  if (spec.format === 'xdcam-hd50' && !xdcamMode) {
    throw new Error('XDCAM HD 50 NTSC 僅支援 29.97p、29.97i 或 23.976p 模式');
  }
  const fixedMode = bdMode || xdcamMode || preset;
  const customSize = !fixedMode && !audioOnly && spec.targetW != null
    ? deliveryResolution({ targetW: spec.targetW, targetH: spec.targetH }) : null;
  const prepared = { ...spec, audioPlan: normalizedPlan,
    ...(spec.format === 'mp3' ? { mp3Kbps: normalizeMp3Kbps(spec.mp3Kbps) } : {}),
    ...(customSize ? { width: customSize.w, height: customSize.h } : {}),
    ...(preset ? { width: fixedMode.width, height: fixedMode.height, fps: fixedMode.fps,
      ...(xdcamMode ? { scan: xdcamMode.scan } : {}),
      videoKbps: preset.videoKbps } : {}) };
  if (!customSize) delete prepared.targetW;
  // The persisted job keeps SMPTE ';'. FFmpeg's '.' spelling belongs only in argv.
  if (!audioOnly) _normaliseExportTimecodeWatermark(prepared.timecodeWatermark, prepared.fps);
  const duration = Math.max(0.05, _finiteNumber(prepared.duration, 0), _planDuration(normalizedPlan));
  return {
    ...prepared,
    duration,
    ...(prepared.chapters != null ? { chapters: normalizeDeliveryChapters(prepared.chapters, duration, prepared.format) } : {}),
    timecodeWatermark: audioOnly ? null : prepared.timecodeWatermark,
  };
}

function buildDeliveryArgv(spec = {}, env = {}) {
  spec = prepareDeliveryPayload(spec);
  const preset = getDeliveryFormatPreset(spec.format);
  const audioOnly = isAudioDeliveryFormat(spec.format);
  const {
    format, clips, videoTracks, width, height, fps, duration,
    videoKbps, audioPlan, timecodeWatermark: rawTimecodeWatermark, assFileName, outPath,
  } = spec;
  const {
    hwdecArgs = () => [],
    vencArgsBitrate = () => [],
    proresArgs = () => [],
    encoderName = null,
    hasAudioStream = () => true,
    fontsDir = null,
    timecodeFontFile = null,
  } = env;

  const isAirline = preset?.transport === 'airline';
  const isDisc = preset?.kind === 'disc';
  const isXdcam = preset?.kind === 'mxf';
  const isPro = format === 'prores';
  // 佇列顯示與 runFF 必須共用同一個實際交付時長：音訊 plan 的尾端若較長，
  // ffmpeg 會以它延長成品。
  const D = duration;
  // 編碼與容量只從本次已正規化的交付推導，caller 不得預先用另一份時長／格式配對。
  const airline = isAirline ? airlineEncoding(format) : null;
  const disc = isDisc ? discEncoding(format, { duration: D, audioPlan, fps }) : null;
  const xdcamMode = isXdcam ? xdcamVideoMode(fps, spec.scan) : null;
  const isInterlaced = (disc || xdcamMode || preset)?.scan === 'interlaced';
  const timecodeWatermark = audioOnly ? null : _normaliseExportTimecodeWatermark(rawTimecodeWatermark, fps);

  if (audioOnly) {
    if (!audioPlan) _exportPlanError(`${format.toUpperCase()} 匯出需要專案音軌路由資料。`);
    const inputs = [], fc = [];
    const mp3RawLayout = format === 'mp3' ? audioPlan.streams[0]?.layout : '';
    const mp3DownmixKind = mp3RawLayout === '2.1' ? '2.1->2.0'
      : mp3RawLayout === '5.1' ? '5.1->2.0'
        : mp3RawLayout === '7.1' ? '7.1->2.0' : '';
    const wavUsesStreams = format === 'wav' && audioPlan.streams.length > 0
      && (audioPlan.streams.some(s => !!s.spec?.downmix)
        || (() => {
          const seen = new Set();
          return audioPlan.streams.some(s => (s.busIds || []).some(id => seen.has(id) ? true : (seen.add(id), false)));
        })());
    const deferLoudnessToFinal = !!mp3DownmixKind || (wavUsesStreams && audioPlan.streams.length > 1);
    const planned = _buildPlannedAudio(deferLoudnessToFinal ? { ...audioPlan, loudness: null } : audioPlan,
      inputs, fc, 0, D, null, env.audioVideoStartOffset, env.sourceClock);
    if (format === 'mp3') {
      const { stream, label } = planned.streamLabels[0];
      let output = label;
      if (mp3DownmixKind) {
        let filter = buildDownmixFilter(mp3DownmixKind, { duration: D, applyLimiter: !audioPlan.loudness?.enabled });
        if (audioPlan.loudness?.enabled) filter += ',' + buildLimiterFilter(audioPlan.loudness).filter;
        output = '[mp3Stereo]';
        fc.push(label + filter + output);
      }
      const channels = Math.min(2, stream.spec.channels);
      const bitrate = spec.mp3Kbps;
      return {
        args: ['-y', ...inputs, '-filter_complex', fc.join(';'), '-map', output, '-vn', '-map_metadata', '-1',
          '-map_chapters', '-1', '-ar', '48000', '-c:a', 'libmp3lame', '-b:a', `${bitrate}k`, outPath],
        label: `匯出 MP3（${channels === 1 ? 'Mono' : 'Stereo'}，${bitrate} kbps）`,
        duration: D, plannedEncoder: 'libmp3lame', isGpu: false, kbps: null, audioBitrates: [`${bitrate}k`], audioChannels: channels,
      };
    }
    const wav = wavUsesStreams
      ? _buildWavFromStreams(planned.streamLabels, audioPlan, fc)
      : _buildWavOutput(planned.busLabels, audioPlan, fc);
    return {
      args: ['-y', ...inputs, '-filter_complex', fc.join(';'), '-map', wav.label,
        '-map_chapters', '-1', '-ar', '48000', '-c:a', 'pcm_s24le', '-rf64', 'auto', outPath],
      label: `匯出 WAV PCM（${wav.channels} 軌）`,
      duration: D,
      plannedEncoder: 'pcm_s24le',
      isGpu: false,
      kbps: null,
      audioBitrates: null,
      audioChannels: wav.channels,
    };
  }

  const encodedW = Math.max(2, Math.round(width || 1920));
  const frameH = Math.max(2, Math.round(height || 1080));
  // 非方形像素先以顯示比例合成與燒字幕，最後才壓成規格的編碼尺寸。
  // 直接在 720×480 / 352×240 上 contain 會把字幕與素材一起橫向拉變形。
  const outputSar = airline?.sar || disc?.sar || '1/1';
  const sarParts = outputSar.split('/').map(Number);
  const frameW = isAirline || isDisc ? Math.max(2, Math.round(encodedW * sarParts[0] / sarParts[1] / 2) * 2) : encodedW;
  // 自訂寬高或固定比例交付規格（如 MOD / BD / DVD / 航空）與專案畫布比例不同時，
  // 整個專案（含 PiP 與字幕）先依專案比例合成，再置中補黑邊，確保字幕位置與編輯模式一致。
  const projectBox = (spec.canvasW > 0 && spec.canvasH > 0) ? sharedImageBox({
    stageW: frameW, stageH: frameH, natW: spec.canvasW, natH: spec.canvasH,
  }) : null;
  const W = projectBox ? Math.max(2, Math.round(projectBox.w / 2) * 2) : frameW;
  const H = projectBox ? Math.max(2, Math.round(projectBox.h / 2) * 2) : frameH;
  // FPS-SYNC：NTSC 格率必須用精確有理數；轉換只改 cadence，不改時間軸秒數。
  const outputRate = deliveryFrameRateRatio(fps);
  // 隔行輸出先以每幀兩個場的時率合成，再交織成上場優先的影格；
  // 只標記 TFF 會把逐行畫面偽裝成隔行，並丟掉來源的場間運動。
  const R = isInterlaced ? deliveryFrameRateRatio(fps * 2) : outputRate;
  // ===== 多軌合成 filtergraph（v4.11.0）=====
  //  影像：每視訊軌以來源 offset 疊在透明時間軸，再由下而上 overlay 疊到黑底；
  //        上層片段覆蓋下層（比照預覽 top-occludes），透明間隙讓下層透出。
  //  音訊：所有片段各自套混音器音量後 adelay 到自身 offset，再全部 amix（全軌混音）。
  //  單軌、無重疊的序列＝此法之特例，結果與舊版 concat 相同。
  const list = clips || [];
  if (!list.length) throw new Error('沒有可匯出的影片段');
  const inputs = [], fc = [];
  // H264-MP4 must actually contain H.264 and end at the delivery duration.
  // A clip snapshot carries neither a verified codec nor packet/keyframe limits;
  // stream copy could silently deliver the source codec or an untrimmed tail.

  // 1) 去重複輸入：同一個實體檔案只開啟一次，避免建立過多 hwaccel 實例耗盡 VRAM
  // 並且計算每個實體檔案最早被用到的時間（minIn），用 -ss 加在 -i 前，避免 ffmpeg 從 0 開始慢速解碼 44GB 大檔！
  const uniqueVideoPaths = [...new Set(list.map(c => c.path))];
  const pathMinIn = new Map();
  const reusableMasterInputs = new Map();
  uniqueVideoPaths.forEach((p, inputIndex) => {
    const clipsForPath = list.filter(c => c.path === p);
    const isImg = clipsForPath[0].type === 'image';
    if (isImg) {
      pathMinIn.set(p, 0);
      // 靜態圖片必須以 image2 的 loop input 供應整段所需影格；若少了
      // -loop 1，filtergraph 只拿到第一格，後續時間軸就會變成黑畫面。
      // 指定輸入影格率也避免由 image2 預設 25fps 再轉成專案 FPS 時出現
      // 不必要的重複／丟格。
      inputs.push('-loop', '1', '-framerate', String(R), '-i', p);
    } else {
      const earliest = Math.min(...clipsForPath.map(c => fixedFrameTime(c) ?? c.in));
      // A delivery range may start after the chosen fixed frame. Seeking only
      // by its sliced in point would make that mother-source frame unreachable.
      const earliestSeek = Math.max(0, earliest - 0.5);
      // 保留母素材原 PTS；input -ss 的 stream timebase 捨入不可重設片段
      // 的來源原點，否則固定幀與跨格網裁切會借到尚未開始的下一格。
      const clock = sourceVideoClockSeek(earliestSeek, env.sourceClock?.(p));
      const minIn = clock.sourceStart;
      pathMinIn.set(p, minIn);
      // 這個 input 本身就是母素材；音訊 routing 可重用它，不必再多開一次同一個 MXF/MOV。
      reusableMasterInputs.set(p, { index: inputIndex, seekStart: minIn, nativeSeek: 0, availableStart: earliestSeek });
      const hw = preset ? [] : hwdecArgs(); // MOD 的場處理使用 CPU 影格
      // 保留解碼 GOP 的 pre-roll PTS；長 VFR 格可跨過 seek 點，accurate seek
      // 會在我們取 containing frame 之前先將那格丟掉。
      inputs.push(...hw, ...clock.inputArgs, '-i', p);
    }
  });
  const videoInputIndices = list.map(c => uniqueVideoPaths.indexOf(c.path));
  let ii = uniqueVideoPaths.length; // 之後的逐聲道音訊檔輸入從此接續編號
  const reverseFeeds = [];

  // 2) 黑底 + 逐視訊軌整條時間軸 → 由下而上 overlay（各軌可有 縮放/位置/透明度＝子母畫面 PiP）
  const canvasFormat = isPro ? 'yuv422p10le' : isXdcam ? 'yuv422p' : 'yuv420p';
  const layerFormat = isPro ? 'yuva422p10le' : isXdcam ? 'yuva422p' : 'yuva420p';
  const overlayFormat = isPro ? 'yuv422p10' : isXdcam ? 'yuv422' : 'auto';
  const vtracks = (videoTracks && videoTracks.length) ? videoTracks : [{ vt: 0 }];
  const onlyClip = list.length === 1 ? list[0] : null;
  const onlyTrack = onlyClip && vtracks.find(track => (track.vt || 0) === (onlyClip.vtrack || 0));
  const onlySource = onlyClip && env.sourceClock?.(onlyClip.path);
  // The measured source origin and matching opaque pixel format make the full
  // frame the canvas. Keep framesync's black clock for gaps or unknown geometry.
  const directCanvas = (format === 'h264' || isPro) && onlyTrack && onlyTrack.visible !== false
    && (onlyTrack.scale ?? 1) === 1 && (onlyTrack.opacity ?? 1) === 1
    && onlyClip.type === 'video' && onlyClip.in === 0 && onlyClip.offset === 0 && onlyClip.out === D
    && onlyClip.natW === W && onlyClip.natH === H && (onlyClip.scale ?? 1) === 1
    && (onlyClip.posX ?? .5) === .5 && (onlyClip.posY ?? .5) === .5 && !onlyClip.fadeIn && !onlyClip.fadeOut
    && !onlyClip.reverse && fixedFrameTime(onlyClip) == null && (onlyClip.speed ?? 1) === 1
    && !assFileName && !timecodeWatermark && Number.isFinite(onlySource?.streamStart)
    && onlySource.pixelFormat === canvasFormat && !onlySource.displayTransform
    && onlySource.fieldOrder === 'progressive' && ['1:1','1/1'].includes(onlySource.sampleAspectRatio)
    && onlySource.width === W && onlySource.height === H && Math.abs(onlySource.fps - exactDeliveryFrameRate(R)) < .001;
  const canvasFrames = deliveryFrameCount(D, R);
  if (!directCanvas) fc.push(`color=c=black:s=${W}x${H}:r=${R},format=${canvasFormat},setsar=1,trim=end_frame=${canvasFrames}[base]`);
  let baseLabel = '[base]';
  vtracks.forEach((T, ti) => {
    // 隱藏只影響畫面；母素材與音訊 routing 仍保留，不能把 visible 當 mute。
    if (T.visible === false) return;
    const vt = T.vt || 0;
    const scale = Math.max(0.02, Math.min(1, +T.scale || 1));
    const opacity = Math.max(0, Math.min(1, T.opacity == null ? 1 : +T.opacity));
    const px = Math.max(0, Math.min(1, T.posX == null ? 0.5 : +T.posX));
    const py = Math.max(0, Math.min(1, T.posY == null ? 0.5 : +T.posY));
    const SW = Math.max(2, Math.round(scale * W)), SH = Math.max(2, Math.round(scale * H)); // 此軌影格尺寸（PiP 時縮小）
    const trk = list.map((c, i) => ({ c, i, vIdx: videoInputIndices[i] })).filter(x => (x.c.vtrack || 0) === vt).sort((a, b) => a.c.offset - b.c.offset);
    if (!trk.length) return;
    if (directCanvas) {
      const origin = pathMinIn.get(onlyClip.path);
      fc.push(`[${trk[0].vIdx}:v]${sourceVideoTimestampFilter(onlySource)}trim=end=${D-origin},settb=AVTB,setpts=PTS+(${origin})/TB-1,tpad=stop_mode=clone:stop_duration=${_filterNumber(D)},fps=${R}:round=up:start_time=0,setsar=1[vplain]`);
      baseLabel = '[vplain]';
      return;
    }
    let trkLabel = `[trkBase${ti}]`, si = 0;
    const only = trk[0].c;
    const singleCanvas = list.length === 1 && trk.length === 1 && scale === 1 && opacity === 1
      && only.natW === W && only.natH === H && (only.scale ?? 1) === 1
      && (only.posX ?? .5) === .5 && (only.posY ?? .5) === .5 && !only.fadeIn && !only.fadeOut;
    if (singleCanvas) trkLabel = baseLabel;
    const grid = exactDeliveryFrameRate(R);
    const deliveryFrame = time => Math.max(0, Math.ceil(time * grid - Math.max(1e-6, grid * 1.5e-6)));
    // A long strip of sequential shots otherwise evaluates every overlay for
    // every output frame. Split its transparent clock only at disjoint output
    // frame boundaries. Individual clips keep their original PTS and cadence.
    const groupSize = 32;
    const grouped = trk.length >= groupSize * 2 && trk.every(({ c }, index) =>
      !c.fadeIn && !c.fadeOut && c.offset >= 0 && c.offset + clipLength(c) <= D + 1e-9 && clipLength(c) * grid >= 1 - 1e-6
      && (!index || c.offset >= trk[index - 1].c.offset + clipLength(trk[index - 1].c) - 1e-9));
    const groupOutputs = [];
    if (!singleCanvas && !grouped) fc.push(`color=c=black@0.0:s=${SW}x${SH}:r=${R},format=${layerFormat},setsar=1,trim=end_frame=${canvasFrames}${trkLabel}`);
    for (const { c, vIdx } of trk) {
      if (grouped && si % groupSize === 0) {
        const first = si ? deliveryFrame(c.offset) : 0;
        const end = trk[si + groupSize] ? deliveryFrame(trk[si + groupSize].c.offset) : canvasFrames;
        trkLabel = `[groupBase${ti}_${si}]`;
        fc.push(`color=c=black@0.0:s=${SW}x${SH}:r=${R},format=${layerFormat},setsar=1,trim=end_frame=${end-first},setpts=PTS+${first}${trkLabel}`);
      }
      const L = `t${ti}s${si++}`;
      const clen = clipLength(c);
      const minIn = pathMinIn.get(c.path);
      const adjIn = c.in - minIn;
      const adjOut = c.out - minIn;

      let vchain = '';
      let visualInput = vIdx;
      {
        /* 片段幾何必須與預覽共用 shared/image-geometry.cjs 的 imageBox()：
             方框＝scale×軌影格 → 素材 contain 縮進方框 → 素材【中心】對到 (posX,posY)。

           v5.7.0 起【影片與圖片走同一條路】。在那之前影片是
             scale=SW:SH:force_original_aspect_ratio=decrease + pad 置中
           ——沒有逐片段幾何，而且 pad 把素材釘死在軌影格正中央。預設值
           （scale=1、pos=0.5）下兩者結果相同，所以舊專案的輸出不變；
           但那條路沒辦法表達「這一段自己要縮小／偏移」。

           ── 不能用 pad 定位（v4.6 以前的做法，實測有兩個硬傷）：
              a) pad 的位移得用「縮放後的實際尺寸」算，但 force_original_aspect_ratio=decrease
                 之後實際尺寸小於方框 → 非同比例素材會被貼到方框左上角。實測 1920×1080 專案
                 放 500×500 的圖、scale=1/posX=0.5，匯出落在 x=0~1076（正解是 420~1500）。
              b) scale>1 時 pad 位移為負 → ffmpeg 直接 "Padded dimensions cannot be smaller
                 than input dimensions" / -22，整支匯出失敗（不只圖片壞掉）。
           overlay 的 w/h 是縮放後的真實尺寸，可用負座標（超出畫面自動裁切），兩個問題一起解。 */
        const clipScale = Math.max(0.01, +c.scale || 1);
        const cw = Math.max(2, Math.round(clipScale * SW));
        const ch = Math.max(2, Math.round(clipScale * SH));
        const pxClip = Math.max(0, Math.min(1, c.posX == null ? 0.5 : +c.posX));
        const pyClip = Math.max(0, Math.min(1, c.posY == null ? 0.5 : +c.posY));
        const IM = `t${ti}im${si}`;
        /* 有原生尺寸時用【與預覽同一條公式】算出精確矩形（imageBoxForExport ≡ image-geometry.imageBox），
           contain 的邏輯就只有一份。舊專案沒帶 natW/natH 時退回讓 ffmpeg 自己算，
           結果相同，只是少了「兩邊同一份實作」的保證。 */
        const box = (+c.natW > 0 && +c.natH > 0)
          ? imageBoxForExport({ frameW: SW, frameH: SH, natW: +c.natW, natH: +c.natH,
                                scale: clipScale, posX: pxClip, posY: pyClip })
          : null;
        const clipSize = box ? `${Math.max(2, Math.round(box.w))}:${Math.max(2, Math.round(box.h))}`
          : `${cw}:${ch}:force_original_aspect_ratio=decrease`;
        const scaleFilter = `scale=${clipSize}:flags=lanczos`;
        const fields = preset && c.type !== 'image'
          ? `bwdif=mode=${isInterlaced ? 'send_field' : 'send_frame'}:parity=auto:deint=interlaced,` : '';
        const freezeTime = c.type === 'image' ? null : fixedFrameTime(c);
        let videoTime = freezeTime != null
          ? `${sourceFrameSelectionFilter(freezeTime, minIn)},${fields}fps=${R},tpad=stop_mode=clone:stop_duration=${_filterNumber(clen)},trim=duration=${_filterNumber(clen)}`
          // in 可以落在來源格中段。保留 pre-roll 的 containing frame 與相位，
          // 不能先 trim start 再 STARTPTS，否則下一格會被提前到片段起點。
          // 原 PTS 與 native seek 分別量化為微秒；一 tick guard 只吸收邊界
          // 捨入，不改來源或專案的秒數，慢速播放也不能因此晚換一格。
          : `trim=end=${adjOut},settb=AVTB,setpts=(PTS-${adjIn}/TB-1)/${_filterNumber(c.speed,1)}${fields ? `,${fields.slice(0, -1)}` : ''}`;
        if (freezeTime == null && c.reverse) {
          // reverse 只倒轉內容，保留原 PTS 次序；VFR 不等長影格因此不能直接反播。
          // 先按此片段真正會被絕對交付格網取樣的來源秒數重建 cadence，再倒轉。
          // 這個格網只用於 reverse，既不改 in/out，也不以平均 source FPS 猜格。
          const sampleRate = exactDeliveryFrameRate(R);
          const phase = Math.ceil(c.offset * sampleRate - 1e-6) / sampleRate - c.offset;
          const samples = Math.max(1, Math.ceil((clen - phase) * sampleRate - 1e-6));
          const sourceFirst = adjOut - (phase + (samples - 1) / sampleRate) * _finiteNumber(c.speed, 1);
          // trim=end 已排除 out 畫格；內部 PTS 仍是來源區間的左閉邊界。
          // AVTB 的 floor - 1 吸收 native 微秒量化，使 exact sample 包含
          // 該 PTS 開始的畫格，不能將每一個反向邊界都推到前一格。
          // 末端 clone 只補最後一次 sample。
          // fps 不指定 start_time，保留來源尚未有畫格的 leading gap；只採
          // [0,samples) 的整數格 PTS。反序後以透明尾段保留原缺口，不能借未來格。
          const cadence = `trim=end=${adjOut},${fields}settb=AVTB,setpts=floor((PTS-${sourceFirst}/TB)/${_filterNumber(c.speed,1)})-1,tpad=stop_mode=clone:stop_duration=${1 / sampleRate},fps=${R}:round=up`;
          const placeReverse = `setpts=PTS-STARTPTS,settb=AVTB,setpts=PTS+${phase}/TB,format=${layerFormat},tpad=stop_mode=add:color=black@0:stop_duration=${_filterNumber(clen)}`;
          const clock = env.sourceClock?.(c.path);
          // Older snapshots lack natural dimensions. The descriptor can still
          // establish the same square-pixel scale box for an unrotated source.
          const sourceRatio = !clock?.displayTransform && clock?.width > 0 && clock?.height > 0
            ? clock.width / clock.height : 0;
          const w = box ? Math.max(2, Math.round(box.w)) : Math.min(cw, Math.round(ch * sourceRatio));
          const h = box ? Math.max(2, Math.round(box.h)) : sourceRatio ? Math.min(ch, Math.round(cw / sourceRatio)) : 0;
          const frameBytes = (2 * w * h + 2 * Math.ceil(w / 2) * (isPro || isXdcam ? h : Math.ceil(h / 2))) * (isPro ? 2 : 1);
          const maxBytes = env.reverseBufferBytes || 64 * 1024 * 1024;
          if (env.bufferedReverse && c.type !== 'image' && frameBytes && samples * frameBytes > maxBytes) {
            const fd = 3 + reverseFeeds.length;
            reverseFeeds.push({ fd, source: c.path, samples, sourceFirst, rate: sampleRate, speed: _finiteNumber(c.speed, 1),
              cadence: sourceVideoTimestampFilter(clock) + cadence,
              scaleFilter, pixelFormat: layerFormat, frameBytes, maxBytes });
            visualInput = ii++;
            inputs.push('-f','rawvideo','-pixel_format',layerFormat,'-video_size',`${w}x${h}`,
              '-framerate',String(R),'-probesize','32','-analyzeduration','0','-i',`pipe:${fd}`);
            videoTime = placeReverse;
          } else videoTime = `${cadence},trim=start_pts=0:end_pts=${samples},${scaleFilter},reverse,${placeReverse}`;
        }
        if (freezeTime == null && visualInput === vIdx) {
          const clock = env.sourceClock?.(c.path);
          videoTime = sourceVideoTimestampFilter(clock) + videoTime;
        }
        // 片段保留來源 cadence 與時間軸 offset；只有透明軌底使用交付格網。
        // 逐段 fps / concat 會讓每個短段各自 ceil，跨 FPS 交付逐段累積漂移。
        const fades = _fadeFilters(c, clen, { timeOffset: c.offset, digits: 6 });
        const placement = `,setpts=PTS+${c.offset}/TB`;
        const enabled = `enable='gte(t,${_videoBoundary(c.offset)})*lt(t,${_videoBoundary(c.offset + clen)})'`;
        const separateFadeCanvas = fades.length && si > 1;
        const clipBase = separateFadeCanvas ? `[t${ti}ib${si}]` : trkLabel;
        if (separateFadeCanvas) fc.push(`color=c=black@0.0:s=${SW}x${SH}:r=${R},format=${layerFormat},setsar=1,trim=end_frame=${canvasFrames}${clipBase}`);
        if (freezeTime != null || !c.reverse) videoTime += ',' + scaleFilter;
        fc.push(`[${visualInput}:v]${videoTime},format=${layerFormat},setsar=1${placement}[${IM}]`);
        if (box) {
          vchain = `${clipBase}[${IM}]overlay=x=${Math.round(box.x)}:y=${Math.round(box.y)}:${enabled}:format=${overlayFormat}:eof_action=repeat,format=${layerFormat},setsar=1`;
        } else {
          vchain = `${clipBase}[${IM}]overlay=x=(W*${pxClip.toFixed(4)})-(w/2):y=(H*${pyClip.toFixed(4)})-(h/2):${enabled}:format=${overlayFormat}:eof_action=repeat,format=${layerFormat},setsar=1`;
        }
        // 淡入淡出在交付格網的透明片段上運算，不能跟著較低格率來源的 hold 量化。
        if (separateFadeCanvas) {
          const faded = `[t${ti}fade${si}]`;
          fc.push(`${vchain},${fades.join(',')}${faded}`);
          vchain = `${trkLabel}${faded}overlay=x=0:y=0:format=${overlayFormat}:eof_action=pass,format=${layerFormat},setsar=1`;
        } else if (fades.length) vchain += `,${fades.join(',')}`;
      }

      fc.push(`${vchain}[${L}]`);
      trkLabel = `[${L}]`;
      if (grouped && (si % groupSize === 0 || si === trk.length)) {
        const label = `[group${ti}_${si}]`;
        fc.push(`${trkLabel}setpts=PTS-STARTPTS${label}`);
        groupOutputs.push(label);
      }
    }
    if (singleCanvas) { baseLabel = trkLabel; return; }
    if (grouped) {
      trkLabel = `[groupTrack${ti}]`;
      fc.push(`${groupOutputs.join('')}concat=n=${groupOutputs.length}:v=1:a=0,settb=1/(${R}),setpts=N${trkLabel}`);
    }
    if (opacity < 0.999) { const ol = `[trkO${ti}]`; fc.push(`${trkLabel}format=${layerFormat},lut=a=val*${opacity.toFixed(3)}${ol}`); trkLabel = ol; }
    const out = `[ov${ti}]`;
    // 位置：px/py 0..1 → 以 overlay 表達式對映（scale=1 時 W-w=0＝滿版；PiP 時定位縮小影格）
    fc.push(`${baseLabel}${trkLabel}overlay=x=(W-w)*${px.toFixed(4)}:y=(H-h)*${py.toFixed(4)}:eof_action=pass:format=${overlayFormat}${out}`);
    baseLabel = out;
  });
  const vc = baseLabel;
  // 3) 音訊：有 project audioPlan 時，依 bus / stream 路由輸出；沒有時完整保留舊版
  // 「所有來源混成一條 stereo」的行為，讓既有專案與自動化呼叫不受影響。
  let plannedAudio = null;
  const audioInputMap = new Map();
  if (audioPlan) {
    plannedAudio = _buildPlannedAudio(audioPlan, inputs, fc, ii, D, reusableMasterInputs,
      env.audioVideoStartOffset, env.sourceClock);
  } else {
    const aLabels = [];
    list.forEach((c, i) => {
      if(fixedFrameTime(c) != null) return; // 固定畫面的片段原音維持靜音。
      let al = null;
      if (Array.isArray(c.audio)) {
        if (!c.audio.length) return; // 全靜音 → 此片段不發聲
        const mono = [];
        c.audio.forEach((ch, j) => {
          const reusable = reusableMasterInputs.get(ch.file);
          const effect = normalizeAudioLimiterSpec(ch.audioLimiterSpec || c.audioLimiterSpec);
          const canReuse = !effect && reusable && c.in >= reusable.availableStart - 0.000001;
          let mappedIdx, seekStart = 0;
          if (canReuse) {
            mappedIdx = reusable.index;
            seekStart = reusable.seekStart;
          } else {
            mappedIdx = audioInputMap.get(ch.file);
            if (mappedIdx === undefined) { mappedIdx = ii++; inputs.push('-i', ch.file); audioInputMap.set(ch.file, mappedIdx); }
          }
          // 相容舊專案的逐聲道混音路徑：當 renderer 提供來源 stream/channel 時，
          // ch.file 已是母素材；必須先精準擷取該離散 channel，不能讓 ffmpeg 自行 downmix。
          const streamSelector = Number.isInteger(ch.sourceStream) && ch.sourceStream >= 0 ? `:${ch.sourceStream}` : '';
          let chain = `[${mappedIdx}:a${streamSelector}]`;
          if (effect) chain += `${audioLimiterFilter(effect, ch.sourceStream ?? 0)},`;
          if (Number.isInteger(ch.sourceChannel) && ch.sourceChannel >= 0)
            chain += `pan=mono|c0=c${ch.sourceChannel},`;
          chain += `${_audioTimelineStart(ch.file, ch.sourceStream, env.audioVideoStartOffset, c.reverse, seekStart, env.sourceClock, canReuse ? reusable.nativeSeek : 0)}atrim=start=${_filterNumber(Math.max(0, c.in - seekStart))}:end=${_filterNumber(Math.max(0, c.out - seekStart))}${_audioPlaybackFilters(c, c.out - c.in)},aresample=48000,volume=${_filterNumber(ch.volume, 1)}[am${i}_${j}]`;
          fc.push(chain);
          mono.push(`[am${i}_${j}]`);
        });
        al = `[aa${i}]`;
        fc.push(mono.length > 1
          ? `${mono.join('')}amix=inputs=${mono.length}:normalize=0,aformat=sample_fmts=fltp:channel_layouts=stereo${al}`
          : `${mono[0]}aformat=sample_fmts=fltp:channel_layouts=stereo${al}`);
      } else if (c.type !== 'image' && hasAudioStream(c.path)) {
        al = `[aa${i}]`;
        const effect = normalizeAudioLimiterSpec(c.audioLimiterSpec);
        let mappedIdx = videoInputIndices[i];
        let seekStart = reusableMasterInputs.get(c.path)?.seekStart || 0;
        if (effect) {
          seekStart = 0;
          mappedIdx = audioInputMap.get(c.path);
          if (mappedIdx === undefined) { mappedIdx = ii++; inputs.push('-i', c.path); audioInputMap.set(c.path, mappedIdx); }
        }
        const effectFilter = effect ? `${audioLimiterFilter(effect, 0)},` : '';
        fc.push(`[${mappedIdx}:a]${effectFilter}${_audioTimelineStart(c.path, 0, env.audioVideoStartOffset, c.reverse, seekStart, env.sourceClock, effect ? 0 : reusableMasterInputs.get(c.path)?.nativeSeek || 0)}atrim=start=${_filterNumber(Math.max(0, c.in - seekStart))}:end=${_filterNumber(Math.max(0, c.out - seekStart))}${_audioPlaybackFilters(c, c.out - c.in)},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo${al}`);
      } else return;
      const offMs = Math.max(0, Math.round((c.offset || 0) * 1000));
      // 轉場：音訊淡入/淡出（與影像同步）
      const afParts = _fadeFilters(c, clipLength(c), { audio: true });
      let asrc = al;
      if (afParts.length) { const afl = `[af${i}]`; fc.push(`${al}${afParts.join(',')}${afl}`); asrc = afl; }
      // adelay's leading silence can have NOPTS; retain the placement offset
      // through amix/trim and the muxer with the same sample clock as audioPlan.
      fc.push(`${asrc}adelay=${offMs}:all=1,asettb=1/48000,asetpts=N[ad${i}]`);
      aLabels.push(`[ad${i}]`);
    });
    if (aLabels.length) fc.push(`${aLabels.join('')}amix=inputs=${aLabels.length}:normalize=0:dropout_transition=0,atrim=0:${_filterNumber(D)},aresample=48000[ac]`);
    else fc.push(`anullsrc=r=48000:cl=stereo,atrim=0:${_filterNumber(D)},asetpts=PTS-STARTPTS[ac]`);
  }

  // 燒錄字幕（可見軌）：ass 濾鏡讀取暫存 .ass；以 cwd=TMP + basename 引用避開路徑跳脫
  let vfinal = vc;
  if (assFileName) {
    // v4.25.4：fontsdir 指向 <專案根>/font → 燒錄用的字型與預覽（FontFace 同一批檔）一致，
    // 不必先安裝到系統。
    // ── 磁碟機冒號要跳【兩層】(v4.31.2 修)：filtergraph 先拆選項、選項值再拆一次，
    //    所以字面上得是 `C\\:/...`。只寫一個反斜線（舊版）→ ffmpeg 把 `:` 當成選項分隔符、
    //    整條 filterchain 解析失敗 → 匯出直接掛掉。此路徑僅在 font/ 存在時才加。
    const fdirArg = fontsDir ? ':fontsdir=' + _drawtextValue(fontsDir) : '';
    const ass = `ass=${_drawtextValue(assFileName)}${fdirArg}`;
    // A new burn snapshot uses one ASS centisecond per output field. Sample
    // 1 ms inside the event to avoid libass rounding an exact boundary down.
    // Restore the real frame clock for timecode, interlacing and encoding.
    const burn = spec.assTiming === 'output-fields'
      ? `settb=1/1000,setpts=N*${isInterlaced ? 10 : 20}+1,${ass},settb=1/(${R}),setpts=N`
      : ass;
    fc.push(`${vc}${burn}[vout]`);
    vfinal = '[vout]';
  }
  if (W !== frameW || H !== frameH) {
    fc.push(`${vfinal}pad=${frameW}:${frameH}:(ow-iw)/2:(oh-ih)/2:color=black[vframe]`);
    vfinal = '[vframe]';
  }
  if (isInterlaced) {
    // 半開交付範圍可剩單一末場；補 clone 完成最後一格，末端 trim 仍限制交付格數。
    fc.push(`${vfinal}format=${isXdcam ? 'yuv422p' : 'yuv420p'},tpad=stop_mode=clone:stop=1,tinterlace=mode=interleave_top,setfield=tff[vmod]`);
    vfinal = '[vmod]';
  }
  // 時間碼在 ASS／場交織之後，按輸出幀率計數，避免 59.94 場合成時跑成兩倍速。
  if (timecodeWatermark) {
    const tcOut = '[vtimecode]';
    fc.push(_buildExportTimecodeFilter(vfinal, timecodeWatermark, frameW, frameH, tcOut, timecodeFontFile));
    vfinal = tcOut;
  }
  if (isAirline) {
    fc.push(`${vfinal}scale=${encodedW}:${frameH}:flags=lanczos,setsar=${outputSar},format=yuv420p,setfield=prog[vairline]`);
    vfinal = '[vairline]';
  }
  if (isDisc) {
    fc.push(`${vfinal}scale=${encodedW}:${frameH}:flags=lanczos,setsar=${outputSar},format=yuv420p,setfield=${isInterlaced ? 'tff' : 'prog'}[vdisc]`);
    vfinal = '[vdisc]';
  }
  if (isXdcam) {
    fc.push(`${vfinal}format=yuv422p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,setfield=${isInterlaced ? 'tff' : 'prog'}[vxdcam]`);
    vfinal = '[vxdcam]';
  }
  // [0, D) 的交付格數由輸出格網決定。畫布與末端 trim 共用同一份格數公式，
  // 避免 color/filter 的微秒捨入在 EOF 多生成或少生成一格。
  const outputFrames = deliveryFrameCount(D, outputRate);
  fc.push(`${vfinal}trim=end_frame=${outputFrames}[vdelivery]`);
  vfinal = '[vdelivery]';

  // MP4：影像使用使用者指定的目標位元率；每條 AAC stream 依聲道數給足交付 bitrate。
  // ProRes 固定輸出 24-bit PCM（支援 Packed 或 Discrete Mono）；
  // XDCAM HD 50 NTSC (MXF OP1a) 一律展開為獨立 1ch 24-bit PCM 離散單聲道。
  const kbps = disc?.videoKbps ?? Math.max(100, Math.min(200000, Math.round(videoKbps || 5000)));
  const finalPlannedStreams = plannedAudio
    ? ((isXdcam || (isPro && audioPlan?.proresAudioMode === 'discrete'))
      ? _expandDiscreteMonoStreams(plannedAudio.streamLabels, fc)
      : plannedAudio.streamLabels)
    : null;
  let audioMaps;
  if (finalPlannedStreams) {
    audioMaps = finalPlannedStreams.flatMap(({ label }) => ['-map', label]);
  } else if (isXdcam) {
    fc.push('[ac]channelsplit=channel_layout=stereo[xdL][xdR]');
    audioMaps = ['-map', '[xdL]', '-map', '[xdR]'];
  } else {
    audioMaps = ['-map', '[ac]'];
  }
  // MOD 的自動上限只套在最後的 Stereo 混音。專案若已有平衡化設定，尊重原設定，
  // 不在交付時疊加第二次 loudnorm（來源效果已在 _buildPlannedAudio 套用）。
  if (format === 'mod-fhd') {
    const routedBuses = new Set(audioPlan?.streams.flatMap(stream => stream.busIds) || []);
    const balanced = audioPlan
      ? !!audioPlan.loudness?.enabled || audioPlan.buses.some(bus => routedBuses.has(bus.id)
        && bus.inputs.some(input => !!normalizeAudioLimiterSpec(input.audioLimiterSpec)))
      : list.some(clip => !!normalizeAudioLimiterSpec(clip.audioLimiterSpec)
        || clip.audio?.some(channel => !!normalizeAudioLimiterSpec(channel.audioLimiterSpec)));
    if (!balanced) {
      const sourceLabel = plannedAudio ? plannedAudio.streamLabels[0]?.label : '[ac]';
      if (!sourceLabel) _exportPlanError('MOD-FHD 缺少 Stereo 音訊');
      // FFmpeg loudnorm 在整段完全無聲時可能輸出 NaN，AAC 會因此拒絕編碼。
      // 只把非有限樣本還原為數位零，保留真正的靜音與正常節目的響度。
      const finiteStereo = "aeval=exprs='if(isnan(val(0)),0,val(0))|if(isnan(val(1)),0,val(1))',aformat=channel_layouts=stereo";
      fc.push(`${sourceLabel}${buildLimiterFilter(MOD_AUDIO_BALANCE).filter},${finiteStereo}[modBalancedAudio]`);
      audioMaps = ['-map', '[modBalancedAudio]'];
    }
  }
  const audioBitrates = (isPro || isXdcam)
    ? []
    : preset ? Array.from({ length: finalPlannedStreams?.length || 1 }, () => `${preset.audioKbps}k`)
    : (finalPlannedStreams
      ? finalPlannedStreams.map(({ stream }) => aacBitrateForChannels(stream.spec.channels))
      : [aacBitrateForChannels(2)]);
  if (isAirline) {
    return {
      reverseFeeds,
      args: ['-y', ...inputs, '-filter_complex', fc.join(';'),
        '-map', vfinal, ...audioMaps, '-map_chapters', '-1', ...airline.videoArgs,
        ...airline.audioArgs, ...airline.muxArgs, outPath],
      label: `匯出 ${preset.label} MPG（自動合成 TS）`,
      duration: D,
      plannedEncoder: airline.plannedEncoder,
      isGpu: false, kbps, audioBitrates, audioChannels: 2,
    };
  }
  if (isDisc) {
    const discAudioMetadata = finalPlannedStreams
      ? finalPlannedStreams.flatMap(({ stream }, i) => {
        const lang = audioLanguageContainerCode(stream.language);
        const disp = audioGroupDisposition(stream);
        return [
          ...(lang ? [`-metadata:s:a:${i}`, `language=${lang}`] : []),
          ...(disp ? [`-disposition:a:${i}`, `+${disp}`] : []),
        ];
      })
      : [];
    return {
      reverseFeeds,
      args: ['-y', ...inputs, '-filter_complex', fc.join(';'),
        '-map', vfinal, ...audioMaps, '-map_chapters', '-1', '-r', outputRate, ...disc.videoArgs,
        ...disc.audioArgs, ...discAudioMetadata, ...disc.muxArgs, outPath],
      label: `匯出 ${preset.label}（${(kbps / 1000).toFixed(2)} Mbps）`,
      duration: D, plannedEncoder: disc.plannedEncoder,
      isGpu: false, kbps, audioBitrates, audioChannels: null,
      discAudioPlan: audioPlan ? { streams: audioPlan.streams } : null,
      discVideoFps: fps,
    };
  }
  const encode = isXdcam
    ? ['-c:v', 'mpeg2video', '-profile:v', '0', '-level:v', '2', '-pix_fmt', 'yuv422p',
      '-b:v', `${kbps}k`, '-minrate', `${kbps}k`, '-maxrate', `${kbps}k`,
      '-bufsize', '17825792', '-rc_init_occupancy', '17825792',
      '-g', String(xdcamMode.gop), '-bf', '2', '-dc', '10', '-qmin', '1', '-seq_disp_ext', '1',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
      ...(isInterlaced ? ['-flags:v', '+ildct+ilme', '-top', '1', '-alternate_scan', '1'] : []),
      '-c:a', 'pcm_s24le', '-ar', String(preset.sampleRate), '-f', 'mxf']
    : preset
    ? ['-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'high', '-level:v', '4.1',
      '-pix_fmt', 'yuv420p', '-b:v', `${kbps}k`, '-minrate', `${kbps}k`, '-maxrate', `${kbps}k`,
      // Carbon VBV=0 是 encoder 自動值；x264 HRD/CBR 必須有明確 buffer，採一秒。
      '-bufsize', `${kbps}k`, '-flags:v', '+ilme+ildct', '-top', '1',
      '-x264-params', 'tff=1:nal-hrd=cbr:force-cfr=1:aud=1:repeat-headers=1:keyint=32:min-keyint=1:scenecut=40:open-gop=0:bframes=2:b-adapt=1:b-pyramid=none:ref=4:cabac=1:slices=1:weightp=0:weightb=0:deblock=-1,-1:chroma-qp-offset=1:aq-mode=0',
      '-c:a', 'aac', '-profile:a', 'aac_low', '-aac_pns', '0', '-b:a:0', `${preset.audioKbps}k`,
      '-ar', String(preset.sampleRate), '-ac', '2', '-metadata:s:a:0', 'language=eng',
      '-f', 'mpegts', '-mpegts_m2ts_mode', '0', '-muxrate', `${preset.muxKbps}k`,
      '-mpegts_transport_stream_id', '1', '-mpegts_service_id', '1',
      '-mpegts_pmt_start_pid', String(preset.pmtPid),
      '-streamid', `0:${preset.videoPid}`, '-streamid', `1:${preset.audioPid}`,
      '-pcr_period', '40', '-pat_period', '0.1', '-pes_payload_size', '0']
    : isPro
    ? proresArgs()
    : [...vencArgsBitrate(kbps), '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      ...audioBitrates.flatMap((bitrate, i) => [`-b:a:${i}`, bitrate]), '-movflags', '+faststart'];
  /* 寫入 container audio stream metadata：標題、ISO-639-2 語言與 HI / VI-N 無障礙 disposition。
     QuickTime MOV (ProRes) 的 mdhd 語言表僅接受 ISO-639-2/B 書目碼（如中文須寫 chi，寫 zho 會被靜默丟棄）；
     MOD-FHD 規格鎖定 language=eng，MXF OP1a 採 SMPTE 離散音軌結構，不寫入 MOV 專有標頭。 */
  const movBibliographicLang = { zho: 'chi', fra: 'fre', deu: 'ger' };
  const audioMetadata = finalPlannedStreams && !isXdcam
    ? finalPlannedStreams.flatMap(({ stream }, i) => {
      const title = stream.name || stream.spec.title;
      const rawLang = !preset ? audioLanguageContainerCode(stream.language) : '';
      const lang = isPro && rawLang ? (movBibliographicLang[rawLang] || rawLang) : rawLang;
      const disp = !preset ? audioGroupDisposition(stream) : '';
      return [
        `-metadata:s:a:${i}`, `title=${title}`,
        ...(isPro ? [`-metadata:s:a:${i}`, `handler_name=${title}`] : []),
        ...(lang ? [`-metadata:s:a:${i}`, `language=${lang}`] : []),
        ...(disp ? [`-disposition:a:${i}`, `+${disp}`] : []),
      ];
    })
    : [];
  
  const args = ['-y', ...inputs];
  let chapterIndex = -1;
  if (spec.chapters?.length) {
    if (typeof spec.chapterFileName !== 'string' || !spec.chapterFileName) _exportPlanError('影片書籤缺少主程序建立的中繼資料');
    chapterIndex = plannedAudio?.inputIndex ?? ii;
    args.push('-f', 'ffmetadata', '-i', spec.chapterFileName);
  }
  if (fc.length > 0) args.push('-filter_complex', fc.join(';'));
  args.push('-map', vfinal, ...audioMaps, '-map_chapters', String(chapterIndex));
  args.push('-r', outputRate);
  args.push(...encode, ...audioMetadata, outPath);

  // 進度標籤即顯示本次實際送出的編碼器（GPU 或 CPU）與位元率，使用者在狀態列就看得到
  const plannedEncoder = isXdcam ? 'mpeg2video' : preset ? 'libx264' : isPro ? 'prores_ks' : (encoderName || 'libx264');
  const isGpu = !isPro && !isXdcam && plannedEncoder !== 'libx264';
  const accel = isGpu ? 'GPU ' + plannedEncoder.replace('h264_', '').toUpperCase() : 'CPU ' + plannedEncoder;
  return {
    args,
    reverseFeeds,
    label: isXdcam
      ? `匯出 XDCAM HD 50 NTSC ${xdcamMode.height}${isInterlaced ? 'i' : 'p'} ${xdcamMode.fps}fps（MXF OP1a）`
      : `匯出 ${preset ? 'MOD-FHD 1080i 7.28Mbps' : isPro ? 'ProRes 422 HQ' : 'MP4 ' + (kbps / 1000).toFixed(1) + 'Mbps'}（${accel}）`,
    duration: D,
    plannedEncoder,
    isGpu,
    kbps: isPro ? null : kbps,
    audioBitrates: (isPro || isXdcam) ? null : audioBitrates,
    streamChannels: finalPlannedStreams ? finalPlannedStreams.map(({ stream }) => stream.spec.channels) : (isXdcam ? [1, 1] : [2]),
    audioChannels: null,
    ...(isXdcam ? { xdcamFps: xdcamMode.fps, xdcamScan: xdcamMode.scan } : {}),
  };
}

module.exports = {
  imageBoxForExport,
  buildDeliveryArgv,
  prepareDeliveryPayload,
  _finiteNumber,
  _filterNumber,
  _normalizeAudioPlan,
  _planDuration,
  _buildPlannedAudio,
  _buildWavOutput,
  aacBitrateForChannels,
  _normaliseExportTimecodeWatermark,
  _buildExportTimecodeFilter,
  _drawtextValue,
};


