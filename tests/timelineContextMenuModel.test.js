import { describe, expect, it, vi } from 'vitest';

import {
  buildAudioClipMenu,
  buildAudioTrackMenu,
  buildVideoClipMenu,
  normalizeWaveOptions,
} from '../src/timeline-context-menu-model.js';
import { splitMenuLabel } from '../src/menu-label.js';

const WAVE_OPTIONS = [
  { selection: 'mix', label: 'MIX（所有聲道）', ready: true },
  { selection: 'ch1', label: 'Ch 1', ready: true },
];

function itemIds(items) {
  return items.map(item => item.id);
}

function itemById(items, id) {
  return items.find(item => item.id === id);
}

function plainText(item) {
  return splitMenuLabel(item?.label).text;
}

function hasSvgIcon(item) {
  return splitMenuLabel(item?.label).icon.startsWith('<svg ');
}

function expectCleanSeparators(items) {
  expect(items[0]?.id).not.toBe('separator');
  expect(items.at(-1)?.id).not.toBe('separator');

  for (let index = 0; index < items.length; index += 1) {
    if (items[index].id !== 'separator') continue;
    expect(items[index - 1]?.id).not.toBe('separator');
    expect(items[index + 1]?.id).not.toBe('separator');
  }

  const stableIds = itemIds(items).filter(id => id !== 'separator');
  expect(new Set(stableIds).size).toBe(stableIds.length);
}

function expectNoEllipsisInActions(items) {
  for (const item of items) {
    if (item.sep || item.heading || item.note) continue;
    expect(plainText(item)).not.toMatch(/\.\.\.|…$/);
  }
}

describe('normalizeWaveOptions', () => {
  it('統一字串與物件格式，並保留準備狀態', () => {
    expect(normalizeWaveOptions([
      'mix',
      { selection: 'ch1', label: 'Ch 1' },
      { id: 'ch2', label: 'Ch 2', ready: false },
      { value: 3 },
    ])).toEqual([
      { selection: 'mix', label: 'MIX（所有聲道）', ready: true },
      { selection: 'ch1', label: 'Ch 1', ready: true },
      { selection: 'ch2', label: 'Ch 2', ready: false },
      { selection: '3', label: '3', ready: true },
    ]);
  });

  it('非陣列輸入回傳空選項', () => {
    expect(normalizeWaveOptions(null)).toEqual([]);
    expect(normalizeWaveOptions({ selection: 'mix' })).toEqual([]);
  });

  it('人聲分離選項排在 MIX 之後、個別聲道之前，並保留自己的進度標籤', () => {
    const selectWave = vi.fn();
    const options = normalizeWaveOptions([
      { id: 'mix', label: 'MIX（所有聲道）' },
      { id: 'ch1', label: 'S1 Ch 1' },
      { id: 'ch2', label: 'S2 Ch 1' },
      { id: 'vocals', label: '人聲（分離配樂 42%）', ready: false, statusLabel: true },
    ]);
    const items = buildAudioTrackMenu({ waveOptions: options, selectedWave: 'vocals' }, { selectWave });
    const waveIds = itemIds(items).filter(id => id.startsWith('wave:'));
    expect(waveIds).toEqual(['wave:mix', 'wave:vocals', 'wave:ch1', 'wave:ch2']);
    const vocal = itemById(items, 'wave:vocals');
    expect(plainText(vocal)).toBe('人聲（分離配樂 42%）');
    expect(hasSvgIcon(vocal)).toBe(true);
    expect(vocal.checked).toBe(true);
    vocal.act();
    expect(selectWave).toHaveBeenCalledWith('vocals');
    const original = itemById(items, 'wave:mix');
    original.act();
    expect(selectWave).toHaveBeenLastCalledWith('mix');
  });
});

