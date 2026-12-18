import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createDebugProcessAdapter } from '../host/debug-process-adapter.js';
import { createDebugSession } from '../host/debug-session.js';
import { SERVICE_ERROR_PREFIXES } from '../host/operation-result.js';

/**
 * D2：受控假进程注入拆帧、并帧、超长、晚到、崩溃、工具缺失、端口占用。
 * 夹具 `test/fixtures/debug-fake-tool.mjs` 只读写 stdin/stdout，不碰真实工具/设备。
 */

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-tool.mjs', import.meta.url));
const isDomainCode = (code) => SERVICE_ERROR_PREFIXES.some((prefix) => code.startsWith(prefix));

const adapterFor = (mode, options = {}) => createDebugProcessAdapter({
  command: process.execPath,
  args: [FIXTURE, mode],
  requestTimeoutMs: 1000,
  closeGraceMs: 300,
  ...options,
});

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

const until = async (predicate, label, timeoutMs = 2000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

test('D2 假进程：拆帧与并帧都按 id 配对', async () => {
  const split = adapterFor('split');
  const splitReply = await split.request({ id: 'split-1', method: 'step', params: { step: 7 } });
  assert.equal(splitReply.ok, true);
  assert.equal(splitReply.value.step, 7);
  await split.close();
  assert.equal(split.stats().timers, 0);
  assert.equal(split.stats().listeners, 0);

  const merge = adapterFor('merge');
  const [first, second] = await Promise.all([
    merge.request({ id: 'merge-1', method: 'step', params: { step: 1 } }),
    merge.request({ id: 'merge-2', method: 'step', params: { step: 2 } }),
  ]);
  assert.equal(first.value.step, 1);
  assert.equal(second.value.step, 2);
  assert.equal(merge.stats().lateResponses, 0, '并帧不是晚到响应');
  await merge.close();
});

test('D2 假进程：超长帧按既有族拒绝，丢弃后下一条请求仍能成功', async () => {
  const adapter = adapterFor('oversize');
  const oversized = await adapter.request({ id: 'big-1', method: 'step', params: { step: 1 } });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error.code, 'device/unsupported');
  assert.equal(oversized.error.details.reason, 'frame-too-large');
  assert.equal(isDomainCode(oversized.error.code), true, '只用既有前缀');
  assert.equal(adapter.stats().oversizedFrames, 1);

  const next = await adapter.request({ id: 'big-2', method: 'step', params: { step: 2 } });
  assert.equal(next.ok, true);
  assert.equal(next.value.step, 2);
  await adapter.close();
});

test('D2 假进程：超时后的晚到回应不会污染下一条，晚到计数可见', async () => {
  const adapter = adapterFor('late', { requestTimeoutMs: 60 });
  const timedOut = await adapter.request({ id: 'late-1', operationId: 'op-late', method: 'step', params: { step: 1 } });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timeout, true);
  assert.equal(timedOut.error.code, 'session/aborted');
  assert.equal(timedOut.error.details.operationId, 'op-late');
  assert.equal(isDomainCode(timedOut.error.code), true);

  // 立即在途：第一条的晚到帧（500ms）会在第二条等待期间回来——适配器必须按 id 丢弃。
  const next = await adapter.request({ id: 'late-2', method: 'step', params: { step: 2, delayMs: 700 }, timeoutMs: 2000 });
  assert.equal(next.ok, true);
  assert.equal(next.value.step, 2, '第二条只能拿到自己的回应');
  assert.ok(adapter.stats().lateResponses >= 1);
  assert.equal(adapter.stats().timeouts, 1);
  await adapter.close();
});

test('D2 假进程：崩溃回既有 device/outcome-unknown，挂起请求与计时器全部清掉', async () => {
  const adapter = adapterFor('crash');
  const result = await adapter.request({ id: 'crash-1', method: 'step', params: { step: 1 } });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.equal(result.error.details.reason, 'tool-crashed');
  assert.equal(isDomainCode(result.error.code), true);
  await until(() => adapter.stats().processes === 0, 'child exit');
  assert.equal(adapter.stats().pending, 0);
  assert.equal(adapter.stats().timers, 0);
  assert.equal(adapter.stats().listeners, 0);
  await adapter.close();
});

test('D2 假进程：工具缺失是 device/unsupported(tool-missing)，端口占用是 device/busy', async () => {
  const missing = createDebugProcessAdapter({
    command: process.platform === 'win32' ? 'C:\\no-such-dir\\no-such-debug-tool.exe' : '/no-such-dir/no-such-debug-tool',
    args: [],
    requestTimeoutMs: 500,
  });
  const missingResult = await missing.request({ id: 'missing-1', method: 'step' });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.error.code, 'device/unsupported');
  assert.equal(missingResult.error.details.reason, 'tool-missing');
  await missing.close();

  const busy = adapterFor('busy');
  const busyResult = await busy.request({ id: 'busy-1', method: 'step' });
  assert.equal(busyResult.ok, false);
  assert.equal(busyResult.error.code, 'device/busy');
  assert.equal(busyResult.error.details.reason, 'tool-busy');
  assert.equal(busyResult.error.details.toolCode, 'busy');
  await busy.close();
});

