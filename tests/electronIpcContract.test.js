import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { parse } from 'acorn';
import { describe, expect, it, vi } from 'vitest';
import { DELIVERY_FRAME_RATES, exactDeliveryFrameRate } from '../shared/delivery-frame-rate.cjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { FileAuthority } = require('../electron/file-authority.js');
const { createIpcGuards } = require('../electron/ipc-guards.js');
const { createFFmpegExecution } = require('../electron/ffmpeg-execution-engine.js');
const { createMediaIntakeRuntime, createMediaIngestCoordinator, createSourceWaveformCoordinator } = require('../electron/media-intake-runtime.js');

function intakeBridge(runtime, coordinator, sender, waveformCoordinator = createSourceWaveformCoordinator(), readable = () => {}) {
  const source = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const channels = ['ffmpeg:ingest', 'ffmpeg:streamIngest', 'ffmpeg:prepareSourceWaveform', 'ffmpeg:cancelIntake', 'ffmpeg:releaseStream', 'ffmpeg:sourceKey'];
  const handlers = new Map();
  const context = { mediaIntakeRuntime: runtime, mediaIngestCoordinator: coordinator, mediaWaveformCoordinator: waveformCoordinator,
    requireReadablePath: readable, TypeError,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) } };
  const selected = ast.body.filter(node => (node.type === 'FunctionDeclaration'
    && ['mediaIntakeOwner', 'mediaIntakeSession'].includes(node.id?.name))
    || (node.type === 'ExpressionStatement' && node.expression?.callee?.object?.name === 'ipcMain'
      && node.expression.callee.property?.name === 'handle' && channels.includes(node.expression.arguments[0]?.value)));
  vm.runInNewContext(selected.map(node => source.slice(node.start, node.end)).join('\n'), context);
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'electron/preload.js'), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld: (name, exposed) => { if (name === 'subtool') api = exposed; } },
      ipcRenderer: { invoke: (channel, ...args) => Promise.resolve().then(() => handlers.get(channel)({ sender }, ...args)), on() {}, send() {} }, webUtils: {} }),
    ArrayBuffer, Uint8Array, Promise, TypeError, RangeError,
  });
  return api;
}

function channelsIn(source, expression) {
  return [...source.matchAll(expression)].map(match => match[1]);
}

function queueBridge(sendSync = vi.fn((channel, value) => exactDeliveryFrameRate(value))) {
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'electron/queue-preload.js'), 'utf8'), {
    require: name => {
      if (name !== 'electron') throw new Error(`sandbox preload cannot require ${name}`);
      return {
        contextBridge: { exposeInMainWorld: (name, exposed) => { if (name === 'queueAPI') api = exposed; } },
        ipcRenderer: { sendSync, invoke: vi.fn(), on() {}, removeAllListeners() {} },
      };
    },
  });
  return { api, sendSync };
}

function queueFrameRateHandler() {
  const source = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  const registration = ast.body.find(node => node.type === 'ExpressionStatement'
    && node.expression.type === 'CallExpression'
    && node.expression.callee.object?.name === 'ipcMain'
    && node.expression.callee.property?.name === 'on'
    && node.expression.arguments[0]?.value === 'queue:exactFrameRate');
  expect(registration).toBeDefined();
  const webContents = {};
  let handler;
  const context = {
    ipcMain: { on: (channel, listener) => { handler = listener; } },
    queueWin: { isDestroyed: () => false, webContents },
    exactDeliveryFrameRate,
  };
  vm.runInNewContext(source.slice(registration.start, registration.end), context);
  return { handler, context, webContents };
}

