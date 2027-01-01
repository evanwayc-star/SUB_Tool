/* ==============================================================================
   SUB Tool — 專案與交付輸出音軌語言分組、排序狀態與遙測列視圖 (src/audio-output-language-view.js)
   ==============================================================================
   純計算與 HTML 視圖組裝子模組（零全域 State 依賴、零反向匯入）：
   - 輸出音軌群組依發音語言分桶、計算聲道數與 A 軌跨度標籤
   - 交付音軌語言卡片勾選／部分選取／拖曳重排狀態推導（buildDeliveryLanguageState）
   - 降混公式說明、封裝選項列、即時聲道流向遙測列與 FLIP 位移動畫輔助
============================================================================== */

import { escapeHTML } from './util.js';
import { LAYOUTS, layoutWidth } from './audio-routing-engine.js';
import audioGroups from '../shared/audio-groups.cjs';

const {
  layoutOutputWidth,
  normalizeGroupRole,
  audioLanguageGroupMeta,
} = audioGroups;

const SVG_LANG_GRIP = '<svg viewBox="0 0 10 14" width="10" height="14" fill="currentColor" aria-hidden="true"><circle cx="3" cy="3" r="1.15"/><circle cx="7" cy="3" r="1.15"/><circle cx="3" cy="7" r="1.15"/><circle cx="7" cy="7" r="1.15"/><circle cx="3" cy="11" r="1.15"/><circle cx="7" cy="11" r="1.15"/></svg>';
const SVG_SUBPILL_CHECK = '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="2.2 6.2 4.8 8.8 9.8 3.4"/></svg>';
const SVG_SUBPILL_PLUS = '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 2.5v7M2.5 6h7"/></svg>';
const SVG_FLOW_ARROW = '<svg class="audio-live-flow-arrow" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6h7.5M6.5 3l3 3-3 3"/></svg>';

export function buildDownmixNotesHtml(streams) {
  const notes = [];
  if (streams.some(s => s?.layout === 'stereoFrom51')) {
    notes.push(`<div><b>5.1 → 2.0 降混聲道分配</b>（LFE 平均分配至左右聲道）：</div>
      <div><b>輸出左 (L)</b> ← L (0 dB) + C (−3 dB) + LFE (−6 dB) + Ls (−3 dB)</div>
      <div><b>輸出右 (R)</b> ← R (0 dB) + C (−3 dB) + LFE (−6 dB) + Rs (−3 dB)</div>`);
  }
  if (streams.some(s => s?.layout === 'stereoFrom71')) {
    notes.push(`<div><b>7.1 → 2.0 降混聲道分配</b>（LFE −6 dB 均分，側／後環繞各 −6 dB 合計 −3 dB）：</div>
      <div><b>輸出左 (L)</b> ← L (0 dB) + C (−3 dB) + LFE (−6 dB) + Ls (−6 dB) + Lb (−6 dB)</div>
      <div><b>輸出右 (R)</b> ← R (0 dB) + C (−3 dB) + LFE (−6 dB) + Rs (−6 dB) + Rb (−6 dB)</div>`);
  }
  if (streams.some(s => s?.layout === 'surround51From71')) {
    notes.push(`<div><b>7.1 → 5.1 降混聲道分配</b>：L/R/C/LFE 直通 0 dB；Ls ← Lb (−3 dB) + Ls (−3 dB)；Rs ← Rb (−3 dB) + Rs (−3 dB)</div>`);
  }
  if (streams.some(s => s?.layout === 'stereoFrom21')) {
    notes.push(`<div><b>2.1 → 2.0 降混聲道分配</b>：L ← L (0 dB) + LFE (−6 dB)；R ← R (0 dB) + LFE (−6 dB)</div>`);
  }
  if (!notes.length) return '';
  return `<details class="audio-downmix-note">
    <summary>降混聲道分配與 −1.0 dBTP 真峰值保護</summary>
    <div class="audio-downmix-note-body">
      ${notes.join('')}
      <div><b>防爆音保護</b>：32-bit 浮點混音 ＋ 4× 超取樣 −1.0 dBTP 真峰值限制器（全聲道連動，正常音量不壓縮）</div>
    </div>
  </details>`;
}

export function streamLanguageBucketMeta(stream) {
  const role = normalizeGroupRole(stream?.role, stream?.layout, stream?.name, stream?.disposition);
  return audioLanguageGroupMeta(stream?.language, role);
}

