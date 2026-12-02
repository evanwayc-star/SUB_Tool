import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { parse } from 'acorn';
import { describe, expect, it, vi } from 'vitest';

function extractMainDialogHandler(channel) {
  const source = fs.readFileSync(path.resolve('electron/main.js'), 'utf8');
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const statements = ast.body.filter(node =>
    (node.type === 'VariableDeclaration' && node.declarations.some(d => d.id?.name === '_nativeFileDialogBusy'))
    || (node.type === 'ExpressionStatement'
      && node.expression?.callee?.object?.name === 'ipcMain'
      && node.expression.callee.property?.name === 'handle'
      && node.expression.arguments[0]?.value === channel));
  expect(statements.length).toBeGreaterThanOrEqual(2);
  return statements.map(node => source.slice(node.start, node.end)).join('\n');
}

describe('dialog:openMedia 父視窗歸屬與取消後可重複開啟', () => {
  it('取消關閉選取視窗後歸還主視窗焦點、釋放鎖定，且可連續再次開啟', async () => {
    const code = extractMainDialogHandler('dialog:openMedia');
    const handlers = new Map();
    const ownerWin = {
      isDestroyed: vi.fn(() => false),
      focus: vi.fn(),
    };
    const showOpenDialog = vi.fn()
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockResolvedValueOnce({ canceled: false, filePaths: ['D:/Films/sample.mov'] });
    const granted = [];
    vm.runInNewContext(code, {
      path,
      BrowserWindow: { fromWebContents: () => ownerWin },
      mainWin: ownerWin,
      dialog: { showOpenDialog },
      lastDir: () => 'D:/Films',
      rememberDir: vi.fn(),
      fileAuthority: {
        grantTrustedFile: p => granted.push(p),
        grantScreenshotDirectory: vi.fn(),
      },
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    });

    const openMedia = handlers.get('dialog:openMedia');
    // 第一次開啟並按取消
    await expect(openMedia({ sender: {} })).resolves.toBeNull();
    expect(showOpenDialog).toHaveBeenCalledTimes(1);
    expect(showOpenDialog.mock.calls[0][0]).toBe(ownerWin);
    expect(ownerWin.focus).toHaveBeenCalledTimes(1);

    // 取消後立即第二次開啟並選取檔案
    await expect(openMedia({ sender: {} })).resolves.toBe('D:/Films/sample.mov');
    expect(showOpenDialog).toHaveBeenCalledTimes(2);
    expect(showOpenDialog.mock.calls[1][0]).toBe(ownerWin);
    expect(ownerWin.focus).toHaveBeenCalledTimes(2);
    expect(granted).toEqual(['D:/Films/sample.mov']);
  });

  it('選檔視窗開啟中防止重入，前一次結束後立即恢復可開啟', async () => {
    const code = extractMainDialogHandler('dialog:openMedia');
    const handlers = new Map();
    let resolveFirst;
    const showOpenDialog = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ canceled: true, filePaths: [] });
    const ownerWin = { isDestroyed: () => false, focus: vi.fn() };
    vm.runInNewContext(code, {
      path,
      BrowserWindow: { fromWebContents: () => ownerWin },
      mainWin: ownerWin,
      dialog: { showOpenDialog },
      lastDir: () => undefined,
      rememberDir: vi.fn(),
      fileAuthority: { grantTrustedFile: vi.fn(), grantScreenshotDirectory: vi.fn() },
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    });

    const openMedia = handlers.get('dialog:openMedia');
    const first = openMedia({ sender: {} });
    // 開啟期間連點第二次不應重入堆疊原生對話框
    await expect(openMedia({ sender: {} })).resolves.toBeNull();
    expect(showOpenDialog).toHaveBeenCalledTimes(1);

    resolveFirst({ canceled: true, filePaths: [] });
    await expect(first).resolves.toBeNull();

    // 結束後可立即重開
    await expect(openMedia({ sender: {} })).resolves.toBeNull();
    expect(showOpenDialog).toHaveBeenCalledTimes(2);
  });
});
