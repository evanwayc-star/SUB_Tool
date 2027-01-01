/* ==============================================================================
   SUB Tool — Subtitle Comparison Engine ("src/subtitle-comparison-engine.js")
   ==============================================================================
   字幕比對計畫與比對工作階段；全文搜尋由 subtitle-search.js 負責。
   1. 字幕比對與配對計畫 (pairSubtitleCues / subtitleFrameIndex / buildSubtitleComparisonPlan)
   2. 比對工作階段所有權守衛 (createSubtitleCompareSession / configureSubtitleCompareSession / openSubtitleCompareSession / syncSubtitleCompareSession / closeSubtitleCompareSession / handleSubtitleCompareCommand)
   ============================================================================== */

import { STYLE_DEFAULTS, effStyle } from './substyle.js';
import { getExactFps, secToEncore, snapTimeToFrame } from './time.js';

export const SUBTITLE_COMPARE_TOLERANCE_SECONDS = 1;

function asFiniteTime(value) {
  const time = Number(value);
  return Number.isFinite(time) ? time : 0;
}

function normaliseTrackIndex(value, fallback, trackCount) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed >= trackCount) return fallback;
  return parsed;
}

function normaliseChecks(checks = {}) {
  return {
    time: checks.time !== false,
    text: checks.text !== false,
    style: checks.style !== false,
  };
}

export function subtitleFrameIndex(time, fps, dropFrame = false) {
  const snapped = snapTimeToFrame(asFiniteTime(time), fps, dropFrame);
  return Math.round(snapped * getExactFps(fps));
}

export function normalizeCue(cue) {
  if (!cue || typeof cue !== 'object') return null;
  return {
    ...cue,
    start: asFiniteTime(cue.start),
    end: asFiniteTime(cue.end),
    text: cue.text == null ? '' : String(cue.text),
    timed: cue.timed !== false,
  };
}

function cueView(cue, trackIndex, fps, dropFrame) {
  const normalized = normalizeCue(cue);
  if (!normalized) return null;
  const { start, end, timed } = normalized;
  return {
    id: normalized.id,
    track: trackIndex,
    start,
    end,
    timed,
    text: normalized.text,
    startTimecode: timed ? secToEncore(start, fps, dropFrame) : '--:--:--:--',
    endTimecode: timed ? secToEncore(end, fps, dropFrame) : '--:--:--:--',
  };
}

function styleDifference(leftCue, rightCue, leftTrack, rightTrack) {
  const leftStyle = effStyle(leftCue, leftTrack);
  const rightStyle = effStyle(rightCue, rightTrack);
  const keys = Object.keys(STYLE_DEFAULTS).filter(key => leftStyle[key] !== rightStyle[key]);
  return { changed: keys.length > 0, keys };
}

export function pairSubtitleCues(leftCues, rightCues, tolerance = SUBTITLE_COMPARE_TOLERANCE_SECONDS) {
  const left = (Array.isArray(leftCues) ? leftCues : []).map(normalizeCue).filter(Boolean);
  const right = (Array.isArray(rightCues) ? rightCues : []).map(normalizeCue).filter(Boolean);
  const safeTolerance = Number.isFinite(Number(tolerance)) ? Math.max(0, Number(tolerance)) : SUBTITLE_COMPARE_TOLERANCE_SECONDS;

  const leftTimed = left.filter(cue => cue.timed !== false);
  const rightTimed = right.filter(cue => cue.timed !== false);
  const leftUntimed = left.filter(cue => cue.timed === false);
  const rightUntimed = right.filter(cue => cue.timed === false);

  const pairs = [];
  let leftIndex = 0;
  let rightIndex = 0;

  while (leftIndex < leftTimed.length || rightIndex < rightTimed.length) {
    const leftCue = leftTimed[leftIndex] || null;
    const rightCue = rightTimed[rightIndex] || null;
    if (leftCue && rightCue) {
      if (Math.abs(asFiniteTime(leftCue.start) - asFiniteTime(rightCue.start)) <= safeTolerance) {
        pairs.push({ left: leftCue, right: rightCue, leftIndex: leftIndex + 1, rightIndex: rightIndex + 1, timed: true });
        leftIndex += 1;
        rightIndex += 1;
      } else if (asFiniteTime(leftCue.start) < asFiniteTime(rightCue.start)) {
        pairs.push({ left: leftCue, right: null, leftIndex: leftIndex + 1, rightIndex: null, timed: true });
        leftIndex += 1;
      } else {
        pairs.push({ left: null, right: rightCue, leftIndex: null, rightIndex: rightIndex + 1, timed: true });
        rightIndex += 1;
      }
    } else if (leftCue) {
      pairs.push({ left: leftCue, right: null, leftIndex: leftIndex + 1, rightIndex: null, timed: true });
      leftIndex += 1;
    } else {
      pairs.push({ left: null, right: rightCue, leftIndex: null, rightIndex: rightIndex + 1, timed: true });
      rightIndex += 1;
    }
  }

  const maxUntimed = Math.max(leftUntimed.length, rightUntimed.length);
  for (let idx = 0; idx < maxUntimed; idx += 1) {
    const leftCue = leftUntimed[idx] || null;
    const rightCue = rightUntimed[idx] || null;
    pairs.push({
      left: leftCue,
      right: rightCue,
      leftIndex: leftCue ? leftTimed.length + idx + 1 : null,
      rightIndex: rightCue ? rightTimed.length + idx + 1 : null,
      timed: false,
    });
  }

  return pairs;
}

