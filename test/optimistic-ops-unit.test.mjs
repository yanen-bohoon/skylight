import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_NAMES } from '../host/protocol.js';
import {
  OPTIMISTIC_OP, OPTIMISTIC_PROJECT_KEY, OPTIMISTIC_SIGNAL, OPTIMISTIC_TIMEOUT, OPTIMISTIC_TIMEOUTS_MS, OptimisticOps,
} from '../client-src/model/optimistic-ops.js';

/** 动作名只从冻结族表里取（G4：名字只住在 `host/protocol.js`）。按后缀挑，不按下标。 */
function actionOf(family, suffix) {
  const name = (ACTION_NAMES[family] ?? []).find(entry => entry.endsWith(suffix));
  assert.ok(name, `${family} 族里应当有 ${suffix}`);
  return name;
}

const CLOSE_ACTION = actionOf('SESSIONS', '.close');
const RETRY_ACTION = actionOf('SESSIONS', '.retry');
const RENAME_ACTION = actionOf('SESSIONS', '.rename');
const SERIAL_OPEN = actionOf('SERIAL', '.open');
const SSH_OPEN = actionOf('SSH', '.open');
const SHUTDOWN_ACTION = actionOf('HOST', '.shutdown');
const PRUNE_ACTION = actionOf('LOGS', '.prune');

/**
 * 注入的假时钟与假计时器：超时是这一层唯一的时间来源，推进 `advance()` 就走到点，
 * 绝不 sleep 真实时间（卡面「超时用注入时钟推进，不真实等待」）。
 */
function fakeTimers() {
  let now = 1000;
  let seq = 0;
  const handles = new Map();
  return {
    now: () => now,
    timers: {
      set(callback, ms) {
        seq += 1;
        handles.set(seq, { callback, at: now + ms });
        return seq;
      },
      clear(handle) {
        handles.delete(handle);
      },
    },
    /** 把时钟推到 `now + ms`，按到点顺序触发这期间所有计时器。 */
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...handles.entries()]
          .filter(([, handle]) => handle.at <= target)
          .sort((left, right) => left[1].at - right[1].at || left[0] - right[0]);
        if (due.length === 0) break;
        const [id, handle] = due[0];
        handles.delete(id);
        now = handle.at;
        handle.callback();
      }
      now = target;
    },
    armed: () => handles.size,
  };
}

function engine(bootId = 'B') {
  const clock = fakeTimers();
  const ops = new OptimisticOps({ now: clock.now, timers: clock.timers, bootId });
  const signals = [];
  ops.watch(signal => signals.push(signal));
  return { ops, clock, signals };
}

/** 事件帧只有 `{type, data}`（§4.5 信封）。 */
function frame(type, data = {}) {
  return { v: 1, seq: 1, at: 0, type, data };
}

function session(id, state = 'opening') {
  return { id, state };
}

function ok(value) {
  return { ok: true, value };
}

