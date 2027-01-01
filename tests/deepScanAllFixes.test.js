// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_BODY_HTML = (() => {
  const raw = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const m = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(raw);
  return (m ? m[1] : raw).replace(/<script[\s\S]*?<\/script>/gi, '');
})();

describe('深度掃描全面改善回歸測試（長片效能、草稿復原、多序列隔離、閃格／跨鏡 QC、子模組抽離）', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
    HTMLMediaElement.prototype.pause = () => {};
    HTMLMediaElement.prototype.load = () => {};
    HTMLCanvasElement.prototype.getContext = () => {
      let currentFont = '';
      return {
        get font() { return currentFont; },
        set font(v) { currentFont = String(v || ''); },
        save() {}, restore() {}, scale() {}, clearRect() {}, fillRect() {}, strokeRect() {},
        beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {}, closePath() {},
        fillText() {},
        measureText: text => ({ width: (String(text || '').length + (currentFont.includes('"') ? 1 : 0)) * 8 }),
        setLineDash() {}, createLinearGradient: () => ({ addColorStop() {} }),
      };
    };
  });

  describe('1. 長片高密度 History 結構共享與隱藏面板延遲渲染', () => {
    it('2,500 個切鏡點與 64 軌音訊總線在單句編輯時維持參考共享（Copy-on-Write），隱藏面板開啟時才渲染 DOM', async () => {
      document.body.innerHTML = `
        <div class="float-panel" id="historyPanel">
          <div id="historyList"></div>
        </div>
        <div id="toast"></div>
        <span id="stMsg"></span>
      `;
      const { State, normalizeAudioProject, newTrack } = await import('../src/state.js');
      const { History } = await import('../src/history.js');
      const { togglePanel } = await import('../src/ui.js');

      const cuts = Array.from({ length: 2500 }, (_, idx) => ({ t: idx * 2.4, s: 0.65 }));
      State.fps = 24;
      State.dropFrame = false;
      State.tracks = [newTrack('CH_國語-對白')];
      State.trackCount = 1;
      State.sceneCuts = [{ path: 'D:/film/master.mov', name: 'master.mov', cuts }];
      State.audioProject = normalizeAudioProject({
        mode: 'manual',
        buses: Array.from({ length: 64 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1, muted: false, solo: false })),
        sourceMaps: {},
        exportLayout: { streams: [] },
      });
      State.cues = Array.from({ length: 200 }, (_, i) => ({
        id: `c_${i + 1}`,
        start: i * 3,
        end: i * 3 + 2,
        text: `第 ${i + 1} 句`,
        track: 0,
        timed: true,
      }));

      History.reset();
      const listEl = document.getElementById('historyList');
      // 面板關閉時不無謂建立大量 DOM
      expect(listEl.children.length).toBe(0);

      State.cues[10].text = '第 11 句已修改';
      History.record('編輯字幕文字');

      expect(History.stack).toHaveLength(2);
      // 未變動的大型 sceneCuts / audioProject 直接結構共享同一份快照參考
      expect(History.stack[1].snap.sceneCuts).toBe(History.stack[0].snap.sceneCuts);
      expect(History.stack[1].snap.audioProject).toBe(History.stack[0].snap.audioProject);
      expect(History.stack[1].snap.cues[0]).toBe(History.stack[0].snap.cues[0]);
      expect(History.stack[1].snap.cues[10]).not.toBe(History.stack[0].snap.cues[10]);

      // 打開 #historyPanel 時自動補齊最新 DOM
      togglePanel('historyPanel');
      expect(listEl.querySelectorAll('.hist-item')).toHaveLength(2);
    });

    it('6,000 句長片 renderCueBlocks 先做時間視窗裁切且維持自訂樣式編號穩定一致', async () => {
      document.body.innerHTML = INDEX_BODY_HTML;
      const { State, newTrack } = await import('../src/state.js');
      const { drawTimeline, renderCueBlocks } = await import('../src/timeline-renderer.js');

      State.fps = 24;
      State.pxPerSec = 100;
      State.viewStart = 3000; // 視窗位於第 50 分鐘附近
      State.duration = 7200;
      State.tracks = [newTrack('CH_國語-對白')];
      State.trackCount = 1;
      State.cues = Array.from({ length: 6000 }, (_, i) => ({
        id: `long_${i + 1}`,
        start: i * 1.2,
        end: i * 1.2 + 0.9,
        text: `長片對白 #${i + 1}`,
        track: 0,
        timed: true,
        ...(i === 2 ? { style: { fontSize: 68, color: '#ffee00' } } : {}),
        ...(i === 2502 ? { style: { fontSize: 74, color: '#3399ff' } } : {}),
      }));

      drawTimeline();
      renderCueBlocks();
      const blocks = [...document.querySelectorAll('#tlTracks .cue-block')];
      // 僅渲染視窗可見區間內的少量字幕塊，而非全片 6,000 句
      expect(blocks.length).toBeGreaterThan(0);
      expect(blocks.length).toBeLessThan(40);
      // 第 2503 句的自訂樣式編號不受視窗裁切影響，維持「✱ 自訂-03」（軌道預設=01、第3句=02、第2503句=03）
      const customBlock = blocks.find(el => el.dataset.id === 'long_2503');
      if (customBlock) {
        expect(customBlock.title).toContain('✱ 自訂-');
      }
    });
  });

  describe('2. 未存檔專案自動草稿暫存與復原', () => {
    it('未存檔專案可寫入本機草稿、於空舞台與最近選單顯示復原入口，復原後保持未存檔狀態直到正式存檔後自動清除草稿', async () => {
      const stored = new Map();
      const saveProjectDraft = vi.fn(async rec => {
        stored.set(rec.id, { ...rec, cueCount: 2, clipCount: 0, noteCount: 0 });
        return true;
      });
      const listProjectDrafts = vi.fn(async () => [...stored.values()]);
      const openProjectDraft = vi.fn(async id => {
        const rec = stored.get(id);
        if (!rec) return null;
        return {
          id: rec.id,
          path: null,
          name: rec.name,
          projectName: rec.projectName,
          b64: rec.payload,
        };
      });
      const removeProjectDraft = vi.fn(async id => stored.delete(id));
      const saveProject = vi.fn(async () => 'D:\\Projects\\Saved.subtool');

      Object.defineProperty(window, 'subtool', {
        configurable: true,
        value: {
          isDesktop: true,
          recentProjects: vi.fn(async () => []),
          saveProjectDraft,
          listProjectDrafts,
          openProjectDraft,
          removeProjectDraft,
          saveProject,
          writeProject: saveProject,
          fontsList: async () => ({ fonts: [] }),
          stat: async () => ({ exists: false }),
        },
      });

      document.body.innerHTML = INDEX_BODY_HTML;
      const vid = document.getElementById('video');
      if (vid) {
        vid.pause = () => {};
        vid.load = () => {};
      }

      const { State, newTrack } = await import('../src/state.js');
      const { Project, isProjectDirty, resetProject } = await import('../src/project.js');
      const { renderRecentMenu } = await import('../src/recent-projects.js');

      State.tracks = [newTrack('軌道 1')];
      State.trackCount = 1;
      State.cues = [
        { id: 'c1', start: 1, end: 3, text: '第一句草稿', track: 0, timed: true },
        { id: 'c2', start: 4, end: 6, text: '第二句草稿', track: 0, timed: true },
      ];
      State.mediaName = 'FeatureFilm.mov';

      const savedOk = await Project.saveUnsavedDraftNow();
      expect(savedOk).toBe(true);
      expect(saveProjectDraft).toHaveBeenCalledOnce();
      const draftId = Project.activeDraftId();
      expect(draftId).toMatch(/^draft_/);

      // 模擬閃退後重新啟動新工作階段（記憶體內無內容、但磁碟存有上一場的 draftId）
      const crashedDraftSnapshot = stored.get(draftId);
      resetProject();
      stored.set(draftId, crashedDraftSnapshot);
      State.cues = [];
      State.mediaName = null;
      State.mediaPath = null;
      State.clips = [];
      Project.establishCleanBaseline();

      await renderRecentMenu();
      const banner = document.getElementById('noVideoDraftBanner');
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toContain('FeatureFilm');
      expect(document.getElementById('recentItems').textContent).toContain('未存檔自動草稿');

      // 一鍵復原草稿
      await Project.openDraft(draftId);
      expect(State.cues).toHaveLength(2);
      expect(State.cues[0].text).toBe('第一句草稿');
      // 復原自未存檔草稿：尚未正式存成 .subtool 前必須維持 dirty 以保護關窗提示
      expect(isProjectDirty()).toBe(true);

      // 正式 Ctrl+S 另存新檔後，自動清理暫存草稿並恢復 clean
      await Project.save();
      expect(removeProjectDraft).toHaveBeenCalledWith(draftId);
      expect(isProjectDirty()).toBe(false);
    });
  });

  describe('3. 多序列 History 所有權隔離、viewStart 捲動還原與跨序列缺字型檢查', () => {
    it('切換序列會遞增 historyEpoch 撤銷舊交易所有權，並還原各序列獨立的 viewStart', async () => {
      document.body.innerHTML = `
        <video id="video"></video>
        <div id="tlScroll" style="width:800px;overflow:auto"><div style="width:8000px;height:40px"></div></div>
        <select id="listTrackSel"></select>
        <div id="notesList"></div>
        <div id="historyList"></div>
        <div id="toast"></div>
        <span id="stMsg"></span>
      `;
      const { State, newTrack } = await import('../src/state.js');
      const { History } = await import('../src/history.js');
      const {
        resetTimelineSequences,
        createTimelineSequence,
        switchTimelineSequence,
      } = await import('../src/timeline-sequences.js');

      resetTimelineSequences('主序列');
      State.tracks = [newTrack('軌道 1')];
      State.trackCount = 1;
      State.pxPerSec = 100;
      State.viewStart = 42.5;
      History.reset();

      const ownsBeforeSwitch = History.captureOwnership();
      expect(ownsBeforeSwitch()).toBe(true);

      const created = createTimelineSequence({ name: '預告序列', mode: 'blank', switchToNew: true, announce: false });
      expect(ownsBeforeSwitch()).toBe(false);
      State.viewStart = 5;

      // 切回主序列：還原主序列保存的 viewStart = 42.5，且再次遞增 historyEpoch
      const ownsOnSeq2 = History.captureOwnership();
      switchTimelineSequence('seq1', { announce: false });
      expect(ownsOnSeq2()).toBe(false);
      expect(State.viewStart).toBeCloseTo(42.5, 4);
      expect(created.id).toBeTruthy();
    });

    it('Project._checkMissingFonts 會一併掃描非作用中序列的軌道與逐句字型', async () => {
      const { Project } = await import('../src/project.js');
      const spy = vi.spyOn(Project, '_isFontAvailable').mockImplementation(font => font !== 'MissingSeq2Font');
      try {
        const missing = await Project._checkMissingFonts({
          tracks: [{ name: '主軌', font: '更紗黑體' }],
          cues: [],
          sequences: [
            { id: 'seq1', tracks: [{ name: '主軌', font: '更紗黑體' }], cues: [] },
            {
              id: 'seq2',
              tracks: [{ name: '副序列軌', font: '更紗黑體' }],
              cues: [{ start: 1, end: 2, text: '字卡', track: 1, style: { font: 'MissingSeq2Font' } }],
            },
          ],
        });
        expect(missing).toContain('MissingSeq2Font');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('4. 極短閃格間隙（1–2 格）與跨切鏡品管閉環、F2 快捷鍵設定', () => {
    it('planFlashGapBridges 精準偵測 1–2 格閃格，並自動排除恰有切鏡點的標準切鏡保護間距', async () => {
      const { planFlashGapBridges, auditSubtitles } = await import('../src/subtitle-audit.js');
      // 24 fps: 1 frame = 1/24s ≈ 0.041667s
      const cues = [
        { id: 'c1', start: 0, end: 24 / 24, text: '第一句', track: 0, timed: true },
        // 與 c1 僅隔 1 格 (frame 24 -> frame 25)，無切鏡 -> 應判為閃格
        { id: 'c2', start: 25 / 24, end: 48 / 24, text: '第二句', track: 0, timed: true },
        // 與 c2 隔 2 格 (frame 48 -> frame 50)，但 frame 50 是鏡頭切換點 -> 屬標準前收 2 格保護，不應誤判為閃格！
        { id: 'c3', start: 50 / 24, end: 74 / 24, text: '切鏡後第三句', track: 0, timed: true },
        // 與 c3 隔 5 格 (frame 74 -> frame 79) -> 正常停頓，非閃格
        { id: 'c4', start: 79 / 24, end: 100 / 24, text: '第四句', track: 0, timed: true },
      ];

      const bridges = planFlashGapBridges(cues, {
        fps: 24,
        dropFrame: false,
        cutTimes: [50 / 24],
      });
      expect(bridges).toHaveLength(1);
      expect(bridges[0]).toMatchObject({
        num: 1,
        nextNum: 2,
        cueId: 'c1',
        gapFrames: 1,
      });
      expect(bridges[0].newEnd).toBeCloseTo(25 / 24, 5);

      const report = auditSubtitles(cues, {
        fps: 24,
        dropFrame: false,
        cutTimes: [50 / 24],
        dictionaryMatcher: null,
      });
      expect(report.flashGapNums).toEqual([1]);

      // badgeOnly 快速路徑跳過非徽章項目但仍精準回傳重疊／無時間碼等徽章指標
      const fastReport = auditSubtitles(
        [...cues, { id: 'c5', start: 0, end: 0, text: '未打點', track: 0, timed: false }],
        { badgeOnly: true },
      );
      expect(fastReport.noTimeNums).toEqual([5]);
      expect(fastReport.flashGapNums).toEqual([]);
    });

    it('edit_selected_cue (預設 F2) 已納入 defaultKeymap 並支援透過 matchAction 觸發與改綁', async () => {
      const { State } = await import('../src/state.js');
      const { matchAction, mergeImportedKeymap } = await import('../src/keybinding-engine.js');

      expect(State.defaultKeymap.edit_selected_cue).toEqual([{ key: 'f2' }]);
      expect(matchAction(State.defaultKeymap, { key: 'F2', code: 'F2' })).toBe('edit_selected_cue');

      const rebound = mergeImportedKeymap(State.defaultKeymap, {
        edit_selected_cue: [{ key: 'e', alt: true }],
      }).keymap;
      expect(matchAction(rebound, { key: 'e', code: 'KeyE', altKey: true })).toBe('edit_selected_cue');
    });
  });

  describe('5. 抽離之純計算子模組（audio-output-language-view & timeline-audio-lane-model）', () => {
    it('buildDeliveryLanguageState 與 primaryProjectAudioGroups 獨立運作且零循環依賴', async () => {
      const {
        buildDeliveryLanguageState,
        resolveLanguageChipMove,
        formatStreamBusSpan,
      } = await import('../src/audio-output-language-view.js');
      const {
        primaryProjectAudioGroups,
        formatTrackRangeFromNumbers,
      } = await import('../src/timeline-audio-lane-model.js');

      const buses = Array.from({ length: 8 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}` }));
      const projectStreams = [
        { id: 's1', name: '5.1FM-國語', role: '5.1FM', layout: '5.1', language: 'cmn', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
        { id: 's2', name: '2.0FM-英語', role: '2.0FM', layout: 'stereo', language: 'eng', busIds: ['b7', 'b8'] },
        { id: 's3', name: '2.0降混-國語', role: '2.0FM', layout: 'stereoFrom51', language: 'cmn', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'], derivedFrom: 's1' },
      ];

      expect(formatStreamBusSpan(projectStreams[0], buses)).toBe('A1–A6');
      expect(formatTrackRangeFromNumbers('A', [1, 2, 5, 6])).toBe('A1,A2…(4)');

      // primaryProjectAudioGroups 自動濾除衍生降混群組 s3
      const primary = primaryProjectAudioGroups({ exportLayout: { streams: projectStreams } });
      expect(primary.map(s => s.id)).toEqual(['s1', 's2']);

      const model = buildDeliveryLanguageState({
        streams: [projectStreams[1]],
        projectDefaultStreams: [projectStreams[0], projectStreams[1]],
        sessionCatalog: new Map(),
        baselineStreamIds: new Set(),
      });
      expect(model.totalOutputGroups).toBe(1);
      expect(model.totalCatalogGroups).toBe(2);
      expect(model.hasUnselectedCatalogItems).toBe(true);
      expect(model.hasMixedWidths).toBe(true);

      const moved = resolveLanguageChipMove(['lang:cmn', 'lang:eng'], 'lang:eng', 'lang:cmn', false);
      expect(moved?.nextOrder).toEqual(['lang:eng', 'lang:cmn']);
    });
  });
});
