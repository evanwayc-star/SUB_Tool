import { $, setEnterDefault } from './dom.js';
import { openModal, showToast } from './ui.js';
import { bytesToB64, escapeHTML } from './util.js';
import { State } from './state.js';
import { Media } from './media.js';
import { secToEncore } from './time.js';
import { projectCanvasSize } from './project-canvas.js';
import { getScreenTextPlan, screenTextTrialPlan } from './screen-text-recognition.js';
import { defaultRecognitionRangeMode } from './recognition-range.js';
import { openRecognitionReview } from './recognition-review.js';
import { combineScreenTextMetrics, screenTextPlanLabel, screenTextUsageLabel } from './screen-text-usage.js';
import {
  cancelScreenTextSession, clearScreenTextSession, getScreenTextSession, onScreenTextSessionChange,
  resolveScreenTextPartial, setScreenTextDialogOpen, startScreenTextSession,
} from './screen-text-session.js';
import { SCREEN_TEXT_MODELS as modelOptions, SCREEN_TEXT_DEFAULT_MODELS as defaultModels,
  SCREEN_TEXT_DEFAULTS, SCREEN_TEXT_MAX_SAMPLE_FPS, computeFpsAlignedSampleTiers,
  isHybridScreenTextProvider, cloudKeyProviderFor,
  normalizeScreenTextRegions, boundingScreenTextRegion } from '../shared/screen-text-options.cjs';
