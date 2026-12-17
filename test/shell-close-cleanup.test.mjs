import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElectronShell } from '../shell/main.mjs';

/**
 * item 87：关窗时主进程 `WebContents.send` 抛 `Object has been destroyed`。
 *
 * 这些用例走真实 `createElectronShell` 注册的 `skylight:subscribe` 处理器（假 electron +
 * 假 bridge/carrier），盯住三件事：sender 活着照常送帧；sender 销毁/窗口关闭/应用退出/重载时
 * carrier.socket 被 close 且监听摘除；重复订阅不把帧推给旧连接。
 */

function fakeSender() {
  const emitter = new EventEmitter();
  const sender = {
    destroyed: false,
    sent: [],
    isDestroyed() { return sender.destroyed; },
    send(channel, payload) {
      // 与真实 Electron 一致：销毁后 send 同步抛错，测试能看见漏保护。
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
    const carrier = { kind, options, socket, closeCalls: 0, close() { carrier.closeCalls += 1; socket.close(); } };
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
    close() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.emit('close', event);
      if (!event.defaultPrevented) this.markClosed();
    }
    markClosed() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const handlers = new Map();
  const listeners = new Map();
  const ipcMain = {
    handlers,
    listeners,
    handle(channel, fn) { handlers.set(channel, fn); },
    on(channel, fn) { listeners.set(channel, [...(listeners.get(channel) ?? []), fn]); },
    emit(channel, event, ...args) {
      for (const fn of listeners.get(channel) ?? []) fn(event, ...args);
    },
  };
  return { app, BrowserWindow: FakeBrowserWindow, ipcMain, windows };
}

async function makeShell(t, { argv = ['electron', 'shell/main.mjs', '--shell=never'] } = {}) {
  const appData = mkdtempSync(join(tmpdir(), 'skylight-close-cleanup-'));
  t.after(() => rmSync(appData, { recursive: true, force: true }));
  const electron = fakeElectron(appData);
  const bridge = fakeBridge();
  const shell = await createElectronShell({
    electron: { app: electron.app, BrowserWindow: electron.BrowserWindow, ipcMain: electron.ipcMain },
    argv,
    launchHost: async () => ({ ok: true, mode: 'attach', pid: 42, url: 'http://127.0.0.1:1', token: 'tok' }),
    bridge,
    warn: () => {},
  });
  return { shell, electron, bridge };
}

const subscribeEvents = (ipcMain, sender, request = { kind: 'events', since: 0, query: { client: 'shell' } }) => {
  ipcMain.emit('skylight:subscribe', { sender }, request);
};
const subscribeStream = (ipcMain, sender, sessionId, request = { kind: 'stream', sessionId, transport: 'serial', query: { client: 'shell' } }) => {
  ipcMain.emit('skylight:subscribe', { sender }, request);
};
const assertReleased = (carrier, expectedClose = 1) => {
  assert.equal(carrier.socket.closed, expectedClose, 'carrier.socket 应被 close');
  assert.equal(carrier.socket.listenerCount('message'), 0, 'message 监听应摘除');
  assert.equal(carrier.socket.listenerCount('close'), 0, 'close 监听应摘除');
};

test('sender 存活：events 与 stream 的 message/close 帧照常送达', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const sender = fakeSender();

  subscribeEvents(electron.ipcMain, sender);
  const events = bridge.carriers[0];
  assert.equal(events.kind, 'events');
  assert.equal(events.options.since, 0);
  events.socket.emit('message', { data: '{"type":"sessions.reset"}' });
  assert.deepEqual(sender.sent.at(-1), { channel: 'skylight:events', payload: '{"type":"sessions.reset"}' });

  subscribeStream(electron.ipcMain, sender, 's1');
  const stream = bridge.carriers[1];
  assert.equal(stream.kind, 'stream');
  assert.equal(stream.options.sessionId, 's1');
  stream.socket.emit('message', { data: 'pty-bytes' });
  assert.deepEqual(sender.sent.at(-1), { channel: 'skylight:stream:s1', payload: 'pty-bytes' });
  stream.socket.emit('close', { code: 1008 });
  assert.deepEqual(sender.sent.at(-1), { channel: 'skylight:stream:s1', payload: { close: true, code: 1008 } });
  assertReleased(stream);
});

