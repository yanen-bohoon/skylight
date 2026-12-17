import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElectronShell } from '../shell/main.mjs';
import { FrameCredit, payloadByteLength } from '../shell/frame-flow.js';

/**
 * 阶段 2A F4：Electron 桥的传递背压。
 *
 * 这些用例走真实 `createElectronShell` 注册的 `skylight:subscribe` / `skylight:stream-ack`
 * 处理器（假 electron + 假 sender + 假 carrier），故意**不自动 ACK**：主进程必须在自己
 * 这一层看到「渲染端还没接纳」的在途字节，把队列限住，并在恢复后重新订阅取 Host 快照。
 */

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
    close() { this.markClosed(); }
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

async function makeShell(t, { streamFlow, eventsFlow, argv = ['electron', 'shell/main.mjs', '--shell=never'] } = {}) {
  const appData = mkdtempSync(join(tmpdir(), 'skylight-bridge-bp-'));
  t.after(() => rmSync(appData, { recursive: true, force: true }));
  const electron = fakeElectron(appData);
  const bridge = fakeBridge();
  const warnings = [];
  const shell = await createElectronShell({
    electron: { app: electron.app, BrowserWindow: electron.BrowserWindow, ipcMain: electron.ipcMain },
    argv,
    launchHost: async () => ({ ok: true, mode: 'attach', pid: 42, url: 'http://127.0.0.1:1', token: 'tok' }),
    bridge,
    streamFlow,
    eventsFlow,
    warn: (message) => warnings.push(message),
  });
  t.after(() => {
    electron.app.emit('before-quit');
  });
  return { shell, electron, bridge, warnings };
}

const subscribe = (ipcMain, sender, request) => {
  ipcMain.emit('skylight:subscribe', { sender }, request);
};
const ack = (ipcMain, sender, subscribeId, bytes) => {
  ipcMain.emit('skylight:stream-ack', { sender }, { subscribeId, bytes });
};
const ackPayloads = (ipcMain, sender, subscribeId, payloads) => {
  for (const payload of payloads) ack(ipcMain, sender, subscribeId, payloadByteLength(payload));
};
const unsubscribe = (ipcMain, sender, subscribeId) => {
  ipcMain.emit('skylight:unsubscribe', { sender }, { subscribeId });
};
const streamRequest = (subscribeId, sessionId = 's1') => ({
  kind: 'stream',
  subscribeId,
  credit: true,
  sessionId,
  transport: 'serial',
  query: { client: 'shell' },
});
const dataFrame = (index) => JSON.stringify({ type: 'data', lines: [{ text: `l${index}` }] });
const snapshotFrame = (count) => JSON.stringify({
  type: 'snapshot',
  session: { id: 's1', transport: 'serial', state: 'connected' },
  lines: Array.from({ length: count }, (_, index) => ({ text: `l${index + 1}` })),
});
const frameCountOn = (sender, channel) => sender.sent.filter((entry) => entry.channel === channel).length;

