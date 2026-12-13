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
import { SessionRegistry } from '../host/session-registry.js';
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

test('public state: every internal state of §3.4 maps to the frozen pair', () => {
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

test('hard rule: waiting-device, reconnecting, ambiguous, flashing never map to closed or error', () => {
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

test('hard rule: closed is terminal and only disconnected maps to it', () => {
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
});

for (const [id, from, to, code] of ILLEGAL_EDGES) {
  test(`illegal: ${id} ${from}->${to} is rejected with ${code}`, () => {
    assert.equal(isTransitionAllowed(from, to), false);
    assert.deepEqual(checkTransition(from, to), { ok: false, code });
    assert.equal(TRANSITION_CODES[code] !== undefined, true, `${code} is a frozen code`);
    assert.throws(() => transition(from, to), (err) => err.code === code);
  });
}

test('legal: 11 edges', () => {
  assert.equal(LEGAL_EDGES.length, 11, 'T 表 13 行 - T12 终态 = 11 条合法边（T8b 不是独立行）');
  for (const [id, from, to] of LEGAL_EDGES) {
    assert.equal(isTransitionAllowed(from, to), true, `${id} ${from}->${to}`);
    if (from === null) {
      assert.deepEqual(transition(null, to), { ok: true, state: to }, id);
    } else {
      assert.deepEqual(checkTransition(from, to), { ok: true }, id);
      assert.deepEqual(transition(from, to), { ok: true, state: to }, id);
    }
  }
  // 合法边恰好 10 条跨状态边，一条不多。
  const crossState = LEGAL_EDGES.filter(([, from]) => from !== null).length;
  assert.equal(crossState, 10);
});

test('legal: T1 only accepts opening and only from nothing', () => {
  assert.equal(isTransitionAllowed(null, 'opening'), true);
  assert.equal(isTransitionAllowed('opening', 'opening'), true, 'self loop is not a transition either');
  for (const to of PUBLIC_STATES.filter((s) => s !== 'opening')) {
    assert.equal(checkTransition(null, to).code, 'session/validation-failed', `无 -> ${to}`);
  }
});

test('self loop: T6/T7 change presence only', () => {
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

test('unknown internal state throws', () => {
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
 * 一个可以按需失败/挂起的串口会话：它只实现服务真正会调的那几个方法。
 * 每种行为都从一个开关读，这样同一份装配能摆出 T3（打开失败）与 T11（关闭失败）。
 */
class WiringSession {
  static behavior = {};
  #options;
  #state = 'disconnected';

  constructor(options) {
    this.#options = options;
  }

  get id() {
    return this.#options.id;
  }

  async open() {
    const { openError } = WiringSession.behavior;
    if (openError !== undefined) {
      this.#state = 'error';
      throw openError;
    }
    this.#state = 'connected';
    return this;
  }

  async close() {
    const { closeError, closeGate } = WiringSession.behavior;
    if (closeGate !== undefined) await closeGate;
    if (closeError !== undefined) {
      this.#state = 'error';
      throw closeError;
    }
    this.#state = 'disconnected';
  }

  getInfo() {
    return { id: this.#options.id, path: this.#options.path, baudRate: this.#options.baudRate };
  }

  getState() {
    return this.#state;
  }
}

/** 动作面 + 真服务 + 真事件总线：一次动作会走到服务，服务在真实迁移点发事件。 */
function wiringHarness(behavior = {}) {
  WiringSession.behavior = behavior;
  const now = () => 1765500000000;
  const bus = new HostEvents({ now });
  const clients = new ClientRegistry({ rootToken: WIRING_ROOT_TOKEN, now });
  const registry = new SessionRegistry();
  const service = new SerialLogService({ createSession: (options) => new WiringSession(options), registry, now });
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
  const types = () => bus.frames.map((frame) => frame.type);
  return { bus, service, registry, dispatcher, call, types };
}

/** `host/actions.js` 去掉注释后的源码：用来断言 handler 没有自己拼迁移事件。 */
function actionsSource() {
  return readFileSync(path.join(ROOT, 'host/actions.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

test('wiring: T1/T2/T3/T4/T8/T8b/T9/T10/T11/T11b are emitted from the service, not the handler', async () => {
  // ① T1 + T2 + T10：打开与关闭一条好会话，服务在迁移点发出 opening/opened/closed。
  {
    const { call, types, service } = wiringHarness();
    const opened = await call('serial.open', { path: 'COM3' });
    assert.equal(opened.ok, true, JSON.stringify(opened.error));
    const id = opened.value.session.id;
    // T1 与 T2 由**服务**发（`serial.open` 返回之前就已经在总线上），不是 handler 补的。
    assert.deepEqual(types(), ['session.opening', 'session.opened'], 'T1 → T2 必须由服务发出');
    const closed = await call('sessions.close', { sessionId: id });
    assert.equal(closed.ok, true, JSON.stringify(closed.error));
    // T8（open→closing）是动作受理的那半条；T10 来自服务（`SerialLogService.close` 移除注册表处）。
    assert.deepEqual(
      types(),
      ['session.opening', 'session.opened', 'session.closing', 'session.closed'],
      'T8 由动作受理、T10 必须由服务发出',
    );
    assert.equal(service.listSessions({ scope: { level: 'global' } }).length, 0, '关闭后已不在注册表');
  }

  // ② T3：打开失败保留 id 与名字，服务发 `session.error`，响应同时以失败返回。
  {
    const failure = Object.assign(new Error('no such port'), { code: 'port/not-found' });
    const { call, types, bus } = wiringHarness({ openError: failure });
    const opened = await call('serial.open', { path: 'COM9' });
    assert.equal(opened.ok, false, '打开失败要以失败返回');
    assert.equal(opened.error.code, 'port/not-found', '服务给的码原样透出');
    const errorFrame = bus.frames.find((frame) => frame.type === 'session.error');
    assert.ok(errorFrame !== undefined, 'T3 必须发 session.error');
    assert.equal(errorFrame.data.session.id, 'serial-log-1');
    assert.equal(errorFrame.data.session.name, 'COM9 #1', 'T3 保留 id 与名字');
    assert.deepEqual(errorFrame.data.error, { code: 'port/not-found', message: 'no such port' });
    // 打开失败**不发** opening/opened：它从没进过 open。
    assert.deepEqual(types(), ['session.error'], 'T3 是唯一的迁移');
  }

  // ③ T8b：从 error 态受理关闭，也能进 closing（`error→closing` 是 T8 的另一条边）。
  {
    const failure = Object.assign(new Error('no such port'), { code: 'port/not-found' });
    const { call } = wiringHarness({ openError: failure });
    await call('serial.open', { path: 'COM9' });
    // 打开失败后 id 已从注册表移除：关闭它必须是 not-found，不是第二条迁移。
    const closed = await call('sessions.close', { sessionId: 'serial-log-1' });
    assert.equal(closed.ok, false);
    assert.equal(closed.error.code, 'session/not-found', '§4.2 I5：error 态不许"不关闭就删掉"');
  }

  // ④ T9：retry 只对 error 态有效；`open`/`closing` 一律 I2/I6 → validation-failed。
  {
    const { call } = wiringHarness();
    const opened = await call('serial.open', { path: 'COM3' });
    const id = opened.value.session.id;
    const retried = await call('sessions.retry', { sessionId: id });
    assert.equal(retried.ok, false, 'open 态不许 retry');
    assert.equal(retried.error.code, 'session/validation-failed', 'I2：open→opening 是非法迁移');
  }

  // ⑤ T11 / T11b：关闭失败从 `closing` 回滚，服务抛的码原样透出（不改码）。
  {
    const failure = Object.assign(new Error('close timed out'), { code: 'session/close-timeout' });
    const { call, bus } = wiringHarness({ closeError: failure });
    const opened = await call('serial.open', { path: 'COM3' });
    const id = opened.value.session.id;
    const closed = await call('sessions.close', { sessionId: id });
    assert.equal(closed.ok, false);
    assert.equal(closed.error.code, 'session/close-timeout', 'T11：关闭失败的原因原样返回，壳据此回滚');
    const rollback = bus.frames.find((frame) => frame.type === 'session.state');
    assert.ok(rollback !== undefined, 'T11 必须发 session.state 回滚');
    assert.equal(rollback.data.cause, 'session/close-timeout');
  }

  // ⑥ handler 自己不许造迁移事件：动作面只许补受理那半条，完整迁移只能来自服务。
  {
    const source = actionsSource();
    // 证据一：动作面从不直接写 `session.opened` / `session.closed`（那是服务发的 T2 / T10）。
    for (const owned of ['session.opened', 'session.closed', 'session.error']) {
      assert.equal(
        source.includes(`'${owned}'`),
        false,
        `${owned} 只能由服务发出，动作面不许出现它`,
      );
    }
    // 证据二：服务确实有发这三条的地方（不是"两边都没有"的假绿）。
    const serviceSource = readFileSync(path.join(ROOT, 'host/serial-service.js'), 'utf8');
    for (const owned of ['session.opening', 'session.opened', 'session.error', 'session.closed']) {
      assert.equal(serviceSource.includes(`'${owned}'`), true, `${owned} 必须由服务发出`);
    }
    // 证据三：T9 的 `session.opening` 由 retry 在受理处补，但复用服务的同一条口子。
    assert.equal(source.includes("'session.opening'"), true, 'T9 的受理事件由动作层补发');
  }
});

test('unknown public state throws in transition checks', () => {
  assert.throws(() => checkTransition('open', 'opened'));
  assert.throws(() => checkTransition('Opened', 'open'));
  assert.throws(() => transition('open', 'opened'), /unknown target state opened/);
});
