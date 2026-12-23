import { State } from './state.js';
import { clamp } from './util.js';
import { Seq } from './sequence.js';
import { createProjectAudioInterpretation } from './project-audio.js';
import { ReverseAudioPlayback } from './audio-reverse-playback.js';
import { ElementPlacementPlayback,PlacementAudioGains } from './audio-placement-playback.js';
import { getPlayerAdapter } from './media-player-adapter.js';
import { sourcePresentationMetadata } from './decode/source-frame-index.js';
import { setMediaElementSource } from './media-intake-engine.js';

/* AudioContext 的建立是這個模組唯一的外部相依，也是它長期【零測試】的原因：
   模組層直接 `new AudioContext()`，vitest 的 node 環境起不動它，jsdom 也沒有
   Web Audio。於是這 250 多行——播放起停、序列時間域換算、scrub、可聽性篩選
   ——一行測試都碰不到。

   把「怎麼生出一個 AudioContext」變成注入點就夠了：生產環境維持原本的行為
   （不傳就用 window.AudioContext），測試傳一個假的進來。這是模組的【內部接縫】，
   不是公開介面的一部分——呼叫端仍然只用匯出的 AudioEngine 單例。 */
const defaultCreateContext = () => new (window.AudioContext || window.webkitAudioContext)();

/* 未 bind 時的預設環境：沒有音軌、非序列、沒有時間域轉換。
   讓 transport 方法在還沒接上 Media 時是安全的 no-op，而不是丟例外。 */
const UNBOUND = Object.freeze({
  tracks: () => [],
  seqOn: () => false,
  playing: () => false,
  muted: () => false,
  activeSource: () => null,
  activeClipId: () => null,
  playbackRate: () => 1,
  playbackRateFor: () => null,
  timelineTime: () => 0,
  sourceTimeFor: () => null,
  externalSourceTimeFor: () => null,
  clipSourceTimeFor: () => 0,
  interpretation:()=>null,
  sourcePlaybackFor:()=>null,
  sourcePlaybacksFor:()=>null,
  transportMuted:()=>false,
  placementExists:()=>true,
});

class AudioEngineCore {
  constructor({ createContext = defaultCreateContext, reverseOptions = {}, createAudio, sourceMetadata = sourcePresentationMetadata } = {}) {
    this._createContext = createContext;
    this._env = UNBOUND;
    this.ctx = null;
    this.master = null;
    this._limiter = null;
    this._stereoMerger = null;
    this.analyser = null;
    this._anBuf = null;
    this._bufferClock = null;
    this._scrubElements = new Set();
    this._reverseOptions = reverseOptions;
    this._reversePlayback = null;
    this._bufferClocks = new Map();
    this._bufferSources = new Set();
    this._scrubNodes = new Set();
    this._createAudio=createAudio;
    this._elementPlacements=null;
    this._placementGains=null;
    this._elementSeeks=new Map();
    this._elementStartVersion=0;
    this._lastAsyncElementSeekSec=0;
    this._sourceMetadata=sourceMetadata;
    this._normalizedAudioBuffers=new WeakSet();
  }

  /* 接上播放狀態的來源。

     【為什麼是 bind 而不是每次傳參數】
     transport 方法需要的東西——音軌清單、是不是序列模式、播放速率、
     時間域轉換函式——【全部】來自 Media，而且在整個播放期間都是同一組。
     以前是每次呼叫都推一次：scrubAudio 收 11 個參數（其中 3 個是回呼）、
     startElementSources 收 7 個。位置或名字寫錯時型別又都對得上
     （數字／布林／函式），會靜默跑出錯的行為。

     改成注入一次之後，呼叫端只需要傳「這一刻要做什麼」：
       startBuffers(offset) / startElements(localT, tlT) / scrub(at, duration)
     介面從 11 個參數縮到 2 個，而模組能做的事沒有變少——這就是深度。

     env 的每一項都是 getter（不是值），因為 Media 的狀態一直在變；
     存值會拿到 bind 當下的快照。 */
  bind(env) {
    this._env = { ...UNBOUND, ...(env || {}) };
    return this;
  }

