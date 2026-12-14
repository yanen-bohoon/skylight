import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as mod from '../index.js';
import { PORT_LIST_ACTION } from '../client-src/lib/transport.js';
import {
  createSerialLogFetchHandler,
  SERIAL_LOG_ALIAS_ROUTES,
  SERIAL_LOG_ROUTES,
} from '../host/rpc.js';
import { failure } from '../host/operation-result.js';

/**
 * U57 返工 B1/B2：用**真实路由清单 + 真实注册面 + 真实 Fetch 处理器**验收，
 * 不用 test/client-harness.mjs 的假动作表（它恰好也认 `ports.list`，会遮住
 * 「客户端会发、宿主没注册」的缺口）。
 */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 语义复刻自 dsh-client-connection 0.3.0 `src/client/rpc.ts:138-167`
 * （构建产物 `lib/client.browser.js` 的 `parseConnectionResponse`）：
 *
 *   - 成功：`{ rpcId, result: { ok: true, value } }`
 *   - 失败：`error.code`/`error.message` 必须是字符串，且 `error.details` 必须是
 *     record，否则抛 `TypeError: connection: invalid server-response failure`。
 *
 * 这里只复刻容错相关的判断，不复制 0.3 的 uuid/多段响应等无关逻辑。
 */
function parseConnectionResponse(value) {
  if (!isRecord(value) || typeof value.rpcId !== 'string') {
    throw new TypeError('connection: invalid server-response');
  }
  const result = value.result;
  if (!isRecord(result)) throw new TypeError('connection: invalid server-response result');
  if (result.ok === true) {
    return { rpcId: value.rpcId, result: { ok: true, value: result.value } };
  }
  if (result.ok !== false || !isRecord(result.error)) {
    throw new TypeError('connection: invalid server-response result');
  }
  const error = result.error;
  if (typeof error.code !== 'string' || typeof error.message !== 'string' || !isRecord(error.details)) {
    throw new TypeError('connection: invalid server-response failure');
  }
  return {
    rpcId: value.rpcId,
    result: { ok: false, error: { code: error.code, message: error.message, details: error.details } },
  };
}

function clientRequest(action, payload = {}) {
  return new Request(new URL(`/api/${action}`, 'http://dsh.test'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: `rpc-${action}`,
      method: action,
      payload,
    }),
  });
}

