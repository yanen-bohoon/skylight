// U33 壳侧事件面总装的验收：事件 → 树 → 会话流 一条链路（拆分卡 U33 + §4.5 / §4.8 / §11.8）。
//
// 四条卡面用例（名字逐字）：
// - reset：`sessions.reset` 每次都整树替换（§4.5 规则 2）——树与总装共用一条 /events 连接；
// - since：断线重连的 `since` 取自最后的 head（§4.5 规则 3，接缝游标续接）；
// - stream：每会话一条 ws，按需开、行没了跟着关（§4.8）；崩溃后不自动恢复（§4.3 硬规则）；
// - restore：主机崩溃后没有任何会话被自动重开，横幅点名被断开的会话（UI §11.8）。
//
// 接缝用**真的** `lib/transport.js`（假内核只记调用、发假 socket），`since` 续接由它亲眼判；
// 时钟走注入的假钟，绝不真等。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_NAMES, RESET_EVENT_NAME } from '../host/protocol.js';
import { createTransportSeam } from '../client-src/lib/transport.js';
import { createSessionTreeView } from '../client-src/ui/tree.js';
import {
  SHELL_WIRING_PHASE,
  SHELL_WIRING_STATUS,
  SHELL_WIRING_TEXT,
  createShellWiring,
} from '../client-src/ui/shell-wiring.js';

/** 事件名只从冻结表取（G4）：用例不抄字面量。 */
const E4 = EVENT_NAMES.find((name) => name === 'session.opened');
const E7 = EVENT_NAMES.find((name) => name === 'session.closed');
const E13 = EVENT_NAMES.find((name) => name === 'session.unread');

function projection(overrides = {}) {
  return {
    id: 's1',
    sessionType: 'serial',
    kind: 'native',
    name: 'COM3 #1',
    project: 'dsh-io-workbench',
    agent: 'Claude Code',
    openedBy: 'human',
    openedAt: 1000,
    state: 'open',
    active: false,
    unread: false,
    presence: 'online',
    path: 'COM3',
    baudRate: 115200,
    ...overrides,
  };
}

/** 会话行要真的画出来：active 为真的会话让所在分支自动展开（§1.3）。 */
const visible = (list) => list.map((entry, index) => (index === 0 ? { ...entry, active: true } : entry));

// ---------------------------------------------------------------------------
// 假内核 / 假 socket / 假时钟 / 假 React（与 shell-close 同一套形状）
// ---------------------------------------------------------------------------

function fakeSocket() {
  const listeners = new Map();
  let closed = false;
  const of = (type) => {
    if (!listeners.has(type)) listeners.set(type, []);
    return listeners.get(type);
  };
  return {
    addEventListener(type, listener) { of(type).push(listener); },
    removeEventListener(type, listener) {
      const list = of(type);
      const at = list.indexOf(listener);
      if (at >= 0) list.splice(at, 1);
    },
    emit(frame) {
      for (const listener of [...of('message')]) listener({ data: JSON.stringify(frame) });
    },
    close() {
      if (closed) return;
      closed = true;
      for (const listener of [...of('close')]) listener({});
    },
    get closed() { return closed; },
  };
}

/** 假主机：events/stream 只记调用、发假 socket；rpc 恒成功（这里不测它）。 */
function fakeHost() {
  const eventsCalls = [];
  const streamCalls = [];
  const eventsSockets = [];
  const streamSockets = [];
  const impl = {
    async rpc() { return { ok: true, value: {} }; },
    events(options) {
      eventsCalls.push(options);
      const socket = fakeSocket();
      eventsSockets.push(socket);
      return { socket, close: () => socket.close() };
    },
    stream(options) {
      streamCalls.push(options);
      const socket = fakeSocket();
      streamSockets.push(socket);
      return { socket, close: () => socket.close() };
    },
  };
  return { kernel: { connect: () => impl }, eventsCalls, streamCalls, eventsSockets, streamSockets };
}

