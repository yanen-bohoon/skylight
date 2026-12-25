import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PUBLIC_STATES,
  PRESENCES,
  INTERNAL_STATES,
  TRANSITION_CODES,
  presenceOf,
  publicStateOf,
  isTransitionAllowed,
  checkTransition,
  transition,
  closingState,
} from '../host/session-state.js';
import { SerialLogService } from '../host/serial-service.js';
import { CHANNEL_ROLE, SessionRegistry } from '../host/session-registry.js';
import { HostEvents } from '../host/host-events.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 契约来源：U-standalone-host-tech-spec.md v5（a00db21）§3.4 表（12 行，flashing/resuming 共用一行，
// 展开成 13 个内部状态）、§4.2 T 表与 I1–I10。表尾「closingFor 置位」那一行不是第 6 个公开状态。
const MAP_ROWS = Object.freeze([
  ['serial', 'connecting', 'opening', 'online'],
  ['serial', 'connected', 'open', 'online'],
  ['serial', 'reconnecting', 'open', 'offline'],
  ['serial', 'waiting-device', 'open', 'offline'],
  ['serial', 'ambiguous', 'open', 'ambiguous'],
  ['serial', 'flashing', 'open', 'suspended'],
  ['serial', 'resuming', 'open', 'suspended'],
  ['serial', 'error', 'error', 'offline'],
  ['serial', 'disconnected', 'closed', 'offline'],
  ['ssh', 'connecting', 'opening', 'online'],
  ['ssh', 'connected', 'open', 'online'],
  ['ssh', 'error', 'error', 'offline'],
  ['ssh', 'disconnected', 'closed', 'offline'],
]);

// §4.2 合法边：11 个用例按边算（T1 + T2/T3/T4/T5/T8/T8b/T9/T10/T11/T11b）。
const LEGAL_EDGES = Object.freeze([
  ['T1', null, 'opening'],
  ['T2', 'opening', 'open'],
  ['T3', 'opening', 'error'],
  ['T4', 'opening', 'closing'],
  ['T5', 'open', 'error'],
  ['T8', 'open', 'closing'],
  ['T8b', 'error', 'closing'],
  ['T9', 'error', 'opening'],
  ['T10', 'closing', 'closed'],
  ['T11', 'closing', 'open'],
  ['T11b', 'closing', 'error'],
]);

// §4.2 I1–I10 全枚举：一条一个用例，逐条断言 from/to/返回码。
const ILLEGAL_EDGES = Object.freeze([
  ['I1', 'opening', 'closed', 'session/validation-failed'],
  ['I2', 'open', 'opening', 'session/validation-failed'],
  ['I3', 'open', 'closed', 'session/validation-failed'],
  ['I4', 'error', 'open', 'session/validation-failed'],
  ['I5', 'error', 'closed', 'session/validation-failed'],
  ['I6', 'closing', 'opening', 'session/validation-failed'],
  ['I7', 'closed', 'opening', 'session/not-found'],
  ['I8', 'closed', 'open', 'session/not-found'],
  ['I9', 'closed', 'error', 'session/not-found'],
  ['I10', 'closed', 'closing', 'session/not-found'],
]);

test('public state: every row of §3.4 maps to the frozen pair', () => {
  for (const [sessionType, internal, state, presence] of MAP_ROWS) {
    assert.equal(publicStateOf(sessionType, internal), state, `${sessionType}/${internal}`);
    assert.equal(presenceOf(sessionType, internal), presence, `${sessionType}/${internal}`);
  }
  const keys = Object.keys(INTERNAL_STATES).sort();
  assert.deepEqual(keys, ['serial', 'ssh'], 'only serial and ssh have internal states');
  const rows = keys.reduce((n, type) => n + INTERNAL_STATES[type].length, 0);
  assert.equal(rows, 13, 'serial 9 + ssh 4 个内部状态，对应 §3.4 的 12 行（flashing/resuming 共用一行）');
  assert.equal(MAP_ROWS.length, 13);
  // 映射的输出永远落在 5 值 / 4 值里，closingFor 不在其中。
  for (const [sessionType, internal] of MAP_ROWS) {
    assert.ok(PUBLIC_STATES.includes(publicStateOf(sessionType, internal)));
    assert.ok(PRESENCES.includes(presenceOf(sessionType, internal)));
  }
});

test('hard rule: waiting-device/reconnecting/ambiguous/flashing never map to closed or error', () => {
  const alive = ['waiting-device', 'reconnecting', 'ambiguous', 'flashing'];
  for (const internal of alive) {
    const pair = { state: publicStateOf('serial', internal), presence: presenceOf('serial', internal) };
    assert.equal(pair.state, 'open', `${internal} is still an open session`);
    assert.notEqual(pair.state, 'closed');
    assert.notEqual(pair.state, 'error');
  }
  assert.equal(presenceOf('serial', 'waiting-device'), 'offline');
  assert.equal(presenceOf('serial', 'reconnecting'), 'offline');
  assert.equal(presenceOf('serial', 'ambiguous'), 'ambiguous');
  assert.equal(presenceOf('serial', 'flashing'), 'suspended');
  assert.equal(presenceOf('serial', 'resuming'), 'suspended');
});

