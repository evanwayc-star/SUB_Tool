/* ==============================================================================
   SUB Tool — Module Architecture Protection ("src/mixer.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作。
   專業級 DAW 調音台通道條 (Channel Strip)，支援 64 軌群組分區摺疊、廣播級監聽群組切換
   （單選／Ctrl 疊聽／LFE 開關／Mono Check／跟隨字幕語言）、單聲道 bus 電平表、
   Peak Hold、Clipping 削波指示與推子 dB 刻度。
============================================================================== */
/* SUB Tool — 專案音訊軌混音器（A1…A64 bus ＋ 群組分區與監聽控制） */
import { $ } from './dom.js';
import { escapeHTML } from './util.js';
import { State, IS_DESKTOP, DESK, saveConfig } from './state.js';
import { Media } from './media.js';
import { emit, on } from './events.js';
import { showToast, promptModal, keepPanelInViewport, togglePanel, closePanel } from './ui.js';
import { History } from './history.js';
import { Project } from './project.js';
import { beginTimelineTrackEdit } from './timeline-edit-transaction.js';
import { resolveSubtitleTrackMeta } from './subtitle-groups.js';
import { AudioRoutingModel } from './audio-routing-engine.js';
import audioGroups from '../shared/audio-groups.cjs';

const {
  audioLanguageInfo,
  computeProjectMonitorMap,
  formatAudioGroupName,
  normalizeMonitorState,
  uiChannelLabels,
  normalizeAudioLanguage,
  groupAudioItemsByLanguage,
  shouldGroupAudioByLanguage,
  inferSourceGroupsFromMap,
  formatDistinctiveSourceName,
} = audioGroups;

function projectBuses(){
  return Array.isArray(State.audioProject?.buses) ? State.audioProject.buses : [];
}
function projectGroups(){
  return Array.isArray(State.audioProject?.exportLayout?.streams) ? State.audioProject.exportLayout.streams : [];
}
function currentMonitor(){
  return normalizeMonitorState(State.audioProject?.monitor, projectGroups());
}
function ensureProjectMonitor(){
  if(!State.audioProject || typeof State.audioProject !== 'object') return normalizeMonitorState(null, []);
  const groups = projectGroups();
  const normalized = normalizeMonitorState(State.audioProject.monitor, groups);
  State.audioProject.monitor = normalized;
  return normalized;
}
function busLabel(bus,index){ return `A${index+1}`; }
function busName(bus,index){ return bus?.name||busLabel(bus,index); }
function busVolume(bus){ return Math.max(0,Math.min(4.0,Number(bus?.volume==null?1:bus.volume)||0)); }
function groupVolume(group){ return Math.max(0,Math.min(4.0,Number(group?.volume==null?1:group.volume)||0)); }
const MAX_FADER_DB = 20 * Math.log10(4);
function volumeFromDb(db){
  // Preserve small, nonzero gains so 0.5 dB wheel steps remain reversible near
  // the bottom. Only the floor itself means silence; tolerate rounding noise.
  if(db <= -60 + 0.0001) return 0;
  const volume=Math.min(4,Math.pow(10,Math.min(MAX_FADER_DB,db)/20));
  return Number(volume.toFixed(volume<0.01?8:4));
}

// 音柱、峰值保持與刻度共用 -60…0 dBFS 的位置，不能將不等距 dB 等距排列。
const METER_FLOOR_DB = -60;
const METER_TICKS_DB = [0, -3, -6, -12, -24, -36, -48, METER_FLOOR_DB];
function meterHeight(db){
  return Math.max(0, Math.min(100, (db - METER_FLOOR_DB) / -METER_FLOOR_DB * 100));
}

/**
 * 將增益值 (0~4) 換算為分貝字串 (dB)
 */
function volumeToDbText(volume) {
  if (!volume || volume <= 0) return '-∞ dB';
  const db = 20 * Math.log10(volume);
  if (Math.abs(db) < 0.05) return '0.0 dB';
  return (db > 0 ? '+' : '') + db.toFixed(1) + ' dB';
}

/**
 * 將電平值 (0~1+) 換算為電平表分貝讀數
 */
function levelToDbText(level) {
  if (!level || level <= 1e-4) return '-∞';
  const db = 20 * Math.log10(level);
  if (db > 0) return '+' + db.toFixed(1);
  return db.toFixed(1);
}

/* 混音器檢視模式：是否僅顯示目前監聽群組（64 軌專案極為實用） */
let _filterOnlyMonitored = false;
/* 桌面版獨立 OS 視窗狀態：彈出後主視窗內 #mixerPanel 關閉，由主行程 mixerWindow 承載 */
let _detachedMixerOpen = false;

function mixerDeskBridge(){
  return (typeof window !== 'undefined' && window.subtool) || DESK || null;
}
function isMixerVisible(){
  return Boolean($('mixerPanel')?.classList.contains('show')) || _detachedMixerOpen;
}
function syncMixerToggleExpanded(){
  const open = isMixerVisible();
  if (typeof document === 'undefined') return;
  document.querySelectorAll('[data-act="mixer"]').forEach(btn => {
    btn.setAttribute('aria-expanded', String(open));
    btn.classList.toggle('sub-active', open);
  });
}

/* bus 提交後通知下游；音量預覽由 track edit 的 onApply 只套增益。
   事件的訂閱端與來由見 docs/技術架構說明.md §5 的事件表。 */
function notifyBusChange(bus,field,value){
  emit('audio:busChanged',{busId:bus?.id,bus,field,value});
}
function notifyMonitorChange(){
  Media.applyGains();
  refreshBusViews();
  emit('timeline:invalidate');
}
function recordBusHistory(action,bus,index){ emit('history:record',`${action}：${busLabel(bus,index)}`); }
function refreshBusViews(){
  renderAudioTracks();
}

const volumeEdits = new Map();
const _busWheelOwners = new WeakMap();
const _groupWheelOwners = new WeakMap();
function captureBusOwnership(bus, element=null){
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  return ()=>ownsWorkspace() && State.audioProject?.buses?.includes(bus) && (!element || element.isConnected);
}
function captureGroupOwnership(group){
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  return ()=>ownsWorkspace() && projectGroups().includes(group);
}
function beginBusVolumeEdit(bus,index,element=null,label='調整音訊軌音量',{onCancel=null}={}){
  const owns=captureBusOwnership(bus,element);
  if(!owns()) return null;
  volumeEdits.get(bus)?.cancel();
  const edit=beginTimelineTrackEdit({kind:'audio',index,target:bus,field:'volume',
    label:`${label}：${busLabel(bus,index)}`,onApply:()=>Media.applyGains(),
    beginPreview:targets=>History.beginPreview(targets,owns,()=>{session.cancel();refreshBusViews();})});
  let active=true;
  const finish=()=>{active=false;if(volumeEdits.get(bus)===session) volumeEdits.delete(bus);};
  const session={element,
    preview:value=>active && edit.preview(value),
    commit(value){
      if(!active) return false;
      const changed=edit.commit(value);finish();
      if(changed) notifyBusChange(bus,'volume',bus.volume);
      return changed;
    },
    cancel(){
      if(!active) return false;
      const restored=edit.cancel();
      finish();
      onCancel?.();
      return restored;
    },
  };
  volumeEdits.set(bus,session);
  return session;
}
function cancelVolumeEdits(container=null){
  for(const edit of [...volumeEdits.values()]) if(!container || container.contains(edit.element)) edit.cancel();
}
if(typeof window!=='undefined') window.addEventListener('blur',()=>{
  if(!volumeEdits.size) return;
  const visible=[...volumeEdits.values()].some(edit=>edit.element?.isConnected);
  cancelVolumeEdits();if(visible) refreshBusViews();
});
function bindVolumeRange(input,bus,index,display){
  const owns=captureBusOwnership(bus,input);
  let edit=null;
  const begin=()=>{if(!edit && owns()) edit=beginBusVolumeEdit(bus,index,input);return edit;};
  input.addEventListener('pointerdown',event=>{event.stopPropagation();begin();});
  input.addEventListener('mousedown',event=>{event.stopPropagation();begin();});
  input.addEventListener('pointercancel',()=>{if(edit){edit.cancel();edit=null;display();}});
  input.addEventListener('focus',begin);
  input.oninput=()=>{if(begin()?.preview(+input.value/100)) display();};
  input.addEventListener('change',()=>{
    const changed=begin()?.commit(+input.value/100);edit=null;
    if(changed) refreshBusViews();
  });
  input.addEventListener('blur',()=>{if(edit){edit.cancel();edit=null;display();}});
  input.addEventListener('keydown',event=>{
    if(event.key!=='Escape') return;
    event.preventDefault();
    event.stopPropagation();
    edit?.cancel();edit=null;display();
  });
}

function bindBusRow(row,bus,index){
  const owns=captureBusOwnership(bus,row);
  const mute=row.querySelector('.mute');
  const solo=row.querySelector('.solo');
  const volume=row.querySelector('input[type=range]');
  mute.onclick=()=>{
    if(!owns()) return;
    bus.muted=!bus.muted;
    notifyBusChange(bus,'muted',bus.muted);
    recordBusHistory(bus.muted?'靜音音訊軌':'取消靜音音訊軌',bus,index);
    refreshBusViews();
  };
  solo.onclick=()=>{
    if(!owns()) return;
    bus.solo=!bus.solo;
    notifyBusChange(bus,'solo',bus.solo);
    recordBusHistory(bus.solo?'獨奏音訊軌':'取消獨奏音訊軌',bus,index);
    refreshBusViews();
  };
  bindVolumeRange(volume,bus,index,()=>{
    volume.value=String(busVolume(bus)*100);
    volume.title='音量 '+volume.value+'% ('+volumeToDbText(bus.volume)+')';
  });
  volume.addEventListener('dblclick', async () => {
    if(!owns()) return;
    const edit=beginBusVolumeEdit(bus,index,volume,'設定音訊軌音量');
    const initial=volumeToDbText(busVolume(bus));
    const input = await promptModal(`${busLabel(bus,index)} 音量`, '輸入目標 dB（-6、0、2）；相對增減用 +2、+=1.5、-=2',initial);
    if (input !== null && input!==initial) {
      applyDbStringToBus(bus, input, index,edit);
    }else edit?.cancel();
  });
}

function renderAudioTracks(){
  const list=$('atList');
  if(!list){
    if(isMixerVisible()) renderMixer();
    return;
  }
  cancelVolumeEdits(list);
  list.innerHTML='';
  const buses=projectBuses();
  const hint=$('atHint');
  const panel=Media.audioPanelState?.() || {};
  const panelVisible=!!(panel.notice || panel.extraction);
  if(hint){
    hint.replaceChildren();
    hint.classList.toggle('audio-capability-notice',panelVisible);
    hint.hidden=!panelVisible;
    if(panel.notice) hint.append(document.createTextNode(panel.notice));
    if(panel.extraction){
      if(panel.notice) hint.append(document.createElement('br'));
      hint.append(document.createTextNode(`含 ${panel.extraction.count} 條音軌 — `));
      const link=document.createElement('a');link.id='extractLink';link.href='#';
      link.textContent='抽取多軌混音';
      link.onclick=event=>{event.preventDefault();if(link.isConnected) panel.extraction.run();};
      hint.append(link);
    }
  }
  if(!buses.length){
    if(hint && !panelVisible) hint.textContent='尚未建立專案音訊軌';
    renderAudioSources();
    if(isMixerVisible()) renderMixer();
    return;
  }
  if(hint && !panelVisible) hint.textContent=`${buses.length} 條專案音訊軌`;
  if(!list.hidden){
    buses.forEach((bus,index)=>{
      const label=busLabel(bus,index), name=busName(bus,index), volume=busVolume(bus)*100;
      const row=document.createElement('div'); row.className='atrack project-bus';
      row.dataset.busId=String(bus.id||'');
      row.innerHTML=
        `<span class="nm" title="${escapeHTML(name)}"><b>${label}</b>${name!==label?` · ${escapeHTML(name)}`:''}</span>`+
        `<button class="mini mute ${bus.muted?'on':''}" title="${bus.muted?'取消靜音':'靜音'} ${label}">M</button>`+
        `<button class="mini solo ${bus.solo?'on':''}" title="${bus.solo?'取消獨奏':'獨奏'} ${label}">S</button>`+
        `<input type="range" min="0" max="400" step="any" value="${volume}" title="音量 ${volume}% (${volumeToDbText(busVolume(bus))}，雙擊輸入 dB)">`;
      bindBusRow(row,bus,index);
      list.appendChild(row);
    });
  }
  renderAudioSources();
  if(isMixerVisible()) renderMixer();
}

/* 浮動混音器不再以 Media source 切換為控制面；wave 的來源選擇仍保留，
   因為它只影響波形監看而非 project bus 的 M/S/volume。 */
function renderAudioSources(){
  const mixerSelect=$('mixerSrcSel');
  if(mixerSelect){
    mixerSelect.innerHTML='<option value="">專案輸出音訊軌</option>';
    mixerSelect.disabled=true;
    mixerSelect.title='混音器控制的是專案輸出音訊軌（A1…A64）';
  }
  const waveSelect=$('waveGlobalSrcSel');
  if(!waveSelect)return;
  const source=Media.activeSource;
  const sources=Media.getSources();
  if(!sources.length){ waveSelect.innerHTML='<option value="">(無音源)</option>'; waveSelect.disabled=true; return; }
  waveSelect.innerHTML='';
  const all=document.createElement('option'); all.value='__all__'; all.textContent='全部混音'; all.selected=source===null; waveSelect.appendChild(all);
  for(const item of sources){
    const option=document.createElement('option'); option.value=item.id; option.textContent=item.label;
    option.selected=item.id===source; waveSelect.appendChild(option);
  }
  waveSelect.disabled=false;
}

function pruneSoloForMonitor(monitor, groups, buses){
  const activeGroupIds = monitor.mode === 'group' ? new Set(monitor.groupIds.map(String)) : null;
  const singleGroup = monitor.mode === 'group' && monitor.groupIds.length <= 1;
  const activeBusIds = new Set();
  const clearedGroups = [];
  const clearedBuses = [];
  for(const group of groups){
    const gid = String(group?.id || '');
    const inMonitor = !activeGroupIds || activeGroupIds.has(gid);
    if(singleGroup || !inMonitor){
      if(group.solo){
        group.solo = false;
        clearedGroups.push(group);
      }
    }
    if(inMonitor){
      for(const bid of group.busIds || []) activeBusIds.add(String(bid));
    }
  }
  if(activeGroupIds){
    for(const bus of buses){
      if(bus.solo && !activeBusIds.has(String(bus.id))){
        bus.solo = false;
        clearedBuses.push(bus);
      }
    }
  }
  for(const group of clearedGroups){
    notifyBusChange(null, 'groupSolo', { groupId: String(group?.id || ''), solo: false });
  }
  for(const bus of clearedBuses){
    notifyBusChange(bus, 'solo', false);
  }
  return clearedGroups.length > 0 || clearedBuses.length > 0;
}

