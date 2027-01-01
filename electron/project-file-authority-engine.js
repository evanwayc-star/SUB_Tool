/* ==============================================================================
   SUB Tool — Project File Authority Engine ("electron/project-file-authority-engine.js")
   ==============================================================================
   深層專案工作區空間與檔案權限防護引擎 (Project File Authority Engine)。
   負責專案檔案生命週期、信任准入、儲存審查、拖放安全與路徑圍堵：
   1. 專案工作區管理器 (createProjectWorkspace)
   2. 專案儲存能力准入檢查與提交 (inspectProjectWrite / commitAdmittedProjectWrite / finalizeProjectWrite)
   3. 受信任專案載入與媒體能力提升 (createTrustedProjectIntake)
   4. 拖放媒體檔案准入授權 (authorizeDroppedMediaPath / isProjectFilePath)
   ============================================================================== */
'use strict';

const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const { sameSnapshot, digestFile, digestFileSync } = require('./file-content-evidence');
const { fileCommitCoordinator } = require('./file-commit-coordinator');
const { PROJECT_FILE, collectProjectMediaPaths, parseProjectBuffer } = require('./file-authority');
const { captureOutputAuthority } = require('./export-lease');
const { encodeUTF16LE } = require('../shared/text-encoding.cjs');

const RECENT_MAX_ENTRIES = 10;

/** 只留下形狀正確的項目——設定檔是使用者可改的，不可信任它的內容。釘選項目常駐置頂且不受新開啟項目擠出上限。 */
function sanitizeRecentList(list, max = RECENT_MAX_ENTRIES) {
  const valid = (Array.isArray(list) ? list : [])
    .filter(item => item && typeof item.path === 'string' && item.path.trim())
    .map(item => {
      const normalized = { ...item };
      if (normalized.pinned === true) normalized.pinned = true;
      else delete normalized.pinned;
      return normalized;
    });
  const pinned = valid.filter(item => item.pinned === true).slice(0, max);
  const regular = valid.filter(item => item.pinned !== true).slice(0, max);
  return [...pinned, ...regular];
}

/** 把一個路徑推到清單最前面（若該筆原已釘選則保留釘選並排於釘選區最前，否則排於一般區最前）。 */
function recentPathKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function addRecent(list, filePath, { max = RECENT_MAX_ENTRIES, now = 0 } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return sanitizeRecentList(list, max);
  let resolved;
  try { resolved = path.resolve(filePath); } catch (e) { return sanitizeRecentList(list, max); }

  const key = recentPathKey(resolved);
  const existingList = sanitizeRecentList(list, Infinity);
  const prev = existingList.find(item => recentPathKey(item.path) === key);
  const updated = prev?.pinned === true
    ? { path: resolved, name: path.basename(resolved), at: now, pinned: true }
    : { path: resolved, name: path.basename(resolved), at: now };

  const others = existingList.filter(item => recentPathKey(item.path) !== key);
  const pinned = (updated.pinned === true
    ? [updated, ...others.filter(item => item.pinned === true)]
    : others.filter(item => item.pinned === true)).slice(0, max);
  const regular = (updated.pinned === true
    ? others.filter(item => item.pinned !== true)
    : [updated, ...others.filter(item => item.pinned !== true)]).slice(0, max);
  return [...pinned, ...regular];
}

function setRecentPinned(list, filePath, pinned, { max = RECENT_MAX_ENTRIES } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return sanitizeRecentList(list, max);
  let resolved;
  try { resolved = path.resolve(filePath); } catch (e) { return sanitizeRecentList(list, max); }
  const key = recentPathKey(resolved);
  const existingList = sanitizeRecentList(list, Infinity);
  const target = existingList.find(item => recentPathKey(item.path) === key);
  if (!target) return sanitizeRecentList(existingList, max);
  const nextPinned = pinned === undefined ? !target.pinned : Boolean(pinned);
  const nextItem = { ...target };
  if (nextPinned) nextItem.pinned = true;
  else delete nextItem.pinned;
  const others = existingList.filter(item => recentPathKey(item.path) !== key);
  const pinnedItems = (nextPinned
    ? [nextItem, ...others.filter(item => item.pinned === true)]
    : others.filter(item => item.pinned === true)).slice(0, max);
  const regularItems = (nextPinned
    ? others.filter(item => item.pinned !== true)
    : [nextItem, ...others.filter(item => item.pinned !== true)]).slice(0, max);
  return [...pinnedItems, ...regularItems];
}

