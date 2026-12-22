'use strict';

/**
 * SUB Tool — PP-OCRv5 Server 高精度本機模型按需下載與驗證管理員
 * --------------------------------------------------------------
 * 僅從官方 PaddlePaddle HuggingFace 鎖定版本（pinned commit）下載
 * PP-OCRv5_server_det_onnx 與 PP-OCRv5_server_rec_onnx，
 * 透過串流 SHA-256 逐位元核對後再原子更名落盤，確保不膨脹主安裝檔且絕無殘檔損毀。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const PADDLE_SERVER_MODELS = Object.freeze({
  'server-detector.onnx': Object.freeze({
    label: 'PP-OCRv5 Server 文字偵測 (Det.)',
    repo: 'PaddlePaddle/PP-OCRv5_server_det_onnx',
    revision: 'dcf248c4dcc064c6d030db241255f9e8fbc6733a',
    file: 'inference.onnx',
    size: 88116791,
    sha256: '10803475a591f7dc623e24670fb5752ec94d39a1f8cf069aac1b6f0ce19cfc85',
  }),
  'server-recognizer.onnx': Object.freeze({
    label: 'PP-OCRv5 Server 文字辨識 (Rec.)',
    repo: 'PaddlePaddle/PP-OCRv5_server_rec_onnx',
    revision: 'b70df217f4fd99d14f970bad092cebe7d74cc4d1',
    file: 'inference.onnx',
    size: 84503027,
    sha256: 'd9dc333c9c7b042c6dffb8e33d72b6f65c9c1d463d0a3c2f78174fea55e94752',
  }),
});

const TOTAL_SERVER_MODEL_BYTES = Object.values(PADDLE_SERVER_MODELS).reduce((sum, m) => sum + m.size, 0);

function modelDownloadUrl(entry) {
  return `https://huggingface.co/${entry.repo}/resolve/${entry.revision}/${entry.file}`;
}

function createPaddleServerManager({ dir, requestFn = fetch, onBroadcastProgress, models = PADDLE_SERVER_MODELS } = {}) {
  const resolveDir = () => (typeof dir === 'function' ? dir() : dir);
  const totalModelBytes = Object.values(models).reduce((sum, m) => sum + m.size, 0);
  let activeDownload = null;
  let activeAbort = null;
  let currentBytes = 0;

  function filePresent(targetPath, expectedSize) {
    try {
      const stat = fs.statSync(targetPath);
      return stat.isFile() && stat.size === expectedSize;
    } catch {
      return false;
    }
  }

  function getStatus() {
    const baseDir = resolveDir();
    let readyBytes = 0;
    const files = Object.entries(models).map(([name, entry]) => {
      const present = Boolean(baseDir && filePresent(path.join(baseDir, name), entry.size));
      if (present) readyBytes += entry.size;
      return { name, label: entry.label, size: entry.size, ready: present };
    });
    const ready = files.every(f => f.ready);
    const downloading = Boolean(activeDownload);
    return {
      ready,
      downloading,
      totalBytes: totalModelBytes,
      downloadedBytes: ready ? totalModelBytes : (downloading ? currentBytes : readyBytes),
      dir: baseDir || '',
      files,
    };
  }

  function isReady() {
    return getStatus().ready;
  }

  async function downloadOneFile(baseDir, name, entry, baseOffset, emitProgress, signal) {
    const destination = path.join(baseDir, name);
    if (filePresent(destination, entry.size)) {
      currentBytes = baseOffset + entry.size;
      emitProgress({
        downloading: true,
        file: name,
        label: entry.label,
        downloadedBytes: currentBytes,
        totalBytes: totalModelBytes,
        percent: Math.min(1, currentBytes / totalModelBytes),
      });
      return;
    }
    await fsp.mkdir(baseDir, { recursive: true });
    const tmpPath = `${destination}.tmp.${process.pid}.${Date.now()}`;
    const url = modelDownloadUrl(entry);
    const response = await requestFn(url, { method: 'GET', redirect: 'follow', signal });
    if (!response.ok) {
      throw new Error(`下載 ${entry.label} 失敗（HTTP ${response.status}）`);
    }
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(tmpPath);
    let received = 0;
    let lastEmitAt = 0;
    try {
      const reader = response.body?.getReader?.();
      if (reader) {
        for (;;) {
          if (signal?.aborted) throw new Error('已取消下載 PP-OCRv5 Server 模型');
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          received += buf.length;
          if (received > entry.size + 1024) {
            throw new Error(`下載檔案 ${name} 大小超出預期`);
          }
          hash.update(buf);
          if (!out.write(buf)) {
            await new Promise((resolve, reject) => {
              out.once('drain', resolve);
              out.once('error', reject);
            });
          }
          currentBytes = baseOffset + received;
          const now = Date.now();
          if (now - lastEmitAt >= 120) {
            lastEmitAt = now;
            emitProgress({
              downloading: true,
              file: name,
              label: entry.label,
              downloadedBytes: currentBytes,
              totalBytes: totalModelBytes,
              percent: Math.min(0.999, currentBytes / totalModelBytes),
            });
          }
        }
      } else {
        const arrayBuf = await response.arrayBuffer();
        const buf = Buffer.from(arrayBuf);
        received = buf.length;
        hash.update(buf);
        out.write(buf);
        currentBytes = baseOffset + received;
      }
      await new Promise((resolve, reject) => {
        out.end(err => (err ? reject(err) : resolve()));
      });
      if (received !== entry.size) {
        throw new Error(`下載檔案 ${name} 長度不符（預期 ${entry.size}，實際 ${received}）`);
      }
      const actualSha = hash.digest('hex');
      if (actualSha !== entry.sha256) {
        throw new Error(`下載檔案 ${name} SHA-256 校驗失敗，已自動捨棄`);
      }
      await fsp.rename(tmpPath, destination);
      currentBytes = baseOffset + entry.size;
      emitProgress({
        downloading: true,
        file: name,
        label: entry.label,
        downloadedBytes: currentBytes,
        totalBytes: totalModelBytes,
        percent: Math.min(1, currentBytes / totalModelBytes),
      });
    } catch (err) {
      try { out.destroy(); } catch (_) {}
      try { await fsp.unlink(tmpPath); } catch (_) {}
      if (signal?.aborted) throw new Error('已取消下載 PP-OCRv5 Server 模型');
      throw err;
    }
  }

  async function ensureDownloaded({ onProgress } = {}) {
    const baseDir = resolveDir();
    if (!baseDir) throw new Error('找不到本機模型儲存目錄');
    if (isReady()) return getStatus();
    if (activeDownload) {
      if (onProgress) activeDownload.listeners.add(onProgress);
      try {
        return await activeDownload.promise;
      } finally {
        if (onProgress) activeDownload?.listeners.delete(onProgress);
      }
    }
    const listeners = new Set(onProgress ? [onProgress] : []);
    const emit = info => {
      onBroadcastProgress?.(info);
      for (const fn of listeners) {
        try { fn(info); } catch (_) {}
      }
    };
    const abortController = new AbortController();
    activeAbort = abortController;
    currentBytes = 0;
    const promise = (async () => {
      let offset = 0;
      for (const [name, entry] of Object.entries(models)) {
        await downloadOneFile(baseDir, name, entry, offset, emit, abortController.signal);
        offset += entry.size;
      }
      const status = getStatus();
      emit({
        downloading: false,
        ready: status.ready,
        downloadedBytes: status.downloadedBytes,
        totalBytes: status.totalBytes,
        percent: 1,
      });
      return status;
    })().finally(() => {
      activeDownload = null;
      activeAbort = null;
    });
    activeDownload = { promise, listeners };
    return promise;
  }

  function cancelDownload() {
    if (!activeAbort) return false;
    activeAbort.abort();
    return true;
  }

  return {
    PADDLE_SERVER_MODELS: models,
    TOTAL_SERVER_MODEL_BYTES: totalModelBytes,
    resolveDir,
    getStatus,
    isReady,
    ensureDownloaded,
    cancelDownload,
  };
}

module.exports = {
  PADDLE_SERVER_MODELS,
  TOTAL_SERVER_MODEL_BYTES,
  modelDownloadUrl,
  createPaddleServerManager,
};
