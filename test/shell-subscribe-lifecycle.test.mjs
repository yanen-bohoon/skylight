import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElectronShell } from '../shell/main.mjs';
import { createPreloadKernel } from '../shell/preload-kernel.mjs';

/**
 * 阶段 2A F5：订阅关闭语义。
 *
 * 与 `shell-subscribe-backpressure.test.mjs` 的差别：这里把**生产 preload kernel** 接到
 * 真实 `createElectronShell` 的 `skylight:subscribe` / `skylight:unsubscribe` 处理器上
 * （假 electron + 假 sender + 假 carrier，IPC 两端同步互调）。于是「preload 移除监听、
 * 主进程精确关 carrier、反复开关回基线」能在同一条用例里同时断言。
 */

function createWire() {
  const rendererHandlers = new Map();
  const mainListeners = new Map();
  const mainHandlers = new Map();
  const sentToMain = [];
  const sentToRenderer = [];
  let sender = null;

  const deliverToRenderer = (channel, payload) => {
    for (const listener of [...(rendererHandlers.get(channel) ?? [])]) listener({}, payload);
  };
  const invokeMain = (channel, payload) => {
    for (const listener of [...(mainListeners.get(channel) ?? [])]) listener({ sender }, payload);
  };
  const ipcRenderer = {
    on(channel, listener) {
      rendererHandlers.set(channel, [...(rendererHandlers.get(channel) ?? []), listener]);
    },
    removeListener(channel, listener) {
      rendererHandlers.set(channel, (rendererHandlers.get(channel) ?? []).filter((item) => item !== listener));
    },
    send(channel, payload) {
      sentToMain.push({ channel, payload });
      invokeMain(channel, payload);
    },
    invoke(channel, ...args) {
      const handler = mainHandlers.get(channel);
      return handler === undefined ? Promise.resolve(null) : handler({ sender }, ...args);
    },
    listenerCount(channel) {
      return (rendererHandlers.get(channel) ?? []).length;
    },
    emit(channel, payload) {
      deliverToRenderer(channel, payload);
    },
  };
  const ipcMain = {
    handlers: mainHandlers,
    listeners: mainListeners,
    handle(channel, fn) { mainHandlers.set(channel, fn); },
    on(channel, fn) { mainListeners.set(channel, [...(mainListeners.get(channel) ?? []), fn]); },
    emit(channel, event, ...args) {
      for (const fn of mainListeners.get(channel) ?? []) fn(event, ...args);
    },
  };
  /** 把一个 webContents 形状的对象接到这条 IPC 线上（主进程 → preload）。 */
  const attachSender = (target) => {
    sender = target;
    target.send = (channel, payload) => {
      if (target.isDestroyed?.() === true) throw new TypeError('Object has been destroyed');
      sentToRenderer.push({ channel, payload });
      deliverToRenderer(channel, payload);
    };
    return target;
  };
  const standaloneSender = () => {
    const emitter = new EventEmitter();
    const target = {
      destroyed: false,
      isDestroyed() { return target.destroyed; },
      on(type, listener) { emitter.on(type, listener); return target; },
      once(type, listener) { emitter.once(type, listener); return target; },
      removeListener(type, listener) { emitter.removeListener(type, listener); return target; },
      emit(type, ...args) { return emitter.emit(type, ...args); },
      listenerCount(type) { return emitter.listenerCount(type); },
      destroy() {
        target.destroyed = true;
        emitter.emit('destroyed');
      },
    };
    return target;
  };
  return { ipcRenderer, ipcMain, attachSender, standaloneSender, sentToMain, sentToRenderer, sender: () => sender };
}

function fakeApp(appData) {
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
  return app;
}

function fakeContents() {
  const emitter = new EventEmitter();
  const contents = {
    destroyed: false,
    isDestroyed() { return contents.destroyed; },
    send() {},
    on(type, listener) { emitter.on(type, listener); return contents; },
    once(type, listener) { emitter.once(type, listener); return contents; },
    removeListener(type, listener) { emitter.removeListener(type, listener); return contents; },
    emit(type, ...args) { return emitter.emit(type, ...args); },
    listenerCount(type) { return emitter.listenerCount(type); },
  };
  return contents;
}

function fakeWindows() {
  const windows = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.webContents = fakeContents();
      windows.push(this);
    }
    setMenuBarVisibility() {}
    loadFile() { return Promise.resolve(); }
    show() {}
    minimize() {}
    isDestroyed() { return this.destroyed; }
    close() { this.markClosed(); }
    markClosed() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }
  return { BrowserWindow: FakeBrowserWindow, windows };
}

