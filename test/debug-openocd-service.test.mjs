import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceService } from '../host/device-service.js';
import {
  DEBUG_OPENOCD_FLAG,
  DEBUG_OPENOCD_PATH_ENV,
  debugOpenOcdEnabled,
  debugOpenOcdGateProblem,
} from '../host/debug-gate.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createHostServices } from '../app/services.mjs';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { DRIVER_REGISTRY, DRIVERS } from '../host/driver-catalog.js';
import { ACTION_LIST } from '../host/protocol.js';
import { TOOL_NAMES } from '../host/mcp-face.js';
import { actionHarness } from './action-harness.mjs';

/**
 * v1.3 item 131：旧 D4 debug.openocd 壳入口清理 + 五工具仍可用的防回归。
 *
 * 旧 D4 入口已删除：壳/窗口（root+shell）不能经 /rpc 发起、附加、控制、重试或代发调试；
 * 五工具关闭时也不会回退到旧服务。真实调试只由获授权的 Agent 经 MCP 五工具发起，
 * 窗口只消费 `devices.state.recent.feedback` 的只读证据。授权/拒绝规则与门禁保持。
 * 只接假 OpenOCD 进程，不接板、不跑真实 OpenOCD。
 */

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-a';
const withDevSessionId = (params = {}) => {
  if (params === null || typeof params !== 'object' || Array.isArray(params)
    || !Object.hasOwn(params, 'sessionId') || Object.hasOwn(params, 'devSessionId')) return params;
  const { sessionId, ...rest } = params;
  return { ...rest, devSessionId: sessionId };
};
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

const tempDirs = [];
const adapters = new Set();
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'skylight-v13-debug-d4-'));
  tempDirs.push(dir);
  return dir;
}
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

const defaultProbeEnumerator = async () => [{
  probeRef: PROBE_REF,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC,
  serialNumber: MAC,
  mac: MAC,
  present: true,
  recognized: true,
}];

const OPEN_ARGS = Object.freeze({
  action: 'open',
  deviceRef: DEVICE,
  probeRef: PROBE_REF,
  profileRef: 'esp32s3',
  requestId: 'open-1',
});

function gateEnv(home = tempHome()) {
  return {
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: home,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
}

function fakeAdapter(mode = 'normal') {
  const raw = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: mode },
    expectedSerial: MAC,
    adapterSerial: MAC,
    requestTimeoutMs: 1000,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 100,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(raw);
  return raw;
}

function defaultGrant() {
  return {
    id: 'g-v13-all',
    projectKey: PROJECT,
    deviceId: DEVICE,
    actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
    impact: ['all'],
    scope: 'device',
    issuedAt: T0,
    expiresAt: T0 + 60 * 60 * 1000,
  };
}

function makeFiveHarness({
  enabled = true,
  env = null,
  grants = null,
  adapterFactory = null,
  autoGrant = true,
  now = () => T0,
} = {}) {
  const home = tempHome();
  const resolvedEnv = env ?? gateEnv(home);
  const devices = createDeviceService({ now });
  const created = [];
  const grantsList = grants ?? [defaultGrant()];
  const debugTools = createDebugToolService({
    enabled,
    devices,
    serial: null,
    audit: null,
    env: resolvedEnv,
    now,
    grants: grantsList,
    enumerateProbes: defaultProbeEnumerator,
    requestTimeoutMs: 500,
    closeTimeoutMs: 500,
    adapterFactory: (adapterOptions) => {
      const adapter = typeof adapterFactory === 'function'
        ? adapterFactory(adapterOptions)
        : fakeAdapter();
      created.push(adapter);
      return adapter;
    },
  });
  const harness = actionHarness({ services: { devices, debugTools }, now });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const dispatch = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey: PROJECT, ...withDevSessionId(params) },
      client: { kind: 'mcp', pid: 1 },
    },
    {
      token: options.token ?? token,
      ...options.operationId === undefined ? {} : { operationId: options.operationId },
    },
  );
  const call = (action, params = {}, options = {}) => {
    const needGrant = params.grantRef === undefined && (action === 'debug.session'
      ? params.action === 'open'
      : action === 'debug.control' || action === 'debug.inspect');
    return dispatch(action, needGrant && autoGrant ? { ...params, grantRef: grantsList[0]?.id ?? 'missing' } : params, options);
  };
  return {
    home,
    env: resolvedEnv,
    devices,
    debugTools,
    created,
    call,
    dispatch,
    callShell: harness.callShell,
  };
}