describe('sandbox 佇列精確 FPS bridge', () => {
  it('只需 electron require 即可暴露 bridge，九種標準 FPS 重複查詢只各 IPC 一次', () => {
    const { api, sendSync } = queueBridge();
    expect(api).toBeDefined();
    expect(sendSync).not.toHaveBeenCalled();
    for (const { value } of DELIVERY_FRAME_RATES) {
      expect(api.exactFrameRate(value)).toBe(exactDeliveryFrameRate(value));
      expect(api.exactFrameRate(value)).toBe(exactDeliveryFrameRate(value));
    }
    expect(sendSync).toHaveBeenCalledTimes(9);
    expect(sendSync.mock.calls.every(([channel]) => channel === 'queue:exactFrameRate')).toBe(true);
  });

  it('數值與字串原樣交由共享 parser，包含有理數、自訂 FPS 與無效值', () => {
    const { api, sendSync } = queueBridge();
    for (const value of ['30000/1001', '59.94', 'bad', 0.5, 480, 0, NaN, Infinity]) {
      expect(api.exactFrameRate(value)).toBe(exactDeliveryFrameRate(value));
      expect(sendSync).toHaveBeenLastCalledWith('queue:exactFrameRate', value);
    }
  });

  it('非數值或字串類型使用 30 FPS fallback，不傳送物件或函式', () => {
    const { api, sendSync } = queueBridge();
    for (const value of [undefined, null, true, {}, [], () => {}, Symbol('invalid')]) {
      expect(api.exactFrameRate(value)).toBe(30);
    }
    expect(sendSync).toHaveBeenCalledExactlyOnceWith('queue:exactFrameRate', 30);
  });

  it('快取最多保留 64 種查詢，超出後移除最早項目並保留近期值', () => {
    const { api, sendSync } = queueBridge();
    for (let rate = 100; rate < 164; rate++) expect(api.exactFrameRate(rate)).toBe(rate);
    expect(api.exactFrameRate(163)).toBe(163);
    expect(sendSync).toHaveBeenCalledTimes(64);
    expect(api.exactFrameRate(164)).toBe(164);
    expect(api.exactFrameRate(163)).toBe(163);
    expect(sendSync).toHaveBeenCalledTimes(65);
    expect(api.exactFrameRate(100)).toBe(100);
    expect(sendSync).toHaveBeenCalledTimes(66);
  });

  it.each([null, undefined, '30', NaN, -1])('拒絕無效的同步回應 %s，失敗不能寫入快取', response => {
    const sendSync = vi.fn().mockReturnValueOnce(response).mockReturnValueOnce(25);
    const { api } = queueBridge(sendSync);
    expect(() => api.exactFrameRate(25)).toThrow(/影格率/);
    expect(api.exactFrameRate(25)).toBe(25);
    expect(sendSync).toHaveBeenCalledTimes(2);
  });

  it('main 同步 handler 只對存活佇列 sender 回傳共享精確 FPS', () => {
    const { handler, webContents } = queueFrameRateHandler();
    expect(handler.constructor.name).not.toBe('AsyncFunction');
    for (const value of [29.97, '30000/1001', 'bad', 480, NaN]) {
      const event = { sender: webContents };
      handler(event, value);
      expect(event.returnValue).toBe(exactDeliveryFrameRate(value));
    }
  });

  it('同步事件成功路徑只寫一次回覆，不能先送 null 再覆寫精確 FPS', () => {
    const { handler, webContents } = queueFrameRateHandler();
    const replies = [];
    const event = { sender: webContents };
    Object.defineProperty(event, 'returnValue', { set: value => replies.push(value) });
    handler(event, 29.97);
    expect(replies).toEqual([exactDeliveryFrameRate(29.97)]);
  });

  it.each(['foreign', 'destroyed', 'missing', 'invalid-type'])('main 拒絕 %s，仍立即回應 null', mode => {
    const { handler, context, webContents } = queueFrameRateHandler();
    if (mode === 'destroyed') context.queueWin.isDestroyed = () => true;
    if (mode === 'missing') context.queueWin = null;
    const event = { sender: mode === 'foreign' ? {} : webContents };
    const replies = [];
    Object.defineProperty(event, 'returnValue', {
      get: () => replies[0],
      set: value => replies.push(value),
    });
    handler(event, mode === 'invalid-type' ? {} : 29.97);
    expect(event.returnValue).toBeNull();
    expect(replies).toEqual([null]);
  });
});

