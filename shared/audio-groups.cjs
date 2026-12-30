/* ==============================================================================
   SUB Tool — 64 軌音訊群組、語言碼與監聽降混純規則 (shared/audio-groups.cjs)
   ==============================================================================
   renderer 與 Electron main（mpv 監聽、FFmpeg 匯出計畫、佇列摘要）共用的零相依
   純 CommonJS 領域規則（ADR-0004）。
   禁止 require 任何模組、禁止 I/O、不觸碰 DOM 或全域狀態。
============================================================================== */

'use strict';

const MAX_PROJECT_AUDIO_BUSES = 64;
const PROJECT_BUS_COUNT_PRESETS = Object.freeze([2, 4, 6, 8, 10, 12, 16, 18, 24, 32, 64]);

const INV_SQRT2 = 0.707107; // -3.01 dB

const SUBTITLE_LANGUAGES = Object.freeze([
  Object.freeze({ code: 'cmn', label: '繁中', shortLabel: '繁中', iso639_2: 'zho', color: '#f59e0b' }),
  Object.freeze({ code: 'eng', label: '英文', shortLabel: '英文', iso639_2: 'eng', color: '#38bdf8' }),
]);

const SUBTITLE_LANGUAGE_BY_CODE = new Map(SUBTITLE_LANGUAGES.map(item => [item.code, item]));

const AUDIO_LANGUAGES = Object.freeze([
  Object.freeze({ code: '', label: '未指定', shortLabel: '', iso639_2: '', color: '#94a3b8', aliases: Object.freeze([]) }),
  Object.freeze({ code: 'cmn', label: '國語', shortLabel: '國語', iso639_2: 'zho', color: '#f59e0b', aliases: Object.freeze(['國語', '華語', '普通話', '中文', '繁中', '繁體中文', 'mandarin', 'cmn', 'zho', 'chi', 'zh-tw', 'zh-cn', 'zh', 'ch']) }),
  Object.freeze({ code: 'eng', label: '英語', shortLabel: '英語', iso639_2: 'eng', color: '#38bdf8', aliases: Object.freeze(['英語', '英文', 'english', 'eng', 'en']) }),
  Object.freeze({ code: 'yue', label: '粵語', shortLabel: '粵語', iso639_2: 'yue', color: '#f97316', aliases: Object.freeze(['粵語', '廣東話', 'cantonese', 'yue', 'zh-hk', 'hk']) }),
  Object.freeze({ code: 'und', label: '原音', shortLabel: '原音', iso639_2: 'und', color: '#cbd5e1', aliases: Object.freeze(['原音', 'original', 'orig', 'und']) }),
]);

/* 舊專案、M&E 範本與使用者「其他自己標注」時仍可正規化與寫入標準 ISO-639-2，不直接列於預設選單 */
const LEGACY_AUDIO_LANGUAGES = Object.freeze([
  Object.freeze({ code: 'nan', label: '臺語', shortLabel: '臺語', iso639_2: 'nan', color: '#eab308', aliases: Object.freeze(['臺語', '台語', '閩南語', 'taiwanese', 'nan', 'tw']) }),
  Object.freeze({ code: 'jpn', label: '日語', shortLabel: '日語', iso639_2: 'jpn', color: '#f472b6', aliases: Object.freeze(['日語', '日文', 'japanese', 'jpn', 'ja', 'jp']) }),
  Object.freeze({ code: 'kor', label: '韓語', shortLabel: '韓語', iso639_2: 'kor', color: '#a78bfa', aliases: Object.freeze(['韓語', '韓文', 'korean', 'kor', 'ko', 'kr']) }),
  Object.freeze({ code: 'fra', label: '法語', shortLabel: '法語', iso639_2: 'fra', color: '#60a5fa', aliases: Object.freeze(['法語', '法文', 'french', 'fra', 'fre', 'fr']) }),
  Object.freeze({ code: 'deu', label: '德語', shortLabel: '德語', iso639_2: 'deu', color: '#94a3b8', aliases: Object.freeze(['德語', '德文', 'german', 'deu', 'ger', 'de']) }),
  Object.freeze({ code: 'spa', label: '西語', shortLabel: '西語', iso639_2: 'spa', color: '#fb923c', aliases: Object.freeze(['西語', '西班牙語', 'spanish', 'spa', 'es']) }),
  Object.freeze({ code: 'tha', label: '泰語', shortLabel: '泰語', iso639_2: 'tha', color: '#34d399', aliases: Object.freeze(['泰語', '泰文', 'thai', 'tha', 'th']) }),
  Object.freeze({ code: 'vie', label: '越語', shortLabel: '越語', iso639_2: 'vie', color: '#2dd4bf', aliases: Object.freeze(['越語', '越南語', 'vietnamese', 'vie', 'vi']) }),
  Object.freeze({ code: 'zxx', label: 'M&E', shortLabel: 'M&E', iso639_2: 'zxx', color: '#22c55e', aliases: Object.freeze(['m&e', 'me', '通用', 'zxx']) }),
]);

const ALL_KNOWN_AUDIO_LANGUAGES = Object.freeze([...AUDIO_LANGUAGES, ...LEGACY_AUDIO_LANGUAGES]);
const LANGUAGE_BY_CODE = new Map(ALL_KNOWN_AUDIO_LANGUAGES.map(item => [item.code, item]));

const AUDIO_GROUP_ROLES = Object.freeze([
  Object.freeze({ role: 'mono',  label: 'Mono',               shortLabel: 'Mono',  defaultLayout: 'mono',   allowedLayouts: Object.freeze(['mono']),            kind: 'program',       disposition: '',                 color: '#94a3b8' }),
  Object.freeze({ role: '2.0FM', label: '2.0FM',              shortLabel: '2.0FM', defaultLayout: 'stereo', allowedLayouts: Object.freeze(['stereo']),          kind: 'fm',            disposition: '',                 color: '#38bdf8' }),
  Object.freeze({ role: '2.0ME', label: '2.0ME',              shortLabel: '2.0ME', defaultLayout: 'stereo', allowedLayouts: Object.freeze(['stereo']),          kind: 'me',            disposition: '',                 color: '#34d399' }),
  Object.freeze({ role: '2.1FM', label: '2.1FM',              shortLabel: '2.1FM', defaultLayout: '2.1',    allowedLayouts: Object.freeze(['2.1']),             kind: 'fm',            disposition: '',                 color: '#0ea5e9' }),
  Object.freeze({ role: '2.1ME', label: '2.1ME',              shortLabel: '2.1ME', defaultLayout: '2.1',    allowedLayouts: Object.freeze(['2.1']),             kind: 'me',            disposition: '',                 color: '#10b981' }),
  Object.freeze({ role: '5.1FM', label: '5.1FM',              shortLabel: '5.1FM', defaultLayout: '5.1',    allowedLayouts: Object.freeze(['5.1']),             kind: 'fm',            disposition: '',                 color: '#f59e0b' }),
  Object.freeze({ role: '5.1ME', label: '5.1ME',              shortLabel: '5.1ME', defaultLayout: '5.1',    allowedLayouts: Object.freeze(['5.1']),             kind: 'me',            disposition: '',                 color: '#22c55e' }),
  Object.freeze({ role: '7.1FM', label: '7.1FM',              shortLabel: '7.1FM', defaultLayout: '7.1',    allowedLayouts: Object.freeze(['7.1']),             kind: 'fm',            disposition: '',                 color: '#a855f7' }),
  Object.freeze({ role: '7.1ME', label: '7.1ME',              shortLabel: '7.1ME', defaultLayout: '7.1',    allowedLayouts: Object.freeze(['7.1']),             kind: 'me',            disposition: '',                 color: '#14b8a6' }),
  Object.freeze({ role: 'HI',    label: 'HI (聽力障礙輔助)',   shortLabel: 'HI',    defaultLayout: 'mono',   allowedLayouts: Object.freeze(['mono', 'stereo']),  kind: 'accessibility', disposition: 'hearing_impaired', color: '#f472b6' }),
  Object.freeze({ role: 'VI-N',  label: 'VI-N (視覺障礙-旁白)', shortLabel: 'VI-N',  defaultLayout: 'mono',   allowedLayouts: Object.freeze(['mono', 'stereo']),  kind: 'accessibility', disposition: 'visual_impaired',  color: '#fb7185' }),
]);

const ROLE_BY_ID = new Map(AUDIO_GROUP_ROLES.map(item => [item.role, item]));

