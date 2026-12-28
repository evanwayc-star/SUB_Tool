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
import { LAYOUTS, MAX_AUDIO_BUSES, DELIVERY_PRESETS, layoutWidth, AudioRoutingModel, hasProtectedOtherAudioSources, resizeProjectAudioBuses, findLockedBusesInReduction } from './audio-routing-engine.js';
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
  normalizeAudioLanguage,
  normalizeGroupRole,
  uiChannelLabels,
  inferSourceGroupsFromMap,
  buildSourceGroupsFromPreset,
  sourceChannelGroupLabel,
  audioLanguageGroupMeta,
  groupAudioItemsByLanguage,
  shouldGroupAudioByLanguage,
} = audioGroups;

const PRESET_AUDIO_LANG_CODES = new Set(AUDIO_LANGUAGES.map(l => l.code));
function isCustomAudioLang(lang){
  const code = String(lang || '').trim();
  return !!code && code !== 'zxx' && !PRESET_AUDIO_LANG_CODES.has(code);
}
function audioLangOptionsHtml(language){
  const cur = String(language || '').trim();
  const isCustom = isCustomAudioLang(cur);
  const selectedVal = cur === 'zxx' ? '' : (isCustom ? '__custom__' : cur);
  return AUDIO_LANGUAGES.map(l =>
    `<option value="${escapeHTML(l.code)}"${l.code === selectedVal ? ' selected' : ''}>${escapeHTML(l.shortLabel || l.label)}</option>`
  ).join('') + `<option value="__custom__"${isCustom ? ' selected' : ''}>其他自己標注…</option>`;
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
function busShortLabel(buses, busId){
  const idx = buses.findIndex(b => String(b.id) === String(busId));
  return idx >= 0 ? `A${idx + 1}` : String(busId || '');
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
on('audio:sourceRegistered',({project,sourceId,channels,options})=>{
  if(State.audioProject===project && activeProjectEditor?.isActive()){
    const modal=activeRoutingModal;
    activeProjectEditor.registerSource(sourceId,channels,options,project);
    if(activeRoutingModal===modal && modal?.session?.isCurrent()) modal.rerender?.();
  }
});

function openRoutingModal(editor,title,html,buttons,opts={}){
  const {rerender,onUserDismiss,...modalOptions}=opts;
  activeRoutingModal?.session?.close?.({committed:true});
  const owner={editor,session:null,rerender};
  const owns=()=>activeRoutingModal===owner&&(owner.session?.isCurrent?.()??true);
  const cleanup=()=>{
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
function projectEditor({ output=false, label='設定輸出音訊聲道' }={}){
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
    record:message=>emit('history:record',message),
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

async function saveRouting(editor,modalSession,countInput,onBack,{allowBusReuse=false}={}){
  if(countInput&&!countInput.reportValidity()) return;
  const resize=countInput && countInput.valueAsNumber!==editor.current().buses.length;
  if(resize){
    if(!await setEditorBusCount(editor,countInput.valueAsNumber,modalSession)) return;
    if(!modalSession.isCurrent()||!editor.isActive()) return;
  }
  const result=editor.commit();
  if(!result.saved){
    if(resize) activeRoutingModal?.rerender?.();
    showAudioDialogError(result.error, { allowBusReuse });
    showToast(result.error);
    return;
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

function sourceGroupConfigHtml(sourceMap, routes, buses, projectStreams, { hasOtherRoutedSources = false, sourceName = '', autoSyncOnSave = false } = {}) {
  if (!routes.length) return '';
  const groups = inferSourceGroupsFromMap(sourceMap, { sourceName });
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
    const currentMapped = (group.channels || []).map(ch => {
      const r = routes.find(item => item.sourceStream === ch.sourceStream && item.sourceChannel === ch.sourceChannel);
      return r?.busIds?.[0] ? busShortLabel(buses, r.busIds[0]) : '';
    }).filter(Boolean);
    const currentLabel = !isEnabled && !currentMapped.length
      ? '暫不配置（不輸出）'
      : currentMapped.length === width && width > 0
        ? `目前：${currentMapped[0]}${width > 1 ? `–${currentMapped.at(-1)}` : ''}`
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
    if (buses.length >= width) {
      opts.push('<optgroup label="指派至專案連續 A 軌">');
      for (let start = 0; start + width <= buses.length; start++) {
        const slice = buses.slice(start, start + width).map(b => b.id);
        const label = width === 1 ? `A${start + 1}` : `A${start + 1} – A${start + width}`;
        opts.push(`<option value="${escapeHTML('buses:' + slice.join(','))}">${label}</option>`);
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
      const startIdx = Math.max(0, routeIndexForCoord(routes, g.channels?.[0]));
      const endIdx = Math.min(totalCh - 1, startIdx + width - 1);
      const maxStart = Math.max(0, totalCh - width);
      const startOpts = Array.from({ length: maxStart + 1 }, (_, i) => {
        const lbl = width === 1 ? `Ch ${i + 1}` : `Ch ${i + 1}–${i + width}`;
        return `<option value="${i}"${i === startIdx ? ' selected' : ''}>${lbl}</option>`;
      }).join('');
      const rangeInsufficient = startIdx + width > totalCh;
      const roleOpts = AUDIO_GROUP_ROLES.map(r =>
        `<option value="${r.role}"${r.role === g.role ? ' selected' : ''}>${escapeHTML(r.label)}</option>`
      ).join('');
      const isCustomLang = isCustomAudioLang(g.language);
      const langOpts = audioLangOptionsHtml(g.language);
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
      return `<tr data-sg-index="${gIdx}" data-sg-id="${escapeHTML(g.id)}" class="${isEnabled ? '' : 'is-skipped'}">
        <td class="audio-sg-enable-cell">
          <input type="checkbox" class="audio-sg-enable" aria-label="配置素材群組 ${gIdx + 1}（${escapeHTML(g.name || g.role)}）" title="${isEnabled ? '已勾選：會配置至專案音軌（取消勾選改為暫不配置）' : '暫不配置：保留此組定義但先不建立與輸出音軌'}"${isEnabled ? ' checked' : ''}>
        </td>
        <td>
          <div class="audio-sg-range-cell">
            <select class="audio-sg-start" aria-label="素材群組 ${gIdx + 1} 聲道範圍">${startOpts}</select>
            ${rangeInsufficient ? `<span class="audio-sg-warn" title="素材剩餘聲道不足 ${width} 軌">不足 ${width} 軌</span>` : `<span class="audio-sg-count">${endIdx - startIdx + 1} 軌</span>`}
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

  const appendBtnText = hasSkippedGroups
    ? `追加已勾選至專案後方（${enabledGroups.length} 組 / ${enabledChCount} 軌）`
    : '追加至專案後方';
  const syncBtnText = hasOtherRoutedSources
    ? (hasSkippedGroups
      ? `更新本素材專案軌（${enabledGroups.length} 組 / ${enabledChCount} 軌）`
      : '更新本素材專案軌（保留其他音檔）')
    : (hasSkippedGroups
      ? `套用已勾選至專案（${enabledGroups.length} 組 / ${enabledChCount} 軌）`
      : '套用至專案音軌（同步建立並配線）');
  const syncBtnTitle = hasOtherRoutedSources
    ? '只更新本素材的專案音軌與配線，完整保留其他獨立音檔的設定'
    : '只依本素材已勾選的編組建立專案音軌群組並完成配線；未勾選的編組保持未配線';

  return `<div class="audio-src-config-card">
    <div class="audio-sg-head">步驟 1 · 素材音訊編組配置（可只勾選目前要用的群組，其餘先保留暫不配置）</div>
    ${presetsHtml}
    ${batchBarHtml}
    <div class="audio-src-grp-wrap">
      <table class="audio-src-grp-table">
        <thead><tr><th scope="col" class="audio-sg-enable-col">配置</th><th scope="col">素材聲道範圍</th><th scope="col">群組角色</th><th scope="col">語言</th><th scope="col">群組名稱</th><th scope="col">送到專案音軌</th><th scope="col"><span class="sr-only">移除</span></th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    <div class="audio-sg-sync-bar">
      <button type="button" id="audioSourceGroupAdd" class="mini">＋ 新增素材群組</button>
      ${hasOtherRoutedSources && enabledGroups.length ? '<span class="audio-sg-multi-hint">獨立音檔保護：只會更新本素材的專案音軌，不會動到其他音檔的設定</span>' : ''}
      <span class="spacer"></span>
      <button type="button" id="audioAppendSourceGroupsToProject" class="mini${hasOtherRoutedSources ? ' is-recommended' : ''}" ${enabledGroups.length ? '' : 'disabled'} title="保留專案現有音軌，只將本素材已勾選的編組追加建立在專案後方並接線">${escapeHTML(appendBtnText)}</button>
      <button type="button" id="audioSyncSourceGroupsToProject" class="mini" ${enabledGroups.length ? '' : 'disabled'} title="${escapeHTML(syncBtnTitle)}">${escapeHTML(syncBtnText)}</button>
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
    const startIdx = Math.max(0, Math.min(Math.max(0, routes.length - 1), parseInt(row.querySelector('.audio-sg-start')?.value || '0', 10) || 0));
    const width = layoutWidth(layout);
    const slice = routes.slice(startIdx, startIdx + width).map(r => ({ sourceStream: r.sourceStream, sourceChannel: r.sourceChannel }));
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

function routeTableHtml(routes, buses, sourceMap = null, sourceName = '', { autoSyncOnSave = false, step2Open = true, showSkippedStep2 = false } = {}){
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
      <span>步驟 2 · 逐聲道細部對應（微調單聲道或 1 對多複製時再展開）</span>
      <span class="audio-step2-stats">${escapeHTML(statsText)}</span>
    </summary>
    ${skipToggleHtml}
    <div class="audio-route-table-wrap"><table class="audio-route-table">
      <thead><tr><th scope="col">來源聲道 / 素材編組</th><th scope="col">專案音訊軌</th><th scope="col">狀態</th></tr></thead><tbody>${rows}</tbody>
    </table></div>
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
  if(!editor){
    activeProjectEditor?.dismiss();
    routesForSource(source);
    editor=projectEditor({label:'設定素材音訊配置與配線：'+(source.name||'音訊來源')});
  }
  if(!editor.isActive()) return;
  const p=editor.current();
  const sourceMap=p.sourceMaps[sourceId];
  const routes=sourceMap?.channels||[];
  const state = uiState || {
    clearedRoutes: false,
    manualStep2Edit: false,
    manualTargetAssigned: false,
    groupsEdited: false,
    step2Open: null,
    showSkippedStep2: false,
    initialSelfBusIds: new Set(
      routes
        .filter(r => r && r.enabled !== false && Array.isArray(r.busIds))
        .flatMap(r => r.busIds.map(String))
    ),
  };
  const count=p.buses.length;
  const hasOtherRoutedSources=hasProtectedOtherAudioSources(p, sourceId);
  const countPresetsHtml=PROJECT_BUS_COUNT_PRESETS.map(n=>
    `<button class="audio-count-preset" type="button" data-count="${n}">${n}</button>`
  ).join('');
  const sourceName=source.name||'';
  const inferredGroups=inferSourceGroupsFromMap(sourceMap,{sourceName});
  const enabledGroups=inferredGroups.filter(g=>g.enabled!==false);
  const hasUnroutedEnabledGroups=enabledGroups.some(g=>
    (g.channels||[]).every(ch=>{
      const r=routes.find(item=>item.sourceStream===ch.sourceStream && item.sourceChannel===ch.sourceChannel);
      return !r || r.enabled===false || !r.busIds?.length;
    })
  );
  const autoSyncOnSave=Boolean(hasUnroutedEnabledGroups && !state.clearedRoutes && !state.manualStep2Edit);
  const step2Open=state.step2Open!=null ? state.step2Open : (inferredGroups.length===0);
  const modalSession=openRoutingModal(editor,'素材音訊配置與配線',
    `<div class="audio-route-dialog">
      <div class="audio-route-source"><b>${escapeHTML(sourceName||'未命名音訊來源')}</b><span>勾選目前要配置的聲道編組並確認語言，直接按「儲存配線」即自動建立專案音軌並完成配線；未勾選的組別保持暫不配置，日後可隨時再啟用。</span></div>
      ${sourceGroupConfigHtml(sourceMap, routes, p.buses, p.exportLayout?.streams, { hasOtherRoutedSources, sourceName, autoSyncOnSave })}
      <div class="audio-bus-count"><label>專案音訊軌數
        <input id="audioBusCount" type="number" min="0" max="${MAX_AUDIO_BUSES}" required value="${count}">
      </label><button id="audioBusCountApply" type="button">套用</button>
        ${countPresetsHtml}
      </div>
      <div class="audio-route-actions"><button id="audioRouteAuto" type="button">自動順序對應</button><button id="audioRouteClear" type="button">清除這個來源的配線</button><button id="audioRouteOutput" type="button">主專案音軌設定…</button></div>
      <div class="audio-dialog-error" id="audioRouteError" role="alert" hidden></div>
      ${routeTableHtml(routes,p.buses,sourceMap,sourceName,{autoSyncOnSave,step2Open,showSkippedStep2:state.showSkippedStep2})}
    </div>`,
    [{label:'儲存配線',primary:true,enterDefault:true,act:()=>{
      syncRouteDraftFromDialog(editor,sourceId);
      const countInput=document.getElementById('audioBusCount');
      const countManuallyEdited=Boolean(countInput && countInput.dataset.userEdited==='1');
      if(!state.clearedRoutes && !state.manualStep2Edit && !state.manualTargetAssigned && !countManuallyEdited){
        const curP=editor.current();
        const curMap=curP.sourceMaps?.[sourceId];
        const curRoutes=curMap?.channels||[];
        const curGroups=inferSourceGroupsFromMap(curMap,{sourceName});
        const curEnabled=curGroups.filter(g=>g.enabled!==false);
        const needAutoSync=curEnabled.some(g=>
          (g.channels||[]).every(ch=>{
            const r=curRoutes.find(item=>item.sourceStream===ch.sourceStream && item.sourceChannel===ch.sourceChannel);
            return !r || r.enabled===false || !r.busIds?.length;
          })
        );
        if(needAutoSync || state.groupsEdited){
          const otherProtected=hasProtectedOtherAudioSources(curP, sourceId);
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
      return saveRouting(editor,modalSession,countInput);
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
      const curMap=editor.current().sourceMaps?.[sourceId];
      return inferSourceGroupsFromMap(curMap,{sourceName});
    };
    const commitSourceGroupsFromDom=({ rebuild = false } = {})=>{
      const cur=editor.current();
      const curMap=cur.sourceMaps?.[sourceId];
      const curRoutes=curMap?.channels||[];
      const existing=inferSourceGroupsFromMap(curMap,{sourceName});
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
    document.querySelectorAll('.audio-sg-start,.audio-sg-layout,.audio-sg-chorder').forEach(sel=>{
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
        state.manualTargetAssigned=true;
        if(grp.enabled===false){
          const copy={...grp};
          delete copy.enabled;
          nextGroups[idx]=copy;
          editor.setSourceGroups(sourceId,nextGroups);
        }
        const targets=val.replace(/^buses:/,'').split(',').filter(Boolean);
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
      const res=editor.syncSourceGroupsToProject(sourceId,{mode:'append',sourceName});
      if(res && !res.ok){ showToast(res.error,'error'); return; }
      state.groupsEdited=false;
      const updatedRoutes=editor.current().sourceMaps?.[sourceId]?.channels||[];
      for(const r of updatedRoutes){
        if(r&&r.enabled!==false&&Array.isArray(r.busIds)) for(const b of r.busIds) state.initialSelfBusIds?.add(String(b));
      }
      if(res?.alreadyRouted){ showToast('已勾選的素材編組皆已完成專案配線'); rerender(); return; }
      showToast(`已將 ${res?.count||0} 組已勾選編組追加至專案音軌並完成配線`);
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
    document.getElementById('audioRouteOutput')?.addEventListener('click',()=>{ sync(); const child=editor.output(); if(child) openOutputSettingsEditor(child,rerender); });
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

function outputRowHtml(stream,index,buses=project().buses,delivery=false,streamLabel='輸出音軌',totalStreams=1,mp3Delivery=false){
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
  const langOpts=audioLangOptionsHtml(language);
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
    const label=width===1?busName(bus,busIndex):`${busName(bus,busIndex)} – ${busName(end,busIndex+width-1)}`;
    return `<option value="${escapeHTML(bus.id)}" ${String(bus.id)===String(firstId)?'selected':''}>${escapeHTML(label)}</option>`;
  })].join('');
  const channelNames=uiChannelLabels(layout, channelOrder);
  const assignments=delivery?`<div class="audio-output-channels">${channelNames.map((name,channel)=>{
    const selected=String(stream.busIds?.[channel]||'');
    const options=['<option value="">— 未指定 —</option>',...buses.map((bus,busIndex)=>
      `<option value="${escapeHTML(bus.id)}" ${String(bus.id)===selected?'selected':''}>${escapeHTML(`A${busIndex+1} · ${busName(bus,busIndex)}`)}</option>`)].join('');
    return `<label><span>${escapeHTML(name)}</span><select class="audio-output-bus" data-channel="${channel}" aria-label="輸出 ${index+1} ${escapeHTML(name)}">${options}</select></label>`;
  }).join('')}</div>`:`<select class="audio-output-start" aria-label="輸出 ${index+1} 的專案音軌">${busOpts}</select>`;
  const streamName=String(stream.name||'');
  const soleStream = totalStreams <= 1;
  const langMeta = audioLanguageGroupMeta(language, role);
  return `<tr data-stream-id="${escapeHTML(stream.id)}" data-lang-group="${escapeHTML(langMeta.key)}" style="--lang-color:${langMeta.color}"${!soleStream && !mp3Delivery ? ' draggable="true"' : ''}>
    <td data-label="${streamLabel}">
      <div class="audio-output-stream">
        ${!soleStream && !mp3Delivery ? '<span class="audio-output-drag" title="拖曳調整輸出順序" aria-hidden="true">⠿</span>' : ''}
        <span class="audio-output-index">${index+1}</span>
        <input class="audio-output-name" aria-label="${streamLabel} ${index+1} 名稱" value="${escapeHTML(streamName)}" placeholder="${streamLabel}名稱">
      </div>
      <div class="audio-output-meta-row">
        <select class="audio-output-role" data-dirty="0" aria-label="${streamLabel} ${index+1} 角色" title="音軌群組角色（含 HI / VI-N 輔助標記）">${roleOpts}</select>
        <select class="audio-output-lang" data-dirty="0" aria-label="${streamLabel} ${index+1} 語言" title="影片發音語言標註（自動寫入封裝 language metadata）">${langOpts}</select>
      </div>
      <input type="text" class="audio-output-lang-custom" aria-label="${streamLabel} ${index+1} 其他自訂發音語言" value="${escapeHTML(customLangVal)}" placeholder="輸入發音語言（如：日語、韓語）"${isCustomLang?'':' hidden'}>
    </td>
    <td data-label="聲道格式">
      <select class="audio-output-layout" aria-label="輸出 ${index+1} 聲道格式">${layoutOpts}</select>
      ${chOrderHtml}
      ${deriveButtonsHtml(stream, delivery, mp3Delivery)}
    </td>
    <td data-label="${delivery?'輸出聲道 ← 專案音軌':'專案音軌'}">${assignments}</td>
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

function deliveryLanguageFilterHtml(projectStreams, delivery, mp3Delivery){
  if(!delivery || mp3Delivery) return '';
  const sourceStreams=Array.isArray(projectStreams)?projectStreams:[];
  const langs=[...new Set(sourceStreams.map(s=>String(s?.language||'')).filter(code=>code && code!=='zxx'))];
  if(!langs.length) return '';
  const hasMe=sourceStreams.some(s=>String(s?.role||'').endsWith('ME')||s?.language==='zxx');
  const btns=langs.map(code=>
    `<button type="button" class="mini audio-lang-filter-btn" data-lang="${escapeHTML(code)}">僅 ${escapeHTML(audioLanguageLabel(code))}</button>`
  ).join('');
  return `<div class="audio-delivery-lang-filter">
    <span class="audio-lang-filter-label">依語言快速篩選專案群組：</span>
    <button type="button" class="mini audio-lang-filter-btn" data-lang="__all__">全部群組</button>
    ${btns}
    ${hasMe?'<label class="audio-lang-me-chk"><input type="checkbox" id="audioLangKeepMe" checked> 保留 M&amp;E (國際音)</label>':''}
  </div>`;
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

function openOutputSettingsEditor(editor,onBack=null,{deliveryFormat=null,delivery=false,focusTarget=null}={}){
  if(!editor.isActive()) return;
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
  const showLangSections=!mp3Delivery && shouldGroupAudioByLanguage(streams);
  const langBuckets=showLangSections ? groupAudioItemsByLanguage(streams) : [];
  const hasMultiSourceLangCandidates=!delivery && Object.values(p.sourceMaps||{}).some(map=>
    Array.isArray(map?.groups) && map.groups.some(g=>g && g.enabled!==false && g.language)
  );
  const showLangBar=showLangSections || hasMultiSourceLangCandidates;
  const projectLangSummaryHtml=showLangBar
    ? `<div class="audio-project-lang-bar">
        <span class="audio-lang-filter-label">發音語言分組：</span>
        <div class="audio-project-lang-pills">${showLangSections
          ? langBuckets.map(b=>
              `<span class="audio-project-lang-pill" style="--lang-color:${b.color}"><span class="audio-lang-dot" style="background:${b.color}" aria-hidden="true"></span>${escapeHTML(b.label)} <b>${b.items.length}組 · ${b.channelCount}軌</b></span>`
            ).join('')
          : '<span class="audio-project-lang-pill">偵測到多語素材，可一鍵依發音語言分類建立與排列專案音軌</span>'
        }</div>
        ${!delivery ? `<button type="button" id="audioOutputGroupByLang" class="mini" title="依發音語言拆分共用音軌、補齊語言標記並集中排列">${showLangSections ? '依發音語言分類排列' : '依發音語言分類配置'}</button>` : ''}
      </div>`
    : '';
  let rows='';
  if(streams.length){
    let prevLangKey=null;
    const rowParts=[];
    streams.forEach((stream,index)=>{
      if(showLangSections){
        const role=normalizeGroupRole(stream.role, stream.layout, stream.name, stream.disposition);
        const meta=audioLanguageGroupMeta(stream.language, role);
        if(meta.key!==prevLangKey){
          prevLangKey=meta.key;
          let runCount=0, runCh=0;
          for(let j=index;j<streams.length;j++){
            const sr=normalizeGroupRole(streams[j].role, streams[j].layout, streams[j].name, streams[j].disposition);
            if(audioLanguageGroupMeta(streams[j].language, sr).key!==meta.key) break;
            runCount++;
            runCh+=Array.isArray(streams[j].busIds)&&streams[j].busIds.length ? streams[j].busIds.length : layoutWidth(streams[j].layout);
          }
          rowParts.push(`<tr class="audio-output-lang-divider" data-lang-divider="${escapeHTML(meta.key)}" style="--lang-color:${meta.color}"><td colspan="4"><span class="audio-lang-dot" style="background:${meta.color}" aria-hidden="true"></span><b>${escapeHTML(meta.label)}</b><span class="audio-lang-div-meta">${runCount} 組 · ${runCh} 軌</span></td></tr>`);
        }
      }
      rowParts.push(outputRowHtml(stream,index,p.buses,delivery,streamLabel,streams.length,mp3Delivery));
    });
    rows=rowParts.join('');
  }else{
    rows='<tr><td colspan="4" class="audio-route-empty">尚無可輸出的專案音訊軌。</td></tr>';
  }
  const previousPresets=activeRoutingModal?.editor===editor && document.querySelector('.audio-output-presets');
  const presetsOpen=previousPresets ? previousPresets.open : !(window.matchMedia?.('(max-width:620px), (max-height:760px)')?.matches);
  const matchesPreset = preset => preset.streams.length === streams.length
    && preset.streams.every((spec, idx) => streams[idx]?.layout === spec.layout);
  const allMonoActive = streams.length === p.buses.length && streams.length > 0 && streams.every(s => s.layout === 'mono');
  const presetBtn = preset => {
    let cls = 'audio-delivery-preset';
    if(preset.id === '6-downmix-20') cls += ' preset-downmix';
    else if(preset.label.includes('ME')) cls += ' preset-me';
    else if(preset.label.includes('雙語') || preset.label.includes('多語')) cls += ' preset-bi';
    const isActive = matchesPreset(preset);
    if(isActive) cls += ' is-active';
    return `<button class="${cls}" type="button" data-preset="${preset.id}" aria-pressed="${isActive}" title="${escapeHTML(preset.streams.map(stream=>stream.name).join(' + '))}">${escapeHTML(preset.label)}</button>`;
  };
  const presetById = id => DELIVERY_PRESETS.find(item => item.id === id);
  const presetGroups = [
    {
      title: '基礎 / 2.0 / 2.1 / 無障礙',
      extra: `<button id="audioOutputAllMono" class="${allMonoActive?'is-active':''}" type="button" aria-pressed="${allMonoActive}">全部專案音軌（Mono）</button>`,
      ids: ['2-fm', '2-me', '3-21-fm', '4-me', '4-bi', '4-fm-hi-vin'],
    },
    {
      title: '5.1 / 7.1 環繞與降混',
      ids: ['6-fm', '6-downmix-20', '8-fm', '8-fm-rev', '8-71-fm', '10-71-20'],
    },
    {
      title: '多語 / ME / 無障礙交付',
      ids: ['6-bi-me', '10-me', '10-hi-vin', '12-bi', '16-bi', '18-bi-me'],
    },
  ];
  const presetGroupsHtml = presetGroups.map(group => {
    const btns = (group.extra || '') + group.ids.map(presetById).filter(Boolean).map(presetBtn).join('');
    return `<div class="audio-preset-group"><span class="audio-preset-group-label">${group.title}</span><div class="audio-delivery-presets">${btns}</div></div>`;
  }).join('');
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
  const projectDefaultStreams=State.audioProject?.exportLayout?.streams||[];
  const langFilterHtml=deliveryLanguageFilterHtml(projectDefaultStreams, delivery, mp3Delivery);
  const packagingHtml=deliveryPackagingHtml(p, deliveryFormat, delivery);

  const modalSession=openRoutingModal(editor,delivery?(mp3Delivery?'MP3 輸出音軌設定':wavDelivery?'WAV 輸出音軌設定':'輸出檔案音軌設定'):'主專案音軌設定',
    `<div class="audio-output-dialog${delivery?' is-delivery':' is-project'}">
      <div class="audio-route-help">${outputHelp}</div>
      ${delivery?`<div class="audio-bus-count">主專案可用音軌：<strong>${p.buses.length}</strong>${!mp3Delivery && projectDefaultStreams.length?' <button id="audioDeliveryResetToProject" type="button" class="mini">重設為專案群組</button>':''}</div>`:`<div class="audio-bus-count"><label>專案音訊軌數
        <input id="audioOutputBusCount" type="number" min="0" max="${MAX_AUDIO_BUSES}" required value="${p.buses.length}">
      </label><button id="audioOutputBusApply" type="button">套用</button>
        ${countPresetsHtml}
      </div>`}
      ${packagingHtml}
      ${langFilterHtml}
      ${projectLangSummaryHtml}
      ${mp3Delivery ? chooseMp3Stream : `<details class="audio-output-presets"${presetsOpen?' open':''}><summary>${delivery?'輸出配置範本':'預設輸出配置範本'}</summary><div class="audio-preset-groups">${presetGroupsHtml}</div></details>`}
      <div class="audio-output-table-wrap"><table class="audio-output-table"><thead><tr><th scope="col">${streamLabel} / 角色與語言</th><th scope="col">聲道格式</th><th scope="col">${delivery?'輸出聲道 ← 專案音軌':'專案音軌'}</th><th scope="col">順序</th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="audio-dialog-error" id="audioOutputError" role="alert" hidden></div>
      ${downmixNote}
      ${mp3Delivery ? '' : `<div class="audio-output-actions"><button id="audioOutputAdd" type="button">新增${wavDelivery?' WAV 聲道群組':'輸出音軌群組'}</button></div>`}
    </div>`,
    [{label:'儲存輸出設定',primary:true,enterDefault:true,act:()=>{
      const current=editor.current();
      const nextStreams=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
      const problem=(mp3Delivery || deliveryFormat==='xdcam-hd50') && deliveryPresetAudioProblem(deliveryFormat,{streams:nextStreams});
      if(problem){ showAudioDialogError(problem,{allowBusReuse:delivery}); showToast(problem); return; }
      editor.setStreams(nextStreams);
      return saveRouting(editor,modalSession,document.getElementById('audioOutputBusCount'),onBack,{allowBusReuse:delivery});
    }},{label:onBack?(delivery?'取消修改並返回匯出清單':'取消修改並返回配線'):'取消',act:()=>{
      if(onBack){ editor.cancel(); closeModal({committed:true}); onBack({saved:false}); }
      else closeModal();
    }}],{width:'960px',closeOnBackdrop:!delivery,onUserDismiss:delivery&&onBack?()=>onBack({saved:false}):null,rerender:()=>openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery})});
  setTimeout(()=>{
    if(!modalSession.isCurrent()||!editor.isActive()) return;
    if(focus){
      const row=focus.streamId?[...document.querySelectorAll('.audio-output-table tr[data-stream-id]')].find(node=>node.dataset.streamId===focus.streamId):null;
      const field=row?.querySelector(focus.selector)||document.getElementById(focus.id);
      if(isTextEntry(field)) field.focus({preventScroll:true});
      else if(focus.restoreButton && row){
        const fallback=(field && !field.disabled) ? field : row.querySelector('.audio-output-move-up:not(:disabled), .audio-output-move-down:not(:disabled)');
        fallback?.focus?.({preventScroll:true});
      }
    }
    const rerender=()=>{
      const current=editor.current();
      editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
      openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
    };
    const countInput=document.getElementById('audioOutputBusCount');
    document.getElementById('audioMp3Stream')?.addEventListener('change',event=>{
      if(event.target.value==='') return;
      const current=editor.current();
      const stream=outputStreamsFromDialog(current.buses,current.exportLayout.streams).find(item=>item.id===event.target.value);
      if(!stream) return;
      editor.setStreams([stream]);
      openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
    });
    document.getElementById('audioProresMode')?.addEventListener('change',event=>{
      editor.setProresAudioMode?.(event.target.value);
    });
    document.getElementById('audioWavPackagingMode')?.addEventListener('change',event=>{
      editor.setWavPackagingMode?.(event.target.value);
    });
    document.getElementById('audioDeliveryResetToProject')?.addEventListener('click',()=>{
      if(!projectDefaultStreams.length) return;
      editor.setStreams(structuredClone(projectDefaultStreams));
      openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
    });
    document.getElementById('audioOutputGroupByLang')?.addEventListener('click',()=>{
      const current=editor.current();
      editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
      const changed = editor.organizeProjectByLanguage ? editor.organizeProjectByLanguage() : editor.groupStreamsByLanguage?.();
      if(changed){
        showToast('已依發音語言分類配置並排列專案音軌');
        openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
      }else{
        showToast('目前專案音軌已依發音語言分類完成');
      }
    });
    document.querySelectorAll('.audio-lang-filter-btn').forEach(btn=>{
      btn.addEventListener('click',()=>{
        const targetLang=btn.dataset.lang;
        const keepMe=!!document.getElementById('audioLangKeepMe')?.checked;
        let next;
        if(targetLang==='__all__'){
          next=structuredClone(projectDefaultStreams);
        }else{
          next=structuredClone(projectDefaultStreams).filter(s=>{
            const isMe=String(s?.role||'').endsWith('ME')||s?.language==='zxx';
            if(isMe) return keepMe;
            return String(s?.language||'')===targetLang;
          });
        }
        if(!next.length){ showToast('沒有符合此語言篩選條件的音軌群組'); return; }
        editor.setStreams(next);
        openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
      });
    });
    const applyCount=async value=>{
      const current=editor.current();
      editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
      if(await setEditorBusCount(editor,value,modalSession)) openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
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
    document.getElementById('audioOutputAllMono')?.addEventListener('click',()=>{
      if(!editor.allMono()) return;
      openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
    });
    document.querySelectorAll('.audio-delivery-preset').forEach(button=>button.addEventListener('click',()=>{
      const preset=DELIVERY_PRESETS.find(item=>item.id===button.dataset.preset);
      if(!preset) return;
      const result=editor.preset(preset);
      if(result?.error){ showAudioDialogError(result.error,{allowBusReuse:delivery}); showToast(result.error); return; }
      if(!result) return;
      openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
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
        const current=editor.current();
        editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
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
        const current=editor.current();
        editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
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
      else { const current=editor.current(); editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams)); }
    }));
    document.querySelectorAll('.audio-output-name').forEach(input=>input.addEventListener('input',()=>{
      const current=editor.current(); editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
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
        if(editor.moveStream?.(idx>=0?idx:id,delta)){
          openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery,
            focusTarget:{streamId:id,selector:isUp?'.audio-output-move-up':'.audio-output-move-down',restoreButton:true}});
        }
      });
    });
    let draggedStreamId=null;
    const outputTbody=document.querySelector('.audio-output-table tbody');
    if(outputTbody && !mp3Delivery){
      outputTbody.querySelectorAll('tr[data-stream-id][draggable="true"]').forEach(row=>{
        row.addEventListener('dragstart',e=>{
          if(isTextEntry(e.target) || e.target?.closest?.('select,button,input')){ e.preventDefault(); return; }
          draggedStreamId=row.dataset.streamId;
          row.classList.add('is-dragging');
          if(e.dataTransfer){ e.dataTransfer.effectAllowed='move'; e.dataTransfer.setData('text/plain',draggedStreamId); }
        });
        row.addEventListener('dragover',e=>{
          if(!draggedStreamId || row.dataset.streamId===draggedStreamId) return;
          e.preventDefault();
          if(e.dataTransfer) e.dataTransfer.dropEffect='move';
          row.classList.add('is-drag-over');
        });
        row.addEventListener('dragleave',()=>row.classList.remove('is-drag-over'));
        row.addEventListener('drop',e=>{
          e.preventDefault();
          row.classList.remove('is-drag-over');
          const targetId=row.dataset.streamId;
          if(!draggedStreamId || !targetId || draggedStreamId===targetId) return;
          const current=editor.current();
          const list=outputStreamsFromDialog(current.buses,current.exportLayout.streams);
          const fromIdx=list.findIndex(s=>String(s.id)===String(draggedStreamId));
          const toIdx=list.findIndex(s=>String(s.id)===String(targetId));
          if(fromIdx<0 || toIdx<0 || fromIdx===toIdx) return;
          const [moved]=list.splice(fromIdx,1);
          list.splice(toIdx,0,moved);
          editor.setStreams(list);
          draggedStreamId=null;
          openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
        });
        row.addEventListener('dragend',()=>{
          draggedStreamId=null;
          outputTbody.querySelectorAll('tr').forEach(r=>r.classList.remove('is-dragging','is-drag-over'));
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
          openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery,
            focusTarget:added?{streamId:added.id,selector:'.audio-output-name'}:null});
        }
      });
    });

    document.querySelectorAll('.audio-output-remove').forEach(button=>button.addEventListener('click',()=>{
      const row=button.closest('tr');
      const rows=[...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')];
      if(rows.length<=1){ showToast(`至少保留一組${streamLabel}。`); return; }
      const index=rows.indexOf(row),hadFocus=row?.contains(document.activeElement);
      row?.remove();
      document.querySelectorAll('.audio-output-table tbody tr.audio-output-lang-divider').forEach(div=>{
        const next=div.nextElementSibling;
        if(!next || next.classList.contains('audio-output-lang-divider')) div.remove();
      });
      const current=editor.current();
      editor.setStreams(outputStreamsFromDialog(current.buses,current.exportLayout.streams));
      if(mp3Delivery){
        openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery});
        return;
      }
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
      openOutputSettingsEditor(editor,onBack,{deliveryFormat,delivery,
        focusTarget:{streamId:editor.current().exportLayout.streams.at(-1)?.id,selector:'.audio-output-name'}});
    });
  },0);
}

function openOutputSettings(){
  openOutputSettingsEditor(projectEditor({output:true}));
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
