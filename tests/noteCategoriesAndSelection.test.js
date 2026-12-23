// @vitest-environment jsdom
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchAction, mergeImportedKeymap } from '../src/keybinding-engine.js';
import { chaptersForSubmission, freezeExportSubmission } from '../src/delivery-submission.js';

let State, History, Menus, Notes, UI, Media, validateProjectIntegrity;

beforeAll(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = new DOMParser().parseFromString(fs.readFileSync('index.html', 'utf8'), 'text/html').body.innerHTML;
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() { return this.textContent; },
    set(value) { this.textContent = value; },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => new Proxy(
    { measureText: () => ({ width: 1 }), createLinearGradient: () => ({ addColorStop() {} }) },
    { get: (target, key) => target[key] || (() => {}), set: (target, key, value) => (target[key] = value, true) },
  );
  ({ State } = await import('../src/state.js'));
  ({ History } = await import('../src/history.js'));
  Menus = await import('../src/menus.js');
  Notes = await import('../src/notes.js');
  UI = await import('../src/ui.js');
  ({ Media } = await import('../src/media.js'));
  ({ validateProjectIntegrity } = await import('../src/project.js'));
  await import('../src/keyboard.js');
  vi.spyOn(Media, 'seek').mockResolvedValue(true);
});

beforeEach(() => {
  Menus.hideCtx();
  UI.closeModal();
  Object.assign(State, {
    keymap: structuredClone(State.defaultKeymap),
    cues: [],
    notes: [],
    tracks: [{ name: 'CH', visible: true, locked: false }],
    listTrack: 0,
    trackCount: 1,
    clips: [],
    externalAudioState: [],
    videoTracks: [{ visible: true }],
    duration: 100,
    fps: 25,
    dropFrame: false,
  });
  Notes.setNoteCategoryFilter('all');
  document.getElementById('toast').textContent = '';
  History.reset();
  Notes.renderNotes();
});

