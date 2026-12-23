/* ==============================================================================
   SUB Tool — Module Architecture Protection ("src/mixer.js")
   ==============================================================================
   【維護鐵律】本檔案已納入全專案終極防禦網。
   所有修改必須遵循專案的單向資料流與職責分離原則，嚴禁在此實作越權的 DOM 操作。
   專業級 DAW 調音台通道條 (Channel Strip)，支援單聲道 bus 電平表、Peak Hold、
   Clipping 削波指示與推子 dB 刻度（聲道由使用者配置指定，無額外聲像回中）。
============================================================================== */
/* SUB Tool — 專案音訊軌混音器（A1…An bus；來源聲道只在配線中處理） */
import { $ } from './dom.js';
import { escapeHTML } from './util.js';
import { State } from './state.js';
import { Media } from './media.js';
import { emit } from './events.js';
import { showToast, promptModal } from './ui.js';
import { History } from './history.js';
import { Project } from './project.js';
import { beginTimelineTrackEdit } from './timeline-edit-transaction.js';

function projectBuses(){
  return Array.isArray(State.audioProject?.buses) ? State.audioProject.buses : [];
}
function busLabel(bus,index){ return `A${index+1}`; }
function busName(bus,index){ return bus?.name||busLabel(bus,index); }
function busVolume(bus){ return Math.max(0,Math.min(4.0,Number(bus?.volume==null?1:bus.volume)||0)); }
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

/* bus 提交後通知下游；音量預覽由 track edit 的 onApply 只套增益。
   事件的訂閱端與來由見 docs/技術架構說明.md §5 的事件表。 */
function notifyBusChange(bus,field,value){
  emit('audio:busChanged',{busId:bus?.id,bus,field,value});
}
function recordBusHistory(action,bus,index){ emit('history:record',`${action}：${busLabel(bus,index)}`); }
function refreshBusViews(){
  renderAudioTracks();
  if($('mixerPanel')?.classList.contains('show')) renderMixer();
}

const volumeEdits = new Map();
function captureBusOwnership(bus, element=null){
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  return ()=>ownsWorkspace() && State.audioProject?.buses?.includes(bus) && (!element || element.isConnected);
}
function beginBusVolumeEdit(bus,index,element=null,label='調整音訊軌音量'){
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
    cancel(){if(!active) return;edit.cancel();finish();},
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
    event.preventDefault();edit?.cancel();edit=null;display();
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
  const list=$('atList'); if(!list)return;
  cancelVolumeEdits(list);
  list.innerHTML='';
  const buses=projectBuses();
  const hint=$('atHint');
  const countInput=$('projectAudioTracksCount');
  if(countInput && document.activeElement !== countInput) countInput.value = buses.length;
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
    if($('mixerPanel')?.classList.contains('show')) renderMixer();
    return;
  }
  if(hint && !panelVisible) hint.textContent=`${buses.length} 條專案音訊軌`;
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
  renderAudioSources();
  if($('mixerPanel')?.classList.contains('show')) renderMixer();
}

/* 浮動混音器不再以 Media source 切換為控制面；wave 的來源選擇仍保留，
   因為它只影響波形監看而非 project bus 的 M/S/volume。 */
