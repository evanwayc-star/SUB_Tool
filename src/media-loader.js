/* ==============================================================================
   SUB Tool — 母素材載入路徑（"src/media-loader.js"）
   ==============================================================================
   【這支是 Media 實作的一部分，不是獨立模組。】

   它收下的 `ctx` 就是 Media 本身（media.js 把每個進入點再包成方法：
   `loadDesktopMedia(p){ return loadDesktopMedia(this, p, …) }`），並直接讀寫
   Media 的私有欄位。那在這裡是**允許的**——它屬於 Media 的
   【內部接縫】，與 media.js 同一個實作範圍。

   但這件事以前從來沒有被寫下來，而是靠 eslint 圍籬的一個漏洞默許的：
   `mediaPrivateFence` 比對的是「物件叫不叫 Media」，而這裡叫 `ctx`，
   於是相關存取從頭到尾沒有被檢查過。現在明確列進
   `eslint.config.mjs` 的 MEDIA_INTERNAL_FILES，並記在這裡。

   ── 三條載入路徑（順序即優先序，前面命中就 return）──
     (mpv) 非原生格式、多音軌，或需逐格精準預覽的 H.264/H.265 MP4 且 mpv 可用
           → _loadViaMpv，秒開、背景抽音軌
     (A)   Chromium 可解碼的影片 → 直接播放原片，多聲道在背景準備
     (B)   其餘 → streamIngest 邊轉邊播，舊 bridge 才使用完整轉檔

   **加新東西前先問：這是 Media 的實作，還是可以獨立測的規則？**
   後者請放到規則的 owner（例如 shared/channel-layout.cjs／media-intake-engine.js），
   不要繼續加大這支對 Media 內部的相依。mpv 事件仍由這裡註冊與檢查
   intake ownership；播放狀態和來源／時間軸位置的裁定交給 Media.observeMpvEvent()。
============================================================================== */
import { $, video } from './dom.js';
import { State, DESK, setFps, snapFps, getFpsRevision } from './state.js';
import { setStatus, setMediaProcessingStatus, showToast } from './ui.js';
import { AudioEngine } from './audio-engine.js';
import { emit } from './events.js';
import { escapeHTML, baseName, pickFiles } from './util.js';
import { activateHtml5Transport, activateMpvTransport, getPlayerAdapter } from './media-player-adapter.js';
import { Wave, canDecodeWaveform } from './waveform-decoder.js';
import { sourceChannelLabels, AudioPipeline } from './audio-routing-engine.js';
import { getExactFps } from './time.js';
import { MediaIntakeJobs } from './media-intake-jobs.js';
import { createProvisionalSourceWaveform, registerProvisionalSourceWaveform } from './provisional-source-waveform.js';
import { clipSourceFingerprint, maxKnownSourceDuration, probeAudioChannelDescriptors, setMediaElementSource, waitForOwnedMediaMetadata } from './media-intake-engine.js';
import { sourcePresentationMetadata } from './decode/source-frame-index.js';
import { autoBuildPreviewProxy, isLargeCanopusAvi } from './preview-proxy-policy.js';

const provisionalWaveform=createProvisionalSourceWaveform({
  jobs:MediaIntakeJobs,bridge:DESK,decode:(bytes,duration,options)=>Wave.calcSourceWaveformAsync(bytes,duration,options),
  read:async url=>(await fetch(url)).arrayBuffer(),changed:()=>emit('media:waveform'),
});
registerProvisionalSourceWaveform(provisionalWaveform);

