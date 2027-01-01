// @vitest-environment jsdom
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { countSubtitleVisibleChars } from '../src/subtitle-audit.js';
import {
  buildTimelineEnergyEnvelope,
  planSpeechEnergyAlignments,
  snapSinglePointToSpeech,
} from '../src/speech-energy-align.js';

const require = createRequire(import.meta.url);
const { mergeRendererConfig } = require('../electron/ipc-guards.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let State, History, Wave, alignCuesToSpeechEnergy, maybeSnapIoToSpeech;

function makeSyntheticPeaks(durationSec, activeIntervals = [], { noise = 0.004, amp = 0.48, resolution = 100 } = {}) {
  const buckets = Math.ceil(durationSec * resolution);
  const peaks = new Float32Array(buckets * 2);
  for (let b = 0; b < buckets; b++) {
    const t = (b + 0.5) / resolution;
    const speaking = activeIntervals.some(([s, e]) => t >= s && t < e);
    const v = speaking ? amp : noise;
    peaks[b * 2] = -v;
    peaks[b * 2 + 1] = v;
  }
  return peaks;
}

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
  ({ State } = await import('../src/state.js'));
  const { on } = await import('../src/events.js');
  const histMod = await import('../src/history.js');
  History = histMod.History;
  on('history:record', histMod.recordHistory);
  ({ Wave } = await import('../src/waveform-decoder.js'));
  ({
    alignCuesToSpeechEnergy,
    maybeSnapIoToSpeech,
  } = await import('../src/subtitle-model.js'));
});

describe('可見字數計算與語音對齊設定白名單', () => {
  it('countSubtitleVisibleChars 剝除 HTML/ASS 標籤、換行與半全形空格，並確認過短／語速檢查僅列於參考區且不自動拉長字幕', () => {
    expect(countSubtitleVisibleChars('<b>你好</b> <i>世界</i>\\N{\\an8}　測試')).toBe(6);
    expect(document.getElementById('cpOverCps')).toBeNull();
    expect(document.getElementById('cpShortDur')?.classList.contains('cp-issue')).toBe(false);
    expect(document.getElementById('cpHighCps')?.classList.contains('cp-issue')).toBe(false);
    expect(document.querySelector('[data-act="fix-short-cues"]')).toBeNull();
  });

  it('mergeRendererConfig 白名單允許語音對齊欄位並攔截越界值', () => {
    const merged = mergeRendererConfig({}, {
      speechIoSnap: true,
      speechSnapRangeFrames: 14,
      speechLeadInFrames: 3,
      speechTailOutFrames: 5,
    });
    expect(merged).toMatchObject({
      speechIoSnap: true,
      speechSnapRangeFrames: 14,
      speechLeadInFrames: 3,
      speechTailOutFrames: 5,
    });

    const rejected = mergeRendererConfig(merged, {
      speechSnapRangeFrames: 2,
      speechLeadInFrames: 99,
    });
    expect(rejected.speechSnapRangeFrames).toBe(14);
    expect(rejected.speechLeadInFrames).toBe(3);
  });
});

