/* ==============================================================================
   SUB Tool — Audio Routing & Layout Engine ("src/audio-routing-engine.js")
   ==============================================================================
   深層音訊路由拓撲、聲道佈局與串流引擎 (Audio Routing Engine)。
   嚴格守護鐵律 §0.8（素材聲道／專案總線／匯出串流三者分離）：
   1. 來源聲道展開與標籤生成 (flattenSourceChannels / channelFileName / sourceChannelLabels)
   2. 匯出音訊 Stream 聲道佈局修復器 (OUTPUT_LAYOUT_WIDTH / repairAudioExportStreams)
   3. 媒體播放音訊路由協調器 (MediaAudioRouter)
   ============================================================================== */

import { flattenSourceChannels, channelFileName } from '../shared/channel-layout.cjs';
import {
  MAX_PROJECT_AUDIO_BUSES,
  PROJECT_BUS_COUNT_PRESETS,
  SUBTITLE_LANGUAGES,
  AUDIO_LANGUAGES,
  AUDIO_GROUP_ROLES,
  AUDIO_STREAM_LAYOUTS,
  layoutInputWidth,
  normalizeGroupRole,
  defaultLayoutForRole,
  normalizeAudioLanguage,
  detectLanguageFromText,
  defaultAudioGroupName,
  audioGroupDisposition,
  channelOrderForLayout,
  normalizeMonitorState,
  normalizeSourceGroups,
  inferSourceGroupsFromMap,
  groupAudioItemsByLanguage,
} from '../shared/audio-groups.cjs';
import { AudioEngine } from './audio-engine.js';
import { getPlayerAdapter } from './media-player-adapter.js';
import { Seq } from './sequence.js';
import { normalizeAudioProject, pruneRemovedAudioBuses, ensureAudioSourceMap, registerAudioSource } from './state.js';
import { MAX_DELIVERY_AUDIO_BUSES, ensureDeliveryAudioExportDefaults, resizeDeliveryAudioBuses } from './export-job-engine.js';
import { sourceChannelDescriptors } from './external-audio.js';

export {
  flattenSourceChannels,
  channelFileName,
  MAX_PROJECT_AUDIO_BUSES,
  PROJECT_BUS_COUNT_PRESETS,
  SUBTITLE_LANGUAGES,
  AUDIO_LANGUAGES,
  AUDIO_GROUP_ROLES,
  AUDIO_STREAM_LAYOUTS,
};

/**
 * 取得展開後各聲道於 UI 介面上的繁體中文顯示標籤清單。
 */
export function sourceChannelLabels(audio) {
  return flattenSourceChannels(audio).map(c => `聲道${c.index + 1}`);
}

/** 各聲道佈局名稱與所需輸入聲道數寬度對應表 */
export const OUTPUT_LAYOUT_WIDTH = Object.freeze({
  mono: 1,
  stereo: 2,
  stereoLtRt: 2,
  '2.1': 3,
  stereoFrom21: 3,
  '5.1': 6,
  stereoFrom51: 6,
  '7.1': 8,
  stereoFrom71: 8,
  surround51From71: 8,
});

/**
 * 檢查並修復音訊匯出 Stream 清單中的佈局配置。
 */
export function repairAudioExportStreams(rawStreams) {
  const streams = Array.isArray(rawStreams) ? rawStreams : [];
  const reservedIds = new Set(streams.map(stream => stream?.id).filter(Boolean));
  const emittedIds = new Set();

  const uniqueGeneratedId = base => {
    let index = 1;
    let id = `${base}-mono-${index}`;
    while (reservedIds.has(id) || emittedIds.has(id)) {
      id = `${base}-mono-${++index}`;
    }
    emittedIds.add(id);
    return id;
  };

  const withoutMisleadingName = stream => {
    const { name, ...rest } = stream || {};
    return rest;
  };

  const repaired = [];
  for (const stream of streams) {
    const busIds = Array.isArray(stream?.busIds) ? stream.busIds : [];
    if (!busIds.length) continue;

    const expected = OUTPUT_LAYOUT_WIDTH[stream?.layout];
    if (expected === busIds.length) {
      repaired.push(stream);
      if (stream.id) emittedIds.add(stream.id);
      continue;
    }

    const base = withoutMisleadingName(stream);
    if (busIds.length === 1) {
      repaired.push({ ...base, layout: 'mono', busIds: [busIds[0]] });
      if (base.id) emittedIds.add(base.id);
      continue;
    }

    if (busIds.length === 2) {
      repaired.push({ ...base, layout: 'stereo', busIds: busIds.slice() });
      if (base.id) emittedIds.add(base.id);
      continue;
    }

    busIds.forEach((busId, index) => {
      const id = index === 0 && base.id ? base.id : uniqueGeneratedId(base.id || 'out');
      emittedIds.add(id);
      repaired.push({ ...base, id, layout: 'mono', busIds: [busId] });
    });
  }

  return repaired;
}

export class MediaAudioRouter {
  constructor(media, video, stateObj) {
    this.media = media;
    this.video = video;
    this.state = stateObj;
    this._audioEngineBound = false;
    this._nativeDriftObservation = null;
  }

  bindEngine() {
    if (this._audioEngineBound) return;
    this._audioEngineBound = true;
    AudioEngine.bind({
      tracks: () => this.media.tracks,
      seqOn: () => this.media.seqOn(),
      playing: () => this.media.playing,
      muted: () => this.state.muted,
      activeSource: () => this.media.activeSource,
      activeClipId: () => this.media.activeClipId,
      playbackRate: () => this.video.playbackRate || 1,
      playbackRateFor: (source,t) => this.media.audioSourceRate(source,t),
      timelineTime: () => this.media.tlTime(),
      sourceTimeFor: (s, t) => this.media._srcLocalT(s, t),
      externalSourceTimeFor: (s, t) => this.media.externalAudio.sourceTime(s, t),
      clipSourceTimeFor: (t, c) => this.media._transport.sourceTime(t, c),
      interpretation:()=>this.media.projectAudioInterpretation(),
      sourcePlaybackFor:(source,t)=>this.media.audioSourcePlayback?.(source,t)||null,
      sourcePlaybacksFor:(source,t)=>this.media.audioSourcePlaybacks?.(source,t)||null,
      transportMuted:()=>this.media.reverseShuttleMuted?.()||false,
      placementExists:clip=>!!this.state.clips?.includes(clip)||!!this.media.externalAudio?.has(clip),
    });
  }

  ensureCtx() {
    this.bindEngine();
    return AudioEngine.ensureCtx();
  }

  startElementSources(localT, tlT) {
    return AudioEngine.startElements(localT, tlT);
  }

  prepareElementSources(localT,tlT,options) {
    return AudioEngine.prepareElements(localT,tlT,options);
  }

  stopElementSources() {
    this._nativeDriftObservation = null;
    AudioEngine.stopElements();
  }

  restartElements() {
    if (!this.media.playing) return;
    const c = this.media.seqOn() ? this.media._activeClip() : null;
    const tl = this.media.tlTime();
    this.media.startElementSources(c ? Seq.toSource(tl, c) : this.media.vTime(), tl);
  }

  startBufferSources(offset) {
    AudioEngine.startBuffers(offset);
  }

  stopBufferSources() {
    AudioEngine.stopBuffers();
  }

  scrubAudio(t, duration = 0.15) {
    this.media.applyGains();
    const res = AudioEngine.scrub(t, duration);
    if (res && res.scrubMainVideo) {
      if (!this.video.src) return;
      const rate = this.video.playbackRate || 1;
      const preservesPitch = rate >= 0.25 && rate <= 4;
      const native=this.media.tracks.filter(track=>track.kind==='native'||track.kind==='nativeTrack');
      const interpretation=this.media.projectAudioInterpretation();
      const routes=native.map((track,channel)=>({gain:track.gain,channel,state:interpretation.trackState(track)})).filter(route=>route.state.audible);
      AudioEngine.scrubElement(this.video, res.localT, {
        rate,
        preservesPitch,
        isMuted: this.state.muted,
        durationMs: duration * 1000,
        ...(native.length?{context:AudioEngine.context,routes,channels:native.length}:{}),
      });
    }
  }

