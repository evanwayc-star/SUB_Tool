// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createFile } from 'mp4box';

const ROOT = process.cwd().replace(/\\/g, '/');

let StateModule, State, History, Seq, Media, MediaPlaybackRuntime, createMediaIntakeJobs;
let Wave, crossfadeWithPrev, Timeline, updateTimelineTrack, WCPreview, getPlayerAdapter;
let demuxIndex, SampleReader, sourceFrameWindow, clearSourceFrameIndexes;
let createReverseShuttleSession, getAdjacentCue, getCueInMinusFrames;
let encoreParts, snapTimeToFrame, on, clipSourceFingerprint;

const clickModalButton = label => {
  const btn = [...document.querySelectorAll('#modalFoot button, dialog.confirmation-dialog button')]
    .find(el => el.textContent.trim() === label);
  btn?.click();
  return btn;
};

const capturedRulerLabels = [];
let captureRuler = false;
const desk = { isDesktop: true };

beforeAll(async () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() { return this.textContent; },
    set(v) { this.textContent = v; },
  });
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get() { return this.getAttribute('contenteditable') === 'true'; },
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  HTMLMediaElement.prototype.play = vi.fn(async () => {});
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal ||= function () { this.open = true; };
    HTMLDialogElement.prototype.close ||= function () {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    };
  }
  HTMLCanvasElement.prototype.getContext = function () {
    const canvas = this;
    return new Proxy({
      measureText: () => ({ width: 12 }),
      createLinearGradient: () => ({ addColorStop() {} }),
      fillText: (text, x, y) => {
        if (captureRuler && canvas.id === 'rulerCanvas') {
          capturedRulerLabels.push({ text: String(text), x: Number(x), y: Number(y) });
        }
      },
    }, {
      get: (target, key) => target[key] || (() => {}),
      set: (target, key, value) => { target[key] = value; return true; },
    });
  };
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:batch-c-' + Math.random().toString(36).slice(2)),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });

  Object.defineProperty(window, 'subtool', { configurable: true, writable: true, value: desk });

  StateModule = await import('../src/state.js');
  ({ State } = StateModule);
  ({ History } = await import('../src/history.js'));
  ({ on } = await import('../src/events.js'));
  on('history:record', label => History.record(label));
  ({ Seq } = await import('../src/sequence.js'));
  ({ Media } = await import('../src/media.js'));
  ({ MediaPlaybackRuntime } = await import('../src/media-playback-runtime.js'));
  ({ createMediaIntakeJobs } = await import('../src/media-intake-jobs.js'));
  ({ Wave } = await import('../src/waveform-decoder.js'));
  ({ crossfadeWithPrev } = await import('../src/clip-model.js'));
  Timeline = await import('../src/timeline-renderer.js');
  ({ updateTimelineTrack } = await import('../src/timeline-edit-transaction.js'));
  ({ WCPreview } = await import('../src/decode/player.js'));
  ({ getPlayerAdapter } = await import('../src/media-player-adapter.js'));
  ({ demuxIndex, SampleReader } = await import('../src/decode/demux.js'));
  ({ sourceFrameWindow, clearSourceFrameIndexes } = await import('../src/decode/source-frame-index.js'));
  ({
    createReverseShuttleSession,
    getAdjacentCue,
    getCueInMinusFrames,
  } = await import('../src/transport-controller.js'));
  ({ encoreParts, snapTimeToFrame } = await import('../src/time.js'));
  ({ clipSourceFingerprint } = await import('../src/media-intake-engine.js'));
  const UI = await import('../src/ui.js');
  const ProjectModule = await import('../src/project.js');
  const saving = ProjectModule.ensureProjectSaved();
  if (document.getElementById('modalBg')?.classList.contains('show')) {
    clickModalButton('稍後再說');
  }
  await saving;
  UI.closeModal();
});

beforeEach(() => {
  captureRuler = false;
  capturedRulerLabels.length = 0;
  clearSourceFrameIndexes();
  WCPreview.disposeAll();
  Media.reset();
  for (const key of Object.keys(desk)) {
    if (key !== 'isDesktop') delete desk[key];
  }
  Object.assign(State, {
    fps: 25,
    dropFrame: false,
    duration: 10,
    overwriteMode: false,
    overwriteKeep: false,
    clipRippleMove: false,
    vtracksCollapsed: false,
    timelineTrackFilter: 'all',
    pxPerSec: 80,
    viewStart: 0,
    cues: [],
    notes: [],
    clips: [],
    tracks: [
      { ...StateModule.newTrack('軌道 1'), height: 44 },
      { ...StateModule.newTrack('軌道 2'), height: 44 },
    ],
    trackCount: 2,
    videoTracks: [
      { ...StateModule.newVideoTrack('視訊軌 1'), height: 44 },
      { ...StateModule.newVideoTrack('視訊軌 2'), height: 44 },
    ],
    externalAudioState: [],
  });
  StateModule.deselect();
  History.reset();
});

afterEach(() => {
  captureRuler = false;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

afterAll(() => {
  Media.reset();
  WCPreview.disposeAll();
});

function setupTimelineGeometry({ width = 800, height = 520, pxPerSec = 80, viewStart = 0 } = {}) {
  const layer = document.getElementById('tlLayer');
  const scroll = document.getElementById('tlScroll');
  const vtracks = document.getElementById('tlVtracks');
  const atracks = document.getElementById('tlAtracks');
  const tracks = document.getElementById('tlTracks');
  const wrap = document.getElementById('videoWrap') || document.getElementById('previewCanvas')?.parentElement;
  for (const el of [layer, scroll]) {
    if (!el) continue;
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: height, width, height });
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: height });
    el.scrollLeft = viewStart * pxPerSec;
  }
  if (wrap) {
    Object.defineProperty(wrap, 'clientWidth', { configurable: true, value: 640 });
    Object.defineProperty(wrap, 'clientHeight', { configurable: true, value: 360 });
  }
  State.pxPerSec = pxPerSec;
  State.viewStart = viewStart;
  Timeline.drawTimeline();

  const vH = State.vtracksCollapsed
    ? 0
    : State.videoTracks.reduce((sum, t) => sum + (Number(t?.height) || 44), 0);
  const aTop = 36 + vH;
  const aH = Math.max(48, atracks?.querySelectorAll('.audio-project-row').length * 48 || 48);
  const sTop = Number.parseFloat(tracks?.style.top) || (aTop + aH);
  if (vtracks) {
    vtracks.getBoundingClientRect = () => ({ left: 0, top: 36, right: width, bottom: 36 + vH, width, height: vH });
  }
  if (atracks) {
    atracks.getBoundingClientRect = () => ({ left: 0, top: aTop, right: width, bottom: aTop + aH, width, height: aH });
  }
  if (tracks) {
    const sH = State.tracks.reduce((sum, t) => sum + (Number(t?.height) || 44), 0);
    tracks.getBoundingClientRect = () => ({ left: 0, top: sTop, right: width, bottom: sTop + sH, width, height: sH });
    tracks.scrollTop = 0;
  }
  return { vTop: 36, vH, aTop, aH, sTop };
}

function isoBox(type, ...payloads) {
  const size = 8 + payloads.reduce((sum, p) => sum + p.length, 0);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(size, 0);
  header.write(type, 4, 4, 'latin1');
  return Buffer.concat([header, ...payloads]);
}

function isoFullBox(type, version, flags, ...payloads) {
  const vf = Buffer.alloc(4);
  vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
  return isoBox(type, vf, ...payloads);
}