describe('影片／圖片片段右鍵選單', () => {
  it('有母素材的桌面影片可辨識畫面文字，鎖定來源仍可讀取', () => {
    const recognizeScreenText = vi.fn();
    for (const locked of [false, true]) {
      const items = buildVideoClipMenu({ locked, canRecognizeScreenText: true }, { recognizeScreenText });
      itemById(items, 'screen_text_recognition').act();
    }
    expect(recognizeScreenText).toHaveBeenCalledTimes(2);
    for (const context of [{ isImage: true }, { frozen: true }, { canRecognizeScreenText: false }]) {
      const items = buildVideoClipMenu({ canRecognizeScreenText: true, ...context }, { recognizeScreenText });
      expect(itemIds(items)).not.toContain('screen_text_recognition');
    }
  });

  it('未鎖定影片依定位、剪輯、畫面與轉場、軌道與順序、音訊處理、移除分組，且不含省略號', () => {
    const items = buildVideoClipMenu({
      name: 'master.mov',
      canReveal: true,
      canSplit: true,
      trimmed: true,
      trackIndex: 1,
      hasPrevious: true,
      hasNext: true,
      hasFade: true,
    });

    expect(itemIds(items)).toEqual([
      'heading',
      'section_locate',
      'reveal_source',
      'seek_clip_start',
      'separator',
      'section_edit',
      'split_at_playhead',
      'edit_duration',
      'edit_speed',
      'freeze_clip',
      'reset_trim',
      'separator',
      'section_visual',
      'edit_geometry',
      'fade',
      'crossfade_previous',
      'separator',
      'section_arrange',
      'move_track_up',
      'move_track_down',
      'swap_previous',
      'swap_next',
      'separator',
      'section_audio',
      'audio_routing',
      'hard_limiter',
      'detach_audio',
      'separator',
      'remove_clip',
    ]);
    expect(items[0].heading).toBe(true);
    expect(plainText(items[0])).toBe('master.mov');
    expect(hasSvgIcon(items[0])).toBe(true);
    expect(plainText(itemById(items, 'reveal_source'))).toBe('在檔案總管中顯示');
    expect(plainText(itemById(items, 'audio_routing'))).toBe('音訊配線');
    expect(plainText(itemById(items, 'edit_speed'))).toBe('修改速度／反轉影片');
    expect(plainText(itemById(items, 'fade'))).toBe('淡入淡出（轉場）');
    expect(itemById(items, 'fade')?.checked).toBe(true);
    expect(plainText(itemById(items, 'remove_clip'))).toBe('從時間軸移除此片段');
    expect(itemById(items, 'remove_clip')?.danger).toBe(true);
    expectNoEllipsisInActions(items);
    expectCleanSeparators(items);
  });

  it('圖片保留剪輯、畫面與排列組，使用 SVG 標題圖示並完整省略影音組', () => {
    const items = buildVideoClipMenu({
      name: 'still.png',
      isImage: true,
      canReveal: true,
      canSplit: true,
      trimmed: true,
      trackIndex: 1,
      hasPrevious: true,
      hasNext: true,
    });

    expect(itemIds(items)).toEqual([
      'heading',
      'section_locate',
      'reveal_source',
      'seek_clip_start',
      'separator',
      'section_edit',
      'split_at_playhead',
      'edit_duration',
      'reset_trim',
      'separator',
      'section_visual',
      'edit_geometry',
      'fade',
      'crossfade_previous',
      'separator',
      'section_arrange',
      'move_track_up',
      'move_track_down',
      'swap_previous',
      'swap_next',
      'separator',
      'remove_clip',
    ]);
    expect(items[0].heading).toBe(true);
    expect(plainText(items[0])).toBe('still.png');
    expect(hasSvgIcon(items[0])).toBe(true);
    expect(plainText(itemById(items, 'edit_geometry'))).toBe('圖片大小與位置');
    expect(itemIds(items)).not.toContain('detach_audio');
    expect(itemIds(items)).not.toContain('audio_routing');
    expectNoEllipsisInActions(items);
    expectCleanSeparators(items);
  });

  it.each([
    { name: '鎖定影片', isImage: false, fileName: 'locked.mov' },
    { name: '鎖定圖片', isImage: true, fileName: 'locked.png' },
  ])('$name 只保留檔案定位與播放頭安全操作', ({ isImage, fileName }) => {
    const items = buildVideoClipMenu({
      name: fileName,
      isImage,
      locked: true,
      canReveal: true,
      canSplit: true,
      trimmed: true,
      trackIndex: 1,
      hasPrevious: true,
      hasNext: true,
    });

    expect(itemIds(items)).toEqual([
      'heading',
      'locked_status',
      'section_locate',
      'reveal_source',
      'seek_clip_start',
    ]);
    expect(items[0].heading).toBe(true);
    expect(plainText(items[0])).toBe(fileName);
    expect(hasSvgIcon(items[0])).toBe(true);
    expect(itemById(items, 'locked_status')).toMatchObject({
      note: true,
      tone: 'locked',
    });
    expect(plainText(itemById(items, 'locked_status'))).toBe('此視訊軌已鎖定');
    expectCleanSeparators(items);
  });

  it('canReveal 只決定是否顯示檔案定位，builder 不解析 primary path', () => {
    const hidden = buildVideoClipMenu({ name: 'primary.mov', canReveal: false });
    const visible = buildVideoClipMenu({ name: 'primary.mov', canReveal: true });

    expect(itemIds(hidden)).not.toContain('reveal_source');
    expect(itemIds(visible)).toContain('reveal_source');
    expectCleanSeparators(hidden);
    expectCleanSeparators(visible);
  });

  it('原音已分離時顯示狀態，不留下可點的分離或配線動作', () => {
    const items = buildVideoClipMenu({ name: 'detached.mov', audioDetached: true });

    expect(itemById(items, 'audio_detached_status')).toMatchObject({ note: true });
    expect(itemIds(items)).not.toContain('detach_audio');
    expect(itemIds(items)).not.toContain('audio_routing');
    expectCleanSeparators(items);
  });
});