async function withHost(env, run) {
  const root = tempHome();
  let services = null;
  try {
    services = createHostServices({
      env,
      dataDir: join(root, 'data'),
      logsDir: join(root, 'logs'),
      warn: () => {},
    });
    return await run(services);
  } finally {
    await services?.dispose?.();
  }
}

test('v1.3 清理：旧 D4 debug.openocd 壳能力与 debug-openocd 驱动已删除；公开 30/17 不变', () => {
  assert.equal(DRIVER_REGISTRY.getCapability('debug.openocd'), null, '旧 D4 壳能力已删除');
  assert.equal(DRIVERS.some((driver) => driver.id === 'debug-openocd'), false, '驱动清单不再含 debug-openocd');
  const { dispatcher } = actionHarness();
  assert.deepEqual(dispatcher.shellActions(), ['ports.list', 'devices.list', 'devices.state', 'projects.list', 'projects.create', 'projects.delete', 'projects.rename', 'serial.configure', 'ssh.profiles.list', 'ssh.profiles.create', 'ssh.profiles.update', 'ssh.profiles.delete', 'ssh.profiles.repair', 'ssh.profiles.rotate', 'ssh.profiles.audit', 'ssh.guard.get', 'ssh.guard.set', 'ssh.hostkey.changes'], '壳能力为只读设备投影与项目注册表');
  assert.equal(DRIVER_REGISTRY.actionRowFor('debug.openocd'), null);
  assert.equal(DRIVER_REGISTRY.mcpMapping().some((entry) => entry.capability === 'debug.openocd'), false);
  assert.equal(ACTION_LIST.length, 30);
  assert.equal(TOOL_NAMES.length, 17);
  assert.deepEqual(TOOL_NAMES.filter((name) => name.startsWith('debug_')), [
    'debug_session', 'debug_inspect', 'debug_control', 'debug_trace', 'debug_experiment',
  ]);
});

test('v1.3 清理：旧 D4 模块文件已删除，调试门移入 debug-gate 且门禁规则保留', () => {
  for (const relative of ['host/drivers/debug-openocd.js', 'host/debug-openocd-service.js']) {
    assert.equal(existsSync(join(ROOT, relative)), false, `${relative} 必须已删除`);
  }
  assert.equal(DEBUG_OPENOCD_FLAG, 'SKYLIGHT_DEBUG_OPENOCD');
  assert.equal(DEBUG_OPENOCD_PATH_ENV, 'SKYLIGHT_OPENOCD_PATH');
  assert.equal(debugOpenOcdEnabled({}), false);
  assert.equal(debugOpenOcdEnabled({ [DEBUG_OPENOCD_FLAG]: '1' }), false);
  assert.equal(debugOpenOcdEnabled({ [DEBUG_OPENOCD_FLAG]: '1', SKYLIGHT_HOME: join(tmpdir(), 'skylight-gate') }), false, '缺工具路径');
  assert.equal(debugOpenOcdEnabled({ [DEBUG_OPENOCD_FLAG]: '1', SKYLIGHT_HOME: join(tmpdir(), 'skylight-gate'), [DEBUG_OPENOCD_PATH_ENV]: 'relative/openocd.exe' }), false, '相对路径');
  assert.equal(debugOpenOcdEnabled({ [DEBUG_OPENOCD_FLAG]: '1', SKYLIGHT_HOME: homedir(), [DEBUG_OPENOCD_PATH_ENV]: process.execPath }), false, '真实用户根');
  assert.equal(debugOpenOcdEnabled({ ...gateEnv(), SKYLIGHT_DEBUG_SIM: '1' }), false, '保留与旧 sim 开关的互斥拒绝规则');
  assert.equal(debugOpenOcdEnabled(gateEnv()), true);
  assert.match(debugOpenOcdGateProblem({}), /SKYLIGHT_DEBUG_OPENOCD/);
});

test('v1.3 清理：旧 D4 壳入口不可达——即使注入旧服务替身也不调起、不落审计/设备/进程', async () => {
  const devices = createDeviceService({ now: () => T0 });
  const rows = [];
  let legacyCalls = 0;
  const legacyService = {
    async command() {
      legacyCalls += 1;
      return { ok: true, value: { source: 'openocd' } };
    },
    stats() {
      return { enabled: true, processes: 1 };
    },
  };
  const audit = { async recordBestEffort(row) { rows.push(row); return row; } };
  const { callShell, call } = actionHarness({
    services: { devices, debugOpenocd: legacyService, audit },
    now: () => T0,
  });
  const shell = await callShell('debug.openocd', { command: 'open', projectKey: PROJECT });
  assert.equal(shell.ok, false);
  assert.equal(shell.error.code, 'host/internal');
  const pub = await call('debug.openocd', { command: 'open', projectKey: PROJECT });
  assert.equal(pub.ok, false);
  assert.equal(pub.error.code, 'host/internal');
  assert.equal(legacyCalls, 0, '旧服务对象不能被旧入口动作面调起');
  assert.deepEqual(devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices, []);
  assert.deepEqual(rows, []);
});