/** 按 0.3 的注册形状起插件，收集真实的 `connection.fetch.register` 表。 */
async function bootFetchFace(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'u57-dsh03-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const effects = [];
  const fetchRoutes = [];
  const ctx = {
    effect(callback) {
      const dispose = callback();
      effects.push(dispose);
      return dispose;
    },
    inject() {},
    connection: {
      // 0.3 的 Connection：只有 fetch 路由注册，没有 admitConnection。
      fetch: {
        register(route) {
          fetchRoutes.push(route);
          return () => {};
        },
      },
    },
    webServer: {
      registerUpgrade() {
        return () => {};
      },
      register() {
        return () => {};
      },
    },
  };
  mod.apply(ctx);
  t.after(async () => {
    for (const dispose of effects.reverse()) {
      try {
        await dispose?.();
      } catch {
        // 清理失败不影响契约断言。
      }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  return fetchRoutes;
}

test('DSH 0.3 契约：客户端动作都有真实路由，响应是可解析的宿主信封', async (t) => {
  const fetchRoutes = await bootFetchFace(t);
  const registeredByPath = new Map(fetchRoutes.map((route) => [route.path, route]));
  const definitions = [...SERIAL_LOG_ROUTES, ...SERIAL_LOG_ALIAS_ROUTES];

  // 冻结动作 `ports.list` 必须真的有一条路由（B1）；按真实别名表查，而不是字符串猜。
  const portListRoute = definitions.find((route) => route.method === PORT_LIST_ACTION);
  assert.ok(portListRoute, `the frozen client action ${PORT_LIST_ACTION} has a host route definition`);
  assert.equal(portListRoute.path, '/api/ports.list');

  for (const definition of definitions) {
    const route = registeredByPath.get(definition.path);
    assert.ok(route, `ctx.connection.fetch.register must register ${definition.path}`);
    assert.deepEqual(route.methods, ['POST']);
    assert.equal(route.requestBody, 'buffered');

    const response = await route.fetch(clientRequest(definition.method));
    assert.notEqual(response.status, 404, `${definition.path} must not 404`);
    assert.match(
      response.headers.get('content-type') ?? '',
      /application\/json/,
      `${definition.path} must answer with the host JSON envelope`,
    );
    const envelope = await response.json();
    assert.equal(envelope.type, 'server-response', `${definition.path} must use the host envelope`);
    assert.equal(envelope.rpcId, `rpc-${definition.method}`);
    assert.equal(typeof envelope.result?.ok, 'boolean', `${definition.path} must carry ok`);
    if (envelope.result.ok === false) {
      assert.ok(
        isRecord(envelope.result.error?.details),
        `${definition.path} failure must carry a record details for the 0.3 parser`,
      );
    }
    // 真响应必须能被 0.3 的解析契约吃下去，不抛 TypeError。
    assert.doesNotThrow(() => parseConnectionResponse(envelope), `${definition.path} must satisfy the 0.3 parser`);
  }

  // 面板会发的两条：端口列表与 session/list —— 前者成功，后者成功（空列表也是成功）。
  const sessionList = await (async () => {
    const route = registeredByPath.get('/api/serialLog/session/list');
    return parseConnectionResponse(await (await route.fetch(clientRequest('serialLog/session/list'))).json());
  })();
  assert.equal(sessionList.result.ok, true, 'session/list resolves through the 0.3 parser');

  const ports = await (async () => {
    const route = registeredByPath.get(portListRoute.path);
    return parseConnectionResponse(await (await route.fetch(clientRequest(PORT_LIST_ACTION))).json());
  })();
  assert.ok(ports.result.ok === true || ports.result.ok === false, 'ports.list resolves through the 0.3 parser');
});

test('DSH 0.3 契约：Fetch 面给无 details 的失败补 record，且不改 handler 的原对象', async () => {
  const originalWithoutDetails = failure('session/validation-failed', 'boom');
  const fetchHandler = createSerialLogFetchHandler({
    handler: async () => originalWithoutDetails,
    method: 'serialLog/session/list',
    endpoint: 'session/list',
  });

  const envelope = await (await fetchHandler(clientRequest('serialLog/session/list'))).json();
  assert.deepEqual(envelope.result, {
    ok: false,
    error: { code: 'session/validation-failed', message: 'boom', details: {} },
  });
  assert.equal('details' in originalWithoutDetails.error, false, 'the handler result must not be mutated');

  const parsed = parseConnectionResponse(envelope);
  assert.deepEqual(parsed.result, {
    ok: false,
    error: { code: 'session/validation-failed', message: 'boom', details: {} },
  });
});

test('DSH 0.3 契约：已有 details 的失败原样保留；未规范化的失败确实会被 parser 拒绝', async () => {
  const withDetails = failure('session/close-timeout', 'closing', { details: { cause: 'busy' } });
  const fetchHandler = createSerialLogFetchHandler({
    handler: async () => withDetails,
    method: 'serialLog/session/close',
    endpoint: 'session/close',
  });
  const envelope = await (await fetchHandler(clientRequest('serialLog/session/close'))).json();
  assert.deepEqual(envelope.result.error.details, { cause: 'busy' });

  // parser 复刻要有牙齿：未经 Fetch 面规范化的同形状失败必须抛 TypeError。
  assert.throws(
    () => parseConnectionResponse({
      rpcId: 'rpc-raw',
      result: { ok: false, error: { code: 'session/validation-failed', message: 'boom' } },
    }),
    /connection: invalid server-response failure/,
  );
});
