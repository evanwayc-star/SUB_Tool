import { $, setEnterDefault } from './dom.js';
import { Media } from './media.js';
import { Project } from './project.js';
import { DESK, State } from './state.js';
import { secToEncore } from './time.js';
import { openModal, showToast } from './ui.js';
import { capturePlayheadOcrCanvas, encodePlayheadOcrRegion } from './playhead-ocr-frame.js';
import { mountPlayheadOcrRegion } from './playhead-ocr-region.js';
import { commitPlayheadOcrCue, PLAYHEAD_OCR_DURATION_SECONDS } from './playhead-ocr-cue.js';
import {
  FRAME_TEXT_LANGUAGES,
  FRAME_TEXT_LOCAL_MODELS,
  SCREEN_TEXT_MODELS,
  SCREEN_TEXT_DEFAULT_MODELS,
  SCREEN_TEXT_DEFAULTS,
  isHybridScreenTextProvider,
  cloudKeyProviderFor,
} from '../shared/screen-text-options.cjs';

const selectableLanguages = ['chi_tra', 'chi_sim', 'eng', 'jpn', 'kor'];
const CUSTOM_MODEL_OPTION = '__custom__';
const CLOUD_API_KEY_LINKS = Object.freeze({
  openai: Object.freeze({ label: '取得 OpenAI API Key ↗', url: 'https://platform.openai.com/api-keys' }),
  gemini: Object.freeze({ label: '取得 Google 免費 API Key ↗', url: 'https://aistudio.google.com/app/apikey' }),
});
const LOCAL_MODEL_LABELS = Object.freeze({
  'ppocr-v5-gpu': 'PP-OCRv5 + OpenCV 視覺增強（預設・GPU 加速）',
  'ppocr-v5-server': 'PP-OCRv5 Server 高精度版（GPU 加速・165 MB）',
  'ppocr-v5-fast': 'PP-OCRv5 極速單通（GPU 加速）',
});

// Repeated captures in the same editing session usually share language, engine, model, and subtitle style.
let lastLanguages = [], lastWhiteSubtitles = false;
let lastProvider = 'local';
const lastModels = {
  local: SCREEN_TEXT_DEFAULT_MODELS.local,
  'hybrid-gemini': SCREEN_TEXT_DEFAULT_MODELS['hybrid-gemini'],
  'hybrid-openai': SCREEN_TEXT_DEFAULT_MODELS['hybrid-openai'],
  openai: SCREEN_TEXT_DEFAULT_MODELS.openai,
  gemini: SCREEN_TEXT_DEFAULT_MODELS.gemini,
};
const lastCustomModels = { 'hybrid-gemini': '', 'hybrid-openai': '', openai: '', gemini: '' };

