/* ==============================================================================
   SUB Tool — 精準無干擾按鍵操作回饋 (src/key-feedback.js)
   ==============================================================================
   僅針對「無明顯畫面位移」的狀態切換與打點／剪輯快捷鍵，提供：
   1. 目標工具列控制項 `.is-key-pulse` 280ms 觸覺微閃
   2. 左下角 `#keyFeedbackHud` 鍵帽膠囊 1.05s 自動淡出（不進 #videoWrap、不擋 mpv 與字幕）
============================================================================== */
import { $ } from './dom.js';

const _pulseTimers = new WeakMap();
let _keyHudTimer = null;
let _keyHudHideTimer = null;

export function showKeyFeedback(keyLabel, actionLabel, { targetSelector = '' } = {}) {
  if (typeof document === 'undefined') return;
  if (targetSelector) {
    const ctrl = document.querySelector(targetSelector);
    if (ctrl && ctrl.classList) {
      clearTimeout(_pulseTimers.get(ctrl));
      ctrl.classList.remove('is-key-pulse');
      void ctrl.offsetWidth;
      ctrl.classList.add('is-key-pulse');
      _pulseTimers.set(ctrl, setTimeout(() => {
        ctrl.classList.remove('is-key-pulse');
      }, 280));
    }
  }
  const hud = $('keyFeedbackHud');
  if (!hud || !keyLabel || !actionLabel) return;
  clearTimeout(_keyHudTimer);
  clearTimeout(_keyHudHideTimer);
  const wasVisible = !hud.hidden && hud.classList.contains('show');
  const kbd = document.createElement('kbd');
  kbd.className = 'kf-key';
  kbd.textContent = String(keyLabel);
  const lbl = document.createElement('span');
  lbl.className = 'kf-label';
  lbl.textContent = String(actionLabel);
  hud.replaceChildren(kbd, lbl);
  hud.hidden = false;
  hud.classList.add('show');
  if (wasVisible) {
    hud.classList.remove('kf-bump');
    void hud.offsetWidth;
    hud.classList.add('kf-bump');
  }
  _keyHudTimer = setTimeout(() => {
    hud.classList.remove('show', 'kf-bump');
    _keyHudHideTimer = setTimeout(() => {
      if (!hud.classList.contains('show')) hud.hidden = true;
    }, 160);
  }, 1050);
}