test('pending: one pending write per session id, duplicates ignored', () => {
  const { ops, clock } = engine();

  const first = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 's1' });
  assert.equal(first.ok, true, '第一下就落地');
  assert.equal(ops.size, 1);
  assert.equal(clock.armed(), 1, '只开一个计时器');

  // 重复点击：拿回在飞那一个，不叠加、不多开计时器、不换 opId。
  const second = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 's1' });
  const third = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 's1' });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'busy');
  assert.equal(second.op.opId, first.op.opId, '重复点击回到同一个 opId');
  assert.equal(third.op.opId, first.op.opId);
  assert.equal(ops.size, 1, '没有叠加第二条 pending');
  assert.equal(clock.armed(), 1, '没有多开计时器');

  // 单飞按槽：关闭在飞时改名仍然可以发（§4.4 B：两者各自单飞），但同一会话的第二次关闭不行。
  const rename = ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION, sessionId: 's1' });
  assert.equal(rename.ok, true, '改名与关闭是两个槽');
  const renameAgain = ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION, sessionId: 's1' });
  assert.equal(renameAgain.reason, 'busy', '同一槽的第二条改名被挡');
  assert.equal(ops.size, 2);

  // 另一个会话不受影响。
  const other = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 's2' });
  assert.equal(other.ok, true, '单飞的单位是会话，不是引擎');

  // 新建会话没有 sessionId，按端点归槽：同一个口连点两下只算一次。
  const openA = ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, params: { path: 'COM3' }, fields: { slotKey: 'COM3' } });
  const openB = ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, params: { path: 'COM3' }, fields: { slotKey: 'COM3' } });
  assert.equal(openA.ok, true);
  assert.equal(openB.reason, 'busy');
  assert.equal(openB.op.opId, openA.op.opId);
  const openC = ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, params: { path: 'COM4' }, fields: { slotKey: 'COM4' } });
  assert.equal(openC.ok, true, '另一个端点可以是另一次新建');

  // 关主机是整机一条。
  const shutdown = ops.begin(OPTIMISTIC_OP.SHUTDOWN, { action: SHUTDOWN_ACTION });
  const shutdownAgain = ops.begin(OPTIMISTIC_OP.SHUTDOWN, { action: SHUTDOWN_ACTION });
  assert.equal(shutdown.ok, true);
  assert.equal(shutdownAgain.reason, 'busy');
  assert.equal(shutdownAgain.op.opId, shutdown.op.opId);
});

test('pending: ack and event both clear pending, later one is an idempotent overwrite', () => {
  const { ops, clock } = engine();

  // (1) 回执先到：清 pending；同一条事件随后到达只是幂等覆盖，不清第二次、不重复回调。
  const pending = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 's1' });
  assert.equal(clock.armed(), 1);
  const settled = ops.settle(pending.op.opId, ok({ sessionId: 's1', closed: true }));
  assert.equal(settled.ok, true);
  assert.equal(ops.size, 0, '回执先到就清了');
  assert.equal(clock.armed(), 0, '计时器一起撤掉，不会再冒一个 30s 的「关闭未确认」');
  const late = ops.observe(frame('session.closed', { id: 's1', state: 'closed', closedAt: 5 }));
  assert.deepEqual(late.cleared, [], '后到的事件不清第二次');
  const evenLater = ops.observe(frame('session.closed', { id: 's1', state: 'closed', closedAt: 5 }));
  assert.deepEqual(evenLater.cleared, [], '同一条事件重放多少次都只在第一次清');
  assert.equal(ops.has(pending.op.opId), false);

  // (2) 事件先到：清 pending；回执随后到达也只做幂等覆盖（`unknown-op`，不抛、不改状态）。
  const pending2 = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 's2' });
  const early = ops.observe(frame('session.closed', { id: 's2', state: 'closed', closedAt: 6 }));
  assert.deepEqual(early.cleared.map(op => op.opId), [pending2.op.opId], '事件先到就清了');
  assert.equal(ops.size, 0);
  const lateAck = ops.settle(pending2.op.opId, ok({ sessionId: 's2', closed: true }));
  assert.equal(lateAck.reason, 'unknown-op', '后到的回执是幂等覆盖');
  assert.equal(lateAck.error, null, '不是失败，不重复回调');

  // (3) 打开中的会话：`session.opened` 与回执同理（E5 是"唯一事实"）。
  const opening = ops.begin(OPTIMISTIC_OP.OPEN, { action: SSH_OPEN, params: { host: 'dev1' }, fields: { slotKey: 'dev1' } });
  const claimed = ops.observe(frame('session.opening', { session: session('s3', 'opening') }));
  assert.deepEqual(claimed.cleared.map(op => op.opId), [opening.op.opId], '新建行被 session.opening 认领');
  const opened = ops.begin(OPTIMISTIC_OP.OPEN, { action: SSH_OPEN, sessionId: 's4', fields: { slotKey: 's4' } });
  const openedFrame = ops.observe(frame('session.opened', { session: session('s4', 'open') }));
  assert.deepEqual(openedFrame.cleared.map(op => op.opId), [opened.op.opId]);
  assert.equal(ops.size, 0);

  // (4) 回执失败也要清（否则行永远冻在 40% 灰里），并把原因交给调用方去画 toast。
  const failing = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 's5' });
  const failed = ops.settle(failing.op.opId, { ok: false, error: { code: 'session/close-timeout', message: 'x' } });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'ack');
  assert.equal(failed.error.code, 'session/close-timeout');
  assert.equal(ops.size, 0, '失败回执同样清 pending');

  // (5) 别人的事件不清自己的 pending（id 必须对得上）。
  const mine = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 's6' });
  const foreign = ops.observe(frame('session.closed', { id: 's7', state: 'closed' }));
  assert.deepEqual(foreign.cleared, []);
  assert.equal(ops.has(mine.op.opId), true);

  // (6) 改名走 E11 `session.renamed`：事件先到，回执后到也只是覆盖。
  const armedBefore = clock.armed();
  const renaming = ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION, sessionId: 's8', fields: { name: '新名字' } });
  assert.equal(clock.armed(), armedBefore + 1, '改名 3s 计时器已上');
  const renamed = ops.observe(frame('session.renamed', { id: 's8', name: '新名字', session: session('s8', 'open') }));
  assert.deepEqual(renamed.cleared.map(op => op.opId), [renaming.op.opId]);
  assert.equal(clock.armed(), armedBefore, '事件先到就撤掉 3s 计时器，不会再回滚一次');
  clock.advance(OPTIMISTIC_TIMEOUTS_MS.rename);
  assert.deepEqual(ops.observe(frame('session.renamed', { id: 's8', name: '新名字' })).cleared, []);
  // `session.renamed` 只带 id 也认。
  ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION, sessionId: 's8' });
  assert.equal(ops.observe(frame('session.renamed', { id: 's8', name: '再改' })).cleared.length, 1);
});

