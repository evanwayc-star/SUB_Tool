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

it('已設定輸出 In／Out 時預設選取「輸出 In／Out 範圍」，未設定時維持「目前片段」', async () => {
  const original = { exportIn: State.exportIn, exportOut: State.exportOut };
  try {
    Object.assign(State, { exportIn: null, exportOut: null });
    await openDialog(clip, () => true);
    expect(element('ocrScope').value).toBe('clip');

    Object.assign(State, { exportIn: 2, exportOut: 8 });
    await openDialog(clip, () => true);
    expect(element('ocrScope').value).toBe('export');
    expect(element('ocrScopeRange').textContent).toBe('In 00:00:02:00　Out 00:00:08:00');

    Object.assign(State, { exportIn: 2, exportOut: null });
    await openDialog(clip, () => true);
    expect(element('ocrScope').value).toBe('export');
    expect(element('ocrScopeDefault').hidden).toBe(false);

    Object.assign(State, { exportIn: null, exportOut: 8 });
    await openDialog(clip, () => true);
    expect(element('ocrScope').value).toBe('export');
    expect(element('ocrScopeDefault').hidden).toBe(false);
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
  expect(element('ocrUseRegion')).toBeNull();
  expect(element('ocrRegionFields')).toBeNull();
  expect(element('ocrAccuracyHelp')).toBeNull();
  expect(element('ocrPrivacyHelp')).toBeNull();
  document.querySelector('#ocrRegionPresets .ocr-region-preset[data-preset="top-third"]').click();
  element('ocrBudget').value='5';element('ocrContentMode').value='variety';element('ocrStart').click();
  await vi.waitFor(()=>expect(element('ocrError')?.textContent).toBe('連線中斷'));
  expect(element('ocrBudget').valueAsNumber).toBe(3);
  expect(document.querySelector('#ocrRegionPresets .ocr-region-preset[data-preset="top-third"]').getAttribute('aria-pressed')).toBe('true');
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
  // 切到 OpenAI / Gemini 時顯示對應的取得 API Key 外部連結並透過 openExternal 開啟
  window.subtool.openExternal = vi.fn(async () => {});
  expect(element('ocrApiKeyHelp').hidden).toBe(false);
  expect(element('ocrApiKeyHelp').textContent).toContain('OpenAI API Key');
  element('ocrApiKeyHelp').click();
  expect(window.subtool.openExternal).toHaveBeenCalledWith('https://platform.openai.com/api-keys');

  element('ocrApiKey').value = 'openai-private';
  element('ocrProvider').value = 'gemini';
  element('ocrProvider').dispatchEvent(new Event('change'));
  expect(element('ocrApiKeyHelp').textContent).toContain('Google');
  element('ocrApiKeyHelp').click();
  expect(window.subtool.openExternal).toHaveBeenCalledWith('https://aistudio.google.com/app/apikey');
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

it('開啟即自動載入預覽畫格與時間軸滑桿，滑動切換與更改設定時保留框選，切換至無效範圍才收合預覽', async () => {
  const { Media } = await import('../src/media.js');
  Media.displayTime = vi.fn(() => 12.4);
  getScreenTextPlan.mockImplementation((_target, scope) => {
    if (scope === 'export') throw Object.assign(new Error('輸出範圍內沒有可辨識的影片。'), { range: { start: 12, end: 15 } });
    return {
      range: scope === 'all' ? { start: 0, end: 90 } : { start: 0, end: 60 },
      windows: [
        { clip, path: 'D:/film_part1.mxf', start: 100, end: 130, placement: { in: 100, out: 130, offset: 0, speed: 1, reverse: false } },
        { clip: otherClip, path: 'D:/film_part2.mxf', start: 0, end: 30, placement: { in: 0, out: 30, offset: 30, speed: 1, reverse: false } },
      ],
      fps: 24,
      dropFrame: false,
    };
  });
  window.subtool.previewScreenTextFrame = vi.fn(async ({ path, time }) => ({
    previewJpeg: Buffer.from(`jpeg:${path}@${time.toFixed(2)}`).toString('base64'),
    previewTime: time,
  }));
  window.subtool.cancelScreenText = vi.fn(async () => true);

  try {
    await openDialog(clip, () => true);
    await vi.waitFor(() => expect(window.subtool.previewScreenTextFrame).toHaveBeenCalledTimes(1));

    // 初次開啟即自動落於目前播放點 12.4s -> 對應第一段來源 112.4s
    expect(window.subtool.previewScreenTextFrame.mock.lastCall[0]).toMatchObject({
      path: 'D:/film_part1.mxf',
      time: 112.4,
    });
    expect(element('ocrPreviewFrame').hidden).toBe(false);
    expect(element('ocrPreviewPlaceholder').hidden).toBe(true);
    expect(element('ocrPreviewScrubber').hidden).toBe(false);
    expect(element('ocrPreviewSlider').min).toBe('0');
    expect(element('ocrPreviewSlider').max).toBe('60');
    expect(element('ocrPreviewSlider').valueAsNumber).toBeCloseTo(12.4, 3);
    expect(element('ocrPreviewTimeLabel').textContent).toContain('00:00:12:');

    // 設定框選區域後調整語言與 FPS，預覽畫面與框選維持顯示不收合
    document.querySelector('#ocrRegionPresets .ocr-region-preset[data-preset="bottom-third"]').click();
    element('ocrSourceLang').value = 'zh';
    element('ocrSourceLang').dispatchEvent(new Event('change'));
    expect(element('ocrPreviewFrame').hidden).toBe(false);
    expect(element('ocrRegionRect').hidden).toBe(false);

    // 滑動至第二段（45s -> film_part2.mxf 15s），框選框仍保持顯示且位置一致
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
    expect(parseFloat(element('ocrRegionRect').style.top)).toBeCloseTo(66.7, 1);

    // 點擊 +5 秒微調按鈕 -> 推進到 50s（來源 20s）
    const plus5 = [...document.querySelectorAll('.ocr-preview-step')].find(btn => btn.dataset.step === '5');
    plus5.click();
    await vi.waitFor(() => expect(window.subtool.previewScreenTextFrame).toHaveBeenCalledTimes(3));
    expect(window.subtool.previewScreenTextFrame.mock.lastCall[0]).toMatchObject({
      path: 'D:/film_part2.mxf',
      time: 20,
    });
    expect(slider.valueAsNumber).toBe(50);

    // 切換至另一個有效範圍（all）時自動刷新預覽與時間軸上限（0..90）
    element('ocrScope').value = 'all';
    element('ocrScope').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(window.subtool.previewScreenTextFrame).toHaveBeenCalledTimes(4));
    expect(element('ocrPreviewFrame').hidden).toBe(false);
    expect(element('ocrPreviewSlider').max).toBe('90');

    // 切換至沒有可辨識影片的無效範圍時收合預覽與時間軸滑桿
    element('ocrScope').value = 'export';
    element('ocrScope').dispatchEvent(new Event('change'));
    expect(element('ocrPreviewFrame').hidden).toBe(true);
    expect(element('ocrPreviewScrubber').hidden).toBe(true);
    expect(element('ocrPreviewPlaceholder').hidden).toBe(false);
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
  // 繼續拖曳至目標位置並放開滑鼠左鍵：正式提交框選區域
  dispatchPointer('pointermove', 488.8, 388.4); // x=97.2% (width=90.8%), y=94.2% (height=15.5%)
  expect(parseFloat(rectEl.style.width)).toBeCloseTo(90.8, 1);
  expect(parseFloat(rectEl.style.height)).toBeCloseTo(15.5, 1);
  dispatchPointer('pointerup', 488.8, 388.4);
  expect(rectEl.hidden).toBe(false);
  expect(parseFloat(rectEl.style.left)).toBeCloseTo(6.4, 1);
  expect(parseFloat(rectEl.style.top)).toBeCloseTo(78.7, 1);
  expect(parseFloat(rectEl.style.width)).toBeCloseTo(90.8, 1);
  expect(parseFloat(rectEl.style.height)).toBeCloseTo(15.5, 1);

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

it('掃描區域預設按鈕、藍框拖曳移動與八點縮放把手可即時聯動像素尺寸與百分比欄位', async () => {
  const hdClip = { name: 'trailer.mp4', width: 1920, height: 1080 };
  getScreenTextPlan.mockImplementation(() => ({
    range: { start: 0, end: 30 },
    windows: [{ clip: hdClip, path: 'D:/trailer.mp4', start: 0, end: 30, placement: { in: 0, out: 30, offset: 0, speed: 1, reverse: false } }],
    fps: 24,
    dropFrame: false,
  }));
  window.subtool.previewScreenTextFrame = vi.fn(async ({ time }) => ({
    previewJpeg: Buffer.from(`jpeg:${time.toFixed(2)}`).toString('base64'),
    previewTime: time,
  }));

  await openDialog(hdClip, () => true);
  await vi.waitFor(() => expect(element('ocrPreviewFrame').hidden).toBe(false));

  const presetBtn = id => document.querySelector(`#ocrRegionPresets .ocr-region-preset[data-preset="${id}"]`);
  expect(presetBtn('full').getAttribute('aria-pressed')).toBe('true');
  expect(element('ocrRegionDim').textContent).toBe('1920×1080（全螢幕）');

  // 1. 點擊「底端三分之一」
  presetBtn('bottom-third').click();
  expect(presetBtn('bottom-third').getAttribute('aria-pressed')).toBe('true');
  expect(element('ocrRegionDim').textContent).toBe('1920×360 (0, 720)');

  // 2. 點擊「底端二分之一」
  presetBtn('bottom-half').click();
  expect(presetBtn('bottom-half').getAttribute('aria-pressed')).toBe('true');
  expect(element('ocrRegionDim').textContent).toBe('1920×540 (0, 540)');

  // 3. 拖曳藍框縮放把手 (n 與 w) 調整大小，確認不超出邊界且即時更新藍框與尺寸
  const img = element('ocrPreviewImage');
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200 });
  const rectEl = element('ocrRegionRect');
  const nwHandle = rectEl.querySelector('.ocr-region-handle[data-handle="nw"]');
  const fireOn = (target, type, clientX, clientY, extra = {}) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(ev, { clientX, clientY, button: 0, pointerId: 2, isPrimary: true, ...extra });
    target.dispatchEvent(ev);
  };
  // nw 把手從 (0, 100) 往右下拉至 (40, 140) -> left=10%, top=70%, width=90%, height=30%
  fireOn(nwHandle, 'pointerdown', 0, 100);
  fireOn(rectEl, 'pointermove', 40, 140);
  fireOn(rectEl, 'pointerup', 40, 140);
  expect(parseFloat(rectEl.style.left)).toBeCloseTo(10, 1);
  expect(parseFloat(rectEl.style.top)).toBeCloseTo(70, 1);
  expect(parseFloat(rectEl.style.width)).toBeCloseTo(90, 1);
  expect(parseFloat(rectEl.style.height)).toBeCloseTo(30, 1);

  // 4. 拖曳藍框內部向上移動 20%（-40px） -> left=10%, top=50%, width=90%, height=30%
  fireOn(rectEl, 'pointerdown', 200, 160);
  fireOn(rectEl, 'pointermove', 200, 120);
  fireOn(rectEl, 'pointerup', 200, 120);
  expect(parseFloat(rectEl.style.left)).toBeCloseTo(10, 1);
  expect(parseFloat(rectEl.style.top)).toBeCloseTo(50, 1);
  expect(parseFloat(rectEl.style.width)).toBeCloseTo(90, 1);
  expect(parseFloat(rectEl.style.height)).toBeCloseTo(30, 1);

  // 5. 點擊「全螢幕」清除指定區域
  presetBtn('full').click();
  expect(rectEl.hidden).toBe(true);
  expect(element('ocrRegionDim').textContent).toBe('1920×1080（全螢幕）');
});

it('不顯示只辨識指定區域核取方塊；支援 Shift＋拖曳增加多個分離區域、Alt＋拖曳扣除範圍並完整送出 regions', async () => {
  recognizeClipText.mockReturnValue(new Promise(() => {}));
  getScreenTextPlan.mockImplementation(() => ({
    range: { start: 0, end: 30 },
    windows: [{ clip, path: 'D:/concert.mp4', start: 0, end: 30, placement: { in: 0, out: 30, offset: 0, speed: 1, reverse: false } }],
    fps: 24,
    dropFrame: false,
  }));
  window.subtool.previewScreenTextFrame = vi.fn(async ({ time }) => ({
    previewJpeg: Buffer.from(`jpeg:${time.toFixed(2)}`).toString('base64'),
    previewTime: time,
  }));
  window.subtool.testScreenTextFrame = vi.fn(async () => ({
    text: '上方字卡\n下方歌詞',
    backend: 'WebGPU GPU',
    elapsedMs: 88,
  }));

  await openDialog(clip, () => true);
  await vi.waitFor(() => expect(element('ocrPreviewFrame').hidden).toBe(false));
  expect(element('ocrUseRegion')).toBeNull();

  const img = element('ocrPreviewImage');
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200 });
  const rectEl = element('ocrRegionRect');
  const drag = (target, x0, y0, x1, y1, extra = {}) => {
    const mk = (type, clientX, clientY) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, { clientX, clientY, button: 0, pointerId: 7, isPrimary: true, ...extra });
      target.dispatchEvent(ev);
    };
    mk('pointerdown', x0, y0);
    mk('pointermove', x1, y1);
    mk('pointerup', x1, y1);
  };

  // 1. 拖曳建立第一個下方字幕區域（y=70%..90%, x=10%..90%）
  drag(img, 40, 140, 360, 180);
  expect(element('ocrRegionList').hidden).toBe(true);
  expect(element('ocrRegionDim').textContent).toBe('1536×216 (192, 756)');

  // 2. Shift＋拖曳在畫面頂部增加第二個分離區域（y=5%..20%, x=10%..50%）
  drag(img, 40, 10, 200, 40, { shiftKey: true });
  expect(element('ocrRegionList').hidden).toBe(false);
  expect(document.querySelectorAll('#ocrRegionList .ocr-region-chip')).toHaveLength(2);
  expect(element('ocrRegionDim').textContent).toContain('已選 2 個區域');
  expect(element('ocrRegionOverlay').hasAttribute('hidden')).toBe(false);
  expect(element('ocrRegionOutline').getAttribute('d')).toBeTruthy();

  // 測試目前影格與開始辨識都會送出完整 regions 陣列與外接 bounding region
  element('ocrTestFrameBtn').click();
  await vi.waitFor(() => expect(window.subtool.testScreenTextFrame).toHaveBeenCalledTimes(1));
  expect(window.subtool.testScreenTextFrame.mock.calls[0][0].regions).toHaveLength(2);
  expect(window.subtool.testScreenTextFrame.mock.calls[0][0].region).toMatchObject({
    x: expect.closeTo(0.1, 2),
    y: expect.closeTo(0.05, 2),
    width: expect.closeTo(0.8, 2),
    height: expect.closeTo(0.85, 2),
  });

  // 3. Alt＋拖曳從下方框右側扣除一部分（即使從藍框內部起手也能扣除！）
  drag(rectEl, 280, 140, 360, 180, { altKey: true });
  // 下方框原本 x=10%..90%，扣除 70%..90% 後剩 x=10%..70%（width=60%）
  const savedRegionsAfterAlt = (() => {
    element('ocrStart').click();
    return null;
  })();
  expect(savedRegionsAfterAlt).toBeNull();
  await tick();
  expect(recognizeClipText).toHaveBeenCalledTimes(1);
  const sentOpts = recognizeClipText.mock.lastCall[1];
  expect(sentOpts.regions).toHaveLength(2);
  expect(sentOpts.regions).toEqual(expect.arrayContaining([
    expect.objectContaining({ x: expect.closeTo(0.1, 2), y: expect.closeTo(0.05, 2), width: expect.closeTo(0.4, 2), height: expect.closeTo(0.15, 2) }),
    expect.objectContaining({ x: expect.closeTo(0.1, 2), y: expect.closeTo(0.7, 2), width: expect.closeTo(0.6, 2), height: expect.closeTo(0.2, 2) }),
  ]));
});