function renderAudioSources(){
  const mixerSelect=$('mixerSrcSel');
  if(mixerSelect){
    mixerSelect.innerHTML='<option value="">專案輸出音訊軌</option>';
    mixerSelect.disabled=true;
    mixerSelect.title='混音器控制的是專案輸出音訊軌（A1…An）';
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

/* ===== 專業混音器：每條 strip 對應一條 project bus ===== */
let _meterStrips=[];
function renderMixer(){
  const wrap=$('mixerStrips'); if(!wrap)return;
  cancelVolumeEdits(wrap);
  const focusedButton=document.activeElement;
  const focusSelector=wrap.contains(focusedButton) && focusedButton.matches('.mx-mute,.mx-solo')
    ? (focusedButton.classList.contains('mx-mute') ? '.mx-mute' : '.mx-solo') : null;
  const focusedBusId=focusSelector ? focusedButton.closest('.mx-strip')?.dataset.busId : null;
  const focusedBus=focusSelector ? _meterStrips.find(({bus})=>String(bus.id||'')===focusedBusId)?.bus : null;
  const ownsFocus=focusedBus ? captureBusOwnership(focusedBus) : null;
  const previousMeters=new Map(_meterStrips.map(strip=>[strip.bus,strip]));
  _meterStrips=[];
  const buses=projectBuses();
  if(!buses.length){ wrap.innerHTML='<div class="empty">尚未建立專案音軌。<br>匯入影音或在專案音軌設定中新增音軌。</div>'; return; }
  wrap.innerHTML='';

  // 同步工具列按鈕狀態（讓使用者一眼看見狀態與功能反映）
  const muteAllBtn = document.querySelector('button[data-act="mixer-muteall"]');
  if (muteAllBtn) {
    const allMuted = buses.length > 0 && buses.every(b => b.muted);
    muteAllBtn.textContent = allMuted ? '🔊 取消靜音' : '🔇 全靜音';
    muteAllBtn.title = allMuted ? '取消所有音訊軌靜音' : '將所有音訊軌靜音';
    muteAllBtn.classList.toggle('on', allMuted);
  }

  buses.forEach((bus,index)=>{
    const label=busLabel(bus,index), name=busName(bus,index);
    const volume=busVolume(bus)*100;
    const faderDb=volumeToDbText(busVolume(bus));

    const strip=document.createElement('div');
    strip.className=`mx-strip project-bus ${bus.muted?'is-muted':''}`;
    strip.dataset.busId=String(bus.id||'');

    strip.innerHTML=
      `<div class="mx-strip-head">`+
        `<span class="mx-bus-label">${label}</span>`+
        `<span class="mx-bus-name" title="${escapeHTML(name)}">${escapeHTML(name!==label?name:'')}</span>`+
      `</div>`+
      `<div class="mx-btns-row">`+
        `<button class="mx-btn mx-mute ${bus.muted?'on':''}" aria-pressed="${!!bus.muted}" title="${bus.muted?'取消靜音':'靜音'} ${label}">M</button>`+
        `<button class="mx-btn mx-solo ${bus.solo?'on':''}" aria-pressed="${!!bus.solo}" title="${bus.solo?'取消獨奏':'獨奏'} ${label}">S</button>`+
      `</div>`+
      `<div class="mx-meter-fader-area">`+
        `<div class="mx-fader-column">`+
          `<div class="mx-scale mx-fader-scale" style="position:relative">`+
            `<span>+12</span><span class="unity" style="position:absolute;top:75%;right:0;transform:translateY(-50%)">0</span><span>-∞</span>`+
          `</div>`+
          `<div class="mx-fader-track">`+
            `<div class="mx-fader-slot"></div>`+
            `<div class="mx-unity-mark" style="top:calc(75% - 2px)" title="0 dB 基準線"></div>`+
            `<input class="mx-fader" type="range" min="0" max="400" step="any" value="${volume}" title="音量 ${volume}% (${faderDb}，雙擊設為 0 dB)">`+
          `</div>`+
        `</div>`+
        `<div class="mx-meter-column">`+
          `<div class="mx-clip-indicators" title="削波超載指示（點擊重設）">`+
            `<div class="mx-clip-led" title="削波指示"></div>`+
          `</div>`+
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
        `<div class="mx-meter-val" title="即時動態峰值電平">-∞</div>`+
        `<div class="mx-fader-val" title="點擊輸入目標 dB（-6、0、2）；相對增減用 +2、+=1.5、-=2；滾輪微調，雙擊回 0 dB">${faderDb}</div>`+
      `</div>`;

    // 1. 綁定推子
    const fader=strip.querySelector('.mx-fader');
    const faderValEl=strip.querySelector('.mx-fader-val');
    const owns=captureBusOwnership(bus,strip);
    bindVolumeRange(fader,bus,index,()=>{
      const v = busVolume(bus);
      fader.value=String(v*100);
      const dbText = volumeToDbText(v);
      fader.title = `音量 ${fader.value}% (${dbText}，雙擊設為 0 dB)`;
      if (faderValEl) faderValEl.textContent = dbText;
    });
    fader.addEventListener('dblclick',()=>{
      if(!owns()) return;
      // 雙擊推子回歸 0.0 dB (100%)
      const edit=beginBusVolumeEdit(bus,index,fader,'重設音訊軌音量為 0 dB');
      if(edit?.commit(1)){showToast(`${label} 音量已歸零 (0.0 dB)`);refreshBusViews();}
    });

    // 綁定推子讀數點擊輸入 dB、滾輪微調與雙擊回 0 dB
    if (faderValEl) {
      faderValEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!owns() || faderValEl.querySelector('input')) return;
        const curVol = busVolume(bus);
        const curDb = curVol <= 0 ? -60 : +(20 * Math.log10(curVol)).toFixed(1);

        const inlineInput = document.createElement('input');
        inlineInput.type = 'text';
        inlineInput.className = 'mx-fader-inline-input';
        inlineInput.value = curVol > 0 ? (curDb > 0 ? `+${curDb}` : `${curDb}`) : '-inf';
        const initialValue=inlineInput.value;
        inlineInput.title = '輸入目標 dB（-6、0、2）；相對增減用 +2、+=1.5、-=2';

        faderValEl.textContent = '';
        faderValEl.appendChild(inlineInput);
        const edit=beginBusVolumeEdit(bus,index,inlineInput,'設定音訊軌音量');
        inlineInput.focus();
        inlineInput.select();

        let finished = false;
        const commitEdit = () => {
          if (finished) return;
          finished = true;
          const val = inlineInput.value;
          if(val===initialValue){edit?.cancel();faderValEl.textContent=volumeToDbText(busVolume(bus));return;}
          applyDbStringToBus(bus, val, index,edit);
        };

        inlineInput.addEventListener('keydown', (ke) => {
          if(ke.isComposing||ke.keyCode===229){ ke.stopPropagation();return; }
          if (ke.key === 'Enter') {
            ke.preventDefault();
            commitEdit();
          } else if (ke.key === 'Escape') {
            ke.preventDefault();
            finished = true;
            edit?.cancel();
            faderValEl.textContent = volumeToDbText(busVolume(bus));
          }
        });

        inlineInput.addEventListener('blur', () => {
          commitEdit();
        });
      });

      // 滾輪微調 (±0.5 dB)
      faderValEl.addEventListener('wheel', (we) => {
        we.preventDefault();
        we.stopPropagation();
        if(!owns() || faderValEl.querySelector('input')) return;
        const step = we.deltaY < 0 ? 0.5 : -0.5;
        const curVol = busVolume(bus);
        const curDb = curVol <= 0 ? -60 : 20 * Math.log10(curVol);
        const nextDb = Math.max(-60, Math.min(MAX_FADER_DB, curDb + step));
        const next = volumeFromDb(nextDb);
        if (next === curVol) return;
        const edit=beginBusVolumeEdit(bus,index,faderValEl);
        if(edit?.commit(next)) refreshBusViews();
      }, { passive: false });

      // 雙擊讀數快速回歸 0.0 dB
      faderValEl.addEventListener('dblclick', (de) => {
        de.stopPropagation();
        if(!owns()) return;
        const edit=beginBusVolumeEdit(bus,index,faderValEl,'重設音訊軌音量為 0 dB');
        if(edit?.commit(1)){showToast(`${label} 音量已歸零 (0.0 dB)`);refreshBusViews();}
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

    wrap.appendChild(strip);

    const previous=previousMeters.get(bus);
    const meter={
      bus,
      mask: strip.querySelector('.mx-mask'),
      peak: strip.querySelector('.mx-peak'),
      led: strip.querySelector('.mx-clip-led'),
      valEl: strip.querySelector('.mx-meter-val'),
      level: previous?.level || 0,
      peakH: previous?.peakH || 0,
      peakT: previous?.peakT || 0,
      clipped: !!previous?.clipped,
    };
    meter.led?.classList.toggle('clip',meter.clipped);
    meter.valEl?.classList.toggle('is-over',meter.clipped);
    if(meter.peak) meter.peak.style.bottom=meter.peakH+'%';
    if(meter.mask) meter.mask.style.height=(100-meterHeight(meter.level>0?20*Math.log10(meter.level):METER_FLOOR_DB))+'%';
    _meterStrips.push(meter);
  });
  // 同步 bus 通知可能重繪數次；只接回本次被移除的 M/S 焦點，不搶走其他控制的焦點。
  if(ownsFocus?.() && !focusedButton.isConnected && document.activeElement===document.body
    && $('mixerPanel')?.classList.contains('show')){
    [...wrap.children].find(strip=>strip.dataset.busId===focusedBusId)
      ?.querySelector(focusSelector)?.focus({preventScroll:true});
  }
}

/* 電平表的 bus 輸入一律問 Media，不要自己過濾 Media.tracks 或重算 gain。
   這裡以前重寫了一份判定，漏掉外部素材的 placement gain，於是外部音檔被停用時
   表還在跳但沒有聲音。判定與完整增益的家在 project-audio.js
   （由 Media.routedTrackStatesForBus 暴露）。 */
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
  // A scalar peak is sufficient only for one source. Adding independent peaks
  // loses phase and can falsely signal both clipping and cancellation.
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
  // Same-context analysers share the render clock. End-align different FFT
  // lengths, multiply the complete route gain, then measure the signed sum.
  for(let frame=0;frame<frames;frame++){
    let sum=0;
    for(const {data,gain} of pcm) sum+=data[data.length-frames+frame]*gain;
    if(!Number.isFinite(sum)) return unavailable;
    level=Math.max(level,Math.abs(sum));
  }
  return {level};
}

/**
 * 完整重設混音器（音量推子全部歸零 0 dB，並解除所有靜音與獨奏）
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
  notifyBusChange(null,'zeroFaders',1.0);
  emit('history:record','將所有音訊軌音量歸零 (0 dB)');
  showToast('所有音量推子已歸零 (0.0 dB)');
  refreshBusViews();
}

/**
 * 聲像回中（安全相容：使用者已自行設定聲道分配，此處保留為 safe no-op）
 */
function mixerCenterPans(){
  // no-op: 由使用者聲道分配直接決定
}

/**
 * 對個別專案音訊軌解析手動輸入的 dB 字串並套用增益
 * @param {object} bus 目標音訊軌物件
 * @param {string} text 輸入的 dB 字串（例：-6、0、+2；或 +=1.5、-=2；或 -inf）
 * @param {number} [index] 軌道索引（記錄歷史用）
 */
function applyDbStringToBus(bus, text, index = 0, pendingEdit=null){
  if(!bus || text == null) return;
  const edit=pendingEdit || beginBusVolumeEdit(bus,index,null,'設定音訊軌音量');
  if(!edit) return;
  const raw = String(text).trim().toLowerCase().replace(/db|分貝/g, '').trim();
  if(!raw){ edit.cancel();refreshBusViews(); return; }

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
    // 帶加號視為相對增加 dB
    targetDb = currentDb + parseFloat(raw.slice(1));
  }else if(!isNaN(parseFloat(raw))){
    // 一般數值（例 -6 或 0 或 3）直接設為該目標 dB
    targetDb = parseFloat(raw);
  }else{
    edit.cancel();
    refreshBusViews();
    return;
  }

  targetDb = Math.max(-60, Math.min(MAX_FADER_DB, targetDb));
  const changed=edit.commit(volumeFromDb(targetDb));
  const dbText = volumeToDbText(bus.volume);
  if(changed) showToast(`${busLabel(bus, index)} 音量已設為 ${dbText}`);
  refreshBusViews();
}

