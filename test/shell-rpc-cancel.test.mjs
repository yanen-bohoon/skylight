import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElectronShell } from '../shell/main.mjs';
import { createPreloadKernel } from '../shell/preload-kernel.mjs';
import { createHostBridge } from '../shell/bridge.mjs';

/**
 * 阶段 1B F2：渲染层 → 壳主进程 → HTTP 的取消链。
 *
 * 三个接缝各用真实现 + 最小夹具：
 * 1. preload：AbortSignal → `skylight:rpc-cancel` + `requestId`；
 * 2. 壳主进程：请求号 → AbortController/期限 → 转发选项 + 统一终态；
 * 3. 壳桥接：操作号/期限只进请求头，signal 原样交给 fetch。
 */

async function until(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function fakeSender() {
  const emitter = new EventEmitter();
  const sender = {
    destroyed: false,
    sent: [],
    isDestroyed() { return sender.destroyed; },
    send(channel, payload) {
      if (sender.destroyed) throw new TypeError('Object has been destroyed');
      sender.sent.push({ channel, payload });
    },
    on(type, listener) { emitter.on(type, listener); return sender; },
    once(type, listener) { emitter.once(type, listener); return sender; },
    removeListener(type, listener) { emitter.removeListener(type, listener); return sender; },
    emit(type, ...args) { return emitter.emit(type, ...args); },
    listenerCount(type) { return emitter.listenerCount(type); },
    destroy() {
      sender.destroyed = true;
      emitter.emit('destroyed');
    },
  };
  return sender;
}

function fakeElectron(appData) {
  const appEmitter = new EventEmitter();
  const app = {
    isPackaged: false,
    setName() {},
    getPath(name) { return name === 'appData' ? appData : null; },
    async whenReady() {},
    on(type, listener) { appEmitter.on(type, listener); return app; },
    once(type, listener) { appEmitter.once(type, listener); return app; },
    removeListener(type, listener) { appEmitter.removeListener(type, listener); return app; },
    emit(type, ...args) { return appEmitter.emit(type, ...args); },
    requestSingleInstanceLock() { return true; },
    setAppUserModelId() {},
  };
  const windows = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.webContents = fakeSender();
      windows.push(this);
    }
    setMenuBarVisibility() {}
    loadFile() { return Promise.resolve(); }
    show() {}
    minimize() {}
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit('closed'); }
  }
  const handlers = new Map();
  const listeners = new Map();
  const ipcMain = {
    handlers,
    listeners,
    handle(channel, fn) { handlers.set(channel, fn); },
    on(channel, fn) { listeners.set(channel, [...(listeners.get(channel) ?? []), fn]); },
  };
  return { app, BrowserWindow: FakeBrowserWindow, ipcMain, windows };
}

/** 只会挂到 signal 中止的桥接：验证取消/期限真的从主进程传到了 HTTP 调用。 */
function hangingBridge() {
  const calls = [];
  return {
    calls,
    connect() {
      return {
        rpc(action, params, options) {
          calls.push({ action, params, options });
          return new Promise((resolve, reject) => {
            const fail = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
            if (options?.signal?.aborted === true) fail();
            else options?.signal?.addEventListener?.('abort', fail, { once: true });
          });
        },
        events: () => ({ socket: { addEventListener() {}, removeEventListener() {}, close() {} } }),
        stream: () => ({ socket: { addEventListener() {}, removeEventListener() {}, close() {} } }),
      };
    },
  };
}

async function makeShell(t, { bridge = hangingBridge(), rpcDeadlineMs = undefined } = {}) {
  const appData = mkdtempSync(join(tmpdir(), 'skylight-rpc-cancel-'));
  t.after(() => rmSync(appData, { recursive: true, force: true }));
  const electron = fakeElectron(appData);
  await createElectronShell({
    electron: { app: electron.app, BrowserWindow: electron.BrowserWindow, ipcMain: electron.ipcMain },
    argv: ['electron', 'shell/main.mjs', '--shell=never'],
    launchHost: async () => ({ ok: true, mode: 'attach', pid: 42, url: 'http://127.0.0.1:1', token: 'tok' }),
    bridge,
    ...(rpcDeadlineMs === undefined ? {} : { rpcDeadlineMs }),
    warn: () => {},
  });
  return { electron, bridge };
}

/* ─────────────────────────── preload ─────────────────────────── */

function fakeIpc(invokeImpl = () => Promise.resolve({ ok: true, value: {} })) {
  const handlers = new Map();
  const sent = [];
  const invoked = [];
  return {
    sent,
    invoked,
    on(channel, listener) {
      handlers.set(channel, [...(handlers.get(channel) ?? []), listener]);
    },
    removeListener(channel, listener) {
      handlers.set(channel, (handlers.get(channel) ?? []).filter((item) => item !== listener));
    },
    send(channel, payload) { sent.push({ channel, payload }); },
    invoke(...args) {
      invoked.push(args);
      return invokeImpl(...args);
    },
  };
}

/** 只实现 preload 用到的那三个成员，并能数出监听有没有摘干净。 */
function countingSignal() {
  const listeners = new Set();
  return {
    aborted: false,
    listeners,
    addEventListener(type, listener) {
      if (type === 'abort') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'abort') listeners.delete(listener);
    },
    abort() {
      this.aborted = true;
      for (const listener of [...listeners]) listener();
    },
  };
}