function selectMonitorGroup(groupId, { toggleLayer = false } = {}){
  const groups = projectGroups();
  const buses = projectBuses();
  const cur = ensureProjectMonitor();
  const id = String(groupId || '');
  const target = groups.find(g => String(g.id) === id);
  if(!target) return;
  const name = formatAudioGroupName(target);
  if(toggleLayer){
    const next = new Set(cur.mode === 'group' ? cur.groupIds : groups.map(g => String(g.id)));
    if(next.has(id)){
      if(next.size > 1) next.delete(id);
    }else{
      next.add(id);
    }
    State.audioProject.monitor = normalizeMonitorState({ ...cur, mode: 'group', groupIds: [...next] }, groups);
    const soloPruned = pruneSoloForMonitor(State.audioProject.monitor, groups, buses);
    if(soloPruned) emit('history:record', `疊聽群組並解除獨奏：${name}`);
    showToast(`疊聽群組：${[...next].map(gid => formatAudioGroupName(groups.find(g => String(g.id) === gid))).join(' + ')}`);
  }else{
    State.audioProject.monitor = normalizeMonitorState({ ...cur, mode: 'group', groupIds: [id] }, groups);
    const soloPruned = pruneSoloForMonitor(State.audioProject.monitor, groups, buses);
    if(soloPruned) emit('history:record', `切換監聽群組並解除獨奏：${name}`);
    showToast(`監聽群組：${name}`);
  }
  notifyMonitorChange('group', State.audioProject.monitor);
}

/* ===== 監聽群組控制器（廣播級單選／Ctrl 疊聽／LFE／Mono Check／跟隨字幕語言） ===== */
function renderMonitorBar(){
  const bar = $('mixerMonitorBar');
  if(!bar) return;
  const buses = projectBuses();
  const groups = projectGroups();
  if(!buses.length){
    bar.innerHTML = '';
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const monitor = currentMonitor();
  const anyBusSolo = buses.some(bus => !!bus.solo);
  const anyGroupSolo = !anyBusSolo && groups.some(group => !!group.solo);
  const selectedIds = new Set(monitor.mode === 'group' ? monitor.groupIds : []);

  bar.innerHTML = '';

  // 1. 群組切換列
  const pillsWrap = document.createElement('div');
  pillsWrap.className = 'mx-mon-groups';

  const label = document.createElement('span');
  label.className = 'mx-mon-label';
  label.textContent = '監聽';
  label.title = '切換預覽耳機／喇叭監聽的音軌群組，不影響匯出交付；按住 Ctrl 點選可多組疊聽';
  pillsWrap.appendChild(label);

  if(groups.length){
    const seg = document.createElement('div');
    seg.className = 'mx-mon-seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '監聽群組選擇（Ctrl+點選可疊聽）');
    const nameCounts = new Map();
    for (const g of groups) {
      const n = formatAudioGroupName(g);
      nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
    }
    const useLangBuckets = shouldGroupAudioByLanguage(groups);
    const buckets = useLangBuckets ? groupAudioItemsByLanguage(groups) : [{ key: '', items: groups }];
    for(const bucket of buckets){
      let host = seg;
      if(useLangBuckets){
        const cluster = document.createElement('span');
        cluster.className = 'mx-mon-lang-grp';
        cluster.style.setProperty('--lang-color', bucket.color || '#38bdf8');
        const tag = document.createElement('button');
        tag.type = 'button';
        tag.className = 'mx-mon-lang-tag';
        tag.textContent = bucket.shortLabel || bucket.label;
        tag.title = `點選監聽「${bucket.label}」；按住 Ctrl 點選可整類增加／取消疊聽`;
        tag.onclick = (e) => {
          const bucketIds = bucket.items.map(g => String(g.id || '')).filter(Boolean);
          if(!bucketIds.length) return;
          const cur = ensureProjectMonitor();
          const busesList = projectBuses();
          if(e.ctrlKey || e.metaKey){
            const next = new Set(cur.mode === 'group' ? cur.groupIds : groups.map(g => String(g.id)));
            const allSelected = bucketIds.every(gid => next.has(gid));
            if(allSelected && next.size > bucketIds.length){
              bucketIds.forEach(gid => next.delete(gid));
            }else{
              bucketIds.forEach(gid => next.add(gid));
            }
            State.audioProject.monitor = normalizeMonitorState({ ...cur, mode: 'group', groupIds: [...next] }, groups);
            pruneSoloForMonitor(State.audioProject.monitor, groups, busesList);
            showToast(`疊聽類別：${bucket.label}`);
            notifyMonitorChange('group', State.audioProject.monitor);
          }else{
            const preferred = bucket.items.find(g => !String(g.role || '').endsWith('ME') && g.role !== 'HI' && g.role !== 'VI-N') || bucket.items[0];
            if(preferred?.id) selectMonitorGroup(String(preferred.id), { toggleLayer: false });
          }
        };
        cluster.appendChild(tag);
        seg.appendChild(cluster);
        host = cluster;
      }
      for(const group of bucket.items){
        const id = String(group.id || '');
        const name = formatAudioGroupName(group);
        const isSelected = monitor.mode === 'all' || selectedIds.has(id);
        const langInfo = group.language ? audioLanguageInfo(group.language) : null;
        const srcInfo = describeGroupSourceFiles(group, { maxLen: 14 });
        const showPillSrc = srcInfo.count > 0 && (nameCounts.get(name) || 0) > 1;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `mini mx-mon-pill${monitor.mode === 'group' && selectedIds.has(id) ? ' active' : ''}${monitor.mode === 'all' ? ' is-all' : ''}${group.muted ? ' is-muted' : ''}`;
        btn.dataset.monitorGroupId = id;
        btn.setAttribute('aria-pressed', String(isSelected));
        btn.title = `${name}（點選切換監聽；Ctrl+點選可增加多組疊聽）${srcInfo.count ? `\n來源：${srcInfo.fullText}` : ''}`;
        const dotColor = langInfo?.color || '#f59e0b';
        btn.innerHTML = `<span class="mx-mon-dot" style="background:${dotColor}" aria-hidden="true"></span><span>${escapeHTML(name)}</span>${showPillSrc ? `<span class="mx-mon-pill-src">${escapeHTML(srcInfo.shortText)}</span>` : ''}`;
        btn.onclick = (e) => {
          selectMonitorGroup(id, { toggleLayer: !!(e.ctrlKey || e.metaKey) });
        };
        host.appendChild(btn);
      }
    }

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `mini mx-mon-pill mx-mon-all${monitor.mode === 'all' ? ' active' : ''}`;
    allBtn.dataset.monitorMode = 'all';
    allBtn.setAttribute('aria-pressed', String(monitor.mode === 'all'));
    allBtn.textContent = '全部';
    allBtn.title = '同時監聽全部未靜音音軌群組';
    allBtn.onclick = () => {
      const cur = ensureProjectMonitor();
      State.audioProject.monitor = normalizeMonitorState({ ...cur, mode: 'all' }, groups);
      showToast('監聽模式：全部音軌群組');
      notifyMonitorChange('mode', 'all');
    };
    seg.appendChild(allBtn);
    pillsWrap.appendChild(seg);
  }else{
    const hint = document.createElement('span');
    hint.className = 'mx-mon-hint';
    hint.textContent = '全軌監聽';
    pillsWrap.appendChild(hint);
  }

  if(anyBusSolo || anyGroupSolo){
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'mx-mon-solo-badge';
    badge.textContent = `✕ ${anyBusSolo ? '單軌獨奏' : '群組獨奏'}`;
    badge.title = '點擊解除全部獨奏 (Solo)';
    badge.onclick = () => mixerClearSolo();
    pillsWrap.appendChild(badge);
  }
  bar.appendChild(pillsWrap);

  // 2. 廣播監聽輔助開關列
  const utilWrap = document.createElement('div');
  utilWrap.className = 'mx-mon-utils';

  const mkUtil = (text, title, active, cls, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `mini mx-mon-util ${cls}${active ? ' on' : ''}`;
    b.setAttribute('aria-pressed', String(!!active));
    b.textContent = text;
    b.title = title;
    b.onclick = onClick;
    return b;
  };

  utilWrap.appendChild(mkUtil(
    'Mono',
    'Mono Check：將監聽左右聲道折疊為單聲道，檢查人聲／環繞相位抵銷（不影響輸出交付）',
    monitor.monoCheck,
    'mx-mon-mono',
    () => {
      const cur = ensureProjectMonitor();
      cur.monoCheck = !cur.monoCheck;
      showToast(cur.monoCheck ? '已開啟 Mono Check（單聲道相位檢查）' : '已恢復立體聲監聽');
      notifyMonitorChange('monoCheck', cur.monoCheck);
    }
  ));

  if(groups.length > 1){
    utilWrap.appendChild(mkUtil(
      '跟隨字幕語言',
      '切換字幕軌時，若該字幕軌標註了語言，自動切換監聽同語言主音訊群組',
      monitor.followSubtitleLanguage,
      'mx-mon-follow',
      () => {
        const cur = ensureProjectMonitor();
        cur.followSubtitleLanguage = !cur.followSubtitleLanguage;
        showToast(cur.followSubtitleLanguage ? '監聽將跟隨字幕軌語言自動切換' : '已關閉監聽跟隨字幕語言');
        if(cur.followSubtitleLanguage) syncMonitorToSubtitleTrack({ silent: true });
        notifyMonitorChange('followSubtitleLanguage', cur.followSubtitleLanguage);
      }
    ));

    utilWrap.appendChild(mkUtil(
      _filterOnlyMonitored ? '僅監聽群組' : '顯示全部軌',
      '在混音器內切換僅顯示目前監聽的群組，或顯示全部專案音軌（多軌專案適用）',
      _filterOnlyMonitored,
      'mx-mon-filter',
      () => {
        _filterOnlyMonitored = !_filterOnlyMonitored;
        renderMixer();
      }
    ));

    const allCollapsed = groups.every(g => !!g.collapsed);
    utilWrap.appendChild(mkUtil(
      allCollapsed ? '展開全部' : '摺疊全部',
      allCollapsed ? '展開所有音軌群組的逐軌推子' : '摺疊所有音軌群組為單列摘要',
      allCollapsed,
      'mx-mon-collapse-all',
      () => {
        const next = !groups.every(g => !!g.collapsed);
        for (const g of groups) g.collapsed = next;
        renderMixer();
      }
    ));
  }

  bar.appendChild(utilWrap);
}

/* 依目前字幕軌的「對應發音語言」（優先明確設定或軌名解析，如 CH_英語 → 英語，其次字幕語言），
   自動將監聽群組切換至同語言主音訊群組（優先 FM 主聲道） */
function syncMonitorToSubtitleTrack({ silent = false } = {}){
  const monitor = currentMonitor();
  if(!monitor.followSubtitleLanguage) return false;
  const track = State.tracks?.[State.listTrack];
  const meta = resolveSubtitleTrackMeta(track);
  const lang = normalizeAudioLanguage(meta.effectiveAudioLanguage || '');
  if(!lang) return false;
  const groups = projectGroups();
  if(!groups.length) return false;
  const matches = groups.filter(g => normalizeAudioLanguage(g.language || '') === lang);
  if(!matches.length) return false;
  // 優先非 ME 的主音軌群組（例如 5.1FM / 2.0FM / 7.1FM）
  const preferred = matches.find(g => !String(g.role || '').endsWith('ME') && g.role !== 'HI' && g.role !== 'VI-N') || matches[0];
  const nextId = String(preferred.id || '');
  if(!nextId) return false;
  if(monitor.mode === 'group' && monitor.groupIds.length === 1 && monitor.groupIds[0] === nextId) return false;
  State.audioProject.monitor = normalizeMonitorState({ ...monitor, mode: 'group', groupIds: [nextId] }, groups);
  pruneSoloForMonitor(State.audioProject.monitor, groups, projectBuses());
  Media.applyGains();
  emit('timeline:invalidate');
  if(!silent) showToast(`已跟隨字幕切換監聽：${formatAudioGroupName(preferred)}`);
  if(isMixerVisible()) renderMixer();
  return true;
}
on('subtitle:trackChanged', () => syncMonitorToSubtitleTrack());

function buildBusStrip(bus, index, previousMeters, { channelTag = '', monitored = true, allowSolo = true, preserveLevels = true } = {}){
  const label=busLabel(bus,index), name=busName(bus,index);
  const volume=busVolume(bus)*100;
  const faderDb=volumeToDbText(busVolume(bus));

  const strip=document.createElement('div');
  strip.className=`mx-strip project-bus${bus.muted?' is-muted':''}${monitored?'':' is-unmonitored'}`;
  strip.dataset.busId=String(bus.id||'');

  const isDefaultName = name === label || name === `音訊軌 ${index + 1}`;
  const faderPct = Math.max(0, Math.min(100, volume / 4)).toFixed(2);
  const isLfeTag = String(channelTag).toUpperCase() === 'LFE';
  strip.innerHTML=
    `<div class="mx-strip-head">`+
      `<span class="mx-bus-label">${label}</span>`+
      (channelTag ? `<span class="mx-ch-tag${isLfeTag ? ' is-lfe' : ''}" title="群組聲道位置">${escapeHTML(channelTag)}</span>` : '')+
      `<span class="mx-bus-name${isDefaultName ? ' is-default-name' : ''}" title="${escapeHTML(name)}">${escapeHTML(name!==label?name:'')}</span>`+
    `</div>`+
    `<div class="mx-btns-row">`+
      `<button type="button" class="mx-btn mx-mute ${bus.muted?'on':''}" aria-pressed="${!!bus.muted}" title="${bus.muted?'取消靜音':'靜音'} ${label}（同時套用至匯出）">M</button>`+
      (allowSolo
        ? `<button type="button" class="mx-btn mx-solo ${bus.solo?'on':''}" aria-pressed="${!!bus.solo}" title="${bus.solo?'取消獨奏':'獨奏'} ${label}">S</button>`
        : `<span class="mx-btn mx-btn-slot is-disabled" aria-hidden="true" title="此群組目前未在監聽中，請先切換監聽至此群組再獨奏">S</span>`)+
    `</div>`+
    `<div class="mx-meter-fader-area">`+
      `<div class="mx-fader-column">`+
        `<div class="mx-scale mx-fader-scale">`+
          `<span class="mx-fs-top">+12</span><span class="unity mx-fs-unity">0</span><span class="mx-fs-bot">-∞</span>`+
        `</div>`+
        `<div class="mx-fader-track" style="--fader-pct:${faderPct}%">`+
          `<div class="mx-fader-ticks" aria-hidden="true"></div>`+
          `<div class="mx-fader-slot"><div class="mx-fader-fill"></div></div>`+
          `<div class="mx-unity-mark" title="0 dB 基準線"></div>`+
          `<input class="mx-fader" type="range" min="0" max="400" step="any" value="${volume}" aria-label="${label} 音量推子" aria-valuetext="${faderDb}" title="音量 ${volume}% (${faderDb}，雙擊設為 0 dB)">`+
        `</div>`+
      `</div>`+
      `<div class="mx-meter-column">`+
        `<button type="button" class="mx-clip-indicators" aria-label="重設 ${label} 削波超載指示" title="削波超載指示（點擊重設）">`+
          `<span class="mx-clip-led" aria-hidden="true"></span>`+
        `</button>`+
        `<div class="mx-dual-meter mx-single-meter">`+
          `<div class="mx-channel-meter">`+
            `<div class="mx-bar-bg"></div>`+
            `<div class="mx-mask"></div>`+
            `<div class="mx-peak"></div>`+
          `</div>`+
        `</div>`+
        `<div class="mx-scale mx-meter-scale">`+
          METER_TICKS_DB.map(db=>`<span${db===0?' class="unity"':''} style="top:${100-meterHeight(db)}%">${db}</span>`).join('')+
        `</div>`+
      `</div>`+
    `</div>`+
    `<div class="mx-readout-box mx-readout-row">`+
      `<div class="mx-meter-val is-silent" title="即時動態峰值電平">-∞</div>`+
      `<button type="button" class="mx-fader-val" aria-label="${label} 目標分貝 ${faderDb}" title="點擊輸入目標 dB（-6、0、2）；相對增減用 +2、+=1.5、-=2；滾輪微調，雙擊回 0 dB">${faderDb}</button>`+
    `</div>`;

  // 1. 綁定推子
  const fader=strip.querySelector('.mx-fader');
  const faderTrack=strip.querySelector('.mx-fader-track');
  const faderValEl=strip.querySelector('.mx-fader-val');
  const owns=captureBusOwnership(bus,strip);
  bindVolumeRange(fader,bus,index,()=>{
    const v = busVolume(bus);
    fader.value=String(v*100);
    faderTrack?.style.setProperty('--fader-pct', `${Math.max(0, Math.min(100, v * 25)).toFixed(2)}%`);
    const dbText = volumeToDbText(v);
    fader.title = `音量 ${fader.value}% (${dbText}，雙擊設為 0 dB)`;
    fader.setAttribute('aria-valuetext', dbText);
    if (faderValEl) {
      faderValEl.textContent = dbText;
      faderValEl.setAttribute('aria-label', `${label} 目標分貝 ${dbText}`);
    }
  });
  fader.addEventListener('dblclick',()=>{
    if(!owns()) return;
    _busWheelOwners.delete(bus);
    const edit=beginBusVolumeEdit(bus,index,fader,'重設音訊軌音量為 0 dB');
    if(edit?.commit(1)){showToast(`${label} 音量已歸零 (0.0 dB)`);refreshBusViews();}
  });

  if (faderValEl) {
    const readoutBox = faderValEl.parentElement;
    const resetFaderValToUnity = () => {
      if (!owns()) return;
      _busWheelOwners.delete(bus);
      const edit = beginBusVolumeEdit(bus, index, faderValEl, '重設音訊軌音量為 0 dB');
      if (edit?.commit(1)) {
        showToast(`${label} 音量已歸零 (0.0 dB)`);
        refreshBusViews();
      } else {
        const dbText = volumeToDbText(busVolume(bus));
        faderValEl.textContent = dbText;
        faderValEl.setAttribute('aria-label', `${label} 目標分貝 ${dbText}`);
        faderValEl.hidden = false;
      }
    };

    faderValEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.detail > 1) return;
      if (!owns() || !readoutBox || readoutBox.querySelector('.mx-fader-inline-input')) return;
      const curVol = busVolume(bus);
      const curDb = curVol <= 0 ? -60 : +(20 * Math.log10(curVol)).toFixed(1);

      const inlineInput = document.createElement('input');
      inlineInput.type = 'text';
      inlineInput.className = 'mx-fader-inline-input';
      inlineInput.setAttribute('aria-label', `${label} 目標分貝輸入`);
      inlineInput.style.order = '1';
      inlineInput.style.height = '21px';
      inlineInput.style.minHeight = '21px';
      inlineInput.value = curVol > 0 ? (curDb > 0 ? `+${curDb}` : `${curDb}`) : '-inf';
      const initialValue = inlineInput.value;
      inlineInput.title = '輸入目標 dB（-6、0、2）；相對增減用 +2、+=1.5、-=2';

      let finished = false;
      let userTyped = false;
      const closeInlineInput = () => {
        finished = true;
        if (inlineInput.parentNode) inlineInput.remove();
        const dbText = volumeToDbText(busVolume(bus));
        faderValEl.textContent = dbText;
        faderValEl.setAttribute('aria-label', `${label} 目標分貝 ${dbText}`);
        faderValEl.hidden = false;
      };

      faderValEl.hidden = true;
      readoutBox.insertBefore(inlineInput, faderValEl);
      const edit = beginBusVolumeEdit(bus, index, inlineInput, '設定音訊軌音量', { onCancel: closeInlineInput });
      inlineInput.focus();
      inlineInput.select();

      const commitEdit = () => {
        if (finished) return;
        finished = true;
        const val = inlineInput.value;
        if (val === initialValue) {
          edit?.cancel();
          closeInlineInput();
          return;
        }
        _busWheelOwners.delete(bus);
        applyDbStringToBus(bus, val, index, edit);
        closeInlineInput();
      };

      inlineInput.addEventListener('input', () => {
        userTyped = true;
      });

      inlineInput.addEventListener('dblclick', (de) => {
        if (userTyped) return;
        de.preventDefault();
        de.stopPropagation();
        resetFaderValToUnity();
      });

      inlineInput.addEventListener('keydown', (ke) => {
        if (ke.isComposing || ke.keyCode === 229) { ke.stopPropagation(); return; }
        if (ke.key === 'Enter') {
          ke.preventDefault();
          ke.stopPropagation();
          commitEdit();
        } else if (ke.key === 'Escape') {
          ke.preventDefault();
          ke.stopPropagation();
          finished = true;
          edit?.cancel();
          closeInlineInput();
        }
      });

      inlineInput.addEventListener('blur', () => {
        commitEdit();
      });
    });

    faderValEl.addEventListener('wheel', (we) => {
      we.preventDefault();
      we.stopPropagation();
      if (!owns() || readoutBox?.querySelector('.mx-fader-inline-input')) return;
      const step = we.deltaY < 0 ? 0.5 : -0.5;
      const curVol = busVolume(bus);
      const curDb = curVol <= 0 ? -60 : 20 * Math.log10(curVol);
      const nextDb = Math.max(-60, Math.min(MAX_FADER_DB, curDb + step));
      const next = volumeFromDb(nextDb);
      if (next === curVol) return;
      volumeEdits.get(bus)?.cancel();
      const dir = Math.sign(step);
      const prevEntry = _busWheelOwners.get(bus);
      const prevOwner = (prevEntry && prevEntry.dir === dir) ? prevEntry.owner : null;
      bus.volume = next;
      Media.applyGains();
      notifyBusChange(bus, 'volume', next);
      const nextOwner = History.recordCoalesced(`調整音訊軌音量：${label}`, prevOwner);
      if (nextOwner) _busWheelOwners.set(bus, { owner: nextOwner, dir });
      else _busWheelOwners.delete(bus);
      refreshBusViews();
    }, { passive: false });

    faderValEl.addEventListener('dblclick', (de) => {
      de.stopPropagation();
      resetFaderValToUnity();
    });
  }

  // 2. 綁定靜音與獨奏
  const muteBtn = strip.querySelector('.mx-mute');
  if (muteBtn) {
    muteBtn.onclick=()=>{
      if(!owns()) return;
      bus.muted=!bus.muted;
      notifyBusChange(bus,'muted',bus.muted);
      recordBusHistory(bus.muted?'靜音音訊軌':'取消靜音音訊軌',bus,index);
      showToast(bus.muted ? `${label} 已靜音` : `${label} 已取消靜音`);
      refreshBusViews();
    };
  }

  const soloBtn = strip.querySelector('.mx-solo');
  if (soloBtn) {
    soloBtn.onclick=()=>{
      if(!owns()) return;
      const curBuses = projectBuses();
      bus.solo=!bus.solo;
      notifyBusChange(bus,'solo',bus.solo);
      recordBusHistory(bus.solo?'獨奏音訊軌':'取消獨奏音訊軌',bus,index);
      if (curBuses.length <= 1 && bus.solo) {
        showToast(`${label} 獨奏中（目前僅有單一音軌）`);
      } else {
        showToast(bus.solo ? `${label} 已開啟獨奏` : `${label} 已取消獨奏`);
      }
      refreshBusViews();
    };
  }

  // 4. 削波燈點擊清除
  const clipIndicators = strip.querySelector('.mx-clip-indicators');
  if (clipIndicators) {
    clipIndicators.onclick = () => {
      const stripObj = _meterStrips.find(s => s.bus === bus);
      if (stripObj) {
        stripObj.clipped = false;
        const led = strip.querySelector('.mx-clip-led');
        if (led) led.classList.remove('clip');
        const valEl = strip.querySelector('.mx-meter-val');
        if (valEl) valEl.classList.remove('is-over');
        showToast(`${label} 削波指示已重設`);
      }
    };
  }

  const previous=previousMeters.get(bus);
  const meter={
    bus,
    mask: strip.querySelector('.mx-mask'),
    peak: strip.querySelector('.mx-peak'),
    led: strip.querySelector('.mx-clip-led'),
    valEl: strip.querySelector('.mx-meter-val'),
    level: preserveLevels ? (previous?.level || 0) : 0,
    peakH: preserveLevels ? (previous?.peakH || 0) : 0,
    peakT: preserveLevels ? (previous?.peakT || 0) : 0,
    clipped: !!previous?.clipped,
  };
  meter.led?.classList.toggle('clip',meter.clipped);
  meter.valEl?.classList.toggle('is-over',meter.clipped);
  if(meter.peak){
    meter.peak.style.bottom=meter.peakH+'%';
    meter.peak.classList.toggle('is-active', meter.peakH > 0.2);
  }
  if(meter.mask) meter.mask.style.height=(100-meterHeight(meter.level>0?20*Math.log10(meter.level):METER_FLOOR_DB))+'%';
  _meterStrips.push(meter);
  return strip;
}

