/* ============================================================================
   鏡頭切換輔助與播放器安全框／遮幅參考線 —— Electron / CDP 驗收
   ============================================================================
   先執行 npm run build，再執行：
     node scripts/acceptance/verify-scene-cuts-and-guides.js
   安裝版：設定 SUBTOOL_ACCEPTANCE_EXE 為正式安裝的 SUB Tool.exe 後執行。
   ============================================================================ */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { encodeUTF16LE } = require('../../shared/text-encoding.cjs');
const {
  isMainWindowTarget,
  ROOT,
  ELECTRON,
  delay,
  reservePort,
  getJSON,
  waitFor,
  CdpClient,
  trackElectron,
  stopElectron,
  dispatchClick,
  verifiedCleanup,
} = require('./cdp-electron-harness.js');

const PACKAGED_EXE = process.env.SUBTOOL_ACCEPTANCE_EXE
  ? path.resolve(process.env.SUBTOOL_ACCEPTANCE_EXE)
  : null;

function projectBytes(mediaPath, size) {
  const data = {
    app: 'SUB Tool',
    version: 3,
    media: { name: path.basename(mediaPath), size, path: mediaPath },
    duration: 4,
    fps: 25,
    tracks: [{ name: '軌道 1', visible: true, locked: false }],
    cues: [],
    notes: [],
    videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
    clips: [{
      id: 'scenecut-acceptance-primary',
      name: path.basename(mediaPath),
      path: mediaPath,
      dur: 4,
      in: 0,
      out: 4,
      offset: 0,
      vtrack: 0,
      fps: 25,
      primary: true,
    }],
  };
  return Buffer.from(encodeUTF16LE(JSON.stringify(data, null, 2)));
}

async function getRect(client, selector) {
  const rect = await client.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`);
  assert.ok(rect, `找不到元素：${selector}`);
  return rect;
}

async function rightClick(client, selector) {
  const rect = await getRect(client, selector);
  await dispatchClick(client, rect, 'right');
  // contextmenu 事件在 Chromium CDP 需配合右鍵選單觸發；若 OS 未轉發 contextmenu，於同座標補派或檢視開啟狀態
  const opened = await client.evaluate(`document.getElementById('ctxmenu')?.classList.contains('show') === true`);
  if (!opened) {
    await client.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 2 }));
    })()`);
  }
  await waitFor(() => client.evaluate(`document.getElementById('ctxmenu')?.classList.contains('show') === true`), '右鍵選單開啟', 5000);
}

async function clickCtxMenuItemByText(client, textPart) {
  const rect = await client.evaluate(`(() => {
    const items = [...document.querySelectorAll('#ctxmenu .ci')];
    const target = items.find(el => el.textContent.includes(${JSON.stringify(textPart)}));
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`);
  assert.ok(rect, `找不到選單項目：${textPart}`);
  await dispatchClick(client, rect);
  await delay(120);
}

