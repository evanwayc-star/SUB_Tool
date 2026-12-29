import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createFrameTextRuntime } = require('../electron/frame-text-runtime');
const english = fs.readFileSync(new URL('./fixtures/frame-text-english.png', import.meta.url)).toString('base64');
const owner = () => Object.assign(new EventEmitter(), { isDestroyed: () => false });
const request = (pngBase64 = english) => ({ requestId: 'frame-test', pngBase64 });
const paddleDir = path.resolve('electron/frame-ocr/paddle');
const hasPaddle = ['detector.onnx', 'recognizer.onnx', 'characters.json', 'english.onnx', 'english-characters.json']
  .every(name => fs.existsSync(path.join(paddleDir, name)));
let runtime;
afterEach(async () => {
  await runtime?.close();
  runtime = null;
});

it('拒絕無效、超出解碼上限的 PNG、無效工作編號與已移除的舊模型名稱', async () => {
  runtime = createFrameTextRuntime();
  const tooLarge = Buffer.from(english, 'base64');
  tooLarge.writeUInt32BE(65000, 16);
  await expect(runtime.recognize(owner(), request('file:///a.png'))).rejects.toThrow(/PNG/);
  await expect(runtime.recognize(owner(), request(tooLarge.toString('base64')))).rejects.toThrow(/尺寸|過大/);
  await expect(runtime.recognize(owner(), { pngBase64: english })).rejects.toThrow(/編號/);
  await expect(runtime.recognize(owner(), { ...request(), languages: ['eng', 'unavailable'] })).rejects.toThrow(/語言/);
  await expect(runtime.recognize(owner(), { ...request(), languages: 'eng' })).rejects.toThrow(/語言/);
  await expect(runtime.recognize(owner(), { ...request(), provider: 'local', model: 'tesseract' })).rejects.toThrow(/本機/);
  await expect(runtime.recognize(owner(), { ...request(), provider: 'local', model: 'auto' })).rejects.toThrow(/本機/);
});

it.skipIf(!hasPaddle)('預設以 PP-OCRv5 + OpenCV 離線讀回英文字，取消只會停止同一視窗的對應工作，再次執行能完成', async () => {
  runtime = createFrameTextRuntime();
  const sender = owner();
  const cancelled = expect(runtime.recognize(sender, request())).rejects.toThrow(/取消/);
  await new Promise(resolve => setImmediate(resolve));
  expect(await runtime.cancel(owner(), 'frame-test')).toBe(false);
  expect(await runtime.cancel(sender, 'unrelated')).toBe(false);
  expect(await runtime.cancel(sender, 'frame-test')).toBe(true);
  await cancelled;
  for (const languages of [[], ['eng'], []]) {
    expect(await runtime.recognize(sender, { ...request(), languages })).toEqual({ text: 'Subtitle test 2026' });
  }
}, 30000);

it.skipIf(!hasPaddle)('同一個 PP-OCRv5 + OpenCV 執行緒切換單語與複選，只用勾選的模型讀取中英兩行', async () => {
  runtime = createFrameTextRuntime();
  const sender = owner();
  const bilingual = fs.readFileSync(new URL('./fixtures/frame-text-bilingual.png', import.meta.url)).toString('base64');
  for (const languages of [['eng'], ['chi_tra', 'eng'], ['eng'], ['chi_tra', 'eng']]) {
    const { text } = await runtime.recognize(sender, { ...request(bilingual), languages });
    const rows = text.split(/\n+/);
    expect(rows.at(-1)).toBe('STATION 12');
    if (languages.includes('chi_tra')) expect(rows[0]).toBe('車站入口');
    else expect(text).not.toMatch(/\p{Script=Han}/u);
  }
}, 30000);

