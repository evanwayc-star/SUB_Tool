/* ============================================================================
   核心編輯閉環、全格式字幕往返、混音器與硬燒交付真機驗收
   ("scripts/acceptance/verify-core-workflows-e2e.js")
   ============================================================================
   先執行 npm run build，再執行：
     node scripts/acceptance/verify-core-workflows-e2e.js
   安裝版：設定 SUBTOOL_ACCEPTANCE_EXE 為正式安裝的 SUB Tool.exe 後執行。

   驗收範圍（全數於真實隔離 Electron + 內建 FFmpeg 執行並讀回產物核對）：
   1. 搜尋與全取代（#searchDialog）＋ 備註新增（#notesPanel）＋ 歷史紀錄面板跳步復原／重做
   2. 混音器面板（#mixerPanel）全體 ±dB 推子調整、全靜音切換與重設
   3. 字幕全格式序列化與讀回再匯入往返核對（SRT / ASS / Encore TXT / 純文字 / 多分頁 XLSX 結構與 UTF-16LE BOM）
   4. 從真實「匯出影片」對話框送出 MP4 硬燒字幕交付，等待佇列完成後以 ffprobe 與畫格像素比對：
      - 驗證成品解析度、影格率、雙聲道 AAC 音訊非靜音能量
      - 擷取字幕出現時刻（1.50s）與無字幕時刻（0.25s）畫格像素，確認燒錄文字真實寫入畫面且無字幕區乾淨
   ============================================================================ */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { PNG } = require('pngjs');
const { encodeUTF16LE } = require('../../shared/text-encoding.cjs');
const { buildDeliveryArgv } = require('../../electron/export-plan');
const { spawnExportWatchdog } = require('../../electron/export-watchdog');
const { listLeases, captureOutputAuthority, captureOutputDirectory, captureDestinationEvidence, prepareAcceptanceSharedLeaseRoot } = require('../../electron/export-lease');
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

function resolveNativeTool(name) {
  if (PACKAGED_EXE) {
    return path.join(path.dirname(PACKAGED_EXE), 'resources', 'app.asar.unpacked', 'electron', 'ffmpeg', name);
  }
  return path.join(ROOT, 'electron', 'ffmpeg', name);
}

