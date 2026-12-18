import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { actionHarness } from './action-harness.mjs';
import { createDeviceService } from '../host/device-service.js';
import { createDebugService, debugSimEnabled } from '../host/debug-service.js';
import { DRIVER_REGISTRY, DRIVERS } from '../host/driver-catalog.js';
import { ACTION_LIST } from '../host/protocol.js';
import { TOOL_NAMES } from '../host/mcp-face.js';

/**
 * D1：模拟调试能力（F7 shell-only，默认关闭）+ DebugService 的绑定/代次/取消/关闭。
 * 走真分派器与真 DeviceService，只把模拟调试服务当被测对象；不启动 Host/窗口。
 */

const T0 = 1_760_000_000_000;
const PROJECT = 'project-a';

const until = async (predicate, label, timeoutMs = 3000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

function makeHarness({
  enabled = true,
  devices = null,
  audit = null,
  now = () => T0,
  adapterFactory = null,
  closeTimeoutMs = undefined,
} = {}) {
  const deviceService = devices ?? createDeviceService({ now });
  const debug = createDebugService({
    enabled,
    devices: deviceService,
    audit,
    now,
    adapterFactory,
    ...closeTimeoutMs === undefined ? {} : { closeTimeoutMs },
  });
  const harness = actionHarness({ services: { devices: deviceService, debug }, now });
  return { devices: deviceService, debug, ...harness };
}

test('D1 sim.debug: F7 壳能力声明；公开 41 动作、17 个 MCP 工具（含 v2.0 五工具）', () => {
  const capability = DRIVER_REGISTRY.getCapability('sim.debug');
  assert.ok(capability !== null, 'sim.debug 必须经 F7 契约注册');
  assert.equal(capability.action, null, '不占公开动作');
  assert.deepEqual([...capability.entries], ['shell'], '只有壳入口');
  assert.deepEqual({ ...capability.requires }, { humanTerminalInput: true }, 'root + shell 才可达');
  assert.equal(capability.mcp, null, '不新增 MCP 工具');
  assert.equal(capability.front, null, '不改前端调用面');
  assert.equal(DRIVER_REGISTRY.actionRowFor('sim.debug'), null, '动作面没有它');
  assert.equal(DRIVER_REGISTRY.mcpMapping().some((entry) => entry.capability === 'sim.debug'), false);
  assert.ok(DRIVERS.some((driver) => driver.id === 'debug-sim'));
  assert.equal(ACTION_LIST.length, 41);
  assert.equal(TOOL_NAMES.length, 17);
  assert.deepEqual(TOOL_NAMES.filter((name) => name.startsWith('debug_')), ['debug_session', 'debug_inspect', 'debug_control', 'debug_trace', 'debug_experiment']);
});

test('D1 sim.debug: 默认关闭时只回既有 device/unsupported，不建会话/计时器/设备', async () => {
  const isolatedHome = join(tmpdir(), 'skylight-debug-gate');
  assert.equal(debugSimEnabled({}), false);
  assert.equal(debugSimEnabled({ SKYLIGHT_DEBUG_SIM: '1' }), false, '没有隔离 SKYLIGHT_HOME 不启用');
  assert.equal(debugSimEnabled({ SKYLIGHT_DEBUG_SIM: '1', SKYLIGHT_HOME: isolatedHome }), true);
  assert.equal(debugSimEnabled({ SKYLIGHT_DEBUG_SIM: '1', SKYLIGHT_HOME: homedir() }), false, '真实用户根不启用');
  assert.equal(debugSimEnabled({ SKYLIGHT_DEBUG_SIM: '1', SKYLIGHT_HOME: 'relative/home' }), false, '相对路径不启用');

  const devices = createDeviceService({ now: () => T0 });
  const debug = createDebugService({ enabled: false, devices, now: () => T0 });
  const { callShell } = actionHarness({ services: { devices, debug }, now: () => T0 });
  const probe = await callShell('sim.debug', { command: 'probe', projectKey: PROJECT });
  assert.equal(probe.ok, false);
  assert.equal(probe.error.code, 'device/unsupported');
  assert.equal(probe.error.details.reason, 'debug-sim-disabled');
  const open = await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(open.ok, false);
  assert.equal(open.error.code, 'device/unsupported');
  assert.deepEqual(debug.stats(), {
    enabled: false, sessions: 0, totalSessions: 0, timers: 0, listeners: 0, processes: 0, pending: 0,
  });
  assert.deepEqual(devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices, [], '没有创建模拟设备');
  await debug.dispose();
});

test('D1 sim.debug: 壳入口可 open/run/cancel/close；同一 operation id 出现在进度、取消与摘要', async () => {
  const { devices, debug, callShell, dispatcher, clients } = makeHarness();
  const open = await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(open.ok, true);
  assert.equal(open.value.simulated, true);
  assert.equal(open.value.summary.sessionId, 'sim-debug-1');
  assert.equal(open.value.summary.endpointId, 'sim-probe:board-sim');
  assert.equal(open.value.endpoint.generation, 1);
  assert.equal(open.value.device.binding, 'confirmed');
  assert.equal(open.value.run.outcome, 'running');

  // 六轴观测写进既有设备摘要，来源明确是模拟。
  const axes = open.value.device.axes;
  for (const axis of ['interface', 'probe', 'target', 'cpu', 'occupancy']) {
    assert.equal(axes[axis].source, 'sim:debug', `${axis} 必须标模拟来源`);
  }
  assert.equal(axes.probe.value, 'available');
  assert.equal(axes.target.value, 'reachable');
  assert.equal(axes.cpu.value, 'running');

  // 先用一条长命令占住会话，再取消：run 的终态必须带同一个操作号。
  const running = dispatcher.dispatchShell(
    { action: 'sim.debug', params: { command: 'run', projectKey: PROJECT, deviceId: 'board-sim', steps: 20, intervalMs: 25 }, client: { kind: 'shell', pid: 1 } },
    { token: clients.rootToken, operationId: 'op-d1-run-1' },
  );
  await until(() => dispatcher.operationStats().active === 1, 'run operation active');
  let state = null;
  const progressStarted = Date.now();
  while (Date.now() - progressStarted < 3000) {
    state = await callShell('sim.debug', { command: 'state', projectKey: PROJECT, deviceId: 'board-sim' });
    if (state.ok === true && state.value.summary.command?.operationId === 'op-d1-run-1'
      && state.value.summary.progress?.step >= 1) break;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(state?.ok, true);
  assert.equal(state.value.summary.command?.operationId, 'op-d1-run-1');
  assert.equal(state.value.summary.simulated, true);
  const cancel = await callShell('sim.debug', { command: 'cancel', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.value.cancel.cancelled, true);
  assert.equal(cancel.value.cancel.operationId, 'op-d1-run-1');

  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(result.error.details.operationId, 'op-d1-run-1');
  assert.deepEqual(dispatcher.operationStats(), { active: 0, retained: 1, timers: 0, listeners: 0 });

  const read = await callShell('sim.debug', { command: 'read', projectKey: PROJECT, deviceId: 'board-sim', cursor: 0 });
  assert.equal(read.ok, true);
  assert.ok(read.value.entries.some((entry) => entry.operationId === 'op-d1-run-1'));
  assert.ok(read.value.entries.some((entry) => entry.phase === 'cancel-requested'));

  const closed = await callShell('sim.debug', { command: 'close', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(closed.ok, true);
  assert.equal(closed.value.closed, true);
  assert.equal(closed.value.summary.state, 'closed');
  assert.equal(closed.value.summary.simulated, true);
  assert.deepEqual(debug.stats(), {
    enabled: true, sessions: 0, totalSessions: 1, timers: 0, listeners: 0, processes: 0, pending: 0,
  });
  const runEvidence = devices.runsEvidence({ scope: { level: 'project', projectKey: PROJECT }, runId: open.value.run.runId });
  assert.equal(runEvidence.run.outcome, 'stopped', '关闭会话时 Run 收尾，不留下永远 running 的记录');
  // 关闭后同一设备再开命令按既有 session/closed 拒绝，不偷偷重开。
  const after = await callShell('sim.debug', { command: 'run', projectKey: PROJECT, deviceId: 'board-sim', steps: 1 });
  assert.equal(after.ok, false);
  assert.equal(after.error.code, 'session/closed');
  const afterState = await callShell('sim.debug', { command: 'state', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(afterState.ok, true);
  assert.equal(afterState.value.summary.state, 'closed');
  assert.equal(afterState.value.device.axes.occupancy.value, 'idle');
  assert.equal(afterState.value.device.axes.occupancy.source, 'sim:debug');
  await debug.dispose();
});

test('D1 sim.debug: 调用方期限到点走统一 timeout 终态，计时器/监听归零', async () => {
  const { debug, callShell, dispatcher, clients } = makeHarness();
  await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-deadline' });
  const result = await dispatcher.dispatchShell(
    { action: 'sim.debug', params: { command: 'run', projectKey: PROJECT, deviceId: 'board-deadline', steps: 8, intervalMs: 100 }, client: { kind: 'shell', pid: 1 } },
    { token: clients.rootToken, operationId: 'op-d1-deadline', deadlineAt: T0 + 60 },
  );
  assert.equal(result.ok, false);
  assert.equal(result.timeout, true);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(result.error.details.reason, 'deadline');
  assert.equal(result.error.details.operationId, 'op-d1-deadline');
  assert.deepEqual(dispatcher.operationStats(), { active: 0, retained: 1, timers: 0, listeners: 0 });
  const closed = await callShell('sim.debug', { command: 'close', projectKey: PROJECT, deviceId: 'board-deadline' });
  assert.equal(closed.value.summary.state, 'closed');
  assert.deepEqual(debug.stats(), {
    enabled: true, sessions: 0, totalSessions: 1, timers: 0, listeners: 0, processes: 0, pending: 0,
  });
  await debug.dispose();
});

test('D1 sim.debug: 壳专属入口——项目令牌/MCP/公开动作都到不了', async () => {
  const { debug, callShell, call, clients } = makeHarness();
  const projectToken = clients.register({ kind: 'cli', projectKey: PROJECT }).token;
  const denied = await callShell('sim.debug', { command: 'probe', projectKey: PROJECT }, { token: projectToken });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'host/unauthorized');

  const publicCall = await call('sim.debug', { command: 'probe', projectKey: PROJECT });
  assert.equal(publicCall.ok, false);
  assert.equal(publicCall.error.code, 'host/internal', '不在公开 41 动作里');

  await debug.dispose();
});

test('D1 sim.debug: 绑定真实设备被拒；预期代次不符按 device/stale；重新枚举后控制失效', async () => {
  const devices = createDeviceService({ now: () => T0 });
  devices.addDevice({
    projectKey: PROJECT,
    deviceId: 'real-board',
    identityEvidence: [{ kind: 'device-identity', value: 'REAL-1', source: 'test', observedAt: T0 }],
  });
  devices.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:real',
    kind: 'serial',
    locator: 'COM3',
    generation: 1,
    binding: 'candidate',
    deviceId: 'real-board',
    bindingEvidence: [{ kind: 'session-port', value: 'COM3' }],
    present: true,
    observedAt: T0,
    source: 'test',
  });
  const debug = createDebugService({ enabled: true, devices, now: () => T0 });
  const { callShell } = actionHarness({ services: { devices, debug }, now: () => T0 });

  const refused = await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'real-board' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'device/unsupported');
  assert.equal(refused.error.details.reason, 'not-simulated');
  assert.equal(debug.stats().sessions, 0);

  const wrongGeneration = await callShell('sim.debug', {
    command: 'open', projectKey: PROJECT, deviceId: 'board-sim', generation: 99,
  });
  assert.equal(wrongGeneration.ok, false);
  assert.equal(wrongGeneration.error.code, 'device/stale');
  assert.equal(debug.stats().sessions, 0, '失败的 open 不留下会话');

  const opened = await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(opened.ok, true);
  // 重新枚举同一端点：generation 递增，旧用户绑定失效，控制必须重新确认。
  devices.observeEndpoint({
    projectKey: PROJECT,
    endpointId: 'sim-probe:board-sim',
    kind: 'probe',
    locator: 'sim://probe/board-sim-v2',
    deviceId: 'board-sim',
    bindingEvidence: [{ kind: 'user-binding', value: 'board-sim', source: 'sim:debug' }],
    present: true,
    observedAt: T0 + 1,
    source: 'sim:debug',
  });
  const blocked = await callShell('sim.debug', {
    command: 'run', projectKey: PROJECT, deviceId: 'board-sim', steps: 1, intervalMs: 0,
  });
  assert.equal(blocked.ok, false);
  assert.ok(['device/ambiguous', 'device/stale', 'device/target-absent'].includes(blocked.error.code), blocked.error.code);
  const state = await callShell('sim.debug', { command: 'state', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(state.value.summary.counters.commands, 0, '控制复核失败时没有真的发命令');
  await debug.dispose();
});

test('D1 sim.debug: open 只落既有 runs.create 审计词汇，不新增审计动作/字段', async () => {
  const rows = [];
  const audit = { async recordBestEffort(row) { rows.push(row); return row; } };
  const { debug, callShell } = makeHarness({ audit });
  const opened = await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(opened.ok, true);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'runs.create');
  assert.equal(rows[0].sessionType, 'device');
  assert.equal(rows[0].project, PROJECT);
  assert.deepEqual(rows[0].details, { runId: opened.value.run.runId, deviceId: 'board-sim' });
  await debug.dispose();
});

test('N1: open 失败不留下幽灵 busy/running 设备，六轴写 unknown', async () => {
  const { devices, debug, callShell } = makeHarness();
  const failed = await callShell('sim.debug', {
    command: 'open', projectKey: PROJECT, deviceId: 'ghost-board', generation: 99,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'device/stale');
  assert.equal(debug.stats().sessions, 0);
  const state = await callShell('devices.state', { deviceId: 'ghost-board' });
  assert.equal(state.ok, true);
  assert.notEqual(state.value.axes.occupancy.value, 'busy', '失败的 open 不能留下 busy');
  assert.notEqual(state.value.axes.cpu.value, 'running', '失败的 open 不能留下 running');
  assert.notEqual(state.value.axes.target.value, 'reachable', '失败的 open 不能留下 reachable');
  assert.equal(state.value.axes.target.source, 'sim:debug');
  assert.equal(devices.listDevices({ scope: { level: 'project', projectKey: PROJECT }, now: T0 }).devices.length, 1, '设备记录可以保留，但状态必须如实');
  await debug.dispose();
});

test('N2: state 只读快照，不刷新六轴；run 的迁移点才刷新', async () => {
  let clock = T0;
  const { debug, callShell } = makeHarness({ now: () => clock });
  const opened = await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-n2' });
  assert.equal(opened.ok, true);
  clock = T0 + 10_000;
  const stale = await callShell('sim.debug', { command: 'state', projectKey: PROJECT, deviceId: 'board-n2' });
  assert.equal(stale.ok, true);
  assert.equal(stale.value.device.axes.target.value, 'unknown', '超过 TTL 后 state 必须显示 stale/unknown');
  assert.equal(stale.value.device.axes.target.unavailableReason, 'stale');
  assert.ok(stale.value.summary.state === 'open');
  const run = await callShell('sim.debug', {
    command: 'run', projectKey: PROJECT, deviceId: 'board-n2', steps: 1, intervalMs: 0,
  });
  assert.equal(run.ok, true);
  const fresh = await callShell('sim.debug', { command: 'state', projectKey: PROJECT, deviceId: 'board-n2' });
  assert.equal(fresh.value.device.axes.target.value, 'reachable', 'run 迁移点刷新后才恢复 reachable');
  await debug.dispose();
});

test('N3: 服务层 close 超时进入隔离态，occupancy 不写 idle', async () => {
  const hungAdapter = {
    request() {
      return new Promise(() => {});
    },
    close() {
      return new Promise(() => {});
    },
    stats() {
      return { timers: 0, listeners: 0, processes: 0, pending: 1 };
    },
  };
  const { debug, callShell } = makeHarness({
    closeTimeoutMs: 60,
    adapterFactory: () => hungAdapter,
  });
  const opened = await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-n3' });
  assert.equal(opened.ok, true);
  const closed = await callShell('sim.debug', { command: 'close', projectKey: PROJECT, deviceId: 'board-n3' });
  assert.equal(closed.ok, false);
  assert.equal(closed.error.code, 'device/outcome-unknown');
  assert.equal(closed.error.details.reason, 'close-timeout');
  const state = await callShell('devices.state', { deviceId: 'board-n3' });
  assert.equal(state.value.axes.occupancy.value, 'unknown', '关闭失败不能宣布 idle');
  assert.equal(state.value.axes.occupancy.unavailableReason, 'close-timeout');
  const debugState = await callShell('sim.debug', { command: 'state', projectKey: PROJECT, deviceId: 'board-n3' });
  assert.equal(debugState.value.summary.state, 'isolated');
  await debug.dispose();
});

test('N1 残余: adapterFactory 抛错/返回不完整对象也不留 busy 轴或 running Run', async () => {
  const scope = { level: 'project', projectKey: PROJECT };
  const thrown = makeHarness({
    adapterFactory: () => { throw new Error('factory exploded'); },
  });
  const failed = await thrown.callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-factory' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'device/unsupported');
  assert.equal(failed.error.details.reason, 'adapter-create-failed');
  assert.equal(thrown.debug.stats().sessions, 0);
  const state = await thrown.callShell('devices.state', { deviceId: 'board-factory' });
  assert.notEqual(state.value.axes.occupancy.value, 'busy', '工厂失败不能留下 busy');
  assert.notEqual(state.value.axes.cpu.value, 'running', '工厂失败不能留下 running');
  assert.equal(state.value.axes.occupancy.source, 'sim:debug');
  const runs = thrown.devices.listRuns({ scope });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, 'unknown', '未建立的会话不能留下 running Run');
  await thrown.debug.dispose();

  const invalid = makeHarness({ adapterFactory: () => ({}) });
  const rejected = await invalid.callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-invalid' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'device/unsupported');
  assert.equal(rejected.error.details.reason, 'adapter-invalid');
  assert.equal(invalid.debug.stats().sessions, 0);
  const invalidState = await invalid.callShell('devices.state', { deviceId: 'board-invalid' });
  assert.notEqual(invalidState.value.axes.occupancy.value, 'busy');
  assert.equal(invalid.devices.listRuns({ scope })[0].outcome, 'unknown');
  await invalid.debug.dispose();
});

test('B1: 既有设备摘要的 recent.feedback 带同一 operation id/动作/阶段/进度', async () => {
  const { debug, callShell, dispatcher, clients } = makeHarness();
  await callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-b1' });
  const running = dispatcher.dispatchShell(
    {
      action: 'sim.debug',
      params: { command: 'run', projectKey: PROJECT, deviceId: 'board-b1', steps: 20, intervalMs: 25 },
      client: { kind: 'shell', pid: 1 },
    },
    { token: clients.rootToken, operationId: 'op-window-feedback-1' },
  );
  let feedback = null;
  const started = Date.now();
  while (Date.now() - started < 3000) {
    const state = await callShell('devices.state', { deviceId: 'board-b1' });
    feedback = state.value?.recent?.feedback ?? null;
    if (feedback?.text?.includes('op-window-feedback-1') && feedback.phase === 'running' && feedback.step >= 1) break;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(feedback?.source, 'debug');
  assert.equal(feedback?.sessionId, 'sim-debug-1');
  assert.match(feedback.text, /op-window-feedback-1/);
  assert.match(feedback.text, /action=debug\.run/);
  assert.match(feedback.text, /phase=running/);
  assert.ok(feedback.step >= 1, `expected a progressed step, got ${feedback.step}`);
  assert.match(feedback.text, /progress=[1-9]\d*\/20/);
  assert.match(feedback.text, /source=simulated/);
  await callShell('sim.debug', { command: 'cancel', projectKey: PROJECT, deviceId: 'board-b1' });
  await running;
  await callShell('sim.debug', { command: 'close', projectKey: PROJECT, deviceId: 'board-b1' });
  const after = await callShell('devices.state', { deviceId: 'board-b1' });
  assert.match(after.value.recent.feedback.text, /op-window-feedback-1/, '关闭后仍可在既有摘要看到同一个 operation id');
  await debug.dispose();
});
