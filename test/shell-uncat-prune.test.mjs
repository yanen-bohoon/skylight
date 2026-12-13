// U30 P7 未分类清理（清空日志与归档）的壳侧验收。
//
// 这份用例守的是**契约与交互**（拆分卡 U30 的验收行 + UI §4.8 / §9.2）：
// - dryRun 统计与执行共用 `logs.prune`：统计带 `{projectKey:'uncategorized', dryRun:true}`，
//   执行的 wire body **只有** `{projectKey:'uncategorized'}`（v4-D：没有任何路径能清全部项目）；
// - 点 [清空] 后计数与归档列表本地先归零（§9.2「清空未分类」），正文仍用统计值；
// - 失败回执 → 计数与归档列表恢复 + danger 错误条 + toast「清空失败」；
// - 部分失败（S.err.purgePartial）→ 保留成功部分，错误条列出失败目录数；
// - 10s 无回执 → 恢复信号把计数与列表放回去，迟到的回执不许再把界面拽回「已清空」；
// - 统计为 0 → 「没有可清理的内容」+ [清空] 禁用；清理中单飞。
//
// 与 `shell-close.test.mjs` 同一套假件：能重画的假 React、记监听器的假 socket、
// 由用例回话的假 rpc、注入的假时钟——10s / 4s 绝不真等。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_NAMES } from '../host/protocol.js';
import { createSessionTreeView } from '../client-src/ui/tree.js';
import {
  UNCAT_PRUNE_ACTION,
  UNCAT_PRUNE_TEXT,
  UNCAT_PRUNE_TIMEOUT_MS,
  createUncatPruneController,
} from '../client-src/ui/uncat-prune.js';

/** 动作名只许住在 `host/protocol.js`（G4）：按族内后缀挑，不抄字面量。 */
const LOGS_PRUNE = ACTION_NAMES.LOGS.find((name) => name.endsWith('.prune'));
const UNCATEGORIZED = 'uncategorized';

