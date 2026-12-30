// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(ROOT, 'src', 'styles.css'), 'utf8');

describe('字幕列表目前播放與選取提示', () => {
  beforeAll(() => {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    document.body.innerHTML = '<div class="sublist"><div class="sub-row sel active"><span class="idx">1</span></div></div>';
  });

  it('黃色選取條加粗至 8px，連同左內距仍只占原有 13px，切換時文字不位移', () => {
    const row = document.querySelector('.sub-row');
    const selected = getComputedStyle(row);
    expect(selected.borderLeftWidth).toBe('8px');
    const selectedPadding = selected.paddingLeft;
    expect(parseFloat(selectedPadding) + parseFloat(selected.borderLeftWidth)).toBe(13);

    row.classList.remove('sel');
    const unselected = getComputedStyle(row);
    expect(unselected.borderLeftWidth).toBe('8px');
    expect(unselected.borderLeftColor).toBe('rgba(0, 0, 0, 0)');
    expect(unselected.paddingLeft).toBe(selectedPadding);
  });

  it('藍色目前播放條是 8px，與黃色選取條並排時都清楚可見', () => {
    const row = document.querySelector('.sub-row');
    row.classList.add('sel', 'active');
    expect(getComputedStyle(row).boxShadow).toMatch(/inset\s+8px\s+0\s+0/);
  });

  it('黃色選取條不做漸變等待，狀態改變同一幀就顯示', () => {
    const rowRules = [...css.matchAll(/\.sub-row\s*\{([^}]+)\}/g)].map(match => match[1]);
    const transitions = rowRules.flatMap(rule => (
      [...rule.matchAll(/transition\s*:\s*([^;]+)/g)].map(match => match[1])
    ));
    expect(transitions.length).toBeGreaterThan(0);
    for(const transition of transitions){
      expect(transition).not.toMatch(/(^|,)\s*all(?:\s|,|$)/);
      expect(transition).not.toContain('border-color');
    }
  });

  it('各種字幕警示底色不會覆蓋黃色選取條', () => {
    const row = document.querySelector('.sub-row');
    const variants = ['blank', 'two-line', 'no-time', 'multi-line', 'overlap', 'search-hit', 'contains-match', 'swap-src'];
    row.className = 'sub-row sel';
    const selectedColor = getComputedStyle(row).borderLeftColor;

    for(const variant of variants){
      row.className = `sub-row sel ${variant}`;
      expect(getComputedStyle(row).borderLeftColor, variant).toBe(selectedColor);
    }
  });

  it('上字幕模式沿用既有規則：隱藏藍色目前播放條但保留黃色選取條', () => {
    const row = document.querySelector('.sub-row');
    row.className = 'sub-row sel active';
    const selectedColor = getComputedStyle(row).borderLeftColor;

    document.body.classList.add('sub-mode-on');
    const subMode = getComputedStyle(row);
    expect(subMode.boxShadow).toBe('none');
    expect(subMode.borderLeftColor).toBe(selectedColor);
    document.body.classList.remove('sub-mode-on');
  });

  it('選取並聚焦字幕列時不顯示瀏覽器預設白色外框，同時保留交換模式的青色外框', () => {
    const row = document.querySelector('.sub-row');
    row.setAttribute('tabindex', '-1');
    row.className = 'sub-row sel primary';
    row.focus();
    expect(document.activeElement).toBe(row);
    expect(getComputedStyle(row).outlineStyle).toBe('none');

    row.className = 'sub-row sel swap-src';
    expect(getComputedStyle(row).outline).toMatch(/2px solid/);
  });

  it('時間碼左起點與字幕文字左起點保持像素級垂直對齊', () => {
    const row = document.querySelector('.sub-row');
    row.className = 'sub-row';
    row.innerHTML = '<div class="idx">1</div><div class="body"><div class="times"><span class="tin">00:21:25:20</span></div><div class="txt">在下伊萊賈</div></div>';
    const timesStyle = getComputedStyle(row.querySelector('.times'));
    const txtStyle = getComputedStyle(row.querySelector('.txt'));
    const timesLeftOffset = (parseFloat(timesStyle.paddingLeft) || 0) + (parseFloat(timesStyle.borderLeftWidth) || 0);
    const txtLeftOffset = (parseFloat(txtStyle.paddingLeft) || 0) + (parseFloat(txtStyle.borderLeftWidth) || 0);
    expect(timesLeftOffset).toBe(txtLeftOffset);
  });

  it('窄側欄樣式展開按鈕在 hover 時維持透明底色，不會遮蓋底下的樣式名稱膠囊', () => {
    expect(css).toMatch(/\.sub-row\s+\.style-disclosure:hover:not\(:disabled\)\s*\{[^}]*background\s*:\s*transparent/);
  });

  it('字幕列表兩行套用淺紫色底色、三行以上套用淺紅色底色，搜尋命中列（含兩行）一律套用淺綠色底色', () => {
    const row = document.querySelector('.sub-row');
    row.className = 'sub-row two-line';
    expect(getComputedStyle(row).backgroundColor).toBe('rgba(192, 132, 252, 0.22)');

    row.className = 'sub-row multi-line';
    expect(getComputedStyle(row).backgroundColor).toBe('rgba(248, 113, 113, 0.24)');

    row.className = 'sub-row search-hit';
    expect(getComputedStyle(row).backgroundColor).toBe('rgba(74, 222, 128, 0.18)');

    row.className = 'sub-row two-line search-hit';
    expect(getComputedStyle(row).backgroundColor).toBe('rgba(74, 222, 128, 0.18)');
  });
});
