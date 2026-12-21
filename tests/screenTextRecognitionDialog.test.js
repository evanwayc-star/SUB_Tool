// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openModal, closeModal } from '../src/ui.js';
import { openScreenTextMonitorDialog, openScreenTextRecognitionDialog } from '../src/screen-text-recognition-dialog.js';
import { getScreenTextPlan, recognizeClipText } from '../src/screen-text-recognition.js';
import { getScreenTextSession } from '../src/screen-text-session.js';
import { Project } from '../src/project.js';
import { State } from '../src/state.js';

vi.mock('../src/media.js', () => ({ Media: { mpvMode:false } }));
vi.mock('../src/project.js', () => ({ Project:{ onWorkspaceInvalidated:vi.fn(() => () => {}) } }));
vi.mock('../src/screen-text-recognition.js', () => ({ getScreenTextPlan:vi.fn(), recognizeClipText:vi.fn() }));

const clip = { name:'<節目>.mov' };
const otherClip = { name:'另一段.mov' };
const element = id => document.getElementById(id);
const settings = { provider:'openai', model:'gpt-5.4', sourceLang:'auto', sampleFps:10,
  frameWidth:1920, smartAccuracy:true, hasApiKey:{openai:true,gemini:true} };
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
async function openDialog(...args) {
  openScreenTextRecognitionDialog(...args);
  await tick();
}
beforeEach(() => {
  document.body.innerHTML = '<div id="modalBg"><div class="modal"><div id="modalTitle"></div><div id="modalBody"></div><div id="modalFoot"></div></div></div><div id="toast"></div>';
  window.subtool = { getScreenTextSettings:vi.fn(async () => ({ ...settings })), saveScreenTextSettings:vi.fn(async value => ({ ...value, hasApiKey:{openai:true,gemini:true} })) };
  recognizeClipText.mockReset();
  getScreenTextPlan.mockReset().mockImplementation((target, scope) => ({
    range: scope === 'export' ? { start:2, end:8 } : { start:0, end:10 },
    windows: (scope === 'clip' ? [target] : [target, otherClip, target]).map(clip => ({clip})),
    fps:25, dropFrame:false,
  }));
});
afterEach(() => {
  closeModal();
  Project.onWorkspaceInvalidated.mock.lastCall?.[0]();
  Project.onWorkspaceInvalidated.mockClear();
});

it('重新開啟時保留已存的 mini、低取樣與較小畫面設定', async () => {
  window.subtool.getScreenTextSettings.mockResolvedValue({ ...settings, model:'gpt-5.4-mini', sampleFps:2, frameWidth:960, smartAccuracy:false });
  recognizeClipText.mockReturnValue(new Promise(() => {}));
  await openDialog(clip, () => true);
  expect(element('ocrModel').value).toBe('gpt-5.4-mini');
  expect(element('ocrSampleFps').value).toBe('2');
  expect(element('ocrFrameWidth').value).toBe('960');
  expect(element('ocrSmartAccuracy').checked).toBe(false);
  element('ocrStart').click(); await tick();
  expect(recognizeClipText.mock.lastCall[1]).toMatchObject({ model:'gpt-5.4-mini', sampleFps:2, frameWidth:960, smartAccuracy:false });
});

it('starts once with flagship cloud vision settings at ten samples per second and reports the generated cue count', async () => {
  let finish;
  recognizeClipText.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await openDialog(clip, () => true);
  expect(Array.from(element('ocrSourceLang').options, option => [option.value, option.label])).toEqual([
    ['auto', '自動判斷'], ['zh', '中文'], ['en', '英文'], ['ja', '日文'], ['ko', '韓文'],
  ]);
  expect(element('ocrScope').value).toBe('clip');
  expect(element('ocrScopeRange').textContent).toContain('00:00:10:00');
  expect(element('modalBody').querySelector('strong').textContent).toBe(clip.name);
  const start = element('ocrStart');
  start.click();
  start.click();
  await tick();
  expect(recognizeClipText).toHaveBeenCalledTimes(1);
  const [target, options] = recognizeClipText.mock.lastCall;
  expect(target).toBe(clip);
  expect(options).toMatchObject({ provider:'openai', model:'gpt-5.4', sourceLang:'auto', sampleFps:10, frameWidth:1920, smartAccuracy:true });
  const currentBar = element('ocrProgressBar');
  openScreenTextMonitorDialog();
  expect(element('ocrProgressBar')).toBe(currentBar);
  options.onProgress({ progress:0.5 });
  expect(element('ocrProgressBar').value).toBe(0.5);
  finish({ count:3 });
  await vi.waitFor(() => expect(element('ocrStatus').textContent).toContain('3 則字幕'));
  element('ocrClose').click();
  expect(getScreenTextSession()).toBeNull();
  expect(options.signal.aborted).toBe(false);
});

