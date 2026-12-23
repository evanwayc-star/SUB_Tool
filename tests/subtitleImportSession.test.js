// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareSubtitleFileExport } from '../src/subtitle-file-export.js';

const workflow=vi.hoisted(()=>({workspace:0,reads:new Map(),record:vi.fn()}));
vi.mock('../src/project.js',()=>({Project:{captureWorkspaceOwnership:()=>{const generation=workflow.workspace;return ()=>generation===workflow.workspace;}}}));
vi.mock('../src/util.js',async original=>({...await original(),readFile:vi.fn(file=>new Promise(resolve=>workflow.reads.set(file.name,resolve)))}));
vi.mock('../src/media.js',()=>({Media:{mpvMode:false,tracks:[],externalAudio:{list:()=>[]}},Wave:{}}));
vi.mock('../src/timeline-renderer.js',()=>({drawTimeline:vi.fn(),layoutTimeline:vi.fn()}));
vi.mock('../src/history.js',()=>({History:{stack:[],hi:-1,cancelPreviewsForTargets:vi.fn()},recordHistory:workflow.record}));
vi.mock('../src/substyle.js',async original=>({...await original(),loadFonts:vi.fn().mockResolvedValue(undefined)}));
vi.mock('../src/audio-routing.js',()=>({AudioRouting:{}}));

