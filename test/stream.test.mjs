import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerChannelStream, CHANNEL_STREAM_PATH } from '../host/stream.js';

class FakeSocket {
  constructor() {
    this.writes = [];
    this.destroyed = false;
    this.closeHandlers = [];
  }

  write(text) {
    this.writes.push(text);
  }

  once(event, handler) {
    if (event === 'close') this.closeHandlers.push(handler);
  }

  destroy() {
    this.destroyed = true;
    for (const handler of this.closeHandlers.splice(0)) handler();
  }
}

class FakeWebSocket {
  constructor() {
    this.sent = [];
    this.closeCalls = [];
    this.handlers = new Map();
  }

  on(event, handler) {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  send(payload) {
    this.sent.push(payload);
  }

  close(code, reason) {
    this.closeCalls.push({ code, reason });
  }

  emit(event) {
    for (const handler of this.handlers.get(event) ?? []) handler();
  }
}

class FakeWebSocketServer {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.closed = false;
    this.upgrade = null;
    FakeWebSocketServer.instances.push(this);
  }

  handleUpgrade(request, socket, head, callback) {
    this.upgrade = { request, socket, head };
    const ws = new FakeWebSocket();
    this.lastSocket = ws;
    callback(ws);
  }

  close() {
    this.closed = true;
  }
}

function createHarness({ admission, connection: connectionOverride, scopeOfRequest } = {}) {
  const harness = { releaseCalls: 0 };
  const actualAdmission = admission === undefined
    ? {
        peer: { id: 'peer-1' },
        release: () => {
          harness.releaseCalls += 1;
          harness.released = true;
        },
      }
    : admission;
  const routes = [];
  const subscriptions = [];
  const webServer = {
    registerUpgrade(route) {
      routes.push(route);
      return () => {
        harness.routeDisposed = true;
      };
    },
  };
  const connection = connectionOverride ?? {
    admitConnection() {
      return actualAdmission;
    },
  };
  const service = {
    subscribe(sessionId, listener, options) {
      subscriptions.push({ sessionId, listener, scope: options?.scope });
      listener({ type: 'snapshot', session: { id: sessionId, path: 'COM3', baudRate: 115200 }, lines: [] });
      return () => {
        harness.unsubscribed = true;
      };
    },
  };

  return {
    harness,
    routes,
    subscriptions,
    webServer,
    connection,
    service,
    cleanup: registerChannelStream({
      webServer,
      connection,
      service,
      WebSocketServer: FakeWebSocketServer,
      ...(scopeOfRequest === undefined ? {} : { scopeOfRequest }),
    }),
  };
}

test('stream: registers the exact upgrade path and bridges session frames to the socket', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  assert.equal(h.routes.length, 1);
  assert.equal(h.routes[0].path, CHANNEL_STREAM_PATH);
  assert.equal(typeof h.routes[0].handler, 'function');

  const socket = new FakeSocket();
  await h.routes[0].handler(
    { url: '/channel/stream?devSessionId=session-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
  );

  assert.equal(h.subscriptions.length, 1);
  assert.equal(h.subscriptions[0].sessionId, 'session-1');
  const wss = FakeWebSocketServer.instances[0];
  assert.deepEqual(wss.options, { noServer: true });
  assert.equal(wss.lastSocket.sent.length, 1);
  assert.equal(JSON.parse(wss.lastSocket.sent[0]).type, 'snapshot');

  h.subscriptions[0].listener({ type: 'data', lines: [{ text: 'hello', hostTime: 1 }] });
  // Existing fields keep their exact meaning; the stream accounting is additive.
  assert.deepEqual(
    JSON.parse(wss.lastSocket.sent[1]),
    {
      devSessionId: 'session-1',
      channelId: 'session-1:serial',
      source: 'serial',
      projectKey: 'proj-a',
      targetDeviceId: null,
      executionHostId: null,
      type: 'data',
      lines: [{ text: 'hello', hostTime: 1 }],
      streamSeq: 2,
      streamLines: 1,
      streamDroppedFrames: 0,
      streamDroppedControlFrames: 0,
      streamDroppedLines: 0,
    },
  );

  wss.lastSocket.emit('close');
  assert.equal(h.harness.unsubscribed, true);
  assert.equal(h.harness.released, true);

  h.cleanup();
  assert.equal(wss.closed, true);
  assert.equal(h.harness.routeDisposed, true);
});

