// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/timeline-renderer.js', () => ({ drawTimeline: vi.fn(), updatePlayhead: vi.fn() }));
vi.mock('../src/notes.js', () => ({ renderNotes: vi.fn() }));

let Media, State, History, Project, resetProject, isProjectDirty, closeModal, resetPlayerAdapter, desk;
let brokenUrls = new Set();

function installVideoStub(video) {
  let srcValue = '';
  let currentTimeValue = 0;
  let readyStateValue = 0;
  const origSetAttribute = Element.prototype.setAttribute;
  const origRemoveAttribute = Element.prototype.removeAttribute;

  Object.defineProperty(video, 'src', {
    configurable: true,
    get() { return srcValue; },
    set(value) {
      srcValue = String(value || '');
      origSetAttribute.call(video, 'src', srcValue);
      if (!srcValue) {
        readyStateValue = 0;
        return;
      }
      if (brokenUrls.has(srcValue)) {
        readyStateValue = 0;
        queueMicrotask(() => video.dispatchEvent(new Event('error')));
      } else {
        readyStateValue = 4;
        queueMicrotask(() => {
          video.dispatchEvent(new Event('loadedmetadata'));
          video.dispatchEvent(new Event('loadeddata'));
        });
      }
    },
  });
  video.removeAttribute = function (name) {
    origRemoveAttribute.call(video, name);
    if (String(name).toLowerCase() === 'src') {
      srcValue = '';
      readyStateValue = 0;
    }
  };
  Object.defineProperty(video, 'currentSrc', {
    configurable: true,
    get() { return srcValue; },
  });
  Object.defineProperty(video, 'readyState', {
    configurable: true,
    get() { return readyStateValue; },
    set(value) { readyStateValue = value; },
  });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get() { return currentTimeValue; },
    set(value) {
      currentTimeValue = Number(value) || 0;
      queueMicrotask(() => video.dispatchEvent(new Event('seeked')));
    },
  });
  Object.defineProperty(video, 'duration', { configurable: true, writable: true, value: 12 });
  Object.defineProperty(video, 'videoWidth', { configurable: true, writable: true, value: 1920 });
  Object.defineProperty(video, 'videoHeight', { configurable: true, writable: true, value: 1080 });
  video.pause = vi.fn();
  video.play = vi.fn(async () => {});
  video.load = vi.fn();
}

beforeAll(async () => {
  document.body.innerHTML = readFileSync('index.html', 'utf8');
  installVideoStub(document.getElementById('video'));
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  window.AudioContext = class {
    constructor() { this.state = 'running'; this.destination = {}; this.currentTime = 0; }
    createGain() { return { ...node(), gain: { value: 1 } }; }
    createAnalyser() { return { ...node(), fftSize: 2048, getFloatTimeDomainData: buf => buf.fill(0) }; }
    createMediaElementSource() { return { ...node(), channelCount: 2 }; }
    createChannelSplitter() { return node(); }
    createChannelMerger() { return node(); }
    resume() {}
  };
  desk = {
    isDesktop: true,
    stat: vi.fn(async () => ({ exists: true, size: 120_000_000 })),
    probe: vi.fn(async p => {
      if (String(p).endsWith('.mxf')) {
        return {
          duration: 20,
          video: { codec: 'mpeg2video', fps: 24, width: 1920, height: 1080 },
          audio: [{ channels: 2, title: 'Stereo' }],
        };
      }
      return {
        duration: 12,
        video: { codec: 'vp9', fps: 25, width: 1920, height: 1080 },
        audio: [{ channels: 2, title: 'Stereo' }],
      };
    }),
    fileURL: vi.fn(async p => 'file:///' + String(p).replace(/\\/g, '/').replace(/^\/+/, '')),
    ingest: vi.fn(() => new Promise(() => {})),
    streamIngest: vi.fn(async () => {
      throw new Error('無法寫入素材同資料夾的 .subtool_Cache，請確認資料夾權限與可用空間');
    }),
    waveAudio: vi.fn(async () => { throw new Error('no legacy wave'); }),
    saveProject: vi.fn(async () => 'C:/work/replace-check.subtool'),
    writeProject: vi.fn(async p => p),
    mpv: { detect: async () => ({ available: false, supported: false, exe: null }) },
  };
  Object.defineProperty(window, 'subtool', { configurable: true, value: desk });
  ({ Media } = await import('../src/media.js'));
  ({ State } = await import('../src/state.js'));
  ({ History } = await import('../src/history.js'));
  ({ Project, resetProject, isProjectDirty } = await import('../src/project.js'));
  ({ closeModal } = await import('../src/ui.js'));
  ({ resetPlayerAdapter } = await import('../src/media-player-adapter.js'));
});

beforeEach(() => {
  brokenUrls = new Set();
  Object.defineProperty(window, 'subtool', { configurable: true, value: desk });
  resetProject();
  Media.reset();
  resetPlayerAdapter();
  State.cues = [];
  State.notes = [];
  State.clips = [];
  History.reset();
  desk.saveProject.mockClear();
  desk.writeProject.mockClear();
  desk.streamIngest.mockClear();
  const video = document.getElementById('video');
  video.play.mockClear();
  video.pause.mockClear();
});

afterEach(() => {
  closeModal();
  Media.reset();
});

