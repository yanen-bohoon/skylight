// U36 返工第 1 轮：真窗口缺陷 B3 / B7 / B8 / B9 / B10 / B11 的回归。
//
// 这些缺陷有一个共同点：jsdom/Node 的替身不检查浏览器才检查的东西（定时器 `this`、
// fixed 的包含块、计算后的圆角），所以只靠截图无法防止它们回来。这里分三层守住：
//   - 静态/渲染层：圆角令牌、定时器闭包、历史「未分类」投影；
//   - 模型层：P12 启动失败态的码与消息；
//   - 真挂载层：jsdom + 真 React UMD + 真 `shell/host.mjs` + 真 `client.js`，点树行切
//     pane、设备区渲染、启动失败通道到 P12——只有这一层能证明接线真的存在。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { RESET_EVENT_NAME } from '../host/protocol.js';
import { createNewSessionController } from '../client-src/ui/new-session.js';
import { createRenameEditor } from '../client-src/ui/rename.js';
import { createShellWiring } from '../client-src/ui/shell-wiring.js';
import { createShutdownController, renderShutdownSheet } from '../client-src/ui/shutdown.js';
import { deliverHostFailure, HOST_FAILED_CHANNEL } from '../shell/main.mjs';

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
// B8：弹层圆角 16 / 外框 .5px
// ---------------------------------------------------------------------------

test('B8: 所有弹层卡片用 --sh-radius-5（16）而不是 10px / 8px 字面量', () => {
  for (const [file, label] of [
    ['client-src/ui/shutdown.js', 'P6/P12'],
    ['client-src/ui/uncat-prune.js', 'P7'],
    ['client-src/ui/rename.js', 'P4 浮层'],
    ['client-src/ui/new-session.js', 'P3'],
  ]) {
    const source = read(file);
    assert.ok(!/borderRadius: '10px'/.test(source), `${label} 不许再写死 10px 的卡片圆角`);
  }
  for (const file of ['client-src/ui/shutdown.js', 'client-src/ui/uncat-prune.js', 'client-src/ui/rename.js']) {
    assert.match(read(file), /borderRadius: 'var\(--sh-radius-5\)'/, `${file} 的卡片圆角必须取令牌`);
  }
  // P3 原本就是 16（字面量），保留；C14 菜单的 8px 是 S15 的另一条规则，不在弹层口径里。
  assert.match(read('client-src/ui/new-session.js'), /borderRadius: '16px'/, 'P3 卡片保持 16');
  // 外框仍是 .5px（hairline），不许被顺手改成 1px。
  assert.ok(read('client-src/ui/shutdown.js').includes("border: '.5px solid var(--sh-border-2)'"), 'P6/P12 外框 .5px');
  assert.ok(read('client-src/ui/uncat-prune.js').includes("border: '.5px solid var(--sh-border-2)'"), 'P7 外框 .5px');
});

test('B8: 渲染出来的 P6 卡片圆角就是 --sh-radius-5', () => {
  const controller = createShutdownController({ rpc: async () => ({ ok: true, value: {} }) });
  controller.open({ sessions: [], hostState: 'running' });
  const sheet = renderShutdownSheet(controller.getSnapshot(), { h, actions: {} });
  const card = findNode(sheet, (node) => node.props?.className === 'sh-dialog');
  assert.ok(card, 'P6 卡片存在');
  assert.equal(card.props.style.borderRadius, 'var(--sh-radius-5)');
  assert.equal(card.props.style.border, '.5px solid var(--sh-border-2)');
  controller.dispose();
});

// ---------------------------------------------------------------------------
// B3：启动失败的码与消息必须到 P12
// ---------------------------------------------------------------------------