describe('音訊片段右鍵選單', () => {
  it.each([
    { locked: false },
    { locked: true },
  ])('影片原音 locked=$locked 仍保留定位、配線、辨識與波形', ({ locked }) => {
    const items = buildAudioClipMenu({
      name: 'master.mov',
      external: false,
      locked,
      canReveal: true,
      waveOptions: WAVE_OPTIONS,
      selectedWave: 'ch1',
    });
    const expected = [
      'heading',
      ...(locked ? ['locked_status'] : []),
      'section_locate',
      'reveal_source',
      'separator',
      'section_audio',
      'audio_routing',
      'hard_limiter',
      'speech_recognition',
      'separator',
      'wave_heading',
      'wave:mix',
      'wave:ch1',
    ];

    expect(itemIds(items)).toEqual(expected);
    expect(itemById(items, 'wave:ch1')?.checked).toBe(true);
    expect(itemById(items, 'wave:mix')?.checked).toBe(false);
    expectNoEllipsisInActions(items);
    expectCleanSeparators(items);
  });

  it('未鎖定外部音訊依定位、剪輯、音訊與辨識、波形、移除分組，且不再提供片段靜音切換', () => {
    const items = buildAudioClipMenu({
      name: 'voice.wav',
      external: true,
      canReveal: true,
      canSplit: true,
      waveOptions: WAVE_OPTIONS,
    });

    expect(itemIds(items)).toEqual([
      'heading',
      'section_locate',
      'reveal_source',
      'seek_audio_start',
      'separator',
      'section_clip',
      'split_at_playhead',
      'separator',
      'section_audio',
      'audio_routing',
      'hard_limiter',
      'speech_recognition',
      'separator',
      'wave_heading',
      'wave:mix',
      'wave:ch1',
      'separator',
      'remove_audio',
    ]);
    expect(itemIds(items)).not.toContain('toggle_audio');
    expect(plainText(itemById(items, 'remove_audio'))).toBe('從時間軸移除此片段');
    expect(itemById(items, 'remove_audio')?.danger).toBe(true);
    expectNoEllipsisInActions(items);
    expectCleanSeparators(items);
  });

  it('鎖定外部音訊隱藏剪輯區塊與移除，其他安全操作維持原順序', () => {
    const items = buildAudioClipMenu({
      name: 'locked.wav',
      external: true,
      locked: true,
      canReveal: true,
      canSplit: true,
      waveOptions: WAVE_OPTIONS,
    });

    expect(itemIds(items)).toEqual([
      'heading',
      'locked_status',
      'section_locate',
      'reveal_source',
      'seek_audio_start',
      'separator',
      'section_audio',
      'audio_routing',
      'hard_limiter',
      'speech_recognition',
      'separator',
      'wave_heading',
      'wave:mix',
      'wave:ch1',
    ]);
    expect(itemIds(items)).not.toContain('section_clip');
    expect(itemIds(items)).not.toContain('split_at_playhead');
    expect(itemIds(items)).not.toContain('toggle_audio');
    expect(itemIds(items)).not.toContain('remove_audio');
    expectNoEllipsisInActions(items);
    expectCleanSeparators(items);
  });

  it('沒有波形選項時只顯示非互動的準備狀態', () => {
    const items = buildAudioClipMenu({ name: 'waiting.wav', external: true });

    expect(itemIds(items)).toContain('wave_preparing');
    expect(itemById(items, 'wave_preparing')).toMatchObject({ note: true });
    expect(itemIds(items).some(id => id.startsWith('wave:'))).toBe(false);
    expectCleanSeparators(items);
  });
});