async function chooseReplaceVideo(path) {
  const pending = Media.openIncoming({ path });
  await vi.waitFor(() => {
    const buttons = [...document.querySelectorAll('#modalFoot button')];
    expect(buttons.some(btn => btn.textContent.includes('取代目前影片'))).toBe(true);
  });
  const replaceBtn = [...document.querySelectorAll('#modalFoot button')]
    .find(btn => btn.textContent.includes('取代目前影片'));
  replaceBtn.click();
  return pending;
}

describe('開啟影音 -> 取代目前影片 播放與復原一致性', () => {
  it('取代影片失敗或重設時立即卸載舊 <video> 來源並還原空舞台，按播放絕不重播上一支影片', async () => {
    const video = document.getElementById('video');
    const noVideo = document.getElementById('noVideo');

    await Media.loadDesktopMedia('C:/media/first.webm');
    expect(State.clips.map(c => c.path)).toEqual(['C:/media/first.webm']);
    expect(video.hasAttribute('src')).toBe(true);
    expect(video.currentSrc).toContain('first.webm');
    expect(noVideo.style.display).toBe('none');

    video.play.mockClear();
    await chooseReplaceVideo('C:/media/second_cache_denied.mxf');

    expect(State.clips).toEqual([]);
    expect(video.hasAttribute('src')).toBe(false);
    expect(video.currentSrc).toBe('');
    expect(noVideo.style.display).toBe('');

    Media.play();
    expect(video.play).not.toHaveBeenCalled();
  });

  it('取代目前影片後保留既有字幕與未儲存髒狀態，且復原絕不會切回舊影片', async () => {
    const video = document.getElementById('video');

    await Media.loadDesktopMedia('C:/media/first.webm');
    await new Promise(resolve => setTimeout(resolve, 0));
    State.cues = [{ id: 'cue-1', start: 1, end: 3, text: '原字幕', track: 0 }];
    History.record('新增字幕');
    await Project.saveAs();
    expect(isProjectDirty()).toBe(false);

    State.cues[0].text = '取代前改字';
    History.record('修改字幕');

    await chooseReplaceVideo('C:/media/second.webm');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(State.clips.map(c => c.path)).toEqual(['C:/media/second.webm']);
    expect(State.cues.map(c => c.text)).toEqual(['取代前改字']);
    expect(video.currentSrc).toContain('second.webm');
    expect(isProjectDirty()).toBe(true);

    // 取代完成當下按 Ctrl+Z，不得把已銷毀 runtime 的舊主片 first.webm 拉回序列
    History.undo();
    await Media.waitForHistorySequenceRestore();
    expect(State.clips.map(c => c.path)).toEqual(['C:/media/second.webm']);
    expect(video.currentSrc).toContain('second.webm');

    // 取代後繼續編輯字幕再按 Ctrl+Z，只復原字幕內容，仍維持新影片與其音訊路由
    const secondSourceId = State.clips[0].audioSourceId;
    expect(State.audioProject.sourceMaps[secondSourceId]).toBeDefined();
    State.cues[0].text = '取代後第二次改字';
    History.record('取代後修改字幕');

    History.undo();
    await Media.waitForHistorySequenceRestore();
    expect(State.cues.map(c => c.text)).toEqual(['取代前改字']);
    expect(State.clips.map(c => c.path)).toEqual(['C:/media/second.webm']);
    expect(video.currentSrc).toContain('second.webm');
    expect(State.audioProject.sourceMaps[secondSourceId]).toBeDefined();
    expect(isProjectDirty()).toBe(true);
  });

  it('尚未載入影片前先打字幕再載入首支影片，按復原可退回字幕但仍保留剛載入的首支影片', async () => {
    State.cues = [{ id: 'cue-pre', start: 0.5, end: 2, text: '先打好的字幕', track: 0 }];
    History.record('先打字幕');
    expect(History.stack).toHaveLength(2);

    await Media.loadDesktopMedia('C:/media/first.webm');
    await new Promise(resolve => setTimeout(resolve, 0));

    const firstSourceId = State.clips[0].audioSourceId;
    expect(State.clips.map(c => c.path)).toEqual(['C:/media/first.webm']);
    expect(History.stack).toHaveLength(2);

    History.undo();
    await Media.waitForHistorySequenceRestore();
    expect(State.cues).toEqual([]);
    expect(State.clips.map(c => c.path)).toEqual(['C:/media/first.webm']);
    expect(State.audioProject.sourceMaps[firstSourceId]).toBeDefined();
  });

  it('取代不同 FPS 主影片後執行編輯再復原，不會把專案 FPS 退回舊影片格率', async () => {
    // first.webm 為 25fps，second_2997.webm 覆寫 probe 回傳 29.97fps
    await Media.loadDesktopMedia('C:/media/first.webm');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(State.fps).toBe(25);

    const origProbe = desk.probe;
    desk.probe = vi.fn(async () => ({
      duration: 12,
      video: { codec: 'vp9', fps: 29.97, width: 1920, height: 1080 },
      audio: [{ channels: 2, title: 'Stereo' }],
    }));
    try {
      await chooseReplaceVideo('C:/media/second_2997.webm');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(State.fps).toBe(29.97);

      State.cues = [{ id: 'cue-fps', start: 1, end: 2, text: '新片字幕', track: 0 }];
      History.record('新片新增字幕');
      History.undo();
      await Media.waitForHistorySequenceRestore();

      expect(State.fps).toBe(29.97);
    } finally {
      desk.probe = origProbe;
    }
  });
});