afterAll(() => {
  Menus.hideCtx();
  UI.closeModal();
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('備註三類別快捷鍵、同時間點唯一規則與類別互轉', () => {
  it('預設快捷鍵 V=備註用、M=字卡用、N=翻譯用，且舊版 V+M 設定檔會無縫遷移', () => {
    const press = key => matchAction(State.defaultKeymap, { key, code: `Key${key.toUpperCase()}` });
    expect(press('v')).toBe('add_note');
    expect(press('m')).toBe('add_note_card');
    expect(press('n')).toBe('add_note_translate');

    // 模擬舊版 key.json（add_note: [v, m]，無 add_note_card / add_note_translate）
    const legacy = structuredClone(State.defaultKeymap);
    legacy.add_note = [{ key: 'v' }, { key: 'm' }];
    delete legacy.add_note_card;
    delete legacy.add_note_translate;
    const { keymap } = mergeImportedKeymap(State.defaultKeymap, { keymap: legacy });
    expect(keymap.add_note).toEqual([{ key: 'v' }]);
    expect(keymap.add_note_card).toEqual([{ key: 'm' }]);
    expect(keymap.add_note_translate).toEqual([{ key: 'n' }]);

    // 使用者若把 n 自訂給別的動作，遷移不會搶走使用者的 n
    const customN = { ...legacy, pause: [{ key: 'n' }] };
    const migratedCustom = mergeImportedKeymap(State.defaultKeymap, { keymap: customN }).keymap;
    expect(migratedCustom.pause).toEqual([{ key: 'n' }]);
    expect(migratedCustom.add_note_translate).toEqual([]);
  });

  it('鍵盤 V / M / N 建立三類備註：同時間點允許不同類別，不允許重複同類別，同類再按只刪除該類別', () => {
    vi.spyOn(Media, 'displayTime').mockReturnValue(12);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', bubbles: true, cancelable: true }));
    expect(Notes.getNoteCategoryFilter()).toBe('note');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', bubbles: true, cancelable: true }));
    expect(Notes.getNoteCategoryFilter()).toBe('card');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', bubbles: true, cancelable: true }));
    expect(Notes.getNoteCategoryFilter()).toBe('translate');

    expect(State.notes.map(n => n.category)).toEqual(['note', 'card', 'translate']);
    expect(State.notes.every(n => n.time === 12)).toBe(true);

    // 點擊「+ 新增」（toggle: false）在同時間點不可重複新增同類別，但會切換到該類別分頁
    Notes.addNote({ toggle: false, category: 'card' });
    expect(Notes.getNoteCategoryFilter()).toBe('card');
    expect(State.notes).toHaveLength(3);
    expect(document.getElementById('toast').textContent).toContain('同時間點僅可新增不同類別');

    // 再按一次 M（toggle: true）只刪除該時間點的「字卡用」，保留備註用與翻譯用
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', bubbles: true, cancelable: true }));
    expect(State.notes.map(n => n.category)).toEqual(['note', 'translate']);
  });

  it('可透過單列類別膠囊與右鍵選單任意轉換類別，並阻擋同時間點轉成重複類別', () => {
    State.notes = [
      { id: 'n1', time: 5, text: '先記備註', done: false, category: 'note' },
      { id: 'n2', time: 5, text: '同點字卡', done: false, category: 'card' },
      { id: 'n3', time: 10, text: '要轉翻譯', done: false, category: 'note' },
    ];
    History.reset();
    Notes.renderNotes();

    // 單列膠囊：將 n3（10s 備註用）轉為「翻譯用」
    const n3Row = document.querySelector('.note-item[data-id="n3"]');
    n3Row.querySelector('.nt-cat').click();
    const toTranslate = [...document.querySelectorAll('#ctxmenu .ci')].find(el => el.textContent.includes('翻譯用'));
    expect(toTranslate).toBeTruthy();
    toTranslate.click();
    expect(State.notes.find(n => n.id === 'n3').category).toBe('translate');

    // Undo / Redo 應完整還原類別
    History.undo();
    expect(State.notes.find(n => n.id === 'n3').category).toBe('note');
    History.redo();
    expect(State.notes.find(n => n.id === 'n3').category).toBe('translate');

    // 嘗試將 n2（5s 字卡用）轉成「備註用」→ 因 5s 已有 n1（備註用），應阻擋並提示
    const n2Row = document.querySelector('.note-item[data-id="n2"]');
    n2Row.querySelector('.nt-cat').click();
    const toNote = [...document.querySelectorAll('#ctxmenu .ci')].find(el => el.textContent.includes('備註用'));
    toNote.click();
    expect(State.notes.find(n => n.id === 'n2').category).toBe('card');
    expect(document.getElementById('toast').textContent).toContain('同時間點不可有重複類別');

    // 內嵌改時間：嘗試把 n3（10s 翻譯用）改到 5s → 5s 沒有翻譯用，允許！
    document.querySelector('.note-item[data-id="n3"] .nt-time').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    let inp = document.querySelector('.nt-te');
    inp.value = '00:00:05:00';
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(State.notes.find(n => n.id === 'n3').time).toBe(5);

    // 再把 15s 的另一個「備註用」改到 5s（已有 n1 備註用）→ 應阻擋
    State.notes.push({ id: 'n4', time: 15, text: '第二筆備註用', done: false, category: 'note' });
    History.reset();
    Notes.renderNotes();
    document.querySelector('.note-item[data-id="n4"] .nt-time').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    inp = document.querySelector('.nt-te');
    inp.value = '00:00:05:00';
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(State.notes.find(n => n.id === 'n4').time).toBe(15);
    expect(document.getElementById('toast').textContent).toContain('同時間點不可有重複類別');
  });

  it('分類篩選頁籤即時顯示各類計數與篩選列表，且不影響專案序列化還原', async () => {
    State.notes = [
      { id: 'a', time: 1, text: '備註一', done: false, category: 'note' },
      { id: 'b', time: 2, text: '字卡一', done: false, category: 'card' },
      { id: 'c', time: 3, text: '翻譯一', done: false, category: 'translate' },
    ];
    Notes.renderNotes();

    expect(document.querySelectorAll('.note-item')).toHaveLength(3);
    document.querySelector('.nt-filter-btn[data-filter="card"]').click();
    expect([...document.querySelectorAll('.note-item')].map(el => el.dataset.id)).toEqual(['b']);
    document.querySelector('.nt-filter-btn[data-filter="translate"]').click();
    expect([...document.querySelectorAll('.note-item')].map(el => el.dataset.id)).toEqual(['c']);
    document.querySelector('.nt-filter-btn[data-filter="all"]').click();
    expect(document.querySelectorAll('.note-item')).toHaveLength(3);

    // 專案驗證拒絕錯型 category，舊檔缺 category 還原為預設 'note'
    expect(validateProjectIntegrity({
      version: 3, tracks: [{ name: 'CH' }], cues: [], clips: [],
      notes: [{ time: 1, text: 'x', category: 123 }],
    }).valid).toBe(false);
    expect(validateProjectIntegrity({
      version: 3, tracks: [{ name: 'CH' }], cues: [], clips: [],
      notes: [{ time: 1, text: '舊檔', done: false }, { time: 2, text: '字卡', category: 'card' }],
    }).valid).toBe(true);
  });
});

describe('備註列表多選：Ctrl+左鍵、Ctrl+右鍵取消單項、Shift+左鍵範圍多選', () => {
  beforeEach(() => {
    State.notes = [
      { id: 'n1', time: 1, text: '第一則', done: false, category: 'note' },
      { id: 'n2', time: 2, text: '第二則', done: false, category: 'card' },
      { id: 'n3', time: 3, text: '第三則', done: false, category: 'translate' },
      { id: 'n4', time: 4, text: '第四則', done: false, category: 'note' },
      { id: 'n5', time: 5, text: '第五則', done: false, category: 'card' },
    ];
    History.reset();
    Notes.renderNotes();
  });

  const selectedIds = () => [...document.querySelectorAll('.note-item.nt-selected')].map(el => el.dataset.id);
  const rowEl = id => document.querySelector(`.note-item[data-id="${id}"]`);

  it('Ctrl+左鍵累加選取，Ctrl+右鍵取消該項選取而不開選單且保留其餘選取', () => {
    rowEl('n1').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    rowEl('n3').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    rowEl('n5').querySelector('.nt-time').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    expect(selectedIds()).toEqual(['n1', 'n3', 'n5']);

    // Ctrl+右鍵點 n3 → 取消 n3 選取，保留 n1 與 n5，且不開右鍵選單
    const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ctrlKey: true });
    rowEl('n3').dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(true);
    expect(selectedIds()).toEqual(['n1', 'n5']);
    expect(document.querySelector('#ctxmenu.show')).toBeNull();

    // Ctrl+右鍵點未選取的 n2 → 不選取、不開選單、不影響 n1 與 n5
    rowEl('n2').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(selectedIds()).toEqual(['n1', 'n5']);
    expect(document.querySelector('#ctxmenu.show')).toBeNull();
  });

  it('Shift+左鍵支援連續範圍多選，並可搭配右鍵批次轉換類別', () => {
    rowEl('n2').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    rowEl('n4').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    expect(selectedIds()).toEqual(['n2', 'n3', 'n4']);

    // Ctrl+右鍵取消中間的 n3
    rowEl('n3').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ctrlKey: true }));
    expect(selectedIds()).toEqual(['n2', 'n4']);

    // 在已選項目上按一般右鍵 → 開啟批次右鍵選單並一次轉為「翻譯用」
    rowEl('n4').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const ctxBtn = document.querySelector('[data-menu-id="note-cat-translate"]');
    expect(ctxBtn).not.toBeNull();
    ctxBtn.click();
    expect(State.notes.find(n => n.id === 'n2').category).toBe('translate');
    expect(State.notes.find(n => n.id === 'n4').category).toBe('translate');
    expect(State.notes.find(n => n.id === 'n1').category).toBe('note');
  });
});

