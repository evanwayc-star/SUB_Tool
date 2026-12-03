'use strict';

// 交付影格率：UI 顯示值與 FFmpeg 的精確有理數共用同一份對照。
const DELIVERY_FRAME_RATES = Object.freeze([
  [23.976, '24000/1001'], [24, '24'], [25, '25'], [29.97, '30000/1001'],
  [30, '30'], [48, '48'], [50, '50'], [59.94, '60000/1001'], [60, '60'],
].map(([value, rate]) => Object.freeze({ value, label: String(value), rate })));

function numericRate(value) {
  if (typeof value === 'string' && /^\d+\/\d+$/.test(value)) {
    const [n, d] = value.split('/').map(Number);
    return d > 0 ? n / d : NaN;
  }
  return Number(value);
}

// 與交付選项共用 NTSC 有理數，保留 time 核心允許自訂正 FPS 的語意。
function exactDeliveryFrameRate(value, fallback = 30) {
  const n = numericRate(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const fractional = DELIVERY_FRAME_RATES.find(item => item.rate.includes('/') && Math.abs(item.value - n) < 0.01);
  return fractional ? numericRate(fractional.rate) : n;
}

function normalizeDeliveryFrameRate(value, fallback = 25) {
  const n = numericRate(value);
  if (!Number.isFinite(n) || n < 1 || n > 240) return fallback;
  return DELIVERY_FRAME_RATES.find(item => Math.abs(item.value - n) < 0.01)?.value ?? n;
}

function deliveryFrameRateRatio(value, fallback = 25) {
  const n = normalizeDeliveryFrameRate(value, fallback);
  return DELIVERY_FRAME_RATES.find(item => item.value === n)?.rate ?? String(n);
}

function sameDeliveryFrameRate(a, b) {
  const first = normalizeDeliveryFrameRate(a, null);
  const second = normalizeDeliveryFrameRate(b, null);
  return first !== null && second !== null && first === second;
}

// [0, duration) 在指定交付格網上的畫格數；吸收 ffprobe 6 位小數片長與雙端相減的微秒捨入，
// 同時保留任何真正超出格網的音訊尾端（48kHz 單取樣約 20.83 µs，遠大於 1.5 µs）。
function deliveryFrameCount(duration, fps, fallback = 25) {
  const rate = exactDeliveryFrameRate(deliveryFrameRateRatio(fps, fallback), fallback);
  const seconds = Number(duration);
  if (!Number.isFinite(seconds) || seconds <= 0) return 1;
  return Math.max(1, Math.ceil(seconds * rate - Math.max(1e-6, rate * 1.5e-6)));
}

module.exports = { DELIVERY_FRAME_RATES, exactDeliveryFrameRate, normalizeDeliveryFrameRate, deliveryFrameRateRatio, sameDeliveryFrameRate, deliveryFrameCount };