test('hard rule: closed is terminal and does not appear in sessions.list', async () => {
  for (const sessionType of ['serial', 'ssh']) {
    for (const internal of INTERNAL_STATES[sessionType]) {
      const state = publicStateOf(sessionType, internal);
      assert.equal(state === 'closed', internal === 'disconnected', `${sessionType}/${internal}`);
    }
  }
  // closed 不出发边：除 T1 的起点与自环外，任何以 closed 为起点的迁移都非法。
  for (const to of PUBLIC_STATES.filter((s) => s !== 'closed')) {
    assert.equal(isTransitionAllowed('closed', to), false, `closed -> ${to}`);
    assert.equal(checkTransition('closed', to).code, 'session/not-found');
  }

  // 真服务 + 真分派器：关掉之后 `sessions.list` 里没有它（T10 把会话移出注册表）。
  const harness = wiringHarness({});
  const opened = await harness.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const sessionId = opened.value.session.id;
  const before = await harness.call('sessions.list');
  assert.ok(before.value.sessions.some((entry) => entry.id === sessionId), '关之前能在列表里看到');
  const closed = await harness.call('sessions.close', { devSessionId: sessionId });
  assert.equal(closed.ok, true, JSON.stringify(closed.error));
  const after = await harness.call('sessions.list');
  assert.deepEqual(
    after.value.sessions.filter((entry) => entry.id === sessionId),
    [],
    'closed 是终态：不再出现在 sessions.list',
  );
});

test('closed projection: sessions.close answers not-found, reaps the entry and closes its writer', async () => {
  // 端口被驱动关掉的会话会以投影 `closed` 留在注册表里，直到用户关一次才走 T10。
  // 契约 I7–I10 对这种"终态复活"的答案是 session/not-found；但它必须真的收尾，
  // 不是只回一个码——否则下一帧 sessions.list 又会把行画回来（诊断报告 §2 R2）。
  const harness = wiringHarness({});
  const closedWriters = [];
  harness.service.setLogArchive({
    openSession: async () => {
      throw new Error('this case never opens a session');
    },
    closeSession: async (sessionId) => {
      closedWriters.push(sessionId);
      return { sessionId, closedAt: 1765500000000 };
    },
  });
  const session = wiringSession({ id: 'serial-ghost', path: 'COM20', baudRate: 115200, initialState: 'disconnected' });
  harness.registry.add({ devSessionId: 'serial-ghost', role: CHANNEL_ROLE.SERIAL, projectKey: 'test-project', session, meta: {} });
  harness.registry.setName('serial-ghost', 'COM20 #1');

  const listed = await harness.call('sessions.list');
  assert.deepEqual(
    listed.value.sessions.map((entry) => [entry.id, entry.state]),
    [['serial-ghost', 'closed']],
    '前置：注册表里有一条投影为 closed 的会话',
  );

  const closed = await harness.call('sessions.close', { devSessionId: 'serial-ghost' });
  assert.equal(closed.ok, false);
  assert.equal(closed.error.code, 'session/not-found', 'I7–I10：终态复活的答案是 not-found，不是 host/internal');

  assert.equal(session.state.closes, 1, '服务必须真的关掉它');
  assert.deepEqual(closedWriters, ['serial-ghost'], '日志 writer 必须收尾');
  const after = await harness.call('sessions.list');
  assert.deepEqual(after.value.sessions, [], '注册表里不许留幽灵条目');
});

test('closed projection: opening the same port reaps the terminal entry instead of already-active', async () => {
  // owner 实测：终态条目还占着端口名，新建会话选同一个 COM 会被 open 以
  // `session/already-active` 拒掉。终态条目不该占端口名——open 先按 T10 收尾再继续。
  const harness = wiringHarness({});
  const closedWriters = [];
  harness.service.setLogArchive({
    openSession: async () => ({ appendLines: () => {}, stats: () => ({}), close: async () => ({}) }),
    closeSession: async (sessionId) => {
      closedWriters.push(sessionId);
      return { sessionId, closedAt: 1765500000000 };
    },
  });
  const stale = wiringSession({ id: 'serial-ghost', path: 'COM20', baudRate: 115200, initialState: 'disconnected' });
  harness.registry.add({ devSessionId: 'serial-ghost', role: CHANNEL_ROLE.SERIAL, projectKey: 'test-project', session: stale, meta: {} });
  harness.registry.setName('serial-ghost', 'COM20 #1');

  const opened = await harness.call('serial.open', { path: 'COM20', baudRate: 115200, projectKey: 'test-project' });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  assert.notEqual(opened.value.session.id, 'serial-ghost', '这次打开的是一条新会话');
  assert.equal(stale.state.closes, 1, '终态条目要先收尾，不是只让开');
  assert.deepEqual(closedWriters, ['serial-ghost'], '终态条目的日志 writer 也要收尾');
  const listed = await harness.call('sessions.list');
  assert.deepEqual(
    listed.value.sessions.map((entry) => [entry.id, entry.state]),
    [[opened.value.session.id, 'open']],
    '端口名下只剩新会话',
  );
});