  syncDrift() {
    // 呈現切換期間，video/mpv 的來源時間仍可能停在舊畫格。若拿這個停止的
    // clock 校正元素／buffer 音訊，會把同一小段聲音反覆拉回播放。
    if (this.media.presenterClockMoving?.() === false) {
      this._nativeDriftObservation = null;
      return;
    }
    if (this.media.mpvMode && !this.media.inGap() && !this.media.audioOnlyTimeline?.()) {
      const adapter = getPlayerAdapter(), sourceSessionId = adapter.nativePlaybackState()?.sourceSessionId;
      const sourceTime = this.media.vTime(), clipId = this.media.activeClipId;
      // mpv IPC 可能成批抵達；rAF 之間重讀同一筆來源位置不是新的漂移證據。
      // 只在來源位置更新後校音，不外推來源／UI 時鐘，也不放寬音訊容差。
      const previous = this._nativeDriftObservation;
      if (sourceSessionId && Number.isFinite(sourceTime)) {
        if (previous?.adapter === adapter && previous.sourceSessionId === sourceSessionId
          && previous.clipId === clipId && previous.sourceTime === sourceTime) return;
        this._nativeDriftObservation = { adapter, sourceSessionId, clipId, sourceTime };
      } else this._nativeDriftObservation = null;
    } else this._nativeDriftObservation = null;
    this.bindEngine();
    AudioEngine.syncReverseSources(this.media.tlTime());
    if (this.media.tracks.some(t => t.kind === 'buffer' && !t._srcHidden)) {
      AudioEngine.syncBuffers(this.media.vTime(), { inGap: this.media.inGap() });
    }
    AudioEngine.syncElements(this.media.tlTime());
  }
}

export const LAYOUTS = {
  mono: { label: 'Mono (1.0)', channels: 1, outputChannels: 1 },
  stereo: { label: 'Stereo (L, R)', channels: 2, outputChannels: 2 },
  stereoLtRt: { label: 'Stereo (Lt, Rt)', channels: 2, outputChannels: 2 },
  '2.1': { label: '2.1 (L, R, LFE)', channels: 3, outputChannels: 3 },
  '5.1': { label: '5.1 (L, R, C, LFE, Ls, Rs)', channels: 6, outputChannels: 6 },
  '7.1': { label: '7.1 (L, R, C, LFE, Lb, Rb, Ls, Rs)', channels: 8, outputChannels: 8 },
  stereoFrom21: { label: '2.0 降混（2.1 → 2.0）', channels: 3, outputChannels: 2 },
  stereoFrom51: { label: '2.0 降混（5.1 → 2.0）', channels: 6, outputChannels: 2 },
  stereoFrom71: { label: '2.0 降混（7.1 → 2.0）', channels: 8, outputChannels: 2 },
  surround51From71: { label: '5.1 降混（7.1 → 5.1）', channels: 8, outputChannels: 6 },
};
export const MAX_AUDIO_BUSES = MAX_PROJECT_AUDIO_BUSES;

export const DELIVERY_PRESETS = [
  { id: '2-fm', label: '２軌道｜2.0-FM', count: 2, streams: [{ layout: 'stereo', role: '2.0FM', name: '2.0-FM' }] },
  { id: '2-me', label: '２軌道(ME)｜2.0-ME', count: 2, streams: [{ layout: 'stereo', role: '2.0ME', language: 'zxx', name: '2.0-ME' }] },
  { id: '3-21-fm', label: '３軌道｜2.1-FM', count: 3, streams: [{ layout: '2.1', role: '2.1FM', name: '2.1-FM' }] },
  { id: '4-me', label: '４軌道(ME)｜2.0FM + 2.0-ME', count: 4, streams: [
    { layout: 'stereo', role: '2.0FM', name: '2.0FM' }, { layout: 'stereo', role: '2.0ME', language: 'zxx', name: '2.0-ME' }
  ]},
  { id: '4-bi', label: '４軌道(雙語)｜2.0-FM + 2.0-FM', count: 4, streams: [
    { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }, { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }
  ]},
  { id: '4-fm-hi-vin', label: '４軌道(無障礙)｜2.0-FM + HI + VI-N', count: 4, streams: [
    { layout: 'stereo', role: '2.0FM', name: '2.0-FM' },
    { layout: 'mono', role: 'HI', disposition: 'hearing_impaired', name: 'HI' },
    { layout: 'mono', role: 'VI-N', disposition: 'visual_impaired', name: 'VI-N' }
  ]},
  { id: '6-fm', label: '６軌道｜5.1-FM', count: 6, streams: [{ layout: '5.1', role: '5.1FM', name: '5.1-FM' }] },
  { id: '6-downmix-20', label: '６軌道｜5.1 → 2.0-FM 降混', count: 6, streams: [{ layout: 'stereoFrom51', role: '2.0FM', name: '2.0-FM' }] },
  { id: '6-bi-me', label: '６軌道(雙語_ME)｜2.0-FM + 2.0-FM + 2.0-ME', count: 6, streams: [
    { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }, { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }, { layout: 'stereo', role: '2.0ME', language: 'zxx', name: '2.0-ME' }
  ]},
  { id: '8-fm', label: '８軌道｜5.1-FM + 2.0-FM', count: 8, streams: [
    { layout: '5.1', role: '5.1FM', name: '5.1-FM' }, { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }
  ]},
  { id: '8-fm-rev', label: '８軌道｜2.0-FM + 5.1-FM', count: 8, streams: [
    { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }, { layout: '5.1', role: '5.1FM', name: '5.1-FM' }
  ]},
  { id: '8-71-fm', label: '８軌道｜7.1-FM', count: 8, streams: [
    { layout: '7.1', role: '7.1FM', name: '7.1-FM' }
  ]},
  { id: '10-me', label: '１０軌道(ME)｜5.1-FM + 2.0-FM + 2.0-ME', count: 10, streams: [
    { layout: '5.1', role: '5.1FM', name: '5.1-FM' }, { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }, { layout: 'stereo', role: '2.0ME', language: 'zxx', name: '2.0-ME' }
  ]},
  { id: '10-71-20', label: '１０軌道｜7.1-FM + 2.0-FM', count: 10, streams: [
    { layout: '7.1', role: '7.1FM', name: '7.1-FM' }, { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }
  ]},
  { id: '10-hi-vin', label: '１０軌道(無障礙)｜5.1-FM + 2.0-FM + HI + VI-N', count: 10, streams: [
    { layout: '5.1', role: '5.1FM', name: '5.1-FM' }, { layout: 'stereo', role: '2.0FM', name: '2.0-FM' },
    { layout: 'mono', role: 'HI', disposition: 'hearing_impaired', name: 'HI' },
    { layout: 'mono', role: 'VI-N', disposition: 'visual_impaired', name: 'VI-N' }
  ]},
  { id: '12-bi', label: '１２軌道(雙語)｜5.1-FM + 5.1-FM', count: 12, streams: [
    { layout: '5.1', role: '5.1FM', name: '5.1-FM' }, { layout: '5.1', role: '5.1FM', name: '5.1-FM' }
  ]},
  { id: '16-bi', label: '１６軌道(雙語)｜5.1-FM + 2.0-FM + 5.1-FM + 2.0-FM', count: 16, streams: [
    { layout: '5.1', role: '5.1FM', name: '5.1-FM' }, { layout: 'stereo', role: '2.0FM', name: '2.0-FM' },
    { layout: '5.1', role: '5.1FM', name: '5.1-FM' }, { layout: 'stereo', role: '2.0FM', name: '2.0-FM' }
  ]},
  { id: '18-bi-me', label: '１８軌道(多語_ME)｜國語 5.1+2.0 + 粵語 5.1+2.0 + 2.0-ME', count: 18, streams: [
    { layout: '5.1', role: '5.1FM', language: 'cmn', name: '5.1FM-國語' },
    { layout: 'stereo', role: '2.0FM', language: 'cmn', name: '2.0FM-國語' },
    { layout: '5.1', role: '5.1FM', language: 'yue', name: '5.1FM-粵語' },
    { layout: 'stereo', role: '2.0FM', language: 'yue', name: '2.0FM-粵語' },
    { layout: 'stereo', role: '2.0ME', language: 'zxx', name: '2.0ME' },
  ]}
];

function resolveStreamIndex(list, indexOrId) {
  if (!Array.isArray(list)) return -1;
  if (typeof indexOrId === 'number' && Number.isInteger(indexOrId)) return indexOrId;
  const key = String(indexOrId ?? '');
  if (!key) return -1;
  const byId = list.findIndex(item => String(item?.id) === key);
  if (byId >= 0) return byId;
  return /^\d+$/.test(key) ? Number(key) : -1;
}

export function layoutWidth(layout) {
  return LAYOUTS[layout]?.channels || layoutInputWidth(layout) || 1;
}

