// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let State, on, off, drawTimeline, runSceneCutDetection, initSceneCutPanel;
let progressListener = null;
let resolveDetect = null;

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
      stat: vi.fn().mockResolvedValue({ exists: true, size: 1024 }),
      onSceneCutProgress: vi.fn(cb => {
        progressListener = cb;
        return () => { progressListener = null; };
      }),
      detectSceneCuts: vi.fn(() => new Promise(resolve => {
        resolveDetect = resolve;
      })),
      cancelSceneCuts: vi.fn(),
    },
  });

  ({ State } = await import('../src/state.js'));
  ({ on, off } = await import('../src/events.js'));
  ({ drawTimeline } = await import('../src/timeline-renderer.js'));
  ({ runSceneCutDetection } = await import('../src/scene-cuts.js'));
  ({ initSceneCutPanel } = await import('../src/scene-cut-panel.js'));
  on('timeline:invalidate', drawTimeline);
  initSceneCutPanel();
});

describe('背景波形／切鏡運算期間的軌道更名穩定性', () => {
  it('雙擊字幕軌與視訊軌名稱進入編輯後，連續觸發 drawTimeline 仍保留原節點、焦點與輸入草稿', () => {
    State.tracks = [
      { name: 'CH', visible: true, locked: false },
      { name: 'EN', visible: true, locked: false },
    ];
    State.trackCount = 2;
    State.listTrack = 0;
    State.videoTracks = [{ name: '視訊軌 1', visible: true, locked: false }];
    State.clips = [{
      id: 'c1',
      name: 'IF3_FTR_24fps_20FM.mov',
      path: 'D:/Film/IF3_FTR_24fps_20FM.mov',
      dur: 120,
      in: 0,
      out: 120,
      offset: 0,
      vtrack: 0,
      fps: 24,
      primary: true,
    }];
    State.duration = 120;

    drawTimeline();

    // 1. 字幕軌雙擊更名期間遭遇多次背景 drawTimeline()
    const subNameEl = document.querySelector('#tlGutterTracks .tl-gtrack[data-track="0"] .gname');
    expect(subNameEl).not.toBeNull();
    subNameEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    expect(subNameEl.contentEditable).toBe('true');
    expect(document.activeElement).toBe(subNameEl);

    subNameEl.innerText = '繁體中文字幕';
    for (let i = 0; i < 5; i += 1) {
      drawTimeline();
    }
    const afterRedrawSubEl = document.querySelector('#tlGutterTracks .tl-gtrack[data-track="0"] .gname');
    expect(afterRedrawSubEl).toBe(subNameEl);
    expect(afterRedrawSubEl.contentEditable).toBe('true');
    expect(document.activeElement).toBe(subNameEl);
    expect(afterRedrawSubEl.innerText).toBe('繁體中文字幕');

    subNameEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(State.tracks[0].name).toBe('繁體中文字幕');

    // 2. 視訊軌雙擊更名期間遭遇多次背景 drawTimeline()
    const vidNameEl = document.querySelector('#tlGutterVtracks .vgtrack[data-vtrack="0"] .gname');
    expect(vidNameEl).not.toBeNull();
    vidNameEl.dispatchEvent(new MouseEvent('mousedown', { button: 0, detail: 2, bubbles: true, cancelable: true }));
    expect(vidNameEl.contentEditable).toBe('true');
    expect(document.activeElement).toBe(vidNameEl);

    vidNameEl.innerText = '主畫面軌';
    for (let i = 0; i < 4; i += 1) {
      drawTimeline();
    }
    const afterRedrawVidEl = document.querySelector('#tlGutterVtracks .vgtrack[data-vtrack="0"] .gname');
    expect(afterRedrawVidEl).toBe(vidNameEl);
    expect(afterRedrawVidEl.contentEditable).toBe('true');
    expect(document.activeElement).toBe(vidNameEl);

    vidNameEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(State.videoTracks[0].name).toBe('主畫面軌');
  });

  it('切鏡背景掃描進度只更新面板與徽章，不重繪整條時間軸或銷毀軌道 DOM', async () => {
    State.sceneCuts = [];
    drawTimeline();
    const initialSubRow = document.querySelector('#tlGutterTracks .tl-gtrack[data-track="0"]');
    const initialAudioCanvas = document.querySelector('#tlAtracks');
    expect(initialSubRow).not.toBeNull();

    let changedCount = 0;
    let progressCount = 0;
    const onChanged = () => { changedCount += 1; };
    const onProgress = () => { progressCount += 1; };
    on('scenecuts:changed', onChanged);
    on('scenecuts:progress', onProgress);

    try {
      const jobPromise = runSceneCutDetection({ force: true });
      // 啟動瞬間發一次 scenecuts:changed
      const baselineChanged = changedCount;
      const rowAfterStart = document.querySelector('#tlGutterTracks .tl-gtrack[data-track="0"]');
      const reqCall = window.subtool.detectSceneCuts.mock.calls.at(-1)?.[0];
      expect(reqCall?.requestId).toBeTruthy();

      progressListener?.({ requestId: reqCall.requestId, pct: 35, phase: 'scanning' });
      progressListener?.({ requestId: reqCall.requestId, pct: 62, phase: 'scanning' });
      expect(progressCount).toBe(2);
      expect(changedCount).toBe(baselineChanged);
      expect(document.getElementById('sceneCutCountBadge')?.textContent).toBe('62%');
      // 軌道 DOM 在進度更新期間完全不被替換
      expect(document.querySelector('#tlGutterTracks .tl-gtrack[data-track="0"]')).toBe(rowAfterStart);
      expect(document.querySelector('#tlAtracks')).toBe(initialAudioCanvas);

      resolveDetect?.({ cuts: [{ t: 2.5, s: 0.7 }], cached: false });
      await jobPromise;
      expect(changedCount).toBeGreaterThan(baselineChanged);
    } finally {
      off?.('scenecuts:changed', onChanged);
      off?.('scenecuts:progress', onProgress);
    }
  });
});