it.each([
  ['all','In 00:00:00:00　Out 00:00:10:00'],
  ['export','In 00:00:02:00　Out 00:00:08:00'],
])('shows the %s timeline range and restores the frozen range in the background monitor', async (mode, expectedRange) => {
  recognizeClipText.mockReturnValue(new Promise(() => {}));
  let sameClip = true;
  await openDialog(clip, () => sameClip, () => true);
  const scope = element('ocrScope');
  scope.value = mode;
  scope.dispatchEvent(new Event('change'));
  expect(element('ocrScopeSource').textContent).toBe('2 個影片片段');
  expect(element('ocrScopeRange').textContent).toBe(expectedRange);
  sameClip = false;
  element('ocrStart').click(); await tick();
  expect(getScreenTextSession().scope).toBe(mode);
  expect(element('ocrMonitorRange').textContent).toBe(expectedRange);
  expect(element('modalBody').querySelector('strong').textContent).not.toContain(clip.name);
  element('ocrMinimize').click();
  getScreenTextPlan.mockImplementation(() => { throw new Error('目前輸出範圍已變更'); });
  openScreenTextMonitorDialog();
  expect(element('ocrMonitorRange').textContent).toBe(expectedRange);
  expect(recognizeClipText).toHaveBeenCalledTimes(1);
});

it('shows the timecodes and blocks starting when the export interval has no video', async () => {
  const availablePlan = getScreenTextPlan.getMockImplementation();
  getScreenTextPlan.mockImplementation((clip, scope) => {
    if (scope === 'export') throw Object.assign(new Error('輸出範圍內沒有可辨識的影片。'), { range:{start:12,end:15} });
    return availablePlan(clip, scope);
  });
  await openDialog(clip, () => true);
  const scope = element('ocrScope');
  scope.value = 'export';
  scope.dispatchEvent(new Event('change'));
  expect(element('ocrScopeError').textContent).toContain('沒有可辨識的影片');
  expect(element('ocrScopeError').hidden).toBe(false);
  expect(element('ocrScopeRange').textContent).toBe('In 00:00:12:00　Out 00:00:15:00');
  expect(element('ocrStart').disabled).toBe(true);
  element('ocrStart').click(); await tick();
  expect(recognizeClipText).not.toHaveBeenCalled();
  scope.value = 'all';
  scope.dispatchEvent(new Event('change'));
  expect(element('ocrStart').disabled).toBe(false);
  expect(element('ocrScopeError').hidden).toBe(true);
});

it('identifies which end of the export interval uses the timeline default', async () => {
  const original = { exportIn:State.exportIn, exportOut:State.exportOut };
  try {
    Object.assign(State, { exportIn:2, exportOut:null });
    await openDialog(clip, () => true);
    element('ocrScope').value = 'export';
    element('ocrScope').dispatchEvent(new Event('change'));
    expect(element('ocrScopeDefault').hidden).toBe(false);
    expect(element('ocrScopeDefault').textContent).toBe('Out 採時間軸終點');
    State.exportOut = 8;
    element('ocrScope').dispatchEvent(new Event('change'));
    expect(element('ocrScopeDefault').hidden).toBe(true);
  } finally { Object.assign(State, original); }
});

it('rejects a stale project even for whole-timeline OCR', async () => {
  let current = true;
  await openDialog(clip, () => true, () => current);
  element('ocrScope').value = 'all';
  element('ocrScope').dispatchEvent(new Event('change'));
  current = false;
  element('ocrStart').click(); await tick();
  expect(recognizeClipText).not.toHaveBeenCalled();
  expect(element('toast').textContent).toContain('專案已變更');
});

