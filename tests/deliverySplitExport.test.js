import { describe, expect, it, vi } from 'vitest';
import { buildExportSnapshot } from '../src/delivery-job.js';
import { createDeliveryList, formatSplitDeliveryName } from '../src/delivery-list.js';
import { createDeliverySubmission, freezeExportSubmission } from '../src/delivery-submission.js';
import { planExportSegments, sliceFrozenSubmission } from '../src/export-job-engine.js';

function makeSegmentedProject() {
  // 模擬時間軸：6 個片段、3 個空白區間 -> 4 個非空白連續區塊
  // [0..10] (gap 10..16) [16..19 + 19..23] (gap 23..27) [27..36] (gap 36..40) [40..48 + 48..60]
  const clips = [
    { id: 'c1', name: '片段1', path: 'C:/master/trailer.mp4', audioSourceId: 'src1', in: 0, out: 10, offset: 0, vtrack: 0, speed: 1 },
    { id: 'c2', name: '片段2', path: 'C:/master/trailer.mp4', audioSourceId: 'src1', in: 15, out: 18, offset: 16, vtrack: 0, speed: 1 },
    { id: 'c3', name: '片段3', path: 'C:/master/trailer.mp4', audioSourceId: 'src1', in: 20, out: 24, offset: 19, vtrack: 0, speed: 1 },
    { id: 'c4', name: '片段4', path: 'C:/master/trailer.mp4', audioSourceId: 'src1', in: 30, out: 39, offset: 27, vtrack: 0, speed: 1 },
    { id: 'c5', name: '片段5', path: 'C:/master/trailer.mp4', audioSourceId: 'src1', in: 40, out: 48, offset: 40, vtrack: 0, speed: 1 },
    { id: 'c6', name: '片段6', path: 'C:/master/trailer.mp4', audioSourceId: 'src1', in: 48, out: 60, offset: 48, vtrack: 0, speed: 1 },
  ];
  const audioProject = {
    mode: 'auto',
    buses: [{ id: 'ab1', name: '音訊軌 1', visible: true, muted: false, solo: false, volume: 1 }],
    sourceMaps: {
      src1: { channels: [{ sourceStream: 0, sourceChannel: 0, busIds: ['ab1'], gain: 1, enabled: true }] },
    },
    exportLayout: {
      streams: [{ id: 'out1', layout: 'mono', busIds: ['ab1'] }],
    },
  };
  const state = {
    clips,
    videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
    audioProject,
    externalAudioState: [],
    exportIn: null,
    exportOut: null,
  };
  const snapshot = buildExportSnapshot({ state, mediaTracks: [], sequenceEnd: 60 });
  return freezeExportSubmission(snapshot, {
    mediaName: 'V_100%小狼人_預告.mp4',
    fps: 24,
    dropFrame: false,
    canvasW: 1920,
    canvasH: 1080,
    audioProject,
    defaultAudioLayout: audioProject.exportLayout,
    tracks: [{ name: '中文字幕', visible: true }],
    cues: [
      { id: 's1', start: 2, end: 5, track: 0, text: '第一段台詞' },
      { id: 's2', start: 17, end: 21, track: 0, text: '跨緊貼片段台詞' },
      { id: 's3', start: 50, end: 55, track: 0, text: '最後一段台詞' },
    ],
    notes: [
      { id: 'n1', time: 20, text: '第二組標記' },
    ],
  });
}

describe('分段匯出規劃與檔名編號', () => {
  it('formatSplitDeliveryName 自動補零並在副檔名前插入序號', () => {
    expect(formatSplitDeliveryName('ST_100%小狼人_24fps.mp4', 1, 4)).toBe('ST_100%小狼人_24fps_01.mp4');
    expect(formatSplitDeliveryName('ST_100%小狼人_24fps.mp4', 4, 4)).toBe('ST_100%小狼人_24fps_04.mp4');
    expect(formatSplitDeliveryName('clip.mov', 7, 120)).toBe('clip_007.mov');
    expect(formatSplitDeliveryName('無副檔名', 2, 5)).toBe('無副檔名_02');
  });

  it('clips 模式：將各個片段獨立切分為 6 段；gaps 模式：將空白區塊當作切割點合併為 4 段', () => {
    const project = makeSegmentedProject();

    const byClips = planExportSegments(project, 'clips');
    expect(byClips.map(s => [s.timelineStart, s.timelineEnd])).toEqual([
      [0, 10],
      [16, 19],
      [19, 23],
      [27, 36],
      [40, 48],
      [48, 60],
    ]);

    const byGaps = planExportSegments(project, 'gaps');
    expect(byGaps.map(s => [s.timelineStart, s.timelineEnd])).toEqual([
      [0, 10],
      [16, 23],
      [27, 36],
      [40, 60],
    ]);
  });

  it('sliceFrozenSubmission 將緊貼片段與音訊路由相對該區段起點精準歸零', () => {
    const project = makeSegmentedProject();
    const gapSegs = planExportSegments(project, 'gaps');
    // 第 2 個紅框區間 [16..23]，內含 c2(16..19) 與 c3(19..23)
    const sliced = sliceFrozenSubmission(project, gapSegs[1]);
    expect(sliced.timelineStart).toBe(16);
    expect(sliced.duration).toBe(7);
    expect(sliced.clips.map(c => ({ offset: c.offset, in: c.in, out: c.out }))).toEqual([
      { offset: 0, in: 15, out: 18 },
      { offset: 3, in: 20, out: 24 },
    ]);
    expect(sliced.audioPlan.buses[0].inputs.map(i => ({
      offset: i.offset, trimStart: i.trimStart, trimEnd: i.trimEnd,
    }))).toEqual([
      { offset: 0, trimStart: 15, trimEnd: 18 },
      { offset: 3, trimStart: 20, trimEnd: 24 },
    ]);
  });
});

