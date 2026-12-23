// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createViewportLayoutSync } from '../src/ui.js';
import { projectCanvasRect } from '../src/project-canvas.js';

describe('createViewportLayoutSync（視窗縮放、分隔線拖曳與容器尺寸即時同步）', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('videoWrap 或 tlScroll 改變尺寸時，於下一動畫幀即時觸發對應重繪並忽略相同尺寸避免迴圈', () => {
    const observers = [];
    class FakeResizeObserver {
      constructor(cb) {
        this.cb = cb;
        this.targets = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(el) { this.targets.push(el); }
      disconnect() { this.disconnected = true; }
      trigger(width, height) {
        this.cb([{ contentRect: { width, height } }]);
      }
    }

    const frames = [];
    const videoWrap = document.createElement('div');
    const tlScroll = document.createElement('div');
    Object.defineProperty(videoWrap, 'clientWidth', { configurable: true, get: () => 924 });
    Object.defineProperty(videoWrap, 'clientHeight', { configurable: true, get: () => 492 });
    Object.defineProperty(tlScroll, 'clientWidth', { configurable: true, get: () => 1200 });
    Object.defineProperty(tlScroll, 'clientHeight', { configurable: true, get: () => 220 });

    const onVideoResize = vi.fn();
    const onTimelineResize = vi.fn();
    const sync = createViewportLayoutSync({
      videoWrap,
      timelineScroll: tlScroll,
      onVideoResize,
      onTimelineResize,
      ResizeObserverCtor: FakeResizeObserver,
      requestFrame: cb => { frames.push(cb); return frames.length; },
      cancelFrame: () => {},
    });

    expect(observers).toHaveLength(2);

    // 相同尺寸不應重複排程
    observers[0].trigger(924, 492);
    expect(frames).toHaveLength(0);

    // 拖曳分隔線使 videoWrap 從 924 寬擴大到 1288 → 合併至單一 rAF 觸發 video 重繪
    observers[0].trigger(1288, 492);
    observers[0].trigger(1300, 492);
    expect(frames).toHaveLength(1);
    frames.shift()();
    expect(onVideoResize).toHaveBeenCalledTimes(1);
    expect(onTimelineResize).not.toHaveBeenCalled();

    // 驗證 1920x1080 畫布在 1288x492 下居中定位（不再停留在舊的 left=24px）
    const before = projectCanvasRect(924, 492, { projectCanvas: null, videoWidth: 1920, videoHeight: 1080 });
    const after = projectCanvasRect(1288, 492, { projectCanvas: null, videoWidth: 1920, videoHeight: 1080 });
    expect(before.x).toBe(25);
    expect(after.x).toBe(207);

    // 時間軸容器改變高度或寬度 → 觸發 timeline 重繪
    observers[1].trigger(1200, 310);
    expect(frames).toHaveLength(1);
    frames.shift()();
    expect(onTimelineResize).toHaveBeenCalledTimes(1);

    sync.dispose();
    expect(observers.every(o => o.disconnected)).toBe(true);
  });

  it('window.resize 拖動期間每幀即時排程重繪，不因 120ms 防抖凍結畫面，並於停止後再補一次收尾同步', () => {
    vi.useFakeTimers();
    const frames = [];
    const onVideoResize = vi.fn();
    const onTimelineResize = vi.fn();
    const onWindowResize = vi.fn();

    const sync = createViewportLayoutSync({
      onVideoResize,
      onTimelineResize,
      onWindowResize,
      ResizeObserverCtor: null,
      requestFrame: cb => { frames.push(cb); return frames.length; },
      cancelFrame: () => {},
      settleMs: 80,
    });

    // 連續拖動視窗多次：每次 rAF 都立即更新畫面
    window.dispatchEvent(new Event('resize'));
    expect(onWindowResize).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);
    frames.shift()();
    expect(onVideoResize).toHaveBeenCalledTimes(1);
    expect(onTimelineResize).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(40);
    window.dispatchEvent(new Event('resize'));
    frames.shift()();
    expect(onVideoResize).toHaveBeenCalledTimes(2);
    expect(onTimelineResize).toHaveBeenCalledTimes(2);

    // 停止拖動 80ms 後觸發最終收尾同步
    vi.advanceTimersByTime(80);
    expect(onVideoResize).toHaveBeenCalledTimes(3);
    expect(onTimelineResize).toHaveBeenCalledTimes(3);

    sync.dispose();
  });

  it('flush() 可於分隔線放開時立即取消待排程 rAF 並同步完成重繪', () => {
    const cancelFrame = vi.fn();
    const onVideoResize = vi.fn();
    const onTimelineResize = vi.fn();

    const sync = createViewportLayoutSync({
      onVideoResize,
      onTimelineResize,
      ResizeObserverCtor: null,
      requestFrame: () => 42,
      cancelFrame,
    });

    sync.schedule({ video: true });
    sync.flush({ timeline: true });
    expect(cancelFrame).toHaveBeenCalledWith(42);
    expect(onVideoResize).toHaveBeenCalledTimes(1);
    expect(onTimelineResize).toHaveBeenCalledTimes(1);

    sync.dispose();
  });

  it('實際 DOM：videoWrap 從 924×492 擴大為 1288×492 時，#safeFrame 立即重算居中座標', async () => {
    document.body.innerHTML = `
      <div id="videoWrap">
        <video id="video"></video>
        <div id="safeFrame"><div id="sf100"></div></div>
        <div id="imageLayer"></div>
        <div id="videoSub"></div>
        <div id="timecodeWatermark"><span id="timecodeWatermarkValue"></span></div>
      </div>
    `;
    const videoWrap = document.getElementById('videoWrap');
    const safeFrame = document.getElementById('safeFrame');
    let curW = 924;
    let curH = 492;
    Object.defineProperty(videoWrap, 'clientWidth', { configurable: true, get: () => curW });
    Object.defineProperty(videoWrap, 'clientHeight', { configurable: true, get: () => curH });

    vi.resetModules();
    const { drawSafeFrame } = await import('../src/video-renderer.js');

    let roCallback = null;
    class SingleRO {
      constructor(cb) { roCallback = cb; }
      observe() {}
      disconnect() {}
    }

    const frames = [];
    const sync = createViewportLayoutSync({
      videoWrap,
      onVideoResize: () => drawSafeFrame(),
      ResizeObserverCtor: SingleRO,
      requestFrame: cb => { frames.push(cb); return frames.length; },
      cancelFrame: () => {},
    });

    // 初始 924×492 → 16:9 畫框 left=25px, width=875px, height=492px
    drawSafeFrame();
    expect(safeFrame.style.left).toBe('25px');
    expect(safeFrame.style.width).toBe('875px');
    expect(safeFrame.style.height).toBe('492px');

    // 拉寬視窗／分隔線使 videoWrap 變為 1288×492
    curW = 1288;
    roCallback([{ contentRect: { width: 1288, height: 492 } }]);
    expect(frames).toHaveLength(1);
    frames.shift()();

    // #safeFrame 立即移回居中（left=207px），不再停留在舊位置
    expect(safeFrame.style.left).toBe('207px');
    expect(safeFrame.style.width).toBe('875px');
    expect(safeFrame.style.height).toBe('492px');

    // 同時拉高 videoWrap（例如拉低時間軸分隔線）→ 畫框等比放大並維持居中
    curH = 600;
    roCallback([{ contentRect: { width: 1288, height: 600 } }]);
    frames.shift()();
    expect(safeFrame.style.width).toBe('1067px');
    expect(safeFrame.style.height).toBe('600px');
    expect(safeFrame.style.left).toBe('111px');

    sync.dispose();
  });
});