export function monoStreamsForBuses(buses) {
  return buses.map((bus, index) => ({
    id: `mono-${index + 1}`,
    layout: 'mono',
    name: `A${index + 1} Mono`,
    busIds: [bus.id]
  }));
}

export function deliveryStreamsForPreset(preset, buses) {
  let cursor = 0;
  return preset.streams.map((spec, index) => {
    const width = layoutWidth(spec.layout);
    const busIds = buses.slice(cursor, cursor + width).map(bus => bus.id);
    cursor += width;
    return {
      id: `delivery-${preset.id}-${index + 1}`,
      layout: spec.layout,
      name: spec.name,
      ...(spec.role ? { role: spec.role } : {}),
      ...(spec.language ? { language: spec.language } : {}),
      ...(spec.disposition ? { disposition: spec.disposition } : {}),
      busIds
    };
  });
}

export function findLockedBusesInReduction(buses, rawCount) {
  const list = Array.isArray(buses) ? buses : [];
  const count = Math.max(0, Math.min(MAX_AUDIO_BUSES, Math.floor(Number(rawCount) || 0)));
  if (count >= list.length) return [];
  return list
    .map((bus, index) => ({ bus, index, label: `A${index + 1}` }))
    .slice(count)
    .filter(({ bus }) => bus?.locked === true);
}

export function resizeProjectAudioBuses(projectDraft, rawCount) {
  const original = structuredClone(projectDraft || {});
  let project = normalizeAudioProject(original);
  const normalizedChanged = JSON.stringify(project) !== JSON.stringify(original);
  project.buses = Array.isArray(project.buses) ? project.buses : [];
  const count = Math.max(0, Math.min(MAX_AUDIO_BUSES, Math.floor(Number(rawCount) || 0)));
  if (count === project.buses.length) return { changed: normalizedChanged, project };

  if (count > project.buses.length) {
    project.mode = 'manual';
    const hadLayout = !!project.exportLayout?.streams?.length;
    while (project.buses.length < count) project.buses.push({});
    project = normalizeAudioProject(project);
    if (!hadLayout) {
      project.exportLayout = {
        streams: [{
          id: 'out1',
          layout: count === 1 ? 'mono' : 'stereo',
          busIds: project.buses.slice(0, count === 1 ? 1 : 2).map(bus => bus.id),
        }],
      };
    }
    return { changed: true, project };
  }

  const lockedRemoved = findLockedBusesInReduction(project.buses, count);
  if (lockedRemoved.length > 0) {
    const labels = lockedRemoved.map(item => item.label);
    return {
      changed: false,
      project,
      lockedBuses: labels,
      error: `無法減少專案音軌：${labels.join('、')} 已鎖定，請先解鎖該專案音軌。`,
    };
  }

  const removedIds = new Set(project.buses.slice(count).map(bus => bus.id));
  pruneRemovedAudioBuses(project, removedIds);
  project.mode = 'manual';
  project.buses = project.buses.slice(0, count);
  project.exportLayout = {
    ...(project.exportLayout || {}),
    streams: repairAudioExportStreams(project.exportLayout?.streams),
  };
  return { changed: true, project };
}

export function hasProtectedOtherAudioSources(project, sourceId) {
  if (!project || !sourceId) return false;
  const otherUsedBusIds = new Set();
  for (const [otherId, otherMap] of Object.entries(project.sourceMaps || {})) {
    if (otherId === sourceId) continue;
    for (const r of otherMap?.channels || []) {
      if (r?.enabled === false) continue;
      for (const bid of r?.busIds || []) otherUsedBusIds.add(String(bid));
    }
  }
  if (!otherUsedBusIds.size) return false;
  const selfUsedBusIds = new Set();
  for (const r of project.sourceMaps?.[sourceId]?.channels || []) {
    if (r?.enabled === false) continue;
    for (const bid of r?.busIds || []) selfUsedBusIds.add(String(bid));
  }
  const streams = Array.isArray(project.exportLayout?.streams) ? project.exportLayout.streams : [];
  return streams.some(s => {
    if (!Array.isArray(s?.busIds) || !s.busIds.length) return false;
    if (!s.busIds.some(b => otherUsedBusIds.has(String(b)))) return false;
    const touchesSelf = s.busIds.some(b => selfUsedBusIds.has(String(b)));
    if (!touchesSelf) return true;
    if (project.mode === 'manual') return true;
    return s.layout !== 'mono' || Boolean(s.name) || Boolean(s.role) || Boolean(s.language);
  });
}

export class AudioRoutingModel {
  static editProject(project, effects = {}) {
    return createRoutingEdit(project, value => AudioRoutingModel.createProjectAdapter(value), effects);
  }

  static editDelivery(spec, { wav = false } = {}) {
    return createRoutingEdit(spec || { buses: [], streams: [] }, value => AudioRoutingModel.createDeliveryAdapter(value), { output: true, wav, allowBusReuse: true });
  }

