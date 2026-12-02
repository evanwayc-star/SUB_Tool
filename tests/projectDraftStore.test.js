import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeUTF16LE } from '../shared/text-encoding.cjs';

const require = createRequire(import.meta.url);
const { createProjectDraftStore, validDraftId } = require('../electron/project-draft-store.js');

function makeProjectPayload(projectObj) {
  const bytes = encodeUTF16LE(JSON.stringify(projectObj));
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

describe('electron/project-draft-store 桌面未存檔草稿磁碟倉儲與零信任邊界', () => {
  let tmpDirs = [];

  const createTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-draft-test-'));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tmpDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
    tmpDirs = [];
  });

  it('驗證草稿 ID 格式並阻擋路徑穿越字元', () => {
    expect(validDraftId('draft_abc-123')).toBe(true);
    expect(validDraftId('')).toBe(false);
    expect(validDraftId('../escape')).toBe(false);
    expect(validDraftId('a/b')).toBe(false);
    expect(validDraftId('a\\b')).toBe(false);
  });

  it('儲存已授權媒體之草稿、列出摘要、還原時重新授予媒體唯讀權限且保留 path:null，並自動淘汰超額舊草稿', async () => {
    const draftDir = createTempDir();
    const readable = new Set(['D:/Movies/feature.mov']);
    const grantedOnRestore = new Set();

    const store = createProjectDraftStore({
      getDraftDir: () => draftDir,
      canReadMedia: p => readable.has(p),
      grantMediaFile: p => grantedOnRestore.add(p),
      maxDrafts: 2,
    });

    const p1 = makeProjectPayload({
      app: 'SUB Tool',
      version: 3,
      media: { path: 'D:/Movies/feature.mov', name: 'feature.mov' },
      tracks: [{ name: '軌道 1', visible: true, locked: false }],
      cues: [{ id: 'c1', start: 1, end: 3, text: '第一句', track: 1, timed: true }],
      clips: [{ id: 'v1', path: 'D:/Movies/feature.mov', name: 'feature.mov', in: 0, out: 120, offset: 0 }],
      notes: [{ id: 'n1', time: 5, text: '檢查點' }],
      sceneCuts: [{ path: 'D:/Movies/feature.mov', name: 'feature.mov', cuts: [{ t: 12.5, s: 0.6 }] }],
    });

    expect(await store.save({
      id: 'draft-1',
      name: 'feature_0101-1200.subtool',
      projectName: 'feature.subtool',
      savedAt: 1000,
      payload: p1,
    })).toBe(true);

    const list1 = await store.list();
    expect(list1).toHaveLength(1);
    expect(list1[0]).toMatchObject({
      id: 'draft-1',
      name: 'feature_0101-1200.subtool',
      projectName: 'feature.subtool',
      cueCount: 1,
      clipCount: 1,
      noteCount: 1,
    });
    expect(list1[0]).not.toHaveProperty('path');

    const opened = await store.open('draft-1');
    expect(opened).toMatchObject({
      id: 'draft-1',
      path: null,
      projectName: 'feature.subtool',
      b64: p1,
    });
    expect(grantedOnRestore.has('D:/Movies/feature.mov')).toBe(true);

    // 寫入第 2、3 筆草稿，驗證 maxDrafts=2 自動淘汰最舊的 draft-1
    const emptyPayload = makeProjectPayload({ app: 'SUB Tool', version: 3, tracks: [], cues: [], clips: [], notes: [] });
    await store.save({ id: 'draft-2', name: 'b.subtool', projectName: 'b.subtool', savedAt: 2000, payload: emptyPayload });
    await store.save({ id: 'draft-3', name: 'c.subtool', projectName: 'c.subtool', savedAt: 3000, payload: emptyPayload });

    const listAfterPrune = await store.list();
    expect(listAfterPrune.map(d => d.id)).toEqual(['draft-3', 'draft-2']);
    expect(await store.open('draft-1')).toBeNull();

    expect(await store.remove('draft-2')).toBe(true);
    expect((await store.list()).map(d => d.id)).toEqual(['draft-3']);
  });

  it('拒絕包含未授權媒體路徑或損毀內容的草稿（防止藉草稿還原提權）', async () => {
    const draftDir = createTempDir();
    const store = createProjectDraftStore({
      getDraftDir: () => draftDir,
      canReadMedia: () => false,
      grantMediaFile: () => {},
    });

    const spoofed = makeProjectPayload({
      app: 'SUB Tool',
      version: 3,
      media: { path: 'C:/Windows/System32/secret.mp4', name: 'secret.mp4' },
      tracks: [],
      cues: [],
      clips: [],
      notes: [],
    });

    expect(await store.save({
      id: 'spoof-1',
      name: 'spoof.subtool',
      projectName: 'spoof.subtool',
      savedAt: Date.now(),
      payload: spoofed,
    })).toBe(false);
    expect(await store.list()).toEqual([]);
  });
});
