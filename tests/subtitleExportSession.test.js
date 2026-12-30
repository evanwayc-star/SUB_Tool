// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

let State, Project, UI, showExportDialog, exportNotes;
const desktop = { isDesktop: true, fontsList: vi.fn().mockResolvedValue({ fonts: [] }),
  exportSub: vi.fn().mockResolvedValue(null), exportDirectory: vi.fn().mockResolvedValue(null) };
const data = label => ({ app: 'SUB Tool', version: 3, fps: 25, media: {}, clips: [],
  tracks: [{ name: label + '第一軌' }, { name: label + '第二軌' }],
  cues: [{ track: 1, start: 0, end: 1, text: label + '第一句' },
    { track: 2, start: 1, end: 2, text: label + '第二句' }],
  notes: [{ time: 0, text: label + '備註' }] });
const input = label => ({ path: `C:/projects/${label}.subtool`, b64: Buffer.from(JSON.stringify(data(label))).toString('base64') });
const confirmButton = () => document.querySelector('#modalFoot .primary');

beforeAll(async () => {
  document.body.innerHTML = new DOMParser().parseFromString(fs.readFileSync(path.resolve('index.html'), 'utf8'), 'text/html').body.innerHTML;
  window.subtool = desktop;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn(); HTMLMediaElement.prototype.load = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => new Proxy({ measureText() { return { width: this.font?.includes('"') ? 2 : 1 }; },
    createLinearGradient: () => ({ addColorStop() {} }) },
  { get: (object, key) => object[key] || (() => {}), set: (object, key, value) => (object[key] = value, true) });
  ({ State } = await import('../src/state.js'));
  ({ Project } = await import('../src/project.js'));
  UI = await import('../src/ui.js');
  ({ showExportDialog } = await import('../src/subio.js'));
  ({ exportNotes } = await import('../src/notes.js'));
});
beforeEach(async () => {
  UI.closeModal();
  await Project.loadDesktop(input('原專案'));
  desktop.exportSub.mockClear(); desktop.exportDirectory.mockClear();
});
afterAll(() => { UI.closeModal(); vi.clearAllTimers(); });

function openExport(kind) {
  if (kind === '字幕') {
    showExportDialog();
    for (const checkbox of document.querySelectorAll('[data-fmt]')) checkbox.checked = checkbox.dataset.fmt === 'srt';
    document.querySelector('[data-tk="1"]').checked = false;
  } else {
    exportNotes();
    document.getElementById('expNoteEdius').checked = false;
    document.getElementById('expNoteGeneral').checked = true;
  }
}

it('字幕匯出以具名區分格式、軌道及備註，選擇摘要隨勾選與預設更新', () => {
  showExportDialog();
  expect([...document.querySelectorAll('.subtitle-export-section legend')].map(node => node.textContent))
    .toEqual(['字幕格式', '字幕軌道', '備註（1 條）']);
  const summary = document.getElementById('subtitleExportSummary');
  expect(summary?.textContent).toContain('1 種字幕格式');
  expect(summary.textContent).toContain('2 個字幕軌道');
  const srt = document.querySelector('[data-fmt="srt"]');
  srt.checked = true; srt.dispatchEvent(new Event('change', { bubbles: true }));
  expect(summary.textContent).toContain('2 種字幕格式');
  expect(document.getElementById('merge_srt').getAttribute('aria-label')).toContain('SRT');
  expect(document.getElementById('merge_ass').getAttribute('aria-label')).toContain('ASS');
  document.querySelector('#modalFoot button').click();
  expect(summary.textContent).toContain('1 種字幕格式');
  expect(summary.textContent).toContain('2 個字幕軌道');
  expect(document.querySelectorAll('[data-fmt]:checked')).toHaveLength(1);
  expect(desktop.exportSub).not.toHaveBeenCalled();
});

