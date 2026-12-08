import { beforeEach, describe, expect, it } from 'vitest';
import { State, setSelection, deselect, pruneSelection, isClipSel } from '../src/state.js';
import { Seq } from '../src/sequence.js';
import { planClipGroupGesturePreview } from '../src/timeline-gesture-transaction.js';
import { snapTimeToFrame } from '../src/time.js';

function makeClip(id, offset, len, vtrack = 0, extra = {}) {
  return {
    id,
    name: `clip-${id}`,
    offset,
    in: 0,
    out: len,
    dur: len,
    speed: 1,
    vtrack,
    locked: false,
    ...extra,
  };
}

describe('影片片段多選狀態不變量', () => {
  beforeEach(() => {
    State.clips = [
      makeClip('v1', 0, 5),
      makeClip('v2', 5, 5),
      makeClip('v3', 10, 5),
    ];
    State.videoTracks = [{ name: '視訊軌 1', visible: true, locked: false }];
    setSelection({ kind: null });
  });

  it('setSelection 支援多選影片並保留指定主選取錨點，且與字幕／音訊互斥', () => {
    setSelection({ kind: 'sub', ids: ['c1'] });
    setSelection({ kind: 'video', ids: ['v1', 'v2', 'v2', 'v3'], primary: 'v1' });

    expect(State.selectedClipIds).toEqual(['v1', 'v2', 'v3']);
    expect(State.selectedClipId).toBe('v1');
    expect(State.selectedIds).toEqual([]);
    expect(State.selectedId).toBeNull();
    expect(State.selectedAudioClipId).toBeNull();
    expect(State.activeTrackKind).toBe('video');
    expect(isClipSel('v2')).toBe(true);
    expect(isClipSel('v9')).toBe(false);
  });

  it('deselect 移除單一多選影片時維持其餘選取並更新主選取', () => {
    setSelection({ kind: 'video', ids: ['v1', 'v2', 'v3'], primary: 'v3' });
    deselect('video', 'v3');
    expect(State.selectedClipIds).toEqual(['v1', 'v2']);
    expect(State.selectedClipId).toBe('v2');

    deselect('video');
    expect(State.selectedClipIds).toEqual([]);
    expect(State.selectedClipId).toBeNull();
  });

  it('pruneSelection 會在片段移除後修剪 selectedClipIds 與 selectedClipId', () => {
    setSelection({ kind: 'video', ids: ['v1', 'v2', 'v3'], primary: 'v2' });
    State.clips = State.clips.filter(c => c.id !== 'v2');
    pruneSelection();
    expect(State.selectedClipIds).toEqual(['v1', 'v3']);
    expect(State.selectedClipId).toBe('v3');
  });
});