describe('createDeliverySubmission 分段獨立送出佇列與重試', () => {
  it('依空白區塊切割匯出（gaps）：展開為 _01 ~ _04 四份獨立佇列工作，對齊各自時碼、字幕與書籤', async () => {
    const project = makeSegmentedProject();
    const gapSegs = planExportSegments(project, 'gaps');
    const list = createDeliveryList({
      projectTag: '100%小狼人',
      fps: 24,
      canvasW: 1920,
      canvasH: 1080,
      defaultAudioLayout: project.defaultAudioLayout,
      splitMode: 'gaps',
      segmentCount: gapSegs.length,
    });
    list.setName(0, '預告分段.mp4');
    list.setOutDir(0, 'D:/交付');
    list.setBurnTimecode(0, true);
    list.setChapterOptions(0, { chapterNotes: true });

    const desktop = {
      listDir: vi.fn(async () => []),
      beginDeliveryTargetRequest: vi.fn(async () => 'ticket-1'),
      prepareDeliveryTargets: vi.fn(async paths => ({ id: 'receipt-1', existing: [], paths })),
      releaseDeliveryTargets: vi.fn(async () => true),
      finishDeliveryTargetRequest: vi.fn(async () => true),
      exportVideo: vi.fn(async job => `job-${job.defaultName}`),
    };
    const submission = createDeliverySubmission({
      list,
      initialProject: project,
      readProject: () => project,
      isCurrent: () => true,
      desktop,
      confirmOverwrite: vi.fn(async () => true),
    });

    const res = await submission.submit();
    expect(res).toEqual({ status: 'submitted', accepted: 4, complete: true });
    expect(list.count()).toBe(0);

    expect(desktop.prepareDeliveryTargets.mock.calls[0][0]).toEqual([
      'D:/交付/預告分段_TC_01.mp4',
      'D:/交付/預告分段_TC_02.mp4',
      'D:/交付/預告分段_TC_03.mp4',
      'D:/交付/預告分段_TC_04.mp4',
    ]);

    const jobs = desktop.exportVideo.mock.calls.map(([j]) => j);
    expect(jobs.map(j => j.defaultName)).toEqual([
      '預告分段_TC_01.mp4',
      '預告分段_TC_02.mp4',
      '預告分段_TC_03.mp4',
      '預告分段_TC_04.mp4',
    ]);
    expect(jobs.map(j => j.duration)).toEqual([10, 7, 9, 20]);
    expect(jobs.map(j => j.timelineStartTimecode)).toEqual([
      '00:00:00:00',
      '00:00:16:00',
      '00:00:27:00',
      '00:00:40:00',
    ]);
    // 第 2 段 (16..23s) 應含「跨緊貼片段台詞」與 time=20->start=4 的備註章節，第 3 段 (27..36s) 無字幕
    expect(jobs[1].assText).toContain('跨緊貼片段台詞');
    expect(jobs[1].assText).not.toContain('第一段台詞');
    expect(jobs[1].chapters).toEqual([
      { start: 0, end: 4, title: '影片開始' },
      { start: 4, end: 7, title: '備註：第二組標記', kind: 'note' },
    ]);
    expect(jobs[2].assText).toBeNull();
  });

  it('將各個片段獨立匯出（clips）：中途失敗時保留該列，重試只補送剩餘未完成分段', async () => {
    const project = makeSegmentedProject();
    const clipSegs = planExportSegments(project, 'clips');
    const list = createDeliveryList({
      projectTag: '100%小狼人',
      fps: 24,
      canvasW: 1920,
      canvasH: 1080,
      defaultAudioLayout: project.defaultAudioLayout,
      splitMode: 'clips',
      segmentCount: clipSegs.length,
    });
    list.setName(0, '單段.mp4');
    list.setOutDir(0, 'D:/交付');

    let callCount = 0;
    const desktop = {
      listDir: vi.fn(async () => []),
      exportVideo: vi.fn(async job => {
        callCount++;
        if (callCount === 3) throw new Error('第三段暫時失敗');
        return `job-${job.defaultName}`;
      }),
    };
    const submission = createDeliverySubmission({
      list,
      initialProject: project,
      readProject: () => project,
      isCurrent: () => true,
      desktop,
      confirmOverwrite: vi.fn(async () => true),
    });

    const first = await submission.submit();
    expect(first).toMatchObject({ status: 'failed', accepted: 2 });
    expect(list.count()).toBe(1);

    const second = await submission.submit();
    expect(second).toEqual({ status: 'submitted', accepted: 4, complete: true });
    expect(list.count()).toBe(0);
    // 總共呼叫 2(成功) + 1(失敗) + 4(補送 3~6) = 7 次，不重複排入 _01 與 _02
    expect(desktop.exportVideo.mock.calls.map(([j]) => j.defaultName)).toEqual([
      '單段_01.mp4',
      '單段_02.mp4',
      '單段_03.mp4',
      '單段_03.mp4',
      '單段_04.mp4',
      '單段_05.mp4',
      '單段_06.mp4',
    ]);
  });
});
