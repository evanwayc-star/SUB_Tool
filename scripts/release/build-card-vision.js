'use strict';

// Build the host's headless VLM engine. Requires the Rust 2024 toolchain and a native linker.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { generateCardVisionNotices } = require('./card-vision-notices');

if (!['win32-x64', 'darwin-arm64'].includes(`${process.platform}-${process.arch}`)) {
  throw new Error('畫面文字辨識引擎須在 Windows x64 或 Apple Silicon 主機原生建置');
}
const root = path.resolve(__dirname, '..', '..', 'electron', 'card-vision');
const target = process.platform === 'win32' ? 'x86_64-pc-windows-msvc' : 'aarch64-apple-darwin';
const name = `subtool-card-vision${process.platform === 'win32' ? '.exe' : ''}`;
const output = path.join(root, 'bin', `${process.platform}-${process.arch}`);

function newestSourceMtimeMs(dir) {
  let latest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, newestSourceMtimeMs(full));
    } else if (entry.isFile()) {
      latest = Math.max(latest, fs.statSync(full).mtimeMs);
    }
  }
  return latest;
}

function hasFreshPrebuiltArtifacts() {
  const required = [name, 'THIRD_PARTY_NOTICES.txt', 'RUST_STANDARD_LIBRARY_NOTICES.html'];
  for (const file of required) {
    const full = path.join(output, file);
    if (!fs.existsSync(full) || fs.statSync(full).size <= 0) return false;
  }
  const binMtime = fs.statSync(path.join(output, name)).mtimeMs;
  const manifestMtime = Math.max(
    fs.statSync(path.join(root, 'Cargo.toml')).mtimeMs,
    fs.statSync(path.join(root, 'Cargo.lock')).mtimeMs,
    newestSourceMtimeMs(path.join(root, 'src')),
  );
  if (manifestMtime > binMtime) return false;
  const gitCheck = spawnSync('git', ['status', '--porcelain', '--', path.join(root, 'Cargo.toml'), path.join(root, 'Cargo.lock'), path.join(root, 'src')], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  });
  if (gitCheck.status === 0 && String(gitCheck.stdout || '').trim().length > 0) return false;
  return true;
}

// Metadata also resolves build dependencies. Fetch the locked target graph so
// notices can be generated offline even on a fresh CI or Mac machine.
const fetched = spawnSync('cargo', ['fetch', '--locked', '--target', target, '--manifest-path', path.join(root, 'Cargo.toml')], {
  cwd: root, stdio: 'inherit', windowsHide: true,
});
if (fetched.error) {
  if (fetched.error.code === 'ENOENT' && hasFreshPrebuiltArtifacts()) {
    console.log(`畫面文字辨識引擎（沿用未變更之最新預編譯執行檔）：${path.join(output, name)}`);
    process.exit(0);
  }
  throw fetched.error;
}
if (fetched.status !== 0) process.exit(fetched.status || 1);
const result = spawnSync('cargo', ['build', '--release', '--locked', '--manifest-path', path.join(root, 'Cargo.toml')], {
  cwd: root, stdio: 'inherit', windowsHide: true,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status || 1);
generateCardVisionNotices({ root, output, target });
fs.copyFileSync(path.join(root, 'target', 'release', name), path.join(output, name));
if (process.platform !== 'win32') fs.chmodSync(path.join(output, name), 0o755);
console.log(`畫面文字辨識引擎：${path.join(output, name)}`);