/* FPS-SYNC：網頁版在播放時量實際影格時間，不依檔名猜測；失去 intake ownership 後停止。 */
export function detectFpsWeb(owns=()=>true,{initializeGrid=true,gridRevision=getFpsRevision(),onDetected=()=>{}}={}){
  if(!('requestVideoFrameCallback' in HTMLVideoElement.prototype))return;
  let last=null, deltas=[], frames=0;
  const cb=(now,meta)=>{
    if(!owns()) return;
    if(last!=null){ const d=meta.mediaTime-last; if(d>0.0005)deltas.push(d); }
    last=meta.mediaTime; frames++;
    if(deltas.length<12 && frames<60){ try{ if(owns()) video.requestVideoFrameCallback(cb); }catch(e){} return; }
    if(deltas.length>=6){ deltas.sort((a,b)=>a-b); const med=deltas[deltas.length>>1]; const raw=1/med;
      // NTSC 分數影格率不可先 Math.round；統一交給 snapFps 與 setFps。
      if(raw>=10&&raw<=120&&owns()){ const fps=snapFps(raw); onDetected(fps);
        if(initializeGrid&&gridRevision===getFpsRevision()){
          const prevFps=State.fps, prevDropFrame=State.dropFrame;
          setFps(String(fps)); setStatus('偵測到影片 FPS：'+fps,'ok');
          emit('media:autoFpsDetected',{prevFps,prevDropFrame,fps:State.fps,dropFrame:State.dropFrame});
        } } }
  };
  try{ if(owns()) video.requestVideoFrameCallback(cb); }catch(e){}
}
export async function loadDesktopMedia(ctx, p, projectRestore=null, failedProxy=null){
    if(projectRestore?.owns && !projectRestore.owns()) return;
    const gridRevision=getFpsRevision();
    ctx._resetForFirstVideo(projectRestore ? { keepVideoTracks: true } : {});
    const intake=ctx._intakeSession.begin(p);
    const owns=()=>ctx._intakeSession.owns(intake) && (!projectRestore?.owns || projectRestore.owns());
    try{
    State.mediaPath=p; State.mediaName=baseName(p);
    const st=await DESK.stat(p);
    if(!owns()) return;
    State.mediaSize=st.size||0;
    setStatus('讀取媒體資訊…','busy');
    let info=null;
    try{ info=await DESK.probe(p); }
    catch(e){ if(!owns()) return; showToast('ffprobe 失敗：'+e.message,'error'); }
    if(!owns()) return;
    const dur=info?info.duration:0;
    const hasOtherPopulatedSeq=Array.isArray(State.timelineSequences)&&State.timelineSequences.some(seq=>
      seq&&seq.id!==State.activeSequenceId&&((seq.snapshot?.clips?.length||0)>0||(seq.snapshot?.cues?.length||0)>0)
    );
    if(!projectRestore&&!hasOtherPopulatedSeq&&gridRevision===getFpsRevision()&&info?.video?.fps){ setFps(info.video.fps); }
    if(info&&info.video){ State.videoWidth=info.video.width||0; State.videoHeight=info.video.height||0; }
    const nativeCodecs=['h264','hevc','vp8','vp9','av1','mpeg4'];
    const vCodec=info&&info.video?info.video.codec:null;
    const ext=(State.mediaName.split('.').pop()||'').toLowerCase();
    const containerOK=['mp4','mov','m4v','webm','mkv'].includes(ext);
    const canNative = !!(info&&info.video && nativeCodecs.includes(vCodec) && containerOK);
    const audio=info?info.audio:[];
    const audioChannelCount=probeAudioChannelDescriptors(audio).length;
    // Chromium 的 <video> 在部分 long-GOP H.264/H.265 MP4 暫停逐格時，會在權威播放點已更新後
    // 仍呈現舊畫格；Windows mpv 的 time-pos 精準定位可避免這個呈現落後。只收斂到單一、低聲道
    // 的 H.264/H.265 MP4，其他原生格式維持原本的直讀行為。
    const frameAccurateNativeMp4 = canNative && ext==='mp4' && ['h264','hevc'].includes(vCodec)
      && audio.length<=1 && audioChannelCount<=2;
    const separateAudio = audio.length>1 || audioChannelCount>2;
    const requiresMpv = !canNative || audio.length>1;
    $('noVideo').style.display='none';
    ctx.ensureCtx();

    // (mpv) 非原生格式、多音軌，或已知逐格呈現不精準的原生 H.264 MP4。
    const previewRuntime = typeof window !== 'undefined' && window.subtool
      ? activateMpvTransport(window.subtool)
      : getPlayerAdapter();
    let frameAccurateSourceUrl=null;
    if((requiresMpv || frameAccurateNativeMp4) && previewRuntime.isAvailable){
      const mpvInfo=await previewRuntime.detect().catch(error=>{
        if(owns()) console.warn('mpv 偵測失敗，改用 Chromium 預覽：',error);
        return null;
      });
      if(!owns()) return;
      if(mpvInfo && mpvInfo.available){
        if(frameAccurateNativeMp4){
          frameAccurateSourceUrl=await DESK.fileURL(p);
          if(!owns()) return;
        }
        const loadedWithMpv=await ctx._loadViaMpv(p,info,projectRestore,intake,{
          fallbackToHtml5:true,
          initializeFps:false, // 母素材 probe 已初始化；native launch 不再覆寫專案格網。
          // 逐格精準 MP4 正播仍直接看母素材，但 JKL 倒播需要背景短 GOP
          // Proxy；大型逐格獨立編碼的 Canopus AVI 可等疊層時再建。
          // 匯出路徑不會使用這支 preview cache。
          needsProxy:autoBuildPreviewProxy({codec:vCodec,extension:ext,size:State.mediaSize}),
          deferInitialAudio:isLargeCanopusAvi({codec:vCodec,extension:ext,size:State.mediaSize}),
          sourceUrl:frameAccurateSourceUrl,
          exactSeek:vCodec==='hevc',
          // HEVC 的 mpv time-pos boundary 以「下一格」呈現；以精確 fps 減半格，
          // 讓視覺影格仍對齊權威的時間軸格網（FPS-SYNC）。
          seekOffset:vCodec==='hevc' ? 0.5/getExactFps(info.video.fps) : 0,
        });
        if(!owns() || loadedWithMpv) return;
      }
    }

    // 可解碼的母片先透過 Chromium 播放。多音軌的獨立聲道在背景準備。
    let nativeUrl=null;
    if(canNative){
      const mediaUrl=frameAccurateSourceUrl||await DESK.fileURL(p);
      if(!owns()) return;
      getPlayerAdapter().registerSourceClock(mediaUrl,info?.video);
      setMediaElementSource(video,mediaUrl); await activateHtml5Transport(video);
      const metadata=await waitForOwnedMediaMetadata(video,{owns,timeoutMs:10000});
      if(!owns()||metadata==='cancelled') return;
      // 同一個編碼也可能有本機無法解碼的 profile；交回已存在的 Proxy 路徑。
      if(metadata==='ready')nativeUrl=mediaUrl;
      else ctx._disposeMediaElement(video);
    }
    if(nativeUrl){
      try{await getPlayerAdapter().seekElement(video,0,{owns});}
      catch(error){
        if(!owns()||error?.name==='AbortError')return;
        showToast('無法定位影片，未載入：'+(error?.message||error),'error');setStatus('讀取失敗','');return;
      }
      if(!owns()) return;
      State.duration=maxKnownSourceDuration(dur,getPlayerAdapter().sourceDuration(video.duration,nativeUrl));
      const shouldBuildProxy=autoBuildPreviewProxy({codec:vCodec,extension:ext,size:State.mediaSize});
      const primary=ctx._registerPrimary({ name:State.mediaName, path:p, web:{url:video.src,originalUrl:video.src}, dur:State.duration||0, fps:info?.video?.fps||0 },projectRestore);
      const ownsPrimary=()=>owns()&&ctx._sourceStillReferenced(primary);
      AudioPipeline.registerSource(primary,probeAudioChannelDescriptors(audio),0,{streams:audio});
      if(separateAudio){
        const liveTracks=await ctx._connectLiveMultiStreamAudio(nativeUrl,audio,primary,ownsPrimary);
        if(!ownsPrimary()) return;
        if(liveTracks?.length){
          video.muted=true;
          ctx._commitOriginalAudioTracks(primary,liveTracks,{replace:true});
          ctx.activeSource='video';
          ctx.usingWebAudio=true;
          ctx.pendingChannels=liveTracks.length>=audioChannelCount
            ? []
            : ctx._expandChannels(audio).slice(liveTracks.length).map(label=>({label,ready:false}));
          ctx.syncMuteState(); emit('media:audioTracks'); emit('duration:known');
          setStatus('媒體已載入（原生直讀）','ok');
          void ctx._bgAudioIngest(p,audio,State.duration||dur,primary,{needsProxy:shouldBuildProxy});
          return;
        }
      }
      const stereoTracks=ctx._connectStereo('video',primary);
      if(stereoTracks) ctx.tracks.push(...stereoTracks);
      ctx.activeSource='video';
      ctx.usingWebAudio=false; ctx.syncMuteState(); emit('media:audioTracks');
      if(separateAudio){
        ctx.pendingChannels=ctx._expandChannels(audio).map(label=>({label,ready:false}));
        emit('media:audioTracks'); emit('duration:known');
        setStatus('媒體已載入（原生直讀）','ok');
        void ctx._bgAudioIngest(p,audio,State.duration||dur,primary,{needsProxy:shouldBuildProxy});
        return;
      }
      // 原生播放繼續直讀；聲道與跨平台 Proxy 快取在背景準備，完成後可於「Proxy 預覽／原始畫質」切換。
      ctx.cacheNativeRoutingAudio(primary,p,State.duration||dur,audio,{needsProxy:shouldBuildProxy});
      if(audio.length>0){
        if(DESK.prepareSourceWaveform){
          // 與原生聲道路由工作共用優先波形；專案可先開啟，波形繼續分段顯示。
          // 重驗證仍由 routing caller 等整部波形備妥後才開始。
          void ctx._prepareSourceWaveform(primary,p,audio,State.duration||dur,ownsPrimary);
        }else{
          const clearProgress=setMediaProcessingStatus('正在分析音訊與產生波形…','busy');
          let wavPath=null;
          try{
            wavPath=await DESK.waveAudio(p,dur);
            if(!ownsPrimary()) return;
            const wavUrl=await DESK.fileURL(wavPath);
            if(!ownsPrimary()) return;
            const res=await fetch(wavUrl);
            const buf=await res.arrayBuffer();
            if(!ownsPrimary()) return;
            const ab=await AudioEngine.decodeAudioData(buf);
            if(!ownsPrimary()) return;
            // The waveform spans the mother source, not its trimmed placements.
            // Sequence, external audio and cues remain the timeline duration owner.
            ctx.recomputeTimelineDuration();
            ctx._commitOriginalWave(primary,ab); emit('media:waveform',{controls:true});
            setMediaProcessingStatus('波形已就緒','ok');
          }
          catch(e){ if(ownsPrimary()){ console.warn('wave',e); Wave.initLive(); setMediaProcessingStatus('播放時逐步產生波形','ok'); } }
          finally{
            clearProgress?.();
            // 舊 bridge 的 waveAudio 暫存仍由同一 caller 釋放。
            if(wavPath) try{ await DESK.cleanupAudio(wavPath); }catch(e){}
          }
        }
      }
      if(!ownsPrimary()) return;
      setStatus('媒體已載入（原生直讀）','ok'); emit('duration:known'); return;
    }

    // (B) 無法由 Chromium 解碼的母片，以背景轉出的影像預覽。
    let loadedPrimary=null,loadedFingerprint=null;
    const primaryCurrent=()=>!loadedPrimary||(clipSourceFingerprint(loadedPrimary)===loadedFingerprint&&ctx._sourceStillReferenced(loadedPrimary));
    const recovery=ctx._registerIntakeRecovery(p,()=>loadedPrimary
      ?ctx._bgAudioIngest(p,audio,dur,loadedPrimary,{needsProxy:true,restorePreview:true})
      :ctx.loadDesktopMedia(p,projectRestore,failedProxy),()=>State.mediaPath===p&&primaryCurrent()&&(!projectRestore?.owns||projectRestore.owns()));
    const provisional=(DESK.sourceWaveformContinuous===true||DESK.streamIngest)
      && DESK.prepareSourceWaveform && DESK.mediaSourceKey && audio.length && Number.isFinite(dur) && dur>0
        ? provisionalWaveform.begin({path:p,name:State.mediaName,audio,duration:dur,owns}) : null;
    // 非原生且有 streamIngest：可邊轉邊播的 Proxy。
    if(DESK.streamIngest){
      let res;
      let completed=false, startTracks=null;
      const earlyJobs=new Set();
      const stopListening=()=>{
        window.removeEventListener('desk:ingest-done',handler);
        if(ctx._ingestDoneHandler===handler) ctx._ingestDoneHandler=null;
        earlyJobs.clear();
      };
      // 小檔可在 IPC reply／影片 metadata 前完成。先接收、等 source 就緒後才安裝，
      // 完成事件只消費一次；換檔仍由 Media 的既有 listener ownership 清理。
      const handler=ev=>{
        if(!owns()){ stopListening(); return; }
        const jobId=ev?.detail?.jobId;
        if(jobId==null||jobId==='') return;
        if(!res){ earlyJobs.add(jobId); return; }
        if(jobId!==res.ingestJobId) return;
        completed=true;
        stopListening();
        startTracks?.();
      };
      ctx._ingestDoneHandler=handler;
      window.addEventListener('desk:ingest-done',handler);
      try{ res=await MediaIntakeJobs.streamIngest({ path:p, duration:dur, audio, ...(failedProxy?{failedProxy}:{}) }); }
      catch(e){ provisional?.cancel(); stopListening(); if(!owns()) return; recovery.fail(e);console.error(e); showToast('讀取失敗：'+e.message,'error'); setStatus('讀取失敗',''); return; }
      if(!owns()){
        provisional?.cancel();
        stopListening();
        if(res?.streamLeaseId&&DESK.releaseStream) Promise.resolve(DESK.releaseStream(res.streamLeaseId)).catch(()=>{});
        return;
      }
      if(res.cached){ completed=true; stopListening(); }
      else if(earlyJobs.has(res.ingestJobId)){
        completed=true; stopListening();
      }else earlyJobs.clear();
      ctx._setActiveStreamLease(res.streamLeaseId);
      if(res.cached) setMediaProcessingStatus('已讀取影音快取','ok');
      const discardUnpublishedStream=()=>{
        // 只撤銷本工作仍持有的 lease／播放元素，不能清除較新的串流。
        if(res.streamLeaseId && ctx._activeStreamLeaseId===res.streamLeaseId) ctx._setActiveStreamLease(null);
        if(ctx._intakeSession.owns(intake) && video.src===res.streamUrl) ctx._disposeMediaElement(video);
      };

      let metadata;
      try{
        getPlayerAdapter().registerSourceClock(res.streamUrl,null);
        setMediaElementSource(video,res.streamUrl); await activateHtml5Transport(video);
        metadata=await waitForOwnedMediaMetadata(video,{owns,timeoutMs:15000});
      }catch(e){
        provisional?.cancel(); stopListening(); discardUnpublishedStream();
        if(owns()) recovery.fail(e);
        throw e;
      }
      if(!owns()||metadata==='cancelled'){ provisional?.cancel(); stopListening(); discardUnpublishedStream(); return; }
      if(metadata!=='ready'){
        if(res.cached&&res.proxy)failedProxy=res.proxy;
        provisional?.cancel();
        stopListening();
        discardUnpublishedStream();
        recovery.fail(new Error('轉檔串流無法讀取影片 metadata，未載入'));
        showToast('轉檔串流無法讀取影片 metadata，未載入','error'); setStatus('讀取失敗',''); return;
      }
      State.duration=maxKnownSourceDuration(dur,video.duration);
      video.muted=true;
      const primary=ctx._registerPrimary({ name:State.mediaName, path:p, web:{url:res.streamUrl,previewKind:res.cached?'proxy':'stream'}, dur:State.duration||0, fps:info?.video?.fps||0 },projectRestore);
      loadedPrimary=primary;loadedFingerprint=clipSourceFingerprint(primary);
      const ownsPrimary=()=>owns()&&primaryCurrent();
      // 讓播放器先接手。獨立波形完成後再驗證並交接，避免為同一片段重抽音訊。
      if(provisional) void provisional.finished.then(()=>provisional.handoff(res.sourceKey,peaks=>{
        if(!ownsPrimary()||primary.peaks||Wave.getSourceMixPeaks(primary)) return false;
        ctx._commitOriginalWave(primary,peaks,{mixPath:null,sourceKey:provisional.complete?provisional.sourceKey:null});emit('media:waveform',{controls:true});
        return true;
      }))
        .catch(error=>{if(ownsPrimary())console.warn('來源波形交接失敗:',error);});
      AudioPipeline.registerSource(primary,probeAudioChannelDescriptors(audio),0,{streams:audio});
      ctx.activeSource='video';
      if(res.previewMix)ctx._startPreviewMix(primary);
      // 混音器立即顯示「準備中」推桿
      ctx.pendingChannels=ctx._expandChannels(audio).map(label=>({label,ready:false}));
      ctx.usingWebAudio=true; ctx.syncMuteState(); emit('media:audioTracks');
      Wave.initLive(); emit('duration:known');

      // 載入音軌+波形的共用函式（快取立即執行，非快取等轉檔完成後執行）
      /* `ctx` 就是 Media；不要寫成 `const self=this`。loadDesktopMedia 是被當
         【普通函式】呼叫的（media.js：`return loadDesktopMedia(this, p, …)`），
         ESM 一律嚴格模式，所以函式內的 `this` 是 undefined——底下每一個
         `self.*` 都會丟 TypeError，而呼叫端是
         `void loadTracksAndWave(res).catch(e => console.warn(…))`，錯誤被吞掉。
         這條路只在 mpv 偵測失敗時才走到（見上方 mpv 分支會先 return），
         所以沒有人回報，也沒有測試碰得到。 */
      const self=ctx;
      const loadTracksAndWave=async(r)=>{
        if(!ownsPrimary()) return;
        const chs=r.channels||[];
        let els=[], clearProgress;
        try{
          if(chs.length){
            clearProgress=setMediaProcessingStatus(`載入 ${chs.length} 條聲道…`,'busy');
            els=await self._intakeSession.materializeAudioElements(chs,{
              owns:ownsPrimary,
              resolveFileURL:file=>DESK.fileURL(file),
              createAudio:()=>new Audio(),
            });
            if(!els) return;
            const descriptors=AudioPipeline.registerSource(primary,chs,chs.length);
            const incoming=[];
            for(let i=0;i<chs.length;i++){
              const el=els[i]; if(!el) continue;
              const node=AudioEngine.createMediaElementSource(el);
              const out=AudioEngine.createTrackMonitorOutput(); node.connect(out.gain);
              const tr=self.bindTrackRouting({id:'el'+i,name:chs[i].label||('音軌 '+(i+1)),kind:'element',source:'video',el,gain:out.gain,gainL:out.gainL,gainR:out.gainR,muted:!!primary?.muted,solo:false,volume:1,file:chs[i].file},primary,descriptors[i],i);
              self.attachMeter(tr,node); incoming.push(tr);
              if(self.pendingChannels[i]) self.pendingChannels[i].ready=true;
            }
            self._commitOriginalAudioTracks(primary,incoming);
          }
        }finally{ clearProgress?.(); if(ownsPrimary()){ self.pendingChannels=[]; emit('media:audioTracks'); } }
        if(!ownsPrimary()) return;
        self.syncMuteState(); emit('media:audioTracks');
        if(chs.length&&self.playing&&!self.playbackTransitionPending())self._restartElements();
        if(r.wave&&!(await self._reuseOriginalWave(primary,r,ownsPrimary))){
          try{
            if(!ownsPrimary())return;
            const u=await DESK.fileURL(r.wave);
            if(!ownsPrimary()) return;
            const fb=await fetch(u);
            const buf=await fb.arrayBuffer();
            if(ownsPrimary()){
              const pk=await Wave.calcFromWavAsync(buf,0,{owns:ownsPrimary});
              if(!ownsPrimary())return;
              if(pk){ self._commitOriginalWave(primary,pk,{mixPath:r.wave,channels:chs}); emit('media:waveform',{controls:true}); }
              else Wave.initLive();
            }
          }catch(e2){ console.warn('wave',e2); if(ownsPrimary()) Wave.initLive(); }
        }
      };
      const reportFailure=(error,label)=>{
        if(!ownsPrimary()) return;
        recovery.fail(error);
        console.warn('stream ingest preview:',error);
        showToast(label+'：'+(error?.message||String(error)));
        setStatus('影片已載入，但'+label,'err',false,error?.message||String(error));
      };

      let tracksStarted=false;
      startTracks=()=>{
        if(tracksStarted||!ownsPrimary()) return;
        tracksStarted=true;
        const preview=!res.cached&&res.proxy
          ? DESK.fileURL(res.proxy).then(url=>ctx._adoptCompletedStreamProxy(primary,url,ownsPrimary))
          : null;
        void Promise.allSettled([preview,loadTracksAndWave(res)]).then(([picture,sound])=>{
          if(!ownsPrimary())return;
          if(picture.status==='rejected')return reportFailure(picture.reason,'Proxy 預覽載入失敗');
          if(sound.status==='rejected')return reportFailure(sound.reason,'音訊預覽載入失敗');
          recovery.complete();setMediaProcessingStatus('影音預覽已就緒','ok');
        });
      };
      setStatus('媒體已載入','ok');
      if(completed) startTracks();
      return;
    }

    // (B2) 舊版 bridge 無 streamIngest 時必須先取得可播放的完整 Proxy。
    try{
    let res;
    try{ res=await MediaIntakeJobs.ingest({ path:p, duration:dur, needsProxy:true, audio, ...(failedProxy?{failedProxy}:{}) }); }
    catch(e){ if(!owns()) return; recovery.fail(e);console.error(e); showToast('讀取/轉檔失敗：'+e.message,'error'); setStatus('讀取/轉檔失敗',''); return; }
    if(!owns()) return;
    if(res.cached) setMediaProcessingStatus('已讀取影音快取','ok');

    const mediaUrl=await DESK.fileURL(res.proxy||p);
    if(!owns()) return;
    getPlayerAdapter().registerSourceClock(mediaUrl,res.proxy?null:info?.video);
    setMediaElementSource(video,mediaUrl); await activateHtml5Transport(video);
    const metadata=await waitForOwnedMediaMetadata(video,{owns,timeoutMs:10000});
    if(!owns()||metadata==='cancelled') return;
    if(metadata!=='ready'){
      if(res.cached&&res.proxy)failedProxy=res.proxy;
      recovery.fail(new Error('轉檔結果無法讀取影片 metadata，未載入'));
      showToast('轉檔結果無法讀取影片 metadata，未載入','error'); setStatus('讀取失敗',''); return;
    }
    try{await getPlayerAdapter().seekElement(video,0,{owns});}
    catch(error){
      if(!owns()||error?.name==='AbortError')return;
      recovery.fail(error);
      showToast('轉檔結果無法定位影片，未載入：'+(error?.message||error),'error');setStatus('讀取失敗','');return;
    }
    if(!owns()) return;
    State.duration=maxKnownSourceDuration(dur,getPlayerAdapter().sourceDuration(video.duration,mediaUrl));
    video.muted=true;
    const primary=ctx._registerPrimary({ name:State.mediaName, path:p, web:{url:video.src,previewKind:'proxy'}, dur:State.duration||0, fps:info?.video?.fps||0 },projectRestore);
    loadedPrimary=primary;loadedFingerprint=clipSourceFingerprint(primary);
    const ownsPrimary=()=>owns()&&primaryCurrent();
    AudioPipeline.registerSource(primary,probeAudioChannelDescriptors(audio),0,{streams:audio});
    ctx.activeSource='video';
    emit('duration:known');

    const chs=res.channels||[];
    let els=[];
    let audioLoadError=null;
    if(chs.length){
      const clearProgress=setMediaProcessingStatus(`載入 ${chs.length} 條聲道…`,'busy');
      try{
          els=await ctx._intakeSession.materializeAudioElements(chs,{
            owns:ownsPrimary,
            resolveFileURL:file=>DESK.fileURL(file),
            createAudio:()=>new Audio(),
          });
        }catch(error){
          if(!ownsPrimary()) return;
          audioLoadError=error;
          console.warn('ingest tracks:',error);
          showToast('音訊預覽載入失敗：'+(error?.message||String(error)));
        }finally{clearProgress?.();}
        if(!ownsPrimary()) return;
        if(!els) els=[];
      }
      const descriptors=AudioPipeline.registerSource(primary,chs,chs.length);
      if(chs.length){
        const incoming=[];
        for(let i=0;i<chs.length;i++){
          const el=els[i]; if(!el) continue;
          const node=AudioEngine.createMediaElementSource(el);
          const out=AudioEngine.createTrackMonitorOutput(); node.connect(out.gain);
          const tr=ctx.bindTrackRouting({id:'el'+i,name:chs[i].label||('音軌 '+(i+1)),kind:'element',source:'video',el,gain:out.gain,gainL:out.gainL,gainR:out.gainR,muted:!!primary?.muted,solo:false,volume:1,file:chs[i].file},primary,descriptors[i],i);
          ctx.attachMeter(tr,node); incoming.push(tr);
        }
        ctx._commitOriginalAudioTracks(primary,incoming);
      }
      ctx.usingWebAudio=true; ctx.syncMuteState(); emit('media:audioTracks');
      let adoptedWaveform=false;
      if(provisional?.complete){
        // 舊 bridge 的 batch 不回傳 sourceKey；只重用已完成、能再核對的波形。
        const sourceKey=await DESK.mediaSourceKey(p);
        if(!ownsPrimary())return;
        adoptedWaveform=await provisional.handoff(sourceKey,peaks=>{
          if(!ownsPrimary()||primary.peaks||Wave.getSourceMixPeaks(primary))return false;
          ctx._commitOriginalWave(primary,peaks,{mixPath:res.wave||null,channels:res.channels||[],sourceKey});
          emit('media:waveform',{controls:true});return true;
        });
      }
      if(!ownsPrimary())return;
      if(res.wave&&!adoptedWaveform){
        // FIX: 改用 fileURL+fetch+computeFromWav，與 streamIngest 路徑一致（避免 readB64 塞爆 IPC + decodeAudioData 耗盡記憶體）
        try{
          const waveUrl=await DESK.fileURL(res.wave);
          if(!ownsPrimary()) return;
          const buf=await fetch(waveUrl).then(r=>r.arrayBuffer());
          if(!ownsPrimary()) return;
          const pk=await Wave.calcFromWavAsync(buf,0,{owns:ownsPrimary});
          if(!ownsPrimary())return;
          if(pk) ctx._commitOriginalWave(primary,pk,{mixPath:res.wave,channels:chs});
          else Wave.initLive();
          emit('media:waveform',{controls:true});
        }
        catch(e){ if(ownsPrimary()){ console.warn('wave',e); Wave.initLive(); setMediaProcessingStatus('播放時逐步產生波形','ok'); } }
      } else if(ownsPrimary()&&!adoptedWaveform) Wave.initLive();

      if(!ownsPrimary()) return;
      if(audioLoadError)recovery.fail(audioLoadError);else recovery.complete();
      if(audioLoadError)setStatus('影片已載入，但音訊預覽載入失敗','err',false,audioLoadError.message||String(audioLoadError));
      else {
        setMediaProcessingStatus('影音預覽已就緒','ok');
        setStatus('媒體已載入（桌面模式）','ok');
      }
    }catch(error){
      if(owns()) recovery.fail(error);
      throw error;
    }finally{provisional?.cancel();}
    }finally{
      if(owns() && !State.clips.length){
        if(video.hasAttribute('src')) ctx._disposeMediaElement(video);
        const nv=$('noVideo'); if(nv) nv.style.display='';
      }
    }
  }

