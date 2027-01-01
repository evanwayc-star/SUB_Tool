/* ==============================================================================
   SUB Tool — Timeline Interaction Engine ("src/timeline-interaction-engine.js")
   ==============================================================================
   深層時間軸手勢互動、佈局與導航引擎 (Timeline Interaction Engine)。
   提供預覽視窗拖曳狀態機、時間軸軌道佈局幾何計算與座標換算：
   1. 預覽拖曳手勢工廠 (createPreviewDrag)
   2. 時間軸軌道高度與垂直幾何計算 (RULER_H / ROW_H / VROW_H / AROW_H / trackH / tracksHeight / yToTrack / vtracksHeight / atracksHeight / tracksTop)
   ============================================================================== */

import { clamp } from './util.js';
import { secToEncore } from './time.js';
import { State, cueSuffix, saveConfig } from './state.js';
import { emit } from './events.js';
import { setStatus } from './ui.js';
import { Seq } from './sequence.js';
import { Media } from './media.js';
import { anchorPct, effStyle } from './substyle.js';
import { snapSubtitlePreviewPosition } from './preview-guides.js';
import { beginGeometryEdit } from './timeline-edit-transaction.js';
import { getActiveTimelineSceneCutTimes } from './scene-cuts.js';

export const RULER_H = 36;
export const ROW_H = 64;
export const VROW_H = 44;
export const AROW_H = 48;
export const AUDIO_HEAD_H = 0;
export const AUDIO_MAX_VIEW_H = 216;
export const AUDIO_MIN_SUB_H = 72;
export const AUDIO_SUB_DIVIDER_H = 6;

export function trackH(tracks, tk) {
  return tracks[tk]?.height || ROW_H;
}

export function tracksHeight(tracks, trackCount) {
  let h = 0;
  for (let i = 0; i < trackCount; i++) h += trackH(tracks, i);
  return h;
}

export function yToTrack(tracks, trackCount, y) {
  let c = 0;
  for (let i = 0; i < trackCount; i++) {
    c += trackH(tracks, i);
    if (y < c) return i;
  }
  return Math.max(0, trackCount - 1);
}

export function vtrackCount(videoTracks) {
  return Math.max(1, videoTracks.length);
}

export function vtrackH(videoTracks, v) {
  return videoTracks[v]?.height || VROW_H;
}

export function vtracksHeight(videoTracks, hasSeq, collapsed) {
  if (!hasSeq || collapsed) return 0;
  let h = 0;
  const N = vtrackCount(videoTracks);
  for (let v = 0; v < N; v++) h += vtrackH(videoTracks, v);
  return h;
}

export function vtrackTop(videoTracks, v) {
  const N = vtrackCount(videoTracks);
  let top = 0;
  for (let disp = 0; disp < N; disp++) {
    const vv = N - 1 - disp;
    if (vv === v) return top;
    top += vtrackH(videoTracks, vv);
  }
  return 0;
}

export function sourceAudioRowH(row) {
  const h = Number(row?.height);
  return Number.isFinite(h) ? clamp(h, 32, 160) : AROW_H;
}

export function audioRowsHeight(layout) {
  return layout.reduce((sum, row) => sum + row.h, 0);
}

export function audioViewportH(layout, layerH, vHeight, { subContentH = null, trackFilter = 'all', customAudioH = null } = {}) {
  const full = audioRowsHeight(layout);
  if (trackFilter === 'sub') return 0;
  if (trackFilter === 'audio') {
    if (layerH > 0) return Math.max(0, layerH - RULER_H - AUDIO_HEAD_H);
    return full;
  }
  if (!full) return 0;
  if (!layerH || layerH <= 0) return Math.min(full, AUDIO_MAX_VIEW_H);
  const avail = Math.max(0, layerH - RULER_H - vHeight - AUDIO_HEAD_H - AUDIO_SUB_DIVIDER_H);
  const minSubReserve = Number.isFinite(subContentH) && subContentH === 0 ? 0 : 32;
  if (Number.isFinite(customAudioH)) {
    return Math.min(full, clamp(Math.round(customAudioH), 36, Math.max(36, avail - minSubReserve)));
  }
  const reservedSub = Number.isFinite(subContentH) && subContentH >= 0
    ? (subContentH <= AUDIO_MIN_SUB_H
      ? Math.max(minSubReserve, subContentH)
      : Math.min(subContentH, Math.max(AUDIO_MIN_SUB_H, Math.round(avail * 0.34))))
    : AUDIO_MIN_SUB_H;
  const room = Math.max(36, avail - reservedSub);
  return Math.min(full, room);
}

