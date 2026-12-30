import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '..');
const mixerHtml = fs.readFileSync(path.join(repoRoot, 'electron', 'mixer.html'), 'utf8');

function mountDetachedMixer() {
  let stateHandler = null;
  let levelsHandler = null;
  const commands = [];
  const dom = new JSDOM(mixerHtml, {
    runScripts: 'dangerously',
    url: 'file:///electron/mixer.html',
    beforeParse(win) {
      win.subtool = {
        onState: cb => { stateHandler = cb; return () => {}; },
        onLevels: cb => { levelsHandler = cb; return () => {}; },
        sendCommand: cmd => commands.push(cmd),
      };
    },
  });
  return {
    dom,
    window: dom.window,
    document: dom.window.document,
    commands,
    pushState: state => stateHandler?.(state),
    pushLevels: frames => levelsHandler?.(frames),
  };
}

describe('獨立原生音量表視窗前端 (electron/mixer.html)', () => {
  it('渲染語言分組、黃色來源檔名、Ctrl 多類別疊加監聽、推子／靜音／置頂／收回主視窗與即時電平更新', () => {
    const { dom, window, document, commands, pushState, pushLevels } = mountDetachedMixer();
    try {
      pushState({
        busCount: 4,
        alwaysOnTop: true,
        allMuted: false,
        layoutMode: 'lang-clusters',
        monitorBar: {
          hasGroups: true,
          useLangBuckets: true,
          mode: 'group',
          mono: false,
          followSubLang: false,
          buckets: [
            {
              key: 'lang:eng',
              label: '英語',
              shortLabel: '英語',
              color: '#38bdf8',
              items: [{
                id: 'g-en',
                name: '2.0FM',
                active: true,
                selected: true,
                muted: false,
                dotColor: '#38bdf8',
                sourceShort: '…20FM.wav',
                sourceFull: 'Sample_FTR_24fps_20FM.wav',
              }],
            },
            {
              key: 'lang:cmn',
              label: '國語',
              shortLabel: '國語',
              color: '#facc15',
              items: [{
                id: 'g-zh',
                name: '2.0FM',
                active: false,
                selected: false,
                muted: false,
                dotColor: '#facc15',
                sourceShort: '…20FM_國語.wav',
                sourceFull: 'Sample_FTR_24fps_20FM_國語.wav',
              }],
            },
          ],
        },
        langClusters: [
          {
            key: 'lang:eng',
            label: '英語',
            color: '#38bdf8',
            collapsed: false,
            groupCount: 1,
            channelCount: 2,
            groups: [{
              id: 'g-en',
              fullName: '2.0FM-英語',
              displayTitle: '2.0FM-英語',
              rangeText: 'A1–A2',
              dotColor: '#38bdf8',
              isEffectivelyMonitored: true,
              isMuted: false,
              isSolo: false,
              showGroupSolo: true,
              collapsed: false,
              memberCount: 2,
              dbText: '0.0 dB',
              showSourceBar: true,
              sourceShort: 'Sample_FTR_24fps_20FM.wav',
              sourceFull: 'Sample_FTR_24fps_20FM.wav',
              strips: [
                { id: 'b1', label: 'A1', channelTag: 'L', volume: 1, dbText: '0.0 dB', muted: false, solo: false, allowSolo: true, monitored: true },
                { id: 'b2', label: 'A2', channelTag: 'R', volume: 1, dbText: '0.0 dB', muted: false, solo: false, allowSolo: true, monitored: true },
              ],
            }],
          },
          {
            key: 'lang:cmn',
            label: '國語',
            color: '#facc15',
            collapsed: false,
            groupCount: 1,
            channelCount: 2,
            groups: [{
              id: 'g-zh',
              fullName: '2.0FM-國語',
              displayTitle: '2.0FM-國語',
              rangeText: 'A3–A4',
              dotColor: '#facc15',
              isEffectivelyMonitored: false,
              isMuted: false,
              isSolo: false,
              showGroupSolo: true,
              collapsed: false,
              memberCount: 2,
              dbText: '0.0 dB',
              showSourceBar: true,
              sourceShort: 'Sample_FTR_24fps_20FM_國語.wav',
              sourceFull: 'Sample_FTR_24fps_20FM_國語.wav',
              strips: [
                { id: 'b3', label: 'A3', channelTag: 'L', volume: 1, dbText: '0.0 dB', muted: false, solo: false, allowSolo: true, monitored: false },
                { id: 'b4', label: 'A4', channelTag: 'R', volume: 1, dbText: '0.0 dB', muted: false, solo: false, allowSolo: true, monitored: false },
              ],
            }],
          },
        ],
      });

      expect(document.getElementById('mixerTrackCountBadge').textContent).toBe('4 軌');
      expect(document.getElementById('btnPinTop').getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelectorAll('.mx-strip')).toHaveLength(4);
      expect([...document.querySelectorAll('.mx-grp-source')].map(el => el.textContent)).toEqual([
        'Sample_FTR_24fps_20FM.wav',
        'Sample_FTR_24fps_20FM_國語.wav',
      ]);

      // Ctrl + 點擊國語監聽膠囊：送出 toggleLayer: true 疊加監聽指令
      const pills = [...document.querySelectorAll('.mx-mon-pill')];
      const zhPill = pills.find(el => el.textContent.includes('20FM_國語'));
      expect(zhPill).toBeTruthy();
      zhPill.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ctrlKey: true }));
      expect(commands).toContainEqual({ type: 'monitor-group', groupId: 'g-zh', toggleLayer: true });

      // 單軌靜音與收回主視窗按鈕指令
      document.querySelector('.mx-strip[data-bus-id="b1"] .mx-mute').click();
      expect(commands).toContainEqual({ type: 'bus-mute', busId: 'b1' });

      document.getElementById('btnDockBack').click();
      expect(commands.some(cmd => cmd.type === 'dock' || cmd.type === 'dock-back')).toBe(true);

      // 即時電平更新（含削波指示與分貝數值）
      pushLevels([
        { id: 'b1', mask: '18.0%', peak: '82.0%', peakActive: true, clipped: true, dbText: '-6.0', isSilent: false, isOver: true, title: '峰值 -6.0 dBFS' },
      ]);
      const strip1 = document.querySelector('.mx-strip[data-bus-id="b1"]');
      expect(strip1.querySelector('.mx-mask').style.height).toBe('18%');
      expect(strip1.querySelector('.mx-clip-led').classList.contains('clip')).toBe(true);
      expect(strip1.querySelector('.mx-meter-val').textContent).toBe('-6.0');

      // 在獨立視窗按預設快捷鍵 R 送出 toggle-mixer；開啟 dB 輸入視窗時按 R 不誤關閉
      strip1.querySelector('.mx-fader-val').click();
      expect(document.getElementById('dbDialogBg').classList.contains('show')).toBe(true);
      const countBeforeDialogR = commands.filter(cmd => cmd.type === 'toggle-mixer').length;
      document.getElementById('dbDialogInput').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'r', code: 'KeyR', bubbles: true, cancelable: true }));
      expect(commands.filter(cmd => cmd.type === 'toggle-mixer')).toHaveLength(countBeforeDialogR);
      document.getElementById('dbDialogCancel').click();

      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'r', code: 'KeyR', bubbles: true, cancelable: true }));
      expect(commands).toContainEqual({ type: 'toggle-mixer' });
    } finally {
      dom.window.close();
    }
  });
});