test('v1.3 清理：五工具动作不能经壳 /rpc 或公开动作进入，只保留 dispatchDebug 登记表', async () => {
  const devices = createDeviceService({ now: () => T0 });
  let toolCalls = 0;
  const debugTools = {
    command() {
      toolCalls += 1;
      return { ok: true, value: { source: 'openocd' } };
    },
  };
  const { dispatcher, callShell, call } = actionHarness({ services: { devices, debugTools }, now: () => T0 });
  for (const action of ['debug.session', 'debug.inspect', 'debug.control', 'debug.trace', 'debug.experiment']) {
    const shell = await callShell(action, { projectKey: PROJECT, action: 'probes' });
    assert.equal(shell.ok, false, action);
    assert.equal(shell.error.code, 'host/internal', `${action} 不能经壳分派口调用`);
    const pub = await call(action, { projectKey: PROJECT, action: 'probes' });
    assert.equal(pub.ok, false, action);
    assert.equal(pub.error.code, 'host/internal', `${action} 不在公开 30 动作里`);
  }
  assert.equal(toolCalls, 0);
  assert.equal(dispatcher.debugActions().length, 5, '五工具动作面仍只供 /mcp dispatchDebug');
  assert.deepEqual(dispatcher.shellActions(), ['ports.list', 'devices.list', 'devices.state', 'projects.list', 'projects.create', 'projects.delete', 'projects.rename', 'serial.configure', 'ssh.profiles.list', 'ssh.profiles.create', 'ssh.profiles.update', 'ssh.profiles.delete', 'ssh.profiles.repair', 'ssh.profiles.rotate', 'ssh.profiles.audit', 'ssh.guard.get', 'ssh.guard.set', 'ssh.hostkey.changes']);
});

test('v1.3 清理：组合根开启真实调试时只装配五工具，不创建旧 D4 服务', async () => {
  const env = gateEnv();
  await withHost(env, async (services) => {
    assert.equal(services.debugOpenocd, undefined, '组合根不再创建旧 D4 服务');
    assert.equal(services.debug, undefined);
    assert.equal(services.debugTools.stats().enabled, true);
    const stats = services.debugTools.stats();
    for (const key of ['sessions', 'closedSessions', 'snapshots', 'traces', 'plans', 'experiments', 'activeTimers', 'subscriptions', 'requests']) {
      assert.equal(stats[key], 0, key);
    }
  });
});

test('v1.3 清理：五工具关闭时已授权 MCP open 只回 unsupported，不启动适配器；旧壳入口仍不可达', async () => {
  let created = 0;
  const h = makeFiveHarness({
    enabled: false,
    adapterFactory: () => {
      created += 1;
      return fakeAdapter();
    },
  });
  const probes = await h.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.startedOpenOcd, false);
  assert.equal(probes.value.openedSerial, false);
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, false);
  assert.equal(open.error.code, 'unsupported');
  assert.equal(open.error.details.reason, 'debug-disabled');
  assert.equal(created, 0, '关闭态不构造适配器/进程');
  const oldShell = await h.callShell('debug.openocd', { command: 'open', projectKey: PROJECT });
  assert.equal(oldShell.ok, false);
  assert.equal(oldShell.error.code, 'host/internal');
  const oldSim = await h.callShell('sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-sim' });
  assert.equal(oldSim.ok, false);
  assert.equal(oldSim.error.code, 'host/internal');
  await h.debugTools.dispose();
});

test('v1.3 清理：构造参数 enabled:true 不能绕过调试门，缺隔离根/工具路径仍禁用且零进程', async () => {
  let created = 0;
  const h = makeFiveHarness({
    enabled: true,
    env: {},
    grants: [defaultGrant()],
    adapterFactory: () => {
      created += 1;
      return fakeAdapter();
    },
  });
  assert.equal(h.debugTools.stats().enabled, false);
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, false);
  assert.equal(open.error.code, 'unsupported');
  assert.equal(open.error.details.reason, 'debug-disabled');
  assert.equal(created, 0);
  assert.equal(h.debugTools.stats().sessions, 0);
  await h.debugTools.dispose();
});

