import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDebugSession } from '../host/debug-session.js';
import { cancelledResult } from '../host/operation-result.js';

/**
 * D1：DebugSession 的内部模型。用可手动放行的假适配器，确定性地验证进度、游标、
 * 取消/超时、单终态与关闭回收；不启动 Host、不碰设备。
 */

const until = async (predicate, label, timeoutMs = 2000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

function deferredAdapter() {
  const requests = [];
  const state = { closed: false, closeCalls: 0, listeners: 0 };
  return {
    state,
    requests,
    request({ id, operationId, params = {}, signal } = {}) {
      let settled = false;
      let listener = null;
      const entry = {
        id,
        operationId,
        step: params.step,
        resolve: null,
        settled: false,
        cancelled: false,
      };
      const promise = new Promise((resolve) => {
        const settle = (result) => {
          if (settled) return;
          settled = true;
          entry.settled = true;
          if (listener !== null) {
            signal?.removeEventListener?.('abort', listener);
            listener = null;
            state.listeners -= 1;
          }
          resolve(result);
        };
        entry.resolve = (value = { ok: true, value: { step: params.step } }) => settle(value);
        if (signal?.aborted === true) {
          entry.cancelled = true;
          settle(cancelledResult({ operationId, reason: 'caller' }));
          return;
        }
        listener = () => {
          entry.cancelled = true;
          settle(cancelledResult({ operationId, reason: 'caller' }));
        };
        signal?.addEventListener?.('abort', listener, { once: true });
        state.listeners += 1;
      });
      requests.push(entry);
      return promise;
    },
    async close() {
      state.closed = true;
      state.closeCalls += 1;
    },
    stats() {
      return { timers: 0, listeners: state.listeners, pending: requests.filter((entry) => entry.settled !== true).length, processes: 0 };
    },
  };
}

test('D1 DebugSession: 进度按步骤推进，游标可增量读，摘要带同一 operation id', async () => {
  const adapter = deferredAdapter();
  const session = createDebugSession({
    sessionId: 'sim-debug-1',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    endpointId: 'sim-probe:board-sim',
    endpointGeneration: 3,
    runId: 'run-1',
    adapter,
    now: () => 100,
    maxEntries: 16,
  });

  const running = session.run({ operationId: 'op-1', steps: 3, intervalMs: 0 });
  await until(() => adapter.requests.length === 1, 'first request');
  assert.equal(adapter.requests[0].id, 'sim-debug-1:1:1');
  assert.equal(adapter.requests[0].operationId, 'op-1');
  adapter.requests[0].resolve({ ok: true, value: { step: 1 } });
  await until(() => adapter.requests.length === 2, 'second request');
  adapter.requests[1].resolve({ ok: true, value: { step: 2 } });
  await until(() => adapter.requests.length === 3, 'third request');
  adapter.requests[2].resolve({ ok: true, value: { step: 3 } });

  const result = await running;
  assert.equal(result.ok, true);
  assert.equal(result.simulated, true);
  assert.equal(result.value.operationId, 'op-1');
  assert.equal(result.value.step, 3);

  const first = session.read({ cursor: 0 });
  assert.deepEqual(first.entries.map((entry) => entry.phase), ['started', 'progress', 'progress', 'progress', 'succeeded']);
  assert.equal(first.entries.every((entry) => entry.operationId === 'op-1'), true, '进度与终态都带同一个操作号');
  assert.equal(first.nextCursor, 6);
  const second = session.read({ cursor: 3 });
  assert.deepEqual(second.entries.map((entry) => entry.phase), ['progress', 'succeeded']);
  assert.equal(session.read({ cursor: 999 }).entries.length, 0);

  const summary = session.summary();
  assert.equal(summary.state, 'open');
  assert.equal(summary.generation, 1);
  assert.equal(summary.endpointGeneration, 3);
  assert.equal(summary.runId, 'run-1');
  assert.equal(summary.simulated, true);
  assert.equal(summary.command.operationId, 'op-1');
  assert.equal(summary.command.state, 'succeeded');
  assert.equal(summary.progress.percent, 100);
  assert.equal(summary.counters.succeeded, 1);
  assert.deepEqual(session.stats().timers, 0);
  assert.deepEqual(session.stats().listeners, 0);

  await session.close();
  assert.deepEqual(session.stats().timers, 0);
  assert.deepEqual(session.stats().listeners, 0);
});

test('D1 DebugSession: 环形摘要只留最近 N 条，游标不回退', async () => {
  const adapter = deferredAdapter();
  const session = createDebugSession({
    sessionId: 'sim-debug-ring',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter,
    now: () => 1,
    maxEntries: 4,
  });
  const running = session.run({ operationId: 'op-ring', steps: 6, intervalMs: 0 });
  for (let index = 0; index < 6; index += 1) {
    await until(() => adapter.requests.length === index + 1, `request ${index + 1}`);
    adapter.requests[index].resolve({ ok: true, value: { step: index + 1 } });
  }
  await running;
  const page = session.read({ cursor: 0, maxEntries: 16 }); // maxEntries 被会话上限压到 4
  assert.equal(page.entries.length, 4);
  assert.equal(page.dropped, 4, 'started + 6 progress + succeeded = 8 条，只留 4 条');
  assert.equal(page.nextCursor, 9);
  assert.equal(page.earliestCursor, 5);
});

test('D1 DebugSession: 取消只登记一次，run 以同一 operation id 收尾，监听归零', async () => {
  const adapter = deferredAdapter();
  const session = createDebugSession({
    sessionId: 'sim-debug-cancel',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter,
  });
  const running = session.run({ operationId: 'op-cancel', steps: 5, intervalMs: 0 });
  await until(() => adapter.requests.length === 1, 'first request');
  assert.deepEqual(session.cancel({ reason: 'caller', operationId: 'op-cancel' }), {
    cancelled: true, operationId: 'op-cancel', reason: 'caller',
  });
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(result.error.details.operationId, 'op-cancel');
  assert.equal(result.error.details.reason, 'caller');
  // 重复取消/取消已结束的命令都是幂等的 no-op。
  assert.equal(session.cancel({ reason: 'caller' }).cancelled, false);
  assert.equal(session.stats().timers, 0);
  assert.equal(session.stats().listeners, 0);
  const phases = session.read({ cursor: 0 }).entries.map((entry) => entry.phase);
  assert.deepEqual(phases, ['started', 'cancel-requested', 'cancelled']);
});

test('D1 DebugSession: 同一时刻只有一条在途命令，关闭中止在途命令且只结束一次', async () => {
  const adapter = deferredAdapter();
  const session = createDebugSession({
    sessionId: 'sim-debug-close',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter,
  });
  const running = session.run({ operationId: 'op-close', steps: 4, intervalMs: 0 });
  await until(() => adapter.requests.length === 1, 'first request');

  const busy = await session.run({ operationId: 'op-second', steps: 1 });
  assert.equal(busy.ok, false);
  assert.equal(busy.error.code, 'device/busy');
  assert.equal(busy.error.details.reason, 'command-in-flight');

  // 并发关闭只跑一份收尾（F5 closeOnce）：两个调用拿到同一份结果，适配器只关一次。
  const [closed, closedTogether] = await Promise.all([
    session.close({ reason: 'caller' }),
    session.close({ reason: 'caller' }),
  ]);
  assert.equal(closed.closed, true);
  assert.equal(closed.alreadyClosed, false);
  assert.equal(closedTogether.closed, true);
  assert.equal(adapter.state.closeCalls, 1, '适配器只关闭一次');
  const result = await running;
  assert.equal(result.cancelled, true, '关闭先取消在途命令');
  assert.equal(adapter.state.closed, true, '关闭调用适配器释放句柄');
  assert.deepEqual(session.stats(), {
    state: 'closed', sessions: 1, timers: 0, listeners: 0, processes: 0, pending: 0,
    entries: session.stats().entries, dropped: 0,
  });

  const again = await session.close({ reason: 'caller' });
  assert.equal(again.alreadyClosed, true);
  assert.equal(again.summary.state, 'closed');
  const after = await session.run({ operationId: 'op-after-close', steps: 1 });
  assert.equal(after.ok, false);
  assert.equal(after.error.code, 'session/closed');
});

test('D1 DebugSession: 调用方 signal 中止走同一条取消终态，不残留监听', async () => {
  const adapter = deferredAdapter();
  const session = createDebugSession({
    sessionId: 'sim-debug-signal',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter,
  });
  const controller = new AbortController();
  const running = session.run({ operationId: 'op-signal', steps: 4, signal: controller.signal });
  await until(() => adapter.requests.length === 1, 'first request');
  controller.abort();
  const result = await running;
  assert.equal(result.cancelled, true);
  assert.equal(result.error.details.operationId, 'op-signal');
  assert.equal(adapter.state.listeners, 0, '适配器监听已摘');
  assert.equal(session.stats().listeners, 0);
});

test('D1 DebugSession: 参数错误回既有 validation 码，不创建在途命令', async () => {
  const adapter = deferredAdapter();
  const session = createDebugSession({
    sessionId: 'sim-debug-validation',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter,
  });
  for (const options of [{ steps: 0 }, { steps: 33 }, { intervalMs: -1 }, { intervalMs: 1001 }]) {
    const result = await session.run(options);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'session/validation-failed');
  }
  assert.equal(session.stats().pending, 0);
});

