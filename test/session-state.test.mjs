import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('unknown public state throws in transition checks', () => {
  assert.throws(() => checkTransition('open', 'opened'));
  assert.throws(() => checkTransition('Opened', 'open'));
  assert.throws(() => transition('open', 'opened'), /unknown target state opened/);
});
