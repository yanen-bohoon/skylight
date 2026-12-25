// U36 返工第 1 轮：真窗口缺陷 B4 / B5 / B8 / B10 与 B3 模型层的回归。
//
// 这些缺陷有一个共同点：jsdom/Node 的替身不检查浏览器才检查的东西（定时器 `this`、
// fixed 的包含块、计算后的圆角），所以只靠截图无法防止它们回来。
// 已退役 Electron 壳相关的真挂载层用例随 shell/ 一并删除。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createNewSessionController, renderNewSessionSheet } from '../client-src/ui/new-session.js';
import { createRenameEditor } from '../client-src/ui/rename.js';
import { createShellWiring } from '../client-src/ui/shell-wiring.js';
import { createShutdownController, cutListOf, renderShutdownSheet } from '../client-src/ui/shutdown.js';
import { renderUncatPruneSheet } from '../client-src/ui/uncat-prune.js';
import { dotClassForState } from '../client-src/ui/log-view.js';

const ROOT = new URL('..', import.meta.url);
const read = (file) => readFileSync(new URL(file, ROOT), 'utf8');
const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
/** 与 `renderShutdownSheet` 自带的兜底 `h` 同形（children 摊平）。 */
const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } });
const textOf = (node) => {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.props?.children ?? []).map(textOf).join('');
};
const findNode = (node, predicate) => {
  if (node === null || node === undefined || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, predicate);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  return findNode(node.props?.children ?? [], predicate);
};

// ---------------------------------------------------------------------------
// B4 / B5：定时器必须经闭包调用（detached `setTimeout` 在浏览器里抛 Illegal invocation）
// ---------------------------------------------------------------------------

/**
 * 浏览器口径的全局定时器：`this` 既不是 `undefined` 也不是 `globalThis` 就抛。
 *
 * V8 的普通全局函数允许 `this === undefined`（模块里的裸调用就是它）；浏览器对
 * `window.setTimeout` 这种 WebIDL 操作要求 `this` 是 window，把它存进对象再
 * `obj.set(...)` 调时 `this` 成了 obj → `Illegal invocation`。B4/B5 就是这个形状。
 */
function guardGlobalSetTimeout() {
  const original = globalThis.setTimeout;
  const calls = [];
  globalThis.setTimeout = function guardedSetTimeout(callback, ms, ...rest) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError('Illegal invocation');
    }
    calls.push(ms);
    return original.call(globalThis, callback, ms, ...rest);
  };
  return {
    calls,
    restore() {
      globalThis.setTimeout = original;
    },
  };
}

const okSeam = () => ({ rpc: async () => ({ ok: true, value: { session: { id: 's1', name: '新名' } } }) });

test('B4: new-session 的默认定时器是闭包调用（15s 提示真的挂得上）', async () => {
  const controller = createNewSessionController(okSeam());
  controller.open({ tree: [] });
  controller.setType('serial');
  controller.setField('path', 'COM4');
  const guard = guardGlobalSetTimeout();
  try {
    await controller.submit({ ports: [{ path: 'COM4' }] });
  } finally {
    guard.restore();
  }
  assert.ok(guard.calls.includes(15_000), `提交必须挂上 15s 提示，实际排了 ${JSON.stringify(guard.calls)}`);
  controller.dispose();
});

test('B4: rename 的默认定时器是闭包调用（3s 超时真的挂得上）', async () => {
  const editor = createRenameEditor(okSeam());
  editor.begin('s1', '旧名');
  const guard = guardGlobalSetTimeout();
  try {
    await editor.submit({ id: 's1', name: '旧名' }, '新名');
  } finally {
    guard.restore();
  }
  assert.ok(guard.calls.includes(3_000), `提交必须挂上 3s 超时，实际排了 ${JSON.stringify(guard.calls)}`);
  editor.dispose();
});

test('B5: shell-wiring 的默认退避定时器是闭包调用（重连不会停在第一跳）', async () => {
  const listeners = new Map();
  const socket = {
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener() {},
    close() {},
  };
  const wiring = createShellWiring({
    connectionSeam: { events: () => ({ socket, close() {} }) },
    reconnectDelayMs: 1_000,
  });
  wiring.connect();
  const guard = guardGlobalSetTimeout();
  try {
    for (const listener of [...(listeners.get('close') ?? [])]) listener({ code: 1006 });
  } finally {
    guard.restore();
  }
  assert.ok(guard.calls.includes(1_000), `断线必须排上第一次退避，实际排了 ${JSON.stringify(guard.calls)}`);
  wiring.dispose();
});

// ---------------------------------------------------------------------------
// B8：弹层圆角（0041 起 28 / radius-panel）与 elevation
// ---------------------------------------------------------------------------

