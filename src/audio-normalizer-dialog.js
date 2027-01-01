/* ==============================================================================
   SUB Tool — 音訊強限制器與 ITU-R BS.1770 效果面板 (src/audio-normalizer-dialog.js)
   ==============================================================================
   致敬專業調音台介面風格，全繁體中文介面。
   支援自訂最大與最小聲音 (dB)、濾鏡啟用/關閉開關、無聲保護、非阻塞背景運算。
   即時顯示運算進度與濾鏡開啟狀態。
============================================================================== */

import { escapeHTML } from './util.js';
import { openModal, showToast } from './ui.js';
import { Media, Wave } from './media.js';
import { IS_DESKTOP } from './state.js';
import {
  HARD_LIMITER_PRESETS,
  LIMITER_DB_RANGE,
  computePeakInputBoost,
  matchHardLimiterPreset,
  normalizeLimiterOptions,
  analyzePeaksLoudness,
  audioMotherPath,
} from '../shared/audio-loudness.cjs';

const DESK = typeof window !== 'undefined' ? window.subtool : null;
let refreshOpenPanel;
export function refreshAudioNormalizerDialog(){refreshOpenPanel?.();}

const PRESET_SPEC_DESCRIPTIONS = Object.freeze({
  limit_minus_1db: '提高限制到 -1 dB（串流平台 YouTube／Podcast · -14 LUFS / -1 dBTP）',
  limit_minus_6db: '提高限制到 -6 dB（短片／對白強化 · -12 LUFS / -6 dBTP）',
  limit_minus_12db: '提高限制到 -12 dB（廣播／旁白混音預留 · -18 LUFS / -12 dBTP）',
});

function formatPresetOptionLabel(preset) {
  return PRESET_SPEC_DESCRIPTIONS[preset?.id] || preset?.label || '';
}