it('只有備註時只提供備註格式，直接匯出會寫出實際備註內容', async () => {
  const project=data('只有備註');project.cues=[];
  await Project.loadDesktop({path:'C:/projects/notes.subtool',b64:Buffer.from(JSON.stringify(project)).toString('base64')});
  showExportDialog();
  expect(document.querySelector('[data-fmt]')).toBeNull();
  expect(document.getElementById('expNotesGeneral').checked).toBe(true);
  expect(document.getElementById('subtitleExportSummary').textContent).toBe('1 種備註格式');
  confirmButton().click();
  expect(desktop.exportSub).toHaveBeenCalledOnce();
  const [,b64,ext]=desktop.exportSub.mock.calls[0];
  expect(ext).toBe('csv');expect(Buffer.from(b64,'base64').toString('utf16le')).toContain('只有備註備註');
});

it('勾選空字幕軌不會靜默關閉，改選有內容的軌後可重試匯出', () => {
  State.tracks.push({name:'空白軌'});
  showExportDialog();
  for(const input of document.querySelectorAll('[data-tk]')) input.checked=input.dataset.tk==='2';
  confirmButton().click();
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(true);
  expect(document.getElementById('subtitleExportSummary').textContent).toContain('沒有可匯出的內容');
  expect(desktop.exportSub).not.toHaveBeenCalled();
  document.querySelector('[data-tk="0"]').checked=true;
  confirmButton().click();
  expect(desktop.exportSub).toHaveBeenCalledOnce();
});

it('合併選項只在對應格式啟用時可操作，預設完整重設合併旗標', () => {
  showExportDialog();
  const srt=document.querySelector('[data-fmt="srt"]'),merge=document.getElementById('merge_srt');
  expect(merge.disabled).toBe(true);
  srt.checked=true;srt.dispatchEvent(new Event('change',{bubbles:true}));
  expect(merge.disabled).toBe(false);merge.checked=true;
  document.getElementById('merge_ass').checked=true;
  [...document.querySelectorAll('#modalFoot button')].find(button=>button.textContent==='預設').click();
  expect(merge.checked).toBe(false);expect(merge.disabled).toBe(true);
  expect(document.getElementById('merge_ass').checked).toBe(false);
});