  ensureCtx() {
    if (!this.ctx) {
      this.ctx = this._createContext();
      this.master = this.ctx.createGain();
      if (typeof this.ctx.createDynamicsCompressor === 'function') {
        const limiter = this.ctx.createDynamicsCompressor();
        if (limiter.threshold) limiter.threshold.value = -1.0;
        if (limiter.knee) limiter.knee.value = 0;
        if (limiter.ratio) limiter.ratio.value = 20;
        if (limiter.attack) limiter.attack.value = 0.002;
        if (limiter.release) limiter.release.value = 0.08;
        this._limiter = limiter;
        this.master.connect(limiter);
        limiter.connect(this.ctx.destination);
      } else {
        this._limiter = null;
        this.master.connect(this.ctx.destination);
      }
      if (typeof this.ctx.createChannelMerger === 'function') {
        this._stereoMerger = this.ctx.createChannelMerger(2);
        this._stereoMerger.connect(this.master);
      } else {
        this._stereoMerger = null;
      }
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.master.connect(this.analyser);
      this._anBuf = new Float32Array(this.analyser.fftSize);
      this._reversePlayback = new ReverseAudioPlayback(this.ctx, { ...this._reverseOptions,
        disposeElement: element => { this._cancelElementSeek(element);this._scrubElements.delete(element); destroyScrubber(element); },
      });
      this._placementGains=new PlacementAudioGains(this.ctx);
      this._elementPlacements=new ElementPlacementPlayback(this.ctx,{environment:()=>this._env,
        playbacks:(track,time)=>this._playbacks(track,time),gainFor:(...args)=>this._placementGains.for(...args),
        ...(this._createAudio?{createAudio:this._createAudio}:{})});
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  get context() {
    return this.ctx;
  }

  /* 讀時域取樣。未指定來源時讀 master；來源波形則只讀原始 pre-gain
     聲道 analyser，平均聲道且排除效果／buffer 的 post-gain 訊號。
     回傳內部緩衝區（呼叫端只讀不存）；沒有原始來源訊號時回傳 null。

     【為什麼是這裡】ctx / analyser / _anBuf 原本住在 media.js，v5.11.8 的
     「深度解耦」把它們搬進本模組，但 Wave.captureLive() 的讀取端留在原地，
     繼續讀早已不存在的 Media.analyser / Media._anBuf——於是它的守衛
     `if(!Media.analyser) return;` 永遠成立，長檔的即時波形產生靜默失效。
     搬狀態就要一起搬讀取端；讀取端沒有入口可用時，就會像那次一樣留在原地爛掉。 */
  readTimeDomain({source=null}={}) {
    if (!this.analyser || !this._anBuf) return null;
    if(source!=null){
      const candidates=this._env.tracks().filter(track=>(track.source||'video')===source&&!track._srcHidden);
      if(candidates.some(track=>track.kind==='buffer'||track._audioEffect)) return null;
      const elements=candidates.filter(track=>track.kind==='element');
      const tracks=elements.length?elements:candidates.filter(track=>track.kind==='native');
      if(!tracks.length||tracks.some(track=>!track.analyser)) return null;
      this._anBuf.fill(0);
      for(const track of tracks){
        const data=track._mbuf?.length===track.analyser.fftSize?track._mbuf:new Float32Array(track.analyser.fftSize);
        track.analyser.getFloatTimeDomainData(data);
        for(let index=0;index<this._anBuf.length;index++)this._anBuf[index]+=(data[index]||0)/tracks.length;
      }
      return this._anBuf;
    }
    this.analyser.getFloatTimeDomainData(this._anBuf);
    return this._anBuf;
  }

  createGain() {
    this.ensureCtx();
    return this.ctx.createGain();
  }

  decodeAudioData(buffer) {
    this.ensureCtx();
    return this.ctx.decodeAudioData(buffer);
  }

  markSourceAudioBuffer(buffer) {
    this._normalizedAudioBuffers.add(buffer);
    return buffer;
  }

  inheritSourceAudioClock(original, copy) {
    if(this._normalizedAudioBuffers.has(original)) this.markSourceAudioBuffer(copy);
    return copy;
  }

  async readSourceAudioClock(file,{owns=()=>true,signal}={}) {
    const current=()=>!signal?.aborted&&owns();
    if(!current()) throw new DOMException('Audio source changed','AbortError');
    const url=URL.createObjectURL(file);
    try{
      const metadata=await this._sourceMetadata(url,{owns:current});
      if(!current()) throw new DOMException('Audio source changed','AbortError');
      return metadata;
    }finally{URL.revokeObjectURL(url);}
  }

  /* decodeAudioData starts at the decoded audio stream, while source seconds
     start at video (or the selected audio-only stream). Only container evidence
     permits moving PCM; processed WAVs already have source zero. */
  async getSourceAudioBufferClock(buffer,{url=null,file=null,metadata=null,sourceStream=0,processed=false,owns=()=>true,signal}={}) {
    const current=()=>!signal?.aborted&&owns();
    const assertCurrent=()=>{if(!current()) throw new DOMException('Audio source changed','AbortError');};
    assertCurrent();
    const original={shiftSamples:0,length:buffer.length,duration:buffer.duration,normalized:false};
    if(processed||this._normalizedAudioBuffers.has(buffer)) return {...original,normalized:true};
    if(!metadata){
      if(file) metadata=await this.readSourceAudioClock(file,{owns:current});
      else if(url) metadata=await this._sourceMetadata(url,{owns:current});
      else return original;
    }
    assertCurrent();
    const audioOffset=Array.isArray(metadata?.decoderAudioPresentationTimestampOffsets)
      ?metadata.decoderAudioPresentationTimestampOffsets[sourceStream]
      :metadata?.audioPresentationTimestampOffsets?.[sourceStream]
        ??(sourceStream===0?metadata?.audioPresentationTimestampOffset:null);
    if(!metadata||typeof audioOffset!=='number'||!Number.isFinite(audioOffset)
      ||!Number.isFinite(metadata.presentationTimestampOffset)||!(metadata.duration>0)) return original;
    const rate=buffer.sampleRate;
    const shift=Math.round((audioOffset-metadata.presentationTimestampOffset)*rate);
    const length=Math.max(1,Math.round(metadata.duration*rate));
    return {shiftSamples:shift,length,duration:length/rate,normalized:true};
  }

  async normalizeSourceAudioBuffer(buffer,options={}) {
    const clock=await this.getSourceAudioBufferClock(buffer,options);
    if(options.signal?.aborted||options.owns?.()===false) throw new DOMException('Audio source changed','AbortError');
    if(!clock.normalized) return buffer;
    const {shiftSamples:shift,length}=clock;
    if(shift===0&&length===buffer.length) return this.markSourceAudioBuffer(buffer);
    const aligned=this.createBuffer(buffer.numberOfChannels,length,buffer.sampleRate);
    const from=Math.max(0,shift),to=Math.max(0,-shift),count=Math.max(0,Math.min(buffer.length-from,length-to));
    for(let channel=0;count>0&&channel<buffer.numberOfChannels;channel++){
      aligned.getChannelData(channel).set(buffer.getChannelData(channel).subarray(from,from+count),to);
    }
    return this.markSourceAudioBuffer(aligned);
  }

  async decodeSourceAudioData(bytes,options={}) {
    if(options.signal?.aborted||options.owns?.()===false) throw new DOMException('Audio source changed','AbortError');
    const buffer=await this.decodeAudioData(bytes);
    return this.normalizeSourceAudioBuffer(buffer,options);
  }

  createBuffer(channels, length, sampleRate) {
    this.ensureCtx();
    return this.ctx.createBuffer(channels, length, sampleRate);
  }

  createMediaElementSource(el) {
    this.ensureCtx();
    return this.ctx.createMediaElementSource(el);
  }

  createChannelSplitter(num) {
    this.ensureCtx();
    return this.ctx.createChannelSplitter(num);
  }

  createChannelMerger(num) {
    this.ensureCtx();
    return this.ctx.createChannelMerger(num);
  }

  /* 電平表用的 analyser。wrapper 先前【沒有】這一支，於是呼叫端只好走
     `AudioEngine.context.createAnalyser()` 繞過去——封裝一旦不完整，
     呼叫端就會自己開洞，而那個洞會擴散（媒體來源與解碼也被順手繞過）。 */
  createAnalyser({ fftSize = 1024, smoothingTimeConstant = 0.3 } = {}) {
    this.ensureCtx();
    const an = this.ctx.createAnalyser();
    an.fftSize = fftSize;
    an.smoothingTimeConstant = smoothingTimeConstant;
    return an;
  }

  /* 接到主輸出。取代散在各處的 `node.connect(AudioEngine.master)`（13 處）——
     那要求呼叫端知道「主輸出叫 master 而且是個 GainNode」，等於把內部結構
     變成介面的一部分。 */
  connectToMaster(node) {
    this.ensureCtx();
    try { node.connect(this.master); } catch (e) {}
    return node;
  }

  /* 建立單聲道軌的立體聲監聽輸出（input gain -> 左右 pan gain -> stereoMerger -> master -> limiter）。
     測試環境若未提供 createChannelMerger，則自動退回單一 gain 接 master。 */
  createTrackMonitorOutput() {
    this.ensureCtx();
    const gain = this.ctx.createGain();
    if (this._stereoMerger) {
      const gainL = this.ctx.createGain();
      const gainR = this.ctx.createGain();
      gain.connect(gainL);
      gain.connect(gainR);
      gainL.connect(this._stereoMerger, 0, 0);
      gainR.connect(this._stereoMerger, 0, 1);
      const origDisconnect = typeof gain.disconnect === 'function' ? gain.disconnect.bind(gain) : null;
      if (origDisconnect) {
        gain.disconnect = (...args) => {
          try { gainL.disconnect(); } catch (_) {}
          try { gainR.disconnect(); } catch (_) {}
          return origDisconnect(...args);
        };
      }
      return { gain, gainL, gainR };
    }
    this.connectToMaster(gain);
    return { gain, gainL: null, gainR: null };
  }

  applyTrackMonitorGains(track, state) {
    if (!track) return;
    const audible = !!state?.audible;
    const rawGain = audible ? Math.max(0, Number(state?.gain) || 0) : 0;
    const rawL = audible ? Math.max(0, Number(state?.gainL ?? rawGain) || 0) : 0;
    const rawR = audible ? Math.max(0, Number(state?.gainR ?? rawGain) || 0) : 0;
    if (track.gainL?.gain && track.gainR?.gain) {
      const base = rawGain > 0 ? rawGain : Math.max(rawL, rawR);
      if (track.gain?.gain) track.gain.gain.value = audible ? base : 0;
      track.gainL.gain.value = audible && base > 0 ? rawL / base : 0;
      track.gainR.gain.value = audible && base > 0 ? rawR / base : 0;
    } else if (track.gain?.gain) {
      track.gain.gain.value = audible ? rawGain : 0;
    }
  }

  /* 音訊圖建好了沒。取代散在各處的 `if(!AudioEngine.context) return`——
     呼叫端要問的是「能不能用」，不是「有沒有那個叫 context 的欄位」。 */
  get isReady() { return !!this.ctx; }

  /* 主輸出音量（靜音是 0）。取代 `AudioEngine.master.gain.value = …`。 */
  setMasterGain(value) {
    if (!this.master) return;
    this.master.gain.value = Math.max(0, Number(value) || 0);
  }

  prepareReverseTrack(track, spec) { this.ensureCtx(); return this._reversePlayback.prepare(track, {...spec,
    outputGain:this._placementGains.for(track,{clip:spec.clip},this._env.timelineTime())}); }
  clearReverseSources() { this._reversePlayback?.clear(); this._elementPlacements?.clear();this._placementGains?.clear(); }
  pruneReverseSources() { this._reversePlayback?.prune(this._env.tracks());this._placementGains?.prune(this._env.tracks(),this._env.placementExists); }

  _playbacks(track,time){
    const source=track.source||'video';
    const all=this._env.sourcePlaybacksFor(source,time);
    return Array.isArray(all)?all:[this._env.sourcePlaybackFor(source,time)];
  }

  syncReverseSources(timelineTime) {
    this.pruneReverseSources();
    for (const track of this._env.tracks()) {
      const playbacks=this._playbacks(track,timelineTime);
      this._reversePlayback?.stopInactive(track,playbacks);
      for(const playback of playbacks){
      const entry = this._reversePlayback?.get(track, playback);
      if (!entry?.el) continue;
      if (track._srcHidden || this._env.transportMuted() || !playback) { entry.el.pause(); continue; }
      if (entry.el.paused) continue;
      this._placementGains.for(track,playback,timelineTime,{schedule:true});
      entry.el.playbackRate = playback.rate || 1;
      if ('preservesPitch' in entry.el) entry.el.preservesPitch = entry.el.playbackRate >= .25 && entry.el.playbackRate <= 4;
      if (Math.abs(entry.el.currentTime - playback.offset) > .12) entry.el.currentTime = playback.offset;
      }
    }
  }

  /* ── transport：呼叫端只傳「這一刻要做什麼」 ────────────────────────────
     其餘（音軌、序列模式、播放速率、時間域轉換）由 bind() 注入的 env 提供。
     時間域見鐵律 §0.5：localT 是來源時間、tlT／at 是時間軸時間，不可互換。 */
  startBuffers(offset) {
    this.stopBuffers();
    if (!this.ctx) return null;
    const env = this._env;
    const tracks = env.tracks();
    if (env.transportMuted()) return null;
    const playbackRate = env.playbackRate();
    let off = offset;
    if (env.seqOn()) {
      const lt = env.sourceTimeFor('video', env.timelineTime());
      if (lt != null) off = lt;
    }
    const startCtxTime = this.ctx.currentTime;
    this._bufferClocks.clear();
    
    for (const tr of tracks) {
      if (tr.kind !== 'buffer') continue;
      if (tr._srcHidden) continue;
      for(const playback of this._playbacks(tr,env.timelineTime())){
      const reversed = playback?.reverse ? this._reversePlayback?.get(tr, playback) : null;
      if (playback?.reverse && !reversed) continue;
      try {
        const src = this.ctx.createBufferSource();
        src.buffer = reversed?.buffer || tr.buffer;
        const rate = playback?.rate || env.playbackRateFor(tr.source || 'video', env.timelineTime()) || playbackRate || 1;
        src.playbackRate.value = rate;
        src.connect(this._placementGains.for(tr,playback,env.timelineTime(),{schedule:true}));
        if(!tr.srcNode) tr.srcNode = src;
        this._bufferSources.add(src);
        const sourceTime = playback?.sourceTime ?? off;
        const start=clamp(reversed ? playback.offset : sourceTime, 0, src.buffer.duration);
        if(playback?.clip){
          const remaining=playback.reverse?src.buffer.duration-start:Math.max(0,playback.clip.out-sourceTime);
          src.start(0,start,Math.min(src.buffer.duration-start,remaining));
        }else src.start(0,start);
        this._bufferClocks.set({track:tr,clip:playback?.clip}, { startCtxTime, sourceTime, rate, direction: reversed ? -1 : 1 });
      } catch (e) {}
      }
    }
    this._bufferClock = { startCtxTime, startMediaTime: off };
    return { ...this._bufferClock };
  }

  stopBuffers() {
    this.stopScrubs();
    for(const node of this._bufferSources){try{node.stop();}catch(_){}try{node.disconnect();}catch(_){}}
    this._bufferSources.clear();
    for (const tr of this._env.tracks()) {
      if (tr.srcNode) {
        tr.srcNode = null;
      }
    }
    this._bufferClock = null;
    this._bufferClocks.clear();
  }

  /* buffer sources 沒有可讀的 currentTime；它們的播放時鐘必須由
     擁有 AudioContext 的同一個模組維護。currentMediaTime 是播放器內的來源時間
     （鐵律 §0.5）；間隙中影片時鐘停住，不可為了校正而誤啟動音訊。 */
  syncBuffers(currentMediaTime, { inGap = false } = {}) {
    if (!this.ctx || !this._bufferClock || inGap) return false;
    const current = Number(currentMediaTime);
    if (!Number.isFinite(current)) return false;
    const drift = [...this._bufferClocks].some(([voice, clock]) => {
      const playbacks=this._playbacks(voice.track,this._env.timelineTime());
      const playback = playbacks.find(item=>item?.clip===voice.clip);
      if(!playback&&voice.clip) return true;
      const reference = playback?.sourceTime ?? current;
      const rate = playback?.rate || this._env.playbackRate() || 1;
      const expected = clock.sourceTime + (this.ctx.currentTime - clock.startCtxTime) * clock.rate * clock.direction;
      return rate !== clock.rate || Math.abs(expected - reference) > .25;
    });
    if (!drift) return false;
    this.stopBuffers();
    this.startBuffers(current);
    return true;
  }

  _cancelElementSeek(element) {
    const request=this._elementSeeks.get(element);
    this._elementSeeks.delete(element);
    request?.controller.abort();
    getPlayerAdapter().cancelElementSeek(element);
  }

  _seekElement(element,time,{start=false,owns=()=>true}={}) {
    const resume=start||!element.paused;
    this._cancelElementSeek(element);
    const controller=new AbortController(),source=element.currentSrc||element.src;
    const request={controller,time};this._elementSeeks.set(element,request);
    const current=()=>this._elementSeeks.get(element)===request&&!controller.signal.aborted
      &&source===(element.currentSrc||element.src)&&owns();
    const ready=()=>{
      if(!current()){if(this._elementSeeks.get(element)===request)this._elementSeeks.delete(element);return;}
      this._elementSeeks.delete(element);
      if(resume)element.play()?.catch?.(()=>{});
    };
    try{
      const pending=getPlayerAdapter().seekElement(element,time,{signal:controller.signal});
      if(pending?.then){
        element.pause();
        pending.then(ready).catch(()=>{if(this._elementSeeks.get(element)===request)this._elementSeeks.delete(element);});
      }else ready();
    }catch(_){if(this._elementSeeks.get(element)===request)this._elementSeeks.delete(element);}
  }

  _prepareElementGroup(entries,{owns=()=>true}={}) {
    const version=this._elementStartVersion;
    let preparing=true,state='preparing',timer=null,resolve;
    const requests=[],ready=new Promise(done=>{resolve=done;});
    const current=()=>version===this._elementStartVersion&&owns()&&requests.every(request=>
      !request.controller.signal.aborted&&request.source===(request.element.currentSrc||request.element.src)&&request.owns());
    const clear=()=>{
      clearTimeout(timer);
      for(const request of requests){
        for(const event of ['seeked','canplay','loadeddata'])request.element.removeEventListener?.(event,check);
        request.element.removeEventListener?.('error',fail);
        request.element.removeEventListener?.('emptied',cancel);
        request.controller.signal.removeEventListener('abort',cancel);
        if(this._elementSeeks.get(request.element)===request)this._elementSeeks.delete(request.element);
      }
    };
    const finish=(status,error)=>{
      if(state==='cancelled'||state==='failed'||state==='committed')return;
      state=status;clear();
      for(const request of requests){
        if(version!==this._elementStartVersion)break;
        request.controller.abort();request.onCancel?.();
        if(version!==this._elementStartVersion)break;
        try{request.element.pause();}catch(_){}
      }
      resolve({status,...(error?{error}:{})});
    };
    const cancel=()=>finish('cancelled');
    const fail=error=>finish(current()?'failed':'cancelled',error instanceof Error?error:new Error('音訊聲道載入失敗'));
    const seek=request=>{
      request.positioned=false;
      const pending=getPlayerAdapter().seekElement(request.element,request.time,{signal:request.controller.signal});
      if(pending?.then)pending.then(()=>{request.positioned=true;check();}).catch(error=>error?.name==='AbortError'?cancel():fail(error));
      else request.positioned=true;
    };
    const playable=request=>request.positioned&&!request.element.seeking
      &&(!(typeof request.element.readyState==='number')||request.element.readyState>=3);
    const check=()=>{
      if(preparing||state!=='preparing')return;
      if(!current()){cancel();return;}
      if(!requests.every(playable))return;
      // Readiness is evidence for this fixed target, not a request to chase a
      // moving clock. The presentation owner controls when that clock resumes.
      state='ready';clearTimeout(timer);resolve({status:'ready'});
    };
    const plan={ready,cancel,get hasElements(){return requests.length>0;},pending:()=>{
      if(state!=='preparing'&&state!=='ready')return false;
      if(!current()){cancel();return false;}
      return true;
    },commit:()=>{
      if(state!=='ready'||!current()){if(state==='ready')cancel();return false;}
      state='committed';clear();
      const playing=[];
      for(const request of requests){
        if(!current()){Promise.all(playing).catch(()=>{});return false;}
        request.onCommit?.();
        if(!current()){Promise.all(playing).catch(()=>{});return false;}
        try{playing.push(Promise.resolve(request.element.play()));}catch(error){playing.push(Promise.reject(error));}
      }
      return Promise.all(playing).then(()=>current(),error=>{
        if(!current())return false;
        for(const request of requests){
          if(!current())return false;
          request.onCancel?.();
          if(!current())return false;
          try{request.element.pause();}catch(_){}
        }
        if(!current())return false;
        throw error;
      });
    }};
    this._elementPreparation=plan;
    try{
      for(const entry of entries){
        if(state!=='preparing')break;
        this._cancelElementSeek(entry.element);
        const request={...entry,controller:new AbortController(),source:entry.element.currentSrc||entry.element.src,group:true,positioned:false};
        requests.push(request);this._elementSeeks.set(request.element,request);
        request.controller.signal.addEventListener('abort',cancel,{once:true});
        for(const event of ['seeked','canplay','loadeddata'])request.element.addEventListener?.(event,check);
        request.element.addEventListener?.('error',fail,{once:true});
        request.element.addEventListener?.('emptied',cancel,{once:true});
        request.element.pause();
        if(!current()){cancel();break;}
        seek(request);
      }
    }catch(error){fail(error);}
    preparing=false;
    if(state==='preparing'){timer=setTimeout(()=>fail(new Error('等待音訊聲道可播逾時')),10000);check();}
    return plan;
  }

  /* localT＝目前 clip 的來源時間；tlT＝時間軸時間（ext-* 參考音用）。兩者不可互換，見 §0.5。 */
  startElements(localT, tlT) {
    const nowFn=()=>typeof performance!=='undefined'&&typeof performance.now==='function'?performance.now():Date.now();
    const startedAt=nowFn();
    const prepared=this.prepareElements(localT,tlT);
    const started=prepared.commit();
    if(started)this._lastAsyncElementSeekSec=0;
    return Promise.resolve(started||prepared.ready.then(result=>{
      if(result.status!=='ready')return false;
      this._lastAsyncElementSeekSec=Math.max(0,(nowFn()-startedAt)/1000);
      return prepared.commit();
    })).catch(error=>{console.warn('音訊起播失敗：',error);return false;});
  }

  prepareElements(localT,tlT,options={}) {
    const previousVersion=this._elementStartVersion;
    this._elementPreparation?.cancel();
    const cancelled=()=>({ready:Promise.resolve({status:'cancelled'}),cancel(){},commit:()=>false,pending:()=>false});
    if(previousVersion!==this._elementStartVersion)return cancelled();
    const version=++this._elementStartVersion;
    this.stopScrubs();
    const env = this._env;
    const seqOn = env.seqOn();
    const playbackRate = env.playbackRate();
    if (tlT === undefined) tlT = seqOn ? env.timelineTime() : localT;
    this.pruneReverseSources();this._reversePlayback?.stop();this._elementPlacements?.prune(tlT);
    const started=new Set(),entries=[];
    for (const tr of env.tracks()) {
      if(version!==this._elementStartVersion)return cancelled();
      const playbacks=this._playbacks(tr,tlT);
      if(tr.el&&(tr._srcHidden||env.transportMuted()||!playbacks.some(item=>!item?.reverse)
        ||playbacks.length>1||playbacks.some(item=>item?.clip?.fadeIn||item?.clip?.fadeOut))){this._cancelElementSeek(tr.el);try{tr.el.pause();}catch(_){}}
      for(const playback of playbacks){
      if (playback?.reverse || env.transportMuted()) {
        const entry = this._reversePlayback?.get(tr, playback);
        if (entry?.el && !tr._srcHidden && !env.transportMuted()) {
          entry.el.playbackRate = playback.rate || 1;
          if ('preservesPitch' in entry.el) entry.el.preservesPitch = entry.el.playbackRate >= .25 && entry.el.playbackRate <= 4;
          if(!started.has(entry.el)){
            started.add(entry.el);entries.push({element:entry.el,time:clamp(playback.offset,0,entry.el.duration||playback.offset),
              owns:()=>env.tracks().includes(tr)&&!tr._srcHidden&&!env.transportMuted()&&this._reversePlayback?.get(tr,playback)===entry,
              onCommit:()=>this._placementGains.for(tr,playback,tlT,{schedule:true})});
          }
        } else entry?.el?.pause();
        continue;
      }
      if (tr.kind !== 'element' || !tr.el) continue;
      if (tr._srcHidden) {
        try { tr.el.pause(); } catch (e) {}
        continue;
      }
      const element=this._elementPlacements?.element(tr,playback,playbacks)||tr.el;
      if(started.has(element)) continue;
      started.add(element);
      const placement=this._elementPlacements?.prepare(element,tlT);
      if(placement){entries.push(placement);continue;}
      const s = tr.source || 'video';
      let off;
      if(playback) off=playback.sourceTime;
      else if (s.startsWith('ext-')) {
        off = env.externalSourceTimeFor(s, tlT);
        if (off == null) {
          try { tr.el.pause(); } catch (e) {}
          continue;
        }
      } else if (seqOn) {
        const lt = env.sourceTimeFor(s, tlT);
        if (lt == null) {
          try { tr.el.pause(); } catch (e) {}
          continue;
        }
        off = lt;
      } else {
        off = localT;
      }
      
      try {
        element.playbackRate = playback?.rate || env.playbackRateFor?.(s,tlT) || playbackRate || 1;
        if ('preservesPitch' in element) {
          element.preservesPitch = (element.playbackRate >= 0.25 && element.playbackRate <= 4);
        }
        entries.push({element,time:off,owns:()=>env.tracks().includes(tr)&&!tr._srcHidden&&!env.transportMuted()});
      } catch (e) {}
      }
    }
    if(version!==this._elementStartVersion)return cancelled();
    return this._prepareElementGroup(entries,options);
  }

  syncElements(timelineTime){
    if(this._elementPreparation?.pending())return;
    const restart=(leadSec=0)=>{
      const rate=this._env.playbackRate()||1;
      const seqOn=this._env.seqOn();
      const activeSrc=this._env.activeSource()||'video';
      const leadTl=leadSec>0?timelineTime+leadSec*rate:timelineTime;
      const leadLocal=seqOn?this._env.sourceTimeFor(activeSrc,leadTl):leadTl;
      const useLead=leadSec>0&&(!seqOn||leadLocal!=null);
      const finalTl=useLead?leadTl:timelineTime;
      const finalLocal=seqOn?(useLead?leadLocal:(this._env.sourceTimeFor(activeSrc,timelineTime)??timelineTime)):finalTl;
      this.startElements(finalLocal,finalTl);
    };
    if(this._elementPlacements?.needsAlignment(timelineTime)){restart();return;}
    this._elementPlacements?.sync(timelineTime);
    const synced=new Set();
    for(const track of this._env.tracks()){
      const element=track.el;
      if(track.kind!=='element'||!element||synced.has(element)) continue;
      synced.add(element);
      const playback=this._playbacks(track,timelineTime).find(item=>!item?.reverse);
      const source=track.source||'video';
      const reference=playback?.sourceTime??(source.startsWith('ext-')?this._env.externalSourceTimeFor(source,timelineTime):
        this._env.seqOn()?this._env.sourceTimeFor(source,timelineTime):this._env.timelineTime());
      if(track._srcHidden||this._env.transportMuted()||reference==null){this._cancelElementSeek(element);try{element.pause();}catch(_){}continue;}
      const pending=this._elementSeeks.get(element);
      const owns=()=>this._env.tracks().includes(track)&&!track._srcHidden&&!this._env.transportMuted();
      if(pending?.group)continue;
      if(pending){if(Math.abs(pending.time-reference)>.12)this._seekElement(element,reference,{start:true,owns});continue;}
      if(element.paused)continue;
      const playerTime=getPlayerAdapter().playerTime(reference,element.currentSrc||element.src);
      const delta=element.currentTime-playerTime;
      if(Math.abs(delta)>.12){
        const lead=delta<0&&this._lastAsyncElementSeekSec>=.08?Math.min(.4,this._lastAsyncElementSeekSec):0;
        restart(lead);return;
      }
    }
  }

  stopElements() {
    this._lastAsyncElementSeekSec=0;
    const previousVersion=this._elementStartVersion;
    this._elementPreparation?.cancel();
    if(previousVersion!==this._elementStartVersion)return;
    const version=++this._elementStartVersion;
    this.stopScrubs();
    if(version!==this._elementStartVersion)return;
    for(const element of [...this._elementSeeks.keys()])this._cancelElementSeek(element);
    this._reversePlayback?.stop();
    if(version!==this._elementStartVersion)return;
    this._elementPlacements?.stop();
    for (const tr of this._env.tracks()) {
      if(version!==this._elementStartVersion)return;
      if (tr.kind === 'element' && tr.el) {
        try { tr.el.pause(); } catch (e) {}
      }
    }
  }

  // 主影片與外部 element 的 clone 也屬於 transport；停止／起播時取消其待載入工作。
  scrubElement(element,at,options={}) {
    this._scrubElements.add(element);
    scheduleScrub(element,at,options);
  }

  stopScrubs() {
    for(const element of this._scrubElements) schedulers.get(element)?.cancel();
    this._scrubElements.clear();
    for(const node of this._scrubNodes){try{node.stop();node.disconnect();}catch(_){}}
    for(const track of this._env.tracks()) {
      if(!track._scrubNode) continue;
      if(!this._scrubNodes.has(track._scrubNode)){
        try{track._scrubNode.stop();}catch(_){}
        try{track._scrubNode.disconnect();}catch(_){}
      }
      track._scrubNode=null;
    }
    this._scrubNodes.clear();
  }

  /* at＝【時間軸時間】（鐵律 §0.5）。序列模式下才轉成來源時間。
     回傳 { scrubMainVideo, localT }：主影片沒有同源替代音軌時，呼叫端還須
     scrub 主 <video>；其他來源的 buffer／element 已在這裡一併排程。 */
  scrub(at, duration = 0.08) {
    const env = this._env;
    if (env.playing() || env.muted() || env.transportMuted()) return;
    this.stopScrubs();
    const tracks = env.tracks();
    const playbackRate = env.playbackRate();
    const activeSource = env.activeSource();
    const t = at;
    let localT = t;
    let mainReady=true;
    if (env.seqOn()) {
      const c = Seq.clipAt(t);
      if (c && c.id !== env.activeClipId()) return;
      mainReady=!!c;
      if(c) localT = env.clipSourceTimeFor(t, c);
    }
    const playbackFor = tr => this._playbacks(tr,t)[0];
    const reversedFor = (tr,playback=playbackFor(tr)) => this._reversePlayback?.get(tr, playback);
    const timeFor = (tr,playback=playbackFor(tr)) => {
      const source = tr.source || 'video';
      if (playback?.reverse) return reversedFor(tr,playback) ? playback.offset : null;
      if(playback) return playback.sourceTime;
      if (source.startsWith('ext-')) return env.externalSourceTimeFor(source, t);
      return env.seqOn() ? env.sourceTimeFor(source, t) : localT;
    };

    /* 預覽語意：被來源篩選藏起來的聲道不算進 Solo（respectHidden:true）。
       這一行以前寫 `tracks.some(x => x.solo)`——沒有排除 _srcHidden，
       與同一個函式下方第二處判斷【不一致】。規則現在只有 project-audio.js 一份。 */
    const interpretation=env.interpretation()||createProjectAudioInterpretation({mediaTracks:tracks});
    const stateFor=track=>interpretation.monitorTrackState ? interpretation.monitorTrackState(track) : interpretation.trackState(track);
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        try { this.ctx.resume(); } catch (e) {}
      }
      for (const tr of tracks) {
        if (tr._srcHidden) continue;
        if (tr.kind === 'buffer' && tr.buffer) {
          if(tr._scrubNode){try{tr._scrubNode.stop();tr._scrubNode.disconnect();}catch(_){}tr._scrubNode=null;}
          for(const playback of this._playbacks(tr,t)){
          const state = stateFor(tr);
          const audible = state.audible;
          const offset = timeFor(tr,playback);
          if (audible && offset != null) {
            this.applyTrackMonitorGains(tr, state);
            try {
              const src = this.ctx.createBufferSource();
              src.buffer = reversedFor(tr,playback)?.buffer || tr.buffer;
              src.playbackRate.value = playback?.rate || env.playbackRateFor(tr.source || 'video', t) || playbackRate || 1;
              src.connect(this._placementGains.for(tr,playback,t,{schedule:true}));
              const maxDur = Math.max(0, (src.buffer.duration || 0) - 0.01);
              src.start(0, clamp(offset, 0, maxDur), duration);
              if(!tr._scrubNode) tr._scrubNode = src;
              this._scrubNodes.add(src);
            } catch (e) {}
          }
          }
        }
      }
    }

    const scrubMainVideo = mainReady && (!tracks.length || tracks.some(tr =>
      (tr.kind==='native'||tr.kind==='nativeTrack') && !playbackFor(tr)?.reverse && stateFor(tr).audible && timeFor(tr)!=null))
      && (activeSource === 'video' || activeSource === null);
    
    const groups=new Map();
    this._elementPlacements?.prune(t);
    for (const tr of tracks) {
      if (tr._srcHidden) continue;
      const playbacks=this._playbacks(tr,t);
      for(const playback of playbacks){
      const reversed = playback?.reverse ? reversedFor(tr,playback) : null;
      const element = playback?.reverse ? reversed?.el : tr.kind === 'element' ? this._elementPlacements?.element(tr,playback,playbacks)||tr.el : null;
      if (element) {
        const state=stateFor(tr);
        const audible = state.audible;
        if (audible) {
          const off = timeFor(tr,playback);
          if (off != null) {
            this.applyTrackMonitorGains(tr, state);
            const siblings=tracks.filter(other=>other.kind==='element'&&other.el===tr.el);
            const group=groups.get(element)||{off,routes:[],channels:reversed ? reversed.channel + 1 : Math.max(1,siblings.length),
              rate:playback?.rate || env.playbackRateFor(tr.source || 'video',t) || playbackRate || 1};
            group.routes.push({gain:this._placementGains?.for(tr,playback,t,{schedule:true})||tr.gain,channel:reversed ? reversed.channel : siblings.indexOf(tr)});
            groups.set(element,group);
          }
        }
      }
      }
    }
    for(const [element,group] of groups){
      const rate=group.rate;
      this.scrubElement(element,group.off,{rate,preservesPitch:rate>=0.25&&rate<=4,isMuted:env.muted(),durationMs:duration*1000,
        context:this.ctx,routes:group.routes,channels:group.channels});
    }
    return { scrubMainVideo, localT };
  }
}

