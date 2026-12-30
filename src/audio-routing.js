/* ==============================================================================
   SUB Tool — 音軌路由與聲道配線模組 (Audio Routing Layer)
   ==============================================================================
   支援 64 軌底層 Bus、11 種廣播角色群組（Mono/2.0/2.1/5.1/7.1 FM/ME、HI、VI-N）、
   多語言標註、素材依 Stream 分組整組指派、1 對多複製配線、群組重排、衍生降混共存，
   以及 ProRes Packed/Discrete Mono 與 WAV RF64/依群組拆檔封裝選擇。
============================================================================== */
import { State, normalizeAudioProject } from './state.js';
import { Seq } from './sequence.js';
import { Media } from './media.js';
import { AudioPipeline } from './audio-routing-engine.js';
import { drawTimeline } from './timeline-renderer.js';
import * as MixerModule from './mixer.js';
import { escapeHTML } from './util.js';
import { emit, on } from './events.js';
import { History } from './history.js';
import { deliveryPresetAudioProblem, normalizeDeliveryPresetAudio } from '../shared/delivery-formats.cjs';
import { openModal, closeModal, showToast } from './ui.js';
import { requestConfirmation } from './confirmation-dialog.js';
import { isTextEntry } from './dom.js';
import { LAYOUTS, MAX_AUDIO_BUSES, layoutWidth, AudioRoutingModel, hasProtectedOtherAudioSources, resizeProjectAudioBuses, findLockedBusesInReduction } from './audio-routing-engine.js';
import { renameStreamForDownmix } from './export-job-engine.js';
import audioGroups from '../shared/audio-groups.cjs';

const {
  PROJECT_BUS_COUNT_PRESETS,
  AUDIO_LANGUAGES,
  AUDIO_GROUP_ROLES,
  SOURCE_GROUP_PRESETS,
  audioGroupDisposition,
  audioLanguageLabel,
  defaultAudioGroupName,
  defaultLayoutForRole,
  formatAudioGroupName,
  layoutOutputWidth,
  normalizeAudioLanguage,
  normalizeGroupRole,
  uiChannelLabels,
  inferSourceGroupsFromMap,
  buildSourceGroupsFromPreset,
  sourceChannelGroupLabel,
  isContiguousChannelIndices,
  formatSourceChannelRangeLabel,
  parseChannelSequenceInput,
  channelOrderPresetsForLayout,
  audioLanguageGroupMeta,
  groupAudioItemsByLanguage,
  shouldGroupAudioByLanguage,
  defaultDeliveryAudioStreams,
  formatDistinctiveSourceName,
} = audioGroups;

const PRESET_AUDIO_LANG_CODES = new Set(AUDIO_LANGUAGES.map(l => l.code));
function isCustomAudioLang(lang){
  const code = String(lang || '').trim();
  return !!code && code !== 'zxx' && !PRESET_AUDIO_LANG_CODES.has(code);
}
function audioLangOptionsHtml(language, role = ''){
  const cur = String(language || '').trim();
  const isMeRole = String(role || '').endsWith('ME') || cur === 'zxx';
  const isCustom = isCustomAudioLang(cur);
  const selectedVal = cur === 'zxx' ? 'zxx' : (isCustom ? '__custom__' : cur);
  const baseOpts = AUDIO_LANGUAGES.map(l => {
    if (isMeRole && l.code === '') {
      return `<option value="zxx"${selectedVal === 'zxx' || selectedVal === '' ? ' selected' : ''}>M&amp;E</option>`;
    }
    return `<option value="${escapeHTML(l.code)}"${l.code === selectedVal ? ' selected' : ''}>${escapeHTML(l.shortLabel || l.label)}</option>`;
  }).join('');
  return baseOpts + `<option value="__custom__"${isCustom ? ' selected' : ''}>其他自己標注…</option>`;
}
function readRowAudioLang(sel, customInput, fallback = ''){
  if(!sel) return fallback;
  if(sel.value === '__custom__') return normalizeAudioLanguage(customInput?.value || '');
  return normalizeAudioLanguage(sel.value || '');
}

function project(){
  State.audioProject=normalizeAudioProject(State.audioProject);
  return State.audioProject;
}
function clipSourceId(clip){
  if(!clip) return null;
  if(clip.id?.startsWith('ext-')) return clip.id;
  return clip.audioSourceId || clip.audioSrc || (clip.primary ? 'video' : ('clip:'+clip.id));
}
function busName(bus,index){ return bus?.name||`A${index+1}`; }
function busSlotLabel(bus, index){
  const code = `A${index + 1}`;
  const raw = String(bus?.name || '').trim();
  if (!raw || raw === code || raw === `音訊軌 ${index + 1}`) return code;
  return `${code} (${raw})`;
}
function busShortLabel(buses, busId){
  const idx = buses.findIndex(b => String(b.id) === String(busId));
  return idx >= 0 ? `A${idx + 1}` : String(busId || '');
}
function ensureRoutedAudioSourcesAudible(sourceIds){
  const ids = [...new Set((Array.isArray(sourceIds) ? sourceIds : [sourceIds]).map(s => String(s || '').trim()).filter(Boolean))];
  if (!ids.length) return false;
  const p = State.audioProject;
  let changed = false;
  let extChanged = false;
  for (const sid of ids) {
    const routes = p?.sourceMaps?.[sid]?.channels || [];
    const hasActiveRoute = routes.some(r => r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.length > 0);
    if (!hasActiveRoute) continue;

    const extList = Media.externalAudio?.list?.() || [];
    for (const asset of extList) {
      if (!asset || clipSourceId(asset) !== sid) continue;
      if (asset.enabled === false) {
        if (typeof Media.externalAudio?.setEnabled === 'function') {
          Media.externalAudio.setEnabled(asset.id, true);
        } else {
          asset.enabled = true;
        }
        extChanged = true;
        changed = true;
      }
    }

    const matchingClips = (State.clips || []).filter(c => c && clipSourceId(c) === sid);
    const runtimeSrcIds = new Set(
      matchingClips.map(c => c.audioSrc || (c.primary ? 'video' : `clip:${c.id}`)).filter(Boolean)
    );
    for (const clip of matchingClips) {
      if (clip.muted) {
        clip.muted = false;
        changed = true;
      }
    }
    for (const tr of Media.tracks || []) {
      if (!tr) continue;
      if (tr.audioSourceId === sid || runtimeSrcIds.has(tr.source || 'video')) {
        if (tr.muted) {
          tr.muted = false;
          changed = true;
        }
      }
    }
  }
  if (extChanged) {
    Media.recomputeTimelineDuration?.();
    Media.syncMuteState?.();
    Media.invalidateExternalActivity?.();
  }
  if (changed) updateViews();
  return changed;
}
function displaySource(route){ return `Stream ${route.sourceStream+1} · Ch ${route.sourceChannel+1}`; }
function isDefaultStyleGroupName(currentName, prevGroup){
  const text=String(currentName||'').trim();
  if(!text) return true;
  if(/^A\d+\s+Mono$/i.test(text)) return true;
  const compact=s=>String(s||'').replace(/[\s\-_]+/g,'').toLowerCase();
  const prevDefault=prevGroup ? defaultAudioGroupName(prevGroup) : '';
  if(prevDefault && compact(text)===compact(prevDefault)) return true;
  const prevNoLang=prevGroup ? defaultAudioGroupName({role:prevGroup.role, layout:prevGroup.layout, language:''}) : '';
  if(prevNoLang && compact(text)===compact(prevNoLang)) return true;
  return false;
}
function updateViews(){
  Media.applyGains();
  if(Object.hasOwn(MixerModule,'renderAudioTracks')) MixerModule.renderAudioTracks?.();
  if(Object.hasOwn(MixerModule,'renderMixer')) MixerModule.renderMixer?.();
  drawTimeline();
}
let activeProjectEditor=null;
let activeRoutingModal=null;
let activeChannelOrderDialog=null;
let pendingRoutingModalRerender=false;

function closeChannelOrderDialog(){
  pendingRoutingModalRerender=false;
  const cur=activeChannelOrderDialog;
  if(!cur) return;
  activeChannelOrderDialog=null;
  cur({ willRerender: true });
}
on('audio:sourceRegistered',({project,sourceId,channels,options})=>{
  if(State.audioProject===project && activeProjectEditor?.isActive()){
    const modal=activeRoutingModal;
    activeProjectEditor.registerSource(sourceId,channels,options,project);
    if(activeRoutingModal===modal && modal?.session?.isCurrent()){
      if(activeChannelOrderDialog) pendingRoutingModalRerender=true;
      else modal.rerender?.();
    }
  }
});

function openRoutingModal(editor,title,html,buttons,opts={}){
  const {rerender,onUserDismiss,...modalOptions}=opts;
  closeChannelOrderDialog();
  activeRoutingModal?.session?.close?.({committed:true});
  const owner={editor,session:null,rerender};
  const owns=()=>activeRoutingModal===owner&&(owner.session?.isCurrent?.()??true);
  const cleanup=()=>{
    closeChannelOrderDialog();
    if(activeRoutingModal===owner) activeRoutingModal=null;
    editor.dismiss();
  };
  const handleDismiss=()=>{
    cleanup();
    onUserDismiss?.();
  };
  activeRoutingModal=owner;
  owner.session=openModal(title,html,buttons.map(button=>({...button,act:(...args)=>{
    if(owns()&&editor.isActive()) return button.act?.(...args);
  }})),{...modalOptions,onDismiss:handleDismiss,onReplaced:cleanup});
  return {isCurrent:owns};
}
function projectEditor({ output=false, label='設定輸出音訊聲道', onBeforeRecord=null }={}){
  activeProjectEditor?.dismiss();
  let owned=project();
  const owns=()=>State.audioProject===owned;
  let editor;
  const finish=History.beginAudioPreview(()=>editor.baseline(),owns,()=>{
    if(activeProjectEditor===editor) activeRoutingModal?.session?.close();
    editor.dismiss();
  });
  activeProjectEditor=editor=AudioRoutingModel.editProject(owned,{
    output,label,
    owns,
    preview:draft=>{ State.audioProject=draft; updateViews(); owned=State.audioProject; },
    record:message=>{
      onBeforeRecord?.();
      emit('history:record',message);
    },
    finished:finish,
  });
  return activeProjectEditor;
}
function routesForSource(source){
  const sourceId=clipSourceId(source);
  if(!sourceId) return [];
  const existing=project().sourceMaps[sourceId]?.channels;
  if(Array.isArray(existing)&&existing.length) return existing;
  const runtime=Media.tracks.filter(track=>track.audioSourceId===sourceId);
  if(runtime.length){
    AudioPipeline.registerSource(source,runtime.map(track=>({sourceStream:track.sourceStream,sourceChannel:track.sourceChannel})),runtime.length);
    return project().sourceMaps[sourceId]?.channels||[];
  }
  const descriptors=Array.isArray(source?.descriptors) ? source.descriptors : [];
  if(descriptors.length){
    AudioPipeline.registerSource(source,descriptors,descriptors.length);
    return project().sourceMaps[sourceId]?.channels||[];
  }
  return [];
}
function confirmBusReduction(current,rawCount){
  const count=Math.max(0,Math.min(MAX_AUDIO_BUSES,Math.floor(Number(rawCount)||0)));
  if(count>=current.buses.length) return true;
  const locked=findLockedBusesInReduction(current.buses,count);
  if(locked.length){
    const lockedLabels=locked.map(item=>item.label).join('、');
    const msg=`無法減少專案音軌：${lockedLabels} 已鎖定，請先解鎖該專案音軌。`;
    showAudioDialogError(msg);
    showToast(msg,'error');
    return false;
  }
  const removed=new Set(current.buses.slice(count).map(bus=>bus.id));
  const affected=Object.values(current.sourceMaps||{}).map(map=>(map.channels||[])
    .filter(route=>(route.busIds||[]).some(id=>removed.has(id))).length).filter(Boolean);
  const streams=(current.exportLayout?.streams||[]).filter(stream=>(stream.busIds||[]).some(id=>removed.has(id))).length;
  const labels=current.buses.slice(count).map((_,index)=>`A${count+index+1}`).join('、');
  return requestConfirmation('減少專案音軌', `將把整個專案由 ${current.buses.length} 軌減少為 ${count} 軌（移除：${labels}）。\n影響 ${affected.length} 個來源、${affected.reduce((sum,n)=>sum+n,0)} 條來源配線及 ${streams} 個預設輸出編組。\n若僅調整單份交付，請於匯出清單選「設定輸出音軌」。`, '減少音軌');
}
async function setEditorBusCount(editor,rawCount,modalSession){
  const current=editor.current();
  if(!await confirmBusReduction(current,rawCount)||!modalSession.isCurrent()||!editor.isActive()
    ||JSON.stringify(editor.current())!==JSON.stringify(current)) return false;
  return editor.setBusCount(rawCount);
}
function showAudioDialogError(message, { allowBusReuse = false } = {}) {
  const box = document.getElementById('audioOutputError') || document.getElementById('audioRouteError');
  if (box) {
    if (message) {
      box.textContent = message;
      box.hidden = false;
    } else {
      box.textContent = '';
      box.hidden = true;
    }
  }
  const table = document.querySelector('.audio-output-table');
  if (!table) return;
  table.querySelectorAll('.input-error').forEach(el => {
    el.classList.remove('input-error');
    el.removeAttribute('aria-invalid');
  });
  if (!message) return;
  const globalSeen = new Map();
  table.querySelectorAll('tbody tr[data-stream-id]').forEach(row => {
    const startSel = row.querySelector('.audio-output-start');
    if (startSel) {
      if (!startSel.value) {
        startSel.classList.add('input-error');
        startSel.setAttribute('aria-invalid', 'true');
      } else if (!allowBusReuse) {
        const layout = row.querySelector('.audio-output-layout')?.value || 'mono';
        const width = layoutWidth(layout);
        const optIdx = [...startSel.options].findIndex(o => o.value === startSel.value);
        for (let k = 0; k < width; k++) {
          const key = `${optIdx + k}`;
          if (globalSeen.has(key)) {
            startSel.classList.add('input-error');
            startSel.setAttribute('aria-invalid', 'true');
            globalSeen.get(key).classList.add('input-error');
            globalSeen.get(key).setAttribute('aria-invalid', 'true');
          } else {
            globalSeen.set(key, startSel);
          }
        }
      }
    }
    const localSeen = new Map();
    row.querySelectorAll('.audio-output-bus').forEach(sel => {
      if (!sel.value) {
        sel.classList.add('input-error');
        sel.setAttribute('aria-invalid', 'true');
        return;
      }
      if (localSeen.has(sel.value)) {
        sel.classList.add('input-error');
        sel.setAttribute('aria-invalid', 'true');
        localSeen.get(sel.value).classList.add('input-error');
        localSeen.get(sel.value).setAttribute('aria-invalid', 'true');
      } else {
        localSeen.set(sel.value, sel);
      }
      if (!allowBusReuse) {
        if (globalSeen.has(sel.value)) {
          sel.classList.add('input-error');
          sel.setAttribute('aria-invalid', 'true');
          globalSeen.get(sel.value).classList.add('input-error');
          globalSeen.get(sel.value).setAttribute('aria-invalid', 'true');
        } else {
          globalSeen.set(sel.value, sel);
        }
      }
    });
  });
}

async function saveRouting(editor,modalSession,countInput,onBack,{allowBusReuse=false,unmuteSources=null}={}){
  if(countInput&&!countInput.reportValidity()) return;
  const resize=countInput && countInput.valueAsNumber!==editor.current().buses.length;
  if(resize){
    if(!await setEditorBusCount(editor,countInput.valueAsNumber,modalSession)) return;
    if(!modalSession.isCurrent()||!editor.isActive()) return;
  }
  const unchangedDraft = JSON.stringify(editor.current()) === JSON.stringify(editor.baseline?.() ?? null);
  const result=editor.commit();
  if(!result.saved){
    if(resize) activeRoutingModal?.rerender?.();
    showAudioDialogError(result.error, { allowBusReuse });
    showToast(result.error);
    return;
  }
  if(!onBack && unchangedDraft && unmuteSources){
    const list = typeof unmuteSources === 'function' ? unmuteSources() : unmuteSources;
    if (ensureRoutedAudioSourcesAudible(list)) {
      emit('history:record', '開啟已配置音訊來源聲音');
    }
  }
  closeModal({committed:true});
  onBack?.(result);
}
async function setBusCount(rawCount){
  const current=project();
  const snapshot=JSON.stringify(current);
  if(!await confirmBusReduction(current,rawCount)||State.audioProject!==current||JSON.stringify(current)!==snapshot) return false;
  const transition=resizeProjectAudioBuses(current,rawCount);
  if(!transition.changed){
    if(transition.error) showToast(transition.error,'error');
    return false;
  }
  State.audioProject=transition.project;
  updateViews();
  emit('history:record',`設定專案音軌數：${transition.project.buses.length} 軌`);
  return true;
}

/* ===== 素材音訊配置（步驟 1：素材編組 ＋ 步驟 2：逐聲道細部對應） ===== */
function routeIndexForCoord(routes, coord) {
  return routes.findIndex(r => r.sourceStream === coord?.sourceStream && r.sourceChannel === coord?.sourceChannel);
}