test('pending: concurrent pendings on different targets settle independently', () => {
  const { ops, clock } = engine();
  const close = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'a' });
  const rename = ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION, sessionId: 'b', fields: { name: 'B' } });
  const retry = ops.begin(OPTIMISTIC_OP.RETRY, { action: RETRY_ACTION, sessionId: 'c' });
  const shutdown = ops.begin(OPTIMISTIC_OP.SHUTDOWN, { action: SHUTDOWN_ACTION });
  assert.equal(ops.size, 4);
  assert.equal(clock.armed(), 4);

  // 一个目标的事件只清它自己。
  assert.deepEqual(ops.observe(frame('session.closed', { id: 'a', state: 'closed' })).cleared.map(op => op.opId), [close.op.opId]);
  assert.equal(ops.size, 3);

  // 关主机落 P0：`host.stopped` 只清关主机（会话的 pending 由各自的 closed 收尾；断线时
  // 调用方会 `reset()` 一次全部清掉）。
  assert.deepEqual(ops.observe(frame('host.stopped', { reason: 'shutdown' })).cleared.map(op => op.opId), [shutdown.op.opId]);
  assert.equal(ops.size, 2, '改名与重试仍在飞');

  // 回执只结算它自己那一个。
  assert.equal(ops.settle(rename.op.opId, ok({ session: session('b', 'open') })).ok, true);
  assert.equal(ops.size, 1);
  assert.equal(ops.has(retry.op.opId), true);
  assert.equal(ops.pendingOf('c').opId, retry.op.opId);
  assert.equal(ops.pendingOf('b'), null);

  // 断线：`reset()` 一次清空，计时器一起撤（不留一个 15s 后冒出来的提示）。
  ops.reset();
  assert.equal(ops.size, 0);
  assert.equal(clock.armed(), 0);
});

