/* ==============================================================================
   SUB Tool — 時間軸渲染與互動模組 (Timeline Engine)
   ==============================================================================
   
   【架構與職責總覽】
   本檔案是唯一的時間軸引擎：將「時間」視覺化，並處理所有時間軸 DOM/Canvas 互動與操作。
   包含尺規 (Ruler)、音訊波形 (Waveform)、軌道容器 (Tracks)、與片段區塊 (Cues)。
   
   1. 高 DPI Canvas 渲染
      波形與尺規是透過 HTML5 Canvas 繪製。為了在不同螢幕縮放 (devicePixelRatio)
      下保持清晰度，本模組實作了物理像素與邏輯 CSS 像素的解耦，所有的 Canvas
      繪製在 `drawRuler` 與 `drawWave` 中都已包含 Scale 縮放修正。
      
   2. 座標系統轉換
      時間與像素的互轉是本模組核心 (`timeToX`, `xToTime`)。
      牽扯到 Zoom Level 的變化時，為了維持播放頭 (Playhead) 的視覺穩定，
      `layoutTimeline` 與 `setZoom` 內部處理了複雜的 Scroll Left 數學補償。
      
   3. 高效能局部重繪 (DOM 虛擬化概念)
      因為軌道上可能有數千個字幕片段，如果每次 `requestAnimationFrame` 都重繪整個 DOM
      將會嚴重卡頓。本模組實作了選擇性的狀態更新，例如透過 `updatePlayhead` 只平移
      指標，而不會觸發重新排版。

   【維護鐵律】
   - 繪製函式中 (特別是 requestAnimationFrame 的迴圈)，【絕對禁止】頻繁呼叫
     引起 Reflow 的屬性 (如 offsetWidth, clientHeight)。請改讀取緩存的 `viewportW` 變數。
============================================================================== */
import { $, video, tlScroll, tlLayer, tlTracks, rulerCv } from './dom.js';
import { fitScale } from './image-compositor-engine.js'; // 「符合視窗」與匯出共用同一條 contain 公式
import { State, trackVisible, newTrack, syncTrackCount, isSel, isClipSel, cueSuffix, newVideoTrack, ensureVideoTrackCount, videoTrackVisible, resetVideoTracks, newId,
  setSelection, deselect, pruneSelection, focusTrackKind, clearSelection,
  WAVE_GAIN_PRESETS, normalizeWaveGain, saveConfig } from './state.js';
import perfProfile from '../shared/performance-profile.cjs';
import {
  buildSubtitleGroups,
  buildTimelineSubtitleLayout,
  isSubtitleTrackInLanguageTab,
  isSubtitleTrackPreviewVisible,
  parseSubtitleTrackName,
  resolveSubtitleTrackMeta,
} from './subtitle-groups.js';
import audioGroups from '../shared/audio-groups.cjs';

const {
  SUBTITLE_LANGUAGES,
  AUDIO_LANGUAGES,
  audioLanguageInfo,
  audioLanguageLabel,
  subtitleLanguageLabel,
  normalizeAudioLanguage,
  uiChannelLabels,
  sourceChannelGroupLabel,
  formatSourceChannelRangeLabel,
  hasStructuredAudioGroups,
  formatAudioGroupName,
  normalizeMonitorState,
  inferSourceGroupsFromMap,
  isDownmixLayout,
  audioLanguageGroupMeta,
  groupAudioItemsByLanguage,
  shouldGroupAudioByLanguage,
  formatDistinctiveSourceName,
} = audioGroups;
import { clamp, pad, escapeHTML, escapeHTMLWithSpaces } from './util.js';
import { Media, Wave } from './media.js';
import { selectCue, refreshSelectionUI, renderSubRow, syncSubListToTime } from './subtitles.js';
import { sortCues, sweepContainedCues, planContainedCueRemovals, trackLocked, cueTrackLocked, cuesTrackLocked, moveCuesToTrack } from './subtitle-model.js';
import { encoreParts, encoreToSec, snapTimeToFrame, fmtClock, secToSRT, secToASS, secToEncore, getExactFps } from './time.js';
import { emit } from './events.js';
import { isProjectGuardDone, ensureProjectSaved, Project } from './project.js';
import { showToast, openModal, closeModal } from './ui.js';
import { jklReset, nudge } from './keyboard.js';
import { History, recordHistory } from './history.js';
import { requestSubtitleRemoval } from './subtitle-removal-guard.js';
import { refreshMpvSubs, setFirstLoad } from './video-renderer.js';
import { subtitlePreviewIndex } from './subtitle-preview-index.js';
import { subtitleOverlapRanges } from './subtitle-audit.js';
import { getNoteCategoryMeta } from './note-categories.js';
import { beginTimelineTrackEdit, updateTimelineTrack, ABSENT } from './timeline-edit-transaction.js';
import {
  beginTimelineGestureLifecycle,
  planCueGesturePreview,
  planClipGesturePreview,
  planClipGroupGesturePreview,
  planClipRippleBounds,
  planAudioGesturePreview,
} from './timeline-gesture-transaction.js';
import { hideCtx, showCtx, showCueMenu, refreshOpenWaveMenu } from './menus.js';
import { menuLabel } from './ui-icons.js';
import {
  ensureTimelineSequencesInitialized,
  switchTimelineSequence,
  createTimelineSequence,
  renameTimelineSequence,
  deleteTimelineSequence,
  openCreateSequenceModal,
  openRenameSequenceModal,
  confirmDeleteTimelineSequence,
  showSequenceTabContextMenu,
} from './timeline-sequences.js';
import { waveOptionLabel } from './timeline-context-menu-model.js';
import { Seq } from './sequence.js';
import { timeToX, xToTime, snapTargets, snapVal, findHoverSnap, cueNeighborBounds, groupCueNeighborBounds, requestPointerSeek } from './timeline-interaction-engine.js';
import { planCueStyleAssignment } from './subtitle-style-engine.js';
import { effStyle, getAllPresets, STYLE_DEFAULTS, styleMatchesPreset, screenYToSafeFrameY } from './substyle.js';
import { assetRange, externalSourceTime } from './external-audio.js';
import { getProvisionalSourceWaveform } from './provisional-source-waveform.js';
import { getActiveTimelineSceneCutTimes, clipTimelineSceneCuts } from './scene-cuts.js';
import {
  findHoveredTimelineSceneCut,
  updateSceneCutHoverPreview,
  hideSceneCutHoverPreview,
} from './scene-cut-preview.js';

import { on as _onEvent } from './events.js';
import { selectClip, selectClips, clearClipSelection } from './clip-model.js';
function syncAudioClipSelectionClasses(){
  if(!tlAtracks) return;
  for(const el of tlAtracks.querySelectorAll('.audio-clip-block:not(.external-audio-block)')){
    el.classList.toggle('selected', isClipSel(el.dataset.clipId));
  }
}
_onEvent('clip:blocksChanged', ()=>{ renderClipBlocks(); syncAudioClipSelectionClasses(); });
_onEvent('timeline:waveGain', value => setWaveGain(value));

/* ===== 5. 時間軸 ====================================================== */
import * as L from './timeline-interaction-engine.js';
const { RULER_H, ROW_H } = L;
const PROVISIONAL_WAVE_HEIGHT=48;
const CHANNEL_SUBROW_HEIGHT=34;
const AUDIO_LANG_HEAD_H=26;
const _expandedAudioLanes=new Set();
const _groupTrackHeights=new Map();
let _subGroupSoloSnapshot=null;
let _langTabMonitorSnapshot=null;
let _lastLangTabsSignature='';
let _langTabsKeyboardBound=false;
let _lastSeqTabsSignature='';
let _seqTabsEventsBound=false;

function primaryProjectAudioGroups(){
  const streams=State.audioProject?.exportLayout?.streams;
  if(!Array.isArray(streams)||!streams.length) return [];
  const primaryBusKeys=new Set(
    streams
      .filter(s=>s && Array.isArray(s.busIds) && s.busIds.length>0 && !isDownmixLayout(s.layout))
      .map(s=>s.busIds.map(String).join(','))
  );
  return streams.filter(stream=>{
    if(!stream || !Array.isArray(stream.busIds) || !stream.busIds.length) return false;
    if(isDownmixLayout(stream.layout)){
      if(stream.derivedFrom) return false;
      if(primaryBusKeys.has(stream.busIds.map(String).join(','))) return false;
    }
    return true;
  });
}

function busIndexInProject(buses, busId){
  const idx=buses.findIndex(b=>String(b?.id)===String(busId));
  if(idx>=0) return idx;
  const m=/^a(\d+)$/i.exec(String(busId||''));
  return m ? Math.max(0, parseInt(m[1],10)-1) : -1;
}

function formatTrackRangeFromNumbers(prefix, nums){
  if(!nums.length) return '';
  const unique=[...new Set(nums)].sort((a,b)=>a-b);
  if(unique.length===1) return `${prefix}${unique[0]}`;
  let contiguous=true;
  for(let i=1;i<unique.length;i++){
    if(unique[i]!==unique[i-1]+1){ contiguous=false; break; }
  }
  if(contiguous) return `${prefix}${unique[0]}–${prefix}${unique.at(-1)}`;
  if(unique.length<=3) return unique.map(n=>`${prefix}${n}`).join(',');
  return `${prefix}${unique[0]},${prefix}${unique[1]}…(${unique.length})`;
}

function busRangeLabel(buses, busIds){
  const nums=(Array.isArray(busIds)?busIds:[])
    .map(id=>busIndexInProject(buses, id))
    .filter(idx=>idx>=0)
    .map(idx=>idx+1);
  return formatTrackRangeFromNumbers('A', nums);
}

function describeSourceChannelMatch(sourceId, match){
  if(!match) return null;
  const routes=State.audioProject?.sourceMaps?.[sourceId]?.channels;
  const idx=Array.isArray(routes)
    ? routes.findIndex(r=>Number(r.sourceStream)===match.sourceStream && Number(r.sourceChannel)===match.sourceChannel)
    : -1;
  const flatNum=idx>=0
    ? idx+1
    : (match.sourceStream>0 && match.sourceChannel===0 ? match.sourceStream+1 : match.sourceChannel+1);
  return {
    flatNum,
    badge:`來源 Ch ${flatNum}`,
    tooltip:`對應影片母素材第 ${flatNum} 聲道（Stream ${match.sourceStream+1} · Ch ${match.sourceChannel+1}），點擊開啟素材音訊配線`,
  };
}

function sourceGroupRangeInfo(sg, sourceMap, buses){
  const routes=Array.isArray(sourceMap?.channels)?sourceMap.channels:[];
  const chNums=[];
  const mappedBusIds=[];
  const seenBus=new Set();
  for(const ch of (sg.channels||[])){
    const idx=routes.findIndex(r=>Number(r.sourceStream)===ch.sourceStream && Number(r.sourceChannel)===ch.sourceChannel);
    if(idx>=0){
      chNums.push(idx+1);
      const r=routes[idx];
      if(r.enabled!==false && Array.isArray(r.busIds)){
        for(const bid of r.busIds){
          const key=String(bid);
          if(!seenBus.has(key)){ seenBus.add(key); mappedBusIds.push(key); }
        }
      }
    }
  }
  const chRange=chNums.length
    ? formatSourceChannelRangeLabel(chNums)
    : `${(sg.channels||[]).length}ch`;
  const busRange=busRangeLabel(buses, mappedBusIds);
  return { chRange, busRange, mappedBusIds };
}

function entryChannelsForBusSet(entry, busIdSet){
  const sourceId=clipAudioSourceId(entry?.source);
  if(!sourceId) return [];
  const routes=State.audioProject?.sourceMaps?.[sourceId]?.channels;
  if(!Array.isArray(routes)||!routes.length) return [];
  const matched=[];
  for(const route of routes){
    if(route?.enabled===false || !Array.isArray(route?.busIds) || !route.busIds.length) continue;
    const hitBusIds=route.busIds.map(String).filter(id=>busIdSet.has(id));
    if(!hitBusIds.length) continue;
    matched.push({
      sourceStream:Math.max(0,Math.floor(Number(route.sourceStream)||0)),
      sourceChannel:Math.max(0,Math.floor(Number(route.sourceChannel)||0)),
      busIds:hitBusIds,
      route,
    });
  }
  return matched;
}

function hasOverlappingDistinctSources(groupEntries){
  if(!Array.isArray(groupEntries) || groupEntries.length < 2) return false;
  for(let i=0; i<groupEntries.length; i++){
    const a=groupEntries[i];
    const aId=clipAudioSourceId(a?.source);
    if(!aId) continue;
    const aStart=Number(a.start)||0;
    const aEnd=Number(a.end)||aStart;
    for(let j=i+1; j<groupEntries.length; j++){
      const b=groupEntries[j];
      const bId=clipAudioSourceId(b?.source);
      if(!bId || bId===aId) continue;
      const bStart=Number(b.start)||0;
      const bEnd=Number(b.end)||bStart;
      if(aStart < bEnd - 0.001 && bStart < aEnd - 0.001) return true;
    }
  }
  return false;
}

function groupLayoutShortTag(layout, count){
  if(layout==='5.1'||layout==='stereoFrom51') return '5.1';
  if(layout==='7.1'||layout==='stereoFrom71'||layout==='surround51From71') return '7.1';
  if(layout==='2.1'||layout==='stereoFrom21') return '2.1';
  if(layout==='stereo'||layout==='stereoLtRt') return '2.0';
  if(layout==='mono') return '1.0';
  return `${count}ch`;
}

function inferFlatSourceLaneLanguage(lane, sourceMap){
  const hasExplicitGroups = Array.isArray(sourceMap?.groups) && sourceMap.groups.length > 0;
  if(hasExplicitGroups){
    const savedGroups = inferSourceGroupsFromMap(sourceMap, { allowFilename: false });
    const enabledGroups = savedGroups.filter(sg => sg.enabled !== false);
    const voiceGroup = enabledGroups.find(sg => {
      const m = audioLanguageGroupMeta(sg.language, sg.role);
      return Boolean(m.language && !m.isMe);
    });
    if(voiceGroup) return voiceGroup.language;
    if(enabledGroups.length && enabledGroups.every(sg => audioLanguageGroupMeta(sg.language, sg.role).isMe)){
      return 'zxx';
    }
    return '';
  }
  const routedBusIds = new Set(
    (sourceMap?.channels || [])
      .filter(r => r && r.enabled !== false && Array.isArray(r.busIds))
      .flatMap(r => r.busIds.map(String))
  );
  if(routedBusIds.size){
    const otherUsedBusIds = new Set();
    const ownSourceId = lane?.sourceId ? String(lane.sourceId) : '';
    for(const [otherId, otherMap] of Object.entries(State.audioProject?.sourceMaps || {})){
      if(ownSourceId && String(otherId) === ownSourceId) continue;
      if(!ownSourceId && otherMap === sourceMap) continue;
      for(const r of otherMap?.channels || []){
        if(r?.enabled === false) continue;
        for(const bid of r?.busIds || []) otherUsedBusIds.add(String(bid));
      }
    }
    const streams = State.audioProject?.exportLayout?.streams || [];
    const ownerStreams = streams.filter(s =>
      !s?.derivedFrom
      && Array.isArray(s?.busIds) && s.busIds.length > 0
      && s.busIds.some(bid => routedBusIds.has(String(bid)))
      && !s.busIds.some(bid => otherUsedBusIds.has(String(bid)))
    );
    const voiceStream = ownerStreams.find(s => {
      const m = audioLanguageGroupMeta(s.language, s.role);
      return Boolean(m.language && !m.isMe);
    });
    if(voiceStream) return normalizeAudioLanguage(voiceStream.language);
    if(ownerStreams.length && ownerStreams.every(s => audioLanguageGroupMeta(s.language, s.role).isMe)){
      return 'zxx';
    }
  }
  return '';
}

function summarizeSourceLaneRouting(lane, sourceMap, buses){
  const routes = Array.isArray(sourceMap?.channels) ? sourceMap.channels : [];
  if(!routes.length) return null;
  const busIds = [];
  const seenBus = new Set();
  let routedCount = 0;
  for(const r of routes){
    if(r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.length){
      routedCount++;
      for(const bid of r.busIds){
        const key = String(bid);
        if(!seenBus.has(key)){ seenBus.add(key); busIds.push(key); }
      }
    }
  }
  const busRange = busRangeLabel(buses, busIds);
  if(!routedCount){
    return { text: `${routes.length}ch 未配置`, unrouted: true, title: `共 ${routes.length} 聲道尚未配置至專案音軌，點「配置」挑選要接入的編組` };
  }
  if(routedCount < routes.length){
    return { text: busRange ? `${busRange} · ${routedCount}/${routes.length}ch` : `${routedCount}/${routes.length}ch`, unrouted: false, title: `已配置 ${routedCount}/${routes.length} 聲道至 ${busRange || '專案音軌'}` };
  }
  return busRange ? { text: busRange, unrouted: false, title: `已配置至專案音軌 ${busRange}` } : null;
}

function collectSourceLaneTopItems(lanes, allLaneNames, { startDisplayIndex = 0, matchedChannelsByEntry = null } = {}){
  const items=[];
  let laneIdx=startDisplayIndex;
  for(const lane of lanes){
    const sourceMap=State.audioProject?.sourceMaps?.[lane.sourceId]||null;
    const sourceName=lane.source?.name || lane.label || '';
    // 時間軸只依使用者已儲存的素材分組或多串流母帶拆軌；未確認的檔名規格留待點「配置」後由使用者決定勾選。
    const allSourceGroups=sourceMap ? inferSourceGroupsFromMap(sourceMap, { sourceName, allowFilename: false }) : [];
    const enabledSourceGroups=allSourceGroups.filter(sg => sg.enabled !== false);
    if(enabledSourceGroups.length>=2 || (enabledSourceGroups.length===1 && allSourceGroups.length>=2)){
      for(const sg of enabledSourceGroups){
        const sgChKeys=(sg.channels||[]).map(ch=>`${Math.max(0,Math.floor(Number(ch.sourceStream)||0))}:${Math.max(0,Math.floor(Number(ch.sourceChannel)||0))}`);
        if(matchedChannelsByEntry && sgChKeys.length){
          const alreadyCovered=lane.entries.every(e=>{
            const set=matchedChannelsByEntry.get(e);
            return set && sgChKeys.every(k=>set.has(k));
          });
          if(alreadyCovered) continue;
        }
        items.push({
          itemKind:'source-group',
          language:sg.language||'',
          role:sg.role||'mono',
          layout:sg.layout||'mono',
          channelCount:Array.isArray(sg.channels)&&sg.channels.length ? sg.channels.length : 1,
          sg,
          lane,
          sourceMap,
          sourceName,
          allLaneNames,
        });
      }
    }else{
      const activeRoutedKeys=(sourceMap?.channels||[])
        .filter(r=>r && r.enabled!==false && Array.isArray(r.busIds) && r.busIds.length>0)
        .map(r=>`${Math.max(0,Math.floor(Number(r.sourceStream)||0))}:${Math.max(0,Math.floor(Number(r.sourceChannel)||0))}`);
      const unmatchedEntries=matchedChannelsByEntry
        ? lane.entries.filter(e=>{
          const set=matchedChannelsByEntry.get(e);
          if(!set || set.size===0) return true;
          return activeRoutedKeys.some(k=>!set.has(k));
        })
        : lane.entries;
      if(!unmatchedEntries.length) continue;
      const displayIndex=laneIdx++;
      const chCount=Array.isArray(sourceMap?.channels)&&sourceMap.channels.length
        ? sourceMap.channels.length
        : Math.max(1, sourceChannelDescriptorsForLane(lane).length);
      items.push({
        itemKind:'source',
        language:inferFlatSourceLaneLanguage(lane, sourceMap),
        role:enabledSourceGroups[0]?.role||'',
        layout:enabledSourceGroups[0]?.layout||'mono',
        channelCount:chCount,
        lane: unmatchedEntries.length===lane.entries.length ? lane : { ...lane, entries: unmatchedEntries },
        sourceMap,
        sourceName,
        allLaneNames,
        displayIndex,
      });
    }
  }
  return items;
}

function appendTopAudioItemRows(rows, item, startY, { buses, inLangGroup=false, langKey='', monitor=null, monGroupSet=null, primaryGroupCount=0, rowIndex=0 }={}){
  let y0=startY;
  if(item.itemKind==='project-group'){
    const { group, groupEntries } = item;
    const groupBusIds=(Array.isArray(group.busIds)?group.busIds:[]).map(String);
    const laneId=`group:${group.id}`;
    const speakers=uiChannelLabels(group.layout||'mono', group.channelOrder, {short:true});
    const expandable=groupBusIds.length>1;
    const expanded=expandable && _expandedAudioLanes.has(laneId);
    const primarySource=groupEntries[0]?.source||null;
    const primarySourceId=primarySource?clipAudioSourceId(primarySource):'';
    const sourceFullName=primarySource?.name||'';
    const sourceShortName=(item.laneCount>=2 && sourceFullName)
      ? formatDistinctiveSourceName(sourceFullName, item.allLaneNames||[], { maxLen: 26 })
      : '';
    const customH=_groupTrackHeights.get(laneId);
    const h=L.sourceAudioRowH({height:customH ?? group.height});
    const rangeText=busRangeLabel(buses, groupBusIds);
    const groupName=formatAudioGroupName(group);
    const langInfo=audioLanguageInfo(group.language||'');
    const isMonitored=monitor ? (monitor.mode==='all' || monGroupSet.has(String(group.id))) : true;
    const monitoredGroupCount=monitor ? (monitor.mode==='all' ? primaryGroupCount : monGroupSet.size) : primaryGroupCount;

    rows.push({
      kind:'group',
      inLangGroup,
      langKey,
      laneId,
      groupId:String(group.id),
      group,
      groupIndex:rowIndex,
      groupName,
      role:group.role||'mono',
      layout:group.layout||'mono',
      language:group.language||'',
      langColor:langInfo.color||'#38bdf8',
      rangeText,
      busIds:groupBusIds,
      isMonitored,
      monitorMode:monitor?.mode||'all',
      monitoredGroupCount,
      sourceId:primarySourceId,
      source:primarySource,
      sourceShortName,
      sourceFullName,
      external:!!groupEntries[0]?.external,
      label:groupName,
      entries:groupEntries,
      channelCount:groupBusIds.length,
      expandable,
      expanded,
      index:rowIndex,
      y0,
      h,
    });
    y0+=h;

    if(expanded){
      groupBusIds.forEach((bid,chIdx)=>{
        const bIdx=busIndexInProject(buses, bid);
        const bus=bIdx>=0?buses[bIdx]:null;
        const aLabel=bIdx>=0?`A${bIdx+1}`:bid;
        const spk=speakers[chIdx]||`Ch${chIdx+1}`;
        const subEntries=groupEntries.map(ge=>{
          const chMatches=ge.groupChannels.filter(ch=>ch.busIds.includes(bid));
          return chMatches.length?{...ge,channelMatches:chMatches}:null;
        }).filter(Boolean);
        const firstMatch=subEntries[0]?.channelMatches?.[0]||null;
        const firstSource=subEntries[0]?.source||primarySource;
        const firstSourceId=firstSource?clipAudioSourceId(firstSource):primarySourceId;
        const matchInfo=firstMatch?describeSourceChannelMatch(firstSourceId,firstMatch):null;
        const srcSummary=subEntries.length
          ? (firstMatch
            ? (subEntries[0].channelMatches.length>1
              ? `來源 ${subEntries[0].channelMatches.length} 聲道`
              : matchInfo.badge)
            : '已接線')
          : '未接來源';
        const srcTooltip=subEntries.length
          ? (firstMatch
            ? (subEntries[0].channelMatches.length>1
              ? `共混入母素材 ${subEntries[0].channelMatches.length} 條聲道，點擊開啟素材音訊配線`
              : matchInfo.tooltip)
            : '點擊開啟素材音訊配線')
          : '尚未接上母素材聲道，點擊開啟設定';
        rows.push({
          kind:'channel',
          parentKind:'group',
          parentGroupId:String(group.id),
          parentIndex:rowIndex,
          parentMonitored:isMonitored,
          busId:bid,
          bus,
          sourceId:firstSourceId,
          source:firstSource,
          sourceStream:firstMatch?.sourceStream ?? 0,
          sourceChannel:firstMatch?.sourceChannel ?? chIdx,
          channelKey:`bus:${bid}`,
          channelLabel:`${aLabel} · ${spk}`,
          sourceSummary:srcSummary,
          sourceTooltip:srcTooltip,
          entries:subEntries,
          y0,
          h:CHANNEL_SUBROW_HEIGHT,
        });
        y0+=CHANNEL_SUBROW_HEIGHT;
      });
    }
    return y0;
  }

  if(item.itemKind==='source-group'){
    const { sg, lane, sourceMap } = item;
    const routes=Array.isArray(sourceMap?.channels)?sourceMap.channels:[];
    const laneId=`${lane.laneId}:sg:${sg.id}`;
    const sgChannels=(sg.channels||[]).map(ch=>({
      sourceStream:Math.max(0,Math.floor(Number(ch.sourceStream)||0)),
      sourceChannel:Math.max(0,Math.floor(Number(ch.sourceChannel)||0)),
    }));
    const expandable=sgChannels.length>1;
    const expanded=expandable && _expandedAudioLanes.has(laneId);
    const customH=_groupTrackHeights.get(laneId);
    const h=L.sourceAudioRowH({height:customH ?? lane.source?.height});
    const groupName=formatAudioGroupName(sg);
    const langInfo=audioLanguageInfo(sg.language||'');
    const { chRange, busRange, mappedBusIds }=sourceGroupRangeInfo(sg, sourceMap, buses);
    const groupEntries=lane.entries.map(entry=>({...entry,groupChannels:sgChannels}));
    const sourceFullName=item.sourceName || lane.label || '';
    const sourceShortName=(item.allLaneNames?.length>=2 && sourceFullName)
      ? formatDistinctiveSourceName(sourceFullName, item.allLaneNames, { maxLen: 26 })
      : '';
    rows.push({
      ...lane,
      kind:'source-group',
      inLangGroup,
      langKey,
      laneId,
      groupId:String(sg.id),
      sourceGroup:sg,
      groupName,
      role:sg.role||'mono',
      layout:sg.layout||'mono',
      language:sg.language||'',
      langColor:langInfo.color||'#38bdf8',
      rangeText:busRange||chRange,
      chRange,
      busRange,
      busIds:mappedBusIds,
      groupChannels:sgChannels,
      entries:groupEntries,
      sourceShortName,
      sourceFullName,
      label:groupName,
      index:rowIndex,
      y0,
      h,
      channelCount:sgChannels.length,
      expandable,
      expanded,
    });
    y0+=h;
    if(expanded){
      const speakers=uiChannelLabels(sg.layout||'mono', sg.channelOrder, {short:true});
      sgChannels.forEach((ch,chIdx)=>{
        const routeIdx=routes.findIndex(r=>Number(r.sourceStream)===ch.sourceStream && Number(r.sourceChannel)===ch.sourceChannel);
        const route=routeIdx>=0?routes[routeIdx]:null;
        const flatCh=routeIdx>=0?routeIdx+1:(ch.sourceStream>0&&ch.sourceChannel===0?ch.sourceStream+1:ch.sourceChannel+1);
        const spk=speakers[chIdx]||`Ch ${chIdx+1}`;
        rows.push({
          ...lane,
          kind:'channel',
          parentKind:'source-group',
          parentIndex:rowIndex,
          sourceStream:ch.sourceStream,
          sourceChannel:ch.sourceChannel,
          channelKey:`${ch.sourceStream}:${ch.sourceChannel}`,
          channelLabel:`Ch ${flatCh} · ${spk}`,
          route,
          y0,
          h:CHANNEL_SUBROW_HEIGHT,
        });
        y0+=CHANNEL_SUBROW_HEIGHT;
      });
    }
    return y0;
  }

  const { lane, sourceMap, sourceName, allLaneNames, displayIndex } = item;
  const channels=sourceChannelDescriptorsForLane(lane);
  const expandable=channels.length>1;
  const expanded=expandable && _expandedAudioLanes.has(lane.laneId);
  const h=L.sourceAudioRowH(lane.source);
  const displayLabel=formatDistinctiveSourceName(lane.label, allLaneNames, { maxLen: 26 });
  const routeStatus=summarizeSourceLaneRouting(lane, sourceMap, buses);
  const shownIdx=Number.isInteger(displayIndex) ? displayIndex : rowIndex;
  rows.push({...lane,displayLabel,routeStatus,inLangGroup,langKey,kind:'source',index:shownIdx,y0,h,channelCount:channels.length,expandable,expanded});
  y0+=h;
  if(expanded){
    const multiStream=channels.some(ch=>ch.sourceStream!==0);
    for(const ch of channels){
      const grpInfo=sourceMap?sourceChannelGroupLabel(sourceMap,ch.sourceStream,ch.sourceChannel,{sourceName}):null;
      const chLabel=grpInfo
        ? grpInfo.fullLabel
        : (ch.label||(multiStream?`S${ch.sourceStream+1}·C${ch.sourceChannel+1}`:`Ch ${ch.sourceChannel+1}`));
      rows.push({
        ...lane,
        kind:'channel',
        parentKind:'source',
        parentIndex:shownIdx,
        sourceStream:ch.sourceStream,
        sourceChannel:ch.sourceChannel,
        channelKey:`${ch.sourceStream}:${ch.sourceChannel}`,
        channelLabel:chLabel,
        route:ch.route,
        y0,
        h:CHANNEL_SUBROW_HEIGHT,
      });
      y0+=CHANNEL_SUBROW_HEIGHT;
    }
  }
  return y0;
}

function sourceChannelDescriptorsForLane(lane){
  const sourceId=lane.sourceId;
  const routes=State.audioProject?.sourceMaps?.[sourceId]?.channels;
  if(Array.isArray(routes)&&routes.length){
    return routes.map((route,index)=>({
      sourceStream:Number(route.sourceStream)||0,
      sourceChannel:Number(route.sourceChannel)||0,
      route,
      index,
    }));
  }
  const waveOpts=(Wave.getSourceWaveOptions?.(lane.source)||[]).filter(o=>o.kind==='channel');
  if(waveOpts.length){
    return waveOpts.map((opt,index)=>({
      sourceStream:opt.sourceStream,
      sourceChannel:opt.sourceChannel,
      route:null,
      index,
      label:opt.sourceLabel||opt.label,
    }));
  }
  return [];
}

function channelTargetSummary(route){
  const busIds=Array.isArray(route?.busIds)?route.busIds:[];
  if(!busIds.length || route?.enabled===false) return { text:'未配線', busIds:[] };
  const buses=State.audioProject?.buses||[];
  const streams=State.audioProject?.exportLayout?.streams||[];
  const tags=busIds.map(bid=>{
    const bIdx=buses.findIndex(b=>String(b.id)===String(bid));
    const aLabel=bIdx>=0?`A${bIdx+1}`:String(bid);
    const owner=streams.find(s=>Array.isArray(s.busIds)&&s.busIds.some(id=>String(id)===String(bid)));
    if(!owner) return aLabel;
    const chIdx=owner.busIds.findIndex(id=>String(id)===String(bid));
    const spk=uiChannelLabels(owner.layout||'mono',owner.channelOrder,{short:true})[chIdx]||'';
    return spk?`${aLabel} ${spk}`:aLabel;
  });
  return { text:tags.join('+'), busIds };
}

function openSubtitleTrackLanguagePicker(meta){
  if(!meta) return;
  const parsed=parseSubtitleTrackName(meta.name||'');
  const curLang=normalizeAudioLanguage(meta.language||'');
  const isPresetSubLang=SUBTITLE_LANGUAGES.some(l=>l.code===curLang);
  const curAudioLang=normalizeAudioLanguage(meta.audioLanguage||'');
  const isPresetAudioLang=AUDIO_LANGUAGES.some(l=>l.code===curAudioLang);
  const { groups:existingGroups } = buildSubtitleGroups(State.tracks);
  const existingNames=[...new Set(existingGroups.map(g=>g.name).filter(Boolean))];
  const hasExplicitGroup=typeof meta.group==='string';
  const curGroupVal=!hasExplicitGroup ? '__auto__'
    : meta.group==='' ? '__none__'
      : existingNames.includes(meta.group) ? `grp:${meta.group}` : '__custom__';
  const mkSubLangOpts=(cur,autoLabel)=>{
    const head=`<option value=""${!cur?' selected':''}>${escapeHTML(autoLabel)}</option>`;
    const rest=SUBTITLE_LANGUAGES.map(l=>
      `<option value="${escapeHTML(l.code)}"${l.code===cur?' selected':''}>${escapeHTML(l.label)}</option>`
    ).join('');
    const legacy=cur && !isPresetSubLang
      ? `<option value="${escapeHTML(cur)}" selected>${escapeHTML(subtitleLanguageLabel(cur)||cur)}</option>`
      : '';
    return head+rest+legacy;
  };
  const mkAudioLangOpts=(cur,isPreset,autoLabel)=>{
    const head=`<option value=""${!cur?' selected':''}>${escapeHTML(autoLabel)}</option>`;
    const rest=AUDIO_LANGUAGES.filter(l=>l.code).map(l=>
      `<option value="${escapeHTML(l.code)}"${l.code===cur?' selected':''}>${escapeHTML(l.label)}</option>`
    ).join('');
    return head+rest+`<option value="__custom__"${cur&&!isPreset?' selected':''}>其他自己標注…</option>`;
  };
  const autoSubHint=parsed.subtitleLanguage?`自動（依軌名：${subtitleLanguageLabel(parsed.subtitleLanguage)}）`:'自動／未指定';
  const autoAudHint=parsed.audioLanguage?`自動（依軌名：${audioLanguageLabel(parsed.audioLanguage)}）`:'自動（同字幕語言）';
  const autoGrpHint=parsed.group?`自動依軌名歸組（${parsed.group}）`:'自動依軌名歸組（目前未歸組）';
  const grpOpts=[
    `<option value="__auto__"${curGroupVal==='__auto__'?' selected':''}>${escapeHTML(autoGrpHint)}</option>`,
    ...existingNames.map(name=>`<option value="${escapeHTML('grp:'+name)}"${curGroupVal==='grp:'+name?' selected':''}>歸入分組：${escapeHTML(name)}</option>`),
    `<option value="__custom__"${curGroupVal==='__custom__'?' selected':''}>新建／自訂分組名稱…</option>`,
    `<option value="__none__"${curGroupVal==='__none__'?' selected':''}>獨立軌（不歸入任何分組）</option>`,
  ].join('');
  const session=openModal(`字幕軌分組與語言 — ${escapeHTML(meta.name)}`,
    `<div class="dlg-stack">
      <div class="dlg-field">
        <label for="subTrackGrpSel">所屬字幕分組</label>
        <select id="subTrackGrpSel">${grpOpts}</select>
      </div>
      <div class="dlg-field" id="subTrackGrpCustomWrap" style="${curGroupVal==='__custom__'?'':'display:none'}">
        <label for="subTrackGrpCustom">自訂分組名稱</label>
        <input id="subTrackGrpCustom" type="text" value="${escapeHTML(curGroupVal==='__custom__'?meta.group:'')}" placeholder="例：CH_國語、CH_英語、EN_英語">
      </div>
      <div class="dlg-field">
        <label for="subTrackLangSel">字幕文字語言</label>
        <select id="subTrackLangSel">${mkSubLangOpts(curLang,autoSubHint)}</select>
      </div>
      <div class="dlg-field">
        <label for="subTrackAudLangSel">對應發音語言（監聽跟隨／多語交付配對音軌用）</label>
        <select id="subTrackAudLangSel">${mkAudioLangOpts(curAudioLang,isPresetAudioLang,autoAudHint)}</select>
      </div>
      <div class="dlg-field" id="subTrackAudLangCustomWrap" style="${curAudioLang&&!isPresetAudioLang?'':'display:none'}">
        <label for="subTrackAudLangCustom">其他發音語言（自行標注）</label>
        <input id="subTrackAudLangCustom" type="text" value="${escapeHTML(curAudioLang&&!isPresetAudioLang?(audioLanguageLabel(curAudioLang)||curAudioLang):'')}" placeholder="例：日語、韓語、臺語、法語">
      </div>
      <p class="dlg-hint">命名如 <code>CH_國語_對白01</code>、<code>CH_英語_字卡01</code>、<code>EN_英語_歌詞01</code> 會自動歸組並辨識發音語言；亦可於此手動指定。</p>
    </div>`,
    [
      {label:'儲存',primary:true,enterDefault:true,act:()=>{
        const grpSel=document.getElementById('subTrackGrpSel');
        const grpCustom=document.getElementById('subTrackGrpCustom');
        const sel=document.getElementById('subTrackLangSel');
        const audSel=document.getElementById('subTrackAudLangSel');
        const audCustom=document.getElementById('subTrackAudLangCustom');
        const nextLang=normalizeAudioLanguage(sel?.value||'');
        const nextAudLang=audSel?.value==='__custom__'
          ? normalizeAudioLanguage(audCustom?.value||'')
          : normalizeAudioLanguage(audSel?.value||'');
        if(nextLang) meta.language=nextLang; else delete meta.language;
        if(nextAudLang) meta.audioLanguage=nextAudLang; else delete meta.audioLanguage;
        const gv=grpSel?.value||'__auto__';
        if(gv==='__auto__') delete meta.group;
        else if(gv==='__none__') meta.group='';
        else if(gv==='__custom__'){
          const customName=(grpCustom?.value||'').trim().slice(0,64);
          if(customName) meta.group=customName; else delete meta.group;
        }else if(gv.startsWith('grp:')){
          meta.group=gv.slice(4);
        }
        const resolved=resolveSubtitleTrackMeta(meta);
        recordHistory(`設定字幕軌分組／語言：${meta.name} → ${resolved.groupName||'未分組'}`);
        session.close({committed:true});
        drawTimeline();
        emit('render:listTrackSel');
        emit('render:selection');
        emit('subtitle:trackChanged',{trackIndex:State.listTrack});
      }},
      {label:'取消',act:()=>session.close()},
    ],{width:'460px'});
  setTimeout(()=>{
    const bindToggle=(selId,wrapId)=>{
      const sel=document.getElementById(selId), wrap=document.getElementById(wrapId);
      sel?.addEventListener('change',()=>{ if(wrap) wrap.style.display=sel.value==='__custom__'?'':'none'; });
    };
    bindToggle('subTrackGrpSel','subTrackGrpCustomWrap');
    bindToggle('subTrackAudLangSel','subTrackAudLangCustomWrap');
  },0);
}