describe('音訊軌道空白區與列頭選單', () => {
  it('同列切片波形不同時顯示混合狀態，操作明確套用整列', () => {
    const items = buildAudioTrackMenu({
      waveOptions: WAVE_OPTIONS, selectedWave: 'mixed', waveSourceCount: 2,
    });
    expect(itemById(items, 'wave_heading').label).toBe('顯示整列各片段的波形');
    expect(itemById(items, 'wave_mixed')).toMatchObject({ note: true, label: '混合（依各片段）；選取後套用整列' });
    expect(itemById(items, 'wave:mix').checked).toBe(false);
    expect(itemById(items, 'wave:ch1').checked).toBe(false);
  });

  it.each([false, true])('locked=%s 依序顯示定位、音訊配置與波形', locked => {
    const items = buildAudioTrackMenu({
      name: 'track.wav',
      external: true,
      locked,
      canReveal: true,
      waveOptions: WAVE_OPTIONS,
    });

    expect(itemIds(items)).toEqual([
      'heading',
      ...(locked ? ['locked_status'] : []),
      'section_locate',
      'reveal_source',
      'separator',
      'section_audio',
      'audio_routing',
      'hard_limiter',
      'separator',
      'wave_heading',
      'wave:mix',
      'wave:ch1',
    ]);
    expectNoEllipsisInActions(items);
    expectCleanSeparators(items);
  });
});

describe('動作 callback 契約', () => {
  it('鎖定影片仍可執行檔案定位與播放頭定位', () => {
    const revealSource = vi.fn();
    const seekStart = vi.fn();
    const items = buildVideoClipMenu(
      { name: 'locked.mov', locked: true, canReveal: true },
      { revealSource, seekStart }
    );

    itemById(items, 'reveal_source').act();
    itemById(items, 'seek_clip_start').act();

    expect(revealSource).toHaveBeenCalledOnce();
    expect(seekStart).toHaveBeenCalledOnce();
  });

  it('鎖定外部音訊仍可定位檔案，且波形 callback 收到選定的 selection', () => {
    const revealSource = vi.fn();
    const selectWave = vi.fn();
    const items = buildAudioClipMenu(
      {
        name: 'locked.wav',
        external: true,
        locked: true,
        canReveal: true,
        waveOptions: WAVE_OPTIONS,
      },
      { revealSource, selectWave }
    );

    itemById(items, 'reveal_source').act();
    itemById(items, 'wave:ch1').act();

    expect(revealSource).toHaveBeenCalledOnce();
    expect(selectWave).toHaveBeenCalledOnce();
    expect(selectWave).toHaveBeenCalledWith('ch1');
  });
});
