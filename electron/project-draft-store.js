/* ==============================================================================
   SUB Tool — 桌面版未存檔專案草稿本機磁碟備份倉儲 ("electron/project-draft-store.js")
   ==============================================================================
   解決桌面版使用者尚未按「另存新檔」建立 .subtool 前，因未啟動備份或受限於瀏覽器
   localStorage 5 MB 上限導致長片字幕與切鏡草稿無法保護的問題。

   安全邊界（Zero-Trust）：
   1. 草稿一律存放於主程序私有的 `<userData>/project-drafts`，renderer 僅能傳遞受嚴格正則
      驗證的 `draftId`，絕不接受任意路徑輸入或回傳實體路徑。
   2. 寫入前強制通過 `inspectProjectWrite(buffer, { canRead })`，確保草稿內引用的所有媒體
      路徑皆為當次工作階段已合法授權讀取的檔案，杜絕藉由草稿偽造路徑在下次還原時提權。
   ============================================================================== */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { inspectProjectWrite } = require('./project-file-authority-engine');
const { collectProjectMediaPaths, parseProjectBuffer } = require('./file-authority');

const DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_DRAFT_BYTES = 64 * 1024 * 1024;
const MAX_STORED_DRAFTS = 20;

function validDraftId(id) {
  return typeof id === 'string' && DRAFT_ID_RE.test(id);
}

function sanitizeLabel(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\0\r\n\t]+/g, ' ').trim().slice(0, 200);
  return cleaned || fallback;
}

