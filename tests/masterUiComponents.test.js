// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/ui.js', () => ({
  renderCurrentTimecode: vi.fn(),
  setStatus: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../src/substyle.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    ensureFontLoaded: vi.fn(() => Promise.resolve()),
  };
});

import { State } from '../src/state.js';
import { initFontCombobox, syncFontCombobox, closeFontCombobox } from '../src/font-combobox.js';
import { showSettingsModal } from '../src/settings.js';
import { renderHardwareSummaryCards } from '../src/process-monitor-dialog.js';

const compareHtml = readFileSync(resolve(process.cwd(), 'electron/compare.html'), 'utf8');

function mountFontComboboxFixture() {
  document.body.innerHTML = `
    <div id="trackStyle" class="track-style">
      <div class="ts-group ts-font-group">
        <select id="tsFont" aria-label="字幕字型" hidden aria-hidden="true" tabindex="-1">
          <option value="更紗黑體">更紗黑體</option>
          <option value="台北黑體">台北黑體</option>
          <option value="思源宋體">思源宋體</option>
          <option value="__custom">匯入自訂字型...</option>
        </select>
        <div class="combobox ts-font-combobox" id="tsFontCombobox">
          <div class="input-group">
            <input type="text" class="input-group-field" id="tsFontInput" role="combobox" aria-expanded="false" aria-controls="tsFontListbox" aria-autocomplete="list" autocomplete="off">
            <button type="button" class="combobox-toggle" id="tsFontToggle" tabindex="-1" aria-label="展開字型清單">
              <svg class="icon" viewBox="0 0 16 16"></svg>
            </button>
          </div>
          <div id="tsFontListbox" class="listbox" role="listbox" aria-label="字幕字型清單" hidden></div>
          <div class="combobox-status visually-hidden" id="tsFontStatus" role="status" aria-live="polite"></div>
        </div>
      </div>
    </div>
  `;
}