export function atracksHeight(layout, layerH, vHeight, options = {}) {
  if (options?.trackFilter === 'sub') return 0;
  if (options?.trackFilter === 'audio') {
    return AUDIO_HEAD_H + audioViewportH(layout, layerH, vHeight, options);
  }
  return layout.length ? AUDIO_HEAD_H + audioViewportH(layout, layerH, vHeight, options) : 0;
}

export function audioSubDividerHeight(aHeight, trackFilter = 'all') {
  return trackFilter === 'all' && aHeight > 0 ? AUDIO_SUB_DIVIDER_H : 0;
}

export function tracksTop(vHeight, aHeight, dividerH = 0) {
  return RULER_H + vHeight + aHeight + dividerH;
}

const DEFAULT_DEPS = {
  getStageRect: () => null,
  selectImageClip: (clip, opts) => {},
  renderImageOverlays: () => {},
  renderVideoSub: () => {},
  drawTimeline: () => {},
  recordHistory: (msg) => {},
  beginPreview: () => Object.assign(()=>{}, {isCurrent:()=>true}),
  imageBoxOf: (clip, rect) => null,
  getPresetEdit: () => null,
  refreshMpvSubs: (force, throttle) => {},
  setSubtitleHover: (el) => {},
  renderTrackStyle: () => {},
  refreshStyleSummaries: () => {},
  onSubDragEndCleanup: (pointerId, d) => {}
};