function projection(overrides = {}) {
  return {
    id: 's1',
    sessionType: 'serial',
    kind: 'native',
    name: 'COM3 #1',
    project: '',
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

// ---------------------------------------------------------------------------
// 假时钟 / 假连接 / 假 React / 假事件面（与 shell-close.test.mjs 同一套）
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

function createFakeReact() {
  const state = [];
  let index = 0;
  let dirty = false;
  let mounted = false;
  const effects = [];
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
    reset() { index = 0; },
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

const uncatMenuButtonOf = (node) => walk(node)
  .find((item) => item.props?.['data-sh-tree-menu'] === 'p:uncategorized') ?? null;
const uncatMenuOf = (node) => walk(node).find((item) => item.props?.['data-sh-uncat-menu'] === 'true') ?? null;
const sheetOf = (node) => walk(node).find((item) => item.props?.['data-sh-uncat-prune'] !== undefined) ?? null;
const overlayOf = (node) => walk(node).find((item) => item.props?.['data-sh-uncat-prune-overlay'] === 'true') ?? null;
const confirmButtonOf = (node) => walk(node).find((item) => item.props?.['data-sh-uncat-confirm'] === 'true') ?? null;
const toastsOf = (node) => walk(node).filter((item) => item.props?.['data-sh-uncat-toast'] !== undefined);
const errorBarOf = (node) => walk(node).find((item) => item.props?.['data-sh-uncat-error'] !== undefined) ?? null;

/**
 * 把树挂起来：未分类清理控制器带注入的假时钟（10s 恢复信号与 4s toast 都在毫秒内走到），
 * 会话落在未分类分支（`project: ''`），⋯ 菜单与 P7 弹层都能真的点。
 */
function mountUncatTree({ rpc, sessions }) {
  const clock = fakeClock();
  const events = fakeEvents();
  const seam = { rpc, events: () => events.connection };
  const controller = createUncatPruneController(seam, { now: clock.now, timers: clock.timers });
  const fake = createFakeReact();
  const View = createSessionTreeView({ React: fake.React, render, uncatPrune: controller });
  const props = { connectionSeam: seam };

  const renderTree = () => {
    fake.reset();
    const component = View(props);
    fake.flush();
    return component;
  };

  let tree = renderTree();
  events.emit({ type: 'sessions.reset', seq: 0, data: { sessions, projectKey: null, head: 0 } });
  tree = renderTree();

  const container = {
    get node() { return tree; },
    refresh() { tree = renderTree(); return tree; },
  };
  return { controller, clock, events, container, render: renderTree };
}

/** ⋯ → 「清空日志与归档」→ 等 dryRun 统计回来：弹层处于 ready。 */
async function openReadySheet(tree, connection, stats) {
  uncatMenuButtonOf(tree.container.refresh()).props.onClick({ stopPropagation() {} });
  const menu = uncatMenuOf(tree.container.refresh());
  assert.ok(menu, '⋯ 之后菜单出现');
  walk(menu).find((item) => item.props?.['data-sh-uncat-menu-item'] === 'prune').props.onClick();
  connection.resolve(0, { ok: true, value: stats });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  return tree.container.refresh();
}

const clickConfirm = (node) => {
  const button = confirmButtonOf(node);
  assert.ok(button, '必须有 [清空]');
  button.props.onClick();
};

// ---------------------------------------------------------------------------
// 1. 验收：请求只带 projectKey uncategorized（dryRun 统计 + 执行两条 wire body）
// ---------------------------------------------------------------------------

test('prune: the request carries projectKey uncategorized from the tree context', async () => {
  assert.equal(UNCAT_PRUNE_ACTION, LOGS_PRUNE, '动作名必须就是冻结表里那一个（G4）');
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  // ⋯ → 菜单 → 「清空日志与归档」：先发 dryRun 统计。
  const sheet = await openReadySheet(tree, connection, { deleted: 2, freedBytes: 2048 });
  assert.equal(connection.calls.length, 1, '开弹层只发一次统计');
  assert.equal(connection.calls[0].action, LOGS_PRUNE);
  assert.deepEqual(connection.calls[0].params, { projectKey: UNCATEGORIZED, dryRun: true });

  // 弹层正文用统计值（N 与 X 都来自 dryRun，不猜）。
  const opened = sheetOf(tree.container.refresh());
  assert.ok(opened, '统计回来后弹层在');
  assert.equal(opened.props['data-sh-uncat-prune'], 'ready');
  assert.match(textOf(opened), /将删除 2 个会话的日志与会话归档（共 2\.0 KB）。树里的会话行不会因此关闭。/);

  // [清空]：执行的 wire body **只有** projectKey——多一个参数就是拼接了令牌（v4-D）。
  clickConfirm(tree.container.refresh());
  assert.equal(connection.calls.length, 2);
  assert.equal(connection.calls[1].action, LOGS_PRUNE);
  assert.deepEqual(Object.keys(connection.calls[1].params).sort(), ['projectKey']);
  assert.deepEqual(connection.calls[1].params, { projectKey: UNCATEGORIZED });
});

// ---------------------------------------------------------------------------
// 2. 验收：失败 → 计数与归档列表恢复
// ---------------------------------------------------------------------------

test('prune: counters and archive list restore on failure', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  await openReadySheet(tree, connection, { deleted: 3, freedBytes: 4096 });
  let snapshot = tree.controller.getSnapshot();
  assert.deepEqual(snapshot.counters, { sessions: 3, bytes: 4096 }, '统计落地后的计数');
  assert.equal(snapshot.archiveCleared, false);

  // 点 [清空]：乐观先行——计数与归档列表本地归零（§9.2），正文仍用统计值。
  clickConfirm(tree.container.refresh());
  snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.zeroed, true, '清理中计数已归零');
  assert.deepEqual(snapshot.counters, { sessions: 0, bytes: 0 });
  assert.equal(snapshot.archiveCleared, true, '归档列表本地清空');
  const pruningSheet = sheetOf(tree.container.refresh());
  assert.equal(pruningSheet.props['data-sh-uncat-prune'], 'pruning');
  assert.match(textOf(pruningSheet), /将删除 3 个会话的日志与会话归档/, '正文不改口');

  // 失败回执：计数与列表恢复 + danger 错误条 + toast「清空失败」。
  connection.resolve(1, { ok: false, error: { code: 'logs/prune-failed', message: '磁盘只读' } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.status, 'failed');
  assert.equal(snapshot.zeroed, false, '失败回滚乐观面');
  assert.deepEqual(snapshot.counters, { sessions: 3, bytes: 4096 }, '计数恢复');
  assert.equal(snapshot.archiveCleared, false, '归档列表恢复');

  let component = tree.container.refresh();
  const errorBar = errorBarOf(component);
  assert.ok(errorBar, '必须有 danger 错误条');
  assert.equal(errorBar.props['data-sh-uncat-error'], 'failed');
  assert.match(textOf(errorBar), /清空失败/);
  assert.match(textOf(errorBar), /logs\/prune-failed · 磁盘只读/);
  const toasts = toastsOf(component);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].props['data-sh-uncat-toast-text'], UNCAT_PRUNE_TEXT.failed, 'toast「清空失败」');

  // 错误条里的 [重试] 真的再清一次（fresh round，不是被吞）。
  const retry = walk(errorBar).find((item) => item.props?.['data-sh-uncat-retry'] === 'prune');
  retry.props.onClick();
  await Promise.resolve();
  assert.equal(connection.calls.length, 3, '重试又发一次 logs.prune');
  assert.deepEqual(connection.calls[2].params, { projectKey: UNCATEGORIZED });
  connection.resolve(2, { ok: true, value: { deleted: 3, errors: [] } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  component = tree.container.refresh();
  assert.equal(sheetOf(component), null, '重试成功关弹层');
  assert.equal(toastsOf(component).map((item) => item.props['data-sh-uncat-toast-text']).includes(UNCAT_PRUNE_TEXT.successToast), true);
});

// ---------------------------------------------------------------------------
// 3. 验收：部分失败 → 错误条列出失败目录数
// ---------------------------------------------------------------------------

test('prune: partial failure shows the failed directory count', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  await openReadySheet(tree, connection, { deleted: 4, freedBytes: 8192 });
  clickConfirm(tree.container.refresh());

  // S.err.purgePartial：成功删掉的不回滚，错误条列出失败目录数。
  connection.resolve(1, {
    ok: true,
    value: {
      deleted: 4,
      errors: [
        { directoryName: 's9', message: 'EBUSY' },
        { directoryName: 's10', message: 'EPERM' },
      ],
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.status, 'partial');
  assert.equal(snapshot.done, 4);
  assert.equal(snapshot.failedDirs, 2);
  assert.equal(snapshot.zeroed, true, '成功部分保留，不回滚');

  const component = tree.container.refresh();
  const errorBar = errorBarOf(component);
  assert.ok(errorBar, '部分失败也要有错误条');
  assert.equal(errorBar.props['data-sh-uncat-error'], 'partial');
  assert.equal(textOf(walk(errorBar).find((item) => item.type === 'span')), UNCAT_PRUNE_TEXT.partial(4, 2), '文案「已清空 4 个，2 个目录失败」');
  const toasts = toastsOf(component);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].props['data-sh-uncat-toast-text'], UNCAT_PRUNE_TEXT.partial(4, 2));
});

// ---------------------------------------------------------------------------
// 4. 统计为 0：「没有可清理的内容」+ [清空] 禁用
// ---------------------------------------------------------------------------

test('prune: an empty dryRun result shows 没有可清理的内容 and disables 清空', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  uncatMenuButtonOf(tree.container.refresh()).props.onClick({ stopPropagation() {} });
  walk(uncatMenuOf(tree.container.refresh()))
    .find((item) => item.props?.['data-sh-uncat-menu-item'] === 'prune').props.onClick();
  connection.resolve(0, { ok: true, value: { deleted: 0, freedBytes: 0 } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const sheet = sheetOf(tree.container.refresh());
  assert.ok(sheet, '弹层仍要打开（空态也是答案）');
  assert.equal(sheet.props['data-sh-uncat-prune'], 'empty');
  assert.equal(textOf(walk(sheet).find((item) => item.props?.['data-sh-uncat-body'] !== undefined)), UNCAT_PRUNE_TEXT.empty);
  const confirm = confirmButtonOf(tree.container.refresh());
  assert.equal(confirm.props.disabled, true, '没有可清理的内容时 [清空] 禁用');
  confirm.props.onClick();
  assert.equal(connection.calls.length, 1, '禁用的 [清空] 不发执行请求');
});

// ---------------------------------------------------------------------------
// 5. 清理中：单飞 + [清空] 禁用 + 「正在清空…」
// ---------------------------------------------------------------------------

test('prune: while pruning a second confirm is disabled and sends nothing', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  await openReadySheet(tree, connection, { deleted: 1, freedBytes: 128 });
  clickConfirm(tree.container.refresh());
  assert.equal(connection.calls.length, 2);

  let component = tree.container.refresh();
  const confirm = confirmButtonOf(component);
  assert.equal(confirm.props.disabled, true, '清理中 [清空] 禁用');
  assert.equal(textOf(confirm), UNCAT_PRUNE_TEXT.pruning, '按钮文案「正在清空…」');
  confirm.props.onClick();
  assert.equal(connection.calls.length, 2, '禁用按钮点了也不叠加请求');

  // 绕开按钮直接再调控制器：引擎单飞同步拒绝。
  const second = tree.controller.prune();
  assert.equal(connection.calls.length, 2, '单飞挡住第二次');
  await second;
});

// ---------------------------------------------------------------------------
// 6. 成功：关弹层 + 计数保持归零 + toast「已清空未分类」
// ---------------------------------------------------------------------------

test('prune: success closes the sheet, keeps the counters zero and toasts 已清空未分类', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  await openReadySheet(tree, connection, { deleted: 2, freedBytes: 2048 });
  clickConfirm(tree.container.refresh());
  connection.resolve(1, { ok: true, value: { deleted: 2, errors: [] } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.open, false, '成功关弹层');
  assert.equal(snapshot.status, 'idle');
  assert.equal(snapshot.zeroed, true, '计数保持归零（真值）');
  assert.deepEqual(snapshot.counters, { sessions: 0, bytes: 0 });

  const component = tree.container.refresh();
  assert.equal(overlayOf(component), null, '遮罩消失');
  const toasts = toastsOf(component);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].props['data-sh-uncat-toast-text'], UNCAT_PRUNE_TEXT.successToast);
  // 树里的会话行不动（G7：清理绝不关运行中的会话）。
  assert.ok(walk(component).find((item) => item.props?.['data-sh-tree-row'] === 's:s1'), '会话行保留');
});