const AUDIO_STREAM_LAYOUTS = Object.freeze({
  mono: Object.freeze({
    layout: 'mono',
    label: 'Mono',
    shortLabel: '1.0',
    inputChannels: 1,
    outputChannels: 1,
    ffmpegLayout: 'mono',
    channelNames: Object.freeze(['FC']),
    uiChannels: Object.freeze(['單聲道 C']),
    shortChannels: Object.freeze(['C']),
    downmix: null,
  }),
  stereo: Object.freeze({
    layout: 'stereo',
    label: 'Stereo (L, R)',
    shortLabel: '2.0',
    inputChannels: 2,
    outputChannels: 2,
    ffmpegLayout: 'stereo',
    channelNames: Object.freeze(['FL', 'FR']),
    uiChannels: Object.freeze(['左聲道 L', '右聲道 R']),
    shortChannels: Object.freeze(['L', 'R']),
    downmix: null,
  }),
  stereoLtRt: Object.freeze({
    layout: 'stereoLtRt',
    label: 'Stereo (Lt, Rt)',
    shortLabel: '2.0 LtRt',
    inputChannels: 2,
    outputChannels: 2,
    ffmpegLayout: 'stereo',
    channelNames: Object.freeze(['FL', 'FR']),
    uiChannels: Object.freeze(['左聲道 Lt', '右聲道 Rt']),
    shortChannels: Object.freeze(['Lt', 'Rt']),
    downmix: null,
  }),
  '2.1': Object.freeze({
    layout: '2.1',
    label: '2.1 (L, R, LFE)',
    shortLabel: '2.1',
    inputChannels: 3,
    outputChannels: 3,
    ffmpegLayout: '2.1',
    channelNames: Object.freeze(['FL', 'FR', 'LFE']),
    uiChannels: Object.freeze(['左 L', '右 R', '低頻 LFE']),
    shortChannels: Object.freeze(['L', 'R', 'LFE']),
    downmix: null,
  }),
  '5.1': Object.freeze({
    layout: '5.1',
    label: '5.1 (L, R, C, LFE, Ls, Rs)',
    shortLabel: '5.1',
    inputChannels: 6,
    outputChannels: 6,
    ffmpegLayout: '5.1',
    channelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']),
    uiChannels: Object.freeze(['左 L', '右 R', '中央 C', '低頻 LFE', '左環繞 Ls', '右環繞 Rs']),
    shortChannels: Object.freeze(['L', 'R', 'C', 'LFE', 'Ls', 'Rs']),
    downmix: null,
  }),
  '7.1': Object.freeze({
    layout: '7.1',
    label: '7.1 (L, R, C, LFE, Lb, Rb, Ls, Rs)',
    shortLabel: '7.1',
    inputChannels: 8,
    outputChannels: 8,
    ffmpegLayout: '7.1',
    channelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR']),
    sideFirstChannelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'SL', 'SR', 'BL', 'BR']),
    uiChannels: Object.freeze(['左 L', '右 R', '中央 C', '低頻 LFE', '後左 Lb', '後右 Rb', '側左 Ls', '側右 Rs']),
    sideFirstUiChannels: Object.freeze(['左 L', '右 R', '中央 C', '低頻 LFE', '側左 Lss', '側右 Rss', '後左 Lrs', '後右 Rrs']),
    shortChannels: Object.freeze(['L', 'R', 'C', 'LFE', 'Lb', 'Rb', 'Ls', 'Rs']),
    sideFirstShortChannels: Object.freeze(['L', 'R', 'C', 'LFE', 'Lss', 'Rss', 'Lrs', 'Rrs']),
    downmix: null,
  }),
  stereoFrom21: Object.freeze({
    layout: 'stereoFrom21',
    label: '2.0 降混（2.1 → 2.0）',
    shortLabel: '2.0（2.1 降混）',
    inputChannels: 3,
    outputChannels: 2,
    inputLayout: '2.1',
    ffmpegLayout: 'stereo',
    inputChannelNames: Object.freeze(['FL', 'FR', 'LFE']),
    channelNames: Object.freeze(['FL', 'FR']),
    uiChannels: Object.freeze(['左 L (0 dB)', '右 R (0 dB)', '低頻 LFE (−6 dB 均分 L/R)']),
    shortChannels: Object.freeze(['L', 'R', 'LFE']),
    downmix: '2.1->2.0',
  }),
  stereoFrom51: Object.freeze({
    layout: 'stereoFrom51',
    label: '2.0 降混（5.1 → 2.0）',
    shortLabel: '2.0（5.1 降混）',
    inputChannels: 6,
    outputChannels: 2,
    inputLayout: '5.1',
    ffmpegLayout: 'stereo',
    inputChannelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']),
    channelNames: Object.freeze(['FL', 'FR']),
    uiChannels: Object.freeze([
      '左 L (0 dB)', '右 R (0 dB)', '中央 C (−3 dB 均分 L/R)',
      '低頻 LFE (−6 dB 均分 L/R)', '左環繞 Ls (−3 dB)', '右環繞 Rs (−3 dB)',
    ]),
    shortChannels: Object.freeze(['L', 'R', 'C', 'LFE', 'Ls', 'Rs']),
    downmix: '5.1->2.0',
  }),
  stereoFrom71: Object.freeze({
    layout: 'stereoFrom71',
    label: '2.0 降混（7.1 → 2.0）',
    shortLabel: '2.0（7.1 降混）',
    inputChannels: 8,
    outputChannels: 2,
    inputLayout: '7.1',
    ffmpegLayout: 'stereo',
    inputChannelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR']),
    sideFirstInputChannelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'SL', 'SR', 'BL', 'BR']),
    channelNames: Object.freeze(['FL', 'FR']),
    uiChannels: Object.freeze([
      '左 L (0 dB)', '右 R (0 dB)', '中央 C (−3 dB 均分 L/R)', '低頻 LFE (−6 dB 均分 L/R)',
      '後左 Lb (−6 dB)', '後右 Rb (−6 dB)', '側左 Ls (−6 dB)', '側右 Rs (−6 dB)',
    ]),
    sideFirstUiChannels: Object.freeze([
      '左 L (0 dB)', '右 R (0 dB)', '中央 C (−3 dB 均分 L/R)', '低頻 LFE (−6 dB 均分 L/R)',
      '側左 Lss (−6 dB)', '側右 Rss (−6 dB)', '後左 Lrs (−6 dB)', '後右 Rrs (−6 dB)',
    ]),
    shortChannels: Object.freeze(['L', 'R', 'C', 'LFE', 'Lb', 'Rb', 'Ls', 'Rs']),
    sideFirstShortChannels: Object.freeze(['L', 'R', 'C', 'LFE', 'Lss', 'Rss', 'Lrs', 'Rrs']),
    downmix: '7.1->2.0',
  }),
  surround51From71: Object.freeze({
    layout: 'surround51From71',
    label: '5.1 降混（7.1 → 5.1）',
    shortLabel: '5.1（7.1 降混）',
    inputChannels: 8,
    outputChannels: 6,
    inputLayout: '7.1',
    ffmpegLayout: '5.1',
    inputChannelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR']),
    sideFirstInputChannelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'SL', 'SR', 'BL', 'BR']),
    channelNames: Object.freeze(['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']),
    uiChannels: Object.freeze([
      '左 L (0 dB)', '右 R (0 dB)', '中央 C (0 dB)', '低頻 LFE (0 dB)',
      '後左 Lb (−3 dB → Ls)', '後右 Rb (−3 dB → Rs)', '側左 Ls (−3 dB → Ls)', '側右 Rs (−3 dB → Rs)',
    ]),
    sideFirstUiChannels: Object.freeze([
      '左 L (0 dB)', '右 R (0 dB)', '中央 C (0 dB)', '低頻 LFE (0 dB)',
      '側左 Lss (−3 dB → Ls)', '側右 Rss (−3 dB → Rs)', '後左 Lrs (−3 dB → Ls)', '後右 Rrs (−3 dB → Rs)',
    ]),
    shortChannels: Object.freeze(['L', 'R', 'C', 'LFE', 'Lb', 'Rb', 'Ls', 'Rs']),
    sideFirstShortChannels: Object.freeze(['L', 'R', 'C', 'LFE', 'Lss', 'Rss', 'Lrs', 'Rrs']),
    downmix: '7.1->5.1',
  }),
});

function getStreamLayoutSpec(layout) {
  return Object.hasOwn(AUDIO_STREAM_LAYOUTS, layout) ? AUDIO_STREAM_LAYOUTS[layout] : null;
}

function getGroupRoleSpec(role) {
  return ROLE_BY_ID.get(String(role || '')) || null;
}

function layoutInputWidth(layout) {
  return getStreamLayoutSpec(layout)?.inputChannels || 1;
}

function layoutOutputWidth(layout) {
  return getStreamLayoutSpec(layout)?.outputChannels || 1;
}

function isDownmixLayout(layout) {
  return !!getStreamLayoutSpec(layout)?.downmix;
}

function channelOrderForLayout(layout, channelOrder = 'smpte') {
  return ['7.1', 'stereoFrom71', 'surround51From71'].includes(layout) && channelOrder === 'sideFirst'
    ? 'sideFirst'
    : 'smpte';
}

