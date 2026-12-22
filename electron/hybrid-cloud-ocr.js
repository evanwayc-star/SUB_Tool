'use strict';

/**
 * SUB Tool — 混合管線雲端文字辨識（PP-OCRv5 Det. 裁切條 + 官方 Gemini / OpenAI Rec.）
 * ------------------------------------------------------------------------------------
 * 1. 將本機 DBNet 偵測到的緊密文字框裁切並堆疊為極小體積的單張高解析 PNG（減少 80%~90% 雲端視覺 token）
 * 2. 透過官方公開 API（OpenAI /v1/responses 或 Google Gemini :generateContent）做高精度 Rec.
 * 3. 回傳結果與每個文字框一對一對應，保留 5 槽位分類、多區域遮罩與金鑰紅字遮蔽
 */

const { PNG } = require('pngjs');
const { FRAME_TEXT_LANGUAGES } = require('../shared/screen-text-options.cjs');

const SOURCE_LANG_LABELS = Object.freeze({
  auto: '',
  zh: 'Traditional or Simplified Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
});

function cleanCloudText(raw) {
  const trimmed = String(raw || '').trim();
  const fenced = /^```(?:json|\w+)?\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return (fenced ? fenced[1] : trimmed).trim();
}

function extractOpenAiResponseText(payload) {
  if (typeof payload?.output_text === 'string') return cleanCloudText(payload.output_text);
  const parts = [];
  for (const item of payload?.output || []) {
    for (const part of item?.content || []) {
      if (typeof part?.text === 'string') parts.push(part.text);
    }
  }
  return cleanCloudText(parts.join('\n'));
}

function extractGeminiResponseText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts || [];
  return cleanCloudText(parts.map(p => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n'));
}

function extractUsage(provider, payload) {
  if (provider === 'openai') {
    const u = payload?.usage || {};
    return {
      inputTokens: Number(u.input_tokens) || 0,
      outputTokens: Number(u.output_tokens) || 0,
      cachedInputTokens: Number(u.input_tokens_details?.cached_tokens) || 0,
    };
  }
  const m = payload?.usageMetadata || {};
  return {
    inputTokens: Number(m.promptTokenCount) || 0,
    outputTokens: (Number(m.candidatesTokenCount) || 0) + (Number(m.thoughtsTokenCount) || 0),
    cachedInputTokens: Number(m.cachedContentTokenCount) || 0,
  };
}

function friendlyCloudError(status, bodyText, redact) {
  const cleaned = redact(bodyText || '');
  if (status === 401 || /invalid_api_key|API_KEY_INVALID/i.test(cleaned)) {
    return '雲端 API 金鑰無效或已失效，請更新金鑰後重試。';
  }
  if (/insufficient_quota|credit_balance_exhausted|project_spend_limit_exceeded/i.test(cleaned)) {
    return '雲端 API 額度或支出上限已達，請確認額度後重試。';
  }
  return `雲端文字辨識失敗（HTTP ${status}）${cleaned ? '：' + cleaned.slice(0, 240) : ''}`;
}

/**
 * 將 DBNet 偵測到的一個或多個緊密文字框裁切並垂直堆疊成單張高對比 PNG。
 */
function composeDetectedBoxesPng({ rgb, rgba, width, height, boxes }) {
  if (!Array.isArray(boxes) || boxes.length === 0 || !(width > 0 && height > 0)) return null;
  const sorted = boxes
    .map((box, origIndex) => ({
      origIndex,
      x: Math.max(0, Math.min(width - 1, Math.floor(box.x - 10))),
      y: Math.max(0, Math.min(height - 1, Math.floor(box.y - 6))),
      right: Math.min(width, Math.ceil(box.x + box.w + 10)),
      bottom: Math.min(height, Math.ceil(box.y + box.h + 6)),
      rect: box,
    }))
    .map(item => ({ ...item, w: Math.max(1, item.right - item.x), h: Math.max(1, item.bottom - item.y) }))
    .sort((a, b) => a.y - b.y || a.x - b.x);

  const dividerH = sorted.length > 1 ? 6 : 0;
  const outW = Math.max(...sorted.map(item => item.w));
  const outH = sorted.reduce((sum, item) => sum + item.h, 0) + dividerH * (sorted.length - 1);
  const png = new PNG({ width: outW, height: outH });
  // 填滿深色分隔背景（#101014）
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 16;
    png.data[i + 1] = 16;
    png.data[i + 2] = 20;
    png.data[i + 3] = 255;
  }

  const isRgba = Boolean(rgba);
  const srcBuf = isRgba ? rgba : rgb;
  const channels = isRgba ? 4 : 3;
  let dstY = 0;
  for (const item of sorted) {
    const padLeft = Math.floor((outW - item.w) / 2);
    for (let y = 0; y < item.h; y++) {
      const sy = item.y + y;
      let srcOff = (sy * width + item.x) * channels;
      let dstOff = ((dstY + y) * outW + padLeft) * 4;
      for (let x = 0; x < item.w; x++) {
        png.data[dstOff] = srcBuf[srcOff];
        png.data[dstOff + 1] = srcBuf[srcOff + 1];
        png.data[dstOff + 2] = srcBuf[srcOff + 2];
        png.data[dstOff + 3] = isRgba ? srcBuf[srcOff + 3] : 255;
        srcOff += channels;
        dstOff += 4;
      }
    }
    dstY += item.h + dividerH;
  }

  return {
    pngBase64: PNG.sync.write(png).toString('base64'),
    orderedBoxes: sorted.map(item => item.rect),
    width: outW,
    height: outH,
  };
}

async function callCloudVision({ cloudProvider, model, apiKey, pngBase64, prompt, expectJson = false, requestFn = fetch, signal }) {
  const redact = value => (apiKey ? String(value).split(apiKey).join('[已隱藏金鑰]') : String(value));
  let url, headers, body;
  if (cloudProvider === 'openai') {
    url = 'https://api.openai.com/v1/responses';
    headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    const payload = {
      model,
      store: false,
      max_output_tokens: 1024,
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: prompt },
          { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}`, detail: 'high' },
        ],
      }],
    };
    if (expectJson) {
      payload.text = { format: { type: 'json_object' } };
    }
    body = JSON.stringify(payload);
  } else {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    };
    const generationConfig = { temperature: 0, maxOutputTokens: 1024 };
    if (expectJson) generationConfig.responseMimeType = 'application/json';
    body = JSON.stringify({
      contents: [{
        role: 'user',
        parts: [
          { text: prompt },
          { inline_data: { mime_type: 'image/png', data: pngBase64 } },
        ],
      }],
      generationConfig,
    });
  }
  let response;
  try {
    response = await requestFn(url, { method: 'POST', headers, body, signal });
  } catch (err) {
    if (signal?.aborted) throw new Error('已取消雲端文字辨識');
    throw new Error(redact(err?.message || '雲端文字辨識連線失敗'));
  }
  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(friendlyCloudError(response.status, rawText, redact));
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('雲端辨識回傳了無效的 JSON 格式');
  }
  const text = cloudProvider === 'openai' ? extractOpenAiResponseText(parsed) : extractGeminiResponseText(parsed);
  return { text, usage: extractUsage(cloudProvider, parsed) };
}

