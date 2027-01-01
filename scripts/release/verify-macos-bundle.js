'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync: nodeSpawnSync } = require('node:child_process');

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function createBuiltInAsarReader() {
  function readHeader(asarPath) {
    const fd = fs.openSync(asarPath, 'r');
    try {
      const preamble = Buffer.alloc(16);
      if (fs.readSync(fd, preamble, 0, 16, 0) !== 16) throw new Error('ASAR 標頭過短');
      const headerPayloadSize = preamble.readUInt32LE(4);
      const jsonSize = preamble.readUInt32LE(12);
      const jsonBuf = Buffer.alloc(jsonSize);
      if (fs.readSync(fd, jsonBuf, 0, jsonSize, 16) !== jsonSize) throw new Error('無法完整讀取 ASAR 索引');
      return { header: JSON.parse(jsonBuf.toString('utf8')), baseOffset: 8 + headerPayloadSize };
    } finally {
      fs.closeSync(fd);
    }
  }

  function walk(node, prefix, out) {
    if (!node || typeof node !== 'object' || !node.files) return;
    for (const [name, child] of Object.entries(node.files)) {
      const next = prefix ? `${prefix}/${name}` : name;
      if (child && child.files) walk(child, next, out);
      else out.push(next);
    }
  }

  return {
    listPackage(asarPath) {
      const { header } = readHeader(asarPath);
      const out = [];
      walk(header, '', out);
      return out;
    },
    extractFile(asarPath, entryPath) {
      const { header, baseOffset } = readHeader(asarPath);
      const parts = String(entryPath).replace(/\\/g, '/').split('/').filter(Boolean);
      let node = header;
      for (const part of parts) {
        if (!node?.files?.[part]) throw new Error(`ASAR 找不到 ${entryPath}`);
        node = node.files[part];
      }
      if (node.unpacked) {
        return fs.readFileSync(path.join(`${asarPath}.unpacked`, ...parts));
      }
      const size = Number(node.size || 0);
      const offset = Number(node.offset || 0);
      const buf = Buffer.alloc(size);
      const fd = fs.openSync(asarPath, 'r');
      try {
        if (size > 0 && fs.readSync(fd, buf, 0, size, baseOffset + offset) !== size) {
          throw new Error(`無法完整讀取 ASAR 檔案 ${entryPath}`);
        }
      } finally {
        fs.closeSync(fd);
      }
      return buf;
    },
  };
}

function stripCommentsForRequireScan(source) {
  return String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1 ');
}

