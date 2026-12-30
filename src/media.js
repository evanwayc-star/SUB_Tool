/* ==============================================================================
   SUB Tool — 媒體播放引擎與音訊路由模組 (Media Engine)
   ==============================================================================

   【架構與職責總覽】
   本檔案 (media.js) 是本專案最核心、最龐大的模組，主要負責以下三大領域：

   1. 雙重播放引擎 (Dual-Engine Playback)
      為了兼顧 Web 的輕量以及專業級編碼 (如 MXF, 10-bit ProRes) 的支援，
      本模組會動態決定使用底層 Chromium 的 HTMLMediaElement 或是透過 IPC
      喚起 `mpv` 作為原生子視窗進行渲染。兩者皆統一抽象為 Media API，對上層
      (如時間軸、字幕操作) 隱藏底層差異。

   2. 時間同步機制 (Time Synchronization)
      因為音訊、影片、以及 mpv IPC 都有各自的時間來源，
      本模組由 `app.js` 的 `startAppTicker()`／`rafLoop()` 單一 `requestAnimationFrame` 時鐘驅動，將這三者的時間軸
      強制對齊；不得另開第二個同步 interval。所有的 `currentTime` 必須經由 `sequence.js` 轉換為
      「來源時間 (Source Time)」後，才能餵給底層播放器，以實現影片裁切
      (In/Out) 與偏移 (Offset) 的視覺連貫。

   3. 多軌音訊與匯流排 (Web Audio API Routing & Bus)
      為了讓使用者能在一條時間軸上排列多支影片並對其音軌進行混音，
      本檔案建立了一套 AudioContext 的連線圖 (Audio Graph)。
      將不同的音訊來源 (AudioSourceNode) 映射至各匯流排 (AudioBusNode)，
      並最終輸出。同時，這也為波形 (Waveform) 的繪製提供了 PCM 資料來源。

   【維護鐵律】
   - 所有牽涉播放頭時間的操作，請務必先釐清目前變數是「專案全局時間軸」還是
     「該片段的影片來源時間」。這兩者的轉換請統一呼叫 sequence 模組的方法，
     千萬不要在此檔案內手刻算式。
============================================================================== */
let _extTrackIdCounter = 0; // Fix #6：全域遞增序號取代 Date.now()+i，避免同毫秒碰撞
import { AudioEngine } from './audio-engine.js';
import { createNativeAudioMeterClient } from './native-audio-meter.js';
import { createPreviewSourceSession, isNetworkPreviewPath } from './preview-source-session.js';
import { projectCanvasSize } from './project-canvas.js';
import { intakeCacheLabel, intakeErrorSummary, MediaIntakeJobs } from './media-intake-jobs.js';
import { MediaAudioRouter, AudioPipeline, allocateIndependentExternalAudioTrack } from './audio-routing-engine.js';
import { destroyScrubber } from './audio-engine.js';
import { State, DESK, snapFps, newVideoTrack, ensureVideoTrackCount, resetVideoTracks, ensureAudioSourceMap, deselect, saveConfig } from './state.js';
import { setStatus, setMediaProcessingStatus, showToast, openModal, closeModal, renderCurrentTimecode } from './ui.js';
import { Seq } from './sequence.js';
import { createAudioEffects } from './audio-effects.js';
import { createMpvSourceTransition } from './mpv-source-transition.js';
import { sourceFrameWindow, sourcePresentationMetadata, clearSourceFrameIndexes } from './decode/source-frame-index.js';
import { audioLimiterSnapshot, audioMotherPath, normalizeAudioLimiterSpec } from '../shared/audio-loudness.cjs';
import { hasDetectedSceneCuts, planSceneCutClipSplits } from './scene-cuts.js';

const _audioEffectDescriptors = source => source.descriptors || State.audioProject?.sourceMaps?.[source.audioSourceId]?.channels || [];
const _defaultNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const _finite = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const _nonNegative = value => Math.max(0, _finite(value));
const _rateOf = value => {
  const rate = _finite(value, 1);
  return rate === 0 ? 1 : rate;
};

/* FPS-SYNC：時間軸 transport 是來源時間、時間軸時間、虛擬時鐘、gap 時鐘與
   靜止影格吸附的唯一 owner；修改前必讀 docs/FPS_時碼一致性.md。 */
export class TimelineTransport {
  constructor({ now = _defaultNow, snap = snapTimeToFrame, toTimeline = value => value, toSource = value => value } = {}) {
    this._now = now;
    this._snap = snap;
    this._toTimeline = toTimeline;
    this._toSource = toSource;
    this.reset();
  }

  reset() {
    this._virtualTime = 0;
    this._virtualStartedAt = null;
    this._gap = false;
    this._gapTime = 0;
    this._gapStartedAt = null;
    this._pausedTime = null;
  }

  get gap() { return this._gap; }
  set gap(value) { this._gap = !!value; }
  get gapTime() { return this._gapTime; }
  set gapTime(value) { this._gapTime = _nonNegative(value); }
  get gapStartedAt() { return this._gapStartedAt; }
  set gapStartedAt(value) { this._gapStartedAt = value == null ? null : _finite(value); }
  get virtualTime() { return this._virtualTime; }
  set virtualTime(value) { this._virtualTime = _nonNegative(value); }
  get virtualStartedAt() { return this._virtualStartedAt; }
  set virtualStartedAt(value) { this._virtualStartedAt = value == null ? null : _finite(value); }
  get pausedTime() { return this._pausedTime; }
  set pausedTime(value) { this._pausedTime = value == null ? null : _nonNegative(value); }

  sourceTime(timelineTime, clip) {
    // FPS-SYNC（I5）：跨時間域只走注入的 sequence 映射，不在呼叫端手刻 offset。
    const t = _nonNegative(timelineTime);
    return _nonNegative(clip ? this._toSource(t, clip) : t);
  }

  _clockTime(anchor, startedAt, playbackRate) {
    if (startedAt == null) return anchor;
    return anchor + (Math.max(0, this._now() - startedAt) / 1000) * _rateOf(playbackRate);
  }

  virtualTimeAt(playbackRate = 1) {
    return this._clockTime(this._virtualTime, this._virtualStartedAt, playbackRate);
  }

  gapTimeAt(playbackRate = 1) {
    return this._clockTime(this._gapTime, this._gapStartedAt, playbackRate);
  }

  timelineTime({ sourceTime = 0, clip = null, virtual = false, playbackRate = 1, useGap = true } = {}) {
    if (useGap && this._gap) return this.gapTimeAt(playbackRate);
    const source = virtual ? this.virtualTimeAt(playbackRate) : _nonNegative(sourceTime);
    return _nonNegative(clip ? this._toTimeline(source, clip) : source);
  }

  displayTime({ playing = false, ...position } = {}) {
    if (!playing && this._pausedTime !== null) return this._pausedTime;
    return this.timelineTime(position);
  }

  seek(time, { duration = 0, fps, dropFrame = false } = {}) {
    // FPS-SYNC（I3）：所有靜止目標都由 snapTimeToFrame() 的唯一格網提交。
    const max = _nonNegative(duration);
    const bounded = max > 0 ? Math.min(_nonNegative(time), max) : _nonNegative(time);
    const snapped = this._snap(bounded, fps, dropFrame);
    this._pausedTime = _nonNegative(snapped);
    return this._pausedTime;
  }

  clearPausedTime() { this._pausedTime = null; }

  startVirtual(time = this.virtualTimeAt(), { playbackRate = 1 } = {}) {
    this._virtualTime = _nonNegative(time);
    this._virtualStartedAt = this._now();
    void playbackRate;
    return this._virtualTime;
  }

  resumeVirtual({ playbackRate = 1 } = {}) {
    return this.startVirtual(this.virtualTimeAt(playbackRate), { playbackRate });
  }

  freezeVirtual({ playbackRate = 1 } = {}) {
    this._virtualTime = this.virtualTimeAt(playbackRate);
    this._virtualStartedAt = null;
    return this._virtualTime;
  }

  seekVirtual(time, { running = this._virtualStartedAt !== null } = {}) {
    this._virtualTime = _nonNegative(time);
    this._virtualStartedAt = running ? this._now() : null;
    return this._virtualTime;
  }

  reanchorVirtual({ playbackRate = 1 } = {}) {
    if (this._virtualStartedAt === null) return this._virtualTime;
    return this.resumeVirtual({ playbackRate });
  }

  reanchorGap({ playbackRate = 1 } = {}) {
    if (!this._gap || this._gapStartedAt === null) return this._gapTime;
    return this.enterGap(this.gapTimeAt(playbackRate), { running: true });
  }

  enterGap(time, { running = false } = {}) {
    this._gap = true;
    this._gapTime = _nonNegative(time);
    this._gapStartedAt = running ? this._now() : null;
    return this._gapTime;
  }

  leaveGap() {
    this._gap = false;
    this._gapStartedAt = null;
  }

  freezeGap({ playbackRate = 1 } = {}) {
    this._gapTime = this.gapTimeAt(playbackRate);
    this._gapStartedAt = null;
    return this._gapTime;
  }

  pause({ sourceTime = 0, clip = null, virtual = false, playbackRate = 1, useGap = true, fps, dropFrame = false } = {}) {
    const paused = this.seek(this.timelineTime({ sourceTime, clip, virtual, playbackRate, useGap }), { fps, dropFrame });
    if (useGap && this._gap) {
      this._gapTime = paused;
      this._gapStartedAt = null;
    }
    if (virtual) {
      this._virtualTime = clip ? this.sourceTime(paused, clip) : paused;
      this._virtualStartedAt = null;
    }
    return paused;
  }

  observeSourceTime(sourceTime, { clip = null, playing = false, fps, dropFrame = false, settleFrames = 4.0 } = {}) {
    // FPS-SYNC（I4/I6）：暫停讀數保留已提交目標，只容忍原生 presenter 的沉降抖動。
    let timeline = this.timelineTime({ sourceTime, clip });
    if (!playing) {
      const frame = 1 / (_finite(fps, 25) || 25);
      if (this._pausedTime !== null && Math.abs(timeline - this._pausedTime) < settleFrames * frame) {
        timeline = this._pausedTime;
      } else {
        timeline = this.seek(timeline, { fps, dropFrame });
      }
    }
    return timeline;
  }
}

import { activateHtml5Transport, getPlayerAdapter } from './media-player-adapter.js';
import { getExactFps, secToEncore, snapTimeToFrame } from './time.js';
import { $, video } from './dom.js';
import { clamp, readFile, b64ToBytes, baseName, escapeHTML } from './util.js';
import { ExternalAudioLibrary, makeAudioSourceId, sourceChannelDescriptors, serializeAsset, assetRange } from './external-audio.js';
import { MediaIntakeSession, maxKnownSourceDuration, probeAudioChannelDescriptors, setMediaElementSource, waitForOwnedMediaMetadata } from './media-intake-engine.js';
import { ResetEpoch, createMediaPresentationSession, SOURCE_ACTIVATION_TIMEOUT_MS } from './media-presentation-core.js';
import { MediaPlaybackRuntime } from './media-playback-runtime.js';
import { clipSourceFingerprint, liveClipForSource, sourceWaveformChunkLength } from './media-intake-engine.js';
import { createSourceWaveformProgress, sourceDisplayPeaks } from './source-waveform-progress.js';
import { createProjectAudioInterpretation } from './project-audio.js';
import { emit, on } from './events.js';
import { Wave, WAVE_DECODE_MAX, canDecodeWaveform } from './waveform-decoder.js';

// An ingest can return a second WAV for a mother source whose complete MIX
// has already been delivered. Only a verified, complete buffer may be reused.
const completedMotherWaves=new WeakMap();



import { fadeAlphaAtTimeline, visualStackPlan } from './image-compositor-engine.js';   // 淡入淡出：預覽與匯出共用同一份規格
import { sourceChannelLabels } from './audio-routing-engine.js'; // 來源聲道展開順序：與主程序 ingest 同一份約定

import { loadDesktopMedia, _expandChannels, _loadViaMpv, loadVideoFile, canPlayNatively, webAudioCapabilityNotice, FFMPEG_MAX_BYTES, WEB_LARGE_NATIVE_AUDIO_NOTICE, WEB_LARGE_UNSUPPORTED_MEDIA_NOTICE } from './media-loader.js';
export { probeAudioChannelDescriptors } from './media-intake-engine.js';
export { detectFpsWeb } from './media-loader.js';

/* 專案音訊路由使用的持久來源 ID。audioSrc 仍保留給既有播放同步（video / clip:<id>），
   但它會隨本次載入的 clip id 改變，因此不能拿來儲存聲道配線。 */
/* id 產生與聲道座標的正規化與外部音訊素材共用，實作在 external-audio.js。 */
function audioSourceIdForClip(c){
  if(!c) return null;
  if(!c.audioSourceId) c.audioSourceId=makeAudioSourceId();
  return c.audioSourceId;
}
// A longer freshly probed source is runtime evidence, not permission to
// rewrite a saved placement's authored duration on project open.
function preserveRestoredSourceDuration(clip,saved,actualDuration){
  const savedDuration=Number(saved?.dur), actual=Number(actualDuration), end=Number(saved?.out);
  if(Number.isFinite(savedDuration)&&savedDuration>0&&Number.isFinite(actual)&&actual>=savedDuration
    &&(!Number.isFinite(end)||end<=savedDuration)) clip.dur=savedDuration;
  Seq.observeSourceDuration(clip,actual);
}
/* 圖片原始像素尺寸（v4.7）。互動框要貼合 contain 之後的圖片本體，沒有這組數字
   就只能退回「整個畫框」＝把手離素材老遠、下緣還會被播放列蓋住。
   還原專案時 geo 已帶著存檔值，直接沿用不必再解一次。 */
export function probeImageSize(url, geo = null){
  const gw = Number(geo?.natW), gh = Number(geo?.natH);
  if(gw > 0 && gh > 0) return Promise.resolve({ w:gw, h:gh });
  return new Promise(res => {
    let done = false;
    const finish = (w, h) => { if(done) return; done = true; res({ w: w || 0, h: h || 0 }); };
    const im = new Image();
    im.onload = () => finish(im.naturalWidth, im.naturalHeight);
    im.onerror = () => finish(0, 0);      // 讀不到不擋匯入：app.js 之後還會再補量一次
    setTimeout(() => finish(im.naturalWidth, im.naturalHeight), 4000);
    im.src = url;
  });
}

/* 圖片預設落在哪一條視訊軌（v4.7）。
   舊行為是「每匯入一張就 State.videoTracks.length ＝永遠開新軌」，而視訊軌只增不減，
   匯入十張圖就多十條軌。改成：由上往下找一條「只放圖片、且此時段沒有東西」的軌重用，
   真的都被占用才開新軌。
   ── 不可與影片段共軌：匯出是每軌各自 concat 成一條時間軸，同軌重疊會讓 cursor 倒退。 */
function pickImageTrack(c){
  const start = c.offset, end = c.offset + Math.max(0.001, (c.out ?? 0) - (c.in ?? 0));
  for(let v = State.videoTracks.length - 1; v >= 0; v--){
    const on = State.clips.filter(x => x !== c && (x.vtrack || 0) === v);
    if(on.some(x => x.type !== 'image')) continue;                       // 有影片段 → 跳過
    const busy = on.some(x => x.offset < end - 1e-4 && Seq.clipEnd(x) > start + 1e-4);
    if(!busy) return v;
  }
  return State.videoTracks.length;
}

/* ===== 3. 媒體引擎 ==================================================== */
const Media = {
  _effectOriginalTracks: new Map(),
  _effectOriginalPeaks: new Map(),
  get audioEffects(){
    if(!this._audioEffects){
      this._audioEffects=createAudioEffects({
        sources:()=>[...State.clips.filter(c=>c.type!=='image'),...this.externalAudioSources],
        process:(source,spec,work)=>this._processAudioEffect(source,spec,work),
        fingerprintSource:typeof DESK?.audioSourceFingerprint==='function'
          ? path=>DESK.audioSourceFingerprint(path) : undefined,
        sourceLayout:source=>JSON.stringify(_audioEffectDescriptors(source).map(({sourceStream,sourceChannel})=>[sourceStream,sourceChannel])),
        discardResult:async result=>{
          const streams=result?.streams||[];
          const paths=new Set(streams.filter(s=>!s.cacheKey).map(stream=>stream.outputPath).filter(Boolean));
          if(result?.outputPath&&!streams.length)paths.add(result.outputPath);
          await Promise.allSettled(streams.filter(s=>s.leaseId).map(s=>DESK.releaseAudioEffect(s.leaseId)));
          await Promise.allSettled([...paths].map(path=>Promise.resolve().then(()=>DESK?.cleanupAudio?.(path))));
        },
        prepare:(source,result,owns,progress)=>this._prepareAudioEffect(source,result,owns,progress),
        install:(source,prepared,spec)=>this._installAudioEffect(source,prepared,spec),
        isInstalled:source=>{
          const tracks=this.tracks.filter(t=>t.audioSourceId===source.audioSourceId);
          return tracks.length>0&&tracks.every(t=>t._audioEffect===true);
        },
        changed:({committed=false,...status})=>{
          if(committed){
            const live=this.externalAudio.serialize().filter(Boolean);
            const ids=new Set(live.map(s=>s.audioSourceId));
            State.externalAudioState=[...live,...(State.externalAudioState||[]).filter(s=>!ids.has(s.audioSourceId))];
            emit('media:timeline');
          }
          emit('media:audioEffectStatus',status);
        },
        record:label=>emit('history:record',label),
        failed:error=>showToast('音訊平衡失敗：'+(error.message||String(error)),'error'),
      });
    }
    return this._audioEffects;
  },
  async _processAudioEffect(source,spec,{id,signal,progress,owns=()=>true}){
    const path=audioMotherPath(source);
    const outputs=[];
    let activeRequest=null;
    let unsubscribe;
    const check=()=>{ if(signal.aborted||!owns()) throw new DOMException('工作已取消','AbortError'); };
    const fingerprint=typeof DESK.audioSourceFingerprint==='function' ? DESK.audioSourceFingerprint.bind(DESK) : null;
    const streamEvidence=fingerprint&&DESK.audioNormalizationSourceEvidence===true;
    const sourceChanged=cause=>Object.assign(new Error('母素材在音訊處理期間變更或無法核對',{cause}),{code:'AUDIO_SOURCE_CHANGED'});
    const capture=async()=>{
      check();
      let value;
      try{ value=await fingerprint(path); }catch(error){ check(); throw sourceChanged(error); }
      check();
      if(typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value)) throw sourceChanged();
      return value;
    };
    let sourceFingerprint;
    const verify=async()=>{ if(fingerprint && await capture()!==sourceFingerprint) throw sourceChanged(); };
    const cancel=()=>{ if(activeRequest) Promise.resolve(DESK.cancelAudioNormalization?.(activeRequest)).catch(()=>{}); };
    signal.addEventListener('abort',cancel,{once:true});
    try{
      check();
      if(fingerprint) sourceFingerprint=await capture();
      // 配線可能仍在背景補齊，也可能保留過往素材的座標；實體聲道以本次 probe 為準。
      const info=await DESK.probe(path);
      check();
      await verify();
      const physical=probeAudioChannelDescriptors(info.audio);
      const streamsInOrder=[...new Set([..._audioEffectDescriptors(source).map(d=>d.sourceStream),...physical.map(d=>d.sourceStream)])];
      const descriptors=streamsInOrder.flatMap(stream=>physical.filter(d=>d.sourceStream===stream));
      if(!descriptors.length) throw new Error('母素材沒有可處理的音訊聲道');
      const streams=[...new Set(descriptors.map(d=>d.sourceStream))];
      if(!streams.length) streams.push(0);
      if(streams.length>1 && !fingerprint) throw sourceChanged();
      unsubscribe=DESK.onAudioNormalizeProgress?.(data=>{
        if(data.requestId!==activeRequest||signal.aborted) return;
        const phase = data.stage==='cached' ? '讀取音訊平衡快取' : data.stage==='pass1' ? '分析響度'
          : data.stage==='silence' ? '保留無聲段落' : '處理音訊';
        progress({label:`${phase}（串流 ${outputs.length+1}/${streams.length}）`,
          pct:90*(outputs.length+Math.min(100,Math.max(0,Number(data.pct)||0))/100)/streams.length});
      });
      const reports={};
      for(const sourceStream of streams){
        check();
        if(!streamEvidence)await verify();
        check();
        activeRequest=`${id}-${sourceStream}`;
        progress({label:`檢查音訊平衡快取（串流 ${outputs.length+1}/${streams.length}）`,pct:90*outputs.length/streams.length});
        const result=await DESK.normalizeAudio(path,{
          maximumAmplitude:spec.max,targetLoudness:spec.min,inputBoost:spec.inputBoost,
          lookAheadTime:spec.lookAhead,releaseTime:spec.release,isTruePeak:spec.isTruePeak,
          linkChannels:spec.linkChannels,sourceStream,
        },source.dur||source.duration||0,activeRequest);
        if(!result?.outputPath) throw new Error('沒有傳回音訊檔案');
        outputs.push({...result,sourceStream,descriptors:descriptors.filter(d=>d.sourceStream===sourceStream)});
        check();
        if(streamEvidence){
          if(result.sourceFingerprint!==sourceFingerprint)throw sourceChanged();
        }else await verify();
        check();
        if(result.report) reports[sourceStream]=result.report;
      }
      if(streamEvidence)await verify();
      return {streams:outputs,outputPath:outputs[0].outputPath,spec:normalizeAudioLimiterSpec({...spec,reports}),
        ...(outputs.every(s=>s.cacheKey)?{persistent:true}:{}),
        ...(sourceFingerprint ? {sourceFingerprint} : {})};
    }catch(error){
      await Promise.allSettled(outputs.map(output=>Promise.resolve().then(()=>output.cacheKey
        ?output.leaseId&&DESK.releaseAudioEffect?.(output.leaseId):DESK.cleanupAudio?.(output.outputPath))));
      throw error;
    }finally{ unsubscribe?.(); signal.removeEventListener('abort',cancel); }
  },
  async _prepareAudioEffect(source,result,owns,progress=()=>{}){
    if(!result) return null;
    this.ensureCtx();
    const prepared={streams:[],peaks:null,outputPath:result.outputPath};
    const generatedWaves=new Set();
    prepared.dispose=()=>{
      for(const s of prepared.streams){ try{s.node?.disconnect();s.el.pause();s.el.src='';}catch(_){} }
      // 尚未安裝的波形屬於本次準備；normalized output 可能由效果快取共用。
      for(const path of generatedWaves) try{ Promise.resolve(DESK.cleanupAudio(path)).catch(()=>{}); }catch(_){}
      generatedWaves.clear();
    };
    try{
      for(const stream of result.streams){
        progress({pct:90+3*prepared.streams.length/result.streams.length,label:'載入平衡後的預聽音訊'});
        const url=await DESK.fileURL(stream.outputPath);
        if(!owns()){ prepared.dispose(); return null; }
        const el=new Audio(); setMediaElementSource(el,url); el.preload='auto';
        const entry={...stream,el}; prepared.streams.push(entry);
        const ready=await waitForOwnedMediaMetadata(el,{owns,timeoutMs:10000});
        if(!owns()){ prepared.dispose(); return null; }
        if(ready!=='ready') throw new Error('無法載入處理後音訊');
        entry.node=AudioEngine.createMediaElementSource(el);
      }
      // 波形只需低取樣率預覽，不能把數小時的高取樣率 PCM 整份載入 renderer。
      const duration=source.dur||source.duration||0,wavePaths=[];
      for(const stream of prepared.streams){
        progress({pct:93+4*wavePaths.length/prepared.streams.length,label:stream.wavePath?'讀取平衡後的波形':'產生平衡後的波形'});
        stream.wavePath=stream.wavePath||(DESK.waveAudio?await DESK.waveAudio(stream.outputPath,duration):stream.outputPath);
        if(!stream.cacheKey && stream.wavePath && stream.wavePath!==stream.outputPath) generatedWaves.add(stream.wavePath);
        wavePaths.push(stream.wavePath);
        if(!owns()){ prepared.dispose(); return null; }
      }
      progress({pct:97,label:'載入平衡後的波形'});
      const effectPeaksCache=result.persistent&&DESK.audioEffectPeaks?{path:audioMotherPath(source),resolution:Wave.resolution,
        streams:prepared.streams.map(({sourceStream,cacheKey})=>({sourceStream,cacheKey}))}:null;
      let cached=null;
      if(effectPeaksCache)try{cached=(await DESK.audioEffectPeaks(effectPeaksCache))?.peaks;}catch{/* recover from valid preview PCM */}
      if(!owns()){prepared.dispose();return null;}
      const waveform=cached?.length?{path:{paths:Object.freeze([...wavePaths]),duration},peaks:cached}
        :await Wave.preparePcmMix(wavePaths,{duration,owns,onProgress:fraction=>progress({pct:97+2*fraction,label:'載入平衡後的波形'})});
      if(effectPeaksCache&&!cached?.length&&waveform?.peaks&&owns()){
        try{await DESK.audioEffectPeaks({...effectPeaksCache,peaks:waveform.peaks});}catch(error){console.warn('保存平衡波形失敗',error);}
      }
      if(!owns()){ prepared.dispose(); return null; }
      prepared.waveformPath=waveform?.path?Object.freeze({...waveform.path,effectPeaksCache,
        sourceStreams:Object.freeze(prepared.streams.map(stream=>stream.sourceStream)),
      }):null;
      prepared.peaks=waveform?.peaks;
      return prepared;
    }catch(error){ prepared.dispose(); throw error; }
  },
  _installAudioEffect(source,prepared,spec){
    const key=source.audioSourceId;
    const current=this.tracks.filter(t=>t.audioSourceId===key);
    const original=current.filter(t=>!t._audioEffect);
    if(original.length){
      const byChannel=new Map((this._effectOriginalTracks.get(key)||[]).map(t=>[`${t.sourceStream}:${t.sourceChannel}`,t]));
      for(const track of original) byChannel.set(`${track.sourceStream}:${track.sourceChannel}`,track);
      this._effectOriginalTracks.set(key,[...byChannel.values()]);
    }
    if(!this._effectOriginalPeaks.has(key)) this._effectOriginalPeaks.set(key,source.peaks||((source.primary||source.audioSrc==='video')?Wave.peaks:null));
    const controls=new Map(current.map(t=>[`${t.sourceStream}:${t.sourceChannel}`,t]));
    const sourceName=source.audioSrc||source.source||(source.primary?'video':`clip:${source.id}`);
    const replacement=prepared ? prepared.streams.flatMap(stream=>{
      const descriptors=stream.descriptors.length?stream.descriptors:[{sourceStream:stream.sourceStream,sourceChannel:0}];
      const count=Math.max(...descriptors.map(d=>d.sourceChannel))+1;
      const all=Array.from({length:count},(_,i)=>({sourceStream:stream.sourceStream,sourceChannel:i}));
      return this._splitToChannelTracks(stream.node,sourceName,stream.el,count,source,all).map(t=>({...t,file:stream.outputPath,_audioEffect:true}));
    }):(this._effectOriginalTracks.get(key)||original);
    for(const track of current){
      try{track.el?.pause();if(track.gain?.gain) track.gain.gain.value=0;}catch(_){}
      // Retained originals may return when the effect is removed, but their
      // detached scrub voices must stop as soon as this source is replaced.
      destroyScrubber(track.el);
      if(track._audioEffect){ this._disposeMediaElement(track.el); try{track.gain?.disconnect();}catch(_){} }
    }
    for(const track of replacement){
      const old=controls.get(`${track.sourceStream}:${track.sourceChannel}`);
      if(old) for(const field of ['volume','muted','solo','_srcHidden']) track[field]=old[field];
    }
    this.tracks=this.tracks.filter(t=>t.audioSourceId!==key).concat(replacement);
    const peaks=prepared?.peaks||this._effectOriginalPeaks.get(key)||null;
    const waveformChannels=prepared?replacement.map(track=>({sourceStream:track.sourceStream,sourceChannel:track.sourceChannel,
      label:track.name,file:prepared.streams.find(stream=>stream.sourceStream===track.sourceStream)?.wavePath,
      ...(prepared.waveformPath?.effectPeaksCache?{effectPeaksCache:{...prepared.waveformPath.effectPeaksCache,
        channel:{sourceStream:track.sourceStream,sourceChannel:track.sourceChannel}}}:{}),
      pcmChannel:track.sourceChannel})):null;
    for(const target of this.audioEffects.targets(source)){
      target.peaks=peaks;
      Wave.forgetSourceWaveforms(target);
      if(peaks) Wave.setSourceMixPeaks(target,peaks,{mixPath:prepared?.waveformPath||audioMotherPath(target),channels:waveformChannels||target.descriptors});
    }
    if(source.primary||source.audioSrc==='video') Wave.peaks=peaks;
    if(!spec){ this._effectOriginalTracks.delete(key);this._effectOriginalPeaks.delete(key); }
    this.syncMuteState();this.applyGains();
    if(this.playing) this._restartElements();
    notifyAudioTracks();
    const routes=State.audioProject?.sourceMaps?.[key]?.channels;
    if(prepared&&Array.isArray(routes)&&replacement.some(track=>!routes.some(route=>
      route.sourceStream===track.sourceStream&&route.sourceChannel===track.sourceChannel))) {
      showToast('有音訊聲道尚未配線：請儲存並重新開啟專案，待素材載入後檢查「聲道設定」。');
    }
  },
  // Background cache producers own the mother audio, never the currently
  // installed effect. Keep late originals available for Restore without
  // briefly reconnecting them to the audible mix.
  _commitOriginalAudioTracks(source,incoming,{replace=false}={}){
    const key=source.audioSourceId;
    if(incoming.length && this._previewMix?.sourceId===key)this._stopPreviewMix();
    const current=this.tracks.filter(track=>track.audioSourceId===key);
    const effected=current.some(track=>track._audioEffect);
    const controls=new Map(current.map(track=>[`${track.sourceStream}:${track.sourceChannel}`,track]));
    for(const track of incoming){
      const old=controls.get(`${track.sourceStream}:${track.sourceChannel}`);
      if(old) for(const field of ['volume','muted','solo','_srcHidden']) track[field]=old[field];
    }
    if(effected){
      const previous=this._effectOriginalTracks.get(key)||[];
      const retained=new Map((replace?[]:previous).map(track=>[`${track.sourceStream}:${track.sourceChannel}`,track]));
      for(const track of incoming){
        try{track.el?.pause();if(track.gain?.gain) track.gain.gain.value=0;}catch(_){}
        retained.set(`${track.sourceStream}:${track.sourceChannel}`,track);
      }
      const originals=[...retained.values()];
      this._effectOriginalTracks.set(key,originals);
      const elements=new Set(originals.map(track=>track.el));
      for(const track of previous){
        if(originals.includes(track)) continue;
        try{track.gain?.disconnect();}catch(_){}
        if(!elements.has(track.el)) this._disposeMediaElement(track.el);
      }
      return;
    }
    if(replace){
      this.tracks=this.tracks.filter(track=>track.audioSourceId!==key);
      for(const track of current){try{track.gain?.disconnect();}catch(_){} }
      for(const element of new Set(current.map(track=>track.el).filter(Boolean))) this._disposeMediaElement(element);
    }
    this.tracks.push(...incoming);
  },
  _commitOriginalWave(source,wave,details){
    const buffer=wave&&(Array.isArray(wave)||typeof wave.getChannelData==='function');
    if(wave instanceof Float32Array&&details?.sourceKey)completedMotherWaves.set(wave,details.sourceKey);
    if(this.tracks.some(track=>track.audioSourceId===source.audioSourceId&&track._audioEffect)){
      this._effectOriginalPeaks.set(source.audioSourceId,buffer?Wave.calcPeaks(wave,-1):wave);
      return;
    }
    // AudioBuffer 的逐聲道波形仍交 Wave 計算；安裝次序只由這個 owner 判定。
    if(buffer) source.peaks=Wave.setSourceBuffer(source,wave,details);
    else{ source.peaks=wave; Wave.setSourceMixPeaks(source,wave,details); }
  },
  async _reuseOriginalWave(source,{wave,channels,sourceKey},owns){
    const peaks=this._effectOriginalPeaks.get(source.audioSourceId)||Wave.getSourceMixPeaks(source);
    const expected=completedMotherWaves.get(peaks);
    if(!expected||!owns())return false;
    let observed=sourceKey;
    if(!observed&&DESK?.mediaSourceKey){
      try{observed=await DESK.mediaSourceKey(audioMotherPath(source));}catch{return false;}
    }
    if(!owns()||observed!==expected)return false;
    const live=this._liveClipForSource(source);
    if(!live||(this._effectOriginalPeaks.get(source.audioSourceId)||Wave.getSourceMixPeaks(live))!==peaks)return false;
    this._commitOriginalWave(live,peaks,{mixPath:wave,channels,sourceKey:expected});
    emit('media:waveform',{controls:true});
    return true;
  },
  async _loadOriginalWave(source,{wave,channels,sourceKey},owns,{decodeFallback=false,temporary=false,sourceWaveform=false,duration=sourceWaveform?source.dur:0,transform=null}={}){
    if(!wave||!owns()) return false;
    try{
      if(!sourceWaveform&&!transform&&!temporary&&await this._reuseOriginalWave(source,{wave,channels,sourceKey},owns))return true;
      if(!owns())return false;
      return await MediaIntakeJobs.prepareWaveform(async({report,owns:ownsJob})=>{
        const current=()=>ownsJob()&&owns();
        report({label:'讀取波形',pct:null});
        const url=await DESK.fileURL(wave);
        if(!current()) return false;
        const response=await fetch(url);
        if(!current()) return false;
        const bytes=await response.arrayBuffer();
        if(!current()) return false;
        report({label:'整理波形',pct:null});
        let peaks=await (sourceWaveform?Wave.calcSourceWaveformAsync(bytes,duration,{owns:current})
          :Wave.calcFromWavAsync(bytes,duration,{owns:current}));
        if(!current())return false;
        if(!peaks&&decodeFallback&&!sourceWaveform){
          const buffer=await AudioEngine.decodeAudioData(bytes);
          if(!current()) return false;
          peaks=Wave.calcPeaks(buffer,-1);
        }
        if(!peaks||!current()) return false;
        if(transform) peaks=transform(peaks);
        if(!peaks||!current()) return false;
        const sourceClip=this._liveClipForSource(source);
        if(!sourceClip) return false;
        // 獨立母素材波形的暫存檔由 caller 釋放；已讀 peaks 可繼續使用，不能留下失效路徑。
        this._commitOriginalWave(sourceClip,peaks,{mixPath:temporary?null:wave,channels,sourceKey});
        report({label:'波形已就緒',pct:100});
        emit('media:waveform',{controls:true});
        return true;
      });
    }catch(error){
      if(owns()&&error?.name!=='AbortError') console.warn('原音波形讀取失敗:',error);
      return false;
    }
  },
  _sourceWavePreparations:new Map(),
  _registerIntakeRecovery(path,retry,owns=()=>true){
    if(typeof DESK?.mediaSourceKey!=='function')return {fail(){},complete(){},confirmSource:()=>false};
    const operation=this._assetOperation(null,{kind:'intake-recovery',path});
    const current=()=>this._ownsAssetOperation(operation)&&owns();
    // Capture source evidence while the original work still owns the source.
    // A retry must not silently attach a replacement file to existing clips.
    const evidence=Promise.resolve().then(()=>current()?DESK.mediaSourceKey(path):null).catch(()=>null);
    const confirmSource=async ownsRequest=>{
      const previous=await evidence;if(!current()||!ownsRequest())return false;
      const next=await DESK.mediaSourceKey(path);if(!current()||!ownsRequest())return false;
      if(!previous||previous!==next)throw new Error('母素材已變更或無法確認，請重新連結素材後再試。');
      return previous;
    };
    const recovery=MediaIntakeJobs.registerRecovery({path,owns:current,retry:async ownsRetry=>{
      if(await confirmSource(ownsRetry))await retry();
    }});
    return {...recovery,confirmSource};
  },
  async _prepareWaveformForIngest(source,path,audio,duration,current,recovery){
    if(!DESK?.prepareSourceWaveform||!audio?.length||!(duration>0)||!Number.isFinite(duration))return true;
    const ready=await this._prepareSourceWaveform(source,path,audio,duration,current);
    if(ready||DESK.sourceWaveformContinuous!==true)return true;
    // A rejected waveform cache can be rebuilt by the normal ingest pass. The
    // movie must still be the file we opened, and cancellation wins the race.
    if(!current()||!await recovery.confirmSource(current))return false;
    return 'rebuild';
  },
  async _finishIngestWave(source,audio,preparation,waveReady,owns,recovery){
    const loaded=await waveReady;
    if(!owns())return false;
    if(preparation==='rebuild'&&!loaded){
      // The ordinary ingest can also reuse an unreadable mix. Read fresh
      // sample-aligned chunks from the same mother, without restarting Proxy.
      const freshSourceKey=await recovery.confirmSource(owns);
      if(!freshSourceKey)return false;
      const repaired=await this._prepareSourceWaveform(source,source.path,audio,source.dur,owns,{freshSourceKey});
      if(!owns())return false;
      if(!repaired){
        recovery.fail(new Error('無法讀取母素材的完整波形，請重試背景處理。'));
        return false;
      }
    }
    recovery.complete();
    return true;
  },
  async _prepareSourceWaveform(source,path,audio,duration,owns=()=>true,{freshSourceKey=null}={}){
    if(!DESK?.prepareSourceWaveform||!audio?.length||!owns()||!Number.isFinite(duration)||duration<=0) return false;
    const live=this._liveClipForSource(source);
    if(!live) return false;
    const key=clipSourceFingerprint(source),previous=this._sourceWavePreparations.get(key);
    const recovery=MediaIntakeJobs.hasRecovery(path)?null:this._registerIntakeRecovery(path,
      ()=>this._prepareSourceWaveform(source,path,audio,duration),()=>clipSourceFingerprint(source)===key&&!!this._liveClipForSource(source));
    if(previous?.owns()) return previous.promise;
    const totalBuckets=Math.ceil(duration*Wave.resolution);
    // 最後一批峰值可早於完成紀錄到達；取消後仍須由 native 確認持久 WAV。
    if(DESK.sourceWaveformContinuous!==true
      &&(live.peaks?.length>=totalBuckets*2||Wave._sourceState(live,false)?.mix.peaks?.length>=totalBuckets*2)) return true;
    const version=this._bgVersion;
    const current=()=>this._bgVersion===version&&owns()&&clipSourceFingerprint(source)===key&&!!this._liveClipForSource(source);
    let initialPeaks=live.peaks||null,initialMix=Wave.getSourceMixPeaks(live);
    let published=null;
    const publishedViews=new Set();
    const discard=()=>{
      if(!current()||!publishedViews.size)return;
      const sourceClip=this._liveClipForSource(source);
      if(publishedViews.has(sourceClip.peaks)) initialPeaks=null;
      // Split clips and History restores can retain any already shown prefix.
      for(const clip of State.clips){
        if(clipSourceFingerprint(clip)===key&&publishedViews.has(clip.peaks))clip.peaks=null;
      }
      const mix=Wave.getSourceMixPeaks(sourceClip);
      if(publishedViews.has(mix)&&Wave.clearSourceMixPeaks(sourceClip,mix))initialMix=null;
      if(publishedViews.has(this._effectOriginalPeaks.get(source.audioSourceId)))this._effectOriginalPeaks.delete(source.audioSourceId);
      published=null;publishedViews.clear();
      emit('media:waveform');
    };
    const ownsWaveform=()=>{
      const clip=this._liveClipForSource(source);
      if(!clip)return false;
      const peaks=clip.peaks||null,mix=Wave.getSourceMixPeaks(clip);
      return (peaks===initialPeaks||publishedViews.has(peaks)) && (mix===initialMix||publishedViews.has(mix));
    };
    const entry={owns:()=>current()&&ownsWaveform(),promise:null};
    this._sourceWavePreparations.set(key,entry);
    entry.promise=(async()=>{
      try{
        return await MediaIntakeJobs.prepareWaveform(async({report,owns:ownsJob})=>{
          const active=()=>entry.owns()&&ownsJob();
          report({label:'優先產生波形',pct:null,overall:true,queued:true});
          if(DESK.sourceWaveformContinuous===true&&!freshSourceKey){
            const progress=createSourceWaveformProgress({duration,resolution:Wave.resolution,owns:active,discard,publish:peaks=>{
              published=peaks;publishedViews.add(peaks);
              this._commitOriginalWave(this._liveClipForSource(source),peaks,{mixPath:null});
              emit('media:waveform');
            }});
            let result;
            try{
              result=await MediaIntakeJobs.prepareSourceWaveform({path,audio,duration,continuous:true,displayPeaks:true},data=>progress.accept(data));
              if(!active())return false;
              progress.verifyResult(result);
              const cached=progress.complete?null:sourceDisplayPeaks(result,duration,Wave.resolution);
              if(cached){published=cached;publishedViews.add(cached);}
              if(progress.complete||cached){
                this._commitOriginalWave(this._liveClipForSource(source),published,{mixPath:result.temporary?null:result.wave,sourceKey:result.sourceKey});
                emit('media:waveform');
              }else{
                const loaded=await this._loadOriginalWave(source,{wave:result.wave,sourceKey:result.sourceKey},active,{
                  temporary:!!result.temporary,duration,sourceWaveform:true,
                  transform:peaks=>{published=peaks;publishedViews.add(peaks);return peaks;},
                });
                if(!loaded)return false;
              }
              report({label:'波形已就緒',pct:100,overall:true,queued:false});
              if(active())recovery?.complete();
              return active();
            }finally{
              if(result?.temporary&&result.wave)try{await DESK.cleanupAudio(result.wave);}catch(_){}
            }
          }
          let completed=0,sourceKey=freshSourceKey,combined=null,ignoreCached=!!freshSourceKey;
          while(completed<duration&&active()){
            let result;
            try{
              const length=sourceWaveformChunkLength(completed,duration);
              result=await MediaIntakeJobs.prepareSourceWaveform({path,audio,duration,start:completed,length,...(ignoreCached?{ignoreCached:true}:{})});
              if(!active()) return false;
              if(!result?.wave||typeof result.sourceKey!=='string'||!result.sourceKey
                ||!Number.isFinite(result.start)||!Number.isFinite(result.duration)||result.duration<=0)
                throw new Error('母素材波形片段資訊不完整');
              if(sourceKey&&sourceKey!==result.sourceKey) throw new Error('母素材在波形準備期間變更');
              sourceKey=result.sourceKey;
              const whole=result.start===0&&result.duration>=duration;
              if(!whole&&(Math.abs(result.start-completed)>1e-6||result.duration>length+1e-6))
                throw new Error('母素材波形片段時間不連續');
              const end=whole?duration:Math.min(duration,result.start+result.duration);
              // 只發布已完成的來源桶；尾端尚未讀取的區域不能被當成靜音或拉伸。
              const loaded=await this._loadOriginalWave(source,{wave:result.wave},active,{
                temporary:!!result.temporary,duration:result.duration,sourceWaveform:true,
                transform:peaks=>{
                  if(whole) published=peaks;
                  else{
                    combined ||= new Float32Array(totalBuckets*2);
                    const first=Math.round(result.start*Wave.resolution)*2;
                    const last=Math.min(totalBuckets,Math.ceil(end*Wave.resolution))*2;
                    combined.set(peaks.subarray(0,last-first),first);
                    published=combined.subarray(0,last);
                  }
                  publishedViews.add(published);
                  return published;
                },
              });
              if(!active()) return false;
              if(!loaded){
                if(result.cached&&!ignoreCached){ignoreCached=true;continue;}
                throw new Error('來源波形無法解碼或內容不足');
              }
              ignoreCached=!!freshSourceKey;
              completed=end;
              report({label:'優先產生波形',pct:completed/duration*100,overall:true,queued:false});
            }finally{
              if(result?.temporary&&result.wave){
                try{ await DESK.cleanupAudio(result.wave); }catch(error){ console.warn('暫存波形清理失敗:',error); }
              }
            }
          }
          return active()&&completed>=duration;
        },{path});
      }catch(error){
        // 來源在段與段之間換檔或失敗時，撤回本次部分結果，不能與下一份來源混合。
        discard();
        if(current()&&error?.name!=='AbortError'){
          console.warn('優先波形準備失敗:',error);
          if(DESK.sourceWaveformContinuous===true&&recovery){
            const message='波形尚未完成：'+(error?.message||String(error));
            if(MediaIntakeJobs.hasRecovery(path))recovery.fail(message);
            else setMediaProcessingStatus(message,'err');
          }
        }
        return false;
      }finally{
        if(this._sourceWavePreparations.get(key)===entry) this._sourceWavePreparations.delete(key);
      }
    })();
    return entry.promise;
  },
  get _playback() { return this._playbackRuntime ||= new MediaPlaybackRuntime(this); },
  invalidateExternalActivity() { this._playback.invalidateExternalActivity(); },
  seqTick() { this._playback.tick(); },
  seqContinueAtEnd() { return this._playback.continueAtEnd(); },

  // AudioContext 與引擎封裝在 AudioEngine 中，這裡不再維護 ctx 等細節。
  master:null,         // master gain
  videoSrcNode:null,   // MediaElementSource (原生單軌)
  tracks:[],           // {id,name,kind:'native'|'buffer',buffer?,gain,muted,solo,volume,srcNode?,offset}
  playing:false,
  usingWebAudio:false, // 是否用 Web Audio 混音（多軌）
  ffmpeg:null, ffmpegLoading:null,
  // ffmpeg.wasm exposes one worker, logger, and virtual filesystem.  Every
  // command using that instance must enter this lane; otherwise an old probe
  // can overwrite a current transcode's in.media or logger mid-run.
  _webFfmpegTail:Promise.resolve(),
  objectURLs:[],
  _objectURLLeases:new Map(),
  // 快照本身只有純資料；WeakMap 不延長被截斷或淘汰的 History 存活時間。
  _externalAudioHistoryFiles:new WeakMap(),
  _pendingExternalAudioFiles:new Map(),
  get mpvMode(){ return getPlayerAdapter().mode === 'mpv'; },
  _mpvTime:0, _mpvDuration:0, _mpvExactSeek:false, _mpvSeekOffset:0, _bgVersion:0,
  _nativeReverse:false,
  _reverseShuttleMuted:false,
  _reverseProxyPath:null,
  _reverseProxySourcePath:null,
  _reverseProxyActive:false,
  _reverseRestorePromise:null,
  _seekIntentVersion:0,
  _seekIntentOwner:null,
  _deferredInitialAudioIngest:null,
  _deferredInitialAudioTimer:null,
  _deferredPrimaryProxy:null,
  _deferredPrimaryProxyPromise:null,
  _presentationSession:null,
  _presenterStart:null,
  _nativeBuffering:null,
  _coreIdleHoldTimer:null,
  _previewSources:null,
  _previewStateKey:null,
  _previewModeVersion:0,
  _previewFailure:false,
  _previewRefreshPending:null,
  _previewCatalog(){
    return this._previewSources ||= createPreviewSourceSession({
      changed:()=>this._publishPreviewState(),
    });
  },
  _previewClip(){
    // A failed native load hides the previous frame. Keep the clip at the
    // playhead available to the two source buttons while it is being retried.
    return this._activeClip()||(this.inGap()&&this.seqOn()?Seq.clipAt(this.displayTime()):null);
  },
  isClipProxyFailed(clip){
    if(!clip) return false;
    const record=this._previewSources?.get(clipSourceFingerprint(clip));
    if(record?.failed) return true;
    const preparation=!record&&clip.path?MediaIntakeJobs.proxyState(clip.path):null;
    return preparation?.state==='failed';
  },
  proxyStatus(){
    const clip=this._previewClip();
    if(!clip||Seq.isStill(clip))return {state:'idle',pct:null};
    if(!DESK)return {state:'unsupported',pct:null};
    const preparation=MediaIntakeJobs.proxyState(clip.path);
    const record=this._previewSources?.get(clipSourceFingerprint(clip));
    if(preparation?.state==='encoding')return preparation;
    if(record?.failed)return {state:'failed',pct:null};
    if(record?.assets.proxy||preparation?.state==='ready')return {state:'ready',pct:null};
    return preparation||{state:'original',pct:null};
  },
  previewState(){
    const clip=this._previewClip(),record=clip?this._previewSources?.get(clipSourceFingerprint(clip)):null;
    const preparation=clip?.path&&!record?MediaIntakeJobs.proxyState(clip.path):null;
    const path=this.mpvMode?this._mpvPath:clip?.path;
    const htmlSource=!this.mpvMode&&clip?.web&&this._sameMediaUrl(clip.web.url,video?.currentSrc||video?.src)?clip.web.previewKind:null;
    const proxy=this.mpvMode?!!path&&path!==clip?.path:htmlSource==='proxy'||htmlSource==='stream';
    const position=this.displayTime();
    let streamPreview=null;
    if(htmlSource==='stream'){
      const ranges=[];
      const buffered=video.buffered;
      for(let i=0;i<(buffered?.length||0);i++){
        const start=Math.max(clip.in,buffered.start(i)),end=Math.min(clip.out,buffered.end(i));
        if(end<=start)continue;
        const a=Seq.toTimeline(start,clip),b=Seq.toTimeline(end,clip);
        ranges.push([Math.min(a,b),Math.max(a,b)]);
      }
      streamPreview={ranges,duration:State.duration,frame:1/getExactFps(State.fps||25)};
    }
    // The hidden mpv carrier can use the mother while the visible compositor
    // still uses preview assets. Keep that distinction separate from preference.
    const stack=this.mpvMode&&!this.inGap()&&this.seqOn()
      ?visualStackPlan(Seq.clipsAt(position),State.videoTracks):null;
    const compositePreview=this.mpvMode?!!stack?.videos.length&&(stack.needsComposite||this.webCodecsTakeover()):
      !!clip&&!this.inGap()&&this.webCodecsTakeover();
    const start=this._presenterStart;
    const phase=this._previewFailure?'error':this.presentationPending()||this.mpvSourceTransitionPending()||this._seqSwitching?'seeking':
      this._nativeBufferingPending()?(this._nativeBuffering.resuming?'audio':'video'):start?(start.phase==='waiting'?'video':'audio'):
      this.playing?'playing':clip?'paused':'idle';
    const htmlSwitchable=this._htmlPreviewSwitchable(clip);
    return {mode:State.previewMode==='original'?'original':'smooth',available:(!!this.mpvMode||htmlSwitchable)&&!!clip?.path&&!Seq.isStill(clip)
        &&!clip.reverse&&!this._nativeReverse&&!this._reverseShuttleMuted,
      sourceKind:proxy?(htmlSource==='stream'&&!this.mpvMode?'stream':'proxy'):'original',
      compositePreview,
      network:isNetworkPreviewPath(path||clip?.path),phase,proxyAvailable:!!record&&!record.failed,
      proxyFailed:!!record?.failed||preparation?.state==='failed',proxyPreparation:preparation?.state||null,
      canRetryProxy:!!record?.failed||!!preparation?.retryId,
      streamPreview,position,sourceTime:this.vTime()};
  },
  _publishPreviewState(){
    const state=this.previewState();
    const {position,sourceTime,...stable}=state;
    const key=JSON.stringify(stable);
    if(key===this._previewStateKey)return;
    this._previewStateKey=key;emit('media:preview-state',state);
  },
  async setPreviewMode(mode){
    if(mode!=='smooth'&&mode!=='original')return false;
    if(this._nativeReverse||this._reverseShuttleMuted||this._previewClip()?.reverse)return false;
    const version=++this._previewModeVersion;
    const ownsTarget=this.capturePlaybackTargetOwnership();
    State.previewMode=mode;void saveConfig();
    this._previewFailure=false;
    const clip=this._previewClip(),target=this.displayTime();
    if(mode==='smooth'&&clip){
      const catalog=this._previewSources;
      const record=catalog?.get(clipSourceFingerprint(clip));
      if(record?.failed&&DESK?.ingest){
        if(!record.repair){
          record.repair=(async()=>{
            const result=await MediaIntakeJobs.ingest({path:clip.path,duration:clip.dur,needsProxy:true,
              audio:[],queue:true,interactive:true,failedProxy:record.assets.proxy});
            if(catalog.get(record.key)!==record||!result?.proxy)return;
            const url=await DESK.fileURL(result.proxy);
            if(catalog.get(record.key)!==record)return;
            getPlayerAdapter().registerSourceClock(url,null);
            const live=this._liveClipForSource(clip);
            if(!live)return;
            this._syncClipProxyUrl(live,url);
            if(this._wcProxyPath===clip.path)this._wcProxyUrl=url;
            if(this._reverseProxySourcePath===clip.path)this._reverseProxyPath=result.proxy;
            this._publishPreviewAssets(live,{...record.assets,proxy:result.proxy,proxyUrl:url},record.owns);
          })().finally(()=>{record.repair=null;});
        }
        await record.repair;
      }else catalog?.setFailed(record,false);
    }
    this._publishPreviewState();
    if(version!==this._previewModeVersion||!ownsTarget())return false;
    const htmlSwitchable=this._htmlPreviewSwitchable(clip);
    if((!this.mpvMode&&!htmlSwitchable)||!clip?.path||Seq.isStill(clip)||clip.reverse)return true;
    if(mode==='smooth'&&!this._previewSources?.get(clipSourceFingerprint(clip))){
      const retryId=MediaIntakeJobs.proxyState(clip.path)?.retryId;
      if(retryId){
        // A failed encode has no proxy to reload. Retry in the background so
        // the original remains usable while the source and its cache are checked.
        void MediaIntakeJobs.retry(retryId);
        if(version!==this._previewModeVersion||!ownsTarget())return false;
      }
    }
    if(this.mpvMode){
      const path=this._clipPreviewPath(clip);
      if(path===this._mpvPath&&!this._seqSwitching&&!this.presentationPending()
        &&getPlayerAdapter().ownsNativeSourcePath?.(path))return true;
    }else{
      const url=this._clipPreviewUrl(clip);
      if(url&&this._sameMediaUrl(url,video.currentSrc||video.src)&&!this._seqSwitching&&!this.presentationPending())return true;
    }
    this.cancelPresentation('preview-mode-changed');
    const pending=this.seek(target,{resumePlayback:this.playing}),seekVersion=this._seekIntentVersion;
    const result=await pending;
    if(version!==this._previewModeVersion||seekVersion!==this._seekIntentVersion)return false;
    const ok=result===true||result?.status==='presented';
    this._previewFailure=!ok&&result?.status!=='cancelled';this._publishPreviewState();
    return ok;
  },
  _refreshCompletedPreview(){
    const pending=this._previewRefreshPending;
    if(!pending)return;
    const active=this._activeClip();
    if(this._previewSources?.get(pending.key)!==pending||!active
      ||clipSourceFingerprint(active)!==pending.key||State.previewMode==='original'){
      this._previewRefreshPending=null;return;
    }
    // A completed asset never cancels the user's in-flight target or interrupts
    // playback. The seek/pause terminal retries this one handoff at the latest position.
    if(this.playing||this.presentationPending()||this._seqSwitching||this._nativeReverse||this._reverseShuttleMuted)return;
    this._previewRefreshPending=null;
    if(this.mpvMode){
      if(this._clipPreviewPath(active)!==this._mpvPath) void this.seek(this.displayTime());
    }else if(this._htmlPreviewSwitchable(active)){
      const url=this._clipPreviewUrl(active);
      if(url&&!this._sameMediaUrl(url,video.currentSrc||video.src)) void this.seek(this.displayTime());
    }
  },
  _publishPreviewAssets(clip,result,owns){
    if(!result?.proxy||!owns())return;
    const key=clipSourceFingerprint(clip),catalog=this._previewCatalog();
    const record=catalog.register(key,{...result,path:clip.path},owns);
    if(!record||!owns()||catalog.get(key)!==record)return;
    if(clipSourceFingerprint(this._activeClip())===key)this._previewRefreshPending=record;
    queueMicrotask(()=>this._refreshCompletedPreview());
  },
  _seqSwitchSettled:null,
  _resolveSeqSwitch:null,
  _intakeSession:new MediaIntakeSession(),
  _activeStreamLeaseId:null,
  _assetEpoch:new ResetEpoch(),
  // Pending project restoration and History can touch the same sequence while
  // filesystem work is still in flight. This monotonic generation makes that
  // ownership boundary explicit without tying source work to one clip object.
  _sequenceEditVersion:0,
  _externalRestoreVersion:0,
  _pendingExternalAudioRestore:new Map(),
  _externalAssetEditVersions:new WeakMap(),
  _assetOperation(operation, identity=null, upstreamOwns=null){
    return operation || this._assetEpoch.capture(identity,upstreamOwns);
  },
  _ownsAssetOperation(operation){ return this._assetEpoch.owns(operation); },
  captureMediaOwnership(){
    const operation=this._assetOperation(null,'source-metadata');
    return ()=>this._ownsAssetOperation(operation);
  },
  _liveClipForSource(sourceClip){ return liveClipForSource(State.clips,sourceClip); },
  _sourceStillReferenced(sourceClip){ return !!this._liveClipForSource(sourceClip); },
  _beginExternalAssetEdit(asset){
    const version=(this._externalAssetEditVersions.get(asset)||0)+1;
    this._externalAssetEditVersions.set(asset,version);
    return Object.freeze({asset,version,restoreVersion:this._externalRestoreVersion});
  },
  _ownsExternalAssetEdit(token){
    return !!token&&this._externalRestoreVersion===token.restoreVersion&&
      this._externalAssetEditVersions.get(token.asset)===token.version&&
      this.externalAudioSources.includes(token.asset)&&!token.asset.locked;
  },
  _invalidateExternalAssetEdit(asset){
    if(asset) this._externalAssetEditVersions.set(asset,(this._externalAssetEditVersions.get(asset)||0)+1);
  },
  _releaseObjectURL(url){
    if(!url) return;
    this.objectURLs=this.objectURLs.filter(item=>item!==url);
    const lease=this._objectURLLeases.get(url);
    if(lease){ lease.pending=true; return; }
    try{ URL.revokeObjectURL(url); }catch(error){}
  },
  retainObjectURLs(urls){
    // 只持有本模組建立的 URL；外部 URL 的壽命不由本模組決定。
    const held=[...new Set(urls||[])].filter(url=>this.objectURLs.includes(url));
    for(const url of held){
      const lease=this._objectURLLeases.get(url)||{count:0,pending:false};
      lease.count++;this._objectURLLeases.set(url,lease);
    }
    let released=false;
    return ()=>{
      if(released)return;
      released=true;
      for(const url of held){
        const lease=this._objectURLLeases.get(url);
        if(!lease||--lease.count>0)continue;
        this._objectURLLeases.delete(url);
        if(lease.pending)try{ URL.revokeObjectURL(url); }catch(error){}
      }
    };
  },
  _disposeMediaElement(element){
    getPlayerAdapter().cancelElementSeek?.(element);
    if(!element) return;
    destroyScrubber(element);
    try{ element.pause?.(); }catch(error){}
    try{ element.src=''; element.removeAttribute?.('src'); element.load?.(); }catch(error){}
  },
  activeSource:null, // null=全部混音；'video'=影片原音；'ext-xxx'=外部檔案
  pendingChannels:[], // 背景抽取音軌時的「準備中」聲道（讓混音器立即顯示推桿，逐一就緒）
  audioPanelNotice:null, // 網頁版能力限制的持續提示；renderAudioTracks 不得用 bus 數覆蓋
  _audioExtraction:null,
  _audioProbeVersion:0,
  audioPanelState(){ return {notice:this.audioPanelNotice,extraction:this._audioExtraction}; },
  // 外部音檔不是影片 clip，但仍是可路由／可輸出的專案音源。
  // 每筆都提供 clip 相容的 id/name/audioSourceId/audioSrc/offset/in/out，供路由 UI
  // 或匯出端以同一套資料模型讀取；真正的播放群組仍用 audioSrc（ext-*）。
  //
  // 素材本身（建立／查詢／移動／修剪／切點／序列化／時間換算）住在
  // external-audio.js —— 那裡不碰 AudioElement 也不重繪，可以直接測。
  // 這裡留下的是「素材變了之後 runtime 要做什麼」：拆 element、重算增益、重畫。
  externalAudio:new ExternalAudioLibrary(),
  get externalAudioSources(){ return this.externalAudio.assets; },
  getExternalAudioSource(id){ return this.externalAudio.find(id); },
  set externalAudioSources(list){ this.externalAudio.assets=Array.isArray(list)?list:[]; },
  _setActiveStreamLease(streamLeaseId){
    const next=typeof streamLeaseId==='string'&&streamLeaseId?streamLeaseId:null;
    const previous=this._activeStreamLeaseId;
    this._activeStreamLeaseId=next;
    if(previous&&previous!==next&&DESK?.releaseStream){
      Promise.resolve(DESK.releaseStream(previous)).catch(()=>{});
    }
  },
   /* 由 ffprobe 的 audio[] 推算出每個聲道的標籤。展開順序**必須**與 media-intake-runtime.js ingest
      一致（它依同一順序抽出 ch_01.m4a、ch_02.m4a…），規則在 shared/channel-layout.cjs，
     由 tests/channelLayoutContract.test.js 鎖住兩邊不漂掉。 */
  /* 將 ffprobe / ingest 的實體聲道資料登錄到可儲存的 project audio model。
     `sourceStream` / `sourceChannel` 一律採 0-based；UI 才加 1 顯示。 */
  /* registerAudioRouting moved to AudioPipeline */
  /* sourceDescriptorFor moved to AudioPipeline */
  bindTrackRouting(track, clip, channel, index=0){
    if(!track) return track;
    Object.assign(track,AudioPipeline.sourceDescriptorFor(clip,channel,index));
    track._clipFingerprint = clip ? clipSourceFingerprint(clip) : null;
    if(clip && clip.muted) track.muted = true;
    return track;
  },
  /* 外部音檔的持久（本次專案工作階段）來源描述。audioSrc 是播放群組鍵，
     audioSourceId 則永遠不依檔名或 runtime track id 推導，避免同名檔彼此覆蓋路由。 */
  createExternalAudioSource(details={}){
    const hadExistingSourceMap=Boolean(details.audioSourceId && State.audioProject?.sourceMaps?.[details.audioSourceId]);
    const asset=this.externalAudio.add(details);
    const fallbackCount=Math.max(0,Math.floor(Number(details.fallbackCount)||0));
    // Inherit before sourceRegistered publishes the new asset to routing editors.
    // The intent is runtime-only; the asset's serialized map holds the result.
    AudioPipeline.registerSource(asset,asset.descriptors,fallbackCount,{copyFromSourceId:details._routingSourceId,streams:details.probedStreams});
    if(details.independentImport && !details._restore && !details._routingSourceId && !hadExistingSourceMap){
      allocateIndependentExternalAudioTrack(State.audioProject, asset.audioSourceId, { sourceName: asset.name });
    }
    this.recomputeTimelineDuration();
    return asset;
  },
  /* 對 State / History 暴露的只會是純資料，絕不帶 File、AudioElement 或波形。 */
  _serializableExternalAudioSource(asset){ return serializeAsset(asset); },
  _syncExternalAudioState(){
    const live=this.externalAudio.serialize().filter(Boolean);
    const liveIds=new Set(live.map(source=>source.audioSourceId));
    // 一筆來源先載妥不代表整份 History 快照已還原；失敗或離線的來源
    // 也仍是專案內容。只有成功交接、明確刪除或換快照才撤回這份資料。
    State.externalAudioState=[...live,...[...this._pendingExternalAudioRestore.values()]
      .filter(source=>!liveIds.has(source.audioSourceId))];
    State.externalAudioEnd=State.externalAudioState.reduce((end,source)=>{
      const range=assetRange(source);
      return Math.max(end,range.offset+range.length);
    },0);
    return State.externalAudioEnd;
  },
  /* project.js 保存 State.externalAudioState 的純資料，讀檔後由此入口還原外音。
     目前僅桌面版可依原始 path 重建實際 audio element / cache。 */
  async restoreExternalAudioSource(serialized, operation=null, upstreamOwns=null){
    if(!serialized||typeof serialized!=='object'||!serialized.path) return null;
    if(!DESK) return null;
    const assetOperation=this._assetOperation(operation,{kind:'project-external-audio',path:serialized.path},upstreamOwns);
    return this.addAudioFileDesktop(serialized.path,{...serialized,_restore:true},assetOperation);
  },
  /* 純快照與 File 分開持有；被截斷的快照可釋放 File，不留下全工作區來源索引。 */
  captureExternalAudioHistorySnapshot(snapshot){
    if(!snapshot||typeof snapshot!=='object') return;
    const files=new Map();
    for(const source of snapshot.externalAudioState||[]){
      const file=this.externalAudio.byAudioSourceId(source.audioSourceId)?._file
        ||this._pendingExternalAudioFiles.get(source.audioSourceId);
      if(file) files.set(source.audioSourceId,file);
    }
    if(files.size) this._externalAudioHistoryFiles.set(snapshot,files);
  },
  /* 還原先重用 runtime asset，再依同一快照持有的 File 或桌面 path 非同步重建。
     不紀錄新的 history，避免 Ctrl+Z/Redo 產生遞迴項目。 */
  restoreExternalAudioEditState(rawSources,snapshot=null){
    const restoreVersion=++this._externalRestoreVersion;
    const restoreOwns=()=>this._externalRestoreVersion===restoreVersion;
    const assetOperation=this._assetOperation(null,'history-external-audio-restore',restoreOwns);
    const owns=()=>this._ownsAssetOperation(assetOperation);
    // 「誰留下、誰要移除、誰得重建」是資料判斷 → library；
    // 移除要拆 AudioElement、重建要開檔 → 留在這裡。
    const files=snapshot&&this._externalAudioHistoryFiles.get(snapshot);
    const plan=this.externalAudio.planRestore(rawSources,{fileSourceIds:files?.keys()});
    this._pendingExternalAudioFiles=new Map(plan.pending
      .filter(source=>files?.has(source.audioSourceId))
      .map(source=>[source.audioSourceId,files.get(source.audioSourceId)]));
    const keptIds=new Set(plan.kept.map(({source})=>source.audioSourceId));
    this._pendingExternalAudioRestore=new Map(plan.wanted
      .filter(source=>!keptIds.has(source.audioSourceId)).map(source=>[source.audioSourceId,source]));
    for(const asset of plan.removed) this.removeExternalAudio(asset.id,{record:false});
    for(const { asset, source } of plan.kept) this.externalAudio.applyRestored(asset,source);
    // 尚未完成非同步重建前仍保留快照的總長，避免 undo 後時間軸立刻縮短。
    State.externalAudioState=plan.wanted;
    State.externalAudioEnd=plan.timelineEnd;
    Seq.recomputeDuration();
    this.syncMuteState(); if(this.playing) this._restartElements(); notifyAudioTracks(); emit('media:timeline');
    for(const source of plan.pending){
      const file=this._pendingExternalAudioFiles.get(source.audioSourceId);
      if(!file&&!DESK) continue; // File 只由同一工作區的 History 快照持有；桌面可另依原路徑重建。
      const sourceOwns=()=>owns()&&this._pendingExternalAudioRestore.get(source.audioSourceId)===source;
      const sourceOperation=this._assetOperation(null,'history-external-audio-source',sourceOwns);
      const restoring=file?this.addAudioFile(file,{...source,_restore:true},sourceOperation)
        :this.restoreExternalAudioSource({...source,_restore:true},sourceOperation);
      void restoring.then(asset=>{
        if(!sourceOwns()) return;
        if(asset&&this.externalAudioSources.includes(asset)){
          this._pendingExternalAudioRestore.delete(source.audioSourceId);
          this._pendingExternalAudioFiles.delete(source.audioSourceId);
        }
        this.recomputeTimelineDuration(); this.syncMuteState(); notifyAudioTracks(); emit('media:timeline');
      }).catch(error=>console.warn('restore history external audio:',error));
    }
  },
  updateExternalAudioSourceDuration(asset, rawDuration){
    if(!this.externalAudio.updateDuration(asset,rawDuration)) return;
    this.recomputeTimelineDuration();
  },
  /* 外部音訊編輯完成後統一同步總長度、播放位置與 mixer／timeline。 */
  _commitExternalAudioEdit(asset,label=''){
    if(asset) this.externalAudio.normalize(asset);
    this.recomputeTimelineDuration();
    this.syncMuteState();
    this.invalidateExternalActivity();
    if(this.playing) this._restartElements();
    else {
      const t = this.displayTime();
      for(const tr of this.tracks){
        const source = tr.source||'';
        if(tr.kind==='element' && tr.el && source.startsWith('ext-')){
          const off = this.externalAudio.sourceTime(source, t);
          try {
            if(off == null) tr.el.pause();
            else {getPlayerAdapter().seekElement(tr.el,off)?.catch?.(()=>{});}
          } catch(e) {}
        }
      }
    }
    notifyAudioTracks(); emit('media:timeline');
    if(label) emit('history:record',label);
    return asset?this._serializableExternalAudioSource(asset):null;
  },
  /* 時間軸總長必須同時涵蓋影片、外部音訊與已排版字幕。 */
  recomputeTimelineDuration(){
    this._syncExternalAudioState();
    Seq.recomputeDuration();
    return State.duration;
  },
  moveExternalAudio(key, offset){
    const current=this.externalAudio.find(key);
    if(current?.locked){ showToast('音訊軌已鎖定'); return null; }
    this._invalidateExternalAssetEdit(current);
    const asset=this.externalAudio.move(key,offset);
    if(!asset) return null;
    return this._commitExternalAudioEdit(asset,'移動音訊：'+(asset.name||''));
  },
  /* edge 可用 start/left/in 或 end/right/out；timelineTime 一律是時間軸秒數。 */
  trimExternalAudio(key, edge, timelineTime){
    const current=this.externalAudio.find(key);
    if(current?.locked){ showToast('音訊軌已鎖定'); return null; }
    this._invalidateExternalAssetEdit(current);
    const asset=this.externalAudio.trim(key,edge,timelineTime);
    if(!asset) return null;
    return this._commitExternalAudioEdit(asset,'修剪音訊：'+(asset.name||''));
  },
  setExternalAudioHeight(key, height){
    const asset=this.externalAudio.setHeight(key, height);
    if(!asset) return null;
    this._syncExternalAudioState();
    return asset;
  },
  setExternalAudioLocked(key, locked){
    const asset=this.externalAudio.setLocked(key, locked);
    if(!asset) return null;
    const lane=asset.timelineLaneId||asset.audioSourceId;
    for(const item of this.externalAudioSources){
      if((item.timelineLaneId||item.audioSourceId)===lane) this._invalidateExternalAssetEdit(item);
    }
    this._syncExternalAudioState();
    return asset;
  },
  /* 在播放點切開一個外部音訊。
     每個切片都建立獨立 audioSourceId / AudioElement，才能同時被移動、靜音、輸出與播放；
     快取可由 Electron 的 ingest 命中，不共用同一個 element 而造成兩段互相 seek。 */
  async splitExternalAudio(key, timelineTime){
    const current=this.externalAudio.find(key);
    if(current?.locked){ showToast('音訊軌已鎖定'); return null; }
    // 切點與左右兩段的規格是純計算 → library；把右段真的載進來要開檔 → 這裡。
    const plan=this.externalAudio.planSplit(key,timelineTime);
    if(!plan){
      if(this.externalAudio.find(key)) showToast('切點太靠近音訊段落邊界');
      return null;
    }
    const { asset, left, right: cloneDetails }=plan;
    cloneDetails._routingSourceId=asset.audioSourceId;
    const editToken=this._beginExternalAssetEdit(asset);
    const assetOperation=this._assetOperation(null,{kind:'split-external-audio',key},()=>this._ownsExternalAssetEdit(editToken));
    const owns=()=>this._ownsAssetOperation(assetOperation);
    let right=null;
    try{
      if(asset.path&&DESK) right=await this.addAudioFileDesktop(asset.path,cloneDetails,assetOperation);
      else if(asset._file) right=await this.addAudioFile(asset._file,cloneDetails,assetOperation);
      else throw new Error('找不到可重新載入的音訊來源');
    }catch(e){
      console.warn('split external audio:',e);
    }
    if(!owns()){
      if(right&&this.externalAudioSources.includes(right)) this.removeExternalAudio(right.id,{record:false});
      return null;
    }
    if(!right){
      showToast('無法建立右側音訊片段');
      return null;
    }
    // Do not optimistically shorten the left side before the async right-side
    // asset exists.  Otherwise a move/undo during the await records the
    // temporary half-clip in History and cancellation cannot safely restore it.
    Object.assign(asset,left);
    this._commitExternalAudioEdit(right,'切割音訊：'+(asset.name||''));
    return right;
  },
  removeExternalAudio(key,{record=true}={}){
    const asset=this.externalAudio.find(key);
    if(!asset) return false;
    if(record && asset.locked){ showToast('音訊軌已鎖定'); return false; }
    if(record) this._pendingExternalAudioRestore.delete(asset.audioSourceId);
    if(record) this._pendingExternalAudioFiles.delete(asset.audioSourceId);
    this._invalidateExternalAssetEdit(asset);
    const source=asset.audioSrc;
    const oldTracks=this.tracks.filter(track=>track.source===source);
    this.tracks=this.tracks.filter(track=>track.source!==source);
    for(const track of oldTracks){
      this._disposeMediaElement(track.el);
      try{track.gain?.disconnect();}catch(e){}
    }
    this.externalAudio.remove(asset);
    if(asset._objectURL) this._releaseObjectURL(asset._objectURL);
    Wave.forgetSourceWaveforms(asset);
    if(this.activeSource===source) this.activeSource=null;
    deselect('audio', asset.id);
    this._commitExternalAudioEdit(null,record?'刪除音訊：'+(asset.name||''):'' );
    return true;
  },
  toggleExternalAudioEnabled(key, enabled){
    const current=this.externalAudio.find(key);
    this._invalidateExternalAssetEdit(current);
    const asset=this.externalAudio.setEnabled(key,enabled);
    if(!asset) return null;
    return this._commitExternalAudioEdit(asset,(asset.enabled?'開啟音訊：':'靜音音訊：')+(asset.name||''));
  },
  /* 將外部 asset 的 timeline placement 換算成來源秒數；null 表示此時間點不該播放。
     沒有 asset metadata 的舊 ext-* runtime track 保持原本「從 0 秒跟 timeline」行為。 */
  /* 原生直讀的影片平常不需要 ffmpeg 音訊快取；但多聲道路由匯出必須有各聲道檔案。
     因此在背景補抽，不改變原生播放路徑，只把 cache file 掛回既有 L/R runtime track。 */
  async cacheNativeRoutingAudio(clip, path, duration, audio, { needsProxy = false } = {}){
    const hasAudio=(audio||[]).length>0;
    if(!DESK?.ingest || !clip || !path || (!hasAudio && !needsProxy)) return;
    const myVer=this._bgVersion;
    const fingerprint=clipSourceFingerprint(clip),sourceCurrent=()=>clipSourceFingerprint(clip)===fingerprint&&!!this._liveClipForSource(clip);
    const current=()=>this._bgVersion===myVer&&sourceCurrent();
    const recovery=this._registerIntakeRecovery(path,()=>this.cacheNativeRoutingAudio(clip,path,duration,audio,{needsProxy}),sourceCurrent);
    let stagedElements=[],stagedTracks=[];
    try{
      const preparation=hasAudio&&DESK.prepareSourceWaveform?await this._prepareWaveformForIngest(clip,path,audio,duration,current,recovery):true;
      if(!preparation||!current()) return;
      // 與解除影音／外部音檔共用 ingest 佇列，避免同一路徑同時寫入 cache。
      const res=await MediaIntakeJobs.ingest({path,duration,needsProxy,audio,queue:true});
      const liveClip=this._liveClipForSource(clip);
      if(!current() || !liveClip) return;
      let proxyUrl=null;
      if(res?.proxy){
        try{
          proxyUrl=await DESK.fileURL(res.proxy);
          if(!current()) return;
          if(proxyUrl){
            getPlayerAdapter().registerSourceClock(proxyUrl,null);
            this._syncClipProxyUrl(liveClip,proxyUrl);
            this._wcProxyUrl=proxyUrl;
            this._wcProxyPath=path;
            this._reverseProxyPath=res.proxy;
            this._reverseProxySourcePath=path;
          }
        }catch(e){ if(!current()) return; console.warn('native proxy url:',e); }
      }
      const chs=res?.channels||[];
      const descriptors=hasAudio?AudioPipeline.registerSource(liveClip,chs,chs.length):[];
      if(proxyUrl && chs.length){
        // 切換至單聲道混音的 Proxy 影片前，先改由獨立單聲道聲道檔出聲，保留完整立體聲分離。
        const els=await this._intakeSession.materializeAudioElements(chs,{
          owns:current,
          resolveFileURL:file=>DESK.fileURL(file),
          createAudio:()=>new Audio(),
        });
        if(!els||!current()) return;
        stagedElements=els;
        const incoming=stagedTracks;
        for(let i=0;i<chs.length;i++){
          const el=els[i]; if(!el) continue;
          const node=AudioEngine.createMediaElementSource(el);
          const out=AudioEngine.createTrackMonitorOutput(); node.connect(out.gain);
          const sourceClip=this._liveClipForSource(clip);
          if(!sourceClip) return;
          const tr=this.bindTrackRouting({id:'el'+i,name:chs[i].label||('音軌 '+(i+1)),kind:'element',source:'video',el,gain:out.gain,gainL:out.gainL,gainR:out.gainR,muted:!!sourceClip.muted,solo:false,volume:1,file:chs[i].file},sourceClip,descriptors[i],i);
          this.attachMeter(tr,node); incoming.push(tr);
        }
        this._commitOriginalAudioTracks(liveClip,incoming,{replace:true});
        stagedElements=[];stagedTracks=[];
        this.usingWebAudio=true; this.syncMuteState();
        if(this.playing&&!this.playbackTransitionPending()) void this._startPresenterPlayback({pauseBeforePrepare:true,
          started:(sourceTime,timelineTime,prepared)=>this._playback.startFollowers(sourceTime,timelineTime,prepared)});
        notifyAudioTracks();
      } else if(hasAudio) {
        // The original graph may now be retained behind an installed effect.
        // A late mother cache belongs to those originals, never the currently
        // audible processed WAV (also used as the reverse-playback locator).
        const originals=new Set([...this.tracks,...(this._effectOriginalTracks.get(liveClip.audioSourceId)||[])]);
        const cached=descriptors.map((descriptor,index)=>({descriptor,file:chs[index]?.file}));
        const byChannel=new Map(cached.map(entry=>[
          `${entry.descriptor.sourceStream}:${entry.descriptor.sourceChannel}`,entry,
        ]));
        for(const track of originals){
          if(track._audioEffect||(track.source||'video')!=='video'||track.audioSourceId!==liveClip.audioSourceId) continue;
          // Native L/R are fixed browser splitter outputs, initially carrying
          // provisional stream-0 coordinates. Ingest may reveal another stream;
          // preserve their playback channel while adopting its source descriptor.
          const entry=track.kind==='native'&&Number.isInteger(track._nativeChannel)
            ?cached[track._nativeChannel]:byChannel.get(`${track.sourceStream}:${track.sourceChannel}`);
          if(entry?.file){
            track.file=entry.file;
            Object.assign(track,AudioPipeline.sourceDescriptorFor(liveClip,entry.descriptor));
          }
        }
      }
      if(current() && res?.proxy) this._publishPreviewAssets(liveClip,{...res,...(proxyUrl?{proxyUrl}:{})},current);
      if(hasAudio){
        const waveReady=DESK.prepareSourceWaveform&&res?.wave&&this._loadOriginalWave(clip,res,current,{sourceWaveform:preparation==='rebuild'});
        if(!await this._finishIngestWave(clip,audio,preparation,waveReady,current,recovery)||!current())return;
        if(res?.proxy) setMediaProcessingStatus('轉檔 Proxy 與音軌波形已就緒','ok');
        emit('media:waveform',{controls:true});
      }else if(current()){
        recovery.complete();
        if(res?.proxy) setMediaProcessingStatus('Proxy 預覽已就緒','ok');
      }
    }catch(e){
      for(const element of stagedElements) this._disposeMediaElement(element);
      for(const track of stagedTracks){try{track.gain?.disconnect();track.analyser?.disconnect?.();}catch(_){} }
      if(current())recovery.fail(e);
      console.warn('native audio cache:',e);
    }
  },
  /* 外部音檔初次以原檔快速播放；背景 ingest 完成後改用每條單聲道快取。
     如此預覽、來源聲道路由與 export audioPlan 都對到同一組 descriptor/file。 */
  async cacheExternalRoutingAudio(asset, path, duration, audio){
    if(!DESK?.ingest || !asset || !path || !(audio||[]).length) return null;
    const myVer=this._bgVersion;
    const fingerprint=clipSourceFingerprint(asset),sourceCurrent=()=>clipSourceFingerprint(asset)===fingerprint&&this.externalAudioSources.includes(asset);
    const recovery=this._registerIntakeRecovery(path,()=>this.cacheExternalRoutingAudio(asset,path,duration,audio),sourceCurrent);
    try{
      const res=await MediaIntakeJobs.ingest({path,duration,needsProxy:false,audio,queue:true});
      if(this._bgVersion!==myVer || !sourceCurrent()) return null;
      const channels=res?.channels||[];
      const descriptors=AudioPipeline.registerSource(asset,channels,channels.length||(asset.descriptors||[]).length);
      asset.descriptors=descriptors;
      if(channels.length) await this._replaceExternalTracksWithCached(asset,channels,descriptors,myVer);
      if(res?.wave) await this._setExternalWaveFromPath(asset,res.wave,myVer);
      if(this._bgVersion===myVer && sourceCurrent()){
        this.applyGains(); notifyAudioTracks(); emit('media:waveform',{controls:true});
        recovery.complete();
        setMediaProcessingStatus('音軌與波形已就緒','ok');
      }
      return res;
    }catch(e){
      // 不移除快速播放中的原檔音訊；匯出端只會略過尚未有逐聲道快取的路由。
      if(this._bgVersion===myVer && sourceCurrent()){
        recovery.fail(e);
        console.warn('external audio cache:',e);
        setMediaProcessingStatus('匯出聲道準備失敗','err',false,e?.message||String(e));
      }
      return null;
    }
  },
  /* 任何桌面媒體（包含 MXF、ProRes MOV 等）都可由 ffmpeg 轉成 Chromium 可播放的
     單聲道 m4a 快取。這是「解除影音」與重開專案時的保底，不依賴原容器 codec。 */
  async _prepareDesktopAudioCache(path, durationHint=0, infoHint=null){
    if(!DESK?.ingest||!DESK?.probe) throw new Error('桌面版音訊快取工具不可用');
    const intake=MediaIntakeJobs.capture();
    const info=infoHint||await DESK.probe(path);
    const audio=Array.isArray(info?.audio)?info.audio:[];
    if(!audio.length) throw new Error('此影片沒有可解除的音訊');
    const duration=Math.max(0,Number(info?.duration)||0,Number(durationHint)||0);
    const result=await intake.ingest({path,duration,needsProxy:false,audio,queue:true});
    const channels=Array.isArray(result?.channels)?result.channels:[];
    if(!channels.length) throw new Error('無法抽取影片音訊聲道');
    return {info,duration,channels,wave:result?.wave||null};
  },
  /* 由 ffmpeg 已抽取的單聲道檔建立一個獨立時間軸音訊素材。它持有自己的
     AudioElements，因此移動／修剪／切割時不會再影響影片原音的播放位置。 */
  async _addDesktopCachedAudio(path, restoredSource=null, prepared=null, operation=null){
    const assetOperation=this._assetOperation(operation,{kind:'desktop-audio-cache',path});
    const version=this._bgVersion;
    const owns=()=>this._ownsAssetOperation(assetOperation)&&this._bgVersion===version;
    if(!owns()) return null;
    this.ensureCtx();
    const cache=prepared||await this._prepareDesktopAudioCache(path,restoredSource?.duration||0);
    if(!owns()) return null;
    const channels=Array.isArray(cache?.channels)?cache.channels:[];
    if(!channels.length) throw new Error('找不到可播放的音訊快取');
    const duration=Math.max(0,Number(cache?.duration)||0,Number(restoredSource?.duration)||0);
    const descriptors=sourceChannelDescriptors(channels,channels.length);
    let asset=null;
    try{
      if(!owns()) return null;
      asset=this.createExternalAudioSource({
        name:restoredSource?.name||baseName(path),
        path,
        audioSourceId:restoredSource?.audioSourceId,
        _routingSourceId:restoredSource?._routingSourceId,
        timelineLaneId:restoredSource?.timelineLaneId,
        duration,
        offset:restoredSource?.offset ?? ((!restoredSource && (State.clips.length > 0 || this.externalAudioSources.length > 0)) ? snapTimeToFrame(this.displayTime(), State.fps, State.dropFrame) : 0),
        in:restoredSource?.in,
        out:restoredSource?.out,
        speed:restoredSource?.speed,
        reverse:restoredSource?.reverse,
        gain:restoredSource?.gain,
        fadeIn:restoredSource?.fadeIn,
        fadeOut:restoredSource?.fadeOut,
        fadeSourceOffset:restoredSource?.fadeSourceOffset,
        fadeSourceLength:restoredSource?.fadeSourceLength,
        enabled:restoredSource?.enabled,
        locked:restoredSource?.locked,
        height:restoredSource?.height,
        ...audioLimiterSnapshot(restoredSource),
        // 一旦走過此保底路徑，之後切割／專案重開都不要再讀原始影片容器。
        preferCache:true,
        descriptors,
        fallbackCount:channels.length,
        independentImport:!restoredSource,
      });
      this.updateExternalAudioSourceDuration(asset,duration);
      const ready=await this._replaceExternalTracksWithCached(asset,channels,descriptors,version,owns);
      if(!owns()){
        if(asset&&this.externalAudioSources.includes(asset)) this.removeExternalAudio(asset.id,{record:false});
        return null;
      }
      if(!ready) throw new Error('音訊快取已失效或無法載入');
      // 外部素材永遠由自己的 timeline placement 決定是否出聲，不能被目前影片 source
      // 的選擇狀態隱藏。
      for(const track of this.tracks){ if(track.source===asset.audioSrc) track._srcHidden=false; }
      this.usingWebAudio=true;
      this.syncMuteState();
      this.recomputeTimelineDuration();
      if(cache.wave) void this._setExternalWaveFromPath(asset,cache.wave,version);
      notifyAudioTracks(); emit('media:timeline');
      if(this.playing) this._restartElements();
      if(!(restoredSource?._restore)&&!(restoredSource?._internalSplit)) emit('history:record','加入音訊：'+asset.name);
      return asset;
    }catch(error){
      if(asset&&this.externalAudioSources.includes(asset)) this.removeExternalAudio(asset.id,{record:false});
      if(!owns()) return null;
      throw error;
    }
  },
  async _replaceExternalTracksWithCached(asset, channels, descriptors, version, upstreamOwns=()=>true){
    const owns=()=>this._bgVersion===version&&this.externalAudioSources.includes(asset)&&upstreamOwns();
    if(!channels.length || !owns()) return false;
    const els=await this._intakeSession.materializeAudioElements(channels,{
      owns,
      resolveFileURL:file=>DESK.fileURL(file),
      createAudio:()=>new Audio(),
    });
    if(!els||!owns()) return false;
    const source=asset.audioSrc;
    const oldTracks=this.tracks.filter(track=>track.source===source);
    const oldByDescriptor=new Map();
    for(const track of oldTracks){
      const key=track.sourceStream+':'+track.sourceChannel;
      if(!oldByDescriptor.has(key)) oldByDescriptor.set(key,track);
    }
    const fallback=oldTracks[0]||null;
    const hidden=oldTracks.length ? !!oldTracks[0]._srcHidden : (this.activeSource!==null&&this.activeSource!==source);
    const incoming=[];
    for(let i=0;i<channels.length;i++){
      if(!owns()) return false;
      const el=els[i]; if(!el) continue;
      const node=AudioEngine.createMediaElementSource(el);
      const out=AudioEngine.createTrackMonitorOutput(); node.connect(out.gain);
      const descriptor=descriptors[i]||{sourceStream:0,sourceChannel:i};
      const prior=oldByDescriptor.get(descriptor.sourceStream+':'+descriptor.sourceChannel)||fallback;
      const track=this.bindTrackRouting({
        id:'ext'+(_extTrackIdCounter++),
        name:channels[i].label||('音軌 '+(i+1)),
        kind:'element', source, el, gain:out.gain, gainL:out.gainL, gainR:out.gainR,
        muted:prior?!!prior.muted:false,
        solo:prior?!!prior.solo:false,
        volume:prior&&prior.volume!=null?prior.volume:1,
        file:channels[i].file,
        _srcHidden:hidden,
        analyser:null,_mbuf:null,level:0,peak:0,peakT:0
      },asset,descriptor,i);
      this.attachMeter(track,node); incoming.push(track);
    }
    this._commitOriginalAudioTracks(asset,incoming,{replace:true});
    if(this.playing) this._restartElements();
    return true;
  },
  async _setExternalWaveFromPath(asset, wavePath, version){
    const owns=()=>this._bgVersion===version&&this.externalAudioSources.includes(asset);
    if(!wavePath||!DESK?.fileURL||!owns())return;
    try{
      const wavUrl=await DESK.fileURL(wavePath);
      if(!owns())return;
      const buf=await fetch(wavUrl).then(res=>res.arrayBuffer());
      if(!owns())return;
      let pk=await Wave.calcFromWavAsync(buf,0,{owns});
      if(!owns())return;
      if(!pk){
        const ab=await AudioEngine.decodeAudioData(buf);
        if(!owns())return;
        pk=Wave.calcPeaks(ab,-1);
      }
      if(owns()){
        this._commitOriginalWave(asset,pk,{mixPath:wavePath,channels:asset.descriptors});
      }
    }catch(e){ console.warn('external wave cache:',e); }
  },

  /* 把播放狀態接給 AudioEngine（只做一次）。

     transport 需要的東西全部來自這裡，而且整個播放期間都是同一組來源。
     以前是每次呼叫都推一次參數——scrubAudio 收 11 個、startElementSources 收 7 個，
     其中好幾個是回呼。位置或名字寫錯時型別又都對得上，會靜默跑出錯的行為。
     注入一次之後，呼叫端只傳「這一刻要做什麼」。

     每一項都是 getter：Media 的狀態一直在變，存值會拿到 bind 當下的快照。 */
  get _audioRouter() {
    if (!this.__audioRouter) {
      this.__audioRouter = new MediaAudioRouter(this, video, State);
    }
    return this.__audioRouter;
  },

  ensureCtx(){
    return this._audioRouter.ensureCtx();
  },

  /* 使用者可先放置圖片、之後才匯入第一支影片。這時圖片已是有效的時間軸
     內容，不能被「建立主影片」的 reset 當成舊影片序列清掉。 */
  _captureImageOnlyTimeline(){
    const clips=(State.clips||[]).filter(clip=>clip?.type==='image');
    if(!clips.length || clips.length!==(State.clips||[]).length) return null;
    const urls=new Set(clips.map(clip=>clip.web?.url).filter(url=>this.objectURLs.includes(url)));
    return {
      clips:clips.map(clip=>({...clip,web:clip.web?{...clip.web}:null})),
      videoTracks:(State.videoTracks||[]).map(track=>({...track})),
      objectURLs:urls
    };
  },
  _resetForFirstVideo(options={}){
    const replacingVideo=!options.keepVideoTracks&&this.seqOn();
    const preserved=this._captureImageOnlyTimeline();
    const keepObjectURLs=new Set(preserved?.objectURLs instanceof Set ? preserved.objectURLs : []);
    const otherSeqs=(Array.isArray(State.timelineSequences)?State.timelineSequences:[]).filter(seq=>seq&&seq.id!==State.activeSequenceId);
    const addClipUrls=clips=>{
      for(const clip of clips||[]){
        if(clip?.web?.url) keepObjectURLs.add(clip.web.url);
        if(clip?.web?.originalUrl) keepObjectURLs.add(clip.web.originalUrl);
        if(clip?.proxyUrl) keepObjectURLs.add(clip.proxyUrl);
      }
    };
    for(const seq of otherSeqs){
      addClipUrls(seq.snapshot?.clips);
      for(const hEntry of seq.history?.stack||[]) addClipUrls(hEntry?.clips);
    }
    // 首次影片不取代已有的外部音訊；多序列存在其他序列時亦保留 WeakMap 中的外音 File 參照以免跨序列失連。
    const keepExternalAudioHistory=!this.seqOn() || otherSeqs.length>0;
    const keepExternalAudio=!this.seqOn()&&this.externalAudioSources.length>0;
    this.reset({keepObjectURLs:keepObjectURLs.size?keepObjectURLs:undefined,keepExternalAudio,keepExternalAudioHistory, ...options});
    this._preservedImageTimeline=preserved;
    if(replacingVideo) emit('media:primaryReplaced');
    return !!preserved;
  },
  _restorePreservedImageTimeline(){
    const preserved=this._preservedImageTimeline;
    delete this._preservedImageTimeline;
    if(!preserved?.clips?.length) return false;
    const shift=preserved.clips.some(image=>Math.max(0,Math.round(Number(image.vtrack)||0))===0)?1:0;
    if(Array.isArray(preserved.videoTracks)&&preserved.videoTracks.length){
      if(shift){
        const baseTrack=State.videoTracks[0]?{...State.videoTracks[0]}:newVideoTrack('視訊軌 1');
        const shifted=preserved.videoTracks.map((track,idx)=>({
          ...track,
          name:track?.name===`視訊軌 ${idx+1}`?`視訊軌 ${idx+2}`:track?.name,
        }));
        State.videoTracks=[baseTrack,...shifted];
      }else{
        State.videoTracks=preserved.videoTracks.map(track=>({...track}));
      }
    }
    for(const image of preserved.clips){
      const vtrack=Math.max(0,Math.round(Number(image.vtrack)||0))+shift;
      ensureVideoTrackCount(vtrack+1);
      State.clips.push({...image,type:'image',primary:false,vtrack,web:image.web?{...image.web}:null});
    }
    Seq.sort(); Seq.recomputeDuration();
    emit('render:videoSub');
    return true;
  },

  async probeAndMaybeExtract(file,{owns=()=>true,audioStreamCount}={}){
    const version=++this._audioProbeVersion;
    const operation=this._assetOperation(null,{kind:'web-audio-probe',file},owns);
    const current=()=>this._audioProbeVersion===version&&this._ownsAssetOperation(operation);
    owns=current;
    if(!owns()) return false;
    // 大檔限制必須先於 audioTracks 早退判斷；即使瀏覽器列得出多個 stream，
    // HTMLMediaElement 仍只提供 Stereo 播放路徑，不能宣稱已載入全部來源聲道。
    this.audioPanelNotice=webAudioCapabilityNotice(file,{nativePreview:true});
    this._audioExtraction=null;
    // 嘗試以原生 audioTracks 偵測；多數瀏覽器不支援，故主要靠 ffmpeg
    try{
      const at=video.audioTracks;
      if(at && at.length>1){
        if(!owns()) return false;
        setStatus(`偵測到 ${at.length} 條原生音軌`,'ok');
        for(let i=0;i<at.length;i++){
          this.tracks.push({id:'nat'+i,name:'音軌 '+(i+1)+(at[i].language?(' '+at[i].language):''),kind:'nativeTrack',
            index:i,enabled:i===0});
          at[i].enabled=(i===0);
        }
        notifyAudioTracks(); return true;
      }
    }catch(e){}
    // 用 ffmpeg 探測（不阻塞主流程，量力而為）
    if(file.size <= FFMPEG_MAX_BYTES){
      const description=Number.isInteger(audioStreamCount) && audioStreamCount>=0
        ?Promise.resolve({aCount:audioStreamCount}):this.ffprobeTracks(file,{owns});
      description.then(streams=>{
        if(!owns()) return;
        if(streams && streams.aCount>1){
          showToast(`此檔含 ${streams.aCount} 條音軌，點音軌面板的「抽取多軌」以同時混音`);
          const extraction={count:streams.aCount,run:async()=>{
            if(!owns()||this._audioExtraction!==extraction) return false;
            const result=await this.extractAllAudio(file,streams.aCount,{owns});
            if(result&&owns()&&this._audioExtraction===extraction){ this._audioExtraction=null; notifyAudioTracks(); }
            return result;
          }};
          this._audioExtraction=extraction; notifyAudioTracks();
        }
      }).catch(()=>{});
    }else{
      if(!owns()) return false;
      showToast(WEB_LARGE_NATIVE_AUDIO_NOTICE);
    }
    if(owns()) notifyAudioTracks();
    return owns();
  },

  async addAudioFile(file, restoredSource=null, operation=null){
    const assetOperation=this._assetOperation(operation,{kind:'web-audio',name:file?.name});
    const owns=()=>this._ownsAssetOperation(assetOperation);
    if(!owns()) return null;
    this.ensureCtx();
    setStatus('載入音訊中…','busy');
    let url=null,el=null;
    try{
      url=URL.createObjectURL(file); this.objectURLs.push(url);
      el=new Audio(); setMediaElementSource(el,url); el.preload='auto';
      const metadata=await waitForOwnedMediaMetadata(el,{owns,timeoutMs:10000});
      if(metadata==='cancelled'||!owns()){ this._disposeMediaElement(el); this._releaseObjectURL(url); return null; }
      if(metadata!=='ready') throw new Error('無法讀取此音訊檔 ('+file.name+')');
      const sourceInfo=await sourcePresentationMetadata(url,{owns});
      if(!owns()){ this._disposeMediaElement(el); this._releaseObjectURL(url); return null; }
      const adapter=getPlayerAdapter();
      adapter.registerSourceClock(url,sourceInfo);
      await adapter.seekElement(el,0,{owns});
      if(!owns()){ this._disposeMediaElement(el); this._releaseObjectURL(url); return null; }
      const sourceDuration=maxKnownSourceDuration(sourceInfo?.duration,adapter.sourceDuration(el.duration,url));
      const node=AudioEngine.createMediaElementSource(el);
      const chCount=Math.max(1,node.channelCount||2);
      const asset=this.createExternalAudioSource({
        name:restoredSource?.name||file.name,
        audioSourceId:restoredSource?.audioSourceId,
        _routingSourceId:restoredSource?._routingSourceId,
        timelineLaneId:restoredSource?.timelineLaneId,
        duration:sourceDuration,
        offset:restoredSource?.offset ?? ((!restoredSource && (State.clips.length > 0 || this.externalAudioSources.length > 0)) ? snapTimeToFrame(this.displayTime(), State.fps, State.dropFrame) : 0),
        in:restoredSource?.in,
        out:restoredSource?.out,
        speed:restoredSource?.speed,
        reverse:restoredSource?.reverse,
        gain:restoredSource?.gain,
        fadeIn:restoredSource?.fadeIn,
        fadeOut:restoredSource?.fadeOut,
        fadeSourceOffset:restoredSource?.fadeSourceOffset,
        fadeSourceLength:restoredSource?.fadeSourceLength,
        enabled:restoredSource?.enabled,
        locked:restoredSource?.locked,
        height:restoredSource?.height,
        ...audioLimiterSnapshot(restoredSource),
        descriptors:restoredSource?.descriptors,
        fallbackCount:chCount,
        independentImport:!restoredSource,
        file
      });
      asset._objectURL=url;
      this.updateExternalAudioSourceDuration(asset,sourceDuration);
      const newTracks=this._splitToChannelTracks(node,asset.audioSrc,el,chCount,asset,asset.descriptors);
      this.tracks.push(...newTracks);
      // 外部音檔是時間軸素材，不是「切換成唯一可聽音源」的播放器模式。
      // 保持既有影片與先前加入的音檔可同時依專案 bus 路由／混音。
      newTracks.forEach(track=>{ track._srcHidden=false; });
      this.usingWebAudio=true;
      this.syncMuteState();
      this.recomputeTimelineDuration();
      // 網頁版沒有 ffmpeg 的逐聲道 cache，仍可直接從原檔解碼出 MIX / 每條聲道峰值。
      // 這個狀態只留在 Wave 的 runtime registry，不會被寫入專案檔。
      const ownsWave=()=>owns()&&this.externalAudioSources.includes(asset);
      if(canDecodeWaveform(file,sourceDuration,sourceInfo?.audioChannels)) {
        void Wave.fromFile(file,asset,{owns:ownsWave}).catch(()=>{ if(ownsWave()) Wave.prepareLiveSource(asset,sourceDuration); });
      } else Wave.prepareLiveSource(asset,sourceDuration);
      if(!Wave.peaks && Seq.primary()) Wave.initLive();
      setStatus('音軌已加入','ok');
      notifyAudioTracks(); emit('media:timeline');
      if(this.playing) this.startElementSources(this.vTime());
      if(!(restoredSource?._restore)&&!(restoredSource?._internalSplit)) emit('history:record','加入音訊：'+asset.name);
      return asset;
    }catch(e){
      if(!owns()){ this._disposeMediaElement(el); this._releaseObjectURL(url); return null; }
      this._disposeMediaElement(el); this._releaseObjectURL(url);
      setStatus('音訊載入失敗：'+e.message,''); showToast('音訊載入失敗：'+e.message,'error');
      return null;
    }
  },

  /* --- 桌面 (Electron) 媒體：平台原生 ffmpeg，單次讀取多輸出，逐聲道音軌 + 電平表 --- */
  async addAudioFileDesktop(p, restoredSource=null, operation=null){
    const assetOperation=this._assetOperation(operation,{kind:'desktop-audio',path:p});
    const owns=()=>this._ownsAssetOperation(assetOperation);
    if(!owns()) return null;
    this.ensureCtx();
    // 解除自影片容器的音訊、以及其後重開專案／切割出來的副本，必須固定走
    // ffmpeg 快取。MXF 或部分 MOV 雖可由 mpv 播放，卻不能保證 Chromium <audio>
    // 可以解碼；直接讀容器會讓解除連結看似失敗。
    if(restoredSource?.preferCache){
      try{ return await this._addDesktopCachedAudio(p,restoredSource,null,assetOperation); }
      catch(e){
        if(!owns()) return null;
        console.warn('cached desktop audio load:',e);
        setStatus('音訊載入失敗：'+(e?.message||e),'');
        showToast('無法載入音訊檔：'+(e?.message||e),'error');
        return null;
      }
    }
    let asset=null;
    let el=null;
    try{
      const name=baseName(p);
      let info=null;
      let chCount=2;
      try{ info=await DESK.probe(p); chCount=info?.audio?.[0]?.channels||2; }catch(e){}
      if(!owns()) return null;
      const fileUrl=await DESK.fileURL(p);
      if(!owns()) return null;
      el=new Audio(); setMediaElementSource(el,fileUrl); el.preload='auto';
      const adapter=getPlayerAdapter();
      adapter.registerSourceClock(fileUrl,info?.video||info?.audio?.[0]);
      const metadata=await waitForOwnedMediaMetadata(el,{owns,timeoutMs:10000});
      if(metadata==='cancelled'||!owns()){ this._disposeMediaElement(el); return null; }
      if(metadata!=='ready') throw new Error('音訊元素載入失敗：'+p);
      await adapter.seekElement(el,0,{owns});
      if(!owns()){ this._disposeMediaElement(el); return null; }
      const sourceDuration=maxKnownSourceDuration(info?.duration,adapter.sourceDuration(el.duration,fileUrl));
      const node=AudioEngine.createMediaElementSource(el);
      const probedDescriptors=probeAudioChannelDescriptors(info?.audio);
      asset=this.createExternalAudioSource({
        name:restoredSource?.name||name,
        path:p,
        audioSourceId:restoredSource?.audioSourceId,
        _routingSourceId:restoredSource?._routingSourceId,
        timelineLaneId:restoredSource?.timelineLaneId,
        duration:sourceDuration,
        offset:restoredSource?.offset ?? ((!restoredSource && (State.clips.length > 0 || this.externalAudioSources.length > 0)) ? snapTimeToFrame(this.displayTime(), State.fps, State.dropFrame) : 0),
        in:restoredSource?.in,
        out:restoredSource?.out,
        speed:restoredSource?.speed,
        reverse:restoredSource?.reverse,
        gain:restoredSource?.gain,
        fadeIn:restoredSource?.fadeIn,
        fadeOut:restoredSource?.fadeOut,
        fadeSourceOffset:restoredSource?.fadeSourceOffset,
        fadeSourceLength:restoredSource?.fadeSourceLength,
        enabled:restoredSource?.enabled,
        locked:restoredSource?.locked,
        height:restoredSource?.height,
        ...audioLimiterSnapshot(restoredSource),
        descriptors:probedDescriptors.length?probedDescriptors:restoredSource?.descriptors,
        probedStreams:Array.isArray(info?.audio)&&info.audio.length?info.audio:undefined,
        fallbackCount:chCount,
        independentImport:!restoredSource,
      });
      this.updateExternalAudioSourceDuration(asset,sourceDuration);
      // <audio> 直接播放時通常只提供第一條 stream；先以它快速出聲，背景 cache 完成後
      // 會替換成所有來源聲道的獨立 mono element。
      const directCount=Math.max(1,Math.min(chCount,asset.descriptors.length||chCount));
      const directDescriptors=asset.descriptors.slice(0,directCount);
      const newTracks=this._splitToChannelTracks(node,asset.audioSrc,el,directCount,asset,directDescriptors);
      this.tracks.push(...newTracks);
      if(restoredSource?._restore){
        // 專案重開時外部音檔仍是時間軸參考音，不搶走正在載入的主影片音源選擇。
        newTracks.forEach(track=>{ track._srcHidden=false; });
        this.applyGains(); notifyAudioTracks();
      }else{
        // 和還原專案的行為一致：新加入的外部素材不能把其他外部／影片來源隱藏掉。
        newTracks.forEach(track=>{ track._srcHidden=false; });
      }
      this.usingWebAudio=true; this.syncMuteState();
      this.recomputeTimelineDuration();
      notifyAudioTracks(); emit('media:timeline');
      if(this.playing) this.startElementSources(this.vTime());
      if(!(restoredSource?._restore)&&!(restoredSource?._internalSplit)) emit('history:record','加入音訊：'+asset.name);
      setStatus('音軌已加入','ok');
      if(Array.isArray(info?.audio)&&info.audio.length){
        void this.cacheExternalRoutingAudio(asset,p,asset.duration,info.audio);
      }else{
        // probe 失敗時保留舊有的單獨波形退路；播放仍可正常使用，只是沒有可靠的逐聲道輸出快取。
        const version=this._bgVersion;
        const clearProgress=setMediaProcessingStatus('產生波形…','busy');
        void DESK.waveAudio(p,asset.duration).then(async wavPath=>{
          try{
            await this._setExternalWaveFromPath(asset,wavPath,version);
            try{ DESK.cleanupAudio(wavPath); }catch(e){}
            if(this._bgVersion===version&&this.externalAudioSources.includes(asset)) setMediaProcessingStatus('音軌與波形已就緒','ok');
          }catch(e){ console.warn('waveAudio error',e); }
        }).catch(e=>{
          console.warn('waveAudio error',e);
          if(this._bgVersion===version&&this.externalAudioSources.includes(asset)) setMediaProcessingStatus('波形未能產生','err',false,e?.message||String(e));
        }).finally(()=>clearProgress?.());
      }
      return asset;
    }catch(e){
      // 若原始檔是影片容器，Audio element 可能在 metadata／decode 階段失敗。先把
      // 半建立的 runtime asset 清掉，再改用 ffmpeg 的可播放單聲道快取；這條路徑也
      // 會把 preferCache 寫入專案，往後重開就不會重踩同一個 codec 限制。
      if(asset&&this.externalAudioSources.includes(asset)) this.removeExternalAudio(asset.id,{record:false});
      this._disposeMediaElement(el);
      if(!owns()) return null;
      try{
        const cached=await this._addDesktopCachedAudio(p,{...(restoredSource||{}),preferCache:true},null,assetOperation);
        if(!owns()) return null;
        if(cached) return cached;
      }catch(cacheError){
        console.warn('desktop audio cache fallback:',cacheError);
      }
      setStatus('音軌載入失敗：'+(e?.message||e),'');
      showToast('無法載入音訊檔：'+(e?.message||e),'error');
      return null;
    }
  },

  /* --- mpv 即時開啟路徑（偵測到 mpv.exe 時使用，無需等 proxy 轉檔） --- */
  _mpvRect(){ const vw=$('videoWrap'); const r=vw.getBoundingClientRect(); return {x:r.left,y:r.top,w:r.width,h:r.height}; },
  _cancelDeferredInitialAudioIngest(){
    if(this._deferredInitialAudioTimer!=null) clearTimeout(this._deferredInitialAudioTimer);
    this._deferredInitialAudioTimer=null;
    this._deferredInitialAudioIngest=null;
  },
  deferInitialAudioIngest(start,owns){
    this._cancelDeferredInitialAudioIngest();
    const release=()=>{
      if(this._deferredInitialAudioIngest!==release) return;
      this._cancelDeferredInitialAudioIngest();
      if(owns()) start();
    };
    const watchdog=()=>{
      if(this._deferredInitialAudioIngest!==release) return;
      // 無人操作也必須準備音軌；若恰好正在定位，等那一格實際出畫。
      if(this.presentationPending()){
        this._deferredInitialAudioTimer=setTimeout(watchdog,250);
        return;
      }
      release();
    };
    this._deferredInitialAudioIngest=release;
    this._deferredInitialAudioTimer=setTimeout(watchdog,10_000);
  },
  async _adoptCompletedStreamProxy(primary,url,owns){
    if(!owns()||this.mpvMode)return false;
    if(!url)throw new Error('無法讀取已完成的 Proxy，請重試背景處理');
    const fingerprint=clipSourceFingerprint(primary),lease=this._activeStreamLeaseId;
    const previousUrl=this._liveClipForSource(primary)?.web?.url;
    getPlayerAdapter().registerSourceClock(url,null);
    for(const clip of State.clips){
      if(clipSourceFingerprint(clip)===fingerprint)clip.web={...clip.web,url,previewKind:'proxy'};
    }
    const active=this._activeClip();
    let refreshed=false;
    if(active&&clipSourceFingerprint(active)===fingerprint){
      // Growing responses have no seekable range. Re-open the finalized file
      // through the presenter, including any seek requested before completion.
      const position=this.displayTime();
      if(video.src!==url)this.cancelPresentation('preview-source-changed');
      refreshed=await this.refreshClipPlayback(active,{owns,position,resumePlayback:true});
      if(!owns())return false;
      if(!refreshed)throw new Error('Proxy 已完成，但預覽接手失敗；請重試背景處理');
    }
    if(lease&&this._activeStreamLeaseId===lease&&video.src!==previousUrl)this._setActiveStreamLease(null);
    return refreshed;
  },
  async _bgAudioIngest(p, audio, dur, primary=Seq.primary(), {needsProxy=true,restorePreview=false}={}){
    const myVer=this._bgVersion;
    // Background work belongs to the exact mother-source object that started
    // it.  Deleting the final clip does not reset the whole Media singleton,
    // so generation alone cannot prevent a late cache result from recreating
    // that source in audioProject/Wave.
    const sourceFingerprint=clipSourceFingerprint(primary),sourceCurrent=()=>clipSourceFingerprint(primary)===sourceFingerprint&&!!this._liveClipForSource(primary);
    const current=()=>this._bgVersion===myVer&&sourceCurrent();
    const recovery=this._registerIntakeRecovery(p,()=>this._bgAudioIngest(p,audio,dur,primary,{needsProxy,restorePreview}),sourceCurrent);
    let res;
    let failureLabel='來源波形準備失敗';
    let stagedElements=[],stagedTracks=[];
    // 需要 Proxy 時同 pass 產 短 GOP 預覽檔：多軌合成時交給 WebCodecs，
    // 持續倒帶時則暫時交給 mpv，避免母素材的長 GOP 造成反向預解碼停頓。
    // 解除影音也可能在背景抽取尚未完成時觸發；排入同一佇列可避免兩個 ffmpeg
    // 同時覆寫此來源的 cache（尤其是大型 MXF）。
    try{
      const preparation=DESK?.prepareSourceWaveform?await this._prepareWaveformForIngest(primary,p,audio,dur,current,recovery):true;
      if(!preparation||!current()) return;
      failureLabel=intakeCacheLabel({proxy:needsProxy,audio:audio.length>0})+'未完成';
      res=await MediaIntakeJobs.ingest({path:p,duration:dur,needsProxy,audio,queue:true});
      if(!current()) return; // 使用者已換另一個檔，丟棄結果
      let bgProxyUrl=null;
      if(res.proxy){
        failureLabel='Proxy 預覽載入失敗';
        try{
          const u=await DESK.fileURL(res.proxy);
          if(!current()) return;
          bgProxyUrl=u;
          if(u) getPlayerAdapter().registerSourceClock(u,null);
          const liveForProxy=this._liveClipForSource(primary);
          if(liveForProxy&&u) this._syncClipProxyUrl(liveForProxy,u);
          this._wcProxyUrl=u;
          this._wcProxyPath=p;
          // 倒帶用同一支短 GOP preview cache；它只負責監看，匯出仍只讀母素材。
          this._reverseProxyPath=res.proxy;
          this._reverseProxySourcePath=p;
          // 事件喚醒式 rafLoop 暫停時不自轉；Proxy 就緒後喚醒一次讓 WCPreview.tick 讀取新 URL。
          if(u) emit('ticker:wake');
        }catch(e){ if(!current()) return;if(restorePreview)throw e;console.warn('proxy url:',e); }
      }

      if(!current()) return;
      failureLabel='音訊預覽載入失敗';
      const chs=res.channels||[];
      const livePrimary=this._liveClipForSource(primary);
      if(!livePrimary) return;
      const descriptors=AudioPipeline.registerSource(livePrimary,chs,chs.length);
      // 已完成的低取樣率波形獨立讀取，不等待最慢聲道的播放 metadata。
      // 發布仍經同一來源／效果 owner，較新的素材與效果不受晚到原音覆蓋。
      const waveReady=this._loadOriginalWave(primary,res,current,{decodeFallback:true,sourceWaveform:preparation==='rebuild'});
      if(chs.length){
        // 並行載入所有聲道，大幅縮短多聲道（8ch MXF 等）的等待時間
        const els=await this._intakeSession.materializeAudioElements(chs,{
          owns:current,
          resolveFileURL:file=>DESK.fileURL(file),
          createAudio:()=>new Audio(),
        });
        if(!els||!current()) return;
        stagedElements=els;
        const incoming=stagedTracks;
        for(let i=0;i<chs.length;i++){
          const el=els[i]; if(!el) continue;
          const node=AudioEngine.createMediaElementSource(el);
          const out=AudioEngine.createTrackMonitorOutput(); node.connect(out.gain);
          const sourceClip=this._liveClipForSource(primary);
          if(!sourceClip) return;
          const tr=this.bindTrackRouting({id:'el'+i,name:chs[i].label||('音軌 '+(i+1)),kind:'element',source:'video',el,gain:out.gain,gainL:out.gainL,gainR:out.gainR,muted:!!sourceClip.muted,solo:false,volume:1,file:chs[i].file},sourceClip,descriptors[i],i);
          this.attachMeter(tr,node); incoming.push(tr);
          if(this.pendingChannels[i]) this.pendingChannels[i].ready=true;
        }
        this._commitOriginalAudioTracks(livePrimary,incoming,{replace:true});
        stagedElements=[];stagedTracks=[];
      }
      if(!current()) return;
      this.pendingChannels=[];
      this.usingWebAudio=true; this.syncMuteState();
      if(restorePreview&&res.proxy)failureLabel='Proxy 預覽接手失敗';
      const previewRefreshed=restorePreview&&res.proxy
        &&await this._adoptCompletedStreamProxy(primary,this._wcProxyUrl,current);
      if(!current())return;
      if(!previewRefreshed&&this.playing&&!this.playbackTransitionPending()) void this._startPresenterPlayback({pauseBeforePrepare:true,
        started:(sourceTime,timelineTime,prepared)=>this._playback.startFollowers(sourceTime,timelineTime,prepared)});
      notifyAudioTracks();

      // Single-file Proxy embeds audio for direct playback, while mpv/HTML switches
      // only after every original channel is committed to the mixer.
      if(current())this._publishPreviewAssets(primary,{...res,...(bgProxyUrl?{proxyUrl:bgProxyUrl}:{})},current);
      failureLabel='波形準備失敗';
      if(await this._finishIngestWave(primary,audio,preparation,waveReady,current,recovery)&&current())
        setMediaProcessingStatus(needsProxy?'轉檔 Proxy 與音軌波形已就緒':'音軌波形已就緒','ok');
    }catch(error){
      for(const element of stagedElements) this._disposeMediaElement(element);
      for(const track of stagedTracks){try{track.gain?.disconnect();track.analyser?.disconnect?.();}catch(_){} }
      if(!current()) return;
      recovery.fail(error,failureLabel);
      console.warn('bg audio ingest:',error);
      this.pendingChannels=[];
      notifyAudioTracks();
      const message='影片已載入，'+failureLabel;
      const detail=error?.message||String(error);
      showToast(intakeErrorSummary(message,detail));
      setStatus(message,'err',false,detail);
    }
  },

  ensurePrimaryPreviewProxy({auto=false}={}){
    const spec=this._deferredPrimaryProxy;
    if(!spec||!DESK) return Promise.resolve();
    if(this._wcProxyPath===spec.path){ this._deferredPrimaryProxy=null; return Promise.resolve(); }
    if(this._deferredPrimaryProxyPromise) return this._deferredPrimaryProxyPromise;
    if(auto&&MediaIntakeJobs.proxyState(spec.path)?.state==='stopped') return Promise.resolve();
    const version=this._bgVersion;
    const owns=()=>this._bgVersion===version&&!!this._liveClipForSource(spec.primary);
    const pending=(async()=>{
      // 初次匯入只抽音軌；此處在使用者加入第二支影片後才補做影像快取。
      // queue:true 避免與同一母素材的音訊快取同時寫入。
      const res=await MediaIntakeJobs.ingest({
        path:spec.path,duration:spec.duration,needsProxy:true,audio:[],queue:true,interactive:true,
      });
      if(!owns()||!res?.proxy) return;
      const url=await DESK.fileURL(res.proxy);
      if(!owns()) return;
      if(url) getPlayerAdapter().registerSourceClock(url,null);
      const livePrimary=this._liveClipForSource(spec.primary);
      if(livePrimary&&url) this._syncClipProxyUrl(livePrimary,url);
      this._wcProxyUrl=url;
      this._wcProxyPath=spec.path;
      this._reverseProxyPath=res.proxy;
      this._reverseProxySourcePath=spec.path;
      if(livePrimary) this._publishPreviewAssets(livePrimary,{...res,...(url?{proxyUrl:url}:{})},owns);
      this._deferredPrimaryProxy=null;
      // 喚醒 rafLoop 讓 WCPreview.tick 讀取新 Proxy 並在畫格就緒後接管。
      if(url) emit('ticker:wake');
      setMediaProcessingStatus('主影片 Proxy 已就緒','ok');
    })().catch(error=>{ if(owns()) setMediaProcessingStatus('主影片 Proxy 建立失敗：'+(error?.message||error),'err'); });
    this._deferredPrimaryProxyPromise=pending;
    void pending.finally(()=>{
      if(this._deferredPrimaryProxyPromise===pending) this._deferredPrimaryProxyPromise=null;
    });
    return pending;
  },

  /* --- ffmpeg.wasm --- */
  async loadFFmpeg(){
    if(this.ffmpeg)return this.ffmpeg;
    if(this.ffmpegLoading)return this.ffmpegLoading;
    const loading=(async()=>{
      try{
        // Fix #3：優先使用 jsDelivr（更穩定），fallback unpkg
        const CDN_JSDELIVR='https://cdn.jsdelivr.net/npm/@ffmpeg';
        const CDN_UNPKG='https://unpkg.com/@ffmpeg';
        let baseUrl=CDN_JSDELIVR;
        try{ await loadScript(CDN_JSDELIVR+'/ffmpeg@0.11.6/dist/ffmpeg.min.js'); }
        catch(e){ await loadScript(CDN_UNPKG+'/ffmpeg@0.11.6/dist/ffmpeg.min.js'); baseUrl=CDN_UNPKG; }
        const { createFFmpeg } = window.FFmpeg;
        const ff=createFFmpeg({ log:false, corePath:baseUrl+'/core@0.11.0/dist/ffmpeg-core.js' });
        await ff.load();
        this.ffmpeg=ff;
        return ff;
      }catch(e){
        throw e;
      }
    })();
    this.ffmpegLoading=loading;
    try{return await loading;}
    finally{if(this.ffmpegLoading===loading) this.ffmpegLoading=null;}
  },
  /* Resource loading is shared, but an intake's status belongs to its lease.
     Keep loader UI out of loadFFmpeg(): a stale A can finish downloading the
     worker after B becomes current, so only the caller that still owns its
     intake may announce ready/failed. */
  async _loadFFmpegForIntake(owns=()=>true){
    const stillOwns=typeof owns==='function'?owns:()=>true;
    if(!stillOwns()) return null;
    const clearProgress=this.ffmpeg?null:setMediaProcessingStatus('載入 ffmpeg.wasm（首次需下載 ~25MB）…','busy');
    try{
      const ff=await this.loadFFmpeg();
      if(!stillOwns()) return null;
      $('stEngine').textContent='音訊引擎：ffmpeg.wasm';
      setMediaProcessingStatus('ffmpeg 就緒','ok');
      return ff;
    }catch(e){
      if(stillOwns()){
        setMediaProcessingStatus('ffmpeg 載入失敗（需網路；或改用本機伺服器/Electron 版）','err',false,e?.message||String(e));
        showToast('ffmpeg.wasm 載入失敗：需網路連線，或以本機伺服器開啟本頁');
      }
      throw e;
    }finally{clearProgress?.();}
  },
  runWebFfmpeg(work,{owns=()=>true}={}){
    if(typeof work!=='function') return Promise.reject(new TypeError('ffmpeg.wasm work must be a function'));
    const stillOwns=typeof owns==='function'?owns:()=>true;
    const run=()=>stillOwns()?work():null;
    const result=this._webFfmpegTail.then(run,run);
    this._webFfmpegTail=result.then(()=>undefined,()=>undefined);
    return result;
  },
  async ffprobeTracks(file,{owns=()=>true}={}){
    return this.runWebFfmpeg(async()=>{
      let ff=null, loggerSet=false;
      try{
        if(!owns()) return null;
        ff=await this._loadFFmpegForIntake(owns);
        if(!owns()) return null;
        const data=new Uint8Array(await readFile(file));
        if(!owns()) return null;
        ff.FS('writeFile','probe.in',data);
        let log=''; ff.setLogger(({message})=>{ log+=message+'\n'; }); loggerSet=true;
        try{ await ff.run('-i','probe.in'); }catch(e){}
        if(!owns()) return null;
        const aCount=(log.match(/Stream #\d+:\d+.*: Audio:/g)||[]).length;
        const vCount=(log.match(/Stream #\d+:\d+.*: Video:/g)||[]).length;
        return {aCount,vCount,log};
      }finally{
        if(ff){
          if(loggerSet) try{ff.setLogger(()=>{});}catch(e){}
          try{ff.FS('unlink','probe.in');}catch(e){}
        }
      }
    },{owns});
  },
  async extractAllAudio(file,count,{owns=()=>true}={}){
    return this.runWebFfmpeg(()=>this._extractAllAudio(file,count,{owns}),{owns});
  },
  _commitDecodedAudioBuffers(sourceClip,decoded,file,{owns=()=>true,onRegistered=null}={}){
    const incoming=[];
    try{
      const descriptors=decoded.flatMap((buffer,sourceStream)=>Array.from({length:buffer.numberOfChannels},(_,sourceChannel)=>({sourceStream,sourceChannel})));
      for(let stream=0;stream<decoded.length;stream++){
        const buffer=decoded[stream];
        for(let channel=0;channel<buffer.numberOfChannels;channel++){
          const mono=AudioEngine.createBuffer(1,buffer.length,buffer.sampleRate);
          mono.getChannelData(0).set(buffer.getChannelData(channel));
          AudioEngine.inheritSourceAudioClock(buffer,mono);
          const out=AudioEngine.createTrackMonitorOutput();
          const track=this.bindTrackRouting({id:`ex${stream}-${channel}`,name:`音軌 ${stream+1} · 聲道 ${channel+1}`,
            kind:'buffer',source:'video',buffer:mono,gain:out.gain,gainL:out.gainL,gainR:out.gainR,muted:false,solo:false,volume:1,file},sourceClip,{sourceStream:stream,sourceChannel:channel});
          this.attachMeter(track,out.gain);incoming.push(track);
        }
      }
      if(!owns()) throw Object.assign(new Error('音訊來源已變更'),{name:'AbortError'});
      AudioPipeline.registerSource(sourceClip,descriptors,0,{},onRegistered);
      if(!owns()) throw Object.assign(new Error('音訊來源已變更'),{name:'AbortError'});
      this.stopBufferSources();this._commitOriginalAudioTracks(sourceClip,incoming,{replace:true});
      if(decoded.length) this._commitOriginalWave(sourceClip,decoded);
      emit('media:timeline');
      return incoming;
    }catch(error){
      for(const track of incoming){try{track.gain?.disconnect();track.analyser?.disconnect?.();}catch(_){} }
      throw error;
    }
  },
  async _extractAllAudio(file,count,{owns=()=>true}={}){
    let ff,clearProgress;
    const primary=Seq.primary();
    const decoded=[];
    try{
      if(!owns()||!primary) return false;
      ff=await this._loadFFmpegForIntake(owns);
      if(!owns()) return false;
      this.ensureCtx();
      const audioClock=await AudioEngine.readSourceAudioClock(file,{owns});
      if(!owns()) return false;
      const data=new Uint8Array(await readFile(file));
      if(!owns()) return false;
      ff.FS('writeFile','in.media',data);
      for(let i=0;i<count;i++){
        if(!owns()) return false;
        clearProgress=setMediaProcessingStatus(`抽取音軌 ${i+1}/${count}…`,'busy');
        await ff.run('-i','in.media','-map',`0:a:${i}`,'-ar','48000',`a${i}.wav`);
        if(!owns()) return false;
        const wav=ff.FS('readFile',`a${i}.wav`);
        const ab=await AudioEngine.decodeSourceAudioData(wav.buffer.slice(0),{metadata:audioClock,file,sourceStream:i,owns});
        if(!owns()) return false;
        decoded.push(ab);
      }
      const sourceClip=this._liveClipForSource(primary);
      if(!owns()||!sourceClip) return false;
      this._commitDecodedAudioBuffers(sourceClip,decoded,file,{owns});
      this.usingWebAudio=true; this.syncMuteState();
      setMediaProcessingStatus('多音軌抽取完成','ok'); notifyAudioTracks();
      if(this.playing) this.startBufferSources(this.vTime());
      return true;
    }catch(e){
      if(!owns()) return false;
      // The loader already reported a rejected engine download.
      if(ff)setMediaProcessingStatus('音軌抽取失敗','err',false,e?.message||String(e));
      console.error(e);
      return false;
    }finally{
      clearProgress?.();
      // Fix #5：不論成功或失敗都清除 ffmpeg 虛擬 FS，防記憶體洩漏與後續「file already exists」
      if(ff){
        try{ ff.FS('unlink','in.media'); }catch(e){}
        for(let i=0;i<count;i++) try{ ff.FS('unlink',`a${i}.wav`); }catch(e){}
      }
    }
  },
  async transcodeAndExtract(file,projectRestore=null,{owns=()=>true}={}){
    if(!owns()) return false;
    if(file.size>FFMPEG_MAX_BYTES){
      if(!owns()) return false;
      this.audioPanelNotice=webAudioCapabilityNotice(file,{nativePreview:false});
      notifyAudioTracks();
      setStatus('','');
      openModal('檔案過大',
        `<b>${escapeHTML(file.name)}</b>（約 ${(file.size/1e9).toFixed(2)} GB）`+
        `<p class="dlg-hint" style="margin-top:8px">瀏覽器 ffmpeg.wasm 記憶體受限，無法直接轉檔大型非原生影片。請改用<b>桌面版</b>開啟，或先轉為 MP4（H.264/AAC）。</p>`,
        [{label:'知道了', primary:true, enterDefault:true, act:closeModal}]);
      return false;
    }
    /* ffmpeg.wasm has one virtual filesystem and cannot run two primary
       transcodes concurrently.  A stale A cleans up before B may write the
       same in.media / prev.mp4, and probes/exports use the same lane. */
    const work=()=>this._transcodeAndExtract(file,projectRestore,{owns});
    return this.runWebFfmpeg(work,{owns});
  },
  async _transcodeAndExtract(file,projectRestore=null,{owns=()=>true}={}){
    let ff=null,clearProgress;
    let ownsWork=owns;
    const tempAudioFiles=[];
    const decoded=[];
    try{
      ff=await this._loadFFmpegForIntake(owns);
      if(!owns()) return false;
      this.ensureCtx();
      const audioClock=await AudioEngine.readSourceAudioClock(file,{owns});
      if(!owns()) return false;
      const data=new Uint8Array(await readFile(file));
      if(!owns()) return false;
      ff.FS('writeFile','in.media',data);
      const probe=await (async()=>{ let log='';ff.setLogger(({message})=>log+=message+'\n');try{await ff.run('-i','in.media');}catch(e){}ff.setLogger(()=>{});return log;})();
      if(!owns()) return false;
      const aCount=(probe.match(/Stream #\d+:\d+.*: Audio:/g)||[]).length; // 0=無音軌：跳過抽取，不可 ||1 強抽（會整段誤報「轉檔失敗」）
      clearProgress=setMediaProcessingStatus('轉檔預覽影片中…','busy');
      await ff.run('-i','in.media','-c:v','libx264','-preset','ultrafast','-crf','26','-an','-movflags','+faststart','prev.mp4');
      if(!owns()) return false;
      const mp4=ff.FS('readFile','prev.mp4');
      const url=URL.createObjectURL(new Blob([mp4.buffer],{type:'video/mp4'})); this.objectURLs.push(url);
      setMediaElementSource(video,url); video.muted=true; await activateHtml5Transport(video);
      const metadataOutcome=await waitForOwnedMediaMetadata(video,{owns,timeoutMs:10000});
      if(metadataOutcome==='cancelled'||!owns()) return false;
      if(metadataOutcome!=='ready') throw new Error(`轉檔預覽影片 metadata ${metadataOutcome}`);
      const sourceInfo=await sourcePresentationMetadata(url,{owns});
      if(!owns()) return false;
      const adapter=getPlayerAdapter();
      adapter.registerSourceClock(url,sourceInfo);
      await adapter.seekElement(video,0,{owns});
      if(!owns()) return false;
      $('noVideo').style.display='none';
      State.duration=audioClock?.duration>0?audioClock.duration:
        maxKnownSourceDuration(sourceInfo?.duration,adapter.sourceDuration(video.duration,url));
      const primary=this._registerPrimary({ name:file.name, web:{url}, dur:State.duration||0 },projectRestore);
      ownsWork=()=>owns()&&this._sourceStillReferenced(primary);
      // 抽音軌
      for(let i=0;i<aCount;i++){
        if(!ownsWork()) return false;
        clearProgress=setMediaProcessingStatus(`抽取音軌 ${i+1}/${aCount}…`,'busy');
        tempAudioFiles.push(`a${i}.wav`);
        await ff.run('-i','in.media','-map',`0:a:${i}`,'-ar','48000',`a${i}.wav`);
        if(!ownsWork()) return false;
        const wav=ff.FS('readFile',`a${i}.wav`);
        const ab=await AudioEngine.decodeSourceAudioData(wav.buffer.slice(0),{metadata:audioClock,file,sourceStream:i,owns:ownsWork});
        if(!ownsWork()) return false;
        decoded.push(ab);
        try{ff.FS('unlink',`a${i}.wav`);}catch(e){}
      }
      if(!ownsWork()) return false;
      const sourceClip=this._liveClipForSource(primary);if(!sourceClip)return false;
      this._commitDecodedAudioBuffers(sourceClip,decoded,file,{owns:ownsWork,onRegistered:detail=>{
        if(!ownsWork()) return false;
        projectRestore?.captureLegacySource?.(detail);
        return ownsWork();
      }});
      if(!ownsWork()) return false;
      if(!projectRestore) emit('media:primaryAudioReady',{clipId:sourceClip.id,sourceId:sourceClip.audioSourceId});
      this.usingWebAudio=true; this.syncMuteState();
      if(!ownsWork()) return false;
      setMediaProcessingStatus('轉檔完成','ok'); notifyAudioTracks();
      // Proxy 不含音訊；抽取完成時若使用者已在播放，按當前來源位置
      // 接上 buffer。若新定位尚未呈現，startBufferSources 會留給 session 起播。
      if(!ownsWork()) return false;
      if(this.playing&&this.tracks.some(track=>track.kind==='buffer')) this.startBufferSources(this.vTime());
      if(!ownsWork()) return false;
      emit('duration:known');
      return true;
    }catch(e){
      // A cancellation can surface as a rejected ff.run.  It is not an error
      // for the now-current B intake and must not overwrite B's UI status.
      if(!ownsWork()) return false;
      if(ff){setMediaProcessingStatus('轉檔失敗','err',false,e?.message||String(e));showToast('ffmpeg 轉檔失敗');}
      console.error(e);
      return false;
    }finally{
      clearProgress?.();
      // The ffmpeg lane above prevents a stale A from deleting B's virtual
      // files while B runs.  Always release partial files on every exit path.
      if(ff){
        try{ff.FS('unlink','in.media');}catch(e){}
        try{ff.FS('unlink','prev.mp4');}catch(e){}
        for(const name of tempAudioFiles) try{ff.FS('unlink',name);}catch(e){}
      }
    }
  },

  /* 把影片內建音訊接到 Web Audio（同一 video 元素只能 createMediaElementSource 一次，故重用） */
  connectNativeAudio(){
    this.ensureCtx();
    if(!this.videoSrcNode){
      try{ this.videoSrcNode=AudioEngine.createMediaElementSource(video); }
      catch(e){ console.warn('MediaElementSource',e); return null; }
    } else { try{ this.videoSrcNode.disconnect(); }catch(e){} }
    const g=AudioEngine.createGain(); this.videoSrcNode.connect(g); AudioEngine.connectToMaster(g);
    return g;
  },
  _startPreviewMix(source){
    this._stopPreviewMix();
    const gain=this.connectNativeAudio();
    if(gain){gain.gain.value=0;this._previewMix={sourceId:source.audioSourceId,gain};}
  },
  _stopPreviewMix(){
    if(!this._previewMix)return;
    this._previewMix.gain.gain.value=0;
    this._previewMix.gain.disconnect();
    this._previewMix=null;
  },
  /* 立體聲分頻：L / R 各自一條 native 音軌，可獨立靜音/獨奏/電平表 */
  _connectStereo(sourceName='video', clip=null){
    this.ensureCtx();
    if(!this.videoSrcNode){
      try{ this.videoSrcNode=AudioEngine.createMediaElementSource(video); }
      catch(e){ console.warn('MediaElementSource',e); return null; }
    } else { try{ this.videoSrcNode.disconnect(); }catch(e){} }
    const splitter=AudioEngine.createChannelSplitter(2);
    const outL=AudioEngine.createTrackMonitorOutput(), outR=AudioEngine.createTrackMonitorOutput();
    this.videoSrcNode.connect(splitter);
    splitter.connect(outL.gain,0); splitter.connect(outR.gain,1);
    const mkAn=()=>AudioEngine.createAnalyser();
    const anL=mkAn(), anR=mkAn();
    splitter.connect(anL,0); splitter.connect(anR,1);
    const mk=(id,nm,out,an,index)=>this.bindTrackRouting(
      {id,name:nm,kind:'native',source:sourceName,_nativeChannel:index,gain:out.gain,gainL:out.gainL,gainR:out.gainR,muted:!!clip?.muted,solo:false,volume:1,
        analyser:an,_mbuf:new Float32Array(an.fftSize),level:0,peak:0,peakT:0},
      clip,null,index
    );
    return [mk('native-L','L 聲道',outL,anL,0), mk('native-R','R 聲道',outR,anR,1)];
  },
  /* 無 mpv 平台（如 macOS）直讀多聲道／多音軌母片時，先以獨立 <audio> 元素選取各 stream 並分頻，
     讓 5.1 全聲道與第 2+ 條音軌在背景 .m4a 快取完成前即可依「聲道設定」即時監聽。 */
  async _connectLiveMultiStreamAudio(nativeUrl, audio, clip, owns=()=>true){
    if(!nativeUrl||!Array.isArray(audio)||!audio.length||!owns()) return null;
    if(!video?.audioTracks||video.audioTracks.length<audio.length) return null;
    this.ensureCtx();
    const elements=[];
    const disposeAll=()=>{ for(const el of elements) this._disposeMediaElement(el); };
    try{
      for(let s=0;s<audio.length;s++){
        const el=new Audio();
        el.preload='auto';
        setMediaElementSource(el,nativeUrl);
        elements.push(el);
      }
      const states=await Promise.all(elements.map(el=>waitForOwnedMediaMetadata(el,{owns,timeoutMs:5000})));
      if(!owns()||states.some(state=>state!=='ready')){ disposeAll(); return null; }
      if(audio.length>1){
        for(let s=0;s<elements.length;s++){
          const list=elements[s].audioTracks;
          if(!list||list.length<audio.length){ disposeAll(); return null; }
          for(let k=0;k<list.length;k++) list[k].enabled=(k===s);
          elements[s]._subtoolAudioTrackIndex=s;
        }
      }
      const labels=sourceChannelLabels(audio);
      let flatIndex=0;
      const incoming=[];
      for(let s=0;s<elements.length;s++){
        const chCount=Math.max(1,Math.floor(Number(audio[s]?.channels)||1));
        const descriptors=Array.from({length:chCount},(_,ch)=>({sourceStream:s,sourceChannel:ch}));
        const node=AudioEngine.createMediaElementSource(elements[s]);
        const splitTracks=this._splitToChannelTracks(node,'video',elements[s],chCount,clip,descriptors);
        for(const tr of splitTracks){
          if(labels[flatIndex]) tr.name=labels[flatIndex];
          flatIndex++;
        }
        incoming.push(...splitTracks);
      }
      return incoming;
    }catch(error){
      disposeAll();
      console.warn('live multi-stream audio fallback:',error);
      return null;
    }
  },
  /* 將 MediaElementSourceNode 按聲道分頻，回傳音軌陣列 */
  _splitToChannelTracks(node, sourceName, el, chCount, clip=null, descriptors=null){
    const n=Math.max(1,chCount);
    const labels=n===1?['Mono']:n===2?['L','R']:n===6?['FL','FR','C','LFE','SL','SR']:Array.from({length:n},(_,i)=>`Ch${i+1}`);
    const splitter=AudioEngine.createChannelSplitter(n);
    node.connect(splitter);
    return labels.map((lbl,i)=>{
      const out=AudioEngine.createTrackMonitorOutput();
      const an=AudioEngine.createAnalyser();
      splitter.connect(an,i); splitter.connect(out.gain,i);
      return this.bindTrackRouting(
        {id:'ext'+(_extTrackIdCounter++),name:lbl,kind:'element',source:sourceName,
          el,gain:out.gain,gainL:out.gainL,gainR:out.gainR,muted:!!clip?.muted,solo:false,volume:1,
          analyser:an,_mbuf:new Float32Array(an.fftSize),level:0,peak:0,peakT:0},
        clip,Array.isArray(descriptors)?descriptors[i]:null,i
      );
    });
  },
  /* 為音軌掛上電平表 analyser：取「源頭」訊號（與 mute/solo 無關），播放時即有資料，
     讓使用者就算某聲道沒開也能從表頭看出它有沒有內容 */
  attachMeter(tr, sourceNode){
    if(!AudioEngine.isReady||!sourceNode)return;
    try{
      const an=AudioEngine.createAnalyser();
      sourceNode.connect(an);
      tr.analyser=an; tr._mbuf=new Float32Array(an.fftSize); tr.level=0; tr.peak=0; tr.peakT=0;
    }catch(e){}
  },
  hasMix(){ return this.tracks.some(t=>t.kind==='buffer'||t.kind==='element'); },

  /* --- 時間軸 transport：driver 只提供來源時間，時間軸位置由此單一核心管理。 --- */
  _transport: new TimelineTransport({
    toTimeline: (sourceTime, clip) => Seq.toTimeline(sourceTime, clip),
    toSource: (timelineTime, clip) => Seq.toSource(timelineTime, clip),
  }),
  // 兼容既有的 Media 私有欄位讀取（History / WebCodecs / app）；值仍只存於 _transport。
  get _vTime(){ return this._transport.virtualTime; },
  set _vTime(value){ this._transport.virtualTime = value; },
  get _vStart(){ return this._transport.virtualStartedAt; },
  set _vStart(value){ this._transport.virtualStartedAt = value; },
  get _lastSeekTime(){ return this._transport.pausedTime; },
  set _lastSeekTime(value){ this._transport.pausedTime = value; },
  _noVideoTimeline:false,
  _virtualTimeline(){
    if(this.seqOn()) return false;
    if(this._noVideoTimeline||this.audioOnlyTimeline()||State.clips.some(c=>c.type==='image')) return true;
    return !this.mpvMode&&!video.hasAttribute('src');
  },
  vTime(){
    // 所有影片段都被移除後，仍可保留／播放獨立音訊或靜態圖片／純字幕時間軸；
    // 這時不能再讀取停住的 <video> currentTime 或 mpv，必須改由虛擬時鐘推進時間軸。
    const virtual=this._virtualTimeline();
    if(virtual) return this._transport.virtualTimeAt(video.playbackRate||1);
    if(this.mpvMode) return this._mpvTime;
    return getPlayerAdapter().sourceTime(video.currentTime||0,video.currentSrc||video.src);
  },
  // FPS-SYNC：播放點的【權威位置】。暫停時回傳已對齊影格的 _lastSeekTime，播放中才回傳原始
  // 時間。所有「靜止」讀數（播放器時碼 tcCur、時間軸播放點、seekBar）都【必須】以此為來源，
  // 不可直接讀 video.currentTime / mpv e.data，否則會與刻度差一格。詳見 FPS_時碼一致性.md。
  // 序列模式後 displayTime/_lastSeekTime 一律為【時間軸時間】。
  displayTime(){
    const virtual=this._virtualTimeline();
    const clip=this.seqOn()?this._activeClip():null;
    return this._transport.displayTime({
      // seek→play 的實際畫格尚未呈現時，播放器來源 clock 仍停在舊畫格；
      // 此時維持已吸附的目標位置，不能讓播放頭倒退到舊來源時間。
      playing:this.presenterClockMoving(), sourceTime:this.vTime(), clip, virtual,
      playbackRate:video.playbackRate||1,useGap:this.seqOn(),
    });
  },

  /* ===== 影片序列層（多 clip；見 sequence.js） =====================================
     時間域約定：對外（seek/displayTime/字幕/播放頭/tcCur/seekBar）一律「時間軸時間」；
     Media 內部（_mpvTime / vTime()）使用影片「來源時間」；原始 video.currentTime／mpv time-pos
     由 transport 邊界換算容器原點，再交給序列層。
     由本層透過 Seq.toSource/toTimeline 互轉。單一 clip 且 offset=0、in=0 時為恆等映射。
     「間隙」（時間軸上沒有影片的區段）：畫面黑、播放頭以虛擬時鐘（_gapT/_gapStart）續走。 */
  activeClipId:null,
  get _gap(){ return this._transport.gap; },
  set _gap(value){ this._transport.gap = value; },
  get _gapT(){ return this._transport.gapTime; },
  set _gapT(value){ this._transport.gapTime = value; },
  get _gapStart(){ return this._transport.gapStartedAt; },
  set _gapStart(value){ this._transport.gapStartedAt = value; },
  _seqSwitching:false,
  _seqSwitchToken:null,
  seqOn(){ return State.clips.some(c => c.type !== 'image'); },
  audioOnlyTimeline(){ return !this.seqOn() && this.externalAudio.timelineEnd()>0; },
  _activeClip(){ return Seq.byId(this.activeClipId); },

  /* ===== 播放呈現狀態的對外查詢 ===============================================
     以下入口給 app.js／timeline-interaction-engine.js／decode/player.js 使用。
     它們背後的 _gap / presentation session / _activeClip 以前是被【模組外直接讀】的底線
     名稱——呼叫端因此得知道 Media 的內部欄位長什麼樣，改名就會靜默壞掉。

     mpvPresenting() 對應原生畫面是否正在出圖。WebCodecs 接管或影片間隙隱藏原生
     視窗時，字幕和操作提示都由 renderer 繪製。 */
  activeClip(){ return this._activeClip(); },
  sequenceSwitching(){ return !!(this._seqSwitching || this.mpvSourceTransitionPending()); },
  syncVideoTrackVisibility(){
    if(!this.seqOn()) return false;
    const t=this.displayTime();
    const expected=Seq.clipAt(t);
    const active=this._activeClip();
    const activeHidden=!!active&&State.videoTracks[active.vtrack||0]?.visible===false;
    if((expected?.id??null)===(active?.id??null)&&!activeHidden&&(expected?!this.inGap():this.inGap())) return false;
    if(this.playing&&!this._seqSwitching&&!this.playbackTransitionPending()){
      if(expected) void this._ensureClip(expected,Seq.toSource(t,expected),true);
      else{
        const owns=this.capturePlaybackTargetOwnership();
        this._enterGap(t,owns);
        if(owns()&&this.playing) this._playback.startFollowers(t,t,{owns,buffers:false});
      }
    }else{
      void this.seek(t,{resumePlayback:this.playing});
    }
    emit('mpv:refreshSubs');
    return true;
  },
  inGap(){ return !!this._gap; },
  sourceLocalTime(srcId, t){ return this._srcLocalT(srcId, t); },
  clipSourceTime(t, clip){ return this._transport.sourceTime(t, clip); },
  mpvPresenting(){ return !!(this.mpvMode && !this.inGap() && !this.webCodecsTakeover()); },
  /* WebCodecs 是否已接管畫面（mpv 視窗讓位）。與 _wcComposited 不同：
     這個是「有沒有叫 mpv 讓位」，_wcComposited 是「WC 這一輪有沒有真的畫出東西」。 */
  webCodecsTakeover(){ return !!this._presentationSession?.webCodecsTakeover(); },
  setWebCodecsTakeover(v){ this._ensurePresentationSession().setWebCodecsTakeover(v); },
  setWebCodecsComposited(v,composition=null){
    this._wcComposited=!!v;
    if(!v) this._wcComposition=null;
    else if(composition) this._wcComposition=Object.freeze({
      time:composition.time,imagesComposited:!!composition.imagesComposited,
      imageIds:Object.freeze([...(composition.imageIds||[])]),
      ...projectCanvasSize(),
      ...(composition.width>0&&composition.height>0?{width:composition.width,height:composition.height}:{}),
    });
  },
  /* 已呈現的畫布包含哪些圖片；DOM/guide 與擷取只讀此契約，不碰 WC 私有狀態。 */
  previewComposition(){ return this._wcComposition||null; },
  webCodecsProxyUrl(){ return this._wcProxyUrl; },
  webCodecsProxyPath(){ return this._wcProxyPath; },
  /* 時間軸權威時間（播放中） */
  tlTime(){
    if(this.playbackTransitionPending()) return this.displayTime();
    const virtual=this._virtualTimeline();
    const clip=this.seqOn()?this._activeClip():null;
    return this._transport.timelineTime({
      sourceTime:this.vTime(), clip, virtual, playbackRate:video.playbackRate||1,useGap:this.seqOn(),
    });
  },
  _ensurePresentationSession(){
    if(this._presentationSession) return this._presentationSession;
    this._presentationSession=createMediaPresentationSession({
      getTolerance:()=>1.5/getExactFps(State.fps||30),
      timeoutMs:500,
      timeline:{
        // FPS-SYNC (I1/I5)：所有入口先在時間軸時間域依專案 FPS 正規化一次。
        normalizeTarget:targetTime=>{
          const duration=Number(State.duration)||0;
          let target=snapTimeToFrame(Math.max(0,Number(targetTime)||0),State.fps,State.dropFrame);
          if(duration>0) target=Math.min(duration,target);
          return target;
        },
        hasSequence:()=>this.seqOn(),
        clipAt:targetTime=>Seq.clipAt(targetTime),
        enterGap:(targetTime,work)=>this._enterGap(targetTime,()=>!work?.signal?.aborted&&(!work?.owns||work.owns())),
        sourceTime:(targetTime,clip)=>this._transport.sourceTime(targetTime,clip),
        requiresClip:clip=>this._needsClipActivation(clip),
        ensureClip:(clip,sourceTarget,resume,work)=>this._ensureClip(clip,sourceTarget,resume,work),
        isVirtual:()=>this._virtualTimeline(),
        seekVirtual:(targetTime,options)=>this._transport.seekVirtual(targetTime,options),
        timelineTime:(sourceTime,clip)=>this._transport.timelineTime({sourceTime,clip}),
      },
      player:{
        adapter:()=>getPlayerAdapter(),
        isNative:()=>this.mpvMode,
        configureNativeSeek:clip=>this._setMpvSeekProfile(clip),
        exactSeek:()=>this._mpvExactSeek,
        frameWindow:async(sourceTime,clip)=>{
          if(!clip) return null;
          // Index the actual visible source: a reverse proxy may have different
          // timestamps from the mother. Average FPS is never frame evidence.
          const url=this.mpvMode
            ? (this._mpvPath&&DESK?.fileURL?await DESK.fileURL(this._mpvPath):null)
            : (video.currentSrc||video.src);
          const adapter=getPlayerAdapter();
          const clock=adapter.sourceClock(url)||(this.mpvMode&&this._mpvPath?adapter.sourceClock(this._mpvPath):null);
          return sourceFrameWindow(url,sourceTime,clock);
        },
        presentationTarget:sourceTime=>Math.max(0,sourceTime-(this.mpvMode?this._mpvSeekOffset:0)),
        setPresentedSourceTime:sourceTime=>{
          // FPS-SYNC：core 已驗證最新請求與實際呈現；換檔會先撤銷舊 session。
          // 較新定位可完成仍在等待中間 time-pos 的來源切換。
          this._mpvSourceTransition?.presented(sourceTime);
          this._mpvTime=sourceTime;
        },
      },
      playback:{
        cancelScrubs:()=>AudioEngine.stopScrubs(),
        suspend:()=>this._suspendPlaybackForPresentation(),
        resume:()=>this._resumePlaybackAfterPresentation(),
        fail:result=>this._failPlaybackPresentation(result),
        commit:(running,detail)=>this._commitObservedPlaybackState(running,detail),
      },
      commitPresented:presentedTime=>this._commitPresentedTarget(presentedTime),
    });
    return this._presentationSession;
  },
  requestPresentation(targetTime){
    return this._ensurePresentationSession().request(targetTime);
  },
  // FPS-SYNC：HTML／native pixels、TC 與圖片計畫共用已確認且持續暫停的呈現格。
  withPresentedFrame(targetTime,capture){
    const ownsTarget=this.capturePlaybackTargetOwnership();
    const session=this._ensurePresentationSession();
    const adapter=getPlayerAdapter();
    const native=this.mpvPresenting();
    return session.withPresentedFrame(targetTime,details=>{
      const isCurrent=()=>details.isCurrent()&&ownsTarget()
        &&this._presentationSession===session&&getPlayerAdapter()===adapter
        &&this.mpvPresenting()===native&&!this.webCodecsTakeover();
      if(!isCurrent()) throw Object.assign(new Error('截圖的媒體已變更'),{name:'AbortError'});
      return capture({...details,adapter,isCurrent});
    },{timeoutMs:10000,tolerance:.45/getExactFps(State.fps||30)});
  },
  cancelPresentation(reason='cancelled'){
    this._cancelReverseStartup();
    this._presentationSession?.cancel(reason);
  },
  presentedTime(){
    // 來源切換中的 0 秒屬於新檔初始化，尚不是播放點上的實際畫格。
    if(this.mpvSourceTransitionPending() ||
      (this._reverseShuttleMuted && this._reverseProxyActive && !this._nativeReverse)) return null;
    return this._presentationSession?.presentedTime()??null;
  },
  presentationPending(){
    return !!this._presentationSession?.isPending();
  },
  playbackTransitionPending(){
    return !!this._presenterStart||!!this._presentationSession?.isPlaybackPending()
      ||this._nativeBufferingPending()
      ||!!(this._reverseStartup?.retried&&this._reverseStartup.owns());
  },
  _nativeBufferingPending(){
    if(this._nativeBuffering&&!this._nativeBuffering.owns())this._nativeBuffering=null;
    return !!this._nativeBuffering;
  },
  _nativeNeedsBuffering(){
    const state=getPlayerAdapter().nativePlaybackState?.();
    return !!state&&state.pause!==true&&(state.pausedForCache===true||state.coreIdle===true||state.seeking===true);
  },
  _holdNativeFollowers(){
    if(!this.playing||!this.mpvMode||this._gap||this._virtualTimeline()||this._nativeReverse
      ||(this._seqSwitching&&!this._presenterStart?.owns())||this.presentationPending())return;
    let work=this._nativeBuffering;
    if(!work?.owns()){
      const adapter=getPlayerAdapter(),clip=this._activeClip(),path=this._mpvPath;
      const sourceSessionId=adapter.nativePlaybackState?.()?.sourceSessionId;
      const ownsTarget=this.capturePlaybackTargetOwnership();
      work={resuming:false};this._nativeBuffering=work;
      work.owns=()=>this._nativeBuffering===work&&this.playing&&this.mpvMode&&!this._gap
        &&ownsTarget()&&getPlayerAdapter()===adapter&&this._activeClip()===clip&&this._mpvPath===path
        &&adapter.nativePlaybackState?.()?.sourceSessionId===sourceSessionId;
      const sourceTime=this.vTime(),time=clip?Seq.toTimeline(sourceTime,clip):sourceTime;
      this._transport.seek(time,{duration:State.duration,fps:State.fps,dropFrame:State.dropFrame});
    }
    work.resuming=false;
    // Stop only followers. Pausing mpv here would prevent its own buffering
    // recovery. Revoke a partly committed group before stopping its elements.
    this._playback.cancelStart({buffering:false});
    if(!work.owns())return;
    this.stopBufferSources();
    if(work.owns())this.stopElementSources();
  },
  _clearCoreIdleHoldTimer(){
    if(this._coreIdleHoldTimer){
      clearTimeout(this._coreIdleHoldTimer);
      this._coreIdleHoldTimer=null;
    }
  },
  _hasNativeClockFollowers(){
    if(this.tracks.some(track=>(track.kind==='element'||track.kind==='buffer')&&!track._srcHidden)) return true;
    const time=this.tlTime();
    return Seq.clipsAt(time).some(clip=>clip.reverse&&!clip.audioDetached&&!Seq.isStill(clip))
      ||this.externalAudioSources.some(asset=>asset.reverse&&this.externalAudio.sourceTime(asset.audioSrc,time)!=null);
  },
  _observeNativeBuffering({immediateCoreIdle=false}={}){
    if(this._nativeNeedsBuffering()){
      // The normal startup already waits for native readiness. A new buffer
      // pause during commit must also revoke elements already starting.
      if(this._presenterStart?.owns()&&this._presenterStart.phase!=='committing'){
        this._clearCoreIdleHoldTimer();return;
      }
      const state=getPlayerAdapter().nativePlaybackState?.();
      const coreIdleOnly=!!state&&state.coreIdle===true&&state.pausedForCache!==true&&state.seeking!==true;
      if(!immediateCoreIdle&&coreIdleOnly&&!this._nativeBuffering?.owns()){
        if(!this._coreIdleHoldTimer){
          this._coreIdleHoldTimer=setTimeout(()=>{
            this._coreIdleHoldTimer=null;
            if(this._nativeNeedsBuffering()){
              this._observeNativeBuffering({immediateCoreIdle:true});
              this._publishPreviewState();
            }
          },120);
        }
        return;
      }
      this._clearCoreIdleHoldTimer();
      this._holdNativeFollowers();return;
    }
    this._clearCoreIdleHoldTimer();
    const work=this._nativeBuffering;
    if(!work?.owns()){if(this._nativeBuffering===work)this._nativeBuffering=null;return;}
    if(work.resuming)return;
    if(!this._hasNativeClockFollowers()){
      this._nativeBuffering=null;return;
    }
    work.resuming=true;
    void this._startPresenterPlayback({pauseBeforePrepare:true,owns:work.owns,started:(sourceTime,time,prepared)=>{
      if(!work.owns())return;
      this._nativeBuffering=null;
      this._playback.startFollowers(sourceTime,time,prepared);
    }}).finally(()=>{
      if(this._nativeBuffering===work&&work.resuming&&!this._presenterStart?.owns()){
        work.resuming=false;
        if(!this._nativeNeedsBuffering()&&!this._hasNativeClockFollowers()) this._nativeBuffering=null;
      }
    });
  },
  presenterClockMoving(){
    return !!this.playing&&!this._seqSwitching&&!this.playbackTransitionPending();
  },
  liveWaveSourceTime(){
    if(!this.presenterClockMoving()||this._reverseShuttleMuted||State.muted) return null;
    const time=this.tlTime();
    if(this.seqOn()){
      const clip=this._activeClip();
      if(this.inGap()||!clip||(clip.audioSrc||(clip.primary?'video':''))!=='video') return null;
      // 同源 placement 共用原始聲道 analyser；疊合時仍有不同的母素材時鐘，
      // 不能把相加後的峰值寫進其中某一個來源桶。
      if(Seq.clipsAt(time).filter(item=>!Seq.isStill(item)&&!item.audioDetached).length!==1) return null;
    }
    if(this.externalAudioSources.some(asset=>this.externalAudio.sourceTime(asset.audioSrc,time)!=null)) return null;
    const sourceTime=this.vTime();
    return Number.isFinite(sourceTime)&&sourceTime>=0?sourceTime:null;
  },
  liveElementWaveTimes(sources){
    const times=new Map();
    if(!this.presenterClockMoving() || this._reverseShuttleMuted || State.muted) return times;
    const elements=new Map();
    for(const track of this.tracks){
      if(!sources.has(track.source) || track._srcHidden || track.kind!=='element') continue;
      const el=track.el;
      if(!el || el.paused || el.seeking || el.ended || el.readyState<2) continue;
      // Multiple channels of one element share a clock. Separate voices can
      // represent different placements of the same source at the same instant.
      if(elements.has(track.source) && elements.get(track.source)!==el) elements.set(track.source,null);
      else elements.set(track.source,el);
    }
    for(const [source,el] of elements){
      if(!el) continue;
      const time=getPlayerAdapter().sourceTime(el.currentTime,el.currentSrc||el.src);
      if(Number.isFinite(time) && time>=0) times.set(source,time);
    }
    return times;
  },
  observePresentedTimelineTime(time,source='unknown'){
    return this._ensurePresentationSession().observe(time,{source});
  },
  // FPS-SYNC（I4/I6）：mpv 只回報來源時間；播放狀態、時間域與呈現位置在此統一裁定。
  // media-loader 僅負責 intake ownership 與事件註冊，不解讀播放器的內部事件。
  observeMpvEvent(e){
    try{return this._observeMpvEvent(e);}finally{
      if(e.name!=='time-pos')this._publishPreviewState();
    }
  },
  _observeMpvEvent(e){
    if(e.event==='property-change'&&['paused-for-cache','core-idle','seeking'].includes(e.name)){
      this._observeNativeBuffering();return;
    }
    if(e.event==='disconnected'){
      const adapter=getPlayerAdapter();
      const ownsDisconnect=adapter.captureNativeDisconnect?.(e);
      if(!ownsDisconnect?.()||!this.mpvMode) return;
      const ownsTarget=this.capturePlaybackTargetOwnership();
      const virtualPlaying=(this._gap||this._virtualTimeline())&&!this.playbackTransitionPending();
      const session=virtualPlaying?null:this._ensurePresentationSession();
      const owns=()=>getPlayerAdapter()===adapter&&this.mpvMode&&(!session||this._presentationSession===session)
        &&ownsTarget()&&ownsDisconnect();
      // Gap/純音訊由虛擬時鐘與獨立音訊持續播放；失連不能打斷它們。
      if(session){
        session.observePlaybackState(false,{source:'mpv',reason:'error',owns});
        if(!owns()) return;
      }
      setStatus('mpv 連線中斷，按播放可重新連線','err',false,'按播放或點選字幕可重新連線');
      if(!owns()) return;
      showToast('mpv 連線中斷，按播放或點選字幕可重新連線');
      return;
    }
    if(e.event==='property-change'){
      if(e.name==='time-pos'&&e.data!=null){
        if(e.beforeSourcePositioning) return;
        // 間隙與純音訊播放頭使用虛擬時鐘，不能被舊來源的 time-pos 覆寫。
        const starting=this._presenterStart?.owns();
        // loadfile／方向尚未完成時維持原切換圍籬。只有已取得目前來源的
        // 起播 owner 可保存 ACK 等待期間前進的時鐘，供稍後聲音對齊。
        if((this._seqSwitching&&!starting) || this._gap || this._virtualTimeline()) return;
        // loadfile 的初始 0 秒不是呈現證據；等來源切換命中目標才採用。
        if(!this.acceptMpvSourceTime(e.data)) return;
        const prev=this._mpvTime; this._mpvTime=e.data;
        this._observeReverseStartup(e.data);
        if(starting) return;
        const clip=this.seqOn()?this._activeClip():null;
        const driverTimeline=this._transport.timelineTime({sourceTime:e.data,clip});
        // mpv 0.41 以 per-frame time-pos 觀測；presentation host 另需同一請求
        // 的 playback-restart/command ack，故此處不能直接提交命令目標。
        this.observePresentedTimelineTime(driverTimeline,'mpv');
        if(this.presentationPending?.()) return;
        const t=this._transport.observeSourceTime(e.data,{
          clip,playing:this.playing,fps:State.fps,dropFrame:State.dropFrame,
        });
        renderCurrentTimecode(t);
        $('seekBar').value=Math.round(t*1000);
        emit('media:playhead');
    emit('ticker:wake');
        if(Math.abs(e.data-prev)>0.5) window.dispatchEvent(new CustomEvent('mpv:seeked',{detail:driverTimeline}));
      }
      if(e.name==='pause'){
        const paused=!!e.data;
        // The verified unpause reply may arrive after the buffering properties.
        // Re-evaluate that snapshot without creating a new playback intent.
        if(!paused)this._observeNativeBuffering();
        if(this._seqSwitching || this.mpvSourceTransitionPending()) return;
        // 舊 suspend 的 property event 與新 play 的 IPC 回覆可交錯；
        // 使用者 pause 會先撤銷此 owner，真正 error/end-file 仍走終止流程。
        if(paused&&(this._presenterStart||(this._reverseStartup?.retried&&this._reverseStartup.owns()))) return;
        // 進入影片間隙／無影片時間軸是本層主動暫停 mpv，不能當使用者暫停。
        if(this._gap || this._virtualTimeline()) return;
        if(paused&&this.playing){
          const c=this.seqOn()?this._activeClip():null;
          if(c && Math.abs(this.vTime()-(c.reverse?c.in:c.out))<0.3 && (Seq.clipAt(Seq.clipEnd(c)+0.001)||Seq.nextAfter(Seq.clipEnd(c))||State.duration>Seq.clipEnd(c)+0.001)){
            this._mpvTime=c.reverse?c.in:c.out; this.seqContinueAtEnd(); return;
          }
          this.observePlayerPlaybackState(false,{source:'mpv',reason:'pause'});
        }
        // Native 視窗禁用輸入；pause=false 是本程式命令的觀察回覆，
        // 不能在使用者已 pause 後自行建立新的播放意圖。
      }
      if(e.name==='duration'&&Number.isFinite(e.data)&&e.data>0){
        // Only a verified query from the currently accepted native source may
        // extend the source duration. IPC can deliver an older session late.
        if(!getPlayerAdapter().ownsNativeSourceSession(e.sourceSessionId)) return;
        // activeClipId already points at the target while loadfile is pending;
        // an untagged property event can still belong to the previous source.
        // The matching loadfile reply supplies the target's duration below.
        // For a same-file placement switch there is no loadfile, however, and
        // the existing source can still send its only valid duration update.
        const durationClip=this.seqOn()?this._activeClip():null;
        const durationPath=durationClip?this._clipPreviewPath(durationClip):null;
        if(this._seqSwitching&&(!durationPath||!this._mpvPath||this._mpvPath!==durationPath)) return;
        if(this.mpvSourceTransitionPending()){
          const owner=this._mpvTransitionDurationOwner;
          if(owner&&owner.clip===durationClip&&owner.path===this._mpvPath&&!this._gap&&!this._reverseProxyActive
            &&owner.sessionId===e.sourceSessionId) this._mpvTransitionDurationPending={owner,event:e};
          return;
        }
        if(this._reverseProxyActive||(durationClip&&this._mpvPath!==durationClip.path)) return;
        // ffprobe 已知的母素材片長不可被 mpv 載入初期或暫存 Proxy 的較短值縮掉。
        const c=durationClip;
        const duration=Math.max(e.data,c?.dur||0,this.seqOn()?0:this._mpvDuration||0);
        this._mpvDuration=duration;
        if(this.seqOn()){ if(c) Seq.observeSourceDuration(c,duration); }
        else if(!this._virtualTimeline()){ State.duration=duration; emit('duration:known'); }
      }
    }
    if(e.event==='end-file'&&this.mpvMode){
      // 主動停住的 mpv 舊 end-file 不可停止間隙或無影片虛擬播放頭。
      if(this._gap || this._virtualTimeline()) return;
      if(e.reason==='error'){
        const clip=this._activeClip(),adapter=getPlayerAdapter();
        if(!adapter.ownsNativeSourceSession(e.sourceSessionId))return;
        const ownsTarget=this.capturePlaybackTargetOwnership(),target=this.displayTime();
        const record=clip&&!clip.reverse?this._previewSources?.get(clipSourceFingerprint(clip)):null;
        if(record&&!record.failed&&record.assets.proxy!==clip.path&&adapter.ownsNativeSourcePath(record.assets.proxy)){
          this._previewSources.setFailed(record,true);
          if(ownsTarget()&&adapter.ownsNativeSourceSession(e.sourceSessionId)&&this._activeClip()===clip){
            this.cancelPresentation('preview-source-failed');
            void this.seek(target,{resumePlayback:this.playing});
          }
          return;
        }
        if(this._seqSwitching||this.mpvSourceTransitionPending())return;
        this._mpvPath=null; // A subsequent Play must reload this failed entry.
        this.observePlayerPlaybackState(false,{source:'mpv',reason:'error'});
        if(!ownsTarget())return;
        setStatus('mpv 播放失敗，按播放可重試','err',false,e.file_error||'目前影片段讀取或解碼失敗'); showToast('mpv 播放此影片段失敗，按播放可重試');
        return;
      }
      if(this._seqSwitching||this.mpvSourceTransitionPending())return;
      const c=this.seqOn()?this._activeClip():null;
      if(c && this.playing){ this._mpvTime=c.reverse?c.in:c.out; if(this.seqContinueAtEnd()) return; }
      this.observePlayerPlaybackState(false,{source:'mpv',reason:'end-file'});
    }
  },
  resetPresentationSession(reason='media-reset'){
    this._playback.cancelStart();
    this._cancelReverseStartup();
    this._presentationSession?.reset(reason);
    this._presentationSession=null;
  },
  reportWebCodecsPresentation(presentedTimelineTimes){
    return this._presentationSession?.reportWebCodecsPresentation(presentedTimelineTimes)??false;
  },
  _commitPresentedTarget(targetTime){
    const committed=this._transport.seek(targetTime,{
      duration:State.duration,fps:State.fps,dropFrame:State.dropFrame,
    });
    renderCurrentTimecode(committed);
    const seekBar=$('seekBar'); if(seekBar) seekBar.value=Math.round(committed*1000);
    window.dispatchEvent(new CustomEvent('mpv:seeked',{detail:committed}));
    emit('media:playhead');
    emit('ticker:wake');
    if(this._deferredInitialAudioIngest) queueMicrotask(this._deferredInitialAudioIngest);
    return committed;
  },
  /* 預覽淡出入黑「黑暗程度」0..1：依最上層片段的淡入/淡出與該視訊軌透明度計算（間隙本就是黑，回 0 不另疊） */
  previewFadeDarkness(){
    if(!this.seqOn() || this._gap) return 0;
    const c = this._activeClip(); if(!c) return 0;
    const t = this.displayTime();
    // 時間域轉換由 image-compositor-engine.js 的 fadeAlphaAtTimeline() 共用 shared/clip-fade.cjs；這裡原本內聯了一份相同的算式。
    let vis = fadeAlphaAtTimeline(c, t);
    const vt = State.videoTracks[c.vtrack || 0];
    if(vt && vt.opacity != null && vt.opacity < 1) vis *= Math.max(0, vt.opacity);
    return clamp(1 - vis, 0, 1);
  },
  /* 每幀套用預覽淡出入黑：原生用黑幕 opacity；mpv 用 brightness（-100＝最暗，僅在變動時送 IPC） */
  applyPreviewFade(){
    const ov = $('previewFade');
    // WebCodecs 真合成呈現中（WCPreview 每幀設旗標）：淡變/透明度已由 canvas 逐層 alpha 承擔，
    // 黑幕與 mpv brightness 都歸零否則雙重變暗（mpv 模式下 WC 接管時 mpv 視窗已隱藏）。
    if(this._wcComposited){
      if(ov && ov.style.opacity !== '0') ov.style.opacity = '0';
      if(this._mpvBright){ this._mpvBright = 0; try{ getPlayerAdapter()?.brightness(0); }catch(e){} }
      return;
    }
    const d = this.previewFadeDarkness();
    if(this.mpvMode){
      const b = Math.round(-100 * d);
      if(b !== this._mpvBright){ this._mpvBright = b; try{ getPlayerAdapter()?.brightness(b); }catch(e){} }
      if(ov && ov.style.opacity !== '0') ov.style.opacity = '0';
    }else{
      if(ov){ const sv = d.toFixed(3); if(ov.style.opacity !== sv) ov.style.opacity = sv; }
      if(this._mpvBright){ this._mpvBright = 0; try{ getPlayerAdapter()?.brightness(0); }catch(e){} }
    }
  },
  /* 依 clip 切換「可聽見」的音軌集合：clip 綁定的（'video' 或 'clip:*'）只留當前 clip，
     ext-*（外部參考音檔）不受影響、永遠跟時間軸。
     audioSrc：同一來源檔切割出的片段共用同一組音軌（'video'＝主媒體、'clip:<原始id>'＝加入的影片） */
  /* 音源 srcId 在時間軸時間 t 的來源時間（取該音源於 t 作用中的片段）；無則 null */
  _srcLocalT(srcId, t){
    for(const cl of State.clips){
      const s = cl.audioSrc || (cl.primary ? 'video' : ('clip:' + cl.id));
      if(s === srcId && Seq.isActiveAt(cl, t) && !cl.audioDetached && !Seq.isStill(cl)) return Seq.toSource(t, cl);
    }
    return null;
  },
  /* seek 時把各 clip 綁定 element 音軌同步到【自己音源】的來源時間（疊合時各段 offset 不同，不能一律用 active 的 local） */
  /* 原生主影片（source 'video' 僅有 native 音軌、無獨立 element/buffer）疊合試聽用的獨立播放器：
     建一個 <audio> 載入主影片檔、接進混音圖。重疊時 native 會被其他片段 element 的 activeMix 抑制而消失，
     改用此獨立播放器播主影片聲音（見 _applyClipAudio 的 _srcHidden 判定；MXF 等已有獨立音軌者不建）。 */
  _ensureAltPrimaryEl(){
    if(!AudioEngine.isReady) return null;
    const pri = Seq.primary(); const url = pri && pri.web && pri.web.url; if(!url) return null;
    if(this.tracks.some(t => !t._altPrimary&&(t.source||'video')==='video'&&(t.kind==='element'||t.kind==='buffer'))){
      this._disposeAltPrimaryAudio(); return null; // 聲道快取已接管，不可再播兩份主影片。
    }
    const fingerprint=clipSourceFingerprint(pri);
    const prior=this._altPrimaryAudio;
    if(prior?.fingerprint===fingerprint&&prior.tracks.every(track=>this.tracks.includes(track))) return prior.tracks[0];
    this._disposeAltPrimaryAudio();
    let group=null;
    try{
      const el = new Audio(); setMediaElementSource(el,url); el.preload='auto';
      const operation=this._assetOperation(null,{kind:'primary-overlap',fingerprint});
      group={el,node:null,fingerprint,tracks:[],ready:null};
      this._altPrimaryAudio=group;
      const node = AudioEngine.createMediaElementSource(el);
      group.node=node;
      // Chromium 的 native primary 是 L/R 監聽；每個聲道仍沿用母素材的配線座標。
      const native=this.tracks.filter(track=>track.kind==='native'&&(track.source||'video')==='video');
      const descriptors=native.length?native.map(track=>({sourceStream:track.sourceStream,sourceChannel:track.sourceChannel})):
        AudioPipeline.registerSource(pri,[],2);
      group.tracks=this._splitToChannelTracks(node,'video',el,2,pri,descriptors).map((track,index)=>({
        ...track,_altPrimary:true,_srcHidden:true,
        muted:!!(native[index]?.muted??pri.muted),solo:!!native[index]?.solo,volume:native[index]?.volume??1,
      }));
      this.tracks.push(...group.tracks);
      group.ready=()=>{
        if(this._altPrimaryAudio!==group||!this._ownsAssetOperation(operation)||!this._sourceStillReferenced(pri)) return;
        if(!this.playing||!group.tracks.some(track=>!track._srcHidden&&this.trackAudible(track))) return;
        this.startElementSources(this.vTime(),this.tlTime());
      };
      el.addEventListener('canplay',group.ready,{once:true});
      return group.tracks[0];
    }catch(e){ this._disposeAltPrimaryAudio(); console.warn('altPrimary', e); return null; }
  },
  _disposeAltPrimaryAudio(){
    const group=this._altPrimaryAudio;
    this._altPrimaryAudio=null;
    if(!group) return;
    group.el?.removeEventListener('canplay',group.ready);
    this.tracks=this.tracks.filter(track=>!group.tracks.includes(track));
    this._disposeMediaElement(group.el);
    for(const track of group.tracks){ try{track.gain?.disconnect();track.analyser?.disconnect?.();}catch(error){} }
    try{group.node?.disconnect();}catch(error){}
  },
  _applyClipAudio(c, t){
    const src = c.audioSrc || (c.primary ? 'video' : ('clip:' + c.id));
    this.activeSource = src;
    // 疊合試聽：所有在該時間點【作用中】的片段音源都可聽（不只最上層），其餘才靜音。
    const tt = (t != null) ? t : (this.seqOn() ? Seq.toTimeline(this.vTime(), c) : this.vTime());
    const act = Seq.clipsAt(tt);
    // 解除影音連結後，影片畫面仍在序列中，但其原始音軌不可再出聲；獨立建立的
    // ext-* 音訊素材會按自己的 placement 播放。相同來源的切割段會一併設為
    // audioDetached，避免共用的 Web Audio source 在某一段又意外恢復聲音。
    const audible = new Set();
    for(const cl of act){
      if(!cl.audioDetached&&!Seq.isStill(cl)) audible.add(cl.audioSrc || (cl.primary ? 'video' : ('clip:' + cl.id)));
    }
    // 原生主影片處於重疊時 → 用獨立 <audio> 播其聲音（native 會被 activeMix 抑制）
    const videoOverlap = audible.has('video') && (act.filter(cl=>!cl.audioDetached&&!Seq.isStill(cl)).length > 1
      ||act.some(cl=>(cl.audioSrc||'video')==='video'&&(cl.fadeIn||cl.fadeOut)));
    if(videoOverlap) this._ensureAltPrimaryEl();
    for(const tr of this.tracks){
      if(tr._altPrimary){ tr._srcHidden = !videoOverlap; continue; }
      const s = tr.source || 'video';
      // 替代群組接管同一來源：native 是目前畫面元素，不能因 Solo 再播第二份。
      if(tr.kind==='native'&&s==='video'&&videoOverlap&&this._altPrimaryAudio){ tr._srcHidden=true; continue; }
      if(s === 'video' || s.startsWith('clip:')) tr._srcHidden = !audible.has(s);
    }
    this.syncMuteState(); notifyAudioTracks();
  },
  _enterGap(t,owns=()=>true){
    this._transport.enterGap(t,{running:this.playing});
    this.activeClipId = null;
    this._applyClipRate(null);
    if(!owns()) return;
    if(this.mpvMode) getPlayerAdapter().direction('forward').catch(()=>{});
    this.stopElementSources(); if(!owns()) return;
    this.stopBufferSources(); if(!owns()) return;
    if(this.mpvMode){
      getPlayerAdapter()?.pause().catch(()=>{}); if(!owns()) return;
      emit('mpv:sync'); // _syncMpvPanel 依 Media._gap 隱藏 mpv
    }else if(video.hasAttribute('src')){
      try{ video.pause(); }catch(e){}
      if(!owns()) return;
      video.style.visibility='hidden';
    }
  },
  _leaveGap(){
    this._transport.leaveGap();
    if(!this.mpvMode) video.style.visibility = '';
    emit('mpv:sync');
  },
  _sameMediaUrl(a, b){
    if(!a||!b) return false;
    if(a===b) return true;
    try{ return new URL(a).href===new URL(b).href; }catch(_){ return false; }
  },
  _syncClipProxyUrl(clip, url){
    if(!clip||!url) return;
    clip.proxyUrl=url;
    const fp=clipSourceFingerprint(clip);
    if(fp){
      for(const item of State.clips){
        if(clipSourceFingerprint(item)===fp) item.proxyUrl=url;
      }
    }
    emit('ticker:wake');
  },
  _htmlPreviewSwitchable(clip){
    return !this.mpvMode&&!!DESK&&!!clip?.path&&!!clip.web?.originalUrl;
  },
  _clipPreviewUrl(clip){
    if(!clip) return null;
    const record=!clip.reverse&&State.previewMode!=='original'?this._previewSources?.get(clipSourceFingerprint(clip)):null;
    if(record&&!record.failed&&record.assets?.proxyUrl) return record.assets.proxyUrl;
    return clip.web?.originalUrl||clip.web?.url||null;
  },
  _clipPreviewPath(clip){
    if(!clip?.reverse) return this._forwardPreviewPath(clip);
    return this._reverseProxySourcePath===clip.path ? this._reverseProxyPath : null;
  },
  _forwardPreviewPath(clip){
    const record=clip&&State.previewMode!=='original'?this._previewSources?.get(clipSourceFingerprint(clip)):null;
    return record&&!record.failed?record.assets.proxy:clip?.path||null;
  },
  _needsClipActivation(clip){
    if(clip.id!==this.activeClipId||this._gap)return true;
    if(!this.mpvMode){
      const url=this._clipPreviewUrl(clip);
      return !!url&&!this._sameMediaUrl(url,video.currentSrc||video.src);
    }
    const path=this._clipPreviewPath(clip);
    return !!clip.path&&(path!==this._mpvPath||!getPlayerAdapter().ownsNativeSourcePath?.(path));
  },
  /* 把播放器對到指定 clip 的來源時間（必要時換檔）。resume=切換後是否續播 */
  async _ensureClip(c, localT, resume,work={}){
    const seekVersion=work.seekVersion??this._seekIntentVersion;
    const currentRequest=()=>seekVersion===this._seekIntentVersion&&!work.signal?.aborted&&(!work.owns||work.owns());
    if(!currentRequest())return;
    if(this._seqSwitching){
      const switching=this._seqSwitchSettled;
      if(switching) await switching;
      if(!currentRequest()||!State.clips.includes(c)) return;
      return this._ensureClip(c,localT,resume,{...work,seekVersion});
    }
    if(!currentRequest()||!State.clips.includes(c)) return;
    if(Seq.isStill(c)) return; // 靜態視覺由圖片疊層呈現，不經過播放引擎
    // 防禦自癒：若視訊片段 path 被誤寫為純音訊 wav，自 _originalPath 或 State.mediaPath 還原視訊路徑
    if(c.type !== 'audio' && typeof c.path === 'string' && c.path.toLowerCase().endsWith('.wav')){
      const restorePath = (c._originalPath && !c._originalPath.toLowerCase().endsWith('.wav'))
        ? c._originalPath
        : (State.mediaPath && !State.mediaPath.toLowerCase().endsWith('.wav') ? State.mediaPath : null);
      if(restorePath){
        c.path = restorePath;
      }
    }
    if(this.mpvMode && c.reverse && !await this.prepareClipReverse(c)){
      setStatus(`無法準備「${c.name}」的反轉預覽`,'err');
      showToast(`無法準備「${c.name}」的反轉預覽`);
      return;
    }
    if(c.reverse && !await this.prepareClipReverseAudio(c)) return;
    if(!currentRequest()||!State.clips.includes(c)) return;
    let previewPath=this.mpvMode?this._clipPreviewPath(c):null;
    this._setMpvSeekProfile(c);
    // 不保存開始載入那一刻的 play/pause；完成時必須重新讀最新意圖。
    // requestPlayback 明確傳 false，確保畫格證明到達前永不偷跑。
    const shouldResume=()=>resume!==false&&this.playing&&
      (this._presentationSession?.playbackIntent?.()??true);
    const htmlUrl=!this.mpvMode?this._clipPreviewUrl(c):null;
    const activeSourceReady=this.mpvMode
      ?(!c.path||(this._mpvPath===previewPath&&getPlayerAdapter().ownsNativeSourcePath?.(previewPath)))
      :(!htmlUrl||this._sameMediaUrl(htmlUrl,video.currentSrc||video.src));
    const rejectDirection=()=>{
      this.activeClipId=null;
      this.pause({seekOnPause:false});
      setStatus(`無法設定影片段「${c.name}」的播放方向`,'err');
    };
    if(this.activeClipId===c.id&&!this._gap&&activeSourceReady){
      this._applyClipRate(c);
      const direction=this.mpvMode?await getPlayerAdapter().direction(c.reverse?'backward':'forward').catch(()=>false):true;
      if(!currentRequest()||!State.clips.includes(c))return;
      if(direction===false){rejectDirection();return;}
      if(this.mpvMode)this._playerSeekSource(localT);
      else{
        try{
          const pending=getPlayerAdapter().seekElement(video,localT,{signal:work.signal,owns:currentRequest});
          if(pending)await pending;
        }
        catch(error){if(error.name!=='AbortError')throw error;return;}
      }
      if(currentRequest())this.syncMuteState();return;
    }
    const projectOperation=this._assetOperation(null,{kind:'sequence-switch',id:c.id});
    const switchToken=Object.freeze({projectOperation,clip:c});
    const owns=()=>currentRequest()&&this._seqSwitchToken===switchToken&&this._ownsAssetOperation(projectOperation)&&
      State.clips.includes(c)&&this.activeClipId===c.id;
    this._seqSwitchToken=switchToken;
    this._seqSwitching = true;
    let settleSwitch;
    const switchSettled=new Promise(resolve=>{ settleSwitch=resolve; });
    this._seqSwitchSettled=switchSettled;
    this._resolveSeqSwitch=settleSwitch;
    let retryIfSuperseded=true;
    const abortSwitch=()=>{
      if(this._seqSwitchToken===switchToken){this._seqSwitchToken=null;this._seqSwitching=false;}
      settleSwitch();
      if(this._seqSwitchSettled===switchSettled){this._seqSwitchSettled=null;this._resolveSeqSwitch=null;}
    };
    work.signal?.addEventListener('abort',abortSwitch,{once:true});
    try{
      if(!currentRequest())return;
      this.activeClipId = c.id;
      this._leaveGap();
      this.stopBufferSources(); // buffer 音軌隸屬 primary：換段先停，resume 時依 _srcHidden 決定是否重啟
      const _tl = Seq.toTimeline(localT, c);
      if(resume===true)this._transport.seek(_tl,{duration:State.duration,fps:State.fps,dropFrame:State.dropFrame});
      if(!this._playback.prepareClip(c,_tl,owns,{force:true})) return;
      if(this.mpvMode){
        if(c.path){
          const adapter=getPlayerAdapter();
          if(!adapter.isAvailable){
            retryIfSuperseded=false;
            setStatus(`mpv 無法載入「${c.name}」`, 'err',false,'播放器未連線');
            showToast(`mpv 無法載入影片段「${c.name}」（播放器未連線）`);
            this._enterGap(_tl);
            return;
          }
          this.stopElementSources();
          if(this._mpvPath !== previewPath || !adapter.ownsNativeSourcePath?.(previewPath)){
            const catalog=this._previewSources;
            const record=!c.reverse&&previewPath!==c.path?catalog?.get(clipSourceFingerprint(c)):null;
            // Reconnecting to the same path starts a new child at zero. Until
            // this activation commits, Play must obtain a frame at the playhead.
            if(this._mpvPath===previewPath)this._mpvPath=null;
            const load=path=>adapter.loadfile(path).catch(error=>({ok:false,error}));
            let r=await load(previewPath);
            if(!owns()) return;
            // Only this request may retire the Proxy it actually tried. The next
            // seek uses the mother until the user retries or a new generation arrives.
            if((!r||r.ok===false)&&record&&record.assets.proxy===previewPath&&catalog.get(record.key)===record){
              catalog.setFailed(record,true);
              if(!owns())return;
              previewPath=c.path;
              this._setMpvSeekProfile(c);
              r=await load(previewPath);
              if(!owns())return;
            }
            if(!r || r.ok === false){
              retryIfSuperseded=false;
              this._mpvPath=null;
              const reason=r?.error?.message||'請確認檔案可讀取，再按播放重試';
              this._failPlaybackPresentation({status:'failed',message:`mpv 無法載入「${c.name}」`,detail:reason});
              if(!owns())return;
              showToast(`mpv 無法載入影片段「${c.name}」：${reason}`);
              if(owns())this._enterGap(_tl);
              return;
            }
            if(getPlayerAdapter()!==adapter || !adapter.ownsNativeSourcePath?.(previewPath)) return;
            // FFprobe supplied c.dur at intake. A newly loaded mpv source may
            // report a provisional shorter duration; preserve the known end.
            if(r && r.duration && !c.reverse&&previewPath===c.path) Seq.observeSourceDuration(c, maxKnownSourceDuration(c.dur,r.duration));
            this._mpvPath = previewPath;
            emit('mpv:sync'); // A recreated native window needs the current viewport and occluders.
            if(!owns())return;
          }
          this._reverseProxyActive=!!c.reverse;
          this._mpvTime = localT;
          this._applyClipRate(c);
          const direction=await getPlayerAdapter().direction(c.reverse?'backward':'forward').catch(()=>false);
          if(!owns()) return;
          if(direction===false){retryIfSuperseded=false;rejectDirection();return;}
          this._seekMpv(localT).catch(()=>{});
          // 換檔也沿用來源控制與替代聲音的同一判準，不能覆寫已持久化的靜音。
          this.syncMuteState();
          emit('mpv:refreshSubs'); // 換 clip 後字幕需以新映射重擠（app.js 會做 offset 位移）
          if(shouldResume()){
            const started=await this._startPresenterPlayback({owns:()=>owns()&&shouldResume(),clip:c,
              started:(sourceTime,timelineTime,prepared)=>this._playback.startFollowers(sourceTime,timelineTime,{...prepared,owns,buffers:false})});
            if(started!==true){if(started===false)retryIfSuperseded=false;return;}
          }
          else getPlayerAdapter().pause().catch(()=>{});
        }
      } else {
        let url = htmlUrl;
        const catalog=this._previewSources;
        const record=!c.reverse&&url&&!this._sameMediaUrl(url,c.web?.originalUrl)?catalog?.get(clipSourceFingerprint(c)):null;
        if(url && !this._sameMediaUrl(video.currentSrc||video.src,url)){
          this.stopElementSources();
          await activateHtml5Transport(video);
          if(!owns()) return;
          setMediaElementSource(video,url);
          let metadata=await waitForOwnedMediaMetadata(video,{owns,timeoutMs:8000});
          if(!owns()) return;
          if(metadata!=='ready'&&record&&this._sameMediaUrl(record.assets?.proxyUrl,url)&&catalog.get(record.key)===record&&c.web?.originalUrl){
            catalog.setFailed(record,true);
            if(!owns()) return;
            url=c.web.originalUrl;
            setMediaElementSource(video,url);
            metadata=await waitForOwnedMediaMetadata(video,{owns,timeoutMs:8000});
            if(!owns()) return;
          }
          if(metadata!=='ready'){
            retryIfSuperseded=false;
            setStatus(`無法載入影片段「${c.name}」`,'err',false,`metadata ${metadata}`);
            showToast(`無法載入影片段「${c.name}」（metadata ${metadata}）`);
            try{ video.pause(); video.removeAttribute?.('src'); video.src=''; video.load?.(); }catch(error){}
            this._enterGap(_tl);
            return;
          }
          const isProxy=!!record&&!record.failed&&this._sameMediaUrl(url,record.assets?.proxyUrl);
          const resolvedUrl=video.currentSrc||video.src||url;
          if(c.web?.originalUrl){
            const fp=clipSourceFingerprint(c);
            for(const item of State.clips){
              if(clipSourceFingerprint(item)!==fp||!item.web?.originalUrl) continue;
              const nextWeb={url:resolvedUrl,originalUrl:item.web.originalUrl};
              if(isProxy) nextWeb.previewKind='proxy';
              item.web=nextWeb;
            }
          }
          if(video.duration&&!isProxy) Seq.observeSourceDuration(c, maxKnownSourceDuration(c.dur,getPlayerAdapter().sourceDuration(video.duration,resolvedUrl)));
        }
        if(!owns()) return;
        // Chromium resets playbackRate when src changes. Read the current rate
        // after metadata so a choice made while loading also reaches this clip.
        this._applyClipRate(c);
        this.syncMuteState();
        const ownsSeek=()=>owns()&&(resume!==true||shouldResume());
        try{
          const pending=getPlayerAdapter().seekElement(video,localT,{signal:work.signal,owns:ownsSeek});
          if(pending)await pending;
        }
        catch(error){
          if(error.name!=='AbortError'&&owns()){
            retryIfSuperseded=false;
            setStatus(`無法定位影片段「${c.name}」`,'err',false,error?.message||String(error));
            showToast(`無法定位影片段「${c.name}」`);
            this.pause({seekOnPause:false});
          }
          return;
        }
        if(!ownsSeek())return;
        if(shouldResume()){
          const started=await this._startPresenterPlayback({owns:ownsSeek,clip:c,
            started:(sourceTime,timelineTime,prepared)=>this._playback.startFollowers(sourceTime,timelineTime,{...prepared,owns:ownsSeek})});
          if(started!==true){if(started===false)retryIfSuperseded=false;return;}
        }
        else { try{ video.pause(); }catch(e){} }
      }
      if(owns()) emit('render:videoSub');
    } finally {
      work.signal?.removeEventListener('abort',abortSwitch);
      if(this._seqSwitchToken===switchToken){
        const retryCurrentTimeline=retryIfSuperseded&&!owns()&&currentRequest()&&this._ownsAssetOperation(projectOperation);
        const retryAt=this.displayTime();
        this._seqSwitchToken=null;
        this._seqSwitching=false;
        if(retryCurrentTimeline){
          if(this.activeClipId===c.id) this.activeClipId=null;
          queueMicrotask(()=>{
            if(!this._seqSwitching&&this.seqOn()) this.seek(retryAt);
          });
        }
      }
      settleSwitch();
      if(this._seqSwitchSettled===switchSettled){
        this._seqSwitchSettled=null;
        this._resolveSeqSwitch=null;
      }
    }
  },
  _setMpvSeekProfile(clip){
    const preview=this._clipPreviewPath(clip),proxy=!!preview&&preview!==clip?.path;
    this._mpvExactSeek=!proxy&&!!clip?.mpvExactSeek;
    this._mpvSeekOffset=proxy?0:Math.max(0, Number(clip?.mpvSeekOffset)||0);
  },
  _seekMpv(time){
    const clip=this._activeClip();
    const bounded=clip?.reverse?Math.min(time,clip.out-0.5/getExactFps(clip.fps||State.fps||30)):time;
    const target=Math.max(0, bounded-this._mpvSeekOffset);
    if(this.mpvMode && target!==time) return getPlayerAdapter()?.seek(target,{exact:this._mpvExactSeek,subtitleTarget:time});
    return getPlayerAdapter()?.seek(target, this._mpvExactSeek ? { exact:true } : undefined);
  },
  _playerSeekSource(s){
    if(this.mpvMode){ this._mpvTime = s; this._seekMpv(s).catch(()=>{}); }
    else if(video.hasAttribute('src')){ void getPlayerAdapter().seek(s).catch(()=>{}); }
  },
  /* 播放中的每幀檢查（rafLoop 呼叫）：段尾切換 / 間隙進出 / 序列結尾停止 */
  /* video 'ended'（原生模式段尾）：序列還有後續 → 立即推進並回 true（呼叫端不 pause） */
  /* 第一支影片載入完成時登錄為 primary clip（reset() 已清空舊序列） */
  _registerPrimary(meta,projectRestore=null){
    // 已開啟的 v3 專案會在 ProjectLoadSession 的 restore plan 保留片段幾何；
    // 主片段需沿用其 audioSourceId，否則重新載入後原本設定的聲道路由會找不到來源。
    // 尚未交接的原文留在 plan；每筆成功發布後即歸 runtime／History，
    // 不能因後續慢 probe 被撤銷而移除使用者已編輯的片段。
    const pending=[...(projectRestore?.pendingClips?.()||[])];
    const pendingPrimary=pending.find(x=>x?.primary)||pending.find(x=>x?.path&&x.path===meta.path)||pending.find(x=>x?.name&&x.name===meta.name)||null;
    const projectRelink=projectRestore?.consumeMediaRelink?.()===true;
    const audioSourceId=meta.audioSourceId||pendingPrimary?.audioSourceId||makeAudioSourceId();
    const c = Seq.add({ ...meta, ...audioLimiterSnapshot(pendingPrimary), primary: true, audioSrc: 'video', audioSourceId, audioDetached:!!pendingPrimary?.audioDetached, locked:!!pendingPrimary?.locked, offset: 0 });
    const restoreSequenceVersion=this._sequenceEditVersion;
    const restoreBaseOwns=()=>
      (!projectRestore?.owns||projectRestore.owns())&&
      this._sequenceEditVersion===restoreSequenceVersion&&
      this._sourceStillReferenced(c);
    const restoreOperation=this._assetOperation(null,{kind:'project-clip-restore',id:c.id},restoreBaseOwns);
    const restoreOwns=()=>this._ownsAssetOperation(restoreOperation);
    this._noVideoTimeline = false;
    this.activeClipId = c.id;
    this._restorePreservedImageTimeline();
    // 開啟專案時還原其餘 clip（桌面：同一路徑且同 audioSourceId 的切割片段共用資源、只 ingest 一次）
    const pend = pending;
    const restoredProjectClips=[];
    const rememberTransactionClip=(clip,saved)=>{
      if(clip) restoredProjectClips.push(clip);
      if(clip) projectRestore?.materializeClip?.(saved,clip);
      if(clip&&restoreOwns()) emit('media:projectClipRestored',{clips:[Seq.persistentMetadata(clip)]});
      return clip;
    };
    // materializeClip 已把這筆 placement 交給 runtime／History，使用者可立即
    // 編輯或刪除。失權只能清理本次 await 晚到、尚未交接的實體。
    const discardUnpublishedClip=clip=>{
      if(clip?.id&&Seq.byId(clip.id)===clip) this.removeClip(clip.id);
    };
    if(!projectRestore||projectRelink) restoredProjectClips.push(c);
    let pendingRestore=Promise.resolve();
    const pri = pendingPrimary;
    if(pri){
      preserveRestoredSourceDuration(c,pri,meta.dur);
      // 首段幾何不論 desktop/browser 都要先回到專案快照；後者無法自動重開
      // 所有本機 File，但至少不會在使用者重新選回主檔時遺失 trim/offset/track。
      c.in = pri.in ?? 0; c.out = Math.min(pri.out ?? c.dur, c.dur); c.offset = pri.offset ?? 0;
      c.vtrack = pri.vtrack || 0; c.fadeIn = pri.fadeIn || 0; c.fadeOut = pri.fadeOut || 0;
      if (pri.muted != null) c.muted = pri.muted;
      c.audioDetached=!!pri.audioDetached; c.locked=!!pri.locked;
      Seq.restoreMetadata(c,{...c,...pri,in:c.in,out:c.out,offset:c.offset});
      Seq.sort(); Seq.recomputeDuration();
    }
    this._applyClipRate(c);
    if(projectRestore&&restoreOwns()){
      projectRestore.materializeClip?.(pri,c);
      emit('media:projectClipRestored',{clips:[Seq.persistentMetadata(c)]});
    }
    if(DESK && Array.isArray(pend)){
      if(pri&&!restoredProjectClips.includes(c)) restoredProjectClips.push(c);
      pendingRestore=(async()=>{
        // 同一實體檔可被使用者匯入成兩個獨立媒體 asset；它們的路由必須保持分開。
        // 舊專案尚無 audioSourceId 時才退回 path-only 相容鍵。
        const resourceKey=item=>{
          const path=String(item?.path||'');
          const sourceId=typeof item?.audioSourceId==='string'?item.audioSourceId.trim():'';
          return path+'\u0000'+(sourceId?'asset:'+sourceId:'legacy');
        };
        const made = new Map(); if(c.path) made.set(resourceKey(pri||c), c);
        const remaining=[];
        for(const pc of pend){
          if(!restoreOwns()) return;
          if(pc === pri) continue;
          if(!pc.path){ remaining.push(pc); continue; }
          // 圖片是靜態視覺疊層，不可走 addClipDesktop（它會以 ffprobe 當成
          // 影片，因而在重開專案時遺失）。每一個圖片 placement 都要獨立
          // 重建，才能保留自己的裁切時間、大小與位置。
          if(pc.type==='image'){
            const image=await this.addImageDesktop(pc.path,{...pc,_restore:true},restoreOperation).catch(()=>null);
            if(!restoreOwns()){
              discardUnpublishedClip(image);
              return;
            }
            if(image) rememberTransactionClip(image,pc); else remaining.push(pc);
            continue;
          }
          const key=resourceKey(pc);
          const base = made.get(key);
          if(base){ // 同一 asset 的切割片段：直接建 clip 共用資源
            const metadata=Seq.persistentMetadata(pc); delete metadata.id;
            const sourceDuration=Seq.sourceDuration(base);
            const savedDuration=Number(pc.dur);
            const pieceDuration=Number.isFinite(savedDuration)&&savedDuration>0&&savedDuration<=sourceDuration?savedDuration:sourceDuration;
            const piece = Seq.add({ ...metadata,name: pc.name || base.name, path: base.path, web: base.web || null,
              dur: pieceDuration, fps: base.fps || 0, peaks: base.peaks, vtrack: pc.vtrack || 0,
              mpvExactSeek:!!base.mpvExactSeek, mpvSeekOffset:base.mpvSeekOffset || 0,
              audioSrc: base.audioSrc || ('clip:' + base.id),
              audioSourceId: base.audioSourceId || pc.audioSourceId || makeAudioSourceId(),
              audioDetached:!!pc.audioDetached, locked:!!pc.locked, ...audioLimiterSnapshot(pc),
              fadeIn: pc.fadeIn || 0, fadeOut: pc.fadeOut || 0,
              in: pc.in ?? 0, out: Math.min(pc.out ?? pieceDuration, pieceDuration), offset: pc.offset ?? undefined });
            Seq.inheritSourceDuration(base,piece);
            if(pc.offset != null) piece.offset = pc.offset;
            rememberTransactionClip(piece,pc);
          } else {
            const added = await this.addClipDesktop(pc.path, pc, restoreOperation).catch(()=>null);
            if(!restoreOwns()){
              discardUnpublishedClip(added);
              return;
            }
            if(added){ made.set(key, added); rememberTransactionClip(added,pc); }
            else remaining.push(pc);
          }
        }
        if(restoreOwns()){
          projectRestore?.replaceClips?.(remaining);
          Seq.sort(); Seq.recomputeDuration(); emit('media:timeline');
        }
      })();
    }else if(projectRestore&&Array.isArray(pend)){
      // Browser 不能憑路徑重開其他 File；保留未選回的 segment metadata，避免
      // 使用者只先選主檔就把其餘序列永久從下一次存檔中抹掉。
      projectRestore.replaceClips(pend.filter(item=>item!==pri));
    }
    pendingRestore=pendingRestore.then(async()=>{
      if(!restoreOwns()) return;
      await Promise.all(State.clips.filter(clip=>Seq.isFrozen(clip)).map(clip=>this.ensureClipFreezePreview(clip)));
    });
    this._pendingProjectRestorePromise=pendingRestore;
    void pendingRestore.catch(error=>{
      console.warn('restore pending project clips:',error);
    }).finally(()=>{
      if(this._pendingProjectRestorePromise===pendingRestore) this._pendingProjectRestorePromise=null;
      if(!restoreOwns()) return;
      const restoredIds=new Set(restoredProjectClips.filter(clip=>State.clips.includes(clip)).map(clip=>clip.id));
      emit('media:projectReady',{clips:Seq.snapshot().filter(clip=>restoredIds.has(clip.id)),directPrimary:!projectRestore});
    });
    return c;
  },
  async waitForPendingProjectRestore(){
    const pending=this._pendingProjectRestorePromise;
    if(pending) await pending;
  },
  _enterNoVideoTimeline(playhead,wasPlaying=this.playing){
    this._noVideoTimeline=true;
    const target=Math.min(Math.max(0,Number(playhead)||0),Math.max(0,State.duration||0));
    this.activeClipId=null;
    this._applyClipRate(null);
    this._transport.enterGap(target,{running:wasPlaying});
    this.stopBufferSources(); this.stopElementSources();
    if(this.mpvMode){ getPlayerAdapter()?.pause?.().catch(()=>{}); emit('mpv:sync'); }
    else { try{ video.pause(); }catch(error){} video.style.visibility='hidden'; }
    for(const track of this.tracks){
      const source=track.source||'video';
      if(source==='video'||source.startsWith('clip:')) track._srcHidden=true;
    }
    this.applyGains();
    this._transport.seekVirtual(target,{running:this.audioOnlyTimeline()&&wasPlaying});
    if(this.audioOnlyTimeline()){
      this.seek(target);
      if(wasPlaying) this.startElementSources(target,target);
    }else{
      this._transport.seek(target,{duration:State.duration,fps:State.fps,dropFrame:State.dropFrame});
      this._vStart=null;
      this.playing=false;
      if(wasPlaying){
        $('playBtn').textContent='▶';
        video.dispatchEvent(new Event('pause'));
      }
    }
    return target;
  },
  restoreSequenceEditState(timelineTime, options={}){
    this._sequenceEditVersion+=1;
    const switchingSequence=options?.switchingSequence===true;
    const trackMatchesClip=(track,clip)=>{
      if(!clip) return false;
      if(track.audioSourceId&&clip.audioSourceId&&track.audioSourceId!==clip.audioSourceId) return false;
      const clipFp=clipSourceFingerprint(clip);
      if(track._clipFingerprint&&clipFp&&track._clipFingerprint!==clipFp) return false;
      return true;
    };
    const wanted=new Map();
    for(const clip of State.clips){
      if(!clip||clip.type==='image') continue;
      const sourceId=clip.audioSrc||(clip.primary?'video':('clip:'+clip.id));
      if((sourceId.startsWith('clip:')||(switchingSequence&&sourceId==='video'))&&!wanted.has(sourceId)){
        wanted.set(sourceId,clip);
      }
    }
    let tracksChanged=false;
    let videoSourceReplaced=false;
    if(switchingSequence){
      const nextTracks=[];
      for(const track of this.tracks){
        const sourceId=track.source||'video';
        if(sourceId!=='video'&&!sourceId.startsWith('clip:')){
          nextTracks.push(track);
          continue;
        }
        const wantedClip=wanted.get(sourceId)||null;
        if(track.kind==='native'){
          if(!wantedClip){
            track._srcHidden=true;
            if(switchingSequence) track.solo=false;
            nextTracks.push(track);
            continue;
          }
          if(!trackMatchesClip(track,wantedClip)){
            videoSourceReplaced=true;
            tracksChanged=true;
            if(this.mpvMode){
              try{ track.gain?.disconnect?.(); track.analyser?.disconnect?.(); }catch(error){}
              continue;
            }
            this.bindTrackRouting(track,wantedClip,{sourceStream:track.sourceStream,sourceChannel:track.sourceChannel},track._nativeChannel??track.sourceChannel??0);
          }
          nextTracks.push(track);
          continue;
        }
        if(!wantedClip||!trackMatchesClip(track,wantedClip)){
          tracksChanged=true;
          if(sourceId==='video') videoSourceReplaced=true;
          this._disposeMediaElement(track.el);
          try{ track.gain?.disconnect?.(); track.analyser?.disconnect?.(); }catch(error){}
          continue;
        }
        nextTracks.push(track);
      }
      this.tracks=nextTracks;
      if(tracksChanged){
        this.stopElementSources();
        this.stopBufferSources();
        this._clipRuntimeReadySources?.clear();
        if(videoSourceReplaced){
          this._disposeAltPrimaryAudio();
          this._stopPreviewMix();
          this.pendingChannels=[];
        }
      }
      const primaryClip=Seq.primary()||State.clips.find(clip=>clip&&clip.type!=='image')||null;
      const nv=$('noVideo');
      if(nv) nv.style.display=primaryClip?'none':'';
    }
    for(const track of this.tracks){
      const source=track.source||'video';
      if(source!=='video'&&!source.startsWith('clip:'))continue;
      const clips=State.clips.filter(clip=>(clip.audioSrc||(clip.primary?'video':'clip:'+clip.id))===source
        &&(!track.audioSourceId||!clip.audioSourceId||track.audioSourceId===clip.audioSourceId));
      if(clips.length)track.muted=clips.some(clip=>clip.muted);
    }
    if(!switchingSequence){
      this.tracks=this.tracks.filter(track=>{
        const sourceId=track.source||'video';
        if(!sourceId.startsWith('clip:')||wanted.has(sourceId)) return true;
        this._disposeMediaElement(track.el);
        try{ track.gain?.disconnect?.(); }catch(error){}
        this._clipRuntimeReadySources?.clear();
        return false;
      });
    }
    if(switchingSequence){
      const activeClip=this.activeClipId?Seq.byId(this.activeClipId):null;
      const activeSourceStale=!activeClip
        || tracksChanged
        || (this.mpvMode && activeClip.path && this._mpvPath && this._clipPreviewPath(activeClip)!==this._mpvPath)
        || (!this.mpvMode && activeClip.web?.url && video.currentSrc && !this._sameMediaUrl(this._clipPreviewUrl(activeClip),video.currentSrc||video.src));
      if(activeSourceStale) this.activeClipId=null;
    }else if(this.activeClipId&&!Seq.byId(this.activeClipId)){
      this.activeClipId=null;
    }
    this.applyGains();

    const pending=State.clips.filter(clip=>Seq.isFrozen(clip)).map(clip=>this.ensureClipFreezePreview(clip));
    for(const [sourceId,clip] of wanted){
      const hasTrack=switchingSequence
        ? this.tracks.some(track=>(track.source||'video')===sourceId
          &&(track.kind==='element'||track.kind==='buffer'||(!this.mpvMode&&track.kind==='native'))
          &&trackMatchesClip(track,clip))
        : this.tracks.some(track=>(track.source||'video')===sourceId);
      if(!hasTrack&&!this._clipRuntimeReadySources?.has(clipSourceFingerprint(clip))){
        if(switchingSequence&&sourceId==='video'&&!DESK&&!this.mpvMode&&clip.web?.url){
          const stereoTracks=this._connectStereo('video',clip);
          if(stereoTracks) this.tracks.push(...stereoTracks);
        }else{
          pending.push(this.ensureClipRuntime(clip));
        }
      }
    }
    notifyAudioTracks();
    if(this.seqOn()){
      this._noVideoTimeline=false;
      this.seek(Math.max(0,Number(timelineTime)||0));
      // The restored topology starts a new presentation, even at the same
      // time as a removed source's gap. Preserve only the current play intent.
      this._ensurePresentationSession().setPlaybackIntent(this.playing);
    }
    else this._enterNoVideoTimeline(timelineTime,this.playing);
    const restorePromise=Promise.allSettled(pending);
    this._historySequenceRestorePromise=restorePromise;
    void restorePromise.finally(()=>{
      if(this._historySequenceRestorePromise===restorePromise) this._historySequenceRestorePromise=null;
    });
    return restorePromise;
  },
  async waitForHistorySequenceRestore(){
    const pending=this._historySequenceRestorePromise;
    if(pending) await pending;
  },
  /* 已有影片時的新影片路由：詢問「加入序列」或「取代」 */
  openIncoming({ path = null, file = null },{owns=()=>true}={}){
    const ownsMedia=this.captureMediaOwnership();
    const canAdmit=()=>ownsMedia()&&owns();
    const load=async action=>{
      if(!canAdmit()) return false;
      let ownsLoad=canAdmit;
      try{
        const pending=action==='add'
          ? (path?this.addClipDesktop(path):this.addClipWeb(file))
          : (path?this.loadDesktopMedia(path):this.loadVideoFile(file));
        // Replace intentionally starts a new media epoch. Capture its owner
        // after admission, while the caller's workspace lease stays unchanged.
        ownsLoad=this.captureMediaOwnership();
        await pending;
        return owns()&&ownsLoad()?action:false;
      }catch(error){
        if(owns()&&ownsLoad()){
          setStatus('媒體載入失敗：'+(error?.message||String(error)),'err');
          showToast('媒體載入失敗：'+(error?.message||String(error)));
        }
        return false;
      }
    };
    if(!this.seqOn()) return load('replace');
    const nm = baseName(path || (file && file.name) || '影片');
    // The caller waits through the choice and its load. Same-batch companions
    // must not be installed before a later Replace resets the media workspace.
    // Explicit video cancellation retains the other selected files; an expired
    // modal/workspace cancels admission of the rest of that old batch.
    return new Promise(resolve=>{
      let done=false,choosing=false,session,poll;
      const finish=value=>{if(done)return;done=true;clearInterval(poll);resolve(value);};
      const current=()=>canAdmit()&&(session?.isCurrent?.()??true);
      const close=()=>session?.close?session.close({committed:true}):closeModal({committed:true});
      const choose=action=>{
        if(done||choosing) return Promise.resolve(false);
        if(!current()){finish(false);return Promise.resolve(false);}
        choosing=true;clearInterval(poll);close();
        if(action==='cancel'){finish(action);return Promise.resolve(action);}
        return load(action).then(value=>{finish(value);return value;});
      };
      session=openModal('已載入影片',
        `<p>將 <b>${escapeHTML(nm)}</b> 加入時間軸序列，或取代目前影片？</p>`,
        [{label:'加入序列',primary:true,act:()=>choose('add')},
         {label:'取代目前影片',act:()=>choose('replace')},
         {label:'取消',act:()=>choose('cancel')}],
        {onDismiss:()=>finish(canAdmit()?'cancel':false),onReplaced:()=>finish(false)});
      poll=setInterval(()=>{if(!current()){finish(false);session?.close?.({committed:true});}},25);
    });
  },
  async loadDesktopMedia(p, projectRestore=null, failedProxy=null) { return loadDesktopMedia(this, p, projectRestore, failedProxy); },
  async loadVideoFile(file, projectRestore=null) { return loadVideoFile(this, file, projectRestore); },
  async _loadViaMpv(p, info, projectRestore=null, intakeToken=null, options={}) {
    const loaded=await _loadViaMpv(this, p, info, projectRestore, intakeToken, options);
    this._mpvExactSeek=!!(loaded&&options.exactSeek);
    this._mpvSeekOffset=loaded ? Math.max(0, Number(options.seekOffset)||0) : 0;
    return loaded;
  },
  _expandChannels(audio) { return _expandChannels(this, audio); },

  /* 加入影片到序列（桌面）：probe 取長度/FPS → 建 clip → 背景 ingest 音軌+波形（沿用每檔快取） */
  async addClipDesktop(p, geo = null, operation=null){
    const assetOperation=this._assetOperation(operation,{kind:'desktop-clip',path:p});
    const owns=()=>this._ownsAssetOperation(assetOperation);
    if(!owns()) return null;
    setStatus('讀取影片資訊…', 'busy');
    let info = null; try{ info = await DESK.probe(p); }catch(e){ if(owns()){ showToast('ffprobe 失敗：' + e.message,'error'); setStatus('', ''); } return null; }
    if(!owns()) return null;
    const dur = info?.duration || 0;
    if(!dur){ showToast('無法取得影片長度，未加入','error'); setStatus('', ''); return; }
    if(!this.mpvMode){
      // 無 mpv：只有原生可播格式能跨段切換（單一 <video> 換 src）
      const nativeCodecs = ['h264','hevc','vp8','vp9','av1','mpeg4'];
      const ext = (baseName(p).split('.').pop() || '').toLowerCase();
      const ok = info?.video && nativeCodecs.includes(info.video.codec) && ['mp4','mov','m4v','webm','mkv'].includes(ext);
      if(!ok){ showToast('未偵測到 mpv：序列僅支援加入原生格式（MP4/MOV/WebM/MKV）','error'); setStatus('', ''); return; }
    }
    const fps = info?.video?.fps || 0;
    if(fps && Math.abs(snapFps(fps) - State.fps) > 0.002)
      showToast(`注意：${baseName(p)} 為 ${fps}fps，與序列 ${State.fps}${State.dropFrame?'df':''}fps 不同——時碼以序列 FPS 為準`);
    // natW/natH 與圖片共用同一組欄位名，讓 image-geometry 的公式對兩者一體適用。
    // 舊專案沒有這兩個值時，匯出仍可由 ffmpeg 自行 contain（結果相同），
    // 只是對話框的「符合視窗」少了精確依據。
    const ext=(baseName(p).split('.').pop()||'').toLowerCase();
    const hevcFrameAccurate=info?.video?.codec==='hevc'&&ext==='mp4';
    const meta = { name: baseName(p), path: p, dur, fps,
      natW: +info?.video?.width || 0, natH: +info?.video?.height || 0,
      mpvExactSeek:hevcFrameAccurate,
      mpvSeekOffset:hevcFrameAccurate ? 0.5 / getExactFps(fps) : 0 };
    // 一律附 web url（v4.22）：mpv 模式下 WebCodecs 預覽引擎也能直接解「加入的原生檔」做即時合成
    //（非原生加入檔 demux 會失敗 → WCPreview 視同不可解、讓回 mpv 顯示，無害）
    try{
      const fileUrl=await DESK.fileURL(p);
      if(!owns()) return null;
      getPlayerAdapter().registerSourceClock(fileUrl,info?.video);
      meta.web={url:fileUrl,originalUrl:fileUrl};
    }catch(e){}
    if(!owns()) return null;
    let overrides = {};
    if (!geo && State.clips.length > 0) {
      overrides.vtrack = State.videoTracks.length;
      ensureVideoTrackCount(overrides.vtrack + 1);
      overrides.offset = snapTimeToFrame(this.displayTime(), State.fps, State.dropFrame);
    }
    this._noVideoTimeline = false;
    const c = Seq.add({ ...meta, ...overrides, ...audioLimiterSnapshot(geo), audioSourceId: geo?.audioSourceId || makeAudioSourceId(), audioDetached:!!geo?.audioDetached, locked:!!geo?.locked });
    if(geo) preserveRestoredSourceDuration(c,geo,dur);
    c.audioSrc = 'clip:' + c.id; // 此來源的音軌識別（切割片段將共用）
    AudioPipeline.registerSource(c,probeAudioChannelDescriptors(info?.audio),0,{streams:info?.audio});
    if(geo){ Seq.restoreMetadata(c,{...c,...geo,in:geo.in??0,out:Math.min(geo.out??c.dur,c.dur),offset:geo.offset??c.offset}); ensureVideoTrackCount((c.vtrack||0)+1); Seq.sort(); Seq.recomputeDuration(); }
    else { Seq.sort(); Seq.recomputeDuration(); }
    emit('media:timeline');
    emit('history:record', '加入影片：' + c.name);
    setStatus(`已加入序列：${c.name}`, 'ok');
    void this.ensureClipRuntime(c,info,assetOperation);
    void this.ensurePrimaryPreviewProxy();
    return c;
  },
  ensureClipRuntime(c,knownInfo=null,operation=null){
    if(!c||c.type==='image') return Promise.resolve();
    const assetOperation=this._assetOperation(operation,{kind:'clip-runtime',id:c.id});
    const owns=()=>this._ownsAssetOperation(assetOperation)&&this._sourceStillReferenced(c);
    if(!owns()) return Promise.resolve();
    const sourceId=c.audioSrc||(c.primary?'video':('clip:'+c.id));
    const fingerprint=clipSourceFingerprint(c);
    const hasMatchingTrack=this.tracks.some(track=>(track.source||'video')===sourceId
      &&(track.kind==='element'||track.kind==='buffer'||(!this.mpvMode&&track.kind==='native'))
      &&(!track.audioSourceId||!c.audioSourceId||track.audioSourceId===c.audioSourceId)
      &&(!track._clipFingerprint||!fingerprint||track._clipFingerprint===fingerprint));
    if(hasMatchingTrack) return Promise.resolve();
    // History restores a browser clip's still-live object URL, not a desktop path.
    // Rebuild its original audio through the same owner used by web import.
    if(!DESK&&c.web?.url){
      if(sourceId==='video'){
        const stereoTracks=this._connectStereo('video',c);
        if(stereoTracks) this.tracks.push(...stereoTracks);
        this.syncMuteState(); notifyAudioTracks();
      }else{
        this._ensureWebClipAudio(c);
      }
      return Promise.resolve();
    }
    if(!c.path||!DESK) return Promise.resolve();
    if(!this._clipRuntimePromises) this._clipRuntimePromises=new Map();
    const existing=this._clipRuntimePromises.get(sourceId);
    // History snapshots recreate plain clip objects.  Reusing work by sourceId
    // alone creates an ABA bug: Undo can remove the old object and Redo can
    // insert a new clone with the same id while the old probe is still pending.
    if(existing?.fingerprint===fingerprint) return existing.promise;
    const entry={fingerprint,promise:null};
    const pending=(async()=>{
      const info=knownInfo||await DESK.probe(c.path);
      if(!owns()) return;
      let liveClip=this._liveClipForSource(c);
      if(!liveClip) return;
      if(!liveClip.web?.url){
        try{
          const fileUrl=await DESK.fileURL(liveClip.path);
          if(!owns()) return;
          liveClip=this._liveClipForSource(c);
          if(!liveClip) return;
          getPlayerAdapter().registerSourceClock(fileUrl,info?.video);
          liveClip.web={url:fileUrl,originalUrl:fileUrl};
        }catch(error){}
      }
      if(!owns()) return;
      liveClip=this._liveClipForSource(c);
      if(!liveClip) return;
      if(liveClip.web?.url) getPlayerAdapter().registerSourceClock(liveClip.web.url,info?.video);
      AudioPipeline.registerSource(liveClip,probeAudioChannelDescriptors(info?.audio),0,{streams:info?.audio});
      const completed=await this._clipIngest(liveClip,info,assetOperation);
      // A failed/cancelled ingest resolves without installing runtime audio.
      // Only real completion (including a source with no audio) can suppress
      // the next History/sequence restoration retry.
      if(completed!==true||!owns()) return;
      if(!this._clipRuntimeReadySources) this._clipRuntimeReadySources=new Set();
      this._clipRuntimeReadySources.add(fingerprint);
    })().catch(error=>console.warn('restore clip runtime:',error)).finally(()=>{
      if(this._clipRuntimePromises?.get(sourceId)===entry) this._clipRuntimePromises.delete(sourceId);
    });
    entry.promise=pending;
    this._clipRuntimePromises.set(sourceId,entry);
    return pending;
  },
  /* 加入 clip 的背景音訊/波形（模式同 _bgAudioIngest；音軌以 source='clip:<id>' 標記） */
  async _clipIngest(c, info, operation=null){
    const assetOperation=this._assetOperation(operation,{kind:'clip-ingest',id:c?.id});
    const sourceId=c.audioSrc||(c.primary?'video':('clip:'+c.id));
    const fingerprint=clipSourceFingerprint(c),sourceCurrent=()=>clipSourceFingerprint(c)===fingerprint&&this._sourceStillReferenced(c);
    const myVer = this._bgVersion;
    const owns=()=>this._ownsAssetOperation(assetOperation)&&this._bgVersion===myVer&&sourceCurrent();
    if(!owns()) return;
    const recovery=this._registerIntakeRecovery(c.path,()=>this._clipIngest(c,info),sourceCurrent);
    try{
    this.ensureCtx();
    // queue:true —— 不可搶佔/殺掉進行中的 ingest（可能正是餵播放器的 streamIngest 背景轉檔
    // 或主媒體音軌抽取，殺掉會讓播放中斷）；改為排入佇列、依序執行
    // needsProxy:true（v4.25）：加入的片段一律備短 GOP proxy——原檔可能非原生（ProRes/MXF）
    // 或過大（>600MB WebCodecs 讀不進來）；沒有 proxy 時預覽引擎解不了它 →【無法參與疊層合成】
    // 且 mpv 模式會讓回 mpv 顯示（HTML 字幕層被隱藏 →「字幕完全不見」）。proxy 走同一份快取、只轉一次。
    const waveform=DESK?.prepareSourceWaveform?this._prepareWaveformForIngest(c,c.path,info?.audio,c.dur,owns,recovery):true;
    const visible=this.mpvMode?visualStackPlan(Seq.clipsAt(this.displayTime()),State.videoTracks):null;
    const needsEarlyPicture=visible?.needsComposite&&visible.videos.includes(c)&&!c.proxyUrl;
    const earlyPicture=async()=>{
      try{
        const picture=await MediaIntakeJobs.ingest({path:c.path,duration:c.dur,needsProxy:true,audio:[],queue:true,interactive:true});
        if(owns()&&picture?.proxy){
          const url=await DESK.fileURL(picture.proxy);
          const live=owns()&&this._liveClipForSource(c);
          if(live){ live.proxyUrl=url; emit('ticker:wake'); }
        }
      }catch(error){if(owns())console.warn('疊層預覽將由完整背景工作重試',error);}
    };
    const preparation=needsEarlyPicture?(await Promise.all([waveform,earlyPicture()]))[0]:waveform===true?true:await waveform;
    if(!preparation||!owns()) return;
    let res; try{ res = await MediaIntakeJobs.ingest({ path: c.path, duration: c.dur, needsProxy: true, audio: info?.audio || [], queue: true }); }
    catch(error){
      if(owns()){
        const label=intakeCacheLabel({proxy:true,audio:!!info?.audio?.length})+'未完成';
        recovery.fail(error,label);
        setMediaProcessingStatus(label,'err',false,error?.message||String(error));
      }
      return;
    }
    if(!res || !owns()) return;
    let clipProxyUrl=null;
    if(res.proxy){
      try{ const u = await DESK.fileURL(res.proxy);
        if(owns()){
          clipProxyUrl=u;
          if(u) getPlayerAdapter().registerSourceClock(u,null);
          const sourceClip=this._liveClipForSource(c);
          if(sourceClip) this._syncClipProxyUrl(sourceClip,u);
          // WCPreview.tick 在暫停與播放時都會讀取此 URL，無需打斷目前播放。
        }
      }catch(e){ console.warn('clip proxy url:', e); }
    }
    if(!owns()) return;
    const chs = res.channels || [];
    let sourceClip=this._liveClipForSource(c);
    if(!sourceClip) return;
    const descriptors=AudioPipeline.registerSource(sourceClip,chs,chs.length);
    const waveReady=this._loadOriginalWave(c,res,owns,{sourceWaveform:preparation==='rebuild'});
    if(chs.length){
      const els=await this._intakeSession.materializeAudioElements(chs,{
        owns,
        resolveFileURL:file=>DESK.fileURL(file),
        createAudio:()=>new Audio(),
      });
      if(!els) return;
      const incoming=[];
      for(let i = 0; i < chs.length; i++){
        const el = els[i]; if(!el) continue;
        const node = AudioEngine.createMediaElementSource(el);
        const out = AudioEngine.createTrackMonitorOutput(); node.connect(out.gain);
        sourceClip=this._liveClipForSource(c);
        if(!sourceClip) return;
        const tr = this.bindTrackRouting({ id: sourceId==='video' ? ('el'+i) : ('cl-' + sourceClip.id + '-' + i), name: sourceId==='video' ? (chs[i].label || ('音軌 ' + (i + 1))) : (sourceClip.name + '·' + (chs[i].label || ('軌 ' + (i + 1)))),
          kind: 'element', source: sourceId, el, gain: out.gain, gainL: out.gainL, gainR: out.gainR, muted: !!sourceClip.muted, solo: false, volume: 1, file: chs[i].file },sourceClip,descriptors[i],i);
        this.attachMeter(tr, node); incoming.push(tr);
      }
      this._commitOriginalAudioTracks(sourceClip,incoming,{replace:sourceId==='video'});
      // 依目前 active clip 重新套用可聽集合（新加入的預設隱藏，除非它正是 active）
      const ac = this._activeClip();
      if(ac) this._applyClipAudio(ac);
      else this.syncMuteState();
      // 若正在播這個新段：共同起播入口先確認 mpv 靜音，再啟動元素。
      if(ac && (ac.audioSrc || (ac.primary ? 'video' : ('clip:'+ac.id))) === sourceId){
        if(this.playing && !this.playbackTransitionPending()) this._restartElements();
      }
    }
    // Keep mother audio available until the cached playback channels can take over.
    if(owns())this._publishPreviewAssets(c,{...res,...(clipProxyUrl?{proxyUrl:clipProxyUrl}:{})},owns);
    notifyAudioTracks();
    if(await this._finishIngestWave(c,info?.audio,preparation,waveReady,owns,recovery)&&owns())
      setMediaProcessingStatus(`影音預覽已就緒：${this._liveClipForSource(c)?.name||c.name}`, 'ok');
    if(!owns())return;
    return true;
    }catch(error){if(owns())recovery.fail(error);throw error;}
  },
  /* v4.7：圖片原始像素尺寸。互動框（.img-wrap）要貼合「contain 之後的圖片」而非整個畫框，
     沒有 natW/natH 就只能退回舊的滿框行為，把手會離素材很遠。舊專案讀不到時 app.js 會補量。 */
  async addImageDesktop(p, geo = null, operation=null){
    const assetOperation=this._assetOperation(operation,{kind:'desktop-image',path:p});
    const owns=()=>this._ownsAssetOperation(assetOperation);
    if(!owns()) return null;
    const name = baseName(p);
    let url = null;
    try { if(DESK?.fileURL) url = await DESK.fileURL(p); } catch(e){}
    if(!owns()) return null;
    if(!url || (!url.startsWith('http') && !url.startsWith('file:') && !url.startsWith('blob:') && !url.startsWith('subtool-local:'))){
      // fileURL 被權威拒絕時不可自行組 file:/// 繞過它；這裡只會在未經可信入口的
      // 專案圖片路徑或 preload 失敗時觸發，交給既有的 pending-relink 流程保留素材資訊。
      console.warn('image file URL unavailable:', p);
      return null;
    }
    const imgOffset = geo?.offset ?? snapTimeToFrame(this.displayTime(), State.fps, State.dropFrame);
    const imgOut = geo ? Math.min(geo.out ?? 10, 36000) : 10;
    const imgIn = geo?.in ?? 0;
    const geoNumber=(value,fallback)=>Number.isFinite(Number(value))?Number(value):fallback;
    const geoRatio=(value,fallback)=>Math.max(0,Math.min(1,geoNumber(value,fallback)));
    const nat = await probeImageSize(url, geo);
    if(!owns()) return null;
    const c = Seq.add({ type: 'image', name, path: p, web: { url }, dur: 36000, fps: State.fps || 25,
      scale:Math.max(0.01,geoNumber(geo?.scale,1)), posX:geoRatio(geo?.posX,0.5), posY:geoRatio(geo?.posY,0.5),
      natW:nat.w, natH:nat.h,
      offset: imgOffset, out: imgOut, in: imgIn });
    if(geo){
      if(geo.vtrack != null){ c.vtrack = geo.vtrack; ensureVideoTrackCount(c.vtrack + 1); }
      c.fadeIn = geo.fadeIn || 0; c.fadeOut = geo.fadeOut || 0;
      Seq.restoreMetadata(c,{...c,...geo,in:c.in,out:c.out,offset:c.offset});
    }
    if (!geo || geo.vtrack == null) {
      c.vtrack = State.clips.length === 1 ? 0 : (geo ? pickImageTrack(c) : State.videoTracks.length);
      ensureVideoTrackCount(c.vtrack + 1);
    }
    Seq.sort(); Seq.recomputeDuration();
    emit('media:timeline');
    // 圖片疊層由 app.js 的 render:videoSub 事件建立；僅重繪時間軸不會
    // 立即產生可拖曳的 .img-wrap，導致剛匯入時看得到素材卻不能直接調整。
    emit('render:videoSub');
    if(!geo?._restore) emit('history:record', '加入圖片：' + c.name);
    setStatus(`已加入圖片：${c.name}`, 'ok');
    return c;
  },
  /* 無主影片的桌面專案仍可能只含圖片。Project.apply 會先把所有 clip
     放入明確的 restore plan；此處直接重建其中圖片，保留讀不到的項目
     以便下次重新連結，不讓一次開檔就遺失。 */
  async restorePendingImageClips(projectRestore=null){
    const restoreSequenceVersion=this._sequenceEditVersion;
    const restoreBaseOwns=()=>
      (!projectRestore?.owns||projectRestore.owns())&&
      this._sequenceEditVersion===restoreSequenceVersion;
    const restoreOperation=this._assetOperation(null,'pending-image-restore',restoreBaseOwns);
    const owns=()=>this._ownsAssetOperation(restoreOperation);
    // 未完成圖片仍保留原文；成功交接的圖片由 runtime／History 管理，
    // 後續 stat／讀圖失權只能撤銷尚未發布的晚到實體。
    const pending=[...(projectRestore?.pendingClips?.()||[])];
    if(!pending.length) return {restored:0,pending:0};
    const remaining=[];
    const discardUnpublishedClip=clip=>{
      if(clip?.id&&Seq.byId(clip.id)===clip) this.removeClip(clip.id);
    };
    let restored=0;
    for(const raw of pending){
      if(raw?.type!=='image' || !raw.path){ remaining.push(raw); continue; }
      let exists=true;
      if(typeof DESK?.stat==='function'){
        try{ exists=!!(await DESK.stat(raw.path))?.exists; }catch(e){ exists=false; }
      }
      if(!owns()) return {restored,pending:pending.length,cancelled:true};
      if(!exists){ remaining.push(raw); continue; }
      const image=await this.addImageDesktop(raw.path,{...raw,_restore:true},restoreOperation).catch(()=>null);
      if(!owns()){
        discardUnpublishedClip(image);
        return {restored,pending:pending.length,cancelled:true};
      }
      if(image){
        restored++;
        projectRestore?.materializeClip?.(raw,image);
        emit('media:projectClipRestored',{clips:[Seq.persistentMetadata(image)]});
      }
      else remaining.push(raw);
    }
    projectRestore?.replaceClips?.(remaining);
    Seq.sort(); Seq.recomputeDuration();
    if(restored) { emit('media:timeline'); emit('render:videoSub'); }
    return {restored,pending:remaining.length};
  },
  async addImageWeb(f, operation=null){
    const assetOperation=this._assetOperation(operation,{kind:'web-image',name:f?.name});
    const owns=()=>this._ownsAssetOperation(assetOperation);
    if(!owns()) return null;
    const url = URL.createObjectURL(f); this.objectURLs.push(url);
    const imgOffset = snapTimeToFrame(this.displayTime(), State.fps, State.dropFrame);
    const nat = await probeImageSize(url);
    if(!owns()){ this._releaseObjectURL(url); return null; }
    const c = Seq.add({ type: 'image', name: f.name, web: { url }, dur: 36000, fps: State.fps || 25, scale: 1, posX: 0.5, posY: 0.5, natW:nat.w, natH:nat.h, offset: imgOffset, out: 10 });
    c.vtrack = State.clips.length > 1 ? State.videoTracks.length : 0;
    ensureVideoTrackCount(c.vtrack + 1);
    Seq.sort(); Seq.recomputeDuration();
    emit('media:timeline');
    emit('render:videoSub');
    emit('history:record', '加入圖片：' + c.name);
    setStatus(`已加入圖片：${c.name}`, 'ok');
    return c;
  },
  _ensureWebClipAudio(clip,file=null){
    const sourceClip=this._liveClipForSource(clip);
    if(!sourceClip?.web?.url) return [];
    const source=sourceClip.audioSrc||('clip:'+sourceClip.id);
    const existing=this.tracks.filter(track=>(track.source||'video')===source);
    if(existing.length) return existing;
    this.ensureCtx();
    let el=null,node=null;
    try{
      el=new Audio(); setMediaElementSource(el,sourceClip.web.url); el.preload='auto';
      node=AudioEngine.createMediaElementSource(el);
      const count=Math.max(1,node.channelCount||2);
      const descriptors=AudioPipeline.registerSource(sourceClip,[],count);
      const incoming=this._splitToChannelTracks(node,source,el,count,sourceClip,descriptors);
      for(const track of incoming){track.name=sourceClip.name+'·'+track.name;track.file=file;}
      this._commitOriginalAudioTracks(sourceClip,incoming);
      const active=this._activeClip();
      if(active) this._applyClipAudio(active);
      else {for(const track of incoming) track._srcHidden=true;this.applyGains();}
      notifyAudioTracks();
      if(this.playing) this._restartElements();
      return incoming;
    }catch(error){
      this._disposeMediaElement(el);
      try{node?.disconnect();}catch(_){}
      console.warn('web clip audio',error);
      return [];
    }
  },
  /* 加入影片到序列（網頁版）：原音不依賴波形解碼；小檔另算波形。 */
  async addClipWeb(f, operation=null){
    const assetOperation=this._assetOperation(operation,{kind:'web-clip',name:f?.name});
    const owns=()=>this._ownsAssetOperation(assetOperation);
    if(!owns()) return null;
    setStatus('讀取影片資訊…', 'busy');
    const url = URL.createObjectURL(f); this.objectURLs.push(url);
    const test=document.createElement('video');
    setMediaElementSource(test,url);
    const metadata=await waitForOwnedMediaMetadata(test,{owns,timeoutMs:8000});
    const sourceInfo=metadata==='ready'?await sourcePresentationMetadata(url,{owns}):null;
    const adapter=getPlayerAdapter();
    if(owns()) adapter.registerSourceClock(url,sourceInfo);
    const dur=metadata==='ready'?maxKnownSourceDuration(sourceInfo?.duration,adapter.sourceDuration(test.duration,url)):0;
    this._disposeMediaElement(test);
    if(metadata==='cancelled'||!owns()){ this._releaseObjectURL(url); return null; }
    if(!dur){ showToast('無法讀取此影片，未加入','error'); setStatus('', ''); this._releaseObjectURL(url); return null; }
    let overrides = {};
    if (State.clips.length > 0) {
      overrides.vtrack = State.videoTracks.length;
      ensureVideoTrackCount(overrides.vtrack + 1);
      overrides.offset = snapTimeToFrame(this.displayTime(), State.fps, State.dropFrame);
    }
    this._noVideoTimeline = false;
    const c = Seq.add({ name: f.name, web: { url }, dur, audioSourceId: makeAudioSourceId(), ...overrides });
    c.audioSrc = 'clip:' + c.id;
    this._ensureWebClipAudio(c,f);
    emit('media:timeline');
    emit('history:record', '加入影片：' + c.name);
    setStatus(`已加入序列：${c.name}`, 'ok');
    // 原音已安裝；整檔 PCM 只供可選的波形，不可決定此段是否能出聲。
    if(canDecodeWaveform(f,dur,sourceInfo?.audioChannels)){
      const ownsWave=()=>owns()&&this._sourceStillReferenced(c);
      void Wave.fromFile(f,c,{owns:ownsWave}).catch(()=>{ if(ownsWave()) Wave.prepareLiveSource(c,dur); });
    } else {
      Wave.prepareLiveSource(c,dur);
      showToast('此段波形將於播放時逐步產生。');
    }
    return c;
  },
  /* 在播放點切割影片段（Ctrl+K）：一段變兩段，共用來源（音軌/波形/播放資源） */
  splitClipAt(t){
    if(!this.seqOn()){ showToast('尚未載入影片'); return false; }
    t = snapTimeToFrame(t, State.fps, State.dropFrame);
    const c = Seq.editClipAt(t);
    if(!c){ showToast('播放點不在任何影片段上'); return false; }
    if(c.locked||State.videoTracks[c.vtrack||0]?.locked){ showToast('此視訊軌或素材已鎖定，無法切割'); return false; }
    const plan=Seq.planSplit(c,t);
    if(!plan){ showToast('切點太靠近段落邊界'); return false; }
    this._sequenceEditVersion+=1;
    const sourceDuration=Seq.sourceDuration(c);
    const sourceId=c.audioSourceId || audioSourceIdForClip(c);
    Seq.observeSourceDuration(c,sourceDuration);
    const right=Seq.add({
      ...plan.right,
      audioSrc: c.audioSrc || (c.primary ? 'video' : ('clip:' + c.id)),
      audioSourceId: sourceId,
    });
    Seq.inheritSourceDuration(c,right);
    Object.assign(c,plan.left);
    Seq.sort(); Seq.recomputeDuration();
    emit('media:timeline');
    emit('history:record', '切割影片：' + c.name);
    setStatus(`已於 ${secToEncore(t, State.fps, State.dropFrame)} 切割「${c.name}」`, 'ok');
    return true;
  },
  /* 依鏡頭切點一鍵將影片切分為獨立段落（單筆原子 History，可一次 Ctrl+Z 復原） */
  splitClipsAtSceneCuts({ targetClips = null } = {}){
    if(!this.seqOn()){ showToast('尚未載入影片'); return { ok:false, splitCount:0, segmentCount:0 }; }
    if(Array.isArray(targetClips) && targetClips.length && targetClips.every(c => !c || c.locked || State.videoTracks[c.vtrack||0]?.locked)){
      showToast('此視訊軌或素材已鎖定，無法切割');
      return { ok:false, splitCount:0, segmentCount:0 };
    }
    const splitPlan = planSceneCutClipSplits({ targetClips });
    if(!splitPlan.plans.length){
      showToast(hasDetectedSceneCuts() ? '目前沒有尚未切分的鏡頭切點' : '尚未建立鏡頭切點');
      return { ok:false, splitCount:0, segmentCount:0 };
    }
    const minDur = 0.6 / getExactFps(State.fps || 24);
    let splitCount = 0;
    let touchedClips = 0;
    for(const { clip, cutTimes } of splitPlan.plans){
      const baseAudioSrc = clip.audioSrc || (clip.primary ? 'video' : ('clip:' + clip.id));
      const sourceId = clip.audioSourceId || audioSourceIdForClip(clip);
      const sourceDuration = Seq.sourceDuration(clip);
      Seq.observeSourceDuration(clip, sourceDuration);
      let cur = clip;
      let clipSplit = 0;
      for(const t of cutTimes){
        const plan = Seq.planSplit(cur, t, { minimum: minDur });
        if(!plan) continue;
        const right = Seq.add({
          ...plan.right,
          audioSrc: baseAudioSrc,
          audioSourceId: sourceId,
        });
        Seq.inheritSourceDuration(cur, right);
        Object.assign(cur, plan.left);
        cur = right;
        splitCount += 1;
        clipSplit += 1;
      }
      if(clipSplit > 0) touchedClips += 1;
    }
    if(!splitCount){
      showToast('切點太靠近段落邊界，無法切分');
      return { ok:false, splitCount:0, segmentCount:0 };
    }
    this._sequenceEditVersion += 1;
    Seq.sort(); Seq.recomputeDuration();
    const segmentCount = splitCount + touchedClips;
    const historyLabel = touchedClips === 1
      ? ('依切點切分：' + (splitPlan.plans[0].clip.name || '影片'))
      : `依切點切分 ${touchedClips} 段影片`;
    emit('media:timeline');
    emit('scenecuts:changed');
    emit('history:record', historyLabel);
    const msg = `已依 ${splitCount} 個切點切分為 ${segmentCount} 段`;
    showToast(msg);
    setStatus(msg, 'ok');
    return { ok:true, splitCount, segmentCount, clipCount:touchedClips };
  },
  /* 將影片原音轉成可獨立剪輯的外部音訊素材。
     同一個來源檔切出的影片段共用一組 runtime 音軌，故解除連結時會為該來源的每個
     現有影片段建立一份對應音訊 placement，再一併關閉影片原音。這樣切過影片後
     不會遺失其他段的聲音，而且每份音訊都能自行移動、切割或刪除。 */
  async detachClipAudio(id){
    const clip=Seq.byId(id);
    if(!clip){ showToast('找不到要解除連結的影片段'); return null; }
    const sourceId=audioSourceIdForClip(clip);
    const sourceFingerprint=clipSourceFingerprint(clip);
    const timelineLaneId='detached:'+sourceId;
    const linked=State.clips.filter(item=>clipSourceFingerprint(item)===sourceFingerprint);
    const pending=linked.filter(item=>!item.audioDetached);
    if(!pending.length){ showToast('此影片的原音已解除連結'); return null; }
    const unlocked=()=>pending.every(item=>!item.locked&&!State.videoTracks[item.vtrack||0]?.locked);
    if(!unlocked()){showToast('影片軌已鎖定');return null;}
    // The independent audio is prepared from these exact placements. Keeping
    // the clip objects alive is insufficient when a drag, trim or effect edit
    // changes the audio while its cache is still loading.
    const audioStamp=item=>JSON.stringify([
      item.audioSourceId,item.audioSrc,item.path,audioMotherPath(item),
      item.path&&DESK?null:item.web?.url,item.dur,item.in,item.out,item.offset,item.vtrack,
      item.speed,item.reverse,item.audioDetached,item.type,item.freezeTime,
      item.fadeIn,item.fadeOut,item.fadeSourceOffset,item.fadeSourceLength,audioLimiterSnapshot(item),
    ]);
    const evidence=linked.map(item=>({item,stamp:audioStamp(item),track:State.videoTracks[item.vtrack||0]}));
    const routingStamp=JSON.stringify(State.audioProject?.sourceMaps?.[sourceId]??null);
    const sourceOwns=()=>{
      const current=State.clips.filter(item=>clipSourceFingerprint(item)===sourceFingerprint);
      // All detached placements must inherit the same source routing. A routing
      // edit during cache work revokes the whole batch, preserving that edit.
      return JSON.stringify(State.audioProject?.sourceMaps?.[sourceId]??null)===routingStamp&&
        unlocked()&&current.length===linked.length&&evidence.every(({item,stamp,track})=>
        current.includes(item)&&audioStamp(item)===stamp&&State.videoTracks[item.vtrack||0]===track);
    };
    const assetOperation=this._assetOperation(null,{kind:'detach-clip-audio',id},sourceOwns);
    const owns=()=>this._ownsAssetOperation(assetOperation);

    setStatus('建立可獨立剪輯的音訊…','busy');
    const made=[];
    const webFiles=new Map();
    const fileFor=async item=>{
      const url=item.web?.url;
      if(!url) return null;
      if(webFiles.has(url)) return webFiles.get(url);
      const task=(async()=>{
        const response=await fetch(url);
        if(!owns()) return null;
        if(!response.ok) throw new Error('無法讀取影片原音');
        const blob=await response.blob();
        if(!owns()) return null;
        return new File([blob],item.name||'video-audio',{type:blob.type||'audio/*'});
      })();
      webFiles.set(url,task);
      return task;
    };
    try{
      for(let index=0;index<pending.length;index++){
        if(!owns()) throw new Error('asset operation cancelled');
        const item=pending[index];
        const restore={
          // _restore 只抑制「加入音訊」的中間 history；完成後改記錄一筆解除連結。
          _restore:true,
          _routingSourceId:sourceId,
          name:pending.length>1?`${item.name||'影片'} · 原音 ${index+1}`:`${item.name||'影片'} · 原音`,
          timelineLaneId,
          // 解除的是影片本身的音訊，不可再把原容器交給 <audio> 嘗試解碼；交由
          // addAudioFileDesktop 的 ffmpeg cache 路徑建立獨立聲道元素。duration 要存
          // 下來，專案重開時即使 ffprobe 的 format duration 缺失仍可還原 trim。
          preferCache:true,
          duration:item.dur,
          speed:item.speed, reverse:item.reverse,
          fadeIn:item.fadeIn, fadeOut:item.fadeOut,
          fadeSourceOffset:item.fadeSourceOffset, fadeSourceLength:item.fadeSourceLength,
          ...audioLimiterSnapshot(item),
          offset:item.offset, in:item.in, out:item.out, gain:1, enabled:true
        };
        let asset=null;
        // 直接呼叫 cache 建立器，讓 catch 能保留 ffprobe／ffmpeg 的具體失敗原因；
        // addAudioFileDesktop 仍保留同一 fallback，供一般外部音檔與專案還原使用。
        if(item.path&&DESK) asset=await this._addDesktopCachedAudio(item.path,restore,null,assetOperation);
        else {
          const file=await fileFor(item);
          if(file) asset=await this.addAudioFile(file,restore,assetOperation);
        }
        // A helper may commit the runtime asset just before this operation
        // loses clip ownership.  Track it for rollback before the final gate.
        if(asset) made.push(asset);
        if(!owns()) throw new Error('asset operation cancelled');
        if(!asset) throw new Error('無法建立獨立音訊');
      }
    }catch(error){
      for(const asset of made){ if(this.externalAudioSources.includes(asset)) this.removeExternalAudio(asset.id,{record:false}); }
      if(!owns()) return null;
      console.warn('detach clip audio:',error);
      const reason=String(error?.message||'').trim();
      setStatus('解除影音連結失敗','err',false,reason||'無法建立獨立音訊，影片原音維持不變');
      showToast(reason?`無法建立獨立音訊：${reason}（影片原音維持不變）`:'無法建立獨立音訊，影片原音維持不變');
      return null;
    }

    if(!owns()) return null;
    for(const item of linked) item.audioDetached=true;
    const active=this._activeClip();
    if(active) this._applyClipAudio(active,this.tlTime());
    else {
      for(const track of this.tracks){
        const source=track.source||'video';
        if(source==='video'||source.startsWith('clip:')) track._srcHidden=true;
      }
      this.applyGains();
    }
    this.recomputeTimelineDuration();
    emit('media:timeline'); notifyAudioTracks();
    emit('history:record','解除影音連結：'+(clip.name||''));
    setStatus('已解除影音連結，可分別剪輯影片與音訊','ok');
    return made.map(asset=>this.externalAudio.get(asset.id));
  },
  /* 自序列移除 clip；可刪除最後一段影片，保留已解除連結／外部音訊做純音訊時間軸。 */
  removeClip(id){
    const c = Seq.byId(id); if(!c) return false;
    this._sequenceEditVersion+=1;
    const wasPlaying=this.playing;
    const playhead=this.displayTime();
    const src = c.audioSrc || (c.primary ? 'video' : ('clip:' + c.id));
    const fingerprint=clipSourceFingerprint(c);
    const stillUsed = State.clips.some(o => o !== c && clipSourceFingerprint(o)===fingerprint);
    if(!stillUsed&&src==='video') this._disposeAltPrimaryAudio();
    if(!stillUsed && src.startsWith('clip:')){
      this._clipRuntimeReadySources?.delete(fingerprint);
      this.tracks = this.tracks.filter(tr => {
        if(tr.source === src){
          this._disposeMediaElement(tr.el);
          try{ tr.gain && tr.gain.disconnect(); }catch(e){}
          return false;
        }
        return true;
      });
    }
    if(!stillUsed && src==='video'){
      // video 的 MediaElementSource 不能安全地重新建立；保留節點但讓它不再進入 mixer。
      for(const track of this.tracks){ if((track.source||'video')==='video') track._srcHidden=true; }
    }
    if(!stillUsed && src==='video'){
      const hadPendingSourceWork=this.pendingChannels.length>0||!!this._ingestDoneHandler;
      this.pendingChannels=[];
      if(this._ingestDoneHandler){
        window.removeEventListener('desk:ingest-done',this._ingestDoneHandler);
        this._ingestDoneHandler=null;
      }
      if(hadPendingSourceWork) setStatus('影片來源已移除','');
    }
    if(this.activeClipId === id) this.activeClipId = null;
    Seq.remove(id); Seq.compact(); // 移除後收斂空的頂部視訊軌
    this.recomputeTimelineDuration();
    if(!this.seqOn()){
      // 最後影片被刪除：保留黑畫面與外部音訊，不讓先前影片停留在最後一格。
      this._enterNoVideoTimeline(playhead,wasPlaying);
    }else this.seek(Math.min(playhead, State.duration || 0)); // 重新解析目前位置（可能已成間隙）
    notifyAudioTracks();
    emit('media:timeline'); emit('render:videoSub');
    return true;
  },

  /* --- 播放控制 --- */
  observePlayerPlaybackState(running,detail={}){
    return this._ensurePresentationSession().observePlaybackState(running,detail);
  },
  _commitObservedPlaybackState(running,detail={}){
    if(running){
      const ownsTarget=this.capturePlaybackTargetOwnership();
      const owns=()=>ownsTarget()&&(!detail.owns||detail.owns());
      this.ensureCtx();
      const sourceTime=this.vTime();
      const timelineTime=this.tlTime();
      this.playing=true;
      emit('ticker:wake');
      this._playback.startFollowers(sourceTime,timelineTime,{owns});
      if(!owns()||!this.playing) return;
      const playBtn=$('playBtn'); if(playBtn) playBtn.textContent='⏸';
      video.dispatchEvent(new Event('play'));
      return;
    }
    const owns=typeof detail.owns==='function'?detail.owns:()=>true;
    if(!owns()) return;
    this._playback.cancelStart();
    this._cancelReverseStartup();
    // FPS-SYNC（I3/I4）：播放器回報真正停止時只提交時鐘，不再反向控制播放器；
    // 但靜止權威位置仍必須經唯一格網吸附，不能留下 ended 的任意來源秒數。
    const virtual=this._virtualTimeline();
    const clip=this.seqOn()?this._activeClip():null;
    this._transport.pause({
      sourceTime:this.vTime(),clip,virtual,playbackRate:video.playbackRate||1,
      useGap:this.seqOn(),fps:State.fps,dropFrame:State.dropFrame,
    });
    if(!owns()) return;
    this.stopBufferSources();
    if(!owns()) return;
    this.stopElementSources();
    if(!owns()) return;
    this.playing=false;
    const playBtn=$('playBtn'); if(playBtn) playBtn.textContent='▶';
    video.dispatchEvent(new Event('pause'));
  },
  _suspendPlaybackForPresentation(){
    this._playback.cancelStart();
    getPlayerAdapter().pause().catch(()=>{});
    this.stopBufferSources();
    this.stopElementSources();
    if(this._gap) this._transport.freezeGap({playbackRate:video.playbackRate||1});
    if(this._transport.virtualStartedAt!==null){
      this._transport.freezeVirtual({playbackRate:video.playbackRate||1});
    }
  },
  _resumePlaybackAfterPresentation(){
    if(!this.playing) return;
    const target=this._transport.pausedTime??this.displayTime();
    this._startPresentedPlayback(target);
  },
  _failPlaybackPresentation(result){
    this._cancelReverseStartup();
    this._clearCoreIdleHoldTimer();
    this._playback.cancelStart();
    this.stopBufferSources();
    this.stopElementSources();
    getPlayerAdapter().pause().catch(()=>{});
    this.playing=false;
    const playBtn=$('playBtn'); if(playBtn) playBtn.textContent='▶';
    video.dispatchEvent(new Event('pause'));
    const reason=result?.status==='timeout'?'等待畫面逾時':'畫面載入失敗';
    const detail=result?.detail||result?.error?.message;
    if(detail||result?.message)setStatus(result?.message||`${reason}，播放已暫停`,'err',false,detail);
    else setStatus(`${reason}，播放已暫停`,'err');
  },
  async _startPresenterPlayback({owns:upstreamOwns=()=>true,started=()=>{},clip=null,pauseBeforePrepare=false}={}){
    // 畫格呈現與起播接受是不同證據。初次播放、呈現後續播及自動跨段
    // 共用此 owner；晚到 play 完成不可啟動另一個播放意圖的 follower。
    const adapter=getPlayerAdapter(),active=this._activeClip();
    const source=()=>this.mpvMode?this._mpvPath:(video.currentSrc||video.src);
    const sourcePath=source(),ownsTarget=this.capturePlaybackTargetOwnership();
    if(pauseBeforePrepare&&this.presenterClockMoving()){
      this._transport.seek(this.tlTime(),{duration:State.duration,fps:State.fps,dropFrame:State.dropFrame});
    }
    const request={phase:'preparing'};this._presenterStart=request;
    const owns=()=>this._presenterStart===request&&this.playing&&ownsTarget()&&upstreamOwns()
      &&getPlayerAdapter()===adapter&&this._activeClip()===active&&source()===sourcePath;
    request.owns=owns;
    this.stopBufferSources();this.stopElementSources();
    this._publishPreviewState();
    try{
      if(pauseBeforePrepare){await adapter.pause();if(!owns())return null;}
      const initialSource=this.vTime(),initialTimeline=active?Seq.toTimeline(initialSource,active):initialSource;
      let prepared=await this._playback.prepareFollowers(initialSource,initialTimeline,{owns});
      if(!prepared||!owns())return null;
      request.cancel=()=>prepared.cancel();
      // A paused native seek can acknowledge its target while video is still
      // buffering. Only real playback readiness may release cached followers;
      // otherwise drift correction repeatedly replays audio against that clock.
      const waitForReady=this.mpvMode&&prepared.requiresPlayingClock&&!this._nativeReverse&&!active?.reverse;
      request.phase='waiting';
      this._publishPreviewState();
      const accepted=await adapter.play(waitForReady?{waitForReady:true}:undefined);
      if(!owns()) return null;
      if(waitForReady){
        if(accepted?.ready!==true||!Number.isFinite(accepted.sourceTime)){
          prepared.cancel();throw new Error('原生播放器未確認可播放');
        }
        if(accepted.sourceTime>this._mpvTime)this._mpvTime=accepted.sourceTime;
      }
      let sourceTime=this.vTime(),timelineTime=active?Seq.toTimeline(sourceTime,active):sourceTime;
      // A slow native play ACK can already have crossed an activity boundary.
      // Rebuild the whole group once from that accepted clock; never chase it
      // repeatedly while the individual NAS channels are still seeking.
      if(!prepared.matches(sourceTime,timelineTime)){
        request.phase='preparing';this._publishPreviewState();
        prepared.cancel();prepared=await this._playback.prepareFollowers(sourceTime,timelineTime,{owns});
        if(!prepared||!owns())return null;
      }
      const retry=this._reverseStartup;
      const recovering=retry?.phase==='restarting'&&retry.owns();
      if(waitForReady&&this._nativeNeedsBuffering()){
        this._holdNativeFollowers();return null;
      }
      request.phase='committing';
      this._publishPreviewState();
      if(recovering||this._nativeReverse)prepared.cancel();
      else if(!await prepared.commit()||!owns())return null;
      this._presenterStart=null;
      // ACK 等待期間播放器可以已前進；來源與時間軸必須取自同一時刻、
      // 同一片段，不能讓原音或外音重新從較早的 requested target 起播。
      sourceTime=this.vTime();timelineTime=active?Seq.toTimeline(sourceTime,active):sourceTime;
      this._lastSeekTime=null;
      if(recovering){
        // 同一次復原沿用原 budget；命令接受不代表原生時鐘已恢復。
        retry.resume=started;
        this._armReverseStartup(retry);
      }else{
        this._watchReverseStartup(sourceTime);
        started(sourceTime,timelineTime,{elementsPrepared:true});
      }
      return true;
    }catch(error){
      if(!owns()) return null;
      this.pause({seekOnPause:false});
      const message=clip?`無法播放影片段「${clip.name}」`:'無法播放影片，播放已暫停';
      setStatus(message,'err',false,error?.message||String(error));
      if(clip) showToast(message);
      return false;
    }finally{if(this._presenterStart===request)this._presenterStart=null;this._publishPreviewState();}
  },
  _cancelReverseStartup(){
    clearTimeout(this._reverseStartup?.timer);
    this._reverseStartup=null;
  },
  _observeReverseStartup(sourceTime){
    const work=this._reverseStartup;
    if(!work) return;
    if(!work.owns()){this._cancelReverseStartup();return;}
    if(!(sourceTime<work.sourceTime-1e-6)) return;
    // loadfile 的初始時間不是播放進展，只有重新呈現並送出 play 後才計算。
    if(work.phase==='recovering') return;
    work.progressed=true;
    if(work.phase==='restarting') return;
    this._cancelReverseStartup();
    work.resume?.(sourceTime,Seq.toTimeline(sourceTime,work.clip));
  },
  async _watchReverseStartup(sourceTime){
    this._cancelReverseStartup();
    const clip=this._activeClip(),adapter=getPlayerAdapter(),path=this._mpvPath;
    if(!this.mpvMode||this._nativeReverse||this.webCodecsTakeover()||this._gap||!clip?.reverse||Seq.isStill(clip)
      ||State.videoTracks[clip.vtrack]?.visible===false
      ||!this._reverseProxyActive||path!==this._reverseProxyPath||clip.path!==this._reverseProxySourcePath||!DESK?.fileURL) return;
    const rate=this._clipPlaybackRate(clip),ownsTarget=this.capturePlaybackTargetOwnership();
    if(!(rate>0)||!Number.isFinite(rate)||!Number.isFinite(sourceTime)||sourceTime<=clip.in) return;
    const range=[clip.in,clip.out,clip.speed,clip.offset,clip.vtrack],mother=clip.path;
    const work={clip,path,rate,sourceTime,phase:'index',retried:false};
    this._reverseStartup=work;
    work.owns=()=>this._reverseStartup===work&&this.playing&&ownsTarget()&&this.mpvMode
      &&getPlayerAdapter()===adapter&&this._activeClip()===clip&&clip.path===mother&&clip.reverse
      &&clip.in===range[0]&&clip.out===range[1]&&clip.speed===range[2]&&this._clipPlaybackRate(clip)===rate
      &&clip.offset===range[3]&&clip.vtrack===range[4]&&State.videoTracks[clip.vtrack]?.visible!==false
      &&this._mpvPath===path&&this._reverseProxyActive&&!this._nativeReverse&&!this.webCodecsTakeover();
    try{
      const delay=await this._reverseStartupDelay(work);
      if(!work.owns()) return;
      if(delay==null){this._cancelReverseStartup();return;}
      work.delay=delay;
      this._armReverseStartup(work);
    }catch(_){if(work.owns())this._cancelReverseStartup();}
  },
  async _reverseStartupDelay(work){
    const url=await DESK.fileURL(work.path);
    if(!work.owns()) return null;
    const adapter=getPlayerAdapter();
    const clock=adapter.sourceClock(url)||(work.path?adapter.sourceClock(work.path):null),frame=await sourceFrameWindow(url,work.sourceTime,clock);
    if(!work.owns()) return null;
    const previous=frame&&await sourceFrameWindow(url,frame.start-1e-6,clock);
    // 真正相鄰 PTS 支持 VFR 與低格率持格；平均 FPS 與 ACK 都不是進展證據。
    if(!previous||!(previous.start>=work.clip.in&&previous.start<frame.start&&previous.end>=frame.start-1e-6)) return null;
    // 觀察值只證明正在顯示這格，不一定揭露 seek 留在格內的起始相位。
    // 用可見區間上界涵蓋低 FPS／VFR 的整段持格，不能從 frame.start 少算。
    const delay=(Math.min(frame.end,work.clip.out)-previous.start)/work.rate*1000+1000;
    return Number.isFinite(delay)&&delay<2147483647?delay:null;
  },
  _armReverseStartup(work){
    if(!work.owns()) return;
    work.phase='waiting';
    if(work.progressed||this.vTime()<work.sourceTime-1e-6){
      const sourceTime=this.vTime();this._cancelReverseStartup();
      work.resume?.(sourceTime,Seq.toTimeline(sourceTime,work.clip));return;
    }
    work.timer=setTimeout(()=>{
      if(!work.owns()){if(this._reverseStartup===work)this._cancelReverseStartup();return;}
      if(work.retried){this._failReverseStartup(work);return;}
      void this._recoverReverseStartup(work);
    },work.delay);
  },
  _failReverseStartup(work){
    if(!work.owns()) return;
    this.pause({seekOnPause:false});
    setStatus('反向播放時鐘未恢復，播放已暫停','err',false,'反向播放未能恢復，請重新載入素材');
    showToast('反向播放未能恢復，請重新載入素材');
  },
  async _recoverReverseStartup(work){
    if(!work.owns()) return;
    work.retried=true;work.phase='recovering';
    this.stopBufferSources();this.stopElementSources();
    const adapter=getPlayerAdapter(),transition=this._ensureMpvSourceTransition(),token=transition.begin();
    const sourceOwner=this._assetOperation(null,'reverse-startup-source',()=>getPlayerAdapter()===adapter
      &&this._activeClip()===work.clip&&this._mpvPath===work.path);
    const ownsPausedTarget=this.capturePlaybackTargetOwnership();
    // 保留這次播放資格，但取消舊呈現工作。一般 reset 仍會撤銷整個復原。
    this._presentationSession?.reset('reverse-startup-recovery');this._presentationSession=null;
    const reload=(async()=>{
      const ready={status:'ready'},failed={status:'failed',reason:'reverse-source-reload'};
      await adapter.pause();if(!work.owns()) return ready;
      let issued=false;
      const loaded=await this._intakeSession.queueExclusive(()=>{
        if(!work.owns())return {ok:true};
        issued=true;return adapter.loadfile(work.path);
      });
      if(!loaded||loaded.ok===false) return failed;
      // loadfile 的字幕清除是已發生的來源效果；即使使用者已暫停／新定位，
      // 相同 presenter 與工作區仍要重建「目前」字幕，不能借舊播放資格阻擋。
      if(issued&&this._ownsAssetOperation(sourceOwner))emit('mpv:refreshSubs');
      if(!work.owns()){
        // 已接受的 loadfile 會把實際畫面移到檔頭。僅 Pause 撤銷播放時，
        // 當前暫停目標仍需真呈現；新 seek／工作區會由自己的 request 接管。
        if(issued&&!this.playing&&this._ownsAssetOperation(sourceOwner)&&ownsPausedTarget()){
          ready.presentation=this._ensurePresentationSession().request(this.displayTime(),{timeoutMs:10000}).then(result=>{
            if(!this.playing&&this._ownsAssetOperation(sourceOwner)&&ownsPausedTarget()&&result.status!=='presented'){
              this._failPlaybackPresentation(result);
            }
            return result;
          });
        }
        return ready;
      }
      if(!transition.ready(token,work.sourceTime)) return failed;
      if(await adapter.direction('backward')!==true) return failed;
      if(!work.owns()) return ready;
      await adapter.rate(work.rate);return ready;
    })().catch(()=>({status:'failed',reason:'reverse-source-reload'}));
    this._reverseSourcePromise=reload;
    let loaded;
    try{
      loaded=await reload;
      if(loaded.status==='failed'){this._failReverseStartup(work);return;}
      if(!work.owns()) return;
      if(this._reverseSourcePromise===reload)this._reverseSourcePromise=null;
      const session=this._ensurePresentationSession();
      const result=await session.request(Seq.toTimeline(work.sourceTime,work.clip),{timeoutMs:10000});
      if(!work.owns()) return;
      if(result.status!=='presented'){this._failReverseStartup(work);return;}
      // 定位實際落在鄰格不等於播放進展；以這次真畫格重新取得下一 PTS。
      work.sourceTime=this.vTime();work.delay=await this._reverseStartupDelay(work);
      if(!work.owns()) return;
      if(work.delay==null){this._failReverseStartup(work);return;}
      work.phase='restarting';work.progressed=false;
      session.setPlaybackIntent(true);
    }catch(_){this._failReverseStartup(work);}
    finally{
      // 等待中的 JKL 也須沿這份畫格交接；新 seek 可直接 supersede 此 request。
      if(loaded?.presentation)await loaded.presentation;
      if(this._reverseSourcePromise===reload)this._reverseSourcePromise=null;
      transition.fail(token);
    }
  },
  _startPresentedPlayback(targetTime){
    const requested=Math.max(0,Number(targetTime)||0);
    const ownsTarget=this.capturePlaybackTargetOwnership();
    // 序列：呈現 session 應已完成 clip activation；此處只准啟動已就緒的 presenter。
    if(this.seqOn()){
      const hit=Seq.clipAt(requested);
      if(!hit){
        this.ensureCtx();
        this._lastSeekTime=null;
        this._enterGap(requested,ownsTarget);
        this._playback.startFollowers(requested,requested,{owns:ownsTarget,buffers:false});
        return;
      }
      if(hit.id!==this.activeClipId||this._gap){
        this._failPlaybackPresentation({status:'failed'});
        return;
      }
      // 重新呈現也可能改變音訊載體，配線與活動證據由同一 owner 提交。
      if(!this._playback.prepareClip(hit,requested,()=>ownsTarget()&&this.playing&&Seq.clipAt(requested)===hit,{force:true})) return;
    }
    // 無視訊序列時（含刪除最後視訊段後僅剩外音／靜態圖片／純字幕），一律走虛擬時鐘並保留黑畫面。
    if(this._virtualTimeline()){
      const dur=Number(State.duration)||0;
      const t=dur>0?Math.min(requested,dur):requested;
      this._transport.startVirtual(t,{playbackRate:video.playbackRate||1});
      this.ensureCtx();
      getPlayerAdapter().pause().catch(()=>{});
      if(!this.mpvMode&&video.hasAttribute('src')) video.style.visibility='hidden';
      this._lastSeekTime=null;
      this._playback.startFollowers(t,t,{owns:ownsTarget,buffers:false});
      return;
    }
    this.ensureCtx();
    return void this._startPresenterPlayback({started:(sourceTime,timelineTime,prepared)=>
      this._playback.startFollowers(sourceTime,timelineTime,{...prepared,owns:ownsTarget})});
  },
  play(){
    this._previewFailure=false;
    try{return this._play();}finally{this._publishPreviewState();}
  },
  _play(){
    // mpv 原生倒播只讓影像 transport 運作。Web Audio／外部音訊元素沒有可靠的
    // 反向播放能力，若沿用一般 play() 路徑會聽到「音訊正播、畫面倒播」。
    if(this._nativeReverse&&!this.presentationPending()){
      this.ensureCtx();
      this.stopBufferSources(); this.stopElementSources();
      this.playing=true; $('playBtn').textContent='⏸'; video.dispatchEvent(new Event('play')); emit('ticker:wake');
      void this._startPresenterPlayback();
      return;
    }
    const target=this.displayTime();
    const session=this._ensurePresentationSession();
    this.playing=true;
    const playBtn=$('playBtn'); if(playBtn) playBtn.textContent='⏸';
    video.dispatchEvent(new Event('play'));
    emit('ticker:wake');

    const hit=this.seqOn()?Seq.clipAt(target):null;
    const needsActivation=!!hit&&this._needsClipActivation(hit);
    // 已送出的 loadfile 不能撤回；較新的 Play 先等它收尾，再呈現最新目標。
    if(this._reverseSourcePromise){
      session.setPlaybackIntent(false);
      const pending=this.seek(target),owns=this.capturePlaybackTargetOwnership();
      pending.then(result=>{
        if(!this.playing||!owns()) return;
        if(result.status==='presented')this._ensurePresentationSession().setPlaybackIntent(true);
        else if(result.status!=='cancelled')this._failPlaybackPresentation(result);
      });
      return;
    }
    // 若另一種呈現工作仍在進行，也把目前播放目標併入同一 session，避免舊畫格先起播。
    if(!session.isPlaybackPending()&&(needsActivation||session.isPending())){
      session.requestPlayback(target,{timeoutMs:10000,sourceActivationTimeoutMs:SOURCE_ACTIVATION_TIMEOUT_MS});
    }
    session.setPlaybackIntent(true);
  },
  pause(options={}){
    try{return this._pause(options);}finally{this._publishPreviewState();this._refreshCompletedPreview();}
  },
  _pause({seekOnPause=true}={}){
    const starting=!!this._presenterStart||this._nativeBufferingPending()||!!this._reverseSourcePromise
      ||!!(this._reverseStartup?.retried&&this._reverseStartup.owns());
    this._cancelReverseStartup();
    this._clearCoreIdleHoldTimer();
    this._playback.cancelStart();
    if(this._nativeReverse){
      this._presentationSession?.setPlaybackIntent(false);
      const c=this.seqOn()?this._activeClip():null;
      const paused=this._transport.pause({
        sourceTime:this.vTime(),clip:c,virtual:false,playbackRate:video.playbackRate||1,
        useGap:this.seqOn(),fps:State.fps,dropFrame:State.dropFrame,
      });
      const sourceTime=this._transport.sourceTime(paused,c);
      const adapter=getPlayerAdapter();
      adapter.pause().catch(()=>{});
      const restoringProxy=this._reverseProxyActive&&!c?.reverse;
      this._mpvTime=sourceTime;
      // 正向與母素材還原由同一個 promise 擁有；shuttle.stop() 也會呼叫此入口，
      // 但不得因此再送第二次 direction/loadfile。
      this.setPlaybackDirection('forward').catch(()=>{});
      adapter.rate(1).catch(()=>{});
      if(seekOnPause&&!restoringProxy) this._seekMpv(sourceTime).catch(()=>{});
      this.stopBufferSources(); this.stopElementSources();
      this.playing=false; $('playBtn').textContent='▶';
      this.syncMuteState();
      return;
    }
    const transitionPending=starting||this.playbackTransitionPending()||this._seqSwitching;
    this._presentationSession?.setPlaybackIntent(false);
    if(transitionPending){
      // 使用者在 seek 尚未呈現時又按暫停：保留目標播放點，讓晚到畫格只完成
      // 靜止呈現，不得拿舊 presenter clock 覆寫或重新啟動音訊。
      this._suspendPlaybackForPresentation();
      // Automatic HTML handoff has no presentation waiter. Cancel its owned
      // raw seek now so late duration metadata cannot overwrite this pause.
      if(!this.mpvMode&&this._seqSwitching&&!this.playbackTransitionPending()){
        // An automatic handoff has selected its next clip before that clip is
        // ready. Revoke the unfinished activation as well as its raw seek so
        // the next Play must present the preserved target through the session.
        this._seekIntentVersion+=1;
        this.activeClipId=null;
        getPlayerAdapter().cancelElementSeek(video);
      }
      this.playing=false;
      const playBtn=$('playBtn'); if(playBtn) playBtn.textContent='▶';
      video.dispatchEvent(new Event('pause'));
      return;
    }
    const virtual=this._virtualTimeline();
    const _c=this.seqOn()?this._activeClip():null;
    const paused=this._transport.pause({
      sourceTime:this.vTime(),clip:_c,virtual,playbackRate:video.playbackRate||1,
      useGap:this.seqOn(),fps:State.fps,dropFrame:State.dropFrame,
    }); // FPS-SYNC：暫停時由 transport 統一吸附到時間軸影格
    if(this.seqOn() && this._gap){
      // 間隙中暫停：凍結虛擬時鐘
      this.stopElementSources();
      this.playing=false; $('playBtn').textContent='▶'; video.dispatchEvent(new Event('pause')); return;
    }
    if(virtual){
      this.stopBufferSources(); this.stopElementSources();
      getPlayerAdapter().pause().catch(()=>{});
      this.playing=false; $('playBtn').textContent='▶'; video.dispatchEvent(new Event('pause')); return;
    }
    const _ps=this._transport.sourceTime(paused,_c); // 播放器（來源）時間
    getPlayerAdapter().pause().catch(()=>{});
    if(this.mpvMode) this._mpvTime = _ps;

    if(seekOnPause) this._seekMpv(_ps).catch(()=>{});
    this.stopBufferSources(); this.stopElementSources(); this.playing=false; $('playBtn').textContent='▶';
  },
  toggle(){ this.playing?this.pause():this.play(); },
  seek(t, options={}){
    this._previewFailure=false;
    const result=this._seek(t,options),version=this._seekIntentVersion;
    this._publishPreviewState();
    Promise.resolve(result).then(value=>{
      if(version!==this._seekIntentVersion)return;
      this._previewFailure=value?.status==='failed'||value?.status==='timeout';this._publishPreviewState();
      this._refreshCompletedPreview();
    },()=>{if(version===this._seekIntentVersion){this._previewFailure=true;this._publishPreviewState();}});
    return result;
  },
  _seek(t, options={}){
    this._clearCoreIdleHoldTimer();
    this._nativeBuffering=null;
    let previewChanged=false;
    const resumeRecovery=!!(this._reverseStartup?.retried&&this._reverseStartup.owns());
    const seekVersion=++this._seekIntentVersion;
    this._seekIntentOwner=options.playbackOwner||null;
    const replaced=()=>seekVersion!==this._seekIntentVersion;
    const cancelled=()=>Promise.resolve({status:'cancelled',reason:'newer-seek'});
    this._cancelReverseStartup();
    // 有影片時才設上限；無影片時允許任意位置（空專案先排字幕）。
    // FPS-SYNC：每次 seek 都由 transport 以唯一格網吸附，並記下暫停權威位置。
    t=this._transport.seek(t,{duration:State.duration,fps:State.fps,dropFrame:State.dropFrame});
    renderCurrentTimecode(t);
    const seekBar=$('seekBar'); if(seekBar) seekBar.value=Math.round(t*1000);
    // 停止舊 buffer 與 element（含疊合 clone），再定位或同步通知新目標。
    if(this.playing){ this.stopBufferSources(); this.stopElementSources(); }
    if(replaced()) return cancelled();
    const targetClip=this.seqOn()?Seq.clipAt(t):null;
    if(targetClip){
      const sourceDiff=this.mpvMode
        ? this._clipPreviewPath(targetClip)!==this._mpvPath
        : (()=>{ const u=this._clipPreviewUrl(targetClip); return !!u&&!this._sameMediaUrl(u,video.currentSrc||video.src); })();
      if(sourceDiff){
        previewChanged=true;
        this.cancelPresentation('preview-source-changed');
      }
    }
    if(replaced())return cancelled();
    // 外部音檔依 placement 先對到播放目標；真正起播仍要等 session 收到實際畫格。
    for(const tr of this.tracks){
      if(tr.kind!=='element'||!tr.el) continue;
      const source=tr.source||'';
      if(!source.startsWith('ext-')) continue;
      const off=this.externalAudio.sourceTime(source,t);
      try{ if(off==null){getPlayerAdapter().cancelElementSeek(tr.el);tr.el.pause();} else {getPlayerAdapter().seekElement(tr.el,off)?.catch?.(()=>{});} }catch(e){}
      if(replaced()) return cancelled();
    }
    // 保留 UI 對目標位置的即時回應；presentation session 稍後會用實際畫格再提交一次。
    window.dispatchEvent(new CustomEvent('mpv:seeked',{detail:t}));
    if(replaced()) return cancelled();
    emit('media:playhead');
    emit('ticker:wake');
    if(replaced()) return cancelled();
    const presentationTolerance=Number(options?.presentationTolerance);
    const hasPresentationTolerance=options?.presentationTolerance!=null
      &&Number.isFinite(presentationTolerance);
    const request=()=>{
      if (options.signal?.aborted) return cancelled();
      const session=this._ensurePresentationSession();
      const pending=session.requestPlayback(t,{
        timeoutMs:10000,
        sourceActivationTimeoutMs:SOURCE_ACTIVATION_TIMEOUT_MS,
        ...(hasPresentationTolerance?{tolerance:Math.max(0,presentationTolerance)}:{}),
        ...(options.whilePresented ? { whilePresented: options.whilePresented, signal: options.signal } : {}),
      });
      if((resumeRecovery||previewChanged||options.resumePlayback)&&this.playing)session.setPlaybackIntent(true);
      return pending;
    };
    const restoringMother=this._reverseRestorePromise;
    const restoring=restoringMother||this._reverseSourcePromise;
    if(!restoring) return this._latestSeekPromise=request();
    // 播放目標與 UI 已同步更新；真正的 presenter 要等 Proxy 切回母素材。
    // restore 會 reset 舊 presentation session，若提前建立 request 會被取消。
    return this._latestSeekPromise=restoring.then(restored=>{
      if(replaced() || options.signal?.aborted) return cancelled();
      if(restored?.status==='failed'){
        this._failPlaybackPresentation(restored);
        return restored;
      }
      if(restored===false&&restoringMother) return {status:'failed',reason:'source-restore'};
      return request();
    });
  },
  // FPS-SYNC：編輯後重新呈現只能沿用仍有效的播放目標，不能覆寫較新的 seek。
  capturePlaybackTargetOwnership(owner=null){
    const version=this._seekIntentVersion;
    const operation=this._assetOperation(null,'clip-edit-playback-target');
    return ()=>this._ownsAssetOperation(operation)&&(this._seekIntentVersion===version
      ||(owner!=null&&this._seekIntentOwner===owner));
  },
  /* 外部音訊不隸屬影片 clip；在它自己的開始／結束邊界才一次性 seek/play 或 pause。
     這可處理「影片已結束但音檔稍後才開始」與修剪後的音檔尾端，且不會每幀造成播放抖動。 */
  // localT=當前 clip 的來源時間；tlT=時間軸時間（ext-* 參考音用；未給則同 localT）。
  // 序列模式：被 _srcHidden 的（其他 clip / 已切換音源）不播，避免多段音訊同時出聲。
  startElementSources(localT, tlT){ this._playback.startElements(localT,tlT); },
  _restartElements(){ this._audioRouter.restartElements(); },
  stopElementSources(){ this._playback.stopElements(); },
  startBufferSources(offset){ this._playback.startBuffers(offset); },
  stopBufferSources(){ this._playback.stopBuffers(); },
  syncAudioDrift(){
    if(this._reverseStartup){
      if(!this._reverseStartup.owns()) this._cancelReverseStartup();
      else if(this._reverseStartup.phase!=='index') return;
    }
    this._audioRouter.syncDrift();
  },
  scrubAudio(t, duration = 0.15) {
    this._audioRouter.scrubAudio(t, duration);
  },
  setReverseShuttleMuted(muted){
    this._reverseShuttleMuted=!!muted;
    if(this._reverseShuttleMuted){
      this.stopBufferSources(); this.stopElementSources();
      video.muted=true;
      getPlayerAdapter().mute(true).catch(()=>{});
    }else this.syncMuteState();
    this._publishPreviewState();
  },
  reverseShuttleMuted(){ return this._reverseShuttleMuted; },
  syncMuteState(){
    this.applyGains();
  },
  _syncCarrierMute(interpretation){
    const active=this._activeClip();
    const source=active ? (active.audioSrc || (active.primary ? 'video' : ('clip:' + active.id))) : 'video';
    const mix=interpretation.sourceReplaced(source);
    const channels=this.sourceChannels(source);
    // Proxy/聲道快取尚未就緒時，carrier 仍由已註冊的母素材配線控制。
    // descriptor 只是同一可聽性規則的輸入，不在這裡另算 bus M/S。
    const sourceId=active?.audioSourceId;
    const routedChannels=channels.length?channels:(State.audioProject?.sourceMaps?.[sourceId]?.channels||[])
      .map(channel=>({source,audioSourceId:sourceId,sourceStream:channel.sourceStream,sourceChannel:channel.sourceChannel,
        muted:!!active?.muted,_srcHidden:this.activeSource!==null&&this.activeSource!==source}));
    const silent=this.sourceMuted(source)||(routedChannels.length>0&&!routedChannels.some(track=>interpretation.monitorTrackState(track).audible));
    if(video) video.muted = this._reverseShuttleMuted||mix||silent ? true : (State.muted || !!active?.audioDetached || !!active?.reverse);
    const provisional=this._previewMix;
    if(provisional)provisional.gain.gain.value=0;
    if(!this.mpvMode&&(active?.web?.previewKind==='proxy'||active?.web?.previewKind==='stream')){
      // A rendered mono mix cannot isolate one of its original channels.
      // Only use it while every source channel has the same effective gain.
      const gains=routedChannels.map(track=>interpretation.monitorTrackState(track)).map(state=>state.audible?state.gain:0);
      const gain=gains[0]||0;
      const allowed=provisional && provisional.sourceId===sourceId && !mix && !channels.length
        && gain>0 && gains.every(value=>value===gain);
      // The file stores the mean to leave headroom. The final mono elements
      // sum at the master, so restore the same scale during the handoff.
      if(allowed)provisional.gain.gain.value=gain*gains.length;
      if(!allowed)video.muted=true;
    }
    if(this.mpvMode){
      const sourceHasElements=!!source&&this.tracks.some(track=>
        (track.kind==='buffer'||track.kind==='element')&&
        (track.source||'video')===source&&!track._srcHidden);
      const adapter=getPlayerAdapter();
      const mpvHoldsMotherAudio=!this.webCodecsTakeover()&&!!active?.path&&(!this._mpvPath||this._mpvPath===active.path)&&routedChannels.length>0;
      if(sourceHasElements||this._reverseShuttleMuted||active?.audioDetached||active?.reverse||!mpvHoldsMotherAudio){
        adapter.mute(true).catch(()=>{});
      }else{
        const gains=routedChannels.map(track=>{
          const state=interpretation.monitorTrackState(track);
          const gain=state.audible?state.gain:0;
          const gainL=state.audible?state.gainL:0;
          const gainR=state.audible?state.gainR:0;
          const stereo=Math.abs(gainL-gain)>1e-6||Math.abs(gainR-gain)>1e-6;
          return stereo
            ? {sourceStream:track.sourceStream,sourceChannel:track.sourceChannel,gain,gainL,gainR}
            : {sourceStream:track.sourceStream,sourceChannel:track.sourceChannel,gain};
        });
        adapter.syncAudioMix(gains,State.muted||silent).catch(error=>{
          console.warn('native audio mix:',error);
          setStatus('原生音訊配線套用失敗，請重新開啟素材','err');
        });
      }
    }
  },
  /* mpv 原音尚無 WebAudio 聲道時，只有可見音量表要求即時母素材取樣。 */
  _nativeMeter:null,
  clearNativeMeter(){ this._nativeMeter?.clear(); },
  _meterTracks(){
    const clip=this._activeClip();
    const source=clip?(clip.audioSrc||(clip.primary?'video':'clip:'+clip.id)):null;
    const cached=this.tracks.some(track=>(track.source||'video')===source
      &&(track.kind==='element'||track.kind==='buffer')&&!track._srcHidden);
    if(!DESK?.readAudioMeter||!this.mpvMode||!this.presenterClockMoving()
      ||this.presentationPending()||this.inGap()||!clip?.path||Seq.isStill(clip)
      ||clip.audioDetached||clip.reverse||this._reverseShuttleMuted||State.muted
      ||this.sourceMuted(source)||cached){
      this.clearNativeMeter();
      return this.tracks;
    }
    this._nativeMeter ||= createNativeAudioMeterClient({
      read:request=>DESK.readAudioMeter(request),
      stop:()=>DESK.stopAudioMeter?.(),
    });
    // 只給本次電平解讀使用；取樣不能冒充播放器或寫進可儲存的 Media.tracks。
    const channels=State.audioProject?.sourceMaps?.[clip.audioSourceId]?.channels||[];
    const meters=channels.map(channel=>{
      const prior=this.tracks.find(track=>track.audioSourceId===clip.audioSourceId
        &&track.sourceStream===channel.sourceStream&&track.sourceChannel===channel.sourceChannel);
      return {...prior,kind:'native',source,audioSourceId:clip.audioSourceId,
        sourceStream:channel.sourceStream,sourceChannel:channel.sourceChannel,
        muted:prior?.muted??!!clip.muted,solo:prior?.solo??false,volume:prior?.volume??1,
        _srcHidden:this.activeSource!==null&&this.activeSource!==source};
    });
    const tracks=this.tracks.filter(track=>(track.source||'video')!==source
      ||(track.kind!=='native'&&track.kind!=='nativeTrack')).concat(meters);
    const interpretation=createProjectAudioInterpretation({audioProject:State.audioProject,
      mediaTracks:tracks,externalSources:this.externalAudioSources});
    const nativeTracks=new Set(meters);
    const mixes=(State.audioProject?.buses||[]).map(bus=>({busId:String(bus.id),
      inputs:interpretation.routedTrackStatesForBus(bus.id,{requireAnalyser:false})
        .filter(({track})=>nativeTracks.has(track))
        .map(({track,gain})=>({sourceStream:track.sourceStream,sourceChannel:track.sourceChannel,gain})),
    })).filter(mix=>mix.inputs.length);
    if(!mixes.length){
      this.clearNativeMeter();
      return tracks;
    }
    const snapshot=this._nativeMeter.sample({path:audioMotherPath(clip)||clip.path,
      time:this.vTime(),rate:this.audioSourceRate(source,this.tlTime()),
      sourceKey:`${this._bgVersion}:${clip.id}:${this._seekIntentVersion}`,mixes});
    if(snapshot){
      for(const track of meters){
        const level=snapshot.levels.find(item=>item.sourceStream===track.sourceStream&&item.sourceChannel===track.sourceChannel);
        track.meterPeak=level?.level??0;
        // Shared identity proves all native inputs use one aligned PCM window.
        track.meterBusLevels=snapshot.busLevels;
      }
    }
    return tracks;
  },
  /* 專案 bus 的 M/S/音量套在每個來源聲道路由之後。
     預覽為立體聲監聽，複製到多個 bus 時取可聽 route 的最大有效增益，避免把同一個
     聲道在瀏覽器預覽中不必要地疊加數次；匯出端則會依 bus 逐一完整混音。 */
  projectAudioInterpretation({metering=false}={}){
    return createProjectAudioInterpretation({
      audioProject:State.audioProject,
      mediaTracks:metering?this._meterTracks():this.tracks,
      externalSources:this.externalAudioSources,
    });
  },
  projectRouteState(track){
    return this.projectAudioInterpretation().projectRouteState(track);
  },
  projectBusById(id){ return (State.audioProject?.buses||[]).find(bus=>String(bus.id)===String(id))||null; },
  toggleProjectBusMute(id){ const bus=this.projectBusById(id); if(!bus)return; bus.muted=!bus.muted; this.applyGains(); notifyAudioTracks(); emit('media:timeline'); },
  toggleProjectBusSolo(id){ const bus=this.projectBusById(id); if(!bus)return; bus.solo=!bus.solo; this.applyGains(); notifyAudioTracks(); emit('media:timeline'); },
  setProjectBusVolume(id,value){ const bus=this.projectBusById(id); if(!bus)return; bus.volume=Math.max(0,Number(value)||0); this.applyGains(); },
  /* 「這條聲道現在聽得到嗎」的唯一判定。applyGains 與混音器電平表都必須走它。

     以前混音器自己在 mixer.js 重寫了一份（_busRouteTracks），漏掉 projectRouteState
     裡的外部素材 placement gain——外部音檔被停用（enabled===false）時實際增益是 0，
     但電平表照樣把它算進來，於是【表在跳、卻沒有聲音】。
     兩份判定回答同一個問題卻各寫一次，遲早分歧；已收斂到這裡。 */
  trackAudible(track){
    return this.projectAudioInterpretation().trackState(track).audible;
  },

  /* 相容入口：只取某條 project bus 的可聽聲道。電平表本身必須改用下方 states，
     因為裸 track 不帶 route／placement／bus 的最終 gain。 */
  routedTracksForBus(busId){
    return this.projectAudioInterpretation().routedTracksForBus(busId);
  },
  routedTrackStatesForBus(busId){
    return this.projectAudioInterpretation().routedTrackStatesForBus(busId);
  },

  applyGains(){
    AudioEngine.pruneReverseSources();
    const interpretation=this.projectAudioInterpretation();
    for(const tr of this.tracks){
      const state=interpretation.monitorTrackState(tr);
      AudioEngine.applyTrackMonitorGains(tr,state);
    }
    AudioEngine.setMasterGain(State.muted?0:1);
    this._syncCarrierMute(interpretation);
  },
  getSources(){
    const seen=new Set(); const srcs=[];
    for(const tr of this.tracks.filter(t=>t.kind==='buffer'||t.kind==='native'||t.kind==='element'||t.kind==='nativeTrack')){
      const s=tr.source||'video';
      if(!seen.has(s)){
        seen.add(s);
        const external=this.externalAudioSources.find(asset=>asset.audioSrc===s||asset.source===s);
        srcs.push({id:s,label:s==='video'?'原音':(external?.name||s.replace(/^ext-/,''))});
      }
    }
    return srcs;
  },
  /* ===== 音訊軌列（階段2）：把序列片段依 audioSrc 分組，每組＝一條音訊軌（一個音源） =====
     'video'＝主影片原音（含其切割片段，共用同一音源）；'clip:x'＝各自加入的影片音訊。
     依時間軸首次出現排序，供時間軸畫「每音源一條波形列」。 */
  audioSources(){
    const map=new Map();
    for(const c of State.clips){
      const s=c.audioSrc || (c.primary?'video':('clip:'+c.id));
      let g=map.get(s); if(!g){ g={srcId:s, clips:[], firstOff:c.offset}; map.set(s,g); }
      g.clips.push(c); if(c.offset<g.firstOff)g.firstOff=c.offset;
    }
    const arr=[...map.values()].sort((a,b)=>a.firstOff-b.firstOff);
    for(const g of arr) g.label = g.srcId==='video' ? '原音（主影片）' : (g.clips[0]?.name || g.srcId.replace(/^clip:/,'片段 '));
    return arr;
  },
  /* 某音源的混音器聲道（Media.tracks 內 source 相符者）；音源層級的 靜音/獨奏/音量＝對其所有聲道聚合套用 */
  sourceChannels(srcId){ return this.tracks.filter(t=>(t.source||'video')===srcId && (t.kind==='buffer'||t.kind==='native'||t.kind==='element'||t.kind==='nativeTrack')); },
  sourceMuted(srcId){
    const ch=this.sourceChannels(srcId);if(ch.length)return ch.every(track=>track.muted);
    const clips=(State.clips||[]).filter(clip=>(clip.audioSrc||(clip.primary?'video':'clip:'+clip.id))===srcId);
    return clips.length>0&&clips.every(clip=>clip.muted);
  },
  toggleSourceMute(srcId){
    const ch=this.sourceChannels(srcId);
    const m=!this.sourceMuted(srcId);
    for(const t of ch)t.muted=m;

    // Source controls belong to the mother asset, including every surviving split.
    // Runtime group ids and source ids distinguish same-named independent files.
    const runtimeSource=srcId==='altpri'?'video':srcId;
    const sourceIds=new Set(ch.map(track=>track.audioSourceId).filter(Boolean));
    for(const clip of State.clips||[]){
      const source=clip.audioSrc||(clip.primary?'video':'clip:'+clip.id);
      if(source===runtimeSource||sourceIds.has(clip.audioSourceId)) clip.muted=m;
    }

    this.applyGains();
    notifyAudioTracks();
    emit('history:record',m?'靜音素材原音':'開啟素材原音');
  },
  sourceSolo(srcId){ const ch=this.sourceChannels(srcId); return ch.length>0 && ch.some(t=>t.solo); },
  toggleSourceSolo(srcId){ const ch=this.sourceChannels(srcId); const s=!(ch.length>0&&ch.some(t=>t.solo)); for(const t of ch)t.solo=s; this.applyGains(); notifyAudioTracks(); },
  sourceVolume(srcId){ const ch=this.sourceChannels(srcId); return ch.length? ch.reduce((m,t)=>Math.max(m,t.volume==null?1:t.volume),0) : 1; },
  setSourceVolume(srcId,v){ for(const t of this.sourceChannels(srcId))t.volume=v; this.applyGains(); },
  switchSource(id){
    this.activeSource=id;
    for(const tr of this.tracks) tr._srcHidden=(id!==null && (tr.source||'video')!==id);
    this.applyGains();
    this._restartElements(); // 播放中切換音源：新的可聽元素需重新啟動（隱藏者未在播）
    notifyAudioTracks();
    // 自動切換波形
    let targetIdx = -1;
    if(id === 'video' || id === null) targetIdx = Wave.sources.findIndex(s => (s.sourceId || 'video') === 'video');
    else targetIdx = Wave.sources.findIndex(s => s.sourceId === id);
    if(targetIdx >= 0) { Wave.selectSource(targetIdx); }
    emit('media:srcSel');
  },
  _transportRate:1,
  async prepareClipFreeze(c,time){
    if(!c||c.type==='image'||Seq.byId(c.id)!==c||!Number.isFinite(time)||time<0) return null;
    const motherPath=audioMotherPath(c);
    const operation=this._assetOperation(null,{kind:'clip-freeze-frame',path:motherPath,time},()=>Seq.byId(c.id)===c);
    const owns=()=>this._ownsAssetOperation(operation);
    if(DESK){
      if(!DESK.clipFrame||!motherPath) return null;
      const result=await DESK.clipFrame({path:motherPath,time,fps:getExactFps(c.fps||State.fps||25)});
      if(!owns()||!result?.ok||!result.path) return null;
      const url=await DESK.fileURL(result.path);
      return owns()&&url?{url,time:result.time??time,width:result.width,height:result.height}:null;
    }
    const sourceUrl=c.web?.url;
    if(!sourceUrl) return null;
    const source=document.createElement('video');
    source.preload='auto';source.muted=true;setMediaElementSource(source,sourceUrl);
    try{
      if(await waitForOwnedMediaMetadata(source,{owns,timeoutMs:10000})!=='ready'||!owns()) return null;
      const adapter=getPlayerAdapter();
      const frame=await sourceFrameWindow(sourceUrl,time,adapter.sourceClock(sourceUrl));
      if(!owns()) return null;
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),10000);
      try{
        await adapter.presentElement(source,time,{signal:controller.signal,owns,
          tolerance:1.5/getExactFps(c.fps||State.fps||25),
          ...(frame?{frameStart:frame.start,frameDuration:frame.end-frame.start,frameTarget:time}:{}),
        });
      }finally{clearTimeout(timer);controller.abort();}
      if(!owns()||source.readyState<2) return null;
      const canvas=document.createElement('canvas');canvas.width=source.videoWidth;canvas.height=source.videoHeight;
      canvas.getContext('2d').drawImage(source,0,0);
      return {url:canvas.toDataURL('image/png'),time,width:canvas.width,height:canvas.height};
    }finally{this._disposeMediaElement(source);}
  },
  async ensureClipFreezePreview(c){
    if(!Seq.isFrozen(c)||c.freezeWeb?.url) return true;
    const time=c.freezeTime;
    try{
      const preview=await this.prepareClipFreeze(c,time);
      if(!preview||Seq.byId(c.id)!==c||c.freezeTime!==time) return false;
      c.freezeWeb=preview;
      emit('render:videoSub');emit('media:timeline');
      return true;
    }catch(error){console.warn('clip freeze frame:',error);return false;}
  },
  supportsClipReverse(){ return !!this.mpvMode&&!!getPlayerAdapter().supportsNativeReverse?.(); },
  async prepareClipReverse(c,{owns=()=>true}={}){
    if(!owns()) return false;
    const motherPath=audioMotherPath(c);
    if(!this.supportsClipReverse()||!DESK?.ingest||!motherPath||Seq.byId(c.id)!==c) return false;
    if(this._reverseProxyPath&&this._reverseProxySourcePath===motherPath) return true;
    const operation=this._assetOperation(null,{kind:'clip-reverse-proxy',path:motherPath},()=>Seq.byId(c.id)===c&&owns());
    try{
      const result=await MediaIntakeJobs.ingest({path:motherPath,duration:c.dur,needsProxy:true,audio:[],queue:true,interactive:true});
      if(!this._ownsAssetOperation(operation)||!result?.proxy) return false;
      this._reverseProxyPath=result.proxy;
      this._reverseProxySourcePath=c.path;
      return true;
    }catch(error){
      console.warn('clip reverse proxy:',error);
      return false;
    }
  },
  async activateClipReversePreview(c,{owns=()=>true}={}){
    if(!owns()) return false;
    if(this._activeClip()!==c) return true;
    if(!this.reverseShuttleProxyReady()) return false;
    return this._activateReverseShuttleProxy({owns});
  },
  audioSourceRate(source,t){
    const clip=this.externalAudio.bySource(source)||State.clips.find(c=>!Seq.isStill(c)&&Seq.isActiveAt(c,t)&&
      (c.audioSrc||(c.primary?'video':'clip:'+c.id))===source);
    return this._clipPlaybackRate(clip);
  },
  audioSourcePlayback(source,t){
    return this.audioSourcePlaybacks(source,t)[0]||null;
  },
  audioSourcePlaybacks(source,t){
    if(String(source).startsWith('ext-')){
      const asset=this.externalAudio.bySource(source);
      const sourceTime=this.externalAudio.sourceTime(source,t);
      if(!asset) return [null];
      if(sourceTime==null) return [];
      return [{clip:asset,reverse:!!asset.reverse,sourceTime,
        offset:asset.reverse?asset.out-sourceTime:sourceTime,rate:this.audioSourceRate(source,t)}];
    }
    const clips=State.clips.filter(c=>!c.audioDetached&&!Seq.isStill(c)&&Seq.isActiveAt(c,t)&&
      (c.audioSrc||(c.primary?'video':'clip:'+c.id))===source);
    return clips.map(clip=>({clip,reverse:!!clip.reverse,sourceTime:Seq.toSource(t,clip),
      offset:clip.reverse?Seq.toReverseAudio(t,clip):Seq.toSource(t,clip),
      rate:this._clipPlaybackRate(clip)}));
  },
  async prepareClipReverseAudio(c){
    if(!c?.reverse||c.audioDetached||Seq.isStill(c)) return true;
    const external=this.externalAudio.has(c);
    const current=()=>external?this.externalAudio.has(c):Seq.byId(c.id)===c;
    if(!current()) return false;
    this.ensureCtx();
    const source=c.audioSrc||(c.primary?'video':'clip:'+c.id);
    let tracks=this.tracks.filter(track=>(track.source||'video')===source&&(!track._altPrimary||!track._srcHidden));
    const independent=tracks.filter(track=>track.kind==='element'||track.kind==='buffer');
    if(independent.length) tracks=independent;
    const start=c.in,end=c.out,path=c.path,url=c.web?.url;
    const operation=this._assetOperation(null,{kind:'clip-reverse-audio',id:c.id},current);
    const decoded=new Map();
    try{
      const results=await Promise.all(tracks.map(track=>{
        const file=track.file,buffer=track.buffer,effect=!!track._audioEffect,gain=track.gain,analyser=track.analyser;
        const owns=()=>this._ownsAssetOperation(operation)&&current()&&c.reverse&&!c.audioDetached&&!Seq.isStill(c)
          &&c.in===start&&c.out===end&&c.path===path&&c.web?.url===url&&this.tracks.includes(track)
          &&track.file===file&&track.buffer===buffer&&!!track._audioEffect===effect&&track.gain===gain&&track.analyser===analyser
          &&(track.kind==='element'||track.kind==='buffer'||!this.tracks.some(candidate=>!candidate._altPrimary
            &&(candidate.source||'video')===source&&(candidate.kind==='element'||candidate.kind==='buffer')));
        const locator=typeof file==='string'?file:path||url;
        const stream=typeof file==='string'?0:track.sourceStream||0;
        const channel=typeof file==='string'&&!effect?0:track.sourceChannel||0;
        const key=JSON.stringify([c.id,locator,start,end,stream,channel,effect]);
        return AudioEngine.prepareReverseTrack(track,{key,clip:c,start,end,owns,load:async signal=>{
          if(DESK?.reverseAudio&&locator&&typeof locator==='string'&&!locator.startsWith('blob:')){
            const result=await DESK.reverseAudio({path:locator,in:start,out:end,sourceStream:stream});
            if(!owns()||!result?.path) throw new Error('反向音訊載入已失效');
            const reversedURL=await DESK.fileURL(result.path);
            return {url:reversedURL,channel};
          }
          const originalURL=track.el?.currentSrc||track.el?.src||url;
          if(!originalURL) throw new Error('無法取得反轉片段的音訊來源');
          if(!decoded.has(originalURL)) decoded.set(originalURL,(async()=>{
            const data=await fetch(originalURL,{signal}).then(response=>response.arrayBuffer());
            if(!owns()) return null;
            return AudioEngine.decodeSourceAudioData(data,{url:originalURL,owns,signal});
          })());
          const original=await decoded.get(originalURL);
          if(!original||!owns()) throw new Error('反向音訊載入已失效');
          return {buffer:original,channel};
        }});
      }));
      return this._ownsAssetOperation(operation)&&current()&&results.every(Boolean);
    }catch(error){
      if(this._ownsAssetOperation(operation)&&current()) console.warn('clip reverse audio:',error);
      return false;
    }
  },
  async refreshClipPlayback(c,{owns=()=>true,signal,position=null,playbackOwner=null,resumePlayback=false}={}){
    const ownsTarget=this.capturePlaybackTargetOwnership(playbackOwner);
    let requestedVersion=null;
    const cancel=()=>{
      if(requestedVersion!==null&&requestedVersion===this._seekIntentVersion) this.cancelPresentation('clip-edit-cancelled');
    };
    signal?.addEventListener('abort',cancel,{once:true});
    try{
      if(!owns()) return false;
      if(c.reverse&&!Seq.isStill(c)){
        if(!await this.prepareClipReverse(c,{owns})||!owns()) return false;
        if(!await this.prepareClipReverseAudio(c)||!owns()) return false;
      }
      // 素材準備不要求片段仍是呈現層；較新 seek 可在等待期間換到別段。
      if(this._activeClip()===c){
        if(c.reverse&&!Seq.isStill(c)){
          if(!await this.activateClipReversePreview(c,{owns})||!owns()) return false;
        }else if(this._reverseProxyActive){
          if(!await this._restoreReverseShuttleSource({owns})||!owns()) return false;
        }
        if(this._activeClip()===c){
          this._applyClipRate(c);
          if(this.mpvMode&&await getPlayerAdapter().direction(c.reverse?'backward':'forward').catch(()=>false)===false) return false;
          if(!owns()) return false;
          this.syncMuteState();
        }
      }
      if(!owns()) return false;
      if(position==null) return true;
      if(ownsTarget()){
        const pending=this.seek(position,{playbackOwner,resumePlayback});
        requestedVersion=this._seekIntentVersion;
        const result=await pending;
        if(requestedVersion===this._seekIntentVersion) return owns()&&(result===true||result?.status==='presented');
        requestedVersion=null;
      }
      // FPS-SYNC：refresh 落後於新播放目標時，等待那次呈現，不再 seek 舊位置。
      while(owns()){
        const version=this._seekIntentVersion,pending=this._latestSeekPromise;
        if(!pending) return true;
        const result=await pending;
        if(version===this._seekIntentVersion) return owns()&&(result===true||result?.status==='presented');
      }
      return false;
    }finally{signal?.removeEventListener('abort',cancel);}
  },
  _clipPlaybackRate(clip){
    return this._transportRate*(Number(clip?.speed)>0?Number(clip.speed):1);
  },
  _applyClipRate(clip){
    const rate=this._clipPlaybackRate(clip);
    const htmlRate=clamp(rate,0.0625,16);
    // The hidden HTML mirror cannot represent every rate mpv can play.
    // Keep the native transport at the exact product of the clip and monitor rates.
    try{ video.playbackRate=htmlRate; }
    catch(error){ if(error?.name!=='NotSupportedError') throw error; }
    if('preservesPitch' in video) video.preservesPitch=htmlRate>=0.25&&htmlRate<=4;
    if(!this._virtualTimeline()) getPlayerAdapter().rate(rate).catch(()=>{});
    for(const tr of this.tracks){
      if(tr.kind==='element'&&tr.el){
        const source=tr.source||'video';
        const elementRate=clamp(this.audioSourceRate(source,this.displayTime()),0.0625,16);
        try{ tr.el.playbackRate=elementRate; }
        catch(error){ if(error?.name!=='NotSupportedError') throw error; }
        if('preservesPitch' in tr.el) tr.el.preservesPitch=elementRate>=0.25&&elementRate<=4;
      }
    }
  },
  setRate(r){
    const resumeRecovery=!!(this._reverseStartup?.retried&&this._reverseStartup.owns());
    this._cancelReverseStartup();
    this._transport.reanchorGap({playbackRate:video.playbackRate||1});
    if(this._transport.virtualStartedAt!==null && this._virtualTimeline()){
      this._transport.reanchorVirtual({playbackRate:video.playbackRate||1});
    }
    this._transportRate=r;
    this._applyClipRate(this.seqOn()?this._activeClip():null);
    if(resumeRecovery&&this.playing){
      this._presentationSession?.setPlaybackIntent(false);
      this.play();
    }
    if(!this.mpvMode && !this._virtualTimeline() && this.playing&&this.tracks.some(t=>t.kind==='buffer')){ this.stopBufferSources(); this.startBufferSources(this.vTime()); }
  },
  reverseShuttleProxyReady(){
    if(!this.mpvMode||!this._reverseProxyPath||!this._reverseProxySourcePath) return false;
    const clip=this.seqOn()?this._activeClip():null;
    return !!clip&&clip.path===this._reverseProxySourcePath;
  },
  _ensureMpvSourceTransition(){
    if(!this._mpvSourceTransition) this._mpvSourceTransition=createMpvSourceTransition({
      onComplete:token=>this._finishMpvTransitionDuration(token,true),
      onDiscard:token=>this._finishMpvTransitionDuration(token,false),
      onTimeout:()=>{
        setStatus('mpv 切換影片來源後未收到目標畫格', 'err',false,'影片來源切換逾時，請重新定位播放點');
        showToast('影片來源切換逾時，請重新定位播放點');
      },
    });
    return this._mpvSourceTransition;
  },
  _finishMpvTransitionDuration(token,completed){
    const owner=this._mpvTransitionDurationOwner,pending=this._mpvTransitionDurationPending;
    if(!owner||owner.token!==token) return;
    this._mpvTransitionDurationOwner=null;this._mpvTransitionDurationPending=null;
    if(!completed||!pending||pending.owner!==owner||this._gap||this._reverseProxyActive
      ||this._mpvPath!==owner.path||this._activeClip()!==owner.clip||!State.clips.includes(owner.clip)
      ||!getPlayerAdapter().ownsNativeSourceSession(owner.sessionId)) return;
    this.observeMpvEvent(pending.event);
  },
  mpvSourceTransitionPending(){ return this._mpvSourceTransition?.pending()??false; },
  acceptMpvSourceTime(sourceTime){
    return this._mpvSourceTransition?.observe(sourceTime,1.5/getExactFps(State.fps||30))??true;
  },
  _switchReverseShuttleSource(path,proxy,options){
    const switching=this._performReverseShuttleSourceSwitch(path,proxy,options);
    this._reverseSourcePromise=switching;
    switching.then(()=>{if(this._reverseSourcePromise===switching) this._reverseSourcePromise=null;},()=>{if(this._reverseSourcePromise===switching) this._reverseSourcePromise=null;});
    return switching;
  },
  async _performReverseShuttleSourceSwitch(path, proxy,{owns:upstreamOwns=()=>true,reposition=true}={}){
    const adapter=getPlayerAdapter();
    const clip=this._activeClip();
    const presenterOperation=this._assetOperation(null,'reverse-source-presenter',()=>getPlayerAdapter()===adapter);
    const ownsPresenter=()=>this._ownsAssetOperation(presenterOperation);
    const operation=this._assetOperation(null,{kind:'reverse-source',path},()=>getPlayerAdapter()===adapter&&this._activeClip()===clip);
    const owns=()=>this._ownsAssetOperation(operation);
    if(!owns()||!upstreamOwns()) return false;
    const previousPath=this._mpvPath,previousProxy=this._reverseProxyActive;
    const seekVersion=this._seekIntentVersion;
    const sourceTime=Math.max(0,Number(this._mpvTime)||0);
    const transition=this._ensureMpvSourceTransition();
    const token=transition.begin();
    this.resetPresentationSession('mpv-source-switch');
    const loaded=await this._intakeSession.queueExclusive(()=>owns()&&upstreamOwns()?adapter.loadfile(path):null).catch(()=>null);
    if(!ownsPresenter()){ transition.fail(token); return false; }
    if(!loaded||loaded.ok===false){ transition.fail(token); return false; }
    // loadfile 成功後真實播放器已換檔，即使後續 seek 失敗也不能把路徑狀態說成舊檔。
    this._reverseProxyActive=proxy;
    this._mpvPath=path;
    // 片段被同 ID 新物件取代時，仍須記錄 native 實際來源；舊片段不得再定位或清理新片段。
    if(!owns()){ transition.fail(token); return false; }
    if(!transition.ready(token,sourceTime)) return false;
    this._mpvTime=sourceTime;
    if(!upstreamOwns()){
      transition.fail(token);
      // loadfile 已發生，不能只丟棄回覆。相同工作區與 presenter 才有資格還原。
      if(previousPath&&owns()) await this._performReverseShuttleSourceSwitch(previousPath,previousProxy,{owns,reposition:false});
      return false;
    }
    this._applyClipRate(clip);
    if(!proxy){
      const activeClip=this.seqOn()?this._activeClip():null;
      if(activeClip&&activeClip===clip&&clip.path===path&&loaded.sourceSessionId){
        this._mpvTransitionDurationOwner={token,clip,path,sessionId:loaded.sourceSessionId};
      }
      this._setMpvSeekProfile(activeClip);
    }
    if(!reposition||seekVersion!==this._seekIntentVersion){transition.fail(token);return true;}
    try{
      const result=await (proxy?adapter.seek(sourceTime):this._seekMpv(sourceTime));
      if(!owns()){transition.fail(token);return false;}
      if(!upstreamOwns()){
        transition.fail(token);
        if(previousPath&&owns()) await this._performReverseShuttleSourceSwitch(previousPath,previousProxy,{owns,reposition:false});
        return false;
      }
      if(result===false) throw new Error('mpv seek failed');
      // FPS-SYNC：command ack 尚未帶來 time-pos 時，新 seek 已擁有呈現目標；
      // 舊來源 transition 不能繼續等待原目標，否則會封鎖新畫格直到假逾時。
      if(seekVersion!==this._seekIntentVersion){transition.fail(token);return true;}
    }catch(_){ transition.fail(token); return false; }
    emit('mpv:refreshSubs');
    return true;
  },
  async _activateReverseShuttleProxy(options){
    if(this._reverseProxyActive||!this.reverseShuttleProxyReady()) return this._reverseProxyActive;
    return this._switchReverseShuttleSource(this._reverseProxyPath,true,options);
  },
  async _restoreReverseShuttleSource(options){
    if(!this._reverseProxyActive) return true;
    return this._switchReverseShuttleSource(this._forwardPreviewPath(this._activeClip())||this._reverseProxySourcePath,false,options);
  },
  supportsNativeReverse(){
    const adapter=getPlayerAdapter();
    if(!this.mpvMode||this.webCodecsTakeover()||!adapter.supportsNativeReverse()) return false;
    // 原生倒播目前只用於一支未修剪、沒有時間軸位移的影片。多片段、間隙與修剪邊界
    // 仍交給既有時間軸 seek 路徑，避免 mpv 倒出目前 clip 的來源範圍。
    const clips=State.clips.filter(clip=>clip.type!=='image');
    if(clips.length!==1||this._gap) return false;
    const clip=clips[0];
    // H.265 MP4 的母素材需 exact seek 與半格補償，不能直接原生倒播；
    // 短 GOP preview Proxy 就緒後則可在相同來源時間安全反向呈現。
    if(clip.mpvExactSeek&&!this.reverseShuttleProxyReady()) return false;
    return clip.id===this.activeClipId
      &&Math.abs(Number(clip.offset)||0)<1e-6
      &&Math.abs(Number(clip.in)||0)<1e-6
      &&Math.abs((Number(clip.out)||0)-(Number(clip.dur)||0))<0.05;
  },
  async setPlaybackDirection(direction){
    try{return await this._setPlaybackDirection(direction);}
    finally{this._publishPreviewState();}
  },
  async _setPlaybackDirection(direction){
    this._cancelReverseStartup();
    const next=direction==='backward'?'backward':'forward';
    const adapter=getPlayerAdapter();
    if(next==='forward'&&this._reverseRestorePromise) return this._reverseRestorePromise;
    if(next==='backward'&&this._reverseRestorePromise&&!await this._reverseRestorePromise) return false;
    const version=this._directionIntentVersion=(this._directionIntentVersion||0)+1;
    const clip=this._activeClip();
    const operation=this._assetOperation(null,'playback-direction',()=>this._directionIntentVersion===version&&getPlayerAdapter()===adapter&&this._activeClip()===clip);
    const owns=()=>this._ownsAssetOperation(operation);
    if(next==='backward'&&!this.supportsNativeReverse()) return false;
    if(!adapter.supportsNativeReverse()){
      this._nativeReverse=false;
      return false;
    }
    if(next==='backward'){
      if(this._reverseSourcePromise){
        const loaded=await this._reverseSourcePromise.catch(()=>({status:'failed'}));
        if(loaded?.status==='failed') return false;
        if(loaded?.presentation&&(await loaded.presentation).status!=='presented')return false;
      }
      if(!owns()) return false;
      this.stopBufferSources(); this.stopElementSources();
      await adapter.mute(true);
      if(!owns()) return false;
      if(this.reverseShuttleProxyReady() && !await this._activateReverseShuttleProxy()){
        if(!owns()) return false;
        await this._restoreReverseShuttleSource();
        if(!owns()) return false;
        this.syncMuteState();
        return false;
      }
      if(!owns()) return false;
      await adapter.mute(true);
      if(!owns()) return false;
      const enabled=await adapter.direction(clip?.reverse?'forward':'backward');
      if(!owns()) return false;
      if(enabled===false){
        this._nativeReverse=false;
        await this._restoreReverseShuttleSource();
        return false;
      }
      this._nativeReverse=true;
      return true;
    }
    if(this._reverseRestorePromise) return this._reverseRestorePromise;
    this._nativeReverse=false;
    const restoring=(async()=>{
      // A proxy load already issued to mpv must finish before the forward
      // intent restores the mother source, even if the reverse intent expired.
      if(this._reverseSourcePromise) await this._reverseSourcePromise;
      if(!owns()) return false;
      if(await adapter.direction(clip?.reverse?'backward':'forward')===false) return false;
      if(!owns()) return false;
      if(!clip?.reverse&&!await this._restoreReverseShuttleSource()) return false;
      if(!owns()) return false;
      this.syncMuteState();
      return true;
    })().catch(()=>false);
    this._reverseRestorePromise=restoring;
    restoring.then(()=>{
      if(this._reverseRestorePromise===restoring) this._reverseRestorePromise=null;
    });
    return restoring;
  },
  async cancelProxyJobs(){
    if(!MediaIntakeJobs.snapshot().count) return false;
    // Revoke work already past its IPC reply too (metadata, waveform fetches,
    // and staged elements). Existing playable tracks and mother media survive.
    this._bgVersion++;
    this._cancelDeferredInitialAudioIngest();
    this._intakeSession.invalidate();
    this._sourceWavePreparations.clear();
    this._deferredPrimaryProxyPromise=null;
    this.pendingChannels=[];
    if(this._ingestDoneHandler){
      window.removeEventListener('desk:ingest-done',this._ingestDoneHandler);
      this._ingestDoneHandler=null;
    }
    const cancellation=MediaIntakeJobs.reset({retainRecovery:true});
    notifyAudioTracks();
    const sessionId=MediaIntakeJobs.snapshot().sessionId;
    await cancellation;
    if(MediaIntakeJobs.snapshot().sessionId===sessionId)await MediaIntakeJobs.refreshRecoveryInfo();
    if(MediaIntakeJobs.snapshot().sessionId===sessionId&&!MediaIntakeJobs.snapshot().count)
      setMediaProcessingStatus('已取消 Proxy 與音訊背景處理','ok');
    return true;
  },
  reset(options={}){
    this._previewModeVersion++;
    this._previewFailure=false;
    this._previewRefreshPending=null;
    this._previewSources?.reset();
    this.clearNativeMeter();
    this._clearCoreIdleHoldTimer();
    this._playback.reset();
    this._presenterStart=null;
    if(!options.keepExternalAudio){
      this._pendingExternalAudioRestore.clear();
      this._pendingExternalAudioFiles.clear();
    }
    // 首支影片只重設播放 runtime；既有 Undo 仍可持有先前刪除的外音 File。
    if(!options.keepExternalAudio&&!options.keepExternalAudioHistory) this._externalAudioHistoryFiles=new WeakMap();
    const keptAudio=options.keepExternalAudio?[...this.externalAudioSources]:[];
    // 同專案首次影片沿用既有外音與其工作；真正的工作區替換才撤銷
    // 原生 session，與下方 asset epoch／背景世代採相同保留語意。
    if(!keptAudio.length) void MediaIntakeJobs.reset().catch(error=>console.warn('cancel previous media intake:',error));
    const keptKeys=new Set(keptAudio.flatMap(asset=>[asset.audioSourceId,asset.audioSrc]).filter(Boolean));
    const keepTrack=track=>keptKeys.has(track.audioSourceId)||keptKeys.has(track.source);
    const keptTracks=this.tracks.filter(keepTrack);
    const keepObjectURLs=new Set(options.keepObjectURLs instanceof Set?options.keepObjectURLs:[]);
    for(const track of [...keptTracks,...[...this._effectOriginalTracks].filter(([key])=>keptKeys.has(key)).flatMap(([,tracks])=>tracks)]){
      if(track.el?.src) keepObjectURLs.add(track.el.src);
    }
    this.setWebCodecsComposited(false);
    this._disposeAltPrimaryAudio();
    this._cancelDeferredInitialAudioIngest();
    if(!keptAudio.length) this._audioEffects?.invalidate({clear:true});
    for(const [key,tracks] of this._effectOriginalTracks){
      if(keptKeys.has(key)) continue;
      for(const track of tracks){
        this._disposeMediaElement(track.el);
        try{track.gain?.disconnect();}catch(_){}
      }
      this._effectOriginalTracks.delete(key);
    }
    for(const key of this._effectOriginalPeaks.keys()) if(!keptKeys.has(key)) this._effectOriginalPeaks.delete(key);
    this.resetPresentationSession('media-reset');
    this._seekIntentVersion+=1;
    this._seekIntentOwner=null;
    this._latestSeekPromise=null;
    this._reverseRestorePromise=null;
    this._reverseSourcePromise=null;
    this._nativeReverse=false;
    this._reverseShuttleMuted=false;
    this._reverseProxyPath=null;
    this._reverseProxySourcePath=null;
    this._reverseProxyActive=false;
    this._noVideoTimeline=false;
    this._mpvSourceTransition?.reset();
    this._deferredPrimaryProxy=null;
    this._deferredPrimaryProxyPromise=null;
    this._intakeSession.invalidate();
    this._sourceWavePreparations.clear();
    this._setActiveStreamLease(null);
    if(!keptAudio.length) this._assetEpoch.invalidate();
    this._sequenceEditVersion+=1;
    if(this.mpvMode && getPlayerAdapter().isAvailable){
      const runtime=getPlayerAdapter();
      runtime.stopBoundsFeeder();
      // 已載入 mpv 的 quit 與下一支素材的 launch 共用同一條 system-effect lane。
      runtime.selectHtml5(video);
      this._intakeSession.queueExclusive(()=>runtime.shutdownNative()).catch(()=>{});
      video.style.display='';
      const vs=$('videoSub'); if(vs) vs.style.display='';
    }
    this._mpvTime=0; this._mpvDuration=0; this._mpvExactSeek=false; this._mpvSeekOffset=0;
    if(!keptAudio.length) this._bgVersion++;
    this.activeSource=null; // 保留的外部素材仍持有同一個背景工作資格。
    this._wcProxyUrl=null; this._wcProxyPath=null; // WC 接管狀態隨媒體卸載歸零
    clearSourceFrameIndexes();
    this.pendingChannels=[];
    this.audioPanelNotice=null;
    this._audioExtraction=null;
    this._audioProbeVersion++;
    // 只清 runtime asset registry；State.audioProject 的 sourceMaps 由 project reset/load 負責，
    // 以便讀取專案時可在之後用 restoreExternalAudioSource 沿用相同 audioSourceId 重建。
    this.externalAudioSources=keptAudio;
    this._syncExternalAudioState();
    if(this._ingestDoneHandler){ window.removeEventListener('desk:ingest-done',this._ingestDoneHandler); this._ingestDoneHandler=null; }
    this.stopBufferSources(); this.stopElementSources();
    AudioEngine.clearReverseSources();
    for(const tr of this.tracks){
      if(keepTrack(tr)) continue;
      if(tr.el){
        // Fix #4：清除 scrubAudio 建立的隱藏 video 元素，避免跨檔案累積記憶體洩漏
        try{ destroyScrubber(tr.el); }catch(e){}
        try{tr.el.src='';}catch(e){}
      }
    }
    // main video 一併徹底卸載 src 與定位請求（保留 videoSrcNode 供同一元素重用）
    this._disposeMediaElement(video);
    this.tracks=keptTracks; this.usingWebAudio=false;
    this._stopPreviewMix();
    this._clipRuntimeReadySources?.clear();
    this._clipRuntimePromises?.clear();
    emit('media:clearMeters'); // Fix #10：清除 mixer 的舊音軌參照，避免 rafLoop 讀取廢棄 analyser
    // 注意：videoSrcNode 需重用，不可 null（同一 video 只能建立一次 source）
    for(const url of [...this.objectURLs]) if(!keepObjectURLs.has(url)) this._releaseObjectURL(url);
    this.playing=false; this._transport.reset();
    this._transportRate=State.monitorPlaybackRate ?? 1;
    video.playbackRate=this._transportRate;
    // 影片序列：清空（取代式載入=開新序列；載入完成後由 _registerPrimary 重新登錄第一段）
    Seq.clear(); this.activeClipId=null; this._mpvPath=null; deselect('video'); deselect('audio');
    if(!options.keepVideoTracks) resetVideoTracks();
    if(!options.keepObjectURLs){
      delete this._preservedImageTimeline;
      const nv=$('noVideo'); if(nv) nv.style.display='';
    }
    this._resolveSeqSwitch?.();
    this._seqSwitchSettled=null;
    this._resolveSeqSwitch=null;
    this._seqSwitchToken=null;
    this._seqSwitching=false;
    video.style.visibility='';
    const pb=$('playBtn'); if(pb) pb.textContent='▶';
    State.duration=0;
    Wave.live=false; Wave.peaks=null; Wave.clearSources({keep:keptAudio});
    this._publishPreviewState();
    emit('ticker:wake');
  }
};
// timeline 的 bus 控制以事件通知，讓 timeline 不需反向依賴 Media；在載入順序不同時也安全。
let effectSyncQueued=false;
function scheduleAudioEffectSync(){
  if(!DESK?.normalizeAudio||effectSyncQueued) return;
  effectSyncQueued=true;
  queueMicrotask(()=>{
    effectSyncQueued=false;
    const live=new Set([...State.clips,...Media.externalAudioSources].map(s=>s.audioSourceId));
    for(const [key,tracks] of Media._effectOriginalTracks){
      if(live.has(key)) continue;
      for(const track of tracks){ Media._disposeMediaElement(track.el); try{track.gain?.disconnect();}catch(_){} }
      Media._effectOriginalTracks.delete(key);Media._effectOriginalPeaks.delete(key);
    }
    Media.audioEffects.sync();
  });
}
function notifyAudioTracks(){ scheduleAudioEffectSync();emit('media:audioTracks'); }
on('audio:sourceRegistered',notifyAudioTracks);
on('audio:externalSnapshot',detail=>Media.captureExternalAudioHistorySnapshot(detail?.snapshot));
on('audio:externalRestored',detail=>{
  try{ Media.restoreExternalAudioEditState(detail?.sources,detail?.snapshot); }catch(error){ console.warn('restore external audio history:',error); }
});
on('media:sequenceWillRestore',()=>{
  Media._audioEffects?.invalidate();
  try{ Media._historyRestoreTimelineTime=Media.displayTime(); }
  catch(error){ Media._historyRestoreTimelineTime=0; }
  Media.cancelPresentation('history-sequence-restore');
});
on('media:sequenceRestored',()=>{
  scheduleAudioEffectSync();
  const time=Math.max(0,Number(Media._historyRestoreTimelineTime)||0);
  Media._historyRestoreTimelineTime=null;
  try{ void Media.restoreSequenceEditState(time); }catch(error){ console.warn('restore media history:',error); }
});
/* 專案音訊 bus 的 M／S／音量變更 → 重新套用增益並重繪音軌列與時間軸。
   走 events.js 的訂閱端與責任見 docs/技術架構說明.md §5 的事件表。 */
on('audio:busChanged',()=>{
  try{ Media.applyGains(); notifyAudioTracks(); emit('media:timeline'); }
  catch(error){ console.warn('bus changed:',error); }
});
on('media:videoTrackVisibilityChanged',()=>{
  try{ Media.syncVideoTrackVisibility(); }
  catch(error){ console.warn('video track visibility:',error); }
});
/* 序列切換安全網：rafLoop 於背景分頁/最小化時完全暫停（rAF 凍結），但音訊元素照播——
   若無此網，跨段切換與間隙進出會凍結、音畫脫節。interval 在背景仍以 ~1s 節流執行，
   足以推進切換；前景時 rAF 主導、seqTick 冪等，多呼叫無害。 */


function loadScript(src){return new Promise((res,rej)=>{
  const s=document.createElement('script');s.src=src;s.onload=res;s.onerror=rej;document.head.appendChild(s);
});}
export { Media, FFMPEG_MAX_BYTES, loadScript, Wave, WAVE_DECODE_MAX };