test('v1.3 清理：五工具开启态已授权 Agent 仍可 open→capture→inspect→close，窗口读到当前与历史证据', async () => {
  const h = makeFiveHarness();
  const open = await h.call('debug.session', OPEN_ARGS, { operationId: 'op-v13-open' });
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.value.session.source, 'real');
  assert.equal(open.value.session.simulated, false);
  assert.equal(open.value.target.mac, MAC);
  assert.equal(open.value.target.dualCoreClaim, false);
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const runId = open.value.session.runId;
  const adapter = h.created[0];

  const state = await h.call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.value.cores[0].core, 0);
  assert.equal(state.value.cores[1].state, 'unknown');

  const capture = await h.call('debug.control', {
    action: 'capture', sessionId, generation, runId, requestId: 'cap-v13-1',
    core: 0, include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
  }, { operationId: 'op-v13-cap' });
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.equal(capture.value.before, 'running');
  assert.equal(capture.value.after, 'running');
  assert.equal(capture.value.restore.status, 'resumed');
  assert.ok(capture.value.snapshotId.startsWith('snap-'));

  const current = await h.callShell('devices.state', { deviceId: DEVICE });
  const feedback = current.value.recent.feedback;
  assert.equal(feedback.source, 'debug', '窗口只读同一份调试反馈');
  assert.equal(feedback.operationId, 'op-v13-cap');
  assert.equal(feedback.action, 'debug.control.capture');
  assert.equal(feedback.phase, 'succeeded');
  assert.equal(feedback.snapshotId, capture.value.snapshotId);
  assert.equal(feedback.evidenceRef.kind, 'snapshot');
  assert.equal(feedback.evidenceRef.snapshotId, capture.value.snapshotId);
  assert.match(feedback.text, /source=real/);

  const commandsBeforeRead = adapter.stats().commands;
  const inspect = await h.call('debug.inspect', {
    action: 'read',
    snapshotId: capture.value.snapshotId,
    items: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
  }, { operationId: 'op-v13-inspect' });
  assert.equal(inspect.ok, true, JSON.stringify(inspect));
  assert.equal(inspect.value.source, 'snapshot');
  assert.equal(inspect.value.items[0].status, 'ok');
  assert.equal(inspect.value.items[0].values.pc, '0x42015a2b');
  assert.equal(adapter.stats().commands, commandsBeforeRead, '历史快照读取不发硬件命令');

  const close = await h.call('debug.session', { action: 'close', sessionId, generation }, { operationId: 'op-v13-close' });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.closed, true);
  assert.equal(close.value.cleanup.adapterClosed, true);
  const afterClose = await h.callShell('devices.state', { deviceId: DEVICE });
  assert.equal(afterClose.value.recent.feedback.source, 'debug', '关闭后窗口仍能读到已有证据');
  assert.equal(afterClose.value.recent.feedback.action, 'debug.session.close');
  const commandsBeforeHistory = adapter.stats().commands;
  const history = await h.call('debug.inspect', {
    action: 'read', snapshotId: capture.value.snapshotId,
    items: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
  });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.value.source, 'snapshot', '关闭后历史快照仍可按 id 回看');
  assert.equal(history.value.items[0].values.pc, '0x42015a2b');
  assert.equal(adapter.stats().commands, commandsBeforeHistory, '关闭后回看历史仍不发硬件命令');
  assert.equal(adapter.stats().processes, 0, '关闭后自有进程归零');
  await h.debugTools.dispose();
});

test('v1.3 清理：五工具开启态窗口/壳仍不能发起、控制或重试调试，只有 MCP dispatchDebug 可达', async () => {
  const h = makeFiveHarness();
  const env = { ...h.env };
  const shellCalls = [
    ['debug.session', { action: 'open', ...OPEN_ARGS }],
    ['debug.control', { action: 'capture', sessionId: 's1', generation: 1, requestId: 'r1', core: 0 }],
    ['debug.control', { action: 'resume', sessionId: 's1', generation: 1, requestId: 'r2', core: 0 }],
    ['debug.openocd', { command: 'open', projectKey: PROJECT }],
    ['sim.debug', { command: 'open', projectKey: PROJECT, deviceId: 'board-sim' }],
  ];
  for (const [action, params] of shellCalls) {
    const denied = await h.callShell(action, params);
    assert.equal(denied.ok, false, `${action} 必须被壳路径拒绝`);
    assert.equal(denied.error.code, 'host/internal');
  }
  assert.equal(h.created.length, 0, '窗口壳路径没有启动任何调试适配器/进程');
  assert.equal(h.debugTools.stats().sessions, 0);
  assert.ok(env.SKYLIGHT_DEBUG_OPENOCD === '1');
});

