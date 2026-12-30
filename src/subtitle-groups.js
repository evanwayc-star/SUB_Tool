/* ==============================================================================
   SUB Tool — 字幕語言分組與命名解析純規則 (src/subtitle-groups.js)
   ==============================================================================
   零 DOM、零 I/O 的字幕分組領域規則：
   1. 自動解析業界常見多語／單語字幕軌命名：
      - 多發音版本：`CH_國語-對白-01`、`CH_英語-字卡-02`、`EN_國語-對白-01`、`EN_英語-對白-02`
      - 單發音版本：`CH_對白-01`、`CH_字卡-02`、`CH_對白`、`EN_Dialogue-01`
   2. 區分「字幕文字語言 (`subtitleLanguage`)」與「對應發音語言 (`audioLanguage`)」，
      讓 `CH_英語` 能正確顯示為中文字幕、並在監聽與交付時連動英語音軌。
   3. 支援「自動解析＋手動指定」並行：
      - `track.group === undefined`：自動依軌名解析歸組；
      - `track.group === '組名'`：強制歸入該手動分組；
      - `track.group === ''`：使用者明確設為未分組（覆寫自動解析）。
   4. 提供交付清單「依發音語言篩選對應音軌群組」純函式。
============================================================================== */

import audioGroups from '../shared/audio-groups.cjs';

const {
  audioLanguageInfo,
  audioLanguageLabel,
  subtitleLanguageLabel,
  normalizeAudioLanguage,
} = audioGroups;

