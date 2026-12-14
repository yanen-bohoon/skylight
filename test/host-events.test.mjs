// U8 事件总线验收：契约 §4.5 规则 1–6 + E1–E15 形状 + §9.3「事件与动作同源」。
// 九个用例与功能拆分 U8 的验收逐条对应，测试名一字不差。
//
// 值层断言（评审后补强）：只比对键名集合会放过"键对、值错"的漂移，
// 所以 E1/E5/E2 额外钉死 data 的值来源，E12 钉死 unreadCleared 是数组且不与入参别名。
// 对应实测：E1 多包一层、E2 failed 恒 0、E12 不浅拷贝这三种变异在此文件内都会红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  EVENT_NAMES,
  EVENT_FRAME_VERSION,
  EVENT_FRAME_MAX_BYTES,
  EVENT_REPLAY_RING_SIZE,
  EVENT_REPLAY_WINDOW_MS,
  RESET_EVENT_NAME,
} from '../host/protocol.js';
import { HostEvents } from '../host/host-events.js';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SessionRegistry } from '../host/session-registry.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';

const ROOT = path.resolve(import.meta.dirname, '..');

// 假时钟：重放环的 15 分钟窗口要能在毫秒内走到（真等 15 分钟不可能进单测）。
function fakeClock(start = 1765500000000) {
  let now = start;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
    },
  };
}

// 一份形如 §3.1 冻结投影的会话条目：事件只搬投影，不自己拼字段。
const projectionOf = (id, overrides = {}) => ({
  id,
  sessionType: 'serial',
  kind: 'native',
  name: `${id} #1`,
  project: 'uncategorized',
  agent: '',
  openedBy: 'agent',
  openedAt: 1765500000123,
  state: 'open',
  active: false,
  unread: false,
  presence: 'online',
  path: 'COM3',
  baudRate: 115200,
  dataBits: 8,
  parity: 'none',
  stopBits: 1,
  flow: 'none',
  rts: false,
  dtr: false,
  ...overrides,
});

const sessionsOf = (specs) => specs.map(([id, overrides]) => projectionOf(id, overrides));

// 每个用例都要一条全新的总线：seq/环是主机运行期状态，跨用例共享会串味。
function makeBus({ sessions = [], projectKey = null, clock = fakeClock() } = {}) {
  let rows = [...sessions];
  const bus = new HostEvents({
    now: clock.now,
    snapshot: () => ({ sessions: rows.map((row) => ({ ...row })), projectKey }),
  });
  return {
    bus,
    clock,
    get frames() {
      return [...bus.frames];
    },
    setSessions(next) {
      rows = [...next];
    },
  };
}

const ofType = (frames, type) => frames.filter((frame) => frame.type === type);

// ---------------------------------------------------------------------------
// 验收 1：seq 全局单调、从 1 起、跨类型共用一个计数器
// ---------------------------------------------------------------------------
test('seq: global, monotone, starts at 1 per host run; head is the max', () => {
  const { bus } = makeBus();
  const emitted = [];

  emitted.push(bus.publish('session.opened', { session: projectionOf('serial-log-1') }));
  emitted.push(bus.publish('host.stopping', { done: 1, total: 3, failed: 0 }));
  emitted.push(bus.publish('session.presence', { id: 'serial-log-1', presence: 'offline' }));
  emitted.push(bus.publish('host.state', { host: { state: 'running', pid: 1 } }));

  assert.equal(emitted.length, 4);
  // 从 1 起、每次 +1、跨类型不许各记各的。
  assert.deepEqual(emitted.map((frame) => frame.seq), [1, 2, 3, 4]);
  assert.equal(bus.head, 4);
  // 四个不同的事件类型共用同一个计数器。
  assert.equal(new Set(emitted.map((frame) => frame.type)).size, 4);
  // head 恒为最大 seq；空机是 0。
  assert.equal(makeBus().bus.head, 0);
  // 帧信封逐字照 §4.5：{v, seq, at, type, data}。
  assert.deepEqual(Object.keys(emitted[0]), ['v', 'seq', 'at', 'type', 'data']);
  assert.equal(emitted[0].v, EVENT_FRAME_VERSION);
  assert.equal(emitted[0].v, 1);
});

// ---------------------------------------------------------------------------
// 验收 2：首帧恒为 sessions.reset，data 是 {sessions, projectKey, head}
// ---------------------------------------------------------------------------
test('reset: first frame is sessions.reset with {sessions, projectKey, head}', () => {
  const { bus, clock } = makeBus({ sessions: sessionsOf([['serial-log-1'], ['serial-log-2']]) });
  bus.publish('session.opened', { session: projectionOf('serial-log-1') });
  bus.publish('session.opened', { session: projectionOf('serial-log-2') });
  const head = bus.head;

  // since 落在环内、会回放，首帧也必须是 reset（规则 2/3：先 reset 再补发）。
  const frames = bus.subscribe({ since: 1 });
  assert.equal(frames[0].type, RESET_EVENT_NAME);
  assert.equal(frames[0].type, 'sessions.reset');
  assert.deepEqual(Object.keys(frames[0].data), ['sessions', 'projectKey', 'head']);

  const reset = frames[0];
  assert.equal(reset.data.sessions.length, 2);
  assert.deepEqual(reset.data.sessions.map((row) => row.id), ['serial-log-1', 'serial-log-2']);
  // reset 的 head 就是当前最大 seq，壳下次拿它当 since（N8）。
  assert.equal(reset.data.head, head);
  assert.equal(reset.data.projectKey, null);

  // 项目级订阅：projectKey 由快照给出，不被 since 影响。
  const scoped = makeBus({ sessions: sessionsOf([['serial-log-1']]), projectKey: 'demo' });
  assert.equal(scoped.bus.subscribe({}).at(0).data.projectKey, 'demo');

  // reset 的帧信封与其他事件同一形状。
  assert.deepEqual(Object.keys(reset), ['v', 'seq', 'at', 'type', 'data']);
  assert.equal(typeof reset.seq, 'number');
  assert.equal(typeof reset.at, 'number');
  assert.equal(reset.at, clock.now());
});

