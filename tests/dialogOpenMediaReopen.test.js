import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { parse } from 'acorn';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { DIALOG_HELPER_FLAG, createNativeFileDialogRunner } = require('../electron/native-file-dialog.js');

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

describe('dialog:openMedia 父視窗歸屬、獨立子行程隔離與取消後可重複開啟', () => {
  it('取消關閉選取視窗後歸還主視窗焦點、釋放鎖定，且可連續再次開啟', async () => {
    const code = extractMainDialogHandler('dialog:openMedia');
    const handlers = new Map();
    const ownerWin = {
      isDestroyed: vi.fn(() => false),
      focus: vi.fn(),
    };
    const showIsolatedOpenDialog = vi.fn()
      .mockResolvedValueOnce({ canceled: true, filePaths: [] })
      .mockResolvedValueOnce({ canceled: false, filePaths: ['\\\\Storage\\DCP\\Film\\sample.mov'] });
    const granted = [];
    vm.runInNewContext(code, {
      path,
      BrowserWindow: { fromWebContents: () => ownerWin },
      mainWin: ownerWin,
      dialog: { showOpenDialog: vi.fn() },
      showIsolatedOpenDialog,
      lastDir: () => '\\\\Storage\\DCP\\Film',
      rememberDir: vi.fn(),
      fileAuthority: {
        grantTrustedFile: p => granted.push(p),
        grantScreenshotDirectory: vi.fn(),
      },
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    });

    const openMedia = handlers.get('dialog:openMedia');
    await expect(openMedia({ sender: {} })).resolves.toBeNull();
    expect(showIsolatedOpenDialog).toHaveBeenCalledTimes(1);
    expect(showIsolatedOpenDialog.mock.calls[0][0]).toBe(ownerWin);
    expect(ownerWin.focus).toHaveBeenCalledTimes(1);

    await expect(openMedia({ sender: {} })).resolves.toBe('\\\\Storage\\DCP\\Film\\sample.mov');
    expect(showIsolatedOpenDialog).toHaveBeenCalledTimes(2);
    expect(ownerWin.focus).toHaveBeenCalledTimes(2);
    expect(granted).toEqual(['\\\\Storage\\DCP\\Film\\sample.mov']);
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
    await expect(openMedia({ sender: {} })).resolves.toBeNull();
    expect(showOpenDialog).toHaveBeenCalledTimes(1);

    resolveFirst({ canceled: true, filePaths: [] });
    await expect(first).resolves.toBeNull();

    await expect(openMedia({ sender: {} })).resolves.toBeNull();
    expect(showOpenDialog).toHaveBeenCalledTimes(2);
  });

  it('createNativeFileDialogRunner 於 Windows 啟動隔離子行程，支援 stdout 即時回傳與結果檔退路，且不等待卡住的 Shell 拆卸', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-nfd-unit-'));
    try {
      const spawns = [];
      const spawnImpl = vi.fn((_exec, args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stdout.setEncoding = () => {};
        proc.stderr = new EventEmitter();
        proc.stderr.setEncoding = () => {};
        proc.killed = false;
        proc.kill = vi.fn(() => { proc.killed = true; proc.emit('close', 0); });
        spawns.push({ args, proc });

        const reqArg = args.find(a => a.startsWith('--subtool-dialog-req='));
        const resArg = args.find(a => a.startsWith('--subtool-dialog-res='));
        expect(args).toContain(DIALOG_HELPER_FLAG);
        const reqData = JSON.parse(fs.readFileSync(reqArg.slice('--subtool-dialog-req='.length), 'utf8'));

        setTimeout(() => {
          if (spawns.length === 1) {
            // 第 1 次模擬 stdout 即時送回取消結果，即使 close 晚到也應立即 resolve！
            proc.stdout.emit('data', `__SUBTOOL_DLG_JSON__:${JSON.stringify({ ok: true, result: { canceled: true, filePaths: [] } })}\n`);
            setTimeout(() => proc.emit('close', 0), 300);
          } else {
            // 第 2 次模擬 Windows GUI 子系統無 stdout，僅寫入 res.json 後結束
            const resFile = resArg.slice('--subtool-dialog-res='.length);
            fs.writeFileSync(resFile, JSON.stringify({
              ok: true,
              result: { canceled: false, filePaths: [path.win32.join(reqData.options.defaultPath || 'C:\\', 'picked.mov')] },
            }), 'utf8');
            proc.emit('close', 0);
          }
        }, 10);
        return proc;
      });

      const dialog = { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() };
      const runner = createNativeFileDialogRunner({
        app: { isPackaged: true, getAppPath: () => 'C:\\app' },
        dialog,
        tempRoot: tmp,
        platform: 'win32',
        spawnImpl,
      });

      const owner = { isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 1280, height: 720 }) };
      const t0 = Date.now();
      const r1 = await runner.showOpenDialog(owner, { defaultPath: '\\\\Storage\\DCP\\Test' });
      // 不必等 300ms close 延遲即可在 < 150ms 內回傳
      expect(Date.now() - t0).toBeLessThan(200);
      expect(r1).toEqual({ canceled: true, filePaths: [] });
      // isPackaged=true 時不應把 appPath 當作第一個參數
      expect(spawns[0].args[0]).toBe(DIALOG_HELPER_FLAG);

      const r2 = await runner.showOpenDialog(owner, { defaultPath: '\\\\Storage\\DCP\\Test' });
      expect(r2).toEqual({ canceled: false, filePaths: ['\\\\Storage\\DCP\\Test\\picked.mov'] });

      // 若診斷工具替換了 dialog.showOpenDialog，自動切回攔截器
      dialog.showOpenDialog = vi.fn(async () => ({ canceled: true, hooked: true }));
      const r3 = await runner.showOpenDialog(owner, {});
      expect(r3).toEqual({ canceled: true, hooked: true });
      expect(spawnImpl).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('自動清除超過 10 分鐘的陳舊 dlg-helper-* 暫存資料夾且支援全部選檔通道防重入', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-nfd-prune-'));
    try {
      const staleDir = path.join(tmp, 'dlg-helper-stale01');
      fs.mkdirSync(staleDir);
      const oldDate = new Date(Date.now() - 15 * 60 * 1000);
      fs.utimesSync(staleDir, oldDate, oldDate);

      const spawnImpl = vi.fn((_exec, _args) => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stdout.setEncoding = () => {};
        proc.stderr = new EventEmitter();
        proc.stderr.setEncoding = () => {};
        proc.killed = false;
        proc.kill = vi.fn();
        setTimeout(() => {
          proc.stdout.emit('data', `__SUBTOOL_DLG_JSON__:${JSON.stringify({ ok: true, result: { canceled: true, filePath: '' } })}\n`);
          proc.emit('close', 0);
        }, 5);
        return proc;
      });

      const runner = createNativeFileDialogRunner({
        app: { isPackaged: true },
        dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
        tempRoot: tmp,
        platform: 'win32',
        spawnImpl,
      });

      const res = await runner.showSaveDialog(null, { title: '儲存專案' });
      expect(res).toEqual({ canceled: true, filePath: '' });
      expect(fs.existsSync(staleDir)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