function sourceGroupConfigHtml(sourceMap, routes, buses, projectStreams, {
  hasOtherRoutedSources = false,
  sourceName = '',
  autoSyncOnSave = false,
  otherUsedBusIds = null,
  manualTargetAssigned = false,
} = {}) {
  if (!routes.length) return '';
  const groups = inferSourceGroupsFromMap(sourceMap, {
    sourceName,
    projectStreams,
    otherUsedBusIds,
  });
  const totalCh = routes.length;
  const enabledGroups = groups.filter(g => g.enabled !== false);
  const enabledChCount = enabledGroups.reduce((sum, g) => sum + layoutWidth(g.layout), 0);
  const hasSkippedGroups = enabledGroups.length < groups.length;
  const hasFmAndNonFm = groups.some(g => String(g.role || '').endsWith('FM'))
    && groups.some(g => !String(g.role || '').endsWith('FM'));

  // 依素材總聲道數篩出吻合的快速範本（完全吻合優先）
  const exactPresets = SOURCE_GROUP_PRESETS.filter(pr => pr.count === totalCh);
  const fitPresets = exactPresets.length
    ? exactPresets
    : SOURCE_GROUP_PRESETS.filter(pr => pr.count <= totalCh).slice(-6);
  const presetsHtml = fitPresets.length
    ? `<div class="audio-sg-presets">
        <span class="audio-sg-presets-lbl">快速套用母帶編組（${totalCh} 軌）：</span>
        ${fitPresets.map(pr => `<button type="button" class="mini audio-sg-preset-btn" data-sg-preset="${escapeHTML(pr.id)}" title="依序將本素材前 ${pr.count} 軌設為 ${escapeHTML(pr.label)}">${escapeHTML(pr.label)}</button>`).join('')}
      </div>`
    : '';

  const batchBarHtml = groups.length
    ? `<div class="audio-sg-batch-bar">
        <span class="audio-sg-batch-summary">已勾選 <b>${enabledGroups.length}</b>/${groups.length} 組（${enabledChCount} 軌）${autoSyncOnSave ? ' · 儲存時自動建軌配線' : (hasSkippedGroups ? ' · 未勾選暫不配置' : '')}</span>
        <span class="spacer"></span>
        ${hasFmAndNonFm ? '<button type="button" id="audioSgSelectFmOnly" class="mini" title="僅勾選主混音 FM 群組，其餘 ME／輔助群組先保持不配置">僅勾選 FM</button>' : ''}
        ${groups.length > 1 ? '<button type="button" id="audioSgSelectAll" class="mini" title="勾選全部素材群組">全選</button><button type="button" id="audioSgSelectNone" class="mini" title="全部先暫不配置">全不選</button>' : ''}
        <label class="audio-sg-batch-lang-lbl">整批發音語言
          <select id="audioSgBatchLang" aria-label="整批設定本素材 FM 群組發音語言">
            <option value="">套用語言…</option>
            ${AUDIO_LANGUAGES.filter(l => l.code).map(l => `<option value="${escapeHTML(l.code)}">${escapeHTML(l.shortLabel || l.label)}</option>`).join('')}
          </select>
        </label>
      </div>`
    : '';

  const targetOptionsForGroup = (group) => {
    const width = layoutWidth(group.layout);
    const isEnabled = group.enabled !== false;
    const mappedBusIds = (group.channels || []).map(ch => {
      const r = routes.find(item => item.sourceStream === ch.sourceStream && item.sourceChannel === ch.sourceChannel);
      return r && r.enabled !== false && r.busIds?.[0] ? String(r.busIds[0]) : '';
    }).filter(Boolean);
    const currentMapped = mappedBusIds.map(id => busShortLabel(buses, id)).filter(Boolean);
    const collidesWithOther = Boolean(
      isEnabled && hasOtherRoutedSources && !manualTargetAssigned && otherUsedBusIds
      && mappedBusIds.some(id => otherUsedBusIds.has(id))
    );
    const mappedBusIndices = mappedBusIds
      .map(id => buses.findIndex(b => String(b.id) === id))
      .filter(i => i >= 0);
    const uniqueSortedBusIdxs = [...new Set(mappedBusIndices)].sort((a, b) => a - b);
    let currentSpanLabel = '';
    if (currentMapped.length === width && width > 0) {
      if (isContiguousChannelIndices(mappedBusIndices, width)) {
        currentSpanLabel = width === 1 ? currentMapped[0] : `${currentMapped[0]}–${currentMapped.at(-1)}`;
      } else if (uniqueSortedBusIdxs.length === width && isContiguousChannelIndices(uniqueSortedBusIdxs, width)) {
        const baseSpan = width === 1
          ? `A${uniqueSortedBusIdxs[0] + 1}`
          : `A${uniqueSortedBusIdxs[0] + 1}–A${uniqueSortedBusIdxs.at(-1) + 1}`;
        currentSpanLabel = `${baseSpan}（儲存時更新順序）`;
      } else {
        currentSpanLabel = currentMapped.join(',');
      }
    }
    const currentLabel = !isEnabled && !currentMapped.length
      ? '暫不配置（不輸出）'
      : currentSpanLabel
        ? (collidesWithOther
          ? `目前：${currentSpanLabel}（儲存時獨立建軌）`
          : `目前：${currentSpanLabel}`)
        : currentMapped.length
          ? '部分已配線'
          : (autoSyncOnSave && isEnabled ? `儲存時自動建軌（${width} 軌）` : '選擇對應專案音軌…');

    const opts = [`<option value="">${escapeHTML(currentLabel)}</option>`];
    const matchingGroups = (projectStreams || []).filter(g => Array.isArray(g.busIds) && g.busIds.length === width);
    if (matchingGroups.length) {
      if (shouldGroupAudioByLanguage(projectStreams || [])) {
        for (const bucket of groupAudioItemsByLanguage(matchingGroups)) {
          opts.push(`<optgroup label="${escapeHTML(bucket.label)}專案群組">`);
          for (const g of bucket.items) {
            const range = g.busIds.length === 1
              ? busShortLabel(buses, g.busIds[0])
              : `${busShortLabel(buses, g.busIds[0])}–${busShortLabel(buses, g.busIds.at(-1))}`;
            opts.push(`<option value="${escapeHTML('buses:' + g.busIds.join(','))}">群組：${escapeHTML(formatAudioGroupName(g))} (${range})</option>`);
          }
          opts.push('</optgroup>');
        }
      } else {
        opts.push('<optgroup label="指派至既有專案群組">');
        for (const g of matchingGroups) {
          const range = g.busIds.length === 1
            ? busShortLabel(buses, g.busIds[0])
            : `${busShortLabel(buses, g.busIds[0])}–${busShortLabel(buses, g.busIds.at(-1))}`;
          opts.push(`<option value="${escapeHTML('buses:' + g.busIds.join(','))}">群組：${escapeHTML(formatAudioGroupName(g))} (${range})</option>`);
        }
        opts.push('</optgroup>');
      }
    }
    const slotStartSet = new Set();
    if (buses.length >= width) {
      const step = buses.length <= 16 ? 1 : 2;
      for (let s = 0; s + width <= buses.length; s += step) slotStartSet.add(s);
    }
    slotStartSet.add(0);
    for (const st of projectStreams || []) {
      const idxs = (st?.busIds || []).map(id => buses.findIndex(b => String(b.id) === String(id))).filter(i => i >= 0);
      if (!idxs.length) continue;
      slotStartSet.add(idxs[0]);
      slotStartSet.add(idxs.at(-1) + 1);
    }
    for (let s = 0; s <= buses.length; s += 2) {
      if (s + width <= MAX_AUDIO_BUSES) slotStartSet.add(s);
    }
    if (buses.length + width <= MAX_AUDIO_BUSES) slotStartSet.add(buses.length);
    const slotStarts = [...slotStartSet]
      .filter(s => s >= 0 && s + width <= MAX_AUDIO_BUSES)
      .sort((a, b) => a - b);

    const otherSelfGroups = groups
      .filter(other => other !== group && other.enabled !== false)
      .map(other => ({
        name: other.name || defaultAudioGroupName(other),
        busIdSet: new Set((other.channels || []).map(ch => {
          const r = routes.find(item => item.sourceStream === ch.sourceStream && item.sourceChannel === ch.sourceChannel);
          return r && r.enabled !== false && r.busIds?.[0] ? String(r.busIds[0]) : '';
        }).filter(Boolean)),
      }))
      .filter(item => item.busIdSet.size > 0);

    if (slotStarts.length) {
      opts.push('<optgroup label="指定專案連續 A 軌（不足自動擴充）">');
      for (const start of slotStarts) {
        const endNum = start + width;
        const rangeLabel = width === 1 ? `A${start + 1}` : `A${start + 1}–A${endNum}`;
        const sliceBuses = buses.slice(start, Math.min(buses.length, endNum));
        const sliceIds = sliceBuses.map(b => String(b.id));
        const isCurrentSlot = mappedBusIds.length === width
          && sliceIds.length === width
          && sliceIds.every((id, i) => id === mappedBusIds[i]);
        let note = '';
        if (isCurrentSlot) {
          note = '（目前）';
        } else if (endNum > buses.length) {
          note = `（自動擴充至 ${endNum} 軌）`;
        } else if (otherUsedBusIds && sliceIds.some(id => otherUsedBusIds.has(id))) {
          note = '（與其他音檔共用）';
        } else {
          const hitSelf = otherSelfGroups.filter(og => sliceIds.some(id => og.busIdSet.has(id)));
          if (hitSelf.length) {
            note = `（順移本檔：${hitSelf.map(h => h.name).join('、')}）`;
          } else if (sliceIds.length === width && sliceIds.every(id => !(projectStreams || []).some(st => (st.busIds || []).map(String).includes(id)))) {
            note = '（空軌）';
          }
        }
        opts.push(`<option value="slot:${start}">${escapeHTML(rangeLabel + note)}</option>`);
      }
      opts.push('</optgroup>');
    }
    opts.push('<option value="append-single">＋ 新增為專案新群組並接上</option>');
    opts.push('<option value="clear">— 暫不配置（清除此組配線）—</option>');
    return opts.join('');
  };

  const rowsHtml = groups.length
    ? groups.map((g, gIdx) => {
      const width = layoutWidth(g.layout);
      const isEnabled = g.enabled !== false;
      const chIndices = [];
      const seenRouteIdx = new Set();
      for (const ch of (g.channels || [])) {
        const rIdx = routeIndexForCoord(routes, ch);
        if (rIdx >= 0 && !seenRouteIdx.has(rIdx)) {
          seenRouteIdx.add(rIdx);
          chIndices.push(rIdx);
        }
      }
      const isContiguous = isContiguousChannelIndices(chIndices, width);
      const isCustomOrder = chIndices.length === width && !isContiguous;
      const startIdx = Math.max(0, chIndices[0] ?? 0);
      const endIdx = Math.min(totalCh - 1, startIdx + width - 1);
      const maxStart = Math.max(0, totalCh - width);
      const customRangeLabel = isCustomOrder
        ? formatSourceChannelRangeLabel(chIndices.map(i => i + 1))
        : '';
      const contiguousOpts = Array.from({ length: maxStart + 1 }, (_, i) => {
        const lbl = width === 1 ? `Ch ${i + 1}` : `Ch ${i + 1}–${i + width}`;
        const selected = !isCustomOrder && i === startIdx;
        return `<option value="${i}"${selected ? ' selected' : ''}>${lbl}</option>`;
      }).join('');
      const canCustomizeOrder = width >= 2 && totalCh >= width;
      const startOpts = (isCustomOrder ? `<option value="custom" selected>${escapeHTML(customRangeLabel)}</option>` : '')
        + contiguousOpts
        + (canCustomizeOrder ? '<option value="__custom_order__">自訂順序／非連續…</option>' : '');
      const rangeInsufficient = isCustomOrder ? false : (startIdx + width > totalCh);
      const roleOpts = AUDIO_GROUP_ROLES.map(r =>
        `<option value="${r.role}"${r.role === g.role ? ' selected' : ''}>${escapeHTML(r.label)}</option>`
      ).join('');
      const isCustomLang = isCustomAudioLang(g.language);
      const langOpts = audioLangOptionsHtml(g.language, g.role);
      const customLangVal = isCustomLang ? (audioLanguageLabel(g.language) || g.language) : '';
      const extraLayoutHtml = (g.role === 'HI' || g.role === 'VI-N')
        ? `<select class="audio-sg-layout" aria-label="素材群組 ${gIdx + 1} 聲道數">
            <option value="mono"${g.layout === 'mono' ? ' selected' : ''}>Mono (1ch)</option>
            <option value="stereo"${g.layout === 'stereo' ? ' selected' : ''}>2.0 (2ch)</option>
          </select>`
        : g.layout === '7.1'
          ? `<select class="audio-sg-chorder" aria-label="素材群組 ${gIdx + 1} 7.1 順序">
              <option value="smpte"${g.channelOrder !== 'sideFirst' ? ' selected' : ''}>SMPTE</option>
              <option value="sideFirst"${g.channelOrder === 'sideFirst' ? ' selected' : ''}>側環繞先</option>
            </select>`
          : '';
      const prevSelectVal = isCustomOrder ? 'custom' : String(startIdx);
      const orderBtnTitle = isCustomOrder
        ? `目前自訂順序：${customRangeLabel}（點擊調整聲道對應）`
        : '自訂非連續或不按順序的素材聲道對應（例：1 2 5 6 3 4、7 8 10 9 11 12）';
      return `<tr data-sg-index="${gIdx}" data-sg-id="${escapeHTML(g.id)}" data-ch-indices="${chIndices.join(',')}" class="${isEnabled ? '' : 'is-skipped'}">
        <td class="audio-sg-enable-cell">
          <input type="checkbox" class="audio-sg-enable" aria-label="配置素材群組 ${gIdx + 1}（${escapeHTML(g.name || g.role)}）" title="${isEnabled ? '已勾選：會配置至專案音軌（取消勾選改為暫不配置）' : '暫不配置：保留此組定義但先不建立與輸出音軌'}"${isEnabled ? ' checked' : ''}>
        </td>
        <td>
          <div class="audio-sg-range-cell">
            <select class="audio-sg-start${isCustomOrder ? ' is-custom' : ''}" data-prev-value="${escapeHTML(prevSelectVal)}" aria-label="素材群組 ${gIdx + 1} 聲道範圍" title="${isCustomOrder ? escapeHTML(`自訂聲道順序：${customRangeLabel}`) : ''}">${startOpts}</select>
            ${rangeInsufficient
              ? `<span class="audio-sg-warn" title="素材剩餘聲道不足 ${width} 軌">不足 ${width} 軌</span>`
              : canCustomizeOrder
                ? `<button type="button" class="mini audio-sg-order-btn${isCustomOrder ? ' is-custom' : ''}" aria-label="設定素材群組 ${gIdx + 1} 聲道順序" title="${escapeHTML(orderBtnTitle)}">排序</button>`
                : `<span class="audio-sg-count">${endIdx - startIdx + 1} 軌</span>`}
          </div>
        </td>
        <td>
          <div class="audio-sg-role-cell">
            <select class="audio-sg-role" aria-label="素材群組 ${gIdx + 1} 角色">${roleOpts}</select>
            ${extraLayoutHtml}
          </div>
        </td>
        <td>
          <div class="audio-lang-cell">
            <select class="audio-sg-lang" aria-label="素材群組 ${gIdx + 1} 語言">${langOpts}</select>
            <input type="text" class="audio-sg-lang-custom" aria-label="素材群組 ${gIdx + 1} 其他自訂發音語言" value="${escapeHTML(customLangVal)}" placeholder="輸入發音語言…"${isCustomLang ? '' : ' hidden'}>
          </div>
        </td>
        <td><input type="text" class="audio-sg-name" aria-label="素材群組 ${gIdx + 1} 名稱" value="${escapeHTML(g.name || '')}" placeholder="例：5.1FM-國語"></td>
        <td><select class="audio-sg-project-target" aria-label="指派素材群組 ${gIdx + 1} 至專案音軌">${targetOptionsForGroup(g)}</select></td>
        <td><button type="button" class="mini audio-sg-remove" aria-label="移除素材群組 ${gIdx + 1}" title="移除此素材群組">−</button></td>
      </tr>`;
    }).join('')
    : `<tr><td colspan="7" class="audio-sg-empty">尚未設定素材分組。點上方範本或下方「＋ 新增素材群組」，即可定義例如 Ch 1–2 = 2.0FM、Ch 5–10 = 5.1FM，未勾選的組別會維持不輸出待日後設定。</td></tr>`;

  return `<div class="audio-src-config-card">
    <div class="audio-sg-head">本檔案音訊編組（勾選要啟用的群組並確認語言，未勾選暫不配置）</div>
    ${presetsHtml}
    ${batchBarHtml}
    <div class="audio-src-grp-wrap">
      <table class="audio-src-grp-table">
        <thead><tr><th scope="col" class="audio-sg-enable-col">配置</th><th scope="col">素材聲道範圍</th><th scope="col">群組角色</th><th scope="col">語言</th><th scope="col">群組名稱</th><th scope="col">專案音軌狀態</th><th scope="col"><span class="sr-only">移除</span></th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    <div class="audio-sg-sync-bar">
      <button type="button" id="audioSourceGroupAdd" class="mini">＋ 新增素材群組</button>
      <span class="audio-sg-multi-hint">${hasOtherRoutedSources ? '獨立音檔保護：按「儲存配線」只更新本檔案軌道，絕不動其他音檔' : '改完直接按「儲存配線」，系統會自動建立與同步本檔案的音軌'}</span>
    </div>
  </div>`;
}

function readSourceGroupsFromDialog(routes, existingGroups) {
  const out = [];
  document.querySelectorAll('.audio-src-grp-table tbody tr[data-sg-index]').forEach((row, idx) => {
    const id = row.dataset.sgId || `sg-${idx + 1}`;
    const prev = existingGroups[Number(row.dataset.sgIndex)] || {};
    const enableChk = row.querySelector('.audio-sg-enable');
    const enabled = enableChk ? enableChk.checked : prev.enabled !== false;
    const role = row.querySelector('.audio-sg-role')?.value || prev.role || 'mono';
    const layoutSel = row.querySelector('.audio-sg-layout');
    const layout = layoutSel ? layoutSel.value : defaultLayoutForRole(role, prev.layout || 'mono');
    const langSel = row.querySelector('.audio-sg-lang');
    const langCustom = row.querySelector('.audio-sg-lang-custom');
    const rawLang = readRowAudioLang(langSel, langCustom, prev.language || '');
    const language = !rawLang && role.endsWith('ME') && prev.language === 'zxx' ? 'zxx' : rawLang;
    const channelOrder = row.querySelector('.audio-sg-chorder')?.value || (layout === '7.1' ? (prev.channelOrder || 'smpte') : 'smpte');
    const name = (row.querySelector('.audio-sg-name')?.value || '').trim() || defaultAudioGroupName({ role, layout, language });
    const startVal = row.querySelector('.audio-sg-start')?.value || '0';
    const width = layoutWidth(layout);
    const customIndices = [...new Set(
      String(row.dataset.chIndices || '')
        .split(',')
        .filter(s => s !== '')
        .map(Number)
        .filter(n => Number.isInteger(n) && n >= 0 && n < routes.length)
    )];
    let slice;
    if ((startVal === 'custom' || startVal === '__custom_order__') && customIndices.length === width) {
      slice = customIndices.map(i => ({ sourceStream: routes[i].sourceStream, sourceChannel: routes[i].sourceChannel }));
    } else {
      const parsedStart = parseInt(startVal, 10);
      const rawStart = Number.isInteger(parsedStart) ? parsedStart : (customIndices[0] ?? 0);
      const startIdx = Math.max(0, Math.min(Math.max(0, routes.length - 1), rawStart));
      slice = routes.slice(startIdx, startIdx + width).map(r => ({ sourceStream: r.sourceStream, sourceChannel: r.sourceChannel }));
    }
    if (!slice.length) return;
    out.push({
      id,
      role,
      layout,
      ...(language ? { language } : {}),
      ...(layout === '7.1' && channelOrder === 'sideFirst' ? { channelOrder: 'sideFirst' } : {}),
      ...(enabled ? {} : { enabled: false }),
      name,
      channels: slice,
    });
  });
  return out;
}

