import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import deliveryFormats from '../shared/delivery-formats.cjs';
import frameRates from '../shared/delivery-frame-rate.cjs';
import { secToEncore } from '../src/time.js';
import queueStore from '../electron/queue-store.js';

const queueHtml = readFileSync(new URL('../electron/queue.html', import.meta.url), 'utf8');
const openWindows = [];

async function openQueueWindow(jobs, { getAll } = {}) {
  const queueAPI = {
    exactFrameRate: rate => frameRates.exactDeliveryFrameRate(rate),
    estimateSize: vi.fn().mockResolvedValue('預估約 2.4 MB'),
    getAll: vi.fn().mockResolvedValue({ mp3Bitrates: deliveryFormats.MP3_BITRATES, jobs, isPaused: false, concurrency: 1, deliveryFormatPresets: deliveryFormats.DELIVERY_FORMAT_PRESETS }),
    setPause: vi.fn().mockResolvedValue(),
    setConcurrency: vi.fn().mockResolvedValue(),
    stopJob: vi.fn().mockResolvedValue(),
    retryJob: vi.fn().mockResolvedValue(true),
    retryWithOutputDirectory: vi.fn().mockResolvedValue({ status: 'retried' }),
    retryWithOutputConfirmation: vi.fn().mockResolvedValue({ status: 'retried' }),
    clearJob: vi.fn().mockResolvedValue(),
    clearCompleted: vi.fn().mockResolvedValue(),
    reorderJob: vi.fn().mockResolvedValue(),
    updateDelivery: vi.fn().mockResolvedValue({ format: 'h264', outPath: 'C:\\out\\a.mp4', width: 1920, height: 1080 }),
    showMainWindow: vi.fn().mockResolvedValue(),
    openPath: vi.fn().mockResolvedValue(),
    showItemInFolder: vi.fn().mockResolvedValue(),
    onUpdate: vi.fn()
  };
  if (getAll) queueAPI.getAll = getAll;
  const dom = new JSDOM(queueHtml, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      Object.defineProperty(window, 'queueAPI', { configurable: true, value: queueAPI });
      Object.defineProperty(window.navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockResolvedValue() }
      });
    }
  });
  openWindows.push(dom.window);
  await new Promise(resolve => dom.window.setTimeout(resolve, 0));
  await Promise.resolve();
  return { document: dom.window.document, queueAPI };
}

afterEach(() => {
  while (openWindows.length) openWindows.pop().close();
});

