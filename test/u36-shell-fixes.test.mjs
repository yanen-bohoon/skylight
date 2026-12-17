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
import { createNewSessionController, renderNewSessionSheet } from '../client-src/ui/new-session.js';
import { createRenameEditor } from '../client-src/ui/rename.js';
import { createShellWiring } from '../client-src/ui/shell-wiring.js';
import { createShutdownController, cutListOf, renderShutdownSheet } from '../client-src/ui/shutdown.js';
import { renderUncatPruneSheet } from '../client-src/ui/uncat-prune.js';
import { dotClassForState } from '../client-src/ui/log-view.js';
import { deliverHostFailure, HOST_FAILED_CHANNEL } from '../shell/main.mjs';
import { createPreloadKernel } from '../shell/preload-kernel.mjs';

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
  // 通道名只住在生产 kernel 里：preload 与驱动 preload 都从它取（K1）。
  assert.ok(read('shell/preload-kernel.mjs').includes(HOST_FAILED_CHANNEL), '生产 kernel 监听 host-failed 通道');

  // --shell=never 是主机拉起的壳：绝不为失败再开第二个窗口（§4.3）。
  const neverShown = [];
  await deliverHostFailure({
    shellMode: 'never',
    windowShow: async () => { neverShown.push(1); return { ok: true, value: { spawned: true } }; },
    window: () => null,
  }, { code: 'host/start-failed', message: 'x' });
  assert.equal(neverShown.length, 0, '--shell=never 不许开窗');

  // 窗口已经销毁：取 `target.webContents` 本身就会抛 `Object has been destroyed`——
  // 这条路径必须安全返回 null，而不是把异常抛进启动失败处理（N-5）。
  const destroyedWindow = {
    shellMode: 'auto',
    windowShow: async () => ({ ok: true, value: { spawned: true } }),
    window: () => ({
      get webContents() { throw new TypeError('Object has been destroyed'); },
    }),
  };
  assert.equal(
    await deliverHostFailure(destroyedWindow, { code: 'host/start-failed', message: 'x' }),
    null,
    '窗口销毁后没有 P12 可画，安全返回',
  );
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

/**
 * 带超时的轮询等待：全量并发下 client.js 的启动与 React 提交会被拖慢，固定 tickDom
 * 只是猜一个「应该够」的毫秒数，猜错断言就提前执行。轮询 predicate 直到成立。
 */
async function waitFor(predicate, { timeout = 3000, step = 10 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`waitFor: 等待超时（${timeout}ms）——等待的条件始终未成立`);
    await tickDom(step);
  }
}

/**
 * 生产 kernel 的 IPC 另一端：把 `skylight:*` 映射到假主机。
 *
 * 这样挂载层测试走的是**真 preload 工厂**（`createPreloadKernel`），不是测试里另造的
 * `connect()`——评审 K1 的洞正是「测试和驱动各自补了一份接缝」。
 */
function fakeIpcFor(impl) {
  const handlers = new Map();
  const emit = (channel, message) => {
    for (const listener of handlers.get(channel) ?? []) listener({}, message);
  };
  return {
    on(channel, listener) {
      handlers.set(channel, [...(handlers.get(channel) ?? []), listener]);
    },
    removeListener(channel, listener) {
      handlers.set(channel, (handlers.get(channel) ?? []).filter((item) => item !== listener));
    },
    send(channel, payload) {
      if (channel !== 'skylight:subscribe' || payload === null || typeof payload !== 'object') return;
      const stream = payload.kind === 'stream';
      const target = stream ? `skylight:stream:${payload.sessionId ?? ''}` : 'skylight:events';
      const connection = stream ? impl.stream(payload.sessionId) : impl.events();
      connection.socket.addEventListener('message', (frame) => emit(target, frame.data));
      connection.socket.addEventListener('close', (frame) => emit(target, { close: true, code: frame.code }));
    },
    invoke(_channel, action, params) {
      return impl.rpc(action, params);
    },
    emit,
  };
}

