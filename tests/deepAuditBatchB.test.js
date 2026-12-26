// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const stylesCss = fs.readFileSync(path.resolve('src/styles.css'), 'utf8');
const indexBodyHtml = new DOMParser()
  .parseFromString(fs.readFileSync(path.resolve('index.html'), 'utf8'), 'text/html')
  .body.innerHTML;

function typeChar(input, char) {
  const before = new InputEvent('beforeinput', {
    bubbles: true,
    cancelable: true,
    inputType: 'insertText',
    data: char,
  });
  if (input.dispatchEvent(before)) {
    input.setRangeText(char, input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: char }));
  }
  return before;
}

function pasteInto(input, text) {
  const ev = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: { getData: () => text } });
  input.dispatchEvent(ev);
}

describe('Batch B 深度稽核回歸驗證', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete HTMLElement.prototype.scrollIntoView;
  });

  describe('[H-5 / M-10 / L-1] Drop-Frame 跳號格保護與時碼輸入邊界', () => {
    let State, timeMod, tcMod;

    beforeEach(async () => {
      vi.resetModules();
      document.body.innerHTML = `<style>${stylesCss}</style><div id="ctxmenu"></div>`;
      ({ State } = await import('../src/state.js'));
      timeMod = await import('../src/time.js');
      tcMod = await import('../src/tcparse.js');
    });

    it('encoreToSec 在 29.97 DF 與 59.94 DF 將非整十分鐘跳號格進位夾至起始有效格，不倒退至上一分鐘', () => {
      const { encoreToSec, secToEncore, getExactFps } = timeMod;

      // 29.97 DF：非整十分鐘起始格為 ;02（第 1800 格）
      const fps29 = getExactFps(29.97);
      const expectedMin1_29 = 1800 / fps29;
      expect(encoreToSec('00:01:00;00', 29.97, true)).toBeCloseTo(expectedMin1_29, 8);
      expect(encoreToSec('00:01:00;01', 29.97, true)).toBeCloseTo(expectedMin1_29, 8);
      expect(encoreToSec('00:01:00;02', 29.97, true)).toBeCloseTo(expectedMin1_29, 8);
      expect(secToEncore(encoreToSec('00:01:00;00', 29.97, true), 29.97, true)).toBe('00:01:00;02');
      // 整十分鐘與整小時保留 ;00
      expect(secToEncore(encoreToSec('00:10:00;00', 29.97, true), 29.97, true)).toBe('00:10:00;00');
      expect(secToEncore(encoreToSec('01:00:00;00', 29.97, true), 29.97, true)).toBe('01:00:00;00');
      expect(secToEncore(encoreToSec('01:01:00;00', 29.97, true), 29.97, true)).toBe('01:01:00;02');

      // 59.94 DF：非整十分鐘起始格為 ;04（第 3600 格）
      const fps59 = getExactFps(59.94);
      const expectedMin1_59 = 3600 / fps59;
      for (const ff of ['00', '01', '02', '03', '04']) {
        expect(encoreToSec(`00:01:00;${ff}`, 59.94, true)).toBeCloseTo(expectedMin1_59, 8);
      }
      expect(secToEncore(encoreToSec('00:01:00;00', 59.94, true), 59.94, true)).toBe('00:01:00;04');
      expect(secToEncore(encoreToSec('00:10:00;00', 59.94, true), 59.94, true)).toBe('00:10:00;00');
    });

    it('inspectTimecodeInput 在有效 DF 模式下拒絕非整十分鐘跳號格並回報清楚中文訊息', () => {
      const { inspectTimecodeInput, parseTimecodeInput } = tcMod;

      State.fps = 29.97;
      State.dropFrame = true;
      const r29 = inspectTimecodeInput('00:01:00;01');
      expect(r29).toMatchObject({ ok: false, reason: 'range', field: 'ff' });
      expect(r29.message).toContain('00–01');
      expect(r29.message).toContain('02');
      expect(parseTimecodeInput('00:01:00;00')).toBeNull();
      expect(parseTimecodeInput('00010001')).toBeNull();
      expect(parseTimecodeInput('00:01:00;02')).not.toBeNull();
      expect(parseTimecodeInput('00:10:00;00')).not.toBeNull();

      State.fps = 59.94;
      State.dropFrame = true;
      for (const ff of ['00', '01', '02', '03']) {
        const r59 = inspectTimecodeInput(`00:02:00;${ff}`);
        expect(r59).toMatchObject({ ok: false, reason: 'range', field: 'ff' });
        expect(r59.message).toContain('00–03');
        expect(r59.message).toContain('04');
      }
      expect(inspectTimecodeInput('00:02:00;04').ok).toBe(true);
    });

    it('clampTimecodeToProjectFps 與欄位內覆寫在 DF 下自動將跳號格推升至 dropFrames', () => {
      const { clampTimecodeToProjectFps, setupTimecodeInput } = tcMod;

      State.fps = 29.97;
      State.dropFrame = true;
      expect(clampTimecodeToProjectFps('00:01:00:00')).toBe('00:01:00;02');
      expect(clampTimecodeToProjectFps('-00:03:00:01')).toBe('-00:03:00;02');
      expect(clampTimecodeToProjectFps('00:10:00:00')).toBe('00:10:00;00');

      const input = document.createElement('input');
      input.value = '00:00:00;00';
      setupTimecodeInput(input);
      // 將分鐘個位由 0 覆寫為 1 -> 自動推升格數至 02
      input.setSelectionRange(4, 4);
      typeChar(input, '1');
      expect(input.value).toBe('00:01:00;02');
      expect(input.getAttribute('aria-invalid')).toBeNull();

      // 在格數十位打 0 再打 5 仍可輸入 05；若打 1 則夾回 02
      input.value = '00:01:00;10';
      input.setSelectionRange(9, 9);
      typeChar(input, '0');
      expect(input.value).toBe('00:01:00;02');
      typeChar(input, '5');
      expect(input.value).toBe('00:01:00;05');
      input.setSelectionRange(10, 10);
      typeChar(input, '1');
      expect(input.value).toBe('00:01:00;02');

      State.fps = 59.94;
      State.dropFrame = true;
      expect(clampTimecodeToProjectFps('00:01:00:02')).toBe('00:01:00;04');
      input.value = '00:00:00;00';
      input.setSelectionRange(4, 4);
      typeChar(input, '1');
      expect(input.value).toBe('00:01:00;04');
    });

    it('[M-10] 未聚焦滑鼠拖出框外放開或按右鍵不會殘留 selectOnMouseUp 全選狀態', () => {
      const { setupTimecodeInput } = tcMod;
      State.fps = 25;
      State.dropFrame = false;

      const input = document.createElement('input');
      input.value = '00:00:12:00';
      document.body.appendChild(input);
      setupTimecodeInput(input);

      // 1. 未聚焦按左鍵後拖到框外放開
      input.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
      document.body.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));

      // 之後輸入框已聚焦，使用者點在中間定位游標時不可被殘留旗標全選
      input.focus();
      input.setSelectionRange(4, 4);
      input.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));
      expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);

      // 2. 未聚焦時按右鍵（button=2）不應設定 selectOnMouseUp
      input.blur();
      input.dispatchEvent(new MouseEvent('mousedown', { button: 2, bubbles: true }));
      input.focus();
      input.setSelectionRange(6, 6);
      input.dispatchEvent(new MouseEvent('mouseup', { button: 2, bubbles: true }));
      expect([input.selectionStart, input.selectionEnd]).toEqual([6, 6]);
      input.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true }));
      expect([input.selectionStart, input.selectionEnd]).toEqual([6, 6]);
    });

    it('[L-1] tcclamped 於 input 正規化後才派發、超界貼上不污染合法欄位提示、多碼組字溢出不截斷後半碼', () => {
      const { setupTimecodeInput } = tcMod;
      State.fps = 24;
      State.dropFrame = false;

      const input = document.createElement('input');
      input.value = '00:00:00:20';
      setupTimecodeInput(input);

      // 1. 模擬 app.js 同時監聽 tcvalidation 與 tcclamped 更新提示文字
      const events = [];
      let hintText = 'default';
      let hintError = false;
      input.addEventListener('tcvalidation', (e) => {
        events.push('tcvalidation');
        if (e.detail && !e.detail.ok && e.detail.reason === 'range') {
          hintText = e.detail.message;
          hintError = true;
        } else {
          hintText = 'default';
          hintError = false;
        }
      });
      input.addEventListener('tcclamped', (e) => {
        events.push('tcclamped');
        hintText = `clamped:${e.detail.maxVal}`;
        hintError = false;
      });

      input.setSelectionRange(10, 10);
      typeChar(input, '9');
      expect(input.value).toBe('00:00:00:23');
      expect(events.at(-1)).toBe('tcclamped');
      expect(hintText).toBe('clamped:23');
      expect(hintError).toBe(false);

      // 2. 在合法輸入框貼上超界時碼被拒絕時，不把提示污染為紅字錯誤
      input.value = '00:00:01:00';
      input.dispatchEvent(new Event('tc-revalidate'));
      expect(hintText).toBe('default');
      expect(hintError).toBe(false);

      input.select();
      pasteInto(input, '00:60:00:00');
      expect(input.value).toBe('00:00:01:00');
      expect(input.getAttribute('aria-invalid')).toBeNull();
      expect(hintError).toBe(false);
      expect(hintText).toBe('default');

      // 3. shiftLeftZeroPrefixed：前導僅兩個 '0'（00:12:34:56）時組字推入 3 碼 '７８９' 應拒絕而非截斷成 78
      const imeInput = document.createElement('input');
      imeInput.value = '00:12:34:56';
      imeInput.setSelectionRange(11, 11);
      setupTimecodeInput(imeInput);

      imeInput.dispatchEvent(new CompositionEvent('compositionstart'));
      imeInput.value = '00:12:34:56７８９';
      imeInput.setSelectionRange(14, 14);
      imeInput.dispatchEvent(new CompositionEvent('compositionend', { data: '７８９' }));
      expect(imeInput.value).toBe('00:12:34:56');

      // 推入剛好 2 碼 '７８' 仍正常左移推入
      imeInput.setSelectionRange(11, 11);
      imeInput.dispatchEvent(new CompositionEvent('compositionstart'));
      imeInput.value = '00:12:34:56７８';
      imeInput.setSelectionRange(13, 13);
      imeInput.dispatchEvent(new CompositionEvent('compositionend', { data: '７８' }));
      expect(imeInput.value).toBe('12:34:56:78');
    });
  });

  describe('[H-4] 片段速度持續時間驗證與對話框紅框重驗清除', () => {
    let State, History, Menus, UI, Media, ProjectModule;

    const clickModalBtn = (label) => {
      const btn = [...document.querySelectorAll('#modalFoot button')].find(b => b.textContent === label);
      expect(btn).toBeTruthy();
      btn.click();
    };

    beforeEach(async () => {
      vi.resetModules();
      vi.useFakeTimers();
      document.body.innerHTML = `<style>${stylesCss}</style>${indexBodyHtml}`;
      HTMLElement.prototype.scrollIntoView = vi.fn();
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => new Proxy({
        measureText: () => ({ width: 1 }), createLinearGradient: () => ({ addColorStop() {} }),
      }, { get: (target, key) => target[key] || (() => {}) }));

      ({ State } = await import('../src/state.js'));
      ({ History } = await import('../src/history.js'));
      Menus = await import('../src/menus.js');
      UI = await import('../src/ui.js');
      ({ Media } = await import('../src/media.js'));
      ProjectModule = await import('../src/project.js');
      vi.spyOn(Media, 'seek').mockResolvedValue(true);
      vi.spyOn(Media, 'restoreSequenceEditState').mockResolvedValue(true);

      Object.assign(State, {
        tracks: [{ name: '字幕', visible: true }],
        cues: [],
        notes: [],
        clips: [],
        externalAudioState: [],
        videoTracks: [{ name: 'V1', visible: true }, { name: 'V2', visible: true }],
        duration: 20,
        fps: 25,
        dropFrame: false,
      });
      History.reset();
      const saving = ProjectModule.ensureProjectSaved();
      if (document.getElementById('modalBg')?.classList.contains('show')) clickModalBtn('稍後再說');
      await saving;
    });

    afterEach(() => {
      UI?.closeModal();
    });

    it('showClipSpeed 持續時間欄套用 dlg-tc-input，拒絕超界格數 99 誤當 99 秒，並在修改速度後清除紅框', async () => {
      const target = { id: 'c1', name: 'c1', path: 'C:/c1.mp4', in: 0, out: 10, dur: 10, offset: 0, vtrack: 0, speed: 1 };
      State.clips = [target];
      History.reset();

      Menus.showClipSpeed(target);
      await vi.advanceTimersByTimeAsync(0);

      const speedInput = document.getElementById('clipSpeedPercent');
      const durInput = document.getElementById('clipSpeedDuration');
      expect(durInput.classList.contains('dlg-tc-input')).toBe(true);

      // 輸入超界格數 '99'（25fps 上限為 24）
      durInput.select();
      typeChar(durInput, '9');
      typeChar(durInput, '9');
      expect(durInput.value).toBe('99');
      expect(durInput.getAttribute('aria-invalid')).toBe('true');

      // 觸發 change 不可 fallback 為 Number('99') = 99 秒改寫速度
      durInput.dispatchEvent(new Event('change', { bubbles: true }));
      expect(speedInput.value).toBe('100');

      // 點擊套用必須攔截並彈出 Toast，對話框保持開啟
      clickModalBtn('套用');
      await Promise.resolve();
      expect(document.getElementById('modalBg').classList.contains('show')).toBe(true);
      expect(document.getElementById('toast').textContent).toContain('99');
      expect(target.speed).toBe(1);
      expect(History.stack).toHaveLength(1);

      // 修改速度百分比 -> 程式寫入合法時碼並派發 tc-revalidate 清除紅框
      speedInput.value = '200';
      speedInput.dispatchEvent(new Event('input', { bubbles: true }));
      expect(durInput.value).toBe('00:00:05:00');
      expect(durInput.getAttribute('aria-invalid')).toBeNull();

      // 此時點擊套用應順利提交 2x 速度
      clickModalBtn('套用');
      await vi.advanceTimersByTimeAsync(0);
      expect(document.getElementById('modalBg').classList.contains('show')).toBe(false);
      expect(target.speed).toBe(2);
    });

    it('showClipFade 與 showCrossfade 拉動滑桿寫入時碼後自動清除殘留 aria-invalid 紅框', async () => {
      const cPrev = { id: 'p', name: 'prev', path: 'C:/p.mp4', in: 0, out: 10, dur: 10, offset: 0, vtrack: 0 };
      const cTarget = { id: 't', name: 'target', path: 'C:/t.mp4', in: 0, out: 10, dur: 10, offset: 10, vtrack: 0, fadeIn: 0, fadeOut: 0 };
      State.clips = [cPrev, cTarget];

      // 1. showClipFade
      Menus.showClipFade(cTarget);
      await vi.advanceTimersByTimeAsync(0);
      const cfIn = document.getElementById('cfIn');
      const cfInV = document.getElementById('cfInV');
      const cfOut = document.getElementById('cfOut');
      const cfOutV = document.getElementById('cfOutV');

      cfInV.select(); typeChar(cfInV, '9'); typeChar(cfInV, '9');
      cfOutV.select(); typeChar(cfOutV, '8'); typeChar(cfOutV, '8');
      expect(cfInV.getAttribute('aria-invalid')).toBe('true');
      expect(cfOutV.getAttribute('aria-invalid')).toBe('true');

      cfIn.value = '1'; cfIn.dispatchEvent(new Event('input', { bubbles: true }));
      cfOut.value = '1.5'; cfOut.dispatchEvent(new Event('input', { bubbles: true }));
      expect(cfInV.getAttribute('aria-invalid')).toBeNull();
      expect(cfOutV.getAttribute('aria-invalid')).toBeNull();
      UI.closeModal();

      // 2. showCrossfade
      Menus.showCrossfade(cTarget);
      await vi.advanceTimersByTimeAsync(0);
      const xfT = document.getElementById('xfT');
      const xfTV = document.getElementById('xfTV');
      xfTV.select(); typeChar(xfTV, '7'); typeChar(xfTV, '7');
      expect(xfTV.getAttribute('aria-invalid')).toBe('true');

      xfT.value = '1'; xfT.dispatchEvent(new Event('input', { bubbles: true }));
      expect(xfTV.getAttribute('aria-invalid')).toBeNull();
    });
  });

  describe('[H-11 / M-7 / M-8 / M-9] 混音器監聽獨奏同步、行內編輯、捲動／焦點還原與群組滾輪合併', () => {
    let State, History, on, normalizeAudioProject, mixer, mediaMock;

    beforeEach(async () => {
      vi.resetModules();
      mediaMock = {
        applyGains: vi.fn(),
        playing: false,
        activeSource: null,
        displayTime: () => 0,
        getSources: () => [],
        externalAudio: { list: () => [], get: () => null },
        tracks: [],
        projectAudioInterpretation: vi.fn(),
        clearNativeMeter: vi.fn(),
      };
      vi.doMock('../src/media.js', () => ({ Media: mediaMock, Wave: {} }));
      vi.doMock('../src/timeline-renderer.js', () => ({ drawTimeline: vi.fn(), drawRuler: vi.fn() }));

      document.body.innerHTML = `<style>${stylesCss}</style>`
        + '<div id="toast"></div><div id="atList"></div>'
        + '<div id="modalBg"><div class="modal"><div id="modalTitle"></div><div id="modalBody"></div><div id="modalFoot"></div></div></div>'
        + '<div id="mixerPanel" class="float-panel mixer-panel show">'
        + '  <div class="fp-body">'
        + '    <div id="mixerMonitorBar" class="mixer-monitor-bar"></div>'
        + '    <button data-act="mixer-muteall"></button>'
        + '    <div id="mixerStrips" class="mixer-strips"></div>'
        + '  </div>'
        + '</div>';

      ({ State, normalizeAudioProject } = await import('../src/state.js'));
      ({ History } = await import('../src/history.js'));
      ({ on } = await import('../src/events.js'));
      const { createProjectAudioInterpretation } = await import('../src/project-audio.js');
      mediaMock.projectAudioInterpretation.mockImplementation(() => createProjectAudioInterpretation({
        audioProject: State.audioProject,
        mediaTracks: mediaMock.tracks,
      }));
      mixer = await import('../src/mixer.js');
      on('history:record', label => History.record(label));
    });

    it('[H-11] 切換單選監聽群組實際清除殘留群組／單軌 solo 時，補發 audio:busChanged 並記錄 History', () => {
      State.audioProject = normalizeAudioProject({
        buses: Array.from({ length: 4 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1, muted: false, solo: false })),
        exportLayout: {
          streams: [
            { id: 'g1', role: '2.0FM', language: 'cmn', layout: 'stereo', name: '2.0FM-國語', busIds: ['b1', 'b2'] },
            { id: 'g2', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['b3', 'b4'] },
          ],
        },
        monitor: { mode: 'all', groupIds: [] },
      });
      State.audioProject.exportLayout.streams[1].solo = true;
      State.audioProject.buses[3].solo = true;
      History.reset();
      mixer.renderMixer();

      const busEvents = [];
      on('audio:busChanged', detail => busEvents.push(detail));

      // 點擊單選監聽 g1 -> 自動清除 g2.solo 與 b4.solo，並必須發出對應通知與 History
      document.querySelector('#mixerMonitorBar [data-monitor-group-id="g1"]').click();
      expect(State.audioProject.exportLayout.streams[1].solo).toBe(false);
      expect(State.audioProject.buses[3].solo).toBe(false);
      expect(busEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ field: 'groupSolo', value: { groupId: 'g2', solo: false } }),
        expect.objectContaining({ busId: 'b4', field: 'solo', value: false }),
      ]));
      expect(History.stack).toHaveLength(2);

      // 當無任何 solo 殘留時，單純切換監聽群組不發 audio:busChanged 也不新增 History
      busEvents.length = 0;
      document.querySelector('#mixerMonitorBar [data-monitor-group-id="g2"]').click();
      expect(busEvents).toHaveLength(0);
      expect(History.stack).toHaveLength(2);
    });

    it('[M-7] 行內 dB 輸入不巢狀於 button 內、重繪取消不重入畫出雙倍通道條、未改值不吞相鄰點擊、0 dB 雙擊不卡死', () => {
      State.audioProject = normalizeAudioProject({
        buses: [
          { id: 'b1', name: 'A1', volume: 1, muted: false, solo: false },
          { id: 'b2', name: 'A2', volume: 0.5, muted: false, solo: false },
        ],
        exportLayout: { streams: [] },
      });
      History.reset();
      mixer.renderMixer();

      const strip0 = () => document.querySelectorAll('#mixerStrips .mx-strip')[0];
      let faderVal = strip0().querySelector('.mx-fader-val');
      faderVal.click();

      // 1. inlineInput 位於 .mx-readout-box 且具備 aria-label，不巢狀於 <button> 內，faderVal 確實隱藏
      let inlineInput = strip0().querySelector('.mx-fader-inline-input');
      expect(inlineInput).toBeTruthy();
      expect(inlineInput.parentElement.classList.contains('mx-readout-box')).toBe(true);
      expect(faderVal.querySelector('.mx-fader-inline-input')).toBeNull();
      expect(inlineInput.getAttribute('aria-label')).toContain('A1');
      expect(faderVal.hidden).toBe(true);
      expect(getComputedStyle(faderVal).display).toBe('none');

      // 2. 編輯期間外部觸發 renderMixer()：不因 wrap.innerHTML='' 同步 blur 重入畫出 4 條通道條
      inlineInput.value = '-6';
      mixer.renderMixer();
      expect(document.querySelectorAll('#mixerStrips .mx-strip')).toHaveLength(2);
      expect(State.audioProject.buses[0].volume).toBe(1);
      expect(History.stack).toHaveLength(1);

      // 3. 輸入等價未變動值（如 '0.0' 於 0.0 dB 軌道）並點擊相鄰 .mx-mute：不重繪吞掉點擊
      faderVal = strip0().querySelector('.mx-fader-val');
      const muteBtnBefore = strip0().querySelector('.mx-mute');
      faderVal.click();
      inlineInput = strip0().querySelector('.mx-fader-inline-input');
      inlineInput.value = '0.0';
      inlineInput.dispatchEvent(new FocusEvent('blur'));
      // DOM 未被多餘拆建，相鄰靜音鈕仍為同一 connected 節點且點擊生效
      expect(muteBtnBefore.isConnected).toBe(true);
      expect(strip0().querySelector('.mx-fader-inline-input')).toBeNull();
      expect(faderVal.hidden).toBe(false);
      expect(getComputedStyle(faderVal).display).not.toBe('none');
      muteBtnBefore.click();
      expect(State.audioProject.buses[0].muted).toBe(true);

      // 4. 對已是 0.0 dB 的軌道雙擊（click 開啟 inlineInput 後緊接 dblclick）立即收起並還原 0.0 dB
      faderVal = strip0().querySelector('.mx-fader-val');
      faderVal.click();
      expect(strip0().querySelector('.mx-fader-inline-input')).not.toBeNull();
      faderVal.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      expect(strip0().querySelector('.mx-fader-inline-input')).toBeNull();
      expect(faderVal.hidden).toBe(false);
      expect(faderVal.textContent).toBe('0.0 dB');

      // 瀏覽器真實雙擊第二下落在剛插入的 inlineInput 上（使用者尚未打字）同樣收起並回 0.0 dB
      faderVal.click();
      inlineInput = strip0().querySelector('.mx-fader-inline-input');
      inlineInput.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      expect(strip0().querySelector('.mx-fader-inline-input')).toBeNull();
      expect(faderVal.hidden).toBe(false);
      expect(faderVal.textContent).toBe('0.0 dB');
    });

    it('[M-8] refreshBusViews 不雙重呼叫 renderMixer、重繪保留 64 軌捲動位置，並完整還原推子／群組／監聽列焦點', () => {
      State.audioProject = normalizeAudioProject({
        buses: Array.from({ length: 64 }, (_, i) => ({ id: `b${i + 1}`, name: `A${i + 1}`, volume: 1, muted: false, solo: false })),
        exportLayout: {
          streams: [
            { id: 'g1', role: '5.1FM', language: 'cmn', layout: '5.1', name: '5.1FM-國語', busIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'] },
            { id: 'g2', role: '5.1FM', language: 'eng', layout: '5.1', name: '5.1FM-英語', busIds: ['b7', 'b8', 'b9', 'b10', 'b11', 'b12'] },
          ],
        },
        monitor: { mode: 'all', groupIds: [] },
      });
      History.reset();
      mixer.renderAudioTracks();

      const stripsWrap = document.getElementById('mixerStrips');
      const fpBody = stripsWrap.parentElement;

      // 1. 觀察 #mixerStrips 清空重建與 ticker:wake 次數：單次靜音點擊只應觸發 1 次 renderMixer（非雙重呼叫）
      let wakeCount = 0;
      on('ticker:wake', () => { wakeCount++; });
      const observer = new MutationObserver(() => {});
      observer.observe(stripsWrap, { childList: true });
      stripsWrap.querySelector('.mx-mute').click();
      const clearRecords = observer.takeRecords().filter(rec => rec.removedNodes.length > 0);
      observer.disconnect();
      expect(wakeCount).toBe(1);
      expect(clearRecords).toHaveLength(1);

      // 2. 64 軌水平與垂直捲動位置保留
      stripsWrap.scrollLeft = 480;
      fpBody.scrollTop = 165;
      mixer.renderMixer();
      expect(stripsWrap.scrollLeft).toBe(480);
      expect(fpBody.scrollTop).toBe(165);

      // 3. 擴充焦點還原：通道條控制、群組列頭控制、監聽列按鈕
      for (const sel of ['.mx-fader', '.mx-fader-val', '.mx-clip-indicators']) {
        const target = stripsWrap.querySelectorAll('.mx-strip')[2].querySelector(sel);
        target.focus();
        mixer.renderMixer();
        const restored = stripsWrap.querySelectorAll('.mx-strip')[2].querySelector(sel);
        expect(document.activeElement).toBe(restored);
      }

      for (const sel of ['.mx-grp-collapse', '.mx-grp-mute', '.mx-grp-solo', '.mx-grp-vol']) {
        const target = stripsWrap.querySelector('.mx-group-section[data-group-id="g2"]').querySelector(sel);
        target.focus();
        mixer.renderMixer();
        const restored = stripsWrap.querySelector('.mx-group-section[data-group-id="g2"]').querySelector(sel);
        expect(document.activeElement).toBe(restored);
      }

      for (const sel of ['[data-monitor-group-id="g2"]', '[data-monitor-mode="all"]', '.mx-mon-mono', '.mx-mon-follow', '.mx-mon-filter']) {
        const target = document.querySelector(`#mixerMonitorBar ${sel}`);
        target.focus();
        mixer.renderMixer();
        expect(document.activeElement).toBe(document.querySelector(`#mixerMonitorBar ${sel}`));
      }

      // 焦點在外部控制時絕不搶回
      const externalBtn = document.createElement('button');
      document.body.appendChild(externalBtn);
      externalBtn.focus();
      mixer.renderMixer();
      expect(document.activeElement).toBe(externalBtn);
    });

    it('[M-9] 群組音量滾輪同步走 History.recordCoalesced 合併紀錄，且 dblclick 驗證群組 ownership', () => {
      State.audioProject = normalizeAudioProject({
        buses: [
          { id: 'b1', name: 'A1', volume: 1 },
          { id: 'b2', name: 'A2', volume: 1 },
        ],
        exportLayout: {
          streams: [
            { id: 'g1', role: '2.0FM', language: 'cmn', layout: 'stereo', name: '2.0FM-國語', busIds: ['b1', 'b2'], volume: 1 },
          ],
        },
      });
      History.reset();
      mixer.renderMixer();

      const grpVolBtn = () => document.querySelector('.mx-group-section[data-group-id="g1"] .mx-grp-vol');

      // 連續滾輪微調 3 次：無需等待任何計時器，同步寫入並合併為單一 History 步驟
      grpVolBtn().dispatchEvent(new WheelEvent('wheel', { deltaY: -1, cancelable: true }));
      expect(History.stack).toHaveLength(2);
      grpVolBtn().dispatchEvent(new WheelEvent('wheel', { deltaY: -1, cancelable: true }));
      grpVolBtn().dispatchEvent(new WheelEvent('wheel', { deltaY: -1, cancelable: true }));
      expect(History.stack).toHaveLength(2);
      expect(20 * Math.log10(State.audioProject.exportLayout.streams[0].volume)).toBeCloseTo(1.5, 1);

      // 雙擊歸零產生獨立新步驟，之後再滾輪不會覆寫雙擊步驟
      grpVolBtn().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      expect(State.audioProject.exportLayout.streams[0].volume).toBe(1);
      expect(History.stack).toHaveLength(3);

      grpVolBtn().dispatchEvent(new WheelEvent('wheel', { deltaY: 1, cancelable: true }));
      expect(History.stack).toHaveLength(4);

      // Ownership 防護：群組已被替換後，舊按鈕收到晚到 dblclick 不得修改新狀態或寫入 History
      const staleBtn = grpVolBtn();
      State.audioProject.exportLayout.streams = [
        { ...State.audioProject.exportLayout.streams[0], volume: 0.5 },
      ];
      const stepsBefore = History.stack.length;
      staleBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      expect(State.audioProject.exportLayout.streams[0].volume).toBe(0.5);
      expect(History.stack).toHaveLength(stepsBefore);
    });
  });
});