/* ===== 專業混音器：依專案音軌群組分區摺疊，或直接顯示 A1…An ===== */
const STRIP_FOCUS_SELECTORS = ['.mx-mute', '.mx-solo', '.mx-fader', '.mx-fader-val', '.mx-clip-indicators'];
const GROUP_FOCUS_SELECTORS = ['.mx-grp-collapse', '.mx-grp-mute', '.mx-grp-solo', '.mx-grp-vol'];
const MONITOR_UTIL_SELECTORS = ['.mx-mon-mono', '.mx-mon-follow', '.mx-mon-filter', '.mx-mon-collapse-all'];
let _meterStrips=[];
let _renderedGroups=new Map();
let _mixerPanelOpen=false;

function collectMixerSourceAlerts() {
  const sourceMaps = State.audioProject?.sourceMaps;
  if (!sourceMaps || typeof sourceMaps !== 'object') return { unrouted: [], stacked: [] };
  const activeSources = [];
  const seen = new Set();
  const pushSource = (sourceId, name, clipId, isExternal) => {
    const id = String(sourceId || '').trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    activeSources.push({ sourceId: id, name: name || id, clipId: clipId || '', isExternal: !!isExternal });
  };
  for (const clip of (Array.isArray(State.clips) ? State.clips : [])) {
    if (!clip || clip.audioDetached || clip.type === 'image') continue;
    const sid = clip.audioSourceId || clip.audioSrc || (clip.primary ? 'video' : ('clip:' + clip.id));
    pushSource(sid, clip.name || '', clip.id, false);
  }
  const externals = typeof Media?.externalAudio?.list === 'function' ? Media.externalAudio.list() : [];
  for (const asset of (Array.isArray(externals) ? externals : [])) {
    if (!asset) continue;
    const sid = asset.audioSourceId || asset.audioSrc || asset.id;
    pushSource(sid, asset.name || '', '', true);
  }

  const allNames = activeSources.map(s => s.name);
  const buses = projectBuses();
  const busIdxById = new Map(buses.map((b, i) => [String(b.id), i + 1]));
  const formatBusList = (ids) => {
    const nums = [...new Set(ids.map(id => busIdxById.get(String(id))).filter(Boolean))].sort((a, b) => a - b);
    if (!nums.length) return '';
    if (nums.length === 1) return `A${nums[0]}`;
    let contiguous = true;
    for (let i = 1; i < nums.length; i++) if (nums[i] !== nums[i - 1] + 1) { contiguous = false; break; }
    return contiguous ? `A${nums[0]}–A${nums.at(-1)}` : nums.map(n => `A${n}`).join(',');
  };

  const unrouted = [];
  const routedBusUsage = new Map(); // busKey -> Array<{ item, busIds }>
  for (const item of activeSources) {
    const map = sourceMaps[item.sourceId];
    const channels = Array.isArray(map?.channels) ? map.channels : [];
    if (!channels.length) continue;
    const displayName = formatDistinctiveSourceName(item.name, allNames, { maxLen: 30 }) || '未命名音訊來源';
    const savedGroups = inferSourceGroupsFromMap(map, { sourceName: item.name, allowFilename: false });
    const skippedKeys = new Set();
    for (const g of savedGroups) {
      if (g.enabled !== false) continue;
      for (const ch of g.channels || []) skippedKeys.add(`${ch.sourceStream}:${ch.sourceChannel}`);
    }
    let routed = 0;
    let skipped = 0;
    const usedBusIds = [];
    const seenBus = new Set();
    for (const r of channels) {
      const key = `${r.sourceStream}:${r.sourceChannel}`;
      if (r.enabled !== false && Array.isArray(r.busIds) && r.busIds.length > 0) {
        routed++;
        for (const bid of r.busIds) {
          const bk = String(bid);
          if (!seenBus.has(bk)) { seenBus.add(bk); usedBusIds.push(bk); }
        }
      } else if (skippedKeys.has(key)) {
        skipped++;
      }
    }
    const unconfigured = Math.max(0, channels.length - routed - skipped);
    if (unconfigured > 0) {
      unrouted.push({
        ...item,
        displayName,
        totalChannels: channels.length,
        routedChannels: routed,
        skippedChannels: skipped,
        unconfiguredChannels: unconfigured,
      });
    }
    if (usedBusIds.length) {
      const busKey = [...usedBusIds].sort().join(',');
      if (!routedBusUsage.has(busKey)) routedBusUsage.set(busKey, []);
      routedBusUsage.get(busKey).push({ ...item, displayName, busIds: usedBusIds });
    }
  }

  const stacked = [];
  for (const entries of routedBusUsage.values()) {
    if (entries.length < 2) continue;
    const busRange = formatBusList(entries[0].busIds);
    const primary = entries[0];
    for (let i = 1; i < entries.length; i++) {
      stacked.push({
        ...entries[i],
        busRange,
        sharedWithName: primary.displayName,
      });
    }
  }
  return { unrouted, stacked };
}

