import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { actionHarness } from './action-harness.mjs';
import { createHostServer } from '../host/host-server.js';
import { cancelledResult } from '../host/operation-result.js';

/**
 * 阶段 1B F2：取消链与操作登记表。
 *
 * 这些用例走真分派器（`createActionDispatcher`）与真 HTTP 服务器（`createHostServer`），
 * 只把"会阻塞的服务"和"主机 HTTP 客户端"换成夹具；断言四件事：
 * 1. 取消信号真的到服务（服务自己的 abort 监听被摘、计数归零）；
 * 2. 终态统一是 `session/aborted`，且只有一次（重试重放同一结果，不重跑）；
 * 3. 同请求号 + 参数摘要 → 进行中/已知结果；参数变化 → 拒绝；
 * 4. 烧录类操作取消不中止信号，写完为止。
 */

async function until(predicate, label, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** 会一直挂到 signal 中止的端口目录；监听数/中止数/结算数都记在 state 上。 */
function blockingCatalog() {
  const state = { calls: 0, listeners: 0, aborts: 0, settled: 0, resolve: null };
  const list = ({ signal } = {}) => new Promise((resolve, reject) => {
    state.calls += 1;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      signal?.removeEventListener?.('abort', onAbort);
      state.listeners -= 1;
    };
    const onAbort = () => {
      state.aborts += 1;
      cleanup();
      state.settled += 1;
      reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    };
    state.listeners += 1;
    state.resolve = (value) => {
      cleanup();
      state.settled += 1;
      resolve(value);
    };
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
  return { service: { list }, state };
}

/** 第二阶段：烧录执行中取消必须中止信号，工具按四轴返回 executed:true + outcome:"unknown"。 */
function blockingFlash() {
  const state = { calls: 0, signalAborted: null, cancelRequested: null };
  let release = null;
  let entered = null;
  const inWrite = new Promise((resolve) => { entered = resolve; });
  return {
    service: {
      async execute(_params, exec) {
        state.calls += 1;
        entered();
        return await new Promise((resolve) => {
          release = () => {
            state.signalAborted = exec?.signal?.aborted === true;
            state.cancelRequested = typeof exec?.cancelRequested === 'function' ? exec.cancelRequested() : null;
            resolve({ ok: true, action: 'flash', stdout: 'wrote firmware', exitCode: 0 });
          };
          exec?.signal?.addEventListener?.('abort', () => {
            state.signalAborted = true;
            state.cancelRequested = typeof exec?.cancelRequested === 'function' ? exec.cancelRequested() : null;
            resolve({
              ok: false,
              error: { code: 'flash/aborted', message: 'esptool operation was aborted' },
              executed: true,
              exitCode: null,
              verification: 'unknown',
              outcome: 'unknown',
              retry: { auto: false },
            });
          }, { once: true });
        });
      },
    },
    state,
    inWrite,
    release: () => release?.(),
  };
}

const FLASH_PROJECT = 'project-a';
const flashGrant = () => [{
  id: 'grant-op', projectKey: FLASH_PROJECT, deviceId: 'sess-dev',
  actions: ['flash', 'erase', 'reset'], impact: ['all'], scope: 'device',
  expiresAt: Date.now() + 600_000,
}];
const flashBinding = () => ({
  operationBindingOf: (id) => ({ targetDeviceId: 'sess-dev', channelId: `${id}:serial`, generation: 0 }),
});

const dispatch = (harness, action, params, options = {}) => {
  const run = harness.dispatcher.handlesShell(action) ? harness.dispatcher.dispatchShell : harness.dispatcher.dispatch;
  return run(
    { action, params, client: { kind: 'shell', pid: 1 } },
    { token: harness.clients.rootToken, ...options },
  );
};

test('F2 dispatcher: abort reaches the service, returns one unified cancelled envelope, and timers/listeners drop to zero', async () => {
  const catalog = blockingCatalog();
  const harness = actionHarness({ services: { catalog: catalog.service } });
  const controller = new AbortController();

  const pending = dispatch(harness, 'shell.ports', {}, {
    operationId: 'op-cancel-1',
    deadlineAt: Date.now() + 5000,
    signal: controller.signal,
  });
  await until(() => catalog.state.listeners === 1, 'service abort listener');

  assert.deepEqual(harness.dispatcher.operationStats(), {
    active: 1, retained: 0, timers: 1, listeners: 1,
  }, '进行中：一条操作、一个期限计时器、一个调用方信号监听');

  controller.abort();
  const result = await pending;

  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true, '取消终态带顶层 cancelled 标记');
  assert.equal(result.error.code, 'session/aborted', '所有取消统一一个码');
  assert.equal(result.error.details.operationId, 'op-cancel-1');
  assert.equal(result.error.details.reason, 'caller');
  assert.equal(catalog.state.aborts, 1);
  assert.equal(catalog.state.listeners, 0, '服务侧 abort 监听已摘');
  assert.deepEqual(harness.dispatcher.operationStats(), {
    active: 0, retained: 1, timers: 0, listeners: 0,
  }, '取消后 observer/listener/timer 归零，只留一条已知终态');

  // 同请求号 + 同参数摘要：返回同一条已知结果，处理器不再跑第二次。
  const replay = await dispatch(harness, 'shell.ports', {}, { operationId: 'op-cancel-1' });
  assert.deepEqual(replay, result);
  assert.equal(catalog.state.calls, 1, '重试绝不能重跑已终态的操作');

  // 参数变化：直接拒绝（不能把"查一下上一次"变成"用新参数再跑一次"）。
  const mismatch = await dispatch(harness, 'shell.ports', { unexpected: 1 }, { operationId: 'op-cancel-1' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'session/validation-failed');
  assert.equal(mismatch.error.details.reason, 'operation-mismatch');
  assert.equal(catalog.state.calls, 1);
});

test('F2 dispatcher: a same-id retry while running answers in-progress; another project cannot claim the id', async () => {
  const flash = blockingFlash();
  const harness = actionHarness({ services: { flash: flash.service, sessions: flashBinding(), flashGrants: flashGrant } });
  const params = {
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
    grantRef: 'grant-op',
  };
  const projectToken = harness.tokenForProject(FLASH_PROJECT);
  const controller = new AbortController();
  const pending = dispatch(harness, 'serial.flash', params, {
    token: projectToken,
    operationId: 'op-running-1',
    deadlineAt: Date.now() + 5000,
    signal: controller.signal,
  });
  await flash.inWrite;

  const duplicate = await dispatch(harness, 'serial.flash', params, { token: projectToken, operationId: 'op-running-1' });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, 'session/already-active');
  assert.equal(duplicate.error.details.reason, 'operation-in-progress');
  assert.equal(duplicate.error.details.operationId, 'op-running-1');
  assert.equal(flash.state.calls, 1, '进行中的请求号不会并发发第二次');

  // 另一个项目拿同一个请求号：归属不同，按参数变化拒绝，连"是否存在"都不透露。
  const otherToken = harness.tokenForProject('project-b');
  const foreign = await harness.dispatcher.dispatch(
    { action: 'serial.flash', params, client: { kind: 'cli', pid: 2 } },
    { token: otherToken, operationId: 'op-running-1' },
  );
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error.code, 'session/validation-failed');
  assert.equal(foreign.error.details.reason, 'operation-mismatch');
  assert.equal(flash.state.calls, 1);

  controller.abort();
  const result = await pending;
  assert.equal(result.error.code, 'flash/aborted');
  assert.deepEqual(harness.dispatcher.operationStats(), {
    active: 0, retained: 1, timers: 0, listeners: 0,
  });
});