/** 与 `test/shell-mount.test.mjs` 同一套真挂载：唯一替换是主机那一侧（假实现 + 生产 kernel）。 */
async function mountShell({ sessions = [SESSION({ active: true })], devices = null, holdList = false, holdClose = false, streamFrames = null, settings = null, listProjectKey = 'dsh-io-workbench' } = {}) {
  const html = read('shell/window.html');
  const dom = new JSDOM(html, { url: 'http://shell.test/', runScripts: 'outside-only' });
  const { window } = dom;
  // U38：壳加载器按 navigator.language 绑定 zh/en；jsdom 默认 en-US。这里的断言是中文，
  // 固定成 zh-CN，走的就是真实壳词典（不再是旧的英文兜底）。
  Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true });
  if (devices !== null) window.localStorage.setItem('dsh.serial-log.devices.v1', JSON.stringify(devices));
  if (settings !== null) window.localStorage.setItem('dsh.serial-log.settings.v1', JSON.stringify(settings));
  const eventSockets = [];
  const impl = {
    async rpc(action) {
      const name = String(action);
      // K4：关闭请求永不回执 → 模型停在 `disconnecting`（只读态）供断言。
      if (holdClose === true && name === 'sessions.close') return new Promise(() => {});
      if (name === 'sessions.list' || name.includes('session/list')) {
        return { ok: true, value: { projectKey: listProjectKey, sessions: holdList ? [] : sessions } };
      }
      if (name.includes('session/current')) {
        return { ok: true, value: { projectKey: listProjectKey, session: null } };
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
      const socket = fakeSocket(`stream:${sessionId}`);
      // K6：数据面帧按需在订阅之后投递（模型先挂监听，再由计时器送帧）。
      const frames = typeof streamFrames === 'function' ? streamFrames(sessionId) ?? [] : [];
      if (frames.length > 0) setTimeout(() => { for (const frame of frames) socket.emit(frame); }, 0);
      return { socket, close() {} };
    },
  };
  const ipc = fakeIpcFor(impl);
  window.skylight = createPreloadKernel(ipc);
  window.eval(read('shell/vendor/react.production.min.js'));
  window.eval(read('shell/vendor/react-dom.production.min.js'));
  window.eval(read('shell/host.mjs'));
  window.eval(read('client.js'));
  if (typeof window.__ioWorkbenchStart === 'function') window.__ioWorkbenchStart();
  // 真实启动（React 挂载 + 面板 effect 开 /events）受机器负载影响；与 shell-mount 同口径，
  // 等到那条事件面真的开了再交回用例（U38 卡片原有的轮询在这里统一成 waitFor）。
  await waitFor(() => eventSockets.length >= 1);
  return { dom, window, impl, eventSockets, ipc };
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
    const content = window.document.querySelector('#sh-content-slot');
    await waitFor(() => content.querySelector('[data-dsl-pane="s1"]') !== null);
    assert.ok(content.querySelector('[data-dsl-pane="s1"]'), '初始 pane 落在第一条会话');
    await waitFor(() => window.document.querySelector('[data-sh-tree-row="s:s2"]') !== null);
    window.document.querySelector('[data-sh-tree-row="s:s2"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await waitFor(() => content.querySelector('[data-dsl-pane="s2"]') !== null);
    assert.ok(content.querySelector('[data-dsl-pane="s2"]'), '点 s2 行后 P2 必须切到 s2（B9）');
  } finally {
    mounted.dom.window.close();
  }
});

