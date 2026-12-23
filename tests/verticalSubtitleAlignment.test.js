// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/timeline-renderer.js', () => ({ drawTimeline: vi.fn(), updatePlayhead: vi.fn() }));
vi.mock('../src/notes.js', () => ({ renderNotes: vi.fn() }));

let syncVerticalTrackLayout;

beforeAll(async () => {
  document.body.innerHTML = readFileSync('index.html', 'utf8');
  ({ syncVerticalTrackLayout } = await import('../src/video-renderer.js'));
});

beforeEach(() => {
  const stage = document.getElementById('videoSub');
  if (stage) stage.innerHTML = '';
});

describe('直書字幕容器量測：保留原生 vertical-lr + upright，含半形空白與英數不跑位', () => {
  it('量測時不可把直書轉成 horizontal-tb，且直接使用真實直排高度與寬度（抵銷負 margin）', () => {
    const stage = document.getElementById('videoSub');
    stage.innerHTML = `
      <div class="vsub-track vertical" style="left:90%;top:10%;transform:translate(-100%,0%);text-align:start;">
        <span class="line" style="writing-mode:vertical-lr;text-orientation:upright;padding:14px;margin:-14px;transform:rotate(15deg);">開機了 我們是兩顆星星遇在一起</span>
      </div>
    `;
    const track = stage.querySelector('.vsub-track.vertical');

    // 模擬真實 Chromium 排版差異：
    // - 在原生 vertical-lr + upright 下：半形空白佔完整 1em 格高（總內容高 393.44px，寬 25.83px；含 ±14px padding 後 421.44×53.83）
    // - 若被錯誤改為 horizontal-tb：半形空白只有 ~0.24em（總寬會縮水成 373.6px），就會讓對齊跑掉
    const observedCloneModes = [];
    const origCloneNode = Node.prototype.cloneNode;
    const spy = vi.spyOn(Node.prototype, 'cloneNode').mockImplementation(function (deep) {
      const cloned = origCloneNode.call(this, deep);
      if (cloned instanceof HTMLElement && cloned.classList?.contains('vsub-track')) {
        const lineClone = cloned.querySelector('.line');
        if (lineClone) {
          lineClone.getBoundingClientRect = () => {
            observedCloneModes.push({
              trackHasVertical: cloned.classList.contains('vertical'),
              trackWritingMode: cloned.style.writingMode,
              lineWritingMode: lineClone.style.writingMode,
              lineOrientation: lineClone.style.textOrientation,
              trackTransform: cloned.style.transform,
              lineTransform: lineClone.style.transform,
            });
            const isHoriz = lineClone.style.writingMode === 'horizontal-tb';
            // 橫排誤量會短少 20px（半形空白縮水）；原生直排才是真實 393.44px
            return isHoriz
              ? { width: 373.6 + 28, height: 25.83 + 28, left: 0, top: 0, right: 401.6, bottom: 53.83 }
              : { width: 25.83 + 28, height: 393.44 + 28, left: 0, top: 0, right: 53.83, bottom: 421.44 };
          };
        }
      }
      return cloned;
    });

    try {
      syncVerticalTrackLayout(stage, document);
    } finally {
      spy.mockRestore();
    }

    expect(observedCloneModes).toHaveLength(1);
    expect(observedCloneModes[0]).toEqual({
      trackHasVertical: true,
      trackWritingMode: '',
      lineWritingMode: 'vertical-lr',
      lineOrientation: 'upright',
      trackTransform: 'none',
      lineTransform: 'none',
    });

    // 寫回的尺寸必須等於真實直排內容寬高（sub-pixel），不可套用短少的橫排高度
    expect(parseFloat(track.style.width)).toBeCloseTo(25.83, 2);
    expect(parseFloat(track.style.height)).toBeCloseTo(393.44, 2);
  });

  it('底框模式（bgBox）不同上下／左右負 margin 各自抵銷正確', () => {
    const stage = document.getElementById('videoSub');
    stage.innerHTML = `
      <div class="vsub-track vertical" style="left:90%;top:10%;transform:translate(-100%,0%);">
        <span class="line" style="writing-mode:vertical-lr;text-orientation:upright;padding:5.2px 13px;margin:-5.2px -13px;">開機了 我們</span>
      </div>
    `;
    const track = stage.querySelector('.vsub-track.vertical');
    const origCloneNode = Node.prototype.cloneNode;
    const spy = vi.spyOn(Node.prototype, 'cloneNode').mockImplementation(function (deep) {
      const cloned = origCloneNode.call(this, deep);
      const lineClone = cloned instanceof HTMLElement ? cloned.querySelector('.line') : null;
      if (lineClone) {
        lineClone.getBoundingClientRect = () => ({
          width: 27.44 + 26,
          height: 168.2 + 10.4,
          left: 0,
          top: 0,
          right: 53.44,
          bottom: 178.6,
        });
      }
      return cloned;
    });

    try {
      syncVerticalTrackLayout(stage, document);
    } finally {
      spy.mockRestore();
    }

    expect(parseFloat(track.style.width)).toBeCloseTo(27.44, 2);
    expect(parseFloat(track.style.height)).toBeCloseTo(168.2, 2);
  });
});