import {
  REGION_GRID, applyRegionBrush, replaceRegionAt,
  regionBrushPath, regionsToShadePath, regionsToOutlinePath, regionsCoverageRatio,
} from './screen-text-region-geometry.js';
const languageNames = { auto:'自動判斷', zh:'中文', en:'英文', ja:'日文', ko:'韓文' };
const localModelLabels = {
  'ppocr-v5-gpu': 'PP-OCRv5 + OpenCV 視覺增強（預設・GPU 加速）',
  'ppocr-v5-server': 'PP-OCRv5 Server 高精度版（GPU 加速・165 MB）',
  'ppocr-v5-fast': 'PP-OCRv5 極速單通（GPU 加速）',
};
const customModelOption = '__custom__';
const CLOUD_API_KEY_LINKS = Object.freeze({
  openai: Object.freeze({ label: '取得 OpenAI API Key ↗', url: 'https://platform.openai.com/api-keys' }),
  gemini: Object.freeze({ label: '取得 Google 免費 API Key ↗', url: 'https://aistudio.google.com/app/apikey' }),
});
const defaults = { ...SCREEN_TEXT_DEFAULTS, scope:'clip' };
const REGION_PRESETS = Object.freeze([
  { id: 'bottom-third', label: '底端三分之一', rect: { x: 0, y: 2 / 3, width: 1, height: 1 / 3 } },
  { id: 'bottom-half', label: '底端二分之一', rect: { x: 0, y: 0.5, width: 1, height: 0.5 } },
  { id: 'top-third', label: '頂端三分之一', rect: { x: 0, y: 0, width: 1, height: 1 / 3 } },
  { id: 'full', label: '全螢幕', rect: null },
]);
const FRAME_TEST_LANG_MAP = Object.freeze({
  auto: [],
  zh: ['chi_tra', 'chi_sim'],
  en: ['eng'],
  ja: ['jpn'],
  ko: ['kor'],
});
const MIN_REGION_SPAN = 0.02;
const REGION_HANDLE_NAMES = Object.freeze(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']);


function isActive(job) {
  return job?.status === 'running' || job?.status === 'cancelling';
}

function needsMonitor(job) {
  return isActive(job) || job?.status === 'partial';
}

let monitorModal;
let retrySource;
let pendingPreviewExit;

function rememberSource(job, source) {
  retrySource = { ...source, id:job.id };
  const unsubscribe = onScreenTextSessionChange(snapshot => {
    if (isActive(snapshot) && snapshot.id === job.id) return;
    if (retrySource?.id === job.id) retrySource = null;
    unsubscribe();
  });
}

export function openScreenTextRecognitionDialog(clip, ownsClip, ownsWorkspace = ownsClip) {
  if(openRecognitionReview('screen')) return;
  if (needsMonitor(getScreenTextSession())) {
    openScreenTextMonitorDialog();
    return;
  }
  openSettings({ clip, ownsClip, ownsWorkspace }, { ...defaults, scope: defaultRecognitionRangeMode(State) });
}

function rangeLabel({start, end}, fps, dropFrame) {
  return `In ${secToEncore(start, fps, dropFrame)}　Out ${secToEncore(end, fps, dropFrame)}`;
}

function openSettings(source, settings, failure = '') {
  const { clip, ownsClip, ownsWorkspace } = source;
  const sourceChanged = scope => {
    if (scope === 'clip' && !ownsClip()) return '影片片段已變更，請重新開啟辨識畫面文字。';
    if (!ownsWorkspace()) return '專案已變更，請重新開啟辨識畫面文字。';
    return '';
  };
  const changed = sourceChanged(settings.scope);
  if (changed) { showToast(changed); return; }
  let loading = true, starting = false, testingFrame = false, hasApiKey = {};
  let serverModelStatus = null, serverModelError = '', unsubServerProgress = null;

  const session = openModal('辨識畫面文字', `
    <div class="asr-workspace ocr-workbench">
      <section class="ocr-stage-pane" aria-label="預覽與掃描區域">
        <div class="ocr-stage-head">
          <span class="ocr-section-title">預覽</span>
          <div class="ocr-stage-actions">
            <button type="button" id="ocrCropFrame" class="asr-compact-button">重新擷取畫格</button>
            <button type="button" id="ocrPlan" class="asr-compact-button">取樣估計</button>
          </div>
        </div>
        <div class="ocr-stage-viewport">
          <div id="ocrPreviewPlaceholder" class="ocr-preview-placeholder">正在準備畫面預覽…</div>
          <div class="ocr-region-frame" id="ocrPreviewFrame" tabindex="0" role="group" aria-label="預覽畫面與掃描區域（可用方向鍵微調）" hidden>
            <img id="ocrPreviewImage" draggable="false" alt="來源實際取樣畫格">
            <svg id="ocrRegionOverlay" class="ocr-region-overlay" viewBox="0 0 ${REGION_GRID} ${REGION_GRID}" preserveAspectRatio="none" aria-hidden="true" hidden>
              <path id="ocrRegionShade" class="ocr-region-shade" fill-rule="evenodd"/>
              <path id="ocrRegionOutline" class="ocr-region-outline" vector-effect="non-scaling-stroke"/>
              <path id="ocrRegionBrush" class="ocr-region-brush" vector-effect="non-scaling-stroke"/>
            </svg>
            <div id="ocrRegionHits" class="ocr-region-hits" hidden></div>
            <div id="ocrRegionRect" hidden>${REGION_HANDLE_NAMES.map(h => `<span class="ocr-region-handle" data-handle="${h}"></span>`).join('')}</div>
          </div>
        </div>
        <div class="ocr-preview-scrubber" id="ocrPreviewScrubber" hidden>
          <div class="ocr-preview-scrubber-row">
            <label class="ocr-control-label" for="ocrPreviewSlider">預覽位置</label>
            <input type="range" id="ocrPreviewSlider" class="ocr-preview-slider" min="0" max="1" step="0.04" value="0">
            <output id="ocrPreviewTimeLabel" for="ocrPreviewSlider"></output>
          </div>
          <div class="ocr-preview-scrubber-meta">
            <div class="ocr-preview-step-group" role="group" aria-label="預覽時間微調">
              <button type="button" class="asr-compact-button ocr-preview-step" data-step="-5">−5 秒</button>
              <button type="button" class="asr-compact-button ocr-preview-step" data-step="-1">−1 秒</button>
              <button type="button" class="asr-compact-button ocr-preview-step" data-step="1">+1 秒</button>
              <button type="button" class="asr-compact-button ocr-preview-step" data-step="5">+5 秒</button>
            </div>
          </div>
        </div>
        <div class="ocr-region-bar">
          <span class="ocr-control-label">掃描區域</span>
          <div class="ocr-region-presets" id="ocrRegionPresets" role="group" aria-label="掃描區域快速預設">${REGION_PRESETS.map(p => `<button type="button" class="asr-compact-button ocr-region-preset" data-preset="${p.id}" aria-pressed="false">${p.label}</button>`).join('')}</div>
          <output id="ocrRegionDim" class="ocr-region-dim" aria-live="polite"></output>
        </div>
        <div id="ocrRegionList" class="ocr-region-list" hidden></div>
        <p id="ocrCloudRegionNote" class="asr-helper ocr-cloud-region-note" role="status" hidden></p>
        <div class="ocr-test-bar">
          <button type="button" id="ocrTestFrameBtn" class="ocr-test-frame-btn" disabled>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6M10 3v5.4L5.2 17a2.5 2.5 0 0 0 2.2 3.7h9.2a2.5 2.5 0 0 0 2.2-3.7L14 8.4V3M8.5 14h7"/></svg>
            <span>測試目前影格</span>
          </button>
          <span id="ocrTestMeta" class="ocr-test-meta" hidden></span>
        </div>
        <div id="ocrTestResult" class="ocr-test-result" role="status" aria-live="polite" hidden>
          <pre id="ocrTestText" class="ocr-test-text"></pre>
        </div>
        <p id="ocrPlanInfo" class="asr-helper ocr-plan-info" role="status"></p>
      </section>

      <aside class="ocr-config-pane" aria-label="辨識設定">
        <div class="ocr-config-section">
          <div class="ocr-section-head">
            <span class="ocr-section-title">OCR 引擎</span>
            <span id="ocrEngineStatus" class="ocr-engine-status"><span class="ocr-engine-dot" id="ocrEngineDot" aria-hidden="true"></span><span id="ocrEngineStatusText"></span></span>
          </div>
          <div class="asr-field">
            <label for="ocrProvider">辨識引擎</label>
            <select id="ocrProvider">
              <option value="local">本機離線 OCR（GPU + OpenCV・免金鑰）</option>
              <option value="hybrid-gemini">混合高精度：PP-OCRv5 (Det.) + Gemini (Rec.)</option>
              <option value="hybrid-openai">混合高精度：PP-OCRv5 (Det.) + OpenAI (Rec.)</option>
              <option value="openai">OpenAI（雲端 API）</option>
              <option value="gemini">Google Gemini（雲端 API）</option>
            </select>
          </div>
          <div class="asr-field">
            <label for="ocrModel">視覺模型</label>
            <select id="ocrModel" required></select>
          </div>
          <div id="ocrServerModelRow" class="ocr-server-model-row" hidden>
            <span id="ocrServerModelStatus" class="ocr-server-model-status" role="status">正在檢查高精度模型…</span>
            <button type="button" id="ocrServerModelBtn" class="asr-compact-button" hidden>下載模型</button>
          </div>
          <div id="ocrCustomModelField" class="asr-field" hidden>
            <label for="ocrCustomModel">自訂模型名稱</label>
            <input id="ocrCustomModel" type="text" maxlength="128" autocomplete="off" spellcheck="false" placeholder="輸入供應商提供的模型 ID">
          </div>
          <div class="asr-field">
            <label for="ocrSourceLang">語言</label>
            <select id="ocrSourceLang">${Object.entries(languageNames).map(([code, name]) => `<option value="${code}">${name}</option>`).join('')}</select>
          </div>
          <div id="ocrApiKeyField" class="asr-field">
            <div class="asr-field-heading">
              <label for="ocrApiKey">API 金鑰</label>
              <button type="button" id="ocrApiKeyHelp" class="asr-inline-link" hidden></button>
            </div>
            <div class="ocr-key-input-row">
              <input id="ocrApiKey" type="password" autocomplete="off" spellcheck="false" aria-describedby="ocrKeyStatus" placeholder="首次使用請輸入 API 金鑰…">
              <button type="button" id="ocrSaveKeyBtn" class="asr-compact-button">儲存金鑰</button>
            </div>
            <p id="ocrKeyStatus" class="asr-helper" role="status">正在讀取設定…</p>
          </div>
          <div id="ocrBudgetWrap" class="asr-field" hidden><label for="ocrBudget">本次最多新增的雲端請求</label><input id="ocrBudget" type="number" min="0" step="1" placeholder="不限制；輸入 0 只用快取"></div>
        </div>

        <div class="ocr-config-section">
          <span class="ocr-section-title">掃描</span>
          <div class="asr-field">
            <label for="ocrScope">時間範圍</label>
            <select id="ocrScope" aria-describedby="ocrScopeSummary ocrScopeDefault ocrScopeError">
              <option value="clip">目前片段</option>
              <option value="all">整個時間軸（全片）</option>
              <option value="export">輸出 In／Out 範圍</option>
            </select>
            <div id="ocrScopeSummary" class="asr-helper" role="status">
              <strong id="ocrScopeSource"></strong><span id="ocrScopeRange"></span>
            </div>
            <p id="ocrScopeDefault" class="asr-helper" hidden></p>
            <p id="ocrScopeError" class="asr-field-error" role="alert" hidden></p>
          </div>
          <div class="asr-field">
            <div class="asr-field-heading ocr-fps-heading">
              <label for="ocrSampleFps">每秒影格數 (FPS)</label>
              <div class="ocr-fps-presets" id="ocrSamplePresets" role="group" aria-label="依 FPS 快速切換取樣檔位">
                <button type="button" class="asr-compact-button ocr-fps-preset" data-tier="max"></button>
                <button type="button" class="asr-compact-button ocr-fps-preset" data-tier="mid"></button>
                <button type="button" class="asr-compact-button ocr-fps-preset" data-tier="min"></button>
              </div>
            </div>
            <input id="ocrSampleFps" type="number" min="0.1" max="${SCREEN_TEXT_MAX_SAMPLE_FPS}" step="any" required value="${settings.sampleFps}" aria-describedby="ocrSampleFpsHint">
            <p id="ocrSampleFpsHint" class="asr-helper"></p>
          </div>
          <div class="asr-field">
            <label for="ocrFrameWidth">送出畫面寬度</label>
            <select id="ocrFrameWidth"><option value="960">960 px</option><option value="1024">1024 px</option><option value="1280">1280 px</option><option value="1440">1440 px</option><option value="1920">1920 px（最高，不放大原片）</option></select>
          </div>
        </div>

        <div class="ocr-config-section">
          <span class="ocr-section-title">選項與後處理</span>
          <label class="asr-checkbox-label"><input id="ocrSmartAccuracy" type="checkbox">智慧精準辨識（補查變化畫面與短字卡）</label>
          <div class="ocr-two-col">
            <div class="asr-field"><label for="ocrContentMode">內容模式</label><select id="ocrContentMode"><option value="faithful">忠實抄錄原文</option><option value="variety">綜藝動態字卡</option></select></div>
            <div class="asr-field"><label for="ocrResultMode">結果處理</label><select id="ocrResultMode"><option value="apply">直接加入新字幕軌</option><option value="review">先複核，再加入新軌</option><option value="trial">試掃 20 秒先看候選</option></select></div>
          </div>
          <p id="ocrError" class="asr-field-error" role="alert"${failure ? '' : ' hidden'}>${escapeHTML(failure)}</p>
        </div>
      </aside>
    </div>`, [
    { label: '取消', id: 'ocrCancel', act: () => session.close() },
    { label: '開始辨識', id: 'ocrStart', primary: true, act: start },
  ], { width: '1080px', closeOnBackdrop: false,
    onDismiss:()=>{clearKey();cancelPlan();unsubServerProgress?.();unsubServerProgress=null;},
    onReplaced:()=>{clearKey();cancelPlan();unsubServerProgress?.();unsubServerProgress=null;} });

  const rate = $('ocrSampleFps'), provider = $('ocrProvider'), model = $('ocrModel');
  const customModel = $('ocrCustomModel'), customModelField = $('ocrCustomModelField');
  const language = $('ocrSourceLang'), width = $('ocrFrameWidth'), smart = $('ocrSmartAccuracy'), apiKey = $('ocrApiKey');
  const scope = $('ocrScope');
  const error = $('ocrError');
  const modelDrafts = {};
  let activePlanFps = clip?.fps || State.fps || 24;
  const samplePresetButtons = [...document.querySelectorAll('#ocrSamplePresets .ocr-fps-preset')];
  const sampleFpsHint = $('ocrSampleFpsHint');
  function updateSampleFpsTiers() {
    const tiers = computeFpsAlignedSampleTiers(activePlanFps);
    const current = rate.valueAsNumber;
    let matchedTier = null;
    for (const btn of samplePresetButtons) {
      const spec = tiers[btn.dataset.tier];
      if (!spec) continue;
      btn.textContent = spec.label;
      btn.dataset.fpsValue = String(spec.value);
      btn.disabled = loading || starting;
      const active = Number.isFinite(current) && Math.abs(current - spec.value) < 0.015;
      btn.setAttribute('aria-pressed', String(active));
      if (active) matchedTier = spec.tier;
    }
    if (!sampleFpsHint) return;
    if (matchedTier === 'max') {
      sampleFpsHint.textContent = `逐格對齊（${tiers.nominalFps} FPS）：時間碼精準貼齊硬字幕格。`;
    } else if (matchedTier === 'mid') {
      sampleFpsHint.textContent = `半格率（${tiers.nominalFps} FPS ÷ 2）：每 2 格取樣，兼顧速度與 ±1 格精度。`;
    } else if (matchedTier === 'min') {
      sampleFpsHint.textContent = `快速初掃（每秒 ${tiers.min.value} 張）：適合長片快速抓字稿。`;
    } else if (Number.isFinite(current) && current > 0) {
      const stride = tiers.exactFps / current;
      const roundedStride = Math.round(stride);
      if (roundedStride >= 1 && Math.abs(stride - roundedStride) < 0.02) {
        sampleFpsHint.textContent = `已對齊 ${tiers.nominalFps} FPS（每 ${roundedStride} 格取樣 1 張）。`;
      } else {
        sampleFpsHint.textContent = `目前未整除 ${tiers.nominalFps} FPS，點 MAX／MID 可精準對齊影格時碼。`;
      }
    } else {
      sampleFpsHint.textContent = '';
    }
  }
  samplePresetButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      if (loading || starting || !btn.dataset.fpsValue) return;
      rate.value = btn.dataset.fpsValue;
      rate.setCustomValidity('');
      clearEstimateAndTest();
      updateSampleFpsTiers();
    });
  });
  rate.addEventListener('input', updateSampleFpsTiers);
  let planning=null,drawOnImage=false,previewPlan=null,currentPreviewTarget=null,scrubTimer=null,scrubWork=null,scrubPendingExit=null,testWork=null,testPendingExit=null,press=null;
  let selectedRegions=[],activeRegionIndex=0;
  const regionList=$('ocrRegionList');
  const previewFrame=$('ocrPreviewFrame'),previewPlaceholder=$('ocrPreviewPlaceholder'),rectEl=$('ocrRegionRect');
  const regionOverlay=$('ocrRegionOverlay'),regionShade=$('ocrRegionShade'),regionOutline=$('ocrRegionOutline'),regionBrush=$('ocrRegionBrush');
  const regionHits=$('ocrRegionHits');
  const previewScrubber=$('ocrPreviewScrubber'),previewSlider=$('ocrPreviewSlider'),previewTimeLabel=$('ocrPreviewTimeLabel');
  const regionPresetButtons=[...document.querySelectorAll('#ocrRegionPresets .ocr-region-preset')];
  const regionDim=$('ocrRegionDim'),testFrameBtn=$('ocrTestFrameBtn'),testMeta=$('ocrTestMeta'),testResult=$('ocrTestResult'),testText=$('ocrTestText');
  function referenceDimensions(){
    const cw=Number(clip?.videoWidth||clip?.width),ch=Number(clip?.videoHeight||clip?.height);
    if(Number.isFinite(cw)&&cw>0&&Number.isFinite(ch)&&ch>0)return{width:Math.round(cw),height:Math.round(ch)};
    const canvas=projectCanvasSize(State);
    if(canvas?.width>0&&canvas?.height>0)return canvas;
    const nw=Number($('ocrPreviewImage')?.naturalWidth),nh=Number($('ocrPreviewImage')?.naturalHeight);
    if(nw>0&&nh>0)return{width:nw,height:nh};
    return{width:1920,height:1080};
  }
  function liveVisualRegions(){
    if(press){
      if(press.mode==='move'||press.mode==='resize'){
        if(!press.preview)return selectedRegions;
        return selectedRegions.map((r,i)=>i===press.regionIndex?press.preview:r);
      }
      if(press.brushRect){
        return applyRegionBrush(selectedRegions,press.mode,press.brushRect)||[];
      }
    }
    return selectedRegions;
  }
  function renderRegionListChips(){
    if(!regionList)return;
    const showList=selectedRegions.length>1;
    regionList.hidden=!showList;
    if(!showList){regionList.innerHTML='';return;}
    const disabledAttr=loading||starting?' disabled':'';
    regionList.innerHTML=selectedRegions.map((_,i)=>`<span class="ocr-region-chip${i===activeRegionIndex?' is-active':''}" data-index="${i}"><button type="button" class="ocr-region-chip-select" data-index="${i}" aria-pressed="${i===activeRegionIndex}"${disabledAttr}>區域 ${i+1}</button><button type="button" class="ocr-region-chip-remove" data-remove="${i}" aria-label="移除區域 ${i+1}"${disabledAttr}>×</button></span>`).join('');
  }
  function renderRegionHits(){
    if(!regionHits)return;
    const showHits=drawOnImage&&!press&&selectedRegions.length>1;
    regionHits.hidden=!showHits;
    if(!showHits){regionHits.innerHTML='';return;}
    regionHits.innerHTML=selectedRegions.map((r,i)=>{
      if(i===activeRegionIndex)return '';
      return `<div class="ocr-region-hit" data-index="${i}" style="left:${r.x*100}%;top:${r.y*100}%;width:${r.width*100}%;height:${r.height*100}%"></div>`;
    }).join('');
  }
  function updateRegionMeta(){
    const visual=liveVisualRegions();
    const dims=referenceDimensions();
    if(regionDim){
      if(visual.length===0){
        regionDim.textContent=`${dims.width}×${dims.height}（全螢幕）`;
      }else if(visual.length===1){
        const rect=visual[0];
        const px=Math.round(rect.x*dims.width),py=Math.round(rect.y*dims.height);
        const pw=Math.max(1,Math.round(rect.width*dims.width)),ph=Math.max(1,Math.round(rect.height*dims.height));
        regionDim.textContent=`${pw}×${ph} (${px}, ${py})`;
      }else{
        const pct=Math.max(1,Math.round(regionsCoverageRatio(visual)*100));
        regionDim.textContent=`已選 ${visual.length} 個區域 · 涵蓋 ${pct}%`;
      }
    }
    const cloudRegionNote = $('ocrCloudRegionNote');
    if (cloudRegionNote) {
      const pureCloud = provider.value === 'openai' || provider.value === 'gemini';
      const showCloudRegionWarn = pureCloud && visual.length > 1;
      cloudRegionNote.hidden = !showCloudRegionWarn;
      cloudRegionNote.textContent = showCloudRegionWarn
        ? '純雲端引擎僅裁切單一外接矩形，多區域或排除遮罩將掃描外接大框；如需精準遮罩請改用「本機離線」或「混合高精度」。'
        : '';
    }
    for(const btn of regionPresetButtons){
      const spec=REGION_PRESETS.find(item=>item.id===btn.dataset.preset);
      if(!spec)continue;
      const matched=!spec.rect
        ? visual.length===0
        : Boolean(visual.length===1
          && Math.abs(visual[0].x-spec.rect.x)<0.008
          && Math.abs(visual[0].y-spec.rect.y)<0.008
          && Math.abs(visual[0].width-spec.rect.width)<0.008
          && Math.abs(visual[0].height-spec.rect.height)<0.008);
      btn.setAttribute('aria-pressed',String(matched));
      btn.disabled=loading||starting;
    }
  }
  function updateTestButtonState(){
    if(!testFrameBtn)return;
    const ready=Boolean(drawOnImage&&(currentPreviewTarget?.path||$('ocrPreviewImage')?.src));
    testFrameBtn.disabled=loading||starting||testingFrame||!ready;
    testFrameBtn.classList.toggle('is-busy',testingFrame);
  }
  function clearTestResult(){
    if(testResult){
      testResult.hidden=true;
      testResult.classList.remove('is-error','is-empty','is-loading');
    }
    if(testText)testText.textContent='';
    if(testMeta){testMeta.textContent='';testMeta.hidden=true;}
  }
  function cancelTestFrame(){
    const work=testWork;testWork=null;
    testingFrame=false;
    if(work?.id){
      if(work.kind==='local')void window.subtool.cancelScreenText?.(work.id).catch(()=>{});
      else if(work.kind==='frame')void window.subtool.cancelFrameText?.(work.id).catch(()=>{});
    }
    updateTestButtonState();
    return testPendingExit;
  }
  function draw(){
    const visual=liveVisualRegions();
    const brushMode=press&&(press.mode==='replace'||press.mode==='add'||press.mode==='subtract')?press.mode:null;
    const brushRect=brushMode?press.brushRect:null;
    if(regionOverlay){
      const hasOverlay=drawOnImage&&(visual.length>0||Boolean(brushRect));
      regionOverlay.toggleAttribute('hidden',!hasOverlay);
      if(hasOverlay){
        regionShade?.setAttribute('d',regionsToShadePath(visual));
        regionOutline?.setAttribute('d',regionsToOutlinePath(visual));
        if(regionBrush){
          regionBrush.setAttribute('d',brushRect?regionBrushPath(brushRect):'');
          regionBrush.classList.toggle('is-subtract',brushMode==='subtract');
          regionBrush.classList.toggle('is-add',brushMode==='add');
        }
      }
    }
    if(rectEl){
      const box=brushRect&&brushMode==='replace'
        ? brushRect
        : (press&&(press.mode==='move'||press.mode==='resize')
          ? press.preview
          : (!brushMode&&visual.length>0?visual[Math.min(activeRegionIndex,visual.length-1)]:null));
      rectEl.hidden=!drawOnImage||!box;
      if(box){
        Object.assign(rectEl.style,{
          left:box.x*100+'%',
          top:box.y*100+'%',
          width:Math.max(0.2,box.width*100)+'%',
          height:Math.max(0.2,box.height*100)+'%',
        });
      }
    }
    renderRegionHits();
    updateRegionMeta();
  }
  const updateRegion=()=>{
    renderRegionListChips();
    previewFrame?.classList.toggle('is-croppable',drawOnImage);
    previewFrame?.classList.toggle('is-drawing',Boolean(press&&(press.mode==='replace'||press.mode==='add'||press.mode==='subtract')));
    draw();
    updateTestButtonState();
  };
  function setRegions(nextList, focusIdx=null){
    const cleaned=Array.isArray(nextList)?nextList.filter(Boolean).map(r=>({x:r.x,y:r.y,width:r.width,height:r.height})):[];
    selectedRegions=cleaned;
    activeRegionIndex=cleaned.length
      ? Math.max(0,Math.min(cleaned.length-1,focusIdx??activeRegionIndex))
      : 0;
    clearTestResult();
    updateRegion();
  }
  function getRegionPayload(){
    if(selectedRegions.length===0)return {region:undefined,regions:undefined};
    for(const r of selectedRegions){
      if(![r.x,r.y,r.width,r.height].every(Number.isFinite)||r.x<0||r.y<0||r.width<=0||r.height<=0||r.x+r.width>1.000001||r.y+r.height>1.000001){
        throw new Error('辨識區域的寬高須大於零，且四邊都在畫面內。');
      }
    }
    const clamped=selectedRegions.map(r=>({x:r.x,y:r.y,width:Math.min(1-r.x,r.width),height:Math.min(1-r.y,r.height)}));
    if(clamped.length===1)return {region:clamped[0],regions:undefined};
    return {region:boundingScreenTextRegion(clamped),regions:clamped};
  }
  function clearScrubTimer(){if(scrubTimer!==null){clearTimeout(scrubTimer);scrubTimer=null;}}
  function cancelScrub(){
    clearScrubTimer();
    const work=scrubWork;scrubWork=null;
    if(work?.id)void window.subtool.cancelScreenText?.(work.id).catch(()=>{});
    return scrubPendingExit;
  }
  function cancelPlan(){
    cancelScrub();
    cancelTestFrame();
    const work=planning;planning=null;
    if(work?.id)void window.subtool.cancelScreenText?.(work.id).catch(()=>{});
    return pendingPreviewExit;
  }
  function clearEstimateAndTest(){
    const work=planning;
    if(work?.id){planning=null;void window.subtool.cancelScreenText?.(work.id).catch(()=>{});}
    cancelTestFrame();
    clearTestResult();
    $('ocrPlanInfo').textContent='';
  }
  function setPlaceholder(message){
    if(!previewPlaceholder)return;
    previewPlaceholder.textContent=message;
    previewPlaceholder.hidden=!previewFrame.hidden;
  }
  function invalidatePreview(placeholderText='點選「重新擷取畫格」載入預覽畫面。'){
    cancelPlan();press=null;drawOnImage=false;previewPlan=null;currentPreviewTarget=null;
    previewFrame.hidden=true;previewScrubber.hidden=true;$('ocrPlanInfo').textContent='';
    clearTestResult();
    setPlaceholder(placeholderText);
    updateRegion();
  }
  function resolvePreviewTarget(plan, timelineTime){
    const windows=plan?.windows||[];
    if(!windows.length)return null;
    const clamped=Math.max(plan.range.start,Math.min(plan.range.end,timelineTime));
    let best=null,bestDistance=Infinity;
    for(const item of windows){
      const pl=item.placement;
      const inT=Number.isFinite(pl?.in)?pl.in:(Number.isFinite(item.start)?item.start:0);
      const outT=Number.isFinite(pl?.out)?pl.out:(Number.isFinite(item.end)?item.end:inT);
      const speed=Number.isFinite(pl?.speed)&&pl.speed>0?pl.speed:1;
      const span=Math.max(0,(outT-inT)/speed);
      const tlStart=Number.isFinite(pl?.offset)?pl.offset:plan.range.start;
      const tlEnd=tlStart+span;
      const dist=clamped<tlStart?tlStart-clamped:(clamped>tlEnd?clamped-tlEnd:0);
      if(dist<bestDistance){
        bestDistance=dist;
        const local=Math.max(0,Math.min(span,clamped-tlStart));
        const rawSource=pl?.reverse?(outT-local*speed):(inT+local*speed);
        const srcMin=Number.isFinite(item.start)?item.start:inT;
        const srcMax=Number.isFinite(item.end)?item.end:outT;
        const sourceTime=Math.max(srcMin,Math.min(srcMax,rawSource));
        best={path:item.path,sourceTime,timelineTime:clamped};
        if(dist===0)break;
      }
    }
    return best;
  }
  function syncSliderDisplay(plan, timelineTime){
    if(!plan||!previewSlider)return;
    const min=plan.range.start,max=plan.range.end;
    const value=Math.max(min,Math.min(max,Number.isFinite(timelineTime)?timelineTime:min));
    const fps=plan.fps||State.fps||24;
    previewSlider.min=String(min);
    previewSlider.max=String(max);
    previewSlider.step=String(Math.max(0.01,1/fps));
    previewSlider.value=String(value);
    previewSlider.style.setProperty('--attr-min',String(min));
    previewSlider.style.setProperty('--attr-max',String(max));
    previewSlider.style.setProperty('--control-value',String(value));
    const tc=secToEncore(value,fps,!!plan.dropFrame);
    previewSlider.setAttribute('aria-valuetext',`${tc}（${value.toFixed(2)} 秒）`);
    if(previewTimeLabel)previewTimeLabel.textContent=tc;
  }
  async function scrubPreviewFrame(timelineTime, { announceDragHint=false } = {}){
    if(loading||starting||!previewPlan||!window.subtool.previewScreenTextFrame)return;
    const target=resolvePreviewTarget(previewPlan,timelineTime);
    if(!target?.path)return;
    syncSliderDisplay(previewPlan,target.timelineTime);
    cancelTestFrame();clearTestResult();
    const previous=cancelScrub();
    const work={id:crypto.randomUUID()};scrubWork=work;
    const info=$('ocrPlanInfo');
    try{
      if(previous)await previous;
      if(scrubWork!==work||!session.isCurrent()||!ownsWorkspace())return;
      const responsePromise=window.subtool.previewScreenTextFrame({
        requestId:work.id,path:target.path,time:target.sourceTime,
        frameWidth:Math.min(Number(width.value)||960,960),
      });
      const exited=responsePromise.then(()=>{},()=>{});
      scrubPendingExit=exited;
      let response;
      try{response=await responsePromise;}finally{if(scrubPendingExit===exited)scrubPendingExit=null;}
      if(scrubWork!==work||!session.isCurrent()||!ownsWorkspace())return;
      if(response?.previewJpeg){
        drawOnImage=true;
        currentPreviewTarget=target;
        previewFrame.hidden=false;
        if(previewPlaceholder)previewPlaceholder.hidden=true;
        $('ocrPreviewImage').src='data:image/jpeg;base64,'+response.previewJpeg;
        previewScrubber.hidden=!(previewPlan.range.end>previewPlan.range.start);
        if(announceDragHint){
          info.textContent=`來源時間 ${target.sourceTime.toFixed(2)} 秒`;
        }
        updateRegion();draw();
      }
    }catch(e){
      if(scrubWork===work&&session.isCurrent()&&!/已取消/.test(e?.message||'')){
        info.textContent=e.message;
        if(previewFrame.hidden)setPlaceholder(e.message||'無法擷取預覽畫格');
      }
    }finally{if(scrubWork===work)scrubWork=null;}
  }
  const ocrRequest=()=>({provider:provider.value,model:model.value===customModelOption?customModel.value.trim():model.value,
    sourceLang:language.value,samplesPerSecond:rate.valueAsNumber,frameWidth:Number(width.value),smartAccuracy:smart.checked,
    contentMode:$('ocrContentMode').value});
  async function preview(drawRegion, { silentHint=false } = {}){
    if(loading||starting)return;
    const previous=cancelPlan(),info=$('ocrPlanInfo');
    if(drawRegion && window.subtool.previewScreenTextFrame){
      const work={};planning=work;
      if(!silentHint)info.textContent='正在擷取預覽畫格…';
      if(previewFrame.hidden)setPlaceholder('正在擷取預覽畫格…');
      try{
        if(previous)await previous;
        if(planning!==work||!session.isCurrent()||!ownsWorkspace())return;
        const plan=$('ocrResultMode').value==='trial'?screenTextTrialPlan(clip,scope.value):getScreenTextPlan(clip,scope.value);
        previewPlan=plan;
        const cursor=Media.displayTime?.();
        const initialTime=Number.isFinite(cursor)&&cursor>=plan.range.start&&cursor<=plan.range.end
          ? cursor
          : Math.min(plan.range.end,plan.range.start+Math.min(1.5,(plan.range.end-plan.range.start)*0.5));
        planning=null;
        await scrubPreviewFrame(initialTime,{announceDragHint:!silentHint});
        if(silentHint&&session.isCurrent()&&info.textContent==='正在擷取預覽畫格…')info.textContent='';
      }catch(e){
        if(planning===work&&session.isCurrent()){
          info.textContent=e.message;
          if(previewFrame.hidden)setPlaceholder(e.message||'無法擷取預覽畫格');
        }
      }finally{if(planning===work)planning=null;}
      return;
    }
    if(!window.subtool.planScreenText){info.textContent='目前的桌面版本無法提供本機預覽。';return;}
    const work={};planning=work;info.textContent='正在本機擷取與計算…';
    if(previewFrame.hidden)setPlaceholder('正在擷取預覽畫格…');
    try{
      if(previous)await previous;
      if(planning!==work||!session.isCurrent()||!ownsWorkspace())return;
      const plan=$('ocrResultMode').value==='trial'?screenTextTrialPlan(clip,scope.value):getScreenTextPlan(clip,scope.value);
      const regionPayload=drawRegion?{}:getRegionPayload();const totals={};
      let previewImage=null,previewTime=null,previewWin=null;
      for(const item of (drawRegion?plan.windows.slice(0,1):plan.windows)){
        work.id=crypto.randomUUID();
        const responsePromise=window.subtool.planScreenText({requestId:work.id,path:item.path,start:item.start,end:item.end,...ocrRequest(),...(regionPayload.region?{region:regionPayload.region}:{}),...(regionPayload.regions?{regions:regionPayload.regions}:{})});
        const exited=responsePromise.then(()=>{},()=>{});
        pendingPreviewExit=exited;
        let response;
        try{response=await responsePromise;}finally{if(pendingPreviewExit===exited)pendingPreviewExit=null;}
        if(planning!==work||!session.isCurrent()||!ownsWorkspace())return;
        Object.assign(totals,combineScreenTextMetrics(totals,response.metrics));
        if(!previewImage&&response.previewJpeg){previewImage=response.previewJpeg;previewTime=response.previewTime;previewWin=item;}
      }
      drawOnImage=Boolean(previewImage);
      previewPlan=plan;
      previewFrame.hidden=!previewImage;
      if(previewImage){
        if(previewPlaceholder)previewPlaceholder.hidden=true;
        $('ocrPreviewImage').src='data:image/jpeg;base64,'+previewImage;
        if(previewWin?.path&&Number.isFinite(previewTime)){
          currentPreviewTarget={path:previewWin.path,sourceTime:previewTime,timelineTime:plan.range.start};
        }
      }else{
        setPlaceholder('找不到可顯示的預覽畫格。');
      }
      const canScrub=Boolean(previewImage && window.subtool.previewScreenTextFrame && plan.range.end>plan.range.start);
      previewScrubber.hidden=!canScrub;
      if(canScrub){
        const firstWin=plan.windows[0];
        const firstOffset=Number.isFinite(firstWin?.placement?.offset)?firstWin.placement.offset:plan.range.start;
        const firstIn=Number.isFinite(firstWin?.placement?.in)?firstWin.placement.in:(Number.isFinite(firstWin?.start)?firstWin.start:0);
        const speed=Number.isFinite(firstWin?.placement?.speed)&&firstWin.placement.speed>0?firstWin.placement.speed:1;
        const initialTl=Number.isFinite(previewTime)
          ? Math.max(plan.range.start,Math.min(plan.range.end,firstOffset+Math.max(0,(previewTime-firstIn)/speed)))
          : plan.range.start;
        syncSliderDisplay(plan,initialTl);
      }
      info.textContent=(drawRegion
        ? '在畫面上拖曳框選區域，或透過掃描區域預設按鈕快速套用。'
        : screenTextPlanLabel(totals) + (provider.value === 'local'
          ? '。全程本機離線運算，免雲端費用。'
          : (isHybridScreenTextProvider(provider.value)
            ? '。混合模式僅針對偵測到的文字條送雲端辨識，大幅節省用量。'
            : '。尚未送雲端，實際費用依供應商計費。')))
        +(Number.isFinite(previewTime)?' 來源 '+previewTime.toFixed(2)+' 秒':'');
      updateRegion();draw();
    }catch(e){if(planning===work&&session.isCurrent())info.textContent=e.message;}
    finally{if(planning===work)planning=null;}
  }
  async function cropPreviewImagePngBase64(regionPayload){
    const image=$('ocrPreviewImage');
    const srcW=image?.naturalWidth||image?.width||0;
    const srcH=image?.naturalHeight||image?.height||0;
    if(!(srcW>0&&srcH>0))throw new Error('預覽圖片尚未載入完成。');
    const outer=regionPayload?.region;
    const list=regionPayload?.regions?.length?regionPayload.regions:(outer?[outer]:null);
    const bx=outer?Math.max(0,Math.floor(outer.x*srcW)):0;
    const by=outer?Math.max(0,Math.floor(outer.y*srcH)):0;
    const bw=outer?Math.max(1,Math.min(srcW-bx,Math.round(outer.width*srcW))):srcW;
    const bh=outer?Math.max(1,Math.min(srcH-by,Math.round(outer.height*srcH))):srcH;
    const canvas=document.createElement('canvas');
    canvas.width=bw;canvas.height=bh;
    const ctx=canvas.getContext('2d');
    if(!ctx)throw new Error('無法建立單格測試畫布。');
    if(!list||list.length<=1){
      ctx.drawImage(image,bx,by,bw,bh,0,0,bw,bh);
    }else{
      ctx.fillStyle='#000000';
      ctx.fillRect(0,0,bw,bh);
      for(const r of list){
        const rx=Math.max(0,Math.floor(r.x*srcW));
        const ry=Math.max(0,Math.floor(r.y*srcH));
        const rw=Math.max(1,Math.min(srcW-rx,Math.round(r.width*srcW)));
        const rh=Math.max(1,Math.min(srcH-ry,Math.round(r.height*srcH)));
        ctx.drawImage(image,rx,ry,rw,rh,rx-bx,ry-by,rw,rh);
      }
    }
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    if(!blob)throw new Error('無法編碼單格測試 PNG 圖片。');
    return bytesToB64(new Uint8Array(await blob.arrayBuffer()));
  }
  async function runTestCurrentFrame(){
    if(loading||starting||testingFrame)return;
    let regionPayload;
    try{regionPayload=getRegionPayload();}catch(err){
      testResult.hidden=false;
      testResult.classList.remove('is-loading','is-empty');
      testResult.classList.add('is-error');
      testText.textContent=err.message;
      return;
    }
    const target=currentPreviewTarget||(previewPlan?resolvePreviewTarget(previewPlan,previewSlider.valueAsNumber):null);
    const isPureCloud=provider.value==='openai'||provider.value==='gemini';
    const isHybrid=isHybridScreenTextProvider(provider.value);
    const useCloudFramePipeline=Boolean(isPureCloud&&window.subtool.recognizeFrameText);
    const useLocalPipeline=Boolean(!useCloudFramePipeline&&window.subtool.testScreenTextFrame&&target?.path);
    const useFallbackFrame=Boolean(!useCloudFramePipeline&&!useLocalPipeline&&window.subtool.recognizeFrameText);
    if(!useCloudFramePipeline&&!useLocalPipeline&&!useFallbackFrame){
      testResult.hidden=false;
      testResult.classList.remove('is-loading','is-empty');
      testResult.classList.add('is-error');
      testText.textContent='目前的桌面版本不支援單格文字測試。';
      return;
    }
    const chosenModel=provider.value==='local'
      ? model.value
      : (model.value===customModelOption?customModel.value.trim():model.value);
    const needsCloudAuth=useCloudFramePipeline||(useLocalPipeline&&isHybrid);
    if(needsCloudAuth&&model.value===customModelOption&&!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(chosenModel)){
      const msg='請輸入有效的視覺模型名稱。';
      error.textContent=msg;
      error.hidden=false;
      testResult.hidden=false;
      testResult.classList.remove('is-loading','is-empty');
      testResult.classList.add('is-error');
      testText.textContent=msg;
      customModel.focus();
      return;
    }
    if(needsCloudAuth){
      const keyProv=cloudKeyProviderFor(provider.value);
      const rawKey=apiKey.value.trim();
      if(!rawKey&&!(keyProv&&hasApiKey[keyProv])){
        const msg='請填入此供應商的 API 金鑰。';
        error.textContent=msg;
        error.hidden=false;
        testResult.hidden=false;
        testResult.classList.remove('is-loading','is-empty');
        testResult.classList.add('is-error');
        testText.textContent=msg;
        apiKey.focus();
        return;
      }
      error.hidden=true;
    }
    const previous=cancelTestFrame();
    const work={id:crypto.randomUUID(),kind:useLocalPipeline?'local':'frame'};
    testWork=work;
    testingFrame=true;
    updateTestButtonState();
    testResult.hidden=false;
    testResult.classList.remove('is-error','is-empty');
    testResult.classList.add('is-loading');
    testText.textContent='正在測試目前影格的文字辨識…';
    if(testMeta){testMeta.textContent='';testMeta.hidden=true;}
    try{
      if(previous)await previous;
      if(testWork!==work||!session.isCurrent()||!ownsWorkspace())return;
      const startedAt=Date.now();
      if(needsCloudAuth){
        const rawKey=apiKey.value.trim();
        const keyProv=cloudKeyProviderFor(provider.value);
        const persistModel=chosenModel||defaultModels[provider.value];
        if(rawKey){
          if(!window.subtool.saveScreenTextSettings){
            throw new Error('目前的桌面版本不支援儲存 API 金鑰。');
          }
          const saved=await window.subtool.saveScreenTextSettings({
            provider:provider.value,
            ...(keyProv?{keyProvider:keyProv}:{}),
            model:persistModel,
            sourceLang:language.value,
            sampleFps:Number.isFinite(rate.valueAsNumber)?rate.valueAsNumber:defaults.sampleFps,
            frameWidth:Number(width.value)||defaults.frameWidth,
            smartAccuracy:smart.checked,
            contentMode:$('ocrContentMode').value,
            region:regionPayload.region??null,
            ...(regionPayload.regions?.length?{regions:regionPayload.regions}:{}),
            apiKey:rawKey,
          });
          clearKey();
          if(testWork!==work||!session.isCurrent()||!ownsWorkspace())return;
          hasApiKey=saved?.hasApiKey||(keyProv?{...hasApiKey,[keyProv]:true}:hasApiKey);
          updateKeyStatus();
        }else if(!(keyProv&&hasApiKey[keyProv])){
          const msg='請填入此供應商的 API 金鑰。';
          error.textContent=msg;
          error.hidden=false;
          testResult.classList.remove('is-loading','is-empty');
          testResult.classList.add('is-error');
          testText.textContent=msg;
          apiKey.focus();
          return;
        }
      }
      let response;
      if(useLocalPipeline){
        const testModel = provider.value === 'local'
          ? model.value
          : (isHybrid
            ? (chosenModel || defaultModels[provider.value])
            : defaultModels.local);
        const req=window.subtool.testScreenTextFrame({
          requestId:work.id,
          path:target.path,
          time:target.sourceTime,
          frameWidth:Number(width.value)||defaults.frameWidth,
          sourceLang:language.value,
          ...(isHybrid ? { provider: provider.value } : {}),
          model:testModel,
          smartAccuracy:smart.checked,
          contentMode:$('ocrContentMode').value,
          ...(regionPayload.region?{region:regionPayload.region}:{}),
          ...(regionPayload.regions?{regions:regionPayload.regions}:{}),
        });
        const exited=req.then(()=>{},()=>{});
        testPendingExit=exited;
        try{response=await req;}finally{if(testPendingExit===exited)testPendingExit=null;}
      }else{
        const pngBase64=await cropPreviewImagePngBase64(regionPayload);
        if(testWork!==work||!session.isCurrent()||!ownsWorkspace())return;
        const languages=FRAME_TEST_LANG_MAP[language.value]||[];
        const frameReqPayload = useCloudFramePipeline
          ? { pngBase64, requestId: work.id, languages, provider: provider.value, model: chosenModel || defaultModels[provider.value] }
          : { pngBase64, requestId: work.id, languages, model: provider.value === 'local' ? model.value : defaultModels.local };
        const req=window.subtool.recognizeFrameText(frameReqPayload);
        const exited=req.then(()=>{},()=>{});
        testPendingExit=exited;
        try{response=await req;}finally{if(testPendingExit===exited)testPendingExit=null;}
      }
      if(testWork!==work||!session.isCurrent()||!ownsWorkspace())return;
      const recognized=(response?.text||'').trim();
      const elapsedMs=Number.isFinite(response?.elapsedMs)?response.elapsedMs:Math.max(1,Date.now()-startedAt);
      testResult.classList.remove('is-loading','is-error','is-empty');
      if(recognized){
        testText.textContent=recognized;
      }else{
        testResult.classList.add('is-empty');
        testText.textContent='此畫格的掃描區域內未偵測到文字，請微調預覽位置或調整掃描區域。';
      }
      if(testMeta){
        const rawBackend = String(response?.backend || '').trim();
        const engineTag = useCloudFramePipeline
          ? `${provider.value === 'openai' ? 'OpenAI' : 'Google Gemini'} (${chosenModel || defaultModels[provider.value]})`
          : (isHybrid
            ? (rawBackend || '混合高精度')
            : (rawBackend ? (/^PP-OCRv5\b/i.test(rawBackend) ? rawBackend : `PP-OCRv5 (${rawBackend})`) : '本機單格測試'));
        const cloudNote = !useCloudFramePipeline && provider.value !== 'local' && !isHybrid ? ' · 以本機預覽驗證框選' : '';
        testMeta.textContent=`${engineTag} · ${elapsedMs} ms${cloudNote}`;
        testMeta.hidden=false;
      }
    }catch(err){
      if(testWork===work&&session.isCurrent()&&!/已取消/.test(err?.message||'')){
        testResult.classList.remove('is-loading','is-empty');
        testResult.classList.add('is-error');
        testText.textContent=err?.message||'單格文字測試失敗。';
      }
    }finally{
      if(testWork===work){
        testWork=null;
        testingFrame=false;
        updateTestButtonState();
      }
    }
  }
  $('ocrPlan').onclick=()=>preview(false);
  $('ocrCropFrame').onclick=()=>preview(true);
  if(testFrameBtn)testFrameBtn.onclick=()=>{void runTestCurrentFrame();};
  regionPresetButtons.forEach(btn=>{
    btn.addEventListener('click',e=>{
      if(loading||starting)return;
      const spec=REGION_PRESETS.find(item=>item.id===btn.dataset.preset);
      if(!spec)return;
      clearEstimateAndTest();
      if(!spec.rect){
        setRegions([],0);
        return;
      }
      if(e.altKey){
        setRegions(applyRegionBrush(selectedRegions,'subtract',spec.rect)||[],0);
      }else if(e.shiftKey){
        const next=applyRegionBrush(selectedRegions,'add',spec.rect)||[];
        setRegions(next,Math.max(0,next.length-1));
      }else{
        setRegions([spec.rect],0);
      }
      if(drawOnImage)previewFrame?.focus?.({preventScroll:true});
    });
  });
  if(regionList){
    regionList.addEventListener('click',e=>{
      if(loading||starting)return;
      const removeBtn=e.target?.closest?.('[data-remove]');
      if(removeBtn){
        const idx=Number(removeBtn.dataset.remove);
        if(Number.isInteger(idx)&&idx>=0&&idx<selectedRegions.length){
          clearEstimateAndTest();
          const next=selectedRegions.filter((_,i)=>i!==idx);
          setRegions(next,Math.min(idx,Math.max(0,next.length-1)));
        }
        return;
      }
      const selectBtn=e.target?.closest?.('[data-index]');
      if(selectBtn){
        const idx=Number(selectBtn.dataset.index);
        if(Number.isInteger(idx)&&idx>=0&&idx<selectedRegions.length){
          activeRegionIndex=idx;
          updateRegion();
          if(drawOnImage)previewFrame?.focus?.({preventScroll:true});
        }
      }
    });
  }
  previewSlider.addEventListener('input',()=>{
    if(!previewPlan)return;
    const next=previewSlider.valueAsNumber;
    syncSliderDisplay(previewPlan,next);
    clearScrubTimer();
    scrubTimer=setTimeout(()=>{scrubTimer=null;void scrubPreviewFrame(next,{announceDragHint:true});},90);
  });
  previewSlider.addEventListener('change',()=>{
    if(!previewPlan)return;
    clearScrubTimer();
    void scrubPreviewFrame(previewSlider.valueAsNumber,{announceDragHint:true});
  });
  previewScrubber.querySelectorAll('.ocr-preview-step').forEach(btn=>{
    btn.addEventListener('click',()=>{
      if(!previewPlan)return;
      const delta=Number(btn.dataset.step)||0;
      const next=Math.max(previewPlan.range.start,Math.min(previewPlan.range.end,previewSlider.valueAsNumber+delta));
      clearScrubTimer();
      void scrubPreviewFrame(next,{announceDragHint:true});
    });
  });
  const img=$('ocrPreviewImage');
  const point=event=>{
    const r=img.getBoundingClientRect();
    if(!(r.width>0&&r.height>0))return null;
    return [Math.max(0,Math.min(1,(event.clientX-r.left)/r.width)),Math.max(0,Math.min(1,(event.clientY-r.top)/r.height))];
  };
  const endPress=(targetEl,pointerId)=>{
    if(!press)return;
    if(pointerId!=null&&targetEl?.hasPointerCapture?.(pointerId))targetEl.releasePointerCapture(pointerId);
    press=null;
    updateRegion();
  };
  const startBrushDrag=(e,captureEl)=>{
    const startPoint=point(e);
    if(!startPoint)return false;
    e.preventDefault();
    previewFrame?.focus?.({preventScroll:true});
    const mode=e.altKey?'subtract':(e.shiftKey?'add':'replace');
    press={mode,id:e.pointerId,captureEl,start:startPoint,brushRect:null};
    captureEl.setPointerCapture?.(e.pointerId);
    updateRegion();
    return true;
  };
  const moveBrushDrag=e=>{
    if(!press||(press.mode!=='replace'&&press.mode!=='add'&&press.mode!=='subtract'))return;
    if(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id)return;
    const current=point(e);
    if(!current)return;
    const [x,y]=current,[sx,sy]=press.start;
    const w=Math.abs(x-sx),h=Math.abs(y-sy);
    press.brushRect=(w>=.002||h>=.002)?{x:Math.min(x,sx),y:Math.min(y,sy),width:w,height:h}:null;
    draw();
  };
  const finishBrushDrag=e=>{
    if(!press||(press.mode!=='replace'&&press.mode!=='add'&&press.mode!=='subtract'))return;
    if(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id)return;
    const current=point(e),[sx,sy]=press.start,pid=press.id,mode=press.mode,cap=press.captureEl;
    press=null;
    if(pid!=null&&cap?.hasPointerCapture?.(pid))cap.releasePointerCapture(pid);
    if(!current){updateRegion();return;}
    const [x,y]=current;
    if(Math.abs(x-sx)<.01||Math.abs(y-sy)<.01){updateRegion();return;}
    const dragged={x:Math.min(x,sx),y:Math.min(y,sy),width:Math.abs(x-sx),height:Math.abs(y-sy)};
    const next=applyRegionBrush(selectedRegions,mode,dragged)||[];
    const focusIdx=mode==='add'&&next.length>0?next.length-1:0;
    setRegions(next,focusIdx);
  };
  img.onpointerdown=e=>{
    if(loading||starting||!drawOnImage||(e.button!=null&&e.button!==0)||e.isPrimary===false)return;
    startBrushDrag(e,img);
  };
  img.onpointermove=moveBrushDrag;
  img.onpointerup=finishBrushDrag;
  img.onpointercancel=e=>{if(!press||press.captureEl!==img||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;endPress(img,press.id);};
  img.onlostpointercapture=e=>{if(!press||press.captureEl!==img||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;endPress(img,null);};
  if(regionHits){
    regionHits.onpointerdown=e=>{
      if(loading||starting||!drawOnImage||(e.button!=null&&e.button!==0)||e.isPrimary===false)return;
      if(e.shiftKey||e.altKey){
        e.stopPropagation();
        startBrushDrag(e,regionHits);
        return;
      }
      const hit=e.target?.closest?.('.ocr-region-hit');
      const idx=Number(hit?.dataset?.index);
      if(!Number.isInteger(idx)||idx<0||idx>=selectedRegions.length)return;
      const origin=selectedRegions[idx];
      const startPoint=point(e);
      if(!origin||!startPoint)return;
      activeRegionIndex=idx;
      e.preventDefault();
      e.stopPropagation();
      previewFrame?.focus?.({preventScroll:true});
      press={mode:'move',regionIndex:idx,id:e.pointerId,captureEl:regionHits,start:startPoint,origin:{...origin},preview:{...origin}};
      regionHits.setPointerCapture?.(e.pointerId);
      updateRegion();
    };
    regionHits.onpointermove=e=>{
      if(!press||press.captureEl!==regionHits||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;
      if(press.mode==='add'||press.mode==='subtract'||press.mode==='replace'){moveBrushDrag(e);return;}
      const current=point(e);
      if(!current)return;
      const {origin}=press;
      press.preview={
        x:Math.max(0,Math.min(1-origin.width,origin.x+(current[0]-press.start[0]))),
        y:Math.max(0,Math.min(1-origin.height,origin.y+(current[1]-press.start[1]))),
        width:origin.width,
        height:origin.height,
      };
      draw();
    };
    regionHits.onpointerup=e=>{
      if(!press||press.captureEl!==regionHits||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;
      if(press.mode==='add'||press.mode==='subtract'||press.mode==='replace'){finishBrushDrag(e);return;}
      const nextRect=press.preview,idx=press.regionIndex,pid=press.id;
      press=null;
      if(pid!=null&&regionHits.hasPointerCapture?.(pid))regionHits.releasePointerCapture(pid);
      if(nextRect)setRegions(replaceRegionAt(selectedRegions,idx,nextRect)||[],idx);
      else updateRegion();
    };
    regionHits.onpointercancel=e=>{if(!press||press.captureEl!==regionHits||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;endPress(regionHits,press.id);};
    regionHits.onlostpointercapture=e=>{if(!press||press.captureEl!==regionHits||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;endPress(regionHits,null);};
  }
  rectEl.onpointerdown=e=>{
    if(loading||starting||!drawOnImage||selectedRegions.length===0||(e.button!=null&&e.button!==0)||e.isPrimary===false)return;
    // 在既有藍框上按住 Shift 或 Alt 拖曳時，直接進入增加／減少選區模式
    if(e.shiftKey||e.altKey){
      e.stopPropagation();
      startBrushDrag(e,rectEl);
      return;
    }
    const idx=Math.min(activeRegionIndex,selectedRegions.length-1);
    const origin=selectedRegions[idx];
    const startPoint=point(e);
    if(!origin||!startPoint)return;
    const handleEl=e.target?.closest?.('.ocr-region-handle');
    const handle=handleEl?.dataset?.handle||null;
    e.preventDefault();
    e.stopPropagation();
    previewFrame?.focus?.({preventScroll:true});
    press={mode:handle?'resize':'move',handle,regionIndex:idx,id:e.pointerId,captureEl:rectEl,start:startPoint,origin:{...origin},preview:{...origin}};
    rectEl.setPointerCapture?.(e.pointerId);
    updateRegion();
  };
  rectEl.onpointermove=e=>{
    if(!press||press.captureEl!==rectEl||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;
    if(press.mode==='add'||press.mode==='subtract'||press.mode==='replace'){moveBrushDrag(e);return;}
    if(press.mode!=='move'&&press.mode!=='resize')return;
    const current=point(e);
    if(!current)return;
    const {origin}=press;
    if(press.mode==='move'){
      const dx=current[0]-press.start[0],dy=current[1]-press.start[1];
      press.preview={
        x:Math.max(0,Math.min(1-origin.width,origin.x+dx)),
        y:Math.max(0,Math.min(1-origin.height,origin.y+dy)),
        width:origin.width,
        height:origin.height,
      };
    }else{
      let left=origin.x,top=origin.y,right=origin.x+origin.width,bottom=origin.y+origin.height;
      const h=press.handle||'';
      if(h.includes('w'))left=Math.max(0,Math.min(right-MIN_REGION_SPAN,current[0]));
      if(h.includes('e'))right=Math.min(1,Math.max(left+MIN_REGION_SPAN,current[0]));
      if(h.includes('n'))top=Math.max(0,Math.min(bottom-MIN_REGION_SPAN,current[1]));
      if(h.includes('s'))bottom=Math.min(1,Math.max(top+MIN_REGION_SPAN,current[1]));
      press.preview={x:left,y:top,width:right-left,height:bottom-top};
    }
    draw();
  };
  rectEl.onpointerup=e=>{
    if(!press||press.captureEl!==rectEl||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;
    if(press.mode==='add'||press.mode==='subtract'||press.mode==='replace'){finishBrushDrag(e);return;}
    if(press.mode!=='move'&&press.mode!=='resize')return;
    const nextRect=press.preview,idx=press.regionIndex,pid=press.id;
    press=null;
    if(pid!=null&&rectEl.hasPointerCapture?.(pid))rectEl.releasePointerCapture(pid);
    if(nextRect)setRegions(replaceRegionAt(selectedRegions,idx,nextRect)||[],idx);
    else updateRegion();
  };
  rectEl.onpointercancel=e=>{if(!press||press.captureEl!==rectEl||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;endPress(rectEl,press.id);};
  rectEl.onlostpointercapture=e=>{if(!press||press.captureEl!==rectEl||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;endPress(rectEl,null);};
  previewFrame?.addEventListener('dblclick',e=>{
    if(loading||starting||!drawOnImage||press||e.shiftKey||e.altKey)return;
    e.preventDefault();
    clearEstimateAndTest();
    setRegions([],0);
  });
  previewFrame?.addEventListener('keydown',e=>{
    if(loading||starting||!drawOnImage||press||e.isComposing||e.ctrlKey||e.metaKey)return;
    if(e.key==='Home'){
      e.preventDefault();e.stopPropagation();
      clearEstimateAndTest();
      setRegions([],0);
      return;
    }
    if((e.key==='Delete'||e.key==='Backspace')&&selectedRegions.length>0){
      e.preventDefault();e.stopPropagation();
      clearEstimateAndTest();
      const idx=Math.min(activeRegionIndex,selectedRegions.length-1);
      const next=selectedRegions.filter((_,i)=>i!==idx);
      setRegions(next,Math.min(idx,Math.max(0,next.length-1)));
      return;
    }
    const horizontal=e.key==='ArrowLeft'||e.key==='ArrowRight';
    if(!horizontal&&e.key!=='ArrowUp'&&e.key!=='ArrowDown')return;
    e.preventDefault();e.stopPropagation();
    clearEstimateAndTest();
    const dims=referenceDimensions();
    const axisSize=horizontal?dims.width:dims.height;
    const stepPx=e.altKey?1:Math.max(1,Math.round(axisSize/100));
    const stepNorm=stepPx/Math.max(1,axisSize);
    const delta=(e.key==='ArrowLeft'||e.key==='ArrowUp')?-stepNorm:stepNorm;
    if(selectedRegions.length===0){
      const starter={x:0.25,y:1/3,width:0.5,height:1/3};
      const next={...starter};
      if(e.shiftKey){
        if(horizontal)next.width=Math.max(1/axisSize,Math.min(1-next.x,next.width+delta));
        else next.height=Math.max(1/axisSize,Math.min(1-next.y,next.height+delta));
      }else{
        if(horizontal)next.x=Math.max(0,Math.min(1-next.width,next.x+delta));
        else next.y=Math.max(0,Math.min(1-next.height,next.y+delta));
      }
      setRegions([next],0);
      return;
    }
    const idx=Math.min(activeRegionIndex,selectedRegions.length-1);
    const cur=selectedRegions[idx];
    const next={...cur};
    const minSpan=e.altKey?Math.max(1/axisSize,0.001):Math.min(MIN_REGION_SPAN,Math.max(1/axisSize,0.005));
    if(e.shiftKey){
      if(horizontal)next.width=Math.max(minSpan,Math.min(1-next.x,next.width+delta));
      else next.height=Math.max(minSpan,Math.min(1-next.y,next.height+delta));
    }else{
      if(horizontal)next.x=Math.max(0,Math.min(1-next.width,next.x+delta));
      else next.y=Math.max(0,Math.min(1-next.height,next.y+delta));
    }
    const merged=replaceRegionAt(selectedRegions,idx,next)||[];
    const matchIdx=merged.findIndex(r=>Math.abs(r.x-next.x)<0.002&&Math.abs(r.y-next.y)<0.002&&Math.abs(r.width-next.width)<0.002&&Math.abs(r.height-next.height)<0.002);
    setRegions(merged,matchIdx>=0?matchIdx:Math.min(idx,Math.max(0,merged.length-1)));
  });
  img.addEventListener('load',()=>updateRegionMeta());
  let activeProvider;
  function clearKey() { apiKey.value = ''; }
  function updateCustomModel() {
    const isLocal = provider.value === 'local';
    const custom = !isLocal && model.value === customModelOption;
    customModelField.hidden = !custom;
    customModel.required = custom;
    customModel.disabled = loading || starting || !custom;
    customModel.setCustomValidity('');
  }
  function renderModels(draft) {
    const isLocal = provider.value === 'local';
    const presets = modelOptions[provider.value] || modelOptions.openai;
    model.innerHTML = presets.map(name => {
      const label = isLocal
        ? (localModelLabels[name] || name)
        : `${name}${name === defaultModels[provider.value] ? '（預設）' : ''}`;
      return `<option value="${name}">${label}</option>`;
    }).join('') + (isLocal ? '' : `<option value="${customModelOption}">自訂模型…</option>`);
    const fallback = defaultModels[provider.value];
    const requested = draft?.model ?? fallback;
    model.value = (isLocal && !presets.includes(requested)) ? fallback : requested;
    customModel.value = isLocal ? '' : (draft?.custom ?? '');
    updateCustomModel();
  }
  function applySettings(value) {
    provider.value = Object.hasOwn(defaultModels, value.provider) ? value.provider : defaults.provider;
    activeProvider = provider.value;
    const isLocal = provider.value === 'local';
    const preset = (modelOptions[provider.value] || []).includes(value.model);
    renderModels({
      model: preset ? value.model : (isLocal ? defaultModels.local : customModelOption),
      custom: preset || isLocal ? '' : value.model,
    });
    language.value = value.sourceLang;
    rate.value = value.sampleFps;
    width.value = String(value.frameWidth);
    smart.checked = value.smartAccuracy;
    $('ocrContentMode').value=value.contentMode==='variety'?'variety':'faithful';
    setRegions(normalizeScreenTextRegions(value)||[],0);
    updateSampleFpsTiers();
  }
  applySettings(settings);
  scope.value = settings.scope;
  $('ocrResultMode').value=settings.resultMode||'apply';
  if(Number.isInteger(settings.maxNewRequests))$('ocrBudget').value=String(settings.maxNewRequests);
  function handleScopeOrModeChange(){
    clearTestResult();
    const ok=updateScope();
    if(ok&&window.subtool.previewScreenTextFrame){
      void preview(true,{silentHint:true});
    }else{
      invalidatePreview(ok?'點選「重新擷取畫格」載入預覽畫面。':($('ocrScopeError')?.textContent||'這個範圍沒有可辨識的影片。'));
    }
  }
  for(const input of [provider,model,customModel,language,rate,width,smart,$('ocrContentMode')]){
    input.addEventListener('change',clearEstimateAndTest);
  }
  scope.addEventListener('change',handleScopeOrModeChange);
  function updateServerModelUi() {
    const row = $('ocrServerModelRow');
    const statusEl = $('ocrServerModelStatus');
    const btn = $('ocrServerModelBtn');
    const showRow = provider.value === 'local' && model.value === 'ppocr-v5-server';
    if (row) row.hidden = !showRow;
    if (!showRow || !statusEl || !btn) return;
    if (serverModelError) {
      statusEl.textContent = serverModelError;
      statusEl.classList.remove('is-ready');
      btn.hidden = !window.subtool?.downloadPaddleServerModels;
      btn.textContent = '重試下載';
      btn.disabled = loading || starting;
      return;
    }
    if (serverModelStatus?.ready) {
      statusEl.textContent = '✓ Server 高精度模型已就緒（離線可用）';
      statusEl.classList.add('is-ready');
      btn.hidden = true;
      return;
    }
    if (serverModelStatus?.downloading) {
      const total = serverModelStatus.totalBytes || 172619818;
      const done = serverModelStatus.downloadedBytes || 0;
      const pct = Number.isFinite(serverModelStatus.percent)
        ? Math.round(serverModelStatus.percent * 100)
        : Math.min(99, Math.round((done / total) * 100));
      statusEl.textContent = `下載高精度模型中 ${pct}%（${Math.round(done / 1048576)} / ${Math.round(total / 1048576)} MB）…`;
      statusEl.classList.remove('is-ready');
      btn.hidden = !window.subtool?.cancelPaddleServerDownload;
      btn.textContent = '取消下載';
      btn.disabled = false;
      return;
    }
    statusEl.textContent = serverModelStatus
      ? '尚未下載（約 165 MB，開始時亦會自動下載）'
      : '尚未下載（約 165 MB）';
    statusEl.classList.remove('is-ready');
    btn.hidden = !window.subtool?.downloadPaddleServerModels;
    btn.textContent = '下載模型';
    btn.disabled = loading || starting;
  }
  const serverModelBtn = $('ocrServerModelBtn');
  if (serverModelBtn) {
    serverModelBtn.onclick = async () => {
      if (serverModelStatus?.downloading) {
        void window.subtool?.cancelPaddleServerDownload?.();
        return;
      }
      if (!window.subtool?.downloadPaddleServerModels) return;
      serverModelError = '';
      serverModelStatus = {
        ...(serverModelStatus || {}),
        ready: false,
        downloading: true,
        downloadedBytes: serverModelStatus?.downloadedBytes || 0,
        totalBytes: serverModelStatus?.totalBytes || 172619818,
        percent: 0,
      };
      updateServerModelUi();
      updateKeyStatus();
      try {
        const res = await window.subtool.downloadPaddleServerModels();
        if (!session.isCurrent()) return;
        serverModelStatus = res;
        serverModelError = '';
        updateServerModelUi();
        updateKeyStatus();
        if (res?.ready) showToast('PP-OCRv5 Server 高精度模型已下載完成。');
      } catch (err) {
        if (!session.isCurrent()) return;
        const msg = err?.message || '下載 PP-OCRv5 Server 模型失敗。';
        serverModelStatus = { ...(serverModelStatus || {}), ready: false, downloading: false };
        serverModelError = /已取消/.test(msg) ? '' : msg;
        updateServerModelUi();
        updateKeyStatus();
      }
    };
  }
  if (window.subtool?.onPaddleServerProgress) {
    unsubServerProgress = window.subtool.onPaddleServerProgress(info => {
      if (!session.isCurrent() || !info) return;
      serverModelError = '';
      serverModelStatus = { ...(serverModelStatus || {}), ...info };
      updateServerModelUi();
      updateKeyStatus();
    });
  }
  if (window.subtool?.getPaddleServerStatus) {
    void window.subtool.getPaddleServerStatus().then(st => {
      if (!session.isCurrent() || !st) return;
      serverModelStatus = st;
      updateServerModelUi();
      updateKeyStatus();
    }).catch(() => {});
  }
  function updateKeyStatus() {
    const isLocal = provider.value === 'local';
    const isHybrid = isHybridScreenTextProvider(provider.value);
    const keyProv = cloudKeyProviderFor(provider.value);
    const keyField = $('ocrApiKeyField');
    const keyHelp = $('ocrApiKeyHelp');
    const budgetWrap = $('ocrBudgetWrap');
    const saveKeyBtn = $('ocrSaveKeyBtn');
    const engineDot = $('ocrEngineDot');
    const engineStatusText = $('ocrEngineStatusText');
    if (keyField) keyField.hidden = isLocal;
    if (budgetWrap) budgetWrap.hidden = isLocal;
    if (saveKeyBtn) saveKeyBtn.disabled = loading || starting || isLocal;
    const linkInfo = keyProv ? CLOUD_API_KEY_LINKS[keyProv] : null;
    if (keyHelp) {
      keyHelp.hidden = !linkInfo;
      keyHelp.textContent = linkInfo ? linkInfo.label : '';
      keyHelp.onclick = linkInfo ? e => {
        e?.preventDefault();
        if (window.subtool?.openExternal) {
          void Promise.resolve(window.subtool.openExternal(linkInfo.url)).catch(() => window.open(linkInfo.url, '_blank', 'noopener,noreferrer'));
        } else {
          window.open(linkInfo.url, '_blank', 'noopener,noreferrer');
        }
      } : null;
    }
    updateServerModelUi();
    if (isLocal) {
      apiKey.placeholder = '';
      $('ocrKeyStatus').textContent = '本機離線辨識，免金鑰。';
      const isServer = model.value === 'ppocr-v5-server';
      if (isServer && serverModelStatus && !serverModelStatus.ready) {
        if (engineDot) engineDot.className = 'ocr-engine-dot is-needs-key';
        if (engineStatusText) engineStatusText.textContent = serverModelStatus.downloading ? '模型下載中' : '需下載模型';
      } else {
        if (engineDot) engineDot.className = 'ocr-engine-dot is-ready';
        if (engineStatusText) engineStatusText.textContent = isServer ? 'Server 高精度就緒' : '本機離線就緒';
      }
      return;
    }
    const ready = !!(keyProv && hasApiKey[keyProv]);
    apiKey.placeholder = ready
      ? '已安全儲存，留空即可沿用'
      : '首次使用請輸入 API 金鑰…';
    $('ocrKeyStatus').textContent = ready
      ? (isHybrid ? '金鑰已儲存（與純雲端共用，僅送裁切文字條）。' : '金鑰已儲存於本機（留空沿用）。')
      : (isHybrid ? '首次使用請輸入金鑰（本機框字＋雲端高精度辨識）。' : '首次使用請輸入金鑰（儲存後免重填）。');
    if (engineDot) engineDot.className = `ocr-engine-dot ${ready ? 'is-cloud-ready' : 'is-needs-key'}`;
    if (engineStatusText) engineStatusText.textContent = ready ? (isHybrid ? '混合高精度就緒' : '雲端已就緒') : '需設定金鑰';
  }
  const saveKeyBtn = $('ocrSaveKeyBtn');
  if (saveKeyBtn) {
    saveKeyBtn.onclick = async () => {
      if (loading || starting || provider.value === 'local') return;
      const rawKey = apiKey.value.trim();
      if (!rawKey) {
        error.textContent = '請先輸入要儲存的 API 金鑰。';
        error.hidden = false;
        apiKey.focus();
        return;
      }
      error.hidden = true;
      saveKeyBtn.disabled = true;
      try {
        const selectedModel = model.value === customModelOption
          ? (customModel.value.trim() || defaultModels[provider.value])
          : model.value;
        const keyProv = cloudKeyProviderFor(provider.value);
        const regionPayload = getRegionPayload();
        const saved = await window.subtool.saveScreenTextSettings({
          provider: provider.value,
          ...(keyProv ? { keyProvider: keyProv } : {}),
          model: selectedModel,
          sourceLang: language.value,
          sampleFps: Number.isFinite(rate.valueAsNumber) ? rate.valueAsNumber : defaults.sampleFps,
          frameWidth: Number(width.value) || defaults.frameWidth,
          smartAccuracy: smart.checked,
          contentMode: $('ocrContentMode').value,
          ...regionPayload,
          apiKey: rawKey,
        });
        if (!session.isCurrent()) return;
        clearKey();
        hasApiKey = saved.hasApiKey || hasApiKey;
        updateKeyStatus();
        showToast('已安全儲存 API 金鑰，關閉軟體重開後可直接沿用。');
      } catch (err) {
        if (!session.isCurrent()) return;
        error.textContent = err?.message || '無法儲存 API 金鑰。';
        error.hidden = false;
      } finally {
        if (session.isCurrent()) saveKeyBtn.disabled = loading || starting || provider.value === 'local';
      }
    };
  }
  provider.addEventListener('change', () => {
    modelDrafts[activeProvider] = { model:model.value, custom:customModel.value };
    activeProvider = provider.value;
    renderModels(modelDrafts[activeProvider]);
    clearKey();
    updateKeyStatus();
    updateRegionMeta();
  });
  model.addEventListener('change', () => {
    updateCustomModel();
    updateKeyStatus();
    if (model.value === customModelOption) customModel.focus();
  });
  customModel.addEventListener('input', () => customModel.setCustomValidity(''));
  updateScope();
  const controls = [provider, model, customModel, language, rate, width, smart, apiKey];
  const extraControls = [
    scope,
    $('ocrBudget'),
    $('ocrContentMode'),
    $('ocrResultMode'),
    $('ocrCropFrame'),
    $('ocrPlan'),
    previewSlider,
    ...(previewScrubber ? previewScrubber.querySelectorAll('.ocr-preview-step') : []),
  ].filter(Boolean);
  function syncFormControlsLock() {
    const busy = loading || starting;
    controls.forEach(control => { if (control) control.disabled = busy; });
    extraControls.forEach(control => { control.disabled = busy; });
    regionList?.querySelectorAll('button').forEach(btn => { btn.disabled = busy; });
    updateCustomModel();
    updateKeyStatus();
    updateSampleFpsTiers();
    updateRegionMeta();
    updateTestButtonState();
  }
  syncFormControlsLock();
  void (async () => {
    try {
      const stored = await window.subtool.getScreenTextSettings();
      if (!session.isCurrent()) return;
      hasApiKey = stored?.hasApiKey || {};
      if (!failure && stored) applySettings(stored);
      loading = false;
      syncFormControlsLock();
      const scopeOk = updateScope();
      if (scopeOk && window.subtool.previewScreenTextFrame) {
        void preview(true, { silentHint: true });
      } else {
        setPlaceholder(scopeOk ? '點選「重新擷取畫格」載入畫面預覽。' : ($('ocrScopeError')?.textContent || '這個範圍沒有可辨識的影片。'));
      }
      updateTestButtonState();
    } catch (err) {
      if (!session.isCurrent()) return;
      loading = false;
      syncFormControlsLock();
      const scopeOk = updateScope();
      if (scopeOk && window.subtool?.previewScreenTextFrame) {
        void preview(true, { silentHint: true });
      } else {
        setPlaceholder(scopeOk ? '點選「重新擷取畫格」載入畫面預覽。' : ($('ocrScopeError')?.textContent || '這個範圍沒有可辨識的影片。'));
      }
      updateTestButtonState();
      error.textContent = err?.message || '無法讀取畫面文字辨識設定。';
      error.hidden = false;
    }
  })();

  function updateScope() {
    const sourceLabel = $('ocrScopeSource'), bounds = $('ocrScopeRange'), scopeError = $('ocrScopeError');
    const defaults = $('ocrScopeDefault');
    sourceLabel.textContent = scope.value === 'clip' ? clip.name || '影片片段' : '';
    bounds.textContent = '';
    defaults.hidden = true;
    try {
      const changed = sourceChanged(scope.value);
      if (changed) throw new Error(changed);
      if (scope.value === 'export') {
        const unset = [];
        if (State.exportIn == null) unset.push('In 採時間軸起點');
        if (State.exportOut == null) unset.push('Out 採時間軸終點');
        defaults.textContent = unset.join('，');
        defaults.hidden = unset.length === 0;
      }
      const plan = $('ocrResultMode').value==='trial' ? screenTextTrialPlan(clip,scope.value) : getScreenTextPlan(clip, scope.value);
      if (Number.isFinite(plan.fps) && plan.fps > 0) activePlanFps = plan.fps;
      updateSampleFpsTiers();
      if (scope.value !== 'clip') {
        const clipCount = new Set(plan.windows.map(window => window.clip)).size;
        sourceLabel.textContent = `${clipCount} 個影片片段`;
      }
      bounds.textContent = rangeLabel(plan.range, plan.fps, plan.dropFrame);
      scopeError.hidden = true;
      $('ocrStart').disabled = loading || starting;
      $('ocrStart').textContent=$('ocrResultMode').value==='trial'?'辨識這段':'開始辨識';
      return true;
    } catch (err) {
      if (err.range) bounds.textContent = rangeLabel(err.range, State.fps, State.dropFrame);
      scopeError.textContent = err.message || '這個範圍沒有可辨識的影片。';
      scopeError.hidden = false;
      $('ocrStart').disabled = true;
      updateSampleFpsTiers();
      return false;
    }
  }
  $('ocrResultMode').addEventListener('change',handleScopeOrModeChange);

  async function start() {
    if (!session.isCurrent() || loading || starting) return;
    if (needsMonitor(getScreenTextSession())) { openScreenTextMonitorDialog(); return; }
    const changed = sourceChanged(scope.value);
    if (changed) { session.close(); showToast(changed); return; }
    const isLocal = provider.value === 'local';
    const selectedModel = !isLocal && model.value === customModelOption ? customModel.value.trim() : model.value;
    customModel.setCustomValidity(!isLocal && model.value === customModelOption
      && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(selectedModel) ? '請輸入有效的視覺模型名稱。' : '');
    if (!rate.reportValidity() || !model.reportValidity() || !customModel.reportValidity()) return;
    const budget=$('ocrBudget');if(!isLocal && !budget.reportValidity())return;
    const keyProv = cloudKeyProviderFor(provider.value);
    if (!isLocal && budget.valueAsNumber!==0 && !(keyProv && hasApiKey[keyProv]) && !apiKey.value.trim()) {
      error.textContent = '請填入此供應商的 API 金鑰。';
      error.hidden = false;
      apiKey.focus();
      return;
    }
    const options = { provider:provider.value, model:selectedModel, sourceLang:language.value,
      sampleFps:rate.valueAsNumber, frameWidth:Number(width.value), smartAccuracy:smart.checked, scope:scope.value };
    try {
      const regionPayload=getRegionPayload();
      if(regionPayload.region)options.region=regionPayload.region;
      if(regionPayload.regions)options.regions=regionPayload.regions;
    } catch(e){error.hidden=false;error.textContent=e.message;return;}
    options.contentMode=$('ocrContentMode').value;
    options.resultMode=$('ocrResultMode').value;
    if(!isLocal && budget.value!=='')options.maxNewRequests=budget.valueAsNumber;
    const previousPreview=cancelPlan();
    let job;
    starting = true;
    $('ocrStart').disabled = true;
    syncFormControlsLock();
    try {
      if(previousPreview)await previousPreview;
      if(!session.isCurrent())return;
      if(!ownsWorkspace()){session.close();showToast('專案已變更，請重新開啟辨識畫面文字。');return;}
      const persisted = { ...options };
      delete persisted.scope;delete persisted.resultMode;delete persisted.maxNewRequests;
      persisted.region=options.region??null;
      if(!options.regions?.length)delete persisted.regions;
      const saved = await window.subtool.saveScreenTextSettings({ ...persisted,
        ...(apiKey.value.trim() ? { apiKey:apiKey.value.trim() } : {}) });
      clearKey();
      if (!session.isCurrent()) return;
      hasApiKey = saved.hasApiKey || {};
      const changed = sourceChanged(options.scope);
      if (changed) { session.close(); showToast(changed); return; }
      if (needsMonitor(getScreenTextSession())) { openScreenTextMonitorDialog(); return; }
      job = startScreenTextSession(clip, options);
    } catch (err) {
      clearKey();
      if (!session.isCurrent()) return;
      starting = false;
      syncFormControlsLock();
      if (!updateScope()) { error.hidden = true; return; }
      error.textContent = err?.message || '畫面文字辨識失敗，請重試。';
      error.hidden = false;
      return;
    }
    rememberSource(job, source);
    showMonitor(job);
  }
}

export function openScreenTextMonitorDialog() {
  if(openRecognitionReview('screen')) return;
  const job = getScreenTextSession();
  if (job && !monitorModal?.isCurrent()) showMonitor(job);
}

function showMonitor(job) {
  const { id } = job;
  const source = retrySource;
  let unsubscribe = () => {};
  function detach() {
    unsubscribe();
    monitorModal = null;
    setScreenTextDialogOpen(id, false);
  }
  const modal = openModal('畫面文字辨識進度', `
    <div class="asr-workspace">
      <section class="asr-card asr-progress-card ocr-monitor-card">
        <strong>${escapeHTML(job.clipName)}</strong>
        <p id="ocrMonitorRange" class="asr-helper">${rangeLabel(job.range, job.fps, job.dropFrame)}</p>
        <p class="asr-helper ocr-monitor-settings">${escapeHTML(languageNames[job.sourceLang] || '自動判斷')}　·　${escapeHTML(job.model)}　·　每秒 ${job.sampleFps} 張</p>
        <label id="ocrStatus" for="ocrProgressBar" role="status"></label><p id="ocrUsage" class="asr-helper"></p>
        <progress id="ocrProgressBar" max="1"></progress>
      </section>
    </div>`, [
    { label:'取消辨識', id:'ocrCancel', className:'asr-danger-button', act:() => {
      if (modal.isCurrent()) cancelScreenTextSession(id);
    } },
    { label:'縮小至背景', id:'ocrMinimize', primary:true, act:() => {
      if (!modal.isCurrent()) return;
      if (needsMonitor(getScreenTextSession())) modal.close();
      else acknowledge();
    } },
    { label:'捨棄結果', id:'ocrDiscardPartial', className:'asr-danger-button',
      act:() => { if (modal.isCurrent()) resolveScreenTextPartial(id, false); } },
    { label:'加入字幕軌', id:'ocrKeepPartial',
      act:() => { if (modal.isCurrent()) resolveScreenTextPartial(id, true); } },
  ], { width:'480px', closeOnBackdrop:false, onDismiss:detach, onReplaced:detach });
  monitorModal = modal;
  const primary = $('ocrMinimize');

  function acknowledge() {
    if (!modal.isCurrent()) return;
    unsubscribe();
    monitorModal = null;
    modal.close({ committed:true });
    clearScreenTextSession(id);
  }
  function render(snapshot) {
    if (!modal.isCurrent()) return;
    if (snapshot?.id !== id) { modal.close(); return; }
    if(snapshot.status==='review'){unsubscribe();monitorModal=null;modal.close({committed:true});openRecognitionReview('screen');return;}
    if (snapshot.status === 'failed' && source?.id === id) {
      acknowledge();
      openSettings(source, {...snapshot, maxNewRequests:Number.isInteger(snapshot.maxNewRequests)
        ?Math.max(0,snapshot.maxNewRequests-(snapshot.metrics?.newRequests||0)):undefined},snapshot.message || '畫面文字辨識失敗，請重試。');
      return;
    }
    const active = isActive(snapshot);
    const partial = snapshot.status === 'partial';
    const bar = $('ocrProgressBar'), status = $('ocrStatus');
    const percent = Number.isFinite(snapshot.progress) ? Math.round(snapshot.progress * 100) : null;
    if (percent === null) bar.removeAttribute('value'); else bar.value = snapshot.progress;
    bar.hidden = !active;
    status.textContent = snapshot.message + (active && percent !== null ? `　${percent}%` : '');
    const usage=snapshot.metrics;
    $('ocrUsage').textContent=usage||!active?screenTextUsageLabel(usage):'';
    status.setAttribute('role', snapshot.status === 'failed' ? 'alert' : 'status');
    const bgHelp = $('ocrBackgroundHelp');
    if (bgHelp) bgHelp.hidden = !active;
    $('ocrCancel').hidden = !active;
    $('ocrCancel').disabled = snapshot.status === 'cancelling';
    $('ocrDiscardPartial').hidden = !partial;
    $('ocrKeepPartial').hidden = !partial;
    $('ocrKeepPartial').classList.toggle('primary', partial);
    setEnterDefault($('ocrKeepPartial'), partial);
    primary.classList.toggle('primary', !partial);
    primary.id = partial ? 'ocrLater' : active ? 'ocrMinimize' : 'ocrClose';
    primary.textContent = partial ? '稍後決定' : active ? '縮小至背景' : '關閉';
  }
  setScreenTextDialogOpen(id, true);
  unsubscribe = onScreenTextSessionChange(render);
  render(getScreenTextSession());
}