/**
 * Build a spec-compliant empty_moov Fragmented MP4 (ftyp + moov/mvex/trex + multiple moof/mdat fragments)
 * with B-frame signed composition offsets, sync/non-sync sample flags, and optional virtual mdat padding.
 */
function buildEmptyMoovFmp4Fixture({ virtualGapBytes = 0 } = {}) {
  const initFile = createFile();
  initFile.init({ brands: ['isom', 'iso6', 'mp42'], timescale: 1000, duration: 0 });
  const avcC = Uint8Array.from([
    1, 0x42, 0xc0, 0x1e, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0xc0, 0x1e, 1, 0, 2, 0x68, 0xce,
  ]).buffer;
  initFile.addTrack({
    id: 1, type: 'avc1', hdlr: 'vide', width: 320, height: 180,
    timescale: 24000, duration: 0, media_duration: 0,
    avcDecoderConfigRecord: avcC,
  });
  initFile.addTrack({
    id: 2, type: 'mp4a', hdlr: 'soun', channel_count: 2, samplesize: 16,
    samplerate: 48000 << 16, timescale: 48000, duration: 0, media_duration: 0,
  });
  if (initFile.moov?.mvex?.trexs) {
    for (const trex of initFile.moov.mvex.trexs) {
      trex.default_sample_description_index = 1;
      trex.default_sample_duration = trex.track_id === 1 ? 1001 : 1024;
      trex.default_sample_size = 0;
      trex.default_sample_flags = trex.track_id === 1 ? 0x00010000 : 0x02000000;
    }
  }
  const initBuf = Buffer.from(initFile.getBuffer().buffer);

  // 3 fragments, 6 video frames total (with B-frame CTS offsets) + audio fragments
  const fragmentSpecs = [
    {
      seq: 1,
      videoDecodeStart: 0n,
      videoSamples: [
        { duration: 1001, flags: 0x02000000, cto: 0, payload: Buffer.from([0x00, 0x00, 0x00, 0x04, 0x65, 0x11, 0x22, 0x33]) },
        { duration: 1001, flags: 0x00010000, cto: 1001, payload: Buffer.from([0x00, 0x00, 0x00, 0x03, 0x41, 0x44, 0x55]) },
        { duration: 1001, flags: 0x00010000, cto: -1001, payload: Buffer.from([0x00, 0x00, 0x00, 0x02, 0x01, 0x66]) },
      ],
      audioDecodeStart: 0n,
      audioPayloads: [Buffer.from([0xde, 0xad, 0xbe, 0xef]), Buffer.from([0xca, 0xfe, 0xba, 0xbe])],
    },
    {
      seq: 2,
      videoDecodeStart: 3003n,
      videoSamples: [
        { duration: 1001, flags: 0x02000000, cto: 0, payload: Buffer.from([0x00, 0x00, 0x00, 0x05, 0x65, 0x77, 0x88, 0x99, 0xaa]) },
        { duration: 1001, flags: 0x00010000, cto: 0, payload: Buffer.from([0x00, 0x00, 0x00, 0x03, 0x41, 0xbb, 0xcc]) },
      ],
      audioDecodeStart: 2048n,
      audioPayloads: [Buffer.from([0x10, 0x20, 0x30, 0x40])],
    },
    {
      seq: 3,
      videoDecodeStart: 5005n,
      videoSamples: [
        { duration: 1001, flags: 0x02000000, cto: 0, payload: Buffer.from([0x00, 0x00, 0x00, 0x04, 0x65, 0xdd, 0xee, 0xff]) },
      ],
      audioDecodeStart: 3072n,
      audioPayloads: [Buffer.from([0x55, 0x66, 0x77, 0x88])],
    },
  ];

  const segments = [{ offset: 0, bytes: initBuf }];
  let cursor = initBuf.length;
  const expectedPayloads = [];

  for (const frag of fragmentSpecs) {
    const mfhdBody = Buffer.alloc(4);
    mfhdBody.writeUInt32BE(frag.seq, 0);
    const mfhd = isoFullBox('mfhd', 0, 0, mfhdBody);

    const buildVTrun = dataOffset => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(frag.videoSamples.length, 0);
      head.writeInt32BE(dataOffset, 4);
      const rows = Buffer.alloc(frag.videoSamples.length * 16);
      frag.videoSamples.forEach((s, idx) => {
        const base = idx * 16;
        rows.writeUInt32BE(s.duration, base);
        rows.writeUInt32BE(s.payload.length, base + 4);
        rows.writeUInt32BE(s.flags, base + 8);
        rows.writeInt32BE(s.cto, base + 12);
      });
      // trun v1: data-offset(0x1) | duration(0x100) | size(0x200) | flags(0x400) | signed-cto(0x800)
      return isoFullBox('trun', 1, 0x000f01, head, rows);
    };

    const buildATrun = dataOffset => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(frag.audioPayloads.length, 0);
      head.writeInt32BE(dataOffset, 4);
      const rows = Buffer.alloc(frag.audioPayloads.length * 4);
      frag.audioPayloads.forEach((p, idx) => rows.writeUInt32BE(p.length, idx * 4));
      return isoFullBox('trun', 0, 0x000201, head, rows);
    };

    const vTfhdBody = Buffer.alloc(4);
    vTfhdBody.writeUInt32BE(1, 0);
    // default-base-is-moof (0x020000)
    const vTfhd = isoFullBox('tfhd', 0, 0x020000, vTfhdBody);
    const vTfdtBody = Buffer.alloc(8);
    vTfdtBody.writeBigUInt64BE(frag.videoDecodeStart, 0);
    const vTfdt = isoFullBox('tfdt', 1, 0, vTfdtBody);

    const aTfhdBody = Buffer.alloc(4);
    aTfhdBody.writeUInt32BE(2, 0);
    const aTfhd = isoFullBox('tfhd', 0, 0x020000, aTfhdBody);
    const aTfdtBody = Buffer.alloc(8);
    aTfdtBody.writeBigUInt64BE(frag.audioDecodeStart, 0);
    const aTfdt = isoFullBox('tfdt', 1, 0, aTfdtBody);

    const dummyMoof = isoBox(
      'moof',
      mfhd,
      isoBox('traf', vTfhd, vTfdt, buildVTrun(0)),
      isoBox('traf', aTfhd, aTfdt, buildATrun(0)),
    );
    const moofSize = dummyMoof.length;
    const vBytes = Buffer.concat(frag.videoSamples.map(s => s.payload));
    const aBytes = Buffer.concat(frag.audioPayloads);
    const vDataOffset = moofSize + 8; // 8-byte mdat header
    const aDataOffset = vDataOffset + vBytes.length;

    const moof = isoBox(
      'moof',
      mfhd,
      isoBox('traf', vTfhd, vTfdt, buildVTrun(vDataOffset)),
      isoBox('traf', aTfhd, aTfdt, buildATrun(aDataOffset)),
    );

    const mdatHeader = Buffer.alloc(8);
    const mdatTotalSize = 8 + vBytes.length + aBytes.length + virtualGapBytes;
    mdatHeader.writeUInt32BE(mdatTotalSize, 0);
    mdatHeader.write('mdat', 4, 4, 'latin1');

    let sampleRel = 0;
    for (const s of frag.videoSamples) {
      expectedPayloads.push({
        offset: cursor + vDataOffset + sampleRel,
        bytes: s.payload,
      });
      sampleRel += s.payload.length;
    }

    const headChunk = Buffer.concat([moof, mdatHeader, vBytes, aBytes]);
    segments.push({ offset: cursor, bytes: headChunk });
    cursor += moof.length + mdatTotalSize;
  }

  const totalSize = cursor;
  const readRange = (start, endExclusive) => {
    const clampedEnd = Math.min(totalSize, Math.max(start, endExclusive));
    const out = Buffer.alloc(clampedEnd - start);
    for (const seg of segments) {
      const segStart = seg.offset;
      const segEnd = seg.offset + seg.bytes.length;
      if (segEnd <= start || segStart >= clampedEnd) continue;
      const from = Math.max(start, segStart);
      const to = Math.min(clampedEnd, segEnd);
      seg.bytes.copy(out, from - start, from - segStart, to - segStart);
    }
    return out;
  };

  return { totalSize, readRange, expectedPayloads };
}