describe('佇列更新與讀取恢復', () => {
  const failed = { id: 'failed', attempt: 1, status: 'failed', errorMsg: '轉碼失敗，請檢查素材', payload: { outPath: 'C:/out/a.mp4' } };
  const running = { id: 'running', status: 'running', pct: 10, payload: { outPath: 'C:/out/b.mp4' } };
  const snapshot = jobs => ({ jobs, isPaused: false, concurrency: 1, deliveryFormatPresets: deliveryFormats.DELIVERY_FORMAT_PRESETS });
  const settle = document => new Promise(resolve => document.defaultView.setTimeout(resolve, 0));

  it('同一執行工作的進度更新保留停止按鈕及焦點，同時更新百分比與預估時間', async () => {
    const { document, queueAPI } = await openQueueWindow([running]);
    const card = document.querySelector('[data-job-id="running"]');
    const stop = card.querySelector('[data-action="stop"]');
    stop.focus();
    queueAPI.getAll.mockResolvedValue(snapshot([{ ...running, pct: 42, elapsedMs: 12000, etaS: 18 }]));
    queueAPI.onUpdate.mock.calls[0][0]();
    await settle(document);
    expect(document.querySelector('[data-job-id="running"]') === card).toBe(true);
    expect(document.activeElement === stop).toBe(true);
    expect(card.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')).toBe('42.0');
    expect(card.querySelector('.job-status').textContent).toContain('42.0%');
    expect([...card.querySelectorAll('.job-timing .job-timing-item')].map(node => node.textContent.trim())).toEqual(['預計 00:30', '已 00:12', '剩 00:18']);
    expect([...card.querySelectorAll('.job-timing b')].map(node => node.textContent)).toEqual(['00:30', '00:12', '00:18']);
    stop.click();
    expect(queueAPI.stopJob).not.toHaveBeenCalled();
    const stopPrompt = card.querySelector('.stop-question');
    expect(stopPrompt).not.toBeNull();
    expect(document.activeElement).toBe(stopPrompt);
    stopPrompt.querySelector('[data-stop="confirm"]').click();
    expect(queueAPI.stopJob).toHaveBeenCalledExactlyOnceWith('running');
  });

  it('等待工作可由具名按鈕移動順序，跨過非等待項目且保留移動後的操作焦點', async () => {
    let jobs = [running, { id: 'a', status: 'queued', payload: {} }, failed, { id: 'b', status: 'queued', payload: {} }];
    const { document, queueAPI } = await openQueueWindow(jobs);
    queueAPI.reorderJob.mockImplementation(async (id, index) => {
      const [job] = jobs.splice(jobs.findIndex(item => item.id === id), 1);
      jobs.splice(index, 0, job);
      queueAPI.getAll.mockResolvedValue(snapshot(jobs));
      return true;
    });
    const card = document.querySelector('[data-job-id="b"]');
    const up = card.querySelector('[data-action="move-up"]');
    expect(up?.tagName).toBe('BUTTON');
    expect(up.textContent).toContain('上移');
    expect(card.querySelector('[data-action="move-down"]').disabled).toBe(true);
    up.focus(); up.click();
    await vi.waitFor(() => expect(queueAPI.reorderJob).toHaveBeenCalledExactlyOnceWith('b', 1));
    await settle(document);
    expect([...document.querySelectorAll('#unfinishedJobList .job')].map(node => node.dataset.jobId)).toEqual(['running', 'b', 'a', 'failed']);
    expect(document.activeElement.closest('.job')?.dataset.jobId).toBe('b');
    expect(document.activeElement.disabled).toBe(false);
    expect(document.querySelector('[data-job-id="b"] [data-action="move-up"]').disabled).toBe(true);
  });

  it('排序拒絕留在原工作顯示原因，等待時不能重送', async () => {
    const { document, queueAPI } = await openQueueWindow([{ id: 'a', status: 'queued', payload: {} }, { id: 'b', status: 'queued', payload: {} }]);
    let reject;
    queueAPI.reorderJob.mockImplementation(() => new Promise((resolve, fail) => { reject = fail; }));
    const up = document.querySelector('[data-job-id="b"] [data-action="move-up"]');
    expect(up).not.toBeNull();
    up.click(); up.click();
    expect(queueAPI.reorderJob).toHaveBeenCalledOnce();
    expect(up.disabled).toBe(true);
    reject(new Error('佇列儲存失敗'));
    await vi.waitFor(() => expect(document.querySelector('[data-job-id="b"] [role="status"]').textContent).toContain('佇列儲存失敗'));
    expect(up.disabled).toBe(false);
  });

  it.each(['h264', 'prores'])('%s 工作直接顯示實際交付影格率', async format => {
    const { document } = await openQueueWindow([{ id: 'fps', status: 'queued', payload: { format, fps: 23.976, width: 1920, height: 1080 } }]);
    expect(document.querySelector('.job-chip--spec').textContent).toContain('23.976 fps');
  });

  it('編輯佇列 MP3 碼率即取得新大小，較慢的舊回應不能蓋回去', async () => {
    const { document, queueAPI } = await openQueueWindow([{ id: 'audio', status: 'queued',
      payload: { format: 'mp3', duration: 60, sizeLabel: '預估約 2.4 MB' } }]);
    document.querySelector('[data-action="edit"]').click();
    const select = document.querySelector('[data-f="mp3Kbps"]');
    const output = document.querySelector('[data-estimate]');
    expect(output.textContent).toBe('預估約 2.4 MB');
    let older;
    queueAPI.estimateSize.mockImplementationOnce(() => new Promise(resolve => { older = resolve; }))
      .mockResolvedValueOnce('預估約 960 kB');
    for (const rate of ['192', '128']) {
      select.value = rate;
      select.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
    }
    expect(queueAPI.estimateSize).toHaveBeenLastCalledWith('audio', expect.objectContaining({ format: 'mp3', mp3Kbps: 128 }));
    await settle(document);
    older('預估約 1.4 MB');
    await settle(document);
    expect(output.textContent).toBe('預估約 960 kB');
  });

  it('進度更新與排序變動保留同一失敗詳情及真實鍵盤焦點，其他進度仍更新', async () => {
    const { document, queueAPI } = await openQueueWindow([running, failed]);
    const card = document.querySelector('[data-job-id="failed"]');
    const detail = card.querySelector('details');
    detail.open = true;
    const button = card.querySelector('[data-action="copy-error"]');
    button.focus();
    for (const jobs of [[{ ...running, pct: 35 }, structuredClone(failed)], [structuredClone(failed), { ...running, pct: 70 }]]) {
      queueAPI.getAll.mockResolvedValue(snapshot(jobs));
      queueAPI.onUpdate.mock.calls[0][0]();
      await settle(document);
      expect(document.querySelector('[data-job-id="failed"]') === card).toBe(true);
      expect(detail.open).toBe(true);
      expect(document.activeElement === button).toBe(true);
      expect(document.querySelector('[data-job-id="running"] [role="progressbar"]').getAttribute('aria-valuenow')).toBe(jobs.find(job => job.id === 'running').pct.toFixed(1));
    }
    expect([...document.querySelectorAll('#unfinishedJobList .job')].map(card => card.dataset.jobId)).toEqual(['failed', 'running']);
    button.click();
    await vi.waitFor(() => expect(button.textContent).toBe('已複製！'));
    expect(document.defaultView.navigator.clipboard.writeText).toHaveBeenCalledWith(failed.errorMsg);
  });

  it('執行進度更新不重建正在查看的完成紀錄或移走焦點', async () => {
    const done = { id: 'done', status: 'done', payload: { outPath: 'C:/out/complete.mp4' } };
    const { document, queueAPI } = await openQueueWindow([done, running]);
    const history = document.getElementById('completedHistory');
    history.open = true;
    const button = document.querySelector('[data-job-id="done"] [data-action="show-output"]');
    button.focus();
    queueAPI.getAll.mockResolvedValue(snapshot([done, { ...running, pct: 70 }]));
    queueAPI.onUpdate.mock.calls[0][0]();
    await settle(document);
    expect(history.open).toBe(true);
    expect(document.activeElement === button).toBe(true);
    expect(button.isConnected).toBe(true);
    button.click();
    expect(queueAPI.showItemInFolder).toHaveBeenCalledWith(done.payload.outPath);
  });

  it('首次讀取失敗有可操作的重試入口，成功後顯示真實空狀態', async () => {
    const getAll = vi.fn().mockRejectedValueOnce(new Error('佇列服務沒有回應')).mockResolvedValue(snapshot([]));
    const { document, queueAPI } = await openQueueWindow([], { getAll });
    const notice = document.getElementById('queueLoadError');
    expect(notice?.hidden).toBe(false);
    expect(document.defaultView.getComputedStyle(notice).display).not.toBe('none');
    expect(notice.textContent).toContain('無法讀取匯出佇列');
    expect(document.getElementById('activeCount').textContent).toBe('—');
    expect(document.getElementById('pauseToggleBtn').disabled).toBe(true);
    expect(document.getElementById('concurrencySel').disabled).toBe(true);
    expect(document.getElementById('unfinishedJobList').textContent).not.toContain('目前沒有匯出工作');
    const retry = document.getElementById('reloadQueueBtn');
    retry.focus();
    retry.click();
    await vi.waitFor(() => expect(notice.hidden).toBe(true));
    expect(document.defaultView.getComputedStyle(notice).display).toBe('none');
    expect(queueAPI.getAll).toHaveBeenCalledTimes(2);
    expect(document.getElementById('unfinishedJobList').textContent).toContain('目前沒有匯出工作');
    expect(document.getElementById('activeCount').textContent).toBe('0');
    expect(document.getElementById('pauseToggleBtn').disabled).toBe(false);
    expect(document.getElementById('concurrencySel').disabled).toBe(false);
    expect(document.activeElement).toBe(document.getElementById('unfinishedHeading'));
  });

  it('更新讀取失敗保留工作與焦點，純文字錯誤可重試且等待期間禁止重複點擊', async () => {
    const { document, queueAPI } = await openQueueWindow([failed, running]);
    const card = document.querySelector('[data-job-id="failed"]');
    card.querySelector('details').open = true;
    const copy = card.querySelector('[data-action="copy-error"]');
    copy.focus();
    queueAPI.getAll.mockRejectedValueOnce(new Error('連線 <img id="queue-load-injected"> 中斷'));
    queueAPI.onUpdate.mock.calls[0][0]();
    await settle(document);
    const notice = document.getElementById('queueLoadError');
    expect(notice?.hidden).toBe(false);
    expect(notice.textContent).toContain('仍顯示上次讀取的狀態');
    expect(notice.textContent).toContain('連線 <img id="queue-load-injected"> 中斷');
    expect(document.getElementById('queue-load-injected')).toBeNull();
    expect(document.activeElement).toBe(copy);
    expect(document.querySelector('[data-job-id="failed"]')).toBe(card);
    expect(card.querySelector('details').open).toBe(true);
    let finish;
    queueAPI.getAll.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const retry = document.getElementById('reloadQueueBtn');
    retry.click(); retry.click();
    expect(queueAPI.getAll).toHaveBeenCalledTimes(3);
    expect(retry.disabled).toBe(true);
    expect(retry.textContent).toContain('重新讀取中');
    expect(document.getElementById('queueBoard').getAttribute('aria-busy')).toBe('true');
    finish(snapshot([failed, { ...running, pct: 90 }]));
    await vi.waitFor(() => expect(notice.hidden).toBe(true));
    expect(retry.disabled).toBe(false);
    expect(document.getElementById('queueBoard').getAttribute('aria-busy')).toBe('false');
    expect(document.activeElement).toBe(copy);
    expect(document.querySelector('[data-job-id="running"] .job-status').textContent).toContain('90.0%');
  });

  it.each(['success', 'failure'])('較舊讀取的 %s 不覆蓋較新結果或重新顯示錯誤', async outcome => {
    const { document, queueAPI } = await openQueueWindow([running]);
    let finish, fail;
    queueAPI.getAll.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    queueAPI.onUpdate.mock.calls[0][0]();
    queueAPI.getAll.mockResolvedValueOnce(snapshot([{ ...running, pct: 90 }]));
    queueAPI.onUpdate.mock.calls[0][0]();
    await settle(document);
    if (outcome === 'success') finish(snapshot([{ ...running, pct: 20 }]));
    else fail(new Error('過期讀取錯誤'));
    await settle(document);
    expect(document.querySelector('.job-status').textContent).toContain('90.0%');
    expect(document.getElementById('queueLoadError')?.hidden).toBe(true);
  });

  it('較新讀取失敗後舊成功不能收起錯誤，重試再失敗仍可繼續操作', async () => {
    const { document, queueAPI } = await openQueueWindow([running]);
    let finish;
    queueAPI.getAll.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    queueAPI.onUpdate.mock.calls[0][0]();
    queueAPI.getAll.mockRejectedValueOnce(new Error('本次讀取失敗'));
    queueAPI.onUpdate.mock.calls[0][0]();
    await settle(document);
    finish(snapshot([{ ...running, pct: 70 }]));
    await settle(document);
    const notice = document.getElementById('queueLoadError');
    expect(document.defaultView.getComputedStyle(notice).display).not.toBe('none');
    expect(notice.textContent).toContain('本次讀取失敗');
    expect(document.querySelector('.job-status').textContent).toContain('10.0%');
    queueAPI.getAll.mockRejectedValueOnce(new Error('暫時無法重新讀取'));
    const retry = document.getElementById('reloadQueueBtn');
    retry.focus(); retry.click();
    await vi.waitFor(() => expect(retry.disabled).toBe(false));
    expect(document.activeElement === retry).toBe(true);
    expect(notice.textContent).toContain('暫時無法重新讀取');
    expect(document.querySelector('.job-status').textContent).toContain('10.0%');
  });

  it('視窗關閉後的讀取失敗不新增錯誤介面', async () => {
    const { document, queueAPI } = await openQueueWindow([running]);
    let fail;
    queueAPI.getAll.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    queueAPI.onUpdate.mock.calls[0][0]();
    document.defaultView.dispatchEvent(new document.defaultView.Event('pagehide'));
    fail(new Error('已關閉視窗的錯誤'));
    await settle(document);
    expect(document.getElementById('queueLoadError')?.hidden).toBe(true);
    expect(document.body.textContent).not.toContain('已關閉視窗的錯誤');
  });
});

it('暫停後續工作明示目前轉碼繼續，按鈕只切換排程而不停止工作', async () => {
  const jobs=[{id:'running',status:'running',pct:25,payload:{outPath:'C:/out/a.mp4'}}];
  const {document,queueAPI}=await openQueueWindow(jobs);
  const button=document.getElementById('pauseToggleBtn');
  expect(button.textContent).toBe('暫停後續工作');
  expect(button.title).toContain('正在執行的工作會繼續');
  queueAPI.getAll.mockResolvedValue({jobs,isPaused:true,concurrency:1});
  button.click();
  await vi.waitFor(()=>expect(button.textContent).toBe('繼續後續工作'));
  expect(queueAPI.setPause).toHaveBeenCalledWith(true);
  expect(document.getElementById('queuePauseHint').textContent).toContain('目前工作會繼續完成');
  expect(document.getElementById('queuePauseHint').hidden).toBe(false);
  expect(document.querySelector('.job-status').textContent).toContain('執行中');
  expect(queueAPI.stopJob).not.toHaveBeenCalled();
});

it('佇列顯示每份 frozen 音訊摘要，完成紀錄也可核對，舊紀錄不猜聲道', async () => {
  const payload={outPath:'C:/out/stereo.mov',format:'prores',audioPlan:{
    projectBusOrder:['b1','b2','b3','b4','b5','b6','b7','b8'],
    buses:[{id:'b8'},{id:'b7'}],streams:[{layout:'stereo',busIds:['b7','b8'],name:'FM <img id="injected-audio">'}],
  }};
  const queued={id:'stereo',status:'queued',payload:{...payload,audioSummary:queueStore.QueueHistory.audioSummary(payload)}};
  const done=queueStore.QueueHistory.toEntry({id:'complete',status:'done',payload:{...payload,format:'wav'}});
  const {document}=await openQueueWindow([queued,done,{id:'legacy',status:'done',payload:{outPath:'C:/old.mov'}}]);
  expect(document.querySelector('[data-job-id="stereo"] .job-audio').textContent).toContain('左 ← A7、右 ← A8');
  expect(document.querySelector('[data-job-id="complete"] .job-audio').textContent).toContain('Stereo WAV · 左 ← A8、右 ← A7');
  expect(document.querySelector('[data-job-id="legacy"] .job-audio').textContent).toContain('未記錄聲道對應');
  expect(document.getElementById('injected-audio')).toBeNull();
});

describe('佇列原輸出目錄重新授權', () => {
  const legacy = { id: 'legacy', attempt: 1, status: 'failed', errorMsg: '輸出位置未經授權',
    payload: { outPath: 'C:/out/原交付.mp4' } };
  const feedback = document => document.querySelector('[data-job-id="legacy"] .job-retry-feedback')?.textContent || '';
  const update = async (queueAPI, jobs) => {
    const calls = queueAPI.getAll.mock.calls.length;
    queueAPI.getAll.mockResolvedValue({ jobs, concurrency: 1, isPaused: false });
    queueAPI.onUpdate.mock.calls[0][0]();
    await vi.waitFor(() => expect(queueAPI.getAll).toHaveBeenCalledTimes(calls + 1));
    await Promise.resolve();
  };

  it('sandbox 重新確認輸出只傳工作 id', async () => {
    let api;
    const invoke = vi.fn().mockResolvedValue({ status: 'cancelled' });
    vm.runInNewContext(readFileSync(new URL('../electron/queue-preload.js', import.meta.url), 'utf8'), {
      require: () => ({ contextBridge: { exposeInMainWorld: (_key, value) => { api = value; } }, ipcRenderer: { invoke } }),
    });
    await api.retryWithOutputConfirmation('legacy', 'C:/untrusted.mp4');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('queue:retryWithOutputConfirmation', 'legacy');
  });

  it.each(['failed', 'stopped', 'queued', 'running', 'done', 'missing-source'])('只有缺少目的地證據的 failed/stopped 工作顯示確認按鈕：%s', async status => {
    const { document } = await openQueueWindow([
      { ...legacy, id: 'old', status },
      { ...legacy, id: 'confirmed', status, outputAuthority: { destinationEvidence: { version:1, identity:null } } },
    ]);
    expect(!!document.querySelector('[data-job-id="old"] [data-action="retry-confirm-output"]'))
      .toBe(status === 'failed' || status === 'stopped');
    expect(document.querySelector('[data-job-id="confirmed"] [data-action="retry-confirm-output"]')).toBeNull();
  });

  it('舊版既有目的檔及損壞證據須重新確認，完整證據與原本不存在的目的檔可沿用', async () => {
    const identity = ['1','2','3','4','5','6'];
    const rows = [
      ['old-existing',{version:1,identity}],
      ['invalid',{version:2,identity,sha256:'invalid'}],
      ['current',{version:2,identity,sha256:'a'.repeat(64)}],
      ['absent',{version:1,identity:null}],
    ].map(([id,destinationEvidence]) => ({...legacy,id,outputAuthority:{destinationEvidence}}));
    const {document} = await openQueueWindow(rows);
    for (const id of ['old-existing','invalid'])
      expect(document.querySelector(`[data-job-id="${id}"] [data-action="retry-confirm-output"]`)).not.toBeNull();
    for (const id of ['current','absent'])
      expect(document.querySelector(`[data-job-id="${id}"] [data-action="retry-confirm-output"]`)).toBeNull();
  });

  it.each(['cancelled', 'failed'])('確認輸出 %s 後以純文字顯示結果並重新啟用按鈕', async status => {
    const { document, queueAPI } = await openQueueWindow([legacy]);
    const message = '結果 <img id="retry-confirm-injected">';
    queueAPI.retryWithOutputConfirmation.mockResolvedValue({ status, message });
    document.querySelector('[data-action="retry-confirm-output"]').click();
    await vi.waitFor(() => expect(feedback(document)).toBe(message));
    expect(document.getElementById('retry-confirm-injected')).toBeNull();
    expect(document.querySelector('[data-action="retry-confirm-output"]').disabled).toBe(false);
    expect(queueAPI.retryWithOutputConfirmation).toHaveBeenCalledExactlyOnceWith('legacy');
  });

  it('重新確認成功後更新工作狀態', async () => {
    const { document, queueAPI } = await openQueueWindow([legacy]);
    queueAPI.getAll.mockResolvedValue({ jobs: [{ ...legacy, attempt: 2, status: 'queued' }], concurrency: 1 });
    document.querySelector('[data-action="retry-confirm-output"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-job-id="legacy"]').dataset.status).toBe('queued'));
    expect(queueAPI.retryWithOutputConfirmation).toHaveBeenCalledExactlyOnceWith('legacy');
  });

  it('視窗關閉後遲到的確認結果不再觸發重新載入或變更介面', async () => {
    const { document, queueAPI } = await openQueueWindow([legacy]);
    let finish;
    queueAPI.retryWithOutputConfirmation.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    document.querySelector('[data-action="retry-confirm-output"]').click();
    const count = queueAPI.getAll.mock.calls.length;
    document.defaultView.dispatchEvent(new document.defaultView.Event('pagehide'));
    finish({ status: 'retried' });
    await new Promise(resolve => document.defaultView.setTimeout(resolve, 0));
    expect(queueAPI.getAll).toHaveBeenCalledTimes(count);
    expect(feedback(document)).toContain('請重新確認');
  });

  it('重新繪製後目的地證據已改變時，舊確認結果不可作用於新工作', async () => {
    const { document, queueAPI } = await openQueueWindow([legacy]);
    let finish;
    queueAPI.retryWithOutputConfirmation.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    document.querySelector('[data-action="retry-confirm-output"]').click();
    await update(queueAPI, [{ ...legacy, outputAuthority: { destinationEvidence: { version:1, identity:null } } }]);
    finish({ status: 'failed', message: '已過期的錯誤' });
    await new Promise(resolve => document.defaultView.setTimeout(resolve, 0));
    expect(feedback(document)).toBe('');
    expect(document.querySelector('[data-action="retry-confirm-output"]')).toBeNull();
  });

  it('sandbox bridge 只傳工作身分，不接受 renderer 指定替代輸出路徑', async () => {
    let api;
    const invoke = vi.fn().mockResolvedValue({ status: 'cancelled', message: '已取消' });
    vm.runInNewContext(readFileSync(new URL('../electron/queue-preload.js', import.meta.url), 'utf8'), {
      require: name => {
        expect(name).toBe('electron');
        return { contextBridge: { exposeInMainWorld: (key, value) => { if (key === 'queueAPI') api = value; } },
          ipcRenderer: { invoke } };
      },
    });
    expect(typeof api.retryWithOutputDirectory).toBe('function');
    expect(await api.retryWithOutputDirectory('legacy', 'C:/untrusted/other.mp4')).toEqual({ status: 'cancelled', message: '已取消' });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('queue:retryWithOutputDirectory', 'legacy');
  });

  it.each(['failed', 'missing-source', 'stopped'])('主工作區沒有素材時仍可從 %s 工作選取原資料夾並重試', async status => {
    const { document, queueAPI } = await openQueueWindow([{ ...legacy, status }]);
    const button = document.querySelector('[data-action="retry-directory"]');
    expect(button).not.toBeNull();
    expect(button.textContent).toContain('原輸出資料夾');
    queueAPI.getAll.mockResolvedValue({ jobs: [{ ...legacy, attempt: 2, status: 'queued' }], concurrency: 1 });
    button.click();
    await vi.waitFor(() => expect(document.querySelector('[data-job-id="legacy"]').dataset.status).toBe('queued'));
    expect(queueAPI.retryWithOutputDirectory).toHaveBeenCalledExactlyOnceWith('legacy');
    expect(queueAPI.retryJob).not.toHaveBeenCalled();
    expect(queueAPI.showMainWindow).not.toHaveBeenCalled();
    expect(queueAPI.clearJob).not.toHaveBeenCalled();
  });

  it('普通重試被拒絕時顯示恢復方法，保留原始錯誤和工作', async () => {
    const { document, queueAPI } = await openQueueWindow([legacy]);
    queueAPI.retryJob.mockResolvedValue(false);
    document.querySelector('[data-action="retry"]').click();
    await vi.waitFor(() => expect(feedback(document)).toContain('原輸出資料夾'));
    expect(document.querySelector('.error-detail').textContent).toBe(legacy.errorMsg);
    expect(queueAPI.clearJob).not.toHaveBeenCalled();
    expect(document.querySelector('[data-action="retry-directory"]').disabled).toBe(false);
  });

  it('選擇期間其他工作更新仍保持互斥，取消後原工作可再操作', async () => {
    const other = { id: 'other', status: 'running', payload: { outPath: 'C:/out/other.mp4' } };
    const { document, queueAPI } = await openQueueWindow([legacy, other]);
    let finish;
    queueAPI.retryWithOutputDirectory.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    document.querySelector('[data-action="retry-directory"]').click();
    expect(feedback(document)).toContain('請選擇');
    await update(queueAPI, [legacy, { ...other, pct: 50 }]);
    const row = document.querySelector('[data-job-id="legacy"]');
    for (const action of ['retry', 'retry-directory', 'clear']) {
      const button = row.querySelector(`[data-action="${action}"]`);
      expect(button.disabled).toBe(true);
      button.click();
    }
    expect(document.querySelector('[data-job-id="other"] [data-action="stop"]').disabled).toBe(false);
    expect(queueAPI.retryWithOutputDirectory).toHaveBeenCalledTimes(1);
    expect(queueAPI.retryJob).not.toHaveBeenCalled();
    expect(queueAPI.clearJob).not.toHaveBeenCalled();
    finish({ status: 'cancelled' });
    await vi.waitFor(() => expect(feedback(document)).toContain('已取消選擇'));
    expect(document.querySelector('[data-job-id="legacy"] .job-title').title).toBe('原交付.mp4');
    expect(document.querySelector('.error-detail').textContent).toBe(legacy.errorMsg);
    expect(row.querySelector('[data-action="retry-directory"]').disabled).toBe(false);
    queueAPI.retryWithOutputDirectory.mockResolvedValue({ status: 'cancelled', message: '再次取消' });
    row.querySelector('[data-action="retry-directory"]').click();
    await vi.waitFor(() => expect(feedback(document)).toBe('再次取消'));
    expect(queueAPI.retryWithOutputDirectory).toHaveBeenCalledTimes(2);
  });

  it('重新選到其他目錄的失敗內容以純文字顯示並保留重試機會', async () => {
    const { document, queueAPI } = await openQueueWindow([legacy]);
    const message = '請選擇原資料夾 C:/out，無法改為 <img id="injected-retry">';
    queueAPI.retryWithOutputDirectory.mockResolvedValue({ status: 'failed', message });
    document.querySelector('[data-action="retry-directory"]').click();
    await vi.waitFor(() => expect(feedback(document)).toBe(message));
    expect(document.getElementById('injected-retry')).toBeNull();
    expect(document.querySelector('[data-action="retry-directory"]').disabled).toBe(false);
    expect(queueAPI.retryJob).not.toHaveBeenCalled();
  });

  it.each(['retry', 'retry-directory'])('%s bridge 拒絕有明確回饋且解除等待', async action => {
    const { document, queueAPI } = await openQueueWindow([legacy]);
    const invoke = action === 'retry' ? queueAPI.retryJob : queueAPI.retryWithOutputDirectory;
    invoke.mockRejectedValue(new Error('無法開啟資料夾選擇器'));
    document.querySelector(`[data-action="${action}"]`).click();
    await vi.waitFor(() => expect(feedback(document)).toContain('無法開啟資料夾選擇器'));
    expect(document.querySelector(`[data-action="${action}"]`).disabled).toBe(false);
    expect(document.querySelector('.error-detail').textContent).toBe(legacy.errorMsg);
  });

  it.each(['failed', 'cancelled', 'reject'])('較新 attempt 不接收舊選擇的 %s 結果', async result => {
    const { document, queueAPI } = await openQueueWindow([legacy]);
    let finish, fail;
    queueAPI.retryWithOutputDirectory.mockImplementation(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    document.querySelector('[data-action="retry-directory"]').click();
    await update(queueAPI, [{ ...legacy, attempt: 2, errorMsg: '較新的失敗原因' }]);
    if (result === 'reject') fail(new Error('舊選擇失敗'));
    else finish({ status: result, message: '舊選擇結果' });
    await new Promise(resolve => document.defaultView.setTimeout(resolve, 0));
    expect(feedback(document)).toBe('');
    expect(document.querySelector('.error-detail').textContent).toBe('較新的失敗原因');
    expect(document.querySelector('[data-action="retry-directory"]').disabled).toBe(false);
    expect(queueAPI.retryJob).not.toHaveBeenCalled();
  });

  it('其他工作正在更改格式時，授權結果仍可見且不打斷該草稿', async () => {
    const other = { id: 'other', status: 'queued', payload: { format: 'h264', outPath: 'C:/out/other.mp4' } };
    const { document, queueAPI } = await openQueueWindow([legacy, other]);
    document.querySelector('[data-job-id="other"] [data-action="edit"]').click();
    const input = document.querySelector('.job-editor [data-f="kbps"]');
    input.value = '12345';
    queueAPI.retryWithOutputDirectory.mockResolvedValue({ status: 'cancelled' });
    document.querySelector('[data-action="retry-directory"]').click();
    await vi.waitFor(() => expect(feedback(document)).toContain('已取消選擇'));
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe('12345');
  });

  it('等待、執行中與已完成項目不提供重新授權重試', async () => {
    const { document } = await openQueueWindow(['queued', 'running', 'done'].map(status => ({ ...legacy, id: status, status })));
    expect(document.querySelector('[data-action="retry-directory"]')).toBeNull();
  });
});