it.each(['minimize','dismiss','replace'])('keeps the job running on %s and restores the same progress', async reason => {
  let finish;
  recognizeClipText.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await openDialog(clip, () => true);
  element('ocrStart').click(); await tick();
  const options = recognizeClipText.mock.lastCall[1];
  const oldCancel = element('ocrCancel');
  if (reason === 'minimize') element('ocrMinimize').click();
  else if (reason === 'dismiss') closeModal();
  else openModal('下一個視窗', '<p>新工作</p>');
  expect(getScreenTextSession().dialogOpen).toBe(false);
  oldCancel.click();
  expect(options.signal.aborted).toBe(false);
  options.onProgress({progress:0.65});
  if (reason === 'replace') {
    expect(element('modalTitle').textContent).toBe('下一個視窗');
    await openDialog({name:'另一個片段'}, () => true);
  } else openScreenTextMonitorDialog();
  expect(getScreenTextSession().dialogOpen).toBe(true);
  expect(element('modalBody').querySelector('strong').textContent).toBe(clip.name);
  expect(element('ocrProgressBar').value).toBe(0.65);
  expect(recognizeClipText).toHaveBeenCalledTimes(1);
  finish({ count:3 });
  await vi.waitFor(() => expect(element('ocrStatus').textContent).toContain('3 則字幕'));
});

it('leaves another dialog undisturbed on background completion, then opens the result or a fresh clip setup', async () => {
  let finish;
  recognizeClipText.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await openDialog(clip, () => true);
  element('ocrStart').click(); await tick();
  openModal('編輯字幕', '<input id="draft" value="我的修改">');
  finish({ count:1 });
  await vi.waitFor(() => expect(getScreenTextSession().status).toBe('completed'));
  expect(element('draft').value).toBe('我的修改');
  openScreenTextMonitorDialog();
  expect(element('ocrStatus').textContent).toContain('1 則字幕');
  expect(element('ocrClose').hidden).toBe(false);
  expect(element('ocrCancel').hidden).toBe(true);
  await openDialog({name:'另一個片段'}, () => true);
  expect(element('modalBody').querySelector('strong').textContent).toBe('另一個片段');
  expect(element('ocrStart')).not.toBeNull();
  expect(recognizeClipText).toHaveBeenCalledTimes(1);
});

it('only aborts on explicit cancellation and displays cancellation until the worker settles', async () => {
  let fail;
  recognizeClipText.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  await openDialog(clip, () => true);
  element('ocrStart').click(); await tick();
  element('ocrMinimize').click();
  openScreenTextMonitorDialog();
  element('ocrCancel').click();
  expect(recognizeClipText.mock.lastCall[1].signal.aborted).toBe(true);
  expect(element('ocrCancel').disabled).toBe(true);
  expect(getScreenTextSession().status).toBe('cancelling');
  element('ocrMinimize').click();
  await openDialog(clip, () => true);
  expect(element('ocrCancel').disabled).toBe(true);
  fail(new DOMException('已取消', 'AbortError'));
  await vi.waitFor(() => expect(element('ocrStatus').textContent).toContain('已取消'));
  element('ocrClose').click();
  expect(getScreenTextSession()).toBeNull();
  expect(recognizeClipText).toHaveBeenCalledTimes(1);
});

it('closes the progress view when its project is replaced', async () => {
  recognizeClipText.mockReturnValue(new Promise(() => {}));
  await openDialog(clip, () => true);
  element('ocrStart').click(); await tick();
  Project.onWorkspaceInvalidated.mock.lastCall[0]();
  expect(element('modalBg').classList.contains('show')).toBe(false);
  expect(getScreenTextSession()).toBeNull();
});

