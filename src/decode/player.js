/* ==============================================================================
   SUB Tool — Module Architecture Protection ("src/decode/player.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作。
============================================================================== */
/* WebCodecs 預覽播放器（階段1：接管原生預覽「畫面」）
   —— <video> 元素照舊負責【聲音＋時鐘】（media.js 完全不動）；本模組每幀（app.js rafLoop）
   依 tlTime → active clip 來源時間，用 WebCodecs 解出對應 frame 畫到 #previewCanvas
   （不透明、蓋在 video 上；previewFade 黑幕與 videoSub 字幕仍疊在 canvas 之上）。
   —— 每個作用層自有 SourceStream、decoder 與 reader；同來源共用 demux 索引／整檔 payload。
   串流式解碼向前餵、淺佇列、frame 用完即 close；seek/後退→從最近 keyframe 重解。
   —— 未就緒／失敗／檔案過大 → fallback 畫 <video> 當前畫面（與舊版行為一致、零風險）。
   —— mpv 模式（獨立 OS 視窗）／無序列 → 隱藏 canvas，不參與。
   階段2 起 tick() 將依 Seq.clipsAt(t) 擴充為多軌由下而上合成（opacity/PiP/fade/crossfade）。 */
import { $, video } from '../dom.js';
import { clamp } from '../util.js';
import { State } from '../state.js';
import perfProfile from '../../shared/performance-profile.cjs';
import { projectCanvasSize } from '../project-canvas.js';
import { Seq } from '../sequence.js';
import { Media } from '../media.js';
import { getPlayerAdapter } from '../media-player-adapter.js';
import { emit } from '../events.js';
import { fadeAlphaAtTimeline, visualStackPlan, imageSourceUrl, stageBox } from '../image-compositor-engine.js';
import { showToast } from '../ui.js';
import { demuxFile, demuxIndex, presentationSamples, SampleReader, MemReader } from './demux.js';
import { readMediaBytes, WHOLE_MEDIA_BYTE_LIMIT } from './response-reader.js';

import { timestampOffset, sourceFrameTargetUs } from '../../shared/media-source-clock.cjs';
import { keyIndexBefore } from './sample-index.js';
import { imageBoxOnStage, trackFrame } from '../image-compositor-engine.js'; // 預覽／mpv guide／匯出 三路共用的唯一幾何公式
import { setMediaElementSource } from '../media-intake-engine.js';

const LOOKAHEAD_US = 400e3;        // 播放時往前解到 t+0.4s 即停（淺佇列、省記憶體）
const MAX_QUEUE   = 24;            // decoder 未輸出佇列上限（decodeQueueSize）
function currentPerfProfile(){
  return perfProfile.resolvePerformanceProfile({
    mode: State?.performanceMode,
    cpuCount: State?.hardwareInfo?.cpuCount,
    totalMemBytes: State?.hardwareInfo?.totalMemBytes,
  });
}
function maxBackwardFrames(){ return currentPerfProfile().webCodecsMaxBackward || 45; }
function maxTotalFrames(){ return currentPerfProfile().webCodecsMaxTotal || 75; }
function wholeMediaByteLimit(){ return Math.min(WHOLE_MEDIA_BYTE_LIMIT, currentPerfProfile().wholeMediaByteLimit || WHOLE_MEDIA_BYTE_LIMIT); }

/* FPS-SYNC：量化後仍須落在來源 trim-out 之前；固定減一段秒數會跨到前一格。 */
function clipSourceTargetUs(t, clip){
  return sourceFrameTargetUs(Seq.toSource(t,clip),clip);
}

// The preview and project-sized snapshots use the same track clip, contain
// geometry and fade. Only their destination pixel sizes differ.
function paintLayer(ctx, base, { src, sw, sh, vt, clip, alpha }) {
  const box = imageBoxOnStage({
    stageW: base.w, stageH: base.h, track: vt, natW: sw, natH: sh,
    scale: clip?.scale, posX: clip?.posX, posY: clip?.posY,
  });
  const frame = trackFrame({
    stageW: base.w, stageH: base.h, scale: vt?.scale, posX: vt?.posX, posY: vt?.posY,
  });
  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(base.x + Math.round(frame.x), base.y + Math.round(frame.y), Math.round(frame.w), Math.round(frame.h));
    ctx.clip();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.drawImage(src, base.x + Math.round(box.x), base.y + Math.round(box.y),
      Math.max(1, Math.round(box.w)), Math.max(1, Math.round(box.h)));
  } finally {
    ctx.restore();
  }
}

let projectFrameRequest = null;

// Only an explicit capture borrows the decoded layers. Normal playback keeps
// its viewport-sized render target and never allocates a project-sized canvas.
export function reserveProjectFrame(time) {
  const request = { time, frame: null };
  projectFrameRequest = request;
  emit('ticker:wake');
  return {
    take() {
      const snapshot = request.frame;
      if (request !== projectFrameRequest || !snapshot?.composition || !Media.webCodecsTakeover() ||
          Media.previewComposition() !== snapshot.composition) throw new Error('合成預覽畫格已變更，請重新擷取');
      const canvas = document.createElement('canvas');
      canvas.width = snapshot.width;
      canvas.height = snapshot.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const base = { x: 0, y: 0, w: canvas.width, h: canvas.height };
      for (const layer of snapshot.layers) {
        if (layer.imageUrl && (layer.src.currentSrc || layer.src.src) !== layer.imageUrl) throw new Error('圖片素材已變更');
        paintLayer(ctx, base, layer);
      }
      return canvas;
    },
    release() {
      request.frame = null;
      if (projectFrameRequest === request) projectFrameRequest = null;
    },
  };
}