test('F4 流：renderer 不 ACK 时在途字节有界、丢弃记 gap，ACK 回落后重订阅快照恢复', async (t) => {
  const { shell, electron, bridge, warnings } = await makeShell(t, {
    streamFlow: { highWatermarkBytes: 600, lowWatermarkBytes: 150 },
  });
  const sender = fakeSender();
  subscribe(electron.ipcMain, sender, streamRequest('sub-1'));
  const first = bridge.carriers[0];
  assert.equal(first.kind, 'stream');
  assert.equal(first.options.sessionId, 's1');

  const total = 20;
  const sizes = [];
  for (let index = 0; index < total; index += 1) {
    const frame = dataFrame(index);
    sizes.push(payloadByteLength(frame));
    first.socket.emit('message', { data: frame });
  }
  const sentBeforeThrottle = frameCountOn(sender, 'skylight:stream:s1');
  assert.ok(sentBeforeThrottle > 0 && sentBeforeThrottle < total, '必须在额度内送出一部分、其余不送');
  const stats = shell.subscriptionStats();
  assert.ok(stats.maxOutstandingBytes <= 600, `在途峰值 ${stats.maxOutstandingBytes} 不得超过高水位`);
  assert.equal(stats.streamThrottleEpisodes, 1, '一次连续停摆只算一个限流段');
  assert.equal(stats.streamDroppedFrames, total - sentBeforeThrottle);
  assert.equal(stats.streamDroppedLines, total - sentBeforeThrottle, 'data 帧每帧 1 行，gap 行数要跟着记');
  assert.equal(first.socket.closed, 0, '限流期间不关 carrier：继续抽干 Host WS，慢读者不拖住采集');
  assert.ok(warnings.some((line) => line.includes('额度用尽')), 'gap 必须有可查的告警标记');

  // 渲染端恢复：把它确实收到的帧逐条 ACK（带字节数）。回到低水位后主进程重订阅取快照。
  const deliveredBefore = sender.sent
    .filter((entry) => entry.channel === 'skylight:stream:s1')
    .map((entry) => entry.payload);
  ackPayloads(electron.ipcMain, sender, 'sub-1', deliveredBefore);
  assert.equal(bridge.carriers.length, 2, 'ACK 回落后应重订阅一条新 carrier');
  assert.equal(first.socket.closed, 1, '旧 carrier 由重订阅关掉');
  assert.equal(bridge.carriers[1].options.sessionId, 's1');
  assert.equal(shell.subscriptionStats().streamResubscribes, 1);

  // 新 carrier 的首帧是 Host 的权威快照：把限流期间跳过的行整段补回来。
  const snapshot = snapshotFrame(total);
  bridge.carriers[1].socket.emit('message', { data: snapshot });
  const delivered = sender.sent.filter((entry) => entry.channel === 'skylight:stream:s1');
  assert.deepEqual(JSON.parse(delivered.at(-1).payload), JSON.parse(snapshot));
  assert.equal(JSON.parse(delivered.at(-1).payload).lines.length, total, '恢复后视图覆盖 Host 缓冲里的全部行');
  assert.equal(first.socket.listenerCount('message'), 0, '旧 carrier 的监听必须摘掉');
  assert.equal(first.socket.listenerCount('close'), 0);

  // 快照本身也走 credit；ACK 掉它之后，新的实时帧继续送达。
  const deliveredAfter = sender.sent
    .filter((entry) => entry.channel === 'skylight:stream:s1')
    .slice(deliveredBefore.length)
    .map((entry) => entry.payload);
  ackPayloads(electron.ipcMain, sender, 'sub-1', deliveredAfter);
  assert.equal(shell.subscriptionStats().outstandingBytes, 0);
  bridge.carriers[1].socket.emit('message', { data: dataFrame(99) });
  assert.equal(JSON.parse(sender.sent.filter((entry) => entry.channel === 'skylight:stream:s1').at(-1).payload).lines[0].text, 'l99');
  assert.equal(shell.subscriptionStats().throttled, 0);
});

test('F4 events：多帧累计到限必须断开（单帧远小于上限），重连按 since 续接、过期由 Host reset', async (t) => {
  const { shell, electron, bridge } = await makeShell(t, {
    eventsFlow: { highWatermarkBytes: 100, lowWatermarkBytes: 20 },
  });
  const sender = fakeSender();
  subscribe(electron.ipcMain, sender, {
    kind: 'events', subscribeId: 'ev-1', credit: true, since: 7, query: { client: 'shell' },
  });
  const first = bridge.carriers[0];
  assert.equal(first.kind, 'events');
  assert.equal(first.options.since, 7);

  const frames = [1, 2, 3].map((seq) => JSON.stringify({ v: 1, seq, at: seq, type: 'host.state', data: {} }));
  for (const frame of frames) {
    assert.ok(payloadByteLength(frame) < 100, '每个事件帧都远小于总队列上限');
    first.socket.emit('message', { data: frame });
  }
  const deliveredEvents = sender.sent
    .filter((entry) => entry.channel === 'skylight:events')
    .filter((entry) => !(entry.payload !== null && typeof entry.payload === 'object' && entry.payload.close === true));
  assert.ok(deliveredEvents.length >= 1 && deliveredEvents.length < frames.length,
    '上限必须按累计在途字节判：单帧都合格，累计到限也要断开');
  assert.equal(first.socket.closed, 1, 'release 会关掉这条 carrier');
  const last = sender.sent.filter((entry) => entry.channel === 'skylight:events').at(-1);
  assert.deepEqual(last.payload, { close: true, code: 1013, reason: 'backpressure' });
  const stats = shell.subscriptionStats();
  assert.equal(stats.eventsBackpressureCloses, 1);
  assert.equal(stats.active, 0, '断开后订阅必须释放，绝不能留着占 Host 事件连接');
  assert.ok(stats.maxOutstandingBytes <= 100);

  // 客户端把「最后真正收到的 seq」当 since 重连；主进程原样转给 Host。
  const lastSeq = JSON.parse(deliveredEvents.at(-1).payload).seq;
  subscribe(electron.ipcMain, sender, {
    kind: 'events', subscribeId: 'ev-2', credit: true, since: lastSeq, query: { client: 'shell' },
  });
  assert.equal(bridge.carriers.length, 2);
  assert.equal(bridge.carriers[1].options.since, lastSeq, '重连必须带 since 游标');
  bridge.carriers[1].socket.emit('message', {
    data: JSON.stringify({ v: 1, seq: 0, at: 0, type: 'sessions.reset', data: { sessions: [], head: 2 } }),
  });
  assert.equal(JSON.parse(sender.sent.filter((entry) => entry.channel === 'skylight:events').at(-1).payload).type, 'sessions.reset');
});

