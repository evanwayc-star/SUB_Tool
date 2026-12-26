'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DIALOG_HELPER_FLAG = '--subtool-native-file-dialog';
const RESULT_PREFIX = '__SUBTOOL_DLG_JSON__:';

function readCliSwitch(prefix) {
  const hit = process.argv.find(arg => typeof arg === 'string' && arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Windows Shell 的 IFileOpenDialog／IFileSaveDialog 在開啟 NAS UNC 路徑（如 \\Storage\...）
 * 並於背景列舉期間按「取消」時，會鎖死同行程內的 Chromium SelectFileDialogWin COM STA 執行緒，
 * 造成後續所有 showOpenDialog 呼叫永久卡在視窗建立前，除非關閉整個應用程式重開。
 *
 * 解決方案：於 Windows 將原生選檔／存檔對話框放到獨立短生命週期 Electron 子行程執行；
 * 對話框一返回即透過 stdout 與結果檔同步送回父行程（不必等 Shell DLL_PROCESS_DETACH 拆卸），
 * 父行程立即釋放鎖定，子行程則在背景強制結束回收。
 */
function runNativeFileDialogChildMode({ app, BrowserWindow, dialog }) {
  if (!process.argv.includes(DIALOG_HELPER_FLAG)) return false;

  const reqPath = readCliSwitch('--subtool-dialog-req=');
  const resPath = readCliSwitch('--subtool-dialog-res=');
  const parentPid = Number(readCliSwitch('--subtool-parent-pid=') || 0);

  const emitAndExit = (payload, code) => {
    const serialized = JSON.stringify(payload);
    try {
      if (resPath) {
        const tmp = `${resPath}.tmp`;
        fs.writeFileSync(tmp, serialized, 'utf8');
        fs.renameSync(tmp, resPath);
      }
    } catch (_) {}
    try {
      process.stdout.write(`${RESULT_PREFIX}${serialized}\n`, () => {
        try { process.kill(process.pid); } catch (_) { app.exit(code); }
      });
      setTimeout(() => {
        try { process.kill(process.pid); } catch (_) { app.exit(code); }
      }, 80).unref?.();
    } catch (_) {
      try { process.kill(process.pid); } catch (__) { app.exit(code); }
    }
  };

  if (parentPid > 0) {
    const watchdog = setInterval(() => {
      if (!isPidAlive(parentPid)) {
        try { process.kill(process.pid); } catch (_) { app.exit(1); }
      }
    }, 1000);
    watchdog.unref?.();
  }

  app.whenReady().then(async () => {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
    } catch (err) {
      emitAndExit({ ok: false, error: String(err?.message || err) }, 1);
      return;
    }

    const bounds = payload?.bounds || null;
    const anchorX = Number.isFinite(bounds?.x) && Number.isFinite(bounds?.width)
      ? Math.round(bounds.x + Math.max(0, (bounds.width - 20) / 2))
      : 240;
    const anchorY = Number.isFinite(bounds?.y)
      ? Math.round(bounds.y + 80)
      : 160;

    let anchor = null;
    try {
      anchor = new BrowserWindow({
        x: anchorX,
        y: anchorY,
        width: 1,
        height: 1,
        frame: false,
        opacity: 0,
        skipTaskbar: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        alwaysOnTop: true,
        focusable: true,
        show: true,
      });
      anchor.setMenu(null);
      anchor.focus();

      const opts = payload?.options && typeof payload.options === 'object' ? payload.options : {};
      const result = payload?.mode === 'save'
        ? await dialog.showSaveDialog(anchor, opts)
        : await dialog.showOpenDialog(anchor, opts);

      emitAndExit({ ok: true, result }, 0);
    } catch (err) {
      emitAndExit({ ok: false, error: String(err?.message || err) }, 1);
    }
  }).catch(err => emitAndExit({ ok: false, error: String(err?.message || err) }, 1));

  return true;
}

function createNativeFileDialogRunner({
  app,
  dialog,
  tempRoot,
  platform = process.platform,
  spawnImpl = spawn,
} = {}) {
  const initialShowOpenDialog = dialog?.showOpenDialog;
  const initialShowSaveDialog = dialog?.showSaveDialog;
  const activeChildren = new Map();
  let disposing = false;
  let prunedStaleDirs = false;

  function pruneStaleHelperDirs(baseTmp) {
    if (prunedStaleDirs) return;
    prunedStaleDirs = true;
    try {
      const cutoff = Date.now() - 10 * 60 * 1000;
      for (const entry of fs.readdirSync(baseTmp, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('dlg-helper-')) continue;
        const full = path.join(baseTmp, entry.name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        } catch (_) {}
      }
    } catch (_) {}
  }

  function shouldUseInProcess(mode) {
    if (platform !== 'win32') return true;
    // 若診斷腳本（如 measure-dialog-stall.js）或測試替換了 dialog.showOpenDialog，沿用其攔截器
    if (mode === 'save') return dialog?.showSaveDialog !== initialShowSaveDialog;
    return dialog?.showOpenDialog !== initialShowOpenDialog;
  }

  function ownerBounds(owner) {
    if (!owner || typeof owner.isDestroyed !== 'function' || owner.isDestroyed()) return null;
    try {
      return typeof owner.getBounds === 'function' ? owner.getBounds() : null;
    } catch (_) {
      return null;
    }
  }

  async function runIsolated(mode, owner, options) {
    if (shouldUseInProcess(mode)) {
      if (mode === 'save') {
        return owner ? dialog.showSaveDialog(owner, options) : dialog.showSaveDialog(options);
      }
      return owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options);
    }

    const baseTmp = (typeof tempRoot === 'function' ? tempRoot() : tempRoot) || os.tmpdir();
    pruneStaleHelperDirs(baseTmp);
    const workDir = fs.mkdtempSync(path.join(baseTmp, 'dlg-helper-'));
    const profileDir = path.join(workDir, 'profile');
    const reqPath = path.join(workDir, 'req.json');
    const resPath = path.join(workDir, 'res.json');

    fs.writeFileSync(reqPath, JSON.stringify({
      mode,
      options: options || {},
      bounds: ownerBounds(owner),
    }), 'utf8');

    const cliArgs = [
      ...(app?.isPackaged ? [] : [app.getAppPath()]),
      DIALOG_HELPER_FLAG,
      `--subtool-dialog-req=${reqPath}`,
      `--subtool-dialog-res=${resPath}`,
      `--subtool-parent-pid=${process.pid}`,
      '--no-sandbox',
      '--disable-gpu',
      `--user-data-dir=${profileDir}`,
    ];

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    return new Promise((resolve, reject) => {
      let stdoutBuf = '';
      let stderr = '';
      let settled = false;
      let killTimer = null;
      let cleanupTimer = null;
      let workDirCleaned = false;
      let resolveClosed = null;
      const closedPromise = new Promise(done => { resolveClosed = done; });

      const child = spawnImpl(process.execPath, cliArgs, {
        windowsHide: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });

      const removeWorkDirSync = () => {
        clearTimeout(killTimer);
        clearTimeout(cleanupTimer);
        if (workDirCleaned) return;
        workDirCleaned = true;
        try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch (_) {}
      };

      activeChildren.set(child, { workDir, closedPromise, removeWorkDirSync });

      const cleanupWorkDir = () => {
        clearTimeout(killTimer);
        if (disposing) {
          removeWorkDirSync();
          return;
        }
        cleanupTimer = setTimeout(() => {
          removeWorkDirSync();
        }, 150);
        cleanupTimer.unref?.();
      };

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        // 若子行程在送出結果後因 Windows Shell DLL 拆卸卡住，1.5 秒後強制終止以釋放暫存目錄
        killTimer = setTimeout(() => {
          try { if (!child.killed) child.kill('SIGKILL'); } catch (_) {}
        }, 1500);
        killTimer.unref?.();
        if (err) reject(err);
        else resolve(value);
      };

      const tryConsumeLine = line => {
        const idx = line.indexOf(RESULT_PREFIX);
        if (idx < 0) return false;
        try {
          const parsed = JSON.parse(line.slice(idx + RESULT_PREFIX.length));
          if (parsed && parsed.ok && parsed.result) {
            finish(null, parsed.result);
            return true;
          }
          if (parsed && parsed.ok === false) {
            finish(new Error(parsed.error || '選檔子行程執行失敗'));
            return true;
          }
        } catch (_) {}
        return false;
      };

      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on?.('data', chunk => {
        stdoutBuf += chunk;
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (tryConsumeLine(line)) return;
        }
      });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on?.('data', chunk => { stderr += chunk; });
      child.on('error', err => {
        finish(err);
        if (!child.pid) {
          activeChildren.delete(child);
          removeWorkDirSync();
          resolveClosed();
        } else {
          cleanupWorkDir();
        }
      });
      child.on('close', code => {
        activeChildren.delete(child);
        if (!settled) {
          if (stdoutBuf.trim()) tryConsumeLine(stdoutBuf.trim());
        }
        if (!settled) {
          try {
            if (fs.existsSync(resPath)) {
              const parsed = JSON.parse(fs.readFileSync(resPath, 'utf8'));
              if (parsed && parsed.ok && parsed.result) {
                finish(null, parsed.result);
                cleanupWorkDir();
                resolveClosed();
                return;
              }
              if (parsed && parsed.ok === false) {
                finish(new Error(parsed.error || '選檔子行程執行失敗'));
                cleanupWorkDir();
                resolveClosed();
                return;
              }
            }
          } catch (_) {}

          if (code === 0) {
            finish(null, mode === 'save' ? { canceled: true, filePath: '' } : { canceled: true, filePaths: [] });
          } else {
            finish(new Error(`選檔子行程異常結束 (code=${code})${stderr ? ': ' + stderr.trim().slice(0, 200) : ''}`));
          }
        }
        cleanupWorkDir();
        resolveClosed();
      });
    });
  }

  async function dispose() {
    disposing = true;
    try {
      const entries = [...activeChildren.entries()];
      const waits = [];
      for (const [child, entry] of entries) {
        if (child && !child.killed && child.exitCode == null && child.signalCode == null) {
          try { child.kill('SIGKILL'); } catch (_) {}
        }
        waits.push(entry.closedPromise);
      }
      if (waits.length > 0) {
        let timer;
        try {
          await Promise.race([
            Promise.allSettled(waits),
            new Promise(resolve => {
              timer = setTimeout(resolve, 2500);
              timer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      for (const [child, entry] of entries) {
        activeChildren.delete(child);
        entry.removeWorkDirSync();
      }
    } finally {
      disposing = false;
    }
  }

  return {
    showOpenDialog: (owner, options) => runIsolated('open', owner, options),
    showSaveDialog: (owner, options) => runIsolated('save', owner, options),
    dispose,
  };
}

module.exports = {
  DIALOG_HELPER_FLAG,
  runNativeFileDialogChildMode,
  createNativeFileDialogRunner,
};
