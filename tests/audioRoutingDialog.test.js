// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installDialogMethods } from './fixtures/native-dialog.js';
vi.hoisted(() => {
  document.body.innerHTML = '<div id="modalBg"><div class="modal"><div id="modalTitle"></div><div id="modalBody"></div><div id="modalFoot"></div></div></div><div id="historyList"></div>';
});
vi.mock('../src/media.js', () => ({ Media: { applyGains: vi.fn(), tracks: [] } }));
vi.mock('../src/timeline-renderer.js', () => ({ drawTimeline: vi.fn() }));
vi.mock('../src/mixer.js', () => ({ renderAudioTracks: vi.fn() }));
vi.mock('../src/notes.js', () => ({ renderNotes: vi.fn() }));
import { State, ensureAudioSourceMap, resetAudioProject } from '../src/state.js';
import { AudioRouting } from '../src/audio-routing.js';
import { Media } from '../src/media.js';
import { History, recordHistory } from '../src/history.js';
import { on } from '../src/events.js';
import { closeModal, openModal } from '../src/ui.js';
import { buildProjectAudioPlan } from '../src/project-audio.js';
import { createDeliveryAudioSpec, applyDeliveryAudioSpec, composeDeliveryAudioPlan } from '../src/export-job-engine.js';

on('history:record', recordHistory);
const button = label => [...document.querySelectorAll('#modalFoot button')].find(el => el.textContent === label);
const click = selector => { document.querySelector(selector).click(); vi.runAllTimers(); };
const resize = async selector => {
  click(selector);
  document.querySelector('dialog[open] [data-approve]')?.click();
  await vi.runAllTimersAsync();
};
const act = label => { button(label).click(); vi.runAllTimers(); };
const open = () => { AudioRouting.openOutputSettings(); vi.runAllTimers(); };
const source = () => { AudioRouting.openForClip('master-clip'); vi.runAllTimers(); };
const route = (channel, busId) => {
  const select = document.querySelector('.audio-route-table tr[data-channel="'+channel+'"] select');
  select.value = busId; select.dispatchEvent(new Event('change')); vi.runAllTimers();
};
const plan = () => buildProjectAudioPlan({audioProject:State.audioProject,clips:State.clips});

it('MP3 多組音軌由使用者指名，保存 Lt/Rt 的左右對應並保留專案原編組', () => {
  const original=structuredClone(State.audioProject);
  const ids=original.buses.map(bus=>bus.id);
  const spec=createDeliveryAudioSpec(original,{audioPlan:{streams:[
    {id:'mix',name:'主混音',layout:'5.1',busIds:ids.slice(0,6)},
    {id:'lang',name:'第二語言',layout:'stereoLtRt',busIds:[ids[7],ids[6]]},
  ]}});
  const onBack=vi.fn();
  AudioRouting.openDeliveryOutputSettings(spec,onBack,{deliveryFormat:'mp3'}); vi.runAllTimers();
  expect(document.querySelector('#audioOutputAllMono,#audioOutputAdd')).toBeNull();
  act('儲存輸出設定');
  expect(onBack).not.toHaveBeenCalled();
  const choose=document.getElementById('audioMp3Stream');
  choose.value='lang'; choose.dispatchEvent(new Event('change')); vi.runAllTimers();
  expect([...document.querySelectorAll('.audio-output-bus')].map(select=>select.value)).toEqual([ids[7],ids[6]]);
  act('儲存輸出設定');
  expect(onBack.mock.calls[0][0].spec.streams).toEqual([spec.streams[1]]);
  expect(State.audioProject).toEqual(original);
});