test('N3 DebugSession: 适配器不响应 abort 时有界关闭并进入隔离态，不宣布 closed', async () => {
  const hungAdapter = {
    request() {
      return new Promise(() => {});
    },
    close() {
      return new Promise(() => {});
    },
    stats() {
      return { timers: 0, listeners: 0, processes: 0, pending: 1 };
    },
  };
  const session = createDebugSession({
    sessionId: 'sim-debug-hung',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter: hungAdapter,
    closeTimeoutMs: 60,
  });
  void session.run({ operationId: 'op-hung', steps: 4 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const started = Date.now();
  const closed = await session.close({ reason: 'test-close' });
  assert.ok(Date.now() - started < 1000, '关闭必须在有界预算内返回');
  assert.equal(closed.ok, false);
  assert.equal(closed.closed, false);
  assert.equal(closed.isolated, true);
  assert.equal(closed.reason, 'close-timeout');
  assert.equal(session.state, 'isolated');
  assert.equal(session.summary().state, 'isolated');
  assert.equal(session.summary().isolated, true);
  assert.equal(session.stats().state, 'isolated');
  assert.equal(session.stats().timers, 0);
  const runAfter = await session.run({ operationId: 'op-after-isolated', steps: 1 });
  assert.equal(runAfter.ok, false);
  assert.equal(runAfter.error.code, 'device/outcome-unknown');
});

test('N3 DebugSession: 适配器 close 失败同样进入隔离态，不写 closed', async () => {
  const adapter = {
    async request() {
      return { ok: true, value: { step: 1 } };
    },
    async close() {
      throw new Error('adapter close failed');
    },
    stats() {
      return { timers: 0, listeners: 0, processes: 0 };
    },
  };
  const session = createDebugSession({
    sessionId: 'sim-debug-close-fail',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter,
    closeTimeoutMs: 500,
  });
  const closed = await session.close({ reason: 'test-close' });
  assert.equal(closed.ok, false);
  assert.equal(closed.isolated, true);
  assert.equal(closed.reason, 'close-failed');
  assert.equal(session.state, 'isolated');
  assert.equal(session.stats().timers, 0);
});

test('G2 debug isolation: debug isolated stays on the debug channel and never propagates DevSession.state', async () => {
  const hungAdapter = {
    request() { return new Promise(() => {}); },
    close() { return new Promise(() => {}); },
    stats() { return { timers: 0, listeners: 0, processes: 0, pending: 1 }; },
  };
  const session = createDebugSession({
    sessionId: 'sim-debug-g2-isolated',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    generation: 2,
    adapter: hungAdapter,
    closeTimeoutMs: 40,
  });
  const closed = await session.close({ reason: 'g2' });
  assert.equal(closed.isolated, true);
  assert.equal(session.state, 'isolated');
  assert.deepEqual(session.getChannelAxes(), {
    state: 'isolated', reachability: 'unknown', interfacePresence: 'unknown', generation: 2,
  });
  // 无论 DevSession 当前生命周期是什么，debug isolated 都不改变它。
  for (const current of ['opening', 'active', 'closing']) {
    const effect = session.devSessionStateAfter(current);
    assert.equal(effect.state, current);
    assert.equal(effect.changed, false);
    assert.equal(effect.propagate, false);
    assert.equal(effect.reason, 'debug-isolated-stays-on-channel');
  }
  assert.equal(session.summary().state, 'isolated');
  assert.equal(session.summary().generation, 2);
  assert.equal('devSessionState' in session.summary(), false);
});
