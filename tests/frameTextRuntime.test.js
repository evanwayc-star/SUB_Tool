import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createFrameTextRuntime } = require('../electron/frame-text-runtime');
const english = fs.readFileSync(new URL('./fixtures/frame-text-english.png', import.meta.url)).toString('base64');
const owner = () => Object.assign(new EventEmitter(), { isDestroyed: () => false });
const request = (pngBase64 = english) => ({ requestId: 'frame-test', pngBase64 });
let runtime, temporary;
afterEach(async () => {
  await runtime?.close();
  runtime = null;
  if (temporary) {
    for (const name of ['tesseract.js-core', '@tesseract.js-data']) fs.unlinkSync(path.join(temporary, name));
    fs.rmdirSync(path.join(temporary, 'scripts'));
    fs.rmdirSync(temporary);
    temporary = null;
  }
});

it('拒絕無效、超出解碼上限的 PNG 與無效工作編號', async () => {
  runtime = createFrameTextRuntime();
  const tooLarge = Buffer.from(english, 'base64');
  tooLarge.writeUInt32BE(65000, 16);
  await expect(runtime.recognize(owner(), request('file:///a.png'))).rejects.toThrow(/PNG/);
  await expect(runtime.recognize(owner(), request(tooLarge.toString('base64')))).rejects.toThrow(/尺寸|過大/);
  await expect(runtime.recognize(owner(), { pngBase64: english })).rejects.toThrow(/編號/);
  await expect(runtime.recognize(owner(), { ...request(), languages:['eng','unavailable'] })).rejects.toThrow(/語言/);
  await expect(runtime.recognize(owner(), { ...request(), languages:'eng' })).rejects.toThrow(/語言/);
});

it('離線讀回英文字，取消只會停止同一視窗的對應工作，再次執行能完成', async () => {
  // Clean npm ci contains the common models. No optional script download is needed here.
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-frame-ocr-test-'));
  fs.mkdirSync(path.join(temporary, 'scripts'));
  for (const name of ['tesseract.js-core', '@tesseract.js-data']) {
    fs.symlinkSync(path.resolve('node_modules', name), path.join(temporary, name), process.platform === 'win32' ? 'junction' : 'dir');
  }
  runtime = createFrameTextRuntime({ resourcesDir: temporary });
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

it.skipIf(!fs.existsSync(path.resolve('electron/frame-ocr/scripts/Armenian.traineddata.gz')))
('整格辨識在同一畫面逐行保留亞美尼亞文、泰文、繁中與英文', async () => {
  runtime = createFrameTextRuntime();
  const png = fs.readFileSync(new URL('./fixtures/frame-text-scripts.png', import.meta.url)).toString('base64');
  expect(await runtime.recognize(owner(), request(png))).toEqual({ text: 'Բարի լույս\nภาษาไทย\n剪輯工具\nSTATION 2026' });
}, 60000);

it('同一個 worker 切換單語與複選，只用勾選的模型讀取中英兩行', async () => {
  runtime = createFrameTextRuntime();
  const sender = owner();
  const bilingual = fs.readFileSync(new URL('./fixtures/frame-text-bilingual.png', import.meta.url)).toString('base64');
  for (const languages of [['eng'], ['chi_tra','eng'], ['eng'], ['chi_tra','eng']]) {
    const {text} = await runtime.recognize(sender, { ...request(bilingual), languages });
    const rows = text.split(/\n+/);
    expect(rows.at(-1)).toBe('STATION 12');
    if (languages.includes('chi_tra')) expect(rows[0]).toBe('車站入口');
    else expect(text).not.toMatch(/\p{Script=Han}/u);
  }
});

it.skipIf(!fs.existsSync(path.resolve('electron/frame-ocr/paddle/korean.onnx')))
('自動辨識短韓文，複選同一行韓中英時保留三種文字', async () => {
  runtime = createFrameTextRuntime();
  const sender = owner();
  for (const [file, languages, text] of [
    ['frame-text-korean-short.png', [], '물빛 산길'],
    ['frame-text-mixed-korean-han.png', ['eng','kor','chi_tra'], '한국 東京 Central'],
    ['frame-text-mixed-korean-han.png', [], '한국 東京 Central'],
  ]) {
    const png = fs.readFileSync(new URL('./fixtures/' + file, import.meta.url)).toString('base64');
    expect(await runtime.recognize(sender, {...request(png), languages})).toEqual({text});
  }
}, 30000);

it('支援指定本機 GPU PP-OCRv5（標準／極速）、OpenAI 與 Gemini 單張辨識，並拒絕無效引擎與遮蔽金鑰錯誤', async () => {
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

  // 本機 PP-OCRv5 GPU 標準與極速單通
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
