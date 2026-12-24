import { createDeliveryList, formatSplitDeliveryName, projectTagFrom } from './delivery-list.js';
import { composeDeliveryAudioPlan, planExportSegments, sliceFrozenSubmission } from './export-job-engine.js';
import { renderASS } from './formats.js';
import { ASS_PLAY_RES, assPlayResX } from './substyle.js';
import { getExactFps, secToEncore, snapTimeToFrame, SUBTITLE_FRAME_TOLERANCE_SEC } from './time.js';
import { normalizeDeliveryChapters } from '../shared/delivery-chapters.cjs';
import { getNoteCategoryMeta } from './note-categories.js';

let nextDeliveryRequest = 0;
const deliveryRequestId = () => `delivery-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${++nextDeliveryRequest}`}`;

/* A delivery submission owns the whole asynchronous attempt. The dialog edits
   the existing DeliveryList, but never implements snapshot, conflict, receipt
   or ACK ordering. Directory/queue effects are the desktop adapter; tests use
   the same interface with deferred local adapters. */

export function freezeExportSubmission(snapshot, {
  cues = [], tracks = [], notes = [], fps = 25, dropFrame = false,
  backgroundLayouts = {},
  mediaName = '', canvasW = 1920, canvasH = 1080,
  audioProject = null, defaultAudioLayout = {}, hasCustomRange = false,
} = {}) {
  if (!snapshot) return null;
  return structuredClone({
    ...snapshot, cues, tracks, notes, backgroundLayouts, fps, dropFrame, mediaName,
    canvasW, canvasH, audioProject, defaultAudioLayout, hasCustomRange,
  });
}

export function formatOverwriteConfirmation(paths) {
  return `硬碟上已存在同名檔案：\n${paths.join('\n')}\n\n確定要直接覆蓋並繼續匯出嗎？`;
}

export function exportSourceError(project) {
  if (project?.unresolvedClips?.length) return `尚有未完成復原的影片或圖片：${project.unresolvedClips.map(item => item.name).join('、')}。請等待復原完成或重新連結來源檔。`;
  if (project?.audioPlan?.unresolvedSources?.length) return `找不到可供匯出的音訊母素材：${project.audioPlan.unresolvedSources.map(item => item.name).join('、')}。請重新連結來源檔。`;
  return null;
}

export function subtitleCuesForSubmission(submission, subtitleSelection = 'visible') {
  if (submission?.audioOnly || subtitleSelection === 'none') return [];
  const expIn = submission?.timelineStart != null ? submission.timelineStart : 0;
  const duration = Number(submission?.duration);
  const clipDuration = Number.isFinite(duration) && duration >= 0 ? duration : Infinity;
  const tracks = Array.isArray(submission?.tracks) ? submission.tracks : [];
  const explicitSet = Array.isArray(subtitleSelection)
    ? new Set(subtitleSelection.map(Number).filter(n => Number.isInteger(n) && n >= 0))
    : null;
  function projectBoundary(value) {
    const seconds = Number(value);
    const snapped = snapTimeToFrame(seconds, submission?.fps);
    return Math.abs(seconds - snapped) <= SUBTITLE_FRAME_TOLERANCE_SEC ? snapped : seconds;
  }
  const cues = [];
  for (const cue of Array.isArray(submission?.cues) ? submission.cues : []) {
    if (!cue || cue.timed === false) continue;
    const track = Number.isInteger(cue.track) ? cue.track : 0;
    if (explicitSet) {
      if (!explicitSet.has(track)) continue;
    } else if (tracks[track]?.visible === false) {
      continue;
    }
    const start = Math.max(0, projectBoundary(cue.start) - expIn);
    const end = Math.min(clipDuration, projectBoundary(cue.end) - expIn);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) cues.push({...cue, start, end});
  }
  return cues;
}

export function burnedSubtitleTrackNames(tracks, cues = null, subtitleSelection = 'visible') {
  if (subtitleSelection === 'none') return [];
  const list = Array.isArray(tracks) ? tracks : [];
  const explicitSet = Array.isArray(subtitleSelection)
    ? new Set(subtitleSelection.map(Number).filter(n => Number.isInteger(n) && n >= 0))
    : null;
  const includedTracks = Array.isArray(cues)
    ? new Set(cues.map(cue => Number.isInteger(cue?.track) ? cue.track : 0))
    : null;
  const lastTrack = includedTracks?.size ? Math.max(...includedTracks) : list.length - 1;
  return Array.from({ length: Math.max(list.length, lastTrack + 1) }, (_, index) => {
    if (includedTracks && !includedTracks.has(index)) return null;
    if (explicitSet && !explicitSet.has(index)) return null;
    const track = list[index];
    if (!explicitSet && track?.visible === false) return null;
    return track?.name || `軌道 ${index + 1}`;
  }).filter(Boolean);
}

export function chaptersForSubmission(submission, { chapterNotes = false, format = 'h264' } = {}) {
  const chapters = [];
  const start = Number(submission?.timelineStart) || 0;
  const duration = Number(submission?.duration);
  if (chapterNotes) {
    for (const note of submission?.notes || []) {
      if (Number.isFinite(note?.time) && note.time >= start && note.time < start + duration) {
        const prefix = getNoteCategoryMeta(note?.category).chapterPrefix;
        chapters.push({ start: note.time - start, title: `${prefix}：${String(note.text || '').trim() || '未填寫內容'}`, kind: 'note' });
      }
    }
  }
  return normalizeDeliveryChapters(chapters, duration, format);
}

function burnSubtitlesForRate(cues, submission, fps, subtitleSelection = 'visible') {
  const fieldsPerSecond = 2 * getExactFps(fps);
  const field = seconds => Math.ceil(seconds * fieldsPerSecond - 1e-6) / 100;
  const events = cues.map(cue => ({...cue, start: field(cue.start), end: field(cue.end)}))
    .filter(cue => cue.end > cue.start);
  if (!events.length) return null;
  // 若使用者對單一交付列顯式指定字幕軌，renderASS 仍須視為可見，不受時間軸眼睛開關阻擋。
  const explicitTracks = Array.isArray(subtitleSelection)
    ? (submission?.tracks || []).map((t, idx) => ({ ...t, visible: subtitleSelection.includes(idx) }))
    : submission?.tracks;
  const assText = renderASS(events, {
    fps: submission?.fps, tracks: explicitTracks,
    dropFrame: submission?.dropFrame, backgroundLayouts: submission?.backgroundLayouts,
    vww: assPlayResX(submission?.canvasW, submission?.canvasH), vwh: ASS_PLAY_RES.y,
  });
  return /\nDialogue:/.test(assText) ? assText : null;
}

function buildSingleSubmissionJobs(submission, list, { outputNameForRow = null } = {}) {
  const expIn = submission.timelineStart != null ? submission.timelineStart : 0;
  const defaultCues = subtitleCuesForSubmission(submission, 'visible');
  const cuesCache = new Map([['visible', defaultCues]]);
  const assCache = new Map();
  const selectionKey = sel => sel === 'none' ? 'none' : Array.isArray(sel) ? `idx:${sel.join(',')}` : 'visible';
  const getRowSubtitles = (row, fps) => {
    const sel = row?.subtitleSelection ?? 'visible';
    const sKey = selectionKey(sel);
    if (!cuesCache.has(sKey)) cuesCache.set(sKey, subtitleCuesForSubmission(submission, sel));
    const cues = cuesCache.get(sKey);
    const cacheKey = `${sKey}|${fps}`;
    if (!assCache.has(cacheKey)) {
      assCache.set(cacheKey, burnSubtitlesForRate(cues, submission, fps, sel));
    }
    const assText = assCache.get(cacheKey);
    return {
      assText,
      assTiming: assText ? 'output-fields' : null,
      subtitleTracks: burnedSubtitleTrackNames(submission.tracks, cues, sel),
    };
  };
  const jobs = list.toJobs({
    clips: submission.clips, videoTracks: submission.videoTracks, duration: submission.duration,
    subtitleTracks: burnedSubtitleTrackNames(submission.tracks, defaultCues),
    subtitlesForRow: getRowSubtitles,
    timelineStartTimecode: secToEncore(expIn, submission.fps, submission.dropFrame),
    timecodeForFps: fps => secToEncore(expIn, fps, submission.dropFrame),
    composeAudioPlan: composeDeliveryAudioPlan, compiledAudioPlan: submission.audioPlan,
    chaptersForRow: row => chaptersForSubmission(submission, row),
    ...(outputNameForRow ? { outputNameForRow } : {}),
  });
  return jobs;
}

function buildExportJobEntries(submission, list) {
  const mode = typeof list.splitMode === 'function' ? list.splitMode() : 'full';
  if (mode === 'full') {
    const jobs = buildSingleSubmissionJobs(submission, list);
    const countsByRow = new Map();
    const mapped = jobs.map((job, idx) => {
      const rowIndex = Number.isInteger(job._deliveryRowIndex) ? job._deliveryRowIndex : idx;
      const cleanJob = { ...job };
      delete cleanJob._deliveryRowIndex;
      const groupSeq = countsByRow.get(rowIndex) || 0;
      countsByRow.set(rowIndex, groupSeq + 1);
      return { job: cleanJob, rowIndex, segmentIndex: groupSeq };
    });
    return mapped.map(item => ({ ...item, segmentCount: countsByRow.get(item.rowIndex) || 1 }));
  }
  const segments = planExportSegments(submission, mode);
  const perSegmentJobs = segments.map((seg, segIndex) => {
    const segSub = sliceFrozenSubmission(submission, seg);
    return buildSingleSubmissionJobs(segSub, list, {
      outputNameForRow: r => formatSplitDeliveryName(r.customName, segIndex + 1, segments.length),
    });
  });
  const byRow = new Map();
  for (let segIndex = 0; segIndex < segments.length; segIndex++) {
    const jobs = perSegmentJobs[segIndex] || [];
    jobs.forEach((job, idx) => {
      const rowIndex = Number.isInteger(job._deliveryRowIndex) ? job._deliveryRowIndex : idx;
      const cleanJob = { ...job };
      delete cleanJob._deliveryRowIndex;
      if (!byRow.has(rowIndex)) byRow.set(rowIndex, []);
      byRow.get(rowIndex).push(cleanJob);
    });
  }
  const entries = [];
  const rowCount = list.count();
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const rowJobs = byRow.get(rowIndex) || [];
    rowJobs.forEach((job, subIndex) => {
      entries.push({ job, rowIndex, segmentIndex: subIndex, segmentCount: rowJobs.length });
    });
  }
  return entries;
}

export function createDeliverySubmission({
  list, initialProject, readProject, isCurrent,
  desktop, confirmOverwrite, onChanged = () => {}, subscribeInvalidation = null,
}) {
  if (!list || typeof list.captureSubmissionRows !== 'function') throw new TypeError('交付提交缺少清單');
  if (typeof readProject !== 'function' || typeof isCurrent !== 'function') throw new TypeError('交付提交缺少專案 adapter');
  if (typeof desktop?.listDir !== 'function' || typeof desktop?.exportVideo !== 'function') {
    throw new TypeError('交付提交缺少桌面 adapter');
  }
  if (typeof confirmOverwrite !== 'function') throw new TypeError('交付提交缺少覆寫確認 adapter');
  const audioOnly = !!initialProject?.audioOnly;
  let busy = false;
  let warning = null;
  let conflictGeneration = 0;
  let cancelled = false;
  let activeRequest = null;
  const sentSplitSegments = new Map();

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    if (activeRequest?.ticket && typeof desktop.cancelDeliveryTargetRequest === 'function') {
      try { Promise.resolve(desktop.cancelDeliveryTargetRequest(activeRequest.id,activeRequest.ticket)).catch(() => {}); } catch (_) {}
    }
  }

  const state = () => ({ busy, warning: warning ? structuredClone(warning) : null });
  const publish = accepted => {
    if (isCurrent()) onChanged({ ...state(), ...(accepted ? { accepted } : {}) });
  };
  const setWarning = (next, generation) => {
    if (!isCurrent() || generation !== conflictGeneration) return;
    warning = next;
    publish();
  };
  const frozenList = (project, rows, splitMode = 'full') => {
    const segCount = splitMode === 'full' ? 1 : planExportSegments(project, splitMode).length;
    return createDeliveryList({
      projectTag: projectTagFrom(project.mediaName), fps: project.fps || 25,
      canvasW: project.canvasW || 1920, canvasH: project.canvasH || 1080,
      audioOnly: !!project.audioOnly, defaultAudioLayout: project.defaultAudioLayout || {},
      desktop: true, initial: rows, splitMode, segmentCount: segCount,
    });
  };

  async function conflicts(candidate, owns, filterPath = null) {
    const blocking = candidate.problems().find(problem => problem.kind === 'blocking');
    if (blocking) return blocking;
    // Freeze paths before the first directory read, even for a live preview.
    const paths = filterPath ? candidate.outPaths().filter(filterPath) : candidate.outPaths();
    const names = [], outputPaths = [];
    for (const { dir, name, path } of paths) {
      if (!dir) continue;
      try {
        const files = await desktop.listDir(dir);
        if (!owns()) return null;
        const existing = files.map(file => (typeof file === 'string' ? file : file.name).toLowerCase());
        if (existing.includes(name.toLowerCase())) { names.push(name); outputPaths.push(path); }
      } catch {
        if (!owns()) return null;
        return {
          kind: 'blocking',
          message: `無法檢查輸出資料夾「${dir}」是否有同名檔案，請確認資料夾可讀取後重試。`,
        };
      }
    }
    return names.length ? {
      kind: 'overwrite', names, paths: outputPaths,
      message: `警告：硬碟上已存在同名檔案 (${names.join(', ')})，匯出將會直接覆蓋。`,
    } : null;
  }

  async function previewConflicts() {
    const generation = ++conflictGeneration;
    const owns = () => isCurrent() && generation === conflictGeneration;
    if (!owns()) return state();
    const blocking = list.problems().find(problem => problem.kind === 'blocking');
    if (blocking) {
      setWarning(blocking, generation);
      return state();
    }
    const next = await conflicts(list, owns);
    if (owns()) setWarning(next, generation);
    return state();
  }

  function invalidatePreview() {
    const generation = ++conflictGeneration;
    setWarning(null, generation);
  }

  async function submit() {
    if (cancelled || !isCurrent()) return { status: 'cancelled', accepted: 0 };
    if (busy) return { status: 'busy', accepted: 0 };
    busy = true;
    const generation = ++conflictGeneration;
    let accepted = 0;
    let targetReceipt = null;
    let requestId = null;
    let requestTicket = null;
    const owns = () => !cancelled && isCurrent();
    let unsubscribe = () => {};
    publish();
    try {
      if (typeof subscribeInvalidation === 'function') unsubscribe = subscribeInvalidation(cancel) || unsubscribe;
      // No I/O may precede capture of both the project and original row receipt.
      const source = readProject();
      const project = source ? structuredClone(source) : null;
      const receipt = list.captureSubmissionRows();
      const sourceError = exportSourceError(project);
      let reason = null;
      if (!project) reason = '目前沒有可匯出的影片或外部音訊';
      else if (sourceError) reason = sourceError;
      else if (project.audioOnly && !project.audioPlan) reason = '純音訊匯出需要專案音軌路由';
      else if (!!project.audioOnly !== audioOnly) {
        reason = '匯出素材在交付清單開啟後已變更，請重新開啟清單確認交付格式。';
      } else if (!receipt.rows.length) reason = '清單不能為空';
      if (reason) return { status: 'invalid', reason, accepted };
      if (!owns()) return { status: 'cancelled', accepted };
      const splitMode = typeof list.splitMode === 'function' ? list.splitMode() : 'full';
      const rowKeyFor = idx => `${splitMode}:${JSON.stringify(receipt.rows[idx])}`;
      const isPendingItem = item => {
        if (item.rowIndex == null || item.segmentIndex == null) return true;
        return !sentSplitSegments.get(rowKeyFor(item.rowIndex))?.has(item.segmentIndex);
      };
      const candidate = frozenList(project, receipt.rows, splitMode);
      let issue = await conflicts(candidate, owns, isPendingItem);
      if (!owns()) return { status: 'cancelled', accepted };
      if (issue?.kind === 'blocking') {
        setWarning(issue, generation);
        return { status: 'invalid', reason: issue.submitMessage || issue.message, accepted };
      }
      if (typeof desktop.prepareDeliveryTargets === 'function') {
        if (typeof desktop.beginDeliveryTargetRequest !== 'function') throw new Error('無法建立交付確認工作，請重新啟動程式');
        requestId = deliveryRequestId();
        activeRequest = { id:requestId, ticket:null };
        requestTicket = await desktop.beginDeliveryTargetRequest(requestId);
        if (typeof requestTicket !== 'string' || !requestTicket) throw new Error('無法建立交付確認工作');
        activeRequest.ticket = requestTicket;
        if (!owns()) return { status:'cancelled', accepted };
        targetReceipt = await desktop.prepareDeliveryTargets(candidate.outPaths().filter(isPendingItem).map(item => item.path), requestId, requestTicket);
        if (!targetReceipt || typeof targetReceipt.id !== 'string' || !Array.isArray(targetReceipt.existing)) throw new Error('無法確認交付目標，請重新送出');
        if (!owns()) return { status: 'cancelled', accepted };
        const names = targetReceipt.existing.map(file => String(file).replaceAll('\\','/').split('/').pop());
        issue = names.length ? { kind:'overwrite', names, paths: targetReceipt.existing.slice(),
          message:`警告：硬碟上已存在同名檔案 (${names.join(', ')})，匯出將會直接覆蓋。` } : null;
      }
      setWarning(issue, generation);
      if (issue?.kind === 'overwrite') {
        const approved = await confirmOverwrite(issue.paths.slice());
        if (!approved || !owns()) return { status: 'cancelled', accepted };
      }
      const entries = buildExportJobEntries(project, candidate);
      for (const entry of entries) {
        const { job, rowIndex, segmentIndex, segmentCount } = entry;
        if (!owns()) return { status: 'cancelled', accepted };
        if (!receipt.matches(rowIndex)) continue;
        if (segmentCount > 1 && sentSplitSegments.get(rowKeyFor(rowIndex))?.has(segmentIndex)) continue;
        const jobId = await desktop.exportVideo(targetReceipt ? { ...job, deliveryReceipt: targetReceipt.id, deliveryRequestId: requestId, deliveryRequestTicket:requestTicket } : job);
        if (!jobId) return { status: 'cancelled', accepted };
        accepted++;
        if (!owns()) return { status: 'cancelled', accepted };
        if (segmentCount <= 1) {
          receipt.removeAccepted(rowIndex);
        } else {
          const rKey = rowKeyFor(rowIndex);
          let doneSet = sentSplitSegments.get(rKey);
          if (!doneSet) { doneSet = new Set(); sentSplitSegments.set(rKey, doneSet); }
          doneSet.add(segmentIndex);
          if (doneSet.size >= segmentCount) {
            receipt.removeAccepted(rowIndex);
            sentSplitSegments.delete(rKey);
          }
        }
        publish({ jobId, name: job.defaultName });
      }
      return { status: 'submitted', accepted, complete: list.count() === 0 };
    } catch (error) {
      if (!owns()) return { status: 'cancelled', accepted };
      return { status: 'failed', accepted, error };
    } finally {
      unsubscribe();
      if (targetReceipt?.id && typeof desktop.releaseDeliveryTargets === 'function') {
        try { await desktop.releaseDeliveryTargets(targetReceipt.id); } catch (_) { /* 視窗關閉時由 main 清理。 */ }
      }
      if (requestId && requestTicket && typeof desktop.finishDeliveryTargetRequest === 'function') {
        try { await desktop.finishDeliveryTargetRequest(requestId,requestTicket); } catch (_) { /* sender 銷毀時由 main 清理。 */ }
      }
      if (activeRequest?.id === requestId && activeRequest?.ticket === requestTicket) activeRequest = null;
      busy = false;
      publish();
    }
  }

  return Object.freeze({ state, previewConflicts, invalidatePreview, submit, cancel });
}