test('sender destroyed 后 message/close 不 send、不抛，订阅被摘掉', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const sender = fakeSender();
  subscribeEvents(electron.ipcMain, sender);
  const carrier = bridge.carriers[0];

  sender.destroy();
  assertReleased(carrier);
  assert.equal(sender.listenerCount('destroyed'), 0);
  assert.equal(sender.listenerCount('did-start-navigation'), 0);

  // 即使旧连接在收尾前又冒出帧，也绝不能打到已销毁的 sender 上。
  assert.doesNotThrow(() => carrier.socket.emit('message', { data: 'late' }));
  assert.doesNotThrow(() => carrier.socket.emit('close', { code: 1006 }));
  assert.equal(sender.sent.length, 0);
});

test('sender 未发 destroyed 但 isDestroyed 为真：帧到达时不 send 并顺手收尾', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const sender = fakeSender();
  subscribeEvents(electron.ipcMain, sender);
  const carrier = bridge.carriers[0];

  // 模拟销毁事件还没派发、但 sender 已经失效的竞态。
  sender.destroyed = true;
  assert.doesNotThrow(() => carrier.socket.emit('message', { data: 'late' }));
  assert.equal(sender.sent.length, 0);
  assertReleased(carrier);
});

test('events + 多条 stream 订阅在 webContents destroyed 时全部 close 并摘监听', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const sender = fakeSender();
  subscribeEvents(electron.ipcMain, sender);
  subscribeStream(electron.ipcMain, sender, 's1');
  subscribeStream(electron.ipcMain, sender, 's2');
  assert.equal(bridge.carriers.length, 3);

  sender.destroy();
  for (const carrier of bridge.carriers) assertReleased(carrier);
  assert.equal(sender.listenerCount('destroyed'), 0);
  assert.equal(sender.listenerCount('did-start-navigation'), 0);
});

test('窗口 closed 时清理该窗口 webContents 上的全部订阅', async (t) => {
  const { shell, electron, bridge } = await makeShell(t, { argv: ['electron', 'shell/main.mjs', '--shell=auto'] });
  const win = shell.window().window;
  const sender = win.webContents;
  subscribeEvents(electron.ipcMain, sender);
  subscribeStream(electron.ipcMain, sender, 's1');
  subscribeStream(electron.ipcMain, sender, 's2');

  win.markClosed();
  for (const carrier of bridge.carriers) assertReleased(carrier);
  assert.equal(sender.listenerCount('destroyed'), 0);
  assert.equal(sender.listenerCount('did-start-navigation'), 0);
  assert.doesNotThrow(() => bridge.carriers[0].socket.emit('message', { data: 'late' }));
  assert.equal(sender.sent.length, 0);
});

test('before-quit 时清理全部订阅', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const sender = fakeSender();
  subscribeEvents(electron.ipcMain, sender);
  subscribeStream(electron.ipcMain, sender, 's1');
  subscribeStream(electron.ipcMain, sender, 's2');

  electron.app.emit('before-quit');
  for (const carrier of bridge.carriers) assertReleased(carrier);
  assert.equal(sender.listenerCount('destroyed'), 0);
  assert.equal(sender.listenerCount('did-start-navigation'), 0);
});

test('重复订阅同一通道替换旧连接；不同流互不影响', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const sender = fakeSender();

  subscribeEvents(electron.ipcMain, sender);
  const firstEvents = bridge.carriers[0];
  subscribeEvents(electron.ipcMain, sender);
  const secondEvents = bridge.carriers[1];
  assertReleased(firstEvents);
  assert.equal(secondEvents.socket.closed, 0);
  firstEvents.socket.emit('message', { data: 'old' });
  secondEvents.socket.emit('message', { data: 'new' });
  assert.deepEqual(sender.sent, [{ channel: 'skylight:events', payload: 'new' }]);

  subscribeStream(electron.ipcMain, sender, 's1');
  const firstStream = bridge.carriers[2];
  subscribeStream(electron.ipcMain, sender, 's1');
  const secondStream = bridge.carriers[3];
  subscribeStream(electron.ipcMain, sender, 's2');
  const otherStream = bridge.carriers[4];
  assertReleased(firstStream);
  assert.equal(secondStream.socket.closed, 0);
  assert.equal(otherStream.socket.closed, 0);
});