it.each(['加入','捨棄'])('前段結果可稍後決定，從其他片段再開仍須明確選擇%s', async choice => {
  let finish;
  recognizeClipText.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const commitPartial = vi.fn(() => 3);
  await openDialog(clip, () => true);
  element('ocrStart').click(); await tick();
  element('ocrCancel').click();
  expect(recognizeClipText.mock.lastCall[1].signal.reason.keepScreenTextResults).toBe(true);
  finish({ count:3, commitPartial });
  await vi.waitFor(() => expect(element('ocrKeepPartial').hidden).toBe(false));
  expect(element('ocrKeepPartial').getAttribute('aria-keyshortcuts')).toBe('Enter');
  expect(element('modalFoot').querySelectorAll('[data-enter-default]')).toHaveLength(1);
  expect(element('ocrStatus').textContent).toContain('3 則');
  expect(element('ocrCancel').hidden).toBe(true);
  const staleKeep = element('ocrKeepPartial');
  element('ocrLater').click();
  staleKeep.click();
  expect(commitPartial).not.toHaveBeenCalled();
  expect(getScreenTextSession()).toMatchObject({ status:'partial', dialogOpen:false });
  await openDialog(otherClip, () => true);
  expect(element('modalBody').querySelector('strong').textContent).toBe(clip.name);
  expect(recognizeClipText).toHaveBeenCalledOnce();
  const button = element(choice === '加入' ? 'ocrKeepPartial' : 'ocrDiscardPartial');
  button.click();
  button.click();
  if (choice === '加入') {
    expect(commitPartial).toHaveBeenCalledOnce();
    expect(getScreenTextSession()).toMatchObject({ status:'completed', count:3 });
    expect(element('ocrStatus').textContent).toContain('已將 3 則字幕加入');
  } else {
    expect(commitPartial).not.toHaveBeenCalled();
    expect(getScreenTextSession()).toBeNull();
    expect(element('modalBg').classList.contains('show')).toBe(false);
  }
});

it('restores the original clip settings on a foreground failure after reopening progress from a different clip', async () => {
  let fail;
  recognizeClipText.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  await openDialog(clip, () => true);
  element('ocrSampleFps').value = '3';
  element('ocrStart').click(); await tick();
  element('ocrMinimize').click();
  await openDialog({name:'不同來源'}, () => true);
  fail(new Error('模型載入失敗'));
  await vi.waitFor(() => expect(element('ocrError')?.textContent).toBe('模型載入失敗'));
  expect(element('modalBody').querySelector('strong').textContent).toBe(clip.name);
  expect(element('ocrSampleFps').valueAsNumber).toBe(3);
});

it('validates sampling and API readiness and retains settings for retry', async () => {
  recognizeClipText.mockRejectedValueOnce(new Error('模型無法辨識')).mockResolvedValueOnce({ count:0 });
  window.subtool.getScreenTextSettings.mockResolvedValue({ ...settings, hasApiKey:{} });
  await openDialog(clip, () => true);
  element('ocrSampleFps').value = '0';
  element('ocrStart').click(); await tick();
  expect(recognizeClipText).not.toHaveBeenCalled();
  element('ocrSampleFps').value = '4';
  element('ocrStart').click(); await tick();
  expect(element('ocrError').textContent).toContain('API 金鑰');
  element('ocrSourceLang').value = 'ja';
  element('ocrApiKey').value = 'private-key';
  element('ocrStart').click(); await tick();
  expect(window.subtool.saveScreenTextSettings).toHaveBeenCalledWith(expect.objectContaining({ apiKey:'private-key' }));
  expect(recognizeClipText.mock.lastCall[1]).toMatchObject({ sourceLang:'ja', sampleFps:4 });
  expect(recognizeClipText.mock.lastCall[1]).not.toHaveProperty('apiKey');
  await vi.waitFor(() => expect(element('ocrError')?.textContent).toBe('模型無法辨識'));
  await tick();
  expect(element('ocrApiKey').value).toBe('');
  expect(element('ocrSourceLang').value).toBe('ja');
});

it('零預算可免金鑰啟動，實際估價 0.00001 與零請求均顯示',async()=>{
  window.subtool.getScreenTextSettings.mockResolvedValue({...settings,hasApiKey:{}});
  recognizeClipText.mockResolvedValue({count:0,metrics:{newRequests:0,estimatedCostUsd:.00001}});
  await openDialog(clip,()=>true);
  element('ocrBudget').value='0';element('ocrStart').click();
  await vi.waitFor(()=>expect(element('ocrUsage')?.textContent).toContain('本次估計 US$0.00001'));
  expect(element('ocrUsage').textContent).toContain('本次新增 0 請求');
  expect(recognizeClipText.mock.lastCall[1]).toMatchObject({maxNewRequests:0});
});

it('重試扣除前次已經送出的請求並保留內容模式與區域',async()=>{
  recognizeClipText.mockRejectedValue(Object.assign(new Error('連線中斷'),{metrics:{newRequests:2}}));
  await openDialog(clip,()=>true);
  element('ocrUseRegion').click();element('ocrRegion3').value='30';
  element('ocrBudget').value='5';element('ocrContentMode').value='variety';element('ocrStart').click();
  await vi.waitFor(()=>expect(element('ocrError')?.textContent).toBe('連線中斷'));
  expect(element('ocrBudget').valueAsNumber).toBe(3);
  expect(element('ocrUseRegion').checked).toBe(true);expect(element('ocrRegion3').valueAsNumber).toBe(30);
  expect(element('ocrContentMode').value).toBe('variety');
});

