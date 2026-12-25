import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialSession } from '../host/serial-session.js';
import { SerialLogService } from '../host/serial-service.js';
import { ClientRegistry } from '../host/client-registry.js';
import { CHANNEL_ROLE, SessionRegistry } from '../host/session-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { GLOBAL_SCOPE, resolveScope } from '../host/project-scope.js';
import { mcpResult } from '../host/mcp-face.js';

/**
 * `serial_wait`（MCP v3 §3）：
 *  - SerialSession.waitForPresence 的游标、重放、超时、关闭/歧义/中止与并发 waiter；
 *  - presence 事件日志有界（256）、只在 presence 变化时记录、closing 中不记录；
 *  - 动作层 serial.wait 的参数校验、sessionId/stableId 查找、作用域隔离、失败 details；
 *  - 与 waitForOnline 共用同一套 waiter/timer/abort/cleanup。
 */

const PROJECT_A = 'C:/work/a';
const PROJECT_B = 'C:/work/b';
const rootToken = () => Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 13 + 7) & 0xff)).toString('base64url');
const ROOT_TOKEN = rootToken();
const scopeA = resolveScope({ level: 'project', projectKey: PROJECT_A });
const scopeB = resolveScope({ level: 'project', projectKey: PROJECT_B });

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.writes = [];
  }

  async open() {
    this.opened = true;
  }

  async write(data) {
    this.writes.push(data);
    return { bytesWritten: data.length };
  }

  async close() {
    this.closed = true;
    this.closeListener?.();
  }

  onData(listener) {
    this.dataListener = listener;
    return () => { this.dataListener = null; };
  }

  onError(listener) {
    this.errorListener = listener;
    return () => { this.errorListener = null; };
  }

  onClose(listener) {
    this.closeListener = listener;
    return () => { this.closeListener = null; };
  }

  async setSignals() {}

  emitData(chunk) {
    this.dataListener?.(chunk);
  }

  emitClose() {
    this.closeListener?.();
  }
}

class GatedCloseTransport extends FakeTransport {
  constructor() {
    super();
    this.closeStarted = false;
    this.releaseClose = null;
  }

  async close() {
    this.closed = true;
    this.closeStarted = true;
    await new Promise((resolve) => { this.releaseClose = resolve; });
    this.closeListener?.();
  }
}

async function waitFor(predicate, timeoutMs = 300) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

async function captureRejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected promise to reject');
}

function makeSession({ id = 'wait-session-1', path = 'COM9', transport = new FakeTransport(), ...options } = {}) {
  return new SerialSession({ id, path, baudRate: 115200, transport, ...options });
}

function makeService({ registry } = {}) {
  const transports = [];
  let counter = 0;
  const service = new SerialLogService({
    registry,
    idFactory: () => `serial-wait-${++counter}`,
    createSession: (options) => {
      const transport = new FakeTransport();
      transports.push(transport);
      return new SerialSession({ ...options, transport });
    },
  });
  return { service, transports };
}

function makeRegistry() {
  const registry = new ClientRegistry({ rootToken: ROOT_TOKEN });
  return { registry };
}

function mcpToken(registry, projectKey) {
  return registry.register({ kind: 'mcp', projectKey, agent: 'wait-test', pid: 11 }).token;
}

function actionRequest(action, params, kind = 'shell') {
  return { action, params, client: { kind, pid: 11 } };
}

function assertTimeoutShape(result, expected) {
  assert.equal(result.status, 'timeout');
  assert.equal(result.timeout, true);
  assert.equal(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0, true);
  assert.equal(result.state, expected.state);
  assert.equal(result.presence, expected.presence);
  assert.deepEqual(result.session, {
    id: expected.id,
    path: expected.path,
    state: expected.sessionState,
    presence: expected.sessionPresence,
  });
}

/* ─────────────────────── SerialSession.waitForPresence ─────────────────────── */