// ---------------------------------------------------------------------------
// 6b. U30 N6 补测：E15 `logs.pruned` 先到（无回执）也收尾；迟到回执幂等
// ---------------------------------------------------------------------------

test('prune: E15 logs.pruned arriving first settles the round and the late ack is idempotent', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  await openReadySheet(tree, connection, { deleted: 2, freedBytes: 2048 });
  clickConfirm(tree.container.refresh());
  assert.equal(tree.controller.getSnapshot().status, 'pruning');

  // 回执还没到，主机先推 E15：弹层关、计数保持归零、toast「已清空未分类」。
  tree.events.emit({
    type: 'logs.pruned',
    seq: 2,
    data: { projectKey: UNCATEGORIZED, deleted: 2, evicted: 0, freedBytes: 2048, errors: [], failed: 0 },
  });
  let snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.open, false, 'E15 先到关弹层');
  assert.equal(snapshot.status, 'idle');
  assert.equal(snapshot.zeroed, true, '计数保持归零（真值）');
  assert.deepEqual(snapshot.counters, { sessions: 0, bytes: 0 });
  let toasts = toastsOf(tree.container.refresh());
  assert.equal(toasts.map((item) => item.props['data-sh-uncat-toast-text']).includes(UNCAT_PRUNE_TEXT.successToast), true);

  // 迟到的成功回执：幂等覆盖，不再弹第二次、不改变界面。
  connection.resolve(1, { ok: true, value: { deleted: 2, errors: [] } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.status, 'idle', '迟到回执幂等覆盖');
  assert.equal(snapshot.zeroed, true);
  toasts = toastsOf(tree.container.refresh());
  assert.equal(toasts.filter((item) => item.props['data-sh-uncat-toast-text'] === UNCAT_PRUNE_TEXT.successToast).length, 1, '成功 toast 只有一份');
});

