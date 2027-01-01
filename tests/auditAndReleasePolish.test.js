import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const { mergeRendererConfig, sanitizeSubtitleDictionary, BOOLEAN_KEYS } = require('../electron/ipc-guards.js');
const { createProcessMonitor } = require('../electron/process-monitor.js');
const { createQueueDesktopFeedback } = require('../electron/power-save-guard.js');
const { verifyAsarModuleClosure } = require('../scripts/release/verify-macos-bundle.js');

describe('主行程 IPC 設定白名單、打包閉包與背景穩定性保護', () => {
  it('mergeRendererConfig 保留 clipRippleMove、waveGain 與白名單淨化後的 subtitleDictionary', () => {
    expect(BOOLEAN_KEYS).toContain('clipRippleMove');
    const cleanDict = sanitizeSubtitleDictionary({
      entries: ['  詞彙A  ', '詞彙\0B', '詞彙A', '', 123, 'x'.repeat(200)],
      includeUnsupported: true,
    });
    expect(cleanDict).toEqual({
      entries: ['詞彙A', '詞彙B'],
      includeUnsupported: true,
    });

    const merged = mergeRendererConfig(
      { autoSelect: true, waveGain: 1 },
      {
        clipRippleMove: true,
        waveGain: 16,
        subtitleDictionary: { entries: [' SUB Tool ', 'SUB Tool', 'OpenCV'], includeUnsupported: false },
        injectedKey: 'blocked',
      },
    );
    expect(merged.clipRippleMove).toBe(true);
    expect(merged.waveGain).toBe(16);
    expect(merged.subtitleDictionary).toEqual({
      entries: ['SUB Tool', 'OpenCV'],
      includeUnsupported: false,
    });
    expect(merged.injectedKey).toBeUndefined();

    const autoGain = mergeRendererConfig(merged, { waveGain: 'auto' });
    expect(autoGain.waveGain).toBe('auto');
    const invalidGain = mergeRendererConfig(autoGain, { waveGain: 99 });
    expect(invalidGain.waveGain).toBe('auto');
  });

  it('local-vision-gpu CPU Worker 備援路徑顯式傳入 unpacked ortNodePath 與 wasmDirUrl，避免安裝版 cwd 找不到模組', () => {
    const src = readFileSync(resolve(process.cwd(), 'electron/local-vision-gpu.js'), 'utf8');
    expect(src).toContain("require.resolve('onnxruntime-web', { paths: [__dirname] })");
    expect(src).toContain('require(workerData.ortNodePath');
    expect(src).toContain('ort.env.wasm.wasmPaths = workerData.wasmDirUrl');
  });

  it('process-monitor snapshot 具備單飛（Single-Flight）鎖，並發請求共用同一次取樣不覆寫 delta', async () => {
    let calls = 0;
    let releaseGate;
    const gate = new Promise(res => { releaseGate = res; });
    const monitor = createProcessMonitor({
      platform: 'linux',
      getAppMetrics: () => [{ pid: 101, type: 'Browser', cpu: { percentCPUUsage: 2.5 }, memory: { workingSetSize: 4096 } }],
      getFFmpegProcesses: () => [{ pid: 202, jobId: 'ingest', label: 'proxy' }],
      readExternalStats: async () => {
        calls += 1;
        await gate;
        return new Map([[202, { cpuPercent: 18, memoryBytes: 1024 * 1024 }]]);
      },
    });
    const p1 = monitor.snapshot();
    const p2 = monitor.snapshot();
    expect(p1).toBe(p2);
    releaseGate();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1).toBe(r2);
    expect(r1.processes.some(p => p.pid === 202)).toBe(true);
  });

  it('queueDesktopFeedback.reapplyTaskbar 可向後開啟的佇列視窗補送目前工作列進度', () => {
    const calls = [];
    const feedback = createQueueDesktopFeedback({
      setProgressBar: (progress, opts) => calls.push({ progress, mode: opts?.mode || 'none' }),
    });
    feedback.sync({
      jobs: [{ id: 'j1', status: 'running', pct: 50 }],
      isPaused: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].progress).toBeCloseTo(0.5, 2);
    expect(calls[0].mode).toBe('normal');

    feedback.reapplyTaskbar();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  it('verifyAsarModuleClosure 能偵測 app.asar 內遺漏的相對 require 模組與 HTML 視窗模板', () => {
    const files = {
      'electron/main.js': Buffer.from("const a = require('./power-save-guard'); const b = require('../shared/audio-groups.cjs');", 'utf8'),
      'electron/preload.js': Buffer.from("module.exports = {};", 'utf8'),
      'electron/compare-preload.js': Buffer.from("module.exports = {};", 'utf8'),
      'electron/mixer-preload.js': Buffer.from("module.exports = {};", 'utf8'),
      'electron/queue-preload.js': Buffer.from("module.exports = {};", 'utf8'),
      'electron/power-save-guard.js': Buffer.from("module.exports = {};", 'utf8'),
      'shared/audio-groups.cjs': Buffer.from("module.exports = {};", 'utf8'),
      'electron/compare.html': Buffer.from('<html></html>', 'utf8'),
      'electron/mixer.html': Buffer.from('<html></html>', 'utf8'),
      'electron/queue.html': Buffer.from('<html></html>', 'utf8'),
      'electron/queue-confirmation.html': Buffer.from('<html></html>', 'utf8'),
      'electron/gpu-vision-host.html': Buffer.from('<html></html>', 'utf8'),
    };
    const mockAsar = {
      listPackage: () => Object.keys(files),
      extractFile: (_p, entry) => files[entry],
    };
    expect(verifyAsarModuleClosure(mockAsar, 'fake.asar')).toEqual([]);

    delete files['electron/power-save-guard.js'];
    const issues = verifyAsarModuleClosure(mockAsar, 'fake.asar');
    expect(issues.some(msg => msg.includes('./power-save-guard'))).toBe(true);
  });
});

describe('預覽參考線磁吸、字幕跳句滾輪與多選樣式互動修復', () => {
  it('snapSubtitlePreviewPosition 在畫面參考線開啟時磁吸中心十字、安全框與字幕基準線，關閉或按 Alt 時完全旁路', async () => {
    const { snapSubtitlePreviewPosition, safeFrameYToScreenY } = await import('../src/preview-guides.js');
    const guides = {
      centerCross: true,
      titleSafe80: true,
      actionSafe90: true,
      subtitleBaseline: true,
      subtitleBaselineY: 80,
      subtitleBaselineCoord: 'safeFrame',
    };
    // 關閉參考線時不改變任何數值
    expect(snapSubtitlePreviewPosition(49.4, 89.5, guides, { enabled: false })).toEqual({
      posX: 49.4,
      posY: 89.5,
      snappedX: false,
      snappedY: false,
    });
    // 開啟參考線時磁吸 X=50% 中心線與 Y=90%（安全框 80% 基準線）
    const snapped = snapSubtitlePreviewPosition(49.4, 89.3, guides, { enabled: true });
    expect(snapped).toEqual({
      posX: 50,
      posY: safeFrameYToScreenY(80),
      snappedX: true,
      snappedY: true,
    });
    // 按住 Alt / Ctrl 旁路時不磁吸
    expect(snapSubtitlePreviewPosition(49.4, 89.3, guides, { enabled: true, bypass: true })).toEqual({
      posX: 49.4,
      posY: 89.3,
      snappedX: false,
      snappedY: false,
    });
  });

  it('佇列視窗批次重試在重用既有卡片 DOM 時仍即時刷新 .job-retry-feedback 提示', () => {
    const queueHtml = readFileSync(resolve(process.cwd(), 'electron/queue.html'), 'utf8');
    expect(queueHtml).toContain('_cardRetryRefreshers.set(el, refreshRetry)');
    expect(queueHtml).toContain('_cardRetryRefreshers.get(card)?.()');
    expect(queueHtml).toContain("job.status !== 'missing-source' && job.outputAuthority && jobNeedsOutputConfirmation(job)");
  });

  it('font-combobox 在多選字幕字型混用（is-mixed）時重選第一句字型仍會派發 change 事件統一全選取句', async () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <select id="tsFont" class="is-mixed"><option value="更紗黑體" selected>更紗黑體</option><option value="思源宋體">思源宋體</option></select>
      <div class="combobox is-mixed" id="tsFontCombobox">
        <div class="input-group">
          <input type="text" id="tsFontInput" role="combobox" aria-expanded="false" aria-controls="tsFontListbox">
          <button type="button" id="tsFontToggle"></button>
        </div>
        <div id="tsFontListbox" hidden></div>
        <div id="tsFontStatus"></div>
      </div>
    </body></html>`);
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevEvent = globalThis.Event;
    globalThis.document = dom.window.document;
    globalThis.window = dom.window;
    globalThis.Event = dom.window.Event;
    try {
      const { initFontCombobox } = await import('../src/font-combobox.js');
      initFontCombobox();
      const select = document.getElementById('tsFont');
      const toggle = document.getElementById('tsFontToggle');
      let changeCount = 0;
      select.addEventListener('change', () => { changeCount += 1; });

      toggle.click();
      const firstOpt = [...document.querySelectorAll('#tsFontListbox .listbox-option')]
        .find(el => el.dataset.value === '更紗黑體');
      expect(firstOpt).toBeTruthy();
      firstOpt.click();
      expect(changeCount).toBe(1);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.Event = prevEvent;
      dom.window.close();
    }
  });
});