it('未設定語言時「合成單一檔案」緊接在 SRT／ASS 該項後方同行；多語言時移除「合成單一檔案」僅保留對應語言分組合成', async () => {
  showExportDialog();
  for (const fmt of ['srt', 'ass']) {
    const fmtInput = document.querySelector(`[data-fmt="${fmt}"]`);
    const row = fmtInput.closest('.subtitle-export-format-row');
    expect(row).not.toBeNull();
    const labels = [...row.querySelectorAll(':scope > label.subtitle-export-option')];
    expect(labels).toHaveLength(2);
    expect(labels[0].contains(fmtInput)).toBe(true);
    expect(labels[1].classList.contains('subtitle-export-subopt')).toBe(true);
    expect(labels[1].querySelector(`#merge_${fmt}`)).not.toBeNull();
    expect(labels[1].textContent.trim()).toBe('合成單一檔案');
    expect(document.getElementById(`merge_grp_${fmt}`)).toBeNull();
  }
  UI.closeModal();

  // 多語言多軌（CH_英語 2 軌 + CH_國語 2 軌）：不顯示「合成單一檔案」，僅在 SRT／ASS 後方顯示「依語言分組合成」
  const multiProj = {
    app: 'SUB Tool', version: 3, fps: 24, media: {}, clips: [],
    tracks: [
      { name: 'CH_英語-01' }, { name: 'CH_英語-02' },
      { name: 'CH_國語-01' }, { name: 'CH_國語-02' },
    ],
    cues: [
      { track: 1, start: 0, end: 1, text: '英語對白' },
      { track: 2, start: 1, end: 2, text: '英語字卡' },
      { track: 3, start: 0, end: 1, text: '國語對白' },
      { track: 4, start: 1, end: 2, text: '國語字卡' },
    ],
    notes: [],
  };
  await Project.loadDesktop({ path: 'C:/projects/multi.subtool', b64: Buffer.from(JSON.stringify(multiProj)).toString('base64') });
  showExportDialog();
  for (const fmt of ['srt', 'ass']) {
    expect(document.getElementById(`merge_${fmt}`)).toBeNull();
    const fmtInput = document.querySelector(`[data-fmt="${fmt}"]`);
    const row = fmtInput.closest('.subtitle-export-format-row');
    expect(row).not.toBeNull();
    const labels = [...row.querySelectorAll(':scope > label.subtitle-export-option')];
    expect(labels).toHaveLength(2);
    expect(labels[0].contains(fmtInput)).toBe(true);
    expect(labels[1].querySelector(`#merge_grp_${fmt}`)).not.toBeNull();
    expect(labels[1].textContent.trim()).toBe('依語言分組合成');
  }
  for (const cb of document.querySelectorAll('[data-fmt]')) cb.checked = cb.dataset.fmt === 'srt';
  document.querySelector('[data-fmt="srt"]').dispatchEvent(new Event('change', { bubbles: true }));
  const grpSrt = document.getElementById('merge_grp_srt');
  expect(grpSrt.disabled).toBe(false);
  grpSrt.checked = true;
  grpSrt.dispatchEvent(new Event('change', { bubbles: true }));
  expect(document.getElementById('subtitleExportSummary').textContent).toContain('預計 2 個檔案');
  confirmButton().click();
  expect(desktop.exportDirectory).toHaveBeenCalledOnce();
  expect(desktop.exportDirectory.mock.calls[0][0].map(f => f.name)).toEqual([
    'ST_subtitle_SUB_CH_英語_[繁中-英語].srt',
    'ST_subtitle_SUB_CH_國語_[繁中-國語].srt',
  ]);

  // 多語言但每種語言僅 1 軌：不提供任何跨語言合併選項
  desktop.exportDirectory.mockClear();
  const multiSinglePerLang = {
    app: 'SUB Tool', version: 3, fps: 24, media: {}, clips: [],
    tracks: [{ name: 'CH_英語-01' }, { name: 'CH_國語-01' }],
    cues: [
      { track: 1, start: 0, end: 1, text: '英語單軌' },
      { track: 2, start: 0, end: 1, text: '國語單軌' },
    ],
    notes: [],
  };
  await Project.loadDesktop({ path: 'C:/projects/multi1.subtool', b64: Buffer.from(JSON.stringify(multiSinglePerLang)).toString('base64') });
  showExportDialog();
  expect(document.getElementById('merge_srt')).toBeNull();
  expect(document.getElementById('merge_grp_srt')).toBeNull();
  expect(document.getElementById('merge_ass')).toBeNull();
  expect(document.getElementById('merge_grp_ass')).toBeNull();
});

it.each(['字幕', '備註'])('%s 舊匯出視窗不能在外部開啟另一個專案後提交新資料', async kind => {
  openExport(kind);
  const oldButton = confirmButton();
  // Matches app.onOpenFile: a clean workspace admits the supplied desktop file
  // without replacing the already open export dialog with a discard prompt.
  await Project.open(async () => input('新專案'));
  expect(State.cues[0].text).toBe('新專案第一句');
  expect(confirmButton()).toBe(oldButton);
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(true);
  oldButton.click();
  expect(desktop.exportSub).not.toHaveBeenCalled();
  expect(desktop.exportDirectory).not.toHaveBeenCalled();
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
  expect(document.getElementById('toast').textContent).toContain('專案已變更');
  openExport(kind); confirmButton().click();
  expect(desktop.exportSub).toHaveBeenCalledTimes(1);
  const bytes = Buffer.from(desktop.exportSub.mock.calls[0][1], 'base64');
  expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
  const contents = bytes.toString('utf16le').slice(1);
  expect(contents).toContain(kind === '字幕' ? '新專案第一句' : '新專案備註');
  expect(contents).not.toContain('原專案');
});

