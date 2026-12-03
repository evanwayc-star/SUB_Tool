/* ============================================================================
   SUB Tool — Local Speech Activity Detector & Whisper Hallucination Guard
   ============================================================================
   專為本機離線 Whisper GPU 語音辨識設計的前後處理模組：
   1. 300–3400 Hz 人聲頻帶能量包絡 VAD（Voice Activity Detection）：
      對長音訊（>= 15 秒）自動剔除 >= 2.5 秒的純靜音／環境底噪空檔，僅將有人聲的語音島
      送入 GPU 解碼，大幅加速電影／綜藝過場段落，並將輸出時間碼精確映射回原始樣本時鐘。
   2. Whisper 靜音幻覺過濾（Hallucination Guard）：
      攔截低能量區段常見的訓練集字幕水印幻覺與無限重複迴圈。
   ============================================================================ */

const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 320; // 20ms @ 16kHz
const MIN_AUDIO_SECONDS_FOR_VAD = 15;
const MIN_SILENCE_GAP_SECONDS = 2.5;
const PAD_BEFORE_SECONDS = 0.35;
const PAD_AFTER_SECONDS = 0.40;
const MAX_ISLAND_SECONDS = 180;

const KNOWN_WHISPER_HALLUCINATION_RE = /^(?:字幕由\s*Amara\.org|請不吝點贊\s*訂閱\s*轉發|明鏡與點點欄目|Subtitles by the Amara\.org|Thank you for watching\.?$|Thanks for watching!?$|MBC 뉴스|視聴ありがとうございました)/iu;

/**
 * 計算每 20ms 音框的 300–3400 Hz 人聲頻帶 RMS 能量。
 */
export function computeSpeechBandFrameRms(samples, sampleRate = SAMPLE_RATE) {
  const frameLen = Math.max(64, Math.round(sampleRate * 0.02));
  const numFrames = Math.ceil(samples.length / frameLen);
  const rms = new Float32Array(numFrames);
  if (!numFrames) return rms;

  // 一階高通 (~280 Hz) + 一階低通 (~3500 Hz) 快速人聲帶通濾波
  const dt = 1 / sampleRate;
  const rcHp = 1 / (2 * Math.PI * 280);
  const alphaHp = rcHp / (rcHp + dt);
  const rcLp = 1 / (2 * Math.PI * 3500);
  const alphaLp = dt / (rcLp + dt);

  let prevX = 0;
  let hpY = 0;
  let lpY = 0;

  for (let f = 0; f < numFrames; f++) {
    const start = f * frameLen;
    const end = Math.min(samples.length, start + frameLen);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const x = samples[i];
      hpY = alphaHp * (hpY + x - prevX);
      prevX = x;
      lpY = lpY + alphaLp * (hpY - lpY);
      sumSq += lpY * lpY;
    }
    rms[f] = Math.sqrt(sumSq / Math.max(1, end - start));
  }
  return rms;
}

/**
 * 偵測長音訊中的活躍語音島（Speech Islands）。
 * 若音訊短於 15 秒或幾乎全段有聲，直接回傳單一完整區段避免不必要切分。
 */
