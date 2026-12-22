// @vitest-environment jsdom
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

let State, setSelection, History, Menus, Subtitles, UI;

beforeAll(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = new DOMParser().parseFromString(fs.readFileSync('index.html', 'utf8'), 'text/html').body.innerHTML;
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() { return this.textContent; },
    set(value) { this.textContent = value; },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => new Proxy(
    { measureText: () => ({ width: 1 }), createLinearGradient: () => ({ addColorStop() {} }) },
    { get: (target, key) => target[key] || (() => {}), set: (target, key, value) => (target[key] = value, true) },
  );
  ({ State, setSelection } = await import('../src/state.js'));
  ({ History } = await import('../src/history.js'));
  Menus = await import('../src/menus.js');
  Subtitles = await import('../src/subtitles.js');
  UI = await import('../src/ui.js');
  const { Media } = await import('../src/media.js');
  vi.spyOn(Media, 'displayTime').mockReturnValue(0);
  vi.spyOn(Media, 'seek').mockResolvedValue(true);
});

beforeEach(() => {
  Menus.hideCtx();
  UI.closeModal();
  Object.assign(State, {
    cues: [
      { id: 'c1', track: 0, start: 1, end: 2, text: '第一句' },
      { id: 'c2', track: 0, start: 3, end: 4, text: '第二句' },
      { id: 'c3', track: 0, start: 5, end: 6, text: '第三句' },
    ],
    notes: [],
    tracks: [{ name: '字幕 1', visible: true, locked: false }],
    listTrack: 0,
    trackCount: 1,
    clips: [],
    externalAudioState: [],
    videoTracks: [{ visible: true }],
    duration: 30,
    fps: 24,
    dropFrame: false,
  });
  setSelection({ kind: 'sub', ids: [], primary: null });
  document.getElementById('subStyleFilter').value = '';
  document.getElementById('toast').textContent = '';
  History.reset();
  Subtitles.renderSubList();
});

afterAll(() => {
  Menus.hideCtx();
  UI.closeModal();
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

function openMoveSubmenu(ids = ['c1', 'c2']) {
  setSelection({ kind: 'sub', ids, primary: ids[0] });
  Subtitles.renderSubList();
  const row = document.querySelector(`.sub-row[data-id="${ids[0]}"]`);
  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
  const trigger = document.querySelector('[data-menu-id="move-subtitles-to-track"]');
  expect(trigger).not.toBeNull();
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
  trigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
  const sub = document.getElementById('ctxsubmenu');
  expect(sub?.classList.contains('show')).toBe(true);
  return sub;
}

it('單軌也能展開「移動到字幕軌道」子選單，支援自訂新軌道名稱建立並移入，且一次 Undo 同時還原', async () => {
  const sub = openMoveSubmenu(['c1', 'c2']);
  const currentItem = sub.querySelector('[data-menu-id="move-subtitles-to-track:0"]');
  expect(currentItem.getAttribute('aria-disabled')).toBe('true');
  expect(currentItem.querySelector('.chk')?.textContent).toBe('✓');

  const newTrackBtn = sub.querySelector('[data-menu-id="move-subtitles-to-new-track"]');
  expect(newTrackBtn).not.toBeNull();
  newTrackBtn.click();

  // promptModal 應已開啟並帶入預設名稱，改為自訂名稱「字卡軌」
  const input = document.querySelector('#modalBg.show input');
  expect(input).not.toBeNull();
  expect(input.value).toBe('軌道 2');
  input.value = '字卡軌';
  const okBtn = document.querySelector('#modalFoot button.primary');
  okBtn.click();
  await Promise.resolve();
  await Promise.resolve();

  expect(State.tracks).toHaveLength(2);
  expect(State.tracks[1].name).toBe('字卡軌');
  expect(State.trackCount).toBe(2);
  expect(State.cues.map(c => c.track)).toEqual([1, 1, 0]);
  expect(document.getElementById('toast').textContent).toContain('字卡軌');
  expect(History.stack).toHaveLength(2);

  // 一次 Undo 同時還原兩句字幕回軌道 0 並移除新建軌道
  History.undo();
  expect(State.tracks).toHaveLength(1);
  expect(State.cues.map(c => c.track)).toEqual([0, 0, 0]);
});

it('多軌子選單列出所有軌道：可移動至未鎖定軌道，鎖定軌道停用不可點', () => {
  State.tracks = [
    { name: '中文', visible: true, locked: false },
    { name: '英文', visible: true, locked: false },
    { name: '鎖定軌', visible: true, locked: true },
  ];
  State.trackCount = 3;
  History.reset();

  const sub = openMoveSubmenu(['c1', 'c3']);
  const lockedItem = sub.querySelector('[data-menu-id="move-subtitles-to-track:2"]');
  expect(lockedItem.getAttribute('aria-disabled')).toBe('true');
  expect(lockedItem.textContent).toContain('鎖定軌');

  const targetItem = sub.querySelector('[data-menu-id="move-subtitles-to-track:1"]');
  expect(targetItem.getAttribute('aria-disabled')).toBeNull();
  targetItem.click();

  expect(State.cues.map(c => c.track)).toEqual([1, 0, 1]);
  expect(document.getElementById('toast').textContent).toContain('英文');
});

it('新增軌道名稱對話框開啟期間若選取或鎖定變更，按確定不會建立空軌道', async () => {
  const sub = openMoveSubmenu(['c1']);
  sub.querySelector('[data-menu-id="move-subtitles-to-new-track"]').click();

  // 模擬對話框開啟期間來源軌道被鎖定
  State.tracks[0].locked = true;
  const input = document.querySelector('#modalBg.show input');
  input.value = '不該建立';
  document.querySelector('#modalFoot button.primary').click();
  await Promise.resolve();
  await Promise.resolve();

  expect(State.tracks).toHaveLength(1);
  expect(State.cues[0].track).toBe(0);
  expect(document.getElementById('toast').textContent).toContain('已變更');
});
