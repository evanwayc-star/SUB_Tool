// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planClipGroupGesturePreview } from '../src/timeline-gesture-transaction.js';
import { beginTimelineTrackEdit } from '../src/timeline-edit-transaction.js';
import { createPreviewDrag } from '../src/timeline-interaction-engine.js';
import { State } from '../src/state.js';
import { on } from '../src/events.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Unit 3: Timeline ripple drag, Escape gesture cancel, track sync, DF ticks, and preview drag style sync', () => {
  it('multi-clip ripple drag straddling a locked clip bounds both segments without teleporting across the lock', async () => {
    const mod = await import('../src/timeline-gesture-transaction.js');
    expect(typeof mod.planClipRippleBounds).toBe('function');
    const clipA = { id: 'a', vtrack: 0, offset: 10, in: 0, out: 2, speed: 1, locked: false };
    const clipL = { id: 'l', vtrack: 0, offset: 14, in: 0, out: 2, speed: 1, locked: true };
    const clipB = { id: 'b', vtrack: 0, offset: 18, in: 0, out: 2, speed: 1, locked: false };
    const clipC = { id: 'c', vtrack: 0, offset: 22, in: 0, out: 2, speed: 1, locked: false };
    const bounds = mod.planClipRippleBounds([clipA, clipB], () => [clipA, clipL, clipB, clipC]);
    expect(bounds.followers.map(c => c.id)).toEqual(['c']);
    expect(bounds.rippleMinDelta).toBe(-2); // B cannot move left past L's end (16)
    expect(bounds.rippleMaxDelta).toBe(2);  // A cannot move right past L's start (14)

    // Dragging right by +0.04s must move right by ~+0.04s, NEVER teleport left to -6s!
    const preview = planClipGroupGesturePreview({
      selected: [clipA, clipB],
      followers: bounds.followers,
      deltaTime: 0.04,
      ripple: true,
      rippleMinDelta: bounds.rippleMinDelta,
      rippleMaxDelta: bounds.rippleMaxDelta,
      frame: 1 / 25,
    });
    const movedA = preview.items.find(i => i.id === 'a');
    const movedB = preview.items.find(i => i.id === 'b');
    expect(movedA.offset).toBeCloseTo(10.04, 2);
    expect(movedB.offset).toBeCloseTo(18.04, 2);

    // Dragging right past locked clip L (+5s) stops cleanly at +2s (A ends at 14s).
    const clampedRight = planClipGroupGesturePreview({
      selected: [clipA, clipB],
      followers: bounds.followers,
      deltaTime: 5,
      ripple: true,
      rippleMinDelta: bounds.rippleMinDelta,
      rippleMaxDelta: bounds.rippleMaxDelta,
      frame: 1 / 25,
    });
    expect(clampedRight.items.find(i => i.id === 'a').offset).toBeCloseTo(12, 2);
    expect(clampedRight.items.find(i => i.id === 'b').offset).toBeCloseTo(20, 2);
  });

  it('Escape cancels active preview subtitle drag and dragging updates Style Panel live and on commit', () => {
    const videoSub = document.createElement('div');
    const videoWrap = document.createElement('div');
    const trackEl = document.createElement('div');
    trackEl.className = 'vsub-track drag';
    trackEl.dataset.tk = '0';
    trackEl.dataset.cue = 'c1';
    trackEl.getBoundingClientRect = () => ({ left: 100, top: 100, width: 100, height: 40 });
    videoSub.appendChild(trackEl);
    videoSub.setPointerCapture = vi.fn();
    document.body.appendChild(videoSub);

    State.tracks = [{ name: 'CH', visible: true, locked: false }];
    const cue = { id: 'c1', track: 0, start: 0, end: 2, text: 'Hello', style: { posX: 50, posY: 85 } };
    State.cues = [cue];

    const renderTrackStyle = vi.fn();
    const recordHistory = vi.fn();
    const controller = createPreviewDrag({
      getStageRect: () => ({ x: 0, y: 0, w: 1000, h: 500 }),
      getPresetEdit: () => null,
      renderTrackStyle,
      renderVideoSub: vi.fn(),
      refreshMpvSubs: vi.fn(),
      refreshStyleSummaries: vi.fn(),
      drawTimeline: vi.fn(),
      onSubDragEndCleanup: vi.fn(),
      setSubtitleHover: vi.fn(),
      selectCueSingle: vi.fn(),
      beginPreview: () => {
        const fn = () => {};
        fn.isCurrent = () => true;
        return fn;
      },
      recordHistory,
    });
    controller.bind({ imageLayer: null, videoSub, videoWrap });

    // Start dragging cue, move past 3px threshold, then press Escape.
    trackEl.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 150, clientY: 120 }));
    videoSub.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 250, clientY: 120 }));
    expect(renderTrackStyle).toHaveBeenCalled();
    expect(cue.style.posX).toBeGreaterThan(50);

    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    window.dispatchEvent(esc);
    // Escape must cancel drag and restore original posX without committing history.
    expect(cue.style.posX).toBe(50);
    expect(recordHistory).not.toHaveBeenCalled();

    // Subsequent mouseup after Escape must not commit anything.
    videoSub.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 250, clientY: 120 }));
    expect(recordHistory).not.toHaveBeenCalled();
    videoSub.remove();
  });

  it('locking active subtitle track emits render:trackStyle and render:searchCount', () => {
    State.tracks = [{ name: 'CH', visible: true, locked: false }];
    State.listTrack = 0;
    const styleSpy = vi.fn();
    const searchSpy = vi.fn();
    on('render:trackStyle', styleSpy);
    on('render:searchCount', searchSpy);

    const edit = beginTimelineTrackEdit({ kind: 'subtitle', index: 0, field: 'locked' });
    expect(edit).not.toBeNull();
    edit.commit(true);
    expect(styleSpy).toHaveBeenCalled();
    expect(searchSpy).toHaveBeenCalled();
  });

  it('timeline-renderer handles Escape cancel, clip.locked visuals, activeVtrack clamp, and DF semicolon ticks', () => {
    const src = readFileSync('src/timeline-renderer.js', 'utf8');
    // 1. Escape cancel listener registered in capture phase.
    expect(src).toMatch(/addEventListener\(\s*'keydown'[\s\S]{0,200}'Escape'[\s\S]{0,200}cancelTimelineDrag/);
    // 2. renderClipBlocks honors c.locked.
    expect(src).toMatch(/locked:\s*Boolean\(c\.locked\s*\|\|\s*State\.videoTracks\[v\]\?\.locked\)/);
    // 3. fmtTick uses ';' when p.df is true.
    expect(src).toMatch(/sep\s*=\s*p\.df\s*\?\s*';'\s*:\s*':'/);
    // 4. addVideoTrack / removeVideoTrack maintain and clamp State.activeVtrack.
    const rmIdx = src.indexOf('function removeVideoTrack(');
    expect(rmIdx).toBeGreaterThan(0);
    const rmBody = src.slice(rmIdx, rmIdx + 2000);
    expect(rmBody).toMatch(/State\.activeVtrack\s*=\s*clamp\(/);
    const addIdx = src.indexOf('function addVideoTrack(');
    expect(addIdx).toBeGreaterThan(0);
    const addBody = src.slice(addIdx, addIdx + 700);
    expect(addBody).toMatch(/State\.activeVtrack\s*=/);
  });
});