export function outputStreamChannelCount(stream, delivery = false) {
  if (!stream) return 0;
  if (delivery) {
    return Number(layoutOutputWidth(stream.layout || 'mono')) || 1;
  }
  return Array.isArray(stream.busIds) && stream.busIds.length
    ? stream.busIds.length
    : (Number(layoutWidth(stream.layout || 'mono')) || 1);
}

export function groupStreamsByLanguageAppearance(streams, { delivery = false } = {}) {
  const buckets = new Map();
  for (const stream of Array.isArray(streams) ? streams : []) {
    if (!stream) continue;
    const meta = streamLanguageBucketMeta(stream);
    let bucket = buckets.get(meta.key);
    if (!bucket) {
      bucket = { ...meta, items: [], channelCount: 0 };
      buckets.set(meta.key, bucket);
    }
    bucket.items.push(stream);
    bucket.channelCount += outputStreamChannelCount(stream, delivery);
  }
  return [...buckets.values()];
}

export function formatStreamBusSpan(stream, buses) {
  const list = Array.isArray(buses) ? buses : [];
  const ids = Array.isArray(stream?.busIds) ? stream.busIds : [];
  if (!ids.length || !list.length) return '';
  const idxs = ids.map(id => list.findIndex(b => String(b.id) === String(id))).filter(i => i >= 0);
  if (!idxs.length) return '';
  if (idxs.length === 1) return `A${idxs[0] + 1}`;
  const contiguous = idxs.every((v, k) => k === 0 || v === idxs[k - 1] + 1);
  return contiguous ? `A${idxs[0] + 1}–A${idxs[idxs.length - 1] + 1}` : `A${idxs[0] + 1}+${idxs.length - 1}`;
}

export function formatCompactSubgroupLabel(stream, langLabel = '') {
  const layout = String(stream?.layout || 'mono');
  const downmixMap = {
    stereoFrom51: '5.1→2.0',
    stereoFrom71: '7.1→2.0',
    surround51From71: '7.1→5.1',
    stereoFrom21: '2.1→2.0',
  };
  const rawName = String(stream?.name || '').trim();
  const role = normalizeGroupRole(stream?.role, layout, rawName, stream?.disposition);
  let label = rawName || role || LAYOUTS[layout]?.shortLabel || layout;
  if (langLabel && label.endsWith(`-${langLabel}`) && label.length > langLabel.length + 1) {
    label = label.slice(0, -(langLabel.length + 1));
  }
  if (downmixMap[layout] && !label.includes('→') && !label.includes('降混')) {
    label = `${label} (${downmixMap[layout]})`;
  }
  return label;
}

export function resolveLanguageChipMove(order, fromKey, targetKey, preferAfter) {
  const list = Array.isArray(order) ? [...order] : [];
  const fromIdx = list.indexOf(fromKey);
  const targetIdx = list.indexOf(targetKey);
  if (fromIdx < 0 || targetIdx < 0 || fromIdx === targetIdx) return null;
  const without = list.filter(k => k !== fromKey);
  const targetSlot = without.indexOf(targetKey);
  let insertIdx = preferAfter ? targetSlot + 1 : targetSlot;
  if (insertIdx === fromIdx) {
    insertIdx = preferAfter ? targetSlot : targetSlot + 1;
  }
  const insertAfter = insertIdx > targetSlot;
  without.splice(insertIdx, 0, fromKey);
  return { nextOrder: without, insertAfter };
}

