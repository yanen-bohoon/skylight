// U27 P4 行内改名 + `sessions.rename` 的壳侧验收。
//
// 这份用例守的是**契约与交互**，不是像素（拆分卡 U27 的验收行 + UI §4.5 / §9.2 / §11.4）：
// - 三个入口（双击名称 / ⋯「重命名」/ F2）都落到同一份行内编辑器；
// - Enter / 失焦提交、Esc 取消不发请求、空值 Enter 不提交且给行内提示；
// - 保存中：新名立即显示 + 1px accent 虚线底；再次 Enter **忽略**（不叠加请求）；
// - 3s 无回执 → 回滚原名 + danger 左竖条 + toast（`code · message`，4s）；
// - 回执成功与 E11 先到者清 pending；closing 不可编辑。
//
// 树组件用的是能重画的假 React（`useState` 真的存值、`useEffect` 立即跑一次），事件面用
// 一个记下监听器的假 socket——这样「3s 内收到回执/事件」与「3s 到点」走的是真路径，而不是
// 手调私有函数。计时器是假的：3s 不用真等。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_NAMES, EVENT_NAMES, RESET_EVENT_NAME } from '../host/protocol.js';
import { buildSessionTree, createSessionTreeView, renderSessionTree } from '../client-src/ui/tree.js';
import {
  RENAME_ACTION,
  RENAME_NAME_MAX,
  RENAME_TEXT,
  RENAME_TIMEOUT_MS,
  RENAME_TOAST_MS,
  canRenameSession,
  commitRename,
  createRenameEditor,
  isRenameKey,
  normalizeRenameName,
  renameDisplayOf,
  renameReasonOf,
  renderRenameEditor,
  selectActiveRenameInput,
} from '../client-src/ui/rename.js';

/** 动作名只许住在 `host/protocol.js`（G4）：用例从这里取，不抄字面量。 */
const SESSIONS_RENAME = ACTION_NAMES.SESSIONS.find((name) => name === 'sessions.rename');
const E11 = EVENT_NAMES.find((name) => name === 'session.renamed');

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

/**
 * 会话行要真的画出来：项目与 agent 行默认折叠，`active` 为真的会话会让所在分支自动展开
 * （§1.3）。测试关心的是行上的交互，所以把第一条会话置为 active。
 */
const visible = (list) => list.map((entry, index) => (index === 0 ? { ...entry, active: true } : entry));