// ---------------------------------------------------------------------------
// 6c. U30 N6 补测：E15 带 errors → 部分失败（failedDirs = errors.length）
// ---------------------------------------------------------------------------

test('prune: E15 with errors settles as partial with the failed directory count', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  await openReadySheet(tree, connection, { deleted: 3, freedBytes: 3072 });
  clickConfirm(tree.container.refresh());

  tree.events.emit({
    type: 'logs.pruned',
    seq: 2,
    data: {
      projectKey: UNCATEGORIZED,
      deleted: 3,
      evicted: 0,
      freedBytes: 3072,
      errors: [{ directoryName: 's8', message: 'EBUSY' }],
      failed: 1,
    },
  });
  const snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.status, 'partial');
  assert.equal(snapshot.done, 3);
  assert.equal(snapshot.failedDirs, 1, 'failedDirs = errors.length（§4.5 E15）');
  assert.equal(snapshot.zeroed, true, '成功部分保留');
  const component = tree.container.refresh();
  const errorBar = errorBarOf(component);
  assert.equal(errorBar.props['data-sh-uncat-error'], 'partial');
  assert.equal(textOf(walk(errorBar).find((item) => item.type === 'span')), UNCAT_PRUNE_TEXT.partial(3, 1));
});

// ---------------------------------------------------------------------------
// 6d. U30 N2：统计失败正文只显示「统计失败」，不落回「将删除 0 个会话…」
// ---------------------------------------------------------------------------

