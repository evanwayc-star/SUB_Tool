// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import textEncoding from '../shared/text-encoding.cjs';
import audioGroups from '../shared/audio-groups.cjs';
import { recognitionCheckpointKey } from '../src/speech-recognition-checkpoints.js';
import { SubFormats, computeAssEventsDigest } from '../src/formats.js';
import { buildSubtitleImportPlan } from '../src/project-intake-engine.js';
import {
  normalizeCue,
  pairSubtitleCues,
  buildSubtitleComparisonPlan,
  createSubtitleCompareSession,
} from '../src/subtitle-comparison-engine.js';

const { decodeText } = textEncoding;
const { normalizeGroupRole, audioGroupDisposition } = audioGroups;

// Construct authentic Big5 (CP950) byte sequences without external iconv dependency:
// "中文字幕測試" in Big5: 中(A4 A4) 文(A4 E5) 字(A6 72) 幕(B9 F5) 測(B4 FA) 試(B8 D5)
const BIG5_CHINESE_SUBTITLE = new Uint8Array([
  0x31, 0x0d, 0x0a, // "1\r\n"
  0x30, 0x30, 0x3a, 0x30, 0x30, 0x3a, 0x30, 0x31, 0x2c, 0x30, 0x30, 0x30,
  0x20, 0x2d, 0x2d, 0x3e, 0x20,
  0x30, 0x30, 0x3a, 0x30, 0x30, 0x3a, 0x30, 0x33, 0x2c, 0x30, 0x30, 0x30, 0x0d, 0x0a,
  0xa4, 0xa4, 0xa4, 0xe5, 0xa6, 0x72, 0xb9, 0xf5, 0xb4, 0xfa, 0xb8, 0xd5, 0x0d, 0x0a,
]);

let State, SM, History, Project, ProjectModule, AudioRouting, AudioRoutingEngine, Mixer, Media, UI, Subio, Substyle, Model;

const clickButtonByText = label => {
  const btn = [...document.querySelectorAll('#modalFoot button, dialog.confirmation-dialog button')].find(
    b => b.textContent.trim() === label
  );
  btn?.click();
  return btn;
};

beforeAll(async () => {
  const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.load = vi.fn();
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal ||= function () { this.open = true; };
    HTMLDialogElement.prototype.close ||= function () {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    };
  }
  HTMLCanvasElement.prototype.getContext = () => new Proxy(
    { measureText: () => ({ width: 10 }), createLinearGradient: () => ({ addColorStop() {} }) },
    { get: (t, k) => t[k] || (() => {}) }
  );

  SM = await import('../src/state.js');
  ({ State } = SM);
  ({ History } = await import('../src/history.js'));
  ProjectModule = await import('../src/project.js');
  ({ Project } = ProjectModule);
  ({ AudioRouting } = await import('../src/audio-routing.js'));
  AudioRoutingEngine = await import('../src/audio-routing-engine.js');
  Mixer = await import('../src/mixer.js');
  ({ Media } = await import('../src/media.js'));
  UI = await import('../src/ui.js');
  Subio = await import('../src/subio.js');
  Substyle = await import('../src/substyle.js');
  Model = await import('../src/subtitle-model.js');
  const { on } = await import('../src/events.js');
  on('history:record', label => History.record(label));
});

beforeEach(() => {
  UI.closeModal();
  delete window.subtool;
  Object.assign(State, {
    cues: [],
    tracks: [SM.newTrack('軌道 1')],
    trackCount: 1,
    listTrack: 0,
    notes: [],
    clips: [],
    videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
    externalAudioState: [],
    externalAudioEnd: 0,
    fps: 25,
    dropFrame: false,
    duration: 10,
    mediaName: null,
    mediaPath: null,
    mediaSize: 0,
    subMode: false,
    presetEdit: null,
  });
  SM.resetAudioProject();
  SM.clearSelection();
  History.reset();
  Project.establishCleanBaseline();
});

afterEach(() => {
  UI.closeModal();
  vi.restoreAllMocks();
});