// ---------------------------------------------------------------------------
// 假时钟：3s 超时与 4s toast 都要能在毫秒内走到（真等 3 秒进单测不可接受）。
// ---------------------------------------------------------------------------

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  return {
    timers: {
      setTimeout(callback, ms) {
        seq += 1;
        const id = `t${seq}`;
        pending.set(id, { callback, at: now + (Number(ms) || 0) });
        return id;
      },
      clearTimeout(id) {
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
    get size() {
      return pending.size;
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
    get waitingCount() {
      return waiting.length;
    },
  };
}

/** 能重画的假 React：`useState` 存值、`setX` 触发的重画在 `flush()` 里同步做完。 */
function createFakeReact() {
  const state = [];
  let index = 0;
  let dirty = false;
  let mounted = false;
  // effect 槽与渲染同步：每次渲染从头收一遍，flush 里按槽位逐个跑。
  let effects = [];
  // 每个 effect 槽上次跑时的依赖数组（`[]` = 只在挂载时跑，与真实 React 同义）。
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
    /**
     * 首次渲染后所有 effect 都跑一次（真实 React 挂载即跑）；之后只有依赖变了的槽重跑。
     * 事件面订阅就靠这一次（它的依赖是 `[treeSeam]`，挂载后不再变）。
     */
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
    /** 当前渲染里最后一个 effect 的依赖（测试用来断言「只在新编辑器出现时全选」）。 */
    depsOfLastEffect() {
      return effects.length === 0 ? undefined : effects[effects.length - 1].deps;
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

/** 把组件挂起来：首次渲染 + 事件面首帧 reset（§4.5 规则 2）；之后每次 `refresh()` 重画。 */
function mountTree({ rpc, rename, sessions }) {
  const clock = fakeTimers();
  const editor = rename === undefined
    ? createRenameEditor({ rpc }, { setTimeout: clock.timers.setTimeout, clearTimeout: clock.timers.clearTimeout })
    : rename;
  const events = fakeEvents();
  const seam = { rpc, events: () => events.connection };
  const fake = createFakeReact();
  const View = createSessionTreeView({ React: fake.React, render, rename: editor });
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
  return { editor, clock, events, container, render: renderTree };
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

const renameInput = (node) => walk(node).find((item) => item.props?.['data-sh-rename-input'] !== undefined) ?? null;
const rowOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-tree-row'] === `s:${sessionId}`) ?? null;
const menuOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-tree-menu'] === `s:${sessionId}`) ?? null;
// U27 收口 N6③：双击改名只认名称格（`data-sh-rename-state` 只在会话行名称 span 上）。
const labelOf = (node, sessionId) => {
  const row = rowOf(node, sessionId);
  if (row === null) return null;
  return walk(row).find((item) => item.props?.['data-sh-rename-state'] !== undefined) ?? null;
};
// U28 收口 N1：⋯ 打开的行菜单与其中的项（重命名 / 关闭会话）。
const sessionMenuOf = (node, sessionId) => walk(node).find((item) => item.props?.['data-sh-tree-session-menu'] === sessionId) ?? null;
const sessionMenuItemOf = (node, sessionId, key) => walk(node).find((item) => item.props?.['data-sh-tree-session-menu-item'] === key) ?? null;
/** 经 ⋯ →「重命名」打开编辑器（与双击 / F2 同一条路）。 */
const openRenameViaRowMenu = (tree, sessionId) => {
  menuOf(tree.container.refresh(), sessionId).props.onClick({ stopPropagation() {} });
  sessionMenuItemOf(tree.container.refresh(), sessionId, 'rename').props.onClick({ stopPropagation() {} });
};
const toasts = (node) => walk(node).filter((item) => item.props?.['data-sh-rename-toast'] !== undefined);
const pendingLabel = (node) => walk(node).find((item) => item.props?.['data-sh-rename-state'] === 'pending') ?? null;
const hintOf = (node) => walk(node).find((item) => item.props?.['data-sh-rename-hint'] !== undefined) ?? null;

/** 一个键事件（DOM 形状）：只带被测到的字段。 */
const keyEvent = (key, extra = {}) => ({
  key,
  target: { tagName: 'DIV' },
  preventDefault() {},
  stopPropagation() {},
  ...extra,
});

// ---------------------------------------------------------------------------
// 1. 名称规则：1–40、去控制字符、空串/纯空白拒绝、允许重名（§4.4 B）
// ---------------------------------------------------------------------------

test('rename: names are trimmed, 1–40 characters, control characters stripped', () => {
  assert.equal(RENAME_ACTION, SESSIONS_RENAME, '动作名必须就是冻结表里那一个（G4）');
  assert.deepEqual(normalizeRenameName('  烧录-温控板  '), { ok: true, name: '烧录-温控板' });
  // 10 个控制字符混在名字里：剥掉，不是拒绝。
  const ten = '\u0000\u0001\u0002\u0003\u0004\u0005\u0006\u0007\u0008\u000b烧录';
  assert.deepEqual(normalizeRenameName(ten), { ok: true, name: '烧录' });
  assert.equal(normalizeRenameName(ten).name.length, 2, '10 个控制字符一个都不该留下');
  // 40 边界：40 收、41 拒。
  assert.deepEqual(normalizeRenameName('a'.repeat(RENAME_NAME_MAX)), { ok: true, name: 'a'.repeat(40) });
  assert.deepEqual(normalizeRenameName('a'.repeat(RENAME_NAME_MAX + 1)), { ok: false, hint: RENAME_TEXT.tooLongHint });
  // **空串/纯空白拒绝**：与「打开时空串=缺省」不同（§4.4 B 明写）。
  assert.deepEqual(normalizeRenameName(''), { ok: false, hint: RENAME_TEXT.emptyHint });
  assert.deepEqual(normalizeRenameName('   '), { ok: false, hint: RENAME_TEXT.emptyHint });
  assert.deepEqual(normalizeRenameName('\u0000\u0001'), { ok: false, hint: RENAME_TEXT.emptyHint });
  // 允许重名：规则里没有任何"唯一"判据。
  assert.deepEqual(normalizeRenameName('同名'), { ok: true, name: '同名' });
});

test('rename: the wire body is exactly {sessionId, name}', async () => {
  const connection = deferredConnection();
  const pending = commitRename(connection, { sessionId: 's1', name: '  烧录-温控板  ' });
  assert.equal(connection.calls.length, 1);
  assert.equal(connection.calls[0].action, SESSIONS_RENAME);
  assert.deepEqual(Object.keys(connection.calls[0].params).sort(), ['name', 'sessionId'], '多一个参数就是拼接了令牌');
  assert.deepEqual(connection.calls[0].params, { sessionId: 's1', name: '烧录-温控板' });
  connection.resolve(0, { ok: true, value: { session: projection({ name: '烧录-温控板' }) } });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.session.name, '烧录-温控板');

  // 空名字在本地就拒：**不发请求**（第一风险：别把"空串=缺省"混进来）。
  const before = connection.calls.length;
  const rejected = await commitRename(connection, { sessionId: 's1', name: '   ' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'validation');
  assert.equal(connection.calls.length, before, '校验失败不许发请求');

  // 回执失败：码与消息原样带回，原因行是 `code · message`。
  const failure = deferredConnection();
  const failed = commitRename(failure, { sessionId: 's1', name: '新名' });
  failure.resolve(0, { ok: false, error: { code: 'session/validation-failed', message: '会话正在关闭，不能改名' } });
  const failedResult = await failed;
  assert.equal(failedResult.ok, false);
  assert.equal(renameReasonOf(failedResult.error), 'session/validation-failed · 会话正在关闭，不能改名');
});

test('rename: F2 is an entry only when focus is not in an input, terminal or tab', () => {
  assert.equal(isRenameKey(keyEvent('F2')), true);
  assert.equal(isRenameKey(keyEvent('F2', { target: { tagName: 'INPUT' } })), false, '焦点在输入框时不劫持');
  assert.equal(isRenameKey(keyEvent('F2', { target: { tagName: 'TEXTAREA' } })), false);
  assert.equal(isRenameKey(keyEvent('F2', { target: { tagName: 'DIV', isContentEditable: true } })), false);
  assert.equal(isRenameKey(keyEvent('F2', { target: { tagName: 'DIV', closest: () => ({}) } })), false, '焦点在终端/标签页时不劫持');
  assert.equal(isRenameKey(keyEvent('F2', { target: { tagName: 'DIV', closest: () => null } })), true);
  assert.equal(isRenameKey(keyEvent('F2', { ctrlKey: true })), false, '带修饰键的 F2 不是改名');
  assert.equal(isRenameKey(keyEvent('Enter')), false);
});

// ---------------------------------------------------------------------------
// 2. 三个入口：双击名称 / ⋯ / F2
// ---------------------------------------------------------------------------

test('rename: the double-click, the row menu and F2 open the same inline editor', () => {
  const rpc = () => Promise.resolve({ ok: true, value: { session: projection() } });
  const tree = mountTree({ rpc,  sessions: visible([projection()]) });
  const component = tree.container.refresh();

  const row = rowOf(component, 's1');
  assert.ok(row, '会话行必须在树里');
  const label = labelOf(component, 's1');
  assert.ok(label, '名称格必须在行里');
  assert.equal(typeof label.props.onDoubleClick, 'function', '双击名称是入口');

  // ① 双击名称格：原地换成输入框（原值全选由 autoFocus 完成）。
  label.props.onDoubleClick({});
  let input = renameInput(tree.container.refresh());
  assert.ok(input, '双击后行内出现输入框');
  assert.equal(input.props.value, 'COM3 #1', '输入框初值是当前名字');
  assert.equal(input.props.autoFocus, true, '出现即聚焦（并全选）');
  assert.equal(input.props.style.width, '240px', '输入框宽 160–240px');
  assert.equal(input.props.style.height, '22px', '输入框高 22px');
  // 原地替换节点文本：端点前缀还在，输入框在括号里。
  assert.match(textOf(rowOf(tree.container.refresh(), 's1')), /COM3 · 115200/);

  // ② Esc 取消：不发请求、编辑器消失。
  input.props.onKeyDown(keyEvent('Escape'));
  assert.equal(renameInput(tree.container.refresh()), null);
  assert.equal(tree.editor.getSnapshot().editing, null);

  // ③ ⋯ 菜单 →「重命名」。
  const menu = menuOf(tree.container.refresh(), 's1');
  assert.ok(menu, '行尾 ⋯ 必须在');
  menu.props.onClick({ stopPropagation() {} });
  // U28 收口 N1：⋯ 打开的是行菜单（重命名 / 关闭会话），重命名是其中一项。
  const sessionMenu = sessionMenuOf(tree.container.refresh(), 's1');
  assert.ok(sessionMenu, '⋯ 打开行菜单');
  assert.equal(sessionMenuItemOf(tree.container.refresh(), 's1', 'rename').type, 'button');
  sessionMenuItemOf(tree.container.refresh(), 's1', 'rename').props.onClick({ stopPropagation() {} });
  input = renameInput(tree.container.refresh());
  assert.ok(input, '⋯ → 重命名后行内出现输入框');
  input.props.onKeyDown(keyEvent('Escape'));

  // ④ F2：行上的键盘入口。
  const rowAgain = rowOf(tree.container.refresh(), 's1');
  rowAgain.props.onKeyDown(keyEvent('F2'));
  assert.ok(renameInput(tree.container.refresh()), 'F2 打开行内输入框');
});

// ---------------------------------------------------------------------------
// 3. 提交：Enter / 失焦提交，Esc 取消，空值不提交
// ---------------------------------------------------------------------------

test('rename: Enter and blur submit, Esc sends nothing and an empty Enter does not submit', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });

  let row = rowOf(tree.container.refresh(), 's1');
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  let input = renameInput(tree.container.refresh());

  // 空值 Enter：不提交、编辑器不退出、行内提示（UI §4.5「校验失败」）。
  input.props.onInput({ target: { value: '   ' } });
  input = renameInput(tree.container.refresh());
  input.props.onKeyDown(keyEvent('Enter'));
  const hinted = tree.container.refresh();
  assert.equal(connection.calls.length, 0, '空名 Enter 不发请求');
  assert.ok(renameInput(hinted), '空名不退出编辑');
  assert.equal(textOf(hintOf(hinted)), RENAME_TEXT.emptyHint, '行内提示');

  // Esc：也不该发请求。
  input = renameInput(tree.container.refresh());
  input.props.onKeyDown(keyEvent('Escape'));
  tree.container.refresh();
  assert.equal(connection.calls.length, 0, 'Esc 不发请求');

  // 正常 Enter：发一次 `sessions.rename`，参数只有 {sessionId, name}。
  row = rowOf(tree.container.refresh(), 's1');
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  input = renameInput(tree.container.refresh());
  input.props.onInput({ target: { value: '  烧录-温控板  ' } });
  input = renameInput(tree.container.refresh());
  input.props.onKeyDown(keyEvent('Enter'));
  tree.container.refresh();
  assert.equal(connection.calls.length, 1);
  assert.deepEqual(connection.calls[0], { action: SESSIONS_RENAME, params: { sessionId: 's1', name: '烧录-温控板' } });

  // 回执落定：成功不弹 toast。
  connection.resolve(0, { ok: true, value: { session: projection({ name: '烧录-温控板' }) } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(tree.editor.getSnapshot().toasts.length, 0, '成功不弹 toast');

  // 失焦也是提交（另一个入口，同一条路）。
  row = rowOf(tree.container.refresh(), 's1');
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  input = renameInput(tree.container.refresh());
  input.props.onInput({ target: { value: '失焦改名' } });
  input = renameInput(tree.container.refresh());
  input.props.onBlur();
  tree.container.refresh();
  assert.equal(connection.calls.length, 2, '失焦 = 提交');
  assert.deepEqual(connection.calls[1].params, { sessionId: 's1', name: '失焦改名' });
});

// ---------------------------------------------------------------------------
// 4. 验收 ①：3s 虚线底边 → 回滚（danger 竖条 + toast）
// ---------------------------------------------------------------------------

test('rename: pending dashed underline for 3s then rollback with danger bar and toast', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });

  const row = rowOf(tree.container.refresh(), 's1');
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  const input = renameInput(tree.container.refresh());
  input.props.onInput({ target: { value: '烧录-温控板-2' } });
  renameInput(tree.container.refresh()).props.onKeyDown(keyEvent('Enter'));
  let component = tree.container.refresh();

  // 乐观：新名立即显示 + 1px accent 虚线底，输入框消失。
  let label = pendingLabel(component);
  assert.ok(label, '提交后名称格进入 pending 态');
  assert.match(textOf(label), /烧录-温控板-2/, '新名立即显示（不等回执）');
  assert.equal(label.props.style.borderBottom, '1px dashed var(--sh-accent)', '1px accent 虚线底边');
  assert.equal(renameInput(component), null, '保存中输入框消失');

  // 3s 之内什么都没到：pending 还在（没有提前回滚）。
  tree.clock.advance(RENAME_TIMEOUT_MS - 1);
  component = tree.container.refresh();
  assert.ok(pendingLabel(component), '不到 3s 不许回滚');

  // 3s 到点：回滚原名 + danger 左竖条 + toast（带原因）。
  tree.clock.advance(1);
  await Promise.resolve();
  component = tree.container.refresh();
  assert.equal(pendingLabel(component), null, '超时后虚线消失');
  const rowAfter = rowOf(component, 's1');
  assert.match(textOf(rowAfter), /COM3 · 115200/, '回滚到原名');
  assert.equal(rowAfter.props.style.boxShadow, 'inset 2px 0 0 var(--sh-danger)', 'danger 左竖条');
  const shown = toasts(component);
  assert.equal(shown.length, 1, '失败必须可见（UI §9.1 第 3 条）');
  assert.match(textOf(shown[0]), new RegExp(RENAME_TEXT.failed));
  const reason = walk(shown[0]).find((item) => item.props?.['data-sh-rename-reason'] !== undefined);
  assert.ok(reason, 'toast 必须带原因（code · message）');
  assert.match(reason.props['data-sh-rename-reason'], / · /, '原因是 code · message');

  // toast 4s 后自己消失。
  tree.clock.advance(RENAME_TOAST_MS);
  assert.equal(toasts(tree.container.refresh()).length, 0, '4s 后 toast 消失');
});

// ---------------------------------------------------------------------------
// 5. 验收 ②：保存中再次 Enter 被忽略
// ---------------------------------------------------------------------------

test('rename: a second Enter while saving is ignored', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });

  const row = rowOf(tree.container.refresh(), 's1');
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: '新名' } });
  const first = renameInput(tree.container.refresh());
  first.props.onKeyDown(keyEvent('Enter'));
  tree.container.refresh();
  assert.equal(connection.calls.length, 1);

  // 保存中：编辑器已经不在，所以「再次 Enter」要么落在行上（被 canBeginRename 挡掉），
  // 要么直接调编辑器（pending 存在 → 返回 null，不发请求）。
  const rowSaving = rowOf(tree.container.refresh(), 's1');
  assert.equal(labelOf(tree.container.refresh(), 's1').props.onDoubleClick, undefined, '保存中不许再开编辑器');

  // 第二次提交必须是**同步**地被拒（返回 null），这样断言不会等一个永远不来的回执。
  // 用 `Promise.race` 兜住：变异若让第二次也发请求，这里会立刻判红而不是挂住。
  const second = tree.editor.submit(projection(), '又一个新名');
  const verdict = await Promise.race([
    Promise.resolve(second).then((value) => ({ settled: true, value })),
    new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 0)),
  ]);
  assert.equal(verdict.settled, true, '保存中再次提交必须立刻返回（不排第二个请求）');
  assert.equal(verdict.value, null, '保存中再次提交直接忽略');
  tree.container.refresh();
  assert.equal(connection.calls.length, 1, '不叠加请求');
  assert.deepEqual(tree.editor.getSnapshot().pending.s1.name, '新名', 'pending 仍是第一次那个名字');

  // 结算一次，不影响"只发过一次"。
  connection.resolve(0, { ok: true, value: { session: projection({ name: '新名' }) } });
  await Promise.resolve();
  await Promise.resolve();
  tree.container.refresh();
  assert.equal(connection.calls.length, 1);
});