if (require.main === module) (async () => {
  if (!PACKAGED_EXE && !fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('找不到 dist/index.html，請先執行 npm run build');
  }
  const prefix = 'subtool-scenecut-cdp-';
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  const fixturePath = path.join(profileDir, 'scenecut-fixture.mp4');
  const projectPath = path.join(profileDir, 'scenecut-acceptance.subtool');
  const ffmpeg = path.join(ROOT, 'electron', 'ffmpeg', 'ffmpeg.exe');

  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#19202a:s=640x360:r=25:d=1,drawbox=x=40:y=60:w=180:h=220:color=#2e3948@1:t=fill',
    '-f', 'lavfi', '-i', 'color=c=#261b20:s=640x360:r=25:d=1,drawbox=x=400:y=80:w=190:h=200:color=#3d2c33@1:t=fill',
    '-f', 'lavfi', '-i', 'color=c=white:s=640x360:r=25:d=1',
    '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
    '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0,format=yuv420p[v]',
    '-map', '[v]', '-map', '4:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '25',
    '-c:a', 'aac', '-b:a', '128k', '-shortest',
    fixturePath,
  ], { cwd: ROOT, windowsHide: true, stdio: 'pipe' });

  fs.writeFileSync(projectPath, projectBytes(fixturePath, fs.statSync(fixturePath).size));

  const port = await reservePort();
  const child = trackElectron(spawn(PACKAGED_EXE || ELECTRON, [
    ...(PACKAGED_EXE ? [] : ['.']),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-sandbox',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--subtool-transport-acceptance',
    projectPath,
  ], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  }));

  let client;
  try {
    const target = await waitFor(async () => {
      const targets = await getJSON(`http://127.0.0.1:${port}/json/list`);
      return targets.find(isMainWindowTarget);
    }, 'SUB Tool 主視窗啟動', 20000);
    client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    await client.send('Page.bringToFront');

    await waitFor(
      () => client.evaluate(`Boolean(window.SUB?.State?.clips?.length === 1 && document.querySelector('.clip-block'))`),
      '專案片段載入完成',
      30000,
    );

    const appVersion = await client.evaluate(`document.getElementById('appVersion')?.textContent?.trim()`);

    // 1. 驗證播放器安全框、2.39:1 遮幅、三分構圖線與字幕基準線
    await rightClick(client, '#safeFrameBtn');
    await clickCtxMenuItemByText(client, '2.39:1');
    await rightClick(client, '#safeFrameBtn');
    await clickCtxMenuItemByText(client, '三分構圖線');
    await rightClick(client, '#safeFrameBtn');
    await clickCtxMenuItemByText(client, '顯示字幕基準線');

    const guideState = await client.evaluate(`(() => {
      const vis = id => {
        const el = document.getElementById(id);
        if (!el) return false;
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return !el.hidden && st.display !== 'none' && st.visibility !== 'hidden' && (r.width > 0 || r.height > 0);
      };
      const aspect = document.getElementById('sfAspect');
      return {
        safeFrameOn: document.getElementById('safeFrame')?.classList.contains('on'),
        btnPressed: document.getElementById('safeFrameBtn')?.getAttribute('aria-pressed'),
        aspectVisible: vis('sfAspect'),
        maskAVisible: vis('sfMaskA'),
        maskBVisible: vis('sfMaskB'),
        thirdsVisible: vis('sfThirds'),
        baselineVisible: !document.getElementById('sfBaseline')?.hidden && getComputedStyle(document.getElementById('sfBaseline')).display !== 'none',
        aspectTag: document.getElementById('sfAspectTag')?.textContent,
        aspectTopStyle: aspect?.style.top,
      };
    })()`);
    assert.equal(guideState.safeFrameOn, true);
    assert.equal(guideState.btnPressed, 'true');
    assert.equal(guideState.aspectVisible, true);
    assert.equal(guideState.maskAVisible, true);
    assert.equal(guideState.maskBVisible, true);
    assert.equal(guideState.thirdsVisible, true);
    assert.equal(guideState.baselineVisible, true);
    assert.equal(guideState.aspectTag, '2.39:1');

    // 2. 驗證時間軸「切鏡」面板與真實 FFmpeg 鏡頭切換偵測
    await dispatchClick(client, await getRect(client, '#sceneCutToolbarBtn'));
    await waitFor(() => client.evaluate(`document.getElementById('sceneCutPanel')?.classList.contains('show') === true`), '切鏡面板開啟', 5000);

    await dispatchClick(client, await getRect(client, '#sceneCutDetectBtn'));

    await waitFor(
      () => client.evaluate(`document.getElementById('sceneCutCountBadge')?.textContent === '3' && !document.getElementById('sceneCutCountBadge')?.hidden`),
      '切鏡偵測完成並顯示 3 個切鏡點（含低亮度暗場切鏡）',
      20000,
    );

    const clipCutLines = await client.evaluate(`document.querySelectorAll('.clip-scene-cut-line').length`);
    assert.equal(clipCutLines, 3, '視訊片段區塊內應繪製 3 條切鏡標記線');

    // 3. 驗證切鏡導航（跳往第 1 個暗場切鏡 1.00s 與第 2 個切鏡 2.00s）
    await client.evaluate(`window.SUB.Media.seek(0); true`);
    await delay(200);
    const nextRect = await getRect(client, '#sceneCutNextBtn');
    await dispatchClick(client, nextRect);
    await delay(200);
    const firstJump = await client.evaluate(`window.SUB.Media.displayTime()`);
    assert.ok(Math.abs(firstJump - 1.0) < 0.02, `第一次下一切鏡（暗場切鏡）應跳至 1.00s，實際為 ${firstJump}`);

    await dispatchClick(client, nextRect);
    await delay(200);
    const secondJump = await client.evaluate(`window.SUB.Media.displayTime()`);
    assert.ok(Math.abs(secondJump - 2.0) < 0.02, `第二次下一切鏡應跳至 2.00s，實際為 ${secondJump}`);

    // 4. 驗證按 I 打點時 ±2 格內自動貼齊鄰近切鏡格（0.92s -> 自動貼齊 1.00s）
    await client.evaluate(`(() => {
      const sel = document.getElementById('sceneCutIoSnapSel');
      sel.value = '2';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      window.SUB.Media.seek(0.92);
      return true;
    })()`);
    await delay(200);
    await dispatchClick(client, await getRect(client, '[data-act="set-in"]'));
    await waitFor(() => client.evaluate(`window.SUB.State.cues.length === 1`), '新增字幕完成', 5000);
    const createdCue = await client.evaluate(`({ start: window.SUB.State.cues[0].start, end: window.SUB.State.cues[0].end })`);
    assert.ok(Math.abs(createdCue.start - 1.0) < 0.001, `0.92s 打點應自動貼齊至 1.00s 切鏡格，實際為 ${createdCue.start}`);

    // 4.5. 驗證字幕檢查面板已移除「切鏡跨鏡」項目
    await dispatchClick(client, await getRect(client, '#checkPanelBtn'));
    await waitFor(
      () => client.evaluate(`document.getElementById('checkPanel')?.classList.contains('show') === true`),
      '開啟字幕檢查面板',
      5000,
    );
    const hasShotChangeRow = await client.evaluate(`Boolean(document.getElementById('cpShotChange'))`);
    assert.equal(hasShotChangeRow, false, '字幕檢查面板不應再包含「切鏡跨鏡」項目');
    await dispatchClick(client, await getRect(client, '[data-act="close-check"]'));

    // 4.6. 驗證時間軸時間碼尺規 (#rulerCanvas) 不論在空白處或切鏡點上按右鍵皆不彈出任何選單
    const rulerMenuState = await client.evaluate(`(() => {
      const ruler = document.getElementById('rulerCanvas');
      const tlLayer = document.getElementById('tlLayer');
      const ctx = document.getElementById('ctxmenu');
      const rect = tlLayer.getBoundingClientRect();
      const blankEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: rect.left + 30, clientY: rect.top + 10 });
      ruler.dispatchEvent(blankEv);
      const blankOpen = ctx.classList.contains('show');
      const cutLineRect = document.querySelector('.clip-scene-cut-line')?.getBoundingClientRect();
      const cutX = cutLineRect ? (cutLineRect.left + cutLineRect.width / 2) : (rect.left + (1.0 - (window.SUB.State.viewStart || 0)) * (window.SUB.State.pxPerSec || 80));
      const cutEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: cutX, clientY: rect.top + 10 });
      ruler.dispatchEvent(cutEv);
      const cutOpen = ctx.classList.contains('show');
      return {
        blankPrevented: blankEv.defaultPrevented,
        blankOpen,
        cutPrevented: cutEv.defaultPrevented,
        cutOpen,
      };
    })()`);
    assert.deepEqual(rulerMenuState, {
      blankPrevented: true,
      blankOpen: false,
      cutPrevented: true,
      cutOpen: false,
    }, '時間碼尺規右鍵不得彈出任何選單');

    // 4.7. 驗證時間碼浮水印 (TC) 啟用後實際顯示當下時間碼（HTML #timecodeWatermark 或 Windows mpv guideWin）
    await dispatchClick(client, await getRect(client, '[data-act="timecode-watermark"]'));
    const tcWatermarkState = await waitFor(() => client.evaluate(`(() => {
      const btn = document.getElementById('timecodeWatermarkBtn');
      const el = document.getElementById('timecodeWatermark');
      const valEl = document.getElementById('timecodeWatermarkValue');
      if (!btn || !el || !valEl || btn.getAttribute('aria-pressed') !== 'true') return null;
      const text = valEl.textContent.trim();
      if (!text) return null;
      const mpv = Boolean(window.SUB?.Media?.mpvPresenting?.());
      if (!mpv) {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (!el.classList.contains('on') || cs.display === 'none' || r.width <= 0 || r.height <= 0) return null;
        return { text, mpv: false, width: r.width, height: r.height };
      }
      return { text, mpv: true };
    })()`), '時間碼浮水印顯示', 5000);
    assert.match(tcWatermarkState.text, /^\d{2}:\d{2}:\d{2}[:;]\d{2}$/, `時間碼浮水印應顯示有效時碼，實際為 ${tcWatermarkState.text}`);
    if (tcWatermarkState.mpv) {
      const guideTarget = await waitFor(async () => {
        const list = await getJSON(`http://127.0.0.1:${port}/json/list`);
        return list.find(t => t.type === 'page' && /subtool-mpv-.*\.html/i.test(t.url || ''));
      }, 'mpv guideWin 目標連線', 5000);
      const guideClient = new CdpClient(guideTarget.webSocketDebuggerUrl);
      try {
        await guideClient.connect();
        await guideClient.send('Runtime.enable');
        const guideTc = await waitFor(() => guideClient.evaluate(`(() => {
          const el = document.getElementById('timecodeWatermark');
          const valEl = document.getElementById('timecodeWatermarkValue');
          if (!el || !el.classList.contains('visible')) return null;
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if (cs.display === 'none' || r.width <= 0 || r.height <= 0) return null;
          return { text: (valEl || el).textContent.trim(), width: r.width, height: r.height };
        })()`), 'mpv guideWin 時間碼浮水印可見', 5000);
        assert.match(guideTc.text, /^\d{2}:\d{2}:\d{2}[:;]\d{2}$/, `mpv guideWin 時間碼浮水印異常：${guideTc.text}`);
      } finally {
        try { await guideClient.close(); } catch (_) {}
      }
    }
    await dispatchClick(client, await getRect(client, '[data-act="timecode-watermark"]'));

    // 5. 驗證切鏡結果寫入 .subtool 專案檔，清除母素材快取後重開專案可直接還原切鏡，無須再次辨識
    await client.evaluate(`window.SUB.Project.save()`);
    const savedRaw = fs.readFileSync(projectPath);
    const savedText = new TextDecoder('utf-16le').decode(savedRaw).replace(/^\uFEFF/, '');
    const savedJson = JSON.parse(savedText);
    assert.ok(Array.isArray(savedJson.sceneCuts) && savedJson.sceneCuts.length === 1, '.subtool 專案檔應包含 sceneCuts 欄位');
    assert.ok(savedJson.sceneCuts[0].cuts.length >= 3, '.subtool 內的切鏡清單應包含已偵測切鏡點');

    // 刪除 .subtool_Cache，確保後續還原完全來自專案檔而非外部快取
    fs.rmSync(path.join(profileDir, '.subtool_Cache'), { recursive: true, force: true });

    // 先重新打開切鏡面板並清除目前畫面上的切鏡標記，再重新載入專案檔
    await dispatchClick(client, await getRect(client, '#sceneCutToolbarBtn'));
    await waitFor(() => client.evaluate(`document.getElementById('sceneCutPanel')?.classList.contains('show') === true`), '重新開啟切鏡面板', 5000);
    await dispatchClick(client, await getRect(client, '#sceneCutClearBtn'));
    await waitFor(() => client.evaluate(`document.querySelectorAll('.clip-scene-cut-line').length === 0`), '清除切鏡標記線', 5000);

    const b64 = savedRaw.toString('base64');
    await client.evaluate(`window.SUB.Project.loadDesktop({ path: ${JSON.stringify(projectPath)}, b64: ${JSON.stringify(b64)} }, () => true)`);
    await waitFor(
      () => client.evaluate(`Boolean(window.SUB?.State?.clips?.length === 1 && document.querySelectorAll('.clip-scene-cut-line').length === 3)`),
      '重開 .subtool 專案後免重跑直接還原 3 條切鏡標記線',
      20000,
    );

    console.log(JSON.stringify({
      ok: true,
      appVersion,
      packaged: Boolean(PACKAGED_EXE),
      guideState,
      clipCutLines,
      persistedCutRecords: savedJson.sceneCuts.length,
      jumps: [firstJump, secondJump],
      snappedCueStart: createdCue.start,
      hasShotChangeRow,
    }, null, 2));
  } finally {
    try { await client?.close(); } catch (_) {}
    await stopElectron(child);
    verifiedCleanup(profileDir, prefix);
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
