/* npm run build && node scripts/acceptance/verify-workspace-ui.js [證據目錄]
   獨立 profile、展示資料與 CDP；不擷取整個桌面、不操作使用者專案。
   檢查真實 Chromium 排版、命中測試、原生鍵盤預設行為及背景像素。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { captureDocumentationWorkspace } = require('./capture-documentation-workspace.js');
const { delay, dispatchClick, waitFor } = require('./cdp-electron-harness.js');

/* The following two functions are serialized into the isolated renderer by CDP. */
/* global document, getComputedStyle, innerWidth, Image */
function measureWorkspace() {
  const rect = e => e.getBoundingClientRect();
  const visible = e => { const s = getComputedStyle(e), r = rect(e); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
  const controls = [...document.querySelectorAll('.menubar button,.menubar select,.transport button,.transport input,.rhead button,.rhead select,.tl-toolbar button,.tl-toolbar input,.tl-toolbar select')].filter(e => visible(e) && !e.disabled && e.getAttribute('aria-disabled') !== 'true');
  const unreachable = controls.flatMap(e => {
    const r = rect(e);
    const points = [[r.left + 2, r.top + r.height / 2], [r.right - 2, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2]];
    const reached = points.every(([x, y]) => { const target = document.elementFromPoint(x, y); return target === e || e.contains(target); });
    return reached ? [] : [{ label: e.innerText || e.title || e.id, x: r.x, y: r.y, width: r.width }];
  });
  const list = rect(document.querySelector('.sublist'));
  const rows = [...document.querySelectorAll('.sub-row')].filter(e => !e.matches('.sel,.active,.blank,.two-line,.overlap,.search-hit') && rect(e).y < list.bottom - 4 && rect(e).bottom > list.y + 4);
  const pixels = rows.slice(0, 2).map(e => ({ name: 'subtitle-' + e.dataset.id, x: Math.floor(rect(e).x + 8), y: Math.floor(Math.min(rect(e).bottom, list.bottom) - 3) }));
  for (const selector of ['.tl-gutter', '.tl-scroll']) {
    const r = rect(document.querySelector(selector));
    pixels.push({ name: selector, x: Math.floor(r.x + 20), y: Math.floor(r.bottom - 15) });
  }
  const labelsVisible = [...document.querySelectorAll('.menubar button .lbl')]
    .filter(e => visible(e.closest('button'))).every(visible);
  const transport = {
    playerWidth: rect(document.querySelector('.left')).width,
    playY: rect(document.getElementById('playBtn')).y,
    timecodeY: rect(document.querySelector('.tc')).y,
    seekY: rect(document.getElementById('seekBar')).y,
    toolsY: rect(document.querySelector('.transport-tools')).y,
  };
  return { width: innerWidth, unreachable, pixels, labelsVisible, transport };
}

async function readPixels(data, points) {
  const img = new Image(); img.src = 'data:image/png;base64,' + data; await img.decode();
  const canvas = document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height;
  const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0);
  return points.map(p => ({ ...p, rgba: [...ctx.getImageData(p.x, p.y, 1, 1).data] }));
}

async function inspectEmpty(client, dir) {
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  for (const [width, height] of [[1600, 900], [1024, 640]]) {
    await client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await delay(150);
    const state = await client.evaluate(`(() => {
      const track = document.getElementById('listTrackSel');
      const list = document.getElementById('sublist');
      const emptyHint = list.querySelector('.empty p');
      return {
        hintVisible: emptyHint?.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom,
        track: track.selectedOptions[0]?.text,
        disabled: track.disabled,
        actions: [...document.querySelectorAll('#noVideo button')].map(button => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return {
            action: button.dataset.act,
            reachable: document.elementFromPoint(x + width / 2, y + height / 2) === button,
          };
        }),
      };
    })()`);
    assert.deepEqual(state, {
      hintVisible: true, track: '尚無字幕軌', disabled: true,
      actions: [
        { action: 'open-media', reachable: true },
        { action: 'open-project', reachable: true },
      ],
    }, `空白工作區的選檔入口與字幕軌提示須可用（${width}×${height}）`);
    const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(dir, 'workspace-empty-' + width + '.png'), Buffer.from(shot.data, 'base64'));
  }
  await client.evaluate(`(() => {
    document.activeElement.blur();
    window.emptyWorkspaceActions = [];
    // Capture at the launcher to keep a regression from opening a Windows file picker.
    document.getElementById('noVideo').addEventListener('click', event => {
      const button = event.target.closest('button');
      if (button) {
        window.emptyWorkspaceActions.push(button.dataset.act);
        event.stopImmediatePropagation();
      }
    }, true);
  })()`);
  for (const [key, code, windowsVirtualKeyCode, modifiers = 0] of [['Tab', 'Tab', 9], ['Tab', 'Tab', 9, 8], ['Enter', 'Enter', 13]]) {
    const params = { key, code, windowsVirtualKeyCode, modifiers };
    await client.send('Input.dispatchKeyEvent', key === 'Enter'
      ? { ...params, type: 'keyDown', text: '\r', unmodifiedText: '\r' }
      : { ...params, type: 'rawKeyDown' });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
    if (key === 'Tab') {
      assert(await client.evaluate('document.activeElement === document.body'), '空白工作區 Tab 與 Shift+Tab 應維持中性焦點');
    }
  }
  assert.deepEqual(await client.evaluate('window.emptyWorkspaceActions'), [], '空白工作區 Enter 不應啟動選檔');
}