function routeTableHtml(routes, buses, sourceMap = null, sourceName = '', {
  autoSyncOnSave = false,
  step2Open = true,
  showSkippedStep2 = false,
  advancedControlsHtml = '',
} = {}){
  if(!routes.length){
    return `<div class="audio-route-empty">來源音訊分析中…</div>`;
  }
  let routedCount = 0;
  let pendingAutoCount = 0;
  let skippedCount = 0;
  const rows=routes.map((route, routeIdx)=>{
    const busIds=Array.isArray(route.busIds)?route.busIds.map(String):[];
    const selected=busIds[0]||'';
    const isMulti=busIds.length>1;
    const grpInfo=sourceMap ? sourceChannelGroupLabel(sourceMap, route.sourceStream, route.sourceChannel, { sourceName }) : null;
    const isRouted=route.enabled!==false&&busIds.length>0;
    const isSkipped=Boolean(grpInfo && !grpInfo.enabled && !isRouted);
    const isPendingAuto=Boolean(!isRouted && !isSkipped && autoSyncOnSave && grpInfo && grpInfo.enabled);
    if(isRouted) routedCount++;
    else if(isPendingAuto) pendingAutoCount++;
    else if(isSkipped) skippedCount++;

    const emptyOptLabel = isPendingAuto
      ? '— 儲存時自動配軌 —'
      : isSkipped
        ? '— 暫不配置（不輸出） —'
        : '— 不輸出 —';
    const opts=[`<option value="">${emptyOptLabel}</option>`,...buses.map((bus,index)=>{
      const isSelected=String(bus.id)===String(selected);
      const disabled=bus.locked&&!isSelected?'disabled':'';
      return `<option value="${escapeHTML(bus.id)}" ${isSelected?'selected':''} ${disabled}>${escapeHTML(busName(bus,index))}${bus.locked?'（鎖定）':''}</option>`;
    })].join('');
    const stateText=isRouted
      ? (isMulti ? `已複製 (${busIds.map(id=>busShortLabel(buses,id)).join('+')})` : '已配線')
      : isPendingAuto
        ? '待自動建軌'
        : isSkipped
          ? '暫不配置'
          : '未配線';
    const chips=buses.map((bus,index)=>{
      const checked=busIds.includes(String(bus.id));
      const disabled=bus.locked&&!checked?'disabled':'';
      return `<label class="audio-multi-chip${checked?' on':''}"><input type="checkbox" class="audio-multi-bus-chk" value="${escapeHTML(bus.id)}"${checked?' checked':''}${disabled}>A${index+1}</label>`;
    }).join('');
    const hideRow = isSkipped && !showSkippedStep2;
    return `<tr data-stream="${route.sourceStream}" data-channel="${route.sourceChannel}"${isSkipped ? ' class="is-skipped"' : ''}${hideRow ? ' hidden' : ''}>
      <td>
        <span class="audio-route-ch-num">#${routeIdx + 1}</span>
        ${escapeHTML(displaySource(route))}
        ${grpInfo ? `<span class="audio-route-ch-grp-tag${grpInfo.enabled ? '' : ' is-skipped'}">${escapeHTML(grpInfo.fullLabel)}${grpInfo.enabled ? '' : ' · 暫不配置'}</span>` : ''}
      </td>
      <td>
        <div class="audio-route-target-wrap">
          <select class="audio-route-target" data-dirty="0" aria-label="${escapeHTML(displaySource(route))} 的專案音訊軌">${opts}</select>
          <button type="button" class="mini audio-route-multi-btn${isMulti?' on':''}" title="進階 1 對多複製（例如單聲道同時送至 A1 + A2）">${isMulti?`+${busIds.length}`:'多軌'}</button>
        </div>
        <div class="audio-route-multi-drawer"${isMulti?'':' hidden'}>${chips}</div>
      </td>
      <td class="audio-route-state${isPendingAuto ? ' is-auto' : ''}">${escapeHTML(stateText)}</td>
    </tr>`;
  }).join('');
  const statParts=[];
  if(routedCount) statParts.push(`已配線 ${routedCount} 軌`);
  if(pendingAutoCount) statParts.push(`儲存時自動建軌 ${pendingAutoCount} 軌`);
  if(skippedCount) statParts.push(`暫不配置 ${skippedCount} 軌`);
  const statsText=statParts.length ? statParts.join(' · ') : `共 ${routes.length} 聲道`;
  const skipToggleHtml=skippedCount
    ? `<label class="audio-step2-skip-toggle"><input type="checkbox" id="audioStep2ShowSkipped"${showSkippedStep2 ? ' checked' : ''}> 顯示暫不配置聲道（${skippedCount} 軌）</label>`
    : '';
  return `<details class="audio-route-step2-details" id="audioRouteStep2Details"${step2Open ? ' open' : ''}>
    <summary class="audio-route-step2-summary">
      <span>進階：手動調整 A 軌、專案總軌數與逐聲道對應（一般免展開）</span>
      <span class="audio-step2-stats">${escapeHTML(statsText)}</span>
    </summary>
    <div class="audio-route-adv-panel">
      ${advancedControlsHtml}
      ${skipToggleHtml}
      <div class="audio-route-table-wrap"><table class="audio-route-table">
        <thead><tr><th scope="col">來源聲道 / 素材編組</th><th scope="col">專案音訊軌</th><th scope="col">狀態</th></tr></thead><tbody>${rows}</tbody>
      </table></div>
    </div>
  </details>`;
}
function syncRouteDraftFromDialog(editor,sourceId){
  const changes=[];
  document.querySelectorAll('.audio-route-table tbody tr').forEach(row=>{
    const select=row.querySelector('.audio-route-target');
    if(!select||select.dataset.dirty!=='1') return;
    changes.push({sourceStream:Number(row.dataset.stream),sourceChannel:Number(row.dataset.channel),busId:select.value||''});
    select.dataset.dirty='0';
    row.querySelector('.audio-route-state').textContent=select.value?'已配線':'未配線';
  });
  if(changes.length) editor.setRoutes(sourceId,changes);
}
function openForRoutingSource(source, editor=null, uiState=null){
  if(!source){ showToast('找不到這個音訊來源'); return; }
  const sourceId=clipSourceId(source);
  if(!sourceId){ showToast('此來源沒有可配線的音訊識別'); return; }
  let state = uiState;
  if(!editor){
    activeProjectEditor?.dismiss();
    routesForSource(source);
    editor=projectEditor({
      label:'設定素材音訊配置與配線：'+(source.name||'音訊來源'),
      onBeforeRecord: () => {
        const targets = [...(state?.touchedOutputSources || [])];
        if (!state?.clearedRoutes) targets.push(sourceId);
        ensureRoutedAudioSourcesAudible(targets);
      },
    });
  }
  if(!editor.isActive()) return;
  const p=editor.current();
  const sourceMap=p.sourceMaps[sourceId];
  const routes=sourceMap?.channels||[];
  if (!state) {
    state = {
      clearedRoutes: false,
      manualStep2Edit: false,
      manualTargetAssigned: false,
      syncedExplicitly: false,
      groupsEdited: false,
      step2Open: null,
      showSkippedStep2: false,
      touchedOutputSources: new Set(),
      initialSelfBusIds: new Set(
        routes
          .filter(r => r && r.enabled !== false && Array.isArray(r.busIds))
          .flatMap(r => r.busIds.map(String))
      ),
    };
  }
  const count=p.buses.length;
  const hasOtherRoutedSources=hasProtectedOtherAudioSources(p, sourceId);
  const otherUsedBusIds=new Set();
  for(const [otherKey, otherMap] of Object.entries(p.sourceMaps||{})){
    if(otherKey===sourceId) continue;
    for(const r of otherMap?.channels||[]){
      if(r?.enabled===false) continue;
      for(const bid of r?.busIds||[]) otherUsedBusIds.add(String(bid));
    }
  }
  const countPresetsHtml=PROJECT_BUS_COUNT_PRESETS.map(n=>
    `<button class="audio-count-preset" type="button" data-count="${n}">${n}</button>`
  ).join('');
  const sourceName=source.name||'';
  const inferredGroups=inferSourceGroupsFromMap(sourceMap,{
    sourceName,
    projectStreams:p.exportLayout?.streams,
    otherUsedBusIds,
  });
  const enabledGroups=inferredGroups.filter(g=>g.enabled!==false);
  const hasUnroutedEnabledGroups=enabledGroups.some(g=>
    (g.channels||[]).every(ch=>{
      const r=routes.find(item=>item.sourceStream===ch.sourceStream && item.sourceChannel===ch.sourceChannel);
      return !r || r.enabled===false || !r.busIds?.length;
    })
  );
  const hasCollidingEnabledGroups=hasOtherRoutedSources && enabledGroups.some(g=>
    (g.channels||[]).some(ch=>{
      const r=routes.find(item=>item.sourceStream===ch.sourceStream && item.sourceChannel===ch.sourceChannel);
      return r && r.enabled!==false && (r.busIds||[]).some(bid=>otherUsedBusIds.has(String(bid)));
    })
  );
  const autoSyncOnSave=Boolean((hasUnroutedEnabledGroups || hasCollidingEnabledGroups) && !state.clearedRoutes && !state.manualStep2Edit && !state.manualTargetAssigned);
  const step2Open=state.step2Open!=null ? state.step2Open : (inferredGroups.length===0);
  const hasSkippedGroups=enabledGroups.length<inferredGroups.length;
  const enabledChCount=enabledGroups.reduce((sum,g)=>sum+layoutWidth(g.layout),0);
  const appendBtnText=hasSkippedGroups
    ? `追加已勾選至專案後方（${enabledGroups.length} 組 / ${enabledChCount} 軌）`
    : '追加至專案後方';
  const syncBtnText=hasOtherRoutedSources
    ? (hasSkippedGroups
      ? `更新本素材專案軌（${enabledGroups.length} 組 / ${enabledChCount} 軌）`
      : '更新本素材專案軌（保留其他音檔）')
    : (hasSkippedGroups
      ? `套用已勾選至專案（${enabledGroups.length} 組 / ${enabledChCount} 軌）`
      : '套用至專案音軌（同步建立並配線）');
  const advancedControlsHtml=`<div class="audio-bus-count"><label>專案音訊軌數
      <input id="audioBusCount" type="number" min="0" max="${MAX_AUDIO_BUSES}" required value="${count}">
    </label><button id="audioBusCountApply" type="button">套用</button>
      ${countPresetsHtml}
    </div>
    <div class="audio-route-actions">
      <button id="audioRouteAuto" type="button">自動順序對應</button>
      <button id="audioRouteClear" type="button">清除這個來源的配線</button>
      <button type="button" id="audioAppendSourceGroupsToProject" class="mini"${enabledGroups.length?'':' disabled'}>${escapeHTML(appendBtnText)}</button>
      <button type="button" id="audioSyncSourceGroupsToProject" class="mini"${enabledGroups.length?'':' disabled'}>${escapeHTML(syncBtnText)}</button>
      <button id="audioRouteOutput" type="button" class="mini">主專案音軌設定…</button>
    </div>`;
  const modalSession=openRoutingModal(editor,'本檔案音訊配置與配線',
    `<div class="audio-route-dialog">
      <div class="audio-route-source"><b>${escapeHTML(sourceName||'未命名音訊來源')}</b><span>勾選本檔案要啟用的編組與發音語言，直接按「儲存配線」即自動完成配置；只影響這支檔案，不動其他獨立音檔。</span></div>
      ${sourceGroupConfigHtml(sourceMap, routes, p.buses, p.exportLayout?.streams, { hasOtherRoutedSources, sourceName, autoSyncOnSave, otherUsedBusIds, manualTargetAssigned: state.manualTargetAssigned })}
      <div class="audio-dialog-error" id="audioRouteError" role="alert" hidden></div>
      ${routeTableHtml(routes,p.buses,sourceMap,sourceName,{autoSyncOnSave,step2Open,showSkippedStep2:state.showSkippedStep2,advancedControlsHtml})}
    </div>`,
    [{label:'儲存配線',primary:true,enterDefault:true,act:()=>{
      syncRouteDraftFromDialog(editor,sourceId);
      const countInput=document.getElementById('audioBusCount');
      const countManuallyEdited=Boolean(countInput && countInput.dataset.userEdited==='1');
      if(!state.clearedRoutes && !state.manualStep2Edit && !state.manualTargetAssigned && (!state.syncedExplicitly || state.groupsEdited) && (!countManuallyEdited || state.groupsEdited)){
        const curP=editor.current();
        const curMap=curP.sourceMaps?.[sourceId];
        const curRoutes=curMap?.channels||[];
        const curOtherUsedBusIds=new Set();
        for(const [otherKey, otherMap] of Object.entries(curP.sourceMaps||{})){
          if(otherKey===sourceId) continue;
          for(const r of otherMap?.channels||[]){
            if(r?.enabled===false) continue;
            for(const bid of r?.busIds||[]) curOtherUsedBusIds.add(String(bid));
          }
        }
        const curGroups=inferSourceGroupsFromMap(curMap,{
          sourceName,
          projectStreams:curP.exportLayout?.streams,
          otherUsedBusIds:curOtherUsedBusIds,
        });
        const curEnabled=curGroups.filter(g=>g.enabled!==false);
        const otherProtected=hasProtectedOtherAudioSources(curP, sourceId);
        const needAutoSync=curEnabled.some(g=>
          (g.channels||[]).every(ch=>{
            const r=curRoutes.find(item=>item.sourceStream===ch.sourceStream && item.sourceChannel===ch.sourceChannel);
            return !r || r.enabled===false || !r.busIds?.length;
          })
          || (otherProtected && (g.channels||[]).some(ch=>{
            const r=curRoutes.find(item=>item.sourceStream===ch.sourceStream && item.sourceChannel===ch.sourceChannel);
            return r && r.enabled!==false && (r.busIds||[]).some(bid=>curOtherUsedBusIds.has(String(bid)));
          }))
        );
        if(needAutoSync || state.groupsEdited){
          const selfRouted=curRoutes.some(r=>r.enabled!==false && Array.isArray(r.busIds) && r.busIds.length>0)
            || (state.initialSelfBusIds?.size > 0);
          if(otherProtected || selfRouted || curEnabled.length>0){
            const syncMode=(otherProtected || selfRouted) ? 'source-scoped' : 'replace';
            const res=editor.syncSourceGroupsToProject(sourceId,{
              mode:syncMode,
              sourceName,
              allowEmpty:true,
              ownedBusIds:[...(state.initialSelfBusIds||[])],
            });
            if(res && !res.ok){
              showAudioDialogError(res.error);
              showToast(res.error,'error');
              return;
            }
            if(countInput) countInput.value=String(editor.current().buses.length);
          }
        }
      }
      return saveRouting(editor,modalSession,countInput,null,{
        unmuteSources: () => {
          const targets = [...(state.touchedOutputSources || [])];
          if (!state.clearedRoutes) targets.push(sourceId);
          return targets;
        },
      });
    }},{label:'取消',act:()=>closeModal()}],{width:'960px',rerender:()=>openForRoutingSource(source,editor,state)});
  setTimeout(()=>{
    if(!modalSession.isCurrent()||!editor.isActive()) return;
    const rerender=()=>openForRoutingSource(source,editor,state);
    const sync=()=>syncRouteDraftFromDialog(editor,sourceId);
    const step2Details=document.getElementById('audioRouteStep2Details');
    step2Details?.addEventListener('toggle',()=>{ state.step2Open=step2Details.open; });
    document.getElementById('audioStep2ShowSkipped')?.addEventListener('change',e=>{
      state.showSkippedStep2=Boolean(e.target.checked);
      rerender();
    });
    const currentInferredGroups=()=>{
      const curP=editor.current();
      const curMap=curP.sourceMaps?.[sourceId];
      const curOther=new Set();
      for(const [otherKey, otherMap] of Object.entries(curP.sourceMaps||{})){
        if(otherKey===sourceId) continue;
        for(const r of otherMap?.channels||[]){
          if(r?.enabled===false) continue;
          for(const bid of r?.busIds||[]) curOther.add(String(bid));
        }
      }
      return inferSourceGroupsFromMap(curMap,{
        sourceName,
        projectStreams:curP.exportLayout?.streams,
        otherUsedBusIds:curOther,
      });
    };
    const commitSourceGroupsFromDom=({ rebuild = false } = {})=>{
      const cur=editor.current();
      const curMap=cur.sourceMaps?.[sourceId];
      const curRoutes=curMap?.channels||[];
      const existing=currentInferredGroups();
      const nextGroups=readSourceGroupsFromDialog(curRoutes,existing);
      editor.setSourceGroups(sourceId,nextGroups);
      if(rebuild) rerender();
      return nextGroups;
    };
    const countInput=document.getElementById('audioBusCount');
    countInput?.addEventListener('input',()=>{ countInput.dataset.userEdited='1'; });
    countInput?.addEventListener('change',()=>{ countInput.dataset.userEdited='1'; });
    const applyCount=async value=>{
      sync();
      if(await setEditorBusCount(editor,value,modalSession)) rerender();
      else if(countInput&&modalSession.isCurrent()&&editor.isActive()) countInput.value=editor.current().buses.length;
    };
    const countApplyBtn=document.getElementById('audioBusCountApply');
    countApplyBtn?.addEventListener('click',()=>{
      if(countInput.reportValidity()) void applyCount(countInput.valueAsNumber);
    });
    countInput?.addEventListener('keydown',e=>{
      if(e.key==='Enter' && !e.isComposing && e.keyCode!==229){
        e.preventDefault();
        e.stopPropagation();
        countApplyBtn?.click();
      }
    });
    document.querySelectorAll('.audio-count-preset').forEach(button=>button.addEventListener('click',()=>applyCount(button.dataset.count)));

    // 步驟 1：素材編組快速範本
    document.querySelectorAll('.audio-sg-preset-btn').forEach(btn=>{
      btn.addEventListener('click',()=>{
        const preset=SOURCE_GROUP_PRESETS.find(item=>item.id===btn.dataset.sgPreset);
        const curRoutes=editor.current().sourceMaps?.[sourceId]?.channels||[];
        if(!preset||!curRoutes.length) return;
        state.groupsEdited=true;
        const groups=buildSourceGroupsFromPreset(preset,curRoutes);
        editor.setSourceGroups(sourceId,groups);
        rerender();
      });
    });

    // 步驟 1：批次勾選（僅勾選 FM／全選／全不選）與批次語言
    const applyBatchEnable=predicate=>{
      state.clearedRoutes=false;
      state.groupsEdited=true;
      const curGroups=commitSourceGroupsFromDom({rebuild:false});
      if(!curGroups.length) return;
      const clearCoords=[];
      const next=curGroups.map(g=>{
        const keep=!!predicate(g);
        if(!keep) clearCoords.push(...(g.channels||[]));
        const copy={...g};
        if(keep) delete copy.enabled;
        else copy.enabled=false;
        return copy;
      });
      editor.setSourceGroups(sourceId,next);
      if(clearCoords.length) editor.assignGroupRoute(sourceId,clearCoords,[]);
      rerender();
    };
    document.getElementById('audioSgSelectFmOnly')?.addEventListener('click',()=>
      applyBatchEnable(g=>String(g.role||'').endsWith('FM'))
    );
    document.getElementById('audioSgSelectAll')?.addEventListener('click',()=>applyBatchEnable(()=>true));
    document.getElementById('audioSgSelectNone')?.addEventListener('click',()=>applyBatchEnable(()=>false));
    document.getElementById('audioSgBatchLang')?.addEventListener('change',e=>{
      const nextLang=normalizeAudioLanguage(e.target.value||'');
      e.target.value='';
      if(!nextLang) return;
      state.groupsEdited=true;
      const curGroups=commitSourceGroupsFromDom({rebuild:false});
      if(!curGroups.length) return;
      const next=curGroups.map(g=>{
        if(String(g.role||'').endsWith('ME') || g.language==='zxx') return g;
        const nextName=isDefaultStyleGroupName(g.name,g)
          ? defaultAudioGroupName({role:g.role,layout:g.layout,language:nextLang})
          : g.name;
        return {...g,language:nextLang,name:nextName};
      });
      editor.setSourceGroups(sourceId,next);
      rerender();
    });

    // 新增素材群組（自動從下一個未分配聲道起始）
    document.getElementById('audioSourceGroupAdd')?.addEventListener('click',()=>{
      const cur=editor.current();
      const curMap=cur.sourceMaps?.[sourceId];
      const curRoutes=curMap?.channels||[];
      if(!curRoutes.length) return;
      state.groupsEdited=true;
      const existing=inferSourceGroupsFromMap(curMap,{sourceName});
      const usedIdx=new Set(existing.flatMap(g=>(g.channels||[]).map(ch=>routeIndexForCoord(curRoutes,ch))).filter(i=>i>=0));
      let startIdx=0;
      while(startIdx<curRoutes.length&&usedIdx.has(startIdx)) startIdx++;
      if(startIdx>=curRoutes.length) startIdx=0;
      const remaining=curRoutes.length-startIdx;
      const role=remaining>=6&&!existing.length?'5.1FM':remaining>=2?'2.0FM':'mono';
      const layout=defaultLayoutForRole(role);
      const width=layoutWidth(layout);
      const slice=curRoutes.slice(startIdx,startIdx+width).map(r=>({sourceStream:r.sourceStream,sourceChannel:r.sourceChannel}));
      const next=[...existing,{
        id:`sg-${Date.now()}-${existing.length+1}`,
        role,
        layout,
        name:defaultAudioGroupName({role,layout}),
        channels:slice,
      }];
      editor.setSourceGroups(sourceId,next);
      rerender();
    });

    // 編輯素材群組欄位（含「配置」核取方塊：取消勾選時自動解除該組配線，保留分組定義）
    document.querySelectorAll('.audio-sg-enable').forEach(chk=>{
      chk.addEventListener('change',()=>{
        if(chk.checked) state.clearedRoutes=false;
        state.groupsEdited=true;
        const tr=chk.closest('tr');
        const idx=Number(tr?.dataset.sgIndex);
        const nextGroups=commitSourceGroupsFromDom({rebuild:false});
        const grp=nextGroups[idx];
        if(grp && !chk.checked){
          editor.assignGroupRoute(sourceId,grp.channels,[]);
        }
        rerender();
      });
    });
    const openChannelOrderModalForRow = (groupIdx) => {
      if (!modalSession.isCurrent() || !editor.isActive()) return;
      commitSourceGroupsFromDom({ rebuild: false });
      const curP = editor.current();
      const curMap = curP.sourceMaps?.[sourceId];
      const curRoutes = curMap?.channels || [];
      const curGroups = currentInferredGroups();
      const grp = curGroups[groupIdx];
      if (!grp || !curRoutes.length) return;
      const width = layoutWidth(grp.layout);
      if (width < 2 || curRoutes.length < width) return;

      closeChannelOrderDialog();
      emit('contextmenu:dismiss');

      const curOtherBusIds = new Set();
      for (const [otherKey, otherMap] of Object.entries(curP.sourceMaps || {})) {
        if (otherKey === sourceId) continue;
        for (const r of otherMap?.channels || []) {
          if (r?.enabled === false) continue;
          for (const bid of r?.busIds || []) curOtherBusIds.add(String(bid));
        }
      }

      const usedByOtherGroups = new Map();
      curGroups.forEach((other, otherIdx) => {
        if (otherIdx === groupIdx || other.enabled === false) return;
        const otherTitle = other.name || defaultAudioGroupName(other);
        for (const ch of (other.channels || [])) {
          const rIdx = routeIndexForCoord(curRoutes, ch);
          if (rIdx < 0) continue;
          if (!usedByOtherGroups.has(rIdx)) usedByOtherGroups.set(rIdx, []);
          usedByOtherGroups.get(rIdx).push(otherTitle);
        }
      });

      const initialIndices = [];
      const seenInit = new Set();
      for (const ch of (grp.channels || [])) {
        const rIdx = routeIndexForCoord(curRoutes, ch);
        if (rIdx >= 0 && !seenInit.has(rIdx)) {
          seenInit.add(rIdx);
          initialIndices.push(rIdx);
        }
      }
      for (let i = 0; initialIndices.length < width && i < curRoutes.length; i++) {
        if (!seenInit.has(i)) {
          seenInit.add(i);
          initialIndices.push(i);
        }
      }

      let slotIndices = initialIndices.slice(0, width);
      let inputValid = true;
      let lastError = '';

      const fullSpeakers = uiChannelLabels(grp.layout, grp.channelOrder, { short: false });
      const shortSpeakers = uiChannelLabels(grp.layout, grp.channelOrder, { short: true });
      const presets = channelOrderPresetsForLayout(grp.layout, grp.channelOrder);
      const maxBase = Math.max(0, curRoutes.length - width);
      let currentBase = Math.min(maxBase, Math.max(0, Math.min(...slotIndices)));

      const groupTitle = grp.name || defaultAudioGroupName(grp);
      const baseOptsHtml = Array.from({ length: maxBase + 1 }, (_, i) =>
        `<option value="${i}"${i === currentBase ? ' selected' : ''}>Ch ${i + 1}</option>`
      ).join('');
      const presetsHtml = presets.length
        ? `<div class="audio-ch-order-presets-box">
            <div class="audio-ch-order-presets-head">
              <span class="dlg-label">常見母帶排列一鍵套用</span>
              ${maxBase > 0
                ? `<label class="audio-ch-order-base-lbl">起始聲道
                    <select id="audioChOrderBase" aria-label="常見排列起始聲道">${baseOptsHtml}</select>
                  </label>`
                : ''}
            </div>
            <div class="audio-ch-order-presets-row">
              ${presets.map(pr => `<button type="button" class="mini audio-ch-preset-btn" data-preset-id="${escapeHTML(pr.id)}" title="${escapeHTML(pr.hint || pr.label)}">${escapeHTML(pr.label)}</button>`).join('')}
            </div>
          </div>`
        : '';

      const slotRowsHtml = Array.from({ length: width }, (_, slotIdx) => {
        const spFull = fullSpeakers[slotIdx] || shortSpeakers[slotIdx] || `聲道 ${slotIdx + 1}`;
        const spShort = shortSpeakers[slotIdx] || `Ch${slotIdx + 1}`;
        const chOpts = curRoutes.map((route, rIdx) => {
          const otherUsers = usedByOtherGroups.get(rIdx);
          const suffix = otherUsers?.length ? `（${otherUsers.join('、')}）` : '';
          return `<option value="${rIdx}"${rIdx === slotIndices[slotIdx] ? ' selected' : ''}>#${rIdx + 1} · ${escapeHTML(displaySource(route) + suffix)}</option>`;
        }).join('');
        return `<div class="audio-ch-slot-row" data-slot-row="${slotIdx}">
          <span class="audio-ch-slot-num">${slotIdx + 1}</span>
          <span class="audio-ch-slot-speaker">${escapeHTML(spFull)}</span>
          <span class="audio-ch-slot-arrow" aria-hidden="true">←</span>
          <select class="audio-ch-slot-select" data-slot="${slotIdx}" aria-label="${escapeHTML(spFull)} 對應素材聲道">${chOpts}</select>
          <div class="audio-ch-slot-move">
            <button type="button" class="mini audio-ch-slot-up" data-slot="${slotIdx}" aria-label="將 ${escapeHTML(spShort)} 的素材聲道上移對調" title="與上一列對調素材聲道"${slotIdx === 0 ? ' disabled' : ''}>↑</button>
            <button type="button" class="mini audio-ch-slot-down" data-slot="${slotIdx}" aria-label="將 ${escapeHTML(spShort)} 的素材聲道下移對調" title="與下一列對調素材聲道"${slotIdx === width - 1 ? ' disabled' : ''}>↓</button>
          </div>
        </div>`;
      }).join('');

      const dialog = document.createElement('dialog');
      dialog.className = 'modal audio-ch-order-dialog';
      dialog.setAttribute('data-top-dialog', '');
      dialog.setAttribute('closedby', 'any');
      dialog.setAttribute('aria-labelledby', 'audioChOrderTitle');
      dialog.innerHTML = `<div class="mhead">
          <h2 id="audioChOrderTitle">設定聲道順序 · ${escapeHTML(groupTitle)}</h2>
          <button type="button" class="icon-btn audio-ch-order-close" aria-label="關閉">✕</button>
        </div>
        <div class="mbody">
          <div class="audio-ch-order-stack">
            <div class="audio-ch-order-meta">
              <b class="audio-ch-order-src">${escapeHTML(sourceName || '音訊素材')}</b>
              <span class="audio-ch-order-target">目標喇叭順序（${width} 軌）：<b>${escapeHTML(shortSpeakers.join(' · '))}</b></span>
            </div>
            <div class="audio-ch-order-seq-box">
              <label class="dlg-label" for="audioChOrderInput">快速輸入素材聲道序號（依 ${escapeHTML(shortSpeakers.join(', '))} 順序，空白或逗號分隔）</label>
              <input type="text" id="audioChOrderInput" class="audio-ch-order-input" value="${escapeHTML(slotIndices.map(i => i + 1).join(' '))}" placeholder="例：1 2 5 6 3 4 或 7 8 10 9 11 12" autocomplete="off" spellcheck="false" autofocus>
              <div id="audioChOrderStatus" class="audio-ch-order-status" role="status" aria-live="polite"></div>
            </div>
            ${presetsHtml}
            <div class="audio-ch-slots-box">
              <div class="dlg-label">逐聲道對應（選取本組其他喇叭已用的聲道會自動互調）</div>
              <div class="audio-ch-slot-list">${slotRowsHtml}</div>
            </div>
          </div>
        </div>
        <div class="mfoot">
          <button type="button" data-ch-cancel>取消</button>
          <button type="button" class="primary" data-ch-apply data-enter-default="true">套用順序</button>
        </div>`;
      document.body.appendChild(dialog);

      const seqInput = dialog.querySelector('#audioChOrderInput');
      const statusEl = dialog.querySelector('#audioChOrderStatus');
      const baseSelect = dialog.querySelector('#audioChOrderBase');
      const applyBtn = dialog.querySelector('[data-ch-apply]');
      const slotSelects = [...dialog.querySelectorAll('.audio-ch-slot-select')];
      const presetBtns = [...dialog.querySelectorAll('.audio-ch-preset-btn')];

      const matchingPresetAtBase = (base) =>
        presets.find(pr => pr.offsets.length === width && pr.offsets.every((off, i) => slotIndices[i] === base + off)) || null;

      const refreshOrderDialogUi = ({ syncText = true } = {}) => {
        slotSelects.forEach((sel, idx) => {
          sel.value = String(slotIndices[idx]);
        });
        presetBtns.forEach(btn => {
          const pr = presets.find(item => item.id === btn.dataset.presetId);
          if (!pr) return;
          const baseTitle = pr.label.split(' (')[0];
          const seqPreview = pr.offsets.map(off => currentBase + off + 1).join(' ');
          btn.textContent = `${baseTitle} (${seqPreview})`;
          const active = inputValid && pr.offsets.every((off, i) => slotIndices[i] === currentBase + off);
          btn.classList.toggle('is-active', active);
        });
        if (syncText && seqInput) {
          seqInput.value = slotIndices.map(i => i + 1).join(' ');
        }
        if (applyBtn) applyBtn.disabled = !inputValid;
        if (!statusEl) return;
        if (!inputValid) {
          statusEl.className = 'audio-ch-order-status is-err';
          statusEl.textContent = lastError || '聲道順序設定有誤';
          return;
        }
        const rangeLabel = formatSourceChannelRangeLabel(slotIndices.map(i => i + 1));
        const pairSummary = shortSpeakers.map((sp, i) => `${sp}←#${slotIndices[i] + 1}`).join(' · ');
        const overlapNotes = slotIndices
          .filter(rIdx => usedByOtherGroups.has(rIdx))
          .map(rIdx => `#${rIdx + 1}`);
        if (overlapNotes.length) {
          statusEl.className = 'audio-ch-order-status is-warn';
          statusEl.textContent = `${rangeLabel}（${pairSummary}） · 提示：${overlapNotes.join(', ')} 目前亦被其他啟用群組選用`;
        } else {
          statusEl.className = 'audio-ch-order-status is-ok';
          statusEl.textContent = `${rangeLabel} · ${pairSummary}`;
        }
      };

      let closed = false;
      const teardown = ({ willRerender = false } = {}) => {
        if (closed) return;
        closed = true;
        if (activeChannelOrderDialog === teardown) activeChannelOrderDialog = null;
        const shouldFlushParent = !willRerender && pendingRoutingModalRerender;
        pendingRoutingModalRerender = false;
        if (typeof dialog.close === 'function' && dialog.open) dialog.close();
        else dialog.removeAttribute('open');
        dialog.remove();
        emit('mpv:sync');
        if (shouldFlushParent && modalSession.isCurrent() && editor.isActive()) {
          rerender();
        }
      };
      activeChannelOrderDialog = teardown;

      const applyOrder = () => {
        if (!inputValid || slotIndices.length !== width) return;
        if (!modalSession.isCurrent() || !editor.isActive()) {
          teardown();
          return;
        }
        const freshP = editor.current();
        const freshMap = freshP.sourceMaps?.[sourceId];
        const freshRoutes = freshMap?.channels || [];
        const freshGroups = currentInferredGroups();
        const targetGrp = freshGroups[groupIdx];
        if (!targetGrp || slotIndices.some(i => i < 0 || i >= freshRoutes.length)) {
          teardown();
          return;
        }
        const nextChannels = slotIndices.map(i => ({
          sourceStream: freshRoutes[i].sourceStream,
          sourceChannel: freshRoutes[i].sourceChannel,
        }));

        const busById = new Map(freshP.buses.map(b => [String(b.id), b]));
        const prevMappedBusIds = (targetGrp.channels || []).map(ch => {
          const r = freshRoutes.find(item => item.sourceStream === ch.sourceStream && item.sourceChannel === ch.sourceChannel);
          return r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.length === 1 ? String(r.busIds[0]) : '';
        }).filter(Boolean);
        const canRewireInPlace = !state.manualStep2Edit
          && targetGrp.enabled !== false
          && prevMappedBusIds.length === width
          && new Set(prevMappedBusIds).size === width
          && prevMappedBusIds.every(bid => !curOtherBusIds.has(bid) && !busById.get(bid)?.locked)
          && slotIndices.every(rIdx => !usedByOtherGroups.has(rIdx));

        freshGroups[groupIdx] = {
          ...targetGrp,
          channels: nextChannels,
        };
        editor.setSourceGroups(sourceId, freshGroups);

        if (canRewireInPlace) {
          const nextCoordKeys = new Set(nextChannels.map(ch => `${ch.sourceStream}:${ch.sourceChannel}`));
          const droppedOld = (targetGrp.channels || []).filter(ch => !nextCoordKeys.has(`${ch.sourceStream}:${ch.sourceChannel}`));
          if (droppedOld.length) editor.assignGroupRoute(sourceId, droppedOld, []);
          editor.assignGroupRoute(sourceId, nextChannels, prevMappedBusIds);
        } else {
          state.manualStep2Edit = false;
          state.manualTargetAssigned = false;
        }
        state.groupsEdited = true;
        state.clearedRoutes = false;
        teardown({ willRerender: true });
        rerender();
      };

      seqInput?.addEventListener('input', () => {
        const parsed = parseChannelSequenceInput(seqInput.value, {
          expectedCount: width,
          maxChannel: curRoutes.length,
        });
        if (parsed.ok) {
          slotIndices = parsed.indices;
          inputValid = true;
          lastError = '';
          const minIdx = Math.min(...slotIndices);
          if (minIdx <= maxBase) {
            currentBase = minIdx;
            if (baseSelect) baseSelect.value = String(currentBase);
          }
          refreshOrderDialogUi({ syncText: false });
        } else {
          inputValid = false;
          lastError = parsed.error;
          refreshOrderDialogUi({ syncText: false });
        }
      });

      baseSelect?.addEventListener('change', () => {
        const prevPreset = inputValid ? matchingPresetAtBase(currentBase) : null;
        currentBase = Math.max(0, Math.min(maxBase, Number(baseSelect.value) || 0));
        if (prevPreset) {
          slotIndices = prevPreset.offsets.map(off => currentBase + off);
          inputValid = true;
          lastError = '';
        }
        refreshOrderDialogUi({ syncText: Boolean(prevPreset) });
      });

      presetBtns.forEach(btn => {
        btn.addEventListener('click', () => {
          const pr = presets.find(item => item.id === btn.dataset.presetId);
          if (!pr) return;
          slotIndices = pr.offsets.map(off => currentBase + off);
          inputValid = true;
          lastError = '';
          refreshOrderDialogUi({ syncText: true });
        });
      });

      slotSelects.forEach(sel => {
        sel.addEventListener('change', () => {
          const slot = Number(sel.dataset.slot);
          const chosen = Number(sel.value);
          if (!Number.isInteger(slot) || !Number.isInteger(chosen)) return;
          const prevVal = slotIndices[slot];
          const dupSlot = slotIndices.findIndex((v, idx) => idx !== slot && v === chosen);
          if (dupSlot >= 0) slotIndices[dupSlot] = prevVal;
          slotIndices[slot] = chosen;
          inputValid = true;
          lastError = '';
          refreshOrderDialogUi({ syncText: true });
        });
      });

      dialog.querySelectorAll('.audio-ch-slot-up, .audio-ch-slot-down').forEach(btn => {
        btn.addEventListener('click', () => {
          const slot = Number(btn.dataset.slot);
          const delta = btn.classList.contains('audio-ch-slot-up') ? -1 : 1;
          const other = slot + delta;
          if (slot < 0 || other < 0 || slot >= width || other >= width) return;
          const tmp = slotIndices[slot];
          slotIndices[slot] = slotIndices[other];
          slotIndices[other] = tmp;
          inputValid = true;
          lastError = '';
          refreshOrderDialogUi({ syncText: true });
        });
      });

      dialog.querySelector('.audio-ch-order-close')?.addEventListener('click', teardown);
      dialog.querySelector('[data-ch-cancel]')?.addEventListener('click', teardown);
      applyBtn?.addEventListener('click', applyOrder);
      dialog.addEventListener('cancel', e => { e.preventDefault(); teardown(); });
      dialog.addEventListener('close', teardown);

      if (!('closedBy' in HTMLDialogElement.prototype)) {
        const isOutside = (ev) => {
          const r = dialog.getBoundingClientRect();
          if (!r.width || !r.height) return false;
          return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
        };
        let pressedOutside = false;
        dialog.addEventListener('pointerdown', ev => { pressedOutside = ev.target === dialog && isOutside(ev); });
        dialog.addEventListener('pointerup', ev => { if (pressedOutside && ev.target === dialog && isOutside(ev)) teardown(); });
      }

      refreshOrderDialogUi({ syncText: false });
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      emit('mpv:sync');
      setTimeout(() => {
        if (!closed && seqInput?.isConnected) {
          seqInput.focus();
          seqInput.select();
        }
      }, 0);
    };

    document.querySelectorAll('.audio-sg-order-btn').forEach(btn=>{
      btn.addEventListener('click',()=>{
        const tr=btn.closest('tr');
        const idx=Number(tr?.dataset.sgIndex);
        if(Number.isInteger(idx) && idx>=0) openChannelOrderModalForRow(idx);
      });
    });
    document.querySelectorAll('.audio-sg-start').forEach(sel=>{
      sel.addEventListener('change',()=>{
        const tr=sel.closest('tr');
        const idx=Number(tr?.dataset.sgIndex);
        if(sel.value==='__custom_order__'){
          sel.value=sel.dataset.prevValue||'0';
          if(Number.isInteger(idx) && idx>=0) openChannelOrderModalForRow(idx);
          return;
        }
        state.groupsEdited=true;
        commitSourceGroupsFromDom({rebuild:true});
      });
    });
    document.querySelectorAll('.audio-sg-layout,.audio-sg-chorder').forEach(sel=>{
      sel.addEventListener('change',()=>{ state.groupsEdited=true; commitSourceGroupsFromDom({rebuild:true}); });
    });
    document.querySelectorAll('.audio-sg-role').forEach(sel=>{
      sel.addEventListener('change',()=>{
        state.groupsEdited=true;
        const tr=sel.closest('tr');
        const prev=currentInferredGroups()[Number(tr?.dataset.sgIndex)];
        const nextRole=sel.value;
        const langSel=tr?.querySelector('.audio-sg-lang');
        const langCustom=tr?.querySelector('.audio-sg-lang-custom');
        const nameInput=tr?.querySelector('.audio-sg-name');
        const effectiveLang=readRowAudioLang(langSel, langCustom, '') || (nextRole.endsWith('ME') ? 'zxx' : '');
        const nextLayout=defaultLayoutForRole(nextRole, prev?.layout);
        if(nameInput && prev){
          if(isDefaultStyleGroupName(nameInput.value, prev)){
            nameInput.value=defaultAudioGroupName({role:nextRole, layout:nextLayout, language:effectiveLang});
          }
        }
        commitSourceGroupsFromDom({rebuild:true});
      });
    });
    document.querySelectorAll('.audio-sg-lang').forEach(sel=>{
      sel.addEventListener('change',()=>{
        state.groupsEdited=true;
        const tr=sel.closest('tr');
        const customInput=tr?.querySelector('.audio-sg-lang-custom');
        const isCustom=sel.value==='__custom__';
        if(customInput){
          customInput.hidden=!isCustom;
          if(isCustom){
            customInput.focus();
            customInput.select();
            return;
          }
          customInput.value='';
        }
        const prev=currentInferredGroups()[Number(tr?.dataset.sgIndex)];
        const roleSel=tr?.querySelector('.audio-sg-role');
        const layoutSel=tr?.querySelector('.audio-sg-layout');
        const nameInput=tr?.querySelector('.audio-sg-name');
        if(nameInput && prev){
          const role=roleSel?.value||prev.role;
          const layout=layoutSel?.value||defaultLayoutForRole(role, prev.layout);
          if(isDefaultStyleGroupName(nameInput.value, prev)){
            nameInput.value=defaultAudioGroupName({role, layout, language:sel.value});
          }
        }
        commitSourceGroupsFromDom({rebuild:true});
      });
    });
    document.querySelectorAll('.audio-sg-lang-custom').forEach(input=>{
      input.addEventListener('input',()=>{
        state.groupsEdited=true;
        const tr=input.closest('tr');
        const prev=currentInferredGroups()[Number(tr?.dataset.sgIndex)];
        const roleSel=tr?.querySelector('.audio-sg-role');
        const layoutSel=tr?.querySelector('.audio-sg-layout');
        const nameInput=tr?.querySelector('.audio-sg-name');
        const nextLang=normalizeAudioLanguage(input.value||'');
        if(nameInput && prev){
          const role=roleSel?.value||prev.role;
          const layout=layoutSel?.value||defaultLayoutForRole(role, prev.layout);
          if(isDefaultStyleGroupName(nameInput.value, prev)){
            nameInput.value=defaultAudioGroupName({role, layout, language:nextLang});
          }
        }
        commitSourceGroupsFromDom({rebuild:false});
      });
    });
    document.querySelectorAll('.audio-sg-name').forEach(input=>{
      input.addEventListener('input',()=>{ state.groupsEdited=true; commitSourceGroupsFromDom({rebuild:false}); });
    });
    document.querySelectorAll('.audio-sg-remove').forEach(btn=>{
      btn.addEventListener('click',()=>{
        state.groupsEdited=true;
        const tr=btn.closest('tr');
        const idx=Number(tr?.dataset.sgIndex);
        const existing=currentInferredGroups();
        existing.splice(idx,1);
        editor.setSourceGroups(sourceId,existing);
        rerender();
      });
    });

    // 單一素材群組指派至專案音軌／或新增為專案新群組
    document.querySelectorAll('.audio-sg-project-target').forEach(select=>{
      select.addEventListener('change',()=>{
        const val=select.value;
        if(!val) return;
        const tr=select.closest('tr');
        const idx=Number(tr?.dataset.sgIndex);
        const nextGroups=commitSourceGroupsFromDom({rebuild:false});
        const grp=nextGroups[idx];
        if(!grp) return;
        if(val==='append-single'){
          const res=editor.syncSourceGroupsToProject(sourceId,{mode:'append',groupIndex:idx,sourceName});
          if(res && !res.ok) showToast(res.error,'error');
          else showToast(`已於專案新增群組「${grp.name}」並完成配線`);
          rerender();
          return;
        }
        if(val==='clear'){
          state.groupsEdited=true;
          nextGroups[idx]={...grp,enabled:false};
          editor.setSourceGroups(sourceId,nextGroups);
          editor.assignGroupRoute(sourceId,grp.channels,[]);
          rerender();
          return;
        }
        if(val.startsWith('slot:')){
          const startBusIndex=parseInt(val.slice(5),10);
          const res=editor.assignSourceGroupToBusSlot(sourceId,idx,startBusIndex,{sourceName});
          if(res && !res.ok){ showToast(res.error,'error'); rerender(); return; }
          state.groupsEdited=false;
          state.syncedExplicitly=true;
          state.manualTargetAssigned=Boolean(res?.touchedOther);
          const updatedRoutes=editor.current().sourceMaps?.[sourceId]?.channels||[];
          state.initialSelfBusIds=new Set(
            updatedRoutes.filter(r=>r&&r.enabled!==false&&Array.isArray(r.busIds)).flatMap(r=>r.busIds.map(String))
          );
          const w=layoutWidth(grp.layout);
          const rangeText=w===1?`A${startBusIndex+1}`:`A${startBusIndex+1}–A${startBusIndex+w}`;
          showToast(res?.shiftedCount
            ? `已將「${grp.name}」配至 ${rangeText}，並自動順移本檔重疊編組`
            : `已將「${grp.name}」配至 ${rangeText}`);
          rerender();
          return;
        }
        const targets=val.replace(/^buses:/,'').split(',').filter(Boolean);
        const curBuses=editor.current().buses||[];
        const targetIndices=targets.map(id=>curBuses.findIndex(b=>String(b.id)===String(id)));
        const isContiguous=targets.length>0 && targetIndices[0]>=0 && targetIndices.every((bIdx,i)=>bIdx===targetIndices[0]+i);
        if(isContiguous){
          const res=editor.assignSourceGroupToBusSlot(sourceId,idx,targetIndices[0],{sourceName});
          if(res && !res.ok){ showToast(res.error,'error'); rerender(); return; }
          state.groupsEdited=false;
          state.syncedExplicitly=true;
          state.manualTargetAssigned=Boolean(res?.touchedOther);
          const updatedRoutes=editor.current().sourceMaps?.[sourceId]?.channels||[];
          state.initialSelfBusIds=new Set(
            updatedRoutes.filter(r=>r&&r.enabled!==false&&Array.isArray(r.busIds)).flatMap(r=>r.busIds.map(String))
          );
          rerender();
          return;
        }
        state.manualTargetAssigned=true;
        if(grp.enabled===false){
          const copy={...grp};
          delete copy.enabled;
          nextGroups[idx]=copy;
          editor.setSourceGroups(sourceId,nextGroups);
        }
        editor.assignGroupRoute(sourceId,grp.channels,targets);
        rerender();
      });
    });

    // 一鍵套用已勾選素材編組至專案音軌（若專案已有其他音檔則自動保護其他音檔，僅更新本素材）
    document.getElementById('audioSyncSourceGroupsToProject')?.addEventListener('click',()=>{
      commitSourceGroupsFromDom({rebuild:false});
      const curP=editor.current();
      const otherProtected=hasProtectedOtherAudioSources(curP, sourceId);
      const res=editor.syncSourceGroupsToProject(sourceId,{
        mode:otherProtected?'source-scoped':'replace',
        sourceName,
        ownedBusIds:[...(state.initialSelfBusIds||[])],
      });
      if(res && !res.ok){ showToast(res.error,'error'); return; }
      state.groupsEdited=false;
      state.manualTargetAssigned=false;
      state.syncedExplicitly=true;
      const updatedRoutes=editor.current().sourceMaps?.[sourceId]?.channels||[];
      state.initialSelfBusIds=new Set(
        updatedRoutes.filter(r=>r&&r.enabled!==false&&Array.isArray(r.busIds)).flatMap(r=>r.busIds.map(String))
      );
      const totalBuses=editor.current().buses.length;
      showToast(otherProtected
        ? `已更新本素材 ${res?.count||0} 組專案音軌（共 ${totalBuses} 軌，其他音檔不受影響）`
        : `已依已勾選編組建立 ${res?.count||0} 組專案音軌（共 ${totalBuses} 軌）並完成配線`);
      rerender();
    });
    document.getElementById('audioAppendSourceGroupsToProject')?.addEventListener('click',()=>{
      commitSourceGroupsFromDom({rebuild:false});
      const curMap=editor.current().sourceMaps?.[sourceId];
      const curGroups=inferSourceGroupsFromMap(curMap,{sourceName});
      const hasDisabledGroups=curGroups.some(g=>g.enabled===false);
      const useScoped=hasDisabledGroups && (state.initialSelfBusIds?.size > 0);
      const res=editor.syncSourceGroupsToProject(sourceId, useScoped
        ? { mode: 'source-scoped', sourceName, allowEmpty: true, ownedBusIds: [...(state.initialSelfBusIds||[])] }
        : { mode: 'append', sourceName });
      if(res && !res.ok){ showToast(res.error,'error'); return; }
      state.groupsEdited=false;
      state.syncedExplicitly=true;
      const updatedRoutes=editor.current().sourceMaps?.[sourceId]?.channels||[];
      state.initialSelfBusIds=new Set(
        updatedRoutes.filter(r=>r&&r.enabled!==false&&Array.isArray(r.busIds)).flatMap(r=>r.busIds.map(String))
      );
      if(res?.alreadyRouted){ showToast('已勾選的素材編組皆已完成專案配線'); rerender(); return; }
      showToast(useScoped
        ? `已同步更新本素材 ${res?.count||0} 組專案音軌（其他音檔不受影響）`
        : `已將 ${res?.count||0} 組已勾選編組追加至專案音軌並完成配線`);
      rerender();
    });

    // 步驟 2：逐聲道 1 對 1 下拉
    document.querySelectorAll('.audio-route-target').forEach(select=>select.addEventListener('change',()=>{
      state.manualStep2Edit=true;
      select.dataset.dirty='1';
      sync();
      const tr=select.closest('tr');
      const drawer=tr?.querySelector('.audio-route-multi-drawer');
      if(drawer){
        drawer.querySelectorAll('.audio-multi-bus-chk').forEach(chk=>{
          chk.checked=chk.value===select.value&&select.value!=='';
          chk.closest('.audio-multi-chip')?.classList.toggle('on',chk.checked);
        });
      }
      const multiBtn=tr?.querySelector('.audio-route-multi-btn');
      if(multiBtn){ multiBtn.classList.remove('on'); multiBtn.textContent='多軌'; }
    }));

    // 步驟 2：逐聲道 1 對多展開與勾選
    document.querySelectorAll('.audio-route-multi-btn').forEach(btn=>{
      btn.addEventListener('click',()=>{
        const drawer=btn.closest('tr')?.querySelector('.audio-route-multi-drawer');
        if(drawer) drawer.hidden=!drawer.hidden;
      });
    });
    document.querySelectorAll('.audio-multi-bus-chk').forEach(chk=>{
      chk.addEventListener('change',()=>{
        state.manualStep2Edit=true;
        const tr=chk.closest('tr');
        const checked=[...tr.querySelectorAll('.audio-multi-bus-chk:checked')].map(el=>el.value);
        tr.querySelectorAll('.audio-multi-bus-chk').forEach(el=>el.closest('.audio-multi-chip')?.classList.toggle('on',el.checked));
        editor.setRoutes(sourceId,[{
          sourceStream:Number(tr.dataset.stream),
          sourceChannel:Number(tr.dataset.channel),
          busIds:checked,
        }]);
        const sel=tr.querySelector('.audio-route-target');
        if(sel){ sel.value=checked[0]||''; sel.dataset.dirty='0'; }
        const btn=tr.querySelector('.audio-route-multi-btn');
        if(btn){ btn.classList.toggle('on',checked.length>1); btn.textContent=checked.length>1?`+${checked.length}`:'多軌'; }
        const st=tr.querySelector('.audio-route-state');
        if(st){
          const curBuses=editor.current().buses;
          st.textContent=checked.length?(checked.length>1?`已複製 (${checked.map(id=>busShortLabel(curBuses,id)).join('+')})`:'已配線'):'未配線';
        }
      });
    });

    document.getElementById('audioRouteAuto')?.addEventListener('click',()=>{
      state.clearedRoutes=false;
      state.manualStep2Edit=true;
      const available=editor.current().buses.filter(bus=>!bus.locked);
      document.querySelectorAll('.audio-route-target').forEach((select,index)=>{ select.value=available[index]?.id||''; select.dataset.dirty='1'; });
      sync();
      rerender();
    });
    document.getElementById('audioRouteClear')?.addEventListener('click',()=>{
      state.clearedRoutes=true;
      document.querySelectorAll('.audio-route-target').forEach(select=>{ select.value=''; select.dataset.dirty='1'; });
      sync();
      rerender();
    });
    document.getElementById('audioRouteOutput')?.addEventListener('click',()=>{
      sync();
      if(state.groupsEdited && !state.clearedRoutes && !state.manualStep2Edit && !state.manualTargetAssigned){
        const curP=editor.current();
        const curRoutes=curP.sourceMaps?.[sourceId]?.channels||[];
        const otherProtected=hasProtectedOtherAudioSources(curP, sourceId);
        const selfRouted=curRoutes.some(r=>r?.enabled!==false && Array.isArray(r.busIds) && r.busIds.length>0)
          || (state.initialSelfBusIds?.size > 0);
        const syncMode=(otherProtected || selfRouted) ? 'source-scoped' : 'replace';
        const res=editor.syncSourceGroupsToProject(sourceId,{
          mode:syncMode,
          sourceName,
          allowEmpty:true,
          ownedBusIds:[...(state.initialSelfBusIds||[])],
        });
        if(res && !res.ok){
          showAudioDialogError(res.error);
          showToast(res.error,'error');
          return;
        }
        state.groupsEdited=false;
      }
      const child=editor.output();
      if(child) openOutputSettingsEditor(child,rerender,{touchedSources:state.touchedOutputSources});
    });
  },0);
}
function openForClip(clipId){
  const clip=Seq.byId(clipId);
  if(!clip){ showToast('找不到這個影片片段'); return; }
  openForRoutingSource(clip);
}
function openForSource(sourceKey){
  const external=Media.getExternalAudioSource?.(sourceKey);
  if(external){ openForRoutingSource(external); return; }
  const clip=Seq.byId(sourceKey)||State.clips.find(item=>clipSourceId(item)===sourceKey);
  if(clip){ openForRoutingSource(clip); return; }
  showToast('找不到這個音訊來源');
}