// ---------------------------------------------------------------------------
// 验收 3：since 缺失 / 早于环底 / 大于 head → 只发 reset，不回放
// ---------------------------------------------------------------------------
test('reset: since missing or since > head sends only sessions.reset', () => {
  const run = (since) => {
    const { bus } = makeBus({ sessions: sessionsOf([['serial-log-1']]) });
    for (let i = 1; i <= 5; i += 1) bus.publish('host.stopping', { done: i, total: 5, failed: 0 });
    return bus.subscribe(since === undefined ? {} : { since });
  };

  // since 缺失：连 undefined 都只发 reset。
  for (const frames of [run(undefined), run(null), run(0), run(-1)]) {
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, RESET_EVENT_NAME);
  }

  // 大于 head（主机重启后 seq 从 1 重来，旧客户端带旧 since）→ 越头只发 reset。
  const ahead = run(99);
  assert.equal(ahead.length, 1);
  assert.equal(ahead[0].type, RESET_EVENT_NAME);
  assert.equal(ahead[0].data.head, 5);

  // 越头一号（head+1）也必须是 reset only：上位边界是"大于"不是"大于等于"。
  const { bus: edge } = makeBus();
  edge.publish('host.stopping', { done: 1, total: 1, failed: 0 });
  assert.deepEqual(edge.subscribe({ since: edge.head + 1 }).map((frame) => frame.type), [RESET_EVENT_NAME]);
  // 而 since === head 在环内，reset 之后没东西可补——两者都只有一帧，靠 head 字段区分。
  const atHead = edge.subscribe({ since: edge.head });
  assert.equal(atHead.length, 1);
  assert.equal(atHead[0].data.head, edge.head);
});

test('reset: since earlier than the ring floor sends only sessions.reset', () => {
  // 环容量被挤掉后 since 落在环外 → 只发 reset，不外推、不猜。
  const { bus } = makeBus();
  for (let i = 1; i <= EVENT_REPLAY_RING_SIZE + 10; i += 1) {
    bus.publish('host.stopping', { done: i, total: 9999, failed: 0 });
  }
  assert.equal(bus.floor, 1 + 10, '环底 = 最大 seq − 容量 + 1');

  for (const since of [1, 5, bus.floor - 1]) {
    const frames = bus.subscribe({ since });
    assert.equal(frames.length, 1, `since=${since} 早于环底必须只发 reset`);
    assert.equal(frames[0].type, RESET_EVENT_NAME);
  }

  // 边界：since 恰好等于环底就进回放分支（与"早于"严格区分）。
  assert.equal(bus.subscribe({ since: bus.floor }).length, 1 + (bus.head - bus.floor));
});

// ---------------------------------------------------------------------------
// 验收 4：since ∈ [floor, head] → 先 reset，再补发 since+1 … head
// ---------------------------------------------------------------------------
test('replay: since inside [floor, head] sends reset then exactly since+1..head', () => {
  const { bus } = makeBus({ sessions: sessionsOf([['serial-log-1']]) });
  for (let i = 1; i <= 8; i += 1) {
    bus.publish(i % 2 === 0 ? 'session.presence' : 'host.stopping', { id: 'serial-log-1', presence: 'offline', done: i, total: 8, failed: 0 });
  }

  const frames = bus.subscribe({ since: 3 });
  assert.equal(frames[0].type, RESET_EVENT_NAME);
  // 回放的 seq 恰是 since+1 … head，一条不多一条不少，也没重复发 reset 那条。
  assert.deepEqual(frames.slice(1).map((frame) => frame.seq), [4, 5, 6, 7, 8]);
  assert.equal(frames.length, 1 + (bus.head - 3));

  // since === head → reset 后没有可补的；since === floor 同理从环里取。
  assert.deepEqual(bus.subscribe({ since: 8 }).map((frame) => frame.type), [RESET_EVENT_NAME]);
  // head === 0（空机）时 since=0 也在 [floor, head] 内 → 只有 reset。
  assert.deepEqual(makeBus().bus.subscribe({ since: 0 }).map((frame) => frame.type), [RESET_EVENT_NAME]);

  // 回放出来的帧与实时发的那帧逐字相同（幂等 upsert，客户端可全量覆盖）。
  assert.deepEqual(frames[3], bus.frames.at(5));

  // since 是字符串（WS 查询串天然是字符串）也要按数字判。
  assert.deepEqual(bus.subscribe({ since: '3' }).slice(1).map((frame) => frame.seq), [4, 5, 6, 7, 8]);
});

