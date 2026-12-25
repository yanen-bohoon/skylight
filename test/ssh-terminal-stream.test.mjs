import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerSshTerminalStream, SSH_TERMINAL_STREAM_PATH } from '../host/ssh-terminal-stream.js';
import { SerialLogService } from '../host/serial-service.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';
import { GLOBAL_SCOPE as GLOBAL } from '../host/project-scope.js';
import { HUMAN_CAPABILITIES } from '../host/client-identity.js';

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
    this.options = [];
    this.closeCalls = [];
    this.handlers = new Map();
    this.bufferedAmount = 0;
  }

  on(event, handler) {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  send(payload, options) {
    this.sent.push(payload);
    this.options.push(options);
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

function createHarness({ connection: connectionOverride, scopeOfRequest } = {}) {
  const harness = { releaseCalls: 0 };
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
      return {
        peer: { id: 'peer-1' },
        release: () => {
          harness.releaseCalls += 1;
          harness.released = true;
        },
      };
    },
  };
  const service = {
    subscribeTerminal(sessionId, listener, options) {
      subscriptions.push({ sessionId, listener, scope: options?.scope });
      listener({
        type: 'ready',
        session: { id: sessionId, transport: 'ssh', terminal: true, host: 'h', user: 'u', port: 22 },
        cols: 120,
        rows: 30,
      });
      listener({ type: 'output', chunk: Buffer.from('prompt$ '), replay: true });
      return () => {
        harness.unsubscribed = true;
      };
    },
  };

  return {
    harness,
    routes,
    subscriptions,
    cleanup: registerSshTerminalStream({
      webServer,
      connection,
      service,
      WebSocketServer: FakeWebSocketServer,
      ...(scopeOfRequest === undefined ? {} : { scopeOfRequest }),
    }),
  };
}

test('ssh terminal stream: registers the exact path and sends raw output as binary frames', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  assert.equal(h.routes.length, 1);
  assert.equal(h.routes[0].path, SSH_TERMINAL_STREAM_PATH);

  const socket = new FakeSocket();
  await h.routes[0].handler(
    { url: '/serialLog/ssh/terminal/stream?devSessionId=ssh-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
  );

  assert.equal(h.subscriptions.length, 1);
  assert.equal(h.subscriptions[0].sessionId, 'ssh-1');
  const ws = FakeWebSocketServer.instances[0].lastSocket;
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    type: 'ready',
    session: { id: 'ssh-1', transport: 'ssh', terminal: true, host: 'h', user: 'u', port: 22 },
    cols: 120,
    rows: 30,
  });
  assert.equal(Buffer.isBuffer(ws.sent[1]), true);
  assert.equal(ws.sent[1].toString('utf8'), 'prompt$ ');
  assert.deepEqual(ws.options[1], { binary: true });

  h.subscriptions[0].listener({ type: 'output', chunk: Buffer.from('init\r\n') });
  assert.equal(ws.sent[2].toString('utf8'), 'init\r\n');
  assert.deepEqual(ws.options[2], { binary: true });

  h.subscriptions[0].listener({ type: 'exit', code: 0, signal: null });
  assert.equal(JSON.parse(ws.sent[3]).type, 'exit');

  ws.emit('close');
  assert.equal(h.harness.unsubscribed, true);
  assert.equal(h.harness.released, true);
  h.cleanup();
  assert.equal(ws.closed ?? false, false);
  assert.equal(FakeWebSocketServer.instances[0].closed, true);
  assert.equal(h.harness.routeDisposed, true);
});

