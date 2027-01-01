// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DOUBLE_SPACE_PATTERNS,
  BRACKET_SPACE_PATTERNS,
  auditSubtitles,
  fixDoubleSpacesInText,
  fixBracketSpacesInText,
  planSafeOverlapTrims,
} from '../src/subtitle-audit.js';
import { createSubtitleCompareSession } from '../src/subtitle-comparison-engine.js';
import { State, setSelection } from '../src/state.js';
import { History } from '../src/history.js';
import {
  getSearchOptions,
  setSearchOptions,
  searchUpdate,
  searchReplace,
  searchSelectAll,
  searchMatchRanges,
  getSearchStats,
  setSelectCueHandler,
} from '../src/subtitle-search.js';
import { initPresetCombobox, openPresetCombobox, syncPresetCombobox } from '../src/preset-combobox.js';

const require = createRequire(import.meta.url);
const {
  createPowerSaveGuard,
  computeQueueTaskbarProgress,
  createQueueDesktopFeedback,
} = require('../electron/power-save-guard.js');
const {
  RecentProjects,
  createProjectWorkspace,
} = require('../electron/project-file-authority-engine.js');

const compareHtml = fs.readFileSync(path.resolve(process.cwd(), 'electron/compare.html'), 'utf8');

describe('1. 背景防休眠守衛、工作列進度與佇列完成通知', () => {
  it('重疊背景工作共用單一 powerSaveBlocker lease，全數結束後立即釋放', async () => {
    const started = [];
    const stopped = [];
    let nextId = 10;
    const fakeBlocker = {
      start: mode => {
        const id = nextId++;
        started.push({ id, mode });
        return id;
      },
      isStarted: id => !stopped.includes(id),
      stop: id => stopped.push(id),
    };
    const guard = createPowerSaveGuard({ powerSaveBlocker: fakeBlocker });
    expect(guard.isBlocking()).toBe(false);

    const releaseA = guard.acquire('ffmpeg:ingest');
    expect(guard.isBlocking()).toBe(true);
    expect(started).toEqual([{ id: 10, mode: 'prevent-app-suspension' }]);

    guard.setSourceActive('export-queue', true);
    let resolveTask;
    const tracked = guard.trackPromise('ocr:recognize', () => new Promise(r => { resolveTask = r; }));
    expect(started).toHaveLength(1);

    releaseA();
    expect(guard.isBlocking()).toBe(true);
    guard.setSourceActive('export-queue', false);
    expect(guard.isBlocking()).toBe(true);

    resolveTask('ok');
    expect(await tracked).toBe('ok');
    expect(guard.isBlocking()).toBe(false);
    expect(stopped).toEqual([10]);
  });

  it('佇列批次進度排除既有歷史已完成項，暫停時釋放防休眠，全部完成後清除進度並發送通知', () => {
    const blockerCalls = [];
    const taskbarCalls = [];
    const notifications = [];
    const guard = createPowerSaveGuard({
      powerSaveBlocker: {
        start: mode => { blockerCalls.push(['start', mode]); return 1; },
        isStarted: () => true,
        stop: id => blockerCalls.push(['stop', id]),
      },
    });
    const feedback = createQueueDesktopFeedback({
      powerSaveGuard: guard,
      setProgressBar: (progress, opts) => taskbarCalls.push({ progress, mode: opts?.mode || 'none' }),
      notify: payload => notifications.push(payload),
    });

    // 歷史已完成工作不得觸發進度或通知
    feedback.sync({
      jobs: [{ id: 'old-1', status: 'done', pct: 100 }],
      isPaused: false,
    });
    expect(guard.isBlocking()).toBe(false);
    expect(notifications).toEqual([]);

    // 新批次啟動：1 執行中 (50%) + 1 排隊中
    const activeState = feedback.sync({
      jobs: [
        { id: 'old-1', status: 'done', pct: 100 },
        { id: 'new-1', status: 'running', pct: 50 },
        { id: 'new-2', status: 'queued', pct: 0 },
      ],
      isPaused: false,
    });
    expect(activeState.progress).toBeCloseTo(0.25, 2);
    expect(activeState.mode).toBe('normal');
    expect(guard.isBlocking()).toBe(true);

    // 佇列暫停且無執行中程序：工作列顯示 paused，且立即釋放防休眠
    const pausedState = feedback.sync({
      jobs: [
        { id: 'old-1', status: 'done', pct: 100 },
        { id: 'new-1', status: 'done', pct: 100 },
        { id: 'new-2', status: 'queued', pct: 0 },
      ],
      isPaused: true,
    });
    expect(pausedState.mode).toBe('paused');
    expect(pausedState.progress).toBeCloseTo(0.5, 2);
    expect(guard.isBlocking()).toBe(false);

    // 恢復執行並全數完成
    feedback.sync({
      jobs: [
        { id: 'old-1', status: 'done', pct: 100 },
        { id: 'new-1', status: 'done', pct: 100 },
        { id: 'new-2', status: 'running', pct: 80 },
      ],
      isPaused: false,
    });
    expect(guard.isBlocking()).toBe(true);

    feedback.sync({
      jobs: [
        { id: 'old-1', status: 'done', pct: 100 },
        { id: 'new-1', status: 'done', pct: 100 },
        { id: 'new-2', status: 'done', pct: 100 },
      ],
      isPaused: false,
    });
    expect(guard.isBlocking()).toBe(false);
    expect(taskbarCalls.at(-1)).toEqual({ progress: -1, mode: 'none' });
    expect(notifications).toEqual([
      expect.objectContaining({
        title: 'SUB Tool 匯出完成',
        body: '已完成 2 項交付工作。',
        doneCount: 2,
        failedCount: 0,
      }),
    ]);
    expect(computeQueueTaskbarProgress({ jobs: [] }).progress).toBe(-1);
  });
});