/* ===== 專案群組 / 交付輸出音軌編輯視窗 ===== */
function deriveButtonsHtml(stream, delivery, mp3Delivery){
  if(!delivery || mp3Delivery) return '';
  if(stream.layout==='7.1'){
    return `<div class="audio-derive-row">
      <button type="button" class="mini audio-output-derive" data-derive="surround51From71" title="保留原 7.1，另衍生一組 5.1 降混共用相同 A 軌">+ 衍生 5.1</button>
      <button type="button" class="mini audio-output-derive" data-derive="stereoFrom71" title="保留原 7.1，另衍生一組 2.0 降混共用相同 A 軌">+ 衍生 2.0</button>
    </div>`;
  }
  if(stream.layout==='5.1'){
    return `<div class="audio-derive-row"><button type="button" class="mini audio-output-derive" data-derive="stereoFrom51" title="保留原 5.1，另衍生一組 2.0 降混共用相同 A 軌（例如同時交付 5.1FM + 2.0FM）">+ 衍生 2.0 降混</button></div>`;
  }
  if(stream.layout==='2.1'){
    return `<div class="audio-derive-row"><button type="button" class="mini audio-output-derive" data-derive="stereoFrom21" title="保留原 2.1，另衍生一組 2.0 降混共用相同 A 軌">+ 衍生 2.0 降混</button></div>`;
  }
  return '';
}

function collectProjectAudioSourceCatalog(p){
  const nameById=new Map();
  for(const clip of State.clips||[]){
    const sid=clipSourceId(clip);
    if(sid && !nameById.has(sid)) nameById.set(sid, clip.name || '影片音訊');
  }
  for(const ext of Media.externalAudio?.list?.()||[]){
    const sid=clipSourceId(ext);
    if(sid && !nameById.has(sid)) nameById.set(sid, ext.name || '外掛音檔');
  }
  const sourceIds=[];
  for(const sid of nameById.keys()){
    if(p.sourceMaps?.[sid]?.channels?.length) sourceIds.push(sid);
  }
  for(const [sid, map] of Object.entries(p.sourceMaps||{})){
    if(!sourceIds.includes(sid) && map?.channels?.length){
      sourceIds.push(sid);
      if(!nameById.has(sid)) nameById.set(sid, map.sourceName || sid);
    }
  }
  const allFullNames=sourceIds.map(sid=>nameById.get(sid)||sid);
  const byWidth={ 1:['mono','mono'], 2:['2.0FM','stereo'], 3:['2.1FM','2.1'], 6:['5.1FM','5.1'], 8:['7.1FM','7.1'] };
  return sourceIds.map(sid=>{
    const map=p.sourceMaps[sid];
    const routes=map.channels||[];
    const fullName=nameById.get(sid)||sid;
    const shortName=formatDistinctiveSourceName(fullName, allFullNames, { maxLen: 26 });
    const inferred=inferSourceGroupsFromMap(map, {
      sourceName: fullName,
      projectStreams: p.exportLayout?.streams,
    });
    let items;
    if(inferred.length){
      items=inferred.map((g, gIdx)=>{
        const chIndices=(g.channels||[]).map(ch=>routeIndexForCoord(routes, ch)).filter(i=>i>=0);
        const chRange=chIndices.length
          ? formatSourceChannelRangeLabel(chIndices.map(i=>i+1))
          : `${layoutWidth(g.layout)}ch`;
        return {
          sourceId:sid,
          sourceName:fullName,
          shortName,
          groupIndex:gIdx,
          group:g,
          width:layoutWidth(g.layout),
          chRange,
          enabled:g.enabled!==false,
          label:`${g.name||defaultAudioGroupName(g)} (${chRange})`,
        };
      });
    }else if(byWidth[routes.length]){
      const [role, layout]=byWidth[routes.length];
      const name=defaultAudioGroupName({ role, layout, language: '' });
      const chRange=routes.length===1 ? 'Ch 1' : `Ch 1–${routes.length}`;
      items=[{
        sourceId:sid,
        sourceName:fullName,
        shortName,
        groupIndex:-1,
        group:{ role, layout, name, channels:routes.map(r=>({sourceStream:r.sourceStream,sourceChannel:r.sourceChannel})) },
        width:routes.length,
        chRange,
        enabled:true,
        label:`${name} (${chRange})`,
      }];
    }else{
      items=[];
    }
    return { sourceId:sid, fullName, shortName, routes, items };
  });
}