test('F2 dispatcher: an explicit deadline ends the wait with a timeout-marked aborted result, not a fake success', async () => {
  const catalog = blockingCatalog();
  const harness = actionHarness({ services: { catalog: catalog.service } });

  const result = await dispatch(harness, 'shell.ports', {}, {
    operationId: 'op-deadline-1',
    deadlineAt: Date.now() + 30,
  });

  assert.equal(result.ok, false);
  assert.equal(result.timeout, true);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(result.error.details.reason, 'deadline');
  assert.equal(result.error.details.operationId, 'op-deadline-1');
  assert.equal(catalog.state.listeners, 0);
  assert.deepEqual(harness.dispatcher.operationStats(), {
    active: 0, retained: 1, timers: 0, listeners: 0,
  });

  // 已知终态同样可重放：期限到点后重试不会又开一个等待。
  const replay = await dispatch(harness, 'shell.ports', {}, { operationId: 'op-deadline-1' });
  assert.deepEqual(replay, result);
  assert.equal(catalog.state.calls, 1);
});

test('F2 dispatcher: serial.flash cancellation aborts the signal and preserves the four-axis unknown result', async () => {
  const flash = blockingFlash();
  const harness = actionHarness({ services: { flash: flash.service, sessions: flashBinding(), flashGrants: flashGrant } });
  const projectToken = harness.tokenForProject(FLASH_PROJECT);
  const controller = new AbortController();
  const flashParams = {
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
    grantRef: 'grant-op',
  };

  const pending = dispatch(harness, 'serial.flash', flashParams, {
    token: projectToken,
    operationId: 'op-flash-1',
    deadlineAt: Date.now() + 5000,
    signal: controller.signal,
  });
  await flash.inWrite;

  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'flash/aborted');
  assert.equal(result.executed, true, '执行中取消不得被改写成未执行');
  assert.equal(result.outcome, 'unknown', '执行中取消结果不确定，禁止自动重试');
  assert.deepEqual(result.retry, { auto: false });
  assert.equal(flash.state.signalAborted, true, '执行中取消必须中止信号以回收 esptool 进程树');
  assert.equal(flash.state.cancelRequested, true, '取消意图可见');
  assert.equal(flash.state.calls, 1);
  assert.deepEqual(harness.dispatcher.operationStats(), {
    active: 0, retained: 1, timers: 0, listeners: 0,
  });

  const replay = await dispatch(harness, 'serial.flash', flashParams, {
    token: projectToken, operationId: 'op-flash-1',
  });
  assert.deepEqual(replay, result, '重放拿到同一个完成结果');
  assert.equal(flash.state.calls, 1, 'unknown 结果绝不自动重发');
});

