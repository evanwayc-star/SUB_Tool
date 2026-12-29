import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PREVIEW_GUIDES,
  normalizePreviewGuides,
  computeAspectGuideBox,
  describePreviewGuidesSummary,
  buildMpvPreviewGuideEvents,
  screenYToSafeFrameY,
  safeFrameYToScreenY,
} from '../src/preview-guides.js';
import { renderASS } from '../src/formats.js';
import { assPlayResX, ASS_PLAY_RES } from '../src/substyle.js';
import { State, applyConfig } from '../src/state.js';

const require = createRequire(import.meta.url);
const { mergeRendererConfig } = require('../electron/ipc-guards.js');

describe('preview-guides 播放器安全框與遮幅參考線', () => {
  it('正規化設定並夾取超出範圍的基準線位置與未知比例', () => {
    const normalized = normalizePreviewGuides({
      frame100: false,
      thirdsGrid: true,
      aspectRatio: 'invalid-ratio',
      subtitleBaseline: true,
      subtitleBaselineY: 150,
    });
    expect(normalized).toEqual({
      ...DEFAULT_PREVIEW_GUIDES,
      frame100: false,
      thirdsGrid: true,
      aspectRatio: 'none',
      subtitleBaseline: true,
      subtitleBaselineY: 100,
    });
    expect(normalizePreviewGuides({ subtitleBaselineY: -150 }).subtitleBaselineY).toBe(0);
    expect(DEFAULT_PREVIEW_GUIDES.subtitleBaselineY).toBe(80);
    // 舊版設定檔留下的預設值 88（無 subtitleBaselineCoord）應自動遷移為 80；新版刻意設 88 則保留
    expect(normalizePreviewGuides({ subtitleBaseline: false, subtitleBaselineY: 88 }).subtitleBaselineY).toBe(80);
    expect(normalizePreviewGuides({ subtitleBaseline: true, subtitleBaselineY: 88, subtitleBaselineCoord: 'safeFrame' }).subtitleBaselineY).toBe(88);

    // 驗證經過 State.applyConfig() 時不會被預設的 subtitleBaselineCoord 蓋掉，舊 settings.json 的 88 確實遷移為 80
    State.previewGuides = { ...DEFAULT_PREVIEW_GUIDES };
    applyConfig({ previewGuides: { subtitleBaseline: true, subtitleBaselineY: 88 } });
    expect(State.previewGuides.subtitleBaselineY).toBe(80);
    expect(State.previewGuides.subtitleBaselineCoord).toBe('safeFrame');
    applyConfig({ previewGuides: { subtitleBaseline: true, subtitleBaselineY: 88, subtitleBaselineCoord: 'safeFrame' } });
    expect(State.previewGuides.subtitleBaselineY).toBe(88);
  });

  it('Y 座標 0%～100% 安全框對齊刻度精準映射 10/20/50/80/90 且全區間 0.1% 往返無損', () => {
    const landmarks = [
      [0, 0],     // 藍框上緣
      [10, 5],    // 白框上緣
      [20, 10],   // 黃框上緣
      [50, 50],   // 中間水平線
      [80, 90],   // 黃框下緣
      [90, 95],   // 白框下緣
      [100, 100], // 藍框下緣
    ];
    for (const [safeY, screenY] of landmarks) {
      expect(safeFrameYToScreenY(safeY)).toBe(screenY);
      expect(screenYToSafeFrameY(screenY)).toBe(safeY);
    }
    // 全區間 0.0%～100.0% 每 0.1% 步進雙向無損往返
    for (let tenths = 0; tenths <= 1000; tenths++) {
      const y = tenths / 10;
      expect(screenYToSafeFrameY(safeFrameYToScreenY(y))).toBe(y);
    }
  });

  it('在 16:9 畫布精確計算寬銀幕上下遮幅（Letterbox）與 4:3 左右遮幅（Pillarbox）', () => {
    const scope = computeAspectGuideBox('2.39:1', 1920, 1080);
    expect(scope.mode).toBe('letterbox');
    expect(scope.widthPct).toBe(100);
    expect(scope.heightPct).toBeCloseTo((1920 / 1080 / 2.39) * 100, 3);
    expect(scope.topPct).toBeCloseTo((100 - scope.heightPct) / 2, 3);

    const tv = computeAspectGuideBox('4:3', 1920, 1080);
    expect(tv.mode).toBe('pillarbox');
    expect(tv.widthPct).toBeCloseTo(75, 4);
    expect(tv.leftPct).toBeCloseTo(12.5, 4);
    expect(tv.barSizePct).toBeCloseTo(12.5, 4);

    const exact = computeAspectGuideBox('16:9', 1920, 1080);
    expect(exact.mode).toBe('exact');
    expect(exact.barSizePct).toBe(0);
  });

  it('在 9:16 直式畫布下自動將 4:3 轉為上下遮幅', () => {
    const box = computeAspectGuideBox('4:3', 1080, 1920);
    expect(box.mode).toBe('letterbox');
    expect(box.widthPct).toBe(100);
    expect(box.heightPct).toBeCloseTo(((1080 / 1920) / (4 / 3)) * 100, 4);
  });

  it('mpv ASS 向量繪圖與 HTML 百分比座標完全同構（如 4:3 左右遮幅落在 240 與 1680）', () => {
    const lines = buildMpvPreviewGuideEvents({
      guides: {
        frame100: false,
        actionSafe90: false,
        titleSafe80: false,
        centerCross: false,
        thirdsGrid: true,
        aspectRatio: '4:3',
        aspectMask: true,
        subtitleBaseline: true,
        subtitleBaselineY: 80,
      },
      safeEnd: '1:00:00.00',
      canvasWidth: 1920,
      canvasHeight: 1080,
    });

    // 左右黑幕：0..240 與 1680..1920；遮幅綠框：240..1680
    expect(lines.some(line => line.includes('m 0 0 l 240 0 l 240 1080 l 0 1080'))).toBe(true);
    expect(lines.some(line => line.includes('m 1680 0 l 1920 0 l 1920 1080 l 1680 1080'))).toBe(true);
    expect(lines.some(line => line.includes('m 240 0 l 1680 0 l 1680 1080 l 240 1080'))).toBe(true);
    // 三分線：640, 1280 與 360, 720
    expect(lines.some(line => line.includes('m 639 0 l 641 0'))).toBe(true);
    // 字幕基準線 Y=80% -> 畫面 90% -> round(0.90 * 1080) = 972（貼齊黃色 80% 安全框下緣）
    expect(lines.some(line => line.includes('m 0 971 l 1920 971 l 1920 973 l 0 973'))).toBe(true);

    // 驗證 Y=90%（白框下緣=1026）、Y=50%（中間線=540）、Y=20%（黃框上緣=108）、Y=10%（白框上緣=54）
    for (const [baselineY, expectedPy] of [[90, 1026], [50, 540], [20, 108], [10, 54]]) {
      const evs = buildMpvPreviewGuideEvents({
        guides: { ...DEFAULT_PREVIEW_GUIDES, subtitleBaseline: true, subtitleBaselineY: baselineY },
        canvasWidth: 1920,
        canvasHeight: 1080,
      });
      expect(evs.some(line => line.includes(`m 0 ${expectedPy - 1} l 1920 ${expectedPy - 1} l 1920 ${expectedPy + 1} l 0 ${expectedPy + 1}`))).toBe(true);
    }
  });

  it('安全框檢視關閉時仍常駐 100% 藍色畫布外框，且不輸出其他參考線；多比例畫布依 PlayResX 貼齊邊界', () => {
    const offLines = buildMpvPreviewGuideEvents({
      guides: {
        ...DEFAULT_PREVIEW_GUIDES,
        frame100: false,
        thirdsGrid: true,
        aspectRatio: '2.39:1',
        subtitleBaseline: true,
      },
      enabled: false,
      safeEnd: '1:00:00.00',
      canvasWidth: 2048,
      canvasHeight: 858,
    });

    // 2048x858 對應 PlayResX = round(1080 * 2048 / 858) = 2578
    expect(offLines).toHaveLength(1);
    expect(offLines[0]).toContain(',subtool_guide,');
    expect(offLines[0]).toContain('\\3c&HFFA300&');
    expect(offLines[0]).toContain('m 2 2 l 2576 2 l 2576 1078 l 2 1078');

    // renderASS 也必須沿用呼叫端傳入的 vww/vwh，讓寬銀幕或直式專案的 PlayResX 與安全框幾何一致
    const wideAss = renderASS([], { fps: 24, vww: assPlayResX(2048, 858), vwh: ASS_PLAY_RES.y });
    expect(wideAss).toContain('PlayResX: 2578');
    expect(wideAss).toContain('PlayResY: 1080');

    const verticalLines = buildMpvPreviewGuideEvents({
      guides: DEFAULT_PREVIEW_GUIDES,
      enabled: false,
      safeEnd: '1:00:00.00',
      canvasWidth: 1080,
      canvasHeight: 1920,
    });
    // 1080x1920 對應 PlayResX = round(1080 * 1080 / 1920) = 608
    expect(verticalLines).toHaveLength(1);
    expect(verticalLines[0]).toContain('m 2 2 l 606 2 l 606 1078 l 2 1078');

    // 全螢幕播放時移除 100% 藍色畫布外框（即使開啟安全框也不畫 FFA300 藍框）
    expect(buildMpvPreviewGuideEvents({
      guides: DEFAULT_PREVIEW_GUIDES,
      enabled: false,
      fullscreen: true,
      safeEnd: '1:00:00.00',
    })).toEqual([]);
    const fsWithSafe = buildMpvPreviewGuideEvents({
      guides: DEFAULT_PREVIEW_GUIDES,
      enabled: true,
      fullscreen: true,
      safeEnd: '1:00:00.00',
    });
    expect(fsWithSafe.some(line => line.includes('\\3c&HFFA300&'))).toBe(false);
    expect(fsWithSafe.length).toBeGreaterThan(0);
  });

  it('摘要文字清楚反映目前啟用的參考線組合', () => {
    expect(describePreviewGuidesSummary(DEFAULT_PREVIEW_GUIDES, false)).toBe('安全框與參考線：關');
    const summary = describePreviewGuidesSummary({
      ...DEFAULT_PREVIEW_GUIDES,
      thirdsGrid: true,
      aspectRatio: '2.39:1',
      subtitleBaseline: true,
      subtitleBaselineY: 80,
    }, true);
    expect(summary).toContain('100%／90%／80%');
    expect(summary).toContain('三分線');
    expect(summary).toContain('遮幅 2.39:1');
    expect(summary).toContain('字幕基準 80%');
  });

  it('electron ipc-guards 安全合併並過濾 previewGuides 與切鏡偏好設定', () => {
    const merged = mergeRendererConfig(
      { safeFrame: false },
      {
        safeFrame: true,
        sceneCutGuides: false,
        sceneCutSnap: true,
        sceneCutSensitivity: 'high',
        sceneCutIoSnapFrames: 3,
        sceneCutQcDangerFrames: 5,
        sceneCutQcOutGapFrames: 2,
        sceneCutQcInGapFrames: 1,
        previewGuides: {
          thirdsGrid: true,
          aspectRatio: '2.39:1',
          subtitleBaselineY: 20.24,
          injectedField: 'blocked',
        },
        arbitraryKey: 'blocked',
      },
    );
    expect(merged.safeFrame).toBe(true);
    expect(merged.sceneCutGuides).toBe(false);
    expect(merged.sceneCutSnap).toBe(true);
    expect(merged.sceneCutSensitivity).toBe('high');
    expect(merged.sceneCutIoSnapFrames).toBe(3);
    expect(merged.sceneCutQcDangerFrames).toBe(5);
    expect(merged.sceneCutQcOutGapFrames).toBe(2);
    expect(merged.sceneCutQcInGapFrames).toBe(1);
    expect(merged.previewGuides).toEqual({
      thirdsGrid: true,
      aspectRatio: '2.39:1',
      subtitleBaselineY: 20.2,
    });
    expect(merged).not.toHaveProperty('arbitraryKey');
  });
});
