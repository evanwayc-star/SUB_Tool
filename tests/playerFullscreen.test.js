// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bindPlayerFullscreen } from '../src/media-player-adapter.js';

describe('播放器雙擊全螢幕', () => {
  let player;
  let activeFullscreenElement;

  beforeEach(() => {
    document.body.innerHTML = '<div id="videoWrap"></div>';
    player = document.getElementById('videoWrap');
    activeFullscreenElement = null;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => activeFullscreenElement,
    });
    player.requestFullscreen = vi.fn(async () => {
      activeFullscreenElement = player;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    document.exitFullscreen = vi.fn(async () => {
      activeFullscreenElement = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    });
  });

  it('左鍵雙擊第一次進入、第二次退出全螢幕', async () => {
    const onChange = vi.fn();
    bindPlayerFullscreen({ element: player, documentTarget: document, onChange });

    const enterEvent = new MouseEvent('dblclick', { bubbles: true, button: 0, cancelable: true });
    player.dispatchEvent(enterEvent);
    await vi.waitFor(() => expect(player.requestFullscreen).toHaveBeenCalledOnce());
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(activeFullscreenElement).toBe(player);
    expect(onChange).toHaveBeenLastCalledWith(true);

    player.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 0, cancelable: true }));
    await vi.waitFor(() => expect(document.exitFullscreen).toHaveBeenCalledOnce());
    expect(activeFullscreenElement).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('右鍵雙擊不會切換全螢幕', async () => {
    bindPlayerFullscreen({ element: player, documentTarget: document });

    player.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 2, cancelable: true }));
    await Promise.resolve();

    expect(player.requestFullscreen).not.toHaveBeenCalled();
    expect(document.exitFullscreen).not.toHaveBeenCalled();
  });

  it('解除綁定後不再響應雙擊', async () => {
    const controller = bindPlayerFullscreen({ element: player, documentTarget: document });
    controller.dispose();

    player.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, button: 0, cancelable: true }));
    await Promise.resolve();

    expect(player.requestFullscreen).not.toHaveBeenCalled();
  });

  it('進入全螢幕時 drawSafeFrame 自動隱藏 #sf100 藍色外框，退出全螢幕後恢復顯示', async () => {
    document.body.innerHTML = `
      <div id="videoWrap" class="video-wrap">
        <div id="safeFrame" class="safe-frame"><div id="sf100" class="sf-100"></div></div>
      </div>
    `;
    player = document.getElementById('videoWrap');
    const sf100 = document.getElementById('sf100');
    const { drawSafeFrame } = await import('../src/video-renderer.js');

    activeFullscreenElement = null;
    drawSafeFrame({ x: 0, y: 0, w: 1280, h: 720 });
    expect(sf100.hidden).toBe(false);

    activeFullscreenElement = player;
    drawSafeFrame({ x: 0, y: 0, w: 1920, h: 1080 });
    expect(sf100.hidden).toBe(true);

    activeFullscreenElement = null;
    drawSafeFrame({ x: 0, y: 0, w: 1280, h: 720 });
    expect(sf100.hidden).toBe(false);
  });
});