async function inspectOverlays(client, dir, press) {
  await client.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 450, deviceScaleFactor: 1, mobile: false });
  await client.evaluate(`document.querySelector('[data-act="audio-project-settings"]').click()`);
  const overlay = await client.evaluate(`(() => {
    const body=document.getElementById('modalBody');
    const header=document.getElementById('modalTitle');
    const footer=document.getElementById('modalFoot');
    const top=header.getBoundingClientRect().top;
    const bottom=footer.getBoundingClientRect().bottom;
    body.scrollTop=body.scrollHeight;
    const close=document.querySelector('.mclose');
    const r=close.getBoundingClientRect();
    return { bodyScrolls:body.scrollTop>0, stable:top===header.getBoundingClientRect().top
      && bottom===footer.getBoundingClientRect().bottom, bottom,
      closeReachable:close.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) };
  })()`);
  assert(overlay.bodyScrolls && overlay.stable && overlay.bottom <= 450 && overlay.closeReachable,
    '較矮視窗的對話框僅捲動內容，標題、關閉與底部操作皆可達');
  await press('Escape', 'Escape', 27);
  await client.evaluate(`document.querySelector('[data-act="shift-tc"]').click()`);
  await waitFor(() => client.evaluate(`document.activeElement===document.getElementById('shiftPanel')`), '浮動面板完成初始焦點定位');
  const focusRetained = await client.evaluate(`(async () => {
    const scope=document.getElementById('tcShiftSel');
    scope.focus();
    scope.value='all';
    scope.dispatchEvent(new Event('change',{bubbles:true}));
    await new Promise(resolve=>setTimeout(resolve,20));
    return document.activeElement===scope;
  })()`);
  assert(focusRetained, '浮動視窗下拉選單變更後保留焦點');
  const dragStart=await client.evaluate(`(() => {
    const r=document.getElementById('shiftPanelTitle').getBoundingClientRect();
    return {x:r.x+10,y:r.y+r.height/2};
  })()`);
  await client.send('Input.dispatchMouseEvent', { type:'mousePressed', ...dragStart, button:'left', buttons:1, clickCount:1 });
  await client.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:797, y:447, button:'left', buttons:1 });
  await client.send('Input.dispatchMouseEvent', { type:'mouseReleased', x:797, y:447, button:'left', clickCount:1 });
  const panel=await client.evaluate(`(() => {
    const r=document.getElementById('shiftPanel').getBoundingClientRect();
    return {left:r.left,top:r.top,right:r.right,bottom:r.bottom};
  })()`);
  assert(panel.left >= 0 && panel.top >= 0 && panel.right > 780 && panel.right <= 800 && panel.bottom > 430 && panel.bottom <= 450,
    '拖到右下邊緣後整個面板仍須可達');
  await press('Escape', 'Escape', 27);
  assert(await client.evaluate(`!document.getElementById('shiftPanel').classList.contains('show')`),
    '面板內 Esc 可關閉且不影響工作區');
  fs.writeFileSync(path.join(dir, 'workspace-overlays.json'), JSON.stringify({ overlay, focusRetained, panel }, null, 2));
}

