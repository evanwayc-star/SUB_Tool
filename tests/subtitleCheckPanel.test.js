// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');

vi.mock('../src/dom.js', () => ({
  $: id => document.getElementById(id),
  sublist: document.getElementById('sublist'),
}));
vi.mock('../src/media.js', () => ({ Media: { displayTime: () => 0, seek: vi.fn() }, Wave: {} }));
vi.mock('../src/timeline-interaction-engine.js', () => ({ requestPointerSeek: vi.fn() }));
vi.mock('../src/timeline-renderer.js', () => ({
  renderCueBlocks: vi.fn(), updatePlayhead: vi.fn(), refreshTrackGutterActive: vi.fn(),
}));
vi.mock('../src/events.js', () => ({ emit: vi.fn() }));
vi.mock('../src/project.js', () => ({ ensureProjectSaved: vi.fn(), isProjectGuardDone: () => true }));
vi.mock('../src/ui.js', () => ({renderCurrentTimecode:vi.fn(), showToast: vi.fn(), openModal: vi.fn(), closeModal: vi.fn() }));
vi.mock('../src/history.js', () => ({ recordHistory: vi.fn() }));
vi.mock('../src/menus.js', () => ({ hideCtx: vi.fn(), showCueMenu: vi.fn() }));
vi.mock('../src/keyboard.js', () => ({ jklReset: vi.fn(), nudge: vi.fn() }));
vi.mock('../src/tcparse.js', () => ({ parseTimecodeInput: vi.fn(), setupTimecodeInput: vi.fn() }));
vi.mock('../src/subtitle-model.js', () => ({
  detectOverlaps: () => new Set(), sweepContainedCues: vi.fn(), addCue: vi.fn(), addCueRelative: vi.fn(),
  deleteSelectedCues: vi.fn(), deleteCue: vi.fn(), clearSelectedCuesTime: vi.fn(), shiftTextsDown: vi.fn(),
  shiftTextsUp: vi.fn(), sortCues: vi.fn(), copyCues: vi.fn(), pasteCues: vi.fn(), trimTrackSpaces: vi.fn(),
  swapAdjacentCues: vi.fn(), mergeAdjacentCues: vi.fn(), snapAllCuesToFrames: vi.fn(),
  trackLocked: () => false, cueTrackLocked: () => false, splitCue: vi.fn(), finalizeProvisionalCueEnds: vi.fn(),
}));
vi.mock('../src/subtitle-search.js', () => ({
  searchSelectAll: vi.fn(), txtHTML: value => String(value ?? ''), searchMatchRanges: () => [], isSearchHit: () => false,
  getSearchCountText: () => '', searchUpdate: vi.fn(), searchNav: vi.fn(), searchReplace: vi.fn(),
  setSelectCueHandler: vi.fn(), getSelectCueHandler: vi.fn(), searchNext: vi.fn(), searchPrev: vi.fn(),
}));
vi.mock('../src/substyle.js', () => ({
  effStyle: () => ({}), getAllPresets: () => [], STYLE_DEFAULTS: {}, colorName: () => '',
  posToPx: () => ({ x: 0, y: 0 }), styleMatchesPreset: () => false,
  screenYToSafeFrameY: v => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 80;
    const s = n <= 10 ? n * 2 : (n < 90 ? 20 + (n - 10) * 0.75 : 80 + (n - 90) * 2);
    return Math.round(s * 10) / 10;
  },
  safeFrameYToScreenY: v => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 90;
    const s = n <= 20 ? n * 0.5 : (n < 80 ? 10 + ((n - 20) * 4) / 3 : 90 + (n - 80) * 0.5);
    return Math.round(s * 10000) / 10000;
  },
}));
vi.mock('../src/time.js', async importOriginal => {
  const original = await importOriginal();
  return { ...original, secToEncore: value => String(value) };
});

let state;
let renderCheckPanel,renderSubList,renderSubRow;

beforeAll(async () => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  document.body.innerHTML = `
    <div id="sublist"></div><span id="subCount"></span><span id="stSel"></span>
    <div id="checkPanel" class="show">
      <p id="checkSummary"></p>
      <div id="cpConsecutiveIdentical"><span class="cp-nums"></span></div>
    </div>`;
  state = await import('../src/state.js');
  ({ renderCheckPanel,renderSubList,renderSubRow } = await import('../src/subtitles.js'));
});

