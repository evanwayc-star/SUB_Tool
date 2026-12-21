// @vitest-environment jsdom
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let Commands;
let State;
let clearSelection;
let setSelection;

beforeAll(async () => {
  document.documentElement.innerHTML = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  Object.defineProperty(window, 'subtool', { configurable: true, value: undefined });
  const gradient = { addColorStop: vi.fn() };
  const canvasContext = new Proxy({
    canvas: { width: 1920, height: 1080 },
    createLinearGradient: () => gradient,
    measureText: text => ({ width: String(text || '').length * 8 }),
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => undefined;
    },
  });
  HTMLCanvasElement.prototype.getContext = () => canvasContext;
  HTMLMediaElement.prototype.pause = () => {};
  HTMLMediaElement.prototype.load = () => {};
  ({ State, clearSelection, setSelection } = await import('../src/state.js'));
  const { createCommands } = await import('../src/commands.js');
  Commands = createCommands();
});

beforeEach(() => {
  State.tracks = [{ name: '來源', fontSize: 60 }, { name: '目標', fontSize: 60 }];
  State.cues = [
    { id: 'source', track: 0, start: 0, end: 1, text: '來源', style: { fontSize: 80 } },
    { id: 'target', track: 1, start: 1, end: 2, text: '目標', style: { fontSize: 70 } },
  ];
  State.listTrack = 0;
  State.duration = 0;
  State.mediaPath = '';
  State.subMode = false;
  document.body.classList.remove('sub-mode-on');
  document.querySelectorAll('.float-panel.show').forEach(panel => panel.classList.remove('show'));
  clearSelection();
});