function rememberProjectFrame(time, stage, layers) {
  const request = projectFrameRequest;
  if (!request || time !== request.time) return;
  const geometry = layer => ({ scale: layer?.scale, posX: layer?.posX, posY: layer?.posY });
  request.frame = {
    ...stage, composition: Media.previewComposition(),
    layers: layers.filter(layer => layer.alpha > 0.003).map(({src, sw, sh, vt, clip, alpha, ts}) => ({
      src, sw, sh, vt: geometry(vt), clip: geometry(clip), alpha,
      imageUrl: ts == null && (src.currentSrc || src.src),
    })),
  };
}

/* 來源解析快取：同一來源的不可變索引／整檔 payload 共用，decoder 各自持有
   reader 與有界位元組視窗，避免不同來源游標互相淘汰仍在等待的讀取。 */
const _demuxCache = new Map();
function isLiveStreamSource(url, clip = null){
  if(clip?.previewKind === 'stream' || clip?.web?.previewKind === 'stream') return true;
  if(typeof url !== 'string' || !url) return false;
  if(!/^(?:file|subtool-local|blob):/i.test(url) && /\/l-[^/?#]+(?:[/?#]|$)/.test(url)) return true;
  return (State.clips || []).some(c =>
    (c?.previewKind === 'stream' || c?.web?.previewKind === 'stream') &&
    (c?.proxyUrl === url || c?.web?.url === url)
  );
}
function demuxCached(url, { liveStream = false } = {}){
  let entry = _demuxCache.get(url);
  if(!entry){
    const controller = new AbortController();
    const isLive = liveStream || isLiveStreamSource(url);
    entry = { controller, promise: null };
    entry.promise = (async()=>{
      // 主路：串流式（只讀檔頭 moov 建索引）——長片 proxy 動輒 2–4GB，整檔路吃不下
      try{
        const r = await demuxIndex(url, { signal: controller.signal });
        if(!r.index.length) throw new Error('無視訊樣本');
        return { config:r.config, index:presentationSamples(r.index,r.info), keyIdx:r.keyIdx,
          createReader:()=>new SampleReader(url,r.index,r.maxEnd,{ onReady: () => emit('ticker:wake') }), streaming:true };
      }catch(e){
        if(controller.signal.aborted || isLive || isLiveStreamSource(url)) throw e;
        console.warn('[WC] 串流式索引失敗，退回整檔:', e && (e.message||e));
      }
      // 退路：整檔抽出（moov 不在檔頭的外來檔／不支援 Range 的來源；成長中的直播串流禁止走此退路）
      const resp = await fetch(url, { signal: controller.signal });
      const ab = await readMediaBytes(resp, wholeMediaByteLimit());
      const r = await demuxFile(ab);
      if(!r.chunks.length) throw new Error('無視訊樣本');
      const keyIdx = [];
      r.chunks.forEach((c,i)=>{ if(c.type==='key') keyIdx.push(i); });
      if(!keyIdx.length) keyIdx.push(0);
      return { config:r.config, index:presentationSamples(r.chunks,r.info), keyIdx,
        createReader:()=>new MemReader(r.chunks), streaming:false };
    })();
    const owner = entry;
    entry.promise.catch(()=>{ if(_demuxCache.get(url)===owner) _demuxCache.delete(url); }); // 失敗不留快取
    _demuxCache.set(url, entry);
  }
  return entry.promise;
}

function releaseUnusedDemux(liveUrls){
  for(const [url, entry] of _demuxCache){
    if(liveUrls.has(url)) continue;
    _demuxCache.delete(url);
    entry.controller.abort();
    // Payload readers belong to their SourceStream; removing a cached index
    // must never cancel another layer's current byte window.
  }
}

/* 單一來源檔的串流解碼器（每「作用層」一個：同 url 疊多軌時各自獨立游標，demux 共享）。
   frames[] 依呈現序遞增；呈現中的 frame 屬本物件、呼叫端勿 close。 */
class SourceStream {
  constructor(url, { liveStream = false } = {}){ this.url = url; this.liveStream = !!liveStream; this.state = 'idle'; /* idle|loading|ready|failed */ this._discarded = false; this._disposed=false; }

  async load(){
    if(this.state !== 'idle') return;
    this.state = 'loading';
    try{
      const { config, index:rawIndex, keyIdx, createReader } = await demuxCached(this.url, { liveStream: this.liveStream });
      const shift=Math.round(timestampOffset(getPlayerAdapter().sourceClock?.(this.url))*1e6);
      const index=rawIndex&&rawIndex.map(sample=>({...sample,timestamp:sample.timestamp+shift}));
      if(this._disposed) return;
      if(!index) throw new Error('不支援此影片的 edit-list 呈現時間');
      // 預設軟解（穩定優先，720p 軟解 >3000fps；部分環境硬解連續解碼會卡住）
      const cfg = Object.assign({ optimizeForLatency: true, hardwareAcceleration: 'prefer-software' }, config);
      const sup = await VideoDecoder.isConfigSupported(cfg);
      if(this._disposed) return;
      if(!sup.supported) throw new Error('VideoDecoder 不支援 ' + config.codec);
      this.clockShift=shift;
      this.cfg = cfg; this.chunks = index; this.keyIdx = keyIdx; this.reader = createReader();
      this.frames = []; this.frameDurations = new Map(); this.fedIdx = -1; this._flushed = false;
      this.frameDurUs = index[0].duration || 33e3;
      // 串流最早呈現時間：edit-list 的起始空白可能使首幀晚於來源 0 秒。
      // 呈現目標須夾到此下界，否則 t=0 會被「後退」誤判 → 無限 reseek、decoder 永遠吐不出 frame。
      this.startUs = Math.min(...index.slice(0, 8).map(c => c.timestamp));
      this.dec = new VideoDecoder({
        output: (f)=>{
          if(this._disposed) f.close();
          else { this.frames.push(f); this._trimFrames(this._targetUs); emit('ticker:wake'); }
        },
        error: (e)=>{ if(this._disposed) return; console.error('[WC] decoder error:', e && (e.message||e)); this.dispose(); emit('ticker:wake'); },
      });
      this.dec.configure(cfg);
      this.state = 'ready';
      emit('ticker:wake');
    }catch(e){
      if(this._disposed) return;
      this.dispose();
      const msg = String(e && e.message || e);
      console.warn('[WC] 來源載入失敗（fallback 原樣顯示）:', msg);
      // 讓使用者知道為什麼疊加/溶接沒有出現（每個來源只提示一次；匯出不受影響）
      try{ showToast('⚠ 此影片無法即時合成預覽（' + (/過大/.test(msg) ? '檔案過大' : '格式不支援') + '）——預覽顯示原樣，匯出不受影響'); }catch(e2){}
    }
  }

  /* 目標時間所屬 GOP 的關鍵幀 chunk 索引（二分搜尋，規則在 sample-index.js）。 */
  _keyBefore(tUs){ return keyIndexBefore(this.chunks, this.keyIdx, tUs); }

  _reseek(tUs){
    try{ this.dec.reset(); }catch(e){}
    try{ this.dec.configure(this.cfg); }catch(e){ this.dispose(); return false; }
    for(const f of this.frames){ try{ f.close(); }catch(e){} }
    this.frames = []; this.frameDurations.clear(); this._flushed = false;
    this.fedIdx = this._keyBefore(tUs);
    this._fedFrom = this.fedIdx; // 本輪解碼路徑起點（判斷「目標是否早於本輪可達範圍」用）
    this._discarded = false;
    return true;
  }

  _trimFrames(tUs){
    // Retain the covering frame and useful history. Future frames are still
    // needed: dropping them after feeding their chunks creates a decode hole.
    let bestIdx=-1;
    for(let i=0;i<this.frames.length&&this.frames[i].timestamp<=tUs;i++) bestIdx=i;
    const count=Math.max(0,bestIdx-maxBackwardFrames());
    for(let i=0;i<count;i++){
      const frame=this.frames.shift();
      this.frameDurations.delete(frame.timestamp);
      try{frame.close();}catch(error){}
      this._discarded=true;
    }
  }

  /* 每幀呼叫：推進解碼並回傳「最接近且不晚於 tUs」的 frame（無則 null）。 */
  request(tUs){
    this.readFailure=null;
    if(this.state === 'idle'){ this.load(); return null; }
    if(this.state !== 'ready') return null;
    const shift=Math.round(timestampOffset(getPlayerAdapter().sourceClock?.(this.url))*1e6);
    if(shift!==this.clockShift){
      const delta=shift-this.clockShift;this.clockShift=shift;
      this.chunks=this.chunks.map(sample=>({...sample,timestamp:sample.timestamp+delta}));
      this.startUs+=delta;if(!this._reseek(tUs)) return null;
    }
    const cs = this.chunks, half = this.frameDurUs/2;
    if(tUs < this.startUs) tUs = this.startUs; // 目標早於串流首幀 → 呈現首幀（勿誤判為後退）
    this._targetUs=tUs;

    // 跳轉偵測（對長/短 GOP 皆最優）：
    //  ①尚未開始 ②後退：目標早於「本輪已解/可達」最早點（frames[0]，尚無輸出則用本輪起點 chunk）
    //  ③前跳：目標 GOP 的 keyframe 在已餵位置之後 → 跳過中間直接從該 keyframe 解
    //  （若目標在前方但同一 GOP 內＝keyframe 不在前方 → 不 reseek，繼續向前餵即會到；
    //    切勿用「目標 vs 已餵位置」距離判斷——長 GOP 從頭重解時會每幀誤判成再跳轉而無限重來）
    const ki = this._keyBefore(tUs);
    const earliestTs = this.frames.length ? this.frames[0].timestamp : null;
    // 如果目標所需的最早關鍵影格小於本輪餵入起點，代表絕對往回跳轉了 GOP；
    // 否則在同一個 GOP 內，只有當我們已經開始丟棄舊影格，且目標時間早於目前可達的最早影格時，才算是後退。
    const seekBack = (this._fedFrom != null && ki < this._fedFrom) ||
                     (earliestTs != null && tUs < earliestTs && this._discarded);
    if((this.fedIdx < 0 || seekBack || ki > this.fedIdx) && !this._reseek(tUs)) return null;
    this._trimFrames(tUs);

    // 餵：直到「最後已解 frame」涵蓋 t+lookahead、或 decoder 佇列滿、或檔尾、或位元組還沒到
    let starved = false;
    while(this.fedIdx < cs.length && this.dec.decodeQueueSize < MAX_QUEUE
      && this.frameDurations.size < maxTotalFrames()){
      const lastOutTs = this.frames.length ? this.frames[this.frames.length-1].timestamp : -1;
      if(lastOutTs >= tUs + LOOKAHEAD_US) break;
      // 串流式：位元組按需抓，尚未到位就這幀先不餵（下一幀再來；期間沿用上一張畫面）
      const data = this.reader.data(this.fedIdx);
      if(!data){
        this.readFailure=this.reader.failure?.(this.fedIdx)||null;
        this.reader.ensure(this.fedIdx); starved = true; break;
      }
      const c = cs[this.fedIdx++];
      this.frameDurations.set(c.timestamp,c.duration||this.frameDurUs);
      try{ this.dec.decode(new EncodedVideoChunk({ type:c.type, timestamp:c.timestamp, duration:c.duration, data })); }
      catch(e){ console.error('[WC] decode err:', e && (e.message||e)); this.dispose(); return null; }
      if(this.state!=='ready') return null;
    }
    if(!starved) this.reader.ensure(this.fedIdx); // 預取下一個視窗（播放時永遠領先游標一格）
    if(this.fedIdx >= cs.length && !this._flushed){ this._flushed = true; this.dec.flush().catch(()=>{}); } // 檔尾 drain

    // Only a frame at or before the source target can cover it. Choosing a
    // future frame by half-frame rounding breaks slow timeline frame steps.
    let best = null;
    for(const f of this.frames){ if(f.timestamp <= tUs) best = f; else break; }
    // 放寬對首幀的容忍度到 1000ms，避免某些 proxy mp4 的 pts 偏移過大導致完全無法接管
    if(!best && this.frames.length && this.frames[0].timestamp - tUs < 1000e3) best = this.frames[0];
    return best;
  }

  frameDuration(frame){
    return frame.duration || this.frameDurations.get(frame.timestamp) || this.frameDurUs;
  }

  dispose(){
    if(this._disposed) return;
    this._disposed=true;
    try{ this.dec && this.dec.close(); }catch(e){}
    if(this.frames) for(const f of this.frames){ try{ f.close(); }catch(e){} }
    this.frames = []; this.frameDurations?.clear(); this.chunks = null; this.keyIdx = null;
    this.reader?.dispose?.(); this.reader = null;
    this.state = 'failed';
  }
}

export const WCPreview = {
  enabled: true,
  canvas: null, ctx: null,
  sources: new Map(),           // url → SourceStream
  _sourceUse: new Map(),
  _pruneTimer: null,
  _images: new Map(),
  _renderCanvas: null,
  _lastCompositeSig: '',
  _needsMoreTicks: false,
  mode: 'off',                  // off|wc|video|black（診斷/驗證用）
  lastPresentedUs: null, lastSrcKey: null,

  needsTick(){
    if(!this.enabled || !Media.seqOn()) return false;
    return !!(projectFrameRequest || this._needsMoreTicks);
  },

  invalidate(){
    this._lastCompositeSig = '';
    this._needsMoreTicks = true;
    emit('ticker:wake');
  },

  _ensure(){
    if(this.canvas) return true;
    const cv = $('previewCanvas'); if(!cv) return false;
    this.canvas = cv; this.ctx = cv.getContext('2d');
    return true;
  },

  /* 來源 url 解析：加入的片段優先用自己的 proxy（v4.25：原檔可能非原生或過大 → 引擎解不了）；
     mpv 模式主媒體（含切割片段）走主 proxy；原生走 clip.web / video 元素來源。 */
  _clipUrl(c, isTop){
    const proxyFailed = !!Media.isClipProxyFailed?.(c);
    if(!proxyFailed && c.proxyUrl) return c.proxyUrl;
    const webUrl = proxyFailed && c.web?.previewKind === 'proxy'
      ? (c.web.originalUrl || null)
      : (c.web?.url || null);
    if(Media.mpvMode){
      if(!proxyFailed && c.path && c.path === Media.webCodecsProxyPath()) return Media.webCodecsProxyUrl();
      if((c.audioSrc || 'video') === 'video' || c.primary) return (!proxyFailed && Media.webCodecsProxyUrl())||webUrl||null;
      return webUrl; // mpv 模式下加入的檔目前無 proxy/web → 該層不可解
    }
    return webUrl || (isTop ? (video.currentSrc || video.src) : null) || null;
  },

  _sourceFor(url,key,clip=null){
    const liveStream=isLiveStreamSource(url,clip);
    let ss=this.sources.get(key);
    if(!ss){ ss=new SourceStream(url,{liveStream}); this.sources.set(key,ss); }
    else if(liveStream) ss.liveStream=true;
    this._sourceUse.set(key,performance.now());
    return ss;
  },

  _imageFor(clip){
    const url=imageSourceUrl(clip);
    let entry=this._images.get(url);
    if(url&&(!entry||(entry.state==='failed'&&performance.now()>=entry.retryAt))){
      const attempt=entry?(entry.attempt||0)+1:0;
      if(entry){entry.image.onload=null;entry.image.onerror=null;entry.image.src='';}
      const image=new Image();entry={image,state:'loading',attempt,retryAt:Infinity};this._images.set(url,entry);
      const failed=()=>{
        if(this._images.get(url)!==entry) return;
        entry.state='failed';
        // 與 DOM 圖片尺寸探測相同的退避；由目前作用層的 tick 重試，
        // 不讓暫時離線的圖片永久失敗，也不保留跨來源／專案的 timer。
        entry.retryAt=performance.now()+Math.min(30000,1000*2**Math.min(attempt,5));
      };
      image.onload=()=>{if(this._images.get(url)===entry){if(image.naturalWidth>0){entry.state='ready';this._lastCompositeSig='';emit('ticker:wake');}else failed();}};
      image.onerror=failed;
      setMediaElementSource(image,url);
    }
    return entry;
  },

  _pruneImages(liveUrls){
    for(const [url,entry] of this._images){
      if(liveUrls.has(url)) continue;
      entry.image.onload=null;entry.image.onerror=null;entry.image.src='';this._images.delete(url);
    }
  },

  /* 在即將開始的合成區取得所有可見層的第一張畫格，避免進入 PiP／溶接才 fetch 與解碼。
     單片段 mpv 正播也必須走這條路；不改動目前由 mpv 呈現的畫面。 */
  _warmUpcoming(t,activeKeys){
    const keep=new Set();
    let next=null;
    for(const c of State.clips){
      if(c.offset<=t||c.offset>t+3) continue;
      if(next&&c.offset>next.at) continue;
      const at=c.offset+0.001;
      const plan=visualStackPlan(Seq.clipsAt(at),State.videoTracks);
      if(!plan.needsComposite) continue;
      next={at,future:plan.composited};
    }
    if(!next) return keep;
    for(const layer of next.future){
      if(layer.type==='image'){this._imageFor(layer);keep.add('image:'+imageSourceUrl(layer));continue;}
      const url=this._clipUrl(layer,layer===next.future[next.future.length-1]);
      if(!url) continue;
      const key=url+'#'+(layer.vtrack||0);
      keep.add(key);
      if(activeKeys.has(key)) continue; // 目前層已沿播放時鐘解碼，勿提前 seek 後又退回。
      const ss=this._sourceFor(url,key,layer);
      const su=clipSourceTargetUs(next.at,layer);
      ss.request(su);
    }
    return keep;
  },

  _pruneSources(keep){
    if(this._pruneTimer){ clearTimeout(this._pruneTimer); this._pruneTimer=null; }
    const now=performance.now();
    const idle=[];
    for(const [key,ss] of this.sources){
      if(keep.has(key)){ this._sourceUse.set(key,now); continue; }
      const used=this._sourceUse.get(key)??0;
      if(now-used>2000){ ss.dispose?.(); this.sources.delete(key); this._sourceUse.delete(key); }
      else idle.push({key,used});
    }
    idle.sort((a,b)=>b.used-a.used);
    for(const {key} of idle.slice(1)){
      this.sources.get(key)?.dispose?.(); this.sources.delete(key); this._sourceUse.delete(key);
    }
    if(idle.length){
      const remain=Math.max(20,2020-(now-idle[0].used));
      this._pruneTimer=setTimeout(()=>{ this._pruneTimer=null; emit('ticker:wake'); },remain);
    }
    // failed 來源保留終態以免每幀重試，但不能繼續持有整檔 payload；
    // 同 URL 的其他 idle/loading/ready 層仍共用其索引與媒體資料。
    releaseUnusedDemux(new Set([...this.sources.values()].filter(ss=>ss.state!=='failed').map(ss=>ss.url)));
  },

  /* mpv 畫面接管開關：WC 能呈現時隱藏 mpv 視窗、改用 HTML 字幕；讓回時還原 libass。 */
  _setTakeover(v){
    v = !!v;
    if(Media.webCodecsTakeover() === v) return;
    Media.setWebCodecsTakeover(v);
    // mpv 回來顯示時仍保留透明 DOM 命中層，否則暫停畫面切回 mpv 後字幕又無法直接拖曳。
    const vs = $('videoSub');
    if(vs){
      vs.style.display='';
      vs.classList.toggle('mpv-hit-layer', Media.mpvPresenting());
    }
    emit('mpv:sync'); // _syncMpvPanel 讓 mpv 視窗讓位／回歸
  },

  _hideCanvas(){ if(this.canvas.style.display !== 'none') this.canvas.style.display = 'none'; },

  /* 目前合成畫面的來源解析度（第一個可畫層＝base 層）。字幕層據此對齊實際畫面區域，
     讓字幕大小/位置不隨各片解析度或畫面比例（16:9／2.39:1…）而跑掉。無合成時回 null。 */
  stageSize(){ return (this._stageW && this._stageH) ? { w:this._stageW, h:this._stageH } : null; },

  /* rafLoop 每幀呼叫（含暫停/捲動）。 */
  tick(){
    if(!this._ensure()) return;
    const mpv = Media.mpvMode;
    // mpv 模式下，即使沒有全域的 proxy URL，也必須放行，
    // 以便後續能夠透過片段的 c.proxyUrl 進行解碼與接管
    const sequenceOn=Media.seqOn();
    const on = this.enabled && sequenceOn;
    if(!on){
      this._hideCanvas();
      // 影片來源可能先被淘汰，但圖片和私有畫布仍保留；卸載序列時一併釋放。
      if(!sequenceOn && (this.sources.size || this._images.size || this._renderCanvas)) this.disposeAll();
      this._setTakeover(false);
      Media.setWebCodecsComposited(false); this.mode = 'off'; this._lastCompositeSig = ''; this._needsMoreTicks = false; return;
    }

    // 尺寸同步（wrap 客座尺寸 × dpr；低配備或高縮放螢幕套用 DPR 上限，截圖仍走 reserveProjectFrame 原解析度）
    const wrap = this.canvas.parentElement;
    const w = wrap.clientWidth, h = wrap.clientHeight;
    if(!w || !h){ this._needsMoreTicks = false; return; }
    const rawDpr = window.devicePixelRatio || 1;
    const dpr = Math.min(rawDpr, currentPerfProfile().canvasMaxDpr || rawDpr);
    const bw = Math.round(w*dpr), bh = Math.round(h*dpr);
    const resized = (this.canvas.width !== bw || this.canvas.height !== bh);
    const stage=projectCanvasSize();

    // FPS-SYNC: element clocks round to microseconds; NTSC project frame
    // boundaries are fractional microseconds. Evaluate every layer against
    // the requested boundary itself before publishing that capture.
    const clock = typeof Media.displayTime === 'function' ? Media.displayTime() : Media.tlTime();
    const t = projectFrameRequest && Math.abs(clock - projectFrameRequest.time) <= 1e-6
      ? projectFrameRequest.time : clock;
    const plan=visualStackPlan(Seq.clipsAt(t),State.videoTracks);
    const acts=Media.inGap()?[]:plan.composited;

    // 單一、滿版、無淡變的片段不需要 WebCodecs 合成：讓 mpv 繼續呈現可避免切換影片軌眼睛後，
    // 字幕在 libass 與 DOM 兩個渲染器之間跳成不同視覺大小。多軌／子母畫面／淡變才接管。
    // (註：單純的圖片疊層已改交由 mpv-host 的透明 guide 在原生 MPV 上方顯示，不再強制 WebCodecs 接管，確保流暢度與字體大小不變)
    // 判斷在 image-compositor-engine.js 的 visualStackPlan()（純函式、可測）；這裡只依結果決定要不要讓回 mpv。
    const mustComposite=plan.needsComposite;
    if(mpv&&mustComposite) void Media.ensurePrimaryPreviewProxy?.({auto:true});
    const activeKeys=new Set();
    for(const c of acts){
      if(c.type==='image') continue;
      const url=this._clipUrl(c,c===acts[acts.length-1]);
      if(url) activeKeys.add(url+'#'+(c.vtrack||0));
    }
    const videoUrl=video?.currentSrc||video?.src||'';
    const htmlDirect=!mpv&&!projectFrameRequest&&!State.projectCanvas
      &&acts.length===1&&!mustComposite&&!acts[0].reverse
      &&!!videoUrl&&videoUrl===acts[0].web?.url&&!(video.readyState<2);
    const mpvCarrierAligned=typeof Media.activeClip!=='function'
      ||(Media.activeClip()?.id===acts[0]?.id&&!Media.sequenceSwitching?.()&&!Media.mpvSourceTransitionPending?.());
    const directPresenter=(mpv&&acts.length>0&&!mustComposite&&mpvCarrierAligned)||htmlDirect;
    const keep=this._warmUpcoming(t,directPresenter ? new Set() : activeKeys);
    if(!directPresenter) for(const key of activeKeys) keep.add(key);
    this._pruneSources(keep);
    this._pruneImages(new Set([...plan.images.map(imageSourceUrl),
      ...[...keep].filter(key=>key.startsWith('image:')).map(key=>key.slice(6))]));
    if(directPresenter){
      this._hideCanvas(); this._setTakeover(false);
      Media.setWebCodecsComposited(false); this.mode=mpv?'mpv':'video'; this._lastCompositeSig=''; this._needsMoreTicks=false; return;
    }

    // 第一遍：逐層取得 frame（多軌合成；clipsAt 已由下而上排序）
    const layers = [];
    let requiredLayers=0,readyLayers=0,requiredVideoLayers=0,failedLayer=false;
    for(const c of acts){
      const isTop = (c === acts[acts.length-1]);
      const vt = State.videoTracks[c.vtrack||0] || {};
      const alpha = (vt.opacity != null ? vt.opacity : 1) * this._clipFadeAlpha(c, t);
      if(alpha>0.003) requiredLayers++;
      if(c.type==='image'){
        if(alpha<=0.003) continue;
        const entry=this._imageFor(c);
        if(entry?.state==='failed') failedLayer=true;
        if(entry?.state==='ready'){
          layers.push({src:entry.image,sw:entry.image.naturalWidth,sh:entry.image.naturalHeight,vt,clip:c,alpha});
          readyLayers++;
        }
        continue;
      }
      if(alpha>0.003) requiredVideoLayers++;
      const url = this._clipUrl(c, isTop);
      if(!url){ if(alpha>0.003) failedLayer=true; continue; }
      const key = url + '#' + (c.vtrack||0);
      const ss=this._sourceFor(url,key,c);
      if(ss.state === 'failed'){
        if(alpha>0.003) failedLayer=true;
        continue; // 不可解時不能發布半個 stack。
      }
      const su = clipSourceTargetUs(t,c);
      const f = ss.request(su);
      if(ss.state==='failed'&&alpha>0.003) failedLayer=true;
      // FPS-SYNC（I4）：有快取 frame 不代表已解到目標。以來源畫格的有效時窗
      // 判定可否提交完整 canvas；低 FPS 一格可涵蓋多個專案格，不能硬比 PTS 相等。
      const duration=f ? Number(ss.frameDuration?.(f) || f.duration || ss.frameDurUs || 33e3) : 0;
      // request may predecode the first sample before a leading empty edit
      // ends. That future frame is not evidence for the original source target.
      const target=su;
      if(f && Number.isFinite(f.timestamp) && Number.isFinite(duration) && duration>0 &&
         target>=f.timestamp && target<f.timestamp+duration){
        layers.push({ src:f, sw:f.displayWidth||f.codedWidth, sh:f.displayHeight||f.codedHeight, vt, clip:c, alpha, ts:f.timestamp, duration, url });
        if(alpha>0.003) readyLayers++;
      }else if(ss.readFailure&&alpha>0.003){
        // 只有目標格尚缺且必要位元組已失敗才讓回；未來預取失敗不能撤下有效畫格。
        failedLayer=true;
      }
    }

    // 所有作用層的畫格到齊才接管。冷 seek 時只畫下層會讓上層短暫消失；
    // 已接管且尺寸未變則保留上一張完整合成畫格，等缺的層解出後再更新。
    if(readyLayers<requiredLayers && !Media.inGap() && acts.length>0){
      this._needsMoreTicks = !failedLayer;
      // 尚在等 bytes／bitmap 可保留完整畫格；已失敗則讓回原 presenter，
      // IO 仍能重試，只有完整新畫格到齊後才能重新接管。
      if(!failedLayer && Media.webCodecsTakeover() && !resized){
        Media.setWebCodecsComposited(true); return;
      }
      this._setTakeover(false);
      this._hideCanvas(); Media.setWebCodecsComposited(false); this.mode='off'; this._lastCompositeSig=''; return;
    }

    // 【必須寫死 'block'，不可用 ''】：.preview-canvas 的 CSS 基礎規則就是 display:none，
    // 清掉 inline 樣式會回退到那條規則 → 畫布永遠不顯示。而 WebCodecs takeover 又會讓 mpv 讓位，
    // 結果兩邊都不見＝黑畫面只剩 HTML 字幕層（v4.33.2 修；此 bug 自 WebCodecs 預覽上線起就在，
    // 因為過去驗證都用 getImageData 讀畫布像素——隱藏的畫布照樣讀得到——所以測不出來）。
    if(Media.inGap() || !acts.length){ // 間隙／無作用層＝黑（mpv 下接管黑幕，gap 機制本就隱藏 mpv）
      const gapSig = `black|${bw}x${bh}`;
      if(resized || this._lastCompositeSig !== gapSig || this.mode !== 'black'){
        if(resized){this.canvas.width=bw;this.canvas.height=bh;}
        this.canvas.style.display='block';
        this.ctx.fillStyle='#000';this.ctx.fillRect(0,0,bw,bh);
        this._lastCompositeSig = gapSig;
      }
      Media.setWebCodecsComposited(false);
      this._setTakeover(true);
      this.mode = 'black'; this.lastPresentedUs = null; this._needsMoreTicks = false; return;
    }
    if(requiredLayers===0){
      const zeroSig = `zero|${t}|${bw}x${bh}|${stage.width}x${stage.height}`;
      if(resized || this._lastCompositeSig !== zeroSig || this.mode !== 'black' || projectFrameRequest){
        if(resized){this.canvas.width=bw;this.canvas.height=bh;}
        this.canvas.style.display='block';
        this.ctx.fillStyle='#000';this.ctx.fillRect(0,0,bw,bh);
        this._lastCompositeSig = zeroSig;
      }
      this.mode='black'; this.lastPresentedUs=null; this._needsMoreTicks = false;
      Media.setWebCodecsComposited(true,{time:t,...stage,imageIds:plan.mixedImages?plan.images.map(c=>c.id):[],imagesComposited:plan.mixedImages});this._setTakeover(true);
      rememberProjectFrame(t, stage, []);
      Media.reportWebCodecsPresentation?.([t]);
      return;
    }

    // 先在私有畫布完成整個 stack，再一次發布。某一張 VideoFrame 已釋放或
    // bitmap 繪製失敗時，仍保留上一個完整 physical frame 與它的 snapshot。
    if(!this._renderCanvas) this._renderCanvas=document.createElement('canvas');
    const render=this._renderCanvas;
    if(render.width!==bw||render.height!==bh){render.width=bw;render.height=bh;}
    const ctx=render.getContext('2d');
    ctx.fillStyle='#000';ctx.fillRect(0,0,bw,bh);

    // 第二遍：由下而上繪製（與 ffmpeg:exportVideo 對齊：scale＝大小、posX/posY＝(可用空間)×比例、opacity×fade）
    let base = null, painted = 0, lastTs = null, lastUrl = null;
    const presentedTimelineTimes = [];
    for(const L of layers){
      if(L.alpha <= 0.003) continue; // 全透明不需要 bitmap，也不提供影片 timestamp。
      // 畫布採本次 tick 凍結的專案尺寸，獨立於各層來源解析度。
      // 不是「第一層的解析度」——否則換到不同比例/解析度的片時整個畫面區跟著變，
      // 字幕大小也跟著跳（症狀＝「字幕在各個影片上大小不同」）。各層再 contain 進這張畫布（比例不同就留黑邊，與匯出一致）。
      if(!base){
        const {width:pw,height:ph} = stage;
        base = stageBox({ canvasW: bw, canvasH: bh, projectW: pw, projectH: ph });
      }
      try{
        paintLayer(ctx, base, L);
        painted++;
        if(L.ts != null){
          lastTs = L.ts; lastUrl = L.url;
          const presentedTimeline=Seq.toTimeline(L.ts/1e6,L.clip);
          const otherEdge=Seq.toTimeline((L.ts+L.duration)/1e6,L.clip);
          if(Number.isFinite(presentedTimeline)&&Number.isFinite(otherEdge)) presentedTimelineTimes.push({
            time:presentedTimeline,start:Math.min(presentedTimeline,otherEdge),end:Math.max(presentedTimeline,otherEdge),
            reverse:!!L.clip.reverse,
            // The clip's initial out point is clamped into its final source
            // frame. Other reversed windows remain open at their left edge.
            startInclusive:!!L.clip.reverse&&(L.ts+L.duration>=L.clip.out*1e6-1),
          });
        }
      }catch(e){}
    }
    if(presentedTimelineTimes.length!==requiredVideoLayers||painted<requiredLayers){
      if(!Media.webCodecsTakeover()||resized){
        this._hideCanvas();this._setTakeover(false);Media.setWebCodecsComposited(false);this.mode='off';
      }
      return;
    }
    if(resized){this.canvas.width=bw;this.canvas.height=bh;}
    this.ctx.drawImage(render,0,0);
    this.canvas.style.display='block';
    this._stageW=stage.width;this._stageH=stage.height;
    const transformed=acts.some(c=>c.reverse || (Number(c.speed)>0 && Number(c.speed)!==1));
    const presentedTime=transformed ? t : (presentedTimelineTimes.at(-1)?.time??t);
    Media.setWebCodecsComposited(true,{time:presentedTime,...stage,imageIds:plan.mixedImages?plan.images.map(c=>c.id):[],imagesComposited:plan.mixedImages});
    this._setTakeover(true);
    rememberProjectFrame(t, stage, layers);
    if(painted && lastTs != null){
      this.mode = 'wc'; this.lastPresentedUs = lastTs; this.lastSrcKey = lastUrl;
      this._needsMoreTicks = false;
      Media.reportWebCodecsPresentation?.(presentedTimelineTimes);
    }
    else if(painted){ // 影片全透明而圖片仍可見：完整 stack 已發布，時間由圖片 placement 決定。
      this.mode = 'wc'; this.lastPresentedUs = null;
      this._needsMoreTicks = false;
      Media.reportWebCodecsPresentation?.([t]);
    }else{ this.mode = 'black'; this.lastPresentedUs = null; this._needsMoreTicks = false; }
  },

  /* 片段淡入/淡出在**時間軸時間** t 的可見度。image-compositor-engine.js 的
     fadeAlphaAtTimeline() 共用 shared/clip-fade.cjs——這裡、app.js 的圖片疊層、media.js 的 previewFadeDarkness
     原本各自內聯了同一組算式（且對缺 offset 的片段結果不一致）。 */
  _clipFadeAlpha(c, t){ return fadeAlphaAtTimeline(c, t); },

  setEnabled(v){
    this.enabled = !!v;
    if(!v){ this.disposeAll(); if(this.canvas) this.canvas.style.display = 'none'; this.mode = 'off';
      this._setTakeover(false);Media.setWebCodecsComposited(false); }
  },
  disposeAll(){
    if(this._pruneTimer){ clearTimeout(this._pruneTimer); this._pruneTimer=null; }
    for(const ss of this.sources.values()) ss.dispose?.();
    this.sources.clear(); this._sourceUse.clear(); releaseUnusedDemux(new Set());
    for(const entry of this._images.values()){entry.image.onload=null;entry.image.onerror=null;entry.image.src='';}
    this._images.clear();
    this._lastCompositeSig = '';
    this._needsMoreTicks = false;
    if(this._renderCanvas){this._renderCanvas.width=0;this._renderCanvas.height=0;this._renderCanvas=null;}
  },
  stats(){
    const o = { mode:this.mode, lastPresentedUs:this.lastPresentedUs, srcKey:(this.lastSrcKey||'').slice(-42), sources:[] };
    for(const [u, s] of this.sources) o.sources.push({ url:u.slice(-42), state:s.state,
      frames:s.frames ? s.frames.length : 0, fedIdx:s.fedIdx == null ? -1 : s.fedIdx, chunks:s.chunks ? s.chunks.length : 0 });
    return o;
  },
};

