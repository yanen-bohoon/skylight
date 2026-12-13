// U28 P5 关闭会话（无弹层，乐观）的壳侧验收。
//
// 这份用例守的是**契约与交互**，不是像素（拆分卡 U28 的验收行 + UI §4.6 / §9.1 / §9.5 / §11.3）：
// - 行尾 × 发 `sessions.close`，参数只有 `{sessionId}`，无二次确认；
// - 行保留在树里：40% 不透明 + pill「关闭中」直到回执或 E7/E9 事件（禁止「点完就删行」）；
// - 30s 无回执 → 行恢复可点 + 行内灰字「关闭未确认」（不是失败）；
// - 失败回执 → 行**原位置**恢复 + 2px danger 左竖条 + toast（`code · message`，[重试][知道了]，4s）；
// - pending 期间会话从事件里消失（E7 / sessions.reset 基线）= 成功；in-flight 的
//   `session/not-found` 同样按成功收尾（§4.4 B 单飞脚注）。
//
// 树组件用的是能重画的假 React（`useState` 真的存值、`useEffect` 立即跑一次），事件面用
// 一个记下监听器的假 socket，rpc 是记下请求、由用例 `resolve(i, envelope)` 回话的假连接
// ——30s / 4s 走注入的假时钟，绝不真等。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_NAMES, EVENT_NAMES, RESET_EVENT_NAME } from '../host/protocol.js';
import { createSessionTreeView } from '../client-src/ui/tree.js';
import {
  CLOSE_ACTION,
  CLOSE_TEXT,
  CLOSE_TIMEOUT_MS,
  CLOSE_TOAST_MS,
  canCloseSession,
  closeReasonOf,
  createCloseController,
} from '../client-src/ui/close.js';

/** 动作名只许住在 `host/protocol.js`（G4）：用例从这里取，不抄字面量。 */
const SESSIONS_CLOSE = ACTION_NAMES.SESSIONS.find((name) => name === 'sessions.close');
const E7 = EVENT_NAMES.find((name) => name === 'session.closed');
const E9 = EVENT_NAMES.find((name) => name === 'session.state');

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

/** 会话行要真的画出来：active 为真的会话让所在分支自动展开（§1.3），测试才能点到行。 */
const visible = (list) => list.map((entry, index) => (index === 0 ? { ...entry, active: true } : entry));

// ---------------------------------------------------------------------------
// 假时钟（`{set, clear}` 形状，正是乐观引擎要的注入面）与假连接 / 假事件 / 假 React
// ---------------------------------------------------------------------------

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

/** 一个不自己回答的 rpc：请求记下来，回执由用例 `resolve(i, envelope)` 给。 */
function deferredConnection() {
  const calls = [];
  const waiting = [];
  return {
    calls,
    rpc(action, params) {
      calls.push({ action, params });
      return new Promise((resolve) => { waiting.push(resolve); });
    },
    resolve(index, envelope) {
      waiting[index](envelope);
    },
  };
}

/** 能重画的假 React：`useState` 存值、`setX` 触发的重画在 `flush()` 里同步做完。 */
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

/** 事件面：一个记下 `message` 监听器的假 socket，`emit(frame)` 就是主机推一帧。 */
function fakeEvents() {
  const listeners = [];
  const socket = {
    addEventListener(type, listener) { if (type === 'message') listeners.push(listener); },
    removeEventListener(type, listener) {
      if (type !== 'message') return;
      const at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    },
    close() {},
  };
  return {
    connection: { socket, close() {} },
    emit(frame) {
      for (const listener of [...listeners]) listener({ data: JSON.stringify(frame) });
    },
  };
}

/** 最小的元素记录器（与 React 无关）：`h(type, props, ...children)`。 */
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

const textOf = (node) => walk(node)
  .filter((item) => typeof item === 'string' || typeof item === 'number')
  .map(String)
  .join('');

const rowOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-tree-row'] === `s:${sessionId}`) ?? null;
const closeButtonOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-tree-close'] === sessionId) ?? null;
const menuOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-tree-menu'] === `s:${sessionId}`) ?? null;
// U28 收口 N1：⋯ 打开的行菜单与其中的「关闭会话」项。
const sessionMenuOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-tree-session-menu'] === sessionId) ?? null;
const sessionMenuItemOf = (node, sessionId, key) => walk(node).find((item) => item.props?.['data-sh-tree-session-menu-item'] === key) ?? null;
const pillOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-close-pill'] === sessionId) ?? null;
const unconfirmedOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-close-unconfirmed'] === sessionId) ?? null;
const closeToasts = (node) => walk(node).filter((item) => item.props?.['data-sh-close-toast'] !== undefined);

/** 点行尾 ×：与真实点击同一入口（含 stopPropagation 形状）。 */
const clickClose = (component, sessionId) => {
  const button = closeButtonOf(component, sessionId);
  assert.ok(button, '行尾必须有 ×');
  button.props.onClick({ stopPropagation() {} });
};

/**
 * 把组件挂起来：首次渲染 + 事件面首帧 reset（§4.5 规则 2）；关闭控制器带注入的假时钟，
 * 30s「未确认」与 4s toast 都能在毫秒内走到。之后每次 `container.refresh()` 重画。
 */
function mountCloseTree({ rpc, sessions }) {
  const clock = fakeClock();
  const controller = createCloseController({ rpc }, { now: clock.now, timers: clock.timers });
  const events = fakeEvents();
  const seam = { rpc, events: () => events.connection };
  const fake = createFakeReact();
  const View = createSessionTreeView({ React: fake.React, render, close: controller });
  const props = { connectionSeam: seam };

  const renderTree = () => {
    fake.reset();
    const component = View(props);
    fake.flush();
    return component;
  };

  let tree = renderTree();
  events.emit({ type: RESET_EVENT_NAME, seq: 0, data: { sessions, projectKey: null, head: 0 } });
  tree = renderTree();

  const container = {
    get node() { return tree; },
    refresh() { tree = renderTree(); return tree; },
  };
  return { controller, clock, events, container, render: renderTree };
}

// ---------------------------------------------------------------------------
// 1. 验收 ①：行保留在树里，40% + pill，直到回执或事件
// ---------------------------------------------------------------------------

test('close: the row stays in the tree at 40% with a pill until the ack or event', async () => {
  assert.equal(CLOSE_ACTION, SESSIONS_CLOSE, '动作名必须就是冻结表里那一个（G4）');
  const connection = deferredConnection();
  const tree = mountCloseTree({ rpc: connection.rpc, sessions: visible([projection()]) });

  // 点 × 之前：行在，× 可点。
  const before = tree.container.refresh();
  assert.ok(rowOf(before, 's1'));
  assert.equal(closeButtonOf(before, 's1').props.disabled, false);

  clickClose(before, 's1');
  let component = tree.container.refresh();

  // 请求只发了一次，wire body 只有 {sessionId}——多一个参数就是拼接了令牌。
  assert.equal(connection.calls.length, 1);
  assert.equal(connection.calls[0].action, SESSIONS_CLOSE);
  assert.deepEqual(Object.keys(connection.calls[0].params).sort(), ['sessionId']);
  assert.deepEqual(connection.calls[0].params, { sessionId: 's1' });

  // 行**没有**被点完就删：40% 不透明 + pill「关闭中」（UI §9.5 第 1 条禁令）。
  let row = rowOf(component, 's1');
  assert.ok(row, '回执没来之前行必须还在树里');
  assert.equal(row.props.style.opacity, '0.4', '40% 不透明');
  assert.equal(textOf(pillOf(component, 's1')), CLOSE_TEXT.pill, 'pill 文案「关闭中」');
  assert.equal(closeButtonOf(component, 's1').props.disabled, true, '关闭中 × 不可再点（单飞）');
  assert.equal(menuOf(component, 's1').props.disabled, true, '关闭中 ⋯ 菜单不可点（UI §4.6「中」）');

  // 30s 之前不许提前离开 pending。
  tree.clock.advance(CLOSE_TIMEOUT_MS - 1);
  component = tree.container.refresh();
  assert.ok(rowOf(component, 's1'), '不到 30s 行不许动');
  assert.equal(rowOf(component, 's1').props.style.opacity, '0.4');

  // 回执成功：这一刻才把行移除（成功也不弹任何失败痕迹）。
  connection.resolve(0, { ok: true, value: {} });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  component = tree.container.refresh();
  assert.equal(rowOf(component, 's1'), null, '成功回执后行出树');
  assert.equal(closeToasts(component).length, 0, '成功不弹 toast');
  assert.equal(Object.keys(tree.controller.getSnapshot().pending).length, 0);
});