function verifyAsarModuleClosure(asar, asarPath, {
  entryFiles = [
    'electron/main.js',
    'electron/preload.js',
    'electron/compare-preload.js',
    'electron/mixer-preload.js',
    'electron/queue-preload.js',
  ],
  requiredHtml = [
    'electron/compare.html',
    'electron/mixer.html',
    'electron/queue.html',
    'electron/queue-confirmation.html',
    'electron/gpu-vision-host.html',
  ],
} = {}) {
  const allEntries = new Set(asar.listPackage(asarPath).map(entry => String(entry).replace(/\\/g, '/')));
  const missing = [];
  for (const html of requiredHtml) {
    if (!allEntries.has(html)) missing.push(`app.asar 缺少視窗模板 ${html}`);
  }
  const visited = new Set();
  const queue = [];
  for (const entry of entryFiles) {
    if (!allEntries.has(entry)) missing.push(`app.asar 缺少程式入口 ${entry}`);
    else queue.push(entry);
  }
  const resolveRelative = (fromEntry, spec) => {
    const clean = spec.split(/[?#]/, 1)[0];
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromEntry), clean));
    return [base, `${base}.js`, `${base}.cjs`, `${base}.json`, `${base}/index.js`]
      .find(candidate => allEntries.has(candidate));
  };
  const reqRe = /\brequire(?:\.resolve)?\s*\(\s*['"](\.[^'"]+)['"]/g;
  while (queue.length > 0) {
    const current = queue.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    if (!/\.(?:js|cjs)$/i.test(current)) continue;
    let src = '';
    try {
      src = asar.extractFile(asarPath, current).toString('utf8');
    } catch (err) {
      missing.push(`無法自 app.asar 讀取 ${current}：${err?.message || err}`);
      continue;
    }
    const cleanSrc = stripCommentsForRequireScan(src);
    for (const match of cleanSrc.matchAll(reqRe)) {
      const spec = match[1];
      const resolved = resolveRelative(current, spec);
      if (!resolved) {
        missing.push(`app.asar 模組閉包缺漏：${current} -> ${spec}`);
      } else if (!visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }
  return missing;
}

function assertArm64MachO(spawnSync, binaryPath, label, failures) {
  if (!fs.existsSync(binaryPath)) {
    failures.push(`缺少必要執行檔：${label} (${binaryPath})`);
    return;
  }
  const res = spawnSync('/usr/bin/file', ['-b', binaryPath], { encoding: 'utf8' });
  const output = `${res?.stdout || ''}\n${res?.stderr || ''}`.trim();
  if (res?.status !== 0) {
    failures.push(`無法檢查 ${label} 架構（file status ${res?.status ?? 'null'}）`);
    return;
  }
  if (!/(^|\W)arm64(\W|$)/i.test(output)) {
    failures.push(`${label} 不是 Apple Silicon arm64：${output || '(無輸出)'}`);
  }
}

function verifyMacosBundle(options = {}) {
  const repositoryRoot = path.resolve(options.repositoryRoot || path.join(__dirname, '..', '..'));
  const platform = options.platform || process.platform;
  const spawnSync = options.spawnSync || nodeSpawnSync;
  const asar = options.asar || createBuiltInAsarReader();
  const pkg = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'));
  const version = options.version || pkg.version;
  const releaseDir = path.resolve(options.releaseDir || path.join(repositoryRoot, 'release'));

  const appPath = path.join(releaseDir, 'mac-arm64', 'SUB Tool.app');
  const dmgPath = path.join(releaseDir, `SUB Tool-${version}-mac-arm64.dmg`);
  const asarPath = path.join(appPath, 'Contents', 'Resources', 'app.asar');
  const unpackedDir = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked');
  const cardVisionDir = path.join(appPath, 'Contents', 'Resources', 'card-vision');
  const frameOcrDir = path.join(appPath, 'Contents', 'Resources', 'frame-ocr');

  const failures = [];
  if (!fs.existsSync(appPath)) failures.push(`找不到封裝 App：${appPath}`);
  if (!fs.existsSync(dmgPath)) failures.push(`找不到 DMG：${dmgPath}`);

  let asarVersion = null;
  let distHtmlMatch = false;
  if (fs.existsSync(asarPath)) {
    try {
      const files = asar.listPackage(asarPath);
      const leakedWin = files.filter(entry => /\.(?:exe|dll)$/i.test(entry) || /(?:^|[/\\])electron[/\\]mpv(?:[/\\]|$)/i.test(entry));
      if (leakedWin.length) {
        failures.push(`app.asar 夾帶 Windows 專用檔：${leakedWin.slice(0, 5).join(', ')}`);
      }
      const asarPkg = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
      asarVersion = asarPkg.version;
      if (asarVersion !== version) {
        failures.push(`app.asar 版號為 ${asarVersion}，預期 ${version}`);
      }
      for (const reqShared of ['shared/performance-profile.cjs', 'shared/audio-groups.cjs', 'shared/preview-proxy.cjs']) {
        try {
          const buf = asar.extractFile(asarPath, reqShared);
          if (!buf || !buf.length) failures.push(`app.asar 缺少 ${reqShared}`);
        } catch {
          failures.push(`app.asar 缺少 ${reqShared}`);
        }
      }
      const repoHtmlPath = path.join(repositoryRoot, 'dist', 'index.html');
      if (fs.existsSync(repoHtmlPath)) {
        const asarHtml = asar.extractFile(asarPath, 'dist/index.html');
        distHtmlMatch = sha256Buffer(asarHtml) === sha256File(repoHtmlPath);
        if (!distHtmlMatch) failures.push('app.asar 內的 dist/index.html 與目前建置雜湊不一致');
      }
      if (files.some(entry => String(entry).replace(/\\/g, '/') === 'electron/main.js')) {
        failures.push(...verifyAsarModuleClosure(asar, asarPath));
      }
    } catch (error) {
      failures.push(`無法讀取 app.asar：${error?.message || error}`);
    }
  } else {
    failures.push(`找不到 app.asar：${asarPath}`);
  }

  for (const noticePath of [
    path.join(cardVisionDir, 'THIRD_PARTY_NOTICES.txt'),
    path.join(cardVisionDir, 'RUST_STANDARD_LIBRARY_NOTICES.html'),
    path.join(frameOcrDir, 'THIRD_PARTY_NOTICES.txt'),
  ]) {
    if (!fs.existsSync(noticePath)) failures.push(`缺少必要授權聲明檔：${path.relative(appPath, noticePath)}`);
  }

  const paddleDir = path.join(frameOcrDir, 'paddle');
  if (!fs.existsSync(paddleDir)) {
    failures.push(`缺少 PP-OCRv5 模型目錄：${path.relative(appPath, paddleDir)}`);
  } else {
    const paddleFiles = fs.readdirSync(paddleDir);
    const onnxFiles = paddleFiles.filter(name => name.endsWith('.onnx'));
    const dictFiles = paddleFiles.filter(name => name.endsWith('characters.json'));
    if (onnxFiles.length === 0) failures.push('PP-OCRv5 模型目錄內沒有任何 .onnx 模型檔');
    if (dictFiles.length === 0) failures.push('PP-OCRv5 模型目錄內沒有任何 characters.json 字典檔');
    for (const file of [...onnxFiles, ...dictFiles]) {
      const full = path.join(paddleDir, file);
      if (fs.statSync(full).size <= 0) failures.push(`PP-OCRv5 資源檔大小為 0：${file}`);
    }
  }

  const bundledFontDir = path.join(appPath, 'Contents', 'Resources', 'font');
  if (!fs.existsSync(bundledFontDir) || fs.readdirSync(bundledFontDir).length === 0) {
    failures.push(`缺少內建字型資源目錄或內容為空：${path.relative(appPath, bundledFontDir)}`);
  }

  const binaries = [
    { label: 'SUB Tool', path: path.join(appPath, 'Contents', 'MacOS', 'SUB Tool') },
    { label: 'ffmpeg', path: path.join(unpackedDir, 'electron', 'ffmpeg', 'darwin-arm64', 'ffmpeg') },
    { label: 'ffprobe', path: path.join(unpackedDir, 'electron', 'ffmpeg', 'darwin-arm64', 'ffprobe') },
    { label: 'subtool-card-vision', path: path.join(cardVisionDir, 'subtool-card-vision') },
  ];

  for (const bin of binaries) {
    if (platform === 'darwin') {
      assertArm64MachO(spawnSync, bin.path, bin.label, failures);
    } else if (!fs.existsSync(bin.path)) {
      failures.push(`缺少必要執行檔：${bin.label} (${bin.path})`);
    }
  }

  let codesignOk = null;
  if (platform === 'darwin' && fs.existsSync(appPath)) {
    const cs = spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { encoding: 'utf8' });
    codesignOk = cs?.status === 0;
    if (!codesignOk) {
      const detail = `${cs?.stdout || ''}\n${cs?.stderr || ''}`.trim();
      failures.push(`codesign 驗證失敗（Apple Silicon 至少須具備 ad-hoc 或 Developer ID 完整簽章）：${detail || '(無輸出)'}`);
    }
  }

  const artifacts = {};
  if (fs.existsSync(dmgPath)) {
    const stat = fs.statSync(dmgPath);
    if (stat.size <= 0) failures.push(`${path.basename(dmgPath)} 檔案大小為 0`);
    artifacts.dmg = {
      path: dmgPath,
      name: path.basename(dmgPath),
      size: stat.size,
      sha256: sha256File(dmgPath),
    };
  }

  const uploadCommand = `gh release upload "v${version}" "release/SUB Tool-${version}-mac-arm64.dmg"`;

  return {
    ok: failures.length === 0,
    version,
    asarVersion,
    distHtmlMatch,
    codesignOk,
    artifacts,
    uploadCommand,
    failures,
  };
}

function main() {
  const result = verifyMacosBundle();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    console.error(`\nMac 封裝驗證失敗（共 ${result.failures.length} 項）：\n- ${result.failures.join('\n- ')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nApple Silicon 封裝驗證通過！可執行以下命令附加至既有 GitHub Release（不覆蓋 Windows 安裝檔）：\n${result.uploadCommand}`);
}

if (require.main === module) main();

module.exports = { verifyMacosBundle, createBuiltInAsarReader, verifyAsarModuleClosure };