test('F2 dispatcher: a dispatch without a caller operation id is transient (no retained result)', async () => {
  const harness = actionHarness({ services: { catalog: { list: async () => [] } } });
  const result = await dispatch(harness, 'shell.ports', {});
  assert.equal(result.ok, true);
  assert.deepEqual(harness.dispatcher.operationStats(), {
    active: 0, retained: 0, timers: 0, listeners: 0,
  });
});

test('F2 host-server: operation id/deadline headers reach dispatch, and closing the HTTP request aborts context.signal', async () => {
  const captures = [];
  const dispatcher = {
    dispatch: (body, options) => new Promise((resolve) => {
      captures.push({ body, options });
      const settle = () => resolve(cancelledResult({ operationId: options.operationId, reason: 'caller' }));
      if (options.signal.aborted === true) settle();
      else options.signal.addEventListener('abort', settle, { once: true });
    }),
  };
  const server = createHostServer({ dispatcher, now: () => 1 });
  const port = await server.listen();
  const request = http.request({
    host: '127.0.0.1',
    port,
    path: '/rpc',
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-skylight-token': 'test-token',
      'x-skylight-operation-id': 'op-http-1',
      'x-skylight-deadline-at': String(Date.now() + 60_000),
    },
  });
  request.on('error', () => {});
  try {
    request.end(JSON.stringify({ action: 'shell.ports', params: {}, client: { kind: 'shell' } }));
    await until(() => captures.length === 1, 'dispatcher captured');

    assert.equal(captures[0].options.token, 'test-token');
    assert.equal(captures[0].options.operationId, 'op-http-1');
    assert.equal(Number.isFinite(captures[0].options.deadlineAt), true);
    assert.equal(captures[0].options.signal instanceof AbortSignal, true);
    assert.equal(captures[0].options.signal.aborted, false);

    // 调用方断开（壳主进程取消时 abort 自己的 fetch 就是这一步）：服务器把 signal 中止。
    request.destroy();
    await until(() => captures[0].options.signal.aborted === true, 'context.signal aborted');
  } finally {
    request.destroy();
    await server.close();
  }
});

test('F2 host-server: a normal response does not abort the operation signal', async () => {
  const optionsSeen = [];
  const dispatcher = {
    dispatch: async (_body, options) => {
      optionsSeen.push(options);
      return { ok: true, value: { ports: [] } };
    },
  };
  const server = createHostServer({ dispatcher, now: () => 1 });
  const port = await server.listen();
  try {
    const answer = await new Promise((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1',
        port,
        path: '/rpc',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-skylight-token': 't' },
      }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
      });
      request.on('error', reject);
      request.end(JSON.stringify({ action: 'shell.ports', params: {}, client: { kind: 'shell' } }));
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { ok: true, value: { ports: [] } });
    assert.equal(optionsSeen.length, 1);
    assert.equal(optionsSeen[0].signal.aborted, false, '正常回包后不能把 signal 误标成取消');
  } finally {
    await server.close();
  }
});