export async function openPlayheadOcr() {
  if (!DESK?.recognizeFrameText) {
    showToast('請在桌面版使用播放點本機 OCR。');
    return;
  }
  if ($('modalBg')?.classList.contains('show') && $('playheadOcrStatus')) return;

  const time = Media.displayTime();
  const { fps, dropFrame } = State;
  const ownsWorkspace = Project.captureWorkspaceOwnership();
  const controller = new AbortController();
  const { signal } = controller;
  // Freeze the keypress frame before opening the selector. Encoding waits for the user's crop.
  const capture = capturePlayheadOcrCanvas(time, { signal });
  let frame, originalText, disposeRegion, unsubscribe;
  let selection = null, active = null, cancellation = Promise.resolve();
  let phase = 'capture';
  let hasApiKey = {}, storedScreenSettings = null, savingKey = false;
  let serverModelStatus = null, serverModelError = '', unsubServerProgress = null;
  function clearKeyInput() {
    const keyEl = $('playheadOcrApiKey');
    if (keyEl) keyEl.value = '';
  }
  function stopAttempt() {
    const job = active;
    if (!job) return;
    active = null;
    job.controller.abort();
    if (job.requestId) cancellation = Promise.resolve(DESK.cancelFrameText?.(job.requestId)).catch(() => {});
  }
  const dismiss = () => {
    clearKeyInput();
    controller.abort();
    stopAttempt();
    disposeRegion?.();
    unsubscribe?.();
    unsubServerProgress?.();
    unsubServerProgress = null;
    frame = null;
  };
  const languages = selectableLanguages.map(id =>
    `<label><input type="checkbox" value="${id}"${lastLanguages.includes(id) ? ' checked' : ''}>${FRAME_TEXT_LANGUAGES[id]}</label>`).join('');
  const modal = openModal('辨識播放點文字', `<div class="recognition-review">
    <p id="playheadOcrStatus" role="status">正在擷取播放點畫格…</p>
    <div id="playheadOcrOptions" hidden>
      <div class="playhead-ocr-engine-row">
        <label class="playhead-ocr-select-field">
          <span>辨識引擎</span>
          <select id="playheadOcrProvider">
            <option value="local">本機離線 OCR（免金鑰）</option>
            <option value="hybrid-gemini">混合高精度：PP-OCRv5 (Det.) + Gemini (Rec.)</option>
            <option value="hybrid-openai">混合高精度：PP-OCRv5 (Det.) + OpenAI (Rec.)</option>
            <option value="openai">OpenAI（雲端 API）</option>
            <option value="gemini">Google Gemini（雲端 API）</option>
          </select>
        </label>
        <label class="playhead-ocr-select-field playhead-ocr-model-field">
          <span>模型</span>
          <select id="playheadOcrModel"></select>
        </label>
        <label id="playheadOcrCustomModelField" class="playhead-ocr-select-field" hidden>
          <span>自訂模型</span>
          <input id="playheadOcrCustomModel" type="text" maxlength="128" autocomplete="off" spellcheck="false" placeholder="輸入模型 ID">
        </label>
      </div>
      <div id="playheadOcrServerRow" class="ocr-server-model-row" hidden>
        <span id="playheadOcrServerStatus" class="ocr-server-model-status" role="status">正在檢查高精度模型…</span>
        <button type="button" id="playheadOcrServerBtn" class="asr-compact-button" hidden>下載模型</button>
      </div>
      <div id="playheadOcrKeyRow" class="playhead-ocr-key-row" hidden>
        <div class="playhead-ocr-key-head">
          <span id="playheadOcrKeyStatus" class="playhead-ocr-key-status" role="status"></span>
          <button type="button" id="playheadOcrKeyHelp" class="asr-inline-link" hidden></button>
        </div>
        <div class="playhead-ocr-key-controls">
          <input id="playheadOcrApiKey" type="password" autocomplete="off" spellcheck="false" placeholder="輸入 API 金鑰（與畫面文字辨識共用）">
          <button type="button" id="playheadOcrSaveKeyBtn" class="asr-compact-button">儲存金鑰</button>
        </div>
      </div>
      <div class="playhead-ocr-sub-row">
        <details class="playhead-ocr-languages"><summary id="playheadOcrLanguageSummary">辨識語言</summary>
          <fieldset class="playhead-ocr-language-list"><legend>留空自動辨識</legend>${languages}</fieldset>
        </details>
        <label class="playhead-ocr-check"><input type="checkbox" id="playheadOcrWhite"${lastWhiteSubtitles ? ' checked' : ''}>白字字幕增強</label>
      </div>
    </div>
    <div id="playheadOcrRegion" hidden></div>
    <div id="playheadOcrLabel" hidden><label>字幕文字<textarea id="playheadOcrText" rows="5" dir="auto" aria-describedby="playheadOcrHint"></textarea></label>
    <p id="playheadOcrHint" class="cue-edit-hint">Enter 建立字幕 · Shift+Enter 換行</p></div>
    </div>`, [
    { label:'取消', act:() => modal.close() },
    { label:'開始辨識', id:'playheadOcrStart', hidden:true, primary:true, act:recognize },
    { label:'返回框選', id:'playheadOcrBack', hidden:true, act:() => {
      stopAttempt();
      choose();
    } },
    { label:'重新框選', id:'playheadOcrReselect', hidden:true, act:() => choose() },
    { label:'建立字幕', id:'playheadOcrConfirm', hidden:true, primary:true, act:confirm },
  ], { width:'860px', closeOnBackdrop:false, onDismiss:dismiss, onReplaced:dismiss });

  const status = $('playheadOcrStatus'), region = $('playheadOcrRegion'), options = $('playheadOcrOptions');
  const editor = $('playheadOcrLabel'), input = $('playheadOcrText'), button = $('playheadOcrConfirm');
  const start = $('playheadOcrStart'), back = $('playheadOcrBack'), reselect = $('playheadOcrReselect');
  const providerSel = $('playheadOcrProvider'), modelSel = $('playheadOcrModel');
  const customModelField = $('playheadOcrCustomModelField'), customModelInput = $('playheadOcrCustomModel');
  const serverRow = $('playheadOcrServerRow'), serverStatusEl = $('playheadOcrServerStatus'), serverBtn = $('playheadOcrServerBtn');
  const keyRow = $('playheadOcrKeyRow'), keyStatus = $('playheadOcrKeyStatus'), keyHelp = $('playheadOcrKeyHelp'), apiKeyInput = $('playheadOcrApiKey'), saveKeyBtn = $('playheadOcrSaveKeyBtn');
  const current = () => modal.isCurrent() && !signal.aborted && ownsWorkspace();
  unsubscribe = Project.onWorkspaceInvalidated(() => modal.close());
  button.disabled = true;

  function renderModelOptions(prov) {
    const isLocal = prov === 'local';
    if (isLocal) {
      modelSel.innerHTML = FRAME_TEXT_LOCAL_MODELS.map(name =>
        `<option value="${name}">${LOCAL_MODEL_LABELS[name] || name}</option>`).join('');
      modelSel.value = FRAME_TEXT_LOCAL_MODELS.includes(lastModels.local)
        ? lastModels.local
        : SCREEN_TEXT_DEFAULT_MODELS.local;
    } else {
      const presets = SCREEN_TEXT_MODELS[prov] || SCREEN_TEXT_MODELS.openai;
      modelSel.innerHTML = presets.map(name =>
        `<option value="${name}">${name}${name === SCREEN_TEXT_DEFAULT_MODELS[prov] ? '（預設）' : ''}</option>`).join('')
        + `<option value="${CUSTOM_MODEL_OPTION}">自訂模型…</option>`;
      const preferred = lastModels[prov] || SCREEN_TEXT_DEFAULT_MODELS[prov];
      modelSel.value = (preferred === CUSTOM_MODEL_OPTION || presets.includes(preferred))
        ? preferred
        : SCREEN_TEXT_DEFAULT_MODELS[prov];
      customModelInput.value = lastCustomModels[prov] || '';
    }
    updateEngineUi();
  }

  function updateServerModelUi() {
    const showRow = providerSel.value === 'local' && modelSel.value === 'ppocr-v5-server';
    if (serverRow) serverRow.hidden = !showRow;
    if (!showRow || !serverStatusEl || !serverBtn) return;
    if (serverModelError) {
      serverStatusEl.textContent = serverModelError;
      serverStatusEl.classList.remove('is-ready');
      serverBtn.hidden = !DESK?.downloadPaddleServerModels;
      serverBtn.textContent = '重試下載';
      serverBtn.disabled = false;
      return;
    }
    if (serverModelStatus?.ready) {
      serverStatusEl.textContent = '✓ Server 高精度模型已就緒（離線可用）';
      serverStatusEl.classList.add('is-ready');
      serverBtn.hidden = true;
      return;
    }
    if (serverModelStatus?.downloading) {
      const total = serverModelStatus.totalBytes || 172619818;
      const done = serverModelStatus.downloadedBytes || 0;
      const pct = Number.isFinite(serverModelStatus.percent)
        ? Math.round(serverModelStatus.percent * 100)
        : Math.min(99, Math.round((done / total) * 100));
      serverStatusEl.textContent = `下載高精度模型中 ${pct}%（${Math.round(done / 1048576)} / ${Math.round(total / 1048576)} MB）…`;
      serverStatusEl.classList.remove('is-ready');
      serverBtn.hidden = !DESK?.cancelPaddleServerDownload;
      serverBtn.textContent = '取消下載';
      serverBtn.disabled = false;
      return;
    }
    serverStatusEl.textContent = serverModelStatus
      ? '尚未下載（約 165 MB，開始時亦會自動下載）'
      : '尚未下載（約 165 MB）';
    serverStatusEl.classList.remove('is-ready');
    serverBtn.hidden = !DESK?.downloadPaddleServerModels;
    serverBtn.textContent = '下載模型';
    serverBtn.disabled = false;
  }

  if (serverBtn) {
    serverBtn.onclick = async () => {
      if (serverModelStatus?.downloading) {
        void DESK?.cancelPaddleServerDownload?.();
        return;
      }
      if (!DESK?.downloadPaddleServerModels) return;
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
      try {
        const res = await DESK.downloadPaddleServerModels();
        if (!current()) return;
        serverModelStatus = res;
        serverModelError = '';
        updateServerModelUi();
        if (res?.ready) showToast('PP-OCRv5 Server 高精度模型已下載完成。');
      } catch (err) {
        if (!current()) return;
        const msg = err?.message || '下載 PP-OCRv5 Server 模型失敗。';
        serverModelStatus = { ...(serverModelStatus || {}), ready: false, downloading: false };
        serverModelError = /已取消/.test(msg) ? '' : msg;
        updateServerModelUi();
      }
    };
  }
  if (DESK?.onPaddleServerProgress) {
    unsubServerProgress = DESK.onPaddleServerProgress(info => {
      if (!current() || !info) return;
      serverModelError = '';
      serverModelStatus = { ...(serverModelStatus || {}), ...info };
      updateServerModelUi();
    });
  }
  if (DESK?.getPaddleServerStatus) {
    void DESK.getPaddleServerStatus().then(st => {
      if (!current() || !st) return;
      serverModelStatus = st;
      updateServerModelUi();
    }).catch(() => {});
  }

  function updateEngineUi() {
    const prov = providerSel.value;
    const isLocal = prov === 'local';
    const isHybrid = isHybridScreenTextProvider(prov);
    const keyProv = cloudKeyProviderFor(prov);
    const isCustom = !isLocal && modelSel.value === CUSTOM_MODEL_OPTION;
    customModelField.hidden = !isCustom;
    keyRow.hidden = isLocal;
    updateServerModelUi();
    if (!isLocal) {
      const ready = !!(keyProv && hasApiKey[keyProv]);
      const linkInfo = keyProv ? CLOUD_API_KEY_LINKS[keyProv] : null;
      keyStatus.textContent = ready
        ? (isHybrid ? '✓ 已沿用儲存的金鑰（本機框字＋雲端辨識）' : '✓ 已沿用儲存的金鑰')
        : '尚未設定金鑰';
      keyStatus.classList.toggle('is-ready', ready);
      if (keyHelp) {
        keyHelp.hidden = !linkInfo;
        keyHelp.textContent = linkInfo ? linkInfo.label : '';
        keyHelp.onclick = linkInfo ? e => {
          e?.preventDefault();
          if (DESK?.openExternal) {
            void Promise.resolve(DESK.openExternal(linkInfo.url)).catch(() => window.open(linkInfo.url, '_blank', 'noopener,noreferrer'));
          } else {
            window.open(linkInfo.url, '_blank', 'noopener,noreferrer');
          }
        } : null;
      }
      apiKeyInput.placeholder = ready ? '已儲存（留空沿用，或輸入新金鑰更新）' : '請輸入 API 金鑰（儲存後與畫面文字辨識共用）';
      saveKeyBtn.disabled = savingKey || !DESK?.saveScreenTextSettings;
    } else if (keyHelp) {
      keyHelp.hidden = true;
      keyHelp.textContent = '';
      keyHelp.onclick = null;
    }
  }

  providerSel.value = lastProvider;
  renderModelOptions(lastProvider);
  providerSel.onchange = () => {
    lastProvider = providerSel.value;
    clearKeyInput();
    renderModelOptions(lastProvider);
  };
  modelSel.onchange = () => {
    lastModels[providerSel.value] = modelSel.value;
    updateEngineUi();
    if (modelSel.value === CUSTOM_MODEL_OPTION) customModelInput.focus();
  };
  customModelInput.oninput = () => {
    lastCustomModels[providerSel.value] = customModelInput.value;
  };

  async function saveCloudKey(rawKey, targetProvider) {
    if (!DESK?.saveScreenTextSettings) throw new Error('目前版本不支援在此儲存 API 金鑰。');
    const base = storedScreenSettings || SCREEN_TEXT_DEFAULTS;
    const saved = await DESK.saveScreenTextSettings({
      provider: base.provider || SCREEN_TEXT_DEFAULTS.provider,
      keyProvider: targetProvider,
      model: base.model || SCREEN_TEXT_DEFAULT_MODELS[base.provider || SCREEN_TEXT_DEFAULTS.provider],
      sourceLang: base.sourceLang || SCREEN_TEXT_DEFAULTS.sourceLang,
      sampleFps: base.sampleFps || SCREEN_TEXT_DEFAULTS.sampleFps,
      frameWidth: base.frameWidth || SCREEN_TEXT_DEFAULTS.frameWidth,
      smartAccuracy: base.smartAccuracy ?? SCREEN_TEXT_DEFAULTS.smartAccuracy,
      ...(base.contentMode ? { contentMode: base.contentMode } : {}),
      region: base.region ?? null,
      ...(base.regions?.length > 1 ? { regions: base.regions } : {}),
      apiKey: rawKey,
    });
    storedScreenSettings = saved;
    hasApiKey = saved?.hasApiKey || { ...hasApiKey, [targetProvider]: true };
    clearKeyInput();
    updateEngineUi();
  }

  saveKeyBtn.onclick = async () => {
    const prov = providerSel.value;
    const keyProv = cloudKeyProviderFor(prov);
    if (!keyProv || savingKey) return;
    const rawKey = apiKeyInput.value.trim();
    if (!rawKey) {
      status.textContent = '請先輸入要儲存的 API 金鑰。';
      apiKeyInput.focus();
      return;
    }
    savingKey = true;
    updateEngineUi();
    try {
      await saveCloudKey(rawKey, keyProv);
      if (!current()) return;
      showToast('已儲存 API 金鑰，單張 OCR 與畫面文字辨識將共用此金鑰。');
    } catch (err) {
      if (current()) status.textContent = err?.message || '無法儲存 API 金鑰。';
    } finally {
      savingKey = false;
      if (current()) updateEngineUi();
    }
  };

  // 非同步載入已儲存的雲端金鑰狀態（不阻塞凍結畫格與本機辨識）
  if (DESK?.getScreenTextSettings) {
    void DESK.getScreenTextSettings().then(stored => {
      if (!current() || !stored) return;
      storedScreenSettings = stored;
      hasApiKey = stored.hasApiKey || {};
      updateEngineUi();
    }).catch(() => {});
  }

  function updateLanguages() {
    lastLanguages = [...options.querySelectorAll('fieldset input:checked')].map(field => field.value);
    $('playheadOcrLanguageSummary').textContent = '辨識語言 · ' +
      (lastLanguages.map(id => FRAME_TEXT_LANGUAGES[id]).join('、') || '自動');
  }
  options.querySelector('fieldset').onchange = updateLanguages;
  $('playheadOcrWhite').onchange = event => { lastWhiteSubtitles = event.target.checked; };
  updateLanguages();

  function updateSelection(value) {
    selection = value;
    start.disabled = selection?.length === 0;
    if (phase === 'select') {
      status.textContent = value === null ? '範圍：整張畫格' :
        (start.disabled ? '拖曳框選區域，或雙擊選取整張畫格' : '範圍：已框選區域');
    }
  }
  function choose(message) {
    if (!current() || !frame) return;
    phase = 'select';
    originalText = undefined;
    region.hidden = options.hidden = false;
    editor.hidden = true;
    start.style.display = '';
    back.style.display = reselect.style.display = button.style.display = 'none';
    button.disabled = true;
    setEnterDefault(button, false);
    setEnterDefault(start, true);
    updateSelection(selection);
    if (message) status.textContent = message;
  }

  async function recognize() {
    if (phase !== 'select' || !current() || start.disabled) return;
    const chosenProvider = providerSel.value;
    const isLocal = chosenProvider === 'local';
    const isHybrid = isHybridScreenTextProvider(chosenProvider);
    const keyProv = cloudKeyProviderFor(chosenProvider);
    const chosenModel = !isLocal && modelSel.value === CUSTOM_MODEL_OPTION
      ? customModelInput.value.trim()
      : modelSel.value;
    if (!isLocal && modelSel.value === CUSTOM_MODEL_OPTION && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(chosenModel)) {
      status.textContent = '請輸入有效的自訂雲端視覺模型名稱。';
      customModelInput.focus();
      return;
    }
    const typedKey = !isLocal ? apiKeyInput.value.trim() : '';
    if (!isLocal && !(keyProv && hasApiKey[keyProv]) && !typedKey) {
      status.textContent = `請先輸入並儲存 ${keyProv === 'openai' ? 'OpenAI' : 'Google Gemini'} 的 API 金鑰。`;
      apiKeyInput.focus();
      return;
    }
    phase = 'recognize';
    const job = { controller:new AbortController(), requestId:null };
    active = job;
    const ownsJob = () => current() && active === job;
    const chosenLanguages = lastLanguages.slice();
    const whiteSubtitles = lastWhiteSubtitles;
    region.hidden = options.hidden = true;
    start.style.display = 'none';
    back.style.display = '';
    setEnterDefault(start, false);
    status.textContent = isLocal
      ? (chosenModel === 'ppocr-v5-server'
        ? '正在以本機 PP-OCRv5 Server 高精度辨識…'
        : (selection ? '正在本機辨識框內文字…' : '正在本機辨識整張畫格…'))
      : (isHybrid
        ? `正在以 PP-OCRv5 (Det.) + ${keyProv === 'openai' ? 'OpenAI' : 'Gemini'}（${chosenModel}）混合辨識…`
        : `正在以 ${keyProv === 'openai' ? 'OpenAI' : 'Google Gemini'}（${chosenModel}）辨識…`);
    try {
      if (typedKey && keyProv) {
        await saveCloudKey(typedKey, keyProv);
        if (!ownsJob()) return;
      }
      const pngBase64 = await encodePlayheadOcrRegion(frame.canvas, selection, { signal:job.controller.signal, whiteSubtitles });
      await cancellation;
      if (!ownsJob()) return;
      job.requestId = crypto.randomUUID();
      const result = await DESK.recognizeFrameText({
        pngBase64,
        requestId: job.requestId,
        languages: chosenLanguages,
        provider: chosenProvider,
        model: chosenModel,
      });
      if (!ownsJob()) return;
      if (typeof result?.text !== 'string') throw new Error('辨識引擎沒有傳回文字結果。');
      originalText = input.value = result.text;
      phase = 'review';
      editor.hidden = false;
      back.style.display = 'none';
      reselect.style.display = button.style.display = '';
      setEnterDefault(button, true);
      const target = `OCR 軌 · ${secToEncore(frame.time, fps, dropFrame)} · ${PLAYHEAD_OCR_DURATION_SECONDS} 秒`;
      status.textContent = originalText.trim() ? target : `沒有辨識到文字，可重新框選或手動輸入。${target}`;
      button.disabled = !input.value.trim();
      input.focus({ preventScroll:true });
    } catch (error) {
      if (ownsJob()) choose((error.message || '畫面文字辨識失敗。') + ' 可重新框選。');
    } finally {
      if (active === job) active = null;
    }
  }
  function confirm() {
    if (phase !== 'review' || !current() || !input.value.trim()) return;
    try {
      commitPlayheadOcrCue({
        text: input.value,
        time: frame.time,
        fps,
        dropFrame,
        originalText,
        provider: providerSel.value === 'local' ? 'builtin' : providerSel.value,
      });
    } catch (error) {
      status.textContent = error.message;
      return;
    }
    dismiss();
    modal.close({ committed:true });
  }
  input.oninput = () => { button.disabled = !input.value.trim(); };
  input.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229
        || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && !button.disabled) confirm();
  };
  try {
    const captured = await capture;
    if (!current()) return;
    frame = captured;
    disposeRegion = mountPlayheadOcrRegion(region, frame.canvas, updateSelection, dragging => {
      start.disabled = dragging || selection?.length === 0;
    });
    choose();
  } catch (error) {
    if (current()) status.textContent = error.message || '無法取得播放點畫格。';
  }
}