test('closed-only: a waiting-device (intermittent) entry is not treated as terminal by sessions.close', async () => {
  // 红线：掉线等待/重连中的间歇会话公开状态是 `open`（waiting-device），F2 的终态分支不许碰它；
  // 用户在此时点关闭，仍按正常关闭路径受理（不是 session/not-found，也不许被提前移除）。
  const harness = wiringHarness({});
  const session = wiringSession({ id: 'int-wait', path: 'COM20', baudRate: 115200, initialState: 'waiting-device' });
  harness.registry.add({ devSessionId: 'int-wait', role: CHANNEL_ROLE.SERIAL, projectKey: 'test-project', session, meta: {} });
  harness.registry.setName('int-wait', 'COM20 #2');

  const listed = await harness.call('sessions.list');
  assert.deepEqual(
    listed.value.sessions.map((entry) => [entry.id, entry.state, entry.presence]),
    [['int-wait', 'open', 'offline']],
    '掉线等待中的间歇会话仍是 open，不是终态',
  );

  const closed = await harness.call('sessions.close', { devSessionId: 'int-wait' });
  assert.equal(closed.ok, true, JSON.stringify(closed.error));
  assert.equal(session.state.closes, 1, '正常关闭路径被受理');
  const after = await harness.call('sessions.list');
  assert.deepEqual(after.value.sessions, [], '是用户关的，不是终态分支兜掉的');
});

for (const [id, from, to, code] of ILLEGAL_EDGES) {
  test(`illegal edge ${id} of 10: ${from}->${to} is rejected with ${code}`, () => {
    assert.equal(isTransitionAllowed(from, to), false);
    assert.deepEqual(checkTransition(from, to), { ok: false, code });
    assert.equal(TRANSITION_CODES[code] !== undefined, true, `${code} is a frozen code`);
    assert.throws(() => transition(from, to), (err) => err.code === code);
  });
}

// S4：11 条合法边一条一个用例（T1 + T2/T3/T4/T5/T8/T8b/T9/T10/T11/T11b）。
test('legal edge table: exactly 11 edges (T 表 13 行 - T12)', () => {
  assert.equal(LEGAL_EDGES.length, 11, 'T 表 13 行 - T12 终态 = 11 条合法边（T8b 不是独立行）');
  assert.equal(LEGAL_EDGES.filter(([, from]) => from !== null).length, 10, '跨状态边 10 条，一条不多');
});
for (const [index, [id, from, to]] of LEGAL_EDGES.entries()) {
  test(`legal edge ${index + 1} of 11: ${id} ${from ?? 'none'} -> ${to}`, () => {
    assert.equal(isTransitionAllowed(from, to), true, `${id} ${from}->${to}`);
    if (from === null) {
      assert.deepEqual(transition(null, to), { ok: true, state: to }, id);
    } else {
      assert.deepEqual(checkTransition(from, to), { ok: true }, id);
      assert.deepEqual(transition(from, to), { ok: true, state: to }, id);
    }
  });
}

test('legal: T1 only accepts opening and only from nothing', () => {
  assert.equal(isTransitionAllowed(null, 'opening'), true);
  assert.equal(isTransitionAllowed('opening', 'opening'), true, 'self loop is not a transition either');
  for (const to of PUBLIC_STATES.filter((s) => s !== 'opening')) {
    assert.equal(checkTransition(null, to).code, 'session/validation-failed', `无 -> ${to}`);
  }
});

test('self loop: T6/T7 assert presence only, no state transition', () => {
  assert.equal(isTransitionAllowed('open', 'open'), true);
  assert.deepEqual(checkTransition('open', 'open'), { ok: true });
  // T6：设备消失但 intermittent，状态仍是 open，只有 presence 从 online 变成 offline。
  assert.equal(publicStateOf('serial', 'connected'), 'open');
  assert.equal(publicStateOf('serial', 'waiting-device'), 'open');
  // T7：歧义 / 烧录 / 重连三档，状态同样是 open，presence 各自不同。
  assert.notEqual(presenceOf('serial', 'connected'), presenceOf('serial', 'ambiguous'));
  assert.notEqual(presenceOf('serial', 'connected'), presenceOf('serial', 'flashing'));
  assert.notEqual(presenceOf('serial', 'connected'), presenceOf('serial', 'reconnecting'));
  // open 的自环不算跨状态迁移，不影响 everywhere 的边表。
  assert.equal(isTransitionAllowed('closing', 'closing'), true);
});