test('stream: rejects an unauthenticated upgrade with 401 and never upgrades', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({ admission: { rejection: 401 } });
  const socket = new FakeSocket();

  await h.routes[0].handler({ url: '/channel/stream' }, socket, Buffer.alloc(0));

  assert.equal(socket.writes.length, 1);
  assert.match(socket.writes[0], /^HTTP\/1\.1 401 /);
  assert.equal(socket.destroyed, true);
  const wss = FakeWebSocketServer.instances[0];
  assert.equal(wss.upgrade, null);
});

test('stream: closes a missing session with code 1008 and releases the admission', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  const socket = new FakeSocket();

  await h.routes[0].handler({ url: '/channel/stream?projectKey=proj-a' }, socket, Buffer.alloc(0));

  const wss = FakeWebSocketServer.instances[0];
  assert.deepEqual(wss.lastSocket.closeCalls, [{ code: 1008, reason: 'session not found' }]);
  assert.equal(h.subscriptions.length, 0);
  assert.equal(h.harness.released, true);
});

test('stream: closes with 1008 when service.subscribe throws', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  h.service.subscribe = () => {
    throw new Error('session/not-found');
  };

  const socket = new FakeSocket();
  await h.routes[0].handler(
    { url: '/channel/stream?devSessionId=missing&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
  );

  const wss = FakeWebSocketServer.instances.at(-1);
  assert.deepEqual(wss.lastSocket.closeCalls, [{ code: 1008, reason: 'session not found' }]);
  assert.equal(h.harness.released, true);
});

test('stream: rejects an invalid admission shape with 403', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({ admission: null });
  const socket = new FakeSocket();

  await h.routes[0].handler({ url: '/channel/stream' }, socket, Buffer.alloc(0));

  assert.match(socket.writes[0], /^HTTP\/1\.1 403 /);
  assert.equal(socket.destroyed, true);
  assert.equal(FakeWebSocketServer.instances[0].upgrade, null);
});

test('stream: rejects a 403 admission with 403', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({ admission: { rejection: 403 } });
  const socket = new FakeSocket();

  await h.routes[0].handler({ url: '/channel/stream?devSessionId=s&projectKey=proj-a' }, socket, Buffer.alloc(0));

  assert.match(socket.writes[0], /^HTTP\/1\.1 403 /);
  assert.equal(socket.destroyed, true);
  assert.equal(FakeWebSocketServer.instances[0].upgrade, null);
});

test('stream: rejects with 403 when admitConnection itself throws', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({
    connection: {
      admitConnection() {
        throw new Error('admission failed');
      },
    },
  });
  const socket = new FakeSocket();

  await h.routes[0].handler({ url: '/channel/stream?devSessionId=s&projectKey=proj-a' }, socket, Buffer.alloc(0));

  assert.match(socket.writes[0], /^HTTP\/1\.1 403 /);
  assert.equal(socket.destroyed, true);
  assert.equal(FakeWebSocketServer.instances[0].upgrade, null);
});

test('stream: dsh 0.2.x release runs exactly once across raw socket close and ws close', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  const socket = new FakeSocket();

  await h.routes[0].handler(
    { url: '/channel/stream?devSessionId=session-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
  );
  assert.equal(h.harness.releaseCalls, 0);

  // 传输层断开：release 挂在原始 socket 的 close 上。
  socket.destroy();
  assert.equal(h.harness.releaseCalls, 1);
  // WebSocket 随后也会 close；cleanup 再调一次也必须被幂等守卫挡住。
  FakeWebSocketServer.instances[0].lastSocket.emit('close');
  assert.equal(h.harness.releaseCalls, 1);
  h.cleanup();
});