// ---------------------------------------------------------------------------
// 验收 5：重放环 4096 条或 15 分钟，先到者为准
// ---------------------------------------------------------------------------
test('ring: 4096 entries or 15 minutes', () => {
  // 常量本身就是契约：不许在实现里另写一份数字。
  assert.equal(EVENT_REPLAY_RING_SIZE, 4096);
  assert.equal(EVENT_REPLAY_WINDOW_MS, 15 * 60 * 1000);

  // 条数先到：第 4097 条把第 1 条挤出去。
  const byCount = makeBus().bus;
  for (let i = 1; i <= EVENT_REPLAY_RING_SIZE; i += 1) byCount.publish('host.stopping', { done: i, total: i, failed: 0 });
  assert.equal(byCount.floor, 1);
  // 恰好装满：since=1 补 2..4096 共 4095 条，加首帧 reset = 4096。
  assert.equal(byCount.subscribe({ since: 1 }).length, 1 + (EVENT_REPLAY_RING_SIZE - 1));
  assert.deepEqual(byCount.subscribe({ since: 1 }).slice(1, 3).map((frame) => frame.seq), [2, 3]);
  byCount.publish('host.stopping', { done: 0, total: 0, failed: 0 });
  assert.equal(byCount.floor, 2, '超容量后环底前进一条');
  assert.equal(byCount.head, EVENT_REPLAY_RING_SIZE + 1);
  // 挤出去之后 since=1 落环外 → 只发 reset。
  assert.deepEqual(byCount.subscribe({ since: 1 }).map((frame) => frame.type), [RESET_EVENT_NAME]);

  // 时间先到：15 分钟窗口从"环里最老的一条"算起，到点就丢。
  const { bus, clock } = makeBus();
  bus.publish('host.stopping', { done: 1, total: 3, failed: 0 });
  clock.advance(EVENT_REPLAY_WINDOW_MS - 1);
  bus.publish('host.stopping', { done: 2, total: 3, failed: 0 });
  assert.equal(bus.floor, 1, '还没到 15 分钟，第 1 条仍在环里');
  // 先发 reset 再补 since+1..head：since=1、head=2 → reset + seq2 = 2 条。
  assert.equal(bus.subscribe({ since: 1 }).length, 2);
  assert.deepEqual(bus.subscribe({ since: 1 }).slice(1).map((frame) => frame.seq), [2]);

  clock.advance(1); // 第 1 条正好到 15 分钟
  bus.publish('host.stopping', { done: 3, total: 3, failed: 0 });
  assert.equal(bus.floor, 2, '到点的第 1 条被时间窗口挤出去');
  assert.equal(bus.head, 3);
  // 窗口按"当前时刻 − 15 分钟"剪：seq2 落在 t0+15min−1ms，此刻也已过期，环里实际只剩 seq3。
  // 所以 since=2 只能补到 seq3（reset 帧自身的 seq 也是 3，故 [3, 3]）。
  assert.deepEqual(bus.subscribe({ since: 2 }).map((frame) => frame.seq), [3, 3]);
  assert.deepEqual(bus.subscribe({ since: 2 }).slice(1).map((frame) => frame.seq), [3], '环里只剩 seq3，补不出 seq2');
  assert.deepEqual(bus.subscribe({ since: 1 }).map((frame) => frame.type), [RESET_EVENT_NAME]);

  // 再走满一个窗口：seq3 也过期（本段只发过 3 条），下一帧是 seq4，环里只剩它一条。
  clock.advance(EVENT_REPLAY_WINDOW_MS + 1);
  bus.publish('host.stopping', { done: 4, total: 4, failed: 0 });
  assert.equal(bus.head, 4);
  assert.equal(bus.floor, bus.head, '全过期后环里只剩最新一条，floor 与 head 重合');
  assert.equal(bus.subscribe({ since: 1 }).length, 1, '过期基线只发 reset');
});