it('相接字幕壓成範圍，有間隙仍分開，保留原同文組色', () => {
  Object.assign(state.State, {
    fps: 25,
    listTrack: 0,
    cues: [
      { id: 'gap-a', text: '橘色一對', start: 0, end: 1, track: 0, timed: true },
      { id: 'gap-b', text: '橘色一對', start: 1.08, end: 2, track: 0, timed: true },
      { id: 'joined-a', text: '深綠一對', start: 3, end: 4, track: 0, timed: true },
      { id: 'joined-b', text: '深綠一對', start: 4, end: 5, track: 0, timed: true },
    ],
  });

  renderCheckPanel();

  expect([...document.querySelectorAll('#cpConsecutiveIdentical .cp-num')].map(node => ({
    number: node.textContent,
    joined: node.classList.contains('cp-joined-identical'),
  }))).toEqual([
    { number: '1', joined: false },
    { number: '2', joined: false },
    { number: '3–4', joined: true },
  ]);
  const [orange, , darkGreen] = document.querySelectorAll('#cpConsecutiveIdentical .cp-num');
  expect(orange.tagName).toBe('BUTTON');
  expect(orange.getAttribute('type')).toBe('button');
  expect(orange.getAttribute('aria-label')).toBe('前往第 1 句字幕');
  expect(getComputedStyle(darkGreen).color).not.toBe(getComputedStyle(orange).color);
  expect(getComputedStyle(darkGreen).color).toBe('rgb(74, 222, 128)');
  expect(darkGreen.title).toContain('頭尾相接');
  expect(darkGreen.getAttribute('aria-label')).toBe('選取第 3 至 4 句字幕，前往第 3 句');
});

it('同文群組紅綠藍循環，三句一組保持同色，列表色標不改字幕樣式且編輯後更新鄰列',()=>{
  const texts=['甲','甲','單句','乙','乙','乙','丙','丙','甲','甲'];
  const cues=texts.map((text,index)=>({id:'group-'+index,text,start:index,end:index+1,track:0,timed:true}));
  Object.assign(state.State,{fps:25,listTrack:0,tracks:[{name:'字幕',visible:true}],cues});
  const before=structuredClone(cues);
  renderSubList();
  const buttons=[...document.querySelectorAll('#cpConsecutiveIdentical .cp-num')];
  expect(buttons.map(button=>button.textContent)).toEqual(['1–2','4–6','7–8','9–10']);
  expect(buttons.map(button=>getComputedStyle(button).color)).toEqual([
    'rgb(248, 113, 113)', 'rgb(74, 222, 128)', 'rgb(96, 165, 250)', 'rgb(248, 113, 113)',
  ]);
  expect(buttons.map(button=>Number(button.dataset.identicalGroup))).toEqual([1,2,3,4]);
  const rows=[...document.querySelectorAll('.sub-row')];
  expect(getComputedStyle(rows[0].querySelector('.idx')).color).toBe('rgb(248, 113, 113)');
  expect(getComputedStyle(rows[3].querySelector('.idx')).color).toBe('rgb(74, 222, 128)');
  expect(getComputedStyle(rows[6].querySelector('.idx')).color).toBe('rgb(96, 165, 250)');
  expect(rows[2].className).not.toContain('identical-group-');
  expect(cues).toEqual(before);
  cues[1].text='改成不同';renderSubRow(cues[1].id);
  expect(rows[0].className).not.toContain('identical-group-');
  expect(rows[1].className).not.toContain('identical-group-');
  expect(getComputedStyle(rows[3].querySelector('.idx')).color).toBe('rgb(248, 113, 113)');
});