/* 影片序列：獨立視訊軌列容器（在專案音訊軌上方），與字幕軌列同一套「列＋列頭」機制。
   容器 pointer-events:none、片段本身 auto——空白處仍可拖曳捲動/框選。 */
const tlVtracks = typeof document !== 'undefined' ? document.getElementById('tlVtracks') : null;
const tlAtracks = typeof document !== 'undefined' ? document.getElementById('tlAtracks') : null;
function trackH(tk){ return L.trackH(State.tracks, tk); }
function subtitleTrackLayout(){
  return buildTimelineSubtitleLayout(State.tracks.slice(0, State.trackCount), {
    collapsed: State.subtitleGroupCollapsed || {},
    trackHeight: tk => trackH(tk),
    langTab: State.timelineLangTab || '',
  });
}
function _tracksHeight(){
  return subtitleTrackLayout().reduce((sum, row) => sum + row.h, 0);
}
function yToTrack(y){
  const rows = subtitleTrackLayout();
  let acc = 0;
  let lastTrack = 0;
  for(const row of rows){
    if(row.kind === 'track') lastTrack = row.trackIndex;
    acc += row.h;
    if(y < acc){
      if(row.kind === 'track') return row.trackIndex;
      if(row.kind === 'sub-group' && row.group?.trackIndices?.length) return row.group.trackIndices[0];
    }
  }
  return rows.length ? lastTrack : Math.max(0, State.trackCount - 1);
}
function tracksInYRange(yMin, yMax){
  const hits = new Set();
  let top = 0;
  for(const row of subtitleTrackLayout()){
    const bottom = top + row.h;
    if(row.kind === 'track' && bottom > yMin && top <= yMax){
      hits.add(row.trackIndex);
    }
    top = bottom;
  }
  return hits;
}
/* 視訊軌：數量、每軌高度、總高（無影片序列時為 0＝不佔空間，維持純字幕版面）。
   顯示由上而下：disp0＝最高軌（vtrack 最大）；vtrackTop 回傳某軌在容器內的 y。 */
function vtrackCount(){ return L.vtrackCount(State.videoTracks); }
function vtrackH(v){ return L.vtrackH(State.videoTracks, v); }
function currentTrackFilter(){
  return State.timelineTrackFilter === 'audio' || State.timelineTrackFilter === 'sub'
    ? State.timelineTrackFilter
    : 'all';
}
function syncTimelineTrackFilterButtons(){
  const filter = currentTrackFilter();
  const btnAudio = document.getElementById('btnFilterAudioTracks');
  const btnSub = document.getElementById('btnFilterSubTracks');
  const btnV = document.getElementById('btnToggleVtracks');
  if (btnAudio) {
    const on = filter === 'audio';
    btnAudio.classList.toggle('active', on);
    btnAudio.setAttribute('aria-pressed', String(on));
  }
  if (btnSub) {
    const on = filter === 'sub';
    btnSub.classList.toggle('active', on);
    btnSub.setAttribute('aria-pressed', String(on));
  }
  if (btnV) {
    btnV.style.opacity = (State.vtracksCollapsed || filter !== 'all') ? '0.4' : '1';
  }
}
function vtracksHeight(){
  if (currentTrackFilter() !== 'all') return 0;
  return L.vtracksHeight(State.videoTracks, Seq.active(), State.vtracksCollapsed);
}
function vtrackTop(v){ return L.vtrackTop(State.videoTracks, v); }
/* 補足 videoTracks 以涵蓋現有片段的最高軌（只增不減；每次全繪前呼叫，確保軌列與片段一致） */
function syncVideoTracks(){ let m=0; for(const c of State.clips) m=Math.max(m,(c.vtrack||0)+1); ensureVideoTrackCount(m); }
/* 音訊時間軸：
   - 當專案已配置多個結構化音訊群組（例：5.1FM-國語 A1–A6 與 2.0FM-國語 A7–A8），
     或素材本身已分組為多組（例：Ch 1–6 = 5.1FM-國語、Ch 7–8 = 2.0FM-國語）時，
     時間軸依音訊群組各自顯示獨立音軌列，並可各自展開檢視該組的喇叭聲道波形與 M/S。
   - 單一群組或未分組的單一素材維持一素材一列，保留既有工作流程與獨立捲動空間。 */
function audioRowsHeight(){ return L.audioRowsHeight(audioRowLayout()); }
function buildUnfilteredTimelineAudioTopItems(){
  const entries=audioTimelineEntries();
  const lanes=audioSourceLanes(entries);
  const project=State.audioProject;
  const buses=Array.isArray(project?.buses)?project.buses:[];
  const primaryGroups=primaryProjectAudioGroups();
  const useProjectGroupTracks=
    entries.length>0 &&
    primaryGroups.length>=2 &&
    hasStructuredAudioGroups(primaryGroups);
  const monitor=useProjectGroupTracks ? normalizeMonitorState(project?.monitor, primaryGroups) : null;
  const monGroupSet=useProjectGroupTracks ? new Set(monitor.mode==='group'?monitor.groupIds:[]) : null;
  const allLaneNames=lanes.map(l=>l.label);
  const topItems=[];

  if(useProjectGroupTracks){
    const matchedChannelsByEntry=new Map();
    const recordMatchedChannels=(rawEntry, channels)=>{
      let set=matchedChannelsByEntry.get(rawEntry);
      if(!set){ set=new Set(); matchedChannelsByEntry.set(rawEntry, set); }
      for(const ch of channels||[]) set.add(`${ch.sourceStream}:${ch.sourceChannel}`);
    };
    const collectedGroups=primaryGroups.map((group, idx)=>{
      const groupBusIds=(Array.isArray(group.busIds)?group.busIds:[]).map(String);
      const busIdSet=new Set(groupBusIds);
      const groupEntries=[];
      const rawPairs=[];
      for(const entry of entries){
        const matched=entryChannelsForBusSet(entry, busIdSet);
        if(!matched.length) continue;
        rawPairs.push({ rawEntry: entry, matched });
        groupEntries.push({
          ...entry,
          groupChannels:matched,
        });
      }
      return {
        group,
        idx,
        groupBusIds,
        groupEntries,
        rawPairs,
        overlaps:hasOverlappingDistinctSources(groupEntries),
      };
    });

    // Pass 1：先處理無重疊衝突且有實際音檔接入的專案群組（未配素材的空專案軌留由「專案音軌」管理，不佔用時間軸）
    for(const item of collectedGroups){
      if(item.overlaps || !item.groupEntries.length) continue;
      for(const { rawEntry, matched } of item.rawPairs) recordMatchedChannels(rawEntry, matched);
      topItems.push({
        itemKind:'project-group',
        language:item.group.language||'',
        role:item.group.role||'mono',
        layout:item.group.layout||'mono',
        busIds:item.groupBusIds,
        channelCount:item.groupBusIds.length,
        group:item.group,
        groupEntries:item.groupEntries,
        primaryIndex:item.idx,
        allLaneNames,
        laneCount:lanes.length,
      });
    }

    // Pass 2：若多個獨立音檔於同一時段共用同一專案群組（例：MOV 2.0FM + 英語 WAV + 國語 WAV 共用 A1–A2），
    // 不得將它們壓成單一群組列導致其中任何一支檔案或編組消失；改由下方按聲道覆蓋狀況保留為各自獨立列。
    topItems.push(...collectSourceLaneTopItems(lanes, allLaneNames, {
      startDisplayIndex: 0,
      matchedChannelsByEntry,
    }));
  }else{
    topItems.push(...collectSourceLaneTopItems(lanes, allLaneNames, { startDisplayIndex: 0 }));
  }

  return { entries, lanes, project, buses, primaryGroups, useProjectGroupTracks, monitor, monGroupSet, allLaneNames, topItems };
}

function collectTimelineWorkspaceLanguages(precomputedTopItems = null){
  const topItems = Array.isArray(precomputedTopItems)
    ? precomputedTopItems
    : buildUnfilteredTimelineAudioTopItems().topItems;
  const byCode = new Map();
  const ensureEntry = (code, isMe = false) => {
    const norm = isMe ? 'zxx' : normalizeAudioLanguage(code || '');
    if(!norm) return null;
    let entry = byCode.get(norm);
    if(!entry){
      const meta = audioLanguageGroupMeta(norm, norm === 'zxx' ? '2.0ME' : '');
      const info = audioLanguageInfo(norm);
      entry = {
        code: norm,
        label: norm === 'zxx' ? 'M&E' : (info?.label || meta.label || norm),
        color: norm === 'zxx' ? (meta.color || '#22c55e') : (info?.color || meta.color || '#38bdf8'),
        orderRank: meta.orderRank,
        isMe: norm === 'zxx',
        audioCount: 0,
        subCount: 0,
      };
      byCode.set(norm, entry);
    }
    return entry;
  };

  let hasMeAudio = false;
  for(const item of topItems){
    const meta = audioLanguageGroupMeta(item?.language, item?.role);
    if(meta.isMe){
      hasMeAudio = true;
      const meEntry = ensureEntry('zxx', true);
      if(meEntry) meEntry.audioCount += 1;
      continue;
    }
    const entry = ensureEntry(meta.language, false);
    if(entry) entry.audioCount += 1;
  }

  const activeTracks = State.tracks.slice(0, State.trackCount);
  for(const track of activeTracks){
    const subMeta = resolveSubtitleTrackMeta(track);
    const subLang = normalizeAudioLanguage(subMeta.effectiveAudioLanguage || '');
    const entry = ensureEntry(subLang, subLang === 'zxx');
    if(entry) entry.subCount += 1;
  }

  const languages = [...byCode.values()].sort((a, b) => a.orderRank - b.orderRank);
  return { languages, hasMeAudio };
}

function filterAudioTopItemsForLanguageTab(topItems, langTab){
  const tab = normalizeAudioLanguage(langTab || '');
  if(!tab) return topItems;
  const anyTypedAudio = topItems.some(it => {
    const m = audioLanguageGroupMeta(it?.language, it?.role);
    return Boolean(m.language);
  });
  return topItems.filter(it => {
    const m = audioLanguageGroupMeta(it?.language, it?.role);
    if(tab === 'zxx') return Boolean(m.isMe || m.language === 'zxx');
    if(!anyTypedAudio && !m.language) return true;
    return m.language === tab && !m.isMe;
  });
}

function resolveMonitorGroupIdsForLanguageTab(langCode, topItems, primaryGroups){
  const norm = normalizeAudioLanguage(langCode || '');
  if(!norm || !primaryGroups.length) return [];
  const directMatches = primaryGroups.filter(g => {
    const meta = audioLanguageGroupMeta(g?.language, g?.role);
    return norm === 'zxx' ? Boolean(meta.isMe || meta.language === 'zxx') : (meta.language === norm && !meta.isMe);
  });
  if(directMatches.length){
    const preferred = norm === 'zxx'
      ? (directMatches.find(g => g.layout === 'stereo') || directMatches[0])
      : (directMatches.find(g => !String(g.role || '').endsWith('ME') && g.role !== 'HI' && g.role !== 'VI-N') || directMatches[0]);
    return preferred?.id ? [String(preferred.id)] : [];
  }
  // 若獨立音檔配線至未標語言的專案群組（如 A1–A2），自動對應至其所屬專案群組監聽
  const routedBusIds = new Set();
  for(const item of topItems){
    const meta = audioLanguageGroupMeta(item?.language, item?.role);
    const matchesItem = norm === 'zxx' ? Boolean(meta.isMe || meta.language === 'zxx') : (meta.language === norm && !meta.isMe);
    if(!matchesItem) continue;
    if(Array.isArray(item.busIds)){
      for(const bid of item.busIds) routedBusIds.add(String(bid));
    }else if(item.sourceMap && Array.isArray(item.sourceMap.channels)){
      const allowedChKeys = item.itemKind === 'source-group' && Array.isArray(item.sg?.channels)
        ? new Set(item.sg.channels.map(ch => `${Math.max(0, Math.floor(Number(ch.sourceStream) || 0))}:${Math.max(0, Math.floor(Number(ch.sourceChannel) || 0))}`))
        : null;
      for(const r of item.sourceMap.channels){
        if(!r || r.enabled === false || !Array.isArray(r.busIds)) continue;
        if(allowedChKeys && !allowedChKeys.has(`${Math.max(0, Math.floor(Number(r.sourceStream) || 0))}:${Math.max(0, Math.floor(Number(r.sourceChannel) || 0))}`)) continue;
        for(const bid of r.busIds) routedBusIds.add(String(bid));
      }
    }
  }
  if(!routedBusIds.size) return [];
  const ownerGroups = primaryGroups.filter(g => Array.isArray(g.busIds) && g.busIds.some(bid => routedBusIds.has(String(bid))));
  if(!ownerGroups.length) return [];
  const preferredOwner = norm === 'zxx'
    ? ownerGroups[0]
    : (ownerGroups.find(g => !String(g.role || '').endsWith('ME') && g.role !== 'HI' && g.role !== 'VI-N') || ownerGroups[0]);
  return preferredOwner?.id ? [String(preferredOwner.id)] : [];
}

function afterSequenceWorkspaceChanged(landedTime = null){
  const t = Number.isFinite(Number(landedTime))
    ? Math.max(0, Number(landedTime))
    : (Number.isFinite(Number(Media.displayTime?.())) ? Math.max(0, Number(Media.displayTime())) : 0);
  _langTabMonitorSnapshot = State._langTabMonitorSnapshot ? structuredClone(State._langTabMonitorSnapshot) : null;
  syncSubListToTime(t, { selectActive: true });
  drawTimeline();
  refreshTrackGutterActive();
  updatePlayhead();
  emit('playhead:ensure');
  emit('render:videoSub');
  refreshMpvSubs();
}