export function buildDeliveryLanguageState({
  streams,
  projectDefaultStreams,
  sessionCatalog,
  baselineStreamIds,
  seedOrder = null,
  removedStreamId = null,
}) {
  const liveList = Array.isArray(streams) ? streams : [];
  const defaultList = Array.isArray(projectDefaultStreams) ? projectDefaultStreams : [];
  for (const s of defaultList) {
    if (!s || s.id == null) continue;
    baselineStreamIds.add(String(s.id));
    const meta = streamLanguageBucketMeta(s);
    if (!sessionCatalog.has(meta.key)) sessionCatalog.set(meta.key, new Map());
    const bucketMap = sessionCatalog.get(meta.key);
    if (!bucketMap.has(String(s.id))) bucketMap.set(String(s.id), structuredClone(s));
  }
  if (removedStreamId != null && !baselineStreamIds.has(String(removedStreamId))) {
    for (const [k, bucketMap] of sessionCatalog.entries()) {
      bucketMap.delete(String(removedStreamId));
      if (!bucketMap.size) sessionCatalog.delete(k);
    }
  }
  for (const s of liveList) {
    if (!s || s.id == null) continue;
    const sid = String(s.id);
    const meta = streamLanguageBucketMeta(s);
    for (const [k, bucketMap] of sessionCatalog.entries()) {
      if (k !== meta.key && bucketMap.has(sid)) {
        bucketMap.delete(sid);
        if (!bucketMap.size) sessionCatalog.delete(k);
      }
    }
    if (!sessionCatalog.has(meta.key)) sessionCatalog.set(meta.key, new Map());
    sessionCatalog.get(meta.key).set(sid, structuredClone(s));
  }

  const currentBuckets = groupStreamsByLanguageAppearance(liveList, { delivery: true });
  const currentByKey = new Map(currentBuckets.map(b => [b.key, b]));
  const defaultBuckets = groupStreamsByLanguageAppearance(defaultList, { delivery: true });
  const defaultByKey = new Map(defaultBuckets.map(b => [b.key, b]));

  const allKeys = [];
  for (const k of currentByKey.keys()) if (!allKeys.includes(k)) allKeys.push(k);
  for (const k of defaultByKey.keys()) if (!allKeys.includes(k)) allKeys.push(k);
  for (const [k, bucketMap] of sessionCatalog.entries()) {
    if (bucketMap.size && !allKeys.includes(k)) allKeys.push(k);
  }

  const rawSeed = Array.isArray(seedOrder) && seedOrder.length ? seedOrder : allKeys;
  const baseOrder = [
    ...rawSeed.filter(k => allKeys.includes(k)),
    ...allKeys.filter(k => !rawSeed.includes(k)),
  ];
  const currentCheckedKeys = [...currentByKey.keys()];
  let checkedCursor = 0;
  const effectiveOrder = baseOrder.map(k => (currentByKey.has(k) ? currentCheckedKeys[checkedCursor++] : k));

  const liveById = new Map(liveList.map(s => [String(s.id), s]));
  let rankCounter = 0;
  const entries = effectiveOrder.map(key => {
    const live = currentByKey.get(key);
    const fallbackMeta = defaultByKey.get(key) || (() => {
      const first = [...(sessionCatalog.get(key)?.values() || [])][0];
      return first ? streamLanguageBucketMeta(first) : { key, label: key, color: '#38bdf8' };
    })();
    const catalogMap = sessionCatalog.get(key) || new Map();
    const rawCatalog = [...catalogMap.values()];
    const activeIdsInLive = (live?.items || []).map(s => String(s.id));
    let activeSlot = 0;
    const orderedCatalog = rawCatalog.map(item => {
      const sid = String(item.id);
      if (liveById.has(sid) && activeSlot < activeIdsInLive.length) {
        const nextLiveId = activeIdsInLive[activeSlot++];
        return liveById.get(nextLiveId) || item;
      }
      return item;
    });
    const catalogChannelCount = orderedCatalog.reduce((sum, s) => sum + outputStreamChannelCount(s, true), 0);
    const activeItems = live?.items || [];
    const activeChannelCount = live?.channelCount || 0;
    const checked = activeItems.length > 0;
    const partial = checked && activeItems.length < orderedCatalog.length;
    const activeRank = checked ? (++rankCounter) : 0;
    return {
      key,
      label: live?.label || fallbackMeta.label || key,
      color: live?.color || fallbackMeta.color || '#38bdf8',
      items: activeItems,
      channelCount: activeChannelCount,
      catalogItems: orderedCatalog,
      catalogChannelCount,
      checked,
      partial,
      activeRank,
    };
  });

  const totalOutputGroups = liveList.length;
  const totalOutputChannels = liveList.reduce((sum, s) => sum + outputStreamChannelCount(s, true), 0);
  const allCatalogItems = entries.flatMap(e => e.catalogItems);
  const totalCatalogGroups = allCatalogItems.length;
  const totalCatalogChannels = allCatalogItems.reduce((sum, s) => sum + outputStreamChannelCount(s, true), 0);
  const hasStereoCandidates = allCatalogItems.some(s => outputStreamChannelCount(s, true) <= 2);
  const hasSurroundCandidates = allCatalogItems.some(s => outputStreamChannelCount(s, true) >= 6);

  return {
    entries,
    effectiveOrder,
    liveById,
    totalOutputGroups,
    totalOutputChannels,
    totalCatalogGroups,
    totalCatalogChannels,
    hasUnselectedCatalogItems: totalOutputGroups < totalCatalogGroups || entries.some(e => !e.checked || e.partial),
    hasMixedWidths: hasStereoCandidates && hasSurroundCandidates,
  };
}