// ---------------------------------------------------------------------------
// 验收 6：单帧 256 KiB 上限，超限丢重字段、绝不拆帧
// ---------------------------------------------------------------------------
test('boundary: no log line ever appears on /events and no frame exceeds 256 KiB', () => {
  assert.equal(EVENT_FRAME_MAX_BYTES, 256 * 1024);

  // §4.5 规则 6 / §4.8：日志行只走 /rpc 的读口，`/events` 一条也不带。
  // 判据用总线自己的门：不属于 E1–E15 的名字 publish 直接拒。
  const { bus: lineBus } = makeBus();
  for (const type of ['logs.line', 'session.line', 'serial.line', 'log.line']) {
    assert.throws(() => lineBus.publish(type, {}), /unknown event/i, `${type} 不是事件：日志行不许上 /events`);
  }
  assert.equal(EVENT_NAMES.some((name) => name.includes('line')), false, '15 个事件里没有日志行事件');

  const { bus } = makeBus({ sessions: sessionsOf([['serial-log-1']]) });
  // 一份带大 stats 的投影：§4.5 规则 6 点名"超长的会话投影字段（如 stats 历史）不进事件"。
  const heavy = projectionOf('serial-log-1', { stats: { history: 'x'.repeat(400 * 1024) } });
  const frame = bus.publish('session.opened', { session: heavy });

  // 绝不拆帧：只发这一帧，不是切成两半。
  assert.equal(bus.frames.length, 1);
  const bytes = Buffer.byteLength(JSON.stringify(frame), 'utf8');
  assert.ok(bytes <= EVENT_FRAME_MAX_BYTES, `单帧 ${bytes} 字节超了 256 KiB`);

  // 丢的是重的那个字段，会话 id 等标识仍在（客户端还能定位这一行）。
  assert.equal(frame.data.session.id, 'serial-log-1');
  assert.equal(frame.data.session.stats, undefined, 'stats 必须被丢掉，不进事件');
  assert.equal(frame.data.session.name, 'serial-log-1 #1');

  // 没超限的帧一字不动地原样发出。
  const light = projectionOf('serial-log-2', { stats: { bytes: 42 } });
  const lightFrame = bus.publish('session.opened', { session: light });
  assert.deepEqual(lightFrame.data.session.stats, { bytes: 42 });

  // 多字节字符（中文）按 UTF-8 字节算，不能按字符数糊弄过去。
  const cjk = projectionOf('serial-log-3', { stats: { history: '中'.repeat(100 * 1024) } });
  const cjkFrame = bus.publish('session.opened', { session: cjk });
  assert.ok(Buffer.byteLength(JSON.stringify(cjkFrame), 'utf8') <= EVENT_FRAME_MAX_BYTES);
  assert.equal(cjkFrame.data.session.stats, undefined);

  // 丢掉 stats 仍超限：连体积大的其余字段一起退成定位骨架，帧照样发出去（绝不拆、绝不丢帧）。
  // 下一次 sessions.reset 会把整条投影补回来，所以"缩成骨架"比"这帧不发"安全。
  const huge = projectionOf('serial-log-4', { label: 'L'.repeat(300 * 1024), title: 'T'.repeat(300 * 1024) });
  const skeletonFrame = bus.publish('session.opened', { session: huge });
  assert.ok(Buffer.byteLength(JSON.stringify(skeletonFrame), 'utf8') <= EVENT_FRAME_MAX_BYTES);
  assert.equal(skeletonFrame.data.session.id, 'serial-log-4');
  assert.equal(skeletonFrame.data.session.label, undefined);
  assert.equal(skeletonFrame.data.session.title, undefined);
  assert.equal(bus.frames.length, 4, '超限帧仍然发出去，而不是被丢掉');
});

// ---------------------------------------------------------------------------
// 验收 7：会话事件带整条投影；closed/active/unread 可以只带 id
// ---------------------------------------------------------------------------
test('payload: session events carry the whole projection; closed/active/unread may carry id only', () => {
  const { bus } = makeBus({ sessions: sessionsOf([['serial-log-1']]) });
  const full = projectionOf('serial-log-1', { state: 'opening' });
  const projectionKeys = Object.keys(full).sort();

  // E4–E6 / E8 / E9 / E11 都带 {session}：整条投影，不是补丁。
  for (const type of ['session.opening', 'session.opened', 'session.closing', 'session.state']) {
    const frame = bus.publish(type, { session: full });
    assert.deepEqual(Object.keys(frame.data.session).sort(), projectionKeys, `${type} 必须带整条投影`);
  }
  const renamed = bus.publish('session.renamed', { id: 'serial-log-1', name: 'renamed', session: full });
  assert.deepEqual(Object.keys(renamed.data.session).sort(), projectionKeys);

  // E7 / E12 / E13 只表达"移除 / 指针 / 标志"，规则 5 明确允许只带 id（豁免名单就这三个）。
  const closed = bus.publish('session.closed', { id: 'serial-log-1', state: 'closed', closedAt: 1765500009999 });
  assert.deepEqual(Object.keys(closed.data).sort(), ['closedAt', 'id', 'state']);
  assert.deepEqual(bus.publish('session.active', { activeSessionId: 'serial-log-1', unreadCleared: [] }).data, {
    activeSessionId: 'serial-log-1',
    unreadCleared: [],
  });
  assert.deepEqual(bus.publish('session.unread', { id: 'serial-log-1', unread: true }).data, { id: 'serial-log-1', unread: true });

  // E12 的 unreadCleared 必须是真数组：键名不许换别名，值不许是字符串或 undefined。
  const clearedSource = ['serial-log-1', 'serial-log-2'];
  const activeInput = { activeSessionId: 'serial-log-1', unreadCleared: clearedSource };
  const active = bus.publish('session.active', activeInput);
  assert.deepEqual(Object.keys(active.data).sort(), ['activeSessionId', 'unreadCleared'], 'E12 的键名与 §4.5 逐字一致，换别名即红');
  assert.equal(Array.isArray(active.data.unreadCleared), true, 'unreadCleared 必须是数组（会话 id 列表），不是字符串或布尔');
  assert.deepEqual(active.data.unreadCleared, ['serial-log-1', 'serial-log-2']);
  assert.equal(typeof active.data.unreadCleared[0], 'string', '数组元素是会话 id 字符串');
  // 传出去的数组不与入参别名（外部改入参不该改到已发的事件）。
  assert.notEqual(active.data.unreadCleared, clearedSource, '必须浅拷贝，不能与入参同一个数组');
  clearedSource.push('serial-log-9');
  assert.deepEqual(active.data.unreadCleared, ['serial-log-1', 'serial-log-2'], '改入参不能污染已发出的帧');
  // 数组本身缺失或形状不对要被拒，不能静默发出 undefined。
  assert.throws(() => bus.publish('session.active', { activeSessionId: null }), /session\.active/);

  // E10 只带 presence 的标量字段——那是 §4.5 表 E10 行点名给出的 data 形状，
  // 不是规则 5 的豁免类别（豁免只有 closed / active / unread 三个），
  // 所以这里也不该出现 session 投影键。
  assert.deepEqual(
    Object.keys(bus.publish('session.presence', { id: 'serial-log-1', presence: 'offline' }).data).sort(),
    ['id', 'presence'],
  );

  // session 级事件必须带 id，否则壳没法 upsert。
  assert.throws(() => bus.publish('session.opened', { session: { name: 'no id' } }), /session\.opened/);
});

