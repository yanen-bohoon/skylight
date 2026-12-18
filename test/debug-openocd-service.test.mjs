import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { createDeviceService } from '../host/device-service.js';
import {
  DEBUG_OPENOCD_FLAG,
  DEBUG_OPENOCD_PATH_ENV,
  createOpenOcdDebugService,
  debugOpenOcdEnabled,
  debugOpenOcdGateProblem,
} from '../host/debug-openocd-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { DRIVER_REGISTRY, DRIVERS } from '../host/driver-catalog.js';
import { ACTION_LIST } from '../host/protocol.js';
import { TOOL_NAMES } from '../host/mcp-face.js';
import { actionHarness } from './action-harness.mjs';

/**
 * D4：真实 OpenOCD 服务（Phase A 假工具）。走真分派器、真 DeviceService 与真
 * DebugSession，只把假 OpenOCD 进程当适配器；不接板、不跑真实 OpenOCD。
 */

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const HOME = join(tmpdir(), 'skylight-debug-d4-service');
const ENV = Object.freeze({
  [DEBUG_OPENOCD_FLAG]: '1',
  SKYLIGHT_HOME: HOME,
  [DEBUG_OPENOCD_PATH_ENV]: process.execPath,
});
const OPEN_VALUE = Object.freeze({
  source: 'openocd',
  toolVersion: 'v0.12.0-esp32-20240318',
  mac: MAC,
  deviceId: DEVICE,
  endpointLocator: `usb-jtag://303A:1001/${MAC}`,
  target: 'esp32s3.cpu0',
  targets: ['esp32s3.cpu0', 'esp32s3.cpu1'],
  cpu0Reachable: true,
  cpu0Examined: true,
  cpu1Examination: 'failed',
  dualCoreClaim: false,
  resetCause: { code: 21, text: 'USB UART reset' },
  haltedDuringConnect: true,
  haltedPc: '0x42015a50',
  tclPort: 4567,
  pid: 4242,
});

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
});

function fakeFactory(mode = 'normal', envOverride = {}, adapterOptions = {}) {
  const created = [];
  const factory = () => {
    const adapter = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: { ...process.env, FAKE_OPENOCD_MODE: mode, ...envOverride },
      requestTimeoutMs: 1_000,
      startupTimeoutMs: 5_000,
      connectTimeoutMs: 1_000,
      closeGraceMs: 300,
      killWaitMs: 2_000,
      ...adapterOptions,
    });
    created.push(adapter);
    adapters.add(adapter);
    return adapter;
  };
  return { factory, created };
}

function makeHarness({ enabled = true, env = ENV, factory = null, closeTimeoutMs = undefined, audit = null } = {}) {
  const devices = createDeviceService({ now: () => T0 });
  const debugOpenocd = createOpenOcdDebugService({
    enabled,
    devices,
    env,
    now: () => T0,
    adapterFactory: factory,
    audit,
    ...closeTimeoutMs === undefined ? {} : { closeTimeoutMs },
  });
  const harness = actionHarness({ services: { devices, debugOpenocd }, now: () => T0 });
  const call = (params, operationId = null) => harness.dispatcher.dispatchShell(
    {
      action: 'debug.openocd',
      params: { projectKey: PROJECT, ...params },
      client: { kind: 'shell', pid: 1 },
    },
    { token: harness.clients.rootToken, ...operationId === null ? {} : { operationId } },
  );
  return {
    devices,
    debugOpenocd,
    call,
    callShell: harness.callShell,
    publicCall: harness.call,
    dispatcher: harness.dispatcher,
    clients: harness.clients,
  };
}

async function until(predicate, label, timeoutMs = 4_000) {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

const connectResult = (port) => new Promise((resolve) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const timer = setTimeout(() => { socket.destroy(); resolve('timeout'); }, 1_000);
  socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve('open'); });
  socket.once('error', (error) => { clearTimeout(timer); resolve(error?.code ?? 'error'); });
});