it('範圍點選選取全段並只定位首句，有間隙的同文不被一併選取', async () => {
  const { requestPointerSeek } = await import('../src/timeline-interaction-engine.js');
  const { recordHistory } = await import('../src/history.js');
  const cues=[
    {id:'a',text:'同句',start:10,end:11,track:0},
    {id:'b',text:'同句',start:11,end:12,track:0},
    {id:'c',text:'同句',start:12,end:13,track:0},
    {id:'d',text:'同句',start:13.04,end:14,track:0},
    {id:'other',text:'別軌',start:11,end:12,track:1},
  ];
  Object.assign(state.State,{fps:25,listTrack:0,tracks:[{name:'字幕'},{name:'別軌'}],cues});
  state.setSelection({kind:'sub',ids:['other'],primary:'other'});
  renderSubList();
  const before=structuredClone(cues);
  vi.clearAllMocks();
  const buttons=[...document.querySelectorAll('#cpConsecutiveIdentical .cp-num')];
  expect(buttons.map(button=>button.textContent)).toEqual(['1–3','4']);
  expect(buttons[0].tagName).toBe('BUTTON');
  expect(buttons[0].getAttribute('type')).toBe('button');
  buttons[0].click();
  expect(state.State.selectedIds).toEqual(['a','b','c']);
  expect(state.State.selectedId).toBe('a');
  expect([...document.querySelectorAll('.sub-row.sel')].map(row=>row.dataset.id)).toEqual(['a','b','c']);
  expect(requestPointerSeek).toHaveBeenCalledExactlyOnceWith(10);
  const {renderCueBlocks}=await import('../src/timeline-renderer.js');
  expect(renderCueBlocks).toHaveBeenCalledTimes(1);
  expect(recordHistory).not.toHaveBeenCalled();
  expect(cues).toEqual(before);
  buttons[1].click();
  expect(state.State.selectedIds).toEqual(['d']);
  expect(requestPointerSeek).toHaveBeenLastCalledWith(13.04);
});

it('重繪後保留相同的檢查編號及焦點，按鈕可定位到新軌的字幕；刪到空軌清除舊編號', () => {
  const cues=Array.from({length:4},(_,i)=>({id:'audit-'+i,text:'相同',start:i,end:i+1,track:i>>1}));
  Object.assign(state.State,{fps:25,listTrack:0,tracks:[{name:'軌一'},{name:'軌二'}],cues});
  renderSubList();
  const button=document.querySelector('#cpConsecutiveIdentical .cp-num');
  expect(document.getElementById('checkSummary').textContent).toBe('軌一 - 共 2 句');
  button.focus();
  renderCheckPanel();
  expect(document.activeElement).toBe(button);
  state.State.listTrack=1;
  renderSubList();
  expect(document.querySelector('#cpConsecutiveIdentical .cp-num')).toBe(button);
  button.click();
  expect(state.State.selectedIds).toEqual(['audit-2','audit-3']);
  state.State.cues=cues.slice(0,2);
  renderSubList();
  expect(document.querySelectorAll('#checkPanel .cp-num')).toHaveLength(0);
  expect(document.getElementById('checkSummary').textContent).toContain('軌二尚無字幕');
});

it('空軌明確提示尚無字幕，已檢查而無命中顯示無', () => {
  Object.assign(state.State,{tracks:[{name:'中文字幕'}],listTrack:0,cues:[]});
  renderCheckPanel();
  expect(document.getElementById('checkSummary').textContent).toContain('中文字幕尚無字幕');
  expect(document.querySelector('#cpConsecutiveIdentical .cp-nums').textContent).toBe('無');
  expect(document.querySelectorAll('.cp-num')).toHaveLength(0);
});

it('字庫按目前字幕軌逐句計數，命中編號可定位，零寬字元在提示中可辨認', () => {
  const row=document.createElement('div');
  row.id='cpDictionary';row.innerHTML='<span class="cp-nums"></span>';
  document.getElementById('checkPanel').append(row);
  try {
    Object.assign(state.State,{listTrack:0,tracks:[{name:'主字幕'},{name:'副字幕'}],cues:[
      {id:'first',text:'繁體字',start:1,end:2,track:0},
      {id:'second',text:'简简\u200b',start:2,end:3,track:0},
      {id:'third',text:'繁體',start:3,end:4,track:0},
      {id:'other',text:'简',start:1,end:2,track:1},
    ]});
    renderCheckPanel();
    expect(row.querySelector('.cp-dictionary-count').textContent).toBe('1 句');
    const buttons=row.querySelectorAll('button');
    expect([...buttons].map(button=>button.textContent)).toEqual(['2']);
    expect(buttons[0].title).toBe('简、U+200B');
    buttons[0].click();expect(state.State.selectedId).toBe('second');
  } finally { row.remove(); }
});

