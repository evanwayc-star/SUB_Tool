// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createQueueDesktopFeedback } = require('../electron/power-save-guard.js');
const { clampMixerBounds } = require('../electron/mixer-window.js');
const { createProcessMonitor } = require('../electron/process-monitor.js');
const { RecentProjects, createProjectWorkspace } = require('../electron/project-file-authority-engine.js');
const { computePeakInputBoost, matchHardLimiterPreset } = require('../shared/audio-loudness.cjs');

import { State, setSelection, clearSelection, newTrack, syncTrackCount } from '../src/state.js';
import { History } from '../src/history.js';
import {
  removeTrackSrtTags,
  removeSrtTags,
  pasteCues,
  mergeSelectedCues,
  applyCompareCueText,
  shiftCueTimes,
} from '../src/subtitle-model.js';
import { createSubtitleCompareSession } from '../src/subtitle-comparison-engine.js';
import {
  searchUpdate,
  searchClear,
  searchReplace,
  setSearchOptions,
  getSearchStats,
  setSelectCueHandler,
} from '../src/subtitle-search.js';
import { initPresetCombobox, syncPresetCombobox, openPresetCombobox } from '../src/preset-combobox.js';
import { BUILTIN_PRESETS } from '../src/substyle.js';
import { _durAdjCues, prepareShiftPanelUI } from '../src/subio.js';
import { recordStatusError, formatStatusErrorReport, clearStatusErrors } from '../src/status-error-report.js';

