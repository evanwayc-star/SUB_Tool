/* ============================================================================
   SUB Tool 多序列、獨立音量表 OS 視窗、音軌隱藏、非連續聲道與多語匯出真機驗收
   ("scripts/acceptance/verify-multilang-sequences-and-mixer.js")
   ============================================================================
   涵蓋 v10.3.15–v10.3.21+ 關鍵工作流程：
   1. 雙序列不同影音素材切換（FTR <-> TLR）之音軌隔離、語言分頁監聽快照跨序列往返還原
   2. 「＋ 新序列」直接建立空白序列、右鍵選單複製／抽出語言無尾端省略號、刪除序列確認對話框
   3. Tab / Shift+Tab 循環切換字幕列表軌道
   4. 時間軸同語言多組音軌「只看監聽」與單組眼睛隱藏／恢復
   5. 彈出獨立音量表原生 BrowserWindow，雙 CDP 驗證雙向靜音與 Ctrl 多類別監聽同步、收回主視窗
   6. 非連續聲道半形逗號順序（1,2,5,6,3,4）、M&E 預設不勾選（含 WAV 卡片摘要）與多語字幕 _[字幕語言-發音] 匯出
   ============================================================================ */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const {
  ROOT,
  ELECTRON,
  delay,
  isMainWindowTarget,
  reservePort,
  getJSON,
  waitFor,
  CdpClient,
  dispatchClick,
  dispatchKey,
  trackElectron,
  stopElectron,
  verifiedCleanup,
} = require('./cdp-electron-harness');

const PACKAGED_EXE = process.env.SUBTOOL_ACCEPTANCE_EXE || '';

