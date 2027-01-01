/* 常用樣式管理與草稿編輯：此 module 擁有完整 modal / 非同步匯入生命週期。 */
import { $ } from './dom.js';
import { State, DESK, IS_DESKTOP, cuesHistorySuffix } from './state.js';
import { StylePanelController } from './style-panel-controller.js';
import { openModal, closeModal, showToast } from './ui.js';
import { requestConfirmation } from './confirmation-dialog.js';
import { STYLE_DEFAULTS, BUILTIN_PRESETS, effStyle, getPresets, getAllPresets, isBuiltinPresetName, savePresets, styleMatchesPreset, validPresetList, presetIdentity, capturePresetUpdate, screenYToSafeFrameY, styleSnapshot } from './substyle.js';
import { refreshStyleSummaries, applyCueStylePatch } from './subtitles.js';
import { recordHistory } from './history.js';
import { renderVideoSub, refreshMpvSubs } from './video-renderer.js';
import { escapeHTML, downloadBytes, bytesToB64, b64ToBytes, encodeUTF16LE, decodeText, readFile } from './util.js';
import { presetExportRelativePath, allocateExportFileNames } from './export-job-engine.js';
import { on } from './events.js';

export function initPresetLibrary({ styleChanged }){
  let managerSession = null;
  let managerPresets = null;
  let importRevision = 0;
  let managerSaving = null;
  const acceptSave = result => {
    if (result.ok && result.presets === getPresets()) return true;
    showToast(result.reason === 'save-failed' ? '常用樣式儲存失敗，請重試' : '樣式庫已變更，請重新確認');
    return false;
  };
  const ownsDraft = draft => draft.ownerTracks === State.tracks && draft.ownerCues === State.cues
    && getPresets()[draft.ui] === draft.preset
    && draft.targets.tracks.every(i => State.tracks[i] === draft.trackOwners[i])
    && draft.targets.cues.every(c => State.cues.includes(c));
  const revokeDraft = () => { State.presetEdit = null; if ($('tsEditBar')) $('tsEditBar').hidden = true; };
  const syncDraft = () => {
    if (State.presetEdit && !ownsDraft(State.presetEdit)) { revokeDraft(); styleChanged(); }
    if (!State.presetEdit && $('tsEditBar')) $('tsEditBar').hidden = true;
  };
  /* 常用樣式管理：每列＝小色票預覽＋名稱＋套用/改名/刪除。事件用委派（一次綁在 modalBody），
     操作後就地重繪列表、不關視窗（可連續管理）。 */
  let managerSearchQuery = '';
  const _presetSwatch=st=>`<span class="preset-library-swatch" style="display:inline-flex;align-items:center;justify-content:center;min-width:32px;height:24px;padding:2px 7px;border-radius:5px;`+
    `font-family:'${escapeHTML(st.font||STYLE_DEFAULTS.font)}',sans-serif;font-size:13px;font-weight:${st.bold?700:400};font-style:${st.italic?'italic':'normal'};`+
    `background:${escapeHTML(st.bgBox?st.bgColor:'#1a1f2b')};color:${escapeHTML(st.color)};`+
    `border:1px solid rgba(255,255,255,.18);${st.outline>0?`text-shadow:0 0 2px ${escapeHTML(st.outlineColor)},0 0 2px ${escapeHTML(st.outlineColor)};`:''}">字</span>`;
  const _presetSpecMeta=st=>{
    const px = Number.isFinite(Number(st.posX)) ? Number(st.posX).toFixed(0) : '50';
    const py = Number.isFinite(Number(st.posY)) ? screenYToSafeFrameY(Number(st.posY)).toFixed(0) : '80';
    const chips = [
      `<span class="preset-spec-tag">${escapeHTML(st.font || STYLE_DEFAULTS.font)}</span>`,
      `<span class="preset-spec-tag">${Number(st.fontSize) || STYLE_DEFAULTS.fontSize}px</span>`,
      `<span class="preset-spec-tag">${px}%, ${py}%</span>`,
    ];
    if (st.vertical) chips.push('<span class="preset-spec-tag is-accent">直書</span>');
    return `<span class="preset-library-specs">${chips.join('')}</span>`;
  };
  function _renderPresetMgr(session = managerSession){
    if (!session?.isCurrent()) return;
    managerPresets = getPresets();
    const list=getAllPresets();
    const body=$('modalBody'); if(!body)return;
    const prevSearchFocused = document.activeElement?.id === 'preSearchInput';
    const prevSelStart = prevSearchFocused ? document.activeElement.selectionStart : null;
    const prevSelEnd = prevSearchFocused ? document.activeElement.selectionEnd : null;
    const q = managerSearchQuery.trim().toLowerCase();

    // 分組
    const groups = new Map();
    const orphans = [];
    list.forEach((p, i) => {
      const hay = `${p.name || ''} ${p.group || ''} ${p.style?.font || ''}`.toLowerCase();
      if (q && !hay.includes(q)) return;
      if (p.builtin) {
        orphans.push({ p, i, text: p.name });
        return;
      }
      if (p.group) {
        if (!groups.has(p.group)) groups.set(p.group, []);
        groups.get(p.group).push({ p, i, text: p.name });
      } else {
        orphans.push({ p, i, text: p.name });
      }
    });

    const renderItem = ({ p, i, text }) => {
      const st=Object.assign({},STYLE_DEFAULTS,p.style||{});
      const ui=i-BUILTIN_PRESETS.length;
      return `<div class="preset-library-row">
        ${_presetSwatch(st)}
        <div class="preset-library-main">
          <span class="preset-library-name">${escapeHTML(text)}${p.builtin?'<small>內建</small>':''}</span>
          ${_presetSpecMeta(st)}
        </div>
        <div class="preset-library-actions">
          <button type="button" data-pre-apply="${i}" title="套用到目前選取的字幕">套用</button>
          <button type="button" data-pre-dup="${i}" title="複製這組樣式以建立新變體">複製</button>
          ${p.builtin?'':`<button type="button" data-pre-edit="${ui}" title="在樣式面板編輯這組樣式">修改參數</button>
            <button type="button" data-pre-ren="${ui}">改名／移動</button>
            <button type="button" class="del-btn" data-pre-del="${ui}">刪除</button>`}
        </div>
      </div>`;
    };

    let itemsHtml = orphans.map(renderItem).join('');
    for (const [g, entries] of groups) {
      itemsHtml += `<details class="preset-library-group" open>
        <summary><span>${escapeHTML(g)}</span> <small>${entries.length} 組</small></summary>
        <div class="preset-library-actions preset-library-group-actions">
          <button type="button" data-pre-ren-grp="${escapeHTML(g)}">改名資料夾</button>
          <button type="button" class="del-btn" data-pre-del-grp="${escapeHTML(g)}">刪除資料夾</button>
        </div>
        ${entries.map(renderItem).join('')}
      </details>`;
    }

    body.innerHTML=`<div class="preset-library">
      <div class="preset-library-toolbar">
        <input type="search" id="preSearchInput" class="preset-library-search" placeholder="搜尋樣式或資料夾…" aria-label="搜尋常用樣式" value="${escapeHTML(managerSearchQuery)}" autocomplete="off">
        <span class="preset-library-count">${getPresets().length} 組自訂</span>
        <div class="preset-library-actions">
          <button type="button" id="preImportBtn">匯入 JSON</button>
          <button type="button" id="preExportBtn">匯出 JSON</button>
        </div>
      </div>
      ${itemsHtml || (q ? '<p class="preset-library-empty">無符合搜尋條件的樣式</p>' : '')}
      ${(!q && !getPresets().length)?'<p class="preset-library-empty">尚無自訂樣式</p>':''}
    </div>`;
    const searchEl = $('preSearchInput');
    if (searchEl) {
      searchEl.addEventListener('input', () => {
        managerSearchQuery = searchEl.value;
        _renderPresetMgr(session);
      });
      if (prevSearchFocused) {
        searchEl.focus({ preventScroll: true });
        if (prevSelStart != null && prevSelEnd != null) {
          try { searchEl.setSelectionRange(prevSelStart, prevSelEnd); } catch (_) {}
        }
      }
    }
  }
  // 保存/回滾屬於樣式庫；即使舊 dialog 已關閉，目前清單也不能保留失效索引。
  on('presets:changed', () => {
    if(managerPresets !== getPresets()) _renderPresetMgr();
    StylePanelController.renderTrackStyle(); refreshStyleSummaries();
  });
  const openPresetMgr = () => {
    managerSearchQuery = '';
    const session = openModal('常用樣式管理','',[{label:'關閉',primary:true,act:()=>session.close()}],{width:'700px'});
    managerSession = session;
    _renderPresetMgr();
  };
  $('tsPresetMgr')?.addEventListener('click', openPresetMgr);
  $('tsPresetMgrQuick')?.addEventListener('click', openPresetMgr);
  /* 判準只有 substyle.js 的 styleMatchesPreset 一份（v5.9.1 起）。
     以前這裡自己寫一份、subtitles.js 另有兩份，靠註解維持同步；
     而那些註解指名的函式早就改名了，註解沒跟上——這正是為什麼不能靠註解。 */
  function _presetEditBegin(ui){
    const p=getPresets()[ui]; if(!p)return;
    const trackIdx = State.tracks[State.listTrack] ? State.listTrack : 0;
    const old=Object.assign({},STYLE_DEFAULTS,p.style||{});
    // 先掃出「進入編輯前就符合舊樣式」的軌與句——套上草稿之後就分不出來了
    const targets={ tracks:[], cues:[] };
    State.tracks.forEach((tk,i)=>{ if(tk && styleMatchesPreset(effStyle(null,tk),old)) targets.tracks.push(i); });
    for(const c of State.cues) if(c.style && Object.keys(c.style).length &&
      styleMatchesPreset(effStyle(c,State.tracks[c.track||0]||null),old)) targets.cues.push(c);
    State.presetEdit={ name:p.name, ui, trackIdx, targets, old, draft: Object.assign({}, old),
      ownerTracks:State.tracks, ownerCues:State.cues, trackOwners:State.tracks.slice(), preset:p };
    closeModal();
    $('tsEditBar').hidden=false; $('tsEditName').textContent=p.name;
    styleChanged();
    $('tsEditBar').focus({preventScroll:true});
  }
  async function _presetEditEnd(save){
    const E=State.presetEdit; if(!E)return;
    if (!ownsDraft(E)) { revokeDraft(); styleChanged(); showToast('編輯對象已變更，已取消樣式草稿'); return; }
    if(!save || !E.draft){ revokeDraft(); styleChanged(); showToast('已取消編輯'); return; }
    if(E.saving) return;
    const draft = {...E.draft};
    const originalPreset = E.preset;
    E.saving = true;
    const pending = capturePresetUpdate(E.preset)({style:draft});
    E.preset = getPresets()[E.ui];
    const result = await pending;
    E.saving = false;
    if(State.presetEdit !== E) return;
    if(!result.ok && getPresets()[E.ui] === originalPreset) E.preset = originalPreset;
    if(!ownsDraft(E)){ revokeDraft(); styleChanged(); showToast('編輯對象已變更，已取消樣式草稿'); return; }
    if(!acceptSave(result)) return;
    // 保存期間仍可調整預覽；舊快照完成不能結束或套用較新的草稿。
    if(JSON.stringify(E.draft) !== JSON.stringify(draft)) return;
    revokeDraft(); // 回到一般樣式目標後，才同步原本符合樣式的字幕。
    // 只同步草稿改過、而目前仍保有原值的欄位；貼上樣式等較新提交保有權威。
    const changed = Object.keys(STYLE_DEFAULTS).filter(key => draft[key] !== E.old[key]);
    const ownedPatch = current => Object.fromEntries(changed
      .filter(key => current[key] === E.old[key]).map(key => [key, draft[key]]));
    let n=0;
    for(const i of E.targets.tracks){
      const track=State.tracks[i];
      if(track && !track.locked){
        const patch=ownedPatch(effStyle(null,track));
        if(Object.keys(patch).length){ Object.assign(track,patch); n++; }
      }
    }
    for(const c of E.targets.cues){
      const track=State.tracks[c.track||0];
      if(track?.locked) continue;
      const patch=ownedPatch(effStyle(c,track));
      if(Object.keys(patch).length && applyCueStylePatch(c,patch)) n++;
    }
    styleChanged(); recordHistory('編輯常用樣式：'+E.name);
    showToast(`已更新「${E.name}」` + (n?`，同步 ${n} 處`:'（目前沒有套用它的字幕）'));
  }
  /* 直接呼叫上面那兩個函式。原本寫的是 State.presetEditEnd(...)，但 State 上
     【從來沒有】這兩個成員（全 repo 只有讀、沒有任何一處賦值），於是「完成」
     「取消」「修改參數」三顆按鈕一按就丟 TypeError。State 是無型別的物件袋、
     no-undef 也不檢查成員存取，app.js 又沒有測試，三道防線同時看不到。 */
  $('tsEditDone')?.addEventListener('click',()=>_presetEditEnd(true));
  $('tsEditCancel')?.addEventListener('click',()=>_presetEditEnd(false));
  $('tsEditPreviewText')?.addEventListener('input', () => { if(State.presetEdit) { renderVideoSub(); refreshMpvSubs(false, true); } });
  $('tsEditPreviewText')?.addEventListener('keydown', e => { e.stopPropagation(); });
  $('modalBody').addEventListener('click',async e=>{
    const owner = managerSession;
    if (!owner?.isCurrent()) return;
    const applyB=e.target.closest('[data-pre-apply]');
    const dupB=e.target.closest('[data-pre-dup]');
    const editB=e.target.closest('[data-pre-edit]');
    const renB=e.target.closest('[data-pre-ren]');
    const renGrpB=e.target.closest('[data-pre-ren-grp]');
    const delB=e.target.closest('[data-pre-del]');
    const delGrpB=e.target.closest('[data-pre-del-grp]');
    const expB=e.target.closest('#preExportBtn');
    const impB=e.target.closest('#preImportBtn');

    if(renGrpB) {
      let oldG = renGrpB.dataset.preRenGrp;
      let saving = false;
      const finish = async save => {
        if (!session.isCurrent() || saving) return;
        const newG = ($('__presetFolderRen')?.value || '').trim();
        if (save && newG && newG !== oldG) {
          const current = getPresets();
          const destinationKeys = new Set(current.filter(p => (p.group || '') !== oldG).map(presetIdentity));
          if (current.some(p => (p.group || '') === oldG && destinationKeys.has(presetIdentity({ ...p, group:newG })))) {
            showToast('目標資料夾已有同名樣式，請換個名稱');
            return;
          }
          const list = current.map(p => (p.group || '') === oldG ? { ...p, group:newG } : p);
          saving = true;
          const result = await savePresets(list, {rollbackOnFailure:true});
          saving = false;
          if(!session.isCurrent() || !acceptSave(result)) return;
          oldG = newG;
          StylePanelController.renderTrackStyle(); refreshStyleSummaries();
          if(($('__presetFolderRen')?.value || '').trim() !== newG) return;
        }
        session.close({committed:true}); openPresetMgr();
      };
      const session = openModal('資料夾改名',
        `<div class="dlg-field"><label for="__presetFolderRen">資料夾名稱</label><input id="__presetFolderRen" value="${escapeHTML(oldG)}"></div>`,
        [{label:'確定',primary:true,enterDefault:true,act:()=>finish(true)},{label:'取消',act:()=>finish(false)}],
        {onDismiss:openPresetMgr});
      return;
    }

    if(delGrpB){
      if(managerSaving === owner) return;
      const grp = delGrpB.dataset.preDelGrp;
      const original = getPresets();
      if (await requestConfirmation('刪除樣式資料夾', `將刪除「${grp}」和裡面的所有樣式。刪除後無法復原。`, '刪除資料夾')) {
        if (!owner.isCurrent() || original !== getPresets()) return;
        const l = original.filter(p => p.group !== grp);
        managerSaving = owner;
        const result = await savePresets(l, {rollbackOnFailure:true});
        if(managerSaving === owner) managerSaving = null;
        if(!owner.isCurrent() || !acceptSave(result)) return;
        StylePanelController.renderTrackStyle(); _renderPresetMgr(owner); refreshStyleSummaries(); showToast('已刪除資料夾：' + grp);
      }
      return;
    }

    async function _importPresets(j, ownsImport){
      if (!ownsImport()) return;
      if(!Array.isArray(j)){ showToast('檔案格式不符：非樣式陣列'); return; }
      const list = [...getPresets()];
      let count = 0;
      validPresetList(j).forEach(p => {
        if(p.name && p.style && !isBuiltinPresetName(p.name)){
          const ex = list.findIndex(x=>presetIdentity(x)===presetIdentity(p));
          const imported = structuredClone(p);
          if(ex>=0) list[ex]=imported; else list.push(imported);
          count++;
        }
      });
      if(count>0){
        const result = await savePresets(list, {rollbackOnFailure:true});
        if(!ownsImport() || !acceptSave(result)) return;
        _renderPresetMgr(owner); StylePanelController.renderTrackStyle(); refreshStyleSummaries();
        showToast(`已匯入 ${count} 組樣式`);
      }else{
        showToast('找不到可匯入的樣式');
      }
    }

    if(expB){
      const presets = getPresets(); // 只匯出自訂樣式
      if(!presets.length){ showToast('沒有自訂樣式可匯出'); return; }
      if (IS_DESKTOP && DESK.exportDirectory) {
        const files = allocateExportFileNames(presets.map(p => {
          // 淨化規則在 export-job-engine.js 的 presetExportRelativePath()；主程序另由 file-authority.js 圍堵路徑。
          // group 是匯入資料的顯示名稱，形狀驗證不會移除 "../.."；若把它直接
          // 傳給主程序的 path.join，正規化後可能跳出使用者
          // 選定的資料夾，把檔案寫到磁碟上任意位置。
          const str = JSON.stringify([p], null, 2);
          const bytes = encodeUTF16LE(str);
          return { name: presetExportRelativePath(p), b64: bytesToB64(bytes) };
        }));
        DESK.exportDirectory(files).then(dir => {
          if (owner.isCurrent() && dir) showToast('已匯出至：' + dir.split(/[\\/]/).pop());
        }).catch(error => { if(owner.isCurrent()) showToast('匯出失敗：' + error.message); });
      } else {
        const str = JSON.stringify(presets, null, 2);
        const bytes = encodeUTF16LE(str);
        const name = `presets_${new Date().toISOString().replace(/\D/g,'').slice(0,14)}.json`;
        downloadBytes(bytes, name, 'application/json;charset=utf-16le'); showToast('已匯出樣式設定');
      }
      return;
    }
    if(impB){
      // 新的選檔意圖立即撤銷舊匯入；取消或失敗也不能讓舊讀取重新取得權威。
      const revision = ++importRevision;
      const ownsImport = () => owner.isCurrent() && revision === importRevision;
      if(IS_DESKTOP && DESK.importDirectory){
        DESK.importDirectory().then(files => {
          if (!ownsImport()) return;
          if(!files || !files.length) return;
          const all = [];
          for (const f of files) {
            try {
              const str = decodeText(b64ToBytes(f.b64));
              const j = JSON.parse(str);

              // Extract OS folder from path if it exists
              // f.name is a relative path like "My Folder/style.json"
              const parts = (f.name || '').replace(/\\/g, '/').split('/');
              const osFolder = parts.length > 1 ? parts[0] : null;

              const items = validPresetList(Array.isArray(j) ? j : [j]);
              items.forEach(p => {
                 // 匯出路徑可能經過淨化或去重；明示的群組才是原始 identity。
                 // 舊檔未保存 group 時，仍沿資料夾結構還原。
                 if (osFolder && !p.group) p.group = osFolder;
                 all.push(p);
              });
            } catch(e){}
          }
          if (all.length) return _importPresets(all, ownsImport);
        }).catch(error => { if(ownsImport()) showToast('匯入失敗：' + error.message); });
      }else{
        const fi=document.createElement('input'); fi.type='file'; fi.accept='.json'; fi.multiple=true;
        fi.onchange=async()=>{
          if (!ownsImport()) return;
          if(!fi.files.length)return;
          const all = [];
          for (const f of Array.from(fi.files)) {
            try { const j = JSON.parse(decodeText(await readFile(f))); if (Array.isArray(j)) all.push(...j); else all.push(j); } catch(e){}
            if (!ownsImport()) return;
          }
          if (all.length) await _importPresets(all, ownsImport);
        };
        fi.click();
      }
      return;
    }
    if(dupB){
      if(managerSaving === owner) return;
      const src = getAllPresets()[+dupB.dataset.preDup];
      if(!src) return;
      const curList = [...getPresets()];
      const grp = src.builtin ? '' : (src.group || '');
      const baseName = `${src.name} 副本`;
      let nextName = baseName;
      let seq = 2;
      while (isBuiltinPresetName(nextName) || curList.some(item => item.name === nextName && (item.group || '') === grp)) {
        nextName = `${baseName} ${seq++}`;
      }
      const copyStyle = styleSnapshot(Object.assign({}, STYLE_DEFAULTS, src.style || {}));
      managerSaving = owner;
      const result = await savePresets([...curList, { name: nextName, group: grp, style: copyStyle }], { rollbackOnFailure: true });
      if(managerSaving === owner) managerSaving = null;
      if(!owner.isCurrent() || !acceptSave(result)) return;
      StylePanelController.renderTrackStyle(); _renderPresetMgr(owner); refreshStyleSummaries();
      showToast(`已複製為「${nextName}」`);
      return;
    }
    if(editB){ _presetEditBegin(+editB.dataset.preEdit); return; }
    if(applyB){
      const p=getAllPresets()[+applyB.dataset.preApply];
      if(!p) return;
      const t=StylePanelController.styleTarget();
      if(!t){
        showToast('請先選取要套用樣式的字幕（若目前軌道已鎖定請先解鎖）');
        return;
      }
      // 常用樣式缺少的欄位依其預覽／匹配契約使用預設；一般樣式 patch 仍只改指定欄位。
      const style={...STYLE_DEFAULTS,...p.style};
      if(t.cues.length){
        for(const c of t.cues){
          applyCueStylePatch(c, style);
        }
      } else Object.assign(t.trk,style);
      styleChanged();
      recordHistory('套用常用樣式：'+p.name+cuesHistorySuffix(t.cues, t.trk));
      showToast('已套用：'+p.name);
      return;
    }
    if(renB){
      const l=[...getPresets()], p=l[+renB.dataset.preRen]; if(!p)return;
      let update=capturePresetUpdate(p), saving=false;
      const groups = [...new Set(l.filter(x=>x.group).map(x=>x.group))];
      const groupOpts = groups.map(g => `<option value="${escapeHTML(g)}">`).join('');

      const session = openModal('編輯名稱與資料夾',
        `<div class="dlg-stack">`+
        `<div class="dlg-field"><label for="__presetGroupRen">資料夾（選填）</label><input type="text" id="__presetGroupRen" list="__presetGroupListRen" value="${escapeHTML(p.group||'')}"></div>`+
        `<datalist id="__presetGroupListRen">${groupOpts}</datalist>`+
        `<div class="dlg-field"><label for="__presetNameRen">樣式名稱</label><input type="text" id="__presetNameRen" value="${escapeHTML(p.name)}"></div>`+
        `</div>`,
        [
          { label: '儲存', primary: true, enterDefault: true, act: async () => {
            if (!session.isCurrent() || saving) return;
            const nn = ($('__presetNameRen')?.value || '').trim();
            const ng = ($('__presetGroupRen')?.value || '').trim();
            if(!nn) { showToast('名稱不可為空'); return; }
            if(isBuiltinPresetName(nn)){ showToast('這是內建樣式的保留名稱，請換一個'); return; }

            saving=true;
            const result=await update({name:nn,group:ng});
            saving=false;
            if(!session.isCurrent()) return;
            if(result.reason==='name-conflict'){ showToast('該資料夾中已有同名的樣式，請換一個名稱'); return; }
            if(!acceptSave(result)) return;
            update=capturePresetUpdate(result.presets.find(item=>item.name===nn && (item.group||'')===ng));
            StylePanelController.renderTrackStyle(); refreshStyleSummaries();
            if(($('__presetNameRen')?.value || '').trim()!==nn || ($('__presetGroupRen')?.value || '').trim()!==ng) return;
            openPresetMgr(); // 重新開啟管理視窗
          }},
          { label: '取消', act: () => { if(session.isCurrent()) openPresetMgr(); } }
        ], { onDismiss:openPresetMgr }
      );
      setTimeout(() => { if(!session.isCurrent())return; const el = $('__presetNameRen'); if(el){ el.focus(); el.select(); } }, 30);
      return;
    }
    if(delB){
      if(managerSaving === owner) return;
      const l=[...getPresets()]; l.splice(+delB.dataset.preDel,1);
      managerSaving = owner;
      const result = await savePresets(l, {rollbackOnFailure:true});
      if(managerSaving === owner) managerSaving = null;
      if(!owner.isCurrent() || !acceptSave(result)) return;
      StylePanelController.renderTrackStyle(); _renderPresetMgr(owner); refreshStyleSummaries(); showToast('已刪除');
    }
  });
  return syncDraft;
}
