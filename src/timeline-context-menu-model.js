/* SUB Tool — 時間軸媒體右鍵選單模型
   只描述項目、順序與鎖定可用性；DOM 呈現與實際命令留在 menus.js。 */

// SVG 前綴由既有 splitMenuLabel 放入圖示欄，避免依賴系統的 emoji 字型。
const DETACH_AUDIO_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m10 7 2-2a4 4 0 0 1 6 6l-2 2M14 17l-2 2a4 4 0 0 1-6-6l2-2M3 3l18 18"/></svg>';
const AUDIO_BALANCE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 3v4m0 4v10M12 3v10m0 4v4M19 3v4m0 4v10M3 7h4v4H3zM10 13h4v4h-4zM17 7h4v4h-4z"/></svg>';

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

function note(id, label, tone = '') {
  return { id, note: true, tone, label };
}

function appendGroup(items, entries, { separator = true } = {}) {
  const visible = entries.filter(Boolean);
  if (!visible.length) return;
  if (separator && items.length && !items.at(-1)?.sep) {
    items.push({ id: 'separator', sep: true });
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
        kind: 'channel', preparing: !!item.preparing, progress: item.progress, phase:item.phase,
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
    label: `📈 波形顯示放大（目前 ${currentLabel}）`,
    submenu: WAVE_GAIN_MENU_OPTIONS.map(opt => action(
      `wave_gain:${opt.value}`,
      opt.label,
      () => actions.setWaveGain(opt.value),
      { checked: current === opt.value }
    )),
  };
}