test('waitForPresence: omitted afterCursor reports status:current with observedAt and no fabricated event', async (t) => {
  const session = makeSession({ id: 'presence-immediate', path: 'COM9' });
  await session.open();
  t.after(() => session.close());

  const beforeFirst = Date.now();
  const first = await session.waitForPresence({ event: 'online', timeoutMs: 500 });
  const afterFirst = Date.now();
  const second = await session.waitForPresence({ event: 'online', timeoutMs: 500 });
  const afterSecond = Date.now();

  // 连续两次立即命中：各自只报告观测时间，不重放/不伪造迁移事件。
  for (const [result, lower, upper] of [
    [first, beforeFirst, afterFirst],
    [second, afterFirst, afterSecond],
  ]) {
    assert.equal(result.status, 'current');
    assert.equal(result.elapsedMs, 0);
    assert.equal(Object.hasOwn(result, 'event'), false, 'current 结局不得带 event 字段');
    assert.equal(Object.hasOwn(result, 'timeout'), false, 'current 结局不得带 timeout');
    assert.equal(result.state, 'connected', '顶层 state 用会话内部状态，与 timeout 结局一致');
    assert.equal(result.presence, 'online');
    assert.deepEqual(result.session, { id: 'presence-immediate', path: 'COM9', state: 'open', presence: 'online' });
    assert.match(result.observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const observed = Date.parse(result.observedAt);
    assert.equal(Number.isNaN(observed), false);
    assert.equal(observed >= lower && observed <= upper, true, 'observedAt 是本次调用的 Host 观测时刻');
  }

  // 默认 event 是 online：省略 event 同样命中当前态。
  const defaulted = await session.waitForPresence({});
  assert.equal(defaulted.status, 'current');
  assert.equal(defaulted.presence, 'online');
  assert.equal(Object.hasOwn(defaulted, 'event'), false);
});

test('waitForPresence: real transitions still resolve status:event with the recorded cursor and timestamp', async (t) => {
  const session = makeSession({ id: 'presence-transition', path: 'COM20' });
  await session.open();
  t.after(() => session.close());

  // offline → online：等待中的 waiter 由真实迁移 settle，event 取迁移记录本身。
  await session.noteDeviceLost('lost');
  const pending = session.waitForPresence({ event: 'online', timeoutMs: 500 });
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
  await session.open();
  const result = await pending;

  assert.equal(result.status, 'event');
  assert.equal(Object.hasOwn(result, 'observedAt'), false, 'event 结局不带 current 的观测字段');
  assert.equal(result.event.type, 'online');
  assert.equal(result.event.cursor, 3);
  assert.equal(result.event.state, 'connected');
  assert.equal(result.event.presence, 'online');
  assert.equal(result.event.timestamp, new Date(result.event.hostTime).toISOString());
  assert.deepEqual(result.session, { id: 'presence-transition', path: 'COM20', state: 'open', presence: 'online' });

  // 历史扫描同样只回放记录时间：cursor 1 记录于上面的 15ms 等待之前，
  // 若 event.timestamp 改取返回时刻，这里必然落在 scanAfter 之后。
  const scanAfter = Date.now();
  const replay = await session.waitForPresence({ event: 'online', afterCursor: 0, timeoutMs: 50 });
  assert.equal(replay.status, 'event');
  assert.equal(replay.event.cursor, 1, 'scan 返回保留窗口内最早的匹配事件');
  assert.equal(replay.event.timestamp, new Date(replay.event.hostTime).toISOString());
  assert.equal(Date.parse(replay.event.timestamp) < scanAfter, true, 'event.timestamp 只能来自真实迁移记录');
});

test('waitForPresence: afterCursor never returns current for an already-matching presence', async (t) => {
  const session = makeSession({ id: 'presence-cursor-current', path: 'COM21' });
  await session.open();
  t.after(() => session.close());

  // 当前已 connected（online），但调用方给了 afterCursor：只能等严格更新的真实事件。
  assertTimeoutShape(
    await session.waitForPresence({ event: 'online', afterCursor: 1, timeoutMs: 20 }),
    { state: 'connected', presence: 'online', id: 'presence-cursor-current', path: 'COM21', sessionState: 'open', sessionPresence: 'online' },
  );

  // 下一次真实 online 迁移到来时按事件返回。
  await session.suspendForFlash();
  const pending = session.waitForPresence({ event: 'online', afterCursor: 1, timeoutMs: 500 });
  await Promise.resolve();
  await session.resumeAfterFlash();
  const result = await pending;
  assert.equal(result.status, 'event');
  assert.equal(result.event.cursor, 3);
  assert.equal(result.event.type, 'online');
});

test('waitForPresence: non-matching current presence waits for the next transition and reports offline reason', async (t) => {
  const session = makeSession({ id: 'presence-offline', path: 'COM10' });
  await session.open();
  t.after(() => session.close());

  const pending = session.waitForPresence({ event: 'offline', timeoutMs: 500 });
  await Promise.resolve();
  await session.noteDeviceLost('lost');

  const result = await pending;
  assert.equal(result.status, 'event');
  assert.equal(result.event.cursor, 2);
  assert.equal(result.event.type, 'offline');
  assert.equal(result.event.state, 'waiting-device');
  assert.equal(result.event.presence, 'offline');
  assert.equal(result.event.reason, 'device/offline');
  assert.equal(result.event.lineCursor, 2);
  assert.deepEqual(result.session, { id: 'presence-offline', path: 'COM10', state: 'open', presence: 'offline' });
});

test('waitForPresence: suspend/resume records only presence changes and scans retained events by cursor', async (t) => {
  const session = makeSession({ id: 'presence-cycle', path: 'COM11' });
  await session.open();
  t.after(() => session.close());

  await session.suspendForFlash();
  await session.suspendForFlash(); // 已在 flashing：幂等，不新增事件
  await session.resumeAfterFlash(); // resuming 与 suspended 同值，不重复记录；connected 才记 online

  const suspended = await session.waitForPresence({ event: 'suspended', afterCursor: 1, timeoutMs: 50 });
  assert.equal(suspended.event.cursor, 2);
  assert.equal(suspended.event.state, 'flashing');
  assert.equal(suspended.event.presence, 'suspended');
  assert.equal(suspended.event.reason, null);

  const online = await session.waitForPresence({ event: 'online', afterCursor: 1, timeoutMs: 50 });
  assert.equal(online.event.cursor, 3, 'scan skips cursor 2 (suspended) and matches cursor 3');
  assert.equal(online.event.state, 'connected');

  // resuming 没有产生第二个 suspended 事件。
  assertTimeoutShape(
    await session.waitForPresence({ event: 'suspended', afterCursor: 2, timeoutMs: 20 }),
    { state: 'connected', presence: 'online', id: 'presence-cycle', path: 'COM11', sessionState: 'open', sessionPresence: 'online' },
  );
  // 给了 afterCursor 就只看严格大于：游标等于当前游标不立即命中。
  assertTimeoutShape(
    await session.waitForPresence({ event: 'online', afterCursor: 3, timeoutMs: 20 }),
    { state: 'connected', presence: 'online', id: 'presence-cycle', path: 'COM11', sessionState: 'open', sessionPresence: 'online' },
  );
  // presence 事件不写日志文本行。
  assert.deepEqual(session.getSnapshot().lines, []);
});

test('waitForPresence: lineCursor follows total log lines and does not advance on presence events', async (t) => {
  const session = makeSession({ id: 'presence-line-cursor', path: 'COM12' });
  await session.open();
  t.after(() => session.close());

  await session.write('hello\n');
  assert.equal(session.getSnapshot().lines.length, 1);

  const pending = session.waitForPresence({ event: 'offline', afterCursor: 1, timeoutMs: 500 });
  await Promise.resolve();
  await session.noteDeviceLost('lost');
  const result = await pending;
  assert.equal(result.event.cursor, 2);
  assert.equal(result.event.lineCursor, 3, 'the offline workflow line is the last recorded line');
  assert.equal(session.getSnapshot().lines.length, 2, 'the offline workflow line is a text line, presence events are not');
});

test('waitForPresence: timeout resolves with session snapshot fields', async (t) => {
  const session = makeSession({ id: 'presence-timeout', path: 'COM13' });
  await session.open();
  t.after(() => session.close());
  await session.suspendForFlash();

  const result = await session.waitForPresence({ event: 'online', timeoutMs: 20 });
  assertTimeoutShape(result, {
    state: 'flashing',
    presence: 'suspended',
    id: 'presence-timeout',
    path: 'COM13',
    sessionState: 'open',
    sessionPresence: 'suspended',
  });
});

test('waitForPresence: validation failures, cursor bounds and cursor-expired after 256-event retention window', async (t) => {
  const session = makeSession({ id: 'presence-retention', path: 'COM14' });
  await session.open();
  t.after(() => session.close());

  for (const badEvent of ['bogus', '', 42, null]) {
    const error = await captureRejection(session.waitForPresence({ event: badEvent, timeoutMs: 10 }));
    assert.equal(error.code, 'session/validation-failed', `event ${JSON.stringify(badEvent)}`);
  }
  for (const badCursor of [-1, 1.5, '0', null, Number.NaN]) {
    const error = await captureRejection(session.waitForPresence({ event: 'online', afterCursor: badCursor, timeoutMs: 10 }));
    assert.equal(error.code, 'session/validation-failed', `afterCursor ${JSON.stringify(badCursor)}`);
  }
  for (const badTimeout of [0, -5, 60001, 1.5, '20', Number.NaN]) {
    const error = await captureRejection(session.waitForPresence({ event: 'online', timeoutMs: badTimeout }));
    assert.equal(error.code, 'session/validation-failed', `timeoutMs ${JSON.stringify(badTimeout)}`);
  }

  const ahead = await captureRejection(session.waitForPresence({ event: 'online', afterCursor: 2, timeoutMs: 10 }));
  assert.equal(ahead.code, 'session/validation-failed');
  assert.deepEqual(ahead.details, { cursor: 1 });

  for (let i = 0; i < 128; i += 1) {
    await session.suspendForFlash();
    await session.resumeAfterFlash();
  }
  // 1 条初始 online + 128×2 = 257 条；只保留最近 256 条 → 保留 2..257。
  const expired = await captureRejection(session.waitForPresence({ event: 'suspended', afterCursor: 0, timeoutMs: 20 }));
  assert.equal(expired.code, 'session/cursor-expired');
  assert.deepEqual(expired.details, { oldestCursor: 2 });

  const oldestAllowed = await session.waitForPresence({ event: 'suspended', afterCursor: 1, timeoutMs: 20 });
  assert.equal(oldestAllowed.event.cursor, 2);
  assert.equal(oldestAllowed.event.type, 'suspended');

  const newest = await session.waitForPresence({ event: 'online', afterCursor: 256, timeoutMs: 20 });
  assert.equal(newest.event.cursor, 257);
  assert.equal(newest.event.type, 'online');

  const beyondCurrent = await captureRejection(session.waitForPresence({ event: 'online', afterCursor: 258, timeoutMs: 10 }));
  assert.equal(beyondCurrent.code, 'session/validation-failed');
  assert.deepEqual(beyondCurrent.details, { cursor: 257 });
});

test('waitForPresence: close rejects pending waiters with session/closed details; already closed rejects immediately', async (t) => {
  const session = makeSession({ id: 'presence-closed', path: 'COM15' });
  await session.open();
  t.after(() => session.close());

  const pending = session.waitForPresence({ event: 'offline', afterCursor: 1, timeoutMs: 1000 });
  await Promise.resolve();
  await session.close();
  const error = await captureRejection(pending);
  assert.equal(error.code, 'session/closed');
  assert.equal(error.details.status, 'session-closed');
  assert.equal(error.details.sessionId, 'presence-closed');
  assert.equal(error.details.state, 'disconnected');
  assert.equal(Number.isInteger(error.details.elapsedMs) && error.details.elapsedMs >= 0, true);

  const immediate = await captureRejection(session.waitForPresence({ event: 'online', timeoutMs: 1000 }));
  assert.equal(immediate.code, 'session/closed');
  assert.deepEqual(immediate.details, {
    status: 'session-closed',
    elapsedMs: 0,
    sessionId: 'presence-closed',
    state: 'disconnected',
  });
});

test('waitForPresence: closing suppresses presence events while the transport release is still pending', async (t) => {
  const transport = new GatedCloseTransport();
  const session = makeSession({ id: 'presence-closing', path: 'COM16', transport });
  await session.open();

  const closing = session.close();
  await waitFor(() => transport.closeStarted);
  // closing 中掉线：状态变化可见，但不允许新记 offline 事件。
  await session.noteDeviceLost('lost');
  assert.equal(session.getState(), 'connected', 'closing 期间不改写状态');

  const result = await session.waitForPresence({ event: 'offline', afterCursor: 1, timeoutMs: 25 });
  assertTimeoutShape(result, {
    state: 'connected',
    presence: 'online',
    id: 'presence-closing',
    path: 'COM16',
    sessionState: 'open',
    sessionPresence: 'online',
  });

  transport.releaseClose();
  await closing;
  t.after(() => session.close());
});

test('waitForPresence: abort rejects with session/aborted before and during the wait', async (t) => {
  const session = makeSession({ id: 'presence-abort', path: 'COM17' });
  await session.open();
  t.after(() => session.close());

  const preAborted = new AbortController();
  preAborted.abort();
  const before = await captureRejection(
    session.waitForPresence({ event: 'offline', timeoutMs: 500, signal: preAborted.signal }),
  );
  assert.equal(before.code, 'session/aborted');

  const controller = new AbortController();
  const pending = session.waitForPresence({ event: 'offline', timeoutMs: 500, signal: controller.signal });
  controller.abort();
  const during = await captureRejection(pending);
  assert.equal(during.code, 'session/aborted');

  // 中止后的 waiter 不再被后续状态迁移影响。
  await session.suspendForFlash();
  assert.equal(session.getState(), 'flashing');
});

test('waitForPresence: concurrent waiters share one transition and settle independently', async (t) => {
  const session = makeSession({ id: 'presence-concurrent', path: 'COM18' });
  await session.open();
  t.after(() => session.close());
  await session.suspendForFlash();

  const onlineWaiter = session.waitForOnline({ timeoutMs: 500 });
  const presenceOnline = session.waitForPresence({ event: 'online', afterCursor: 2, timeoutMs: 500 });
  const presenceDefault = session.waitForPresence({ event: 'online', timeoutMs: 500 });
  const offlineWaiter = session.waitForPresence({ event: 'offline', afterCursor: 2, timeoutMs: 30 });

  await session.resumeAfterFlash();

  const [legacy, first, second] = await Promise.all([onlineWaiter, presenceOnline, presenceDefault]);
  assert.equal(legacy.online, true);
  assert.equal(legacy.state, 'connected');
  assert.equal(Number.isFinite(legacy.lastSeen), true);
  assert.equal(first.event.cursor, 3);
  assert.equal(first.event.type, 'online');
  assert.equal(second.event.cursor, 3);
  assert.equal(second.event.type, 'online');

  assertTimeoutShape(await offlineWaiter, {
    state: 'connected',
    presence: 'online',
    id: 'presence-concurrent',
    path: 'COM18',
    sessionState: 'open',
    sessionPresence: 'online',
  });
});

test('waitForOnline regression: same waiter primitive resolves, times out and rejects closed/ambiguous', async (t) => {
  const session = makeSession({ id: 'legacy-online', path: 'COM19' });
  await session.open();
  t.after(() => session.close());
  await session.suspendForFlash();

  const pending = session.waitForOnline({ timeoutMs: 500 });
  await session.resumeAfterFlash();
  const online = await pending;
  assert.equal(online.online, true);
  assert.equal(online.state, 'connected');
  assert.equal(Number.isFinite(online.lastSeen), true);

  await session.suspendForFlash();
  const timedOut = await session.waitForOnline({ timeoutMs: 20 });
  assert.equal(timedOut.online, false);
  assert.equal(timedOut.timeout, true);
  assert.equal(timedOut.state, 'flashing');
  assert.equal(Number.isFinite(timedOut.lastSeen), true);

  await session.close();
  const closed = await captureRejection(session.waitForOnline({ timeoutMs: 20 }));
  assert.equal(closed.code, 'session/closed');
});

test('waitForPresence: intermittent offline → online transition and ambiguous target mismatch', async (t) => {
  let resolved = null;
  const session = new SerialSession({
    id: 'presence-intermittent',
    path: '',
    baudRate: 115200,
    stableId: 'usb-wait-presence-1',
    reconnectDelaysMs: [5],
    resolvePort: async () => resolved,
    transportFactory: () => new FakeTransport(),
  });
  await session.open();
  t.after(() => session.close());
  assert.equal(session.getState(), 'waiting-device');

  // 初始 waiting-device 记了一条 offline（cursor 1）。
  const offline = await session.waitForPresence({ event: 'offline', afterCursor: 0, timeoutMs: 50 });
  assert.equal(offline.event.cursor, 1);
  assert.equal(offline.event.state, 'waiting-device');
  assert.equal(offline.event.presence, 'offline');
  assert.equal(offline.event.reason, 'device/offline');

  const onlinePending = session.waitForPresence({ event: 'online', afterCursor: 1, timeoutMs: 500 });
  resolved = { path: 'COM31' };
  const online = await onlinePending;
  assert.equal(online.event.type, 'online');
  assert.equal(online.event.cursor, 2);
  assert.equal(online.event.port, 'COM31');
  assert.equal(online.event.state, 'connected');
  assert.equal(online.event.presence, 'online');

  const ambiguousSession = new SerialSession({
    id: 'presence-ambiguous',
    path: '',
    baudRate: 115200,
    stableId: 'usb-wait-presence-2',
    resolvePort: async () => ({ ambiguous: true, matches: [{ path: 'COM32' }, { path: 'COM33' }] }),
    transportFactory: () => new FakeTransport(),
  });
  const openError = await captureRejection(ambiguousSession.open());
  assert.equal(openError.code, 'device/ambiguous');
  t.after(() => ambiguousSession.close());

  // 省略 afterCursor 的当前态命中：返回 current，不重放 cursor 1 的迁移事件。
  const ambiguous = await ambiguousSession.waitForPresence({ event: 'ambiguous', timeoutMs: 50 });
  assert.equal(ambiguous.status, 'current');
  assert.equal(Object.hasOwn(ambiguous, 'event'), false);
  assert.equal(ambiguous.state, 'ambiguous');
  assert.equal(ambiguous.presence, 'ambiguous');
  assert.equal(ambiguous.session.state, 'open');
  assert.equal(ambiguous.session.presence, 'ambiguous');

  const mismatch = await captureRejection(ambiguousSession.waitForPresence({ event: 'online', timeoutMs: 50 }));
  assert.equal(mismatch.code, 'device/ambiguous');
  const mismatchFromScan = await captureRejection(
    ambiguousSession.waitForPresence({ event: 'offline', afterCursor: 0, timeoutMs: 50 }),
  );
  assert.equal(mismatchFromScan.code, 'device/ambiguous');
});

/* ───────────────────────────── 动作层 serial.wait ───────────────────────────── */

test('serial.wait action: parameter table and validation failures', async () => {
  const registry = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: registry, services: {} });
  assert.deepEqual(Object.keys(dispatcher.actionFor('serial.wait')), [
    'sessionId', 'stableId', 'event', 'afterCursor', 'timeoutMs', 'match',
  ]);
  const token = registry.rootToken;

  const cases = [
    [null, 'serial.wait 的参数必须是一个对象'],
    ['not-an-object', 'serial.wait 的参数必须是一个对象'],
    [{ sessionId: '' }, 'sessionId：sessionId 必须是非空字符串'],
    [{ sessionId: '   ' }, 'sessionId：sessionId 必须是非空字符串'],
    [{ sessionId: 7 }, 'sessionId：sessionId 必须是非空字符串'],
    [{ stableId: 7 }, 'stableId：stableId 必须是非空字符串'],
    [{ sessionId: 's1', event: 'gone' }, 'event：event 必须是 online/offline/ambiguous/suspended/line 之一'],
    [{ sessionId: 's1', event: 'line' }, 'event "line" requires match.contains (1–128 chars)'],
    [{ sessionId: 's1', event: 'online', match: { contains: 'x' } }, 'match is only valid with event "line"'],
    [{ sessionId: 's1', event: 'line', match: { contains: '' } }, 'match：match.contains 必须是 1–128 字符的字符串'],
    [{ sessionId: 's1', event: 'line', match: { contains: 'x', extra: 1 } }, 'match：match 只接受 contains'],
    [{ sessionId: 's1', afterCursor: -1 }, 'afterCursor：afterCursor 必须是非负整数'],
    [{ sessionId: 's1', afterCursor: 1.5 }, 'afterCursor：afterCursor 必须是非负整数'],
    [{ sessionId: 's1', timeoutMs: 0 }, 'timeoutMs：timeoutMs 必须是 1–60000 的整数'],
    [{ sessionId: 's1', timeoutMs: 60001 }, 'timeoutMs：timeoutMs 必须是 1–60000 的整数'],
    [{ sessionId: 's1', timeoutMs: 1.5 }, 'timeoutMs：timeoutMs 必须是 1–60000 的整数'],
    [{}, 'exactly one of sessionId or stableId is required'],
    [{ sessionId: 's1', stableId: 'd1' }, 'exactly one of sessionId or stableId is required'],
    [{ sessionId: 's1', stableId: '   ' }, 'stableId：stableId 必须是非空字符串'],
  ];
  for (const [params, expected] of cases) {
    const result = await dispatcher.dispatch(actionRequest('serial.wait', params), { token });
    assert.equal(result.ok, false, JSON.stringify(params));
    assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(params));
    assert.equal(result.error.message, expected, JSON.stringify(params));
  }
});

