import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

function collectTestFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectTestFiles(absolute);
    return entry.name.endsWith('.test.js') ? [absolute] : [];
  });
}

function isWindowsTestFile(file) {
  const headLines = readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/, 4)
    .map(line => line.trim());
  return headLines.includes('// @subtool-ci windows');
}

// Local Vitest and CI must classify the same files. Desktop/native tests share
// OS focus, visible painting and native resources even with separate profiles.
export function windowsTestFiles(root) {
  return collectTestFiles(path.join(root, 'tests'))
    .filter(isWindowsTestFile)
    .map(file => path.relative(root, file).replaceAll('\\', '/'))
    .sort();
}