// ---------------------------------------------------------------------------
// 1b. U28 收口 N1：⋯ 行菜单里的「关闭会话」与行尾 × 同一条路
// ---------------------------------------------------------------------------

test('close: the row menu item 关闭会话 sends the same single close request', () => {
  const connection = deferredConnection();
  const tree = mountCloseTree({ rpc: connection.rpc, sessions: visible([projection()]) });

  // ⋯ 打开行菜单：里面必须有「关闭会话」这一项（UI §4.6）。
  menuOf(tree.container.refresh(), 's1').props.onClick({ stopPropagation() {} });
  const component = tree.container.refresh();
  assert.ok(sessionMenuOf(component, 's1'), '⋯ 打开行菜单');
  const closeItem = sessionMenuItemOf(component, 's1', 'close');
  assert.ok(closeItem, '菜单里有「关闭会话」项');
  assert.equal(textOf(closeItem), CLOSE_TEXT.action, '菜单项文案与 × 同源');
  assert.equal(closeItem.props.disabled, false, '可点');

  // 点它：与点 × 同一条路——一次请求、wire body 只有 {sessionId}。
  closeItem.props.onClick({ stopPropagation() {} });
  assert.equal(connection.calls.length, 1);
  assert.equal(connection.calls[0].action, SESSIONS_CLOSE);
  assert.deepEqual(connection.calls[0].params, { sessionId: 's1' });

  // 关闭中：行菜单整份收起（⋯ 菜单项随 closePending 禁用），× 与 ⋯ 都不再可点。
  const closing = tree.container.refresh();
  assert.equal(sessionMenuOf(closing, 's1'), null, '发起关闭后菜单收起');
  assert.equal(closeButtonOf(closing, 's1').props.disabled, true);
  assert.equal(menuOf(closing, 's1').props.disabled, true, '关闭中 ⋯ 菜单不可点（UI §4.6「中」）');
});

// ---------------------------------------------------------------------------
// 2. 验收 ②：30s → 行恢复可点 + 灰字「关闭未确认」
// ---------------------------------------------------------------------------

test('close: after 30s the row becomes clickable again with an unconfirmed hint', () => {
  const connection = deferredConnection();
  const tree = mountCloseTree({ rpc: connection.rpc, sessions: visible([projection()]) });

  clickClose(tree.container.refresh(), 's1');
  let component = tree.container.refresh();
  assert.equal(rowOf(component, 's1').props.style.opacity, '0.4');

  // 29_999ms：还是关闭中。
  tree.clock.advance(CLOSE_TIMEOUT_MS - 1);
  component = tree.container.refresh();
  assert.equal(rowOf(component, 's1').props.style.opacity, '0.4', '差 1ms 也不许变');

  // 30s 到点：行恢复可点 + 灰字（UI §11.3 ⑤——是「未确认」，不是失败）。
  tree.clock.advance(1);
  component = tree.container.refresh();
  const row = rowOf(component, 's1');
  assert.ok(row, '30s 后行仍然在树里');
  assert.notEqual(row.props.style.opacity, '0.4', '行不再置灰');
  assert.equal(pillOf(component, 's1'), null, 'pill 消失');
  const hint = unconfirmedOf(component, 's1');
  assert.ok(hint, '行内必须有灰字提示');
  assert.equal(textOf(hint), CLOSE_TEXT.unconfirmed, '灰字文案「关闭未确认」');
  assert.equal(hint.props.title, CLOSE_TEXT.unconfirmedTitle, 'title 给出解释');
  assert.equal(closeButtonOf(component, 's1').props.disabled, false, '× 恢复可点');
  assert.equal(closeToasts(component).length, 0, '未确认不是失败，不弹 toast');
  assert.doesNotMatch(String(row.props.style.boxShadow ?? ''), /--sh-danger/, '未确认不带 danger 竖条');
  assert.ok(tree.controller.getSnapshot().unconfirmed.s1, '控制器记下未确认这一轮');

  // 恢复可点 = 真的能再发一次（第二次是新一轮，不是被吞）。
  clickClose(tree.container.refresh(), 's1');
  tree.container.refresh();
  assert.equal(connection.calls.length, 2, '30s 后再点 × 发出第二次请求');
  assert.equal(rowOf(tree.container.refresh(), 's1').props.style.opacity, '0.4', '新一轮又进入关闭中');
});

