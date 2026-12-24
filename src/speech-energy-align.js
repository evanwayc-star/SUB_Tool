/* ==============================================================================
   SUB Tool — 離線語音能量包絡與說話起訖自動對齊引擎 ("src/speech-energy-align.js")
   ==============================================================================
   純本地、免連網：直接利用時間軸已備妥的 100 Hz 音訊波形極值（優先採用已分離之
   vocals 人聲波形，其次採用使用者選取的對白聲道或 MIX 混音），以局部自適應底噪與
   雙門檻遲滯（Hysteresis VAD）偵測說話起音（Onset）與收音（Offset）：
     1. 支援批次對齊（已選取／當前軌道／全部軌道）：開口前預留 N 格、收尾後延 M 格。
     2. 內建閱讀速度保護：收緊尾端靜音時自動保留符合目標 CPS 與最短顯示格數的閱讀時間。
     3. 內建切鏡與鄰句防撞保護：絕不與前後句重疊，亦不跨越已偵測之切鏡安全邊界。
     4. 支援即時 I／O 聽打反應延遲補償：聽見開口按下 I 時自動回溯至起音前 N 格。
   ============================================================================== */

import { State } from './state.js';
import { getExactFps, snapTimeToFrame } from './time.js';
import { Seq } from './sequence.js';
import { sourceTime } from './sequence-time.js';
import { assetRange } from './external-audio.js';
import { countSubtitleVisibleChars } from './subtitle-audit.js';
import { normalizeShotChangeQcRules } from './scene-cuts.js';
import audioGroups from '../shared/audio-groups.cjs';

const { computeProjectMonitorMap } = audioGroups;

export const SPEECH_ENVELOPE_HZ = 100;

export function normalizeSpeechAlignRules(raw = State) {
  const clampInt = (val, min, max, def) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  return {
    ioSnap: Boolean(raw?.speechIoSnap),
    rangeFrames: clampInt(raw?.speechSnapRangeFrames, 4, 36, 12),
    leadInFrames: clampInt(raw?.speechLeadInFrames, 0, 8, 2),
    tailOutFrames: clampInt(raw?.speechTailOutFrames, 0, 12, 4),
  };
}

function isSourceAudibleInProject(sourceId, audioProject) {
  if (!sourceId || !audioProject || typeof audioProject !== 'object') return true;
  const buses = Array.isArray(audioProject.buses) ? audioProject.buses : [];
  if (!buses.length) return true;
  const map = audioProject.sourceMaps?.[sourceId];
  if (!map || typeof map !== 'object') return true;
  const routedBusIds = new Set();
  let hasSchema = false;
  if (Array.isArray(map.channels)) {
    hasSchema = map.channels.length > 0;
    for (const ch of map.channels) {
      if (!ch || ch.enabled === false || Number(ch.gain ?? 1) <= 0) continue;
      if (Array.isArray(ch.busIds)) {
        for (const bid of ch.busIds) if (bid) routedBusIds.add(String(bid));
      }
    }
  } else if (map.routes && typeof map.routes === 'object') {
    hasSchema = true;
    for (const bid of Object.values(map.routes).flat()) if (bid) routedBusIds.add(String(bid));
  }
  if (!hasSchema) return true;
  if (!routedBusIds.size) return false;
  const monitorMap = computeProjectMonitorMap(audioProject);
  for (const bid of routedBusIds) {
    if (monitorMap.get(bid)?.audible) return true;
  }
  return false;
}

/**
 * 將時間軸區段 [startSec, endSec] 內所有有效音訊片段合稱為 100 Hz 振幅能量包絡。
 */