describe('影片匯出書籤：全部三類別皆納入書籤', () => {
  it('勾選備註增加書籤時，備註用／字卡用／翻譯用全數輸出且同時間點不同類別自動合併', () => {
    const submission = freezeExportSubmission(
      { clips: [{ path: 'C:/master.mov', in: 0, out: 30, offset: 0 }], timelineStart: 0, duration: 30, audioOnly: false, videoTracks: [{ vt: 0 }], audioPlan: null },
      {
        notes: [
          { time: 2, text: '畫面微調', category: 'note' },
          { time: 5, text: '主標題卡', category: 'card' },
          { time: 5, text: '核對英文專名', category: 'translate' },
          { time: 12, text: '片尾譯名', category: 'translate' },
          { time: 18, text: '舊版無類別備註' },
        ],
        cues: [],
        tracks: [{}],
      },
    );

    const chapters = chaptersForSubmission(submission, { chapterNotes: true, format: 'h264' });
    expect(chapters).toEqual([
      { start: 0, end: 2, title: '影片開始' },
      { start: 2, end: 5, title: '備註：畫面微調', kind: 'note' },
      { start: 5, end: 12, title: '字卡用：主標題卡 ／ 翻譯用：核對英文專名', kind: 'note' },
      { start: 12, end: 18, title: '翻譯用：片尾譯名', kind: 'note' },
      { start: 18, end: 30, title: '備註：舊版無類別備註', kind: 'note' },
    ]);
  });

  it('編輯備註文字時 Shift+Enter 不會提前送出而保留換行，單按 Enter 才儲存並正確呈現多行', () => {
    State.notes = [{ id: 'ml1', time: 39.4, text: '第一行', done: false, category: 'note' }];
    History.reset();
    Notes.renderNotes();

    const txt = document.querySelector('.note-item[data-id="ml1"] .nt-text');
    txt.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(txt.contentEditable).toBe('true');

    // Shift+Enter 插入換行但不結束編輯
    const shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
    txt.dispatchEvent(shiftEnter);
    expect(shiftEnter.defaultPrevented).toBe(true);
    expect(txt.contentEditable).toBe('true');

    // 模擬多行輸入後單按 Enter 儲存
    txt.innerText = '第一行\n第二行';
    const plainEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    txt.dispatchEvent(plainEnter);
    expect(plainEnter.defaultPrevented).toBe(true);
    expect(txt.contentEditable).toBe('false');
    expect(State.notes[0].text).toBe('第一行\n第二行');
    expect(txt.innerHTML).toBe('第一行<br>第二行');
  });

  it('「統一編輯備註」視窗中 Shift+Enter 保留換行，單按 Enter 直接儲存變更並關閉', () => {
    State.notes = [{ id: 'be1', time: 12, text: '舊文字', done: false, category: 'note' }];
    History.reset();
    Notes.renderNotes();

    const row = document.querySelector('.note-item[data-id="be1"]');
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const editBtn = [...document.querySelectorAll('#ctxmenu .ci')].find(el => el.textContent.includes('統一編輯'));
    expect(editBtn).toBeTruthy();
    editBtn.click();

    const ta = document.getElementById('batchNoteInput');
    expect(ta).toBeTruthy();

    // Shift+Enter 交給 textarea 原生換行，不關閉視窗
    const shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
    ta.dispatchEvent(shiftEnter);
    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(document.getElementById('modalBg').classList.contains('show')).toBe(true);

    // 單按 Enter 立即儲存多行文字並關閉視窗
    ta.value = '第一行\n第二行';
    const plainEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    ta.dispatchEvent(plainEnter);
    expect(plainEnter.defaultPrevented).toBe(true);
    expect(State.notes[0].text).toBe('第一行\n第二行');
    expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
  });

  it('「清除該類備註」在單一類別分頁只清除該類別備註並保留其他類別，在「全部」分頁則清除全部', () => {
    State.notes = [
      { id: 'c1', time: 1, text: '一般備註', done: false, category: 'note' },
      { id: 'c2', time: 2, text: '字卡一', done: false, category: 'card' },
      { id: 'c3', time: 3, text: '字卡二', done: false, category: 'card' },
      { id: 'c4', time: 4, text: '翻譯一', done: false, category: 'translate' },
    ];
    History.reset();

    // 切到「字卡用」後執行清除：僅刪 c2、c3，保留 c1 與 c4
    Notes.setNoteCategoryFilter('card');
    Notes.clearAllNotes();
    expect(document.getElementById('modalTitle').textContent).toBe('清除「字卡用」備註');
    expect(document.getElementById('modalBody').textContent).toContain('2 條備註');
    document.querySelector('#modalFoot button.danger').click();
    expect(State.notes.map(n => n.id)).toEqual(['c1', 'c4']);

    // 再次於空的「字卡用」按清除：不彈窗
    Notes.clearAllNotes();
    expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);

    // 切回「全部」後執行清除：清除剩餘 c1、c4
    Notes.setNoteCategoryFilter('all');
    Notes.clearAllNotes();
    expect(document.getElementById('modalTitle').textContent).toBe('清除所有備註');
    document.querySelector('#modalFoot button.danger').click();
    expect(State.notes).toEqual([]);
  });
});