describe('匯出佇列監控緊湊工作區', () => {
  it.each([23.976, 29.97, 59.94])('長片 %s FPS 的輸出時長與 canonical 時碼一致', async fps => {
    const duration = 21600;
    const { document } = await openQueueWindow([{ id: 'long', status: 'queued', payload: { outPath: 'C:/out/long.mp4', duration, fps } }]);
    expect(document.querySelector('[data-job-id="long"] .job-duration b').textContent).toBe(secToEncore(duration, fps));
  });

  it('原工作開始執行時撤銷editor，立即呈現完成更新且舊儲存按鈕不能送出', async () => {
    const queued = { id: 'editing', status: 'queued', payload: { format: 'h264', outPath: 'C:/out/a.mp4' } };
    const running = { id: 'running', status: 'running', etaS: null, payload: { outPath: 'C:/out/b.mp4' } };
    const { document, queueAPI } = await openQueueWindow([queued, running]);
    document.querySelector('[data-job-id="editing"] [data-action="edit"]').click();
    const oldEditor = document.querySelector('.job-editor');
    const oldSave = oldEditor.querySelector('[data-f="save"]');
    queueAPI.getAll.mockResolvedValue({ jobs: [{ ...queued, status: 'running' }, { ...running, status: 'done' }], concurrency: 1 });
    queueAPI.onUpdate.mock.calls[0][0]();
    await vi.waitFor(() => expect(queueAPI.getAll).toHaveBeenCalledTimes(2));
    // queue.html owns a separate realm: allow its awaited getAll result to settle.
    await new Promise(resolve => document.defaultView.setTimeout(resolve, 0));
    expect(document.querySelector('[data-job-id="running"]').dataset.status).toBe('done');
    expect(oldEditor.isConnected).toBe(false);
    expect(document.querySelector('.job-editor')).toBeNull();
    oldSave.click();
    expect(queueAPI.updateDelivery).not.toHaveBeenCalled();
    expect(document.querySelector('[data-job-id="editing"]').draggable).toBe(false);
    expect(document.getElementById('completedCount').textContent).toBe('1');
    expect(document.getElementById('clearCompletedBtn').disabled).toBe(false);
  });

  it('編輯等待工作時其他進度與完成摘要即時更新，草稿節點、焦點及取消保持正確', async () => {
    const queued = { id: 'editing', status: 'queued', payload: { format: 'h264', outPath: 'C:/out/a.mp4', videoKbps: 8000 } };
    const running = { id: 'running', status: 'running', pct: 10, payload: { outPath: 'C:/out/b.mp4' } };
    const { document, queueAPI } = await openQueueWindow([queued, running]);
    document.querySelector('[data-job-id="editing"] [data-action="edit"]').click();
    const editor = document.querySelector('.job-editor'), input = editor.querySelector('[data-f="kbps"]');
    input.value = '9000'; input.focus();
    const update = async job => {
      queueAPI.getAll.mockResolvedValue({ jobs: [queued, job], concurrency: 1, isPaused: false });
      queueAPI.onUpdate.mock.calls[0][0]();
      await new Promise(resolve => document.defaultView.setTimeout(resolve, 0));
    };
    await update({ ...running, pct: 55 });
    expect(document.querySelector('[data-job-id="running"] .job-status').textContent).toContain('55.0%');
    expect(document.querySelector('[data-job-id="running"] [role="progressbar"]').getAttribute('aria-valuenow')).toBe('55.0');
    expect(document.querySelector('.job-editor')).toBe(editor);
    expect(document.activeElement).toBe(input); expect(input.value).toBe('9000');
    await update({ ...running, status: 'done', pct: 100 });
    expect(document.getElementById('activeCount').textContent).toBe('0');
    expect(document.getElementById('completedSummaryCount').textContent).toBe('1');
    expect(document.getElementById('queueWarning').hidden).toBe(true);
    expect(document.querySelector('.job-editor')).toBe(editor);
    expect(document.activeElement).toBe(input); expect(input.value).toBe('9000');
    editor.querySelector('[data-f="cancel"]').click();
    expect(queueAPI.updateDelivery).not.toHaveBeenCalled();
    expect(document.querySelector('[data-job-id="editing"]').draggable).toBe(true);
    document.querySelector('[data-job-id="editing"] [data-action="edit"]').click();
    expect(document.querySelector('.job-editor [data-f="kbps"]').value).toBe('8000');
  });

  it('其他進度更新後仍保存目前格式草稿，不回寫開窗時的舊設定', async () => {
    const queued = { id: 'editing', status: 'queued', payload: { format: 'h264', outPath: 'C:/out/a.mp4', videoKbps: 8000 } };
    const running = { id: 'running', status: 'running', pct: 10, payload: { outPath: 'C:/out/b.mp4' } };
    const { document, queueAPI } = await openQueueWindow([queued, running]);
    document.querySelector('[data-job-id="editing"] [data-action="edit"]').click();
    const editor = document.querySelector('.job-editor');
    editor.querySelector('[data-f="res"]').value = '720';
    editor.querySelector('[data-f="kbps"]').value = '9000';
    queueAPI.getAll.mockResolvedValue({ jobs: [queued, { ...running, pct: 55 }], concurrency: 1 });
    queueAPI.onUpdate.mock.calls[0][0]();
    await new Promise(resolve => document.defaultView.setTimeout(resolve, 0));
    expect(document.querySelector('[data-job-id="running"] .job-status').textContent).toContain('55.0%');
    queueAPI.getAll.mockResolvedValue({ jobs: [{ ...queued, payload: { ...queued.payload, videoKbps: 9000, targetH: 720 } }, running], concurrency: 1 });
    editor.querySelector('[data-f="save"]').click();
    await vi.waitFor(() => expect(document.querySelector('.job-editor')).toBeNull());
    expect(queueAPI.updateDelivery).toHaveBeenCalledExactlyOnceWith('editing', { format: 'h264', targetH: 720, kbps: 9000, burnTimecode: false });
    document.querySelector('[data-job-id="editing"] [data-action="edit"]').click();
    expect(document.querySelector('.job-editor [data-f="kbps"]').value).toBe('9000');
  });

  it.each(['stopped', 'removed'])('編輯中的工作變成 %s 時立即移除草稿，舊節點不能修改工作', async status => {
    const queued = { id: 'editing', status: 'queued', payload: { format: 'h264', outPath: 'C:/out/a.mp4' } };
    const { document, queueAPI } = await openQueueWindow([queued]);
    document.querySelector('[data-action="edit"]').click();
    const editor = document.querySelector('.job-editor'), oldSave = editor.querySelector('[data-f="save"]');
    queueAPI.getAll.mockResolvedValue({ jobs: status === 'removed' ? [] : [{ ...queued, status }], concurrency: 1 });
    queueAPI.onUpdate.mock.calls[0][0]();
    await new Promise(resolve => document.defaultView.setTimeout(resolve, 0));
    expect(editor.isConnected).toBe(false); expect(document.querySelector('.job-editor')).toBeNull();
    oldSave.click(); expect(queueAPI.updateDelivery).not.toHaveBeenCalled();
    expect(document.querySelector('[data-job-id="editing"]')?.dataset.status).toBe(status === 'removed' ? undefined : status);
  });

  it('多份草稿與工作重排更新保留各自欄位，不移走目前有焦點的editor', async () => {
    const first = { id: 'first', status: 'queued', payload: { format: 'h264', outPath: 'C:/out/a.mp4' } };
    const second = { id: 'second', status: 'queued', payload: { format: 'h264', outPath: 'C:/out/b.mp4' } };
    const { document, queueAPI } = await openQueueWindow([first, second]);
    document.querySelector('[data-job-id="first"] [data-action="edit"]').click();
    document.querySelector('[data-job-id="second"] [data-action="edit"]').click();
    const firstInput = document.querySelector('[data-job-id="first"] [data-f="kbps"]');
    const secondInput = document.querySelector('[data-job-id="second"] [data-f="kbps"]');
    firstInput.value = '9000'; secondInput.value = '12000'; secondInput.focus();
    queueAPI.getAll.mockResolvedValue({ jobs: [second, first], concurrency: 1 });
    queueAPI.onUpdate.mock.calls[0][0]();
    await new Promise(resolve => document.defaultView.setTimeout(resolve, 0));
    expect([...document.querySelectorAll('#unfinishedJobList .job')].map(card => card.dataset.jobId)).toEqual(['second', 'first']);
    expect(document.activeElement).toBe(secondInput);
    expect(firstInput.isConnected).toBe(true); expect(firstInput.value).toBe('9000'); expect(secondInput.value).toBe('12000');
  });

  it.each([null, undefined, NaN, Infinity, -1])('未知ETA %s 顯示估算中，實際零秒仍正確顯示', async etaS => {
    const { document } = await openQueueWindow([
      { id: 'unknown', status: 'running', elapsedMs: 1000, etaS, payload: {} },
      { id: 'zero', status: 'running', elapsedMs: 1000, etaS: 0, payload: {} },
    ]);
    const timing = document.querySelector('[data-job-id="unknown"] .job-timing').textContent;
    expect(timing).toContain('估算中');
    expect(timing).not.toContain('剩 00:00');
    const zero = document.querySelector('[data-job-id="zero"] .job-timing').textContent;
    expect(zero).toContain('剩 00:00');
    expect(zero).toContain('預計 00:01');
  });

  it('複製錯誤等待clipboard後仍有正確按鈕owner與成功回饋', async () => {
    const { document } = await openQueueWindow([{ id: 'failed', status: 'failed', errorMsg: 'encoder failed', payload: { outPath: 'C:/out/a.mp4' } }]);
    let finish;
    const clipboard = document.defaultView.navigator.clipboard.writeText;
    clipboard.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const button = document.querySelector('[data-action="copy-error"]');
    button.click();
    expect(button.disabled).toBe(true);
    expect(clipboard).toHaveBeenCalledWith('encoder failed');
    finish();
    await vi.waitFor(() => expect(button.textContent).toBe('已複製！'));
    expect(button.disabled).toBe(false);
  });

  it('clipboard拒絕時在原按鈕提供重試回饋，不留下unhandled rejection', async () => {
    const { document } = await openQueueWindow([{ id: 'failed', status: 'failed', errorMsg: 'failed', payload: {} }]);
    document.defaultView.navigator.clipboard.writeText.mockRejectedValue(new Error('clipboard denied'));
    const button = document.querySelector('[data-action="copy-error"]');
    button.click();
    await vi.waitFor(() => expect(button.textContent).toBe('複製失敗，請重試'));
    expect(button.disabled).toBe(false);
  });

  it('clipboard等待期間新attempt不讓舊回應更動新card', async () => {
    const { document, queueAPI } = await openQueueWindow([{ id: 'failed', status: 'failed', errorMsg: 'failed', payload: {} }]);
    let finish;
    document.defaultView.navigator.clipboard.writeText.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const old = document.querySelector('[data-action="copy-error"]');
    old.click();
    queueAPI.getAll.mockResolvedValue({ jobs: [{ id: 'failed', attempt: 2, status: 'failed', errorMsg: '新的失敗', payload: {} }], concurrency: 1 });
    queueAPI.onUpdate.mock.calls[0][0]();
    await vi.waitFor(() => expect(document.querySelector('[data-action="copy-error"]')).not.toBe(old));
    const fresh = document.querySelector('[data-action="copy-error"]');
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(fresh.textContent).toBe('複製錯誤');
    expect(fresh.disabled).toBe(false);
  });

  it.each([
    ['airline-exw', '航空-exW-H264-500K (立體聲)', 640, 360, 500],
    ['airline-dmpes', '航空-DMPES-H264-1.5M (立體聲)', 720, 480, 1500],
    ['airline-dmpes-4m', '航空-DMPES-H264-4M (立體聲)', 720, 480, 4000],
  ])('%s 顯示 MPG 完成並可檢視自動合成及鎖定規格', async (format, label, width, height, videoKbps) => {
    const payload = { format, width, height, fps: 29.97, targetH: height, videoKbps, outPath: 'C:\\out\\flight.mpg' };
    const { document, queueAPI } = await openQueueWindow([
      { id: 'done-air', status: 'done', payload },
      { id: 'queued-air', status: 'queued', payload: { ...payload, outPath: 'C:\\out\\next.mpg' } },
    ]);
    expect(document.querySelector('[data-job-id="done-air"] .job-status').textContent.trim()).toBe('完成');
    expect(document.querySelector('[data-job-id="done-air"] .job-chip--spec').textContent)
      .toBe(`${label} / ${width} x ${height} px / 29.97 fps / ${videoKbps} kbps`);
    expect(document.querySelector('[data-job-id="done-air"] .job-chip--output').textContent)
      .toContain('自動合成 .mpg');
    expect(document.body.textContent).not.toContain('Manzanita');
    const queued = document.querySelector('[data-job-id="queued-air"]');
    queued.querySelector('[data-action="edit"]').click();
    const resolution = queued.querySelector('[data-f="res"]');
    expect(resolution.value).toBe(String(height));
    expect(resolution.disabled).toBe(true);
    expect(resolution.selectedOptions[0].textContent).toBe(`${width}×${height}p`);
    expect(queued.querySelector('[data-f="customH"]').disabled).toBe(true);
    expect(queued.querySelector('[data-preset-spec]').textContent).toContain('自動合成 .mpg');
    if (format === 'airline-dmpes') expect(queued.querySelector('[data-preset-spec]').textContent).toContain('16:9');
    queued.querySelector('[data-f="save"]').click();
    await Promise.resolve();
    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('queued-air', { format, targetH: height, burnTimecode: false });
  });

  it('歷史 ES 完成項仍標示舊版分流，不冒充已合成的 MPG', async () => {
    const { document } = await openQueueWindow([
      { id: 'old-air', status: 'done', payload: { format: 'airline-dmpes', outPath: 'C:\\out\\flight.h264' } },
    ]);
    expect(document.querySelector('[data-job-id="old-air"] .job-status').textContent).toContain('舊版分流完成');
    expect(document.querySelector('[data-job-id="old-air"] .job-chip--output').textContent).toContain('請從交付清單重送');
  });

  it('把未完成工作集中至主要工作區，完成紀錄採收合區塊', async () => {
    const jobs = [
      {
        id: 'done-1',
        status: 'done',
        pct: 100,
        elapsedMs: 12000,
        completedAt: new Date(2026, 6, 28, 15, 53).getTime(),
        payload: { outPath: 'C:\\out\\完成.mp4' }
      },
      { id: 'running-1', status: 'running', pct: 36, elapsedMs: 7000, etaS: 13, payload: { outPath: 'C:\\out\\執行中.mp4' } },
      { id: 'stopping-1', status: 'stopping', pct: 36, payload: { outPath: 'C:\\out\\停止中.mp4' } },
      { id: 'queued-1', status: 'queued', pct: 0, payload: { outPath: 'C:\\out\\等待中.mp4' } },
      { id: 'failed-1', status: 'failed', errorMsg: '測試失敗', payload: { outPath: 'C:\\out\\失敗.mp4' } },
      { id: 'stopped-1', status: 'stopped', payload: { outPath: 'C:\\out\\已停止.mp4' } }
    ];

    const { document } = await openQueueWindow(jobs);
    const completed = [...document.querySelectorAll('#completedJobList .job')];
    const unfinished = [...document.querySelectorAll('#unfinishedJobList .job')];

    expect(completed.map(el => el.dataset.jobId)).toEqual(['done-1']);
    expect(unfinished.map(el => el.dataset.jobId)).toEqual([
      'running-1', 'stopping-1', 'queued-1', 'failed-1', 'stopped-1'
    ]);
    expect(document.getElementById('completedCount').textContent).toBe('1');
    expect(document.getElementById('unfinishedCount').textContent).toBe('5');
    expect(document.getElementById('activeCount').textContent).toBe('2');
    expect(document.getElementById('waitingCount').textContent).toBe('1');
    expect(document.getElementById('attentionCount').textContent).toBe('2');
    expect(document.getElementById('queueBoard').classList.contains('queue-workspace')).toBe(true);
    expect(document.getElementById('unfinishedJobList').classList.contains('job-list--active')).toBe(true);
    expect(document.getElementById('completedHistory').hidden).toBe(false);
    expect(document.getElementById('completedHistory').open).toBe(false);
    expect(document.querySelector('[data-job-id="done-1"] .job-meta')?.textContent || '')
      .toContain('完成於 7月28日 · 03:53 pm');
    expect(document.querySelector('[data-job-id="queued-1"]').classList.contains('job--compact')).toBe(true);
    expect(Boolean(document.querySelector('[data-job-id="queued-1"] .job-meta'))).toBe(false);
    expect(document.getElementById('queueWarning').hidden).toBe(false);
    expect(document.defaultView.getComputedStyle(document.getElementById('queueWarning')).display).not.toBe('none');
    expect(document.querySelector('[data-job-id="queued-1"]').getAttribute('draggable')).toBe('true');
    expect(document.querySelector('[data-job-id="stopping-1"] .job-status').textContent).toContain('停止中');
    expect(document.querySelector('[data-job-id="stopping-1"] [data-action="retry"]')).toBeNull();
  });

  it('沒有工作時只保留主要空狀態，不浪費一整塊已完成區', async () => {
    const { document } = await openQueueWindow([]);

    expect(document.querySelector('#unfinishedJobList .queue-empty')?.textContent).toContain('沒有匯出工作');
    expect(document.getElementById('completedHistory').hidden).toBe(true);
    expect(document.getElementById('activeCount').textContent).toBe('0');
    expect(document.getElementById('waitingCount').textContent).toBe('0');
    expect(document.getElementById('attentionCount').textContent).toBe('0');
    expect(document.getElementById('clearCompletedBtn').disabled).toBe(true);
    expect(document.getElementById('queueWarning').hidden).toBe(true);
    expect(document.defaultView.getComputedStyle(document.getElementById('queueWarning')).display).toBe('none');
  });

  it('每份工作都顯示送出交付時凍結的輸出時長', async () => {
    const jobs = [
      { id: 'done-1', status: 'done', payload: { outPath: 'C:\\out\\完成.mp4', duration: 20.02 } },
      { id: 'running-1', status: 'running', payload: { outPath: 'C:\\out\\執行中.mp4', duration: 3672.5 } },
      { id: 'queued-1', status: 'queued', payload: { outPath: 'C:\\out\\等待中.mp4', duration: 0.033 } },
      { id: 'legacy-1', status: 'stopped', payload: { outPath: 'C:\\out\\舊工作.mp4' } }
    ];

    const { document } = await openQueueWindow(jobs);
    const durationText = id => document.querySelector(`[data-job-id="${id}"] .job-duration`)?.textContent;

    expect(durationText('done-1')).toBe('時長 00:00:20.02');
    expect(durationText('running-1')).toBe('時長 01:01:12.5');
    expect(durationText('queued-1')).toBe('時長 00:00:00.033');
    expect(durationText('legacy-1')).toBe('時長 —');
    /* 沒有 fps 就退回 HH:MM:SS.mmm——不要假裝有影格精度。
       精確秒數保留在 title 裡，換成影格顯示之後資訊也不會消失。 */
    expect(document.querySelector('[data-job-id="done-1"] .job-duration')?.title)
      .toBe('輸出時長 00:00:20.02 · 精確 20.020 秒');
  });

  /* 時長改用剪輯慣用的 HH:MM:SS:FF（v6.1.4）。
     這是【時長】不是時間碼位置，所以不做 drop-frame 補償——DF 是為了讓 29.97 的
     時間碼位置貼回牆上時鐘，對長度沒有意義。29.97 以 30 為進位基數。 */
  it('有 fps 時，時長以 HH:MM:SS:FF 顯示', async () => {
    const jobs = [
      { id: 'j25', status: 'queued', payload: { outPath: 'C:\\out\\a.mp4', duration: 20.04, fps: 25 } },
      { id: 'j2997', status: 'queued', payload: { outPath: 'C:\\out\\b.mp4', duration: 3600, fps: 29.97 } },
      { id: 'jexact', status: 'queued', payload: { outPath: 'C:\\out\\c.mp4', duration: 2, fps: 24 } }
    ];
    const { document } = await openQueueWindow(jobs);
    const durationText = id => document.querySelector(`[data-job-id="${id}"] .job-duration`)?.textContent;

    expect(durationText('j25')).toBe('時長 00:00:20:01');   // 20.04s × 25 = 501 影格 → 20 秒又 1 格
    expect(durationText('jexact')).toBe('時長 00:00:02:00'); // 整秒不可以跑出 FF=24
    // 29.97：3600 秒 × 29.97 = 107892 影格；以 30 為基數 → 3596 秒又 12 格
    expect(durationText('j2997')).toBe('時長 00:59:56:12');
    expect(document.querySelector('[data-job-id="j25"] .job-duration')?.title)
      .toContain('（25 fps）');
  });

  it('顯示交付規格與加入佇列的時間', async () => {
    const jobs = [
      { id: 'mp4', status: 'queued', createdAt: new Date(2026, 7, 5, 23, 52, 23).getTime(),
        payload: { outPath: 'C:\\out\\a.mp4', format: 'h264', width: 1920, height: 1080, videoKbps: 8000 } },
      // ProRes 固定 profile、WAV 沒有視訊：不可以顯示會誤導的 kbps
      { id: 'pro', status: 'queued', payload: { outPath: 'C:\\out\\b.mov', format: 'prores', width: 1920, height: 1080, videoKbps: 8000 } },
      { id: 'wav', status: 'queued', payload: { outPath: 'C:\\out\\c.wav', format: 'wav', width: 1920, height: 1080, videoKbps: 8000 } }
    ];
    const { document } = await openQueueWindow(jobs);
    const spec = id => document.querySelector(`[data-job-id="${id}"] .job-chip--spec`)?.textContent;

    expect(spec('mp4')).toBe('H264-MP4 / 1920 x 1080 px / 8000 kbps');
    expect(spec('pro')).toBe('ProRes422HQ-MOV / 1920 x 1080 px');
    expect(spec('wav')).toBe('WAV');

    /* 不顯示年份——佇列裡的工作都是近期的，年份只是噪音。
       am/pm 一律小寫，與「完成於」一致（同一張卡片上不該有兩套大小寫）。 */
    expect(document.querySelector('[data-job-id="mp4"] .job-enqueued')?.textContent)
      .toBe('加入時間：8月5日 · 11:52:23 pm');
    // 舊工作沒有 createdAt 時不可以印出 Invalid Date
    expect(document.querySelector('[data-job-id="pro"] .job-enqueued')).toBe(null);
  });

  it('等待中的列才有拖曳握把與格式下拉；執行中沒有', async () => {
    const jobs = [
      { id: 'q1', status: 'queued', payload: { outPath: 'C:\\out\\a.mp4', format: 'h264' } },
      { id: 'r1', status: 'running', payload: { outPath: 'C:\\out\\b.mp4', format: 'h264' } }
    ];
    const { document } = await openQueueWindow(jobs);
    const row = id => document.querySelector(`[data-job-id="${id}"]`);

    // 握把每一列都在（不能拖的用透明佔位，各列文字才對齊）
    expect(row('q1').querySelector('.job-grip')).not.toBe(null);
    expect(row('r1').querySelector('.job-grip')).not.toBe(null);
    expect(row('q1').draggable).toBe(true);
    expect(row('r1').draggable).toBe(false);

    // 交付設定只有等待中能改：執行中的 ffmpeg argv 已經定案
    expect(row('q1').querySelector('[data-action="edit"]')).not.toBe(null);
    expect(row('r1').querySelector('[data-action="edit"]')).toBe(null);

    // 還沒轉檔的用「刪除」，轉檔中的才用「停止」
    expect(row('q1').querySelector('[data-action="delete"]')).not.toBe(null);
    expect(row('q1').querySelector('[data-action="stop"]')).toBe(null);
    expect(row('r1').querySelector('[data-action="stop"]')).not.toBe(null);
    expect(row('r1').querySelector('[data-action="delete"]')).toBe(null);
  });

  it('顯示會被燒進交付的字幕軌', async () => {
    const jobs = [
      { id: 'subs', status: 'queued', payload: { outPath: 'C:\\out\\a.mp4', format: 'h264', subtitleTracks: ['取詞', '對白'] } },
      { id: 'none', status: 'queued', payload: { outPath: 'C:\\out\\b.mp4', format: 'h264', subtitleTracks: [] } },
      // WAV 沒有畫面，不談字幕
      { id: 'wav', status: 'queued', payload: { outPath: 'C:\\out\\c.wav', format: 'wav', subtitleTracks: ['取詞'] } },
      // 舊工作沒有這個欄位 → 整段不顯示，不可以謊報「無字幕」
      { id: 'legacy', status: 'queued', payload: { outPath: 'C:\\out\\d.mp4', format: 'h264' } }
    ];
    const { document } = await openQueueWindow(jobs);
    const subs = id => document.querySelector(`[data-job-id="${id}"] .job-subs`)?.textContent ?? null;

    expect(subs('subs')).toBe('字幕：取詞、對白');
    expect(subs('none')).toBe('無字幕');
    expect(subs('wav')).toBe(null);
    expect(subs('legacy')).toBe(null);
  });

  it('顯示是否燒入 TC', async () => {
    const jobs = [
      { id: 'tc', status: 'queued', payload: { outPath: 'C:\\out\\a_TC.mp4', format: 'h264', timecodeWatermark: { start: '01:00:00:00' } } },
      { id: 'notc', status: 'queued', payload: { outPath: 'C:\\out\\b.mp4', format: 'h264', timecodeWatermark: null } }
    ];
    const { document } = await openQueueWindow(jobs);
    const tc = id => document.querySelector(`[data-job-id="${id}"] .job-chip--tc`);
    expect(tc('tc')?.textContent).toBe('燒入 TC');
    expect(tc('notc')).toBe(null);
  });

  it('交付編輯器：TC 開關會送出，WAV 不送', async () => {
    const jobs = [{
      id: 'q1', status: 'queued',
      payload: { outPath: 'C:\\out\\a.mp4', format: 'h264', targetH: 0, videoKbps: 8000,
                 timecodeWatermark: null, timelineStartTimecode: '01:00:00:00' }
    }];
    const { document, queueAPI } = await openQueueWindow(jobs);
    const row = document.querySelector('[data-job-id="q1"]');
    row.querySelector('[data-action="edit"]').click();
    const box = row.querySelector('.job-editor');

    expect(box.querySelector('[data-f="tc"]').checked).toBe(false);
    box.querySelector('[data-f="tc"]').checked = true;
    box.querySelector('[data-f="save"]').click();
    await new Promise(r => setTimeout(r, 0));

    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('q1',
      expect.objectContaining({ format: 'h264', burnTimecode: true }));
  });

  it('交付編輯器：只送 format/targetH/kbps，尺寸與路徑由主程序推導', async () => {
    const jobs = [{
      id: 'q1', status: 'queued',
      payload: { outPath: 'C:\\out\\a.mp4', format: 'h264', width: 1920, height: 1080,
                 canvasW: 1920, canvasH: 1080, targetH: 0, videoKbps: 8000 }
    }];
    const { document, queueAPI } = await openQueueWindow(jobs);
    const row = document.querySelector('[data-job-id="q1"]');

    row.querySelector('[data-action="edit"]').click();
    const box = row.querySelector('.job-editor');
    expect(box, '按下更改格式應該開出編輯面板').not.toBe(null);
    // 編輯期間必須關掉拖曳，否則在輸入框上按住會被當成拖曳整張卡片
    expect(row.draggable).toBe(false);

    box.querySelector('[data-f="res"]').value = '720';
    box.querySelector('[data-f="kbps"]').value = '3000';
    box.querySelector('[data-f="save"]').click();
    await new Promise(r => setTimeout(r, 0));

    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('q1',
      { format: 'h264', targetH: 720, kbps: 3000, burnTimecode: false });
  });

  it.each(['wav','mp3'])('交付編輯器：%s 隱藏影片選項，且不送視訊碼率', async format => {
    const jobs = [{
      id: 'q1', status: 'queued',
      payload: { outPath: 'C:\\out\\a.mp4', format: 'h264', width: 1920, height: 1080, targetH: 0, videoKbps: 8000 }
    }];
    const { document, queueAPI } = await openQueueWindow(jobs);
    const row = document.querySelector('[data-job-id="q1"]');
    row.querySelector('[data-action="edit"]').click();
    const box = row.querySelector('.job-editor');

    const fmt = box.querySelector('[data-f="format"]');
    expect([...fmt.options].map(option=>option.value).slice(2,4)).toEqual(['wav','mp3']);
    fmt.value = format;
    fmt.dispatchEvent(new document.defaultView.Event('change'));

    expect(box.querySelector('[data-only="video"]').hidden).toBe(true);
    expect(box.querySelector('[data-only="h264"]').hidden).toBe(true);

    if (format === 'mp3') {
      const bitrate = box.querySelector('[data-f="mp3Kbps"]');
      expect(bitrate.value).toBe('320');
      bitrate.value = '192';
    }
    box.querySelector('[data-f="save"]').click();
    await new Promise(r => setTimeout(r, 0));
    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('q1', { format, targetH: 0,
      ...(format === 'mp3' ? { mp3Kbps: 192 } : {}) });
  });

  it('自訂高度等於 720p 預設時仍可重開寬高欄位，修改寬度後獨立送出', async () => {
    const jobs = [{ id: 'portrait', status: 'queued', payload: {
      outPath: 'clip.mp4', format: 'h264', targetW: 480, targetH: 720, width: 480, height: 720,
      canvasW: 1920, canvasH: 1080, videoKbps: 900,
    } }];
    const { document, queueAPI } = await openQueueWindow(jobs);
    const row = document.querySelector('[data-job-id="portrait"]');
    row.querySelector('[data-action="edit"]').click();
    const box = row.querySelector('.job-editor');
    expect(box.querySelector('[data-f="res"]').value).toBe('custom');
    expect(box.querySelector('[data-custom]').hidden).toBe(false);
    const w = box.querySelector('[data-f="customW"]');
    expect(w.value).toBe('480');
    expect(box.querySelector('[data-f="customH"]').value).toBe('720');
    w.value = '719';
    box.querySelector('[data-f="save"]').click();
    expect(queueAPI.updateDelivery).not.toHaveBeenCalled();
    w.value = '720';
    box.querySelector('[data-f="save"]').click();
    await new Promise(r => setTimeout(r, 0));
    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('portrait', {
      format: 'h264', targetW: 720, targetH: 720, kbps: 900, burnTimecode: false,
    });
  });

  it('MOD-FHD 顯示固定交付規格，編輯時鎖定解析度與碼率', async () => {
    const jobs = [{ id: 'mod', status: 'queued', payload: {
      outPath: 'C:\\out\\a.ts', format: 'mod-fhd', width: 1920, height: 1080,
      targetH: 1080, fps: 29.97, videoKbps: 7280,
    } }];
    const { document, queueAPI } = await openQueueWindow(jobs);
    const row = document.querySelector('[data-job-id="mod"]');
    expect(row.querySelector('.job-chip--spec').textContent)
      .toBe('MOD-FHD / 1920 x 1080 px / 29.97 fps / 7280 kbps');
    row.querySelector('[data-action="edit"]').click();
    const box = row.querySelector('.job-editor');
    expect(box.querySelector('[data-f="format"]').value).toBe('mod-fhd');
    expect(box.querySelector('[data-f="res"]').disabled).toBe(true);
    expect(box.querySelector('[data-f="res"]').selectedOptions[0].textContent).toBe('1920×1080i');
    expect(box.querySelector('[data-f="kbps"]').disabled).toBe(true);
    expect(document.defaultView.getComputedStyle(box.querySelector('[data-preset-spec]')).display).not.toBe('none');
    expect(box.querySelector('[data-preset-spec]').textContent).toContain('固定 1920 × 1080 / 29.97 fps / 7280 kbps');
    box.querySelector('[data-f="save"]').click();
    await new Promise(r => setTimeout(r, 0));
    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('mod', { format: 'mod-fhd', targetH: 1080, burnTimecode: false });
  });

  it('一般工作不提供切入 MOD-FHD；已有 MOD-FHD 可切出並重新啟用一般格式欄位', async () => {
    const jobs = [
      { id: 'mp4', status: 'queued', payload: { outPath: 'C:\\out\\a.mp4', format: 'h264' } },
      { id: 'mod', status: 'queued', payload: { outPath: 'C:\\out\\b.ts', format: 'mod-fhd', targetH: 1080 } },
    ];
    const { document } = await openQueueWindow(jobs);
    const mp4 = document.querySelector('[data-job-id="mp4"]');
    mp4.querySelector('[data-action="edit"]').click();
    expect(mp4.querySelector('option[value="mod-fhd"]')).toBeNull();
    const mod = document.querySelector('[data-job-id="mod"]');
    mod.querySelector('[data-action="edit"]').click();
    const format = mod.querySelector('[data-f="format"]');
    format.value = 'h264';
    format.dispatchEvent(new document.defaultView.Event('change'));
    expect(mod.querySelector('[data-f="res"]').disabled).toBe(false);
    expect(mod.querySelector('[data-f="kbps"]').disabled).toBe(false);
    expect(document.defaultView.getComputedStyle(mod.querySelector('[data-preset-spec]')).display).toBe('none');
  });

  it.each([
    ['dvd-iso', 'DVD-ISO (4.5G)', 720, 480, 29.97, 'i', '4.5 GB'],
    ['bd-iso', 'BD-ISO (24G)', 1920, 1080, 24, 'p', '24 GB'],
    ['bd-iso', 'BD-ISO (24G)', 1920, 1080, 25, 'i', '24 GB'],
    ['bd-iso', 'BD-ISO (24G)', 1920, 1080, 29.97, 'i', '24 GB'],
  ])('%s 監控與編輯器顯示容量及自動碼率，送出不帶固定碼率', async (format, label, width, height, fps, scan, capacity) => {
    const { document, queueAPI } = await openQueueWindow([{ id: 'disc', status: 'queued', payload: {
      format, outPath: 'C:\\out\\disc.iso', width, height, fps, targetH: height, videoKbps: null,
    } }]);
    const row = document.querySelector('[data-job-id="disc"]');
    expect(row.querySelector('.job-chip--spec').textContent).toBe(`${label} / ${width} x ${height} px / ${fps} fps / ${capacity} 上限 / 自動碼率`);
    row.querySelector('[data-action="edit"]').click();
    const resolution = row.querySelector('[data-f="res"]');
    expect(resolution.disabled).toBe(true);
    expect(resolution.selectedOptions[0].textContent).toBe(`${width}×${height}${scan}`);
    expect(row.querySelector('[data-only="h264"]').hidden).toBe(true);
    const details = row.querySelector('[data-preset-spec]');
    expect(document.defaultView.getComputedStyle(details).display).not.toBe('none');
    expect(details.textContent).toContain(capacity);
    expect(details.textContent).toContain('碼率依片長與容量自動計算');
    expect(details.textContent).toContain('無選單、放入即播放');
    expect(details.textContent).not.toContain('null kbps');
    row.querySelector('[data-f="save"]').click();
    await Promise.resolve();
    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('disc', { format, targetH: height, burnTimecode: false });
  });

  it('各格式工作均使用交付清單的完整名稱', async () => {
    const { document } = await openQueueWindow(deliveryFormats.DELIVERY_FORMAT_OPTIONS.map(option => ({
      id: option.format, status: 'queued', payload: { format: option.format, outPath: `C:/out/file${option.extension}` },
    })));
    for (const option of deliveryFormats.DELIVERY_FORMAT_OPTIONS) {
      const row = document.querySelector(`[data-job-id="${option.format}"]`);
      expect(row.querySelector('.job-chip--spec').textContent.split(' / ')[0]).toBe(option.label);
      row.querySelector('[data-action="edit"]').click();
      expect(row.querySelector('[data-f="format"]').selectedOptions[0].textContent).toBe(option.label);
    }
  });

  it('XDCAM HD 50 NTSC 工作卡片與編輯器正確呈現 1080p／1080i、50000 kbps 與 MXF OP1a 規格', async () => {
    const { document } = await openQueueWindow([
      {
        id: 'xdcam-i', status: 'queued',
        payload: {
          format: 'xdcam-hd50', width: 1920, height: 1080, fps: 29.97, scan: 'interlaced',
          videoKbps: 50000, outPath: 'C:/out/master_1080i.mxf',
          audioSummary: '5.1-FM (5.1) + 2.0-FM (2.0) [離散Mono]',
        },
      },
    ]);
    const row = document.querySelector('[data-job-id="xdcam-i"]');
    expect(row.querySelector('.job-chip--spec').textContent).toBe('XDCAM HD 50 NTSC (MXF) / 1920 x 1080i px / 29.97 fps / 50000 kbps');
    row.querySelector('[data-action="edit"]').click();
    expect(row.querySelector('[data-f="res"]').selectedOptions[0].textContent).toBe('1920×1080i');
    expect(row.querySelector('[data-f="res"]').disabled).toBe(true);
    expect(row.querySelector('[data-preset-spec]').textContent).toContain('固定 1920 × 1080i (16:9) / 29.97 fps / 50000 kbps · MXF OP1a');
  });

  it('ISO 切回 H264-MP4 後提供有效的初始碼率', async () => {
    const { document, queueAPI } = await openQueueWindow([{ id: 'disc', status: 'queued', payload: {
      format: 'dvd-iso', outPath: 'C:\\out\\disc.iso', targetH: 480, videoKbps: null,
    } }]);
    const row = document.querySelector('[data-job-id="disc"]');
    row.querySelector('[data-action="edit"]').click();
    const format = row.querySelector('[data-f="format"]');
    format.value = 'h264';
    format.dispatchEvent(new document.defaultView.Event('change'));
    const bitrate = row.querySelector('[data-f="kbps"]');
    expect(Number(bitrate.value)).toBeGreaterThan(0);
    expect(bitrate.disabled).toBe(false);
    expect(row.querySelector('[data-preset-spec]').hidden).toBe(true);
    row.querySelector('[data-f="save"]').click();
    await Promise.resolve();
    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('disc', expect.objectContaining({ format: 'h264', kbps: 8000 }));
  });

  it('航空 exW 切回 H264-MP4 後不沿用 500 kbps 固定碼率', async () => {
    const { document, queueAPI } = await openQueueWindow([{ id: 'exw', status: 'queued', payload: {
      format: 'airline-exw', outPath: 'C:\\out\\exw.mpg', targetH: 360,
      width: 640, height: 360, canvasW: 1920, canvasH: 1080, videoKbps: 500,
    } }]);
    const row = document.querySelector('[data-job-id="exw"]');
    row.querySelector('[data-action="edit"]').click();
    const format = row.querySelector('[data-f="format"]');
    format.value = 'h264';
    format.dispatchEvent(new document.defaultView.Event('change'));
    const bitrate = row.querySelector('[data-f="kbps"]');
    expect(Number(bitrate.value)).toBe(8000);
    row.querySelector('[data-f="save"]').click();
    await Promise.resolve();
    expect(queueAPI.updateDelivery).toHaveBeenCalledWith('exw', expect.objectContaining({ format: 'h264', kbps: 8000 }));
  });

  it('緊湊列仍保留操作按鈕，工作文字不會被當成 HTML', async () => {
    const outPath = 'C:\\out\\"><img id="injected-output" src=x>.mp4';
    const jobs = [
      { id: 'done-1', status: 'done', payload: { outPath } },
      { id: 'queued-1', status: 'queued', payload: { outPath: 'C:\\out\\等待.mp4' } },
      {
        id: 'failed-1',
        status: 'failed',
        errorMsg: '<img id="injected-error" src=x>',
        payload: { outPath: 'C:\\out\\失敗.mp4' }
      }
    ];

    const { document, queueAPI } = await openQueueWindow(jobs);
    document.querySelector('[data-job-id="done-1"] [data-action="show-output"]').click();
    /* 等待中的工作用【刪除】而不是【停止】——它根本還沒跑過，
       標成「已停止」沒有意義。刪除會問一次，因為那會連交付設定一起丟掉。 */
    document.querySelector('[data-job-id="queued-1"] [data-action="delete"]').click();
    expect(queueAPI.clearJob).not.toHaveBeenCalled();
    document.querySelector('[data-job-id="queued-1"] [data-remove="confirm"]').click();
    document.querySelector('[data-job-id="failed-1"] [data-action="retry"]').click();

    expect(queueAPI.showItemInFolder).toHaveBeenCalledWith(outPath);
    expect(queueAPI.clearJob).toHaveBeenCalledWith('queued-1');
    expect(queueAPI.stopJob).not.toHaveBeenCalled();
    expect(queueAPI.retryJob).toHaveBeenCalledWith('failed-1');
    expect(document.getElementById('injected-output')).toBeNull();
    expect(document.getElementById('injected-error')).toBeNull();
  });

  it('可從監控視窗重新開啟主視窗', async () => {
    const { document, queueAPI } = await openQueueWindow([]);
    document.getElementById('showMainWindowBtn').click();
    expect(queueAPI.showMainWindow).toHaveBeenCalledTimes(1);
  });
});

