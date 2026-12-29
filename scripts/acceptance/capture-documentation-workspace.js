/* ============================================================================
   產出文件用的目前版本實機截圖

   使用方式：
     npm run build
     node scripts/acceptance/capture-documentation-workspace.js --all
     node scripts/acceptance/capture-documentation-workspace.js [工作區 PNG]

   這支腳本用獨立 Electron profile 啟動目前的 dist 與 electron/queue.html，
   灌入不含私人素材的展示資料，再以 CDP 擷取真實畫面。
   外部驗收腳本以函式呼叫時維持標準 1600x960 基準種子，避免影響既有版面驗收。
   ============================================================================ */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const assert = require('node:assert/strict');
const { exactDeliveryFrameRate } = require('../../shared/delivery-frame-rate.cjs');
const { DELIVERY_FORMAT_PRESETS } = require('../../shared/delivery-formats.cjs');
const {
  isMainWindowTarget,
  ROOT,
  ELECTRON,
  delay,
  reservePort,
  getJSON,
  waitFor,
  CdpClient, trackElectron, stopElectron,
  verifiedCleanup,
} = require('./cdp-electron-harness.js');

function buildQueuePreviewHtml() {
  const at = (h, m, s) => new Date(2026, 11, 24, h, m, s).getTime();
  const jobs = [
    {
      id: 'r1',
      status: 'running',
      pct: 42.5,
      elapsedMs: 65000,
      etaS: 88,
      createdAt: at(14, 10, 0),
      payload: {
        outPath: 'C:\\Export\\訪談主畫面_ProRes422HQ.mov',
        format: 'prores',
        width: 1920,
        height: 1080,
        fps: 24,
        duration: 152.0,
        subtitleTracks: ['CH_國語_對白01', 'CH_國語_字卡01'],
        timecodeWatermark: null,
        audioSummary: '5.1-FM (A1-A6) + 2.0-FM (A7-A8)',
      },
    },
    {
      id: 'q1',
      status: 'queued',
      createdAt: at(14, 12, 15),
      payload: {
        outPath: 'C:\\Export\\廣播母帶_XDCAM50_2997p.mxf',
        format: 'xdcam-hd50',
        scan: 'progressive',
        width: 1920,
        height: 1080,
        fps: 29.97,
        videoKbps: 50000,
        duration: 152.0,
        subtitleTracks: ['CH_國語_對白01'],
        timecodeWatermark: null,
        audioSummary: '5.1-FM + 2.0-FM · 8 ch 離散單聲道 24-bit PCM',
      },
    },
    {
      id: 'q2',
      status: 'queued',
      createdAt: at(14, 13, 40),
      payload: {
        outPath: 'C:\\Export\\客戶審片_H264_TC.mp4',
        format: 'h264',
        width: 1920,
        height: 1080,
        fps: 24,
        videoKbps: 8000,
        duration: 152.0,
        subtitleTracks: ['CH_國語_對白01', 'EN_英語_對白01'],
        timecodeWatermark: { start: '01:00:00:00' },
        audioSummary: '2.0-FM · L ← A7、R ← A8',
      },
    },
    {
      id: 'q3',
      status: 'queued',
      createdAt: at(14, 14, 10),
      payload: {
        outPath: 'C:\\Export\\對白混音_48k24bit.wav',
        format: 'wav',
        duration: 152.0,
        fps: 24,
        audioSummary: '5.1-FM (A1-A6) · 48 kHz 24-bit WAV',
      },
    },
    {
      id: 'd1',
      status: 'done',
      createdAt: at(13, 30, 0),
      completedAt: at(13, 45, 12),
      elapsedMs: 912000,
      payload: {
        outPath: 'C:\\Export\\初版審片_H264.mp4',
        format: 'h264',
        width: 1920,
        height: 1080,
        fps: 24,
        videoKbps: 8000,
        duration: 152.0,
        subtitleTracks: ['CH_國語_對白01'],
        timecodeWatermark: null,
      },
    },
  ];
  const rateTable = Object.fromEntries(jobs.map(job => [String(job.payload.fps), exactDeliveryFrameRate(job.payload.fps)]));
  const presets = Object.values(DELIVERY_FORMAT_PRESETS).map(preset => ({
    format: preset.format,
    label: preset.label,
    extension: preset.extension,
    kind: preset.kind,
  }));
  const stub = `<script>
window.queueAPI = {
  exactFrameRate: value => (${JSON.stringify(rateTable)})[String(value)] ?? 24,
  getAll: () => Promise.resolve({
    jobs: ${JSON.stringify(jobs)},
    isPaused: false,
    concurrency: 1,
    mp3Bitrates: [320, 256, 192, 128],
    deliveryFormatPresets: ${JSON.stringify(presets)},
  }),
  setPause: () => Promise.resolve(),
  setConcurrency: () => Promise.resolve(),
  stopJob: () => Promise.resolve(),
  retryJob: () => Promise.resolve(),
  clearJob: () => Promise.resolve(),
  clearCompleted: () => Promise.resolve(),
  reorderJob: () => Promise.resolve(),
  updateDelivery: () => Promise.resolve({}),
  showMainWindow: () => Promise.resolve(),
  openPath: () => Promise.resolve(),
  showItemInFolder: () => Promise.resolve(),
  onUpdate: () => {},
};
</script>`;
  return fs.readFileSync(path.join(ROOT, 'electron', 'queue.html'), 'utf8')
    .replace('</head>', `${stub}\n</head>`);
}