export function deliveryLiveTelemetryBarHtml(p, streams, model, { wavDelivery = false, mp3Delivery = false, hasProjectDefaults = false } = {}) {
  const totalGroups = streams.length;
  const totalChannels = streams.reduce((sum, s) => sum + outputStreamChannelCount(s, true), 0);
  const perGroupWav = wavDelivery && p.wavPackagingMode === 'perGroup';
  const activeBuckets = groupStreamsByLanguageAppearance(streams, { delivery: true });
  let chCursor = 1;
  const flowHtml = activeBuckets.length
    ? activeBuckets.map((b, idx) => {
        const start = chCursor;
        const end = chCursor + b.channelCount - 1;
        chCursor = end + 1;
        const spanText = perGroupWav
          ? `${b.items.length}檔 · ${b.channelCount}軌`
          : (b.channelCount === 1 ? `Ch ${start}` : `Ch ${start}–${end}`);
        return `${idx > 0 ? SVG_FLOW_ARROW : ''}<span class="audio-live-flow-step" style="--lang-color:${b.color}"><span class="audio-live-flow-num">${idx + 1}</span><span class="audio-live-flow-name">${escapeHTML(b.label)}</span><span class="audio-live-flow-ch">${escapeHTML(spanText)}</span></span>`;
      }).join('')
    : '';
  const showQuickWidth = !mp3Delivery && model && model.entries.length >= 1 && model.hasMixedWidths;
  const showSelectAll = !mp3Delivery && model && model.entries.length >= 2 && model.hasUnselectedCatalogItems;
  const allStereoNow = showQuickWidth && streams.length > 0 && streams.every(s => outputStreamChannelCount(s, true) <= 2);
  const allSurroundNow = showQuickWidth && streams.length > 0 && streams.every(s => outputStreamChannelCount(s, true) >= 6);
  return `<div class="audio-live-telemetry-bar" id="audioOutputLiveBar">
    <div class="audio-live-main">
      <span class="audio-live-pill" id="audioOutputLiveSummary">
        <span class="audio-live-pulse" aria-hidden="true"></span>
        <span class="audio-live-label">${perGroupWav ? '本次拆檔輸出' : '本次輸出'}</span>
        <strong id="audioLiveTotalReadout">${totalGroups} 組 · ${totalChannels} 軌</strong>
      </span>
      ${flowHtml ? `<div class="audio-live-flow" id="audioLiveFlowChain" aria-label="輸出聲道順序預覽">${flowHtml}</div>` : ''}
    </div>
    <div class="audio-live-tools">
      <span class="audio-live-master-ref" title="主專案母帶總可用音軌數">母帶 ${p.buses.length} 軌</span>
      ${showQuickWidth ? `<button type="button" id="audioLangOnlyStereo" class="mini audio-quick-filter-btn${allStereoNow ? ' is-active' : ''}" aria-pressed="${allStereoNow}" title="僅保留目前已選語言中的 2.0 / Mono 編組（隱藏 5.1 / 7.1，可隨時點回）">僅選 2.0</button><button type="button" id="audioLangOnlySurround" class="mini audio-quick-filter-btn${allSurroundNow ? ' is-active' : ''}" aria-pressed="${allSurroundNow}" title="僅保留 5.1 / 7.1 環繞編組（可隨時點回）">僅選 5.1</button>` : ''}
      ${showSelectAll ? `<button type="button" id="audioLangSelectAll" class="mini" title="依目前語言排序恢復勾選所有語言與編組">全選音軌 (${model.totalCatalogChannels}軌)</button>` : ''}
      ${!mp3Delivery && hasProjectDefaults ? '<button id="audioDeliveryResetToProject" type="button" class="mini" title="還原為主專案預設的群組與語言順序">重設為專案群組</button>' : ''}
    </div>
  </div>`;
}

