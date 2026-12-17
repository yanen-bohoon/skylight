import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACTION_NAMES, TIMEOUTS } from '../host/protocol.js';
import {
  SHUTDOWN_ENTRY,
  SHUTDOWN_PHASE,
  SHUTDOWN_TIMEOUT_MS,
  createShutdownController,
  createShutdownSurface,
  cutListOf,
  renderShutdownSheet,
} from '../client-src/ui/shutdown.js';
import {
  WINDOW_CHANNEL,
  WINDOW_COMMANDS,
  WINDOW_ENTRY,
  WINDOW_ROUTES,
  createCloseRouter,
  createShellHost,
  rpcRequestFrom,
} from '../shell/main.mjs';

/**
 * U29 返工（评审 1ece363 B1 + N3）：窗口 × **真的**接到同一个 P6 状态机，且生产路径真的
 * 发出 `host.shutdown`。
 *
 * 这份用例守的是"接线"，不是"渲染"：它按生产代码的形状组装
 *   `createCloseRouter`（`shell/main.mjs`）→ 窗口通道 `skylight:window` →
 *   `createShutdownSurface().windowClose()` → 同一个 `requestShutdown()` → `host.shutdown`，
 * 而不是在测试里手工把两边接起来。另外补评审指出的三条缺口：进度只来自 E2、烧录中徽标、
 * 失败后 [重试] 真的重新发起。
 */

const SHUTDOWN = ACTION_NAMES.HOST.find((name) => name.endsWith('.shutdown'));
const HERE = new URL('.', import.meta.url);

function findAllNodes(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAllNodes(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  findAllNodes(node.props?.children ?? [], predicate, out);
  return out;
}

function findNode(node, predicate) {
  return findAllNodes(node, predicate)[0] ?? null;
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.props?.children ?? []);
  return '';
}

function h(type, props, ...children) {
  return { type, props: { ...(props ?? {}), children: children.flat(Infinity) } };
}