test('closing: closingFor is a projection flag, not a public state', () => {
  assert.deepEqual([...PUBLIC_STATES], ['opening', 'open', 'closing', 'closed', 'error']);
  assert.equal(PUBLIC_STATES.length, 5);
  assert.equal(PUBLIC_STATES.includes('closingFor'), false);
  assert.equal(closingState('open'), 'closing');
  assert.equal(closingState('error'), 'closing');
  assert.equal(closingState('opening'), 'closing');
  assert.equal(closingState('closing'), 'closing');
  assert.equal(closingState('closed'), null, 'closed is terminal, close is not-found instead');
});

test('unknown internal state throws (test goes red first when a new internal state appears)', () => {
  assert.throws(() => publicStateOf('serial', 'no-such-state'), /serial\/no-such-state/);
  assert.throws(() => presenceOf('serial', 'no-such-state'), /serial\/no-such-state/);
  assert.throws(() => publicStateOf('tcp', 'connected'), /tcp/);
  for (const sessionType of ['serial', 'ssh']) {
    for (const internal of INTERNAL_STATES[sessionType]) {
      assert.doesNotThrow(() => publicStateOf(sessionType, internal));
    }
  }
});

/* ───────────── 「事件与动作同源」：迁移由服务发出，不是 handler 自己造 ───────────── */

const WIRING_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 17 + 11) & 0xff)).toString('base64url');

/**
 * 一个行为可控的串口会话：`open()` / `close()` 都能按需挂住或失败。
 *
 * 这里是**真 `SerialLogService` + 真 `HostEvents` + 真 dispatcher** 的整链，替身只有会话本身。
 */
function wiringSession(options) {
  const state = { current: options.initialState ?? 'disconnected', opens: 0, closes: 0 };
  const session = {
    state,
    async open() {
      state.opens += 1;
      if (options.openGate !== undefined) await options.openGate;
      if (options.openError !== undefined) {
        state.current = 'error';
        throw options.openError;
      }
      state.current = 'connected';
      return session;
    },
    async close() {
      state.closes += 1;
      if (options.closeGate !== undefined) await options.closeGate;
      if (options.closeError !== undefined) {
        state.current = 'error';
        throw options.closeError;
      }
      state.current = 'disconnected';
    },
    getInfo: () => ({ id: options.id, path: options.path, baudRate: options.baudRate }),
    getState: () => state.current,
  };
  return session;
}

function wiringHarness(options = {}) {
  const now = () => 1765500000000;
  const bus = new HostEvents({ now });
  const clients = new ClientRegistry({ rootToken: WIRING_ROOT_TOKEN, now });
  const registry = new SessionRegistry();
  const created = [];
  const service = new SerialLogService({
    createSession: (sessionOptions) => {
      const session = wiringSession({
        ...options,
        id: sessionOptions.id,
        path: sessionOptions.path,
        baudRate: sessionOptions.baudRate,
      });
      created.push(session);
      return session;
    },
    registry,
    now,
  });
  service.setEvents(bus);
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { sessions: service },
    now,
    // 这就是"handler 唯一的总线通道"：摘掉它，动作层一条事件也发不出来。
    bindings: options.withHandlerEvents === false ? {} : { events: bus },
  });
  const call = (action, params = {}) => dispatcher.dispatch(
    { action, params, client: { kind: 'shell', pid: 1 } },
    { token: WIRING_ROOT_TOKEN },
  );
  const frames = () => bus.frames.map((frame) => frame.type);
  const since = (seq) => bus.frames.filter((frame) => frame.seq > seq);
  return { bus, service, registry, created, dispatcher, call, frames, since };
}

/** 把一条会话连同它的名字直接放进注册表（用来摆出"error 态但还在"的会话）。 */
function seedErrorSession(service, registry, id = 'serial-err') {
  const session = wiringSession({ id, path: 'COM3', baudRate: 115200, initialState: 'error' });
  registry.add({ devSessionId: id, role: CHANNEL_ROLE.SERIAL, projectKey: 'test-project', session, meta: {} });
  registry.setName(id, 'COM3 #1');
  return session;
}