export function _expandChannels(ctx, audio){ return sourceChannelLabels(audio); }

export async function _loadViaMpv(ctx, p, info, projectRestore=null, intakeToken=null, {
  fallbackToHtml5=false,
  needsProxy=true,
  deferInitialAudio=false,
  sourceUrl=null,
  exactSeek=false,
  seekOffset=0,
  initializeFps=true,
}={}){
    const gridRevision=getFpsRevision();
    const owns=()=>(!intakeToken||ctx._intakeSession.owns(intakeToken)) && (!projectRestore?.owns || projectRestore.owns());
    if(!owns()) return false;
    const adapter = typeof window !== 'undefined' && window.subtool
      ? activateMpvTransport(window.subtool)
      : getPlayerAdapter();
    const dur=info?.duration||0;
    const audio=info?.audio||[];
    setStatus('啟動 mpv（秒開）…','busy');
    let res;
    try{
      const launch=()=>adapter.enterMpv({
        src:p,
        // Project restore can quit the previous native session after its canvas
        // event. Carry the current project setting into the new source owner.
        projectCanvas:State.projectCanvas?{...State.projectCanvas}:null,
        bounds:ctx._mpvRect(),
        audio,
        boundsElement:$('videoWrap'),
        readBounds:()=>ctx._mpvRect(),
      });
      const launchAndOwn=async()=>{
        if(!owns()) return null;
        let launched;
        try{ launched=await launch(); }
        catch(error){
          // 主程序可能在建立 native window/process 後才於 pipe 連線失敗。
          // 錯誤路徑也必須在 exclusive lane 內清理，不能只清成功但失權的回傳。
          await adapter.enterHtml5(video);
          throw error;
        }
        if(!owns()){
          // launch 已跨進主程序並改寫共享 mpv 狀態；單純丟棄回傳值不夠，
          // 必須在下一個 queued launch 開始前把舊 native runtime 收掉。
          await adapter.enterHtml5(video);
          return null;
        }
        return launched;
      };
      res=intakeToken
        ? await ctx._intakeSession.runExclusive(intakeToken,launchAndOwn)
        : await launchAndOwn();
    }
    catch(e){
      if(!owns()) return false;
      await adapter.enterHtml5(video);
      $('videoSub').style.display=''; video.style.display='';
      if(!fallbackToHtml5){
        showToast('mpv 啟動失敗：'+e.message,'error'); setStatus('mpv 啟動失敗','');
      }
      return false;
    }
    if(!res||!owns()){
      if(owns()) await adapter.enterHtml5(video);
      return false;
    }
    // 影片區清空為黑底，mpv 覆蓋視窗會貼合在此。必須等 ownership 確認後才改 UI，
    // 否則較舊的 launch 晚到會把新載入的 HTML video 藏起來。
    $('noVideo').style.display='none';
    video.style.display='none';
    $('videoSub').style.display=''; // 字幕由 HTML DOM (#videoSub) 統一渲染
    emit('mpv:sync'); // A new native host must respect panels already open over the stage.
    ctx._mpvTime=0; ctx._mpvPath=p;
    // mpv 顯示時仍要建立透明的 DOM 字幕命中層，才能直接拖曳字幕。
    emit('render:videoSub');
    // ffprobe 已知的母素材片長不可被 mpv 啟動時尚未穩定的較短讀數縮掉。
    ctx._mpvDuration=maxKnownSourceDuration(dur,res.duration);
    State.duration=ctx._mpvDuration;
    if(!projectRestore&&initializeFps&&gridRevision===getFpsRevision()&&info?.video?.fps) setFps(info.video.fps);
    const primary=ctx._registerPrimary({
      name:State.mediaName,
      path:p,
      ...(sourceUrl ? { web:{url:sourceUrl} } : {}),
      mpvExactSeek:exactSeek,
      mpvSeekOffset:seekOffset,
      dur:ctx._mpvDuration||0,
      fps:info?.video?.fps||0,
    },projectRestore);
    if(sourceUrl) adapter.registerSourceClock(sourceUrl,info?.video);
    if(p && info?.video) adapter.registerSourceClock(p,info.video);
    // An explicit composition can request picture-only work while the
    // waveform-first background job is still reading a long source.
    ctx._deferredPrimaryProxy={path:p,duration:dur,primary};
    AudioPipeline.registerSource(primary,probeAudioChannelDescriptors(audio),0,{streams:audio});

    emit('mpv:refreshSubs'); // 把目前字幕餵給 mpv

    // 已提交的 transport 與背景 intake 分別持有資格。取消 Proxy 可撤銷
    // metadata／聲道準備，但母素材繼續播放時仍須接收 mpv 的實際時鐘。
    const ownsTransport=ctx.captureMediaOwnership();
    adapter.onEvent(e=>{
      if(!ownsTransport()||getPlayerAdapter()!==adapter||!ctx.mpvMode||!ctx.seqOn()) return;
      ctx.observeMpvEvent(e);
    });

    // 混音器立即顯示「準備中」推桿（聲道數在 ffprobe 階段就已知）
    ctx.pendingChannels = ctx._expandChannels(audio).map(label=>({label,ready:false}));
    emit('media:audioTracks');
    emit('duration:known');
    Wave.initLive();
    // 先讀本機有效波形或直接抽母素材音訊，不隨較重的 Proxy／快取驗證延後十秒。
    // _bgAudioIngest 會沿用同一來源 promise，待波形已可顯示後才開始重工作。
    void ctx._prepareSourceWaveform(primary,p,audio,dur);

    // 背景抽取音軌（不阻塞播放；完成後 element tracks 接管音訊，mpv 靜音）
    if(audio.length>0||needsProxy){
      setStatus('mpv 預覽就緒','ok');
      ctx.ensureCtx();
      const startIngest=()=>ctx._bgAudioIngest(p,audio,dur,primary,{needsProxy});
      if(deferInitialAudio) ctx.deferInitialAudioIngest(startIngest,owns);
      else startIngest();
    } else {
      setStatus('媒體已載入（mpv 秒開，嵌入播放）','ok');
    }
    return true;
  }