/* 字幕文字語言前綴對照表（依長字串優先比對） */
const SUBTITLE_PREFIX_RULES = Object.freeze([
  Object.freeze({ token: 'zh-tw', code: 'cmn', display: 'ZH-TW' }),
  Object.freeze({ token: 'zh-cn', code: 'cmn', display: 'ZH-CN' }),
  Object.freeze({ token: 'zh-hk', code: 'yue', display: 'ZH-HK' }),
  Object.freeze({ token: 'zhtw',  code: 'cmn', display: 'ZHTW' }),
  Object.freeze({ token: 'zhcn',  code: 'cmn', display: 'ZHCN' }),
  Object.freeze({ token: '繁體中文', code: 'cmn', display: '繁體中文' }),
  Object.freeze({ token: '簡體中文', code: 'cmn', display: '簡體中文' }),
  Object.freeze({ token: '繁體',  code: 'cmn', display: '繁體' }),
  Object.freeze({ token: '簡體',  code: 'cmn', display: '簡體' }),
  Object.freeze({ token: '繁中',  code: 'cmn', display: '繁中' }),
  Object.freeze({ token: '簡中',  code: 'cmn', display: '簡中' }),
  Object.freeze({ token: '中文',  code: 'cmn', display: '中文' }),
  Object.freeze({ token: '英文',  code: 'eng', display: '英文' }),
  Object.freeze({ token: '英語',  code: 'eng', display: '英語' }),
  Object.freeze({ token: '日文',  code: 'jpn', display: '日文' }),
  Object.freeze({ token: '日語',  code: 'jpn', display: '日語' }),
  Object.freeze({ token: '韓文',  code: 'kor', display: '韓文' }),
  Object.freeze({ token: '韓語',  code: 'kor', display: '韓語' }),
  Object.freeze({ token: '粵文',  code: 'yue', display: '粵文' }),
  Object.freeze({ token: '粵語',  code: 'yue', display: '粵語' }),
  Object.freeze({ token: '法文',  code: 'fra', display: '法文' }),
  Object.freeze({ token: '德文',  code: 'deu', display: '德文' }),
  Object.freeze({ token: '西文',  code: 'spa', display: '西文' }),
  Object.freeze({ token: '泰文',  code: 'tha', display: '泰文' }),
  Object.freeze({ token: '越文',  code: 'vie', display: '越文' }),
  Object.freeze({ token: 'zht',   code: 'cmn', display: 'ZHT' }),
  Object.freeze({ token: 'zhs',   code: 'cmn', display: 'ZHS' }),
  Object.freeze({ token: 'eng',   code: 'eng', display: 'ENG' }),
  Object.freeze({ token: 'jpn',   code: 'jpn', display: 'JPN' }),
  Object.freeze({ token: 'kor',   code: 'kor', display: 'KOR' }),
  Object.freeze({ token: 'yue',   code: 'yue', display: 'YUE' }),
  Object.freeze({ token: 'fra',   code: 'fra', display: 'FRA' }),
  Object.freeze({ token: 'deu',   code: 'deu', display: 'DEU' }),
  Object.freeze({ token: 'spa',   code: 'spa', display: 'SPA' }),
  Object.freeze({ token: 'tha',   code: 'tha', display: 'THA' }),
  Object.freeze({ token: 'vie',   code: 'vie', display: 'VIE' }),
  Object.freeze({ token: 'ch',    code: 'cmn', display: 'CH' }),
  Object.freeze({ token: 'zh',    code: 'cmn', display: 'ZH' }),
  Object.freeze({ token: 'tc',    code: 'cmn', display: 'TC' }),
  Object.freeze({ token: 'sc',    code: 'cmn', display: 'SC' }),
  Object.freeze({ token: 'tw',    code: 'cmn', display: 'TW' }),
  Object.freeze({ token: 'cn',    code: 'cmn', display: 'CN' }),
  Object.freeze({ token: 'hk',    code: 'yue', display: 'HK' }),
  Object.freeze({ token: 'en',    code: 'eng', display: 'EN' }),
  Object.freeze({ token: 'jp',    code: 'jpn', display: 'JP' }),
  Object.freeze({ token: 'ja',    code: 'jpn', display: 'JA' }),
  Object.freeze({ token: 'kr',    code: 'kor', display: 'KR' }),
  Object.freeze({ token: 'ko',    code: 'kor', display: 'KO' }),
  Object.freeze({ token: 'fr',    code: 'fra', display: 'FR' }),
  Object.freeze({ token: 'de',    code: 'deu', display: 'DE' }),
  Object.freeze({ token: 'es',    code: 'spa', display: 'ES' }),
  Object.freeze({ token: 'th',    code: 'tha', display: 'TH' }),
  Object.freeze({ token: 'vi',    code: 'vie', display: 'VI' }),
]);