function fakeClock() {
  let nextId = 1;
  let elapsed = 0;
  const timers = new Map();
  return {
    armed: [],
    setTimeout(fn, ms) {
      const id = nextId++;
      this.armed.push(ms);
      timers.set(id, { fn, due: elapsed + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      elapsed += ms;
      const due = [...timers.entries()].filter(([, timer]) => timer.due <= elapsed);
      for (const [id, timer] of due) {
        timers.delete(id);
        timer.fn();
      }
      return due.length;
    },
  };
}

function session(overrides = {}) {
  return {
    id: 's1',
    sessionType: 'serial',
    name: 'COM3 #1',
    displayName: 'COM3 · 115200（烧录-温控板）',
    project: 'dsh-io-workbench',
    agent: 'Claude Code',
    openedBy: 'agent',
    openedAt: 1000,
    state: 'open',
    path: 'COM3',
    baudRate: 115200,
    ...overrides,
  };
}

/** 记下每一发 `/rpc`；`events` 交回一个能手动推帧的假 socket。 */
function fakeSeam({ sessions = [], hostState = 'running' } = {}) {
  const calls = [];
  const listeners = new Set();
  let eventSubscriptions = 0;
  return {
    calls,
    frames: [],
    get eventSubscriptions() { return eventSubscriptions; },
    push(frame) {
      for (const listener of [...listeners]) listener({ data: JSON.stringify(frame) });
    },
    rpc(action, params) {
      calls.push({ action, params });
      if (action === SHUTDOWN) {
        return Promise.resolve({ ok: true, value: { accepted: true, total: sessions.length } });
      }
      // 其余（`host.status`）：剪断范围与主机状态。
      return Promise.resolve({ ok: true, value: { host: { state: hostState }, sessions } });
    },
    events() {
      eventSubscriptions += 1;
      return {
        socket: {
          addEventListener: (_type, listener) => listeners.add(listener),
          removeEventListener: (_type, listener) => listeners.delete(listener),
        },
        close() {},
      };
    },
  };
}

/**
 * B2：关主机界面不再自己开 `/events`——它吃总装转发的同一批帧。
 * 这份 source 就是生产里 `shell-wiring` 提供的 `{ onFrame, onConnection }` 形状。
 */
function framesSource() {
  const listeners = new Set();
  return {
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onConnection(listener) {
      const entry = (connection, baseline) => listener(connection, baseline);
      listeners.add(entry);
      return () => listeners.delete(entry);
    },
    push(frame) {
      // 与真 socket 同形：`{data: JSON.stringify(frame)}`（onFrame 先解 data 再 JSON.parse）。
      for (const listener of [...listeners]) listener({ data: JSON.stringify(frame) });
    },
  };
}

/**
 * 生产形状的组装（走**真的** `createShellHost`）：它的 `routeClose()` 内部自己建
 * `createCloseRouter`，`shutdownHost` 那一段分发（窗口通道）是 `shell/main.mjs` 的代码，
 * 不是测试再写一遍。这里只换外部世界：`/rpc` 内核、三选一弹层、窗口。
 */
function wireShell({
  choices = [],
  sessions = [],
  seam = fakeSeam({ sessions }),
  sendReturns = true,
  warn = () => {},
} = {}) {
  const received = [];
  const sent = [];
  const closed = [];
  const subscribers = new Set();
  const windowBridge = {
    onWindowEvent(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    windowCommand: (command) => sent.push(command),
  };
  // 真实壳里 `spawnShell` 的窗口对象：`events.send` 就是 `shell/main.mjs` 分发出的那条通道。
  const spawnedWindow = {
    window: {},
    show() {},
    close() {},
    isAlive: () => true,
    events: {
      send(channel, payload) {
        received.push({ channel, payload });
        for (const listener of [...subscribers]) listener(payload);
        // 生产 `spawnShell` 的 events.send 返回是否真的送到；这里可配成 false 模拟窗口已销毁。
        return sendReturns;
      },
    },
  };
  const surface = createShutdownSurface({
    connectionSeam: seam,
    windowBridge,
    onCloseRequest: (request) => closed.push(request),
    onWindowCommand: (command) => sent.push(command),
  });
  const frames = framesSource();
  surface.subscribeWindow();
  const host = createShellHost({
    argv: ['electron', '.', '--shell=auto'],
    pipe: '\\\\.\\pipe\\u29-window-test',
    lockFile: join(DISCOVERY_DIR, 'host.lock.json'),
    hello: async () => ({
      v: 1, op: 'hello', ok: true, pid: 4242, state: 'running', protocol: 2, startedAt: 1, discoveryFile: DISCOVERY_FILE,
    }),
    readLock: async () => ({ value: undefined }),
    probeHealth: async () => ({ state: 'alive', pid: 4242, ok: true }),
    spawnShell: async () => spawnedWindow,
    // 三选一：主进程只问"用户选了哪个"。
    showWindow: async () => choices.shift(),
    // `sessions.list`（数 agent 在不在用）由假内核回答；其余动作不该被主进程发出。
    bridge: {
      connect: () => ({
        rpc: async (action) => (action === 'sessions.list'
          ? { ok: true, value: { sessions } }
          : { ok: false, error: { code: 'host/not-running', message: 'unexpected action' } }),
      }),
    },
    warn,
  });
  return { host, surface, seam, sent, closed, received, frames };
}

/** `routeClose()` 要主机就绪（`sessions.list` 得先能发出去）：真读一份落盘的发现文件。 */
const DISCOVERY_DIR = mkdtempSync(join(tmpdir(), 'u29-window-'));
const DISCOVERY_FILE = join(DISCOVERY_DIR, 'host-4242-u29.json');
writeFileSync(DISCOVERY_FILE, JSON.stringify({ v: 1, url: 'http://127.0.0.1:4799', token: 'x'.repeat(43) }), 'utf8');

async function readyShell(options) {
  const wired = wireShell(options);
  const launched = await wired.host.launch();
  assert.equal(launched.ok, true, `假主机应能附着：${JSON.stringify(launched)}`);
  return wired;
}

// ---------------------------------------------------------------------------
// 1. 窗口 × 真的进 P6，并且生产路径真的发 host.shutdown
// ---------------------------------------------------------------------------

test('rework: window x reaches P6 and the production path really sends host.shutdown', async () => {
  const { host, surface, seam, closed, frames } = await readyShell({ choices: ['shutdown'], sessions: [session()] });

  // 主进程侧：窗口 × 问路由 → 人选了「一起关」→ 不是关窗、也不是卡在原地。
  assert.equal(await host.routeClose(), WINDOW_ROUTES.SHUTDOWN);
  // 渲染层侧：同一个状态机被打开，入口记成 window-close（不是 ⏻）。
  let snapshot = surface.model.getSnapshot();
  assert.equal(snapshot.phase, SHUTDOWN_PHASE.confirm, '窗口 × 进了 P6 确认');
  assert.equal(snapshot.entry, SHUTDOWN_ENTRY.windowClose);
  // 剪断清单来自总装转发的首帧 `sessions.reset`（B2：关主机界面不再自己开 /events）。
  surface.subscribeEvents(frames);
  assert.equal(seam.eventSubscriptions, 0, '关主机界面不自己开第二条 /events');
  frames.push({ v: 1, seq: 1, at: 1, type: 'sessions.reset', data: { sessions: [session()], projectKey: null, head: 1 } });
  assert.equal(surface.model.getSnapshot().cut.count, 1, '剪断清单来自主机会话');

  // 人点 [退出主机]：生产路径发出 host.shutdown（不带 client.kind，S2 的判据由壳通道定）。
  await surface.model.requestShutdown();
  assert.equal(seam.calls.at(-1).action, SHUTDOWN);
  assert.deepEqual(seam.calls.at(-1).params, { reason: 'shell-quit' });
  snapshot = surface.model.getSnapshot();
  assert.equal(snapshot.phase, SHUTDOWN_PHASE.stopping, '进了退出中状态机（进度 / P0 只读 / 60s 超时同一个）');

  // 收尾：E3 → 关窗口（本机窗口命令，不是杀主机）。
  surface.model.onEvent({ type: 'host.stopped', data: { reason: 'shutdown' } });
  assert.equal(surface.model.getSnapshot().phase, SHUTDOWN_PHASE.stopped);
  assert.deepEqual(closed, [{ reason: 'shutdown' }], 'host.stopped 之后才关窗（F9 步 5）');
});

test('rework: events.send 如实返回送达结果；没送到时路由结果不变但会告警', async () => {
  // N-7：shutdownHost 不再无条件 return true。窗口已销毁时生产 events.send 返回 false，
  // 路由仍按用户的「一起关」走（对外行为不变），但那条 warn 会如实说确认没打开。
  const warnings = [];
  const { host, received } = await readyShell({
    choices: ['shutdown'],
    sessions: [session()],
    sendReturns: false,
    warn: (message) => warnings.push(message),
  });
  assert.equal(await host.routeClose(), WINDOW_ROUTES.SHUTDOWN);
  assert.equal(received.length, 1, '仍然会尝试往窗口通道发确认');
  assert.match(warnings.join('\n'), /渲染层的退出确认没打开/);
});

test('rework: window x without agent sessions closes directly and never enters P6', async () => {
  // S1 第一条出口：无 agent 在用时直接关。这是 U24 的语义，U29 不许把它改成"一律 P6"。
  const { host, surface, seam } = await readyShell({
    sessions: [session({ openedBy: 'human', agent: '' })],
  });
  assert.equal(await host.routeClose(), WINDOW_ROUTES.CLOSE, '无 agent：直接关，不问三选一');
  assert.equal(surface.model.getSnapshot().phase, SHUTDOWN_PHASE.idle, '也没开 P6');
  assert.equal(seam.calls.length, 0, '更没发 host.shutdown');
});

test('rework: window x with agents offers three outlets and only "shutdown" enters P6', async () => {
  // 收起：不改主机状态，也不开 P6。
  const minimize = await readyShell({ choices: ['minimize'], sessions: [session()] });
  assert.equal(await minimize.host.routeClose(), WINDOW_ROUTES.MINIMIZE);
  assert.equal(minimize.surface.model.getSnapshot().phase, SHUTDOWN_PHASE.idle);
  assert.equal(minimize.seam.calls.length, 0);

  // 取消：什么都不做。
  const cancel = await readyShell({ choices: ['cancel'], sessions: [session()] });
  assert.equal(await cancel.host.routeClose(), WINDOW_ROUTES.CANCEL);
  assert.equal(cancel.surface.model.getSnapshot().phase, SHUTDOWN_PHASE.idle);
  assert.equal(cancel.seam.calls.length, 0);

  // 三选一弹不出来：按取消处理（绝不替人顺手关）。
    const thrown = createCloseRouter({
    agentSessions: async () => 1,
    askNative: async () => { throw new Error('no dialog'); },
    shutdownHost: async () => { throw new Error('must not reach here'); },
    warn: () => {},
  });
  assert.equal(await thrown.route(), WINDOW_ROUTES.CANCEL, '弹层失败 = 取消');
});

test('rework: the window channel carries no host action and the shell still has no kill path', () => {
  // 窗口通道的负载只有入口名：它不能变成第二条"关主机"的路（关主机只有 host.shutdown）。
  assert.equal(WINDOW_CHANNEL, 'skylight:window');
  assert.deepEqual(WINDOW_ENTRY, { POWER: 'power', WINDOW_CLOSE: 'window-close' });
  assert.match(JSON.stringify({ entry: WINDOW_ENTRY.WINDOW_CLOSE }), /^\{/u);
  assert.ok(!JSON.stringify({ entry: WINDOW_ENTRY.WINDOW_CLOSE }).includes('shutdown'), '窗口通道不携带动作名');

  // 渲染层自己的窗口命令只有两件：最小化、真关窗。
  assert.deepEqual(Object.values(WINDOW_COMMANDS).sort(), ['close', 'minimize']);

  // `/rpc` 转发只认冻结信封的三个键：preload 的通道原语不进主机（也就不能冒充权限）。
  assert.deepEqual(rpcRequestFrom({ action: 'x', params: {}, signal: true, window: 'open' }), { action: 'x', params: {} });
  assert.deepEqual(rpcRequestFrom(null), {});

  const strip = (file) => readFileSync(new URL(file, HERE), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const file of ['../shell/main.mjs', '../shell/preload.mjs', '../client-src/ui/shutdown.js']) {
    const source = strip(file);
    for (const [pattern, why] of [
      [/process\.kill\s*\(/u, 'process.kill()'],
      [/\.kill\s*\(/u, 'child.kill()'],
      [/taskkill|SIGKILL|SIGTERM/iu, 'a platform kill command'],
    ]) {
      assert.ok(!pattern.test(source), `${file} must never carry ${why}`);
    }
  }
});

test('rework: the renderer receives the window-close entry from the main process channel', async () => {
  // 主进程只发一种消息：让渲染层打开同一个确认。
  const { host, surface, received, seam, frames } = await readyShell({ choices: ['shutdown'], sessions: [session()] });
  // 面板挂载时就订阅总装转发的事件面（首帧 reset 给剪断范围）。
  surface.subscribeEvents(frames);
  frames.push({ v: 1, seq: 1, at: 1, type: 'sessions.reset', data: { sessions: [session()], projectKey: null, head: 1 } });
  assert.equal(seam.eventSubscriptions, 0, '整壳只有总装那一条 /events（B2）');
  // 真实路径：窗口 × → 主进程路由 → 窗口通道 → 渲染层同一个 open。
  assert.equal(await host.routeClose(), WINDOW_ROUTES.SHUTDOWN);
  assert.equal(received[0].channel, WINDOW_CHANNEL);
  assert.deepEqual(received[0].payload, { action: 'open-shutdown-confirm', entry: 'window-close' });
  assert.equal(surface.model.getSnapshot().phase, SHUTDOWN_PHASE.confirm);
  assert.equal(surface.model.getSnapshot().entry, 'window-close');
  assert.equal(surface.model.getSnapshot().cut.count, 1);
});

// ---------------------------------------------------------------------------
// 2. 进度只来自 E2（评审 M3a：壳自加 done 必须变红）
// ---------------------------------------------------------------------------

test('rework: progress comes only from E2, a shell-side increment must not move it', async () => {
  const { model, seam } = (() => {
    const inner = fakeSeam({ sessions: [session({ id: 'a' }), session({ id: 'b', openedAt: 2 }), session({ id: 'c', openedAt: 3 })] });
    const clock = fakeClock();
    const created = createShutdownController({ rpc: inner.rpc, setTimeout: clock.setTimeout.bind(clock), clearTimeout: clock.clearTimeout.bind(clock) });
    created.setSessions([session({ id: 'a' }), session({ id: 'b', openedAt: 2 }), session({ id: 'c', openedAt: 3 })]);
    created.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
    return { model: created, seam: inner };
  })();
  await model.requestShutdown();
  assert.equal(seam.calls.at(-1).action, SHUTDOWN);

  const progressText = () => {
    const button = findNode(renderShutdownSheet(model.getSnapshot(), { h, actions: {} }),
      (node) => node.props?.['data-sh-quit-action'] === 'quit');
    return textOf(button);
  };
  assert.equal(progressText(), '正在退出…（0/3）');

  // 跳号：1 之后直接 3。壳若自己 +1（0→1→2），这里就会停在 `2/3` 而不是 `3/3`。
  model.onEvent({ type: 'host.stopping', data: { done: 1, total: 3, failed: 0 } });
  assert.equal(progressText(), '正在退出…（1/3）');
  model.onEvent({ type: 'host.stopping', data: { done: 3, total: 3, failed: 0 } });
  assert.equal(progressText(), '正在退出…（3/3）', '进度是 E2 给的数，不是壳数出来的');

  // 重复同一帧也不许"往前走"：主机重复报 done=1，进度就仍是 1。
  model.onEvent({ type: 'host.stopping', data: { done: 1, total: 3, failed: 0 } });
  assert.equal(progressText(), '正在退出…（1/3）');
  assert.equal(model.getSnapshot().done, 1);
  assert.equal(model.getSnapshot().total, 3);
});

// ---------------------------------------------------------------------------
// 3. host.stopped 后停止 / 关窗；超时不关窗
// ---------------------------------------------------------------------------

test('rework: host.stopped stops the machine and closes the window, the timeout does not', async () => {
  const closed = [];
  const clock = fakeClock();
  const seam = fakeSeam({ sessions: [session()] });
  const surface = createShutdownSurface({
    connectionSeam: seam,
    onCloseRequest: (request) => closed.push(request),
  });
  // 直接接上超时计时器（真实控制器用的是同一个常量）。
  assert.equal(SHUTDOWN_TIMEOUT_MS, TIMEOUTS.HOST_SHUTDOWN_MS);
  surface.model.setSessions([session()]);
  surface.model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  await surface.model.requestShutdown();
  assert.equal(closed.length, 0, '退出中不许关窗');

  surface.model.onEvent({ type: 'host.stopped', data: { reason: 'shutdown' } });
  assert.equal(surface.model.getSnapshot().phase, SHUTDOWN_PHASE.stopped);
  assert.deepEqual(closed, [{ reason: 'shutdown' }]);
  const p12 = renderShutdownSheet(surface.model.getSnapshot(), { h, actions: {} });
  assert.equal(p12.props['data-sh-p12'], 'stopped');
  assert.equal(textOf(findNode(p12, (node) => node.props?.['data-sh-p12-title'] === 'true')), '主机已停止');
  // UI §4.13 的 `code · message` 位也在（N6）。
  assert.ok(findNode(p12, (node) => node.props?.['data-sh-p12-code'] === 'true'), 'P12 有 code · message 位');

  // 超时那条：到点停在 P12，**不**关窗。
  const timeoutClosed = [];
  const timed = createShutdownController({
    rpc: async () => ({ ok: true, value: { accepted: true, total: 1 } }),
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
  });
  timed.subscribe(() => {
    const request = timed.closeRequest();
    if (request !== null) timeoutClosed.push(request);
  });
  timed.setSessions([session()]);
  timed.open({ entry: SHUTDOWN_ENTRY.windowClose, hostState: 'running' });
  await timed.requestShutdown();
  clock.advance(60_000);
  assert.equal(timed.getSnapshot().phase, SHUTDOWN_PHASE.timeout);
  assert.deepEqual(timeoutClosed, [], '超时不是退出成功：不许关窗');
});

// ---------------------------------------------------------------------------
// 4. 烧录中徽标 + 正文追加（评审：无任何断言）
// ---------------------------------------------------------------------------

test('rework: a flashing session gets the badge and the extra body line', () => {
  const sessions = [
    session({ id: 'f1', displayName: 'COM4 · 115200（抓日志）', flashing: true }),
    session({ id: 'n1', displayName: 'COM3 · 115200', openedAt: 2 }),
    // 非串口会话带着 flashing 也不打徽标：烧录是串口动作（§4.4 C `serial.flash`）。
    session({ id: 'x1', sessionType: 'ssh', displayName: 'dev1 · SSH', flashing: true, openedAt: 3 }),
  ];
  const cut = cutListOf(sessions);
  assert.equal(cut.flashingCount, 1, '只有串口的烧录行算「烧录中」');

  const model = createShutdownController({ rpc: async () => ({ ok: true, value: {} }) });
  model.setSessions(sessions);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  const sheet = renderShutdownSheet(model.getSnapshot(), { h, actions: {} });

  const badges = findAllNodes(sheet, (node) => node.props?.['data-sh-quit-flash'] !== undefined);
  assert.equal(badges.length, 1, '烧录行打「烧录中」徽标');
  assert.equal(badges[0].props['data-sh-quit-flash'], 'f1');
  assert.equal(textOf(badges[0]), '烧录中');
  assert.equal(textOf(findNode(sheet, (node) => node.props?.['data-sh-quit-flash-note'] === 'true')),
    '正在进行的烧录会被中断。', '正文追加烧录会被中断');

  // 没有烧录行时既不显示徽标，也不追加那句话。
  const quiet = createShutdownController({ rpc: async () => ({ ok: true, value: {} }) });
  quiet.setSessions([session({ flashing: false })]);
  quiet.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  const quietSheet = renderShutdownSheet(quiet.getSnapshot(), { h, actions: {} });
  assert.equal(findNode(quietSheet, (node) => node.props?.['data-sh-quit-flash'] !== undefined), null);
  assert.equal(findNode(quietSheet, (node) => node.props?.['data-sh-quit-flash-note'] !== undefined), null);
});

// ---------------------------------------------------------------------------
// 5. 失败后 [重试] 真的重新发起 host.shutdown
// ---------------------------------------------------------------------------

test('rework: the failure row retry really re-issues host.shutdown', async () => {
  const calls = [];
  const model = createShutdownController({
    rpc: async (action, params) => {
      calls.push({ action, params });
      return calls.length === 1
        ? { ok: false, error: { code: 'host/shutting-down', message: '主机正在关闭' } }
        : { ok: true, value: { accepted: true, total: 1 } };
    },
  });
  model.setSessions([session()]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  await model.requestShutdown();
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.stoppingFailed);

  // 面板给 [重试] 的那颗按钮：`actions.retry` 调 `requestShutdown`（与 [退出主机] 同一个出口）。
  const actions = { retry: () => { void model.requestShutdown(); } };
  const sheet = renderShutdownSheet(model.getSnapshot(), { h, actions });
  const retry = findNode(sheet, (node) => node.props?.['data-sh-quit-action'] === 'retry');
  assert.equal(textOf(retry), '重试');
  retry.props.onClick();
  await new Promise((resolve) => { setTimeout(resolve, 0); });

  assert.equal(calls.length, 2, '[重试] 真的又发了一次');
  assert.deepEqual(calls[1], calls[0], '发的是同一个请求（同一个动作、同一份参数）');
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.stopping, '重新进入退出中');
});
