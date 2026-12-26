import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHostClient } from '../mcp/host-client.mjs';
import { createMcpServer } from '../mcp/proxy.mjs';

/**
 * 阶段 1B F2：MCP 侧的 deadline 与取消传播。
 *
 * 两段各用真实现：`createHostClient` 的 fetch 期限/取消，`createMcpServer` 的标准
 * `notifications/cancelled` → 工具调用 AbortController。HTTP 那一端由
 * `test/operation-lifecycle.test.mjs` 的断连用例覆盖。
 */

async function until(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function hangingFetch(seen) {
  return (url, init) => {
    seen.push({ url, init });
    return new Promise((resolve, reject) => {
      const fail = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      if (init?.signal?.aborted === true) fail();
      else init?.signal?.addEventListener?.('abort', fail, { once: true });
    });
  };
}

test('F2 mcp host-client: rpc carries an explicit deadline and maps expiry to the deadline kind', async () => {
  const seen = [];
  const client = createHostClient({ fetchImpl: hangingFetch(seen), deadlineMs: 20 });

  const result = await client.rpc(
    { url: 'http://127.0.0.1:1', token: 'project-token' },
    'shell.ports',
    {},
    { operationId: 'mcp-op-1', deadlineAt: Date.now() + 20 },
  );

  assert.deepEqual(result, { kind: 'deadline' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.signal instanceof AbortSignal, true);
  assert.equal(seen[0].init.headers['x-skylight-operation-id'], 'mcp-op-1');
  assert.equal(Number.isFinite(Number(seen[0].init.headers['x-skylight-deadline-at'])), true);
  assert.deepEqual(JSON.parse(seen[0].init.body).client, { kind: 'mcp', pid: process.pid });
});

test('F2 mcp host-client: a cancelled stdio call aborts fetch and reports the cancelled kind', async () => {
  const seen = [];
  const client = createHostClient({ fetchImpl: hangingFetch(seen), deadlineMs: 5000 });
  const controller = new AbortController();

  const pending = client.rpc(
    { url: 'http://127.0.0.1:1', token: 'project-token' },
    'shell.ports',
    {},
    { signal: controller.signal },
  );
  await until(() => seen.length === 1, 'fetch started');
  controller.abort();

  assert.deepEqual(await pending, { kind: 'cancelled' });
  assert.equal(seen[0].init.signal.aborted, true);
});

test('F2 mcp host-client: register also has a deadline and does not hang', async () => {
  const seen = [];
  const client = createHostClient({ fetchImpl: hangingFetch(seen), deadlineMs: 20 });

  const result = await client.register({
    url: 'http://127.0.0.1:1',
    rootToken: 'root-token',
    project: 'demo',
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.signal instanceof AbortSignal, true);
});

test('F2 mcp proxy: notifications/cancelled aborts the matching tool call only', async () => {
  const calls = [];
  const host = {
    callTool(name, args, options) {
      calls.push({ name, args, signal: options.signal });
      return new Promise((resolve) => {
        const settle = () => resolve({
          ok: false,
          error: { code: 'session/aborted', message: 'operation cancelled' },
          cancelled: true,
        });
        if (options.signal.aborted === true) settle();
        else options.signal.addEventListener('abort', settle, { once: true });
      });
    },
  };
  const handle = createMcpServer({ host });
  const call = (id) => handle({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'serial_list', arguments: { project: 'C:/work/demo' } },
  });

  const first = call(11);
  const second = call(12);
  await until(() => calls.length === 2, 'two tool calls entered');

  const notification = await handle({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 11 },
  });
  assert.equal(notification, null, '取消通知不回应');

  const cancelled = await first;
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, false, '只取消匹配的请求号');
  const payload = JSON.parse(cancelled.result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, 'session/aborted');

  const other = await (async () => {
    // 收尾：第二个请求仍挂着，手动触发它自己的 abort 让它结算，避免留下未结算 Promise。
    calls[1].signal.dispatchEvent(new Event('abort'));
    return second;
  })();
  assert.equal(JSON.parse(other.result.content[0].text).error.code, 'session/aborted');
});