/** 從清單移除一筆（檔案已不存在時用）。 */
function removeRecent(list, filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return sanitizeRecentList(list, Infinity);
  const key = recentPathKey(filePath);
  return sanitizeRecentList(list, Infinity).filter(item => recentPathKey(item.path) !== key);
}

/** 造一支「這個路徑還在不在」的探測器。 */
function createMissingProbe({ stat, timeoutMs = 400 }) {
  return async function missing(p) {
    let timer;
    try {
      const st = await Promise.race([
        stat(p),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('__timeout__')), timeoutMs);
        }),
      ]);
      return !st.isFile();
    } catch (e) {
      return !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
    } finally {
      clearTimeout(timer);
    }
  };
}

const RecentProjects = Object.freeze({
  MAX_ENTRIES: RECENT_MAX_ENTRIES,
  sanitize: sanitizeRecentList,
  addRecent,
  setPinned: setRecentPinned,
  removeRecent,
  createMissingProbe,
});

/**
 * 檢查路徑是否為專案檔 (.subtool 或 .json)。
 */
function isProjectFilePath(filePath) {
  return typeof filePath === 'string' && PROJECT_FILE.test(filePath);
}

/**
 * 授權使用者拖放的非專案媒體檔案。
 */
function authorizeDroppedMediaPath(filePath, {
  grantRead,
  grantScreenshotDirectory,
  pathModule = path,
} = {}) {
  if (typeof filePath !== 'string' || !filePath || isProjectFilePath(filePath)) {
    return null;
  }
  if (typeof grantRead !== 'function' || !grantRead(filePath)) {
    return null;
  }
  if (typeof grantScreenshotDirectory === 'function') {
    grantScreenshotDirectory(pathModule.dirname(filePath));
  }
  return filePath;
}

/**
 * 建立受信任專案載入管理實例。
 */
function createTrustedProjectIntake({
  readFile,
  grantProjectFile,
  grantMediaFile,
  pathModule = path,
  caseInsensitive,
} = {}) {
  const read = typeof readFile === 'function' ? readFile : () => null;
  const grantProject = typeof grantProjectFile === 'function' ? grantProjectFile : () => {};
  const grantMedia = typeof grantMediaFile === 'function' ? grantMediaFile : () => {};
  const insensitive = caseInsensitive ?? (pathModule === path.win32 || process.platform === 'win32');
  const declaredMediaByProject = new Map();

  const key = value => {
    if (typeof value !== 'string' || !value) return null;
    try {
      const resolved = pathModule.resolve(value);
      return insensitive ? resolved.toLowerCase() : resolved;
    } catch (error) {
      return null;
    }
  };

  function grantProjectOnly(projectFile, root = null) {
    if (typeof projectFile !== 'string' || !projectFile) return null;
    if (grantProject(projectFile, root) === false) return null;
    const projectKey = key(projectFile);
    if (projectKey) declaredMediaByProject.delete(projectKey);
    return projectFile;
  }

  function grant(projectFile, contents = null, root = null) {
    if (typeof projectFile !== 'string' || !projectFile) return null;
    let projectBuffer = Buffer.isBuffer(contents) ? contents : null;
    if (!projectBuffer) {
      try {
        projectBuffer = read(projectFile);
      } catch (error) {
        projectBuffer = null;
      }
    }
    if (!Buffer.isBuffer(projectBuffer)) return null;

    const project = parseProjectBuffer(projectBuffer);
    if (!project) return null;
    const mediaPaths = collectProjectMediaPaths(project);
    if (!grantProjectOnly(projectFile, root)) return null;

    for (const mediaPath of mediaPaths) {
      grantMedia(mediaPath);
    }
    const projectKey = key(projectFile);
    if (projectKey) {
      declaredMediaByProject.set(projectKey, new Set(mediaPaths.map(key).filter(Boolean)));
    }
    return projectBuffer;
  }

  function canRelink(projectFile, oldMediaPath) {
    const projectKey = key(projectFile);
    const mediaKey = key(oldMediaPath);
    return !!projectKey && !!mediaKey && declaredMediaByProject.get(projectKey)?.has(mediaKey) === true;
  }

  function captureRelinkTicket(projectFile, oldMediaPath) {
    const projectKey = key(projectFile), mediaKey = key(oldMediaPath);
    const declaration = declaredMediaByProject.get(projectKey);
    return declaration?.has(mediaKey) ? declaration : null;
  }

  function isRelinkTicketCurrent(projectFile, oldMediaPath, ticket) {
    const projectKey = key(projectFile), mediaKey = key(oldMediaPath);
    return !!ticket && declaredMediaByProject.get(projectKey) === ticket && ticket.has(mediaKey);
  }

  return Object.freeze({ grant, grantProjectOnly, canRelink, captureRelinkTicket, isRelinkTicketCurrent });
}