it('就地鎖軌可定位但不能修剪，解鎖及就地改文會重新核對結果', () => {
  const panel=document.getElementById('checkPanel');
  panel.insertAdjacentHTML('beforeend','<button data-act="trim-track"></button><div id="cpTrim"><span class="cp-nums"></span></div>');
  const trim=panel.querySelector('[data-act="trim-track"]'), section=document.getElementById('cpTrim');
  const track={name:'對白',locked:false}, cue={id:'lock-check',text:' 前空白',start:8,end:9,track:0};
  try {
    Object.assign(state.State,{fps:24,listTrack:0,tracks:[track],cues:[cue]});
    renderSubList();
    const button=section.querySelector('.cp-num');
    expect(trim.disabled).toBe(false);
    track.locked=true;renderCheckPanel();
    expect(trim.disabled).toBe(true);
    expect(section.querySelector('.cp-num')).toBe(button);
    button.click();
    expect(state.State.selectedId).toBe(cue.id);
    track.locked=false;renderCheckPanel();
    expect(trim.disabled).toBe(false);
    cue.text='已修正';renderCheckPanel();
    expect(section.textContent).toBe('無');
    expect(trim.disabled).toBe(true);
    state.deselect('sub');
    button.click();
    expect(state.State.selectedId).toBeNull();
  } finally { section.remove();trim.remove(); }
});

it('長軌檢查保持編號、文字編輯及未選列不動，只更新命中標示和選取列', () => {
  const panel=document.getElementById('checkPanel'), sublist=document.getElementById('sublist');
  panel.insertAdjacentHTML('beforeend','<input id="cpContainsInput"><input id="cpLenInput"><div id="cpContains"><span class="cp-nums"></span></div>');
  const cues=Array.from({length:1316},(_,i)=>({id:'long-'+i,text:'話'+i,start:i,end:i+1,track:0}));
  Object.assign(state.State,{fps:24,listTrack:0,tracks:[{name:'對白'}],cues});
  state.deselect('sub');
  sublist.innerHTML=cues.map(cue=>`<div class="sub-row" data-id="${cue.id}"><div class="txt">${cue.text}</div></div>`).join('');
  const edit=sublist.querySelector('.txt');
  edit.contentEditable='true';
  edit.textContent='正在輸入';
  const contains=document.getElementById('cpContainsInput'), limit=document.getElementById('cpLenInput');
  contains.value='話'; limit.value='1';
  renderCheckPanel();
  const results=panel.querySelector('#cpContains .cp-nums');
  expect(results.childElementCount).toBe(1316);
  const button=results.lastElementChild;
  const observer=new MutationObserver(()=>{});
  observer.observe(sublist,{subtree:true,attributes:true,attributeFilter:['class']});
  try {
    renderCheckPanel();
    expect(results.lastElementChild).toBe(button);
    expect(edit.isConnected && edit.textContent==='正在輸入').toBe(true);
    expect(sublist.querySelectorAll('.contains-match')).toHaveLength(1316);
    expect(sublist.querySelector('.sub-row:last-child .over-len')?.textContent).toBe('1315');
    button.click();
    expect(state.State.selectedId).toBe('long-1315');
    expect(observer.takeRecords().every(record=>record.target===sublist.lastElementChild)).toBe(true);
    contains.value='不存在';limit.value='100';renderCheckPanel();
    expect(results.textContent).toBe('無');
    expect(sublist.querySelector('.contains-match, .over-len')).toBeNull();
    expect(edit.textContent).toBe('正在輸入');
  } finally {
    observer.disconnect();
    contains.remove();limit.remove();results.parentElement.remove();
  }
});

it('包含文字預設為空白供使用者自訂輸入，且比對保留關鍵字頭尾空白', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  expect(doc.getElementById('cpContainsInput')?.value).toBe('');

  const panel = document.getElementById('checkPanel');
  const sublist = document.getElementById('sublist');
  panel.insertAdjacentHTML('beforeend', '<input id="cpContainsInput" value=""><div id="cpContains"><span class="cp-nums"></span></div>');
  const contains = document.getElementById('cpContainsInput');
  const results = panel.querySelector('#cpContains .cp-nums');
  try {
    Object.assign(state.State, {
      fps: 24, listTrack: 0, tracks: [{ name: '對白' }],
      cues: [
        { id: 'q1', text: '正常句子', start: 0, end: 1, track: 0 },
        { id: 'q2', text: '( 括號後有空白', start: 1, end: 2, track: 0 },
        { id: 'q3', text: '(緊鄰括號', start: 2, end: 3, track: 0 },
        { id: 'q4', text: '說"你好"', start: 3, end: 4, track: 0 },
      ],
    });
    sublist.innerHTML = state.State.cues.map(c => `<div class="sub-row" data-id="${c.id}"><div class="txt">${c.text}</div></div>`).join('');
    renderCheckPanel();
    expect(results.textContent).toBe('未設定');
    contains.value = '( ';
    renderCheckPanel();
    expect([...results.querySelectorAll('.cp-num')].map(n => n.textContent)).toEqual(['2']);
    contains.value = '緊鄰||你好';
    renderCheckPanel();
    expect([...results.querySelectorAll('.cp-num')].map(n => n.textContent)).toEqual(['3', '4']);
  } finally {
    contains.remove();
    results.parentElement.remove();
  }
});