async function inspect(client, dir) {
  await client.evaluate(`document.getElementById('rightPanel').style.width='570px'; document.getElementById('timelinePanel').style.height='440px'`);
  await client.evaluate(`if (!window.SUB.State.overwriteMode) document.querySelector('[data-act="toggle-overwrite"]').click()`);
  const results = [];
  for (const width of [1920, 1600, 1366, 1280, 1024]) {
    await client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await delay(200);
    // Use the same list viewport at each width, independent of the seeded selection's auto-scroll.
    await client.evaluate('document.getElementById("sublist").scrollTop = 0');
    const state = await client.evaluate('(' + measureWorkspace.toString() + ')()');
    const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(dir, 'workspace-' + width + '.png'), Buffer.from(shot.data, 'base64'));
    state.pixels = await client.evaluate('(' + readPixels.toString() + ')(' + JSON.stringify(shot.data) + ',' + JSON.stringify(state.pixels) + ')');
    results.push(state);
  }
  fs.writeFileSync(path.join(dir, 'workspace-layout.json'), JSON.stringify(results, null, 2));
  assert.deepEqual(results.flatMap(r => r.unreachable.map(control => ({ viewport: r.width, ...control }))), [], '工具列控制項必須完整可點擊');
  // 摘要完整換行後，較矮的列表可能只容納一列；仍須取到字幕與兩個時間軸底色。
  assert(results.every(r => r.pixels.length >= 3 && r.pixels.some(p => p.name.startsWith('subtitle-'))
    && r.pixels.every(p => p.rgba.join(',') === '0,0,0,255')), '一般字幕列與空白時間軸必須純黑');
  assert(results.every(r => r.labelsVisible), '窄視窗的工具列仍須保留操作文字');
  const compact = results.at(-1).transport;
  assert(Math.abs(compact.playY - compact.timecodeY) < 6
    && Math.abs(compact.seekY - compact.toolsY) < 6
    && compact.seekY > compact.playY + 20, '1024px 視窗中，播放與時碼共列，定位滑桿與監看工具共用次列');
  const menu = await client.evaluate(`(() => {
    document.querySelector('#recentMenu > button').click();
    const popup = document.querySelector('#recentMenu .items'), r = popup.getBoundingClientRect();
    const target = document.elementFromPoint(r.left + r.width / 2, r.bottom - 6);
    const result = { height: r.height, bottomReachable: target === popup || popup.contains(target) };
    document.querySelector('#recentMenu > button').click(); return result;
  })()`);
  assert(menu.height > 10 && menu.bottomReachable, '換行後最近開啟選單底端仍須可點擊');
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    const params = { key, code, windowsVirtualKeyCode, modifiers };
    await client.send('Input.dispatchKeyEvent', { ...params, type: 'keyDown', ...([' ','Enter'].includes(key) ? { text: key==='Enter'?'\r':' ' } : {}) });
    await client.send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
  };
  const clickToolbar = async action => {
    const rect = await client.evaluate(`(() => {
      const { left, top, width, height } = document.querySelector('.menubar [data-act="${action}"]').getBoundingClientRect();
      return { left, top, width, height };
    })()`);
    assert(rect.width > 0 && rect.height > 0, `工具列 ${action} 必須可見`);
    await dispatchClick(client, rect);
  };
  await clickToolbar('settings');
  const keyboard = await client.evaluate(`({ opened: !!document.getElementById('settingsModal'), focusInside: !!document.activeElement.closest('#settingsModal'), role: document.getElementById('settingsModal')?.querySelector('[role="dialog"]')?.getAttribute('aria-modal') })`);
  assert(keyboard.opened && keyboard.focusInside && keyboard.role === 'true', '滑鼠開啟設定後，焦點須進入對話框');
  await client.evaluate("document.getElementById('settingsSearch').focus()");
  for (const modifiers of [8, 0]) {
    await press('Tab', 'Tab', 9, modifiers);
    assert(await client.evaluate("document.activeElement.id === 'settingsSearch'"), '設定搜尋中的 Tab 與 Shift+Tab 不應選到其他操作');
  }
  await press('Escape', 'Escape', 27);
  keyboard.toolbarFocusReleased = await client.evaluate(`(() => {
    const settings = document.querySelector('.menubar [data-act="settings"]');
    settings.focus();
    return !document.getElementById('settingsModal') && document.activeElement === document.body
      && getComputedStyle(settings).outlineStyle === 'none';
  })()`);
  assert(keyboard.toolbarFocusReleased, '關窗及嘗試回復焦點後，工具列須保持無選中外框');
  await client.evaluate('window.SUB.History.reset()');
  await clickToolbar('project-settings');
  await waitFor(()=>client.evaluate("document.querySelector('#modalBg.show #projectCanvasApply')?.checkVisibility({opacityProperty:true,visibilityProperty:true})"),'畫布確認按鈕已顯示');
  await client.evaluate("document.getElementById('projectCanvasPreset').focus()");
  await press('End','End',35);
  await press('ArrowUp','ArrowUp',38);
  assert.equal(await client.evaluate('document.activeElement.value'),'1080x1920');
  await client.evaluate("document.querySelector('#modalFoot button:not(.primary)').focus()");
  await press('Enter','Enter',13);
  const canvasState = () => client.evaluate(`(() => {
    const { width, height } = document.getElementById('videoSub').getBoundingClientRect();
    return { projectCanvas: window.SUB.State.projectCanvas, width, height,
      modalOpen: document.getElementById('modalBg').classList.contains('show') };
  })()`);
  await waitFor(async () => (await canvasState()).projectCanvas?.height === 1920, '套用直式專案畫布');
  const portrait = await canvasState();
  assert(!(await client.evaluate("!!document.activeElement.closest('.menubar button')")),'關窗後不應把焦點停在開啟畫布設定的按鈕');
  assert.deepEqual(portrait.projectCanvas, { width: 1080, height: 1920 });
  assert(!portrait.modalOpen && Math.abs(portrait.width / portrait.height - 9 / 16) < 0.01, '預覽字幕層須貼齊直式畫布');
  await press('z', 'KeyZ', 90, 2);
  const undone = await canvasState();
  assert(undone.projectCanvas === null && Math.abs(undone.width / undone.height - 16 / 9) < 0.01, '復原須同時還原自動畫布與預覽比例');
  await press('Z', 'KeyZ', 90, 10);
  const redone = await canvasState();
  assert.deepEqual(redone, portrait, '重做須同時還原自訂尺寸與預覽比例');
  await press('z', 'KeyZ', 90, 2);
  fs.writeFileSync(path.join(dir, 'workspace-canvas.json'), JSON.stringify({ portrait, undone, redone }, null, 2));
  await client.evaluate(`(() => {
    const { State, Media } = window.SUB;
    State.mediaPath = 'C:/subtool-acceptance-fixture/source.mov';
    State.mediaName = 'source.mov';
    State.clips[0].path = State.mediaPath;
    window.toolbarPlayCount = 0;
    Media.play = async () => { window.toolbarPlayCount++; return true; };
  })()`);
  keyboard.exports = [];
  for (const [action, key, code, vk] of [['exp-dialog', ' ', 'Space', 32], ['exp-video', 'Enter', 'Enter', 13]]) {
    await clickToolbar(action);
    assert(await client.evaluate(`document.getElementById('modalBg').classList.contains('show')`), `滑鼠須能開啟 ${action}`);
    await press('Escape', 'Escape', 27);
    await delay(30);
    await press(key, code, vk);
    const state = await client.evaluate(`({ opened: document.getElementById('modalBg').classList.contains('show'),
      focused: !!document.activeElement.closest('.menubar button'), playCount: window.toolbarPlayCount })`);
    assert.deepEqual(state, { opened: false, focused: false, playCount: 1 }, `${action} 關窗後只有空白鍵啟動播放，Enter 保持待命`);
    keyboard.exports.push({ action, ...state });
  }
  fs.writeFileSync(path.join(dir, 'workspace-keyboard.json'), JSON.stringify({ menu, ...keyboard }, null, 2));
  await inspectOverlays(client, dir, press);
  const sidebarLayouts = [];
  for (const [width, height, sidebarWidth] of [[1920, 960, 1028], [1600, 960, 700], [1024, 640, 570], [1024, 640, 260]]) {
    await client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await client.evaluate(`document.getElementById('rightPanel').style.width='${sidebarWidth}px'; document.getElementById('timelinePanel').style.height='260px'`);
    await delay(100);
    const layout = await client.evaluate(`(() => {
      const list=document.getElementById('sublist');
      const style=document.getElementById('trackStyle');
      list.scrollTop=0;
      const row=list.querySelector('.sub-row');
      const content=[...row.querySelectorAll('.times,.txt,.sub-sty,.sub-styname')];
      const listRect=list.getBoundingClientRect();
      const rhead=document.querySelector('.rhead');
      const headerItems=[...rhead.querySelectorAll('.title,.count,button,select')].filter(e=>e.getClientRects().length);
      const centers=headerItems.map(e=>{ const r=e.getBoundingClientRect(); return r.top+r.height/2; });
      const headerControls=headerItems.filter(e=>e.matches('button,select')&&!e.disabled);
      rhead.scrollLeft=0;
      const headerUnreachable=headerControls.filter(e=>{
        e.scrollIntoView({ inline:'nearest',block:'nearest',container:'nearest' });
        const r=e.getBoundingClientRect();
        return ![r.left+2,r.right-2,r.left+r.width/2].every(x=>e.contains(document.elementFromPoint(x,r.top+r.height/2)));
      }).map(e=>e.id||e.dataset.act);
      const headerScrollDistance=rhead.scrollLeft;
      rhead.scrollLeft=0;
      return {
        listHeight:listRect.height,
        cueTextWidth:row.querySelector('.txt').getBoundingClientRect().width,
        rowDisplay:getComputedStyle(row).display,
        listFits:list.scrollWidth<=list.clientWidth,
        headerCenterSpread:Math.max(...centers)-Math.min(...centers),
        headerScrollDistance,headerUnreachable,
        styleFits:style.scrollWidth<=style.clientWidth,
        textFits:content.every(e=>e.scrollWidth<=e.clientWidth+1),
        styleScrollable:style.scrollHeight>style.clientHeight,
      };
    })()`);
    assert(layout.listHeight >= 70 && layout.rowDisplay === (sidebarWidth>900?'flex':'grid')
      && layout.listFits && layout.styleFits && layout.textFits,
    '不同寬度的側欄仍保留可讀字幕與樣式：' + JSON.stringify({ width, height, sidebarWidth, ...layout }));
    if (sidebarWidth === 260) {
      assert(layout.cueTextWidth >= sidebarWidth * 0.8, '窄側欄的字幕正文應使用至少八成欄寬');
    }
    assert(layout.headerCenterSpread<=1 && layout.headerUnreachable.length===0
      && (sidebarWidth===260 ? layout.headerScrollDistance>0 : layout.headerScrollDistance===0),
    '表頭項目須同列置中，每個控制都可點擊；最窄側欄可橫捲至最後一項：'+JSON.stringify({sidebarWidth,...layout}));
    const shot=await client.send('Page.captureScreenshot', { format:'png', captureBeyondViewport:false });
    fs.writeFileSync(path.join(dir, `workspace-sidebar-${width}-${sidebarWidth}.png`), Buffer.from(shot.data,'base64'));
    sidebarLayouts.push({ width, height, sidebarWidth, ...layout });
  }
  fs.writeFileSync(path.join(dir,'workspace-sidebar.json'),JSON.stringify(sidebarLayouts,null,2));
  const longSelection = await client.evaluate(`(async () => {
    const source = document.getElementById('stSel');
    const previewStatus = document.getElementById('previewStatus');
    const original = source.innerHTML;
    const label = '已選影片段：' + '外景訪談_Interview_'.repeat(16) + '.mov';
    source.textContent = label;
    await new Promise(requestAnimationFrame);
    const fit = document.documentElement.scrollWidth <= innerWidth &&
      previewStatus?.contains(source) &&
      !document.getElementById('tlSel') &&
      !document.querySelector('.statusbar #stSel') &&
      source.title === label && source.scrollWidth > source.clientWidth &&
      [...document.querySelectorAll('.zoom button, #previewStatus [data-preview-mode]')].every(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
    source.innerHTML = original;
    return fit;
  })()`);
  assert(longSelection, '長素材名稱須可查看完整提示，且縮放按鈕與主工作區維持在畫面內');
  await client.send('Emulation.setEmulatedMedia', { features:[{ name:'prefers-reduced-motion', value:'reduce' }] });
  const reducedMotion = await client.evaluate(`(() => {
    const selectors=['#playBtn','.transport .tp-btn','#tsBold'];
    return selectors.map(selector=>({selector,duration:getComputedStyle(document.querySelector(selector)).transitionDuration}));
  })()`);
  assert(reducedMotion.every(control=>control.duration==='0s'), '減少動態設定涵蓋播放與字幕樣式控制');
  console.log(JSON.stringify({ widths: results.map(r => r.width), reachable: true, blackSamples: results.reduce((n, r) => n + r.pixels.length, 0), menu, keyboard }));
}

const dir = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-workspace-ui-')));
captureDocumentationWorkspace(path.join(dir, 'workspace-final.png'), inspect, { beforeSeed: inspectEmpty })
  .catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