export function deliveryLanguageOrderBarHtml(entries, buses = [], liveById = new Map(), projectState = null, { describeStreamSources = null } = {}) {
  if (!Array.isArray(entries) || entries.length < 2) return '';
  const checkedCount = entries.filter(e => e.checked).length;
  const totalActiveStreams = entries.reduce((sum, e) => sum + e.items.length, 0);
  const showSubgroups = entries.some(e => e.catalogItems.length > 1) || entries.length >= 2;
  const chipsHtml = entries.map(entry => {
    const stateCls = entry.checked ? (entry.partial ? 'is-checked is-partial' : 'is-checked') : 'is-unchecked';
    const rankText = entry.checked ? String(entry.activeRank) : '—';
    const lastGuardTitle = entry.checked && checkedCount <= 1 ? ' title="至少須保留一個輸出語言"' : '';
    const orderDesc = entry.checked ? `目前第 ${entry.activeRank} 順位` : '目前未輸出';
    const displayGroupCount = entry.checked ? entry.items.length : entry.catalogItems.length;
    const displayChannelCount = entry.checked ? entry.channelCount : entry.catalogChannelCount;
    const metaText = `${displayGroupCount}組 · ${displayChannelCount}軌`;
    const partialHint = entry.partial ? `<span class="audio-lang-partial-tag" title="此語言共有 ${entry.catalogItems.length} 組母帶音軌，目前已選取 ${entry.items.length} 組">${entry.items.length}/${entry.catalogItems.length}</span>` : (!entry.checked ? '<span class="audio-lang-off-tag">未輸出</span>' : '');
    const subgroupsHtml = showSubgroups && entry.catalogItems.length
      ? `<div class="audio-lang-subgroups" role="group" aria-label="${escapeHTML(entry.label)} 可選音軌編組">${entry.catalogItems.map(item => {
          const sid = String(item.id);
          const liveItem = liveById.get(sid) || item;
          const isOn = liveById.has(sid);
          const soleActive = isOn && totalActiveStreams <= 1;
          const shortLabel = formatCompactSubgroupLabel(liveItem, entry.label);
          const busSpan = formatStreamBusSpan(liveItem, buses);
          const chCount = outputStreamChannelCount(liveItem, true);
          const badgeText = busSpan ? `${busSpan} · ${chCount}軌` : `${chCount}軌`;
          const srcInfo = typeof describeStreamSources === 'function'
            ? describeStreamSources(liveItem, projectState, { maxLen: 18 })
            : { count: 0, shortText: '', fullText: '' };
          const srcSpan = srcInfo.count ? `<span class="audio-subpill-src">${escapeHTML(srcInfo.shortText)}</span>` : '';
          const titleBase = soleActive ? '至少須保留一組輸出音軌' : `${isOn ? '點擊取消輸出' : '點擊加入輸出'}：${liveItem.name || shortLabel}（${badgeText}）`;
          const fullTitle = srcInfo.count ? `${titleBase}\n來源：${srcInfo.fullText}` : titleBase;
          return `<button type="button" class="audio-lang-subpill ${isOn ? 'is-on' : 'is-off'}" data-stream-toggle-id="${escapeHTML(sid)}" data-lang-key="${escapeHTML(entry.key)}" aria-pressed="${isOn}" title="${escapeHTML(fullTitle)}"><span class="audio-subpill-ico" aria-hidden="true">${isOn ? SVG_SUBPILL_CHECK : SVG_SUBPILL_PLUS}</span><span class="audio-subpill-name">${escapeHTML(shortLabel)}</span><span class="audio-subpill-bus">${escapeHTML(busSpan || `${chCount}軌`)}</span>${srcSpan}</button>`;
        }).join('')}</div>`
      : '';
    return `<div class="audio-lang-order-chip ${stateCls}" draggable="true" data-lang-key="${escapeHTML(entry.key)}" style="--lang-color:${entry.color}">
      <div class="audio-lang-card-top">
        <span class="audio-lang-drag-handle" tabindex="0" role="button" aria-label="拖曳或按左右方向鍵調整 ${escapeHTML(entry.label)} 輸出順序（${orderDesc}）" title="按住拖曳調整語言輸出順序（或點此後按 ← / → 方向鍵移動）">${SVG_LANG_GRIP}</span>
        <label class="audio-lang-order-toggle"${lastGuardTitle}>
          <input type="checkbox" class="audio-lang-order-chk" data-lang-key="${escapeHTML(entry.key)}"${entry.checked ? ' checked' : ''}${entry.partial ? ' data-indeterminate="1"' : ''} aria-label="輸出 ${escapeHTML(entry.label)}（${metaText}）">
          <span class="audio-lang-order-num" aria-hidden="true">${rankText}</span>
          <span class="audio-lang-dot" style="background:${entry.color}" aria-hidden="true"></span>
          <span class="audio-lang-order-name">${escapeHTML(entry.label)}</span>
          ${partialHint}
          <b class="audio-lang-order-meta">${metaText}</b>
        </label>
      </div>
      ${subgroupsHtml}
    </div>`;
  }).join('');
  return `<div class="audio-project-lang-bar audio-lang-order-bar is-delivery">
    <div class="audio-lang-order-head">
      <span class="audio-lang-filter-label">輸出語言選擇與排序</span>
    </div>
    <div class="audio-lang-order-list" role="group" aria-label="輸出語言選擇與排序">${chipsHtml}</div>
    <span class="audio-lang-sr-status" id="audioLangOrderStatus" role="status"></span>
  </div>`;
}