function unmuteAudioSourceById(sourceId) {
  const sid = String(sourceId || '').trim();
  if (!sid) return false;
  let changed = false;
  let extChanged = false;
  const externals = typeof Media?.externalAudio?.list === 'function' ? Media.externalAudio.list() : [];
  for (const asset of (Array.isArray(externals) ? externals : [])) {
    if (!asset) continue;
    const aid = asset.audioSourceId || asset.audioSrc || asset.id;
    if (aid === sid && asset.enabled === false) {
      if (typeof Media.externalAudio?.setEnabled === 'function') {
        Media.externalAudio.setEnabled(asset.id, true);
      } else {
        asset.enabled = true;
      }
      extChanged = true;
      changed = true;
    }
  }
  const clips = (Array.isArray(State.clips) ? State.clips : []).filter(c => {
    if (!c || c.audioDetached || c.type === 'image') return false;
    const cid = c.audioSourceId || c.audioSrc || (c.primary ? 'video' : ('clip:' + c.id));
    return cid === sid;
  });
  const runtimeSrcIds = new Set(clips.map(c => c.audioSrc || (c.primary ? 'video' : `clip:${c.id}`)).filter(Boolean));
  for (const clip of clips) {
    if (clip.muted) { clip.muted = false; changed = true; }
  }
  for (const tr of (Array.isArray(Media?.tracks) ? Media.tracks : [])) {
    if (!tr) continue;
    if (tr.audioSourceId === sid || runtimeSrcIds.has(tr.source || 'video')) {
      if (tr.muted) { tr.muted = false; changed = true; }
    }
  }
  if (extChanged) {
    Media.recomputeTimelineDuration?.();
    Media.syncMuteState?.();
    Media.invalidateExternalActivity?.();
  }
  return changed;
}

function isAudioSourceMutedById(sourceId) {
  const sid = String(sourceId || '').trim();
  if (!sid) return false;
  const externals = typeof Media?.externalAudio?.list === 'function' ? Media.externalAudio.list() : [];
  const extHits = (Array.isArray(externals) ? externals : []).filter(a => a && (a.audioSourceId || a.audioSrc || a.id) === sid);
  if (extHits.length) return extHits.every(a => a.enabled === false);
  const clips = (Array.isArray(State.clips) ? State.clips : []).filter(c => {
    if (!c || c.audioDetached || c.type === 'image') return false;
    return (c.audioSourceId || c.audioSrc || (c.primary ? 'video' : ('clip:' + c.id))) === sid;
  });
  if (!clips.length) return false;
  if (clips.every(c => c.muted)) return true;
  const runtimeSrc = clips[0].audioSrc || (clips[0].primary ? 'video' : `clip:${clips[0].id}`);
  try { return Boolean(runtimeSrc && typeof Media?.sourceMuted === 'function' && Media.sourceMuted(runtimeSrc)); }
  catch (_) { return false; }
}

function groupFeederSourceIds(group) {
  const busSet = new Set((group?.busIds || []).map(String));
  if (!busSet.size) return [];
  const feeders = [];
  for (const [sid, map] of Object.entries(State.audioProject?.sourceMaps || {})) {
    const feeds = (map?.channels || []).some(r =>
      r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.some(b => busSet.has(String(b)))
    );
    if (feeds) feeders.push(sid);
  }
  return feeders;
}

function mixerSourceNameMap() {
  const map = new Map();
  const register = (item, fallback, primaryKey) => {
    if (!item) return;
    const label = item.name || fallback;
    for (const key of [primaryKey, item.audioSourceId, item.audioSrc, item.id]) {
      if (key && !map.has(key)) map.set(key, label);
    }
  };
  for (const clip of Array.isArray(State.clips) ? State.clips : []) {
    if (!clip || clip.audioDetached || clip.type === 'image') continue;
    const sid = clip.audioSourceId || clip.audioSrc || (clip.primary ? 'video' : (`clip:${clip.id}`));
    register(clip, '影片音訊', sid);
  }
  const externals = typeof Media?.externalAudio?.list === 'function' ? Media.externalAudio.list() : [];
  for (const ext of Array.isArray(externals) ? externals : []) {
    if (!ext) continue;
    const sid = ext.audioSourceId || ext.audioSrc || ext.id;
    register(ext, '外掛音檔', sid);
  }
  for (const ext of Array.isArray(State.externalAudioState) ? State.externalAudioState : []) {
    if (!ext) continue;
    const sid = ext.audioSourceId || ext.audioSrc || ext.id;
    register(ext, '外掛音檔', sid);
  }
  for (const [sid, sm] of Object.entries(State.audioProject?.sourceMaps || {})) {
    if (!map.has(sid) && sm?.sourceName) map.set(sid, sm.sourceName);
  }
  return map;
}

function describeGroupSourceFiles(group, { maxLen = 24 } = {}) {
  const feederIds = groupFeederSourceIds(group);
  if (!feederIds.length) return { count: 0, shortText: '', fullText: '' };
  const nameById = mixerSourceNameMap();
  const allNames = Object.keys(State.audioProject?.sourceMaps || {})
    .filter(sid => State.audioProject.sourceMaps[sid]?.channels?.length)
    .map(sid => nameById.get(sid) || sid);
  const fullNames = feederIds.map(sid => nameById.get(sid) || sid);
  const shortNames = fullNames.map(n => formatDistinctiveSourceName(n, allNames, { maxLen }) || n);
  return {
    count: feederIds.length,
    shortText: shortNames.join(' + '),
    fullText: fullNames.join(' + '),
  };
}

function separateStackedSourceToNewTracks(item) {
  if (!item?.sourceId || !State.audioProject) return false;
  const adapter = AudioRoutingModel.createProjectAdapter(State.audioProject);
  const res = adapter.syncSourceGroupsToProject(item.sourceId, {
    mode: 'append',
    sourceName: item.name,
    forceNew: true,
  });
  if (!res?.ok) {
    showToast(res?.error || '無法建立獨立專案音軌');
    return false;
  }
  State.audioProject = adapter.current();
  unmuteAudioSourceById(item.sourceId);
  Media.applyGains();
  emit('audio:busChanged', { busId: null, field: 'structure', value: State.audioProject.buses.length });
  emit('history:record', `獨立建立專案音軌：${item.displayName || item.name}`);
  emit('timeline:invalidate');
  refreshBusViews();
  showToast(`已為「${item.displayName || item.name}」建立獨立專案音軌（共 ${State.audioProject.buses.length} 軌）`);
  return true;
}

