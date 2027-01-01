/* ==============================================================================
   SUB Tool — 時間軸音訊軌道群組與聲道範圍純計算模型 (src/timeline-audio-lane-model.js)
   ==============================================================================
   抽離自 timeline-renderer.js 的純計算規則（零 DOM、零反向依賴）：
   - 主專案非衍生音軌群組過濾（primaryProjectAudioGroups）
   - 專案 A 軌編號、連續區間格式化與素材聲道對照描述
   - 扁平素材音訊軌的發音語言推導（inferFlatSourceLaneLanguage）
============================================================================== */

import { State } from './state.js';
import audioGroups from '../shared/audio-groups.cjs';

const {
  normalizeAudioLanguage,
  formatSourceChannelRangeLabel,
  inferSourceGroupsFromMap,
  isDownmixLayout,
  audioLanguageGroupMeta,
} = audioGroups;

export function primaryProjectAudioGroups(audioProject = State.audioProject) {
  const streams = audioProject?.exportLayout?.streams;
  if (!Array.isArray(streams) || !streams.length) return [];
  const primaryBusKeys = new Set(
    streams
      .filter(s => s && Array.isArray(s.busIds) && s.busIds.length > 0 && !isDownmixLayout(s.layout))
      .map(s => s.busIds.map(String).join(',')),
  );
  return streams.filter(stream => {
    if (!stream || !Array.isArray(stream.busIds) || !stream.busIds.length) return false;
    if (isDownmixLayout(stream.layout)) {
      if (stream.derivedFrom) return false;
      if (primaryBusKeys.has(stream.busIds.map(String).join(','))) return false;
    }
    return true;
  });
}

export function busIndexInProject(buses, busId) {
  const list = Array.isArray(buses) ? buses : [];
  const idx = list.findIndex(b => String(b?.id) === String(busId));
  if (idx >= 0) return idx;
  const m = /^a(\d+)$/i.exec(String(busId || ''));
  return m ? Math.max(0, parseInt(m[1], 10) - 1) : -1;
}

export function formatTrackRangeFromNumbers(prefix, nums) {
  if (!Array.isArray(nums) || !nums.length) return '';
  const unique = [...new Set(nums)].sort((a, b) => a - b);
  if (unique.length === 1) return `${prefix}${unique[0]}`;
  let contiguous = true;
  for (let i = 1; i < unique.length; i++) {
    if (unique[i] !== unique[i - 1] + 1) { contiguous = false; break; }
  }
  if (contiguous) return `${prefix}${unique[0]}–${prefix}${unique.at(-1)}`;
  if (unique.length <= 3) return unique.map(n => `${prefix}${n}`).join(',');
  return `${prefix}${unique[0]},${prefix}${unique[1]}…(${unique.length})`;
}

export function busRangeLabel(buses, busIds) {
  const nums = (Array.isArray(busIds) ? busIds : [])
    .map(id => busIndexInProject(buses, id))
    .filter(idx => idx >= 0)
    .map(idx => idx + 1);
  return formatTrackRangeFromNumbers('A', nums);
}

export function describeSourceChannelMatch(sourceId, match, audioProject = State.audioProject) {
  if (!match) return null;
  const routes = audioProject?.sourceMaps?.[sourceId]?.channels;
  const idx = Array.isArray(routes)
    ? routes.findIndex(r => Number(r.sourceStream) === match.sourceStream && Number(r.sourceChannel) === match.sourceChannel)
    : -1;
  const flatNum = idx >= 0
    ? idx + 1
    : (match.sourceStream > 0 && match.sourceChannel === 0 ? match.sourceStream + 1 : match.sourceChannel + 1);
  return {
    flatNum,
    badge: `來源 Ch ${flatNum}`,
    tooltip: `對應影片母素材第 ${flatNum} 聲道（Stream ${match.sourceStream + 1} · Ch ${match.sourceChannel + 1}），點擊開啟素材音訊配線`,
  };
}

