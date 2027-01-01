import { State } from './state.js';
import { Project } from './project.js';
import { History, recordHistory } from './history.js';
import { openModal, setStatus } from './ui.js';
import { emit } from './events.js';
import { projectCanvasSize, validProjectCanvas, MAX_CANVAS_DIMENSION } from './project-canvas.js';
import { prepareProjectCanvasPreview, cancelProjectCanvasPreview, syncProjectCanvasPreview } from './project-canvas-preview.js';

function describeCanvasAspect(width, height) {
  const w = Number(width), h = Number(height);
  if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) return '';
  const r = w / h;
  const known = [
    [16 / 9, '16:9'],
    [9 / 16, '9:16'],
    [1, '1:1'],
    [4 / 3, '4:3'],
    [3 / 4, '3:4'],
    [4 / 5, '4:5'],
    [21 / 9, '21:9'],
    [2048 / 858, '2.39:1'],
    [1998 / 1080, '1.85:1'],
    [4096 / 2160, '1.90:1'],
  ];
  for (const [target, label] of known) {
    if (Math.abs(r - target) / target < 0.012) return label;
  }
  return r >= 1 ? `${r.toFixed(2)}:1` : `1:${(1 / r).toFixed(2)}`;
}

export function showProjectSettings() {
  const ownsWorkspace = Project.captureWorkspaceOwnership();
  const ownsHistory = History.captureOwnership();
  const initial = State.projectCanvas;
  const { width, height } = projectCanvasSize();
  let release = () => {};
  let applying = false;
  const owns = () => session.isCurrent() && ownsWorkspace() && ownsHistory() && State.projectCanvas === initial;
  const discard = () => { release(); cancelProjectCanvasPreview(); };
  const session = openModal('專案畫布設定', `
    <div class="project-canvas-form">
    <div class="project-canvas-field"><label for="projectCanvasMode">尺寸來源</label>
    <select id="projectCanvasMode">
      <option value="auto" ${!initial ? 'selected' : ''}>自動（依主影片，預設 1920 × 1080）</option>
      <option value="custom" ${initial ? 'selected' : ''}>自訂</option>
    </select></div>
    <div class="project-canvas-field"><label for="projectCanvasPreset">常用尺寸</label>
    <select id="projectCanvasPreset">
      <option value="">選擇預設…</option>
      <optgroup label="橫式 16:9 / 廣播">
        <option value="1920x1080">1920 × 1080（Full HD 16:9）</option>
        <option value="3840x2160">3840 × 2160（4K UHD 16:9）</option>
        <option value="1280x720">1280 × 720（HD 16:9）</option>
      </optgroup>
      <optgroup label="影院 DCI">
        <option value="4096x2160">4096 × 2160（4K DCI 1.90:1）</option>
        <option value="2048x858">2048 × 858（2K Scope 2.39:1）</option>
        <option value="4096x1716">4096 × 1716（4K Scope 2.39:1）</option>
        <option value="1998x1080">1998 × 1080（2K Flat 1.85:1）</option>
        <option value="3996x2160">3996 × 2160（4K Flat 1.85:1）</option>
      </optgroup>
      <optgroup label="直式與社群">
        <option value="2160x3840">2160 × 3840（4K 直式 9:16）</option>
        <option value="1080x1350">1080 × 1350（社群直式 4:5）</option>
        <option value="1080x1920">1080 × 1920（FHD 直式 9:16）</option>
        <option value="1080x1080">1080 × 1080（正方形 1:1）</option>
      </optgroup>
    </select></div>
    <div class="project-canvas-dimensions project-canvas-dimensions--with-swap">
      <div class="project-canvas-field"><label for="projectCanvasWidth">寬度（px）</label><input id="projectCanvasWidth" type="number" min="2" max="${MAX_CANVAS_DIMENSION}" step="1" value="${width}" aria-describedby="projectCanvasError"></div>
      <button type="button" id="projectCanvasSwap" class="project-canvas-swap-btn" title="直橫寬高對調" aria-label="寬度與高度對調">⇄</button>
      <div class="project-canvas-field"><label for="projectCanvasHeight">高度（px）</label><input id="projectCanvasHeight" type="number" min="2" max="${MAX_CANVAS_DIMENSION}" step="1" value="${height}" aria-describedby="projectCanvasError"></div>
    </div>
    <p id="projectCanvasError" class="project-canvas-error" role="alert" hidden></p>
    <div class="project-canvas-summary"><span>目前畫布</span><output id="projectCanvasSummary" for="projectCanvasMode projectCanvasWidth projectCanvasHeight"></output></div>
    </div>`, [
      { label: '取消', act: () => session.close() },
      { label: '套用', primary: true, enterDefault: true, id: 'projectCanvasApply', act: async () => {
        if (applying) return;
        if (!owns()) {
          discard(); session.close(); return;
        }
        const next = mode.value === 'auto' ? null : { width: Number(w.value), height: Number(h.value) };
        if (next && !validProjectCanvas(next)) {
          showError('請輸入 2–8192 的整數寬高（上限 8192 × 4320）。');
          const invalid=[w,h].filter(input=>!Number.isInteger(Number(input.value))||Number(input.value)<2||Number(input.value)>MAX_CANVAS_DIMENSION);
          const fields=invalid.length?invalid:[w,h];
          fields.forEach(input=>input.setAttribute('aria-invalid','true'));fields[0].focus();
          return;
        }
        clearError();
        if (next?.width !== initial?.width || next?.height !== initial?.height) {
          applying = true;
          sync();
          const button = document.getElementById('projectCanvasApply');
          button.disabled = true;
          button.textContent = '套用中…';
          try {
            if (!await prepareProjectCanvasPreview(next, owns)) {
              if (session.isCurrent()) session.close();
              return;
            }
          } catch (error) {
            if (owns()) {
              showError('無法套用畫布：' + (error?.message || error) + '。請重試。');
              void syncProjectCanvasPreview();
            }
            return;
          } finally {
            applying = false;
            if (owns()) { button.disabled = false; button.textContent='套用'; sync(); }
          }
          if (!owns()) return;
          State.projectCanvas = next;
          recordHistory('設定專案畫布');
          emit('render:all');
          emit('render:trackStyle');
          emit('project:canvasChanged');
        }
        release();
        session.close({ committed: true });
        const size = projectCanvasSize();
        setStatus(`專案畫布：${size.width} × ${size.height}${next ? '' : '（自動）'}`, 'ok');
      } },
    ], { onDismiss: discard, onReplaced: discard, width: '440px' });
  const mode = document.getElementById('projectCanvasMode');
  const w = document.getElementById('projectCanvasWidth'), h = document.getElementById('projectCanvasHeight');
  const preset = document.getElementById('projectCanvasPreset');
  const swapBtn = document.getElementById('projectCanvasSwap');
  const showError = message => {const error=document.getElementById('projectCanvasError');error.textContent=message;error.hidden=!message;};
  const clearError = () => {showError('');for(const input of [w,h])input.removeAttribute('aria-invalid');};
  const sync = () => {
    w.disabled = h.disabled = applying || mode.value === 'auto';
    mode.disabled = preset.disabled = applying;
    if (swapBtn) swapBtn.disabled = applying;
    const size=mode.value==='auto'?projectCanvasSize({...State,projectCanvas:null}):{width:Number(w.value),height:Number(h.value)};
    const valid = mode.value==='auto'||validProjectCanvas(size);
    const aspect = valid ? describeCanvasAspect(size.width, size.height) : '';
    document.getElementById('projectCanvasSummary').textContent=valid
      ? `${size.width} × ${size.height}${aspect ? ` · ${aspect}` : ''}${mode.value==='auto'?'（自動）':''}`
      : '請輸入有效尺寸';
    document.querySelector('.project-canvas-form').setAttribute('aria-busy',String(applying));
  };
  swapBtn?.addEventListener('click', () => {
    if (applying) return;
    const curSize = mode.value === 'auto'
      ? projectCanvasSize({ ...State, projectCanvas: null })
      : { width: Number(w.value), height: Number(h.value) };
    w.value = String(curSize.height);
    h.value = String(curSize.width);
    mode.value = 'custom';
    const matchKey = `${w.value}x${h.value}`;
    preset.value = [...preset.options].some(o => o.value === matchKey) ? matchKey : '';
    clearError();
    sync();
  });
  mode.addEventListener('change', () => {clearError();sync();});
  preset.addEventListener('change', () => {
    if (!preset.value) return;
    [w.value, h.value] = preset.value.split('x');
    mode.value = 'custom'; clearError(); sync();
  });
  for (const input of [w, h]) input.addEventListener('input', () => { preset.value = '';clearError();sync(); });
  sync();
  release = Project.onWorkspaceInvalidated(() => { discard(); session.close(); });
  return session;
}