function comparisonRow(pair, { leftTrack, rightTrack, tracks, fps, dropFrame, checks }) {
  const left = cueView(pair.left, leftTrack, fps, dropFrame);
  const right = cueView(pair.right, rightTrack, fps, dropFrame);
  const rowTimed = pair.timed !== false && (left?.timed ?? right?.timed ?? true) !== false;
  const missing = !left || !right;
  const time = !missing && (
    left.timed !== right.timed
    || (left.timed && (
      subtitleFrameIndex(left.start, fps, dropFrame) !== subtitleFrameIndex(right.start, fps, dropFrame)
      || subtitleFrameIndex(left.end, fps, dropFrame) !== subtitleFrameIndex(right.end, fps, dropFrame)
    ))
  );
  const text = !missing && left.text !== right.text;
  const style = !missing
    ? styleDifference(pair.left, pair.right, tracks[leftTrack], tracks[rightTrack])
    : { changed: false, keys: [] };
  const raw = { missing, time, text, style: style.changed, styleKeys: style.keys };
  const active = {
    missing,
    time: checks.time && time,
    text: checks.text && text,
    style: checks.style && style.changed,
  };
  active.any = active.missing || active.time || active.text || active.style;
  return {
    left,
    right,
    leftIndex: pair.leftIndex,
    rightIndex: pair.rightIndex,
    timed: rowTimed,
    difference: { ...raw, any: raw.missing || raw.time || raw.text || raw.style },
    active,
  };
}

export function buildSubtitleComparisonPlan(snapshot = {}, selection = {}, options = {}) {
  const tracks = Array.isArray(snapshot.tracks) ? snapshot.tracks : [];
  const cues = Array.isArray(snapshot.cues) ? snapshot.cues : [];
  const fps = Number(snapshot.fps) || 30;
  const dropFrame = !!snapshot.dropFrame;
  const checks = normaliseChecks(selection.checks || options.checks);
  if (tracks.length === 0) {
    return {
      revision: options.revision ?? null,
      tracks: [],
      selection: null,
      checks,
      rows: [],
    };
  }

  const leftTrack = normaliseTrackIndex(selection.leftTrack, 0, tracks.length);
  const rightFallback = tracks.length > 1 ? 1 : 0;
  const rightTrack = normaliseTrackIndex(selection.rightTrack, rightFallback, tracks.length);
  const sortTrackCues = trackIndex => {
    const normalized = cues
      .filter(cue => (cue?.track || 0) === trackIndex)
      .map(normalizeCue)
      .filter(Boolean);
    const timed = normalized
      .filter(cue => cue.timed !== false)
      .sort((first, second) => asFiniteTime(first.start) - asFiniteTime(second.start));
    const untimed = normalized.filter(cue => cue.timed === false);
    return [...timed, ...untimed];
  };
  const leftCues = sortTrackCues(leftTrack);
  const rightCues = sortTrackCues(rightTrack);
  const tolerance = options.tolerance ?? SUBTITLE_COMPARE_TOLERANCE_SECONDS;
  const rows = pairSubtitleCues(leftCues, rightCues, tolerance)
    .map(pair => comparisonRow(pair, { leftTrack, rightTrack, tracks, fps, dropFrame, checks }));

  return {
    revision: options.revision ?? null,
    tracks: tracks.map((track, index) => ({ index, name: track?.name || `軌道 ${index + 1}` })),
    selection: { leftTrack, rightTrack },
    checks,
    rows,
    summary: {
      total: rows.length,
      missing: rows.filter(row => row.difference.missing).length,
      time: rows.filter(row => row.difference.time).length,
      text: rows.filter(row => row.difference.text).length,
      style: rows.filter(row => row.difference.style).length,
      active: rows.filter(row => row.active.any).length,
    },
  };
}

