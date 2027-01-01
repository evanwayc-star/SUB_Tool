import { State, IS_DESKTOP, DESK, setFps, snapFps, getFpsRevision, newTrack, syncTrackCount, newId, deselect, setSelection } from './state.js';
import { $, isTextEntry } from './dom.js';
import { secToEncore, encoreToSec, snapTimeToFrame, getExactFps, fmtClock } from './time.js';
import { setStatus, showToast, openModal, closeModal } from './ui.js';
import { History, recordHistory } from './history.js';
import { sortCues, trackLocked, cuesTrackLocked, subtitleTimeOnFrame, shiftCueTimes, snapCueToFrames, snapAllCuesToFrames, snapshotProvisionalCueEnds, snapshotTimelineDuration } from './subtitle-model.js';
import { renderASS, SubFormats, inspectEncoreFrameRateOverflow } from './formats.js';
import { drawTimeline, layoutTimeline, selectTimelineLanguageTab } from './timeline-renderer.js';
import { emit } from './events.js';
import { prepareSubtitleFileExport } from './subtitle-file-export.js';
import { Seq } from './sequence.js';
import { AudioRouting } from './audio-routing.js';
import { applyDeliveryAudioSpec, createDeliveryAudioSpec, normalizeDeliverySplitMode, planExportSegments, videoExportCapability } from './export-job-engine.js';
import audioGroups from '../shared/audio-groups.cjs';
const { audioLanguageLabel, subtitleLanguageLabel, isDownmixLayout, layoutOutputWidth, normalizeAudioLanguage, uiChannelLabels, defaultDeliveryAudioStreams } = audioGroups;
import { buildExportSnapshot } from './delivery-job.js';
import { anySourceSolo, sourceTrackAudible } from './project-audio.js';
import { DELIVERY_FRAME_RATES, normalizeDeliveryFrameRate } from '../shared/delivery-frame-rate.cjs';
import { deliverySizeLabel, estimateDeliveryBytes, MP3_BITRATES, normalizeMp3Kbps, DELIVERY_FORMAT_OPTIONS, getDeliveryFormatPreset, isAudioDeliveryFormat, normalizeDeliveryPresetAudio, deliveryPresetAudioProblem, bdVideoMode, availableBdVideoModes, XDCAM_VIDEO_MODES, xdcamVideoMode } from '../shared/delivery-formats.cjs';
import { createDeliveryList, deliveryResolution, extensionFor, formatSplitDeliveryName, projectTagFrom } from './delivery-list.js';
import { deliveryEstimateDimensions } from '../shared/delivery-resolution.cjs';
import { createDeliverySubmission, freezeExportSubmission, burnedSubtitleTrackNames, subtitleCuesForSubmission, exportSourceError, formatOverwriteConfirmation } from './delivery-submission.js';
import { requestConfirmation } from './confirmation-dialog.js';
import { escapeHTML, b64ToBytes, decodeText, readFile, pickFile } from './util.js';
import { Media } from './media.js';
import { measureSubtitleBackgroundLayouts } from './subtitle-background-layout.js';
import { parseTimecodeInput } from './tcparse.js';
import { ASS_PLAY_RES, assPlayResX, CUE_STYLE_KEYS, fontsReady, getAllPresets, loadFonts, presetIdentity, pruneRedundantCueStyle, STYLE_DEFAULTS } from './substyle.js';
import { planCueStyleAssignment } from './subtitle-style-engine.js';
import { buildSubtitleImportPlan } from './project-intake-engine.js';
import { Project } from './project.js';
import { ensureTimelineSequencesInitialized, switchTimelineSequence } from './timeline-sequences.js';
import { projectCanvasSize } from './project-canvas.js';
import { requestSubtitleRemoval } from './subtitle-removal-guard.js';
import {
  buildSubtitleGroups,
  findSubtitleGroupByIndices,
  isMultiLanguageSubtitleTracks,
  isSubtitleTrackInLanguageTab,
  isSubtitleTrackPreviewVisible,
  resolveSubtitleTrackMeta,
  selectAudioStreamsForLanguage,
  shouldShowTimelineSubtitleGroups,
} from './subtitle-groups.js';

function showFpsConvertDialog() {
  const tkIdx = State.listTrack;
  const tk = State.tracks[tkIdx];
  if (!tk) { showToast('請先選擇一個字幕軌道'); return; }
  if (trackLocked(tkIdx, '轉換字幕時間碼')) return;
  const FPS_OPTS = [23.976, 24, 25, 29.97, 30];
  const opts = FPS_OPTS.map(f => `<option value="${f}">${f === 23.976 ? '23.976 (23.98)' : f === 29.97 ? '29.97' : '' + f}</option>`).join('');
  const curFps = State.fps;
  const dropFrame=State.dropFrame,ownsWorkspace=Project.captureWorkspaceOwnership();
  const targets=State.cues.filter(c=>c.timed!==false && (c.track||0)===tkIdx);
  const current=()=>session.isCurrent() && ownsWorkspace() && State.tracks.includes(tk) && !tk.locked && State.fps===curFps && State.dropFrame===dropFrame
    && targets.every(c=>State.cues.includes(c) && State.tracks[c.track||0]===tk);
  const session=openModal('FPS 時間碼轉換',
    `<div class="dlg-stack">` +
    `<div class="dlg-meta"><span>目標軌道</span><b>${escapeHTML(tk.name)}（${targets.length} 條）</b></div>` +
    `<div style="display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:end;gap:10px">` +
    `<div class="dlg-field"><label for="fpsFrom">來源 FPS</label><select id="fpsFrom">${opts}</select></div>` +
    `<button id="fpsSwap" type="button" style="min-height:34px" title="交換來源與目標">⇄ 交換</button>` +
    `<div class="dlg-field"><label for="fpsTo">目標 FPS</label><select id="fpsTo">${opts}</select></div>` +
    `</div>` +
    `<div id="fpsPreview" class="dlg-meta"></div>` +
    `</div>`,
    [{
      label: '轉換', primary: true, enterDefault: true, act: () => {
        if(!current()) return;
        const from = +$('fpsFrom').value, to = +$('fpsTo').value;
        if (from === to) { session.close(); return; }
        if (!targets.length) {
          session.close();
          showToast('目前軌道沒有可轉換的定時字幕');
          return;
        }
        const ratio = getExactFps(from) / getExactFps(to);
        const fr = 1 / getExactFps(State.fps || 25);
        const cues = targets;
        for (const c of cues) {
          const start = snapTimeToFrame(Math.max(0, c.start * ratio), State.fps, State.dropFrame);
          let ne = snapTimeToFrame(c.end * ratio, State.fps, State.dropFrame);
          if (ne < start + fr) ne = start + fr;
          if (start !== c.start || ne !== c.end) delete c._tempEnd;
          c.start = start;
          c.end = ne;
        }
        const maxEnd = State.cues.reduce((m, c) => c.end > m ? c.end : m, 0);
        if (maxEnd > State.duration) { State.duration = maxEnd; emit('duration:display'); }
        session.close({committed:true}); sortCues(); emit('render:all'); layoutTimeline(); drawTimeline();
        recordHistory(`FPS 轉換 ${from}→${to}`);
        setStatus(`已將「${tk.name}」從 ${from}fps 轉換至 ${to}fps（${cues.length} 條）`, 'ok');
      }
    }, { label: '取消', act: ()=>session.close() }]);
  setTimeout(() => {
    if(!current()) return;
    const fromSel = $('fpsFrom'), toSel = $('fpsTo');
    const nearest = FPS_OPTS.reduce((a, b) => Math.abs(b - curFps) < Math.abs(a - curFps) ? b : a);
    if (toSel) toSel.value = String(nearest);

    if (fromSel && toSel) {
      const setFromDefault = () => {
        const t = +toSel.value;
        if (t === 29.97) fromSel.value = "30";
        else if (t === 23.976) fromSel.value = "24";
        else if (t === 30) fromSel.value = "29.97";
        else if (t === 24) fromSel.value = "23.976";
      };
      setFromDefault();
      toSel.addEventListener('change', setFromDefault);
    }

    const updatePreview = () => {
      const from = +fromSel?.value, to = +toSel?.value;
      const p = $('fpsPreview'); if (!p) return;
      if (from === to) { p.textContent = '來源與目標相同，無需轉換。'; return; }
      const ratio = getExactFps(from) / getExactFps(to);
      const example = snapTimeToFrame(3600 * ratio, State.fps, State.dropFrame);
      p.innerHTML = `比例 <b>${from} → ${to} fps：${ratio.toFixed(6)}</b>　·　例：1:00:00 → ${fmtClock(example)}`;
    };
    fromSel?.addEventListener('change', updatePreview);
    toSel?.addEventListener('change', updatePreview);
    $('fpsSwap')?.addEventListener('click', () => { const tmp = fromSel.value; fromSel.value = toSel.value; toSel.value = tmp; updatePreview(); });
    updatePreview();
  }, 30);
}

function showExportDialog() {
  if (!State.cues.length && !State.notes.length) { showToast('沒有字幕或備註可匯出'); return; }
  const ownsWorkspace = Project.captureWorkspaceOwnership();
  // 選項屬於本次視窗；背景辨識新增軌道不能改變單／多軌分支，重排也不能換掉所選目標。
  const tracks = [...State.tracks];
  const hasSubtitles = State.cues.length > 0;
  const showTrackChoices = hasSubtitles && tracks.length > 1;
  const current = () => {
    if (!session.isCurrent()) return false;
    if (ownsWorkspace()) return true;
    session.close(); showToast('專案已變更，請重新開啟匯出視窗'); return false;
  };

  const sec = (title, body) => `<fieldset class="subtitle-export-section"><legend>${title}</legend>${body}</fieldset>`;
  const cb = (attrs, label, extraClass = '') => `<label class="subtitle-export-option${extraClass ? ` ${extraClass}` : ''}"><input type="checkbox" ${attrs}><span>${label}</span></label>`;
  const showStructuredGroups = showTrackChoices && shouldShowTimelineSubtitleGroups(tracks);
  const trackGroups = showStructuredGroups ? buildSubtitleGroups(tracks) : null;
  const isMultiLanguage = showTrackChoices && isMultiLanguageSubtitleTracks(tracks);

  let html = hasSubtitles ? sec('字幕格式',
    [['encore', 'Adobe Encore (.txt)', true, false], ['srt', 'SRT (.srt)', false, true], ['ass', 'ASS (.ass)', false, true], ['txt', '純文字 (.txt)', false, false], ['xlsx', 'Excel (.xlsx)', false, false]]
      .map(([v, l, d, supportMerge]) => {
        const fmtCb = cb(`data-fmt="${v}"${d ? ' checked' : ''}`, escapeHTML(l));
        if (!supportMerge || !showTrackChoices) return fmtCb;
        let mergeOpt = '';
        if (isMultiLanguage) {
          if (trackGroups?.groups.some(g => g.trackIndices.length >= 2)) {
            mergeOpt = cb(`id="merge_grp_${v}" aria-label="將 ${v.toUpperCase()} 依語言分組各自合成單檔"`, '依語言分組合成', 'subtitle-export-subopt');
          }
        } else {
          mergeOpt = cb(`id="merge_${v}" aria-label="將 ${v.toUpperCase()} 合成單一檔案"`, '合成單一檔案', 'subtitle-export-subopt');
        }
        return mergeOpt ? `<div class="subtitle-export-format-row">${fmtCb}${mergeOpt}</div>` : fmtCb;
      }).join('')) : '';

  if (showTrackChoices) {
    const renderTrackCb = (tk, i) => {
      const count = State.cues.filter(c => (c.track || 0) === i).length;
      const grpAttr = trackGroups?.groups.find(g => g.trackIndices.includes(i));
      return cb(`data-tk="${i}"${grpAttr ? ` data-in-subgrp="${escapeHTML(grpAttr.name)}"` : ''}${count > 0 ? ' checked' : ''}`, `${escapeHTML(tk.name)} <span class="subtitle-export-count">(${count} 條)</span>`);
    };
    if (showStructuredGroups) {
      const groupedHtml = trackGroups.groups.map(grp => {
        const membersWithCues = grp.trackIndices.filter(idx => State.cues.some(c => (c.track || 0) === idx));
        const grpChecked = membersWithCues.length > 0 && membersWithCues.length === grp.trackIndices.length
          || (membersWithCues.length > 0);
        return `<div class="subtitle-export-grp-box">
          <label class="subtitle-export-grp-head"><input type="checkbox" data-subgrp="${escapeHTML(grp.name)}"${grpChecked ? ' checked' : ''}><span><b>${escapeHTML(grp.name)}</b> <span class="subtitle-export-count">（${grp.trackIndices.length} 軌${grp.metaLabel ? ` · ${escapeHTML(grp.metaLabel)}` : ''}）</span></span></label>
          <div class="subtitle-export-grp-members">${grp.trackIndices.map(idx => renderTrackCb(tracks[idx], idx)).join('')}</div>
        </div>`;
      }).join('');
      const ungroupedHtml = trackGroups.ungrouped.length
        ? `<div class="subtitle-export-grp-box">${trackGroups.ungrouped.map(({ track, trackIndex }) => renderTrackCb(track, trackIndex)).join('')}</div>`
        : '';
      html += sec('字幕軌道', groupedHtml + ungroupedHtml);
    } else {
      html += sec('字幕軌道', tracks.map((tk, i) => renderTrackCb(tk, i)).join(''));
    }
  }

  if (State.notes.length)
    html += sec(`備註（${State.notes.length} 條）`,
      cb('id="expNotesEdius"', 'Edius 格式') + cb(`id="expNotesGeneral"${hasSubtitles ? '' : ' checked'}`, '一般格式'));

  ensureTimelineSequencesInitialized();
  const allSequences = Array.isArray(State.timelineSequences) ? State.timelineSequences : [];
  const subSeqBarHtml = allSequences.length > 1
    ? `<div class="delivery-seq-bar"><label class="delivery-seq-switcher" title="切換要匯出字幕與備註的序列"><span class="delivery-seq-lbl">目標序列</span><select id="subExpSequenceSel" class="delivery-select" aria-label="匯出目標序列">${allSequences.map(seq => {
        const isCur = seq.id === State.activeSequenceId;
        const cueLen = isCur ? State.cues.length : (seq.snapshot?.cues?.length || 0);
        const noteLen = isCur ? State.notes.length : (seq.snapshot?.notes?.length || 0);
        const empty = cueLen === 0 && noteLen === 0;
        const meta = empty ? '（無字幕）' : `（${cueLen} 句${noteLen ? ` · ${noteLen} 備註` : ''}）`;
        return `<option value="${escapeHTML(seq.id)}"${isCur ? ' selected' : ''}${empty && !isCur ? ' disabled' : ''}>${escapeHTML(seq.name || seq.id)} ${escapeHTML(meta)}</option>`;
      }).join('')}</select></label></div>`
    : '';

  html = `<div class="subtitle-export-dialog">${subSeqBarHtml}<div class="subtitle-export-sections">${html}</div><p id="subtitleExportSummary" class="subtitle-export-summary" role="status" aria-live="polite"></p></div>`;
  const syncGroupParentCheckboxes = () => {
    document.querySelectorAll('.subtitle-export-dialog input[data-subgrp]').forEach(grpInput => {
      const gName = grpInput.dataset.subgrp;
      const members = [...document.querySelectorAll('.subtitle-export-dialog input[data-tk][data-in-subgrp]')]
        .filter(m => m.dataset.inSubgrp === gName);
      if (!members.length) return;
      const checkedCount = members.filter(m => m.checked).length;
      grpInput.checked = checkedCount === members.length;
      grpInput.indeterminate = checkedCount > 0 && checkedCount < members.length;
    });
  };
  const predictSubtitleFileCount = (checkedFormats, checkedTrackIdx, notesCount) => {
    const nonEmptyIdx = checkedTrackIdx.filter(idx => State.cues.some(c => (c.track || 0) === idx));
    if (!nonEmptyIdx.length) return notesCount;
    let total = notesCount;
    const nonEmptySet = new Set(nonEmptyIdx);
    for (const fmt of checkedFormats) {
      if (fmt === 'xlsx') {
        total += 1;
      } else if (document.getElementById(`merge_${fmt}`)?.checked) {
        total += 1;
      } else if (document.getElementById(`merge_grp_${fmt}`)?.checked && trackGroups?.groups.length) {
        let covered = 0;
        for (const grp of trackGroups.groups) {
          const hits = grp.trackIndices.filter(idx => nonEmptySet.has(idx));
          if (hits.length) { total += 1; covered += hits.length; }
        }
        total += Math.max(0, nonEmptyIdx.length - covered);
      } else {
        total += nonEmptyIdx.length;
      }
    }
    return total;
  };
  const updateSummary = () => {
    if (!session.isCurrent()) return;
    for (const format of ['srt', 'ass']) {
      const fmtOn = !!document.querySelector(`.subtitle-export-dialog [data-fmt="${format}"]`)?.checked;
      const merge = document.getElementById(`merge_${format}`);
      const mergeGrp = document.getElementById(`merge_grp_${format}`);
      if (merge) merge.disabled = !fmtOn;
      if (mergeGrp) mergeGrp.disabled = !fmtOn;
    }
    syncGroupParentCheckboxes();
    const checkedFmtEls = [...document.querySelectorAll('.subtitle-export-dialog [data-fmt]:checked')];
    const formats = checkedFmtEls.length;
    const checkedTkIndices = showTrackChoices
      ? [...document.querySelectorAll('.subtitle-export-dialog [data-tk]:checked')].map(el => Number(el.dataset.tk))
      : tracks.map((_, idx) => idx);
    const selectedTracks = checkedTkIndices.length;
    const notes = Number(!!$('expNotesEdius')?.checked) + Number(!!$('expNotesGeneral')?.checked);
    const predictedFiles = formats ? predictSubtitleFileCount(checkedFmtEls.map(el => el.dataset.fmt), checkedTkIndices, notes) : notes;
    $('subtitleExportSummary').textContent = [
      ...(formats ? [`${formats} 種字幕格式`, `${selectedTracks} 個字幕軌道`] : []),
      ...(notes ? [`${notes} 種備註格式`] : []),
      ...(formats && predictedFiles > 0 ? [`預計 ${predictedFiles} 個檔案`] : []),
    ].join(' · ') || '尚未選擇輸出格式';
  };
  const session = openModal('匯出字幕與備註', html, [
    {
      label: '預設', className: 'mfoot-util', act: () => {
        if (!current()) return;
        const fmts = document.querySelectorAll('[data-fmt]');
        for (let i = 0; i < fmts.length; i++) fmts[i].checked = (fmts[i].getAttribute('data-fmt') === 'encore');
        for (const format of ['srt', 'ass']) {
          const merge=document.getElementById(`merge_${format}`); if(merge) merge.checked=false;
          const mergeGrp=document.getElementById(`merge_grp_${format}`); if(mergeGrp) mergeGrp.checked=false;
        }
        const tks = document.querySelectorAll('[data-tk]');
        for (let i = 0; i < tks.length; i++) {
          const idx = Number(tks[i].getAttribute('data-tk'));
          tks[i].checked = State.cues.some(c => (c.track || 0) === idx);
        }
        const ne = document.getElementById('expNotesEdius'); if(ne) ne.checked = false;
        const ng = document.getElementById('expNotesGeneral'); if(ng) ng.checked = !hasSubtitles;
        updateSummary();
      }
    },
    {
      label: '全選', className: 'mfoot-util mfoot-util-end', act: () => {
        if (!current()) return;
        const fmts = document.querySelectorAll('[data-fmt]');
        for (let i = 0; i < fmts.length; i++) fmts[i].checked = true;
        const tks = document.querySelectorAll('[data-tk]');
        for (let i = 0; i < tks.length; i++) tks[i].checked = true;
        const ne = document.getElementById('expNotesEdius'); if(ne) ne.checked = true;
        const ng = document.getElementById('expNotesGeneral'); if(ng) ng.checked = true;
        updateSummary();
      }
    },
    {
      label: '匯出', primary: true, enterDefault: true, act: async () => {
      if (!current()) return;
      const fmts = [...document.querySelectorAll('[data-fmt]')].filter(b => b.checked).map(b => b.dataset.fmt);
      const selectedTracks = showTrackChoices
        ? [...document.querySelectorAll('[data-tk]')].filter(b => b.checked).map(b => tracks[+b.dataset.tk])
        : tracks;
      const tks = selectedTracks.map(track => State.tracks.indexOf(track));
      const notesE = document.getElementById('expNotesEdius')?.checked;
      const notesG = document.getElementById('expNotesGeneral')?.checked;
      if (!fmts.length && !notesE && !notesG) { showToast('請至少勾選一個格式'); return; }
      if (fmts.length && showTrackChoices && !tks.length) { showToast('請至少勾選一個軌道'); return; }
      if (fmts.length && tks.some(index => index < 0)) { showToast('所選字幕軌已變更，請重新開啟匯出視窗'); return; }
      const committed=History.committedSnapshot();
      const canvas=projectCanvasSize({...State,projectCanvas:committed.projectCanvas});
      const mergeFormats=fmts.filter(fmt=>document.getElementById(`merge_${fmt}`)?.checked);
      const groupMergeFormats=fmts.filter(fmt=>!mergeFormats.includes(fmt) && document.getElementById(`merge_grp_${fmt}`)?.checked);
      const noteFormats=[...(notesE?['edius']:[]),...(notesG?['general']:[])];
      if (fmts.includes('ass') && !fontsReady()) {
        const fontTask = loadFonts();
        if (fontTask && typeof fontTask.then === 'function') {
          await fontTask;
          if (!current()) return;
        }
      }
      let submission;
      try {
        submission=prepareSubtitleFileExport({...committed,mediaName:State.mediaName,
          canvasW:canvas.width,canvasH:canvas.height,
          cues:snapshotProvisionalCueEnds(committed.cues,{fps:committed.fps,dropFrame:committed.dropFrame,
            duration:snapshotTimelineDuration(committed,State.duration)}),
        },{formats:fmts,trackIndices:tks,includeTrackNames:showTrackChoices,
          mergeFormats,groupMergeFormats,noteFormats,
        });
      } catch (error) {
        const message = error?.message || '無法產生字幕匯出檔案';
        setStatus(message, 'err'); showToast(message);
        return;
      }
      if(!submission.files.length){
        const message='沒有可匯出的內容，請選擇有字幕的軌道或備註格式。';
        $('subtitleExportSummary').textContent=message;
        showToast(message);
        return;
      }
      session.close();
      const result=await submission.write();
      if(result.message){
        if(result.kind==='err')setStatus(result.message,result.kind,false,result.toast);
        else setStatus(result.message,result.kind);
        showToast(result.toast, result.kind === 'err' ? 'error' : (result.kind === 'ok' ? 'ok' : undefined));
      }
    }
  }, { label: '取消', act: () => session.close() }], { width: 'min(680px,94vw)' });
  document.querySelectorAll('.subtitle-export-dialog input[data-subgrp]').forEach(grpInput => {
    grpInput.addEventListener('change', () => {
      const gName = grpInput.dataset.subgrp;
      document.querySelectorAll('.subtitle-export-dialog input[data-tk][data-in-subgrp]').forEach(m => {
        if (m.dataset.inSubgrp === gName) m.checked = grpInput.checked;
      });
      updateSummary();
    });
  });
  for (const format of ['srt', 'ass']) {
    const merge = document.getElementById(`merge_${format}`);
    const mergeGrp = document.getElementById(`merge_grp_${format}`);
    if (merge && mergeGrp) {
      merge.addEventListener('change', () => { if (merge.checked) mergeGrp.checked = false; updateSummary(); });
      mergeGrp.addEventListener('change', () => { if (mergeGrp.checked) merge.checked = false; updateSummary(); });
    }
  }
  document.querySelectorAll('.subtitle-export-dialog input:not([data-subgrp])').forEach(input => input.addEventListener('change', updateSummary));
  const subSeqSel = $('subExpSequenceSel');
  if (subSeqSel) {
    subSeqSel.addEventListener('change', () => {
      if (!session.isCurrent()) return;
      const nextId = subSeqSel.value;
      if (!nextId || nextId === State.activeSequenceId) return;
      session.close({ committed: true });
      switchTimelineSequence(nextId, { announce: false });
      showExportDialog();
    });
  }
  updateSummary();
}