test('F4 慢读者不拖住采集也不影响其它订阅：A 限流时 B 的顺序/内容不变', async (t) => {
  const { shell, electron, bridge } = await makeShell(t, {
    streamFlow: { highWatermarkBytes: 300, lowWatermarkBytes: 75 },
  });
  const sender = fakeSender();
  subscribe(electron.ipcMain, sender, streamRequest('slow-a', 's1'));
  subscribe(electron.ipcMain, sender, streamRequest('fast-b', 's2'));
  const slow = bridge.carriers[0];
  const fast = bridge.carriers[1];

  for (let index = 0; index < 10; index += 1) slow.socket.emit('message', { data: dataFrame(index) });
  assert.equal(shell.subscriptionStats().throttled, 1);
  // 慢读者停摆期间，Host 侧仍被抽干（帧都到达了主进程），另一条流照常逐帧送达。
  // B 是快读者：每帧立即 ACK，它的额度永远不会被 A 的停摆拖住。
  for (let index = 0; index < 10; index += 1) {
    const frame = dataFrame(100 + index);
    fast.socket.emit('message', { data: frame });
    ackPayloads(electron.ipcMain, sender, 'fast-b', [frame]);
  }
  const fromB = sender.sent.filter((entry) => entry.channel === 'skylight:stream:s2');
  assert.deepEqual(fromB.map((entry) => JSON.parse(entry.payload).lines[0].text), Array.from({ length: 10 }, (_, index) => `l${100 + index}`));
  assert.equal(fast.socket.closed, 0, 'B 不能被 A 的限流误伤');

  // A 恢复（ACK + 快照）后，B 的内容与顺序不因 A 的重订阅改变。
  const fromABefore = sender.sent
    .filter((entry) => entry.channel === 'skylight:stream:s1')
    .map((entry) => entry.payload);
  ackPayloads(electron.ipcMain, sender, 'slow-a', fromABefore);
  assert.equal(bridge.carriers.length, 3, '只有 A 重订阅；B 仍是最初那条 carrier');
  assert.equal(bridge.carriers[2].options.sessionId, 's1');
  bridge.carriers[2].socket.emit('message', { data: snapshotFrame(10) });
  assert.equal(fast.socket.closed, 0);
  assert.deepEqual(
    sender.sent.filter((entry) => entry.channel === 'skylight:stream:s2'),
    fromB,
    'A 的恢复不得改动 B 已送达的序列',
  );
  const stats = shell.subscriptionStats();
  assert.equal(stats.active, 2);
  assert.equal(stats.throttled, 0);
  const dataDeliveredOnA = sender.sent
    .filter((entry) => entry.channel === 'skylight:stream:s1')
    .filter((entry) => typeof entry.payload === 'string' && JSON.parse(entry.payload).type === 'data')
    .length;
  assert.equal(
    stats.streamDroppedFrames + dataDeliveredOnA,
    10,
    '慢读者停摆期间主进程仍把 Host 的每一帧都读走了：送达 + 丢弃 = 提供总数',
  );
});

test('F4 额度按 UTF-8 字节计：中文不会被 UTF-16 码元低报，单帧超限仍能发出一次', () => {
  const text = JSON.stringify({ type: 'data', lines: [{ text: '温度' }] });
  assert.ok(payloadByteLength(text) > text.length, 'UTF-8 字节数必须大于 UTF-16 码元数');
  const flow = new FrameCredit({ highWatermarkBytes: 100, lowWatermarkBytes: 20 });
  assert.equal(flow.canSend(150), true, '在途为 0 时允许一个超大单帧，否则永远发不出第一帧');
  flow.noteSent(150);
  assert.equal(flow.maxOutstandingBytes, 150);
  assert.equal(flow.canSend(1), false, '超出高水位后下一帧必须等 ACK');
  flow.noteAck(150);
  assert.equal(flow.outstandingBytes, 0);
  assert.equal(flow.atLowWater(), true);
});

