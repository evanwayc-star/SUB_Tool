import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { createScreenTextSettings, validateScreenTextOptions } = require('../electron/screen-text-settings');
const { computeFpsAlignedSampleTiers, resolveExactSampleFps } = require('../shared/screen-text-options.cjs');
const { buildWindows, createStreamingRunAggregator } = require('../electron/local-screen-text-engine');
const { stitchLocalCaptionTimeline } = require('../electron/vision-opencv-ops');
const directories = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(env = {}) {
  const configDir = mkdtempSync(path.join(tmpdir(), 'subtool-vision-settings-'));
  directories.push(configDir);
  // A reversible test cipher proves that no plaintext travels through the
  // persistence/renderer boundary; Electron owns real OS encryption.
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: key => Buffer.from([...key].reverse().join('')),
    decryptString: bytes => [...bytes.toString()].reverse().join(''),
  };
  return { configDir, safeStorage, store: createScreenTextSettings({ configDir, safeStorage, env }) };
}

describe('畫面辨識私有設定', () => {
  it('新設定與直接工作預設使用本機 PP-OCRv5 + OpenCV、最高解析度與取樣率，遷移記號不離開設定檔', () => {
    const { store } = fixture();
    const expected = { provider:'local', model:'ppocr-v5-gpu', sourceLang:'auto', sampleFps:10,
      frameWidth:1920, smartAccuracy:true };
    expect(store.get()).toEqual({ ...expected, hasApiKey:{ openai:false, gemini:false } });
    expect(validateScreenTextOptions({ qualityDefaultsVersion:999 })).toEqual(expected);
    expect(validateScreenTextOptions({ provider:'local', model:'tesseract' }).model).toBe('ppocr-v5-gpu');
    expect(validateScreenTextOptions({ provider:'local', model:'auto' }).model).toBe('ppocr-v5-gpu');
    expect(validateScreenTextOptions({ provider:'openai' }).model).toBe('gpt-5.4');
    expect(validateScreenTextOptions({ provider:'gemini' }).model).toBe('gemini-3.8-flash');
  });

  it.each([
    ['openai', 'gpt-5.4-mini', 'gpt-5.4'],
    ['gemini', 'gemini-2.5-flash', 'gemini-3.8-flash'],
    ['openai', 'my-private-vision-model', 'my-private-vision-model'],
  ])('一次遷移 %s 舊設定，保留語言與加密金鑰，之後允許手動降檔', (provider, model, expectedModel) => {
    const { store, configDir, safeStorage } = fixture();
    const file = path.join(configDir, 'screen-text-settings.json');
    const encryptedKeys = { openai:safeStorage.encryptString('old-private-key').toString('base64'),
      gemini:safeStorage.encryptString('old-gemini-key').toString('base64') };
    writeFileSync(file, JSON.stringify({ provider, model, sourceLang:'ko', sampleFps:0.5,
      frameWidth:960, smartAccuracy:false, encryptedKeys }));
    expect(store.get()).toEqual({ provider, model:expectedModel, sourceLang:'ko', sampleFps:10,
      frameWidth:1920, smartAccuracy:true, hasApiKey:{ openai:true, gemini:true } });
    const migrated = JSON.parse(readFileSync(file, 'utf8'));
    expect(migrated.encryptedKeys).toEqual(encryptedKeys);
    expect(migrated.qualityDefaultsVersion).toBe(2);
    expect(store.apiKey('openai')).toBe('old-private-key');
    const saved = store.save({ provider, model, sourceLang:'ja', sampleFps:2, frameWidth:1280, smartAccuracy:false });
    const reopened = createScreenTextSettings({ configDir, safeStorage, env:{} });
    expect(reopened.get()).toEqual(saved);
    expect(reopened.get()).toMatchObject({ model, sourceLang:'ja', sampleFps:2, frameWidth:1280, smartAccuracy:false });
    expect(JSON.parse(readFileSync(file, 'utf8')).encryptedKeys).toEqual(encryptedKeys);
  });

  it.each([['gemini-2.5-flash', 'gemini-3.5-flash-lite'], ['gemini-2.5-pro', 'gemini-3.8-flash'],
    ['my-model', 'my-model']])('已套用品質新版的 %s 保留使用者的取樣、解析度與複檢選擇', (oldModel, model) => {
    const { store, configDir } = fixture();
    writeFileSync(path.join(configDir, 'screen-text-settings.json'), JSON.stringify({
      qualityDefaultsVersion:1, provider:'gemini', model:oldModel, sampleFps:2, frameWidth:960, smartAccuracy:false
    }));
    expect(store.get()).toMatchObject({ model, sampleFps:2, frameWidth:960, smartAccuracy:false });
  });

  it('舊版本只讀新設定，不會回寫品質或刪除新欄位', () => {
    const { store, configDir } = fixture();
    const file=path.join(configDir, 'screen-text-settings.json');
    const saved=JSON.stringify({qualityDefaultsVersion:3, sampleFps:2, frameWidth:960, futureOption:true});
    writeFileSync(file,saved);
    expect(store.get()).toMatchObject({sampleFps:2, frameWidth:960});
    expect(readFileSync(file,'utf8')).toBe(saved);
  });

  it('雙供應商金鑰加密持久化，只回傳就緒狀態，非機密設定可讀回', () => {
    const { store, configDir } = fixture();
    expect(store.get().hasApiKey).toEqual({ openai: false, gemini: false });
    const first = store.save({ provider: 'openai', apiKey: 'openai-private-key', sourceLang: 'ko' });
    expect(first.hasApiKey).toEqual({ openai: true, gemini: false });
    store.save({ provider: 'gemini', apiKey: 'gemini-private-key' });
    const last = store.save({ provider: 'openai', sourceLang: 'ja', apiKey: '' });
    expect(last.sourceLang).toBe('ja');
    expect(last.hasApiKey).toEqual({ openai: true, gemini: true });
    expect(store.apiKey('openai')).toBe('openai-private-key');
    expect(store.apiKey('gemini')).toBe('gemini-private-key');
    const text = readFileSync(path.join(configDir, 'screen-text-settings.json'), 'utf8');
    expect(text).not.toContain('openai-private-key');
    expect(text).not.toContain('gemini-private-key');
    expect(JSON.stringify(last)).not.toMatch(/private-key|encryptedKeys|apiKey"/);
  });

  it('環境變數只作fallback，加密金鑰優先，絕不把環境變數寫入設定', () => {
    const { store, configDir } = fixture({ OPENAI_API_KEY: 'env-secret', GEMINI_API_KEY: 'env-gemini' });
    expect(store.get().hasApiKey).toEqual({ openai: true, gemini: true });
    expect(store.apiKey('openai')).toBe('env-secret');
    store.save({ provider: 'openai', apiKey: 'saved-secret' });
    expect(store.apiKey('openai')).toBe('saved-secret');
    expect(readFileSync(path.join(configDir, 'screen-text-settings.json'), 'utf8')).not.toContain('env-secret');
  });

  it('系統加密不可用或只有明文backend時拒絕儲存金鑰', () => {
    const { store, safeStorage } = fixture();
    safeStorage.isEncryptionAvailable = () => false;
    expect(() => store.save({ provider: 'openai', apiKey: 'secret' })).toThrow('安全儲存');
    safeStorage.isEncryptionAvailable = () => true;
    safeStorage.getSelectedStorageBackend = () => 'basic_text';
    expect(() => store.save({ provider: 'openai', apiKey: 'secret' })).toThrow('安全儲存');
  });

  it('未知欄位不落盤，非法設定不破壞已存金鑰', () => {
    const { store, configDir } = fixture();
    store.save({ provider: 'openai', apiKey: 'original-secret', outputDir: 'foreign', ffmpeg: 'foreign' });
    expect(() => store.save({ provider: 'openai', sourceLang: 'unknown', apiKey: 'replacement' })).toThrow();
    expect(store.apiKey('openai')).toBe('original-secret');
    expect(readFileSync(path.join(configDir, 'screen-text-settings.json'), 'utf8')).not.toContain('foreign');
  });

  it('依 FPS 自動計算 MAX／MID／MIN 檔位與 NTSC 有理數，支援高達 120 FPS 且低記憶體串流精確對格', () => {
    expect(computeFpsAlignedSampleTiers(24)).toMatchObject({
      nominalFps: 24,
      max: { value: 24, label: 'MAX 24' },
      mid: { value: 12, label: 'MID 12' },
      min: { value: 2, label: 'MIN 2' },
    });
    expect(computeFpsAlignedSampleTiers(29.97)).toMatchObject({
      nominalFps: 29.97,
      max: { value: 29.97, label: 'MAX 29.97' },
      mid: { value: 14.985, label: 'MID 14.99' },
      min: { value: 2, label: 'MIN 2' },
    });
    expect(computeFpsAlignedSampleTiers(23.976)).toMatchObject({
      nominalFps: 23.976,
      max: { value: 23.976, label: 'MAX 23.98' },
      mid: { value: 11.988, label: 'MID 11.99' },
      min: { value: 2, label: 'MIN 2' },
    });

    expect(resolveExactSampleFps(29.97)).toMatchObject({ ratio: '30000/1001' });
    expect(resolveExactSampleFps(14.985)).toMatchObject({ ratio: '15000/1001' });
    expect(resolveExactSampleFps(23.976)).toMatchObject({ ratio: '24000/1001' });
    expect(resolveExactSampleFps(11.988)).toMatchObject({ ratio: '12000/1001' });
    expect(resolveExactSampleFps(24)).toEqual({ rate: 24, ratio: '24' });

    expect(validateScreenTextOptions({ provider: 'local', model: 'ppocr-v5-gpu', sampleFps: 24 }).sampleFps).toBe(24);
    expect(validateScreenTextOptions({ provider: 'local', model: 'ppocr-v5-gpu', sampleFps: 60 }).sampleFps).toBe(60);
    expect(() => validateScreenTextOptions({ sampleFps: 121 })).toThrow('120');

    // 29.97 FPS 視窗切分必須對齊整數格步進（240 格 = 8.008 秒），不切在半格上
    const ntscRate = resolveExactSampleFps(29.97).rate;
    const wins = buildWindows(0, 20, ntscRate);
    expect(wins[0].end).toBeCloseTo(240 / ntscRate, 9);
    expect(wins[1].start).toBe(wins[0].end);

    // 串流聚合器：無文字格不保留 RGB buffer，有文字區段僅保留首／內部中段／尾三張代表格
    const w = 64, h = 36;
    const blank = new Uint8Array(w * h * 3);
    const makeTextFrame = marker => {
      const buf = new Uint8Array(w * h * 3);
      buf[0] = marker;
      for (let y = 24; y < 32; y++) {
        for (let x = 8; x < 56; x++) {
          const on = (x % 3) === 0;
          const off = (y * w + x) * 3;
          buf[off] = buf[off + 1] = buf[off + 2] = on ? 245 : 15;
        }
      }
      return buf;
    };
    const agg = createStreamingRunAggregator(w, h, null);
    for (let i = 0; i < 10; i++) agg.pushFrame(blank);
    for (let i = 0; i < 24; i++) agg.pushFrame(makeTextFrame(i + 1));
    for (let i = 0; i < 6; i++) agg.pushFrame(blank);
    const { runs, frameCount } = agg.finish();
    expect(frameCount).toBe(40);
    expect(runs).toHaveLength(3);
    expect(runs[0].firstRgb).toBeNull();
    expect(runs[2].firstRgb).toBeNull();
    expect(runs[1]).toMatchObject({ startIdx: 10, endIdx: 33 });
    expect(runs[1].firstRgb[0]).toBe(1);
    expect(runs[1].lastRgb[0]).toBe(24);
    expect(runs[1].midRgb[0]).toBeGreaterThan(1);
    expect(runs[1].midRgb[0]).toBeLessThan(24);

    // 60 FPS 逐格縫合精準保留 1/60 秒格界，不被舊 0.02s 下限截斷
    const step60 = 1 / 60;
    const frames60 = [];
    for (let fi = 12; fi < 42; fi++) {
      frames60.push({
        time: fi * step60,
        step: step60,
        events: [{ slot: 'bottom', kind: 'dialogue', text: '精準對格字幕', confidence: 0.96 }],
      });
    }
    const stitched = stitchLocalCaptionTimeline(frames60, { start: 0, end: 2 });
    expect(stitched).toHaveLength(1);
    expect(stitched[0].start).toBeCloseTo(12 / 60, 9);
    expect(stitched[0].end).toBeCloseTo(42 / 60, 9);
  });
});