export function createPreviewDrag(deps = {}) {
  const ctx = { ...DEFAULT_DEPS, ...deps };
  let _imgDrag = null;
  let _subDrag = null;

  function startImageDrag({ id, corner=null, x, y, pointerId=null, captureTarget=null }) {
    const clip = Seq.byId(id);
    const rect = ctx.getStageRect();
    if(_imgDrag || !clip || !Seq.isStill(clip) || !rect?.w || !rect?.h) return false;
    const edit=beginGeometryEdit({target:clip,
      beginPreview:(targets,owns)=>ctx.beginPreview(targets,owns,cancelImageDrag),recordHistory:ctx.recordHistory});
    if(!edit) return false;
    _imgDrag = {
      clip, rect, x0:x, y0:y, pointerId, captureTarget,
      origPosX: clip.posX ?? 0.5, origPosY: clip.posY ?? 0.5, origScale: clip.scale ?? 1,
      edit,
      origBox: ctx.imageBoxOf(clip, rect),
      corner
    };
    ctx.selectImageClip(clip, { redrawTimeline:false });
    const layer = typeof document !== 'undefined' ? document.getElementById('imageLayer') : null;
    layer?.classList.add('dragging');
    if(captureTarget && pointerId != null){ try{ captureTarget.setPointerCapture(pointerId); }catch(_){} }
    ctx.renderImageOverlays();
    return true;
  }

  function moveImageDrag(x, y, shiftKey = false) {
    const d = _imgDrag; if(!d) return;
    if(!d.edit.isCurrent()){ cancelImageDrag(); return; }
    if(d.corner){
      const sx = (d.corner === 'nw' || d.corner === 'sw') ? -1 : 1;
      const sy = (d.corner === 'nw' || d.corner === 'ne') ? -1 : 1;
      const bw = d.origBox?.w > 1 ? d.origBox.w : d.rect.w;
      const bh = d.origBox?.h > 1 ? d.origBox.h : d.rect.h;
      const dx = (x - d.x0) * sx * 2 / bw;
      const dy = (y - d.y0) * sy * 2 / bh;
      const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
      d.edit.preview({scale:clamp(d.origScale * (1 + delta), 0.02, 8)});
    } else {
      let dx = x - d.x0;
      let dy = y - d.y0;
      if (shiftKey) {
        if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      d.edit.preview({
        posX:clamp(d.origPosX + dx / d.rect.w, 0, 1),
        posY:clamp(d.origPosY + dy / d.rect.h, 0, 1),
      });
    }
    ctx.renderImageOverlays();
    ctx.renderVideoSub();
  }

  function completeImageDrag(pointerId, cancelled) {
    const d = _imgDrag; if(!d) return;
    if(d.pointerId != null && pointerId != null && pointerId !== d.pointerId) return;
    if(!cancelled && d.pointerId != null && pointerId == null) return;
    cancelled=cancelled || !d.edit.isCurrent();
    if(cancelled) d.edit.cancel();
    else d.edit.commit(d.corner ? '調整圖片大小' : '移動圖片位置');
    _imgDrag = null;
    const layer = typeof document !== 'undefined' ? document.getElementById('imageLayer') : null;
    layer?.classList.remove('dragging');
    if(d.captureTarget && d.pointerId != null){
      try{ d.captureTarget.releasePointerCapture(d.pointerId); }catch(_){}
    }
    ctx.renderImageOverlays();
    ctx.drawTimeline();
    if(cancelled) ctx.renderVideoSub();
  }

  function finishImageDrag(pointerId=null) { completeImageDrag(pointerId, false); }
  function cancelImageDrag(pointerId=null) { completeImageDrag(pointerId, true); }

  function bindImageDomEvents(imageLayer) {
    if (typeof document === 'undefined' || !imageLayer) return;
    function startDomImageDrag(e, pointerId=null) {
      if(e.button !== 0) return false;
      const wrap = e.target.closest?.('.img-wrap') || document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.img-wrap');
      if(!wrap || !imageLayer?.contains(wrap)) return false;
      const handle = e.target.closest?.('.resize-handle') || document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.resize-handle');
      const corner = handle?.dataset?.corner || null;
      if(startImageDrag({ id:wrap.dataset.id, corner, x:e.clientX, y:e.clientY, pointerId, captureTarget:imageLayer })){
        e.preventDefault();
        e.stopPropagation();
        return true;
      }
      return false;
    }

    imageLayer?.addEventListener('pointerdown', e => startDomImageDrag(e, e.pointerId));
    document.addEventListener('pointermove', e => {
      if(!_imgDrag || (_imgDrag.pointerId != null && e.pointerId !== _imgDrag.pointerId)) return;
      moveImageDrag(e.clientX, e.clientY, e.shiftKey);
      e.preventDefault();
    });
    // mousedown fallback has no pointer identity; only mouseup/blur may finish it.
    document.addEventListener('pointerup', e => {
      if(_imgDrag?.pointerId != null) finishImageDrag(e.pointerId);
    });
    document.addEventListener('pointercancel', e => {
      if(_imgDrag?.pointerId != null) cancelImageDrag(e.pointerId);
    });
    window.addEventListener('blur', () => cancelImageDrag());
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || !_imgDrag) return;
      e.preventDefault();
      e.stopPropagation();
      cancelImageDrag();
    }, true);

    imageLayer?.addEventListener('mousedown', e => {
      if(_imgDrag?.pointerId != null) return;
      startDomImageDrag(e, null);
    });
    document.addEventListener('mousemove', e => {
      if(!_imgDrag || _imgDrag.pointerId != null) return;
      moveImageDrag(e.clientX, e.clientY, e.shiftKey);
      e.preventDefault();
    });
    document.addEventListener('mouseup', e => {
      if(_imgDrag?.pointerId == null) finishImageDrag(null);
    });
  }

  function bindSubtitleDomEvents(videoSub, videoWrap) {
    function subDragMove(e){
      const d = _subDrag; if(!d) return;
      if(d.pointerId != null && e.pointerId !== d.pointerId) return;
      if(!d.edit.isCurrent()){ subDragEnd(e,true); return; }
      if (!d.moved && (Math.abs(e.clientX - d.x0) > 3 || Math.abs(e.clientY - d.y0) > 3)) d.moved = true;
      if (!d.moved) return;

      const presetEdit = d.presetEdit;
      if(d.rot){
        let ang = d.angle + (Math.atan2(e.clientY-d.py, e.clientX-d.px)*180/Math.PI - d.a0);
        if(e.shiftKey) ang = Math.round(ang/15)*15;
        d.edit.preview({angle:Math.round(((ang+180)%360+360)%360-180)});
      }else{
        let dx = e.clientX - d.x0;
        let dy = e.clientY - d.y0;
        if (e.shiftKey) {
          if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        const rawPosX = clamp(d.posX + dx/d.rect.w*100, 0, 100);
        const rawPosY = clamp(d.posY + dy/d.rect.h*100, 0, 100);
        const snapped = snapSubtitlePreviewPosition(rawPosX, rawPosY, State.previewGuides, {
          enabled: !!State.safeFrame,
          bypass: !!(e.altKey || e.ctrlKey),
        });
        d.edit.preview({
          posX: snapped.posX,
          posY: snapped.posY,
        });
      }
      ctx.renderTrackStyle?.();
      ctx.renderVideoSub();
      if(Media.mpvPresenting()) ctx.refreshMpvSubs(false,true);
      e.preventDefault();
    }

    function subDragEnd(e, cancelled=false){
      const d = _subDrag; if(!d) return;
      if(d.pointerId != null && e.pointerId != null && e.pointerId !== d.pointerId) return;
      cancelled=cancelled || !d.edit.isCurrent();
      if(cancelled || !d.moved) d.edit.cancel();
      else d.edit.commit((d.rot ? '旋轉字幕' : '移動字幕位置')+cueSuffix(d.cue));
      _subDrag = null;
      if(d.moved) ctx.renderTrackStyle?.();
      ctx.onSubDragEndCleanup(d.pointerId ?? e.pointerId, d);
      
      const nextEl = videoSub?.querySelector(`.vsub-track.drag[data-cue="${d.cue.id}"]`);
      ctx.setSubtitleHover(nextEl||null);
      
      if (cancelled) {
        if(d.moved){
          ctx.renderVideoSub();
          ctx.refreshStyleSummaries();
          ctx.drawTimeline();
        }
      } else if (!d.moved) {
        if(ctx.selectCueSingle) ctx.selectCueSingle(d.cue.id);
      } else {
        ctx.refreshStyleSummaries(); 
        ctx.drawTimeline(); 
      }
    }

    videoSub?.addEventListener('pointerdown', e => {
      if(e.button !== 0 || _subDrag) return;
      const el = e.target.closest?.('.vsub-track.drag'); if(!el) return;
      ctx.setSubtitleHover(el);
      let trk, cue;
      const presetEdit = el.dataset.cue==='draft_preview' ? ctx.getPresetEdit() : null;
      if(presetEdit && el.dataset.cue === 'draft_preview'){
        trk = presetEdit.draft;
        cue = { style: {} }; 
      }else{
        trk = State.tracks[+el.dataset.tk];
        cue = State.cues.find(c => c.id === el.dataset.cue);
      }
      const rect = ctx.getStageRect();
      if(!trk || !cue || trk.locked || !rect?.w || !rect?.h) return;
      if(!presetEdit && State.tracks[cue.track||0]!==trk) return;
      const st = presetEdit ? presetEdit.draft : effStyle(cue, trk);
      const box = el.getBoundingClientRect();
      const a = anchorPct(st);
      const px = box.left + box.width*a.x/100, py = box.top + box.height*a.y/100;
      const rotation=e.altKey || !!e.target.closest('.rot');
      const edit=beginGeometryEdit({kind:presetEdit?'draft':'cue',target:presetEdit? presetEdit.draft : cue,
        fields:rotation?['angle']:['posX','posY'],owns:()=>!presetEdit || ctx.getPresetEdit()===presetEdit,
        beginPreview:(targets,owns)=>ctx.beginPreview(targets,owns,()=>subDragEnd({pointerId:_subDrag?.pointerId},true)),
        recordHistory:ctx.recordHistory});
      if(!edit) return;
      _subDrag = { cue, rect, rot:rotation, edit, x0: e.clientX, y0: e.clientY,
        pointerId: e.pointerId, presetEdit,
        posX: st.posX, posY: st.posY, angle: st.angle||0, px, py,
        a0: Math.atan2(e.clientY-py, e.clientX-px)*180/Math.PI, moved: false };
        
      try{ videoSub.setPointerCapture(e.pointerId); }catch(err){}
      videoSub.classList.add('dragging');
      e.preventDefault();
    });

    videoSub?.addEventListener('pointermove', subDragMove);
    videoSub?.addEventListener('pointerup', subDragEnd);
    videoSub?.addEventListener('pointercancel', e => subDragEnd(e, true));
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', () => subDragEnd({ pointerId: _subDrag?.pointerId }, true));
      window.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || !_subDrag) return;
        e.preventDefault();
        e.stopPropagation();
        subDragEnd({ pointerId: _subDrag.pointerId }, true);
      }, true);
    }

    videoWrap?.addEventListener('pointermove', e => { if(!_subDrag) ctx.setSubtitleHover(e.target.closest?.('.vsub-track.drag')||null); });
    videoWrap?.addEventListener('pointerleave', () => { if(!_subDrag) ctx.setSubtitleHover(null); });
  }

  return {
    bind({ imageLayer, videoSub, videoWrap } = {}) {
      bindImageDomEvents(imageLayer);
      bindSubtitleDomEvents(videoSub, videoWrap);
    },
    startImageDrag,
    moveImageDrag,
    finishImageDrag,
    imageDrag: () => _imgDrag,
    subtitleDrag: () => _subDrag,
  };
}