// ---------------------------------------------------------------------------
// 验收 8：15 个事件 data 形状与 §4.5 一致（E1–E15）
// ---------------------------------------------------------------------------
test('family: all 15 event data shapes match §4.5', () => {
  const { bus } = makeBus({ sessions: sessionsOf([['serial-log-1']]) });
  const projection = projectionOf('serial-log-1');

  // 每行 = [type, data, 该 data 的键集合]；键集合逐字抄 §4.5 表的 "data" 列。
  const shapes = [
    ['host.state', { host: { state: 'running', pid: 1, startedAt: 1, protocol: 2, version: '0.3.0', shell: { attached: false, pid: null, windowOpen: false } } }, ['host']],
    ['host.stopping', { done: 1, total: 3, failed: 0 }, ['done', 'total', 'failed']],
    ['host.stopped', { reason: 'shutdown' }, ['reason']],
    ['session.opening', { session: projection }, ['session']],
    ['session.opened', { session: projection }, ['session']],
    ['session.closing', { session: projection }, ['session']],
    ['session.closed', { id: 'serial-log-1', state: 'closed', closedAt: 1 }, ['id', 'state', 'closedAt']],
    ['session.error', { session: projection, error: { code: 'device/offline', message: '设备已断开' } }, ['session', 'error']],
    ['session.state', { session: projection }, ['session']],
    ['session.presence', { id: 'serial-log-1', presence: 'offline' }, ['id', 'presence']],
    ['session.renamed', { id: 'serial-log-1', name: 'COM3 #1', session: projection }, ['id', 'name', 'session']],
    ['session.active', { activeSessionId: null, unreadCleared: [] }, ['activeSessionId', 'unreadCleared']],
    ['session.unread', { id: 'serial-log-1', unread: true }, ['id', 'unread']],
    ['sessions.reset', { sessions: [], projectKey: null, head: 0 }, ['sessions', 'projectKey', 'head']],
    ['logs.pruned', { projectKey: 'uncategorized', deleted: 1, evicted: 0, freedBytes: 10, errors: [], failed: 0 }, ['projectKey', 'deleted', 'evicted', 'freedBytes', 'errors', 'failed']],
  ];

  // 15 个事件全覆盖，且与 host/protocol.js 的顺序一一对应（E1–E15）。
  assert.deepEqual(shapes.map(([type]) => type), [...EVENT_NAMES], '必须覆盖 E1–E15 全部 15 个');

  for (const [type, data, keys] of shapes) {
    // sessions.reset 只由订阅产出（首帧），不是 publish 的；它的形状走 subscribe 验。
    const frame = type === RESET_EVENT_NAME ? bus.subscribe({}).at(0) : bus.publish(type, data);
    assert.equal(frame.type, type);
    assert.deepEqual(Object.keys(frame.data).sort(), [...keys].sort(), `${type} 的 data 键与 §4.5 不符`);
  }

  // ---- 值层：键名对不等于值对。{host:{host}} 这种"多包一层"必须红。----
  // E1：data 恰是 {host: <传进来的 host>}，不许再包一层、不许改名。
  const hostSnapshot = { state: 'running', pid: 4242, startedAt: 1765500000000, protocol: 2, version: '0.3.0', shell: { attached: true, pid: 9, windowOpen: true } };
  const hostState = bus.publish('host.state', { host: hostSnapshot });
  assert.deepEqual(hostState.data, { host: hostSnapshot }, 'E1 的 data 值必须是 {host}，多包一层即红');
  assert.equal(hostState.data.host.state, 'running');
  assert.equal(hostState.data.host.pid, 4242);
  assert.equal(hostState.data.host.host, undefined, '不许出现 host.host 这种多包一层');
  assert.equal(hostState.data.host.state.state, undefined);

  // E5：data 恰是 {session: 完整投影}——整条搬过去，不是只挑几个字段、也不改包装层。
  const openedProjection = projectionOf('serial-log-1', { state: 'open', presence: 'online' });
  const opened = bus.publish('session.opened', { session: openedProjection });
  assert.deepEqual(opened.data, { session: openedProjection }, 'E5 的 data 值必须是 {session: 完整投影}');
  assert.deepEqual(opened.data.session, openedProjection, '必须原样透传整条投影，不许挑字段');
  assert.equal(opened.data.session.session, undefined, '不许出现 session.session 多包一层');
  assert.deepEqual(Object.keys(opened.data).sort(), ['session'], 'session.opened 的 data 只有 session 一个键');

  // ---- E2：failed 是真数，不是常数。关闭流程 N 个会话里 M 个失败就要等于 M。----
  // 全成功。
  const allOk = bus.publish('host.stopping', { done: 3, total: 3, failed: 0 });
  assert.deepEqual(allOk.data, { done: 3, total: 3, failed: 0 });
  // 真有失败：3 个里 2 个失败（§4.3 S3「单会话关闭失败不阻断，记 warn，failed++」）。
  const someFailed = bus.publish('host.stopping', { done: 3, total: 3, failed: 2 });
  assert.deepEqual(someFailed.data, { done: 3, total: 3, failed: 2 }, 'E2 的 failed 必须等于实际失败数，恒 0 即红');
  assert.equal(someFailed.data.failed, 2);
  assert.notEqual(someFailed.data.failed, 0);
  // 全失败也是一种真实情形：不能靠"恒等于 done 或恒 0"蒙混。
  const allFailed = bus.publish('host.stopping', { done: 1, total: 4, failed: 1 });
  assert.equal(allFailed.data.failed, 1);
  assert.equal(allFailed.data.done, 1);
  assert.equal(allFailed.data.failed, allFailed.data.done, '本例 done 与 failed 相等，单独一例不足以定值');
  // 进度中途：done < total、failed < done，三个数各是各的。
  const midway = bus.publish('host.stopping', { done: 2, total: 5, failed: 1 });
  assert.deepEqual(midway.data, { done: 2, total: 5, failed: 1 });

  // 可选字段：E9 的 cause?、E10 的 lastSeen?/offlineSince?/reconnectAttempt?/reason? 只在给值时出现。
  assert.deepEqual(Object.keys(bus.publish('session.state', { session: projection, cause: 'close-failed' }).data).sort(), ['cause', 'session']);
  assert.deepEqual(
    Object.keys(bus.publish('session.presence', { id: 'serial-log-1', presence: 'ambiguous', lastSeen: 1, offlineSince: 2, reconnectAttempt: 3, reason: 'device/ambiguous' }).data).sort(),
    ['id', 'lastSeen', 'offlineSince', 'presence', 'reason', 'reconnectAttempt'],
  );

  // 枚举值不许自造：E3 只有三个 reason，E10 只有四档 presence。
  assert.throws(() => bus.publish('host.stopped', { reason: 'bye' }), /host\.stopped/);
  assert.throws(() => bus.publish('session.presence', { id: 'x', presence: 'down' }), /session\.presence/);
  // 未知事件名不许凭空发（名字只来自 protocol.js）。
  assert.throws(() => bus.publish('session.mood', {}), /unknown event/i);
  // sessions.reset 只能由订阅产出（首帧规则）；publish 它会让壳收到两条基线。
  assert.throws(() => bus.publish(RESET_EVENT_NAME, { sessions: [], projectKey: null, head: 0 }), /sessions\.reset/);
  // E1 只发 host，不附 sessions（§4.5 E1「sessions 不附」）。
  assert.equal(bus.publish('host.state', { host: { state: 'stopping', sessions: [] } }).data.host.sessions, undefined);
});