it('檢查項目均提供全選按鈕（含雙重空白符號、括號符號、括號+空白），SRT 標籤檢查可收合并顯示命中摘要', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const realPanel = parsed.getElementById('checkPanel');
  const srtSection = realPanel.querySelector('#cpSrtSection');
  expect(srtSection?.tagName).toBe('DETAILS');
  expect(srtSection?.hasAttribute('open')).toBe(false);

  const expectedKeys = [
    'cpNoTime', 'cpMulti', 'cpDoubleSpace', 'cpBracketSymbol', 'cpBracketSpace',
    'cpContains', 'cpBlank', 'cpTwo',
    'cpSrtB', 'cpSrtI', 'cpSrtU', 'cpSrtFont', 'cpSrtPos',
  ];
  for (const key of expectedKeys) {
    const btn = realPanel.querySelector(`.cp-select-all[data-select-check="${key}"]`);
    expect(btn, `missing select-all button for ${key}`).not.toBeNull();
  }

  // 將真實檢查面板骨架掛入測試 DOM 驗證點擊「全選」按鈕一次全選該類字幕
  const origBody = document.body.innerHTML;
  document.body.innerHTML = `<div id="sublist"></div><span id="subCount"></span><span id="stSel"></span><select id="subStyleFilter"><option value="">所有樣式</option></select>${realPanel.outerHTML}`;
  const panel = document.getElementById('checkPanel');
  panel.classList.add('show');
  try {
    Object.assign(state.State, {
      fps: 24,
      listTrack: 0,
      tracks: [{ name: 'CH', visible: true, locked: false }],
      cues: [
        { id: 'c1', text: '', start: 0, end: 1, track: 0, timed: true },
        { id: 'c2', text: '   ', start: 1, end: 2, track: 0, timed: true },
        { id: 'c3', text: '第一行\n第二行', start: 2, end: 3, track: 0, timed: true },
        { id: 'c4', text: '一\n二\n三', start: 3, end: 4, track: 0, timed: true },
        { id: 'c5', text: '無時間句', start: 0, end: 0, track: 0, timed: false },
        { id: 'c6', text: '<b>粗體</b> 與 (括號)', start: 4, end: 5, track: 0, timed: true },
        { id: 'c7', text: '<i>斜體</i> <u>底線</u> <font color="#fff">色</font> {\\an8}頂', start: 5, end: 6, track: 0, timed: true },
        { id: 'c8', text: '單純（緊鄰）無空白', start: 6, end: 7, track: 0, timed: true },
        { id: 'c9', text: '全形雙空白　　和　＂引號', start: 7, end: 8, track: 0, timed: true },
      ],
    });
    renderSubList();

    // 確認 SRT 收合摘要徽章正確顯示 2 句（c6、c7）
    const badge = document.getElementById('cpSrtSummaryBadge');
    expect(badge.textContent).toBe('2 句');
    expect(badge.classList.contains('has-hits')).toBe(true);

    // 空白字幕全選：一次選取 c1 與 c2
    const blankBtn = panel.querySelector('[data-select-check="cpBlank"]');
    expect(blankBtn.disabled).toBe(false);
    blankBtn.click();
    expect(state.State.selectedIds).toEqual(['c1', 'c2']);
    expect(state.State.selectedId).toBe('c1');

    // 無時間碼全選：選取 c5
    panel.querySelector('[data-select-check="cpNoTime"]').click();
    expect(state.State.selectedIds).toEqual(['c5']);

    // 3 行以上全選：選取 c4
    panel.querySelector('[data-select-check="cpMulti"]').click();
    expect(state.State.selectedIds).toEqual(['c4']);

    // 2 行全選：選取 c3
    panel.querySelector('[data-select-check="cpTwo"]').click();
    expect(state.State.selectedIds).toEqual(['c3']);

    // 新增第 1 類「雙重空白符號」全選：c2（三半形空白）、c9（全形雙空白）
    panel.querySelector('[data-select-check="cpDoubleSpace"]').click();
    expect(state.State.selectedIds).toEqual(['c2', 'c9']);

    // 新增第 2 類「括號符號」全選：c6（()）、c7（"）、c8（（））、c9（＂）
    panel.querySelector('[data-select-check="cpBracketSymbol"]').click();
    expect(state.State.selectedIds).toEqual(['c6', 'c7', 'c8', 'c9']);

    // 新增第 3 類「括號+空白」全選：c6（' ('）、c9（'　＂'）；c8 緊鄰無空白不應命中
    panel.querySelector('[data-select-check="cpBracketSpace"]').click();
    expect(state.State.selectedIds).toEqual(['c6', 'c9']);

    // 包含文字預設為空白：未輸入時顯示「未設定」且全選停用；手動輸入後可全選
    expect(panel.querySelector('#cpContains .cp-nums').textContent).toBe('未設定');
    expect(panel.querySelector('[data-select-check="cpContains"]').disabled).toBe(true);
    panel.querySelector('#cpContainsInput').value = '粗體||無時間';
    renderCheckPanel();
    expect(panel.querySelector('[data-select-check="cpContains"]').disabled).toBe(false);
    panel.querySelector('[data-select-check="cpContains"]').click();
    expect(state.State.selectedIds).toEqual(['c5', 'c6']);

    // SRT 五項各自全選
    panel.querySelector('[data-select-check="cpSrtB"]').click();
    expect(state.State.selectedIds).toEqual(['c6']);
    panel.querySelector('[data-select-check="cpSrtI"]').click();
    expect(state.State.selectedIds).toEqual(['c7']);
    panel.querySelector('[data-select-check="cpSrtU"]').click();
    expect(state.State.selectedIds).toEqual(['c7']);
    panel.querySelector('[data-select-check="cpSrtFont"]').click();
    expect(state.State.selectedIds).toEqual(['c7']);
    panel.querySelector('[data-select-check="cpSrtPos"]').click();
    expect(state.State.selectedIds).toEqual(['c7']);

    // 清除無時間碼句後，該項全選按鈕自動停用
    state.State.cues[4].timed = true;
    state.State.cues[4].end = 1;
    renderCheckPanel();
    expect(panel.querySelector('[data-select-check="cpNoTime"]').disabled).toBe(true);

    // 尚未載入字幕（空軌）時，包含文字（空白）與三類新增符號檢查列皆維持可見，不因 empty-track 被隱藏
    state.State.cues = [];
    panel.querySelector('#cpContainsInput').value = '';
    renderCheckPanel();
    for (const id of ['cpDoubleSpace', 'cpBracketSymbol', 'cpBracketSpace', 'cpContains']) {
      expect(getComputedStyle(document.getElementById(id)).display).not.toBe('none');
    }
    expect(panel.querySelector('#cpDoubleSpace .cp-nums').textContent).toBe('無');
    expect(panel.querySelector('#cpBracketSymbol .cp-nums').textContent).toBe('無');
    expect(panel.querySelector('#cpBracketSpace .cp-nums').textContent).toBe('無');
    expect(panel.querySelector('#cpContains .cp-nums').textContent).toBe('未設定');
  } finally {
    document.body.innerHTML = origBody;
  }
});