/* 生產環境用的單例——呼叫端一律用這個。 */
export const AudioEngine = new AudioEngineCore();

/* 測試用的建構入口（內部接縫，見檔頭 defaultCreateContext 的註解）。
   生產程式碼【不應該】呼叫它：多個 AudioEngine 等於多個 AudioContext，
   而瀏覽器對同時存在的 AudioContext 數量有上限。 */
export function createAudioEngineForTest(deps) {
  return new AudioEngineCore(deps);
}


const schedulers = new WeakMap();

class ElementScrubber {
  constructor(sourceEl) {
    this.sourceEl = sourceEl;
    this.scrubEl = document.createElement(sourceEl.tagName);
    this.scrubEl.preload = 'auto';
    this.playPromise = null;
    this.pauseTimer = null;
    this.pending = null;
    this.destroyed=false;
    this.generation=0;
    this.node=null;
    this.splitter=null;
    this.seekController=null;
  }
  
  scrub(targetT, { rate = 1, preservesPitch = false, isMuted = false, durationMs = 150,context=null,routes=null,channels=1 }) {
    if (this.destroyed||!this.sourceEl.src) return;
    if(this.seekController){this.seekController.abort();this.seekController=null;this.generation++;}
    
    this.pending = { targetT, rate, preservesPitch, isMuted, durationMs,context,routes,channels };
    
    if (this.playPromise) {
      // Let the current play finish, the pending one will be picked up
      return;
    }
    
    this._processPending();
  }
  