export function buildTimelineEnergyEnvelope({
  clips = State.clips,
  externalAudioSources = [],
  audioProject = State.audioProject,
  getPeaksForSource,
  resolution = SPEECH_ENVELOPE_HZ,
  startSec = 0,
  endSec = 0,
} = {}) {
  const baseSec = Math.max(0, Math.floor(Number(startSec) || 0));
  const stopSec = Math.max(baseSec, Math.ceil(Number(endSec) || 0));
  const bucketCount = Math.max(0, Math.ceil((stopSec - baseSec) * resolution));
  const envelope = new Float32Array(bucketCount);
  if (!bucketCount || typeof getPeaksForSource !== 'function') {
    return { envelope, startSec: baseSec, resolution, hasSignal: false };
  }

  let hasSignal = false;

  const accumulatePlacement = (tStart, tEnd, mapToSourceSec, peaksInfo) => {
    const peaks = peaksInfo?.peaks;
    const srcRes = Number(peaksInfo?.resolution) > 0 ? Number(peaksInfo.resolution) : resolution;
    if (!(peaks instanceof Float32Array) || peaks.length < 2) return;
    const totalSrcBuckets = peaks.length >> 1;
    const b0 = Math.max(0, Math.floor((Math.max(baseSec, tStart) - baseSec) * resolution));
    const b1 = Math.min(bucketCount, Math.ceil((Math.min(stopSec, tEnd) - baseSec) * resolution));
    for (let b = b0; b < b1; b++) {
      const timelineT = baseSec + (b + 0.5) / resolution;
      if (timelineT < tStart || timelineT > tEnd) continue;
      const srcT = mapToSourceSec(timelineT);
      if (!Number.isFinite(srcT) || srcT < 0) continue;
      const sb = Math.floor(srcT * srcRes);
      if (sb < 0 || sb >= totalSrcBuckets) continue;
      const mn = Math.abs(peaks[sb * 2]);
      const mx = Math.abs(peaks[sb * 2 + 1]);
      const amp = mx > mn ? mx : mn;
      if (amp > 0) hasSignal = true;
      if (amp > envelope[b]) envelope[b] = amp;
    }
  };

  if (Array.isArray(clips)) {
    for (const clip of clips) {
      if (!clip || clip.type === 'image' || clip.audioDetached || clip.muted || clip.hasAudio === false) continue;
      const srcId = clip.audioSourceId ?? clip.audioSrc ?? null;
      if (srcId && !isSourceAudibleInProject(srcId, audioProject)) continue;
      const cStart = Math.max(0, Number(clip.offset) || 0);
      const cLen = Seq.len(clip);
      if (!(cLen > 0)) continue;
      const cEnd = cStart + cLen;
      if (cEnd <= baseSec || cStart >= stopSec) continue;
      const peaksInfo = getPeaksForSource(clip, false);
      if (!peaksInfo?.peaks) continue;
      accumulatePlacement(cStart, cEnd, t => sourceTime(t, clip), peaksInfo);
    }
  }

  if (Array.isArray(externalAudioSources)) {
    for (const asset of externalAudioSources) {
      if (!asset || asset.enabled === false || asset.muted || Number(asset.gain ?? 1) <= 0) continue;
      const srcId = asset.audioSourceId ?? asset.audioSrc ?? asset.id ?? null;
      if (srcId && !isSourceAudibleInProject(srcId, audioProject)) continue;
      const range = assetRange(asset);
      if (!(range.length > 0)) continue;
      const aStart = range.offset;
      const aEnd = aStart + range.length;
      if (aEnd <= baseSec || aStart >= stopSec) continue;
      const peaksInfo = getPeaksForSource(asset, true);
      if (!peaksInfo?.peaks) continue;
      accumulatePlacement(aStart, aEnd, t => {
        const elapsed = (t - range.offset) * range.speed;
        return range.reverse ? range.out - elapsed : range.in + elapsed;
      }, peaksInfo);
    }
  }

  return { envelope, startSec: baseSec, resolution, hasSignal };
}

function smoothEnvelope3(envelope) {
  const n = envelope.length;
  const out = new Float32Array(n);
  if (!n) return out;
  if (n === 1) { out[0] = envelope[0]; return out; }
  out[0] = (envelope[0] * 2 + envelope[1]) / 3;
  for (let i = 1; i < n - 1; i++) {
    out[i] = (envelope[i - 1] + envelope[i] * 2 + envelope[i + 1]) * 0.25;
  }
  out[n - 1] = (envelope[n - 2] + envelope[n - 1] * 2) / 3;
  return out;
}