test('D4 debug.openocd: F7 壳能力声明；公开 41 动作、17 个 MCP 工具（含 v2.0 五工具）', () => {
  const capability = DRIVER_REGISTRY.getCapability('debug.openocd');
  assert.ok(capability !== null);
  assert.equal(capability.action, null);
  assert.deepEqual([...capability.entries], ['shell']);
  assert.deepEqual({ ...capability.requires }, { humanTerminalInput: true });
  assert.equal(capability.mcp, null);
  assert.equal(capability.front, null);
  assert.equal(DRIVER_REGISTRY.actionRowFor('debug.openocd'), null);
  assert.equal(DRIVER_REGISTRY.mcpMapping().some((entry) => entry.capability === 'debug.openocd'), false);
  assert.ok(DRIVERS.some((driver) => driver.id === 'debug-openocd'));
  assert.equal(ACTION_LIST.length, 41);
  assert.equal(TOOL_NAMES.length, 17);
  assert.deepEqual(TOOL_NAMES.filter((name) => name.startsWith('debug_')), ['debug_session', 'debug_inspect', 'debug_control', 'debug_trace', 'debug_experiment']);
});

test('D4 门禁：三条缺一不可；真实用户根/相对路径/与 sim 同开都拒绝', () => {
  assert.equal(debugOpenOcdEnabled({}), false);
  assert.equal(debugOpenOcdEnabled({ [DEBUG_OPENOCD_FLAG]: '1' }), false);
  assert.equal(debugOpenOcdEnabled({ [DEBUG_OPENOCD_FLAG]: '1', SKYLIGHT_HOME: HOME }), false, '缺工具路径');
  assert.equal(debugOpenOcdEnabled({ [DEBUG_OPENOCD_FLAG]: '1', SKYLIGHT_HOME: HOME, [DEBUG_OPENOCD_PATH_ENV]: 'relative/openocd.exe' }), false, '相对路径');
  assert.equal(debugOpenOcdEnabled({ [DEBUG_OPENOCD_FLAG]: '1', SKYLIGHT_HOME: homedir(), [DEBUG_OPENOCD_PATH_ENV]: process.execPath }), false, '真实用户根');
  assert.equal(debugOpenOcdEnabled({ ...ENV, SKYLIGHT_DEBUG_SIM: '1' }), false, '与 sim 互斥');
  assert.equal(debugOpenOcdEnabled(ENV), true);
  assert.match(debugOpenOcdGateProblem({}), /SKYLIGHT_DEBUG_OPENOCD/);
});

test('D4 默认关闭：stats 全 0、open 回 device/unsupported、不注册设备/不建适配器', async () => {
  let created = 0;
  const { debugOpenocd, call, devices } = makeHarness({
    enabled: false,
    factory: () => { created += 1; return null; },
  });
  const stats = await call({ command: 'stats' });
  assert.equal(stats.ok, true);
  assert.equal(stats.value.enabled, false);
  for (const key of ['sessions', 'timers', 'listeners', 'processes', 'pending']) {
    assert.equal(stats.value[key], 0, key);
  }
  const open = await call({ command: 'open' });
  assert.equal(open.ok, false);
  assert.equal(open.error.code, 'device/unsupported');
  assert.equal(open.error.details.reason, 'debug-openocd-disabled');
  assert.equal(created, 0, '默认关闭不得构造适配器');
  assert.deepEqual(devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices, []);
  await debugOpenocd.dispose();

  // enabled:true 但没有三条门（例如缺工具路径）时仍然是 disabled，不能靠构造参数绕过。
  let bypassCreated = 0;
  const bypass = makeHarness({
    enabled: true,
    env: {},
    factory: () => { bypassCreated += 1; return null; },
  });
  assert.equal(bypass.debugOpenocd.stats().enabled, false);
  const bypassOpen = await bypass.call({ command: 'open' });
  assert.equal(bypassOpen.ok, false);
  assert.equal(bypassOpen.error.code, 'device/unsupported');
  assert.equal(bypassOpen.error.details.reason, 'debug-openocd-disabled');
  assert.equal(bypassCreated, 0, '门禁失败不得构造适配器');
  await bypass.debugOpenocd.dispose();
});

