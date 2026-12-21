import { $, setEnterDefault } from './dom.js';
import { openModal, showToast } from './ui.js';
import { escapeHTML } from './util.js';
import { State } from './state.js';
import { Media } from './media.js';
import { secToEncore } from './time.js';
import { getScreenTextPlan, screenTextTrialPlan } from './screen-text-recognition.js';
import { openRecognitionReview } from './recognition-review.js';
import { combineScreenTextMetrics, screenTextPlanLabel, screenTextUsageLabel } from './screen-text-usage.js';
import {
  cancelScreenTextSession, clearScreenTextSession, getScreenTextSession, onScreenTextSessionChange,
  resolveScreenTextPartial, setScreenTextDialogOpen, startScreenTextSession,
} from './screen-text-session.js';
import { SCREEN_TEXT_MODELS as modelOptions, SCREEN_TEXT_DEFAULT_MODELS as defaultModels,
  SCREEN_TEXT_DEFAULTS, SCREEN_TEXT_MAX_SAMPLE_FPS, computeFpsAlignedSampleTiers } from '../shared/screen-text-options.cjs';
const languageNames = { auto:'自動判斷', zh:'中文', en:'英文', ja:'日文', ko:'韓文' };
const localModelLabels = {
  'ppocr-v5-gpu': 'PP-OCRv5 + OpenCV 視覺增強（預設・GPU 加速）',
  'ppocr-v5-fast': 'PP-OCRv5 極速單通（GPU 加速）',
};
const customModelOption = '__custom__';
const defaults = { ...SCREEN_TEXT_DEFAULTS, scope:'clip' };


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
  openSettings({ clip, ownsClip, ownsWorkspace }, defaults);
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
  let loading = true, starting = false, hasApiKey = {};

  const session = openModal('辨識畫面文字', `
    <div class="asr-workspace ocr-settings-layout">
      <div class="asr-field">
        <label for="ocrScope">辨識範圍</label>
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
      <div class="asr-field ocr-setting-half">
        <label for="ocrSourceLang">畫面語言</label>
        <select id="ocrSourceLang">${Object.entries(languageNames).map(([code, name]) => `<option value="${code}">${name}</option>`).join('')}</select>
      </div>
      <div class="asr-field ocr-setting-half">
        <label for="ocrProvider">辨識引擎</label>
        <select id="ocrProvider">
          <option value="local">本機離線 OCR（GPU + OpenCV・免金鑰）</option>
          <option value="openai">OpenAI（雲端 API）</option>
          <option value="gemini">Google Gemini（雲端 API）</option>
        </select>
      </div>
      <div class="asr-field">
        <label for="ocrModel">視覺模型（初掃）</label>
        <select id="ocrModel" required></select>
      </div>
      <div id="ocrCustomModelField" class="asr-field" hidden>
        <label for="ocrCustomModel">自訂模型名稱</label>
        <input id="ocrCustomModel" type="text" maxlength="128" autocomplete="off" spellcheck="false" placeholder="輸入供應商提供的模型 ID">
      </div>
      <div id="ocrApiKeyField" class="asr-field">
        <div class="asr-field-heading">
          <label for="ocrApiKey">API 金鑰</label>
          <button type="button" id="ocrSaveKeyBtn" class="asr-compact-button">儲存金鑰</button>
        </div>
        <input id="ocrApiKey" type="password" autocomplete="off" spellcheck="false" aria-describedby="ocrKeyStatus" placeholder="首次使用請輸入 API 金鑰…">
        <p id="ocrKeyStatus" class="asr-helper" role="status">正在讀取設定…</p>
      </div>
      <div class="asr-field ocr-setting-half">
        <div class="asr-field-heading ocr-fps-heading">
          <label for="ocrSampleFps">每秒取樣張數</label>
          <div class="ocr-fps-presets" id="ocrSamplePresets" role="group" aria-label="依 FPS 快速切換取樣檔位">
            <button type="button" class="asr-compact-button ocr-fps-preset" data-tier="max"></button>
            <button type="button" class="asr-compact-button ocr-fps-preset" data-tier="mid"></button>
            <button type="button" class="asr-compact-button ocr-fps-preset" data-tier="min"></button>
          </div>
        </div>
        <input id="ocrSampleFps" type="number" min="0.1" max="${SCREEN_TEXT_MAX_SAMPLE_FPS}" step="any" required value="${settings.sampleFps}" aria-describedby="ocrSampleFpsHint">
        <p id="ocrSampleFpsHint" class="asr-helper"></p>
      </div>
      <div class="asr-field ocr-setting-half">
        <label for="ocrFrameWidth">送出畫面寬度</label>
        <select id="ocrFrameWidth"><option value="960">960 px</option><option value="1024">1024 px</option><option value="1280">1280 px</option><option value="1440">1440 px</option><option value="1920">1920 px（最高，不放大原片）</option></select>
      </div>
      <label class="asr-checkbox-label"><input id="ocrSmartAccuracy" type="checkbox">智慧精準辨識（補查變化畫面與短字卡）</label>
      <div class="asr-field ocr-setting-half"><label for="ocrContentMode">內容模式</label><select id="ocrContentMode"><option value="faithful">忠實抄錄原文</option><option value="variety">綜藝動態字卡</option></select></div>
      <div class="asr-field ocr-setting-half"><label for="ocrResultMode">結果處理</label><select id="ocrResultMode"><option value="apply">直接加入新字幕軌</option><option value="review">先複核，再加入新軌</option><option value="trial">辨識播放點附近 20 秒，先看候選</option></select></div>
      <details class="asr-inline-details"><summary>區域框選、預覽與用量上限</summary>
        <label><input type="checkbox" id="ocrUseRegion">只辨識指定區域</label>
        <div id="ocrRegionFields" class="ocr-region-fields" hidden>${['左','上','寬','高'].map((name,i)=>`<label>${name} %<input type="number" id="ocrRegion${i}" min="0" max="100" step="0.1" value="${i>1?100:0}"></label>`).join('')}</div>
        <div id="ocrBudgetWrap"><label for="ocrBudget">本次最多新增的雲端請求</label><input id="ocrBudget" type="number" min="0" step="1" placeholder="不限制；輸入 0 只用快取"></div>
        <button type="button" id="ocrPlan" class="asr-compact-button">取樣估計</button>
        <button type="button" id="ocrCropFrame" class="asr-compact-button">畫面框選</button>
        <p id="ocrPlanInfo" class="asr-helper" role="status"></p><div class="ocr-region-frame" id="ocrPreviewFrame" hidden>
        <img id="ocrPreviewImage" draggable="false" alt="來源實際取樣畫格"><div id="ocrRegionRect" hidden></div></div>
        <div class="ocr-preview-scrubber" id="ocrPreviewScrubber" hidden>
          <div class="ocr-preview-scrubber-row">
            <label class="ocr-sr-only" for="ocrPreviewSlider">預覽畫格時間軸</label>
            <input type="range" id="ocrPreviewSlider" class="ocr-preview-slider" min="0" max="1" step="0.04" value="0">
          </div>
          <div class="ocr-preview-scrubber-meta">
            <output id="ocrPreviewTimeLabel" for="ocrPreviewSlider"></output>
            <div class="ocr-preview-step-group" role="group" aria-label="預覽時間微調">
              <button type="button" class="asr-compact-button ocr-preview-step" data-step="-5">−5 秒</button>
              <button type="button" class="asr-compact-button ocr-preview-step" data-step="-1">−1 秒</button>
              <button type="button" class="asr-compact-button ocr-preview-step" data-step="1">+1 秒</button>
              <button type="button" class="asr-compact-button ocr-preview-step" data-step="5">+5 秒</button>
            </div>
          </div>
        </div>
      </details>
      <p id="ocrAccuracyHelp" class="asr-helper"></p>
      <p id="ocrPrivacyHelp" class="asr-helper">取樣畫面送至雲端供應商按量計費；金鑰本機加密儲存。</p>
      <p id="ocrError" class="asr-field-error" role="alert"${failure ? '' : ' hidden'}>${escapeHTML(failure)}</p>
    </div>`, [
    { label: '取消', id: 'ocrCancel', act: () => session.close() },
    { label: '開始辨識', id: 'ocrStart', primary: true, act: start },
  ], { width: '640px', closeOnBackdrop: false,
    onDismiss:()=>{clearKey();cancelPlan();}, onReplaced:()=>{clearKey();cancelPlan();} });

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
      invalidatePreview();
      updateSampleFpsTiers();
    });
  });
  rate.addEventListener('input', updateSampleFpsTiers);
  let planning=null,drawOnImage=false,previewPlan=null,scrubTimer=null,scrubWork=null,scrubPendingExit=null,press=null;
  const useRegion=$('ocrUseRegion'),regionFields=$('ocrRegionFields'),regionInputs=[0,1,2,3].map(index=>$('ocrRegion'+index));
  const previewScrubber=$('ocrPreviewScrubber'),previewSlider=$('ocrPreviewSlider'),previewTimeLabel=$('ocrPreviewTimeLabel');
  const updateRegion=()=>{
    regionFields.hidden=!useRegion.checked;
    $('ocrPreviewFrame')?.classList.toggle('is-croppable',drawOnImage);
    $('ocrRegionRect').hidden=!drawOnImage||(!useRegion.checked&&!press?.preview);
  };
  function setRegion(rect){
    useRegion.checked=!!rect;
    const values=rect?[rect.x,rect.y,rect.width,rect.height]:[0,0,1,1];
    values.forEach((value,i)=>regionInputs[i].value=String(Math.round(value*1000)/10));
    updateRegion();draw();
  }
  function getRegion(){
    if(!useRegion.checked)return undefined;
    const [x,y,width,height]=regionInputs.map(input=>input.valueAsNumber/100);
    if(![x,y,width,height].every(Number.isFinite)||x<0||y<0||width<=0||height<=0||x+width>1.000001||y+height>1.000001)
      throw new Error('辨識區域的寬高須大於零，且四邊都在畫面內。');
    return {x,y,width:Math.min(1-x,width),height:Math.min(1-y,height)};
  }
  function draw(){
    const rect=$('ocrRegionRect');if(!rect)return;
    const [x,y,w,h]=press?.preview
      ? [press.preview.x*100,press.preview.y*100,Math.max(0.2,press.preview.width*100),Math.max(0.2,press.preview.height*100)]
      : regionInputs.map(input=>input.valueAsNumber);
    Object.assign(rect.style,{left:x+'%',top:y+'%',width:w+'%',height:h+'%'});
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
    const work=planning;planning=null;
    if(work?.id)void window.subtool.cancelScreenText?.(work.id).catch(()=>{});
    return pendingPreviewExit;
  }
  function invalidatePreview(){
    cancelPlan();press=null;drawOnImage=false;previewPlan=null;
    $('ocrPreviewFrame').hidden=true;previewScrubber.hidden=true;$('ocrPlanInfo').textContent='';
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
    const label=`${tc}（${value.toFixed(2)} 秒）`;
    previewSlider.setAttribute('aria-valuetext',label);
    if(previewTimeLabel)previewTimeLabel.textContent=label;
  }
  async function scrubPreviewFrame(timelineTime, { announceDragHint=false } = {}){
    if(loading||starting||!previewPlan||!window.subtool.previewScreenTextFrame)return;
    const target=resolvePreviewTarget(previewPlan,timelineTime);
    if(!target?.path)return;
    syncSliderDisplay(previewPlan,target.timelineTime);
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
        $('ocrPreviewFrame').hidden=false;
        $('ocrPreviewImage').src='data:image/jpeg;base64,'+response.previewJpeg;
        previewScrubber.hidden=!(previewPlan.range.end>previewPlan.range.start);
        if(announceDragHint){
          info.textContent=`在畫面上拖曳框選區域，或滑動下方時間軸切換畫格。來源 ${target.sourceTime.toFixed(2)} 秒`;
        }
        updateRegion();draw();
      }
    }catch(e){
      if(scrubWork===work&&session.isCurrent()&&!/已取消/.test(e?.message||''))info.textContent=e.message;
    }finally{if(scrubWork===work)scrubWork=null;}
  }
  const ocrRequest=()=>({provider:provider.value,model:model.value===customModelOption?customModel.value.trim():model.value,
    sourceLang:language.value,samplesPerSecond:rate.valueAsNumber,frameWidth:Number(width.value),smartAccuracy:smart.checked,
    contentMode:$('ocrContentMode').value});
  async function preview(drawRegion){
    if(loading||starting)return;
    const previous=cancelPlan(),info=$('ocrPlanInfo');
    if(drawRegion && window.subtool.previewScreenTextFrame){
      const work={};planning=work;info.textContent='正在擷取預覽畫格…';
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
        await scrubPreviewFrame(initialTime,{announceDragHint:true});
      }catch(e){if(planning===work&&session.isCurrent())info.textContent=e.message;}
      finally{if(planning===work)planning=null;}
      return;
    }
    if(!window.subtool.planScreenText){info.textContent='目前的桌面版本無法提供本機預覽。';return;}
    const work={};planning=work;info.textContent='正在本機擷取與計算…';
    try{
      if(previous)await previous;
      if(planning!==work||!session.isCurrent()||!ownsWorkspace())return;
      const plan=$('ocrResultMode').value==='trial'?screenTextTrialPlan(clip,scope.value):getScreenTextPlan(clip,scope.value);
      const region=drawRegion?undefined:getRegion();const totals={};
      let previewImage=null,previewTime=null;
      for(const item of (drawRegion?plan.windows.slice(0,1):plan.windows)){
        work.id=crypto.randomUUID();
        const responsePromise=window.subtool.planScreenText({requestId:work.id,path:item.path,start:item.start,end:item.end,...ocrRequest(),...(region?{region}:{})});
        const exited=responsePromise.then(()=>{},()=>{});
        pendingPreviewExit=exited;
        let response;
        try{response=await responsePromise;}finally{if(pendingPreviewExit===exited)pendingPreviewExit=null;}
        if(planning!==work||!session.isCurrent()||!ownsWorkspace())return;
        Object.assign(totals,combineScreenTextMetrics(totals,response.metrics));
        if(!previewImage&&response.previewJpeg){previewImage=response.previewJpeg;previewTime=response.previewTime;}
      }
      drawOnImage=drawRegion;
      previewPlan=plan;
      $('ocrPreviewFrame').hidden=!previewImage;
      if(previewImage)$('ocrPreviewImage').src='data:image/jpeg;base64,'+previewImage;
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
        ? '在畫面上拖曳，或輸入左、上、寬、高百分比。'
        : screenTextPlanLabel(totals) + (provider.value === 'local' ? '。全程本機離線運算，免雲端費用。' : '。尚未送雲端，實際費用依供應商計費。'))
        +(Number.isFinite(previewTime)?' 來源 '+previewTime.toFixed(2)+' 秒':'');
      updateRegion();draw();
    }catch(e){if(planning===work&&session.isCurrent())info.textContent=e.message;}
    finally{if(planning===work)planning=null;}
  }
  $('ocrPlan').onclick=()=>preview(false);$('ocrCropFrame').onclick=()=>preview(true);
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
  useRegion.onchange=()=>{cancelPlan();updateRegion();draw();};regionInputs.forEach(input=>input.oninput=()=>{cancelPlan();draw();});
  const img=$('ocrPreviewImage');
  const point=event=>{
    const r=img.getBoundingClientRect();
    if(!(r.width>0&&r.height>0))return null;
    return [Math.max(0,Math.min(1,(event.clientX-r.left)/r.width)),Math.max(0,Math.min(1,(event.clientY-r.top)/r.height))];
  };
  const endPress=pointerId=>{
    if(!press)return;
    if(pointerId!=null&&img.hasPointerCapture?.(pointerId))img.releasePointerCapture(pointerId);
    press=null;
    updateRegion();draw();
  };
  img.onpointerdown=e=>{
    if(!drawOnImage||(e.button!=null&&e.button!==0)||e.isPrimary===false)return;
    const startPoint=point(e);
    if(!startPoint)return;
    e.preventDefault();
    press={id:e.pointerId,start:startPoint,preview:null};
    img.setPointerCapture?.(e.pointerId);
  };
  img.onpointermove=e=>{
    if(!press||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;
    const current=point(e);
    if(!current)return;
    const [x,y]=current,[sx,sy]=press.start;
    const width=Math.abs(x-sx),height=Math.abs(y-sy);
    press.preview=(width>=.002||height>=.002)?{x:Math.min(x,sx),y:Math.min(y,sy),width,height}:null;
    updateRegion();draw();
  };
  img.onpointerup=e=>{
    if(!press||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;
    const current=point(e),[sx,sy]=press.start,pid=press.id;
    press=null;
    if(pid!=null&&img.hasPointerCapture?.(pid))img.releasePointerCapture(pid);
    if(!current){updateRegion();draw();return;}
    const [x,y]=current;
    if(Math.abs(x-sx)<.01||Math.abs(y-sy)<.01){updateRegion();draw();return;}
    setRegion({x:Math.min(x,sx),y:Math.min(y,sy),width:Math.abs(x-sx),height:Math.abs(y-sy)});
  };
  img.onpointercancel=e=>{if(!press||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;endPress(press.id);};
  img.onlostpointercapture=e=>{if(!press||(e.pointerId!=null&&press.id!=null&&e.pointerId!==press.id))return;endPress(null);};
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
    setRegion(value.region);
    updateSampleFpsTiers();
  }
  applySettings(settings);
  scope.value = settings.scope;
  $('ocrResultMode').value=settings.resultMode||'apply';
  if(Number.isInteger(settings.maxNewRequests))$('ocrBudget').value=String(settings.maxNewRequests);
  for(const input of [scope,provider,model,customModel,language,rate,width,smart,$('ocrContentMode'),$('ocrResultMode')]){
    input.addEventListener('change',invalidatePreview);
  }
  scope.addEventListener('change', updateScope);
  function updateKeyStatus() {
    const isLocal = provider.value === 'local';
    const keyField = $('ocrApiKeyField');
    const budgetWrap = $('ocrBudgetWrap');
    const privacyHelp = $('ocrPrivacyHelp');
    const saveKeyBtn = $('ocrSaveKeyBtn');
    if (keyField) keyField.hidden = isLocal;
    if (budgetWrap) budgetWrap.hidden = isLocal;
    if (saveKeyBtn) saveKeyBtn.disabled = loading || starting || isLocal;
    if (isLocal) {
      apiKey.placeholder = '';
      $('ocrKeyStatus').textContent = '本機離線辨識，免金鑰。';
      $('ocrAccuracyHelp').textContent = '智慧精準：啟用本機 OpenCV 視覺增強與多格去噪。';
      if (privacyHelp) privacyHelp.textContent = '全程本機 GPU／CPU 離線處理，零雲端費用。';
      return;
    }
    const ready = !!hasApiKey[provider.value];
    apiKey.placeholder = ready
      ? '已安全儲存，留空即可沿用'
      : '首次使用請輸入 API 金鑰…';
    $('ocrKeyStatus').textContent = ready
      ? '金鑰已儲存於本機（留空沿用）。'
      : '首次使用請輸入金鑰（儲存後免重填）。';
    $('ocrAccuracyHelp').textContent = provider.value === 'openai'
      ? '智慧精準：補抽短字卡並以 gpt-5.4 複檢（增加 API 用量）。'
      : `智慧精準：補抽短字卡並以 ${defaultModels.gemini} 複檢（增加 API 用量）。`;
    if (privacyHelp) privacyHelp.textContent = '取樣畫面送至雲端供應商按量計費；金鑰本機加密儲存。';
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
        const saved = await window.subtool.saveScreenTextSettings({
          provider: provider.value,
          model: selectedModel,
          sourceLang: language.value,
          sampleFps: Number.isFinite(rate.valueAsNumber) ? rate.valueAsNumber : defaults.sampleFps,
          frameWidth: Number(width.value) || defaults.frameWidth,
          smartAccuracy: smart.checked,
          contentMode: $('ocrContentMode').value,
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
  });
  model.addEventListener('change', () => {
    updateCustomModel();
    if (model.value === customModelOption) customModel.focus();
  });
  customModel.addEventListener('input', () => customModel.setCustomValidity(''));
  updateScope();
  const controls = [provider, model, customModel, language, rate, width, smart, apiKey];
  controls.forEach(control => { control.disabled = true; });
  void (async () => {
    try {
      const stored = await window.subtool.getScreenTextSettings();
      if (!session.isCurrent()) return;
      hasApiKey = stored.hasApiKey || {};
      if (!failure) applySettings(stored);
      loading = false;
      controls.forEach(control => { control.disabled = false; });
      updateCustomModel();
      updateKeyStatus();
      updateScope();
    } catch (err) {
      if (!session.isCurrent()) return;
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
  $('ocrResultMode').addEventListener('change',updateScope);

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
    if (!isLocal && budget.valueAsNumber!==0 && !hasApiKey[provider.value] && !apiKey.value.trim()) {
      error.textContent = '請填入此供應商的 API 金鑰。';
      error.hidden = false;
      apiKey.focus();
      return;
    }
    const options = { provider:provider.value, model:selectedModel, sourceLang:language.value,
      sampleFps:rate.valueAsNumber, frameWidth:Number(width.value), smartAccuracy:smart.checked, scope:scope.value };
    try { options.region=getRegion(); } catch(e){error.hidden=false;error.textContent=e.message;return;}
    options.contentMode=$('ocrContentMode').value;
    options.resultMode=$('ocrResultMode').value;
    if(!isLocal && budget.value!=='')options.maxNewRequests=budget.valueAsNumber;
    const previousPreview=cancelPlan();
    let job;
    starting = true;
    $('ocrStart').disabled = true;
    controls.forEach(control => { control.disabled = true; });
    scope.disabled = true;
    updateSampleFpsTiers();
    try {
      if(previousPreview)await previousPreview;
      if(!session.isCurrent()||!ownsWorkspace())return;
      const persisted = { ...options };
      delete persisted.scope;delete persisted.resultMode;delete persisted.maxNewRequests;
      persisted.region=options.region??null;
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
      controls.forEach(control => { control.disabled = false; });
      updateCustomModel();
      scope.disabled = false;
      updateKeyStatus();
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
      <p id="ocrBackgroundHelp" class="asr-helper">縮小後於背景繼續執行，可由頂部工具列查看進度。</p>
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
    $('ocrBackgroundHelp').hidden = !active;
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