  _processPending() {
    if (this.destroyed||!this.pending) return;
    const task = this.pending;
    this.pending = null;
    const generation = ++this.generation;
    const source = this.sourceEl.src;
    const metadataReady = () => {
      if (this.destroyed || generation !== this.generation || source !== this.sourceEl.src) return;
      this.scrubEl.onloadedmetadata = null;
      this._execute(task);
    };
    
    if (this.scrubEl.src !== this.sourceEl.src) {
      setMediaElementSource(this.scrubEl, this.sourceEl.src);
      this.scrubEl.onloadedmetadata = metadataReady;
    } else if (this.scrubEl.readyState >= 1) {
      this._execute(task);
    } else {
      this.scrubEl.onloadedmetadata = metadataReady;
    }
  }
  
  _execute(task) {
    if(this.destroyed) return;
    const generation=this.generation;
    clearTimeout(this.pauseTimer);
    if(task.context&&task.routes){
      if(!this.node) this.node=task.context.createMediaElementSource(this.scrubEl);
      this.node.disconnect();this.splitter?.disconnect();
      this.splitter=task.context.createChannelSplitter(Math.max(1,task.channels));
      this.node.connect(this.splitter);
      for(const route of task.routes){ if(route.gain) this.splitter.connect(route.gain,route.channel); }
    }
    const streamIdx=this.sourceEl?._subtoolAudioTrackIndex;
    if(Number.isInteger(streamIdx)&&this.scrubEl.audioTracks?.length>streamIdx){
      for(let i=0;i<this.scrubEl.audioTracks.length;i++) this.scrubEl.audioTracks[i].enabled=(i===streamIdx);
    }
    
    this.scrubEl.playbackRate = task.rate;
    if ('preservesPitch' in this.scrubEl) {
      this.scrubEl.preservesPitch = task.preservesPitch;
    }
    
    this.scrubEl.volume = task.isMuted ? 0 : 1;

    const source=this.sourceEl.src,controller=new AbortController();this.seekController=controller;
    const ready=()=>{
      if(this.destroyed||generation!==this.generation||controller.signal.aborted||source!==this.sourceEl.src)return;
      this.seekController=null;this._play(task,generation);
    };
    try{
      const pending=getPlayerAdapter().seekElement(this.scrubEl,task.targetT,{signal:controller.signal});
      if(pending?.then)pending.then(ready).catch(()=>{if(this.seekController===controller)this.seekController=null;});
      else ready();
    }catch(_){if(this.seekController===controller)this.seekController=null;}
  }