test('D4 open→state→run→read→close：真实身份/六轴/operation id/资源归零', async () => {
  const { factory, created } = fakeFactory('normal');
  const { debugOpenocd, call, callShell, devices } = makeHarness({ factory });
  const open = await call({ command: 'open' }, 'op-d4-open-1');
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.value.source, 'openocd');
  assert.equal(open.value.simulated, false);
  assert.equal(open.value.target.mac, MAC);
  assert.equal(open.value.target.deviceId, DEVICE);
  assert.equal(open.value.target.endpointLocator, `usb-jtag://303A:1001/${MAC}`);
  assert.equal(open.value.target.dualCoreClaim, false);
  assert.equal(open.value.target.cpu1Examination, 'failed');
  assert.equal(open.value.target.serialRelation.unified, false, '调试端点与串口端点不合并');
  assert.equal(open.value.endpoint.locator, `usb-jtag://303A:1001/${MAC}`);
  assert.equal(open.value.device.binding, 'confirmed');
  assert.equal(open.value.run.outcome, 'running');
  assert.equal(open.value.summary.source, 'openocd');
  assert.equal(open.value.summary.simulated, false);
  assert.equal(open.value.summary.restartRequired, false);
  for (const axis of ['interface', 'probe', 'target', 'cpu', 'occupancy']) {
    assert.equal(open.value.device.axes[axis].source, 'openocd', `${axis} 必须标真实来源`);
  }
  assert.equal(open.value.device.axes.cpu.value, 'halted');
  assert.equal(open.value.device.axes.occupancy.value, 'busy');
  assert.equal(created.length, 1);
  const pid = created[0].stats().pid;
  const port = created[0].stats().tclPort;
  assert.equal(created[0].stats().processes, 1);
  assert.equal(await connectResult(port), 'open');

  const afterOpen = await call({ command: 'state', deviceId: DEVICE });
  assert.equal(afterOpen.value.summary.command, null);
  const feedbackOpen = (await callShell('devices.state', { deviceId: DEVICE })).value.recent.feedback;
  assert.match(feedbackOpen.text, /op-d4-open-1/);
  assert.match(feedbackOpen.text, /action=debug\.open/);
  assert.match(feedbackOpen.text, /source=openocd/);
  assert.ok(feedbackOpen.text.indexOf('op-d4-open-1') < 52, 'operation id 必须在 52ch 截断前可见');

  const run = await call({ command: 'run', deviceId: DEVICE }, 'op-d4-run-1');
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.value.halted, true);
  assert.equal(run.value.resumed, true);
  assert.deepEqual(run.value.registers, { pc: '0x42015a2b', ps: '0x00060920', a1: '0x3fcdb1a0' });
  assert.equal(run.value.operationId, 'op-d4-run-1');
  assert.equal(run.value.deviceId, DEVICE);
  assert.equal(run.value.device.axes.cpu.value, 'running');
  assert.equal(run.value.device.axes.occupancy.value, 'busy');

  const state = await call({ command: 'state', deviceId: DEVICE });
  assert.equal(state.value.summary.command.operationId, 'op-d4-run-1');
  assert.equal(state.value.summary.command.state, 'succeeded');
  assert.deepEqual(state.value.summary.progress, { step: 1, steps: 1, percent: 100 });
  assert.equal(state.value.target.mac, MAC);
  assert.equal(state.value.restartRequired, false);
  const feedbackRun = (await callShell('devices.state', { deviceId: DEVICE })).value.recent.feedback;
  assert.match(feedbackRun.text, /op-d4-run-1/);
  assert.match(feedbackRun.text, /action=debug\.run/);
  assert.match(feedbackRun.text, /phase=succeeded/);
  assert.match(feedbackRun.text, /progress=1\/1/);
  assert.match(feedbackRun.text, /source=openocd/);

  const read = await call({ command: 'read', deviceId: DEVICE, cursor: 0 });
  assert.deepEqual(read.value.entries.map((entry) => entry.phase), ['started', 'progress', 'succeeded']);
  assert.deepEqual([...new Set(read.value.entries.map((entry) => entry.operationId))], ['op-d4-run-1']);

  const close = await call({ command: 'close', deviceId: DEVICE }, 'op-d4-close-1');
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.closed, true);
  assert.equal(close.value.summary.state, 'closed');
  assert.equal(close.value.summary.restartRequired, false);
  assert.equal(close.value.targetState, 'unverified');
  assert.equal(close.value.occupancy, 'idle');
  const afterClose = (await callShell('devices.state', { deviceId: DEVICE })).value;
  assert.equal(afterClose.axes.cpu.value, 'unknown');
  assert.equal(afterClose.axes.cpu.unavailableReason, 'debug-closed');
  assert.equal(afterClose.axes.occupancy.value, 'idle');
  assert.match(afterClose.recent.feedback.text, /op-d4-run-1/, '关闭后既有摘要仍能看见最后一个 operation id');
  await until(() => debugOpenocd.stats().processes === 0, 'adapter process released');
  assert.deepEqual(
    {
      sessions: debugOpenocd.stats().sessions,
      timers: debugOpenocd.stats().timers,
      listeners: debugOpenocd.stats().listeners,
      processes: debugOpenocd.stats().processes,
      pending: debugOpenocd.stats().pending,
    },
    { sessions: 0, timers: 0, listeners: 0, processes: 0, pending: 0 },
  );
  await until(() => !pidAlive(pid), 'pid gone');
  await until(async () => (await connectResult(port)) !== 'open', 'tcl listener gone');
  const afterRun = await call({ command: 'run', deviceId: DEVICE }, 'op-d4-after-close');
  assert.equal(afterRun.ok, false);
  assert.equal(afterRun.error.code, 'session/closed');
  await debugOpenocd.dispose();
});

