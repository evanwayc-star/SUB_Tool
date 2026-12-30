/* 窄視窗應允許整顆控制項換行，不裁掉功能、不把按鈕文字逐字折行。
   這裡只守 CSS／HTML 結構；真實命中與像素由 verify-workspace-ui.js 驗證。 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(ROOT, 'src/styles.css'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'src/app.js'), 'utf8');
const subtitleModel = fs.readFileSync(path.join(ROOT, 'src/subtitle-model.js'), 'utf8');

function declarations(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`));
  expect(match, `找不到 ${selector} CSS 規則`).not.toBeNull();
  return match[1].replace(/\s+/g, '');
}

function standaloneDeclarations(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|})\\s*${escaped}\\s*\\{([^}]+)\\}`));
  expect(match, `找不到獨立的 ${selector} CSS 規則`).not.toBeNull();
  return match[1].replace(/\s+/g, '');
}

describe('Mac 工具列 responsive 版面', () => {
  it('頂部工具列空間不足時換行，不能縮高裁掉第二列', () => {
    const menu = declarations('.menubar');
    expect(menu).toContain('flex-wrap:wrap');
    expect(menu).toContain('flex-shrink:0');
    /* 水平方向仍然要裁——這一條守的是「窄視窗時工具列不可以撐爆版面」。
       但【不可以是 overflow:hidden】：hidden 會連帶把垂直軸變成 auto，
       把工具列裡的下拉選單一起裁掉（v6.1.12 的真實事故，見
       tests/menubarClipping.test.js）。clip 不會，所以垂直軸留得住 visible。 */
    expect(menu).toContain('overflow-x:clip');
    expect(menu).not.toContain('overflow:hidden');
    expect(declarations('.menubar-group,.menubar-operations')).toContain('flex-wrap:wrap');
    expect(standaloneDeclarations('.menubar-operations')).toContain('margin-inline-start:auto');
    expect(standaloneDeclarations('.menubar-operations')).toContain('justify-content:flex-end');
    expect(css).not.toMatch(/\.menubar-operations\s*\{[^}]*margin-inline-start\s*:\s*0/);
    expect(css).not.toMatch(/\.menubar[^{}]*\.lbl\s*\{[^}]*display\s*:\s*none/);
    expect(html).toMatch(/id="stMonitorBtn"[\s\S]*class="lbl">監控序列/);
    expect(html).toMatch(/data-act="exp-video"[\s\S]*class="lbl">匯出影片/);
  });

  it('監控序列左側使用佇列狀態圓環，並尊重減少動態效果設定', () => {
    expect(html).toMatch(/id="stMonitorBtn"[^>]*>\s*<span class="queue-monitor-ring" aria-hidden="true"><\/span>\s*<span class="lbl">監控序列<\/span>/);
    expect(declarations('.queue-monitor-ring')).toContain('border-radius:50%');
    expect(declarations('#stMonitorBtn.queue-running .queue-monitor-ring')).toContain('animation:queue-monitor-spin');
    expect(css).toContain('@keyframes queue-monitor-spin');
    expect(css).toMatch(/@media\(prefers-reduced-motion:reduce\)[\s\S]*#stMonitorBtn\.queue-running \.queue-monitor-ring\s*\{[^}]*animation:none/);
  });

  it('時間軸工具列不縮字、不折字，窄視窗改用既有圖示', () => {
    const toolbar = declarations('.tl-toolbar');
    expect(toolbar).toContain('gap:4px');
    expect(toolbar).toContain('white-space:nowrap');
    expect(toolbar).toContain('flex-wrap:wrap');
    expect(toolbar).toContain('flex-shrink:0');
    expect(declarations('.tl-toolbar-options')).toContain('flex-wrap:wrap');
    expect(declarations('.tl-toolbar-options')).not.toContain('overflow:hidden');
    expect(declarations('.tl-toolbar>*')).toContain('flex-shrink:0');
    expect(css).toContain('.tl-toolbar .compact-icon{display:inline}');
    expect(html).toMatch(/data-act="zoom-fit"[\s\S]*class="compact-icon"/);
  });

  it('滑鼠跳轉狀態位於裁切與設定之間，並保留兩個可讀狀態', () => {
    expect(html).toMatch(/data-act="toggle-ow-keep"[\s\S]*data-act="toggle-pointer-seek"[\s\S]*data-act="settings"/);
    expect(html).toMatch(/data-act="toggle-ow-keep"[^>]*>[^<]*<\/button>\s*<div class="sep"><\/div>\s*<button[^>]*data-act="toggle-pointer-seek"/);
    expect(html).toMatch(/class="pointer-seek-btn"[^>]*>跳轉繼續<\/button>/);
    expect(css).toContain('.pointer-seek-btn.pause');
  });

  it('頂部狀態按鈕統一使用純文字與無外框色塊', () => {
    expect(html).toMatch(/class="ow-toggle-btn"[^>]*>不覆蓋<\/button>/);
    expect(html).toMatch(/class="ow-keep-btn[^"]*"[^>]*>保留<\/button>/);
    for (const source of [app, subtitleModel]) {
      expect(source).toContain("State.overwriteMode ? '可覆蓋' : '不覆蓋'");
      expect(source).toContain("State.overwriteKeep ? '保留' : '裁切'");
    }
    for (const selector of [
      '.ow-keep-btn',
      '.ow-keep-btn.del',
      '.ow-keep-btn.inactive-mode',
      '.pointer-seek-btn',
      '.pointer-seek-btn.pause',
    ]) {
      expect(standaloneDeclarations(selector)).not.toContain('border');
    }
    expect(standaloneDeclarations('.ow-keep-btn.del')).toContain('background:rgba(239,68,68,.08)');
    expect(standaloneDeclarations('.ow-keep-btn.inactive-mode')).toContain('background:rgba(150,150,150,.08)');
    expect(standaloneDeclarations('.pointer-seek-btn')).toContain('background:rgba(59,130,246,.08)');
    expect(standaloneDeclarations('.pointer-seek-btn.pause')).toContain('background:rgba(245,158,11,.08)');
    expect(standaloneDeclarations('.ow-toggle-btn.on')).not.toContain('border');
    for (const source of [app, subtitleModel]) {
      expect(source).toContain("btn.classList.toggle('on', State.overwriteMode)");
      expect(source).not.toContain("btn.classList.toggle('primary', State.overwriteMode)");
    }
  });

  it('空畫面按鈕左為黃色開啟專案、右為藍色開啟影音，且字幕列表標題列預設維持單行', () => {
    expect(html).toMatch(
      /<div class="no-video-actions">\s*<button[^>]*class="primary"[^>]*data-act="open-project">開啟專案<\/button>\s*<button[^>]*class="primary-blue"[^>]*data-act="open-media">開啟影音<\/button>\s*<\/div>/
    );
    expect(html).toMatch(/id="fileSub"[^>]*accept="[^"]*\.vtt[^"]*"/);
    expect(declarations('.no-video-actions button.primary')).toContain('background:var(--accent)');
    expect(declarations('.no-video-actions button.primary-blue')).toContain('background:#2563eb');
    expect(declarations('.right .rhead')).toContain('flex-wrap:nowrap');
    expect(declarations('.rhead-actions')).toContain('flex-wrap:nowrap');
  });

  it('專案音軌配線採用柔和黃色背景、素材音訊配線採用柔和藍色背景區隔', () => {
    expect(declarations('.modal-bg .modal:has(.audio-output-dialog.is-project)')).toContain('background:#2e281b');
    expect(declarations('.modal-bg .modal:has(.audio-route-dialog)')).toContain('background:#1a263a');
    expect(declarations('.agtrack-group.is-project-group')).toContain('background:#332b19');
    expect(declarations('.audio-config-btn.is-project')).toContain('background:#b47b08');
    expect(declarations('.audio-config-btn,.audio-config-btn.is-source')).toContain('background:#2563eb');
  });

  it('時間軸標題後保留收合把手（不顯示專案音軌數框），收合／展開控制項等高且預覽與底部狀態列固定單行防抖動', () => {
    expect(html).toMatch(/tl-toolbar-title[\s\S]*id="tlToolbarToggle"[\s\S]*id="tlToolbarOptions"[\s\S]*data-act="audio-project-settings"[\s\S]*data-act="zoom-fit"/);
    expect(html).not.toContain('project-audio-count');
    expect(html).not.toContain('projectAudioTracksCount');
    expect(html).toMatch(/id="previewStatus"[\s\S]*data-preview-return[\s\S]*id="stSel"[\s\S]*<\/div>/);
    expect(html).not.toMatch(/id="tlSel"/);
    expect(html).not.toMatch(/class="statusbar"[\s\S]*id="stSel"/);
    expect(declarations('.tl-toolbar')).toContain('min-height:41px');
    expect(declarations('.tl-toolbar button.icon')).toContain('height:28px');
    expect(declarations('.tl-toolbar-toggle')).toContain('height:28px');
    expect(declarations('.tl-toolbar-options')).toContain('display:flex');
    expect(declarations('.tl-toolbar-options[hidden]')).toContain('display:none');
    expect(declarations('.preview-status')).toContain('flex-wrap:nowrap');
    expect(declarations('.preview-status #stSel')).toContain('margin-inline-start:auto');
    expect(declarations('.preview-status #stSel')).toContain('min-width:0');
    expect(standaloneDeclarations('#stSel')).toContain('text-overflow:ellipsis');
    expect(declarations('.statusbar')).toContain('min-height:33px');
    expect(declarations('.status-background button')).toContain('height:24px');
    expect(declarations('.tl-toolbar .zoom')).toContain('flex-shrink:0');
  });

  it('字幕樣式只讓控制群整組換行，不產生第二條橫向捲軸', () => {
    const line = declarations('.ts-line');
    expect(line).toContain('flex-wrap:wrap');
    expect(line).toContain('overflow-x:hidden');
    expect(declarations('.ts-group')).toContain('flex:00auto');
    expect(html.match(/class="ts-group"/g)?.length).toBeGreaterThanOrEqual(10);
  });

  it('時間軸「定位」按鈕位於「上字幕」與「In」之間，且字幕列表寬欄模式足以單行容納 20 個全形字元', () => {
    expect(html).toMatch(/id="subModeBtn"[\s\S]*id="scrollPlayheadBtn"[^>]*data-act="scroll-playhead"[^>]*>[\s\S]*data-ui-icon="locate-playhead"[\s\S]*class="lbl">定位<\/span><\/button>[\s\S]*data-act="set-in"/);
    expect(css).toContain('.sub-row .body{flex:0 0 368px;min-width:0;max-width:368px}');
  });

  it('全軌套用與保留座標使用兩種可區分的功能圖示', () => {
    expect(html).toMatch(/id="tsUnify"[^>]*>[\s\S]*class="ts-unify-icon ts-unify-icon--all"[^>]*aria-hidden="true"[\s\S]*<span>全軌套用<\/span>/);
    expect(html).toMatch(/id="tsUnifyExclude"[^>]*>[\s\S]*class="ts-unify-icon ts-unify-icon--preserve-position"[^>]*aria-hidden="true"[\s\S]*<span>全軌套用-排除座標<\/span>/);
    expect(declarations('.ts-unify-action')).toContain('display:inline-flex');
    expect(declarations('.ts-unify-icon')).toContain('stroke:currentColor');
    expect(html).not.toMatch(/id="tsUnify(?:Exclude)?"[^>]*>\s*⇩/);
  });
});