test('prune: a stats error shows only 统计失败 not 将删除 0 个会话', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  uncatMenuButtonOf(tree.container.refresh()).props.onClick({ stopPropagation() {} });
  walk(uncatMenuOf(tree.container.refresh()))
    .find((item) => item.props?.['data-sh-uncat-menu-item'] === 'prune').props.onClick();
  connection.resolve(0, { ok: false, error: { code: 'logs/stats-failed', message: '读盘失败' } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const sheet = sheetOf(tree.container.refresh());
  assert.ok(sheet, '统计失败弹层仍开着');
  assert.equal(sheet.props['data-sh-uncat-prune'], 'stats-error');
  const body = walk(sheet).find((item) => item.props?.['data-sh-uncat-body'] !== undefined);
  assert.equal(textOf(body), UNCAT_PRUNE_TEXT.statsError, '正文只有「统计失败」');
  assert.doesNotMatch(textOf(body), /将删除 0 个会话/, '不许落回零计数删除句');
  // 错误条带原因 + [重试] 重读统计。
  const errorBar = errorBarOf(tree.container.refresh());
  assert.equal(errorBar.props['data-sh-uncat-error'], 'stats');
  assert.match(textOf(errorBar), /读盘失败/);
  walk(errorBar).find((item) => item.props?.['data-sh-uncat-retry'] === 'stats').props.onClick();
  assert.equal(connection.calls.length, 2, '重试重读 dryRun 统计');
});

// ---------------------------------------------------------------------------
// 6e. U30 N4：清理中点遮罩不关弹层（与 [取消] 禁用同口径）
// ---------------------------------------------------------------------------

test('prune: clicking the overlay while pruning does not close the sheet', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  await openReadySheet(tree, connection, { deleted: 2, freedBytes: 2048 });
  clickConfirm(tree.container.refresh());
  const overlay = overlayOf(tree.container.refresh());
  assert.ok(overlay, '遮罩在');
  overlay.props.onClick();
  assert.equal(tree.controller.getSnapshot().open, true, '清理中点遮罩不关弹层');

  // 回执照常结算：E15 到达才关。
  tree.events.emit({
    type: 'logs.pruned',
    seq: 2,
    data: { projectKey: UNCATEGORIZED, deleted: 2, evicted: 0, freedBytes: 2048, errors: [], failed: 0 },
  });
  assert.equal(tree.controller.getSnapshot().open, false, 'E15 正常收尾关弹层');
});

// ---------------------------------------------------------------------------
// 7. 10s 无回执：恢复计数与列表，迟到的回执不许再改界面
// ---------------------------------------------------------------------------

test('prune: after 10s without an ack the counters restore and a late ack is ignored', async () => {
  const connection = deferredConnection();
  const tree = mountUncatTree({ rpc: connection.rpc, sessions: [projection()] });

  await openReadySheet(tree, connection, { deleted: 5, freedBytes: 5120 });
  clickConfirm(tree.container.refresh());
  let snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.zeroed, true);

  // 差 1ms 也不许提前恢复。
  tree.clock.advance(UNCAT_PRUNE_TIMEOUT_MS - 1);
  snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.zeroed, true, '不到 10s 计数不许动');

  // 10s 到点：恢复信号把计数与列表放回去 + toast「清空失败」。
  tree.clock.advance(1);
  snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.zeroed, false, '10s 恢复乐观面');
  assert.deepEqual(snapshot.counters, { sessions: 5, bytes: 5120 });
  assert.equal(snapshot.archiveCleared, false);
  const component = tree.container.refresh();
  assert.equal(toastsOf(component).map((item) => item.props['data-sh-uncat-toast-text']).includes(UNCAT_PRUNE_TEXT.failed), true);

  // 迟到的成功回执：不许再把界面拽回「已清空」。
  connection.resolve(1, { ok: true, value: { deleted: 5, errors: [] } });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  snapshot = tree.controller.getSnapshot();
  assert.equal(snapshot.zeroed, false, '迟到的回执被忽略');
  assert.deepEqual(snapshot.counters, { sessions: 5, bytes: 5120 });
  const after = toastsOf(tree.container.refresh()).map((item) => item.props['data-sh-uncat-toast-text']);
  assert.equal(after.includes(UNCAT_PRUNE_TEXT.successToast), false, '迟到成功不再弹「已清空未分类」');
});