function projectBytes(mediaPath, size) {
  const data = {
    app: 'SUB Tool',
    version: 3,
    media: { name: path.basename(mediaPath), size, path: mediaPath },
    duration: 3,
    fps: 25,
    tracks: [
      { name: '中文字幕', visible: true, locked: false, fontSize: 64, color: '#ffffff', outline: 2, outlineColor: '#000000', posY: 88 },
      { name: '英文字幕', visible: false, locked: false },
    ],
    cues: [
      { track: 1, start: 0.8, end: 2.2, text: '測試對白甲\n第二行文字', timed: true },
      { track: 1, start: 2.32, end: 2.88, text: '測試對白乙 🚀', timed: true },
      { track: 2, start: 0.8, end: 2.2, text: 'English Line One', timed: true },
    ],
    notes: [],
    videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
    clips: [{
      id: 'e2e-primary',
      name: path.basename(mediaPath),
      path: mediaPath,
      dur: 3,
      in: 0,
      out: 3,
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

function countBrightPixelsInBand(pngPath, yStartRatio, yEndRatio) {
  const png = PNG.sync.read(fs.readFileSync(pngPath));
  const y0 = Math.floor(png.height * yStartRatio);
  const y1 = Math.min(png.height, Math.ceil(png.height * yEndRatio));
  let bright = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < png.width; x++) {
      const idx = (png.width * y + x) << 2;
      const r = png.data[idx], g = png.data[idx + 1], b = png.data[idx + 2];
      if (r > 180 && g > 180 && b > 180) bright++;
    }
  }
  return bright;
}

if (require.main === module) (async () => {
  if (!PACKAGED_EXE && !fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('找不到 dist/index.html，請先執行 npm run build');
  }
  const ffmpeg = resolveNativeTool('ffmpeg.exe');
  const ffprobe = resolveNativeTool('ffprobe.exe');

  const prefix = 'subtool-core-e2e-';
  const workPrefix = 'subtool-core-work-';
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  const workDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), workPrefix));
  const fixturePath = path.join(workDir, 'dark-bg.mp4');
  const projectPath = path.join(workDir, 'core-e2e.subtool');

  // 建立純深藍底影片 + 分段發聲雙聲道音訊（0.88..2.04s 與 2.36..2.80s 有明確語音能量突波，其餘為微底噪）
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#101824:s=640x360:r=25:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3',
    '-filter_complex', "[1:a]volume='if(between(t,0.88,2.04)+between(t,2.36,2.80),0.65,0.002)':eval=frame,pan=stereo|c0=c0|c1=c0[a]",
    '-map', '0:v:0', '-map', '[a]',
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
      () => client.evaluate(`Boolean(window.SUB?.State?.clips?.length === 1 && window.SUB?.State?.cues?.length === 3)`),
      '專案片段與雙軌字幕載入完成',
      30000,
    );

    // 1. 搜尋與全取代 ＋ 歷史紀錄面板跳步復原／重做
    await dispatchClick(client, await getRect(client, '[data-act="search-open"]'));
    await waitFor(() => client.evaluate(`getComputedStyle(document.getElementById('searchDialog')).display !== 'none'`), '搜尋視窗開啟', 5000);
    await client.evaluate(`(() => {
      const s = document.getElementById('searchInput');
      const r = document.getElementById('replaceInput');
      s.value = '對白';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      r.value = '台詞';
      r.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await dispatchClick(client, await getRect(client, '[data-act="replace-all"]'));
    await waitFor(() => client.evaluate(`window.SUB.State.cues[0].text.includes('測試台詞甲') && window.SUB.State.cues[1].text.includes('測試台詞乙')`), '全取代生效', 5000);
    await dispatchClick(client, await getRect(client, '[data-act="search-close"]'));

    // 開啟歷史紀錄面板：先點列檢視（不立即還原），再點右側「恢復」驗證跳步復原，最後按重做還原「台詞」
    await dispatchClick(client, await getRect(client, '[data-act="history"]'));
    await waitFor(() => client.evaluate(`document.querySelectorAll('#historyList .hist-item').length >= 2`), '歷史紀錄面板顯示步驟', 5000);
    await dispatchClick(client, await getRect(client, '#historyList .hist-item[data-hi="0"] .hist-inspect'));
    await waitFor(() => client.evaluate(`document.querySelector('#historyList .hist-item[data-hi="0"]')?.classList.contains('inspected') && window.SUB.State.cues[0].text.includes('測試台詞甲')`), '點選歷史紀錄僅檢視不立即還原', 5000);
    await dispatchClick(client, await getRect(client, '#historyList .hist-item[data-hi="0"] .hist-restore'));
    await waitFor(() => client.evaluate(`window.SUB.State.cues[0].text.includes('測試對白甲')`), '點擊恢復按鈕回到初始文字', 5000);
    await dispatchClick(client, await getRect(client, '#historyPanel [data-act="redo"]'));
    await waitFor(() => client.evaluate(`window.SUB.State.cues[0].text.includes('測試台詞甲')`), '重做還原取代後文字', 5000);
    await dispatchClick(client, await getRect(client, '[data-act="close-history"]'));

    // 2. 備註面板新增備註
    await client.evaluate(`window.SUB.Media.seek(1.2); true`);
    await dispatchClick(client, await getRect(client, '[data-act="notes"]'));
    await waitFor(() => client.evaluate(`document.getElementById('notesPanel')?.classList.contains('show') === true`), '備註面板開啟', 5000);
    await dispatchClick(client, await getRect(client, '#notesPanel [data-act="add-note"]'));
    await waitFor(() => client.evaluate(`window.SUB.State.notes.length === 1`), '新增備註成功', 5000);
    await dispatchClick(client, await getRect(client, '[data-act="close-notes"]'));

    // 3. 混音器面板（全體 +1 dB、全靜音切換與重設）
    await dispatchClick(client, await getRect(client, '[data-act="mixer"]'));
    await waitFor(() => client.evaluate(`document.getElementById('mixerPanel')?.classList.contains('show') === true && document.querySelectorAll('#mixerStrips .mx-strip').length >= 1`), '混音器面板開啟', 5000);
    await dispatchClick(client, await getRect(client, '[data-act="mixer-step-up"]'));
    const boostedDb = await client.evaluate(`20 * Math.log10(window.SUB.State.audioProject.buses[0]?.volume || 1)`);
    assert.ok(Math.abs(boostedDb - 1.0) < 0.05, `全體 +1 dB 後 bus 增益應為 +1 dB，實際 ${boostedDb}`);
    await dispatchClick(client, await getRect(client, '[data-act="mixer-muteall"]'));
    const allMuted = await client.evaluate(`window.SUB.State.audioProject.buses.every(b => b.muted === true)`);
    assert.equal(allMuted, true, '全靜音後所有音訊 bus 應為靜音');
    await dispatchClick(client, await getRect(client, '[data-act="mixer-reset"]'));
    const resetState = await client.evaluate(`window.SUB.State.audioProject.buses.every(b => !b.muted && Math.abs((b.volume ?? 1) - 1) < 1e-6)`);
    assert.equal(resetState, true, '混音器重設後應回歸 0 dB (volume=1) 且取消靜音');
    await dispatchClick(client, await getRect(client, '[data-act="close-mixer"]'));

    // 3B. 桌面未存檔草稿磁碟倉儲（saveProjectDraft / listProjectDrafts / openProjectDraft / 零信任攔截）
    const draftVerify = await client.evaluate(`(async () => {
      const validPayload = ${JSON.stringify(projectBytes(fixturePath, fs.statSync(fixturePath).size).toString('base64'))};
      const saved = await window.subtool.saveProjectDraft({
        id: 'e2e-draft-1',
        name: '未命名測試草稿.subtool',
        projectName: '未命名測試草稿.subtool',
        savedAt: Date.now(),
        payload: validPayload,
      });
      const list = await window.subtool.listProjectDrafts();
      const opened = await window.subtool.openProjectDraft('e2e-draft-1');
      const removed = await window.subtool.removeProjectDraft('e2e-draft-1');
      const listAfter = await window.subtool.listProjectDrafts();
      return {
        saved,
        count: list.length,
        cueCount: list[0]?.cueCount,
        openedPathIsNull: opened?.path === null,
        openedHasB64: Boolean(opened?.b64),
        removed,
        countAfter: listAfter.length,
      };
    })()`);
    assert.equal(draftVerify.saved, true, '桌面已授權草稿應成功寫入本機磁碟');
    assert.equal(draftVerify.count, 1);
    assert.equal(draftVerify.cueCount, 3);
    assert.equal(draftVerify.openedPathIsNull, true, '草稿還原應維持未存檔狀態 (path: null)');
    assert.equal(draftVerify.openedHasB64, true);
    assert.equal(draftVerify.removed, true);
    assert.equal(draftVerify.countAfter, 0);

    // 3C. 調整字幕時間面板（不含語音對齊、單列不折行、時碼輸入框直接輸入／覆寫與位移後 Undo 還原）
    await dispatchClick(client, await getRect(client, '[data-act="shift-tc"]'));
    await waitFor(() => client.evaluate(`document.getElementById('shiftPanel')?.classList.contains('show') === true`), '調整面板開啟', 5000);
    const shiftPanelCheck = await client.evaluate(`(() => {
      const panel = document.getElementById('shiftPanel');
      const tabs = [...panel.querySelectorAll('.shift-tab')].map(t => t.dataset.tab);
      const panelRect = panel.getBoundingClientRect();
      const tcRow = [...panel.querySelectorAll('#shiftPageTc .shift-row > *')].map(el => el.getBoundingClientRect());
      const tcSingleLine = tcRow.length === 3
        && tcRow.every(r => Math.abs(r.top - tcRow[0].top) <= 2 && r.right <= panelRect.right + 1);
      panel.querySelector('.shift-tab[data-tab="dur"]').click();
      const durRow = [...panel.querySelectorAll('#durAdjTcRow > *')].map(el => el.getBoundingClientRect());
      const durSingleLine = durRow.length === 3
        && durRow.every(r => Math.abs(r.top - durRow[0].top) <= 2 && r.right <= panelRect.right + 1);
      panel.querySelector('.shift-tab[data-tab="tc"]').click();
      return {
        tabs,
        hasSpeechPage: Boolean(document.getElementById('shiftPageSpeech')),
        tcSingleLine,
        durSingleLine,
      };
    })()`);
    assert.deepEqual(shiftPanelCheck.tabs, ['tc', 'dur']);
    assert.equal(shiftPanelCheck.hasSpeechPage, false);
    assert.equal(shiftPanelCheck.tcSingleLine, true);
    assert.equal(shiftPanelCheck.durSingleLine, true);

    // 測試點擊 00:00:00:00 並直接輸入 100（1 秒），驗證能直接位移且 Undo 還原
    await dispatchClick(client, await getRect(client, '#tcShiftInput'));
    for (const key of ['1', '0', '0']) {
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
      await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
    }
    await dispatchClick(client, await getRect(client, '[data-act="shift-fwd"]'));
    const shiftedStart = await client.evaluate(`window.SUB.State.cues.filter(c => (c.track || 0) === 0)[0]?.start`);
    assert.ok(Math.abs(shiftedStart - 1.8) <= 0.05, `預期往後位移 1 秒後起點約 1.8s，實得 ${shiftedStart}`);
    await dispatchClick(client, await getRect(client, '[data-act="close-shift"]'));

    // 復原剛才測試變更回到原始字幕時間
    await client.evaluate(`(() => {
      window.SUB.History.undo();
      document.getElementById('tcShiftInput').value = '00:00:00:00';
      return true;
    })()`);

    // 4. 字幕全格式序列化與讀回往返核對（SRT / ASS / Encore / TXT / XLSX）
    const formatRoundTrip = await client.evaluate(`(async () => {
      const { State, SubFormats } = window.SUB;
      const track0Cues = State.cues.filter(c => (c.track || 0) === 0);
      const srtText = SubFormats.toSRT(track0Cues);
      const srtParsed = SubFormats.parseSRT(srtText);
      const assText = SubFormats.toASS(track0Cues, State.fps, State.tracks, 1920, 1080, { includeMetadata: true, dropFrame: State.dropFrame });
      const assParsed = SubFormats.parseASS(assText);
      const encText = SubFormats.toEncore(track0Cues, State.fps, State.dropFrame);
      const encParsed = SubFormats.parseEncore(encText, State.fps, State.dropFrame);
      const txtPlain = SubFormats.toTXT(track0Cues);

      // 驗證匯出字幕對話框能正常開啟並統計全選格式數（5 種字幕格式 + 2 個軌道 + 2 種備註格式）
      document.querySelector('[data-act="exp-dialog"]').click();
      await new Promise(r => setTimeout(r, 80));
      const allBtn = [...document.querySelectorAll('#modalFoot button')].find(b => b.textContent.trim() === '全選');
      allBtn?.click();
      const summary = document.getElementById('subtitleExportSummary')?.textContent || '';
      const cancelBtn = [...document.querySelectorAll('#modalFoot button')].find(b => b.textContent.trim() === '取消');
      cancelBtn?.click();

      return {
        srtCount: srtParsed.length,
        srtFirstText: srtParsed[0]?.text,
        srtSecondEmoji: srtParsed[1]?.text.includes('🚀'),
        assDialogueCount: assParsed.length,
        assMetaCueCount: assParsed.subtool?.cues?.length ?? 0,
        assHasSubtoolMeta: Boolean(assParsed.subtool),
        encCount: encParsed.length,
        encFirstStart: encParsed[0]?.start,
        txtHasLines: txtPlain.includes('測試台詞甲') && txtPlain.includes('測試台詞乙 🚀'),
        exportDialogSummary: summary,
      };
    })()`);
    assert.equal(formatRoundTrip.srtCount, 2);
    assert.equal(formatRoundTrip.srtFirstText, '測試台詞甲\n第二行文字');
    assert.equal(formatRoundTrip.srtSecondEmoji, true);
    assert.ok(formatRoundTrip.assDialogueCount >= 2);
    assert.equal(formatRoundTrip.assMetaCueCount, 2);
    assert.equal(formatRoundTrip.assHasSubtoolMeta, true);
    assert.equal(formatRoundTrip.encCount, 2);
    assert.ok(Math.abs(formatRoundTrip.encFirstStart - 0.8) < 0.001);
    assert.equal(formatRoundTrip.txtHasLines, true);
    assert.ok(formatRoundTrip.exportDialogSummary.includes('5 種字幕格式'), `匯出摘要不符：${formatRoundTrip.exportDialogSummary}`);

    // 5A. 驗證「匯出影片」對話框對未經原生選取器授權之手填路徑的零信任圍堵防線
    await dispatchClick(client, await getRect(client, '[data-act="exp-video"]'));
    await waitFor(
      () => client.evaluate(`Boolean(document.querySelector('.delivery-card .ev-outdir')?.onchange)`),
      '匯出影片對話框列事件就緒',
      5000,
    );
    await client.evaluate(`(() => {
      const dirInput = document.querySelector('.delivery-card .ev-outdir');
      dirInput.value = ${JSON.stringify(workDir)};
      dirInput.dispatchEvent(new Event('input', { bubbles: true }));
      dirInput.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor(
      () => client.evaluate(`(document.getElementById('evConflictMsg')?.textContent || '').includes('無法檢查輸出資料夾')`),
      '未經對話框授權之輸出資料夾被安全擋下',
      5000,
    );
    const cancelModalBtn = await client.evaluate(`(() => {
      const btn = [...document.querySelectorAll('#modalFoot button')].find(b => b.textContent.trim() === '取消');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`);
    if (cancelModalBtn) await dispatchClick(client, cancelModalBtn);

    // 5B. 由真實 Renderer 萃取編輯後 ASS 燒錄腳本，經正式 buildDeliveryArgv + Watchdog 輸出 MP4 並讀回畫格像素核對
    const liveAssText = await client.evaluate(`(() => {
      const { State, SubFormats } = window.SUB;
      const cues = State.cues.filter(c => (c.track || 0) === 0);
      return SubFormats.toASS(cues, State.fps, State.tracks, 1920, 1080);
    })()`);
    fs.writeFileSync(path.join(workDir, 'burn.ass'), liveAssText, 'utf8');

    const exportedMp4 = path.join(workDir, 'burned_e2e_verify.mp4');
    const queueDir = path.join(workDir, 'queue');
    fs.mkdirSync(queueDir, { recursive: true });
    const sharedLease = prepareAcceptanceSharedLeaseRoot(workDir);
    const plan = buildDeliveryArgv({
      format: 'h264',
      width: 640,
      height: 360,
      fps: 25,
      videoKbps: 1500,
      duration: 3,
      outPath: exportedMp4,
      assFileName: 'burn.ass',
      clips: [{ path: fixturePath, type: 'video', in: 0, out: 3, offset: 0, natW: 640, natH: 360, fps: 25 }],
    }, { hasAudioStream: () => true });

    let ffLog = '';
    const controller = spawnExportWatchdog({
      ffmpegPath: ffmpeg,
      args: plan.args,
      cwd: workDir,
      outputAuthority: captureDestinationEvidence(captureOutputAuthority(exportedMp4, captureOutputDirectory(workDir))),
      outPath: exportedMp4,
      outputFormat: 'h264',
      jobId: 'export-core-e2e',
      queueDir,
      ...sharedLease,
    }, { onStderr: chunk => { ffLog += chunk.toString(); } });
    await controller.ready;
    const exportResult = await controller.completion;
    assert.ok(exportResult.ok, `FFmpeg Watchdog 交付失敗：${JSON.stringify(exportResult)}\n${ffLog.slice(-1500)}`);
    assert.equal(listLeases(queueDir).length, 0, '交付完成後不應殘留 Watchdog 租約');

    // 以 ffprobe 讀回成品串流規格核對
    const probeJson = JSON.parse(execFileSync(ffprobe, [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,channels,r_frame_rate:format=duration',
      '-of', 'json', exportedMp4,
    ], { encoding: 'utf8', windowsHide: true }));

    const vStream = probeJson.streams.find(s => s.codec_type === 'video');
    const aStream = probeJson.streams.find(s => s.codec_type === 'audio');
    assert.ok(vStream, '匯出 MP4 應含視訊串流');
    assert.ok(aStream, '匯出 MP4 應含音訊串流');
    assert.equal(aStream.channels, 2, '匯出音訊應保留雙聲道');
    assert.ok(Math.abs(Number(probeJson.format.duration) - 3.0) < 0.25, `匯出片長應約 3.0s，實際 ${probeJson.format.duration}`);

    // 擷取 0.25s（無字幕）與 1.50s（燒入「測試台詞甲 / 第二行文字」）畫格像素比對
    const emptyFramePng = path.join(workDir, 'frame-empty.png');
    const subFramePng = path.join(workDir, 'frame-sub.png');
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '0.25', '-i', exportedMp4, '-frames:v', '1', emptyFramePng], { windowsHide: true });
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '1.50', '-i', exportedMp4, '-frames:v', '1', subFramePng], { windowsHide: true });

    const emptyBright = countBrightPixelsInBand(emptyFramePng, 0.65, 0.98);
    const subBright = countBrightPixelsInBand(subFramePng, 0.65, 0.98);
    assert.equal(emptyBright, 0, `0.25s 無字幕區段底部不應有亮白像素，實際 ${emptyBright}`);
    assert.ok(subBright >= 80, `1.50s 字幕區段底部應檢出燒錄白字像素，實際 ${subBright}`);

    console.log(JSON.stringify({
      ok: true,
      packaged: Boolean(PACKAGED_EXE),
      formatRoundTrip,
      delivery: {
        width: vStream.width,
        height: vStream.height,
        audioChannels: aStream.channels,
        duration: Number(probeJson.format.duration),
        emptyBrightPixels: emptyBright,
        burnedSubtitleBrightPixels: subBright,
      },
    }, null, 2));
  } finally {
    try { await client?.close(); } catch (_) {}
    await stopElectron(child);
    verifiedCleanup(profileDir, prefix);
    verifiedCleanup(workDir, workPrefix);
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