function fakeClock() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  return {
    now: () => now,
    timers: {
      set(callback, ms) {
        seq += 1;
        const id = `t${seq}`;
        pending.set(id, { callback, at: now + (Number(ms) || 0) });
        return id;
      },
      clear(id) {
        pending.delete(id);
      },
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, entry]) => entry.at <= target)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (due === undefined) break;
        now = due[1].at;
        pending.delete(due[0]);
        due[1].callback();
      }
      now = target;
    },
  };
}

/** 能重画的假 React：`useState` 存值、`useEffect` 在 `flush()` 里跑。 */
function createFakeReact() {
  const state = [];
  let index = 0;
  let dirty = false;
  let mounted = false;
  let effects = [];
  const effectDeps = [];
  const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, at) => Object.is(value, right[at]));
  const react = {
    useState(initial) {
      const slot = index;
      if (state.length <= slot) state[slot] = typeof initial === 'function' ? initial() : initial;
      index += 1;
      return [state[slot], (next) => {
        state[slot] = typeof next === 'function' ? next(state[slot]) : next;
        dirty = true;
      }];
    },
    useEffect(effect, deps) {
      effects.push({ effect, deps, slot: effects.length });
      return undefined;
    },
  };
  return {
    React: react,
    reset() { index = 0; effects = []; },
    flush() {
      const first = !mounted;
      mounted = true;
      for (let guard = 0; (first || dirty) && guard < 20; guard += 1) {
        dirty = false;
        const current = [...effects];
        for (const entry of current) {
          const ran = entry.slot in effectDeps;
          if (entry.deps === undefined) {
            entry.effect();
            continue;
          }
          if (ran && sameDeps(effectDeps[entry.slot], entry.deps)) continue;
          effectDeps[entry.slot] = entry.deps;
          entry.effect();
        }
      }
    },
  };
}

let keySeq = 0;
function render(type, props, ...children) {
  keySeq += 1;
  return { key: props?.key ?? keySeq, type, props: props ?? {}, children: children.flat(Infinity) };
}

function walk(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(node);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  out.push(node);
  walk(node.children, out);
  return out;
}

/** 可见的会话行 id（`data-sh-tree-row` 里 `s:` 前缀的键），按渲染顺序。 */
const sessionRowIds = (node) => walk(node)
  .filter((item) => item !== null && typeof item === 'object'
    && typeof item.props?.['data-sh-tree-row'] === 'string'
    && item.props['data-sh-tree-row'].startsWith('s:'))
  .map((item) => item.props['data-sh-tree-row'].slice(2));

const resetFrame = (sessions, head) => ({ type: RESET_EVENT_NAME, seq: 0, data: { sessions, projectKey: null, head } });

/**
 * 真接缝 + 假主机 + 假时钟的总装。`maxReconnectAttempts` 默认 1：
 * 断一次进重连、再断就崩溃——两条路径都用最短走法踩到。
 */
function wiredHarness({ reconnectDelayMs = 100, maxReconnectAttempts = 1 } = {}) {
  const host = fakeHost();
  const seam = createTransportSeam(host.kernel);
  seam.connect({ url: 'http://127.0.0.1:1', token: 'test-token' });
  const clock = fakeClock();
  const wiring = createShellWiring({
    connectionSeam: seam,
    timers: clock.timers,
    reconnectDelayMs,
    maxReconnectAttempts,
  });
  return { host, seam, clock, wiring };
}

// ---------------------------------------------------------------------------
// 1. reset：整树替换，树与总装共用一条连接
// ---------------------------------------------------------------------------