/* `.` ＝ 主視窗與佇列監控之間的切換鍵。

   主視窗按 . 會把監控視窗叫到前面（src/state.js 的 open_queue_monitor）；
   這裡測的是【回程】——在監控視窗按 . 把主視窗叫回前面。
   v6.1.8 之前只有去程沒有回程，所以在監控視窗按 . 完全沒反應。

   兩邊要綁同一個鍵才有「切換」的手感；改動時請一起改。 */
describe('鍵盤：. 切回主視窗', () => {
  const press = (document, key, target, init = {}) => {
    const ev = new document.defaultView.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    (target || document.body).dispatchEvent(ev);
    return ev;
  };

  it('一般工作按鈕攔截 Tab／Enter／空白鍵；開啟刪除提示後不鎖定按鈕焦點，Esc 關閉且 Enter 不誤刪', async () => {
    const jobs = ['first','second'].map(id => ({ id, status:'queued', payload:{} }));
    const { document, queueAPI } = await openQueueWindow(jobs);
    const button = document.querySelector('[data-action="delete"]');
    button.focus();
    for (const key of ['Tab','Enter',' ']) expect(press(document,key,button).defaultPrevented).toBe(true);
    expect(document.querySelector('[data-remove="confirm"]')).toBeNull();
    button.click();
    const confirm = document.querySelector('.remove-question');
    const removeBtn = confirm.querySelector('[data-remove="confirm"]');
    expect(document.activeElement).toBe(confirm);
    expect(removeBtn.hasAttribute('data-enter-default')).toBe(false);
    expect(press(document,' ',confirm).defaultPrevented).toBe(true);
    press(document,'Enter',confirm);
    expect(queueAPI.clearJob).not.toHaveBeenCalled();
    press(document,'Escape',confirm);
    expect(document.querySelector('[data-remove="confirm"]')).toBeNull();
    for (const remove of document.querySelectorAll('[data-action="delete"]')) remove.click();
    document.querySelector('[data-job-id="second"] [data-remove="confirm"]').click();
    expect(queueAPI.clearJob).toHaveBeenCalledExactlyOnceWith('second');
    expect(document.querySelector('[data-job-id="first"] [data-remove="confirm"]')).not.toBeNull();
  });

  it('同時開啟兩筆格式編輯時 Enter 僅套用目前的工作且不重送', async () => {
    const jobs = ['first','second'].map(id => ({ id, status:'queued', payload:{format:'h264',videoKbps:8000} }));
    const { document, queueAPI } = await openQueueWindow(jobs);
    for (const button of document.querySelectorAll('[data-action="edit"]')) button.click();
    const editor = document.querySelector('[data-job-id="first"] .job-editor');
    const input = editor.querySelector('[data-f="kbps"]');
    input.value = '7500'; input.focus();
    press(document,'Enter',input,{isComposing:true});
    press(document,'Enter',input,{keyCode:229});
    press(document,'Enter',input,{repeat:true});
    expect(press(document,' ',input).defaultPrevented).toBe(false);
    expect(queueAPI.updateDelivery).not.toHaveBeenCalled();
    press(document,'Enter',input);
    press(document,'Enter',input);
    expect(queueAPI.updateDelivery).toHaveBeenCalledExactlyOnceWith('first',expect.objectContaining({kbps:7500}));
  });

  it('按 . 會把主視窗叫到前面', async () => {
    const { document, queueAPI } = await openQueueWindow([]);
    press(document, '.');
    expect(queueAPI.showMainWindow).toHaveBeenCalledTimes(1);
  });

  it('別的鍵不會', async () => {
    const { document, queueAPI } = await openQueueWindow([]);
    press(document, 'a');
    press(document, 'Enter');
    press(document, ',');
    expect(queueAPI.showMainWindow).not.toHaveBeenCalled();
  });

  /* 這個視窗有「更改格式」的編輯面板，解析度與碼率是 number input。
     `.` 是可列印字元——在那裡按到不可以被吃掉，更不可以把主視窗搶到前面。 */
  it('在輸入框裡打 . 不可以觸發', async () => {
    const jobs = [{ id: 'q1', status: 'queued', payload: { outPath: 'C:\out\a.mp4', format: 'h264', targetH: 0, videoKbps: 8000 } }];
    const { document, queueAPI } = await openQueueWindow(jobs);
    document.querySelector('[data-job-id="q1"] [data-action="edit"]').click();
    const input = document.querySelector('.job-editor [data-f="kbps"]');
    expect(input).not.toBe(null);

    const ev = press(document, '.', input);
    expect(queueAPI.showMainWindow).not.toHaveBeenCalled();
    expect(ev.defaultPrevented, '不可以吃掉使用者要打的小數點').toBe(false);
  });

  it('在下拉選單上按 . 也不可以觸發', async () => {
    const jobs = [{ id: 'q1', status: 'queued', payload: { outPath: 'C:\out\a.mp4', format: 'h264', targetH: 0 } }];
    const { document, queueAPI } = await openQueueWindow(jobs);
    document.querySelector('[data-job-id="q1"] [data-action="edit"]').click();
    press(document, '.', document.querySelector('.job-editor [data-f="format"]'));
    expect(queueAPI.showMainWindow).not.toHaveBeenCalled();
  });

  /* Ctrl+. 之類的組合鍵留給瀏覽器／系統，不要攔。 */
  it('帶修飾鍵時不攔截', async () => {
    const { document, queueAPI } = await openQueueWindow([]);
    press(document, '.', null, { ctrlKey: true });
    press(document, '.', null, { altKey: true });
    press(document, '.', null, { metaKey: true });
    expect(queueAPI.showMainWindow).not.toHaveBeenCalled();
  });
});