test('serial.wait action: sessionId waits for a presence event and preserves session/closed details', async (t) => {
  const { service } = makeService();
  t.after(() => service.dispose());
  const session = await service.open({ path: 'COM20', baudRate: 115200, projectKey: PROJECT_A });
  const { registry } = makeRegistry();
  const tokenA = mcpToken(registry, PROJECT_A);
  const dispatcher = createActionDispatcher({ clientRegistry: registry, services: { sessions: service } });

  const immediate = await dispatcher.dispatch(
    actionRequest('serial.wait', { projectKey: PROJECT_A, sessionId: session.id, event: 'online' }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(immediate.ok, true);
  assert.equal(immediate.value.status, 'current');
  assert.equal(immediate.value.elapsedMs, 0);
  assert.equal(Object.hasOwn(immediate.value, 'event'), false, '立即命中不伪造事件');
  assert.match(immediate.value.observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(immediate.value.state, 'connected');
  assert.equal(immediate.value.presence, 'online');
  assert.equal(immediate.value.session.id, session.id);
  assert.equal(immediate.value.session.path, 'COM20');
  assert.equal(immediate.value.session.state, 'open');
  assert.equal(immediate.value.session.presence, 'online');

  const pending = dispatcher.dispatch(
    actionRequest('serial.wait', {
      projectKey: PROJECT_A, sessionId: session.id, event: 'offline', afterCursor: 1, timeoutMs: 500,
    }, 'mcp'),
    { token: tokenA },
  );
  await Promise.resolve();
  await session.noteDeviceLost('lost');
  const event = await pending;
  assert.equal(event.ok, true);
  assert.equal(event.value.status, 'event');
  assert.equal(event.value.event.cursor, 2);
  assert.equal(event.value.event.type, 'offline');
  assert.equal(event.value.event.state, 'waiting-device');
  assert.equal(event.value.event.presence, 'offline');
  assert.equal(event.value.event.reason, 'device/offline');
  assert.deepEqual(event.value.session, {
    id: session.id, path: 'COM20', state: 'open', presence: 'offline',
  });

  // 新开一条会话测试关闭等待：关闭时 waiter 被 reject，details 完整带回动作结果。
  const closingSession = await service.open({ path: 'COM21', baudRate: 115200, projectKey: PROJECT_A });
  const waiting = dispatcher.dispatch(
    actionRequest('serial.wait', {
      projectKey: PROJECT_A, sessionId: closingSession.id, event: 'offline', timeoutMs: 1000,
    }, 'mcp'),
    { token: tokenA },
  );
  await Promise.resolve();
  await closingSession.close();
  const closed = await waiting;
  assert.equal(closed.ok, false);
  assert.equal(closed.error.code, 'session/closed');
  assert.equal(closed.error.details.status, 'session-closed');
  assert.equal(closed.error.details.sessionId, closingSession.id);
  assert.equal(closed.error.details.state, 'disconnected');
  assert.equal(Number.isInteger(closed.error.details.elapsedMs) && closed.error.details.elapsedMs >= 0, true);
});

test('serial.wait action: timeout, afterCursor validation and cursor-expired keep details', async (t) => {
  const { service } = makeService();
  t.after(() => service.dispose());
  const session = await service.open({ path: 'COM22', baudRate: 115200, projectKey: PROJECT_A });
  const { registry } = makeRegistry();
  const tokenA = mcpToken(registry, PROJECT_A);
  const dispatcher = createActionDispatcher({ clientRegistry: registry, services: { sessions: service } });

  const timedOut = await dispatcher.dispatch(
    actionRequest('serial.wait', {
      projectKey: PROJECT_A, sessionId: session.id, event: 'offline', timeoutMs: 20,
    }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(timedOut.ok, true);
  assertTimeoutShape(timedOut.value, {
    state: 'connected',
    presence: 'online',
    id: session.id,
    path: 'COM22',
    sessionState: 'open',
    sessionPresence: 'online',
  });

  const ahead = await dispatcher.dispatch(
    actionRequest('serial.wait', {
      projectKey: PROJECT_A, sessionId: session.id, event: 'online', afterCursor: 5, timeoutMs: 20,
    }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(ahead.ok, false);
  assert.equal(ahead.error.code, 'session/validation-failed');
  assert.deepEqual(ahead.error.details, { cursor: 1 });

  for (let i = 0; i < 128; i += 1) {
    await session.suspendForFlash();
    await session.resumeAfterFlash();
  }
  const expired = await dispatcher.dispatch(
    actionRequest('serial.wait', {
      projectKey: PROJECT_A, sessionId: session.id, event: 'online', afterCursor: 0, timeoutMs: 20,
    }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'session/cursor-expired');
  assert.deepEqual(expired.error.details, { oldestCursor: 2 });

  const newest = await dispatcher.dispatch(
    actionRequest('serial.wait', {
      projectKey: PROJECT_A, sessionId: session.id, event: 'online', afterCursor: 256, timeoutMs: 20,
    }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(newest.ok, true);
  assert.equal(newest.value.event.cursor, 257);
});

test('serial.wait action: stableId lookup never creates sessions; ambiguous stableId reports device/ambiguous', async (t) => {
  const injectedRegistry = new SessionRegistry();
  const { service } = makeService({ registry: injectedRegistry });
  t.after(() => service.dispose());
  const { registry } = makeRegistry();
  const tokenA = mcpToken(registry, PROJECT_A);
  const dispatcher = createActionDispatcher({ clientRegistry: registry, services: { sessions: service } });

  const before = service.listSessions({ scope: scopeA }).length;
  for (const params of [
    { projectKey: PROJECT_A, stableId: 'missing-stable' },
    { projectKey: PROJECT_A, sessionId: 'missing-session' },
  ]) {
    const result = await dispatcher.dispatch(actionRequest('serial.wait', params, 'mcp'), { token: tokenA });
    assert.equal(result.ok, false, JSON.stringify(params));
    assert.equal(result.error.code, 'session/not-found', JSON.stringify(params));
  }
  assert.equal(service.listSessions({ scope: scopeA }).length, before, 'wait must never create a session');

  const session = await service.open({
    path: 'COM23', baudRate: 115200, stableId: 'usb-stable-1', projectKey: PROJECT_A,
  });
  const found = await dispatcher.dispatch(
    actionRequest('serial.wait', { projectKey: PROJECT_A, stableId: 'usb-stable-1', event: 'offline' }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(found.ok, true);
  assert.equal(found.value.status, 'current');
  assert.equal(found.value.presence, 'offline');
  assert.equal(found.value.session.id, session.id);
  assert.equal(found.value.session.path, 'COM23');

  // 直接向注册表登记两条同身份会话（正常 open 会因身份冲突拒绝），验证查找端绝不静默挑一条。
  for (const [id, path] of [['dup-a', 'COM24'], ['dup-b', 'COM25']]) {
    injectedRegistry.add({
      devSessionId: id,
      role: CHANNEL_ROLE.SERIAL,
      projectKey: PROJECT_A,
      session: {
        getInfo: () => ({ id, path, baudRate: 115200, stableId: 'usb-stable-dup', state: 'waiting-device' }),
        getState: () => 'waiting-device',
        close: async () => {},
        subscribe: () => () => {},
      },
      meta: { projectKey: PROJECT_A, origin: 'human', createdAt: 1 },
    });
  }
  const ambiguous = await dispatcher.dispatch(
    actionRequest('serial.wait', { projectKey: PROJECT_A, stableId: 'usb-stable-dup', event: 'online' }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'device/ambiguous');
  assert.match(ambiguous.error.message, /usb-stable-dup/);
});

test('serial.wait action: project scope isolates sessionId and stableId lookups and enforces mcp project hint', async (t) => {
  const { service } = makeService();
  t.after(() => service.dispose());
  const { registry } = makeRegistry();
  const tokenA = mcpToken(registry, PROJECT_A);
  const tokenB = mcpToken(registry, PROJECT_B);
  const dispatcher = createActionDispatcher({ clientRegistry: registry, services: { sessions: service } });

  const sessionA = await service.open({
    path: 'COM26', baudRate: 115200, stableId: 'usb-shared-stable', projectKey: PROJECT_A,
  });
  const sessionB = await service.open({
    path: 'COM27', baudRate: 115200, stableId: 'usb-shared-stable', projectKey: PROJECT_B,
  });

  const fromA = await dispatcher.dispatch(
    actionRequest('serial.wait', { projectKey: PROJECT_A, stableId: 'usb-shared-stable', event: 'online' }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(fromA.ok, true);
  assert.equal(fromA.value.session.id, sessionA.id);
  assert.equal(fromA.value.session.path, 'COM26');

  const fromB = await dispatcher.dispatch(
    actionRequest('serial.wait', { projectKey: PROJECT_B, stableId: 'usb-shared-stable', event: 'online' }, 'mcp'),
    { token: tokenB },
  );
  assert.equal(fromB.ok, true);
  assert.equal(fromB.value.session.id, sessionB.id);
  assert.equal(fromB.value.session.path, 'COM27');

  const crossSession = await dispatcher.dispatch(
    actionRequest('serial.wait', { projectKey: PROJECT_B, sessionId: sessionA.id, event: 'online' }, 'mcp'),
    { token: tokenB },
  );
  assert.equal(crossSession.ok, false);
  assert.equal(crossSession.error.code, 'session/not-found');

  // mcp 调用必须有与令牌绑定一致的项目提示；root token 冒充 mcp 也不行。
  const missingHint = await dispatcher.dispatch(
    actionRequest('serial.wait', { sessionId: sessionA.id, event: 'online' }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(missingHint.ok, false);
  assert.equal(missingHint.error.code, 'session/scope-required');

  const wrongHint = await dispatcher.dispatch(
    actionRequest('serial.wait', { projectKey: PROJECT_B, sessionId: sessionA.id, event: 'online' }, 'mcp'),
    { token: tokenA },
  );
  assert.equal(wrongHint.ok, false);
  assert.equal(wrongHint.error.code, 'session/scope-required');

  const rootAsMcp = await dispatcher.dispatch(
    actionRequest('serial.wait', { projectKey: PROJECT_A, sessionId: sessionA.id, event: 'online' }, 'mcp'),
    { token: registry.rootToken },
  );
  assert.equal(rootAsMcp.ok, false);
  assert.equal(rootAsMcp.error.code, 'session/scope-required');

  // 根令牌 shell 调用跨项目可见（既有全局作用域语义不变）。
  const rootShell = await dispatcher.dispatch(
    actionRequest('serial.wait', { sessionId: sessionB.id, event: 'online' }, 'shell'),
    { token: registry.rootToken },
  );
  assert.equal(rootShell.ok, true);
  assert.equal(rootShell.value.session.id, sessionB.id);
});

test('serial.wait action: non-serial or session without waitForPresence fails cleanly', async () => {
  const { registry } = makeRegistry();
  const token = registry.rootToken;
  const sessions = {
    listSessions: () => [
      { id: 'ssh-1', sessionType: 'ssh', name: 'ssh', project: PROJECT_A },
      { id: 'serial-stub', sessionType: 'serial', name: 'stub', project: PROJECT_A },
    ],
    getSession: (id) => (id === 'serial-stub' ? {} : null),
  };
  const dispatcher = createActionDispatcher({ clientRegistry: registry, services: { sessions } });

  const ssh = await dispatcher.dispatch(actionRequest('serial.wait', { sessionId: 'ssh-1' }), { token });
  assert.equal(ssh.ok, false);
  assert.equal(ssh.error.code, 'session/not-found');

  const stub = await dispatcher.dispatch(actionRequest('serial.wait', { sessionId: 'serial-stub' }), { token });
  assert.equal(stub.ok, false);
  assert.equal(stub.error.code, 'device/offline');
  assert.match(stub.error.message, /does not support presence waiting/);
});

test('serial_wait MCP result: flattens the action value and keeps failure details', () => {
  const okResult = mcpResult({
    ok: true,
    value: {
      status: 'timeout',
      timeout: true,
      elapsedMs: 12,
      state: 'connected',
      presence: 'online',
      session: { id: 'serial-1', path: 'COM9', state: 'open', presence: 'online' },
    },
  }, 'serial_wait');
  assert.equal(okResult.isError, undefined);
  assert.deepEqual(JSON.parse(okResult.content[0].text), {
    ok: true,
    status: 'timeout',
    timeout: true,
    elapsedMs: 12,
    state: 'connected',
    presence: 'online',
    session: { id: 'serial-1', path: 'COM9', state: 'open', presence: 'online' },
  });

  const details = { status: 'session-closed', elapsedMs: 3, sessionId: 'serial-1', state: 'disconnected' };
  const closed = mcpResult({
    ok: false,
    error: { code: 'session/closed', message: 'Session serial-1 is closed', details },
  }, 'serial_wait');
  assert.equal(closed.isError, true);
  assert.deepEqual(JSON.parse(closed.content[0].text), {
    ok: false,
    error: { code: 'session/closed', message: 'Session serial-1 is closed', details },
  });
});