test('pending: a timeout and a late event do not double-notify', () => {
  const { ops, clock, signals } = engine();
  const opening = ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, params: { path: 'COM3' }, fields: { slotKey: 'COM3' } });
  clock.advance(OPTIMISTIC_TIMEOUTS_MS.open);
  assert.equal(signals.length, 1, '15s 提示一次');
  // 迟到的重放事件（对不上任何一个 pending 的那一条）不能把同一条提示再闪一次。
  ops.observe(frame('session.presence', { id: 'someone-else', presence: 'offline' }));
  ops.observe(frame('session.unread', { id: 'someone-else', unread: true }));
  clock.advance(120_000);
  assert.equal(signals.length, 1, '同一轮只提示一次');
  assert.equal(ops.pendingOf('COM3'), null, '新建行还没有会话 id');
  assert.equal(ops.pending().some(op => op.opId === opening.op.opId), true, '提示之后仍在等主机');
  // 提示之后的任何无关事件都不能替用户"结案"：认领只发生在 T1（`session.opening`），
  // `session.opened` 不带打开参数，两个端点同时慢开时它分不清是谁的。
  assert.deepEqual(
    ops.observe(frame('session.opened', { session: session('s-other', 'open') })).cleared,
    [],
    '没有会话 id 的新建 pending 不被别人的 opened 认领',
  );

  // resolve 那一档：超时先到、事件后到——先发信号，后到的事件只做覆盖，不重复回调。
  const closing = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'c9' });
  clock.advance(OPTIMISTIC_TIMEOUTS_MS.close);
  assert.equal(signals.length, 2);
  assert.equal(signals[1].code, 'close-unconfirmed');
  assert.deepEqual(ops.observe(frame('session.closed', { id: 'c9', state: 'closed' })).cleared, []);
  assert.equal(ops.has(closing.op.opId), false, '超时后那一轮已经结束');

  // 退订之后不再收信号。
  const fresh = engine();
  let count = 0;
  const off = fresh.ops.watch(() => { count += 1; });
  off();
  fresh.ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION, sessionId: 'z' });
  fresh.clock.advance(OPTIMISTIC_TIMEOUTS_MS.rename);
  assert.equal(count, 0);
});

test('pending: sessions coming back after a host restart (same ids) never double-settle', () => {
  const { ops, clock } = engine();
  // 主机崩溃重启：`sessions.reset` 先到，旧 id 全没了。
  const before = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'serial-log-1' });
  assert.deepEqual(
    ops.observe(frame('sessions.reset', { sessions: [], projectKey: null, head: 0 })).cleared.map(op => op.opId),
    [before.op.opId],
  );

  // 重启后同一批 id 又出现（seq 从 1 重来）：这是新的运行期，pending 早已清干净，
  // 重放旧事件只做覆盖，不会清第二次、也不会把新的一轮误清。
  ops.observe(frame('sessions.reset', { sessions: [{ id: 'serial-log-1' }], projectKey: null, head: 3 }));
  const next = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'serial-log-1' });
  assert.equal(next.ok, true);
  assert.deepEqual(
    ops.observe(frame('session.opened', { session: session('serial-log-1', 'open') })).cleared,
    [],
    '打开事件不清关闭',
  );
  assert.equal(ops.has(next.op.opId), true);
  clock.advance(OPTIMISTIC_TIMEOUTS_MS.close);
  assert.equal(ops.size, 0);
});