export function sourceGroupRangeInfo(sg, sourceMap, buses) {
  const routes = Array.isArray(sourceMap?.channels) ? sourceMap.channels : [];
  const chNums = [];
  const mappedBusIds = [];
  const seenBus = new Set();
  for (const ch of (sg?.channels || [])) {
    const idx = routes.findIndex(r => Number(r.sourceStream) === ch.sourceStream && Number(r.sourceChannel) === ch.sourceChannel);
    if (idx >= 0) {
      chNums.push(idx + 1);
      const r = routes[idx];
      if (r.enabled !== false && Array.isArray(r.busIds)) {
        for (const bid of r.busIds) {
          const key = String(bid);
          if (!seenBus.has(key)) { seenBus.add(key); mappedBusIds.push(key); }
        }
      }
    }
  }
  const chRange = chNums.length
    ? formatSourceChannelRangeLabel(chNums)
    : `${(sg?.channels || []).length}ch`;
  const busRange = busRangeLabel(buses, mappedBusIds);
  return { chRange, busRange, mappedBusIds };
}

export function groupLayoutShortTag(layout, count) {
  if (layout === '5.1' || layout === 'stereoFrom51') return '5.1';
  if (layout === '7.1' || layout === 'stereoFrom71' || layout === 'surround51From71') return '7.1';
  if (layout === '2.1' || layout === 'stereoFrom21') return '2.1';
  if (layout === 'stereo' || layout === 'stereoLtRt') return '2.0';
  if (layout === 'mono') return '1.0';
  return `${count}ch`;
}

export function inferFlatSourceLaneLanguage(lane, sourceMap, audioProject = State.audioProject) {
  const hasExplicitGroups = Array.isArray(sourceMap?.groups) && sourceMap.groups.length > 0;
  if (hasExplicitGroups) {
    const savedGroups = inferSourceGroupsFromMap(sourceMap, { allowFilename: false });
    const enabledGroups = savedGroups.filter(sg => sg.enabled !== false);
    const voiceGroup = enabledGroups.find(sg => {
      const m = audioLanguageGroupMeta(sg.language, sg.role);
      return Boolean(m.language && !m.isMe);
    });
    if (voiceGroup) return voiceGroup.language;
    if (enabledGroups.length && enabledGroups.every(sg => audioLanguageGroupMeta(sg.language, sg.role).isMe)) {
      return 'zxx';
    }
    return '';
  }
  const routedBusIds = new Set(
    (sourceMap?.channels || [])
      .filter(r => r && r.enabled !== false && Array.isArray(r.busIds))
      .flatMap(r => r.busIds.map(String)),
  );
  if (routedBusIds.size) {
    const otherUsedBusIds = new Set();
    const ownSourceId = lane?.sourceId ? String(lane.sourceId) : '';
    for (const [otherId, otherMap] of Object.entries(audioProject?.sourceMaps || {})) {
      if (ownSourceId && String(otherId) === ownSourceId) continue;
      if (!ownSourceId && otherMap === sourceMap) continue;
      for (const r of otherMap?.channels || []) {
        if (r?.enabled === false) continue;
        for (const bid of r?.busIds || []) otherUsedBusIds.add(String(bid));
      }
    }
    const streams = audioProject?.exportLayout?.streams || [];
    const ownerStreams = streams.filter(s =>
      !s?.derivedFrom
      && Array.isArray(s?.busIds) && s.busIds.length > 0
      && s.busIds.some(bid => routedBusIds.has(String(bid)))
      && !s.busIds.some(bid => otherUsedBusIds.has(String(bid))));
    const voiceStream = ownerStreams.find(s => {
      const m = audioLanguageGroupMeta(s.language, s.role);
      return Boolean(m.language && !m.isMe);
    });
    if (voiceStream) return normalizeAudioLanguage(voiceStream.language);
    if (ownerStreams.length && ownerStreams.every(s => audioLanguageGroupMeta(s.language, s.role).isMe)) {
      return 'zxx';
    }
  }
  return '';
}
