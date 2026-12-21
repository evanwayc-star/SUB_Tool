import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { detectActiveSpeechIslands, remapAndFilterIslandSegments } from '../src/speech-vad.js';
import { resolveBuiltinExecutionPlan } from '../src/speech-recognition-worker-runtime.js';

const require = createRequire(import.meta.url);
const {
  computeSubtitleFrameSignature,
  isSubtitleSignatureUnchanged,
  temporalMedianRgb24,
  enhanceSubtitleRgbaRect,
  padRgbaForSubtitleDetector,
  subtitleDetectorBoxes,
  mergeCloseHorizontalSubtitleBoxes,
  classifyBoxSlotAndKind,
  captionSimilarity,
  groupFrameLinesBySlot,
  stitchLocalCaptionTimeline,
} = require('../electron/vision-opencv-ops.js');
const { createScreenTextSettings, validateScreenTextOptions } = require('../electron/screen-text-settings.js');

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('OpenCV 字幕視覺算子與時序縫合引擎', () => {
  it('能區分純背景畫格、靜態重複字幕格與新字幕切換格', () => {
    const w = 320, h = 180;
    const blank = new Uint8Array(w * h * 3).fill(24);
    const sigBlank = computeSubtitleFrameSignature(blank, w, h);
    expect(sigBlank.hasTextCandidate).toBe(false);

    // 在底部繪製高對比黑白交替字幕筆畫條紋
    const frameA = Uint8Array.from(blank);
    for (let y = 140; y < 162; y++) {
      for (let x = 70; x < 250; x++) {
        const white = (x % 6) < 3;
        const p = (y * w + x) * 3;
        frameA[p] = frameA[p + 1] = frameA[p + 2] = white ? 245 : 10;
      }
    }
    const sigA1 = computeSubtitleFrameSignature(frameA, w, h);
    const sigA2 = computeSubtitleFrameSignature(Uint8Array.from(frameA), w, h);
    expect(sigA1.hasTextCandidate).toBe(true);
    expect(isSubtitleSignatureUnchanged(sigA1, sigA2)).toBe(true);
    expect(isSubtitleSignatureUnchanged(sigBlank, sigA1)).toBe(false);

    // 改變字幕長度與位置（切換下一句台詞）應立即觸發重新辨識
    const frameB = Uint8Array.from(blank);
    for (let y = 140; y < 162; y++) {
      for (let x = 130; x < 190; x++) {
        const white = (x % 4) < 2;
        const p = (y * w + x) * 3;
        frameB[p] = frameB[p + 1] = frameB[p + 2] = white ? 250 : 5;
      }
    }
    const sigB = computeSubtitleFrameSignature(frameB, w, h);
    expect(isSubtitleSignatureUnchanged(sigA1, sigB)).toBe(false);
  });

  it('多格時序中位數可消除單格背景閃爍雜訊並完整保留靜態白字', () => {
    const a = new Uint8Array([250, 250, 250, 200, 10, 10]); // 第2像素受閃光干擾
    const b = new Uint8Array([250, 250, 250, 20, 10, 10]);
    const c = new Uint8Array([248, 250, 250, 22, 12, 10]);
    const clean = temporalMedianRgb24(a, b, c);
    expect([...clean]).toEqual([250, 250, 250, 22, 10, 10]);
  });

  it('CLAHE 與描邊筆畫分離算子可輸出有效 RGBA 增強區塊', () => {
    const w = 64, h = 24;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        const isCore = x >= 20 && x <= 44 && y >= 8 && y <= 15;
        const isOutline = !isCore && x >= 18 && x <= 46 && y >= 6 && y <= 17;
        const v = isCore ? 245 : isOutline ? 15 : 130;
        rgba[p] = rgba[p + 1] = rgba[p + 2] = v;
        rgba[p + 3] = 255;
      }
    }
    const clahe = enhanceSubtitleRgbaRect({ data: rgba, width: w, height: h }, { x: 0, y: 0, w, h }, 'clahe');
    const stroke = enhanceSubtitleRgbaRect({ data: rgba, width: w, height: h }, { x: 0, y: 0, w, h }, 'stroke');
    expect(clahe.width).toBe(w);
    expect(stroke.data.length).toBe(w * h * 4);
    // 亮芯區在 stroke 模式下應轉為深色墨跡 (< 95)，而中灰背景轉為白底 (250)
    const coreInk = stroke.data[(12 * w + 32) * 4];
    const bgInk = stroke.data[(2 * w + 2) * 4];
    expect(coreInk).toBeLessThan(95);
    expect(bgInk).toBe(250);
  });

  it('正確分類 5 槽位與對白／字卡，並支援打字機合併與長時間台標過濾', () => {
    expect(classifyBoxSlotAndKind({ x: 400, y: 920, w: 1120, h: 64 }, 1920, 1080, 'faithful'))
      .toEqual({ slot: 'bottom', kind: 'dialogue' });
    expect(classifyBoxSlotAndKind({ x: 80, y: 60, w: 320, h: 70 }, 1920, 1080, 'variety'))
      .toEqual({ slot: 'top_left', kind: 'card' });
    expect(classifyBoxSlotAndKind({ x: 520, y: 460, w: 880, h: 120 }, 1920, 1080, 'variety'))
      .toEqual({ slot: 'center', kind: 'card' });

    const frames = [];
    for (let i = 0; i < 12; i++) {
      const events = [{ slot: 'top_right', kind: 'card', text: 'TVBS', confidence: 0.96 }];
      if (i >= 2 && i <= 5) {
        events.push({ slot: 'bottom', kind: 'dialogue', text: '今天天氣真好', confidence: 0.94 });
      }
      if (i === 4) {
        events.push({ slot: 'center', kind: 'card', text: '任務開始', confidence: 0.91 });
      }
      if (i === 5) {
        events.push({ slot: 'center', kind: 'card', text: '任務開始！出發', confidence: 0.95 });
      }
      frames.push({ time: i, step: 1, events });
    }

    const cues = stitchLocalCaptionTimeline(frames, { start: 0, end: 12, contentMode: 'variety' });
    // 長達 12 秒固定的右上角短台標 TVBS 應自動被過濾，保留底部對白與中央漸進合併字卡
    expect(cues).toEqual([
      { start: 2, end: 6, text: '今天天氣真好', kind: 'dialogue', slot: 'bottom' },
      { start: 4, end: 6, text: '任務開始！出發', kind: 'card', slot: 'center' },
    ]);

    // 高格率（30 FPS）下孤立標點雜訊與 < 0.18s 淡入殘影應自動剔除，並將同句前後段平滑縫合
    const step30 = 1 / 30;
    const noisy30 = [];
    for (let i = 0; i < 30; i++) {
      const ev = [];
      if (i >= 1 && i <= 3) ev.push({ slot: 'center', kind: 'card', text: '【', confidence: 0.82 });
      if (i >= 4 && i <= 6) ev.push({ slot: 'center', kind: 'card', text: '事来弟登慧', confidence: 0.74 }); // 0.10s 淡入殘影
      if (i >= 7 && i <= 24) ev.push({ slot: 'center', kind: 'card', text: '福來弟登場', confidence: 0.96 });
      noisy30.push({ time: i * step30, step: step30, events: ev });
    }
    expect(stitchLocalCaptionTimeline(noisy30, { start: 0, end: 1, contentMode: 'faithful' })).toEqual([
      { start: 7 * step30, end: 25 * step30, text: '福來弟登場', kind: 'card', slot: 'center' },
    ]);
  });

  it('區域框選薄長條（1163×112）支援頂底邊緣延拓偵測、上下部首安全反收縮、同行空白連接與多格多數決穩定化', () => {
    // 1. 驗證薄長條頂底 C0 邊緣延拓與座標扣回夾限
    const w = 1163, h = 112;
    const rgba = new Uint8Array(w * h * 4);
    for (let x = 0; x < w; x++) {
      rgba[x * 4] = 33; // top row R=33
      rgba[((h - 1) * w + x) * 4] = 177; // bottom row R=177
    }
    const { image: padded, padTop } = padRgbaForSubtitleDetector({ data: rgba, width: w, height: h }, 256);
    expect(padded.height).toBe(256);
    expect(padTop).toBe(72);
    expect(padded.data[0]).toBe(33);
    expect(padded.data[((255) * w) * 4]).toBe(177);

    // 模擬 DBNet 輸出（960×224）：1 條真實字幕核心 + 1 塊純延拓區假雜訊
    const detW = 960, detH = 224;
    const prob = new Float32Array(detW * detH);
    // 真實字幕核心位於原圖 y=40..56 (padded y=112..128 -> det y=98..112), x=300..660
    for (let dy = 98; dy < 112; dy++) {
      for (let dx = 250; dx < 550; dx++) {
        prob[dy * detW + dx] = 0.55;
      }
    }
    // 延拓區頂部假斑塊 (det y=4..10 -> padded y=4..11 < padTop=72)，扣回後應自動被夾限淘汰
    for (let dy = 4; dy < 10; dy++) {
      for (let dx = 100; dx < 140; dx++) {
        prob[dy * detW + dx] = 0.7;
      }
    }
    const boxes = mergeCloseHorizontalSubtitleBoxes(
      subtitleDetectorBoxes({ dims: [1, 1, detH, detW], data: prob }, padded, { padTop, origHeight: h }),
    );
    expect(boxes).toHaveLength(1);
    expect(boxes[0].y).toBeGreaterThanOrEqual(0);
    expect(boxes[0].y).toBeLessThan(35); // 往上充分擴展保護「艹／宀」頂部筆畫
    expect(boxes[0].y + boxes[0].h).toBeGreaterThan(64); // 往下充分擴展保護「辶」底部筆畫
    expect(boxes[0].y + boxes[0].h).toBeLessThanOrEqual(h);

    // 2. 同行左右兩子句即使右側 top y 略高 2px，仍應嚴格由左至右以單一空白連接，不顛倒順序、不誤插換行；
    //    同時畫面右下角邊緣場景字樣 (cx >= 0.85) 不應混入 bottom 對白槽位
    const grouped = groupFrameLinesBySlot([
      { text: '解除詛咒吧', confidence: 0.98, rect: { x: 640, y: 580, w: 220, h: 46 } },
      { text: '把她抓起來', confidence: 0.99, rect: { x: 380, y: 583, w: 220, h: 46 } },
      { text: 'SIGN', confidence: 0.91, rect: { x: 1080, y: 584, w: 120, h: 40 } },
    ], 1280, 720, 'faithful');
    expect(grouped).toEqual([
      { slot: 'bottom', kind: 'dialogue', text: '把她抓起來 解除詛咒吧', confidence: 0.985 },
      { slot: 'floating', kind: 'card', text: 'SIGN', confidence: 0.91 },
    ]);

    // 3. 刪節號異體（... vs … vs ..）相似度為 1.0 不斷句，且多數決壓過單格背景幻覺多字與單格字卡誤判
    expect(captionSimilarity('大家都知道公主...長得不像巫婆', '大家都知道公主…長得不像巫婆')).toBe(1);
    expect(captionSimilarity('我不需要...任何人幫忙', '我不需要..任何人幫忙')).toBe(1);

    const step = 1 / 30;
    const timeline = [];
    for (let i = 0; i < 45; i++) {
      const isNoisyFrame = i === 12 || i === 13;
      timeline.push({
        time: i * step,
        step,
        events: [{
          slot: 'bottom',
          kind: i === 20 ? 'card' : 'dialogue',
          text: isNoisyFrame ? '把魔杖放在我看得到的地方一' : (i < 15 ? '把魔杖放在...我看得到的地方' : '把魔杖放在…我看得到的地方'),
          confidence: isNoisyFrame ? 0.96 : 0.95,
        }],
      });
    }
    const stitched = stitchLocalCaptionTimeline(timeline, { start: 0, end: 2, contentMode: 'faithful' });
    expect(stitched).toEqual([
      {
        start: 0,
        end: 45 * step,
        text: '把魔杖放在…我看得到的地方',
        kind: 'dialogue',
        slot: 'bottom',
      },
    ]);
  });
});