/* 對應發音語言詞彙（僅精準比對語音語言，不把「對白」「字卡」誤判為語言） */
const AUDIO_LANG_TOKENS = Object.freeze([
  Object.freeze({ token: '國語',     code: 'cmn', display: '國語' }),
  Object.freeze({ token: '華語',     code: 'cmn', display: '國語' }),
  Object.freeze({ token: '普通話',   code: 'cmn', display: '國語' }),
  Object.freeze({ token: '中文',     code: 'cmn', display: '國語' }),
  Object.freeze({ token: 'mandarin', code: 'cmn', display: '國語' }),
  Object.freeze({ token: 'cmn',      code: 'cmn', display: '國語' }),
  Object.freeze({ token: '粵語',     code: 'yue', display: '粵語' }),
  Object.freeze({ token: '廣東話',   code: 'yue', display: '粵語' }),
  Object.freeze({ token: 'cantonese', code: 'yue', display: '粵語' }),
  Object.freeze({ token: 'yue',      code: 'yue', display: '粵語' }),
  Object.freeze({ token: '臺語',     code: 'nan', display: '臺語' }),
  Object.freeze({ token: '台語',     code: 'nan', display: '臺語' }),
  Object.freeze({ token: '閩南語',   code: 'nan', display: '臺語' }),
  Object.freeze({ token: 'nan',      code: 'nan', display: '臺語' }),
  Object.freeze({ token: '英語',     code: 'eng', display: '英語' }),
  Object.freeze({ token: '英文',     code: 'eng', display: '英語' }),
  Object.freeze({ token: 'english',  code: 'eng', display: '英語' }),
  Object.freeze({ token: 'eng',      code: 'eng', display: '英語' }),
  Object.freeze({ token: '日語',     code: 'jpn', display: '日語' }),
  Object.freeze({ token: '日文',     code: 'jpn', display: '日語' }),
  Object.freeze({ token: 'japanese', code: 'jpn', display: '日語' }),
  Object.freeze({ token: 'jpn',      code: 'jpn', display: '日語' }),
  Object.freeze({ token: '韓語',     code: 'kor', display: '韓語' }),
  Object.freeze({ token: '韓文',     code: 'kor', display: '韓語' }),
  Object.freeze({ token: 'korean',   code: 'kor', display: '韓語' }),
  Object.freeze({ token: 'kor',      code: 'kor', display: '韓語' }),
  Object.freeze({ token: '法語',     code: 'fra', display: '法語' }),
  Object.freeze({ token: '法文',     code: 'fra', display: '法語' }),
  Object.freeze({ token: 'french',   code: 'fra', display: '法語' }),
  Object.freeze({ token: 'fra',      code: 'fra', display: '法語' }),
  Object.freeze({ token: '德語',     code: 'deu', display: '德語' }),
  Object.freeze({ token: '德文',     code: 'deu', display: '德語' }),
  Object.freeze({ token: 'german',   code: 'deu', display: '德語' }),
  Object.freeze({ token: 'deu',      code: 'deu', display: '德語' }),
  Object.freeze({ token: '西語',     code: 'spa', display: '西語' }),
  Object.freeze({ token: '西班牙語', code: 'spa', display: '西語' }),
  Object.freeze({ token: 'spanish',  code: 'spa', display: '西語' }),
  Object.freeze({ token: 'spa',      code: 'spa', display: '西語' }),
  Object.freeze({ token: '泰語',     code: 'tha', display: '泰語' }),
  Object.freeze({ token: '泰文',     code: 'tha', display: '泰語' }),
  Object.freeze({ token: 'thai',     code: 'tha', display: '泰語' }),
  Object.freeze({ token: 'tha',      code: 'tha', display: '泰語' }),
  Object.freeze({ token: '越語',     code: 'vie', display: '越語' }),
  Object.freeze({ token: '越南語',   code: 'vie', display: '越語' }),
  Object.freeze({ token: 'vietnamese', code: 'vie', display: '越語' }),
  Object.freeze({ token: 'vie',      code: 'vie', display: '越語' }),
  Object.freeze({ token: '原音',     code: 'und', display: '原音' }),
  Object.freeze({ token: 'original', code: 'und', display: '原音' }),
  Object.freeze({ token: 'orig',     code: 'und', display: '原音' }),
]);

const SUBTITLE_PREFIX_MAP = new Map(SUBTITLE_PREFIX_RULES.map(r => [r.token.toLowerCase(), r]));
const AUDIO_LANG_TOKEN_MAP = new Map(AUDIO_LANG_TOKENS.map(r => [r.token.toLowerCase(), r]));

const SEP_RE = /[\s_-]+/;

function matchAudioLangToken(segment) {
  const clean = String(segment || '').trim().toLowerCase();
  if (!clean) return null;
  return AUDIO_LANG_TOKEN_MAP.get(clean) || null;
}