export async function loadVideoFile(ctx, file, projectRestore=null){
    if(projectRestore?.owns && !projectRestore.owns()) return;
    const gridRevision=getFpsRevision();
    ctx._resetForFirstVideo(projectRestore ? { keepVideoTracks: true } : {});
    const intake=ctx._intakeSession.begin(file);
    const owns=()=>ctx._intakeSession.owns(intake) && (!projectRestore?.owns || projectRestore.owns());
    ctx.audioPanelNotice=null;
    emit('media:audioTracks');
    State.mediaName=file.name; State.mediaSize=file.size;
    const url=URL.createObjectURL(file); ctx.objectURLs.push(url);
    try {
    setMediaElementSource(video,url); await activateHtml5Transport(video);
    const native = await canPlayNatively(file, video);
    if(!owns()) return;
    ctx.audioPanelNotice=webAudioCapabilityNotice(file,{nativePreview:native});
    emit('media:audioTracks');
    $('noVideo').style.display='none';
    if(native){
      const metadata=await waitForOwnedMediaMetadata(video,{owns,timeoutMs:10000});
      if(!owns()||metadata==='cancelled') return;
      if(metadata!=='ready'){ showToast('無法讀取此影片，未載入','error'); setStatus('讀取失敗',''); return; }
      const sourceInfo=await sourcePresentationMetadata(url,{owns});
      if(!owns()) return;
      const adapter=getPlayerAdapter();
      adapter.registerSourceClock(url,sourceInfo);
      try{ await adapter.seekElement(video,0,{owns}); }
      catch(error){
        if(!owns()) return;
        showToast('無法定位影片來源起點，未載入：'+(error?.message||error),'error');setStatus('讀取失敗','');return;
      }
      if(!owns()) return;
      State.duration=maxKnownSourceDuration(sourceInfo?.duration,adapter.sourceDuration(video.duration,url));
      State.videoWidth=video.videoWidth||0;
      State.videoHeight=video.videoHeight||0;
      const primary=ctx._registerPrimary({ name:file.name, web:{url}, dur:State.duration||0 },projectRestore); // 登錄為序列第一段
      const ownsPrimary=()=>owns()&&ctx._sourceStillReferenced(primary);
      detectFpsWeb(ownsPrimary,{initializeGrid:!projectRestore,gridRevision,onDetected:fps=>{
        const live=ctx._liveClipForSource(primary); if(live) live.fps=fps;
      }}); // 來源 metadata 可補齊，專案 restore／使用者已選格網不可被覆寫。
      // 用 Web Audio 接管原生音訊，L / R 分頻顯示於混音器
      // Only the loader's own registration can certify legacy restore
      // defaults. Unrelated sourceRegistered events do not acquire this plan.
      const descriptors=AudioPipeline.registerSource(primary,[],2,{},detail=>{
        if(!ownsPrimary()) return false;
        projectRestore?.captureLegacySource?.(detail);
        return ownsPrimary();
      });
      if(!ownsPrimary()) return;
      const stereoTracks=ctx._connectStereo('video',primary);
      if(stereoTracks){
        stereoTracks.forEach(t => t.file = file); // 保存 File 參考供匯出
        ctx.tracks.push(...stereoTracks);
        ctx.activeSource='video';
        ctx.usingWebAudio=false;
        setStatus('已載入原生影音','ok');
      }
      // 探測是否有多音軌
      await ctx.probeAndMaybeExtract(file,{owns:ownsPrimary,audioStreamCount:sourceInfo?.audioPresentationTimestampOffsets?.length});
      if(!ownsPrimary()) return;
      // 解碼與來源時鐘校正都可能保留 PCM，長片改在播放時逐桶擷取。
      if(canDecodeWaveform(file,State.duration,sourceInfo?.audioChannels)){
        Wave.fromFile(file,primary,{owns:ownsPrimary}).catch(()=>{ if(ownsPrimary()) Wave.initLive(); });
      }else{
        Wave.initLive();
        showToast('此素材將於播放時逐步產生波形，以節省記憶體。');
      }
    }else{
      // 非原生格式：ffmpeg 轉檔給預覽 + 抽音軌
      await ctx.transcodeAndExtract(file,projectRestore,{owns});
    }
    if(owns()) emit('duration:known');
    } finally {
      // 此 URL 尚未交給任何片段時才可回收；新載入或已交接的片段仍可持有它。
      if(!owns() && ctx.objectURLs.includes(url) && !State.clips.some(clip=>clip.web?.url===url)){
        if(ctx._intakeSession.owns(intake) && video.src===url) ctx._disposeMediaElement(video);
        ctx._releaseObjectURL(url);
      }
      if(owns() && !State.clips.length){
        if(video.src===url) ctx._disposeMediaElement(video);
        const nv=$('noVideo'); if(nv) nv.style.display='';
      }
    }
  }

