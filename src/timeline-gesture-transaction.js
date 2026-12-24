/* ==============================================================================
   SUB Tool — Timeline Gesture Lifecycle
   ==============================================================================
   snapshot／rollback 由 timeline-edit-transaction.js 保存；這個 module 擁有
   renderer 手勢取消的 ordering constraint，讓 production 與測試跨同一個 interface。
   ============================================================================== */
import {
  beginTimelineGesture,
  ABSENT,
} from './timeline-edit-transaction.js';

const MODE_KIND = Object.freeze({
  'clip-move': 'clip', 'clip-l': 'clip', 'clip-r': 'clip',
  'audio-move': 'audio', 'audio-l': 'audio', 'audio-r': 'audio',
  move: 'cue', l: 'cue', r: 'cue',
  rubber: 'rubber', scrub: 'scrub',
});

function gestureKind(mode) {
  return MODE_KIND[mode] || 'unknown';
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function snapValue(value, targets = [], threshold = 0) {
  let best = value;
  let distance = Math.max(0, Number(threshold) || 0);
  for (const target of targets) {
    const nextDistance = Math.abs(Number(target) - value);
    if (Number.isFinite(nextDistance) && nextDistance < distance) {
      best = Number(target);
      distance = nextDistance;
    }
  }
  return best;
}

function frameSnapper(snapFrame) {
  return typeof snapFrame === 'function' ? snapFrame : value => value;
}

// FPS-SYNC：真正的格網仍由注入的 snapTimeToFrame 擁有；這裡只在逐格後
// 再檢查鄰居／素材邊界，必要時往範圍內的下一格收斂，避免吸附後重新重疊。
function snapFrameWithin(value, min, max, snapFrame, frameStep) {
  const frame = frameSnapper(snapFrame);
  const lower = Number.isFinite(min) ? min : -Infinity;
  const upper = Number.isFinite(max) ? max : Infinity;
  const bounded = clamp(value, lower, upper);
  let snapped = frame(bounded);
  const step = Number(frameStep);
  const epsilon = Number.isFinite(step) && step > 0 ? step * 1e-7 : 1e-9;
  if (snapped < lower - epsilon && Number.isFinite(step) && step > 0) {
    snapped = frame(lower + (step / 2) + epsilon);
  }
  if (snapped > upper + epsilon && Number.isFinite(step) && step > 0) {
    snapped = frame(upper - (step / 2) - epsilon);
  }
  if (snapped < lower - epsilon || snapped > upper + epsilon) return null;
  return snapped;
}

/** 純規則：影片片段移動／修剪，不接觸 State 或 DOM。 */
function planClipGesturePreview({
  mode,
  original = {},
  deltaTime = 0,
  targetTrack = original.vtrack || 0,
  targetTrackLocked = false,
  snaps = [],
  snapThreshold = 0,
  snapFrame,
  frameStep,
  leftLimit = 0,
  rightLimit = Infinity,
  minLength = 0.2,
} = {}) {
  const frame = frameSnapper(snapFrame);
  const offset = Number(original.offset) || 0;
  const inPoint = Number(original.in) || 0;
  const outPoint = Number(original.out) || 0;
  const duration = Number(original.duration ?? original.dur) || outPoint;
  const speed=Number(original.speed)>0?Number(original.speed):1;
  const reverse=!!original.reverse&&original.type!=='image';
  const clipLength=(outPoint-inPoint)/speed;
  const result = {
    offset,
    in: inPoint,
    out: outPoint,
    vtrack: Number(original.vtrack) || 0,
    ...(original.fadeSourceLength != null ? {
      fadeSourceOffset: Number.isFinite(Number(original.fadeSourceOffset)) ? Math.max(0, Number(original.fadeSourceOffset)) : 0,
      fadeSourceLength: original.fadeSourceLength,
    } : {}),
    snapTarget: null,
  };

  if (mode === 'clip-move') {
    let nextOffset = offset + deltaTime;
    const length = clipLength;
    const atStart = snapValue(nextOffset, snaps, snapThreshold);
    const atEnd = snapValue(nextOffset + length, snaps, snapThreshold);
    if (atStart !== nextOffset) {
      nextOffset = atStart;
      result.snapTarget = atStart;
    } else if (atEnd !== nextOffset + length) {
      nextOffset = atEnd - length;
      result.snapTarget = atEnd;
    }
    result.offset = snapFrameWithin(nextOffset, 0, Infinity, frame, frameStep) ?? offset;
    if (!targetTrackLocked && Number.isInteger(targetTrack) && targetTrack >= 0) result.vtrack = targetTrack;
    return Object.freeze(result);
  }

  if (mode === 'clip-l') {
    const minDelta = original.type === 'image'
      ? leftLimit - offset
      : Math.max(reverse?-(duration-outPoint)/speed:-inPoint/speed, leftLimit - offset);
    const maxDelta = clipLength - minLength;
    let delta = clamp(deltaTime, minDelta, maxDelta);
    let left = offset + delta;
    const snapped = snapValue(left, snaps, snapThreshold);
    if (
      snapped !== left &&
      snapped >= leftLimit - 1e-9 &&
      snapped - offset >= minDelta - 1e-9 &&
      snapped - offset <= maxDelta + 1e-9
    ) {
      left = snapped;
      delta = snapped - offset;
      result.snapTarget = snapped;
    }
    left = snapFrameWithin(left, Math.max(0, leftLimit, offset + minDelta), offset + maxDelta, frame, frameStep);
    if (left == null) return Object.freeze(result);
    delta = left - offset;
    result.offset = left;
    if (original.type === 'image') result.out = outPoint - delta;
    else if(reverse) result.out=Math.min(duration,outPoint-delta*speed);
    else result.in = Math.max(0, inPoint + delta*speed);
    // 原窗屬母段：保留內容的修剪須沿用原時間位置，影片與圖片都一樣。
    if (result.fadeSourceLength != null) result.fadeSourceOffset = Math.max(0, result.fadeSourceOffset + delta);
    return Object.freeze(result);
  }

  const minEdge = offset + minLength;
  const maxEdge = Math.min(rightLimit, offset + (reverse?outPoint:duration-inPoint)/speed);
  let edge = clamp(offset + clipLength + deltaTime, minEdge, maxEdge);
  const snapped = snapValue(edge, snaps, snapThreshold);
  if (snapped !== edge && snapped >= minEdge - 1e-9 && snapped <= maxEdge + 1e-9) {
    edge = snapped;
    result.snapTarget = snapped;
  }
  edge = snapFrameWithin(edge, minEdge, maxEdge, frame, frameStep);
  if (edge == null) return Object.freeze(result);
  if(reverse) result.in=clamp(outPoint-(edge-offset)*speed,0,outPoint-minLength*speed);
  else result.out = clamp(inPoint + (edge - offset)*speed, inPoint + minLength*speed, duration);
  return Object.freeze(result);
}

/**
 * 純規則：單選／多選影片片段群組移動，支援「僅移動選取項目」與「同軌後面片段一起前後移動（ripple）」。
 * 不接觸 State 或 DOM；回傳所有 selected 與 followers 的目標位置（非 ripple 時 followers 保持原位）。
 */
function planClipGroupGesturePreview({
  selected = [],
  followers = [],
  deltaTime = 0,
  targetTrackDelta = 0,
  videoTrackCount = 1,
  lockedTracks = [],
  ripple = false,
  rippleMinDelta = -Infinity,
  rippleMaxDelta = Infinity,
  snaps = [],
  snapThreshold = 0,
  snapFrame,
  frameStep,
} = {}) {
  const frame = frameSnapper(snapFrame);
  const normalize = (list, isFollower) => (Array.isArray(list) ? list : []).map(item => {
    const offset = Number(item.offset) || 0;
    const inPoint = Number(item.in) || 0;
    const outPoint = Number(item.out) || 0;
    const speed = Number(item.speed) > 0 ? Number(item.speed) : 1;
    const len = Number.isFinite(Number(item.length)) ? Math.max(0, Number(item.length)) : Math.max(0, (outPoint - inPoint) / speed);
    return {
      id: item.id,
      offset,
      len,
      vtrack: Number(item.vtrack) || 0,
      isFollower,
    };
  });

  const selList = normalize(selected, false);
  const folList = normalize(followers, true);
  if (!selList.length) {
    return Object.freeze({ items: Object.freeze([]), snapTarget: null, trackDelta: 0, ripple: !!ripple });
  }

  const activeList = ripple ? [...selList, ...folList] : selList;
  const minZeroDelta = -Math.min(...activeList.map(item => item.offset));
  let minDelta = minZeroDelta;
  let maxDelta = Infinity;
  if (ripple) {
    if (Number.isFinite(rippleMinDelta)) minDelta = Math.max(minDelta, rippleMinDelta);
    if (Number.isFinite(rippleMaxDelta)) maxDelta = Math.min(maxDelta, rippleMaxDelta);
  }
  if (minDelta > maxDelta) {
    minDelta = 0;
    maxDelta = 0;
  }

  const groupStart = Math.min(...selList.map(item => item.offset));
  const groupEnd = Math.max(...selList.map(item => item.offset + item.len));
  let delta = clamp(Number(deltaTime) || 0, minDelta, maxDelta);
  let snapTarget = null;

  const eps = 1e-9;
  const atStart = snapValue(groupStart + delta, snaps, snapThreshold);
  const atEnd = snapValue(groupEnd + delta, snaps, snapThreshold);
  if (atStart !== groupStart + delta) {
    const snappedDelta = atStart - groupStart;
    if (snappedDelta >= minDelta - eps && snappedDelta <= maxDelta + eps) {
      delta = clamp(snappedDelta, minDelta, maxDelta);
      snapTarget = atStart;
    }
  } else if (atEnd !== groupEnd + delta) {
    const snappedDelta = atEnd - groupEnd;
    if (snappedDelta >= minDelta - eps && snappedDelta <= maxDelta + eps) {
      delta = clamp(snappedDelta, minDelta, maxDelta);
      snapTarget = atEnd;
    }
  }

  const snappedAnchor = snapFrameWithin(
    groupStart + delta,
    groupStart + minDelta,
    groupStart + maxDelta,
    frame,
    frameStep,
  );
  const effectiveDelta = snappedAnchor == null ? 0 : (snappedAnchor - groupStart);

  let trackDelta = 0;
  if (!ripple && targetTrackDelta) {
    const minTrack = Math.min(...selList.map(item => item.vtrack));
    const maxTrack = Math.max(...selList.map(item => item.vtrack));
    const maxTrackIdx = Math.max(0, (Number(videoTrackCount) || 1) - 1);
    const requested = clamp(Math.trunc(targetTrackDelta), -minTrack, Math.max(0, maxTrackIdx - maxTrack));
    const canChange = selList.every(item => {
      const target = item.vtrack + requested;
      return target >= 0 && target <= maxTrackIdx && !lockedTracks[target];
    });
    if (canChange) trackDelta = requested;
  }

  const items = [];
  for (const item of selList) {
    const nextOffset = snapFrameWithin(item.offset + effectiveDelta, 0, Infinity, frame, frameStep)
      ?? Math.max(0, item.offset + effectiveDelta);
    items.push(Object.freeze({
      id: item.id,
      offset: nextOffset,
      vtrack: item.vtrack + trackDelta,
      isFollower: false,
    }));
  }
  for (const item of folList) {
    if (ripple) {
      const nextOffset = snapFrameWithin(item.offset + effectiveDelta, 0, Infinity, frame, frameStep)
        ?? Math.max(0, item.offset + effectiveDelta);
      items.push(Object.freeze({
        id: item.id,
        offset: nextOffset,
        vtrack: item.vtrack,
        isFollower: true,
      }));
    } else {
      items.push(Object.freeze({
        id: item.id,
        offset: item.offset,
        vtrack: item.vtrack,
        isFollower: true,
      }));
    }
  }

  return Object.freeze({
    items: Object.freeze(items),
    snapTarget,
    trackDelta,
    ripple: !!ripple,
  });
}

/** 純規則：外部音訊只產生 provisional placement，不重建 Audio graph。 */
function planAudioGesturePreview({
  mode,
  original = {},
  deltaTime = 0,
  snaps = [],
  snapThreshold = 0,
  snapFrame,
  frameStep,
} = {}) {
  const inPoint = Number(original.in) || 0;
  const outPoint = Number(original.out) || 0;
  const speed=Number(original.speed)>0?Number(original.speed):1;
  // 影片與外部音訊都沿用來源↔時間軸映射；外音只限制最短區間與輸出資料形狀。
  const plan=planClipGesturePreview({
    mode:mode==='audio-move'?'clip-move':mode==='audio-l'?'clip-l':'clip-r',
    original:{...original,type:'audio'},deltaTime,snaps,snapThreshold,snapFrame,frameStep,
    minLength:Math.min(0.2,Math.max(0.02,(outPoint-inPoint)/speed/2)),
  });
  return Object.freeze({offset:plan.offset,in:plan.in,out:plan.out,snapTarget:plan.snapTarget});
}

/** 純規則：字幕群組移動／單邊修剪，目的軌鎖定時保留原軌。 */
function planCueGesturePreview({
  mode,
  originals = [],
  deltaTime = 0,
  targetTrackDelta = 0,
  trackCount = 1,
  lockedTracks = [],
  overwriteMode = false,
  snaps = [],
  snapThreshold = 0,
  snapFrame,
  frameStep,
  minLength = 0.05,
} = {}) {
  const frame = frameSnapper(snapFrame);
  const source = originals.map(item => ({
    start: Number(item.start) || 0,
    end: Number(item.end) || 0,
    track: Number(item.track) || 0,
    prevEnd: Number(item.prevEnd) || 0,
    nextStart: Number.isFinite(item.nextStart) ? item.nextStart : Infinity,
  }));
  if (!source.length) return Object.freeze({ items: Object.freeze([]), snapTarget: null, trackDelta: 0 });
  let snapTarget = null;

  if (mode === 'move') {
    let delta = deltaTime;
    if (!overwriteMode) {
      for (const item of source) {
        delta = Math.max(delta, item.prevEnd - item.start);
        if (item.nextStart !== Infinity) delta = Math.min(delta, item.nextStart - item.end);
      }
    }
    const minimumStart = Math.min(...source.map(item => item.start));
    if (minimumStart + delta < 0) delta = -minimumStart;
    let snapAnchor = 'start';
    if (source.length === 1) {
      const item = source[0];
      const length = item.end - item.start;
      const nextStart = item.start + delta;
      const atStart = snapValue(nextStart, snaps, snapThreshold);
      const atEnd = snapValue(nextStart + length, snaps, snapThreshold);
      let snappedStart = nextStart;
      if (atStart !== nextStart) {
        snappedStart = atStart;
        snapTarget = atStart;
      } else if (atEnd !== nextStart + length) {
        snappedStart = atEnd - length;
        snapTarget = atEnd;
        snapAnchor = 'end';
      }
      let snappedDelta = snappedStart - item.start;
      if (!overwriteMode) {
        snappedDelta = Math.max(snappedDelta, item.prevEnd - item.start);
        if (item.nextStart !== Infinity) snappedDelta = Math.min(snappedDelta, item.nextStart - item.end);
      }
      if (item.start + snappedDelta < 0) snappedDelta = -item.start;
      delta = snappedDelta;
    }

    const minTrack = Math.min(...source.map(item => item.track));
    const maxTrack = Math.max(...source.map(item => item.track));
    const requestedTrackDelta = clamp(targetTrackDelta, -minTrack, Math.max(0, trackCount - 1 - maxTrack));
    const canChangeTrack = source.every(item => {
      const target = item.track + requestedTrackDelta;
      return target >= 0 && target < trackCount && !lockedTracks[target];
    });
    const trackDelta = canChangeTrack ? requestedTrackDelta : 0;
    const items = source.map(item => {
      const length = item.end - item.start;
      const minimum = overwriteMode ? 0 : Math.max(0, item.prevEnd);
      const maximum = overwriteMode ? Infinity : item.nextStart - length;
      const desiredStart = snapAnchor === 'end' ? item.end + delta - length : item.start + delta;
      const start = snapFrameWithin(desiredStart, minimum, maximum, frame, frameStep);
      if (start == null) return null;
      const end = snapFrameWithin(
        start + length,
        start + (frameStep || Math.min(minLength, length)),
        overwriteMode ? Infinity : item.nextStart,
        frame,
        frameStep,
      );
      if (end == null) return null;
      return Object.freeze({ start, end, track: item.track + trackDelta });
    });
    if (items.some(item => item == null)) {
      return Object.freeze({
        items: Object.freeze(source.map(item => Object.freeze({
          start: item.start, end: item.end, track: item.track,
        }))),
        snapTarget: null,
        trackDelta: 0,
      });
    }
    return Object.freeze({ items: Object.freeze(items), snapTarget, trackDelta });
  }

  const item = source[0];
  if (mode === 'l') {
    let start = overwriteMode
      ? Math.max(0, item.start + deltaTime)
      : clamp(item.start + deltaTime, item.prevEnd, item.end - minLength);
    const snapped = snapValue(start, snaps, snapThreshold);
    const valid = overwriteMode
      ? snapped >= 0 && snapped <= item.end - minLength
      : snapped >= item.prevEnd && snapped <= item.end - minLength;
    if (snapped !== start && valid) {
      start = snapped;
      snapTarget = snapped;
    }
    const boundedStart = snapFrameWithin(
      start,
      overwriteMode ? 0 : item.prevEnd,
      item.end - minLength,
      frame,
      frameStep,
    );
    return Object.freeze({
      items: Object.freeze([Object.freeze({ start: boundedStart ?? item.start, end: item.end, track: item.track })]),
      snapTarget,
      trackDelta: 0,
    });
  }

  let end = overwriteMode
    ? item.end + deltaTime
    : clamp(item.end + deltaTime, item.start + minLength, item.nextStart);
  const snapped = snapValue(end, snaps, snapThreshold);
  const valid = overwriteMode
    ? snapped >= item.start + minLength
    : snapped >= item.start + minLength && snapped <= item.nextStart;
  if (snapped !== end && valid) {
    end = snapped;
    snapTarget = snapped;
  }
  const boundedEnd = snapFrameWithin(
    end,
    item.start + minLength,
    overwriteMode ? Infinity : item.nextStart,
    frame,
    frameStep,
  );
  return Object.freeze({
    items: Object.freeze([Object.freeze({ start: item.start, end: boundedEnd ?? item.end, track: item.track })]),
    snapTarget,
    trackDelta: 0,
  });
}

function freezeIntent(mode, kind, targets, context) {
  const startPoint = context.startPoint
    ? Object.freeze({ x: Number(context.startPoint.x) || 0, y: Number(context.startPoint.y) || 0 })
    : null;
  const targetIds = Array.isArray(context.targetIds)
    ? [...context.targetIds]
    : targets.map(item => item?.target?.id).filter(Boolean);
  return Object.freeze({
    mode,
    kind,
    startPoint,
    thresholdPx: Number.isFinite(context.thresholdPx) ? Math.max(0, context.thresholdPx) : 3,
    targetIds: Object.freeze(targetIds),
    modifiers: Object.freeze({ ...(context.modifiers || {}) }),
    isCopyDrag: !!context.isCopyDrag,
  });
}

/* blur／pointercancel 沒有 mouseup。所有 preview-only 狀態必須依固定順序收尾：
   清除輔助 UI → 停止輸入 → 回復 model／copy → 重算片段映射 → 重繪 → 同步 selection。
   renderer 只提供 DOM／播放 adapters，不再自己決定這個順序。 */
function cancelTimelineGesture(pending, effects = {}) {
  if (!pending) return { cancelled: false, restored: false };

  effects.clearSnapGuide?.(pending);
  effects.stopAutoScroll?.(pending);
  const kind = pending.kind || gestureKind(pending.mode);
  if (kind === 'rubber') effects.hideRubberBand?.(pending);
  if (kind === 'audio') effects.releaseAudioPointer?.(pending);

  const hasTransaction = !!pending.transaction;
  const restored = !!pending.transaction?.cancel?.();
  if (hasTransaction) {
    if (restored && kind === 'clip') effects.restoreClipMapping?.(pending);
    effects.redraw?.(pending);
    effects.refreshPreview?.(pending);
    if (pending.isCopyDrag) effects.refreshSelection?.(pending);
  }

  return { cancelled: true, restored };
}

let activeLifecycle = null;

/**
 * 一次 renderer 手勢的完整生命週期。
 *
 * renderer 提供 model／DOM adapters，但只能透過這個 interface 開始 preview、
 * finalize 或 rollback；因此 pointerup、blur 與 pointercancel 不會各自維護一套
 * transaction ordering。
 */
function beginTimelineGestureLifecycle({ mode, targets = [], context = {}, effects = {} } = {}) {
  if (activeLifecycle?.isActive()) activeLifecycle.cancel({ cancelReason: 'replaced' });
  const transaction = beginTimelineGesture({ targets });
  // mousedown 與首個 preview 之間也可能完成背景編輯，投影不能把它當成手勢寫入。
  transaction.rememberPreview();
  const kind = gestureKind(mode);
  const intent = freezeIntent(mode, kind, targets, context);
  let active = true;
  let lifecycle = null;
  const endPreview=effects.beginPreview?.(targets.map(entry=>({
    ...entry,
    ownsField:field=>entry.ownsField?.(field)!==false && transaction.ownsField(entry.target,field),
  })));
  const owns = () => !endPreview || endPreview.isCurrent();
  const canEdit=()=>effects.canEdit?.()!==false && transaction.isCurrent();

  function startPreview(startEffect) {
    if (!active || transaction.hasMoved()) return false;
    if(!owns() || !canEdit()){ cancel(); return false; }
    transaction.markMoved();
    if (typeof startEffect === 'function') {
      startEffect();
      transaction.rememberPreview();
    }
    return true;
  }

  function preview(previewEffect) {
    if (!active || typeof previewEffect !== 'function') return false;
    if(!owns() || !canEdit()){ cancel(); return false; }
    previewEffect();
    transaction.rememberPreview();
    return true;
  }

  function acceptSample(point, startEffect) {
    if (!active) return { accepted: false, started: false };
    if (transaction.hasMoved()) return { accepted: true, started: false };
    if (!intent.startPoint) return { accepted: false, started: false };
    const x = Number(point?.x) || 0;
    const y = Number(point?.y) || 0;
    const crossed = Math.abs(x - intent.startPoint.x) > intent.thresholdPx ||
      Math.abs(y - intent.startPoint.y) > intent.thresholdPx;
    if (!crossed) return { accepted: false, started: false };
    return { accepted: startPreview(startEffect), started: true };
  }

  function commit(commitEffect, prepareCommit = null) {
    if (!active) return { committed: false, moved: false };
    if (!owns() || !canEdit() || effects.canCommit?.()===false) {
      cancel(); return { committed:false,moved:false };
    }
    // 覆蓋確認也必須先通過原手勢的准入。adapter 可撤回預覽、交給確認 owner；
    // 不能先以撤回後的文件建立新基準，讓已失效的手勢重新取得提交資格。
    if (prepareCommit?.()===false) {
      if (active) cancel();
      return { committed:false,moved:false };
    }
    endPreview?.();
    if (typeof commitEffect === 'function') commitEffect({ mode, moved: transaction.hasMoved() });
    const moved = transaction.commit();
    active = false;
    if (activeLifecycle === lifecycle) activeLifecycle = null;
    return { committed: true, moved };
  }

  function cancel(extraContext = {}) {
    if (!active) return { cancelled: false, restored: false };
    const current=owns();
    endPreview?.();
    const result = cancelTimelineGesture(
      { ...context, ...extraContext, mode, kind, transaction:current ? transaction : null },
      effects,
    );
    active = false;
    if (activeLifecycle === lifecycle) activeLifecycle = null;
    return result;
  }

  lifecycle = Object.freeze({
    kind,
    intent,
    acceptSample,
    startPreview,
    preview,
    commit,
    cancel,
    addRollback: rollback => transaction.addRollback(rollback),
    addPreviewTarget: (target,fields,options) => endPreview?.addTarget(target,fields,options),
    addCancelEffect: effect => transaction.addCancelEffect(effect),
    hasMoved: () => transaction.hasMoved(),
    isActive: () => active,
  });
  activeLifecycle = lifecycle;
  return lifecycle;
}

function clipEndOf(clip) {
  const offset = Math.max(0, Number(clip?.offset) || 0);
  const speed = Number(clip?.speed) > 0 ? Number(clip.speed) : 1;
  const len = Number.isFinite(Number(clip?.length))
    ? Math.max(0, Number(clip.length))
    : Math.max(0, ((Number(clip?.out) || 0) - (Number(clip?.in) || 0)) / speed);
  return offset + len;
}

function planClipRippleBounds(selectedClips, getTrackClips, getClipEnd = clipEndOf) {
  const list = Array.isArray(selectedClips) ? selectedClips.filter(Boolean) : [];
  const selSet = new Set(list);
  const byTrack = new Map();
  for (const clip of list) {
    const v = clip.vtrack || 0;
    if (!byTrack.has(v)) byTrack.set(v, []);
    byTrack.get(v).push(clip);
  }
  const followers = [];
  let rippleMinDelta = -Infinity;
  let rippleMaxDelta = Infinity;
  for (const v of byTrack.keys()) {
    const trackClips = [...(getTrackClips(v) || [])].sort((a, b) => a.offset - b.offset);
    let lastStaticEnd = 0;
    let lastMovingEnd = -Infinity;
    let seenSelected = false;
    for (const clip of trackClips) {
      const end = getClipEnd(clip);
      if (selSet.has(clip)) {
        rippleMinDelta = Math.max(rippleMinDelta, lastStaticEnd - clip.offset);
        seenSelected = true;
        lastMovingEnd = Math.max(lastMovingEnd, end);
      } else if (!seenSelected) {
        lastStaticEnd = Math.max(lastStaticEnd, end);
      } else if (clip.locked) {
        if (lastMovingEnd > -Infinity) {
          rippleMaxDelta = Math.min(rippleMaxDelta, clip.offset - lastMovingEnd);
        }
        lastStaticEnd = Math.max(lastStaticEnd, end);
        lastMovingEnd = -Infinity;
        seenSelected = false;
      } else {
        followers.push(clip);
        lastMovingEnd = Math.max(lastMovingEnd, end);
      }
    }
  }
  return { followers, rippleMinDelta, rippleMaxDelta };
}

export {
  beginTimelineGesture,
  beginTimelineGestureLifecycle,
  planCueGesturePreview,
  planClipGesturePreview,
  planClipGroupGesturePreview,
  planClipRippleBounds,
  planAudioGesturePreview,
  ABSENT,
};