/**
 * 檢查專案二進位 Buffer 是否具備合法的儲存准入資格。
 */
function inspectProjectWrite(buffer, { canRead } = {}) {
  const project = parseProjectBuffer(buffer);
  if (!project) {
    return Object.freeze({
      allowed: false,
      reason: 'invalid-project',
      mediaPaths: [],
      unauthorizedPaths: [],
    });
  }

  const mediaPaths = collectProjectMediaPaths(project);
  const readable = typeof canRead === 'function' ? canRead : () => false;
  const unauthorizedPaths = mediaPaths.filter(mediaPath => !readable(mediaPath));

  return Object.freeze({
    allowed: unauthorizedPaths.length === 0,
    reason: unauthorizedPaths.length ? 'unauthorized-media' : null,
    mediaPaths,
    unauthorizedPaths,
  });
}

function finalizeProjectWrite(projectFile, { clearTrustedDeclarations } = {}) {
  if (typeof projectFile !== 'string' || !projectFile) return null;
  if (typeof clearTrustedDeclarations === 'function') {
    const granted = clearTrustedDeclarations(projectFile);
    if (granted === false || granted === null) return null;
  }
  return projectFile;
}

function assertProjectRoot(root) {
  if (!root?.requestedPath) throw new Error('專案目錄缺少授權身分');
  captureOutputAuthority(path.join(root.requestedPath, '.subtool-project-check'), root);
  return root;
}

// 已選專案的 bytes 必須來自同一個開啟的檔案，且 commit 時路徑仍指向它。
function createBoundProjectReader({ fsModule = { ...fs, ...fsp } } = {}) {
  return async (file, { projectRoot, signal } = {}) => {
    assertProjectRoot(projectRoot);
    let handle;
    try {
      signal?.throwIfAborted();
      handle = await fsModule.open(file, 'r');
      signal?.throwIfAborted();
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) throw new Error('專案路徑不是檔案');
      const buffer = await handle.readFile({ signal });
      signal?.throwIfAborted();
      const after = await handle.stat({ bigint: true });
      if (!sameSnapshot(before, after) || BigInt(buffer.length) !== after.size) throw new Error('專案讀取期間內容已變更');
      // 避免大型專案一次同步雜湊阻塞主行程；等待期間仍可撤銷舊開檔。
      const hash = crypto.createHash('sha256');
      for (let offset = 0; offset < buffer.length; offset += 1024 * 1024) {
        signal?.throwIfAborted();
        hash.update(buffer.subarray(offset, offset + 1024 * 1024));
        await new Promise(resolve => setImmediate(resolve));
      }
      const digest = hash.digest('hex');
      const isCurrent = () => {
        try {
          signal?.throwIfAborted();
          assertProjectRoot(projectRoot);
          if (!sameSnapshot(after, fsModule.statSync(file, { bigint: true }))
            || digestFileSync(fsModule, file, after) !== digest
            || !sameSnapshot(after, fsModule.statSync(file, { bigint: true }))) return false;
          assertProjectRoot(projectRoot);
          return true;
        }
        catch (error) { return false; }
      };
      // workspace performs this full-content check immediately before grant.
      // Checking here too would hash the same project synchronously twice,
      // and the subsequent handle close still leaves a gap before the grant.
      return { buffer, isCurrent };
    } finally { if (handle) await handle.close(); }
  };
}