export function detectActiveSpeechIslands(samples, sampleRate = SAMPLE_RATE) {
  const totalSamples = samples?.length || 0;
  if (totalSamples < sampleRate * MIN_AUDIO_SECONDS_FOR_VAD) {
    return totalSamples > 0 ? [{ startSample: 0, endSample: totalSamples }] : [];
  }

  const rms = computeSpeechBandFrameRms(samples, sampleRate);
  const frameSec = FRAME_SAMPLES / sampleRate;

  // 估計動態底噪（第 15 百分位）與語音峰值（第 90 百分位）
  const sorted = Float32Array.from(rms).sort();
  const noiseFloor = sorted[Math.floor(sorted.length * 0.15)] || 0;
  const speechPeak = sorted[Math.floor(sorted.length * 0.90)] || 0;

  if (speechPeak < 0.0012) {
    return [];
  }

  const threshold = Math.max(0.0025, noiseFloor * 2.6, Math.min(0.018, speechPeak * 0.10));
  const minSilenceFrames = Math.ceil(MIN_SILENCE_GAP_SECONDS / frameSec);
  const padBeforeSamples = Math.round(PAD_BEFORE_SECONDS * sampleRate);
  const padAfterSamples = Math.round(PAD_AFTER_SECONDS * sampleRate);
  const maxIslandSamples = Math.round(MAX_ISLAND_SECONDS * sampleRate);

  const rawIslands = [];
  let inSpeech = false;
  let islandStartFrame = 0;
  let silenceRun = 0;

  for (let f = 0; f < rms.length; f++) {
    if (rms[f] >= threshold) {
      if (!inSpeech) {
        inSpeech = true;
        islandStartFrame = f;
      }
      silenceRun = 0;
    } else if (inSpeech) {
      silenceRun++;
      if (silenceRun >= minSilenceFrames) {
        const endFrame = f - silenceRun + 1;
        rawIslands.push({ startFrame: islandStartFrame, endFrame });
        inSpeech = false;
        silenceRun = 0;
      }
    }
  }
  if (inSpeech) {
    rawIslands.push({ startFrame: islandStartFrame, endFrame: rms.length });
  }

  if (!rawIslands.length) return [];

  // 加上呼吸緩衝並合併重疊區段
  const merged = [];
  for (const raw of rawIslands) {
    const startSample = Math.max(0, raw.startFrame * FRAME_SAMPLES - padBeforeSamples);
    const endSample = Math.min(totalSamples, raw.endFrame * FRAME_SAMPLES + padAfterSamples);
    const prev = merged.at(-1);
    if (prev && startSample <= prev.endSample + Math.round(0.3 * sampleRate)
      && (endSample - prev.startSample) <= maxIslandSamples) {
      prev.endSample = Math.max(prev.endSample, endSample);
    } else {
      merged.push({ startSample, endSample });
    }
  }

  // 若語音覆蓋率 >= 88%，直接整段送入以保留最完整跨句上下文
  const coveredSamples = merged.reduce((sum, item) => sum + (item.endSample - item.startSample), 0);
  if (coveredSamples >= totalSamples * 0.88 && totalSamples <= maxIslandSamples) {
    return [{ startSample: 0, endSample: totalSamples }];
  }

  return merged;
}

function hasPathologicalRepetition(text) {
  const compact = String(text || '').trim();
  if (compact.length < 16) return false;
  // 偵測同一短詞連續重複 >= 5 次（例如「謝謝謝謝謝謝」或「哈哈哈哈哈哈哈」除外之句子級迴圈）
  return /(.{2,12}?)\1{4,}/u.test(compact);
}

/**
 * 過濾低能量區段的典型 Whisper 靜音幻覺，並將語音島相對時間加回原始片段偏移秒數。
 */
export function remapAndFilterIslandSegments(segments, offsetSeconds, islandSamples, sampleRate = SAMPLE_RATE) {
  if (!Array.isArray(segments) || !segments.length) return [];
  const out = [];
  for (const seg of segments) {
    const text = typeof seg?.text === 'string' ? seg.text.trim() : '';
    if (!text) continue;

    // 檢查該句對應區段的人聲能量，避免誤殺真實對白中的道謝台詞
    const s0 = Math.max(0, Math.floor((Number(seg.start) || 0) * sampleRate));
    const s1 = Math.min(islandSamples.length, Math.ceil((Number(seg.end) || 0) * sampleRate));
    let segRms = 0;
    if (s1 > s0) {
      let sq = 0;
      for (let i = s0; i < s1; i++) sq += islandSamples[i] * islandSamples[i];
      segRms = Math.sqrt(sq / (s1 - s0));
    }

    if (segRms < 0.0035 && KNOWN_WHISPER_HALLUCINATION_RE.test(text)) continue;
    if (segRms < 0.005 && hasPathologicalRepetition(text)) continue;

    const remapped = {
      ...seg,
      start: seg.start + offsetSeconds,
      end: seg.end + offsetSeconds,
    };
    if (Array.isArray(seg.words)) {
      remapped.words = seg.words.map(w => ({
        ...w,
        start: w.start + offsetSeconds,
        end: w.end + offsetSeconds,
      }));
    }
    out.push(remapped);
  }
  return out;
}