// ---------------------------------------------------------------------------
// 6. 验收 ③：closing 不可编辑
// ---------------------------------------------------------------------------

test('rename: closing sessions cannot be renamed', () => {
  // 模型判据（§4.4 B「关闭中禁止改名，码沿用既有 validation」）。
  assert.equal(canRenameSession(projection({ state: 'closing' })), false);
  assert.equal(canRenameSession(projection({ state: 'open' })), true);

  const rpc = () => Promise.resolve({ ok: true, value: { session: projection() } });
  const tree = mountTree({
    rpc,
    
    sessions: visible([
      projection({ id: 'closing1', name: 'COM3 #2', state: 'closing', active: true }),
      projection({ id: 'open1', openedAt: 900 }),
    ]),
  });
  const component = tree.container.refresh();
  const row = rowOf(component, 'closing1');
  assert.ok(row, 'closing 会话仍在树里（closed 才出树）');

  assert.equal(labelOf(tree.container.refresh(), 'closing1').props.onDoubleClick, undefined, 'closing 行双击不打开编辑器');
  row.props.onKeyDown(keyEvent('F2'));
  assert.equal(renameInput(tree.container.refresh()), null, 'closing 行 F2 不打开编辑器');
  const menu = menuOf(tree.container.refresh(), 'closing1');
  // 验收：壳里不再挂原生悬停提示（title），禁用态只靠 aria-label 与禁用样式表达。
  assert.equal(menu.props.title, undefined, '⋯ 不再带悬停解释字');
  assert.equal(menu.props.disabled, true, 'closing 行 ⋯ 禁用');
  menu.props.onClick({ stopPropagation() {} });
  assert.equal(renameInput(tree.container.refresh()), null, 'closing 行 ⋯ 不打开编辑器');
  assert.equal(sessionMenuOf(tree.container.refresh(), 'closing1'), null, 'closing 行点 ⋯ 也不开行菜单');
});