describe('planClipGroupGesturePreview — 僅移選取 vs 連鎖移動（波紋）', () => {
  const fps = 24;
  const frameStep = 1 / fps;
  const snapFrame = t => snapTimeToFrame(t, fps);

  it('僅移選取模式（ripple=false）：只移動選取的多個片段，後方片段保持原位並可跨軌', () => {
    const selected = [
      { id: 'v1', offset: 2, in: 0, out: 3, speed: 1, vtrack: 0 },
      { id: 'v2', offset: 6, in: 0, out: 2, speed: 1, vtrack: 0 },
    ];
    const followers = [
      { id: 'v3', offset: 10, in: 0, out: 4, speed: 1, vtrack: 0 },
    ];

    const plan = planClipGroupGesturePreview({
      selected,
      followers,
      deltaTime: -1,
      targetTrackDelta: 1,
      videoTrackCount: 2,
      lockedTracks: [false, false],
      ripple: false,
      snapFrame,
      frameStep,
    });

    const byId = new Map(plan.items.map(it => [it.id, it]));
    expect(byId.get('v1')).toMatchObject({ offset: 1, vtrack: 1 });
    expect(byId.get('v2')).toMatchObject({ offset: 5, vtrack: 1 });
    expect(byId.get('v3')).toMatchObject({ offset: 10, vtrack: 0 });
    expect(plan.trackDelta).toBe(1);
    expect(plan.ripple).toBe(false);
  });

  it('連鎖移動模式（ripple=true）：往後與往前移動時，同軌後面片段同步移動且不可跨軌', () => {
    const selected = [
      { id: 'v2', offset: 10, in: 0, out: 5, speed: 1, vtrack: 0 },
    ];
    const followers = [
      { id: 'v3', offset: 16, in: 0, out: 4, speed: 1, vtrack: 0 },
      { id: 'v4', offset: 22, in: 0, out: 3, speed: 1, vtrack: 0 },
    ];

    // 往後移動 +3s
    const forward = planClipGroupGesturePreview({
      selected,
      followers,
      deltaTime: 3,
      targetTrackDelta: 1,
      videoTrackCount: 2,
      lockedTracks: [false, false],
      ripple: true,
      rippleMinDelta: -5, // 前方片段結尾在 5s
      rippleMaxDelta: Infinity,
      snapFrame,
      frameStep,
    });
    const fMap = new Map(forward.items.map(it => [it.id, it]));
    expect(fMap.get('v2')).toMatchObject({ offset: 13, vtrack: 0 });
    expect(fMap.get('v3')).toMatchObject({ offset: 19, vtrack: 0 });
    expect(fMap.get('v4')).toMatchObject({ offset: 25, vtrack: 0 });
    expect(forward.trackDelta).toBe(0);

    // 往前移動 -8s，受 rippleMinDelta=-5 限制，全部一起往前移動 5s（不撞前方片段）
    const backward = planClipGroupGesturePreview({
      selected,
      followers,
      deltaTime: -8,
      targetTrackDelta: 0,
      videoTrackCount: 2,
      lockedTracks: [false, false],
      ripple: true,
      rippleMinDelta: -5,
      rippleMaxDelta: Infinity,
      snapFrame,
      frameStep,
    });
    const bMap = new Map(backward.items.map(it => [it.id, it]));
    expect(bMap.get('v2').offset).toBeCloseTo(5, 6);
    expect(bMap.get('v3').offset).toBeCloseTo(11, 6);
    expect(bMap.get('v4').offset).toBeCloseTo(17, 6);
  });

  it('連鎖移動模式受後方鎖定片段的 rippleMaxDelta 阻擋', () => {
    const plan = planClipGroupGesturePreview({
      selected: [{ id: 'v1', offset: 0, in: 0, out: 4, speed: 1, vtrack: 0 }],
      followers: [{ id: 'v2', offset: 5, in: 0, out: 3, speed: 1, vtrack: 0 }],
      deltaTime: 10,
      ripple: true,
      rippleMinDelta: 0,
      rippleMaxDelta: 2, // 後方 10s 處有鎖定片段，最多右移 2s
      snapFrame,
      frameStep,
    });
    const map = new Map(plan.items.map(it => [it.id, it]));
    expect(map.get('v1').offset).toBeCloseTo(2, 6);
    expect(map.get('v2').offset).toBeCloseTo(7, 6);
  });

  it('拖曳中途由連鎖切換回僅移選取時，followers 自動回到原位', () => {
    const selected = [{ id: 'v1', offset: 4, in: 0, out: 2, speed: 1, vtrack: 0 }];
    const followers = [{ id: 'v2', offset: 8, in: 0, out: 2, speed: 1, vtrack: 0 }];
    const backToNormal = planClipGroupGesturePreview({
      selected,
      followers,
      deltaTime: 3,
      ripple: false,
      snapFrame,
      frameStep,
    });
    const map = new Map(backToNormal.items.map(it => [it.id, it]));
    expect(map.get('v1').offset).toBeCloseTo(7, 6);
    expect(map.get('v2').offset).toBeCloseTo(8, 6);
  });
});