/**
 * 解析字幕軌名稱中的語言分組資訊。
 *
 * 支援格式：
 * - `CH_國語-對白-01` → `{ group: 'CH_國語', subtitleLanguage: 'cmn', audioLanguage: 'cmn', rolePart: '對白-01', parsed: true }`
 * - `CH_英語-字卡-02` → `{ group: 'CH_英語', subtitleLanguage: 'cmn', audioLanguage: 'eng', rolePart: '字卡-02', parsed: true }`
 * - `EN_國語-對白-01` → `{ group: 'EN_國語', subtitleLanguage: 'eng', audioLanguage: 'cmn', rolePart: '對白-01', parsed: true }`
 * - `CH_對白-01` / `CH_對白` → `{ group: 'CH', subtitleLanguage: 'cmn', audioLanguage: '', rolePart: '對白-01'/'對白', parsed: true }`
 * - `軌道 1` → `{ group: '', subtitleLanguage: '', audioLanguage: '', rolePart: '軌道 1', parsed: false }`
 */
export function parseSubtitleTrackName(rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) {
    return { group: '', subtitleLanguage: '', audioLanguage: '', rolePart: '', parsed: false };
  }

  // 1. 先切分前綴與剩餘部分：允許 `_` 或 `-` 分隔（支援 zh-tw_... 複合前綴）
  const lower = name.toLowerCase();
  let matchedPrefix = null;
  let remainder = '';
  for (const rule of SUBTITLE_PREFIX_RULES) {
    const tok = rule.token;
    if (!lower.startsWith(tok)) continue;
    const nextChar = name.slice(tok.length, tok.length + 1);
    if (nextChar === '') {
      // 整軌名就是語言碼（如 "CH"、"EN"）
      matchedPrefix = rule;
      remainder = '';
      break;
    }
    if (nextChar === '_' || nextChar === '-' || nextChar === ' ') {
      matchedPrefix = rule;
      remainder = name.slice(tok.length).replace(/^[\s_-]+/, '');
      break;
    }
  }

  if (!matchedPrefix) {
    return { group: '', subtitleLanguage: '', audioLanguage: '', rolePart: name, parsed: false };
  }

  // 整軌名只有語言代碼（例：`CH`、`EN`）
  if (!remainder) {
    return {
      group: matchedPrefix.display,
      subtitleLanguage: matchedPrefix.code,
      audioLanguage: '',
      rolePart: '',
      parsed: true,
    };
  }

  // 2. 檢查第二段是否為「對應發音語言」（例：`國語-對白-01`、`英語-字卡-02`、`粵語`）
  const splitIdx = remainder.search(SEP_RE);
  const firstSeg = splitIdx >= 0 ? remainder.slice(0, splitIdx) : remainder;
  const afterFirst = splitIdx >= 0 ? remainder.slice(splitIdx).replace(/^[\s_-]+/, '') : '';
  const audioMatch = matchAudioLangToken(firstSeg);

  if (audioMatch) {
    const groupDisplay = `${matchedPrefix.display}_${audioMatch.display}`;
    return {
      group: groupDisplay,
      subtitleLanguage: matchedPrefix.code,
      audioLanguage: audioMatch.code,
      rolePart: afterFirst,
      parsed: true,
    };
  }

  // 3. 單一發音專案未寫發音語言（例：`CH_對白-01`、`CH_字卡-02`、`CH_對白`）
  return {
    group: matchedPrefix.display,
    subtitleLanguage: matchedPrefix.code,
    audioLanguage: '',
    rolePart: remainder,
    parsed: true,
  };
}

/**
 * 解析單一字幕軌的生效分組與語言中繼資料（合併手動設定與自動名稱解析）。
 * - `track.group === undefined`：自動採用名稱解析出的分組
 * - `track.group === ''`：使用者明確標記不歸入任何分組
 * - `track.group === '自訂名'`：使用者明確指定的分組名稱
 */