// ---------------------------------------------------------------------------
// 3. 验收 ③：失败 → 原位置恢复 + danger 竖条 + toast
// ---------------------------------------------------------------------------

test('close: a failure restores the row in place with a danger bar and a toast', async () => {
  const connection = deferredConnection();
  const tree = mountCloseTree({ rpc: connection.rpc, sessions: visible([projection()]) });

  clickClose(tree.container.refresh(), 's1');
  connection.resolve(0, {
    ok: false,
    error: { code: 'session/close-failed', message: '端口被占用' },
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  let component = tree.container.refresh();

  // 行在**原来的位置**恢复（UI §11.3 ④——不是删了再凭记忆插回来）。
  const row = rowOf(component, 's1');
  assert.ok(row, '失败后行原位置恢复');
  assert.notEqual(row.props.style.opacity, '0.4', '不再置灰');
  assert.equal(pillOf(component, 's1'), null, 'pill 消失');
  assert.equal(row.props.style.boxShadow, 'inset 2px 0 0 var(--sh-danger)', '2px danger 左竖条');
  assert.equal(closeButtonOf(component, 's1').props.disabled, false, '失败后 × 可再点（重试入口之一）');

  // toast：文案 + 原因（`code · message` 原文）+ 两个动作。
  const toasts = closeToasts(component);
  assert.equal(toasts.length, 1, '失败必须可见（UI §9.1 第 3 条）');
  assert.equal(toasts[0].props['aria-live'], 'polite');
  assert.match(textOf(toasts[0]), new RegExp(CLOSE_TEXT.failed));
  const reason = walk(toasts[0]).find((item) => item.props?.['data-sh-close-reason'] !== undefined);
  assert.ok(reason, 'toast 必须带原因');
  assert.equal(reason.props['data-sh-close-reason'], 'session/close-failed · 端口被占用', '原因按 code · message 原文呈现');
  const labels = walk(toasts[0]).filter((item) => item.type === 'button').map(textOf);
  assert.deepEqual(labels, [CLOSE_TEXT.retry, CLOSE_TEXT.dismiss], '两个动作：重试 / 知道了');

  // 「知道了」真的能把 toast 关掉。
  const dismiss = walk(toasts[0]).find((item) => item.props?.['data-sh-close-dismiss'] !== undefined);
  dismiss.props.onClick();
  component = tree.container.refresh();
  assert.equal(closeToasts(component).length, 0, '知道了关掉 toast');
  assert.equal(rowOf(component, 's1').props.style.boxShadow, 'inset 2px 0 0 var(--sh-danger)', '竖条保留到该行下一次被点击');

  // 「重试」= 关掉 toast 后对同一行再发一次关闭。
  clickClose(tree.container.refresh(), 's1');
  connection.resolve(1, { ok: false, error: { code: 'session/close-failed', message: '端口被占用' } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  component = tree.container.refresh();
  const retryToast = closeToasts(component)[0];
  assert.ok(retryToast, '重试又失败会再拿到一个 toast');
  const retry = walk(retryToast).find((item) => item.props?.['data-sh-close-retry'] !== undefined);
  assert.equal(retry.props['data-sh-close-retry'], 's1');
  retry.props.onClick();
  await Promise.resolve();
  component = tree.container.refresh();
  assert.equal(closeToasts(component).length, 0, '重试后上一个 toast 收起');
  assert.equal(connection.calls.length, 3, '重试真的又发了一次 close');
  assert.equal(rowOf(component, 's1').props.style.opacity, '0.4', '重试进入新一轮关闭中');

  // 这轮成功：行出树、失败痕迹全清。
  connection.resolve(2, { ok: true, value: {} });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  component = tree.container.refresh();
  assert.equal(rowOf(component, 's1'), null, '重试成功后行出树');
  assert.equal(closeToasts(component).length, 0);

  // 再来一轮失败：toast 4s 后自己消失（CLOSE_TOAST_MS）。
  // 用第二个会话做，避免和上面的行为耦合。
  const second = deferredConnection();
  const tree2 = mountCloseTree({
    rpc: second.rpc,
    sessions: visible([projection({ id: 's2', name: 'COM4 #1', path: 'COM4' })]),
  });
  clickClose(tree2.container.refresh(), 's2');
  second.resolve(0, { ok: false, error: { code: 'session/close-failed', message: 'x' } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(closeToasts(tree2.container.refresh()).length, 1, '失败 toast 出现');
  tree2.clock.advance(CLOSE_TOAST_MS - 1);
  assert.equal(closeToasts(tree2.container.refresh()).length, 1, '差 1ms toast 不许提前消失');
  tree2.clock.advance(1);
  assert.equal(closeToasts(tree2.container.refresh()).length, 0, '4s 后 toast 自己消失');

  // 点行 = 用户下一次操作：danger 竖条清掉（UI §9.4）。
  rowOf(tree2.container.refresh(), 's2').props.onClick();
  const cleared = rowOf(tree2.container.refresh(), 's2');
  assert.doesNotMatch(String(cleared.props.style.boxShadow ?? ''), /--sh-danger/, '点击行后 danger 竖条清除');
  assert.equal(tree2.controller.getSnapshot().failed.s2, undefined, '控制器里也不再记这条失败');
});

// ---------------------------------------------------------------------------
// 4. 验收 ④：pending 期间会话从事件里消失 = 成功
// ---------------------------------------------------------------------------

test('close: a session disappearing from events counts as success', () => {
  // ① E7 `session.closed`：主机推「已关」，回执还没来——行出树、pending 清。
  const e7Connection = deferredConnection();
  const e7Tree = mountCloseTree({ rpc: e7Connection.rpc, sessions: visible([projection()]) });
  clickClose(e7Tree.container.refresh(), 's1');
  assert.ok(pillOf(e7Tree.container.refresh(), 's1'), '已进入关闭中');

  e7Tree.events.emit({
    type: E7,
    seq: 1,
    data: { id: 's1', state: 'closed', closedAt: 2000 },
  });
  const afterE7 = e7Tree.container.refresh();
  assert.equal(rowOf(afterE7, 's1'), null, 'E7 到了行出树（不等回执）');
  assert.equal(Object.keys(e7Tree.controller.getSnapshot().pending).length, 0, 'E7 清掉 pending');
  assert.equal(closeToasts(afterE7).length, 0, '消失=成功，不弹失败');

  // ② `sessions.reset` 整树基线里没有它：同样算被主机侧关掉（§4.8 配套约束 ②）。
  const resetConnection = deferredConnection();
  const resetTree = mountCloseTree({ rpc: resetConnection.rpc, sessions: visible([projection()]) });
  clickClose(resetTree.container.refresh(), 's1');
  assert.ok(pillOf(resetTree.container.refresh(), 's1'));

  resetTree.events.emit({
    type: RESET_EVENT_NAME,
    seq: 0,
    data: { sessions: [], projectKey: null, head: 0 },
  });
  const afterReset = resetTree.container.refresh();
  assert.equal(rowOf(afterReset, 's1'), null, '基线里没有它 = 已经关了');
  assert.equal(Object.keys(resetTree.controller.getSnapshot().pending).length, 0);
  assert.equal(closeToasts(afterReset).length, 0);
});

// ---------------------------------------------------------------------------
// 5. 单飞与 not-found：§4.4 B 的两条脚注
// ---------------------------------------------------------------------------

test('close: a second click while closing does not send a second request', async () => {
  const connection = deferredConnection();
  const tree = mountCloseTree({ rpc: connection.rpc, sessions: visible([projection()]) });

  clickClose(tree.container.refresh(), 's1');
  const component = tree.container.refresh();
  assert.equal(connection.calls.length, 1);

  // 按钮已被禁用；绕开按钮直接再调一次控制器，也必须**同步**地被拒（不发第二个请求）。
  assert.equal(closeButtonOf(component, 's1').props.disabled, true);
  const second = tree.controller.close(projection());
  const verdict = await Promise.race([
    Promise.resolve(second).then((value) => ({ settled: true, value })),
    new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 0)),
  ]);
  assert.equal(verdict.settled, true, '在飞期间的第二次必须立刻返回（不排第二个请求）');
  assert.equal(verdict.value, null, '第二次点击直接忽略');
  assert.equal(connection.calls.length, 1, '不叠加请求');

  // 结算一次不影响「只发过一次」。
  connection.resolve(0, { ok: true, value: {} });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  tree.container.refresh();
  assert.equal(connection.calls.length, 1);
});

test('close: session/not-found on an in-flight close counts as success', async () => {
  const connection = deferredConnection();
  const tree = mountCloseTree({ rpc: connection.rpc, sessions: visible([projection()]) });

  clickClose(tree.container.refresh(), 's1');
  // 在飞期间主机说「会话不在注册表」——会话已经没了 ≈ 关完了（§4.4 B 单飞脚注）。
  connection.resolve(0, { ok: false, error: { code: 'session/not-found', message: '会话不在注册表' } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const component = tree.container.refresh();
  assert.equal(rowOf(component, 's1'), null, 'not-found 按成功收尾：行出树');
  assert.equal(closeToasts(component).length, 0, '不算失败，不弹 toast');
  assert.equal(Object.keys(tree.controller.getSnapshot().pending).length, 0);
  assert.equal(tree.controller.getSnapshot().failed.s1, undefined, '不记失败竖条');
});

// ---------------------------------------------------------------------------
// 6. E9 回滚：`session.state` 恢复原状态 → 这一轮作废、pending 静默清
// ---------------------------------------------------------------------------

test('close: an E9 rollback to the previous state silently cancels the round', () => {
  const connection = deferredConnection();
  const tree = mountCloseTree({ rpc: connection.rpc, sessions: visible([projection()]) });

  clickClose(tree.container.refresh(), 's1');
  assert.ok(pillOf(tree.container.refresh(), 's1'), '已进入关闭中');

  // E9：关闭失败，主机把会话回滚成原状态（带整条投影）。
  tree.events.emit({
    type: E9,
    seq: 1,
    data: { id: 's1', session: projection({ state: 'open', active: true }) },
  });
  const component = tree.container.refresh();
  const row = rowOf(component, 's1');
  assert.ok(row, 'E9 回滚后行留在树里（主机侧恢复原位）');
  assert.equal(pillOf(component, 's1'), null, 'pending 静默清掉');
  assert.notEqual(row.props.style.opacity, '0.4');
  assert.doesNotMatch(String(row.props.style.boxShadow ?? ''), /--sh-danger/, 'E9 是回滚不是失败：无 danger 竖条');
  assert.equal(closeToasts(component).length, 0, 'E9 不弹 toast（原因等回执来挂）');
  assert.equal(Object.keys(tree.controller.getSnapshot().pending).length, 0);
  assert.equal(connection.calls.length, 1, '不为 E9 再发请求');
});

// ---------------------------------------------------------------------------
// 7. 模型判据：closing 的行不可再关；原因行 `code · message`
// ---------------------------------------------------------------------------

test('close: closing sessions cannot be closed again and the reason is code · message', () => {
  assert.equal(CLOSE_ACTION, SESSIONS_CLOSE);
  assert.equal(canCloseSession(projection({ state: 'closing' })), false, 'closing 不可再发 close');
  assert.equal(canCloseSession(projection({ state: 'open' })), true);
  assert.equal(canCloseSession(null), false);

  assert.equal(closeReasonOf({ code: 'session/close-failed', message: '端口被占用' }), 'session/close-failed · 端口被占用');
  assert.equal(closeReasonOf({ code: 'session/close-failed', message: '' }), 'session/close-failed');
  assert.equal(closeReasonOf(null), '');

  // closing 的行：× 禁用（第二次 close 由引擎单飞挡，但按钮先给对状态）。
  const rpc = () => new Promise(() => {});
  const tree = mountCloseTree({
    rpc,
    sessions: visible([
      projection({ id: 'closing1', name: 'COM3 #2', state: 'closing', active: true }),
      projection({ id: 'open1', openedAt: 900 }),
    ]),
  });
  const component = tree.container.refresh();
  assert.ok(rowOf(component, 'closing1'), 'closing 会话仍在树里');
  assert.equal(closeButtonOf(component, 'closing1').props.disabled, true, 'closing 行 × 禁用');
  assert.equal(closeButtonOf(component, 'open1').props.disabled, false, 'open 行 × 可点');
});

// ---------------------------------------------------------------------------
// 8. N2（U28 N3）：pending 按 opId 收敛，上一轮的迟到回执不许清这一轮
// ---------------------------------------------------------------------------

test('close: an old round ack does not clear the new round pending (opId, N2)', async () => {
  const connection = deferredConnection();
  const clock = fakeClock();
  const controller = createCloseController(connection, { now: clock.now, timers: clock.timers });
  const entry = projection();

  const first = controller.close(entry);
  assert.equal(connection.calls.length, 1);
  const firstOpId = controller.getSnapshot().pending.s1?.opId;
  assert.ok(firstOpId, '第一轮有 pending opId');

  // 30s：第一轮「关闭未确认」，pending 被摘掉、行恢复可点。
  clock.advance(CLOSE_TIMEOUT_MS);
  assert.equal(controller.getSnapshot().pending.s1, undefined);
  assert.ok(controller.getSnapshot().unconfirmed.s1);

  // 第二轮（同一会话同一个入口）：换一个新 opId。
  const second = controller.close(entry);
  assert.equal(connection.calls.length, 2);
  const secondOpId = controller.getSnapshot().pending.s1?.opId;
  assert.ok(secondOpId && secondOpId !== firstOpId, '第二轮是新的 opId');

  // 第一轮的迟到成功回执：不许摘掉第二轮的 40% 灰 / pill。
  connection.resolve(0, { ok: true, value: {} });
  assert.equal((await first).ok, true, '旧的一轮自己按成功收尾');
  assert.equal(controller.getSnapshot().pending.s1?.opId, secondOpId, '新一轮 pending 仍在');

  // 第二轮自己的回执才收敛。
  connection.resolve(1, { ok: true, value: {} });
  await second;
  assert.equal(controller.getSnapshot().pending.s1, undefined);
});

test('close: the same opId rule covers the row menu 关闭会话 path', async () => {
  const connection = deferredConnection();
  const tree = mountCloseTree({ rpc: connection.rpc, sessions: visible([projection()]) });

  const openMenu = () => {
    const component = tree.container.refresh();
    const menu = menuOf(component, 's1');
    assert.ok(menu, '行尾 ⋯ 必须在');
    menu.props.onClick({ stopPropagation() {} });
    const opened = tree.container.refresh();
    const item = sessionMenuItemOf(opened, 's1', 'close');
    assert.ok(item, '⋯ 菜单里必须有「关闭会话」');
    item.props.onClick({ stopPropagation() {} });
    return tree.container.refresh();
  };

  // 第一轮：⋯ → 关闭会话。
  let component = openMenu();
  assert.equal(connection.calls.length, 1);
  const firstOpId = tree.controller.getSnapshot().pending.s1?.opId;
  assert.ok(pillOf(component, 's1'), '第一轮 pill 在');

  // 30s 未确认 → 第二轮再走同一菜单。
  tree.clock.advance(CLOSE_TIMEOUT_MS);
  component = openMenu();
  assert.equal(connection.calls.length, 2);
  const secondOpId = tree.controller.getSnapshot().pending.s1?.opId;
  assert.ok(secondOpId && secondOpId !== firstOpId, '菜单路径也换新 opId');
  assert.ok(pillOf(component, 's1'));

  // 第一轮迟到成功回执：第二轮 pill 不许被摘掉。
  connection.resolve(0, { ok: true, value: {} });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  component = tree.container.refresh();
  assert.equal(tree.controller.getSnapshot().pending.s1?.opId, secondOpId, '新一轮 pending 仍在');
  assert.ok(pillOf(component, 's1'), '第二轮 pill 仍在');

  // 第二轮回执才收敛。
  connection.resolve(1, { ok: true, value: {} });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  component = tree.container.refresh();
  assert.equal(tree.controller.getSnapshot().pending.s1, undefined);
  assert.equal(pillOf(component, 's1'), null);
});