function buildBaselineSeedExpression() {
  return `(async () => {
    const { State } = window.SUB;
    const rightPanel = document.getElementById('rightPanel');
    if (rightPanel) rightPanel.style.width = '700px';
    State.fps = 24;
    State.dropFrame = false;
    State.duration = 24;
    State.viewStart = 0;
    State.pxPerSec = 34;
    State.listTrack = 0;
    State.videoTracks = [
      { name: 'V1 主畫面', visible: true, locked: false, height: 62 },
      { name: 'V2 圖文疊層', visible: true, locked: true, height: 54 },
    ];
    State.clips = [
      { id: 'docs-main', name: '訪談主畫面_24fps.mov', type: 'video', offset: 0, in: 0, out: 24, dur: 24, duration: 24, vtrack: 0, primary: true },
      { id: 'docs-overlay', name: '片名圖卡.png', type: 'image', offset: 3, in: 0, out: 7, dur: 4, duration: 4, vtrack: 1, posX: 76, posY: 22, scale: 36 },
    ];
    State.tracks = [
      { name: '中文字幕', visible: true, locked: false, height: 54, posY: 88, valign: 'bottom', fontSize: 58 },
      { name: '英文字幕', visible: true, locked: true, height: 54, posY: 14, valign: 'top', fontSize: 40, color: '#93c5fd' },
    ];
    State.trackCount = 2;
    State.cues = [
      { id: 'docs-c1', start: 1, end: 4.5, text: '從匯入、逐格到交付，都在同一條時間軸完成。', track: 0 },
      { id: 'docs-c2', start: 5.2, end: 8.7, text: '左右鍵逐格，J K L 控制倒帶、暫停與正播。', track: 0 },
      { id: 'docs-c3', start: 9.3, end: 13.2, text: '鎖定軌道仍可點擊與拖曳播放點。', track: 0 },
      { id: 'docs-c4', start: 14, end: 18.8, text: '字幕樣式在 HTML、mpv 與燒錄輸出保持一致。', track: 0 },
      { id: 'docs-e1', start: 1, end: 4.5, text: 'Edit, frame-step and deliver on one timeline.', track: 1 },
      { id: 'docs-e2', start: 9.3, end: 13.2, text: 'Locked tracks still allow playhead seeking.', track: 1 },
    ];
    State.audioProject = {
      mode: 'auto',
      buses: [
        { id: 'ab1', name: 'A1 對白', visible: true, locked: false, muted: false, solo: false, volume: 1, height: 42 },
        { id: 'ab2', name: 'A2 音樂', visible: true, locked: true, muted: false, solo: false, volume: 0.8, height: 42 },
      ],
      sourceMaps: {},
      exportLayout: { streams: [] },
    };
    window.SUB.renderListTrackSel();
    window.SUB.renderAll();
    window.SUB.drawTimeline();
    window.SUB.selectCueSingle('docs-c3', false);
    window.SUB.Media.seek(10).catch(() => {});
    window.SUB.drawTimeline();
    window.SUB.renderVideoSub();
    const noVideo = document.getElementById('noVideo');
    if (noVideo) noVideo.style.display = 'none';
    const canvas = document.getElementById('previewCanvas');
    const wrap = document.getElementById('videoWrap');
    if (canvas && wrap) {
      wrap.style.background = 'linear-gradient(135deg, #101c31 0%, #26314b 58%, #10151f 100%)';
      canvas.style.opacity = '0';
      const video = document.getElementById('video');
      if (video) video.style.opacity = '0';
      const rect = wrap.getBoundingClientRect();
      canvas.width = Math.max(1, Math.round(rect.width));
      canvas.height = Math.max(1, Math.round(rect.height));
      canvas.style.display = 'block';
    }
    const trackSelect = document.getElementById('listTrackSel');
    return {
      disabled: trackSelect.disabled,
      options: [...trackSelect.options].map(option => ({ value: option.value, text: option.textContent })),
      value: trackSelect.value,
      selectedText: trackSelect.selectedOptions[0]?.textContent,
    };
  })()`;
}