describe('speech-energy-align 離線語音能量起訖對齊與即時聽打吸附', () => {
  it('修正聽打晚按起點、早收截斷尾字，並在收緊尾端靜音時保護最低閱讀 CPS 與切鏡邊界', () => {
    // 25 fps（1 格 = 0.04s）
    // 第一句實際人聲：1.00s .. 2.00s
    // 第二句實際人聲：4.00s .. 4.32s（僅 0.32s 短促喊聲，但字幕有 12 個字！）
    const peaks = makeSyntheticPeaks(8.0, [
      [1.00, 2.00],
      [4.00, 4.32],
    ]);

    const env = buildTimelineEnergyEnvelope({
      clips: [{ id: 'c1', path: 'D:/v.mp4', in: 0, out: 8, offset: 0, dur: 8, speed: 1, vtrack: 0, primary: true }],
      videoTracks: [{ visible: true }],
      getPeaksForSource: () => ({ peaks, resolution: 100 }),
      startSec: 0,
      endSec: 8,
    });
    expect(env.hasSignal).toBe(true);

    const testCues = [
      // #1: 使用者聽到才按 I (晚了 5 格在 1.20s)，且話還沒講完就在 1.84s 提早按 O
      // 對齊後：起點應回溯至 1.00s - 2格(0.08s) = 0.92s；終點應延伸至 2.00s + 4格(0.16s) = 2.16s
      { id: 'a1', start: 1.20, end: 1.84, text: '你好嗎朋友', track: 0, timed: true },
      // #2: 使用者在 3.80s 提早按 I，並在 5.20s 才收點；字幕有 12 字，CPS 上限 15 字/秒 -> 至少需 0.80s (20 格)
      // 對齊後：起點貼齊 4.00s - 2格 = 3.92s；雖然聲音在 4.32s 結束 (+4格=4.48s)，但受 20 格閱讀保護應保留至 3.92 + 0.80 = 4.72s！
      { id: 'a2', start: 3.80, end: 5.20, text: '小心前面有非常危險的陷阱', track: 0, timed: true },
    ];
    State.cues = testCues;

    const plan = planSpeechEnergyAlignments({
      cues: testCues,
      envelope: env.envelope,
      envelopeStartSec: env.startSec,
      resolution: env.resolution,
      fps: 25,
      dropFrame: false,
      rules: {
        speechSnapRangeFrames: 12,
        speechLeadInFrames: 2,
        speechTailOutFrames: 4,
      },
      minReadableFrames: 15,
      maxCps: 15,
    });

    expect(plan.updates).toHaveLength(2);
    expect(plan.updates[0].start).toBeCloseTo(0.92, 2);
    expect(plan.updates[0].end).toBeCloseTo(2.16, 2);
    expect(plan.updates[1].start).toBeCloseTo(3.92, 2);
    expect(plan.updates[1].end).toBeCloseTo(4.72, 2);
  });

  it('alignCuesToSpeechEnergy 與 maybeSnapIoToSpeech 整合 Wave 波形及單步 Undo 復原', () => {
    State.fps = 25;
    State.dropFrame = false;
    State.listTrack = 0;
    State.tracks = [{ name: '軌道 1', visible: true, locked: false }];
    State.speechIoSnap = true;
    State.speechSnapRangeFrames = 12;
    State.speechLeadInFrames = 2;
    State.speechTailOutFrames = 4;
    State.sceneCuts = [];

    const peaks = makeSyntheticPeaks(6.0, [[2.00, 3.20]]);
    Wave.peaks = peaks;
    State.clips = [{
      id: 'clip-main',
      path: 'D:/main.mp4',
      name: 'main.mp4',
      in: 0,
      out: 6,
      offset: 0,
      dur: 6,
      speed: 1,
      vtrack: 0,
      primary: true,
      audioSourceId: 'video',
      peaks,
    }];
    State.videoTracks = [{ name: '視訊軌 1', visible: true, locked: false }];
    State.cues = [{ id: 'u1', start: 2.24, end: 3.04, text: '測試對白', track: 0, timed: true }];
    History.reset();

    // 測試即時聽打反應延遲補償：在 2.24s（慢了 6 格）按 I，自動回溯到 1.92s（起音前 2 格）
    const inSnap = maybeSnapIoToSpeech('in', 2.24, 25);
    expect(inSnap.snappedToSpeech).toBe(true);
    expect(inSnap.time).toBeCloseTo(1.92, 2);

    // 測試批次語音對齊與 Undo
    const aligned = alignCuesToSpeechEnergy({ scope: 'track' });
    expect(aligned).toBe(1);
    expect(State.cues[0].start).toBeCloseTo(1.92, 2);
    expect(State.cues[0].end).toBeCloseTo(3.36, 2);

    History.undo();
    expect(State.cues[0].start).toBeCloseTo(2.24, 2);
    expect(State.cues[0].end).toBeCloseTo(3.04, 2);
  });
});