test('D4 probe 在途 close/cancel 两次：取消终态同一 operation id；resume 未确认时 occupancy 不写 idle', async () => {
  const { factory, created } = fakeFactory('hang-resume');
  const { debugOpenocd, call, callShell, devices } = makeHarness({ factory });
  const open = await call({ command: 'open' }, 'op-d4-open-2');
  assert.equal(open.ok, true, JSON.stringify(open));
  const running = call({ command: 'run', deviceId: DEVICE }, 'op-d4-cancel-1');
  await until(() => /\[fake\] cmd resume/.test(created[0].output().stderr), 'probe reached resume');
  const state = await call({ command: 'state', deviceId: DEVICE });
  assert.equal(state.value.summary.command.operationId, 'op-d4-cancel-1');
  assert.equal(state.value.summary.command.state, 'running');
  const first = await call({ command: 'cancel', deviceId: DEVICE, operationId: 'op-d4-cancel-1' }, 'op-d4-cancel-a');
  assert.equal(first.value.cancel.cancelled, true);
  assert.equal(first.value.cancel.operationId, 'op-d4-cancel-1');
  const second = await call({ command: 'cancel', deviceId: DEVICE, operationId: 'op-d4-cancel-1' }, 'op-d4-cancel-b');
  assert.equal(second.value.cancel.cancelled, true);
  assert.equal(second.value.cancel.alreadyRequested, true);
  const terminal = await running;
  assert.equal(terminal.ok, false);
  assert.equal(terminal.cancelled, true);
  assert.equal(terminal.error.code, 'session/aborted');
  assert.equal(terminal.error.details.operationId, 'op-d4-cancel-1');
  const feedback = (await callShell('devices.state', { deviceId: DEVICE })).value.recent.feedback;
  assert.match(feedback.text, /op-d4-cancel-1/);
  assert.match(feedback.text, /phase=cancelled/);

  const close = await call({ command: 'close', deviceId: DEVICE }, 'op-d4-close-2');
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.targetState, 'unknown', 'resume 未确认不能假装目标状态已知');
  assert.equal(close.value.occupancy, 'unknown', '关闭不能宣布 idle');
  const afterClose = (await callShell('devices.state', { deviceId: DEVICE })).value;
  assert.equal(afterClose.axes.occupancy.value, 'unknown');
  assert.equal(afterClose.axes.occupancy.unavailableReason, 'outcome-unknown');
  assert.equal(debugOpenocd.stats().processes, 0);
  assert.equal(debugOpenocd.stats().pending, 0);
  await debugOpenocd.dispose();
});

test('D4 generation 不匹配：device/stale，且没有真的发 probe 命令', async () => {
  const { factory } = fakeFactory('normal');
  const { debugOpenocd, call } = makeHarness({ factory });
  const open = await call({ command: 'open' });
  assert.equal(open.ok, true);
  const run = await call({ command: 'run', deviceId: DEVICE, generation: 99 }, 'op-d4-stale');
  assert.equal(run.ok, false);
  assert.equal(run.error.code, 'device/stale');
  assert.equal(run.error.details.operationId, 'op-d4-stale');
  const state = await call({ command: 'state', deviceId: DEVICE });
  assert.equal(state.value.summary.command, null, '控制复核失败时没有会话命令');
  assert.equal(state.value.summary.counters.commands, 0);
  await call({ command: 'close', deviceId: DEVICE });
  await debugOpenocd.dispose();
});