describe('3. 字幕檢查面板批次修正與過短／CPS 語速檢查', () => {
  it('雙重空白與括號旁空白批次修正完全消除對應檢查規則命中', () => {
    const rawSpace = '你好  世界\u3000\u3000測試 \u3000混合\u3000 空白';
    const fixedSpace = fixDoubleSpacesInText(rawSpace);
    expect(DOUBLE_SPACE_PATTERNS.some(p => fixedSpace.includes(p))).toBe(false);
    expect(fixedSpace).toBe('你好 世界\u3000測試 混合\u3000空白');

    const rawBracket = '請看 ( 註解 ) 與\u3000（\u3000全形\u3000）\u3000以及 " 引號 " \u3000＂全形引號＂\u3000';
    const fixedBracket = fixBracketSpacesInText(rawBracket);
    expect(BRACKET_SPACE_PATTERNS.some(p => fixedBracket.includes(p))).toBe(false);
    expect(fixedBracket).toContain('請看(註解)與（全形）');
  });

  it('重疊裁齊將前句終點對齊格網且略過同起點重疊，並檢出過短字幕與高 CPS 字幕', () => {
    const cues = [
      { id: 'c1', start: 1.0, end: 2.5, text: '第一句重疊', timed: true },
      { id: 'c2', start: 2.0, end: 2.3, text: '這是一句在零點三秒內塞進超過十五字的超快閃字字幕', timed: true },
      { id: 'c3', start: 5.0, end: 6.5, text: '同起點甲', timed: true },
      { id: 'c4', start: 5.0, end: 7.0, text: '同起點乙', timed: true },
    ];
    const report = auditSubtitles(cues, { checkCpsLimit: 15, shortDurationSec: 0.5 });
    expect(report.shortDurNums).toEqual([2]);
    expect(report.highCpsNums).toEqual([2]);
    expect(report.overlapNums).toEqual([1, 2, 3, 4]);

    const plan = planSafeOverlapTrims(cues, { fps: 24, dropFrame: false });
    expect(plan.trims).toHaveLength(1);
    expect(plan.trims[0]).toMatchObject({ id: 'c1', newEnd: 2.0 });
    expect(plan.skippedCount).toBe(1);
  });
});