describe('Master UI 原生元件契約整合', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.body.className = '';
    State.performanceMode = 'auto';
    State.keymap = {
      toggle_play_pause: [{ key: ' ' }],
      export_video: [{ key: 'e', ctrl: true }],
    };
    State.defaultKeymap = structuredClone(State.keymap);
    vi.clearAllMocks();
  });

  afterEach(() => {
    closeFontCombobox();
    document.getElementById('settingsCancelBtn')?.click();
    vi.restoreAllMocks();
  });

  it('字型 Combobox 支援關鍵字即時篩選、鍵盤選字、零結果自動聚焦匯入自訂字型與停用同步', () => {
    mountFontComboboxFixture();
    initFontCombobox();

    const select = document.getElementById('tsFont');
    const input = document.getElementById('tsFontInput');
    const toggle = document.getElementById('tsFontToggle');
    const listbox = document.getElementById('tsFontListbox');
    const changes = [];
    select.addEventListener('change', () => changes.push(select.value));

    expect(input.value).toBe('更紗黑體');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(listbox.hidden).toBe(true);

    // 輸入關鍵字篩選並按 Enter 套用
    input.value = '宋';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(listbox.hidden).toBe(false);

    const visibleForSong = [...listbox.querySelectorAll('.listbox-option:not([hidden])')];
    expect(visibleForSong.map(el => el.dataset.value)).toEqual(['思源宋體', '__custom']);
    expect(visibleForSong[0].getAttribute('aria-selected')).toBe('true');

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(select.value).toBe('思源宋體');
    expect(input.value).toBe('思源宋體');
    expect(listbox.hidden).toBe(true);
    expect(changes).toEqual(['思源宋體']);

    // 無相符字型時顯示空狀態，且釘選的 listbox-action（匯入自訂字型）維持可見並成為預設作用項
    input.value = '不存在的字型XYZ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const emptyEl = listbox.querySelector('.listbox-empty');
    expect(emptyEl.hidden).toBe(false);
    expect(emptyEl.textContent).toContain('不存在的字型XYZ');
    const visibleOnEmpty = [...listbox.querySelectorAll('.listbox-option:not([hidden])')];
    expect(visibleOnEmpty).toHaveLength(1);
    expect(visibleOnEmpty[0].classList.contains('listbox-action')).toBe(true);
    expect(visibleOnEmpty[0].getAttribute('aria-selected')).toBe('true');

    // Escape 收合清單並還原為目前生效字型名稱
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(listbox.hidden).toBe(true);
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.value).toBe('思源宋體');

    // ArrowDown 展開並循環移動，停用時立即收合
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(listbox.hidden).toBe(false);
    select.disabled = true;
    syncFontCombobox();
    expect(listbox.hidden).toBe(true);
    expect(input.disabled).toBe(true);
    expect(toggle.disabled).toBe(true);
  });

  it('設定視窗具備 Segmented 效能模式切換與 Chip 分類篩選（衝突時自動重置分類）', () => {
    showSettingsModal();
    const perfGroup = document.getElementById('settingsPerfMode');
    expect(perfGroup?.getAttribute('role')).toBe('radiogroup');
    expect(perfGroup?.classList.contains('segmented')).toBe(true);

    const lowSpecRadio = perfGroup.querySelector('input[value="low-spec"]');
    lowSpecRadio.checked = true;
    lowSpecRadio.dispatchEvent(new Event('change', { bubbles: true }));
    expect(State.performanceMode).toBe('low-spec');
    expect(document.body.classList.contains('low-spec')).toBe(true);

    const balancedRadio = perfGroup.querySelector('input[value="balanced"]');
    balancedRadio.checked = true;
    balancedRadio.dispatchEvent(new Event('change', { bubbles: true }));
    expect(State.performanceMode).toBe('balanced');
    expect(document.body.classList.contains('low-spec')).toBe(false);

    // 點擊「匯出」分類 Chip 只顯示匯出類快捷鍵
    const chipBar = document.getElementById('settingsCategoryChips');
    const exportRadio = chipBar.querySelector('input[value="匯出"]');
    exportRadio.checked = true;
    exportRadio.dispatchEvent(new Event('change', { bubbles: true }));

    expect(document.getElementById('settings-row-export_video').hidden).toBe(false);
    expect(document.getElementById('settings-row-open_queue_monitor').hidden).toBe(false);
    expect(document.getElementById('settings-row-toggle_play_pause').hidden).toBe(true);
    expect(document.getElementById('settingsSearchClear').hidden).toBe(false);

    // 疊加搜尋關鍵字後同時縮小範圍並即時更新分類計數徽章
    const search = document.getElementById('settingsSearch');
    search.value = '佇列';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.getElementById('settings-row-export_video').hidden).toBe(true);
    expect(document.getElementById('settings-row-open_queue_monitor').hidden).toBe(false);
    expect(chipBar.querySelector('[data-category-count="匯出"]').textContent).toBe('1');

    // 在「匯出」分類錄製與「播放控制」衝突的 Space 時，自動重置分類與搜尋以揭示衝突列
    const exportInput = document.getElementById('settings-input-export_video-0');
    exportInput.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(chipBar.querySelector('input[value=""]').checked).toBe(true);
    expect(document.getElementById('settings-row-toggle_play_pause').hidden).toBe(false);
  });

  it('處理程序監看使用原生語意化 <meter> 並綁定 low / high / optimum 閾值', () => {
    const wrap = document.createElement('div');
    wrap.innerHTML = renderHardwareSummaryCards({
      totalCpuPercent: 62.4,
      logicalCores: 16,
      totalCpuThreads: 10.0,
      totalGpuPercent: 91,
      gpuSummary: { name: 'RTX 5060 Ti', encodePercent: 91 },
    });
    const meters = [...wrap.querySelectorAll('meter.meter.proc-hw-meter')];
    expect(meters).toHaveLength(2);
    expect(meters[0].getAttribute('optimum')).toBe('0');
    expect(meters[0].getAttribute('low')).toBe('50');
    expect(meters[0].getAttribute('high')).toBe('85');
    expect(meters[0].getAttribute('value')).toBe('62.4');
    expect(meters[1].getAttribute('optimum')).toBe('0');
    expect(meters[1].getAttribute('value')).toBe('91.0');
    expect(meters[1].getAttribute('aria-label')).toContain('RTX 5060 Ti');
  });

  it('字幕比對視窗採用 role="switch" 開關、各類差異計數徽章並遵守全站無預設焦點外框規範', () => {
    const callbacks = [];
    const dom = new JSDOM(compareHtml, {
      runScripts: 'dangerously',
      beforeParse(window) {
        window.subtool = {
          onUpdateData: cb => callbacks.push(cb),
          sendCommand: () => {},
        };
      },
    });
    const doc = dom.window.document;
    const hideSwitch = doc.getElementById('hideIdentical');
    expect(hideSwitch.getAttribute('role')).toBe('switch');
    expect(hideSwitch.hasAttribute('switch')).toBe(true);
    expect(hideSwitch.classList.contains('switch')).toBe(true);

    expect(doc.getElementById('countTime').hidden).toBe(true);
    callbacks[0]({
      revision: 1,
      plan: {
        tracks: [{ index: 0, name: 'A' }, { index: 1, name: 'B' }],
        selection: { leftTrack: 0, rightTrack: 1 },
        checks: { time: true, text: true, style: true },
        rows: [
          {
            left: { id: 'l1', startTimecode: '00:00:01:00', endTimecode: '00:00:02:00', text: '甲' },
            right: { id: 'r1', startTimecode: '00:00:01:05', endTimecode: '00:00:02:00', text: '乙' },
            leftIndex: 1,
            rightIndex: 1,
            difference: { missing: false, time: true, text: true, style: false, styleKeys: [], any: true },
            active: { missing: false, time: true, text: true, style: false, any: true },
          },
          {
            left: { id: 'l2', startTimecode: '00:00:03:00', endTimecode: '00:00:04:00', text: '同' },
            right: { id: 'r2', startTimecode: '00:00:03:00', endTimecode: '00:00:04:00', text: '同' },
            leftIndex: 2,
            rightIndex: 2,
            difference: { missing: false, time: false, text: false, style: true, styleKeys: ['fontSize'], any: true },
            active: { missing: false, time: false, text: false, style: true, any: true },
          },
        ],
      },
    });

    expect(doc.getElementById('countTime').hidden).toBe(false);
    expect(doc.getElementById('countTime').textContent).toBe('1');
    expect(doc.getElementById('countText').textContent).toBe('1');
    expect(doc.getElementById('countStyle').textContent).toBe('1');

    const styleText = doc.querySelector('style').textContent;
    expect(styleText).not.toMatch(/focus-visible[^}]*outline\s*:\s*2px\s+solid/);
    dom.window.close();
  });

  it('樣式面板單列使用 overflow-x:clip 避免假垂直捲軸，且時間軸語言徽章具備對稱置中補償', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
    const tsLineRule = css.match(/\.ts-line\{[^}]+\}/)?.[0] || '';
    const trackStyleRule = css.match(/\.track-style\{[^}]+\}/)?.[0] || '';
    const glangSubRule = css.match(/\.tl-gtrack \.glang\.has-lang\.is-dual \.glang-sub\{[^}]+\}/)?.[0] || '';
    expect(tsLineRule).toContain('overflow-x:clip');
    expect(tsLineRule).not.toContain('overflow-x:hidden');
    expect(trackStyleRule).not.toContain('scrollbar-gutter');
    expect(glangSubRule).toContain('padding:4px');
  });
});