test('D4 adapterFactory 抛错/接口不完整：open 失败但设备记录不出现、stats 全 0', async () => {
  const thrown = makeHarness({ factory: () => { throw new Error('factory exploded'); } });
  const failed = await thrown.call({ command: 'open' }, 'op-d4-open-throw');
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'device/unsupported');
  assert.equal(failed.error.details.reason, 'adapter-create-failed');
  assert.equal(thrown.debugOpenocd.stats().sessions, 0);
  assert.equal(thrown.debugOpenocd.stats().processes, 0);
  assert.deepEqual(thrown.devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices, []);
  await thrown.debugOpenocd.dispose();

  const invalid = makeHarness({ factory: () => ({}) });
  const rejected = await invalid.call({ command: 'open' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'device/unsupported');
  assert.equal(rejected.error.details.reason, 'adapter-invalid');
  assert.equal(invalid.debugOpenocd.stats().sessions, 0);
  await invalid.debugOpenocd.dispose();
});

test('D4 关闭超时进入隔离态：isolated 摘要明确 restart-host，不写 idle、不再当 closed', async () => {
  const hung = {
    request({ method }) {
      if (method === 'open') return Promise.resolve({ ok: true, value: { ...OPEN_VALUE } });
      if (method === 'status') return Promise.resolve({ ok: true, value: { targets: [...OPEN_VALUE.targets], cpu0Reachable: true } });
      return new Promise(() => {});
    },
    close() {
      return new Promise(() => {});
    },
    stats() {
      return { timers: 0, listeners: 0, processes: 0, pending: 1, targetStateUnknown: false };
    },
  };
  const { debugOpenocd, call, devices } = makeHarness({ factory: () => hung, closeTimeoutMs: 60 });
  const open = await call({ command: 'open' });
  assert.equal(open.ok, true);
  const closed = await call({ command: 'close', deviceId: DEVICE }, 'op-d4-close-isolated');
  assert.equal(closed.ok, false);
  assert.equal(closed.error.code, 'device/outcome-unknown');
  assert.equal(closed.error.details.reason, 'close-timeout');
  assert.equal(closed.error.details.restartRequired, true);
  assert.equal(closed.error.details.recovery, 'restart-host');
  const state = await call({ command: 'state', deviceId: DEVICE });
  assert.equal(state.value.summary.state, 'isolated');
  assert.equal(state.value.summary.restartRequired, true);
  assert.equal(state.value.summary.recovery, 'restart-host');
  assert.equal(state.value.device.axes.occupancy.value, 'unknown');
  assert.equal(state.value.device.axes.occupancy.unavailableReason, 'close-timeout');
  const run = await call({ command: 'run', deviceId: DEVICE }, 'op-d4-isolated-run');
  assert.equal(run.ok, false);
  assert.equal(run.error.code, 'device/outcome-unknown', '隔离态不能再当 closed');
  assert.equal(run.error.details.restartRequired, true);
  assert.equal(run.error.details.recovery, 'restart-host');
  await debugOpenocd.dispose();
});

test('D4 审计只复用 runs.create；公开动作面/项目令牌都到不了 debug.openocd', async () => {
  const rows = [];
  const audit = { async recordBestEffort(row) { rows.push(row); return row; } };
  const { factory } = fakeFactory('normal');
  const { debugOpenocd, call, callShell, publicCall, clients } = makeHarness({ factory, audit });
  const open = await call({ command: 'open' });
  assert.equal(open.ok, true);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'runs.create');
  assert.equal(rows[0].sessionType, 'device');
  assert.equal(rows[0].project, PROJECT);
  assert.deepEqual(rows[0].details, { runId: open.value.run.runId, deviceId: DEVICE });

  const projectToken = clients.register({ kind: 'cli', projectKey: PROJECT }).token;
  const denied = await callShell('debug.openocd', { command: 'stats', projectKey: PROJECT }, { token: projectToken });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'host/unauthorized');
  const viaPublic = await publicCall('debug.openocd', { command: 'stats', projectKey: PROJECT });
  assert.equal(viaPublic.ok, false);
  assert.equal(viaPublic.error.code, 'host/internal');
  await call({ command: 'close', deviceId: DEVICE });
  await debugOpenocd.dispose();
});