function ffmpegInputChannelNames(layout, channelOrder = 'smpte') {
  const spec = getStreamLayoutSpec(layout);
  if (!spec) return ['FC'];
  const sideFirst = channelOrderForLayout(layout, channelOrder) === 'sideFirst';
  if (spec.downmix) {
    return sideFirst && spec.sideFirstInputChannelNames ? spec.sideFirstInputChannelNames : (spec.inputChannelNames || spec.channelNames);
  }
  return sideFirst && spec.sideFirstChannelNames ? spec.sideFirstChannelNames : spec.channelNames;
}

function uiChannelLabels(layout, channelOrder = 'smpte', { short = false } = {}) {
  const spec = getStreamLayoutSpec(layout);
  if (!spec) return ['單聲道'];
  const sideFirst = channelOrderForLayout(layout, channelOrder) === 'sideFirst';
  if (short) {
    return sideFirst && spec.sideFirstShortChannels ? spec.sideFirstShortChannels : spec.shortChannels;
  }
  return sideFirst && spec.sideFirstUiChannels ? spec.sideFirstUiChannels : spec.uiChannels;
}

function normalizeAudioLanguage(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  if (LANGUAGE_BY_CODE.has(text)) return text;
  const lower = text.toLowerCase();
  if (LANGUAGE_BY_CODE.has(lower)) return lower;
  for (const lang of ALL_KNOWN_AUDIO_LANGUAGES) {
    if (!lang.code) continue;
    if (lang.label.toLowerCase() === lower || lang.shortLabel.toLowerCase() === lower) return lang.code;
    if (lang.aliases.includes(lower)) return lang.code;
  }
  return text.slice(0, 24);
}

function audioLanguageInfo(raw) {
  const code = normalizeAudioLanguage(raw);
  if (!code) return AUDIO_LANGUAGES[0];
  const preset = LANGUAGE_BY_CODE.get(code);
  if (preset) return preset;
  return { code, label: code, shortLabel: code, iso639_2: /^[a-z]{3}$/i.test(code) ? code.toLowerCase() : '', color: '#94a3b8', aliases: [] };
}

function audioLanguageLabel(raw) {
  const info = audioLanguageInfo(raw);
  if (!info.code) return '';
  return info.shortLabel || info.label || '';
}

function subtitleLanguageLabel(raw) {
  const code = normalizeAudioLanguage(raw);
  if (!code) return '';
  const preset = SUBTITLE_LANGUAGE_BY_CODE.get(code);
  if (preset) return preset.label;
  return audioLanguageLabel(code);
}

function audioLanguageContainerCode(raw) {
  return audioLanguageInfo(raw).iso639_2 || '';
}

function detectLanguageFromText(text) {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return '';
  const lower = raw.toLowerCase();
  for (const lang of ALL_KNOWN_AUDIO_LANGUAGES) {
    if (!lang.code || lang.code === 'zxx' || lang.code === 'und') continue;
    for (const alias of lang.aliases) {
      if (/^[a-z-]+$/i.test(alias)) {
        if (alias.length <= 2) {
          const re = new RegExp(`(?:^|[^a-z])${alias}(?:[^a-z]|$)`, 'i');
          if (re.test(lower)) return lang.code;
        } else if (lower.includes(alias)) {
          return lang.code;
        }
      } else if (raw.includes(alias)) {
        return lang.code;
      }
    }
  }
  return '';
}

function isRoleCompatibleWithLayout(spec, layout) {
  if (!spec) return false;
  if (spec.allowedLayouts.includes(layout)) return true;
  if (spec.kind === 'accessibility') return false;
  const layoutSpec = getStreamLayoutSpec(layout);
  if (!layoutSpec) return false;
  return Boolean(
    (layoutSpec.ffmpegLayout && spec.allowedLayouts.includes(layoutSpec.ffmpegLayout))
    || (layoutSpec.inputLayout && spec.allowedLayouts.includes(layoutSpec.inputLayout))
  );
}

function normalizeGroupRole(rawRole, layout = 'mono', name = '', disposition = null) {
  if (rawRole && ROLE_BY_ID.has(String(rawRole))) {
    const roleStr = String(rawRole);
    const spec = ROLE_BY_ID.get(roleStr);
    if (isRoleCompatibleWithLayout(spec, layout)) return roleStr;
  }
  const text = String(name || '');
  const lower = text.toLowerCase();
  const canUseAccessibilityRole = ROLE_BY_ID.get('HI').allowedLayouts.includes(layout);
  if (canUseAccessibilityRole) {
    const isHi = disposition?.hearing_impaired === 1 || disposition === 'hearing_impaired' || /(?:^|[\s_\-.(])hi(?:$|[\s_\-.)])|聽障|聽力障礙/i.test(text);
    if (isHi) return 'HI';
    const isVi = disposition?.visual_impaired === 1 || disposition === 'visual_impaired' || /(?:^|[\s_\-.(])(vi-?n|ad)(?:$|[\s_\-.)])|視障|視覺障礙|口述影像|旁白/i.test(text);
    if (isVi) return 'VI-N';
  }
  const isMe = /(?:^|[\s_\-.\d])m&?e(?:$|[\s_\-.])/i.test(lower) || /國際音|音樂音效/.test(text);
  if (layout === '7.1' || layout === 'stereoFrom71' || layout === 'surround51From71') return isMe ? '7.1ME' : '7.1FM';
  if (layout === '5.1' || layout === 'stereoFrom51') return isMe ? '5.1ME' : '5.1FM';
  if (layout === '2.1' || layout === 'stereoFrom21') return isMe ? '2.1ME' : '2.1FM';
  if (layout === 'stereo' || layout === 'stereoLtRt') return isMe ? '2.0ME' : '2.0FM';
  return 'mono';
}

function defaultLayoutForRole(role, currentLayout = '') {
  const spec = getGroupRoleSpec(role);
  if (!spec) return getStreamLayoutSpec(currentLayout) ? currentLayout : 'mono';
  if (spec.allowedLayouts.includes(currentLayout)) return currentLayout;
  return spec.defaultLayout;
}

function audioGroupDisposition(group) {
  if (!group) return '';
  const spec = getGroupRoleSpec(group.role);
  if (spec) return spec.disposition || '';
  if (group.disposition === 'hearing_impaired' || group.disposition === 'visual_impaired') {
    if (!group.layout || ['mono', 'stereo'].includes(group.layout)) return group.disposition;
  }
  return '';
}

function defaultAudioGroupName({ role = 'mono', layout = 'mono', language = '' } = {}) {
  const spec = getGroupRoleSpec(role);
  let base = spec?.shortLabel || getStreamLayoutSpec(layout)?.shortLabel || 'Mono';
  if (layout === 'stereoFrom51' || layout === 'stereoFrom71' || layout === 'stereoFrom21') {
    base = base.replace(/^[572]\.1/, '2.0');
  } else if (layout === 'surround51From71') {
    base = base.replace(/^7\.1/, '5.1');
  }
  const langLabel = audioLanguageLabel(language);
  if (!langLabel || language === 'zxx') return base;
  return `${base}-${langLabel}`;
}

function formatAudioGroupName(group) {
  const explicit = typeof group?.name === 'string' ? group.name.trim() : '';
  if (!explicit) return defaultAudioGroupName(group || {});
  const langLabel = audioLanguageLabel(group?.language);
  if (langLabel && group?.language !== 'zxx' && !explicit.includes(langLabel)) {
    return `${explicit}-${langLabel}`;
  }
  return explicit;
}

function inferGroupFromStream(stream, index = 0) {
  const channels = Math.max(1, Math.floor(Number(stream?.channels) || 1));
  const layout = channels >= 8 ? '7.1'
    : channels >= 6 ? '5.1'
      : channels === 3 ? '2.1'
        : channels === 2 ? 'stereo'
          : 'mono';
  const title = typeof stream?.title === 'string' ? stream.title.trim() : '';
  const role = normalizeGroupRole(stream?.role, layout, title, stream?.disposition);
  const effectiveLayout = defaultLayoutForRole(role, layout);
  const rawLang = stream?.lang || stream?.language || '';
  const normalizedLang = rawLang && rawLang.toLowerCase() !== 'und'
    ? normalizeAudioLanguage(rawLang)
    : detectLanguageFromText(title);
  const isMe = role.endsWith('ME');
  const language = normalizedLang || (isMe ? 'zxx' : '');
  const channelLayoutStr = String(stream?.channelLayout || stream?.channel_layout || '').toLowerCase();
  const channelOrder = effectiveLayout === '7.1' && /side|lss/.test(channelLayoutStr) ? 'sideFirst' : 'smpte';
  return {
    id: `grp-${index + 1}`,
    role,
    layout: effectiveLayout,
    language,
    channelOrder,
    name: title || defaultAudioGroupName({ role, layout: effectiveLayout, language }),
    disposition: audioGroupDisposition({ role, disposition: stream?.disposition }),
    channels,
  };
}

/* ===== 監聽立體聲係數矩陣（WebAudio 與 mpv 兩路共源） ===== */

/**
 * 單一群組內第 `channelIndex` 個聲道對監聽左右喇叭的增益係數。
 * @returns {{ gainL: number, gainR: number, isLfe: boolean }}
 */
