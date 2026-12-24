// media-player-adapter.js
// NativePreviewRuntime 是 renderer 的單一預覽 owner；HTML5／mpv transport adapters
// 留在模組內部，OS 視窗、guide 與 bounds 不會因 active transport 改變而掉進 no-op。
import { timestampOffset, sourceClockTime, playerClockTime } from '../shared/media-source-clock.cjs';

const NATIVE_PLAYBACK_FIELDS = Object.freeze({
  pause: 'pause', seeking: 'seeking', 'core-idle': 'coreIdle', 'paused-for-cache': 'pausedForCache',
});

function presentationAbortError() {
  const error = new Error('media presentation aborted');
  error.name = 'AbortError';
  return error;
}

// Presentation evidence belongs to the actual element. Reselecting it or
// rebuilding an adapter must not install another set of media listeners.
const pausedFrameObservers = new WeakMap();
function observePausedFrames(video) {
  if (typeof video?.requestVideoFrameCallback !== 'function') return null;
  if (pausedFrameObservers.has(video)) return pausedFrameObservers.get(video);
  const source = () => video.currentSrc || video.src;
  const decoded = () => video.getVideoPlaybackQuality?.()?.totalVideoFrames;
  let frame = null, pending = null, firstCallback = null, loadVersion = 0;
  const listeners = new Set();
  const clear = () => { frame = pending = null; };
  const samePosition = evidence => evidence && video.paused && evidence.url === source()
    && evidence.object === video.srcObject && evidence.currentTime === video.currentTime;
  const current = () => {
    if (!samePosition(frame) || video.seeking || video.readyState < 2) return null;
    const count = decoded();
    if (frame.decoded === count) return frame;
    // Chromium may decode ahead while the first picture is still paused.
    // Verify the actual drawable frame's PTS before renewing an earlier rVFC.
    if (typeof VideoFrame !== 'function') return null;
    let picture;
    try {
      picture = new VideoFrame(video);
      if (picture.timestamp !== Math.round(frame.mediaTime * 1e6)) return null;
      frame.decoded = count;
      return frame;
    } catch {
      return null;
    } finally {
      picture?.close();
    }
  };
  const publish = () => {
    if (!samePosition(pending) || video.seeking || video.readyState < 2) return;
    frame = { ...pending, decoded: decoded() };
    pending = null;
    for (const notify of listeners) notify(frame);
  };
  const record = mediaTime => {
    if (!video.paused || !Number.isFinite(mediaTime)) return;
    pending = { mediaTime, currentTime: video.currentTime, url: source(), object: video.srcObject };
    publish();
  };
  for (const event of ['play', 'seeking']) video.addEventListener?.(event, clear);
  for (const event of ['loadeddata', 'seeked', 'canplay']) video.addEventListener?.(event, publish);
  const resetSource = () => {
    clear();
    loadVersion++;
    if (firstCallback != null) video.cancelVideoFrameCallback?.(firstCallback);
    firstCallback = null;
    for (const notify of listeners) notify(null);
  };
  video.addEventListener?.('emptied', resetSource);
  // Observe the first decoded picture before playback. Reassigning an
  // already paused element to zero may never produce another frame.
  video.addEventListener?.('loadstart', () => {
    resetSource();
    const version = loadVersion, url = source(), object = video.srcObject;
    firstCallback = video.requestVideoFrameCallback((now, metadata) => {
      if (version !== loadVersion) return;
      firstCallback = null;
      if (source() === url && video.srcObject === object) record(metadata?.mediaTime);
    });
  });
  const observer = { clear, record, current,
    awaiting: () => video.paused && (firstCallback != null || samePosition(pending)),
    subscribe(notify) { listeners.add(notify); return () => listeners.delete(notify); },
  };
  pausedFrameObservers.set(video, observer);
  return observer;
}