test('v1.3 清理：共享适配器已删除旧 D4 probe/status 方法，五工具 capture/state 方法保留', async () => {
  let raw = null;
  const h = makeFiveHarness({
    adapterFactory: () => {
      raw = fakeAdapter();
      return raw;
    },
  });
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  for (const method of ['probe', 'status']) {
    const legacy = await raw.request({ id: `legacy-${method}`, operationId: `op-${method}`, method });
    assert.equal(legacy.ok, false);
    assert.equal(legacy.error.code, 'session/validation-failed');
    assert.equal(legacy.error.details.reason, 'unknown-method');
  }
  const state = await raw.request({ id: 'state-1', operationId: 'op-state', method: 'state' });
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.value.cores[0].core, 0);
  const close = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  await h.debugTools.dispose();
});

test('v1.3 清理：授权与拒绝规则保留——无授权 open/capture 在触碰适配器前拒绝', async () => {
  let created = 0;
  const connectOnly = {
    id: 'g-connect-only',
    projectKey: PROJECT,
    deviceId: DEVICE,
    actions: ['connect'],
    impact: ['control'],
    scope: 'device',
    issuedAt: T0,
    expiresAt: T0 + 60 * 60 * 1000,
  };
  const h = makeFiveHarness({
    grants: [connectOnly],
    autoGrant: false,
    adapterFactory: () => {
      created += 1;
      return fakeAdapter();
    },
  });
  const open = await h.call('debug.session', { ...OPEN_ARGS, grantRef: 'g-connect-only' });
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const adapter = h.created[0];
  const before = adapter.stats().commands;
  const capture = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cap-no-grant', core: 0,
    include: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(capture.ok, false);
  assert.equal(capture.error.code, 'permission_denied');
  assert.equal(capture.error.executed, false);
  assert.equal(adapter.stats().commands, before, '未授权 capture 不触碰硬件');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();

  let createdWithoutGrant = 0;
  const denied = makeFiveHarness({
    grants: [],
    autoGrant: false,
    adapterFactory: () => {
      createdWithoutGrant += 1;
      return fakeAdapter();
    },
  });
  const openDenied = await denied.call('debug.session', { ...OPEN_ARGS, grantRef: 'missing' });
  assert.equal(openDenied.ok, false);
  assert.equal(openDenied.error.code, 'permission_denied');
  assert.equal(openDenied.error.executed, false);
  assert.equal(createdWithoutGrant, 0, '无授权 open 不构造适配器');
  assert.equal(denied.created.length, 0);
  void created;
  await denied.debugTools.dispose();
});

test('v1.3 清理：SKYLIGHT_DEBUG_SIM 互斥规则在五工具开启时仍生效，不产生旧入口回退', async () => {
  const home = tempHome();
  const env = { ...gateEnv(home), SKYLIGHT_DEBUG_SIM: '1' };
  let created = 0;
  const h = makeFiveHarness({
    enabled: true,
    env,
    adapterFactory: () => {
      created += 1;
      return fakeAdapter();
    },
  });
  assert.equal(h.debugTools.stats().enabled, false);
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, false);
  assert.equal(open.error.code, 'unsupported');
  assert.equal(open.error.details.reason, 'debug-disabled');
  assert.equal(created, 0);
  const oldOpen = await h.callShell('debug.openocd', { command: 'open', projectKey: PROJECT });
  assert.equal(oldOpen.ok, false);
  assert.equal(oldOpen.error.code, 'host/internal');
  await h.debugTools.dispose();
});

test('v1.3 清理：失效配置 SKYLIGHT_OPENOCD_PREFIX_ARGS 与旧调试服务装配不再出现在产品代码', () => {
  const banned = ['SKYLIGHT_OPENOCD_PREFIX_ARGS', 'createOpenOcdDebugService', 'debug-openocd-service', 'debug-service.js'];
  const files = [];
  const walk = (relative) => {
    for (const entry of readdirSync(join(ROOT, relative), { withFileTypes: true })) {
      if (entry.name === 'vendor') continue;
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (/\.(?:js|mjs)$/.test(entry.name)) files.push(child);
    }
  };
  for (const dir of ['host', 'app', 'mcp']) walk(dir);
  const offenders = [];
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const name of banned) {
      if (text.includes(name)) offenders.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(offenders, [], `产品代码不得重新出现旧 D4 配置/服务：${offenders.join(', ')}`);
});