test('reset: the tree is replaced wholesale on every sessions.reset', () => {
  const harness = wiredHarness();
  const fake = createFakeReact();
  const View = createSessionTreeView({ React: fake.React, render });
  const props = { connectionSeam: harness.seam, shellWiring: harness.wiring };
  const renderTree = () => {
    fake.reset();
    const node = View(props);
    fake.flush();
    return node;
  };

  renderTree();
  harness.wiring.connect();
  // 树共享总装的那条连接：整个挂载只开过一条 /events。
  assert.equal(harness.host.eventsCalls.length, 1);

  harness.host.eventsSockets[0].emit(resetFrame(visible([
    projection(),
    projection({ id: 's2', name: 'COM4 #1', path: 'COM4', openedAt: 900 }),
  ]), 2));
  assert.deepEqual(sessionRowIds(renderTree()), ['s1', 's2']);
  assert.deepEqual(harness.wiring.getSnapshot().sessions.map((entry) => entry.id), ['s1', 's2']);

  // E4 新会话：按 id upsert。§3.3 会话行按 openedAt 倒序，最新的 s3 在最上。
  harness.host.eventsSockets[0].emit({
    type: E4,
    seq: 3,
    data: { session: projection({ id: 's3', name: 'COM5 #1', path: 'COM5', openedAt: 3000 }) },
  });
  assert.deepEqual(sessionRowIds(renderTree()), ['s3', 's1', 's2']);

  // 第二次 reset：**整体替换**——s1/s2 消失，只剩基线里的 s3（§4.5 规则 2）。
  harness.host.eventsSockets[0].emit(resetFrame(visible([
    projection({ id: 's3', name: 'COM5 #1', path: 'COM5', openedAt: 3000 }),
  ]), 4));
  assert.deepEqual(sessionRowIds(renderTree()), ['s3']);
  assert.deepEqual(harness.wiring.getSnapshot().sessions.map((entry) => entry.id), ['s3']);
  assert.equal(harness.wiring.getSnapshot().status, SHELL_WIRING_STATUS.connected);
  assert.equal(harness.wiring.getSnapshot().phase, SHELL_WIRING_PHASE.open);
  // 共享连接没有被动过：仍是那一条。
  assert.equal(harness.host.eventsCalls.length, 1);
});

// ---------------------------------------------------------------------------
// 2. since：重连的 since 取自最后的 head（接缝游标续接）
// ---------------------------------------------------------------------------

test('since: after a reconnect since is taken from the last head', () => {
  const harness = wiredHarness();
  harness.wiring.connect();
  assert.equal(harness.host.eventsCalls[0].since, 0, '首次订阅从 since=0 开始（§4.8 启动序列第 5 步）');

  const socket = harness.host.eventsSockets[0];
  socket.emit(resetFrame(visible([projection()]), 5));
  socket.emit({ type: E13, seq: 6, data: { id: 's1', unread: true } });
  socket.emit({ type: E13, seq: 7, data: { id: 's1', unread: false } });
  socket.emit({ type: E13, seq: 8, data: { id: 's1', unread: true } });
  assert.equal(harness.seam.since(), 8, '游标跟着每一条主机事件走');

  // 断线：第 1 次重连（上限 1），线性退避 100ms。
  socket.close();
  assert.equal(harness.wiring.getSnapshot().status, SHELL_WIRING_STATUS.reconnecting);
  harness.clock.advance(100);
  assert.equal(harness.host.eventsCalls.length, 2);
  assert.equal(harness.host.eventsCalls[1].since, 8, '重连从最后的 head 续接，不是又回到 0');
  assert.deepEqual(harness.host.eventsCalls[1].query, { client: 'shell' });

  // 新连接的 reset 落基线：回到 connected，重连计数清零。
  harness.host.eventsSockets[1].emit(resetFrame(visible([projection()]), 8));
  const snapshot = harness.wiring.getSnapshot();
  assert.equal(snapshot.status, SHELL_WIRING_STATUS.connected);
  assert.equal(snapshot.reconnectAttempt, 0);
});

// ---------------------------------------------------------------------------
// 3. stream：每会话一条 ws，按需开、行没了跟着关
// ---------------------------------------------------------------------------