test('pending: 15s open keeps the hint and never marks failure; 30s close marks unconfirmed; 3s rename rolls back; 60s shutdown lands on P12; 10s prune restores', () => {
  const open = engine();
  const opening = open.ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, params: { path: 'COM3' }, fields: { slotKey: 'COM3' } });
  open.clock.advance(OPTIMISTIC_TIMEOUTS_MS.open - 1);
  assert.equal(open.signals.length, 0, '15s 之前什么都不提示');
  assert.equal(open.ops.has(opening.op.opId), true);
  open.clock.advance(1);
  assert.equal(open.signals.length, 1, '15s 到点发一次提示');
  assert.equal(open.signals[0].code, OPTIMISTIC_SIGNAL.OPEN_HINT.code);
  assert.equal(open.signals[0].action, OPTIMISTIC_TIMEOUT.HINT);
  assert.equal(open.signals[0].resolve, false, '只提示，不结束这一轮');
  assert.equal(open.ops.has(opening.op.opId), true, '15s 绝不判失败：pending 还在飞');
  open.clock.advance(60_000);
  assert.equal(open.signals.length, 1, '提示只发一次，不反复骚扰');
  assert.equal(open.ops.size, 1);
  // 慢打开最终成功：仍然是 `session.opened` 来清，计时器不越权。
  assert.deepEqual(open.ops.observe(frame('session.opened', { session: session('s9', 'open') })).cleared, []);
  assert.equal(open.ops.has(opening.op.opId), true, '打开中的行只能由主机的事实收尾');
  const retry = engine();
  const retrying = retry.ops.begin(OPTIMISTIC_OP.RETRY, { action: RETRY_ACTION, sessionId: 'r1' });
  retry.clock.advance(OPTIMISTIC_TIMEOUTS_MS.retry);
  assert.equal(retry.signals[0].action, OPTIMISTIC_TIMEOUT.HINT, '重试打开与新建同一条 15s 规则');
  assert.equal(retry.ops.has(retrying.op.opId), true);

  const close = engine();
  const closing = close.ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'c1' });
  close.clock.advance(OPTIMISTIC_TIMEOUTS_MS.close);
  assert.equal(close.signals.length, 1);
  assert.equal(close.signals[0].code, OPTIMISTIC_SIGNAL.CLOSE_UNCONFIRMED.code);
  assert.equal(close.signals[0].action, OPTIMISTIC_TIMEOUT.UNCONFIRMED, '30s → 恢复可点 +「关闭未确认」');
  assert.equal(close.signals[0].sessionId, 'c1');
  assert.equal(close.ops.has(closing.op.opId), false, '关闭未确认后这一轮结束，用户可以再点');
  assert.equal(close.clock.armed(), 0);

  const rename = engine();
  rename.ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION, sessionId: 'n1', fields: { name: '新名字' } });
  rename.clock.advance(OPTIMISTIC_TIMEOUTS_MS.rename);
  assert.equal(rename.signals.length, 1);
  assert.equal(rename.signals[0].action, OPTIMISTIC_TIMEOUT.ROLLBACK, '3s 没回执 = 回滚原名');
  assert.equal(rename.signals[0].fields.name, '新名字', '回滚要把原名换回来，所以带着这次的新名字');
  assert.equal(rename.ops.size, 0);

  const shutdown = engine();
  shutdown.ops.begin(OPTIMISTIC_OP.SHUTDOWN, { action: SHUTDOWN_ACTION });
  shutdown.clock.advance(OPTIMISTIC_TIMEOUTS_MS.shutdown);
  assert.equal(shutdown.signals.length, 1);
  assert.equal(shutdown.signals[0].action, OPTIMISTIC_TIMEOUT.TIMEOUT, '60s → 壳落 P12');
  assert.equal(shutdown.signals[0].code, OPTIMISTIC_SIGNAL.SHUTDOWN_P12.code);
  assert.equal(shutdown.ops.size, 0);

  const prune = engine();
  const pruning = prune.ops.begin(OPTIMISTIC_OP.PRUNE, { action: PRUNE_ACTION });
  assert.equal(pruning.op.project, OPTIMISTIC_PROJECT_KEY, '缺省只清未分类（§4.4 E）');
  prune.clock.advance(OPTIMISTIC_TIMEOUTS_MS.prune);
  assert.equal(prune.signals.length, 1);
  assert.equal(prune.signals[0].action, OPTIMISTIC_TIMEOUT.RESTORE, '10s → 计数与列表恢复');
  assert.equal(prune.ops.size, 0);

  // 超时表本身就是契约数字：谁的档位被悄悄改了，这一句先红。
  assert.deepEqual(OPTIMISTIC_TIMEOUTS_MS, {
    open: 15_000, retry: 15_000, close: 30_000, rename: 3_000, shutdown: 60_000, prune: 10_000,
  });
  assert.equal(OPTIMISTIC_TIMEOUT.HINT, 'hint');
  assert.equal(OPTIMISTIC_TIMEOUT.UNCONFIRMED, 'unconfirmed');
  assert.equal(OPTIMISTIC_TIMEOUT.ROLLBACK, 'rollback');
  assert.equal(OPTIMISTIC_TIMEOUT.RESTORE, 'restore');
});

