/* ==============================================================================
   SUB Tool — 多版本時間軸序列管理 (Multi-Sequence Version Timelines)
   ==============================================================================
   支援在同一專案內建立多個獨立的時間軸版本分頁（如 Premiere Pro 多個 Sequence）：
   - 可從現有版本完整複製、從特定發音語言時間軸複製（僅保留該語言音軌＋M&E＋該語言字幕）、
     保留影音清空字幕重打、或建立空白時間軸。
   - 各版本擁有獨立的影片剪輯段（切割／修剪／排序）、外掛音檔配置、音訊路由、字幕軌與字幕句、
     備註、輸出 In/Out 與各自獨立的 Undo/Redo 歷史堆疊，互不干擾。
   - 切換版本分頁時自動保留並跳轉至當下播放時間碼，同步更新畫面、監聽與字幕列表定位。
============================================================================== */

import {
  State,
  newTrack,
  syncTrackCount,
  ensureTrackCount,
  resetVideoTracks,
  normalizeAudioProject,
  newId,
  deselect,
  focusTrackKind,
  pruneSelection,
} from './state.js';
import { $, tlScroll } from './dom.js';
import { Seq } from './sequence.js';
import { Media } from './media.js';
import { History, syncCompareSnapshot } from './history.js';
import { exitSubModeForProjectSwitch } from './subtitle-model.js';
import { renderNotes } from './notes.js';
import { emit } from './events.js';
import { secToEncore } from './time.js';
import { escapeHTML } from './util.js';
import { showToast, openModal, closeModal } from './ui.js';
import { requestConfirmation } from './confirmation-dialog.js';
import { showCtx } from './menus.js';
import { menuLabel } from './ui-icons.js';
import { isSubtitleTrackInLanguageTab, resolveSubtitleTrackMeta } from './subtitle-groups.js';
import audioGroups from '../shared/audio-groups.cjs';

const {
  audioLanguageInfo,
  audioLanguageLabel,
  normalizeAudioLanguage,
  inferSourceGroupsFromMap,
  audioLanguageGroupMeta,
  normalizeMonitorState,
} = audioGroups;

export const DEFAULT_SEQUENCE_ID = 'seq1';
export const DEFAULT_SEQUENCE_NAME = '主序列';

let _seqIdCounter = 2;
let _seqClipCounter = 1;

function nextSequenceId(existingIds = new Set()) {
  let id = '';
  do {
    id = `seq${_seqIdCounter++}`;
  } while (existingIds.has(id));
  existingIds.add(id);
  return id;
}

function reserveSequenceId(rawId, used) {
  const clean = typeof rawId === 'string' ? rawId.trim() : '';
  const m = /^seq(\d+)$/i.exec(clean);
  if (m) {
    const n = parseInt(m[1], 10) + 1;
    if (Number.isFinite(n) && n > _seqIdCounter) _seqIdCounter = n;
  }
  if (clean && !used.has(clean)) {
    used.add(clean);
    return clean;
  }
  return nextSequenceId(used);
}