describe('Seq 多段重疊解算與排除多個磁吸來源', () => {
  beforeEach(() => {
    State.videoTracks = [{ name: '視訊軌 1', visible: true, locked: false }];
    State.clips = [
      makeClip('a', 0, 4),
      makeClip('b', 4, 4),
      makeClip('c', 10, 4),
    ];
  });

  it('僅移選取多段移動發生重疊時，resolveOverlaps 將後面未選取片段往右推開', () => {
    // 同時選取 a, b 並往右移動 +4s -> a:4..8, b:8..12，撞到 c(10..14)
    State.clips[0].offset = 4;
    State.clips[1].offset = 8;
    expect(Seq.canResolveOverlaps([State.clips[0], State.clips[1]])).toBe(true);
    Seq.resolveOverlaps([State.clips[0], State.clips[1]]);
    expect(Seq.byId('a').offset).toBe(4);
    expect(Seq.byId('b').offset).toBe(8);
    expect(Seq.byId('c').offset).toBe(12);
  });

  it('若重疊推擠會移動已鎖定片段，canResolveOverlaps 回傳 false', () => {
    State.clips[2].locked = true;
    State.clips[0].offset = 4;
    State.clips[1].offset = 8;
    expect(Seq.canResolveOverlaps([State.clips[0], State.clips[1]])).toBe(false);
  });

  it('snapEdges 支援排除多個正在移動的片段 ID', () => {
    const edges = Seq.snapEdges(['a', 'b']);
    expect(edges).toEqual([10, 14]);
  });
});

describe('Backspace（Seq.closeGapLeft）套用僅移選取與連鎖移動', () => {
  beforeEach(() => {
    State.videoTracks = [
      { name: '視訊軌 1', visible: true, locked: false },
      { name: '視訊軌 2', visible: true, locked: false },
    ];
    State.clips = [
      makeClip('a', 0, 4, 0),   // 0..4
      makeClip('b', 7, 4, 0),   // 7..11（前方 3s 空白）
      makeClip('c', 12, 3, 0),  // 12..15
      makeClip('d', 18, 4, 0),  // 18..22
      makeClip('v2', 9, 4, 1),  // 另一軌 V2，不應被 V1 連動
    ];
  });

  it('僅移選取（ripple=false）：單選或多選往前貼齊時，後面未選取片段留在原位', () => {
    // 選取 b 與 c 關閉前方 3s 空白，d 應留在 18s
    const ok = Seq.closeGapLeft([Seq.byId('b'), Seq.byId('c')], { ripple: false });
    expect(ok).toBe(true);
    expect(Seq.byId('a').offset).toBe(0);
    expect(Seq.byId('b').offset).toBe(4);
    expect(Seq.byId('c').offset).toBe(9);
    expect(Seq.byId('d').offset).toBe(18);
    expect(Seq.byId('v2').offset).toBe(9);
  });

  it('僅移選取（ripple=false）：跳選中間夾有未選取片段時，各自貼齊前方且不壓過未選取片段', () => {
    // 選取 b(7..11) 與 d(18..22)，中間 c(12..15) 未選取
    const ok = Seq.closeGapLeft([Seq.byId('b'), Seq.byId('d')], { ripple: false });
    expect(ok).toBe(true);
    expect(Seq.byId('b').offset).toBe(4);   // 貼齊 a(0..4) 結尾
    expect(Seq.byId('c').offset).toBe(12);  // 未選取，留在原位
    expect(Seq.byId('d').offset).toBe(15);  // 貼齊 c(12..15) 結尾，不重疊
  });

  it('連鎖移動（ripple=true）：選取片段往前貼齊時，同軌後面所有未鎖定片段一起往前移（不動他軌）', () => {
    const ok = Seq.closeGapLeft([Seq.byId('b')], { ripple: true });
    expect(ok).toBe(true);
    expect(Seq.byId('a').offset).toBe(0);
    expect(Seq.byId('b').offset).toBe(4);   // -3s
    expect(Seq.byId('c').offset).toBe(9);   // -3s
    expect(Seq.byId('d').offset).toBe(15);  // -3s
    expect(Seq.byId('v2').offset).toBe(9);  // V2 不動
  });

  it('連鎖移動（ripple=true）：框選含 0s 首段時自動關閉第一個空白，且保護後方鎖定片段', () => {
    Seq.byId('d').locked = true;
    // 框選 a(0..4) 與 b(7..11)，a 已在 0s 無空白，應從 b 起往左連鎖 -3s，且鎖定的 d 留在 18s
    const ok = Seq.closeGapLeft([Seq.byId('a'), Seq.byId('b')], { ripple: true });
    expect(ok).toBe(true);
    expect(Seq.byId('a').offset).toBe(0);
    expect(Seq.byId('b').offset).toBe(4);
    expect(Seq.byId('c').offset).toBe(9);
    expect(Seq.byId('d').offset).toBe(18);
  });
});