export function resolveSubtitleTrackMeta(track) {
  const name = typeof track?.name === 'string' ? track.name.trim() : '';
  const parsed = parseSubtitleTrackName(name);
  const hasExplicitGroup = typeof track?.group === 'string';
  const explicitGroup = hasExplicitGroup ? track.group.trim() : null;
  // 若使用者手動設定了分組名（如 "CH_英語"），也嘗試從分組名推斷字幕與發音語言
  const groupParsed = explicitGroup ? parseSubtitleTrackName(explicitGroup) : null;

  const explicitSubLang = normalizeAudioLanguage(track?.language || '');
  const explicitAudioLang = normalizeAudioLanguage(track?.audioLanguage || '');
  const subtitleLanguage = explicitSubLang || groupParsed?.subtitleLanguage || parsed.subtitleLanguage || '';
  const audioLanguage = explicitAudioLang || groupParsed?.audioLanguage || parsed.audioLanguage || '';
  const effectiveAudioLanguage = audioLanguage || subtitleLanguage || '';

  let groupName = hasExplicitGroup ? explicitGroup : parsed.group;
  if (!hasExplicitGroup && (explicitSubLang || explicitAudioLang)) {
    const subTag = subtitleLanguage ? subtitleLanguageLabel(subtitleLanguage) : '';
    const audTag = audioLanguage ? audioLanguageLabel(audioLanguage) : '';
    if (!groupName) {
      groupName = subTag && audTag && subtitleLanguage !== audioLanguage
        ? `${subTag}_${audTag}`
        : (audTag || subTag);
    } else if (explicitAudioLang && explicitAudioLang !== parsed.audioLanguage && audTag) {
      groupName = `${groupName}_${audTag}`;
    } else if (explicitSubLang && explicitSubLang !== parsed.subtitleLanguage && subTag && !explicitAudioLang) {
      groupName = `${subTag}_${groupName}`;
    }
  }

  return {
    groupName,
    isManualGroup: hasExplicitGroup && explicitGroup.length > 0,
    isExplicitUngrouped: hasExplicitGroup && explicitGroup.length === 0,
    isAutoGroup: !hasExplicitGroup && !!groupName,
    subtitleLanguage,
    audioLanguage,
    effectiveAudioLanguage,
    rolePart: parsed.rolePart || name,
  };
}

/**
 * 將專案所有字幕軌整理為有序分組與未分組列表。
 * 保留原始 trackIndices 供時間軸渲染、交付燒錄與批次字幕匯出共用。
 */
export function buildSubtitleGroups(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  const groupMap = new Map();
  const ungrouped = [];

  list.forEach((track, trackIndex) => {
    const meta = resolveSubtitleTrackMeta(track);
    if (!meta.groupName) {
      ungrouped.push({ trackIndex, track, meta });
      return;
    }
    let grp = groupMap.get(meta.groupName);
    if (!grp) {
      const colorLang = meta.audioLanguage || meta.subtitleLanguage;
      const colorInfo = colorLang ? audioLanguageInfo(colorLang) : null;
      grp = {
        id: `subgrp:${meta.groupName}`,
        name: meta.groupName,
        trackIndices: [],
        subtitleLanguage: meta.subtitleLanguage,
        audioLanguage: meta.audioLanguage,
        effectiveAudioLanguage: meta.effectiveAudioLanguage,
        hasManualMember: false,
        color: colorInfo?.color || '#60a5fa',
      };
      groupMap.set(meta.groupName, grp);
    }
    grp.trackIndices.push(trackIndex);
    if (meta.isManualGroup) grp.hasManualMember = true;
    if (!grp.subtitleLanguage && meta.subtitleLanguage) grp.subtitleLanguage = meta.subtitleLanguage;
    if (!grp.audioLanguage && meta.audioLanguage) {
      grp.audioLanguage = meta.audioLanguage;
      grp.effectiveAudioLanguage = meta.audioLanguage;
      const colorInfo = audioLanguageInfo(meta.audioLanguage);
      if (colorInfo?.color) grp.color = colorInfo.color;
    }
    if (!grp.effectiveAudioLanguage && meta.effectiveAudioLanguage) {
      grp.effectiveAudioLanguage = meta.effectiveAudioLanguage;
    }
  });

  const groups = [...groupMap.values()].map(grp => {
    const subLabel = grp.subtitleLanguage ? subtitleLanguageLabel(grp.subtitleLanguage) : '';
    const audLabel = grp.audioLanguage ? audioLanguageLabel(grp.audioLanguage) : '';
    let metaLabel = '';
    if (audLabel) metaLabel = audLabel;
    else if (subLabel) metaLabel = subLabel;
    return { ...grp, subLabel, audLabel, metaLabel };
  });

  return {
    groups,
    ungrouped,
    hasGroups: groups.length > 0,
  };
}