  static createProjectAdapter(projectDraft) {
    let p = structuredClone(projectDraft);
    
    return {
      current() { return p; },
      
      setBusCount(rawCount) {
        const transition = resizeProjectAudioBuses(p, rawCount);
        p = transition.project;
        return transition.changed;
      },
      
      setStreams(streams) {
        const nextStreams = structuredClone(streams);
        const prevStreams = p.exportLayout?.streams || [];
        if (JSON.stringify(nextStreams) !== JSON.stringify(prevStreams)) p.mode = 'manual';
        p.exportLayout = { streams: nextStreams };
        if (p.monitor) p.monitor = normalizeMonitorState(p.monitor, p.exportLayout.streams);
      },

      setRoutes(sourceId, changes) {
        const channels = p.sourceMaps?.[sourceId]?.channels || [];
        const buses = new Map(p.buses.map(bus => [String(bus.id), bus]));
        for (const change of changes) {
          const route = channels.find(item => item.sourceStream === change.sourceStream && item.sourceChannel === change.sourceChannel);
          if (!route) continue;
          const prevIds = Array.isArray(route.busIds) ? route.busIds.map(String) : [];
          if (Array.isArray(change.busIds)) {
            const nextIds = [...new Set(change.busIds.map(String))]
              .map(id => buses.get(id))
              .filter(bus => bus && (!bus.locked || prevIds.includes(String(bus.id))))
              .map(bus => bus.id);
            route.busIds = nextIds;
            route.enabled = nextIds.length > 0;
          } else {
            const bus = buses.get(String(change.busId));
            if (bus?.locked && !prevIds.includes(String(bus.id))) continue;
            route.busIds = bus ? [bus.id] : [];
            route.enabled = !!bus;
          }
        }
      },

      assignGroupRoute(sourceId, channelCoords, targetBusIds) {
        const coords = Array.isArray(channelCoords) ? channelCoords : [];
        const targets = Array.isArray(targetBusIds) ? targetBusIds : [];
        const changes = coords.map((coord, idx) => ({
          sourceStream: coord.sourceStream,
          sourceChannel: coord.sourceChannel,
          busId: targets[idx] || '',
        }));
        this.setRoutes(sourceId, changes);
      },

      setSourceGroups(sourceId, groups) {
        const map = p.sourceMaps?.[sourceId];
        if (!map) return false;
        const normalized = normalizeSourceGroups(groups, map.channels || []);
        if (normalized && normalized.length) {
          map.groups = normalized;
        } else {
          delete map.groups;
        }
        return true;
      },

      /**
       * 將素材本身的分組配置（例：1–6 為 5.1FM-國語、7–8 為 2.0FM-國語）同步建立為專案音軌群組並完成配線。
       * 只處理已勾選配置（`enabled !== false`）的素材群組；未勾選群組（如暫不配置的 2.0ME／5.1ME）
       * 仍保留在 `sourceMap.groups` 中供日後隨時啟用，聲道保持未配線。
       * mode === 'source-scoped'：僅更新／新增／移除「本素材獨佔」的專案音軌群組與配線，完整保留其他獨立音檔的專案群組、A 軌與配線。
       * mode === 'replace'：若專案已有其他獨立音檔擁有專案群組，自動降級為 source-scoped 以防覆蓋其他音檔；僅單一來源時重建專案輸出編組並依序對應至 A1…An。
       * mode === 'append'：保留專案既有群組，優先使用空閒（且未被其他來源佔用）的 A 軌或於後方擴充新 A 軌並接線，
       *                    並略過已完整配至既有專案群組的編組以避免重複建立。
       */
      syncSourceGroupsToProject(sourceId, { mode = 'replace', groupIndex = null, sourceName = '', forceNew = false, allowEmpty = false, ownedBusIds = null } = {}) {
        const map = p.sourceMaps?.[sourceId];
        if (!map) return { ok: false, error: '找不到此音訊來源' };
        let allGroups = inferSourceGroupsFromMap(map, { sourceName });
        if (!allGroups.length && forceNew) {
          const chs = Array.isArray(map.channels) ? map.channels : [];
          if (chs.length) {
            const lang = detectLanguageFromText(sourceName || map.sourceName || '');
            const byWidth = { 1: ['mono', 'mono'], 2: ['2.0FM', 'stereo'], 3: ['2.1FM', '2.1'], 6: ['5.1FM', '5.1'], 8: ['7.1FM', '7.1'] };
            const spec = byWidth[chs.length];
            if (spec) {
              const [role, layout] = spec;
              allGroups = [{
                id: 'sg-1',
                role,
                layout,
                ...(lang ? { language: lang } : {}),
                name: defaultAudioGroupName({ role, layout, language: lang }),
                channels: chs.map(r => ({
                  sourceStream: Math.max(0, Math.floor(Number(r?.sourceStream) || 0)),
                  sourceChannel: Math.max(0, Math.floor(Number(r?.sourceChannel) || 0)),
                })),
              }];
            }
          }
        }
        if (!allGroups.length && !allowEmpty) return { ok: false, error: '請先設定至少一組素材音訊編組' };

        const singleMode = Number.isInteger(groupIndex);
        let groups;
        if (singleMode) {
          const picked = allGroups[groupIndex];
          if (!picked) return { ok: false, error: '找不到指定的素材編組' };
          if (picked.enabled === false) {
            delete picked.enabled;
            map.groups = normalizeSourceGroups(allGroups, map.channels || []) || allGroups;
          }
          groups = [picked];
        } else {
          groups = allGroups.filter(g => g.enabled !== false);
          if (!groups.length && !allowEmpty) return { ok: false, error: '請至少勾選一組要配置的素材編組' };
        }

        const invalid = groups.find(g => (g.channels?.length || 0) !== layoutWidth(g.layout));
        if (invalid) {
          return { ok: false, error: `「${invalid.name || invalid.role}」需要 ${layoutWidth(invalid.layout)} 個來源聲道，目前為 ${invalid.channels?.length || 0} 個` };
        }

        if (!map.groups && allGroups.length) {
          const normalized = normalizeSourceGroups(allGroups, map.channels || []);
          if (normalized?.length) map.groups = normalized;
        }

        const otherUsedBusIds = new Set();
        for (const [otherId, otherMap] of Object.entries(p.sourceMaps || {})) {
          if (otherId === sourceId) continue;
          for (const r of otherMap?.channels || []) {
            if (r?.enabled === false) continue;
            for (const bid of r?.busIds || []) otherUsedBusIds.add(String(bid));
          }
        }
        const selfUsedBusIds = new Set(Array.isArray(ownedBusIds) ? ownedBusIds.map(String) : []);
        for (const r of map.channels || []) {
          if (r?.enabled === false) continue;
          for (const bid of r?.busIds || []) selfUsedBusIds.add(String(bid));
        }

        const existingStreams = Array.isArray(p.exportLayout?.streams) ? p.exportLayout.streams : [];
        const streamTouchesOther = s => Array.isArray(s?.busIds) && s.busIds.some(b => otherUsedBusIds.has(String(b)));
        const isSelfExclusiveStream = s =>
          Array.isArray(s?.busIds) && s.busIds.length > 0 && !streamTouchesOther(s) && s.busIds.every(b => selfUsedBusIds.has(String(b)));
        const hasOtherOwnedStreams = hasProtectedOtherAudioSources(p, sourceId);

        const useSourceScoped = !singleMode && (mode === 'source-scoped' || (mode === 'replace' && hasOtherOwnedStreams));
        if (useSourceScoped) {
          const busById = new Map(p.buses.map(b => [String(b.id), b]));
          const routeByKey = new Map((map.channels || []).map(r => [`${r.sourceStream}:${r.sourceChannel}`, r]));
          const selfExclusivePrimary = existingStreams.filter(s => isSelfExclusiveStream(s) && !s.derivedFrom);
          const selfExclusiveDerived = existingStreams.filter(s => isSelfExclusiveStream(s) && !!s.derivedFrom);
          const preservedStreams = existingStreams.filter(s => !isSelfExclusiveStream(s));

          const applyGroupMeta = (baseStream, g) => {
            const next = {
              ...baseStream,
              layout: g.layout,
              name: g.name || defaultAudioGroupName(g),
            };
            if (g.role) next.role = g.role; else delete next.role;
            if (g.language) next.language = g.language; else delete next.language;
            if (g.channelOrder === 'sideFirst') next.channelOrder = 'sideFirst'; else delete next.channelOrder;
            if (g.disposition) next.disposition = g.disposition; else delete next.disposition;
            return next;
          };

          const matchedStreamById = new Map();
          const matchedGroupIdx = new Set();
          const routeByGroupIdx = new Map();

          // Pass 1：優先就地更新已完整配線至本素材獨佔群組的專案音軌，保留其 ID、busIds 與混音狀態
          groups.forEach((g, gIdx) => {
            const width = layoutWidth(g.layout);
            const mapped = (g.channels || []).map(ch => {
              const r = routeByKey.get(`${ch.sourceStream}:${ch.sourceChannel}`);
              return r && r.enabled !== false && r.busIds?.length === 1 ? String(r.busIds[0]) : '';
            });
            if (mapped.length !== width || mapped.some(id => !id)) return;
            const hit = selfExclusivePrimary.find(s =>
              !matchedStreamById.has(String(s.id))
              && Array.isArray(s.busIds) && s.busIds.length === width
              && s.busIds.every((id, i) => String(id) === mapped[i])
            );
            if (!hit) return;
            matchedStreamById.set(String(hit.id), applyGroupMeta(hit, g));
            matchedGroupIdx.add(gIdx);
            routeByGroupIdx.set(gIdx, hit.busIds.map(String));
          });

          // Pass 2：若本素材改了起始聲道但寬度相同，就地重用未鎖定的本素材獨佔群組避免軌道跳位
          groups.forEach((g, gIdx) => {
            if (matchedGroupIdx.has(gIdx)) return;
            const width = layoutWidth(g.layout);
            const hit = selfExclusivePrimary.find(s =>
              !matchedStreamById.has(String(s.id))
              && Array.isArray(s.busIds) && s.busIds.length === width
              && s.busIds.every(bid => !busById.get(String(bid))?.locked)
            );
            if (!hit) return;
            matchedStreamById.set(String(hit.id), applyGroupMeta(hit, g));
            matchedGroupIdx.add(gIdx);
            routeByGroupIdx.set(gIdx, hit.busIds.map(String));
          });

          const groupsToCreate = groups
            .map((g, gIdx) => ({ g, gIdx }))
            .filter(({ gIdx }) => !matchedGroupIdx.has(gIdx));

          // 唯獨專案沒有其他任何音軌群組且本素材全部取消勾選時，只清空本素材配線並保留原輸出群組避免專案零群組
          if (preservedStreams.length + matchedStreamById.size + groupsToCreate.length === 0) {
            const clearAll = (map.channels || []).map(r => ({
              sourceStream: r.sourceStream,
              sourceChannel: r.sourceChannel,
              busId: '',
            }));
            if (clearAll.length) this.setRoutes(sourceId, clearAll);
            return { ok: true, count: 0 };
          }

          const keptSelfDerivedIds = new Set(
            selfExclusiveDerived
              .filter(s => matchedStreamById.has(String(s.derivedFrom)))
              .map(s => String(s.id))
          );
          const obsoleteSelfBusIds = new Set();
          for (const s of selfExclusivePrimary) {
            if (!matchedStreamById.has(String(s.id))) {
              for (const bid of s.busIds || []) obsoleteSelfBusIds.add(String(bid));
            }
          }

          const keptStreamList = [];
          for (const s of existingStreams) {
            const sid = String(s.id);
            if (!isSelfExclusiveStream(s)) keptStreamList.push(s);
            else if (matchedStreamById.has(sid)) keptStreamList.push(matchedStreamById.get(sid));
            else if (keptSelfDerivedIds.has(sid)) keptStreamList.push(s);
          }

          const busyBusIds = new Set([
            ...otherUsedBusIds,
            ...keptStreamList.flatMap(s => s.busIds || []).map(String),
          ]);
          const freeUnlocked = p.buses.filter(bus => !busyBusIds.has(String(bus.id)) && !bus.locked);
          const createNeeded = groupsToCreate.reduce((sum, item) => sum + layoutWidth(item.g.layout), 0);
          const extraNeeded = Math.max(0, createNeeded - freeUnlocked.length);
          if (p.buses.length + extraNeeded > MAX_AUDIO_BUSES) {
            return { ok: false, error: `配置後總軌數 (${p.buses.length + extraNeeded}) 超過專案上限 ${MAX_AUDIO_BUSES} 軌` };
          }
          if (extraNeeded > 0) this.setBusCount(p.buses.length + extraNeeded);

          const pool = p.buses.filter(bus => !busyBusIds.has(String(bus.id)) && !bus.locked).map(bus => bus.id);
          const usedStreamIds = new Set(keptStreamList.map(s => String(s.id)));
          let seq = keptStreamList.length + 1;
          const nextId = () => {
            let id = `grp-${seq++}`;
            while (usedStreamIds.has(id)) id = `grp-${seq++}`;
            usedStreamIds.add(id);
            return id;
          };

          const nextStreams = keptStreamList.map(s => ({ ...s, busIds: (s.busIds || []).slice() }));
          for (const { g, gIdx } of groupsToCreate) {
            const width = layoutWidth(g.layout);
            const busIds = pool.splice(0, width);
            nextStreams.push({
              id: nextId(),
              layout: g.layout,
              busIds,
              name: g.name || defaultAudioGroupName(g),
              ...(g.role ? { role: g.role } : {}),
              ...(g.language ? { language: g.language } : {}),
              ...(g.channelOrder === 'sideFirst' ? { channelOrder: 'sideFirst' } : {}),
              ...(g.disposition ? { disposition: g.disposition } : {}),
            });
            routeByGroupIdx.set(gIdx, busIds);
          }

          const routeChanges = [];
          const routedKeys = new Set();
          groups.forEach((g, gIdx) => {
            const busIds = routeByGroupIdx.get(gIdx) || [];
            (g.channels || []).forEach((ch, chIdx) => {
              routedKeys.add(`${ch.sourceStream}:${ch.sourceChannel}`);
              routeChanges.push({
                sourceStream: ch.sourceStream,
                sourceChannel: ch.sourceChannel,
                busId: busIds[chIdx] || '',
              });
            });
          });
          for (const r of map.channels || []) {
            const key = `${r.sourceStream}:${r.sourceChannel}`;
            if (!routedKeys.has(key)) {
              routeChanges.push({ sourceStream: r.sourceStream, sourceChannel: r.sourceChannel, busId: '' });
            }
          }

          p.mode = 'manual';
          p.exportLayout = { streams: nextStreams };
          this.setRoutes(sourceId, routeChanges);

          // 回收「僅屬於本素材已移除群組」且未被任何其他群組／來源引用之未鎖定 A 軌，以及尾部多餘空軌，
          // 避免混音器殘留無用「未編組音軌」，同時絕不影響其他獨立音檔的 busId 與設定。
          const stillUsedBusIds = new Set([
            ...otherUsedBusIds,
            ...nextStreams.flatMap(s => s.busIds || []).map(String),
          ]);
          for (const r of map.channels || []) {
            if (r?.enabled === false) continue;
            for (const bid of r?.busIds || []) stillUsedBusIds.add(String(bid));
          }
          const removableIds = new Set();
          for (const bus of p.buses) {
            const bid = String(bus.id);
            if (!bus.locked && obsoleteSelfBusIds.has(bid) && !stillUsedBusIds.has(bid)) {
              removableIds.add(bid);
            }
          }
          if (removableIds.size && p.buses.length - removableIds.size >= 1) {
            const prevIdxById = new Map(p.buses.map((b, i) => [String(b.id), i]));
            p.buses = p.buses.filter(b => !removableIds.has(String(b.id)));
            p.buses.forEach((b, newIdx) => {
              const prevIdx = prevIdxById.get(String(b.id));
              if (prevIdx === newIdx) return;
              if (b.name === `音訊軌 ${prevIdx + 1}`) b.name = `音訊軌 ${newIdx + 1}`;
              else if (b.name === `A${prevIdx + 1}`) b.name = `A${newIdx + 1}`;
            });
          }
          let minKeep = p.buses.length;
          for (let i = p.buses.length - 1; i >= 1; i--) {
            const bus = p.buses[i];
            if (bus?.locked === true || stillUsedBusIds.has(String(bus?.id))) break;
            minKeep = i;
          }
          if (p.buses.length > minKeep) {
            p.buses = p.buses.slice(0, minKeep);
          }

          if (p.monitor) p.monitor = normalizeMonitorState(p.monitor, p.exportLayout.streams);
          return { ok: true, count: groups.length };
        }

        const totalNeeded = groups.reduce((sum, g) => sum + layoutWidth(g.layout), 0);
        if (mode === 'replace') {
          if (totalNeeded > MAX_AUDIO_BUSES) {
            return { ok: false, error: `總聲道數 (${totalNeeded}) 超過專案上限 ${MAX_AUDIO_BUSES} 軌` };
          }
          if (p.buses.slice(0, totalNeeded).some(bus => bus?.locked === true)) {
            return { ok: false, error: '目標專案音軌已鎖定，請先解鎖再套用編組。' };
          }
          if (p.buses.length < totalNeeded) this.setBusCount(totalNeeded);
          p.mode = 'manual';
          let cursor = 0;
          const nextStreams = [];
          const routeChanges = [];
          const routedKeys = new Set();
          groups.forEach((g, idx) => {
            const width = layoutWidth(g.layout);
            const busIds = p.buses.slice(cursor, cursor + width).map(bus => bus.id);
            cursor += width;
            nextStreams.push({
              id: `grp-${idx + 1}`,
              layout: g.layout,
              busIds,
              name: g.name || defaultAudioGroupName(g),
              ...(g.role ? { role: g.role } : {}),
              ...(g.language ? { language: g.language } : {}),
              ...(g.channelOrder === 'sideFirst' ? { channelOrder: 'sideFirst' } : {}),
              ...(g.disposition ? { disposition: g.disposition } : {}),
            });
            g.channels.forEach((ch, chIdx) => {
              routedKeys.add(`${ch.sourceStream}:${ch.sourceChannel}`);
              routeChanges.push({
                sourceStream: ch.sourceStream,
                sourceChannel: ch.sourceChannel,
                busId: busIds[chIdx] || '',
              });
            });
          });
          for (const r of map.channels || []) {
            const key = `${r.sourceStream}:${r.sourceChannel}`;
            if (!routedKeys.has(key)) {
              routeChanges.push({ sourceStream: r.sourceStream, sourceChannel: r.sourceChannel, busId: '' });
            }
          }
          p.exportLayout = { streams: nextStreams };
          this.setRoutes(sourceId, routeChanges);

          // 若後方仍有未鎖定且未被其他來源使用的多餘空 A 軌，一併收斂至實際配置軌數，
          // 避免「16 軌素材僅配 2.0FM + 5.1FM（8 軌）」後殘留 8 條無用空軌。
          if (p.buses.length > totalNeeded) {
            let minKeep = totalNeeded;
            for (let i = p.buses.length - 1; i >= totalNeeded; i--) {
              const bus = p.buses[i];
              if (bus?.locked === true || otherUsedBusIds.has(String(bus?.id))) {
                minKeep = i + 1;
                break;
              }
            }
            if (p.buses.length > minKeep) {
              const removedIds = new Set(p.buses.slice(minKeep).map(b => b.id));
              pruneRemovedAudioBuses(p, removedIds);
              p.buses = p.buses.slice(0, minKeep);
            }
          }

          p.monitor = normalizeMonitorState({ ...(p.monitor || {}), mode: 'group', groupIds: nextStreams[0] ? [nextStreams[0].id] : [] }, nextStreams);
          return { ok: true, count: nextStreams.length };
        }

        const routeByKey = new Map((map.channels || []).map(r => [`${r.sourceStream}:${r.sourceChannel}`, r]));

        // 追加模式下，先清除明確取消勾選的素材群組配線
        const disabledClearChanges = [];
        if (!singleMode) {
          for (const g of allGroups) {
            if (g.enabled !== false) continue;
            for (const ch of g.channels || []) {
              const key = `${ch.sourceStream}:${ch.sourceChannel}`;
              const route = routeByKey.get(key);
              if (route && Array.isArray(route.busIds) && route.busIds.length) {
                disabledClearChanges.push({ sourceStream: ch.sourceStream, sourceChannel: ch.sourceChannel, busId: '' });
              }
            }
          }
        }

        // 若某啟用群組的聲道已完整配到既有專案群組，再次點「追加已勾選」時略過它避免重複建軌
        const isAlreadyRoutedToExistingGroup = g => {
          const width = layoutWidth(g.layout);
          const mapped = (g.channels || []).map(ch => {
            const route = routeByKey.get(`${ch.sourceStream}:${ch.sourceChannel}`);
            return route && route.enabled !== false && route.busIds?.length === 1 ? String(route.busIds[0]) : '';
          });
          if (mapped.length !== width || mapped.some(id => !id)) return false;
          return existingStreams.some(s =>
            Array.isArray(s.busIds) && s.busIds.length === width
            && s.busIds.every((id, i) => String(id) === mapped[i])
          );
        };

        const groupsToAppend = (singleMode || forceNew) ? groups : groups.filter(g => !isAlreadyRoutedToExistingGroup(g));
        if (!groupsToAppend.length) {
          if (disabledClearChanges.length) this.setRoutes(sourceId, disabledClearChanges);
          return { ok: true, count: 0, alreadyRouted: true };
        }

        const prevRoutedBusIds = new Set(
          (map.channels || [])
            .filter(r => r && r.enabled !== false && Array.isArray(r.busIds))
            .flatMap(r => r.busIds.map(String))
        );

        const appendNeeded = groupsToAppend.reduce((sum, g) => sum + layoutWidth(g.layout), 0);
        const assignedIds = new Set([
          ...existingStreams.flatMap(s => s.busIds || []).map(String),
          ...otherUsedBusIds,
        ]);
        const freeBuses = p.buses.filter(bus => !assignedIds.has(String(bus.id)) && !bus.locked);
        const extraNeeded = Math.max(0, appendNeeded - freeBuses.length);
        if (p.buses.length + extraNeeded > MAX_AUDIO_BUSES) {
          return { ok: false, error: `追加後總軌數 (${p.buses.length + extraNeeded}) 超過專案上限 ${MAX_AUDIO_BUSES} 軌` };
        }
        if (extraNeeded > 0) this.setBusCount(p.buses.length + extraNeeded);
        if (existingStreams.length === 0 || !Array.isArray(p.exportLayout?.streams)) {
          p.exportLayout = { streams: [] };
        }

        const pool = p.buses.filter(bus => !assignedIds.has(String(bus.id)) && !bus.locked).map(bus => bus.id);
        const existingStreamIds = new Set(existingStreams.map(s => String(s.id)));
        const usedStreamIds = new Set(existingStreamIds);
        let seq = existingStreams.length + 1;
        const nextId = () => {
          let id = `grp-${seq++}`;
          while (usedStreamIds.has(id)) id = `grp-${seq++}`;
          usedStreamIds.add(id);
          return id;
        };
        const routeChanges = [...disabledClearChanges];
        p.mode = 'manual';
        for (const g of groupsToAppend) {
          const width = layoutWidth(g.layout);
          const busIds = pool.splice(0, width);
          p.exportLayout.streams.push({
            id: nextId(),
            layout: g.layout,
            busIds,
            name: g.name || defaultAudioGroupName(g),
            ...(g.role ? { role: g.role } : {}),
            ...(g.language ? { language: g.language } : {}),
            ...(g.channelOrder === 'sideFirst' ? { channelOrder: 'sideFirst' } : {}),
            ...(g.disposition ? { disposition: g.disposition } : {}),
          });
          g.channels.forEach((ch, chIdx) => {
            routeChanges.push({
              sourceStream: ch.sourceStream,
              sourceChannel: ch.sourceChannel,
              busId: busIds[chIdx] || '',
            });
          });
        }
        this.setRoutes(sourceId, routeChanges);
        // 獨立建軌將共用來源分開後，若原專案群組尚未標記語言且僅剩單一來源，順手補上其發音語言，
        // 讓兩條獨立軌道可直接依發音語言分組顯示（例：2.0FM-英語 + 2.0FM-國語）。
        if (forceNew && prevRoutedBusIds.size) {
          for (const stream of p.exportLayout.streams || []) {
            if (!existingStreamIds.has(String(stream.id))) continue;
            if (stream.language || !Array.isArray(stream.busIds) || !stream.busIds.length) continue;
            if (!stream.busIds.some(bid => prevRoutedBusIds.has(String(bid)))) continue;
            const streamBusSet = new Set(stream.busIds.map(String));
            const feeders = [];
            for (const [otherId, otherMap] of Object.entries(p.sourceMaps || {})) {
              if (otherId === sourceId) continue;
              const feeds = (otherMap?.channels || []).some(r =>
                r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.some(bid => streamBusSet.has(String(bid)))
              );
              if (feeds) feeders.push({ otherId, otherMap });
            }
            if (feeders.length !== 1) continue;
            const otherGroups = inferSourceGroupsFromMap(feeders[0].otherMap, { allowFilename: false });
            const matched = otherGroups.find(og => og.enabled !== false && og.language && layoutWidth(og.layout) === stream.busIds.length);
            if (matched) {
              stream.language = matched.language;
              if (matched.role) stream.role = matched.role;
              stream.name = matched.name || defaultAudioGroupName(matched);
            }
          }
        }
        if (p.monitor) p.monitor = normalizeMonitorState(p.monitor, p.exportLayout.streams);
        return { ok: true, count: groupsToAppend.length };
      },

      groupStreamsByLanguage() {
        const list = p.exportLayout?.streams;
        if (!Array.isArray(list) || list.length < 2) return false;
        const buckets = groupAudioItemsByLanguage(list);
        const reordered = buckets.flatMap(bucket => bucket.items);
        if (reordered.length !== list.length) return false;
        const changed = reordered.some((item, idx) => item !== list[idx]);
        if (!changed) return false;
        p.exportLayout = { streams: reordered };
        p.mode = 'manual';
        if (p.monitor) p.monitor = normalizeMonitorState(p.monitor, p.exportLayout.streams);
        return true;
      },

      /**
       * 依發音語言自動分類配置整個專案：
       * 1. 將已儲存素材編組中「已勾選但尚未配線」的組別補建專案音軌並接線；
       * 2. 將共用同一專案音軌的不同來源（例如英語與國語共用 A1–A2）拆分為各自獨立音軌並補上語言標記；
       * 3. 為僅由單一有語言來源餵入的未標記專案音軌補上語言；
       * 4. 最後依發音語言集中排列全部專案音軌群組。
       */
      organizeProjectByLanguage() {
        let changed = false;

        // 1. 補齊已明確儲存編組、有勾選但尚未配線的來源
        for (const [sourceId, map] of Object.entries(p.sourceMaps || {})) {
          if (!Array.isArray(map?.groups) || !map.groups.length) continue;
          const savedGroups = inferSourceGroupsFromMap(map, { allowFilename: false });
          const enabled = savedGroups.filter(g => g.enabled !== false);
          if (!enabled.length) continue;
          const routes = Array.isArray(map.channels) ? map.channels : [];
          const hasUnroutedEnabled = enabled.some(g =>
            (g.channels || []).every(ch => {
              const r = routes.find(item => item.sourceStream === ch.sourceStream && item.sourceChannel === ch.sourceChannel);
              return !r || r.enabled === false || !r.busIds?.length;
            })
          );
          if (!hasUnroutedEnabled) continue;
          const res = this.syncSourceGroupsToProject(sourceId, { mode: 'append' });
          if (res?.ok && res.count > 0) changed = true;
        }

        // 2. 拆分共用同一組專案音軌的多支來源（特別是不同發音語言疊在同一組 A 軌）
        const busUsage = new Map();
        for (const [sourceId, map] of Object.entries(p.sourceMaps || {})) {
          const used = [];
          const seen = new Set();
          for (const r of map?.channels || []) {
            if (!r || r.enabled === false || !Array.isArray(r.busIds)) continue;
            for (const bid of r.busIds) {
              const k = String(bid);
              if (!seen.has(k)) { seen.add(k); used.push(k); }
            }
          }
          if (!used.length) continue;
          const key = [...used].sort().join(',');
          if (!busUsage.has(key)) busUsage.set(key, []);
          busUsage.get(key).push(sourceId);
        }
        for (const sourceIds of busUsage.values()) {
          if (sourceIds.length < 2) continue;
          for (let i = 1; i < sourceIds.length; i++) {
            const res = this.syncSourceGroupsToProject(sourceIds[i], { mode: 'append', forceNew: true });
            if (res?.ok && res.count > 0) changed = true;
          }
        }

        // 3. 若某專案群組尚未標記語言且僅有單一來源餵入，補上其發音語言與名稱
        for (const stream of p.exportLayout?.streams || []) {
          if (stream.language || !Array.isArray(stream.busIds) || !stream.busIds.length) continue;
          const streamBusSet = new Set(stream.busIds.map(String));
          const feeders = [];
          for (const [sourceId, map] of Object.entries(p.sourceMaps || {})) {
            const feeds = (map?.channels || []).some(r =>
              r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.some(bid => streamBusSet.has(String(bid)))
            );
            if (feeds) feeders.push({ sourceId, map });
          }
          if (feeders.length !== 1) continue;
          const feederGroups = inferSourceGroupsFromMap(feeders[0].map, { allowFilename: false });
          const matched = feederGroups.find(og => og.enabled !== false && og.language && layoutWidth(og.layout) === stream.busIds.length);
          if (matched) {
            stream.language = matched.language;
            if (matched.role) stream.role = matched.role;
            stream.name = matched.name || defaultAudioGroupName(matched);
            changed = true;
          }
        }

        // 4. 依發音語言分組排列全部專案群組
        if (this.groupStreamsByLanguage()) changed = true;
        if (changed && p.monitor) {
          p.monitor = normalizeMonitorState(p.monitor, p.exportLayout?.streams || []);
        }
        return changed;
      },

      moveStream(indexOrId, delta) {
        const list = p.exportLayout?.streams;
        if (!Array.isArray(list)) return false;
        const index = resolveStreamIndex(list, indexOrId);
        const target = index + delta;
        if (index < 0 || index >= list.length || target < 0 || target >= list.length || index === target) return false;
        const [item] = list.splice(index, 1);
        list.splice(target, 0, item);
        p.mode = 'manual';
        return true;
      },
      
      applyAllMonoLayout() {
        if (!p.buses.length) return false;
        p.exportLayout = { streams: monoStreamsForBuses(p.buses) };
        return true;
      },
      
      applyDeliveryPreset(preset) {
        // 輸出編組只選取需要的 bus；縮小預設不能刪除來源配線，否則切回
        // 5.1 + 2.0 時 A7–A8 會因沒有輸入而被匯出為靜音。
        if (p.buses.length < preset.count) this.setBusCount(preset.count);
        p.mode = 'manual';
        p.exportLayout = { streams: deliveryStreamsForPreset(preset, p.buses) };
        return true;
      },
      
      addStream(spec = null) {
        const used = new Set(p.exportLayout.streams.map(stream => stream.id));
        let n = 1, id = 'out' + n;
        while (used.has(id)) { n++; id = 'out' + n; }
        const role = spec?.role ? normalizeGroupRole(spec.role, spec.layout || 'mono', spec.name) : '';
        const layout = role ? defaultLayoutForRole(role, spec?.layout) : (spec?.layout || 'mono');
        const language = normalizeAudioLanguage(spec?.language);
        const channelOrder = channelOrderForLayout(layout, spec?.channelOrder);
        const disposition = audioGroupDisposition({ role, disposition: spec?.disposition });
        const width = layoutWidth(layout);
        const assigned = new Set(p.exportLayout.streams.flatMap(s => s.busIds || []).map(String));
        const freeBuses = p.buses.filter(bus => !assigned.has(String(bus.id))).map(bus => bus.id);
        const busIds = Array.isArray(spec?.busIds) ? spec.busIds.slice()
          : (freeBuses.length >= width ? freeBuses.slice(0, width) : []);
        const name = typeof spec?.name === 'string' && spec.name.trim()
          ? spec.name.trim()
          : (role ? defaultAudioGroupName({ role, layout, language }) : '');
        p.mode = 'manual';
        p.exportLayout.streams.push({
          id,
          layout,
          busIds,
          ...(name ? { name } : {}),
          ...(role ? { role } : {}),
          ...(language ? { language } : {}),
          ...(channelOrder === 'sideFirst' ? { channelOrder } : {}),
          ...(disposition ? { disposition } : {}),
        });
      }
    };
  }