/**
 * **这条用例要能区分"服务发出"与"handler 伪造"。**
 *
 * 判据不是"总线上有没有这条事件"——handler 自己 `publish` 也能让总线出现它。判据是
 * **把 dispatcher 的 `bindings.events` 摘掉之后，事件还在不在**：动作层唯一的发事件通道
 * 就是 `ctx.bindings.events`，摘掉之后 HANDLER 一条也发不出来；服务那一路是
 * `service.setEvents(bus)` 单独注入的，不受影响。所以"只有服务发的"= 摘掉前后事件流**逐条相同**。
 *
 * 每个迁移都在这个判据下测：
 *  - T1/T2/T3：打开成功与失败；
 *  - T4：打开期间（`open()` 挂起）被 close，`opening→closing`；
 *  - T8：open 态 close；T8b：error 态 close；
 *  - T9：error 态 retry，**就地重开**（同一 id、同一名字、不关旧会话）；
 *  - T10：关闭成功；
 *  - T11：open 态关闭失败回滚；T11b：opening 态关闭失败固定落 error + `session/close-failed`。
 */
test('wiring: events come from the service transition points, not from handlers', async () => {
  // 每个场景跑两遍：一遍带着 handler 的总线通道，一遍摘掉它。两遍事件流必须逐条相同。

  /** 跑一个场景，返回事件类型序列（只跑一遍，由外层对拍）。 */
  const run = async (scenario, extra = {}) => {
    const harness = wiringHarness({ ...extra });
    const result = await scenario(harness);
    // 事件流只取 `session.*`：`sessions.reset` 不是迁移（它由订阅产生，不在总线上）。
    return { harness, result, types: harness.bus.frames.map((frame) => frame.type) };
  };

  // ── ① T1 → T2：打开成功。T1 必须在 `open()` **之前/期间**就已经发了 ──
  {
    let releaseOpen;
    const openGate = new Promise((resolve) => { releaseOpen = resolve; });
    const withHandler = wiringHarness({ openGate });
    const opening = withHandler.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
    await Promise.resolve();
    // 打开还挂在闸上：T1 已经发出，T2 还没出——这正是"受理即发"与"打开成功才发"的分界。
    assert.deepEqual(withHandler.frames(), ['session.opening'], 'T1 必须在受理时发出，不是打开成功后');
    assert.equal(withHandler.bus.frames[0].data.session.state, 'opening');
    releaseOpen();
    const opened = await opening;
    assert.equal(opened.ok, true, JSON.stringify(opened.error));
    assert.deepEqual(withHandler.frames(), ['session.opening', 'session.opened'], 'T2 在连上之后');
    assert.equal(withHandler.bus.frames[1].data.session.state, 'open');
    assert.equal(withHandler.bus.frames[1].data.session.presence, 'online');

    // 摘掉 handler 的总线通道：事件流必须一条不差 —— 这两条都只可能来自服务。
    let release2;
    const gate2 = new Promise((resolve) => { release2 = resolve; });
    const noHandler = wiringHarness({ openGate: gate2, withHandlerEvents: false });
    const opening2 = noHandler.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
    await Promise.resolve();
    assert.deepEqual(noHandler.frames(), ['session.opening'], '摘掉 handler 通道后 T1 仍在（服务发）');
    release2();
    await opening2;
    assert.deepEqual(noHandler.frames(), withHandler.frames(), '摘掉 handler 通道后事件流逐条相同');
  }

  // ── ② T3：打开失败。T1 也必须在（opening→error），且以 E7 收尾 ──
  {
    const failure = Object.assign(new Error('no such port'), { code: 'port/not-found' });
    const withHandler = await run(async ({ call }) => call('serial.open', { path: 'COM9', projectKey: 'test-project' }), { openError: failure });
    assert.equal(withHandler.result.ok, false, '打开失败要以失败返回');
    assert.equal(withHandler.result.error.code, 'port/not-found', '服务给的码原样透出');
    assert.deepEqual(
      withHandler.types,
      ['session.opening', 'session.error', 'session.closed'],
      'T1 → T3 → E7：失败前也进过 opening，失败后必须在事件面收尾',
    );
    const errorFrame = withHandler.harness.bus.frames[1];
    assert.equal(errorFrame.data.session.name, 'COM9 #1', 'T3 保留名字');
    assert.deepEqual(errorFrame.data.error, { code: 'port/not-found', message: 'no such port' });
    // E7 是这条会话在事件面的最后一帧：形状与正常关闭同一份（不加字段）。
    const closedFrame = withHandler.harness.bus.frames.at(-1);
    assert.equal(closedFrame.type, 'session.closed', '失败打开后该 id 的最后一帧必须是 E7');
    assert.deepEqual(
      closedFrame.data,
      { id: errorFrame.data.session.id, state: 'closed', closedAt: 1765500000000 },
      'E7 形状与正常关闭一致：{id, state: closed, closedAt}',
    );
    assert.ok(Number.isFinite(closedFrame.data.closedAt), 'closedAt 是合法时间');
    const sessionId = errorFrame.data.session.id;
    const framesForId = withHandler.harness.bus.frames.filter(
      (frame) => frame.data.id === sessionId || frame.data.session?.id === sessionId,
    );
    assert.equal(framesForId.at(-1).type, 'session.closed', '该 id 在事件面的最后一帧是 E7');

    const noHandler = await run(async ({ call }) => call('serial.open', { path: 'COM9', projectKey: 'test-project' }), {
      openError: Object.assign(new Error('no such port'), { code: 'port/not-found' }),
      withHandlerEvents: false,
    });
    assert.deepEqual(noHandler.types, withHandler.types, 'T1/T3/E7 都来自服务：摘掉 handler 通道后逐条相同');
  }

  // ── ③ T4：打开期间被 close（opening → closing）──
  {
    let releaseOpen;
    const openGate = new Promise((resolve) => { releaseOpen = resolve; });
    const harness = wiringHarness({ openGate });
    const opening = harness.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
    await Promise.resolve();
    const sessionId = harness.registry.entries({ scope: { level: 'global' } })[0].id;
    assert.equal(harness.service.listSessions({ scope: { level: 'global' } })[0].state, 'opening');

    const closing = harness.call('sessions.close', { devSessionId: sessionId });
    await Promise.resolve();
    assert.equal(
      harness.service.listSessions({ scope: { level: 'global' } })[0].state,
      'closing',
      'T4/T8 受理后读口必须是 closing（closingFor 落地）',
    );
    releaseOpen();
    await Promise.allSettled([opening, closing]);
    assert.ok(harness.frames().includes('session.closing'), 'T4 发 session.closing');
    assert.ok(harness.frames().includes('session.closed'), 'T4 之后走 T10');

    // 对拍：摘掉 handler 通道，事件流相同。
    let release4;
    const gate4 = new Promise((resolve) => { release4 = resolve; });
    const noHandler = wiringHarness({ openGate: gate4, withHandlerEvents: false });
    const opening4 = noHandler.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
    await Promise.resolve();
    const id4 = noHandler.registry.entries({ scope: { level: 'global' } })[0].id;
    const closing4 = noHandler.call('sessions.close', { devSessionId: id4 });
    await Promise.resolve();
    release4();
    await Promise.allSettled([opening4, closing4]);
    assert.deepEqual(noHandler.frames(), harness.frames(), 'T4 事件流与 handler 通道无关');
  }

  // ── ④ T8 → T10：open 态关闭成功 ──
  {
    const runClosing = async (withHandlerEvents) => {
      const harness = wiringHarness({ withHandlerEvents });
      const opened = await harness.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
      const sessionId = opened.value.session.id;
      const before = harness.bus.head;
      const closed = await harness.call('sessions.close', { devSessionId: sessionId });
      assert.equal(closed.ok, true, JSON.stringify(closed.error));
      return { types: harness.since(before).map((frame) => frame.type), harness, sessionId };
    };
    const withHandler = await runClosing(true);
    assert.deepEqual(withHandler.types, ['session.closing', 'session.closed'], 'T8 → T10');
    // 一条迁移只许一条事件：handler 若也发一遍，这里就是 4 条（上一轮"两处都发"的形态）。
    assert.equal(withHandler.types.filter((type) => type === 'session.closing').length, 1, 'T8 只许发一条');
    assert.equal(withHandler.types.filter((type) => type === 'session.closed').length, 1, 'T10 只许发一条');
    const closingFrame = withHandler.harness.since(0).filter((f) => f.type === 'session.closing').at(-1);
    assert.equal(closingFrame.data.session.id, withHandler.sessionId);
    assert.equal(closingFrame.data.session.state, 'closing', 'T8 的投影状态必须是 closing');
    const closedFrame = withHandler.harness.since(0).filter((f) => f.type === 'session.closed').at(-1);
    assert.equal(closedFrame.data.state, 'closed');
    assert.equal(closedFrame.data.id, withHandler.sessionId);

    const noHandler = await runClosing(false);
    assert.deepEqual(noHandler.types, withHandler.types, 'T8/T10 都来自服务：摘掉 handler 通道后逐条相同');
  }

  // ── ⑤ T8b：error 态 close（`error → closing`）──
  {
    const runT8b = async (withHandlerEvents) => {
      const harness = wiringHarness({ withHandlerEvents });
      seedErrorSession(harness.service, harness.registry);
      const before = harness.bus.head;
      const closed = await harness.call('sessions.close', { devSessionId: 'serial-err' });
      assert.equal(closed.ok, true, `T8b：error 态必须能关，实际 ${JSON.stringify(closed.error)}`);
      return { types: harness.since(before).map((f) => f.type), before, harness };
    };
    const withHandler = await runT8b(true);
    assert.deepEqual(withHandler.types, ['session.closing', 'session.closed'], 'T8b → T10 是真实迁移');
    const closingFrame = withHandler.harness.since(withHandler.before)[0];
    assert.equal(closingFrame.data.session.state, 'closing', 'T8b 的 closing 事件同样带 closing');
    const noHandler = await runT8b(false);
    assert.deepEqual(noHandler.types, withHandler.types, 'T8b 来自服务：摘掉 handler 通道后逐条相同');
  }

  // ── ⑥ T9：error 态 retry，就地重开（同一 id、同一名字、不关旧会话）──
  {
    const runT9 = async (withHandlerEvents) => {
      const harness = wiringHarness({ withHandlerEvents });
      const session = seedErrorSession(harness.service, harness.registry);
      const before = harness.bus.head;
      const retried = await harness.call('sessions.retry', { devSessionId: 'serial-err' });
      assert.equal(retried.ok, true, JSON.stringify(retried.error));
      return { types: harness.since(before).map((f) => f.type), retried, session, harness };
    };
    const withHandler = await runT9(true);
    // T9 是正确的"就地重开"：事件流只有 opening → opened，**没有 closed**（那会是非法边 I1）。
    assert.deepEqual(withHandler.types, ['session.opening', 'session.opened'], 'T9：就地重开，不出现 closed');
    assert.equal(withHandler.retried.value.session.id, 'serial-err', 'T9：同一 id');
    assert.equal(withHandler.retried.value.session.name, 'COM3 #1', 'T9：同一名字（兜底序号不前进）');
    assert.equal(withHandler.session.state.opens, 1, 'T9 就地 session.open() 一次');
    assert.equal(withHandler.session.state.closes, 0, 'T9 不关旧会话');
    const openingFrame = withHandler.harness.since(0).filter((f) => f.type === 'session.opening').at(-1);
    assert.equal(openingFrame.data.session.id, 'serial-err', 'T9 的 opening 带同一 id');

    const noHandler = await runT9(false);
    assert.deepEqual(noHandler.types, withHandler.types, 'T9 来自服务：摘掉 handler 通道后逐条相同');
  }

  // ── ⑦ T11：open 态关闭失败 → 回到 open，发 session.state ──
  {
    const failure = Object.assign(new Error('close timed out'), { code: 'session/close-timeout' });
    const runT11 = async (withHandlerEvents) => {
      const harness = wiringHarness({ closeError: failure, withHandlerEvents });
      const opened = await harness.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
      const sessionId = opened.value.session.id;
      const before = harness.bus.head;
      const closed = await harness.call('sessions.close', { devSessionId: sessionId });
      assert.equal(closed.ok, false);
      assert.equal(closed.error.code, 'session/close-timeout', 'T11：关闭失败的原因原样返回');
      return { types: harness.since(before).map((f) => f.type), harness, before, sessionId };
    };
    const withHandler = await runT11(true);
    assert.deepEqual(withHandler.types, ['session.closing', 'session.state'], 'T11：closing → 回滚（session.state）');
    const rollback = withHandler.harness.since(withHandler.before)[1];
    assert.equal(rollback.data.session.state, 'open', 'T11 回到关闭前的 open');
    assert.equal(rollback.data.cause, 'session/close-timeout');
    // 回滚后 `closingFor` 必须清掉：读口回到 open，否则会话会永远卡在 closing。
    assert.equal(
      withHandler.harness.service.listSessions({ scope: { level: 'global' } })[0].state,
      'open',
      'T11 之后 closingFor 清掉，读口回到 open',
    );
    const noHandler = await runT11(false);
    assert.deepEqual(noHandler.types, withHandler.types, 'T11 来自服务：摘掉 handler 通道后逐条相同');
  }

  // ── ⑧ T11b：opening 态关闭失败 → 固定 error + `session/close-failed`，发 session.error ──
  {
    const closeFailure = Object.assign(new Error('cancel failed'), { code: 'session/close-failed' });
    let releaseOpen;
    const openGate = new Promise((resolve) => { releaseOpen = resolve; });
    const harness = wiringHarness({ openGate, closeError: closeFailure });
    const opening = harness.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
    await Promise.resolve();
    const sessionId = harness.registry.entries({ scope: { level: 'global' } })[0].id;
    const before = harness.bus.head;
    const closing = harness.call('sessions.close', { devSessionId: sessionId });
    await Promise.resolve();
    const closed = await closing;
    releaseOpen();
    await Promise.allSettled([opening]);
    assert.equal(closed.ok, false, 'T11b：打开被取消且关闭失败');
    assert.equal(closed.error.code, 'session/close-failed', 'T11b 的码固定是 session/close-failed');
    const after = harness.since(before).map((f) => f.type);
    assert.ok(after.includes('session.error'), `T11b 发 session.error，实际 ${JSON.stringify(after)}`);
    const errorFrame = harness.since(before).filter((f) => f.type === 'session.error').at(-1);
    assert.equal(errorFrame.data.error.code, 'session/close-failed');
    assert.match(errorFrame.data.error.message, /打开被取消/);
  }

  // ── ⑨ 静态证据：动作面**一条迁移事件都不发** ──
  {
    const source = readFileSync(path.join(ROOT, 'host/actions.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    // 静态断言不可跳过：不允许用环境变量绕过。
    for (const owned of [
      'session.opening', 'session.opened', 'session.closing', 'session.closed',
      'session.error', 'session.state', 'session.renamed',
    ]) {
      assert.equal(source.includes(`'${owned}'`), false, `${owned} 只能由服务发出，动作面不许出现它`);
    }
    // 反向也要有：服务里确实有这些发出点（否则上面可能是"两边都没有"的假绿）。
    const serviceSource = readFileSync(path.join(ROOT, 'host/serial-service.js'), 'utf8');
    for (const owned of [
      'session.opening', 'session.opened', 'session.error', 'session.closing',
      'session.closed', 'session.state', 'session.renamed',
    ]) {
      assert.equal(serviceSource.includes(`'${owned}'`), true, `${owned} 必须由服务发出`);
    }
  }
});

test('wiring: E12 session.active comes from the handler, and only when the target changes', async () => {
  const byProject = new Map();
  const activeSessions = {
    current: (scope) => byProject.get(scope.projectKey ?? 'uncategorized') ?? null,
    select: (scope, id) => {
      if (id === null || id === undefined) byProject.delete(scope.projectKey ?? 'uncategorized');
      else byProject.set(scope.projectKey ?? 'uncategorized', id);
      return id ?? null;
    },
  };
  const now = () => 1765500000000;
  const bus = new HostEvents({ now });
  const clients = new ClientRegistry({ rootToken: WIRING_ROOT_TOKEN, now });
  const registry = new SessionRegistry();
  const service = new SerialLogService({
    createSession: (options) => wiringSession({
      id: options.id, path: options.path, baudRate: options.baudRate,
    }),
    registry,
    now,
  });
  service.activeSessions = activeSessions;
  service.setEvents(bus);
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { sessions: service },
    bindings: { events: bus },
    now,
  });
  const call = (action, params = {}) => dispatcher.dispatch(
    { action, params, client: { kind: 'shell', pid: 1 } },
    { token: WIRING_ROOT_TOKEN },
  );

  const opened = await call('serial.open', { path: 'COM3', projectKey: 'test-project' });
  const sessionId = opened.value.session.id;

  // 首次激活：发 E12。
  const before = bus.head;
  const activated = await call('sessions.activate', { devSessionId: sessionId });
  assert.equal(activated.ok, true, JSON.stringify(activated.error));
  const frames = bus.frames.filter((frame) => frame.seq > before && frame.type === 'session.active');
  assert.equal(frames.length, 1, `换目标必须发一条 session.active，实际 ${frames.length}`);
  assert.deepEqual(frames[0].data, { activeSessionId: sessionId, unreadCleared: [] }, 'E12 与动作返回同名同义');

  // 同值重复：幂等，不发。
  const beforeRepeat = bus.head;
  const repeated = await call('sessions.activate', { devSessionId: sessionId });
  assert.equal(repeated.ok, true);
  assert.equal(
    bus.frames.filter((frame) => frame.seq > beforeRepeat && frame.type === 'session.active').length,
    0,
    '同值重复不许发 E12',
  );
});
test('rename during closing is rejected with session/validation-failed', async () => {
  // S9（§4.4 B M3）：`closing` 中禁止改名。判据在服务（`#closingFor`），不是动作层猜投影。
  let releaseClose;
  const closeGate = new Promise((resolve) => { releaseClose = resolve; });
  const harness = wiringHarness({ closeGate });
  const opened = await harness.call('serial.open', { path: 'COM3', projectKey: 'test-project' });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const sessionId = opened.value.session.id;
  const closing = harness.call('sessions.close', { devSessionId: sessionId });
  await Promise.resolve();
  // 读口与服务同一份事实：真的在 closing（closingFor 已置位）。
  assert.equal(harness.service.listSessions({ scope: { level: 'global' } })[0].state, 'closing');
  const renamed = await harness.call('sessions.rename', { devSessionId: sessionId, name: 'renamed while closing' });
  assert.equal(renamed.ok, false, '关闭中改名必须失败');
  assert.equal(renamed.error.code, 'session/validation-failed');
  assert.equal(harness.service.listSessions({ scope: { level: 'global' } })[0].name, 'COM3 #1', '名字没有被改掉');
  releaseClose();
  const closed = await closing;
  assert.equal(closed.ok, true, JSON.stringify(closed.error));
});

test('unknown public state throws in transition checks', () => {
  assert.throws(() => checkTransition('open', 'opened'));
  assert.throws(() => checkTransition('Opened', 'open'));
  assert.throws(() => transition('open', 'opened'), /unknown target state opened/);
});