function monitorPositionGains(layout, channelIndex, channelOrder = 'smpte') {
  const idx = Math.max(0, Math.floor(Number(channelIndex) || 0));
  switch (layout) {
    case 'stereo':
    case 'stereoLtRt':
      return idx === 0
        ? { gainL: 1, gainR: 0, isLfe: false }
        : { gainL: 0, gainR: 1, isLfe: false };
    case '2.1':
    case 'stereoFrom21':
      if (idx === 0) return { gainL: 1, gainR: 0, isLfe: false };
      if (idx === 1) return { gainL: 0, gainR: 1, isLfe: false };
      return { gainL: 0.5, gainR: 0.5, isLfe: true };
    case '5.1':
    case 'stereoFrom51':
      if (idx === 0) return { gainL: 1, gainR: 0, isLfe: false };
      if (idx === 1) return { gainL: 0, gainR: 1, isLfe: false };
      if (idx === 2) return { gainL: INV_SQRT2, gainR: INV_SQRT2, isLfe: false };
      if (idx === 3) return { gainL: 0.5, gainR: 0.5, isLfe: true };
      if (idx === 4) return { gainL: INV_SQRT2, gainR: 0, isLfe: false };
      return { gainL: 0, gainR: INV_SQRT2, isLfe: false };
    case '7.1':
    case 'stereoFrom71':
    case 'surround51From71':
      // 無論 SMPTE (BL, BR, SL, SR) 或影院側環繞先 (SL, SR, BL, BR)，
      // index 4/6 皆為左側環繞、5/7 皆為右側環繞，各 -6 dB 使左右總環繞能量與 5.1 (-3 dB) 一致。
      void channelOrder;
      if (idx === 0) return { gainL: 1, gainR: 0, isLfe: false };
      if (idx === 1) return { gainL: 0, gainR: 1, isLfe: false };
      if (idx === 2) return { gainL: INV_SQRT2, gainR: INV_SQRT2, isLfe: false };
      if (idx === 3) return { gainL: 0.5, gainR: 0.5, isLfe: true };
      if (idx === 4 || idx === 6) return { gainL: 0.5, gainR: 0, isLfe: false };
      return { gainL: 0, gainR: 0.5, isLfe: false };
    case 'mono':
    default:
      return { gainL: 1, gainR: 1, isLfe: false };
  }
}

/**
 * 判斷專案群組是否屬於「已編組的多群組專案」（有明確 Stereo / 2.1 / 5.1 / 7.1 / HI / VI-N 或命名群組）。
 * 全為未命名單聲道預設時視為「未編組新素材」，監聽預設全軌可聽方便辨識排列。
 */
function hasStructuredAudioGroups(groups) {
  if (!Array.isArray(groups) || !groups.length) return false;
  return groups.some(group => {
    if (!group || !Array.isArray(group.busIds) || !group.busIds.length) return false;
    if (group.layout && group.layout !== 'mono') return true;
    if (group.role && group.role !== 'mono') return true;
    if (group.language) return true;
    if (typeof group.name === 'string' && group.name.trim() && !/^A\d+\s+Mono$/i.test(group.name.trim())) return true;
    return false;
  });
}

function normalizeMonitorState(raw, groups = []) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validGroupIds = new Set((Array.isArray(groups) ? groups : []).map(g => String(g?.id || '')).filter(Boolean));
  const structured = hasStructuredAudioGroups(groups);
  let mode = src.mode === 'all' || src.mode === 'group' ? src.mode : (structured ? 'group' : 'all');
  let groupIds = Array.isArray(src.groupIds)
    ? [...new Set(src.groupIds.map(String).filter(id => validGroupIds.has(id)))]
    : [];
  if (mode === 'group') {
    if (!groupIds.length && groups.length && structured) {
      groupIds = [String(groups[0].id)];
    } else if (!structured) {
      mode = 'all';
      groupIds = [];
    }
  }
  return {
    mode,
    groupIds,
    lfeEnabled: true,
    monoCheck: !!src.monoCheck,
    followSubtitleLanguage: !!src.followSubtitleLanguage,
  };
}

/**
 * 計算專案每一條 bus 在目前監聽狀態下的左右聲道係數 `{ audible, gainL, gainR, groupId, channelLabel, isLfe }`。
 * 規則（ADR-0004 §3）：
 * 1. 單軌 Solo 優先於監聽群組與群組 Mute（方便辨認原音軌），且保留該軌原本聲像位置。
 * 2. 群組 Solo 優先於其他未 Solo 群組。
 * 3. 無單軌/群組 Solo 時，若 monitor.mode === 'group' 且專案已有結構化群組，只監聽 monitor.groupIds。
 * 4. 群組音量 `group.volume` 與單軌音量 `bus.volume` 相乘。
 * 5. `lfeEnabled === false` 靜音 LFE 監聽；`monoCheck === true` 將左右聲道平均折疊為單聲道。
 */
function computeProjectMonitorMap(project) {
  const buses = Array.isArray(project?.buses) ? project.buses : [];
  const groups = Array.isArray(project?.groups) && project.groups.length
    ? project.groups
    : (Array.isArray(project?.exportLayout?.streams) ? project.exportLayout.streams : []);
  const monitor = normalizeMonitorState(project?.monitor, groups);

  const busOwner = new Map();
  for (const group of groups) {
    if (!group || !Array.isArray(group.busIds)) continue;
    const labels = uiChannelLabels(group.layout || 'mono', group.channelOrder, { short: true });
    group.busIds.forEach((busId, channelIndex) => {
      const key = String(busId);
      if (!busOwner.has(key)) {
        busOwner.set(key, { group, channelIndex, channelLabel: labels[channelIndex] || `Ch${channelIndex + 1}` });
      }
    });
  }

  const anyBusSolo = buses.some(bus => !!bus?.solo);
  const anyGroupSolo = !anyBusSolo && groups.some(group => !!group?.solo);
  const activeMonitorGroupIds = new Set(monitor.mode === 'group' ? monitor.groupIds : []);

  const result = new Map();
  for (const bus of buses) {
    const id = String(bus?.id || '');
    if (!id) continue;
    const owner = busOwner.get(id) || null;
    const group = owner?.group || null;

    // 判斷本 bus 在監聽中是否被選通
    let audible = false;
    if (anyBusSolo) {
      audible = !!bus.solo && !bus.muted;
    } else if (anyGroupSolo) {
      audible = !!group?.solo && !group.muted && !bus.muted;
    } else if (monitor.mode === 'group' && activeMonitorGroupIds.size > 0) {
      audible = !!group && activeMonitorGroupIds.has(String(group.id)) && !group.muted && !bus.muted;
    } else {
      audible = !bus.muted && !group?.muted;
    }

    const busGain = Math.max(0, Number(bus?.volume == null ? 1 : bus.volume) || 0);
    const groupGain = Math.max(0, Number(group?.volume == null ? 1 : group.volume) || 0);
    const totalBusGain = busGain * groupGain;

    const pos = owner
      ? monitorPositionGains(group.layout || 'mono', owner.channelIndex, group.channelOrder)
      : { gainL: 1, gainR: 1, isLfe: false };

    let gainL = audible ? pos.gainL * totalBusGain : 0;
    let gainR = audible ? pos.gainR * totalBusGain : 0;

    if (pos.isLfe && !monitor.lfeEnabled) {
      gainL = 0;
      gainR = 0;
    }
    if (monitor.monoCheck && (gainL > 0 || gainR > 0)) {
      const mono = (gainL + gainR) * 0.5;
      gainL = mono;
      gainR = mono;
    }

    result.set(id, {
      audible: audible && totalBusGain > 0 && (gainL > 0 || gainR > 0),
      busAudible: !bus.muted && (anyBusSolo ? !!bus.solo : (!group?.muted && (!anyGroupSolo || !!group?.solo))) && totalBusGain > 0,
      busGain: totalBusGain,
      gainL,
      gainR,
      isLfe: pos.isLfe,
      groupId: group ? String(group.id) : null,
      channelIndex: owner ? owner.channelIndex : 0,
      channelLabel: owner ? owner.channelLabel : '',
    });
  }
  return result;
}

/* ===== 素材音訊分組配置（Clip / Source Audio Groups） ===== */