describe('Batch C deep audit regressions', () => {
  describe('[H-6] 無影片虛擬時間軸統一判定與片尾自動停止', () => {
    it('刪除最後視訊段後（無外音，僅剩靜態圖片或純字幕）seek/play/pause/setRate 一律走虛擬時鐘且不觸碰殘留 <video>/mpv，重新載入主片後恢復', async () => {
      const video = document.getElementById('video');
      video.setAttribute('src', 'blob:stale-mother-video');
      Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 4.25 });

      const vClip = Seq.add({
        id: 'vid-last', name: 'old.mp4', path: '/old.mp4', dur: 10, in: 0, out: 10, offset: 0, vtrack: 0, primary: true,
      });
      Seq.add({
        id: 'img-only', type: 'image', name: 'card.png', path: '/card.png', web: { url: 'blob:card' },
        dur: 36000, in: 0, out: 6, offset: 0, vtrack: 1,
      });
      Media.activeClipId = vClip.id;
      // 加入殘留 buffer track，確認 setRate 不會在虛擬時間軸誤啟動已移除影片的 buffer 音訊
      Media.tracks.push({ id: 'buf-0', kind: 'buffer', source: 'video', muted: false, volume: 1 });

      // 刪除最後一段視訊片段並經 restoreSequenceEditState 進入無影片虛擬時間軸
      Seq.remove(vClip.id);
      Seq.recomputeDuration();
      expect(Media.seqOn()).toBe(false);
      expect(Media.audioOnlyTimeline()).toBe(false);
      await Media.restoreSequenceEditState(2.0);

      expect(Media.vTime()).toBe(2.0);
      expect(Media.displayTime()).toBe(2.0);
      expect(Media.tlTime()).toBe(2.0);

      const adapter = getPlayerAdapter();
      const seekElSpy = vi.spyOn(adapter, 'seekElement');
      const seekMpvSpy = vi.spyOn(adapter, 'seek');
      const rateSpy = vi.spyOn(adapter, 'rate');
      const videoPlaySpy = vi.spyOn(video, 'play');
      const startBufSpy = vi.spyOn(Media, 'startBufferSources');

      let nowMs = 10_000;
      vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

      const seekRes = await Media.seek(1.2);
      expect(seekRes).toMatchObject({ status: 'presented', presentedTime: 1.2 });
      expect(seekElSpy).not.toHaveBeenCalled();
      expect(seekMpvSpy).not.toHaveBeenCalled();
      expect(Media.displayTime()).toBeCloseTo(1.2, 6);

      Media.play();
      expect(Media.playing).toBe(true);
      expect(videoPlaySpy).not.toHaveBeenCalled();

      // 1x 前進 0.5 秒 -> 1.7s
      nowMs += 500;
      expect(Media.vTime()).toBeCloseTo(1.7, 5);
      expect(Media.tlTime()).toBeCloseTo(1.7, 5);
      expect(Media.displayTime()).toBeCloseTo(1.7, 5);

      // 切換 2x 倍速再前進 0.4 秒 -> 1.7 + 0.8 = 2.5s，且不觸發 buffer 重啟或 mpv rate
      rateSpy.mockClear();
      Media.setRate(2);
      expect(startBufSpy).not.toHaveBeenCalled();
      expect(rateSpy).not.toHaveBeenCalled();
      nowMs += 400;
      expect(Media.tlTime()).toBeCloseTo(2.5, 5);

      // 暫停吸附格網（25fps -> 2.52s），不呼叫殘留載體 seek
      nowMs += 9; // 2.5 + 0.018 = 2.518 -> snaps to 2.52
      Media.pause();
      expect(Media.playing).toBe(false);
      expect(Media.displayTime()).toBeCloseTo(2.52, 6);
      expect(seekElSpy).not.toHaveBeenCalled();
      expect(seekMpvSpy).not.toHaveBeenCalled();

      // 重新載入新視訊主片後，虛擬旗標重設，恢復視訊序列模式
      Media.setRate(1);
      const primary = Media._registerPrimary({ name: 'new.mp4', path: '/new.mp4', dur: 12, fps: 25 });
      expect(primary).toBeTruthy();
      expect(Media.seqOn()).toBe(true);
    });

    it.each(['image-only', 'subtitle-only'])('MediaPlaybackRuntime.tick 在 %s 無影片虛擬時間軸抵達片尾時自動 pause 並 seek 至 State.duration', kind => {
      State.clips = kind === 'image-only'
        ? [{ id: 'img-1', type: 'image', name: 'still.png', dur: 36000, in: 0, out: 5, offset: 0, vtrack: 0 }]
        : [];
      State.duration = 5;
      let currentTime = 4.5;
      const pause = vi.fn(() => { mockMedia.playing = false; });
      const seek = vi.fn();
      const mockMedia = {
        playing: true,
        _seqSwitching: false,
        _nativeReverse: false,
        presenterClockMoving: () => mockMedia.playing,
        capturePlaybackTargetOwnership: () => () => true,
        tlTime: () => currentTime,
        vTime: () => currentTime,
        seqOn: () => State.clips.some(c => c.type !== 'image'),
        audioOnlyTimeline: () => false,
        tracks: [],
        externalAudioSources: [],
        externalAudio: { activeKey: () => '', sourceTime: () => null },
        pause,
        seek,
      };
      const runtime = new MediaPlaybackRuntime(mockMedia);

      runtime.tick();
      expect(pause).not.toHaveBeenCalled();

      currentTime = 4.985;
      runtime.tick();
      expect(pause).toHaveBeenCalledTimes(1);
      expect(seek).toHaveBeenCalledWith(5);
    });
  });

  describe('[H-7] streamIngest 直播串流禁止整檔 fetch 與 empty_moov fMP4 分段 sample 解析', () => {
    it.each([
      { label: 'clip.previewKind=stream', url: 'http://127.0.0.1:41234/media/ growing.mp4', clip: { id: 's1', previewKind: 'stream' } },
      { label: 'live /l-<id> stream URL', url: 'http://127.0.0.1:41234/l-live99', clip: { id: 's2' } },
    ])('WCPreview 對成長中直播串流（$label）在 demuxIndex 失敗時絕不退回整檔無 Range fetch', async ({ url, clip }) => {
      let nonRangeFetches = 0;
      let rangeFetches = 0;
      vi.stubGlobal('fetch', vi.fn(async (_reqUrl, init = {}) => {
        const range = init?.headers?.Range || init?.headers?.range;
        if (!range) {
          nonRangeFetches++;
          throw new Error('LIVE_WHOLE_FILE_FETCH_FORBIDDEN');
        }
        rangeFetches++;
        return new Response(new Uint8Array(1024), {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-1023/*' },
        });
      }));

      const stream = WCPreview._sourceFor(url, `${url}#0`, clip);
      await stream.load();
      expect(rangeFetches).toBeGreaterThan(0);
      expect(nonRangeFetches).toBe(0);
      expect(stream.state).toBe('failed');
    });

    it('empty_moov Fragmented MP4（含 B-frame signed CTO 與多段 moof/mdat）有界掃描建立完整索引，與 mp4box 全檔解出 100% 一致且支援 SampleReader / sourceFrameWindow', async () => {
      // 驗證緊湊版與 mp4box 原生 extraction oracle 完全一致
      const compact = buildEmptyMoovFmp4Fixture({ virtualGapBytes: 0 });
      const fullBytes = compact.readRange(0, compact.totalSize);
      const oracleSamples = await new Promise((resolve, reject) => {
        const mp4 = createFile();
        const out = [];
        mp4.onError = reject;
        mp4.onReady = info => {
          const vt = info.videoTracks[0];
          mp4.setExtractionOptions(vt.id, null, { nbSamples: 64 });
          mp4.start();
        };
        mp4.onSamples = (_id, _user, samples) => out.push(...samples);
        const ab = fullBytes.buffer.slice(fullBytes.byteOffset, fullBytes.byteOffset + fullBytes.byteLength);
        ab.fileStart = 0;
        mp4.appendBuffer(ab);
        mp4.flush();
        resolve(out);
      });
      expect(oracleSamples).toHaveLength(6);

      // 以 16 MiB 虛擬 mdat 間隔驗證 Range 分段掃描會跳過 mdat payload 而非整檔下載
      const huge = buildEmptyMoovFmp4Fixture({ virtualGapBytes: 8 * 1024 * 1024 });
      let bytesTransferred = 0;
      vi.stubGlobal('fetch', vi.fn(async (_url, init = {}) => {
        const m = /^bytes=(\d+)-(\d+)$/.exec(init?.headers?.Range || '');
        if (!m) throw new Error('Expected Range header');
        const start = Number(m[1]);
        const endEx = Math.min(huge.totalSize, Number(m[2]) + 1);
        const slice = huge.readRange(start, endEx);
        bytesTransferred += slice.length;
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${endEx - 1}/${huge.totalSize}`,
          },
        });
      }));

      const url = 'http://127.0.0.1:45555/cache/proxy.mp4';
      const indexed = await demuxIndex(url);
      expect(bytesTransferred).toBeLessThan(512 * 1024);
      expect(indexed.index).toHaveLength(6);
      expect(indexed.info.nbSamples).toBe(6);
      expect(indexed.info.audioPresentationTimestampOffsets).toHaveLength(1);

      for (let i = 0; i < oracleSamples.length; i++) {
        const s = oracleSamples[i];
        expect(indexed.index[i]).toMatchObject({
          type: s.is_sync ? 'key' : 'delta',
          size: s.size,
          timestamp: Math.round((s.cts / 24000) * 1e6),
          duration: Math.round((s.duration / 24000) * 1e6),
          offset: huge.expectedPayloads[i].offset,
        });
      }

      // SampleReader 讀回真實 sample NAL 位元組與寫入值逐 byte 相符
      let resolveReady;
      const waitWindow = () => new Promise(r => { resolveReady = r; });
      const reader = new SampleReader(url, indexed.index, indexed.maxEnd, {
        onReady: () => resolveReady?.(),
      });
      for (let i = 0; i < indexed.index.length; i++) {
        if (!reader.data(i)) {
          const p = waitWindow();
          reader.ensure(i);
          await p;
        }
        const payload = reader.data(i);
        expect(payload).toBeTruthy();
        expect(Buffer.from(payload)).toEqual(huge.expectedPayloads[i].bytes);
      }
      reader.dispose();

      // sourceFrameWindow 可對重排後的 B-frame 時間窗精確命中每格 [start, end)
      const frame0 = await sourceFrameWindow(url, 0.01);
      const frame1 = await sourceFrameWindow(url, 1001 / 24000 + 0.005);
      const frame2 = await sourceFrameWindow(url, 2002 / 24000 + 0.005);
      expect(frame0.start).toBeCloseTo(0, 6);
      expect(frame0.end).toBeCloseTo(1001 / 24000, 5);
      expect(frame1.start).toBeCloseTo(1001 / 24000, 6);
      expect(frame2.start).toBeCloseTo(2002 / 24000, 6);
    });
  });

  describe('[H-8] 視訊軌顯隱切換／跨區跳轉時 Media 載體對齊、WCPreview mpv takeover 保護與 buses 欄位純淨', () => {
    it('mpvMode 下 Media.activeClip 尚未對齊 acts[0] 或切換中時 WCPreview 不提前隱藏畫布讓位', () => {
      setupTimelineGeometry();
      const c1 = Seq.add({ id: 'v1-old', name: 'old.mp4', path: '/old.mp4', proxyUrl: 'http://127.0.0.1:9/p1.mp4', dur: 10, in: 0, out: 5, offset: 0, vtrack: 0 });
      const c2 = Seq.add({ id: 'v2-top', name: 'top.mp4', path: '/top.mp4', proxyUrl: 'http://127.0.0.1:9/p2.mp4', dur: 10, in: 0, out: 5, offset: 0, vtrack: 1 });
      vi.spyOn(Media, 'mpvMode', 'get').mockReturnValue(true);
      Media.activeClipId = c1.id;
      vi.spyOn(Media, 'displayTime').mockReturnValue(1.0);
      WCPreview.enabled = true;
      const decodedFrame = {
        timestamp: 1_000_000,
        duration: 40_000,
        displayWidth: 640,
        displayHeight: 360,
        close() {},
      };
      vi.spyOn(WCPreview, '_sourceFor').mockReturnValue({
        state: 'ready',
        request: () => decodedFrame,
        frameDuration: () => 40_000,
        readFailure: false,
      });

      // activeClip 為 c1，但頂層可見 acts[0]（單段滿版場景：隱藏 V1 只留 V2）為 c2 -> 不可走 directPresenter 讓回舊 mpv
      State.videoTracks[0].visible = false;
      WCPreview.tick();
      expect(WCPreview.mode).toBe('wc');
      expect(Media.webCodecsTakeover()).toBe(true);

      // 當 Media.activeClip 已對齊 c2，但 sequenceSwitching 為 true 時，仍不可提前讓回
      Media.activeClipId = c2.id;
      Media._seqSwitching = true;
      WCPreview.tick();
      expect(WCPreview.mode).not.toBe('mpv');
      expect(Media.webCodecsTakeover()).toBe(true);

      // 對齊完成且非切換中 -> 安全交回 mpv directPresenter
      Media._seqSwitching = false;
      WCPreview.tick();
      expect(WCPreview.mode).toBe('mpv');
      expect(Media.webCodecsTakeover()).toBe(false);
    });

    it('updateTimelineTrack 隱藏頂層視訊軌、toggleAllVisibility 與播放中 tick() 皆立即重對齊載體並刷新 mpv 字幕，且不污染 audioProject.buses', () => {
      const c1 = Seq.add({ id: 'base-v1', name: 'v1.mp4', path: '/v1.mp4', dur: 10, in: 0, out: 8, offset: 0, vtrack: 0 });
      const c2 = Seq.add({ id: 'over-v2', name: 'v2.mp4', path: '/v2.mp4', dur: 10, in: 0, out: 8, offset: 0, vtrack: 1 });
      Media.activeClipId = c2.id;
      vi.spyOn(Media, 'displayTime').mockReturnValue(2.0);
      const seekSpy = vi.spyOn(Media, 'seek').mockResolvedValue({ status: 'presented', targetTime: 2.0 });
      const mpvRefresh = vi.fn();
      let watchingMpvRefresh = true;
      on('mpv:refreshSubs', () => { if (watchingMpvRefresh) mpvRefresh(); });

      try {
        updateTimelineTrack({ kind: 'video', index: 1, field: 'visible', value: false });
        expect(State.videoTracks[1].visible).toBe(false);
        expect(seekSpy).toHaveBeenCalledWith(2.0, { resumePlayback: false });
        expect(mpvRefresh).toHaveBeenCalled();

        // 驗證 toggleAllVisibility / toggleAllLock 不會在 audioProject.buses 寫入 .visible / .locked
        State.audioProject = {
          version: 1,
          buses: [{ id: 'bus-main', name: 'Main L/R', channels: 2, muted: false, solo: false, volume: 1 }],
          sourceMaps: {},
          exportLayout: { mode: 'single', streams: [] },
        };
        seekSpy.mockClear();
        Timeline.toggleAllVisibility();
        expect('visible' in State.audioProject.buses[0]).toBe(false);
        expect(seekSpy).toHaveBeenCalled();

        Timeline.toggleAllLock();
        expect('locked' in State.audioProject.buses[0]).toBe(false);
        Timeline.toggleAllLock(); // unlock back

        // 驗證播放中 MediaPlaybackRuntime.tick() 若偵測 activeClip 所屬視訊軌被隱藏，立即切換至可見下層 c1
        State.videoTracks[0].visible = true;
        State.videoTracks[1].visible = false;
        const ensureClip = vi.fn();
        const enterGap = vi.fn();
        const runtime = new MediaPlaybackRuntime({
          playing: true,
          _seqSwitching: false,
          _nativeReverse: false,
          activeClipId: c2.id,
          presenterClockMoving: () => true,
          capturePlaybackTargetOwnership: () => () => true,
          tlTime: () => 2.0,
          vTime: () => 2.0,
          seqOn: () => true,
          inGap: () => false,
          _activeClip: () => c2,
          _ensureClip: ensureClip,
          _enterGap: enterGap,
          tracks: [],
          externalAudioSources: [],
          externalAudio: { activeKey: () => '', sourceTime: () => null },
        });
        runtime.tick();
        expect(ensureClip).toHaveBeenCalledWith(c1, 2.0, true);
      } finally {
        watchingMpvRefresh = false;
      }
    });
  });

  describe('[H-9] 音訊軌區水平拖曳影片原音區塊禁止跨視訊軌降回 V1', () => {
    it('於音訊區拖曳 V2 影片的原音區塊（或視訊軌折疊時）僅水平移動 offset，vtrack 維持 V2 不會掉回 V1', () => {
      vi.spyOn(Media, 'seek').mockResolvedValue({ status: 'presented' });
      Seq.add({ id: 'v1-bg', name: 'bg.mp4', path: '/bg.mp4', dur: 10, in: 0, out: 10, offset: 0, vtrack: 0, audioDetached: true });
      const v2Clip = Seq.add({
        id: 'v2- overlay', name: 'v2.mp4', path: '/v2.mp4', dur: 6, in: 0, out: 3, offset: 1, vtrack: 1,
        audioSourceId: 'src-v2', audioSrc: 'clip:v2',
      });
      const geom = setupTimelineGeometry({ pxPerSec: 80 });
      const audioBlock = document.querySelector(`.audio-clip-block[data-clip-id="${v2Clip.id}"]`);
      expect(audioBlock).toBeTruthy();

      const yInAudioLane = geom.aTop + 20;
      audioBlock.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, button: 0, clientX: 100, clientY: yInAudioLane,
      }));
      window.dispatchEvent(new MouseEvent('mousemove', {
        bubbles: true, cancelable: true, button: 0, clientX: 260, clientY: yInAudioLane + 30,
      }));
      window.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, cancelable: true, button: 0, clientX: 260, clientY: yInAudioLane + 30,
      }));

      expect(v2Clip.offset).toBeCloseTo(3.0, 5);
      expect(v2Clip.vtrack).toBe(1);
    });
  });

  describe('[M-11] 時間軸尺規 drawRuler 在 NTSC 各格率與 DF/NDF 零誤差對齊時碼秒', () => {
    it.each([
      { fps: 29.97, dropFrame: false, pxPerSec: 80, viewStart: 0, width: 2000 },
      { fps: 29.97, dropFrame: false, pxPerSec: 1.3, viewStart: 0, width: 1000 },
      { fps: 23.976, dropFrame: false, pxPerSec: 80, viewStart: 0, width: 2000 },
      { fps: 29.97, dropFrame: true, pxPerSec: 80, viewStart: 56, width: 960 },
      { fps: 29.97, dropFrame: true, pxPerSec: 1.3, viewStart: 0, width: 1050 },
      { fps: 59.94, dropFrame: true, pxPerSec: 80, viewStart: 56, width: 960 },
    ])('fps=$fps dropFrame=$dropFrame pxPerSec=$pxPerSec 下無重複秒標籤且每根主刻度精確落在該時碼秒起始有效格', ({
      fps, dropFrame, pxPerSec, viewStart, width,
    }) => {
      State.fps = fps;
      State.dropFrame = dropFrame;
      State.duration = 900;
      capturedRulerLabels.length = 0;
      captureRuler = true;
      setupTimelineGeometry({ width, pxPerSec, viewStart });
      captureRuler = false;

      expect(capturedRulerLabels.length).toBeGreaterThan(3);
      const texts = capturedRulerLabels.map(item => item.text);
      // 絕不出現重複秒標籤（例如兩個 16s）或 59s / 1:59 漂移標籤
      expect(new Set(texts).size).toBe(texts.length);
      if (pxPerSec < 2) {
        expect(texts).not.toContain('59s');
        expect(texts).not.toContain('1:59');
      }

      const dfFrames = dropFrame ? (Math.round(fps) === 60 ? 4 : 2) : 0;
      for (const { x } of capturedRulerLabels) {
        // fillText 以 x + 3 繪製於主刻度線右側 3px
        const t = State.viewStart + (x - 3) / State.pxPerSec;
        const parts = encoreParts(t, fps, dropFrame);
        const totalMin = parts.hh * 60 + parts.mm;
        const expectedFirstFrame = (dropFrame && parts.ss === 0 && totalMin % 10 !== 0) ? dfFrames : 0;
        expect(parts.ff).toBe(expectedFirstFrame);
      }
    });
  });

  describe('[M-12] 暫停狀態統一讀權威 Media.displayTime()', () => {
    it('暫停時原始播放器時鐘微幅漂移（tlTime !== displayTime）下，WCPreview.tick / previewState / previewFadeDarkness / _commitExternalAudioEdit 一律採用 displayTime', () => {
      setupTimelineGeometry();
      const clip = Seq.add({
        id: 'fade-clip', name: 'fade.mp4', path: '/fade.mp4', web: { url: 'blob:fade' },
        dur: 10, in: 0, out: 6, offset: 2.0, vtrack: 0, fadeIn: 1.0,
      });
      Media.activeClipId = clip.id;
      Media.playing = false;

      // 模擬暫停時 displayTime 已吸附於片段起點 2.0s，但底層原始時鐘微漂在 1.96s
      vi.spyOn(Media, 'displayTime').mockReturnValue(2.0);
      vi.spyOn(Media, 'tlTime').mockReturnValue(1.96);

      // 1) previewState 採用 displayTime() = 2.0 -> 命中 fade-clip（mpvMode 下 compositePreview 依 position=2.0 看到 fadeIn 需合成）
      vi.spyOn(Media, 'mpvMode', 'get').mockReturnValue(true);
      const pState = Media.previewState();
      expect(pState.position).toBe(2.0);
      expect(pState.compositePreview).toBe(true);
      vi.spyOn(Media, 'mpvMode', 'get').mockReturnValue(false);

      // 2) previewFadeDarkness 於 t = 2.0（fadeIn 起點 alpha = 0 -> darkness = 1）而非 1.96
      const darknessAtStart = Media.previewFadeDarkness();
      expect(darknessAtStart).toBeCloseTo(1.0, 5);
      Media.displayTime.mockReturnValue(2.5); // fadeIn 中點 alpha = 0.5 -> darkness = 0.5
      expect(Media.previewFadeDarkness()).toBeCloseTo(0.5, 5);

      // 3) _commitExternalAudioEdit 暫停分支對齊 displayTime() = 2.5（而非 tlTime = 1.96）
      const audioEl = document.createElement('audio');
      const asset = Media.createExternalAudioSource({
        name: 'vo.wav', duration: 10, offset: 2.0, in: 0, out: 6,
      });
      Media.tracks.push({ id: 'ext-tr', kind: 'element', source: asset.audioSrc, el: audioEl });
      const seekElementSpy = vi.spyOn(getPlayerAdapter(), 'seekElement').mockResolvedValue(true);
      Media._commitExternalAudioEdit(asset, '測試外音對齊');
      expect(seekElementSpy).toHaveBeenCalledWith(audioEl, 0.5);

      // 4) WCPreview.tick() 以 displayTime() = 2.5 查詢 clipsAt 並請求 0.5s = 500_000us 來源畫格
      const requestedUs = [];
      WCPreview.enabled = true;
      vi.spyOn(WCPreview, '_sourceFor').mockReturnValue({
        state: 'ready',
        request: us => { requestedUs.push(us); return null; },
        readFailure: false,
      });
      WCPreview.tick();
      expect(requestedUs).toContain(500_000);
    });
  });

  describe('[M-13] 「不覆蓋」模式下字幕跨軌拖曳與 Ctrl/Alt 複製拖曳重算目標軌鄰居邊界', () => {
    it('!State.overwriteMode 跨軌拖曳字幕至有鄰居的目標軌時，動態重算目標軌鄰居邊界防止重疊', () => {
      State.overwriteMode = false;
      State.cues = [
        { id: 'src-cue', start: 1.0, end: 3.0, text: '來源句', track: 0 },
        { id: 'dst-left', start: 0.0, end: 2.0, text: '目標左鄰', track: 1 },
        { id: 'dst-right', start: 5.0, end: 7.0, text: '目標右鄰', track: 1 },
      ];
      const geom = setupTimelineGeometry({ pxPerSec: 80 });
      const block = document.querySelector('.cue-block[data-id="src-cue"]');
      expect(block).toBeTruthy();

      const track0Y = geom.sTop + 20;
      const track1Y = geom.sTop + 64;
      // 往左上方拉到 0.5s 並跨到軌道 2（track 1）：目標軌 [0,2] 與 [5,7] 之間僅容許 [2,4]
      block.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: track0Y,
      }));
      window.dispatchEvent(new MouseEvent('mousemove', {
        bubbles: true, cancelable: true, button: 0, clientX: 80, clientY: track1Y,
      }));
      window.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, cancelable: true, button: 0, clientX: 80, clientY: track1Y,
      }));

      const moved = State.cues.find(c => c.id === 'src-cue');
      expect(moved.track).toBe(1);
      expect(moved.start).toBeGreaterThanOrEqual(2.0 - 1e-6);
      expect(moved.end).toBeLessThanOrEqual(5.0 + 1e-6);
    });

    it('!State.overwriteMode 下 Ctrl 複製拖曳將原句視為鄰居邊界，複製品絕不與原句或右側鄰居重疊', () => {
      State.overwriteMode = false;
      State.cues = [
        { id: 'orig-cue', start: 2.0, end: 4.0, text: '原句', track: 0 },
        { id: 'right-neighbor', start: 7.0, end: 9.0, text: '右鄰', track: 0 },
      ];
      const geom = setupTimelineGeometry({ pxPerSec: 80 });
      const block = document.querySelector('.cue-block[data-id="orig-cue"]');
      expect(block).toBeTruthy();

      const track0Y = geom.sTop + 20;
      // Ctrl 複製並僅向右微移 +1s（80px，理想無碰撞位置 [3,5] 會與原句 [2,4] 重疊 -> 應被原句邊界推到 [4,6]）
      block.dispatchEvent(new MouseEvent('mousedown', {
        bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 200, clientY: track0Y,
      }));
      window.dispatchEvent(new MouseEvent('mousemove', {
        bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 280, clientY: track0Y,
      }));
      window.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 280, clientY: track0Y,
      }));

      expect(State.cues).toHaveLength(3);
      const orig = State.cues.find(c => c.id === 'orig-cue');
      const clone = State.cues.find(c => c.id !== 'orig-cue' && c.id !== 'right-neighbor');
      expect(orig).toMatchObject({ start: 2.0, end: 4.0, track: 0 });
      expect(clone).toBeTruthy();
      expect(clone.track).toBe(0);
      expect(clone.start).toBeGreaterThanOrEqual(orig.end - 1e-6);
      expect(clone.end).toBeLessThanOrEqual(7.0 + 1e-6);
    });
  });

  describe('[M-14] 空專案先匯圖片再載主片避免 V1 同軌重疊', () => {
    it('空專案於 V1 匯入靜態圖片後再載入主影片，主影片獨佔 V1 且既有圖片自動上移至 V2+', () => {
      State.clips = [];
      State.videoTracks = [StateModule.newVideoTrack('視訊軌 1')];
      const img = Seq.add({
        id: 'first-img', type: 'image', name: 'logo.png', path: '/logo.png',
        dur: 36000, in: 0, out: 8, offset: 0, vtrack: 0,
      });
      expect(img.vtrack).toBe(0);

      expect(Media._resetForFirstVideo()).toBe(true);
      const primary = Media._registerPrimary({
        name: 'mother.mp4', path: '/mother.mp4', dur: 20, fps: 25,
      });
      expect(primary.vtrack).toBe(0);
      const liveImg = State.clips.find(c => c.type === 'image');
      expect(liveImg).toBeTruthy();
      expect(liveImg.vtrack).toBe(1);
      expect(State.videoTracks.length).toBeGreaterThanOrEqual(2);
      expect(Seq.clipsAt(2).map(c => [c.name, c.vtrack])).toEqual([
        ['mother.mp4', 0],
        ['logo.png', 1],
      ]);
    });
  });

  describe('[M-15] 延遲主片 Proxy 同步、單工作取消清理、暫存波形清理與非 MP4 負向索引快取', () => {
    it('cancelProxyJobs 保留 _deferredPrimaryProxy 規格；ensurePrimaryPreviewProxy 補齊 sourceClock / proxyUrl / previewSources；proxy failed 時 WCPreview._clipUrl 跳過壞 proxyUrl', async () => {
      let resolveFirstIngest;
      const ingestSpy = vi.fn()
        .mockImplementationOnce(() => new Promise(r => { resolveFirstIngest = r; }))
        .mockImplementationOnce(async () => ({ proxy: '/cache/deferred-proxy.mp4' }));
      Object.assign(desk, {
        ingest: ingestSpy,
        cancelMediaIntake: vi.fn(async () => {}),
        fileURL: vi.fn(async p => 'http://127.0.0.1:49999' + p),
      });
      const primary = Media._registerPrimary({
        name: 'cam.mp4', path: '/footage/cam.mp4', web: { url: 'http://127.0.0.1:49999/footage/cam.mp4' }, dur: 15, fps: 25,
      });
      Media._deferredPrimaryProxy = {
        primary,
        path: '/footage/cam.mp4',
        duration: 15,
      };

      // 啟動背景 Proxy 後呼叫 cancelProxyJobs：僅清進行中 promise，保留 _deferredPrimaryProxy 規格
      const firstRun = Media.ensurePrimaryPreviewProxy({ auto: true });
      expect(Media._deferredPrimaryProxyPromise).toBeTruthy();
      expect(await Media.cancelProxyJobs()).toBe(true);
      resolveFirstIngest?.({ proxy: '/cache/cancelled.mp4' });
      await firstRun;
      expect(Media._deferredPrimaryProxy).toBeTruthy();
      expect(Media._deferredPrimaryProxyPromise).toBeNull();

      await Media.ensurePrimaryPreviewProxy({ auto: false });
      const proxyUrl = 'http://127.0.0.1:49999/cache/deferred-proxy.mp4';
      expect(Media.webCodecsProxyUrl()).toBe(proxyUrl);
      expect(primary.proxyUrl).toBe(proxyUrl);
      expect(getPlayerAdapter().sourceClock(proxyUrl)).toBeTruthy();
      expect(WCPreview._clipUrl(primary, true)).toBe(proxyUrl);

      // 標記該來源 proxy 失敗後，isClipProxyFailed 為 true 且 WCPreview._clipUrl 回退母素材 URL
      const record = Media._previewSources.get(clipSourceFingerprint(primary));
      expect(record).toBeTruthy();
      Media._previewSources.setFailed(record, true);
      expect(Media.isClipProxyFailed(primary)).toBe(true);
      expect(WCPreview._clipUrl(primary, true)).toBe('http://127.0.0.1:49999/footage/cam.mp4');
    });

    it('createMediaIntakeJobs 單一工作的 options.signal 已 aborted 時，晚到背景產物仍執行 discard 清理', async () => {
      let resolveWave, resolveStream;
      const cleanupAudio = vi.fn(async () => {});
      const releaseStream = vi.fn(async () => {});
      const jobs = createMediaIntakeJobs({
        bridge: {
          prepareSourceWaveform: vi.fn(() => new Promise(r => { resolveWave = r; })),
          streamIngest: vi.fn(() => new Promise(r => { resolveStream = r; })),
          cancelMediaIntake: vi.fn(async () => {}),
          cleanupAudio,
          releaseStream,
        },
      });

      const ac1 = new AbortController();
      const p1 = jobs.prepareSourceWaveform({ path: '/a.mxf', duration: 10 }, null, { signal: ac1.signal });
      ac1.abort();
      await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
      resolveWave({ temporary: true, wave: '/tmp/aborted-wave.wav' });
      await new Promise(r => setTimeout(r, 0));
      expect(cleanupAudio).toHaveBeenCalledWith('/tmp/aborted-wave.wav');

      const ac2 = new AbortController();
      const p2 = jobs.streamIngest({ path: '/b.mxf' }, { signal: ac2.signal });
      ac2.abort();
      await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
      resolveStream({ streamLeaseId: 'stream-late-1', url: 'http://127.0.0.1:1/l-stream-late-1' });
      await new Promise(r => setTimeout(r, 0));
      expect(releaseStream).toHaveBeenCalledWith('stream-late-1');
    });

    it('Wave.loadSourceWaveform 抽取暫存單聲道波形（result.temporary && result.wave）時，無論成功或失敗皆於 finally 呼叫 DESK.cleanupAudio', async () => {
      const cleanupAudio = vi.fn(async () => {});
      const prepareSourceWaveform = vi.fn(async () => ({
        complete: true,
        temporary: true,
        wave: '/tmp/ch0-extract.wav',
      }));
      Object.assign(desk, {
        cleanupAudio,
        prepareSourceWaveform,
        fileURL: vi.fn(async p => 'file://' + p),
      });

      Wave.clearSources();
      const clip1 = Seq.add({
        id: 'mxf-c1', name: 'clip1.mxf', path: '/footage/clip.mxf', dur: 12, in: 0, out: 12, offset: 0, vtrack: 0,
        audioSourceId: 'mxf-src-1',
      });
      Wave.registerSourceWaveforms(clip1, {
        duration: 12,
        channels: [{ sourceChannel: 0, sourceStream: 0 }],
      });
      const mixSpy = vi.spyOn(Wave, '_loadPcmMix')
        .mockResolvedValueOnce(Float32Array.from([-0.4, 0.4]))
        .mockRejectedValueOnce(new Error('PCM 讀取中斷'));

      const peaks = await Wave.loadSourceWaveform(clip1, '0:0');
      expect(peaks).toEqual(Float32Array.from([-0.4, 0.4]));
      expect(cleanupAudio).toHaveBeenCalledWith('/tmp/ch0-extract.wav');

      // 驗證失敗路徑同樣在 finally 清理暫存 WAV（loadSourceWaveform 捕捉異常回傳 null，但 finally 必須已執行 cleanupAudio）
      cleanupAudio.mockClear();
      const clip2 = Seq.add({
        id: 'mxf-c2', name: 'clip2.mxf', path: '/footage/clip2.mxf', dur: 12, in: 0, out: 12, offset: 0, vtrack: 0,
        audioSourceId: 'mxf-src-2',
      });
      Wave.registerSourceWaveforms(clip2, {
        duration: 12,
        channels: [{ sourceChannel: 0, sourceStream: 0 }],
      });
      expect(await Wave.loadSourceWaveform(clip2, '0:0')).toBeNull();
      expect(cleanupAudio).toHaveBeenCalledWith('/tmp/ch0-extract.wav');
      mixSpy.mockRestore();
    });

    it('sourceFrameWindow 對非 ISOBMFF/EBML 容器（如 MXF/AVI）負向快取空結果避免每次逐格重發 Range，但保留網路暫時錯誤可重試', async () => {
      // SMPTE MXF Partition Pack header key: 06 0e 2b 34 02 05 01 01 ...
      const mxfHeader = Uint8Array.from([
        0x06, 0x0e, 0x2b, 0x34, 0x02, 0x05, 0x01, 0x01, 0x0d, 0x01, 0x02, 0x01, 0x01, 0x02, 0x04, 0x00,
      ]);
      const fetchSpy = vi.fn(async () => new Response(mxfHeader, {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-15/4096' },
      }));
      vi.stubGlobal('fetch', fetchSpy);

      const mxfUrl = 'http://127.0.0.1:47777/mother.mxf';
      expect(await sourceFrameWindow(mxfUrl, 0.5)).toBeNull();
      const callsAfterFirst = fetchSpy.mock.calls.length;
      // 初次分別探測 MP4 header (1 次) 與 WebM EBML header (1 次) 共 2 次，無重複掃描
      expect(callsAfterFirst).toBe(2);

      // 後續逐格查詢直接命中負向快取，不再發任何網路請求
      expect(await sourceFrameWindow(mxfUrl, 0.54)).toBeNull();
      expect(await sourceFrameWindow(mxfUrl, 0.58)).toBeNull();
      expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);

      // 暫時性網路錯誤不應被永久快取，下一次呼叫仍會重試
      const transientUrl = 'http://127.0.0.1:47777/transient.mp4';
      fetchSpy.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
      fetchSpy.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
      expect(await sourceFrameWindow(transientUrl, 0.1)).toBeNull();
      const beforeRetry = fetchSpy.mock.calls.length;
      fetchSpy.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
      fetchSpy.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
      expect(await sourceFrameWindow(transientUrl, 0.1)).toBeNull();
      expect(fetchSpy.mock.calls.length).toBeGreaterThan(beforeRetry);
    });
  });

  describe('[L-2 & L-3] 清除孤兒 tcparse 匯入與預設 offset 對齊影格格網', () => {
    it('src/clip-model.js 與 src/timeline-renderer.js 不再殘留未使用的 tcparse.js 匯入', () => {
      const clipModelSrc = fs.readFileSync(path.join(ROOT, 'src/clip-model.js'), 'utf8');
      const timelineRendererSrc = fs.readFileSync(path.join(ROOT, 'src/timeline-renderer.js'), 'utf8');
      expect(clipModelSrc).not.toMatch(/tcparse\.js/);
      expect(timelineRendererSrc).not.toMatch(/tcparse\.js/);
    });

    it('crossfadeWithPrev 與後續匯入圖片／影片／外音的預設 offset 皆經 snapTimeToFrame 吸附專案影格格網', async () => {
      State.fps = 25; // 1 frame = 0.04s
      State.dropFrame = false;

      const prev = Seq.add({ id: 'cf-prev', name: 'a.mp4', path: '/a.mp4', dur: 5, in: 0, out: 3.013, offset: 0, vtrack: 0 });
      const cur = Seq.add({ id: 'cf-cur', name: 'b.mp4', path: '/b.mp4', dur: 5, in: 0, out: 4, offset: 3.013, vtrack: 0 });
      expect(Seq.clipEnd(prev)).toBeCloseTo(3.013, 6);

      vi.spyOn(Media, 'seek').mockResolvedValue({ status: 'presented' });
      expect(crossfadeWithPrev(cur, 0.5)).toBe(true);
      // 3.013 - 0.5 = 2.513 -> 25fps 吸附為 2.52s（第 63 格）
      expect(cur.offset).toBeCloseTo(snapTimeToFrame(3.013 - 0.5, 25, false), 8);
      expect(cur.offset).toBeCloseTo(2.52, 8);

      // 匯入後續圖片預設 offset 吸附格網（1.219 -> 1.20s）
      vi.spyOn(Media, 'displayTime').mockReturnValue(1.219);
      Object.assign(desk, {
        fileURL: vi.fn(async p => 'blob:mock-' + p),
        stat: vi.fn(async () => ({ exists: true })),
      });
      const origImage = globalThis.Image;
      globalThis.Image = class {
        set src(_v) {
          this.naturalWidth = 640;
          this.naturalHeight = 360;
          queueMicrotask(() => this.onload?.());
        }
      };
      try {
        const addedImg = await Media.addImageWeb(new File(['png'], 'overlay.png', { type: 'image/png' }));
        expect(addedImg.offset).toBeCloseTo(1.20, 8);
      } finally {
        globalThis.Image = origImage;
      }
    });
  });

  describe('[L-4] transport-controller 倒帶 fallback 首幀停止與無時碼句過濾', () => {
    it('createReverseShuttleSession fallback 於 targetTime===0 呈現 <= 1.5/fps 或連續兩次未再下降時立即 finishAtStart', async () => {
      vi.useFakeTimers();
      let wallMs = 1_000;

      // 情境 A：targetTime === 0 已呈現且 presentedTime = 1/24 (<= 1.5/24) -> 立即觸發 onReachedStart 並停止
      let reachedStartA = 0;
      const sessionA = createReverseShuttleSession({
        getExactFps: () => 24,
        now: () => wallMs,
        media: {
          supportsNativeReverse: () => false,
          displayTime: () => 0.08,
          pause: vi.fn(),
          setRate: vi.fn(),
          setReverseShuttleMuted: vi.fn(),
        },
        presentation: {
          presentedTime: () => 0.08,
          cancel: vi.fn(),
          request: vi.fn(async () => ({ status: 'presented', presentedTime: 1 / 24 })),
        },
        onReachedStart: () => { reachedStartA++; },
      });
      await sessionA.start(-1);
      wallMs += 200;
      await vi.advanceTimersByTimeAsync(60);
      expect(reachedStartA).toBe(1);

      // 情境 B：素材首幀起點為 0.25s（> 1.5/24），連續兩次 targetTime === 0 呈現時間停在 0.25s 未再下降 -> 自動停止
      let reachedStartB = 0;
      const reqB = vi.fn(async () => ({ status: 'presented', presentedTime: 0.25 }));
      const sessionB = createReverseShuttleSession({
        getExactFps: () => 24,
        now: () => wallMs,
        media: {
          supportsNativeReverse: () => false,
          displayTime: () => 0.3,
          pause: vi.fn(),
          setRate: vi.fn(),
          setReverseShuttleMuted: vi.fn(),
        },
        presentation: {
          presentedTime: () => 0.3,
          cancel: vi.fn(),
          request: reqB,
        },
        onReachedStart: () => { reachedStartB++; },
      });
      await sessionB.start(-2);
      wallMs += 500;
      await vi.advanceTimersByTimeAsync(50);
      expect(reachedStartB).toBe(0);
      wallMs += 500;
      await vi.advanceTimersByTimeAsync(50);
      expect(reachedStartB).toBe(1);
    });

    it('getAdjacentCue 與 getCueInMinusFrames 在無選取依 currentTime 搜尋時跳過 timed === false 無時碼句', () => {
      const cues = [
        { id: 'untimed-0', timed: false, start: 0, end: 0, text: '未打點句 A', track: 0 },
        { id: 'timed-1', timed: true, start: 2.0, end: 4.0, text: '有時間句 1', track: 0 },
        { id: 'untimed-mid', timed: false, start: 3.0, end: 3.0, text: '未打點句 B', track: 0 },
        { id: 'timed-2', timed: true, start: 6.0, end: 8.0, text: '有時間句 2', track: 0 },
      ];

      // 無選取從 t=1.0 往後找 -> 跳過 untimed，命中 timed-1；從 t=1.0 往前找 -> 跳過 untimed-0 (start=0)，夾回首句有時間句 timed-1 而非 untimed-0
      expect(getAdjacentCue({ cues, selectedId: null, listTrack: 0, currentTime: 1.0, dir: 1 })?.id).toBe('timed-1');
      expect(getAdjacentCue({ cues, selectedId: null, listTrack: 0, currentTime: 1.0, dir: -1 })?.id).toBe('timed-1');
      // 無選取從 t=5.0 往前找 -> 跳過 untimed-mid (start=3.0)，命中 timed-1
      expect(getAdjacentCue({ cues, selectedId: null, listTrack: 0, currentTime: 5.0, dir: -1 })?.id).toBe('timed-1');

      // getCueInMinusFrames 無選取於 t=0.5 搜尋 -> 忽略 untimed-0 (start=0)，命中下一句 timed-1 (2.0 - 3/25 = 1.88)
      const jump = getCueInMinusFrames({
        cues, selectedId: null, listTrack: 0, currentTime: 0.5, fps: 25, dir: 1, frames: 3,
      });
      expect(jump?.targetCue?.id).toBe('timed-1');
      expect(jump?.targetTime).toBeCloseTo(2.0 - 3 / 25, 6);
    });
  });
});