test('D4 N7：no-connect-halt 时 cpu 不误写 running/halted，close 仍归零', async () => {
  const { factory } = fakeFactory('no-connect-halt', {}, { connectionLogSettleMs: 100 });
  const { debugOpenocd, call, callShell } = makeHarness({ factory });
  const open = await call({ command: 'open' }, 'op-d4-no-halt');
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.value.target.haltedDuringConnect, false);
  assert.equal(open.value.target.resetCause, null);
  assert.equal(open.value.device.axes.cpu.value, 'unknown');
  assert.equal(open.value.device.axes.cpu.unavailableReason, 'cpu-state-not-observed');
  const state = (await callShell('devices.state', { deviceId: DEVICE })).value;
  assert.equal(state.axes.cpu.value, 'unknown');
  assert.equal(state.axes.target.value, 'reachable');
  const close = await call({ command: 'close', deviceId: DEVICE });
  assert.equal(close.ok, true);
  assert.deepEqual(
    {
      sessions: debugOpenocd.stats().sessions,
      timers: debugOpenocd.stats().timers,
      listeners: debugOpenocd.stats().listeners,
      processes: debugOpenocd.stats().processes,
      pending: debugOpenocd.stats().pending,
    },
    { sessions: 0, timers: 0, listeners: 0, processes: 0, pending: 0 },
  );
  await debugOpenocd.dispose();
});

test('D4 N7：crash-on-open 不建会话/设备，进程回收且不进入 stranded', async () => {
  const { factory } = fakeFactory('crash-on-open');
  const { debugOpenocd, call, devices } = makeHarness({ factory });
  const open = await call({ command: 'open' }, 'op-d4-crash');
  assert.equal(open.ok, false);
  assert.equal(open.error.code, 'device/outcome-unknown');
  assert.ok(
    ['tool-crashed', 'tcl-link-closed'].includes(open.error.details.reason),
    `unexpected crash reason: ${open.error.details.reason}`,
  );
  assert.equal(open.error.details.operationId, 'op-d4-crash');
  assert.equal(debugOpenocd.stats().sessions, 0);
  assert.equal(debugOpenocd.stats().processes, 0);
  assert.equal(debugOpenocd.stats().stranded, 0);
  assert.deepEqual(devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices, []);
  await debugOpenocd.dispose();
});

test('D4 N3：open 失败且清理失败时保留 stranded 记录，stats 不丢进程，后续 open 拒绝', async () => {
  const strandedStub = {
    request({ method }) {
      if (method === 'open') {
        return Promise.resolve({ ok: true, value: { ...OPEN_VALUE, mac: null, deviceId: null } });
      }
      return new Promise(() => {});
    },
    close() {
      return Promise.resolve({ ok: false, reason: 'kill-failed' });
    },
    stats() {
      return { timers: 0, listeners: 0, processes: 1, pending: 0, targetStateUnknown: false };
    },
  };
  const { debugOpenocd, call } = makeHarness({ factory: () => strandedStub });
  const open = await call({ command: 'open' }, 'op-d4-stranded');
  assert.equal(open.ok, false);
  assert.equal(open.error.code, 'device/outcome-unknown');
  assert.equal(open.error.details.reason, 'open-failed-cleanup-failed');
  assert.equal(open.error.details.restartRequired, true);
  assert.equal(open.error.details.recovery, 'restart-host');
  assert.equal(open.error.details.operationId, 'op-d4-stranded');
  assert.equal(debugOpenocd.stats().stranded, 1);
  assert.equal(debugOpenocd.stats().processes, 1, '清理失败仍在的进程不能从 stats 丢掉');
  const second = await call({ command: 'open' }, 'op-d4-stranded-2');
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'device/busy');
  assert.equal(second.error.details.reason, 'stranded-adapter');
  assert.equal(second.error.details.restartRequired, true);
  await debugOpenocd.dispose();
});

test('D4 错误码只用既有 device/* / session/* 前缀', async () => {
  const { factory } = fakeFactory('no-examine', {}, { startupTimeoutMs: 300 });
  const { debugOpenocd, call } = makeHarness({ factory });
  const open = await call({ command: 'open' });
  assert.equal(open.ok, false);
  assert.ok(['device/', 'session/'].some((prefix) => open.error.code.startsWith(prefix)), open.error.code);
  for (const result of [open]) {
    assert.ok(!/^(host|ssh|flash|tool|logs|port|terminal)\//.test(result.error?.code ?? ''), result.error?.code);
  }
  await debugOpenocd.dispose();
});