export function timeToX(t, viewStart = State.viewStart, pxPerSec = State.pxPerSec) {
  return (t - viewStart) * pxPerSec;
}

export function xToTime(x, viewStart = State.viewStart, pxPerSec = State.pxPerSec) {
  return viewStart + x / pxPerSec;
}

export function snapTargets(excludeIds, extraSnapPoints = []) {
  let t = [0, State.duration > 0 ? State.duration : 1];
  for (const c of State.cues) {
    if (excludeIds && (excludeIds.has ? excludeIds.has(c.id) : excludeIds.includes(c.id))) continue;
    if (c.timed === false) continue;
    t.push(c.start); t.push(c.end);
  }
  const playheadTime = Media.displayTime?.();
  if (Number.isFinite(playheadTime)) t.push(playheadTime);
  if (State.sceneCutSnap) {
    const cutTimes = getActiveTimelineSceneCutTimes();
    for (let i = 0; i < cutTimes.length; i++) t.push(cutTimes[i]);
  }
  if (Array.isArray(extraSnapPoints)) {
    for (const p of extraSnapPoints) {
      if (typeof p === 'number' && Number.isFinite(p)) t.push(p);
      else if (typeof p?.time === 'number' && Number.isFinite(p.time)) t.push(p.time);
    }
  }
  return t;
}