const SOURCE_GROUP_PRESETS = Object.freeze([
  Object.freeze({ id: 'src-2-fm', count: 2, label: '2.0FM', groups: [
    { role: '2.0FM', layout: 'stereo', language: '', name: '2.0FM' },
  ] }),
  Object.freeze({ id: 'src-2-me', count: 2, label: '2.0ME', groups: [
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
  ] }),
  Object.freeze({ id: 'src-2-mono', count: 2, label: '2× Mono', groups: [
    { role: 'mono', layout: 'mono', language: '', name: 'Mono 1' },
    { role: 'mono', layout: 'mono', language: '', name: 'Mono 2' },
  ] }),
  Object.freeze({ id: 'src-3-21', count: 3, label: '2.1FM', groups: [
    { role: '2.1FM', layout: '2.1', language: '', name: '2.1FM' },
  ] }),
  Object.freeze({ id: 'src-3-fm-hi', count: 3, label: '2.0FM + HI', groups: [
    { role: '2.0FM', layout: 'stereo', language: '', name: '2.0FM' },
    { role: 'HI', layout: 'mono', language: '', name: 'HI' },
  ] }),
  Object.freeze({ id: 'src-3-fm-vin', count: 3, label: '2.0FM + VI-N', groups: [
    { role: '2.0FM', layout: 'stereo', language: '', name: '2.0FM' },
    { role: 'VI-N', layout: 'mono', language: '', name: 'VI-N' },
  ] }),
  Object.freeze({ id: 'src-4-fm-me', count: 4, label: '2.0FM + 2.0ME', groups: [
    { role: '2.0FM', layout: 'stereo', language: '', name: '2.0FM' },
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
  ] }),
  Object.freeze({ id: 'src-4-bi', count: 4, label: '2.0FM-國語 + 2.0FM-粵語', groups: [
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
    { role: '2.0FM', layout: 'stereo', language: 'yue', name: '2.0FM-粵語' },
  ] }),
  Object.freeze({ id: 'src-4-access', count: 4, label: '2.0FM + HI + VI-N', groups: [
    { role: '2.0FM', layout: 'stereo', language: '', name: '2.0FM' },
    { role: 'HI', layout: 'mono', language: '', name: 'HI' },
    { role: 'VI-N', layout: 'mono', language: '', name: 'VI-N' },
  ] }),
  Object.freeze({ id: 'src-6-51fm', count: 6, label: '5.1FM', groups: [
    { role: '5.1FM', layout: '5.1', language: '', name: '5.1FM' },
  ] }),
  Object.freeze({ id: 'src-6-51me', count: 6, label: '5.1ME', groups: [
    { role: '5.1ME', layout: '5.1', language: 'zxx', name: '5.1ME' },
  ] }),
  Object.freeze({ id: 'src-6-bi-me', count: 6, label: '2.0FM-國語 + 2.0FM-粵語 + 2.0ME', groups: [
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
    { role: '2.0FM', layout: 'stereo', language: 'yue', name: '2.0FM-粵語' },
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
  ] }),
  Object.freeze({ id: 'src-8-51-20', count: 8, label: '5.1FM + 2.0FM', groups: [
    { role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語' },
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
  ] }),
  Object.freeze({ id: 'src-8-20-51', count: 8, label: '2.0FM + 5.1FM', groups: [
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
    { role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語' },
  ] }),
  Object.freeze({ id: 'src-8-51-me', count: 8, label: '5.1FM + 2.0ME', groups: [
    { role: '5.1FM', layout: '5.1', language: '', name: '5.1FM' },
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
  ] }),
  Object.freeze({ id: 'src-8-71', count: 8, label: '7.1FM', groups: [
    { role: '7.1FM', layout: '7.1', language: '', name: '7.1FM' },
  ] }),
  Object.freeze({ id: 'src-10-51-20-me', count: 10, label: '5.1FM + 2.0FM + 2.0ME', groups: [
    { role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語' },
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
  ] }),
  Object.freeze({ id: 'src-10-71-20', count: 10, label: '7.1FM + 2.0FM', groups: [
    { role: '7.1FM', layout: '7.1', language: 'cmn', name: '7.1FM-國語' },
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
  ] }),
  Object.freeze({ id: 'src-12-51-bi', count: 12, label: '5.1FM-國語 + 5.1FM-粵語', groups: [
    { role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語' },
    { role: '5.1FM', layout: '5.1', language: 'yue', name: '5.1FM-粵語' },
  ] }),
  Object.freeze({ id: 'src-12-51-me', count: 12, label: '5.1FM + 5.1ME', groups: [
    { role: '5.1FM', layout: '5.1', language: '', name: '5.1FM' },
    { role: '5.1ME', layout: '5.1', language: 'zxx', name: '5.1ME' },
  ] }),
  Object.freeze({ id: 'src-14-51-20-51me', count: 14, label: '5.1FM + 2.0FM + 5.1ME', groups: [
    { role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語' },
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
    { role: '5.1ME', layout: '5.1', language: 'zxx', name: '5.1ME' },
  ] }),
  Object.freeze({ id: 'src-16-20fm-20me-51fm-51me', count: 16, label: '2.0FM + 2.0ME + 5.1FM + 5.1ME', groups: [
    { role: '2.0FM', layout: 'stereo', language: '', name: '2.0FM' },
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
    { role: '5.1FM', layout: '5.1', language: '', name: '5.1FM' },
    { role: '5.1ME', layout: '5.1', language: 'zxx', name: '5.1ME' },
  ] }),
  Object.freeze({ id: 'src-16-51fm-51me-20fm-20me', count: 16, label: '5.1FM + 5.1ME + 2.0FM + 2.0ME', groups: [
    { role: '5.1FM', layout: '5.1', language: '', name: '5.1FM' },
    { role: '5.1ME', layout: '5.1', language: 'zxx', name: '5.1ME' },
    { role: '2.0FM', layout: 'stereo', language: '', name: '2.0FM' },
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
  ] }),
  Object.freeze({ id: 'src-16-51fm-20fm-51me-20me', count: 16, label: '5.1FM + 2.0FM + 5.1ME + 2.0ME', groups: [
    { role: '5.1FM', layout: '5.1', language: '', name: '5.1FM' },
    { role: '2.0FM', layout: 'stereo', language: '', name: '2.0FM' },
    { role: '5.1ME', layout: '5.1', language: 'zxx', name: '5.1ME' },
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
  ] }),
  Object.freeze({ id: 'src-16-bi', count: 16, label: '國語 5.1+2.0 + 粵語 5.1+2.0', groups: [
    { role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語' },
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
    { role: '5.1FM', layout: '5.1', language: 'yue', name: '5.1FM-粵語' },
    { role: '2.0FM', layout: 'stereo', language: 'yue', name: '2.0FM-粵語' },
  ] }),
  Object.freeze({ id: 'src-18-bi-me', count: 18, label: '國語 5.1+2.0 + 粵語 5.1+2.0 + 2.0ME', groups: [
    { role: '5.1FM', layout: '5.1', language: 'cmn', name: '5.1FM-國語' },
    { role: '2.0FM', layout: 'stereo', language: 'cmn', name: '2.0FM-國語' },
    { role: '5.1FM', layout: '5.1', language: 'yue', name: '5.1FM-粵語' },
    { role: '2.0FM', layout: 'stereo', language: 'yue', name: '2.0FM-粵語' },
    { role: '2.0ME', layout: 'stereo', language: 'zxx', name: '2.0ME' },
  ] }),
]);

function normalizeSourceGroups(rawGroups, availableChannels = null) {
  if (!Array.isArray(rawGroups) || !rawGroups.length) return null;
  const validKeys = Array.isArray(availableChannels)
    ? new Set(availableChannels.map(ch => `${Number(ch?.sourceStream) || 0}:${Number(ch?.sourceChannel) || 0}`))
    : null;
  const usedIds = new Set();
  const out = [];
  rawGroups.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return;
    let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `sg-${idx + 1}`;
    while (usedIds.has(id)) id = `sg-${out.length + 1}-${usedIds.size + 1}`;
    usedIds.add(id);
    const rawLayout = typeof raw.layout === 'string' && getStreamLayoutSpec(raw.layout) && !isDownmixLayout(raw.layout)
      ? raw.layout
      : 'mono';
    const role = normalizeGroupRole(raw.role, rawLayout, raw.name, raw.disposition);
    const layout = defaultLayoutForRole(role, rawLayout);
    const language = normalizeAudioLanguage(raw.language);
    const channelOrder = channelOrderForLayout(layout, raw.channelOrder);
    const disposition = audioGroupDisposition({ role, disposition: raw.disposition });
    const name = typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, 120)
      : defaultAudioGroupName({ role, layout, language });
    const seenCh = new Set();
    const channels = (Array.isArray(raw.channels) ? raw.channels : [])
      .map(ch => ({
        sourceStream: Math.max(0, Math.floor(Number(ch?.sourceStream) || 0)),
        sourceChannel: Math.max(0, Math.floor(Number(ch?.sourceChannel) || 0)),
      }))
      .filter(ch => {
        const key = `${ch.sourceStream}:${ch.sourceChannel}`;
        if (seenCh.has(key)) return false;
        if (validKeys && !validKeys.has(key)) return false;
        seenCh.add(key);
        return true;
      });
    if (!channels.length) return;
    out.push({
      id,
      role,
      layout,
      ...(language ? { language } : {}),
      ...(channelOrder === 'sideFirst' ? { channelOrder } : {}),
      ...(disposition ? { disposition } : {}),
      ...(raw.enabled === false ? { enabled: false } : {}),
      name,
      channels,
    });
  });
  return out.length ? out : null;
}

const FILENAME_AUDIO_TOKEN_RE = /^(?:(7\.?1|5\.?1|2\.?1|2\.?0)(FM|M&?E)|(HI)|(VI-?N|AD)|(1\.?0|MONO))$/i;
const FILENAME_BARE_LAYOUT_RE = /^(7\.?1|5\.?1|2\.?1|2\.?0)$/i;

function parseAudioGroupToken(rawToken, { allowBareLayout = false } = {}) {
  const token = String(rawToken || '').trim();
  if (!token) return null;
  const m = FILENAME_AUDIO_TOKEN_RE.exec(token);
  if (m) {
    if (m[1] && m[2]) {
      const digits = m[1].replace('.', '');
      const kind = /me/i.test(m[2]) ? 'ME' : 'FM';
      const layout = digits === '71' ? '7.1' : digits === '51' ? '5.1' : digits === '21' ? '2.1' : 'stereo';
      const role = `${digits === '71' ? '7.1' : digits === '51' ? '5.1' : digits === '21' ? '2.1' : '2.0'}${kind}`;
      return { role, layout, isMe: kind === 'ME' };
    }
    if (m[3]) return { role: 'HI', layout: 'mono', isMe: false };
    if (m[4]) return { role: 'VI-N', layout: 'mono', isMe: false };
    if (m[5]) return { role: 'mono', layout: 'mono', isMe: false };
  }
  if (allowBareLayout && FILENAME_BARE_LAYOUT_RE.test(token)) {
    const digits = token.replace('.', '');
    const layout = digits === '71' ? '7.1' : digits === '51' ? '5.1' : digits === '21' ? '2.1' : 'stereo';
    const role = `${digits === '71' ? '7.1' : digits === '51' ? '5.1' : digits === '21' ? '2.1' : '2.0'}FM`;
    return { role, layout, isMe: false };
  }
  return null;
}

/**
 * 依檔名中的業界混音規格鏈（例：`20FM+20ME+51FM+51ME`、`51FM+20FM`、`5.1FM+5.1ME+2.0FM+2.0ME`）
 * 自動推導素材音訊編組；僅於總聲道數與素材實際聲道數完全吻合時才採用，避免誤判。
 */
function parseSourceGroupsFromFilename(filename, routes, defaultLanguage = '') {
  const name = typeof filename === 'string' ? filename.trim() : '';
  if (!name || !Array.isArray(routes) || !routes.length) return null;
  const stem = name.replace(/\.[^.\\/]+$/, '');
  const totalCh = routes.length;
  const baseLang = normalizeAudioLanguage(defaultLanguage);

  // 1. 優先比對以「+」串接的規格鏈（如 20FM+20ME+51FM+51ME、51FM+20FM、51+20）
  const segments = stem.split(/[\s_\-()[\]{},;/\\]+/).filter(Boolean);
  let matchedSpecs = null;
  for (const seg of segments) {
    if (!seg.includes('+')) continue;
    const parts = seg.split('+').filter(Boolean);
    if (parts.length < 2) continue;
    const specs = parts.map(part => parseAudioGroupToken(part, { allowBareLayout: true }));
    if (specs.some(s => !s)) continue;
    const sum = specs.reduce((acc, s) => acc + layoutInputWidth(s.layout), 0);
    if (sum === totalCh) {
      matchedSpecs = specs;
      break;
    }
  }

  // 2. 次優先：比對檔名內連續出現的明確角色標記（如 51FM_20FM、20FM_20ME_51FM_51ME）
  if (!matchedSpecs) {
    const parsedSeq = segments.map(seg => parseAudioGroupToken(seg, { allowBareLayout: false }));
    for (let i = 0; i < parsedSeq.length; i++) {
      if (!parsedSeq[i]) continue;
      let sum = 0;
      const run = [];
      for (let j = i; j < parsedSeq.length && parsedSeq[j]; j++) {
        run.push(parsedSeq[j]);
        sum += layoutInputWidth(parsedSeq[j].layout);
        if (sum === totalCh) {
          matchedSpecs = run;
          break;
        }
        if (sum > totalCh) break;
      }
      if (matchedSpecs) break;
    }
  }

  if (!matchedSpecs || !matchedSpecs.length) return null;

  let cursor = 0;
  const groups = [];
  matchedSpecs.forEach((spec, idx) => {
    const width = layoutInputWidth(spec.layout);
    const slice = routes.slice(cursor, cursor + width);
    cursor += width;
    if (slice.length !== width) return;
    const language = spec.isMe ? 'zxx' : (baseLang && baseLang !== 'zxx' ? baseLang : '');
    const disposition = audioGroupDisposition({ role: spec.role });
    groups.push({
      id: `sg-${idx + 1}`,
      role: spec.role,
      layout: spec.layout,
      ...(language ? { language } : {}),
      ...(disposition ? { disposition } : {}),
      name: defaultAudioGroupName({ role: spec.role, layout: spec.layout, language }),
      channels: slice.map(r => ({
        sourceStream: Math.max(0, Math.floor(Number(r?.sourceStream) || 0)),
        sourceChannel: Math.max(0, Math.floor(Number(r?.sourceChannel) || 0)),
      })),
    });
  });
  return groups.length === matchedSpecs.length ? groups : null;
}

/**
 * 讀取素材目前的音訊分組配置：
 * 1. 優先採用使用者自訂的 `sourceMap.groups`；
 * 2. 若檔名或 stream 標題含總聲道數吻合的規格鏈（如 `20FM+20ME+51FM+51ME`），自動拆出精確編組；
 * 3. 否則在母帶含多聲道 packed stream（單一 stream ≤ 8 軌）時由 `sourceMap.streams` 推斷；
 *    單一 >8 軌 stream（無檔名規格提示）不強行壓成 7.1FM 截斷後段聲道。
 */
function hydrateUnsavedSourceGroupsFromProjectStreams(sourceMap, groups, projectStreams, otherUsedBusIds = null) {
  if (!Array.isArray(groups) || !groups.length || !Array.isArray(projectStreams) || !projectStreams.length) return groups;
  const routes = Array.isArray(sourceMap?.channels) ? sourceMap.channels : [];
  const routeByKey = new Map(routes.map(r => [`${Math.max(0, Math.floor(Number(r?.sourceStream) || 0))}:${Math.max(0, Math.floor(Number(r?.sourceChannel) || 0))}`, r]));
  const otherSet = otherUsedBusIds instanceof Set
    ? otherUsedBusIds
    : Array.isArray(otherUsedBusIds)
      ? new Set(otherUsedBusIds.map(String))
      : null;
  return groups.map(g => {
    const width = layoutInputWidth(g.layout);
    const mapped = (g.channels || []).map(ch => {
      const r = routeByKey.get(`${Math.max(0, Math.floor(Number(ch?.sourceStream) || 0))}:${Math.max(0, Math.floor(Number(ch?.sourceChannel) || 0))}`);
      return r && r.enabled !== false && Array.isArray(r.busIds) && r.busIds.length === 1 ? String(r.busIds[0]) : '';
    });
    if (mapped.length !== width || mapped.some(id => !id)) return g;
    if (otherSet && mapped.some(id => otherSet.has(id))) return g;
    const hit = projectStreams.find(s =>
      !s?.derivedFrom
      && Array.isArray(s?.busIds) && s.busIds.length === width
      && s.busIds.every((id, i) => String(id) === mapped[i])
      && (s.language || s.role || s.name)
    );
    if (!hit) return g;
    const role = hit.role ? normalizeGroupRole(hit.role, g.layout, hit.name, hit.disposition) : g.role;
    const layout = defaultLayoutForRole(role, g.layout);
    const language = normalizeAudioLanguage(hit.language || g.language || '');
    const name = hit.name || defaultAudioGroupName({ role, layout, language });
    return {
      ...g,
      role,
      layout,
      ...(language ? { language } : {}),
      name,
    };
  });
}

function inferSourceGroupsFromMap(sourceMap, { sourceName = '', allowFilename = true, projectStreams = null, otherUsedBusIds = null } = {}) {
  const routes = Array.isArray(sourceMap?.channels) ? sourceMap.channels : [];
  if (!routes.length) return [];
  const saved = normalizeSourceGroups(sourceMap?.groups, routes);
  if (saved) return saved;

  const metaList = Array.isArray(sourceMap?.streams) ? sourceMap.streams : [];
  const firstMeta = metaList[0] || null;
  if (allowFilename) {
    const candidateName = sourceName || sourceMap?.sourceName || firstMeta?.title || '';
    const fromFilename = parseSourceGroupsFromFilename(candidateName, routes);
    if (fromFilename) {
      return hydrateUnsavedSourceGroupsFromProjectStreams(sourceMap, fromFilename, projectStreams, otherUsedBusIds);
    }
  }

  const byStream = new Map();
  for (const r of routes) {
    const s = Math.max(0, Math.floor(Number(r?.sourceStream) || 0));
    if (!byStream.has(s)) byStream.set(s, []);
    byStream.get(s).push({ sourceStream: s, sourceChannel: Math.max(0, Math.floor(Number(r?.sourceChannel) || 0)) });
  }
  const entries = [...byStream.entries()].sort((a, b) => a[0] - b[0]);
  const hasPackedMulti = entries.some(([, list]) => list.length > 1);
  if (!hasPackedMulti) return [];
  if (entries.some(([, list]) => list.length > 8)) return [];

  const inferredList = entries.map(([streamIdx, list], idx) => {
    const meta = metaList[streamIdx] || { channels: list.length };
    const inferred = inferGroupFromStream({ ...meta, channels: list.length }, idx);
    const isMe = String(inferred.role || '').endsWith('ME');
    const language = isMe ? 'zxx' : '';
    return {
      id: `sg-${idx + 1}`,
      role: inferred.role,
      layout: inferred.layout,
      ...(language ? { language } : {}),
      ...(inferred.channelOrder === 'sideFirst' ? { channelOrder: 'sideFirst' } : {}),
      ...(inferred.disposition ? { disposition: inferred.disposition } : {}),
      name: defaultAudioGroupName({ role: inferred.role, layout: inferred.layout, language }),
      channels: list,
    };
  });
  return hydrateUnsavedSourceGroupsFromProjectStreams(sourceMap, inferredList, projectStreams, otherUsedBusIds);
}

function buildSourceGroupsFromPreset(preset, routes) {
  if (!preset || !Array.isArray(preset.groups) || !Array.isArray(routes) || !routes.length) return [];
  let cursor = 0;
  const groups = [];
  preset.groups.forEach((spec, idx) => {
    const width = layoutInputWidth(spec.layout);
    const slice = routes.slice(cursor, cursor + width);
    cursor += width;
    if (!slice.length) return;
    const role = normalizeGroupRole(spec.role, spec.layout, spec.name);
    const layout = defaultLayoutForRole(role, spec.layout);
    const language = normalizeAudioLanguage(spec.language);
    const disposition = audioGroupDisposition({ role });
    groups.push({
      id: `sg-${idx + 1}`,
      role,
      layout,
      ...(language ? { language } : {}),
      ...(disposition ? { disposition } : {}),
      name: spec.name || defaultAudioGroupName({ role, layout, language }),
      channels: slice.map(r => ({
        sourceStream: Math.max(0, Math.floor(Number(r?.sourceStream) || 0)),
        sourceChannel: Math.max(0, Math.floor(Number(r?.sourceChannel) || 0)),
      })),
    });
  });
  return groups;
}

function sourceChannelGroupLabel(sourceMap, sourceStream, sourceChannel, options = {}) {
  const groups = inferSourceGroupsFromMap(sourceMap, options);
  if (!groups.length) return null;
  const s = Math.max(0, Math.floor(Number(sourceStream) || 0));
  const c = Math.max(0, Math.floor(Number(sourceChannel) || 0));
  for (const group of groups) {
    const pos = (group.channels || []).findIndex(ch => ch.sourceStream === s && ch.sourceChannel === c);
    if (pos >= 0) {
      const speakers = uiChannelLabels(group.layout || 'mono', group.channelOrder, { short: true });
      const speakerLabel = speakers[pos] || `Ch${pos + 1}`;
      const groupName = formatAudioGroupName(group);
      return {
        groupId: group.id,
        groupName,
        role: group.role || 'mono',
        language: group.language || '',
        enabled: group.enabled !== false,
        channelIndex: pos,
        speakerLabel,
        fullLabel: `${groupName} · ${speakerLabel}`,
      };
    }
  }
  return null;
}

/* ===== 素材非連續／自訂聲道順序純規則 ===== */

function isContiguousChannelIndices(indices, expectedWidth = null) {
  if (!Array.isArray(indices) || !indices.length) return false;
  if (expectedWidth != null && indices.length !== expectedWidth) return false;
  for (let i = 0; i < indices.length; i++) {
    const n = indices[i];
    if (!Number.isInteger(n) || n < 0) return false;
    if (i > 0 && n !== indices[i - 1] + 1) return false;
  }
  return true;
}

function formatSourceChannelRangeLabel(oneBasedNums) {
  const nums = (Array.isArray(oneBasedNums) ? oneBasedNums : [])
    .map(n => Math.floor(Number(n)))
    .filter(n => Number.isInteger(n) && n >= 1);
  if (!nums.length) return '';
  if (nums.length === 1) return `Ch ${nums[0]}`;
  let contiguous = true;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] !== nums[i - 1] + 1) {
      contiguous = false;
      break;
    }
  }
  if (contiguous) return `Ch ${nums[0]}–${nums[nums.length - 1]}`;
  return `Ch ${nums.join(',')}`;
}