  _play(task,generation) {
    const p = this.scrubEl.play();
    if (p !== undefined) {
      this.playPromise = p;
      p.then(() => {
        if(this.destroyed||generation!==this.generation) return;
        this.playPromise = null;
        if (this.pending) {
          // If a new scrub request came in while we were playing, execute it immediately instead of pausing
          this.scrubEl.pause();
          this._processPending();
        } else {
          // No pending scrubs, schedule the pause
          this.pauseTimer = setTimeout(() => {
            if(generation===this.generation) this.scrubEl.pause();
          }, task.durationMs);
        }
      }).catch(() => {
        if(this.destroyed||generation!==this.generation) return;
        this.playPromise = null;
        if (this.pending) this._processPending();
      });
    } else {
      // For older browsers where play() doesn't return a promise
      this.pauseTimer = setTimeout(() => {
        if(generation===this.generation) this.scrubEl.pause();
      }, task.durationMs);
    }
  }
  
  cancel() {
    this.seekController?.abort();this.seekController=null;getPlayerAdapter().cancelElementSeek(this.scrubEl);
    this.pending=null;this.generation++;this.playPromise=null;
    clearTimeout(this.pauseTimer);
    this.scrubEl.onloadedmetadata=null;
    try{this.scrubEl.pause();}catch(_){}
    try{this.node?.disconnect();this.splitter?.disconnect();}catch(_){}
  }

  destroy() {
    this.cancel();this.destroyed=true;
    this.scrubEl.src = '';
  }
}

export function scheduleScrub(sourceEl, targetT, options = {}) {
  let scrubber = schedulers.get(sourceEl);
  if (!scrubber) {
    scrubber = new ElementScrubber(sourceEl);
    schedulers.set(sourceEl, scrubber);
  }
  scrubber.scrub(targetT, options);
}

export function destroyScrubber(sourceEl) {
  const scrubber = schedulers.get(sourceEl);
  if (scrubber) {
    scrubber.destroy();
    schedulers.delete(sourceEl);
  }
}