test('D2 假进程：关闭只回收自己拥有的子进程，挂起请求以 close 取消结算', async () => {
  const first = adapterFor('hold');
  const second = adapterFor('hold');
  const firstStart = await first.start();
  const secondStart = await second.start();
  assert.equal(first.ownsPid(firstStart.value.pid), true);
  assert.equal(first.ownsPid(secondStart.value.pid), false, '不认别人的进程');
  assert.equal(pidAlive(firstStart.value.pid), true);

  const pending = first.request({ id: 'hold-1', operationId: 'op-hold', method: 'step' });
  await until(() => first.stats().pending === 1, 'pending hold request');
  const closed = await first.close();
  assert.equal(closed.ok, true);
  const settled = await pending;
  assert.equal(settled.cancelled, true);
  assert.equal(settled.error.details.operationId, 'op-hold');
  assert.equal(settled.error.details.reason, 'close');
  assert.equal(first.stats().processes, 0);
  assert.equal(pidAlive(firstStart.value.pid), false, '自己的子进程已退出');
  assert.equal(pidAlive(secondStart.value.pid), true, '另一个适配器的子进程不受影响');

  await second.close();
  assert.equal(second.stats().processes, 0);
  assert.equal(pidAlive(secondStart.value.pid), false);
});

test('D2 与 D1 共用接口：DebugSession + 假进程的进度/取消/关闭', async () => {
  const normalAdapter = adapterFor('normal');
  const session = createDebugSession({
    sessionId: 'd2-normal',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter: normalAdapter,
  });
  const result = await session.run({ operationId: 'op-d2-normal', steps: 3, intervalMs: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.value.step, 3);
  assert.deepEqual(session.read({ cursor: 0 }).entries.map((entry) => entry.phase), [
    'started', 'progress', 'progress', 'progress', 'succeeded',
  ]);
  await session.close();
  assert.equal(normalAdapter.stats().processes, 0);
  assert.equal(session.stats().timers, 0);
  assert.equal(session.stats().listeners, 0);

  const holdAdapter = adapterFor('hold');
  const cancellable = createDebugSession({
    sessionId: 'd2-cancel',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter: holdAdapter,
  });
  const running = cancellable.run({ operationId: 'op-d2-cancel', steps: 4, intervalMs: 0 });
  await until(() => holdAdapter.stats().pending === 1, 'pending step');
  cancellable.cancel({ reason: 'caller', operationId: 'op-d2-cancel' });
  const cancelled = await running;
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.error.details.operationId, 'op-d2-cancel');
  await cancellable.close();
  assert.equal(holdAdapter.stats().processes, 0);
  assert.equal(cancellable.stats().pending, 0);
});

test('D2 与 D1 共用接口：适配器超时只结束当前命令，下一条命令拿自己的回应', async () => {
  const adapter = adapterFor('late', { requestTimeoutMs: 60 });
  const session = createDebugSession({
    sessionId: 'd2-late',
    projectKey: 'project-a',
    deviceId: 'board-sim',
    adapter,
  });
  const first = await session.run({ operationId: 'op-d2-late-1', steps: 1, intervalMs: 100 });
  assert.equal(first.ok, false);
  assert.equal(first.timeout, true);
  assert.equal(first.error.details.operationId, 'op-d2-late-1');
  assert.equal(isDomainCode(first.error.code), true);

  const second = await session.run({ operationId: 'op-d2-late-2', steps: 1, intervalMs: 200 });
  assert.equal(second.ok, true);
  assert.equal(second.value.operationId, 'op-d2-late-2');
  assert.equal(second.value.step, 1);
  const entries = session.read({ cursor: 0 }).entries;
  assert.equal(entries.filter((entry) => entry.operationId === 'op-d2-late-1').length >= 2, true);
  assert.equal(entries.filter((entry) => entry.operationId === 'op-d2-late-2' && entry.phase === 'progress').length, 1);
  assert.equal(adapter.stats().lateResponses >= 1, true);
  await session.close();
});

test('N4 假进程：同 id 复用被墓碑拒绝，晚到帧不会落进新请求', async () => {
  const adapter = adapterFor('late', { requestTimeoutMs: 60 });
  const first = await adapter.request({ id: 'reuse-1', method: 'step', params: { step: 1 } });
  assert.equal(first.ok, false);
  assert.equal(first.timeout, true);
  const reuse = await adapter.request({ id: 'reuse-1', method: 'step', params: { step: 2 } });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.error.code, 'session/validation-failed');
  assert.equal(reuse.error.details.reason, 'request-id-reused');
  // 第一条的晚到帧在 500ms 后回来；它只能计入 lateResponses，不能污染任何在途请求。
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(adapter.stats().lateResponses >= 1);
  assert.equal(adapter.stats().pending, 0);
  const fresh = await adapter.request({ id: 'reuse-2', method: 'step', params: { step: 3 }, timeoutMs: 1500 });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.value.step, 3);
  await adapter.close();
});