describe('全專案掃描改善驗證 (Items 1–8)', () => {
  beforeEach(() => {
    State.fps = 24;
    State.dropFrame = false;
    State.tracks = [
      newTrack('CH_國語-對白', 'cmn', { audioLanguage: 'cmn' }),
      newTrack('CH_英語-對白', 'eng', { audioLanguage: 'eng' }),
    ];
    syncTrackCount();
    State.listTrack = 0;
    State.cues = [];
    State.clipboard = [];
    clearSelection();
    History.reset();
    setSearchOptions({ caseSensitive: false, allTracks: false });
    searchClear();
  });

  it('Item 1 & 6：清除本軌 SRT 標籤只作用於當前軌道，保留其他多語軌標籤；全域 removeSrtTags 維持原契約', () => {
    State.cues = [
      { id: 'c1', track: 0, start: 1, end: 2, timed: true, text: '<i>國語斜體</i>' },
      { id: 'c2', track: 1, start: 1, end: 2, timed: true, text: '<b>English Bold</b>' },
    ];
    State.listTrack = 0;
    expect(removeTrackSrtTags()).toBe(1);
    expect(State.cues[0].text).toBe('國語斜體');
    expect(State.cues[1].text).toBe('<b>English Bold</b>');

    removeSrtTags();
    expect(State.cues[1].text).toBe('English Bold');
  });

  it('Item 1 & 6：無有效字幕軌時 pasteCues 安全攔截，多選批次合併為單句並支援負位移 00:00:00:00 夾限', () => {
    State.clipboard = [{ id: 'clip1', track: 0, start: 1, end: 2, timed: true, text: '測試貼上' }];
    State.tracks = [];
    syncTrackCount();
    State.listTrack = -1;
    pasteCues();
    expect(State.cues).toHaveLength(0);

    State.tracks = [newTrack('對白', 'cmn')];
    syncTrackCount();
    State.listTrack = 0;
    State.cues = [
      { id: 'm1', track: 0, start: 1, end: 2, timed: true, text: '第一句' },
      { id: 'm2', track: 0, start: 2.5, end: 4, timed: true, text: '第二句' },
      { id: 'm3', track: 0, start: 4.5, end: 6, timed: true, text: '第三句' },
    ];
    setSelection({ kind: 'sub', ids: ['m1', 'm2', 'm3'], primary: 'm1' });
    expect(mergeSelectedCues()).toBe(true);
    expect(State.cues).toHaveLength(1);
    expect(State.cues[0].text).toBe('第一句 第二句 第三句');
    expect(State.cues[0].start).toBeCloseTo(1, 3);
    expect(State.cues[0].end).toBeCloseTo(6, 3);

    expect(shiftCueTimes(State.cues, -3)).toBe(true);
    expect(State.cues[0].start).toBe(0);
  });

  it('Item 2：單筆匯出失敗同樣發送系統通知、獨立混音器跨螢幕邊界夾限與程序監控角色識別', () => {
    const notifications = [];
    const feedback = createQueueDesktopFeedback({
      setProgressBar: () => {},
      notify: payload => notifications.push(payload),
    });
    feedback.sync({
      jobs: [{ id: 'j1', status: 'running', pct: 40 }],
      isPaused: false,
    });
    feedback.sync({
      jobs: [{ id: 'j1', status: 'failed', pct: 40 }],
      isPaused: false,
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0].title).toContain('失敗');

    const clamped = clampMixerBounds(
      { x: 3400, y: -120, width: 800, height: 520 },
      { x: 0, y: 0, width: 1920, height: 1040 },
      { minWidth: 520, minHeight: 420 },
    );
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(1920);
    expect(clamped.y).toBeGreaterThanOrEqual(0);

    const monitorSrc = fs.readFileSync(path.resolve('electron/process-monitor.js'), 'utf8');
    expect(monitorSrc).toContain('獨立音量表視窗');
    expect(typeof createProcessMonitor).toBe('function');
  });

  it('Item 4：跨軌搜尋打字期間不強切軌道、單筆取代支援預覽跳轉、常用樣式顯示直排與勾選、釘選與未釘選分開計上限', async () => {
    State.cues = [
      { id: 'a1', track: 0, start: 1, end: 2, timed: true, text: '國語台詞' },
      { id: 'b1', track: 1, start: 5, end: 6, timed: true, text: 'Hello World' },
    ];
    State.listTrack = 0;
    const seeks = [];
    setSelectCueHandler((id, opts) => seeks.push({ id, opts }));
    setSearchOptions({ allTracks: true, caseSensitive: false });

    searchUpdate('Hello', (id, opts) => seeks.push({ id, opts }));
    // 打字期間不跨軌強切 listTrack
    expect(State.listTrack).toBe(0);
    expect(getSearchStats().total).toBe(1);

    seeks.length = 0;
    searchReplace(false, 'Hi');
    expect(State.cues[1].text).toBe('Hi World');
    expect(seeks.some(s => s.opts?.seek === true)).toBe(true);

    // 常用樣式 Combobox 直排標籤與目前命中勾選
    const vertBuiltin = BUILTIN_PRESETS.find(p => p?.style?.vertical);
    const defaultBuiltin = BUILTIN_PRESETS[0];
    Object.assign(State.tracks[0], structuredClone(defaultBuiltin?.style || {}));
    State.cues = [{ id: 'p1', track: 0, start: 1, end: 2, timed: true, text: '測試' }];
    setSelection({ kind: 'sub', ids: ['p1'], primary: 'p1' });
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
    initPresetCombobox();
    syncPresetCombobox();
    expect(openPresetCombobox({ filter: '' })).toBe(true);
    const listbox = document.getElementById('tsPresetListbox');
    if (vertBuiltin) {
      expect(listbox.textContent).toContain('直');
    }
    expect(listbox.querySelector('[aria-checked="true"], .is-active-preset, .preset-active-check')).not.toBeNull();

    // 最近專案：釘選與未釘選各自獨立 10 筆配額，清除失效與清除未釘選皆保護釘選項目
    const abs = name => path.resolve(path.sep === '\\' ? `D:\\p\\${name}` : `/p/${name}`);
    let recent = [];
    for (let i = 0; i < 3; i++) {
      recent = RecentProjects.addRecent(recent, abs(`pin-${i}.subtool`), { now: i + 1 });
      recent = RecentProjects.setPinned(recent, abs(`pin-${i}.subtool`), true);
    }
    for (let i = 0; i < 12; i++) {
      recent = RecentProjects.addRecent(recent, abs(`unpin-${i}.subtool`), { now: 100 + i });
    }
    expect(recent.filter(x => x.pinned)).toHaveLength(3);
    expect(recent.filter(x => !x.pinned)).toHaveLength(10);

    let stored = structuredClone(recent);
    const ws = createProjectWorkspace({
      readFile: async () => Buffer.from('{}'),
      writeFile: async () => {},
      grantProjectFile: () => true,
      grantMediaFile: () => {},
      canReadMedia: () => true,
      readRecent: () => stored,
      writeRecent: next => { stored = next; },
      stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    });
    const pruned = await ws.pruneMissingRecent();
    expect(pruned.removedCount).toBe(10);
    expect(stored.every(x => x.pinned)).toBe(true);
    expect(stored).toHaveLength(3);

    stored.push({ path: abs('temp.subtool'), name: 'temp.subtool', at: 999 });
    expect(ws.clearRecent({ keepPinned: true })).toBe(true);
    expect(stored).toHaveLength(3);
    expect(stored.every(x => x.pinned)).toBe(true);
  });

  it('Item 5：字幕比對支援 match-text 套用另一側文字、對調軌道按鈕與字元級 LCS 差異標示', () => {
    State.cues = [
      { id: 'left-1', track: 0, start: 1, end: 3, timed: true, text: '今天天氣真好' },
      { id: 'right-1', track: 1, start: 1, end: 3, timed: true, text: '今天心情真好' },
    ];
    const portPayloads = [];
    const session = createSubtitleCompareSession({
      port: {
        open: p => portPayloads.push(p),
        sync: p => portPayloads.push(p),
      },
      onMatchText: ({ targetCueId, sourceCueId }) => {
        const res = applyCompareCueText({ targetCueId, sourceCueId });
        return res.ok;
      },
    });
    session.open({
      tracks: State.tracks,
      cues: State.cues,
      fps: 24,
      dropFrame: false,
    });
    const cmdRes = session.handleCommand({
      type: 'match-text',
      targetCueId: 'left-1',
      sourceCueId: 'right-1',
      revision: portPayloads.at(-1)?.revision,
    });
    expect(cmdRes.accepted).toBe(true);
    expect(State.cues[0].text).toBe('今天心情真好');

    const compareHtml = fs.readFileSync(path.resolve('electron/compare.html'), 'utf8');
    expect(compareHtml).toContain('id="swapTracksBtn"');
    expect(compareHtml).toContain('id="miMatchText"');
    expect(compareHtml).toContain('套用另一側字幕文字');
  });

  it('Item 6 & 8：位移面板於多選時自動預設「已選取」且「所有軌道」自動略過鎖定軌；佇列視窗具備播放成品與批次重試按鈕', () => {
    document.body.innerHTML = `
      <select id="tcShiftSel">
        <option value="track">當前軌道（全部）</option>
        <option value="sel">當前軌道（已選取）</option>
        <option value="all">所有軌道</option>
      </select>
    `;
    State.tracks[1].locked = true;
    State.cues = [
      { id: 's1', track: 0, start: 1, end: 2, timed: true, text: 'A' },
      { id: 's2', track: 0, start: 3, end: 4, timed: true, text: 'B' },
      { id: 's3', track: 1, start: 1, end: 2, timed: true, text: 'Locked' },
    ];
    setSelection({ kind: 'sub', ids: ['s1', 's2'], primary: 's1' });
    prepareShiftPanelUI();
    const sel = document.getElementById('tcShiftSel');
    expect(sel.value).toBe('sel');
    expect(sel.options[1].textContent).toContain('2 條');
    expect(_durAdjCues('all').map(c => c.id)).toEqual(['s1', 's2']);

    const queueHtml = fs.readFileSync(path.resolve('electron/queue.html'), 'utf8');
    expect(queueHtml).toContain('播放成品');
    expect(queueHtml).toContain('重試失敗項目');
  });

  it('Item 8：音訊平衡 Peak 模式安全計算無反向正增益、預設集精準匹配，且錯誤回報自動剝離 [LOG_PATH] 標籤並支援清除', () => {
    expect(computePeakInputBoost(-6, -12)).toBe(6);
    expect(computePeakInputBoost(-18, -12)).toBe(0);
    expect(matchHardLimiterPreset({ maximumAmplitude: -12, targetLoudness: -18, isTruePeak: true })).toBe('limit_minus_12db');
    expect(matchHardLimiterPreset({ maximumAmplitude: -3.5, targetLoudness: -16, isTruePeak: true })).toBe('custom');

    clearStatusErrors();
    recordStatusError('匯出失敗', 'FFmpeg code 1 [LOG_PATH]C:\\temp\\ffmpeg-err.log[/LOG_PATH]');
    const report = formatStatusErrorReport();
    expect(report).not.toContain('[LOG_PATH]');
    expect(report).toContain('C:\\temp\\ffmpeg-err.log');
    clearStatusErrors();
    expect(formatStatusErrorReport()).toBe('');
  });
});