it('a relink or removed clip invalidates an open setup dialog', async () => {
  let current = true;
  await openDialog(clip, () => current);
  current = false;
  element('ocrStart').click(); await tick();
  expect(recognizeClipText).not.toHaveBeenCalled();
  expect(element('toast').textContent).toContain('片段已變更');
});

it('switches providers without carrying a typed key and stores only nonsecret job options', async () => {
  recognizeClipText.mockReturnValue(new Promise(() => {}));
  await openDialog(clip, () => true);
  element('ocrApiKey').value = 'openai-private';
  element('ocrProvider').value = 'gemini';
  element('ocrProvider').dispatchEvent(new Event('change'));
  expect(element('ocrApiKey').value).toBe('');
  const defaultModel=element('ocrModel').selectedOptions[0];
  expect(defaultModel.textContent).toContain('預設');
  element('ocrApiKey').value = 'gemini-private';
  element('ocrFrameWidth').value = '960';
  element('ocrSmartAccuracy').checked = false;
  element('ocrStart').click(); await tick();
  expect(window.subtool.saveScreenTextSettings).toHaveBeenCalledWith({
    provider:'gemini', model:defaultModel.value, sourceLang:'auto', sampleFps:10,contentMode:'faithful',region:null,
    frameWidth:960, smartAccuracy:false, apiKey:'gemini-private',
  });
  expect(getScreenTextSession()).toMatchObject({provider:'gemini', frameWidth:960, smartAccuracy:false});
  expect(JSON.stringify(getScreenTextSession())).not.toContain('private');
});

it('does not start a stale project or replace another modal after saving credentials', async () => {
  let save, owns = true;
  window.subtool.saveScreenTextSettings.mockImplementation(() => new Promise(resolve => { save = resolve; }));
  await openDialog(clip, () => owns);
  const key = element('ocrApiKey');
  key.value = 'secret';
  element('ocrStart').click();
  owns = false;
  openModal('其他工作', '<p>繼續編輯</p>');
  expect(key.value).toBe('');
  save(settings); await tick();
  expect(recognizeClipText).not.toHaveBeenCalled();
  expect(element('modalTitle').textContent).toBe('其他工作');
});

it('ignores late settings when the setup dialog has closed', async () => {
  let loaded;
  window.subtool.getScreenTextSettings.mockImplementation(() => new Promise(resolve => { loaded = resolve; }));
  openScreenTextRecognitionDialog(clip, () => true);
  expect(element('ocrStart').disabled).toBe(true);
  openModal('其他工作', '<p>繼續編輯</p>');
  loaded(settings); await tick();
  expect(element('modalTitle').textContent).toBe('其他工作');
  expect(recognizeClipText).not.toHaveBeenCalled();
});

