// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let State, normalizeAudioProject, Commands, Project, resetProject, isProjectDirty, drawTimeline, L;

beforeAll(async () => {
  document.body.innerHTML = readFileSync('index.html', 'utf8');
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    save: vi.fn(), restore: vi.fn(), scale: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fill: vi.fn(),
    fillText: vi.fn(), closePath: vi.fn(), setLineDash: vi.fn(), measureText: () => ({ width: 20 }),
  }));
  const video = document.getElementById('video');
  video.pause = vi.fn();
  video.play = vi.fn(async () => {});
  video.load = vi.fn();
  ({ State, normalizeAudioProject } = await import('../src/state.js'));
  const { createCommands } = await import('../src/commands.js');
  Commands = createCommands();
  ({ Project, resetProject, isProjectDirty } = await import('../src/project.js'));
  ({ drawTimeline } = await import('../src/timeline-renderer.js'));
  L = await import('../src/timeline-interaction-engine.js');
});

beforeEach(() => {
  resetProject();
  State.cues = [{ id: 'c1', start: 1, end: 3, text: '測試對白', track: 0 }];
  State.tracks = [
    { name: 'CH_國語_對白01', visible: true, locked: false },
    { name: 'CH_國語_歌詞01', visible: true, locked: false },
  ];
  State.trackCount = 2;
  State.clips = [{ id: 'v1', name: 'film.mxf', path: 'C:/film.mxf', dur: 120, in: 0, out: 120, offset: 0, vtrack: 0, primary: true, audioSourceId: 'src-1' }];
  State.videoTracks = [{ name: '視訊軌 1', visible: true, locked: false }];
  State.vtracksCollapsed = false;
  State.subtitleGroupCollapsed = { 'subgrp:CH_國語': true };
  State.audioProject = normalizeAudioProject({
    mode: 'manual',
    buses: Array.from({ length: 8 }, (_, i) => ({
      id: `ab${i + 1}`,
      name: `音訊軌 ${i + 1}`,
      visible: true,
      locked: false,
      muted: false,
      solo: false,
      volume: 1,
      height: 42,
    })),
    groups: [
      { id: 'g1', name: '5.1-FM', role: '5.1fm', layout: '5.1', language: '', busIds: ['ab1', 'ab2', 'ab3', 'ab4', 'ab5', 'ab6'] },
      { id: 'g2', name: '2.0-FM', role: '2.0fm', layout: 'stereo', language: '', busIds: ['ab7', 'ab8'] },
    ],
    sourceMaps: {
      'src-1': {
        channels: Array.from({ length: 8 }, (_, i) => ({
          sourceStream: 0,
          sourceChannel: i,
          busIds: [`ab${i + 1}`],
          gain: 1,
          enabled: true,
        })),
      },
    },
    exportLayout: { streams: [] },
  });
  drawTimeline();
  Project.establishCleanBaseline();
});