function describeStreamSourceAssignment(stream, catalog, p){
  const busIds=(stream.busIds||[]).map(String);
  const busSet=new Set(busIds);
  if(!busIds.length) return { kind:'empty', value:'', label:'— 尚未指定 A 軌 —', feeders:[] };
  const activeFeeders=[];
  for(const src of catalog){
    const routes=p.sourceMaps?.[src.sourceId]?.channels||[];
    const routeByKey=new Map(routes.map(r=>[`${r.sourceStream}:${r.sourceChannel}`, r]));
    const hits=routes.filter(r=>r && r.enabled!==false && Array.isArray(r.busIds) && r.busIds.some(b=>busSet.has(String(b))));
    if(!hits.length) continue;
    const exactItem=src.items.find(item=>{
      const chs=item.group?.channels||[];
      if(chs.length!==busIds.length) return false;
      return chs.every((ch, idx)=>{
        const r=routeByKey.get(`${ch.sourceStream}:${ch.sourceChannel}`);
        return r && r.enabled!==false && Array.isArray(r.busIds) && r.busIds.map(String).includes(busIds[idx]);
      });
    });
    activeFeeders.push({ src, exactItem, hitCount:hits.length });
  }
  if(!activeFeeders.length){
    return { kind:'empty', value:'', label:'— 未指定素材 —', feeders:[] };
  }
  if(activeFeeders.length===1 && activeFeeders[0].exactItem){
    const item=activeFeeders[0].exactItem;
    return {
      kind:'exact',
      value:`src:${item.sourceId}:${item.groupIndex}`,
      label:`${item.shortName} · ${item.label}`,
      feeders:activeFeeders,
    };
  }
  if(activeFeeders.length>=2){
    const names=activeFeeders.map(f=>f.src.shortName).join(' ＋ ');
    return {
      kind:'stacked',
      value:'',
      label:`⚠ 共用 ${activeFeeders.length} 來源（${names}）`,
      feeders:activeFeeders,
    };
  }
  const f=activeFeeders[0];
  return {
    kind:'custom',
    value:'',
    label:`自訂對應（${f.src.shortName} · ${f.hitCount}ch）`,
    feeders:activeFeeders,
  };
}

function outputSourceGroupSelectHtml(stream, index, catalog, p, layout){
  const info=describeStreamSourceAssignment(stream, catalog, p);
  const width=layoutWidth(layout);
  const opts=[];
  if(info.kind!=='exact'){
    opts.push(`<option value="" selected>${escapeHTML(info.label)}</option>`);
  }
  for(const src of catalog){
    if(!src.items.length) continue;
    opts.push(`<optgroup label="${escapeHTML(src.shortName)}">`);
    for(const item of src.items){
      const val=`src:${item.sourceId}:${item.groupIndex}`;
      const selected=info.kind==='exact' && info.value===val;
      const widthNote=item.width!==width ? ` [改為 ${item.width}ch]` : '';
      const skipNote=!item.enabled ? ' · 暫不配置' : '';
      const optText=`${item.shortName} · ${item.label}${widthNote}${skipNote}`;
      opts.push(`<option value="${escapeHTML(val)}"${selected?' selected':''}>${escapeHTML(optText)}</option>`);
    }
    opts.push('</optgroup>');
  }
  if(info.kind!=='empty'){
    opts.push('<option value="__clear__">— 清空此軌素材來源 —</option>');
  }
  const cls=`audio-output-source-group${info.kind==='stacked'?' is-stacked':info.kind==='empty'?' is-empty':''}`;
  const title=info.kind==='stacked'
    ? '目前有多支素材同時送入此專案軌；點選單一素材編組即可拆開並自動套用語言'
    : '直接選用此專案音軌要接入哪個素材檔案的哪個音訊編組';
  return `<select class="${cls}" aria-label="輸出 ${index+1} 選用素材與編組" title="${escapeHTML(title)}">${opts.join('')}</select>`;
}

function describeStreamSourceFiles(stream, projectState, { maxLen = 24 } = {}){
  const p = projectState || project();
  const sourceMaps = (p?.sourceMaps && Object.keys(p.sourceMaps).length)
    ? p.sourceMaps
    : (project()?.sourceMaps || {});
  const busSet = new Set((stream?.busIds || []).map(String).filter(Boolean));
  if (!busSet.size || !Object.keys(sourceMaps).length) return { count: 0, shortText: '', fullText: '' };

  const nameById = new Map();
  const registerSourceName = (item, fallback) => {
    if (!item) return;
    const label = item.name || fallback;
    for (const key of [clipSourceId(item), item.audioSourceId, item.audioSrc, item.id]) {
      if (key && !nameById.has(key)) nameById.set(key, label);
    }
  };
  for (const clip of State.clips || []) registerSourceName(clip, '影片音訊');
  for (const ext of Media.externalAudio?.list?.() || []) registerSourceName(ext, '外掛音檔');
  for (const ext of Array.isArray(State.externalAudioState) ? State.externalAudioState : []) registerSourceName(ext, '外掛音檔');
  for (const [sid, map] of Object.entries(sourceMaps)) {
    if (!nameById.has(sid) && map?.sourceName) nameById.set(sid, map.sourceName);
  }

  const allSourceNames = Object.keys(sourceMaps)
    .filter(sid => sourceMaps[sid]?.channels?.length)
    .map(sid => nameById.get(sid) || sid);

  const matchedIds = [];
  for (const [sid, map] of Object.entries(sourceMaps)) {
    const feeds = (map?.channels || []).some(r =>
      r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.some(b => busSet.has(String(b)))
    );
    if (feeds) matchedIds.push(sid);
  }
  if (!matchedIds.length) return { count: 0, shortText: '', fullText: '' };

  const fullNames = matchedIds.map(sid => nameById.get(sid) || sid);
  const shortNames = fullNames.map(name => formatDistinctiveSourceName(name, allSourceNames, { maxLen }) || name);
  return {
    count: matchedIds.length,
    shortText: shortNames.join(' + '),
    fullText: fullNames.join(' + '),
  };
}

function outputRowHtml(stream,index,buses=project().buses,delivery=false,streamLabel='輸出音軌',totalStreams=1,mp3Delivery=false,isEmptyStream=false,sourceCatalog=null,projectState=null){
  const layout=LAYOUTS[stream.layout]?stream.layout:'mono';
  const role=normalizeGroupRole(stream.role, layout, stream.name, stream.disposition);
  const language=String(stream.language||'');
  const channelOrder=stream.channelOrder==='sideFirst'?'sideFirst':'smpte';
  const width=layoutWidth(layout);
  const firstId=stream.busIds?.[0]||'';
  const starts=buses.map((bus,busIndex)=>({bus,busIndex})).filter(({busIndex})=>busIndex+width<=buses.length);
  const layoutOpts=Object.entries(LAYOUTS).filter(([id])=>id!=='stereoLtRt'||layout===id)
    .map(([id,info])=>`<option value="${id}" ${id===layout?'selected':''}>${info.label}</option>`).join('');
  const roleOpts=AUDIO_GROUP_ROLES.map(r=>
    `<option value="${r.role}" ${r.role===role?'selected':''}>${escapeHTML(r.label)}</option>`
  ).join('');
  const isCustomLang=isCustomAudioLang(language);
  const langOpts=audioLangOptionsHtml(language, role);
  const customLangVal=isCustomLang?(audioLanguageLabel(language)||language):'';
  const showChOrder=['7.1','stereoFrom71','surround51From71'].includes(layout);
  const chOrderHtml=showChOrder
    ? `<select class="audio-output-chorder" aria-label="輸出 ${index+1} 7.1 聲道順序" title="7.1 聲道排列順序">
        <option value="smpte"${channelOrder==='smpte'?' selected':''}>SMPTE (Lb,Rb,Ls,Rs)</option>
        <option value="sideFirst"${channelOrder==='sideFirst'?' selected':''}>側環繞先 (Lss,Rss,Lrs,Rrs)</option>
      </select>`
    : '';
  const busOpts=['<option value="">— 未指定 —</option>',...starts.map(({bus,busIndex})=>{
    const end=buses[busIndex+width-1];
    const label=width===1?busSlotLabel(bus,busIndex):`${busSlotLabel(bus,busIndex)} – ${busSlotLabel(end,busIndex+width-1)}`;
    return `<option value="${escapeHTML(bus.id)}" ${String(bus.id)===String(firstId)?'selected':''}>${escapeHTML(label)}</option>`;
  })].join('');
  const channelNames=uiChannelLabels(layout, channelOrder);
  const assignments=delivery?`<div class="audio-output-channels">${channelNames.map((name,channel)=>{
    const selected=String(stream.busIds?.[channel]||'');
    const options=['<option value="">— 未指定 —</option>',...buses.map((bus,busIndex)=>
      `<option value="${escapeHTML(bus.id)}" ${String(bus.id)===selected?'selected':''}>${escapeHTML(`A${busIndex+1} · ${busName(bus,busIndex)}`)}</option>`)].join('');
    return `<label><span>${escapeHTML(name)}</span><select class="audio-output-bus" data-channel="${channel}" aria-label="輸出 ${index+1} ${escapeHTML(name)}">${options}</select></label>`;
  }).join('')}</div>`:`<select class="audio-output-start" aria-label="輸出 ${index+1} 的專案音軌">${busOpts}</select>`;
  const sourcePickerCell=!delivery && sourceCatalog && projectState
    ? `<td data-label="選用素材與編組">${outputSourceGroupSelectHtml(stream, index, sourceCatalog, projectState, layout)}</td>`
    : '';
  const streamName=String(stream.name||'');
  const soleStream = totalStreams <= 1;
  const langMeta = audioLanguageGroupMeta(language, role);
  const srcInfo = delivery ? describeStreamSourceFiles(stream, projectState, { maxLen: 18 }) : { count: 0, shortText: '', fullText: '' };
  const deliverySourceTagHtml = delivery
    ? `<div class="audio-output-source-tag${srcInfo.count ? '' : ' is-empty'}" title="${escapeHTML(srcInfo.count ? `來源素材：${srcInfo.fullText}` : '目前所選專案音軌尚未接入任何素材檔案')}"><span class="audio-output-source-lbl">來源</span><span class="audio-output-source-name">${escapeHTML(srcInfo.count ? srcInfo.shortText : '未接線素材')}</span></div>`
    : '';
  return `<tr data-stream-id="${escapeHTML(stream.id)}" data-lang-group="${escapeHTML(langMeta.key)}" style="--lang-color:${langMeta.color}"${!soleStream && !mp3Delivery ? ' draggable="true"' : ''}>
    <td data-label="${streamLabel}">
      <div class="audio-output-stream">
        ${!soleStream && !mp3Delivery ? '<span class="audio-output-drag" title="拖曳調整輸出順序" aria-hidden="true">⠿</span>' : ''}
        <span class="audio-output-index">${index+1}</span>
        <input class="audio-output-name" aria-label="${streamLabel} ${index+1} 名稱" value="${escapeHTML(streamName)}" placeholder="${streamLabel}名稱">
        ${isEmptyStream ? '<span class="audio-output-empty-badge" title="目前沒有任何素材音檔接入此群組">未配素材</span>' : ''}
      </div>
      <div class="audio-output-meta-row">
        <select class="audio-output-role" data-dirty="0" aria-label="${streamLabel} ${index+1} 角色" title="音軌群組角色（含 HI / VI-N 輔助標記）">${roleOpts}</select>
        <select class="audio-output-lang" data-dirty="0" aria-label="${streamLabel} ${index+1} 語言" title="影片發音語言標註（自動寫入封裝 language metadata）">${langOpts}</select>
      </div>
      <input type="text" class="audio-output-lang-custom" aria-label="${streamLabel} ${index+1} 其他自訂發音語言" value="${escapeHTML(customLangVal)}" placeholder="輸入發音語言（如：日語、韓語）"${isCustomLang?'':' hidden'}>
      ${deliverySourceTagHtml}
    </td>
    <td data-label="聲道格式">
      <select class="audio-output-layout" aria-label="輸出 ${index+1} 聲道格式">${layoutOpts}</select>
      ${chOrderHtml}
      ${deriveButtonsHtml(stream, delivery, mp3Delivery)}
    </td>
    ${sourcePickerCell}
    <td data-label="${delivery?'輸出聲道 ← 專案音軌':'專案 A 軌'}">${assignments}</td>
    <td>
      <div class="audio-output-row-acts">
        <button type="button" class="mini audio-output-move-up" aria-label="上移${streamLabel} ${index+1}" title="上移順序"${index===0?' disabled':''}>↑</button>
        <button type="button" class="mini audio-output-move-down" aria-label="下移${streamLabel} ${index+1}" title="下移順序"${index>=totalStreams-1?' disabled':''}>↓</button>
        <button type="button" class="audio-output-remove" aria-label="移除${streamLabel} ${index+1}" title="${soleStream?`至少保留一組${streamLabel}`:`移除此${streamLabel}`}"${soleStream?' disabled':''}>−</button>
      </div>
    </td></tr>`;
}
function outputStreamsFromDialog(buses, existingStreams){
  const streams=[];
  const existingById=new Map((existingStreams||[]).map(stream=>[String(stream.id),stream]));
  document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]').forEach(row=>{
    const id=row.dataset.streamId;
    const prev=existingById.get(String(id));
    if(!prev) return;
    const layout=row.querySelector('.audio-output-layout')?.value||'mono';
    const roleSel=row.querySelector('.audio-output-role');
    const rawRole=roleSel?.dataset.dirty==='1' ? (roleSel.value||'') : (prev.role||'');
    const langSel=row.querySelector('.audio-output-lang');
    const langCustom=row.querySelector('.audio-output-lang-custom');
    const language=langSel?.dataset.dirty==='1'
      ? readRowAudioLang(langSel, langCustom, '')
      : (prev.language||'');
    const channelOrder=row.querySelector('.audio-output-chorder')?.value||prev.channelOrder||'smpte';
    const start=row.querySelector('.audio-output-start')?.value||'';
    const startIndex=buses.findIndex(bus=>String(bus.id)===String(start));
    const width=layoutWidth(layout);
    const selections=[...row.querySelectorAll('.audio-output-bus')];
    const firstIndex=selections.length?buses.findIndex(bus=>String(bus.id)===selections[0].value):-1;
    const busIds=selections.length?Array.from({length:width},(_,channel)=>
      selections[channel]?.value ?? (firstIndex>=0?buses[firstIndex+channel]?.id||'':''))
      :startIndex>=0?buses.slice(startIndex,startIndex+width).map(bus=>bus.id):[];
    let name=(row.querySelector('.audio-output-name')?.value||'').trim();
    if(prev.layout!==layout) name=renameStreamForDownmix(name,prev.layout,layout);
    const role=rawRole
      ? normalizeGroupRole(rawRole, layout, name, roleSel?.dataset.dirty==='1' ? null : prev.disposition)
      : '';
    const disposition = (roleSel?.dataset.dirty === '1' || role !== rawRole || prev.layout !== layout)
      ? audioGroupDisposition({ role, layout })
      : audioGroupDisposition({ role, disposition: prev.disposition, layout });
    const entry={
      id,
      layout,
      busIds,
      ...(name?{name}:{}),
      ...(role?{role}:{}),
      ...(disposition?{disposition}:{}),
      ...(language?{language}:{}),
      ...(['7.1','stereoFrom71','surround51From71'].includes(layout) && channelOrder==='sideFirst'?{channelOrder:'sideFirst'}:{}),
      ...(prev.muted?{muted:true}:{}),
      ...(prev.solo?{solo:true}:{}),
      ...(prev.volume!=null && prev.volume!==1?{volume:prev.volume}:{}),
      ...(prev.collapsed?{collapsed:true}:{}),
      ...(prev.derivedFrom?{derivedFrom:prev.derivedFrom}:{}),
    };
    streams.push(entry);
  });
  return streams;
}

function buildDownmixNotesHtml(streams){
  const notes=[];
  if(streams.some(s=>s?.layout==='stereoFrom51')){
    notes.push(`<div><b>5.1 → 2.0 降混聲道分配</b>（LFE 平均分配至左右聲道）：</div>
      <div><b>輸出左 (L)</b> ← L (0 dB) + C (−3 dB) + LFE (−6 dB) + Ls (−3 dB)</div>
      <div><b>輸出右 (R)</b> ← R (0 dB) + C (−3 dB) + LFE (−6 dB) + Rs (−3 dB)</div>`);
  }
  if(streams.some(s=>s?.layout==='stereoFrom71')){
    notes.push(`<div><b>7.1 → 2.0 降混聲道分配</b>（LFE −6 dB 均分，側／後環繞各 −6 dB 合計 −3 dB）：</div>
      <div><b>輸出左 (L)</b> ← L (0 dB) + C (−3 dB) + LFE (−6 dB) + Ls (−6 dB) + Lb (−6 dB)</div>
      <div><b>輸出右 (R)</b> ← R (0 dB) + C (−3 dB) + LFE (−6 dB) + Rs (−6 dB) + Rb (−6 dB)</div>`);
  }
  if(streams.some(s=>s?.layout==='surround51From71')){
    notes.push(`<div><b>7.1 → 5.1 降混聲道分配</b>：L/R/C/LFE 直通 0 dB；Ls ← Lb (−3 dB) + Ls (−3 dB)；Rs ← Rb (−3 dB) + Rs (−3 dB)</div>`);
  }
  if(streams.some(s=>s?.layout==='stereoFrom21')){
    notes.push(`<div><b>2.1 → 2.0 降混聲道分配</b>：L ← L (0 dB) + LFE (−6 dB)；R ← R (0 dB) + LFE (−6 dB)</div>`);
  }
  if(!notes.length) return '';
  return `<div class="audio-downmix-note">
    ${notes.join('')}
    <div><b>防爆音保護</b>：32-bit 浮點混音 ＋ 4× 超取樣 −1.0 dBTP 真峰值限制器（全聲道連動，正常音量不壓縮）</div>
  </div>`;
}

const SVG_LANG_GRIP='<svg viewBox="0 0 10 14" width="10" height="14" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.15"/><circle cx="7" cy="3" r="1.15"/><circle cx="3" cy="7" r="1.15"/><circle cx="7" cy="7" r="1.15"/><circle cx="3" cy="11" r="1.15"/><circle cx="7" cy="11" r="1.15"/></svg>';
const SVG_SUBPILL_CHECK='<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="2.2 6.2 4.8 8.8 9.8 3.4"/></svg>';
const SVG_SUBPILL_PLUS='<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 2.5v7M2.5 6h7"/></svg>';
const SVG_FLOW_ARROW='<svg class="audio-live-flow-arrow" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6h7.5M6.5 3l3 3-3 3"/></svg>';

function streamLanguageBucketMeta(stream){
  const role=normalizeGroupRole(stream?.role, stream?.layout, stream?.name, stream?.disposition);
  return audioLanguageGroupMeta(stream?.language, role);
}

function outputStreamChannelCount(stream, delivery=false){
  if(!stream) return 0;
  if(delivery){
    return Number(layoutOutputWidth(stream.layout || 'mono')) || 1;
  }
  return Array.isArray(stream.busIds) && stream.busIds.length
    ? stream.busIds.length
    : (Number(layoutWidth(stream.layout || 'mono')) || 1);
}

function groupStreamsByLanguageAppearance(streams, {delivery=false}={}){
  const buckets=new Map();
  for(const stream of Array.isArray(streams)?streams:[]){
    if(!stream) continue;
    const meta=streamLanguageBucketMeta(stream);
    let bucket=buckets.get(meta.key);
    if(!bucket){
      bucket={...meta, items:[], channelCount:0};
      buckets.set(meta.key, bucket);
    }
    bucket.items.push(stream);
    bucket.channelCount+=outputStreamChannelCount(stream, delivery);
  }
  return [...buckets.values()];
}

function formatStreamBusSpan(stream, buses){
  const list=Array.isArray(buses)?buses:[];
  const ids=Array.isArray(stream?.busIds)?stream.busIds:[];
  if(!ids.length || !list.length) return '';
  const idxs=ids.map(id=>list.findIndex(b=>String(b.id)===String(id))).filter(i=>i>=0);
  if(!idxs.length) return '';
  if(idxs.length===1) return `A${idxs[0]+1}`;
  const contiguous=idxs.every((v,k)=>k===0 || v===idxs[k-1]+1);
  return contiguous ? `A${idxs[0]+1}–A${idxs[idxs.length-1]+1}` : `A${idxs[0]+1}+${idxs.length-1}`;
}

function formatCompactSubgroupLabel(stream, langLabel=''){
  const layout=String(stream?.layout||'mono');
  const downmixMap={
    stereoFrom51:'5.1→2.0',
    stereoFrom71:'7.1→2.0',
    surround51From71:'7.1→5.1',
    stereoFrom21:'2.1→2.0',
  };
  const rawName=String(stream?.name||'').trim();
  const role=normalizeGroupRole(stream?.role, layout, rawName, stream?.disposition);
  let label=rawName || role || LAYOUTS[layout]?.shortLabel || layout;
  if(langLabel && label.endsWith(`-${langLabel}`) && label.length>langLabel.length+1){
    label=label.slice(0, -(langLabel.length+1));
  }
  if(downmixMap[layout] && !label.includes('→') && !label.includes('降混')){
    label=`${label} (${downmixMap[layout]})`;
  }
  return label;
}

function resolveLanguageChipMove(order, fromKey, targetKey, preferAfter){
  const list=Array.isArray(order)?[...order]:[];
  const fromIdx=list.indexOf(fromKey);
  const targetIdx=list.indexOf(targetKey);
  if(fromIdx<0 || targetIdx<0 || fromIdx===targetIdx) return null;
  const without=list.filter(k=>k!==fromKey);
  const targetSlot=without.indexOf(targetKey);
  let insertIdx=preferAfter ? targetSlot+1 : targetSlot;
  if(insertIdx===fromIdx){
    insertIdx=preferAfter ? targetSlot : targetSlot+1;
  }
  const insertAfter=insertIdx>targetSlot;
  without.splice(insertIdx, 0, fromKey);
  return { nextOrder: without, insertAfter };
}

