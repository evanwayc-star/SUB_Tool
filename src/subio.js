import { State, IS_DESKTOP, DESK, setFps, snapFps, getFpsRevision, newTrack, syncTrackCount, newId, deselect } from './state.js';
import { $, isTextEntry } from './dom.js';
import { secToEncore, encoreToSec, snapTimeToFrame, getExactFps, fmtClock } from './time.js';
import { setStatus, showToast, openModal, closeModal } from './ui.js';
import { History, recordHistory } from './history.js';
import { sortCues, trackLocked, cuesTrackLocked, subtitleTimeOnFrame, shiftCueTimes, snapCueToFrames, snapAllCuesToFrames, snapshotProvisionalCueEnds, snapshotTimelineDuration } from './subtitle-model.js';
import { renderASS, SubFormats, inspectEncoreFrameRateOverflow } from './formats.js';
import { drawTimeline, layoutTimeline } from './timeline-renderer.js';
import { emit } from './events.js';
import { prepareSubtitleFileExport } from './subtitle-file-export.js';
import { Seq } from './sequence.js';
import { AudioRouting } from './audio-routing.js';
import { applyDeliveryAudioSpec, createDeliveryAudioSpec, normalizeDeliverySplitMode, planExportSegments, toggleDelivery51Downmix, videoExportCapability } from './export-job-engine.js';
import { buildExportSnapshot } from './delivery-job.js';
import { anySourceSolo, sourceTrackAudible } from './project-audio.js';
import { DELIVERY_FRAME_RATES, normalizeDeliveryFrameRate } from '../shared/delivery-frame-rate.cjs';
import { deliverySizeLabel, MP3_BITRATES, normalizeMp3Kbps, DELIVERY_FORMAT_OPTIONS, getDeliveryFormatPreset, isAudioDeliveryFormat, normalizeDeliveryPresetAudio, bdVideoMode, availableBdVideoModes } from '../shared/delivery-formats.cjs';
import { createDeliveryList, deliveryResolution, formatSplitDeliveryName, projectTagFrom } from './delivery-list.js';
import { deliveryEstimateDimensions } from '../shared/delivery-resolution.cjs';
import { createDeliverySubmission, freezeExportSubmission, burnedSubtitleTrackNames, subtitleCuesForSubmission, exportSourceError, formatOverwriteConfirmation } from './delivery-submission.js';
import { requestConfirmation } from './confirmation-dialog.js';
import { escapeHTML, b64ToBytes, decodeText, readFile, pickFile } from './util.js';
import { Media } from './media.js';
import { measureSubtitleBackgroundLayouts } from './subtitle-background-layout.js';
import { parseTimecodeInput } from './tcparse.js';
import { ASS_PLAY_RES, assPlayResX, fontsReady, getAllPresets, loadFonts, presetIdentity, STYLE_DEFAULTS } from './substyle.js';
import { buildSubtitleImportPlan } from './project-intake-engine.js';
import { Project } from './project.js';
import { projectCanvasSize } from './project-canvas.js';
import { requestSubtitleRemoval } from './subtitle-removal-guard.js';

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
    `<div class="dlg-meta"><span>目標軌道</span><b>${escapeHTML(tk.name)}</b></div>` +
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
  const cb = (attrs, label) => `<label class="subtitle-export-option"><input type="checkbox" ${attrs}><span>${label}</span></label>`;

  let html = hasSubtitles ? sec('字幕格式',
    [['encore', 'Adobe Encore (.txt)', true, false], ['srt', 'SRT (.srt)', false, true], ['ass', 'ASS (.ass)', false, true], ['txt', '純文字 (.txt)', false, false], ['xlsx', 'Excel (.xlsx)', false, false]]
      .map(([v, l, d, supportMerge]) => {
        let row = cb(`data-fmt="${v}"${d ? ' checked' : ''}`, escapeHTML(l));
        if (supportMerge && showTrackChoices) {
          row = `<div class="subtitle-export-format-row">
            ${row}
            ${cb(`id="merge_${v}" aria-label="將 ${v.toUpperCase()} 合成單一檔案"`, '合成單一檔案')}
          </div>`;
        }
        return row;
      }).join('')) : '';

  if (showTrackChoices)
    html += sec('字幕軌道',
      tracks.map((tk, i) => {
        const count = State.cues.filter(c => (c.track || 0) === i).length;
        return cb(`data-tk="${i}"${count > 0 ? ' checked' : ''}`, `${escapeHTML(tk.name)} <span class="subtitle-export-count">(${count} 條)</span>`);
      }).join(''));

  if (State.notes.length)
    html += sec(`備註（${State.notes.length} 條）`,
      cb('id="expNotesEdius"', 'Edius 格式') + cb(`id="expNotesGeneral"${hasSubtitles ? '' : ' checked'}`, '一般格式'));

  html = `<div class="subtitle-export-dialog"><div class="subtitle-export-sections">${html}</div><p id="subtitleExportSummary" class="subtitle-export-summary" role="status" aria-live="polite"></p></div>`;
  const updateSummary = () => {
    if (!session.isCurrent()) return;
    for (const format of ['srt', 'ass']) {
      const merge=document.getElementById(`merge_${format}`);
      if(merge) merge.disabled=!document.querySelector(`.subtitle-export-dialog [data-fmt="${format}"]`)?.checked;
    }
    const formats = document.querySelectorAll('.subtitle-export-dialog [data-fmt]:checked').length;
    const selectedTracks = showTrackChoices ? document.querySelectorAll('.subtitle-export-dialog [data-tk]:checked').length : tracks.length;
    const notes = Number(!!$('expNotesEdius')?.checked) + Number(!!$('expNotesGeneral')?.checked);
    $('subtitleExportSummary').textContent = [
      ...(formats ? [`${formats} 種字幕格式`, `${selectedTracks} 個字幕軌道`] : []),
      ...(notes ? [`${notes} 種備註格式`] : []),
    ].join(' · ') || '尚未選擇輸出格式';
  };
  const session = openModal('匯出字幕與備註', html, [
    {
      label: '預設', className: 'mfoot-util', act: () => {
        if (!current()) return;
        const fmts = document.querySelectorAll('[data-fmt]');
        for (let i = 0; i < fmts.length; i++) fmts[i].checked = (fmts[i].getAttribute('data-fmt') === 'encore');
        for (const format of ['srt', 'ass']) { const merge=document.getElementById(`merge_${format}`); if(merge) merge.checked=false; }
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
          mergeFormats,noteFormats,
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
        showToast(result.toast);
      }
    }
  }, { label: '取消', act: () => session.close() }], { width: 'min(680px,94vw)' });
  document.querySelectorAll('.subtitle-export-dialog input').forEach(input => input.addEventListener('change', updateSummary));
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
    state: { ...State, clips: committed.clips, videoTracks: committed.videoTracks, audioProject: committed.audioProject },
    mediaTracks: Media.tracks || [],
    liveExternalSources,
    sequenceEnd,
    pendingClips: Project.unrestoredClips(),
  });
  const canvas = projectCanvasSize({...State,projectCanvas:committed.projectCanvas});
  const vww = assPlayResX(canvas.width, canvas.height);
  return freezeExportSubmission(snapshot, {
    cues,
    notes: committed.notes || State.notes,
    tracks: committed.tracks,
    backgroundLayouts: measureSubtitleBackgroundLayouts(cues, committed.tracks, { vww, vwh: ASS_PLAY_RES.y }),
    fps: State.fps,
    dropFrame: State.dropFrame,
    mediaName: State.mediaName,
    canvasW: canvas.width,
    canvasH: canvas.height,
    audioProject: committed.audioProject,
    defaultAudioLayout: committed.audioProject?.exportLayout || {},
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

import { validateSubtitlesBeforeExport } from './subtitle-audit.js';

async function showExportVideoDialog(initialDraft=null, skipValidation=false) {
  const ownsWorkspace = initialDraft?.ownsWorkspace || Project.captureWorkspaceOwnership();
  if (!ownsWorkspace()) return;
  const capability = videoExportCapability(IS_DESKTOP);
  if (!capability.supported) { showToast(capability.message); return; }
  if (!skipValidation) {
    const cpLenInput = $('cpLenInput');
    const wordLimit = cpLenInput && cpLenInput.value ? parseInt(cpLenInput.value, 10) : null;
    const validationErrors = validateSubtitlesBeforeExport(wordLimit);
    if (validationErrors.length > 0) {
      const html = `<div class="dlg-stack">
        <p>字幕檢查發現以下問題：</p>
        <ul style="max-height:200px;overflow-y:auto;background:var(--panel2);border:1px solid var(--border);padding:8px 12px 8px 24px;border-radius:6px;color:#fca5a5;font-size:12.5px;line-height:1.55;">
          ${validationErrors.map(e => `<li>${e}</li>`).join('')}
        </ul>
      </div>`;
      
      openModal('匯出警告：字幕問題', html, [
        { label: '取消', act: closeModal },
        { label: '繼續匯出', primary: true, enterDefault: true, act: () => {
          closeModal();
          if (ownsWorkspace()) showExportVideoDialog({ ...initialDraft, ownsWorkspace }, true);
        }}
      ], { width: '560px' });
      return;
    }
  }

  if (!DESK.exportVideo) { showToast('桌面版匯出元件未就緒','error'); return; }
  if (!initialDraft?.draft) {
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

  let html = `
    <div class="delivery-dialog">
      <div class="delivery-header">
        <div class="delivery-intro">
          <p class="delivery-source" title="${escapeHTML(data.mediaName || '未命名專案')}">來源：${escapeHTML(data.mediaName || '未命名專案')}</p>
          <div id="evOutputDuration" class="delivery-duration-pill" data-seconds="${data.duration}">
            輸出時長 <b>${secToEncore(data.duration, data.fps, data.dropFrame)}</b>${data.hasCustomRange ? ' <span class="delivery-tag-custom">自訂範圍</span>' : ''}
          </div>
        </div>
        <button id="evAddRowBtn" type="button" class="delivery-add-btn">新增輸出項目</button>
      </div>
      <div class="delivery-split-panel" role="group" aria-label="匯出拆檔方式">
        <div class="delivery-split-head">
          <span class="delivery-split-title">匯出方式</span>
          <div class="delivery-split-modes" id="evSplitModeGroup">
            <button type="button" class="delivery-split-btn${initialSplitMode === 'full' ? ' is-active' : ''}" data-split-mode="full" aria-pressed="${initialSplitMode === 'full'}">整支合併匯出</button>
            <button type="button" class="delivery-split-btn${initialSplitMode === 'clips' ? ' is-active' : ''}" data-split-mode="clips" aria-pressed="${initialSplitMode === 'clips'}">將各個片段獨立匯出 <span class="delivery-split-badge">${clipSegments.length} 段</span></button>
            <button type="button" class="delivery-split-btn${initialSplitMode === 'gaps' ? ' is-active' : ''}" data-split-mode="gaps" aria-pressed="${initialSplitMode === 'gaps'}">將空白區塊當作切割點 <span class="delivery-split-badge">${gapSegments.length} 段</span></button>
          </div>
        </div>
        <div id="evSplitPreview" class="delivery-split-preview" hidden></div>
      </div>
      <div class="delivery-list-heading"><span>輸出項目</span><span id="evRowCount" aria-live="polite"></span></div>
      <div id="evRowsContainer" class="delivery-rows"></div>
      <div id="evConflictMsg" class="delivery-conflict-banner" role="status" aria-live="polite"></div>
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

  function estimatedSize(row) {
    const audioPlan = data.audioPlan && {
      buses: (row.format === 'wav' && row.wavBusIds) || row.audioBuses || data.audioPlan.buses,
      streams: row.audioPlan?.streams ?? data.audioPlan.streams,
    };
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
    const displayMode = bdMode || preset;
    const customSize = !audioDelivery && !preset &&
      (r.targetW != null || (r.targetH > 0 && ![720,1080,2160].includes(r.targetH)));
    const sizeOption = customSize ? 'custom' : r.targetH;

    const ap = r.format === 'mp3' ? normalizeDeliveryPresetAudio(r.format, r.audioPlan) : r.audioPlan;
    let audioDesc = '依專案音軌順序';
    const streams = ap?.streams || ap?.groups;
    const has51Stream = Array.isArray(streams) && streams.some(g => g?.layout === '5.1' && Array.isArray(g.busIds) && g.busIds.length === 6);
    const hasDownmix51 = Array.isArray(streams) && streams.some(g => g?.layout === 'stereoFrom51' && Array.isArray(g.busIds) && g.busIds.length === 6);
    const wavBusIds = isWav && !hasDownmix51 ? (Array.isArray(r.wavBusIds) ? r.wavBusIds
      : Array.isArray(r.audioBuses) ? r.audioBuses.map(bus => bus.id) : null) : null;
    if (wavBusIds) {
      const count=wavBusIds.length;
      audioDesc=count===1 ? '已設定 Mono（1 軌）'
        : count===2 ? '已設定 Stereo（2 軌）'
        : `已設定 ${count} 軌（依選擇順序）`;
    } else if ((!isWav || hasDownmix51) && Array.isArray(streams)) {
      const gCounts = streams.map(g => {
        if (g.layout === 'stereo' || g.layout === 'stereoLtRt') return '2.0';
        if (g.layout === 'stereoFrom51') return '2.0（5.1 降混）';
        if (g.layout === '5.1') return '5.1';
        if (g.layout === 'mono') return '1.0';
        return g.layout || '2.0';
      });
      const tCount = streams.reduce((acc, g) => acc + (g.layout === '5.1' ? 6 : (g.layout === 'mono' ? 1 : 2)), 0);
      audioDesc = gCounts.length ? `${gCounts.join(' + ')} (${tCount} 軌)` : '無';
    }
    if (r.format === 'mp3' && streams?.length === 1) {
      audioDesc = streams[0].layout === 'mono' ? 'Mono'
        : (streams[0].layout === '5.1' || streams[0].layout === 'stereoFrom51') ? '5.1 降混為 Stereo' : 'Stereo';
    }
    const projectBuses = data.audioProject?.buses || [];
    const busNames = new Map(projectBuses.map((bus, index) => [String(bus.id), `A${index + 1}`]));
    const busTag = id => busNames.get(String(id)) || '未指定';
    const channelMapping = (ids, layout = '') => {
      const labels = layout === 'stereo' ? ['左', '右']
        : layout === 'stereoLtRt' ? ['Lt', 'Rt']
        : layout === '5.1' ? ['L', 'R', 'C', 'LFE', 'Ls', 'Rs']
        : null;
      return ids.map((id, channel) =>
        `${labels?.[channel] || `Ch ${channel + 1}`} ← ${busTag(id)}`).join('、');
    };
    const downmixStreams = Array.isArray(streams)
      ? streams.filter(stream => stream?.layout === 'stereoFrom51' && Array.isArray(stream.busIds) && stream.busIds.length === 6)
      : [];
    if (wavBusIds?.length) {
      audioDesc += ` · ${channelMapping(wavBusIds, wavBusIds.length === 2 ? 'stereo' : '')}`;
    } else if ((Array.isArray(r.audioBuses) || r.format === 'mp3') && streams?.length && !hasDownmix51) {
      audioDesc += ` · ${streams.map(stream => channelMapping(stream.busIds || [], stream.layout)).join(' / ')}`;
    } else if (hasDownmix51 && streams?.length) {
      const otherMappings = streams
        .filter(stream => stream?.layout !== 'stereoFrom51')
        .map(stream => `${stream.name || stream.layout}：${channelMapping(stream.busIds || [], stream.layout)}`);
      if (otherMappings.length) audioDesc += ` · ${otherMappings.join(' / ')}`;
    }
    const downmixDetailHtml = downmixStreams.length ? `<div class="delivery-downmix-detail">${downmixStreams.map((stream, sIdx) => {
      const [l, rBus, c, lfe, ls, rs] = stream.busIds.map(busTag);
      const title = downmixStreams.length > 1 ? `<div class="delivery-downmix-title">${escapeHTML(stream.name || `音軌 ${sIdx + 1}`)}（5.1 → 2.0 降混）</div>` : '';
      return `${title}
        <div class="delivery-downmix-row"><span class="delivery-downmix-ch">左 (L)</span><span>← ${escapeHTML(l)}(L) 0dB ＋ ${escapeHTML(c)}(C) −3dB ＋ ${escapeHTML(lfe)}(LFE) −6dB ＋ ${escapeHTML(ls)}(Ls) −3dB</span></div>
        <div class="delivery-downmix-row"><span class="delivery-downmix-ch">右 (R)</span><span>← ${escapeHTML(rBus)}(R) 0dB ＋ ${escapeHTML(c)}(C) −3dB ＋ ${escapeHTML(lfe)}(LFE) −6dB ＋ ${escapeHTML(rs)}(Rs) −3dB</span></div>`;
    }).join('')}<div class="delivery-downmix-limit">防爆音：4× 超取樣 −1.0 dBTP 真峰值限制（LFE 均分左右、低於上限不壓縮）${r.format === 'mod-fhd' ? ' · MOD 另依 −12 dBTP／−18 LUFS 規範' : ''}</div></div>` : '';
    const downmixBtnHtml = has51Stream
      ? `<button type="button" class="ev-downmix-btn delivery-btn-audio delivery-btn-downmix" data-idx="${i}" data-downmix="1" title="將 5.1 降混為 2.0：L/R 0 dB、C/Ls/Rs −3 dB、LFE −6 dB 均分左右，並套用 −1.0 dBTP 真峰值限制防爆音">5.1 → 2.0 降混</button>`
      : hasDownmix51
        ? `<button type="button" class="ev-downmix-btn delivery-btn-audio delivery-btn-downmix is-active" data-idx="${i}" data-downmix="0" title="還原為原始 5.1（6 聲道）輸出">改回 5.1</button>`
        : '';

    return `
      <section class="delivery-card" aria-label="輸出項目 ${i + 1}">
        <div class="delivery-card-head">
          <span class="delivery-item-title">輸出項目 ${i + 1}</span>
          <span class="delivery-size" title="依輸出時長、編碼與聲道估算。實際大小會隨畫面內容與封裝而異。">${estimatedSize(r)}</span>
          ${preset ? '<span class="delivery-fixed-badge">固定規格</span>' : ''}
          <button type="button" class="ev-del delivery-btn-del" data-idx="${i}" aria-label="刪除輸出項目 ${i + 1}" title="刪除此輸出項目">刪除</button>
        </div>
        <div class="delivery-spec-grid${r.format === 'mp3' ? ' delivery-spec-grid--mp3' : ''}">
          <label class="delivery-field delivery-field--format"><span>交付格式</span>
            <select class="ev-format delivery-select" data-idx="${i}">
              ${DELIVERY_FORMAT_OPTIONS.map(option => `<option value="${option.format}" ${r.format===option.format?'selected':''} ${(isAudioDeliveryFormat(option.format) ? !hasProjectAudio : audioOnly) || (option.format === 'bd-iso' && availableBdVideoModes(data.fps).length === 0)?'disabled':''}>${option.label}</option>`).join('')}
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
            <label class="delivery-field delivery-field--fps"><span>影格率</span>
              <select class="ev-fps delivery-select" data-idx="${i}" title="輸出影格率；維持原本播放時長" ${preset && r.format !== 'bd-iso'?'disabled':''}>
                ${r.format === 'bd-iso' ? availableBdVideoModes(data.fps).map(mode => `<option value="${mode.fps}" ${r.targetFps === mode.fps ? 'selected' : ''}>${mode.fps} FPS · ${mode.label}</option>`).join('') : preset ? `<option value="${preset.fps}" selected>${preset.fps} FPS（固定）</option>` : `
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
          </div></div>` : ''}
        </div>
        <div class="delivery-card-options">
          <div class="delivery-audio-line"><span class="delivery-options-label">音訊</span>${hasDownmix51 ? '<span class="delivery-downmix-badge">已啟用 2.0 降混</span>' : ''}<span class="delivery-audio-info">${escapeHTML(audioDesc)}</span>${downmixBtnHtml}<button type="button" class="ev-audio-btn delivery-btn-audio" data-idx="${i}" title="獨立設定此輸出檔案的音軌與左右聲道">設定輸出音軌</button></div>
          ${!audioDelivery ? `<div class="delivery-visual-options"><span class="delivery-sub-chip" title="${escapeHTML(activeSubs.length ? '將燒入字幕軌：'+activeSubs.join(', ') : '無字幕')}">${activeSubs.length ? '字幕：'+escapeHTML(activeSubs.join(', ')) : '無字幕'}</span>
            <label class="ev-tc-wrap delivery-tc-label" title="在畫面上燒入交付用時間碼"><input type="checkbox" class="ev-tc" data-idx="${i}" ${r.burnTimecode?'checked':''}> 畫面燒入時間碼</label></div>` : ''}
          ${downmixDetailHtml}
          ${IS_DESKTOP && ['h264','prores'].includes(r.format) ? `<div class="delivery-chapter-options" role="group" aria-label="影片書籤">
            <span class="delivery-options-label">影片書籤</span>
            <label class="delivery-tc-label"><input type="checkbox" class="ev-chapter-notes" data-idx="${i}" aria-describedby="evChapterHelp${i}" ${r.chapterNotes?'checked':''}><span>備註</span></label>
            <p id="evChapterHelp${i}" class="delivery-option-help">寫入章節，供支援章節的播放器快速跳轉。</p>
          </div>` : ''}
        </div>
        ${preset ? `<div class="delivery-preset-note">${preset.kind === 'disc' ? `最多 ${preset.maxAudioStreams} 條 Mono / Stereo / Lt/Rt / 5.1` : '單一 Stereo'} · ${escapeHTML(preset.audioLabel)} · ${preset.sampleRate / 1000} kHz / ${preset.audioKbps} kbps${preset.kind === 'disc' ? '／串流' : ''}</div>` : ''}
        ${preset?.transport === 'airline' ? `<div class="delivery-airline-output delivery-format-note">${preset.displayAspect ? `顯示比例 ${preset.displayAspect} · ` : ''}SubTool 自動合成影音，直接輸出 .mpg（MPEG-TS）。</div>` : ''}
        ${preset?.kind === 'disc' ? `<div class="delivery-disc-output delivery-format-note">${preset.capacityBytes / 1000000000} GB 容量上限 · 16:9 · 無選單、放入即播放 · 字幕依交付設定燒錄 · 輸出 .iso 光碟映像。${bdMode ? `所選 ${bdMode.fps} FPS 使用 ${bdMode.label} 光碟模式。` : ''}</div>` : ''}
        ${r.format === 'mod-fhd' ? '<div class="delivery-format-note">未設定專案音量平衡時，MOD 音訊自動套用 −12 dBTP 峰值上限與 −18 LUFS 響度目標；純靜音保持無聲。</div>' : ''}
      </section>
    `;
  }

  function $$ (sel) { return document.querySelectorAll(sel); }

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
    const rowCount = $('evRowCount');
    if (rowCount) {
      if (list.splitMode() === 'full') rowCount.textContent = `${list.count()} 項`;
      else rowCount.textContent = `${list.count()} 組規格（共 ${list.count() * activeSplitSegments().length} 個檔案）`;
    }
    
    const idxOf = e => +e.target.dataset.idx;
    const after = () => { updateRows(); checkConflicts(); };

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
    $$('.ev-chapter-notes').forEach(el => el.onchange = e => { list.setChapterOptions(idxOf(e), { chapterNotes: e.target.checked }); });

    const pickDir = async e => {
      const idx = idxOf(e);
      const button = e.currentTarget;
      const previousDir = list.get(idx)?.outDir;
      const p = await DESK.exportDirectory([]);
      if (!session.isCurrent() || !button.isConnected || list.get(idx)?.outDir !== previousDir) return;
      if (p) { list.setOutDir(idx, p); after(); }
    };
    $$('.ev-dir-btn').forEach(el => el.onclick = pickDir);
    $$('.ev-del').forEach(el => el.onclick = e => { list.removeAt(idxOf(e)); after(); });

    $$('.ev-downmix-btn').forEach(el => el.onclick = e => {
      const idx = idxOf(e);
      const row = list.get(idx);
      if (!row) return;
      const toDownmix = e.currentTarget.dataset.downmix === '1';
      const audioSpec = createDeliveryAudioSpec(data.audioProject, row);
      const toggled = toggleDelivery51Downmix(audioSpec, toDownmix, { wav: row.format === 'wav' });
      if (!toggled) return;
      list.applyRow(idx, applyDeliveryAudioSpec(row, toggled));
      after();
    });

    $$('.ev-audio-btn').forEach(el => el.onclick = e => {
      const idx = idxOf(e);
      const audioSpec = createDeliveryAudioSpec(data.audioProject, list.get(idx));
      closeModal();
      const deliveryFormat = list.get(idx).format;
      AudioRouting.openDeliveryOutputSettings(audioSpec, ({ saved, spec } = {}) => {
        if (!ownsWorkspace()) return;
        if (saved && spec) list.applyRow(idx, applyDeliveryAudioSpec(list.get(idx), spec));
        void showExportVideoDialog({ deliverables: list.rows(), splitMode: list.splitMode(), draft: data, ownsWorkspace, scrollToRow: idx });
      }, { deliveryFormat });
    });
    if (focusClass) {
      const index = Math.min(focusIndex, list.count() - 1);
      const target = c.querySelector(`.${focusClass}[data-idx="${index}"]`);
      target?.focus();
      if (selection && target?.type === 'text') target.setSelectionRange(...selection);
    } else if (active) c.closest('.modal')?.focus({preventScroll:true});
  }

  const checkConflicts = () => submission.previewConflicts();

  const session = openModal('匯出影片', html, [
    { label: '取消', act: closeModal },
    { label: '加入匯出序列', id: 'evSubmitBtn', primary: true, enterDefault: true, act: async () => {
      const result = await submission.submit();
      if (session.isCurrent() && ownsWorkspace()) {
        if (result.status === 'invalid') showToast(result.reason);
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
  ], { width: 'min(920px,96vw)', onDismiss: () => submission.cancel(), onReplaced: () => submission.cancel() });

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
        message.textContent = warning?.message || '';
        message.style.display = warning ? (warning.kind === 'blocking' ? 'flex' : 'block') : 'none';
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
        durEl.innerHTML = `輸出時長 <b>${secToEncore(data.duration, data.fps, data.dropFrame)}</b>${customBadge}`;
      } else {
        const segs = activeSplitSegments();
        const sumDur = effectiveExportDuration();
        durEl.dataset.seconds = String(sumDur);
        durEl.innerHTML = `分段輸出 <b>${segs.length} 段</b> · 有效合計 <b>${secToEncore(sumDur, data.fps, data.dropFrame)}</b>${customBadge}`;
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
  if (ext === 'srt') return 'srt';
  if (ext === 'ass' || ext === 'ssa') return 'ass';
  if (/\[Script Info\]/i.test(text)) return 'ass';
  if (/^\d+\r?\n\d{2}:\d{2}:\d{2}[,\.]\d{3}/m.test(text)) return 'srt';
  if (/(\d{1,2}:\d{2}:\d{2}[:;]\d{2}|--:--:--:--)[ \t]+(\d{1,2}:\d{2}:\d{2}[:;]\d{2}|--:--:--:--)/m.test(text)) return 'encore';
  return 'txt';
}

export function _parseSubtitleText(text, kind, grid=State) {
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
      `<p class="dlg-hint">匯入的字幕包含超出目前專案（<b>${escapeHTML(targetLabel)}</b>）的影格編號（最大 <b>:${maxFrameStr}</b>，共 <b>${overflow.overflowCount}</b> 句）。請選擇此字幕原本的 FPS，系統將自動轉換至目前專案的 ${escapeHTML(targetLabel)}：</p>` +
      `<div class="dlg-field"><label for="importSourceFpsSel">匯入字幕原始 FPS</label><select id="importSourceFpsSel">${opts}</select></div>` +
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
        let targetTk;
        if (selVal === 'new') {
          const trk = newTrack(tkName);
          if (importPlan?.trackPatch) { Object.assign(trk, importPlan.trackPatch); trk.name = tkName; }
          else if (selectedPresetStyle) Object.assign(trk, selectedPresetStyle);
          State.tracks.push(trk); syncTrackCount();
          targetTk = State.tracks.length - 1;
        } else { targetTk = +selVal; }
        session.close({committed:true});
        const sourceCues = importPlan?.cues || parsed;
        const newCues = sourceCues.map(p => {
          const s = Number.isFinite(Number(p.start)) ? Number(p.start) : 0;
          const e = Number.isFinite(Number(p.end)) ? Math.max(s, Number(p.end)) : s;
          const cue = { id: newId(), start: s, end: e, text: p.text || '', track: targetTk, timed: p.timed !== false && !(p.start === 0 && p.end === 0 && kind === 'txt') };
          if (p.style && typeof p.style === 'object') cue.style = Object.assign({}, p.style);
          else if (selVal !== 'new' && selectedPresetStyle) {
            cue.style = Object.assign({}, selectedPresetStyle);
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
    text = decodeText(b64ToBytes(r.b64).buffer); fileName = r.name || '';
  } else {
    const f = await pickFile($('fileSub')); if (!f || !owns()) return;
    const buf = await readFile(f); if(!owns()) return; text = decodeText(buf); fileName = f.name;
  }
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const kind = detectSubFormat(text, ext);
  const parsed = await _prepareSubtitleImport(text, kind,owns); if (!parsed || !owns()) return;
  _openImportModal(`匯入字幕到哪個軌道？（已辨識為 ${kind.toUpperCase()}，${_parsedSubtitleCount(parsed)} 條）`, parsed, kind,owns);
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
    return State.cues.filter(c => c.timed !== false);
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
  const raw = ($('tcShiftInput').value || '').trim().replace(/^[+-]/, '');
  const t = parseTimecodeInput(raw);
  if (t == null || isNaN(t) || t <= 0) { showToast('請輸入有效的時間碼（例如 00:00:02:00）'); return; }
  const delta = sign * t;
  const cues = _durAdjCues($('tcShiftSel').value);
  if (!cues.length) { showToast('沒有字幕可以位移'); return; }
  if(!shiftCueTimes(cues,delta)) return;
  sortCues(); emit('render:all'); drawTimeline();
  recordHistory('時間碼位移');
  setStatus(`已位移 ${delta >= 0 ? '+' : ''}${delta.toFixed(3)}s（共 ${cues.length} 條）`, 'ok');
}

export function applyDurAdjTc(sign) {
  const raw = ($('durAdjTcInput').value || '').trim().replace(/^[+-]/, '');
  const t = parseTimecodeInput(raw);
  if (t == null || isNaN(t) || t <= 0) { showToast('請輸入有效的時間碼（例如 00:00:01:00）'); return; }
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
  const pct = +($('durAdjPctInput').value || '100');
  if (!Number.isFinite(pct) || pct <= 0) { showToast('請輸入有效的百分比（例如 150）'); return; }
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
  const backgroundLayouts = options.backgroundLayouts ??
    measureSubtitleBackgroundLayouts(cues, State.tracks, { vww, vwh });
  return renderASS(cues, {
    ...options,
    vww,
    vwh,
    backgroundLayouts,
    fps: State.fps,
    tracks: State.tracks,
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
    else if (['srt', 'ass', 'ssa', 'txt'].includes(ext)) { importDropped(f); }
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