function fakeBridge() {
  const carriers = [];
  const open = (kind, options) => {
    const listeners = new Map();
    const socket = {
      closed: 0,
      addEventListener(type, listener) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      removeEventListener(type, listener) {
        listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener));
      },
      close() { socket.closed += 1; },
      emit(type, frame) {
        for (const listener of [...(listeners.get(type) ?? [])]) listener(frame);
      },
      listenerCount(type) { return (listeners.get(type) ?? []).length; },
    };
    const carrier = { kind, options, socket };
    carriers.push(carrier);
    return carrier;
  };
  return {
    carriers,
    connect() {
      return {
        rpc: async () => ({ ok: true, value: {} }),
        events: (options) => open('events', options),
        stream: (options) => open('stream', options),
      };
    },
  };
}

async function makeHarness(t, { argv = ['electron', 'shell/main.mjs', '--shell=never'], sender = null } = {}) {
  const appData = mkdtempSync(join(tmpdir(), 'skylight-sub-lifecycle-'));
  t.after(() => rmSync(appData, { recursive: true, force: true }));
  const wire = createWire();
  if (sender !== null) wire.attachSender(sender);
  const app = fakeApp(appData);
  const windows = fakeWindows();
  const bridge = fakeBridge();
  const shell = await createElectronShell({
    electron: { app, BrowserWindow: windows.BrowserWindow, ipcMain: wire.ipcMain },
    argv,
    launchHost: async () => ({ ok: true, mode: 'attach', pid: 42, url: 'http://127.0.0.1:1', token: 'tok' }),
    bridge,
    warn: () => {},
  });
  if (wire.sender() === null && windows.windows.length === 0) {
    wire.attachSender(wire.standaloneSender());
  }
  return { shell, wire, bridge, windows, sender: wire.sender() };
}

const countSent = (wire, channel) => wire.sentToMain.filter((entry) => entry.channel === channel).length;

test('F5: preload close 幂等——移除 ipcRenderer 监听、只派发一次 close、主进程只关这一条 carrier', async (t) => {
  const { shell, wire, bridge } = await makeHarness(t);
  const kernel = createPreloadKernel(wire.ipcRenderer);
  const seam = kernel.connect();

  const a = seam.stream({ sessionId: 's1', transport: 'serial' });
  const b = seam.stream({ sessionId: 's2', transport: 'serial' });
  assert.equal(bridge.carriers.length, 2);
  assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:s1'), 1);
  assert.equal(typeof a.socket.send, 'undefined', ':send 死接口必须删除，而不是继续静默丢数据');

  const closes = [];
  a.socket.addEventListener('close', (event) => closes.push(event));
  a.socket.close();
  a.socket.close();
  assert.equal(closes.length, 1, '重复 close 只派发一次 close 事件');
  assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:s1'), 0, 'close 必须移除这条 ipcRenderer 监听');
  assert.equal(bridge.carriers[0].socket.closed, 1);
  assert.equal(bridge.carriers[1].socket.closed, 0, '关闭 A 不得误伤同一 sender 的 B');
  assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:s2'), 1);

  // B 仍能收帧；A 的监听已经摘掉，不再收到任何东西。
  const fromB = [];
  b.socket.addEventListener('message', (event) => fromB.push(event.data));
  bridge.carriers[1].socket.emit('message', { data: '{"type":"data","lines":[]}' });
  assert.equal(fromB.length, 1);
  const stats = shell.subscriptionStats();
  assert.equal(stats.active, 1, '只剩 B 一条订阅');
  assert.equal(stats.credited, 1);

  b.socket.close();
  assert.equal(bridge.carriers[1].socket.closed, 1);
  assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:s2'), 0);
  assert.equal(shell.subscriptionStats().active, 0);
  assert.equal(countSent(wire, 'skylight:unsubscribe'), 2, '每次关闭恰好一条 unsubscribe');
});

test('F5: 同一 sender 反复订阅/关闭 100 次后 listeners 与 carriers 回基线', async (t) => {
  const { shell, wire, bridge } = await makeHarness(t);
  const kernel = createPreloadKernel(wire.ipcRenderer);
  const seam = kernel.connect();
  const baseDestroyed = wire.sender().listenerCount('destroyed');
  const baseNavigate = wire.sender().listenerCount('did-start-navigation');

  for (let index = 0; index < 100; index += 1) {
    const connection = seam.stream({ sessionId: 'loop', transport: 'serial' });
    assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:loop'), 1, `第 ${index} 次订阅应恰好挂一条监听`);
    assert.equal(shell.subscriptionStats().active, 1);
    connection.socket.close();
    assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:loop'), 0, `第 ${index} 次关闭后监听必须归零`);
    assert.equal(shell.subscriptionStats().active, 0);
  }

  assert.equal(bridge.carriers.length, 100);
  assert.ok(bridge.carriers.every((carrier) => carrier.socket.closed === 1), '每条 carrier 都必须被关闭且只关一次');
  assert.ok(bridge.carriers.every((carrier) => carrier.socket.listenerCount('message') === 0
    && carrier.socket.listenerCount('close') === 0), 'carrier 上的监听必须摘干净');
  assert.equal(wire.sender().listenerCount('destroyed'), baseDestroyed);
  assert.equal(wire.sender().listenerCount('did-start-navigation'), baseNavigate);
  assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:loop'), 0);
  assert.equal(countSent(wire, 'skylight:subscribe'), 100);
  assert.equal(countSent(wire, 'skylight:unsubscribe'), 100);
});