  static createDeliveryAdapter(deliveryDraft) {
    let draft = structuredClone(deliveryDraft || { buses: [], streams: [] });
    const saved = new Map((draft.buses || []).map(bus => [String(bus.id), bus]));
    const available = Array.isArray(draft.availableBuses) ? draft.availableBuses : (draft.buses || []);
    // Project buses remain selectable even when an older delivery retained only
    // a subset. Keep per-delivery overrides through editor snapshot round trips.
    draft.buses = available.map(bus => ({ ...bus, ...saved.get(String(bus.id)) }));
    draft.availableBuses = structuredClone(draft.buses);
    draft = ensureDeliveryAudioExportDefaults(draft, { appendMissing: false });
    const selectedBuses = () => {
      const buses = new Map((draft.buses || []).map(bus => [String(bus.id), bus]));
      const ids = new Set((draft.streams || []).flatMap(stream => stream.busIds || []).map(String));
      return [...ids].map(id => buses.get(id)).filter(Boolean);
    };
    
    return {
      current() {
        return {
          mode: 'manual',
          buses: draft.buses || [],
          exportLayout: { streams: draft.streams || [] },
          ...(draft.proresAudioMode ? { proresAudioMode: draft.proresAudioMode } : {}),
          ...(draft.wavPackagingMode ? { wavPackagingMode: draft.wavPackagingMode } : {}),
        };
      },
      result() {
        const buses = selectedBuses();
        // A row can switch formats after saving. An existing WAV selection must
        // follow the latest channels instead of filtering them out on return.
        return structuredClone({ ...draft, buses,
          ...(Array.isArray(draft.wavBusIds) ? { wavBusIds: buses.map(bus => String(bus.id)) } : {}) });
      },
      
      setBusCount(rawCount) {
        const buses = selectedBuses(), before = JSON.stringify(draft.streams);
        let selection = resizeDeliveryAudioBuses({ ...draft, buses }, rawCount);
        if (selection.buses.length > buses.length) {
          selection = ensureDeliveryAudioExportDefaults(selection, { appendMissing: true });
        }
        // Legacy callers may resize the selection, never the project candidates.
        draft = { ...draft, streams: selection.streams };
        return JSON.stringify(draft.streams) !== before;
      },
      
      setStreams(streams) {
        draft = { ...draft, streams: structuredClone(streams) };
      },

      moveStream(indexOrId, delta) {
        const list = [...(draft.streams || [])];
        const index = resolveStreamIndex(list, indexOrId);
        const target = index + delta;
        if (index < 0 || index >= list.length || target < 0 || target >= list.length || index === target) return false;
        const [item] = list.splice(index, 1);
        list.splice(target, 0, item);
        draft = { ...draft, streams: list };
        return true;
      },

      addDerivedDownmix(indexOrId, targetLayout) {
        const list = draft.streams || [];
        const index = resolveStreamIndex(list, indexOrId);
        const source = list[index];
        if (!source) return false;
        const width = layoutWidth(targetLayout);
        if (!Array.isArray(source.busIds) || source.busIds.length !== width) return false;
        const used = new Set((draft.streams || []).map(stream => String(stream.id)));
        let n = 1, id = 'delivery-downmix-' + n;
        while (used.has(id)) { n++; id = 'delivery-downmix-' + n; }
        const baseRole = source.role || normalizeGroupRole('', source.layout, source.name);
        const derivedRole = targetLayout === 'surround51From71'
          ? (baseRole.endsWith('ME') ? '5.1ME' : '5.1FM')
          : (baseRole.endsWith('ME') ? '2.0ME' : '2.0FM');
        const derivedName = defaultAudioGroupName({ role: derivedRole, layout: targetLayout, language: source.language });
        const nextStream = {
          id,
          layout: targetLayout,
          role: derivedRole,
          name: derivedName,
          ...(source.language ? { language: source.language } : {}),
          ...(source.channelOrder === 'sideFirst' ? { channelOrder: 'sideFirst' } : {}),
          busIds: source.busIds.slice(),
        };
        const next = [...(draft.streams || [])];
        next.splice(index + 1, 0, nextStream);
        draft = { ...draft, streams: next };
        return true;
      },

      setProresAudioMode(mode) {
        draft = { ...draft, proresAudioMode: mode === 'discrete' ? 'discrete' : 'packed' };
        return true;
      },

      setWavPackagingMode(mode) {
        draft = { ...draft, wavPackagingMode: mode === 'perGroup' ? 'perGroup' : 'single' };
        return true;
      },
      
      applyAllMonoLayout() {
        if (!(draft.buses || []).length) return false;
        draft = { ...draft, streams: monoStreamsForBuses(draft.buses) };
        return true;
      },
      
      applyDeliveryPreset(preset) {
        if (draft.buses.length < preset.count) {
          return { error: `此專案只有 ${draft.buses.length} 條可用音訊軌，無法套用 ${preset.label}。` };
        }
        draft = { ...draft, streams: deliveryStreamsForPreset(preset, draft.buses) };
        return true;
      },
      
      addStream(spec = null) {
        const used = new Set((draft.streams || []).map(stream => String(stream.id)));
        let n = 1, id = 'delivery-out-' + n;
        while (used.has(id)) { n++; id = 'delivery-out-' + n; }
        const layout = spec?.layout || 'mono';
        draft = {
          ...draft,
          streams: [...(draft.streams || []), {
            id,
            layout,
            busIds: Array.isArray(spec?.busIds) ? spec.busIds.slice() : [],
            ...(spec?.name ? { name: spec.name } : {}),
            ...(spec?.role ? { role: spec.role } : {}),
            ...(spec?.language ? { language: spec.language } : {}),
            ...(spec?.channelOrder === 'sideFirst' ? { channelOrder: 'sideFirst' } : {}),
            ...(spec?.disposition ? { disposition: spec.disposition } : {}),
          }],
        };
      },
      
      syncWavBusIds() {
        const seen = new Set();
        draft = {
          ...draft,
          wavBusIds: (draft.streams || [])
            .flatMap(stream => Array.isArray(stream?.busIds) ? stream.busIds : [])
            .map(id => String(id))
            .filter(id => id && !seen.has(id) && (seen.add(id), true))
        };
      }
    };
  }
}