export function projectLanguageSummaryBarHtml(langBuckets, { showLangSections = false, canDragProjectLangs = false, hasMultiSourceLangCandidates = false, emptyStreamCount = 0, canPruneEmpty = false } = {}) {
  if (!(showLangSections || hasMultiSourceLangCandidates || canPruneEmpty)) return '';
  return `<div class="audio-project-lang-bar${canDragProjectLangs ? ' is-draggable' : ''}">
    <span class="audio-lang-filter-label">發音語言分組${canDragProjectLangs ? '（可拖曳排序）' : ''}：</span>
    <div class="audio-project-lang-pills" role="group" aria-label="發音語言分組">${showLangSections
      ? langBuckets.map((b, idx) => (canDragProjectLangs
          ? `<div class="audio-lang-order-chip is-checked is-project-chip" draggable="true" data-lang-key="${escapeHTML(b.key)}" style="--lang-color:${b.color}"><div class="audio-lang-card-top"><span class="audio-lang-drag-handle" tabindex="0" role="button" aria-label="拖曳或按左右方向鍵調整 ${escapeHTML(b.label)} 順序（目前第 ${idx + 1} 順位）" title="按住拖曳調整語言順序（或按 ← / → 方向鍵移動）">${SVG_LANG_GRIP}</span><span class="audio-lang-order-toggle is-static"><span class="audio-lang-order-num" aria-hidden="true">${idx + 1}</span><span class="audio-lang-dot" style="background:${b.color}" aria-hidden="true"></span><span class="audio-lang-order-name">${escapeHTML(b.label)}</span><b class="audio-lang-order-meta">${b.items.length}組 · ${b.channelCount}軌</b></span></div></div>`
          : `<span class="audio-project-lang-pill" style="--lang-color:${b.color}"><span class="audio-lang-dot" style="background:${b.color}" aria-hidden="true"></span>${escapeHTML(b.label)} <b>${b.items.length}組 · ${b.channelCount}軌</b></span>`)).join('')
      : (hasMultiSourceLangCandidates
        ? '<span class="audio-project-lang-pill">偵測到多語素材，可一鍵依發音語言分類建立與排列專案音軌</span>'
        : `<span class="audio-project-lang-pill">目前有 ${emptyStreamCount} 組尚未接入素材的空專案軌</span>`)
    }</div>
    ${canPruneEmpty ? `<button type="button" id="audioOutputPruneEmpty" class="mini" title="移除沒有任何素材接入的空專案群組並回收對應空軌">清除空軌 (${emptyStreamCount})</button>` : ''}
    ${(showLangSections || hasMultiSourceLangCandidates) ? `<button type="button" id="audioOutputGroupByLang" class="mini" title="依發音語言拆分共用音軌、補齊語言標記並集中排列">${showLangSections ? '依發音語言分類排列' : '依發音語言分類配置'}</button>` : ''}
    <span class="audio-lang-sr-status" id="audioLangOrderStatus" role="status"></span>
  </div>`;
}