test('stream: one ws per session id opened on demand and closed with the row', () => {
  const harness = wiredHarness();
  harness.wiring.connect();
  harness.host.eventsSockets[0].emit(resetFrame(visible([
    projection(),
    projection({ id: 's2', name: 'COM4 #1', path: 'COM4', openedAt: 900 }),
  ]), 2));

  // 同一个 id 开两次：只有一条 ws（接缝按 id 去重，总装自己也记一份）。
  harness.wiring.openStream('s1');
  harness.wiring.openStream('s1');
  harness.wiring.openStream('s2');
  assert.deepEqual(harness.host.streamCalls.map((call) => call.sessionId), ['s1', 's2']);
  assert.deepEqual(harness.wiring.getSnapshot().streamIds, ['s1', 's2']);

  // E7：s1 关了，行没了 → 它的 ws 跟着关；s2 的不动。
  harness.host.eventsSockets[0].emit({ type: E7, seq: 3, data: { id: 's1', state: 'closed', closedAt: 2000 } });
  assert.equal(harness.host.streamSockets[0].closed, true, '行没了它的 ws 关掉');
  assert.equal(harness.host.streamSockets[1].closed, false, '别的会话的 ws 不动');
  assert.equal(harness.host.streamCalls.length, 2, '不为关行再开新的 ws');
  assert.deepEqual(harness.wiring.getSnapshot().streamIds, ['s2']);
  assert.deepEqual(harness.wiring.getSnapshot().sessions.map((entry) => entry.id), ['s2']);
});

// ---------------------------------------------------------------------------
// 4. restore：崩溃后不自动恢复会话；横幅点名
// ---------------------------------------------------------------------------

test('restore: after a host crash no session is auto-reopened, banner names the dropped sessions', () => {
  const harness = wiredHarness();
  harness.wiring.connect();
  harness.host.eventsSockets[0].emit(resetFrame(visible([
    projection({ id: 's1', name: 'COM3 温控' }),
    projection({ id: 's2', name: 'SSH 网关', sessionType: 'ssh', kind: 'ssh', host: 'gw.local', port: 22, user: 'op', path: undefined, baudRate: undefined }),
  ]), 3));
  harness.wiring.openStream('s1');
  harness.wiring.openStream('s2');
  assert.equal(harness.host.streamCalls.length, 2);

  // 断两次（上限 1）：第一次重连，第二次崩溃。
  harness.host.eventsSockets[0].close();
  harness.clock.advance(100);
  assert.equal(harness.host.eventsCalls.length, 2);
  harness.host.eventsSockets[1].close();

  const crashed = harness.wiring.getSnapshot();
  assert.equal(crashed.status, SHELL_WIRING_STATUS.crashed);
  assert.equal(crashed.phase, SHELL_WIRING_PHASE.crashed);
  assert.equal(crashed.banner, SHELL_WIRING_TEXT.banner(2), '横幅带被断开的会话数');
  assert.equal(crashed.banner, '主机已停止：2 个会话已断开');
  assert.deepEqual(crashed.droppedSessions.map((entry) => entry.name), ['COM3 温控', 'SSH 网关']);
  // 崩溃把每会话流全关——§4.3 硬规则：不恢复会话。
  assert.equal(harness.host.streamSockets[0].closed, true);
  assert.equal(harness.host.streamSockets[1].closed, true);
  assert.deepEqual(crashed.streamIds, []);

  // [重试] 只重连事件面；reset 空基线之后也没有任何会话被自动重开。
  harness.wiring.retry();
  assert.equal(harness.host.eventsCalls.length, 3);
  harness.host.eventsSockets[2].emit(resetFrame([], 0));
  const restored = harness.wiring.getSnapshot();
  assert.equal(restored.status, SHELL_WIRING_STATUS.connected);
  assert.deepEqual(restored.sessions, []);
  assert.equal(restored.banner, null);
  assert.deepEqual(restored.droppedSessions, []);
  assert.equal(harness.host.streamCalls.length, 2, '重试后不自动重开任何会话流');
  assert.equal(harness.host.streamSockets[0].closed, true);
  assert.equal(harness.host.streamSockets[1].closed, true);
  assert.equal(restored.phase, SHELL_WIRING_PHASE.empty);
});