let State,subio,ui;
const srt=text=>`1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;
const bytes=text=>new TextEncoder().encode(text).buffer;
const fileData=(kind,cues)=>prepareSubtitleFileExport({...State,cues},{formats:[kind],mergeFormats:[kind]}).files[0];

beforeAll(async()=>{
  document.body.innerHTML='<div id="modalBg"><div class="modal"><div id="modalTitle"></div><div id="modalBody"></div><div id="modalFoot"></div></div></div><div id="toast"></div>';
  ({State}=await import('../src/state.js'));
  ui=await import('../src/ui.js');
  subio=await import('../src/subio.js');
});
beforeEach(()=>{
  vi.useFakeTimers();
  ui.closeModal();
  workflow.workspace++;workflow.reads.clear();workflow.record.mockClear();
  Object.assign(State,{cues:[],tracks:[{name:'原軌',visible:true,locked:false}],mediaName:'',duration:0,fps:25,dropFrame:false});
});
afterEach(()=>{ui.closeModal();vi.clearAllTimers();vi.useRealTimers();});

describe('字幕匯入工作歸屬',()=>{
  it('新增軌道的名稱有標籤且不顯示無作用的附加選項，切回既有軌保留選擇',()=>{
    subio._openImportModal('匯入 SRT',[{start:1,end:2,text:'新字幕'}],'srt');vi.runAllTimers();
    const name=document.getElementById('importNewTkName'),append=document.getElementById('importAppend');
    expect([...name.labels].some(label=>label.textContent.includes('軌道名稱'))).toBe(true);
    expect(append.disabled).toBe(true);expect(getComputedStyle(append.closest('label')).display).toBe('none');
    const target=document.getElementById('importTkSel');target.value='0';target.dispatchEvent(new Event('change'));
    expect(append.disabled).toBe(false);expect(getComputedStyle(append.closest('label')).display).not.toBe('none');
    append.checked=true;target.value='new';target.dispatchEvent(new Event('change'));
    expect(append.disabled).toBe(true);
    target.value='0';target.dispatchEvent(new Event('change'));expect(append.checked).toBe(true);
  });

  it('FPS 轉換控制有來源與目標標籤，不靠視覺位置辨認',()=>{
    subio.showFpsConvertDialog();vi.runAllTimers();
    expect([...document.getElementById('fpsFrom').labels].map(label=>label.textContent).join('')).toContain('來源 FPS');
    expect([...document.getElementById('fpsTo').labels].map(label=>label.textContent).join('')).toContain('目標 FPS');
  });
  it('拖入部分缺時間碼 TXT，確認前指出問題行，匯入後原文和未定時狀態均保留',async()=>{
    State.mediaName='video.mov';State.fps=24;
    const request=subio.importDropped({name:'部分少時間碼.txt'});
    workflow.reads.get('部分少時間碼.txt')(bytes('開頭沒有時間碼\n00:00:01:00 00:00:02:00 正常\n00:00:03:65 00:00:04:00 無效影格\n00:00:55:24 00:00:57:00 進位句'));
    await request;
    const warnings=document.getElementById('subtitleImportIssues');
    expect(warnings?.textContent).toContain('第 1 行');
    expect(warnings?.textContent).toContain('第 3 行');
    expect(warnings?.textContent).not.toContain('第 4 行');
    expect(warnings?.textContent).toContain('未定時');
    document.querySelector('#modalFoot button.primary').click();
    expect(State.cues.map(({text,timed})=>({text,timed}))).toEqual([
      {text:'開頭沒有時間碼',timed:false},{text:'正常',timed:true},{text:'無效影格',timed:false},{text:'進位句',timed:true},
    ]);
    expect(workflow.record).toHaveBeenCalledOnce();
    const text=Buffer.from(fileData('encore',State.cues).content,'base64').subarray(2).toString('utf16le');
    expect(text).toContain('--:--:--:-- --:--:--:-- 開頭沒有時間碼');
    expect(text).toContain('00:00:56:00 00:00:57:00 進位句');
    expect(document.getElementById('toast').textContent).toContain('2 處需檢查');
  });

  it('匯入高於目前專案 FPS 的 Encore 字幕時，自動詢問來源 FPS 並轉換至專案 FPS（不變成空白時間碼）', async () => {
    State.mediaName = 'movie.mov';
    State.fps = 23.976;
    State.dropFrame = false;
    const encore2997 = [
      '00:00:01:00 00:00:02:15 第一句',
      '00:00:03:25 00:00:04:29 第二句超格',
      '01:00:00:15 01:00:01:25 一小時零漂移',
    ].join('\r\n');
    const request = subio.importDropped({ name: 'sub-2997.txt' });
    workflow.reads.get('sub-2997.txt')(bytes(encore2997));
    await Promise.resolve();
    await Promise.resolve();

    // 應該自動彈出高影格率詢問視窗，並預設選取 29.97 (NDF)
    const srcSel = document.getElementById('importSourceFpsSel');
    expect(srcSel).not.toBeNull();
    expect(srcSel.value).toBe('29.97');
    expect(document.getElementById('importSourceFpsPreview')?.textContent).toContain('00:00:03:25');
    expect(document.getElementById('importSourceFpsPreview')?.textContent).toContain('00:00:03:20');

    // 點擊「轉換並匯入」
    document.querySelector('#modalFoot button.primary').click();
    await request;

    // 匯入確認視窗不應有任何 invalid-timecode 警告，並應顯示來源 FPS 轉換說明
    expect(document.getElementById('subtitleImportIssues')).toBeNull();
    expect(document.getElementById('subtitleImportFpsConverted')?.textContent).toContain('29.97');
    expect(document.getElementById('subtitleImportFpsConverted')?.textContent).toContain('23.98');

    // 確認匯入到軌道
    document.querySelector('#modalFoot button.primary').click();
    // 專案本身 FPS 不被改動，且所有三句皆為已定時並準確換算到 23.976 格網
    expect(State.fps).toBe(23.976);
    expect(State.dropFrame).toBe(false);
    expect(State.cues).toHaveLength(3);
    expect(State.cues.every(c => c.timed !== false)).toBe(true);
    const exported = Buffer.from(fileData('encore', State.cues).content, 'base64').subarray(2).toString('utf16le');
    expect(exported.trimEnd().split('\r\n')).toEqual([
      '00:00:01:00 00:00:02:12 第一句',
      '00:00:03:20 00:00:04:23 第二句超格',
      '01:00:00:12 01:00:01:20 一小時零漂移',
    ]);
  });

  it('匯入 29.97 DF（分號）或 59.94/60 FPS Encore 到較低專案 FPS 時自動帶出對應預設值，略過或取消皆正常', async () => {
    // 1. 29.97 DF 匯入 24 fps 專案：預設選 29.97df，選擇略過轉換則維持原專案解析並標記超格為未定時
    State.mediaName = 'movie24.mov';
    State.fps = 24;
    State.dropFrame = false;
    const reqDf = subio.importDropped({ name: 'df.txt' });
    workflow.reads.get('df.txt')(bytes('00:01:00;25 00:01:02;10 測試DF'));
    await Promise.resolve();
    await Promise.resolve();
    expect(document.getElementById('importSourceFpsSel')?.value).toBe('29.97df');
    [...document.querySelectorAll('#modalFoot button')].find(b => b.textContent === '略過轉換').click();
    await reqDf;
    expect(document.getElementById('subtitleImportIssues')).not.toBeNull();
    [...document.querySelectorAll('#modalFoot button')].find(b => b.textContent === '取消').click();

    // 2. 60 fps Encore 匯入 30 fps 專案：預設帶出 59.94/60 並轉換
    State.fps = 30;
    const req60 = subio.importDropped({ name: 'sub60.txt' });
    workflow.reads.get('sub60.txt')(bytes('00:00:01:30 00:00:02:50 高格率句子'));
    await Promise.resolve();
    await Promise.resolve();
    const sel60 = document.getElementById('importSourceFpsSel');
    expect(sel60).not.toBeNull();
    expect(sel60.value).toBe('59.94');
    sel60.value = '60';
    sel60.dispatchEvent(new Event('change'));
    expect(document.getElementById('importSourceFpsPreview')?.textContent).toContain('00:00:01:15');
    document.querySelector('#modalFoot button.primary').click();
    await req60;
    document.querySelector('#modalFoot button.primary').click();
    expect(State.fps).toBe(30);
    expect(State.cues[0].timed).toBe(true);
    const exported30 = Buffer.from(fileData('encore', State.cues).content, 'base64').subarray(2).toString('utf16le');
    expect(exported30.trimEnd()).toBe('00:00:01:15 00:00:02:25 高格率句子');
  });

  it('拖入含 Tab 簡寫的 UTF-16LE TXT，保留三句順序並匯出空白起訖時間碼', async () => {
    State.mediaName = 'video.mov';
    State.fps = 24;
    const first = '00:07:04:10 00:07:08:03 有時間碼的前句';
    const last = '00:07:08:23 00:07:10:07 有時間碼的後句';
    const fixture = Buffer.from('\uFEFF' + [first, '\t保留 句中空格 ', last].join('\r\n'), 'utf16le');
    const request = subio.importDropped({name: 'tab-cues.txt'});
    workflow.reads.get('tab-cues.txt')(Uint8Array.from(fixture).buffer);
    await request;
    expect(document.getElementById('modalTitle').textContent).toContain('3 條');
    expect(document.getElementById('subtitleImportIssues')).toBeNull();
    document.querySelector('#modalFoot button.primary').click();
    expect(State.cues.map(({text, timed}) => [text, timed])).toEqual([
      ['有時間碼的前句', true], ['保留 句中空格', false], ['有時間碼的後句', true],
    ]);
    const exported = Buffer.from(fileData('encore', State.cues).content, 'base64').subarray(2).toString('utf16le');
    expect(exported.trimEnd().split('\r\n')).toEqual([first, '--:--:--:-- --:--:--:-- 保留 句中空格', last]);
  });

  it.each(['new','0'].flatMap(target=>
    ['srt','txt'].flatMap(kind=>
      ['partial','null','missing'].map(styleKind=>({target,kind,styleKind}))))
  )('$kind 匯入 $target 軌套用 $styleKind 樣式，缺欄使用預設且保留原文與時間',async({target,kind,styleKind})=>{
    const styles=await import('../src/substyle.js');
    const preset={name:'部分樣式',...(styleKind==='partial'?{style:{fontSize:48}}:styleKind==='null'?{style:null}:{})};
    styles.savePresets([preset]);
    Object.assign(State.tracks[0],{font:'舊字型',color:'#ff0000',outline:8,posX:10,posY:20,angle:30,vertical:true});
    try {
      const parsed=subio._parseSubtitleText(kind==='srt'?srt('第一行\n第二行'):'甲，原文\n乙！原稿',kind);
      const expected=parsed.map(({text,start,end})=>({text,start,end,timed:kind!=='txt'}));
      subio._openImportModal('匯入部分常用樣式',parsed,kind);
      document.getElementById('importTkSel').value=target;
      document.getElementById('importPresetSel').value=styles.presetIdentity(preset);
      document.querySelector('#modalFoot button.primary').click();
      expect(State.cues.map(({text,start,end,timed})=>({text,start,end,timed}))).toEqual(expected);
      for(const cue of State.cues)expect(styles.effStyle(cue,State.tracks[cue.track])).toEqual({...styles.STYLE_DEFAULTS,...preset.style});
      expect(styles.getPresets()).toEqual([preset]);
      expect(workflow.record).toHaveBeenCalledOnce();
    } finally {styles.savePresets([]);}
  });

  it('拖入空白分隔行含空格與 Tab 的 SRT，兩句皆可確認匯入並重新匯出',async()=>{
    State.mediaName='video.mov';
    const request=subio.importDropped({name:'spaced.srt'});
    workflow.reads.get('spaced.srt')(bytes('1\r\n00:00:01,000 --> 00:00:02,000\r\n第一句  文字\r\n下一行\r\n \t \r\n2\r\n00:00:03,000 --> 00:00:04,000\r\n第二句\r\n'));
    await request;
    expect(document.getElementById('modalTitle').textContent).toContain('2 條');
    document.querySelector('#modalFoot button.primary').click();
    const expected=[{start:1,end:2,text:'第一句  文字\n下一行'},{start:3,end:4,text:'第二句'}];
    expect(State.cues.map(({start,end,text})=>({start,end,text}))).toEqual(expected);
    expect(workflow.record).toHaveBeenCalledOnce();
    const output=fileData('srt',State.cues);
    const text=Buffer.from(output.content,'base64').subarray(2).toString('utf16le');
    expect(subio._parseSubtitleText(text,'srt')).toEqual(expected);
  });

  it('TXT 未定時原稿匯出自產 ASS 再匯入，同格率仍保留原稿的保留秒數',()=>{
    State.mediaName='video.mov';State.fps=25;
    subio._openImportModal('原稿',subio._parseSubtitleText('甲\n乙\n丙','txt'),'txt');
    document.querySelector('#modalFoot button.primary').click();
    const original=State.cues.map(({text,start,end,timed})=>({text,start,end,timed}));
    expect(original.map(cue=>cue.start)).toEqual([0,0.001,0.002]);
    const ass=fileData('ass',State.cues);
    const text=Buffer.from(ass.content,'base64').subarray(3).toString('utf8');
    const parsed=subio._parseSubtitleText(text,'ass');
    expect(parsed.subtool.cues).toHaveLength(3);
    State.cues=[];State.tracks=[{name:'原軌',visible:true,locked:false}];
    subio._openImportModal('重新匯入自產 ASS',parsed,'ass');
    document.querySelector('#modalFoot button.primary').click();
    expect(State.cues.map(({text,start,end,timed})=>({text,start,end,timed}))).toEqual(original);
  });

  it.each(['startFrame','endFrame','both'])('ASS 的 %s 與秒數矛盾時退回標準 Dialogue',field=>{
    State.mediaName='video.mov';State.fps=25;
    const source=[{id:'source',start:1,end:2,text:'標準時間',track:0,timed:true}];
    const file=fileData('ass',source);
    const ass=Buffer.from(file.content,'base64').subarray(3).toString('utf8');
    const metadata=structuredClone(subio._parseSubtitleText(ass,'ass').subtool);
    if(field==='startFrame') metadata.cues[0].startFrame=26;
    if(field==='endFrame') metadata.cues[0].endFrame=51;
    if(field==='both'){metadata.cues[0].startFrame=250;metadata.cues[0].endFrame=275;}
    const encoded=Buffer.from(JSON.stringify(metadata),'utf8').toString('base64');
    const damaged=ass.replace(/^; SUBTOOL-META:.*\r?\n/gm,'')
      .replace('[Script Info]',`[Script Info]\n; SUBTOOL-META:1:1/1:${encoded}`);
    const parsed=subio._parseSubtitleText(damaged,'ass');
    expect(parsed.subtool).toBeUndefined();
    subio._openImportModal('匯入損壞的 ASS',parsed,'ass');
    document.querySelector('#modalFoot button.primary').click();
    expect(State.cues[0]).toMatchObject({start:1,end:2,text:'標準時間',timed:true});
  });

  it.each(['new','0'])('合併多軌 ASS 由匯入視窗提交到 %s 目的軌，保留全部原稿與外觀',async target=>{
    const {SubFormats}=await import('../src/formats.js');
    const {effStyle}=await import('../src/substyle.js');
    const {getExactFps}=await import('../src/time.js');
    State.fps=29.97;
    const exact=getExactFps(State.fps);
    const tracks=[{name:'主字幕',fontSize:70,lineSpacing:1.7},{name:'直書',vertical:true,color:'#ffee00'}];
    const cues=[
      {start:30/exact,end:60/exact,text:'主字幕',track:0},
      {start:70/exact,end:100/exact,text:'直書\n原文',track:1,style:{fontSize:66}},
      {start:0,end:0,text:'尚未定時',track:1,timed:false},
    ];
    const parsed=subio._parseSubtitleText(SubFormats.toASS(cues,State.fps,tracks,1920,1080,{includeMetadata:true}),'ass');
    subio._openImportModal('合併 ASS',parsed,'ass');
    expect(document.getElementById('modalBody').textContent).toContain('合併到所選目的軌');
    expect(document.getElementById('importPresetSel')).toBeNull();
    document.getElementById('importTkSel').value=target;
    document.querySelector('#modalFoot button.primary').click();
    expect(State.cues.map(cue=>({start:cue.start,end:cue.end,text:cue.text,timed:cue.timed})))
      .toEqual(cues.map(cue=>({start:cue.start,end:cue.end,text:cue.text,timed:cue.timed!==false})));
    for(let index=0;index<cues.length;index++){
      const imported=State.cues[index];
      expect(effStyle(imported,State.tracks[imported.track])).toEqual(effStyle(cues[index],tracks[cues[index].track]));
    }
    expect(new Set(State.cues.map(cue=>cue.track)).size).toBe(1);
    expect(workflow.record).toHaveBeenCalledOnce();
  });

  it('短 SRT 匯入較低 FPS 後仍保有一格，TXT 保留未定時',()=>{
    State.fps=24;
    const parsed=subio._parseSubtitleText('1\n00:00:00,067 --> 00:00:00,100\n一格\n','srt');
    subio._openImportModal('短 SRT',parsed,'srt');
    document.getElementById('importTkSel').value='0';
    document.querySelector('#modalFoot button.primary').click();
    expect(State.cues[0].end-State.cues[0].start).toBeCloseTo(1/24,8);
    subio._openImportModal('未定時 TXT',subio._parseSubtitleText('未定時','txt'),'txt');
    document.getElementById('importTkSel').value='0';
    document.querySelector('#modalFoot button.primary').click();
    expect(State.cues[0].text).toBe('一格');
    expect(document.getElementById('modalBody').textContent).toContain('1');
    [...document.querySelectorAll('#modalFoot button')].find(button=>button.textContent==='確認覆蓋').click();
    expect(State.cues.at(-1)).toMatchObject({start:0,end:0,timed:false});
  });
  it('同名不同folder在字幕匯入中套用指定identity',async()=>{
    const styles=await import('../src/substyle.js');
    styles.savePresets([{name:'same',group:'A',style:{fontSize:40}},{name:'same',group:'B',style:{fontSize:90}}]);
    try{
      subio._openImportModal('字幕匯入',[{start:1,end:2,text:'內容'}],'srt');
      const select=document.getElementById('importPresetSel');
      select.value=styles.presetIdentity(styles.getPresets()[1]);
      expect(select.selectedOptions[0].textContent).toBe('B / same');
      document.getElementById('importTkSel').value='0';
      document.querySelector('#modalFoot button.primary').click();
      expect(State.cues[0].style.fontSize).toBe(90);
    }finally{styles.savePresets([]);}
  });
  it.each(['escape','backdrop','replacement'])('FPS 提示經 %s 關閉會完成等待且不改專案',async action=>{
    const request=subio._prepareSubtitleImport(srt('取消'),'srt');
    expect(document.getElementById('importFpsSel')).not.toBeNull();
    const bg=document.getElementById('modalBg');
    if(action==='escape') bg.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    else if(action==='backdrop') bg.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
    else ui.openModal('新視窗','<p>保持新視窗</p>');
    expect(await request).toBeNull();
    expect(State.fps).toBe(25);
    expect(State.cues).toEqual([]);
    if(action==='replacement') expect(document.getElementById('modalTitle').textContent).toBe('新視窗');
  });

  it('較早的讀檔晚到時不能覆蓋新匯入，當前工作只提交一次',async()=>{
    State.mediaName='video.mov';
    const first=subio.importDropped({name:'first.srt'});
    const second=subio.importDropped({name:'second.srt'});
    workflow.reads.get('second.srt')(bytes(srt('新匯入')));
    await second;
    const confirm=document.querySelector('#modalFoot button.primary');
    workflow.reads.get('first.srt')(bytes(srt('舊匯入')));
    await first;
    expect(document.querySelector('#modalFoot button.primary')).toBe(confirm);
    confirm.click();confirm.click();
    expect(State.cues.map(cue=>cue.text)).toEqual(['新匯入']);
    expect(workflow.record).toHaveBeenCalledTimes(1);
  });

  it('等待期間換專案會撤銷讀檔結果，不能開啟舊匯入視窗',async()=>{
    const request=subio.importDropped({name:'old.srt'});
    workflow.workspace++;
    State.fps=24;
    ui.openModal('新專案視窗','<p>新專案</p>');
    workflow.reads.get('old.srt')(bytes(srt('舊字幕')));
    await request;
    expect(document.getElementById('modalTitle').textContent).toBe('新專案視窗');
    expect(State.fps).toBe(24);
    expect(State.cues).toEqual([]);
  });

  it('延遲初始化不能綁定替換視窗內同名的控制項',async()=>{
    State.mediaName='video.mov';
    subio._openImportModal('字幕匯入',[{start:1,end:2,text:'內容'}],'srt');
    ui.openModal('替換視窗','<select id="importTkSel"><option value="new">new</option><option value="0">0</option></select><div id="importNewTkRow" style="display:block"></div><input id="importNewTkName">');
    await vi.advanceTimersByTimeAsync(20);
    const select=document.getElementById('importTkSel');
    select.value='0';select.dispatchEvent(new Event('change'));
    expect(document.getElementById('importNewTkRow').style.display).toBe('block');
  });

  it('自動辨識並拖入匯入 WebVTT (.vtt) 字幕檔案',async()=>{
    State.mediaName='video.mov';
    expect(subio.detectSubFormat('WEBVTT\n\n00:01.000 --> 00:02.500\n第一句','vtt')).toBe('vtt');
    expect(subio.detectSubFormat('\uFEFFWEBVTT\n\n00:01.000 --> 00:02.500\n第一句','txt')).toBe('vtt');
    expect(subio.detectSubFormat('00:01.000 --> 00:02.500\n無檔頭 VTT','txt')).toBe('vtt');

    const vttText='WEBVTT\n\nNOTE 略過註解\n\ncue-a\n00:01.500 --> 00:03.000\n<v 旁白>第一句 VTT</v>\n\n00:04.000 --> 00:05.250\n第二句 VTT\n';
    const request=subio.importDropped({name:'sample.vtt'});
    workflow.reads.get('sample.vtt')(bytes(vttText));
    await request;
    expect(document.getElementById('modalTitle').textContent).toContain('VTT');
    expect(document.getElementById('modalTitle').textContent).toContain('2 條');
    document.querySelector('#modalFoot button.primary').click();
    // 25 fps 下 1.5s 對齊第 38 格 (1.52s)、5.25s 對齊第 131 格 (5.24s)
    expect(State.cues.map(c=>({start:c.start,end:c.end,text:c.text}))).toEqual([
      {start:1.52,end:3,text:'第一句 VTT'},
      {start:4,end:5.24,text:'第二句 VTT'},
    ]);
  });
});
