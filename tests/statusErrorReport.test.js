// @vitest-environment jsdom
import {readFileSync} from 'node:fs';
import {beforeEach,expect,it,vi} from 'vitest';

beforeEach(()=>{
  vi.resetModules();
  document.body.innerHTML=readFileSync('index.html','utf8');
});

it('records reported errors while the status is locked and after notifications disappear',async()=>{
  const {setStatus,showToast,openModal,closeModal}=await import('../src/ui.js');
  const {openStatusErrorReport}=await import('../src/status-error-report.js');
  openStatusErrorReport(openModal);
  expect(document.querySelector('#statusErrorList').textContent).toContain('尚未收到錯誤');
  closeModal();
  setStatus('輸出中','busy','lock');
  setStatus('影片載入失敗','err',false,'mpv 回報 <unknown> & I/O error');
  showToast('輸入檔案已移動','error');
  showToast('已儲存');setStatus('輸出完成','ok','unlock');
  expect(document.querySelector('#stMsg').textContent).toBe('輸出完成');
  const count=document.querySelector('#stErrorCount');
  expect(count.hidden).toBe(false);expect(count.textContent).toBe('2');
  openStatusErrorReport(openModal);
  const rows=[...document.querySelectorAll('#statusErrorList li')];
  expect(rows.map(row=>row.querySelector('strong').textContent)).toEqual(['輸入檔案已移動','影片載入失敗']);
  expect(rows[1].querySelector('p').textContent).toBe('mpv 回報 <unknown> & I/O error');
  expect(rows[1].querySelector('unknown')).toBeNull();
  expect(rows.every(row=>Number.isFinite(Date.parse(row.querySelector('time').dateTime)))).toBe(true);
});

it('同一執行日誌的進度與 IPC 通知只保留一筆及完整 FFmpeg 診斷，重試或不同工作各自保留',async()=>{
  const {openModal}=await import('../src/ui.js');
  const {recordStatusError,openStatusErrorReport}=await import('../src/status-error-report.js');
  const log=name=>'[LOG_PATH]C:/logs/'+name+'.log[/LOG_PATH]ffmpeg 結束碼 3\nAssertion next_dts failed';
  const diagnostic=log('ingest-1');
  recordStatusError('長片.mp4：'+diagnostic);
  recordStatusError('Proxy 與音軌快取未完成',diagnostic);
  recordStatusError('長片.mp4：Proxy 與音軌快取未完成',diagnostic);
  recordStatusError('影片已載入，Proxy 與音軌快取未完成','Error invoking remote method: '+diagnostic);
  recordStatusError('長片.mp4：'+diagnostic.split('\n')[0]);
  recordStatusError('另一部影片',log('ingest-2'));
  recordStatusError('重試仍未完成',log('ingest-3'));
  openStatusErrorReport(openModal);
  const rows=[...document.querySelectorAll('#statusErrorList li')];
  expect(rows.map(row=>row.querySelector('strong').textContent)).toEqual([
    '重試仍未完成','另一部影片','影片已載入，Proxy 與音軌快取未完成',
  ]);
  expect(rows[2].textContent).toContain('長片.mp4：Proxy 與音軌快取未完成');
  expect(rows[2].textContent.split('Assertion next_dts failed')).toHaveLength(2);
});

it('新增錯誤時保留已展開的診斷內容',async()=>{
  const {openModal}=await import('../src/ui.js');
  const {recordStatusError,openStatusErrorReport}=await import('../src/status-error-report.js');
  recordStatusError('匯出失敗','診斷記錄 A');
  openStatusErrorReport(openModal);
  const details=document.querySelector('#statusErrorList details');
  expect(details.open).toBe(false);
  details.open=true;
  recordStatusError('讀取失敗','診斷記錄 B');
  expect([...document.querySelectorAll('#statusErrorList details')].map(view=>view.open)).toEqual([false,true]);
});