class Html5Transport {
  constructor(video, clockFor = () => null) {
    this.video = video;
    this.clockFor = clockFor;
    this.frames = observePausedFrames(video);
  }
  clock() { return this.clockFor(this.video?.currentSrc || this.video?.src); }
  sourceTime(value = this.video?.currentTime || 0) { return sourceClockTime(value, this.clock()); }
  cancelPendingSeek() { this.pendingSeek?.cancel(); }
  setRawTime(target, signal, owns, { requestFrame = false } = {}) {
    const video=this.video;
    if(!video) return;
    if(signal?.aborted||(owns&&!owns())) throw presentationAbortError();
    this.cancelPendingSeek();
    // Import positions the paused element at its real source start after
    // metadata is known. Reassigning an identical clock discards its first
    // rVFC and Chromium is not required to repaint that same frame. This is
    // only a clock operation; present() still requires decoded evidence.
    if (!requestFrame && this.frames && video.paused && video.readyState >= 1 &&
        Math.abs(video.currentTime - target) <= 1e-6) return;
    this.frames?.clear();
    let attemptedDuration=video.duration;
    video.currentTime=target;
    // MOV 的首份 duration 可能只含 stream 長度，讀到實際 PTS 後才延長。
    // currentTime setter 已被舊片尾截斷時，在 duration 更新後重送原目標。
    if(!Number.isFinite(video.duration)||video.duration>=target
      ||Math.abs(video.currentTime-target)<1e-6||typeof video.addEventListener!=='function') return;
    const source=video.currentSrc||video.src;
    return new Promise((resolve,reject)=>{
      let settled=false,timer,ownershipTimer;
      const cleanup=()=>{
        clearTimeout(timer);
        clearInterval(ownershipTimer);
        for(const event of ['durationchange','loadeddata','seeked'])video.removeEventListener?.(event,retry);
        for(const event of ['emptied','error'])video.removeEventListener?.(event,cancel);
        signal?.removeEventListener?.('abort',cancel);
        if(this.pendingSeek===pending)this.pendingSeek=null;
      };
      const finish=(error)=>{if(settled)return;settled=true;cleanup();error?reject(error):resolve();};
      const cancel=()=>finish(presentationAbortError());
      const retry=()=>{
        if((video.currentSrc||video.src)!==source||signal?.aborted||(owns&&!owns())){cancel();return;}
        const availableDuration=video.duration;
        // 每次範圍真正擴大就重送：中間片尾也能促使 MOV 解碼後段 metadata。
        // 同一 duration 的連發事件不能反覆打斷 seek，原始目標仍保留到可達。
        if(availableDuration<target&&!(availableDuration>attemptedDuration))return;
        attemptedDuration=availableDuration;
        try{
          video.currentTime=target;
          if(availableDuration>=target||Math.abs(video.currentTime-target)<1e-6)finish();
        }catch(error){finish(error);}
      };
      const pending={cancel};this.pendingSeek=pending;
      for(const event of ['durationchange','loadeddata','seeked'])video.addEventListener(event,retry);
      for(const event of ['emptied','error'])video.addEventListener(event,cancel,{once:true});
      signal?.addEventListener?.('abort',cancel,{once:true});
      timer=setTimeout(()=>finish(new Error('HTML media duration did not reach the requested source time')),10000);
      if(owns)ownershipTimer=setInterval(()=>{if(!owns())cancel();},25);
      retry();
    });
  }
  get type() { return 'html5'; }
  async play() {
    this.frames?.clear();
    const result = this.video?.play?.();
    if (result?.catch) result.catch(() => {});
    return result;
  }
  async pause() { this.video?.pause?.(); }
  async seek(time, {signal,owns}={}) { return this.setRawTime(Math.max(0,playerClockTime(time,this.clock())),signal,owns); }
  async present(time, { signal, owns, tolerance = 1.5 / 30, frameTarget = time, frameStart = null, frameDuration = 0, waitForFrame = false } = {}) {
    if (!this.video) throw new Error('HTML5 video element is unavailable');
    if (signal?.aborted||(owns&&!owns())) throw presentationAbortError();
    const target = Math.max(0, Number(time) || 0);
    const allowedDrift = Math.max(0, Number(tolerance) || 0);
    const knownFrame=frameStart!=null&&Number.isFinite(Number(frameStart))&&frameDuration>0
      &&frameTarget>=Number(frameStart)-1e-9&&frameTarget<Number(frameStart)+frameDuration-1e-9;
    const video = this.video;
    return new Promise((resolve, reject) => {
      let settled = false;
      let frameCallbackId = null;
      let seekedHandler = null;
      let waitForData = null;
      let rawSeek = null;
      let unsubscribe = null;

      const cleanup = () => {
        unsubscribe?.();
        rawSeek?.cancel();
        if (frameCallbackId != null) video.cancelVideoFrameCallback?.(frameCallbackId);
        frameCallbackId = null;
        if (seekedHandler) video.removeEventListener?.('seeked', seekedHandler);
        seekedHandler = null;
        if (waitForData) {
          for (const event of ['loadeddata', 'seeked', 'canplay']) video.removeEventListener?.(event, waitForData);
          waitForData = null;
        }
        signal?.removeEventListener?.('abort', abort);
      };
      const finish = presentedSourceTime => {
        if (settled) return;
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ backend: 'html5', presentedSourceTime,
          ...(knownFrame?{presentedSourceDuration:frameDuration}:{}),
        });
      };
      const abort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(presentationAbortError());
      };
      const accept = (value, decoded = false) => {
        if(owns&&!owns()){abort();return true;}
        if (!Number.isFinite(value)) return false;
        const presented = this.sourceTime(value);
        if (!Number.isFinite(presented) || (knownFrame
          ? Math.abs(presented-Number(frameStart))>2e-6
          : Math.abs(presented-target)>allowedDrift)) return false;
        // A frame callback can precede seeked while readyState is still
        // HAVE_METADATA. Wait for that same decoded picture to be drawable.
        if (decoded && waitForFrame && (video.seeking || video.readyState < 2)) {
          const url = video.currentSrc || video.src, object = video.srcObject, currentTime = video.currentTime;
          waitForData = () => {
            if (signal?.aborted || (owns && !owns()) || (video.currentSrc || video.src) !== url
              || video.srcObject !== object || Math.abs(video.currentTime - currentTime) > 2e-6) { abort(); return; }
            if (video.seeking || video.readyState < 2) return;
            this.frames?.record(value);
            finish(presented);
          };
          for (const event of ['loadeddata', 'seeked', 'canplay']) video.addEventListener?.(event, waitForData);
        } else {
          if (decoded) this.frames?.record(value);
          finish(presented);
        }
        return true;
      };
      const clockTarget = Math.max(0, playerClockTime(target, this.clock()));
      let activeClockTarget = clockTarget;
      let boundaryNudged = false;
      const requestFrame = () => {
        if (settled) return;
        frameCallbackId = video.requestVideoFrameCallback((unusedNow, metadata) => {
          frameCallbackId = null;
          if (accept(metadata?.mediaTime, true)) return;
          // FPS-SYNC: Chromium truncates HTMLMediaElement.currentTime to integer
          // microseconds. When a rational container PTS (e.g. 2749*400/11988 =
          // 91.72505839s) rounds down to frameStart=91.725058s, currentTime lands
          // 0.39us before the frame, presenting the preceding frame once while paused.
          if (!boundaryNudged && knownFrame && video.paused !== false && !settled
            && Math.abs((video.currentTime || 0) - activeClockTarget) <= 2e-6
            && Number.isFinite(metadata?.mediaTime)) {
            const presented = this.sourceTime(metadata.mediaTime);
            const gap = Number(frameStart) - presented;
            if (gap > 2e-6 && gap <= Math.max(frameDuration * 1.5, 1e-3)) {
              boundaryNudged = true;
              activeClockTarget = clockTarget + Math.min(2e-6, frameDuration * 0.25);
              try {
                const pending = this.setRawTime(activeClockTarget, signal, owns, { requestFrame: true });
                rawSeek = this.pendingSeek;
                pending?.catch(error => { if (settled) return; settled = true; cleanup(); reject(error); });
              } catch (error) { cleanup(); reject(error); return; }
            }
          }
          requestFrame();
        });
      };