export function findHoverSnap(t, thr) {
  if (!(thr > 0)) return t;
  let best = t, bd = thr;
  const check = x => {
    const d = Math.abs(x - t);
    if (d < bd) {
      bd = d;
      best = x;
    }
  };
  check(0);
  check(State.duration > 0 ? State.duration : 1);
  const playheadTime = Media.displayTime?.();
  if (Number.isFinite(playheadTime)) check(playheadTime);
  for (let i = 0; i < State.cues.length; i++) {
    const c = State.cues[i];
    if (c.timed === false) continue;
    check(c.start);
    check(c.end);
  }
  if (State.sceneCutSnap) {
    const cutTimes = getActiveTimelineSceneCutTimes();
    for (let i = 0; i < cutTimes.length; i++) check(cutTimes[i]);
  }
  return best;
}

export function snapVal(t, targets, thr) {
  let best = t, bd = thr;
  for (const x of targets) {
    const d = Math.abs(x - t);
    if (d < bd) {
      bd = d;
      best = x;
    }
  }
  return best;
}

export function cueNeighborBounds(os, oe, track, excludeIds) {
  let prevEnd = 0, nextStart = Infinity;
  const oMid = (os + oe) / 2;
  for (const c of State.cues) {
    if (c.timed === false || c.track !== track) continue;
    if (excludeIds && (excludeIds.has ? excludeIds.has(c.id) : excludeIds.includes(c.id))) continue;
    const cMid = (c.start + c.end) / 2;
    if (cMid < oMid && c.end > prevEnd) prevEnd = c.end;
    if (cMid > oMid && c.start < nextStart) nextStart = c.start;
  }
  return { prevEnd, nextStart };
}