test('stream: dsh 0.3.x framework admission upgrades with the fourth peer argument and never releases', async () => {
  FakeWebSocketServer.instances.length = 0;
  // 0.3.x 的 Connection 没有 admitConnection，但有 fetch 路由注册。
  const h = createHarness({ connection: { fetch: { register() {} } } });
  const socket = new FakeSocket();

  await h.routes[0].handler(
    { url: '/channel/stream?devSessionId=session-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
    { id: 'peer-1' },
  );

  const wss = FakeWebSocketServer.instances[0];
  assert.notEqual(wss.upgrade, null);
  assert.equal(h.subscriptions.length, 1);
  assert.equal(socket.destroyed, false);
  wss.lastSocket.emit('close');
  // 框架拥有 Peer：插件没有可释放的东西，也不该重复释放。
  assert.equal(h.harness.releaseCalls, 0);
  h.cleanup();
});

test('stream: dsh 0.3.x framework admission accepts an undefined peer value', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({ connection: {} });
  const socket = new FakeSocket();

  // 第 4 个参数位存在即可：anonymous 路由允许 peer 为 undefined。
  await h.routes[0].handler(
    { url: '/channel/stream?devSessionId=session-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
    undefined,
  );

  assert.notEqual(FakeWebSocketServer.instances[0].upgrade, null);
  assert.equal(h.subscriptions.length, 1);
  h.cleanup();
});

test('stream: neither admission capability throws a clear TypeError', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({ connection: {} });
  const socket = new FakeSocket();

  // 0.2.x 的三参数调用 + 没有 admitConnection：不能把未准入的连接放行。
  await assert.rejects(
    h.routes[0].handler({ url: '/channel/stream?devSessionId=s&projectKey=proj-a' }, socket, Buffer.alloc(0)),
    /registerChannelStream requires connection\.admitConnection .*fourth peer argument/,
  );
  assert.equal(FakeWebSocketServer.instances[0].upgrade, null);
  h.cleanup();
});

/**
 * 独立主机的流按**令牌**定作用域：root 令牌 = global，查询串里的 projectKey 不生效。
 *
 * 2026-12-14 端到端验收的事故：壳（root 令牌）连 `/channel/stream` 时模型按 global
 * 作用域不带 projectKey，流这边却把「没给项目」当成默认项目——会话不在默认项目里，
 * `subscribe` 直接抛「session not found」，1008 关流，面板永远 0 行。
 */
test('stream: a token-scoped caller reads with the token scope, not the query projectKey', async () => {
  FakeWebSocketServer.instances.length = 0;
  const globalScope = Object.freeze({ level: 'global', projectKey: null, dshSessionId: null });
  const h = createHarness({ scopeOfRequest: () => globalScope });
  await h.routes[0].handler(
    { url: '/channel/stream?devSessionId=serial-log-9&projectKey=someone-else' },
    new FakeSocket(),
    Buffer.alloc(0),
  );
  assert.equal(h.subscriptions.length, 1);
  assert.deepEqual(h.subscriptions[0].scope, globalScope, '查询串的 projectKey 不能改写令牌作用域');
  h.cleanup();
});

test('stream: without a token scope hook the query projectKey still selects the scope (DSH path)', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  await h.routes[0].handler(
    { url: '/channel/stream?devSessionId=session-1&projectKey=proj-a' },
    new FakeSocket(),
    Buffer.alloc(0),
  );
  assert.equal(h.subscriptions.length, 1);
  assert.equal(h.subscriptions[0].scope.level, 'project');
  assert.equal(h.subscriptions[0].scope.projectKey, 'proj-a');
  h.cleanup();
});

test('stream: D9 rejects missing/uncategorized projectKey when no token scope hook is present', async () => {
  for (const suffix of ['', '&projectKey=uncategorized', '&projectKey=uncategorized&projectKey=proj-a']) {
    FakeWebSocketServer.instances.length = 0;
    const h = createHarness();
    const socket = new FakeSocket();
    await h.routes[0].handler(
      { url: `/channel/stream?devSessionId=session-1${suffix}` },
      socket,
      Buffer.alloc(0),
    );
    assert.match(socket.writes[0], /^HTTP\/1\.1 400 /, `suffix=${suffix}`);
    assert.equal(h.subscriptions.length, 0, '不得订阅任何会话');
    assert.equal(h.harness.released, true);
    h.cleanup();
  }
});