test('pending: a session disappearing while pending counts as success', () => {
  const { ops, signals } = engine();

  // 关闭中：主机侧把它关完了。事件是 E7 `session.closed` —— 视为成功，没有任何"失败"提示。
  const closing = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'd1' });
  assert.equal(ops.has(closing.op.opId), true);
  const cleared = ops.observe(frame('session.closed', { id: 'd1', state: 'closed', closedAt: 9 }));
  assert.deepEqual(cleared.cleared.map(op => op.opId), [closing.op.opId], '消失即成功：清 pending');
  assert.equal(ops.size, 0);
  assert.deepEqual(signals, [], '不提示失败');
  assert.equal(ops.pendingOf('d1'), null, '行上不再挂 pill');

  // 打开中：会话在整棵树的基线里没了（E14 `sessions.reset` 里没有它）也算成功。
  const opening = ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, sessionId: 'd2', fields: { slotKey: 'd2' } });
  const reset = ops.observe(frame('sessions.reset', { sessions: [{ id: 'other' }], projectKey: null, head: 7 }));
  assert.deepEqual(reset.cleared.map(op => op.opId), [opening.op.opId]);
  assert.equal(ops.size, 0);

  // 反过来：会话还在基线里，就只是普通基线，不动 pending。
  const stillOpen = ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, sessionId: 'd3', fields: { slotKey: 'd3' } });
  const stillThere = ops.observe(frame('sessions.reset', { sessions: [{ id: 'd3' }, { id: 'other' }], projectKey: null, head: 8 }));
  assert.deepEqual(stillThere.cleared, [], '还在树里的会话不算消失');
  assert.equal(ops.has(stillOpen.op.opId), true);

  // 打开中的会话被主机侧关掉（T4：opening → closing → closed），同样按成功处理。
  const opening2 = ops.begin(OPTIMISTIC_OP.RETRY, { action: RETRY_ACTION, sessionId: 'd4' });
  assert.deepEqual(
    ops.observe(frame('session.closed', { id: 'd4', state: 'closed' })).cleared.map(op => op.opId),
    [opening2.op.opId],
  );

  // 关闭失败回滚（T11 E9 `session.state` 回到 open）也是"这一轮结束"，原因由回执 failure 给；
  // 而仍在 closing 的 state 帧不重复清第二次。
  const closing2 = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'd5' });
  assert.deepEqual(ops.observe(frame('session.state', { session: session('d5', 'closing') })).cleared, []);
  assert.equal(ops.has(closing2.op.opId), true, '仍在关闭中不清');
  assert.deepEqual(
    ops.observe(frame('session.state', { session: session('d5', 'open') })).cleared.map(op => op.opId),
    [closing2.op.opId],
  );
});

test('pending: opId is unique even for the same endpoint in the same millisecond', () => {
  // 同一个时钟刻度（`now` 恒为 7）、同一个端点、连续 begin：U26 评审 L2 撞号的那个场景。
  const seen = new Set();
  for (let round = 0; round < 50; round += 1) {
    const clock = fakeTimers();
    const ops = new OptimisticOps({ now: () => 7, timers: clock.timers, bootId: `boot${round}` });
    const ids = [];
    for (let index = 0; index < 40; index += 1) {
      // slotKey 故意各不相同：每次都是一次真实的新建，每次都必须拿到新的 opId。
      const began = ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, params: { path: 'COM3' }, fields: { slotKey: `k${index}` } });
      assert.equal(began.ok, true);
      ids.push(began.op.opId);
    }
    assert.equal(new Set(ids).size, ids.length, '同一毫秒内的 40 个 opId 互不相同');
    for (const id of ids) {
      assert.equal(seen.has(id), false, `opId 跨实例也不能重号：${id}`);
      seen.add(id);
    }
    // 关掉再开（同一个会话第二下）：也要换一个 opId。
    const first = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'z' });
    ops.settle(first.op.opId, ok({ closed: true }));
    const second = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'z' });
    assert.notEqual(second.op.opId, first.op.opId, '第二轮关闭不能复用上一轮的 opId');
  }
  // 两个引擎实例即使没给 bootId 也不撞号。
  const one = new OptimisticOps();
  const two = new OptimisticOps();
  assert.notEqual(
    one.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'a' }).op.opId,
    two.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'a' }).op.opId,
  );
});