export const FFMPEG_MAX_BYTES = 1.6e9; // 超過此大小不送 ffmpeg.wasm

export const WEB_LARGE_NATIVE_AUDIO_NOTICE =
  '網頁版無法完整讀取此大型檔案的多音軌，目前僅提供 Stereo 預覽；請使用 macOS 或 Windows 桌面版載入全部 Mono 聲道。';
export const WEB_LARGE_UNSUPPORTED_MEDIA_NOTICE =
  '網頁版無法載入此大型非原生格式的影音與多音軌；請使用 macOS 或 Windows 桌面版載入全部 Mono 聲道。';

export function webAudioCapabilityNotice(file,{nativePreview=false}={}){
  if(Number(file?.size)<=FFMPEG_MAX_BYTES) return null;
  return nativePreview ? WEB_LARGE_NATIVE_AUDIO_NOTICE : WEB_LARGE_UNSUPPORTED_MEDIA_NOTICE;
}

export async function canPlayNatively(file,vid){
  const ext=(file.name.split('.').pop()||'').toLowerCase();
  if(['mxf','mts','m2ts','vob','avi','wmv','flv','ts'].includes(ext))return false;
  // 嘗試讀取 metadata
  return await new Promise(res=>{
    const test=document.createElement('video'); const url=URL.createObjectURL(file);
    let done=false; const fin=(v)=>{if(done)return;done=true;URL.revokeObjectURL(url);res(v);};
    test.onloadedmetadata=()=>fin(true);
    test.onerror=()=>fin(false);
    setMediaElementSource(test,url); setTimeout(()=>fin(test.readyState>=1),4000);
  });
}