/* 一次配線編輯包含來源頁與輸出頁；子頁只提交到父草稿，只有根頁會記 History。
   正式 UI 與測試走同一個 interface。preview adapter 負責套用播放增益，module
   負責何時投影、回復、驗證與提交；DOM 呼叫端不再持有 rollback 快照。 */
function createRoutingEdit(initialValue, makeAdapter, {
  preview = () => {}, record = () => {}, owns = () => true,
  finished = () => {},
  label = '設定輸出音訊聲道', output = false, wav = false, allowBusReuse = false,
  parent = null,
} = {}) {
  let initial = structuredClone(initialValue);
  let model = makeAdapter(initial);
  let active = true;
  let child = null;
  let released = false;
  const release = () => { if (!parent && !released) { released = true; finished(); } };
  const snapshot = () => structuredClone(model.result ? model.result() : model.current());
  const live = () => active && owns() && (!parent || parent.live());
  const publish = () => preview(structuredClone(model.current()));
  const change = (method, ...args) => {
    if (!live() || child) return false;
    const before = JSON.stringify(snapshot());
    const result = model[method](...args);
    if (JSON.stringify(snapshot()) !== before) publish();
    return result;
  };
  const abandon = () => {
    child?.abandon();
    child = null;
    active = false;
  };
  const accept = value => {
    model = makeAdapter(value);
    child = null;
  };
  const cancel = () => {
    if (!live()) { abandon(); release(); return false; }
    abandon();
    if (parent) { parent.accept(initial); parent.publish(); }
    else preview(structuredClone(initial));
    release();
    return true;
  };
  const dismiss = () => active && parent ? parent.dismiss() : cancel();
  const edit = {
    current() { return structuredClone(model.current()); },
    baseline() { return structuredClone(initial); },
    isActive: live,
    registerSource(sourceId,channels,options={},allocation=null) {
      if(!live()) return false;
      initial=registerAudioSource(initial,sourceId,channels,options,allocation);
      model=makeAdapter(registerAudioSource(snapshot(),sourceId,channels,options,allocation));
      if(child) child.edit.registerSource(sourceId,channels,options,allocation);
      else publish();
      return true;
    },
    setStreams: streams => change('setStreams', streams),
    setBusCount: count => change('setBusCount', count),
    allMono: () => change('applyAllMonoLayout'),
    preset: preset => change('applyDeliveryPreset', preset),
    addStream: spec => change('addStream', spec),
    moveStream: (index, delta) => change('moveStream', index, delta),
    addDerivedDownmix: (index, layout) => change('addDerivedDownmix', index, layout),
    setProresAudioMode: mode => change('setProresAudioMode', mode),
    setWavPackagingMode: mode => change('setWavPackagingMode', mode),
    setRoutes: (sourceId, routes) => change('setRoutes', sourceId, routes),
    assignGroupRoute: (sourceId, coords, targetBusIds) => change('assignGroupRoute', sourceId, coords, targetBusIds),
    setSourceGroups: (sourceId, groups) => change('setSourceGroups', sourceId, groups),
    syncSourceGroupsToProject: (sourceId, opts) => change('syncSourceGroupsToProject', sourceId, opts),
    groupStreamsByLanguage: () => change('groupStreamsByLanguage'),
    organizeProjectByLanguage: () => change('organizeProjectByLanguage'),
    output() {
      if (!live() || child) return null;
      const parentState = { live, accept, publish, dismiss };
      const nested = createRoutingEdit(snapshot(), makeAdapter, { preview, owns, output: true, parent: parentState });
      child = nested;
      return nested.edit;
    },
    commit() {
      if (!live() || child) return { saved: false, error: '音訊設定已被其他操作取代，請重新開啟。' };
      if (output) {
        const current = model.current();
        const validBuses = new Set(current.buses.map(bus => String(bus.id)));
        const globalSeen = new Set();
        const valid = current.exportLayout.streams.every(stream => {
          const ids = stream.busIds || [];
          if (ids.length !== layoutWidth(stream.layout)) return false;
          const localSeen = new Set();
          for (const id of ids) {
            const key = String(id);
            if (!validBuses.has(key) || localSeen.has(key)) return false;
            if (!allowBusReuse && globalSeen.has(key)) return false;
            localSeen.add(key);
            globalSeen.add(key);
          }
          return true;
        });
        if (!valid) {
          return {
            saved: false,
            error: wav
              ? '每個 WAV 群組需要足夠且不重複的專案音訊軌。'
              : allowBusReuse
                ? '每個輸出音軌內需要足夠且不重複的專案音訊軌。'
                : '每個專案音軌群組需要足夠且不重複的專案音訊軌。',
          };
        }
        if (wav) model.syncWavBusIds();
      }
      const result = snapshot();
      active = false;
      if (parent) parent.accept(result);
      else {
        release();
        if (JSON.stringify(result) !== JSON.stringify(initial)) record(label);
      }
      return { saved: true, spec: result };
    },
    cancel,
    dismiss,
  };
  // 子編輯的失效操作只供本 module 使用，不能成為 UI 的生命週期責任。
  return parent ? { edit, abandon } : edit;
}

