// U36 K1：生产 preload 接缝形状（评审：B3 的 `{code,message}` 必须在真壳可达）。
//
// 关掉的洞：`onHostFailed` 原来只挂在 kernel 顶层，`connect()` 返回的接缝对象里没有——而
// `build-client` 拿 `connect()` 的结果当 `windowBridge`，`shutdown.js` 只认
// `windowBridge.onHostFailed`。这里直接构造**生产工厂** `createPreloadKernel(ipcRenderer)`，
// 用它的 `connect()` 结果断言，不再另造假接缝。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPreloadKernel } from '../shell/preload-kernel.mjs';

const ROOT = new URL('..', import.meta.url);
const read = (file) => readFileSync(new URL(file, ROOT), 'utf8');

function fakeIpc() {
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
    send(channel, payload) {
      sent.push({ channel, payload });
    },
    invoke(...args) {
      invoked.push(args);
      return Promise.resolve({ ok: true, value: {} });
    },
    /** 模拟主进程 → preload 的一帧。 */
    emit(channel, message) {
      for (const listener of handlers.get(channel) ?? []) listener({}, message);
    },
  };
}

test('K1: 生产 preload 的 connect() 直接带 onHostFailed（不需要驱动另补）', () => {
  const ipc = fakeIpc();
  const kernel = createPreloadKernel(ipc);
  assert.equal(typeof kernel.onHostFailed, 'function', 'kernel 顶层仍有 onHostFailed');
  assert.equal(kernel.assets.vendorBase, './vendor/xterm', '资产基址仍由生产 kernel 给');

  const seam = kernel.connect();
  assert.equal(typeof seam.onHostFailed, 'function', 'connect() 返回的 windowBridge 必须带 onHostFailed');
  for (const name of ['rpc', 'events', 'stream', 'onHostFailed', 'onWindowEvent', 'windowCommand']) {
    assert.equal(typeof seam[name], 'function', `seam.${name} must be a function`);
  }
});

test('K1: 启动失败帧在订阅前到达也补发，订阅后按帧送达，退订即停', () => {
  const ipc = fakeIpc();
  const kernel = createPreloadKernel(ipc);
  const seam = kernel.connect();
  const seen = [];

  // 主进程在窗口 did-finish-load 之后才发：渲染层 effect 订阅晚一拍也拿得到最后一条。
  ipc.emit('skylight:host-failed', { code: 'host/start-failed', message: 'boot: cannot bind COM3' });
  const off = seam.onHostFailed((failure) => seen.push(failure));
  assert.deepEqual(seen, [{ code: 'host/start-failed', message: 'boot: cannot bind COM3' }], 'last-frame replay');

  ipc.emit('skylight:host-failed', { code: 'host/start-timeout', message: 'timeout' });
  assert.equal(seen.at(-1).code, 'host/start-timeout');
  off();
  ipc.emit('skylight:host-failed', { code: 'host/start-failed', message: 'ignored' });
  assert.equal(seen.length, 2, '退订之后不再送达');
});

