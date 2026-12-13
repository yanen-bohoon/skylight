import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_NAMES, TIMEOUTS } from '../host/protocol.js';
import {
  CUT_STATES,
  SHUTDOWN_ENTRY,
  SHUTDOWN_PHASE,
  SHUTDOWN_TEXT,
  SHUTDOWN_TIMEOUT_MS,
  createShutdownController,
  cutListOf,
  renderShutdownSheet,
} from '../client-src/ui/shutdown.js';
import { createCloseRouter } from '../shell/main.mjs';

/**
 * U29 关主机（P6 确认 + 退出中 + 60s 进 P12）。
 *
 * 这份用例守的是**契约**，不是像素：
 * - §4.3 S1：⏻ 与窗口 × 进的是同一个确认；S5：`host.stopped` 才关窗，60s 无回执停 P12；
 * - §4.4 A：关机只有一个出口 `host.shutdown{reason}`，`client.kind` 由壳的令牌定，壳不伪造；
 * - §4.5 E2/E3：进度只来自 `host.stopping{done,total,failed}`，收尾只来自 `host.stopped`；
 * - UI §4.7：剪断范围 `state ∈ opening/open/closing`、Agent 在用警告与徽标、烧录中徽标、
 *   无会话一行、[取消]/Esc/遮罩不发请求、失败错误条、退出中遮罩不可点。
 *
 * 所有用例都走**注入的 rpc / 事件接缝与假钟**，不连真主机：60s 必须毫秒级跑完。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHUTDOWN_MODULE = new URL('../client-src/ui/shutdown.js', import.meta.url);

// ---------------------------------------------------------------------------
// 假接缝与假钟
// ---------------------------------------------------------------------------

/**
 * 假钟：`advance` 累计流逝的时间，到点的回调在那一刻才跑。记下每个计时器的毫秒数，
 * 「60s 改成不超时」那条变异要有东西可断言。
 *
 * 计时器的"号"故意不是对象（浏览器里也不是），控制器必须把号和句柄分开看。
 */
function fakeClock() {
  let nextId = 1;
  let elapsed = 0;
  const at = new Map();
  return {
    armed: [],
    setTimeout(fn, ms) {
      const id = nextId++;
      this.armed.push(ms);
      at.set(id, { fn, due: elapsed + ms });
      return id;
    },
    clearTimeout(id) {
      at.delete(id);
    },
    advance(ms) {
      elapsed += ms;
      const due = [...at.entries()].filter(([, timer]) => timer.due <= elapsed);
      for (const [id, timer] of due) {
        at.delete(id);
        timer.fn();
      }
      return due.length;
    },
    pending: () => at.size,
  };
}

/** 一份 §3.1 的会话投影；用例只改自己关心的字段。 */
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

/** 记下每一发 rpc；回执由用例给（默认 `{accepted:true,total:N}`）。 */
function fakeRpc(answers = []) {
  const calls = [];
  return {
    calls,
    async rpc(action, params) {
      calls.push({ action, params });
      const next = answers.length > 0 ? answers.shift() : { ok: true, value: { accepted: true, total: 0 } };
      return typeof next === 'function' ? next(params) : next;
    },
  };
}

function controllerWith(answers = [], clock = fakeClock()) {
  const seam = fakeRpc(answers);
  const model = createShutdownController({
    rpc: seam.rpc,
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
  });
  return { seam, clock, model };
}

const SHUTDOWN = ACTION_NAMES.HOST.find((name) => name.endsWith('.shutdown'));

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

