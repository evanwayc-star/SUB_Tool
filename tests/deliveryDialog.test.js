// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { installDialogMethods } from './fixtures/native-dialog.js';

const modalState = vi.hoisted(() => ({ generation: 0 }));
const workspaceState = vi.hoisted(() => ({ generation: 0, listeners: new Set() }));
const spies = vi.hoisted(() => ({
  openModal: vi.fn((title, html) => {
    const generation = ++modalState.generation;
    document.body.innerHTML = html;
    return {
      isCurrent: () => generation === modalState.generation,
      close: () => { if (generation === modalState.generation) modalState.generation++; },
    };
  }),
  closeModal: vi.fn(() => { modalState.generation++; }),
  openOutputSettings: vi.fn(),
  openDeliveryOutputSettings: vi.fn(),
  loadFonts: vi.fn(),
}));

const mediaMock = vi.hoisted(() => ({
  tracks: [],
  externalAudio: { list: () => [], get: () => null },
}));

vi.mock('../src/media.js', () => ({ Media: mediaMock, Wave: {} }));
vi.mock('../src/ui.js', () => ({renderCurrentTimecode:vi.fn(),
  setStatus: vi.fn(), showToast: vi.fn(), showOsd: vi.fn(),
  openModal: spies.openModal, closeModal: spies.closeModal,
}));
vi.mock('../src/formats.js', async importOriginal => ({ ...await importOriginal(), SubFormats: {} }));
vi.mock('../src/substyle.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ASS_PLAY_RES: { x: 1920, y: 1080 }, getAllPresets: () => [], loadFonts: spies.loadFonts,
  };
});
vi.mock('../src/project-intake-engine.js', () => ({ buildSubtitleImportPlan: vi.fn() }));
vi.mock('../src/history.js', () => ({ recordHistory: vi.fn(), History: {
  committedSnapshot: () => ({ cues: structuredClone(State.cues), tracks: structuredClone(State.tracks),
    clips: structuredClone(State.clips), videoTracks: structuredClone(State.videoTracks),
    audioProject: structuredClone(State.audioProject), projectCanvas: structuredClone(State.projectCanvas) }),
} }));
vi.mock('../src/subtitles.js', () => ({ sortCues: vi.fn() }));
vi.mock('../src/timeline-renderer.js', () => ({ drawTimeline: vi.fn(), layoutTimeline: vi.fn() }));
vi.mock('../src/project.js', () => ({ Project: { unrestoredClips: () => [],
  onWorkspaceInvalidated: callback => { workspaceState.listeners.add(callback); return () => workspaceState.listeners.delete(callback); },
  captureWorkspaceOwnership: () => {
  const generation = workspaceState.generation;
  return () => generation === workspaceState.generation;
} } }));
vi.mock('../src/tcparse.js', () => ({ parseTimecodeInput: vi.fn() }));
vi.mock('../src/xlsx-export.js', () => ({ buildXLSX: vi.fn() }));
vi.mock('../src/notes.js', () => ({ renderNotes: vi.fn() }));
vi.mock('../src/audio-routing.js', () => ({
  AudioRouting: {
    openOutputSettings: spies.openOutputSettings,
    openDeliveryOutputSettings: spies.openDeliveryOutputSettings,
  },
}));

let State;
let resetAudioProject;
let ensureAudioBusCount;
let showExportVideoDialog;

beforeAll(async () => {
  window.subtool = {
    isDesktop: true,
    exportVideo: vi.fn(),
    getStartupFile: vi.fn().mockResolvedValue(null),
    listDir: vi.fn().mockResolvedValue([]),
    exportDirectory: vi.fn().mockResolvedValue(null),
  };
  ({ State, resetAudioProject, ensureAudioBusCount } = await import('../src/state.js'));
  ({ showExportVideoDialog } = await import('../src/subio.js'));
});

beforeEach(() => {
  document.body.innerHTML = '';
  spies.openModal.mockClear();
  spies.closeModal.mockClear();
  spies.openOutputSettings.mockClear();
  spies.openDeliveryOutputSettings.mockClear();
  resetAudioProject();
  ensureAudioBusCount(2);
  State.cues = [];
  State.notes = [];
  State.clips = [{
    id: 'program', path: 'C:/master/program.mov', primary: true,
    in: 0, out: 900, offset: 0, vtrack: 0,
  }];
  State.videoTracks = [{ name: 'V1', visible: true, locked: false }];
  State.mediaName = 'ST_交付測試.mov';
  State.videoWidth = 1920;
  State.videoHeight = 1080;
  State.projectCanvas = null;
  State.fps = 25;
  State.dropFrame = false;
  State.duration = 900;
  State.exportIn = 12;
  State.exportOut = 32;
  State.externalAudioState = [];
  mediaMock.tracks = [];
  workspaceState.generation++;
  window.subtool.exportVideo.mockReset();
  window.subtool.getStartupFile.mockResolvedValue(null);
  window.subtool.listDir.mockResolvedValue([]);
  window.subtool.exportDirectory.mockReset().mockResolvedValue(null);
});