// ---------------------------------------------------------------------------
// 7. 对账：回执成功 与 E11 先到 谁先到都清 pending（UI §9.3）
// ---------------------------------------------------------------------------

test('rename: a successful ack clears pending and lands the {session} it returned', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: '回执成功' } });
  // 走**真实入口**（输入框上的 Enter）：这样才经过树的 submit → land 那条落地路径。
  renameInput(tree.container.refresh()).props.onKeyDown(keyEvent('Enter'));
  tree.container.refresh();
  assert.ok(pendingLabel(tree.container.refresh()));

  // 回执带回的是主机那份投影：**新的名字就在 session 里**（§4.4 B `{session}`）。
  connection.resolve(0, { ok: true, value: { session: projection({ name: '回执成功', active: true }) } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const component = tree.container.refresh();
  assert.equal(pendingLabel(component), null, '回执成功清 pending');
  assert.equal(toasts(component).length, 0, '成功不弹 toast');
  assert.equal(renameInput(component), null);
  // N1 回归锚点：ack 的 {session} 必须落地——不许只清 pending 等 E11。
  // 注意这里**全程没有发 E11**：行上的新名只能来自回执。
  const row = rowOf(component, 's1');
  assert.match(textOf(row), /回执成功/, 'ack 的 {session} 落到行上（不等 E11）');
  assert.doesNotMatch(textOf(row), /COM3 #1/, '行上不再是旧名');
  assert.equal(row.props['data-sh-rename-state'], undefined);
  assert.equal(walk(row).find((item) => item.props?.['data-sh-rename-state'] === 'pending'), undefined, '虚线已清');
});

test('rename: E11 session.renamed arriving first clears pending', () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: '事件先到' } });
  tree.editor.submit(projection(), '事件先到');
  assert.ok(pendingLabel(tree.container.refresh()));

  tree.events.emit({
    type: E11,
    seq: 1,
    // 事件里带着整条投影：active 仍是那条（本用例把它置成 active 才能看到展开的行）。
    data: { id: 's1', name: '事件先到', session: projection({ name: '事件先到', active: true }) },
  });
  const component = tree.container.refresh();
  assert.equal(pendingLabel(component), null, 'E11 先到也清 pending（§4.5 E11）');
  assert.match(textOf(rowOf(component, 's1')), /事件先到/, 'E11 带的新名落到行上');
  assert.equal(tree.editor.getSnapshot().toasts.length, 0, '事件先到不算失败');
});