/**
 * 一次對所有專案音訊軌增加或減少音量 dB 數
 * @param {number|string} [deltaInput] 欲增減的 dB 數（例如 +2 增加 2 dB，-3 減少 3 dB）；若未傳入則跳出 prompt
 */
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
  recordBusHistory(`所有音訊軌音量${delta > 0 ? '增加' : '減少'} ${Math.abs(delta)} dB`);
  showToast(`所有音訊軌音量${delta > 0 ? '增加' : '減少'} ${Math.abs(delta)} dB`);
  refreshBusViews();
}

function updateMeters(){
  const panel=$('mixerPanel');
  if(!panel||!panel.classList.contains('show')||!_meterStrips.length){ Media.clearNativeMeter?.();return; }
  const now=performance.now();
  const interpretation=Media.projectAudioInterpretation({metering:true});
  const samples=new Map();

  for(const strip of _meterStrips){
    // A1…An 是單聲道 bus。配線已含完整增益，來源名稱／舊 pan 不能再改寫讀值。
    const measured=State.muted?{level:0}:_busLevel(_busRouteStates(interpretation,strip.bus),strip.bus.id,samples);
    const maxLevel=measured.level??0;
    if(measured.level===null) strip.level=0;

    // 平滑濾波 (Ballistics: Attack 即時, Decay 緩降)
    strip.level = Math.max(maxLevel, (strip.level || 0) * 0.85);

    // 換算為 dB 與電平柱百分比 (0 dBFS ~ -60 dBFS)
    const db = strip.level > 1e-4 ? 20 * Math.log10(strip.level) : METER_FLOOR_DB;
    const height = meterHeight(db);

    // 更新遮罩
    if(strip.mask) strip.mask.style.height = (100 - height) + '%';

    // 峰值保持 (Peak Hold: 停留 900ms 後每幀微降)
    if(height >= (strip.peakH || 0)){ strip.peakH = height; strip.peakT = now; }
    else if(now - (strip.peakT || 0) > 900){ strip.peakH = Math.max(0, (strip.peakH || 0) - 1.6); }
    if(strip.peak) strip.peak.style.bottom = (strip.peakH || 0) + '%';

    // 削波指示燈 (超載 >= 0.999 保持紅燈)
    if(maxLevel >= 0.999){
      strip.clipped = true;
      if(strip.led) strip.led.classList.add('clip');
    }

    // 更新即時數值標籤（超載時顯示紅色高亮警示）
    if(strip.valEl){
      const dbText = measured.level===null?'—':levelToDbText(maxLevel);
      strip.valEl.textContent = dbText;
      strip.valEl.title = measured.reason||'';
      if(maxLevel >= 0.999){
        strip.valEl.classList.add('is-over');
      }else if(!strip.clipped){
        strip.valEl.classList.remove('is-over');
      }
    }
  }
}

// 供 Media.reset() 呼叫，清除過時的 bus/DOM 參照。
function clearMeterStrips(){ _meterStrips=[]; }

export {
  renderAudioTracks,
  renderAudioSources,
  renderMixer,
  mixerReset,
  mixerMuteAll,
  mixerZeroFaders,
  mixerCenterPans,
  mixerAdjustAllDb,
  applyDbStringToBus,
  updateMeters,
  clearMeterStrips,
};