/* This is a display draft while the modal is open.  It becomes an actual
   submission only when the user presses \"全部送出\" below; that handler calls it
   again before any async conflict I/O starts. */
function _captureExportDraft(){
  let liveExternalSources=[];
  try{ liveExternalSources = Media.externalAudio?.list?.() || []; }catch(e){}
  const committed=History.committedSnapshot();
  const cues=snapshotProvisionalCueEnds(committed.cues,{fps:committed.fps,dropFrame:committed.dropFrame,
    duration:snapshotTimelineDuration(committed,State.duration)});
  const sequenceEnd=committed.clips.reduce((end,clip)=>Math.max(end,Seq.clipEnd(clip)),0);
  const snapshot = buildExportSnapshot({
    state: {
      ...State,
      externalAudioState: committed.externalAudioState || State.externalAudioState,
      clips: committed.clips,
      videoTracks: committed.videoTracks,
      audioProject: committed.audioProject,
    },
    mediaTracks: Media.tracks || [],
    liveExternalSources,
    sequenceEnd,
    pendingClips: Project.unrestoredClips(),
  });
  const canvas = projectCanvasSize({...State,projectCanvas:committed.projectCanvas});
  const vww = assPlayResX(canvas.width, canvas.height);
  const rawExportLayout = committed.audioProject?.exportLayout || {};
  const defaultAudioLayout = Array.isArray(rawExportLayout.streams)
    ? { ...rawExportLayout, streams: defaultDeliveryAudioStreams(rawExportLayout.streams) }
    : rawExportLayout;
  return freezeExportSubmission(snapshot, {
    cues,
    notes: State.notes,
    tracks: committed.tracks,
    backgroundLayouts: measureSubtitleBackgroundLayouts(cues, committed.tracks, { vww, vwh: ASS_PLAY_RES.y }),
    fps: State.fps,
    dropFrame: State.dropFrame,
    mediaName: State.mediaName,
    canvasW: canvas.width,
    canvasH: canvas.height,
    audioProject: committed.audioProject,
    defaultAudioLayout,
    hasCustomRange: State.exportIn != null || State.exportOut != null,
  });
}

const _VENC_LABEL = { h264_nvenc: 'NVIDIA NVENC', h264_qsv: 'Intel QuickSync', h264_amf: 'AMD AMF' };

function _suggestMbps(w = projectCanvasSize().width, h = projectCanvasSize().height) {
  const fps = State.fps || 30;
  const mbps = (w * h * fps * 0.12) / 1e6;
  return Math.round(Math.max(4, Math.min(120, mbps)));
}

let _lastVbrMbps = null; 

function _mixerSummary() {
  const srcs = new Set(State.clips.map(c => c.audioSrc || (c.primary ? 'video' : 'clip:' + c.id)));
  let audible = 0, total = 0, hasFileSrc = false;
  /* 專案級 Solo：與 delivery-job.js 的 clipAudioSpec 及 project-audio.js 的
     audioPlan 用同一份判準，否則對話框顯示的「幾條會發聲」會與實際輸出不符。
     原本在迴圈裡按每支母素材各算一次 Solo。 */
  const anySolo = anySourceSolo(Media.tracks);
  for (const s of srcs) {
    const tks = Media.tracks.filter(t => (t.source || 'video') === s && t.file);
    if (!tks.length) continue;
    hasFileSrc = true;
    total += tks.length;
    audible += tks.filter(t => sourceTrackAudible(t, anySolo) && (t.volume || 0) > 0).length;
  }
  if (!hasFileSrc) return '';
  return `：目前 <b>${audible}</b>/${total} 條聲道會發聲`;
}

const DELIVERY_FORMAT_GROUPS = [
  { label: '通用影片與母帶', formats: new Set(['prores', 'h264']) },
  { label: '純音訊', formats: new Set(['wav', 'mp3']) },
  { label: '廣電與光碟固定規格', formats: new Set(['xdcam-hd50', 'dvd-iso', 'bd-iso', 'mod-fhd']) },
  { label: '航空交付規格', formats: new Set(['airline-dmpes', 'airline-dmpes-4m', 'airline-exw']) },
];

function renderDeliveryFormatOptionsHtml(selectedFormat, { hasProjectAudio, audioOnly, projectFps }) {
  const renderOpt = option => {
    const disabled = (isAudioDeliveryFormat(option.format) ? !hasProjectAudio : audioOnly)
      || (option.format === 'bd-iso' && availableBdVideoModes(projectFps).length === 0);
    return `<option value="${option.format}" ${selectedFormat === option.format ? 'selected' : ''} ${disabled ? 'disabled' : ''}>${option.label}</option>`;
  };
  const grouped = new Set();
  const groupsHtml = DELIVERY_FORMAT_GROUPS.map(grp => {
    const opts = DELIVERY_FORMAT_OPTIONS.filter(opt => grp.formats.has(opt.format));
    opts.forEach(opt => grouped.add(opt.format));
    return opts.length ? `<optgroup label="${escapeHTML(grp.label)}">${opts.map(renderOpt).join('')}</optgroup>` : '';
  }).join('');
  const ungroupedHtml = DELIVERY_FORMAT_OPTIONS.filter(opt => !grouped.has(opt.format)).map(renderOpt).join('');
  return groupsHtml + ungroupedHtml;
}

function pairStreamsForDeliveryFormat(projectStreams, language, format) {
  const preset = getDeliveryFormatPreset(format);
  const supportsMulti = format !== 'mp3' && (!preset || preset.kind === 'mxf' || preset.kind === 'disc');
  const adaptForDisc = list => (preset?.kind === 'disc'
    ? list.map(s => (s?.layout === '7.1' ? { ...structuredClone(s), layout: 'surround51From71' } : structuredClone(s)))
    : structuredClone(list));
  const isTargetMe = normalizeAudioLanguage(language) === 'zxx';
  if (supportsMulti) {
    return adaptForDisc(selectAudioStreamsForLanguage(projectStreams, language, { includeMe: isTargetMe }));
  }
  const candidates = selectAudioStreamsForLanguage(projectStreams, language, { includeMe: isTargetMe });
  if (!candidates.length) return [];
  const stereoDirect = candidates.find(s => ['stereo', 'stereoFrom51', 'stereoFrom71', 'stereoFrom21', 'stereoLtRt'].includes(s?.layout));
  if (stereoDirect) {
    const copy = structuredClone(stereoDirect);
    if (copy.layout === 'stereoLtRt' && preset) copy.layout = 'stereo';
    return [copy];
  }
  const surround51 = candidates.find(s => s?.layout === '5.1');
  if (surround51) return [{ ...structuredClone(surround51), layout: 'stereoFrom51' }];
  const surround71 = candidates.find(s => s?.layout === '7.1');
  if (surround71) return [{ ...structuredClone(surround71), layout: 'stereoFrom71' }];
  const surround21 = candidates.find(s => s?.layout === '2.1');
  if (surround21) return [{ ...structuredClone(surround21), layout: 'stereoFrom21' }];
  return [structuredClone(candidates[0])];
}

function buildPairedAudioSpec(audioProject, row, matchedStreams) {
  const audioSpec = createDeliveryAudioSpec(audioProject, row);
  const candidates = Array.isArray(audioSpec.availableBuses) && audioSpec.availableBuses.length
    ? audioSpec.availableBuses
    : (audioSpec.buses || []);
  const byId = new Map(candidates.map(bus => [String(bus.id), bus]));
  const seen = new Set();
  const buses = [];
  for (const stream of matchedStreams) {
    for (const id of stream?.busIds || []) {
      const key = String(id);
      if (!seen.has(key) && byId.has(key)) {
        seen.add(key);
        buses.push(structuredClone(byId.get(key)));
      }
    }
  }
  return {
    ...audioSpec,
    buses,
    streams: structuredClone(matchedStreams),
    ...(Array.isArray(audioSpec.wavBusIds) || row?.format === 'wav'
      ? { wavBusIds: buses.map(bus => String(bus.id)) }
      : {}),
  };
}

function formatTotalBytesLabel(totalBytes) {
  if (!(totalBytes > 0) || !Number.isFinite(totalBytes)) return '';
  const [scale, unit] = totalBytes >= 1e9 ? [1e9, 'GB'] : totalBytes >= 1e6 ? [1e6, 'MB'] : [1e3, 'kB'];
  return `合計預估約 ${Number((totalBytes / scale).toFixed(1))} ${unit}`;
}

import { collectSubtitleExportIssues } from './subtitle-audit.js';

const _sessionExportDirs = new WeakMap();