// ---------------------------------------------------------------------------
// 验收 9：E15 的 failed === errors.length（summary 里只有 errors 数组，N12）
// ---------------------------------------------------------------------------
test('E15 failed === errors.length', () => {
  const { bus } = makeBus();

  // summary 是 logs.prune 的返回：只有 errors 数组，没有 failed 字段。
  const summary = { deleted: 3, evicted: 1, freedBytes: 2048, errors: [{ directoryName: 'a', reason: 'unsafe-path' }] };
  assert.equal(summary.failed, undefined, 'summary 里没有 failed，事件必须自己推出来');

  const two = bus.publish('logs.pruned', { projectKey: 'uncategorized', ...summary, errors: [1, 2].map((i) => ({ directoryName: `d${i}`, reason: 'x' })) });
  assert.equal(two.data.failed, 2);
  assert.equal(two.data.failed, two.data.errors.length);
  assert.equal(two.data.deleted, 3);
  assert.equal(two.data.evicted, 1);
  assert.equal(two.data.freedBytes, 2048);
  assert.equal(two.data.projectKey, 'uncategorized');

  // 零错误也要发 failed:0（不是省略、不是 undefined）。
  const none = bus.publish('logs.pruned', { projectKey: 'demo', ...summary, errors: [] });
  assert.equal(none.data.failed, 0);
  assert.equal(none.data.failed, none.data.errors.length);

  // 传进来的 failed 若与 errors 矛盾，以 errors 为准（同一事实只许有一个来源）。
  const lying = bus.publish('logs.pruned', { projectKey: 'demo', ...summary, errors: [{}, {}, {}], failed: 99 });
  assert.equal(lying.data.failed, 3);
  assert.equal(lying.data.failed, lying.data.errors.length);

  // E15 的 deleted/evicted/freedBytes 是必填数字，缺了就发不出去（免得壳读到 undefined 计数）。
  assert.throws(() => bus.publish('logs.pruned', { projectKey: 'demo', errors: [] }), /logs\.pruned/);
});

// ---------------------------------------------------------------------------
// §9.3「事件与动作同源」：内部重连也必须发 session.presence，不许只在动作处理里补发
// ---------------------------------------------------------------------------