function parseChannelSequenceInput(rawText, { expectedCount, maxChannel } = {}) {
  const text = String(rawText ?? '').trim();
  const need = Math.max(1, Math.floor(Number(expectedCount) || 1));
  const limit = Math.max(1, Math.floor(Number(maxChannel) || 1));
  if (!text) {
    return { ok: false, error: `請輸入 ${need} 個素材聲道編號（1–${limit}）` };
  }
  const cleaned = text
    .replace(/[#＃]/g, ' ')
    .replace(/\bch(?:annel)?\s*/gi, ' ')
    .replace(/[,，、；;/|]+/g, ' ')
    .replace(/[–—~～]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .trim();
  const rawTokens = cleaned.split(/\s+/).filter(Boolean);
  const nums = [];
  for (const tok of rawTokens) {
    const rangeMatch = /^(\d+)-(\d+)$/.exec(tok);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (!Number.isInteger(a) || !Number.isInteger(b) || Math.abs(b - a) > MAX_PROJECT_AUDIO_BUSES) {
        return { ok: false, error: `無法解析聲道範圍「${tok}」` };
      }
      const step = a <= b ? 1 : -1;
      for (let v = a; step > 0 ? v <= b : v >= b; v += step) nums.push(v);
      continue;
    }
    if (!/^\d+$/.test(tok)) {
      return { ok: false, error: `無法辨識「${tok}」，請輸入 1–${limit} 的數字` };
    }
    nums.push(Number(tok));
  }
  const outOfRange = nums.find(n => !Number.isInteger(n) || n < 1 || n > limit);
  if (outOfRange != null) {
    return { ok: false, error: `聲道 #${outOfRange} 超出本素材範圍（共 ${limit} 軌：1–${limit}）` };
  }
  const seen = new Set();
  for (const n of nums) {
    if (seen.has(n)) {
      return { ok: false, error: `聲道 #${n} 重複指定，同一群組內每個喇叭須對應不同素材聲道` };
    }
    seen.add(n);
  }
  if (nums.length !== need) {
    return {
      ok: false,
      error: `此編組需要 ${need} 個聲道，目前輸入 ${nums.length} 個`,
      partialChannels: nums,
    };
  }
  return {
    ok: true,
    channels: nums,
    indices: nums.map(n => n - 1),
  };
}

function channelOrderPresetsForLayout(layout, channelOrder = 'smpte') {
  const key = isDownmixLayout(layout) ? getStreamLayoutSpec(layout).inputLayout : layout;
  if (key === 'stereo' || key === 'stereoLtRt') {
    return [
      { id: 'std', label: '標準連續 (L, R)', offsets: [0, 1] },
      { id: 'swap-lr', label: '左右對調 (R, L)', offsets: [1, 0] },
    ];
  }
  if (key === '2.1') {
    return [
      { id: 'std', label: '標準連續 (L, R, LFE)', offsets: [0, 1, 2] },
      { id: 'lfe-first', label: 'LFE 在前 (LFE, L, R)', offsets: [1, 2, 0] },
    ];
  }
  if (key === '5.1') {
    return [
      { id: 'std', label: '標準連續 (1 2 3 4 5 6)', offsets: [0, 1, 2, 3, 4, 5], hint: '素材依序為 L, R, C, LFE, Ls, Rs' },
      { id: 'clfe-last', label: 'C/LFE 在後 (1 2 5 6 3 4)', offsets: [0, 1, 4, 5, 2, 3], hint: '素材依序為 L, R, Ls, Rs, C, LFE' },
      { id: 'swap-clfe', label: 'C/LFE 對調 (1 2 4 3 5 6)', offsets: [0, 1, 3, 2, 4, 5], hint: '素材依序為 L, R, LFE, C, Ls, Rs（例：7 8 10 9 11 12）' },
      { id: 'film', label: 'Film 電影序 (1 3 2 6 4 5)', offsets: [0, 2, 1, 5, 3, 4], hint: '素材依序為 L, C, R, Ls, Rs, LFE' },
    ];
  }
  if (key === '7.1') {
    const isSideFirst = channelOrderForLayout('7.1', channelOrder) === 'sideFirst';
    return [
      { id: 'std', label: '標準連續 (1–8)', offsets: [0, 1, 2, 3, 4, 5, 6, 7], hint: '依目前 7.1 目標喇叭順序連續對應' },
      { id: 'clfe-last', label: 'C/LFE 在最後 (1 2 7 8 3 4 5 6)', offsets: [0, 1, 6, 7, 2, 3, 4, 5], hint: '素材將 C, LFE 置於第 7、8 軌' },
      { id: 'swap-clfe', label: 'C/LFE 對調 (1 2 4 3 5 6 7 8)', offsets: [0, 1, 3, 2, 4, 5, 6, 7], hint: '素材第 3、4 軌為 LFE, C' },
      { id: 'swap-sur', label: '後／側環繞對調 (1–4 7 8 5 6)', offsets: [0, 1, 2, 3, 6, 7, 4, 5], hint: '交換第 5–6 軌與第 7–8 軌環繞對' },
      {
        id: 'film',
        label: isSideFirst ? 'Film 電影序 (1 3 2 8 4 5 6 7)' : 'Film 電影序 (1 3 2 8 6 7 4 5)',
        offsets: isSideFirst ? [0, 2, 1, 7, 3, 4, 5, 6] : [0, 2, 1, 7, 5, 6, 3, 4],
        hint: '素材依序為 L, C, R, Lss, Rss, Lrs, Rrs, LFE',
      },
    ];
  }
  return [];
}

/* ===== 依發音語言分組純規則（時間軸／混音器／音軌設定共用） ===== */

function audioLanguageGroupMeta(rawLanguage, role = '') {
  const lang = normalizeAudioLanguage(rawLanguage);
  const roleStr = String(role || '');
  if (lang === 'zxx' || (!lang && roleStr.endsWith('ME'))) {
    return {
      key: 'lang:zxx',
      language: 'zxx',
      label: 'M&E',
      shortLabel: 'M&E',
      color: '#22c55e',
      isMe: true,
      orderRank: 2,
    };
  }
  if (lang) {
    const info = audioLanguageInfo(lang);
    return {
      key: `lang:${info.code}`,
      language: info.code,
      label: info.label || info.code,
      shortLabel: info.shortLabel || info.label || info.code,
      color: info.color || '#38bdf8',
      isMe: false,
      orderRank: 0,
    };
  }
  return {
    key: 'lang:__none__',
    language: '',
    label: '未指定語言',
    shortLabel: '未指定',
    color: '#94a3b8',
    isMe: false,
    orderRank: 1,
  };
}

function groupAudioItemsByLanguage(items) {
  const list = Array.isArray(items) ? items : [];
  const buckets = new Map();
  list.forEach((item, index) => {
    if (!item) return;
    const meta = audioLanguageGroupMeta(item.language, item.role);
    let bucket = buckets.get(meta.key);
    if (!bucket) {
      bucket = {
        ...meta,
        items: [],
        indices: [],
        channelCount: 0,
      };
      buckets.set(meta.key, bucket);
    }
    bucket.items.push(item);
    bucket.indices.push(index);
    const chCount = Array.isArray(item.busIds) && item.busIds.length
      ? item.busIds.length
      : Array.isArray(item.channels) && item.channels.length
        ? item.channels.length
        : Number(item.channelCount) > 0
          ? Number(item.channelCount)
          : layoutInputWidth(item.layout || 'mono');
    bucket.channelCount += chCount;
  });
  return [...buckets.values()].sort((a, b) => a.orderRank - b.orderRank);
}

function shouldGroupAudioByLanguage(items) {
  const list = Array.isArray(items) ? items : [];
  if (list.length < 2) return false;
  const buckets = groupAudioItemsByLanguage(list);
  return buckets.some(b => !!b.language);
}

/**
 * 判斷一組音訊輸出群組／素材編組是否為 M&E（`language === 'zxx'`、角色以 `ME` 結尾、或名稱明確標示 `ME`／`M&E`）。
 */
function isMeAudioGroup(item) {
  if (!item || typeof item !== 'object') return false;
  const role = item.role || normalizeGroupRole('', item.layout || 'stereo', item.name || '');
  return audioLanguageGroupMeta(item.language, role).isMe;
}

/**
 * 計算匯出交付時的預設音軌群組：
 * 只要專案中有任何非 M&E 的音軌群組，M&E 預設一律不勾選（不加入預設輸出，使用者有需要再自行勾選）；
 * 若整支序列僅有 M&E 音軌（例如獨立 M&E 版本序列），則保留 M&E 避免輸出為空。
 */
function defaultDeliveryAudioStreams(streams) {
  const list = Array.isArray(streams) ? streams : [];
  if (!list.length) return [];
  const nonMe = list.filter(stream => stream && !isMeAudioGroup(stream));
  return nonMe.length ? nonMe : list;
}

/**
 * 縮短多支長檔名音訊來源的共同前綴（依詞彙分隔符 `_`、`-`、空白切齊），
 * 避免 `Movie_24fps_20FM.wav` 與 `Movie_24fps_20FM_國語.wav` 在 `20FM` 中途斷裂。
 */
function formatDistinctiveSourceName(name, allNames = [], { maxLen = 28 } = {}) {
  const text = String(name || '').trim();
  if (!text) return '';
  const peers = (Array.isArray(allNames) ? allNames : [])
    .map(s => String(s || '').trim())
    .filter(s => s && s !== text);
  if (peers.length) {
    let prefixLen = text.length;
    for (const s of peers) {
      let i = 0;
      const lim = Math.min(prefixLen, s.length);
      while (i < lim && text[i] === s[i]) i++;
      prefixLen = i;
    }
    if (prefixLen >= 10) {
      const isDelim = ch => ch === '_' || ch === '-' || ch === ' ' || ch === '/' || ch === '\\';
      const allAtBoundary = (prefixLen > 0 && isDelim(text[prefixLen - 1]))
        || ((prefixLen >= text.length || isDelim(text[prefixLen]))
          && peers.every(s => prefixLen >= s.length || isDelim(s[prefixLen])));
      let cut = prefixLen;
      if (!allAtBoundary) {
        let lastDelim = -1;
        for (let i = prefixLen - 1; i >= 0; i--) {
          if (isDelim(text[i])) { lastDelim = i + 1; break; }
        }
        cut = lastDelim >= 10 ? lastDelim : 0;
      }
      if (cut >= 10 && cut < text.length - 3) {
        const tail = text.slice(cut).replace(/^[_\-\s/\\]+/, '');
        if (tail.length >= 4) {
          if (tail.length + 1 > maxLen) {
            const extMatch = /\.([A-Za-z0-9]{2,5})$/.exec(tail);
            const ext = extMatch ? extMatch[0] : '';
            if (ext && maxLen >= ext.length + 7) {
              const keep = maxLen - 2 - ext.length;
              return `…${tail.slice(0, keep)}…${ext}`;
            }
            return `…${tail.slice(0, maxLen - 1)}`;
          }
          return `…${tail}`;
        }
      }
    }
  }
  if (text.length > maxLen) {
    const head = Math.max(6, Math.floor((maxLen - 1) * 0.35));
    const tail = Math.max(10, maxLen - 1 - head);
    return `${text.slice(0, head)}…${text.slice(-tail)}`;
  }
  return text;
}

module.exports = {
  MAX_PROJECT_AUDIO_BUSES,
  PROJECT_BUS_COUNT_PRESETS,
  INV_SQRT2,
  SUBTITLE_LANGUAGES,
  AUDIO_LANGUAGES,
  AUDIO_GROUP_ROLES,
  AUDIO_STREAM_LAYOUTS,
  SOURCE_GROUP_PRESETS,
  getStreamLayoutSpec,
  getGroupRoleSpec,
  layoutInputWidth,
  layoutOutputWidth,
  isDownmixLayout,
  channelOrderForLayout,
  ffmpegInputChannelNames,
  uiChannelLabels,
  normalizeAudioLanguage,
  audioLanguageInfo,
  audioLanguageLabel,
  subtitleLanguageLabel,
  audioLanguageContainerCode,
  detectLanguageFromText,
  normalizeGroupRole,
  defaultLayoutForRole,
  audioGroupDisposition,
  defaultAudioGroupName,
  formatAudioGroupName,
  inferGroupFromStream,
  monitorPositionGains,
  hasStructuredAudioGroups,
  normalizeMonitorState,
  computeProjectMonitorMap,
  normalizeSourceGroups,
  parseSourceGroupsFromFilename,
  inferSourceGroupsFromMap,
  buildSourceGroupsFromPreset,
  sourceChannelGroupLabel,
  isContiguousChannelIndices,
  formatSourceChannelRangeLabel,
  parseChannelSequenceInput,
  channelOrderPresetsForLayout,
  audioLanguageGroupMeta,
  groupAudioItemsByLanguage,
  shouldGroupAudioByLanguage,
  isMeAudioGroup,
  defaultDeliveryAudioStreams,
  formatDistinctiveSourceName,
};