test('F4 SSH 终端：二进制输出可丢、screen/state 控制帧照送，恢复靠 screen 重放', async (t) => {
  const { shell, electron, bridge } = await makeShell(t, {
    streamFlow: { highWatermarkBytes: 100, lowWatermarkBytes: 20 },
  });
  const sender = fakeSender();
  subscribe(electron.ipcMain, sender, {
    kind: 'stream', subscribeId: 'ssh-1', credit: true, sessionId: 'ssh-9', transport: 'ssh', query: { screen: '1' },
  });
  const first = bridge.carriers[0];
  assert.equal(first.options.transport, 'ssh');
  assert.equal(first.options.query.screen, '1');

  first.socket.emit('message', { data: Uint8Array.from({ length: 60 }, (_, index) => index) });
  first.socket.emit('message', { data: Uint8Array.from({ length: 60 }, (_, index) => index) });
  assert.equal(shell.subscriptionStats().streamDroppedFrames, 1, '第二块二进制在额度外，必须丢');
  const state = JSON.stringify({ type: 'state', state: 'connected' });
  first.socket.emit('message', { data: state });
  const delivered = sender.sent.filter((entry) => entry.channel === 'skylight:stream:ssh-9');
  assert.equal(delivered.at(-1).payload, state, '限流态下 state 控制帧仍要送达');

  // ACK 掉两块在途帧后重订阅；新连接用 screen=1 的首帧重建终端画面。
  ackPayloads(electron.ipcMain, sender, 'ssh-1', delivered.map((entry) => entry.payload));
  assert.equal(bridge.carriers.length, 2);
  assert.equal(bridge.carriers[1].options.query.screen, '1');
  const screen = JSON.stringify({ type: 'screen', data: 'serialized-screen' });
  bridge.carriers[1].socket.emit('message', { data: screen });
  assert.equal(sender.sent.filter((entry) => entry.channel === 'skylight:stream:ssh-9').at(-1).payload, screen);
  ack(electron.ipcMain, sender, 'ssh-1', payloadByteLength(screen));
  assert.equal(shell.subscriptionStats().active, 1);
});

test('F4 未声明 credit 的旧订阅保持直送（兼容拿不到 ACK 的旧 driver）', async (t) => {
  const { shell, electron, bridge } = await makeShell(t, {
    streamFlow: { highWatermarkBytes: 40, lowWatermarkBytes: 10 },
  });
  const sender = fakeSender();
  subscribe(electron.ipcMain, sender, { kind: 'stream', sessionId: 'legacy', transport: 'serial', query: {} });
  const carrier = bridge.carriers[0];
  for (let index = 0; index < 10; index += 1) carrier.socket.emit('message', { data: dataFrame(index) });
  assert.equal(frameCountOn(sender, 'skylight:stream:legacy'), 10);
  assert.equal(shell.subscriptionStats().legacy, 1);
  assert.equal(shell.subscriptionStats().maxOutstandingBytes, 0);
});

test('F5 加固：非主 frame 的订阅/ACK/RPC 被拒绝（返回既有 host/unauthorized）', async (t) => {
  const { shell, electron, bridge } = await makeShell(t);
  const sender = fakeSender();
  const foreign = { sender, senderFrame: { parent: {} } };
  electron.ipcMain.emit('skylight:subscribe', foreign, streamRequest('sub-foreign'));
  assert.equal(bridge.carriers.length, 0, '子 frame 的订阅不得建立 Host carrier');
  // 先建一条合法订阅，再用子 frame 发 ACK：额度不能被扣掉。
  subscribe(electron.ipcMain, sender, streamRequest('sub-ok'));
  const carrier = bridge.carriers[0];
  carrier.socket.emit('message', { data: dataFrame(1) });
  const outstanding = shell.subscriptionStats().outstandingBytes;
  assert.ok(outstanding > 0);
  electron.ipcMain.emit('skylight:stream-ack', foreign, { subscribeId: 'sub-ok', bytes: outstanding });
  assert.equal(shell.subscriptionStats().outstandingBytes, outstanding, '子 frame 的 ACK 不得扣减主 frame 订阅的额度');
  unsubscribe(electron.ipcMain, sender, 'sub-ok');

  const rpc = electron.ipcMain.handlers.get('skylight:rpc');
  const answer = await rpc(foreign, 'sessions.list', {}, {});
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, 'host/unauthorized');
});