it('測試目前影格會帶入目前時間點、掃描區域與語言呼叫本機測試，顯示結果並於關閉視窗時取消進行中的測試', async () => {
  getScreenTextPlan.mockImplementation(() => ({
    range: { start: 0, end: 30 },
    windows: [{ clip, path: 'D:/redshoes.mp4', start: 0, end: 30, placement: { in: 0, out: 30, offset: 0, speed: 1, reverse: false } }],
    fps: 24,
    dropFrame: false,
  }));
  window.subtool.previewScreenTextFrame = vi.fn(async ({ time }) => ({
    previewJpeg: Buffer.from(`jpeg:${time.toFixed(2)}`).toString('base64'),
    previewTime: time,
  }));
  let pendingResolve;
  window.subtool.testScreenTextFrame = vi.fn()
    .mockResolvedValueOnce({ text: '於是出手攻擊她', backend: 'WebGPU GPU', elapsedMs: 118 })
    .mockResolvedValueOnce({ text: '', backend: 'WebGPU GPU', elapsedMs: 95 })
    .mockImplementationOnce(() => new Promise(resolve => { pendingResolve = resolve; }));
  window.subtool.cancelScreenText = vi.fn(async () => true);

  await openDialog(clip, () => true);
  await vi.waitFor(() => expect(element('ocrPreviewFrame').hidden).toBe(false));
  expect(element('ocrTestFrameBtn').disabled).toBe(false);

  // 套用底端三分之一與中文語系並點擊測試
  document.querySelector('#ocrRegionPresets .ocr-region-preset[data-preset="bottom-third"]').click();
  element('ocrSourceLang').value = 'zh';
  element('ocrSourceLang').dispatchEvent(new Event('change'));
  element('ocrTestFrameBtn').click();

  await vi.waitFor(() => expect(element('ocrTestText').textContent).toBe('於是出手攻擊她'));
  expect(element('ocrTestResult').hidden).toBe(false);
  expect(element('ocrTestMeta').hidden).toBe(false);
  expect(element('ocrTestMeta').textContent).toContain('WebGPU GPU');
  expect(element('ocrTestMeta').textContent).toContain('118 ms');
  expect(window.subtool.testScreenTextFrame.mock.calls[0][0]).toMatchObject({
    path: 'D:/redshoes.mp4',
    sourceLang: 'zh',
    region: { x: 0, y: expect.closeTo(0.667, 3), width: 1, height: expect.closeTo(0.333, 3) },
  });

  // 無文字結果顯示友善提示
  element('ocrTestFrameBtn').click();
  await vi.waitFor(() => expect(element('ocrTestResult').classList.contains('is-empty')).toBe(true));
  expect(element('ocrTestText').textContent).toContain('未偵測到文字');

  // 進行中的單格測試在關閉視窗時取消
  element('ocrTestFrameBtn').click();
  await vi.waitFor(() => expect(window.subtool.testScreenTextFrame).toHaveBeenCalledTimes(3));
  const thirdId = window.subtool.testScreenTextFrame.mock.calls[2][0].requestId;
  closeModal();
  expect(window.subtool.cancelScreenText).toHaveBeenCalledWith(thirdId);
  pendingResolve?.({ text: 'late' });
});