function renderMixerUnroutedBar() {
  const bar = $('mixerUnroutedBar');
  if (!bar) return;
  const { unrouted, stacked } = collectMixerSourceAlerts();
  if (!unrouted.length && !stacked.length) {
    bar.innerHTML = '';
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  bar.innerHTML = '';

  const openSourceRouting = (item) => {
    if (item.isExternal) window.AudioRouting?.openForSource?.(item.sourceId);
    else if (item.clipId) window.AudioRouting?.openForClip?.(item.clipId);
    else window.AudioRouting?.openForSource?.(item.sourceId);
  };

  if (unrouted.length) {
    const head = document.createElement('div');
    head.className = 'mx-unrouted-head';
    head.textContent = `未配軌素材（${unrouted.length}）：`;
    bar.appendChild(head);

    const list = document.createElement('div');
    list.className = 'mx-unrouted-list';
    for (const item of unrouted) {
      const chip = document.createElement('div');
      chip.className = 'mx-unrouted-item';
      chip.title = `${item.name}（共 ${item.totalChannels} 聲道：已配置 ${item.routedChannels}、暫不配置 ${item.skippedChannels}、未配置 ${item.unconfiguredChannels}）`;
      const statusText = item.routedChannels > 0
        ? `剩 ${item.unconfiguredChannels}/${item.totalChannels} 聲道未配置`
        : `${item.unconfiguredChannels} 聲道未配置`;
      chip.innerHTML =
        `<span class="mx-unrouted-name">${escapeHTML(item.displayName)}</span>` +
        `<span class="mx-unrouted-count">${escapeHTML(statusText)}</span>` +
        `<button type="button" class="mini mx-unrouted-cfg">配置</button>`;
      chip.querySelector('.mx-unrouted-cfg').onclick = () => openSourceRouting(item);
      list.appendChild(chip);
    }
    bar.appendChild(list);
  }

  if (stacked.length) {
    const head = document.createElement('div');
    head.className = 'mx-unrouted-head mx-stacked-head';
    head.textContent = '共用同軌素材：';
    bar.appendChild(head);

    const list = document.createElement('div');
    list.className = 'mx-unrouted-list';
    for (const item of stacked) {
      const chip = document.createElement('div');
      chip.className = 'mx-unrouted-item mx-stacked-item';
      chip.title = `${item.name} 與 ${item.sharedWithName} 共用 ${item.busRange}`;
      chip.innerHTML =
        `<span class="mx-unrouted-name">${escapeHTML(item.displayName)}</span>` +
        `<span class="mx-unrouted-count">與 ${escapeHTML(item.sharedWithName)} 共用 ${escapeHTML(item.busRange)}</span>` +
        `<button type="button" class="mini mx-unrouted-split" title="於專案後方建立獨立音軌並接入此素材">獨立建軌</button>` +
        `<button type="button" class="mini mx-unrouted-cfg">配置</button>`;
      chip.querySelector('.mx-unrouted-split').onclick = () => separateStackedSourceToNewTracks(item);
      chip.querySelector('.mx-unrouted-cfg').onclick = () => openSourceRouting(item);
      list.appendChild(chip);
    }
    bar.appendChild(list);
  }
}

function bindMixerHorizontalWheel(wrap) {
  if (!wrap || wrap.dataset.hWheelBound === '1') return;
  wrap.dataset.hWheelBound = '1';
  wrap.addEventListener('wheel', (e) => {
    if (e.target?.closest?.('.mx-fader, .mx-fader-val, .mx-grp-vol, input, select')) return;
    if (wrap.scrollWidth <= wrap.clientWidth + 1) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      wrap.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, { passive: false });
}

function renderMixer(){
  const wrap=$('mixerStrips'); if(!wrap){ if(_detachedMixerOpen) syncDetachedMixerState(); return; }
  bindMixerHorizontalWheel(wrap);
  const panelOpen=Boolean($('mixerPanel')?.classList.contains('show'));
  const isOpen=panelOpen || _detachedMixerOpen;
  const preserveLevels=!(isOpen && !_mixerPanelOpen && !Media.playing);
  _mixerPanelOpen=isOpen;
  if(isOpen) emit('ticker:wake');

  const prevScrollLeft = wrap.scrollLeft;
  const prevScrollTop = wrap.scrollTop;
  const bodyEl = wrap.parentElement;
  const prevBodyScrollLeft = bodyEl ? bodyEl.scrollLeft : 0;
  const prevBodyScrollTop = bodyEl ? bodyEl.scrollTop : 0;

  const monitorBar = $('mixerMonitorBar');
  const focusedEl = document.activeElement;
  let restoreFocus = null;
  let ownsFocus = null;

  if (focusedEl && wrap.contains(focusedEl)) {
    const stripSelector = STRIP_FOCUS_SELECTORS.find(sel => focusedEl.matches?.(sel)) || null;
    if (stripSelector) {
      const focusedBusId = focusedEl.closest('.mx-strip')?.dataset.busId ?? null;
      const focusedBus = focusedBusId != null
        ? _meterStrips.find(({ bus }) => String(bus.id || '') === focusedBusId)?.bus
        : null;
      if (focusedBus) {
        ownsFocus = captureBusOwnership(focusedBus);
        restoreFocus = () => [...wrap.querySelectorAll('.mx-strip')]
          .find(strip => strip.dataset.busId === focusedBusId)
          ?.querySelector(stripSelector);
      }
    } else {
      const groupSelector = GROUP_FOCUS_SELECTORS.find(sel => focusedEl.matches?.(sel)) || null;
      if (groupSelector) {
        const focusedGroupId = focusedEl.closest('.mx-group-section')?.dataset.groupId ?? null;
        const focusedGroup = focusedGroupId != null
          ? (_renderedGroups.get(focusedGroupId) || projectGroups().find(g => String(g?.id || '') === focusedGroupId))
          : null;
        if (focusedGroup) {
          ownsFocus = captureGroupOwnership(focusedGroup);
          restoreFocus = () => [...wrap.querySelectorAll('.mx-group-section')]
            .find(sec => sec.dataset.groupId === focusedGroupId)
            ?.querySelector(groupSelector);
        }
      }
    }
  } else if (focusedEl && monitorBar?.contains(focusedEl) && focusedEl.tagName === 'BUTTON') {
    const monGroupId = focusedEl.dataset.monitorGroupId;
    const monMode = focusedEl.dataset.monitorMode;
    const utilSel = MONITOR_UTIL_SELECTORS.find(sel => focusedEl.matches?.(sel)) || null;
    if (monGroupId != null) {
      ownsFocus = Project.captureWorkspaceOwnership();
      restoreFocus = () => [...(monitorBar.querySelectorAll('button[data-monitor-group-id]') || [])]
        .find(btn => btn.dataset.monitorGroupId === monGroupId);
    } else if (monMode != null) {
      ownsFocus = Project.captureWorkspaceOwnership();
      restoreFocus = () => [...(monitorBar.querySelectorAll('button[data-monitor-mode]') || [])]
        .find(btn => btn.dataset.monitorMode === monMode);
    } else if (utilSel) {
      ownsFocus = Project.captureWorkspaceOwnership();
      restoreFocus = () => monitorBar.querySelector(utilSel);
    }
  }

  cancelVolumeEdits(wrap);
  renderMonitorBar();
  const previousMeters=new Map(_meterStrips.map(strip=>[strip.bus,strip]));
  _meterStrips=[];
  _renderedGroups=new Map();
  const buses=projectBuses();
  const titleBadge=$('mixerTrackCountBadge');
  if(titleBadge){
    titleBadge.textContent = buses.length ? `${buses.length} 軌` : '';
    titleBadge.hidden = !buses.length;
  }
  if(!buses.length){
    wrap.innerHTML='<div class="empty">尚未建立專案音軌。<br>匯入影音或在專案音軌設定中新增音軌。</div>';
    renderMixerUnroutedBar();
    return;
  }
  wrap.innerHTML='';

  // 同步工具列按鈕狀態
  const muteAllBtn = document.querySelector('button[data-act="mixer-muteall"]');
  if (muteAllBtn) {
    const allMuted = buses.length > 0 && buses.every(b => b.muted);
    muteAllBtn.textContent = allMuted ? '取消靜音' : '全靜音';
    muteAllBtn.setAttribute('aria-pressed', String(allMuted));
    muteAllBtn.title = allMuted ? '取消所有音訊軌靜音' : '將所有音訊軌靜音（同時套用至匯出）';
    muteAllBtn.classList.toggle('on', allMuted);
  }

  const groups = projectGroups();
  if (groups.length <= 1) _filterOnlyMonitored = false;
  const monitor = currentMonitor();
  const monitorMap = computeProjectMonitorMap(State.audioProject);
  const isStripMonitored = (bus) => {
    const info = monitorMap.get(String(bus?.id || ''));
    return info ? !!info.audible : !bus?.muted;
  };
  const anyBusSolo = buses.some(bus => !!bus.solo);
  const anyGroupSolo = !anyBusSolo && groups.some(group => !!group.solo);
  const monitoredIds = new Set(monitor.mode === 'group' ? monitor.groupIds : groups.map(g => String(g.id)));
  const multiGroupMonitored = monitor.mode === 'all' || monitoredIds.size > 1;
  const busIndexById = new Map(buses.map((bus, index) => [String(bus.id), { bus, index }]));

  if (!groups.length) {
    buses.forEach((bus, index) => {
      wrap.appendChild(buildBusStrip(bus, index, previousMeters, { monitored: isStripMonitored(bus), allowSolo: true, preserveLevels }));
    });
  } else {
    const assignedBusIds = new Set();
    const visibleGroups = _filterOnlyMonitored && monitor.mode === 'group' && monitoredIds.size
      ? groups.filter(g => monitoredIds.has(String(g.id)))
      : groups;
    const anyGroupHasSource = visibleGroups.some(g => groupFeederSourceIds(g).length > 0);

    const buildGroupSection = (group, { clusterLangLabel = '' } = {}) => {
      const gid = String(group.id || '');
      const name = formatAudioGroupName(group);
      const displayTitle = clusterLangLabel && name.endsWith(`-${clusterLangLabel}`) && name.length > clusterLangLabel.length + 1
        ? name.slice(0, -(clusterLangLabel.length + 1))
        : name;
      const shortLabels = uiChannelLabels(group.layout || 'mono', group.channelOrder, { short: true });
      const members = (group.busIds || [])
        .map((bid, chIdx) => {
          const entry = busIndexById.get(String(bid));
          if (!entry) return null;
          assignedBusIds.add(String(bid));
          return { ...entry, channelTag: shortLabels[chIdx] || `Ch${chIdx + 1}` };
        })
        .filter(Boolean);
      if (!members.length) return null;

      const isSelectedGroup = monitor.mode === 'all' || monitoredIds.has(gid);
      const isEffectivelyMonitored = anyBusSolo
        ? members.some(m => !!m.bus.solo)
        : anyGroupSolo
          ? !!group.solo
          : isSelectedGroup;
      const showGroupSolo = multiGroupMonitored && isSelectedGroup;
      const langInfo = group.language ? audioLanguageInfo(group.language) : null;
      const gVol = groupVolume(group);
      const gDb = volumeToDbText(gVol);
      const rangeText = members.length === 1
        ? `A${members[0].index + 1}`
        : `A${members[0].index + 1}–A${members[members.length - 1].index + 1}`;

      const sizeClass = members.length === 1
        ? ' is-single-track'
        : members.length === 2
          ? ' is-double-track'
          : '';
      const section = document.createElement('div');
      section.className = `mx-group-section${sizeClass}${isEffectivelyMonitored ? ' is-monitored' : ''}${group.muted ? ' is-muted' : ''}${group.collapsed ? ' is-collapsed' : ''}`;
      section.dataset.groupId = gid;
      _renderedGroups.set(gid, group);

      const head = document.createElement('div');
      head.className = 'mx-group-head';
      const feederIds = groupFeederSourceIds(group);
      const allFeedersMuted = feederIds.length > 0 && feederIds.every(isAudioSourceMutedById);
      const isGroupMuted = !!group.muted || (members.length > 0 && members.every(m => !!m.bus.muted)) || allFeedersMuted;
      if (allFeedersMuted) section.classList.add('is-muted');
      const isGroupSolo = !!group.solo || members.some(m => !!m.bus.solo);
      head.innerHTML =
        `<div class="mx-grp-info">` +
          `<button type="button" class="mx-grp-collapse" title="${group.collapsed ? '展開群組逐軌推子' : '摺疊群組'}" aria-expanded="${!group.collapsed}">${group.collapsed ? '▸' : '▾'}</button>` +
          `<span class="mx-grp-dot" style="background:${langInfo?.color || (isEffectivelyMonitored ? '#f59e0b' : '#64748b')}" title="${isEffectivelyMonitored ? '目前監聽中' : '點擊切換監聽此群組'}"></span>` +
          `<span class="mx-grp-title" title="${escapeHTML(name)} (${rangeText}) — 點擊切換監聽；Ctrl+點擊疊聽">${escapeHTML(displayTitle)}</span>` +
          `<span class="mx-grp-range">${rangeText}</span>` +
        `</div>` +
        `<div class="mx-grp-actions">` +
          `<span class="mx-grp-ms">` +
            `<button type="button" class="mx-btn mx-grp-mute ${isGroupMuted ? 'on' : ''}" aria-pressed="${!!isGroupMuted}" title="${isGroupMuted ? '取消靜音群組' : '靜音群組'} ${escapeHTML(name)}（同時套用至匯出）">M</button>` +
            (showGroupSolo ? `<button type="button" class="mx-btn mx-grp-solo ${isGroupSolo ? 'on' : ''}" aria-pressed="${!!isGroupSolo}" title="${isGroupSolo ? '取消獨奏群組' : '獨奏群組'} ${escapeHTML(name)}">S</button>` : '') +
          `</span>` +
          `<button type="button" class="mx-grp-vol" aria-label="${escapeHTML(name)} 群組音量 ${gDb}" title="點擊輸入群組目標 dB；滾輪微調 ±0.5 dB；雙擊歸零 (0.0 dB)">${gDb}</button>` +
        `</div>`;

      head.querySelector('.mx-grp-collapse').onclick = () => {
        group.collapsed = !group.collapsed;
        renderMixer();
      };
      for (const el of head.querySelectorAll('.mx-grp-dot,.mx-grp-title,.mx-grp-range')) {
        el.style.cursor = 'pointer';
        el.onclick = (e) => {
          e.stopPropagation();
          selectMonitorGroup(gid, { toggleLayer: !!(e.ctrlKey || e.metaKey) });
        };
      }
      head.querySelector('.mx-grp-mute').onclick = () => {
        const next = !isGroupMuted;
        group.muted = next;
        if (!next) {
          for (const m of members) m.bus.muted = false;
          for (const sid of feederIds) unmuteAudioSourceById(sid);
        }
        notifyBusChange(null, 'groupMuted', { groupId: gid, muted: next });
        emit('history:record', `${next ? '靜音群組' : '取消靜音群組'}：${name}`);
        showToast(next ? `${name} 已靜音` : `${name} 已取消靜音`);
        refreshBusViews();
      };
      const grpSoloBtn = head.querySelector('.mx-grp-solo');
      if (grpSoloBtn) {
        grpSoloBtn.onclick = () => {
          const next = !isGroupSolo;
          group.solo = next;
          if (!next) for (const m of members) m.bus.solo = false;
          notifyBusChange(null, 'groupSolo', { groupId: gid, solo: next });
          emit('history:record', `${next ? '獨奏群組' : '取消獨奏群組'}：${name}`);
          showToast(next ? `${name} 已開啟群組獨奏` : `${name} 已取消群組獨奏`);
          refreshBusViews();
        };
      }
      const volEl = head.querySelector('.mx-grp-vol');
      volEl.addEventListener('click', async (ce) => {
        ce.stopPropagation();
        if (ce.detail > 1) return;
        const ownsGroup = captureGroupOwnership(group);
        const curVol = groupVolume(group);
        const initial = volumeToDbText(curVol);
        const input = await promptModal(`${name} 群組音量`, '輸入目標 dB（-6、0、2）；相對增減用 +2、+=1.5、-=2', initial);
        if (!ownsGroup() || input === null || input === initial) return;
        const raw = String(input).trim().toLowerCase().replace(/db|分貝/g, '').trim();
        if (!raw) return;
        const currentDb = curVol <= 0 ? -60 : 20 * Math.log10(curVol);
        let targetDb = NaN;
        if (raw === '-inf' || raw === '-∞' || raw === 'inf' || raw === 'mute') targetDb = -60;
        else if (raw.startsWith('+=') || raw.startsWith('-=')) {
          const d = parseFloat(raw.slice(2));
          if (!isNaN(d)) targetDb = raw.startsWith('+=') ? currentDb + d : currentDb - d;
        } else if (raw.startsWith('+') && !isNaN(parseFloat(raw.slice(1)))) {
          targetDb = currentDb + parseFloat(raw.slice(1));
        } else if (!isNaN(parseFloat(raw))) {
          targetDb = parseFloat(raw);
        }
        if (isNaN(targetDb)) {
          showToast('請輸入有效的 dB 數值（例如 -6、0、+2 或 -inf）');
          return;
        }
        const nextVol = volumeFromDb(Math.max(-60, Math.min(MAX_FADER_DB, targetDb)));
        if (nextVol === curVol) return;
        _groupWheelOwners.delete(group);
        group.volume = nextVol;
        notifyBusChange(null, 'groupVolume', { groupId: gid, volume: group.volume });
        emit('history:record', `設定群組音量：${name} (${volumeToDbText(group.volume)})`);
        showToast(`${name} 群組音量已設為 ${volumeToDbText(group.volume)}`);
        refreshBusViews();
      });
      volEl.addEventListener('wheel', (we) => {
        we.preventDefault();
        we.stopPropagation();
        const ownsGroup = captureGroupOwnership(group);
        if (!ownsGroup()) return;
        const step = we.deltaY < 0 ? 0.5 : -0.5;
        const curVol = groupVolume(group);
        const curDb = curVol <= 0 ? -60 : 20 * Math.log10(curVol);
        const nextDb = Math.max(-60, Math.min(MAX_FADER_DB, curDb + step));
        const nextVol = volumeFromDb(nextDb);
        if (nextVol === curVol) return;
        group.volume = nextVol;
        notifyBusChange(null, 'groupVolume', { groupId: gid, volume: group.volume });
        const nextOwner = History.recordCoalesced(`調整群組音量：${name}`, _groupWheelOwners.get(group) || null);
        if (nextOwner) _groupWheelOwners.set(group, nextOwner);
        else _groupWheelOwners.delete(group);
        refreshBusViews();
      }, { passive: false });
      volEl.addEventListener('dblclick', (de) => {
        de.stopPropagation();
        if (!captureGroupOwnership(group)()) return;
        _groupWheelOwners.delete(group);
        group.volume = 1.0;
        notifyBusChange(null, 'groupVolume', { groupId: gid, volume: 1.0 });
        emit('history:record', `重設群組音量：${name}`);
        showToast(`${name} 群組音量已歸零 (0.0 dB)`);
        refreshBusViews();
      });

      section.appendChild(head);

      if (anyGroupHasSource) {
        const srcInfo = describeGroupSourceFiles(group, { maxLen: members.length <= 2 ? 22 : 42 });
        const srcBar = document.createElement('div');
        srcBar.className = `mx-grp-source${srcInfo.count ? '' : ' is-empty'}`;
        srcBar.title = srcInfo.count ? `來源素材：${srcInfo.fullText}` : '此群組尚未接入素材檔案';
        srcBar.textContent = srcInfo.count ? srcInfo.shortText : '未接線素材';
        section.appendChild(srcBar);
      }

      if (!group.collapsed) {
        const body = document.createElement('div');
        body.className = 'mx-group-body';
        for (const member of members) {
          body.appendChild(buildBusStrip(member.bus, member.index, previousMeters, {
            channelTag: member.channelTag,
            monitored: isStripMonitored(member.bus),
            allowSolo: isSelectedGroup,
            preserveLevels,
          }));
        }
        section.appendChild(body);
      } else {
        const summary = document.createElement('div');
        summary.className = 'mx-group-collapsed-summary';
        summary.innerHTML = `<span class="mx-grp-col-count">${members.length} 軌已摺疊</span><span class="mx-grp-col-hint">點擊展開逐軌推子與電平表</span>`;
        summary.onclick = () => { group.collapsed = false; renderMixer(); };
        section.appendChild(summary);
      }
      return section;
    };

    const useLangClusters = shouldGroupAudioByLanguage(visibleGroups);
    if (useLangClusters) {
      const buckets = groupAudioItemsByLanguage(visibleGroups);
      for (const bucket of buckets) {
        const cluster = document.createElement('div');
        const langCollapsed = !!State.audioLanguageCollapsed?.[bucket.key];
        cluster.className = `mx-lang-cluster${langCollapsed ? ' is-collapsed' : ''}`;
        cluster.dataset.audioLangGroup = bucket.key;
        cluster.style.setProperty('--lang-color', bucket.color || '#38bdf8');

        const lHead = document.createElement('div');
        lHead.className = 'mx-lang-cluster-head';
        lHead.innerHTML =
          `<button type="button" class="mx-lang-collapse" aria-expanded="${!langCollapsed}" title="${langCollapsed ? '展開' : '摺疊'}「${escapeHTML(bucket.label)}」音軌">${langCollapsed ? '▸' : '▾'}</button>` +
          `<span class="mx-lang-dot" style="background:${bucket.color || '#38bdf8'}" aria-hidden="true"></span>` +
          `<span class="mx-lang-title">${escapeHTML(bucket.label)}</span>` +
          `<span class="mx-lang-meta">${bucket.items.length}組 · ${bucket.channelCount}軌</span>`;
        const toggleLangCluster = () => {
          if (!State.audioLanguageCollapsed || typeof State.audioLanguageCollapsed !== 'object') State.audioLanguageCollapsed = {};
          if (State.audioLanguageCollapsed[bucket.key]) delete State.audioLanguageCollapsed[bucket.key];
          else State.audioLanguageCollapsed[bucket.key] = true;
          renderMixer();
          emit('timeline:invalidate');
        };
        lHead.querySelector('.mx-lang-collapse').onclick = (e) => { e.stopPropagation(); toggleLangCluster(); };
        lHead.onclick = () => toggleLangCluster();
        cluster.appendChild(lHead);

        if (!langCollapsed) {
          const lBody = document.createElement('div');
          lBody.className = 'mx-lang-cluster-body';
          let added = 0;
          for (const group of bucket.items) {
            const sec = buildGroupSection(group, { clusterLangLabel: bucket.label || '' });
            if (sec) { lBody.appendChild(sec); added++; }
          }
          if (!added) continue;
          cluster.appendChild(lBody);
        } else {
          for (const group of bucket.items) {
            for (const bid of group.busIds || []) assignedBusIds.add(String(bid));
          }
          const summary = document.createElement('div');
          summary.className = 'mx-group-collapsed-summary';
          summary.innerHTML = `<span class="mx-grp-col-count">${bucket.items.length} 組 / ${bucket.channelCount} 軌</span><span class="mx-grp-col-hint">點擊展開「${escapeHTML(bucket.label)}」</span>`;
          summary.onclick = toggleLangCluster;
          cluster.appendChild(summary);
        }
        wrap.appendChild(cluster);
      }
    } else {
      for (const group of visibleGroups) {
        const sec = buildGroupSection(group);
        if (sec) wrap.appendChild(sec);
      }
    }

    // 記錄所有已歸屬群組的 busId（含在僅監聽模式下被隱藏的群組），避免誤列進未編組
    for (const g of groups) {
      for (const bid of g.busIds || []) assignedBusIds.add(String(bid));
    }

    const unassigned = buses
      .map((bus, index) => ({ bus, index }))
      .filter(({ bus }) => !assignedBusIds.has(String(bus.id)));
    if (unassigned.length && !_filterOnlyMonitored) {
      const section = document.createElement('div');
      section.className = 'mx-group-section mx-group-unassigned';
      const head = document.createElement('div');
      head.className = 'mx-group-head';
      head.innerHTML = `<span class="mx-grp-title">未編組音軌</span><span class="mx-grp-range">${unassigned.length} 軌</span>`;
      section.appendChild(head);
      const body = document.createElement('div');
      body.className = 'mx-group-body';
      for (const item of unassigned) {
        body.appendChild(buildBusStrip(item.bus, item.index, previousMeters, { monitored: isStripMonitored(item.bus), preserveLevels }));
      }
      section.appendChild(body);
      wrap.appendChild(section);
    }
  }

  renderMixerUnroutedBar();

  wrap.scrollLeft = prevScrollLeft;
  wrap.scrollTop = prevScrollTop;
  if (bodyEl) {
    bodyEl.scrollLeft = prevBodyScrollLeft;
    bodyEl.scrollTop = prevBodyScrollTop;
  }

  if (panelOpen) {
    const panel = $('mixerPanel');
    if (panel) keepPanelInViewport(panel);
  }
  if (_detachedMixerOpen) syncDetachedMixerState();

  // 同步 bus 通知可能重繪數次；只接回本次被移除的控制焦點，不搶走其他外部控制的焦點。
  if (ownsFocus?.() && restoreFocus && focusedEl && !focusedEl.isConnected && document.activeElement === document.body
    && panelOpen) {
    restoreFocus()?.focus({ preventScroll: true });
  }
}

/* 電平表的 bus 輸入一律問 Media，不要自己過濾 Media.tracks 或重算 gain。
   判定與完整增益的家在 project-audio.js（由 Media.routedTrackStatesForBus 暴露）。 */
function _busRouteStates(interpretation,bus){
  return interpretation.routedTrackStatesForBus(bus?.id,{requireAnalyser:false});
}
function _busLevel(inputs,busId,samples){
  if(!inputs.length) return {level:0};
  const native=inputs.filter(({track})=>Array.isArray(track.meterBusLevels));
  const unavailable={level:null,reason:'等待目前來源的音量取樣'};
  const unrelated={level:null,reason:'此軌的混合來源尚無同步電平資料；音訊快取完成後會恢復'};
  if(native.length){
    const levels=native[0].track.meterBusLevels;
    if(native.length!==inputs.length||native.some(({track})=>track.meterBusLevels!==levels)) return unrelated;
    const level=levels.find(item=>item.busId===String(busId))?.level;
    return Number.isFinite(level)&&level>=0?{level}:unavailable;
  }
  if(inputs.length===1&&!inputs[0].track.analyser&&Number.isFinite(inputs[0].track.meterPeak)){
    return {level:Math.max(0,inputs[0].track.meterPeak)*inputs[0].gain};
  }
  if(inputs.every(({track})=>!track.analyser&&!Number.isFinite(track.meterPeak))) return {level:0};
  let clock,frames=Infinity;
  const pcm=[];
  for(const {track,gain} of inputs){
    if(!track.analyser) return unavailable;
    if(pcm.length&&track.analyser.context!==clock) return unrelated;
    clock=track.analyser.context;
    if(!samples.has(track)){
      try{
        const size=track.analyser.fftSize||1024;
        if(track._mbuf?.length!==size) track._mbuf=new Float32Array(size);
        track.analyser.getFloatTimeDomainData(track._mbuf);
        samples.set(track,track._mbuf);
      }catch{ samples.set(track,null); }
    }
    const data=samples.get(track);
    if(!data?.length) return unavailable;
    frames=Math.min(frames,data.length);
    pcm.push({data,gain});
  }
  let level=0;
  for(let frame=0;frame<frames;frame++){
    let sum=0;
    for(const {data,gain} of pcm) sum+=data[data.length-frames+frame]*gain;
    if(!Number.isFinite(sum)) return unavailable;
    level=Math.max(level,Math.abs(sum));
  }
  return {level};
}

/**
 * 完整重設混音器（音量推子與群組微調全部歸零 0 dB，並解除所有靜音與獨奏）
 */
function mixerReset(){
  cancelVolumeEdits();
  const buses=projectBuses();
  if(!buses.length){ showToast('尚未建立專案音訊軌'); return; }
  for(const bus of buses){
    bus.solo=false;
    bus.muted=false;
    bus.volume=1.0;
  }
  for(const group of projectGroups()){
    _groupWheelOwners.delete(group);
    group.solo=false;
    group.muted=false;
    group.volume=1.0;
  }
  clearMeterStrips();
  notifyBusChange(null,'reset',true);
  notifyBusChange(null,'zeroFaders',1.0);
  emit('history:record','重設專案音訊軌混音（推子 0 dB，取消靜音）');
  showToast('混音器已完全重設（推子 0 dB，取消靜音）');
  refreshBusViews();
}

/**
 * 智慧切換全軌靜音／取消靜音
 */
function mixerMuteAll(){
  const buses=projectBuses();
  if(!buses.length){ showToast('尚未建立專案音訊軌'); return; }
  const allMuted = buses.every(bus => bus.muted);
  const nextMuted = !allMuted;
  for(const bus of buses){
    bus.solo=false;
    bus.muted=nextMuted;
  }
  notifyBusChange(null,'muteAll',nextMuted);
  emit('history:record', nextMuted ? '靜音所有專案音訊軌' : '取消靜音所有專案音訊軌');
  showToast(nextMuted ? '已靜音所有音訊軌' : '已取消全軌靜音');
  refreshBusViews();
}

/**
 * 將所有專案音量推子設為 0.0 dB (Unity Gain 1.0)
 */
function mixerZeroFaders(){
  cancelVolumeEdits();
  const buses=projectBuses();
  if(!buses.length){ showToast('尚未建立專案音訊軌'); return; }
  for(const bus of buses){
    bus.volume = 1.0;
  }
  for(const group of projectGroups()){
    _groupWheelOwners.delete(group);
    group.volume = 1.0;
  }
  notifyBusChange(null,'zeroFaders',1.0);
  emit('history:record','將所有音訊軌音量歸零 (0 dB)');
  showToast('所有音量推子已歸零 (0.0 dB)');
  refreshBusViews();
}

function mixerCenterPans(){
  // no-op: 由群組聲道位置決定監聽聲像
}

function applyDbStringToBus(bus, text, index = 0, pendingEdit=null){
  if(!bus || text == null) return false;
  const edit=pendingEdit || beginBusVolumeEdit(bus,index,null,'設定音訊軌音量');
  if(!edit) return false;
  const raw = String(text).trim().toLowerCase().replace(/db|分貝/g, '').trim();
  if(!raw){
    const restored = edit.cancel();
    if(restored) refreshBusViews();
    return false;
  }

  const currentVol = busVolume(bus);
  const currentDb = currentVol <= 0 ? -60 : 20 * Math.log10(currentVol);
  let targetDb = currentDb;

  if(raw === '-inf' || raw === '-∞' || raw === 'inf' || raw === 'mute'){
    targetDb = -60;
  }else if(raw.startsWith('+=') || raw.startsWith('-=')){
    const delta = parseFloat(raw.slice(2));
    if(!isNaN(delta)){
      targetDb = raw.startsWith('+=') ? currentDb + delta : currentDb - delta;
    }
  }else if(raw.startsWith('+') && !isNaN(parseFloat(raw.slice(1)))){
    targetDb = currentDb + parseFloat(raw.slice(1));
  }else if(!isNaN(parseFloat(raw))){
    targetDb = parseFloat(raw);
  }else{
    const restored = edit.cancel();
    showToast('請輸入有效的 dB 數值（例如 -6、0、+2 或 -inf）');
    if(restored) refreshBusViews();
    return false;
  }

  targetDb = Math.max(-60, Math.min(MAX_FADER_DB, targetDb));
  const changed=edit.commit(volumeFromDb(targetDb));
  if(changed){
    const dbText = volumeToDbText(bus.volume);
    showToast(`${busLabel(bus, index)} 音量已設為 ${dbText}`);
    refreshBusViews();
  }
  return changed;
}

async function mixerAdjustAllDb(deltaInput){
  cancelVolumeEdits();
  const buses = projectBuses();
  if(!buses.length){ showToast('尚未建立專案音訊軌'); return; }

  let delta = deltaInput;
  if(delta === undefined || delta === null){
    const ownsWorkspace=Project.captureWorkspaceOwnership();
    const before=buses.map(bus=>bus.volume);
    const release=History.beginPreview(buses.map(target=>({target,fields:[]})),ownsWorkspace);
    const input = await promptModal('全部音訊軌音量','輸入增減的 dB 數值（例：+2 為全軌增加 2 dB，-3 為全軌減少 3 dB）','+0.0');
    const current=release.isCurrent() && State.audioProject?.buses?.length===buses.length
      && buses.every((bus,index)=>State.audioProject.buses[index]===bus && Object.is(bus.volume,before[index]));
    release();
    if(!current) return;
    if(input === null) return;
    const clean = String(input).trim().toLowerCase().replace(/db|分貝/g, '').trim();
    if(!clean) return;
    delta = parseFloat(clean);
  }else{
    delta = Number(delta);
  }

  if(isNaN(delta) || Math.abs(delta) < 0.001) return;

  for(const bus of buses){
    const currentVol = busVolume(bus);
    const currentDb = currentVol <= 0 ? -60 : 20 * Math.log10(currentVol);
    const targetDb = Math.max(-60, Math.min(MAX_FADER_DB, currentDb + delta));
    bus.volume = volumeFromDb(targetDb);
  }

  notifyBusChange(null, 'adjustAllDb', delta);
  emit('history:record', `所有音訊軌音量${delta > 0 ? '增加' : '減少'} ${Math.abs(delta)} dB`);
  showToast(`所有音訊軌音量${delta > 0 ? '增加' : '減少'} ${Math.abs(delta)} dB`);
  refreshBusViews();
}

let _nativeMeterCleared = false;

function updateMeters(){
  const visible = isMixerVisible();
  if(!visible||!_meterStrips.length){
    if(!visible) _mixerPanelOpen=false;
    if(!_nativeMeterCleared){ Media.clearNativeMeter?.(); _nativeMeterCleared=true; }
    for(const strip of _meterStrips){
      strip.level=0; strip.peakH=0; strip.peakT=0;
    }
    return false;
  }
  _nativeMeterCleared=false;
  const now=performance.now();

  const interpretation=Media.projectAudioInterpretation({metering:true});
  const samples=new Map();
  let anyActive=!!Media.playing;
  const detachedFrames = _detachedMixerOpen ? [] : null;

  for(const strip of _meterStrips){
    const measured=State.muted?{level:0}:_busLevel(_busRouteStates(interpretation,strip.bus),strip.bus.id,samples);
    const maxLevel=measured.level??0;
    if(measured.level===null) strip.level=0;

    strip.level = Math.max(maxLevel, (strip.level || 0) * 0.85);
    if(strip.level < 1e-4) strip.level = 0;
    const db = strip.level > 1e-4 ? 20 * Math.log10(strip.level) : METER_FLOOR_DB;
    const height = meterHeight(db);

    const nextMask = (100 - height).toFixed(1) + '%';
    if(strip.mask && strip._lastMask !== nextMask){
      strip._lastMask = nextMask;
      strip.mask.style.height = nextMask;
    }

    if(height >= (strip.peakH || 0)){ strip.peakH = height; strip.peakT = now; }
    else if(now - (strip.peakT || 0) > 900){ strip.peakH = Math.max(0, (strip.peakH || 0) - 1.6); }
    const nextPeak = (strip.peakH || 0).toFixed(1) + '%';
    if(strip.peak && strip._lastPeak !== nextPeak){
      strip._lastPeak = nextPeak;
      strip.peak.style.bottom = nextPeak;
    }
    const peakActive = (strip.peakH || 0) > 0.2;
    strip.peak?.classList.toggle('is-active', peakActive);

    if(strip.level > 0 || (strip.peakH || 0) > 0) anyActive = true;

    if(maxLevel >= 0.999){
      strip.clipped = true;
      if(strip.led) strip.led.classList.add('clip');
    }

    const dbText = measured.level===null?'—':levelToDbText(maxLevel);
    const nextTitle = measured.reason||'';
    const isSilent = dbText === '-∞' || dbText === '—';
    const isOver = maxLevel >= 0.999 || !!strip.clipped;
    if(strip.valEl){
      if(strip._lastDbText !== dbText){
        strip._lastDbText = dbText;
        strip.valEl.textContent = dbText;
        strip.valEl.classList.toggle('is-silent', isSilent);
      }
      if(strip._lastTitle !== nextTitle){
        strip._lastTitle = nextTitle;
        strip.valEl.title = nextTitle;
      }
      if(maxLevel >= 0.999){
        strip.valEl.classList.add('is-over');
      }else if(!strip.clipped){
        strip.valEl.classList.remove('is-over');
      }
    }
    if(detachedFrames){
      detachedFrames.push({
        id: String(strip.bus.id || ''),
        mask: nextMask,
        peak: nextPeak,
        peakActive,
        clipped: !!strip.clipped,
        dbText,
        isSilent,
        isOver,
        title: nextTitle,
      });
    }
  }
  if(detachedFrames && detachedFrames.length){
    mixerDeskBridge()?.syncMixerLevels?.(detachedFrames);
  }
  return anyActive;
}

function buildDetachedMixerSnapshot(){
  const buses = projectBuses();
  const groups = projectGroups();
  if (groups.length <= 1) _filterOnlyMonitored = false;
  const monitor = currentMonitor();
  const monitorMap = computeProjectMonitorMap(State.audioProject);
  const isStripMonitored = (bus) => {
    const info = monitorMap.get(String(bus?.id || ''));
    return info ? !!info.audible : !bus?.muted;
  };
  const anyBusSolo = buses.some(bus => !!bus.solo);
  const anyGroupSolo = !anyBusSolo && groups.some(group => !!group.solo);
  const selectedIds = new Set(monitor.mode === 'group' ? monitor.groupIds : []);
  const monitoredIds = new Set(monitor.mode === 'group' ? monitor.groupIds : groups.map(g => String(g.id)));
  const multiGroupMonitored = monitor.mode === 'all' || monitoredIds.size > 1;
  const busIndexById = new Map(buses.map((bus, index) => [String(bus.id), { bus, index }]));
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');

  const serializeStrip = (bus, index, { channelTag = '', allowSolo = true } = {}) => {
    const lbl = busLabel(bus, index);
    const rawName = busName(bus, index);
    const isDefaultName = rawName === lbl || rawName === `音訊軌 ${index + 1}`;
    return {
      id: String(bus.id || ''),
      index,
      label: lbl,
      name: rawName,
      customName: isDefaultName ? '' : rawName,
      channelTag,
      muted: !!bus.muted,
      solo: !!bus.solo,
      allowSolo: !!allowSolo,
      monitored: isStripMonitored(bus),
      volume: busVolume(bus),
      dbText: volumeToDbText(busVolume(bus)),
    };
  };

  const useLangBuckets = shouldGroupAudioByLanguage(groups);
  const monNameCounts = new Map();
  for (const g of groups) {
    const n = formatAudioGroupName(g);
    monNameCounts.set(n, (monNameCounts.get(n) || 0) + 1);
  }
  const monBucketsRaw = useLangBuckets ? groupAudioItemsByLanguage(groups) : [{ key: '', label: '', shortLabel: '', color: '#38bdf8', items: groups }];
  const monitorBar = {
    hasGroups: groups.length > 0,
    groupCount: groups.length,
    mode: monitor.mode,
    useLangBuckets,
    monoCheck: !!monitor.monoCheck,
    followSubtitleLanguage: !!monitor.followSubtitleLanguage,
    filterOnlyMonitored: !!_filterOnlyMonitored,
    allCollapsed: groups.length > 0 && groups.every(g => !!g.collapsed),
    soloBadgeText: anyBusSolo ? '單軌獨奏' : (anyGroupSolo ? '群組獨奏' : ''),
    buckets: monBucketsRaw.map(b => ({
      key: b.key || '',
      label: b.label || '',
      shortLabel: b.shortLabel || b.label || '',
      color: b.color || '#38bdf8',
      items: (b.items || []).map(group => {
        const id = String(group.id || '');
        const name = formatAudioGroupName(group);
        const langInfo = group.language ? audioLanguageInfo(group.language) : null;
        const srcInfo = describeGroupSourceFiles(group, { maxLen: 14 });
        return {
          id,
          name,
          sourceShort: (monNameCounts.get(name) || 0) > 1 ? srcInfo.shortText : '',
          sourceFull: srcInfo.fullText,
          active: monitor.mode === 'group' && selectedIds.has(id),
          isAll: monitor.mode === 'all',
          selected: monitor.mode === 'all' || selectedIds.has(id),
          muted: !!group.muted,
          dotColor: langInfo?.color || '#f59e0b',
        };
      }),
    })),
  };

  const assignedBusIds = new Set();
  for (const g of groups) {
    for (const bid of g.busIds || []) assignedBusIds.add(String(bid));
  }

  const anyGroupHasSource = groups.some(g => groupFeederSourceIds(g).length > 0);
  const serializeGroup = (group, { clusterLangLabel = '' } = {}) => {
    const gid = String(group.id || '');
    const fullName = formatAudioGroupName(group);
    const displayTitle = clusterLangLabel && fullName.endsWith(`-${clusterLangLabel}`) && fullName.length > clusterLangLabel.length + 1
      ? fullName.slice(0, -(clusterLangLabel.length + 1))
      : fullName;
    const shortLabels = uiChannelLabels(group.layout || 'mono', group.channelOrder, { short: true });
    const members = (group.busIds || [])
      .map((bid, chIdx) => {
        const entry = busIndexById.get(String(bid));
        if (!entry) return null;
        return { ...entry, channelTag: shortLabels[chIdx] || `Ch${chIdx + 1}` };
      })
      .filter(Boolean);
    if (!members.length) return null;

    const isSelectedGroup = monitor.mode === 'all' || monitoredIds.has(gid);
    const isEffectivelyMonitored = anyBusSolo
      ? members.some(m => !!m.bus.solo)
      : anyGroupSolo
        ? !!group.solo
        : isSelectedGroup;
    const langInfo = group.language ? audioLanguageInfo(group.language) : null;
    const feederIds = groupFeederSourceIds(group);
    const allFeedersMuted = feederIds.length > 0 && feederIds.every(isAudioSourceMutedById);
    const isMuted = !!group.muted || (members.length > 0 && members.every(m => !!m.bus.muted)) || allFeedersMuted;
    const isSolo = !!group.solo || members.some(m => !!m.bus.solo);
    const rangeText = members.length === 1
      ? `A${members[0].index + 1}`
      : `A${members[0].index + 1}–A${members[members.length - 1].index + 1}`;
    const sizeClass = members.length === 1 ? ' is-single-track' : (members.length === 2 ? ' is-double-track' : '');
    const srcInfo = anyGroupHasSource ? describeGroupSourceFiles(group, { maxLen: members.length <= 2 ? 22 : 42 }) : { count: 0, shortText: '', fullText: '' };

    return {
      id: gid,
      fullName,
      displayTitle,
      rangeText,
      sizeClass,
      showSourceBar: anyGroupHasSource,
      sourceShort: srcInfo.shortText,
      sourceFull: srcInfo.fullText,
      dotColor: langInfo?.color || (isEffectivelyMonitored ? '#f59e0b' : '#64748b'),
      isEffectivelyMonitored,
      isMuted,
      isSolo,
      showGroupSolo: multiGroupMonitored && isSelectedGroup,
      collapsed: !!group.collapsed,
      memberCount: members.length,
      dbText: volumeToDbText(groupVolume(group)),
      strips: members.map(m => serializeStrip(m.bus, m.index, { channelTag: m.channelTag, allowSolo: isSelectedGroup })),
    };
  };

  let layoutMode = 'flat';
  let flatStrips = [];
  let langClusters = [];
  let serializedGroups = [];
  if (!groups.length) {
    layoutMode = 'flat';
    flatStrips = buses.map((bus, idx) => serializeStrip(bus, idx, { allowSolo: true }));
  } else {
    const visibleGroups = _filterOnlyMonitored && monitor.mode === 'group' && monitoredIds.size
      ? groups.filter(g => monitoredIds.has(String(g.id)))
      : groups;
    if (shouldGroupAudioByLanguage(visibleGroups)) {
      layoutMode = 'lang-clusters';
      const buckets = groupAudioItemsByLanguage(visibleGroups);
      langClusters = buckets.map(bucket => {
        const collapsed = !!State.audioLanguageCollapsed?.[bucket.key];
        const grpList = bucket.items.map(g => serializeGroup(g, { clusterLangLabel: bucket.label || '' })).filter(Boolean);
        return {
          key: bucket.key,
          label: bucket.label,
          color: bucket.color || '#38bdf8',
          collapsed,
          groupCount: bucket.items.length,
          channelCount: bucket.channelCount,
          groups: grpList,
        };
      }).filter(c => c.groups.length > 0 || c.collapsed);
    } else {
      layoutMode = 'groups';
      serializedGroups = visibleGroups.map(g => serializeGroup(g)).filter(Boolean);
    }
  }

  const unassignedStrips = !_filterOnlyMonitored
    ? buses
        .map((bus, index) => ({ bus, index }))
        .filter(({ bus }) => !assignedBusIds.has(String(bus.id)))
        .map(({ bus, index }) => serializeStrip(bus, index, { allowSolo: true }))
    : [];

  const { unrouted, stacked } = collectMixerSourceAlerts();
  return {
    busCount: buses.length,
    allMuted: buses.length > 0 && buses.every(b => !!b.muted),
    isMac,
    toggleBinds: Array.isArray(State.keymap?.toggle_mixer)
      ? State.keymap.toggle_mixer.filter(b => b && (b.key || b.code))
      : [{ key: 'r' }],
    monitorBar,
    layoutMode,
    flatStrips,
    langClusters,
    groups: serializedGroups,
    unassignedStrips,
    unrouted: unrouted.map(item => ({
      sourceId: item.sourceId,
      name: item.displayName || item.name,
      detail: item.routedChannels > 0
        ? `剩 ${item.unconfiguredChannels}/${item.totalChannels} 聲道未配置`
        : `${item.unconfiguredChannels} 聲道未配置`,
    })),
    stacked: stacked.map(item => ({
      sourceId: item.sourceId,
      name: item.displayName || item.name,
      detail: `與 ${item.sharedWithName} 共用 ${item.busRange}`,
    })),
  };
}

function syncDetachedMixerState(){
  if (!_detachedMixerOpen) return;
  mixerDeskBridge()?.syncMixerState?.(buildDetachedMixerSnapshot());
}
on('keymap:changed', syncDetachedMixerState);

function detachMixerWindow(bounds = null){
  const bridge = mixerDeskBridge();
  if (!bridge?.openMixerWindow) {
    showToast('獨立音量表視窗僅支援桌面版');
    return false;
  }
  closePanel('mixerPanel');
  _detachedMixerOpen = true;
  if (!State.mixerDetached) {
    State.mixerDetached = true;
    saveConfig();
  }
  renderMixer();
  const payload = buildDetachedMixerSnapshot();
  if (bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)) {
    payload.bounds = { x: Math.round(bounds.x), y: Math.round(bounds.y) };
  }
  bridge.openMixerWindow(payload);
  syncMixerToggleExpanded();
  emit('ticker:wake');
  return true;
}

function dockMixerWindow({ reopenPanel = true } = {}){
  const bridge = mixerDeskBridge();
  if (State.mixerDetached) {
    State.mixerDetached = false;
    saveConfig();
  }
  if (_detachedMixerOpen) {
    _detachedMixerOpen = false;
    bridge?.closeMixerWindow?.();
  }
  if (reopenPanel) {
    const panel = $('mixerPanel');
    if (panel && !panel.classList.contains('show')) togglePanel('mixerPanel');
    renderMixer();
  }
  syncMixerToggleExpanded();
}

function toggleMixer(){
  const bridge = mixerDeskBridge();
  if (_detachedMixerOpen) {
    _detachedMixerOpen = false;
    bridge?.closeMixerWindow?.();
    syncMixerToggleExpanded();
    return;
  }
  if (IS_DESKTOP && State.mixerDetached && bridge?.openMixerWindow) {
    _detachedMixerOpen = true;
    renderMixer();
    bridge.openMixerWindow(buildDetachedMixerSnapshot());
    syncMixerToggleExpanded();
    emit('ticker:wake');
    return;
  }
  togglePanel('mixerPanel');
  renderMixer();
  syncMixerToggleExpanded();
}

function handleDetachedMixerClosed(){
  if (!_detachedMixerOpen) return;
  _detachedMixerOpen = false;
  syncMixerToggleExpanded();
}

function handleDetachedMixerCommand(cmd){
  if (!cmd || typeof cmd !== 'object') return;
  const buses = projectBuses();
  const groups = projectGroups();
  const findBus = (busId) => {
    const idx = buses.findIndex(b => String(b.id) === String(busId));
    return idx >= 0 ? { bus: buses[idx], index: idx } : null;
  };
  const findGroup = (groupId) => groups.find(g => String(g.id) === String(groupId)) || null;

  switch (cmd.type) {
    case 'toggle-mixer':
      toggleMixer();
      return;
    case 'dock':
      dockMixerWindow({ reopenPanel: true });
      return;
    case 'open-project-settings':
      emit('mixer:openProjectSettings');
      return;
    case 'open-source-routing': {
      const { unrouted, stacked } = collectMixerSourceAlerts();
      const item = [...unrouted, ...stacked].find(it => String(it.sourceId) === String(cmd.sourceId));
      if (item?.isExternal) window.AudioRouting?.openForSource?.(item.sourceId);
      else if (item?.clipId) window.AudioRouting?.openForClip?.(item.clipId);
      else if (cmd.sourceId) window.AudioRouting?.openForSource?.(String(cmd.sourceId));
      return;
    }
    case 'split-stacked-source': {
      const { stacked } = collectMixerSourceAlerts();
      const item = stacked.find(it => String(it.sourceId) === String(cmd.sourceId));
      if (item) separateStackedSourceToNewTracks(item);
      return;
    }
    case 'mixer-zero-faders':
      mixerZeroFaders();
      return;
    case 'mixer-adjust-all-db':
      void mixerAdjustAllDb(Number(cmd.delta));
      return;
    case 'mixer-mute-all':
      mixerMuteAll();
      return;
    case 'mixer-clear-clips':
      mixerClearClips();
      return;
    case 'mixer-clear-solo':
      mixerClearSolo();
      return;
    case 'mixer-reset':
      mixerReset();
      return;
    case 'monitor-group':
      selectMonitorGroup(String(cmd.groupId || ''), { toggleLayer: !!cmd.toggleLayer });
      return;
    case 'monitor-lang-bucket': {
      const buckets = groupAudioItemsByLanguage(groups);
      const bucket = buckets.find(b => b.key === cmd.langKey);
      if (!bucket) return;
      const bucketIds = bucket.items.map(g => String(g.id || '')).filter(Boolean);
      if (!bucketIds.length) return;
      const cur = ensureProjectMonitor();
      if (cmd.toggleLayer) {
        const next = new Set(cur.mode === 'group' ? cur.groupIds : groups.map(g => String(g.id)));
        const allSelected = bucketIds.every(gid => next.has(gid));
        if (allSelected && next.size > bucketIds.length) bucketIds.forEach(gid => next.delete(gid));
        else bucketIds.forEach(gid => next.add(gid));
        State.audioProject.monitor = normalizeMonitorState({ ...cur, mode: 'group', groupIds: [...next] }, groups);
        pruneSoloForMonitor(State.audioProject.monitor, groups, buses);
        showToast(`疊聽類別：${bucket.label}`);
        notifyMonitorChange('group', State.audioProject.monitor);
      } else {
        const preferred = bucket.items.find(g => !String(g.role || '').endsWith('ME') && g.role !== 'HI' && g.role !== 'VI-N') || bucket.items[0];
        if (preferred?.id) selectMonitorGroup(String(preferred.id), { toggleLayer: false });
      }
      return;
    }
    case 'monitor-all': {
      const cur = ensureProjectMonitor();
      State.audioProject.monitor = normalizeMonitorState({ ...cur, mode: 'all' }, groups);
      showToast('監聽模式：全部音軌群組');
      notifyMonitorChange('mode', 'all');
      return;
    }
    case 'toggle-mono-check': {
      const cur = ensureProjectMonitor();
      cur.monoCheck = !cur.monoCheck;
      showToast(cur.monoCheck ? '已開啟 Mono Check（單聲道相位檢查）' : '已恢復立體聲監聽');
      notifyMonitorChange('monoCheck', cur.monoCheck);
      return;
    }
    case 'toggle-follow-subtitle': {
      const cur = ensureProjectMonitor();
      cur.followSubtitleLanguage = !cur.followSubtitleLanguage;
      showToast(cur.followSubtitleLanguage ? '監聽將跟隨字幕軌語言自動切換' : '已關閉監聽跟隨字幕語言');
      if (cur.followSubtitleLanguage) syncMonitorToSubtitleTrack({ silent: true });
      notifyMonitorChange('followSubtitleLanguage', cur.followSubtitleLanguage);
      return;
    }
    case 'toggle-filter-monitored':
      _filterOnlyMonitored = !_filterOnlyMonitored;
      renderMixer();
      return;
    case 'toggle-collapse-all': {
      const next = !groups.every(g => !!g.collapsed);
      for (const g of groups) g.collapsed = next;
      renderMixer();
      return;
    }
    case 'lang-toggle-collapse': {
      const key = String(cmd.langKey || '');
      if (!key) return;
      if (!State.audioLanguageCollapsed || typeof State.audioLanguageCollapsed !== 'object') State.audioLanguageCollapsed = {};
      if (State.audioLanguageCollapsed[key]) delete State.audioLanguageCollapsed[key];
      else State.audioLanguageCollapsed[key] = true;
      renderMixer();
      emit('timeline:invalidate');
      return;
    }
    case 'group-toggle-collapse': {
      const group = findGroup(cmd.groupId);
      if (!group) return;
      group.collapsed = !group.collapsed;
      renderMixer();
      return;
    }
    case 'group-mute': {
      const group = findGroup(cmd.groupId);
      if (!group) return;
      const name = formatAudioGroupName(group);
      const members = (group.busIds || []).map(bid => buses.find(b => String(b.id) === String(bid))).filter(Boolean);
      const feederIds = groupFeederSourceIds(group);
      const allFeedersMuted = feederIds.length > 0 && feederIds.every(isAudioSourceMutedById);
      const isGroupMuted = !!group.muted || (members.length > 0 && members.every(b => !!b.muted)) || allFeedersMuted;
      const next = !isGroupMuted;
      group.muted = next;
      if (!next) {
        for (const b of members) b.muted = false;
        for (const sid of feederIds) unmuteAudioSourceById(sid);
      }
      notifyBusChange(null, 'groupMuted', { groupId: String(group.id), muted: next });
      emit('history:record', `${next ? '靜音群組' : '取消靜音群組'}：${name}`);
      showToast(next ? `${name} 已靜音` : `${name} 已取消靜音`);
      refreshBusViews();
      return;
    }
    case 'group-solo': {
      const group = findGroup(cmd.groupId);
      if (!group) return;
      const name = formatAudioGroupName(group);
      const members = (group.busIds || []).map(bid => buses.find(b => String(b.id) === String(bid))).filter(Boolean);
      const isGroupSolo = !!group.solo || members.some(b => !!b.solo);
      const next = !isGroupSolo;
      group.solo = next;
      if (!next) for (const b of members) b.solo = false;
      notifyBusChange(null, 'groupSolo', { groupId: String(group.id), solo: next });
      emit('history:record', `${next ? '獨奏群組' : '取消獨奏群組'}：${name}`);
      showToast(next ? `${name} 已開啟群組獨奏` : `${name} 已取消群組獨奏`);
      refreshBusViews();
      return;
    }
    case 'group-volume-wheel': {
      const group = findGroup(cmd.groupId);
      if (!group || !captureGroupOwnership(group)()) return;
      const step = Number(cmd.step) > 0 ? 0.5 : -0.5;
      const curVol = groupVolume(group);
      const curDb = curVol <= 0 ? -60 : 20 * Math.log10(curVol);
      const nextVol = volumeFromDb(Math.max(-60, Math.min(MAX_FADER_DB, curDb + step)));
      if (nextVol === curVol) return;
      group.volume = nextVol;
      notifyBusChange(null, 'groupVolume', { groupId: String(group.id), volume: group.volume });
      const nextOwner = History.recordCoalesced(`調整群組音量：${formatAudioGroupName(group)}`, _groupWheelOwners.get(group) || null);
      if (nextOwner) _groupWheelOwners.set(group, nextOwner);
      else _groupWheelOwners.delete(group);
      refreshBusViews();
      return;
    }
    case 'group-volume-reset': {
      const group = findGroup(cmd.groupId);
      if (!group || !captureGroupOwnership(group)()) return;
      _groupWheelOwners.delete(group);
      group.volume = 1.0;
      notifyBusChange(null, 'groupVolume', { groupId: String(group.id), volume: 1.0 });
      emit('history:record', `重設群組音量：${formatAudioGroupName(group)}`);
      showToast(`${formatAudioGroupName(group)} 群組音量已歸零 (0.0 dB)`);
      refreshBusViews();
      return;
    }
    case 'group-volume-db-string': {
      const group = findGroup(cmd.groupId);
      if (!group || !captureGroupOwnership(group)()) return;
      const raw = String(cmd.input ?? '').trim().toLowerCase().replace(/db|分貝/g, '').trim();
      if (!raw) return;
      const curVol = groupVolume(group);
      const currentDb = curVol <= 0 ? -60 : 20 * Math.log10(curVol);
      let targetDb = NaN;
      if (raw === '-inf' || raw === '-∞' || raw === 'inf' || raw === 'mute') targetDb = -60;
      else if (raw.startsWith('+=') || raw.startsWith('-=')) {
        const d = parseFloat(raw.slice(2));
        if (!isNaN(d)) targetDb = raw.startsWith('+=') ? currentDb + d : currentDb - d;
      } else if (raw.startsWith('+') && !isNaN(parseFloat(raw.slice(1)))) {
        targetDb = currentDb + parseFloat(raw.slice(1));
      } else if (!isNaN(parseFloat(raw))) {
        targetDb = parseFloat(raw);
      }
      if (isNaN(targetDb)) { showToast('請輸入有效的 dB 數值（例如 -6、0、+2 或 -inf）'); return; }
      const nextVol = volumeFromDb(Math.max(-60, Math.min(MAX_FADER_DB, targetDb)));
      if (nextVol === curVol) return;
      _groupWheelOwners.delete(group);
      group.volume = nextVol;
      notifyBusChange(null, 'groupVolume', { groupId: String(group.id), volume: group.volume });
      emit('history:record', `設定群組音量：${formatAudioGroupName(group)} (${volumeToDbText(group.volume)})`);
      refreshBusViews();
      return;
    }
    case 'bus-mute': {
      const hit = findBus(cmd.busId);
      if (!hit) return;
      hit.bus.muted = !hit.bus.muted;
      notifyBusChange(hit.bus, 'muted', hit.bus.muted);
      recordBusHistory(hit.bus.muted ? '靜音音訊軌' : '取消靜音音訊軌', hit.bus, hit.index);
      showToast(hit.bus.muted ? `${busLabel(hit.bus, hit.index)} 已靜音` : `${busLabel(hit.bus, hit.index)} 已取消靜音`);
      refreshBusViews();
      return;
    }
    case 'bus-solo': {
      const hit = findBus(cmd.busId);
      if (!hit) return;
      hit.bus.solo = !hit.bus.solo;
      notifyBusChange(hit.bus, 'solo', hit.bus.solo);
      recordBusHistory(hit.bus.solo ? '獨奏音訊軌' : '取消獨奏音訊軌', hit.bus, hit.index);
      showToast(hit.bus.solo ? `${busLabel(hit.bus, hit.index)} 已開啟獨奏` : `${busLabel(hit.bus, hit.index)} 已取消獨奏`);
      refreshBusViews();
      return;
    }
    case 'bus-volume-preview': {
      const hit = findBus(cmd.busId);
      if (!hit) return;
      const clamped = Math.max(0, Math.min(4, Number(cmd.volume) || 0));
      const edit = volumeEdits.get(hit.bus) || beginBusVolumeEdit(hit.bus, hit.index, null, '調整音訊軌音量');
      edit?.preview(clamped);
      return;
    }
    case 'bus-volume-commit': {
      const hit = findBus(cmd.busId);
      if (!hit) return;
      const clamped = Math.max(0, Math.min(4, Number(cmd.volume) || 0));
      const edit = volumeEdits.get(hit.bus) || beginBusVolumeEdit(hit.bus, hit.index, null, '調整音訊軌音量');
      if (edit?.commit(clamped)) refreshBusViews();
      else syncDetachedMixerState();
      return;
    }
    case 'bus-volume-reset': {
      const hit = findBus(cmd.busId);
      if (!hit) return;
      _busWheelOwners.delete(hit.bus);
      const edit = volumeEdits.get(hit.bus) || beginBusVolumeEdit(hit.bus, hit.index, null, '重設音訊軌音量');
      if (edit?.commit(1.0)) {
        showToast(`${busLabel(hit.bus, hit.index)} 音量已歸零 (0.0 dB)`);
        refreshBusViews();
      }
      return;
    }
    case 'bus-volume-wheel': {
      const hit = findBus(cmd.busId);
      if (!hit || !captureBusOwnership(hit.bus)()) return;
      const step = Number(cmd.step) > 0 ? 0.5 : -0.5;
      const curVol = busVolume(hit.bus);
      const curDb = curVol <= 0 ? -60 : 20 * Math.log10(curVol);
      const nextVol = volumeFromDb(Math.max(-60, Math.min(MAX_FADER_DB, curDb + step)));
      if (nextVol === curVol) return;
      volumeEdits.get(hit.bus)?.cancel();
      const dir = Math.sign(step);
      const prevEntry = _busWheelOwners.get(hit.bus);
      const prevOwner = (prevEntry && prevEntry.dir === dir) ? prevEntry.owner : null;
      hit.bus.volume = nextVol;
      Media.applyGains();
      notifyBusChange(hit.bus, 'volume', nextVol);
      const nextOwner = History.recordCoalesced(`調整音訊軌音量：${busLabel(hit.bus, hit.index)}`, prevOwner);
      if (nextOwner) _busWheelOwners.set(hit.bus, { owner: nextOwner, dir });
      else _busWheelOwners.delete(hit.bus);
      refreshBusViews();
      return;
    }
    case 'bus-volume-db-string': {
      const hit = findBus(cmd.busId);
      if (!hit) return;
      _busWheelOwners.delete(hit.bus);
      applyDbStringToBus(hit.bus, cmd.input, hit.index);
      return;
    }
    case 'transport-key': {
      const key = String(cmd.key || '');
      if (key === ' ' || key === 'Spacebar') emit('mixer:transportKey', { action: 'toggle_play_pause' });
      else if (key === 'k' || key === 'K') emit('mixer:transportKey', { action: 'pause' });
      else if (key === 'j' || key === 'J') emit('mixer:transportKey', { action: 'rewind' });
      else if (key === 'l' || key === 'L') emit('mixer:transportKey', { action: 'forward' });
      return;
    }
    case 'bus-clear-clip': {
      const stripObj = _meterStrips.find(s => String(s.bus?.id) === String(cmd.busId));
      if (stripObj) {
        stripObj.clipped = false;
        stripObj.led?.classList.remove('clip');
        stripObj.valEl?.classList.remove('is-over');
      }
      return;
    }
    default:
      return;
  }
}

function mixerClearClips() {
  let cleared = 0;
  for (const s of _meterStrips) {
    if (s.clipped || s.peakH > 0) cleared++;
    s.clipped = false;
    s.peakH = 0;
    s.peakT = 0;
    s.led?.classList.remove('clip');
    s.valEl?.classList.remove('is-over');
    if (s.peak) {
      s.peak.style.bottom = '0%';
      s.peak.classList.remove('is-active');
    }
  }
  if (cleared > 0) showToast('已清除削波與峰值指示');
}

function mixerClearSolo() {
  const buses = projectBuses();
  const groups = projectGroups();
  let changed = false;
  for (const b of buses) {
    if (b?.solo) { b.solo = false; changed = true; }
  }
  for (const g of groups) {
    if (g?.solo) { g.solo = false; changed = true; }
  }
  if (!changed) return false;
  notifyBusChange(null, 'clearSolo', null);
  emit('history:record', '解除全部獨奏');
  showToast('已解除全部獨奏');
  refreshBusViews();
  return true;
}

function clearMeterStrips(){ _meterStrips=[]; }

export {
  renderAudioTracks,
  renderAudioSources,
  renderMixer,
  isMixerVisible,
  toggleMixer,
  detachMixerWindow,
  dockMixerWindow,
  handleDetachedMixerCommand,
  handleDetachedMixerClosed,
  mixerReset,
  mixerMuteAll,
  mixerZeroFaders,
  mixerClearClips,
  mixerClearSolo,
  mixerCenterPans,
  mixerAdjustAllDb,
  applyDbStringToBus,
  updateMeters,
  clearMeterStrips,
  syncMonitorToSubtitleTrack,
};