test('B8: 所有弹层卡片用令牌圆角，P3/P6/P7/P12 用 radius-panel + elevation-prominent', () => {
  for (const [file, label] of [
    ['client-src/ui/shutdown.js', 'P6/P12'],
    ['client-src/ui/uncat-prune.js', 'P7'],
    ['client-src/ui/rename.js', 'P4 浮层'],
    ['client-src/ui/new-session.js', 'P3'],
  ]) {
    const source = read(file);
    assert.ok(!/borderRadius: '10px'/.test(source), `${label} 不许再写死 10px 的卡片圆角`);
  }
  for (const file of ['client-src/ui/shutdown.js', 'client-src/ui/uncat-prune.js', 'client-src/ui/new-session.js']) {
    const source = read(file);
    assert.match(source, /borderRadius: 'var\(--sh-radius-panel\)'/, `${file} 的卡片圆角必须取 --sh-radius-panel`);
    assert.match(source, /boxShadow: 'var\(--sh-elevation-prominent\)'/, `${file} 的卡片高度必须取 --sh-elevation-prominent`);
  }
  // P4 重命名卡片不在 0041 的 28px 口径里，仍取既有的 16px 令牌。
  assert.match(read('client-src/ui/rename.js'), /borderRadius: 'var\(--sh-radius-5\)'/, 'P4 重命名卡片保持 --sh-radius-5');
  // 外框由 elevation 的 0.5px 描边承担（与面板 .dsl-sheet 同款），不再自写 1px/0.5px border。
  assert.ok(read('client-src/ui/shutdown.js').includes("border: '0'"), 'P6/P12 卡片不再自写边框');
  assert.ok(read('client-src/ui/uncat-prune.js').includes("border: '0'"), 'P7 卡片不再自写边框');
});

test('B8: 渲染出来的 P6 卡片圆角就是 --sh-radius-panel', () => {
  const controller = createShutdownController({ rpc: async () => ({ ok: true, value: {} }) });
  controller.open({ sessions: [], hostState: 'running' });
  const sheet = renderShutdownSheet(controller.getSnapshot(), { h, actions: {} });
  const card = findNode(sheet, (node) => node.props?.className === 'sh-dialog');
  assert.ok(card, 'P6 卡片存在');
  assert.equal(card.props.style.borderRadius, 'var(--sh-radius-panel)');
  assert.equal(card.props.style.border, '0');
  assert.equal(card.props.style.boxShadow, 'var(--sh-elevation-prominent)');
  controller.dispose();
});

// ---------------------------------------------------------------------------
// B3：启动失败的码与消息必须到 P12

test('B3 模型层：startFailed 写进 P12 的标题与 code · message，且不请求关窗', () => {
  const controller = createShutdownController({ rpc: async () => ({ ok: true, value: {} }) });
  controller.startFailed({ code: 'host/start-failed', message: 'boot: cannot bind COM3' });
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.phase, 'stopped');
  assert.equal(snapshot.startFailed, true);
  assert.equal(controller.closeRequest(), null, '启动失败留着窗口画 P12，不许顺手关掉');
  const sheet = renderShutdownSheet(snapshot, { h, actions: {} });
  const title = findNode(sheet, (node) => node.props?.['data-sh-p12-title'] === 'true');
  const code = findNode(sheet, (node) => node.props?.['data-sh-p12-code'] === 'true');
  assert.equal(code.props['data-sh-p12-code'], 'true');
  assert.equal(textOf(code), 'host/start-failed · boot: cannot bind COM3');
  assert.equal(textOf(title), '主机启动失败');
  assert.equal(sheet.props['data-sh-p12-start-failed'], 'true');
  controller.dispose();
});

// ---------------------------------------------------------------------------
// B10：历史 / 归档的「未分类」分组
// ---------------------------------------------------------------------------

test('B10: 项目作用域下历史投影仍给出未分类桶（与树同口径），其它项目仍被隔离', async () => {
  const { SerialLogModel } = await import('../client-src/model/serial-log-model.js');
  const history = [
    { key: 'h1', transport: 'serial', projectKey: 'dsh-io-workbench', name: 'a', path: 'COM3', baudRate: 115200, archivedAt: 1, lines: [{ text: 'x' }] },
    { key: 'h3', transport: 'serial', projectKey: '', name: 'b', path: 'COM5', baudRate: 115200, archivedAt: 1, lines: [{ text: 'y' }] },
    { key: 'h9', transport: 'serial', projectKey: 'm2m-web-agent', name: 'c', path: 'COM7', baudRate: 115200, archivedAt: 1, lines: [{ text: 'z' }] },
  ];
  const storage = {
    getItem: (key) => (key === 'dsh.serial-log.session-history.v1' ? JSON.stringify(history) : null),
    setItem: () => {},
  };
  const model = new SerialLogModel({
    portModel: { subscribe: () => () => {}, getSnapshot: () => ({ ports: [], status: 'ready', error: null }) },
    transport: { rpc: async () => ({ ok: true, value: {} }), events: () => ({ socket: null, close() {} }), stream: () => ({ socket: null, close() {} }) },
    openSession: async () => ({ ok: false, error: { code: 'test/not-open' } }),
    closeSession: async () => ({ ok: true, value: {} }),
    listSessions: async () => ({ ok: true, value: { projectKey: 'dsh-io-workbench', sessions: [] } }),
    listLogSessions: async () => ({ ok: true, value: { sessions: [] } }),
    historyStore: new (await import('../client-src/model/serial-log-history-store.js')).SerialLogHistoryStore(storage),
    deviceStore: new (await import('../client-src/model/serial-log-device-store.js')).SerialLogDeviceStore(null),
    deletedLedger: null,
    settingsStore: new (await import('../client-src/model/serial-log-settings-store.js')).SerialLogSettingsStore(null),
  });
  await model.refreshSessions();
  model.openHistoryBrowser();
  const groups = model.historyGroups();
  const uncategorized = groups.find((group) => group.key === 'uncategorized');
  assert.deepEqual(uncategorized.entries.map((entry) => entry.key), ['h3'], '未分类桶必须出现在历史分组里');
  const com = groups.find((group) => group.key === 'com');
  assert.deepEqual(com.entries.map((entry) => entry.key), ['h1'], '其它项目（m2m-web-agent）仍被隔离');
  model.dispose();
});