it('預覽框支援方向鍵移動、Shift＋方向鍵調整寬高、Alt 單像素微調與雙擊／Home 回到整張', async () => {
  const hdClip = { name: 'hd.mp4', width: 1920, height: 1080 };
  getScreenTextPlan.mockImplementation(() => ({
    range: { start: 0, end: 30 },
    windows: [{ clip: hdClip, path: 'D:/hd.mp4', start: 0, end: 30, placement: { in: 0, out: 30, offset: 0, speed: 1, reverse: false } }],
    fps: 24,
    dropFrame: false,
  }));
  window.subtool.previewScreenTextFrame = vi.fn(async ({ time }) => ({
    previewJpeg: Buffer.from(`jpeg:${time.toFixed(2)}`).toString('base64'),
    previewTime: time,
  }));

  await openDialog(hdClip, () => true);
  await vi.waitFor(() => expect(element('ocrPreviewFrame').hidden).toBe(false));

  const frame = element('ocrPreviewFrame');
  const sendKey = (key, extra = {}) => {
    const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
    frame.dispatchEvent(ev);
    return ev;
  };

  // 先建立 50%×50% 左上角框 (x=10%, y=20%, w=50%, h=30%) -> 960×324 (192, 216)
  const img = element('ocrPreviewImage');
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200 });
  const fire = (type, x, y) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(ev, { clientX: x, clientY: y, button: 0, pointerId: 9, isPrimary: true });
    img.dispatchEvent(ev);
  };
  fire('pointerdown', 40, 40);
  fire('pointermove', 240, 100);
  fire('pointerup', 240, 100);
  expect(element('ocrRegionDim').textContent).toBe('960×324 (192, 216)');

  // 1. Alt + ArrowRight：精準右移 1 像素 -> (193, 216)
  const altMove = sendKey('ArrowRight', { altKey: true });
  expect(altMove.defaultPrevented).toBe(true);
  expect(element('ocrRegionDim').textContent).toBe('960×324 (193, 216)');

  // 2. Shift + Alt + ArrowDown：高度精準增加 1 像素 -> 960×325 (193, 216)
  sendKey('ArrowDown', { shiftKey: true, altKey: true });
  expect(element('ocrRegionDim').textContent).toBe('960×325 (193, 216)');

  // 3. 一般 ArrowDown（1% = 11px）：往下移 11px -> 960×325 (193, 227)
  sendKey('ArrowDown');
  expect(element('ocrRegionDim').textContent).toBe('960×325 (193, 227)');

  // 4. Shift + ArrowRight（1% = 19px）：寬度增加 19px -> 979×325 (193, 227)
  sendKey('ArrowRight', { shiftKey: true });
  expect(element('ocrRegionDim').textContent).toBe('979×325 (193, 227)');

  // 5. Home 回到整張（全螢幕）
  sendKey('Home');
  expect(element('ocrRegionDim').textContent).toBe('1920×1080（全螢幕）');
  expect(element('ocrRegionRect').hidden).toBe(true);

  // 6. 全螢幕下按方向鍵自動建立預設中央框，再雙擊回到整張
  sendKey('ArrowUp');
  expect(element('ocrRegionRect').hidden).toBe(false);
  frame.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  expect(element('ocrRegionDim').textContent).toBe('1920×1080（全螢幕）');
});