// 保存只在所選實體根的私有檔案完整關閉後才發布，失敗不截斷上一份專案。
// 同一實體目標依呼叫順序保存，避免 autosave／手動保存以較慢的舊寫入覆蓋新資料。
function createAtomicProjectWriter({ fsModule = { ...fs, ...fsp }, createToken = crypto.randomUUID } = {}) {
  const pending = new Map();
  let admission = Promise.resolve();
  const unsafe = () => Object.assign(new Error('專案寫入目錄已變更、包含連結或超出備份範圍'), { code: 'UNSAFE_PROJECT_OUTPUT' });
  const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino;
  const canonical = file => process.platform === 'win32' ? file.toLowerCase() : file;
  const statIfPresent = async file => {
    try { return await fsModule.lstat(file, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const statIfPresentSync = file => {
    try { return fsModule.lstatSync(file, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  async function prepareParents(target, ensureParent, projectRoot) {
    // The selected project directory may itself be a mounted/linked location.
    // Its private backup descendants must remain real directories inside it.
    let anchor = projectRoot?.requestedPath || path.dirname(target);
    if (!projectRoot) for (let current = anchor; path.dirname(current) !== current; current = path.dirname(current)) {
      const name = path.basename(current);
      if (name === '.subtool_AutoSave'
        || (process.platform === 'win32' && name.toLowerCase() === '.subtool_autosave')) anchor = path.dirname(current);
    }
    if (projectRoot) {
      assertProjectRoot(projectRoot);
      if (canonical(path.resolve(anchor)) !== canonical(path.resolve(projectRoot.requestedPath))) throw unsafe();
    }
    const root = await fsModule.realpath(anchor);
    const owner = await fsModule.lstat(root, { bigint: true });
    if (!owner.isDirectory() || owner.isSymbolicLink()) throw unsafe();
    const parents = [{ file: root, owner }];
    const checkRootSync = () => {
      const current = statIfPresentSync(root);
      if (!current?.isDirectory() || current.isSymbolicLink() || !sameFile(current, owner)) throw unsafe();
    };
    const check = async () => {
      if (projectRoot) assertProjectRoot(projectRoot);
      if (canonical(await fsModule.realpath(anchor)) !== canonical(root)) throw unsafe();
      for (const parent of parents) {
        const current = await statIfPresent(parent.file);
        if (!current?.isDirectory() || current.isSymbolicLink() || !sameFile(current, parent.owner)) throw unsafe();
      }
    };
    const checkSync = () => {
      if (projectRoot) assertProjectRoot(projectRoot);
      // promises.realpath 使用 native 解析；同步核對也須展開 Windows 8.3 短名，
      // 不能把同一實體目錄的短／長拼法誤判成替換。下方身分與連結檢查仍保留。
      const resolve = fsModule.realpathSync.native || fsModule.realpathSync;
      if (canonical(resolve(anchor)) !== canonical(root)) throw unsafe();
      for (const parent of parents) {
        const current = statIfPresentSync(parent.file);
        if (!current?.isDirectory() || current.isSymbolicLink() || !sameFile(current, parent.owner)) throw unsafe();
      }
    };
    let current = root;
    const relative = path.relative(anchor, path.dirname(target));
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) throw unsafe();
    for (const segment of relative ? relative.split(path.sep) : []) {
      await check();
      current = path.join(current, segment);
      let directory = await statIfPresent(current);
      if (!directory && ensureParent) {
        try { await fsModule.mkdir(current); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        directory = await statIfPresent(current);
      }
      if (!directory?.isDirectory() || directory.isSymbolicLink()) throw unsafe();
      parents.push({ file: current, owner: directory });
    }
    await check();
    const name = path.basename(target);
    if (process.platform === 'win32' && name.includes(':')) throw unsafe();
    let destination = path.join(current, name);
    // The file name itself can be a Windows 8.3 alias. Serializing only its
    // parent leaves two writers of the same entry in different pending queues.
    // Resolve an existing regular entry before queue admission, and publish to
    // that canonical name even if an earlier write replaces its inode.
    const existing = await statIfPresent(destination);
    if (existing) {
      if (!existing.isFile() || existing.isSymbolicLink()) throw unsafe();
      const resolved = await fsModule.realpath(destination);
      if (canonical(path.dirname(resolved)) !== canonical(current)) throw unsafe();
      const resolvedStat = await statIfPresent(resolved);
      const requestedStat = await statIfPresent(destination);
      if (!resolvedStat?.isFile() || resolvedStat.isSymbolicLink()
        || !requestedStat?.isFile() || requestedStat.isSymbolicLink()
        || !sameFile(existing, resolvedStat) || !sameFile(existing, requestedStat)) throw unsafe();
      await check();
      destination = resolved;
    }
    return { root, target: destination, check, checkSync, checkRootSync };
  }
  const destinationChanged = () => Object.assign(new Error('專案檔在儲存期間已變更，請另存新檔以保留目前內容'), { code: 'PROJECT_DESTINATION_CHANGED' });
  const checkTarget = async target => {
    const existing = await statIfPresent(target);
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw unsafe();
    if (!existing) return null;
    const content = await digestFile(fsModule, target, existing);
    const after = await statIfPresent(target);
    if (!sameSnapshot(existing, after) || content.size !== existing.size) throw destinationChanged();
    return { stat: existing, digest: content.digest };
  };
  const checkTargetSync = (target, before) => {
    const existing = statIfPresentSync(target);
    if ((existing === null) !== (before === null)
      || (existing && (!existing.isFile() || existing.isSymbolicLink()
        || !sameSnapshot(existing, before.stat)))) throw destinationChanged();
    if (existing) {
      try {
        if (digestFileSync(fsModule, target, before.stat) !== before.digest
          || !sameSnapshot(statIfPresentSync(target), before.stat)) throw destinationChanged();
      } catch (error) {
        if (error.code === 'PROJECT_DESTINATION_CHANGED') throw error;
        throw destinationChanged();
      }
    }
  };
  return function writeProject(projectFile, contents, { ensureParent = false, projectRoot = null } = {}) {
    const target = path.resolve(projectFile);
    const bytes = Buffer.from(contents);
    const contentDigest = crypto.createHash('sha256').update(bytes).digest('hex');
    // Reserve the shared destination in call order before any slow path
    // discovery or staging. Otherwise an older Project save can acquire the
    // lock after a newer directory export and overwrite its accepted result.
    return fileCommitCoordinator.withCommitTargets([target], () => {
      // A backup may create missing parent folders. Do not start that work
      // until the coordinator has finished resolving this very same target.
      const preparedResult = admission.then(() => prepareParents(target, ensureParent, projectRoot));
      admission = preparedResult.catch(() => {});
      return preparedResult.then(prepared => {
      const key = canonical(prepared.target);
      const operation = (pending.get(key) || Promise.resolve()).then(async () => {
        await prepared.check();
        // The previous same-target save has finished. Bind this transaction to
        // the destination as it exists now, not to the earlier queue admission.
        const destinationBefore = await checkTarget(prepared.target);
        await prepared.check();
        // Stage at the selected root, so replacing a nested backup parent cannot
        // redirect the temporary file or make its cleanup touch another owner.
        const temporary = path.join(prepared.root, `${path.basename(target)}.${createToken()}.tmp`);
        let handle;
        let temporaryOwner, writtenEvidence, completed, preserveTemporary = false;
        const readClosedStage = evidence => {
          prepared.checkRootSync();
          const closed = statIfPresentSync(temporary);
          if (!closed?.isFile() || closed.isSymbolicLink() || !sameFile(closed, temporaryOwner)
            || !['dev', 'ino', 'mode', 'size'].every(field => closed[field] === evidence[field])
            || closed.size !== BigInt(bytes.length)
            || digestFileSync(fsModule, temporary, closed) !== contentDigest
            || !sameSnapshot(statIfPresentSync(temporary), closed)) throw unsafe();
          prepared.checkRootSync();
          return closed;
        };
        try {
          handle = await fsModule.open(temporary, 'wx');
          temporaryOwner = await handle.stat({ bigint: true });
          await prepared.check();
          await handle.writeFile(bytes);
          writtenEvidence = await handle.stat({ bigint: true });
          await handle.sync();
          completed = await handle.stat({ bigint: true });
          await handle.close();
          handle = null;
          // SMB may finalize write timestamps only when the writer closes.
          // Acquire closed-file evidence from the same owned object and exact
          // bytes; do not relax the strict snapshot checks used for publication.
          try {
            completed = readClosedStage(completed);
          } catch (_) { preserveTemporary = true; throw unsafe(); }
          await prepared.check();
          // Serialize publication with alias discovery so an earlier atomic
          // rename cannot change the target halfway through a later admission.
          // Final checks and rename remain synchronous within this transaction.
          const publish = admission.then(() => {
            prepared.checkSync();
            checkTargetSync(prepared.target, destinationBefore);
            const current = statIfPresentSync(temporary);
            let valid = false;
            try {
              valid = sameSnapshot(current, completed) && sameFile(current, temporaryOwner)
                && digestFileSync(fsModule, temporary, completed) === contentDigest
                && sameSnapshot(statIfPresentSync(temporary), completed);
            } catch (_) { valid = false; }
            if (!valid) { preserveTemporary = true; throw unsafe(); }
            fsModule.renameSync(temporary, prepared.target);
          });
          admission = publish.catch(() => {});
          await publish;
        } finally {
          let closedInCleanup = false;
          if (handle) { try { await handle.close(); closedInCleanup = true; } catch (error) {} }
          if (temporaryOwner && !preserveTemporary) {
            try {
              prepared.checkRootSync();
              let evidence = completed || writtenEvidence || temporaryOwner;
              // fsync can fail after a complete write. Closing that handle may
              // still finalize SMB timestamps; revalidate its exact contents
              // just as on success, without publishing or hiding the error.
              if (closedInCleanup && writtenEvidence) evidence = readClosedStage(evidence);
              const current = statIfPresentSync(temporary);
              if (current?.isFile() && !current.isSymbolicLink() && sameFile(current, temporaryOwner)
                && (writtenEvidence || temporaryOwner.size === 0n) && sameSnapshot(current, evidence)
                && (!writtenEvidence || digestFileSync(fsModule, temporary, evidence) === contentDigest)
                && sameSnapshot(statIfPresentSync(temporary), evidence)) fsModule.unlinkSync(temporary);
            } catch (error) {}
          }
        }
      });
      const tail = operation.catch(() => {}).finally(() => {
        if (pending.get(key) === tail) pending.delete(key);
      });
      pending.set(key, tail);
      return operation;
      });
    });
  };
}

async function commitAdmittedProjectWrite(projectFile, buffer, {
  ensureParent = false,
  writeFile,
  clearTrustedDeclarations,
  projectRoot = null,
} = {}) {
  if (typeof projectFile !== 'string' || !projectFile || !Buffer.isBuffer(buffer) || typeof writeFile !== 'function') {
    return null;
  }
  await writeFile(projectFile, buffer, { ensureParent, ...(projectRoot ? { projectRoot } : {}) });
  if (projectRoot) assertProjectRoot(projectRoot);
  return finalizeProjectWrite(projectFile, { clearTrustedDeclarations });
}

/**
 * 建立專案工作區管理器實例。
 */
function createProjectWorkspace({
  readFile,
  writeFile,
  captureProjectRoot,
  saveMetadata,
  grantProjectFile,
  grantMediaFile,
  canReadMedia,
  readRecent = () => [],
  writeRecent = () => {},
  stat,
  now = () => Date.now(),
  isProjectPath = value => typeof value === 'string' && PROJECT_FILE.test(value),
} = {}) {
  const intake = createTrustedProjectIntake({ grantProjectFile, grantMediaFile });
  const missingProbe = typeof stat === 'function'
    ? RecentProjects.createMissingProbe({ stat })
    : async () => false;

  let pendingStartupPath = null;
  let startupClaimed = false;
  let latestOpenGeneration = 0;
  let openController = null;
  let committedOpenGeneration = 0;
  let currentProjectKey = null;

  const recentList = () => {
    try {
      return RecentProjects.sanitize(readRecent());
    } catch (error) {
      return null;
    }
  };

  const saveRecent = list => {
    try {
      writeRecent(RecentProjects.sanitize(list));
      return true;
    } catch (error) {
      return false;
    }
  };

  const remember = projectFile => {
    const list = recentList();
    // 顯示可暫時沒有項目，但不能以讀取失敗時的空值覆寫既有清單。
    return list !== null && saveRecent(RecentProjects.addRecent(list, projectFile, { now: now() }));
  };
  // 身分只用來在目前受信清單內定位，不能以 renderer 的路徑擴張授權。
  const recentToken = item => crypto.createHash('sha256').update(recentPathKey(item.path)).digest('hex');

  async function readProject(projectFile, root, signal) {
    if (!isProjectPath(projectFile) || typeof readFile !== 'function') return null;
    try {
      const result = await readFile(projectFile, { projectRoot: root, signal });
      if (Buffer.isBuffer(result)) return { buffer: result, isCurrent: null };
      return Buffer.isBuffer(result?.buffer) && typeof result.isCurrent === 'function' ? result : null;
    } catch (error) {
      return null;
    }
  }

  function commitOpen(projectFile, buffer, { rememberRecent = true } = {}, root = null) {
    if (root) {
      try { assertProjectRoot(root); } catch (error) { return null; }
    }
    if (!buffer || !intake.grant(projectFile, buffer, root)) return null;
    currentProjectKey = recentPathKey(projectFile);
    committedOpenGeneration += 1;
    if (rememberRecent) remember(projectFile);
    return { path: projectFile, b64: buffer.toString('base64') };
  }

  async function open(projectFile, options) {
    const generation = ++latestOpenGeneration;
    openController?.abort();
    const controller = new AbortController();
    openController = controller;
    try {
      let root = null;
      if (typeof captureProjectRoot === 'function') {
        try { root = captureProjectRoot(projectFile); assertProjectRoot(root); }
        catch (error) { return null; }
      }
      const result = await readProject(projectFile, root, controller.signal);
      if (generation !== latestOpenGeneration || controller.signal.aborted || !result) return null;
      if (result.isCurrent && !result.isCurrent()) return null;
      return commitOpen(projectFile, result.buffer, options, root);
    } finally {
      if (openController === controller) openController = null;
    }
  }

  function stageStartup(projectFile) {
    if (!isProjectPath(projectFile)) return false;
    pendingStartupPath = projectFile;
    latestOpenGeneration += 1;
    openController?.abort();
    openController = null;
    return true;
  }

  async function openStartup(fallbackPaths = []) {
    const allowFallback = !startupClaimed;
    startupClaimed = true;
    let fallback = allowFallback && Array.isArray(fallbackPaths)
      ? fallbackPaths.find(isProjectPath) || null
      : null;
    let result = null;
    do {
      const projectFile = pendingStartupPath || fallback;
      pendingStartupPath = null;
      fallback = null;
      if (!projectFile) return result;
      result = await open(projectFile);
    } while (pendingStartupPath);
    return result;
  }

  async function writeRendererProject(projectFile, b64, {
    ensureParent = false,
    remember: shouldRemember = false,
    projectRoot = null,
  } = {}) {
    if (!isProjectPath(projectFile) || typeof b64 !== 'string') return null;
    let buffer;
    try {
      buffer = Buffer.from(b64, 'base64');
    } catch (error) {
      return null;
    }

    const admission = inspectProjectWrite(buffer, { canRead: canReadMedia });
    if (!admission.allowed) return null;

    // 檔案識別資訊由實際寫檔的電腦提供，不沿用開啟專案時的舊值。
    // 只在持久化時加入，renderer 的 committed snapshot／dirty 基準不受影響。
    let contents = parseProjectBuffer(buffer);
    if (typeof saveMetadata === 'function') {
      const metadata = saveMetadata();
      delete contents['SUB Tool'];
      delete contents['User Name'];
      contents = {
        'SUB Tool': metadata.appVersion,
        'User Name': metadata.computerName,
        ...contents,
      };
    }
    // 新寫入統一 UTF-16LE BOM；舊檔讀取仍相容 UTF-8 與兩種 UTF-16 位元序。
    buffer = Buffer.from(encodeUTF16LE(JSON.stringify(contents, null, 1)));

    const saved = await commitAdmittedProjectWrite(projectFile, buffer, {
      ensureParent,
      writeFile,
      projectRoot,
      clearTrustedDeclarations: file => {
        // 備份已由原專案根授權；不把備份子目錄提升成新的專案或截圖根。
        if (projectRoot && recentPathKey(path.dirname(file)) !== recentPathKey(projectRoot.requestedPath)) return file;
        return intake.grantProjectOnly(file, projectRoot);
      },
    });

    if (saved && shouldRemember) remember(saved);
    return saved;
  }

  function acceptsRendererProject(b64) {
    if (typeof b64 !== 'string') return false;
    let buffer;
    try {
      buffer = Buffer.from(b64, 'base64');
    } catch (error) {
      return false;
    }
    return inspectProjectWrite(buffer, { canRead: canReadMedia }).allowed;
  }

  async function listRecent() {
    const list = recentList() || [];
    const missing = await Promise.all(list.map(item => missingProbe(item.path)));
    return list.map((item, index) => ({
      index,
      token: recentToken(item),
      path: item.path,
      name: item.name || path.basename(item.path),
      at: item.at || 0,
      ...(item.pinned === true ? { pinned: true } : {}),
      missing: missing[index],
    }));
  }

  async function openRecent(token) {
    const list = recentList() || [];
    const item = typeof token === 'string' ? list.find(entry => recentToken(entry) === token) : null;
    // A missing path may be restored at any time, including immediately after
    // an asynchronous stat. Retain the entry so the user can retry it.
    return item ? open(item.path) : null;
  }

  function pinRecent(token, pinned) {
    const list = recentList();
    if (list === null) return false;
    const item = typeof token === 'string' ? list.find(entry => recentToken(entry) === token) : null;
    if (!item) return false;
    return saveRecent(RecentProjects.setPinned(list, item.path, pinned));
  }

  async function pruneMissingRecent() {
    const list = recentList();
    if (list === null) return { ok: false, removedCount: 0 };
    if (!list.length) return { ok: true, removedCount: 0 };
    const missing = await Promise.all(list.map(item => missingProbe(item.path)));
    // 保留已釘選項目（避免外接磁碟暫時離線時一鍵誤刪釘選專案模板）
    const kept = list.filter((item, index) => item.pinned === true || !missing[index]);
    const removedCount = list.length - kept.length;
    if (!removedCount) return { ok: true, removedCount: 0 };
    const ok = saveRecent(kept);
    return { ok, removedCount: ok ? removedCount : 0 };
  }

  function clearRecent({ keepPinned = false } = {}) {
    if (keepPinned) {
      const list = recentList();
      if (list === null) return false;
      return saveRecent(list.filter(item => item.pinned === true));
    }
    return saveRecent([]);
  }

  return Object.freeze({
    acceptsRendererProject,
    canRelink: (projectFile, mediaPath) => typeof projectFile === 'string' && recentPathKey(projectFile) === currentProjectKey
      && intake.canRelink(projectFile, mediaPath),
    captureRelinkTicket: (projectFile, mediaPath) => {
      if (typeof projectFile !== 'string' || recentPathKey(projectFile) !== currentProjectKey) return null;
      const declaration = intake.captureRelinkTicket(projectFile, mediaPath);
      return declaration ? { declaration, generation: committedOpenGeneration } : null;
    },
    isRelinkTicketCurrent: (projectFile, mediaPath, ticket) => typeof projectFile === 'string'
      && recentPathKey(projectFile) === currentProjectKey && ticket?.generation === committedOpenGeneration
      && intake.isRelinkTicketCurrent(projectFile, mediaPath, ticket.declaration),
    clearRecent,
    pinRecent,
    pruneMissingRecent,
    listRecent,
    open,
    openRecent,
    openStartup,
    stageStartup,
    writeRendererProject,
  });
}

module.exports = {
  authorizeDroppedMediaPath,
  commitAdmittedProjectWrite,
  createAtomicProjectWriter,
  createBoundProjectReader,
  createProjectWorkspace,
  createTrustedProjectIntake,
  finalizeProjectWrite,
  inspectProjectWrite,
  isProjectFilePath,
  RecentProjects,
};