test('F2 preload: rpc sends a requestId, abort sends skylight:rpc-cancel, and the abort listener is removed on settle', async () => {
  let settleInvoke = null;
  const ipc = fakeIpc(() => new Promise((resolve) => { settleInvoke = resolve; }));
  const seam = createPreloadKernel(ipc).connect();
  const signal = countingSignal();

  const pending = seam.rpc('ports.list', { a: 1 }, { signal });
  assert.equal(ipc.invoked.length, 1);
  assert.equal(ipc.invoked[0][0], 'skylight:rpc');
  assert.equal(ipc.invoked[0][1], 'ports.list');
  assert.deepEqual(ipc.invoked[0][2], { a: 1 });
  const options = ipc.invoked[0][3];
  assert.equal(typeof options.requestId, 'string');
  assert.equal(options.requestId.length > 0, true);
  assert.equal(signal.listeners.size, 1, '在飞时挂着一个 abort 监听');

  signal.abort();
  assert.deepEqual(ipc.sent.at(-1), {
    channel: 'skylight:rpc-cancel',
    payload: { requestId: options.requestId },
  });

  settleInvoke({ ok: true, value: { ports: [] } });
  assert.deepEqual(await pending, { ok: true, value: { ports: [] } });
  assert.equal(signal.listeners.size, 0, '结算后必须摘掉 abort 监听');
});

test('F2 preload: an already-aborted signal never enters IPC and returns the unified cancelled envelope', async () => {
  const ipc = fakeIpc();
  const seam = createPreloadKernel(ipc).connect();
  const signal = {
    aborted: true,
    addEventListener() { throw new Error('must not listen on an aborted signal'); },
    removeEventListener() {},
  };

  const result = await seam.rpc('ports.list', {}, { signal });
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(ipc.invoked.length, 0, '已取消的调用不进主进程');
});

/* ─────────────────────────── 壳主进程 ─────────────────────────── */

test('F2 shell main: the cancel channel aborts the forwarded request and resolves the unified cancelled envelope', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const handler = electron.ipcMain.handlers.get('skylight:rpc');
  const cancel = electron.ipcMain.listeners.get('skylight:rpc-cancel')?.[0];
  assert.equal(typeof handler, 'function');
  assert.equal(typeof cancel, 'function');
  const sender = fakeSender();

  const pending = handler({ sender }, 'ports.list', {}, { requestId: 'req-1' });
  await until(() => bridge.calls.length === 1, 'bridge rpc call');
  const forwarded = bridge.calls[0].options;
  assert.equal(forwarded.operationId, 'req-1');
  assert.equal(typeof forwarded.deadlineAt, 'number');
  assert.equal(forwarded.signal instanceof AbortSignal, true);
  assert.equal(forwarded.signal.aborted, false);

  cancel({ sender }, { requestId: 'req-1' });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(result.error.details.operationId, 'req-1');
  assert.equal(forwarded.signal.aborted, true, '主进程控制器必须真的中止，fetch 才会断开');
});

test('F2 shell main: the RPC deadline aborts a hung call with a timeout-marked aborted result', async (t) => {
  const { electron, bridge } = await makeShell(t, { rpcDeadlineMs: 20 });
  const handler = electron.ipcMain.handlers.get('skylight:rpc');

  const result = await handler({ sender: fakeSender() }, 'ports.list', {}, { requestId: 'req-deadline' });
  assert.equal(bridge.calls.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.timeout, true);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(bridge.calls[0].options.signal.aborted, true);
});

test('F2 shell main: destroying the sender cancels its in-flight RPC', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const handler = electron.ipcMain.handlers.get('skylight:rpc');
  const sender = fakeSender();

  const pending = handler({ sender }, 'ports.list', {}, { requestId: 'req-destroyed' });
  await until(() => bridge.calls.length === 1, 'bridge rpc call');
  sender.destroy();

  const result = await pending;
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(bridge.calls[0].options.signal.aborted, true);
  assert.equal(sender.listenerCount('destroyed'), 0, '收尾时摘掉 sender 监听');
});

/* ─────────────────────────── 壳桥接 ─────────────────────────── */

test('F2 shell bridge: operation id/deadline travel in headers, signal and frozen body are unchanged', async () => {
  const seen = [];
  const bridge = createHostBridge({
    url: 'http://127.0.0.1:1',
    token: 'tok',
    fetch: async (url, init) => {
      seen.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, value: {} }),
      };
    },
  });
  const controller = new AbortController();
  const result = await bridge.connect({ url: 'http://127.0.0.1:1', token: 'tok' })
    .rpc('ports.list', { a: 1 }, { signal: controller.signal, operationId: 'op-bridge', deadlineAt: 123456 });

  assert.deepEqual(result, { ok: true, value: {} });
  assert.equal(seen.length, 1);
  assert.deepEqual(JSON.parse(seen[0].init.body), {
    action: 'ports.list',
    params: { a: 1 },
    client: { kind: 'shell' },
  }, '请求体信封仍是冻结的三个键，操作号/期限不进 body');
  assert.equal(seen[0].init.headers['x-skylight-operation-id'], 'op-bridge');
  assert.equal(seen[0].init.headers['x-skylight-deadline-at'], '123456');
  assert.equal(seen[0].init.signal, controller.signal);
});