test('pending: operations outside the optimistic table are refused', () => {
  const { ops, clock } = engine();

  // §4.8 表最后两行 + UI §9.1 第 4 条：骨架 + 错误态的操作一律不乐观。
  const refused = [
    ['logs.sessions', () => ops.begin(OPTIMISTIC_OP.PRUNE, { action: actionOf('LOGS', 'sessions') })],
    ['logs.read', () => ops.begin(OPTIMISTIC_OP.PRUNE, { action: actionOf('LOGS', 'read') })],
    ['logs.settings', () => ops.begin(OPTIMISTIC_OP.PRUNE, { action: actionOf('LOGS', 'settings') })],
    ['ssh.archive.get', () => ops.begin(OPTIMISTIC_OP.PRUNE, { action: actionOf('LOGS', 'archive.get') })],
    ['sessions.list', () => ops.begin(OPTIMISTIC_OP.CLOSE, { action: actionOf('SESSIONS', 'list'), sessionId: 's1' })],
    ['sessions.activate', () => ops.begin(OPTIMISTIC_OP.OPEN, { action: actionOf('SESSIONS', '.activate'), sessionId: 's1' })],
    ['ports.list', () => ops.begin(OPTIMISTIC_OP.OPEN, { action: actionOf('RETIRED', 'ports.list') })],
    // 未知 kind：调用方把"归档列表"当成一种 pending 也会被拒。
    ['unknown-kind', () => ops.begin('archive', { action: actionOf('LOGS', 'sessions') })],
    // 关闭/改名没有目标 id：不是"乐观"，是调用方写错了。
    ['close-without-session', () => ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION })],
    ['rename-without-session', () => ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION })],
    // 动作名与 kind 对不上（用关闭的壳套打开的动作）。
    ['kind-action-mismatch', () => ops.begin(OPTIMISTIC_OP.CLOSE, { action: SERIAL_OPEN, sessionId: 's1' })],
    // 新建会话既没有 id 也没有端点：无从认领，就不许开一轮。
    ['open-without-target', () => ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN })],
  ];
  for (const [name, begin] of refused) {
    const result = begin();
    assert.equal(result.ok, false, `${name} 不该进引擎`);
    assert.equal(result.reason, 'unscoped', `${name} 的拒绝原因`);
    assert.equal(result.op, null);
  }
  assert.equal(ops.size, 0, '被拒的操作一条 pending 都不留');
  assert.equal(clock.armed(), 0, '被拒的操作不开计时器');

  // 乐观范围内的那六个仍然放行（表是逐条对 §4.8 的，不是"全都是"）。
  assert.equal(ops.begin(OPTIMISTIC_OP.OPEN, { action: SERIAL_OPEN, fields: { slotKey: 'COM3' } }).ok, true);
  assert.equal(ops.begin(OPTIMISTIC_OP.OPEN, { action: SSH_OPEN, fields: { slotKey: 'dev1' } }).ok, true);
  assert.equal(ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId: 'a' }).ok, true);
  assert.equal(ops.begin(OPTIMISTIC_OP.RETRY, { action: RETRY_ACTION, sessionId: 'b' }).ok, true);
  assert.equal(ops.begin(OPTIMISTIC_OP.RENAME, { action: RENAME_ACTION, sessionId: 'c' }).ok, true);
  assert.equal(ops.begin(OPTIMISTIC_OP.SHUTDOWN, { action: SHUTDOWN_ACTION }).ok, true);
  assert.equal(ops.begin(OPTIMISTIC_OP.PRUNE, { action: PRUNE_ACTION, projectKey: 'p1' }).ok, true);
  assert.equal(ops.size, 7);
});
