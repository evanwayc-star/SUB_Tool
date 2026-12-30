// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');

describe('Open UI 互動優化與全專案審查回歸契約', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <div id="toast" class="toast"></div>
      <div id="ctxmenu" class="ctxmenu"></div>
      <div id="modalBg" class="modal-bg"><div class="modal"><div class="mhead"><div id="modalTitle"></div></div><div id="modalBody" class="mbody"></div><div id="modalFoot" class="mfoot"></div></div></div>
      <span id="stMsg"></span><span id="stDot"></span>
    `;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('項 5：showToast 維持純文字相容性、支援按鈕與 hover 暫停，且被純文字通知覆蓋時不會永久卡死自動關閉', async () => {
    const { showToast } = await import('../src/ui.js');
    const { on, off } = await import('../src/events.js');
    const toast = document.getElementById('toast');
    let mpvSyncCount = 0;
    const onMpvSync = () => { mpvSyncCount++; };
    on('mpv:sync', onMpvSync);

    try {
      // 1. 純文字呼叫：textContent 嚴格等於訊息（向後相容既有測試），無 .has-action
      showToast('已複製時間碼', 'ok');
      expect(toast.textContent).toBe('已複製時間碼');
      expect(toast.dataset.tone).toBe('ok');
      expect(toast.classList.contains('show')).toBe(true);
      expect(toast.classList.contains('has-action')).toBe(false);
      expect(toast.getAttribute('role')).toBe('status');
      expect(mpvSyncCount).toBeGreaterThan(0);

      // 2. 重複相同訊息：維持顯示並加上 bump 類別
      showToast('已複製時間碼', 'ok');
      expect(toast.classList.contains('toast-bump')).toBe(true);

      // 3. 帶動作按鈕的通知（例如匯出完成 → 在檔案總管中顯示）
      const onReveal = vi.fn();
      showToast('影片已匯出', {
        tone: 'ok',
        duration: 5000,
        action: { label: '在檔案總管中顯示', onClick: onReveal },
      });
      expect(toast.classList.contains('has-action')).toBe(true);
      expect(toast.querySelector('.toast-msg')?.textContent).toBe('影片已匯出');
      const btn = toast.querySelector('.toast-action');
      expect(btn?.textContent).toBe('在檔案總管中顯示');

      // 4. 滑鼠移入或焦點進入暫停自動關閉
      toast.dispatchEvent(new MouseEvent('mouseenter'));
      vi.advanceTimersByTime(10000);
      expect(toast.classList.contains('show')).toBe(true);

      // 5. 在尚未 mouseleave / focusout 前被後續純文字通知覆蓋：必須重設 hover 鎖定並正常自動消失
      showToast('自動備份完成', 'info');
      expect(toast.classList.contains('has-action')).toBe(false);
      expect(toast.textContent).toBe('自動備份完成');
      vi.advanceTimersByTime(3600);
      expect(toast.classList.contains('show')).toBe(false);

      // 6. 再次觸發帶按鈕通知，點擊按鈕觸發回呼並立即關閉通知
      showToast('影片已匯出', {
        tone: 'ok',
        duration: 5000,
        action: { label: '在檔案總管中顯示', onClick: onReveal },
      });
      toast.querySelector('.toast-action').click();
      expect(onReveal).toHaveBeenCalledTimes(1);
      expect(toast.classList.contains('show')).toBe(false);

      // 7. error 語意切換為 alert / assertive
      showToast('匯出失敗', 'error');
      expect(toast.getAttribute('role')).toBe('alert');
      expect(toast.getAttribute('aria-live')).toBe('assertive');
    } finally {
      off?.('mpv:sync', onMpvSync);
    }
  });

  it('項 3：右鍵選單依據點擊位置設定 transform-origin，開啟時重設 scrollTop=0，且 _syncMpvPanel 同時遮罩 #ctxmenu 與 #toast', () => {
    const menusSrc = fs.readFileSync(path.join(repoRoot, 'src', 'menus.js'), 'utf8');
    const vrSrc = fs.readFileSync(path.join(repoRoot, 'src', 'video-renderer.js'), 'utf8');
    const css = fs.readFileSync(path.join(repoRoot, 'src', 'styles.css'), 'utf8');
    expect(menusSrc).toContain('ctx.style.transformOrigin');
    expect(menusSrc).toContain('ctxSub.style.transformOrigin');
    expect(menusSrc).toContain("if(!ctx.classList.contains('show')) return;");
    expect(menusSrc).toContain('ctx.scrollTop=0;');
    expect(vrSrc).toContain("element.id==='ctxmenu'||element.id==='ctxsubmenu'");
    expect(vrSrc).toContain("if($('toast')?.classList.contains('show')) add($('toast'))");
    expect(css).toContain('overflow-anchor:none');
    expect(css).toContain('max-height:min(94dvh,calc(100dvh - 12px))');
  });

  it('項 1、2、4、5：靜態結構與無障礙 reduced-motion 規範完整就位', () => {
    const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(repoRoot, 'src', 'styles.css'), 'utf8');
    const preload = fs.readFileSync(path.join(repoRoot, 'electron', 'preload.js'), 'utf8');
    const queuePreload = fs.readFileSync(path.join(repoRoot, 'electron', 'queue-preload.js'), 'utf8');
    const queueHtml = fs.readFileSync(path.join(repoRoot, 'electron', 'queue.html'), 'utf8');

    expect(indexHtml).toContain('id="tlDragHud"');
    expect(css).toContain('.tl-drag-hud');
    expect(css).toContain('.tl-drag-hud-snap');
    expect(css).toContain('.tl-tab-slider');
    expect(css).toContain('.tl-seq-tabs.has-slider');
    expect(css).toContain('.tl-lang-tabs.has-slider');
    expect(css).toContain('.audio-lang-order-chip.is-just-moved');
    expect(css).toContain('.audio-output-table tr.is-drag-over.is-drop-after');
    expect(css).toMatch(/@media\(prefers-reduced-motion:reduce\)\{[\s\S]*?\.tl-seq-tab[\s\S]*?\.tl-lang-tab[\s\S]*?\.toast-action/);
    expect(preload).toContain('showItemInFolder:');
    expect(queuePreload).toContain("throw new TypeError('path must be a non-empty string')");
    expect(queueHtml).toContain('queueBarSheen');
    expect(queueHtml).toContain('prefers-reduced-motion: no-preference');
    expect(queueHtml).toContain('button:focus-visible');
  });

  it('非連續聲道順序輸入：支援半形逗號、全形逗號、空白與含空白連字號範圍（如 1,2,5,6,3,4 與 7, 8, 10, 9, 11-12）', () => {
    const { parseChannelSequenceInput } = require('../shared/audio-groups.cjs');
    const comma51 = parseChannelSequenceInput('1,2,5,6,3,4', { expectedCount: 6, maxChannel: 8 });
    expect(comma51).toMatchObject({ ok: true, channels: [1, 2, 5, 6, 3, 4], indices: [0, 1, 4, 5, 2, 3] });

    const spacedComma = parseChannelSequenceInput('7, 8, 10, 9, 11 - 12', { expectedCount: 6, maxChannel: 16 });
    expect(spacedComma).toMatchObject({ ok: true, channels: [7, 8, 10, 9, 11, 12], indices: [6, 7, 9, 8, 10, 11] });
  });

  it('多語字幕自動分組與匯出防護：UI 設定不同發音語言絕不跨語言誤合併，純角色自訂分組不誤判為多語言，且非法前綴自動淨化', async () => {
    const { isMultiLanguageSubtitleTracks, buildSubtitleGroups } = await import('../src/subtitle-groups.js');
    const { prepareSubtitleFileExport } = await import('../src/subtitle-file-export.js');

    // 1. 無任何語言設定但有兩個角色分組：不是多語言，仍允許單檔合併
    const roleOnlyTracks = [
      { name: '對白軌', group: '對白組' },
      { name: '字卡軌', group: '字卡組' },
    ];
    expect(isMultiLanguageSubtitleTracks(roleOnlyTracks)).toBe(false);

    // 2. 同樣以 CH- 開頭但透過 UI 分別指定國語與英語發音：自動拆為不同語言分組且匯出絕不合併成單檔
    const bilingualTracks = [
      { name: 'CH-對白 1', language: 'cmn', audioLanguage: 'cmn' },
      { name: 'CH-對白 2', language: 'cmn', audioLanguage: 'eng' },
    ];
    expect(isMultiLanguageSubtitleTracks(bilingualTracks)).toBe(true);
    const built = buildSubtitleGroups(bilingualTracks);
    expect(built.groups).toHaveLength(2);

    const exported = prepareSubtitleFileExport({
      mediaName: '_EP01:Master?.mov',
      fps: 24,
      dropFrame: false,
      canvasW: 1920,
      canvasH: 1080,
      tracks: bilingualTracks,
      cues: [
        { id: 'c1', track: 0, start: 1, end: 2, text: '你好', timed: true },
        { id: 'c2', track: 1, start: 1, end: 2, text: 'Hello', timed: true },
      ],
      notes: [],
    }, {
      formats: ['srt'],
      groupMergeFormats: ['srt'],
    });
    expect(exported.files).toHaveLength(2);
    expect(exported.files.map(f => f.name)).toEqual([
      'ST_EP01_Master_SUB_CH_國語_[繁中-國語].srt',
      'ST_EP01_Master_SUB_CH_英語_[繁中-英語].srt',
    ]);
  });

  it('時間碼浮水印燒錄驗證：拒絕整數 30/60 FPS 套用 Drop-Frame，並攔截非整十分鐘第 00 秒跳過的 ;00/;01 格號', () => {
    const { _normaliseExportTimecodeWatermark } = require('../electron/export-plan.js');
    expect(() => _normaliseExportTimecodeWatermark({ start: '00:00:00;00' }, 30)).toThrow(/29\.97 或 59\.94/);
    expect(() => _normaliseExportTimecodeWatermark({ start: '00:00:00;00' }, 60)).toThrow(/29\.97 或 59\.94/);
    expect(() => _normaliseExportTimecodeWatermark({ start: '00:01:00;00' }, 29.97)).toThrow(/Drop-frame/);
    expect(() => _normaliseExportTimecodeWatermark({ start: '00:01:00;01' }, 29.97)).toThrow(/Drop-frame/);
    expect(_normaliseExportTimecodeWatermark({ start: '00:01:00;02' }, 29.97)).toEqual({ start: '00:01:00.02', rate: '30' });
    expect(_normaliseExportTimecodeWatermark({ start: '00:10:00;00' }, 29.97)).toEqual({ start: '00:10:00.00', rate: '30' });
  });

  it('匯出佇列終態 DONE 立即授予完成檔定位權限（無須重啟軟體即可點擊「在檔案總管中顯示」）', () => {
    const { createExportQueue, JOB_STATUS } = require('../electron/export-queue.js');
    const QueueStore = require('../electron/queue-store.js');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-done-reveal-'));
    const revealed = [];
    try {
      const outPath = path.join(tmpDir, 'out.mp4');
      const queue = createExportQueue({
        dir: () => tmpDir,
        store: QueueStore,
        history: QueueStore.QueueHistory,
        runJob: async () => {},
        onChanged: () => {},
        grantPersistedCapabilities: () => {},
        grantCompletedOutputReveal: p => revealed.push(p),
        log: () => {},
      });
      queue.setPaused(true);
      const job = {
        id: 'job-reveal-1',
        status: JOB_STATUS.QUEUED,
        createdAt: Date.now(),
        payload: {
          outPath,
          format: 'h264',
          width: 1920,
          height: 1080,
          fps: 24,
          duration: 5,
          clips: [{ path: path.join(tmpDir, 'src.mp4'), in: 0, out: 5, offset: 0 }],
        },
      };
      QueueStore.persistJob(tmpDir, job);
      queue.restoreJobs();
      // 模擬轉檔完成進入 DONE
      queue.jobs()[0].status = JOB_STATUS.RUNNING;
      expect(queue.reportProgress('job-reveal-1', { done: true })).toBe(true);
      expect(revealed).toContain(outPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