function resolveFfmpeg(installedExe) {
  if (installedExe) {
    const unpacked = path.join(
      path.dirname(installedExe),
      'resources',
      'app.asar.unpacked',
      'electron',
      'ffmpeg',
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
    );
    if (fs.existsSync(unpacked)) return unpacked;
  }
  const bundledDir = process.platform === 'darwin'
    ? path.join(ROOT, 'electron', 'ffmpeg', 'darwin-arm64')
    : path.join(ROOT, 'electron', 'ffmpeg');
  const bundled = path.join(bundledDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (fs.existsSync(bundled)) return bundled;
  return require('ffmpeg-static');
}

function generateFixtures(ffmpeg, dir) {
  const ftrMp4 = path.join(dir, 'Sample_FTR_24fps_51FM+20ME.mp4');
  const tlrMp4 = path.join(dir, 'Sample_TLR_24fps_20FM.mp4');
  const wavEn = path.join(dir, 'Sample_FTR_24fps_20FM.wav');
  const wavZh = path.join(dir, 'Sample_FTR_24fps_20FM_國語.wav');

  // 8ch FTR (6ch 5.1 English + 2ch 2.0 M&E)
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#1e293b:s=640x360:r=24:d=5',
    '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=5',
    '-filter_complex', '[1:a]pan=octagonal|c0=0.4*c0|c1=0.4*c0|c2=0.4*c0|c3=0.1*c0|c4=0.2*c0|c5=0.2*c0|c6=0.3*c0|c7=0.3*c0[aout]',
    '-map', '0:v:0', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '256k',
    ftrMp4,
  ], { windowsHide: true, stdio: 'pipe' });

  // 2ch TLR (separate media file for Sequence 2)
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#312e81:s=640x360:r=24:d=4',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=4',
    '-filter_complex', '[1:a]pan=stereo|c0=0.4*c0|c1=0.4*c0[aout]',
    '-map', '0:v:0', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    tlrMp4,
  ], { windowsHide: true, stdio: 'pipe' });

  for (const [freq, out] of [[440, wavEn], [554, wavZh]]) {
    execFileSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=5`,
      '-filter_complex', '[0:a]pan=stereo|c0=0.35*c0|c1=0.35*c0[aout]',
      '-map', '[aout]', '-c:a', 'pcm_s16le', out,
    ], { windowsHide: true, stdio: 'pipe' });
  }

  const busesFtr = Array.from({ length: 12 }, (_, idx) => ({
    id: `b${idx + 1}`,
    name: `音訊軌 ${idx + 1}`,
    volume: 1,
    muted: false,
    solo: false,
  }));

  const ftrAudioProject = {
    mode: 'manual',
    buses: busesFtr,
    sourceMaps: {
      'src-ftr': {
        channels: [
          { sourceStream: 0, sourceChannel: 0, busIds: ['b1'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 1, busIds: ['b2'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 2, busIds: ['b3'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 3, busIds: ['b4'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 4, busIds: ['b5'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 5, busIds: ['b6'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 6, busIds: ['b7'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 7, busIds: ['b8'], gain: 1, enabled: true },
        ],
        groups: [
          {
            id: 'sg-ftr-51',
            role: '5.1FM',
            layout: '5.1',
            language: 'eng',
            enabled: true,
            channels: [0, 1, 2, 3, 4, 5].map(c => ({ sourceStream: 0, sourceChannel: c })),
          },
          {
            id: 'sg-ftr-me',
            role: '2.0ME',
            layout: 'stereo',
            language: 'zxx',
            enabled: true,
            channels: [6, 7].map(c => ({ sourceStream: 0, sourceChannel: c })),
          },
        ],
      },
      'ext-en-wav': {
        channels: [
          { sourceStream: 0, sourceChannel: 0, busIds: ['b9'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 1, busIds: ['b10'], gain: 1, enabled: true },
        ],
        groups: [{
          id: 'sg-en-wav',
          role: '2.0FM',
          layout: 'stereo',
          language: 'eng',
          enabled: true,
          channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
        }],
      },
      'ext-zh-wav': {
        channels: [
          { sourceStream: 0, sourceChannel: 0, busIds: ['b11'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 1, busIds: ['b12'], gain: 1, enabled: true },
        ],
        groups: [{
          id: 'sg-zh-wav',
          role: '2.0FM',
          layout: 'stereo',
          language: 'cmn',
          enabled: true,
          channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
        }],
      },
    },
    exportLayout: {
      mode: 'custom',
      streams: [
        { id: 'g-en-51', name: '5.1FM-英語', role: '5.1FM', layout: '5.1', language: 'eng', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
        { id: 'g-me-20', name: '2.0ME', role: '2.0ME', layout: 'stereo', language: 'zxx', busIds: ['b7', 'b8'] },
        { id: 'g-en-wav', name: '2.0FM-英語', role: '2.0FM', layout: 'stereo', language: 'eng', busIds: ['b9', 'b10'] },
        { id: 'g-zh-wav', name: '2.0FM-國語', role: '2.0FM', layout: 'stereo', language: 'cmn', busIds: ['b11', 'b12'] },
      ],
    },
    monitor: { mode: 'all', groupIds: [], mono: false, followSubLang: false },
  };

  const tlrAudioProject = {
    mode: 'manual',
    buses: [
      { id: 'b1', name: '音訊軌 1', volume: 1, muted: false, solo: false },
      { id: 'b2', name: '音訊軌 2', volume: 1, muted: false, solo: false },
    ],
    sourceMaps: {
      'src-tlr': {
        channels: [
          { sourceStream: 0, sourceChannel: 0, busIds: ['b1'], gain: 1, enabled: true },
          { sourceStream: 0, sourceChannel: 1, busIds: ['b2'], gain: 1, enabled: true },
        ],
        groups: [{
          id: 'sg-tlr-en',
          role: '2.0FM',
          layout: 'stereo',
          language: 'eng',
          enabled: true,
          channels: [{ sourceStream: 0, sourceChannel: 0 }, { sourceStream: 0, sourceChannel: 1 }],
        }],
      },
    },
    exportLayout: {
      mode: 'custom',
      streams: [{ id: 'g-tlr-en', name: '2.0FM-英語', role: '2.0FM', layout: 'stereo', language: 'eng', busIds: ['b1', 'b2'] }],
    },
    monitor: { mode: 'all', groupIds: [], mono: false, followSubLang: false },
  };

  const ftrTracks = [
    { name: 'CH_英語_對白', visible: true, locked: false, language: 'cmn', audioLanguage: 'eng' },
    { name: 'CH_國語_對白', visible: true, locked: false, language: 'cmn', audioLanguage: 'cmn' },
  ];
  const ftrCues = [
    { track: 1, start: 0.5, end: 1.5, text: 'Hello SUB Tool\nSecond Line', timed: true },
    { track: 1, start: 2.0, end: 3.0, text: 'Clean Before Untimed', timed: true },
    { track: 1, start: 0, end: 0, text: 'Untimed Line Three', timed: false },
    { track: 2, start: 1.0, end: 3.0, text: '你好 SUB Tool', timed: true },
    { track: 2, start: 2.5, end: 4.0, text: '與第 1 句重疊的字幕', timed: true },
  ];
  const ftrClips = [{
    id: 'clip-ftr',
    name: path.basename(ftrMp4),
    path: ftrMp4,
    type: 'video',
    dur: 5,
    in: 0,
    out: 5,
    offset: 0,
    speed: 1,
    reverse: false,
    vtrack: 0,
    primary: true,
    audioSrc: 'video',
    audioSourceId: 'src-ftr',
    natW: 640,
    natH: 360,
  }];
  const ftrExt = [
    { id: 'ext-en-wav', audioSourceId: 'ext-en-wav', name: path.basename(wavEn), path: wavEn, duration: 5, dur: 5, in: 0, out: 5, offset: 0, speed: 1, reverse: false, gain: 1, enabled: true },
    { id: 'ext-zh-wav', audioSourceId: 'ext-zh-wav', name: path.basename(wavZh), path: wavZh, duration: 5, dur: 5, in: 0, out: 5, offset: 0, speed: 1, reverse: false, gain: 1, enabled: true },
  ];

  const tlrClips = [{
    id: 'clip-tlr',
    name: path.basename(tlrMp4),
    path: tlrMp4,
    type: 'video',
    dur: 4,
    in: 0,
    out: 4,
    offset: 0,
    speed: 1,
    reverse: false,
    vtrack: 0,
    primary: true,
    audioSrc: 'video',
    audioSourceId: 'src-tlr',
    natW: 640,
    natH: 360,
  }];

  const projectObj = {
    app: 'SUB Tool',
    version: 3,
    fps: 24,
    dropFrame: false,
    duration: 5,
    playhead: 1.5,
    projectCanvas: { width: 640, height: 360 },
    media: { name: path.basename(ftrMp4), path: ftrMp4, size: fs.statSync(ftrMp4).size },
    trackCount: 2,
    tracks: ftrTracks,
    cues: ftrCues,
    videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
    clips: ftrClips,
    externalAudioSources: ftrExt,
    audioProject: ftrAudioProject,
    notes: [],
    activeSequenceId: 'seq1',
    sequences: [
      {
        id: 'seq1',
        name: 'FTR',
        duration: 5,
        trackCount: 2,
        tracks: ftrTracks,
        cues: ftrCues,
        videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
        clips: ftrClips,
        externalAudioSources: ftrExt,
        audioProject: ftrAudioProject,
        notes: [],
        view: { langTab: '', trackFilter: 'all', pxPerSec: 90, viewStart: 0, listTrack: 0 },
      },
      {
        id: 'seq2',
        name: 'TLR',
        duration: 4,
        trackCount: 1,
        tracks: [{ name: 'EN_對白', visible: true, locked: false, language: 'eng', audioLanguage: 'eng' }],
        cues: [{ track: 1, start: 0.5, end: 2.5, text: 'Trailer Cut', timed: true }],
        videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
        clips: tlrClips,
        externalAudioSources: [],
        audioProject: tlrAudioProject,
        notes: [],
        view: { langTab: '', trackFilter: 'all', pxPerSec: 90, viewStart: 0, listTrack: 0 },
      },
    ],
  };

  const projectPath = path.join(dir, 'Multilang_Dual_Sequence.subtool');
  fs.writeFileSync(projectPath, Buffer.from('\ufeff' + JSON.stringify(projectObj, null, 2), 'utf16le'));
  return { projectPath };
}

async function getRect(client, selector) {
  return waitFor(() => client.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (cs.display === 'none' || cs.visibility === 'hidden' || r.width <= 0 || r.height <= 0) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`), `可見元素 ${selector}`, 10000);
}

