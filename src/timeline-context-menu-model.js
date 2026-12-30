/* SUB Tool — 時間軸媒體右鍵選單模型
   只描述項目、分組順序與鎖定可用性；DOM 呈現與實際命令留在 menus.js。 */

import { menuLabel } from './ui-icons.js';

function action(id, label, act, extra = {}) {
  return {
    id,
    label,
    ...extra,
    ...(typeof act === 'function' ? { act } : {}),
  };
}

function heading(label) {
  return { id: 'heading', heading: true, label };
}

function section(id, label) {
  return { id, heading: true, section: true, label };
}

function note(id, label, tone = '') {
  return { id, note: true, tone, label };
}

function appendGroup(items, entries, { separator = true, sectionId = '', sectionLabel = '' } = {}) {
  const visible = entries.filter(Boolean);
  if (!visible.length) return;
  if (separator && items.length && !items.at(-1)?.sep) {
    items.push({ id: 'separator', sep: true });
  }
  if (sectionId && sectionLabel) {
    items.push(section(sectionId, sectionLabel));
  }
  items.push(...visible);
}

export function normalizeWaveOptions(rawOptions) {
  return (Array.isArray(rawOptions) ? rawOptions : []).map((item, index) => {
    if (typeof item === 'string') {
      return {
        selection: item,
        label: item === 'mix' ? 'MIX（所有聲道）' : item,
        ready: true,
      };
    }
    const selection = item?.selection ?? item?.id ?? item?.value ?? (index === 0 ? 'mix' : '');
    return {
      selection: String(selection),
      label: item?.label || (selection === 'mix' ? 'MIX（所有聲道）' : String(selection)),
      ready: item?.ready !== false,
      ...(item?.statusLabel ? { statusLabel: true } : {}),
      ...(item?.kind === 'channel' ? {
        kind: 'channel', preparing: !!item.preparing, progress: item.progress, phase: item.phase,
        error: item.error?.message || item.error, stopped: item.error?.name === 'AbortError', detail: item.detail,
      } : {}),
    };
  }).filter(item => item.selection);
}

export function waveOptionLabel(option, { menu = false } = {}) {
  if (option.kind !== 'channel' || option.ready) return option.label;
  if (option.stopped || option.error?.name === 'AbortError') return option.label + (menu ? '（已停止，點選重試）' : '（已停止）');
  if (option.error) return option.label + (menu ? '（產生失敗，點選重試）' : '（產生失敗）');
  if (option.preparing) {
    if (option.phase === 'cache-check') return option.label + '（檢查快取）';
    const percent = Number.isFinite(option.progress) ? ' ' + Math.round(option.progress) + '%' : '';
    return option.label + (option.phase === 'reading' ? '（讀取中' : '（產生中') + percent + '）';
  }
  return option.label;
}

const WAVE_GAIN_MENU_OPTIONS = [
  { value: 1, label: '1×（原比例）' },
  { value: 2, label: '2×（+6 dB）' },
  { value: 4, label: '4×（+12 dB）' },
  { value: 8, label: '8×（+18 dB）' },
  { value: 16, label: '16×（+24 dB）' },
  { value: 32, label: '32×（+30 dB）' },
  { value: 'auto', label: '自動放大（依素材峰值）' },
];

function waveGainMenuItem(waveGain, actions) {
  if (typeof actions?.setWaveGain !== 'function') return null;
  const current = waveGain === 'auto' ? 'auto' : (Number(waveGain) || 1);
  const currentLabel = current === 'auto' ? '自動' : `${current}×`;
  return {
    id: 'wave_gain_menu',
    label: menuLabel('wave-zoom', `波形顯示放大（目前 ${currentLabel}）`),
    submenu: WAVE_GAIN_MENU_OPTIONS.map(opt => action(
      `wave_gain:${opt.value}`,
      opt.label,
      () => actions.setWaveGain(opt.value),
      { checked: current === opt.value }
    )),
  };
}

function sortWaveOptionsForMenu(options) {
  const rank = sel => (sel === 'mix' ? 0 : sel === 'vocals' ? 1 : 2);
  return options
    .map((opt, idx) => ({ opt, idx, r: rank(opt.selection) }))
    .sort((a, b) => a.r - b.r || a.idx - b.idx)
    .map(entry => entry.opt);
}

function waveOptionIconName(selection) {
  if (selection === 'mix') return 'wave-mix';
  if (selection === 'vocals') return 'wave-vocal';
  return 'wave-channel';
}

function waveformItems(options, selected, actions, scope = '此素材') {
  if (!options.length) {
    return [note('wave_preparing', menuLabel('wave-mix', '波形正在準備中'))];
  }
  const ordered = sortWaveOptionsForMenu(options);
  return [
    { id: 'wave_heading', heading: true, section: true, label: `顯示${scope}的波形` },
    ...(selected === 'mixed' ? [note('wave_mixed', '混合（依各片段）；選取後套用整列')] : []),
    ...ordered.map(option => action(
      `wave:${option.selection}`,
      menuLabel(waveOptionIconName(option.selection), waveOptionLabel(option, { menu: true })),
      () => actions.selectWave?.(option.selection),
      {
        checked: String(selected || 'mix') === option.selection,
        title: option.error || option.detail || (option.kind === 'channel' && !option.ready && !option.preparing ? '點選產生此聲道波形' : ''),
      }
    )),
  ];
}