describe('Electron invoke interface', () => {
  it('source-v3 查驗走真 preload 與授權 main，並與實際波形及串流的來源 key 一致',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'subtool-wave-source-key-'));
    const source=path.join(root,'source.mov');fs.writeFileSync(source,'source bytes');
    const authority=new FileAuthority();
    const runtime=createMediaIntakeRuntime({tempRoot:root,cacheRoot:path.join(root,'cache'),allowSidecarCache:false,
      fileAuthority:new FileAuthority({internalDirectories:[root]}),ffmpegExecution:{execute:async (args,options)=>{
        if(Number.isInteger(options.outputDescriptor)) fs.writeSync(options.outputDescriptor,Buffer.alloc(131072,7));
        else fs.writeFileSync(args.at(-1),Buffer.alloc(131072,7));
      }}});
    const coordinator=createMediaIngestCoordinator(),sender=new EventEmitter();
    const api=intakeBridge(runtime,coordinator,sender,createMediaIngestCoordinator(),createIpcGuards(authority).requireReadablePath);
    try{
      expect(()=>api.mediaSourceKey('')).toThrow();
      await expect(api.mediaSourceKey(source)).rejects.toMatchObject({code:'UNAUTHORIZED_PATH'});
      expect(authority.grantTrustedFile(source)).toBe(true);
      const key=await api.mediaSourceKey(source);
      expect(key).toMatch(/^[a-f0-9]{16}$/);
      const wave=await api.prepareSourceWaveform({path:source,duration:1,audio:[{channels:1}],start:0,length:1,sessionId:'s',requestId:'w'});
      expect(wave.sourceKey).toBe(key);
      const stream=await api.streamIngest({path:source,duration:1,audio:[],sessionId:'s',requestId:'v'});
      expect(stream.sourceKey).toBe(key);
      fs.writeFileSync(source,'new mother content');
      expect(await api.mediaSourceKey(source)).not.toBe(key);
    }finally{
      await coordinator.cancelAllAndWait();await runtime.close();
      const resolved=fs.realpathSync(root);
      if(path.dirname(resolved)!==fs.realpathSync(os.tmpdir())||!path.basename(resolved).startsWith('subtool-wave-source-key-'))throw new Error('unsafe fixture cleanup');
      fs.rmSync(resolved,{recursive:true,force:true});
    }
  });
  it('source-v3 查驗等待完成前撤銷讀取能力，不交出來源證據',async()=>{
    let release,started,allowed=true;
    const pending=new Promise(resolve=>{release=resolve;});
    const entered=new Promise(resolve=>{started=resolve;});
    const runtime={sourceKey:async()=>{started();await pending;return 'a'.repeat(16);}};
    const coordinator=createMediaIngestCoordinator();
    const api=intakeBridge(runtime,coordinator,new EventEmitter(),createMediaIngestCoordinator(),()=>{
      if(!allowed)throw Object.assign(new Error('未授權'),{code:'UNAUTHORIZED_PATH'});
    });
    const work=api.mediaSourceKey('C:/source.mov');await entered;allowed=false;release();
    await expect(work).rejects.toMatchObject({code:'UNAUTHORIZED_PATH'});
  });
  it('選擇原音聲道經 preload/main 檢查母素材權限，可在 MIX 尚未結束時獨立運作及取消', async () => {
    let finishMix, finishChannel;
    const waveforms = createSourceWaveformCoordinator(), sender = new EventEmitter();
    const channel = { sourceStream: 5, sourceChannel: 0 }, work = [];
    const runtime = { cancel: vi.fn(), waveform(request, session) {
      work.push(request);
      return new Promise(resolve => {
        if (!request.channel) { finishMix = resolve; return; }
        finishChannel = resolve;
        session.ownProcess({ kill: resolve });
      });
    } };
    const readable = vi.fn((_, file) => { if (!['mother.mov', 'next.mov'].includes(file)) throw new Error('unauthorized'); });
    const api = intakeBridge(runtime, createMediaIngestCoordinator(), sender, waveforms, readable);
    const request = { path: 'mother.mov', duration: 1000, continuous: true, sessionId: 'wave' };
    const mix = api.prepareSourceWaveform({ ...request, requestId: 'mix' });
    const selected = api.prepareSourceWaveform({ ...request, requestId: 'channel', channel });
    selected.catch(() => {});
    try {
      await vi.waitFor(() => expect(work).toHaveLength(2));
      expect(work[1]).toMatchObject({ src: 'mother.mov', channel, continuous: true });
      await expect(api.prepareSourceWaveform({ ...request, path: 'unselected.mov', requestId: 'foreign', channel })).rejects.toThrow('unauthorized');
      const next = api.prepareSourceWaveform({ ...request, path: 'next.mov', requestId: 'switch', channel: { sourceStream: 3, sourceChannel: 1 } });
      expect(work).toHaveLength(2);
      await expect(api.cancelMediaIntake({ sessionId: 'wave', requestId: 'channel' })).resolves.toBe(1);
      await expect(selected).rejects.toMatchObject({ code: 'INGEST_SUPERSEDED' });
      await vi.waitFor(() => expect(work).toHaveLength(3));
      expect(work[2]).toMatchObject({ src: 'next.mov', channel: { sourceStream: 3, sourceChannel: 1 } });
      finishChannel('next channel ready'); await expect(next).resolves.toBe('next channel ready');
      finishMix('mixed');
      await expect(mix).resolves.toBe('mixed');
    } finally { finishChannel?.(); finishMix?.(); await waveforms.cancelAllAndWait(); }
  });

  it('來源波形經真 preload/main/runtime 不排在 Proxy 後；取消只停止自己並等待 writer close 清理', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-wave-ipc-'));
    const source = path.join(root, 'mother.mov'); fs.writeFileSync(source, 'mother');
    const children = [], outputs = [];
    const execution = createFFmpegExecution({ getFFmpegPath: () => 'ffmpeg-test', getUserDataDir: () => root,
      spawnDirect(_executable, args, options) {
        const child = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = vi.fn();
        expect(args.slice(-3)).toEqual(['-f', 'wav', 'fd:']);
        expect(Number.isInteger(options.stdio?.[1])).toBe(true);
        const file = fs.readdirSync(root).find(name => name.endsWith('.source-wave.wav'));
        expect(file).toBeTruthy(); outputs.push(path.join(root, file));
        fs.writeSync(options.stdio[1], Buffer.from('wave partial')); children.push(child);
        return child;
      } });
    const runtime = createMediaIntakeRuntime({ tempRoot: root, cacheRoot: path.join(root, 'cache'), allowSidecarCache: false,
      fileAuthority: new FileAuthority({ internalDirectories: [root] }), ffmpegExecution: execution });
    const coordinator = createMediaIngestCoordinator(), waveCoordinator = createMediaIngestCoordinator();
    const sender = new EventEmitter(), foreignSender = {};
    const api = intakeBridge(runtime, coordinator, sender, waveCoordinator);
    const foreign = intakeBridge(runtime, coordinator, foreignSender, waveCoordinator);
    let finishProxy;
    const proxyOwner = { sender, sessionId: 'proxy', requestId: 'long' };
    const proxyClosed = new Promise(resolve => { finishProxy = resolve; });
    await coordinator.enqueue(() => ({ response: true, completion: proxyClosed }), proxyOwner);
    let pending;
    try {
      expect(typeof api.prepareSourceWaveform).toBe('function');
      pending = api.prepareSourceWaveform({ path: source, duration: 120, audio: [{ channels: 2 }],
        start: 60, length: 60, sessionId: 'wave', requestId: 'segment' });
      pending.catch(() => {});
      await vi.waitFor(() => expect(children).toHaveLength(1));
      await expect(foreign.cancelMediaIntake({ sessionId: 'wave' })).resolves.toBe(0);
      expect(children[0].kill).not.toHaveBeenCalled();
      let stopped = false;
      const stop = api.cancelMediaIntake({ sessionId: 'wave' }).then(() => { stopped = true; });
      await vi.waitFor(() => expect(children[0].kill).toHaveBeenCalledOnce());
      expect(stopped).toBe(false); expect(fs.existsSync(outputs[0])).toBe(true);
      children[0].emit('close', 1);
      await stop;
      await expect(pending).rejects.toMatchObject({ code: 'INGEST_SUPERSEDED' });
      expect(fs.existsSync(outputs[0])).toBe(false);
      await expect(api.prepareSourceWaveform({ path: source, duration: 120, audio: [{ channels: 2 }],
        start: 0, length: 60, sessionId: 'wave', requestId: 'late' })).rejects.toMatchObject({ code: 'INGEST_SUPERSEDED' });
      expect(children).toHaveLength(1); expect(sender.listenerCount('destroyed')).toBe(0);
    } finally {
      for (const child of children) child.emit('close', 1);
      finishProxy(); await pending?.catch(() => {});
      await Promise.all([coordinator.cancelAllAndWait(), waveCoordinator.cancelAllAndWait()]); await runtime.close();
      const resolved = fs.realpathSync(root);
      if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('subtool-wave-ipc-')) throw new Error('unsafe wave fixture cleanup');
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  });

  it('Proxy 取消經真 preload/main/runtime，只停止同 sender 的原 session，native close 後才准入新工作', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subtool-intake-ipc-'));
    const source = path.join(root, 'mother.mov');
    const cacheRoot = path.join(root, 'cache');
    fs.writeFileSync(source, 'mother');
    const children = [];
    const execution = createFFmpegExecution({ getFFmpegPath: () => 'ffmpeg-test', getUserDataDir: () => root,
      spawnDirect(executable, args) {
        const child = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = vi.fn();
        fs.writeFileSync(args.at(-1), Buffer.alloc(131072));
        children.push(child);
        if (children.length > 1) queueMicrotask(() => child.emit('close', 0));
        return child;
      } });
    const runtime = createMediaIntakeRuntime({ tempRoot: root, cacheRoot, allowSidecarCache: false,
      fileAuthority: new FileAuthority({ internalDirectories: [cacheRoot] }), ffmpegExecution: execution, delay: async () => {} });
    const coordinator = createMediaIngestCoordinator();
    const sender = {};
    const api = intakeBridge(runtime, coordinator, sender);
    const foreign = intakeBridge(runtime, coordinator, {});
    try {
      const response = await api.streamIngest({ path: source, duration: 10, audio: [], sessionId: 'old', requestId: 'first' });
      expect(typeof api.cancelMediaIntake).toBe('function');
      await expect(foreign.cancelMediaIntake({ sessionId: 'old', sender })).resolves.toBe(0);
      expect(children[0].kill).not.toHaveBeenCalled();
      await expect(foreign.releaseStream(response.streamLeaseId)).resolves.toBe(false);
      for (const sessionId of [undefined, null, 1, '', '   ', 's'.repeat(129), {}]) {
        await expect(api.cancelMediaIntake({ sessionId })).rejects.toThrow(/sessionId/);
      }
      for (const requestId of [null, 1, '', '   ', 'r'.repeat(129), {}]) {
        await expect(api.cancelMediaIntake({ sessionId: 'old', requestId })).rejects.toThrow(/requestId/);
      }
      await expect(api.ingest({ path: source, sessionId: 'old' })).rejects.toThrow(/requestId/);
      expect(children[0].kill).not.toHaveBeenCalled();
      const cancellation = api.cancelMediaIntake({ sessionId: 'old' });
      const next = api.ingest({ path: source, duration: 10, needsProxy: true, audio: [], queue: true,
        sessionId: 'new', requestId: 'retry' });
      await vi.waitFor(() => expect(children[0].kill).toHaveBeenCalledOnce());
      expect(children).toHaveLength(1);
      children[0].emit('close', 1);
      await cancellation;
      await expect(next).resolves.toMatchObject({ cached: false });
      expect(children).toHaveLength(2);
      await expect(api.ingest({ path: source, queue: true, sessionId: 'old', requestId: 'late' }))
        .rejects.toMatchObject({ code: 'INGEST_SUPERSEDED' });
    } finally {
      for (const child of children) child.emit('close', 1);
      await coordinator.cancelAllAndWait(); await runtime.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('來源畫格覆蓋證據穿過 preload 與 main，仍交由 mpv owner 驗證', async () => {
    const invoke=vi.fn().mockResolvedValue({backend:'mpv',presentedSourceTime:1,presentedSourceDuration:0.04});
    let api;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT,'electron/preload.js'),'utf8'),{
      require:()=>({contextBridge:{exposeInMainWorld:(name,exposed)=>{if(name==='subtool')api=exposed;}},
        ipcRenderer:{invoke,on(){},send(){}},webUtils:{}}),
      ArrayBuffer,Uint8Array,Promise,TypeError,RangeError,
    });
    const options={exact:true,waitForFrame:true,tolerance:0.0045,frameTarget:1.01,frameStart:1,frameDuration:0.04};
    expect(await api.mpv.present(1,options)).toMatchObject({presentedSourceTime:1,presentedSourceDuration:0.04});
    const [channel,time,forwarded]=invoke.mock.calls[0];
    expect([channel,time,forwarded]).toEqual(['mpv:present',1,options]);
    const source=fs.readFileSync(path.join(ROOT,'electron/main.js'),'utf8');
    const ast=parse(source,{ecmaVersion:'latest',sourceType:'script'});
    const registration=ast.body.find(node=>node.type==='ExpressionStatement'
      &&node.expression?.callee?.object?.name==='ipcMain'
      &&node.expression?.callee?.property?.name==='handle'
      &&node.expression.arguments[0]?.value==='mpv:present');
    expect(registration).toBeTruthy();
    let handler;
    const present=vi.fn().mockResolvedValue({presentedSourceTime:1,presentedSourceDuration:0.04});
    vm.runInNewContext(source.slice(registration.start,registration.end),{
      ipcMain:{handle:(_name,value)=>{handler=value;}},mpvHost:{present},
    });
    await handler({},time,forwarded);
    expect(present).toHaveBeenCalledWith(1,options);
  });

  it('專案畫布經真 preload 傳主 renderer 所有的 handler，其他視窗不能設定', async () => {
    const source = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
    const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
    const registration = ast.body.find(node => node.expression?.callee?.object?.name === 'ipcMain'
      && node.expression?.callee?.property?.name === 'handle' && node.expression.arguments[0]?.value === 'mpv:setProjectCanvas');
    let handler, api;
    const sender = {}, setProjectCanvas = vi.fn(async () => ({ ok: true }));
    vm.runInNewContext(source.slice(registration.start, registration.end), {
      ipcMain: { handle: (_name, fn) => { handler = fn; } }, mpvHost: { setProjectCanvas },
      mainWin: { isDestroyed: () => false, webContents: sender },
    });
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'electron/preload.js'), 'utf8'), {
      require: () => ({ contextBridge: { exposeInMainWorld: (name, value) => { if (name === 'subtool') api = value; } },
        ipcRenderer: { invoke: (channel, value) => { expect(channel).toBe('mpv:setProjectCanvas'); return handler({ sender }, value); }, on() {}, send() {} }, webUtils: {} }),
      ArrayBuffer, Uint8Array, Promise, TypeError, RangeError,
    });
    await expect(api.mpv.setProjectCanvas({ width: 1080, height: 1920 })).resolves.toEqual({ ok: true });
    expect(setProjectCanvas).toHaveBeenLastCalledWith({ width: 1080, height: 1920 });
    await api.mpv.setProjectCanvas(null); expect(setProjectCanvas).toHaveBeenLastCalledWith(null);
    expect(() => handler({ sender: {} }, { width: 320, height: 240 })).toThrow('請求來源無效');
    expect(setProjectCanvas).toHaveBeenCalledTimes(2);
  });

  it('截圖預留的釋放與寫入使用路徑及獨立憑證', async () => {
    const invoke = vi.fn().mockResolvedValue(true);
    let api;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'electron/preload.js'), 'utf8'), {
      require: () => ({
        contextBridge: { exposeInMainWorld: (name, exposed) => { if (name === 'subtool') api = exposed; } },
        ipcRenderer: { invoke, on() {}, send() {} }, webUtils: {},
      }),
      ArrayBuffer, Uint8Array, Promise, TypeError, RangeError,
    });
    expect(() => api.releaseScreenshotPath(null)).toThrow(TypeError);
    expect(() => api.releaseScreenshotPath('C:/Project/Shot-001.jpg')).toThrow(TypeError);
    expect(() => api.writeScreenshot('C:/Project/Shot-001.jpg', 'image')).toThrow(TypeError);
    expect(invoke).not.toHaveBeenCalled();
    await api.releaseScreenshotPath('C:/Project/Shot-001.jpg', 'owner-token');
    expect(invoke).toHaveBeenCalledWith('fs:releaseScreenshotPath', { path:'C:/Project/Shot-001.jpg', token:'owner-token' });
    await api.writeScreenshot('C:/Project/Shot-001.jpg', 'image', 'owner-token');
    expect(invoke).toHaveBeenCalledWith('fs:writeScreenshot', { path:'C:/Project/Shot-001.jpg', b64:'image', token:'owner-token' });
  });
  it('preload 暴露的每一條 invoke channel 都有主程序 handler', () => {
    const preloadSources = ['preload.js', 'queue-preload.js', 'compare-preload.js', 'mixer-preload.js']
      .map(file => fs.readFileSync(path.join(ROOT, 'electron', file), 'utf8'));
    const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
    const invoked = new Set(preloadSources.flatMap(source =>
      channelsIn(source, /ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g)));
    const handled = new Set(channelsIn(main, /ipcMain\.handle\(\s*['"]([^'"]+)['"]/g));

    expect([...invoked].filter(channel => !handled.has(channel)).sort()).toEqual([]);
  });

  it('preload 的同步查詢都有主程序 on handler', () => {
    const preloadSources = ['preload.js', 'queue-preload.js', 'compare-preload.js', 'mixer-preload.js']
      .map(file => fs.readFileSync(path.join(ROOT, 'electron', file), 'utf8'));
    const main = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
    const sent = new Set(preloadSources.flatMap(source =>
      channelsIn(source, /ipcRenderer\.sendSync\(\s*['"]([^'"]+)['"]/g)));
    const handled = new Set(channelsIn(main, /ipcMain\.on\(\s*['"]([^'"]+)['"]/g));
    expect([...sent].filter(channel => !handled.has(channel))).toEqual([]);
  });
});