// For a group drag, every selected cue ignores the same set of moving cues.
// Sweep each affected track in both directions so nested intervals still
// contribute their farthest edge. Neighbors with an equal midpoint never bind.
export function groupCueNeighborBounds(selected, excludeIds) {
  const midpoint = cue => (cue.start + cue.end) / 2;
  const byMidpoint = (a, b) => midpoint(a) - midpoint(b);
  const tracks = new Map(), bounds = new Map();
  for (const cue of selected) {
    bounds.set(cue, { prevEnd: 0, nextStart: Infinity });
    if (Number.isNaN(midpoint(cue))) continue;
    const track = cue.track || 0;
    if (!tracks.has(track)) tracks.set(track, { moving: [], neighbors: [] });
    tracks.get(track).moving.push(cue);
  }
  for (const cue of State.cues) {
    const row = tracks.get(cue.track);
    if (row && cue.timed !== false && !excludeIds.has(cue.id) && !Number.isNaN(midpoint(cue))) row.neighbors.push(cue);
  }
  for (const { moving, neighbors } of tracks.values()) {
    moving.sort(byMidpoint);
    neighbors.sort(byMidpoint);
    let left = 0, prevEnd = 0;
    for (const cue of moving) {
      while (left < neighbors.length && midpoint(neighbors[left]) < midpoint(cue)) {
        prevEnd = Math.max(prevEnd, neighbors[left++].end);
      }
      bounds.get(cue).prevEnd = prevEnd;
    }
    let right = neighbors.length - 1, nextStart = Infinity;
    for (let i = moving.length - 1; i >= 0; i--) {
      const cue = moving[i];
      while (right >= 0 && midpoint(neighbors[right]) > midpoint(cue)) {
        nextStart = Math.min(nextStart, neighbors[right--].start);
      }
      bounds.get(cue).nextStart = nextStart;
    }
  }
  return bounds;
}

export function renderPointerSeekControl() {
  const pauses = !!State.pointerSeekPauses;
  const label = pauses ? '跳轉暫停' : '跳轉繼續';
  const title = pauses
    ? '滑鼠跳到其他時間點時暫停播放；按下切換為跳轉後繼續播放'
    : '滑鼠跳到其他時間點後繼續播放；按下切換為跳轉後暫停';
  if (typeof document !== 'undefined') {
    document.querySelectorAll('.pointer-seek-btn').forEach(btn => {
      btn.textContent = label;
      btn.classList.toggle('pause', pauses);
      btn.setAttribute('aria-pressed', String(pauses));
      btn.setAttribute('title', title);
      btn.setAttribute('aria-label', title);
    });
  }
}

export function togglePointerSeekMode() {
  State.pointerSeekPauses = !State.pointerSeekPauses;
  renderPointerSeekControl();
  setStatus(State.pointerSeekPauses
    ? '滑鼠跳轉：定位後暫停'
    : '滑鼠跳轉：定位後繼續播放', 'ok');
  void saveConfig();
}

export function requestPointerSeek(timelineTime) {
  if (State.pointerSeekPauses) emit('transport:pointerSeekPause');
  Media.seek(timelineTime);
}

export function renderSeekBar(bar, timelineSeconds) {
  if (!bar) return 0;

  if (Number.isFinite(timelineSeconds)) {
    bar.value = String(Math.round(Math.max(0, timelineSeconds) * 1000));
  }

  const min = Number(bar.min);
  const max = Number(bar.max);
  const value = Number(bar.value);
  const span = max - min;
  const ratio = Number.isFinite(span) && span > 0 && Number.isFinite(value)
    ? Math.max(0, Math.min(1, (value - min) / span))
    : 0;
  const percent = ratio * 100;
  bar.style.setProperty('--seek-progress', `${percent}%`);
  return percent;
}