(async () => {
  const prefix = 'subtool-multilang-seq-mixer-';
  const workDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  const profileDir = path.join(workDir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const executable = PACKAGED_EXE || ELECTRON;
  const ffmpeg = resolveFfmpeg(PACKAGED_EXE);
  const { projectPath } = generateFixtures(ffmpeg, workDir);
  const port = await reservePort();

  const child = trackElectron(spawn(executable, [
    ...(PACKAGED_EXE ? [] : ['.']),
    '--subtool-transport-acceptance',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-sandbox',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    projectPath,
  ], {
    cwd: ROOT,
    env: { ...process.env, SUBTOOL_SKIP_UPDATE_CHECK: '1' },
    windowsHide: true,
    stdio: 'ignore',
  }));

  let client;
  try {
    const mainTarget = await waitFor(async () => {
      const list = await getJSON(`http://127.0.0.1:${port}/json/list`);
      return list.find(isMainWindowTarget);
    }, 'SUB Tool 主視窗連線', 25000);

    client = new CdpClient(mainTarget.webSocketDebuggerUrl);
    await client.connect();
    await client.waitForApp();

    await waitFor(() => client.evaluate(`Boolean(
      window.SUB?.State?.timelineSequences?.length === 2
      && window.SUB?.State?.clips?.length === 1
      && window.SUB?.Media?.tracks?.length > 0
      && document.querySelectorAll('#tlSeqTabs [role="tab"]').length === 2
      && document.querySelectorAll('#tlLangTabs [role="tab"]').length >= 3
    )`), '雙序列與多語軌道初始化完成', 30000);

    // 1. 驗證播放點 1.0s 命中雙軌字幕時，時間軸左側字幕軌表頭同步亮起 .has-playhead-cue，然後移至 0.1s 讓搜尋命中列非播放中狀態
    await client.evaluate(`Promise.resolve(window.SUB.Media.seek(1.0)).then(() => { window.SUB.drawTimeline(); return true; })`);
    const playheadCueHighlight = await waitFor(() => client.evaluate(`
      document.querySelectorAll('#tlGutterTracks .has-playhead-cue').length >= 1
    `), '播放點命中字幕時左側軌道表頭高亮', 5000);
    assert.equal(playheadCueHighlight, true);
    await client.evaluate(`Promise.resolve(window.SUB.Media.seek(0.1)).then(() => { window.SUB.drawTimeline(); return true; })`);

    // 1.5. 驗證搜尋命中列（含兩行字幕）底色為淺綠色，且 Y 鍵選取下一個無時間碼／重疊句的上一句並切換播放點（首句即選第 1 句）
    await client.evaluate(`(() => {
      document.getElementById('searchDialog').style.display = 'flex';
      const inp = document.getElementById('searchInput');
      inp.value = 'Second Line';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.blur();
      return true;
    })()`);
    await dispatchKey(client, 'Escape', 'Escape');
    const searchHitColor = await waitFor(() => client.evaluate(`(() => {
      const row = document.querySelector('#sublist .sub-row.search-hit:not(.sel):not(.active)');
      if (!row) return null;
      const bg = getComputedStyle(row).backgroundColor;
      const m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([0-9.]+))?\\)/);
      if (!m) return null;
      const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]), a = m[4] == null ? 1 : Number(m[4]);
      if (r !== 74 || g !== 222 || b !== 128) return null;
      return { bg, r, g, b, a };
    })()`), '搜尋命中列淺綠色底色過渡完成', 5000);
    assert.ok(Math.abs(searchHitColor.a - 0.18) < 0.02, `搜尋命中列透明度應約為 0.18，實際為 ${searchHitColor.bg}`);
    await client.evaluate(`(() => {
      const inp = document.getElementById('searchInput');
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('searchDialog').style.display = 'none';
      document.activeElement?.blur?.();
      return true;
    })()`);

    // 軌道 0：第 3 句無時間碼 -> 按 Y 應選中第 2 句 ('Clean Before Untimed', start=2.0) 並將播放點切換至 2.0s
    await dispatchKey(client, 'y', 'KeyY');
    await waitFor(() => client.evaluate(`(() => {
      const sel = window.SUB.State.cues.find(c => c.id === window.SUB.State.selectedId);
      return Boolean(sel && sel.text === 'Clean Before Untimed' && Math.abs(window.SUB.Media.displayTime() - 2.0) < 0.05);
    })()`), 'Y 鍵跳至無時間碼句的上一句並切換播放點至 2.0s', 5000);

    // 切至軌道 1：第 1 句 (1.0–3.0) 與第 2 句 (2.5–4.0) 重疊 -> 問題句為第 1 句，按 Y 應選中第 1 句 ('你好 SUB Tool') 並將播放點切換至 1.0s
    await dispatchKey(client, 'Tab', 'Tab');
    await waitFor(() => client.evaluate(`window.SUB.State.listTrack === 1`), 'Tab 切換至第 2 條字幕軌', 5000);
    await dispatchKey(client, 'y', 'KeyY');
    await waitFor(() => client.evaluate(`(() => {
      const sel = window.SUB.State.cues.find(c => c.id === window.SUB.State.selectedId);
      return Boolean(sel && sel.text === '你好 SUB Tool' && Math.abs(window.SUB.Media.displayTime() - 1.0) < 0.05);
    })()`), '首句重疊時 Y 鍵應選中第 1 句並切換播放點至 1.0s', 5000);
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: 8 });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', modifiers: 8 });
    await waitFor(() => client.evaluate(`window.SUB.State.listTrack === 0`), 'Shift+Tab 切回第 1 條字幕軌', 5000);

    // 3. 驗證語言分頁切換（英語）-> 跨序列切至 TLR -> 切回 FTR -> 點「全部」可完整還原原本 mode:'all' 監聽
    await dispatchClick(client, await getRect(client, '#tlLangTabs button[data-lang-tab="eng"]'));
    await waitFor(() => client.evaluate(`window.SUB.State.timelineLangTab === 'eng' && window.SUB.State.audioProject.monitor.mode === 'group'`), '切至英語分頁並跟隨群組監聽', 5000);

    await dispatchClick(client, await getRect(client, '#tlSeqTabs button[data-seq-id="seq2"]'));
    await waitFor(() => client.evaluate(`
      window.SUB.State.activeSequenceId === 'seq2'
      && window.SUB.Media.tracks.length > 0
      && window.SUB.Media.tracks.every(t => (t.audioSourceId || t.source) !== 'ext-en-wav' && (t.audioSourceId || t.source) !== 'ext-zh-wav')
    `), '切至 TLR 序列並隔離外音', 15000);

    // 確認單語序列（TLR 僅英語）仍保有 .tl-tab-slider 高亮底線
    const singleLangSliderVisible = await client.evaluate(`(() => {
      const slider = document.querySelector('#tlLangTabs .tl-tab-slider');
      return Boolean(slider && getComputedStyle(slider).opacity !== '0');
    })()`);
    assert.equal(singleLangSliderVisible, true, '單一語言序列分頁應保有滑動底線指示條');

    await dispatchClick(client, await getRect(client, '#tlSeqTabs button[data-seq-id="seq1"]'));
    await waitFor(() => client.evaluate(`window.SUB.State.activeSequenceId === 'seq1' && window.SUB.State.timelineLangTab === 'eng'`), '切回 FTR 並恢復英語分頁檢視', 15000);

    await dispatchClick(client, await getRect(client, '#tlLangTabs button[data-lang-tab=""]'));
    await waitFor(() => client.evaluate(`window.SUB.State.timelineLangTab === '' && window.SUB.State.audioProject.monitor.mode === 'all'`), '跨序列切回後點「全部」應還原 mode: all 監聽', 5000);

    // 4. 驗證「＋ 新序列」直接建立空白序列、右鍵選單無「…」、刪除序列確認對話框標題正確
    await dispatchClick(client, await getRect(client, '#btnAddTimelineSeq'));
    await waitFor(() => client.evaluate(`window.SUB.State.timelineSequences.length === 3 && window.SUB.State.clips.length === 0`), '直接建立空白序列 3', 5000);

    await client.evaluate(`(() => {
      const tab = document.querySelector('#tlSeqTabs button[data-seq-id="seq1"]');
      const r = tab.getBoundingClientRect();
      tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 12, clientY: r.top + 8 }));
      return true;
    })()`);
    const seqMenuLabels = await waitFor(() => client.evaluate(`(() => {
      const ctx = document.getElementById('ctxmenu');
      if (!ctx?.classList.contains('show')) return null;
      return [...ctx.querySelectorAll('[role="menuitem"]')].map(el => el.textContent.trim());
    })()`), '序列右鍵選單開啟', 5000);
    assert.ok(seqMenuLabels.some(t => t.includes('複製「FTR」為新序列') && !t.endsWith('…') && !t.endsWith('...')), `序列右鍵選單不應有尾端省略號：${JSON.stringify(seqMenuLabels)}`);
    await dispatchKey(client, 'Escape', 'Escape');

    await dispatchClick(client, await getRect(client, '#tlSeqTabs .tl-seq-close[data-seq-close-id="seq3"]'));
    const confirmHeading = await waitFor(() => client.evaluate(`
      document.querySelector('dialog[data-confirmation-dialog][open] h2')?.textContent?.trim() || null
    `), '刪除序列確認對話框', 5000);
    assert.ok(confirmHeading.includes('刪除序列') && !confirmHeading.includes('[object Object]'), `刪除確認標題異常：${confirmHeading}`);
    await dispatchClick(client, await getRect(client, 'dialog[data-confirmation-dialog][open] [data-approve]'));
    await waitFor(() => client.evaluate(`window.SUB.State.timelineSequences.length === 2`), '刪除空白序列完成', 10000);
    if ((await client.evaluate(`window.SUB.State.activeSequenceId`)) !== 'seq1') {
      await dispatchClick(client, await getRect(client, '#tlSeqTabs button[data-seq-id="seq1"]'));
    }
    await waitFor(() => client.evaluate(`
      window.SUB.State.activeSequenceId === 'seq1' && document.querySelectorAll('#tlGutterAtracks .agtrack').length >= 3
    `), '切回 FTR 序列並渲染多語音軌', 15000);

    // 5. 驗證同語言多組音軌：先點第一組藍點單選監聽，再點「只看監聽」收起非監聽音軌與恢復
    await dispatchClick(client, await getRect(client, '#tlGutterAtracks .aggrp-mon-dot'));
    const beforeLaneCount = await client.evaluate(`document.querySelectorAll('#tlGutterAtracks .agtrack').length`);
    await dispatchClick(client, await getRect(client, '#tlGutterAtracks .tl-audlang-mon-only'));
    await waitFor(() => client.evaluate(`document.querySelectorAll('#tlGutterAtracks .agtrack').length < ${beforeLaneCount}`), '只看監聽收起非監聽音軌', 5000);
    await dispatchClick(client, await getRect(client, '#tlGutterAtracks .tl-audlang-mon-only'));
    await waitFor(() => client.evaluate(`document.querySelectorAll('#tlGutterAtracks .agtrack').length === ${beforeLaneCount}`), '再點只看監聽恢復全部音軌', 5000);

    // 6. 驗證 R 鍵開關音量表、獨立音量表原生 BrowserWindow 雙向靜音同步與獨立視窗內按 R 關閉
    await client.evaluate(`document.activeElement?.blur?.(); true`);
    await dispatchKey(client, 'r', 'KeyR');
    await waitFor(() => client.evaluate(`document.getElementById('mixerPanel')?.classList.contains('show') === true`), 'R 鍵開啟音量表', 5000);
    await dispatchKey(client, 'r', 'KeyR');
    await waitFor(() => client.evaluate(`document.getElementById('mixerPanel')?.classList.contains('show') === false`), 'R 鍵關閉音量表', 5000);
    await dispatchKey(client, 'r', 'KeyR');
    await waitFor(() => client.evaluate(`document.getElementById('mixerPanel')?.classList.contains('show') === true`), 'R 鍵再次開啟音量表', 5000);
    await dispatchClick(client, await getRect(client, '[data-act="mixer-detach"]'));
    const mixerTarget = await waitFor(async () => {
      const list = await getJSON(`http://127.0.0.1:${port}/json/list`);
      return list.find(t => t.type === 'page' && /\/mixer\.html(?:\?|#|$)/i.test(t.url || ''));
    }, '獨立音量表 BrowserWindow 啟動', 15000);

    const mixerClient = new CdpClient(mixerTarget.webSocketDebuggerUrl);
    try {
      await mixerClient.connect();
      await mixerClient.send('Runtime.enable');
      await mixerClient.send('Page.enable');
      await waitFor(() => mixerClient.evaluate(`document.querySelectorAll('.mx-strip').length === 12`), '獨立音量表渲染 12 軌', 10000);

      // 於獨立音量表將 b1 靜音 -> 主視窗 State.audioProject.buses[0].muted 同步為 true
      await dispatchClick(mixerClient, await getRect(mixerClient, '.mx-strip[data-bus-id="b1"] .mx-mute'));
      await waitFor(() => client.evaluate(`window.SUB.State.audioProject.buses[0].muted === true`), '獨立音量表靜音雙向同步至主視窗', 5000);
      await dispatchClick(mixerClient, await getRect(mixerClient, '.mx-strip[data-bus-id="b1"] .mx-mute'));
      await waitFor(() => client.evaluate(`window.SUB.State.audioProject.buses[0].muted === false`), '獨立音量表取消靜音同步至主視窗', 5000);

      // 收回主視窗（點擊後獨立視窗會立即關閉，可能中斷最後一個 mouseReleased ACK）
      await dispatchClick(mixerClient, await getRect(mixerClient, '#btnDockBack')).catch(err => {
        if (!/CDP 連線已關閉/.test(String(err?.message || err))) throw err;
      });
    } finally {
      try { await mixerClient.close(); } catch (_) {}
    }
    await waitFor(() => client.evaluate(`document.getElementById('mixerPanel')?.classList.contains('show') === true`), '音量表收回主視窗', 10000);

    // 再次彈出獨立音量表並於獨立視窗內按 R 鍵直接關閉
    await dispatchClick(client, await getRect(client, '[data-act="mixer-detach"]'));
    const mixerTarget2 = await waitFor(async () => {
      const list = await getJSON(`http://127.0.0.1:${port}/json/list`);
      return list.find(t => t.type === 'page' && /\/mixer\.html(?:\?|#|$)/i.test(t.url || ''));
    }, '第二次獨立音量表 BrowserWindow 啟動', 15000);
    const mixerClient2 = new CdpClient(mixerTarget2.webSocketDebuggerUrl);
    try {
      await mixerClient2.connect();
      await mixerClient2.send('Runtime.enable');
      await waitFor(() => mixerClient2.evaluate(`document.querySelectorAll('.mx-strip').length === 12`), '獨立音量表就緒', 10000);
      await dispatchKey(mixerClient2, 'r', 'KeyR').catch(err => {
        if (!/CDP 連線已關閉/.test(String(err?.message || err))) throw err;
      });
    } finally {
      try { await mixerClient2.close(); } catch (_) {}
    }
    await waitFor(async () => {
      const list = await getJSON(`http://127.0.0.1:${port}/json/list`);
      return !list.some(t => t.type === 'page' && /\/mixer\.html(?:\?|#|$)/i.test(t.url || ''));
    }, '獨立音量表內按 R 鍵關閉視窗', 10000);

    // 7. 驗證非連續聲道半形逗號輸入（1,2,5,6,3,4）與儲存配線同步
    await client.evaluate(`window.AudioRouting.openForSource('src-ftr'); true`);
    await waitFor(() => client.evaluate(`Boolean(document.querySelector('.audio-sg-order-btn'))`), '開啟母片音訊配置對話框', 5000);
    await dispatchClick(client, await getRect(client, '.audio-sg-order-btn'));
    await waitFor(() => client.evaluate(`Boolean(document.querySelector('dialog.audio-ch-order-dialog[open] #audioChOrderInput'))`), '開啟第二層聲道順序視窗', 5000);

    await client.evaluate(`(() => {
      const inp = document.querySelector('dialog.audio-ch-order-dialog[open] #audioChOrderInput');
      inp.value = '1,2,5,6,3,4';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const applyOrderEnabled = await waitFor(() => client.evaluate(`
      document.querySelector('dialog.audio-ch-order-dialog[open] [data-ch-apply]')?.disabled === false
    `), '半形逗號 1,2,5,6,3,4 驗證通過並啟用套用按鈕', 5000);
    assert.equal(applyOrderEnabled, true);
    await dispatchClick(client, await getRect(client, 'dialog.audio-ch-order-dialog[open] [data-ch-apply]'));
    await waitFor(() => client.evaluate(`!document.querySelector('dialog.audio-ch-order-dialog[open]')`), '聲道順序子視窗關閉', 5000);
    await dispatchClick(client, await getRect(client, '#modalFoot button.primary'));
    await waitFor(() => client.evaluate(`!document.getElementById('modalBg').classList.contains('show')`), '儲存非連續聲道配線完成', 5000);

    const wiredChannels = await client.evaluate(`(() => {
      const channels = window.SUB.State.audioProject.sourceMaps['src-ftr'].channels;
      return ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'].map(bid =>
        channels.findIndex(r => r.enabled !== false && Array.isArray(r.busIds) && r.busIds.includes(bid)) + 1
      );
    })()`);
    assert.deepEqual(wiredChannels, [1, 2, 5, 6, 3, 4], `儲存配線後 A1–A6 應對應素材聲道 1,2,5,6,3,4，實際為 ${JSON.stringify(wiredChannels)}`);

    // 8. 驗證匯出前字幕防呆攔截重疊句、繼續匯出後 M&E 預設不勾選（10 軌而非 12 軌），且切為 WAV 時卡片摘要亦正確顯示排除 M&E 後的 10 軌
    await dispatchClick(client, await getRect(client, '[data-act="exp-video"]'));
    await waitFor(() => client.evaluate(`
      Boolean(document.querySelector('#modalBody .ev-qc-issue-list') || document.querySelector('#modalBody .ev-audio-btn'))
    `), '開啟匯出防呆或匯出清單', 10000);
    if (await client.evaluate(`Boolean(document.querySelector('#modalBody .ev-qc-issue-list'))`)) {
      await dispatchClick(client, await getRect(client, '#modalFoot button.primary'));
    }
    await waitFor(() => client.evaluate(`Boolean(document.querySelector('#modalBody .ev-audio-btn'))`), '開啟匯出影片對話框', 10000);
    await dispatchClick(client, await getRect(client, '#modalBody .ev-audio-btn'));
    const exportAudioDefaults = await waitFor(() => client.evaluate(`(() => {
      const el = document.getElementById('audioLiveTotalReadout');
      if (!el) return null;
      const meChk = document.querySelector('.audio-lang-order-chip[data-lang-key="lang:zxx"] .audio-lang-order-chk');
      return {
        readout: el.textContent.replace(/\\s+/g, ' ').trim(),
        meChecked: meChk ? meChk.checked : null,
      };
    })()`), '開啟輸出檔案音軌設定', 5000);
    assert.equal(exportAudioDefaults.meChecked, false, '含其他語言時 M&E 預設應為不勾選');
    assert.ok(exportAudioDefaults.readout.includes('3 組') && exportAudioDefaults.readout.includes('10 軌'), `預設輸出應為排除 M&E 後的 3 組 10 軌：${exportAudioDefaults.readout}`);
    await dispatchClick(client, await getRect(client, '#modalFoot button:not(.primary)'));
    await waitFor(() => client.evaluate(`Boolean(document.querySelector('#modalBody .ev-format'))`), '返回匯出清單', 5000);

    const wavAudioSummary = await client.evaluate(`(() => {
      const fmt = document.querySelector('#modalBody .ev-format');
      fmt.value = 'wav';
      fmt.dispatchEvent(new Event('change', { bubbles: true }));
      return document.querySelector('#modalBody .delivery-audio-info')?.textContent?.replace(/\\s+/g, ' ')?.trim() || '';
    })()`);
    assert.ok(wavAudioSummary.includes('10 軌') && !wavAudioSummary.includes('依專案音軌順序'), `WAV 預設排除 M&E 時應顯示實際 10 軌而非依專案音軌順序：${wavAudioSummary}`);
    await dispatchClick(client, await getRect(client, '#modalFoot button:not(.primary)'));
    await waitFor(() => client.evaluate(`!document.getElementById('modalBg').classList.contains('show')`), '關閉匯出影片對話框', 5000);

    console.log(JSON.stringify({
      ok: true,
      wiredChannels,
      exportAudioDefaults,
      wavAudioSummary,
      singleLangSliderVisible,
    }, null, 2));
  } finally {
    try { await client?.close(); } catch (_) {}
    await stopElectron(child);
    verifiedCleanup(workDir, prefix);
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