it('輸出聲道格式重畫不預選控制項、不顯示配置範本，新增後可直接輸入名稱', () => {
  open();
  const original = structuredClone(State.audioProject);
  const layout = document.querySelector('.audio-output-layout');
  expect(document.querySelector('.audio-output-presets')).toBeNull();

  layout.focus(); layout.value='stereo'; layout.dispatchEvent(new Event('change')); vi.runAllTimers();
  expect(document.querySelector('.audio-output-presets')).toBeNull();
  expect(document.activeElement.matches('button, select, input')).toBe(false);
  const add=document.getElementById('audioOutputAdd'); add.focus(); add.click(); vi.runAllTimers();
  const rows=[...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')];
  expect(document.activeElement).toBe(rows.at(-1).querySelector('.audio-output-name'));
  const remove=rows.at(-1).querySelector('.audio-output-remove'); remove.focus(); remove.click(); vi.runAllTimers();
  expect(document.activeElement.closest('tr')).toBe(rows.at(-2));
  expect(document.activeElement.isConnected).toBe(true);
  act('取消'); expect(State.audioProject).toEqual(original);
});

beforeEach(() => {
  vi.useFakeTimers();
  installDialogMethods();
  closeModal({committed:true});
  State.cues=[]; State.tracks=[{name:'字幕',visible:true,locked:false}]; State.notes=[];
  State.clips=[{id:'master-clip',audioSourceId:'master',audioSrc:'video',primary:true,path:'C:/master.mov',name:'八聲道',in:0,out:3,offset:0,dur:3}];
  State.externalAudioState=[]; State.videoTracks=[{name:'視訊軌 1',visible:true,locked:false}];
  resetAudioProject();
  ensureAudioSourceMap('master', Array.from({ length: 8 }, (_, sourceChannel) => ({ sourceStream: 0, sourceChannel })));
  ensureAudioSourceMap('second', [{ sourceStream: 1, sourceChannel: 0 }]);
  State.audioProject.sourceMaps.second.channels[0].busIds = [State.audioProject.buses[7].id];
  History.reset();
  vi.clearAllMocks();
});
afterEach(() => { closeModal(); vi.runAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

it.each(['來源配線','專案編組','工具列'])('%s 縮減 A 軌先顯示跨來源影響，拒絕不改配線或 History', async page => {
  const initial=structuredClone(State.audioProject), history=structuredClone(History.stack);
  let toolbarChange;
  if(page==='來源配線'){ source(); click('.audio-count-preset[data-count="2"]'); }
  else if(page==='專案編組'){ open(); click('.audio-output-count-preset[data-count="2"]'); }
  else toolbarChange=AudioRouting.setBusCount(2);
  const message=document.querySelector('dialog[open] .mbody').textContent;
  expect(message).toContain('整個專案'); expect(message).toContain('A3'); expect(message).toContain('A8');
  expect(message).toContain('2 個來源'); expect(message).toContain('7 條來源配線');
  expect(message).toContain('設定輸出音軌');
  click('dialog [data-cancel]');
  if(toolbarChange) expect(await toolbarChange).toBe(false);
  await vi.runAllTimersAsync();
  expect(State.audioProject).toEqual(initial); expect(History.stack).toEqual(history);
});

it('拒絕縮減保留當前配線草稿，確認縮減後仍可取消整段編輯', async () => {
  const initial=structuredClone(State.audioProject), history=structuredClone(History.stack);
  source(); route(0,State.audioProject.buses[7].id);
  const draft=structuredClone(State.audioProject), input=document.getElementById('audioBusCount');
  input.value='2'; click('#audioBusCountApply'); click('dialog [data-cancel]'); await vi.runAllTimersAsync();
  expect(input.value).toBe('8'); expect(State.audioProject).toEqual(draft);
  await resize('.audio-count-preset[data-count="2"]');
  expect(State.audioProject.buses).toHaveLength(2);
  expect(State.audioProject.sourceMaps.second.channels[0].busIds).toEqual([]);
  act('取消'); expect(State.audioProject).toEqual(initial); expect(History.stack).toEqual(history);
});

it('縮減確認期間若專案被取代，不套用舊頁的縮減結果', async () => {
  source();
  click('.audio-count-preset[data-count="2"]');
  resetAudioProject(); const replacement=structuredClone(State.audioProject);
  click('dialog [data-approve]'); await vi.runAllTimersAsync();
  expect(State.audioProject).toEqual(replacement);
  expect(History.stack).toHaveLength(1);
});

describe.each([
  ['來源配線',source,'audioBusCount','儲存配線'],
  ['專案編組',open,'audioOutputBusCount','儲存輸出設定'],
])('%s 輸入軌數後直接儲存',(_,show,countId,saveLabel)=>{
  it('有效的增加保留原配線，只記錄一筆可撤回的變更',async()=>{
    const initial=structuredClone(State.audioProject);
    show();
    document.getElementById(countId).value='10';
    act(saveLabel);
    await vi.runAllTimersAsync();
    expect(State.audioProject.buses).toHaveLength(10);
    expect(State.audioProject.sourceMaps).toEqual(initial.sourceMaps);
    expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
    expect(History.stack).toHaveLength(2);
    History.undo(); expect(State.audioProject).toEqual(initial);
  });
  it('無效值留在原頁，縮減必須再次同意，取消後仍可儲存同一份草稿',async()=>{
    const initial=structuredClone(State.audioProject);
    show(); const field=document.getElementById(countId);
    for(const invalid of ['','-1','2.5',String(Number(field.max)+1)]){
      field.value=invalid; act(saveLabel);
      expect(field.isConnected).toBe(true);
      expect(document.querySelector('dialog[open]')).toBeNull();
      expect(State.audioProject).toEqual(initial);
    }
    field.value='4'; act(saveLabel);
    expect(document.querySelector('dialog[open] .mbody').textContent).toContain('減少為 4 軌');
    click('dialog [data-cancel]'); await vi.runAllTimersAsync();
    expect(field.isConnected).toBe(true); expect(field.value).toBe('4');
    expect(State.audioProject).toEqual(initial); expect(History.stack).toHaveLength(1);
    act(saveLabel); click('dialog [data-approve]'); await vi.runAllTimersAsync();
    expect(State.audioProject.buses).toHaveLength(4);
    expect(State.audioProject.sourceMaps.second.channels[0].busIds).toEqual([]);
    expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
    expect(History.stack).toHaveLength(2);
  });
});

it('儲存等待縮減確認時換窗，舊確認不能套用或關閉新視窗',async()=>{
  const initial=structuredClone(State.audioProject);
  source(); document.getElementById('audioBusCount').value='2'; act('儲存配線');
  const approve=document.querySelector('dialog[open] [data-approve]');
  openModal('另一份工作','<p>仍在編輯</p>');
  approve.click(); await vi.runAllTimersAsync();
  expect(State.audioProject).toEqual(initial);
  expect(document.getElementById('modalTitle').textContent).toBe('另一份工作');
  expect(History.stack).toHaveLength(1);
});

it('多次 bus 預覽即時生效，取消恢復全來源配線且不留下 History', async () => {
  const initial=structuredClone(State.audioProject), history=structuredClone(History.stack);
  open();
  await resize('.audio-output-count-preset[data-count="4"]');
  expect(State.audioProject.buses).toHaveLength(4);
  expect(Media.applyGains).toHaveBeenCalled();
  await resize('.audio-output-count-preset[data-count="6"]');
  expect(State.audioProject.buses).toHaveLength(6);
  expect(History.stack).toEqual(history);
  act('取消');
  expect(State.audioProject).toEqual(initial);
  expect(History.stack).toEqual(history);
  expect(plan().buses[7].inputs[0].sourceChannel).toBe(7);
});

it('多次 preview 只在保存建立一筆 History，Undo/Redo 恢復全部配線', () => {
  const initial=structuredClone(State.audioProject);
  open();
  click('.audio-output-table tbody tr[data-stream-id]:last-child .audio-output-remove');
  click('.audio-output-table tbody tr[data-stream-id]:last-child .audio-output-remove');
  expect(History.stack).toHaveLength(1);
  act('儲存輸出設定');
  const saved=structuredClone(State.audioProject);
  expect(saved.exportLayout.streams).toHaveLength(6);
  expect(History.stack).toHaveLength(2);
  expect(plan().buses[7].inputs[0].sourceChannel).toBe(7);
  History.undo(); expect(State.audioProject).toEqual(initial);
  History.redo(); expect(State.audioProject).toEqual(saved);
});

it('Undo 在配線預覽中關閉視窗並撤銷草稿，舊儲存按鈕不能重新提交', async () => {
  const initial=structuredClone(State.audioProject);
  State.cues.push({id:'cue',start:0,end:1,text:'編輯',track:0});History.record('字幕');
  open();await resize('.audio-output-count-preset[data-count="4"]');
  const staleSave=button('儲存輸出設定');
  expect(State.audioProject.buses).toHaveLength(4);
  History.undo();
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
  expect(State.audioProject).toEqual(initial);expect(State.cues).toEqual([]);
  staleSave.click();vi.runAllTimers();
  expect(State.audioProject).toEqual(initial);expect(History.stack).toHaveLength(2);expect(History.hi).toBe(0);
});

it('來源↔輸出往返共用一次編輯；子頁存檔仍可由父頁取消', async () => {
  const initial=structuredClone(State.audioProject);
  source(); route(0,State.audioProject.buses[7].id);
  expect(plan().buses[7].inputs.map(input=>input.sourceChannel)).toEqual([0,7]);
  click('#audioRouteOutput'); await resize('.audio-output-count-preset[data-count="4"]');
  act('儲存輸出設定');
  expect(document.querySelector('.audio-route-dialog')).not.toBeNull();
  expect(State.audioProject.buses).toHaveLength(4);
  expect(History.stack).toHaveLength(1);
  act('取消');
  expect(State.audioProject).toEqual(initial);
  expect(History.stack).toHaveLength(1);
});

it('子頁返回只還原該頁，父頁保存來源配線與後續輸出變更共一筆 History', async () => {
  const initial=structuredClone(State.audioProject);
  source(); route(0,State.audioProject.buses[7].id);
  const parent=structuredClone(State.audioProject);
  click('#audioRouteOutput'); await resize('.audio-output-count-preset[data-count="4"]');
  act('取消修改並返回配線'); expect(State.audioProject).toEqual(parent);
  click('#audioRouteOutput');
  click('.audio-output-table tbody tr[data-stream-id]:last-child .audio-output-remove');
  act('儲存輸出設定'); act('儲存配線');
  const saved=structuredClone(State.audioProject);
  expect(saved.sourceMaps.master.channels[0].busIds).toEqual([saved.buses[7].id]);
  expect(saved.exportLayout.streams).toHaveLength(7);
  expect(History.stack).toHaveLength(2);
  History.undo(); expect(State.audioProject).toEqual(initial);
  History.redo(); expect(State.audioProject).toEqual(saved);
});

it.each(['direct','backdrop'])('巢狀視窗 %s 關閉會取消整段編輯', async how => {
  const initial=structuredClone(State.audioProject);
  source(); click('#audioRouteClear'); click('#audioRouteOutput');
  await resize('.audio-output-count-preset[data-count="4"]');
  if(how==='direct') closeModal(); // Escape 共用此正式入口。
  else document.getElementById('modalBg').dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
  expect(State.audioProject).toEqual(initial);
  expect(History.stack).toHaveLength(1);
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
});

it('無效輸出不能提交，取消仍恢復預覽且不污染 History', () => {
  const initial=structuredClone(State.audioProject);
  open(); click('#audioOutputAdd'); act('儲存輸出設定');
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(true);
  expect(History.stack).toHaveLength(1);
  act('取消'); expect(State.audioProject).toEqual(initial);
});

it('交付列編輯與 WAV 排序只回傳自己的結果，不改專案或 History', () => {
  const initial=structuredClone(State.audioProject), spec=createDeliveryAudioSpec(initial,{}), back=vi.fn();
  AudioRouting.openDeliveryOutputSettings(spec,back,{deliveryFormat:'wav'}); vi.runAllTimers();
  const selects=document.querySelectorAll('.audio-output-bus');
  const left=selects[0].value; selects[0].value=selects[1].value; selects[1].value=left;
  act('儲存輸出設定');
  expect(back).toHaveBeenCalledWith(expect.objectContaining({saved:true,spec:expect.objectContaining({wavBusIds:[initial.buses[1].id,initial.buses[0].id,...initial.buses.slice(2).map(bus=>bus.id)]})}));
  expect(State.audioProject).toEqual(initial);
  expect(spec).toEqual(createDeliveryAudioSpec(initial,{}));
  expect(History.stack).toHaveLength(1);
  expect(Media.applyGains).not.toHaveBeenCalled();
});

it('取消交付列更動也不影響來源專案', () => {
  const initial=structuredClone(State.audioProject), spec=createDeliveryAudioSpec(initial,{}), back=vi.fn();
  AudioRouting.openDeliveryOutputSettings(spec,back); vi.runAllTimers();
  expect(document.querySelector('.audio-output-presets')).toBeNull();
  click('.audio-output-table tbody tr[data-stream-id]:last-child .audio-output-remove'); act('取消修改並返回匯出清單');
  expect(back).toHaveBeenCalledWith({saved:false});
  expect(State.audioProject).toEqual(initial);
  expect(History.stack).toHaveLength(1);
});

it('交付音軌返回按鈕明示取消修改，取消後保留原交付與專案', () => {
  const initial=structuredClone(State.audioProject), spec=createDeliveryAudioSpec(initial,{}), back=vi.fn();
  const original=structuredClone(spec), history=structuredClone(History.stack);
  AudioRouting.openDeliveryOutputSettings(spec,back); vi.runAllTimers();
  click('.audio-output-table tbody tr[data-stream-id]:last-child .audio-output-remove');
  expect(button('取消修改並返回匯出清單')).toBeDefined();
  act('取消修改並返回匯出清單');
  expect(back).toHaveBeenCalledWith({saved:false});
  expect(spec).toEqual(original); expect(State.audioProject).toEqual(initial);
  expect(History.stack).toEqual(history);
});

it.each(['h264','prores','wav'])('%s 輸出選兩聲道後仍可直接選 A7 左、A8 右，專案配線與其他輸出不變', format => {
  const initial=structuredClone(State.audioProject), history=structuredClone(History.stack);
  const spec=createDeliveryAudioSpec(initial,{audioPlan:{streams:[{id:'s20',name:'2.0-FM',layout:'stereo',busIds:initial.buses.slice(0,2).map(bus=>bus.id)}]}}), back=vi.fn(), other={format:'h264',audioPlan:{streams:[{id:'other',layout:'stereo',busIds:initial.buses.slice(0,2).map(bus=>bus.id)}]}};
  const otherBefore=structuredClone(other);
  AudioRouting.openDeliveryOutputSettings(spec,back,{deliveryFormat:format});vi.runAllTimers();
  expect(document.querySelector('.audio-output-presets')).toBeNull();
  const row=document.querySelector('.audio-output-table tbody tr[data-stream-id]');
  const first=row.querySelector('.audio-output-bus,.audio-output-start');
  expect([...first.options].map(option=>option.value)).toContain(initial.buses[6].id);
  expect(document.getElementById('audioOutputBusCount')).toBeNull();
  expect(document.getElementById('modalTitle').textContent).toContain('輸出');
  for(const [channel,busIndex] of [[0,6],[1,7]]){
    const select=row.querySelector(`.audio-output-bus[data-channel="${channel}"]`);
    select.value=initial.buses[busIndex].id;select.dispatchEvent(new Event('change'));vi.runAllTimers();
  }
  expect(row.textContent).toContain('左聲道');expect(row.textContent).toContain('右聲道');
  act('儲存輸出設定');
  const result=back.mock.calls[0][0];expect(result.saved).toBe(true);
  expect(result.spec.streams).toEqual([expect.objectContaining({layout:'stereo',busIds:initial.buses.slice(6,8).map(bus=>bus.id)})]);
  const compiled=composeDeliveryAudioPlan(plan(),applyDeliveryAudioSpec({format},result.spec));
  expect(compiled.buses.map(bus=>bus.inputs.map(input=>input.sourceChannel))).toEqual([[6],[7]]);
  expect(compiled.streams[0].busIds).toEqual(initial.buses.slice(6,8).map(bus=>bus.id));
  expect(State.audioProject).toEqual(initial);expect(History.stack).toEqual(history);
  expect(spec).toEqual(createDeliveryAudioSpec(initial,{audioPlan:{streams:[{id:'s20',name:'2.0-FM',layout:'stereo',busIds:initial.buses.slice(0,2).map(bus=>bus.id)}]}}));expect(other).toEqual(otherBefore);
  expect(Media.applyGains).not.toHaveBeenCalled();
});

it.each([[7,6],[6,2]])('輸出聲道的自訂順序 [%i, %i] 開啟再儲存不被改回連續音軌', (left,right) => {
  const initial=structuredClone(State.audioProject), ids=[initial.buses[left].id,initial.buses[right].id];
  const record={audioBuses:[initial.buses[left],initial.buses[right]],audioPlan:{streams:[{id:'custom',layout:'stereo',busIds:ids}]}};
  const back=vi.fn();
  AudioRouting.openDeliveryOutputSettings(createDeliveryAudioSpec(initial,record),back,{deliveryFormat:'h264'});vi.runAllTimers();
  const selects=[...document.querySelectorAll('.audio-output-bus')];
  expect(selects.map(select=>select.value)).toEqual(ids);
  expect([...selects[0].options].map(option=>option.value)).toContain(initial.buses[0].id);
  act('儲存輸出設定');
  expect(back.mock.calls[0][0].spec.streams[0].busIds).toEqual(ids);
  expect(State.audioProject).toEqual(initial);
});

it('已替換專案後舊視窗取消不能覆寫新專案', async () => {
  open(); await resize('.audio-output-count-preset[data-count="4"]');
  resetAudioProject(); const replacement=structuredClone(State.audioProject);
  closeModal(); expect(State.audioProject).toEqual(replacement);
});

it.each(['root','child'])('其他 Modal 取代 %s 配線頁會取消整段預覽', async page => {
  const initial=structuredClone(State.audioProject);
  if(page==='child'){ source(); click('#audioRouteClear'); click('#audioRouteOutput'); }
  else open();
  await resize('.audio-output-count-preset[data-count="4"]');
  const detachedSave=button('儲存輸出設定');
  openModal('其他工作','replacement',[]);
  expect(State.audioProject).toEqual(initial);
  expect(History.snap().audioProject).toEqual(initial);
  detachedSave.click();
  expect(document.getElementById('modalTitle').textContent).toBe('其他工作');
  expect(History.stack).toHaveLength(1);
});

it('同類配線頁快速替換時，舊延後 binding 不會重複套用新頁事件', () => {
  AudioRouting.openOutputSettings();
  AudioRouting.openOutputSettings();
  vi.runAllTimers();
  click('#audioOutputAdd');
  expect(document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')).toHaveLength(9);
  act('取消');
  expect(History.stack).toHaveLength(1);
});

it('輸出編輯直接重入來源配線時先撤回舊草稿，不把預覽當成新起點', async () => {
  const initial=structuredClone(State.audioProject);
  open(); await resize('.audio-output-count-preset[data-count="4"]');
  source();
  expect(State.audioProject).toEqual(initial);
  route(0,State.audioProject.buses[7].id);
  act('取消');
  expect(State.audioProject).toEqual(initial);
  expect(History.stack).toHaveLength(1);
  expect(History.snap().audioProject).toEqual(initial);
});

it('背景工作在預覽期間記錄 History 時只收已提交配線，保存後 Undo 保留背景工作', () => {
  const initial=structuredClone(State.audioProject);
  source(); click('#audioRouteClear'); click('#audioRouteOutput');
  click('.audio-output-table tbody tr[data-stream-id]:last-child .audio-output-remove');
  State.clips[0].audioLimiterSpec={max:-6,min:-12,inputBoost:0};
  State.clips[0].hasAudioLimiter=true;
  recordHistory('背景音訊效果完成');
  expect(History.stack).toHaveLength(2);
  expect(History.stack[1].snap.audioProject).toEqual(initial);
  act('儲存輸出設定'); act('儲存配線');
  const saved=structuredClone(State.audioProject);
  expect(History.stack).toHaveLength(3);
  History.undo();
  expect(State.audioProject).toEqual(initial);
  expect(State.clips[0].audioLimiterSpec.max).toBe(-6);
  History.redo();
  expect(State.audioProject).toEqual(saved);
  expect(State.clips[0].audioLimiterSpec.max).toBe(-6);
});

it('取消只撤回配線預覽，保留期間背景工作以及既有 Undo/Redo 步驟', async () => {
  const initial=structuredClone(State.audioProject);
  source(); click('#audioRouteClear');
  State.clips[0].audioLimiterSpec={max:-6,min:-12,inputBoost:0};
  State.clips[0].hasAudioLimiter=true;
  recordHistory('背景音訊效果完成');
  const background=structuredClone(History.stack);
  act('取消');
  expect(State.audioProject).toEqual(initial);
  expect(History.stack).toEqual(background);
  expect(State.clips[0].audioLimiterSpec.max).toBe(-6);
  History.undo();
  const future=structuredClone(History.stack);
  open(); await resize('.audio-output-count-preset[data-count="4"]'); act('取消');
  expect(History.stack).toEqual(future);
  History.redo();
  expect(State.audioProject).toEqual(initial);
  expect(State.clips[0].audioLimiterSpec.max).toBe(-6);
});

it('History 投影的舊解除函式不清除較新 owner，restore/reset 會釋放投影', () => {
  const initial=structuredClone(State.audioProject);
  const oldRelease=History.beginAudioPreview(initial);
  const next=structuredClone(initial); next.buses[0].volume=0.5;
  History.beginAudioPreview(next);
  oldRelease();
  expect(History.snap().audioProject.buses[0].volume).toBe(0.5);
  History.restore(0);
  expect(History.snap().audioProject).toEqual(initial);
  History.beginAudioPreview(next);
  History.reset();
  expect(History.snap().audioProject).toEqual(initial);
});

it('5.1-FM 切換為 2.0 降混保留全部 6 軌 bus、自動更名 2.0-FM 並顯示防爆音規範', () => {
  const initial=structuredClone(State.audioProject);
  const ids=initial.buses.map(bus=>bus.id);
  const spec=createDeliveryAudioSpec(initial,{audioPlan:{streams:[
    {id:'mix',name:'5.1-FM',layout:'5.1',busIds:ids.slice(0,6)},
  ]}});
  const back=vi.fn();
  AudioRouting.openDeliveryOutputSettings(spec,back,{deliveryFormat:'h264'}); vi.runAllTimers();
  const layout=document.querySelector('.audio-output-layout');
  layout.value='stereoFrom51'; layout.dispatchEvent(new Event('change')); vi.runAllTimers();
  expect(document.querySelector('.audio-output-name').value).toBe('2.0-FM');
  expect([...document.querySelectorAll('.audio-output-bus')].map(s=>s.value)).toEqual(ids.slice(0,6));
  expect(document.querySelector('.audio-downmix-note')?.textContent).toContain('LFE (−6 dB)');
  expect(document.body.textContent).toContain('低頻 LFE (−6 dB 均分 L/R)');
  act('儲存輸出設定');
  expect(back).toHaveBeenCalledWith(expect.objectContaining({
    saved:true,
    spec:expect.objectContaining({
      streams:[expect.objectContaining({id:'mix',name:'2.0-FM',layout:'stereoFrom51',busIds:ids.slice(0,6)})],
    }),
  }));
  expect(State.audioProject).toEqual(initial);
});

it('素材配置視窗可先設定 1-6 為 5.1FM-國語、7-8 為 2.0FM-國語，再一鍵同步專案並儲存', () => {
  source();
  const presetBtn = document.querySelector('.audio-sg-preset-btn[data-sg-preset="src-8-51-20"]');
  expect(presetBtn).not.toBeNull();
  presetBtn.click();
  vi.runAllTimers();

  const sgRows = [...document.querySelectorAll('.audio-src-grp-table tbody tr[data-sg-index]')];
  expect(sgRows).toHaveLength(2);
  expect(sgRows[0].querySelector('.audio-sg-name').value).toBe('5.1FM-國語');
  expect(sgRows[1].querySelector('.audio-sg-name').value).toBe('2.0FM-國語');
  expect(document.querySelectorAll('.audio-route-ch-grp-tag')[0].textContent).toBe('5.1FM-國語 · L');
  expect(document.querySelectorAll('.audio-route-ch-grp-tag')[6].textContent).toBe('2.0FM-國語 · L');

  document.getElementById('audioSyncSourceGroupsToProject').click();
  vi.runAllTimers();
  act('儲存配線');

  expect(State.audioProject.sourceMaps.master.groups).toHaveLength(2);
  expect(State.audioProject.exportLayout.streams.map(s => [s.name, s.role, s.language, s.busIds.length])).toEqual([
    ['5.1FM-國語', '5.1FM', 'cmn', 6],
    ['2.0FM-國語', '2.0FM', 'cmn', 2],
  ]);
  expect(State.audioProject.sourceMaps.master.channels[0].busIds).toEqual([State.audioProject.buses[0].id]);
  expect(State.audioProject.sourceMaps.master.channels[6].busIds).toEqual([State.audioProject.buses[6].id]);
});

it('專案音訊編組將語言改為國語後，名稱自動更新為 5.1FM-國語／2.0FM-國語並同步刷新音量表', () => {
  const ids = State.audioProject.buses.map(b => b.id);
  State.audioProject.exportLayout = {
    streams: [
      { id: 's51', name: '5.1-FM', role: '5.1FM', language: '', layout: '5.1', busIds: ids.slice(0, 6) },
      { id: 's20', name: '2.0-FM', role: '2.0FM', language: '', layout: 'stereo', busIds: ids.slice(6, 8) },
    ],
  };
  AudioRouting.openOutputSettings();
  vi.runAllTimers();
  expect(document.querySelector('.audio-output-presets')).toBeNull();

  const rows = [...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')];
  expect(rows).toHaveLength(2);
  expect(rows[0].querySelector('.audio-output-name').value).toBe('5.1-FM');
  expect(rows[1].querySelector('.audio-output-name').value).toBe('2.0-FM');

  for (const row of rows) {
    const langSel = row.querySelector('.audio-output-lang');
    langSel.value = 'cmn';
    langSel.dispatchEvent(new Event('change'));
  }
  vi.runAllTimers();

  expect(rows[0].querySelector('.audio-output-name').value).toBe('5.1FM-國語');
  expect(rows[1].querySelector('.audio-output-name').value).toBe('2.0FM-國語');

  act('儲存輸出設定');
  expect(State.audioProject.exportLayout.streams.map(s => [s.name, s.language])).toEqual([
    ['5.1FM-國語', 'cmn'],
    ['2.0FM-國語', 'cmn'],
  ]);
});

it('輸出設定支援上下按鈕重排、衍生降混插入、內嵌錯誤標示與交付 Esc 安全返回（且不顯示配置範本）', async () => {
  State.audioProject.buses = Array.from({ length: 10 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1 }));
  State.audioProject.exportLayout = {
    streams: [
      { id: 's51', name: '5.1-FM', role: '5.1FM', language: '', layout: '5.1', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
      { id: 's20', name: '2.0-FM', role: '2.0FM', language: '', layout: 'stereo', busIds: ['b7', 'b8'] },
      { id: 'shi', name: 'HI', role: 'HI', language: '', layout: 'mono', busIds: ['b9'] },
      { id: 'svin', name: 'VI-N', role: 'VI-N', language: '', layout: 'mono', busIds: ['b10'] },
    ],
  };
  AudioRouting.openOutputSettings();
  vi.runAllTimers();

  expect(document.querySelector('.audio-output-presets')).toBeNull();
  let rows = [...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')];
  expect(rows.map(r => r.querySelector('.audio-output-name').value)).toEqual(['5.1-FM', '2.0-FM', 'HI', 'VI-N']);

  // 點擊第一列「下移」按鈕真正將 5.1-FM 與 2.0-FM 交換順序
  rows[0].querySelector('.audio-output-move-down').click();
  vi.runAllTimers();
  rows = [...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')];
  expect(rows.map(r => r.querySelector('.audio-output-name').value)).toEqual(['2.0-FM', '5.1-FM', 'HI', 'VI-N']);

  // 軌數欄位按 Enter 只套用軌數而不直接關閉對話框
  const countInput = document.getElementById('audioOutputBusCount');
  countInput.value = '12';
  countInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await vi.runAllTimersAsync();
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(true);
  expect(State.audioProject.buses).toHaveLength(12);

  // 將新增一組輸出的起始音軌設為未指定，儲存會顯示內嵌 role="alert" 錯誤並標記 aria-invalid
  document.getElementById('audioOutputAdd').click();
  vi.runAllTimers();
  const lastStartSel = [...document.querySelectorAll('.audio-output-start')].at(-1);
  lastStartSel.value = '';
  lastStartSel.dispatchEvent(new Event('change'));
  act('儲存輸出設定');
  const errBox = document.getElementById('audioOutputError');
  expect(errBox?.hidden).toBe(false);
  expect(errBox?.textContent).toContain('專案音訊軌');
  expect(document.querySelector('.audio-output-start.input-error')?.getAttribute('aria-invalid')).toBe('true');
  act('取消');

  // 交付輸出設定：點擊「+ 衍生 2.0 降混」插入衍生串流；按 Esc (closeModal) 會呼叫 onBack({ saved: false }) 返回交付清單
  const spec = createDeliveryAudioSpec(State.audioProject, {
    audioPlan: {
      streams: [{ id: 'grp-main', name: '5.1FM-國語', role: '5.1FM', language: 'cmn', layout: '5.1', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] }],
    },
  });
  const back = vi.fn();
  AudioRouting.openDeliveryOutputSettings(spec, back, { deliveryFormat: 'h264' });
  vi.runAllTimers();
  expect(document.querySelector('.audio-output-presets')).toBeNull();
  const deriveBtn = document.querySelector('.audio-output-derive[data-derive="stereoFrom51"]');
  expect(deriveBtn).not.toBeNull();
  deriveBtn.click();
  vi.runAllTimers();
  const dRows = [...document.querySelectorAll('.audio-output-table tbody tr[data-stream-id]')];
  expect(dRows).toHaveLength(2);
  expect(dRows[1].querySelector('.audio-output-layout').value).toBe('stereoFrom51');

  closeModal(); // 模擬按 Esc 或右上角 ×
  expect(back).toHaveBeenCalledWith({ saved: false });
});

it('影片發音語言選單僅列國語／英語／粵語／原音與其他自己標注，並支援即時自訂語言', () => {
  const ids = State.audioProject.buses.map(b => b.id);
  State.audioProject.exportLayout = {
    streams: [
      { id: 's51', name: '5.1-FM', role: '5.1FM', language: '', layout: '5.1', busIds: ids.slice(0, 6) },
      { id: 's20', name: '2.0-FM', role: '2.0FM', language: '', layout: 'stereo', busIds: ids.slice(6, 8) },
    ],
  };
  AudioRouting.openOutputSettings();
  vi.runAllTimers();

  const row = document.querySelector('.audio-output-table tbody tr[data-stream-id]');
  const langSel = row.querySelector('.audio-output-lang');
  const customInput = row.querySelector('.audio-output-lang-custom');
  expect([...langSel.options].map(o => o.textContent)).toEqual([
    '未指定', '國語', '英語', '粵語', '原音', '其他自己標注…',
  ]);
  expect(customInput.hidden).toBe(true);

  langSel.value = '__custom__';
  langSel.dispatchEvent(new Event('change'));
  expect(customInput.hidden).toBe(false);

  customInput.value = '日語';
  customInput.dispatchEvent(new Event('input'));
  expect(row.querySelector('.audio-output-name').value).toBe('5.1FM-日語');

  act('儲存輸出設定');
  expect(State.audioProject.exportLayout.streams[0]).toMatchObject({
    name: '5.1FM-日語',
    language: 'jpn',
  });
});