it('檢查按鈕角標僅統計指定 8 項，排除括號符號與含字庫文字（標題皆不套紅色），且已取消切鏡跨鏡項目', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const realPanel = parsed.getElementById('checkPanel');

  // 1. 切鏡跨鏡已從檢查面板移除
  expect(realPanel.querySelector('#cpShotChange')).toBeNull();
  expect(realPanel.querySelector('[data-act="align-shot-changes"]')).toBeNull();

  // 2. 括號符號與含字庫文字不帶 cp-issue，且 CSS 不把兩者標題著成紅／粉紅色
  expect(realPanel.querySelector('#cpBracketSymbol')?.classList.contains('cp-issue')).toBe(false);
  expect(realPanel.querySelector('#cpDictionary')?.classList.contains('cp-issue')).toBe(false);
  expect(css).not.toMatch(/#cpDictionary[^{]*\.cp-label/);
  expect(css).not.toMatch(/#cpBracketSymbol[^{]*\.cp-label/);

  const origBody = document.body.innerHTML;
  document.body.innerHTML = `<div id="sublist"></div><span id="subCount"></span><span id="stSel"></span><select id="subStyleFilter"><option value="">所有樣式</option></select><span id="checkPanelBadge" hidden></span>${realPanel.outerHTML}`;
  const panel = document.getElementById('checkPanel');
  const badge = document.getElementById('checkPanelBadge');
  try {
    // 僅命中「括號符號」、「含字庫文字」、空白句、2 行句、連續相同與 SRT 標籤時，角標必須維持隱藏（0）
    Object.assign(state.State, {
      fps: 24,
      listTrack: 0,
      tracks: [{ name: 'CH', visible: true, locked: false }],
      cues: [
        { id: 'n1', text: '單純(括號)和「"引號"」', start: 0, end: 1, track: 0, timed: true },
        { id: 'n2', text: '包含简体字', start: 1, end: 2, track: 0, timed: true },
        { id: 'n3', text: '<b>兩行\n正常字幕</b>', start: 2, end: 3, track: 0, timed: true },
        { id: 'n4', text: '', start: 3, end: 4, track: 0, timed: true },
        { id: 'n5', text: '連續相同句', start: 4, end: 5, track: 0, timed: true },
        { id: 'n6', text: '連續相同句', start: 5, end: 6, track: 0, timed: true },
      ],
    });
    for (const open of [true, false]) {
      panel.classList.toggle('show', open);
      renderCheckPanel();
      expect(badge.hidden).toBe(true);
      expect(badge.textContent).toBe('0');
    }

    // 逐一加入 8 項必計項目：無時間碼、時間碼重疊（兩句）、3 行以上、頭尾空白、雙重空白符號、括號+空白、超字數、包含文字
    state.State.cues = [
      { id: 'i1', text: '無時間碼句', start: 0, end: 0, track: 0, timed: false },         // 1. 無時間碼
      { id: 'i2', text: '重疊甲', start: 1, end: 3, track: 0, timed: true },              // 2. 重疊
      { id: 'i3', text: '重疊乙', start: 2, end: 4, track: 0, timed: true },              // 2. 重疊
      { id: 'i4', text: '一\n二\n三', start: 5, end: 6, track: 0, timed: true },          // 3. 字幕 3 行以上
      { id: 'i5', text: ' 頭尾空白', start: 6, end: 7, track: 0, timed: true },           // 4. 頭尾為空白
      { id: 'i6', text: '中間  雙空白', start: 7, end: 8, track: 0, timed: true },        // 5. 雙重空白符號
      { id: 'i7', text: '前空白 (括號', start: 8, end: 9, track: 0, timed: true },        // 6. 括號+空白
      { id: 'i8', text: '這一句字數超過五個字', start: 9, end: 10, track: 0, timed: true }, // 7. 超過設定字數
      { id: 'i9', text: '命中自訂關鍵字', start: 10, end: 11, track: 0, timed: true },    // 8. 包含文字
      { id: 'x1', text: '僅(括號)', start: 11, end: 12, track: 0, timed: true },          // 排除：括號符號（短於字數上限）
      { id: 'x2', text: '仅含简字', start: 12, end: 13, track: 0, timed: true },          // 排除：含字庫文字（短於字數上限）
    ];
    panel.querySelector('#cpLenInput').value = '8';
    panel.querySelector('#cpContainsInput').value = '關鍵字';

    for (const open of [true, false]) {
      panel.classList.toggle('show', open);
      renderCheckPanel();
      expect(badge.hidden).toBe(false);
      // i1..i9 共 9 句（i2/i3 同為重疊各計 1 句），x1/x2 不計入
      expect(badge.textContent).toBe('9');
    }

    // 清空包含文字與字數上限後，i8、i9 退出角標，僅剩 i1..i7 共 7 句
    panel.querySelector('#cpLenInput').value = '';
    panel.querySelector('#cpContainsInput').value = '';
    for (const open of [true, false]) {
      panel.classList.toggle('show', open);
      renderCheckPanel();
      expect(badge.hidden).toBe(false);
      expect(badge.textContent).toBe('7');
    }
  } finally {
    document.body.innerHTML = origBody;
  }
});