it.each(['字幕', '備註'])('%s 在原專案仍有效時匯出使用者選擇的實際內容', async kind => {
  openExport(kind); confirmButton().click();
  expect(desktop.exportSub).toHaveBeenCalledTimes(1);
  const [, b64, ext] = desktop.exportSub.mock.calls[0];
  const bytes = Buffer.from(b64, 'base64');
  expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
  const contents = bytes.toString('utf16le').slice(1);
  expect(contents).toContain(kind === '字幕' ? '原專案第一句' : '原專案備註');
  expect(contents).not.toContain('原專案第二句');
  expect(ext).toBe(kind === '字幕' ? 'srt' : 'csv');
  expect(desktop.exportDirectory).not.toHaveBeenCalled();
});

it.each(['srt', 'ass', 'encore', 'txt', 'xlsx'])('單軌 %s 匯出等待背景辨識新增軌道後，仍輸出原本顯示的字幕軌', async format => {
  const documentData = data('單軌');
  documentData.tracks.length = 1; documentData.cues.length = 1; documentData.notes = [];
  await Project.loadDesktop({path:'C:/projects/single.subtool',b64:Buffer.from(JSON.stringify(documentData)).toString('base64')});
  showExportDialog();
  for (const checkbox of document.querySelectorAll('[data-fmt]')) checkbox.checked = checkbox.dataset.fmt === format;
  expect(document.querySelectorAll('[data-tk]')).toHaveLength(0);

  const { insertAsrSubtitles } = await import('../src/speech-recognition.js');
  insertAsrSubtitles([{clip:{in:0,out:2,offset:0},segments:[{start:0,end:1,text:'背景辨識新稿'}]}]);
  expect(State.trackCount).toBe(2);
  confirmButton().click();

  expect(desktop.exportSub).toHaveBeenCalledOnce();
  // XLSX 的 store-mode ZIP 與 ASS 為 UTF-8，其餘文字格式為 UTF-16LE。
  const contents = Buffer.from(desktop.exportSub.mock.calls[0][1], 'base64').toString((format === 'xlsx' || format === 'ass') ? 'utf8' : 'utf16le');
  expect(contents).toContain('單軌第一句');
  expect(contents).not.toContain('背景辨識新稿');
  expect(desktop.exportDirectory).not.toHaveBeenCalled();
});

it('多軌合併依原本顯示的選項，不納入背景辨識新軌，內容則取確認時的最新文字', async () => {
  showExportDialog();
  for (const checkbox of document.querySelectorAll('[data-fmt]')) checkbox.checked = checkbox.dataset.fmt === 'srt';
  document.getElementById('merge_srt').checked = true;
  const { insertAsrSubtitles } = await import('../src/speech-recognition.js');
  insertAsrSubtitles([{clip:{in:0,out:2,offset:0},segments:[{start:0,end:1,text:'未顯示的新辨識軌'}]}]);
  State.cues.find(cue => cue.text === '原專案第一句').text = '確認時的新文字';
  confirmButton().click();
  expect(desktop.exportSub).toHaveBeenCalledOnce();
  const contents = Buffer.from(desktop.exportSub.mock.calls[0][1], 'base64').toString('utf16le');
  expect(contents).toContain('確認時的新文字');
  expect(contents).toContain('原專案第二句');
  expect(contents).not.toContain('未顯示的新辨識軌');
});

it('軌道重排後仍按原選項輸出同一軌；相同索引替換成另一軌則拒絕舊確認', () => {
  openExport('字幕');
  State.tracks.reverse();
  for (const cue of State.cues) cue.track = 1 - cue.track;
  confirmButton().click();
  expect(desktop.exportSub).toHaveBeenCalledOnce();
  const contents = Buffer.from(desktop.exportSub.mock.calls[0][1], 'base64').toString('utf16le');
  expect(contents).toContain('原專案第一句');
  expect(contents).not.toContain('原專案第二句');

  desktop.exportSub.mockClear();
  openExport('字幕');
  State.tracks[0] = {...State.tracks[0]};
  confirmButton().click();
  expect(desktop.exportSub).not.toHaveBeenCalled();
  expect(desktop.exportDirectory).not.toHaveBeenCalled();
  expect(document.getElementById('toast').textContent).toContain('所選字幕軌已變更');
});