test('B3 主进程：主机启动失败也开窗并把 {code,message} 送到 host-failed 通道', async () => {
  const sent = [];
  const created = [];
  const webContents = {
    isLoading: () => false,
    send: (channel, payload) => sent.push({ channel, payload }),
    once() {},
  };
  const shell = {
    shellMode: 'auto',
    windowShow: async () => {
      created.push({ webContents });
      return { ok: true, value: { spawned: true } };
    },
    window: () => created[0] ?? null,
  };
  await deliverHostFailure(shell, { code: 'host/start-failed', message: 'boot: cannot bind COM3' });
  assert.equal(created.length, 1, '主机没起来时窗口仍要开出来（否则 P12 没处画）');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, HOST_FAILED_CHANNEL);
  assert.deepEqual(sent[0].payload, { code: 'host/start-failed', message: 'boot: cannot bind COM3' });
  // preload 是唯一另一处写通道名的地方：两边必须逐字一致。
  assert.ok(read('shell/preload.mjs').includes(HOST_FAILED_CHANNEL), 'preload 监听同一条 host-failed 通道');

  // --shell=never 是主机拉起的壳：绝不为失败再开第二个窗口（§4.3）。
  const neverShown = [];
  await deliverHostFailure({
    shellMode: 'never',
    windowShow: async () => { neverShown.push(1); return { ok: true, value: { spawned: true } }; },
    window: () => null,
  }, { code: 'host/start-failed', message: 'x' });
  assert.equal(neverShown.length, 0, '--shell=never 不许开窗');
});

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

// ---------------------------------------------------------------------------
// 真挂载层（jsdom + 真 React UMD + 真 host.mjs + 真 client.js）
// ---------------------------------------------------------------------------

const SESSION = (overrides) => ({
  id: 's1',
  sessionType: 'serial',
  kind: 'native',
  name: 'COM3 #1',
  project: 'dsh-io-workbench',
  projectKey: 'dsh-io-workbench',
  agent: 'Claude Code',
  openedBy: 'human',
  openedAt: 1000,
  state: 'connected',
  active: false,
  unread: false,
  path: 'COM3',
  baudRate: 115200,
  ...overrides,
});

const DEVICES = [
  { key: 'd1', transport: 'serial', name: 'CP2102', deviceLabel: 'CP2102', path: 'COM3', stableId: 'USB\\VID_10C4', kind: 'bridge', projectKey: 'dsh-io-workbench', lastUsedAt: 1, createdAt: 1 },
];

function fakeSocket(role) {
  const listeners = new Map();
  const of = (type) => {
    if (!listeners.has(type)) listeners.set(type, []);
    return listeners.get(type);
  };
  return {
    role,
    addEventListener(type, listener) { of(type).push(listener); },
    removeEventListener(type, listener) {
      const list = of(type);
      const at = list.indexOf(listener);
      if (at >= 0) list.splice(at, 1);
    },
    emit(frame) {
      for (const listener of [...of('message')]) listener({ data: JSON.stringify(frame) });
    },
    close() {},
  };
}

const tickDom = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

/** 与 `test/shell-mount.test.mjs` 同一套真挂载：唯一替换是主机那一侧（假接缝）。 */
async function mountShell({ sessions = [SESSION({ active: true })], devices = null, holdList = false } = {}) {
  const html = read('shell/window.html');
  const dom = new JSDOM(html, { url: 'http://shell.test/', runScripts: 'outside-only' });
  const { window } = dom;
  if (devices !== null) window.localStorage.setItem('dsh.serial-log.devices.v1', JSON.stringify(devices));
  const hostFailures = [];
  const eventSockets = [];
  const impl = {
    async rpc(action) {
      const name = String(action);
      if (name.includes('session/list')) {
        return { ok: true, value: { projectKey: 'dsh-io-workbench', sessions: holdList ? [] : sessions } };
      }
      if (name.includes('session/current')) {
        return { ok: true, value: { projectKey: 'dsh-io-workbench', session: null } };
      }
      if (name.includes('ports.list') || name === 'ports.list') {
        return { ok: true, value: { ports: [{ path: 'COM3', name: 'CP2102', stableId: 'USB\\VID_10C4', kind: 'bridge', chip: 'CP210x', inUse: true }, { path: 'COM5', name: 'CH340', stableId: 'USB\\VID_1A86', kind: 'bridge', chip: 'CH340', inUse: false }] } };
      }
      if (name.includes('logs/sessions') || name === 'logs.sessions') return { ok: true, value: { sessions: [] } };
      if (name === 'host.status') return { ok: true, value: { host: { state: 'running' }, sessions } };
      return { ok: true, value: { host: { state: 'running' }, sessions } };
    },
    events() {
      const socket = fakeSocket('events');
      eventSockets.push(socket);
      return { socket, close() {} };
    },
    stream(sessionId) {
      return { socket: fakeSocket(`stream:${sessionId}`), close() {} };
    },
    onWindowEvent() { return () => {}; },
    onHostFailed(listener) {
      hostFailures.push(listener);
      return () => {};
    },
    windowCommand() {},
  };
  window.ioWorkbench = { connect: () => impl };
  window.eval(read('shell/vendor/react.production.min.js'));
  window.eval(read('shell/vendor/react-dom.production.min.js'));
  window.eval(read('shell/host.mjs'));
  window.eval(read('client.js'));
  if (typeof window.__ioWorkbenchStart === 'function') window.__ioWorkbenchStart();
  await tickDom(80);
  return { dom, window, impl, eventSockets, hostFailures };
}