it('畫面框選提供時間軸滑動滾軸與秒數微調按鈕，滑動切換畫格時保留已框選區域並在變更範圍時重置', async () => {
  const { Media } = await import('../src/media.js');
  Media.displayTime = vi.fn(() => 12.4);
  getScreenTextPlan.mockImplementation(() => ({
    range: { start: 0, end: 60 },
    windows: [
      { clip, path: 'D:/film_part1.mxf', start: 100, end: 130, placement: { in: 100, out: 130, offset: 0, speed: 1, reverse: false } },
      { clip: otherClip, path: 'D:/film_part2.mxf', start: 0, end: 30, placement: { in: 0, out: 30, offset: 30, speed: 1, reverse: false } },
    ],
    fps: 24,
    dropFrame: false,
  }));
  window.subtool.previewScreenTextFrame = vi.fn(async ({ path, time }) => ({
    previewJpeg: Buffer.from(`jpeg:${path}@${time.toFixed(2)}`).toString('base64'),
    previewTime: time,
  }));
  window.subtool.cancelScreenText = vi.fn(async () => true);

  try {
    await openDialog(clip, () => true);
    element('ocrCropFrame').click();
    await vi.waitFor(() => expect(window.subtool.previewScreenTextFrame).toHaveBeenCalledTimes(1));

    // 初次開啟優先落於目前播放點 12.4s -> 對應第一段來源 112.4s
    expect(window.subtool.previewScreenTextFrame.mock.lastCall[0]).toMatchObject({
      path: 'D:/film_part1.mxf',
      time: 112.4,
    });
    expect(element('ocrPreviewFrame').hidden).toBe(false);
    expect(element('ocrPreviewScrubber').hidden).toBe(false);
    expect(element('ocrPreviewSlider').min).toBe('0');
    expect(element('ocrPreviewSlider').max).toBe('60');
    expect(element('ocrPreviewSlider').valueAsNumber).toBeCloseTo(12.4, 3);
    expect(element('ocrPreviewTimeLabel').textContent).toContain('00:00:12:');

    // 設定框選區域後滑動至第二段（45s -> film_part2.mxf 15s），框選框仍保持顯示且位置一致
    element('ocrUseRegion').checked = true;
    element('ocrUseRegion').dispatchEvent(new Event('change'));
    element('ocrRegion0').value = '10';
    element('ocrRegion1').value = '78';
    element('ocrRegion2').value = '80';
    element('ocrRegion3').value = '16';
    element('ocrRegion0').dispatchEvent(new Event('input'));

    const slider = element('ocrPreviewSlider');
    slider.value = '45';
    slider.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(window.subtool.previewScreenTextFrame).toHaveBeenCalledTimes(2));
    expect(window.subtool.previewScreenTextFrame.mock.lastCall[0]).toMatchObject({
      path: 'D:/film_part2.mxf',
      time: 15,
    });
    expect(element('ocrPreviewTimeLabel').textContent).toContain('00:00:45:00');
    expect(element('ocrRegionRect').hidden).toBe(false);
    expect(element('ocrRegionRect').style.top).toBe('78%');

    // 點擊 +5 秒微調按鈕 -> 推進到 50s（來源 20s）
    const plus5 = [...document.querySelectorAll('.ocr-preview-step')].find(btn => btn.dataset.step === '5');
    plus5.click();
    await vi.waitFor(() => expect(window.subtool.previewScreenTextFrame).toHaveBeenCalledTimes(3));
    expect(window.subtool.previewScreenTextFrame.mock.lastCall[0]).toMatchObject({
      path: 'D:/film_part2.mxf',
      time: 20,
    });
    expect(slider.valueAsNumber).toBe(50);

    // 切換辨識範圍時自動收合預覽與時間軸滑桿
    element('ocrScope').value = 'all';
    element('ocrScope').dispatchEvent(new Event('change'));
    expect(element('ocrPreviewFrame').hidden).toBe(true);
    expect(element('ocrPreviewScrubber').hidden).toBe(true);
  } finally {
    delete Media.displayTime;
  }
});

it('依專案 FPS 顯示 MAX／MID／MIN 快速取樣檔位按鈕，點擊可一鍵對齊 24 FPS 逐格或半格取樣並送出', async () => {
  recognizeClipText.mockReturnValue(new Promise(() => {}));
  getScreenTextPlan.mockImplementation((target, scope) => ({
    range: { start: 0, end: 10 },
    windows: [{ clip: target }],
    fps: scope === 'export' ? 29.97 : 24,
    dropFrame: false,
  }));

  await openDialog(clip, () => true);
  const buttons = [...document.querySelectorAll('#ocrSamplePresets .ocr-fps-preset')];
  expect(buttons.map(b => b.textContent)).toEqual(['MAX 24', 'MID 12', 'MIN 2']);
  expect(element('ocrSampleFpsHint').textContent).toContain('未整除 24 FPS');

  // 點擊 MID 12
  buttons[1].click();
  expect(element('ocrSampleFps').valueAsNumber).toBe(12);
  expect(buttons[1].getAttribute('aria-pressed')).toBe('true');
  expect(element('ocrSampleFpsHint').textContent).toContain('半格率');

  // 點擊 MAX 24
  buttons[0].click();
  expect(element('ocrSampleFps').valueAsNumber).toBe(24);
  expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
  expect(element('ocrSampleFpsHint').textContent).toContain('逐格對齊');

  // 切換至 29.97 FPS 範圍時按鈕標籤同步更新
  element('ocrScope').value = 'export';
  element('ocrScope').dispatchEvent(new Event('change'));
  expect(buttons.map(b => b.textContent)).toEqual(['MAX 29.97', 'MID 14.99', 'MIN 2']);

  // 切回 24 FPS 並以 MAX 24 啟動辨識
  element('ocrScope').value = 'clip';
  element('ocrScope').dispatchEvent(new Event('change'));
  buttons[0].click();
  element('ocrProvider').value = 'local';
  element('ocrProvider').dispatchEvent(new Event('change'));
  element('ocrStart').click();
  await tick();
  expect(recognizeClipText).toHaveBeenCalledTimes(1);
  expect(recognizeClipText.mock.lastCall[1]).toMatchObject({
    provider: 'local',
    sampleFps: 24,
  });
});