it('retains the latest 100 reports and avoids recording the same background state on every render',async()=>{
  const {setMediaIntakeStatus,openModal}=await import('../src/ui.js');
  const {recordStatusError,openStatusErrorReport}=await import('../src/status-error-report.js');
  for(let i=1;i<=101;i++)recordStatusError('影片 '+i);
  setMediaIntakeStatus('音軌失敗','err','stream 2');
  setMediaIntakeStatus('音軌失敗','err','stream 2');
  openStatusErrorReport(openModal);
  const rows=[...document.querySelectorAll('#statusErrorList strong')].map(el=>el.textContent);
  expect(rows).toHaveLength(100);expect(rows.slice(0,2)).toEqual(['音軌失敗','影片 101']);
  expect(rows.at(-1)).toBe('影片 3');
});

it('無 LOG_PATH 的同一次背景轉檔失敗不重複產生四筆回報，不同素材或重試仍各自保留',async()=>{
  const {openModal}=await import('../src/ui.js');
  const {recordStatusError,openStatusErrorReport,separateStatusErrorAttempt}=await import('../src/status-error-report.js');
  const reason='分段內容在交接前變更';
  const ipcReason="Error invoking remote method 'ffmpeg:ingest': Error: "+reason;
  recordStatusError('長片A.mov：Proxy 與音軌快取未完成：'+reason,reason);
  recordStatusError('Proxy 與音軌快取未完成',reason);
  recordStatusError('長片A.mov：Proxy 與音軌快取未完成：'+ipcReason,ipcReason);
  recordStatusError('影片已載入，Proxy 與音軌快取未完成',ipcReason);

  // 不同素材的相同底層錯誤不可被誤併
  recordStatusError('長片B.mov：Proxy 與音軌快取未完成：'+reason,reason);

  // 使用者重試同一素材後再次失敗，必須保留為新的一筆
  separateStatusErrorAttempt();
  recordStatusError('長片A.mov：Proxy 與音軌快取未完成：'+reason,reason);
  recordStatusError('影片已載入，Proxy 與音軌快取未完成',ipcReason);

  openStatusErrorReport(openModal);
  const rows=[...document.querySelectorAll('#statusErrorList li')];
  expect(rows).toHaveLength(3);
  expect(rows.map(row=>row.querySelector('strong').textContent)).toEqual([
    '影片已載入，Proxy 與音軌快取未完成',
    '長片B.mov：Proxy 與音軌快取未完成：'+reason,
    '影片已載入，Proxy 與音軌快取未完成',
  ]);
  expect(rows[0].textContent).toContain('長片A.mov');
  expect(rows[2].textContent).toContain('長片A.mov');
});

it('錯誤回報視窗提供複製訊息按鈕，未展開技術詳情也能一次複製全部錯誤與完整診斷',async()=>{
  const writeText=vi.fn(async()=>{});
  Object.defineProperty(navigator,'clipboard',{value:{writeText},configurable:true});
  const {openModal,closeModal}=await import('../src/ui.js');
  const {recordStatusError,openStatusErrorReport}=await import('../src/status-error-report.js');

  openStatusErrorReport(openModal);
  const emptyCopyBtn=document.querySelector('#statusErrorCopyBtn');
  expect(emptyCopyBtn).not.toBeNull();
  expect(emptyCopyBtn.disabled).toBe(true);
  closeModal();

  recordStatusError('匯出失敗','FFmpeg 診斷第一行\n第二行');
  recordStatusError('Proxy 與音軌快取未完成','分段內容在交接前變更');
  openStatusErrorReport(openModal);

  const details=[...document.querySelectorAll('#statusErrorList details')];
  expect(details.every(item=>item.open===false)).toBe(true);

  const copyBtn=document.querySelector('#statusErrorCopyBtn');
  const copyTip=document.querySelector('#statusErrorCopyTip');
  expect(copyBtn.disabled).toBe(false);
  expect(copyBtn.textContent).toBe('複製訊息');
  copyBtn.click();
  await vi.waitFor(()=>expect(writeText).toHaveBeenCalledOnce());
  expect(copyBtn.disabled).toBe(false);
  await vi.waitFor(()=>expect(copyTip.textContent).toContain('已複製'));

  const copied=writeText.mock.calls[0][0];
  expect(copied).toContain('Proxy 與音軌快取未完成');
  expect(copied).toContain('分段內容在交接前變更');
  expect(copied).toContain('匯出失敗');
  expect(copied).toContain('FFmpeg 診斷第一行\n第二行');
});
