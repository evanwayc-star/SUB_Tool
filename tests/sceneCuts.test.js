// @vitest-environment jsdom
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  normalizeProjectSceneCuts,
  projectSceneCutsToTimeline,
  clipTimelineSceneCuts,
  findNearestSceneCutWithinFrames,
  getSceneCutJump,
  clearDetectedSceneCuts,
  addManualSceneCutAtTimelineTime,
  removeSceneCutAtTimelineTime,
  planSceneCutClipSplits,
  auditShotChanges,
  planShotChangeAlignments,
} from '../src/scene-cuts.js';
import {
  resolveSceneCutComparisonTargets,
  resetSceneCutPreviewCache,
} from '../src/scene-cut-preview.js';
import { buildVideoClipMenu } from '../src/timeline-context-menu-model.js';

const require = createRequire(import.meta.url);
const {
  buildSceneCutArgs,
  parseShowinfoPtsLine,
  planSceneCutSegments,
  mergeSegmentedSceneCuts,
  scoreAdaptiveSceneCuts,
  createSceneCutRuntime,
} = require('../electron/scene-cut-runtime.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let State, setSelection, deselect, Media, History, Project, validateProjectIntegrity, migrateProjectSchema, alignTrackShotChanges;

beforeAll(async () => {
  const parsed = new DOMParser().parseFromString(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'), 'text/html');
  document.body.innerHTML = parsed.body.innerHTML;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => {
    const target = {
      measureText() { return { width: 1 }; },
      createLinearGradient: () => ({ addColorStop() {} }),
    };
    return new Proxy(target, {
      get: (object, key) => object[key] || (() => {}),
      set: (object, key, value) => ((object[key] = value), true),
    });
  };
  Object.defineProperty(window, 'subtool', {
    configurable: true,
    value: {
      isDesktop: true,
      fontsList: vi.fn().mockResolvedValue({ fonts: [] }),
      stat: vi.fn().mockResolvedValue({ exists: false }),
    },
  });
  ({ State, setSelection, deselect } = await import('../src/state.js'));
  ({ Media } = await import('../src/media.js'));
  const { on } = await import('../src/events.js');
  const histMod = await import('../src/history.js');
  History = histMod.History;
  on('history:record', histMod.recordHistory);
  ({ Project, validateProjectIntegrity, migrateProjectSchema } = await import('../src/project.js'));
  ({ alignTrackShotChanges } = await import('../src/subtitle-model.js'));
});

describe('scene-cuts 時間域映射、專案持久化與導航', () => {
  it('支援修剪、偏移、變速、反轉與跨路徑檔名匹配映射至專案影格格網，並排除隱藏軌與靜態圖片', () => {
    const sourceCuts = [
      {
        path: 'D:/Archive/a.mp4',
        name: 'a.mp4',
        cuts: [
          { t: 1.0, s: 0.5 },  // clip1 修剪起點外
          { t: 3.0, s: 0.42 }, // clip1 內：2x 變速，offset=10 -> 10 + (3 - 2)/2 = 10.5s
          { t: 4.0, s: 0.25 }, // 僅 high 靈敏度可見
          { t: 5.0, s: 0.6 },  // clip1 修剪終點邊緣（忽略）
        ],
      },
      {
        // 無絕對路徑（模擬網頁版或跨機搬移後以檔名匹配）
        name: 'rev.mp4',
        cuts: [
          { t: 2.0, s: 0.55 }, // 反轉片段 in=1, out=5, offset=20 -> 20 + (5 - 2)/1 = 23.0s
        ],
      },
    ];

    const clips = [
      // 路徑已從 D:/Archive 搬移到 E:/NewFolder，應透過 name 自動匹配切鏡資料免重跑
      { id: 'c1', path: 'E:/NewFolder/a.mp4', name: 'a.mp4', in: 2, out: 5, offset: 10, speed: 2, reverse: false, vtrack: 0 },
      { id: 'c2', path: '/media/rev.mp4', name: 'rev.mp4', in: 1, out: 5, offset: 20, speed: 1, reverse: true, vtrack: 1 },
      { id: 'c3', path: 'D:/Archive/a.mp4', name: 'a.mp4', in: 2, out: 5, offset: 30, speed: 1, type: 'image', vtrack: 0 },
      { id: 'c4', path: 'D:/Archive/a.mp4', name: 'a.mp4', in: 2, out: 5, offset: 40, speed: 1, vtrack: 2 },
    ];
    const videoTracks = [
      { visible: true },
      { visible: true },
      { visible: false },
    ];

    const medium = projectSceneCutsToTimeline({
      clips,
      videoTracks,
      sourceCuts,
      sensitivity: 'medium',
      fps: 24,
      dropFrame: false,
    });
    expect(medium.map(c => ({ time: c.time, clipId: c.clipId }))).toEqual([
      { time: 10.5, clipId: 'c1' },
      { time: 23.0, clipId: 'c2' },
    ]);

    const high = projectSceneCutsToTimeline({
      clips,
      videoTracks,
      sourceCuts,
      sensitivity: 'high',
      fps: 24,
      dropFrame: false,
    });
    expect(high.map(c => c.time)).toEqual([10.5, 11.0, 23.0]);
  });

  it('normalizeProjectSceneCuts 於桌面模式保留路徑、網頁模式剝除本機路徑僅留檔名', () => {
    const raw = [
      { path: '\\\\Storage\\DCP\\Film_FTR.mov', size: 1024, cuts: [{ t: 12.5, s: 0.65432 }] },
    ];
    const desktopSaved = normalizeProjectSceneCuts(raw, { keepPaths: true });
    expect(desktopSaved).toEqual([
      { path: '\\\\Storage\\DCP\\Film_FTR.mov', name: 'Film_FTR.mov', size: 1024, cuts: [{ t: 12.5, s: 0.6543 }] },
    ]);

    const webSaved = normalizeProjectSceneCuts(raw, { keepPaths: false });
    expect(webSaved).toEqual([
      { name: 'Film_FTR.mov', size: 1024, cuts: [{ t: 12.5, s: 0.6543 }] },
    ]);
    expect(webSaved[0]).not.toHaveProperty('path');
  });

  it('.subtool 專案讀寫完整保存與還原切鏡標記，且清除標記支援 History.undo 復原', () => {
    const savedDoc = {
      app: 'SUB Tool',
      version: 3,
      fps: 24,
      tracks: [{ name: '軌道 1', visible: true, locked: false }],
      cues: [{ track: 1, start: 1, end: 3, text: '對白' }],
      clips: [{ name: 'MightyTrucks.mov', path: 'D:/Films/MightyTrucks.mov', dur: 100, in: 0, out: 100, offset: 0, vtrack: 0, primary: true }],
      media: { name: 'MightyTrucks.mov', path: 'D:/Films/MightyTrucks.mov', size: 9999 },
      notes: [],
      sceneCuts: [
        {
          path: 'D:/Films/MightyTrucks.mov',
          name: 'MightyTrucks.mov',
          cuts: [{ t: 10.0, s: 0.82 }, { t: 42.5, s: 0.61 }],
        },
      ],
    };

    const migrated = migrateProjectSchema(savedDoc);
    expect(validateProjectIntegrity(migrated).valid).toBe(true);
    expect(validateProjectIntegrity({ ...migrated, sceneCuts: ['bad'] }).valid).toBe(false);

    expect(Project.apply(migrated)).toBe(true);
    History.reset();

    expect(State.sceneCuts).toHaveLength(1);
    expect(State.sceneCuts[0].cuts).toEqual([{ t: 10, s: 0.82 }, { t: 42.5, s: 0.61 }]);

    // 清除切鏡標記並驗證 Ctrl+Z 復原
    expect(clearDetectedSceneCuts()).toBe(true);
    expect(State.sceneCuts).toEqual([]);
    History.undo();
    expect(State.sceneCuts).toHaveLength(1);
    expect(State.sceneCuts[0].cuts).toEqual([{ t: 10, s: 0.82 }, { t: 42.5, s: 0.61 }]);
  });

  it('I/O 打點微距貼齊只吸附指定格數內的最近切鏡點', () => {
    const cuts = [2.0, 5.0];
    expect(findNearestSceneCutWithinFrames(2.08, cuts, 25, 2)).toBe(2.0);
    expect(findNearestSceneCutWithinFrames(2.12, cuts, 25, 2)).toBeNull();
    expect(findNearestSceneCutWithinFrames(2.04, cuts, 25, 0)).toBeNull();
  });

  it('上／下一個切鏡跳轉精準跨越目前所在格而不原地踏步', () => {
    const cuts = [1.0, 3.5, 8.0];
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 0, dir: 1, fps: 25 })).toBe(1.0);
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 1.0, dir: 1, fps: 25 })).toBe(3.5);
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 3.5, dir: -1, fps: 25 })).toBe(1.0);
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 8.0, dir: 1, fps: 25 })).toBeNull();
    expect(getSceneCutJump({ cutTimes: cuts, currentTime: 1.0, dir: -1, fps: 25 })).toBeNull();
  });

  it('影片右鍵選單在可讀取動態影片時顯示「偵測鏡頭切換」，圖片與固定畫面不顯示', () => {
    let triggered = 0;
    const menu = buildVideoClipMenu(
      { name: 'clip.mp4', canDetectSceneCuts: true, locked: true },
      { detectSceneCuts: () => { triggered += 1; } },
    );
    const item = menu.find(entry => entry.id === 'detect_scene_cuts');
    expect(item?.label).toContain('偵測鏡頭切換');
    expect(item?.label).toContain('<svg ');
    item.act();
    expect(triggered).toBe(1);

    expect(buildVideoClipMenu({ isImage: true, canDetectSceneCuts: true }).some(i => i.id === 'detect_scene_cuts')).toBe(false);
    expect(buildVideoClipMenu({ frozen: true, canDetectSceneCuts: true }).some(i => i.id === 'detect_scene_cuts')).toBe(false);

    // 播放點新增／刪除切點與依切點切分片段選單項目
    let added = 0, removed = 0, splitAll = 0;
    const unlockedMenu = buildVideoClipMenu(
      {
        name: 'trailer.mp4',
        locked: false,
        canDetectSceneCuts: true,
        canAddSceneCutAtPlayhead: true,
        sceneCutSplitCount: 12,
      },
      {
        addSceneCutAtPlayhead: () => { added += 1; },
        splitAtSceneCuts: () => { splitAll += 1; },
      },
    );
    unlockedMenu.find(i => i.id === 'add_scene_cut_at_playhead').act();
    unlockedMenu.find(i => i.id === 'split_at_scene_cuts').act();
    expect(added).toBe(1);
    expect(splitAll).toBe(1);
    expect(unlockedMenu.find(i => i.id === 'split_at_scene_cuts')?.label).toContain('12 處');

    // 鎖定軌仍允許管理播放點切鏡標記，但不顯示片段切分
    const lockedWithCut = buildVideoClipMenu(
      { name: 'trailer.mp4', locked: true, hasSceneCutAtPlayhead: true, sceneCutSplitCount: 5 },
      { removeSceneCutAtPlayhead: () => { removed += 1; } },
    );
    expect(lockedWithCut.some(i => i.id === 'split_at_scene_cuts')).toBe(false);
    lockedWithCut.find(i => i.id === 'remove_scene_cut_at_playhead').act();
    expect(removed).toBe(1);
  });

  it('支援手動新增與刪除鏡頭切點（含未偵測起手、變速映射、靈敏度保留與 Undo/Redo）', () => {
    Object.assign(State, {
      fps: 24,
      dropFrame: false,
      videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
      clips: [
        // 2x 變速修剪片段：時間軸 [10, 14] 對應來源 [2, 10]
        { id: 'c-edit', name: 'trailer.mp4', path: 'D:/trailer.mp4', dur: 20, in: 2, out: 10, offset: 10, speed: 2, reverse: false, vtrack: 0, primary: true },
      ],
      sceneCuts: [],
      sceneCutSensitivity: 'low',
      sceneCutGuides: false,
    });
    deselect('video');
    History.reset();

    // 片段外與邊界禁止新增
    expect(addManualSceneCutAtTimelineTime(5.0).status).toBe('no-clip');
    expect(addManualSceneCutAtTimelineTime(10.0).status).toBe('near-edge');

    // 在時間軸 11.5s 新增手動切點 -> 來源時間 = 2 + (11.5 - 10) * 2 = 5.0s
    const addRes = addManualSceneCutAtTimelineTime(11.5);
    expect(addRes.ok).toBe(true);
    expect(addRes.sourceTime).toBeCloseTo(5.0, 5);
    expect(State.sceneCutGuides).toBe(true);
    // 手動切點分數為 1，在嚴格（low）靈敏度下依然可見
    expect(projectSceneCutsToTimeline().map(c => c.time)).toEqual([11.5]);

    // 同格重複新增應回報 already-exists
    expect(addManualSceneCutAtTimelineTime(11.5).status).toBe('already-exists');

    // 刪除切點（容許播放點 ±2 格內命中）
    const remRes = removeSceneCutAtTimelineTime(11.5 + 1 / 24, { maxFrames: 2 });
    expect(remRes.ok).toBe(true);
    expect(projectSceneCutsToTimeline()).toEqual([]);
    expect(State.sceneCuts).toEqual([]);

    // Ctrl+Z 復原刪除 -> 切點回來；再 Ctrl+Z 復原新增 -> 回到空狀態；Ctrl+Shift+Z 重做
    History.undo();
    expect(projectSceneCutsToTimeline().map(c => c.time)).toEqual([11.5]);
    History.undo();
    expect(projectSceneCutsToTimeline()).toEqual([]);
    History.redo();
    expect(projectSceneCutsToTimeline().map(c => c.time)).toEqual([11.5]);
  });

  it('一鍵依切點切分片段：支援快速閃切、選取範圍限定、保留接縫切鏡標記，且單次 Ctrl+Z 完整復原', () => {
    Object.assign(State, {
      fps: 25, // 1 格 = 0.04s
      dropFrame: false,
      duration: 20,
      videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
      clips: [
        {
          id: 'tlr-1',
          name: 'RedShoes_TLR.mp4',
          path: 'D:/RedShoes_TLR.mp4',
          dur: 12,
          in: 0,
          out: 12,
          offset: 0,
          speed: 1,
          reverse: false,
          vtrack: 0,
          primary: true,
          audioSourceId: 'src-tlr-1',
        },
        {
          id: 'tlr-2',
          name: 'Bonus.mp4',
          path: 'D:/Bonus.mp4',
          dur: 8,
          in: 0,
          out: 8,
          offset: 12,
          speed: 1,
          reverse: false,
          vtrack: 0,
          primary: false,
          audioSourceId: 'src-tlr-2',
        },
      ],
      sceneCuts: [
        // 含間隔僅 0.12s（3 格 < 0.2s）的預告片快速閃切
        { path: 'D:/RedShoes_TLR.mp4', name: 'RedShoes_TLR.mp4', cuts: [{ t: 3.0, s: 0.9 }, { t: 3.12, s: 0.85 }, { t: 8.0, s: 0.92 }] },
        { path: 'D:/Bonus.mp4', name: 'Bonus.mp4', cuts: [{ t: 4.0, s: 0.88 }] },
      ],
      sceneCutSensitivity: 'medium',
      sceneCutGuides: true,
    });
    deselect('video');
    History.reset();

    // 選取第一段影片時，僅切分選取片段（3 個切點 -> 切成 4 段），第二段維持原狀
    setSelection({ kind: 'video', ids: ['tlr-1'] });
    expect(planSceneCutClipSplits().scope).toBe('selected');
    expect(planSceneCutClipSplits().cutCount).toBe(3);

    const res = Media.splitClipsAtSceneCuts();
    expect(res).toMatchObject({ ok: true, splitCount: 3, segmentCount: 4, clipCount: 1 });
    expect(State.clips).toHaveLength(5); // tlr-1 變 4 段 + tlr-2 仍為 1 段

    const tlrSegments = State.clips.filter(c => c.path === 'D:/RedShoes_TLR.mp4');
    expect(tlrSegments.map(c => [c.offset, c.in, c.out])).toEqual([
      [0, 0, 3.0],
      [3.0, 3.0, 3.12],
      [3.12, 3.12, 8.0],
      [8.0, 8.0, 12],
    ]);
    // 所有切出段落皆共用原音來源
    expect(tlrSegments.every(c => c.audioSrc === 'video' && c.audioSourceId === 'src-tlr-1' || c.primary)).toBe(true);
    // 已切開的各段內部不再殘留未切虛線，但時間軸整體切鏡刻度（含接縫 3.0, 3.12, 8.0 與第二段 16.0）完整保留
    expect(tlrSegments.every(c => clipTimelineSceneCuts(c).length === 0)).toBe(true);
    expect(projectSceneCutsToTimeline().map(c => c.time)).toEqual([3.0, 3.12, 8.0, 16.0]);

    // 單次 History.undo() 必須原子復原全部 4 段回原本單一片段（不可需按 3 次）
    History.undo();
    expect(State.clips).toHaveLength(2);
    expect(State.clips[0]).toMatchObject({ id: 'tlr-1', offset: 0, in: 0, out: 12 });

    // Redo 重新切回 5 段
    History.redo();
    expect(State.clips).toHaveLength(5);
  });

  it('頂部選單列不再包含還原備份按鈕 (#browserDrafts)', () => {
    const htmlText = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    expect(htmlText).not.toContain('id="browserDrafts"');
    expect(htmlText).not.toContain('還原備份');
  });

  it('切鏡面板按鈕完整串接手動增刪切點與一鍵切分片段，且時間碼尺規 (#rulerCanvas) 右鍵不彈出任何選單', async () => {
    const { initSceneCutPanel, renderSceneCutPanel, addSceneCutAtPlayhead, removeSceneCutAtPlayhead, splitClipsBySceneCuts } = await import('../src/scene-cut-panel.js');
    await import('../src/menus.js');
    initSceneCutPanel();

    Object.assign(State, {
      fps: 25,
      dropFrame: false,
      duration: 10,
      viewStart: 0,
      pxPerSec: 100,
      videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
      clips: [{
        id: 'dom-clip-1',
        name: 'Demo.mp4',
        path: 'D:/Demo.mp4',
        dur: 10,
        in: 0,
        out: 10,
        offset: 0,
        speed: 1,
        reverse: false,
        vtrack: 0,
        primary: true,
        audioSourceId: 'src-demo',
      }],
      sceneCuts: [],
      sceneCutSensitivity: 'medium',
      sceneCutGuides: true,
    });
    deselect('video');
    History.reset();
    renderSceneCutPanel();

    // 面板按鈕初始狀態：有影片時可新增切點，尚無切點時刪除與切分皆停用
    expect(document.getElementById('sceneCutAddBtn').disabled).toBe(false);
    expect(document.getElementById('sceneCutRemoveBtn').disabled).toBe(true);
    expect(document.getElementById('sceneCutSplitBtn').disabled).toBe(true);

    // 透過播放點新增切點（2.0s 與 5.0s）
    const origDisplayTime = Media.displayTime;
    Media.displayTime = () => 2.0;
    try {
      expect(addSceneCutAtPlayhead().ok).toBe(true);
      expect(document.getElementById('sceneCutRemoveBtn').disabled).toBe(false);
      expect(document.getElementById('sceneCutSplitBtn').disabled).toBe(false);
      expect(document.getElementById('sceneCutSplitBtn').textContent).toContain('1');

      // 時間碼尺規 (#rulerCanvas) 不論在空白處或既有切點上按右鍵，皆不應彈出任何選單
      const tlLayer = document.getElementById('tlLayer');
      const rulerCanvas = document.getElementById('rulerCanvas');
      const ctxmenu = document.getElementById('ctxmenu');
      vi.spyOn(tlLayer, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 1000, height: 300 });
      const blankEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: 12 });
      rulerCanvas.dispatchEvent(blankEv);
      expect(blankEv.defaultPrevented).toBe(true);
      expect(ctxmenu.classList.contains('show')).toBe(false);

      const cutEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 12 });
      rulerCanvas.dispatchEvent(cutEv);
      expect(cutEv.defaultPrevented).toBe(true);
      expect(ctxmenu.classList.contains('show')).toBe(false);
      expect(projectSceneCutsToTimeline().map(c => c.time)).toEqual([2.0]);

      // 透過播放點新增第 2 個切點（5.0s），再刪除 2.0s 切點
      Media.displayTime = () => 5.0;
      expect(addSceneCutAtPlayhead().ok).toBe(true);
      expect(projectSceneCutsToTimeline().map(c => c.time)).toEqual([2.0, 5.0]);
      expect(document.getElementById('sceneCutSplitBtn').textContent).toContain('2');

      Media.displayTime = () => 2.0;
      expect(removeSceneCutAtPlayhead().ok).toBe(true);
      expect(projectSceneCutsToTimeline().map(c => c.time)).toEqual([5.0]);

      // 播放點移到 5.0s 驗證刪除後再復原，最後一鍵切分片段
      Media.displayTime = () => 5.0;
      expect(removeSceneCutAtPlayhead().ok).toBe(true);
      expect(projectSceneCutsToTimeline()).toEqual([]);
      History.undo();
      expect(projectSceneCutsToTimeline().map(c => c.time)).toEqual([5.0]);

      const splitRes = splitClipsBySceneCuts();
      expect(splitRes).toMatchObject({ ok: true, splitCount: 1, segmentCount: 2 });
      expect(State.clips).toHaveLength(2);
      // 切分完畢後已無未切分的內部切點，按鈕自動停用防重切
      expect(document.getElementById('sceneCutSplitBtn').disabled).toBe(true);
    } finally {
      Media.displayTime = origDisplayTime;
    }
  });

  it('切點懸停雙格比對：精準映射切點前一格（藍框）與切點當格（紅框），支援已切開接縫、防抖節流與快取秒開', async () => {
    vi.useFakeTimers();
    const clipFrameCalls = [];
    window.subtool.clipFrame = vi.fn(async req => {
      clipFrameCalls.push(req);
      return { ok: true, path: `${req.path}@${req.time.toFixed(6)}.png`, time: req.time, width: 1920, height: 1080 };
    });
    window.subtool.fileURL = vi.fn(async p => `subtool-local://frame/${encodeURIComponent(p)}`);

    try {
      await import('../src/timeline-renderer.js');
      resetSceneCutPreviewCache();

      // 驗證已切開接縫（Segment A 0..55s + Segment B 55..100s，24fps）：
      // 切點 55.0s（第 1320 格，時碼 00:00:55:00），前一格為第 1319 格（時碼 00:00:54:23）
      Object.assign(State, {
        fps: 24,
        dropFrame: false,
        duration: 100,
        viewStart: 50,
        pxPerSec: 100, // 55.0s 位於 x = (55 - 50) * 100 = 500px
        videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
        clips: [
          { id: 'seg-a', name: 'ShotA.mp4', path: 'D:/ShotA.mp4', dur: 60, in: 0, out: 55, offset: 0, speed: 1, reverse: false, vtrack: 0 },
          { id: 'seg-b', name: 'ShotB.mp4', path: 'D:/ShotB.mp4', dur: 50, in: 10, out: 55, offset: 55, speed: 1, reverse: false, vtrack: 0 },
        ],
        sceneCuts: [
          { path: 'D:/ShotA.mp4', name: 'ShotA.mp4', cuts: [{ t: 55.0, s: 1 }] },
          { path: 'D:/ShotB.mp4', name: 'ShotB.mp4', cuts: [{ t: 20.0, s: 0.9 }] }, // timeline 65.0s -> x = 1500px
        ],
        sceneCutSensitivity: 'medium',
        sceneCutGuides: true,
      });

      const targets = resolveSceneCutComparisonTargets(55.0);
      expect(targets.cutFrame).toBe(1320);
      expect(targets.prev).toMatchObject({
        frame: 1319,
        timecode: '00:00:54:23',
        clipId: 'seg-a',
        motherPath: 'D:/ShotA.mp4',
      });
      expect(targets.curr).toMatchObject({
        frame: 1320,
        timecode: '00:00:55:00',
        clipId: 'seg-b',
        motherPath: 'D:/ShotB.mp4',
      });
      // 前一格取樣落在 ShotA 第 1319 格內側 (54 + 23.25/24)；切點格取樣落在 ShotB 起點 in=10 第 0 格內側 (10 + 0.25/24)
      expect(targets.prev.sourceTime).toBeCloseTo((1319 + 0.25) / 24, 5);
      expect(targets.curr.sourceTime).toBeCloseTo(10 + 0.25 / 24, 5);

      const tlLayer = document.getElementById('tlLayer');
      const tlScroll = document.getElementById('tlScroll');
      const previewEl = document.getElementById('sceneCutHoverPreview');
      const prevImg = document.getElementById('sceneCutHoverPrevImg');
      const currImg = document.getElementById('sceneCutHoverCurrImg');
      vi.spyOn(tlLayer, 'getBoundingClientRect').mockReturnValue({ left: 40, top: 200, right: 1240, bottom: 500, width: 1200, height: 300 });
      vi.spyOn(tlScroll, 'getBoundingClientRect').mockReturnValue({ left: 40, top: 200, right: 1240, bottom: 500, width: 1200, height: 300 });

      // 1. 快速滑過切點（< 75ms 內移開）不觸發任何 FFmpeg clipFrame 解碼
      tlLayer.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 40 + 500, clientY: 210 }));
      expect(previewEl.hidden).toBe(false);
      expect(document.getElementById('sceneCutHoverPrevTc').textContent).toBe('00:00:54:23');
      expect(document.getElementById('sceneCutHoverCurrTc').textContent).toBe('00:00:55:00');
      await vi.advanceTimersByTimeAsync(30);
      tlLayer.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 40 + 300, clientY: 210 }));
      expect(previewEl.hidden).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(clipFrameCalls).toHaveLength(0);

      // 2. 滑鼠停留在 55:00 切點標記上達 75ms -> 自動載入藍框（前一格）與紅框（切點格）雙畫面
      tlLayer.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 40 + 502, clientY: 212 }));
      expect(previewEl.hidden).toBe(false);
      expect(previewEl.querySelector('.sc-hover-card.is-prev')).not.toBeNull();
      expect(previewEl.querySelector('.sc-hover-card.is-curr')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(80);
      await Promise.resolve();
      await Promise.resolve();

      expect(clipFrameCalls).toHaveLength(2);
      expect(prevImg.hidden).toBe(false);
      expect(currImg.hidden).toBe(false);
      expect(prevImg.getAttribute('src')).toContain(encodeURIComponent('D:/ShotA.mp4'));
      expect(currImg.getAttribute('src')).toContain(encodeURIComponent('D:/ShotB.mp4'));
      // 預覽視窗始終位於時間尺下方，不覆蓋上方 mpv 播放區
      expect( parseInt(previewEl.style.top, 10) ).toBeGreaterThanOrEqual(200 + 26);

      // 3. 移開隱藏，再次停駐同一切點直接命中記憶體 LRU 快取（0ms 同步顯示，不再重複呼叫 clipFrame）
      tlLayer.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
      expect(previewEl.hidden).toBe(true);

      tlLayer.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 40 + 500, clientY: 212 }));
      expect(previewEl.hidden).toBe(false);
      expect(prevImg.hidden).toBe(false);
      expect(currImg.hidden).toBe(false);
      expect(clipFrameCalls).toHaveLength(2);
    } finally {
      resetSceneCutPreviewCache();
      delete window.subtool.clipFrame;
      delete window.subtool.fileURL;
      vi.useRealTimers();
    }
  });

  it('切鏡防跨鏡檢查精準區分跨鏡違規、安全前收與刻意長跨鏡字幕，並無重疊批次對齊且支援復原', () => {
    const fps = 25; // 1 格 = 0.04s，切鏡點在 2.00s（第 50 格）與 5.00s（第 125 格）
    const cuts = [2.0, 5.0];
    const cues = [
      // #1 出點跨切鏡 +2 格（2.08s = 第 52 格）-> 應檢出，對齊到切鏡前 2 格（1.92s = 第 48 格）
      { id: 'q1', start: 0.4, end: 2.08, text: '跨鏡尾句', track: 0, timed: true },
      // #2 進點晚於切鏡 +3 格（2.12s = 第 53 格），出點在 3.50s -> 應檢出，進點對齊到切鏡格（2.00s = 第 50 格）
      { id: 'q2', start: 2.12, end: 3.5, text: '晚進句', track: 0, timed: true },
      // #3 已精準在切鏡前 2 格收（4.92s = 第 123 格）-> 安全，不得誤報
      { id: 'q3', start: 3.6, end: 4.92, text: '合格前收', track: 0, timed: true },
      // #4 刻意長跨鏡（從 5.00s 精準切鏡進，跨到 7.00s）-> 安全，不得誤報
      { id: 'q4', start: 5.0, end: 7.0, text: '合格長句', track: 0, timed: true },
    ];

    const issues = auditShotChanges({
      cues,
      cutTimes: cuts,
      fps,
      dangerFrames: 4,
      outGapFrames: 2,
      inGapFrames: 0,
    });
    expect(issues.map(item => item.num)).toEqual([1, 2]);
    expect(issues[0].endIssue.targetFrame).toBe(48);
    expect(issues[0].detail).toContain('出點跨切鏡 +2 格');
    expect(issues[1].startIssue.targetFrame).toBe(50);
    expect(issues[1].detail).toContain('進點晚於切鏡 3 格');

    const plan = planShotChangeAlignments({
      cues,
      cutTimes: cuts,
      fps,
      dropFrame: false,
      dangerFrames: 4,
      outGapFrames: 2,
      inGapFrames: 0,
    });
    expect(plan.skipped).toBe(0);
    expect(plan.updates).toEqual([
      { cueId: 'q1', num: 1, start: 0.4, end: 1.92, startChanged: false, endChanged: true },
      { cueId: 'q2', num: 2, start: 2.0, end: 3.5, startChanged: true, endChanged: false },
    ]);

    // 驗證 outGap=0 時，出點早於切鏡 2 格也會貼齊切鏡格
    const zeroGapIssues = auditShotChanges({
      cues: [{ id: 'z1', start: 0.4, end: 1.92, text: '差兩格到切鏡', track: 0, timed: true }],
      cutTimes: [2.0],
      fps,
      dangerFrames: 4,
      outGapFrames: 0,
      inGapFrames: 0,
    });
    expect(zeroGapIssues).toHaveLength(1);
    expect(zeroGapIssues[0].endIssue.targetFrame).toBe(50);

    // 整合 alignTrackShotChanges：驗證鎖軌擋寫、解鎖後一鍵對齊並可 Ctrl+Z 復原
    Object.assign(State, {
      fps: 25,
      dropFrame: false,
      listTrack: 0,
      tracks: [{ name: '主字幕', visible: true, locked: true }],
      videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
      clips: [{ id: 'vc1', name: 'film.mov', path: 'D:/film.mov', in: 0, out: 10, offset: 0, speed: 1, vtrack: 0 }],
      sceneCuts: [{ path: 'D:/film.mov', name: 'film.mov', cuts: [{ t: 2.0, s: 0.9 }, { t: 5.0, s: 0.9 }] }],
      sceneCutSensitivity: 'medium',
      sceneCutQcDangerFrames: 4,
      sceneCutQcOutGapFrames: 2,
      sceneCutQcInGapFrames: 0,
      cues: structuredClone(cues),
    });
    History.reset();

    // 鎖軌時禁止修改
    expect(alignTrackShotChanges()).toBe(0);
    expect(State.cues[0].end).toBeCloseTo(2.08, 4);

    // 解鎖後一鍵對齊 2 句，且復原後回到原本時間碼
    State.tracks[0].locked = false;
    expect(alignTrackShotChanges()).toBe(2);
    expect(State.cues[0].end).toBeCloseTo(1.92, 4);
    expect(State.cues[1].start).toBeCloseTo(2.0, 4);

    History.undo();
    expect(State.cues[0].end).toBeCloseTo(2.08, 4);
    expect(State.cues[1].start).toBeCloseTo(2.12, 4);
  });
});