function createProjectDraftStore({
  getDraftDir,
  canReadMedia,
  grantMediaFile,
  fsModule = { ...fs, ...fsp },
  maxDrafts = MAX_STORED_DRAFTS,
  maxBytes = MAX_DRAFT_BYTES,
} = {}) {
  if (typeof getDraftDir !== 'function') {
    throw new TypeError('projectDraftStore 缺少 getDraftDir');
  }
  const readable = typeof canReadMedia === 'function' ? canReadMedia : () => false;
  const grantMedia = typeof grantMediaFile === 'function' ? grantMediaFile : () => {};
  let writeQueue = Promise.resolve();

  const resolveBaseDir = async (create = false) => {
    const dir = path.resolve(getDraftDir());
    if (create) {
      await fsModule.mkdir(dir, { recursive: true });
    }
    return dir;
  };

  const entryPaths = (baseDir, id) => {
    if (!validDraftId(id)) throw new TypeError('無效的草稿識別碼');
    const dataPath = path.join(baseDir, `${id}.subtool`);
    const metaPath = path.join(baseDir, `${id}.meta.json`);
    return { dataPath, metaPath };
  };

  const atomicWrite = async (targetPath, bytes) => {
    const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fsModule.writeFile(tmpPath, bytes);
      await fsModule.rename(tmpPath, targetPath);
    } catch (err) {
      try { await fsModule.unlink(tmpPath); } catch (_) {}
      throw err;
    }
  };

  const listInternal = async baseDir => {
    let entries;
    try {
      entries = await fsModule.readdir(baseDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
    const drafts = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.meta.json')) continue;
      const id = ent.name.slice(0, -'.meta.json'.length);
      if (!validDraftId(id)) continue;
      const { dataPath, metaPath } = entryPaths(baseDir, id);
      try {
        const [metaRaw, dataStat] = await Promise.all([
          fsModule.readFile(metaPath, 'utf8'),
          fsModule.stat(dataPath),
        ]);
        if (!dataStat.isFile() || dataStat.size <= 0 || dataStat.size > maxBytes) continue;
        const meta = JSON.parse(metaRaw);
        if (!meta || typeof meta !== 'object') continue;
        drafts.push({
          id,
          name: sanitizeLabel(meta.name, '未命名專案.subtool'),
          projectName: sanitizeLabel(meta.projectName, '未命名專案.subtool'),
          savedAt: Number.isFinite(Number(meta.savedAt)) ? Number(meta.savedAt) : Math.round(dataStat.mtimeMs || 0),
          cueCount: Math.max(0, Math.floor(Number(meta.cueCount) || 0)),
          clipCount: Math.max(0, Math.floor(Number(meta.clipCount) || 0)),
          noteCount: Math.max(0, Math.floor(Number(meta.noteCount) || 0)),
        });
      } catch (_) {
        // 略過損毀或正在移除的項目
      }
    }
    drafts.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    return drafts;
  };

  const pruneExcessDrafts = async baseDir => {
    const drafts = await listInternal(baseDir);
    if (drafts.length <= maxDrafts) return;
    for (const stale of drafts.slice(maxDrafts)) {
      const { dataPath, metaPath } = entryPaths(baseDir, stale.id);
      try { await fsModule.unlink(metaPath); } catch (_) {}
      try { await fsModule.unlink(dataPath); } catch (_) {}
    }
  };

  const save = record => {
    const op = writeQueue.then(async () => {
      if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
      const { id, payload } = record;
      if (!validDraftId(id) || typeof payload !== 'string' || !payload.length) return false;
      const estimatedBytes = Math.floor((payload.length * 3) / 4);
      if (estimatedBytes <= 0 || estimatedBytes > maxBytes) return false;

      let buffer;
      try {
        buffer = Buffer.from(payload, 'base64');
      } catch (_) {
        return false;
      }
      if (!buffer.length || buffer.length > maxBytes) return false;

      const inspection = inspectProjectWrite(buffer, { canRead: readable });
      if (!inspection.allowed) return false;

      const parsed = parseProjectBuffer(buffer);
      if (!parsed) return false;

      const baseDir = await resolveBaseDir(true);
      const { dataPath, metaPath } = entryPaths(baseDir, id);
      const meta = {
        id,
        name: sanitizeLabel(record.name, '未命名專案.subtool'),
        projectName: sanitizeLabel(record.projectName, '未命名專案.subtool'),
        savedAt: Number.isFinite(Number(record.savedAt)) ? Number(record.savedAt) : Date.now(),
        cueCount: Array.isArray(parsed.cues) ? parsed.cues.length : 0,
        clipCount: Array.isArray(parsed.clips) ? parsed.clips.length : 0,
        noteCount: Array.isArray(parsed.notes) ? parsed.notes.length : 0,
      };

      await atomicWrite(dataPath, buffer);
      await atomicWrite(metaPath, Buffer.from(JSON.stringify(meta), 'utf8'));
      await pruneExcessDrafts(baseDir);
      return true;
    });
    writeQueue = op.catch(() => {});
    return op;
  };

  const list = async () => {
    const baseDir = await resolveBaseDir(false);
    return listInternal(baseDir);
  };

  const open = async id => {
    if (!validDraftId(id)) return null;
    const baseDir = await resolveBaseDir(false);
    const { dataPath, metaPath } = entryPaths(baseDir, id);
    let buffer, meta = {};
    try {
      const st = await fsModule.stat(dataPath);
      if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
      buffer = await fsModule.readFile(dataPath);
      try {
        meta = JSON.parse(await fsModule.readFile(metaPath, 'utf8')) || {};
      } catch (_) {}
    } catch (_) {
      return null;
    }
    const parsed = parseProjectBuffer(buffer);
    if (!parsed) return null;
    for (const mediaPath of collectProjectMediaPaths(parsed)) {
      grantMedia(mediaPath);
    }
    const projectName = sanitizeLabel(meta.projectName || meta.name, '未命名專案.subtool');
    return {
      id,
      path: null,
      name: sanitizeLabel(meta.name, projectName),
      projectName,
      b64: buffer.toString('base64'),
    };
  };

  const remove = id => {
    const op = writeQueue.then(async () => {
      if (!validDraftId(id)) return false;
      const baseDir = await resolveBaseDir(false);
      const { dataPath, metaPath } = entryPaths(baseDir, id);
      let removed = false;
      try { await fsModule.unlink(metaPath); removed = true; } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      try { await fsModule.unlink(dataPath); removed = true; } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      return removed;
    });
    writeQueue = op.catch(() => {});
    return op;
  };

  return Object.freeze({
    save,
    list,
    open,
    remove,
  });
}

module.exports = {
  validDraftId,
  createProjectDraftStore,
};