class AudioPipelineManager {
  /**
   * 登錄某素材的來源聲道，回傳正規化後的 descriptor 陣列。
   * @param {object} clip 素材（需有 audioSourceId 或 audioSrc）
   * @param {Array} channels ffprobe／ingest 得到的聲道清單
   * @param {number} fallbackCount channels 為空時的聲道數推測值
   * @param {object} options 來源登錄意圖；copyFromSourceId 在各自的草稿／基準繼承配線
   */
  registerSource(clip, channels, fallbackCount = 0, options = {}, onRegistered = null) {
    if (!clip) return [];
    const sourceId = clip.audioSourceId || clip.audioSrc || null;
    if (!sourceId) return [];
    const descriptors = sourceChannelDescriptors(channels, fallbackCount);
    ensureAudioSourceMap(sourceId, descriptors, options, onRegistered);
    return descriptors;
  }

  /** 由聲道 descriptor 導出 track 上的來源座標（audioSourceId / sourceStream / sourceChannel）。 */
  sourceDescriptorFor(clip, channel, index = 0) {
    const sourceId = clip?.audioSourceId || clip?.audioSrc || null;
    return {
      audioSourceId: sourceId,
      sourceStream: Math.max(0, Math.floor(Number(channel?.sourceStream ?? 0) || 0)),
      sourceChannel: Math.max(0, Math.floor(Number(channel?.sourceChannel ?? index) || 0)),
    };
  }

  /**
   * 取得專案音訊總線之標準化串流佈局。
   * @param {object} audioProject 專案音訊物件（可選，預設讀取 State.audioProject）
   */
  getStreamLayout(audioProject = null) {
    const proj = audioProject || null;
    return proj?.exportLayout?.streams || [];
  }
}

export const AudioPipeline = new AudioPipelineManager();
export { AudioPipelineManager };