/** 串口会话可控的传输层：开/关/错误都能由用例驱动，重连时每次拿一个新的。 */
class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
  }

  async open() {
    this.opened = true;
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

  async write(data) {
    return { bytesWritten: data.length };
  }
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/**
 * H1 的整链：真 `SerialLogService`（`setEvents(bus)`）+ 真 `SerialSession` + 假传输层。
 * 事件必须由服务在会话自己的迁移点发出——这里没有任何 `bus.publish` 的迁移调用。
 */
function realSerialHarness({ resolvePort, transport = null }) {
  const transports = [];
  const bus = new HostEvents({ now: () => 1765500000000 });
  const registry = new SessionRegistry();
  const service = new SerialLogService({
    registry,
    now: () => 1765500000000,
    createSession: (options) => new SerialSession({
      ...options,
      // 服务给 intermittent 的 resolvePort 走 catalog；用例换成完全可控的发现结果。
      resolvePort,
      ...transport === null
        ? {
            transportFactory: () => {
              const created = new FakeTransport();
              transports.push(created);
              return created;
            },
          }
        : { transport },
    }),
  });
  service.setEvents(bus);
  return { bus, service, transports };
}

test('source: an internal reconnect (connected→reconnecting→connected) emits session.presence', async () => {
  // intermittent 设备丢掉时走 `connected → waiting-device → connected`（同样是 open 自环、
  // 只有 presence 从 online 变 offline 再回来）。发现循环故意落空一轮，证明同一 presence
  // 不会因为重试而重复发。
  let lost = false;
  let attemptsAfterLoss = 0;
  const { bus, service } = realSerialHarness({
    resolvePort: async () => {
      if (!lost) return { path: 'COM3' };
      attemptsAfterLoss += 1;
      return attemptsAfterLoss >= 2 ? { path: 'COM3' } : null;
    },
  });
  const session = await service.open({
    path: 'COM3',
    baudRate: 115200,
    stableId: 'usb-stable-h1',
    presencePolicy: 'intermittent',
    absenceTimeoutMs: 0,
    waitForDeviceMs: 0,
    reconnectDelaysMs: [10, 10, 10],
  });
  const openedSeq = bus.frames.find((frame) => frame.type === 'session.opened').seq;

  // 内部设备丢失：没有经过任何动作处理函数，服务自己从会话的状态帧接手。
  lost = true;
  await session.noteDeviceLost('设备已断开');
  await waitFor(() => session.getState() === 'connected');
  assert.ok(attemptsAfterLoss >= 2, '重连至少经历一轮落空的发现扫描');

  const after = bus.frames.filter((frame) => frame.seq > openedSeq);
  // 恰好两条 session.presence：落空那一轮没有多出一条 offline（去重），也没有 15 个事件之外的伪装。
  assert.deepEqual(after.map((frame) => frame.type), ['session.presence', 'session.presence']);
  assert.deepEqual(after.map((frame) => frame.data.presence), ['offline', 'online']);
  assert.equal(ofType(bus.frames, 'session.presence').length, 2, '整轮只有这两条 presence');
  assert.equal(after.some((frame) => frame.type === 'session.state'), false, 'presence 变化不许伪装成状态迁移');
  // 两条都进重放环：断线重连带旧 since 回来能补到。
  assert.deepEqual(
    bus.subscribe({ since: openedSeq }).slice(1).map((frame) => frame.data.presence),
    ['offline', 'online'],
  );
  // 更早断线（since=0，落在 [floor, head] 之外）→ 只发 reset，不带任何回放。
  assert.deepEqual(bus.subscribe({ since: 0 }).map((frame) => frame.type), [RESET_EVENT_NAME]);

  await session.close();
});

test('T5: a strict device loss is published by the service as session.error, not presence', async () => {
  const { bus, service } = realSerialHarness({ resolvePort: null, transport: new FakeTransport() });
  const session = await service.open({ path: 'COM8', baudRate: 115200 });
  const openedSeq = bus.frames.find((frame) => frame.type === 'session.opened').seq;

  const state = await session.noteDeviceLost('设备已断开');
  assert.equal(state, 'error', 'strict 会话丢了设备就是 error');

  const after = bus.frames.filter((frame) => frame.seq > openedSeq);
  assert.deepEqual(after.map((frame) => frame.type), ['session.error'], 'T5 只发一条 session.error');
  const frame = after[0];
  assert.equal(frame.data.session.id, session.getInfo().id);
  assert.equal(frame.data.session.state, 'error');
  assert.equal(frame.data.error.code, 'device/offline');
  assert.equal(frame.data.error.message, '设备已断开');
  assert.equal(bus.frames.some((entry) => entry.type === 'session.presence'), false, 'T5 不许伪装成 presence');

  await session.close();
});

test('presence: repeated frames with the same presence publish one session.presence', async () => {
  // 真实重复来源：烧录挂起 `flashing → resuming`（§3.4 两行都是 open/suspended）。
  // 去重前会发两条 suspended；去重后只在进入挂起时发一条，回到 connected 时发 online。
  const { bus, service } = realSerialHarness({ resolvePort: async () => ({ path: 'COM3' }) });
  const session = await service.open({
    path: 'COM3',
    baudRate: 115200,
    stableId: 'usb-stable-dedupe',
    presencePolicy: 'intermittent',
    absenceTimeoutMs: 0,
    waitForDeviceMs: 0,
    reconnectDelaysMs: [10],
  });
  const openedSeq = bus.frames.find((frame) => frame.type === 'session.opened').seq;

  await session.suspendForFlash();
  await session.resumeAfterFlash();
  assert.equal(session.getState(), 'connected');

  const after = bus.frames.filter((frame) => frame.seq > openedSeq);
  assert.deepEqual(after.map((frame) => frame.type), ['session.presence', 'session.presence']);
  assert.deepEqual(after.map((frame) => frame.data.presence), ['suspended', 'online'], '相同 presence 的重复帧只发一次');

  await session.close();
});

// ---------------------------------------------------------------------------
// §4.5 末段：handler 一条迁移都不发——把它的总线通道摘掉，事件流仍逐条相同
// ---------------------------------------------------------------------------
test('source: no event is emitted from inside an action handler that the service did not produce', async () => {
  const token = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 13 + 5) & 0xff)).toString('base64url');
  const fakeSession = (id, path, baudRate) => {
    let state = 'disconnected';
    const session = {
      async open() { state = 'connected'; return session; },
      async close() { state = 'disconnected'; },
      getInfo: () => ({ id, path, baudRate }),
      getState: () => state,
    };
    return session;
  };
  /** 真服务 + 真总线 + 真分派器；`withHandlerEvents` 决定 handler 有没有 `ctx.bindings.events`。 */
  const run = async (withHandlerEvents) => {
    const now = () => 1765500000000;
    const bus = new HostEvents({ now });
    const registry = new SessionRegistry();
    const service = new SerialLogService({
      createSession: (options) => fakeSession(options.id, options.path, options.baudRate),
      registry,
      now,
    });
    service.setEvents(bus);
    const dispatcher = createActionDispatcher({
      clientRegistry: new ClientRegistry({ rootToken: token, now }),
      services: { sessions: service },
      bindings: withHandlerEvents ? { events: bus } : {},
      now,
    });
    const result = await dispatcher.dispatch(
      { action: 'serial.open', params: { path: 'COM3' }, client: { kind: 'shell', pid: 1 } },
      { token },
    );
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return bus.frames.map((frame) => frame.type);
  };

  const withHandler = await run(true);
  assert.deepEqual(withHandler, ['session.opening', 'session.opened'], '真实迁移点只来自服务');
  assert.deepEqual(await run(false), withHandler, '摘掉 handler 的总线通道后事件流逐条相同：handler 没有补发');
});