function waveformItems(options, selected, actions, scope='此素材') {
  if (!options.length) {
    return [note('wave_preparing', '波形正在準備中…')];
  }
  return [
    { id: 'wave_heading', heading: true, label: `顯示${scope}的波形` },
    ...(selected==='mixed'?[note('wave_mixed','混合（依各片段）；選取後套用整列')]:[]),
    ...options.map(option => action(
      `wave:${option.selection}`,
      waveOptionLabel(option, { menu: true }),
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
  const items = [heading(`${isImage ? '🖼' : '🎬'} ${name}`)];
  if (locked) items.push(note('locked_status', `🔒 此視訊軌已鎖定`, 'locked'));

  appendGroup(items, [
    canReveal ? action('reveal_source', '📂 在檔案管理器中顯示', actions.revealSource) : null,
    action('seek_clip_start', '⏱ 播放頭移到此片段開頭', actions.seekStart),
    canRecognizeScreenText && !isImage && !frozen
      ? action('screen_text_recognition', '🔤 辨識畫面文字', actions.recognizeScreenText)
      : null,
    canDetectSceneCuts && !isImage && !frozen
      ? action('detect_scene_cuts', '🎞 偵測鏡頭切換', actions.detectSceneCuts)
      : null,
    !isImage && !frozen && hasSceneCutAtPlayhead
      ? action('remove_scene_cut_at_playhead', '－ 刪除播放點鏡頭切點', actions.removeSceneCutAtPlayhead)
      : (!isImage && !frozen && canAddSceneCutAtPlayhead
          ? action('add_scene_cut_at_playhead', '＋ 在播放點新增鏡頭切點', actions.addSceneCutAtPlayhead)
          : null),
  ], { separator: false });

  if (locked) return items;

  appendGroup(items, [
    canSplit ? action('split_at_playhead', '✂ 在播放點切割（Ctrl+K）', actions.splitAtPlayhead) : null,
    sceneCutSplitCount > 0 && !isImage && !frozen
      ? action('split_at_scene_cuts', `✂ 依切點切分片段（${sceneCutSplitCount} 處）`, actions.splitAtSceneCuts)
      : null,
    action('edit_duration', '⏳ 修改持續時間…', actions.editDuration),
    !isImage ? action('edit_speed', '⏩ 修改速度／反轉影片…', actions.editSpeed) : null,
    !isImage ? action('freeze_clip', '🧊 固定畫面…', actions.freezeClip,{checked:frozen}) : null,
    !isImage && frozen ? action('unfreeze_clip', '▶ 解除固定畫面', actions.unfreezeClip) : null,
    action('edit_geometry', `📐 ${typeLabel}大小與位置…`, actions.editGeometry),
    trimmed ? action('reset_trim', '↺ 重設修剪（還原完整長度）', actions.resetTrim) : null,
  ]);

  if (!isImage) {
    appendGroup(items, audioDetached
      ? [note('audio_detached_status', '🔇 此影片原音已解除連結')]
      : [
          action('detach_audio', `${DETACH_AUDIO_ICON} 影音分離`, actions.detachAudio),
          action('hard_limiter', `${AUDIO_BALANCE_ICON} 音訊平衡`, actions.openHardLimiter),
          action('audio_routing', '🎧 音訊配線…', actions.openAudioRouting),
        ]);
  }

  appendGroup(items, [
    action('move_track_up', `⬆ 移到上層視訊軌（V${trackIndex + 2}）`, actions.moveTrackUp),
    trackIndex > 0 ? action('move_track_down', `⬇ 移到下層視訊軌（V${trackIndex}）`, actions.moveTrackDown) : null,
    hasPrevious ? action('swap_previous', '◀ 與前一段交換（同軌）', actions.swapPrevious) : null,
    hasNext ? action('swap_next', '▶ 與後一段交換（同軌）', actions.swapNext) : null,
  ]);

  appendGroup(items, [
    action('fade', `🎞 淡入淡出（轉場）${hasFade ? ' ✓' : ''}…`, actions.editFade),
    action('crossfade_previous', '🔀 與前一段交叉溶接…', actions.editCrossfade),
  ]);

  appendGroup(items, [
    action('remove_clip', '🗑 從時間軸移除此片段', actions.removeClip),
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
    enabled = true,
    waveOptions = [],
    selectedWave = 'mix',
    waveGain = 1,
    canHideTrack = false,
    hiddenPeersCount = 0,
  } = context || {};

  const items = [heading(`${external ? '🎵' : '🔊'} ${name}`)];
  if (locked) items.push(note('locked_status', '🔒 此音訊軌已鎖定', 'locked'));

  appendGroup(items, [
    canReveal ? action('reveal_source', '📂 在檔案管理器中顯示', actions.revealSource) : null,
    action('speech_recognition', '🎙 語音辨識／文本匹配…', actions.openSpeechRecognition),
  ], { separator: false });

  if (external) {
    appendGroup(items, [
      action('seek_audio_start', '⏱ 播放頭移到此片段開頭', actions.seekStart),
      !locked && canSplit
        ? action('split_at_playhead', '✂ 在播放點切割（Ctrl+K）', actions.splitAtPlayhead)
        : null,
      action(
        'toggle_audio',
        enabled ? '🔇 關閉此片段聲音' : '🔊 開啟此片段聲音',
        actions.toggleAudio
      ),
    ]);
  }

  appendGroup(items, [
    action('hard_limiter', `${AUDIO_BALANCE_ICON} 音訊平衡`, actions.openHardLimiter),
    action('audio_routing', '🎧 音訊配線…', actions.openAudioRouting),
    canHideTrack ? action('hide_audio_lane', '👁 在時間軸隱藏此音軌（不影響匯出）', actions.hideAudioLane) : null,
    hiddenPeersCount > 0 ? action('restore_hidden_audio_lanes', `👁 恢復顯示已隱藏音軌（${hiddenPeersCount} 組）`, actions.restoreHiddenAudioLanes) : null,
  ]);
  appendGroup(items, waveformItems(waveOptions, selectedWave, actions));
  appendGroup(items, [waveGainMenuItem(waveGain, actions)]);

  if (external && !locked) {
    appendGroup(items, [
      action('remove_audio', '🗑 從時間軸移除此片段', actions.removeAudio),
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

  const items = [heading(`${external ? '🎵' : '🔊'} ${name}`)];
  if (locked) items.push(note('locked_status', '🔒 此音訊軌已鎖定', 'locked'));
  appendGroup(items, [
    canReveal ? action('reveal_source', '📂 在檔案管理器中顯示', actions.revealSource) : null,
  ], { separator: false });
  appendGroup(items, [
    action('hard_limiter', `${AUDIO_BALANCE_ICON} 音訊平衡`, actions.openHardLimiter),
    action('audio_routing', '🎧 音訊配線…', actions.openAudioRouting),
    canHideTrack ? action('hide_audio_lane', '👁 在時間軸隱藏此音軌（不影響匯出）', actions.hideAudioLane) : null,
    hiddenPeersCount > 0 ? action('restore_hidden_audio_lanes', `👁 恢復顯示已隱藏音軌（${hiddenPeersCount} 組）`, actions.restoreHiddenAudioLanes) : null,
  ]);
  appendGroup(items, waveformItems(waveOptions, selectedWave, actions,waveSourceCount>1?'整列各片段':'此素材'));
  appendGroup(items, [waveGainMenuItem(waveGain, actions)]);
  return items;
}
