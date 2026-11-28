'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

function _readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function _formatJson(value, newline) {
  return `${JSON.stringify(value, null, 2).replace(/\n/g, newline)}${newline}`;
}

function _commitFiles(files) {
  const attempted = [];
  try {
    for (const file of files) {
      attempted.push(file);
      fs.writeFileSync(file.filePath, file.nextContent, 'utf8');
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const file of attempted.reverse()) {
      try {
        fs.writeFileSync(file.filePath, file.previousContent, 'utf8');
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      error.rollbackErrors = rollbackErrors;
    }
    throw error;
  }
}

function _productionSourceFiles(sourceFiles) {
  if (!Array.isArray(sourceFiles)) return [];
  return sourceFiles
    .map((file) => String(file).replaceAll('\\', '/'))
    .filter((file) => /^(?:src|electron|shared|scripts|font)\//.test(file)
      || /^(?:index\.html|vite\.config\.mjs|package(?:-lock)?\.json)$/.test(file));
}

function _isNewerReleaseVersion(next, current) {
  if (!/^\d+\.\d+\.\d+$/.test(String(current))) return false;
  const nextParts = next.split('.').map(BigInt);
  const currentParts = current.split('.').map(BigInt);
  const difference = currentParts.findIndex((part, index) => part !== nextParts[index]);
  return difference >= 0 && nextParts[difference] > currentParts[difference];
}

function _validReleaseVersion(version) {
  // electron-builder 正規化前置零，且 node-semver 拒絕不安全整數。
  // 交易只能准入可原樣打包的 X.Y.Z，避免三檔寫完後才變號或失敗。
  return typeof version === 'string' && version.trim() === version
    && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
    && version.split('.').every(part => Number.isSafeInteger(Number(part)));
}

function _gitLines(rootDir, args) {
  const output = execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function _gitJson(rootDir, revision, filePath) {
  const output = execFileSync('git', ['show', `${revision}:${filePath}`], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(output);
}

function _gitPaths(rootDir, args) {
  // -z 保留中文字型資料夾及空白；逐行解析會把 Git quoted path 當成檔名。
  return execFileSync('git', args, {
    cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).split('\0').filter(Boolean);
}

function _withoutReleaseVersion(manifest) {
  delete manifest.version;
  if (manifest.packages?.['']) delete manifest.packages[''].version;
  return manifest;
}

function _findVersionIntroduction(rootDir, targetVersion) {
  const packageCommits = _gitLines(rootDir, [
    'log', '--first-parent', '--format=%H', '--', 'package.json',
  ]);
  for (const commit of packageCommits) {
    if (_gitJson(rootDir, commit, 'package.json').version !== targetVersion) continue;
    const parent = _gitLines(rootDir, ['show', '-s', '--format=%P', commit])[0]?.split(' ')[0] || null;
    if (!parent) return { commit, parent: null };
    let parentVersion = null;
    try {
      parentVersion = _gitJson(rootDir, parent, 'package.json').version;
    } catch { /* package.json may have been introduced by this commit */ }
    if (parentVersion !== targetVersion) return { commit, parent };
  }
  throw new Error(`Cannot find committed release boundary for v${targetVersion}`);
}

function _releaseEvidenceBase(rootDir) {
  const headVersion = _gitJson(rootDir, 'HEAD', 'package.json').version;
  const versionTag = `v${headVersion}`;
  const matchingTag = _gitLines(rootDir, ['tag', '--list', versionTag])[0];
  if (matchingTag) {
    const taggedVersion = _gitJson(rootDir, matchingTag, 'package.json').version;
    if (taggedVersion !== headVersion) {
      throw new Error(
        `Release evidence tag ${matchingTag} contains package version v${taggedVersion}, expected v${headVersion}`,
      );
    }
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', matchingTag, 'HEAD'], {
        cwd: rootDir,
        stdio: 'ignore',
      });
    } catch {
      throw new Error(`Release evidence tag ${matchingTag} is not reachable from HEAD`);
    }
    return matchingTag;
  }

  return _findVersionIntroduction(rootDir, headVersion).commit;
}

function _collectProductionSourceFilesSince(rootDir, baseRevision) {
  const tracked = _gitPaths(rootDir, [
    'diff',
    '--name-only', '-z',
    baseRevision,
    '--',
  ]);
  const untracked = _gitPaths(rootDir, ['ls-files', '-z', '--others', '--exclude-standard']);
  const candidates = [...new Set(_productionSourceFiles([...tracked, ...untracked]))].sort();
  const manifests = candidates.filter(file => /^package(?:-lock)?\.json$/.test(file));
  if (!manifests.length) return candidates;
  const existing = new Set(_gitPaths(rootDir, [
    'ls-tree', '-r', '--name-only', '-z', baseRevision, '--', ...manifests,
  ]));
  return candidates.filter(file => {
    if (!manifests.includes(file)) return true;
    if (!existing.has(file) || !fs.existsSync(path.join(rootDir, file))) return true;
    // prepare 自己寫入的根版號不能成為下一次封裝的證據；依賴的版號仍須比對。
    return !isDeepStrictEqual(
      _withoutReleaseVersion(_gitJson(rootDir, baseRevision, file)),
      _withoutReleaseVersion(_readJson(path.join(rootDir, file))),
    );
  });
}

function _committedReleaseSourceFiles(rootDir) {
  const headVersion = _gitJson(rootDir, 'HEAD', 'package.json').version;
  const workingVersion = _readJson(path.join(rootDir, 'package.json')).version;
  if (workingVersion !== headVersion) return [];
  // 跨平台補包已提交版本時，工作樹不得有未提交的追蹤檔修改，確保與該 commit 一致。
  if (_gitPaths(rootDir, ['diff', '--name-only', '-z', 'HEAD', '--']).length) return [];

  const versionTag = `v${headVersion}`;
  const matchingTag = _gitLines(rootDir, ['tag', '--list', versionTag])[0];
  if (matchingTag) {
    const headCommit = _gitLines(rootDir, ['rev-parse', 'HEAD'])[0];
    const taggedCommit = _gitLines(rootDir, ['rev-parse', `${matchingTag}^{commit}`])[0];
    if (headCommit !== taggedCommit) return [];
  }

  const { parent } = _findVersionIntroduction(rootDir, headVersion);
  if (!parent) return [];
  return _collectProductionSourceFilesSince(rootDir, parent);
}

function collectProductionSourceFiles({ rootDir, includeCommittedRelease = false }) {
  const evidenceBase = _releaseEvidenceBase(rootDir);
  const delta = _collectProductionSourceFilesSince(rootDir, evidenceBase);
  if (delta.length || !includeCommittedRelease) return delta;
  return _committedReleaseSourceFiles(rootDir);
}

function _inspectReleaseState({ packageJson, packageLock, changelog, sourceFiles }) {
  const normalizedChangelog = changelog.replace(/\r\n/g, '\n');
  const productionSourceFiles = _productionSourceFiles(sourceFiles);

  if (!_validReleaseVersion(packageJson.version)) {
    throw new Error(`Invalid release version: ${packageJson.version}`);
  }

  if (!productionSourceFiles.length) {
    throw new Error('Release requires production source evidence');
  }
  if (packageLock.version !== packageJson.version || packageLock.packages?.['']?.version !== packageJson.version) {
    throw new Error('package.json and package-lock.json versions do not match');
  }
  if (!normalizedChangelog.startsWith('# CHANGELOG — SUB Tool\n')) {
    throw new Error('Changelog header is missing or malformed');
  }
  if ((normalizedChangelog.match(/^# CHANGELOG — SUB Tool$/gm) || []).length !== 1) {
    throw new Error('Changelog must contain exactly one document title');
  }
  if ((normalizedChangelog.match(/絕對不要對這個檔案做版號的全域字串取代/g) || []).length !== 1) {
    throw new Error('Changelog mutation warning is missing or duplicated');
  }
  if (normalizedChangelog.includes('\f') || /\\n## \[v/.test(normalizedChangelog)) {
    throw new Error('Changelog contains a known corruption marker');
  }

  const versionMatches = [...normalizedChangelog.matchAll(/^ {0,3}## \[v([^\]]+)\]/gm)];
  const versions = versionMatches.map((match) => match[1]);
  const firstVersion = versions[0] || null;
  if (firstVersion !== packageJson.version) {
    throw new Error(`First changelog version v${firstVersion} does not match package version v${packageJson.version}`);
  }
  if (versions.filter((version) => version === packageJson.version).length !== 1) {
    throw new Error(`Duplicate changelog version: v${packageJson.version}`);
  }
  const firstSection = normalizedChangelog.slice(
    versionMatches[0]?.index || 0,
    versionMatches[1]?.index || normalizedChangelog.length,
  );
  const verificationHeading = /^ {0,3}### 驗證[ \t]*$/m.exec(firstSection);
  if (!verificationHeading) {
    throw new Error(`Changelog v${firstVersion} requires a verification section`);
  }
  const afterVerificationHeading = firstSection.slice(
    verificationHeading.index + verificationHeading[0].length,
  );
  const nextPeerHeading = /^ {0,3}#{1,3}(?:[ \t]+|$)/m.exec(afterVerificationHeading);
  const verificationEvidence = afterVerificationHeading
    .slice(0, nextPeerHeading?.index ?? afterVerificationHeading.length)
    .trim();
  if (!verificationEvidence) {
    throw new Error(`Changelog v${firstVersion} requires verification evidence`);
  }

  return {
    version: packageJson.version,
    firstVersion,
    productionSourceFiles,
  };
}

function verifyReleaseState({
  rootDir,
  changelogPath = path.join('docs', '版本變更紀錄.md'),
  sourceFiles,
}) {
  return _inspectReleaseState({
    packageJson: _readJson(path.join(rootDir, 'package.json')),
    packageLock: _readJson(path.join(rootDir, 'package-lock.json')),
    changelog: fs.readFileSync(path.join(rootDir, changelogPath), 'utf8'),
    sourceFiles,
  });
}

function _replacePreparedNotes({ rootDir, version, date, body, packageJson, packageLock,
  changelog, sourceFiles, newline }) {
  if (packageJson.version !== version) {
    throw new Error(`Replace-current requires the current manifest version v${packageJson.version}, received v${version}`);
  }
  _inspectReleaseState({ packageJson, packageLock, changelog, sourceFiles });

  const headVersion = _gitJson(rootDir, 'HEAD', 'package.json').version;
  if (headVersion === version) {
    throw new Error(`Cannot replace notes for committed release v${version}`);
  }
  if (!_isNewerReleaseVersion(version, headVersion)) {
    throw new Error(`Replace-current requires an older committed manifest version, found v${headVersion}`);
  }
  if (_gitLines(rootDir, ['tag', '--list', `v${version}`]).length) {
    throw new Error(`Cannot replace notes for tagged release v${version}`);
  }

  const headings = [...changelog.matchAll(/^ {0,3}## \[v[^\]]+\][^\r\n]*/gm)];
  const first = headings[0];
  if (first[0].trim() !== `## [v${version}] - ${date}`) {
    throw new Error('Replace-current must retain the prepared release heading and date');
  }
  // Slice the original text: only the prepared notes change, not introduction or history bytes.
  const prefix = changelog.slice(0, first.index + first[0].length);
  const history = changelog.slice(headings[1]?.index ?? changelog.length);
  return `${prefix}${newline}${newline}${body}${newline}${newline}${history}`;
}

function prepareRelease({
  rootDir,
  changelogPath = path.join('docs', '版本變更紀錄.md'),
  version,
  date,
  body,
  sourceFiles,
  replaceCurrent = false,
}) {
  if (typeof replaceCurrent !== 'boolean') {
    throw new Error('replaceCurrent must be a boolean');
  }
  if (!_validReleaseVersion(version)) {
    throw new Error(`Invalid release version: ${version}`);
  }
  const calendarDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? new Date(`${date}T00:00:00.000Z`) : null;
  if (!calendarDate || !Number.isFinite(calendarDate.getTime())
    || calendarDate.toISOString().slice(0, 10) !== date) {
    throw new Error(`Invalid release date: ${date}`);
  }
  if (!String(body || '').trim()) {
    throw new Error('Release changelog body is required');
  }
  if (/^ {0,3}## \[v[^\]]+\]/m.test(String(body))) {
    throw new Error('Release notes body must not contain a version heading');
  }
  if (!_productionSourceFiles(sourceFiles).length) {
    throw new Error('Release requires production source evidence');
  }

  const packagePath = path.join(rootDir, 'package.json');
  const packageLockPath = path.join(rootDir, 'package-lock.json');
  const changelogFilePath = path.join(rootDir, changelogPath);
  const packageSource = fs.readFileSync(packagePath, 'utf8');
  const packageLockSource = fs.readFileSync(packageLockPath, 'utf8');
  const packageJson = JSON.parse(packageSource);
  const packageLock = JSON.parse(packageLockSource);
  const changelog = fs.readFileSync(changelogFilePath, 'utf8');
  const packageNewline = packageSource.includes('\r\n') ? '\r\n' : '\n';
  const packageLockNewline = packageLockSource.includes('\r\n') ? '\r\n' : '\n';
  const newline = changelog.includes('\r\n') ? '\r\n' : '\n';

  if (!packageLock.packages?.['']) {
    throw new Error('package-lock.json is missing packages[""]');
  }
  if (!replaceCurrent && new RegExp(`^ {0,3}## \\[v${version.replaceAll('.', '\\.')}\\]`, 'm').test(changelog)) {
    throw new Error(`Changelog already contains v${version}`);
  }
  if (!replaceCurrent && !_isNewerReleaseVersion(version, packageJson.version)) {
    throw new Error(`Release requires a newer version than v${packageJson.version}, received v${version}`);
  }

  const normalizedBody = String(body).trim().replace(/\r?\n/g, newline);
  let nextChangelog;
  if (replaceCurrent) {
    nextChangelog = _replacePreparedNotes({ rootDir, version, date, body: normalizedBody,
      packageJson, packageLock, changelog, sourceFiles, newline });
  } else {
    const divider = /^---(?=\r?$)/m.exec(changelog);
    if (!divider) {
      throw new Error('Changelog introduction divider was not found');
    }
    const dividerEnd = divider.index + divider[0].length;
    const beforeVersions = changelog.slice(0, dividerEnd);
    const versionHistory = changelog.slice(dividerEnd).replace(/^(?:\r?\n)*/, '');
    const section = `## [v${version}] - ${date}${newline}${newline}${normalizedBody}`;
    nextChangelog = `${beforeVersions}${newline}${newline}${section}${newline}${newline}${versionHistory}`;
  }

  packageJson.version = version;
  packageLock.version = version;
  packageLock.packages[''].version = version;

  _inspectReleaseState({
    packageJson,
    packageLock,
    changelog: nextChangelog,
    sourceFiles,
  });

  _commitFiles([
    {
      filePath: packagePath,
      previousContent: packageSource,
      nextContent: replaceCurrent ? packageSource : _formatJson(packageJson, packageNewline),
    },
    {
      filePath: packageLockPath,
      previousContent: packageLockSource,
      nextContent: replaceCurrent ? packageLockSource : _formatJson(packageLock, packageLockNewline),
    },
    {
      filePath: changelogFilePath,
      previousContent: changelog,
      nextContent: nextChangelog,
    },
  ]);

  return {
    version,
    changedFiles: ['package.json', 'package-lock.json', changelogPath],
  };
}

function _parseCliArgs(argv) {
  const [command, ...tokens] = argv;
  const options = {};
  for (let index = 0; index < tokens.length; index += 2) {
    const key = tokens[index];
    const value = tokens[index + 1];
    if (!key?.startsWith('--') || value == null) {
      throw new Error(`Invalid release transaction argument: ${key || ''}`);
    }
    options[key.slice(2)] = value;
  }
  return { command, options };
}

function runCli(argv = process.argv.slice(2), io = console) {
  const { command, options } = _parseCliArgs(argv);
  const rootDir = path.resolve(options.root || path.join(__dirname, '..', '..'));
  const changelogPath = options.changelog || path.join('docs', '版本變更紀錄.md');

  const sourceFiles = collectProductionSourceFiles({
    rootDir,
    includeCommittedRelease: command === 'verify',
  });
  if (command === 'verify') {
    const result = verifyReleaseState({ rootDir, changelogPath, sourceFiles });
    const noun = result.productionSourceFiles.length === 1 ? 'file' : 'files';
    io.log(`Release source verified: v${result.version} (${result.productionSourceFiles.length} production source ${noun})`);
    return result;
  }

  if (command === 'prepare') {
    if (!options.version || !options.date || !options.notes) {
      throw new Error('Usage: release-transaction.js prepare --version X.Y.Z --date YYYY-MM-DD --notes PATH [--replace-current true]');
    }
    if (options['replace-current'] != null && !['true', 'false'].includes(options['replace-current'])) {
      throw new Error('--replace-current must be true or false');
    }
    const notesPath = path.isAbsolute(options.notes)
      ? options.notes
      : path.join(rootDir, options.notes);
    const result = prepareRelease({
      rootDir,
      changelogPath,
      version: options.version,
      date: options.date,
      body: fs.readFileSync(notesPath, 'utf8'),
      sourceFiles,
      replaceCurrent: options['replace-current'] === 'true',
    });
    verifyReleaseState({ rootDir, changelogPath, sourceFiles });
    io.log(`Release prepared: v${result.version} (${result.changedFiles.length} files)`);
    return result;
  }

  throw new Error('Usage: release-transaction.js <prepare|verify>');
}

if (require.main === module) {
  try {
    runCli();
  } catch (error) {
    console.error(`[release-transaction] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { collectProductionSourceFiles, prepareRelease, runCli, verifyReleaseState };