const resetFrame = (sessions) => ({
  v: 1, seq: 1, at: 1, type: RESET_EVENT_NAME, data: { sessions, projectKey: null, head: 1 },
});

test('B9 挂载层：点树行把 P2 切到该会话（SSH 会话点开即渲染自己的 pane）', async () => {
  const sessions = [
    SESSION({ id: 's1', active: true }),
    SESSION({ id: 's2', sessionType: 'ssh', terminal: true, name: 'dev1', project: 'dsh-io-workbench', agent: 'Claude Code', path: '', baudRate: 0, user: 'dev', host: 'dev1.local', port: 22, openedAt: 2000 }),
  ];
  const mounted = await mountShell({ sessions });
  const { window, eventSockets } = mounted;
  try {
    eventSockets[0].emit(resetFrame(sessions));
    await tickDom(120);
    const content = window.document.querySelector('#sh-content-slot');
    assert.ok(content.querySelector('[data-dsl-pane="s1"]'), '初始 pane 落在第一条会话');
    window.document.querySelector('[data-sh-tree-row="s:s2"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tickDom(120);
    assert.ok(content.querySelector('[data-dsl-pane="s2"]'), '点 s2 行后 P2 必须切到 s2（B9）');
  } finally {
    mounted.dom.window.close();
  }
});

test('B11 挂载层：设备区有挂载点，空态 / 占用行 [连接] 都在（复用 devices pane）', async () => {
  // 空态：一条会话都没有时设备表也是空的（deviceStore 只从已见过的会话/历史里记）。
  const empty = await mountShell({ sessions: [] });
  try {
    empty.eventSockets[0].emit(resetFrame([]));
    await tickDom(120);
    const slot = empty.window.document.querySelector('#sh-device-slot');
    assert.ok(slot, 'window.html 必须有设备区挂载点');
    assert.ok(slot.querySelector('[data-sh-devices-mounted]'), 'React 槽真的挂上了');
    assert.ok(slot.querySelector('[data-dsl-pane="devices"]'), '复用同一份 devices pane');
    assert.match(slot.textContent, /No devices/, '空态一行（与面板同一份英文兜底词典）');
  } finally {
    empty.dom.window.close();
  }

  const busy = await mountShell({ sessions: [SESSION({ active: true })], devices: DEVICES });
  try {
    busy.eventSockets[0].emit(resetFrame([SESSION({ active: true })]));
    await tickDom(160);
    const row = busy.window.document.querySelector('#sh-device-slot [data-dsl-device-key="d1"]');
    assert.ok(row, '占用设备必须画在设备区里');
    const connect = row.querySelector('[data-dsl-action="reusable-connect"]');
    assert.equal(connect.disabled, true, '占用中的 [连接] 必须禁用');
    assert.equal(connect.textContent, 'Connected', '占用时按钮文案改成「已连接」（面板同一份词典）');
  } finally {
    busy.dom.window.close();
  }
});

test('B3 挂载层：host-failed 到渲染层后 P12 真的显示 code · message', async () => {
  const mounted = await mountShell({ sessions: [SESSION({ active: true })] });
  const { window, hostFailures } = mounted;
  try {
    assert.ok(hostFailures.length >= 1, '面板必须订阅启动失败通道');
    for (const listener of hostFailures) listener({ code: 'host/start-failed', message: 'boot: cannot bind COM3' });
    await tickDom(120);
    const p12 = window.document.querySelector('[data-sh-p12]');
    assert.ok(p12, '启动失败必须画出 P12');
    assert.equal(p12.getAttribute('data-sh-p12-start-failed'), 'true');
    const code = p12.querySelector('[data-sh-p12-code]');
    assert.equal(code.textContent, 'host/start-failed · boot: cannot bind COM3');
    const title = p12.querySelector('[data-sh-p12-title]');
    assert.equal(title.textContent, '主机启动失败');
  } finally {
    mounted.dom.window.close();
  }
});