const AUDIO_MEDIA_EXTENSIONS = new Set(['aac','aif','aiff','alac','flac','m4a','mka','mp3','oga','ogg','opus','wav','wma']);

export function mediaFileKind(fileOrPath) {
  const name = typeof fileOrPath === 'string' ? fileOrPath : (fileOrPath?.name || '');
  const type = typeof fileOrPath === 'object' ? (fileOrPath?.type || '') : '';
  if (/^audio\//i.test(type)) return 'audio';
  if (/^video\//i.test(type)) return 'video';
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['jpg','jpeg','png'].includes(ext) || /^image\//i.test(type)) return 'image';
  return AUDIO_MEDIA_EXTENSIONS.has(ext) ? 'audio' : 'video';
}

export function pickMediaFiles(input) {
  return pickFiles(input);
}

async function importMediaBatch(files, explicitRelink, upstreamOwns, desktop) {
  const { Project } = await import('./project.js');
  // The picker caller captures this before its first await. Direct importers
  // can also join the current workspace without adding a static Project cycle.
  const ownsWorkspace = upstreamOwns || Project.captureWorkspaceOwnership();
  if (!ownsWorkspace()) return;
  const { Media } = await import('./media.js');
  if (!ownsWorkspace()) return;
  const relink = explicitRelink || Project.pendingMediaRelink?.() || null;
  const projectRestore = relink?.plan || null;
  const owns = () => ownsWorkspace() && (!projectRestore?.owns || projectRestore.owns());
  if (!owns()) return;
  // Each Media call owns its own materialization and committed background work.
  // The batch owns admission of the next file, across every asynchronous step.
  const admit = async (method, file, ...args) => {
    if (!owns()) return false;
    await Media[method](file, ...args);
    return owns();
  };
  const videos = files.filter(file => mediaFileKind(file) === 'video');
  const audios = files.filter(file => mediaFileKind(file) === 'audio');
  const images = files.filter(file => mediaFileKind(file) === 'image');
  const loadPrimary = desktop ? 'loadDesktopMedia' : 'loadVideoFile';
  const addVideo = desktop ? 'addClipDesktop' : 'addClipWeb';
  const addAudio = desktop ? 'addAudioFileDesktop' : 'addAudioFile';
  const addImage = desktop ? 'addImageDesktop' : 'addImageWeb';
  let primaryLoaded = false;
  if (videos.length > 1) {
    if (!Media.seqOn()) {
      if (!await admit(loadPrimary, videos.shift(), projectRestore)) return;
      primaryLoaded = true;
    }
    for (const file of videos) if (!await admit(addVideo, file)) return;
  } else if (videos.length === 1) {
    const file = videos[0];
    if (Media.seqOn()) {
      const choice=await Media.openIncoming(desktop ? { path:file } : { file },{owns});
      if(!choice||!owns()) return;
    }
    else {
      if (!await admit(loadPrimary, file, projectRestore)) return;
      primaryLoaded = true;
    }
  }
  for (const file of audios) if (!await admit(addAudio, file)) return;
  for (const file of images) if (!await admit(addImage, file)) return;
  if (primaryLoaded && relink && owns()) await Project.finishMediaRelink(relink.generation, projectRestore);
}

export function importDesktopMediaFiles(value, explicitRelink = null, upstreamOwns = null) {
  const paths = (Array.isArray(value) ? value : (value ? [value] : [])).filter(path => typeof path === 'string' && path);
  return importMediaBatch(paths, explicitRelink, upstreamOwns, true);
}

export function importBrowserMediaFiles(files, explicitRelink = null, upstreamOwns = null) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  return importMediaBatch(list, explicitRelink, upstreamOwns, false);
}