function buildDeliveryLanguageState({
  streams,
  projectDefaultStreams,
  sessionCatalog,
  baselineStreamIds,
  seedOrder=null,
  removedStreamId=null,
}){
  const liveList=Array.isArray(streams)?streams:[];
  const defaultList=Array.isArray(projectDefaultStreams)?projectDefaultStreams:[];
  for(const s of defaultList){
    if(!s || s.id==null) continue;
    baselineStreamIds.add(String(s.id));
    const meta=streamLanguageBucketMeta(s);
    if(!sessionCatalog.has(meta.key)) sessionCatalog.set(meta.key, new Map());
    const bucketMap=sessionCatalog.get(meta.key);
    if(!bucketMap.has(String(s.id))) bucketMap.set(String(s.id), structuredClone(s));
  }
  if(removedStreamId!=null && !baselineStreamIds.has(String(removedStreamId))){
    for(const [k, bucketMap] of sessionCatalog.entries()){
      bucketMap.delete(String(removedStreamId));
      if(!bucketMap.size) sessionCatalog.delete(k);
    }
  }
  for(const s of liveList){
    if(!s || s.id==null) continue;
    const sid=String(s.id);
    const meta=streamLanguageBucketMeta(s);
    for(const [k, bucketMap] of sessionCatalog.entries()){
      if(k!==meta.key && bucketMap.has(sid)){
        bucketMap.delete(sid);
        if(!bucketMap.size) sessionCatalog.delete(k);
      }
    }
    if(!sessionCatalog.has(meta.key)) sessionCatalog.set(meta.key, new Map());
    sessionCatalog.get(meta.key).set(sid, structuredClone(s));
  }

  const currentBuckets=groupStreamsByLanguageAppearance(liveList,{delivery:true});
  const currentByKey=new Map(currentBuckets.map(b=>[b.key,b]));
  const defaultBuckets=groupStreamsByLanguageAppearance(defaultList,{delivery:true});
  const defaultByKey=new Map(defaultBuckets.map(b=>[b.key,b]));

  const allKeys=[];
  for(const k of currentByKey.keys()) if(!allKeys.includes(k)) allKeys.push(k);
  for(const k of defaultByKey.keys()) if(!allKeys.includes(k)) allKeys.push(k);
  for(const [k, bucketMap] of sessionCatalog.entries()){
    if(bucketMap.size && !allKeys.includes(k)) allKeys.push(k);
  }

  const rawSeed=Array.isArray(seedOrder)&&seedOrder.length ? seedOrder : allKeys;
  const baseOrder=[
    ...rawSeed.filter(k=>allKeys.includes(k)),
    ...allKeys.filter(k=>!rawSeed.includes(k)),
  ];
  const currentCheckedKeys=[...currentByKey.keys()];
  let checkedCursor=0;
  const effectiveOrder=baseOrder.map(k=>currentByKey.has(k)?currentCheckedKeys[checkedCursor++]:k);

  const liveById=new Map(liveList.map(s=>[String(s.id),s]));
  let rankCounter=0;
  const entries=effectiveOrder.map(key=>{
    const live=currentByKey.get(key);
    const fallbackMeta=defaultByKey.get(key) || (()=>{
      const first=[...(sessionCatalog.get(key)?.values()||[])][0];
      return first ? streamLanguageBucketMeta(first) : { key, label:key, color:'#38bdf8' };
    })();
    const catalogMap=sessionCatalog.get(key) || new Map();
    // Preserve live stream order for active items while keeping inactive catalog items in their original slot
    const rawCatalog=[...catalogMap.values()];
    const activeIdsInLive=(live?.items||[]).map(s=>String(s.id));
    let activeSlot=0;
    const orderedCatalog=rawCatalog.map(item=>{
      const sid=String(item.id);
      if(liveById.has(sid) && activeSlot<activeIdsInLive.length){
        const nextLiveId=activeIdsInLive[activeSlot++];
        return liveById.get(nextLiveId) || item;
      }
      return item;
    });
    const catalogChannelCount=orderedCatalog.reduce((sum,s)=>sum+outputStreamChannelCount(s,true),0);
    const activeItems=live?.items||[];
    const activeChannelCount=live?.channelCount||0;
    const checked=activeItems.length>0;
    const partial=checked && activeItems.length<orderedCatalog.length;
    const activeRank=checked ? (++rankCounter) : 0;
    return {
      key,
      label:live?.label||fallbackMeta.label||key,
      color:live?.color||fallbackMeta.color||'#38bdf8',
      items:activeItems,
      channelCount:activeChannelCount,
      catalogItems:orderedCatalog,
      catalogChannelCount,
      checked,
      partial,
      activeRank,
    };
  });

  const totalOutputGroups=liveList.length;
  const totalOutputChannels=liveList.reduce((sum,s)=>sum+outputStreamChannelCount(s,true),0);
  const allCatalogItems=entries.flatMap(e=>e.catalogItems);
  const totalCatalogGroups=allCatalogItems.length;
  const totalCatalogChannels=allCatalogItems.reduce((sum,s)=>sum+outputStreamChannelCount(s,true),0);
  const hasStereoCandidates=allCatalogItems.some(s=>outputStreamChannelCount(s,true)<=2);
  const hasSurroundCandidates=allCatalogItems.some(s=>outputStreamChannelCount(s,true)>=6);

  return {
    entries,
    effectiveOrder,
    liveById,
    totalOutputGroups,
    totalOutputChannels,
    totalCatalogGroups,
    totalCatalogChannels,
    hasUnselectedCatalogItems:totalOutputGroups<totalCatalogGroups || entries.some(e=>!e.checked || e.partial),
    hasMixedWidths:hasStereoCandidates && hasSurroundCandidates,
  };
}

function deliveryLiveTelemetryBarHtml(p, streams, model, {wavDelivery=false, mp3Delivery=false, hasProjectDefaults=false}={}){
  const totalGroups=streams.length;
  const totalChannels=streams.reduce((sum,s)=>sum+outputStreamChannelCount(s,true),0);
  const perGroupWav=wavDelivery && p.wavPackagingMode==='perGroup';
  const activeBuckets=groupStreamsByLanguageAppearance(streams,{delivery:true});
  let chCursor=1;
  const flowHtml=activeBuckets.length
    ? activeBuckets.map((b,idx)=>{
        const start=chCursor;
        const end=chCursor+b.channelCount-1;
        chCursor=end+1;
        const spanText=perGroupWav
          ? `${b.items.length}檔 · ${b.channelCount}軌`
          : (b.channelCount===1 ? `Ch ${start}` : `Ch ${start}–${end}`);
        return `${idx>0?SVG_FLOW_ARROW:''}<span class="audio-live-flow-step" style="--lang-color:${b.color}"><span class="audio-live-flow-num">${idx+1}</span><span class="audio-live-flow-name">${escapeHTML(b.label)}</span><span class="audio-live-flow-ch">${escapeHTML(spanText)}</span></span>`;
      }).join('')
    : '';
  const showQuickWidth=!mp3Delivery && model && model.entries.length>=1 && model.hasMixedWidths;
  const showSelectAll=!mp3Delivery && model && model.entries.length>=2 && model.hasUnselectedCatalogItems;
  const allStereoNow=showQuickWidth && streams.length>0 && streams.every(s=>outputStreamChannelCount(s,true)<=2);
  const allSurroundNow=showQuickWidth && streams.length>0 && streams.every(s=>outputStreamChannelCount(s,true)>=6);
  return `<div class="audio-live-telemetry-bar" id="audioOutputLiveBar">
    <div class="audio-live-main">
      <span class="audio-live-pill" id="audioOutputLiveSummary">
        <span class="audio-live-pulse" aria-hidden="true"></span>
        <span class="audio-live-label">${perGroupWav?'本次拆檔輸出':'本次輸出'}</span>
        <strong id="audioLiveTotalReadout">${totalGroups} 組 · ${totalChannels} 軌</strong>
      </span>
      ${flowHtml ? `<div class="audio-live-flow" id="audioLiveFlowChain" aria-label="輸出聲道順序預覽">${flowHtml}</div>` : ''}
    </div>
    <div class="audio-live-tools">
      <span class="audio-live-master-ref" title="主專案母帶總可用音軌數">母帶 ${p.buses.length} 軌</span>
      ${showQuickWidth ? `<button type="button" id="audioLangOnlyStereo" class="mini audio-quick-filter-btn${allStereoNow?' is-active':''}" aria-pressed="${allStereoNow}" title="僅保留目前已選語言中的 2.0 / Mono 編組（隱藏 5.1 / 7.1，可隨時點回）">僅選 2.0</button><button type="button" id="audioLangOnlySurround" class="mini audio-quick-filter-btn${allSurroundNow?' is-active':''}" aria-pressed="${allSurroundNow}" title="僅保留 5.1 / 7.1 環繞編組（可隨時點回）">僅選 5.1</button>` : ''}
      ${showSelectAll ? `<button type="button" id="audioLangSelectAll" class="mini" title="依目前語言排序恢復勾選所有語言與編組">全選音軌 (${model.totalCatalogChannels}軌)</button>` : ''}
      ${!mp3Delivery && hasProjectDefaults ? '<button id="audioDeliveryResetToProject" type="button" class="mini" title="還原為主專案預設的群組與語言順序">重設為專案群組</button>' : ''}
    </div>
  </div>`;
}

function deliveryLanguageOrderBarHtml(entries, buses=[], liveById=new Map(), projectState=null){
  if(!Array.isArray(entries) || entries.length<2) return '';
  const checkedCount=entries.filter(e=>e.checked).length;
  const totalActiveStreams=entries.reduce((sum,e)=>sum+e.items.length,0);
  const showSubgroups=entries.some(e=>e.catalogItems.length>1) || entries.length>=2;
  const chipsHtml=entries.map(entry=>{
    const stateCls=entry.checked ? (entry.partial ? 'is-checked is-partial' : 'is-checked') : 'is-unchecked';
    const rankText=entry.checked ? String(entry.activeRank) : '—';
    const lastGuardTitle=entry.checked && checkedCount<=1 ? ' title="至少須保留一個輸出語言"' : '';
    const orderDesc=entry.checked ? `目前第 ${entry.activeRank} 順位` : '目前未輸出';
    const displayGroupCount=entry.checked ? entry.items.length : entry.catalogItems.length;
    const displayChannelCount=entry.checked ? entry.channelCount : entry.catalogChannelCount;
    const metaText=`${displayGroupCount}組 · ${displayChannelCount}軌`;
    const partialHint=entry.partial ? `<span class="audio-lang-partial-tag" title="此語言共有 ${entry.catalogItems.length} 組母帶音軌，目前已選取 ${entry.items.length} 組">${entry.items.length}/${entry.catalogItems.length}</span>` : (!entry.checked ? '<span class="audio-lang-off-tag">未輸出</span>' : '');
    const subgroupsHtml=showSubgroups && entry.catalogItems.length
      ? `<div class="audio-lang-subgroups" role="group" aria-label="${escapeHTML(entry.label)} 可選音軌編組">${entry.catalogItems.map(item=>{
          const sid=String(item.id);
          const liveItem=liveById.get(sid)||item;
          const isOn=liveById.has(sid);
          const soleActive=isOn && totalActiveStreams<=1;
          const shortLabel=formatCompactSubgroupLabel(liveItem, entry.label);
          const busSpan=formatStreamBusSpan(liveItem, buses);
          const chCount=outputStreamChannelCount(liveItem, true);
          const badgeText=busSpan ? `${busSpan} · ${chCount}軌` : `${chCount}軌`;
          const srcInfo=describeStreamSourceFiles(liveItem, projectState, { maxLen: 18 });
          const srcSpan=srcInfo.count ? `<span class="audio-subpill-src">${escapeHTML(srcInfo.shortText)}</span>` : '';
          const titleBase=soleActive?'至少須保留一組輸出音軌':`${isOn?'點擊取消輸出':'點擊加入輸出'}：${liveItem.name||shortLabel}（${badgeText}）`;
          const fullTitle=srcInfo.count ? `${titleBase}\n來源：${srcInfo.fullText}` : titleBase;
          return `<button type="button" class="audio-lang-subpill ${isOn?'is-on':'is-off'}" data-stream-toggle-id="${escapeHTML(sid)}" data-lang-key="${escapeHTML(entry.key)}" aria-pressed="${isOn}" title="${escapeHTML(fullTitle)}"><span class="audio-subpill-ico" aria-hidden="true">${isOn?SVG_SUBPILL_CHECK:SVG_SUBPILL_PLUS}</span><span class="audio-subpill-name">${escapeHTML(shortLabel)}</span><span class="audio-subpill-bus">${escapeHTML(busSpan||`${chCount}軌`)}</span>${srcSpan}</button>`;
        }).join('')}</div>`
      : '';
    return `<div class="audio-lang-order-chip ${stateCls}" draggable="true" data-lang-key="${escapeHTML(entry.key)}" style="--lang-color:${entry.color}">
      <div class="audio-lang-card-top">
        <span class="audio-lang-drag-handle" tabindex="0" role="button" aria-label="拖曳或按左右方向鍵調整 ${escapeHTML(entry.label)} 輸出順序（${orderDesc}）" title="按住拖曳調整語言輸出順序（或點此後按 ← / → 方向鍵移動）">${SVG_LANG_GRIP}</span>
        <label class="audio-lang-order-toggle"${lastGuardTitle}>
          <input type="checkbox" class="audio-lang-order-chk" data-lang-key="${escapeHTML(entry.key)}"${entry.checked?' checked':''}${entry.partial?' data-indeterminate="1"':''} aria-label="輸出 ${escapeHTML(entry.label)}（${metaText}）">
          <span class="audio-lang-order-num" aria-hidden="true">${rankText}</span>
          <span class="audio-lang-dot" style="background:${entry.color}" aria-hidden="true"></span>
          <span class="audio-lang-order-name">${escapeHTML(entry.label)}</span>
          ${partialHint}
          <b class="audio-lang-order-meta">${metaText}</b>
        </label>
      </div>
      ${subgroupsHtml}
    </div>`;
  }).join('');
  return `<div class="audio-project-lang-bar audio-lang-order-bar is-delivery">
    <div class="audio-lang-order-head">
      <span class="audio-lang-filter-label">輸出語言選擇與排序</span>
      <span class="audio-lang-order-hint">按住卡片左右拖曳調整輸出順序 · 點擊卡片內編組可單獨開關（隨時可點回，不遺失設定）</span>
    </div>
    <div class="audio-lang-order-list" role="group" aria-label="輸出語言選擇與排序">${chipsHtml}</div>
    <span class="audio-lang-sr-status" id="audioLangOrderStatus" role="status"></span>
  </div>`;
}

function projectLanguageSummaryBarHtml(langBuckets, {showLangSections=false, canDragProjectLangs=false, hasMultiSourceLangCandidates=false, emptyStreamCount=0, canPruneEmpty=false}={}){
  if(!(showLangSections || hasMultiSourceLangCandidates || canPruneEmpty)) return '';
  return `<div class="audio-project-lang-bar${canDragProjectLangs?' is-draggable':''}">
    <span class="audio-lang-filter-label">發音語言分組${canDragProjectLangs?'（可拖曳排序）':''}：</span>
    <div class="audio-project-lang-pills" role="group" aria-label="發音語言分組">${showLangSections
      ? langBuckets.map((b,idx)=>canDragProjectLangs
          ? `<div class="audio-lang-order-chip is-checked is-project-chip" draggable="true" data-lang-key="${escapeHTML(b.key)}" style="--lang-color:${b.color}"><div class="audio-lang-card-top"><span class="audio-lang-drag-handle" tabindex="0" role="button" aria-label="拖曳或按左右方向鍵調整 ${escapeHTML(b.label)} 順序（目前第 ${idx+1} 順位）" title="按住拖曳調整語言順序（或按 ← / → 方向鍵移動）">${SVG_LANG_GRIP}</span><span class="audio-lang-order-toggle is-static"><span class="audio-lang-order-num" aria-hidden="true">${idx+1}</span><span class="audio-lang-dot" style="background:${b.color}" aria-hidden="true"></span><span class="audio-lang-order-name">${escapeHTML(b.label)}</span><b class="audio-lang-order-meta">${b.items.length}組 · ${b.channelCount}軌</b></span></div></div>`
          : `<span class="audio-project-lang-pill" style="--lang-color:${b.color}"><span class="audio-lang-dot" style="background:${b.color}" aria-hidden="true"></span>${escapeHTML(b.label)} <b>${b.items.length}組 · ${b.channelCount}軌</b></span>`
        ).join('')
      : (hasMultiSourceLangCandidates
        ? '<span class="audio-project-lang-pill">偵測到多語素材，可一鍵依發音語言分類建立與排列專案音軌</span>'
        : `<span class="audio-project-lang-pill">目前有 ${emptyStreamCount} 組尚未接入素材的空專案軌</span>`)
    }</div>
    ${canPruneEmpty ? `<button type="button" id="audioOutputPruneEmpty" class="mini" title="移除沒有任何素材接入的空專案群組並回收對應空軌">清除空軌 (${emptyStreamCount})</button>` : ''}
    ${(showLangSections || hasMultiSourceLangCandidates) ? `<button type="button" id="audioOutputGroupByLang" class="mini" title="依發音語言拆分共用音軌、補齊語言標記並集中排列">${showLangSections ? '依發音語言分類排列' : '依發音語言分類配置'}</button>` : ''}
    <span class="audio-lang-sr-status" id="audioLangOrderStatus" role="status"></span>
  </div>`;
}

function buildOutputLangDividerRowHtml(meta, runCount, runCh, colSpan, {delivery=false, perGroupWav=false, startChannel=1}={}){
  const endChannel=startChannel+runCh-1;
  const chRangeHtml=delivery
    ? (perGroupWav
        ? `<span class="audio-lang-div-ch">獨立拆檔 ${runCount} 檔</span>`
        : `<span class="audio-lang-div-ch">輸出 ${runCh===1?`Ch ${startChannel}`:`Ch ${startChannel}–${endChannel}`}</span>`)
    : '';
  return `<tr class="audio-output-lang-divider" data-lang-divider="${escapeHTML(meta.key)}" style="--lang-color:${meta.color}"><td colspan="${colSpan}"><span class="audio-lang-dot" style="background:${meta.color}" aria-hidden="true"></span><b>${escapeHTML(meta.label)}</b><span class="audio-lang-div-meta">${runCount} 組 · ${runCh} 軌</span>${chRangeHtml}</td></tr>`;
}

function deliveryPackagingHtml(p, deliveryFormat, delivery){
  if(!delivery) return '';
  if(deliveryFormat==='prores'){
    const mode=p.proresAudioMode==='discrete'?'discrete':'packed';
    return `<div class="audio-packaging-row">
      <label for="audioProresMode">ProRes MOV 音訊封裝方式</label>
      <select id="audioProresMode">
        <option value="packed"${mode==='packed'?' selected':''}>打包多聲道（Packed — 5.1/7.1 單一多聲道串流，自動寫入語言／HI／VI-N 標記）</option>
        <option value="discrete"${mode==='discrete'?' selected':''}>離散單聲道（Discrete Mono — 依群組順序拆成獨立 1ch PCM 串流，電視台審片／ProRes 母帶常用）</option>
      </select>
    </div>`;
  }
  if(deliveryFormat==='wav'){
    const mode=p.wavPackagingMode==='perGroup'?'perGroup':'single';
    return `<div class="audio-packaging-row">
      <label for="audioWavPackagingMode">WAV 封裝方式</label>
      <select id="audioWavPackagingMode">
        <option value="single"${mode==='single'?' selected':''}>單檔多軌 WAV（自動 RF64，最高支援 64 聲道）</option>
        <option value="perGroup"${mode==='perGroup'?' selected':''}>依群組拆檔（各群組分別輸出獨立 WAV 檔，例：51FM-國語.wav、20ME.wav）</option>
      </select>
    </div>`;
  }
  if(deliveryFormat==='xdcam-hd50'){
    return `<div class="audio-packaging-row">
      <label>XDCAM HD 50 NTSC (MXF OP1a) 音訊封裝</label>
      <div class="audio-packaging-static">固定輸出 48 kHz 24-bit PCM 離散單聲道（Discrete Mono，最多 16 聲道）；下方群組會依序自動展開為獨立 1ch 音軌（例：5.1FM + 2.0FM → 8 軌 1ch PCM）。</div>
    </div>`;
  }
  return '';
}