/** 读源码时先剥注释：注释里出现的那句"为什么"不算实现。 */
function strippedSource(file) {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

// ---------------------------------------------------------------------------
// 1. ⏻ 与窗口 × 是同一个确认（§4.3 S1 / F9 步 1）
// ---------------------------------------------------------------------------

test('shutdown: window x and the power button open the same confirm', async () => {
  // ⏻ 一侧：面板的入口（这里直接用状态机的 `open`，就是面板 `enter('power')` 走的那条）。
  const power = controllerWith();
  power.model.setSessions([session()]);
  power.model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  const fromPower = power.model.getSnapshot();
  assert.equal(fromPower.phase, SHUTDOWN_PHASE.confirm, '⏻ 进 P6 默认态');
  assert.equal(fromPower.cut.count, 1);

  // × 一侧：走 U24 的真实路由器（`shell/main.mjs` 的 `createCloseRouter`），它只认
  // `askNative` 的三选一；这里把「连主机一起关」接成渲染层的入口。
  const windowSide = controllerWith();
  windowSide.model.setSessions([session()]);
  const routes = [];
  const router = createCloseRouter({
    agentSessions: async () => 1,
    askNative: async () => 'shutdown',
    shutdownHost: async () => {
      // 「连主机一起关」= 打开同一个确认弹层，而不是由主进程直接发 host.shutdown。
      routes.push(windowSide.model.open({ entry: SHUTDOWN_ENTRY.windowClose, hostState: 'running' }));
      return { ok: true, value: {} };
    },
    warn: () => {},
  });
  assert.equal(await router.route(), 'shutdown');
  const fromWindow = windowSide.model.getSnapshot();
  assert.equal(fromWindow.phase, SHUTDOWN_PHASE.confirm, '窗口 × 也停在 P6 确认，而不是直接关');

  // 「同一个确认」= 同一张卡、同一份剪断清单、同一个退出按钮；只有 entry 记着谁点的。
  const sheetOf = (snapshot) => renderShutdownSheet(snapshot, { h, actions: {} });
  const powerSheet = sheetOf(fromPower);
  const windowSheet = sheetOf(fromWindow);
  assert.equal(powerSheet.props['data-sh-quit-sheet'], 'confirm');
  assert.equal(windowSheet.props['data-sh-quit-sheet'], 'confirm');
  assert.deepEqual(
    findAllNodes(powerSheet, (node) => node.props?.['data-sh-quit-row'] !== undefined)
      .map((node) => node.props['data-sh-quit-row']),
    findAllNodes(windowSheet, (node) => node.props?.['data-sh-quit-row'] !== undefined)
      .map((node) => node.props['data-sh-quit-row']),
    '两个入口列的是同一批会话',
  );
  assert.equal(
    findAllNodes(powerSheet, (node) => node.props?.['data-sh-quit-action'] === 'quit')[0].props.disabled,
    false,
  );
  assert.equal(
    findAllNodes(windowSheet, (node) => node.props?.['data-sh-quit-action'] === 'quit')[0].props.disabled,
    false,
  );
  assert.equal(fromPower.entry, 'power');
  assert.equal(fromWindow.entry, 'window-close');

  // 两个入口发的是**同一个**动作、**同一个**参数（S2 只有一个出口）。
  const asked = [];
  const request = async (model) => {
    await model.requestShutdown();
    return asked.at(-1);
  };
  const askPower = async () => {
    asked.length = 0;
    const model = createShutdownController({ rpc: async (action, params) => {
      asked.push({ action, params });
      return { ok: true, value: { accepted: true, total: 1 } };
    } });
    model.setSessions([session()]);
    model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
    return request(model);
  };
  const askWindow = async () => {
    asked.length = 0;
    const model = createShutdownController({ rpc: async (action, params) => {
      asked.push({ action, params });
      return { ok: true, value: { accepted: true, total: 1 } };
    } });
    model.setSessions([session()]);
    model.open({ entry: SHUTDOWN_ENTRY.windowClose, hostState: 'running' });
    return request(model);
  };
  assert.deepEqual(await askPower(), await askWindow(), '两个入口发出完全相同的请求');
  assert.equal(asked.at(-1).action, SHUTDOWN);
});

// ---------------------------------------------------------------------------
// 2. Agent 在用的警告条与计数（F9 步 3 / UI §4.7「有 agent 会话」）
// ---------------------------------------------------------------------------

test('shutdown: agent sessions show the cut warning and count', () => {
  const sessions = [
    session({ id: 'a1', name: 'COM3', displayName: 'COM3 · 115200', state: 'open', openedBy: 'agent' }),
    session({ id: 'a2', name: 'COM4', displayName: 'COM4 · 921600', state: 'open', openedBy: 'agent' }),
    // 人开的：进清单，但不进警告条的数。
    session({ id: 'h1', name: 'COM5', displayName: 'COM5 · 9600', state: 'open', openedBy: 'human', agent: '' }),
    // opening / closing 的 agent 会话：还在剪断范围里，但「Agent 在用」数是 **open** 的那批。
    session({ id: 'o1', name: 'COM6', displayName: 'COM6', state: 'opening', openedBy: 'agent' }),
    session({ id: 'c1', name: 'COM7', displayName: 'COM7', state: 'closing', openedBy: 'agent' }),
    // closed 不计（UI §4.7 剪断范围）。
    session({ id: 'x1', name: 'COM8', displayName: 'COM8', state: 'closed', openedBy: 'agent' }),
  ];
  const cut = cutListOf(sessions);
  assert.equal(cut.count, 5, 'closed 不计，其余 opening/open/closing 全在');
  assert.equal(cut.agentCount, 2, '只有 openedBy=agent 且 state=open 的算「Agent 在用」');
  assert.deepEqual(CUT_STATES, ['opening', 'open', 'closing']);

  const model = createShutdownController({ rpc: async () => ({ ok: true, value: {} }) });
  model.setSessions(sessions);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  const sheet = renderShutdownSheet(model.getSnapshot(), { h, actions: {} });

  const warning = findNode(sheet, (node) => node.props?.['data-sh-quit-warning'] !== undefined);
  assert.ok(warning, '有 agent 在用时要有警告条');
  assert.equal(warning.props['data-sh-quit-warning'], '2');
  assert.match(textOf(warning), /有 2 个 Agent 会话正在使用，退出会剪断它们/u);
  assert.equal(SHUTDOWN_TEXT.agentInUse, 'Agent 在用');

  // 同一批行打「Agent 在用」徽标：正好那两个 open 的 agent 会话。
  const badges = findAllNodes(sheet, (node) => node.props?.['data-sh-quit-agent'] !== undefined)
    .map((node) => node.props['data-sh-quit-agent']);
  assert.deepEqual(badges.sort(), ['a1', 'a2'], '清单行的「Agent 在用」徽标只落在 open 的 agent 行');

  // 分组：按 项目 ／ agent（UI §4.7）。
  const groups = findAllNodes(sheet, (node) => node.props?.['data-sh-quit-group'] !== undefined);
  assert.ok(groups.some((group) => textOf(group).includes('dsh-io-workbench ／ Claude Code')), '项目 ／ agent 分组头');
  assert.ok(groups.some((group) => textOf(group).includes('dsh-io-workbench ／ —')), '人开的会话归到无 agent 那一组');

  // 没有 agent 会话时**不出现**警告条（UI §4.7「默认（无 agent 会话）」）。
  const quiet = createShutdownController({ rpc: async () => ({ ok: true, value: {} }) });
  quiet.setSessions([session({ openedBy: 'human', agent: '' })]);
  quiet.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  const quietSheet = renderShutdownSheet(quiet.getSnapshot(), { h, actions: {} });
  assert.equal(findNode(quietSheet, (node) => node.props?.['data-sh-quit-warning'] !== undefined), null, '无 agent 会话不弹警告条');
  assert.equal(findNode(quietSheet, (node) => node.props?.['data-sh-quit-agent'] !== undefined), null);
});

// ---------------------------------------------------------------------------
// 3. 进度文案 done/total 只来自 host.stopping（§4.5 E2 / UI §4.7「退出中」）
// ---------------------------------------------------------------------------

test('shutdown: progress text is done/total from host.stopping', async () => {
  const { model, seam } = controllerWith([{ ok: true, value: { accepted: true, total: 3 } }]);
  model.setSessions([
    session({ id: 's1' }),
    session({ id: 's2', openedAt: 1001 }),
    session({ id: 's3', openedAt: 1002 }),
  ]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  await model.requestShutdown();

  assert.deepEqual(seam.calls[0], { action: SHUTDOWN, params: { reason: 'shell-quit' } });
  let snapshot = model.getSnapshot();
  assert.equal(snapshot.phase, SHUTDOWN_PHASE.stopping);
  assert.equal(snapshot.total, 3, '回执里的 total 是会话数');

  let button = findNode(renderShutdownSheet(snapshot, { h, actions: {} }),
    (node) => node.props?.['data-sh-quit-action'] === 'quit');
  assert.equal(textOf(button), '正在退出…（0/3）');
  assert.equal(button.props.disabled, true, '退出中按钮不可再点');
  assert.equal(SHUTDOWN_TEXT.progress(0, 3), '正在退出…（0/3）');

  // E2 每完成一个会话发一帧；进度只认这几个数，壳不自己数。
  model.onEvent({ type: 'host.stopping', data: { done: 1, total: 3, failed: 0 } });
  button = findNode(renderShutdownSheet(model.getSnapshot(), { h, actions: {} }),
    (node) => node.props?.['data-sh-quit-action'] === 'quit');
  assert.equal(textOf(button), '正在退出…（1/3）');

  model.onEvent({ type: 'host.stopping', data: { done: 2, total: 3, failed: 0 } });
  assert.match(textOf(findNode(renderShutdownSheet(model.getSnapshot(), { h, actions: {} }),
    (node) => node.props?.['data-sh-quit-action'] === 'quit')), /2\/3/u);

  model.onEvent({ type: 'host.stopping', data: { done: 3, total: 3, failed: 1 } });
  snapshot = model.getSnapshot();
  assert.equal(snapshot.done, 3);
  assert.equal(snapshot.failed, 1, '最后一帧的 failed 数被记住（N11）');
});

// ---------------------------------------------------------------------------
// 4. 60s 没有 host.stopped → P12（§4.3 S5 / F9 步 5 / UI §4.13）
// ---------------------------------------------------------------------------

test('shutdown: no host.stopped within 60s lands on P12 with the timeout reason', async () => {
  assert.equal(SHUTDOWN_TIMEOUT_MS, 60_000, 'S5 的 60s 就是协议表里的 HOST_SHUTDOWN_MS');
  assert.equal(SHUTDOWN_TIMEOUT_MS, TIMEOUTS.HOST_SHUTDOWN_MS);

  const { model, clock } = controllerWith([{ ok: true, value: { accepted: true, total: 1 } }]);
  model.setSessions([session()]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  await model.requestShutdown();
  assert.deepEqual(clock.armed, [60_000], '退出中挂上的就是 60s');

  // 59.9s 还没到点：仍在退出中。
  assert.equal(clock.advance(59_999), 0);
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.stopping);

  // 到点：停 P12 停止态，原因「退出超时」。
  assert.equal(clock.advance(1), 1);
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.phase, SHUTDOWN_PHASE.timeout);
  assert.equal(model.closeRequest(), null, '超时不是退出成功：不许关窗');

  const p12 = renderShutdownSheet(snapshot, { h, actions: { dismiss: () => {} } });
  assert.equal(p12.props['data-sh-p12'], 'timeout');
  assert.equal(p12.props['data-sh-p12-reason'], 'timeout');
  assert.equal(textOf(findNode(p12, (node) => node.props?.['data-sh-p12-title'] === 'true')), '主机已停止');
  assert.equal(textOf(findNode(p12, (node) => node.props?.['data-sh-p12-reason-text'] === 'true')),
    '退出超时：主机未在 60 秒内停止');
  assert.equal(SHUTDOWN_TEXT.p12Timeout, '退出超时：主机未在 60 秒内停止');

  // 60s 内收到 E3 `host.stopped`：弹层关、允许关窗，且不再超时。
  const fast = controllerWith([{ ok: true, value: { accepted: true, total: 1 } }]);
  fast.model.setSessions([session()]);
  fast.model.open({ entry: SHUTDOWN_ENTRY.windowClose, hostState: 'running' });
  await fast.model.requestShutdown();
  assert.equal(fast.model.onEvent({ type: 'host.stopped', data: { reason: 'shutdown' } }), true);
  assert.equal(fast.model.getSnapshot().phase, SHUTDOWN_PHASE.stopped);
  assert.deepEqual(fast.model.closeRequest(), { reason: 'shutdown' }, 'host.stopped 之后才关窗（S5）');
  assert.equal(fast.clock.advance(60_000), 0, '收到 stopped 后计时器已被清掉，不会再落 P12');
});

// ---------------------------------------------------------------------------
// 5. 壳对 agent 没有任何关主机的路径（§4.3「只有人能关」/ §4.4 A human-only）
// ---------------------------------------------------------------------------

test('shutdown: the shell never exposes any agent path to host.shutdown', () => {
  const shutdownModule = strippedSource(SHUTDOWN_MODULE);

  // ① 渲染层不自己声明 `client.kind`：S2 的判据由壳的令牌/通道给，payload 里只有 `reason`。
  assert.ok(!/kind\s*:\s*['"]shell['"]/u.test(shutdownModule), 'shutdown.js must not declare client.kind');
  assert.ok(!/\bclient\s*:\s*\{/u.test(shutdownModule), 'shutdown.js sends only {reason}: no client block at all');
  assert.ok(!/['"]shell['"]\s*,\s*kind/u.test(shutdownModule), 'no shell/kind pair anywhere in the renderer');
  assert.ok(/rpc\(HOST_SHUTDOWN_ACTION,\s*\{\s*reason:\s*'shell-quit'\s*\}\)/u.test(shutdownModule),
    'the one and only host.shutdown call carries a reason and nothing else');

  // ② 壳里没有第二个关机出口：不许杀进程、不许直接关主机进程。
  for (const file of ['../shell/main.mjs', '../client-src/ui/shutdown.js', '../client-src/ui/panel.js']) {
    const source = strippedSource(new URL(file, import.meta.url));
    for (const [pattern, why] of [
      [/process\.kill\s*\(/u, 'process.kill()'],
      [/\.kill\s*\(/u, 'child.kill()'],
      [/taskkill|SIGKILL|SIGTERM/iu, 'a platform kill command'],
    ]) {
      assert.ok(!pattern.test(source), `${file} must never carry ${why}`);
    }
  }

  // ③ MCP/工具面（agent 走的那条路）不暴露关机：工具表里没有 host.shutdown，也没有"关主机"
  //    这种工具。agent 能用的动作只从 host/agent-tool.js 的登记表里来。
  const agentTool = readFileSync(new URL('../host/agent-tool.js', import.meta.url), 'utf8');
  assert.ok(!agentTool.includes(SHUTDOWN), 'the agent tool surface must not carry host.shutdown');
  assert.ok(!/host\/human-only|shutdown|关主机/iu.test(strippedSource(new URL('../host/agent-tool.js', import.meta.url))),
    'no agent tool ever mentions shutting the host down');

  // ④ `host.shutdown` 只出现在**壳**这一侧（U24 主进程 + U29 渲染层），模型层与其余
  //    client-src 模块都没有它——渲染层之外没有第二个调用点，模型层更不可能替 agent 关机。
  //    动作名本身只许住在冻结表（G4），所以这里按"谁在拼这个动作"查：能拼出 `.shutdown`
  //    或整个名字的模块只有 `ui/shutdown.js`。
  const offenders = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.js')) continue;
      const relative = path.relative(path.join(HERE, '..', 'client-src'), full).split(path.sep).join('/');
      const code = strippedSource(full);
      if (code.includes(SHUTDOWN) || /['"]\.shutdown['"]/u.test(code)) offenders.push(relative);
    }
  };
  walk(path.join(HERE, '..', 'client-src'));
  assert.deepEqual(offenders, ['ui/shutdown.js'], 'host.shutdown 的调用点只有一处，且不在模型层');

  // ⑤ 面板的 ⏻ 是**人**的按钮：它只在有接缝、且由点击调用时进 P6；agent 拿不到它。
  const panel = strippedSource(new URL('../client-src/ui/panel.js', import.meta.url));
  assert.ok(panel.includes("'data-dsl-quit-power': 'true'"), 'the power button is a DOM button for the human');
  assert.ok(!panel.includes(SHUTDOWN), 'the panel reaches the host only through ui/shutdown');
});

// ---------------------------------------------------------------------------
// 6. 其余 P6/P12 状态（无会话 / 取消不发请求 / 失败错误条 / stopped 关窗）
// ---------------------------------------------------------------------------

test('shutdown: no cut sessions shows 当前没有会话 and keeps the quit button usable', async () => {
  const { model, seam } = controllerWith([{ ok: true, value: { accepted: true, total: 0 } }]);
  model.setSessions([session({ state: 'closed' })]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  const sheet = renderShutdownSheet(model.getSnapshot(), { h, actions: {} });
  assert.equal(textOf(findNode(sheet, (node) => node.props?.['data-sh-quit-empty'] === 'true')), '当前没有会话');
  assert.equal(findNode(sheet, (node) => node.props?.['data-sh-quit-row'] !== undefined), null, '没有会话行');
  const quit = findNode(sheet, (node) => node.props?.['data-sh-quit-action'] === 'quit');
  assert.equal(quit.props.disabled, false, '[退出主机] 直接可点');
  assert.equal(textOf(quit), '退出主机');

  await model.requestShutdown();
  assert.equal(seam.calls.length, 1, '无会话也照样发 host.shutdown（S2：total=0）');
});

test('shutdown: cancel, Esc and the overlay send no request', () => {
  const { model, seam } = controllerWith();
  model.setSessions([session()]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  const actions = {
    cancel: () => model.cancel(),
    quit: () => { void model.requestShutdown(); },
  };
  const sheet = renderShutdownSheet(model.getSnapshot(), { h, actions });

  // [取消]
  findNode(sheet, (node) => node.props?.['data-sh-quit-action'] === 'cancel').props.onClick();
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.idle, '取消关弹层');
  assert.equal(seam.calls.length, 0, '取消不发任何请求');

  // Esc
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  const escaped = [];
  renderShutdownSheet(model.getSnapshot(), { h, actions }).props.onKeyDown({ key: 'Escape', preventDefault: () => escaped.push(1) });
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.idle, 'Esc 关弹层');
  assert.deepEqual(escaped, [1], 'Esc 被消费掉');
  assert.equal(seam.calls.length, 0);

  // 点遮罩（target === currentTarget）；点卡片不算。
  model.open({ entry: SHUTDOWN_ENTRY.windowClose, hostState: 'running' });
  const overlay = renderShutdownSheet(model.getSnapshot(), { h, actions });
  overlay.props.onClick({ target: { card: true }, currentTarget: { overlay: true } });
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.confirm, '点卡片不关');
  overlay.props.onClick({ target: overlay.props, currentTarget: overlay.props });
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.idle, '点遮罩 = 取消');
  assert.equal(seam.calls.length, 0, '取消/Esc/遮罩都不发请求');
});

test('shutdown: a session that fails to close shows the error row with the failed count', async () => {
  const { model } = controllerWith([{ ok: true, value: { accepted: true, total: 2 } }]);
  model.setSessions([session({ id: 's1', displayName: 'COM3 · 115200' }), session({ id: 's2', openedAt: 1001 })]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  await model.requestShutdown();
  model.onEvent({ type: 'host.stopping', data: { done: 1, total: 2, failed: 0 } });

  // E8：单会话关不下去 → 弹层内 danger 错误条「退出失败：{name} 未能关闭」+ 原因 + [重试][取消]。
  // 失败前先让主机报一次 failed 数（N11：未关会话数随**最后一帧** E2 给出）。
  model.onEvent({ type: 'host.stopping', data: { done: 1, total: 2, failed: 1 } });
  model.failSession('s1', { code: 'session/close-timeout', message: '关闭超时' });
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.phase, SHUTDOWN_PHASE.stoppingFailed);
  const sheet = renderShutdownSheet(snapshot, { h, actions: {} });
  const error = findNode(sheet, (node) => node.props?.['data-sh-quit-error'] === 'true');
  assert.ok(error, '失败要有错误条');
  assert.match(textOf(error), /退出失败：COM3 · 115200 未能关闭/u);
  assert.equal(textOf(findNode(sheet, (node) => node.props?.['data-sh-quit-error-reason'] === 'true')),
    '原因：session/close-timeout · 关闭超时');
  assert.match(textOf(findNode(sheet, (node) => node.props?.['data-sh-quit-failed-count'] !== undefined)),
    /共 1 个会话未能关闭/u, 'E2 的 failed 数出现在错误条里');
  assert.ok(findNode(sheet, (node) => node.props?.['data-sh-quit-action'] === 'cancel'), '失败后 [取消] 回来');
  const retry = findNode(sheet, (node) => node.props?.['data-sh-quit-action'] === 'retry');
  assert.equal(textOf(retry), '重试');
  assert.equal(retry.props.className, 'sh-btn sh-btn-danger', '关机按钮是 danger');
  assert.equal(findNode(sheet, (node) => node.props?.['data-sh-quit-action'] === 'quit'), null, '失败态不再显示 [退出主机]');
});

test('shutdown: host.stopped closes the window, host-reported timeout lands on P12', async () => {
  const { model } = controllerWith([{ ok: true, value: { accepted: true, total: 1 } }]);
  const closed = [];
  model.subscribe(() => {
    const request = model.closeRequest();
    if (request !== null) closed.push(request);
  });
  model.setSessions([session()]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  assert.equal(closed.length, 0, 'P6 打开时不许关窗');
  await model.requestShutdown();
  assert.equal(closed.length, 0, '退出中不许关窗');
  model.onEvent({ type: 'host.stopped', data: { reason: 'shutdown' } });
  assert.deepEqual(closed, [{ reason: 'shutdown' }], 'host.stopped 之后关窗（F9 步 5）');

  // §4.3 S4 到点：主机自己发 `host.stopped{reason:'shutdown-timeout'}`，壳照样停 P12 并写明原因。
  const late = controllerWith([{ ok: true, value: { accepted: true, total: 1 } }]);
  late.model.setSessions([session()]);
  late.model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  await late.model.requestShutdown();
  late.model.onEvent({ type: 'host.stopped', data: { reason: 'shutdown-timeout' } });
  const p12 = renderShutdownSheet(late.model.getSnapshot(), { h, actions: {} });
  assert.equal(p12.props['data-sh-p12-reason'], 'shutdown-timeout');
  assert.equal(textOf(findNode(p12, (node) => node.props?.['data-sh-p12-reason-text'] === 'true')),
    '退出超时：主机未在 60 秒内停止');
});

test('shutdown: the exit machine refuses to close the sheet while stopping', async () => {
  const { model } = controllerWith((() => {
    const pending = [];
    return new Proxy(pending, { get: () => () => new Promise(() => {}) });
  })());
  model.setSessions([session()]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  void model.requestShutdown();
  // 退出中：取消无效、再开无效、遮罩不可点（UI §4.7「退出中」）。
  assert.equal(model.cancel(), model.getSnapshot());
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.stopping);
  const before = model.getSnapshot();
  model.open({ entry: SHUTDOWN_ENTRY.windowClose, hostState: 'running' });
  assert.equal(model.getSnapshot().phase, SHUTDOWN_PHASE.stopping, '退出中弹层不可关闭');
  assert.equal(model.getSnapshot().entry, before.entry, '也不换入口');
  model.onEvent({ type: 'host.state', data: { host: { state: 'stopping' } } });
  assert.equal(model.getSnapshot().hostState, 'stopping', 'E1 的 running→stopping 被收下');
});

test('shutdown: an agent cannot be the caller, and a rejection keeps the sheet with a reason', async () => {
  // 主机回了 `host/human-only`（令牌不是壳的）：壳不重试、不换身份，把原因摆出来等人。
  const { model, seam } = controllerWith([{ ok: false, error: { code: 'host/human-only', message: '只有人能关闭主机' } }]);
  model.setSessions([session()]);
  model.open({ entry: SHUTDOWN_ENTRY.power, hostState: 'running' });
  await model.requestShutdown();
  assert.equal(seam.calls[0].action, SHUTDOWN);
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.phase, SHUTDOWN_PHASE.stoppingFailed);
  const sheet = renderShutdownSheet(snapshot, { h, actions: {} });
  assert.match(textOf(findNode(sheet, (node) => node.props?.['data-sh-quit-error-reason'] === 'true')),
    /host\/human-only · 只有人能关闭主机/u);
  // 被拒之后重试仍是同一个动作、同一份参数（不因为失败就换个说法）。
  await model.requestShutdown();
  assert.deepEqual(seam.calls[1], seam.calls[0]);
});