describe('electron/scene-cut-runtime 自適應多特徵解析與暗場 FFmpeg 整合驗證', () => {
  it('解析 showinfo 逐格 pts_time 並於運動基底中依 timestampOffset 精準評分突波切鏡', () => {
    expect(parseShowinfoPtsLine('[Parsed_showinfo_2 @ 000] n:   24 pts:  12288 pts_time:1.000000 fmt:yuv420p')).toEqual({
      index: 24,
      ptsTime: 1.0,
    });

    const n = 50;
    const rawMetrics = new Float32Array(n).fill(5.0); // 模擬持續平順跟拍鏡頭基底
    const yMads = new Float32Array(n).fill(3.2);
    const uvMads = new Float32Array(n).fill(0.8);
    const histDeltas = new Float32Array(n).fill(2.4);
    const ptsSeconds = new Float64Array(n);
    for (let i = 0; i < n; i++) ptsSeconds[i] = 0.5 + i * 0.04;

    // 在第 25 格（pts = 1.50s，timestampOffset = -0.5 -> 來源時間 1.00s）發生運動鏡頭硬切
    rawMetrics[25] = 28.0;
    yMads[25] = 14.0;
    histDeltas[25] = 18.0;

    const cuts = scoreAdaptiveSceneCuts({
      rawMetrics,
      yMads,
      uvMads,
      histDeltas,
      ptsSeconds,
      frameCount: n,
      nominalFps: 25,
      videoClock: { timestampOffset: -0.5 },
    });
    expect(cuts).toHaveLength(1);
    expect(cuts[0].t).toBeCloseTo(1.0, 4);
    expect(cuts[0].s).toBeGreaterThanOrEqual(0.32);
  });

  it('支援長片平行分段規劃、邊界重疊去重、硬體解碼參數與自動退回軟解', async () => {
    const { EventEmitter } = require('node:events');
    const args = buildSceneCutArgs('D:/movie.mp4', { timestampOffset: -5.0 }, {
      hwaccel: true,
      sourceStart: 60,
      sourceEnd: 122,
    });
    expect(args).toContain('-hwaccel');
    expect(args).toContain('auto');
    expect(args).toContain('-copyts');
    // 來源 60s 對應容器 60 - (-5) = 65s；來源 122s 對應容器 127s
    expect(args[args.indexOf('-ss') + 1]).toBe('65.000000');
    expect(args[args.indexOf('-to') + 1]).toBe('127.000000');

    const segs = planSceneCutSegments(240, { minParallelDurationSec: 90, maxParallelWorkers: 3, overlapSec: 2 });
    expect(segs).toHaveLength(3);
    expect(segs[0]).toMatchObject({ keepStart: 0, keepEnd: 80, decodeStart: null, decodeEnd: 82 });
    expect(segs[1]).toMatchObject({ keepStart: 80, keepEnd: 160, decodeStart: 78, decodeEnd: 162 });
    expect(segs[2]).toMatchObject({ keepStart: 160, keepEnd: Infinity, decodeStart: 158, decodeEnd: null });

    const merged = mergeSegmentedSceneCuts([
      { segment: segs[0], cuts: [{ t: 12.0, s: 0.6 }, { t: 79.98, s: 0.45 }, { t: 80.5, s: 0.5 }] },
      { segment: segs[1], cuts: [{ t: 79.5, s: 0.5 }, { t: 80.02, s: 0.72 }, { t: 120.0, s: 0.65 }] },
      { segment: segs[2], cuts: [{ t: 200.0, s: 0.8 }] },
    ], { nominalFps: 25, minGapFrames: 5 });
    // 80.5 在 seg0 超出 keepEnd 被濾掉；79.98 與 80.02 僅差 0.04s (< 5 格) 自動去重保留分數較高之 80.02
    expect(merged.map(c => c.t)).toEqual([12.0, 80.02, 120.0, 200.0]);

    // 驗證硬體解碼失敗時自動無縫退回軟體解碼（不拋錯）
    const spawnedArgvs = [];
    const runtime = createSceneCutRuntime({
      getFFmpegPath: () => 'ffmpeg-mock',
      probe: async () => ({ duration: 10, video: { fps: 24 } }),
      preferHwaccel: true,
      spawn: (_bin, argv) => {
        spawnedArgvs.push(argv);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stderr.setEncoding = () => {};
        child.kill = () => {};
        setImmediate(() => {
          if (argv.includes('-hwaccel')) {
            child.stderr.emit('data', 'hwaccel init failed\n');
            child.emit('close', 1);
          } else {
            child.emit('close', 0);
          }
        });
        return child;
      },
    });
    const fakeSender = { isDestroyed: () => false, once: () => {}, removeListener: () => {} };
    const res = await runtime.detect(fakeSender, { path: 'D:/movie.mp4', requestId: 'hw-fallback-1' });
    expect(res.cuts).toEqual([]);
    expect(spawnedArgvs).toHaveLength(2);
    expect(spawnedArgvs[0]).toContain('-hwaccel');
    expect(spawnedArgvs[1]).not.toContain('-hwaccel');
  });
});