export function buildVideoClipMenu(context, actions = {}) {
  const {
    name = '影片片段',
    isImage = false,
    locked = false,
    canReveal = false,
    canRecognizeScreenText = false,
    canDetectSceneCuts = false,
    canAddSceneCutAtPlayhead = false,
    hasSceneCutAtPlayhead = false,
    sceneCutSplitCount = 0,
    canSplit = false,
    trimmed = false,
    audioDetached = false,
    trackIndex = 0,
    hasPrevious = false,
    hasNext = false,
    hasFade = false,
    frozen = false,
  } = context || {};

  const typeLabel = isImage ? '圖片' : '影片';
  const items = [heading(menuLabel(isImage ? 'image' : 'film', name))];
  if (locked) items.push(note('locked_status', menuLabel('lock', '此視訊軌已鎖定'), 'locked'));

  appendGroup(items, [
    canReveal ? action('reveal_source', menuLabel('folder-open', '在檔案總管中顯示'), actions.revealSource) : null,
    action('seek_clip_start', menuLabel('locate-start', '播放頭移到此片段開頭'), actions.seekStart),
  ], { separator: false, sectionId: 'section_locate', sectionLabel: '檔案與定位' });

  const analysisItems = [
    canRecognizeScreenText && !isImage && !frozen
      ? action('screen_text_recognition', menuLabel('ocr', '辨識畫面文字'), actions.recognizeScreenText)
      : null,
    canDetectSceneCuts && !isImage && !frozen
      ? action('detect_scene_cuts', menuLabel('scene-cut', '偵測鏡頭切換'), actions.detectSceneCuts)
      : null,
    !isImage && !frozen && hasSceneCutAtPlayhead
      ? action('remove_scene_cut_at_playhead', menuLabel('minus-circle', '刪除播放點鏡頭切點'), actions.removeSceneCutAtPlayhead)
      : (!isImage && !frozen && canAddSceneCutAtPlayhead
          ? action('add_scene_cut_at_playhead', menuLabel('plus-circle', '在播放點新增鏡頭切點'), actions.addSceneCutAtPlayhead)
          : null),
  ];

  if (locked) {
    appendGroup(items, analysisItems, { sectionId: 'section_analysis', sectionLabel: '畫面分析與切鏡' });
    return items;
  }

  appendGroup(items, [
    canSplit ? action('split_at_playhead', menuLabel('scissors', '在播放點切割（Ctrl+K）'), actions.splitAtPlayhead) : null,
    sceneCutSplitCount > 0 && !isImage && !frozen
      ? action('split_at_scene_cuts', menuLabel('scene-split', `依切點切分片段（${sceneCutSplitCount} 處）`), actions.splitAtSceneCuts)
      : null,
    action('edit_duration', menuLabel('duration', '修改持續時間'), actions.editDuration),
    !isImage ? action('edit_speed', menuLabel('speed', '修改速度／反轉影片'), actions.editSpeed) : null,
    !isImage ? action('freeze_clip', menuLabel('freeze', '固定畫面'), actions.freezeClip, { checked: frozen }) : null,
    !isImage && frozen ? action('unfreeze_clip', menuLabel('play', '解除固定畫面'), actions.unfreezeClip) : null,
    trimmed ? action('reset_trim', menuLabel('reset', '重設修剪（還原完整長度）'), actions.resetTrim) : null,
  ], { sectionId: 'section_edit', sectionLabel: '剪輯與時間' });

  appendGroup(items, [
    action('edit_geometry', menuLabel('transform', `${typeLabel}大小與位置`), actions.editGeometry),
    action('fade', menuLabel('fade', '淡入淡出（轉場）'), actions.editFade, { checked: hasFade }),
    action('crossfade_previous', menuLabel('crossfade', '與前一段交叉溶接'), actions.editCrossfade),
  ], { sectionId: 'section_visual', sectionLabel: '畫面與轉場' });

  appendGroup(items, [
    action('move_track_up', menuLabel('layer-up', `移到上層視訊軌（V${trackIndex + 2}）`), actions.moveTrackUp),
    trackIndex > 0 ? action('move_track_down', menuLabel('layer-down', `移到下層視訊軌（V${trackIndex}）`), actions.moveTrackDown) : null,
    hasPrevious ? action('swap_previous', menuLabel('swap-left', '與前一段交換（同軌）'), actions.swapPrevious) : null,
    hasNext ? action('swap_next', menuLabel('swap-right', '與後一段交換（同軌）'), actions.swapNext) : null,
  ], { sectionId: 'section_arrange', sectionLabel: '軌道與順序' });

  appendGroup(items, analysisItems, { sectionId: 'section_analysis', sectionLabel: '畫面分析與切鏡' });

  if (!isImage) {
    appendGroup(items, audioDetached
      ? [note('audio_detached_status', menuLabel('volume-off', '此影片原音已解除連結'))]
      : [
          action('audio_routing', menuLabel('audio-routing', '音訊配線'), actions.openAudioRouting),
          action('hard_limiter', menuLabel('audio-balance', '音訊平衡'), actions.openHardLimiter),
          action('detach_audio', menuLabel('detach-audio', '影音分離'), actions.detachAudio),
        ], { sectionId: 'section_audio', sectionLabel: '音訊處理' });
  }

  appendGroup(items, [
    action('remove_clip', menuLabel('trash', '從時間軸移除此片段'), actions.removeClip, { danger: true }),
  ]);
  return items;
}