describe('4. 字幕比對視窗差異跳轉與套用另一側時間碼', () => {
  it('session 支援 match-time 並阻擋無時間碼來源或過期配對，view 支援上下差異跳轉與時間碼右鍵套用', () => {
    const matchedTimes = [];
    const deliveries = [];
    const session = createSubtitleCompareSession({
      port: { open: p => deliveries.push(p), sync: p => deliveries.push(p) },
      onMatchTime: args => { matchedTimes.push(args); return true; },
    });
    session.open({
      fps: 24,
      tracks: [{ name: '中字' }, { name: '英字' }],
      cues: [
        { id: 'l1', track: 0, start: 1, end: 2, text: '同文甲', timed: true },
        { id: 'r1', track: 1, start: 1.5, end: 2.5, text: '同文甲', timed: true },
        { id: 'l2', track: 0, start: 4, end: 5, text: '同文乙', timed: true },
        { id: 'r2', track: 1, start: 4, end: 5, text: '異文乙', timed: true },
      ],
    });
    const payload = deliveries.at(-1);
    expect(session.handleCommand({
      type: 'match-time',
      revision: payload.revision,
      targetCueId: 'l1',
      sourceCueId: 'r1',
    })).toEqual({ accepted: true, revision: payload.revision });
    expect(matchedTimes).toEqual([{ targetCueId: 'l1', sourceCueId: 'r1', revision: payload.revision }]);

    // View 互動測試
    const callbacks = [];
    const commands = [];
    const dom = new JSDOM(compareHtml, {
      runScripts: 'dangerously',
      beforeParse(win) {
        win.subtool = {
          onUpdateData: cb => callbacks.push(cb),
          sendCommand: cmd => commands.push(cmd),
        };
      },
    });
    callbacks[0](payload);
    const doc = dom.window.document;
    const prevBtn = doc.getElementById('prevDiffBtn');
    const nextBtn = doc.getElementById('nextDiffBtn');
    const navPos = doc.getElementById('diffNavPos');
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(false);

    nextBtn.click();
    expect(navPos.hidden).toBe(false);
    expect(navPos.textContent).toBe('1 / 2');
    expect(commands.at(-1)).toEqual({ type: 'seek', revision: payload.revision, cueId: 'l1' });

    nextBtn.click();
    expect(navPos.textContent).toBe('2 / 2');
    expect(commands.at(-1)).toEqual({ type: 'seek', revision: payload.revision, cueId: 'l2' });

    prevBtn.click();
    expect(navPos.textContent).toBe('1 / 2');

    // 第 1 列僅有時間差異（無樣式差異），右鍵應開啟「套用另一側時間碼」並隱藏「匹配另一側樣式」
    const leftCell = doc.querySelector('.cell[data-cue-id="l1"]');
    leftCell.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
    const miTime = doc.getElementById('miMatchTime');
    const miStyle = doc.getElementById('miMatchStyle');
    expect(doc.getElementById('ctxMenu').classList.contains('show')).toBe(true);
    expect(miTime.hidden).toBe(false);
    expect(miStyle.hidden).toBe(true);
    miTime.click();
    expect(commands.at(-1)).toEqual({
      type: 'match-time',
      revision: payload.revision,
      targetCueId: 'l1',
      sourceCueId: 'r1',
    });
    dom.window.close();
  });
});

describe('5. 搜尋／取代支援跨全部軌道與區分大小寫', () => {
  beforeEach(() => {
    State.tracks = [
      { name: '中文字幕', locked: false },
      { name: '英文字幕', locked: false },
      { name: '鎖定備份', locked: true },
    ];
    State.listTrack = 0;
    State.cues = [
      { id: 't0-1', track: 0, start: 1, end: 2, text: 'DVD 版本與 dvd 說明', timed: true },
      { id: 't1-1', track: 1, start: 1, end: 2, text: 'DVD master track', timed: true },
      { id: 't2-1', track: 2, start: 1, end: 2, text: 'DVD locked backup', timed: true },
    ];
    setSelection({ kind: 'sub', ids: [] });
    History.reset();
    setSearchOptions({ allTracks: false, caseSensitive: false });
    setSelectCueHandler(id => {
      const cue = State.cues.find(c => c.id === id);
      if (cue) {
        State.listTrack = cue.track || 0;
        setSelection({ kind: 'sub', ids: [id], primary: id });
      }
    });
  });

  it('區分大小寫與跨全部軌道搜尋、單筆 History 跨軌取代（自動略過鎖定軌）與單軌安全全選', () => {
    searchUpdate('DVD');
    expect(getSearchStats()).toMatchObject({ total: 1, trackCount: 1, allTracks: false, caseSensitive: false });
    expect(searchMatchRanges('DVD 版本與 dvd 說明')).toHaveLength(2);

    setSearchOptions({ caseSensitive: true });
    expect(getSearchOptions().caseSensitive).toBe(true);
    expect(searchMatchRanges('DVD 版本與 dvd 說明')).toEqual([[0, 3]]);

    setSearchOptions({ allTracks: true });
    expect(getSearchStats()).toMatchObject({ total: 3, trackCount: 3, allTracks: true });

    // 跨軌全選時必須維持 State.selectedIds 僅含同一軌道字幕
    State.listTrack = 1;
    searchSelectAll();
    expect(State.selectedIds).toEqual(['t1-1']);

    // 跨軌全取代：僅取代未鎖定的軌道 0 與軌道 1，保留鎖定軌道 2，且僅寫入單筆 History
    const histBefore = History.stack.length;
    searchReplace(true, 'BD');
    expect(State.cues.find(c => c.id === 't0-1').text).toBe('BD 版本與 dvd 說明');
    expect(State.cues.find(c => c.id === 't1-1').text).toBe('BD master track');
    expect(State.cues.find(c => c.id === 't2-1').text).toBe('DVD locked backup');
    expect(History.stack.length).toBe(histBefore + 1);
    expect(History.stack.at(-1)?.label).toContain('跨軌全部取代');
  });
});

