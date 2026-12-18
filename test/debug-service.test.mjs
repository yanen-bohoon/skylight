import { test } from 'node:test';
import assert from 'node:assert/strict';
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

function makeHarness({ enabled = true, devices = createDeviceService({ now: () => T0 }), audit = null } = {}) {
  const debug = createDebugService({ enabled, devices, audit, now: () => T0 });
  const harness = actionHarness({ services: { devices, debug }, now: () => T0 });
  return { devices, debug, ...harness };
}

test('D1 sim.debug: F7 壳能力声明；公开 41 动作、12 个 MCP 工具都不多一个', () => {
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
  assert.equal(TOOL_NAMES.length, 12);
  assert.equal(TOOL_NAMES.some((name) => name.includes('debug')), false);
});

test('D1 sim.debug: 默认关闭时只回既有 device/unsupported，不建会话/计时器/设备', async () => {
  assert.equal(debugSimEnabled({}), false);
  assert.equal(debugSimEnabled({ SKYLIGHT_DEBUG_SIM: '1' }), false, '没有隔离 SKYLIGHT_HOME 不启用');
  assert.equal(debugSimEnabled({ SKYLIGHT_DEBUG_SIM: '1', SKYLIGHT_HOME: 'C:\\tmp\\skylight' }), true);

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