export function buildAudioClipMenu(context, actions = {}) {
  const {
    name = '音訊素材',
    external = false,
    locked = false,
    canReveal = false,
    canSplit = false,
    waveOptions = [],
    selectedWave = 'mix',
    waveGain = 1,
    canHideTrack = false,
    hiddenPeersCount = 0,
  } = context || {};

  const items = [heading(menuLabel(external ? 'music-file' : 'audio-clip', name))];
  if (locked) items.push(note('locked_status', menuLabel('lock', '此音訊軌已鎖定'), 'locked'));

  appendGroup(items, [
    canReveal ? action('reveal_source', menuLabel('folder-open', '在檔案總管中顯示'), actions.revealSource) : null,
    external ? action('seek_audio_start', menuLabel('locate-start', '播放頭移到此片段開頭'), actions.seekStart) : null,
  ], { separator: false, sectionId: 'section_locate', sectionLabel: '檔案與定位' });

  if (external && !locked && canSplit) {
    appendGroup(items, [
      action('split_at_playhead', menuLabel('scissors', '在播放點切割（Ctrl+K）'), actions.splitAtPlayhead),
    ], { sectionId: 'section_clip', sectionLabel: '剪輯' });
  }

  appendGroup(items, [
    action('audio_routing', menuLabel('audio-routing', '音訊配線'), actions.openAudioRouting),
    action('hard_limiter', menuLabel('audio-balance', '音訊平衡'), actions.openHardLimiter),
    action('speech_recognition', menuLabel('mic', '語音辨識／文本匹配'), actions.openSpeechRecognition),
  ], { separator: items.length > (locked ? 2 : 1), sectionId: 'section_audio', sectionLabel: '音訊與辨識' });

  const waveGroup = [
    ...waveformItems(waveOptions, selectedWave, actions),
    waveGainMenuItem(waveGain, actions),
  ];
  appendGroup(items, waveGroup);

  appendGroup(items, [
    canHideTrack ? action('hide_audio_lane', menuLabel('eye-off', '在時間軸隱藏此音軌（不影響匯出）'), actions.hideAudioLane) : null,
    hiddenPeersCount > 0 ? action('restore_hidden_audio_lanes', menuLabel('eye', `恢復顯示已隱藏音軌（${hiddenPeersCount} 組）`), actions.restoreHiddenAudioLanes) : null,
  ], { sectionId: 'section_view', sectionLabel: '軌道顯示' });

  if (external && !locked) {
    appendGroup(items, [
      action('remove_audio', menuLabel('trash', '從時間軸移除此片段'), actions.removeAudio, { danger: true }),
    ]);
  }
  return items;
}

export function buildAudioTrackMenu(context, actions = {}) {
  const {
    name = '音訊素材',
    external = false,
    locked = false,
    canReveal = false,
    waveOptions = [],
    selectedWave = 'mix',
    waveSourceCount = 1,
    waveGain = 1,
    canHideTrack = false,
    hiddenPeersCount = 0,
  } = context || {};

  const items = [heading(menuLabel(external ? 'music-file' : 'audio-clip', name))];
  if (locked) items.push(note('locked_status', menuLabel('lock', '此音訊軌已鎖定'), 'locked'));

  appendGroup(items, [
    canReveal ? action('reveal_source', menuLabel('folder-open', '在檔案總管中顯示'), actions.revealSource) : null,
  ], { separator: false, sectionId: 'section_locate', sectionLabel: '檔案與定位' });

  appendGroup(items, [
    action('audio_routing', menuLabel('audio-routing', '音訊配線'), actions.openAudioRouting),
    action('hard_limiter', menuLabel('audio-balance', '音訊平衡'), actions.openHardLimiter),
  ], { separator: items.length > (locked ? 2 : 1), sectionId: 'section_audio', sectionLabel: '音訊配置' });

  const waveGroup = [
    ...waveformItems(waveOptions, selectedWave, actions, waveSourceCount > 1 ? '整列各片段' : '此素材'),
    waveGainMenuItem(waveGain, actions),
  ];
  appendGroup(items, waveGroup);

  appendGroup(items, [
    canHideTrack ? action('hide_audio_lane', menuLabel('eye-off', '在時間軸隱藏此音軌（不影響匯出）'), actions.hideAudioLane) : null,
    hiddenPeersCount > 0 ? action('restore_hidden_audio_lanes', menuLabel('eye', `恢復顯示已隱藏音軌（${hiddenPeersCount} 組）`), actions.restoreHiddenAudioLanes) : null,
  ], { sectionId: 'section_view', sectionLabel: '軌道顯示' });

  return items;
}