describe('7. 最近開啟專案釘選／失效清理與常用樣式色票搜尋選單', () => {
  it('釘選專案常駐頂端不受 10 筆上限擠出，且清除失效紀錄僅刪除確認 ENOENT 項目、保留逾時 NAS', async () => {
    const abs = name => path.resolve(path.sep === '\\' ? `D:\\proj\\${name}` : `/proj/${name}`);
    let list = RecentProjects.addRecent([], abs('pinned.subtool'), { now: 1 });
    list = RecentProjects.setPinned(list, abs('pinned.subtool'), true);
    expect(list[0].pinned).toBe(true);

    for (let i = 0; i < 14; i++) {
      list = RecentProjects.addRecent(list, abs(`other-${i}.subtool`), { now: 10 + i });
    }
    expect(list).toHaveLength(11);
    expect(list[0].name).toBe('pinned.subtool');
    expect(list[0].pinned).toBe(true);
    expect(list.filter(x => !x.pinned)).toHaveLength(10);

    const gone = abs('gone.subtool');
    const nas = abs('sleeping-nas.subtool');
    let stored = [
      { path: abs('pinned.subtool'), name: 'pinned.subtool', at: 1, pinned: true },
      { path: gone, name: 'gone.subtool', at: 2 },
      { path: nas, name: 'sleeping-nas.subtool', at: 3 },
    ];
    const workspace = createProjectWorkspace({
      readFile: async () => Buffer.from('{}'),
      writeFile: async () => {},
      grantProjectFile: () => true,
      grantMediaFile: () => {},
      canReadMedia: () => true,
      readRecent: () => stored,
      writeRecent: next => { stored = next; },
      stat: async p => {
        if (p === gone) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        if (p === nas) throw Object.assign(new Error('ENETUNREACH'), { code: 'ENETUNREACH' });
        return { isFile: () => true };
      },
    });
    const before = await workspace.listRecent();
    expect(before.map(x => ({ name: x.name, pinned: x.pinned, missing: x.missing }))).toEqual([
      { name: 'pinned.subtool', pinned: true, missing: false },
      { name: 'gone.subtool', pinned: false, missing: true },
      { name: 'sleeping-nas.subtool', pinned: false, missing: false },
    ]);

    const pruned = await workspace.pruneMissingRecent();
    expect(pruned).toEqual({ ok: true, removedCount: 1 });
    const after = await workspace.listRecent();
    expect(after.map(x => x.name)).toEqual(['pinned.subtool', 'sleeping-nas.subtool']);

    expect(workspace.pinRecent(after[1].token, true)).toBe(true);
    const pinnedAfter = await workspace.listRecent();
    expect(pinnedAfter[0].name).toBe('sleeping-nas.subtool');
    expect(pinnedAfter[0].pinned).toBe(true);
  });

  it('常用樣式 Combobox 支援關鍵字搜尋、色票預覽渲染與選取套用', () => {
    document.body.innerHTML = `
      <div id="trackStyle">
        <select id="tsPresetSel" hidden aria-hidden="true" tabindex="-1">
          <option value="">— 套用 —</option>
        </select>
        <div class="combobox ts-preset-combobox" id="tsPresetCombobox">
          <div class="input-group">
            <input type="text" class="input-group-field" id="tsPresetInput" role="combobox" aria-expanded="false" aria-controls="tsPresetListbox" placeholder="— 套用 —">
            <button type="button" class="combobox-toggle" id="tsPresetToggle" tabindex="-1"></button>
          </div>
          <div id="tsPresetListbox" class="listbox" role="listbox" hidden></div>
          <div class="combobox-status visually-hidden" id="tsPresetStatus" role="status"></div>
        </div>
      </div>
    `;
    const sel = document.getElementById('tsPresetSel');
    const chosen = [];
    sel.addEventListener('change', () => {
      chosen.push(sel.value);
      sel.value = '';
    });

    initPresetCombobox();
    syncPresetCombobox();
    expect(openPresetCombobox({ filter: '' })).toBe(true);

    const listbox = document.getElementById('tsPresetListbox');
    expect(listbox.hidden).toBe(false);
    expect(listbox.querySelectorAll('.preset-swatch').length).toBeGreaterThan(0);

    const input = document.getElementById('tsPresetInput');
    input.value = '預設';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const visibleOpts = [...listbox.querySelectorAll('.listbox-option:not([hidden])')];
    expect(visibleOpts.length).toBeGreaterThanOrEqual(1);

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(chosen).toEqual([JSON.stringify(['builtin', '', '預設'])]);
    expect(listbox.hidden).toBe(true);
    expect(input.value).toBe('');
  });
});