function computeLocalThresholds(smooth, bFrom, bTo) {
  const lo = Math.max(0, bFrom);
  const hi = Math.min(smooth.length, bTo);
  const count = hi - lo;
  if (count < 6) return null;
  const sorted = Array.from(smooth.subarray(lo, hi)).sort((a, b) => a - b);
  const p20 = sorted[Math.floor((count - 1) * 0.20)];
  const p96 = sorted[Math.floor((count - 1) * 0.96)];
  if (p96 < 0.014 || p96 < Math.max(0.014, p20 * 2.05)) return null;
  const span = p96 - p20;
  return {
    noiseFloor: p20,
    speechPeak: p96,
    onsetThresh: p20 + span * 0.28,
    sustainThresh: p20 + span * 0.20,
  };
}

function detectOnsetFrameNear({
  smooth,
  envelopeStartSec,
  resolution,
  exactFps,
  anchorFrame,
  minSearchFrame,
  maxSearchFrame,
  thresholds,
}) {
  const n = smooth.length;
  const bucketAtFrame = f => Math.round((f / exactFps - envelopeStartSec) * resolution);
  const frameAtBucket = b => Math.round((envelopeStartSec + b / resolution) * exactFps);

  const bAnchor = Math.max(0, Math.min(n - 1, bucketAtFrame(anchorFrame)));
  const bMin = Math.max(0, Math.min(n - 1, bucketAtFrame(minSearchFrame)));
  const bMax = Math.max(0, Math.min(n - 1, bucketAtFrame(maxSearchFrame)));
  if (bMax <= bMin) return null;

  const isActive = b => b >= 0 && b < n && smooth[b] >= thresholds.sustainThresh;

  // 情況 A：打點落在說話途中（例如聽打反應延遲 100–350ms）→ 往前找該句真正的開口起音點
  if (isActive(bAnchor) || (bAnchor > bMin && isActive(bAnchor - 1))) {
    let cur = isActive(bAnchor) ? bAnchor : bAnchor - 1;
    while (cur > bMin) {
      if (isActive(cur - 1)) {
        cur--;
      } else if (cur - 2 >= bMin && isActive(cur - 2) && smooth[cur - 1] >= thresholds.sustainThresh * 0.75) {
        // 吸收子音爆破前 10ms 微小能量凹陷
        cur -= 2;
      } else {
        break;
      }
    }
    // 若一路貼到底仍全是高能量，代表處於長句中間或連續背景音，不亂拉動起點
    if (cur <= bMin && bMin > 0 && isActive(bMin - 1)) return null;
    return frameAtBucket(cur);
  }

  // 情況 B：打點落在開口前的靜音區 → 往後搜尋搜尋窗內第一個穩定起音點
  for (let b = bAnchor; b <= bMax; b++) {
    if (smooth[b] >= thresholds.onsetThresh && (b + 1 >= n || smooth[b + 1] >= thresholds.sustainThresh)) {
      // 往回微調 1 桶捕捉氣音／輕子音起頭
      const onsetB = (b > bAnchor && smooth[b - 1] >= thresholds.sustainThresh) ? b - 1 : b;
      return frameAtBucket(onsetB);
    }
  }
  return null;
}

function detectOffsetFrameNear({
  smooth,
  envelopeStartSec,
  resolution,
  exactFps,
  anchorFrame,
  minSearchFrame,
  maxSearchFrame,
  thresholds,
}) {
  const n = smooth.length;
  const bucketAtFrame = f => Math.round((f / exactFps - envelopeStartSec) * resolution);
  const frameAtBucket = b => Math.round((envelopeStartSec + (b + 1) / resolution) * exactFps);

  const bAnchor = Math.max(0, Math.min(n - 1, bucketAtFrame(anchorFrame)));
  const bMin = Math.max(0, Math.min(n - 1, bucketAtFrame(minSearchFrame)));
  const bMax = Math.max(0, Math.min(n - 1, bucketAtFrame(maxSearchFrame)));
  if (bMax <= bMin) return null;

  const isActive = b => b >= 0 && b < n && smooth[b] >= thresholds.sustainThresh;

  // 情況 A：終點壓在說話途中（提早收點截斷尾字）→ 往後延伸至話尾結束
  if (isActive(bAnchor) || (bAnchor + 1 <= bMax && isActive(bAnchor + 1))) {
    let cur = isActive(bAnchor) ? bAnchor : bAnchor + 1;
    while (cur < bMax) {
      if (isActive(cur + 1)) {
        cur++;
      } else {
        // 容許最多 3 桶（30ms）的詞尾塞音短暫閉合
        let bridged = -1;
        for (let gap = 2; gap <= 4 && cur + gap <= bMax; gap++) {
          if (isActive(cur + gap)) { bridged = cur + gap; break; }
        }
        if (bridged >= 0) cur = bridged;
        else break;
      }
    }
    if (cur >= bMax && bMax + 1 < n && isActive(bMax + 1)) return null;
    return { speechEndFrame: frameAtBucket(cur), extending: true };
  }

  // 情況 B：終點落在說話結束後的靜音拖尾 → 往回找最後一個穩定發聲桶
  for (let b = bAnchor; b >= bMin; b--) {
    if (isActive(b) && (b === 0 || isActive(b - 1))) {
      return { speechEndFrame: frameAtBucket(b), extending: false };
    }
  }
  return null;
}