export function renderExportRangeIndicators({
  seekBar = null,
  statusEl = null,
  exportIn = State.exportIn,
  exportOut = State.exportOut,
  duration = State.duration,
  fps = State.fps,
  dropFrame = State.dropFrame,
} = {}) {
  const hasIn = exportIn != null && Number.isFinite(Number(exportIn));
  const hasOut = exportOut != null && Number.isFinite(Number(exportOut));
  const hasRange = hasIn || hasOut;
  const dur = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 0;
  const rawIn = hasIn ? Math.max(0, Number(exportIn)) : 0;
  const rawOut = hasOut ? Math.max(0, Number(exportOut)) : (dur > 0 ? dur : rawIn);
  const invalid = hasIn && hasOut && rawOut <= rawIn;
  const lengthSec = invalid ? 0 : Math.max(0, rawOut - rawIn);

  if (seekBar) {
    if (!hasRange || dur <= 0) {
      seekBar.style.removeProperty('--seek-export-range');
      seekBar.style.removeProperty('--seek-export-ticks');
      delete seekBar.dataset.exportRange;
    } else {
      const inPct = clamp((rawIn / dur) * 100, 0, 100);
      const outPct = clamp((rawOut / dur) * 100, 0, 100);
      const inStr = `${inPct.toFixed(4)}%`;
      const outStr = `${outPct.toFixed(4)}%`;
      if (invalid) {
        const lo = `${Math.min(inPct, outPct).toFixed(4)}%`;
        const hi = `${Math.max(inPct, outPct).toFixed(4)}%`;
        seekBar.style.setProperty(
          '--seek-export-range',
          `linear-gradient(to right, transparent 0 ${lo}, rgba(239,68,68,0.34) ${lo} ${hi}, transparent ${hi} 100%)`,
        );
      } else {
        seekBar.style.setProperty(
          '--seek-export-range',
          `linear-gradient(to right, transparent 0 ${inStr}, rgba(60,140,255,0.44) ${inStr} ${outStr}, transparent ${outStr} 100%)`,
        );
      }

      const tickColor = invalid ? '#f87171' : '#60a5fa';
      const ticks = [];
      if (hasIn) ticks.push(inPct);
      if (hasOut) ticks.push(outPct);
      ticks.sort((a, b) => a - b);
      if (ticks.length === 2 && ticks[1] - ticks[0] < 0.05) ticks.pop();
      const stops = ['transparent 0'];
      for (const p of ticks) {
        const left = `max(0px, calc(${p.toFixed(4)}% - 1px))`;
        const right = `min(100%, calc(${p.toFixed(4)}% + 1px))`;
        stops.push(`transparent ${left}`, `${tickColor} ${left} ${right}`, `transparent ${right}`);
      }
      stops.push('transparent 100%');
      seekBar.style.setProperty('--seek-export-ticks', `linear-gradient(to right, ${stops.join(', ')})`);
      seekBar.dataset.exportRange = `${inPct.toFixed(2)}:${outPct.toFixed(2)}`;
    }
  }

  if (statusEl) {
    if (!hasRange) {
      statusEl.hidden = true;
      statusEl.textContent = '';
      statusEl.removeAttribute('title');
      statusEl.classList.remove('invalid');
    } else {
      const lenTc = secToEncore(lengthSec, fps || 25, !!dropFrame);
      const inTc = secToEncore(rawIn, fps || 25, !!dropFrame);
      const outTc = secToEncore(rawOut, fps || 25, !!dropFrame);
      statusEl.hidden = false;
      statusEl.classList.toggle('invalid', invalid);
      statusEl.textContent = invalid ? 'In/Out 範圍無效' : `範圍長度 ${lenTc}`;
      statusEl.title = invalid
        ? `輸出範圍無效：In (${inTc}) 晚於或等於 Out (${outTc})`
        : `輸出範圍：${inTc} → ${outTc}（長度 ${lenTc}，共 ${lengthSec.toFixed(2)} 秒）`;
    }
  }

  return { hasRange, invalid, start: rawIn, end: rawOut, lengthSec };
}

export function setTimelineToolbarCollapsed({ button, options } = {}, collapsed = false) {
  if (!button || !options) return false;
  const next = !!collapsed;
  options.hidden = next;
  button.setAttribute('aria-expanded', String(!next));
  button.setAttribute('aria-label', next ? '展開時間軸工具' : '收合時間軸工具');
  button.title = next ? '展開音軌數與時間軸工具' : '收合音軌數與時間軸工具';
  const icon = button.querySelector('[data-role="timeline-toolbar-icon"]');
  if (icon) icon.textContent = next ? '»' : '«';
  return next;
}

export function toggleTimelineToolbar({ button, options } = {}) {
  return setTimelineToolbarCollapsed({ button, options }, !options?.hidden);
}