describe('本機離線設定、金鑰記憶與語音 WebGPU fp16 + VAD', () => {
  it('支援儲存與切換 provider=local 免金鑰模式，且雲端金鑰一次加密儲存後可跨重開沿用', () => {
    const configDir = mkdtempSync(path.join(tmpdir(), 'subtool-local-ocr-cfg-'));
    tempDirs.push(configDir);
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: s => Buffer.from(s, 'utf8'),
      decryptString: b => b.toString('utf8'),
    };
    const store1 = createScreenTextSettings({ configDir, safeStorage, env: {} });
    // 首次開啟：雲端金鑰預設均為 false（需使用者自行輸入）
    expect(store1.get().hasApiKey).toEqual({ openai: false, gemini: false });

    // 切換並儲存純本機模式（無須 API 金鑰）
    const localSaved = store1.save({ provider: 'local', model: 'ppocr-v5-gpu', sourceLang: 'zh' });
    expect(localSaved.provider).toBe('local');
    expect(localSaved.model).toBe('ppocr-v5-gpu');
    expect(store1.apiKey('local')).toBe('');
    expect(validateScreenTextOptions({ provider: 'local' }).model).toBe('ppocr-v5-gpu');

    // 輸入一次 OpenAI 金鑰儲存後，模擬關閉軟體重新啟動，金鑰自動就緒不必重輸
    store1.save({ provider: 'openai', model: 'gpt-5.4', apiKey: 'sk-user-entered-once' });
    const storeAfterRestart = createScreenTextSettings({ configDir, safeStorage, env: {} });
    expect(storeAfterRestart.get().hasApiKey).toEqual({ openai: true, gemini: false });
    expect(storeAfterRestart.apiKey('openai')).toBe('sk-user-entered-once');
  });

  it('WebGPU 支援 shader-f16 時自動啟用 fp16 Tensor 加速，不支援時維持相容精度', () => {
    expect(resolveBuiltinExecutionPlan({
      hasWebGpu: true,
      hasShaderF16: true,
      webgpuDtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
      wasmDtype: 'q8',
    })).toEqual({
      device: 'webgpu',
      dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' },
    });
    expect(resolveBuiltinExecutionPlan({
      hasWebGpu: true,
      hasShaderF16: true,
      webgpuDtype: 'fp32',
      wasmDtype: 'q8',
    })).toEqual({ device: 'webgpu', dtype: 'fp16' });
  });

  it('VAD 能切出長音訊中的活躍語音島、跳過長段靜音並過濾靜音水印幻覺', () => {
    const sr = 16000;
    // 20 秒音訊：2~5 秒與 13~16 秒有人聲（800Hz 語音頻帶正弦波），中間 8 秒純靜音
    const pcm = new Float32Array(20 * sr);
    for (const [s, e] of [[2, 5], [13, 16]]) {
      for (let i = s * sr; i < e * sr; i++) {
        pcm[i] = 0.25 * Math.sin((2 * Math.PI * 800 * i) / sr);
      }
    }
    const islands = detectActiveSpeechIslands(pcm, sr);
    expect(islands.length).toBe(2);
    expect(islands[0].startSample / sr).toBeLessThanOrEqual(2.05);
    expect(islands[0].endSample / sr).toBeGreaterThanOrEqual(4.95);
    expect(islands[1].startSample / sr).toBeLessThanOrEqual(13.05);
    expect(islands[1].endSample / sr).toBeGreaterThanOrEqual(15.95);

    // 低能量靜音幻覺應被攔截，真實有聲台詞與逐詞時間則精準加上島偏移
    const silentSlice = new Float32Array(2 * sr);
    expect(remapAndFilterIslandSegments([
      { start: 0.2, end: 1.5, text: '字幕由 Amara.org 社群提供' },
    ], 10, silentSlice, sr)).toEqual([]);

    const loudSlice = pcm.subarray(13 * sr, 16 * sr);
    expect(remapAndFilterIslandSegments([
      { start: 0.5, end: 1.5, text: '謝謝大家收看', words: [{ start: 0.5, end: 1.5, text: '謝謝大家收看' }] },
    ], 13, loudSlice, sr)).toEqual([
      { start: 13.5, end: 14.5, text: '謝謝大家收看', words: [{ start: 13.5, end: 14.5, text: '謝謝大家收看' }] },
    ]);
  });
});