/**
 * 規劃多句字幕的離線語音能量起訖對齊（純函式，不直接變動原 cues）。
 */
export function planSpeechEnergyAlignments({
  cues = [],
  envelope,
  envelopeStartSec = 0,
  resolution = SPEECH_ENVELOPE_HZ,
  fps = State.fps,
  dropFrame = State.dropFrame,
  cutTimes = [],
  rules = State,
  shotQcRules = State,
  minReadableFrames = State.checkMinFrames ?? 15,
  maxCps = State.checkCpsLimit ?? 15,
} = {}) {
  if (!Array.isArray(cues) || !cues.length || !(envelope instanceof Float32Array) || envelope.length < 6) {
    return { updates: [], skipped: 0, noSignal: cues?.length || 0 };
  }

  const exactFps = getExactFps(fps || 24);
  const spRules = normalizeSpeechAlignRules(rules);
  const qcRules = normalizeShotChangeQcRules(shotQcRules);
  const cutFrames = Array.isArray(cutTimes)
    ? cutTimes.filter(t => Number.isFinite(t) && t > 0).map(t => Math.round(t * exactFps)).sort((a, b) => a - b)
    : [];

  const smooth = smoothEnvelope3(envelope);
  const minFramesFloor = Math.max(2, Math.min(60, Math.round(Number(minReadableFrames) || 15)));
  const cpsCeiling = Math.max(0, Number(maxCps) || 0);

  // 依軌道分組，確保鄰句防重疊邊界只看同一字幕軌
  const byTrack = new Map();
  for (const c of cues) {
    if (!c || c.timed === false || !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end <= c.start) continue;
    const tk = c.track || 0;
    if (!byTrack.has(tk)) byTrack.set(tk, []);
    byTrack.get(tk).push(c);
  }

  // 同軌所有現存字幕（包含未選取的鄰句）也必須納入防撞邊界！
  const allTrackCues = new Map();
  const universe = Array.isArray(State?.cues) && State.cues.length ? State.cues : cues;
  for (const c of universe) {
    if (!c || c.timed === false || !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end <= c.start) continue;
    const tk = c.track || 0;
    if (!allTrackCues.has(tk)) allTrackCues.set(tk, []);
    allTrackCues.get(tk).push(c);
  }
  for (const list of allTrackCues.values()) {
    list.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  const selectedSet = new Set(cues.map(c => c?.id).filter(Boolean));
  const updates = [];
  let skipped = 0;
  let noSignal = 0;

  for (const [tk, trackList] of allTrackCues.entries()) {
    if (!byTrack.has(tk)) continue;
    let prevCommittedEndFrame = 0;

    for (let i = 0; i < trackList.length; i++) {
      const cue = trackList[i];
      const startFrame = Math.round(cue.start * exactFps);
      const endFrame = Math.round(cue.end * exactFps);
      const isTarget = selectedSet.has(cue.id) || cues.includes(cue);
      if (!isTarget) {
        prevCommittedEndFrame = Math.max(prevCommittedEndFrame, endFrame);
        continue;
      }

      const nextCue = trackList[i + 1] || null;
      const nextStartFrame = nextCue ? Math.round(nextCue.start * exactFps) : Infinity;

      const ctxStartB = Math.floor((Math.max(0, cue.start - 0.9) - envelopeStartSec) * resolution);
      const ctxEndB = Math.ceil((cue.end + 0.9 - envelopeStartSec) * resolution);
      const thresholds = computeLocalThresholds(smooth, ctxStartB, ctxEndB);
      if (!thresholds) {
        noSignal++;
        prevCommittedEndFrame = Math.max(prevCommittedEndFrame, endFrame);
        continue;
      }

      let nextStart = startFrame;
      let nextEnd = endFrame;
      let startChanged = false;
      let endChanged = false;

      // 1. 起點對齊說話起音（開口前預留 leadInFrames）
      const minInSearch = Math.max(prevCommittedEndFrame, startFrame - spRules.rangeFrames);
      const maxInSearch = Math.min(endFrame - 2, startFrame + spRules.rangeFrames);
      const onsetFrame = detectOnsetFrameNear({
        smooth,
        envelopeStartSec,
        resolution,
        exactFps,
        anchorFrame: startFrame,
        minSearchFrame: minInSearch,
        maxSearchFrame: maxInSearch,
        thresholds,
      });

      if (onsetFrame !== null) {
        let candStart = Math.max(prevCommittedEndFrame, onsetFrame - spRules.leadInFrames);
        // 切鏡邊界保護：開口前預留格不可倒跨進上一個鏡頭
        for (const cf of cutFrames) {
          if (onsetFrame >= cf && candStart < cf + qcRules.inGapFrames) {
            candStart = cf + qcRules.inGapFrames;
          }
        }
        if (candStart >= prevCommittedEndFrame && candStart <= endFrame - 2 && candStart !== startFrame) {
          nextStart = candStart;
          startChanged = true;
        }
      }

      // 2. 終點對齊說話收音（句內回溯話尾並套用後延 tailOutFrames，同時保護最低閱讀時長與 CPS）
      const minOutSearch = nextStart + 2;
      const maxOutSearch = Math.min(
        Number.isFinite(nextStartFrame) ? nextStartFrame : endFrame + spRules.rangeFrames,
        endFrame + spRules.rangeFrames,
      );
      const offsetHit = detectOffsetFrameNear({
        smooth,
        envelopeStartSec,
        resolution,
        exactFps,
        anchorFrame: endFrame,
        minSearchFrame: minOutSearch,
        maxSearchFrame: maxOutSearch,
        thresholds,
      });

      if (offsetHit !== null) {
        let candEnd = offsetHit.speechEndFrame + spRules.tailOutFrames;
        if (!offsetHit.extending && candEnd < endFrame) {
          // 收緊尾端靜音時，確保縮短後不會違反最短顯示格數與目標閱讀速度 CPS
          const chars = countSubtitleVisibleChars(cue.text || '');
          const cpsRequiredFrames = (cpsCeiling > 0 && chars > 0)
            ? Math.ceil((chars / cpsCeiling) * exactFps)
            : 0;
          const holdFloor = Math.max(minFramesFloor, cpsRequiredFrames);
          candEnd = Math.max(candEnd, Math.min(endFrame, nextStart + holdFloor));
        }
        if (Number.isFinite(nextStartFrame)) {
          candEnd = Math.min(nextStartFrame, candEnd);
        }
        // 切鏡邊界保護：收尾後延不可跨過切鏡進入下一鏡危險區
        for (const cf of cutFrames) {
          if (offsetHit.speechEndFrame <= cf && candEnd > cf - qcRules.outGapFrames) {
            candEnd = Math.max(nextStart + 2, cf - qcRules.outGapFrames);
          }
        }
        if (candEnd >= nextStart + 2 && (!Number.isFinite(nextStartFrame) || candEnd <= nextStartFrame) && candEnd !== endFrame) {
          nextEnd = candEnd;
          endChanged = true;
        }
      }

      if (startChanged || endChanged) {
        const snappedStart = startChanged ? snapTimeToFrame(nextStart / exactFps, fps, dropFrame) : cue.start;
        const snappedEnd = endChanged ? snapTimeToFrame(nextEnd / exactFps, fps, dropFrame) : cue.end;
        if (snappedEnd > snappedStart + (1.5 / exactFps)
          && (Math.abs(snappedStart - cue.start) > 1e-6 || Math.abs(snappedEnd - cue.end) > 1e-6)) {
          updates.push({
            cueId: cue.id,
            start: snappedStart,
            end: snappedEnd,
          });
          prevCommittedEndFrame = Math.max(prevCommittedEndFrame, nextEnd);
          continue;
        }
        skipped++;
      }
      prevCommittedEndFrame = Math.max(prevCommittedEndFrame, endFrame);
    }
  }

  return { updates, skipped, noSignal };
}

/**
 * 單點即時聽打吸附（供按 I／O 打點時回溯起音或貼齊話尾）。
 */
export function snapSinglePointToSpeech({
  edge = 'in',
  rawFrameTime,
  minTime = 0,
  maxTime = Infinity,
  envelope,
  envelopeStartSec = 0,
  resolution = SPEECH_ENVELOPE_HZ,
  fps = State.fps,
  dropFrame = State.dropFrame,
  rules = State,
} = {}) {
  const fallback = { time: rawFrameTime, snappedToSpeech: false };
  if (!(envelope instanceof Float32Array) || envelope.length < 6 || !Number.isFinite(rawFrameTime)) {
    return fallback;
  }
  const exactFps = getExactFps(fps || 24);
  const spRules = normalizeSpeechAlignRules(rules);
  const smooth = smoothEnvelope3(envelope);
  const ctxStartB = Math.floor((Math.max(0, rawFrameTime - 1.6) - envelopeStartSec) * resolution);
  const ctxEndB = Math.ceil((rawFrameTime + 1.6 - envelopeStartSec) * resolution);
  const thresholds = computeLocalThresholds(smooth, ctxStartB, ctxEndB);
  if (!thresholds) return fallback;

  const anchorFrame = Math.round(rawFrameTime * exactFps);
  const minBoundFrame = Math.max(0, Math.ceil((Number(minTime) || 0) * exactFps));
  const maxBoundFrame = Number.isFinite(maxTime) ? Math.floor(maxTime * exactFps) : anchorFrame + spRules.rangeFrames;

  if (edge === 'in') {
    // 聽打按 I 最常見為聽見開口後延遲 3–10 格才按下，回溯最多 rangeFrames，往後僅微調 6 格
    const onsetFrame = detectOnsetFrameNear({
      smooth,
      envelopeStartSec,
      resolution,
      exactFps,
      anchorFrame,
      minSearchFrame: Math.max(minBoundFrame, anchorFrame - spRules.rangeFrames),
      maxSearchFrame: Math.min(maxBoundFrame, anchorFrame + Math.min(6, spRules.rangeFrames)),
      thresholds,
    });
    if (onsetFrame === null) return fallback;
    const targetFrame = Math.max(minBoundFrame, Math.min(maxBoundFrame, onsetFrame - spRules.leadInFrames));
    const snapped = snapTimeToFrame(targetFrame / exactFps, fps, dropFrame);
    return { time: snapped, snappedToSpeech: Math.abs(snapped - rawFrameTime) > 1e-6 };
  }

  if (edge === 'out') {
    const offsetHit = detectOffsetFrameNear({
      smooth,
      envelopeStartSec,
      resolution,
      exactFps,
      anchorFrame,
      minSearchFrame: Math.max(minBoundFrame, anchorFrame - Math.min(8, spRules.rangeFrames)),
      maxSearchFrame: Math.min(maxBoundFrame, anchorFrame + spRules.rangeFrames),
      thresholds,
    });
    if (offsetHit === null) return fallback;
    const targetFrame = Math.max(minBoundFrame, Math.min(maxBoundFrame, offsetHit.speechEndFrame + spRules.tailOutFrames));
    const snapped = snapTimeToFrame(targetFrame / exactFps, fps, dropFrame);
    return { time: snapped, snappedToSpeech: Math.abs(snapped - rawFrameTime) > 1e-6 };
  }

  return fallback;
}