describe('command registry dispatch', () => {
  it('從工具列開回正在背景辨識的畫面文字片段', async () => {
    const sessions = await import('../src/screen-text-session.js');
    const snapshot = vi.spyOn(sessions, 'getScreenTextSession').mockReturnValue({
      id:'ocr-1', clipName:'片段二', status:'running', progress:0.42, message:'讀取畫面',
      languages:['ko','en'], sampleFps:2, dialogOpen:false,
      scope:'clip', range:{start:2,end:5}, windowCount:1, fps:25, dropFrame:false,
    });
    try {
      Commands.run(document.getElementById('screenTextMonitorBtn').dataset.act);
      expect(document.getElementById('modalBody').textContent).toContain('片段二');
      expect(document.getElementById('modalBody').textContent).toContain('00:00:05:00');
      expect(document.getElementById('ocrStatus').textContent).toContain('42%');
    } finally {
      document.getElementById('ocrMinimize')?.click();
      snapshot.mockRestore();
    }
  });

  it('open-media 會把明確 relink 交給 project transaction，過期 generation 不開 picker', async () => {
    const picker = document.getElementById('fileMedia');
    const pickerClick = vi.spyOn(picker, 'click').mockImplementation(() => picker.onchange?.());
    try {
      await Commands.run('open-media', {
        relink: { generation: Number.MIN_SAFE_INTEGER, plan: {} },
      });
      expect(pickerClick).not.toHaveBeenCalled();
    } finally {
      pickerClick.mockRestore();
    }
  });

  it('copy-style → paste-style 透過公開指令介面套用最小 cue override', () => {
    setSelection({ kind: 'sub', ids: ['source'] });
    Commands.run('copy-style');
    setSelection({ kind: 'sub', ids: ['target'] });

    Commands.run('paste-style');

    expect(State.cues[1].style).toEqual({ fontSize: 80 });
    expect(document.getElementById('stMsg').textContent).toBe('已貼上樣式');
  });

  it('new 指令自行關閉上字幕模式，不依賴 app.js 再分派一次', async () => {
    State.subMode = true;
    document.body.classList.add('sub-mode-on');

    Commands.run('new');
    const confirm = [...document.querySelectorAll('#modalFoot button')]
      .find(button => button.textContent.includes('確定清空'));
    expect(confirm).toBeTruthy();

    await confirm.onclick();

    expect(State.subMode).toBe(false);
    expect(document.body.classList.contains('sub-mode-on')).toBe(false);
  });

  it('shift-tc 經 registry 使用同一個 panel action 開關面板', () => {
    const panel = document.getElementById('shiftPanel');

    Commands.run('shift-tc');
    expect(panel.classList.contains('show')).toBe(true);

    Commands.run('shift-tc');
    expect(panel.classList.contains('show')).toBe(false);
  });

  it('copy-track 經 registry 複製目前軌道與字幕並切到新軌', async () => {
    State.tracks = [{ name: '對白', fontSize: 72 }];
    State.cues = [{ id: 'cue-1', track: 0, start: 1, end: 2, text: '內容', timed: true }];

    Commands.run('copy-track');
    const confirm = [...document.querySelectorAll('#modalFoot button')]
      .find(button => button.textContent.includes('含文字內容'));
    expect(confirm).toBeTruthy();
    await confirm.onclick();

    expect(State.tracks).toHaveLength(2);
    expect(State.tracks[1]).toMatchObject({ name: '對白_複製', fontSize: 72 });
    expect(State.cues.find(cue => cue.track === 1)).toMatchObject({ text: '內容', start: 1, end: 2 });
    expect(State.listTrack).toBe(1);
  });

  it('桌面限定 action 都由 registry 回報可觀察的 fallback', async () => {
    await Commands.run('screenshot');
    expect(document.getElementById('toast').textContent).toBe('尚未載入影音');

    await Commands.run('cache-manage');
    expect(document.getElementById('toast').textContent).toBe('快取管理僅在桌面版可用');
  });

  it('scroll-playhead 指令與工具列「定位」按鈕將時間軸視野對齊目前播放點且不移動播放點', async () => {
    const { Media } = await import('../src/media.js');
    const tlScroll = document.getElementById('tlScroll');
    const displaySpy = vi.spyOn(Media, 'displayTime').mockReturnValue(20);
    const seekSpy = vi.spyOn(Media, 'seek');
    Object.defineProperty(tlScroll, 'clientWidth', { configurable: true, value: 1000 });
    try {
      State.pxPerSec = 50;
      tlScroll.scrollLeft = 0;
      const btn = document.getElementById('scrollPlayheadBtn');
      expect(btn?.dataset.act).toBe('scroll-playhead');
      expect(btn?.textContent.trim()).toBe('定位');

      Commands.run(btn.dataset.act);

      expect(tlScroll.scrollLeft).toBe(850);
      expect(State.viewStart).toBe(17);
      expect(seekSpy).not.toHaveBeenCalled();
    } finally {
      displaySpy.mockRestore();
      seekSpy.mockRestore();
    }
  });

  it('在字幕列表點選字幕會同步觸發 U 鍵時間軸定位（對齊播放點於視野 15% 處）', async () => {
    const { Media } = await import('../src/media.js');
    const { renderSubList } = await import('../src/subtitles.js');
    const tlScroll = document.getElementById('tlScroll');
    let currentTime = 0;
    const displaySpy = vi.spyOn(Media, 'displayTime').mockImplementation(() => currentTime);
    const seekSpy = vi.spyOn(Media, 'seek').mockImplementation(target => { currentTime = target; });
    const prevScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(tlScroll, 'clientWidth', { configurable: true, value: 1000 });
    try {
      State.pxPerSec = 50;
      State.listTrack = 0;
      State.cues = [
        { id: 'c-list-align', text: '點選對齊測試', start: 20, end: 24, track: 0, timed: true },
      ];
      tlScroll.scrollLeft = 0;
      renderSubList();

      document.querySelector('#sublist .sub-row[data-id="c-list-align"] .txt')
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));

      expect(seekSpy).toHaveBeenCalledWith(20);
      expect(tlScroll.scrollLeft).toBe(850);
      expect(State.viewStart).toBe(17);
    } finally {
      Element.prototype.scrollIntoView = prevScrollIntoView;
      displaySpy.mockRestore();
      seekSpy.mockRestore();
    }
  });
});