      // A paused Chromium element need not produce a second frame callback
      // for the same seek. Reuse its actual decoded PTS only while the same
      // source, media clock, and frame counter still describe that picture.
      const samePosition = Math.abs(video.currentTime - clockTarget) <= 2.5e-6;
      const frame = (waitForFrame || samePosition) && this.frames?.current();
      if (frame && accept(frame.mediaTime)) return;
      signal?.addEventListener?.('abort', abort, { once: true });
      // The initial frame observer may receive the only rVFC Chromium will
      // deliver at this position. Accept its decoded PTS when its pixels are
      // drawable, even if this request's own callback was registered later.
      if (samePosition && this.frames?.awaiting()) {
        const url = video.currentSrc || video.src, object = video.srcObject;
        unsubscribe = this.frames.subscribe(evidence => {
          if (!evidence || evidence.url !== url || evidence.object !== object ||
              Math.abs(evidence.currentTime - activeClockTarget) > 2.5e-6) { abort(); return; }
          if (!settled) accept(evidence.mediaTime);
        });
        try { requestFrame(); } catch (error) { cleanup(); reject(error); }
        return;
      }
      // FPS-SYNC: seeked confirms a new source position, not a composited frame.
      // Chromium's frame callback is the presentation evidence when available.
      if (typeof video.requestVideoFrameCallback !== 'function' && typeof video.addEventListener === 'function') {
        seekedHandler = () => { accept(video.currentTime); };
        video.addEventListener('seeked', seekedHandler);
      }
      try {
        const pending=this.setRawTime(clockTarget,signal,owns,{ requestFrame:true });
        rawSeek=this.pendingSeek;
        pending?.catch(error=>{if(settled)return;settled=true;cleanup();reject(error);});
      } catch (error) { cleanup(); reject(error); return; }
      if (typeof video.requestVideoFrameCallback === 'function') {
        try { requestFrame(); } catch (error) { cleanup(); reject(error); }
      } else if (!seekedHandler) {
        queueMicrotask(() => accept(video.currentTime));
      }
    });
  }
  async rate(value) {
    if (!this.video) return;
    this.video.playbackRate = value;
    if ('preservesPitch' in this.video) this.video.preservesPitch = value >= 0.25 && value <= 4;
  }
  supportsNativeReverse() { return false; }
  async direction() { return false; }
  async mute(value) { if (this.video) this.video.muted = !!value; }
}

class MpvTransport {
  constructor(mpv) { this.mpv = mpv; }
  get type() { return 'mpv'; }
  async play(options) { return this.mpv?.play?.(options); }
  async pause(options) { return this.mpv?.pause?.(options); }
  async seek(time, options) { return this.mpv?.seek?.(time, options); }
  async present(time, options = {}) {
    if (typeof this.mpv?.present !== 'function') throw new Error('mpv presentation acknowledgement is unavailable');
    const { signal, ...bridgeOptions } = options;
    if (signal?.aborted) throw presentationAbortError();
    const pending = Promise.resolve(this.mpv.present(time, bridgeOptions));
    if (!signal?.addEventListener) return pending;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal.removeEventListener?.('abort', abort);
      const abort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        Promise.resolve(this.mpv?.cancelPresent?.()).catch(() => {});
        reject(presentationAbortError());
      };
      signal.addEventListener('abort', abort, { once: true });
      pending.then(result => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      }, error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });
    });
  }
  async rate(value) { return this.mpv?.rate?.(value); }
  supportsNativeReverse() { return typeof this.mpv?.direction === 'function'; }
  async direction(value) {
    if (!this.supportsNativeReverse()) return false;
    return this.mpv.direction(value === 'backward' ? 'backward' : 'forward');
  }
  async mute(value) { return this.mpv?.mute?.(value); }
}