test('rename: a failed ack rolls back with the code and message in the toast', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: '会被拒' } });
  renameInput(tree.container.refresh()).props.onKeyDown(keyEvent('Enter'));
  tree.container.refresh();

  connection.resolve(0, {
    ok: false,
    error: { code: 'session/validation-failed', message: '会话正在关闭，不能改名' },
  });
  await Promise.resolve();
  await Promise.resolve();
  const component = tree.container.refresh();
  assert.match(textOf(rowOf(component, 's1')), /COM3 · 115200/, '失败回滚原名');
  const reason = walk(component).find((item) => item.props?.['data-sh-rename-reason'] !== undefined);
  assert.equal(
    reason.props['data-sh-rename-reason'],
    'session/validation-failed · 会话正在关闭，不能改名',
    '原因按 code · message 原文呈现',
  );
});

// ---------------------------------------------------------------------------
// 8. 同名不重复请求（主机侧同名是幂等成功；壳不必为它多发一次）
// ---------------------------------------------------------------------------

test('rename: submitting the same name sends nothing', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: 'COM3 #1' } });
  renameInput(tree.container.refresh()).props.onKeyDown(keyEvent('Enter'));
  const component = tree.container.refresh();
  assert.equal(connection.calls.length, 0, '同名不是写操作');
  assert.equal(renameInput(component), null, '编辑器直接关');
  assert.equal(pendingLabel(component), null);
});