function bindTimelineSequenceTabsEvents(tablist, addBtn){
  if(!tablist || _seqTabsEventsBound) return;
  _seqTabsEventsBound = true;
  addBtn?.addEventListener('click', e => {
    e.preventDefault();
    createTimelineSequence({
      mode: 'blank',
      switchToNew: true,
      announce: true,
      onAfterSwitch: afterSequenceWorkspaceChanged,
    });
  });
  tablist.addEventListener('click', e => {
    const closeBtn = e.target.closest?.('.tl-seq-close');
    if(closeBtn && tablist.contains(closeBtn)){
      e.preventDefault();
      e.stopPropagation();
      const sid = closeBtn.dataset.seqCloseId || '';
      if(sid) void confirmDeleteTimelineSequence(sid, { onDeleted: afterSequenceWorkspaceChanged });
      return;
    }
    const btn = e.target.closest?.('button[role="tab"]');
    if(!btn || !tablist.contains(btn)) return;
    e.preventDefault();
    switchTimelineSequence(btn.dataset.seqId || '', { onAfterSwitch: afterSequenceWorkspaceChanged });
  });
  tablist.addEventListener('dblclick', e => {
    const btn = e.target.closest?.('button[role="tab"]');
    if(!btn || !tablist.contains(btn)) return;
    e.preventDefault();
    e.stopPropagation();
    openRenameSequenceModal(btn.dataset.seqId || '', { onRenamed: () => drawTimeline() });
  });
  tablist.addEventListener('contextmenu', e => {
    const btn = e.target.closest?.('button[role="tab"]');
    if(!btn || !tablist.contains(btn)) return;
    showSequenceTabContextMenu(e, btn.dataset.seqId || '', { onChanged: afterSequenceWorkspaceChanged });
  });
  tablist.addEventListener('keydown', e => {
    if(!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = [...tablist.querySelectorAll('button[role="tab"]')];
    if(tabs.length < 2) return;
    const curIdx = Math.max(0, tabs.findIndex(b => b === document.activeElement || b.getAttribute('aria-selected') === 'true'));
    let nextIdx = curIdx;
    if(e.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabs.length;
    else if(e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabs.length) % tabs.length;
    else if(e.key === 'Home') nextIdx = 0;
    else if(e.key === 'End') nextIdx = tabs.length - 1;
    e.preventDefault();
    const targetBtn = tabs[nextIdx];
    if(!targetBtn) return;
    const sid = targetBtn.dataset.seqId || '';
    switchTimelineSequence(sid, { onAfterSwitch: afterSequenceWorkspaceChanged });
    const refreshed = [...tablist.querySelectorAll('button[role="tab"]')].find(b => (b.dataset.seqId || '') === sid) || targetBtn;
    refreshed?.focus?.();
  });
}

function syncSlidingTabIndicator(tablist, activeBtn, { color = '' } = {}){
  if(!tablist || typeof document === 'undefined') return;
  let slider = tablist.querySelector(':scope > .tl-tab-slider');
  if(!activeBtn || !tablist.contains(activeBtn)){
    tablist.classList.remove('has-slider');
    if(slider) slider.hidden = true;
    return;
  }
  let left = 0;
  let cur = activeBtn;
  while(cur && cur !== tablist){
    left += cur.offsetLeft || 0;
    cur = cur.offsetParent;
  }
  const width = activeBtn.offsetWidth || 0;
  if(width <= 0){
    tablist.classList.remove('has-slider');
    if(slider) slider.hidden = true;
    return;
  }
  if(!slider){
    slider = document.createElement('span');
    slider.className = 'tl-tab-slider';
    slider.setAttribute('aria-hidden', 'true');
    slider.dataset.ready = '0';
    tablist.appendChild(slider);
  }
  const inset = Math.min(4, Math.floor(width / 6));
  const barW = Math.max(8, width - inset * 2);
  slider.hidden = false;
  slider.style.width = `${barW}px`;
  slider.style.transform = `translate3d(${Math.round(left + inset)}px,0,0)`;
  if(color) slider.style.setProperty('--slider-color', color);
  else slider.style.removeProperty('--slider-color');
  tablist.classList.add('has-slider');
  if(slider.dataset.ready !== '1'){
    requestAnimationFrame(() => { if(slider?.isConnected) slider.dataset.ready = '1'; });
  }
}

function syncTimelineSequenceTabsBar(){
  if(typeof document === 'undefined') return;
  const tablist = document.getElementById('tlSeqTabs');
  const addBtn = document.getElementById('btnAddTimelineSeq');
  if(!tablist) return;
  bindTimelineSequenceTabsEvents(tablist, addBtn);

  const seqs = ensureTimelineSequencesInitialized();
  const removable = seqs.length > 1;
  const sig = seqs.map(s => `${s.id}:${s.name}`).join('|') + `|rem:${removable ? 1 : 0}`;
  if(sig !== _lastSeqTabsSignature){
    _lastSeqTabsSignature = sig;
    let html = '';
    for(const seq of seqs){
      const tip = `切換至序列「${seq.name}」（雙擊重新命名、右鍵可複製或抽出單一語言為新序列；切換自動對齊目前時間碼）`;
      html += `<div class="tl-seq-pill" role="presentation">`
        + `<button type="button" role="tab" class="tl-seq-tab" data-seq-id="${escapeHTML(seq.id)}" aria-selected="false" tabindex="-1" title="${escapeHTML(tip)}">${escapeHTML(seq.name)}</button>`
        + (removable
          ? `<button type="button" class="tl-seq-close" data-seq-close-id="${escapeHTML(seq.id)}" tabindex="-1" aria-label="刪除序列 ${escapeHTML(seq.name)}" title="刪除序列「${escapeHTML(seq.name)}」">×</button>`
          : '')
        + `</div>`;
    }
    tablist.innerHTML = html;
  }

  let selectedBtn = null;
  for(const btn of tablist.querySelectorAll('button[role="tab"]')){
    const isSelSeq = (btn.dataset.seqId || '') === State.activeSequenceId;
    btn.setAttribute('aria-selected', isSelSeq ? 'true' : 'false');
    btn.tabIndex = isSelSeq ? 0 : -1;
    btn.toggleAttribute('focusgroupstart', isSelSeq);
    if(isSelSeq) selectedBtn = btn;
  }
  try{
    selectedBtn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }catch{
    selectedBtn?.scrollIntoView?.();
  }
  syncSlidingTabIndicator(tablist, selectedBtn);
}

function bindTimelineLanguageTabsEvents(tablist){
  if(!tablist || _langTabsKeyboardBound) return;
  _langTabsKeyboardBound = true;
  tablist.addEventListener('click', e => {
    const btn = e.target.closest?.('button[role="tab"]');
    if(!btn || !tablist.contains(btn)) return;
    e.preventDefault();
    selectTimelineLanguageTab(btn.dataset.langTab || '');
  });
  tablist.addEventListener('contextmenu', e => {
    const btn = e.target.closest?.('button[role="tab"]');
    if(!btn || !tablist.contains(btn)) return;
    const code = btn.dataset.langTab || '';
    e.preventDefault();
    e.stopPropagation();
    const label = code ? (audioLanguageLabel(code) || code) : '全部軌道';
    showCtx(e.clientX, e.clientY, [
      {
        label: menuLabel('eye', code ? `切換至「${label}」語言檢視` : '顯示全部語言軌道'),
        act: () => selectTimelineLanguageTab(code),
      },
      {
        label: menuLabel('copy', code ? `複製「${label}」為獨立新序列` : '複製目前全部軌道為新序列'),
        act: () => openCreateSequenceModal({
          defaultSourceId: State.activeSequenceId,
          defaultMode: code ? `lang:${code}` : 'full',
          onCreated: afterSequenceWorkspaceChanged,
        }),
      },
    ]);
  });
  tablist.addEventListener('keydown', e => {
    if(!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = [...tablist.querySelectorAll('button[role="tab"]')];
    if(tabs.length < 2) return;
    const curIdx = Math.max(0, tabs.findIndex(b => b === document.activeElement || b.getAttribute('aria-selected') === 'true'));
    let nextIdx = curIdx;
    if(e.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabs.length;
    else if(e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabs.length) % tabs.length;
    else if(e.key === 'Home') nextIdx = 0;
    else if(e.key === 'End') nextIdx = tabs.length - 1;
    e.preventDefault();
    const targetBtn = tabs[nextIdx];
    if(!targetBtn) return;
    const targetLang = targetBtn.dataset.langTab || '';
    selectTimelineLanguageTab(targetLang);
    const refreshedBtn = [...tablist.querySelectorAll('button[role="tab"]')].find(b => (b.dataset.langTab || '') === targetLang) || targetBtn;
    refreshedBtn?.focus?.();
  });
}

function syncTimelineLanguageTabsBar(precomputedTopItems = null){
  if(typeof document === 'undefined') return;
  const bar = document.getElementById('tlLangTabsBar');
  const tablist = document.getElementById('tlLangTabs');
  const hint = document.getElementById('tlLangTabsHint');
  if(!bar || !tablist) return;
  bindTimelineLanguageTabsEvents(tablist);

  const { languages, hasMeAudio } = collectTimelineWorkspaceLanguages(precomputedTopItems);
  const seqs = ensureTimelineSequencesInitialized();
  const activeSeqName = seqs.find(s => s.id === State.activeSequenceId)?.name || '主序列';
  const showSingleSequenceLang = seqs.length > 1 && languages.length === 1;
  if(languages.length === 0 || (languages.length < 2 && !showSingleSequenceLang)){
    if(State.timelineLangTab){
      State.timelineLangTab = '';
      _langTabMonitorSnapshot = null;
      State._langTabMonitorSnapshot = null;
    }
    bar.hidden = true;
    tablist.classList.remove('has-slider');
    tablist.innerHTML = '';
    _lastLangTabsSignature = '';
    if(hint){
      hint.textContent = seqs.length > 1
        ? `${activeSeqName}（共 ${seqs.length} 個序列 · 右鍵序列可複製或抽出語言）`
        : '';
    }
    return;
  }

  if(showSingleSequenceLang){
    if(State.timelineLangTab){
      State.timelineLangTab = '';
      _langTabMonitorSnapshot = null;
      State._langTabMonitorSnapshot = null;
    }
    bar.hidden = false;
    const onlyLang = languages[0];
    const counts = [];
    if(onlyLang.audioCount > 0) counts.push(`${onlyLang.audioCount}音`);
    if(onlyLang.subCount > 0) counts.push(`${onlyLang.subCount}字`);
    const metaText = counts.join('·');
    const singleSig = `single:${State.activeSequenceId}|${onlyLang.code}:${onlyLang.label}:${onlyLang.color}:${onlyLang.audioCount}:${onlyLang.subCount}`;
    if(singleSig !== _lastLangTabsSignature){
      _lastLangTabsSignature = singleSig;
      tablist.innerHTML = `<button type="button" role="tab" class="tl-lang-tab" data-lang-tab="${escapeHTML(onlyLang.code)}" aria-selected="true" tabindex="0" style="--tab-lang-color:${escapeHTML(onlyLang.color)}" title="目前序列「${escapeHTML(activeSeqName)}」的語言分類：${escapeHTML(onlyLang.label)}（右鍵可複製為獨立新序列）">`
        + `<span class="tl-lang-tab-dot" aria-hidden="true"></span>`
        + `<span>${escapeHTML(onlyLang.label)}</span>`
        + (metaText ? `<span class="tl-lang-tab-meta">${escapeHTML(metaText)}</span>` : '')
        + `</button>`;
    }
    syncSlidingTabIndicator(tablist, tablist.querySelector('button[role="tab"]'), { color: onlyLang.color });
    if(hint){
      hint.textContent = `${activeSeqName} · ${onlyLang.label}（右鍵序列可複製或抽出語言）`;
    }
    return;
  }

  const activeTab = normalizeAudioLanguage(State.timelineLangTab || '');
  const activeValid = !activeTab || languages.some(l => l.code === activeTab);
  if(!activeValid){
    State.timelineLangTab = '';
    _langTabMonitorSnapshot = null;
    State._langTabMonitorSnapshot = null;
  }
  const currentTab = State.timelineLangTab || '';
  bar.hidden = false;

  const sig = `${State.activeSequenceId}|` + languages.map(l => `${l.code}:${l.label}:${l.color}:${l.audioCount}:${l.subCount}`).join('|') + `|me:${hasMeAudio ? 1 : 0}`;
  if(sig !== _lastLangTabsSignature){
    _lastLangTabsSignature = sig;
    let html = `<button type="button" role="tab" class="tl-lang-tab" data-lang-tab="" aria-selected="false" tabindex="-1" title="顯示所有語言音軌與字幕軌"><span>全部</span></button>`;
    for(const lang of languages){
      const counts = [];
      if(lang.audioCount > 0) counts.push(`${lang.audioCount}音`);
      if(lang.subCount > 0) counts.push(`${lang.subCount}字`);
      const metaText = counts.join('·');
      const tipParts = [`切換至「${lang.label}」語言序列`];
      if(lang.audioCount > 0) tipParts.push(`${lang.audioCount} 組音軌`);
      if(lang.subCount > 0) tipParts.push(`${lang.subCount} 條字幕軌`);
      tipParts.push('自動對齊目前播放時間碼、耳機監聽與字幕列表（右鍵可複製為獨立新序列）');
      html += `<button type="button" role="tab" class="tl-lang-tab" data-lang-tab="${escapeHTML(lang.code)}" aria-selected="false" tabindex="-1" style="--tab-lang-color:${escapeHTML(lang.color)}" title="${escapeHTML(tipParts.join('｜'))}">`
        + `<span class="tl-lang-tab-dot" aria-hidden="true"></span>`
        + `<span>${escapeHTML(lang.label)}</span>`
        + (metaText ? `<span class="tl-lang-tab-meta">${escapeHTML(metaText)}</span>` : '')
        + `</button>`;
    }
    tablist.innerHTML = html;
  }

  let selectedBtn = null;
  for(const btn of tablist.querySelectorAll('button[role="tab"]')){
    const isSelTab = (btn.dataset.langTab || '') === currentTab;
    btn.setAttribute('aria-selected', isSelTab ? 'true' : 'false');
    btn.tabIndex = isSelTab ? 0 : -1;
    btn.toggleAttribute('focusgroupstart', isSelTab);
    if(isSelTab) selectedBtn = btn;
  }
  try{
    selectedBtn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }catch{
    selectedBtn?.scrollIntoView?.();
  }
  const selLangColor = selectedBtn?.style?.getPropertyValue?.('--tab-lang-color') || '';
  syncSlidingTabIndicator(tablist, selectedBtn, { color: selLangColor });

  if(hint){
    if(!currentTab){
      hint.textContent = seqs.length > 1
        ? `${activeSeqName} · 全部語言（右鍵序列或語言可複製抽出為獨立序列）`
        : '點選語言可同步篩選軌道與監聽；右鍵序列可複製或依語言抽出獨立序列';
    }else{
      const activeLang = languages.find(l => l.code === currentTab);
      hint.textContent = `${activeSeqName} · ${activeLang?.label || currentTab}序列`;
    }
  }
}

export function selectTimelineLanguageTab(langCode, { announce = true } = {}){
  const raw = typeof langCode === 'string' ? langCode.trim() : '';
  const nextTab = (!raw || raw === '__all__' || raw === 'all') ? '' : normalizeAudioLanguage(raw);
  const { topItems, primaryGroups } = buildUnfilteredTimelineAudioTopItems();
  const { languages } = collectTimelineWorkspaceLanguages(topItems);
  if(languages.length < 2){
    State.timelineLangTab = '';
    return;
  }
  const validTab = (nextTab && languages.some(l => l.code === nextTab)) ? nextTab : '';
  const prevTab = normalizeAudioLanguage(State.timelineLangTab || '');
  // FPS-SYNC：保留切換當下唯一時間軸時間碼，零誤差帶到目標分頁
  const nowTime = Number.isFinite(Number(Media.displayTime?.())) ? Math.max(0, Number(Media.displayTime())) : 0;
  const tcLabel = secToEncore(nowTime, State.fps || 24, State.dropFrame);

  State.timelineLangTab = validTab;

  if(validTab){
    // 1. 自動展開該語言曾被摺疊的音軌與字幕分組，確保切換後立即可見
    if(State.audioLanguageCollapsed?.[`lang:${validTab}`]){
      delete State.audioLanguageCollapsed[`lang:${validTab}`];
    }
    const activeTracks = State.tracks.slice(0, State.trackCount);
    const { groups: subGroups } = buildSubtitleGroups(activeTracks);
    for(const grp of subGroups){
      if(normalizeAudioLanguage(grp.effectiveAudioLanguage || '') === validTab && State.subtitleGroupCollapsed?.[grp.id]){
        delete State.subtitleGroupCollapsed[grp.id];
      }
    }

    // 2. 耳機監聽自動跟隨目標語言（保留進入分頁前的監聽快照，切回「全部」時可還原）
    const allStreams = State.audioProject?.exportLayout?.streams || [];
    if(!prevTab && State.audioProject){
      const curMon = normalizeMonitorState(State.audioProject.monitor, allStreams);
      _langTabMonitorSnapshot = { mode: curMon.mode, groupIds: [...(curMon.groupIds || [])] };
      State._langTabMonitorSnapshot = structuredClone(_langTabMonitorSnapshot);
    }
    const targetGroupIds = resolveMonitorGroupIdsForLanguageTab(validTab, topItems, primaryGroups);
    if(State.audioProject && allStreams.length){
      const curMon = normalizeMonitorState(State.audioProject.monitor, allStreams);
      if(targetGroupIds.length){
        State.audioProject.monitor = normalizeMonitorState({ ...curMon, mode: 'group', groupIds: targetGroupIds }, allStreams);
        const targetBusSet = new Set();
        for(const gid of targetGroupIds){
          const g = primaryGroups.find(item => String(item.id) === String(gid));
          for(const bid of (g?.busIds || [])) targetBusSet.add(String(bid));
        }
        const fedEntries = audioTimelineEntries().filter(entry => entryChannelsForBusSet(entry, targetBusSet).length > 0);
        const langEntries = fedEntries.filter(entry => {
          const srcId = clipAudioSourceId(entry?.source);
          const sm = srcId ? State.audioProject?.sourceMaps?.[srcId] : null;
          const inferred = inferFlatSourceLaneLanguage({ source: entry?.source, label: entry?.source?.name || '' }, sm);
          return !inferred || normalizeAudioLanguage(inferred) === validTab;
        });
        const entriesToCheck = langEntries.length ? langEntries : fedEntries;
        if(entriesToCheck.length && isGroupAllSourcesMuted(entriesToCheck)){
          unmuteGroupFeedingSources(entriesToCheck);
        }
      }else{
        State.audioProject.monitor = normalizeMonitorState({ ...curMon, mode: 'all', groupIds: [] }, allStreams);
      }
      // Unmute flat unrouted/direct language sources if every source of that language was muted
      const flatLangItems = topItems.filter(it => it.itemKind !== 'project-group' && audioLanguageGroupMeta(it.language, it.role).language === validTab);
      for(const it of flatLangItems){
        const entries = it.lane?.entries || [];
        if(entries.length && isGroupAllSourcesMuted(entries)){
          unmuteGroupFeedingSources(entries);
        }
      }
      emit('audio:busChanged', { busId: null, field: 'monitor', value: State.audioProject.monitor });
    }

    // 3. 切換右上角字幕列表至該語言對應字幕軌（優先目前時間點有對白／字卡的軌道），並跳轉捲動至 nowTime
    const matchingSubIndices = activeTracks
      .map((_, idx) => idx)
      .filter(idx => isSubtitleTrackInLanguageTab(activeTracks, idx, validTab));
    const exactFpsNow = getExactFps(State.fps || 24);
    const activeAtNow = new Set(subtitlePreviewIndex.visibleAtFrame(State.cues, exactFpsNow, Math.round(nowTime * exactFpsNow)));
    if(matchingSubIndices.length){
      let targetTk = matchingSubIndices.includes(State.listTrack) ? State.listTrack : -1;
      const trackWithCueAtNow = matchingSubIndices.find(tk =>
        State.cues.some(c => activeAtNow.has(c) && (c.track || 0) === tk),
      );
      if(targetTk < 0){
        if(trackWithCueAtNow != null) targetTk = trackWithCueAtNow;
        else {
          const nonEmptyTk = matchingSubIndices.find(tk => State.cues.some(c => (c.track || 0) === tk));
          targetTk = nonEmptyTk != null ? nonEmptyTk : matchingSubIndices[0];
        }
      }
      const trackChanged = State.listTrack !== targetTk;
      focusTrackKind('sub', targetTk);
      emit('render:listTrackSel');
      const sel = $('listTrackSel');
      if(sel) sel.value = String(targetTk);
      syncSubListToTime(nowTime, { selectActive: true });
      emit('render:trackStyle');
      if(trackChanged) emit('subtitle:trackChanged', { trackIndex: targetTk });
    }else{
      deselect('sub');
      State.activeId = null;
      emit('render:listTrackSel');
      syncSubListToTime(nowTime, { selectActive: false });
      refreshSelectionUI();
      emit('render:trackStyle');
    }
  }else{
    // 切回「全部」分頁：還原進分頁前的監聽模式，並保持目前播放時間碼與字幕列表定位
    const savedMon = _langTabMonitorSnapshot || State._langTabMonitorSnapshot || (prevTab ? { mode: 'all', groupIds: [] } : null);
    if(savedMon && State.audioProject){
      const allStreams = State.audioProject.exportLayout?.streams || [];
      const curMon = normalizeMonitorState(State.audioProject.monitor, allStreams);
      State.audioProject.monitor = normalizeMonitorState({
        ...curMon,
        mode: savedMon.mode,
        groupIds: savedMon.groupIds,
      }, allStreams);
      _langTabMonitorSnapshot = null;
      State._langTabMonitorSnapshot = null;
      emit('audio:busChanged', { busId: null, field: 'monitor', value: State.audioProject.monitor });
    }
    emit('render:listTrackSel');
    syncSubListToTime(nowTime, { selectActive: true });
  }

  drawTimeline();
  refreshTrackGutterActive();
  updatePlayhead();
  emit('playhead:ensure');
  emit('render:videoSub');
  refreshMpvSubs();

  const langLabel = validTab ? (languages.find(l => l.code === validTab)?.label || audioLanguageLabel(validTab) || validTab) : '全部';
  if(announce){
    showToast(validTab
      ? `已切換至「${langLabel}」序列並對齊播放時間 ${tcLabel}`
      : `已顯示全部語言軌道（播放時間 ${tcLabel}）`);
  }
  return { tab: validTab, time: nowTime, timecode: tcLabel };
}

function topAudioItemLaneId(item){
  if(!item) return '';
  if(item.itemKind==='project-group') return `group:${item.group.id}`;
  if(item.itemKind==='source-group') return `${item.lane.laneId}:sg:${item.sg.id}`;
  return String(item.lane?.laneId || item.lane?.sourceId || '');
}

function topAudioItemSummary(item, buses){
  const laneId = topAudioItemLaneId(item);
  const channelCount = Array.isArray(item?.busIds) && item.busIds.length
    ? item.busIds.length
    : (Number(item?.channelCount) > 0 ? Number(item.channelCount) : 1);
  if(item.itemKind === 'project-group'){
    const label = formatAudioGroupName(item.group);
    const range = busRangeLabel(buses, item.busIds);
    const primarySource = item.groupEntries?.[0]?.source || null;
    const srcName = primarySource?.name || '';
    const shortSrc = (item.laneCount >= 2 && srcName)
      ? formatDistinctiveSourceName(srcName, item.allLaneNames || [], { maxLen: 22 })
      : '';
    const detail = [range, shortSrc].filter(Boolean).join(' · ');
    return { laneId, label, detail, channelCount };
  }
  if(item.itemKind === 'source-group'){
    const label = formatAudioGroupName(item.sg);
    const { chRange, busRange } = sourceGroupRangeInfo(item.sg, item.sourceMap, buses);
    const srcName = item.sourceName || item.lane?.label || '';
    const shortSrc = (item.allLaneNames?.length >= 2 && srcName)
      ? formatDistinctiveSourceName(srcName, item.allLaneNames, { maxLen: 22 })
      : '';
    const detail = [busRange ? `${chRange}→${busRange}` : chRange, shortSrc].filter(Boolean).join(' · ');
    return { laneId, label, detail, channelCount };
  }
  const srcLabel = item.lane?.label || item.sourceName || '音訊素材';
  const shortLabel = formatDistinctiveSourceName(srcLabel, item.allLaneNames || [], { maxLen: 28 });
  return { laneId, label: shortLabel || srcLabel, detail: '', channelCount };
}

function isTopAudioItemMonitored(item, { monitor, monGroupSet, monitoredBusSet, buses }){
  if(!monitor || monitor.mode === 'all') return true;
  if(item.itemKind === 'project-group'){
    return Boolean(monGroupSet?.has(String(item.group.id)) || item.group?.solo);
  }
  if(item.itemKind === 'source-group'){
    const { mappedBusIds } = sourceGroupRangeInfo(item.sg, item.sourceMap, buses);
    return mappedBusIds.length > 0 && mappedBusIds.some(bid => monitoredBusSet.has(String(bid)));
  }
  const routed = (item.sourceMap?.channels || [])
    .filter(r => r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.length);
  if(!routed.length) return true;
  return routed.some(r => r.busIds.some(bid => monitoredBusSet.has(String(bid))));
}

export function hideTimelineAudioLane(laneId, label = ''){
  const key = typeof laneId === 'string' ? laneId.trim() : '';
  if(!key) return false;
  if(!State.audioHiddenLanes || typeof State.audioHiddenLanes !== 'object') State.audioHiddenLanes = {};
  State.audioHiddenLanes[key] = true;
  if(State.activeTrackKind === 'audio' && String(State.activeAudioTrackId) === key){
    State.activeAudioTrackId = null;
  }
  drawTimeline();
  showToast(label
    ? `已在時間軸隱藏「${label}」（點分組標題列可恢復，不影響配線與匯出）`
    : '已在時間軸隱藏此音軌（點分組標題列可恢復，不影響配線與匯出）');
  return true;
}

export function toggleTimelineAudioLaneHidden(laneId, { bucketKey = '' } = {}){
  const key = typeof laneId === 'string' ? laneId.trim() : '';
  if(!key) return false;
  if(!State.audioHiddenLanes || typeof State.audioHiddenLanes !== 'object') State.audioHiddenLanes = {};
  const bKey = bucketKey || '';
  if(bKey && State.audioOnlyMonitoredByLang?.[bKey]){
    // 若使用者於右鍵清單中手動勾選單一音軌，轉換為顯式個別顯示／隱藏設定，確保點擊未監聽軌也能立即打開檢視
    const { buses, primaryGroups, monitor, monGroupSet, topItems: unfiltered } = buildUnfilteredTimelineAudioTopItems();
    const visibleTopItems = filterAudioTopItemsForLanguageTab(unfiltered, State.timelineLangTab);
    const buckets = groupAudioItemsByLanguage(visibleTopItems);
    const bucket = buckets.find(b => (b.key || 'lang:__none__') === bKey);
    const monitoredBusSet = new Set();
    if(monitor && monitor.mode === 'group'){
      for(const g of primaryGroups){
        if(monGroupSet?.has(String(g.id)) || g.solo){
          for(const bid of g.busIds || []) monitoredBusSet.add(String(bid));
        }
      }
    }
    if(bucket){
      for(const it of bucket.items){
        const id = topAudioItemLaneId(it);
        if(!id) continue;
        const mon = isTopAudioItemMonitored(it, { monitor, monGroupSet, monitoredBusSet, buses });
        const wasVis = mon && !State.audioHiddenLanes[id];
        if(wasVis) delete State.audioHiddenLanes[id];
        else State.audioHiddenLanes[id] = true;
      }
    }
    delete State.audioOnlyMonitoredByLang[bKey];
  }
  if(State.audioHiddenLanes[key]) delete State.audioHiddenLanes[key];
  else State.audioHiddenLanes[key] = true;
  drawTimeline();
  return !State.audioHiddenLanes[key];
}

export function toggleAudioLangOnlyMonitored(langKey, langLabel = ''){
  const key = (typeof langKey === 'string' && langKey.trim()) ? langKey.trim() : 'lang:__none__';
  if(!State.audioOnlyMonitoredByLang || typeof State.audioOnlyMonitoredByLang !== 'object'){
    State.audioOnlyMonitoredByLang = {};
  }
  const next = !State.audioOnlyMonitoredByLang[key];
  if(next){
    State.audioOnlyMonitoredByLang[key] = true;
    // 啟用「只看監聽」時清除該分組內先前的個別隱藏標記，讓檢視純粹跟隨目前監聽對象（●）
    const { topItems: unfiltered } = buildUnfilteredTimelineAudioTopItems();
    for(const bucket of groupAudioItemsByLanguage(unfiltered)){
      if((bucket.key || 'lang:__none__') !== key) continue;
      for(const it of bucket.items){
        const id = topAudioItemLaneId(it);
        if(id && State.audioHiddenLanes?.[id]) delete State.audioHiddenLanes[id];
      }
    }
    if(State.audioLanguageCollapsed?.[key]) delete State.audioLanguageCollapsed[key];
    showToast(langLabel ? `「${langLabel}」已切換為只顯示監聽中音軌` : '已切換為只顯示監聽中音軌');
  }else{
    delete State.audioOnlyMonitoredByLang[key];
    showToast(langLabel ? `已恢復顯示「${langLabel}」全部音軌` : '已恢復顯示全部音軌');
  }
  drawTimeline();
  return next;
}

export function restoreHiddenAudioLanes(langKey = null, langLabel = ''){
  const targetKey = typeof langKey === 'string' && langKey.trim() ? langKey.trim() : null;
  if(!targetKey){
    State.audioHiddenLanes = {};
    State.audioOnlyMonitoredByLang = {};
    drawTimeline();
    showToast('已恢復顯示全部已隱藏音軌');
    return true;
  }
  if(State.audioOnlyMonitoredByLang?.[targetKey]) delete State.audioOnlyMonitoredByLang[targetKey];
  const { topItems: unfiltered } = buildUnfilteredTimelineAudioTopItems();
  for(const bucket of groupAudioItemsByLanguage(unfiltered)){
    if((bucket.key || 'lang:__none__') !== targetKey) continue;
    for(const it of bucket.items){
      const id = topAudioItemLaneId(it);
      if(id && State.audioHiddenLanes?.[id]) delete State.audioHiddenLanes[id];
    }
  }
  if(State.audioLanguageCollapsed?.[targetKey]) delete State.audioLanguageCollapsed[targetKey];
  drawTimeline();
  showToast(langLabel ? `已恢復顯示「${langLabel}」全部音軌` : '已恢復顯示此分組全部音軌');
  return true;
}

export function hiddenAudioLaneSummary(langKey = null){
  const { buses, primaryGroups, monitor, monGroupSet, topItems: unfiltered } = buildUnfilteredTimelineAudioTopItems();
  const topItems = filterAudioTopItemsForLanguageTab(unfiltered, State.timelineLangTab);
  const buckets = groupAudioItemsByLanguage(topItems);
  const monitoredBusSet = new Set();
  if(monitor && monitor.mode === 'group'){
    for(const g of primaryGroups){
      if(monGroupSet?.has(String(g.id)) || g.solo){
        for(const bid of g.busIds || []) monitoredBusSet.add(String(bid));
      }
    }
  }
  let hiddenCount = 0;
  let anyOnlyMonitored = false;
  for(const bucket of buckets){
    const bKey = bucket.key || 'lang:__none__';
    if(langKey && bKey !== langKey) continue;
    const onlyMon = Boolean(State.audioOnlyMonitoredByLang?.[bKey]) && bucket.items.length >= 2;
    if(onlyMon) anyOnlyMonitored = true;
    for(const it of bucket.items){
      const id = topAudioItemLaneId(it);
      const mon = isTopAudioItemMonitored(it, { monitor, monGroupSet, monitoredBusSet, buses });
      const vis = (!onlyMon || mon) && !State.audioHiddenLanes?.[id];
      if(!vis) hiddenCount++;
    }
  }
  return { hiddenCount, anyOnlyMonitored };
}

function audioRowLayout(){
  let y0=0;
  const rows=[];
  const {
    buses,
    primaryGroups,
    monitor,
    monGroupSet,
    topItems: unfilteredTopItems,
  } = buildUnfilteredTimelineAudioTopItems();
  const topItems = filterAudioTopItemsForLanguageTab(unfilteredTopItems, State.timelineLangTab);
  const monitoredBusSet = new Set();
  if(monitor && monitor.mode === 'group'){
    for(const g of primaryGroups){
      if(monGroupSet?.has(String(g.id)) || g.solo){
        for(const bid of g.busIds || []) monitoredBusSet.add(String(bid));
      }
    }
  }

  // 統一跨所有專案群組、素材編組與獨立音檔依發音語言分組（英語／國語／粵語／M&E 等）
  const hasStructured=topItems.some(it=>it.itemKind!=='source');
  const rawBuckets=groupAudioItemsByLanguage(topItems);
  const useLangHeaders=Boolean(shouldGroupAudioByLanguage(topItems) && (hasStructured || rawBuckets.length>=2));
  const anyUnassignedHidden=rawBuckets.some(b=>{
    const bKey=b.key||'lang:__none__';
    if(b.language) return false;
    if(State.audioOnlyMonitoredByLang?.[bKey] && b.items.length>=2) return true;
    return b.items.some(it=>Boolean(State.audioHiddenLanes?.[topAudioItemLaneId(it)]));
  });
  const buckets=(useLangHeaders || anyUnassignedHidden) ? rawBuckets : [{ key:'lang:__none__', language:'', label:'音軌', shortLabel:'音軌', color:'#94a3b8', isMe:false, channelCount:rawBuckets.reduce((s,b)=>s+b.channelCount,0), items:topItems }];

  let rowIdx=0;
  for(const bucket of buckets){
    let collapsed=false;
    const bucketKey = bucket.key || 'lang:__none__';
    const onlyMonitored = Boolean(State.audioOnlyMonitoredByLang?.[bucketKey]) && bucket.items.length >= 2;
    const itemStates = bucket.items.map(item => {
      const summary = topAudioItemSummary(item, buses);
      const isMonitored = isTopAudioItemMonitored(item, { monitor, monGroupSet, monitoredBusSet, buses });
      const manualHidden = Boolean(State.audioHiddenLanes?.[summary.laneId]);
      const isVisible = (!onlyMonitored || isMonitored) && !manualHidden;
      return { item, ...summary, isMonitored, manualHidden, isVisible };
    });
    const visibleGroupCount = itemStates.filter(s => s.isVisible).length;
    const hiddenGroupCount = itemStates.length - visibleGroupCount;
    const manualHiddenCount = itemStates.filter(s => s.manualHidden).length;
    const visibleChannelCount = itemStates.filter(s => s.isVisible).reduce((sum, s) => sum + s.channelCount, 0);
    const canFilterMonitored = bucket.items.length >= 2 && Boolean(monitor || bucket.items.some(it => it.itemKind !== 'source'));

    const showBucketHeader = (useLangHeaders && Boolean(bucket.language)) || (!bucket.language && (hiddenGroupCount > 0 || onlyMonitored));
    if(showBucketHeader){
      collapsed=!!State.audioLanguageCollapsed?.[bucketKey];
      const projectBucketGroups=bucket.items.filter(it=>it.itemKind==='project-group').map(it=>it.group);
      const hasProjectGroups=projectBucketGroups.length>0;
      const bucketGroupIds=projectBucketGroups.map(g=>String(g.id));
      const bucketMonitored=hasProjectGroups && monitor
        ? (monitor.mode==='all' || bucketGroupIds.some(id=>monGroupSet.has(id)))
        : itemStates.some(s => s.isMonitored);
      const bucketMuted=hasProjectGroups && projectBucketGroups.every(g=>!!g.muted);
      const allFlatInBucket=bucket.items.every(it=>it.itemKind==='source');
      const shownLabel = bucket.language ? bucket.label : '未指定語言';
      rows.push({
        kind:'audio-lang-group',
        scope:hasProjectGroups ? 'project' : (allFlatInBucket ? 'source-lanes' : 'source'),
        langKey:bucketKey,
        language:bucket.language,
        label:shownLabel,
        shortLabel:bucket.language ? bucket.shortLabel : shownLabel,
        color:bucket.color,
        isMe:bucket.isMe,
        groupCount:bucket.items.length,
        visibleGroupCount,
        hiddenGroupCount,
        manualHiddenCount,
        channelCount:bucket.channelCount,
        visibleChannelCount,
        onlyMonitored,
        canFilterMonitored,
        itemSummaries:itemStates.map(({ laneId, label, detail, isMonitored, isVisible, manualHidden }) => ({
          laneId, label, detail, isMonitored, isVisible, manualHidden,
        })),
        groupIds:bucketGroupIds,
        groups:projectBucketGroups,
        monitored:bucketMonitored,
        muted:bucketMuted,
        collapsed,
        y0,
        h:AUDIO_LANG_HEAD_H,
      });
      y0+=AUDIO_LANG_HEAD_H;
    }

    for(const state of itemStates){
      const currentIdx=rowIdx++;
      if(collapsed || !state.isVisible) continue;
      y0=appendTopAudioItemRows(rows, state.item, y0, {
        buses,
        inLangGroup:showBucketHeader,
        langKey:bucketKey,
        monitor,
        monGroupSet,
        primaryGroupCount:primaryGroups.length,
        rowIndex:currentIdx,
      });
    }
  }

  const preview=getProvisionalSourceWaveform();
  if(preview) rows.push({provisional:true,preview,y0,h:PROVISIONAL_WAVE_HEIGHT,index:rows.length});
  return rows;
}
function atracksHeight(){
  return L.atracksHeight(
    audioRowLayout(),
    tlLayer?.clientHeight || tlScroll?.clientHeight || 0,
    vtracksHeight(),
    { subContentH: _tracksHeight(), trackFilter: currentTrackFilter(), customAudioH: State.timelineAudioSplitH },
  );
}
function audioSubDividerH(ah = atracksHeight()){
  return L.audioSubDividerHeight(ah, currentTrackFilter());
}
function tracksTop(){
  const ah = atracksHeight();
  return L.tracksTop(vtracksHeight(), ah, audioSubDividerH(ah));
}
function tracksScrollTop(){ return tlTracks?tlTracks.scrollTop:0; }

function viewportW(){return tlScroll.clientWidth;}
function snapFrame(t){
  return snapTimeToFrame(t, State.fps, State.dropFrame);
}


function tlTotal(){
  const maxCueEnd=State.cues.reduce((m,c)=>c.end>m?c.end:m, 0);
  const base=Math.max(State.duration, maxCueEnd);
  const extra=Math.max(30, base*0.15);
  // 無影片且無字幕時給 10 分鐘預設空間，讓使用者可先移動播放點、新增空白字幕
  return (base > 0 ? base : 600) + extra;
}
function timelineCanvasDpr(){
  const raw = typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const maxDpr = perfProfile.resolvePerformanceProfile({
    mode: State?.performanceMode,
    cpuCount: State?.hardwareInfo?.cpuCount,
    totalMemBytes: State?.hardwareInfo?.totalMemBytes,
  }).canvasMaxDpr;
  return Math.min(raw, maxDpr || raw);
}

function layoutTimeline(){
  syncTimelineSequenceTabsBar();
  syncTimelineLanguageTabsBar();
  const total=tlTotal();
  $('tlSpacer').style.width=(total*State.pxPerSec)+'px';
  const vw=viewportW();
  tlLayer.style.width=vw+'px';
  $('timelinePanel')?.style.setProperty('--timeline-ruler-height',RULER_H+'px');
  const dpr = timelineCanvasDpr();
  const nextW = Math.max(1, Math.round(vw * dpr));
  const nextH = Math.max(1, Math.round(RULER_H * dpr));
  if(rulerCv.width !== nextW) rulerCv.width = nextW;
  if(rulerCv.height !== nextH) rulerCv.height = nextH;
  rulerCv.style.width=vw+'px'; rulerCv.style.height=RULER_H+'px';
  const vh=vtracksHeight();
  if(tlVtracks){ tlVtracks.style.top=RULER_H+'px'; tlVtracks.style.height=vh+'px'; tlVtracks.style.display=vh>0?'block':'none'; }
  const gutV=$('tlGutterVtracks');
  if(gutV) gutV.style.display=vh>0?'':'none';
  syncTimelineTrackFilterButtons();
  layoutAudioLanes(vh);
}
function layoutAudioLanes(vh){
  const filter=currentTrackFilter();
  const showSub=filter!=='audio';
  const showAudio=filter!=='sub';
  const ah=atracksHeight();
  const divH=audioSubDividerH(ah);
  const showAudioBox=showAudio&&(ah>0||filter==='audio');
  if(tlAtracks){
    tlAtracks.style.top=(RULER_H+vh)+'px';
    tlAtracks.style.height=ah+'px';
    tlAtracks.style.display=showAudioBox?'block':'none';
  }
  const rightDiv=$('tlAudioSubDivider');
  if(rightDiv){
    rightDiv.style.top=(RULER_H+vh+ah)+'px';
    rightDiv.style.height=divH+'px';
    rightDiv.style.display=divH>0?'block':'none';
  }
  const leftDiv=$('tlGutterAudioSubDivider');
  if(leftDiv){
    leftDiv.style.height=divH+'px';
    leftDiv.style.display=divH>0?'block':'none';
  }
  tlTracks.style.top=L.tracksTop(vh,ah,divH)+'px';
  tlTracks.style.display=showSub?'':'none';
  const gutTracks=$('tlGutterTracks');
  if(gutTracks) gutTracks.style.display=showSub?'':'none';
  const gutWave=document.querySelector('.tl-gutter-wave'); if(gutWave) gutWave.style.display='none';
  const gutA=$('tlGutterAtracks'); if(gutA){ gutA.style.height=ah+'px'; gutA.style.display=showAudioBox?'block':'none'; }
  bindAudioSubDividerDrag();
}

let _audioSubDividerBound=false;
function bindAudioSubDividerDrag(){
  if(_audioSubDividerBound) return;
  const handles=[$('tlAudioSubDivider'),$('tlGutterAudioSubDivider')].filter(Boolean);
  if(!handles.length) return;
  _audioSubDividerBound=true;
  for(const handle of handles){
    let activeId=null,startY=0,startH=0;
    const setDragging=on=>handles.forEach(h=>h.classList.toggle('dragging',on));
    const stop=()=>{
      if(activeId===null) return;
      if(handle.hasPointerCapture?.(activeId)) handle.releasePointerCapture(activeId);
      activeId=null;
      setDragging(false);
    };
    handle.addEventListener('pointerdown',e=>{
      if(e.button!==0 || e.isPrimary===false) return;
      e.preventDefault(); e.stopPropagation();
      activeId=e.pointerId;
      startY=e.clientY;
      startH=atracksHeight();
      handle.setPointerCapture?.(e.pointerId);
      setDragging(true);
    });
    handle.addEventListener('pointermove',e=>{
      if(e.pointerId!==activeId) return;
      State.timelineAudioSplitH=L.audioViewportH(
        audioRowLayout(),
        tlLayer?.clientHeight || tlScroll?.clientHeight || 0,
        vtracksHeight(),
        { subContentH: _tracksHeight(), trackFilter: currentTrackFilter(), customAudioH: startH + (e.clientY - startY) },
      );
      layoutTimeline();
    });
    handle.addEventListener('pointerup',e=>{ if(e.pointerId===activeId) stop(); });
    handle.addEventListener('pointercancel',e=>{ if(e.pointerId===activeId) stop(); });
    handle.addEventListener('lostpointercapture',stop);
    handle.addEventListener('dblclick',e=>{
      e.preventDefault(); e.stopPropagation();
      State.timelineAudioSplitH=null;
      layoutTimeline();
    });
  }
}
// 次刻度等分數：依 step 與 fps 動態計算，確保每個次刻度落在格邊界
function minorDiv(step){
  const fps=State.fps||25; 
  let exactFps = getExactFps(fps);
  const nf=Math.round(step*exactFps);
  if(step<1&&Math.abs(nf-step*exactFps)<0.01){
    if(nf<=1)return 1; // 1格步距：不畫次刻度
    for(const d of[5,4,3,2,1])if(nf%d===0)return d; // 最大整除數 ≤5
    return 1;
  }
  const t={1:4,2:4,5:5,10:5,15:3,30:6,60:4,120:4,300:5,600:5,1800:6,3600:6};
  return t[step]||5;
}

function findRulerNoteHit(x){
  if(!State.notes.length)return null;
  const groups=new Map();
  const eps=0.5/(State.fps||24);
  for(const n of State.notes){
    let bucket=null;
    for(const [bt,arr] of groups){ if(Math.abs(bt-n.time)<=eps){ bucket=arr; break; } }
    if(bucket) bucket.push(n);
    else groups.set(n.time,[n]);
  }
  let best=null,bestDist=Infinity;
  for(const arr of groups.values()){
    const count=arr.length;
    for(let i=0;i<count;i++){
      const n=arr[i];
      const offset=count===1?0:(i-(count-1)/2)*6;
      const d=Math.abs(timeToX(n.time)+offset-x);
      if(d<=9&&d<bestDist){ bestDist=d; best=n; }
    }
  }
  return best;
}

function rulerDropFrames(exactFps, dropFrame){
  if(!dropFrame) return 0;
  if(Math.abs(exactFps - 30000 / 1001) < 0.01) return 2;
  if(Math.abs(exactFps - 60000 / 1001) < 0.01) return 4;
  return 0;
}

function rulerTcSecToTimeline(tcSec, fps, dropFrame){
  const exactFps = getExactFps(fps);
  const timebase = Math.round(exactFps);
  const dfCount = rulerDropFrames(exactFps, dropFrame);
  if(!dfCount){
    return Math.round(tcSec * timebase) / exactFps;
  }
  const wholeSec = Math.max(0, Math.floor(tcSec + 1e-9));
  const frac = Math.max(0, tcSec - wholeSec);
  const atWhole = S => {
    const hh = Math.floor(S / 3600);
    const mm = Math.floor(S / 60) % 60;
    const ss = S % 60;
    const ff = (ss === 0 && (60 * hh + mm) % 10 !== 0) ? dfCount : 0;
    return encoreToSec(`${pad(hh)}:${pad(mm)}:${pad(ss)};${pad(ff)}`, fps, true);
  };
  const t0 = atWhole(wholeSec);
  if(frac <= 1e-7) return t0;
  const t1 = atWhole(wholeSec + 1);
  return snapTimeToFrame(t0 + frac * (t1 - t0), fps, true);
}

function drawRuler(){
  const ctx=rulerCv.getContext('2d'); const dpr=timelineCanvasDpr();
  ctx.save();ctx.scale(dpr,dpr);
  const vw=viewportW();
  ctx.clearRect(0,0,vw,RULER_H);
  // 中性深灰保留明確的「可點擊跳轉帶」，近白文字與兩級刻度兼顧辨識與長時間舒適度。
  ctx.fillStyle='rgb(65,65,65)';ctx.fillRect(0,0,vw,RULER_H);
  const targetPx=80;
  const step=niceStep(targetPx/State.pxPerSec);
  const t0=State.viewStart, t1=State.viewStart+vw/State.pxPerSec;
  const fps=State.fps||25, dropFrame=!!State.dropFrame;
  const useTcSeconds=step>=1;
  const p0=useTcSeconds?encoreParts(Math.max(0,t0),fps,dropFrame):null;
  const tcStartSec=p0?(p0.hh*3600+p0.mm*60+p0.ss):0;
  ctx.lineWidth=1;

  // 次刻度（用整數索引避免浮點累積誤差；step>=1 時以時碼整秒步進消除 NTSC 刻度漂移）
  const div=minorDiv(step);
  if(div>1){
    ctx.beginPath();ctx.strokeStyle='#9299a3';
    const firstMinorIdx=useTcSeconds
      ? Math.max(0,Math.floor((tcStartSec*div)/step))
      : Math.ceil(t0*div/step);
    for(let mi=firstMinorIdx;;mi++){
      const t=useTcSeconds
        ? rulerTcSecToTimeline((mi*step)/div,fps,dropFrame)
        : snapFrame((mi*step)/div);
      if(t>t1+step/(div*2))break;
      if(mi%div===0)continue; // 主刻度位置跳過，下方另行繪製
      const x=timeToX(t); if(x<0||x>vw)continue;
      ctx.moveTo(x,RULER_H-4);ctx.lineTo(x,RULER_H);
    }
    ctx.stroke();
  }

  // 主刻度 + 時間標籤（step>=1 時以時碼整秒步進，與 encoreParts / tcCur 零誤差對齊）
  ctx.beginPath();ctx.strokeStyle='#d8dde5';
  ctx.fillStyle='#f2f4f7';ctx.font='600 11px Consolas,"Courier New",monospace';ctx.textBaseline='middle';
  const firstMajorIdx=useTcSeconds
    ? Math.max(0,Math.floor(tcStartSec/step))
    : Math.ceil(t0/step);
  for(let mi=firstMajorIdx;;mi++){
    const t=useTcSeconds
      ? rulerTcSecToTimeline(mi*step,fps,dropFrame)
      : snapFrame(mi*step);
    if(t>t1+step*0.01)break;
    if(t<t0-1e-6)continue;
    const x=timeToX(t);
    ctx.moveTo(x,RULER_H-9);ctx.lineTo(x,RULER_H);
    ctx.fillText(fmtTick(t,step),x+3,RULER_H/2);
  }
  ctx.stroke();

  // 鏡頭切換標記（青色切鏡刻度針，與橘色備註三角、藍色輸出範圍區隔）
  if(State.sceneCutGuides){
    const cutTimes=getActiveTimelineSceneCutTimes();
    if(cutTimes.length){
      ctx.strokeStyle='rgba(34, 211, 238, 0.88)';
      ctx.fillStyle='#22d3ee';
      ctx.lineWidth=1.25;
      for(let i=0;i<cutTimes.length;i++){
        const ct=cutTimes[i];
        if(ct<t0)continue;
        if(ct>t1)break;
        const cx=timeToX(ct);
        if(cx<-6||cx>vw+6)continue;
        ctx.beginPath();
        ctx.moveTo(cx,RULER_H);
        ctx.lineTo(cx,RULER_H-11);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(cx,RULER_H-14);
        ctx.lineTo(cx+3.5,RULER_H-10.5);
        ctx.lineTo(cx,RULER_H-7);
        ctx.lineTo(cx-3.5,RULER_H-10.5);
        ctx.closePath();
        ctx.fill();
      }
    }
  }
  // 備忘標記（依類別分色三角：備註用橘／字卡用藍／翻譯用綠；同時間點多類別微錯開以便辨識）
  if(State.notes.length){
    const groups=new Map();
    const eps=0.5/(State.fps||24);
    for(const n of State.notes){
      let bucket=null;
      for(const [bt,arr] of groups){ if(Math.abs(bt-n.time)<=eps){ bucket=arr; break; } }
      if(bucket) bucket.push(n);
      else groups.set(n.time,[n]);
    }
    for(const arr of groups.values()){
      const count=arr.length;
      for(let i=0;i<count;i++){
        const n=arr[i];
        const offset=count===1?0:(i-(count-1)/2)*6;
        const nx=timeToX(n.time)+offset; if(nx<-10||nx>vw+10)continue;
        const meta=getNoteCategoryMeta(n.category);
        ctx.fillStyle=meta.rulerFill;
        ctx.beginPath();ctx.moveTo(nx,RULER_H);ctx.lineTo(nx-8,RULER_H-14);ctx.lineTo(nx+8,RULER_H-14);ctx.closePath();ctx.fill();
        ctx.strokeStyle=meta.rulerStroke;ctx.lineWidth=1;ctx.stroke();
      }
    }
  }
  // 輸出範圍標記
  if(State.exportIn != null || State.exportOut != null){
    const inX = State.exportIn != null ? timeToX(State.exportIn) : 0;
    const outX = State.exportOut != null ? timeToX(State.exportOut) : vw;
    ctx.fillStyle = 'rgba(60, 140, 255, 0.2)';
    if (outX > inX) {
      const sx = Math.max(0, inX), ex = Math.min(vw, outX);
      if (ex > sx) ctx.fillRect(sx, 0, ex - sx, RULER_H);
    }
    ctx.strokeStyle = '#3c8cff'; ctx.lineWidth = 2;
    if(State.exportIn != null && inX >= -10 && inX <= vw + 10){
      ctx.beginPath(); ctx.moveTo(inX, 0); ctx.lineTo(inX, RULER_H); ctx.stroke();
      ctx.fillStyle = '#3c8cff';
      ctx.beginPath(); ctx.moveTo(inX, RULER_H); ctx.lineTo(inX+6, RULER_H-6); ctx.lineTo(inX, RULER_H-12); ctx.fill();
    }
    if(State.exportOut != null && outX >= -10 && outX <= vw + 10){
      ctx.beginPath(); ctx.moveTo(outX, 0); ctx.lineTo(outX, RULER_H); ctx.stroke();
      ctx.fillStyle = '#3c8cff';
      ctx.beginPath(); ctx.moveTo(outX, RULER_H); ctx.lineTo(outX-6, RULER_H-6); ctx.lineTo(outX, RULER_H-12); ctx.fill();
    }
  }
  ctx.restore();
}
function niceStep(s){ // 給定目標秒數，回傳漂亮刻度間隔（次秒用格對齊步距）
  const fps=State.fps||25;
  let exactFps = getExactFps(fps);
  const f=1/exactFps;
  // 次秒範圍：用格倍數確保刻度落在格邊界
  if(s<0.95){
    for(const n of[1,2,3,5,6,10,12,15,20,24,25,30]){
      const step=n*f; if(step>0.95)break; if(step>=s)return step;
    }
  }
  for(const v of[1,2,5,10,15,30,60,120,300,600,1800,3600])if(v>=s)return v;
  return 3600;
}
// FPS-SYNC（詳見 FPS_時碼一致性.md）：時間軸刻度標籤，依縮放層級自動選擇精度。
// 時:分:秒:格 一律走 encoreParts（與播放器同一套數影格換算），
// 確保刻度標籤與播放器時碼完全一致 —— 29.97 非DF 等漂移情況也對得上。
// 格對齊步距（step*fps≈整數 且 step<1）→ SS:FF；step>=1 → SS s / M:SS / H:MM:SS
function fmtTick(s, step){
  const fps=State.fps||25;
  const exactFps=getExactFps(fps);
  const p=encoreParts(s, fps, State.dropFrame);
  // 格精度：step<1 且為格倍數（允許浮點誤差 1%）
  if(step!=null&&step<1&&Math.abs(step*exactFps-Math.round(step*exactFps))<0.01){
    const fr=pad(p.ff), sep=p.df?';':':';
    if(p.hh>0)return`${p.hh}:${pad(p.mm)}:${pad(p.ss)}${sep}${fr}`;
    if(p.mm>0)return`${p.mm}:${pad(p.ss)}${sep}${fr}`;
    return`${p.ss}${sep}${fr}`;
  }
  if(p.hh>0)return`${p.hh}:${pad(p.mm)}:${pad(p.ss)}`;
  if(p.mm>0)return`${p.mm}:${pad(p.ss)}`;
  return`${p.ss}s`;
}
/* 專案 bus 的波形是 DOM 區塊內的小 canvas；保留此入口，讓既有的縮放、捲動與媒體載入重繪路徑繼續有效。 */
function drawWave(){
  renderAudioTrackRows();
}
// Progress can arrive several times per frame. Read the current wave at paint
// time so a reset, split or replacement cannot paint the previous workspace.
let waveFramePending=false, waveControlsDirty=false, ownsWaveRows=null;
const clipWavePainters=[], waveGutterPainters=[];
const clipEffectPainters=[];
export function refreshClipEffectBadges(){
  if(ownsWaveRows?.())for(const paint of clipEffectPainters)paint();
}
_onEvent('media:waveform',({controls=false}={})=>{
  if(!tlAtracks)return;
  waveControlsDirty||=controls;
  if(waveFramePending)return;
  waveFramePending=true;
  requestAnimationFrame(()=>{
    waveFramePending=false;
    const refreshControls=waveControlsDirty;waveControlsDirty=false;
    if(ownsWaveRows?.()){
      for(const paint of clipWavePainters)paint();
      if(refreshControls)for(const paint of waveGutterPainters)paint();
    }
    if(refreshControls) refreshOpenWaveMenu();
    syncProvisionalWave();
  });
});
function activateTrackNameEdit(nm, e){
  if(e){ e.preventDefault(); e.stopPropagation(); }
  if(nm.contentEditable==='true') return;
  nm.contentEditable='true';
  nm.focus();
  try{const r=document.createRange(),s=window.getSelection();r.selectNodeContents(nm);s.removeAllRanges();s.addRange(r);}catch(_){}
}
function renderTrackRows(){
  tlTracks.innerHTML='';
  const gut=$('tlGutterTracks');
  let activeEditRow=null, keptActiveEdit=false;
  if(gut){
    activeEditRow=[...gut.children].find(el=>el._trackMeta && el.querySelector('.gname')?.contentEditable==='true')||null;
    for(const ch of [...gut.children]){ if(ch!==activeEditRow) ch.remove(); }
  }
  const appendGutterNode=node=>{
    if(!gut) return;
    if(activeEditRow && !keptActiveEdit && activeEditRow.parentNode===gut) gut.insertBefore(node,activeEditRow);
    else gut.appendChild(node);
  };
  const eyeOffSvg='<svg viewBox="0 0 640 512" width="13" height="13" fill="currentColor" style="vertical-align:-2px"><path d="M38.8 5.1C28.4-3.1 13.3-1.2 5.1 9.2S-1.2 34.7 9.2 42.9l592 464c10.4 8.2 25.5 6.3 33.7-4.1s6.3-25.5-4.1-33.7L525.6 386.7c39.6-40.6 66.4-86.1 79.9-118.4c3.3-7.9 3.3-16.7 0-24.6c-14.9-35.7-46.2-87.7-93-131.1C465.5 68.8 400.8 32 320 32c-68.2 0-125 26.3-169.3 60.8L38.8 5.1zM223.1 149.5C248.6 126.2 282.7 112 320 112c79.5 0 144 64.5 144 144c0 24.9-6.3 48.3-17.4 68.7L408 294.5c8.4-19.3 10.6-41.4 4.8-63.3c-11.1-41.5-47.8-69.4-88.6-71.1c-5.8-.2-9.2 6.1-7.4 11.7c2.1 6.4 3.3 13.2 3.3 20.3c0 10.2-2.4 19.8-6.6 28.3l-90.3-70.8zM373 389.9c-16.4 6.5-34.3 10.1-53 10.1c-79.5 0-144-64.5-144-144c0-6.9 .5-13.6 1.4-20.2L83.1 161.5C60.3 191.2 44 220.8 34.5 243.7c-3.3 7.9-3.3 16.7 0 24.6c14.9 35.7 46.2 87.7 93 131.1C174.5 443.2 239.2 480 320 480c47.8 0 89.9-12.9 126.2-32.5L373 389.9z"/></svg>';

  const activeTracksForVis=State.tracks.slice(0, State.trackCount);
  const trackVisInWorkspace=idx=>isSubtitleTrackPreviewVisible(activeTracksForVis, idx, State.timelineLangTab);
  const layoutRows=subtitleTrackLayout();
  for(const item of layoutRows){
    if(item.kind==='sub-group'){
      const grp=item.group;
      const memberIndices=grp.trackIndices;
      const allVis=memberIndices.every(i=>trackVisInWorkspace(i));
      const anyVis=memberIndices.some(i=>trackVisInWorkspace(i));
      const allLocked=memberIndices.every(i=>!!State.tracks[i]?.locked);
      const isSoloVisible=!State.timelineLangTab && allVis && State.tracks.every((t,i)=>memberIndices.includes(i) ? t.visible!==false : t.visible===false);

      const lane=document.createElement('div');
      lane.className='tl-subgrp-lane'+(item.collapsed?' is-collapsed':'')+(anyVis?'':' is-hidden');
      lane.style.height=item.h+'px';
      lane.style.setProperty('--subgrp-color',grp.color||'#60a5fa');
      lane.dataset.subGroupId=grp.id;
      if(item.collapsed){
        const cueCount=State.cues.filter(c=>memberIndices.includes(c.track||0)).length;
        lane.innerHTML=`<span class="tl-subgrp-lane-summary">${escapeHTML(grp.name)} · ${memberIndices.length} 軌已摺疊（${cueCount} 句）</span>`;
      }
      tlTracks.appendChild(lane);

      if(gut){
        const head=document.createElement('div');
        head._memberTracks=memberIndices;
        head.className='tl-subgrp-head'+(item.collapsed?' is-collapsed':'')+(anyVis?'':' is-hidden')+(isSoloVisible?' is-solo':'');
        head.style.height=item.h+'px';
        head.style.setProperty('--subgrp-color',grp.color||'#60a5fa');
        head.dataset.subGroupId=grp.id;
        head.innerHTML=
          `<button type="button" class="tl-subgrp-toggle" title="${item.collapsed?'展開':'摺疊'}分組「${escapeHTML(grp.name)}」" aria-expanded="${!item.collapsed}">${item.collapsed?'▸':'▾'}</button>`+
          `<button type="button" class="tl-subgrp-eye" title="${anyVis?'隱藏整組':'顯示整組'}「${escapeHTML(grp.name)}」">${anyVis?'👁':eyeOffSvg}</button>`+
          `<span class="tl-subgrp-name" title="${escapeHTML(grp.name)}（共 ${memberIndices.length} 軌${grp.metaLabel?` · ${escapeHTML(grp.metaLabel)}`:''}；點擊切換至本組首軌）">${escapeHTML(grp.name)}</span>`+
          `<span class="tl-subgrp-meta">${memberIndices.length}軌${grp.metaLabel?`·${escapeHTML(grp.metaLabel)}`:''}</span>`+
          `<button type="button" class="tl-subgrp-solo${isSoloVisible?' on':''}" title="${isSoloVisible?'恢復顯示全部字幕軌':`只看「${escapeHTML(grp.name)}」整組字幕（隱藏其他分組）`}">只看</button>`+
          `<button type="button" class="tl-subgrp-lock${allLocked?' locked':''}" title="${allLocked?'解鎖整組':'鎖定整組'}「${escapeHTML(grp.name)}」">${allLocked?'🔒':'🔓'}</button>`;

        head.querySelector('.tl-subgrp-toggle').onclick=e=>{
          e.stopPropagation();
          if(!State.subtitleGroupCollapsed || typeof State.subtitleGroupCollapsed!=='object') State.subtitleGroupCollapsed={};
          if(State.subtitleGroupCollapsed[grp.id]) delete State.subtitleGroupCollapsed[grp.id];
          else State.subtitleGroupCollapsed[grp.id]=true;
          drawTimeline();
        };
        head.querySelector('.tl-subgrp-eye').onclick=e=>{
          e.stopPropagation();
          const nextVis=!anyVis;
          for(const idx of memberIndices) if(State.tracks[idx]) State.tracks[idx].visible=nextVis;
          recordHistory(`${nextVis?'顯示':'隱藏'}字幕分組：${grp.name}`);
          emit('render:videoSub'); refreshMpvSubs(); drawTimeline();
        };
        head.querySelector('.tl-subgrp-solo').onclick=e=>{
          e.stopPropagation();
          if(isSoloVisible){
            const snap=_subGroupSoloSnapshot;
            _subGroupSoloSnapshot=null;
            for(const t of State.tracks){
              t.visible = snap && snap.has(t) ? snap.get(t) : true;
            }
            recordHistory('恢復字幕軌顯示狀態');
            showToast('已恢復先前字幕軌顯示狀態');
          }else{
            const alreadySoloed=State.tracks.some(t=>t.visible===false) && _subGroupSoloSnapshot;
            if(!alreadySoloed){
              _subGroupSoloSnapshot=new WeakMap();
              for(const t of State.tracks) if(t) _subGroupSoloSnapshot.set(t, t.visible!==false);
            }
            const set=new Set(memberIndices);
            State.tracks.forEach((t,i)=>{ t.visible=set.has(i); });
            if(State.subtitleGroupCollapsed?.[grp.id]) delete State.subtitleGroupCollapsed[grp.id];
            const firstTk=memberIndices[0];
            if(firstTk!=null){
              setSelection({ kind:'sub', ids:[] });
              focusTrackKind('sub', firstTk);
              const sel=$('listTrackSel'); if(sel) sel.value=String(firstTk);
              emit('subtitle:trackChanged', { trackIndex: firstTk });
            }
            recordHistory(`只顯示字幕分組：${grp.name}`);
            showToast(`只顯示分組「${grp.name}」（${memberIndices.length} 軌）`);
          }
          emit('render:videoSub'); refreshMpvSubs(); emit('render:all'); drawTimeline();
        };
        head.querySelector('.tl-subgrp-lock').onclick=e=>{
          e.stopPropagation();
          const nextLocked=!allLocked;
          for(const idx of memberIndices) if(State.tracks[idx]) State.tracks[idx].locked=nextLocked;
          recordHistory(`${nextLocked?'鎖定':'解鎖'}字幕分組：${grp.name}`);
          emit('render:all'); drawTimeline();
        };
        head.addEventListener('click',e=>{
          if(e.target.closest('button')) return;
          const firstTk=memberIndices[0];
          if(firstTk==null) return;
          setSelection({ kind:'sub', ids:[] });
          focusTrackKind('sub', firstTk);
          const sel=$('listTrackSel'); if(sel) sel.value=String(firstTk);
          refreshTrackGutterActive();
          refreshSelectionUI();
          renderClipBlocks();
          emit('render:trackStyle');
          emit('render:all');
          emit('subtitle:trackChanged', { trackIndex: firstTk });
        });
        appendGutterNode(head);
      }
      continue;
    }

    const tk=item.trackIndex;
    const meta=State.tracks[tk];
    if(!meta) continue;
    const update=(field,value)=>updateTimelineTrack({kind:'subtitle',index:State.tracks.indexOf(meta),expectedTarget:meta,field,value});
    const vis=trackVisInWorkspace(tk);
    const inSubGrp=!!item.groupId;
    const row=document.createElement('div');
    row.className='tl-track'+(inSubGrp?' in-subgrp':'')+(vis?'':' hidden-tk')+(tk===State.listTrack?' tl-active':''); row.style.height=trackH(tk)+'px'; row.dataset.track=tk;
    tlTracks.appendChild(row);
    if(gut){
      if(activeEditRow && activeEditRow._trackMeta===meta){
        keptActiveEdit=true;
        activeEditRow.className='tl-gtrack'+(inSubGrp?' in-subgrp':'')+(vis?'':' hidden-tk')+(tk===State.listTrack?' tl-active':'');
        activeEditRow.style.height=trackH(tk)+'px';
        activeEditRow.dataset.track=tk;
        continue;
      }
      const g=document.createElement('div');
      g._trackMeta=meta;
      g.className='tl-gtrack'+(inSubGrp?' in-subgrp':'')+(vis?'':' hidden-tk')+(tk===State.listTrack?' tl-active':''); g.style.height=trackH(tk)+'px'; g.dataset.track=tk;
      const isLocked=!!State.tracks[tk].locked;
      const resolvedMeta=resolveSubtitleTrackMeta(meta);
      const subLangCode=resolvedMeta.subtitleLanguage || '';
      const audLangCode=resolvedMeta.audioLanguage || '';
      const subInfo=subLangCode?audioLanguageInfo(subLangCode):null;
      const audInfo=audLangCode?audioLanguageInfo(audLangCode):null;
      const badgeLangCode=audLangCode || subLangCode;
      const langInfo=badgeLangCode?audioLanguageInfo(badgeLangCode):null;
      const subLabel=subLangCode?subtitleLanguageLabel(subLangCode):'';
      const audLabel=audLangCode?audioLanguageLabel(audLangCode):'';
      const badgeText=subLabel && audLabel
        ? `${subLabel}/${audLabel}`
        : (subLabel || audLabel);
      const langTitle=badgeText
        ? `分組：${resolvedMeta.groupName||'未分組'}｜字幕：${subLabel||'未指定'}｜配音：${audLabel||subLabel||'未指定'}（點擊變更）`
        : '設定字幕軌分組與語言標註（多語言交付／監聽跟隨用）';
      const langBadge=subLabel && audLabel
        ? `<button type="button" class="glang has-lang is-dual" style="--sub-color:${subInfo?.color||'#94a3b8'};--aud-color:${audInfo?.color||'#94a3b8'}" title="${escapeHTML(langTitle)}"><span class="glang-part glang-sub">${escapeHTML(subLabel)}</span><span class="glang-sep">/</span><span class="glang-part glang-aud">${escapeHTML(audLabel)}</span></button>`
        : (badgeText && langInfo
          ? `<button type="button" class="glang has-lang" style="--lang-color:${langInfo.color}" title="${escapeHTML(langTitle)}">${escapeHTML(badgeText)}</button>`
          : `<button type="button" class="glang" title="${escapeHTML(langTitle)}">語</button>`);
      g.innerHTML=`<span class="drag-handle" title="拖曳重排">⠿</span>`+
        `<button class="eye" title="顯示/隱藏此軌">${vis?'👁':eyeOffSvg}</button>`+
        `<span class="gname" contenteditable="false" spellcheck="false" title="${escapeHTML(meta.name)}">${escapeHTML(meta.name)}</span>`+
        langBadge+
        `<button class="gdel" title="刪除此軌">✕</button>`+
        `<button class="glock${isLocked?' locked':''}" title="${isLocked?'解鎖':'鎖定'}此軌">${isLocked?'🔒':'🔓'}</button>`;
      g.querySelector('.eye').onclick=(e)=>{
        e.stopPropagation();
        if(State.timelineLangTab && vis && meta.visible===false){
          // 該語言先前因另一語言「只看」導致底層全為 false；使用者在此分頁點擊某軌眼睛代表只想隱藏這單一軌
          activeTracksForVis.forEach((tr, idx)=>{
            if(tr && isSubtitleTrackInLanguageTab(activeTracksForVis, idx, State.timelineLangTab)){
              tr.visible = idx !== tk;
            }
          });
          recordHistory(`隱藏字幕軌：${meta.name}`);
          drawTimeline(); emit('render:videoSub'); refreshMpvSubs();
          return;
        }
        update('visible',!vis);
      };
      g.querySelector('.glang')?.addEventListener('click',e=>{
        e.stopPropagation();
        openSubtitleTrackLanguagePicker(meta);
      });
      const nm = g.querySelector('.gname');
      g.addEventListener('click', e => {
        if (e.target.closest('.eye,.glock,.gdel,.glang,.drag-handle') || nm.contentEditable === 'true') return;
        e.stopPropagation();
        const curTk = State.tracks.indexOf(meta);
        if (curTk < 0) return;
        const alreadyActiveEmpty = State.activeTrackKind === 'sub' && State.listTrack === curTk
          && !State.selectedIds.length && !State.selectedClipId && !State.selectedAudioClipId;
        setSelection({ kind: 'sub', ids: [] });   // 切到字幕軌並清空三種選取（互斥由 setSelection 保證）
        focusTrackKind('sub', curTk);             // 焦點類別＋哪一軌一次寫入（同一條不變量）
        const sel = $('listTrackSel'); if (sel) sel.value = String(curTk);
        refreshTrackGutterActive();
        if (!alreadyActiveEmpty) {
          refreshSelectionUI();
          renderClipBlocks();
          emit('render:trackStyle');
          emit('render:all');
        }
        emit('subtitle:trackChanged', { trackIndex: curTk });
        const stSel = $('stSel'); if (stSel) stSel.textContent = '已切換至字幕軌：' + (State.tracks[curTk]?.name || ('軌道 ' + (curTk + 1)));
      });
      nm.addEventListener('mousedown',e=>{
        if(e.button===0 && e.detail>=2) activateTrackNameEdit(nm,e);
      });
      nm.addEventListener('dblclick',e=>activateTrackNameEdit(nm,e));
      nm.onkeydown=(e)=>{ e.stopPropagation(); if(e.isComposing||e.keyCode===229)return; if(e.key==='Enter'){e.preventDefault();nm.blur();} else if(e.key==='Escape'){e.preventDefault();nm.innerText=meta.name;nm.blur();} };
      nm.onblur=()=>{
        nm.contentEditable='false';
        update('name',nm.innerText);
      };
      g.querySelector('.glock').onclick=(e)=>{
        e.stopPropagation();
        update('locked',!meta.locked);
      };
      g.querySelector('.gdel').onclick=(e)=>{e.stopPropagation();removeTrack(State.tracks.indexOf(meta),meta);};
      // 高度縮放把手
      const resH=document.createElement('div');
      resH.className='tl-resize-handle';
      resH.addEventListener('mousedown',e=>{
        if(e.button!==0)return;
        e.preventDefault();e.stopPropagation();
        const curTk=State.tracks.indexOf(meta);
        if(curTk<0)return;
        const now=performance.now();
        if(_lastHandleClick.tk===curTk && now-_lastHandleClick.t<400){
          _lastHandleClick={tk:-1,t:0};
          update('height',undefined);
          return;
        }
        _lastHandleClick={tk:curTk,t:now};
        _rowResize={type:'track',tk:curTk,startY:e.clientY,startH:trackH(curTk),
          edit:beginTimelineTrackEdit({kind:'subtitle',index:curTk,expectedTarget:meta,field:'height',beginPreview:targets=>History.beginPreview(targets,()=>true,cancelRowResize)})};
        document.addEventListener('mousemove',_onRowResizeMove);
        document.addEventListener('mouseup',_onRowResizeUp,{once:true});
      });
      g.appendChild(resH);
      // 拖曳重排
      g.querySelector('.drag-handle').addEventListener('mousedown',e=>{
        if(e.button!==0)return;
        e.preventDefault(); e.stopPropagation();
        cancelTrackDrag();
        _trackDrag={track:meta,owns:Project.captureWorkspaceOwnership(),g,gut:gut};
        g.classList.add('tl-dragging');
        document.addEventListener('mousemove',_onTrackDragMove);
        document.addEventListener('mouseup',_onTrackDragUp,{once:true});
      });
      appendGutterNode(g);
    }
  }
  if(activeEditRow && !keptActiveEdit) activeEditRow.remove();
  if(gut)gut.scrollTop=tlTracks.scrollTop;
  _subtitleGutterGen++;
  _cachedSubGutterRows = gut ? [...gut.querySelectorAll('.tl-gtrack')] : [];
  _cachedCollapsedSubGrpHeads = gut ? [...gut.querySelectorAll('.tl-subgrp-head.is-collapsed')] : [];
  renderCueBlocks();
}
function refreshTrackGutterActive(){
  const gut=$('tlGutterTracks');
  if(gut) {
    gut.querySelectorAll('.tl-gtrack').forEach(g=>{
      g.classList.toggle('tl-active', State.activeTrackKind === 'sub' && +g.dataset.track===State.listTrack);
    });
  }
  
  const vgut=$('tlGutterVtracks');
  if(vgut) {
    vgut.querySelectorAll('.vgtrack').forEach(g=>{
      g.classList.toggle('tl-active', State.activeTrackKind === 'video' && +g.dataset.vtrack===State.activeVtrack);
    });
  }
  
  const agut=$('tlGutterAtracks');
  if(agut) {
    agut.querySelectorAll('.agtrack').forEach(g=>{
      const key=g.dataset.audioLaneId || g.dataset.audioSourceId;
      g.classList.toggle('tl-active', State.activeTrackKind === 'audio' && key===String(State.activeAudioTrackId));
    });
  }
  
  tlTracks.querySelectorAll('.tl-track').forEach(r=>{
    r.classList.toggle('tl-active', State.activeTrackKind === 'sub' && +r.dataset.track===State.listTrack);
  });
}

/* 軌道拖曳重排 */
let _trackDrag=null;
function cancelTrackDrag(){
  document.removeEventListener('mousemove',_onTrackDragMove);
  document.removeEventListener('mouseup',_onTrackDragUp);
  if(!_trackDrag)return;
  _trackDrag.g.classList.remove('tl-dragging');
  _trackDrag.gut.querySelectorAll('.tl-gtrack').forEach(g=>g.classList.remove('tl-drag-target'));
  _trackDrag=null;
}
if(typeof window!=='undefined'){
  window.addEventListener('blur',cancelTrackDrag);
  window.addEventListener('pointercancel',cancelTrackDrag,true);
}
function _onTrackDragMove(e){
  if(!_trackDrag)return;
  const gut=_trackDrag.gut;
  const gutRect=gut.getBoundingClientRect();
  const relY=e.clientY-gutRect.top+gut.scrollTop;
  let targetTk=clamp(yToTrack(relY),0,State.trackCount-1);
  const fromTk=State.tracks.indexOf(_trackDrag.track);
  gut.querySelectorAll('.tl-gtrack').forEach(g=>{
      const tk=Number(g.dataset.track);
      g.classList.toggle('tl-drag-target',tk===targetTk&&tk!==fromTk);
  });
  _trackDrag.toTrack=State.tracks[targetTk];
}
function _onTrackDragUp(){
  if(!_trackDrag)return;
  const {track,toTrack,owns}=_trackDrag;
  const fromTk=State.tracks.indexOf(track),toTk=State.tracks.indexOf(toTrack);
  cancelTrackDrag();
  if(owns() && fromTk>=0 && toTk>=0 && toTk!==fromTk){
    // 重排 tracks 陣列
    const [moved]=State.tracks.splice(fromTk,1);
    State.tracks.splice(toTk,0,moved);
    // 重新對應字幕的 track 索引
    for(const c of State.cues){
      const tk=c.track||0;
      if(fromTk<toTk){ if(tk===fromTk)c.track=toTk; else if(tk>fromTk&&tk<=toTk)c.track=tk-1; }
      else { if(tk===fromTk)c.track=toTk; else if(tk>=toTk&&tk<fromTk)c.track=tk+1; }
    }
    // listTrack 也用同一套規則重對應——否則列表會停在「舊索引位置」上、顯示成搬進來的另一條軌
    { const lt=State.listTrack;
      if(lt===fromTk) State.listTrack=toTk;
      else if(fromTk<toTk && lt>fromTk && lt<=toTk) State.listTrack=lt-1;
      else if(fromTk>toTk && lt>=toTk && lt<fromTk) State.listTrack=lt+1; }
    syncTrackCount(); recordHistory('軌道重排'); emit('render:all'); emit('render:listTrackSel'); drawTimeline();
  }
}

/* 軌道/波形高度拖曳縮放 */
let _rowResize=null;
let _lastHandleClick={tk:-1,t:0};
function _doResize(type,tk){
  // .cue-block uses top:4px;bottom:4px, .cue-overlap uses top:0;bottom:0 →
  // both auto-scale with row height via CSS — no renderCueBlocks() needed during drag.
  // Playhead is left-positioned, unaffected by height changes.
  if(type==='vtrack' || type==='atrack'){
    // 視訊與音訊軌高度改變會牽動整體佈局與波形繪製 → 直接整體重繪
    drawTimeline();
  }else{
    const h=trackH(tk);
    const row=tlTracks.querySelector(`.tl-track[data-track="${tk}"]`); if(row)row.style.height=h+'px';
    const gRow=$('tlGutterTracks')?.querySelector(`.tl-gtrack[data-track="${tk}"]`); if(gRow)gRow.style.height=h+'px';
  }
}
function _onRowResizeMove(e){
  if(!_rowResize)return;
  const {type,tk,startY,startH}=_rowResize;
  const dy=e.clientY-startY;
  if(type==='vtrack') _rowResize.edit?.preview(Math.max(24,startH+dy));
  else if(type==='atrack') _rowResize.edit?.preview(Math.max(32,startH+dy));
  else _rowResize.edit?.preview(Math.max(20,startH+dy));
  if(!_rowResize._raf){
    _rowResize._raf=requestAnimationFrame(()=>{ _rowResize&&(_rowResize._raf=null); _doResize(type,tk); });
  }
}
function _onRowResizeUp(){
  document.removeEventListener('mousemove',_onRowResizeMove);
  const resize=_rowResize;
  if(resize?._raf){ cancelAnimationFrame(resize._raf); resize._raf=null; }
  _rowResize=null;
  if(resize?.edit) resize.edit.commit();
  else drawTimeline();
}
function cancelRowResize(){
  const resize=_rowResize;
  if(!resize) return;
  document.removeEventListener('mousemove',_onRowResizeMove);
  document.removeEventListener('mouseup',_onRowResizeUp);
  if(resize._raf) cancelAnimationFrame(resize._raf);
  _rowResize=null;
  resize.edit?.cancel();
  drawTimeline();
}
if(typeof window!=='undefined') window.addEventListener('blur',cancelRowResize);
/* 影片序列：把各段畫進「對應視訊軌列」（各軌獨立成列，比照字幕軌）。
   先在 tlVtracks 內建立每軌的列 .vtrack-row（由上而下：最高軌在最上面），再把片段放入其列。
   片段位置＝offset、寬＝修剪後長度；拖曳移動、拖邊緣修剪、右鍵選單。 */
function renderClipBlocks(){
  if(!tlVtracks) return;
  if(!Seq.active()){
    paintClipBlocks(tlVtracks, { rows: [], clips: [] });
    return;
  }
  const N = vtrackCount();
  const displayList = { rows: [], clips: [] };
  
  for(let disp=0; disp<N; disp++){
    const v = N - 1 - disp;
    displayList.rows.push({
      vtrack: v,
      top: vtrackTop(v),
      height: vtrackH(v),
      visible: videoTrackVisible(v)
    });
  }

  const vw = viewportW();
  const t0 = State.viewStart;
  const t1 = State.viewStart + vw / State.pxPerSec;

  for(const c of State.clips){
    const s = c.offset, e = Seq.clipEnd(c);
    if(e < t0 || s > t1) continue;
    const v = c.vtrack || 0;
    
    displayList.clips.push({
      id: c.id,
      vtrack: v,
      active: c.id === Media.activeClipId,
      selected: isClipSel(c.id),
      locked: Boolean(c.locked || State.videoTracks[v]?.locked),
      x: timeToX(s),
      w: timeToX(e) - timeToX(s),
      trimmed: c.in > 0.01 || c.out < Seq.sourceDuration(c) - 0.01,
      hasFade: c.fadeIn > 0 || c.fadeOut > 0,
      isImg: c.type === 'image',
      frozen:Seq.isFrozen(c),
      speed: c.speed,
      reverse: !!c.reverse,
      hasAudioLimiter: Boolean(c.hasAudioLimiter),
      audioNormalizing: Boolean(c.audioNormalizing),
      name: c.name,
      escapedName: escapeHTML(c.name || ''),
      trackName: State.videoTracks[v]?.name || ('視訊軌 V' + (v+1)),
      timeRangeStr: secToEncore(s, State.fps, State.dropFrame) + ' → ' + secToEncore(e, State.fps, State.dropFrame),
      inStr: Number(c.in).toFixed(2),
      outStr: Number(c.out).toFixed(2),
      durStr: Seq.sourceDuration(c).toFixed(2),
      sceneCutOffsetsPx: State.sceneCutGuides
        ? clipTimelineSceneCuts(c)
            .filter(ct => ct >= Math.max(s, t0) - 0.01 && ct <= Math.min(e, t1) + 0.01)
            .map(ct => Math.round((timeToX(ct) - timeToX(s)) * 10) / 10)
        : [],
    });
  }
  paintClipBlocks(tlVtracks, displayList);
  emit('scenecuts:panelRefresh');
}
const waveformPeakMaxCache = new WeakMap();
function waveformPeakMax(pk, live = false){
  if(!pk?.length) return 0;
  if(!live && waveformPeakMaxCache.has(pk)) return waveformPeakMaxCache.get(pk);
  let maxAbs = 0;
  const len = pk.length;
  // 超過 200 萬點時以均勻步進抽樣，維持重繪 O(1) 體驗同時不漏掉峰值。
  const stride = len > 2000000 ? Math.max(2, Math.floor(len / 1000000) * 2) : 2;
  for(let i = 0; i < len; i += stride){
    const a = Math.abs(pk[i]);
    const b = i + 1 < len ? Math.abs(pk[i + 1]) : 0;
    if(a > maxAbs) maxAbs = a;
    if(b > maxAbs) maxAbs = b;
  }
  if(!live) waveformPeakMaxCache.set(pk, maxAbs);
  return maxAbs;
}
/* 音波視覺顯示倍率：純畫面放大，絕不改變混音、監聽或匯出音量。
   'auto' 模式依該段素材峰值將波峰拉至約 96% 軌道半高（最高 32× / +30 dB），不放大純靜音底噪也不縮小正常音量素材。 */
export function resolveWaveformDisplayGain(pk, mode = State.waveGain, { live = false } = {}){
  const normalized = normalizeWaveGain(mode);
  if(normalized === 'auto'){
    const maxAbs = waveformPeakMax(pk, live);
    if(!(maxAbs > 0.0005)) return 1;
    return clamp(0.40 / maxAbs, 1, 32);
  }
  return normalized;
}
export function refreshWaveGainUI(){
  const sel = $('waveGainSel');
  if(!sel) return;
  const val = String(normalizeWaveGain(State.waveGain));
  if(sel.value !== val) sel.value = val;
  sel.classList.toggle('is-boosted', val !== '1');
}
export function setWaveGain(value, { persist = true } = {}){
  const next = normalizeWaveGain(value);
  State.waveGain = next;
  refreshWaveGainUI();
  if(persist) saveConfig();
  drawTimeline();
}
export function stepWaveGain(delta){
  const cur = normalizeWaveGain(State.waveGain);
  let idx = WAVE_GAIN_PRESETS.indexOf(cur);
  if(idx < 0) idx = 0;
  const nextIdx = clamp(idx + (delta > 0 ? 1 : -1), 0, WAVE_GAIN_PRESETS.length - 1);
  if(nextIdx !== idx) setWaveGain(WAVE_GAIN_PRESETS[nextIdx]);
}
/* 在片段區塊內畫該段音波：畫布覆蓋片段的【可視範圍】，x0abs＝畫布左緣的絕對時間軸 px；
   逐畫布像素以 xToTime 反推來源時間 → 取 peaks（縮放時畫布寬≤視窗，不會超過 canvas 上限）。 */
let _waveTimeScratch = null;
function _drawClipWave(cv, c, pk, cvw, Hpx, x0abs, external=false){
  const hasLimiter = !!(c.hasAudioLimiter || c.asset?.hasAudioLimiter);
  const res = Wave.resolution, n = pk.length / 2;
  const gain = resolveWaveformDisplayGain(pk, State.waveGain, { live: Wave.live && pk === Wave.peaks });
  if(!_waveTimeScratch || _waveTimeScratch.length < cvw + 1) _waveTimeScratch = new Float64Array(cvw + 1);
  const timeToXMap = _waveTimeScratch;
  for (let cx = 0; cx <= cvw; cx++) {
    const timelineTime=xToTime(x0abs + cx);
    timeToXMap[cx] = external ? externalSourceTime(c,timelineTime) : Seq.toSource(timelineTime,c);
  }
  
  const displayList = {
    Hpx, cvw, res, n, pk, 
    startIn: c.in, startOffset: c.offset, x0abs,
    dpr: timelineCanvasDpr(),
    timeToXMap,
    hasLimiter,
    gain
  };
  paintClipWave(cv.getContext('2d'), displayList);
}
/* ===== 專案音訊 bus（來源路由＋時間軸） ==================================
   clip.audioSourceId 是可儲存的來源識別；audioSrc 是舊版即時播放識別，兩者並存時以前者為準。
   sourceMaps[sourceId].channels 的每一筆可將一個來源聲道送到多個 bus。 */
function clipAudioSourceId(c){
  if(!c) return null;
  return c.audioSourceId || c.audioSrc || (c.primary ? 'video' : ('clip:'+c.id));
}
/* audioSourceId 是專案檔中穩定的配線 ID，audioSrc 才是目前播放器內
   Media.tracks 使用的 source ID。時間軸上的喇叭需要操作後者；遇到舊專案或
   尚在載入中的來源時，依序嘗試所有合理的 runtime ID，避免按鈕變成裝飾。 */
function runtimeAudioSourceId(source,fallbackSourceId=null){
  const candidates=[
    source?.audioSrc,
    source?.source,
    source?.primary ? 'video' : null,
    source?.id && !String(source.id).startsWith('external:') ? ('clip:'+source.id) : null,
    fallbackSourceId
  ].filter((id,index,list)=>typeof id==='string'&&id&&list.indexOf(id)===index);
  if(typeof Media?.sourceChannels==='function'){
    for(const id of candidates){
      try{ if(Media.sourceChannels(id).length) return id; }catch(_){}
    }
  }
  return candidates[0]||null;
}
function timelineSourceMuted(source,external,fallbackSourceId=null){
  if(external) return source?.enabled===false;
  if(source?.muted) return true;
  const runtimeId=runtimeAudioSourceId(source,fallbackSourceId);
  try{ return !!(runtimeId&&typeof Media?.sourceMuted==='function'&&Media.sourceMuted(runtimeId)); }
  catch(_){ return false; }
}
function isGroupAllSourcesMuted(entries){
  const sources=[...new Set((entries||[]).map(e=>e?.source).filter(Boolean))];
  if(!sources.length) return false;
  return sources.every(src=>timelineSourceMuted(src, src.kind==='external-audio', clipAudioSourceId(src)));
}
function unmuteGroupFeedingSources(entries){
  const sources=[...new Set((entries||[]).map(e=>e?.source).filter(Boolean))];
  let changed=false;
  for(const src of sources){
    const isExt=src.kind==='external-audio';
    const sid=clipAudioSourceId(src);
    if(!timelineSourceMuted(src, isExt, sid)) continue;
    if(isExt){
      Media.toggleExternalAudioEnabled?.(src.id, true);
      changed=true;
    }else{
      const runtimeId=runtimeAudioSourceId(src, sid);
      let channels=[];
      try{ channels=(runtimeId && typeof Media?.sourceChannels==='function') ? Media.sourceChannels(runtimeId) : []; }catch(_){}
      if(runtimeId && channels.length && typeof Media?.toggleSourceMute==='function'){
        if(Media.sourceMuted(runtimeId)) Media.toggleSourceMute(runtimeId);
        changed=true;
      }else{
        for(const c of State.clips||[]){
          if(clipAudioSourceId(c)===sid && c.muted){ c.muted=false; changed=true; }
        }
        Media.applyGains?.();
      }
    }
  }
  return changed;
}
function openAudioRoutingForSource(source){
  if(!source) return;
  const isExternal=source.kind==='external-audio';
  const detail={
    ...(isExternal?{}:{clipId:source.id}),
    audioSourceId:clipAudioSourceId(source),
    audioSrc:source.audioSrc||null
  };
  const routing=typeof window!=='undefined' ? window.AudioRouting : null;
  if(routing){
    if(isExternal && typeof routing.openForSource==='function'){
      routing.openForSource(detail.audioSourceId); return;
    }
    if(!isExternal && typeof routing.openForClip==='function'){
      routing.openForClip(source.id); return;
    }
  }
  if(typeof window!=='undefined' && typeof window.CustomEvent==='function'){
    window.dispatchEvent(new CustomEvent('audio-routing:open',{detail}));
  }
}
function openAudioRoutingForClip(c){ openAudioRoutingForSource(c); }
function externalAudioTimelineEntries(){
  const assets=Media.externalAudio?.list?.() || [];
  // 靜音只影響預覽／輸出，不能把素材從剪輯時間軸藏掉；否則使用者無法再開回來。
  return assets.filter(asset=>asset).map(asset=>{
    const range=assetRange(asset);
    return {source:asset,start:range.offset,end:range.offset+range.length,external:true};
  }).filter(entry=>entry.end>entry.start);
}
function audioTimelineEntries(){
  return [
    // 已解除影音連結的影片只保留畫面；它的聲音已成為可獨立編輯的 external audio block。
    ...State.clips.filter(clip=>!clip.audioDetached && !Seq.isStill(clip)).map(clip=>({source:clip,start:clip.offset,end:Seq.clipEnd(clip),external:false})),
    ...externalAudioTimelineEntries()
  ];
}
function audioSourceLanes(entries=audioTimelineEntries()){
  const lanes=new Map();
  let orderCounter=0;
  for(const entry of entries){
    const source=entry.source;
    const sourceId=clipAudioSourceId(source);
    if(!sourceId) continue;
    // 一個外部音檔被切開後，為了能讓兩段同時播放，runtime 會給每段獨立的
    // audioSourceId／AudioElement；但在剪輯介面上它們仍應留在同一條「素材列」。
    // timelineLaneId 只影響顯示分列，不影響來源聲道路由或輸出。
    const laneId=entry.external && source.timelineLaneId ? String(source.timelineLaneId) : sourceId;
    let lane=lanes.get(laneId);
    if(!lane){
      lane={
        laneId,
        sourceId,
        source,
        height: source.height,
        external:!!entry.external,
        label:source.name||(entry.external?'外部音檔':'影音素材'),
        order: orderCounter++,
        entries:[]
      };
      lanes.set(laneId,lane);
    }
    lane.entries.push(entry);
  }
  return [...lanes.values()].sort((a,b)=>a.order-b.order);
}
function sourceWaveFallback(source,external){
  if(source?.peaks) return source.peaks;
  if(!external&&(source?.primary||source?.audioSrc==='video'||source?.audioSourceId==='video')) return Wave.peaks||null;
  return null;
}
function sourceWaveDetail(source,external){
  const fallback=sourceWaveFallback(source,external);
  if(typeof Wave.getSourceWaveform==='function') return Wave.getSourceWaveform(source,fallback);
  return {peaks:fallback,selection:'mix',fallback:false};
}
/* 外部音檔是可獨立剪輯的素材。selectedAudioClipId 只保存 runtime 選取狀態，
   不與影片 clip / 字幕選取混用，讓 Delete 與右鍵操作可明確知道目標。 */
let _ignoreAudioClickUntil=0;
export function selectExternalAudioClip(assetId,{seek=false,redraw=true}={}){
  if(!assetId) return;
  const asset=Media.externalAudio?.get?.(assetId) || null;
  if(!asset || asset.locked) return;
  setSelection({ kind:'audio', ids:assetId });
  refreshSelectionUI();
  if(asset) focusTrackKind('audio', asset.audioSourceId || asset.audioSrc || asset.id);
  refreshTrackGutterActive();
  const label=asset?.name||'音訊素材';
  const status=$('stSel'); if(status) status.textContent='已選音訊：'+label;
  if(seek&&asset) Media.seek(Math.max(0,Number(asset.offset)||0));
  if(redraw) drawTimeline();
}
function runExternalAudioAction(method,args=[],{clearSelection=false}={}){
  const fn=Media?.[method];
  if(typeof fn!=='function'){
    showToast('音訊素材編輯功能尚未準備完成');
    return false;
  }
  let result;
  try{ result=fn.apply(Media,args); }
  catch(err){ console.warn('external audio '+method+':',err); showToast('無法更新音訊素材'); return false; }
  Promise.resolve(result).then(value=>{
    if(value===false||value==null){ drawTimeline(); return; }
    if(clearSelection) deselect('audio');
    drawTimeline();
    emit('render:videoSub'); emit('mpv:refreshSubs');
  }).catch(err=>{
    console.warn('external audio '+method+':',err);
    showToast('無法更新音訊素材');
  });
  return true;
}
function seekLockedMediaAtClientX(clientX){
  const rect=tlLayer.getBoundingClientRect();
  requestPointerSeek(xToTime(clientX-rect.left));
  updatePlayhead();
  emit('render:videoSub');
}
function beginLockedMediaScrub(ev){
  if(drag) cancelTimelineDrag();
  seekLockedMediaAtClientX(ev.clientX);
  drag={
    mode:'scrub',
    snaps:[],
    gesture:beginRendererGesture('scrub',{context:{
      startPoint:{x:ev.clientX,y:ev.clientY},
      modifiers:{alt:ev.altKey,ctrl:ev.ctrlKey||ev.metaKey,shift:ev.shiftKey},
    }}),
  };
  ev.preventDefault();
  ev.stopPropagation();
}
function beginExternalAudioDrag(ev,asset,entry,block){
  if(ev.button!==0 || ev.target.closest('button')) return;
  if(drag) cancelTimelineDrag();
  const assetId=asset?.id||asset?.audioSourceId||asset?.audioSrc;
  if(!assetId) return;
  const mode=ev.target.classList.contains('edge')
    ? (ev.target.classList.contains('l')?'audio-l':'audio-r') : 'audio-move';
  selectExternalAudioClip(assetId,{redraw:false});
  const escapedId=typeof CSS!=='undefined'&&CSS.escape?CSS.escape(String(assetId)):String(assetId).replace(/"/g,'\\"');
  const audioEls=tlAtracks?[...tlAtracks.querySelectorAll(`.external-audio-block[data-audio-asset-id="${escapedId}"]`)]:[];
  if(!audioEls.includes(block)) audioEls.push(block);
  for(const el of audioEls) el.classList.add('selected');
  const range=assetRange(asset);
  drag={
    mode, audioAssetId:assetId, audioEl:block, audioEls,
    pointerId:block._audioPointerId,
    startX:ev.clientX,startY:ev.clientY,startScroll:tlScroll.scrollLeft,
    os:entry.start,oin:range.in,oout:range.out,duration:range.duration,speed:range.speed,reverse:range.reverse,
    preview:{offset:entry.start,in:range.in,out:range.out},
    snaps:snapTargets(new Set()),
    gesture:beginRendererGesture(mode,{context:{
      startPoint:{x:ev.clientX,y:ev.clientY},
      modifiers:{alt:ev.altKey,ctrl:ev.ctrlKey||ev.metaKey,shift:ev.shiftKey},
    }}),
  };
  jklReset();
  ev.preventDefault(); ev.stopPropagation();
}
const provisionalPainted=new WeakMap();
function paintProvisionalRow(el,preview){
  const cv=el.firstChild,width=Math.max(1,Math.round(viewportW())),height=PROVISIONAL_WAVE_HEIGHT-6;
  const gainKey=String(normalizeWaveGain(State.waveGain));
  const prev=provisionalPainted.get(cv);
  if(prev && prev.peaks===preview.peaks && prev.gainKey===gainKey)return;
  const dpr = timelineCanvasDpr();
  cv.width=Math.max(1,Math.round(width*dpr));cv.height=Math.round(height*dpr);
  cv.style.width=width+'px';cv.style.height=height+'px';
  _drawClipWave(cv,{in:0,out:preview.duration,offset:0,speed:1},preview.peaks,width,height,0);
  provisionalPainted.set(cv,{peaks:preview.peaks,gainKey});
}
function makeProvisionalRow(preview,gutter=false){
  const el=document.createElement('div');
  el.className=gutter?'agtrack provisional-source-wave-label':'audio-project-row provisional-source-wave';
  el.style.height=PROVISIONAL_WAVE_HEIGHT+'px';
  if(gutter){
    el.textContent='來源時間波形（準備中）';el.title=preview.name+'：來源時間，尚未可播放';
  }else{
    el.title='來源時間波形，素材尚未準備好播放';el.setAttribute('aria-label',el.title);
    el.appendChild(document.createElement('canvas'));paintProvisionalRow(el,preview);
  }
  for(const type of ['mousedown','click','contextmenu'])el.addEventListener(type,event=>{event.preventDefault();event.stopPropagation();});
  return el;
}
function syncProvisionalWave(){
  const preview=getProvisionalSourceWaveform(),row=tlAtracks.querySelector('.provisional-source-wave');
  const gutter=$('tlGutterAtracks'),label=gutter?.querySelector('.provisional-source-wave-label');
  if(!preview&&!row&&!label)return;
  if(preview&&row&&(!gutter||label)){
    paintProvisionalRow(row,preview);
    if(label)label.title=preview.name+'：來源時間，尚未可播放';
    return;
  }
  let content=tlAtracks.querySelector('.audio-project-content');
  if(preview){
    if(!content){content=document.createElement('div');content.className='audio-project-content';tlAtracks.appendChild(content);}
    if(!row)content.appendChild(makeProvisionalRow(preview));
    if(!label)gutter?.appendChild(makeProvisionalRow(preview,true));
  }else{row?.remove();label?.remove();}
  if(content)content.style.height=audioRowsHeight()+'px';
  layoutAudioLanes(vtracksHeight());
}
function paintClipEffect(block,source){
  const running=source.audioNormalizing?source:source.asset?.audioNormalizing?source.asset:null;
  const applied=source.hasAudioLimiter?source:source.asset?.hasAudioLimiter?source.asset:null;
  block.classList.toggle('is-normalizing',!!running);
  block.classList.toggle('has-limiter',!!applied&&!running);
  let badge=block.querySelector('.audio-clip-fx-badge');
  let bar=block.querySelector('.audio-clip-progress-bar');
  if(!running){bar?.remove();bar=null;}
  if(!running&&!applied){badge?.remove();return;}
  if(!badge){
    badge=document.createElement('span');badge.className='audio-clip-fx-badge';
    block.querySelector('.audio-clip-label').after(badge);
  }
  badge.classList.toggle('processing',!!running);
  if(running){
    const pct=Number.isFinite(running.audioNormalizeProgress)?Math.round(running.audioNormalizeProgress):null;
    const text=(running.audioNormalizeLabel||'運算中')+(pct==null?'':' '+pct+'%');
    if(badge.textContent!==text)badge.textContent=text;
    badge.title='音訊平衡 · '+text;
    if(!bar){bar=document.createElement('div');bar.className='audio-clip-progress-bar';block.appendChild(bar);}
    bar.style.width=(pct??0)+'%';
  }else{
    const label=applied.audioLimiterLabel||'平衡化';
    badge.textContent='🎚 濾鏡 '+label;
    const spec=applied.audioLimiterSpec;
    badge.title=spec
      ? (spec.isTruePeak!==false
        ? `已套用音訊平衡 · 峰值上限 ${spec.max??-6} dBTP · 目標響度 ${spec.min??-12} LUFS`
        : `已套用音訊平衡 · 峰值上限 ${spec.max??-6} dBFS · 增益計算基準 ${spec.min??-12} dB`)
      : '已套用音訊平衡 · '+label;
  }
}

function renderAudioTrackRows(){
  if(!tlAtracks) return;
  ownsWaveRows=Project.captureWorkspaceOwnership();
  clipWavePainters.length=0;
  clipEffectPainters.length=0;
  const rows=audioRowLayout();
  const oldScroll=tlAtracks.scrollTop;
  tlAtracks.innerHTML='';
  if(!rows.length) return;


  const content=document.createElement('div');
  content.className='audio-project-content';
  content.style.height=audioRowsHeight()+'px';
  tlAtracks.appendChild(content);

  const vw=viewportW(), t0=State.viewStart, t1=State.viewStart+vw/State.pxPerSec;
  for(const row of rows){
    if(row.provisional){
      content.appendChild(makeProvisionalRow(row.preview));continue;
    }
    if(row.kind==='audio-lang-group'){
      const langLane=document.createElement('div');
      langLane.className='tl-audlang-lane'+(row.collapsed?' is-collapsed':'')+(row.muted?' is-muted':'');
      langLane.style.height=row.h+'px';
      langLane.style.setProperty('--audlang-color',row.color||'#38bdf8');
      langLane.dataset.audioLangGroup=row.langKey;
      if(row.collapsed){
        const unit = row.scope==='source-lanes' ? '來源' : '組';
        langLane.innerHTML=`<span class="tl-audlang-lane-summary">${escapeHTML(row.label)} · ${row.groupCount} ${unit}已摺疊（${row.channelCount} 軌）</span>`;
      }else if(row.visibleGroupCount===0 && row.hiddenGroupCount>0){
        const unit = row.scope==='source-lanes' ? '來源' : '組';
        const reason = row.onlyMonitored ? '目前未監聽此語言' : '已全部隱藏';
        langLane.innerHTML=`<span class="tl-audlang-lane-summary">${escapeHTML(row.label)} · ${row.groupCount} ${unit}（${reason}，點左側可恢復顯示，不影響配線與匯出）</span>`;
      }
      content.appendChild(langLane);
      continue;
    }
    if(row.kind==='channel'){
      const chRow=document.createElement('div');
      chRow.className='audio-project-row audio-channel-row '+(row.parentKind==='group'?'is-project-channel':'is-source-channel');
      chRow.style.height=row.h+'px';
      if(row.sourceId) chRow.dataset.audioSourceId=row.sourceId;
      if(row.busId) chRow.dataset.audioBusId=row.busId;
      chRow.dataset.channelKey=row.channelKey;
      content.appendChild(chRow);
      for(const entry of row.entries){
        const c=entry.source, s=entry.start, e=entry.end;
        if(e<t0||s>t1) continue;
        const x1=timeToX(s), x2=timeToX(e);
        const block=document.createElement('div');
        block.className='audio-channel-block';
        block.style.left=x1+'px'; block.style.width=Math.max(6,x2-x1)+'px';
        const vx0=Math.max(0,x1), cvw=Math.round(Math.min(vw,x2)-vx0), Hpx=Math.max(8,row.h-4);
        let prevPeaks=null, prevGainKey=null, cv=null, statusEl=null;
        const paintChWave=()=>{
          let info={peaks:null};
          if(row.parentKind==='group' && Array.isArray(entry.channelMatches) && entry.channelMatches.length){
            info=entry.channelMatches.length===1
              ? (Wave.getSourceChannelWaveform?.(c,entry.channelMatches[0].sourceStream,entry.channelMatches[0].sourceChannel,{load:true})||{peaks:null})
              : (Wave.getSourceGroupWaveform?.(c,entry.channelMatches,{load:true})||{peaks:null});
          }else{
            info=Wave.getSourceChannelWaveform?.(c,row.sourceStream,row.sourceChannel,{load:true})||{peaks:null};
          }
          const peak=info.peaks;
          const gainKey=String(normalizeWaveGain(State.waveGain));
          if(peak===prevPeaks&&gainKey===prevGainKey) return;
          prevPeaks=peak; prevGainKey=gainKey;
          if(!peak?.length||cvw<1){
            cv?.remove(); cv=null;
            if(info.loading&&!statusEl){
              statusEl=document.createElement('span');
              statusEl.className='audio-channel-loading';
              statusEl.textContent=Number.isFinite(info.progress)?`載入波形 ${info.progress}%`:'載入聲道波形…';
              block.appendChild(statusEl);
            }else if(!info.loading&&statusEl){ statusEl.remove(); statusEl=null; }
            return;
          }
          if(statusEl){ statusEl.remove(); statusEl=null; }
          if(!cv){
            cv=document.createElement('canvas'); cv.className='audio-clip-wave';
            cv.style.left=(vx0-x1)+'px'; cv.style.width=cvw+'px';
            cv.height=Math.max(1,Math.round(Hpx*timelineCanvasDpr()));
            block.prepend(cv);
          }
          cv.width=Math.max(1,Math.round(cvw*timelineCanvasDpr()));
          _drawClipWave(cv,c,peak,cvw,Hpx,vx0,entry.external);
        };
        clipWavePainters.push(paintChWave); paintChWave();
        chRow.appendChild(block);
      }
      continue;
    }
    const isGroupRow=row.kind==='group' || row.kind==='source-group';
    const {sourceId,h}=row;
    const rowEl=document.createElement('div');
    const rowBuses=isGroupRow ? (row.busIds||[]).map(id=>(State.audioProject?.buses||[]).find(b=>String(b.id)===String(id))).filter(Boolean) : [];
    const groupRowMuted=isGroupRow && (!!row.group?.muted || (rowBuses.length>0 && rowBuses.every(b=>!!b.muted)) || isGroupAllSourcesMuted(row.entries));
    const groupDimmed=row.kind==='group' && !row.isMonitored && !row.group?.solo;
    const isProjectGroupRow=row.kind==='group';
    const rowToneClass=isProjectGroupRow?' is-project-group':(isGroupRow?' is-source-group':' is-source-audio');
    rowEl.className='audio-project-row'
      +(isGroupRow?' audio-group-row':'')
      +rowToneClass
      +(row.source?.locked?' locked':'')
      +(groupRowMuted?' group-muted':'')
      +(groupDimmed?' monitor-dimmed':'');
    rowEl.style.height=h+'px';
    if(row.laneId) rowEl.dataset.audioLaneId=row.laneId;
    if(row.langKey) rowEl.dataset.audioLangKey=row.langKey;
    if(isGroupRow){
      rowEl.style.setProperty('--grp-color', row.langColor||'#38bdf8');
      rowEl.dataset.audioTrackKind=row.kind;
      rowEl.dataset.audioGroupId=row.groupId||'';
      rowEl.dataset.audioGroupName=row.groupName||'';
    }
    if(sourceId) rowEl.dataset.audioSourceId=sourceId;
    rowEl.dataset.audioWaveSourceIds=JSON.stringify([...new Set(row.entries.map(entry=>clipAudioSourceId(entry.source)).filter(Boolean))]);
    rowEl.dataset.audioKind=row.external?'external':'clip';
    rowEl.dataset.audioAssetId=row.external?(row.source?.id||row.source?.audioSourceId||row.source?.audioSrc||''):'';
    rowEl.dataset.clipId=row.external?'':(row.source?.id||'');
    rowEl.dataset.audioSrc=row.source?.audioSrc||'';
    rowEl.dataset.audioSourceName=row.label||row.source?.name||'';
    content.appendChild(rowEl);
    if(isGroupRow && !row.entries.length){
      const emptyHint=document.createElement('span');
      emptyHint.className='audio-group-empty-hint';
      emptyHint.textContent=`${row.groupName}${row.rangeText?` (${row.rangeText})`:''} · 尚無對應素材（點左側「配置」或素材「配置」將聲道接入）`;
      rowEl.appendChild(emptyHint);
      continue;
    }
    for(const entry of row.entries){
      const c=entry.source;
      const {external}=entry;
      const entrySourceId=clipAudioSourceId(c)||sourceId;
      const s=entry.start, e=entry.end;
      if(e<t0||s>t1) continue;
      const x1=timeToX(s), x2=timeToX(e);
      const muted=groupRowMuted || timelineSourceMuted(c,external,entrySourceId);
      const externalSelected=external&&State.selectedAudioClipId===c.id;
      const block=document.createElement('div');
      const isLocked=!!c.locked;
      block.className='audio-clip-block'+(isGroupRow?' audio-group-clip-block':'')+(external?' external-audio-block':'')+(!external&&isClipSel(c.id)?' selected':'')+(external&&(externalSelected||Media.activeSource===c.audioSrc)?' selected':'')+(muted?' muted':'')+(isLocked?' locked':'');
      block.style.left=x1+'px'; block.style.width=Math.max(6,x2-x1)+'px';
      block.dataset.clipId=c.id||'';
      block.dataset.audioAssetId=external?(c.id||c.audioSourceId||c.audioSrc||''):'';
      block.dataset.audioSourceId=entrySourceId||'';
      block.dataset.audioSrc=c.audioSrc||'';
      block.dataset.audioKind=external?'external':'clip';
      block.dataset.audioStart=String(s);
      block.dataset.audioEnd=String(e);
      block.dataset.audioEnabled=String(!muted);
      block.dataset.audioSourceName=c.name||row.label||'';
      if(isGroupRow){
        block.dataset.audioGroupId=row.groupId||'';
        block.dataset.audioGroupName=row.groupName||'';
      }
      const clipLabelText=isGroupRow
        ? `${c.name||''}${c.name&&row.groupName?' · ':''}${row.groupName||''}`
        : (c.name||'');
      block.innerHTML=`${external?'<div class="edge l" title="修剪音訊開頭"></div>':''}<span class="audio-clip-label">${escapeHTML(clipLabelText)}</span>${external?'<div class="edge r" title="修剪音訊結尾"></div>':''}`;
      const effectSource=external?Media.externalAudio?.find?.(c.id)||c:c;
      const paintEffect=()=>paintClipEffect(block,effectSource);
      clipEffectPainters.push(paintEffect);paintEffect();
      const vx0=Math.max(0,x1),cvw=Math.round(Math.min(vw,x2)-vx0),Hpx=Math.max(10,h-6);
      let previousPeaks=null,previousGainKey=null,cv=null;
      const paintWave=()=>{
        let peak=null, selection='mix';
        if(isGroupRow && Array.isArray(entry.groupChannels) && entry.groupChannels.length){
          const grpWave=Wave.getSourceGroupWaveform?.(c, entry.groupChannels, { load:false });
          if(grpWave?.peaks?.length){
            peak=grpWave.peaks;
            selection=`group:${row.groupId||''}`;
          }
        }
        if(!peak?.length){
          const wave=sourceWaveDetail(c,external);
          selection=wave.selection||'mix';
          peak=wave.peaks;
        }
        if(block.dataset.waveSelection!==selection)block.dataset.waveSelection=selection;
        const gainKey=String(normalizeWaveGain(State.waveGain));
        if(peak===previousPeaks && gainKey===previousGainKey && !(Wave.live&&peak===Wave.peaks))return;
        previousPeaks=peak;
        previousGainKey=gainKey;
        if(!peak?.length||cvw<1){cv?.remove();cv=null;return;}
        if(!cv){
          cv=document.createElement('canvas');cv.className='audio-clip-wave';
          cv.style.left=(vx0-x1)+'px';cv.style.width=cvw+'px';
          cv.height=Math.max(1,Math.round(Hpx*timelineCanvasDpr()));block.prepend(cv);
        }
        cv.width=Math.max(1,Math.round(cvw*timelineCanvasDpr())); // reset the previous bitmap
        _drawClipWave(cv,c,peak,cvw,Hpx,vx0,external);
      };
      clipWavePainters.push(paintWave);paintWave();
      // 音檔拖到區塊外（甚至快速移過其他 DOM）時仍保有事件目標，避免拖曳中途失效。
      if(external){
        block.addEventListener('pointerdown',ev=>{
          if(ev.button!==0||ev.target.closest('button')) return;
          if(c.locked) return;
          try{ block.setPointerCapture(ev.pointerId); block._audioPointerId=ev.pointerId; }catch(_){}
        });
      }
      block.addEventListener('mousedown',ev=>{
        if(c.locked){
          beginLockedMediaScrub(ev);
          return;
        }
        if(external){ beginExternalAudioDrag(ev,c,entry,block); return; }
        if(ev.button!==0) return;
        const clip = Seq.byId(c.id);
        if(clip){
          startVideoClipPointerDown(ev, clip, null);
          ev.stopPropagation();
          return;
        }
        ev.stopPropagation();
      });
      block.addEventListener('click',ev=>{
        if(performance.now()<_ignoreAudioClickUntil) return;
        ev.preventDefault();
        if(c.locked){ ev.stopPropagation(); return; }
        if(external) selectExternalAudioClip(c.id);
      });
      rowEl.appendChild(block);
    }
  }
  tlAtracks.scrollTop=oldScroll;
}
/* 由 tlVtracks 內的 y 座標推算滑鼠所在的 vtrack（由上而下逐列量測，支援各軌不同高度） */
function clipTrackFromY(clientY){
  if(!tlVtracks) return 0;
  const rect=tlVtracks.getBoundingClientRect();
  const N=vtrackCount();
  let y=clientY-rect.top; if(y<0)y=0;
  let acc=0;
  for(let disp=0; disp<N; disp++){ const v=N-1-disp; const h=vtrackH(v); if(y<acc+h) return v; acc+=h; }
  return 0; // 落在最底層
}

/* 視訊軌列頭：只處理影像軌的可見、鎖定與排序；音訊 M/S/音量已移到中間的專案 bus 區。 */
function renderVtrackGutter(){
  const gut=$('tlGutterVtracks'); if(!gut) return;
  syncTimelineTrackFilterButtons();
  if(!Seq.active() || State.vtracksCollapsed || currentTrackFilter() !== 'all') { gut.innerHTML=''; gut.style.display = 'none'; return; }
  const activeEditRow=[...gut.children].find(el=>el._trackMeta && el.querySelector('.gname')?.contentEditable==='true')||null;
  let keptActiveEdit=false;
  for(const ch of [...gut.children]){ if(ch!==activeEditRow) ch.remove(); }
  gut.style.display = 'block';
  const N=vtrackCount();
  for(let disp=0; disp<N; disp++){
    const v=N-1-disp;
    const meta=State.videoTracks[v]||(State.videoTracks[v]={name:'視訊軌 '+(v+1),visible:true,locked:false});
    const update=(field,value)=>updateTimelineTrack({kind:'video',index:State.videoTracks.indexOf(meta),expectedTarget:meta,field,value});
    const vis=videoTrackVisible(v);
    if(activeEditRow && activeEditRow._trackMeta===meta){
      keptActiveEdit=true;
      activeEditRow.className='vgtrack'+(vis?'':' hidden-tk')+(State.activeTrackKind==='video'&&v===State.activeVtrack?' tl-active':'');
      activeEditRow.style.height=vtrackH(v)+'px';
      activeEditRow.dataset.vtrack=v;
      const vlabel=activeEditRow.querySelector('.vlabel');
      if(vlabel) vlabel.textContent='V'+(v+1);
      continue;
    }
    const g=document.createElement('div');
    g._trackMeta=meta;
    g.className='vgtrack'+(vis?'':' hidden-tk')+(State.activeTrackKind==='video'&&v===State.activeVtrack?' tl-active':''); g.style.height=vtrackH(v)+'px'; g.dataset.vtrack=v;
    const isLocked = !!meta.locked;
    const lockBtn = `<button class="glock${isLocked?' locked':''}" title="${isLocked?'解鎖此軌':'鎖定此軌（禁止移動／修剪／切割／選取片段）'}">${isLocked?'🔒':'🔓'}</button>`;
    g.innerHTML=`<div class="vgrow1">`+
        `<span class="vlabel">V${v+1}</span>`+
        `<button class="eye" title="顯示/隱藏此軌（預覽）">${vis?'👁':'🚫'}</button>`+
        `<span class="gname" contenteditable="false" spellcheck="false" title="${escapeHTML(meta.name)}">${escapeHTML(meta.name)}</span>`+
        `<button class="gadd" title="在上方新增軌">＋</button>`+
        `<button class="gdel" title="刪除此軌">✕</button>`+
        lockBtn+
      `</div>`;
    const nm=g.querySelector('.gname');
    g.addEventListener('click', e => {
      if (e.target.closest('.eye,.glock,.gdel,.gadd') || nm?.contentEditable === 'true') return;
      const curV = State.videoTracks.indexOf(meta);
      if (curV < 0) return;
      const alreadyActiveEmpty = State.activeTrackKind === 'video' && State.activeVtrack === curV
        && !State.selectedClipId && !State.selectedIds.length && !State.selectedAudioClipId;
      setSelection({ kind: 'video', ids: [] });
      focusTrackKind('video', curV);
      refreshTrackGutterActive();
      if (!alreadyActiveEmpty) {
        refreshSelectionUI();
        renderClipBlocks();
        renderAudioTrackRows();
      }
      const stSel = $('stSel'); if (stSel) stSel.textContent = '已切換至視訊軌：' + (meta.name || ('視訊軌 ' + (curV + 1)));
    });
    g.querySelector('.eye').onclick=(e)=>{
      e.stopPropagation();
      update('visible',meta.visible===false);
    };
    nm.addEventListener('mousedown',e=>{
      if(e.button===0 && e.detail>=2) activateTrackNameEdit(nm,e);
    });
    nm.addEventListener('dblclick',e=>activateTrackNameEdit(nm,e));
    nm.onkeydown=(e)=>{ e.stopPropagation(); if(e.isComposing||e.keyCode===229)return; if(e.key==='Enter'){e.preventDefault();nm.blur();} else if(e.key==='Escape'){e.preventDefault();nm.innerText=meta.name;nm.blur();} };
    nm.onblur=()=>{
      nm.contentEditable='false';
      update('name',nm.innerText);
    };
    g.querySelector('.glock').onclick=(e)=>{
      e.stopPropagation();
      update('locked',!meta.locked);
    };
    g.querySelector('.gadd').onclick=(e)=>{ e.stopPropagation(); const index=State.videoTracks.indexOf(meta);if(index>=0)addVideoTrack(index+1); };
    g.querySelector('.gdel').onclick=(e)=>{ e.stopPropagation(); removeVideoTrack(State.videoTracks.indexOf(meta),meta); };
    const resH=document.createElement('div');
    resH.className='tl-resize-handle';
    resH.addEventListener('mousedown',e=>{
      if(e.button!==0)return;
      e.preventDefault();e.stopPropagation();
      const curV=State.videoTracks.indexOf(meta);
      if(curV<0)return;
      const now=performance.now();
      if(_lastHandleClick.tk==='v'+curV && now-_lastHandleClick.t<400){
        _lastHandleClick={tk:-1,t:0};
        update('height',undefined);
        return;
      }
      _lastHandleClick={tk:'v'+curV,t:now};
      _rowResize={type:'vtrack',tk:curV,startY:e.clientY,startH:vtrackH(curV),
        edit:beginTimelineTrackEdit({kind:'video',index:curV,expectedTarget:meta,field:'height',beginPreview:targets=>History.beginPreview(targets,()=>true,cancelRowResize)})};
      document.addEventListener('mousemove',_onRowResizeMove);
      document.addEventListener('mouseup',_onRowResizeUp,{once:true});
    });
    g.appendChild(resH);
    if(activeEditRow && !keptActiveEdit && activeEditRow.parentNode===gut) gut.insertBefore(g,activeEditRow);
    else gut.appendChild(g);
  }
  if(activeEditRow && !keptActiveEdit) activeEditRow.remove();
}
/* 在指定索引插入一條新視訊軌（idx＝插入位置；原本 vtrack≥idx 的片段整體上移一軌） */
function addVideoTrack(idx){
  idx=clamp(idx==null?State.videoTracks.length:idx, 0, State.videoTracks.length);
  State.videoTracks.splice(idx,0,newVideoTrack());
  for(const c of State.clips){ if((c.vtrack||0)>=idx) c.vtrack=(c.vtrack||0)+1; }
  if(State.activeVtrack>=idx) State.activeVtrack=clamp(State.activeVtrack+1,0,State.videoTracks.length-1);
  Seq.sort(); drawTimeline(); recordHistory('新增視訊軌'); emit('render:videoSub');
}
/* 刪除指定視訊軌（連同其片段）；畫面列至少保留一軌，但主影片素材本身可被刪除。 */
function removeVideoTrack(v,expectedTrack=State.videoTracks[v]){
  if(!expectedTrack || State.videoTracks[v]!==expectedTrack || expectedTrack.locked) return;
  if(State.videoTracks.length<=1){ showToast('至少保留一條視訊軌'); return; }
  const clipsOn=State.clips.filter(c=>(c.vtrack||0)===v);
  if(clipsOn.some(c=>c.locked)){ showToast('此視訊軌包含鎖定素材，無法刪除'); return; }
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const doRemove=()=>{
    if(!ownsWorkspace() || expectedTrack.locked) return false;
    v=State.videoTracks.indexOf(expectedTrack);
    if(v<0 || State.videoTracks.length<=1) return false;
    const current=State.clips.filter(c=>(c.vtrack||0)===v);
    if(current.length!==clipsOn.length || !clipsOn.every(c=>current.includes(c))){showToast('軌道內容已變更，請重新確認刪除');return false;}
    if(current.some(c=>c.locked)){showToast('此視訊軌包含鎖定素材，無法刪除');return false;}
    for(const c of clipsOn) Media.removeClip(c.id);         // removeClip 會處理 Seq 與音軌清理
    for(const c of State.clips){ if((c.vtrack||0)>v) c.vtrack=(c.vtrack||0)-1; } // 上方軌下移一軌
    State.videoTracks.splice(v,1);
    if(!State.videoTracks.length) resetVideoTracks();
    if(State.activeVtrack>v) State.activeVtrack-=1;
    State.activeVtrack=clamp(State.activeVtrack||0,0,Math.max(0,State.videoTracks.length-1));
    Seq.sort(); Seq.recomputeDuration();
    drawTimeline(); recordHistory('刪除視訊軌'); emit('render:videoSub'); emit('mpv:refreshSubs');
    return true;
  };
  if(clipsOn.length){
    const session=openModal(`刪除視訊軌「${escapeHTML(State.videoTracks[v].name)}」`,
      `<p>此視訊軌有 <b>${clipsOn.length}</b> 段影片，刪除後一併移除。確定繼續？</p>`,
      [{label:'取消',act:()=>session.close()},
       {label:'確定刪除',primary:true,danger:true,act:()=>{ if(session.isCurrent() && doRemove()) session.close({committed:true}); }}]);
  } else doRemove();
}

/* 圖片大小與位置（v4.7）：預覽拖曳之外的數值備援。
   ── 之前唯一入口是在預覽畫面拖四角把手，一旦把手抓不到（框畫錯、被播放列蓋住…）
      就完全無法調整。數值輸入不依賴任何命中測試，永遠可用，也方便精確對位。
   ── 單位刻意用「％」：scale 是相對輸出畫框的比例，位置是畫面上的百分比座標，
      與匯出 filtergraph（electron/main.js 圖片分支）同一組語意。 */
/* 大小與位置（圖片與影片共用）。v5.7.0 起影片也適用：
   逐片段幾何在匯出（export-plan.js）、WebCodecs 合成器（decode/player.js）
   三路都已支援，所以這個對話框對影片不再是空的。 */
/* 素材音訊列頭：每個檔案只出現一次；M/S/音量是 project bus 的 mixer 職責。
   右側 block 的右鍵選單切換波形後，這裡同步顯示目前的 MIX / Ch 選擇。 */
function renderAtrackGutter(){
  const gut=$('tlGutterAtracks'); if(!gut) return;
  waveGutterPainters.length=0;
  const rows=audioRowLayout();
  const oldScroll=gut.scrollTop;
  gut.innerHTML='';
  if(!rows.length) return;

  for(const row of rows){
    if(row.provisional){
      gut.appendChild(makeProvisionalRow(row.preview,true));continue;
    }
    if(row.kind==='audio-lang-group'){
      const head=document.createElement('div');
      const hasHidden=row.hiddenGroupCount>0;
      head.className='tl-audlang-head'+(row.collapsed?' is-collapsed':'')+(row.monitored?' is-monitored':'')+(row.muted?' is-muted':'')+(hasHidden?' has-hidden':'')+(row.onlyMonitored?' is-mon-only':'');
      head.style.height=row.h+'px';
      head.style.setProperty('--audlang-color',row.color||'#38bdf8');
      head.dataset.audioLangGroup=row.langKey;
      const countUnit=row.scope==='source-lanes'?'來源':'組';
      const showManualRestoreBtn=hasHidden && (!row.onlyMonitored || row.visibleGroupCount===0);
      const metaText=hasHidden
        ? `${row.visibleGroupCount}/${row.groupCount}${countUnit}·${row.visibleChannelCount}軌`
        : `${row.groupCount}${countUnit}·${row.channelCount}軌`;
      const metaMarkup=showManualRestoreBtn
        ? `<button type="button" class="tl-audlang-restore" aria-label="恢復顯示「${escapeHTML(row.label)}」已隱藏的 ${row.hiddenGroupCount} ${countUnit}音軌" title="目前顯示 ${row.visibleGroupCount}/${row.groupCount} ${countUnit}（已隱藏 ${row.hiddenGroupCount} ${countUnit}，不影響配線與匯出｜點擊恢復全部，右鍵可單獨勾選）">👁 ${row.visibleGroupCount}/${row.groupCount}${countUnit}</button>`
        : `<span class="tl-audlang-meta" title="${hasHidden?`目前只顯示監聽中的 ${row.visibleGroupCount}/${row.groupCount} ${countUnit}（不影響配線與匯出）`:`共 ${row.groupCount} ${countUnit} · ${row.channelCount} 軌`}">${metaText}</span>`;
      const monOnlyMarkup=(row.canFilterMonitored || row.onlyMonitored)
        ? `<button type="button" class="tl-audlang-mon-only${row.onlyMonitored?' on':''}" aria-pressed="${!!row.onlyMonitored}" title="${row.onlyMonitored?`關閉「只看監聽」並顯示「${escapeHTML(row.label)}」全部 ${row.groupCount} ${countUnit}音軌`:`只顯示「${escapeHTML(row.label)}」目前亮燈監聽中（●）的音軌，隱藏其他未監聽音軌（不影響配線與匯出）`}">只看監聽</button>`
        : '';
      head.innerHTML=
        `<button type="button" class="tl-audlang-toggle" title="${row.collapsed?'展開':'摺疊'}「${escapeHTML(row.label)}」音軌分組" aria-expanded="${!row.collapsed}">${row.collapsed?'▸':'▾'}</button>`+
        `<span class="tl-audlang-dot" style="background:${row.color||'#38bdf8'}" aria-hidden="true"></span>`+
        `<span class="tl-audlang-name" title="${escapeHTML(row.label)}（顯示 ${row.visibleGroupCount}/${row.groupCount} ${countUnit} · 右鍵可勾選個別音軌顯示或切換只看監聽）">${escapeHTML(row.label)}</span>`+
        metaMarkup+
        monOnlyMarkup;
      const toggleCollapse=()=>{
        if(!State.audioLanguageCollapsed || typeof State.audioLanguageCollapsed!=='object') State.audioLanguageCollapsed={};
        if(State.audioLanguageCollapsed[row.langKey]) delete State.audioLanguageCollapsed[row.langKey];
        else State.audioLanguageCollapsed[row.langKey]=true;
        drawTimeline();
      };
      head.querySelector('.tl-audlang-toggle').onclick=ev=>{ ev.stopPropagation(); toggleCollapse(); };
      head.querySelector('.tl-audlang-restore')?.addEventListener('click',ev=>{
        ev.preventDefault();
        ev.stopPropagation();
        restoreHiddenAudioLanes(row.langKey, row.label);
      });
      head.querySelector('.tl-audlang-mon-only')?.addEventListener('click',ev=>{
        ev.preventDefault();
        ev.stopPropagation();
        toggleAudioLangOnlyMonitored(row.langKey, row.label);
      });
      head.addEventListener('contextmenu',ev=>{
        ev.preventDefault();
        ev.stopPropagation();
        const menuItems=[
          { heading:true, label:menuLabel('audio-clip', `${row.label}（顯示 ${row.visibleGroupCount}/${row.groupCount} ${countUnit}）`) },
        ];
        if(row.canFilterMonitored || row.onlyMonitored){
          menuItems.push({
            label:menuLabel('audio-routing', '只看監聽中音軌（跟隨 ●）'),
            checked:!!row.onlyMonitored,
            act:()=>toggleAudioLangOnlyMonitored(row.langKey, row.label),
          });
        }
        if(Array.isArray(row.itemSummaries) && row.itemSummaries.length){
          menuItems.push({ sep:true }, { heading:true, section:true, label:'音軌組顯示' });
          for(const it of row.itemSummaries){
            const suffix=[it.detail, it.isMonitored?'監聽中':''].filter(Boolean).join(' · ');
            menuItems.push({
              label:`${it.label}${suffix?`（${suffix}）`:''}`,
              checked:!!it.isVisible,
              act:()=>toggleTimelineAudioLaneHidden(it.laneId, { bucketKey: row.langKey }),
            });
          }
        }
        if(row.hiddenGroupCount>0 || row.onlyMonitored){
          menuItems.push({ sep:true });
          menuItems.push({
            label:menuLabel('eye', `恢復顯示全部（${row.groupCount} ${countUnit}）`),
            act:()=>restoreHiddenAudioLanes(row.langKey, row.label),
          });
        }
        showCtx(ev.clientX, ev.clientY, menuItems);
      });
      head.addEventListener('click',ev=>{
        if(ev.target.closest('button')) return;
        toggleCollapse();
      });
      gut.appendChild(head);
      continue;
    }
    if(row.kind==='channel'){
      const chG=document.createElement('div');
      const buses=State.audioProject?.buses||[];
      if(row.parentKind==='group'){
        const bus=row.bus || buses.find(b=>String(b.id)===String(row.busId)) || null;
        const isMuted=!!bus?.muted;
        const isSolo=!!bus?.solo;
        const allowSolo=row.parentMonitored!==false;
        const routeTone=row.source?'is-source':'is-project';
        chG.className=`agtrack agtrack-channel is-project-channel${isMuted?' muted':''}${isSolo?' is-solo':''}`;
        chG.style.height=row.h+'px';
        if(row.sourceId) chG.dataset.audioSourceId=row.sourceId;
        if(row.busId) chG.dataset.audioBusId=row.busId;
        chG.dataset.channelKey=row.channelKey;
        chG.innerHTML=
          `<span class="agch-label" title="專案音軌 ${escapeHTML(row.channelLabel)}">${escapeHTML(row.channelLabel)}</span>`+
          `<button type="button" class="agch-route ${routeTone}" title="${escapeHTML(row.sourceTooltip||(row.source?'來源聲道（點擊開啟素材配線）':'點擊開啟主專案音軌設定'))}">${escapeHTML(row.sourceSummary||'未接來源')}</button>`+
          `<button type="button" class="agch-btn agch-mute${isMuted?' on':''}" title="${isMuted?'取消靜音':'靜音'} ${escapeHTML(row.channelLabel)}">M</button>`+
          (allowSolo ? `<button type="button" class="agch-btn agch-solo${isSolo?' on':''}" title="${isSolo?'取消獨奏':'獨奏'} ${escapeHTML(row.channelLabel)}">S</button>` : '');
        chG.querySelector('.agch-route').onclick=ev=>{
          ev.stopPropagation();
          if(row.source) openAudioRoutingForSource(row.source);
          else window.AudioRouting?.openOutputSettings?.();
        };
        chG.querySelector('.agch-mute').onclick=ev=>{
          ev.stopPropagation();
          if(!bus) return;
          const next=!bus.muted;
          bus.muted=next;
          emit('audio:busChanged',{busId:bus.id,field:'muted',value:next});
          recordHistory(`${next?'靜音':'取消靜音'}音訊軌：${row.channelLabel}`);
          drawTimeline();
        };
        const chSoloBtn=chG.querySelector('.agch-solo');
        if(chSoloBtn){
          chSoloBtn.onclick=ev=>{
            ev.stopPropagation();
            if(!bus) return;
            const next=!bus.solo;
            bus.solo=next;
            emit('audio:busChanged',{busId:bus.id,field:'solo',value:next});
            recordHistory(`${next?'獨奏':'取消獨奏'}音訊軌：${row.channelLabel}`);
            drawTimeline();
          };
        }
        gut.appendChild(chG);
        continue;
      }
      const target=channelTargetSummary(row.route);
      const mappedBuses=target.busIds.map(id=>buses.find(b=>String(b.id)===String(id))).filter(Boolean);
      const runtimeTrack=Media.tracks.find(t=>t.audioSourceId===row.sourceId&&t.sourceStream===row.sourceStream&&t.sourceChannel===row.sourceChannel)||null;
      const isMuted=mappedBuses.length?mappedBuses.every(b=>!!b.muted):!!runtimeTrack?.muted;
      const isSolo=mappedBuses.length?mappedBuses.some(b=>!!b.solo):!!runtimeTrack?.solo;
      chG.className=`agtrack agtrack-channel is-source-channel${isMuted?' muted':''}${isSolo?' is-solo':''}`;
      chG.style.height=row.h+'px';
      chG.dataset.audioSourceId=row.sourceId;
      chG.dataset.channelKey=row.channelKey;
      chG.innerHTML=
        `<span class="agch-label" title="來源聲道 ${escapeHTML(row.channelLabel)}">${escapeHTML(row.channelLabel)}</span>`+
        `<button type="button" class="agch-route is-source" title="對應專案音軌（點擊開啟素材配線）">${escapeHTML(target.text)}</button>`+
        `<button type="button" class="agch-btn agch-mute${isMuted?' on':''}" title="${isMuted?'取消靜音':'靜音'} ${escapeHTML(row.channelLabel)}">M</button>`+
        `<button type="button" class="agch-btn agch-solo${isSolo?' on':''}" title="${isSolo?'取消獨奏':'獨奏'} ${escapeHTML(row.channelLabel)}">S</button>`;
      chG.querySelector('.agch-route').onclick=ev=>{
        ev.stopPropagation();
        openAudioRoutingForSource(row.source);
      };
      chG.querySelector('.agch-mute').onclick=ev=>{
        ev.stopPropagation();
        if(mappedBuses.length){
          const next=!isMuted;
          for(const b of mappedBuses) b.muted=next;
          emit('audio:busChanged',{busId:mappedBuses[0].id,field:'muted',value:next});
          recordHistory(`${next?'靜音':'取消靜音'}音訊軌：${target.text}`);
        }else if(runtimeTrack){
          runtimeTrack.muted=!runtimeTrack.muted;
          Media.applyGains();
        }
        drawTimeline();
      };
      chG.querySelector('.agch-solo').onclick=ev=>{
        ev.stopPropagation();
        if(mappedBuses.length){
          const next=!isSolo;
          for(const b of mappedBuses) b.solo=next;
          emit('audio:busChanged',{busId:mappedBuses[0].id,field:'solo',value:next});
          recordHistory(`${next?'獨奏':'取消獨奏'}音訊軌：${target.text}`);
        }else if(runtimeTrack){
          runtimeTrack.solo=!runtimeTrack.solo;
          Media.applyGains();
        }
        drawTimeline();
      };
      gut.appendChild(chG);
      continue;
    }
    if(row.kind==='group' || row.kind==='source-group'){
      const g=document.createElement('div');
      const buses=State.audioProject?.buses||[];
      const mappedBuses=(row.busIds||[]).map(id=>buses.find(b=>String(b.id)===String(id))).filter(Boolean);
      const isProjectGroup=row.kind==='group';
      const matchingRuntimeTracks=!isProjectGroup && !mappedBuses.length
        ? (row.groupChannels||[]).map(ch=>Media.tracks.find(t=>t.audioSourceId===row.sourceId&&t.sourceStream===ch.sourceStream&&t.sourceChannel===ch.sourceChannel)).filter(Boolean)
        : [];
      const allSourcesMuted=isGroupAllSourcesMuted(row.entries);
      const isMuted=isProjectGroup
        ? (!!row.group?.muted || (mappedBuses.length>0 && mappedBuses.every(b=>!!b.muted)) || allSourcesMuted)
        : (mappedBuses.length ? mappedBuses.every(b=>!!b.muted) : ((matchingRuntimeTracks.length>0 && matchingRuntimeTracks.every(t=>!!t.muted)) || allSourcesMuted));
      const isSolo=isProjectGroup
        ? (!!row.group?.solo || mappedBuses.some(b=>!!b.solo))
        : (mappedBuses.length ? mappedBuses.some(b=>!!b.solo) : matchingRuntimeTracks.some(t=>!!t.solo));
      const isActiveTrack=State.activeTrackKind==='audio' && String(State.activeAudioTrackId)===row.laneId;
      const isMonitored=isProjectGroup ? row.isMonitored : true;

      g.className=`agtrack agtrack-group ${isProjectGroup?'is-project-group':'is-source-group'}${row.inLangGroup?' in-audlang':''}${isMuted?' muted':''}${isSolo?' is-solo':''}${isActiveTrack?' tl-active':''}${isProjectGroup&&!isMonitored&&!isSolo?' monitor-dimmed':''}`;
      g.style.height=row.h+'px';
      g.style.setProperty('--grp-color', row.langColor||'#38bdf8');
      g.dataset.audioTrackKind=row.kind;
      g.dataset.audioGroupId=row.groupId||'';
      g.dataset.audioGroupName=row.groupName||'';
      g.dataset.audioLaneId=row.laneId;
      if(row.langKey) g.dataset.audioLangKey=row.langKey;
      if(row.sourceId) g.dataset.audioSourceId=row.sourceId;
      g.dataset.audioWaveSourceIds=JSON.stringify([...new Set(row.entries.map(entry=>clipAudioSourceId(entry.source)).filter(Boolean))]);
      g.dataset.audioKind=row.external?'external':'clip';
      g.dataset.audioAssetId=row.external?(row.source?.id||row.source?.audioSourceId||row.source?.audioSrc||''):'';
      g.dataset.clipId=row.external?'':(row.source?.id||'');
      g.dataset.audioSrc=row.source?.audioSrc||'';
      g.dataset.audioSourceName=row.groupName||row.source?.name||'';

      const expandBtn=row.expandable
        ? `<button type="button" class="audio-expand-btn${row.expanded?' on':''}" aria-expanded="${!!row.expanded}" title="${row.expanded?'收合':'展開'} ${row.channelCount} 個聲道波形與獨立 M/S">${row.expanded?'▾':'▸'}</button>`
        : '<span class="audio-expand-spacer" aria-hidden="true"></span>';
      const monBtn=isProjectGroup
        ? `<button type="button" class="aggrp-mon-dot${isMonitored?' on':''}" aria-pressed="${!!isMonitored}" title="${isMonitored?'監聽中':'點擊切換監聽'}「${escapeHTML(row.groupName)}」（Ctrl+點擊可多群組疊聽）"></button>`
        : `<span class="aggrp-src-dot" aria-hidden="true"></span>`;
      const layoutTag=groupLayoutShortTag(row.layout, row.channelCount);
      const baseSourceMeta=row.busRange ? `${row.chRange}→${row.busRange}` : layoutTag;
      const subMeta=isProjectGroup
        ? (row.entries.length ? (row.sourceShortName ? `${layoutTag} · ${row.sourceShortName}` : layoutTag) : '未配素材')
        : (row.sourceShortName ? `${baseSourceMeta} · ${row.sourceShortName}` : baseSourceMeta);
      const subMetaTitle=row.sourceFullName
        ? `${isProjectGroup ? layoutTag : baseSourceMeta} · 來源：${row.sourceFullName}`
        : subMeta;
      const rangeBadge=isProjectGroup ? (row.rangeText || layoutTag) : (row.chRange || row.rangeText || layoutTag);

      const isSourceLocked=!!row.source?.locked;

      g.innerHTML=
        `<div class="aggrp-top">`+
          expandBtn+
          monBtn+
          `<span class="aggrp-name" title="${escapeHTML(row.groupName)}${row.rangeText?` (${escapeHTML(row.rangeText)})`:''}${row.sourceFullName?`\n來源：${escapeHTML(row.sourceFullName)}`:''}">${escapeHTML(row.groupName)}</span>`+
          `<button type="button" class="aggrp-eye" aria-label="在時間軸隱藏「${escapeHTML(row.groupName)}」" title="在時間軸隱藏「${escapeHTML(row.groupName)}」（不影響配線與匯出；點上方分組標題列即可恢復）">👁</button>`+
          (row.source ? `<button type="button" class="alock aggrp-lock${isSourceLocked?' locked':''}" aria-pressed="${isSourceLocked}" title="${isSourceLocked?'解鎖此音訊軌':'鎖定此音訊軌'}">${isSourceLocked?'🔒':'🔓'}</button>` : '')+
        `</div>`+
        `<div class="aggrp-sub">`+
          `<span class="aggrp-range" title="對應音軌範圍">${escapeHTML(rangeBadge)}</span>`+
          `<span class="aggrp-meta" title="${escapeHTML(subMetaTitle)}">${escapeHTML(subMeta)}</span>`+
          `<button type="button" class="audio-config-btn ${row.source?'is-source':'is-project'}" title="${row.source?'編輯素材音訊編組與配線':'開啟專案音訊與多語輸出設定'}">配置</button>`+
        `</div>`;

      g.querySelector('.aggrp-eye')?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
      g.querySelector('.aggrp-eye')?.addEventListener('click',ev=>{
        ev.preventDefault();
        ev.stopPropagation();
        hideTimelineAudioLane(row.laneId, row.groupName);
      });

      g.querySelector('.audio-expand-btn')?.addEventListener('click',ev=>{
        ev.preventDefault(); ev.stopPropagation();
        if(_expandedAudioLanes.has(row.laneId)) _expandedAudioLanes.delete(row.laneId);
        else _expandedAudioLanes.add(row.laneId);
        drawTimeline();
      });

      g.querySelector('.aggrp-mon-dot')?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
      g.querySelector('.aggrp-mon-dot')?.addEventListener('click',ev=>{
        ev.preventDefault(); ev.stopPropagation();
        const groups=State.audioProject?.exportLayout?.streams||[];
        const cur=normalizeMonitorState(State.audioProject?.monitor, groups);
        if(ev.ctrlKey||ev.metaKey){
          const next=new Set(cur.mode==='group'?cur.groupIds:groups.map(item=>String(item.id)));
          if(next.has(row.groupId)){
            if(next.size>1) next.delete(row.groupId);
          }else{
            next.add(row.groupId);
          }
          State.audioProject.monitor=normalizeMonitorState({...cur,mode:'group',groupIds:[...next]}, groups);
          showToast(`疊聽群組：${[...next].map(gid=>formatAudioGroupName(groups.find(item=>String(item.id)===gid))).join(' + ')}`);
        }else{
          State.audioProject.monitor=normalizeMonitorState({...cur,mode:'group',groupIds:[row.groupId]}, groups);
          showToast(`監聽群組：${row.groupName}`);
        }
        const nextMonitor=State.audioProject.monitor;
        const activeGids=nextMonitor.mode==='group'?new Set(nextMonitor.groupIds.map(String)):null;
        const singleGroup=nextMonitor.mode==='group'&&nextMonitor.groupIds.length<=1;
        const keepBuses=new Set();
        for(const item of groups){
          const inMonitor=!activeGids||activeGids.has(String(item.id));
          if((singleGroup||!inMonitor)&&item.solo) item.solo=false;
          if(inMonitor) for(const bid of item.busIds||[]) keepBuses.add(String(bid));
        }
        if(activeGids){
          for(const b of buses) if(b.solo&&!keepBuses.has(String(b.id))) b.solo=false;
          if(activeGids.has(String(row.groupId)) && isGroupAllSourcesMuted(row.entries)){
            unmuteGroupFeedingSources(row.entries);
          }
        }
        emit('audio:busChanged',{busId:row.busIds?.[0]||null,field:'monitor',value:State.audioProject.monitor});
      });

      g.querySelector('.audio-config-btn')?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
      g.querySelector('.audio-config-btn')?.addEventListener('click',ev=>{
        ev.preventDefault(); ev.stopPropagation();
        if(row.source) openAudioRoutingForSource(row.source);
        else window.AudioRouting?.openOutputSettings?.();
      });

      const grpLockBtn=g.querySelector('.aggrp-lock');
      if(grpLockBtn && row.source){
        grpLockBtn.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
        grpLockBtn.addEventListener('click',ev=>{
          ev.preventDefault(); ev.stopPropagation();
          const newState=!row.source.locked;
          if(row.external){
            Media.setExternalAudioLocked(row.sourceId, newState);
          }else{
            for(const c of State.clips){
              if(clipAudioSourceId(c)===row.sourceId) c.locked=newState;
            }
            row.source.locked=newState;
          }
          recordHistory((newState?'鎖定':'解鎖')+'音訊軌：'+(row.source.name||row.groupName));
          drawTimeline();
        });
      }

      g.addEventListener('click', ev => {
        if (ev.target.closest('.aggrp-mon-dot,.aggrp-btn,.audio-config-btn,.audio-expand-btn,.aggrp-lock,.aggrp-eye')) return;
        setSelection({ kind: 'audio', ids: [] });
        focusTrackKind('audio', row.laneId);
        refreshSelectionUI();
        renderClipBlocks();
        renderAudioTrackRows();
        refreshTrackGutterActive();
        const stSel = $('stSel'); if (stSel) stSel.textContent = '已切換至音訊軌：' + row.groupName;
      });

      const resH=document.createElement('div');
      resH.className='tl-resize-handle';
      resH.addEventListener('mousedown',e=>{
        if(e.button!==0)return;
        e.preventDefault(); e.stopPropagation();
        const now=performance.now();
        if(_lastHandleClick.tk===row.laneId && now-_lastHandleClick.t<400){
          _lastHandleClick={tk:-1,t:0};
          _groupTrackHeights.delete(row.laneId);
          drawTimeline(); return;
        }
        _lastHandleClick={tk:row.laneId,t:now};
        _rowResize={
          type:'atrack',
          tk:row.laneId,
          startY:e.clientY,
          startH:row.h,
          edit:{
            preview(val){ _groupTrackHeights.set(row.laneId, clamp(val, 36, 160)); },
            commit(){ drawTimeline(); },
            cancel(){ _groupTrackHeights.set(row.laneId, row.h); },
          },
        };
        document.addEventListener('mousemove',_onRowResizeMove);
        document.addEventListener('mouseup',_onRowResizeUp,{once:true});
      });
      g.appendChild(resH);
      gut.appendChild(g);
      continue;
    }
    const g=document.createElement('div');
    const source=row.source;
    const laneSources=row.entries.map(entry=>entry.source);
    const muted=timelineSourceMuted(source,row.external,row.sourceId);
    const selected=row.external&&State.selectedAudioClipId===source.id;
    const isLocked=!!source.locked;
    g.className='agtrack has-vocal-control is-source-audio'+(row.inLangGroup?' in-audlang':'')+(row.external?' external-audio-gutter':'')+(muted?' muted':'')+(selected?' selected':'')+(isLocked?' locked':'');
    g.style.height=row.h+'px';
    g.dataset.audioSourceId=row.sourceId;
    g.dataset.audioLaneId=row.laneId||row.sourceId;
    if(row.langKey) g.dataset.audioLangKey=row.langKey;
    g.dataset.audioWaveSourceIds=JSON.stringify([...new Set(laneSources.map(item=>clipAudioSourceId(item)).filter(Boolean))]);
    g.dataset.audioAssetId=row.external?(source.id||source.audioSourceId||source.audioSrc||''):'';
    g.dataset.audioKind=row.external?'external':'clip';
    g.dataset.clipId=row.external?'':(source.id||'');
    g.dataset.audioSrc=source.audioSrc||'';
    g.dataset.audioSourceName=row.label||source.name||'';
    const expandBtn=row.expandable
      ? `<button type="button" class="audio-expand-btn${row.expanded?' on':''}" aria-expanded="${!!row.expanded}" title="${row.expanded?'收合':'展開'} ${row.channelCount} 個聲道波形與獨立 M/S">${row.expanded?'▾':'▸'}</button>`
      : '';
    const shownName = row.displayLabel || row.label;
    const statusPill = row.routeStatus
      ? `<span class="audio-src-status${row.routeStatus.unrouted?' is-unrouted':' is-routed'}" title="${escapeHTML(row.routeStatus.title)}">${escapeHTML(row.routeStatus.text)}</span>`
      : '';
    g.innerHTML=`<span class="alabel">${expandBtn}S${row.index+1}</span>`+
      `<span class="agsrc-head"><span class="aname" title="${escapeHTML(row.label)}">${escapeHTML(shownName)}</span>${statusPill}</span>`+
      `<span class="audio-wave-controls"><span class="audio-clip-route"></span><button type="button" class="audio-config-btn is-source" title="編輯素材音訊編組與配線（例：1–2 為 2.0FM、5–10 為 5.1FM）">配置</button></span>`+
      `<button type="button" class="agsrc-eye" aria-label="在時間軸隱藏「${escapeHTML(row.label)}」" title="在時間軸隱藏此音軌（不影響配線與匯出；點分組標題列或右鍵選單可恢復）">👁</button>`+
      `<button class="alock${isLocked?' locked':''}" title="${isLocked?'解鎖此軌':'鎖定此軌'}">${isLocked?'🔒':'🔓'}</button>`;
    g.querySelector('.agsrc-eye')?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
    g.querySelector('.agsrc-eye')?.addEventListener('click',ev=>{
      ev.preventDefault();
      ev.stopPropagation();
      hideTimelineAudioLane(row.laneId||row.sourceId, shownName);
    });
    g.querySelector('.audio-expand-btn')?.addEventListener('click',ev=>{
      ev.preventDefault(); ev.stopPropagation();
      if(_expandedAudioLanes.has(row.laneId)) _expandedAudioLanes.delete(row.laneId);
      else _expandedAudioLanes.add(row.laneId);
      drawTimeline();
    });
    g.querySelector('.audio-config-btn')?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
    g.querySelector('.audio-config-btn')?.addEventListener('click',ev=>{
      ev.preventDefault(); ev.stopPropagation();
      openAudioRoutingForSource(source);
    });
    g.addEventListener('click', ev => {
      if (ev.target.closest('.audio-config-btn,.alock,.agsrc-eye,.audio-expand-btn')) return;
      setSelection({ kind: 'audio', ids: [] });
      focusTrackKind('audio', row.sourceId);
      refreshSelectionUI();
      renderClipBlocks();
      renderAudioTrackRows();
      refreshTrackGutterActive();
      const stSel = $('stSel'); if (stSel) stSel.textContent = '已切換至音訊軌：' + row.label;
    });
    const routeLabel=g.querySelector('.audio-clip-route');
    const updateWaveControls=()=>{
      const laneWave=Wave.getSourceWaveLaneState?.(laneSources);
      const waveSelection=laneWave?.selection||(Wave.getSourceWaveSelection?.(source)||'mix');
      const waveOptions=laneWave?.options||Wave.getSourceWaveOptions?.(source)||[];
      const selectedOption=waveOptions.find(item=>item.id===waveSelection);
      const waveLabel=selectedOption?waveOptionLabel(selectedOption):laneWave?.label||'MIX（所有聲道）';
      const waveError=selectedOption?.error;
      const waveTitle=waveError?`${waveLabel}\n${waveError.message||waveError}`:waveLabel;
      const title=`${row.label}\n波形：${waveLabel}\n按右鍵可切換 MIX／來源聲道／人聲（分離配樂）`;
      if(g.title!==title)g.title=title;
      if(routeLabel.title!==waveTitle)routeLabel.title=waveTitle;
      if(routeLabel.textContent!==waveLabel)routeLabel.textContent=waveLabel;
    };
    waveGutterPainters.push(updateWaveControls);updateWaveControls();
    const lockBtn=g.querySelector('.alock');
    lockBtn?.addEventListener('mousedown',ev=>{ ev.preventDefault(); ev.stopPropagation(); });
    lockBtn?.addEventListener('click',ev=>{
      ev.preventDefault(); ev.stopPropagation();
      const newState=!source.locked;
      if(row.external){
        Media.setExternalAudioLocked(row.sourceId, newState);
      } else {
        for(const c of State.clips){
          if(clipAudioSourceId(c)===row.sourceId){
            c.locked=newState;
          }
        }
        source.locked=newState;
      }
      recordHistory((newState?'鎖定':'解鎖')+'音訊軌：'+row.label);
      drawTimeline();
    });

    // 高度縮放把手
    const resH=document.createElement('div');
    resH.className='tl-resize-handle';
    resH.addEventListener('mousedown',e=>{
      if(e.button!==0)return;
      e.preventDefault(); e.stopPropagation();
      const now=performance.now();
      const applyAudioHeight = (val) => {
        if (row.external) {
          Media.setExternalAudioHeight(row.sourceId, val === ABSENT ? undefined : val);
        } else {
          for (const c of State.clips) {
            if (clipAudioSourceId(c) === row.sourceId) {
              if (val === ABSENT) delete c.height;
              else c.height = val;
            }
          }
        }
      };
      if(_lastHandleClick.tk===row.sourceId && now-_lastHandleClick.t<400){
        _lastHandleClick={tk:-1,t:0};
        updateTimelineTrack({
          kind:'audio',
          id:row.sourceId,
          field:'height',
          value:undefined,
          onApply:applyAudioHeight
        });
        drawTimeline(); return;
      }
      _lastHandleClick={tk:row.sourceId,t:now};
      const audioTarget = row.external
        ? (Media.externalAudio?.find?.(row.sourceId) || source)
        : source;
      const previewTargets = row.external
        ? State.externalAudioState.filter(item => item.id === audioTarget.id)
        : State.clips.filter(item => clipAudioSourceId(item) === row.sourceId);
      _rowResize={
        type:'atrack',
        tk:row.sourceId,
        startY:e.clientY,
        startH:row.h,
        edit:beginTimelineTrackEdit({
          kind:'audio',
          id:row.sourceId,
          field:'height',
          target:audioTarget,
          onApply:applyAudioHeight,
          beginPreview:targets=>History.beginPreview(previewTargets.map(target=>({
            target, fields:['height'],
            ownsField:targets[0].ownsField,
            ...(row.external ? {resolveTarget:()=>State.externalAudioState.find(item=>item.id===target.id)} : {}),
          })),()=>row.external ? Media.externalAudio?.find?.(row.sourceId)===audioTarget : State.clips.includes(audioTarget),cancelRowResize)
        })
      };
      document.addEventListener('mousemove',_onRowResizeMove);
      document.addEventListener('mouseup',_onRowResizeUp,{once:true});
    });
    g.appendChild(resH);

    gut.appendChild(g);
  }
  gut.scrollTop=oldScroll;
}
/* 右側 bus 波形與左側控制列各自捲動，但必須保持同一列對齊。 */
let _syncingAudioScroll=false;
function syncAudioScroll(from,to){
  if(_syncingAudioScroll || !from || !to) return;
  _syncingAudioScroll=true; to.scrollTop=from.scrollTop; _syncingAudioScroll=false;
}
if(tlAtracks){
  tlAtracks.addEventListener('scroll',()=>syncAudioScroll(tlAtracks,$('tlGutterAtracks')),{passive:true});
}
const _audioGutter=$('tlGutterAtracks');
if(_audioGutter){
  _audioGutter.addEventListener('scroll',()=>syncAudioScroll(_audioGutter,tlAtracks),{passive:true});
}
function renderCueBlocks(opts){
  if(opts?.selectionOnly === true && syncTimelineSelectionClasses()) return;
  subtitlePreviewIndex.invalidate();
  renderClipBlocks();
  const rows = [...tlTracks.querySelectorAll('.tl-track')];
  const vw = viewportW();
  const t0 = State.viewStart, t1 = State.viewStart + vw / State.pxPerSec;
  
  const displayList = { cues: [], overlaps: [] };
  const trackIndices = new Map();
  const trackTotals = new Map();
  
  for(const c of State.cues){
    const tk = c.track || 0;
    trackTotals.set(tk, (trackTotals.get(tk) || 0) + 1);
  }
  
  const presets = getAllPresets();
  const styleKeys = Object.keys(STYLE_DEFAULTS);
  const styleLabelCache = new Map();
  const customStyleCodes = new Map();
  let customStyleSeq = 1;
  const resolveCueStyleLabel = (eff, hasOverride) => {
    let sig = '';
    for (const k of styleKeys) sig += eff[k] + '|';
    let base = styleLabelCache.get(sig);
    if (!base) {
      for (const p of presets) {
        if (styleMatchesPreset(eff, p)) { base = p.name; break; }
      }
      if (!base) {
        base = customStyleCodes.get(sig);
        if (!base) {
          base = '自訂-' + String(customStyleSeq++).padStart(2, '0');
          customStyleCodes.set(sig, base);
        }
      }
      styleLabelCache.set(sig, base);
    }
    return hasOverride ? `✱ ${base}` : base;
  };

  for(const c of State.cues){
    const tk = c.track || 0;
    let idx = trackIndices.get(tk) || 0;
    trackIndices.set(tk, idx + 1);
    const cueIndex = idx + 1;

    const hasStyle = !!(c.style && Object.keys(c.style).length > 0);
    const eff = effStyle(c, State.tracks[tk] || null);
    const styleLabel = resolveCueStyleLabel(eff, hasStyle);

    if(c.timed === false) continue;
    if(c.end < t0 || c.start > t1) continue;

    const rawColor = typeof eff.color === 'string' ? eff.color.trim() : '';
    const styleColor = rawColor && rawColor.toLowerCase() !== '#ffffff' && rawColor.toLowerCase() !== '#fff' ? rawColor : '';
    const posX = Number.isFinite(eff.posX) ? eff.posX : (Number.isFinite(STYLE_DEFAULTS.posX) ? STYLE_DEFAULTS.posX : 50);
    const posY = Number.isFinite(eff.posY) ? eff.posY : (Number.isFinite(STYLE_DEFAULTS.posY) ? STYLE_DEFAULTS.posY : 90);
    const xPct = Number(posX.toFixed(1));
    const yPct = screenYToSafeFrameY(posY);
    const styleSig = `${eff.fontSize}|${eff.font}|${rawColor.toLowerCase()}|${eff.bold ? 1 : 0}${eff.italic ? 1 : 0}${eff.vertical ? 1 : 0}|${Math.round(posX)},${Math.round(posY)}|${eff.align}/${eff.valign}|${eff.angle || 0}|${styleLabel}`;
    const styleTitle = `#${cueIndex} · 字 ${eff.fontSize} · 座標(${xPct}%,${yPct}%) · ${styleLabel}`;
    displayList.cues.push({
      id: c.id,
      track: tk,
      selected: isSel(c.id),
      selectedMulti: isSel(c.id) && State.selectedIds.length > 1,
      primary: c.id === State.selectedId,
      x: timeToX(c.start),
      w: timeToX(c.end) - timeToX(c.start),
      hasStyle,
      styleColor,
      styleVertical: !!eff.vertical,
      styleFontSize: eff.fontSize,
      styleSig,
      styleTitle,
      htmlText: escapeHTMLWithSpaces(c.text || '').replace(/\n/g, '<br>'),
      cueIndex: cueIndex,
      isLast: cueIndex === trackTotals.get(tk)
    });
  }
  
  for(const range of subtitleOverlapRanges(State.cues,{start:t0,end:t1})){
    displayList.overlaps.push({track:range.track,x:timeToX(range.start),
      w:timeToX(range.end)-timeToX(range.start),id1:range.id1,id2:range.id2});
  }
  
  paintSubtitleBlocks(rows, displayList);
  syncSubtitleGutterPlayheadCues();
}
/* y 座標 -> 軌道索引（含垂直捲動位移） */



/* 把選取的字幕移到指定軌道（或位移 delta） */


function syncTimelineSelectionClasses(){
  const cueBlocks = tlTracks ? tlTracks.querySelectorAll('.cue-block') : [];
  if(State.cues.length > 0 && cueBlocks.length === 0) return false;
  const multi = State.selectedIds.length > 1;
  for(let i = 0; i < cueBlocks.length; i++){
    const el = cueBlocks[i];
    const id = el.dataset.id;
    const selected = isSel(id);
    el.classList.toggle('sel', selected);
    el.classList.toggle('multi', selected && multi);
    el.classList.toggle('primary', id === State.selectedId);
  }
  if(tlVtracks){
    const vclips = tlVtracks.querySelectorAll('.clip-block[data-clip-id]');
    for(let i = 0; i < vclips.length; i++){
      const el = vclips[i];
      el.classList.toggle('selected', isClipSel(el.dataset.clipId));
    }
  }
  if(tlAtracks){
    syncAudioClipSelectionClasses();
    const extClips = tlAtracks.querySelectorAll('.audio-clip-block.external-audio-block');
    for(let i = 0; i < extClips.length; i++){
      const el = extClips[i];
      const extSelected = (!!State.selectedAudioClipId && el.dataset.clipId === State.selectedAudioClipId)
        || (!!Media.activeSource && el.dataset.audioSrc === Media.activeSource);
      el.classList.toggle('selected', extSelected);
    }
  }
  return true;
}

let _playheadEl = null;
let _inpointEl = null;
let _lastPlayheadPx = '';
let _subtitleGutterGen = 0;
let _cachedSubGutterRows = [];
let _cachedCollapsedSubGrpHeads = [];
let _lastLiveCueSig = '';

function syncSubtitleGutterPlayheadCues(t=Media.displayTime()){
  if(!_cachedSubGutterRows.length && !_cachedCollapsedSubGrpHeads.length) return;
  const exactFps = getExactFps(State.fps || 25);
  const time = Number.isFinite(t) ? Math.max(0, t) : 0;
  // FPS-SYNC：與 renderVideoSub／subtitlePreviewIndex 共用同一精確整數格與半開區間 [start, end)
  const currentFrame = Math.round(time * exactFps);
  const activeCues = subtitlePreviewIndex.visibleAtFrame(State.cues, exactFps, currentFrame);
  let mask = '';
  let activeTrackSet = null;
  if(activeCues.length){
    activeTrackSet = new Set();
    for(let i = 0; i < activeCues.length; i++){
      activeTrackSet.add(activeCues[i].track || 0);
    }
    mask = [...activeTrackSet].sort((a, b) => a - b).join(',');
  }
  const sig = `${_subtitleGutterGen}|${mask}`;
  if(sig === _lastLiveCueSig) return;
  _lastLiveCueSig = sig;
  for(let i = 0; i < _cachedSubGutterRows.length; i++){
    const row = _cachedSubGutterRows[i];
    const tk = Number(row.dataset.track) || 0;
    const hasCue = activeTrackSet ? activeTrackSet.has(tk) : false;
    if(row.classList.contains('has-playhead-cue') !== hasCue){
      row.classList.toggle('has-playhead-cue', hasCue);
    }
  }
  for(let i = 0; i < _cachedCollapsedSubGrpHeads.length; i++){
    const head = _cachedCollapsedSubGrpHeads[i];
    const members = head._memberTracks || [];
    let hasCue = false;
    if(activeTrackSet){
      for(let j = 0; j < members.length; j++){
        if(activeTrackSet.has(members[j])){ hasCue = true; break; }
      }
    }
    if(head.classList.contains('has-playhead-cue') !== hasCue){
      head.classList.toggle('has-playhead-cue', hasCue);
    }
  }
}

function updatePlayhead(t=Media.displayTime()){
  const x=timeToX(t);
  const ph = (_playheadEl && _playheadEl.isConnected) ? _playheadEl : (_playheadEl = $('tlPlayhead'));
  if(ph){
    const nextPx = x + 'px';
    if(nextPx !== _lastPlayheadPx){ _lastPlayheadPx = nextPx; ph.style.left = nextPx; }
  }
  const ip = (_inpointEl && _inpointEl.isConnected) ? _inpointEl : (_inpointEl = $('tlInpoint'));
  if(ip){
    if(State.inPoint!=null){ ip.style.display='block'; ip.style.left=timeToX(State.inPoint)+'px'; }
    else if(ip.style.display!=='none') ip.style.display='none';
  }
  syncSubtitleGutterPlayheadCues(t);
}
export function alignTimelineToPlayhead(){
  const width=viewportW(),scale=State.pxPerSec,time=Media.displayTime();
  if(!(width>0)||!Number.isFinite(scale)||scale<=0||!Number.isFinite(time))return;
  // FPS-SYNC: viewport navigation reads timeline time only. The track gutter
  // lies outside tlScroll; manual alignment is 15% into its content viewport.
  tlScroll.scrollLeft=Math.max(0,time*scale-width*.15);
  State.viewStart=tlScroll.scrollLeft/scale; // preserve the browser's end clamp
  drawRuler();drawWave();renderCueBlocks();updatePlayhead();
}
_onEvent('playhead:align', alignTimelineToPlayhead);
function drawTimeline(){
  syncVideoTracks(); layoutTimeline(); drawRuler(); drawWave(); renderVtrackGutter(); renderAtrackGutter(); renderTrackRows(); updatePlayhead();
}
/* 時間軸捲動（Leading-edge 立即同步首幀，同幀 16ms 內連發合批至下個 VSync 最多一次） */
let _scrollRafId = null;
let _lastScrollFlushedAt = -Infinity;
function _applyTimelineScroll(){
  State.viewStart=tlScroll.scrollLeft/State.pxPerSec;
  drawRuler();drawWave();
  // 重新定位 layer 內容（sticky 已固定，重畫即可）
  tlTracks.style.left='0px';
  renderCueBlocks();updatePlayhead();
}
tlScroll?.addEventListener?.('scroll',()=>{
  hideSceneCutHoverPreview();
  State.viewStart=tlScroll.scrollLeft/State.pxPerSec;
  const now = performance.now();
  if(_scrollRafId === null && (now - _lastScrollFlushedAt >= 16)){
    _lastScrollFlushedAt = now;
    _applyTimelineScroll();
    return;
  }
  if(_scrollRafId !== null) return;
  _scrollRafId = requestAnimationFrame(() => {
    _scrollRafId = null;
    _lastScrollFlushedAt = performance.now();
    _applyTimelineScroll();
  });
},{passive:true});

/* 時間軸縮放 */




/* 點擊任何地方都會確認正在編輯的軌道名稱（capture 階段先於 preventDefault） */
if (typeof document !== 'undefined') document.addEventListener('mousedown',e=>{
  const gn=document.querySelector('.gname[contenteditable="true"]');
  if(gn&&!gn.contains(e.target)) gn.blur();
},true);

/* 時間軸滑鼠互動：時間尺拖曳=移動播放點 / 軌道空白拖曳=框選 / 拖區塊=移動換軌或縮放 */
let drag=null;
let _noteClickState=null; // 備註標記雙擊偵測 { id, t }

/* Gesture module 擁有 start／preview／commit／cancel 的順序；這裡只提供
   timeline 專屬的 model 與 DOM adapters。 */
function beginRendererGesture(mode,{targets=[],context={}}={}){
  const tracks=mode.startsWith('clip-') ? State.videoTracks : State.tracks;
  const trackOwners=[...tracks];
  const trackField=mode.startsWith('clip-') ? 'vtrack' : 'track';
  const sourceTracks=targets.map(({target})=>({index:target[trackField]||0,track:tracks[target[trackField]||0]}));
  const sourceOwners=mode.startsWith('clip-')?targets.map(({target})=>Seq.captureSourceOwnership(target)):[];
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const owns=()=>ownsWorkspace() && (mode.startsWith('clip-') ? State.videoTracks : State.tracks)===tracks
    && sourceTracks.every(({index,track})=>tracks[index]===track);
  return beginTimelineGestureLifecycle({
    mode,targets,context,
    effects:{
      beginPreview:targets=>History.beginPreview(targets,owns,cancelTimelineDrag),
      canEdit:()=>sourceOwners.every(owns=>owns()) && sourceTracks.every(({track})=>!track?.locked)
        && targets.every(({target})=>(!mode.startsWith('clip-') || !target.locked)
          && tracks[target[trackField]||0]===trackOwners[target[trackField]||0]
          && !tracks[target[trackField]||0]?.locked)
        && (!context.isCopyDrag || !drag?.grp?.some(({c})=>tracks[c.track||0]?.locked)),
      canCommit:()=>(mode!=='clip-move' || !drag?.gesture.hasMoved() || (drag.rippleActive ? true : Seq.canResolveOverlaps(drag.grpClips || drag.clip)))
        && (State.overwriteMode || !context.isCopyDrag || !drag?.gesture.hasMoved() || !drag?.grp || (() => {
          const exIds = drag.exSet || new Set(drag.grp.map(it => it.c.id));
          return drag.grp.every(({ c }) => !State.cues.some(other =>
            other.timed !== false && !exIds.has(other.id) && (other.track || 0) === (c.track || 0) &&
            other.start < c.end - 1e-6 && other.end > c.start + 1e-6
          ));
        })()),
      clearSnapGuide:()=>{ updateSnapGuide(null); hideTimelineDragHud(); },
      stopAutoScroll:stopTimelineAutoScroll,
      hideRubberBand:()=>{ $('tlRubber').style.display='none'; },
      releaseAudioPointer:pending=>{
        try{
          if(pending.pointerId!=null&&pending.audioEl?.hasPointerCapture?.(pending.pointerId)) pending.audioEl.releasePointerCapture(pending.pointerId);
        }catch(_){ }
      },
      restoreClipMapping:()=>{
        Seq.sort(); Seq.recomputeDuration();
        Media.seek(Math.min(Media.displayTime(),State.duration||0));
      },
      redraw:drawTimeline,
      refreshPreview:()=>{ emit('render:videoSub'); emit('mpv:refreshSubs'); },
      refreshSelection:refreshSelectionUI,
    },
  });
}

function collectClipRippleFollowers(grpClips){
  return planClipRippleBounds(grpClips, v => Seq.trackClips(v), c => Seq.clipEnd(c));
}

function startVideoClipPointerDown(e, c, clipEl){
  if(drag) cancelTimelineDrag();
  hideCtx();
  if(!c) return;
  if(c.locked || State.videoTracks[c.vtrack||0]?.locked){
    beginLockedMediaScrub(e);
    return;
  } // 鎖定軌：保留選取、不允許編輯，但仍可點擊定位播放點
  const mode = (clipEl && e.target.classList.contains('edge'))
    ? (e.target.classList.contains('l') ? 'clip-l' : 'clip-r')
    : 'clip-move';
  const isCtrl = e.ctrlKey || e.metaKey;
  const isShift = e.shiftKey;
  const isPlainClick = !isCtrl && !isShift && !e.altKey;

  if(mode !== 'clip-move'){
    selectClip(c.id);
    if(!isProjectGuardDone()){ ensureProjectSaved(); e.preventDefault(); return; }
    if(e.detail<2) jklReset();
    const nb=Seq.neighborBounds(c);
    const liveEl=(tlVtracks&&tlVtracks.querySelector(`.clip-block[data-clip-id="${c.id}"]`))||clipEl;
    drag={mode, clip:c, clipEl:liveEl, fromAudioBlock:!clipEl, startX:e.clientX, startY:e.clientY, startScroll:tlScroll.scrollLeft,
      os:c.offset, oin:c.in, oout:c.out, ov:c.vtrack||0,
      ofadeSourceOffset:c.fadeSourceOffset, ofadeSourceLength:c.fadeSourceLength,
      leftLim:nb.lo, rightLim:(nb.hi===Infinity?Infinity:nb.hi+Seq.len(c)),
      nb, snaps:[...snapTargets(new Set()), ...Seq.snapEdges(c.id)],
      gesture:beginRendererGesture(mode,{targets:[{target:c,fields:['offset','in','out','vtrack','fadeSourceOffset','fadeSourceLength']}],context:{
        startPoint:{x:e.clientX,y:e.clientY},
        modifiers:{alt:e.altKey,ctrl:isCtrl,shift:isShift},
      }})};
    e.preventDefault(); return;
  }

  const alreadySelected = isClipSel(c.id);
  const shiftRangeOnClick = isShift && !isCtrl && !!State.selectedClipId && State.selectedClipId !== c.id;
  const toggleOnClickRelease = isCtrl;
  const selectOnPlainClickRelease = isPlainClick && alreadySelected;

  if(!isProjectGuardDone()){
    if(isPlainClick && !alreadySelected) selectClip(c.id);
    ensureProjectSaved(); e.preventDefault(); return;
  }
  if(isPlainClick && !alreadySelected) selectClip(c.id);
  if(e.detail<2) jklReset();

  const selectedIds = (isClipSel(c.id) && State.selectedClipIds.length > 1)
    ? [...State.selectedClipIds]
    : [c.id];
  const grpClips = selectedIds
    .map(id => Seq.byId(id))
    .filter(item => item && !item.locked && !State.videoTracks[item.vtrack||0]?.locked);
  if(!grpClips.length) grpClips.push(c);

  const { followers, rippleMinDelta, rippleMaxDelta } = collectClipRippleFollowers(grpClips);
  const allClips = [...grpClips, ...followers];
  const grpById = new Map();
  const clipElById = new Map();
  const audioElById = new Map();
  for(const clip of allClips){
    grpById.set(clip.id, clip);
    const vEl = tlVtracks?.querySelector(`.clip-block[data-clip-id="${clip.id}"]`) || null;
    if(vEl) clipElById.set(clip.id, vEl);
    const aEls = tlAtracks ? [...tlAtracks.querySelectorAll(`.audio-clip-block:not(.external-audio-block)[data-clip-id="${clip.id}"]`)] : [];
    if(aEls.length) audioElById.set(clip.id, aEls);
  }
  const origSelected = grpClips.map(clip => ({
    id: clip.id, offset: clip.offset, in: clip.in, out: clip.out, speed: clip.speed, vtrack: clip.vtrack || 0, length: Seq.len(clip),
  }));
  const origFollowers = followers.map(clip => ({
    id: clip.id, offset: clip.offset, in: clip.in, out: clip.out, speed: clip.speed, vtrack: clip.vtrack || 0, length: Seq.len(clip),
  }));
  const baseSnaps = snapTargets(new Set());
  const snapsNormal = [...baseSnaps, ...Seq.snapEdges(grpClips.map(item => item.id))];
  const snapsRipple = [...baseSnaps, ...Seq.snapEdges(allClips.map(item => item.id))];

  drag = {
    mode: 'clip-move',
    clip: c,
    clipEl: clipElById.get(c.id) || clipEl,
    fromAudioBlock: !clipEl,
    grpClips,
    followers,
    grpById,
    clipElById,
    audioElById,
    origSelected,
    origFollowers,
    rippleMinDelta,
    rippleMaxDelta,
    rippleActive: Boolean(State.clipRippleMove) !== Boolean(isShift),
    shiftKey: isShift,
    shiftRangeOnClick,
    toggleOnClickRelease,
    selectOnPlainClickRelease,
    startX: e.clientX,
    startY: e.clientY,
    startScroll: tlScroll.scrollLeft,
    os: c.offset,
    ov: c.vtrack || 0,
    snapsNormal,
    snapsRipple,
    snaps: snapsNormal,
    gesture: beginRendererGesture('clip-move', {
      targets: allClips.map(clip => ({ target: clip, fields: ['offset', 'vtrack'] })),
      context: {
        startPoint: { x: e.clientX, y: e.clientY },
        modifiers: { alt: e.altKey, ctrl: isCtrl, shift: isShift },
      },
    }),
  };
  e.preventDefault();
}

tlScroll?.addEventListener?.('mousedown',e=>{
  if(e.button!==0)return;
  if(e.target.closest('#tlAudioSubDivider'))return;
  if(drag) cancelTimelineDrag();
  hideCtx();
  /* 影片序列區塊：拖曳=移動 offset（支援多選與波紋移動）、拖左右邊緣=修剪 in/out */
  const clipEl=e.target.closest('.clip-block');
  if(clipEl){
    const c=Seq.byId(clipEl.dataset.clipId); if(!c)return;
    startVideoClipPointerDown(e, c, clipEl);
    return;
  }
  const overlap=e.target.closest('.cue-overlap');
  let block=e.target.closest('.cue-block');
  
  if(overlap){
    const id1 = overlap.dataset.id1;
    const id2 = overlap.dataset.id2;
    const idx1 = State.cues.findIndex(c=>c.id===id1);
    const idx2 = State.cues.findIndex(c=>c.id===id2);
    const bottomId = idx1 < idx2 ? id1 : id2;
    const topId = idx1 < idx2 ? id2 : id1;
    
    let targetId = bottomId;
    if(State.selectedId === bottomId) targetId = topId;
    else if(State.selectedId === topId) targetId = bottomId;
    
    block = tlTracks.querySelector(`.cue-block[data-id="${targetId}"]`);
  }

  const rect=tlLayer.getBoundingClientRect();
  const x=e.clientX-rect.left, y=e.clientY-rect.top;
  if(block){
    const c=State.cues.find(z=>z.id===block.dataset.id); if(!c)return;
    if(State.tracks[c.track||0]?.locked){ beginLockedMediaScrub(e); return; }
    if(e.detail>=2 && !e.shiftKey){ selectCue(c.id); emit('cue:openEdit', c); e.preventDefault(); return; }
    const mode = e.target.classList.contains('edge')? (e.target.classList.contains('l')?'l':'r') : 'move';
    const isCtrl = e.ctrlKey||e.metaKey;
    const isPlainClick = !isCtrl && !e.shiftKey && !e.altKey;
    // 第一次拖曳前的儲存守衛（同步，不 await，避免拖曳殘留問題）。選取本身
    // 不會修改專案，所以要先反映；否則第一次點擊只會開提示，看起來像沒點中。
    if(!isProjectGuardDone()){
      if(isPlainClick) selectCue(c.id);
      ensureProjectSaved(); e.preventDefault(); return;
    }
    if(e.shiftKey && State.selectedId){
      // 同軌道範圍多選
      const tk=c.track||0;
      const anchor=State.cues.find(z=>z.id===State.selectedId);
      if(anchor&&(anchor.track||0)===tk){
        const list=State.cues.filter(z=>(z.track||0)===tk);
        const ai=list.findIndex(z=>z.id===State.selectedId), bi=list.findIndex(z=>z.id===c.id);
        if(ai>=0&&bi>=0){
          const lo=Math.min(ai,bi), hi=Math.max(ai,bi);
          // primary 明確保留錨點（範圍多選不換主選取）
          setSelection({ kind:'sub', ids:list.slice(lo,hi+1).map(z=>z.id), primary:State.selectedId });
          State.activeEdge='start';
          refreshSelectionUI();
          e.preventDefault(); return;
        }
      }
      // 不同軌道：保持現有選取不變
      e.preventDefault(); return;
    }
    // Ctrl/Cmd 已有複製行為；Alt 拖曳字幕區塊也複製，但不影響邊緣修剪。
    const isCopyDrag = mode==='move' && (e.altKey||isCtrl);
    // 已選中的字幕要等 mouseup 才判定是點擊或拖曳：多選時點擊會收斂成
    // 單選；已是單選時也要重新揭示列表列，避免使用者捲走後再點時間軸卻
    // 看不到該句。拖曳、修剪與修飾鍵操作都不走這條。
    const selectOnPlainClickRelease = mode==='move' && isPlainClick && isSel(c.id);
    if(isCtrl && mode!=='move'){ selectCue(c.id,{additive:true}); if(!isSel(c.id)){ e.preventDefault(); return; } }
    else if(!isCtrl && !isSel(c.id)) selectCue(c.id);
    const grpIds = (mode==='move' && isSel(c.id) && State.selectedIds.length>1) ? State.selectedIds : [c.id];
    const exSet=new Set(grpIds);
    let grpCues = [c];
    if (grpIds.length > 1) {
      const selected = new Map();
      for (const cue of State.cues) {
        if (exSet.has(cue.id)) selected.set(cue.id, cue);
      }
      grpCues = grpIds.map(id => selected.get(id)).filter(Boolean);
    }
    if(grpCues.some(cc => State.tracks[cc.track || 0]?.locked)){
      // 群組中包含鎖定軌道：僅允許選取，不允許拖曳移動
      e.preventDefault(); return;
    }
    const groupBounds = grpCues.length > 1 ? groupCueNeighborBounds(grpCues, exSet) : null;
    const visible = groupBounds ? new Map(Array.from(tlTracks.querySelectorAll('.cue-block'), el => [el.dataset.id, el])) : null;
    const grp = grpCues.map(cue => {
      const track = cue.track || 0;
      const bounds = groupBounds?.get(cue) || cueNeighborBounds(cue.start, cue.end, track, exSet);
      return { c:cue, el:visible ? visible.get(cue.id) : block, os:cue.start, oe:cue.end, ot:track,
        ...bounds, origStyle:cue.style ? {...cue.style} : undefined };
    });
    const selectionBefore={ids:[...State.selectedIds],primary:State.selectedId,activeEdge:State.activeEdge};
    const gesture=beginRendererGesture(mode,{
      targets:grp.map(item=>({target:item.c,fields:['start','end','track','style']})),
      context:{isCopyDrag,startPoint:{x:e.clientX,y:e.clientY},modifiers:{alt:e.altKey,ctrl:isCtrl,shift:e.shiftKey}},
    });
    // renderSubRow is part of the drag preview.  Cancellation must refresh the
    // same rows after model rollback, otherwise their TC/duration stays stale.
    const previewRowIds=grp.map(item=>item.c.id);
    gesture.addCancelEffect(()=>previewRowIds.forEach(renderSubRow));
    drag={c,mode,startX:e.clientX,startY:e.clientY,startScroll:tlScroll.scrollLeft,os:c.start,oe:c.end,ot:c.track||0,grp,
      exSet,snaps:snapTargets(exSet), isCtrl,isCopyDrag,selectOnPlainClickRelease,selectionBefore,
      gesture};
    tlTracks.querySelectorAll('.cue-overlap').forEach(el=>el.style.display='none'); // P3：拖曳開始隱藏重疊一次（拖曳期間不重建），免每 frame 全掃
    e.preventDefault(); return;
  }
  if(y<=RULER_H){ // 時間尺：拖曳移動播放點
    // 備註標記點擊偵測（時間尺範圍內 ±9px，依同時間點錯開位置精準命中該類別三角）
    if(State.notes.length){
      const hitNote=findRulerNoteHit(x);
      if(hitNote){
        const now=performance.now();
        if(_noteClickState&&_noteClickState.id===hitNote.id&&now-_noteClickState.t<400){
          emit('note:openInPanel', hitNote); _noteClickState=null;
        } else {
          _noteClickState={id:hitNote.id,t:now};
          emit('note:selectInPanel', hitNote);
        }
        requestPointerSeek(hitNote.time); updatePlayhead(); emit('render:videoSub'); emit('playhead:ensure');
        e.preventDefault(); return;
      }
    }
    if(State.sceneCutGuides){
      const cutTimes=getActiveTimelineSceneCutTimes();
      const hitCut=cutTimes.find(ct=>Math.abs(timeToX(ct)-x)<=6);
      if(hitCut!=null){
        requestPointerSeek(hitCut); updatePlayhead(); emit('render:videoSub'); emit('playhead:ensure');
        e.preventDefault(); return;
      }
    }
    const snaps = snapTargets(new Set());
    const currentThr = e.altKey ? 0 : 8/State.pxPerSec;
    const t = xToTime(x);
    const sn = snapVal(t, snaps, currentThr);
    requestPointerSeek(sn !== t ? sn : snapFrame(t)); updatePlayhead(); emit('render:videoSub');
    drag={mode:'scrub', snaps, gesture:beginRendererGesture('scrub',{context:{
      modifiers:{alt:e.altKey,ctrl:e.ctrlKey||e.metaKey,shift:e.shiftKey},
    }})}; e.preventDefault(); return;
  }
  const vH = vtracksHeight();
  const startArea = y < RULER_H + vH ? 'video' : (currentTrackFilter() === 'audio' || y < tracksTop() ? 'audio' : 'sub');
  drag={mode:'rubber',startArea,startX:e.clientX,startY:e.clientY,startScroll:tlScroll.scrollLeft,x0:x,y0:y,additive:e.ctrlKey||e.metaKey,
    gesture:beginRendererGesture('rubber',{context:{startPoint:{x:e.clientX,y:e.clientY},modifiers:{ctrl:e.ctrlKey||e.metaKey}}})};
  e.preventDefault();
});
let _autoScrollId = null;

function stopTimelineAutoScroll(){
  if(_autoScrollId) { cancelAnimationFrame(_autoScrollId); _autoScrollId = null; }
}

/* blur / pointercancel has no mouseup.  Preview edits must never escape that
   lifecycle: restore the captured fields, remove copy-drag clones, and redraw
   without recording history. */
function formatDragDelta(deltaSec){
  if(!Number.isFinite(deltaSec)) return '';
  const fps=getExactFps(State.fps||24);
  const frames=Math.round(deltaSec*fps);
  if(frames===0) return '0f';
  const sign=frames>0?'+':'';
  return `${sign}${frames}f (${sign}${deltaSec.toFixed(2)}s)`;
}
function activeScrubCueSnippet(t){
  const exactFps=getExactFps(State.fps||24);
  const frame=Math.max(0, Math.round((Number(t)||0)*exactFps));
  const activeTracks=State.tracks.slice(0, State.trackCount);
  const visibleAtT=subtitlePreviewIndex.visibleAtFrame(State.cues, exactFps, frame).filter(c=>{
    const tk=c.track||0;
    return tk>=0 && tk<State.trackCount && isSubtitleTrackPreviewVisible(activeTracks, tk, State.timelineLangTab);
  });
  if(!visibleAtT.length) return '';
  const prefTrack=State.listTrack>=0 && State.listTrack<State.trackCount
    && isSubtitleTrackPreviewVisible(activeTracks, State.listTrack, State.timelineLangTab)
    ? State.listTrack
    : -1;
  const hit=(prefTrack>=0 ? visibleAtT.find(c=>(c.track||0)===prefTrack) : null) || visibleAtT[0];
  if(!hit) return '';
  const trackCues=State.cues.filter(c=>c && (c.track||0)===(hit.track||0));
  const idx=trackCues.indexOf(hit)+1;
  const flat=String(hit.text||'').replace(/\s+/g,' ').trim();
  const short=flat.length>14 ? flat.slice(0,14)+'…' : flat;
  return `#${idx}${short?' '+short:''}`;
}
function updateTimelineDragHud({ x, time, label='', deltaSec=null, durationSec=null, snapTime=null, snippet='' }={}){
  const hud=typeof document!=='undefined' ? document.getElementById('tlDragHud') : null;
  if(!hud) return;
  const tc=secToEncore(Math.max(0, Number(time)||0), State.fps, State.dropFrame);
  const parts=[];
  if(label) parts.push(`<span class="tl-drag-hud-mode">${escapeHTML(label)}</span>`);
  parts.push(`<span class="tl-drag-hud-tc">${escapeHTML(tc)}</span>`);
  if(deltaSec!=null && Number.isFinite(deltaSec)){
    const deltaText=formatDragDelta(deltaSec);
    if(deltaText) parts.push(`<span class="tl-drag-hud-delta">${escapeHTML(deltaText)}</span>`);
  }
  if(durationSec!=null && Number.isFinite(durationSec) && durationSec>=0){
    parts.push(`<span class="tl-drag-hud-dur">${durationSec.toFixed(2)}s</span>`);
  }
  if(snapTime!=null){
    parts.push('<span class="tl-drag-hud-snap">吸附</span>');
  }
  if(snippet){
    parts.push(`<span class="tl-drag-hud-cue">${escapeHTML(snippet)}</span>`);
  }
  hud.innerHTML=parts.join('');
  hud.hidden=false;
  hud.classList.add('show');
  const vw=viewportW();
  const hudW=hud.offsetWidth || 170;
  const left=clamp((Number(x)||0) - hudW/2, 8, Math.max(8, vw - hudW - 8));
  hud.style.top=(RULER_H + 6)+'px';
  hud.style.transform=`translate3d(${Math.round(left)}px,0,0)`;
}
function hideTimelineDragHud(){
  const hud=typeof document!=='undefined' ? document.getElementById('tlDragHud') : null;
  if(!hud) return;
  hud.classList.remove('show');
  hud.hidden=true;
}

function cancelTimelineDrag(){
  if(!drag) return;
  const pending=drag;
  hideTimelineDragHud();
  try{
    pending.gesture?.cancel(pending);
  }finally{
    drag=null;
  }
}

const _handleDragUpdate = (e) => {
  if(!drag)return;
  const rect=tlLayer.getBoundingClientRect();
  const currentThr = drag.gesture.intent.modifiers.alt ? 0 : 8 / State.pxPerSec;
  const frameStep = 1 / getExactFps(State.fps || 24);
  if(drag.mode==='scrub'){
    drag.gesture.preview(()=>{
      const t = xToTime(e.clientX-rect.left);
      const sn = snapVal(t, drag.snaps, currentThr);
      const snapped = sn !== t;
      const targetTime = snapped ? sn : snapFrame(t);
      requestPointerSeek(targetTime);
      updatePlayhead(); emit('render:videoSub');
      updateSnapGuide(snapped ? sn : null);
      updateTimelineDragHud({
        x: timeToX(targetTime),
        time: targetTime,
        snapTime: snapped ? sn : null,
        snippet: activeScrubCueSnippet(targetTime),
      });
    });
    return;
  }
  // scrub 已在上方返回；rubber、字幕、影片與音訊都由同一門檻開始 preview lifecycle。
  if (!drag.gesture.hasMoved()) {
    drag.gesture.acceptSample({x:e.clientX,y:e.clientY},()=>{
      if (!(drag.isCopyDrag && drag.mode === 'move' && drag.grp)) return;
        // Clone cues
        const newIds = [];
        const copied = new Set();
        drag.grp.forEach(it => {
           const cloned = { ...it.c, id: newId(), style: it.c.style ? JSON.parse(JSON.stringify(it.c.style)) : undefined };
           State.cues.push(cloned);
           drag.gesture.addPreviewTarget(cloned,[],{added:true});
           copied.add(cloned);
           newIds.push(cloned.id);
           it.c = cloned;
        });
        const before=drag.selectionBefore;
        drag.gesture.addRollback(()=>{
          const ownsSelection=State.activeTrackKind==='sub' && State.selectedIds.length===newIds.length
            && newIds.every(id=>State.selectedIds.includes(id));
          State.cues=State.cues.filter(cue=>!copied.has(cue));
          if(ownsSelection){
            setSelection({kind:'sub',ids:before.ids,primary:before.primary});
            State.activeEdge=before.activeEdge;
          }else pruneSelection();
        });
        setSelection({ kind:'sub', ids:newIds });
        State.activeEdge = 'start';
        drag.exSet = new Set(newIds);
        drag.snaps = snapTargets(drag.exSet);
        // Re-render blocks so drag can update their DOM elements
        drawTimeline();
        drag.grp.forEach(it => {
           it.el = tlTracks.querySelector(`.cue-block[data-id="${it.c.id}"]`);
        });
      refreshSelectionUI();
    });
  }
  if(drag.gesture.kind==='rubber'){
    drag.gesture.preview(()=>{
      const currentX0 = drag.x0 - (tlScroll.scrollLeft - drag.startScroll);
      const x1=clamp(e.clientX-rect.left,0,viewportW()), y1=clamp(e.clientY-rect.top,0,tlLayer.clientHeight);
      const rb=$('tlRubber'); rb.style.display='block';
      rb.style.left=Math.min(currentX0,x1)+'px'; rb.style.top=Math.min(drag.y0,y1)+'px';
      rb.style.width=Math.abs(x1-currentX0)+'px'; rb.style.height=Math.abs(y1-drag.y0)+'px';
    });
    return;
  }
  if(!drag.gesture.hasMoved()) return; // 未超過門檻：單擊不應移動/縮放字幕
  drag.gesture.preview(()=>{
  let dt=(e.clientX-drag.startX + (tlScroll.scrollLeft - drag.startScroll))/State.pxPerSec;
  /* ---- 影片序列區塊拖曳 ---- */
  if(drag.gesture.kind==='clip'){
    if(drag.mode==='clip-move'){
      const shiftNow = typeof e.shiftKey === 'boolean' ? e.shiftKey : !!drag.shiftKey;
      drag.shiftKey = shiftNow;
      const ripple = Boolean(State.clipRippleMove) !== Boolean(shiftNow);
      drag.rippleActive = ripple;
      const targetTrackDelta = (drag.fromAudioBlock || vtracksHeight() <= 0) ? 0 : (clipTrackFromY(e.clientY) - drag.ov);
      const plan = planClipGroupGesturePreview({
        selected: drag.origSelected,
        followers: drag.origFollowers,
        deltaTime: dt,
        targetTrackDelta,
        videoTrackCount: vtrackCount(),
        lockedTracks: State.videoTracks.map(t => !!t?.locked),
        ripple,
        rippleMinDelta: drag.rippleMinDelta,
        rippleMaxDelta: drag.rippleMaxDelta,
        snaps: ripple ? drag.snapsRipple : drag.snapsNormal,
        snapThreshold: currentThr,
        snapFrame,
        frameStep,
      });
      updateSnapGuide(plan.snapTarget);
      for(const item of plan.items){
        const clip = drag.grpById.get(item.id);
        if(!clip) continue;
        clip.offset = item.offset;
        clip.vtrack = item.vtrack;
        const x1 = timeToX(clip.offset), x2 = timeToX(Seq.clipEnd(clip));
        const w = Math.max(6, x2 - x1);
        const vEl = drag.clipElById.get(item.id);
        if(vEl){
          vEl.style.left = x1 + 'px';
          vEl.style.width = w + 'px';
          if(tlVtracks){
            const row = tlVtracks.querySelector(`.vtrack-row[data-vtrack="${clip.vtrack||0}"]`);
            if(row && vEl.parentElement !== row) row.appendChild(vEl);
          }
        }
        const aEls = drag.audioElById.get(item.id);
        if(aEls){
          for(const aEl of aEls){
            aEl.style.left = x1 + 'px';
            aEl.style.width = w + 'px';
          }
        }
      }
      drawWave();
      const leadClip = drag.clip || drag.grpClips?.[0];
      if(leadClip){
        updateTimelineDragHud({
          x: timeToX(leadClip.offset),
          time: leadClip.offset,
          label: drag.rippleActive ? '連鎖移動' : '移動影片',
          deltaSec: leadClip.offset - drag.os,
          durationSec: Math.max(0, Seq.clipEnd(leadClip) - leadClip.offset),
          snapTime: plan.snapTarget,
        });
      }
      return;
    }
    const c=drag.clip;
    const targetTrack=clipTrackFromY(e.clientY);
    const plan=planClipGesturePreview({
      mode:drag.mode,
      original:{
        offset:drag.os,in:drag.oin,out:drag.oout,
        duration:Seq.sourceDuration(c),type:c.type,vtrack:drag.ov,speed:c.speed,reverse:c.reverse,
        fadeSourceOffset:drag.ofadeSourceOffset,fadeSourceLength:drag.ofadeSourceLength,
      },
      deltaTime:dt,
      targetTrack,
      targetTrackLocked:!!State.videoTracks[targetTrack]?.locked,
      snaps:drag.snaps,
      snapThreshold:currentThr,
      snapFrame,
      frameStep,
      leftLimit:drag.leftLim,
      rightLimit:drag.rightLim,
    });
    c.offset=plan.offset;
    c.in=plan.in;
    c.out=plan.out;
    c.vtrack=plan.vtrack;
    if(plan.fadeSourceLength!=null){ c.fadeSourceOffset=plan.fadeSourceOffset; c.fadeSourceLength=plan.fadeSourceLength; }
    updateSnapGuide(plan.snapTarget);
    const x1=timeToX(c.offset), x2=timeToX(Seq.clipEnd(c));
    drag.clipEl.style.left=x1+'px'; drag.clipEl.style.width=Math.max(6,x2-x1)+'px';
    const isLeftEdge = drag.mode === 'clip-l';
    const origEnd = drag.os + Math.max(0, (drag.oout - drag.oin) / (c.speed || 1));
    const edgeTime = isLeftEdge ? c.offset : Seq.clipEnd(c);
    updateTimelineDragHud({
      x: isLeftEdge ? x1 : x2,
      time: edgeTime,
      label: isLeftEdge ? '修剪開頭' : '修剪結尾',
      deltaSec: isLeftEdge ? (c.offset - drag.os) : (edgeTime - origEnd),
      durationSec: Math.max(0, Seq.clipEnd(c) - c.offset),
      snapTime: plan.snapTarget,
    });
    drawWave();
    return;
  }
  /* ---- 外部音訊素材拖曳 ----
     拖曳中只更新 DOM 預覽，放開時才寫回 Media；這樣不會每一個 mousemove 都重建
     AudioNode / cache，也避免波形在拖曳期間閃爍。 */
  if(drag.gesture.kind==='audio'){
    const plan=planAudioGesturePreview({
      mode:drag.mode,
      original:{offset:drag.os,in:drag.oin,out:drag.oout,duration:drag.duration,speed:drag.speed,reverse:drag.reverse},
      deltaTime:dt,
      snaps:drag.snaps,
      snapThreshold:currentThr,
      snapFrame,
      frameStep,
    });
    drag.preview={offset:plan.offset,in:plan.in,out:plan.out};
    updateSnapGuide(plan.snapTarget);
    const audioLen=Math.max(0,plan.out-plan.in)/drag.speed;
    const x1=timeToX(plan.offset), x2=timeToX(plan.offset+audioLen);
    const widthPx=Math.max(6,x2-x1)+'px';
    const els=drag.audioEls?.length?drag.audioEls:[drag.audioEl];
    for(const el of els){
      el.style.left=x1+'px';
      el.style.width=widthPx;
      el.classList.add('dragging');
    }
    const origAudioEnd=drag.os+Math.max(0,drag.oout-drag.oin)/drag.speed;
    const isAudioRight=drag.mode==='audio-r';
    const audioEdgeTime=isAudioRight ? (plan.offset+audioLen) : plan.offset;
    updateTimelineDragHud({
      x: isAudioRight ? x2 : x1,
      time: audioEdgeTime,
      label: drag.mode==='audio-move' ? '移動音訊' : (isAudioRight ? '音訊結尾' : '音訊開頭'),
      deltaSec: isAudioRight ? (audioEdgeTime - origAudioEnd) : (plan.offset - drag.os),
      durationSec: audioLen,
      snapTime: plan.snapTarget,
    });
    return;
  }
  const rawTrackDelta = drag.mode === 'move' ? (trackFromY(e.clientY) - drag.ot) : 0;
  const minCueTrack = Math.min(...drag.grp.map(it => it.ot));
  const maxCueTrack = Math.max(...drag.grp.map(it => it.ot));
  const reqCueTrackDelta = clamp(rawTrackDelta, -minCueTrack, Math.max(0, State.trackCount - 1 - maxCueTrack));
  const canCueChangeTrack = drag.grp.every(it => {
    const target = it.ot + reqCueTrackDelta;
    return target >= 0 && target < State.trackCount && !State.tracks[target]?.locked;
  });
  const effectiveCueTrackDelta = canCueChangeTrack ? reqCueTrackDelta : 0;
  const buildCueOriginals = (tDelta, tieDir = dt >= 0 ? 1 : -1) => {
    if (State.overwriteMode || drag.mode !== 'move' || (!drag.isCopyDrag && tDelta === 0)) {
      return drag.grp.map(item => ({
        start: item.os, end: item.oe, track: item.ot,
        prevEnd: item.prevEnd, nextStart: item.nextStart,
      }));
    }
    const exIds = drag.exSet || new Set(drag.grp.map(item => item.c.id));
    const probes = drag.grp.map(item => {
      const targetTrack = item.ot + tDelta;
      const ps = item.os + dt, pe = item.oe + dt;
      const pMid = (ps + pe) / 2;
      const hasMidTie = State.cues.some(c =>
        c.timed !== false && (c.track || 0) === targetTrack && !exIds.has(c.id) &&
        Math.abs((c.start + c.end) / 2 - pMid) <= 1e-6
      );
      const eps = hasMidTie ? (tieDir * 1e-5) : 0;
      return { item, start: ps + eps, end: pe + eps, track: targetTrack };
    });
    if (probes.length > 1) {
      const bMap = groupCueNeighborBounds(probes, exIds);
      return probes.map(p => {
        const b = bMap.get(p) || { prevEnd: 0, nextStart: Infinity };
        return { start: p.item.os, end: p.item.oe, track: p.item.ot, prevEnd: b.prevEnd, nextStart: b.nextStart };
      });
    }
    const p = probes[0];
    const b = p ? cueNeighborBounds(p.start, p.end, p.track, exIds) : { prevEnd: 0, nextStart: Infinity };
    return [{ start: p.item.os, end: p.item.oe, track: p.item.ot, prevEnd: b.prevEnd, nextStart: b.nextStart }];
  };
  const runCuePlan = (tDelta, tieDir) => planCueGesturePreview({
    mode: drag.mode,
    originals: buildCueOriginals(tDelta, tieDir),
    deltaTime: dt,
    targetTrackDelta: tDelta,
    trackCount: State.trackCount,
    lockedTracks: State.tracks.map(track => !!track?.locked),
    overwriteMode: State.overwriteMode,
    snaps: drag.snaps,
    snapThreshold: currentThr,
    snapFrame,
    frameStep,
  });
  let cuePlan = runCuePlan(effectiveCueTrackDelta, dt >= 0 ? 1 : -1);
  if (!State.overwriteMode && drag.mode === 'move') {
    if (effectiveCueTrackDelta !== 0 && cuePlan.trackDelta === 0) {
      cuePlan = runCuePlan(0, dt >= 0 ? 1 : -1);
    }
    if (drag.isCopyDrag && cuePlan.items.every((next, idx) =>
      next && next.track === drag.grp[idx].ot &&
      Math.abs(next.start - drag.grp[idx].os) <= 1e-6 &&
      Math.abs(next.end - drag.grp[idx].oe) <= 1e-6
    )) {
      const altPlan = runCuePlan(cuePlan.trackDelta, dt >= 0 ? -1 : 1);
      const altClear = altPlan.items.every((next, idx) =>
        next && !(next.track === drag.grp[idx].ot &&
          Math.abs(next.start - drag.grp[idx].os) <= 1e-6 &&
          Math.abs(next.end - drag.grp[idx].oe) <= 1e-6)
      );
      if (altClear) cuePlan = altPlan;
      else if (drag.lastValidCopyItems) {
        cuePlan = { ...cuePlan, items: drag.lastValidCopyItems };
      }
    }
    if (drag.isCopyDrag) {
      const exIds = drag.exSet || new Set(drag.grp.map(item => item.c.id));
      const noOverlap = cuePlan.items.every(next =>
        next && !State.cues.some(c =>
          c.timed !== false && !exIds.has(c.id) && (c.track || 0) === next.track &&
          c.start < next.end - 1e-6 && c.end > next.start + 1e-6
        )
      );
      if (noOverlap) drag.lastValidCopyItems = cuePlan.items;
      else if (drag.lastValidCopyItems) cuePlan = { ...cuePlan, items: drag.lastValidCopyItems };
    }
  }
  updateSnapGuide(cuePlan.snapTarget);
  drag.grp.forEach((item,index)=>{
    const next=cuePlan.items[index];
    if(!next)return;
    item.c.start=next.start;
    item.c.end=next.end;
    item.c.track=next.track;
    if(next.track!==item.ot){
      const oldEffStyle=effStyle({style:item.origStyle},State.tracks[item.ot]);
      const stylePlan=planCueStyleAssignment({
        cue:{style:item.origStyle},
        targetTrack:State.tracks[next.track],
        desiredStyle:oldEffStyle,
      });
      item.c.style=stylePlan.style;
    }else{
      item.c.style=item.origStyle;
    }
  });
  // 手勢預覽直接改動 cue 時間且尚未 emit 重繪事件，播放中的作用字幕須立刻更新。
  subtitlePreviewIndex.invalidate();
  syncSubtitleGutterPlayheadCues();
  
  // P3：拖曳期間只更新樣式，用 mousedown 快取的 element 參照（免每 frame 字串選擇器、免全掃 overlap）
  const rows = [...tlTracks.querySelectorAll('.tl-track')];
  const rowsByTrack = new Map(rows.map((r, i) => [r.dataset.track != null ? Number(r.dataset.track) : i, r]));
  for (const it of drag.grp) {
    const el = it.el;
    if (el) {
      const x1 = timeToX(it.c.start);
      const x2 = timeToX(it.c.end);
      el.style.left = x1 + 'px';
      el.style.width = Math.max(2, x2 - x1) + 'px';
      const targetRow = rowsByTrack.get(it.c.track || 0) || rows[Math.min(it.c.track || 0, rows.length - 1)];
      if (targetRow && el.parentElement !== targetRow) {
        targetRow.appendChild(el);
      }
    }
  }
  if(drag.c){
    renderSubRow(drag.c.id);
    const primaryItem = drag.grp.find(it => it.c === drag.c) || drag.grp[0];
    if(primaryItem){
      const isRight = drag.mode === 'r';
      const edgeTime = isRight ? primaryItem.c.end : primaryItem.c.start;
      const origEdge = isRight ? primaryItem.oe : primaryItem.os;
      const cueLabel = drag.isCopyDrag
        ? '複製字幕'
        : (drag.mode === 'l' ? '字幕開頭' : (isRight ? '字幕結尾' : (drag.grp.length > 1 ? `移動 ${drag.grp.length} 句` : '移動字幕')));
      updateTimelineDragHud({
        x: timeToX(edgeTime),
        time: edgeTime,
        label: cueLabel,
        deltaSec: edgeTime - origEdge,
        durationSec: Math.max(0, primaryItem.c.end - primaryItem.c.start),
        snapTime: cuePlan.snapTarget,
      });
    }
  }
  });
};

function updateSnapGuide(snTime = null) {
  const sg = document.getElementById('tlSnapGuide');
  if(!sg) return;
  if(snTime !== null) {
    sg.style.display = 'block';
    sg.style.left = timeToX(snTime) + 'px';
  } else {
    sg.style.display = 'none';
  }
}

let _hoverRafId = null;
let _pendingHoverEvent = null;
let _lastHoverFlushedAt = -Infinity;
function _applyHoverSnap(ev) {
  if (!ev || drag) return;
  const rect = tlLayer.getBoundingClientRect();
  const x = ev.clientX - rect.left;
  const y = ev.clientY - rect.top;
  const vH = vtracksHeight();
  const hoveredCut = !window._ctxOpen
    ? findHoveredTimelineSceneCut({
        x,
        y,
        rulerHeight: RULER_H,
        vtracksHeight: vH,
        isOnTrimEdge: ev.isOnTrimEdge,
        timeToX,
      })
    : null;
  if (hoveredCut != null) {
    updateSnapGuide(hoveredCut);
    updateSceneCutHoverPreview({
      cutTime: hoveredCut,
      cutClientX: rect.left + timeToX(hoveredCut),
      anchorTopClientY: rect.top + RULER_H + vH,
      minTopClientY: rect.top + RULER_H,
      scrollRect: tlScroll?.getBoundingClientRect?.() || null,
    });
    return;
  }
  hideSceneCutHoverPreview();
  const t = xToTime(x);
  const currentThr = ev.altKey ? 0 : 8 / State.pxPerSec;
  const sn = findHoverSnap(t, currentThr);
  if (sn !== t) updateSnapGuide(sn);
  else updateSnapGuide(null);
}

function _flushHoverSnap() {
  _hoverRafId = null;
  const ev = _pendingHoverEvent;
  _pendingHoverEvent = null;
  _lastHoverFlushedAt = performance.now();
  _applyHoverSnap(ev);
}

tlLayer?.addEventListener?.('mousemove', e => {
  if (drag) {
    _pendingHoverEvent = null;
    if (_hoverRafId !== null) { cancelAnimationFrame(_hoverRafId); _hoverRafId = null; }
    hideSceneCutHoverPreview();
    return; // dragging handles its own snap guide
  }
  const ev = {
    clientX: e.clientX,
    clientY: e.clientY,
    altKey: !!e.altKey,
    isOnTrimEdge: Boolean(e.target?.closest?.('.edge')),
  };
  const now = performance.now();
  // Leading-edge：單次移動即時反應（0ms 延遲）；同一 16ms 幀內的高頻連發才合批至下一個 VSync。
  if (_hoverRafId === null && (now - _lastHoverFlushedAt >= 16)) {
    _lastHoverFlushedAt = now;
    _applyHoverSnap(ev);
    return;
  }
  _pendingHoverEvent = ev;
  if (_hoverRafId === null) _hoverRafId = requestAnimationFrame(_flushHoverSnap);
});
tlLayer?.addEventListener?.('mouseleave', () => {
  _pendingHoverEvent = null;
  _lastHoverFlushedAt = -Infinity;
  if (_hoverRafId !== null) { cancelAnimationFrame(_hoverRafId); _hoverRafId = null; }
  hideSceneCutHoverPreview();
  if (!drag) updateSnapGuide(null);
});

if (typeof window !== 'undefined') {
window.addEventListener('mousemove',e=>{
  if(!drag)return;
  drag.lastEvent = e;
  drag.lastClientX = e.clientX;
  _handleDragUpdate(e);
  if(!drag?.gesture.isActive()){ hideTimelineDragHud(); drag=null; return; }
  if(!_autoScrollId) {
    const _autoScroll = () => {
      if(!drag) { _autoScrollId = null; return; }
      const r = tlScroll.getBoundingClientRect();
      const cx = drag.lastClientX;
      let dx = 0;
      if (cx < r.left + 60) dx = -Math.min(80, Math.max(20, (r.left + 60 - cx)));
      else if (cx > r.right - 60) dx = Math.min(80, Math.max(20, (cx - (r.right - 60))));
      if (dx !== 0) {
        tlScroll.scrollLeft += dx;
        if(drag.lastEvent) _handleDragUpdate(drag.lastEvent);
      }
      _autoScrollId = requestAnimationFrame(_autoScroll);
    };
    _autoScrollId = requestAnimationFrame(_autoScroll);
  }
});

// 只有已接受的時間變更消耗 I 的暫存終點；preview／取消仍保留原收尾資格。
function clearDraggedProvisionalEnds(pending){
  for(const {c,os,oe} of pending.grp){
    if(pending.isCopyDrag || c.start!==os || c.end!==oe) delete c._tempEnd;
  }
}

function confirmSubtitleDragRemoval(pending){
  if(pending.gesture.kind!=='cue'||!pending.gesture.hasMoved()) return false;
  const added=new Set(pending.isCopyDrag?pending.grp.map(item=>item.c):[]);
  const removed=planContainedCueRemovals(pending.grp.map(item=>item.c)).filter(cue=>!added.has(cue));
  if(!removed.length) return false;
  const fields=['start','end','track','style'];
  const patches=pending.grp.map(({c})=>({cue:c,values:new Map(fields.map(field=>[field,
    {present:Object.hasOwn(c,field),value:structuredClone(c[field])}]))}));
  const selection={ids:[...State.selectedIds],primary:State.selectedId,activeEdge:State.activeEdge};
  const label=pending.isCopyDrag?'複製字幕':pending.mode==='move'
    ?(pending.grp.length>1?`移動字幕 (${pending.grp.length}句)`:'移動字幕'+cueSuffix(pending.c))
    :'調整字幕時間'+cueSuffix(pending.c);
  // The completed pointer preview is a proposal. Restore it before showing the
  // count, so cancellation and background History see the original document.
  drag=null;
  pending.gesture.cancel(pending);
  requestSubtitleRemoval({targets:removed,title:'拖曳會覆蓋字幕',
    detail:'這次拖曳會完整覆蓋並移除其他字幕。',confirmLabel:'確認套用',commit:()=>{
      for(const {cue,values} of patches){
        for(const [field,{present,value}] of values){
          if(present) cue[field]=structuredClone(value);else delete cue[field];
        }
        if(added.has(cue)) State.cues.push(cue);
      }
      clearDraggedProvisionalEnds(pending);
      setSelection({kind:'sub',ids:selection.ids,primary:selection.primary});State.activeEdge=selection.activeEdge;
      sweepContainedCues(patches.map(patch=>patch.cue));
      sortCues();emit('render:all');recordHistory(label);
    }});
  return true;
}

window.addEventListener('mouseup',e=>{
  if(!drag)return;
  const pending=drag;
  hideTimelineDragHud();
  try{
  pending.gesture.commit(()=>{
  updateSnapGuide(null);
  stopTimelineAutoScroll();
  if(drag.gesture.kind==='rubber'){
    $('tlRubber').style.display='none';
    const rect=tlLayer.getBoundingClientRect();
    if(drag.gesture.hasMoved()){
      const currentX0 = drag.x0 - (tlScroll.scrollLeft - drag.startScroll);
      const x1=clamp(e.clientX-rect.left,0,viewportW()), y1=e.clientY-rect.top;
      const ta=xToTime(Math.min(currentX0,x1)), tb=xToTime(Math.max(currentX0,x1));
      const yMin=Math.min(drag.y0,y1), yMax=Math.max(drag.y0,y1);
      if(drag.startArea==='video' || drag.startArea==='audio'){
        const hitSet = new Set();
        const vH = vtracksHeight();
        if(vH > 0 && yMax >= RULER_H && yMin <= RULER_H + vH){
          const N = vtrackCount();
          for(let v=0; v<N; v++){
            if(State.videoTracks[v]?.locked) continue;
            const top = RULER_H + vtrackTop(v);
            const bot = top + vtrackH(v);
            if(yMax >= top && yMin <= bot){
              for(const c of State.clips){
                if((c.vtrack||0)===v && !c.locked && Seq.clipEnd(c)>=ta && c.offset<=tb) hitSet.add(c.id);
              }
            }
          }
        }
        const aTop = RULER_H + vH;
        const aBot = tracksTop();
        if(tlAtracks && aBot > aTop && yMax >= aTop && yMin <= aBot){
          const rbLeft = rect.left + Math.min(currentX0, x1);
          const rbRight = rect.left + Math.max(currentX0, x1);
          const rbTop = rect.top + yMin;
          const rbBot = rect.top + yMax;
          for(const el of tlAtracks.querySelectorAll('.audio-clip-block:not(.external-audio-block)')){
            const br = el.getBoundingClientRect();
            if(br.right >= rbLeft && br.left <= rbRight && br.bottom >= rbTop && br.top <= rbBot){
              const c = Seq.byId(el.dataset.clipId);
              if(c && !c.locked && !State.videoTracks[c.vtrack||0]?.locked) hitSet.add(c.id);
            }
          }
        }
        const hitIds = [...hitSet];
        const picked = drag.additive
          ? [...new Set([...(State.selectedClipIds||[]), ...hitIds])]
          : hitIds;
        if(picked.length) selectClips(picked);
        else if(!drag.additive) clearClipSelection();
      }else{
        const sc=tracksScrollTop();
        const hitTracks=tracksInYRange(Math.max(0,yMin-tracksTop()+sc),Math.max(0,yMax-tracksTop()+sc));
        const hit=State.cues.filter(c=>!State.tracks[c.track||0]?.locked&&c.timed!==false&&hitTracks.has(c.track||0)&&c.end>=ta&&c.start<=tb).map(c=>c.id);
        const picked = drag.additive
          ? [...State.selectedIds, ...hit.filter(id=>!State.selectedIds.includes(id))]
          : hit;
        setSelection({ kind:'sub', ids:picked });
        State.activeEdge='start';
        refreshSelectionUI();
        clearClipSelection(); // 框選字幕時取消影片段選取
      }
    }else{
      // 點時間軸空白：跳轉（Shift 時保留選取）
      if(drag.startArea==='video'){
        focusTrackKind('video', clipTrackFromY(e.clientY));
      }else if(drag.startArea==='audio'){
        focusTrackKind('audio');
      }else{
        const sc=tracksScrollTop();
        const tkIdx=yToTrack(Math.max(0,drag.y0-tracksTop()+sc));
        if(tkIdx>=0){ focusTrackKind('sub', tkIdx); } // 類別與「哪一軌」是同一條不變量，一次寫入
      }
      requestPointerSeek(xToTime(e.clientX-rect.left)); updatePlayhead(); emit('render:videoSub');
      if(!e.shiftKey){
        deselect('sub'); State.activeEdge='start';
        clearClipSelection();
        deselect('audio');
        refreshSelectionUI(); const st=$('stSel'); if(st) st.textContent='';
      }
    }
    refreshTrackGutterActive();
  }else if(drag.gesture.kind==='clip'){
    const moved=drag.gesture.hasMoved(), m=drag.mode, c=drag.clip;
    if(!moved){
      if(m==='clip-move'){
        if(drag.toggleOnClickRelease) selectClip(c.id, { additive:true });
        else if(drag.shiftRangeOnClick) selectClip(c.id, { range:true });
        else if(drag.selectOnPlainClickRelease || !isClipSel(c.id)) selectClip(c.id);
      }else{
        selectClip(c.id);
      }
      return;
    } // 未拖動＝點選該影片段（高亮，供上下鍵/Del）
    if(m==='clip-move'){
      const movedClips = drag.grpClips || [c];
      for(const clip of movedClips) Seq.commitSourceExtent(clip);
      if(!drag.rippleActive){
        Seq.resolveOverlaps(movedClips);
        Seq.compact();
      }
      Seq.sort(); Seq.recomputeDuration();
      const count = movedClips.length;
      const prefix = drag.rippleActive ? '連鎖移動影片' : '移動影片';
      recordHistory(count > 1 ? `${prefix}（${count} 段）` : `${prefix}：${c.name}`);
    }else{
      Seq.commitSourceExtent(c);
      Seq.sort(); Seq.recomputeDuration();
      recordHistory('修剪影片：'+c.name);
    }
    // 幾何變了 → 以目前播放頭重新解析映射（active clip 可能移走/縮短成間隙）
    Media.seek(Math.min(Media.displayTime(), State.duration||0));
    emit('render:videoSub'); emit('mpv:refreshSubs');
    drawTimeline();
  }else if(drag.gesture.kind==='audio'){
    const moved=drag.gesture.hasMoved(), mode=drag.mode, assetId=drag.audioAssetId, preview=drag.preview;
    try{
      if(drag.pointerId!=null&&drag.audioEl?.hasPointerCapture?.(drag.pointerId)) drag.audioEl.releasePointerCapture(drag.pointerId);
    }catch(_){}
    _ignoreAudioClickUntil=performance.now()+350;
    if(!moved){ selectExternalAudioClip(assetId); return; }
    if(mode==='audio-move'){
      runExternalAudioAction('moveExternalAudio',[assetId,preview.offset]);
    }else if(mode==='audio-l'){
      runExternalAudioAction('trimExternalAudio',[assetId,'start',preview.offset]);
    }else{
      runExternalAudioAction('trimExternalAudio',[assetId,'end',preview.offset+Math.max(0,preview.out-preview.in)/drag.speed]);
    }
  }else if(drag.mode!=='scrub'){
    const moved=drag.gesture.hasMoved(), m=drag.mode;
    if (!moved && drag.selectOnPlainClickRelease) {
      selectCue(drag.c.id);
    } else if (!moved && drag.isCtrl && m==='move') {
      selectCue(drag.c.id, {additive:true});
    } else if (moved) {
      clearDraggedProvisionalEnds(drag);
      sweepContainedCues(drag.grp.map(x=>x.c));
      sortCues(); emit('render:all');
      recordHistory(drag.isCopyDrag ? `複製字幕` : (m==='move'?(drag.grp.length>1?`移動字幕 (${drag.grp.length}句)`:'移動字幕'+cueSuffix(drag.c)):'調整字幕時間'+cueSuffix(drag.c)));
    }
  }
  },()=>!confirmSubtitleDragRemoval(pending));
  }finally{
    drag=null;
  }
});

window.addEventListener('blur',cancelTimelineDrag);
window.addEventListener('pointercancel',cancelTimelineDrag,true);
window.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
  if (drag) { e.preventDefault(); e.stopPropagation(); cancelTimelineDrag(); }
  else if (_rowResize) { e.preventDefault(); e.stopPropagation(); cancelRowResize(); }
  else if (_trackDrag) { e.preventDefault(); e.stopPropagation(); cancelTrackDrag(); }
}, true);
const _syncClipRippleShift = (e) => {
  if(e.key !== 'Shift' || !drag || drag.mode !== 'clip-move' || !drag.gesture?.hasMoved() || !drag.lastEvent) return;
  const nextShift = e.type === 'keydown';
  if(drag.shiftKey === nextShift) return;
  drag.shiftKey = nextShift;
  _handleDragUpdate({ clientX: drag.lastEvent.clientX, clientY: drag.lastEvent.clientY, shiftKey: nextShift });
};
window.addEventListener('keydown', _syncClipRippleShift);
window.addEventListener('keyup', _syncClipRippleShift);
}

/* 滾輪縮放（Ctrl）/ 平移 / 逐格 */
tlScroll?.addEventListener?.('wheel',e=>{
  if(e.ctrlKey||e.metaKey){
    e.preventDefault();
    const factor = Math.pow(2, -e.deltaY / 500);
    setZoom(State.pxPerSec * factor);
  } else if(e.shiftKey) {
    e.preventDefault();
    tlScroll.scrollLeft += (e.deltaY || e.deltaX);
  } else if(Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    // 原生觸控板水平滑動，讓瀏覽器自然處理平移
  } else {
    e.preventDefault();
    const frames = e.deltaY > 0 ? 1 : -1;
    nudge(frames / (State.fps || 30));
  }
},{passive:false});

/* ===== 磁吸 / 防重疊 工具（時間軸拖曳專用） ===== */

/* 這些操作和渲染共用同一份座標、縮放與重繪語意；保留在同一個時間軸引擎，
   避免 renderer ↔ mutator 相互 import 而形成循環依賴。 */
export function trackFromY(clientY){
  const rect=tlLayer.getBoundingClientRect();
  const y=clientY-rect.top-tracksTop()+tracksScrollTop();
  return yToTrack(Math.max(0,y));
}

export function addTrack(){
  const langTab = normalizeAudioLanguage(State.timelineLangTab || '');
  let created;
  if(langTab === 'zxx'){
    const meCount = State.tracks.filter(t => normalizeAudioLanguage(resolveSubtitleTrackMeta(t).effectiveAudioLanguage || '') === 'zxx').length;
    created = newTrack(`M&E-${pad(meCount + 1)}`, '', { audioLanguage: 'zxx' });
  }else if(langTab){
    const lbl = audioLanguageLabel(langTab) || langTab;
    const sameCount = State.tracks.filter(t => normalizeAudioLanguage(resolveSubtitleTrackMeta(t).effectiveAudioLanguage || '') === langTab).length;
    created = newTrack(`CH_${lbl}-${pad(sameCount + 1)}`, 'cmn', { audioLanguage: langTab });
  }else{
    created = newTrack();
  }
  State.tracks.push(created);
  syncTrackCount();
  const newIdx = State.tracks.length - 1;
  focusTrackKind('sub', newIdx);
  drawTimeline();
  emit('render:listTrackSel');
  emit('render:all');
  recordHistory('新增軌道');
}

export function removeTrack(i,expectedTrack=State.tracks[i]){
  if(!expectedTrack || State.tracks[i]!==expectedTrack) return;
  if(trackLocked(i, '刪除軌道')) return;
  const targets=State.cues.filter(c=>(c.track||0)===i),n=targets.length;
  const ownsWorkspace=Project.captureWorkspaceOwnership();
  const doRemove=()=>{
    if(!ownsWorkspace() || expectedTrack.locked) return false;
    i=State.tracks.indexOf(expectedTrack);
    if(i<0) return false;
    const current=State.cues.filter(c=>(c.track||0)===i);
    if(current.length!==targets.length || !targets.every(c=>current.includes(c))){showToast('軌道內容已變更，請重新確認刪除');return false;}
    // 刪軌也會改後續軌道的編號；先結束相交預覽，再核對使用者確認的內容。
    History.cancelPreviewsForTargets([...State.tracks.slice(i),...State.cues.filter(c=>(c.track||0)>=i)]);
    i=State.tracks.indexOf(expectedTrack);
    if(i<0 || expectedTrack.locked) return false;
    const afterCancel=State.cues.filter(c=>(c.track||0)===i);
    if(afterCancel.length!==targets.length || !targets.every(c=>afterCancel.includes(c))){showToast('軌道內容已變更，請重新確認刪除');return false;}
    State.cues=State.cues.filter(c=>(c.track||0)!==i);
    State.cues.forEach(c=>{ if((c.track||0)>i)c.track=(c.track||0)-1; });
    State.tracks.splice(i,1); syncTrackCount();
    if(State.listTrack===i)State.listTrack=-1; else if(State.listTrack>i)State.listTrack--;
    if(!State.cues.some(c=>c.id===State.selectedId)) State.activeEdge='start';
    pruneSelection();
    emit('render:listTrackSel'); emit('render:all'); drawTimeline(); recordHistory('刪除軌道');
    return true;
  };
  if(n>0){
    requestSubtitleRemoval({targets,title:`刪除軌道「${State.tracks[i].name}」`,
      detail:'刪除這條軌道時會一併移除其中的所有字幕。',commit:doRemove});
  } else { doRemove(); }
}

export function moveSelectedToTrack(target){
  const ids=State.selectedIds.length?State.selectedIds:[State.selectedId].filter(Boolean);
  if(!ids.length)return false;
  const targetTk=clamp(target,0,State.trackCount-1);
  const cues=ids.map(id=>State.cues.find(x=>x.id===id)).filter(Boolean);
  if(!moveCuesToTrack(cues,targetTk))return false;
  drawTimeline();
  return true;
}

export function moveSelectedToNewTrack(name, explicitCues=null){
  const cues=Array.isArray(explicitCues)
    ? [...new Set(explicitCues)].filter(c=>State.cues.includes(c))
    : (State.selectedIds.length?State.selectedIds:[State.selectedId].filter(Boolean))
      .map(id=>State.cues.find(x=>x.id===id)).filter(Boolean);
  if(!cues.length || cuesTrackLocked(cues,'移動字幕')) return null;
  const trackName=String(name||'').trim() || ('軌道 '+(State.tracks.length+1));
  const parsedName=parseSubtitleTrackName(trackName);
  const activeTabLang=normalizeAudioLanguage(State.timelineLangTab||'');
  const inheritedOpts=(!parsedName.audioLanguage && !parsedName.subtitleLanguage && activeTabLang)
    ? { audioLanguage: activeTabLang }
    : {};
  const created=newTrack(trackName, inheritedOpts);
  State.tracks.push(created);
  syncTrackCount();
  const targetTk=State.tracks.length-1;
  if(!moveCuesToTrack(cues,targetTk)){
    State.tracks.pop();
    syncTrackCount();
    return null;
  }
  emit('render:listTrackSel');
  drawTimeline();
  return { index:targetTk, track:created, count:cues.length };
}

export function setZoom(px,centerTime){
  setFirstLoad(false);
  const c = centerTime!=null?centerTime:Media.displayTime();
  State.pxPerSec=clamp(px,0.1,4000);
  const zb = $('zoomBar'); if (zb) zb.value = clamp(State.pxPerSec, 0.1, 4000);
  layoutTimeline();
  const target=c*State.pxPerSec - viewportW()/2;
  tlScroll.scrollLeft=clamp(target,0,Math.max(0,tlTotal()*State.pxPerSec-viewportW()));
  State.viewStart=tlScroll.scrollLeft/State.pxPerSec;
  drawTimeline();
}

export function zoomFit(){
  const vw=viewportW(); if(!vw) return;
  const timed=State.cues.filter(c=>c.timed!==false&&c.end>c.start);
  let t0,t1;
  if(timed.length){
    t0=Math.min(...timed.map(c=>c.start));
    t1=Math.max(...timed.map(c=>c.end));
  } else {
    t0=0; t1=State.duration>0?State.duration:1;
  }
  const dur=t1-t0; if(dur<=0)return;
  const MIN_PPS=Math.round(80*Math.pow(1.3,3));
  const ideal=(vw-40)/dur;
  const pps=clamp(Math.max(ideal,MIN_PPS),4,800);
  const vt=Media.displayTime();
  const center=clamp(vt,t0,t1);
  setZoom(pps,center);
}

export function zoomFitVideo(){
  const vw=viewportW(); if(!vw) return;
  const dur=State.duration>0?State.duration:1;
  const pps=(vw-40)/dur;
  setZoom(pps, dur/2);
}



export function doAddTrack() {
  addTrack();
}

export function zoomIn() {
  setZoom(State.pxPerSec * 1.3);
}

export function zoomOut() {
  setZoom(State.pxPerSec * 0.77);
}

export function toggleZoomFit() {
  if (window._lastZoomMode === 'fit') { zoomFitVideo(); window._lastZoomMode = 'video'; }
  else { zoomFit(); window._lastZoomMode = 'fit'; }
}

export function toggleTimelineTrackFilter(mode) {
  const target = mode === 'audio' || mode === 'sub' ? mode : 'all';
  State.timelineTrackFilter = currentTrackFilter() === target ? 'all' : target;
  syncTimelineTrackFilterButtons();
  drawTimeline();
}

export function toggleVideoTracks() {
  if (currentTrackFilter() !== 'all') {
    State.timelineTrackFilter = 'all';
    State.vtracksCollapsed = false;
  } else {
    State.vtracksCollapsed = !State.vtracksCollapsed;
  }
  syncTimelineTrackFilterButtons();
  drawTimeline();
}

export function toggleAllVisibility() {
  const hasHiddenAudio = Object.keys(State.audioHiddenLanes || {}).length > 0
    || Object.keys(State.audioOnlyMonitoredByLang || {}).length > 0;
  if (currentTrackFilter() === 'audio') {
    if (hasHiddenAudio) {
      State.audioHiddenLanes = {};
      State.audioOnlyMonitoredByLang = {};
      drawTimeline();
      showToast('已恢復顯示全部音軌');
    }
    return;
  }
  const anyVis = State.tracks.some(t => t.visible !== false) || State.videoTracks.some(t => t.visible !== false);
  State.tracks.forEach(t => t.visible = !anyVis);
  State.videoTracks.forEach(t => t.visible = !anyVis);
  if (anyVis === false && hasHiddenAudio) {
    State.audioHiddenLanes = {};
    State.audioOnlyMonitoredByLang = {};
  }
  recordHistory(anyVis ? '隱藏全部軌道' : '顯示全部軌道');
  Media.syncVideoTrackVisibility?.();
  drawTimeline(); emit('render:videoSub'); refreshMpvSubs();
}

export function toggleAllLock() {
  const extAudio = Media.externalAudioSources || [];
  const anyUnlocked = State.tracks.some(t => !t.locked) || State.videoTracks.some(t => !t.locked) || State.clips.some(c => !c.locked) || extAudio.some(a => !a.locked);
  State.tracks.forEach(t => t.locked = anyUnlocked);
  State.videoTracks.forEach(t => t.locked = anyUnlocked);
  State.clips.forEach(c => c.locked = anyUnlocked);
  extAudio.forEach(a => Media.setExternalAudioLocked(a.id,anyUnlocked));
  recordHistory(anyUnlocked ? '鎖定全部軌道' : '解鎖全部軌道');
  if (anyUnlocked) { clearSelection(); const el = document.getElementById('stSel'); if (el) el.textContent = ''; }
  drawTimeline();
  emit('render:checkPanel');
}

export function paintClipBlocks(container, displayList) {
  if (!container) return;
  container.innerHTML = '';
  
  const rowByV = [];
  for (const rowConfig of (displayList.rows || [])) {
    const row = document.createElement('div');
    row.className = 'vtrack-row' + (rowConfig.visible ? '' : ' hidden-tk');
    row.style.top = rowConfig.top + 'px';
    row.style.height = rowConfig.height + 'px';
    row.dataset.vtrack = rowConfig.vtrack;
    container.appendChild(row);
    rowByV[rowConfig.vtrack] = row;
  }

  for (const c of (displayList.clips || [])) {
    const row = rowByV[c.vtrack] || rowByV[0];
    if (!row) continue;
    const el = document.createElement('div');
    let cls = 'clip-block';
    if (c.active) cls += ' active';
    if (c.selected) cls += ' selected';
    if (c.locked) cls += ' locked';
    el.className = cls;
    el.style.left = c.x + 'px';
    el.style.width = Math.max(6, c.w) + 'px';
    el.dataset.clipId = c.id;
    el.dataset.vtrack = c.vtrack;
    
    try {
      const icon = c.frozen ? '🧊' : c.isImg ? '🖼️' : '🎬';
      const trimmedMarker = c.trimmed ? ' ✂' : '';
      const fadeMarker = c.hasFade ? ' ⌁' : '';
      const fxMarker = c.audioNormalizing ? ' ⏳' : (c.hasAudioLimiter ? ' 🎚' : '');
      const effects = [];
      const rate = Number.isFinite(Number(c.speed)) && Number(c.speed) > 0 ? Number(c.speed) : 1;
      if (!c.isImg && rate !== 1) effects.push({
        kind: 'speed', value: `${+rate.toFixed(3)}×`, title: `速度：${+(rate * 100).toFixed(3)}%（${+rate.toFixed(3)} 倍速）`,
        path: 'M4 17a8 8 0 1 1 16 0M12 13l4-4M4 17h16',
      });
      if (!c.isImg && c.reverse) effects.push({
        kind: 'reverse', value: '反轉', title: '反轉影片',
        path: 'm11 6-7 6 7 6V6Zm9 0-7 6 7 6V6Z',
      });
      let effectMarkers = '';
      if (effects.length) {
        el.classList.add('has-playback-effects');
        // 標記不接收 pointer；由區塊提供簡短 tooltip，修剪邊緣與拖曳保持原事件目標。
        el.title = effects.map(effect => effect.title).join('；');
        effectMarkers = `<div class="clip-effect-badges${c.w < 72 ? ' compact' : ''}">${effects.map(effect =>
          `<span class="clip-effect-badge ${effect.kind}" data-clip-effect="${effect.kind}" role="img" aria-label="${escapeHTML(effect.title)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${effect.path}"/></svg><span class="clip-effect-value">${effect.value}</span></span>`
        ).join('')}</div>`;
      }
      const cutMarks = Array.isArray(c.sceneCutOffsetsPx) && c.sceneCutOffsetsPx.length
        ? `<div class="clip-scene-cuts" aria-hidden="true">${c.sceneCutOffsetsPx.map(px => `<span class="clip-scene-cut-line" style="left:${px}px"></span>`).join('')}</div>`
        : '';
      el.innerHTML = `<div class="edge l"></div>${cutMarks}<div class="clip-label">${icon} ${c.escapedName}${trimmedMarker}${fadeMarker}${fxMarker}</div>${effectMarkers}<div class="edge r"></div>`;
      row.appendChild(el);
    } catch(err) {
      console.error('renderClipBlocks error on clip', c, err);
      el.innerHTML = `<div class="edge l"></div><div class="clip-label">⚠️ ERROR</div><div class="edge r"></div>`;
      row.appendChild(el);
    }
  }
}

export function paintSubtitleBlocks(trackRows, displayList) {
  const rowsByTrack = new Map();
  let hasTrackAttr = false;
  for (let idx = 0; idx < trackRows.length; idx++) {
    const row = trackRows[idx];
    row.querySelectorAll('.cue-block, .cue-overlap').forEach(e => e.remove());
    if (row?.dataset?.track != null) {
      hasTrackAttr = true;
      rowsByTrack.set(Number(row.dataset.track), row);
    } else {
      rowsByTrack.set(idx, row);
    }
  }
  const resolveRow = tk => rowsByTrack.has(tk)
    ? rowsByTrack.get(tk)
    : (hasTrackAttr ? null : trackRows[Math.min(tk, trackRows.length - 1)]);

  for (const c of (displayList.cues || [])) {
    const row = resolveRow(c.track);
    if (!row) continue;
    const el = document.createElement('div');
    let cls = 'cue-block';
    if (c.selected) cls += ' sel';
    if (c.selectedMulti) cls += ' multi';
    if (c.primary) cls += ' primary';
    if (c.hasStyle) cls += ' has-style';
    el.className = cls;
    el.style.left = c.x + 'px';
    el.style.width = Math.max(2, c.w) + 'px';
    el.dataset.id = c.id;
    if (c.hasStyle) el.dataset.hasStyle = '1';
    if (c.styleColor) el.dataset.styleColor = c.styleColor;
    if (c.styleVertical) el.dataset.styleVertical = '1';
    if (c.styleSig) el.dataset.styleSig = c.styleSig;
    if (c.styleTitle) el.title = c.styleTitle;
    const colorDot = c.styleColor
      ? `<span class="cue-style-dot" style="background:${escapeHTML(c.styleColor)}" title="字幕顏色：${escapeHTML(c.styleColor)}" aria-hidden="true"></span>`
      : '';
    const vertBadge = c.styleVertical ? '<span class="cue-style-vert" title="直書排版">直</span>' : '';
    const styleMarker = c.hasStyle ? '<span class="cue-style-star" title="此句有樣式覆蓋">✱ </span>' : '';
    const displayIndex = c.isLast ? `${c.cueIndex} ＃` : c.cueIndex;
    const idxHtml = c.cueIndex ? `<div style="padding:0 8px 0 12px;font-size:12px;font-weight:600;color:inherit;pointer-events:none;display:flex;align-items:center;">${displayIndex}</div>` : '';
    el.innerHTML = '<div class="edge l"></div><div style="flex:1;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;line-height:1.2;pointer-events:none;padding:0 6px;">' + colorDot + vertBadge + styleMarker + c.htmlText + '</div>' + idxHtml + '<div class="edge r"></div>';
    row.appendChild(el);
  }

  for (const ov of (displayList.overlaps || [])) {
    const row = resolveRow(ov.track);
    if (!row) continue;
    const el = document.createElement('div');
    el.className = 'cue-overlap';
    el.style.left = ov.x + 'px';
    el.style.width = Math.max(2, ov.w) + 'px';
    el.dataset.id1 = ov.id1;
    el.dataset.id2 = ov.id2;
    row.appendChild(el);
  }
}

export function paintClipWave(ctx, displayList) {
  const { Hpx, cvw, res, n, pk, dpr, timeToXMap, hasLimiter } = displayList;
  const gain = Number.isFinite(displayList.gain) && displayList.gain > 0 ? displayList.gain : 1;
  
  ctx.save();
  ctx.scale(dpr, dpr);
  const mid = Hpx / 2;
  const amp = Hpx * 1.2 * gain;
  
  ctx.strokeStyle = hasLimiter ? 'rgba(165,180,252,0.95)' : 'rgba(190,230,255,.5)';
  ctx.lineWidth = hasLimiter ? 1.2 : 1;
  ctx.beginPath();
  
  for (let cx = 0; cx < cvw; cx++) {
    const t1 = timeToXMap[cx];
    if(!Number.isFinite(t1) || n<=0) continue;
    const t2 = Number.isFinite(timeToXMap[cx + 1]) ? timeToXMap[cx + 1] : t1;
    const first=Math.floor(Math.min(t1,t2)*res),last=Math.floor(Math.max(t1,t2)*res);
    if(last<0 || first>=n) continue;
    const b=Math.max(0,first),b2=Math.min(n-1,last);
    let mn = pk[b * 2];
    let mx = pk[b * 2 + 1];

    for (let k = b + 1; k <= b2; k++) {
      if (pk[k * 2] < mn) mn = pk[k * 2];
      if (pk[k * 2 + 1] > mx) mx = pk[k * 2 + 1];
    }
    
    ctx.moveTo(cx + 0.5, mid - mx * amp);
    ctx.lineTo(cx + 0.5, mid - mn * amp);
  }
  
  ctx.stroke();
  ctx.restore();
}

export { RULER_H, ROW_H, tracksTop, tracksScrollTop, viewportW, 
  layoutTimeline, drawTimeline, drawRuler, niceStep, fmtTick, drawWave, renderTrackRows, renderCueBlocks,
  syncTimelineSelectionClasses,
  updatePlayhead,
  refreshTrackGutterActive,
  renderClipBlocks,
  collectTimelineWorkspaceLanguages,
  afterSequenceWorkspaceChanged,
  switchTimelineSequence,
  createTimelineSequence,
  renameTimelineSequence,
  deleteTimelineSequence,
};
