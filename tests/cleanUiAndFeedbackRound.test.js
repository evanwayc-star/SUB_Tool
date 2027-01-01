// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const bodyHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/i)[1];

describe('全專案簡潔介面、8 項體驗升級與精準按鍵操作回饋', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = bodyHtml;
    if (typeof HTMLMediaElement !== 'undefined') {
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    }
  });

  it('AI 辨識候選校對支援批次全選／僅無警示／全取消、Alt 快捷鍵與併入目前字幕軌', async () => {
    const { State } = await import('../src/state.js');
    const { stageRecognitionReview, openRecognitionReview } = await import('../src/recognition-review.js');
    State.tracks = [{ name: '主對白', visible: true, locked: false, style: {} }];
    State.listTrack = 0;
    State.cues = [];

    const applySpy = vi.fn(() => 2);
    stageRecognitionReview('speech', {
      fps: 24,
      dropFrame: false,
      groups: [{
        clip: { id: 'c1', in: 0, out: 10, offset: 0, dur: 10 },
        segments: [
          { start: 1, end: 2.5, text: '第一句', words: [{ word: '第一句', start: 1, end: 2.5 }] },
          { start: 3, end: 4.5, text: '第二句', timingEvidence: 'interpolated' },
        ],
      }],
      apply: applySpy,
    });

    expect(openRecognitionReview('speech')).toBe(true);
    expect(document.getElementById('recognitionReviewKeepCount').textContent).toBe('已選 2 / 2');

    document.getElementById('recognitionReviewSelectClean').click();
    expect(document.getElementById('recognitionReviewKeepCount').textContent).toBe('已選 1 / 2');

    document.getElementById('recognitionReviewSelectNone').click();
    expect(document.getElementById('recognitionReviewKeepCount').textContent).toBe('已選 0 / 2');

    document.getElementById('recognitionReviewSelectAll').click();
    expect(document.getElementById('recognitionReviewKeepCount').textContent).toBe('已選 2 / 2');

    // Alt+↓ 切換至下一則，Alt+K 切換保留狀態
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
    expect(document.getElementById('recognitionReviewIndex').textContent).toContain('第 2 行');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', altKey: true, bubbles: true }));
    expect(document.getElementById('recognitionReviewKeepCount').textContent).toBe('已選 1 / 2');

    const targetSel = document.getElementById('recognitionReviewTargetTrack');
    targetSel.value = 'active';
    targetSel.dispatchEvent(new Event('change'));
    expect(document.querySelector('#modalFoot button.primary').textContent).toBe('併入目前字幕軌');
    document.querySelector('#modalFoot button.primary').click();
    expect(applySpy).toHaveBeenCalledWith(expect.any(Array), { targetTrackIndex: 0 });
  });

  it('備註面板支援隱藏已完成、關鍵字過濾、完成度徽章與一鍵轉為目前軌道字幕', async () => {
    const { State } = await import('../src/state.js');
    const { renderNotes, setHideDoneNotes, setNoteSearchQuery, convertNotesToCues } = await import('../src/notes.js');
    State.fps = 24;
    State.dropFrame = false;
    State.tracks = [{ name: '字卡軌', visible: true, locked: false, style: {} }];
    State.listTrack = 0;
    State.cues = [];
    State.notes = [
      { id: 'n1', time: 2, text: '片頭字卡', done: true, category: 'card' },
      { id: 'n2', time: 6, text: '角色名牌', done: false, category: 'card' },
    ];

    renderNotes();
    expect(document.getElementById('notesDoneBadge').textContent).toBe('完成 1/2');
    expect(document.querySelectorAll('#notesList .note-item')).toHaveLength(2);

    setHideDoneNotes(true);
    expect(document.querySelectorAll('#notesList .note-item')).toHaveLength(1);
    expect(document.querySelector('#notesList .note-item').dataset.id).toBe('n2');

    setHideDoneNotes(false);
    setNoteSearchQuery('片頭');
    expect(document.querySelectorAll('#notesList .note-item')).toHaveLength(1);
    expect(document.querySelector('#notesList .note-item').dataset.id).toBe('n1');
    setNoteSearchQuery('');

    const created = convertNotesToCues([State.notes[1]]);
    expect(created).toBe(1);
    expect(State.cues).toHaveLength(1);
    expect(State.cues[0]).toMatchObject({ track: 0, text: '角色名牌', start: 6 });
    expect(State.cues[0].end).toBeGreaterThan(6);
  });

  it('搜尋／取代支援「選取範圍」鎖定與 .* 正規表達式，且預設隱藏多餘說明列', async () => {
    const { State, setSelection } = await import('../src/state.js');
    const { searchUpdate, searchReplace, setSearchOptions } = await import('../src/subtitle-search.js');
    const { updateSearchCount } = await import('../src/subtitles.js');

    State.tracks = [{ name: '主對白', visible: true, locked: false, style: {} }];
    State.listTrack = 0;
    State.cues = [
      { id: 'c1', track: 0, start: 0, end: 1, text: '主角：阿明 01' },
      { id: 'c2', track: 0, start: 2, end: 3, text: '主角：阿明 02' },
      { id: 'c3', track: 0, start: 4, end: 5, text: '旁白：阿明 03' },
    ];
    setSearchOptions({ allTracks: false, caseSensitive: false, regex: false, selectionOnly: false });
    searchUpdate('阿明');
    updateSearchCount();
    // 一般命中狀態不顯示冗餘「多詞以 || 分隔」段落
    expect(document.getElementById('searchFeedback').hidden).toBe(true);

    setSelection({ kind: 'sub', ids: ['c1', 'c2'], primary: 'c1' });
    setSearchOptions({ selectionOnly: true, regex: true });
    searchUpdate('阿明\\s+(\\d+)');
    searchReplace(true, '小華#$1');

    expect(State.cues.map(c => c.text)).toEqual([
      '主角：小華#01',
      '主角：小華#02',
      '旁白：阿明 03',
    ]);
    setSearchOptions({ selectionOnly: false, regex: false });
    searchUpdate('');
  });

  it('專案畫布設定提供 DCI／社群預設、長寬比顯示與「⇄ 寬高對調」', async () => {
    const { State } = await import('../src/state.js');
    const { showProjectSettings } = await import('../src/project-settings.js');
    State.projectCanvas = null;
    State.videoWidth = 1920;
    State.videoHeight = 1080;

    const session = showProjectSettings();
    const preset = document.getElementById('projectCanvasPreset');
    expect([...preset.options].map(o => o.value)).toEqual(
      expect.arrayContaining(['2048x858', '4096x2160', '1998x1080', '2160x3840', '1080x1350'])
    );
    expect(document.getElementById('projectCanvasSummary').textContent).toContain('16:9');

    document.getElementById('projectCanvasSwap').click();
    expect(document.getElementById('projectCanvasWidth').value).toBe('1080');
    expect(document.getElementById('projectCanvasHeight').value).toBe('1920');
    expect(document.getElementById('projectCanvasSummary').textContent).toContain('9:16');
    session.close();
  });

  it('精準按鍵回饋僅針對狀態切換／打點動作顯示鍵帽 HUD 並閃動目標按鈕，播放與方向鍵不干擾', async () => {
    const { State } = await import('../src/state.js');
    const { dispatchWorkspaceAction } = await import('../src/keyboard.js');
    const { registerAppCommands } = await import('../src/commands.js');
    registerAppCommands?.();

    const hud = document.getElementById('keyFeedbackHud');
    expect(hud.hidden).toBe(true);

    // 播放／暫停不應跳出按鍵 HUD（畫面與播放頭本身即回饋）
    dispatchWorkspaceAction('toggle_play_pause', { key: ' ', code: 'Space' });
    expect(hud.hidden).toBe(true);

    // 狀態切換鍵（例如 Z 切換自動選取）應顯示鍵帽 HUD 並閃動對應按鈕
    const autoBtn = document.getElementById('autoSelectToggleBtnStatus');
    State.autoSelect = false;
    dispatchWorkspaceAction('toggle_auto_select', { key: 'z', code: 'KeyZ' });
    expect(hud.hidden).toBe(false);
    expect(hud.querySelector('.kf-key')?.textContent).toBe('Z');
    expect(autoBtn.classList.contains('is-key-pulse')).toBe(true);
  });
});