test('主 frame 重载清理旧订阅，重订阅后正常；同文档/子 frame 导航不误清', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const sender = fakeSender();
  subscribeEvents(electron.ipcMain, sender);
  const first = bridge.carriers[0];

  sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  assert.equal(first.socket.closed, 0, '同文档/子 frame 导航不该断订阅');

  // 旧 Electron 签名：第一参是不带 isSameDocument/isMainFrame 的 event，isMainFrame 在第 4 位。
  // 两个新字段都缺失时才回退；子 frame（false）不清。
  sender.emit('did-start-navigation', {}, 'about:blank', false, false);
  assert.equal(first.socket.closed, 0, '旧签名子 frame 导航不该断订阅');

  sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assertReleased(first);

  subscribeEvents(electron.ipcMain, sender);
  const second = bridge.carriers[1];
  // 旧签名主 frame（true）同样清掉旧订阅。
  sender.emit('did-start-navigation', {}, 'about:blank', false, true);
  assertReleased(second);

  subscribeEvents(electron.ipcMain, sender);
  const third = bridge.carriers[2];
  first.socket.emit('message', { data: 'old-page' });
  second.socket.emit('message', { data: 'older-page' });
  third.socket.emit('message', { data: 'new-page' });
  assert.deepEqual(sender.sent, [{ channel: 'skylight:events', payload: 'new-page' }]);
});

test('窗口事件发送在窗口销毁后不抛错（同一 send helper）', async (t) => {
  const { shell } = await makeShell(t, { argv: ['electron', 'shell/main.mjs', '--shell=auto'] });
  const win = shell.window().window;
  assert.equal(shell.window().events.send('skylight:window', { action: 'x' }), true);
  assert.deepEqual(win.webContents.sent.at(-1), { channel: 'skylight:window', payload: { action: 'x' } });
  win.markClosed();
  assert.doesNotThrow(() => shell.window().events.send('skylight:window', { action: 'late' }));
  assert.equal(win.webContents.sent.length, 1);
});

test('sendToSender 竞态分支：isDestroyed 为 false 但 send 抛错——返回 false 且订阅被收尾', async (t) => {
  const { shell, electron, bridge } = await makeShell(t, { argv: ['electron', 'shell/main.mjs', '--shell=auto'] });
  const win = shell.window().window;
  const sender = win.webContents;
  subscribeEvents(electron.ipcMain, sender);
  const carrier = bridge.carriers[0];

  // 销毁事件还没派发给主进程、isDestroyed() 也还是 false，但紧接着的 send 已经同步抛
  // `Object has been destroyed`——这正是 try/catch 要兜的竞态（只查 isDestroyed 挡不住）。
  sender.send = () => { throw new TypeError('Object has been destroyed'); };
  assert.doesNotThrow(() => carrier.socket.emit('message', { data: 'late' }));
  assertReleased(carrier);
  assert.equal(sender.listenerCount('destroyed'), 0, '订阅收尾后 sender 监听也要摘干净');

  // 窗口事件走同一个 helper：返回 false，而不是把异常抛给关闭流程。
  assert.equal(shell.window().events.send('skylight:window', { action: 'x' }), false);
});

test('sender.removeListener 抛错时收尾路径不崩（与 removeEventListener/closeCarrier 同口径）', async (t) => {
  const { electron, bridge } = await makeShell(t);
  const sender = fakeSender();
  subscribeEvents(electron.ipcMain, sender);
  const carrier = bridge.carriers[0];

  // 受限代理/未来 Electron 实现可能在已销毁的 sender 上摘监听时抛错；收尾必须照常完成。
  sender.removeListener = () => { throw new TypeError('sender is gone'); };
  assert.doesNotThrow(() => sender.destroy());
  assertReleased(carrier);
});