test('K1: connect() 的 rpc / events / stream 仍走生产 IPC 形状', async () => {
  const ipc = fakeIpc();
  const seam = createPreloadKernel(ipc).connect();
  await seam.rpc('sessions.list', { a: 1 }, {});
  assert.equal(ipc.invoked[0][0], 'skylight:rpc');
  assert.equal(ipc.invoked[0][1], 'sessions.list');
  assert.deepEqual(ipc.invoked[0][2], { a: 1 });

  const events = seam.events({ since: 0, query: { client: 'shell' } });
  const eventsSubscribe = ipc.sent.at(-1);
  assert.equal(eventsSubscribe.channel, 'skylight:subscribe');
  assert.equal(eventsSubscribe.payload.kind, 'events');
  assert.equal(eventsSubscribe.payload.since, 0);
  assert.deepEqual(eventsSubscribe.payload.query, { client: 'shell' });
  // 阶段 2A F4/F5：订阅号由 preload 生成，credit 声明本端会按帧回 ACK。
  assert.equal(typeof eventsSubscribe.payload.subscribeId, 'string');
  assert.notEqual(eventsSubscribe.payload.subscribeId, '');
  assert.equal(eventsSubscribe.payload.credit, true);
  const frames = [];
  events.socket.addEventListener('message', (frame) => frames.push(frame));
  const resetPayload = JSON.stringify({ type: 'sessions.reset', data: { sessions: [] } });
  ipc.emit('skylight:events', resetPayload);
  assert.deepEqual(JSON.parse(frames[0].data), { type: 'sessions.reset', data: { sessions: [] } });
  assert.deepEqual(ipc.sent.at(-1), {
    channel: 'skylight:stream-ack',
    payload: { subscribeId: eventsSubscribe.payload.subscribeId, bytes: Buffer.byteLength(resetPayload, 'utf8') },
  });

  seam.stream({ sessionId: 's1' });
  const streamSubscribe = ipc.sent.at(-1);
  assert.equal(streamSubscribe.channel, 'skylight:subscribe');
  assert.equal(streamSubscribe.payload.kind, 'stream');
  assert.equal(streamSubscribe.payload.sessionId, 's1');
  assert.equal(streamSubscribe.payload.credit, true);
  assert.notEqual(streamSubscribe.payload.subscribeId, eventsSubscribe.payload.subscribeId);
});

test('K1: 生产 preload 与驱动 preload 共用同一工厂，驱动页不再自造 skylight 接缝', () => {
  const preload = read('shell/preload.mjs');
  const driverPreload = read('scripts/u36/capture/preload-u36.mjs');
  for (const [file, source] of [['shell/preload.mjs', preload], ['preload-u36.mjs', driverPreload]]) {
    assert.match(source, /import \{ createPreloadKernel \} from '.*preload-kernel\.mjs'/u, `${file} must reuse the factory`);
    assert.match(source, /contextBridge\.exposeInMainWorld\('skylight', createPreloadKernel\(ipcRenderer\)\)/u, `${file} exposes the production kernel`);
  }
  const boot = read('scripts/u36/capture/drive-boot.js');
  assert.ok(!/window\.skylight\s*=/u.test(boot), 'drive-boot must not build a second skylight seam');
  assert.ok(!/onHostFailed/u.test(boot.replace(/\/\*[\s\S]*?\*\//gu, '')), 'drive-boot must not implement onHostFailed');
});

test('K1: 流里的二进制帧还原成 ArrayBuffer（xterm 实时输出不丢字节）', () => {
  const ipc = fakeIpc();
  const seam = createPreloadKernel(ipc).connect();
  const socket = seam.stream({ sessionId: 'ssh-1', transport: 'ssh', query: { screen: '1' } }).socket;
  const frames = [];
  const closes = [];
  socket.addEventListener('message', (frame) => frames.push(frame.data));
  socket.addEventListener('close', (event) => closes.push(event.code));

  // 主进程把 PTY 字节交给 IPC 时是 Uint8Array/Buffer；stringify 会让终端一个字节都拿不到。
  ipc.emit('skylight:stream:ssh-1', Uint8Array.from([27, 91, 50, 74, 65]));
  assert.equal(frames.length, 1);
  assert.ok(frames[0] instanceof ArrayBuffer, 'binary frames must reach the seam as ArrayBuffer');
  assert.deepEqual([...new Uint8Array(frames[0])], [27, 91, 50, 74, 65]);
  // 视图带偏移时只取自己的窗口，不能把整块底层 buffer 都发出去。
  const backing = Uint8Array.from([0, 0, 66, 67, 68, 0]);
  ipc.emit('skylight:stream:ssh-1', backing.subarray(2, 5));
  assert.deepEqual([...new Uint8Array(frames[1])], [66, 67, 68]);

  // 文本帧与关闭信封保持原样。
  ipc.emit('skylight:stream:ssh-1', JSON.stringify({ type: 'ready' }));
  assert.deepEqual(JSON.parse(frames[2]), { type: 'ready' });
  ipc.emit('skylight:stream:ssh-1', { close: true, code: 1008 });
  assert.deepEqual(closes, [1008]);
});