it.skipIf(!hasPaddle || !fs.existsSync(path.join(paddleDir, 'korean.onnx')))
('自動與指定韓文模式下以 PP-OCRv5 + OpenCV 辨識短韓文', async () => {
  runtime = createFrameTextRuntime();
  const sender = owner();
  const png = fs.readFileSync(new URL('./fixtures/frame-text-korean-short.png', import.meta.url)).toString('base64');
  for (const languages of [[], ['kor'], ['eng', 'kor']]) {
    expect(await runtime.recognize(sender, { ...request(png), languages })).toEqual({ text: '물빛 산길' });
  }
}, 30000);

it('支援預設本機 PP-OCRv5 + OpenCV（標準／極速）、OpenAI 與 Gemini 單張辨識，並拒絕無效引擎與遮蔽金鑰錯誤', async () => {
  const visionGpu = {
    recognizeRgbaFrame: vi.fn(async ({ width, height, sourceLang, smartRescue, fastMode }) => {
      expect(width).toBeGreaterThan(0);
      expect(height).toBeGreaterThan(0);
      return { lines: [{ text: `${sourceLang}:${smartRescue ? 'gpu' : 'fast'}:${fastMode}` }] };
    }),
  };
  const keys = { openai: 'sk-secret-key-999', gemini: 'gm-secret-key-777' };
  const settings = { apiKey: prov => keys[prov] || '' };
  const requestFn = vi.fn(async (url, init) => {
    if (url.includes('api.openai.com')) {
      expect(init.headers.Authorization).toBe('Bearer sk-secret-key-999');
      return { ok: true, status: 200, text: async () => JSON.stringify({ output_text: 'OpenAI 辨識結果' }) };
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      expect(init.headers['x-goog-api-key']).toBe('gm-secret-key-777');
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: '```\nGemini 辨識結果\n```' }] } }] }),
      };
    }
    throw new Error('unexpected url');
  });

  runtime = createFrameTextRuntime({ visionGpu, settings, request: requestFn });
  const sender = owner();

  // 驗證無效 provider / model 拒絕
  await expect(runtime.recognize(sender, { ...request(), provider: 'unknown' })).rejects.toThrow(/引擎/);
  await expect(runtime.recognize(sender, { ...request(), provider: 'local', model: 'bad-model' })).rejects.toThrow(/本機/);
  await expect(runtime.recognize(sender, { ...request(), provider: 'openai', model: '../bad' })).rejects.toThrow(/雲端/);

  // 缺省即為本機 PP-OCRv5 + OpenCV 視覺增強，亦可切換極速單通
  expect(await runtime.recognize(sender, { ...request(), languages: ['chi_tra'] }))
    .toEqual({ text: 'zh:gpu:false' });
  expect(await runtime.recognize(sender, { ...request(), provider: 'local', model: 'ppocr-v5-gpu', languages: ['chi_tra'] }))
    .toEqual({ text: 'zh:gpu:false' });
  expect(await runtime.recognize(sender, { ...request(), provider: 'local', model: 'ppocr-v5-fast', languages: ['eng'] }))
    .toEqual({ text: 'en:fast:true' });

  // OpenAI 與 Gemini 雲端單格辨識
  expect(await runtime.recognize(sender, { ...request(), provider: 'openai', model: 'gpt-5.4', languages: ['chi_tra'] }))
    .toEqual({ text: 'OpenAI 辨識結果' });
  expect(await runtime.recognize(sender, { ...request(), provider: 'gemini', model: 'gemini-3.8-flash', languages: [] }))
    .toEqual({ text: 'Gemini 辨識結果' });

  // 雲端錯誤不可洩漏 API 金鑰，且缺金鑰時給予明確提示
  requestFn.mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'failed for sk-secret-key-999' });
  await expect(runtime.recognize(sender, { ...request(), provider: 'openai', model: 'gpt-5.4' }))
    .rejects.toThrow(/\[已隱藏金鑰\]/);
  delete keys.openai;
  await expect(runtime.recognize(sender, { ...request(), provider: 'openai', model: 'gpt-5.4' }))
    .rejects.toThrow(/尚未設定 OpenAI API 金鑰/);
});