function prefersReducedMotion(){
  return typeof window!=='undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

function captureFlipRects(selector, keyAttr){
  const rects=new Map();
  if(typeof document==='undefined') return rects;
  for(const el of document.querySelectorAll(selector)){
    const key=el.dataset?.[keyAttr];
    if(!key || typeof el.getBoundingClientRect!=='function') continue;
    const r=el.getBoundingClientRect();
    if(r && (r.width>0 || r.height>0)) rects.set(String(key), { left:r.left, top:r.top, width:r.width, height:r.height });
  }
  return rects;
}

function playFlipReorder(snapshot){
  if(!snapshot || typeof document==='undefined') return;
  const { selector, keyAttr, rects, movedKey } = snapshot;
  const reduced=prefersReducedMotion();
  for(const el of document.querySelectorAll(selector)){
    const key=String(el.dataset?.[keyAttr]||'');
    if(!key) continue;
    if(movedKey && key===String(movedKey)){
      el.classList.add('is-just-moved');
      setTimeout(()=>el.classList.remove('is-just-moved'), 360);
    }
    if(reduced || !(rects instanceof Map) || typeof el.animate!=='function') continue;
    const prev=rects.get(key);
    if(!prev) continue;
    const next=el.getBoundingClientRect();
    const dx=prev.left-next.left;
    const dy=prev.top-next.top;
    if(Math.abs(dx)<1 && Math.abs(dy)<1) continue;
    el.animate(
      [
        { transform:`translate3d(${dx.toFixed(1)}px,${dy.toFixed(1)}px,0)` },
        { transform:'translate3d(0,0,0)' },
      ],
      { duration:180, easing:'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }
}

function openOutputSettingsEditor(editor,onBack=null,{deliveryFormat=null,delivery=false,focusTarget=null,touchedSources=null,langOrder=null,langStreamCatalog=null,baselineStreamIds=null,statusAnnouncement='',flipSnapshot=null}={}){
  if(!editor.isActive()) return;
  const trackedSources = touchedSources instanceof Set ? touchedSources : new Set();
  const sessionCatalog = langStreamCatalog instanceof Map ? langStreamCatalog : new Map();
  const sessionBaselineIds = baselineStreamIds instanceof Set ? baselineStreamIds : null;
  const active=isTextEntry(document.activeElement) ? document.activeElement : null;
  const activeRow=active?.closest('.audio-output-table tr[data-stream-id]');
  const focus=focusTarget || (activeRow ? {streamId:activeRow.dataset.streamId,
    selector:'.'+[...active.classList].find(name=>name.startsWith('audio-output-'))}
    :active?.closest('.audio-output-dialog')&&active.id?{id:active.id}:null);
  const p=editor.current();
  const wavDelivery=deliveryFormat==='wav';
  const mp3Delivery=deliveryFormat==='mp3';
  const streams=p.exportLayout.streams;
  const streamLabel=wavDelivery?'WAV 聲道群組':'輸出音軌';
  const projectDefaultStreams=State.audioProject?.exportLayout?.streams||[];
  const effectiveBaselineIds = sessionBaselineIds || new Set([
    ...projectDefaultStreams.map(s=>String(s?.id||'')).filter(Boolean),
    ...streams.map(s=>String(s?.id||'')).filter(Boolean),
  ]);
  const deliveryModel=delivery && !mp3Delivery
    ? buildDeliveryLanguageState({
        streams,
        projectDefaultStreams,
        sessionCatalog,
        baselineStreamIds:effectiveBaselineIds,
        seedOrder:langOrder,
      })
    : null;
  let liveDeliveryOrder=deliveryModel ? deliveryModel.effectiveOrder : [];
  let deliveryLangEntries=deliveryModel ? deliveryModel.entries : [];
  const currentProjectBuckets=!delivery && !mp3Delivery ? groupStreamsByLanguageAppearance(streams,{delivery:false}) : [];
  const showDeliveryLangOrderBar=Boolean(delivery && !mp3Delivery && deliveryLangEntries.length>=2);
  const showLangSections=!mp3Delivery && (
    shouldGroupAudioByLanguage(streams)
    || (showDeliveryLangOrderBar && streams.some(s=>!!streamLanguageBucketMeta(s).language))
  );
  let langBuckets=!delivery && showLangSections ? currentProjectBuckets : [];
  const canDragProjectLangs=!delivery && showLangSections && langBuckets.length>=2;
  const hasMultiSourceLangCandidates=!delivery && Object.values(p.sourceMaps||{}).some(map=>
    Array.isArray(map?.groups) && map.groups.some(g=>g && g.enabled!==false && g.language)
  );
  const computeRoutedBusIds=proj=>{
    const set=new Set();
    for(const map of Object.values(proj?.sourceMaps||{})){
      for(const r of map?.channels||[]){
        if(r?.enabled===false) continue;
        for(const bid of r?.busIds||[]) set.add(String(bid));
      }
    }
    return set;
  };
  const routedBusIds=!delivery ? computeRoutedBusIds(p) : new Set();
  const isStreamEmpty=s=>!delivery && (!Array.isArray(s?.busIds) || !s.busIds.some(bid=>routedBusIds.has(String(bid))));
  const emptyStreamCount=!delivery ? streams.filter(isStreamEmpty).length : 0;
  const canPruneEmpty=!delivery && emptyStreamCount>0 && emptyStreamCount<streams.length;
  const projectLangSummaryHtml=showDeliveryLangOrderBar
    ? deliveryLanguageOrderBarHtml(deliveryLangEntries, p.buses, deliveryModel.liveById, p)
    : (!delivery
        ? projectLanguageSummaryBarHtml(langBuckets, {
            showLangSections,
            canDragProjectLangs,
            hasMultiSourceLangCandidates,
            emptyStreamCount,
            canPruneEmpty,
          })
        : '');
  const sourceCatalog=!delivery ? collectProjectAudioSourceCatalog(p) : null;
  const colSpan=delivery ? 4 : 5;
  const perGroupWav=wavDelivery && p.wavPackagingMode==='perGroup';
  let rows='';
  if(streams.length){
    let prevLangKey=null;
    let outChCursor=1;
    const rowParts=[];
    streams.forEach((stream,index)=>{
      if(showLangSections){
        const meta=streamLanguageBucketMeta(stream);
        if(meta.key!==prevLangKey){
          prevLangKey=meta.key;
          let runCount=0, runCh=0;
          for(let j=index;j<streams.length;j++){
            if(streamLanguageBucketMeta(streams[j]).key!==meta.key) break;
            runCount++;
            runCh+=outputStreamChannelCount(streams[j], delivery);
          }
          rowParts.push(buildOutputLangDividerRowHtml(meta, runCount, runCh, colSpan, {
            delivery,
            perGroupWav,
            startChannel:outChCursor,
          }));
          outChCursor+=runCh;
        }
      }
      rowParts.push(outputRowHtml(stream,index,p.buses,delivery,streamLabel,streams.length,mp3Delivery,isStreamEmpty(stream),sourceCatalog,p));
    });
    rows=rowParts.join('');
  }else{
    rows=`<tr><td colspan="${colSpan}" class="audio-route-empty">尚無可輸出的專案音訊軌。</td></tr>`;
  }
  const downmixNote=buildDownmixNotesHtml(streams);
  const outputHelp=mp3Delivery ? '選擇單一音軌輸出 MP3（2.1 / 5.1 / 7.1 自動降混為 Stereo）。' : wavDelivery
    ? '依群組與聲道順序寫入單檔 RF64 WAV 或依群組拆檔（僅影響此輸出）。'
    : delivery?'可自由調整此交付檔案的群組順序、依語言篩選，或從同組 A 軌衍生降混（僅影響此輸出）。'
      :`設定主專案音軌數（1–${MAX_AUDIO_BUSES} 軌）與音軌群組角色／語言（供監聽與預設交付）。`;
  const chooseMp3Stream=mp3Delivery && streams.length>1 ? `<label class="audio-bus-count">選擇一組輸出音軌
    <select id="audioMp3Stream"><option value="">選擇音軌組合…</option>${streams.map((stream,i)=>
      `<option value="${escapeHTML(stream.id)}">${i+1} · ${escapeHTML(stream.name||LAYOUTS[stream.layout]?.label||stream.layout)}</option>`).join('')}</select></label>` : '';
  const countPresetsHtml=PROJECT_BUS_COUNT_PRESETS.map(n=>
    `<button class="audio-output-count-preset" type="button" data-count="${n}">${n}</button>`
  ).join('');
  const packagingHtml=deliveryPackagingHtml(p, deliveryFormat, delivery);

  const addFromSourceHtml=!delivery && !mp3Delivery && sourceCatalog?.some(s=>s.items.length)
    ? `<select id="audioOutputAddFromSource" class="audio-output-add-from-source" aria-label="從素材編組新增專案音軌">
        <option value="">＋ 從素材編組加入專案軌…</option>
        ${sourceCatalog.filter(s=>s.items.length).map(src=>
          `<optgroup label="${escapeHTML(src.shortName)}">${src.items.map(item=>
            `<option value="${escapeHTML(`src:${item.sourceId}:${item.groupIndex}`)}">${escapeHTML(`${item.shortName} · ${item.label}${!item.enabled?'（原本暫不配置）':''}`)}</option>`
          ).join('')}</optgroup>`
        ).join('')}
      </select>`
    : '';

  const projectAssignedChannels=!delivery ? streams.reduce((sum,s)=>sum+outputStreamChannelCount(s,false),0) : 0;
  const topControlHtml=delivery
    ? `<div id="audioOutputLiveMount">${deliveryLiveTelemetryBarHtml(p, streams, deliveryModel, {wavDelivery, mp3Delivery, hasProjectDefaults:projectDefaultStreams.length>0})}</div>`
    : `<div class="audio-bus-count"><label>專案音訊軌數
        <input id="audioOutputBusCount" type="number" min="0" max="${MAX_AUDIO_BUSES}" required value="${p.buses.length}">
      </label><button id="audioOutputBusApply" type="button">套用</button>
        ${countPresetsHtml}
        <span class="audio-project-live-tally" id="audioProjectLiveTally">目前編組：<b>${streams.length} 組 · ${projectAssignedChannels} 軌</b></span>
      </div>`;

  const modalSession=openRoutingModal(editor,delivery?(mp3Delivery?'MP3 輸出音軌設定':wavDelivery?'WAV 輸出音軌設定':'輸出檔案音軌設定'):'主專案音軌設定',
    `<div class="audio-output-dialog${delivery?' is-delivery':' is-project'}">
      <div class="audio-route-help">${outputHelp}</div>
      ${topControlHtml}
      ${packagingHtml}
      <div id="audioLangOrderMount">${projectLangSummaryHtml}</div>
      ${mp3Delivery ? chooseMp3Stream : ''}
      <div class="audio-output-table-wrap"><table class="audio-output-table"><thead><tr><th scope="col">${streamLabel} / 角色與語言</th><th scope="col">聲道格式</th>${delivery?'':'<th scope="col">選用素材與編組</th>'}<th scope="col">${delivery?'輸出聲道 ← 專案音軌':'專案 A 軌'}</th><th scope="col">順序</th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="audio-dialog-error" id="audioOutputError" role="alert" hidden></div>
      ${downmixNote}
      ${mp3Delivery ? '' : `<div class="audio-output-actions">${addFromSourceHtml}<button id="audioOutputAdd" type="button">新增${wavDelivery?' WAV 聲道群組':'空輸出音軌群組'}</button></div>`}
    </div>`,
    [{label:'儲存輸出設定',primary:true,enterDefault:true,act:()=>{
      const current=editor.current();
      const nextStreams=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
      const problem=(mp3Delivery || deliveryFormat==='xdcam-hd50') && deliveryPresetAudioProblem(deliveryFormat,{streams:nextStreams});
      if(problem){ showAudioDialogError(problem,{allowBusReuse:delivery}); showToast(problem); return; }
      editor.setStreams(nextStreams);
      return saveRouting(editor,modalSession,document.getElementById('audioOutputBusCount'),onBack,{
        allowBusReuse:delivery,
        unmuteSources: !delivery ? () => [...trackedSources] : null,
      });
    }},{label:onBack?(delivery?'取消修改並返回匯出清單':'取消修改並返回配線'):'取消',act:()=>{
      if(onBack){ editor.cancel(); closeModal({committed:true}); onBack({saved:false}); }
      else closeModal();
    }}],{width:delivery?'980px':'1040px',closeOnBackdrop:!delivery,onUserDismiss:delivery&&onBack?()=>onBack({saved:false}):null,rerender:()=>openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery,touchedSources:trackedSources,langOrder:liveDeliveryOrder,langStreamCatalog:sessionCatalog,baselineStreamIds:effectiveBaselineIds})});
  if(flipSnapshot) playFlipReorder(flipSnapshot);
  setTimeout(()=>{
    if(!modalSession.isCurrent()||!editor.isActive()) return;
    const syncIndeterminateCheckboxes=()=>{
      document.querySelectorAll('.audio-lang-order-chk').forEach(chk=>{
        chk.indeterminate=chk.dataset.indeterminate==='1';
      });
    };
    syncIndeterminateCheckboxes();
    if(statusAnnouncement){
      const statusEl=document.getElementById('audioLangOrderStatus');
      if(statusEl) statusEl.textContent=statusAnnouncement;
    }
    if(focus){
      if(focus.streamToggleId){
        const subBtn=[...document.querySelectorAll('.audio-lang-subpill')].find(node=>node.dataset.streamToggleId===String(focus.streamToggleId));
        subBtn?.focus?.({preventScroll:true});
      }else if(focus.langKey){
        const chip=[...document.querySelectorAll('.audio-lang-order-chip')].find(node=>node.dataset.langKey===focus.langKey);
        const ctrl=focus.langControl==='checkbox' ? chip?.querySelector('.audio-lang-order-chk') : chip?.querySelector('.audio-lang-drag-handle');
        ctrl?.focus?.({preventScroll:true});
      }else{
        const row=focus.streamId?[...document.querySelectorAll('.audio-output-table tr[data-stream-id]')].find(node=>node.dataset.streamId===focus.streamId):null;
        const field=row?.querySelector(focus.selector)||document.getElementById(focus.id);
        if(isTextEntry(field)) field.focus({preventScroll:true});
        else if(focus.restoreButton && row){
          const fallback=(field && !field.disabled) ? field : row.querySelector('.audio-output-move-up:not(:disabled), .audio-output-move-down:not(:disabled)');
          fallback?.focus?.({preventScroll:true});
        }
      }
    }
    const reopen=(extra={})=>openOutputSettingsEditor(editor,onBack,{
      deliveryFormat,
      delivery,
      touchedSources:trackedSources,
      langOrder:liveDeliveryOrder,
      langStreamCatalog:sessionCatalog,
      baselineStreamIds:effectiveBaselineIds,
      ...extra,
    });
    const rerender=()=>{
      const current=editor.current();
      editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
      reopen();
    };
    const countInput=document.getElementById('audioOutputBusCount');
    document.getElementById('audioMp3Stream')?.addEventListener('change',event=>{
      if(event.target.value==='') return;
      const current=editor.current();
      const stream=outputStreamsFromDialog(current.buses,current.exportLayout.streams).find(item=>item.id===event.target.value);
      if(!stream) return;
      editor.setStreams([stream]);
      reopen();
    });
    document.getElementById('audioProresMode')?.addEventListener('change',event=>{
      editor.setProresAudioMode?.(event.target.value);
    });
    document.getElementById('audioWavPackagingMode')?.addEventListener('change',event=>{
      editor.setWavPackagingMode?.(event.target.value);
      refreshLiveOutputSummaryAndCards();
    });

    const rebuildTableLanguageDividersInPlace=liveStreams=>{
      const tbody=document.querySelector('.audio-output-table tbody');
      if(!tbody || mp3Delivery) return;
      tbody.querySelectorAll('tr.audio-output-lang-divider').forEach(div=>div.remove());
      const showSections=!mp3Delivery && (
        shouldGroupAudioByLanguage(liveStreams)
        || (delivery && deliveryLangEntries.length>=2 && liveStreams.some(s=>!!streamLanguageBucketMeta(s).language))
      );
      if(!showSections || !liveStreams.length) return;
      const rowNodes=[...tbody.querySelectorAll('tr[data-stream-id]')];
      const curState=editor.current();
      const curPerGroupWav=wavDelivery && curState.wavPackagingMode==='perGroup';
      let prevKey=null;
      let chStart=1;
      liveStreams.forEach((stream,idx)=>{
        const meta=streamLanguageBucketMeta(stream);
        const rowNode=rowNodes[idx];
        if(rowNode){
          rowNode.dataset.langGroup=meta.key;
          rowNode.style.setProperty('--lang-color',meta.color);
        }
        if(meta.key!==prevKey){
          prevKey=meta.key;
          let runCount=0, runCh=0;
          for(let j=idx;j<liveStreams.length;j++){
            if(streamLanguageBucketMeta(liveStreams[j]).key!==meta.key) break;
            runCount++;
            runCh+=outputStreamChannelCount(liveStreams[j], delivery);
          }
          if(rowNode){
            const tpl=document.createElement('template');
            tpl.innerHTML=buildOutputLangDividerRowHtml(meta, runCount, runCh, colSpan, {
              delivery,
              perGroupWav:curPerGroupWav,
              startChannel:chStart,
            });
            const divRow=tpl.content.firstElementChild;
            if(divRow) tbody.insertBefore(divRow, rowNode);
          }
          chStart+=runCh;
        }
      });
    };

    const bindProjectLangBarActions=()=>{
      document.getElementById('audioOutputPruneEmpty')?.addEventListener('click',()=>{
        const current=editor.current();
        editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
        const removed=editor.pruneEmptyStreams?.()||0;
        if(removed>0){
          showToast(`已清除 ${removed} 組未配素材空軌`);
          reopen();
        }
      });
      document.getElementById('audioOutputGroupByLang')?.addEventListener('click',()=>{
        const current=editor.current();
        editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
        const changed = editor.organizeProjectByLanguage ? editor.organizeProjectByLanguage() : editor.groupStreamsByLanguage?.();
        if(changed){
          for (const sid of Object.keys(editor.current().sourceMaps || {})) trackedSources.add(sid);
          showToast('已依發音語言分類配置並排列專案音軌');
          reopen();
        }else{
          showToast('目前專案音軌已依發音語言分類完成');
        }
      });
    };

    const applyDeliveryStreamsFromCatalog=(nextOrder, predicatePerItem, extraReopen={})=>{
      const current=editor.current();
      const liveStreams=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
      const freshModel=buildDeliveryLanguageState({
        streams:liveStreams,
        projectDefaultStreams,
        sessionCatalog,
        baselineStreamIds:effectiveBaselineIds,
        seedOrder:nextOrder,
      });
      const entryByKey=new Map(freshModel.entries.map(e=>[e.key,e]));
      const nextStreams=[];
      for(const key of nextOrder){
        const entry=entryByKey.get(key);
        if(!entry) continue;
        for(const item of entry.catalogItems){
          if(predicatePerItem(key, item, entry, freshModel.liveById)){
            const latest=freshModel.liveById.get(String(item.id)) || item;
            nextStreams.push(structuredClone(latest));
          }
        }
      }
      if(!nextStreams.length){
        showToast('至少須保留一組輸出音軌');
        return false;
      }
      liveDeliveryOrder=nextOrder;
      editor.setStreams(nextStreams);
      reopen({langOrder:nextOrder,...extraReopen});
      return true;
    };

    const applyProjectLanguageOrder=(nextOrder, extraReopen={})=>{
      const current=editor.current();
      const liveStreams=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
      const liveBuckets=groupStreamsByLanguageAppearance(liveStreams,{delivery:false});
      const byKey=new Map(liveBuckets.map(b=>[b.key,b]));
      const nextStreams=[];
      for(const key of nextOrder){
        const b=byKey.get(key);
        if(b) nextStreams.push(...structuredClone(b.items));
      }
      if(!nextStreams.length) return false;
      editor.setStreams(nextStreams);
      reopen(extraReopen);
      return true;
    };

    const bindTelemetryAndLanguageBarControls=()=>{
      syncIndeterminateCheckboxes();

      document.getElementById('audioDeliveryResetToProject')?.addEventListener('click',()=>{
        if(!projectDefaultStreams.length) return;
        sessionCatalog.clear();
        effectiveBaselineIds.clear();
        for(const s of projectDefaultStreams) if(s?.id!=null) effectiveBaselineIds.add(String(s.id));
        liveDeliveryOrder=[];
        editor.setStreams(structuredClone(defaultDeliveryAudioStreams(projectDefaultStreams)));
        reopen({langOrder:null});
      });

      document.getElementById('audioLangSelectAll')?.addEventListener('click',()=>{
        const curOrder=[...document.querySelectorAll('.audio-lang-order-chip')].map(el=>el.dataset.langKey).filter(Boolean);
        const orderToUse=curOrder.length ? curOrder : liveDeliveryOrder;
        applyDeliveryStreamsFromCatalog(orderToUse, ()=>true, {
          statusAnnouncement:`已全選 ${orderToUse.length} 個語言的所有輸出音軌`,
        });
      });

      document.getElementById('audioLangOnlyStereo')?.addEventListener('click',()=>{
        const curOrder=[...document.querySelectorAll('.audio-lang-order-chip')].map(el=>el.dataset.langKey).filter(Boolean);
        const orderToUse=curOrder.length ? curOrder : liveDeliveryOrder;
        const activeKeys=new Set(deliveryLangEntries.filter(e=>e.checked).map(e=>e.key));
        const anyInActive=deliveryLangEntries.some(e=>activeKeys.has(e.key) && e.catalogItems.some(s=>outputStreamChannelCount(s,true)<=2));
        applyDeliveryStreamsFromCatalog(
          orderToUse,
          (key, item, entry, liveMap)=>{
            if(anyInActive && !activeKeys.has(key)) return false;
            if(outputStreamChannelCount(item,true)>2) return false;
            const entryHasLiveStereo=entry.items.some(s=>outputStreamChannelCount(s,true)<=2);
            return entryHasLiveStereo ? liveMap.has(String(item.id)) : true;
          },
          {statusAnnouncement:'已篩選為僅輸出 2.0 / 單聲道編組'},
        );
      });

      document.getElementById('audioLangOnlySurround')?.addEventListener('click',()=>{
        const curOrder=[...document.querySelectorAll('.audio-lang-order-chip')].map(el=>el.dataset.langKey).filter(Boolean);
        const orderToUse=curOrder.length ? curOrder : liveDeliveryOrder;
        const activeKeys=new Set(deliveryLangEntries.filter(e=>e.checked).map(e=>e.key));
        const anyInActive=deliveryLangEntries.some(e=>activeKeys.has(e.key) && e.catalogItems.some(s=>outputStreamChannelCount(s,true)>=6));
        applyDeliveryStreamsFromCatalog(
          orderToUse,
          (key, item, entry, liveMap)=>{
            if(anyInActive && !activeKeys.has(key)) return false;
            if(outputStreamChannelCount(item,true)<6) return false;
            const entryHasLiveSurround=entry.items.some(s=>outputStreamChannelCount(s,true)>=6);
            return entryHasLiveSurround ? liveMap.has(String(item.id)) : true;
          },
          {statusAnnouncement:'已篩選為僅輸出 5.1 / 7.1 環繞編組'},
        );
      });

      document.querySelectorAll('.audio-lang-order-chk').forEach(chk=>{
        chk.addEventListener('change',()=>{
          const targetKey=chk.dataset.langKey;
          if(!targetKey) return;
          const chips=[...document.querySelectorAll('.audio-lang-order-chip')];
          const curOrder=chips.map(el=>el.dataset.langKey).filter(Boolean);
          const wantChecked=chk.checked;
          const ok=applyDeliveryStreamsFromCatalog(
            curOrder,
            (key, item, _entry, liveMap)=>{
              if(key===targetKey) return wantChecked;
              return liveMap.has(String(item.id));
            },
            {
              focusTarget:{langKey:targetKey,langControl:'checkbox'},
              statusAnnouncement:`${wantChecked?'已勾選':'已取消'} ${deliveryLangEntries.find(e=>e.key===targetKey)?.label||targetKey}`,
            },
          );
          if(!ok){
            chk.checked=true;
            syncIndeterminateCheckboxes();
          }
        });
      });

      document.querySelectorAll('.audio-lang-subpill').forEach(btn=>{
        btn.addEventListener('click',()=>{
          const toggleId=String(btn.dataset.streamToggleId||'');
          if(!toggleId) return;
          const chips=[...document.querySelectorAll('.audio-lang-order-chip')];
          const curOrder=chips.map(el=>el.dataset.langKey).filter(Boolean);
          const orderToUse=curOrder.length ? curOrder : liveDeliveryOrder;
          const currentlyOn=btn.classList.contains('is-on');
          applyDeliveryStreamsFromCatalog(
            orderToUse,
            (_key, item, _entry, liveMap)=>{
              const sid=String(item.id);
              if(sid===toggleId) return !currentlyOn;
              return liveMap.has(sid);
            },
            {
              focusTarget:{streamToggleId:toggleId},
              statusAnnouncement:`${currentlyOn?'已取消輸出':'已加入輸出'} ${btn.querySelector('.audio-subpill-name')?.textContent||''}`,
            },
          );
        });
      });

      const langChipContainer=document.querySelector('.audio-lang-order-list, .audio-project-lang-pills');
      const draggableLangChips=langChipContainer ? [...langChipContainer.querySelectorAll('.audio-lang-order-chip[draggable="true"]')] : [];
      if(draggableLangChips.length>=2){
        let draggedLangKey=null;
        const readChipOrder=()=>draggableLangChips.map(el=>el.dataset.langKey).filter(Boolean);
        const clearDropIndicators=()=>{
          draggableLangChips.forEach(el=>el.classList.remove('is-drop-before','is-drop-after'));
        };
        const commitChipReorder=(fromKey, targetKey, preferAfter, viaKeyboard=false)=>{
          const curOrder=readChipOrder();
          const resolved=resolveLanguageChipMove(curOrder, fromKey, targetKey, preferAfter);
          if(!resolved) return false;
          const movedName=(delivery ? deliveryLangEntries : langBuckets).find(e=>e.key===fromKey)?.label || fromKey;
          const newPos=resolved.nextOrder.indexOf(fromKey)+1;
          const flipSnapshot={
            selector:'.audio-lang-order-chip[data-lang-key]',
            keyAttr:'langKey',
            rects:captureFlipRects('.audio-lang-order-chip[data-lang-key]','langKey'),
            movedKey:fromKey,
          };
          const extra={
            ...(viaKeyboard ? {focusTarget:{langKey:fromKey,langControl:'handle'}} : {}),
            statusAnnouncement:`已將 ${movedName} 移至第 ${newPos} 順位`,
            flipSnapshot,
          };
          if(delivery){
            return applyDeliveryStreamsFromCatalog(
              resolved.nextOrder,
              (_key, item, _entry, liveMap)=>liveMap.has(String(item.id)),
              extra,
            );
          }
          return applyProjectLanguageOrder(resolved.nextOrder, extra);
        };

        draggableLangChips.forEach(chip=>{
          chip.addEventListener('dragstart',e=>{
            if(isTextEntry(e.target) || e.target?.closest?.('input[type="checkbox"],button')){
              e.preventDefault();
              return;
            }
            draggedLangKey=chip.dataset.langKey||'';
            if(!draggedLangKey){ e.preventDefault(); return; }
            chip.classList.add('is-dragging');
            langChipContainer.classList.add('is-reordering');
            if(e.dataTransfer){
              e.dataTransfer.effectAllowed='move';
              e.dataTransfer.setData('text/plain',draggedLangKey);
            }
          });
          chip.addEventListener('dragover',e=>{
            const activeFrom=draggedLangKey || e.dataTransfer?.getData?.('text/plain') || '';
            const targetKey=chip.dataset.langKey||'';
            if(!activeFrom || !targetKey || activeFrom===targetKey) return;
            e.preventDefault();
            e.stopPropagation();
            if(e.dataTransfer) e.dataTransfer.dropEffect='move';
            const curOrder=readChipOrder();
            const fromIdx=curOrder.indexOf(activeFrom);
            const targetIdx=curOrder.indexOf(targetKey);
            const rect=chip.getBoundingClientRect();
            const preferAfter=rect.width>0 && Number.isFinite(e.clientX)
              ? e.clientX >= rect.left + rect.width/2
              : fromIdx < targetIdx;
            const resolved=resolveLanguageChipMove(curOrder, activeFrom, targetKey, preferAfter);
            clearDropIndicators();
            if(resolved){
              chip.classList.add(resolved.insertAfter ? 'is-drop-after' : 'is-drop-before');
            }
          });
          chip.addEventListener('dragleave',e=>{
            if(!chip.contains(e.relatedTarget)){
              chip.classList.remove('is-drop-before','is-drop-after');
            }
          });
          chip.addEventListener('drop',e=>{
            e.preventDefault();
            e.stopPropagation();
            const activeFrom=draggedLangKey || e.dataTransfer?.getData?.('text/plain') || '';
            const targetKey=chip.dataset.langKey||'';
            clearDropIndicators();
            draggedLangKey=null;
            if(!activeFrom || !targetKey || activeFrom===targetKey) return;
            const curOrder=readChipOrder();
            const fromIdx=curOrder.indexOf(activeFrom);
            const targetIdx=curOrder.indexOf(targetKey);
            const rect=chip.getBoundingClientRect();
            const preferAfter=rect.width>0 && Number.isFinite(e.clientX)
              ? e.clientX >= rect.left + rect.width/2
              : fromIdx < targetIdx;
            commitChipReorder(activeFrom, targetKey, preferAfter, false);
          });
          chip.addEventListener('dragend',()=>{
            draggedLangKey=null;
            clearDropIndicators();
            langChipContainer.classList.remove('is-reordering');
            draggableLangChips.forEach(el=>el.classList.remove('is-dragging'));
          });

          const handle=chip.querySelector('.audio-lang-drag-handle');
          handle?.addEventListener('keydown',e=>{
            const curOrder=readChipOrder();
            const key=chip.dataset.langKey||'';
            const idx=curOrder.indexOf(key);
            if(idx<0) return;
            if(e.key==='ArrowLeft' && idx>0){
              e.preventDefault();
              e.stopPropagation();
              commitChipReorder(key, curOrder[idx-1], false, true);
            }else if(e.key==='ArrowRight' && idx<curOrder.length-1){
              e.preventDefault();
              e.stopPropagation();
              commitChipReorder(key, curOrder[idx+1], true, true);
            }else if(e.key==='Home' && idx>0){
              e.preventDefault();
              e.stopPropagation();
              commitChipReorder(key, curOrder[0], false, true);
            }else if(e.key==='End' && idx<curOrder.length-1){
              e.preventDefault();
              e.stopPropagation();
              commitChipReorder(key, curOrder[curOrder.length-1], true, true);
            }
          });
        });

        langChipContainer.addEventListener('dragover',e=>{
          if(!draggedLangKey || e.target?.closest?.('.audio-lang-order-chip')) return;
          e.preventDefault();
          if(e.dataTransfer) e.dataTransfer.dropEffect='move';
          const first=draggableLangChips[0];
          const last=draggableLangChips.at(-1);
          clearDropIndicators();
          if(first && Number.isFinite(e.clientX) && e.clientX < first.getBoundingClientRect().left + first.getBoundingClientRect().width/2){
            if(first.dataset.langKey!==draggedLangKey) first.classList.add('is-drop-before');
          }else if(last && last.dataset.langKey!==draggedLangKey){
            last.classList.add('is-drop-after');
          }
        });
        langChipContainer.addEventListener('drop',e=>{
          if(!draggedLangKey || e.target?.closest?.('.audio-lang-order-chip')) return;
          e.preventDefault();
          const activeFrom=draggedLangKey;
          clearDropIndicators();
          draggedLangKey=null;
          const first=draggableLangChips[0];
          const last=draggableLangChips.at(-1);
          if(first && Number.isFinite(e.clientX) && e.clientX < first.getBoundingClientRect().left + first.getBoundingClientRect().width/2){
            commitChipReorder(activeFrom, first.dataset.langKey, false, false);
          }else if(last){
            commitChipReorder(activeFrom, last.dataset.langKey, true, false);
          }
        });
      }
    };

    const refreshLiveOutputSummaryAndCards=({removedStreamId=null}={})=>{
      const current=editor.current();
      const liveStreams=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
      editor.setStreams(liveStreams);
      if(delivery && !mp3Delivery){
        const domOrder=[...document.querySelectorAll('.audio-lang-order-chip')].map(el=>el.dataset.langKey).filter(Boolean);
        const freshModel=buildDeliveryLanguageState({
          streams:liveStreams,
          projectDefaultStreams,
          sessionCatalog,
          baselineStreamIds:effectiveBaselineIds,
          seedOrder:domOrder.length ? domOrder : liveDeliveryOrder,
          removedStreamId,
        });
        liveDeliveryOrder=freshModel.effectiveOrder;
        deliveryLangEntries=freshModel.entries;
        const liveMount=document.getElementById('audioOutputLiveMount');
        if(liveMount){
          liveMount.innerHTML=deliveryLiveTelemetryBarHtml(current, liveStreams, freshModel, {
            wavDelivery,
            mp3Delivery,
            hasProjectDefaults:projectDefaultStreams.length>0,
          });
        }
        const orderMount=document.getElementById('audioLangOrderMount');
        if(orderMount){
          orderMount.innerHTML=freshModel.entries.length>=2
            ? deliveryLanguageOrderBarHtml(freshModel.entries, current.buses, freshModel.liveById, current)
            : '';
        }
        // 即時刷新每一列的來源素材標記（使用者在下方改選專案 A 軌時同步反映）
        document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]').forEach(row=>{
          const sid=row.dataset.streamId;
          const st=liveStreams.find(item=>String(item.id)===String(sid));
          const tag=row.querySelector('.audio-output-source-tag');
          if(!st || !tag) return;
          const info=describeStreamSourceFiles(st, current, { maxLen: 18 });
          tag.classList.toggle('is-empty', !info.count);
          tag.title=info.count ? `來源素材：${info.fullText}` : '目前所選專案音軌尚未接入任何素材檔案';
          const nameEl=tag.querySelector('.audio-output-source-name');
          if(nameEl) nameEl.textContent=info.count ? info.shortText : '未接線素材';
        });
        rebuildTableLanguageDividersInPlace(liveStreams);
        bindTelemetryAndLanguageBarControls();
      }else if(!delivery && !mp3Delivery){
        const tallyEl=document.getElementById('audioProjectLiveTally');
        const assignedCh=liveStreams.reduce((sum,s)=>sum+outputStreamChannelCount(s,false),0);
        if(tallyEl) tallyEl.innerHTML=`目前編組：<b>${liveStreams.length} 組 · ${assignedCh} 軌</b>`;
        const freshShowLang=shouldGroupAudioByLanguage(liveStreams);
        langBuckets=freshShowLang ? groupStreamsByLanguageAppearance(liveStreams,{delivery:false}) : [];
        const liveRouted=computeRoutedBusIds(current);
        const liveEmptyCount=liveStreams.filter(s=>!Array.isArray(s?.busIds)||!s.busIds.some(bid=>liveRouted.has(String(bid)))).length;
        const liveCanPrune=liveEmptyCount>0 && liveEmptyCount<liveStreams.length;
        const orderMount=document.getElementById('audioLangOrderMount');
        if(orderMount){
          orderMount.innerHTML=projectLanguageSummaryBarHtml(langBuckets, {
            showLangSections:freshShowLang,
            canDragProjectLangs:freshShowLang && langBuckets.length>=2,
            hasMultiSourceLangCandidates,
            emptyStreamCount:liveEmptyCount,
            canPruneEmpty:liveCanPrune,
          });
        }
        rebuildTableLanguageDividersInPlace(liveStreams);
        bindProjectLangBarActions();
        bindTelemetryAndLanguageBarControls();
      }
    };

    bindProjectLangBarActions();
    bindTelemetryAndLanguageBarControls();

    document.querySelectorAll('.audio-output-source-group').forEach(select=>{
      select.addEventListener('change',()=>{
        const val=select.value;
        if(!val) return;
        const row=select.closest('tr');
        const streamId=row?.dataset.streamId;
        if(!streamId) return;
        const current=editor.current();
        editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
        if(val==='__clear__'){
          const res=editor.assignProjectStreamSourceGroup?.(streamId, '', -1);
          if(res && !res.ok) showToast(res.error,'error');
          else showToast('已清空此專案軌的素材來源');
          reopen();
          return;
        }
        if(val.startsWith('src:')){
          const rest=val.slice(4);
          const sep=rest.lastIndexOf(':');
          const sid=rest.slice(0, sep);
          const gIdx=parseInt(rest.slice(sep+1), 10);
          const catalogEntry=sourceCatalog?.find(s=>s.sourceId===sid);
          const res=editor.assignProjectStreamSourceGroup?.(streamId, sid, Number.isNaN(gIdx)?-1:gIdx, {
            sourceName: catalogEntry?.fullName || '',
          });
          if(res && !res.ok) showToast(res.error,'error');
          else {
            trackedSources.add(sid);
            showToast('已指定此專案音軌的素材編組並同步語言');
          }
          reopen();
        }
      });
    });
    document.getElementById('audioOutputAddFromSource')?.addEventListener('change',event=>{
      const val=event.target.value;
      event.target.value='';
      if(!val.startsWith('src:')) return;
      const rest=val.slice(4);
      const sep=rest.lastIndexOf(':');
      const sid=rest.slice(0, sep);
      const gIdx=parseInt(rest.slice(sep+1), 10);
      const catalogEntry=sourceCatalog?.find(s=>s.sourceId===sid);
      const current=editor.current();
      editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
      const res=editor.addProjectStreamFromSourceGroup?.(sid, Number.isNaN(gIdx)?-1:gIdx, {
        sourceName: catalogEntry?.fullName || '',
      });
      if(res && !res.ok) showToast(res.error,'error');
      else {
        trackedSources.add(sid);
        showToast('已從素材編組新增專案音軌並完成配線');
      }
      reopen();
    });
    const applyCount=async value=>{
      const current=editor.current();
      editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
      if(await setEditorBusCount(editor,value,modalSession)) reopen();
      else if(countInput&&modalSession.isCurrent()&&editor.isActive()) countInput.value=editor.current().buses.length;
    };
    const outputApplyBtn=document.getElementById('audioOutputBusApply');
    outputApplyBtn?.addEventListener('click',()=>{
      if(countInput.reportValidity()) void applyCount(countInput.valueAsNumber);
    });
    countInput?.addEventListener('keydown',e=>{
      if(e.key==='Enter' && !e.isComposing && e.keyCode!==229){
        e.preventDefault();
        e.stopPropagation();
        outputApplyBtn?.click();
      }
    });
    document.querySelectorAll('.audio-output-count-preset').forEach(button=>button.addEventListener('click',()=>{
      if(countInput) countInput.value=button.dataset.count||'';
      void applyCount(button.dataset.count);
    }));

    // 角色切換時自動帶入對應預設格式（HI / VI-N 允許 Mono / Stereo 並存）與建議名稱
    document.querySelectorAll('.audio-output-role').forEach(select=>{
      select.addEventListener('change',()=>{
        select.dataset.dirty='1';
        const row=select.closest('tr');
        const nextRole=select.value;
        const layoutSel=row?.querySelector('.audio-output-layout');
        const langSel=row?.querySelector('.audio-output-lang');
        const langCustom=row?.querySelector('.audio-output-lang-custom');
        const nameInput=row?.querySelector('.audio-output-name');
        const prevStream=editor.current().exportLayout.streams.find(s=>String(s.id)===row?.dataset.streamId);
        if(layoutSel){
          const nextLayout=defaultLayoutForRole(nextRole, layoutSel.value);
          layoutSel.value=nextLayout;
        }
        const effectiveLang=readRowAudioLang(langSel, langCustom, '') || (nextRole.endsWith('ME') ? 'zxx' : '');
        if(nameInput){
          if(isDefaultStyleGroupName(nameInput.value, prevStream)){
            nameInput.value=defaultAudioGroupName({role:nextRole, layout:layoutSel?.value||'mono', language:effectiveLang});
          }
        }
        rerender();
      });
    });

    document.querySelectorAll('.audio-output-lang').forEach(select=>{
      select.addEventListener('change',()=>{
        select.dataset.dirty='1';
        const row=select.closest('tr');
        const customInput=row?.querySelector('.audio-output-lang-custom');
        const isCustom=select.value==='__custom__';
        if(customInput){
          customInput.hidden=!isCustom;
          if(isCustom){
            customInput.focus();
            customInput.select();
            return;
          }
          customInput.value='';
        }
        const roleSel=row?.querySelector('.audio-output-role');
        const layoutSel=row?.querySelector('.audio-output-layout');
        const nameInput=row?.querySelector('.audio-output-name');
        const prevStream=editor.current().exportLayout.streams.find(s=>String(s.id)===row?.dataset.streamId);
        if(nameInput && prevStream){
          if(isDefaultStyleGroupName(nameInput.value, prevStream)){
            nameInput.value=defaultAudioGroupName({role:roleSel?.value||prevStream.role, layout:layoutSel?.value||prevStream.layout, language:select.value});
          }
        }
        refreshLiveOutputSummaryAndCards();
      });
    });

    document.querySelectorAll('.audio-output-lang-custom').forEach(input=>{
      input.addEventListener('input',()=>{
        const row=input.closest('tr');
        const langSel=row?.querySelector('.audio-output-lang');
        if(langSel) langSel.dataset.dirty='1';
        const roleSel=row?.querySelector('.audio-output-role');
        const layoutSel=row?.querySelector('.audio-output-layout');
        const nameInput=row?.querySelector('.audio-output-name');
        const prevStream=editor.current().exportLayout.streams.find(s=>String(s.id)===row?.dataset.streamId);
        const nextLang=normalizeAudioLanguage(input.value||'');
        if(nameInput && prevStream){
          if(isDefaultStyleGroupName(nameInput.value, prevStream)){
            nameInput.value=defaultAudioGroupName({role:roleSel?.value||prevStream.role, layout:layoutSel?.value||prevStream.layout, language:nextLang});
          }
        }
        refreshLiveOutputSummaryAndCards();
      });
    });

    document.querySelectorAll('.audio-output-chorder').forEach(select=>{
      select.addEventListener('change',()=>rerender());
    });

    document.querySelectorAll('.audio-output-layout,.audio-output-start,.audio-output-bus').forEach(select=>select.addEventListener('change',()=>{
      showAudioDialogError('',{allowBusReuse:delivery});
      if(select.classList.contains('audio-output-layout')){
        const row=select.closest('tr');
        const nextLayout=select.value||'mono';
        const roleSel=row?.querySelector('.audio-output-role');
        const langSel=row?.querySelector('.audio-output-lang');
        const langCustom=row?.querySelector('.audio-output-lang-custom');
        const nameInput=row?.querySelector('.audio-output-name');
        const prevStream=editor.current().exportLayout.streams.find(s=>String(s.id)===row?.dataset.streamId);
        if(roleSel){
          const curRole=roleSel.value||prevStream?.role||'';
          const candidateName=renameStreamForDownmix(nameInput?.value||prevStream?.name||'',prevStream?.layout||nextLayout,nextLayout);
          const nextRole=normalizeGroupRole(curRole,nextLayout,candidateName);
          if(nextRole && nextRole!==curRole){
            roleSel.value=nextRole;
            if(prevStream?.role || roleSel.dataset.dirty==='1') roleSel.dataset.dirty='1';
            if(nameInput && nameInput.value && candidateName===nameInput.value && isDefaultStyleGroupName(nameInput.value, prevStream)){
              const effectiveLang=readRowAudioLang(langSel, langCustom, prevStream?.language||'') || (nextRole.endsWith('ME') ? 'zxx' : '');
              nameInput.value=defaultAudioGroupName({role:nextRole, layout:nextLayout, language:effectiveLang});
            }
          }
        }
        rerender();
      }
      else { refreshLiveOutputSummaryAndCards(); }
    }));
    document.querySelectorAll('.audio-output-name').forEach(input=>input.addEventListener('input',()=>{
      refreshLiveOutputSummaryAndCards();
    }));

    // 上下排序與拖曳排序
    document.querySelectorAll('.audio-output-move-up,.audio-output-move-down').forEach(btn=>{
      btn.addEventListener('click',()=>{
        const row=btn.closest('tr');
        const id=row?.dataset.streamId;
        if(!id) return;
        const current=editor.current();
        const nextList=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
        editor.setStreams(nextList);
        const isUp=btn.classList.contains('audio-output-move-up');
        const delta=isUp?-1:1;
        const idx=nextList.findIndex(s=>String(s.id)===String(id));
        const flipSnapshot={
          selector:'.audio-output-table tr[data-stream-id]',
          keyAttr:'streamId',
          rects:captureFlipRects('.audio-output-table tr[data-stream-id]','streamId'),
          movedKey:id,
        };
        if(editor.moveStream?.(idx>=0?idx:id,delta)){
          reopen({focusTarget:{streamId:id,selector:isUp?'.audio-output-move-up':'.audio-output-move-down',restoreButton:true},flipSnapshot});
        }
      });
    });
    let draggedStreamId=null;
    const outputTbody=document.querySelector('.audio-output-table tbody');
    if(outputTbody && !mp3Delivery){
      const clearRowIndicators=()=>outputTbody.querySelectorAll('tr').forEach(r=>r.classList.remove('is-drag-over','is-drop-before','is-drop-after'));
      const streamRowOrder=()=>[...outputTbody.querySelectorAll('tr[data-stream-id]')].map(r=>String(r.dataset.streamId||'')).filter(Boolean);
      outputTbody.querySelectorAll('tr[data-stream-id][draggable="true"]').forEach(row=>{
        row.addEventListener('dragstart',e=>{
          if(isTextEntry(e.target) || e.target?.closest?.('select,button,input')){ e.preventDefault(); return; }
          draggedStreamId=row.dataset.streamId;
          row.classList.add('is-dragging');
          outputTbody.classList.add('is-reordering');
          if(e.dataTransfer){ e.dataTransfer.effectAllowed='move'; e.dataTransfer.setData('text/plain',draggedStreamId); }
        });
        row.addEventListener('dragover',e=>{
          if(!draggedStreamId || row.dataset.streamId===draggedStreamId) return;
          e.preventDefault();
          if(e.dataTransfer) e.dataTransfer.dropEffect='move';
          const order=streamRowOrder();
          const fromIdx=order.indexOf(String(draggedStreamId));
          const targetIdx=order.indexOf(String(row.dataset.streamId));
          const rect=row.getBoundingClientRect();
          const preferAfter=rect.height>0 && Number.isFinite(e.clientY)
            ? e.clientY >= rect.top + rect.height/2
            : fromIdx < targetIdx;
          clearRowIndicators();
          row.classList.add('is-drag-over', preferAfter ? 'is-drop-after' : 'is-drop-before');
        });
        row.addEventListener('dragleave',e=>{
          if(!row.contains(e.relatedTarget)) row.classList.remove('is-drag-over','is-drop-before','is-drop-after');
        });
        row.addEventListener('drop',e=>{
          e.preventDefault();
          const targetId=row.dataset.streamId;
          const activeId=draggedStreamId;
          const rect=row.getBoundingClientRect();
          const dropAfter=row.classList.contains('is-drop-after') || (rect.height>0 && Number.isFinite(e.clientY) && e.clientY >= rect.top + rect.height/2);
          clearRowIndicators();
          outputTbody.classList.remove('is-reordering');
          if(!activeId || !targetId || activeId===targetId){ draggedStreamId=null; return; }
          const current=editor.current();
          const list=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
          const fromIdx=list.findIndex(s=>String(s.id)===String(activeId));
          const rawToIdx=list.findIndex(s=>String(s.id)===String(targetId));
          if(fromIdx<0 || rawToIdx<0 || fromIdx===rawToIdx){ draggedStreamId=null; return; }
          let insertIdx=dropAfter ? rawToIdx+1 : rawToIdx;
          if(fromIdx<insertIdx) insertIdx--;
          if(insertIdx===fromIdx){ draggedStreamId=null; return; }
          const flipSnapshot={
            selector:'.audio-output-table tr[data-stream-id]',
            keyAttr:'streamId',
            rects:captureFlipRects('.audio-output-table tr[data-stream-id]','streamId'),
            movedKey:activeId,
          };
          const [moved]=list.splice(fromIdx,1);
          list.splice(insertIdx,0,moved);
          editor.setStreams(list);
          draggedStreamId=null;
          reopen({flipSnapshot});
        });
        row.addEventListener('dragend',()=>{
          draggedStreamId=null;
          clearRowIndicators();
          outputTbody.classList.remove('is-reordering');
          outputTbody.querySelectorAll('tr').forEach(r=>r.classList.remove('is-dragging'));
        });
      });
    }

    // 衍生降混共存
    document.querySelectorAll('.audio-output-derive').forEach(btn=>{
      btn.addEventListener('click',()=>{
        const row=btn.closest('tr');
        const id=row?.dataset.streamId;
        const targetLayout=btn.dataset.derive;
        if(!id||!targetLayout) return;
        const current=editor.current();
        const nextList=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
        editor.setStreams(nextList);
        const idx=nextList.findIndex(s=>String(s.id)===String(id));
        if(editor.addDerivedDownmix?.(idx>=0?idx:id,targetLayout)){
          const added=editor.current().exportLayout.streams[idx+1];
          reopen({focusTarget:added?{streamId:added.id,selector:'.audio-output-name'}:null});
        }
      });
    });

    document.querySelectorAll('.audio-output-remove').forEach(button=>button.addEventListener('click',()=>{
      const row=button.closest('tr');
      const rows=[...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')];
      if(rows.length<=1){ showToast(`至少保留一組${streamLabel}。`); return; }
      const removedId=row?.dataset.streamId||null;
      const index=rows.indexOf(row),hadFocus=row?.contains(document.activeElement);
      row?.remove();
      if(mp3Delivery){
        const current=editor.current();
        editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
        reopen();
        return;
      }
      refreshLiveOutputSummaryAndCards({removedStreamId:removedId});
      const remaining=[...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')];
      remaining.forEach((streamRow,idx)=>{
        const numberCell=streamRow.querySelector('.audio-output-index');
        if(numberCell) numberCell.textContent=String(idx+1);
        const nameInput=streamRow.querySelector('.audio-output-name');
        if(nameInput) nameInput.setAttribute('aria-label',`${streamLabel} ${idx+1} 名稱`);
        streamRow.querySelector('.audio-output-layout')?.setAttribute('aria-label',`輸出 ${idx+1} 聲道格式`);
        streamRow.querySelectorAll('.audio-output-bus').forEach(select=>{
          select.setAttribute('aria-label',`輸出 ${idx+1} ${select.closest('label')?.querySelector('span')?.textContent||'聲道'}`);
        });
        const upBtn=streamRow.querySelector('.audio-output-move-up');
        if(upBtn) upBtn.disabled=idx===0;
        const dnBtn=streamRow.querySelector('.audio-output-move-down');
        if(dnBtn) dnBtn.disabled=idx>=remaining.length-1;
        const remBtn=streamRow.querySelector('.audio-output-remove');
        if(remBtn){
          remBtn.disabled=remaining.length<=1;
          remBtn.setAttribute('aria-label',`移除${streamLabel} ${idx+1}`);
          remBtn.title=remaining.length<=1?`至少保留一組${streamLabel}`:`移除此${streamLabel}`;
        }
      });
      if(hadFocus)(rows[index+1]||rows[index-1])?.querySelector('.audio-output-name')?.focus();
    }));
    document.getElementById('audioOutputAdd')?.addEventListener('click',()=>{
      const current=editor.current();
      editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
      editor.addStream();
      reopen({focusTarget:{streamId:editor.current().exportLayout.streams.at(-1)?.id,selector:'.audio-output-name'}});
    });
  },0);
}

function openOutputSettings(){
  const touchedSources = new Set();
  openOutputSettingsEditor(projectEditor({
    output: true,
    onBeforeRecord: () => ensureRoutedAudioSourcesAudible([...touchedSources]),
  }), null, { touchedSources });
}
function openDeliveryOutputSettings(spec,onBack=null,{deliveryFormat=null}={}){
  activeProjectEditor?.dismiss();
  if(deliveryFormat==='mp3') spec=normalizeDeliveryPresetAudio('mp3',spec);
  openOutputSettingsEditor(AudioRoutingModel.editDelivery(spec,{wav:deliveryFormat==='wav'}),onBack,{deliveryFormat,delivery:true});
}

const AudioRouting={openForClip,openForSource,openOutputSettings,openDeliveryOutputSettings,setBusCount};
if(typeof window!=='undefined'){
  window.AudioRouting=AudioRouting;
  window.addEventListener('audio-routing:open',event=>{
    const detail=event?.detail||{};
    if(detail.clipId) openForClip(detail.clipId);
    else if(detail.audioSourceId||detail.sourceId) openForSource(detail.audioSourceId||detail.sourceId);
  });
}

export { AudioRouting };