test('回归：壳里存过别项设置（没写 scopeLevel）后，点未分组会话行照样切 pane', async () => {
  // 壳没有 DSH 项目绑定，scopeLevel 的默认值靠 SerialLogSettingsStore 的默认值补丁给
  // global。只要 localStorage 存过任何一项设置（JSON 存在），load 的 JSON 分支必须仍然
  // 带上这份补丁——否则 scopeLevel 落回 project、#projectKey 又是 null，整个会话列表被
  // #visibleInScope 藏掉：树用 /events 画得出“未分组”那 1 条，点它却没任何反应。
  const sessions = [SESSION({
    id: 'ssh-1', sessionType: 'ssh', terminal: true, name: 'root@hw.remote #1',
    project: 'uncategorized', agent: null, openedBy: 'human', openedAt: 1000,
    state: 'open', path: '', baudRate: 0, user: 'root', host: 'hw.remote', port: 22,
  })];
  const mounted = await mountShell({ sessions, settings: { showTimestamps: true }, holdList: true, listProjectKey: null });
  const { window, eventSockets } = mounted;
  try {
    eventSockets[0].emit(resetFrame(sessions));
    const content = window.document.querySelector('#sh-content-slot');
    await waitFor(() => window.document.querySelector('[data-sh-tree-row="s:ssh-1"]') !== null);
    assert.ok(content.querySelector('.dsl-terminal-empty'), '点之前右侧仍是空内容区');
    window.document.querySelector('[data-sh-tree-row="s:ssh-1"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await waitFor(() => content.querySelector('[data-dsl-pane="ssh-1"]') !== null);
    assert.ok(content.querySelector('[data-dsl-pane="ssh-1"]'), '点未分组会话行后 P2 必须切到该会话');
  } finally {
    mounted.dom.window.close();
  }
});

test('B11 挂载层：设备区有挂载点，空态 / 占用行 [连接] 都在（复用 devices pane）', async () => {
  // 空态：一条会话都没有时设备表也是空的（deviceStore 只从已见过的会话/历史里记）。
  const empty = await mountShell({ sessions: [] });
  try {
    empty.eventSockets[0].emit(resetFrame([]));
    const slot = empty.window.document.querySelector('#sh-device-slot');
    assert.ok(slot, 'window.html 必须有设备区挂载点');
    await waitFor(() => slot.querySelector('[data-sh-devices-mounted]') !== null);
    assert.ok(slot.querySelector('[data-sh-devices-mounted]'), 'React 槽真的挂上了');
    assert.ok(slot.querySelector('[data-dsl-pane="devices"]'), '复用同一份 devices pane');
    // 验收：空态不写描述性字样——设备表为空时只留 pane 结构，不画「暂无设备」。
    assert.equal(slot.textContent.includes('暂无设备'), false, '设备空态不再写说明字');
  } finally {
    empty.dom.window.close();
  }

  const busy = await mountShell({ sessions: [SESSION({ active: true })], devices: DEVICES });
  try {
    busy.eventSockets[0].emit(resetFrame([SESSION({ active: true })]));
    await waitFor(() => busy.window.document.querySelector('#sh-device-slot [data-dsl-device-key="d1"]') !== null);
    const row = busy.window.document.querySelector('#sh-device-slot [data-dsl-device-key="d1"]');
    assert.ok(row, '占用设备必须画在设备区里');
    const connect = row.querySelector('[data-dsl-action="reusable-connect"]');
    assert.equal(connect.disabled, true, '占用中的 [连接] 必须禁用');
    assert.equal(connect.textContent, '已连接', '占用时按钮文案改成「已连接」（壳词典 zh）');
  } finally {
    busy.dom.window.close();
  }
});

test('B3 挂载层：生产 kernel 收到 host-failed 后 P12 真的显示 code · message', async () => {
  const mounted = await mountShell({ sessions: [SESSION({ active: true })] });
  const { window, ipc } = mounted;
  try {
    // 走生产 preload 的通道（createPreloadKernel 注册在 ipcRenderer.on 上的那一条）。
    ipc.emit('skylight:host-failed', { code: 'host/start-failed', message: 'boot: cannot bind COM3' });
    await waitFor(() => window.document.querySelector('[data-sh-p12]') !== null);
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

// ---------------------------------------------------------------------------
// 评审第 2 轮 K2–K7：弹层可见性、P6 剪断清单、只读 pane、空态、烧录条、P3 弹层
// ---------------------------------------------------------------------------

test('K2: P7 弹层是视口级 fixed + dialog 层，失败态 danger 错误条在弹层内', () => {
  const snapshot = Object.freeze({
    open: true,
    status: 'failed',
    stats: Object.freeze({ sessions: 3, bytes: 134217728 }),
    done: 0,
    failedDirs: 2,
    error: Object.freeze({ code: 'logs/prune-failed', message: '2 个目录被占用' }),
    toasts: Object.freeze([]),
  });
  const sheet = renderUncatPruneSheet(h, snapshot, {});
  assert.ok(sheet, '弹层必须渲染');
  assert.equal(sheet.props['data-sh-uncat-prune-overlay'], 'true');
  assert.equal(sheet.props.style.position, 'fixed');
  assert.equal(sheet.props.style.inset, '0');
  assert.match(String(sheet.props.style.zIndex), /--sh-z-dialog|30/u, 'P7 必须抬到 dialog 层，否则被内容区盖住');
  const card = findNode(sheet, (node) => node.props?.['data-sh-uncat-prune'] === 'failed');
  assert.ok(card, '失败态卡片');
  const error = findNode(sheet, (node) => node.props?.['data-sh-uncat-error'] === 'failed');
  assert.ok(error, '失败态 danger 错误条必须在弹层里（不能只有 toast）');
  assert.match(textOf(error), /2/u, '错误条要带失败目录数');

  const ready = renderUncatPruneSheet(h, { ...snapshot, status: 'ready', error: null, failedDirs: 0 }, {});
  assert.ok(findNode(ready, (node) => node.props?.['data-sh-uncat-prune'] === 'ready'));
  assert.equal(renderUncatPruneSheet(h, { ...snapshot, open: false }, {}), null);
});

test('K3: 公共态 open 才进 P6 剪断清单；标签点 open 绿 / closing 灰', () => {
  const cut = cutListOf([
    { id: 'a', state: 'open', sessionType: 'serial', project: 'p', agent: 'a' },
    { id: 'b', state: 'connected', sessionType: 'serial', project: 'p', agent: 'a' },
  ]);
  assert.equal(cut.count, 1, 'CUT_STATES 只认公共态 opening/open/closing');
  assert.deepEqual(cut.groups.flatMap((group) => group.rows).map((row) => row.id), ['a']);

  const controller = createShutdownController({ rpc: async () => ({ ok: true, value: {} }) });
  controller.open({
    sessions: [
      { id: 'a', state: 'open', sessionType: 'serial', project: 'p', agent: 'a', openedBy: 'agent' },
      { id: 'b', state: 'open', sessionType: 'serial', project: 'p', agent: 'a', openedBy: 'human', flashing: true },
    ],
    hostState: 'running',
  });
  const sheet = renderShutdownSheet(controller.getSnapshot(), { h, actions: {} });
  assert.ok(findNode(sheet, (node) => node.props?.['data-sh-quit-row'] === 'a'), 'P6 必须画出剪断行');
  assert.ok(findNode(sheet, (node) => node.props?.['data-sh-quit-agent'] === 'a'), 'Agent 在用徽标');
  assert.ok(findNode(sheet, (node) => node.props?.['data-sh-quit-flash'] === 'b'), '烧录中徽标');
  controller.dispose();

  assert.equal(dotClassForState('open'), 'dsl-dot', '公共态 open 的树/标签点与 connected 同色');
  assert.equal(dotClassForState('closing'), 'dsl-dot dsl-dot-gray');
});

test('K4 挂载层：关闭中 pane 的动作行全 disabled、发送栏禁用且 placeholder 说明原因', async () => {
  const mounted = await mountShell({ sessions: [SESSION({ active: true })], holdClose: true });
  const { window, eventSockets } = mounted;
  try {
    eventSockets[0].emit(resetFrame([SESSION({ active: true })]));
    await waitFor(() => window.document.querySelector('[data-dsl-action="close-tab"][data-dsl-session-id="s1"]') !== null);
    const closeTab = window.document.querySelector('[data-dsl-action="close-tab"][data-dsl-session-id="s1"]');
    assert.ok(closeTab, '标签页 × 存在');
    closeTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await waitFor(() => window.document.querySelector('[data-dsl-pane="s1"] .dsl-tc-input') !== null);
    const input = window.document.querySelector('[data-dsl-pane="s1"] .dsl-tc-input');
    assert.ok(input, '串口发送输入框存在');
    assert.equal(input.disabled, true, '关闭中发送栏必须禁用');
    assert.match(input.placeholder, /关闭中/, 'placeholder 必须说明原因');
    const buttons = [...window.document.querySelectorAll('[data-dsl-pane-actions="s1"] button')];
    assert.ok(buttons.length >= 3, '动作行有多个按钮');
    assert.ok(buttons.every((node) => node.disabled === true), '动作行按钮必须全部 disabled');
    assert.equal(window.document.querySelector('[data-dsl-pane="s1"] [data-dsl-action="send"]').disabled, true);
  } finally {
    mounted.dom.window.close();
  }
});

test('K5/N3 挂载层：壳里空内容区只留图标，没有文字与按钮（唯一主按钮在 P1）', async () => {
  const mounted = await mountShell({ sessions: [] });
  const { window, eventSockets } = mounted;
  try {
    eventSockets[0].emit(resetFrame([]));
    await waitFor(() => window.document.querySelector('#sh-content-slot .dsl-terminal-empty') !== null);
    const empty = window.document.querySelector('#sh-content-slot .dsl-terminal-empty');
    assert.ok(empty, '空内容区必须渲染');
    assert.equal(empty.querySelector('[data-sh-empty-title]'), null, '主任验收：不要「选择一个会话」字样');
    assert.equal(empty.querySelector('[data-sh-empty-hint]'), null, 'UI 即表达：不再附引导副文');
    assert.equal(empty.querySelector('[data-dsl-action="new-session-empty-terminal"]'), null, '空内容区里没有按钮');
    assert.equal(empty.querySelectorAll('button').length, 0);
  } finally {
    mounted.dom.window.close();
  }
});

test('K6 挂载层：flashing 状态出现顶部黄条、发送栏禁用且 placeholder 说明烧录', async () => {
  const frames = (id) => (id === 's1' ? [{ type: 'state', state: 'flashing', message: '烧录中：串口暂停' }] : []);
  const mounted = await mountShell({ sessions: [SESSION({ active: true })], streamFrames: frames });
  const { window, eventSockets } = mounted;
  try {
    eventSockets[0].emit(resetFrame([SESSION({ active: true })]));
    await waitFor(() => window.document.querySelector('[data-dsl-presence="flashing"]') !== null);
    assert.ok(window.document.querySelector('[data-dsl-presence="flashing"]'), '顶部黄条');
    await waitFor(() => window.document.querySelector('[data-dsl-pane="s1"] .dsl-tc-input') !== null);
    const input = window.document.querySelector('[data-dsl-pane="s1"] .dsl-tc-input');
    assert.equal(input.disabled, true, '烧录中发送栏禁用');
    assert.match(input.placeholder, /烧录/, 'placeholder 说明烧录暂停');
    assert.equal(window.document.querySelector('[data-dsl-pane="s1"] [data-dsl-action="send"]').disabled, true);
  } finally {
    mounted.dom.window.close();
  }
});

test('K7: P3 弹层根应用 fixed overlay（480px、距顶 12vh、遮罩）', () => {
  const controller = createNewSessionController({ rpc: async () => ({ ok: true, value: {} }) });
  controller.open({ tree: [] });
  const sheet = renderNewSessionSheet(controller.getSnapshot(), { h, ports: [], profiles: [], actions: {} });
  assert.ok(sheet, 'P3 弹层必须渲染');
  assert.equal(sheet.props['data-sh-new-sheet'], 'true');
  assert.equal(sheet.props.style.position, 'fixed', '必须是 C15 浮层，不是页内块');
  assert.equal(sheet.props.style.inset, '0');
  assert.equal(sheet.props.style.paddingTop, '12vh');
  assert.equal(sheet.props.style.alignItems, 'flex-start');
  assert.equal(sheet.props.style.justifyContent, 'center');
  const card = findNode(sheet, (node) => node.props?.className === 'sh-dialog');
  assert.ok(card, 'P3 卡片');
  assert.equal(card.props.style.width, '480px');
  controller.dispose();
});