function formatSignedGainDb(db) {
  const rounded = Object.is(+(db.toFixed(1)), -0) ? 0 : +(db.toFixed(1));
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

function optionsForSpec(s) {
  if(!s)return normalizeLimiterOptions({preset:'custom',inputBoost:6});
  const normalized = s.maximumAmplitude!=null
    ? normalizeLimiterOptions(s)
    : normalizeLimiterOptions({
      maximumAmplitude:s.max,targetLoudness:s.min,inputBoost:s.inputBoost??computePeakInputBoost(s.max,s.min),
      lookAheadTime:s.lookAhead,releaseTime:s.release,isTruePeak:s.isTruePeak,linkChannels:s.linkChannels,
    });
  const explicitPreset = typeof s.preset === 'string' && (s.preset === 'custom' || HARD_LIMITER_PRESETS.some(p => p.id === s.preset))
    ? s.preset
    : '';
  normalized.preset = explicitPreset || matchHardLimiterPreset(normalized);
  return normalized;
}

function sameLimiterOptions(a,b){
  return ['maximumAmplitude','targetLoudness','inputBoost','isTruePeak','lookAheadTime','releaseTime',
    'linkChannels','silenceProtection'].every(key=>a[key]===b[key]);
}

/**
 * 解析與當前音訊來源關聯的所有目標物件（包括外部音訊資產、Seq 片段與主影片）
 */
export function resolveAudioTargets(audioSource) {
  const targets = Media.audioEffects.targets(audioSource);
  const raw = audioSource?.target || audioSource?.asset || audioSource;
  return targets.length ? targets : (raw ? [raw] : []);
}

/**
 * 開啟強限制器／音訊平衡化對話框
 * @param {Object} audioSource { id, path, name, duration, asset, isPrimary, target }
 */
export function openHardLimiterDialog(audioSource) {
  if (!IS_DESKTOP || !DESK?.normalizeAudio) {
    showToast('音訊強限制器效果僅在桌面版提供');
    return;
  }

  const targets = resolveAudioTargets(audioSource);
  const filePath = audioMotherPath(targets[0]) || audioSource?.path || audioSource?.asset?.path;
  if (!filePath) {
    showToast('找不到音訊來源檔案路徑，無法套用效果');
    return;
  }

  const sourcePaths = new Map(targets.map(target => [target, audioMotherPath(target)]));
  const currentTarget=()=>Media.audioEffects.targets(audioSource).find(candidate =>
    sourcePaths.has(candidate) && sourcePaths.get(candidate) === audioMotherPath(candidate));
  let appliedTarget = targets.find(t => t.hasAudioLimiter || t._originalPath);
  let hasApplied = Boolean(appliedTarget);
  const sourceName = audioSource?.name || targets[0]?.name || '音訊素材';

  // 取得既有波形進行 0ms 快速聲量估算
  const currentPeaks = targets.find(t => t.peaks)?.peaks || (audioSource.isPrimary ? Wave.peaks : null);
  const initialAnalysis = currentPeaks ? analyzePeaksLoudness(currentPeaks) : null;

  const pending=Media.audioEffects.pendingSettings?.(audioSource);
  let isFilterEnabled = pending!==undefined ? pending!==null : !hasApplied || Boolean(appliedTarget.hasAudioLimiter);
  let currentOptions=optionsForSpec(pending??appliedTarget?.audioLimiterSpec);
  let appliedOptions=hasApplied?optionsForSpec(appliedTarget.audioLimiterSpec):null;

  const presetOptionsHtml = HARD_LIMITER_PRESETS.map(p => `
    <option value="${escapeHTML(p.id)}" ${p.id === currentOptions.preset ? 'selected' : ''}>
      ${escapeHTML(formatPresetOptionLabel(p))}
    </option>
  `).join('');

  const html = `
    <div class="hard-limiter-panel hl-dialog">
      <div class="hl-status-banner ${hasApplied ? 'is-on' : 'is-off'}" id="hlStatusBanner">
        <div class="hl-status-main">
          <span id="hlStatusIcon" class="hl-status-dot" aria-hidden="true"></span>
          <div class="hl-status-text">
            <div id="hlStatusTitle" class="hl-status-title">${hasApplied ? '已開啟' : '未啟用（原音）'}</div>
            <div id="hlStatusDesc" class="hl-status-desc">${hasApplied ? '已套用強限制器平衡' : '維持原始音質'}</div>
          </div>
        </div>
        <div id="hlStatusBadge" class="hl-badge ${hasApplied ? 'on' : 'off'}">${hasApplied ? '已生效' : '未啟用'}</div>
      </div>

      <div class="hl-topbar">
        <label class="dlg-check">
          <input type="checkbox" id="hlToggleEnable" ${isFilterEnabled ? 'checked' : ''}>
          <span>啟用音訊平衡</span>
        </label>
        <label class="hl-preset-wrap">
          <span>預設</span>
          <select id="hlPresetSelect">
            <option value="custom">自訂</option>
            ${presetOptionsHtml}
          </select>
        </label>
      </div>

      <div class="hl-meter-card">
        <div class="hl-meter-head">
          <span style="font-weight:600;color:var(--text)">聲量分析</span>
          <span id="hlAnalysisStatus" class="hl-analysis-pill">${initialAnalysis && initialAnalysis.maxDb > -90 ? '快速預覽' : '量測中…'}</span>
        </div>
        <div class="hl-meter-grid">
          <div class="hl-meter-cell">
            <div id="hlAnalyzedMaxLabel" class="hl-meter-lbl">最大</div>
            <div id="hlAnalyzedMax" class="hl-meter-val" style="color:#f87171">${initialAnalysis && initialAnalysis.maxDb > -90 ? initialAnalysis.maxDb + ' dB' : '-- dB'}</div>
          </div>
          <div class="hl-meter-cell">
            <div id="hlAnalyzedMeanLabel" class="hl-meter-lbl">平均</div>
            <div id="hlAnalyzedMean" class="hl-meter-val" style="color:#38bdf8">${initialAnalysis && initialAnalysis.meanDb > -90 ? initialAnalysis.meanDb + ' dB' : '-- dB'}</div>
          </div>
          <div class="hl-meter-cell">
            <div id="hlAnalyzedMinLabel" class="hl-meter-lbl">最小</div>
            <div id="hlAnalyzedMin" class="hl-meter-val" style="color:#34d399">${initialAnalysis && initialAnalysis.minDb > -90 ? initialAnalysis.minDb + ' dB' : '-- dB'}</div>
          </div>
          <div class="hl-meter-cell">
            <div id="hlAnalyzedDRLabel" class="hl-meter-lbl">動態範圍</div>
            <div id="hlAnalyzedDR" class="hl-meter-val" style="color:#c084fc">${initialAnalysis ? initialAnalysis.dynamicRangeDb + ' dB' : '-- dB'}</div>
          </div>
        </div>
      </div>

      <div class="hl-section" id="hlControlsCard">
        <div class="hl-mode-tabs">
          <label class="hl-mode-opt">
            <input type="radio" name="hlPeakMode" id="hlTruePeakRadio" value="true_peak" ${currentOptions.isTruePeak ? 'checked' : ''}> 真實峰值 (ITU 1770)
          </label>
          <label class="hl-mode-opt">
            <input type="radio" name="hlPeakMode" id="hlPeakRadio" value="peak" ${currentOptions.isTruePeak ? '' : 'checked'}> 一般峰值 (Peak)
          </label>
        </div>

        <div class="hl-ctrl-row">
          <span class="hl-label" style="font-size:12.5px;color:var(--text-dim)">峰值上限：</span>
          <input type="range" id="hlMaxAmp" class="hl-slider" min="${LIMITER_DB_RANGE.min}" max="${LIMITER_DB_RANGE.max}" step="0.5" value="${currentOptions.maximumAmplitude}" aria-label="最大聲音上限">
          <input type="number" id="hlMaxAmpNum" class="hl-input-num" min="${LIMITER_DB_RANGE.min}" max="${LIMITER_DB_RANGE.max}" step="0.5" value="${currentOptions.maximumAmplitude}" aria-label="最大聲音上限數值">
          <span id="hlPeakUnit" class="hl-unit">dBTP</span>
        </div>

        <div class="hl-ctrl-row">
          <span id="hlTargetLabel" class="hl-label" style="font-size:12.5px;color:var(--text-dim)">目標整體響度：</span>
          <input type="range" id="hlMinAmp" class="hl-slider" min="${LIMITER_DB_RANGE.min}" max="${LIMITER_DB_RANGE.max}" step="0.5" value="${currentOptions.targetLoudness}" aria-label="最小聲音目標">
          <input type="number" id="hlMinAmpNum" class="hl-input-num" min="${LIMITER_DB_RANGE.min}" max="${LIMITER_DB_RANGE.max}" step="0.5" value="${currentOptions.targetLoudness}" aria-label="最小聲音目標數值">
          <span id="hlTargetUnit" class="hl-unit">LUFS</span>
        </div>

        <div id="hlGainEstimate" class="hl-gain-estimate" role="status" aria-live="polite">
          <span>預計整體增益變化</span>
          <strong id="hlGainEstimateVal">--</strong>
        </div>

        <p id="hlModeHelp" class="dlg-hint"></p>
      </div>
    </div>
  `;

  let measureRequest=null, unsubscribeMeasure=null;
  const releaseMeasurement=()=>{
    unsubscribeMeasure?.();
    unsubscribeMeasure=null;
    const id=measureRequest;
    measureRequest=null;
    return id;
  };
  function cancelMeasurement(){
    const id=releaseMeasurement();
    if(id)Promise.resolve(DESK.cancelAudioNormalization?.(id)).catch(()=>{});
  }
  function leavePanel(){
    refreshOpenPanel=null;
    cancelMeasurement();
  }
  const applyEffect = async options => {
    if (!session.isCurrent()) return;
    // ID 可由另一個專案重新載入；提交只能沿用開窗時仍存活的母素材。
    const target = currentTarget();
    leavePanel();
    session.close({ committed: true });
    if (!target) { showToast('音訊來源已變更，請重新開啟效果面板'); return; }
    const running=Media.audioEffects.pendingSettings?.(target);
    if(running!==undefined && ((!options&&!running) || (options&&running&&sameLimiterOptions(options,optionsForSpec(running))))) {
      showToast('音訊平衡仍在處理，進度顯示於狀態列');
      return;
    }
    const result = await Media.audioEffects.apply(target, options);
    if (result.status === 'completed') showToast(options ? '已套用音訊平衡' : '已還原原始音訊');
  };

  const buttons = [
    {
      label: '關閉',
      act: () => session.close(),
    },
  ];

  if (hasApplied || targets.some(t=>t.audioNormalizing)) buttons.push({
    id:'hlRestore', label:'還原原音', hidden:!hasApplied, act:()=>applyEffect(null),
  });

  buttons.push({
    label: '套用',
    primary: true, enterDefault: true,
    act: () => {
      if (!session.isCurrent()) return;
      // Enter 不會先觸發數字欄位的 change；提交前先同步仍在編輯的值。
      const active = document.activeElement;
      if (active?.id === 'hlMaxAmpNum' || active?.id === 'hlMinAmpNum') {
        active.dispatchEvent(new Event('change', { bubbles: true }));
      }
      // 提交後關閉視窗，運算與還原共用同一條來源資格檢查。
      void applyEffect(isFilterEnabled ? currentOptions : null);
    },
  });

  const session = openModal(`音訊平衡 · ${sourceName}`, html, buttons, {
    width: '500px', onDismiss:leavePanel, onReplaced:leavePanel,
  });
  const analysisPanel = document.getElementById('hlAnalysisStatus')?.closest('.hard-limiter-panel');

  // 綁定雙向 UI 互動與即時輸入
  const toggleEnable = document.getElementById('hlToggleEnable');
  const presetSel = document.getElementById('hlPresetSelect');
  const maxAmpSlider = document.getElementById('hlMaxAmp');
  const maxAmpNum = document.getElementById('hlMaxAmpNum');
  const minAmpSlider = document.getElementById('hlMinAmp');
  const minAmpNum = document.getElementById('hlMinAmpNum');
  const peakRadio = document.getElementById('hlPeakRadio');
  const truePeakRadio = document.getElementById('hlTruePeakRadio');

  // 狀態 Banner 元件
  const statusBanner = document.getElementById('hlStatusBanner');
  const statusIcon = document.getElementById('hlStatusIcon');
  const statusTitle = document.getElementById('hlStatusTitle');
  const statusDesc = document.getElementById('hlStatusDesc');
  const statusBadge = document.getElementById('hlStatusBadge');

  function updateStatusBanner() {
    if (!statusBanner) return;
    const controlsCard = document.getElementById('hlControlsCard');
    if (controlsCard) controlsCard.classList.toggle('is-disabled', !isFilterEnabled);
    const working=targets.find(t=>t.audioNormalizing);
    if(working){
      statusBanner.className = 'hl-status-banner is-pending';
      if (statusIcon) statusIcon.textContent = '';
      if (statusTitle) statusTitle.textContent = '音訊平衡處理中';
      if (statusDesc) statusDesc.textContent = working.audioNormalizeLabel || '準備音訊';
      if (statusBadge) {
        statusBadge.className = 'hl-badge pending';
        statusBadge.textContent = Number.isFinite(working.audioNormalizeProgress) ? Math.round(working.audioNormalizeProgress) + '%' : '處理中';
      }
      return;
    }
    if (!isFilterEnabled) {
      statusBanner.className = hasApplied ? 'hl-status-banner is-pending' : 'hl-status-banner is-off';
      if (statusIcon) statusIcon.textContent = '';
      if (statusTitle) statusTitle.textContent = hasApplied ? '準備關閉（套用後還原原音）' : '未啟用（原音）';
      if (statusDesc) statusDesc.textContent = hasApplied ? '點擊「套用」還原原始音訊' : '維持原始音質';
      if (statusBadge) {
        statusBadge.className = hasApplied ? 'hl-badge pending' : 'hl-badge off';
        statusBadge.textContent = hasApplied ? '準備關閉' : '未啟用';
      }
    } else {
      const changed=appliedOptions&&!sameLimiterOptions(currentOptions,appliedOptions);
      statusBanner.className = changed ? 'hl-status-banner is-pending' : 'hl-status-banner is-on';
      if (statusIcon) statusIcon.textContent = '';
      if (statusTitle) {
        statusTitle.textContent = `${changed ? '待套用變更' : hasApplied ? '已開啟' : '準備開啟'} (${currentOptions.maximumAmplitude} ${currentOptions.isTruePeak ? 'dBTP' : 'dBFS'})`;
      }
      if (statusDesc) {
        const description = currentOptions.isTruePeak
          ? `峰值上限 ${currentOptions.maximumAmplitude} dBTP · 目標響度 ${currentOptions.targetLoudness} LUFS`
          : `峰值上限 ${currentOptions.maximumAmplitude} dBFS · 輸入增益 ${currentOptions.inputBoost >= 0 ? '+' : ''}${currentOptions.inputBoost} dB`;
        statusDesc.textContent=(changed?'套用後：':'')+description;
      }
      if (statusBadge) {
        statusBadge.className = changed ? 'hl-badge pending' : 'hl-badge on';
        statusBadge.textContent = changed ? '未套用' : hasApplied ? '已生效' : '準備開啟';
      }
    }
  }

  const levelControls = [
    { slider: maxAmpSlider, number: maxAmpNum, key: 'maximumAmplitude' },
    { slider: minAmpSlider, number: minAmpNum, key: 'targetLoudness' },
  ];

  function syncLevelControl({ slider, number, key }, value = currentOptions[key]) {
    // 以 range 的實際值為準，讓數字輸入、舊設定及預設集共用範圍與 0.5 dB 刻度。
    slider.value = Number.isFinite(value) ? value : currentOptions[key];
    const db = slider.valueAsNumber;
    currentOptions[key] = db;
    number.value = db;
    const progress = (db - LIMITER_DB_RANGE.min) / (LIMITER_DB_RANGE.max - LIMITER_DB_RANGE.min);
    slider.style.setProperty('--hl-progress', `${progress * 100}%`);
  }

  let latestMeasurement = null;

  function updateGainEstimate() {
    const valEl = document.getElementById('hlGainEstimateVal');
    if (!valEl) return;
    const analysis = latestMeasurement || initialAnalysis;
    if (!currentOptions.isTruePeak) {
      const boost = Number(currentOptions.inputBoost) || 0;
      if (analysis && (analysis.isSilence || !(analysis.maxDb > -90))) {
        valEl.textContent = '0.0 dB（無聲保護）';
        return;
      }
      const peakClipped = analysis && Number.isFinite(analysis.maxDb) && (analysis.maxDb + boost > currentOptions.maximumAmplitude + 0.05);
      valEl.textContent = `${formatSignedGainDb(boost)}${peakClipped ? `（峰值壓限於 ${currentOptions.maximumAmplitude} dBFS）` : ''}`;
      return;
    }
    if (!analysis) {
      valEl.textContent = '等待聲量分析…';
      return;
    }
    if (analysis.isSilence || !(analysis.maxDb > -90) || !(analysis.meanDb > -90)) {
      valEl.textContent = '0.0 dB（無聲保護）';
      return;
    }
    const effectiveTarget = Math.min(currentOptions.targetLoudness, currentOptions.maximumAmplitude);
    const gainDelta = effectiveTarget - analysis.meanDb;
    const ceilingCapped = (analysis.maxDb + gainDelta) > currentOptions.maximumAmplitude + 0.05;
    valEl.textContent = `${formatSignedGainDb(gainDelta)}${ceilingCapped ? `（峰值受限於 ${currentOptions.maximumAmplitude} dBTP）` : ''}`;
  }

  function updateUi() {
    levelControls.forEach(control => syncLevelControl(control));
    peakRadio.checked = !currentOptions.isTruePeak;
    truePeakRadio.checked = currentOptions.isTruePeak;
    if (presetSel && currentOptions.preset) presetSel.value = currentOptions.preset;
    const truePeak=currentOptions.isTruePeak;
    const ceilingBelowTarget = currentOptions.maximumAmplitude < currentOptions.targetLoudness;
    const peakUnit=truePeak?'dBTP':'dBFS';
    const targetLabel=truePeak?'目標整體響度':'增益計算基準';
    const targetUnit=truePeak?'LUFS':'dB';
    document.getElementById('hlPeakUnit').textContent=peakUnit;
    document.getElementById('hlTargetLabel').textContent=targetLabel+'：';
    document.getElementById('hlTargetUnit').textContent=targetUnit;
    maxAmpSlider.setAttribute('aria-label',`峰值上限（${peakUnit}）`);
    maxAmpNum.setAttribute('aria-label',`峰值上限數值（${peakUnit}）`);
    minAmpSlider.setAttribute('aria-label',`${targetLabel}（${targetUnit}）`);
    minAmpNum.setAttribute('aria-label',`${targetLabel}數值（${targetUnit}）`);
    minAmpSlider.setAttribute('aria-describedby','hlModeHelp');
    minAmpNum.setAttribute('aria-describedby','hlModeHelp');
    document.getElementById('hlModeHelp').textContent=truePeak
      ? (ceilingBelowTarget
        ? '優先遵守峰值上限（峰值低於目標響度，受上限壓抑）'
        : '優先遵守峰值上限')
      : (ceilingBelowTarget
        ? '不進行響度標準化（維持 0 dB 輸入增益）'
        : '不進行響度標準化（依峰值差計算輸入增益）');
    updateGainEstimate();
    updateStatusBanner();
  }

  toggleEnable.onchange = () => {
    isFilterEnabled = toggleEnable.checked;
    updateStatusBanner();
  };

  presetSel.onchange = () => {
    const found = HARD_LIMITER_PRESETS.find(p => p.id === presetSel.value);
    if (found) {
      currentOptions = normalizeLimiterOptions({...found,preset:found.id});
      updateUi();
    }else currentOptions.preset='custom';
  };

  // 滑桿與數字輸入使用同一條更新路徑，避免超界、空值或小數讓位置與數值分離。
  for (const control of levelControls) {
    syncLevelControl(control);
    const changeLevel = value => {
      const previous=currentOptions[control.key];
      syncLevelControl(control, value);
      if(currentOptions[control.key]===previous)return;
      currentOptions.inputBoost = computePeakInputBoost(currentOptions.maximumAmplitude, currentOptions.targetLoudness);
      currentOptions.preset = presetSel.value = matchHardLimiterPreset(currentOptions);
      updateUi();
    };
    control.slider.oninput = () => changeLevel(control.slider.valueAsNumber);
    control.number.onchange = () => changeLevel(control.number.valueAsNumber);
  }
  if (pending===undefined && appliedTarget?.audioLimiterSpec && (appliedTarget.audioLimiterSpec.inputBoost == null
      || appliedTarget.audioLimiterSpec.max !== currentOptions.maximumAmplitude
      || appliedTarget.audioLimiterSpec.min !== currentOptions.targetLoudness)) {
    // 舊專案超界值收斂後，以畫面實際顯示的數值重算增益。
    currentOptions.inputBoost = computePeakInputBoost(currentOptions.maximumAmplitude, currentOptions.targetLoudness);
  }

  peakRadio.onchange = () => {
    currentOptions.isTruePeak = false;
    currentOptions.inputBoost = computePeakInputBoost(currentOptions.maximumAmplitude, currentOptions.targetLoudness);
    currentOptions.preset = presetSel.value = 'custom';
    updateUi();
  };

  truePeakRadio.onchange = () => {
    currentOptions.isTruePeak = true;
    currentOptions.preset = presetSel.value = matchHardLimiterPreset(currentOptions);
    updateUi();
  };
  updateUi();

  // 非同步呼叫後台 FFmpeg 進行精準聲量量測 (ITU-R BS.1770)
  const duration = audioSource?.duration || audioSource?.asset?.duration || 0;
  function startMeasurement() {
    const tag=analysisPanel?.querySelector('#hlAnalysisStatus');
    if(!tag)return;
    if(!currentTarget()){tag.textContent='來源已變更，請重新開啟';return;}
    if (!DESK?.analyzeAudioLoudness || !filePath) {
      tag.textContent=initialAnalysis?'快速預覽':'未提供量測';
      return;
    }
    tag.textContent=initialAnalysis?'快速預覽 · 量測中…':'量測中…';
    const requestId='audio-measure-'+crypto.randomUUID();
    measureRequest=requestId;
    const ownsAnalysis = () => {
      // A closed modal keeps its old DOM connected; neither that DOM nor a
      // replacement source with the same ID owns this measurement anymore.
      if (measureRequest!==requestId || !session.isCurrent() || !analysisPanel?.isConnected) return false;
      if (currentTarget()) return true;
      const tagEl = analysisPanel.querySelector('#hlAnalysisStatus');
      if (tagEl) {
        tagEl.textContent = '來源已變更，請重新開啟';
        tagEl.style.color = '#fbbf24';
        tagEl.style.borderColor = 'rgba(234,179,8,0.35)';
        tagEl.style.background = 'rgba(234,179,8,0.1)';
      }
      return false;
    };
    unsubscribeMeasure=DESK.onAudioNormalizeProgress?.(data=>{
      if(data?.requestId!==requestId || data.stage!=='measure' || !ownsAnalysis())return;
      tag.textContent='量測中'+(Number.isFinite(data.pct)?' '+Math.round(data.pct)+'%':'…');
    });
    DESK.analyzeAudioLoudness(filePath, duration, requestId).then(res => {
      if (!res || !ownsAnalysis()) return;
      latestMeasurement = res;
      const isRms = res.meanSource === 'volumedetect';
      const maxLblEl = analysisPanel.querySelector('#hlAnalyzedMaxLabel');
      const meanLblEl = analysisPanel.querySelector('#hlAnalyzedMeanLabel');
      const minLblEl = analysisPanel.querySelector('#hlAnalyzedMinLabel');
      const drLblEl = analysisPanel.querySelector('#hlAnalyzedDRLabel');
      const maxEl = analysisPanel.querySelector('#hlAnalyzedMax');
      const meanEl = analysisPanel.querySelector('#hlAnalyzedMean');
      const minEl = analysisPanel.querySelector('#hlAnalyzedMin');
      const drEl = analysisPanel.querySelector('#hlAnalyzedDR');
      const tagEl = analysisPanel.querySelector('#hlAnalysisStatus');

      if (maxLblEl) maxLblEl.textContent = '真峰值 dBTP';
      if (meanLblEl) meanLblEl.textContent = isRms ? 'RMS dBFS' : '整體響度 LUFS';
      if (minLblEl) minLblEl.textContent = '門檻 LUFS';
      if (drLblEl) drLblEl.textContent = '響度範圍 LU';
      if (maxEl) maxEl.textContent = `${res.maxDb > -90 ? res.maxDb : '無聲'} dB`;
      if (meanEl) meanEl.textContent = `${res.meanDb > -90 ? res.meanDb : '無聲'} dB`;
      if (minEl) minEl.textContent = `${res.minDb > -90 ? res.minDb : '極小'} LUFS`;
      if (drEl) drEl.textContent = `${res.dynamicRangeDb} LU`;
      if (tagEl) {
        tagEl.textContent = isRms ? '平均聲量（RMS）' : '精準量測 (ITU 1770)';
        tagEl.style.color = '#34d399';
        tagEl.style.borderColor = 'rgba(52,211,153,0.4)';
        tagEl.style.background = 'rgba(52,211,153,0.1)';
      }
      updateGainEstimate();
    }).catch(err => {
      if (!ownsAnalysis()) return;
      const tagEl=analysisPanel.querySelector('#hlAnalysisStatus');
      if(tagEl){
        tagEl.textContent=initialAnalysis?'量測失敗（保留快速預覽）':'量測失敗';
        tagEl.style.color='#fbbf24';tagEl.style.borderColor='rgba(234,179,8,0.35)';
        tagEl.style.background='rgba(234,179,8,0.1)';
        tagEl.title=err?.message||String(err);
      }
      console.warn('[HardLimiter] 背景量測失敗：', err);
    }).finally(()=>{if(measureRequest===requestId)releaseMeasurement();});
  }
  let wasWorking=targets.some(t=>t.audioNormalizing);
  refreshOpenPanel=()=>{
    if(!session.isCurrent()){leavePanel();return;}
    if(!currentTarget()){
      cancelMeasurement();
      if(analysisPanel)analysisPanel.querySelector('#hlAnalysisStatus').textContent='來源已變更，請重新開啟';
      return;
    }
    const working=targets.some(t=>t.audioNormalizing);
    if(!wasWorking&&working){
      cancelMeasurement();
      if(analysisPanel)analysisPanel.querySelector('#hlAnalysisStatus').textContent='等待平衡作業完成';
    }
    if(wasWorking&&!working){
      appliedTarget=targets.find(t=>t.hasAudioLimiter);
      hasApplied=Boolean(appliedTarget);
      appliedOptions=hasApplied?optionsForSpec(appliedTarget.audioLimiterSpec):null;
      const restore=document.getElementById('hlRestore');
      if(restore)restore.style.display=hasApplied?'':'none';
      if(!measureRequest)startMeasurement();
    }
    wasWorking=working;
    updateStatusBanner();
  };
  if(wasWorking){
    analysisPanel.querySelector('#hlAnalysisStatus').textContent='等待平衡作業完成';
  }else startMeasurement();
}