function cloneSnapshot(snapshot = {}) {
  return {
    tracks: Array.isArray(snapshot.tracks) ? snapshot.tracks.map(track => ({ ...track })) : [],
    cues: Array.isArray(snapshot.cues) ? snapshot.cues.map(cue => ({
      ...cue,
      ...(cue?.style ? { style: { ...cue.style } } : {}),
    })) : [],
    fps: snapshot.fps,
    dropFrame: !!snapshot.dropFrame,
  };
}

function usablePort(port = {}) {
  return {
    open: typeof port.open === 'function' ? port.open : () => {},
    sync: typeof port.sync === 'function' ? port.sync : () => {},
    close: typeof port.close === 'function' ? port.close : () => {},
  };
}

function failed(reason) {
  return { accepted: false, reason };
}

export function createSubtitleCompareSession({
  port,
  buildPlan = buildSubtitleComparisonPlan,
  onSeek = () => true,
  onMatchStyle = () => true,
  onMatchTime = () => true,
  onMatchText = () => true,
} = {}) {
  const bridge = usablePort(port);
  let isOpen = false;
  let revision = 0;
  let currentSnapshot = null;
  let selection = null;
  let currentPlan = null;

  function payload() {
    const plan = buildPlan(currentSnapshot, selection || {}, { revision });
    currentPlan = plan;
    selection = plan.selection ? { ...plan.selection, checks: { ...plan.checks } } : null;
    return { revision, plan };
  }

  function cueExists(cueId) {
    return typeof cueId === 'string' && currentSnapshot?.cues.some(cue => cue.id === cueId);
  }

  function open(snapshot, nextSelection) {
    currentSnapshot = cloneSnapshot(snapshot);
    selection = nextSelection || null;
    revision += 1;
    isOpen = true;
    bridge.open(payload());
    return true;
  }

  function remapTrackIndex(prevIndex, prevTracks, nextTracks) {
    if (!Array.isArray(prevTracks) || !Array.isArray(nextTracks) || prevTracks.length === nextTracks.length) return prevIndex;
    if (!Number.isInteger(prevIndex) || prevIndex < 0 || prevIndex >= prevTracks.length) return prevIndex;
    const target = prevTracks[prevIndex];
    if (!target) return prevIndex;
    // Match by track name order.
    const prevName = target.name || '';
    const sameNamePrevBefore = prevTracks.slice(0, prevIndex).filter(t => (t?.name || '') === prevName).length;
    let seen = 0;
    for (let i = 0; i < nextTracks.length; i++) {
      if ((nextTracks[i]?.name || '') === prevName) {
        if (seen === sameNamePrevBefore) return i;
        seen++;
      }
    }
    return Math.min(prevIndex, Math.max(0, nextTracks.length - 1));
  }

  function sync(snapshot) {
    if (!isOpen) return false;
    const prevTracks = currentSnapshot?.tracks || null;
    const nextSnapshot = cloneSnapshot(snapshot);
    if (selection && prevTracks && prevTracks.length !== nextSnapshot.tracks.length) {
      const nextLeft = remapTrackIndex(selection.leftTrack, prevTracks, nextSnapshot.tracks);
      let nextRight = remapTrackIndex(selection.rightTrack, prevTracks, nextSnapshot.tracks);
      if (nextSnapshot.tracks.length >= 2 && nextLeft === nextRight) {
        nextRight = nextLeft === 0 ? 1 : 0;
      }
      selection = { ...selection, leftTrack: nextLeft, rightTrack: nextRight };
    }
    currentSnapshot = nextSnapshot;
    revision += 1;
    bridge.sync(payload());
    return true;
  }

  function close() {
    if (!isOpen) return false;
    isOpen = false;
    currentSnapshot = null;
    selection = null;
    currentPlan = null;
    bridge.close();
    return true;
  }

  function handleCommand(command) {
    if (!isOpen) return failed('closed');
    if (!command || typeof command !== 'object') return failed('invalid-command');
    if (command.revision !== revision) return failed('stale-revision');

    if (command.type === 'select') {
      selection = {
        leftTrack: command.leftTrack,
        rightTrack: command.rightTrack,
        checks: command.checks,
      };
      bridge.sync(payload());
      return { accepted: true, revision };
    }

    if (command.type === 'seek') {
      if (!cueExists(command.cueId)) return failed('unknown-cue');
      // 選軌也會改變顯示列，但不遞增 revision，讓同一批快速選取仍可連續送出。
      // 因此除了快照 revision，操作還須核對目前計畫中的列與配對。
      const matchedRow = currentPlan?.rows.find(row => row.left?.id === command.cueId || row.right?.id === command.cueId);
      if (!matchedRow) return failed('stale-row');
      const matchedCue = matchedRow.left?.id === command.cueId ? matchedRow.left : matchedRow.right;
      return onSeek({ cueId: command.cueId, timed: matchedCue?.timed !== false, revision }) === false
        ? failed('seek-rejected')
        : { accepted: true, revision };
    }

    if (command.type === 'match-style') {
      if (!cueExists(command.targetCueId) || !cueExists(command.sourceCueId)) return failed('unknown-cue');
      if (!currentPlan?.rows.some(row =>
        (row.left?.id === command.targetCueId && row.right?.id === command.sourceCueId)
        || (row.right?.id === command.targetCueId && row.left?.id === command.sourceCueId)))
        return failed('stale-pair');
      return onMatchStyle({ targetCueId: command.targetCueId, sourceCueId: command.sourceCueId, revision }) === false
        ? failed('match-style-rejected')
        : { accepted: true, revision };
    }

    if (command.type === 'match-time') {
      if (!cueExists(command.targetCueId) || !cueExists(command.sourceCueId)) return failed('unknown-cue');
      const matchedRow = currentPlan?.rows.find(row =>
        (row.left?.id === command.targetCueId && row.right?.id === command.sourceCueId)
        || (row.right?.id === command.targetCueId && row.left?.id === command.sourceCueId));
      if (!matchedRow) return failed('stale-pair');
      const sourceCue = matchedRow.left?.id === command.sourceCueId ? matchedRow.left : matchedRow.right;
      if (!sourceCue || sourceCue.timed === false) return failed('untimed-source');
      return onMatchTime({ targetCueId: command.targetCueId, sourceCueId: command.sourceCueId, revision }) === false
        ? failed('match-time-rejected')
        : { accepted: true, revision };
    }

    if (command.type === 'match-text') {
      if (!cueExists(command.targetCueId) || !cueExists(command.sourceCueId)) return failed('unknown-cue');
      if (!currentPlan?.rows.some(row =>
        (row.left?.id === command.targetCueId && row.right?.id === command.sourceCueId)
        || (row.right?.id === command.targetCueId && row.left?.id === command.sourceCueId)))
        return failed('stale-pair');
      return onMatchText({ targetCueId: command.targetCueId, sourceCueId: command.sourceCueId, revision }) === false
        ? failed('match-text-rejected')
        : { accepted: true, revision };
    }

    return failed('unknown-command');
  }

  return {
    open,
    sync,
    close,
    handleCommand,
    isOpen: () => isOpen,
    revision: () => revision,
  };
}

let activeSession = null;

export function configureSubtitleCompareSession(options) {
  activeSession = createSubtitleCompareSession(options);
  return activeSession;
}

export function openSubtitleCompareSession(snapshot, selection) {
  return activeSession?.open(snapshot, selection) || false;
}

export function syncSubtitleCompareSession(snapshot) {
  return activeSession?.sync(snapshot) || false;
}

export function closeSubtitleCompareSession() {
  return activeSession?.close() || false;
}

export function handleSubtitleCompareCommand(command) {
  return activeSession?.handleCommand(command) || failed('unavailable');
}
