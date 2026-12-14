import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { registerSerialLogStream, SERIAL_LOG_STREAM_PATH } from '../host/stream.js';
// index.js 会同步加载 serialport 等 native 依赖（Windows 实测约 358ms），必须在
// 测试开始前完成：--test-isolation=none 下测试体内的动态 import 会抢占其他文件
// 的计时窗口（U41 评审 B1：shell-mount 的 60ms /events 断言因此稳定变红）。
import * as mod from '../index.js';

/**
 * U41：按 dsh 0.3.0 的**真实调用形状**验收，而不是只对着假 connection 断言。
 *
 * 0.3.0 的 dsh-host-webserver 在 `server.on('upgrade')` 里先做
 * `webserver/authorize`，被拒的请求回 401/403 后直接关闭；允许的才调用
 * `route.handler(req, socket, head, admission.peer)`（第 4 个参数是 peer）。
 * dsh-client-connection 0.3.0 没有 `admitConnection`。
 *
 * 这里用真 node:http + 真 ws WebSocketServer + 真 socket 复刻这条链路，
 * 不引入真 dsh；0.2.x 的假 connection 用例仍在 stream.test.mjs。
 */

const FRAMEWORK_PEER = Object.freeze({ id: 'desktop-owner' });

/** 复刻 0.3.0 的升级分发：先准入（可用 header 模拟拒绝），再带 peer 调 handler。 */
function createFrameworkWebServer() {
  const routes = new Map();
  const server = createServer((request, response) => {
    response.writeHead(404);
    response.end();
  });
  server.on('upgrade', (request, socket, head) => {
    let route;
    try {
      route = routes.get(new URL(request.url ?? '/', 'http://x').pathname);
    } catch {
      socket.destroy();
      return;
    }
    if (route === undefined) {
      socket.destroy();
      return;
    }
    if (request.headers['x-framework-deny'] === '1') {
      // 0.3.0 拒绝升级的写法：响应后结束 socket，handler 根本不会被调用。
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    Promise.resolve(route.handler(request, socket, head, FRAMEWORK_PEER))
      .catch(() => socket.destroy());
  });
  return {
    server,
    webServer: {
      registerUpgrade(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
}

function withTimeout(promise, label, timeoutMs = 5000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} 超时（${timeoutMs}ms）`)), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

test('dsh 0.3.x：apply 在 connection 没有 admitConnection 时仍能激活并注册两条升级流', async (t) => {
  // index.js 会按 DSH_HOME 解析 SSH/日志目录；指到临时目录，别碰用户档案。
  const home = await mkdtemp(path.join(tmpdir(), 'u41-dsh030-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const effects = [];
  const fetchRoutes = [];
  const upgradeRoutes = [];
  const ctx = {
    effect(callback) {
      const dispose = callback();
      effects.push(dispose);
      return dispose;
    },
    inject() {
      // 可选的 tools 服务不在本次激活路径上。
    },
    // 0.3.x 的 Connection：只剩 fetch 路由注册，没有 admitConnection。
    connection: {
      fetch: {
        register(route) {
          fetchRoutes.push(route);
          return () => {};
        },
      },
    },
    webServer: {
      registerUpgrade(route) {
        upgradeRoutes.push(route);
        return () => {};
      },
      register() {
        return () => {};
      },
    },
  };

  assert.deepEqual(mod.inject, ['connection', 'webServer', 'credentials', 'sessions']);
  assert.doesNotThrow(() => mod.apply(ctx));
  assert.ok(fetchRoutes.length > 0, 'Fetch 路由仍注册');
  assert.deepEqual(upgradeRoutes.map((route) => route.path).sort(), [
    '/serialLog/ssh/terminal/stream',
    '/serialLog/stream',
  ]);

  for (const dispose of effects.reverse()) {
    try {
      await dispose?.();
    } catch {
      // 清理失败不影响断言。
    }
  }
});

test('dsh 0.3.x：真 WebSocket 升级由框架带 peer 调 handler，connection 无 admitConnection 也能收到 snapshot', async (t) => {
  const { server, webServer } = createFrameworkWebServer();
  const subscriptions = [];
  const service = {
    subscribe(sessionId, listener) {
      subscriptions.push(sessionId);
      listener({ type: 'snapshot', session: { id: sessionId, path: 'COM3', baudRate: 115200 }, lines: [] });
      return () => {};
    },
  };
  const cleanupStream = registerSerialLogStream({
    webServer,
    connection: {}, // 0.3.x 没有 admitConnection
    service,
    WebSocketServer,
  });
  t.after(() => cleanupStream());

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const client = new WebSocket(`ws://127.0.0.1:${port}${SERIAL_LOG_STREAM_PATH}?sessionId=session-1`);
  t.after(() => client.terminate());
  const [message] = await withTimeout(once(client, 'message'), '等待 snapshot');
  const frame = JSON.parse(message.toString());
  assert.equal(frame.type, 'snapshot');
  assert.equal(frame.session.id, 'session-1');
  assert.deepEqual(subscriptions, ['session-1']);

  client.close();
  await withTimeout(once(client, 'close'), '等待客户端关闭');
});

test('dsh 0.3.x：框架在进 handler 前拒绝的升级不会触碰插件订阅', async (t) => {
  const { server, webServer } = createFrameworkWebServer();
  let subscribeCalls = 0;
  const service = {
    subscribe() {
      subscribeCalls += 1;
      return () => {};
    },
  };
  const cleanupStream = registerSerialLogStream({
    webServer,
    connection: {},
    service,
    WebSocketServer,
  });
  t.after(() => cleanupStream());

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const client = new WebSocket(
    `ws://127.0.0.1:${port}${SERIAL_LOG_STREAM_PATH}?sessionId=session-1`,
    { headers: { 'x-framework-deny': '1' } },
  );
  client.on('error', () => {
    // 框架拒绝后客户端可能补一个 error；本用例只认 unexpected-response。
  });
  t.after(() => {
    try {
      client.terminate();
    } catch {
      // 已经断开。
    }
  });
  const [, response] = await withTimeout(once(client, 'unexpected-response'), '等待框架 403');
  assert.equal(response.statusCode, 403);
  response.resume();
  assert.equal(subscribeCalls, 0, '被框架拒绝的连接不能进入插件 handler');
});