it('畫面框選於按住左鍵拖曳途中即時顯示橘色框選範圍，取消或誤觸微移時還原既有區域', async () => {
  getScreenTextPlan.mockImplementation(() => ({
    range: { start: 0, end: 30 },
    windows: [{ clip, path: 'D:/redshoes.mp4', start: 0, end: 30, placement: { in: 0, out: 30, offset: 0, speed: 1, reverse: false } }],
    fps: 29.97,
    dropFrame: false,
  }));
  window.subtool.previewScreenTextFrame = vi.fn(async ({ time }) => ({
    previewJpeg: Buffer.from(`jpeg:${time.toFixed(2)}`).toString('base64'),
    previewTime: time,
  }));

  await openDialog(clip, () => true);
  element('ocrCropFrame').click();
  await vi.waitFor(() => expect(element('ocrPreviewFrame').hidden).toBe(false));
  expect(element('ocrPreviewFrame').classList.contains('is-croppable')).toBe(true);

  const img = element('ocrPreviewImage');
  img.getBoundingClientRect = () => ({ left: 100, top: 200, width: 400, height: 200 });
  const rectEl = element('ocrRegionRect');
  expect(rectEl.hidden).toBe(true);

  const dispatchPointer = (type, clientX, clientY, extra = {}) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(ev, { clientX, clientY, button: 0, pointerId: 1, isPrimary: true, ...extra });
    img.dispatchEvent(ev);
  };

  // 1. 按下左鍵並拖曳至畫面右下（尚未放開左鍵）：應即時顯示橘色框並隨滑鼠更新座標
  dispatchPointer('pointerdown', 125.6, 357.4); // x=6.4%, y=78.7%
  dispatchPointer('pointermove', 300, 378);     // x=50%, y=89%
  expect(rectEl.hidden).toBe(false);
  expect(parseFloat(rectEl.style.left)).toBeCloseTo(6.4, 1);
  expect(parseFloat(rectEl.style.top)).toBeCloseTo(78.7, 1);
  expect(parseFloat(rectEl.style.width)).toBeCloseTo(43.6, 1);
  expect(parseFloat(rectEl.style.height)).toBeCloseTo(10.3, 1);
  // 拖曳途中尚未提交欄位
  expect(element('ocrUseRegion').checked).toBe(false);

  // 繼續拖曳至目標位置並放開滑鼠左鍵：正式提交框選區域
  dispatchPointer('pointermove', 488.8, 388.4); // x=97.2% (width=90.8%), y=94.2% (height=15.5%)
  expect(parseFloat(rectEl.style.width)).toBeCloseTo(90.8, 1);
  expect(parseFloat(rectEl.style.height)).toBeCloseTo(15.5, 1);
  dispatchPointer('pointerup', 488.8, 388.4);
  expect(element('ocrUseRegion').checked).toBe(true);
  expect([0, 1, 2, 3].map(i => element('ocrRegion' + i).valueAsNumber)).toEqual([6.4, 78.7, 90.8, 15.5]);
  expect(rectEl.hidden).toBe(false);

  // 2. 再次拖曳但中途觸發 pointercancel：應立即還原回已提交的 6.4% / 78.7% / 90.8% / 15.5%
  dispatchPointer('pointerdown', 140, 220);
  dispatchPointer('pointermove', 340, 300);
  expect(parseFloat(rectEl.style.top)).toBeCloseTo(10, 1);
  dispatchPointer('pointercancel', 340, 300);
  expect(parseFloat(rectEl.style.left)).toBeCloseTo(6.4, 1);
  expect(parseFloat(rectEl.style.top)).toBeCloseTo(78.7, 1);
  expect(parseFloat(rectEl.style.width)).toBeCloseTo(90.8, 1);
  expect(parseFloat(rectEl.style.height)).toBeCloseTo(15.5, 1);
});
