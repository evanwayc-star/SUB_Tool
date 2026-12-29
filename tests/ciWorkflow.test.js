import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { download: downloadDiscTool } = require('../scripts/release/prepare-windows-disc-tools.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WINDOWS_MARKER = '// @subtool-ci windows';

function isWindowsTest(source) {
  return source.split(/\r?\n/, 1)[0] === WINDOWS_MARKER;
}

function testFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return testFiles(absolute);
    return entry.name.endsWith('.test.js') ? [absolute] : [];
  });
}

describe('GitHub Actions 平台分流', () => {
  it('Ubuntu 與 Windows 使用不同測試群組，避免桌面測試在 Linux 假失敗', () => {
    const workflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

    expect(workflow).toContain('runs-on: ubuntu-latest');
    expect(workflow).toContain('runs-on: windows-latest');
    expect(workflow).toContain('npm run test:ci:portable');
    expect(workflow).toContain('npm run test:ci:windows');
    expect(workflow.split(/\r?\n/).filter(line => /^\s*- run: npm test(?:\s|$)/.test(line))).toEqual([]);
    expect(workflow).not.toContain('actions/checkout@v4');
    expect(workflow).not.toContain('actions/setup-node@v4');
    expect(workflow).not.toContain('actions/cache@v4');
    expect(pkg.scripts['test:ci:portable']).toBe('node scripts/ci/run-test-group.mjs portable');
    expect(pkg.scripts['test:ci:windows']).toBe('node scripts/ci/run-test-group.mjs windows');

    const runner = readFileSync(path.join(ROOT, 'scripts', 'ci', 'run-test-group.mjs'), 'utf8');
    expect(runner).toContain('testEnv.FFMPEG_PATH ||=');
    expect(runner).toContain('testEnv.FFPROBE_PATH ||=');
    expect(workflow).toContain('2026-01-22-git-4561fc5e48-full_build.7z');
    expect(workflow).toContain('Get-FileHash -LiteralPath $archive -Algorithm SHA256');

    const windowsJob = workflow.slice(workflow.indexOf('  windows-desktop:'));
    expect(windowsJob.indexOf('npm run build')).toBeGreaterThan(-1);
    expect(windowsJob.indexOf('npm run build')).toBeLessThan(windowsJob.indexOf('npm run test:ci:windows'));
  });

  it('所有直接啟動 Electron 或使用 Windows FFmpeg 的測試都明確歸入 Windows 群組', () => {
    const unclassified = testFiles(path.join(ROOT, 'tests'))
      .filter(file => {
        const source = readFileSync(file, 'utf8');
        return /\bspawn(?:Sync)?\s*\(\s*ELECTRON\s*,/.test(source)
          || /\bconst FFMPEG\s*=\s*[^;]*ffmpeg\.exe/.test(source)
          || (/\bnativeTestTools\(/.test(source) && /from ['"]node:child_process['"]/.test(source));
      })
      .filter(file => !isWindowsTest(readFileSync(file, 'utf8')))
      .map(file => path.relative(ROOT, file).replaceAll('\\', '/'));

    expect(unclassified).toEqual([]);
    expect(isWindowsTest(readFileSync(path.join(ROOT, 'tests', 'projectWorkspace.test.js'), 'utf8'))).toBe(true);
  });

  it('真內容測試的 FFmpeg/FFprobe 路徑不繞過 CI 工具入口或從彼此目錄推導', () => {
    const bypasses = testFiles(path.join(ROOT, 'tests')).filter(file => {
      const source = readFileSync(file, 'utf8');
      if (!/from ['"]node:child_process['"]/.test(source)) return false;
      return /\b(?:const|let)\s+(?:FFMPEG|FFPROBE|ffmpeg|ffprobe)\s*=\s*path\.(?:join|resolve)\([^;]*ff(?:mpeg|probe)\.exe/.test(source)
        || /path\.join\(path\.dirname\(FFMPEG\),\s*['"]ffprobe\.exe['"]\)/.test(source);
    }).map(file => path.relative(ROOT, file).replaceAll('\\', '/'));
    expect(bypasses).toEqual([]);
  });

  it('Windows 光碟工具下載遇暫時性 HTTP 503 會自動重試，404 與雜湊不符則立即失敗', async () => {
    const payload = Buffer.from('verified-disc-tool-payload');
    const hash = createHash('sha256').update(payload).digest('hex');

    let calls = 0;
    const bytes = await downloadDiscTool('https://example.invalid/tool.txt', hash, async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503 };
      return { ok: true, status: 200, arrayBuffer: async () => payload };
    }, { maxAttempts: 3, retryDelayMs: 1 });
    expect(calls).toBe(2);
    expect(bytes.equals(payload)).toBe(true);

    let notFoundCalls = 0;
    await expect(downloadDiscTool('https://example.invalid/missing.txt', hash, async () => {
      notFoundCalls += 1;
      return { ok: false, status: 404 };
    }, { maxAttempts: 3, retryDelayMs: 1 })).rejects.toThrow('HTTP 404');
    expect(notFoundCalls).toBe(1);

    let mismatchCalls = 0;
    await expect(downloadDiscTool('https://example.invalid/corrupt.txt', hash, async () => {
      mismatchCalls += 1;
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('corrupt') };
    }, { maxAttempts: 3, retryDelayMs: 1 })).rejects.toThrow('SHA-256 不符');
    expect(mismatchCalls).toBe(1);
  });
});