export function buildOutputLangDividerRowHtml(meta, runCount, runCh, colSpan, { delivery = false, perGroupWav = false, startChannel = 1 } = {}) {
  const endChannel = startChannel + runCh - 1;
  const chRangeHtml = delivery
    ? (perGroupWav
        ? `<span class="audio-lang-div-ch">獨立拆檔 ${runCount} 檔</span>`
        : `<span class="audio-lang-div-ch">輸出 ${runCh === 1 ? `Ch ${startChannel}` : `Ch ${startChannel}–${endChannel}`}</span>`)
    : '';
  return `<tr class="audio-output-lang-divider" data-lang-divider="${escapeHTML(meta.key)}" style="--lang-color:${meta.color}"><td colspan="${colSpan}"><span class="audio-lang-dot" style="background:${meta.color}" aria-hidden="true"></span><b>${escapeHTML(meta.label)}</b><span class="audio-lang-div-meta">${runCount} 組 · ${runCh} 軌</span>${chRangeHtml}</td></tr>`;
}

export function deliveryPackagingHtml(p, deliveryFormat, delivery) {
  if (!delivery) return '';
  if (deliveryFormat === 'prores') {
    const mode = p.proresAudioMode === 'discrete' ? 'discrete' : 'packed';
    return `<div class="audio-packaging-row">
      <label for="audioProresMode">ProRes MOV 音訊封裝方式</label>
      <select id="audioProresMode">
        <option value="packed"${mode === 'packed' ? ' selected' : ''}>打包多聲道（Packed — 5.1/7.1 單一多聲道串流，自動寫入語言／HI／VI-N 標記）</option>
        <option value="discrete"${mode === 'discrete' ? ' selected' : ''}>離散單聲道（Discrete Mono — 依群組順序拆成獨立 1ch PCM 串流，電視台審片／ProRes 母帶常用）</option>
      </select>
    </div>`;
  }
  if (deliveryFormat === 'wav') {
    const mode = p.wavPackagingMode === 'perGroup' ? 'perGroup' : 'single';
    return `<div class="audio-packaging-row">
      <label for="audioWavPackagingMode">WAV 封裝方式</label>
      <select id="audioWavPackagingMode">
        <option value="single"${mode === 'single' ? ' selected' : ''}>單檔多軌 WAV（自動 RF64，最高支援 64 聲道）</option>
        <option value="perGroup"${mode === 'perGroup' ? ' selected' : ''}>依群組拆檔（各群組分別輸出獨立 WAV 檔，例：51FM-國語.wav、20ME.wav）</option>
      </select>
    </div>`;
  }
  if (deliveryFormat === 'xdcam-hd50') {
    return `<div class="audio-packaging-row">
      <label>XDCAM HD 50 NTSC (MXF OP1a) 音訊封裝</label>
      <div class="audio-packaging-static">固定輸出 48 kHz 24-bit PCM 離散單聲道（Discrete Mono，最多 16 聲道）；下方群組會依序自動展開為獨立 1ch 音軌（例：5.1FM + 2.0FM → 8 軌 1ch PCM）。</div>
    </div>`;
  }
  return '';
}

function prefersReducedMotion() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

export function captureFlipRects(selector, keyAttr) {
  const rects = new Map();
  if (typeof document === 'undefined') return rects;
  for (const el of document.querySelectorAll(selector)) {
    const key = el.dataset?.[keyAttr];
    if (!key || typeof el.getBoundingClientRect !== 'function') continue;
    const r = el.getBoundingClientRect();
    if (r && (r.width > 0 || r.height > 0)) rects.set(String(key), { left: r.left, top: r.top, width: r.width, height: r.height });
  }
  return rects;
}

export function playFlipReorder(snapshot) {
  if (!snapshot || typeof document === 'undefined') return;
  const { selector, keyAttr, rects, movedKey } = snapshot;
  const reduced = prefersReducedMotion();
  for (const el of document.querySelectorAll(selector)) {
    const key = String(el.dataset?.[keyAttr] || '');
    if (!key) continue;
    if (movedKey && key === String(movedKey)) {
      el.classList.add('is-just-moved');
      setTimeout(() => el.classList.remove('is-just-moved'), 360);
    }
    if (reduced || !(rects instanceof Map) || typeof el.animate !== 'function') continue;
    const prev = rects.get(key);
    if (!prev) continue;
    const next = el.getBoundingClientRect();
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    el.animate(
      [
        { transform: `translate3d(${dx.toFixed(1)}px,${dy.toFixed(1)}px,0)` },
        { transform: 'translate3d(0,0,0)' },
      ],
      { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }
}