// ---------------------------------------------------------------------------
// 8b. 评审 N3：保存中不许经 ⋯ / F2 再开一个编辑器（三个入口同一判据）
// ---------------------------------------------------------------------------

test('rename: the row menu and F2 cannot reopen the editor while saving', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });

  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: '保存中' } });
  renameInput(tree.container.refresh()).props.onKeyDown(keyEvent('Enter'));
  tree.container.refresh();
  assert.equal(connection.calls.length, 1);
  assert.ok(pendingLabel(tree.container.refresh()), '已进入保存中');

  // 保存中：⋯ 与 F2 都不得让输入框再出现（过去只有双击被挡）。
  const row = rowOf(tree.container.refresh(), 's1');
  const menu = menuOf(tree.container.refresh(), 's1');
  menu.props.onClick({ stopPropagation() {} });
  // U28 N1：⋯ 打开的是行菜单；保存中「重命名」一项是禁用的，点了也不开。
  const renameItem = sessionMenuItemOf(tree.container.refresh(), 's1', 'rename');
  assert.ok(renameItem, '行菜单已打开');
  assert.equal(renameItem.props.disabled, true, '保存中菜单里的「重命名」禁用');
  renameItem.props.onClick({ stopPropagation() {} });
  assert.equal(renameInput(tree.container.refresh()), null, '保存中 ⋯ 不开编辑器');
  row.props.onKeyDown(keyEvent('F2'));
  assert.equal(renameInput(tree.container.refresh()), null, '保存中 F2 不开编辑器');
  assert.equal(labelOf(tree.container.refresh(), 's1').props.onDoubleClick, undefined, '保存中双击也不开');

  // 保存中经 ⋯/F2 之后依然只有那一次请求。
  assert.equal(connection.calls.length, 1, '不叠加请求');
});