it('ASS 無法完整保存原稿時保留匯出選項與原內容，不下載同批其他格式，改選 TXT 可重試', async () => {
  const { History } = await import('../src/history.js');
  const text = '字'.repeat(100001);
  Object.assign(State.cues[0], { text, timed: false });
  History.reset();
  showExportDialog();
  for (const checkbox of document.querySelectorAll('[data-fmt]')) {
    checkbox.checked = ['srt', 'ass'].includes(checkbox.dataset.fmt);
  }
  confirmButton().click();
  expect(desktop.exportSub).not.toHaveBeenCalled();
  expect(desktop.exportDirectory).not.toHaveBeenCalled();
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(true);
  expect(document.getElementById('toast').textContent).toContain('ASS 無損匯出失敗');
  expect(document.querySelector('[data-fmt="ass"]').checked).toBe(true);
  expect(State.cues[0].text).toBe(text);

  for (const checkbox of document.querySelectorAll('[data-fmt]')) checkbox.checked = checkbox.dataset.fmt === 'txt';
  document.querySelector('[data-tk="1"]').checked = false;
  confirmButton().click();
  expect(desktop.exportSub).toHaveBeenCalledOnce();
  expect(desktop.exportDirectory).not.toHaveBeenCalled();
  const bytes = Buffer.from(desktop.exportSub.mock.calls[0][1], 'base64');
  expect(bytes.subarray(2).toString('utf16le')).toBe(text + '\n');
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
});

it.each(['字幕','備註'])('%s 對話框等實際寫出完成才顯示成功，失敗仍顯示原因',async kind=>{
  openExport(kind);
  let finish;
  desktop.exportSub.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  UI.setStatus('等待寫出驗證');
  confirmButton().click();
  expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
  expect(document.getElementById('stMsg').textContent).toBe('等待寫出驗證');
  finish('C:/picked/completed.txt');
  await vi.waitFor(()=>expect(document.getElementById('stMsg').textContent).toBe('已匯出：C:/picked/completed.txt'));
  openExport(kind);
  desktop.exportSub.mockRejectedValueOnce(new Error('EACCES: 拒絕寫入'));
  confirmButton().click();
  await vi.waitFor(()=>expect(document.getElementById('stMsg').textContent).toContain('匯出失敗：EACCES'));
  expect(document.getElementById('toast').textContent).toContain('拒絕寫入');
});

it('字幕與備註同批匯出採用同份快照，不把 live 軌道樣式預覽寫進 ASS',async()=>{
  const {History}=await import('../src/history.js');
  const {SubFormats}=await import('../src/formats.js');
  State.tracks[0].fontSize=48;
  const originalNote=State.notes[0].text;
  History.reset();
  const release=History.beginPreview([
    {target:State.tracks[0],fields:['fontSize']},
  ]);
  try {
    State.tracks[0].fontSize=99;
    showExportDialog();
    for(const checkbox of document.querySelectorAll('[data-fmt]')) checkbox.checked=checkbox.dataset.fmt==='ass';
    document.querySelector('[data-tk="1"]').checked=false;
    document.getElementById('expNotesGeneral').checked=true;
    confirmButton().click();
    expect(desktop.exportDirectory).toHaveBeenCalledOnce();
    const files=desktop.exportDirectory.mock.calls[0][0];
    const {decodeText}=await import('../src/util.js');
    const decode=file=>decodeText(Buffer.from(file.content,'base64'));
    const ass=SubFormats.parseASS(decode(files.find(file=>file.ext==='ass')));
    expect(ass.subtool.tracks[0].fontSize).toBe(48);
    expect(decode(files.find(file=>file.ext==='csv'))).toContain(originalNote);
    expect(State.tracks[0].fontSize).toBe(99);expect(State.notes[0].text).toBe(originalNote);
  } finally {release();}
});