function buildShowcaseSeedExpression() {
  return `(async () => {
    const { State, Wave } = window.SUB;
    const rightPanel = document.getElementById('rightPanel');
    if (rightPanel) rightPanel.style.width = '720px';
    const timeline = document.getElementById('timelinePanel');
    if (timeline) timeline.style.height = '410px';

    State.fps = 24;
    State.dropFrame = false;
    State.duration = 24;
    State.viewStart = 0;
    State.pxPerSec = 68;
    State.listTrack = 0;
    State.vtracksCollapsed = true;
    State.timelineTrackFilter = 'all';
    State.timelineAudioSplitH = null;
    State.videoTracks = [
      { name: 'V1 主畫面', visible: true, locked: false, height: 48 },
      { name: 'V2 圖文疊層', visible: true, locked: true, height: 44 },
    ];
    State.clips = [
      {
        id: 'docs-main',
        name: '訪談主畫面_24fps_51FM+20FM.mxf',
        type: 'video',
        offset: 0,
        in: 0,
        out: 24,
        dur: 24,
        duration: 24,
        vtrack: 0,
        primary: true,
        audioSourceId: 'docs-src-1',
      },
      {
        id: 'docs-overlay',
        name: '片名圖卡.png',
        type: 'image',
        offset: 3,
        in: 0,
        out: 7,
        dur: 4,
        duration: 4,
        vtrack: 1,
        posX: 76,
        posY: 22,
        scale: 36,
      },
    ];
    State.tracks = [
      { name: 'CH_國語_對白01', visible: true, locked: false, height: 50, posY: 84, valign: 'bottom', fontSize: 56 },
      { name: 'EN_英語_對白01', visible: true, locked: true, height: 48, posY: 16, valign: 'top', fontSize: 38, color: '#93c5fd' },
    ];
    State.trackCount = 2;
    State.subtitleGroupCollapsed = { 'subgrp:EN_英語': true };
    State.cues = [
      { id: 'docs-c1', start: 1, end: 4.5, text: '從匯入、逐格到交付，都在同一條時間軸完成。', track: 0 },
      { id: 'docs-c2', start: 5.2, end: 8.7, text: '左右鍵逐格，J K L 控制倒帶、暫停與正播。', track: 0 },
      { id: 'docs-c3', start: 9.3, end: 13.2, text: '鎖定軌道仍可點擊與拖曳播放點。', track: 0 },
      { id: 'docs-c4', start: 14, end: 18.8, text: '字幕樣式在 HTML、mpv 與燒錄輸出保持一致。', track: 0 },
      { id: 'docs-e1', start: 1, end: 4.5, text: 'Edit, frame-step and deliver on one timeline.', track: 1 },
      { id: 'docs-e2', start: 9.3, end: 13.2, text: 'Locked tracks still allow playhead seeking.', track: 1 },
    ];
    State.audioProject = {
      mode: 'manual',
      buses: Array.from({ length: 8 }, (_, idx) => ({
        id: 'ab' + (idx + 1),
        name: 'A' + (idx + 1),
        visible: true,
        locked: false,
        muted: false,
        solo: false,
        volume: 1,
        height: 36,
      })),
      groups: [
        { id: 'g1', name: '5.1FM-國語', role: '5.1FM', layout: '5.1', language: 'cmn', busIds: ['ab1', 'ab2', 'ab3', 'ab4', 'ab5', 'ab6'] },
        { id: 'g2', name: '2.0FM-國語', role: '2.0FM', layout: 'stereo', language: 'cmn', busIds: ['ab7', 'ab8'] },
      ],
      sourceMaps: {
        'docs-src-1': {
          groups: [
            {
              id: 'sg-1',
              name: '5.1FM-國語',
              role: '5.1FM',
              layout: '5.1',
              language: 'cmn',
              channels: [0, 1, 2, 3, 4, 5].map(s => ({ sourceStream: s, sourceChannel: 0 })),
            },
            {
              id: 'sg-2',
              name: '2.0FM-國語',
              role: '2.0FM',
              layout: 'stereo',
              language: 'cmn',
              channels: [6, 7].map(s => ({ sourceStream: s, sourceChannel: 0 })),
            },
          ],
          channels: Array.from({ length: 8 }, (_, streamIdx) => ({
            sourceStream: streamIdx,
            sourceChannel: 0,
            busIds: ['ab' + (streamIdx + 1)],
            gain: 1,
            enabled: true,
          })),
        },
      },
      exportLayout: {
        streams: [
          { id: 'out1', name: '5.1FM-國語', role: '5.1FM', layout: '5.1', language: 'cmn', busIds: ['ab1', 'ab2', 'ab3', 'ab4', 'ab5', 'ab6'] },
          { id: 'out2', name: '2.0FM-國語', role: '2.0FM', layout: 'stereo', language: 'cmn', busIds: ['ab7', 'ab8'] },
        ],
      },
    };

    const makePeaks = (seed, scale) => {
      const count = 24 * 100;
      const arr = new Float32Array(count * 2);
      for (let i = 0; i < count; i++) {
        const t = i / 100;
        const phrase = Math.sin(t * 0.85 + seed) * 0.5 + 0.5;
        const burst = Math.abs(Math.sin(t * 7.3 + seed * 1.7) * Math.cos(t * 3.1 + seed * 0.9));
        const env = (t > 0.6 && t < 23.4) ? (0.14 + 0.86 * phrase) : 0.04;
        const amp = Math.min(0.95, Math.max(0.02, env * burst * scale));
        arr[i * 2] = -amp;
        arr[i * 2 + 1] = amp;
      }
      return arr;
    };
    const chMap = new Map();
    const scales = [0.62, 0.60, 0.88, 0.24, 0.34, 0.34, 0.72, 0.70];
    for (let s = 0; s < 8; s++) {
      chMap.set(s + ':0', {
        sourceStream: s,
        sourceChannel: 0,
        label: 'Ch ' + (s + 1),
        peaks: makePeaks(s * 1.3 + 0.5, scales[s]),
        path: null,
        loading: null,
      });
    }
    Wave.sourceWaveforms.set('docs-src-1', {
      key: 'docs-src-1',
      runtimeSourceId: 'video',
      mix: { peaks: makePeaks(0.2, 0.82), path: null, loading: null },
      channels: chMap,
      channelsRegistered: true,
      vocals: { peaks: null, loading: null },
      selection: 'mix',
    });
    Wave.peaks = makePeaks(0.2, 0.82);

    window.SUB.renderListTrackSel();
    window.SUB.onDurationKnown(24);
    window.SUB.renderAll();
    window.SUB.drawTimeline();
    const expandFirst = document.querySelector('#tlGutterAtracks .agtrack-group .audio-expand-btn');
    if (expandFirst) expandFirst.click();
    window.SUB.selectCueSingle('docs-c3', false);
    window.SUB.Media.seek(10).catch(() => {});
    window.SUB.drawTimeline();
    window.SUB.renderVideoSub();

    const noVideo = document.getElementById('noVideo');
    if (noVideo) noVideo.style.display = 'none';
    const wrap = document.getElementById('videoWrap');
    const canvas = document.getElementById('previewCanvas');
    const video = document.getElementById('video');
    if (video) video.style.opacity = '0';
    if (wrap && canvas) {
      wrap.style.background = 'linear-gradient(135deg, #0d1626 0%, #1c2840 55%, #0e1420 100%)';
      canvas.style.opacity = '0';
      canvas.style.display = 'block';
    }

    const trackSelect = document.getElementById('listTrackSel');
    const routeBadges = [...document.querySelectorAll('#tlGutterAtracks .agtrack-channel .agch-route')].map(el => el.textContent.trim());
    return {
      disabled: trackSelect.disabled,
      options: [...trackSelect.options].map(option => ({ value: option.value, text: option.textContent })),
      value: trackSelect.value,
      selectedText: trackSelect.selectedOptions[0]?.textContent,
      version: document.getElementById('appVersion')?.textContent?.trim() || '',
      routeBadges,
    };
  })()`;
}