async function showExportVideoDialog(initialDraft=null, skipValidation=false) {
  const ownsWorkspace = initialDraft?.ownsWorkspace || Project.captureWorkspaceOwnership();
  if (!ownsWorkspace()) return;
  const capability = videoExportCapability(IS_DESKTOP);
  if (!capability.supported) { showToast(capability.message); return; }
  if (!skipValidation) {
    const cpLenInput = $('cpLenInput');
    const wordLimit = cpLenInput && cpLenInput.value ? parseInt(cpLenInput.value, 10) : null;
    const issues = collectSubtitleExportIssues(wordLimit);
    if (issues.length > 0) {
      const html = `<div class="dlg-stack">
        <p>目前可見字幕軌發現以下 <b>${issues.length}</b> 項問題（點擊任一項目可直接跳轉至該句修正）：</p>
        <ul class="ev-qc-issue-list">
          ${issues.map((item, idx) => `<li><button type="button" class="ev-qc-jump-item" data-issue-idx="${idx}" title="點擊切換至「${escapeHTML(item.trackName)}」第 ${item.cueNumber} 句">${escapeHTML(item.message)}</button></li>`).join('')}
        </ul>
      </div>`;

      openModal('匯出警告：字幕問題', html, [
        { label: '開啟字幕檢查', className: 'mfoot-util mfoot-util-end', act: () => {
          closeModal();
          const btn = $('checkPanelBtn');
          if (btn && !$('checkPanel')?.classList.contains('show')) btn.click();
        }},
        { label: '取消', act: closeModal },
        { label: '繼續匯出', primary: true, enterDefault: true, act: () => {
          closeModal({ committed: true });
          if (ownsWorkspace()) showExportVideoDialog({ ...initialDraft, ownsWorkspace }, true);
        }}
      ], { width: '600px' });
      setTimeout(() => {
        document.querySelectorAll('.ev-qc-jump-item').forEach(btn => {
          btn.addEventListener('click', () => {
            const item = issues[Number(btn.dataset.issueIdx)];
            if (!item) return;
            closeModal();
            if (!ownsWorkspace()) return;
            if (State.timelineLangTab && !isSubtitleTrackInLanguageTab(State.tracks, item.trackIndex, State.timelineLangTab)) {
              selectTimelineLanguageTab('', { announce: false });
            }
            if (State.listTrack !== item.trackIndex && State.tracks[item.trackIndex]) {
              State.listTrack = item.trackIndex;
              const sel = $('listTrackSel');
              if (sel) sel.value = String(item.trackIndex);
              emit('subtitle:trackChanged', { trackIndex: item.trackIndex });
            }
            if (item.cueId) {
              setSelection({ kind: 'sub', ids: [item.cueId], primary: item.cueId });
            }
            if (typeof item.start === 'number' && Number.isFinite(item.start)) {
              Media.seek(snapTimeToFrame(item.start, State.fps, State.dropFrame));
              emit('playhead:align');
            }
            emit('render:all');
            drawTimeline();
          });
        });
      }, 0);
      return;
    }
  }

  if (!DESK.exportVideo) { showToast('桌面版匯出元件未就緒','error'); return; }
  if (!initialDraft?.draft) {
    if (typeof Media.waitForHistorySequenceRestore === 'function') {
      await Media.waitForHistorySequenceRestore();
      if (!ownsWorkspace()) return;
    }
    const fontTask = loadFonts();
    if (fontTask && typeof fontTask.then === 'function') {
      await fontTask;
      if (!ownsWorkspace()) return;
    }
  }
  const data = initialDraft?.draft || _captureExportDraft();
  if (!data) { showToast('沒有可匯出的影片或外部音訊'); return; }
  const sourceError = exportSourceError(data);
  if (sourceError) {
    showToast(sourceError);
    return;
  }
  if (data.audioOnly && !data.audioPlan) { showToast('純音訊匯出需要專案音軌路由'); return; }

  const audioOnly = !!data.audioOnly;
  const hasProjectAudio = !!data.audioPlan;
  const clipSegments = planExportSegments(data, 'clips');
  const gapSegments = planExportSegments(data, 'gaps');
  const initialSplitMode = normalizeDeliverySplitMode(initialDraft?.splitMode);
  const segmentsForMode = mode => (mode === 'clips' ? clipSegments : (mode === 'gaps' ? gapSegments : []));

  const list = createDeliveryList({
    projectTag: projectTagFrom(data.mediaName),
    fps: data.fps || 25,
    canvasW: data.canvasW || 1920,
    canvasH: data.canvasH || 1080,
    audioOnly,
    defaultAudioLayout: data.defaultAudioLayout || {},
    desktop: IS_DESKTOP,
    initial: initialDraft?.deliverables || null,
    splitMode: initialSplitMode,
    segmentCount: initialSplitMode === 'full' ? 1 : segmentsForMode(initialSplitMode).length,
  });
  if (IS_DESKTOP && !initialDraft?.deliverables && State.audioProject && typeof State.audioProject === 'object') {
    const rememberedDir = _sessionExportDirs.get(State.audioProject);
    if (rememberedDir && list.rows().every(row => !row.outDir)) {
      list.applyOutDirToAll(rememberedDir);
    }
  }

  const allSubGroups = buildSubtitleGroups(data.tracks || []);
  const canBatchBySubGroups = !audioOnly && allSubGroups.groups.length >= 2;
  const customRangeStartTc = secToEncore(data.timelineStart || 0, data.fps, data.dropFrame);
  const customRangeEndTc = secToEncore((data.timelineStart || 0) + data.duration, data.fps, data.dropFrame);

  ensureTimelineSequencesInitialized();
  const exportSequences = Array.isArray(State.timelineSequences) ? State.timelineSequences : [];
  const evSeqSelectHtml = exportSequences.length > 1
    ? `<label class="delivery-seq-switcher" title="切換要匯出的序列"><span class="delivery-seq-lbl">序列</span><select id="evSequenceSel" class="delivery-select" aria-label="匯出目標序列">${exportSequences.map(seq => {
        const isCur = seq.id === State.activeSequenceId;
        const hasMedia = isCur
          ? true
          : ((seq.snapshot?.clips?.length || 0) > 0 || (seq.snapshot?.externalAudioState?.length || 0) > 0);
        return `<option value="${escapeHTML(seq.id)}"${isCur ? ' selected' : ''}${!hasMedia ? ' disabled' : ''}>${escapeHTML(seq.name || seq.id)}${!hasMedia ? '（無影音）' : ''}</option>`;
      }).join('')}</select></label>`
    : '';

  let hasAttemptedSubmit = false;
  let html = `
    <div class="delivery-dialog">
      <div class="delivery-header">
        <div class="delivery-meta-bar">
          ${evSeqSelectHtml}
          <span class="delivery-source" title="來源：${escapeHTML(data.mediaName || '未命名專案')}">${escapeHTML(data.mediaName || '未命名專案')}</span>
          <span id="evOutputDuration" class="delivery-duration-pill" data-seconds="${data.duration}" title="${data.hasCustomRange ? `自訂 In/Out 範圍：${customRangeStartTc} → ${customRangeEndTc}` : '輸出時長'}">
            <b>${secToEncore(data.duration, data.fps, data.dropFrame)}</b>${data.hasCustomRange ? ' <span class="delivery-tag-custom">自訂範圍</span>' : ''}
          </span>
          ${data.hasCustomRange ? `<span class="delivery-range-detail" title="時間軸輸出範圍 In → Out">${customRangeStartTc} → ${customRangeEndTc}</span>` : ''}
          <div class="delivery-split-modes" id="evSplitModeGroup" role="group" aria-label="匯出拆檔方式">
            <button type="button" class="delivery-split-btn${initialSplitMode === 'full' ? ' is-active' : ''}" data-split-mode="full" aria-pressed="${initialSplitMode === 'full'}">整支合併</button>
            <button type="button" class="delivery-split-btn${initialSplitMode === 'clips' ? ' is-active' : ''}" data-split-mode="clips" aria-pressed="${initialSplitMode === 'clips'}">各片段獨立 <span class="delivery-split-badge">${clipSegments.length}</span></button>
            <button type="button" class="delivery-split-btn${initialSplitMode === 'gaps' ? ' is-active' : ''}" data-split-mode="gaps" aria-pressed="${initialSplitMode === 'gaps'}">空白處切分 <span class="delivery-split-badge">${gapSegments.length}</span></button>
          </div>
        </div>
        <div class="delivery-header-actions">
          <span class="delivery-list-stats"><span id="evTotalSize" class="delivery-total-size"></span><span id="evRowCount" aria-live="polite"></span></span>
          ${canBatchBySubGroups ? `<button id="evBatchLangBtn" type="button" class="delivery-batch-btn" title="依首列格式與資料夾，自動為 ${allSubGroups.groups.length} 組字幕語言建立交付列並配對對應語音音軌">依字幕分組建立 ${allSubGroups.groups.length} 語列</button>` : ''}
          <button id="evAddRowBtn" type="button" class="delivery-add-btn">＋ 新增輸出項目</button>
        </div>
      </div>
      <div id="evSplitPreview" class="delivery-split-preview" hidden></div>
      <div id="evRowsContainer" class="delivery-rows"></div>
      <div id="evConflictMsg" class="delivery-conflict-banner" role="alert" aria-live="assertive"></div>
    </div>
  `;

  /* 軌道名稱判準只有 delivery-submission.js 的 burnedSubtitleTrackNames() 一份——對話框、job payload 與佇列監控三個消費端
     必須顯示同一份清單，否則「說會燒哪幾軌」與「實際燒了哪幾軌」會不一致。 */
  const activeSubs = burnedSubtitleTrackNames(data.tracks, subtitleCuesForSubmission(data));

  function activeSplitSegments() {
    return segmentsForMode(list.splitMode());
  }

  function effectiveExportDuration() {
    const mode = list.splitMode();
    if (mode === 'full') return data.duration;
    return activeSplitSegments().reduce((sum, seg) => sum + seg.duration, 0);
  }

  function splitNamePreviewText(customName) {
    const mode = list.splitMode();
    if (mode === 'full') return '';
    const segs = activeSplitSegments();
    const base = String(customName || '').trim();
    if (!base || !segs.length) return '';
    const first = formatSplitDeliveryName(base, 1, segs.length);
    if (segs.length === 1) return `實際輸出檔名：${first}`;
    const last = formatSplitDeliveryName(base, segs.length, segs.length);
    return `實際輸出檔名：${first} ～ ${last}`;
  }

  function effectiveRowAudioPlanForEstimate(row) {
    if (!data.audioPlan) return null;
    const streams = row.audioPlan?.streams ?? data.audioPlan.streams;
    let buses = (row.format === 'wav' && row.wavBusIds) || row.audioBuses || data.audioPlan.buses;
    if (row.format === 'wav' && !row.wavBusIds && !row.audioBuses && Array.isArray(row.audioPlan?.streams) && row.audioPlan.streams.length) {
      const byId = new Map((data.audioPlan.buses || []).map(b => [String(b?.id ?? b), b]));
      const seen = new Set();
      const picked = row.audioPlan.streams
        .flatMap(s => Array.isArray(s?.busIds) ? s.busIds : [])
        .map(id => String(id))
        .filter(id => id && !seen.has(id) && (seen.add(id), true))
        .map(id => byId.get(id))
        .filter(Boolean);
      if (picked.length) buses = picked;
    }
    return { buses, streams };
  }

  function estimatedBytesForRow(row) {
    const audioPlan = effectiveRowAudioPlanForEstimate(row);
    return estimateDeliveryBytes({
      format: row.format, duration: effectiveExportDuration(), audioPlan,
      fps: row.targetFps || data.fps, mp3Kbps: row.mp3Kbps,
      ...deliveryEstimateDimensions({ format: row.format, canvasW: data.canvasW, canvasH: data.canvasH,
        targetW: row.targetW, targetH: row.targetH, videoKbps: row.kbps }),
    });
  }

  function estimatedSize(row) {
    const audioPlan = effectiveRowAudioPlanForEstimate(row);
    const label = deliverySizeLabel({
      format: row.format, duration: effectiveExportDuration(), audioPlan,
      fps: row.targetFps || data.fps, mp3Kbps: row.mp3Kbps,
      ...deliveryEstimateDimensions({ format: row.format, canvasW: data.canvasW, canvasH: data.canvasH,
        targetW: row.targetW, targetH: row.targetH, videoKbps: row.kbps }),
    });
    if (list.splitMode() === 'full') return label;
    const count = activeSplitSegments().length;
    return count > 0 ? `${label}（合計 ${count} 檔）` : label;
  }

  function renderRow(r, i) {
    const isWav = r.format === 'wav';
    const audioDelivery = isAudioDeliveryFormat(r.format);
    const preset = getDeliveryFormatPreset(r.format);
    const bdMode = r.format === 'bd-iso' ? bdVideoMode(r.targetFps) : null;
    const xdcamMode = r.format === 'xdcam-hd50' ? (xdcamVideoMode(r.targetFps, r.targetScan) || XDCAM_VIDEO_MODES[0]) : null;
    const displayMode = bdMode || xdcamMode || preset;
    const customSize = !audioDelivery && !preset &&
      (r.targetW != null || (r.targetH > 0 && ![720,1080,2160].includes(r.targetH)));
    const sizeOption = customSize ? 'custom' : r.targetH;

    const ap = r.format === 'mp3' ? normalizeDeliveryPresetAudio(r.format, r.audioPlan) : r.audioPlan;
    let audioDesc = '依專案音軌順序';
    const streams = ap?.streams || ap?.groups;
    const hasAnyDownmix = Array.isArray(streams) && streams.some(g => isDownmixLayout(g?.layout));
    const wavPerGroup = isWav && ap?.wavPackagingMode === 'perGroup' && Array.isArray(streams) && streams.length > 1;
    const proresDiscrete = r.format === 'prores' && ap?.proresAudioMode === 'discrete';
    const xdcamDiscrete = r.format === 'xdcam-hd50';
    const wavBusIds = isWav && !hasAnyDownmix && !wavPerGroup
      ? (Array.isArray(r.wavBusIds) ? r.wavBusIds
        : Array.isArray(r.audioBuses) ? r.audioBuses.map(bus => bus.id)
        : (Array.isArray(streams) && streams.length
          ? streams.flatMap(g => Array.isArray(g?.busIds) ? g.busIds : []).filter(Boolean)
          : null))
      : null;
    if (wavBusIds) {
      const count=wavBusIds.length;
      audioDesc=count===1 ? '已設定 Mono（1 軌）'
        : count===2 ? '已設定 Stereo（2 軌）'
        : `已設定 ${count} 軌（依選擇順序）`;
    } else if ((!isWav || hasAnyDownmix || wavPerGroup) && Array.isArray(streams)) {
      const gCounts = streams.map(g => {
        const lang = g.language && g.language !== 'zxx' ? `-${audioLanguageLabel(g.language)}` : '';
        if (g.layout === 'stereo' || g.layout === 'stereoLtRt') return `2.0${lang}`;
        if (g.layout === '2.1') return `2.1${lang}`;
        if (g.layout === 'stereoFrom21') return `2.0（2.1 降混）${lang}`;
        if (g.layout === 'stereoFrom51') return `2.0（5.1 降混）${lang}`;
        if (g.layout === 'stereoFrom71') return `2.0（7.1 降混）${lang}`;
        if (g.layout === 'surround51From71') return `5.1（7.1 降混）${lang}`;
        if (g.layout === '5.1') return `5.1${lang}`;
        if (g.layout === '7.1') return `7.1${lang}`;
        if (g.layout === 'mono') return `1.0${lang}`;
        return (g.layout || '2.0') + lang;
      });
      const tCount = streams.reduce((acc, g) => acc + layoutOutputWidth(g.layout || 'stereo'), 0);
      const runs = [];
      for (const lbl of gCounts) {
        const prev = runs.at(-1);
        if (prev && prev.label === lbl) prev.count += 1;
        else runs.push({ label: lbl, count: 1 });
      }
      const compactCounts = runs
        .map(({ label, count }) => (count >= 2) ? `${label} × ${count}` : label)
        .join(' + ');
      audioDesc = gCounts.length ? `${compactCounts} (${tCount} 軌)` : '無';
      if (proresDiscrete || xdcamDiscrete) audioDesc += ' · 離散單聲道';
      if (wavPerGroup) audioDesc += ` · 依群組拆檔（共 ${streams.length} 檔）`;
    }
    if (r.format === 'mp3' && streams?.length === 1) {
      audioDesc = streams[0].layout === 'mono' ? 'Mono'
        : ['2.1', '5.1', '7.1'].includes(streams[0].layout) ? `${streams[0].layout} 降混為 Stereo`
          : isDownmixLayout(streams[0].layout) ? '降混為 Stereo' : 'Stereo';
    }
    const projectBuses = data.audioProject?.buses || [];
    const busNames = new Map(projectBuses.map((bus, index) => [String(bus.id), `A${index + 1}`]));
    const busTag = id => busNames.get(String(id)) || '未指定';
    const channelMapping = (ids, layout = '', channelOrder = 'smpte') => {
      const labels = layout === 'stereo' ? ['左', '右']
        : layout === 'stereoLtRt' ? ['Lt', 'Rt']
        : layout ? uiChannelLabels(layout, channelOrder, { short: true })
        : null;
      return ids.map((id, channel) =>
        `${labels?.[channel] || `Ch ${channel + 1}`} ← ${busTag(id)}`).join('、');
    };
    const downmixStreams = Array.isArray(streams)
      ? streams.filter(stream => isDownmixLayout(stream?.layout) && Array.isArray(stream.busIds) && stream.busIds.length)
      : [];
    if (wavBusIds?.length) {
      audioDesc += ` · ${channelMapping(wavBusIds, wavBusIds.length === 2 ? 'stereo' : '')}`;
    } else if ((Array.isArray(r.audioBuses) || r.format === 'mp3') && streams?.length && !hasAnyDownmix) {
      audioDesc += ` · ${streams.map(stream => channelMapping(stream.busIds || [], stream.layout, stream.channelOrder)).join(' / ')}`;
    } else if (hasAnyDownmix && streams?.length) {
      const otherMappings = streams
        .filter(stream => !isDownmixLayout(stream?.layout))
        .map(stream => `${stream.name || stream.layout}：${channelMapping(stream.busIds || [], stream.layout, stream.channelOrder)}`);
      if (otherMappings.length) audioDesc += ` · ${otherMappings.join(' / ')}`;
    }
    const downmixDetailHtml = downmixStreams.length ? `<div class="delivery-downmix-detail">${downmixStreams.map((stream, sIdx) => {
      const b = stream.busIds.map(busTag);
      const title = downmixStreams.length > 1 || stream.layout !== 'stereoFrom51'
        ? `<div class="delivery-downmix-title">${escapeHTML(stream.name || `音軌 ${sIdx + 1}`)}（${stream.layout === 'surround51From71' ? '7.1 → 5.1 降混' : stream.layout === 'stereoFrom71' ? '7.1 → 2.0 降混' : stream.layout === 'stereoFrom21' ? '2.1 → 2.0 降混' : '5.1 → 2.0 降混'}）</div>` : '';
      if (stream.layout === 'stereoFrom21') {
        const [l, rBus, lfe] = b;
        return `${title}
          <div class="delivery-downmix-row"><span class="delivery-downmix-ch">左 (L)</span><span>← ${escapeHTML(l)}(L) 0dB ＋ ${escapeHTML(lfe)}(LFE) −6dB</span></div>
          <div class="delivery-downmix-row"><span class="delivery-downmix-ch">右 (R)</span><span>← ${escapeHTML(rBus)}(R) 0dB ＋ ${escapeHTML(lfe)}(LFE) −6dB</span></div>`;
      }
      if (stream.layout === 'stereoFrom71') {
        const [l, rBus, c, lfe, ch4, ch5, ch6, ch7] = b;
        const sf = stream.channelOrder === 'sideFirst';
        return `${title}
          <div class="delivery-downmix-row"><span class="delivery-downmix-ch">左 (L)</span><span>← ${escapeHTML(l)}(L) 0dB ＋ ${escapeHTML(c)}(C) −3dB ＋ ${escapeHTML(lfe)}(LFE) −6dB ＋ ${escapeHTML(ch4)}(${sf?'Lss':'Lb'}) −6dB ＋ ${escapeHTML(ch6)}(${sf?'Lrs':'Ls'}) −6dB</span></div>
          <div class="delivery-downmix-row"><span class="delivery-downmix-ch">右 (R)</span><span>← ${escapeHTML(rBus)}(R) 0dB ＋ ${escapeHTML(c)}(C) −3dB ＋ ${escapeHTML(lfe)}(LFE) −6dB ＋ ${escapeHTML(ch5)}(${sf?'Rss':'Rb'}) −6dB ＋ ${escapeHTML(ch7)}(${sf?'Rrs':'Rs'}) −6dB</span></div>`;
      }
      if (stream.layout === 'surround51From71') {
        const [l, rBus, c, lfe, ch4, ch5, ch6, ch7] = b;
        const sf = stream.channelOrder === 'sideFirst';
        return `${title}
          <div class="delivery-downmix-row"><span class="delivery-downmix-ch">L/R/C/LFE</span><span>← ${escapeHTML(l)} / ${escapeHTML(rBus)} / ${escapeHTML(c)} / ${escapeHTML(lfe)} (0 dB 直通)</span></div>
          <div class="delivery-downmix-row"><span class="delivery-downmix-ch">Ls / Rs</span><span>← ${escapeHTML(ch4)}(${sf?'Lss':'Lb'})＋${escapeHTML(ch6)}(${sf?'Lrs':'Ls'}) (−3 dB) ／ ${escapeHTML(ch5)}(${sf?'Rss':'Rb'})＋${escapeHTML(ch7)}(${sf?'Rrs':'Rs'}) (−3 dB)</span></div>`;
      }
      const [l, rBus, c, lfe, ls, rs] = b;
      return `${title}
        <div class="delivery-downmix-row"><span class="delivery-downmix-ch">左 (L)</span><span>← ${escapeHTML(l)}(L) 0dB ＋ ${escapeHTML(c)}(C) −3dB ＋ ${escapeHTML(lfe)}(LFE) −6dB ＋ ${escapeHTML(ls)}(Ls) −3dB</span></div>
        <div class="delivery-downmix-row"><span class="delivery-downmix-ch">右 (R)</span><span>← ${escapeHTML(rBus)}(R) 0dB ＋ ${escapeHTML(c)}(C) −3dB ＋ ${escapeHTML(lfe)}(LFE) −6dB ＋ ${escapeHTML(rs)}(Rs) −3dB</span></div>`;
    }).join('')}<div class="delivery-downmix-limit">防爆音：4× 超取樣 −1.0 dBTP 真峰值限制（LFE 均分左右、低於上限不壓縮）${r.format === 'mod-fhd' ? ' · MOD 另依 −12 dBTP／−18 LUFS 規範' : ''}</div></div>` : '';

    const subSel = r.subtitleSelection;
    const allTracks = data.tracks || [];
    const subGroupSummary = buildSubtitleGroups(allTracks);
    const showGroupOpts = subGroupSummary.groups.length >= 2
      || subGroupSummary.groups.some(g => g.trackIndices.length >= 2 || g.hasManualMember);
    const matchedGroup = Array.isArray(subSel) ? findSubtitleGroupByIndices(allTracks, subSel) : null;
    const subSelVal = subSel === 'none' ? 'none'
      : (Array.isArray(subSel) && subSel.length
        ? (matchedGroup && showGroupOpts ? `group:${matchedGroup.name}`
          : (subSel.length === 1 ? `track:${subSel[0]}` : 'custom'))
        : 'visible');
    const groupOptsHtml = showGroupOpts
      ? `<optgroup label="整組字幕（含對白／字卡／歌詞）">${subGroupSummary.groups.map(grp =>
        `<option value="${escapeHTML(`group:${grp.name}`)}" ${subSelVal === `group:${grp.name}` ? 'selected' : ''}>整組：${escapeHTML(grp.name)}（${grp.trackIndices.length} 軌${grp.metaLabel ? ` · ${escapeHTML(grp.metaLabel)}` : ''}）</option>`
      ).join('')}</optgroup>`
      : '';
    const customSelectedOptHtml = subSelVal === 'custom'
      ? `<option value="custom" selected>自訂多軌（已選 ${subSel.length} 軌：${escapeHTML(subSel.slice(0, 2).map(idx => allTracks[idx]?.name || `軌道 ${idx + 1}`).join('、'))}${subSel.length > 2 ? '…' : ''}）</option>`
      : '';
    const trackOpts = allTracks.map((t, tkIdx) => {
      const resolved = resolveSubtitleTrackMeta(t);
      const subLbl = resolved.subtitleLanguage ? subtitleLanguageLabel(resolved.subtitleLanguage) : '';
      const audLbl = resolved.audioLanguage ? audioLanguageLabel(resolved.audioLanguage) : '';
      const lang = subLbl && audLbl
        ? ` [${subLbl}/${audLbl}]`
        : ((subLbl || audLbl) ? ` [${subLbl || audLbl}]` : '');
      return `<option value="track:${tkIdx}" ${subSelVal === `track:${tkIdx}` ? 'selected' : ''}>僅燒錄：${escapeHTML(t?.name || `軌道 ${tkIdx + 1}`)}${escapeHTML(lang)}</option>`;
    }).join('');
    const multiPickOptHtml = allTracks.length > 1
      ? '<option value="__pick_multi__">自訂多選字幕軌…</option>'
      : '';
    const selectedAudioLang = matchedGroup?.effectiveAudioLanguage
      || (Array.isArray(subSel) && subSel.length === 1 ? resolveSubtitleTrackMeta(allTracks[subSel[0]]).effectiveAudioLanguage : '');
    const projectStreamsForPair = data.audioProject?.exportLayout?.streams || [];
    const pairableStreams = selectedAudioLang
      ? pairStreamsForDeliveryFormat(projectStreamsForPair, selectedAudioLang, r.format)
      : [];
    const normalizedTargetLang = normalizeAudioLanguage(selectedAudioLang || '');
    const activeNonMeLangs = (!audioDelivery && subSel !== 'none' && normalizedTargetLang && Array.isArray(streams))
      ? [...new Set(streams
          .filter(s => s && !String(s.role || '').endsWith('ME') && s.language && s.language !== 'zxx')
          .map(s => normalizeAudioLanguage(s.language))
          .filter(Boolean))]
      : [];
    const hasLangMismatch = activeNonMeLangs.length > 0 && !activeNonMeLangs.includes(normalizedTargetLang);
    const mismatchHtml = hasLangMismatch
      ? `<span class="delivery-lang-mismatch" role="status" title="目前燒錄字幕對應「${escapeHTML(audioLanguageLabel(normalizedTargetLang))}」發音，但輸出音訊為「${escapeHTML(activeNonMeLangs.map(audioLanguageLabel).join('／'))}」">語言未配對：字幕為${escapeHTML(audioLanguageLabel(normalizedTargetLang))}音，音訊為${escapeHTML(activeNonMeLangs.map(audioLanguageLabel).join('／'))}</span>`
      : '';
    const pairBtnHtml = pairableStreams.length
      ? `<button type="button" class="ev-pair-audio-btn delivery-btn-audio${hasLangMismatch ? ' is-attention' : ''}" data-idx="${i}" data-lang="${escapeHTML(selectedAudioLang)}" title="將此項目的輸出音軌切換為「${escapeHTML(audioLanguageLabel(selectedAudioLang))}」對應音軌（${escapeHTML(pairableStreams.map(s => s.name || s.layout).join(' + '))}）">配對${escapeHTML(audioLanguageLabel(selectedAudioLang))}音軌</button>`
      : '';
    const editMultiSubBtnHtml = subSelVal === 'custom'
      ? `<button type="button" class="ev-sub-custom-btn delivery-btn-audio" data-idx="${i}" title="重新勾選此項目要燒錄的多條字幕軌">選軌</button>`
      : '';
    const subtitleSelectHtml = `<label class="delivery-sub-picker delivery-sub-chip" title="獨立指定此交付項目要燒錄的字幕分組或軌道（支援整組對白／字卡／歌詞、多選軌或無字乾淨版）">
      <span class="delivery-options-label">字幕</span>
      <select class="ev-sub-sel delivery-select" data-idx="${i}">
        <option value="visible" ${subSelVal === 'visible' ? 'selected' : ''}>目前可見軌（${escapeHTML(activeSubs.length ? activeSubs.join(', ') : '無字幕')}）</option>
        <option value="none" ${subSelVal === 'none' ? 'selected' : ''}>不燒字幕（無字乾淨版）</option>
        ${groupOptsHtml}
        ${customSelectedOptHtml}
        <optgroup label="單一字幕軌">${trackOpts}</optgroup>
        ${multiPickOptHtml}
      </select>
    </label>${editMultiSubBtnHtml}${pairBtnHtml}${mismatchHtml}`;

    let aspectBadgeHtml = '';
    if (!audioDelivery && data.canvasW > 0 && data.canvasH > 0) {
      const srcAspect = data.canvasW / data.canvasH;
      let dstAspect = srcAspect;
      let dstLabel = '';
      if (preset) {
        if (preset.displayAspect === '4:3') {
          dstAspect = 4 / 3;
          dstLabel = '4:3';
        } else if (preset.displayAspect === '16:9' || preset.kind === 'disc' || preset.kind === 'mxf' || r.format === 'mod-fhd') {
          dstAspect = 16 / 9;
          dstLabel = '16:9';
        } else if (displayMode?.width > 0 && displayMode?.height > 0) {
          dstAspect = displayMode.width / displayMode.height;
          dstLabel = `${displayMode.width}×${displayMode.height}`;
        }
      } else if (customSize && Number(r.targetW) > 0 && Number(r.targetH) > 0) {
        dstAspect = Number(r.targetW) / Number(r.targetH);
        dstLabel = `${r.targetW}×${r.targetH}`;
      }
      if (dstAspect > 0 && Math.abs(Math.log(srcAspect / dstAspect)) > 0.04) {
        const padSide = srcAspect < dstAspect ? '左右補黑邊' : '上下補黑邊';
        aspectBadgeHtml = `<span class="delivery-aspect-badge" title="專案畫布 ${data.canvasW}×${data.canvasH} 與輸出比例（${dstLabel || '目標尺寸'}）不同，將維持原比例並於${padSide}">等比縮放 · ${padSide}</span>`;
      }
    }

    return `
      <section class="delivery-card" data-row-idx="${i}" aria-label="輸出項目 ${i + 1}">
        <div class="delivery-card-head">
          <span class="delivery-item-title">項目 ${i + 1}</span>
          <span class="delivery-size" title="依輸出時長、編碼與聲道估算。實際大小會隨畫面內容與封裝而異。">${estimatedSize(r)}</span>
          ${preset ? '<span class="delivery-fixed-badge">固定規格</span>' : ''}${aspectBadgeHtml}
          <button type="button" class="ev-dup delivery-btn-dup" data-idx="${i}" aria-label="複製輸出項目 ${i + 1}" title="複製此輸出項目的格式、儲存位置與音軌設定">複製</button>
          <button type="button" class="ev-del delivery-btn-del" data-idx="${i}" aria-label="刪除輸出項目 ${i + 1}" title="刪除此輸出項目">刪除</button>
        </div>
        <div class="delivery-spec-grid${r.format === 'mp3' ? ' delivery-spec-grid--mp3' : ''}">
          <label class="delivery-field delivery-field--format"><span>交付格式</span>
            <select class="ev-format delivery-select" data-idx="${i}">
              ${renderDeliveryFormatOptionsHtml(r.format, { hasProjectAudio, audioOnly, projectFps: data.fps })}
            </select>
          </label>
          ${r.format === 'mp3' ? `<label class="delivery-field"><span>MP3 音訊碼率（48 kHz）</span><select class="ev-mp3-kbps delivery-select" data-idx="${i}">${MP3_BITRATES.map(rate => `<option value="${rate}" ${rate === normalizeMp3Kbps(r.mp3Kbps) ? 'selected' : ''}>${rate} kbps</option>`).join('')}</select></label>` : ''}
          ${!audioDelivery ? `
            <div class="delivery-field"><label for="evRes${i}">畫面尺寸</label>
              <select id="evRes${i}" class="ev-res delivery-select" data-idx="${i}" ${preset?`disabled title="${escapeHTML(preset.label)} 此格率為 ${displayMode.width}×${displayMode.height}，${displayMode.scan === 'interlaced' ? '上場優先交錯掃描' : '循序掃描'}"`:''}>
                ${preset ? `<option value="${displayMode.height}" selected>${displayMode.width}×${displayMode.height}${displayMode.scan === 'interlaced' ? 'i' : 'p'}</option>` : `
                <option value="0" ${sizeOption===0?'selected':''}>專案畫布（${data.canvasW}×${data.canvasH}）</option>
                <option value="2160" ${sizeOption===2160?'selected':''}>4K (2160p)</option>
                <option value="1080" ${sizeOption===1080?'selected':''}>1080p</option>
                <option value="720" ${sizeOption===720?'selected':''}>720p</option>
                <option value="custom" ${customSize?'selected':''}>自訂...</option>
                `}
              </select>
            ${customSize ?
              `<div class="delivery-custom-size">
                <label class="delivery-field"><span>寬度（px）</span><input type="number" class="ev-custom-width delivery-input" data-idx="${i}" value="${escapeHTML(String(r.targetW ?? deliveryResolution({ canvasW: data.canvasW, canvasH: data.canvasH, targetH: r.targetH }).w))}" required min="16" max="8192" step="2"></label>
                <label class="delivery-field"><span>高度（px）</span><input type="number" class="ev-custom-res ev-custom-height delivery-input" data-idx="${i}" value="${escapeHTML(String(r.targetH))}" required min="16" max="8192" step="2"></label>
              </div>`
              : ''}
            </div>
            <label class="delivery-field delivery-field--fps"><span>${r.format === 'xdcam-hd50' ? '影格率與掃描' : '影格率'}</span>
              <select class="ev-fps delivery-select" data-idx="${i}" title="輸出影格率；維持原本播放時長" ${preset && r.format !== 'bd-iso' && r.format !== 'xdcam-hd50'?'disabled':''}>
                ${r.format === 'bd-iso'
                  ? availableBdVideoModes(data.fps).map(mode => `<option value="${mode.fps}" ${r.targetFps === mode.fps ? 'selected' : ''}>${mode.fps} FPS · ${mode.label}</option>`).join('')
                  : r.format === 'xdcam-hd50'
                    ? XDCAM_VIDEO_MODES.map(mode => `<option value="${mode.id}" ${xdcamMode?.id === mode.id ? 'selected' : ''}>${mode.fps} FPS · ${mode.label}</option>`).join('')
                    : preset ? `<option value="${preset.fps}" selected>${preset.fps} FPS（固定）</option>` : `
                <option value="0" ${!r.targetFps?'selected':''}>依專案 (${normalizeDeliveryFrameRate(data.fps)} FPS)</option>
                ${DELIVERY_FRAME_RATES.map(rate=>`<option value="${rate.value}" ${r.targetFps===rate.value?'selected':''}>${rate.label} FPS</option>`).join('')}
                `}
              </select>
            </label>
            ${preset?.kind === 'disc' ? '<div class="delivery-field"><span>視訊碼率</span><span class="delivery-disc-bitrate delivery-readonly">碼率依片長與容量自動計算</span></div>' : r.format==='h264' || preset ? `
              <label class="delivery-field delivery-field--bitrate"><span>視訊碼率</span><span class="delivery-unit-control">
                <input type="number" class="ev-kbps delivery-input" data-idx="${i}" value="${preset?.videoKbps || r.kbps}" min="1" ${preset?'disabled':''}><span>kbps</span>
              </span></label>
            ` : ''}
          ` : ''}
        </div>
        <div class="delivery-output-grid">
          <label class="delivery-field"><span>輸出檔名${list.splitMode() !== 'full' ? '（基礎檔名，自動補序號）' : ''}</span><input type="text" class="ev-name delivery-input" data-idx="${i}" value="${escapeHTML(r.customName || '')}" title="${escapeHTML(r.customName || '')}" placeholder="檔名（含副檔名）">${list.splitMode() !== 'full' ? `<span class="delivery-split-name-hint" data-name-hint="${i}">${escapeHTML(splitNamePreviewText(r.customName))}</span>` : ''}</label>
          ${IS_DESKTOP ? `<div class="delivery-field"><label for="evOutDir${i}">儲存位置</label><div class="delivery-dir-control">
            <input id="evOutDir${i}" type="text" class="ev-outdir delivery-input" data-idx="${i}" value="${escapeHTML(r.outDir || '')}" title="${escapeHTML(r.outDir || '')}" placeholder="選擇輸出資料夾">
            <button type="button" class="ev-dir-btn delivery-btn-browse" data-idx="${i}">瀏覽</button>
            ${list.count() > 1 && r.outDir ? `<button type="button" class="ev-dir-all-btn delivery-btn-browse" data-idx="${i}" title="將此儲存資料夾套用到清單內所有輸出項目">套用全部</button>` : ''}
          </div></div>` : ''}
        </div>
        <div class="delivery-card-options">
          <div class="delivery-audio-line"><span class="delivery-options-label">音訊</span>${hasAnyDownmix ? '<span class="delivery-downmix-badge">已啟用降混</span>' : ''}<span class="delivery-audio-info">${escapeHTML(audioDesc)}</span><button type="button" class="ev-audio-btn delivery-btn-audio" data-idx="${i}" title="獨立設定此輸出檔案的音軌群組、排序、降混與封裝方式">設定輸出音軌</button></div>
          ${!audioDelivery ? `<div class="delivery-visual-options">${subtitleSelectHtml}
            <label class="ev-tc-wrap delivery-tc-label" title="在畫面上燒入交付用時間碼"><input type="checkbox" class="ev-tc" data-idx="${i}" ${r.burnTimecode?'checked':''}><span>燒入時間碼</span></label>${IS_DESKTOP && ['h264','prores'].includes(r.format) ? `<span class="delivery-chapter-options" role="group" aria-label="影片書籤"><label class="delivery-tc-label" title="將專案備註寫入影片章節書籤"><input type="checkbox" class="ev-chapter-notes" data-idx="${i}" ${r.chapterNotes?'checked':''}><span>備註書籤</span></label></span>` : ''}</div>` : ''}
          ${downmixDetailHtml}
        </div>
        ${preset ? `<div class="delivery-preset-note">${preset.kind === 'disc' ? `最多 ${preset.maxAudioStreams} 條 Mono / Stereo / Lt/Rt / 2.1 / 5.1 · ${escapeHTML(preset.audioLabel)} · ${preset.sampleRate / 1000} kHz / ${preset.audioKbps} kbps／串流` : preset.kind === 'mxf' ? `最多 ${preset.maxAudioChannels} 聲道（自動展開為離散單聲道） · ${escapeHTML(preset.audioLabel)} · ${preset.sampleRate / 1000} kHz` : `單一 Stereo · ${escapeHTML(preset.audioLabel)} · ${preset.sampleRate / 1000} kHz / ${preset.audioKbps} kbps`}</div>` : ''}
        ${preset?.kind === 'mxf' ? '<div class="delivery-xdcam-output delivery-format-note">MXF OP1a · XDCAM HD422 50 Mbps CBR（MPEG-2 4:2:2 · BT.709 · 正方形像素 1:1），音軌依組別順序自動輸出為獨立 1ch 24-bit PCM 離散單聲道。</div>' : ''}
        ${preset?.transport === 'airline' ? `<div class="delivery-airline-output delivery-format-note">${preset.displayAspect ? `顯示比例 ${preset.displayAspect} · ` : ''}SubTool 自動合成影音，直接輸出 .mpg（MPEG-TS）。</div>` : ''}
        ${preset?.kind === 'disc' ? `<div class="delivery-disc-output delivery-format-note">${preset.capacityBytes / 1000000000} GB 容量上限 · 16:9 · 無選單、放入即播放 · 字幕依交付設定燒錄 · 輸出 .iso 光碟映像。${bdMode ? `所選 ${bdMode.fps} FPS 使用 ${bdMode.label} 光碟模式。` : ''}</div>` : ''}
        ${r.format === 'mod-fhd' ? '<div class="delivery-format-note">未設定專案音量平衡時，MOD 音訊自動套用 −12 dBTP 峰值上限與 −18 LUFS 響度目標；純靜音保持無聲。</div>' : ''}
      </section>
    `;
  }

  function $$ (sel) { return document.querySelectorAll(sel); }

  function syncProblemHighlights() {
    const c = $('evRowsContainer');
    if (!c) return;
    c.querySelectorAll('.delivery-card.is-invalid').forEach(el => el.classList.remove('is-invalid'));
    c.querySelectorAll('.input-error').forEach(el => {
      el.classList.remove('input-error');
      el.removeAttribute('aria-invalid');
    });
    const problems = list.problems();
    for (const prob of problems) {
      if (prob.code === 'missing-dir' && !hasAttemptedSubmit) continue;
      if (prob.index >= 0) {
        const card = c.querySelector(`.delivery-card[data-row-idx="${prob.index}"]`);
        if (!card) continue;
        card.classList.add('is-invalid');
        const target = prob.code === 'missing-dir' ? card.querySelector('.ev-outdir')
          : prob.code === 'missing-name' ? card.querySelector('.ev-name')
          : prob.code === 'custom-size' ? card.querySelector('.ev-custom-width, .ev-custom-height')
          : prob.code === 'preset-audio' ? card.querySelector('.ev-audio-btn')
          : null;
        if (target) {
          target.classList.add('input-error');
          if (target.matches('input, select')) target.setAttribute('aria-invalid', 'true');
        }
      } else if (prob.code === 'duplicate-path') {
        const seen = new Map();
        let nextRowIdx = 0;
        let lastGroupedRow = -1;
        list.outPaths().forEach(out => {
          const key = String(out.path || '').toLowerCase();
          let rIdx;
          if (Number.isInteger(out.rowIndex)) {
            rIdx = out.rowIndex;
            if (rIdx !== lastGroupedRow) {
              nextRowIdx = rIdx + 1;
              lastGroupedRow = rIdx;
            }
          } else {
            rIdx = nextRowIdx++;
            lastGroupedRow = -1;
          }
          if (seen.has(key)) {
            for (const dupIdx of [seen.get(key), rIdx]) {
              const card = c.querySelector(`.delivery-card[data-row-idx="${dupIdx}"]`);
              const input = card?.querySelector('.ev-name');
              card?.classList.add('is-invalid');
              input?.classList.add('input-error');
              input?.setAttribute('aria-invalid', 'true');
            }
          } else {
            seen.set(key, rIdx);
          }
        });
      }
    }
  }

  function updateSummaryStats() {
    const rowCount = $('evRowCount');
    if (rowCount) {
      const fileTotal = list.outPaths().length;
      if (list.splitMode() === 'full') {
        rowCount.textContent = fileTotal > list.count()
          ? `${list.count()} 項（共 ${fileTotal} 個檔案）`
          : `${list.count()} 項`;
      } else {
        rowCount.textContent = `${list.count()} 組規格（共 ${fileTotal} 個檔案）`;
      }
    }
    const totalSizeEl = $('evTotalSize');
    if (totalSizeEl) {
      let sumBytes = 0;
      let validCount = 0;
      for (const r of list.rows()) {
        const b = estimatedBytesForRow(r);
        if (b > 0 && Number.isFinite(b)) {
          sumBytes += b;
          validCount++;
        }
      }
      totalSizeEl.textContent = validCount > 0 && list.count() > 1 ? formatTotalBytesLabel(sumBytes) : '';
    }
  }

  function updateRows() {
    if (!session.isCurrent()) return;
    const c = $('evRowsContainer');
    if (!c) return;
    const active = c.contains(document.activeElement) ? document.activeElement : null;
    const focusClass = isTextEntry(active) && [...active.classList].find(name => name.startsWith('ev-'));
    const focusIndex = active ? Number(active.dataset.idx) : -1;
    const selection = active?.tagName === 'INPUT' && active.type === 'text'
      ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
    c.innerHTML = list.count() ? list.rows().map((r, i) => renderRow(r, i)).join('')
      : '<p class="delivery-empty" role="status">尚未設定輸出項目。按「新增輸出項目」選擇格式與儲存位置。</p>';
    c.querySelectorAll('.ev-format').forEach(el => { el.title = el.selectedOptions[0]?.textContent || ''; });
    updateSummaryStats();
    
    const idxOf = e => +e.target.dataset.idx;
    const after = () => { updateRows(); checkConflicts(); };

    c.querySelectorAll('.ev-name, .ev-outdir, .ev-kbps, .ev-custom-width, .ev-custom-height').forEach(input => {
      input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          e.stopPropagation();
          input.blur();
        }
      });
    });

    $$('.ev-mp3-kbps').forEach(el => el.onchange = e => { list.setMp3Kbps(idxOf(e), e.target.value); after(); });
    $$('.ev-format').forEach(el => el.onchange = e => { list.setFormat(idxOf(e), e.target.value); after(); });
    $$('.ev-res').forEach(el => el.onchange = e => {
      if (e.target.value === 'custom') {
        const size = deliveryResolution({ canvasW: data.canvasW, canvasH: data.canvasH, targetH: 480 });
        list.setCustomResolution(idxOf(e), size.w, size.h);
      } else list.setTargetHeight(idxOf(e), Number(e.target.value));
      after();
    });
    c.querySelectorAll('.delivery-custom-size').forEach(pair => {
      const width = pair.querySelector('.ev-custom-width'), height = pair.querySelector('.ev-custom-height');
      const card = pair.closest('.delivery-card'), index = Number(width.dataset.idx);
      const syncSize = () => {
        list.setCustomResolution(index, width.valueAsNumber, height.valueAsNumber);
        const row = list.get(index);
        const name = card.querySelector('.ev-name'), kbps = card.querySelector('.ev-kbps');
        name.value = name.title = row.customName;
        if (kbps) kbps.value = row.kbps;
        card.querySelector('.delivery-size').textContent = estimatedSize(row);
      };
      pair.oninput = () => { syncSize(); submission.invalidatePreview(); };
      pair.onchange = () => { syncSize(); checkConflicts(); };
    });
    $$('.ev-fps').forEach(el => el.onchange = e => { list.setTargetFps(idxOf(e), e.target.value); after(); });
    $$('.ev-kbps').forEach(el => {
      el.oninput = el.onchange = e => {
        const index = idxOf(e);
        list.setKbps(index, e.target.value);
        el.closest('.delivery-card').querySelector('.delivery-size').textContent = estimatedSize(list.get(index));
        updateSummaryStats();
      };
    });
    // 文字欄位失焦時若重建整列，下一個被點擊的 input 會在 mouseup 前消失，
    // 看起來就像檔名完全無法輸入。輸入時同步草稿，失焦只更新驗證與欄位顯示。
    $$('.ev-name').forEach(el => {
      const updateHint = idx => {
        const hint = c.querySelector(`[data-name-hint="${idx}"]`);
        if (hint) hint.textContent = splitNamePreviewText(list.get(idx)?.customName);
      };
      el.oninput = e => { const idx = idxOf(e); list.setName(idx, e.target.value); updateHint(idx); submission.invalidatePreview(); };
      el.onchange = e => {
        const idx = idxOf(e);
        list.setName(idx, e.target.value);
        const name = list.get(idx)?.customName || '';
        e.target.value = name;
        e.target.title = name;
        updateHint(idx);
        checkConflicts();
      };
    });
    $$('.ev-outdir').forEach(el => {
      el.oninput = e => { list.setOutDir(idxOf(e), e.target.value); submission.invalidatePreview(); };
      el.onchange = e => {
        list.setOutDir(idxOf(e), e.target.value);
        e.target.title = e.target.value;
        checkConflicts();
      };
    });
    $$('.ev-tc').forEach(el => el.onchange = e => { list.setBurnTimecode(idxOf(e), e.target.checked); after(); });
    const openMultiSubtitlePicker = rowIdx => {
      const row = list.get(rowIdx);
      if (!row) return;
      const allTracks = data.tracks || [];
      const curSel = row.subtitleSelection;
      const checkedSet = new Set(
        curSel === 'none' ? []
          : Array.isArray(curSel) ? curSel
            : allTracks.map((t, idx) => (t?.visible !== false ? idx : -1)).filter(idx => idx >= 0)
      );
      const { groups, ungrouped } = buildSubtitleGroups(allTracks);
      const groupHtml = groups.map(grp => {
        const allChecked = grp.trackIndices.every(idx => checkedSet.has(idx));
        const membersHtml = grp.trackIndices.map(idx => {
          const t = allTracks[idx];
          return `<label class="ev-sub-pick-item" style="display:flex;align-items:center;gap:6px;padding:2px 0 2px 20px"><input type="checkbox" class="ev-sub-pick-tk" data-group="${escapeHTML(grp.name)}" value="${idx}" ${checkedSet.has(idx) ? 'checked' : ''}><span>${escapeHTML(t?.name || `軌道 ${idx + 1}`)}</span></label>`;
        }).join('');
        return `<div class="ev-sub-pick-group" style="margin-bottom:8px;padding:6px 8px;border:1px solid var(--border);border-radius:6px">
          <label style="display:flex;align-items:center;gap:6px;font-weight:700;margin-bottom:4px"><input type="checkbox" class="ev-sub-pick-grp" data-group="${escapeHTML(grp.name)}" ${allChecked ? 'checked' : ''}><span>${escapeHTML(grp.name)}（${grp.trackIndices.length} 軌${grp.metaLabel ? ` · ${escapeHTML(grp.metaLabel)}` : ''}）</span></label>
          ${membersHtml}
        </div>`;
      }).join('');
      const ungroupedHtml = ungrouped.length
        ? `<div class="ev-sub-pick-group" style="margin-bottom:8px;padding:6px 8px;border:1px solid var(--border);border-radius:6px">${ungrouped.map(({ trackIndex: idx, track: t }) =>
          `<label class="ev-sub-pick-item" style="display:flex;align-items:center;gap:6px;padding:2px 0"><input type="checkbox" class="ev-sub-pick-tk" value="${idx}" ${checkedSet.has(idx) ? 'checked' : ''}><span>${escapeHTML(t?.name || `軌道 ${idx + 1}`)}</span></label>`
        ).join('')}</div>`
        : '';
      closeModal({ committed: true });
      let pickHandled = false;
      const reopenParent = () => {
        if (pickHandled) return;
        pickHandled = true;
        if (ownsWorkspace()) {
          void showExportVideoDialog({ deliverables: list.rows(), splitMode: list.splitMode(), draft: data, ownsWorkspace, scrollToRow: rowIdx }, true);
        }
      };
      const pickSession = openModal(`選擇要燒錄的字幕軌 — 輸出項目 ${rowIdx + 1}`,
        `<div class="dlg-stack" style="max-height:58vh;overflow:auto">
          ${groupHtml}${ungroupedHtml}
        </div>`,
        [
          { label: '套用', primary: true, enterDefault: true, act: () => {
            if (!pickSession.isCurrent() || !ownsWorkspace()) return;
            const picked = [...document.querySelectorAll('.ev-sub-pick-tk:checked')]
              .map(cb => Number(cb.value))
              .filter(n => Number.isInteger(n) && n >= 0)
              .sort((a, b) => a - b);
            list.setSubtitleSelection(rowIdx, picked.length ? picked : 'none');
            pickHandled = true;
            pickSession.close({ committed: true });
            void showExportVideoDialog({ deliverables: list.rows(), splitMode: list.splitMode(), draft: data, ownsWorkspace, scrollToRow: rowIdx }, true);
          } },
          { label: '取消', act: () => {
            pickHandled = true;
            pickSession.close({ committed: true });
            if (ownsWorkspace()) void showExportVideoDialog({ deliverables: list.rows(), splitMode: list.splitMode(), draft: data, ownsWorkspace, scrollToRow: rowIdx }, true);
          } },
        ], { width: '480px', closeOnBackdrop: false, onDismiss: reopenParent });
      setTimeout(() => {
        document.querySelectorAll('.ev-sub-pick-grp').forEach(grpCb => {
          grpCb.addEventListener('change', () => {
            const g = grpCb.dataset.group;
            document.querySelectorAll('.ev-sub-pick-tk[data-group]').forEach(cb => {
              if (cb.dataset.group === g) cb.checked = grpCb.checked;
            });
          });
        });
        document.querySelectorAll('.ev-sub-pick-tk[data-group]').forEach(tkCb => {
          tkCb.addEventListener('change', () => {
            const g = tkCb.dataset.group;
            const members = [...document.querySelectorAll('.ev-sub-pick-tk[data-group]')].filter(cb => cb.dataset.group === g);
            const grpCb = [...document.querySelectorAll('.ev-sub-pick-grp[data-group]')].find(cb => cb.dataset.group === g);
            if (grpCb) grpCb.checked = members.length > 0 && members.every(cb => cb.checked);
          });
        });
      }, 0);
    };

    $$('.ev-sub-sel').forEach(el => el.onchange = e => {
      const idx = idxOf(e);
      const v = e.target.value;
      if (v === '__pick_multi__') {
        openMultiSubtitlePicker(idx);
        return;
      }
      if (v === 'none') list.setSubtitleSelection(idx, 'none');
      else if (v.startsWith('group:')) {
        const gName = v.slice(6);
        const grp = buildSubtitleGroups(data.tracks || []).groups.find(g => g.name === gName);
        if (grp && grp.trackIndices.length) list.setSubtitleSelection(idx, grp.trackIndices);
      } else if (v.startsWith('track:')) list.setSubtitleSelection(idx, [Number(v.slice(6))]);
      else if (v === 'visible') list.setSubtitleSelection(idx, 'visible');
      after();
    });
    $$('.ev-sub-custom-btn').forEach(el => el.onclick = e => openMultiSubtitlePicker(idxOf(e)));
    $$('.ev-pair-audio-btn').forEach(el => el.onclick = e => {
      const idx = idxOf(e);
      const lang = e.currentTarget.dataset.lang || '';
      const row = list.get(idx);
      if (!row || !lang) return;
      const projectStreams = data.audioProject?.exportLayout?.streams || [];
      const matched = pairStreamsForDeliveryFormat(projectStreams, lang, row.format);
      if (!matched.length) { showToast('專案中尚無對應此語言的音軌群組'); return; }
      const nextSpec = buildPairedAudioSpec(data.audioProject, row, matched);
      list.applyRow(idx, applyDeliveryAudioSpec(row, nextSpec));
      showToast(`已配對「${audioLanguageLabel(lang)}」音軌（${matched.map(s => s.name || s.layout).join(' + ')}）`);
      after();
    });
    $$('.ev-chapter-notes').forEach(el => el.onchange = e => { list.setChapterOptions(idxOf(e), { chapterNotes: e.target.checked }); });

    const pickDir = async e => {
      const idx = idxOf(e);
      const button = e.currentTarget;
      const previousDir = list.get(idx)?.outDir;
      const p = await DESK.exportDirectory([]);
      if (!session.isCurrent() || !button.isConnected || list.get(idx)?.outDir !== previousDir) return;
      if (p) {
        if (State.audioProject && typeof State.audioProject === 'object') {
          _sessionExportDirs.set(State.audioProject, p);
        }
        list.setOutDir(idx, p);
        after();
      }
    };
    $$('.ev-dir-btn').forEach(el => el.onclick = pickDir);
    $$('.ev-outdir').forEach(el => {
      el.ondblclick = e => {
        if (!e.currentTarget.value.trim()) void pickDir(e);
      };
    });
    $$('.ev-dir-all-btn').forEach(el => el.onclick = e => {
      const dir = list.get(idxOf(e))?.outDir;
      if (!dir) return;
      list.applyOutDirToAll(dir);
      showToast(`已將儲存位置套用至全部 ${list.count()} 個輸出項目`);
      after();
    });
    $$('.ev-dup').forEach(el => el.onclick = e => {
      const idx = idxOf(e);
      list.duplicateAt(idx);
      after();
      $('evRowsContainer')?.children[idx + 1]?.scrollIntoView?.({ block: 'nearest' });
    });
    $$('.ev-del').forEach(el => el.onclick = e => { list.removeAt(idxOf(e)); after(); });

    $$('.ev-audio-btn').forEach(el => el.onclick = e => {
      const idx = idxOf(e);
      const audioSpec = createDeliveryAudioSpec(data.audioProject, list.get(idx));
      closeModal({ committed: true });
      const deliveryFormat = list.get(idx).format;
      AudioRouting.openDeliveryOutputSettings(audioSpec, ({ saved, spec } = {}) => {
        if (!ownsWorkspace()) return;
        if (saved && spec) list.applyRow(idx, applyDeliveryAudioSpec(list.get(idx), spec));
        void showExportVideoDialog({ deliverables: list.rows(), splitMode: list.splitMode(), draft: data, ownsWorkspace, scrollToRow: idx }, true);
      }, { deliveryFormat });
    });
    syncProblemHighlights();
    if (focusClass) {
      const index = Math.min(focusIndex, list.count() - 1);
      const target = c.querySelector(`.${focusClass}[data-idx="${index}"]`);
      target?.focus();
      if (selection && target?.type === 'text') target.setSelectionRange(...selection);
    } else if (active) c.closest('.modal')?.focus({preventScroll:true});
  }

  const checkConflicts = () => {
    syncProblemHighlights();
    submission.previewConflicts();
  };

  const session = openModal('匯出影片', html, [
    { label: '取消', act: closeModal },
    { label: '加入匯出序列', id: 'evSubmitBtn', primary: true, enterDefault: true, act: async () => {
      hasAttemptedSubmit = true;
      const result = await submission.submit();
      if (session.isCurrent() && ownsWorkspace()) {
        if (result.status === 'invalid') {
          syncProblemHighlights();
          $('evRowsContainer')?.querySelector('.delivery-card.is-invalid')?.scrollIntoView?.({ block: 'nearest' });
          showToast(result.reason);
        }
        if (result.status === 'failed') {
          showToast('送出失敗: ' + (result.error.message || result.error),'error');
          console.error(result.error);
        }
        if (result.complete) session.close({ committed: true });
      }
      if (result.accepted && typeof DESK.openQueueMonitor === 'function') {
        setTimeout(() => { if (ownsWorkspace()) DESK.openQueueMonitor(); }, 150);
      }
    }}
  ], { width: 'min(920px,96vw)', closeOnBackdrop: false, onDismiss: () => submission.cancel(), onReplaced: () => submission.cancel() });

  const submission = createDeliverySubmission({
    list, initialProject: data, readProject: _captureExportDraft,
    isCurrent: () => session.isCurrent() && ownsWorkspace(),
    subscribeInvalidation: listener => Project.onWorkspaceInvalidated(listener),
    desktop: DESK,
    confirmOverwrite: paths => requestConfirmation('覆寫交付檔案', formatOverwriteConfirmation(paths), '覆寫檔案'),
    onChanged: ({ busy, warning, accepted }) => {
      const button = $('evSubmitBtn');
      if (button) {
        button.disabled = busy;
        button.textContent = busy ? '加入中…' : '加入匯出序列';
        if (busy) button.setAttribute('aria-busy', 'true');
        else button.removeAttribute('aria-busy');
      }
      const message = $('evConflictMsg');
      if (message) {
        const suppressInitialDirPrompt = !hasAttemptedSubmit && warning?.code === 'missing-dir';
        const effectiveWarning = suppressInitialDirPrompt ? null : warning;
        message.textContent = effectiveWarning?.message || '';
        message.style.display = effectiveWarning ? (effectiveWarning.kind === 'blocking' ? 'flex' : 'block') : 'none';
      }
      if (accepted) {
        updateRows();
        showToast(`排入佇列: ${accepted.name}`);
      }
    },
  });

  function syncSplitHeaderUI() {
    const mode = list.splitMode();
    $$('#evSplitModeGroup .delivery-split-btn').forEach(btn => {
      const active = btn.dataset.splitMode === mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    const durEl = $('evOutputDuration');
    if (durEl) {
      const customBadge = data.hasCustomRange ? ' <span class="delivery-tag-custom">自訂範圍</span>' : '';
      if (mode === 'full') {
        durEl.dataset.seconds = String(data.duration);
        durEl.innerHTML = `<b>${secToEncore(data.duration, data.fps, data.dropFrame)}</b>${customBadge}`;
      } else {
        const segs = activeSplitSegments();
        const sumDur = effectiveExportDuration();
        durEl.dataset.seconds = String(sumDur);
        durEl.innerHTML = `<b>${segs.length} 段</b> · <b>${secToEncore(sumDur, data.fps, data.dropFrame)}</b>${customBadge}`;
      }
    }
    const previewEl = $('evSplitPreview');
    if (previewEl) {
      if (mode === 'full') {
        previewEl.hidden = true;
        previewEl.innerHTML = '';
      } else {
        const segs = activeSplitSegments();
        const digits = Math.max(2, String(Math.max(1, segs.length)).length);
        previewEl.hidden = false;
        previewEl.innerHTML = segs.length
          ? `<div class="delivery-split-summary">${mode === 'clips' ? '各片段獨立匯出，檔名自動附加序號：' : '以空白區間切分（緊貼片段合併），檔名自動附加序號：'}</div>` +
            `<div class="delivery-split-chips">${segs.map((seg, idx) => {
              const num = String(idx + 1).padStart(digits, '0');
              const tcA = secToEncore(seg.timelineStart, data.fps, data.dropFrame);
              const tcB = secToEncore(seg.timelineEnd, data.fps, data.dropFrame);
              return `<span class="delivery-split-chip" title="${escapeHTML(seg.name || `分段 ${num}`)}"><b>_${num}</b> ${tcA} → ${tcB}</span>`;
            }).join('')}</div>`
          : '<div class="delivery-split-summary">目前範圍內沒有可切分的片段。</div>';
      }
    }
  }

  $$('#evSplitModeGroup .delivery-split-btn').forEach(btn => {
    btn.onclick = () => {
      const nextMode = normalizeDeliverySplitMode(btn.dataset.splitMode);
      if (nextMode === list.splitMode()) return;
      list.setSplitMode(nextMode, nextMode === 'full' ? 1 : segmentsForMode(nextMode).length);
      syncSplitHeaderUI();
      updateRows();
      checkConflicts();
    };
  });

  $('evAddRowBtn').onclick = () => {
    list.add(); updateRows(); checkConflicts();
    const newest = $('evRowsContainer')?.lastElementChild;
    if (typeof newest?.scrollIntoView === 'function') newest.scrollIntoView({ block: 'nearest' });
  };

  const evSeqSel = $('evSequenceSel');
  if (evSeqSel) {
    evSeqSel.onchange = async () => {
      if (!session.isCurrent()) return;
      const nextId = evSeqSel.value;
      if (!nextId || nextId === State.activeSequenceId) return;
      const prevDir = list.rows().find(row => row.outDir)?.outDir || '';
      session.close({ committed: true });
      switchTimelineSequence(nextId, { announce: false });
      if (prevDir && State.audioProject && typeof State.audioProject === 'object') {
        _sessionExportDirs.set(State.audioProject, prevDir);
      }
      if (typeof Media.waitForHistorySequenceRestore === 'function') {
        await Media.waitForHistorySequenceRestore();
      }
      void showExportVideoDialog();
    };
  }

  const batchLangBtn = $('evBatchLangBtn');
  if (batchLangBtn) {
    batchLangBtn.onclick = () => {
      const groups = allSubGroups.groups;
      if (groups.length < 2) return;
      if (!list.count()) list.add();
      const projectStreams = data.audioProject?.exportLayout?.streams || [];
      const replaceSingleDefault = list.count() === 1 && !Array.isArray(list.get(0)?.subtitleSelection) && list.get(0)?.subtitleSelection !== 'none';
      const startOffset = replaceSingleDefault ? 0 : list.count();
      const templateIdx = replaceSingleDefault ? 0 : list.count() - 1;
      const copiesToAdd = replaceSingleDefault ? groups.length - 1 : groups.length;
      for (let c = 0; c < copiesToAdd; c++) {
        list.duplicateAt(templateIdx);
      }
      groups.forEach((grp, gIdx) => {
        const targetIdx = startOffset + gIdx;
        list.setSubtitleSelection(targetIdx, grp.trackIndices);
        let row = list.get(targetIdx);
        if (row && grp.effectiveAudioLanguage) {
          const paired = pairStreamsForDeliveryFormat(projectStreams, grp.effectiveAudioLanguage, row.format);
          if (paired.length) {
            row = applyDeliveryAudioSpec(row, buildPairedAudioSpec(data.audioProject, row, paired));
            list.applyRow(targetIdx, row);
          }
        }
        const refreshed = list.get(targetIdx);
        if (refreshed) {
          const ext = extensionFor(refreshed.format);
          const baseDefault = list.defaultNameFor(targetIdx);
          const stem = baseDefault.toLowerCase().endsWith(ext) ? baseDefault.slice(0, -ext.length) : baseDefault;
          const cleanGrpTag = String(grp.name || `G${gIdx + 1}`).replace(/[<>:"/\\|?*\s]+/g, '');
          list.setName(targetIdx, `${stem}_${cleanGrpTag}${ext}`);
        }
      });
      updateRows();
      checkConflicts();
      showToast(`已依字幕語言分組建立 ${groups.length} 列輸出項目`);
    };
  }

  syncSplitHeaderUI();

  setTimeout(() => {
    if (!session.isCurrent()) return;
    updateRows();
    checkConflicts();
    if (Number.isInteger(initialDraft?.scrollToRow)) {
      $('evRowsContainer')?.children[initialDraft.scrollToRow]?.scrollIntoView?.({block:'nearest'});
    }
  }, 20);
}

/* ==============================================================================
   字幕檔案解析與匯入 (Sub Parsing & Intake)
   ============================================================================== */

export function detectSubFormat(text, ext) {
  if (ext === 'vtt') return 'vtt';
  if (ext === 'srt') return 'srt';
  if (ext === 'ass' || ext === 'ssa') return 'ass';
  if (/^\uFEFF?\s*WEBVTT(?:[ \t\r\n]|$)/i.test(text)) return 'vtt';
  if (/\[Script Info\]/i.test(text)) return 'ass';
  if (/^\d+\r?\n\d{2}:\d{2}:\d{2}[,\.]\d{3}/m.test(text)) return 'srt';
  if (/(?:^|\r?\n)(?:\d+:)?[0-5]\d:[0-5]\d\.\d{3}[ \t]+-->[ \t]+(?:\d+:)?[0-5]\d:[0-5]\d\.\d{3}/.test(text)) return 'vtt';
  if (/(\d{1,2}:\d{2}:\d{2}[:;]\d{2}|--:--:--:--)[ \t]+(\d{1,2}:\d{2}:\d{2}[:;]\d{2}|--:--:--:--)/m.test(text)) return 'encore';
  return 'txt';
}

export function _parseSubtitleText(text, kind, grid=State) {
  if (kind === 'vtt') return SubFormats.parseVTT(text);
  if (kind === 'srt') return SubFormats.parseSRT(text);
  if (kind === 'ass') return SubFormats.parseASS(text);
  if (kind === 'encore') return SubFormats.parseEncore(text, grid.fps, grid.dropFrame);
  return SubFormats.parseTXT(text);
}

export function _subtoolFpsValue(parsed) {
  const metadata = parsed?.subtool;
  const fps = Number(metadata?.fps);
  if (!Number.isFinite(fps)) return null;
  if (Math.abs(fps - 23.976) < 0.01) return '23.976';
  if (Math.abs(fps - 24) < 0.01) return '24';
  if (Math.abs(fps - 25) < 0.01) return '25';
  if (Math.abs(fps - 29.97) < 0.01) return metadata.dropFrame ? '29.97df' : '29.97';
  if (Math.abs(fps - 30) < 0.01) return '30';
  return null;
}

export function _parsedSubtitleCount(parsed) {
  return Array.isArray(parsed?.subtool?.cues) ? parsed.subtool.cues.length : (parsed?.length || 0);
}

let subtitleImportRequest = 0;
let subtitleImportModal = null;
const subtitleImportDrafts = new WeakMap();
function importGrid(value) {
  return {fps:snapFps(parseFloat(value)),dropFrame:String(value).endsWith('df')};
}
function beginSubtitleImport(){
  const request=++subtitleImportRequest;
  subtitleImportModal?.close();
  subtitleImportModal=null;
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  return () => request===subtitleImportRequest && ownsWorkspace();
}

function _askFpsModal(defaultValue = '29.97', detectedSubtoolAss = false, owns=()=>true) {
  return new Promise(resolve => {
    let done=false;
    const cancel=()=>{ if(done) return; done=true; resolve(null); };
    const finish=value=>{ if(done || !session.isCurrent()) return; done=true; session.close({committed:true}); resolve(owns()?value:null); };
    const FPS_OPTS = [
      { v: '23.976', l: '23.98' }, { v: '24', l: '24' }, { v: '25', l: '25' },
      { v: '29.97df', l: '29.97 (Drop-frame)' }, { v: '29.97', l: '29.97 (Non-Drop-frame)' }, { v: '30', l: '30' },
    ];
    const opts = FPS_OPTS.map(o => `<option value="${o.v}"${o.v === defaultValue ? ' selected' : ''}>${o.l}</option>`).join('');
    const session=openModal('選擇影格率 (FPS)',
      `<div class="dlg-stack">` +
      `<p class="dlg-hint">${detectedSubtoolAss ? '已偵測原始影格率，可確認或調整：' : '尚未載入影片，請選擇字幕影格率：'}</p>` +
      `<div class="dlg-field"><label for="importFpsSel">影格率（FPS）</label><select id="importFpsSel">${opts}</select></div>` +
      `</div>`,
      [{ label: '確定', primary: true, enterDefault: true, act: () => finish($('importFpsSel').value) },
      { label: '取消', act: () => session.close() }],
      {onDismiss:cancel,onReplaced:cancel}
    );
    subtitleImportModal=session;
  });
}

const ENCORE_SOURCE_FPS_OPTIONS = [
  { v: '23.976', fps: 23.976, df: false, l: '23.98' },
  { v: '24', fps: 24, df: false, l: '24' },
  { v: '25', fps: 25, df: false, l: '25' },
  { v: '29.97df', fps: 29.97, df: true, l: '29.97 (Drop-frame)' },
  { v: '29.97', fps: 29.97, df: false, l: '29.97 (Non-Drop-frame)' },
  { v: '30', fps: 30, df: false, l: '30' },
  { v: '50', fps: 50, df: false, l: '50' },
  { v: '59.94df', fps: 59.94, df: true, l: '59.94 (Drop-frame)' },
  { v: '59.94', fps: 59.94, df: false, l: '59.94 (Non-Drop-frame)' },
  { v: '60', fps: 60, df: false, l: '60' },
];

function formatProjectFpsLabel(fps, dropFrame = false) {
  const exact = getExactFps(fps || 25);
  if (Math.abs(exact - 24000 / 1001) < 0.01) return '23.98 fps';
  if (Math.abs(exact - 30000 / 1001) < 0.01) return dropFrame ? '29.97 (DF) fps' : '29.97 (NDF) fps';
  if (Math.abs(exact - 60000 / 1001) < 0.01) return dropFrame ? '59.94 (DF) fps' : '59.94 (NDF) fps';
  return `${Math.round(exact)} fps`;
}

function convertParsedCuesToGrid(parsed, targetFps, targetDropFrame = false) {
  const exactTarget = getExactFps(targetFps || 25);
  const minDur = 1 / exactTarget;
  for (const cue of parsed) {
    if (cue.timed === false) continue;
    const start = snapTimeToFrame(Math.max(0, Number(cue.start) || 0), targetFps, targetDropFrame);
    let end = snapTimeToFrame(Math.max(0, Number(cue.end) || 0), targetFps, targetDropFrame);
    if (end < start + minDur - 1e-9) end = snapTimeToFrame(start + minDur, targetFps, targetDropFrame);
    cue.start = start;
    cue.end = end;
  }
  return parsed;
}

function _askHigherFpsConvertModal(overflow, targetGrid, owns = () => true) {
  const targetExact = getExactFps(targetGrid.fps || 25);
  const targetLabel = formatProjectFpsLabel(targetGrid.fps, targetGrid.dropFrame);
  const candidates = ENCORE_SOURCE_FPS_OPTIONS.filter(
    o => Math.round(getExactFps(o.fps)) >= overflow.maxHigherFrame && getExactFps(o.fps) > targetExact + 0.01,
  );
  if (!candidates.length) return Promise.resolve({ mode: 'keep' });

  const pickDefault = () => {
    if (overflow.maxHigherFrame <= 30) {
      if (overflow.hasDropFrameSemicolon && candidates.some(o => o.v === '29.97df')) return '29.97df';
      if (candidates.some(o => o.v === '29.97')) return '29.97';
      if (candidates.some(o => o.v === '30')) return '30';
    } else {
      if (overflow.hasDropFrameSemicolon && candidates.some(o => o.v === '59.94df')) return '59.94df';
      if (candidates.some(o => o.v === '59.94')) return '59.94';
      if (candidates.some(o => o.v === '60')) return '60';
    }
    return candidates[0].v;
  };
  const defaultVal = pickDefault();
  const opts = candidates.map(o => `<option value="${o.v}"${o.v === defaultVal ? ' selected' : ''}>${o.l}</option>`).join('');
  const maxFrameStr = String(overflow.maxHigherFrame).padStart(2, '0');

  return new Promise(resolve => {
    let done = false;
    const cancel = () => { if (done) return; done = true; resolve(null); };
    const finish = result => {
      if (done || !session.isCurrent()) return;
      done = true;
      session.close({ committed: true });
      resolve(owns() ? result : null);
    };

    const renderPreview = selectedVal => {
      const box = $('importSourceFpsPreview');
      if (!box) return;
      const opt = candidates.find(o => o.v === selectedVal) || candidates[0];
      if (!overflow.sample || !opt) { box.textContent = ''; return; }
      const srcStart = encoreToSec(overflow.sample.startTc, opt.fps, opt.df);
      const srcEnd = encoreToSec(overflow.sample.endTc, opt.fps, opt.df);
      const minDur = 1 / targetExact;
      const convStart = snapTimeToFrame(Math.max(0, srcStart), targetGrid.fps, targetGrid.dropFrame);
      let convEnd = snapTimeToFrame(Math.max(0, srcEnd), targetGrid.fps, targetGrid.dropFrame);
      if (convEnd < convStart + minDur - 1e-9) convEnd = snapTimeToFrame(convStart + minDur, targetGrid.fps, targetGrid.dropFrame);
      const dstStartTc = secToEncore(convStart, targetGrid.fps, targetGrid.dropFrame);
      const dstEndTc = secToEncore(convEnd, targetGrid.fps, targetGrid.dropFrame);
      box.innerHTML = `<span>範例換算</span><b>${escapeHTML(overflow.sample.startTc)} – ${escapeHTML(overflow.sample.endTc)} → ${escapeHTML(dstStartTc)} – ${escapeHTML(dstEndTc)}</b>`;
    };

    const session = openModal('偵測到較高影格率字幕',
      `<div class="dlg-stack">` +
      `<p class="dlg-hint">有 <b>${overflow.overflowCount}</b> 句格號超出目前專案 <b>${escapeHTML(targetLabel)}</b>（最大 <b>:${maxFrameStr}</b>），請選擇原始 FPS 轉換：</p>` +
      `<div class="dlg-field"><label for="importSourceFpsSel">原始 FPS</label><select id="importSourceFpsSel">${opts}</select></div>` +
      `<div id="importSourceFpsPreview" class="dlg-meta"></div>` +
      `</div>`,
      [
        {
          label: '轉換並匯入', primary: true, enterDefault: true, act: () => {
            const val = $('importSourceFpsSel')?.value || defaultVal;
            const option = candidates.find(o => o.v === val) || candidates[0];
            finish({ mode: 'convert', option, targetLabel });
          },
        },
        { label: '略過轉換', act: () => finish({ mode: 'keep' }) },
        { label: '取消', act: () => session.close() },
      ],
      { onDismiss: cancel, onReplaced: cancel },
    );
    subtitleImportModal = session;
    const sel = $('importSourceFpsSel');
    if (sel) {
      renderPreview(sel.value);
      sel.addEventListener('change', () => renderPreview(sel.value));
    }
  });
}

export async function _prepareSubtitleImport(text, kind, owns=beginSubtitleImport()) {
  const initial={fps:State.fps,dropFrame:State.dropFrame,revision:getFpsRevision()};
  let choice=null, grid=initial, convertedFrom=null;
  if (kind === 'ass') await loadFonts();
  if(!owns()) return null;
  if (!State.mediaName && kind === 'encore') {
    const precheck = inspectEncoreFrameRateOverflow(text, 24, false);
    const defaultFps = precheck.hasDropFrameSemicolon ? '29.97df' : '29.97';
    const fpsVal = await _askFpsModal(defaultFps,false,owns);
    if (fpsVal === null || !owns()) return null;
    choice=fpsVal; grid=importGrid(fpsVal);
  }
  let parseGrid = grid;
  if (kind === 'encore') {
    const overflow = inspectEncoreFrameRateOverflow(text, grid.fps, grid.dropFrame);
    if (overflow.hasOverflow) {
      const decision = await _askHigherFpsConvertModal(overflow, grid, owns);
      if (!decision || !owns()) return null;
      if (decision.mode === 'convert' && decision.option) {
        parseGrid = { fps: decision.option.fps, dropFrame: decision.option.df };
        convertedFrom = {
          label: decision.option.l,
          fps: decision.option.fps,
          dropFrame: decision.option.df,
          targetLabel: decision.targetLabel,
        };
      }
    }
  }
  let parsed;
  try { parsed = _parseSubtitleText(text, kind, parseGrid); }
  catch (e) { showToast('解析失敗：' + e.message,'error'); return null; }
  if (_parsedSubtitleCount(parsed) === 0) { showToast('未解析到字幕（檢查格式/編碼）','error'); return null; }
  if (convertedFrom) convertParsedCuesToGrid(parsed, grid.fps, grid.dropFrame);
  if (!State.mediaName && kind !== 'encore') {
    const sourceFps = _subtoolFpsValue(parsed);
    const fpsVal = await _askFpsModal(sourceFps || '29.97', !!sourceFps,owns);
    if (fpsVal === null || !owns()) return null;
    choice=fpsVal; grid=importGrid(fpsVal);
  }
  // 選定的 FPS 只供本次解析／plan 使用；取消不必回寫或還原 live 格網。
  subtitleImportDrafts.set(parsed,{choice,grid,convertedFrom,isCurrent:()=>getFpsRevision()===initial.revision
    && State.fps===initial.fps && State.dropFrame===initial.dropFrame});
  return parsed;
}

export function _openImportModal(title, parsed, kind, owns=Project.captureWorkspaceOwnership()) {
  if(!owns()) return;
  const tracks=[...State.tracks];
  const draft=subtitleImportDrafts.get(parsed);
  const grid=draft?.grid || State;
  const current=()=>session.isCurrent() && owns();
  const trackOpts = State.tracks.map((tk, i) => `<option value="${i}">軌道 ${i + 1}：${escapeHTML(tk.name)}</option>`).join('');
  const assImportPreview = kind === 'ass' ? buildSubtitleImportPlan(parsed, { fps: grid.fps, target: 'new' }) : null;
  const hasRoundTripMetadata = assImportPreview?.usedMetadata === true;
  const importIssues=(parsed.issues||[]).filter(issue=>!hasRoundTripMetadata||issue.code==='invalid-metadata');
  const issueSummary=importIssues.length?`（${importIssues.length} 處需檢查）`:'';
  const issueNotice=importIssues.length
    ? `<section id="subtitleImportIssues" class="subtitle-import-issues" role="note" aria-label="匯入注意事項"><p class="dlg-hint">發現 ${importIssues.length} 處問題（缺少或無效時間碼將保留為未定時字幕）：</p><pre style="max-height:140px;overflow:auto;padding:8px;margin-top:4px;background:var(--panel2);border:1px solid var(--border);border-radius:6px;font-size:11.5px;white-space:pre-wrap">${escapeHTML(importIssues.map(issue=>`第 ${issue.line} 行${issue.cue?`／第 ${issue.cue} 句`:''}：${issue.message}${issue.source?`\n${issue.source}`:''}`).join('\n\n'))}</pre></section>`
    : '';
  const suggestName = hasRoundTripMetadata && assImportPreview.trackPatch?.name
    ? assImportPreview.trackPatch.name : (kind.toUpperCase() + ' 字幕');
  const presets = getAllPresets();
  const presetOpts = '<option value="">— 不套用自訂樣式 —</option>' + presets.map(p => `<option value="${escapeHTML(presetIdentity(p))}">${escapeHTML(p.group ? p.group+' / '+p.name : p.name)}</option>`).join('');
  const convertedNotice = draft?.convertedFrom
    ? `<p id="subtitleImportFpsConverted" class="dlg-hint">已將匯入字幕從 <b>${escapeHTML(draft.convertedFrom.label)} fps</b> 自動轉換至目前專案 <b>${escapeHTML(draft.convertedFrom.targetLabel)}</b>。</p>`
    : '';
  const styleControl = hasRoundTripMetadata
    ? `<p class="dlg-hint">${assImportPreview.sourceTrackCount > 1 ? '偵測到 SUB Tool ASS：保留原時間與樣式，合併到所選目的軌。' : '偵測到 SUB Tool ASS：自動還原原軌道與逐句樣式。'}${assImportPreview.usedFrameTiming ? '' : '（FPS 不同，依秒數匯入）'}</p>`
    : `${assImportPreview?.usedLegacyTiming ? '<p class="dlg-hint">偵測到舊版 SUB Tool ASS：依目前 FPS 修正一格偏移。</p>' : ''}${convertedNotice}<div class="dlg-field"><label for="importPresetSel">套用樣式</label><select id="importPresetSel">${presetOpts}</select></div>`;
  
  const session=openModal(title,
    `<div class="dlg-stack">` +
    `<div class="dlg-field"><label for="importTkSel">目標軌道</label><select id="importTkSel">${trackOpts}<option value="new" selected>＋ 新增軌道…</option></select></div>` +
    `<div id="importNewTkRow" class="dlg-field"><label for="importNewTkName">軌道名稱</label><input type="text" id="importNewTkName" value="${escapeHTML(suggestName)}"></div>` +
    styleControl + issueNotice +
    `<label class="dlg-check"><input type="checkbox" id="importAppend"> <span>附加（保留現有字幕）</span></label>` +
    `</div>`,
    [{
      label: '匯入', primary: true, enterDefault: true, act: () => {
        if(!current()) return;
        if(draft && !draft.isCurrent()) { showToast('專案影格率已變更，請重新確認匯入'); return; }
        const selVal = $('importTkSel').value;
        if(selVal!=='new' && State.tracks[+selVal]!==tracks[+selVal]) return;
        if (selVal !== 'new' && trackLocked(+selVal, '匯入字幕')) return;
        const presetVal = hasRoundTripMetadata ? '' : $('importPresetSel').value;
        const selectedPreset = presetVal ? getAllPresets().find(p => presetIdentity(p) === presetVal) : null;
        const selectedPresetStyle = selectedPreset ? {...STYLE_DEFAULTS,...selectedPreset.style} : null;
        const importPlan = kind === 'ass'
          ? buildSubtitleImportPlan(parsed, { fps: grid.fps, target: selVal === 'new' ? 'new' : 'existing' }) : null;
        const tkName=selVal==='new' ? ($('importNewTkName').value.trim() || importPlan?.trackPatch?.name || ('軌道 '+(State.tracks.length+1))) : null;
        const append=selVal==='new'||$('importAppend').checked;
        const commitImport=()=>{
        const gridChanges=draft?.choice!=null && (grid.fps!==State.fps || grid.dropFrame!==State.dropFrame);
        if(gridChanges || !append){
          History.cancelPreviewsForTargets(gridChanges ? [...State.cues] : removed);
          const current=State.cues.filter(cue=>(cue.track||0)===+selVal);
          if(!owns() || (draft&&!draft.isCurrent())
            || (selVal!=='new' && (State.tracks[+selVal]!==tracks[+selVal] || tracks[+selVal]?.locked))
            || (!append && (current.length!==removed.length || !removed.every(cue=>current.includes(cue))))){
            showToast('字幕或專案已變更，請重新執行並確認'); return false;
          }
        }
        const sourceCues = importPlan?.cues || parsed;
        let targetTk;
        if (selVal === 'new') {
          const activeLangTab = normalizeAudioLanguage(State.timelineLangTab || '');
          const trk = newTrack(tkName);
          if (importPlan?.trackPatch) { Object.assign(trk, importPlan.trackPatch); trk.name = tkName; }
          else if (selectedPresetStyle) Object.assign(trk, selectedPresetStyle);
          else if (!hasRoundTripMetadata && Array.isArray(sourceCues) && sourceCues.length > 0
            && sourceCues.every(p => p?.style && typeof p.style === 'object')) {
            const firstStyle = sourceCues[0].style;
            const sharedStyle = {};
            for (const key of CUE_STYLE_KEYS) {
              if (firstStyle[key] != null && sourceCues.every(p => Object.is(p.style[key], firstStyle[key]))) {
                sharedStyle[key] = firstStyle[key];
              }
            }
            if (Object.keys(sharedStyle).length === CUE_STYLE_KEYS.length || kind === 'ass') {
              Object.assign(trk, sharedStyle);
            }
          }
          if (activeLangTab && !trk.audioLanguage && !resolveSubtitleTrackMeta(trk).effectiveAudioLanguage) {
            trk.audioLanguage = activeLangTab;
          }
          State.tracks.push(trk); syncTrackCount();
          targetTk = State.tracks.length - 1;
        } else { targetTk = +selVal; }
        session.close({committed:true});
        const targetTrack = State.tracks[targetTk];
        const newCues = sourceCues.map(p => {
          const s = Number.isFinite(Number(p.start)) ? Number(p.start) : 0;
          const e = Number.isFinite(Number(p.end)) ? Math.max(s, Number(p.end)) : s;
          const cue = { id: newId(), start: s, end: e, text: p.text || '', track: targetTk, timed: p.timed !== false && !(p.start === 0 && p.end === 0 && kind === 'txt') };
          if (selectedPresetStyle) {
            const desiredStyle = Object.assign({}, p.style && typeof p.style === 'object' ? p.style : {}, selectedPresetStyle);
            if (selVal === 'new') {
              cue.style = desiredStyle;
              pruneRedundantCueStyle(cue, targetTrack);
            } else {
              const stylePlan = planCueStyleAssignment({ cue: {}, targetTrack, desiredStyle });
              if (stylePlan.style) cue.style = stylePlan.style;
            }
          } else if (p.style && typeof p.style === 'object') {
            cue.style = Object.assign({}, p.style);
            if (selVal === 'new' && !hasRoundTripMetadata) {
              pruneRedundantCueStyle(cue, targetTrack);
            }
          }
          return cue;
        });
        if (kind === 'txt') newCues.forEach(c => c.timed = false);
        const previousFps=State.fps, previousDropFrame=State.dropFrame;
        if(draft?.choice!=null) setFps(draft.choice);
        if (append) { State.cues.push(...newCues); }
        else {
          State.cues = State.cues.filter(c => (c.track || 0) !== targetTk);
          State.cues.push(...newCues);
        }
        
        // 匯入是一次提交；既有字幕也必須在記錄／儲存之前進入新的影格格網。
        if(State.fps!==previousFps || State.dropFrame!==previousDropFrame) snapAllCuesToFrames();
        else newCues.forEach(c=>snapCueToFrames(c));
        
        if (State.timelineLangTab && !isSubtitleTrackInLanguageTab(State.tracks, targetTk, State.timelineLangTab)) {
          selectTimelineLanguageTab('', { announce: false });
        }
        State.listTrack = targetTk;
        if (!append) deselect('sub');
        sortCues(); emit('render:listTrackSel'); emit('render:all');
        {
          const maxEnd = State.cues.reduce((m, c) => c.timed !== false ? Math.max(m, c.end) : m, 0);
          if (maxEnd > State.duration) { State.duration = maxEnd; emit('duration:known'); } else drawTimeline();
        }
        recordHistory('匯入字幕 ' + kind.toUpperCase());
        setStatus(`已匯入 ${newCues.length} 條字幕到「${State.tracks[targetTk]?.name}」(${kind.toUpperCase()})${issueSummary}`, 'ok');
        showToast((importPlan?.usedMetadata && !importPlan.usedFrameTiming
          ? `匯入 ${newCues.length} 條字幕（來源 FPS 不同，已依秒數轉換）`
          : importPlan?.usedLegacyTiming
            ? `匯入 ${newCues.length} 條字幕（已修正舊版 ASS 的一格偏移）`
            : draft?.convertedFrom
              ? `匯入 ${newCues.length} 條字幕（已從 ${draft.convertedFrom.label} fps 轉換至 ${draft.convertedFrom.targetLabel}）`
              : `匯入 ${newCues.length} 條字幕`)+issueSummary);
        };
        const removed=append?[]:State.cues.filter(cue=>(cue.track||0)===+selVal);
        if(removed.length){
          session.close({committed:true});
          subtitleImportModal=requestSubtitleRemoval({targets:removed,title:'覆蓋匯入字幕',
            detail:'匯入的新稿會取代目的軌道原有的字幕。',confirmLabel:'確認覆蓋',
            isCurrent:()=>owns()&&State.tracks[+selVal]===tracks[+selVal]&&!tracks[+selVal]?.locked&&(!draft||draft.isCurrent()),
            commit:commitImport});
        }else commitImport();
      }
    }, { label: '取消', act: ()=>session.close() }]);
  subtitleImportModal=session;
  setTimeout(() => {
    if(!current()) return;
    const sel = $('importTkSel'), row = $('importNewTkRow'), nm = $('importNewTkName');
    const syncTarget=()=>{
      const isNew = sel.value === 'new';
      row.style.display = isNew ? 'flex' : 'none';
      const append=$('importAppend');
      append.disabled=isNew;
      append.closest('label').style.display=isNew?'none':'inline-flex';
    };
    if(sel){
      syncTarget();
      sel.addEventListener('change',()=>{
        syncTarget();
        if(sel.value==='new'){ nm.focus(); nm.select(); }
      });
    }
  }, 20);
}

export async function importSub() {
  const owns=beginSubtitleImport();
  let text, fileName = '';
  if (IS_DESKTOP) {
    const r = await DESK.importSub('any'); if (!r || !owns()) return;
    text = decodeText(b64ToBytes(r.b64).buffer); fileName = r.name || r.path || '';
  } else {
    const f = await pickFile($('fileSub')); if (!f || !owns()) return;
    const buf = await readFile(f); if(!owns()) return; text = decodeText(buf); fileName = f.name;
  }
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const kind = detectSubFormat(text, ext);
  const parsed = await _prepareSubtitleImport(text, kind,owns); if (!parsed || !owns()) return;
  _openImportModal(`匯入字幕（${kind.toUpperCase()}，${_parsedSubtitleCount(parsed)} 條）`, parsed, kind,owns);
}

export async function importDropped(f) {
  const owns=beginSubtitleImport();
  const buf = await readFile(f); if(!owns()) return; const text = decodeText(buf);
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  const kind = detectSubFormat(text, ext);
  const parsed = await _prepareSubtitleImport(text, kind,owns); if (!parsed || !owns()) return;
  _openImportModal(`拖入字幕（${kind.toUpperCase()}，${_parsedSubtitleCount(parsed)} 條）`, parsed, kind,owns);
}

/* ==============================================================================
   時間軸字幕批次編輯 (Timeline Batch Edits)
   ============================================================================== */

export function _durAdjCues(scope) {
  if (scope === 'sel') {
    const ids = State.selectedIds.length ? State.selectedIds : [State.selectedId].filter(Boolean);
    return ids.map(id => State.cues.find(c => c.id === id)).filter(c => c && c.timed !== false);
  } else if (scope === 'track') {
    return State.cues.filter(c => c.timed !== false && (c.track || 0) === State.listTrack);
  } else {
    return State.cues.filter(c => c.timed !== false && !State.tracks[c.track || 0]?.locked);
  }
}

export function prepareShiftPanelUI() {
  const sel = $('tcShiftSel');
  if (!sel) return;
  const trackCount = _durAdjCues('track').length;
  const selCount = _durAdjCues('sel').length;
  const allCount = _durAdjCues('all').length;
  const labels = {
    track: `當前軌道（全部 ${trackCount} 條）`,
    sel: `當前軌道（已選取 ${selCount} 條）`,
    all: `所有未鎖定軌道（共 ${allCount} 條）`,
  };
  for (const opt of sel.options) {
    if (labels[opt.value]) opt.textContent = labels[opt.value];
  }
  if (State.selectedIds.length > 1) {
    sel.value = 'sel';
  } else if (sel.value === 'sel' && selCount === 0 && trackCount > 0) {
    sel.value = 'track';
  }
}

export function _nextInPoint(c) {
  const track = c.track || 0; let next = Infinity;
  for (const oc of State.cues) {
    if (oc.timed === false || oc.id === c.id || (oc.track || 0) !== track) continue;
    if (oc.start > c.start && oc.start < next) next = oc.start;
  }
  return next;
}

function durationEndOnFrame(c,requestedEnd,nextIn){
  return subtitleTimeOnFrame(requestedEnd,c.start+1/getExactFps(State.fps||25),nextIn);
}

export function applyTcShift(sign) {
  const input = $('tcShiftInput');
  const raw = (input?.value || '').trim().replace(/^[+-]/, '');
  const t = parseTimecodeInput(raw);
  if (t == null || isNaN(t) || t <= 0) {
    const info = parseTimecodeInput.inspect?.(raw);
    const msg = info && !info.ok && info.reason === 'range'
      ? info.message
      : '請輸入有效的時間碼（例如 00:00:02:00）';
    showToast(msg);
    input?.focus();
    if (info && !info.ok && info.reason === 'range') input?.select?.();
    return;
  }
  const delta = sign * t;
  const scope = $('tcShiftSel')?.value || 'track';
  const cues = _durAdjCues(scope);
  if (!cues.length) {
    if (scope === 'all' && State.cues.some(c => c.timed !== false && State.tracks[c.track || 0]?.locked)) {
      showToast('所有含時間碼的字幕軌皆已鎖定，請先解鎖要位移的軌道');
    } else {
      showToast('沒有字幕可以位移');
    }
    return;
  }
  if(!shiftCueTimes(cues,delta)) return;
  sortCues(); emit('render:all'); drawTimeline();
  recordHistory('時間碼位移');
  setStatus(`已位移 ${delta >= 0 ? '+' : ''}${delta.toFixed(3)}s（共 ${cues.length} 條）`, 'ok');
}

export function applyDurAdjTc(sign) {
  const input = $('durAdjTcInput');
  const raw = (input?.value || '').trim().replace(/^[+-]/, '');
  const t = parseTimecodeInput(raw);
  if (t == null || isNaN(t) || t <= 0) {
    const info = parseTimecodeInput.inspect?.(raw);
    const msg = info && !info.ok && info.reason === 'range'
      ? info.message
      : '請輸入有效的時間碼（例如 00:00:01:00）';
    showToast(msg);
    input?.focus();
    if (info && !info.ok && info.reason === 'range') input?.select?.();
    return;
  }
  const delta = sign * t;
  const cues = _durAdjCues($('tcShiftSel').value);
  if (!cues.length) { showToast('沒有字幕可調整'); return; }
  if (cuesTrackLocked(cues, '修改字幕時間')) return;
  let adjusted = 0, skipped = 0;
  for (const c of cues) {
    const nextIn = _nextInPoint(c);
    if (delta > 0 && c.end > nextIn) { skipped++; continue; }
    const newEnd=durationEndOnFrame(c,c.end+delta,nextIn);
    if(newEnd===null){ skipped++;continue; }
    if (newEnd !== c.end) { c.end = newEnd; delete c._tempEnd; adjusted++; }
  }
  sortCues(); emit('render:all'); drawTimeline();
  recordHistory('調整持續時間');
  setStatus(`已調整 ${adjusted} 條字幕的持續時間（${sign > 0 ? '+' : '−'}${t.toFixed(3)}s${skipped ? `，跳過 ${skipped} 條邊界受限或已重疊` : ''}）`, 'ok');
}

export function applyDurAdjPct() {
  const input = $('durAdjPctInput');
  const pct = +(input?.value || '100');
  if (!Number.isFinite(pct) || pct <= 0) { showToast('請輸入有效的百分比（例如 150）'); input?.focus(); return; }
  const ratio = pct / 100;
  const cues = _durAdjCues($('tcShiftSel').value);
  if (!cues.length) { showToast('沒有字幕可調整'); return; }
  if (cuesTrackLocked(cues, '修改字幕時間')) return;
  let adjusted = 0, skipped = 0;
  for (const c of cues) {
    const nextIn = _nextInPoint(c);
    if (ratio > 1 && c.end > nextIn) { skipped++; continue; }
    const newEnd=durationEndOnFrame(c,c.start+(c.end-c.start)*ratio,nextIn);
    if(newEnd===null){ skipped++;continue; }
    if (newEnd !== c.end) { c.end = newEnd; delete c._tempEnd; adjusted++; }
  }
  sortCues(); emit('render:all'); drawTimeline();
  recordHistory('調整持續時間');
  setStatus(`已調整 ${adjusted} 條字幕的持續時間（${pct}%${skipped ? `，跳過 ${skipped} 條邊界受限或已重疊` : ''}）`, 'ok');
}

/* ==============================================================================
   即時 ASS 預覽與診斷（檔案匯出使用 subtitle-file-export.js 的凍結內容）
   ============================================================================== */

export function toASSFromState(cues, options = {}) {
  const canvas = projectCanvasSize();
  const vww = options.vww ?? assPlayResX(canvas.width, canvas.height);
  const vwh = options.vwh ?? ASS_PLAY_RES.y;
  const activeTracks = State.tracks.slice(0, State.trackCount);
  const previewTracks = State.timelineLangTab
    ? State.tracks.map((t, idx) => (t
      ? { ...t, visible: idx < State.trackCount && isSubtitleTrackPreviewVisible(activeTracks, idx, State.timelineLangTab) }
      : t))
    : State.tracks;
  const backgroundLayouts = options.backgroundLayouts ??
    measureSubtitleBackgroundLayouts(cues, previewTracks, { vww, vwh });
  return renderASS(cues, {
    ...options,
    vww,
    vwh,
    backgroundLayouts,
    fps: State.fps,
    tracks: previewTracks,
    dropFrame: State.dropFrame,
  });
}

export { showExportDialog, showFpsConvertDialog, showExportVideoDialog };


if (typeof document !== 'undefined') {
  ['dragover', 'dragenter'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); $('videoWrap')?.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); if (ev !== 'drop' && e.relatedTarget) return; $('videoWrap')?.classList.remove('dragover'); }));
  document.addEventListener('drop', async e => {
    e.preventDefault(); $('videoWrap')?.classList.remove('dragover');
    const f = e.dataTransfer.files[0]; if (!f) return;
    const ownsWorkspace=Project.captureWorkspaceOwnership();
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    if (['subtool', 'json'].includes(ext)) {
      try{
        // Project.open owns the reader across an older runtime finishing in the
        // same load generation; a save epoch change alone must not revoke it.
        await Project.open(()=>IS_DESKTOP&&typeof DESK.openDroppedProject==='function'
          ? DESK.openDroppedProject(f) : f);
      }catch(error){ showToast('開啟專案失敗：'+error.message,'error'); }
    }
    // Subtitle intake captures its own request/workspace owner before reading.
    else if (['srt', 'vtt', 'ass', 'ssa', 'txt'].includes(ext)) { importDropped(f); }
    else {
      const relink = Project.pendingMediaRelink();
      const importMedia = async (isCurrent = () => true) => {
        const owns = () => ownsWorkspace() && isCurrent();
        if (!owns()) return;
        const p = IS_DESKTOP && (DESK.authorizeDroppedFile || DESK.getFilePath)
          ? (DESK.authorizeDroppedFile ? await DESK.authorizeDroppedFile(f) : DESK.getFilePath(f)) : null;
        if (!owns()) return;
        const { importDesktopMediaFiles, importBrowserMediaFiles } = await import('./media-loader.js');
        if (!owns()) return;
        if (p) await importDesktopMediaFiles(p, relink, owns);
        else await importBrowserMediaFiles([f], relink, owns);
      };
      if (relink) await Project.continueLoad(relink.generation, importMedia);
      else await importMedia();
    }
  });
}





export { renderASS };