describe('時間軸音軌展開空間、軌道篩選按鈕、寬捲軸與視窗分隔線', () => {
  it('audioViewportH 在時間軸拉高且字幕摺疊時不再被 216px 上限卡死，能完整展開多聲道音軌', () => {
    const tenAudioRows = Array.from({ length: 10 }, (_, i) => ({ y0: i * 40, h: 40 }));
    const h = L.audioViewportH(tenAudioRows, 520, 44, { subContentH: 34, trackFilter: 'all' });
    expect(h).toBe(400);
  });

  it('無字幕軌（如 M&E 語言序列）時 audioViewportH 不強留 32px 字幕空帶，且 #tlAtracks 不因 1px border-top 或 scrollbar-gutter 產生假捲軸', () => {
    const meRows = [{ y0: 0, h: 26 }, { y0: 26, h: 48 }, { y0: 74, h: 48 }]; // 總高 122px
    // layerH = 164, RULER_H = 36, vHeight = 0, DIVIDER = 6 → avail = 122px，應完整展開至 122px 而非被 avail-32=90 截斷
    expect(L.audioViewportH(meRows, 164, 0, { subContentH: 0, trackFilter: 'all' })).toBe(122);
    expect(L.audioViewportH(meRows, 164, 0, { subContentH: 0, trackFilter: 'all', customAudioH: 300 })).toBe(122);

    const css = readFileSync('src/styles.css', 'utf8');
    const aRule = css.match(/#tlAtracks\s*\{([^}]+)\}/)?.[1] || '';
    const subRule = css.match(/\.tl-tracks\s*\{([^}]+)\}/)?.[1] || '';
    expect(aRule).not.toMatch(/border-top\s*:/);
    expect(aRule).toContain('box-shadow:inset 0 1px 0');
    expect(aRule).not.toContain('scrollbar-gutter');
    expect(subRule).not.toContain('scrollbar-gutter');
  });

  it('軌道表頭具備「音軌」與「字幕」篩選按鈕，可切換只顯示音軌、只顯示字幕軌與恢復全部，且不汙染專案未儲存狀態', () => {
    const tlLayer = document.getElementById('tlLayer');
    Object.defineProperty(tlLayer, 'clientHeight', { configurable: true, value: 460 });

    const btnAudio = document.getElementById('btnFilterAudioTracks');
    const btnSub = document.getElementById('btnFilterSubTracks');
    expect(btnAudio).toBeTruthy();
    expect(btnSub).toBeTruthy();
    expect(btnAudio.getAttribute('aria-pressed')).toBe('false');
    expect(btnSub.getAttribute('aria-pressed')).toBe('false');
    expect(isProjectDirty()).toBe(false);

    // 1. 切換「只顯示音軌」
    Commands.run('tl-filter-audio');
    expect(State.timelineTrackFilter).toBe('audio');
    expect(btnAudio.getAttribute('aria-pressed')).toBe('true');
    expect(btnSub.getAttribute('aria-pressed')).toBe('false');
    expect(document.getElementById('tlTracks').style.display).toBe('none');
    expect(document.getElementById('tlGutterTracks').style.display).toBe('none');
    expect(document.getElementById('tlVtracks').style.display).toBe('none');
    expect(document.getElementById('tlGutterVtracks').style.display).toBe('none');
    expect(document.getElementById('tlAtracks').style.display).toBe('block');
    expect(document.getElementById('tlAtracks').style.top).toBe(`${L.RULER_H}px`);
    expect(document.getElementById('tlAtracks').style.height).toBe(`${460 - L.RULER_H}px`);
    expect(isProjectDirty()).toBe(false);

    // 2. 直接切換「只顯示字幕軌」
    Commands.run('tl-filter-sub');
    expect(State.timelineTrackFilter).toBe('sub');
    expect(btnAudio.getAttribute('aria-pressed')).toBe('false');
    expect(btnSub.getAttribute('aria-pressed')).toBe('true');
    expect(document.getElementById('tlAtracks').style.display).toBe('none');
    expect(document.getElementById('tlGutterAtracks').style.display).toBe('none');
    expect(document.getElementById('tlVtracks').style.display).toBe('none');
    expect(document.getElementById('tlTracks').style.display).not.toBe('none');
    expect(document.getElementById('tlTracks').style.top).toBe(`${L.RULER_H}px`);
    expect(isProjectDirty()).toBe(false);

    // 3. 再點一次「字幕」恢復全部軌道
    Commands.run('tl-filter-sub');
    expect(State.timelineTrackFilter).toBe('all');
    expect(btnAudio.getAttribute('aria-pressed')).toBe('false');
    expect(btnSub.getAttribute('aria-pressed')).toBe('false');
    expect(document.getElementById('tlAtracks').style.display).toBe('block');
    expect(document.getElementById('tlTracks').style.display).not.toBe('none');
    expect(document.getElementById('tlVtracks').style.display).toBe('block');
    expect(isProjectDirty()).toBe(false);
  });

  it('右側時間軸捲軸加寬至 16px 且三個視窗分隔線具備高辨識度寬度與握把指示', () => {
    const css = readFileSync('src/styles.css', 'utf8');
    expect(css).toMatch(/#tlAtracks::-webkit-scrollbar\s*,\s*#tlTracks::-webkit-scrollbar\s*\{\s*width:\s*16px/);
    expect(css).toMatch(/\.splitter-v\s*\{[^}]*width:\s*8px/);
    expect(css).toMatch(/\.splitter-h\s*\{[^}]*height:\s*8px/);
    expect(css).toMatch(/\.splitter-v::after\s*,\s*\.splitter-h::after/);
  });

  it('多單聲道串流 MXF（Stream 0..7 各為 Ch 0）展開後依序顯示「來源 Ch 1」至「來源 Ch 8」，不會全部誤標為 Ch 1', () => {
    State.audioProject = normalizeAudioProject({
      mode: 'manual',
      buses: State.audioProject.buses,
      sourceMaps: {
        'src-1': {
          channels: Array.from({ length: 8 }, (_, streamIdx) => ({
            sourceStream: streamIdx,
            sourceChannel: 0,
            busIds: [`ab${streamIdx + 1}`],
            gain: 1,
            enabled: true,
          })),
        },
      },
      exportLayout: {
        streams: [
          { id: 'out1', name: '5.1-FM', role: '5.1FM', layout: '5.1', busIds: ['ab1', 'ab2', 'ab3', 'ab4', 'ab5', 'ab6'] },
          { id: 'out2', name: '2.0-FM', role: '2.0FM', layout: 'stereo', busIds: ['ab7', 'ab8'] },
        ],
      },
    });
    drawTimeline();

    document.querySelectorAll('#tlGutterAtracks .agtrack-group .audio-expand-btn').forEach(btn => btn.click());
    const routeBadges = [...document.querySelectorAll('#tlGutterAtracks .agtrack-channel .agch-route')].map(el => el.textContent.trim());
    expect(routeBadges).toEqual([
      '來源 Ch 1', '來源 Ch 2', '來源 Ch 3', '來源 Ch 4', '來源 Ch 5', '來源 Ch 6',
      '來源 Ch 7', '來源 Ch 8',
    ]);
  });

  it('音軌與字幕軌同時顯示時中間具備明顯可拖曳分界線，切換單獨顯示音軌或字幕軌時自動收起', () => {
    const tlLayer = document.getElementById('tlLayer');
    Object.defineProperty(tlLayer, 'clientHeight', { configurable: true, value: 500 });
    drawTimeline();

    const rightDiv = document.getElementById('tlAudioSubDivider');
    const leftDiv = document.getElementById('tlGutterAudioSubDivider');
    expect(rightDiv).toBeTruthy();
    expect(leftDiv).toBeTruthy();
    expect(rightDiv.style.display).toBe('block');
    expect(leftDiv.style.display).toBe('block');

    const aTop = parseFloat(document.getElementById('tlAtracks').style.top);
    const aH = parseFloat(document.getElementById('tlAtracks').style.height);
    const subTop = parseFloat(document.getElementById('tlTracks').style.top);
    expect(parseFloat(rightDiv.style.top)).toBe(aTop + aH);
    expect(subTop).toBe(aTop + aH + L.AUDIO_SUB_DIVIDER_H);

    // 展開聲道後可拖曳分界線手動調整高度，雙擊恢復自動配置
    document.querySelectorAll('#tlGutterAtracks .audio-expand-btn').forEach(btn => btn.click());
    const expandedAutoH = parseFloat(document.getElementById('tlAtracks').style.height);
    const mkPtr = (type, clientY) => window.PointerEvent
      ? new window.PointerEvent(type, { button: 0, clientY, pointerId: 1, isPrimary: true, bubbles: true })
      : Object.assign(new window.MouseEvent(type, { button: 0, clientY, bubbles: true }), { pointerId: 1, isPrimary: true });
    rightDiv.dispatchEvent(mkPtr('pointerdown', 300));
    rightDiv.dispatchEvent(mkPtr('pointermove', 200));
    rightDiv.dispatchEvent(mkPtr('pointerup', 200));
    const draggedH = parseFloat(document.getElementById('tlAtracks').style.height);
    expect(draggedH).toBeLessThan(expandedAutoH);

    // 往上拖超過 0 時必須夾在最小 36px，不可跳回自動展開高度
    rightDiv.dispatchEvent(mkPtr('pointerdown', 200));
    rightDiv.dispatchEvent(mkPtr('pointermove', -300));
    rightDiv.dispatchEvent(mkPtr('pointerup', -300));
    expect(parseFloat(document.getElementById('tlAtracks').style.height)).toBe(36);

    // 雙擊恢復自動高度
    rightDiv.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(State.timelineAudioSplitH).toBeNull();
    expect(parseFloat(document.getElementById('tlAtracks').style.height)).toBe(expandedAutoH);

    // 單獨顯示音軌或字幕軌時自動隱藏分界線，不浪費高度
    Commands.run('tl-filter-audio');
    expect(rightDiv.style.display).toBe('none');
    expect(leftDiv.style.display).toBe('none');

    Commands.run('tl-filter-sub');
    expect(rightDiv.style.display).toBe('none');
    expect(leftDiv.style.display).toBe('none');
  });
});