/**
 * 判斷字幕軌清單是否涵蓋多個不同語言或語言分組版本（例如同時有 `CH_英語` 與 `CH_國語`，
 * 或同時有 `繁中` 與 `英文` 軌道）。多語言時匯出字幕不得將所有語言合併為單一檔案。
 */
export function isMultiLanguageSubtitleTracks(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  if (list.length < 2) return false;
  const langSignatures = new Set();
  let hasUnlabeledTrack = false;
  for (const track of list) {
    const meta = resolveSubtitleTrackMeta(track);
    if (meta.subtitleLanguage || meta.audioLanguage) {
      langSignatures.add(`${meta.subtitleLanguage}|${meta.audioLanguage}`);
      if (langSignatures.size >= 2) return true;
    } else {
      hasUnlabeledTrack = true;
    }
  }
  if (langSignatures.size >= 1 && hasUnlabeledTrack) {
    const { groups } = buildSubtitleGroups(list);
    if (groups.length >= 2) return true;
  }
  return false;
}

/**
 * 判斷時間軸是否應呈現字幕分組標題列與摺疊控制。
 * 條件：任一分組含 ≥2 條軌道、或存在 ≥2 個不同分組、或有使用者手動指定的分組。
 * 單一普通軌（例如僅有一軌 `CH_對白` 或 `軌道 1`）維持平面顯示，不增加多餘列頭。
 */
export function shouldShowTimelineSubtitleGroups(tracks) {
  const { groups } = buildSubtitleGroups(tracks);
  if (!groups.length) return false;
  if (groups.length >= 2) return true;
  if (groups[0].trackIndices.length >= 2) return true;
  if (groups[0].hasManualMember) return true;
  return false;
}

/**
 * 找出與指定 trackIndices 完全吻合的分組（用於交付清單下拉選單同步高亮「整組：…」）。
 */