it('支援 PP-OCRv5 Server 模型下載狀態條與混合高精度（PP-OCRv5 Det. + Gemini／OpenAI Rec.）共用金鑰', async () => {
  let progressCb = null;
  window.subtool.getScreenTextSettings.mockResolvedValue({
    ...settings,
    provider: 'local',
    model: 'ppocr-v5-gpu',
    hasApiKey: { openai: false, gemini: true },
  });
  window.subtool.getPaddleServerStatus = vi.fn(async () => ({
    ready: false,
    downloading: false,
    downloadedBytes: 0,
    totalBytes: 172619818,
  }));
  window.subtool.downloadPaddleServerModels = vi.fn(async () => {
    progressCb?.({ downloading: true, downloadedBytes: 86309909, totalBytes: 172619818, percent: 0.5 });
    return { ready: true, downloading: false, downloadedBytes: 172619818, totalBytes: 172619818 };
  });
  window.subtool.onPaddleServerProgress = vi.fn(cb => {
    progressCb = cb;
    return () => { progressCb = null; };
  });
  window.subtool.openExternal = vi.fn(async () => {});
  recognizeClipText.mockReturnValue(new Promise(() => {}));

  await openDialog(clip, () => true);
  // 預設 local + ppocr-v5-gpu 不顯示 Server 模型列
  expect(element('ocrServerModelRow').hidden).toBe(true);

  // 切換至 PP-OCRv5 Server 高精度版顯示狀態與下載按鈕
  element('ocrModel').value = 'ppocr-v5-server';
  element('ocrModel').dispatchEvent(new Event('change'));
  expect(element('ocrServerModelRow').hidden).toBe(false);
  expect(element('ocrServerModelStatus').textContent).toContain('尚未下載');
  expect(element('ocrServerModelBtn').hidden).toBe(false);

  element('ocrServerModelBtn').click();
  await tick();
  expect(window.subtool.downloadPaddleServerModels).toHaveBeenCalledTimes(1);
  expect(element('ocrServerModelStatus').textContent).toContain('已就緒');
  expect(element('ocrServerModelBtn').hidden).toBe(true);

  // 切換至混合高精度 Gemini：共用 gemini 金鑰且顯示 Google API Key 連結
  element('ocrProvider').value = 'hybrid-gemini';
  element('ocrProvider').dispatchEvent(new Event('change'));
  expect(element('ocrServerModelRow').hidden).toBe(true);
  expect(element('ocrApiKeyField').hidden).toBe(false);
  expect(element('ocrBudgetWrap').hidden).toBe(false);
  expect(element('ocrEngineStatusText').textContent).toContain('混合高精度就緒');
  expect(element('ocrApiKeyHelp').textContent).toContain('Google');
  element('ocrApiKeyHelp').click();
  expect(window.subtool.openExternal).toHaveBeenCalledWith('https://aistudio.google.com/app/apikey');

  // 切換至混合高精度 OpenAI：未存金鑰時提示需設定，且儲存時以 keyProvider: 'openai' 寫入
  element('ocrProvider').value = 'hybrid-openai';
  element('ocrProvider').dispatchEvent(new Event('change'));
  expect(element('ocrEngineStatusText').textContent).toContain('需設定金鑰');
  expect(element('ocrApiKeyHelp').textContent).toContain('OpenAI');
  element('ocrApiKey').value = 'sk-hybrid-oa';
  element('ocrSaveKeyBtn').click();
  await tick();
  expect(window.subtool.saveScreenTextSettings).toHaveBeenCalledWith(expect.objectContaining({
    provider: 'hybrid-openai',
    keyProvider: 'openai',
    apiKey: 'sk-hybrid-oa',
  }));
});
