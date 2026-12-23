import { describe, expect, it } from 'vitest';
import { normalizeWaveGain, WAVE_GAIN_PRESETS } from '../src/state.js';
import { paintClipWave, resolveWaveformDisplayGain } from '../src/timeline-renderer.js';

function createRecordingCtx() {
  const strokes = [];
  let lastMove = null;
  return {
    strokes,
    save() {},
    restore() {},
    scale() {},
    beginPath() {},
    stroke() {},
    moveTo(x, y) { lastMove = { x, y }; },
    lineTo(x, y) { strokes.push({ x, y1: lastMove.y, y2: y }); },
  };
}

describe('低音量音波顯示放大（純視覺增益）', () => {
  it('normalizeWaveGain 支援固定倍率與 auto，並安全裁切異常值', () => {
    expect(WAVE_GAIN_PRESETS).toEqual([1, 2, 4, 8, 16, 32, 'auto']);
    expect(normalizeWaveGain('auto')).toBe('auto');
    expect(normalizeWaveGain(1)).toBe(1);
    expect(normalizeWaveGain('8')).toBe(8);
    expect(normalizeWaveGain(999)).toBe(32);
    expect(normalizeWaveGain(-5)).toBe(1);
    expect(normalizeWaveGain('invalid')).toBe(1);
  });

  it('auto 模式自動放大極小聲素材、不縮小正常音量素材、也不放大純靜音', () => {
    const quiet = new Float32Array([-0.02, 0.02, -0.01, 0.015]);
    const tiny = new Float32Array([-0.002, 0.002]);
    const normal = new Float32Array([-0.85, 0.85]);
    const silent = new Float32Array([0, 0, 0, 0]);

    expect(resolveWaveformDisplayGain(quiet, 'auto')).toBeCloseTo(20, 4);
    expect(resolveWaveformDisplayGain(tiny, 'auto')).toBe(32);
    expect(resolveWaveformDisplayGain(normal, 'auto')).toBe(1);
    expect(resolveWaveformDisplayGain(silent, 'auto')).toBe(1);
    expect(resolveWaveformDisplayGain(quiet, 16)).toBe(16);
  });

  it('paintClipWave 套用視覺增益後將微小波形按倍率放大繪製，且不改動原始 peaks', () => {
    const pk = new Float32Array([-0.02, 0.02, -0.02, 0.02]);
    const snapshot = Array.from(pk);
    const timeToXMap = new Float64Array([0, 0.5, 1]);

    const ctx1x = createRecordingCtx();
    paintClipWave(ctx1x, { Hpx: 40, cvw: 2, res: 2, n: 2, pk, dpr: 1, timeToXMap, hasLimiter: false, gain: 1 });
    const h1x = ctx1x.strokes[0].y2 - ctx1x.strokes[0].y1;

    const ctx16x = createRecordingCtx();
    paintClipWave(ctx16x, { Hpx: 40, cvw: 2, res: 2, n: 2, pk, dpr: 1, timeToXMap, hasLimiter: false, gain: 16 });
    const h16x = ctx16x.strokes[0].y2 - ctx16x.strokes[0].y1;

    expect(h16x).toBeCloseTo(h1x * 16, 4);
    expect(Array.from(pk)).toEqual(snapshot);
  });
});