test('F5: 导航/主进程关闭与本地 close 竞争幂等，之后 sender 销毁不抛', async (t) => {
  const { shell, wire, bridge } = await makeHarness(t);
  const kernel = createPreloadKernel(wire.ipcRenderer);
  const seam = kernel.connect();
  const connection = seam.stream({ sessionId: 'race', transport: 'serial' });
  const carrier = bridge.carriers[0];
  const closes = [];
  connection.socket.addEventListener('close', (event) => closes.push(event));

  // 先由主进程侧断开（carrier close 帧）：preload 收 close 信封、摘监听、发 unsubscribe。
  carrier.socket.emit('close', { code: 1006 });
  assert.equal(closes.length, 1);
  assert.equal(closes[0].code, 1006);
  assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:race'), 0);
  assert.equal(carrier.socket.closed, 1);
  assert.equal(shell.subscriptionStats().active, 0);

  // 本地 close 与导航竞争：都不能再派发第二次 close、再关一次 carrier。
  connection.socket.close();
  wire.sender().emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal(closes.length, 1, 'close 事件只能有一次');
  assert.equal(carrier.socket.closed, 1, 'carrier 只能关一次');
  assert.equal(wire.sender().listenerCount('destroyed'), 0);
  assert.equal(wire.sender().listenerCount('did-start-navigation'), 0);
  assert.doesNotThrow(() => wire.sender().destroy());
  assert.equal(shell.subscriptionStats().active, 0);
});

test('F5: events 与 stream 并行订阅，关闭一条不影响另一条', async (t) => {
  const { shell, wire, bridge } = await makeHarness(t);
  const kernel = createPreloadKernel(wire.ipcRenderer);
  const seam = kernel.connect();
  const events = seam.events({ since: 3, query: { client: 'shell' } });
  const stream = seam.stream({ sessionId: 's3', transport: 'ssh', query: { screen: '1' } });
  assert.equal(bridge.carriers.length, 2);
  assert.equal(bridge.carriers[0].options.since, 3);
  assert.equal(bridge.carriers[1].options.query.screen, '1');

  events.socket.close();
  assert.equal(bridge.carriers[0].socket.closed, 1);
  assert.equal(bridge.carriers[1].socket.closed, 0);
  assert.equal(wire.ipcRenderer.listenerCount('skylight:events'), 0);
  assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:s3'), 1);

  const frames = [];
  stream.socket.addEventListener('message', (event) => frames.push(event.data));
  bridge.carriers[1].socket.emit('message', { data: '{"type":"ready"}' });
  assert.deepEqual(frames, ['{"type":"ready"}']);
  assert.equal(shell.subscriptionStats().active, 1);

  stream.socket.close();
  assert.equal(bridge.carriers[1].socket.closed, 1);
  assert.equal(shell.subscriptionStats().active, 0);
});

test('F5: 窗口关闭沿用既有清理，订阅、sender 监听与 carrier 全部回基线', async (t) => {
  const { shell, wire, bridge, windows } = await makeHarness(t, {
    argv: ['electron', 'shell/main.mjs', '--shell=auto'],
  });
  // 窗口模式下把 IPC 线接到真实窗口的 webContents 上。
  const win = shell.window().window;
  assert.ok(win !== null && win !== undefined);
  assert.equal(windows.windows.length, 1);
  wire.attachSender(win.webContents);
  const kernel = createPreloadKernel(wire.ipcRenderer);
  const seam = kernel.connect();
  const events = seam.events({ since: 0, query: { client: 'shell' } });
  const stream = seam.stream({ sessionId: 'win', transport: 'serial' });
  assert.equal(bridge.carriers.length, 2);
  assert.equal(win.webContents.listenerCount('destroyed'), 1);
  assert.equal(win.webContents.listenerCount('did-start-navigation'), 1);

  win.markClosed();
  assert.ok(bridge.carriers.every((carrier) => carrier.socket.closed === 1));
  assert.equal(win.webContents.listenerCount('destroyed'), 0);
  assert.equal(win.webContents.listenerCount('did-start-navigation'), 0);
  assert.equal(shell.subscriptionStats().active, 0);

  // 迟到的本地 close（preload 还没销毁）只是幂等收尾，不再关 carrier。
  events.socket.close();
  stream.socket.close();
  assert.ok(bridge.carriers.every((carrier) => carrier.socket.closed === 1));
  assert.equal(wire.ipcRenderer.listenerCount('skylight:events'), 0);
  assert.equal(wire.ipcRenderer.listenerCount('skylight:stream:win'), 0);
});