export function createNativePreviewRuntime({
  video,
  mpv,
  windowTarget = typeof window !== 'undefined' ? window : null,
  ResizeObserverCtor = typeof ResizeObserver !== 'undefined' ? ResizeObserver : null,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let bridge = mpv || null;
  let mode = 'html5';
  const sourceClocks = new Map();
  const elementTransports = new WeakMap();
  const clockFor = url => sourceClocks.get(url) || null;
  const html5For = element => {
    if(!element) return new Html5Transport(element,clockFor);
    let transport=elementTransports.get(element);
    if(!transport){transport=new Html5Transport(element,clockFor);elementTransports.set(element,transport);}
    return transport;
  };
  let activeTransport = html5For(video);
  let nativeVisible = true;
  let subtitleGuideActive = false;
  let imageGuideActive = false;
  let boundsObserver = null;
  let boundsListener = null;
  let boundsTimer = null;
  let lastBounds = null;
  let readLaunchBounds = null;
  let generation = 0;
  let nativeSourceRequest = 0;
  let nativeSourceSession = null;
  let nativePlayback = null;
  let nativeSourcePath = null;
  let nativePlaybackSequence = 0, nativePlaybackIntent = null;
  let nativeSourcePending = false;
  let nativeMixRevision = 0, nativeMixKey = null, nativeMixWork = null;
  let pendingSourceOverflow = false;
  const pendingSourceEvents = new Map();
  const MAX_PENDING_SOURCE_SESSIONS = 128;
  let nativeEventListener = null, attachedEventBridge = null, deferredDuration = null, durationDeliveryScheduled = false;
  let deferredSourceProperties = {}, sourcePropertiesDeliveryScheduled = false;
  let deferredEndFile = null, endFileDeliveryScheduled = false;
  let nativeDisconnectDelivery = null;
  const revokeNativeSource = () => {
    nativeMixRevision += 1;
    nativeMixKey = null;
    nativeMixWork = null;
    nativeSourceRequest += 1;
    nativeSourceSession = null;
    nativePlayback = null;
    nativeSourcePath = null;
    nativePlaybackIntent = null;
    nativeSourcePending = false;
    pendingSourceOverflow = false;
    pendingSourceEvents.clear();
    deferredDuration = null;
    deferredSourceProperties = {};
    deferredEndFile = null;
  };
  function deliverDeferredEndFile() {
    if (endFileDeliveryScheduled || !deferredEndFile || !nativeEventListener) return;
    endFileDeliveryScheduled = true;
    setTimeout(() => {
      endFileDeliveryScheduled = false;
      const event = deferredEndFile;
      if (!event || !nativeEventListener || mode !== 'mpv' || event.sourceSessionId !== nativeSourceSession) return;
      deferredEndFile = null;
      nativeEventListener(event);
    }, 0);
  }
  function deliverDeferredDuration() {
    if (durationDeliveryScheduled || !deferredDuration || !nativeEventListener) return;
    durationDeliveryScheduled = true;
    // The caller must first finish applying the accepted loadfile's path and
    // clip. A newer source or disconnect revokes this delayed delivery.
    setTimeout(() => {
      durationDeliveryScheduled = false;
      const event = deferredDuration;
      if (!event || !nativeEventListener || mode !== 'mpv' || event.sourceSessionId !== nativeSourceSession) return;
      deferredDuration = null;
      nativeEventListener(event);
    }, 0);
  }
  function deliverDeferredSourceProperties() {
    if(sourcePropertiesDeliveryScheduled||!nativeEventListener||!Object.keys(deferredSourceProperties).length) return;
    sourcePropertiesDeliveryScheduled=true;
    setTimeout(()=>{
      sourcePropertiesDeliveryScheduled=false;
      if(!nativeEventListener||mode!=='mpv') return;
      const pending=deferredSourceProperties;deferredSourceProperties={};
      for(const event of Object.values(pending)){
        if(event.sourceSessionId===nativeSourceSession
          &&(event.name!=='pause'||(event.playbackIntentId??null)===nativePlaybackIntent)) {
          updateNativePlaybackState(event);
          nativeEventListener(event);
        }
      }
    },0);
  }

  function updateNativePlaybackState(event) {
    if (nativePlayback && event.sourceSessionId === nativeSourceSession
      && (event.name !== 'pause' || (event.playbackIntentId ?? null) === nativePlaybackIntent)
      && Object.hasOwn(NATIVE_PLAYBACK_FIELDS,event.name) && typeof event.data === 'boolean') {
      nativePlayback[NATIVE_PLAYBACK_FIELDS[event.name]] = event.data;
    }
  }

  function attachNativeEvents() {
    const source = bridge;
    if (!source?.onEvent || source === attachedEventBridge) return;
    attachedEventBridge = source;
    source.onEvent(event => {
      if (bridge !== source) return;
      const duration = event?.event === 'property-change' && event.name === 'duration';
      const playbackProperty = event?.event === 'property-change' && Object.hasOwn(NATIVE_PLAYBACK_FIELDS,event.name);
      if (playbackProperty && typeof event.data !== 'boolean') return;
      const sourceProperty = event?.event === 'property-change' && (event.name === 'time-pos' || playbackProperty);
      const disconnected = event?.event === 'disconnected';
      const endFile = event?.event === 'end-file';
      if (!duration && !sourceProperty && !disconnected && !endFile) { nativeEventListener?.(event); return; }
      const id = event?.sourceSessionId;
      if (typeof id !== 'string' || !id) return;
      if(sourceProperty&&event.name==='pause'&&(event.playbackIntentId??null)!==nativePlaybackIntent) return;
      if (id === nativeSourceSession) {
        if (disconnected) {
          const listener = nativeEventListener;
          revokeNativeSource();
          const delivery = { event, request: nativeSourceRequest };
          nativeDisconnectDelivery = delivery;
          try { listener?.(event); } finally { if (nativeDisconnectDelivery === delivery) nativeDisconnectDelivery = null; }
        } else if (sourceProperty) {
          updateNativePlaybackState(event);
          if(deferredSourceProperties[event.name]||!nativeEventListener){
            deferredSourceProperties[event.name]=event;deliverDeferredSourceProperties();
          }else nativeEventListener(event);
        } else if (endFile) {
          if (deferredEndFile || !nativeEventListener) { deferredEndFile = event; deliverDeferredEndFile(); }
          else nativeEventListener(event);
        } else if (deferredDuration || !nativeEventListener) {
          deferredDuration = event;
          deliverDeferredDuration();
        } else nativeEventListener(event);
        return;
      }
      if (!nativeSourcePending) return;
      let entry = pendingSourceEvents.get(id);
      if (!entry) {
        if (pendingSourceEvents.size >= MAX_PENDING_SOURCE_SESSIONS) { pendingSourceOverflow = true; return; }
        entry = { disconnected: false, duration: null, endFile: null, properties: {} };
        pendingSourceEvents.set(id, entry);
      }
      if (disconnected) entry.disconnected = true;
      else if (endFile) entry.endFile = event;
      else if (sourceProperty) entry.properties[event.name]=event;
      else entry.duration = event;
    });
  }
  function acceptNativeSource(result, request, path) {
    if (request !== nativeSourceRequest) return false;
    nativeSourcePending = false;
    const id = result?.sourceSessionId;
    const entry = typeof id === 'string' && id ? pendingSourceEvents.get(id) : null;
    const unsafe = pendingSourceOverflow || !!entry?.disconnected;
    pendingSourceEvents.clear();
    pendingSourceOverflow = false;
    if (unsafe) return false;
    nativeSourceSession = result?.ok !== false && typeof id === 'string' && id ? id : null;
    nativePlayback = nativeSourceSession ? { sourceSessionId:nativeSourceSession,
      pause:null, seeking:null, coreIdle:null, pausedForCache:null } : null;
    nativeSourcePath = nativeSourceSession && typeof path === 'string' ? path : null;
    if (nativeSourceSession && entry?.duration) {
      deferredDuration = entry.duration;
      deliverDeferredDuration();
    }
    if(nativeSourceSession && entry?.properties){
      for (const event of Object.values(entry.properties)) updateNativePlaybackState(event);
      deferredSourceProperties=entry.properties;deliverDeferredSourceProperties();
    }
    if (nativeSourceSession && entry?.endFile) {
      deferredEndFile = entry.endFile;
      deliverDeferredEndFile();
    }
    return true;
  }
  // Native resources exist while launch is pending, before mpv becomes the active transport.
  let nativeRequested = false;

  const sameBounds = (left, right) => !!(left && right
    && left.x === right.x && left.y === right.y && left.w === right.w && left.h === right.h);

  function stopBoundsFeeder() {
    boundsObserver?.disconnect?.();
    boundsObserver = null;
    if (boundsListener) windowTarget?.removeEventListener?.('resize', boundsListener);
    boundsListener = null;
    if (boundsTimer != null) clearIntervalFn(boundsTimer);
    boundsTimer = null;
    lastBounds = null;
  }

  function startBoundsFeeder({ readBounds, boundsElement } = {}) {
    stopBoundsFeeder();
    if (typeof readBounds !== 'function' || !bridge?.setBounds) return;
    const send = () => {
      if (mode !== 'mpv') return;
      const next = readBounds();
      if (!next || sameBounds(lastBounds, next)) return;
      lastBounds = { ...next };
      Promise.resolve(bridge.setBounds(next)).catch(() => {});
    };
    boundsListener = send;
    if (ResizeObserverCtor && boundsElement) {
      try {
        boundsObserver = new ResizeObserverCtor(send);
        boundsObserver.observe(boundsElement);
      } catch (error) { boundsObserver = null; }
    }
    windowTarget?.addEventListener?.('resize', send);
    boundsTimer = setIntervalFn(send, 2000);
    send();
  }

  async function clearGuides() {
    subtitleGuideActive = false;
    imageGuideActive = false;
    await Promise.all([
      Promise.resolve(bridge?.setGuide?.(null)).catch(() => {}),
      Promise.resolve(bridge?.setImageGuide?.(null)).catch(() => {}),
    ]);
  }

  function selectHtml5(nextVideo = video) {
    activeTransport.cancelPendingSeek?.();
    generation += 1;
    revokeNativeSource();
    mode = 'html5';
    activeTransport = html5For(nextVideo);
    activeTransport.cancelPendingSeek();
    nativeVisible = false;
    readLaunchBounds = null;
    stopBoundsFeeder();
    subtitleGuideActive = false;
    imageGuideActive = false;
  }

  async function shutdownNative() {
    const token = generation;
    await clearGuides();
    // A newer launch now owns the shared host. Old cleanup must never quit it.
    if (token !== generation) return false;
    nativeRequested = false;
    return bridge?.quit ? bridge.quit() : false;
  }

  const runtime = {
    get type() { return activeTransport.type; },
    get isAvailable() { return mode === 'html5' || !!bridge; },
    get mode() { return mode; },
    registerSourceClock(url, clock) {
      // 此 URL 時鐘供 HTML、WebCodecs 與原生音訊 element 使用；mpv
      // 另由 main 注入容器相對時鐘。舊 descriptor 仍保留既有偏移語意。
      const presentationOffset = clock?.presentationTimestampOffset;
      if (url) sourceClocks.set(url, Object.freeze({ timestampOffset:
        Number.isFinite(presentationOffset) ? presentationOffset : timestampOffset(clock) }));
    },
    sourceClock: clockFor,
    seekElement(element, sourceTime, {signal,owns}={}) {
      if(!element)return;
      const transport=html5For(element);
      return transport.setRawTime(Math.max(0,playerClockTime(sourceTime,transport.clock())),signal,owns);
    },
    presentElement(element, sourceTime, options) { return html5For(element).present(sourceTime,options); },
    cancelElementSeek(element) { elementTransports.get(element)?.cancelPendingSeek(); },
    sourceTime(value = video?.currentTime || 0, url = video?.currentSrc || video?.src) {
      return sourceClockTime(value, clockFor(url));
    },
    playerTime(value, url = video?.currentSrc || video?.src) {
      return playerClockTime(value, clockFor(url));
    },
    sourceDuration(value = video?.duration, url = video?.currentSrc || video?.src) {
      return Math.max(0, sourceClockTime(value, clockFor(url))) || 0;
    },

    async enterMpv({ src, bounds, audio, projectCanvas, readBounds, boundsElement } = {}) {
      activeTransport.cancelPendingSeek?.();
      const token = ++generation;
      revokeNativeSource();
      const sourceRequest = nativeSourceRequest;
      if (!bridge?.launch) throw new Error('mpv preview bridge is unavailable');
      attachNativeEvents();
      nativeSourcePending = true;
      nativeRequested = true;
      let result;
      try {
        result = await bridge.launch({ src, bounds, audio, ...(projectCanvas!==undefined?{projectCanvas}:{}) });
      } catch (error) {
        if (token === generation) {
          selectHtml5(video);
          await Promise.resolve(shutdownNative()).catch(() => {});
        }
        throw error;
      }
      if (token !== generation) {
        // The operation which superseded this launch owns shutdown/replacement.
        return null;
      }
      if (sourceRequest !== nativeSourceRequest) return null;
      if (!acceptNativeSource(result, sourceRequest, src)) {
        selectHtml5(video);
        await Promise.resolve(shutdownNative()).catch(() => {});
        return null;
      }
      mode = 'mpv';
      activeTransport = new MpvTransport(bridge);
      nativeVisible = true;
      readLaunchBounds = () => readBounds?.() || lastBounds || bounds;
      startBoundsFeeder({ readBounds, boundsElement });
      return result;
    },

    async enterHtml5(nextVideo = video) {
      const nativeWasActive = nativeRequested;
      selectHtml5(nextVideo);
      if (nativeWasActive) await Promise.resolve(shutdownNative()).catch(() => {});
    },

    setMpvBridge(nextBridge) {
      const next = nextBridge || null;
      if (bridge !== next) { revokeNativeSource(); readLaunchBounds = null; }
      bridge = next;
      attachNativeEvents();
    },
    selectHtml5,
    shutdownNative,
    startBoundsFeeder,
    stopBoundsFeeder,
    async setNativeVisible(visible) {
      nativeVisible = !!visible;
      return bridge?.show ? bridge.show(nativeVisible) : false;
    },
    async setNativeViewport(viewport) {
      nativeVisible = !!viewport.visible;
      if (bridge?.setViewport) return bridge.setViewport(viewport);
      // Older desktop bridges still need to yield to interactive HTML panels.
      return bridge?.show ? bridge.show(nativeVisible && !viewport.occluders?.length) : false;
    },
    async setSubtitleGuide(guide) {
      subtitleGuideActive = !!guide;
      return bridge?.setGuide ? bridge.setGuide(guide || null) : false;
    },
    async setImageGuide(guide) {
      imageGuideActive = !!(guide && (guide.html || typeof guide === 'string'));
      return bridge?.setImageGuide ? bridge.setImageGuide(guide || null) : false;
    },
    async clearGuides() { return clearGuides(); },
    async play({waitForReady=false}={}) {
      if(mode!=='mpv') return activeTransport.play();
      const intent=`${nativeSourceRequest}:${++nativePlaybackSequence}`;
      const session=nativeSourceSession;
      nativePlaybackIntent=intent;
      const result=await activeTransport.play({intentId:intent,...(waitForReady?{waitForReady:true}:{})});
      if(waitForReady&&result?.ready===true&&nativePlayback&&nativeSourceSession===session&&nativePlaybackIntent===intent){
        nativePlayback.pause=false;
        nativePlayback.seeking=false;
        nativePlayback.coreIdle=false;
      }
      return result;
    },
    async pause() {
      if(mode!=='mpv') return activeTransport.pause();
      nativePlaybackIntent=`${nativeSourceRequest}:${++nativePlaybackSequence}`;
      return activeTransport.pause({intentId:nativePlaybackIntent});
    },
    async seek(time, options) { return activeTransport.seek(time, options); },
    async present(time, options) { return activeTransport.present(time, options); },
    async rate(value) { return activeTransport.rate(value); },
    supportsNativeReverse() { return mode === 'mpv' && activeTransport.supportsNativeReverse(); },
    async direction(value) {
      if (!runtime.supportsNativeReverse()) return false;
      return activeTransport.direction(value);
    },
    async mute(value) {
      // A carrier handoff/reverse mute revokes any pending mix's unmute ACK.
      nativeMixRevision += 1;
      nativeMixKey = null;
      return activeTransport.mute(value);
    },
    syncAudioMix(channels, muted) {
      if (mode !== 'mpv' || !bridge?.audioMix) return runtime.mute(muted);
      if (!nativeSourceSession) return Promise.resolve(false);
      const sourceSessionId = nativeSourceSession, currentBridge = bridge, transport = activeTransport;
      const key = JSON.stringify({ sourceSessionId, channels, muted });
      if (key === nativeMixKey) return nativeMixWork;
      const revision = ++nativeMixRevision;
      nativeMixKey = key;
      const owns = () => revision === nativeMixRevision && mode === 'mpv'
        && currentBridge === bridge && sourceSessionId === nativeSourceSession;
      nativeMixWork = (async () => {
        try {
          // Send a requested mute immediately; only unmute after the actual
          // per-channel graph is accepted, while this same request still owns it.
          const silenced = muted ? transport.mute(true) : Promise.resolve();
          const [applied] = await Promise.all([
            currentBridge.audioMix({ sourceSessionId, channels }), silenced,
          ]);
          if (!owns()) return false;
          if (applied === false) throw new Error('原生音訊配線未套用');
          if (!muted) await transport.mute(false);
          return owns();
        } catch (error) {
          if (!owns()) return false;
          nativeMixKey = null;
          await transport.mute(true).catch(() => {});
          if (owns()) throw error;
          return false;
        }
      })();
      return nativeMixWork;
    },
    brightness(value) {
      if (!bridge?.brightness) return false;
      try { return bridge.brightness(value); } catch (error) { return false; }
    },
    async loadfile(filePath) {
      if (mode !== 'mpv' || !bridge?.loadfile) return false;
      revokeNativeSource();
      const sourceRequest = nativeSourceRequest, currentBridge = bridge;
      const owns = () => mode === 'mpv' && bridge === currentBridge && sourceRequest === nativeSourceRequest;
      nativeSourcePending = true;
      let result;
      try {
        result = await currentBridge.loadfile(filePath);
        // A dead child cannot accept loadfile. Recreate it only for the latest
        // request and let the host probe this source's own audio and canvas.
        if (owns() && readLaunchBounds && result?.error?.code === 'MPV_DISCONNECTED') {
          result = await currentBridge.launch({ src:filePath, bounds:readLaunchBounds() });
        }
      } catch (error) {
        if (sourceRequest === nativeSourceRequest) revokeNativeSource();
        throw error;
      }
      if (!owns() || !acceptNativeSource(result, sourceRequest, filePath)) return { ok: false, duration: 0 };
      return result;
    },
    ownsNativeSourceSession(id) { return mode === 'mpv' && !!nativeSourceSession && id === nativeSourceSession; },
    nativePlaybackState() { return mode === 'mpv' && nativePlayback ? { ...nativePlayback } : null; },
    ownsNativeSourcePath(path) {
      return mode === 'mpv' && !!bridge && !!nativeSourceSession && typeof path === 'string' && nativeSourcePath === path;
    },
    captureNativeDisconnect(event) {
      const delivery = nativeDisconnectDelivery;
      if (!delivery || delivery.event !== event) return () => false;
      return () => nativeDisconnectDelivery === delivery && nativeSourceRequest === delivery.request && mode === 'mpv';
    },
    async subSet(assText, clock) {
      if (mode !== 'mpv' || !bridge?.subSet || !nativeSourceSession) return false;
      const sourceSessionId = nativeSourceSession;
      const applied = await bridge.subSet(assText, sourceSessionId, ...(clock ? [clock] : []));
      return applied === true && runtime.ownsNativeSourceSession(sourceSessionId);
    },
    async subVisible(visible) {
      if (mode !== 'mpv' || !bridge?.subVisible) return false;
      return bridge.subVisible(!!visible);
    },
    async screenshot(filePath) {
      if (mode !== 'mpv' || !bridge?.screenshot) return false;
      return bridge.screenshot(filePath);
    },
    async captureOcrFrame() {
      if (mode !== 'mpv' || !bridge?.captureOcrFrame) throw new Error('原生播放器無法擷取畫格');
      return bridge.captureOcrFrame();
    },
    async setTimecodeWatermark(payload) {
      if (!bridge?.setTimecodeWatermark) return false;
      return bridge.setTimecodeWatermark(payload || null);
    },
    async detect() { return bridge?.detect ? bridge.detect() : null; },
    onEvent(callback) {
      nativeEventListener = callback;
      attachNativeEvents();
      deliverDeferredDuration();
      deliverDeferredSourceProperties();
      deliverDeferredEndFile();
    },
    async quit() {
      selectHtml5(video);
      return shutdownNative();
    },
    async launch(options) {
      return runtime.enterMpv(options);
    },
    async setBounds(bounds) {
      if (!bridge?.setBounds) return false;
      return bridge.setBounds(bounds);
    },
    async setProjectCanvas(canvas) {
      // Browser builds have no native presenter; the HTML/compositor reads State.
      if (!bridge?.setProjectCanvas) return true;
      return bridge.setProjectCanvas(canvas);
    },
    async setGuide(guide) { return runtime.setSubtitleGuide(guide); },
    async show(visible) { return runtime.setNativeVisible(visible); },
    snapshot() {
      return {
        mode,
        activeTransport: activeTransport.type,
        nativeVisible,
        subtitleGuideActive,
        imageGuideActive,
        boundsFeeding: !!(boundsObserver || boundsListener || boundsTimer != null),
      };
    },
  };

  attachNativeEvents();
  return runtime;
}

let activeRuntime = null;

function _defaultVideo() {
  return typeof document !== 'undefined' ? document.getElementById('video') : null;
}

export function getPlayerAdapter() {
  if (!activeRuntime) {
    const desk = typeof window !== 'undefined' ? window.subtool : null;
    activeRuntime = createNativePreviewRuntime({ video: _defaultVideo(), mpv: desk?.mpv });
  }
  return activeRuntime;
}

export const getNativePreviewRuntime = getPlayerAdapter;

export function resetPlayerAdapter(desk = null, video = _defaultVideo()) {
  activeRuntime?.stopBoundsFeeder?.();
  activeRuntime = createNativePreviewRuntime({ video, mpv: desk?.mpv });
  return activeRuntime;
}

export function activateHtml5Transport(video = _defaultVideo()) {
  return getPlayerAdapter().enterHtml5(video);
}

export function activateMpvTransport(desk) {
  const runtime = getPlayerAdapter();
  runtime.setMpvBridge(desk?.mpv);
  return runtime;
}

export function bindPlayerFullscreen({
  element,
  documentTarget = typeof document !== 'undefined' ? document : null,
  onChange = () => {},
  onError = error => console.warn('[player] 無法切換全螢幕：', error),
} = {}) {
  if (!element?.addEventListener || !documentTarget?.addEventListener) {
    throw new TypeError('播放器全螢幕需要有效的 element 與 document');
  }

  let transition = Promise.resolve();
  const isActive = () => documentTarget.fullscreenElement === element;

  function toggle() {
    const operation = async () => {
      if (documentTarget.fullscreenElement) {
        if (typeof documentTarget.exitFullscreen !== 'function') return false;
        await documentTarget.exitFullscreen();
        return false;
      }
      if (typeof element.requestFullscreen !== 'function') return false;
      await element.requestFullscreen();
      return true;
    };
    const result = transition.then(operation, operation);
    transition = result.then(() => undefined, () => undefined);
    return result;
  }

  function handleDoubleClick(event) {
    if (event.button !== 0) return;
    event.preventDefault();
    void toggle().catch(onError);
  }

  function handleFullscreenChange() {
    onChange(isActive());
  }

  element.addEventListener('dblclick', handleDoubleClick);
  documentTarget.addEventListener('fullscreenchange', handleFullscreenChange);

  return {
    isActive,
    toggle,
    dispose() {
      element.removeEventListener('dblclick', handleDoubleClick);
      documentTarget.removeEventListener('fullscreenchange', handleFullscreenChange);
    },
  };
}