// ---------------------------------------------------------------------------
// 结构守卫：L4 只 import L0–L3，事件名只来自 protocol.js（不另抄一份）
// ---------------------------------------------------------------------------
test('structure: host-events imports only L0–L3 and never re-declares event names', () => {
  const source = readFileSync(path.join(ROOT, 'host/host-events.js'), 'utf8');
  const specs = [...source.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((match) => match[1]);

  assert.deepEqual(specs, ['./protocol.js'], 'L4 只许 import L0 的 protocol.js；投影等由装配注入，不伸手到服务层');
  // 15 个事件名一个都不许在本文件里出现字面量之外的副本：只能经 EVENT_NAMES / 索引引用。
  const literalNames = EVENT_NAMES.filter((name) => source.includes(`'${name}'`) || source.includes(`"${name}"`));
  assert.deepEqual(literalNames, [], `事件名必须来自 protocol.js，不许另抄一份：${literalNames.join(', ')}`);
  assert.match(source, /from '\.\/protocol\.js'/, '必须从 protocol.js 取 EVENT_NAMES');
});

// ---------------------------------------------------------------------------
// 首帧按订阅方 scope 取投影：项目级订阅者不许在 reset 里看到整机
// ---------------------------------------------------------------------------
test('reset: subscribe forwards its scope to the snapshot (per-subscriber projection)', () => {
  const seen = [];
  const bus = new HostEvents({
    now: () => 1765500000000,
    snapshot: (scope) => {
      seen.push(scope);
      return { sessions: [], projectKey: scope?.level === 'project' ? scope.projectKey : null };
    },
  });
  const projectScope = { level: 'project', projectKey: 'C:\\projects\\a' };
  const [reset] = bus.subscribe({ since: 0, scope: projectScope });
  assert.deepEqual(seen, [projectScope], '订阅方的 scope 原样交给 snapshot');
  assert.equal(reset.data.projectKey, 'C:\\projects\\a');
  // 不带 scope 的直接订阅（既有测试与内部诊断）保持原样：snapshot 收到 undefined。
  bus.subscribe({ since: 0 });
  assert.deepEqual(seen, [projectScope, undefined]);
});

// ---------------------------------------------------------------------------
// 实时订阅：onFrame 只收 publish 出来的帧（首帧 reset 归 subscribe），可取消
// ---------------------------------------------------------------------------
test('onFrame: live listeners see published frames only, and unsubscribe stops delivery', () => {
  const { bus } = makeBus();
  const seen = [];
  const stop = bus.onFrame((frame) => seen.push(frame.type));
  bus.subscribe({ since: 0 });
  assert.deepEqual(seen, [], '首帧 reset 由 subscribe 给，不走 onFrame');
  bus.publish('host.state', { host: { state: 'running', pid: 1 } });
  bus.publish('session.opened', { session: projectionOf('serial-log-1') });
  assert.deepEqual(seen, ['host.state', 'session.opened']);
  stop();
  bus.publish('host.state', { host: { state: 'running', pid: 1 } });
  assert.deepEqual(seen, ['host.state', 'session.opened'], '取消之后不再收');
  // 一个监听器抛错不许拖住别的监听器或 publish 本身。
  const second = [];
  const stopThrower = bus.onFrame(() => { throw new Error('boom'); });
  bus.onFrame((frame) => second.push(frame.seq));
  const frame = bus.publish('host.state', { host: { state: 'running', pid: 1 } });
  assert.equal(typeof frame.seq, 'number');
  assert.deepEqual(second, [frame.seq]);
  stopThrower();
});