describe('匯出交付清單', () => {
  it('每列依輸出 In/Out 顯示大小，修改碼率即更新該列', async () => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.delivery-size')).not.toBeNull());
    document.getElementById('evAddRowBtn').click();
    const estimates = [...document.querySelectorAll('.delivery-size')];
    const other = estimates[1].textContent;
    const bitrate = document.querySelector('.ev-kbps');
    bitrate.value = '4000';
    bitrate.dispatchEvent(new Event('input', { bubbles: true }));
    expect(estimates[0].textContent).toMatch(/預估約 1[01]([.]\d+)? MB/);
    expect(estimates[1].textContent).toBe(other);
  });
  it('影片書籤只提供備註書籤選項（無冗餘章節說明文字），勾選後仍保留自訂樣式字幕燒錄；初開視窗不預先亮缺少目錄紅框', async () => {
    State.notes = [{ time: 14, text: '備註檢查' }];
    State.cues = [{ start: 14, end: 16, text: '自訂樣式內容', style: { italic: true } }];
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-chapter-notes')).not.toBeNull());
    expect(document.querySelector('.ev-chapter-styled')).toBeNull();
    expect(document.querySelector('.delivery-option-help')).toBeNull();
    expect(document.body.textContent).not.toContain('寫入章節，供支援章節的播放器快速跳轉');
    expect(document.querySelector('[aria-label="影片書籤"]').querySelectorAll('input')).toHaveLength(1);
    // 尚未按送出前，空白儲存位置不預先亮紅框或底部錯誤橫幅
    expect(document.querySelector('.delivery-card').classList.contains('is-invalid')).toBe(false);
    expect(getComputedStyle(document.getElementById('evConflictMsg')).display).toBe('none');
    // 未填目錄直接按送出時，立即標示紅框與錯誤橫幅
    await spies.openModal.mock.calls.at(-1)[2].find(button => button.id === 'evSubmitBtn').act();
    expect(document.querySelector('.delivery-card').classList.contains('is-invalid')).toBe(true);
    expect(document.getElementById('evConflictMsg').textContent).toContain('缺少輸出目錄');
    const checkbox = document.querySelector('.ev-chapter-notes'); checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    const dir = document.querySelector('.ev-outdir'); dir.value = 'D:/交付'; dir.dispatchEvent(new Event('input', { bubbles: true }));
    window.subtool.exportVideo.mockResolvedValue('notes-only');
    await spies.openModal.mock.calls.at(-1)[2].find(button => button.id === 'evSubmitBtn').act();
    const job = window.subtool.exportVideo.mock.calls[0][0];
    expect(job.chapters).toEqual([{ start: 0, end: 2, title: '影片開始' }, { start: 2, end: 20, title: '備註：備註檢查', kind: 'note' }]);
    expect(job.assText).toContain('自訂樣式內容');
  });
  it.each([
    ['.ev-format', 'prores'], ['.ev-res', '720'], ['.ev-fps', '24'], ['.ev-tc', true],
  ])('變更 %s 後保留選定值，焦點回到視窗', async (selector, value) => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
    const control = document.querySelector(selector);
    control.focus();
    if (typeof value === 'boolean') control.checked = value;
    else control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
    const updated = document.querySelector(selector);
    expect(document.activeElement.matches('button, select, input')).toBe(false);
    if (typeof value === 'boolean') expect(updated.checked).toBe(value);
    else expect(updated.value).toBe(value);
  });

  it('編輯自訂寬高會保留輸入焦點、同列另一欄與其他輸出草稿', async () => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-res')).not.toBeNull());
    document.getElementById('evAddRowBtn').click();
    const name = document.querySelector('.ev-name[data-idx="1"]');
    name.value = '客戶保留名稱.mp4'; name.dispatchEvent(new Event('input', { bubbles: true }));
    const resolution = document.querySelector('.ev-res');
    resolution.focus(); resolution.value = 'custom'; resolution.dispatchEvent(new Event('change', { bubbles: true }));
    const width = document.querySelector('.ev-custom-width'), height = document.querySelector('.ev-custom-height');
    expect([width.value, height.value]).toEqual(['852', '480']);
    width.focus();
    for (const value of ['', '6', '64', '640']) {
      width.value = value; width.dispatchEvent(new Event('input', { bubbles: true }));
      expect(document.activeElement).toBe(width);
      expect(width.value).toBe(value);
      expect(height.value).toBe('480');
    }
    height.value = '720'; height.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.ev-res').value).toBe('custom');
    expect(document.querySelector('.ev-name').value).toContain('_640x720.mp4');
    expect(document.querySelector('.ev-kbps').value).toBe('1382');
    expect(document.querySelector('.ev-name[data-idx="1"]').value).toBe('客戶保留名稱.mp4');
    expect(document.querySelector('.ev-res[data-idx="1"]').value).toBe('0');
  });

  it('刪除或新增項目後不預選按鈕；清空清單會顯示新增指引', async () => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-del')).not.toBeNull());
    document.getElementById('evAddRowBtn').click();
    let remove = document.querySelector('.ev-del[data-idx="1"]');
    remove.focus(); remove.click();
    expect(document.activeElement.matches('button, select')).toBe(false);
    remove = document.querySelector('.ev-del');
    remove.focus(); remove.click();
    expect(document.querySelector('.delivery-empty')?.textContent).toContain('新增輸出項目');
    expect(document.activeElement.matches('button, select')).toBe(false);
    document.getElementById('evAddRowBtn').click();
    expect(document.querySelector('.delivery-empty')).toBeNull();
    expect(document.activeElement.matches('button, select')).toBe(false);
  });

  it('資料夾選取完成後保留目前欄位焦點與選取範圍，不搶回瀏覽按鈕', async () => {
    let finish;
    window.subtool.exportDirectory.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-dir-btn')).not.toBeNull());
    document.querySelector('.ev-dir-btn').click();
    const name = document.querySelector('.ev-name');
    name.focus(); name.setSelectionRange(2, 5);
    finish('D:/交付');
    await vi.waitFor(() => expect(document.querySelector('.ev-outdir').value).toBe('D:/交付'));
    const updated = document.querySelector('.ev-name');
    expect(document.activeElement === updated).toBe(true);
    expect([updated.selectionStart, updated.selectionEnd]).toEqual([2, 5]);
  });

  it('音訊子視窗取消後保留交付列與檔名，不預選音軌按鈕', async () => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-audio-btn')).not.toBeNull());
    document.getElementById('evAddRowBtn').click();
    const name = document.querySelector('.ev-name');
    name.value = '保留名稱.mp4'; name.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.ev-audio-btn[data-idx="1"]').click();
    spies.openDeliveryOutputSettings.mock.lastCall[1]({ saved: false });
    await vi.waitFor(() => expect(document.querySelector('.ev-audio-btn[data-idx="1"]')).not.toBeNull());
    expect(document.activeElement.matches('button, select')).toBe(false);
    expect(document.querySelector('.ev-name').value).toBe('保留名稱.mp4');
  });

  it('custom project canvas supplies a new delivery default while row overrides and fixed formats remain independent',async()=>{
    State.projectCanvas={width:1080,height:1920};
    await showExportVideoDialog();
    await vi.waitFor(()=>expect(document.querySelector('.ev-res')).not.toBeNull());
    const resolution=document.querySelector('.ev-res');
    expect(resolution.selectedOptions[0].textContent).toContain('1080');
    expect(resolution.selectedOptions[0].textContent).toContain('1920');
    resolution.value='720';resolution.dispatchEvent(new Event('change',{bubbles:true}));
    const outDir=document.querySelector('.ev-outdir');outDir.value='D:/交付';outDir.dispatchEvent(new Event('input',{bubbles:true}));
    window.subtool.exportVideo.mockResolvedValue('custom-canvas');
    await spies.openModal.mock.calls.at(-1)[2].find(button=>button.id==='evSubmitBtn').act();
    expect(window.subtool.exportVideo).toHaveBeenCalledWith(expect.objectContaining({width:404,height:720}));
    expect(State.projectCanvas).toEqual({width:1080,height:1920});
    await showExportVideoDialog();
    await vi.waitFor(()=>expect(document.querySelector('.ev-format')).not.toBeNull());
    const format=document.querySelector('.ev-format');format.value='airline-exw';format.dispatchEvent(new Event('change',{bubbles:true}));
    expect(document.querySelector('.ev-res').selectedOptions[0].textContent).toBe('640×360p');
    expect(State.projectCanvas).toEqual({width:1080,height:1920});
  });
  async function prepareRows(names = ['A.mp4', 'B.mp4', 'C.mp4']) {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-name')).not.toBeNull());
    for (let i = 1; i < names.length; i++) document.querySelector('#evAddRowBtn').click();
    [...document.querySelectorAll('.ev-name')].forEach((input, index) => {
      input.value = names[index]; input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    document.querySelectorAll('.ev-outdir').forEach(input => {
      input.value = 'D:/交付'; input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return spies.openModal.mock.calls.at(-1)[2].find(button => button.id === 'evSubmitBtn');
  }

  it('取消覆寫會保留交付草稿，再送出並確認只排入一次', async () => {
    installDialogMethods();
    window.subtool.listDir.mockResolvedValue(['A.mp4']);
    window.subtool.exportVideo.mockResolvedValue('job-A');
    const submit = await prepareRows(['A.mp4']);
    for (const choice of ['data-cancel', 'data-approve']) {
      const pending = submit.act();
      const dialog = await vi.waitFor(() => {
        const overlay = document.querySelector('dialog[open]');
        expect(overlay?.textContent).toContain('A.mp4');
        return overlay;
      });
      expect([...dialog.querySelectorAll('[data-enter-default]')]).toEqual([]);
      expect(dialog.querySelector('[data-approve]').getAttribute('aria-keyshortcuts')).toBeNull();
      expect(dialog.querySelector('[data-approve]').classList.contains('danger')).toBe(true);
      expect(document.activeElement).not.toBe(dialog.querySelector('[data-approve]'));
      expect(document.activeElement).not.toBe(dialog.querySelector('[data-cancel]'));
      expect(window.subtool.exportVideo).not.toHaveBeenCalled();
      expect(document.querySelector('.ev-name').value).toBe('A.mp4');
      dialog.querySelector('['+choice+']').click();
      await pending;
    }
    expect(window.subtool.exportVideo).toHaveBeenCalledOnce();
  });

  it('進行中 I 點的交付 ASS 使用收尾快照且不更動 live 打點', async () => {
    State.tracks=[{name:'字幕',visible:true}];
    State.cues=[{id:'pending',text:'測試',start:1,end:9,track:0,_tempEnd:true}];
    State.duration=10;State.exportIn=0;State.exportOut=10;State.fps=25;
    window.subtool.exportVideo.mockResolvedValue('job-A');
    const submit=await prepareRows(['A.mp4']);
    await submit.act();
    const [job]=window.subtool.exportVideo.mock.calls[0];
    expect(job.assTiming).toBe('output-fields');
    expect(job.assText).toMatch(/Dialogue:.*0:00:00\.50,0:00:01\.50/); // 1–3 s at 50 fields/s
    expect(State.cues[0]).toMatchObject({start:1,end:9,_tempEnd:true});
  });

  it('第二份加入失敗後只保留失敗及未送出列，重試不重送第一份成功工作', async () => {
    const submit = await prepareRows();
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.subtool.exportVideo.mockResolvedValueOnce('job-A').mockRejectedValueOnce(new Error('磁碟寫入失敗'))
      .mockResolvedValueOnce('job-B').mockResolvedValueOnce('job-C');
    try {
      await submit.act();
      expect([...document.querySelectorAll('.ev-name')].map(input => input.value)).toEqual(['B.mp4', 'C.mp4']);
      await submit.act();
      expect(window.subtool.exportVideo.mock.calls.map(([job]) => job.defaultName)).toEqual(['A.mp4', 'B.mp4', 'B.mp4', 'C.mp4']);
    } finally { warning.mockRestore(); }
  });

  it('從儲存位置切到檔名時保留點擊目標，不重建正在聚焦的欄位', async () => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-name')).not.toBeNull());
    const name = document.querySelector('.ev-name');
    const outDir = document.querySelector('.ev-outdir');
    outDir.value = 'D:/交付';
    outDir.dispatchEvent(new Event('change', { bubbles: true }));

    expect(name.isConnected).toBe(true);
    name.focus();
    expect(document.activeElement).toBe(name);
    name.value = '客戶版.mp4';
    name.dispatchEvent(new Event('change', { bubbles: true }));
    expect(outDir.isConnected).toBe(true);
  });

  it('檔名欄位仍在編輯時送出，使用畫面上的檔名建立工作', async () => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-name')).not.toBeNull());
    const outDir = document.querySelector('.ev-outdir');
    outDir.value = 'D:/交付';
    outDir.dispatchEvent(new Event('change', { bubbles: true }));

    const name = document.querySelector('.ev-name');
    name.value = '客戶版.mp4';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const submit = spies.openModal.mock.calls.at(-1)[2].find(button => button.id === 'evSubmitBtn');
    await submit.act();

    expect(window.subtool.exportVideo).toHaveBeenCalledWith(expect.objectContaining({
      defaultName: '客戶版.mp4',
      outPath: 'D:/交付/客戶版.mp4',
    }));
  });

  it('自訂寬高須通過驗證才可加入序列，修正後送出明確的雙軸規格', async () => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-res')).not.toBeNull());
    const resolution = document.querySelector('.ev-res');
    resolution.value = 'custom';
    resolution.dispatchEvent(new Event('change', { bubbles: true }));
    const width = document.querySelector('.ev-custom-width'), height = document.querySelector('.ev-custom-height');
    const outDir = document.querySelector('.ev-outdir');
    outDir.value = 'D:/交付';
    outDir.dispatchEvent(new Event('input', { bubbles: true }));
    const submit = spies.openModal.mock.calls.at(-1)[2].find(button => button.id === 'evSubmitBtn');
    for (const [w,h] of [['', '720'], ['640','721'], ['8192','8192']]) {
      width.value = w; height.value = h;
      height.dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.getElementById('evConflictMsg').textContent).toContain('自訂寬度與高度');
      await submit.act();
      expect(window.subtool.exportVideo).not.toHaveBeenCalled();
      expect([width.value, height.value]).toEqual([w,h]);
    }
    width.value = '640'; height.value = '720';
    width.dispatchEvent(new Event('input', { bubbles: true }));
    window.subtool.exportVideo.mockResolvedValue('job-custom');
    await submit.act();
    expect(window.subtool.exportVideo).toHaveBeenCalledWith(expect.objectContaining({
      width: 640, height: 720, targetW: 640, targetH: 720, defaultName: expect.stringContaining('_640x720.mp4'),
    }));
  });

  it('依需求列出十一種交付格式，MP3 緊接 WAV，含 XDCAM HD 50 NTSC，兩種 DMPES 碼率獨立', async () => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-format')).not.toBeNull());
    expect([...document.querySelector('.ev-format').options].map(option => option.textContent)).toEqual([
      'ProRes422HQ-MOV', 'H264-MP4', 'WAV', 'MP3', 'XDCAM HD 50 NTSC (MXF)', 'DVD-ISO (4.5G)', 'BD-ISO (24G)', 'MOD-FHD',
      '航空-DMPES-H264-1.5M (立體聲)', '航空-DMPES-H264-4M (立體聲)', '航空-exW-H264-500K (立體聲)',
    ]);
  });

  it.each([
    ['dvd-iso', '720×480i', '29.97', '4.5 GB', '8'],
    ['bd-iso', '1920×1080i', '25', '24 GB', '32'],
  ])('%s 顯示容量、無選單與自動碼率，不提供誤導的固定碼率欄位', async (formatName, resolutionText, fps, capacity, streamLimit) => {
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-format')).not.toBeNull());
    const format = document.querySelector('.ev-format');
    format.value = formatName;
    format.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.ev-res').selectedOptions[0].textContent).toBe(resolutionText);
    expect(document.querySelector('.ev-res').disabled).toBe(true);
    expect(document.querySelector('.ev-fps').value).toBe(fps);
    expect(document.querySelector('.ev-fps').disabled).toBe(formatName !== 'bd-iso');
    if (formatName === 'bd-iso') {
      expect([...document.querySelector('.ev-fps').options].map(option => Number(option.value)))
        .toEqual([25, 29.97]);
      const select = document.querySelector('.ev-fps');
      select.value = '29.97';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.querySelector('.ev-res').selectedOptions[0].textContent).toBe('1920×1080i');
      expect(document.querySelector('.ev-name').value).toContain('_1080i_29.97fps.iso');
    }
    expect(document.querySelector('.ev-kbps')).toBeNull();
    expect(document.querySelector('.delivery-disc-bitrate').textContent).toContain('碼率依片長與容量自動計算');
    expect(document.querySelector('.ev-name').value.endsWith('.iso')).toBe(true);
    const detail = document.querySelector('.delivery-disc-output');
    expect(getComputedStyle(detail).display).not.toBe('none');
    expect(detail.textContent).toContain(capacity);
    expect(detail.textContent).toContain('無選單、放入即播放');
    expect(detail.textContent).toContain('字幕依交付設定燒錄');
    expect(document.body.textContent).toContain(`最多 ${streamLimit} 條 Mono / Stereo / Lt/Rt / 2.1 / 5.1`);
    expect(State.fps).toBe(25);
  });

  it('專案 FPS 高於 29.97 時停用 BD 格式選項', async () => {
    State.fps = 30;
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-format')).not.toBeNull());
    expect(document.querySelector('.ev-format option[value="bd-iso"]').disabled).toBe(true);
  });

  it.each([
    ['airline-exw', '640×360p', '.mpg', 'AAC-LC / ADTS', '500'],
    ['airline-dmpes', '720×480p', '.mpg', 'AAC-LC / ADTS', '1500'],
    ['airline-dmpes-4m', '720×480p', '.mpg', 'AAC-LC / ADTS', '4000'],
  ])('%s 提供固定循序掃描規格並直接合成 MPG', async (formatName, resolutionText, extension, audioLabel, videoKbps) => {
    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));
    const format = document.querySelector('.ev-format');
    format.value = formatName;
    format.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.ev-format').value).toBe(formatName);
    const resolution = document.querySelector('.ev-res');
    expect(resolution.selectedOptions[0].textContent).toBe(resolutionText);
    expect(resolution.disabled).toBe(true);
    expect(document.querySelector('.ev-fps').value).toBe('29.97');
    expect(document.querySelector('.ev-fps').disabled).toBe(true);
    expect(document.querySelector('.ev-kbps').value).toBe(videoKbps);
    expect(document.querySelector('.ev-kbps').disabled).toBe(true);
    expect(document.querySelector('.ev-name').value.endsWith(extension)).toBe(true);
    expect(document.body.textContent).toContain(audioLabel);
    expect(document.body.textContent).toContain(formatName === 'airline-exw' ? '48 kHz / 64 kbps' : '48 kHz / 128 kbps');
    expect(document.querySelector('.delivery-airline-output').textContent).toContain('自動合成影音');
    expect(document.querySelector('.delivery-airline-output').textContent).toContain('.mpg（MPEG-TS）');
    if (formatName.startsWith('airline-dmpes')) expect(document.querySelector('.delivery-airline-output').textContent).toContain('16:9');
    expect(document.body.textContent).not.toContain('Manzanita');
    expect(State.fps).toBe(25);
  });

  it('航空 MPG 已存在時顯示覆寫警告，只檢查目前會輸出的成品', async () => {
    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));
    const format = document.querySelector('.ev-format');
    format.value = 'airline-dmpes';
    format.dispatchEvent(new Event('change', { bubbles: true }));
    const name = document.querySelector('.ev-name');
    name.value = 'flight.mpg';
    name.dispatchEvent(new Event('change', { bubbles: true }));
    window.subtool.listDir.mockResolvedValue(['flight.mpg', 'flight.aac', 'flight.manzanita.cfg']);
    const outDir = document.querySelector('.ev-outdir');
    outDir.value = 'D:/交付';
    outDir.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 25));
    const message = document.getElementById('evConflictMsg');
    expect(message.textContent).toContain('flight.mpg');
    expect(message.textContent).not.toContain('flight.aac');
    expect(message.textContent).not.toContain('flight.manzanita.cfg');
    expect(getComputedStyle(message).display).not.toBe('none');
  });

  it.each(['.ev-outdir', '.ev-name'])('輸入 %s 時立即撤銷舊目錄檢查的晚到錯誤', async selector => {
    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));
    let rejectOld;
    window.subtool.listDir.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    const outDir = document.querySelector('.ev-outdir');
    outDir.value = 'D:/舊目錄';
    outDir.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(rejectOld).toBeTypeOf('function'));
    const input = document.querySelector(selector);
    input.value = selector === '.ev-outdir' ? 'D:/新目錄' : '新名稱.mp4';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    rejectOld(new Error('舊目錄無法讀取'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.getElementById('evConflictMsg').textContent).not.toContain('舊目錄');
  });

  it('舊匯出視窗的目錄選擇結果不能寫進重新開啟的視窗', async () => {
    let finishPicker;
    window.subtool.exportDirectory.mockImplementation(() => new Promise(resolve => { finishPicker = resolve; }));
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-dir-btn')).not.toBeNull());
    document.querySelector('.ev-dir-btn').click();
    expect(window.subtool.exportDirectory).toHaveBeenCalledTimes(1);

    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-outdir')).not.toBeNull());
    finishPicker('D:/舊視窗');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(document.querySelector('.ev-outdir').value).toBe('');
  });

  it('選擇資料夾期間較新的手動目錄輸入優先', async () => {
    let finishPicker;
    window.subtool.exportDirectory.mockImplementation(() => new Promise(resolve => { finishPicker = resolve; }));
    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-dir-btn')).not.toBeNull());
    document.querySelector('.ev-dir-btn').click();
    const outDir = document.querySelector('.ev-outdir');
    outDir.value = 'D:/新輸入';
    outDir.dispatchEvent(new Event('input', { bubbles: true }));
    finishPicker('D:/舊選擇');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(document.querySelector('.ev-outdir').value).toBe('D:/新輸入');
  });

  it('MOD-FHD 顯示鎖定規格、TS 檔名與 AAC 音訊，仍可指定 bus 與燒入 TC', async () => {
    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));
    const format = document.querySelector('.ev-format');
    format.value = 'mod-fhd';
    format.dispatchEvent(new Event('change', { bubbles: true }));

    const resolution = document.querySelector('.ev-res');
    expect(resolution.value).toBe('1080');
    expect(resolution.selectedOptions[0].textContent).toBe('1920×1080i');
    expect(resolution.disabled).toBe(true);
    expect(document.querySelector('.ev-fps').value).toBe('29.97');
    expect(document.querySelector('.ev-fps').disabled).toBe(true);
    expect(document.querySelector('.ev-kbps').value).toBe('7280');
    expect(document.querySelector('.ev-kbps').disabled).toBe(true);
    expect(document.querySelector('.ev-name').value).toBe('ST_交付測試_MOD-FHD_1080i_29.97fps.ts');
    expect(document.body.textContent).toContain('MPEG-2 AAC-LC / ADTS');
    expect(document.body.textContent).toContain('48 kHz / 256 kbps');

    const timecode = document.querySelector('.ev-tc');
    timecode.checked = true;
    timecode.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.ev-name').value).toBe('ST_交付測試_MOD-FHD_1080i_29.97fps_TC.ts');
    document.querySelector('.ev-audio-btn').click();
    expect(spies.openDeliveryOutputSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        streams: [expect.objectContaining({ layout: 'stereo', busIds: State.audioProject.buses.map(bus => bus.id) })],
      }),
      expect.any(Function), { deliveryFormat: 'mod-fhd' },
    );
    expect(State.audioProject.exportLayout.streams).toHaveLength(2);
    expect(State.fps).toBe(25);

    spies.openDeliveryOutputSettings.mock.calls[0][1]({ saved: false });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(document.querySelector('.ev-format').value).toBe('mod-fhd');
    expect(document.querySelector('.ev-fps').disabled).toBe(true);
    expect(document.querySelector('.ev-tc').checked).toBe(true);
    const backToMp4 = document.querySelector('.ev-format');
    backToMp4.value = 'h264';
    backToMp4.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.ev-res').disabled).toBe(false);
    expect(document.querySelector('.ev-fps').disabled).toBe(false);
    expect(document.querySelector('.ev-kbps').disabled).toBe(false);
  });

  it('MOD-FHD 的多串流音訊顯示阻擋訊息並保留音軌修正入口', async () => {
    ensureAudioBusCount(6);
    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));
    const outDir = document.querySelector('.ev-outdir');
    outDir.value = 'D:/交付';
    outDir.dispatchEvent(new Event('change', { bubbles: true }));
    const format = document.querySelector('.ev-format');
    format.value = 'mod-fhd';
    format.dispatchEvent(new Event('change', { bubbles: true }));

    const message = document.getElementById('evConflictMsg');
    expect(message.textContent).toContain('MOD-FHD 需要單一 Stereo');
    expect(getComputedStyle(message).display).toBe('flex');
    expect(document.querySelector('.ev-audio-btn').disabled).toBe(false);
    expect(State.audioProject.exportLayout.streams).toHaveLength(6);
  });

  it('可逐列選 FPS，折返音軌設定仍保留，WAV 隱藏 FPS', async () => {
    await showExportVideoDialog();
    await new Promise(resolve=>setTimeout(resolve,25));
    const select = document.querySelector('.ev-fps');
    expect(select.value).toBe('0');
    expect([...select.options].map(o=>o.value)).toEqual(['0','23.976','24','25','29.97','30','48','50','59.94','60']);
    select.value='29.97';select.dispatchEvent(new Event('change',{bubbles:true}));
    expect(document.querySelector('.ev-name').value).toContain('_29.97fps');
    document.querySelector('.ev-audio-btn').click();
    const callback=spies.openDeliveryOutputSettings.mock.calls[0][1];
    callback({saved:false});
    await new Promise(resolve=>setTimeout(resolve,25));
    expect(document.querySelector('.ev-fps').value).toBe('29.97');
    const format=document.querySelector('.ev-format');format.value='wav';format.dispatchEvent(new Event('change',{bubbles:true}));
    expect(document.querySelector('.ev-fps')).toBeNull();
    expect(State.fps).toBe(25);expect(State.exportIn).toBe(12);expect(State.exportOut).toBe(32);
  });
  it('不把 startup 專案所在資料夾誤當成已授權的交付輸出目錄', async () => {
    window.subtool.getStartupFile.mockResolvedValue('C:\\Projects\\cut.subtool');

    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(document.querySelector('.ev-outdir')?.value).toBe('');
  });

  it.each(['wav','mp3'])('%s 列仍可設定音軌，隱藏所有影像選項並顯示實際輸出範圍的時長', async formatName => {
    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));

    const duration = document.getElementById('evOutputDuration');
    expect(duration?.dataset.seconds).toBe('20');
    expect(duration?.textContent).toContain('00:00:20:00');
    expect(duration?.textContent).not.toContain('00:15:00:00');

    const format = document.querySelector('.ev-format');
    format.value = formatName;
    format.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.ev-res,.ev-fps,.ev-tc,.ev-kbps,.ev-chapter-notes,.delivery-sub-chip')).toBeNull();
    expect(document.querySelector('.ev-name').value.endsWith('.'+formatName)).toBe(true);

    if (formatName === 'mp3') {
      const rates = document.querySelector('.ev-mp3-kbps');
      expect(rates.closest('.delivery-spec-grid')).toBe(document.querySelector('.ev-format').closest('.delivery-spec-grid'));
      expect(document.querySelector('.delivery-card-options .ev-mp3-kbps')).toBeNull();
      expect([...rates.options].map(option => Number(option.value))).toEqual([96, 128, 160, 192, 224, 256, 320]);
      expect(rates.value).toBe('320');
      rates.value = '256';
      rates.dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.querySelector('.ev-mp3-kbps').value).toBe('256');
    } else {
      expect(document.querySelector('.ev-mp3-kbps')).toBeNull();
      expect(document.querySelector('.delivery-spec-grid').children).toHaveLength(1);
    }
    const audioButton = document.querySelector('.ev-audio-btn');
    expect(audioButton).not.toBeNull();
    expect(audioButton.disabled).toBe(false);
    audioButton.click();
    expect(spies.openDeliveryOutputSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        buses: State.audioProject.buses,
        streams: State.audioProject.exportLayout.streams,
      }),
      expect.any(Function), { deliveryFormat: formatName }
    );
    // 交付列的設定視窗只拿深複製草稿，不暫時覆寫正在播放專案的 State。
    expect(State.audioProject.buses).toHaveLength(2);
    expect(State.audioProject.exportLayout.streams).toHaveLength(2);
  });

  it.each(['h264', 'wav'])('%s 交付列保存後顯示快照的左右聲道，不改其他輸出', async formatName => {
    ensureAudioBusCount(8);
    const buses = structuredClone(State.audioProject.buses);
    await prepareRows(['Stereo', 'Full']);
    const format = document.querySelector('.ev-format');
    format.value = formatName;
    format.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('.ev-audio-btn').click();
    const [draft, done] = spies.openDeliveryOutputSettings.mock.lastCall;
    // 視窗開啟後的即時音軌順序不能污染這次交付的快照。
    State.audioProject.buses.reverse();
    done({ saved: true, spec: { ...draft, buses: buses.slice(6),
      streams: [{ id: 'pair', layout: 'stereo', busIds: buses.slice(6).map(bus => bus.id) }],
      ...(formatName === 'wav' ? { wavBusIds: buses.slice(6).map(bus => bus.id) } : {}) } });
    await vi.waitFor(() => expect(document.querySelector('.delivery-audio-info')?.textContent).toContain('左 ← A7、右 ← A8'));
    expect(document.querySelectorAll('.delivery-audio-info')[1].textContent).not.toContain('左 ← A7');
    if (formatName === 'h264') {
      const wav = document.querySelector('.ev-format');
      wav.value = 'wav'; wav.dispatchEvent(new Event('change', { bubbles: true }));
      expect(document.querySelector('.delivery-audio-info').textContent).toContain('Stereo（2 軌） · 左 ← A7、右 ← A8');
    }
    document.querySelector('.ev-audio-btn').click();
    expect(spies.openDeliveryOutputSettings.mock.lastCall[0].streams[0].busIds).toEqual(buses.slice(6).map(bus => bus.id));
    expect(State.audioProject.buses).toHaveLength(8);
    expect(State.audioProject.exportLayout.streams).toHaveLength(8);
  });

  /* 長檔名與目錄需要各自伸縮，規格、檔案位置、音訊與字幕則要有清楚的分區。 */
  it('交付項目以規格、檔案位置、音訊與字幕分區並標示欄位', async () => {
    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));

    const card = document.querySelector('.delivery-card');
    expect(card.querySelector('.delivery-card-head .ev-del')).not.toBeNull();
    const spec = card.querySelector('.delivery-spec-grid');
    expect(spec.querySelector('.ev-format')).not.toBeNull();
    expect(spec.querySelector('.ev-res')).not.toBeNull();
    expect(spec.querySelector('.ev-fps')).not.toBeNull();
    expect(spec.querySelector('.ev-kbps')).not.toBeNull();
    expect(spec.textContent).toContain('交付格式');
    expect(spec.textContent).toContain('畫面尺寸');
    expect(spec.textContent).toContain('影格率');
    expect(spec.textContent).toContain('視訊碼率');

    const output = card.querySelector('.delivery-output-grid');
    expect(output.querySelector('.ev-name')).not.toBeNull();
    expect(output.querySelector('.ev-outdir')).not.toBeNull();
    expect(output.querySelector('.ev-dir-btn')).not.toBeNull();
    expect(output.querySelector('.ev-audio-btn')).toBeNull();
    expect(output.querySelector('.ev-tc')).toBeNull();
    expect(output.textContent).toContain('輸出檔名');
    expect(output.textContent).toContain('儲存位置');

    const options = card.querySelector('.delivery-card-options');
    expect(options.querySelector('.ev-audio-btn')).not.toBeNull();
    expect(options.querySelector('.ev-tc')).not.toBeNull();
    expect(options.querySelector('.delivery-sub-chip')).not.toBeNull();
    expect(document.querySelector('#evRowCount').textContent).toBe('1 項');
    expect(card.querySelector('.ev-name').title).toBe(card.querySelector('.ev-name').value);
    expect(card.querySelector('.ev-format').title).toBe(card.querySelector('.ev-format').selectedOptions[0].textContent);

    document.querySelector('#evAddRowBtn').click();
    expect(document.querySelector('#evRowCount').textContent).toBe('2 項');
    expect(document.activeElement.matches('button, select')).toBe(false);
  });

  it('支援在對話框切換「各個片段獨立匯出」與「將空白區塊當作切割點」並獨立排入佇列', async () => {
    State.exportIn = null;
    State.exportOut = null;
    State.clips = [
      { id: 'c1', name: '片段1', path: 'C:/master/program.mov', in: 0, out: 5, offset: 0, vtrack: 0 },
      { id: 'c2', name: '片段2', path: 'C:/master/program.mov', in: 5, out: 8, offset: 10, vtrack: 0 },
      { id: 'c3', name: '片段3', path: 'C:/master/program.mov', in: 8, out: 12, offset: 13, vtrack: 0 },
    ];
    State.duration = 17;

    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-outdir')).not.toBeNull());

    const preview = document.getElementById('evSplitPreview');
    expect(preview.hidden).toBe(true);

    // 切換為「將各個片段獨立匯出」（3 段）
    document.querySelector('[data-split-mode="clips"]').click();
    expect(preview.hidden).toBe(false);
    expect(document.querySelectorAll('.delivery-split-chip')).toHaveLength(3);
    expect(document.getElementById('evRowCount').textContent).toBe('1 組規格（共 3 個檔案）');
    expect(document.querySelector('.delivery-split-name-hint').textContent).toContain('_01.mp4 ～');
    expect(document.querySelector('.delivery-split-name-hint').textContent).toContain('_03.mp4');

    // 切換為「將空白區塊當作切割點」（c2 與 c3 緊貼合併 -> 2 段）
    document.querySelector('[data-split-mode="gaps"]').click();
    expect(document.querySelectorAll('.delivery-split-chip')).toHaveLength(2);
    expect(document.getElementById('evRowCount').textContent).toBe('1 組規格（共 2 個檔案）');

    const dir = document.querySelector('.ev-outdir');
    dir.value = 'D:/交付';
    dir.dispatchEvent(new Event('input', { bubbles: true }));
    window.subtool.exportVideo.mockImplementation(async job => `id-${job.defaultName}`);

    await spies.openModal.mock.calls.at(-1)[2].find(b => b.id === 'evSubmitBtn').act();
    expect(window.subtool.exportVideo).toHaveBeenCalledTimes(2);
    const jobs = window.subtool.exportVideo.mock.calls.map(([j]) => j);
    expect(jobs[0].defaultName).toMatch(/_01\.mp4$/);
    expect(jobs[1].defaultName).toMatch(/_02\.mp4$/);
    expect(jobs.map(j => j.duration)).toEqual([5, 7]);
  });

  it('開啟匯出影片對話框時先等待 loadFonts 完成，確保字幕字型家族、字級度量與底色量測與編輯模式一致', async () => {
    let finishFonts;
    spies.loadFonts.mockImplementationOnce(() => new Promise(resolve => { finishFonts = resolve; }));
    const opening = showExportVideoDialog();
    expect(spies.openModal).not.toHaveBeenCalled();
    finishFonts();
    await opening;
    expect(spies.openModal).toHaveBeenCalledTimes(1);
  });

  it('已設定 5.1-FM 時匯出卡片不顯示降混捷徑按鈕，改由「設定輸出音軌」設定降混後仍顯示降混明細與 MOD 交付資格', async () => {
    ensureAudioBusCount(6);
    const ids = State.audioProject.buses.map(b => b.id);
    State.audioProject.exportLayout = {
      streams: [{ id: 's51', name: '5.1-FM', layout: '5.1', busIds: ids }],
    };

    await showExportVideoDialog();
    await vi.waitFor(() => expect(document.querySelector('.ev-audio-btn')).not.toBeNull());

    expect(document.querySelector('.ev-name').value).toContain('_51FM.mp4');
    // 交付卡片不再放 5.1 → 2.0 降混捷徑按鈕，統一進入「設定輸出音軌」調整
    expect(document.querySelector('.ev-downmix-btn')).toBeNull();
    expect(document.querySelector('.ev-audio-btn').textContent).toBe('設定輸出音軌');

    // 模擬經由「設定輸出音軌」完成 5.1 → 2.0 降混設定並返回交付對話框
    spies.openDeliveryOutputSettings.mockImplementationOnce((spec, onBack) => {
      onBack({
        saved: true,
        spec: {
          ...spec,
          streams: [{ id: 's51', name: '2.0-FM', layout: 'stereoFrom51', busIds: ids }],
        },
      });
    });
    document.querySelector('.ev-audio-btn').click();
    await vi.waitFor(() => expect(document.querySelector('.delivery-downmix-badge')).not.toBeNull());

    expect(document.querySelector('.ev-downmix-btn')).toBeNull();
    expect(document.querySelector('.ev-name').value).toContain('_20FM.mp4');
    expect(document.querySelector('.delivery-audio-info').textContent).toContain('2.0（5.1 降混） (2 軌)');
    const detailText = document.querySelector('.delivery-downmix-detail')?.textContent || '';
    expect(detailText).toContain('A1(L) 0dB');
    expect(detailText).toContain('A3(C) −3dB');
    expect(detailText).toContain('A4(LFE) −6dB');
    expect(detailText).toContain('A5(Ls) −3dB');
    expect(detailText).toContain('A2(R) 0dB');
    expect(detailText).toContain('A6(Rs) −3dB');

    // 切為 MOD-FHD 時無阻擋錯誤，送出 job 帶入 stereoFrom51 與全部 6 條 bus
    const fmt = document.querySelector('.ev-format');
    fmt.value = 'mod-fhd';
    fmt.dispatchEvent(new Event('change', { bubbles: true }));
    const dir = document.querySelector('.ev-outdir');
    dir.value = 'D:/交付';
    dir.dispatchEvent(new Event('input', { bubbles: true }));
    window.subtool.exportVideo.mockResolvedValue('dm-job-1');

    await spies.openModal.mock.calls.at(-1)[2].find(b => b.id === 'evSubmitBtn').act();
    expect(window.subtool.exportVideo).toHaveBeenCalledTimes(1);
    const job = window.subtool.exportVideo.mock.calls[0][0];
    expect(job.format).toBe('mod-fhd');
    expect(job.audioPlan.streams).toEqual([
      expect.objectContaining({ layout: 'stereoFrom51', name: '2.0-FM', busIds: ids }),
    ]);
  });

  it('XDCAM HD 50 NTSC (MXF) 鎖定 1920×1080 與 50000 kbps，支援 29.97p／29.97i／23.976p 切換並保留多組音訊交付', async () => {
    ensureAudioBusCount(8);
    const ids = State.audioProject.buses.map(b => b.id);
    State.audioProject.exportLayout = {
      streams: [
        { id: 's51', name: '5.1-FM', layout: '5.1', busIds: ids.slice(0, 6) },
        { id: 's20', name: '2.0-FM', layout: 'stereo', busIds: ids.slice(6, 8) },
      ],
    };

    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));

    const format = document.querySelector('.ev-format');
    format.value = 'xdcam-hd50';
    format.dispatchEvent(new Event('change', { bubbles: true }));

    // 預設進入 29.97p (30p) 漸進式，鎖定 1920×1080 與 50000 kbps
    expect(document.querySelector('.ev-res').selectedOptions[0].textContent).toBe('1920×1080p');
    expect(document.querySelector('.ev-res').disabled).toBe(true);
    expect(document.querySelector('.ev-kbps').value).toBe('50000');
    expect(document.querySelector('.ev-kbps').disabled).toBe(true);
    const fpsSel = document.querySelector('.ev-fps');
    expect(fpsSel.disabled).toBe(false);
    expect([...fpsSel.options].map(o => o.value)).toEqual(['29.97p', '29.97i', '23.976p']);
    expect(fpsSel.value).toBe('29.97p');
    expect(document.querySelector('.ev-name').value).toBe('ST_交付測試_XDCAM-HD50_1080p_29.97fps_51FM+20FM.mxf');
    expect(document.querySelector('.delivery-audio-info').textContent).toContain('離散單聲道');
    expect(document.body.textContent).toContain('MXF OP1a');

    // 切換為 29.97i 上圖場優先，畫面尺寸與檔名同步切為 1080i
    fpsSel.value = '29.97i';
    fpsSel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.ev-res').selectedOptions[0].textContent).toBe('1920×1080i');
    expect(document.querySelector('.ev-name').value).toBe('ST_交付測試_XDCAM-HD50_1080i_29.97fps_51FM+20FM.mxf');

    // 進音軌設定再折返後仍維持 29.97i
    document.querySelector('.ev-audio-btn').click();
    expect(spies.openDeliveryOutputSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ streams: expect.arrayContaining([expect.objectContaining({ layout: '5.1' })]) }),
      expect.any(Function),
      { deliveryFormat: 'xdcam-hd50' },
    );
    spies.openDeliveryOutputSettings.mock.calls.at(-1)[1]({ saved: false });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(document.querySelector('.ev-fps').value).toBe('29.97i');
    expect(document.querySelector('.ev-res').selectedOptions[0].textContent).toBe('1920×1080i');

    // 切換為 23.976p 並送出，確認 payload 帶入正確 format / fps / scan / 8ch audioPlan
    const fpsAfter = document.querySelector('.ev-fps');
    fpsAfter.value = '23.976p';
    fpsAfter.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.ev-name').value).toBe('ST_交付測試_XDCAM-HD50_1080p_23.976fps_51FM+20FM.mxf');

    const dir = document.querySelector('.ev-outdir');
    dir.value = 'D:/交付';
    dir.dispatchEvent(new Event('input', { bubbles: true }));
    window.subtool.exportVideo.mockResolvedValue('xdcam-job-1');

    await spies.openModal.mock.calls.at(-1)[2].find(b => b.id === 'evSubmitBtn').act();
    expect(window.subtool.exportVideo).toHaveBeenCalledTimes(1);
    const job = window.subtool.exportVideo.mock.calls[0][0];
    expect(job).toMatchObject({
      format: 'xdcam-hd50',
      width: 1920,
      height: 1080,
      fps: 23.976,
      scan: 'progressive',
      videoKbps: 50000,
    });
    expect(job.audioPlan.streams).toHaveLength(2);
  });

  it('多語字幕與音訊未配對時顯示警示，一鍵配對保留 M&E，並支援依字幕分組批次建列、複製、套用資料夾與子視窗 Esc 返回', async () => {
    ensureAudioBusCount(14);
    const ids = State.audioProject.buses.map(b => b.id);
    State.tracks = [
      { name: 'CH_國語_對白01', visible: true, locked: false },
      { name: 'CH_國語_字卡01', visible: true, locked: false },
      { name: 'CH_英語_對白01', visible: false, locked: false },
      { name: 'CH_英語_字卡01', visible: false, locked: false },
    ];
    State.cues = [
      { id: 'q1', track: 0, start: 1, end: 2, text: '國語對白', timed: true },
      { id: 'q2', track: 2, start: 1, end: 2, text: '英音中字', timed: true },
    ];
    State.audioProject.exportLayout = {
      streams: [
        { id: 'cmn51', name: '5.1FM-國語', role: '5.1FM', language: 'cmn', layout: '5.1', busIds: ids.slice(0, 6) },
        { id: 'eng51', name: '5.1FM-英語', role: '5.1FM', language: 'eng', layout: '5.1', busIds: ids.slice(6, 12) },
        { id: 'me20', name: '2.0ME', role: '2.0ME', language: 'zxx', layout: 'stereo', busIds: ids.slice(12, 14) },
      ],
    };

    await showExportVideoDialog();
    await new Promise(resolve => setTimeout(resolve, 25));

    // 首列改選 CH_英語，此時音訊包含國語與英語（尚無 mismatch），先將首列音訊設成僅國語 + M&E 觸發 mismatch 警示
    const subSel = document.querySelector('.ev-sub-sel');
    subSel.value = 'group:CH_國語';
    subSel.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('.ev-pair-audio-btn').click();
    // 切換字幕為 CH_英語，因音訊目前是國語 + ME，立即顯示語言未配對警示
    const subSel2 = document.querySelector('.ev-sub-sel');
    subSel2.value = 'group:CH_英語';
    subSel2.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.querySelector('.delivery-lang-mismatch')?.textContent).toContain('語言未配對');

    // 點擊「配對英語音軌」後自動帶入 5.1FM-英語（M&E 預設不勾選），警示消失
    document.querySelector('.ev-pair-audio-btn').click();
    expect(document.querySelector('.delivery-lang-mismatch')).toBeNull();
    expect(document.querySelector('.delivery-audio-info').textContent).toContain('5.1-英語 (6 軌)');

    // 開啟自訂多選字幕子視窗後按 Esc (onDismiss)，不遺失既有草稿並安全回到交付清單
    const subSel3 = document.querySelector('.ev-sub-sel');
    subSel3.value = '__pick_multi__';
    subSel3.dispatchEvent(new Event('change', { bubbles: true }));
    const pickCall = spies.openModal.mock.calls.at(-1);
    expect(pickCall[0]).toContain('選擇要燒錄的字幕軌');
    expect(pickCall[3]?.closeOnBackdrop).toBe(false);
    pickCall[3].onDismiss();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(document.querySelectorAll('.delivery-card')).toHaveLength(1);
    expect(document.querySelector('.delivery-audio-info').textContent).toContain('5.1-英語 (6 軌)');

    // 點擊「依字幕分組建立 2 語列」新增兩列多語交付，再測試「套用全部」資料夾與總容量顯示
    const dir0 = document.querySelector('.ev-outdir');
    dir0.value = 'D:/多語交付';
    dir0.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('evBatchLangBtn').click();
    expect(document.querySelectorAll('.delivery-card')).toHaveLength(3);
    expect(document.getElementById('evTotalSize')?.textContent).toContain('合計預估約');

    // 修改第 1 列資料夾並按「套用全部」同步至所有列
    const firstDir = document.querySelector('.ev-outdir[data-idx="0"]');
    firstDir.value = 'E:/統一輸出';
    firstDir.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('.ev-dir-all-btn[data-idx="0"]').click();
    expect([...document.querySelectorAll('.ev-outdir')].map(el => el.value)).toEqual([
      'E:/統一輸出', 'E:/統一輸出', 'E:/統一輸出',
    ]);

    // 複製列按鈕可在指定列後方複製一列
    document.querySelector('.ev-dup[data-idx="0"]').click();
    expect(document.querySelectorAll('.delivery-card')).toHaveLength(4);
  });
});
