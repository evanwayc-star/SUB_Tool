/* 右鍵選單標籤的圖示／文字拆分。

   壞掉的樣子完全是無聲的：圖示沒被拆出來就會留在文字欄，
   那一列的文字比別列往右縮排一個 emoji 的寬度。畫面照樣能用、
   主控台零錯誤，只有把選單截圖下來逐列對齊才看得出來。

   v5.10.0 之前是寫死的字元清單，十四種圖示沒被涵蓋。
   這支測試把「涵蓋範圍」釘住：任何一個實際用在選單上的圖示都必須拆得出來。 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitMenuLabel } from '../src/menu-label.js';
import { menuIcon, menuLabel } from '../src/ui-icons.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MENU_SOURCES = [
  'src/timeline-renderer.js',
  'src/menus.js',
  'src/timeline-context-menu-model.js',
  'src/app.js',
  'src/notes.js',
  'src/timeline-sequences.js',
  'src/tcparse.js',
];

const SVG_ICON_NAMES = (() => {
  const src = MENU_SOURCES.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  const found = new Set();
  for (const m of src.matchAll(/\bmenuLabel\(\s*['"]([^'"]+)['"]/g)) {
    found.add(m[1]);
  }
  for (const m of src.matchAll(/\bmenuLabel\(\s*[^?]+\?\s*['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g)) {
    found.add(m[1]);
    found.add(m[2]);
  }
  return [...found];
})();

const UNICODE_ICONS = (() => {
  const src = MENU_SOURCES.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  const found = new Set([
    '⏱', '✂', '🗑', '📐', '⏳', '🎧', '🎞', '🔀', '↺', '🔒',
    '🔇', '◀', '▶', '↔', '↕', '＋', '⬆', '⬇', '⇄', '⇅', '→',
  ]);
  for (const m of src.matchAll(/[`'"]([^`'"\r\n]{1,80})[`'"]/g)) {
    const first = [...m[1].trimStart()][0];
    if (first && /[\p{Extended_Pictographic}\p{So}\p{Sm}]/u.test(first)) found.add(first);
  }
  return [...found];
})();

describe('圖示拆分', () => {
  it('掃得到選單實際用到的 SVG 圖示與 Unicode 圖示（掃描沒有失效）', () => {
    expect(SVG_ICON_NAMES.length).toBeGreaterThanOrEqual(30);
    expect(UNICODE_ICONS.length).toBeGreaterThanOrEqual(20);
  });

  for (const name of SVG_ICON_NAMES) {
    it(`SVG 圖示「${name}」可完整拆進圖示欄且不含尾端省略號`, () => {
      const svg = menuIcon(name);
      expect(svg).toContain('viewBox="0 0 24 24"');
      expect(svg).toContain('aria-hidden="true"');
      expect(svg).toContain('<path ');
      expect(splitMenuLabel(menuLabel(name, '測試文字'))).toEqual({ icon: svg, text: '測試文字' });
    });
  }

  for (const icon of UNICODE_ICONS) {
    it(`「${icon}」拆得出來`, () => {
      expect(splitMenuLabel(`${icon} 測試文字`)).toEqual({ icon, text: '測試文字' });
    });
  }

  it('圖示與文字之間沒有空格也拆得出來', () => {
    expect(splitMenuLabel('⏱播放頭移到此段開頭')).toEqual({ icon: '⏱', text: '播放頭移到此段開頭' });
  });

  it('連續兩個圖示視為同一個圖示欄（例：🔗✂ 影音分離）', () => {
    const r = splitMenuLabel('🔗✂ 影音分離');
    expect(r.text).toBe('影音分離');
    expect(r.icon).toBe('🔗✂');
  });

  it('純文字項目不會被誤拆，圖示欄留空', () => {
    for (const plain of ['在播放點切割 (Ctrl+K)', '從序列移除', '重設修剪（還原完整長度）']) {
      expect(splitMenuLabel(plain)).toEqual({ icon: '', text: plain });
    }
  });

  it('括號開頭的項目不會被當成圖示', () => {
    expect(splitMenuLabel('（無）').icon).toBe('');
  });

  it('空字串與 null 安全', () => {
    expect(splitMenuLabel('')).toEqual({ icon: '', text: '' });
    expect(splitMenuLabel(null)).toEqual({ icon: '', text: '' });
    expect(splitMenuLabel(undefined)).toEqual({ icon: '', text: '' });
  });

  it('沒有任何一種圖示會殘留在文字欄裡', () => {
    const svgLeftovers = SVG_ICON_NAMES
      .map(name => ({ name, text: splitMenuLabel(menuLabel(name, '項目')).text }))
      .filter(r => r.text !== '項目');
    const unicodeLeftovers = UNICODE_ICONS
      .map(i => ({ i, text: splitMenuLabel(`${i} 項目`).text }))
      .filter(r => r.text !== '項目');
    expect(svgLeftovers).toEqual([]);
    expect(unicodeLeftovers).toEqual([]);
  });
});