async function recognizeSingleImageViaCloud({ cloudProvider, model, apiKey, pngBase64, languages = [], sourceLang = 'auto', requestFn = fetch, signal }) {
  const hints = Array.isArray(languages) && languages.length
    ? languages.map(id => FRAME_TEXT_LANGUAGES[id]).filter(Boolean).join(', ')
    : (SOURCE_LANG_LABELS[sourceLang] || '');
  const langRule = hints ? `Target languages (if present): ${hints}. ` : '';
  const prompt = `Transcribe all visible on-screen subtitles, captions, or title cards in this image verbatim in their original script and line order. ${langRule}Output ONLY the transcribed text with natural line breaks—no quotes, no explanations, no markdown formatting. If no readable text is present, output an empty string.`;
  return callCloudVision({ cloudProvider, model, apiKey, pngBase64, prompt, expectJson: false, requestFn, signal });
}

async function recognizeCroppedBoxesViaCloud({ cloudProvider, model, apiKey, pngBase64, boxCount, languages = [], sourceLang = 'auto', requestFn = fetch, signal }) {
  if (boxCount <= 1) {
    const out = await recognizeSingleImageViaCloud({ cloudProvider, model, apiKey, pngBase64, languages, sourceLang, requestFn, signal });
    return { texts: [out.text], usage: out.usage };
  }
  const hints = Array.isArray(languages) && languages.length
    ? languages.map(id => FRAME_TEXT_LANGUAGES[id]).filter(Boolean).join(', ')
    : (SOURCE_LANG_LABELS[sourceLang] || '');
  const langRule = hints ? `Expected language(s): ${hints}. ` : '';
  const prompt = `This image contains ${boxCount} tightly cropped subtitle/caption strips stacked vertically from top to bottom, separated by thin dark bars. ${langRule}Transcribe each strip verbatim in its original script. Return ONLY valid JSON in the exact shape {"lines":["strip 1 text","strip 2 text",...]} with exactly ${boxCount} entries in top-to-bottom order (use "" for any strip with no readable text).`;
  const out = await callCloudVision({ cloudProvider, model, apiKey, pngBase64, prompt, expectJson: true, requestFn, signal });
  let lines = null;
  try {
    const parsed = JSON.parse(out.text);
    if (Array.isArray(parsed?.lines)) {
      lines = parsed.lines.map(item => String(item ?? '').trim());
    }
  } catch {
    lines = null;
  }
  if (!lines) {
    const split = out.text.split(/\n+/).map(s => s.trim()).filter(Boolean);
    lines = split.length ? split : [''];
  }
  return { texts: lines, usage: out.usage };
}

module.exports = {
  cleanCloudText,
  composeDetectedBoxesPng,
  recognizeSingleImageViaCloud,
  recognizeCroppedBoxesViaCloud,
};