test('rename: while editing the row menu and F2 do not open a second editor', () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  const first = renameInput(tree.container.refresh());

  menuOf(tree.container.refresh(), 's1').props.onClick({ stopPropagation() {} });
  // U28 N1：编辑中行菜单的「重命名」同样禁用。
  const renameItem = sessionMenuItemOf(tree.container.refresh(), 's1', 'rename');
  assert.equal(renameItem.props.disabled, true, '编辑中菜单里的「重命名」禁用');
  renameItem.props.onClick({ stopPropagation() {} });
  rowOf(tree.container.refresh(), 's1').props.onKeyDown(keyEvent('F2'));
  const stillOne = walk(tree.container.refresh()).filter((item) => item.props?.['data-sh-rename-input'] !== undefined);
  assert.equal(stillOne.length, 1, '编辑中始终只有一个输入框');
  assert.equal(stillOne[0].props.key, first.props.key, '还是原来那个编辑器，没有被重开');
});

// ---------------------------------------------------------------------------
// 8c. 评审 N4：进入编辑时原值全选（§4.5「输入框全选」）
// ---------------------------------------------------------------------------

test('rename: the inline input is focused and fully selected when it appears', () => {
  // 树的渲染层把输入框的 ref 交给 `selectActiveRenameInput()`；这里用真元素桩验证它真的
  // 调了 focus + select，且只在新编辑器出现时调（不抢用户之后的选区）。
  const focused = [];
  const element = {
    focus() { focused.push('focus'); },
    select() { focused.push('select'); },
  };
  const rendered = renderRenameEditor(render, { sessionId: 's1', draft: '原名', hint: '', key: 'k1' }, {});
  assert.equal(typeof rendered.props.ref, 'function', '输入框必须交出 ref，否则无从全选');
  rendered.props.ref(element);
  assert.equal(selectActiveRenameInput(), true, '挂载后能取到那个输入框');
  assert.deepEqual(focused, ['focus', 'select'], '聚焦 + 全选');
  // 取一次就消费掉：再调不会对着已经消失的节点全选。
  assert.equal(selectActiveRenameInput(), false, '消费后不再重复全选');
});

// ---------------------------------------------------------------------------
// 8d. 评审 N5 / N6：toast 的动作与位置（§9.4），以及失败竖条"点一下即清"
// ---------------------------------------------------------------------------

test('rename: the failure toast carries 重试 / 知道了 and both buttons work', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: '会失败' } });
  renameInput(tree.container.refresh()).props.onKeyDown(keyEvent('Enter'));
  connection.resolve(0, { ok: false, error: { code: 'session/rename-failed', message: '主机拒绝' } });
  await Promise.resolve();
  await Promise.resolve();
  const component = tree.container.refresh();

  const toast = toasts(component)[0];
  assert.equal(toast.props['aria-live'], 'polite', '§9.4 aria-live=polite');
  assert.equal(toast.props.style.width, '420px', '§9.4 宽 ≤ 420');
  assert.match(toast.props.style.boxShadow, /--sh-shadow-3/, '§9.4 --sh-shadow-3');
  const container = walk(component).find((item) => item.props?.className === 'sh-tree-toasts');
  assert.equal(container.props.style.left, '50%', '§9.4 底部居中');
  assert.equal(container.props.style.bottom, '16px');
  assert.equal(container.props.style.zIndex, '40', '§3 层叠 z-toast=40');

  const labels = walk(toast).filter((item) => item.type === 'button').map(textOf);
  assert.deepEqual(labels, [RENAME_TEXT.retry, RENAME_TEXT.dismiss], '两个动作：重试 / 知道了');

  // 「知道了」真的能把 toast 关掉（不是死按钮）。
  const dismiss = walk(toast).find((item) => item.props?.['data-sh-rename-dismiss'] !== undefined);
  dismiss.props.onClick();
  assert.equal(toasts(tree.container.refresh()).length, 0, '知道了关掉 toast');

  // 「重试」重新打开该行的编辑器（失败已回滚，重试 = 再来一次）。
  // 再失败一次拿到新的 toast（上一次已经被「知道了」关掉了）。
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: '再失败' } });
  renameInput(tree.container.refresh()).props.onKeyDown(keyEvent('Enter'));
  connection.resolve(1, { ok: false, error: { code: 'session/rename-failed', message: '主机拒绝' } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const reopened = tree.container.refresh();
  const retry = walk(toasts(reopened)[0]).find((item) => item.props?.['data-sh-rename-retry'] !== undefined);
  assert.equal(retry.props['data-sh-rename-retry'], 's1');
  retry.props.onClick();
  const afterRetry = tree.container.refresh();
  assert.ok(renameInput(afterRetry), '重试重新打开输入框');
  assert.equal(renameInput(afterRetry).props.value, 'COM3 #1', '重试时草稿是当前（已回滚的）原名');
  assert.equal(toasts(afterRetry).length, 0, '重试后 toast 收起');
});