describe('Batch D Deep Audit Regressions', () => {
  it('1. [H-10] AudioRouting.setBusCount blocks reducing locked buses, syncs views, and records History', async () => {
    const applyGainsSpy = vi.spyOn(Media, 'applyGains').mockImplementation(() => {});
    const mixerPanel = document.getElementById('mixerPanel');
    mixerPanel?.classList.add('show');

    const expanded = await AudioRouting.setBusCount(4);
    expect(expanded).toBe(true);
    expect(State.audioProject.buses).toHaveLength(4);
    expect(applyGainsSpy).toHaveBeenCalled();
    expect(History.stack.at(-1)?.label).toBe('設定專案音軌數：4 軌');
    expect(document.querySelectorAll('#mixerStrips .mx-strip')).toHaveLength(4);

    // Lock A3 (index 2) and attempt to reduce from 4 -> 2
    State.audioProject.buses[2].locked = true;
    History.record('鎖定 A3');
    const historyLenBefore = History.stack.length;
    const toastSpy = vi.spyOn(UI, 'showToast');

    const directEngine = AudioRoutingEngine.resizeProjectAudioBuses(State.audioProject, 2);
    expect(directEngine.changed).toBe(false);
    expect(directEngine.lockedBuses).toEqual(['A3']);
    expect(directEngine.error).toContain('A3');

    const blocked = await AudioRouting.setBusCount(2);
    expect(blocked).toBe(false);
    expect(State.audioProject.buses).toHaveLength(4);
    expect(History.stack).toHaveLength(historyLenBefore);
    expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('A3'), 'error');

    // Unlock A3 and reduce 4 -> 2 via confirmation dialog
    State.audioProject.buses[2].locked = false;
    const reducingPromise = AudioRouting.setBusCount(2);
    await Promise.resolve();
    clickButtonByText('減少音軌');
    expect(await reducingPromise).toBe(true);
    expect(State.audioProject.buses).toHaveLength(2);
    expect(History.stack.at(-1)?.label).toBe('設定專案音軌數：2 軌');
    expect(document.querySelectorAll('#mixerStrips .mx-strip')).toHaveLength(2);

    // Undo restores 4 buses cleanly
    History.undo();
    expect(State.audioProject.buses).toHaveLength(4);
  });

  it('2. [H-11] _projectContentString ignores pure audioProject.monitor and stream.collapsed view flags while preserving them in serialized project files', async () => {
    State.audioProject = SM.normalizeAudioProject({
      mode: 'manual',
      buses: [
        { id: 'ab1', name: 'A1', volume: 1 },
        { id: 'ab2', name: 'A2', volume: 1 },
        { id: 'ab3', name: 'A3', volume: 1 },
        { id: 'ab4', name: 'A4', volume: 1 },
      ],
      sourceMaps: {},
      exportLayout: {
        streams: [
          { id: 'g1', role: '2.0FM', language: 'cmn', layout: 'stereo', name: '2.0FM-國語', busIds: ['ab1', 'ab2'] },
          { id: 'g2', role: '2.0FM', language: 'eng', layout: 'stereo', name: '2.0FM-英語', busIds: ['ab3', 'ab4'] },
        ],
      },
    });
    History.reset();
    Project.establishCleanBaseline();
    expect(ProjectModule.isProjectDirty()).toBe(false);

    // Mutate only monitor state (group switch, monoCheck, followSubtitleLanguage) and stream.collapsed
    State.audioProject.monitor = {
      mode: 'group',
      groupIds: ['g2'],
      lfeEnabled: true,
      monoCheck: true,
      followSubtitleLanguage: true,
    };
    State.audioProject.exportLayout.streams[0].collapsed = true;
    expect(ProjectModule.isProjectDirty()).toBe(false);

    // Verify Project.saveAs still writes monitor and collapsed to disk without stripping them
    let writtenBytes = null;
    const dlSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const origCreateObjectURL = URL.createObjectURL;
    let capturedBlob = null;
    URL.createObjectURL = vi.fn(blob => {
      capturedBlob = blob;
      return 'blob:test-project';
    });
    URL.revokeObjectURL = vi.fn();
    try {
      await Project.saveAs();
      expect(dlSpy).toHaveBeenCalledOnce();
      writtenBytes = new Uint8Array(await capturedBlob.arrayBuffer());
    } finally {
      URL.createObjectURL = origCreateObjectURL;
    }
    const savedDoc = JSON.parse(decodeText(writtenBytes));
    expect(savedDoc.audioProject.monitor).toMatchObject({
      mode: 'group',
      groupIds: ['g2'],
      monoCheck: true,
      followSubtitleLanguage: true,
    });
    expect(savedDoc.audioProject.exportLayout.streams[0].collapsed).toBe(true);
    expect(ProjectModule.isProjectDirty()).toBe(false);

    // Actual content change (bus volume) still marks project dirty
    State.audioProject.buses[0].volume = 0.5;
    History.record('調整音量');
    expect(ProjectModule.isProjectDirty()).toBe(true);
  });

  it('3. [H-12a] recognitionCheckpointKey incorporates preferredBuiltinModel under SCHEMA v3', async () => {
    const samples = new Float32Array([0.1, -0.2, 0.3, -0.4]);
    const chunk = { start: 1.5, end: 4.5 };
    const baseOpts = {
      provider: 'builtin',
      taskMode: 'transcribe',
      builtinModel: 'whisper',
      language: 'zh',
      prompt: '',
      temperature: 0,
      vocalFilter: false,
    };

    const keyDefault = await recognitionCheckpointKey(samples, chunk, { ...baseOpts, preferredBuiltinModel: '' });
    const keyBase = await recognitionCheckpointKey(samples, chunk, { ...baseOpts, preferredBuiltinModel: 'onnx-community/whisper-base' });
    const keySmall = await recognitionCheckpointKey(samples, chunk, { ...baseOpts, preferredBuiltinModel: 'onnx-community/whisper-small' });
    const keyTurbo = await recognitionCheckpointKey(samples, chunk, { ...baseOpts, preferredBuiltinModel: 'onnx-community/whisper-large-v3-turbo' });
    const keyLarge = await recognitionCheckpointKey(samples, chunk, { ...baseOpts, preferredBuiltinModel: 'onnx-community/whisper-large-v3' });

    const allKeys = [keyDefault, keyBase, keySmall, keyTurbo, keyLarge];
    expect(allKeys.every(k => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k))).toBe(true);
    expect(new Set(allKeys).size).toBe(5);
  });

  it('4. [H-12b] SUBTOOL-META eventsDigest detects external ASS edits and parseASS skips background helper layers', () => {
    const tracks = [{
      ...Substyle.STYLE_DEFAULTS,
      name: 'CH_國語-對白',
      visible: true,
      locked: false,
      bgBox: true,
      bgColor: '#112233',
      bgAlpha: 0.75,
    }];
    const cues = [
      { id: 'c1', start: 1, end: 3, text: '原始第一句', track: 0, timed: true },
      { id: 'c2', start: 4, end: 6, text: '原始第二句', track: 0, timed: true },
    ];
    const backgroundLayouts = {
      c1: { lineIndex: 0, height: 64, offsetY: -8, textLines: [{ x: 960, cy: 960, hAlign: 5 }] },
      c2: { lineIndex: 0, height: 64, offsetY: -8, textLines: [{ x: 960, cy: 960, hAlign: 5 }] },
    };

    const ass = SubFormats.toASS(cues, 25, tracks, 1920, 1080, {
      includeMetadata: true,
      backgroundLayouts,
    });

    // Unmodified round-trip (even with CRLF conversion) validates eventsDigest
    const crlfAss = ass.replace(/\r?\n/g, '\r\n');
    const intact = SubFormats.parseASS(crlfAss);
    expect(intact.subtool?.eventsDigest).toMatch(/^[0-9a-f]{16}$/);
    expect(intact.subtool?.eventsDigest).toBe(computeAssEventsDigest(crlfAss));
    expect(buildSubtitleImportPlan(intact, { fps: 25, target: 'new' }).usedMetadata).toBe(true);

    // Backward compatibility: legacy metadata without eventsDigest still works
    const legacyMeta = structuredClone(intact.subtool);
    delete legacyMeta.eventsDigest;
    const legacyB64 = Buffer.from(JSON.stringify(legacyMeta), 'utf8').toString('base64');
    const legacyAss = ass
      .replace(/^; SUBTOOL-META:.*\r?\n/gm, '')
      .replace('YCbCr Matrix: None', `YCbCr Matrix: None\n; SUBTOOL-META:1:1/1:${legacyB64}`);
    const parsedLegacy = SubFormats.parseASS(legacyAss);
    expect(parsedLegacy.subtool).toBeTruthy();
    expect(buildSubtitleImportPlan(parsedLegacy, { fps: 25, target: 'new' }).usedMetadata).toBe(true);

    // External editor modifies foreground Dialogue text -> eventsDigest mismatches -> falls back to actual Dialogue without duplicating bgBox helpers!
    const externallyEdited = ass.replace(/(Dialogue:\s*201,[^\n]*\})原始第一句/, '$1Aegisub 修改後台詞');
    const parsedEdited = SubFormats.parseASS(externallyEdited);
    expect(parsedEdited.subtool).toBeUndefined();
    expect(parsedEdited.subtoolMetadataIssues).toEqual([
      expect.objectContaining({ code: 'stale-metadata' }),
    ]);
    const fallbackPlan = buildSubtitleImportPlan(parsedEdited, { fps: 25, target: 'new' });
    expect(fallbackPlan.usedMetadata).toBe(false);
    expect(fallbackPlan.subtoolMetadataIssues).toHaveLength(1);
    // Only 2 foreground cues (no duplicate background helper cues!) and background box style is preserved
    expect(fallbackPlan.cues.map(c => c.text)).toEqual(['Aegisub 修改後台詞', '原始第二句']);
    expect(fallbackPlan.cues[0].style?.bgBox).toBe(true);

    // Legacy Layer 0 *_Box helper is also skipped while normal user \1a&HFF& cue is preserved
    const mixedExternalAss = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,60,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,0,2,20,20,40,1
Style: Default_Box,Arial,60,&H00FFFFFF,&H00FFFFFF,&H80000000,&H80000000,-1,0,0,0,100,100,0,0,3,2,0,2,20,20,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default_Box,,0,0,0,,{\\1a&HFF&}有底框台詞
Dialogue: 1,0:00:01.00,0:00:02.00,Default,,0,0,0,,有底框台詞
Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\1a&HFF&\\bord3}使用者鏤空特效字
`;
    const parsedMixed = SubFormats.parseASS(mixedExternalAss);
    expect(parsedMixed.map(c => c.text)).toEqual(['有底框台詞', '使用者鏤空特效字']);
  });

  it('5. [M-16] _openImportModal enforces #importPresetSel over external ASS/VTT p.style and promotes shared external ASS styles to new track', () => {
    const customPreset = {
      name: '電視台標準黃字',
      style: { ...Substyle.STYLE_DEFAULTS, font: '思源黑體', fontSize: 64, color: '#ffee00', outline: 4 },
    };
    Substyle.savePresets([customPreset]);

    const externalAss = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: ExtMain,Arial,42,&H0000FF00,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,1,0,2,20,20,54,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,ExtMain,,0,0,0,,外部第一句
Dialogue: 0,0:00:03.00,0:00:04.00,ExtMain,,0,0,0,,{\\i1}外部斜體句
`;

    try {
      // (A) External ASS -> new track with selectedPreset: preset wins over 19-field p.style, cue.style is pruned
      const parsedA = Subio._parseSubtitleText(externalAss, 'ass');
      Subio._openImportModal('匯入外部 ASS', parsedA, 'ass');
      document.getElementById('importTkSel').value = 'new';
      document.getElementById('importPresetSel').value = Substyle.presetIdentity(customPreset);
      clickButtonByText('匯入');

      const newTrackIdxA = State.tracks.length - 1;
      const newCuesA = State.cues.filter(c => c.track === newTrackIdxA);
      expect(newCuesA).toHaveLength(2);
      for (const cue of newCuesA) {
        expect(cue.style).toBeUndefined();
        expect(Substyle.effStyle(cue, State.tracks[newTrackIdxA])).toMatchObject({
          font: '思源黑體',
          fontSize: 64,
          color: '#ffee00',
          outline: 4,
        });
      }

      // (B) External ASS -> existing track 0 with selectedPreset: preset wins and stores minimal diff via planCueStyleAssignment
      Object.assign(State.tracks[0], { font: '更紗黑體', fontSize: 80, color: '#ffffff', outline: 4 });
      const parsedB = Subio._parseSubtitleText(externalAss, 'ass');
      Subio._openImportModal('匯入外部 ASS 到既有軌', parsedB, 'ass');
      document.getElementById('importTkSel').value = '0';
      document.getElementById('importPresetSel').value = Substyle.presetIdentity(customPreset);
      clickButtonByText('匯入');

      const track0Cues = State.cues.filter(c => c.track === 0);
      expect(track0Cues).toHaveLength(2);
      for (const cue of track0Cues) {
        // outline: 4 matches track 0 so it is NOT redundantly stored on cue.style
        expect(cue.style).toEqual({ font: '思源黑體', fontSize: 64, color: '#ffee00' });
        expect(Substyle.effStyle(cue, State.tracks[0])).toEqual(customPreset.style);
      }

      // (C) External ASS -> new track WITHOUT preset: shared style keys promoted to track, redundant cue.style pruned
      const parsedC = Subio._parseSubtitleText(externalAss, 'ass');
      Subio._openImportModal('匯入外部 ASS 不套用樣式', parsedC, 'ass');
      document.getElementById('importTkSel').value = 'new';
      document.getElementById('importPresetSel').value = '';
      clickButtonByText('匯入');

      const newTrackIdxC = State.tracks.length - 1;
      const trkC = State.tracks[newTrackIdxC];
      const cuesC = State.cues.filter(c => c.track === newTrackIdxC);
      expect(trkC).toMatchObject({ fontSize: 42, color: '#00ff00', bold: false });
      expect(cuesC[0].style).toBeUndefined();
      expect(cuesC[1].style).toEqual({ italic: true });
    } finally {
      Substyle.savePresets([]);
    }
  });

  it('6. [M-17a] syncSourceGroupsToProject guards locked buses and normalizeGroupRole / UI syncs incompatible layout/role & disposition', () => {
    vi.useFakeTimers();
    try {
      // Role/layout normalization rules
      expect(normalizeGroupRole('HI', '5.1', 'HI', 'hearing_impaired')).toBe('5.1FM');
      expect(normalizeGroupRole('VI-N', '2.1', 'VI-N', 'visual_impaired')).toBe('2.1FM');
      expect(normalizeGroupRole('5.1FM', 'stereo')).toBe('2.0FM');
      expect(normalizeGroupRole('2.0FM', 'mono')).toBe('mono');
      expect(normalizeGroupRole('HI', 'stereo')).toBe('HI');
      expect(audioGroupDisposition({ role: '5.1FM', layout: '5.1', disposition: 'hearing_impaired' })).toBe('');
      expect(audioGroupDisposition({ role: 'HI', layout: 'stereo' })).toBe('hearing_impaired');

      // Locked bus protection in syncSourceGroupsToProject (replace & append)
      let proj = SM.registerAudioSource({ mode: 'manual', buses: [], sourceMaps: {}, exportLayout: { streams: [] } }, 'srcA', 2, { forceBusCount: true });
      proj = AudioRoutingEngine.resizeProjectAudioBuses(proj, 3).project;
      proj.exportLayout = {
        streams: [{ id: 's1', layout: 'mono', role: 'mono', busIds: ['ab1'] }],
      };
      // ab1 is assigned & locked; ab2 is unassigned & locked; ab3 is unassigned & unlocked
      proj.buses[0].locked = true;
      proj.buses[1].locked = true;
      proj.buses[2].locked = false;

      const adapter = AudioRoutingEngine.AudioRoutingModel.createProjectAdapter(proj);
      adapter.setSourceGroups('srcA', [{
        id: 'sg-1',
        role: '2.0FM',
        layout: 'stereo',
        language: 'cmn',
        name: '2.0FM-國語',
        channels: [
          { sourceStream: 0, sourceChannel: 0 },
          { sourceStream: 0, sourceChannel: 1 },
        ],
      }]);

      const replaceRes = adapter.syncSourceGroupsToProject('srcA', { mode: 'replace' });
      expect(replaceRes).toEqual({
        ok: false,
        error: '目標專案音軌已鎖定，請先解鎖再套用編組。',
      });

      // Append mode skips locked free bus ab2, uses unlocked ab3 + newly allocated ab4!
      const appendRes = adapter.syncSourceGroupsToProject('srcA', { mode: 'append' });
      expect(appendRes).toEqual({ ok: true, count: 1 });
      const current = adapter.current();
      expect(current.buses).toHaveLength(4);
      const appendedStream = current.exportLayout.streams[1];
      expect(appendedStream.busIds).toEqual([current.buses[2].id, current.buses[3].id]);

      // UI: switching .audio-output-layout from mono (HI / hearing_impaired) to 5.1 updates role dropdown and clears disposition
      State.audioProject = SM.normalizeAudioProject({
        mode: 'manual',
        buses: Array.from({ length: 6 }, (_, i) => ({ id: `ab${i + 1}`, name: `A${i + 1}` })),
        sourceMaps: {},
        exportLayout: {
          streams: [{ id: 'out1', layout: 'mono', role: 'HI', disposition: 'hearing_impaired', name: 'HI', busIds: ['ab1'] }],
        },
      });
      AudioRouting.openOutputSettings();
      vi.runAllTimers();

      const layoutSel = document.querySelector('.audio-output-layout');
      expect(document.querySelector('.audio-output-role').value).toBe('HI');
      layoutSel.value = '5.1';
      layoutSel.dispatchEvent(new Event('change'));
      vi.runAllTimers();

      expect(document.querySelector('.audio-output-role').value).toBe('5.1FM');
      const startSel = document.querySelector('.audio-output-start');
      startSel.value = 'ab1';
      startSel.dispatchEvent(new Event('change'));
      clickButtonByText('儲存輸出設定');

      expect(State.audioProject.exportLayout.streams[0]).toMatchObject({
        layout: '5.1',
        role: '5.1FM',
        busIds: ['ab1', 'ab2', 'ab3', 'ab4', 'ab5', 'ab6'],
      });
      expect(State.audioProject.exportLayout.streams[0].disposition).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('7. [M-17b] Screen text dialog runTestCurrentFrame auto-saves unsaved API key in hybrid mode and prompts when missing', async () => {
    const saveSettings = vi.fn(async payload => ({
      hasApiKey: { gemini: Boolean(payload.apiKey) },
    }));
    const testFrame = vi.fn(async () => ({
      text: '混合辨識測試成功',
      backend: 'PP-OCRv5 + Gemini',
      elapsedMs: 42,
    }));
    window.subtool = {
      isDesktop: true,
      getScreenTextSettings: vi.fn(async () => ({
        provider: 'hybrid-gemini',
        model: 'gemini-2.5-flash',
        sourceLang: 'zh',
        sampleFps: 2,
        frameWidth: 1280,
        smartAccuracy: true,
        contentMode: 'faithful',
        hasApiKey: { gemini: false, openai: false },
      })),
      previewScreenTextFrame: vi.fn(async () => ({ previewJpeg: 'AAAA' })),
      saveScreenTextSettings: saveSettings,
      testScreenTextFrame: testFrame,
      cancelScreenText: vi.fn(async () => {}),
    };

    const clip = {
      id: 'clip-1',
      name: 'sample.mp4',
      path: 'C:/video/sample.mp4',
      in: 0,
      out: 10,
      dur: 10,
      offset: 0,
      vtrack: 0,
      fps: 25,
    };
    State.clips = [clip];
    State.duration = 10;

    const { openScreenTextRecognitionDialog } = await import('../src/screen-text-recognition-dialog.js');
    openScreenTextRecognitionDialog(clip, () => true, () => true);

    const testBtn = document.getElementById('ocrTestFrameBtn');
    await vi.waitFor(() => expect(testBtn.disabled).toBe(false));

    // (1) Missing API key: prompts and focuses #ocrApiKey without calling testScreenTextFrame
    const apiKeyInput = document.getElementById('ocrApiKey');
    testBtn.click();
    await Promise.resolve();
    expect(testFrame).not.toHaveBeenCalled();
    expect(saveSettings).not.toHaveBeenCalled();
    expect(document.getElementById('ocrError').hidden).toBe(false);
    expect(document.activeElement).toBe(apiKeyInput);

    // (2) Unsaved API key typed into #ocrApiKey: saves key first, clears input, then tests frame
    apiKeyInput.value = 'AIzaSyTestHybridKey123';
    testBtn.click();
    await vi.waitFor(() => expect(testFrame).toHaveBeenCalledOnce());
    expect(saveSettings).toHaveBeenCalledOnce();
    expect(saveSettings.mock.calls[0][0]).toMatchObject({
      provider: 'hybrid-gemini',
      keyProvider: 'gemini',
      apiKey: 'AIzaSyTestHybridKey123',
    });
    expect(saveSettings.mock.invocationCallOrder[0]).toBeLessThan(testFrame.mock.invocationCallOrder[0]);
    expect(apiKeyInput.value).toBe('');
    await vi.waitFor(() => expect(document.getElementById('ocrTestText').textContent).toBe('混合辨識測試成功'));
  });

  it('8. [M-17c] decodeText decodes BOM-less Big5 (CP950) subtitles while keeping UTF-8 and invalid fallback intact', () => {
    // Valid BOM-less UTF-8
    const utf8Text = '1\n00:00:01,000 --> 00:00:02,000\n繁體中文 UTF-8 與 JSON {"ok":true}\n';
    expect(decodeText(new TextEncoder().encode(utf8Text))).toBe(utf8Text);

    // BOM-less Big5 (CP950)
    const decodedBig5 = decodeText(BIG5_CHINESE_SUBTITLE);
    expect(decodedBig5).toContain('中文字幕測試');
    expect(decodedBig5).not.toContain('\uFFFD');
    const srt = SubFormats.parseSRT(decodedBig5);
    expect(srt).toHaveLength(1);
    expect(srt[0].text).toBe('中文字幕測試');

    // Invalid bytes in both UTF-8 and Big5 (0xFF trailing byte without BOM) do not throw
    const invalidBytes = new Uint8Array([0x81, 0x30, 0xff]);
    expect(() => decodeText(invalidBytes)).not.toThrow();
  });

  it('9a. [L-8] _execCopyTrack and ASS SUBTOOL-META preserve track language, audioLanguage, group, and custom height', () => {
    State.tracks = [{
      ...Substyle.STYLE_DEFAULTS,
      name: 'CH_英語-對白',
      visible: true,
      locked: false,
      language: 'cmn',
      audioLanguage: 'eng',
      group: 'CH_英語_手動組',
      height: 88,
    }];
    State.trackCount = 1;
    State.listTrack = 0;
    State.cues = [{ id: 'c1', start: 1, end: 2, text: 'Hello 中文字幕', track: 0, timed: true }];

    // Copy track preserves metadata + height
    Model.doCopyTrack();
    clickButtonByText('含文字內容');
    expect(State.tracks).toHaveLength(2);
    expect(State.tracks[1]).toMatchObject({
      name: 'CH_英語-對白_複製',
      language: 'cmn',
      audioLanguage: 'eng',
      group: 'CH_英語_手動組',
      height: 88,
    });

    // ASS lossless round-trip preserves language, audioLanguage, group (including explicit ''), and height
    const ass = SubFormats.toASS(
      [State.cues[0]],
      25,
      [State.tracks[0]],
      1920,
      1080,
      { includeMetadata: true }
    );
    const parsed = SubFormats.parseASS(ass);
    expect(parsed.subtool.tracks[0]).toMatchObject({
      language: 'cmn',
      audioLanguage: 'eng',
      group: 'CH_英語_手動組',
      height: 88,
    });
    const importPlan = buildSubtitleImportPlan(parsed, { fps: 25, target: 'new' });
    expect(importPlan.trackPatch).toMatchObject({
      language: 'cmn',
      audioLanguage: 'eng',
      group: 'CH_英語_手動組',
      height: 88,
    });

    // Explicit ungrouped (group: '') also round-trips accurately
    const ungroupedAss = SubFormats.toASS(
      [State.cues[0]],
      25,
      [{ ...State.tracks[0], group: '' }],
      1920,
      1080,
      { includeMetadata: true }
    );
    const ungroupedPlan = buildSubtitleImportPlan(SubFormats.parseASS(ungroupedAss), { fps: 25, target: 'new' });
    expect(ungroupedPlan.trackPatch.group).toBe('');
  });

  it('9b. [L-9] subtitle-comparison-engine preserves timed:false, never mixes untimed cues with 00:00:00:00 timed cues, and pairs untimed sequentially', () => {
    expect(normalizeCue({ id: 'u', start: 0, end: 0, text: '未定時', timed: false }).timed).toBe(false);
    expect(normalizeCue({ id: 't', start: 0, end: 1, text: '定時' }).timed).toBe(true);

    const snapshot = {
      fps: 25,
      dropFrame: false,
      tracks: [{ name: '左軌' }, { name: '右軌' }],
      cues: [
        { id: 'L-untimed-1', track: 0, start: 0, end: 0, timed: false, text: '原稿一' },
        { id: 'L-timed-0', track: 0, start: 0, end: 1, timed: true, text: '零秒定時' },
        { id: 'L-untimed-2', track: 0, start: 50, end: 50, timed: false, text: '原稿二' },
        { id: 'R-untimed-1', track: 1, start: 120, end: 120, timed: false, text: '原稿一' },
        { id: 'R-untimed-2', track: 1, start: 0.001, end: 0.001, timed: false, text: '原稿二（修訂）' },
      ],
    };

    const plan = buildSubtitleComparisonPlan(snapshot, { leftTrack: 0, rightTrack: 1 });
    expect(plan.rows).toHaveLength(3);

    // Row 0: L-timed-0 at 00:00:00:00 is NOT falsely paired with R-untimed-1/2!
    expect(plan.rows[0]).toMatchObject({
      timed: true,
      left: { id: 'L-timed-0', timed: true, startTimecode: '00:00:00:00' },
      right: null,
    });

    // Rows 1 & 2: untimed cues pair sequentially regardless of placeholder start values, with no bogus time diff
    expect(plan.rows[1]).toMatchObject({
      timed: false,
      left: { id: 'L-untimed-1', timed: false, startTimecode: '--:--:--:--' },
      right: { id: 'R-untimed-1', timed: false, startTimecode: '--:--:--:--' },
    });
    expect(plan.rows[1].difference.time).toBe(false);
    expect(plan.rows[1].difference.any).toBe(false);

    expect(plan.rows[2]).toMatchObject({
      timed: false,
      left: { id: 'L-untimed-2', timed: false },
      right: { id: 'R-untimed-2', timed: false },
    });
    expect(plan.rows[2].difference.time).toBe(false);
    expect(plan.rows[2].difference.text).toBe(true);

    // Direct pairSubtitleCues also separates timed vs untimed
    const directPairs = pairSubtitleCues(
      [{ id: 'a', start: 0, end: 1, timed: true }],
      [{ id: 'b', start: 0, end: 0, timed: false }]
    );
    expect(directPairs).toHaveLength(2);
    expect(directPairs[0]).toMatchObject({ timed: true, right: null });
    expect(directPairs[1]).toMatchObject({ timed: false, left: null });

    // Compare session forwards timed:false on seek command
    const seekCalls = [];
    const session = createSubtitleCompareSession({
      onSeek: info => { seekCalls.push(info); return true; },
    });
    session.open(snapshot, { leftTrack: 0, rightTrack: 1 });
    const rev = session.revision();
    expect(session.handleCommand({ type: 'seek', revision: rev, cueId: 'L-untimed-1' }).accepted).toBe(true);
    expect(session.handleCommand({ type: 'seek', revision: rev, cueId: 'L-timed-0' }).accepted).toBe(true);
    expect(seekCalls).toEqual([
      { cueId: 'L-untimed-1', timed: false, revision: rev },
      { cueId: 'L-timed-0', timed: true, revision: rev },
    ]);
  });

  it('10. [L-10] startNewProject initializes 1 track & null media fields, and pruneSelections clears orphaned selectedAudioClipId', async () => {
    State.cues = [{ id: 'c1', start: 0, end: 1, text: '舊字幕', track: 0 }];
    State.tracks = [SM.newTrack('軌 1'), SM.newTrack('軌 2')];
    State.trackCount = 2;
    State.mediaName = 'old.mp4';
    State.mediaPath = 'C:/video/old.mp4';
    State.mediaSize = 1024;

    ProjectModule.startNewProject();
    const confirmBtn = [...document.querySelectorAll('#modalFoot button')].find(b => b.textContent.trim() === '確定清空');
    await confirmBtn.click();
    await vi.waitFor(() => expect(State.cues).toEqual([]));

    expect(State.tracks).toHaveLength(1);
    expect(State.trackCount).toBe(1);
    expect(State.mediaName).toBeNull();
    expect(State.mediaPath).toBeNull();
    expect(ProjectModule.isProjectDirty()).toBe(false);

    // pruneSelections clears orphaned selectedAudioClipId for both array and { clips } shapes
    const stateWithClipsWrapper = {
      cues: [],
      clips: [],
      externalAudioState: { clips: [{ id: 'audio-alive' }] },
      selectedId: null,
      selectedIds: [],
      selectedClipId: null,
      selectedClipIds: [],
      selectedAudioClipId: 'audio-orphan',
      activeTrackKind: 'audio',
    };
    SM.pruneSelections(stateWithClipsWrapper);
    expect(stateWithClipsWrapper.selectedAudioClipId).toBeNull();
    expect(stateWithClipsWrapper.activeTrackKind).toBe('sub');

    // Alive audio clip is preserved
    State.externalAudioState = [{ id: 'external:asset-1', audioSourceId: 'asset-1' }];
    SM.setSelection({ kind: 'audio', ids: 'external:asset-1' });
    SM.pruneSelection();
    expect(State.selectedAudioClipId).toBe('external:asset-1');
    expect(State.activeTrackKind).toBe('audio');

    // Removing external audio clip and pruning clears selectedAudioClipId and resets activeTrackKind
    State.externalAudioState = [];
    SM.pruneSelection();
    expect(State.selectedAudioClipId).toBeNull();
    expect(State.activeTrackKind).toBe('sub');
  });

  it('11. [H-10 / L-9] index.html & app.js support 0..64 project audio tracks and guard untimed compare seeks', async () => {
    const countInput = document.getElementById('projectAudioTracksCount');
    expect(countInput?.getAttribute('min')).toBe('0');
    expect(countInput?.getAttribute('max')).toBe('64');

    expect(await AudioRouting.setBusCount(2)).toBe(true);
    expect(State.audioProject.buses).toHaveLength(2);

    const zeroPromise = AudioRouting.setBusCount(0);
    await Promise.resolve();
    clickButtonByText('減少音軌');
    expect(await zeroPromise).toBe(true);
    expect(State.audioProject.buses).toHaveLength(0);
    expect(History.stack.at(-1)?.label).toBe('設定專案音軌數：0 軌');

    const appSource = fs.readFileSync(path.resolve('src/app.js'), 'utf8');
    expect(appSource).toContain('if (cue.timed !== false) requestPointerSeek(cue.start);');
    expect(appSource).toContain('!Number.isInteger(val) || val < 0 || val > 64');
  });
});