async function captureDocumentationWorkspace(
  outputPath,
  inspect,
  { beforeSeed, showcase = false, mixerPath = null, audioRoutingPath = null, queuePath = null } = {},
) {
  outputPath = path.resolve(outputPath);
  if (mixerPath) mixerPath = path.resolve(mixerPath);
  if (audioRoutingPath) audioRoutingPath = path.resolve(audioRoutingPath);
  if (queuePath) queuePath = path.resolve(queuePath);
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    throw new Error('找不到 dist/index.html，請先執行 npm run build');
  }
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'subtool-docs-cdp-'));
  const port = await reservePort();
  const child = trackElectron(spawn(ELECTRON, [
    '.',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--subtool-transport-acceptance',
    '--no-sandbox',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  }));

  const errors = [];
  child.stderr.on('data', chunk => errors.push(chunk.toString()));
  let client;
  try {
    const target = await waitFor(async () => {
      const targets = await getJSON(`http://127.0.0.1:${port}/json/list`);
      return targets.find(isMainWindowTarget);
    }, 'SUB Tool 主視窗啟動', 15000);
    client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    const viewport = showcase ? { width: 1920, height: 1080 } : { width: 1600, height: 960 };
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await waitFor(() => client.evaluate('Boolean(window.SUB?.State && document.querySelector("#sublist .empty, #sublist .sub-row"))'), 'renderer 初始化');
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    await beforeSeed?.(client, path.dirname(outputPath));

    const seeded = await client.evaluate(showcase ? buildShowcaseSeedExpression() : buildBaselineSeedExpression());
    if (showcase) {
      assert.deepEqual(seeded.options, [
        { value: '0', text: 'CH_國語_對白01' },
        { value: '1', text: 'EN_英語_對白01' },
      ], '展示資料的字幕軌道選單必須與目前軌道同步');
      assert.deepEqual(seeded.routeBadges, [
        '來源 Ch 1', '來源 Ch 2', '來源 Ch 3', '來源 Ch 4', '來源 Ch 5', '來源 Ch 6',
      ], '展開後的 5.1-FM 子聲道應依序顯示來源 Ch 1..6');
    } else {
      assert.deepEqual(seeded, {
        disabled: false,
        options: [{ value: '0', text: '中文字幕' }, { value: '1', text: '英文字幕' }],
        value: '0',
        selectedText: '中文字幕',
      }, '展示資料的字幕軌道選單必須與目前軌道同步');
    }

    await delay(350);
    if (showcase) {
      await client.evaluate(`(() => {
        const pvWait = document.querySelector('[data-preview-wait]');
        if (pvWait) { pvWait.textContent = ''; pvWait.hidden = true; }
        const pvPrep = document.querySelector('[data-preview-preparation]');
        if (pvPrep) { pvPrep.textContent = ''; pvPrep.hidden = true; }
        const pvSrc = document.querySelector('[data-preview-source]');
        if (pvSrc) pvSrc.textContent = '同資料夾預覽';
        const stProxy = document.getElementById('stProxy');
        if (stProxy) { stProxy.textContent = 'Proxy：已就緒'; stProxy.dataset.state = 'ready'; }
        const tcCur = document.getElementById('tcCur');
        if (tcCur) tcCur.textContent = window.SUB.secToEncore(10);
        const tcDur = document.getElementById('tcDur');
        if (tcDur) tcDur.textContent = window.SUB.secToEncore(24);
      })()`);
    }

    if (inspect) await inspect(client, path.dirname(outputPath));
    const screenshot = await client.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    fs.writeFileSync(outputPath, Buffer.from(screenshot.data, 'base64'));

    const captured = { workspace: outputPath, ...(seeded.version ? { version: seeded.version } : {}) };

    if (mixerPath) {
      fs.mkdirSync(path.dirname(mixerPath), { recursive: true });
      const mixerRect = await client.evaluate(`(async () => {
        const { Media } = window.SUB;
        const prevTracks = Array.isArray(Media.tracks) ? [...Media.tracks] : [];
        const demoPeaks = [0.34, 0.31, 0.62, 0.08, 0.14, 0.13, 0.42, 0.40];
        Media.tracks = demoPeaks.map((peak, idx) => ({
          audioSourceId: 'docs-src-1',
          sourceStream: idx,
          sourceChannel: 0,
          meterPeak: peak,
          muted: false,
        }));
        const btn = document.querySelector('[data-act="mixer"]');
        const panel = document.getElementById('mixerPanel');
        if (btn && panel && !panel.classList.contains('show')) btn.click();
        await new Promise(r => setTimeout(r, 180));
        window.dispatchEvent(new Event('resize'));
        await new Promise(r => setTimeout(r, 180));
        if (!panel || !panel.classList.contains('show')) {
          Media.tracks = prevTracks;
          return null;
        }
        const r = panel.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })()`);
      assert.ok(mixerRect && mixerRect.width > 300 && mixerRect.height > 200, '音量表面板未開啟');
      const pad = 12;
      const x = Math.max(0, Math.floor(mixerRect.x - pad));
      const y = Math.max(0, Math.floor(mixerRect.y - pad));
      const mixerShot = await client.send('Page.captureScreenshot', {
        format: 'png',
        clip: {
          x,
          y,
          width: Math.min(viewport.width - x, Math.ceil(mixerRect.width + pad * 2)),
          height: Math.min(viewport.height - y, Math.ceil(mixerRect.height + pad * 2)),
          scale: 1,
        },
      });
      fs.writeFileSync(mixerPath, Buffer.from(mixerShot.data, 'base64'));
      captured.mixer = mixerPath;
      await client.evaluate(`(async () => {
        window.SUB.Media.tracks = [];
        const btn = document.querySelector('[data-act="mixer"]');
        const panel = document.getElementById('mixerPanel');
        if (btn && panel && panel.classList.contains('show')) btn.click();
        await new Promise(r => setTimeout(r, 120));
      })()`);
    }

    if (audioRoutingPath) {
      fs.mkdirSync(path.dirname(audioRoutingPath), { recursive: true });
      const modalRect = await client.evaluate(`(async () => {
        const btn = document.querySelector('#tlGutterAtracks .agtrack-group .audio-config-btn, #tlGutterAtracks .agtrack-channel .agch-route');
        if (!btn) return null;
        btn.click();
        await new Promise(r => setTimeout(r, 250));
        const box = document.querySelector('#modalBg .modal');
        if (!box) return null;
        const r = box.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })()`);
      assert.ok(modalRect && modalRect.width > 300 && modalRect.height > 200, '素材音訊配線對話框未開啟');
      await delay(250);
      const pad = 12;
      const x = Math.max(0, Math.floor(modalRect.x - pad));
      const y = Math.max(0, Math.floor(modalRect.y - pad));
      const clip = {
        x,
        y,
        width: Math.min(viewport.width - x, Math.ceil(modalRect.width + pad * 2)),
        height: Math.min(viewport.height - y, Math.ceil(modalRect.height + pad * 2)),
        scale: 1,
      };
      const audioShot = await client.send('Page.captureScreenshot', {
        format: 'png',
        clip,
      });
      fs.writeFileSync(audioRoutingPath, Buffer.from(audioShot.data, 'base64'));
      captured.audioRouting = audioRoutingPath;
    }

    if (queuePath) {
      fs.mkdirSync(path.dirname(queuePath), { recursive: true });
      const queueHtmlFile = path.join(profileDir, 'queue-docs-preview.html');
      const queueScriptFile = path.join(profileDir, 'capture-queue.cjs');
      fs.writeFileSync(queueHtmlFile, buildQueuePreviewHtml(), 'utf8');
      fs.writeFileSync(queueScriptFile, `
const fs = require('fs');
const { app, BrowserWindow } = require('electron');
app.commandLine.appendSwitch('no-sandbox');
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1060,
    height: 768,
    useContentSize: true,
    show: false,
    backgroundColor: '#0d1017',
    webPreferences: { contextIsolation: false, nodeIntegration: false },
  });
  await win.loadFile(${JSON.stringify(queueHtmlFile)});
  await win.webContents.executeJavaScript(\`new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (document.querySelectorAll('.job').length >= 4) return resolve(true);
      if (Date.now() - start > 8000) return reject(new Error('queue did not render'));
      setTimeout(tick, 80);
    };
    tick();
  })\`);
  await new Promise(r => setTimeout(r, 250));
  const img = await win.webContents.capturePage();
  fs.writeFileSync(${JSON.stringify(queuePath)}, img.toPNG());
  app.quit();
}).catch(err => {
  console.error(err);
  process.exit(1);
});
`, 'utf8');
      const queueChild = trackElectron(spawn(ELECTRON, [
        queueScriptFile,
        `--user-data-dir=${path.join(profileDir, 'queue-profile')}`,
        '--subtool-transport-acceptance',
      ], {
        cwd: ROOT,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }));
      await new Promise((resolve, reject) => {
        let stderr = '';
        queueChild.stderr.on('data', chunk => { stderr += chunk.toString(); });
        queueChild.on('exit', code => {
          if (code === 0) resolve();
          else reject(new Error(`匯出序列截圖失敗 (exit ${code}): ${stderr}`));
        });
      });
      captured.queue = queuePath;
    }

    console.log(JSON.stringify(captured, null, 2));
  } finally {
    client?.close();
    await stopElectron(child);
    verifiedCleanup(profileDir, 'subtool-docs-cdp-');
  }
}

module.exports = { captureDocumentationWorkspace };
if (require.main === module) {
  const args = process.argv.slice(2);
  const captureAll = args.includes('--all');
  const posArg = args.find(arg => !arg.startsWith('--'));
  const docsImages = path.join(ROOT, 'docs', 'images');
  const outWorkspace = posArg || path.join(docsImages, 'workspace-overview.png');
  const opts = {
    showcase: true,
    ...(captureAll ? {
      mixerPath: path.join(docsImages, 'mixer-panel.png'),
      audioRoutingPath: path.join(docsImages, 'audio-routing.png'),
      queuePath: path.join(docsImages, 'readme-export-queue.png'),
    } : {}),
  };
  captureDocumentationWorkspace(outWorkspace, null, opts)
    .catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
}