test('rename: clicking the row clears the failure danger bar', async () => {
  const connection = deferredConnection();
  const tree = mountTree({ rpc: connection.rpc,  sessions: visible([projection()]) });
  labelOf(tree.container.refresh(), 's1').props.onDoubleClick({});
  renameInput(tree.container.refresh()).props.onInput({ target: { value: '会失败' } });
  renameInput(tree.container.refresh()).props.onKeyDown(keyEvent('Enter'));
  connection.resolve(0, { ok: false, error: { code: 'session/rename-failed', message: 'x' } });
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(rowOf(tree.container.refresh(), 's1').props.style.boxShadow.includes('--sh-danger'), '失败后有 danger 竖条');

  // 点一下行 = 用户下一次操作，竖条保留到这里为止（§9.4）。
  rowOf(tree.container.refresh(), 's1').props.onClick();
  const cleared = rowOf(tree.container.refresh(), 's1');
  assert.doesNotMatch(JSON.stringify(cleared.props.style ?? {}), /--sh-danger/, '点击后 danger 竖条清除');
  assert.equal(tree.editor.getSnapshot().failed.s1, undefined, '编辑器里也不再记这条失败');
});

// ---------------------------------------------------------------------------
// 9. 显示层与编辑器：纯函数各一例（不靠 DOM）
// ---------------------------------------------------------------------------

test('rename: display prefers the host name once the projection already has it', () => {
  const entry = projection({ name: '旧名' });
  assert.deepEqual(renameDisplayOf(entry, null), { name: '旧名', pending: false, failed: false });
  assert.deepEqual(renameDisplayOf(entry, { pending: true, name: '新名' }), { name: '新名', pending: true, failed: false });
  // 投影已经是目标名：显示主机那份，且不再画虚线。
  assert.deepEqual(
    renameDisplayOf(projection({ name: '新名' }), { pending: true, name: '新名' }),
    { name: '新名', pending: false, failed: false },
  );
  assert.deepEqual(renameDisplayOf(entry, { failed: true }), { name: '旧名', pending: false, failed: true });
});

test('rename: the editor renders an input the row can switch to', () => {
  const tree = buildSessionTree(visible([projection()]));
  const snapshot = {
    editing: { sessionId: 's1', draft: '草稿', hint: '名称不能为空', key: 'k1' },
    pending: {},
    failed: { s1: { reason: 'x · y' } },
    toasts: [{ id: 't1', text: RENAME_TEXT.failed, reason: 'x · y', failed: true, sessionId: 's1' }],
  };
  const rendered = renderSessionTree(render, tree, { onRename: () => {}, rename: snapshot, renameActions: {} });
  const input = renameInput(rendered);
  assert.ok(input, '编辑中行里是输入框');
  assert.equal(input.props.value, '草稿');
  assert.ok(walk(rendered).some((item) => textOf(item) === RENAME_TEXT.emptyHint), '行内提示');
  assert.equal(toasts(rendered).length, 1, 'toast 画在树根上');
  assert.ok(rowOf(rendered, 's1').props.style.boxShadow, '失败行带 danger 左竖条');

  const editor = renderRenameEditor(render, snapshot.editing, {});
  assert.equal(editor.type, 'input');
  assert.equal(editor.props.style.width, '240px');
  assert.equal(editor.props.style.height, '22px');
});
