const fs = require('node:fs');
const path = require('node:path');

function resolveBundledOrStatic(bundledPath, staticModule) {
  if (fs.existsSync(bundledPath)) return bundledPath;
  try {
    const resolved = require(staticModule);
    const candidate = typeof resolved === 'string' ? resolved : resolved?.path;
    if (candidate && fs.existsSync(candidate)) return candidate;
  } catch (_) {}
  return bundledPath;
}

/* CI stores each verified tool outside the checkout. Keep their paths independent;
   local runs without overrides can still use the packaged binaries or devDependencies fallbacks. */
function nativeTestTools({ env = process.env, root = path.resolve(__dirname, '../..') } = {}) {
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const bundledDir = process.platform === 'darwin'
    ? path.join(root, 'electron', 'ffmpeg', 'darwin-arm64')
    : path.join(root, 'electron', 'ffmpeg');
  return {
    ffmpeg: env.FFMPEG_PATH || resolveBundledOrStatic(path.join(bundledDir, 'ffmpeg' + exeSuffix), 'ffmpeg-static'),
    ffprobe: env.FFPROBE_PATH || resolveBundledOrStatic(path.join(bundledDir, 'ffprobe' + exeSuffix), '@derhuerst/ffprobe-static'),
  };
}

module.exports = { nativeTestTools };