test('ssh terminal stream: real session + service sends PTY bytes over the binary WebSocket and close cleans up', async () => {
  FakeWebSocketServer.instances.length = 0;
  const fake = createFakeTerminalTransportFactory();
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: fake.factory,
    }),
  });
  const session = await service.openSshTerminal({ host: 'buildbox.example', user: 'dev', cols: 120, rows: 30, projectKey: 'proj-a' });
  const routes = [];
  const webServer = {
    registerUpgrade(route) {
      routes.push(route);
      return () => {};
    },
  };
  const cleanup = registerSshTerminalStream({
    webServer,
    connection: { admitConnection: () => ({ peer: {}, release: () => {} }) },
    service,
    WebSocketServer: FakeWebSocketServer,
  });
  const socket = new FakeSocket();
  await routes[0].handler(
    { url: `${SSH_TERMINAL_STREAM_PATH}?devSessionId=${session.id}&projectKey=proj-a` },
    socket,
    Buffer.alloc(0),
  );
  const ws = FakeWebSocketServer.instances[0].lastSocket;
  assert.equal(JSON.parse(ws.sent[0]).type, 'ready');
  const binaryText = () => ws.sent
    .filter((payload) => Buffer.isBuffer(payload))
    .map((payload) => payload.toString('utf8'))
    .join('');
  fake.transports[0].emitData('dev@buildbox:~$ ');
  assert.equal(binaryText(), 'dev@buildbox:~$ ');

  await service.writeTerminalInput(session.id, 'echo hi\r', { capabilities: HUMAN_CAPABILITIES });
  assert.equal(fake.transports[0].writtenText(), 'echo hi\r');
  fake.transports[0].emitData('hi\r\n');
  assert.equal(binaryText(), 'dev@buildbox:~$ hi\r\n');

  const screenFrame = ws.sent.map((payload) => {
    try {
      return JSON.parse(payload);
    } catch {
      return null;
    }
  }).find((frame) => frame?.type === 'screen');
  assert.ok(screenFrame, 'a late subscriber also receives the serialized screen snapshot');
  assert.equal(typeof screenFrame.snapshot, 'string');

  await service.close(session.id, { scope: GLOBAL });
  const exitFrame = ws.sent.map((payload) => {
    try {
      return JSON.parse(payload);
    } catch {
      return null;
    }
  }).find((frame) => frame?.type === 'exit');
  assert.ok(exitFrame);
  assert.equal(exitFrame.reason, 'closed');
  cleanup();
});

test('ssh terminal stream: skips raw output when the socket is backpressured', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  const socket = new FakeSocket();
  await h.routes[0].handler(
    { url: '/serialLog/ssh/terminal/stream?devSessionId=ssh-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
  );
  const ws = FakeWebSocketServer.instances[0].lastSocket;
  const before = ws.sent.length;
  ws.bufferedAmount = 9 * 1024 * 1024;
  h.subscriptions[0].listener({ type: 'output', chunk: Buffer.from('dropped') });
  assert.equal(ws.sent.length, before, 'backpressured binary output must be skipped');
  h.subscriptions[0].listener({ type: 'exit', code: 0, signal: null });
  assert.equal(JSON.parse(ws.sent[before]).type, 'exit', 'control frames are still delivered');
  h.cleanup();
});

test('ssh terminal stream: missing session closes with 1008, unauthenticated upgrade with 401', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  const missingSocket = new FakeSocket();
  await h.routes[0].handler(
    { url: '/serialLog/ssh/terminal/stream?projectKey=proj-a' },
    missingSocket,
    Buffer.alloc(0),
  );
  const ws = FakeWebSocketServer.instances[0].lastSocket;
  assert.deepEqual(ws.closeCalls, [{ code: 1008, reason: 'session not found' }]);
  assert.equal(h.harness.released, true);

  const deniedHarness = (() => {
    const routes = [];
    const webServer = {
      registerUpgrade(route) {
        routes.push(route);
        return () => {};
      },
    };
    return {
      routes,
      cleanup: registerSshTerminalStream({
        webServer,
        connection: {
          admitConnection: () => ({ rejection: 401 }),
        },
        service: { subscribeTerminal: () => () => {} },
        WebSocketServer: FakeWebSocketServer,
      }),
    };
  })();
  const deniedSocket = new FakeSocket();
  await deniedHarness.routes[0].handler({ url: '/serialLog/ssh/terminal/stream?devSessionId=x' }, deniedSocket, Buffer.alloc(0));
  assert.match(deniedSocket.writes[0], /^HTTP\/1\.1 401 /);
  assert.equal(deniedSocket.destroyed, true);
  deniedHarness.cleanup();
  h.cleanup();
});

test('ssh terminal stream: rejects a 403 admission with 403 and never upgrades', async () => {
  FakeWebSocketServer.instances.length = 0;
  const routes = [];
  const webServer = {
    registerUpgrade(route) {
      routes.push(route);
      return () => {};
    },
  };
  const cleanup = registerSshTerminalStream({
    webServer,
    connection: { admitConnection: () => ({ rejection: 403 }) },
    service: { subscribeTerminal: () => () => {} },
    WebSocketServer: FakeWebSocketServer,
  });
  const socket = new FakeSocket();
  await routes[0].handler({ url: '/serialLog/ssh/terminal/stream?devSessionId=x' }, socket, Buffer.alloc(0));

  assert.match(socket.writes[0], /^HTTP\/1\.1 403 /);
  assert.equal(socket.destroyed, true);
  assert.equal(FakeWebSocketServer.instances[0].upgrade, null);
  cleanup();
});