export function findSubtitleGroupByIndices(tracks, indices) {
  if (!Array.isArray(indices) || !indices.length) return null;
  const target = [...new Set(indices.map(Number).filter(n => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b);
  if (!target.length) return null;
  const { groups } = buildSubtitleGroups(tracks);
  return groups.find(grp =>
    grp.trackIndices.length === target.length &&
    grp.trackIndices.every((idx, i) => idx === target[i])
  ) || null;
}

/**
 * 依字幕分組（或字幕軌）的「對應發音語言」，從專案音軌群組中篩選出應配對輸出的音軌。
 * 例：選擇 `CH_英語`（對應英語發音 `eng`）→ 篩出所有 `language === 'eng'` 的音軌（如 `5.1FM-英語`、`2.0FM-英語`）。
 * 可透過 `includeMe: true` 一併保留通用國際音（`2.0ME` / `5.1ME`）。
 */
export function selectAudioStreamsForLanguage(projectStreams, language, { includeMe = false } = {}) {
  const streams = Array.isArray(projectStreams) ? projectStreams : [];
  const targetLang = normalizeAudioLanguage(language);
  if (!targetLang || !streams.length) return [];

  const matched = [];
  for (const stream of streams) {
    if (!stream || !Array.isArray(stream.busIds) || !stream.busIds.length) continue;
    const isMe = String(stream.role || '').endsWith('ME') || stream.language === 'zxx';
    if (isMe) {
      if (includeMe) matched.push(stream);
      continue;
    }
    const streamLang = normalizeAudioLanguage(stream.language || '');
    if (streamLang === targetLang) {
      matched.push(stream);
    }
  }
  return matched;
}

export const SUB_GROUP_HEAD_H = 26;

/**
 * 供專案存檔與還原共用的字幕軌語言／分組中繼資料快照。
 * - `group === ''` 表示使用者明確設為未分組（覆寫自動解析），必須保留空字串；
 * - `group == null` 表示跟隨軌名自動解析，存檔時省略。
 */
export function subtitleTrackMetadataSnapshot(track) {
  if (!track || typeof track !== 'object') return {};
  const out = {};
  const language = normalizeAudioLanguage(track.language || '');
  const audioLanguage = normalizeAudioLanguage(track.audioLanguage || '');
  if (language) out.language = language;
  if (audioLanguage) out.audioLanguage = audioLanguage;
  if (typeof track.group === 'string') out.group = track.group.trim().slice(0, 64);
  return out;
}

/**
 * 產生時間軸字幕區域的統一顯示列清單（供高度計算、座標點擊、框選與 DOM 渲染共用）。
 * - 無分組或單軌簡單專案：回傳扁平的 `[{ kind: 'track', trackIndex, h }]`，與既有幾何完全相同。
 * - 多語／多軌分組專案：先依分組輸出 `sub-group` 標題列與其成員軌（收合時略過成員），再接未分組軌。
 */
/**
 * 判斷指定字幕軌是否屬於目前啟用的時間軸語言分頁。
 * - `langTab` 為空字串時代表「全部」分頁，所有字幕軌皆顯示。
 * - 若全專案尚無任何標註語言的字幕軌（如僅有預設「軌道 1」），保留顯示以便搭配多語音軌打點。
 * - 否則僅顯示 `effectiveAudioLanguage` 符合 `langTab` 的字幕軌。
 */
export function isSubtitleTrackInLanguageTab(tracks, trackIndex, langTab = '') {
  const tab = normalizeAudioLanguage(langTab || '');
  if (!tab) return true;
  const list = Array.isArray(tracks) ? tracks : [];
  const target = list[trackIndex];
  if (!target) return false;
  const targetLang = normalizeAudioLanguage(resolveSubtitleTrackMeta(target).effectiveAudioLanguage || '');
  if (tab === 'zxx') return targetLang === 'zxx';
  const anyTagged = list.some(track => {
    const lang = normalizeAudioLanguage(resolveSubtitleTrackMeta(track).effectiveAudioLanguage || '');
    return Boolean(lang && lang !== 'zxx');
  });
  if (!anyTagged) return targetLang !== 'zxx';
  return targetLang === tab;
}

/**
 * 回傳目前語言分頁可見的字幕軌索引陣列（0-based）。
 * 若切到無對應字幕軌的分頁（例如 M&E），回傳空陣列 `[]`。
 */
export function visibleSubtitleTrackIndicesInTab(tracks, langTab = '') {
  const list = Array.isArray(tracks) ? tracks : [];
  const tab = normalizeAudioLanguage(langTab || '');
  if (!tab) return list.map((_, idx) => idx);
  const indices = [];
  for (let idx = 0; idx < list.length; idx++) {
    if (isSubtitleTrackInLanguageTab(list, idx, tab)) indices.push(idx);
  }
  return indices;
}

/**
 * 判斷指定 `listTrack` 在目前時間軸語言分頁中是否屬於有效可見的字幕軌。
 */
export function hasActiveSubtitleTrackInWorkspace(tracks, listTrack, langTab = '') {
  const list = Array.isArray(tracks) ? tracks : [];
  if (!Number.isInteger(listTrack) || listTrack < 0 || listTrack >= list.length) return false;
  return isSubtitleTrackInLanguageTab(list, listTrack, langTab);
}

/**
 * 判斷指定字幕軌在畫面預覽（HTML 疊層與 mpv ASS 預覽）與語言分頁中是否可見。
 * - 「全部」分頁維持既有 `track.visible !== false`。
 * - 特定語言分頁僅顯示該語言字幕軌；若該語言先前因其他語言按了「只看」導致整組 `visible === false`，
 *   切進該語言分頁時自動視為預覽可見，不污染 `State.tracks` dirty 狀態與 Undo History。
 */
export function isSubtitleTrackPreviewVisible(tracks, trackIndex, langTab = '') {
  const list = Array.isArray(tracks) ? tracks : [];
  const track = list[trackIndex];
  if (!track) return true;
  const tab = normalizeAudioLanguage(langTab || '');
  if (!tab) return track.visible !== false;
  if (!isSubtitleTrackInLanguageTab(list, trackIndex, tab)) return false;
  const anyTabTrackVisible = list.some(
    (item, idx) => item && item.visible !== false && isSubtitleTrackInLanguageTab(list, idx, tab),
  );
  return anyTabTrackVisible ? track.visible !== false : true;
}

/**
 * 建立時間軸字幕區渲染順序：
 * - 單軌或無任何可分組軌時：維持純單軌平面列表（不顯示多餘群組列，零額外高度負擔）。
 * - 多語／多軌分組專案：先依分組輸出 `sub-group` 標題列與其成員軌（收合時略過成員），再接未分組軌。
 * - 指定 `langTab` 時：僅輸出屬於該語言分頁的分組與原始 `trackIndex` 成員軌。
 */
export function buildTimelineSubtitleLayout(tracks, { collapsed = {}, trackHeight = () => 64, langTab = '' } = {}) {
  const list = Array.isArray(tracks) ? tracks : [];
  const tab = normalizeAudioLanguage(langTab || '');
  const allowedIndices = tab
    ? new Set(list.map((_, idx) => idx).filter(idx => isSubtitleTrackInLanguageTab(list, idx, tab)))
    : null;

  if (!shouldShowTimelineSubtitleGroups(list)) {
    const rows = [];
    list.forEach((_, trackIndex) => {
      if (allowedIndices && !allowedIndices.has(trackIndex)) return;
      rows.push({
        kind: 'track',
        trackIndex,
        groupId: '',
        groupName: '',
        h: trackHeight(trackIndex),
      });
    });
    return rows;
  }
  const { groups, ungrouped } = buildSubtitleGroups(list);
  const rows = [];
  for (const group of groups) {
    const visibleTrackIndices = allowedIndices
      ? group.trackIndices.filter(idx => allowedIndices.has(idx))
      : group.trackIndices;
    if (!visibleTrackIndices.length) continue;
    const effectiveGroup = visibleTrackIndices.length === group.trackIndices.length
      ? group
      : { ...group, trackIndices: visibleTrackIndices };
    const isCollapsed = !!collapsed?.[group.id];
    rows.push({
      kind: 'sub-group',
      group: effectiveGroup,
      groupId: group.id,
      groupName: group.name,
      collapsed: isCollapsed,
      h: SUB_GROUP_HEAD_H,
    });
    if (!isCollapsed) {
      for (const trackIndex of visibleTrackIndices) {
        rows.push({
          kind: 'track',
          trackIndex,
          groupId: group.id,
          groupName: group.name,
          h: trackHeight(trackIndex),
        });
      }
    }
  }
  for (const item of ungrouped) {
    if (allowedIndices && !allowedIndices.has(item.trackIndex)) continue;
    rows.push({
      kind: 'track',
      trackIndex: item.trackIndex,
      groupId: '',
      groupName: '',
      h: trackHeight(item.trackIndex),
    });
  }
  return rows;
}

/**
 * 檢查一個組的對應字幕語言碼是否存在於預設前綴清單中（測試／UI 輔助）。
 */
export function normalizeSubtitlePrefix(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return SUBTITLE_PREFIX_MAP.get(key) || null;
}
