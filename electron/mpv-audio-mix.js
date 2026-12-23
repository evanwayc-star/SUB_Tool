'use strict';

// Native adapter only: project Solo/Mute/routing/monitoring downmix is already
// interpreted by the renderer. Accept numeric source coordinates, never caller-supplied filters.
function buildMpvAudioMix(audio, channels) {
  const invalid = () => new TypeError('無效的原生音訊混音配線');
  if (!Array.isArray(audio) || audio.length > 64 || !Array.isArray(channels)) throw invalid();
  const counts = audio.map(stream => stream?.channels);
  if (counts.some(count => !Number.isInteger(count) || count < 1 || count > 64)) throw invalid();
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total > 256 || channels.length !== total) throw invalid();

  const validGain = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 64;
  const gains = counts.map(count => new Array(count));
  let hasStereoPan = false;
  let totalSumL = 0;
  let totalSumR = 0;

  for (const channel of channels) {
    const { sourceStream, sourceChannel, gain, gainL, gainR } = channel || {};
    if (!Number.isInteger(sourceStream) || sourceStream < 0 || sourceStream >= counts.length
      || !Number.isInteger(sourceChannel) || sourceChannel < 0 || sourceChannel >= counts[sourceStream]
      || gains[sourceStream][sourceChannel] !== undefined) throw invalid();

    let left;
    let right;
    if (gainL !== undefined || gainR !== undefined) {
      if (!validGain(gainL) || !validGain(gainR)) throw invalid();
      if (gain !== undefined && !validGain(gain)) throw invalid();
      left = gainL;
      right = gainR;
      hasStereoPan = true;
    } else {
      if (!validGain(gain)) throw invalid();
      left = gain;
      right = gain;
    }
    gains[sourceStream][sourceChannel] = { left, right };
    totalSumL += left;
    totalSumR += right;
  }
  if (!total) return '';

  const needsLimiter = hasStereoPan && Math.max(totalSumL, totalSumR) > 1.001;
  const finalLabel = needsLimiter ? 'mixpre' : 'ao';

  // Explicit stereo pan maps each source channel to its exact monitor speaker
  // coefficients (L/R/C/LFE/Ls/Rs/Lb/Rb) without mpv's implicit -3 dB mono upmix.
  const filters = gains.map((values, stream) => {
    const sumL = values.map(({ left }, channel) => `${left}*c${channel}`).join('+');
    const sumR = values.map(({ right }, channel) => `${right}*c${channel}`).join('+');
    const output = gains.length === 1 ? finalLabel : `mix${stream}`;
    return `[aid${stream + 1}]pan=stereo|c0=${sumL}|c1=${sumR}[${output}]`;
  });
  if (gains.length > 1) {
    filters.push(`${gains.map((_, stream) => `[mix${stream}]`).join('')}amix=inputs=${gains.length}:normalize=0[${finalLabel}]`);
  }
  if (needsLimiter) {
    // Transparent real-time peak protection (-1.0 dBTP ceiling) for 5.1/7.1 downmix & multi-group monitor layering.
    filters.push(`[${finalLabel}]alimiter=limit=0.891251:attack=5:release=100:asc=1:asc_level=0.5:level=false:latency=true[ao]`);
  }
  return filters.join(';');
}

module.exports = { buildMpvAudioMix };