test('ssh terminal stream: dsh 0.2.x release runs exactly once across raw socket close and ws close', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness();
  const socket = new FakeSocket();

  await h.routes[0].handler(
    { url: '/serialLog/ssh/terminal/stream?devSessionId=ssh-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
  );
  assert.equal(h.harness.releaseCalls, 0);

  socket.destroy();
  assert.equal(h.harness.releaseCalls, 1);
  FakeWebSocketServer.instances[0].lastSocket.emit('close');
  assert.equal(h.harness.releaseCalls, 1);
  h.cleanup();
});

test('ssh terminal stream: dsh 0.3.x framework admission upgrades with the fourth peer argument and never releases', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({ connection: { fetch: { register() {} } } });
  const socket = new FakeSocket();

  await h.routes[0].handler(
    { url: '/serialLog/ssh/terminal/stream?devSessionId=ssh-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
    { id: 'peer-1' },
  );

  const wss = FakeWebSocketServer.instances[0];
  assert.notEqual(wss.upgrade, null);
  assert.equal(h.subscriptions.length, 1);
  wss.lastSocket.emit('close');
  assert.equal(h.harness.releaseCalls, 0);
  h.cleanup();
});

test('ssh terminal stream: dsh 0.3.x framework admission accepts an undefined peer value', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({ connection: {} });
  const socket = new FakeSocket();

  await h.routes[0].handler(
    { url: '/serialLog/ssh/terminal/stream?devSessionId=ssh-1&projectKey=proj-a' },
    socket,
    Buffer.alloc(0),
    undefined,
  );

  assert.notEqual(FakeWebSocketServer.instances[0].upgrade, null);
  assert.equal(h.subscriptions.length, 1);
  h.cleanup();
});

test('ssh terminal stream: neither admission capability throws a clear TypeError', async () => {
  FakeWebSocketServer.instances.length = 0;
  const h = createHarness({ connection: {} });
  const socket = new FakeSocket();

  await assert.rejects(
    h.routes[0].handler({ url: '/serialLog/ssh/terminal/stream?devSessionId=ssh-1&projectKey=proj-a' }, socket, Buffer.alloc(0)),
    /registerSshTerminalStream requires connection\.admitConnection .*fourth peer argument/,
  );
  assert.equal(FakeWebSocketServer.instances[0].upgrade, null);
  h.cleanup();
});

/** 同 `stream.test.mjs`：独立主机按令牌定作用域，查询串的 projectKey 不生效。 */
test('ssh terminal stream: a token-scoped caller reads with the token scope, not the query key', async () => {
  FakeWebSocketServer.instances.length = 0;
  const globalScope = Object.freeze({ level: 'global', projectKey: null, dshSessionId: null });
  const h = createHarness({ scopeOfRequest: () => globalScope });
  await h.routes[0].handler(
    { url: '/serialLog/ssh/terminal/stream?devSessionId=ssh-9&projectKey=someone-else' },
    new FakeSocket(),
    Buffer.alloc(0),
  );
  assert.equal(h.subscriptions.length, 1);
  assert.deepEqual(h.subscriptions[0].scope, globalScope);
  h.cleanup();
});

test('ssh terminal stream: D9 rejects missing/uncategorized projectKey when no token scope hook is present', async () => {
  for (const suffix of ['', '&projectKey=uncategorized']) {
    FakeWebSocketServer.instances.length = 0;
    const h = createHarness();
    const socket = new FakeSocket();
    await h.routes[0].handler(
      { url: `/serialLog/ssh/terminal/stream?devSessionId=ssh-1${suffix}` },
      socket,
      Buffer.alloc(0),
    );
    assert.match(socket.writes[0], /^HTTP\/1\.1 400 /, `suffix=${suffix}`);
    assert.equal(h.subscriptions.length, 0, '不得订阅任何会话');
    assert.equal(h.harness.released, true);
    h.cleanup();
  }
});