function inferExternalSourceLanguage(extSource, audioProject) {
  const srcId = extSource?.audioSourceId;
  const sm = srcId ? audioProject?.sourceMaps?.[srcId] : null;
  const hasExplicitGroups = Array.isArray(sm?.groups) && sm.groups.length > 0;
  if (hasExplicitGroups) {
    const savedGroups = inferSourceGroupsFromMap(sm, { allowFilename: false });
    const enabledGroups = savedGroups.filter(sg => sg.enabled !== false);
    const voiceGrp = enabledGroups.find(sg => {
      const m = audioLanguageGroupMeta(sg.language, sg.role);
      return Boolean(m.language && !m.isMe);
    });
    if (voiceGrp) return normalizeAudioLanguage(voiceGrp.language);
    if (enabledGroups.length && enabledGroups.every(sg => audioLanguageGroupMeta(sg.language, sg.role).isMe)) {
      return 'zxx';
    }
    return '';
  }
  const routedBusIds = new Set(
    (sm?.channels || [])
      .filter(r => r && r.enabled !== false && Array.isArray(r.busIds))
      .flatMap(r => r.busIds.map(String))
  );
  if (routedBusIds.size) {
    const otherUsedBusIds = new Set();
    for (const [otherId, otherMap] of Object.entries(audioProject?.sourceMaps || {})) {
      if (String(otherId) === String(srcId)) continue;
      for (const r of otherMap?.channels || []) {
        if (r?.enabled === false) continue;
        for (const bid of r?.busIds || []) otherUsedBusIds.add(String(bid));
      }
    }
    const ownerStreams = (audioProject?.exportLayout?.streams || []).filter(s =>
      !s?.derivedFrom
      && Array.isArray(s?.busIds) && s.busIds.length > 0
      && s.busIds.some(bid => routedBusIds.has(String(bid)))
      && !s.busIds.some(bid => otherUsedBusIds.has(String(bid)))
    );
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

function sourceNameByAudioSourceId(snap) {
  const map = new Map();
  for (const clip of snap?.clips || []) {
    const sid = clip?.audioSourceId || clip?.audioSrc || (clip?.primary ? 'video' : '');
    if (sid && clip?.name && !map.has(String(sid))) map.set(String(sid), String(clip.name));
  }
  for (const ext of snap?.externalAudioState || []) {
    const sid = ext?.audioSourceId;
    if (sid && ext?.name && !map.has(String(sid))) map.set(String(sid), String(ext.name));
  }
  return map;
}

function currentExternalAudioSnapshot() {
  let live = [];
  try { live = Media.externalAudio?.list?.() || []; } catch {}
  if (Array.isArray(live) && live.length) return structuredClone(live);
  return structuredClone(Array.isArray(State.externalAudioState) ? State.externalAudioState : []);
}

/**
 * 擷取目前作用中時間軸的完整純資料快照（供封存至非作用中版本、複製版本或專案存檔）。
 */
export function captureActiveSequenceSnapshot() {
  const committed = History.committedSnapshot({
    clips: Seq.snapshot(),
    externalAudioState: currentExternalAudioSnapshot(),
  });
  return {
    tracks: structuredClone(committed.tracks || []),
    trackCount: (committed.tracks || []).length,
    cues: structuredClone(committed.cues || []),
    clips: structuredClone(committed.clips || []),
    videoTracks: structuredClone(
      Array.isArray(committed.videoTracks) && committed.videoTracks.length
        ? committed.videoTracks
        : [{ name: '視訊軌 1', visible: true, locked: false }],
    ),
    audioProject: normalizeAudioProject(structuredClone(committed.audioProject)),
    externalAudioState: structuredClone(committed.externalAudioState || []),
    notes: structuredClone(committed.notes || []),
    sceneCuts: structuredClone(committed.sceneCuts || []),
    exportIn: committed.exportIn ?? null,
    exportOut: committed.exportOut ?? null,
    vtracksCollapsed: !!State.vtracksCollapsed,
  };
}

export function ensureTimelineSequencesInitialized() {
  if (!Array.isArray(State.timelineSequences) || !State.timelineSequences.length) {
    State.timelineSequences = [{
      id: DEFAULT_SEQUENCE_ID,
      name: DEFAULT_SEQUENCE_NAME,
      snapshot: null,
      history: null,
      view: null,
    }];
    State.activeSequenceId = DEFAULT_SEQUENCE_ID;
    return State.timelineSequences;
  }
  if (!State.timelineSequences.some(s => s.id === State.activeSequenceId)) {
    State.activeSequenceId = State.timelineSequences[0].id;
  }
  return State.timelineSequences;
}

export function resetTimelineSequences(name = DEFAULT_SEQUENCE_NAME) {
  _seqIdCounter = 2;
  State.timelineSequences = [{
    id: DEFAULT_SEQUENCE_ID,
    name: String(name || DEFAULT_SEQUENCE_NAME).trim() || DEFAULT_SEQUENCE_NAME,
    snapshot: null,
    history: null,
    view: null,
  }];
  State.activeSequenceId = DEFAULT_SEQUENCE_ID;
}

export function hasMultipleOrRenamedSequences() {
  ensureTimelineSequencesInitialized();
  if (State.timelineSequences.length > 1) return true;
  const only = State.timelineSequences[0];
  return Boolean(only && only.name && only.name !== DEFAULT_SEQUENCE_NAME);
}

/**
 * 將目前即時 State 同步回目前作用中版本的記錄（切換分頁或存檔前呼叫）。
 */
export function syncActiveSequenceRecord({ includeHistory = true } = {}) {
  ensureTimelineSequencesInitialized();
  const active = State.timelineSequences.find(s => s.id === State.activeSequenceId) || State.timelineSequences[0];
  if (!active) return null;
  const snapshot = captureActiveSequenceSnapshot();
  // 讓 Media 記住網頁版外部音檔 File 參照，切去別的版本再切回來仍可無縫重掛
  emit('audio:externalSnapshot', { snapshot });
  active.snapshot = snapshot;
  active.view = {
    langTab: State.timelineLangTab || '',
    trackFilter: State.timelineTrackFilter || 'all',
    pxPerSec: State.pxPerSec || 80,
    viewStart: State.viewStart || 0,
    listTrack: State.listTrack || 0,
    subtitleGroupCollapsed: structuredClone(State.subtitleGroupCollapsed || {}),
    audioLanguageCollapsed: structuredClone(State.audioLanguageCollapsed || {}),
    audioHiddenLanes: structuredClone(State.audioHiddenLanes || {}),
    audioOnlyMonitoredByLang: structuredClone(State.audioOnlyMonitoredByLang || {}),
    langTabMonitorSnapshot: State._langTabMonitorSnapshot ? structuredClone(State._langTabMonitorSnapshot) : null,
  };
  if (includeHistory) {
    active.history = {
      stack: History.stack.slice(),
      hi: History.hi,
    };
  }
  return active;
}

/**
 * 列出指定版本快照內可單獨抽出的發音語言清單（供「從某語言複製為新版本」選單使用）。
 */
export function listLanguagesInSequenceSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return [];
  const byCode = new Map();
  const ensureLang = (raw, isMe = false) => {
    const code = isMe ? 'zxx' : normalizeAudioLanguage(raw || '');
    if (!code) return null;
    let item = byCode.get(code);
    if (!item) {
      const meta = audioLanguageGroupMeta(code, code === 'zxx' ? '2.0ME' : '');
      const info = audioLanguageInfo(code);
      item = {
        code,
        label: code === 'zxx' ? 'M&E' : (info?.label || meta.label || audioLanguageLabel(code) || code),
        color: code === 'zxx' ? (meta.color || '#22c55e') : (info?.color || meta.color || '#38bdf8'),
        orderRank: meta.orderRank,
        isMe: code === 'zxx',
        audioCount: 0,
        subCount: 0,
        dormantMeCount: 0,
      };
      byCode.set(code, item);
    }
    return item;
  };

  const ap = snap.audioProject;
  const nameBySrcId = sourceNameByAudioSourceId(snap);
  for (const stream of ap?.exportLayout?.streams || []) {
    const meta = audioLanguageGroupMeta(stream?.language, stream?.role);
    if (meta.isMe) {
      const it = ensureLang('zxx', true);
      if (it) it.audioCount += 1;
    } else if (meta.language) {
      const it = ensureLang(meta.language, false);
      if (it) it.audioCount += 1;
    }
  }
  for (const [sid, sm] of Object.entries(ap?.sourceMaps || {})) {
    const sourceName = nameBySrcId.get(String(sid)) || '';
    const savedGroups = inferSourceGroupsFromMap(sm, { sourceName, allowFilename: false });
    for (const g of savedGroups.filter(item => item.enabled !== false)) {
      const meta = audioLanguageGroupMeta(g?.language, g?.role);
      if (meta.isMe) {
        const it = ensureLang('zxx', true);
        if (it) it.audioCount = Math.max(it.audioCount, 1);
      } else if (meta.language) {
        const it = ensureLang(meta.language, false);
        if (it) it.audioCount = Math.max(it.audioCount, 1);
      }
    }
    // 即使母帶中的 M&E 編組（如 20FM+20ME+51FM+51ME.mov 的 2.0ME / 5.1ME）在主時間軸暫未勾選，
    // 仍允許一鍵將 M&E 當作獨立語言版本抽出放到新的時間軸分頁上！
    const allPotentialGroups = inferSourceGroupsFromMap(sm, { sourceName, allowFilename: true });
    const dormantMe = allPotentialGroups.filter(g => audioLanguageGroupMeta(g?.language, g?.role).isMe);
    if (dormantMe.length) {
      const it = ensureLang('zxx', true);
      if (it && it.audioCount === 0) it.dormantMeCount += dormantMe.length;
    }
  }
  for (const ext of snap.externalAudioState || []) {
    const lang = inferExternalSourceLanguage(ext, ap);
    if (lang) {
      const it = ensureLang(lang, lang === 'zxx');
      if (it) it.audioCount += 1;
    }
  }
  for (const track of snap.tracks || []) {
    const subMeta = resolveSubtitleTrackMeta(track);
    const subLang = normalizeAudioLanguage(subMeta.effectiveAudioLanguage || '');
    if (subLang) {
      const it = ensureLang(subLang, subLang === 'zxx');
      if (it) it.subCount += 1;
    }
  }

  return [...byCode.values()].sort((a, b) => a.orderRank - b.orderRank);
}

/**
 * 依指定模式從來源快照建立獨立新版本快照：
 * - `mode === 'full'`：完整深拷貝（含全部影片段、外掛音檔、音訊配線、所有字幕與備註）
 * - `mode === 'lang:<code>'`：從指定語言時間軸複製（保留影片剪輯＋該語言音軌與 M&E＋該語言字幕，排除其他語音與字幕）
 * - `mode === 'media-only'`：保留影片與音軌剪輯，清空字幕與備註供重新打點
 * - `mode === 'blank'`：空白序列時間軸
 */
export function buildDerivedSequenceSnapshot(sourceSnap, { mode = 'full' } = {}) {
  if (mode === 'blank' || !sourceSnap) {
    return {
      tracks: [newTrack('軌道 1')],
      trackCount: 1,
      cues: [],
      clips: [],
      videoTracks: [{ name: '視訊軌 1', visible: true, locked: false }],
      audioProject: normalizeAudioProject({ buses: [], sourceMaps: {}, exportLayout: { streams: [] } }),
      externalAudioState: [],
      notes: [],
      sceneCuts: [],
      exportIn: null,
      exportOut: null,
      vtracksCollapsed: false,
    };
  }

  const base = structuredClone(sourceSnap);
  // 重新指派 cue 與 note id，確保跨版本編輯與比對完全獨立
  if (mode === 'media-only') {
    base.tracks = [newTrack('軌道 1')];
    base.trackCount = 1;
    base.cues = [];
    base.notes = [];
    return base;
  }

  if (typeof mode === 'string' && mode.startsWith('lang:')) {
    const targetLang = normalizeAudioLanguage(mode.slice(5));
    if (targetLang) {
      const isTargetMe = targetLang === 'zxx';
      const nameBySrcId = sourceNameByAudioSourceId(base);

      // 1. 篩選外掛音檔：M&E 版本僅留 M&E 外掛音檔；語音版本僅留該語言外掛音檔（不再夾帶 M&E 或其他語音）
      const anyTypedExt = (base.externalAudioState || []).some(ext => Boolean(inferExternalSourceLanguage(ext, base.audioProject)));
      const removedSourceIds = new Set();
      base.externalAudioState = (base.externalAudioState || []).filter(ext => {
        const lang = inferExternalSourceLanguage(ext, base.audioProject);
        const keep = isTargetMe
          ? lang === 'zxx'
          : (!lang ? !anyTypedExt : lang === targetLang);
        if (!keep && ext?.audioSourceId) removedSourceIds.add(String(ext.audioSourceId));
        return keep;
      });
      if (base.externalAudioState.length && base.externalAudioState.every(ext => ext.enabled === false)) {
        base.externalAudioState.forEach(ext => { ext.enabled = true; });
      }

      // 2. 清理並重配音訊路由：
      //    - 語音版本（如英語／國語）：停用其他語音與 M&E 編組及配線
      //    - M&E 版本（zxx）：停用所有語音（FM）編組及配線，並自動啟用且接通母帶中的 M&E 編組（如 2.0ME / 5.1ME）
      const ap = normalizeAudioProject(base.audioProject);
      for (const sid of removedSourceIds) {
        delete ap.sourceMaps[sid];
      }

      const meGroupsToAutoRoute = [];
      for (const [sid, sm] of Object.entries(ap.sourceMaps || {})) {
        if (!sm || typeof sm !== 'object') continue;
        const sourceName = nameBySrcId.get(String(sid)) || '';
        if (isTargetMe) {
          const allGroups = inferSourceGroupsFromMap(sm, { sourceName, allowFilename: true });
          const hasMeGroup = allGroups.some(g => audioLanguageGroupMeta(g?.language, g?.role).isMe);
          if (hasMeGroup) {
            sm.groups = allGroups.map(g => {
              const isMeGrp = audioLanguageGroupMeta(g?.language, g?.role).isMe;
              return {
                ...g,
                language: isMeGrp ? 'zxx' : (g.language || ''),
                enabled: isMeGrp,
              };
            });
            const meChKeys = new Set();
            for (const g of sm.groups) {
              if (!g.enabled) continue;
              for (const ch of g.channels || []) {
                meChKeys.add(`${Math.max(0, Number(ch.sourceStream) || 0)}:${Math.max(0, Number(ch.sourceChannel) || 0)}`);
              }
            }
            if (Array.isArray(sm.channels)) {
              for (const r of sm.channels) {
                const key = `${Math.max(0, Number(r.sourceStream) || 0)}:${Math.max(0, Number(r.sourceChannel) || 0)}`;
                if (!meChKeys.has(key)) {
                  r.enabled = false;
                  r.busIds = [];
                }
              }
            }
            // 檢查已啟用的 M&E 編組是否尚未配線（例如在主時間軸原本未勾選 M&E），若是則排入自動建軌接線
            for (const g of sm.groups.filter(item => item.enabled)) {
              const allRouted = (g.channels || []).length > 0 && (g.channels || []).every(ch => {
                const route = (sm.channels || []).find(
                  r => Number(r.sourceStream) === Number(ch.sourceStream) && Number(r.sourceChannel) === Number(ch.sourceChannel),
                );
                return route && route.enabled !== false && Array.isArray(route.busIds) && route.busIds.length > 0;
              });
              if (!allRouted) {
                meGroupsToAutoRoute.push({ sm, group: g });
              }
            }
            // 確保攜帶 M&E 聲道的影片片段在新 M&E 版本中不處於靜音狀態
            for (const clip of base.clips || []) {
              const cSid = clip?.audioSourceId || clip?.audioSrc || (clip?.primary ? 'video' : '');
              if (String(cSid) === String(sid) && clip.muted) clip.muted = false;
            }
          }
        } else if (Array.isArray(sm.groups) && sm.groups.length) {
          const disabledChannelKeys = new Set();
          for (const g of sm.groups) {
            const meta = audioLanguageGroupMeta(g?.language, g?.role);
            if (meta.isMe || (meta.language && meta.language !== targetLang)) {
              g.enabled = false;
              for (const ch of g.channels || []) {
                disabledChannelKeys.add(`${Math.max(0, Number(ch.sourceStream) || 0)}:${Math.max(0, Number(ch.sourceChannel) || 0)}`);
              }
            }
          }
          if (disabledChannelKeys.size && Array.isArray(sm.channels)) {
            for (const r of sm.channels) {
              const key = `${Math.max(0, Number(r.sourceStream) || 0)}:${Math.max(0, Number(r.sourceChannel) || 0)}`;
              if (disabledChannelKeys.has(key)) {
                r.enabled = false;
                r.busIds = [];
              }
            }
          }
        }
      }

      if (isTargetMe && meGroupsToAutoRoute.length) {
        // 為原本未勾選的 M&E 編組建立乾淨獨立的專案 A 軌與 M&E 輸出群組
        const newBuses = [];
        const newStreams = [];
        let busCounter = 1;
        let streamCounter = 1;
        for (const { sm, group } of meGroupsToAutoRoute) {
          const grpBusIds = [];
          for (const ch of group.channels || []) {
            const bid = `ab_me_${busCounter++}`;
            newBuses.push({ id: bid, name: `音訊軌 ${newBuses.length + 1}`, visible: true, locked: false, muted: false, solo: false, volume: 1 });
            grpBusIds.push(bid);
            const route = (sm.channels || []).find(
              r => Number(r.sourceStream) === Number(ch.sourceStream) && Number(r.sourceChannel) === Number(ch.sourceChannel),
            );
            if (route) {
              route.enabled = true;
              route.busIds = [bid];
            }
          }
          if (grpBusIds.length) {
            newStreams.push({
              id: `out_me_${streamCounter++}`,
              name: group.name || group.role || 'M&E',
              role: group.role || (grpBusIds.length === 6 ? '5.1ME' : '2.0ME'),
              layout: group.layout || (grpBusIds.length === 6 ? '5.1' : (grpBusIds.length === 2 ? 'stereo' : 'mono')),
              language: 'zxx',
              busIds: grpBusIds,
            });
          }
        }
        if (newBuses.length) {
          ap.buses = newBuses;
          ap.exportLayout = { ...(ap.exportLayout || {}), streams: newStreams };
        }
      } else {
        // 計算剩餘仍被有效配線使用的專案 bus，過濾掉不屬於目標語言／M&E 的專案輸出群組
        const activeFedBusIds = new Set();
        for (const sm of Object.values(ap.sourceMaps || {})) {
          for (const r of sm?.channels || []) {
            if (r && r.enabled !== false && Array.isArray(r.busIds)) {
              for (const bid of r.busIds) activeFedBusIds.add(String(bid));
            }
          }
        }
        if (Array.isArray(ap.exportLayout?.streams)) {
          const filteredStreams = ap.exportLayout.streams.filter(stream => {
            const meta = audioLanguageGroupMeta(stream?.language, stream?.role);
            if (isTargetMe) {
              if (meta.isMe) return true;
              if (!meta.language && Array.isArray(stream?.busIds) && stream.busIds.some(bid => activeFedBusIds.has(String(bid)))) {
                stream.language = 'zxx';
                return true;
              }
              return false;
            }
            if (meta.isMe) return false;
            if (meta.language) return meta.language === targetLang;
            const hasFedBus = Array.isArray(stream?.busIds) && stream.busIds.some(bid => activeFedBusIds.has(String(bid)));
            if (hasFedBus) {
              stream.language = targetLang;
              return true;
            }
            return false;
          });
          if (filteredStreams.length) ap.exportLayout.streams = filteredStreams;
        }
      }

      ap.monitor = normalizeMonitorState({ ...(ap.monitor || {}), mode: 'all', groupIds: [] }, ap.exportLayout?.streams || []);
      base.audioProject = normalizeAudioProject(ap);

      // 3. 篩選字幕軌與字幕句：M&E 版本僅留 zxx 字幕軌（若無則給一條乾淨空白 M&E 字幕軌）；語音版本僅留該語音對應字幕軌
      const srcTracks = Array.isArray(base.tracks) ? base.tracks : [];
      const keptOldIndices = srcTracks
        .map((_, idx) => idx)
        .filter(idx => isSubtitleTrackInLanguageTab(srcTracks, idx, targetLang));
      if (keptOldIndices.length) {
        const indexMap = new Map(keptOldIndices.map((oldIdx, newIdx) => [oldIdx, newIdx]));
        const keptTracks = keptOldIndices.map(oldIdx => structuredClone(srcTracks[oldIdx]));
        if (keptTracks.every(t => t.visible === false)) {
          keptTracks.forEach(t => { t.visible = true; });
        }
        base.tracks = keptTracks;
        base.trackCount = keptTracks.length;
        base.cues = (base.cues || [])
          .filter(c => indexMap.has(c.track || 0))
          .map(c => ({ ...c, id: newId(), track: indexMap.get(c.track || 0) }));
      } else if (isTargetMe) {
        base.tracks = [];
        base.trackCount = 0;
        base.cues = [];
      } else {
        const langLabel = audioLanguageLabel(targetLang) || targetLang;
        base.tracks = [newTrack(`CH_${langLabel}`, 'cmn', { audioLanguage: targetLang })];
        base.trackCount = 1;
        base.cues = [];
      }
      base.notes = (base.notes || []).map(n => ({ ...n, id: newId() }));
      return base;
    }
  }

  base.cues = (base.cues || []).map(c => ({ ...c, id: newId() }));
  base.notes = (base.notes || []).map(n => ({ ...n, id: newId() }));
  return base;
}

function materializeClipsForRuntime(rawClips) {
  const list = Array.isArray(rawClips) ? rawClips : [];
  if (!list.length) return [];
  const primaryPath = State.mediaPath || null;
  const livePrimary = State.clips.find(c => c.audioSrc === 'video' || c.primary);
  const primarySourceId = livePrimary?.audioSourceId || null;
  const seenIds = new Set();

  return list.map(raw => {
    const clip = structuredClone(raw);
    let cid = typeof clip.id === 'string' && clip.id.trim() ? clip.id.trim() : '';
    if (!cid || seenIds.has(cid)) {
      cid = `clip_v${_seqClipCounter++}`;
    }
    seenIds.add(cid);
    clip.id = cid;
    if (clip.type !== 'image' && !clip.audioSrc) {
      const isPrimarySource =
        (primarySourceId && clip.audioSourceId === primarySourceId) ||
        (primaryPath && clip.path && clip.path === primaryPath) ||
        (!!clip.primary && !primaryPath && !primarySourceId);
      clip.audioSrc = isPrimarySource ? 'video' : `clip:${cid}`;
    }
    return clip;
  });
}

function applySequenceSnapshotToLiveState(targetSeq, targetTime, { onSwitched = null } = {}) {
  const snap = targetSeq.snapshot || captureActiveSequenceSnapshot();
  const view = targetSeq.view || {};

  emit('media:sequenceWillRestore');
  exitSubModeForProjectSwitch();
  if (typeof History.cancelAllPreviews === 'function') History.cancelAllPreviews();
  else History.cancelPreviewsForTargets?.(State.cues);
  State.presetEdit = null;

  const hasExplicitZeroTracks = Array.isArray(snap.tracks) && snap.tracks.length === 0 && snap.trackCount === 0;
  State.tracks = hasExplicitZeroTracks
    ? []
    : (Array.isArray(snap.tracks) && snap.tracks.length
      ? structuredClone(snap.tracks)
      : [newTrack('軌道 1')]);
  syncTrackCount();
  if (!hasExplicitZeroTracks) {
    ensureTrackCount(snap.trackCount || State.tracks.length);
  }
  State.cues = structuredClone(snap.cues || []);
  State.notes = structuredClone(snap.notes || []);
  State.videoTracks = Array.isArray(snap.videoTracks) && snap.videoTracks.length
    ? structuredClone(snap.videoTracks)
    : [{ name: '視訊軌 1', visible: true, locked: false }];
  if (!State.videoTracks.length) resetVideoTracks();

  State.audioProject = normalizeAudioProject(structuredClone(snap.audioProject));
  State.sceneCuts = Array.isArray(snap.sceneCuts) ? structuredClone(snap.sceneCuts) : [];
  State.exportIn = snap.exportIn ?? null;
  State.exportOut = snap.exportOut ?? null;
  State.vtracksCollapsed = !!snap.vtracksCollapsed;

  State.timelineLangTab = view.langTab || '';
  State.timelineTrackFilter = view.trackFilter || 'all';
  State.subtitleGroupCollapsed = structuredClone(view.subtitleGroupCollapsed || {});
  State.audioLanguageCollapsed = structuredClone(view.audioLanguageCollapsed || {});
  State.audioHiddenLanes = structuredClone(view.audioHiddenLanes || {});
  State.audioOnlyMonitoredByLang = structuredClone(view.audioOnlyMonitoredByLang || {});
  State._langTabMonitorSnapshot = view.langTabMonitorSnapshot ? structuredClone(view.langTabMonitorSnapshot) : null;
  if (Number.isFinite(view.pxPerSec) && view.pxPerSec > 0) State.pxPerSec = view.pxPerSec;
  const restoredViewStart = Number.isFinite(view.viewStart) && view.viewStart >= 0 ? view.viewStart : 0;
  State.viewStart = restoredViewStart;

  const nextListTrack = State.trackCount === 0
    ? -1
    : (Number.isInteger(view.listTrack) && view.listTrack >= 0 && view.listTrack < State.trackCount
      ? view.listTrack
      : 0);
  State.listTrack = nextListTrack;
  deselect('sub');
  deselect('video');
  deselect('audio');
  focusTrackKind('sub', nextListTrack);

  emit('scenecuts:changed');
  emit('audio:projectRestored', { audioProject: State.audioProject });

  const extSources = structuredClone(snap.externalAudioState || []);
  State.externalAudioState = extSources;
  Media.restoreExternalAudioEditState(extSources, targetSeq.snapshot);

  const materializedClips = materializeClipsForRuntime(snap.clips);
  Seq.restore(materializedClips);
  Seq.recomputeDuration();
  const primaryClip = Seq.primary() || State.clips.find(clip => clip && clip.type !== 'image') || null;
  State.mediaPath = primaryClip?.path || null;
  State.mediaName = primaryClip?.name || null;

  const clampedTime = State.duration > 0
    ? Math.min(Math.max(0, targetTime), State.duration)
    : Math.max(0, targetTime);
  void Media.restoreSequenceEditState(clampedTime, { switchingSequence: true });

  if (targetSeq.history && Array.isArray(targetSeq.history.stack) && targetSeq.history.stack.length) {
    if (typeof History.activateSequenceStack === 'function') {
      History.activateSequenceStack(targetSeq.history);
    } else {
      History.stack = targetSeq.history.stack;
      History.hi = Math.min(Math.max(0, targetSeq.history.hi || 0), History.stack.length - 1);
    }
  } else {
    History.reset();
    targetSeq.history = { stack: History.stack.slice(), hi: History.hi };
  }

  pruneSelection();
  const sel = $('listTrackSel');
  if (sel) sel.value = String(State.listTrack);
  emit('render:listTrackSel');
  emit('render:all');
  if (tlScroll && Number.isFinite(State.pxPerSec) && State.pxPerSec > 0) {
    tlScroll.scrollLeft = Math.max(0, restoredViewStart * State.pxPerSec);
    if (tlScroll.scrollWidth > tlScroll.clientWidth) {
      State.viewStart = tlScroll.scrollLeft / State.pxPerSec;
      emit('render:all');
    }
  }
  renderNotes();
  syncCompareSnapshot();
  onSwitched?.(clampedTime);
  return clampedTime;
}

/**
 * 切換至指定時間軸版本分頁，並自動將播放時間碼、畫面與字幕列表對齊至切換當下的時間點。
 */
export function switchTimelineSequence(seqId, { announce = true, onAfterSwitch = null } = {}) {
  ensureTimelineSequencesInitialized();
  const target = State.timelineSequences.find(s => s.id === seqId);
  if (!target) return null;
  const nowTime = Number.isFinite(Number(Media.displayTime?.())) ? Math.max(0, Number(Media.displayTime())) : 0;
  if (target.id === State.activeSequenceId) {
    onAfterSwitch?.(nowTime);
    return { sequence: target, time: nowTime };
  }

  // 封存前一個版本的即時狀態與獨立 Undo 歷史
  syncActiveSequenceRecord({ includeHistory: true });

  State.activeSequenceId = target.id;
  emit('workspace:sequenceSwitched', { sequenceId: target.id });
  const landedTime = applySequenceSnapshotToLiveState(target, nowTime, { onSwitched: onAfterSwitch });
  const tcLabel = secToEncore(landedTime, State.fps || 24, State.dropFrame);

  if (announce) {
    showToast(`已切換至序列「${target.name}」並對齊時間碼 ${tcLabel}`);
  }
  return { sequence: target, time: landedTime, timecode: tcLabel };
}

function uniqueSequenceName(desiredName, excludeId = null) {
  ensureTimelineSequencesInitialized();
  const base = String(desiredName || '').trim().slice(0, 48) || '新序列';
  const taken = new Set(
    State.timelineSequences
      .filter(s => s.id !== excludeId)
      .map(s => s.name),
  );
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}

/**
 * 新增（或從既有版本／語言複製）一條獨立時間軸版本並立即切換過去（保持當下播放時間碼）。
 */
export function createTimelineSequence({
  name = '',
  sourceSequenceId = State.activeSequenceId,
  mode = 'full',
  switchToNew = true,
  announce = true,
  onAfterSwitch = null,
} = {}) {
  ensureTimelineSequencesInitialized();
  syncActiveSequenceRecord({ includeHistory: true });

  const sourceSeq = State.timelineSequences.find(s => s.id === sourceSequenceId)
    || State.timelineSequences.find(s => s.id === State.activeSequenceId)
    || State.timelineSequences[0];
  const sourceSnap = sourceSeq?.snapshot || captureActiveSequenceSnapshot();
  const derivedSnap = buildDerivedSequenceSnapshot(sourceSnap, { mode });
  // 讓網頁版複製出來的新版本同樣保有外部音檔 File 參照
  emit('audio:externalSnapshot', { snapshot: derivedSnap });

  const usedIds = new Set(State.timelineSequences.map(s => s.id));
  const id = nextSequenceId(usedIds);
  let fallbackName = `${sourceSeq?.name || DEFAULT_SEQUENCE_NAME} - 副本`;
  if (mode === 'blank') fallbackName = `空白序列 ${State.timelineSequences.length + 1}`;
  else if (mode === 'media-only') fallbackName = `${sourceSeq?.name || DEFAULT_SEQUENCE_NAME} - 重打字幕`;
    else if (typeof mode === 'string' && mode.startsWith('lang:')) {
    const langCode = normalizeAudioLanguage(mode.slice(5));
    const langLabel = langCode === 'zxx' ? 'M&E' : (audioLanguageLabel(langCode) || langCode);
    fallbackName = `${langLabel}序列`;
  }
  const finalName = uniqueSequenceName(name || fallbackName);

  const newSeq = {
    id,
    name: finalName,
    snapshot: derivedSnap,
    history: null,
    view: {
      langTab: '',
      trackFilter: 'all',
      pxPerSec: State.pxPerSec || 80,
      viewStart: State.viewStart || 0,
      listTrack: 0,
      subtitleGroupCollapsed: {},
      audioLanguageCollapsed: {},
      audioHiddenLanes: {},
      audioOnlyMonitoredByLang: {},
    },
  };
  State.timelineSequences.push(newSeq);

  if (switchToNew) {
    const res = switchTimelineSequence(newSeq.id, { announce: false, onAfterSwitch });
    if (announce) {
      const tcLabel = secToEncore(res?.time ?? 0, State.fps || 24, State.dropFrame);
      showToast(`已建立並切換至序列「${finalName}」（${tcLabel}）`);
    }
  }
  return newSeq;
}

export function renameTimelineSequence(seqId, nextName) {
  ensureTimelineSequencesInitialized();
  const target = State.timelineSequences.find(s => s.id === seqId);
  if (!target) return false;
  const trimmed = String(nextName || '').trim().slice(0, 48);
  if (!trimmed || trimmed === target.name) return false;
  target.name = uniqueSequenceName(trimmed, target.id);
  return true;
}

export function deleteTimelineSequence(seqId, { onAfterSwitch = null } = {}) {
  ensureTimelineSequencesInitialized();
  if (State.timelineSequences.length <= 1) {
    showToast('至少須保留一個序列');
    return false;
  }
  const idx = State.timelineSequences.findIndex(s => s.id === seqId);
  if (idx < 0) return false;
  const target = State.timelineSequences[idx];
  const wasActive = target.id === State.activeSequenceId;
  const nowTime = Number.isFinite(Number(Media.displayTime?.())) ? Math.max(0, Number(Media.displayTime())) : 0;

  State.timelineSequences.splice(idx, 1);
  if (wasActive) {
    const fallback = State.timelineSequences[Math.max(0, idx - 1)] || State.timelineSequences[0];
    State.activeSequenceId = fallback.id;
    applySequenceSnapshotToLiveState(fallback, nowTime, { onSwitched: onAfterSwitch });
  } else {
    onAfterSwitch?.(nowTime);
  }
  showToast(`已刪除序列「${target.name}」`);
  return true;
}

/**
 * 開啟「新增／複製序列」對話框。
 */
export function openCreateSequenceModal({
  defaultSourceId = State.activeSequenceId,
  defaultMode = '',
  onCreated = null,
} = {}) {
  ensureTimelineSequencesInitialized();
  syncActiveSequenceRecord({ includeHistory: true });

  const activeLang = normalizeAudioLanguage(State.timelineLangTab || '');
  const initialSource = State.timelineSequences.find(s => s.id === defaultSourceId) || State.timelineSequences[0];
  const getLangsFor = seqId => {
    const seq = State.timelineSequences.find(s => s.id === seqId) || initialSource;
    return listLanguagesInSequenceSnapshot(seq?.snapshot);
  };

  const initialLangs = getLangsFor(initialSource.id);
  const resolvedDefaultMode = defaultMode
    || (activeLang && initialLangs.some(l => l.code === activeLang) ? `lang:${activeLang}` : 'full');

  const suggestNameFor = (seqId, mode) => {
    const seq = State.timelineSequences.find(s => s.id === seqId) || initialSource;
    const srcName = seq?.name || DEFAULT_SEQUENCE_NAME;
    if (mode === 'blank') return uniqueSequenceName(`空白序列 ${State.timelineSequences.length + 1}`);
    if (mode === 'media-only') return uniqueSequenceName(`${srcName} - 重打字幕`);
    if (mode.startsWith('lang:')) {
      const code = normalizeAudioLanguage(mode.slice(5));
      const label = code === 'zxx' ? 'M&E' : (audioLanguageLabel(code) || code);
      return uniqueSequenceName(`${label}序列`);
    }
    return uniqueSequenceName(`${srcName} - 副本`);
  };

  const sourceOptionsHtml = State.timelineSequences
    .map(s => `<option value="${escapeHTML(s.id)}"${s.id === initialSource.id ? ' selected' : ''}>${escapeHTML(s.name)}${s.id === State.activeSequenceId ? '（目前）' : ''}</option>`)
    .join('');

  const buildModeOptionsHtml = (seqId, selectedMode) => {
    const langs = getLangsFor(seqId);
    let html = `<option value="full"${selectedMode === 'full' ? ' selected' : ''}>完整複製來源序列（含全部影片剪輯、音軌與所有字幕）</option>`;
    for (const l of langs) {
      const val = `lang:${l.code}`;
      const detail = [
        l.audioCount ? `${l.audioCount} 組音軌` : (l.dormantMeCount ? `自動啟用素材 ${l.dormantMeCount} 組 M&E 音軌` : ''),
        l.subCount ? `${l.subCount} 條字幕軌` : '',
      ].filter(Boolean).join('＋');
      html += `<option value="${escapeHTML(val)}"${selectedMode === val ? ' selected' : ''}>抽出「${escapeHTML(l.label)}」（影片${detail ? `＋${escapeHTML(detail)}` : ''}）</option>`;
    }
    html += `<option value="media-only"${selectedMode === 'media-only' ? ' selected' : ''}>僅保留影音剪輯（清空字幕）</option>`;
    html += `<option value="blank"${selectedMode === 'blank' ? ' selected' : ''}>空白序列</option>`;
    return html;
  };

  const initialSuggested = suggestNameFor(initialSource.id, resolvedDefaultMode);
  const hideSourcePicker = resolvedDefaultMode === 'blank' || State.timelineSequences.length <= 1;
  const bodyHtml =
    `<div class="dlg-stack" style="display:flex;flex-direction:column;gap:12px">` +
      `<label style="display:flex;flex-direction:column;gap:5px;font-size:12.5px">` +
        `<span style="color:var(--text-dim);font-weight:600">序列名稱</span>` +
        `<input type="text" id="newSeqNameInput" maxlength="48" value="${escapeHTML(initialSuggested)}" placeholder="例如：90秒預告、英語序列" style="padding:6px 8px;font-size:13px">` +
      `</label>` +
      `<label style="display:flex;flex-direction:column;gap:5px;font-size:12.5px">` +
        `<span style="color:var(--text-dim);font-weight:600">建立方式</span>` +
        `<select id="newSeqModeSel" style="padding:6px 8px;font-size:12.5px">${buildModeOptionsHtml(initialSource.id, resolvedDefaultMode)}</select>` +
      `</label>` +
      `<label id="newSeqSourceWrap" style="display:${hideSourcePicker ? 'none' : 'flex'};flex-direction:column;gap:5px;font-size:12.5px">` +
        `<span style="color:var(--text-dim);font-weight:600">來源序列</span>` +
        `<select id="newSeqSourceSel" style="padding:6px 8px;font-size:12.5px">${sourceOptionsHtml}</select>` +
      `</label>` +
    `</div>`;

  const session = openModal('新增序列', bodyHtml, [
    {
      label: '建立新序列',
      primary: true,
      enterDefault: true,
      act: () => {
        const nameVal = document.getElementById('newSeqNameInput')?.value || '';
        const srcVal = document.getElementById('newSeqSourceSel')?.value || initialSource.id;
        const modeVal = document.getElementById('newSeqModeSel')?.value || 'full';
        session.close({ committed: true });
        const created = createTimelineSequence({
          name: nameVal,
          sourceSequenceId: srcVal,
          mode: modeVal,
          switchToNew: true,
          announce: true,
          onAfterSwitch: onCreated,
        });
        return created;
      },
    },
    { label: '取消', act: () => session.close() },
  ], { width: '440px' });

  setTimeout(() => {
    const nameInp = document.getElementById('newSeqNameInput');
    const srcWrap = document.getElementById('newSeqSourceWrap');
    const srcSel = document.getElementById('newSeqSourceSel');
    const modeSel = document.getElementById('newSeqModeSel');
    let userEditedName = false;
    let lastSuggested = initialSuggested;
    nameInp?.focus();
    nameInp?.select();
    nameInp?.addEventListener('input', () => {
      userEditedName = nameInp.value.trim() !== '' && nameInp.value !== lastSuggested;
    });
    const refreshSuggested = () => {
      if (!srcSel || !modeSel || !nameInp) return;
      if (srcWrap) srcWrap.style.display = (modeSel.value === 'blank' || State.timelineSequences.length <= 1) ? 'none' : 'flex';
      const next = suggestNameFor(srcSel.value, modeSel.value);
      if (!userEditedName || nameInp.value === lastSuggested) {
        nameInp.value = next;
        userEditedName = false;
      }
      lastSuggested = next;
    };
    srcSel?.addEventListener('change', () => {
      if (!modeSel) return;
      const prevMode = modeSel.value;
      modeSel.innerHTML = buildModeOptionsHtml(srcSel.value, prevMode);
      refreshSuggested();
    });
    modeSel?.addEventListener('change', refreshSuggested);
  }, 0);
}

export function openRenameSequenceModal(seqId, { onRenamed = null } = {}) {
  ensureTimelineSequencesInitialized();
  const target = State.timelineSequences.find(s => s.id === seqId);
  if (!target) return;
  const bodyHtml =
    `<div class="dlg-stack" style="display:flex;flex-direction:column;gap:8px">` +
      `<label style="display:flex;flex-direction:column;gap:5px;font-size:12.5px">` +
        `<span style="color:var(--text-dim);font-weight:600">序列名稱</span>` +
        `<input type="text" id="renameSeqNameInput" maxlength="48" value="${escapeHTML(target.name)}" style="padding:6px 8px;font-size:13px">` +
      `</label>` +
    `</div>`;
  const session = openModal('重新命名序列', bodyHtml, [
    {
      label: '儲存',
      primary: true,
      enterDefault: true,
      act: () => {
        const val = document.getElementById('renameSeqNameInput')?.value || '';
        const changed = renameTimelineSequence(target.id, val);
        session.close({ committed: changed });
        if (changed) {
          onRenamed?.();
          showToast(`已重新命名為「${target.name}」`);
        }
      },
    },
    { label: '取消', act: () => session.close() },
  ], { width: '380px' });
  setTimeout(() => {
    const inp = document.getElementById('renameSeqNameInput');
    inp?.focus();
    inp?.select();
  }, 0);
}

export async function confirmDeleteTimelineSequence(seqId, { onDeleted = null } = {}) {
  ensureTimelineSequencesInitialized();
  if (State.timelineSequences.length <= 1) {
    showToast('至少須保留一個序列');
    return false;
  }
  const target = State.timelineSequences.find(s => s.id === seqId);
  if (!target) return false;
  const ok = await requestConfirmation(
    `刪除序列「${target.name}」`,
    `確定要刪除序列「${target.name}」嗎？此動作不會影響其他序列的影片與字幕。`,
    '刪除序列',
  );
  if (!ok) return false;
  return deleteTimelineSequence(seqId, { onAfterSwitch: onDeleted });
}

export function showSequenceTabContextMenu(e, seqId, { onChanged = null } = {}) {
  e.preventDefault();
  e.stopPropagation();
  ensureTimelineSequencesInitialized();
  const target = State.timelineSequences.find(s => s.id === seqId);
  if (!target) return;
  const snap = target.id === State.activeSequenceId
    ? captureActiveSequenceSnapshot()
    : target.snapshot;
  const langs = listLanguagesInSequenceSnapshot(snap);
  const items = [
    { heading: true, label: menuLabel('film', target.name) },
    {
      label: menuLabel('copy', `複製「${target.name}」為新序列`),
      act: () => openCreateSequenceModal({ defaultSourceId: target.id, defaultMode: 'full', onCreated: onChanged }),
    },
    ...langs.map(l => ({
      label: menuLabel('move-track', `從「${target.name}」抽出「${l.label}」建立新序列`),
      act: () => openCreateSequenceModal({ defaultSourceId: target.id, defaultMode: `lang:${l.code}`, onCreated: onChanged }),
    })),
    {
      label: menuLabel('plus', '新增空白序列'),
      act: () => createTimelineSequence({ mode: 'blank', switchToNew: true, announce: true, onAfterSwitch: onChanged }),
    },
    { sep: true },
    {
      label: menuLabel('edit', '重新命名序列'),
      act: () => openRenameSequenceModal(target.id, { onRenamed: onChanged }),
    },
  ];
  if (State.timelineSequences.length > 1) {
    items.push({
      label: menuLabel('trash', `刪除「${target.name}」`),
      danger: true,
      act: () => { void confirmDeleteTimelineSequence(target.id, { onDeleted: onChanged }); },
    });
  }
  showCtx(e.clientX, e.clientY, items);
}

/**
 * 還原自 `.subtool` 專案檔讀入的多序列清單。
 */
export function restoreProjectSequences(parsedSequences, activeSequenceId) {
  if (!Array.isArray(parsedSequences) || !parsedSequences.length) {
    resetTimelineSequences();
    return;
  }
  const used = new Set();
  const restored = parsedSequences.map((item, idx) => ({
    id: reserveSequenceId(item.id || `seq${idx + 1}`, used),
    name: String(item.name || (idx === 0 ? DEFAULT_SEQUENCE_NAME : `序列 ${idx + 1}`)).trim().slice(0, 48) || `序列 ${idx + 1}`,
    snapshot: item.snapshot,
    history: null,
    view: item.view ? structuredClone(item.view) : null,
  }));
  const active = restored.find(s => s.id === activeSequenceId) || restored[0];
  State.timelineSequences = restored;
  State.activeSequenceId = active.id;
}
