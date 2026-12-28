/**
 * v2.0 五工具：A1/A8 与第一阶段 session → capture → inspect → close 的可复跑测试。
 *
 * 真实适配器只用仓库里的假 OpenOCD 进程（真子进程 + 真本机 TCP），不接板、不跑真
 * OpenOCD。五个工具走真分派器 `dispatchDebug()`、真令牌/作用域/身份、真 DeviceService，
 * 只把探针换成测试夹具。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { DEBUG_ACTION_LIST, DEBUG_TOOL_ACTIONS } from '../host/debug-tools-contract.js';
import { summarizeExperiment } from '../host/debug-experiment-math.js';
import { TOOL_NAMES, TOOLS, TOOL_ACTIONS } from '../host/mcp-face.js';
import { ACTION_LIST } from '../host/protocol.js';
import { actionHarness } from './action-harness.mjs';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { createHostServer } from '../host/host-server.js';
import { ENDPOINTS } from '../host/protocol.js';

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
const HOME = await mkdtemp(join(tmpdir(), 'skylight-debug-five-tools-'));
const ENV = Object.freeze({
  SKYLIGHT_DEBUG_OPENOCD: '1',
  SKYLIGHT_HOME: HOME,
  SKYLIGHT_OPENOCD_PATH: process.execPath,
});
const OPEN_ARGS = Object.freeze({
  action: 'open',
  deviceRef: DEVICE,
  probeRef: PROBE_REF,
  profileRef: 'esp32s3',
  requestId: 'open-1',
});

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
  await rm(HOME, { recursive: true, force: true }).catch(() => {});
});

function fakeAdapter(mode = 'normal', options = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: mode },
    requestTimeoutMs: options.requestTimeoutMs ?? 1000,
    expectedSerial: options.expectedSerial ?? null,
    adapterSerial: options.adapterSerial ?? options.expectedSerial ?? null,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 100,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(adapter);
  let requests = 0;
  return {
    adapter: {
      request(optionsForRequest) { requests += 1; return adapter.request(optionsForRequest); },
      close: () => adapter.close(),
      stats: () => adapter.stats(),
      output: () => adapter.output(),
      diagnostics: () => adapter.diagnostics(),
    },
    count: () => requests,
  };
}

function makeHarness({ enabled = true, mode = 'normal', now = () => T0, grants = null, elfs = null, serial = null, enumerator = null, audit = null, autoGrant = true, controlAuthorizer = null, adapterFactory = null, sessionBudget = null, portGroupBudget = null, home = null, closeTimeoutMs = 500, openTimeoutMs = 20_000 } = {}) {
  const devices = createDeviceService({ now });
  const created = [];
  const defaultGrant = {
    id: 'g-test-all',
    projectKey: PROJECT,
    deviceId: DEVICE,
    actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
    impact: ['all'],
    scope: 'device',
    issuedAt: T0,
    expiresAt: T0 + 60 * 60 * 1000,
  };
  const debugTools = createDebugToolService({
    enabled,
    devices,
    serial,
    audit,
    env: home === null ? ENV : { ...ENV, SKYLIGHT_HOME: home },
    now,
    elfs,
    enumerateProbes: enumerator ?? defaultProbeEnumerator,
    ...(sessionBudget === null ? {} : { sessionBudget }),
    ...(portGroupBudget === null ? {} : { portGroupBudget }),
    requestTimeoutMs: 300,
    closeTimeoutMs,
    openTimeoutMs,
    adapterFactory: adapterFactory ?? ((adapterOptions) => {
      const fake = fakeAdapter(mode, adapterOptions);
      created.push(fake);
      return fake.adapter;
    }),
  });
  const harness = actionHarness({
    services: { devices, debugTools },
    now,
    ...controlAuthorizer === null ? {} : { controlAuthorizer },
  });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const harnessCall = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey: PROJECT, ...withDevSessionId(params) },
      client: { kind: 'mcp', pid: 1 },
    },
    {
      token: options.token ?? token,
      ...options.operationId === undefined ? {} : { operationId: options.operationId },
      ...options.signal === undefined ? {} : { signal: options.signal },
    },
  );
  const call = (action, params = {}, options = {}) => {
    // 零人工审批：调用方不再传 grantRef；测试仅通过 controlAuthorizer 控制撤权/有效期。
    return harnessCall(action, params, options);
  };
  const rawCall = (action, params = {}, options = {}) => harnessCall(action, params, options);
  return {
    devices, debugTools, created, call, rawCall, callShell: harness.callShell,
    clients: harness.clients, dispatcher: harness.dispatcher, token,
  };
}

test('A1: tools/list has five independent debug tools; no sixth universal debug', () => {
  for (const name of ['debug_session', 'debug_inspect', 'debug_control', 'debug_trace', 'debug_experiment']) {
    assert.ok(TOOL_NAMES.includes(name), `${name} missing`);
    assert.ok(TOOLS.some((tool) => tool.name === name));
  }
  assert.equal(new Set(DEBUG_ACTION_LIST).size, 5);
  assert.deepEqual(Object.keys(DEBUG_TOOL_ACTIONS).sort(), [
    'debug_control', 'debug_experiment', 'debug_inspect', 'debug_session', 'debug_trace',
  ]);
  assert.equal(TOOL_NAMES.filter((name) => name === 'debug').length, 0, '不允许第六个万能 debug');
  assert.equal(TOOL_NAMES.length, 17);
  assert.equal(ACTION_LIST.length, 30, '五个 debug 动作不挤进公开 30 动作');
  for (const name of TOOL_NAMES.slice(0, 12)) {
    assert.ok(TOOL_ACTIONS[name] !== undefined, `既有工具 ${name} 仍可用`);
  }
  // 每个 debug 工具映射到独立动作，且不是同一个万能命令。
  const actions = Object.values(DEBUG_TOOL_ACTIONS);
  assert.equal(new Set(actions).size, 5);
});

test('A1: disabled real debug does not start a process or secretly enable', async () => {
  let enumerated = 0;
  const { debugTools, created, call } = makeHarness({
    enabled: false,
    enumerator: async () => { enumerated += 1; return [{ probeRef: 'usb-serial:COM1', kind: 'usb-serial-function' }]; },
  });
  const probes = await call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.startedOpenOcd, false);
  assert.equal(probes.value.openedSerial, false);
  assert.equal(probes.value.probes.length, 0);
  assert.equal(probes.value.enumeration.executed, false);
  assert.equal(probes.value.unenumerated, 'debug-disabled');
  assert.equal(enumerated, 0, '调试门关闭时不得调用枚举器');
  assert.equal(created.length, 0, 'probes 不构造适配器/进程');
  const open = await call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, false);
  assert.equal(open.error.code, 'unsupported');
  assert.equal(open.error.details.reason, 'debug-disabled');
  assert.equal(created.length, 0, '默认关闭时 open 不构造适配器');
  const stats = debugTools.stats();
  for (const key of ['sessions', 'traces', 'timers']) assert.equal(stats[key], 0, key);
  await debugTools.dispose();
});

test('phase 1: open → state → capture → inspect(snapshot) → close, no hardware on history read', async () => {
  const { debugTools, created, call, callShell } = makeHarness();
  const open = await call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.value.session.source, 'real');
  assert.equal(open.value.session.simulated, false);
  assert.equal(open.value.session.generation, 1);
  assert.equal(open.value.target.mac, MAC);
  assert.equal(open.value.target.dualCoreClaim, false);
  assert.equal(open.value.capabilities.dimensions.callable.status, 'available');
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const runId = open.value.session.runId;
  const adapter = created[0];

  const state = await call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.value.cores[0].core, 0);
  assert.equal(state.value.cores[1].state, 'unknown');
  assert.equal(state.value.target.dualCoreClaim, false);

  const requestsAfterOpen = adapter.count();
  const capture = await call('debug.control', {
    action: 'capture',
    sessionId,
    generation,
    runId,
    requestId: 'cap-1',
    core: 0,
    include: [
      { kind: 'registers', names: ['pc', 'ps', 'a1'] },
      { kind: 'memory', address: '0x3fc88000', length: 16 },
      { kind: 'stack', depth: 4 },
      { kind: 'variable', name: 'rx_count', frame: 0 },
    ],
  });
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.ok(capture.value.snapshotId.startsWith('snap-'));
  assert.equal(capture.value.before, 'running');
  assert.equal(capture.value.after, 'running');
  assert.equal(capture.value.restore.status, 'resumed');
  assert.equal(capture.value.restore.haltedByUs, true);
  assert.equal(capture.value.stopId.startsWith('stop-'), true);
  assert.ok(adapter.count() > requestsAfterOpen, 'capture 真的走了适配器');
  const commandLog = adapter.adapter.output().stderr;
  assert.match(commandLog, /cmd targets esp32s3\.cpu0/);
  assert.match(commandLog, /cmd esp32s3\.cpu0 curstate/);
  assert.match(commandLog, /cmd read_memory 0x3fc88000 32 4/);
  assert.doesNotMatch(commandLog, /cmd target-state/);
  assert.doesNotMatch(commandLog, /cmd read-memory /);
  const feedback = (await callShell('devices.state', { deviceId: DEVICE })).value.recent.feedback;
  assert.match(feedback.text, /debug\.control\.capture/);
  assert.match(feedback.text, /source=real/);
  assert.equal(feedback.source, 'debug', '窗口与 MCP 读同一份调试摘要');

  const afterCaptureRequests = adapter.count();
  const inspect = await call('debug.inspect', {
    action: 'read',
    snapshotId: capture.value.snapshotId,
    items: [
      { kind: 'registers', names: ['pc', 'ps', 'a1'] },
      { kind: 'memory', address: '0x3fc88000', length: 16 },
      { kind: 'stack', depth: 4 },
      { kind: 'variable', name: 'rx_count', frame: 0 },
    ],
  });
  assert.equal(inspect.ok, true, JSON.stringify(inspect));
  assert.equal(inspect.value.source, 'snapshot');
  assert.equal(inspect.value.items[0].status, 'ok');
  assert.equal(inspect.value.items[0].values.pc, '0x42015a2b');
  assert.equal(inspect.value.items[1].status, 'ok');
  assert.equal(inspect.value.items[2].status, 'ok');
  assert.equal(inspect.value.items[3].status, 'not_captured');
  assert.match(inspect.value.items[3].suggestion, /ELF|symbol|capture/);
  assert.equal(adapter.count(), afterCaptureRequests, '历史快照读取绝不访问硬件');

  const close = await call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.closed, true);
  assert.equal(close.value.cleanup.adapterClosed, true);
  assert.equal(close.value.cleanup.manualPause, 'not_applicable');
  const repeated = await call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.value.alreadyClosed, true);
  await sleep(250);
  assert.deepEqual(
    { sessions: debugTools.stats().sessions, traces: debugTools.stats().traces, timers: debugTools.stats().timers },
    { sessions: 0, traces: 0, timers: 0 },
    '关闭后不残留会话/trace/计时器',
  );
  assert.equal(adapter.adapter.stats().processes, 0, '关闭后自有进程归零');
  await debugTools.dispose();
});

test('capture restore failure: top-level restore_failed with snapshotId; close does not claim idle', async () => {
  const { debugTools, call } = makeHarness({ mode: 'hang-resume' });
  const open = await call('debug.session', { ...OPEN_ARGS, requestId: 'open-hang' });
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const capture = await call('debug.control', {
    action: 'capture',
    sessionId,
    generation,
    requestId: 'cap-hang',
    maxPauseMs: 100,
    include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
  });
  assert.equal(capture.ok, false);
  assert.equal(capture.error.code, 'restore_failed');
  assert.ok(capture.snapshotId.startsWith('snap-'));
  assert.equal(capture.capture, 'complete');
  assert.equal(capture.after, 'unknown');
  assert.equal(capture.restore, 'unverified');
  const close = await call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.finalStateUnknown, true);
  await debugTools.dispose();
});

test('A8: unauthorized reset, experiment capture, wrong core, stale stop, expired plan fail before hardware', async () => {
  let clock = T0;
  const auditRows = [];
  const audit = { recordBestEffort(row) { auditRows.push(row); return row; } };
  const { createControlAuthorizer } = await import('../host/control-authorizer.js');
  const authorizer = createControlAuthorizer({ now: () => clock });
  const { debugTools, created, call } = makeHarness({ now: () => clock, audit, controlAuthorizer: authorizer });

  const open = await call('debug.session', { ...OPEN_ARGS });
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const adapter = created[0];
  const before = adapter.count();

  // 主动撤权后任何干预立即拒绝，不触碰硬件。
  authorizer.revoke({ level: 'project', projectKey: PROJECT });
  const reset = await call('debug.control', {
    action: 'reset', sessionId, generation, core: 0, requestId: 'reset-denied', resetType: 'halt',
  });
  assert.equal(reset.ok, false, JSON.stringify(reset));
  assert.equal(reset.error.code, 'permission_denied');
  assert.equal(reset.error.executed, false);
  assert.equal(reset.error.details.reason, 'authorization-revoked', JSON.stringify(reset));
  assert.equal(adapter.count(), before, '撤权后不触碰硬件');
  assert.equal('requires_approval' in reset, false);

  const plan = await call('debug.experiment', {
    action: 'plan', devSessionId: sessionId, generation,
    trigger: { source: 'serial_event', streamRef: 's1', contains: 'RX' }, collect: [{ kind: 'event_interval_ms' }], compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  clock = T0 + 10 * 60 * 1000;
  const expired = await call('debug.experiment', { action: 'start', planId: plan.value.planId, sessionId, generation });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'expired');
  assert.equal(expired.error.executed, false);
  assert.equal(adapter.count(), before, '过期计划不触碰硬件');

  const blockedRows = auditRows.filter((row) => row.action === 'debug.control' && row.outcome === 'blocked');
  assert.ok(blockedRows.length >= 1, 'A8 拒绝必须有审计行');
  assert.ok(blockedRows.some((row) => row.code === 'permission_denied'));
  assert.ok(blockedRows.some((row) => row.details?.grantResult === 'authorization-revoked'));
  await debugTools.dispose();
});

test('A6 math: six events form five intervals; only the third is abnormal; gaps/no samples', () => {
  const events = [0, 1000, 2000, 4500, 5500, 6500].map((hostTime, index) => ({ hostTime, seq: index + 1 }));
  const summary = summarizeExperiment({
    events,
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
  });
  assert.equal(summary.eventCount, 6);
  assert.equal(summary.intervalCount, 5);
  assert.equal(summary.validCount, 5);
  assert.equal(summary.meanMs, 1300);
  assert.equal(summary.abnormalCount, 1);
  assert.equal(summary.abnormal[0].index, 3);
  assert.equal(summary.abnormal[0].deltaMs, 2500);
  assert.equal(summary.verdict, 'abnormal');
  assert.equal(summary.clock, 'host-observed');

  const gapped = summarizeExperiment({
    events: [
      { hostTime: 0, seq: 1 },
      { hostTime: 1000, seq: 2 },
      { hostTime: 9000, seq: 3 },
    ],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    gapThresholdMs: 3000,
  });
  assert.equal(gapped.validCount, 1);
  assert.equal(gapped.invalidCount, 1);
  assert.equal(gapped.invalid[0].invalidReason, 'time-gap');

  const empty = summarizeExperiment({ events: [], compare: { op: 'gt', threshold: 1 } });
  assert.equal(empty.pass, false);
  assert.equal(empty.verdict, 'no_samples');
});

test('trace: real serial_event ring, cursors, overwrite accounting, stop idempotent', async () => {
  const listeners = new Map();
  const serial = {
    listSessions: ({ scope }) => (scope.projectKey === PROJECT ? [{ id: 'serial-1' }] : []),
    subscribe: (id, listener, { scope }) => {
      assert.equal(scope.projectKey, PROJECT);
      listeners.set(id, listener);
      return () => listeners.delete(id);
    },
  };
  const { debugTools, call } = makeHarness({ serial });
  const open = await call('debug.session', { ...OPEN_ARGS, requestId: 'open-trace' });
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const started = await call('debug.trace', {
    action: 'start', sessionId, generation, requestId: 'trace-1',
    source: 'serial_event', streamRef: 'serial-1', maxEvents: 8, durationMs: 60_000,
    filter: { contains: 'RX' },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.value.traceId, 'trace-1');
  const listener = listeners.get('serial-1');
  assert.equal(typeof listener, 'function');
  for (let index = 0; index < 10; index += 1) {
    listener({ type: 'data', lines: [{ text: `RX ${index}`, hostTime: T0 + index }] });
  }
  listener({ type: 'data', lines: [{ text: 'other line', hostTime: T0 + 99 }] });
  const read = await call('debug.trace', { action: 'read', traceId: 'trace-1', after: 0, limit: 128 });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.value.events.length, 8);
  assert.equal(read.value.lost.bufferOverwrite, 2);
  assert.deepEqual(read.value.gaps, [{ from: 1, to: 2, reason: 'buffer-overwrite' }]);
  assert.equal(read.value.events[0].seq, 3);
  assert.equal(read.value.events.at(-1).seq, 10);
  assert.ok(read.value.events.every((event) => event.text.startsWith('RX')));
  const stopped = await call('debug.trace', { action: 'stop', traceId: 'trace-1' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.state, 'stopped');
  const stoppedAgain = await call('debug.trace', { action: 'stop', traceId: 'trace-1' });
  assert.equal(stoppedAgain.value.alreadyStopped, true);
  const rejected = await call('debug.trace', {
    action: 'start', sessionId, generation, requestId: 'trace-rtt',
    source: 'rtt', streamRef: 'serial-1',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'unsupported');
  await call('debug.session', { action: 'close', sessionId, generation });
  await debugTools.dispose();
});

test('capture preconditions: idempotent open, live read needs halt, unknown state refuses auto-halt, manual pause survives close', async () => {
  const { debugTools, created, call } = makeHarness();
  const first = await call('debug.session', { ...OPEN_ARGS, requestId: 'open-idem' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const sessionId = first.value.session.sessionId;
  const generation = first.value.session.generation;
  const again = await call('debug.session', { ...OPEN_ARGS, requestId: 'open-idem' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.value.session.sessionId, sessionId, '同 requestId 重试返回原会话');
  assert.equal(created.length, 1, '幂等重试不得开第二个进程');
  const conflict = await call('debug.session', { ...OPEN_ARGS, requestId: 'open-idem', onClose: 'resume_if_host_paused' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'request_conflict');

  const adapter = created[0];
  const beforeLive = adapter.count();
  const live = await call('debug.inspect', {
    action: 'read', sessionId, generation,
    items: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(live.ok, false);
  assert.equal(live.error.code, 'needs_halt');
  assert.ok(adapter.count() > beforeLive, '实时读只做了状态查询');
  assert.doesNotMatch(created[0].adapter.output().stderr, /cmd halt/, '实时读绝不隐式 halt');

  const halt = await call('debug.control', { action: 'halt', sessionId, generation, requestId: 'halt-1', core: 0 });
  assert.equal(halt.ok, true, JSON.stringify(halt));
  assert.equal(halt.value.changed, true);
  const close = await call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.cleanup.manualPause, 'left_halted_manual');
  assert.equal(close.value.finalCores[0].state, 'halted', '手动暂停不因 close 被无条件恢复');
  await debugTools.dispose();
});

test('capture refuses auto-halt when the original state is unknown', async () => {
  const { debugTools, created, call } = makeHarness({ mode: 'state-unknown' });
  const open = await call('debug.session', { ...OPEN_ARGS, requestId: 'open-unknown' });
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const capture = await call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cap-unknown',
    include: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(capture.ok, false);
  assert.equal(capture.error.code, 'state_unknown');
  assert.equal(capture.error.executed, false);
  assert.doesNotMatch(created[0].adapter.output().stderr, /cmd halt/, '原状态未知不得发 halt');
  await call('debug.session', { action: 'close', sessionId, generation });
  await debugTools.dispose();
});


test('A1: real /mcp path lists and calls the five debug tools with an MCP project token', async () => {
  const { debugTools, dispatcher, clients, token } = makeHarness({
    enabled: false,
    enumerator: async () => [],
  });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const url = `http://127.0.0.1:${port}${ENDPOINTS.MCP}?token=${encodeURIComponent(token)}`;
  const call = async (message) => (await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message),
  })).json();
  try {
    const listed = await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = listed.result.tools.map((tool) => tool.name);
    for (const name of ['debug_session', 'debug_inspect', 'debug_control', 'debug_trace', 'debug_experiment']) {
      assert.ok(names.includes(name), `${name} missing from /mcp tools/list`);
    }
    const probes = await call({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'debug_session', arguments: { project: PROJECT, action: 'probes' } },
    });
    const payload = JSON.parse(probes.result.content[0].text);
    assert.equal(payload.ok, true, JSON.stringify(payload));
    assert.equal(payload.startedOpenOcd, false);
    const universal = await call({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'debug', arguments: { project: PROJECT, action: 'probes' } },
    });
    assert.equal(universal.error.code, -32602, '不存在第六个万能 debug 工具');
    const viaRpc = await fetch(`http://127.0.0.1:${port}${ENDPOINTS.RPC}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-skylight-token': token },
      body: JSON.stringify({ action: 'debug.session', params: { projectKey: PROJECT, action: 'probes' }, client: { kind: 'mcp' } }),
    });
    const rpcBody = await viaRpc.json();
    assert.equal(rpcBody.ok, false, 'debug.* 不进入公开 /rpc 动作面');
    assert.equal(rpcBody.error.code, 'host/internal');
  } finally {
    await host.close();
    await debugTools.dispose();
  }
});

/** 合成最小 ELF32 Xtensa（仅符号表），用于验证变量/任务符号匹配逻辑；不是真实固件。 */
function buildElf(symbols) {
  const shstr = Buffer.from('\0.shstrtab\0.strtab\0.symtab\0', 'utf8');
  const shstrOff = (name) => shstr.indexOf(Buffer.from(`\0${name}\0`)) + 1;
  const names = symbols.map((symbol) => symbol.name);
  const strtab = Buffer.concat([Buffer.from([0]), ...names.map((name) => Buffer.from(`${name}\0`, 'utf8'))]);
  const nameOffsets = new Map();
  let cursor = 1;
  for (const name of names) { nameOffsets.set(name, cursor); cursor += Buffer.byteLength(name) + 1; }
  const symtab = Buffer.alloc(16 * (symbols.length + 1));
  symbols.forEach((symbol, index) => {
    const at = 16 * (index + 1);
    symtab.writeUInt32LE(nameOffsets.get(symbol.name), at);
    symtab.writeUInt32LE(symbol.address >>> 0, at + 4);
    symtab.writeUInt32LE(symbol.size ?? 0, at + 8);
    symtab[at + 12] = (1 << 4) | (symbol.type ?? 1);
    symtab[at + 13] = 0;
    symtab.writeUInt16LE(1, at + 14);
  });
  const shstrOffValue = 52;
  const strtabOffValue = shstrOffValue + shstr.length;
  const symtabOffValue = strtabOffValue + strtab.length;
  const shoff = symtabOffValue + symtab.length;
  const header = Buffer.alloc(52);
  header[0] = 0x7f; header[1] = 0x45; header[2] = 0x4c; header[3] = 0x46;
  header[4] = 1; header[5] = 1; header[6] = 1;
  header.writeUInt16LE(2, 16);
  header.writeUInt16LE(94, 18);
  header.writeUInt32LE(1, 20);
  header.writeUInt32LE(shoff, 32);
  header.writeUInt16LE(52, 40);
  header.writeUInt16LE(40, 46);
  header.writeUInt16LE(4, 48);
  header.writeUInt16LE(1, 50);
  const sections = Buffer.alloc(40 * 4);
  const writeSection = (index, nameOffset, type, offset, size, link = 0, entsize = 0) => {
    const at = 40 * index;
    sections.writeUInt32LE(nameOffset, at);
    sections.writeUInt32LE(type, at + 4);
    sections.writeUInt32LE(0, at + 8);
    sections.writeUInt32LE(0, at + 12);
    sections.writeUInt32LE(offset, at + 16);
    sections.writeUInt32LE(size, at + 20);
    sections.writeUInt32LE(link, at + 24);
    sections.writeUInt32LE(1, at + 32);
    sections.writeUInt32LE(entsize, at + 36);
  };
  writeSection(1, shstrOff('.shstrtab'), 3, shstrOffValue, shstr.length, 0, 0);
  writeSection(2, shstrOff('.strtab'), 3, strtabOffValue, strtab.length, 0, 0);
  writeSection(3, shstrOff('.symtab'), 2, symtabOffValue, symtab.length, 2, 16);
  return Buffer.concat([header, shstr, strtab, symtab, sections]);
}

test('control: reset/step, owned hardware breakpoint hit with stopId, watchpoint set/remove, close cleanup', async () => {
  const { debugTools, created, call } = makeHarness({ mode: 'bp-hit' });
  const open = await call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;

  const reset = await call('debug.control', {
    action: 'reset', sessionId, generation, requestId: 'reset-1', resetType: 'halt',
  });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal(reset.value.after, 'halted');
  assert.match(reset.value.stopId, /^stop-/);
  assert.equal(reset.value.rebind.deviceId, DEVICE);
  const resetEvent = reset.value.stopId;
  const stateAfterReset = await call('debug.session', { action: 'state', sessionId, generation });
  assert.ok(stateAfterReset.value.stopEvents.some((event) => event.stopId === resetEvent && event.reason === 'reset'));

  const step = await call('debug.control', {
    action: 'step', sessionId, generation, requestId: 'step-1', level: 'instruction', stopId: reset.value.stopId,
  });
  assert.equal(step.ok, true, JSON.stringify(step));
  assert.notEqual(step.value.beforePc, step.value.afterPc);
  assert.match(step.value.stopId, /^stop-/);

  const bp = await call('debug.control', {
    action: 'breakpoint_set', sessionId, generation, requestId: 'bp-1',
    address: step.value.afterPc, length: 4, type: 'hw',
  });
  assert.equal(bp.ok, true, JSON.stringify(bp));
  assert.match(bp.value.handle, /^bp-/);
  assert.equal(bp.value.owner.kind, 'mcp');
  const resume = await call('debug.control', {
    action: 'resume', sessionId, generation, requestId: 'resume-hit-1', stopId: step.value.stopId,
  });
  assert.equal(resume.ok, true, JSON.stringify(resume));
  assert.equal(resume.value.after, 'halted');
  assert.equal(resume.value.hit.reason, 'breakpoint_hit');
  assert.equal(resume.value.hit.handle, bp.value.handle);
  const stateHit = await call('debug.session', { action: 'state', sessionId, generation });
  assert.ok(stateHit.value.stopEvents.some((event) => event.stopId === resume.value.stopId && event.reason === 'breakpoint_hit'));

  const removed = await call('debug.control', {
    action: 'breakpoint_remove', sessionId, generation, requestId: 'bp-remove-1', handle: bp.value.handle,
  });
  assert.equal(removed.ok, true, JSON.stringify(removed));

  const wp = await call('debug.control', {
    action: 'watchpoint_set', sessionId, generation, requestId: 'wp-1',
    address: '0x3fc88000', length: 4, access: 'w',
  });
  assert.equal(wp.ok, true, JSON.stringify(wp));
  assert.match(wp.value.handle, /^wp-/);
  const wpRemoved = await call('debug.control', {
    action: 'watchpoint_remove', sessionId, generation, requestId: 'wp-remove-1', handle: wp.value.handle,
  });
  assert.equal(wpRemoved.ok, true, JSON.stringify(wpRemoved));

  const close = await call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.deepEqual(close.value.cleanup.breakpointsRemoved, []);
  assert.deepEqual(close.value.cleanup.watchpointsRemoved, []);
  assert.equal(close.value.cleanup.debugRegisterCleanup.ok, true);
  const log = created[0].adapter.output().stderr;
  assert.match(log, /cmd targets esp32s3\.cpu0/);
  assert.match(log, /cmd reset halt/);
  assert.match(log, /cmd step/);
  assert.match(log, /cmd bp 0x[0-9a-f]+ 4 hw/);
  assert.match(log, /cmd wp 0x3fc88000 4 w/);
  await debugTools.dispose();
});

test('grent: action-scoped grants reject expired/wrong-action/missing before hardware', async () => {
  const auditRows = [];
  const audit = { recordBestEffort(row) { auditRows.push(row); return row; } };
  const { createControlAuthorizer } = await import('../host/control-authorizer.js');
  const authorizer = createControlAuthorizer({ now: () => T0 });
  const { debugTools, created, call } = makeHarness({ audit, controlAuthorizer: authorizer });
  const open = await call('debug.session', { ...OPEN_ARGS });
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const adapter = created[0];
  const before = adapter.count();
  const include = [{ kind: 'registers', names: ['pc'] }];
  const allowed = await call('debug.control', { action: 'capture', sessionId, generation, requestId: 'allow-ok', include });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.ok(adapter.count() > before, '项目内合法动作无需二次人工审批即可执行');
  assert.equal('requires_approval' in allowed, false);

  authorizer.revoke({ level: 'project', projectKey: PROJECT });
  const afterRevoke = adapter.count();
  const denied = await call('debug.control', { action: 'capture', sessionId, generation, requestId: 'deny-revoked', include });
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.equal(denied.error.code, 'permission_denied');
  assert.equal(denied.error.executed, false);
  assert.equal(denied.error.details.reason, 'authorization-revoked', JSON.stringify(denied));
  assert.equal(adapter.count(), afterRevoke, '撤权后零硬件调用');
  assert.ok(auditRows.some((row) => row.action === 'debug.control' && row.outcome === 'blocked' && row.details?.grantResult === 'authorization-revoked'));
  await call('debug.session', { action: 'close', sessionId, generation });
  await debugTools.dispose();
});

test('inspect: ELF variables/tasks decode from captured memory, missing variables stay not_captured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skylight-debug-elf-'));
  try {
    const elfPath = join(dir, 'receiver.elf');
    await writeFile(elfPath, buildElf([
      { name: 'ESP_HAL_WAKE_LOCK_COUNT', address: 0x3fc88000, size: 4, type: 1 },
      { name: 'pxCurrentTCBs', address: 0x3fc88010, size: 8, type: 1 },
    ]));
    const { debugTools, call } = makeHarness({ elfs: { receiver: elfPath } });
    const open = await call('debug.session', { ...OPEN_ARGS, elfRef: 'receiver' });
    assert.equal(open.ok, true, JSON.stringify(open));
    assert.equal(open.value.elf.ref, 'receiver');
    assert.equal(open.value.elf.match.verified, false);
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const capture = await call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'elf-capture',
      include: [
        { kind: 'registers', names: ['pc', 'ps', 'a1'] },
        { kind: 'variable', name: 'ESP_HAL_WAKE_LOCK_COUNT', frame: 0 },
        { kind: 'tasks' },
      ],
    });
    assert.equal(capture.ok, true, JSON.stringify(capture));
    const inspect = await call('debug.inspect', {
      action: 'read', snapshotId: capture.value.snapshotId,
      items: [
        { kind: 'variable', name: 'ESP_HAL_WAKE_LOCK_COUNT', frame: 0 },
        { kind: 'tasks' },
        { kind: 'variable', name: 'missing_variable', frame: 0 },
      ],
    });
    assert.equal(inspect.ok, true, JSON.stringify(inspect));
    assert.equal(inspect.value.items[0].status, 'ok');
    assert.equal(inspect.value.items[0].value, '0x3fc88000');
    assert.equal(inspect.value.items[0].symbolMatch.verified, false);
    assert.equal(inspect.value.items[1].status, 'ok');
    assert.equal(inspect.value.items[1].currentTcbPointer, '0x3fc88010');
    assert.equal(inspect.value.items[2].status, 'not_captured');
    await call('debug.session', { action: 'close', sessionId, generation });
    await debugTools.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('A2: no target, device mismatch, same-device contention, stale generation never misoperate', async () => {
  // 无目标/无探针身份：真实适配器启动失败，服务不建会话/设备，进程清理。
  const noTarget = makeHarness({ mode: 'no-serial' });
  const probes = await noTarget.call('debug.session', { action: 'probes' });
  assert.equal(probes.ok, true);
  const failed = await noTarget.call('debug.session', { ...OPEN_ARGS, requestId: 'no-target-open' });
  assert.equal(failed.ok, false);
  assert.ok(['unsupported', 'state_unknown', 'disconnected'].includes(failed.error.code), JSON.stringify(failed.error));
  assert.equal(noTarget.debugTools.stats().sessions, 0);
  await noTarget.debugTools.dispose();

  // 并发 open：opening 锁在 adapter 前，两个请求只能有一个启动 OpenOCD。
  const concurrent = makeHarness();
  const [firstOpen, secondOpen] = await Promise.all([
    concurrent.call('debug.session', { ...OPEN_ARGS, requestId: 'concurrent-1' }),
    concurrent.call('debug.session', { ...OPEN_ARGS, requestId: 'concurrent-2' }),
  ]);
  assert.equal([firstOpen, secondOpen].filter((result) => result.ok === true).length, 1, '并发 open 只能成功一个');
  assert.equal(concurrent.created.length, 1, '并发 open 只允许一个适配器/OpenOCD');
  const winner = firstOpen.ok === true ? firstOpen : secondOpen;
  await concurrent.call('debug.session', { action: 'close', sessionId: winner.value.session.sessionId, generation: winner.value.session.generation });
  await concurrent.debugTools.dispose();

  const { debugTools, created, call } = makeHarness();
  const wrong = await call('debug.session', {
    ...OPEN_ARGS, requestId: 'wrong-device', deviceRef: 'esp32s3:00:00:00:00:00:00',
  });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error.code, 'permission_denied');
  // PR #9：授权来自宿主连接+项目令牌；错误目标在探针/身份绑定阶段结构化拒绝。
  assert.equal(wrong.error.details.reason, 'device-mismatch');
  assert.equal(debugTools.stats().sessions, 0);

  const open = await call('debug.session', { ...OPEN_ARGS, requestId: 'contention-open' });
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const processesBeforeSecondOpen = created.length;
  const second = await call('debug.session', { ...OPEN_ARGS, requestId: 'contention-open-2' });
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'busy');
  assert.equal(created.length, processesBeforeSecondOpen, '同设备竞争不得启动第二个进程');
  const close = await call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true);
  const stale = await call('debug.session', { action: 'state', sessionId, generation: generation + 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'stale_session');
  await debugTools.dispose();
});

test('A3/A4: expired snapshot, unsafe registers/memory, read failure restores, capture idempotency and busy during in-flight', async () => {
  let clock = T0;
  const { debugTools, created, call } = makeHarness({ now: () => clock });
  const open = await call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const include = [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }];
  const capture = await call('debug.control', { action: 'capture', sessionId, generation, requestId: 'expiry-cap', include });
  assert.equal(capture.ok, true, JSON.stringify(capture));
  const requestsAfterCapture = created[0].count();
  const repeated = await call('debug.control', { action: 'capture', sessionId, generation, requestId: 'expiry-cap', include });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.value.snapshotId, capture.value.snapshotId, '同 requestId 重试不得二次暂停');
  assert.equal(created[0].count(), requestsAfterCapture, '幂等重放不发硬件命令');
  clock += 10 * 60 * 1000 + 1;
  const expired = await call('debug.inspect', { action: 'read', snapshotId: capture.value.snapshotId, items: [{ kind: 'registers', names: ['pc'] }] });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'expired');
  const unsafeRegister = await call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'fifo-reg', include: [{ kind: 'registers', names: ['fifo'] }],
  });
  assert.equal(unsafeRegister.ok, false);
  assert.equal(unsafeRegister.error.code, 'invalid_argument'); // 只有未知可选项，preflight 拒绝为无有效寄存器
  const unsafeMemory = await call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'unsafe-mem', include: [{ kind: 'memory', address: '0x50000000', length: 4 }],
  });
  assert.equal(unsafeMemory.ok, false);
  assert.equal(unsafeMemory.error.code, 'unsafe_read');
  await call('debug.session', { action: 'close', sessionId, generation });
  await debugTools.dispose();

  const readFail = makeHarness({ mode: 'reg-error' });
  const openFail = await readFail.call('debug.session', OPEN_ARGS);
  assert.equal(openFail.ok, true, JSON.stringify(openFail));
  const failSession = openFail.value.session.sessionId;
  const failGeneration = openFail.value.session.generation;
  const failedRead = await readFail.call('debug.control', {
    action: 'capture', sessionId: failSession, generation: failGeneration, requestId: 'read-fail',
    include: [{ kind: 'registers', names: ['pc', 'ps'] }],
  });
  assert.equal(failedRead.ok, false);
  assert.notEqual(failedRead.ok, true);
  assert.match(readFail.created[0].adapter.output().stderr, /cmd halt/);
  assert.match(readFail.created[0].adapter.output().stderr, /cmd resume/, '读取失败仍走恢复清理');
  assert.equal(failedRead.capture, 'partial');
  assert.equal(failedRead.restore, 'resumed');
  await readFail.call('debug.session', { action: 'close', sessionId: failSession, generation: failGeneration });
  await readFail.debugTools.dispose();

  const busy = makeHarness({ mode: 'hang-read' });
  const openBusy = await busy.call('debug.session', OPEN_ARGS);
  assert.equal(openBusy.ok, true, JSON.stringify(openBusy));
  const busySession = openBusy.value.session.sessionId;
  const busyGeneration = openBusy.value.session.generation;
  const controller = new AbortController();
  const inFlight = busy.call('debug.control', {
    action: 'capture', sessionId: busySession, generation: busyGeneration, requestId: 'in-flight', include,
  }, { signal: controller.signal });
  await until(async () => /cmd reg pc/.test(busy.created[0].adapter.output().stderr), 'in-flight capture read');
  const busyReply = await busy.call('debug.control', {
    action: 'breakpoint_set', sessionId: busySession, generation: busyGeneration, requestId: 'concurrent-bp',
    address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(busyReply.ok, false);
  assert.ok(['busy', 'invalid_argument'].includes(busyReply.error.code), JSON.stringify(busyReply.error));
  controller.abort();
  await inFlight;
  await busy.call('debug.session', { action: 'close', sessionId: busySession, generation: busyGeneration });
  await busy.debugTools.dispose();
});

async function until(predicate, label, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((done) => { setTimeout(done, 10); });
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('A5 trace: capacity 4 with 6 events retains 4 and reports 2 overwritten; two readers; stop/read; source lost', async () => {
  const listeners = new Map();
  const serial = {
    listSessions: ({ scope }) => (scope.projectKey === PROJECT ? [{ id: 'serial-1' }] : []),
    subscribe: (id, listener, { scope }) => {
      assert.equal(scope.projectKey, PROJECT);
      listeners.set(id, listener);
      return () => listeners.delete(id);
    },
  };
  const { debugTools, call } = makeHarness({ serial });
  const open = await call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const started = await call('debug.trace', {
    action: 'start', sessionId, generation, requestId: 'a5-trace-1', source: 'serial_event', streamRef: 'serial-1',
    maxEvents: 4, durationMs: 60_000, filter: { contains: 'RX' },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const listener = listeners.get('serial-1');
  for (let index = 1; index <= 6; index += 1) {
    listener({ type: 'data', lines: [{ text: `RX ${index}`, hostTime: T0 + index * 1000, seq: index }] });
  }
  const readA = await call('debug.trace', { action: 'read', traceId: started.value.traceId, after: 0, limit: 128 });
  assert.equal(readA.ok, true);
  assert.equal(readA.value.events.length, 4);
  assert.equal(readA.value.lost.bufferOverwrite, 2);
  assert.deepEqual(readA.value.gaps, [{ from: 1, to: 2, reason: 'buffer-overwrite' }]);
  assert.deepEqual(readA.value.events.map((event) => event.seq), [3, 4, 5, 6]);
  const readB = await call('debug.trace', { action: 'read', traceId: started.value.traceId, after: 3, limit: 128 });
  assert.deepEqual(readB.value.events.map((event) => event.seq), [4, 5, 6], '第二个读者从自己的游标读取');
  const stopped = await call('debug.trace', { action: 'stop', traceId: started.value.traceId });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.state, 'stopped');
  const afterStop = await call('debug.trace', { action: 'read', traceId: started.value.traceId, after: 0, limit: 128 });
  assert.equal(afterStop.value.events.length, 4, '停后回读保留期记录');
  const stoppedAgain = await call('debug.trace', { action: 'stop', traceId: started.value.traceId });
  assert.equal(stoppedAgain.value.alreadyStopped, true);

  const lostStart = await call('debug.trace', {
    action: 'start', sessionId, generation, requestId: 'a5-trace-lost', source: 'serial_event', streamRef: 'serial-1',
    maxEvents: 4, durationMs: 60_000,
  });
  assert.equal(lostStart.ok, true, JSON.stringify(lostStart));
  const lostListener = listeners.get('serial-1');
  lostListener({ type: 'data', lines: [{ text: 'RX before lost', hostTime: T0 + 100, seq: 1 }] });
  lostListener({ type: 'state', state: 'error', code: 'device/lost' });
  const lostStatus = await call('debug.trace', { action: 'status', traceId: lostStart.value.traceId });
  assert.equal(lostStatus.value.state, 'stopped');
  assert.equal(lostStatus.value.stopReason, 'source-lost');
  assert.equal(lostStatus.value.lost.sourceLost, true);
  const rtt = await call('debug.trace', {
    action: 'start', sessionId, generation, requestId: 'a5-rtt', source: 'rtt', streamRef: 'serial-1',
  });
  assert.equal(rtt.ok, false);
  assert.equal(rtt.error.code, 'unsupported');
  await call('debug.session', { action: 'close', sessionId, generation });
  await debugTools.dispose();
});

function experimentHarness() {
  const listeners = new Map();
  const serial = {
    listSessions: ({ scope }) => (scope.projectKey === PROJECT ? [{ id: 'serial-1' }] : []),
    subscribe: (id, listener, { scope }) => {
      assert.equal(scope.projectKey, PROJECT);
      listeners.set(id, listener);
      return () => listeners.delete(id);
    },
  };
  return { serial, listeners };
}

test('A6 experiment: 6 events -> 5 intervals mean 1300, only third 2500 abnormal; context and result', async () => {
  const { serial, listeners } = experimentHarness();
  const { debugTools, call } = makeHarness({ serial });
  const open = await call('debug.session', OPEN_ARGS);
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const plan = await call('debug.experiment', {
    action: 'plan', sessionId, generation,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX ready', gapThresholdMs: 3000 },
    collect: [{ kind: 'event_interval_ms' }],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 5, timeoutMs: 30_000,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  const started = await call('debug.experiment', {
    action: 'start', planId: plan.value.planId, sessionId, generation, requestId: 'exp-start-1',
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.value.state, 'armed');
  assert.equal(started.value.requiredEvents, 6);
  const listener = listeners.get('serial-1');
  for (const [index, hostTime] of [0, 1000, 2000, 4500, 5500, 6500].entries()) {
    listener({ type: 'data', lines: [{ text: 'RX ready', hostTime: T0 + hostTime, seq: index + 1 }] });
  }
  const status = await call('debug.experiment', { action: 'status', planId: plan.value.planId });
  assert.equal(status.value.state, 'completed');
  const result = await call('debug.experiment', { action: 'result', planId: plan.value.planId });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.result.counts.events, 6);
  assert.equal(result.value.result.counts.valid, 5);
  assert.equal(result.value.result.stats.meanMs, 1300);
  assert.equal(result.value.result.counts.abnormal, 1);
  assert.equal(result.value.result.abnormal[0].index, 3);
  assert.equal(result.value.result.abnormal[0].deltaMs, 2500);
  assert.equal(result.value.result.pass, false);
  assert.equal(result.value.result.clock, 'host-observed');
  assert.ok(typeof result.value.result.context.runId === 'string');
  await call('debug.session', { action: 'close', sessionId, generation });
  await debugTools.dispose();
});

test('A6 experiment: gap invalid, zero samples timeout retains events, cancel stops next round', async () => {
  const { serial, listeners } = experimentHarness();
  const { debugTools, call } = makeHarness({ serial });
  const open = await call('debug.session', OPEN_ARGS);
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const plan = await call('debug.experiment', {
    action: 'plan', sessionId, generation,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX', gapThresholdMs: 1000 },
    collect: [{ kind: 'event_interval_ms' }],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 2, timeoutMs: 30_000, onGap: 'invalidate',
  });
  const start = await call('debug.experiment', { action: 'start', planId: plan.value.planId, sessionId, generation, requestId: 'exp-start-gap' });
  assert.equal(start.ok, true, JSON.stringify(start));
  const listener = listeners.get('serial-1');
  listener({ type: 'data', lines: [{ text: 'RX', hostTime: T0, seq: 1 }] });
  listener({ type: 'data', lines: [{ text: 'RX', hostTime: T0 + 1000, seq: 2 }] });
  listener({ type: 'data', lines: [{ text: 'RX', hostTime: T0 + 5000, seq: 4 }] });
  const result = await call('debug.experiment', { action: 'result', planId: plan.value.planId });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.result.counts.valid, 1);
  assert.equal(result.value.result.counts.invalid, 1);
  assert.equal(result.value.result.invalid[0].invalidReason, 'sequence-gap');
  await call('debug.session', { action: 'close', sessionId, generation });
  await debugTools.dispose();

  const zero = experimentHarness();
  const zeroHarness = makeHarness({ serial: zero.serial });
  const zeroOpen = await zeroHarness.call('debug.session', OPEN_ARGS);
  const zeroSession = zeroOpen.value.session.sessionId;
  const zeroGeneration = zeroOpen.value.session.generation;
  const zeroPlan = await zeroHarness.call('debug.experiment', {
    action: 'plan', sessionId: zeroSession, generation: zeroGeneration,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'NEVER' },
    collect: [{ kind: 'event_interval_ms' }], compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 1, timeoutMs: 1000,
  });
  const zeroStart = await zeroHarness.call('debug.experiment', { action: 'start', planId: zeroPlan.value.planId, sessionId: zeroSession, generation: zeroGeneration, requestId: 'exp-start-zero' });
  assert.equal(zeroStart.ok, true, JSON.stringify(zeroStart));
  await new Promise((done) => { setTimeout(done, 1150); });
  const timed = await zeroHarness.call('debug.experiment', { action: 'status', planId: zeroPlan.value.planId });
  assert.equal(timed.value.state, 'timed_out');
  const zeroResult = await zeroHarness.call('debug.experiment', { action: 'result', planId: zeroPlan.value.planId });
  assert.equal(zeroResult.value.result.verdict, 'no_samples');
  assert.equal(zeroResult.value.result.pass, false);
  await zeroHarness.call('debug.session', { action: 'close', sessionId: zeroSession, generation: zeroGeneration });
  await zeroHarness.debugTools.dispose();

  const cancel = experimentHarness();
  const cancelHarness = makeHarness({ serial: cancel.serial });
  const cancelOpen = await cancelHarness.call('debug.session', OPEN_ARGS);
  const cancelSession = cancelOpen.value.session.sessionId;
  const cancelGeneration = cancelOpen.value.session.generation;
  const cancelPlan = await cancelHarness.call('debug.experiment', {
    action: 'plan', sessionId: cancelSession, generation: cancelGeneration,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX' },
    collect: [{ kind: 'event_interval_ms' }], compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 5, timeoutMs: 30_000,
  });
  const cancelStart = await cancelHarness.call('debug.experiment', { action: 'start', planId: cancelPlan.value.planId, sessionId: cancelSession, generation: cancelGeneration, requestId: 'exp-start-cancel' });
  assert.equal(cancelStart.ok, true, JSON.stringify(cancelStart));
  const cancelListener = cancel.listeners.get('serial-1');
  cancelListener({ type: 'data', lines: [{ text: 'RX', hostTime: T0, seq: 1 }] });
  const cancelled = await cancelHarness.call('debug.experiment', { action: 'cancel', planId: cancelPlan.value.planId });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.value.state, 'cancelled');
  assert.equal(cancelled.value.noNextRound, true);
  assert.equal(cancel.listeners.has('serial-1'), false, '取消后释放订阅，不再开下一轮');
  await cancelHarness.call('debug.session', { action: 'close', sessionId: cancelSession, generation: cancelGeneration });
  await cancelHarness.debugTools.dispose();
});

// 零人工审批契约补充断言（与上方生产行为契约同源）
test('zero-approval invariant: schema carries no human grantRef or pending-approval channel', async () => {
  const { TOOLS } = await import('../host/mcp-face.js');
  assert.equal('grantRef' in TOOLS[0].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[1].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[2].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[3].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[4].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[5].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[6].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[7].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[8].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[9].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[10].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[11].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[12].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[13].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[14].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
});

test('DOT-004: owned-halt cleanup restores our own paused target after initiator revocation without expanding authority', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dot004-owned-halt-'));
  const auditRows = [];
  const audit = { async recordBestEffort(row) { auditRows.push(row); } };
  let commandIndex = 0;
  const authorizer = createControlAuthorizer({ now: () => T0 });
  const { debugTools, call } = makeHarness({
    now: () => T0,
    audit,
    controlAuthorizer: authorizer,
    adapterFactory: () => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
        expectedSerial: MAC, adapterSerial: MAC,
        requestTimeoutMs: 2000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      return {
        request: async (request) => {
          commandIndex += 1;
          // halt 确认后、首条读取命令之前撤销发起者授权。
          if (request?.method === 'capture') {
            const originalCanCapture = request.params.canCapture;
            let calls = 0;
            request.params.canCapture = () => {
              const ok = originalCanCapture();
              calls += 1;
              // captureImpl 确认 owned halt 后、进入读取循环前撤权。
              if (calls === 6) authorizer.revoke({ level: 'project', projectKey: PROJECT });
              return ok;
            };
          }
          return raw.request(request);
        },
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'dot004-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const include = [{ kind: 'registers', names: ['pc'] }];
    const result = await call('debug.control', { action: 'capture', sessionId, generation, requestId: 'dot004-capture', include });


    assert.equal(result.ok, false, '撤权后必须停止读取');
    assert.equal(result.error.code, 'permission_denied', JSON.stringify(result));
    assert.equal(result.error.details.reason, 'capture-authorization-lost', JSON.stringify(result));
    assert.equal(result.haltedByUs, true, JSON.stringify(result));
    assert.equal(result.after, 'running', JSON.stringify(result));
    assert.equal(result.restore, 'resumed', JSON.stringify(result));
    assert.equal(authorizer.stats().ownedHalts, 0, '清理责任在本次操作结束后释放');

    const denied = await call('debug.control', { action: 'capture', sessionId, generation, requestId: 'dot004-denied', include });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.details.reason, 'authorization-revoked');
    await call('debug.session', { action: 'close', sessionId, generation, reason: 'dot004-close' });
  } finally {
    await debugTools.dispose();
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test('DOT-004: pre-existing halted target is never resumed; revocation during read restores nothing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dot004-prehalted-'));
  const auditRows = [];
  const audit = { async recordBestEffort(row) { auditRows.push(row); } };
  const authorizer = createControlAuthorizer({ now: () => T0 });
  let adapterRef = null;
  const { debugTools, call } = makeHarness({
    mode: 'initially-halted',
    now: () => T0,
    audit,
    controlAuthorizer: authorizer,
    adapterFactory: (adapterOptions) => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: { ...process.env, FAKE_OPENOCD_MODE: 'initially-halted' },
        expectedSerial: MAC, adapterSerial: MAC,
        requestTimeoutMs: 2000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adapterRef = raw;
      return {
        request: async (request) => {
          if (request?.method === 'capture') {
            const originalCanCapture = request.params.canCapture;
            let calls = 0;
            request.params.canCapture = () => {
              const ok = originalCanCapture();
              calls += 1;
              // 原本 halted：capture 内预检确认 halted 后、读取循环前撤权（第 3 次放行后撤权，第 4 次起拒绝）。
              if (calls === 3) authorizer.revoke({ level: 'project', projectKey: PROJECT });
              return ok;
            };
          }
          return raw.request(request);
        },
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'dot004-pre-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const include = [{ kind: 'registers', names: ['pc'] }];
    const result = await call('debug.control', { action: 'capture', sessionId, generation, requestId: 'dot004-pre-capture', include });
    assert.equal(result.ok, false, '读取开始后撤权必须拒绝交付数据');
    assert.equal(result.error.code, 'permission_denied', JSON.stringify(result));
    assert.equal(result.error.details.reason, 'capture-authorization-lost', JSON.stringify(result));
    assert.equal(result.before, 'halted', JSON.stringify(result));
    assert.equal(result.after, 'halted', JSON.stringify(result));
    assert.equal(result.haltedByUs, false, JSON.stringify(result));
    assert.equal(result.restore, 'not_needed', JSON.stringify(result));
    assert.equal(result.ownership, 'pre-existing', JSON.stringify(result));
    assert.equal(authorizer.stats().ownedHalts, 0, '原本 halted 不登记 owned halt');
    const log = adapterRef.output().stderr;
    assert.match(log, /cmd esp32s3\.cpu0 curstate/, '实际回读过 CPU0 状态');
    assert.doesNotMatch(log, /cmd halt/, '原本 halted 不发送 halt');
    assert.doesNotMatch(log, /cmd resume/, '原本 halted 绝不发送 resume');
    assert.doesNotMatch(log, /UNEXPECTED_RESUME_IN_INITIALLY_HALTED/, '假适配器未收到 resume');
  } finally {
    await debugTools.dispose();
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});


async function waitForPath(path, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await sleep(5);
  }
  return false;
}

test('DOT-004-B: real service sessions on independent targets interleave; A revocation resumes only A while B is unaffected', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot004-interleave-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const readyA = join(workDir, 'reg-ready-a');
  const releaseA = join(workDir, 'reg-release-a');
  const enableA = join(workDir, 'reg-enable-a');
  const readyB = join(workDir, 'reg-ready-b');
  const releaseB = join(workDir, 'reg-release-b');
  const enableB = join(workDir, 'reg-enable-b');
  const macB = 'CC:68:C7:8D:B4:0D';
  const deviceB = `esp32s3:${macB}`;
  const probeRefB = `usb-jtag:${macB}`;
  const enumerator = async () => [
    { probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`, serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true },
    { probeRef: probeRefB, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${macB}`, serial: macB, serialNumber: macB, mac: macB, present: true, recognized: true },
  ];
  const authorizer = createControlAuthorizer({ now: () => T0 });
  const adaptersByTarget = [];
  const h = makeHarness({
    now: () => T0,
    controlAuthorizer: authorizer,
    enumerator,
    adapterFactory: (adapterOptions) => {
      const isB = adapterOptions?.expectedSerial === macB;
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: {
          ...process.env,
          FAKE_OPENOCD_MODE: 'normal',
          ...(isB
            ? { FAKE_OPENOCD_MAC: macB, FAKE_REG_READY_FILE: readyB, FAKE_REG_RELEASE_FILE: releaseB, FAKE_REG_ENABLE_FILE: enableB, FAKE_OPENOCD_PC: '0x42010001' }
            : { FAKE_REG_READY_FILE: readyA, FAKE_REG_RELEASE_FILE: releaseA, FAKE_REG_ENABLE_FILE: enableA }),
        },
        expectedSerial: adapterOptions?.expectedSerial ?? MAC,
        adapterSerial: adapterOptions?.expectedSerial ?? MAC,
        requestTimeoutMs: 3000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adaptersByTarget.push({ isB, raw });
      return {
        request: (request) => raw.request(request),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const tokenB = h.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
    const callB = (action, params = {}) => h.rawCall(action, params, { token: tokenB });
    const openA = await h.call('debug.session', { action: 'open', requestId: 'interleave-open-a', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(openA.ok, true, '独立目标 A 必须能建立调试会话：' + JSON.stringify(openA));
    const openB = await callB('debug.session', { action: 'open', requestId: 'interleave-open-b', deviceRef: deviceB, probeRef: probeRefB, profileRef: 'esp32s3' });
    assert.equal(openB.ok, true, '独立目标 B 必须与 A 并存（不同物理资源不互斥）：' + JSON.stringify(openB));
    const idA = openA.value.session.sessionId;
    const genA = openA.value.session.generation;
    const idB = openB.value.session.sessionId;
    const genB = openB.value.session.generation;
    // 打开会话时的初始连接 halt 属于 host-connect；两端显式 resume 保持 running。
    const rAInit = await h.call('debug.control', { action: 'resume', sessionId: idA, generation: genA, requestId: 'interleave-resume-a' });
    const rBInit = await callB('debug.control', { action: 'resume', sessionId: idB, generation: genB, requestId: 'interleave-resume-b' });
    assert.equal(rAInit.ok && rBInit.ok, true, JSON.stringify({ rAInit, rBInit }));
    const include = [{ kind: 'registers', names: ['pc'] }];
    await writeFile(enableA, '1');
    const captureA = h.call('debug.control', { action: 'capture', sessionId: idA, generation: genA, requestId: 'interleave-cap-a', include, maxPauseMs: 5000 });
    assert.equal(await waitForPath(readyA, 5000), true, 'A 已进入 owned halt 读取窗口');
    await writeFile(enableB, '1');
    const captureB = callB('debug.control', { action: 'capture', sessionId: idB, generation: genB, requestId: 'interleave-cap-b', include, maxPauseMs: 5000 });
    assert.equal(await waitForPath(readyB, 5000), true, 'B 也在 owned halt 读取窗口内（两会话同时在途）');
    // A 的令牌单独撤权，B 不受影响；随后 A 在 B 仍在途时完成安全恢复。
    assert.equal(h.clients.revoke(h.token), true);
    await writeFile(releaseA, '1');
    const resultA = await captureA;
    // B 仍在途，尚未被放行：先验证 A 的恢复没有连带恢复 B，也没有把 B 停止。
    const logBBeforeRelease = adaptersByTarget.find((entry) => entry.isB).raw.output().stderr;
    assert.equal((logBBeforeRelease.match(/cmd resume/g) ?? []).length, 0, 'A 清理不得向 B 发送 resume');
    assert.equal(resultA.ok, false, JSON.stringify(resultA));
    assert.equal(resultA.error?.details?.reason, 'capture-authorization-lost', JSON.stringify(resultA));
    assert.equal(resultA.haltedByUs, true, JSON.stringify(resultA));
    assert.equal(resultA.after, 'running', 'A 必须恢复自己被暂停的目标，即使另一会话同时在途：' + JSON.stringify(resultA));
    assert.equal(resultA.restore, 'resumed', JSON.stringify(resultA));
    await writeFile(releaseB, '1');
    const resultB = await captureB;
    assert.equal(resultB.ok, true, 'B 的独立授权和会话不得受 A 撤权/恢复影响：' + JSON.stringify(resultB));
    assert.equal(resultB.value.after, 'running', JSON.stringify(resultB));
    assert.equal(resultB.value.restore?.status, 'resumed', JSON.stringify(resultB));
    assert.equal(authorizer.stats().ownedHalts, 0, '两个会话结束后清理责任全部释放');
    const logA = adaptersByTarget.find((entry) => !entry.isB).raw.output().stderr;
    const logB = adaptersByTarget.find((entry) => entry.isB).raw.output().stderr;
    assert.equal((logA.match(/cmd resume/g) ?? []).length, 1, 'A 仅 owned-halt 清理 resume 一次，未重放');
    assert.equal((logB.match(/cmd resume/g) ?? []).length, 1, 'B 仅自身 capture 恢复 resume 一次，未受 A 影响');
    const closeB = await callB('debug.session', { action: 'close', sessionId: idB, generation: genB });
    assert.equal(closeB.ok, true, JSON.stringify(closeB));
    const closeA = await callB('debug.session', { action: 'close', sessionId: idA, generation: genA });
    assert.equal(closeA.ok, true, JSON.stringify(closeA));
  } finally {
    await h.debugTools.dispose();
  }
});

test('DOT-004-B: external breakpoint during an owned halt cancels cleanup attribution and never resumes', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot004-ext-mid-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const ready = join(workDir, 'ext-ready');
  const release = join(workDir, 'ext-release');
  const extFlag = join(workDir, 'ext-inject');
  const enableFile = join(workDir, 'ext-enable');
  let adapterRef = null;
  const { debugTools, call } = makeHarness({
    now: () => T0,
    adapterFactory: (adapterOptions) => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: {
          ...process.env,
          FAKE_OPENOCD_MODE: 'normal',
          FAKE_REG_READY_FILE: ready,
          FAKE_REG_RELEASE_FILE: release,
          FAKE_EXT_STOP_FILE: extFlag,
          FAKE_REG_ENABLE_FILE: enableFile,
        },
        expectedSerial: adapterOptions?.expectedSerial ?? MAC, adapterSerial: adapterOptions?.expectedSerial ?? MAC,
        requestTimeoutMs: 3000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adapterRef = raw;
      return {
        request: (request) => raw.request(request),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'ext-stop-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const rInit = await call('debug.control', { action: 'resume', sessionId, generation, requestId: 'ext-stop-resume-init' });
    assert.equal(rInit.ok && rInit.value?.after === 'running', true, JSON.stringify(rInit));
    await writeFile(enableFile, '1');
    const pending = call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'ext-stop-cap',
      include: [{ kind: 'registers', names: ['pc'] }], maxPauseMs: 3000,
    });
    assert.equal(await waitForPath(ready, 5000), true, '已进入首次寄存器读取屏障（owned halt 生效）');
    await writeFile(extFlag, '1');
    await writeFile(release, '1');
    const result = await pending;
    assert.equal(result.ok, false, '外部断点改变停止后必须返回失败而非成功：' + JSON.stringify(result));
    assert.notEqual(result.after, 'running', '外部停止现场不得被 resume 成 running');
    const commands = (adapterRef.output().stderr.match(/\[fake\] cmd [^\r\n]*/g) ?? []);
    const logAll = commands.join('\n');
    assert.equal(commands.filter((line) => line.includes('cmd resume')).length, 0, '清理阶段绝不向外部停止现场发送 resume');
    assert.match(logAll, /cmd reg pc/, '确认是在读取窗口内发生的外部停止');
    await call('debug.session', { action: 'close', sessionId, generation });
  } finally {
    await debugTools.dispose();
  }
});

test('DOT-004-B: project emergency stop during owned halt restores once and state readback shows running with no new control', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot004-estop-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const ready = join(workDir, 'estop-ready');
  const release = join(workDir, 'estop-release');
  const enable = join(workDir, 'estop-enable');
  const authorizer = createControlAuthorizer({ now: () => T0 });
  let adapterRef = null;
  const { debugTools, call } = makeHarness({
    now: () => T0,
    controlAuthorizer: authorizer,
    adapterFactory: (adapterOptions) => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: {
          ...process.env,
          FAKE_OPENOCD_MODE: 'normal',
          FAKE_REG_READY_FILE: ready,
          FAKE_REG_RELEASE_FILE: release,
          FAKE_REG_ENABLE_FILE: enable,
        },
        expectedSerial: adapterOptions?.expectedSerial ?? MAC, adapterSerial: adapterOptions?.expectedSerial ?? MAC,
        requestTimeoutMs: 3000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adapterRef = raw;
      return {
        request: (request) => raw.request(request),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'estop-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    await writeFile(enable, '1');
    const capture = call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'estop-cap',
      include: [{ kind: 'registers', names: ['pc'] }], maxPauseMs: 4000,
    });
    assert.equal(await waitForPath(ready, 5000), true, '已进入 owned halt 读取窗口');
    authorizer.revoke({ level: 'project', projectKey: PROJECT });
    await writeFile(release, '1');
    const result = await capture;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'permission_denied', JSON.stringify(result));
    assert.equal(result.error.details.reason, 'capture-authorization-lost', JSON.stringify(result));
    assert.equal(result.haltedByUs, true, JSON.stringify(result));
    assert.equal(result.after, 'running', JSON.stringify(result));
    assert.equal(result.restore, 'resumed', JSON.stringify(result));
    assert.equal(authorizer.stats().ownedHalts, 0, '急停清理完成后释放 owned-halt 责任');
    const log = adapterRef.output().stderr;
    assert.equal((log.match(/cmd resume/g) ?? []).length, 1, '急停后仅安全恢复一次，不重放');
    assert.equal((log.match(/cmd reg /g) ?? []).length, 1, '撤权后不得继续发送新的寄存器读取');
    assert.deepEqual(result.error?.details?.capture?.registers ?? {}, {}, '撤权后不得交付读取到的寄存器数据');
    const state = await call('debug.session', { action: 'state', sessionId, generation, refresh: true });
    assert.equal(state.ok, true, JSON.stringify(state));
    assert.equal(state.value.refreshed, true, JSON.stringify(state));
    const core0 = state.value.cores.find((core) => core.core === 0);
    assert.equal(core0?.state, 'running', '状态回读确认目标已恢复 running：' + JSON.stringify(state));
    const halt = await call('debug.control', { action: 'halt', sessionId, generation, requestId: 'estop-halt-after' });
    assert.equal(halt.ok, false, JSON.stringify(halt));
    assert.equal(halt.error.code, 'permission_denied', JSON.stringify(halt));
    assert.equal(halt.error.details.reason, 'authorization-revoked', JSON.stringify(halt));
    const close = await call('debug.session', { action: 'close', sessionId, generation });
    assert.equal(close.ok, true, JSON.stringify(close));
    assert.equal((adapterRef.output().stderr.match(/cmd halt/g) ?? []).length, 1, '急停后不得重放新的 halt');
  } finally {
    await debugTools.dispose();
  }
});

test('DOT-004-B: partial channel disconnect advances only affected channel generation and does not kill sibling workspace', async (t) => {
  const { SessionRegistry, CHANNEL_ROLE } = await import('../host/session-registry.js');
  const registry = new SessionRegistry();
  registry.add({
    devSessionId: 'ws-1', channelId: 'ws-1:serial', role: CHANNEL_ROLE.SERIAL,
    projectKey: PROJECT, targetDeviceId: DEVICE, executionHostId: 'local-host:1',
    generation: 3, state: 'active', session: { id: 'ws-1' },
  });
  registry.addChannel({
    workspaceDevSessionId: 'ws-1', channelId: 'ws-1:debug', role: CHANNEL_ROLE.DEBUG,
    projectKey: PROJECT, targetDeviceId: DEVICE, executionHostId: 'local-host:1',
    generation: 2, state: 'active', session: { id: 'ws-1' },
  });
  const advanced = registry.advanceChannelGeneration('ws-1:debug', 3, { scope: { level: 'project', projectKey: PROJECT }, state: 'disconnected' });
  assert.equal(advanced.ok, true, JSON.stringify(advanced));
  const debugEntry = registry.get('ws-1:debug', { scope: { level: 'project', projectKey: PROJECT } });
  const serialEntry = registry.get('ws-1', { scope: { level: 'project', projectKey: PROJECT } });
  assert.equal(debugEntry.generation, 3);
  assert.equal(serialEntry.generation, 3, 'serial 通道代次不得被 debug 断线错误推进');
  registry.advanceChannelGeneration('ws-1', 4, { scope: { level: 'project', projectKey: PROJECT }, state: 'reconnecting' });
  assert.equal(registry.get('ws-1', { scope: { level: 'project', projectKey: PROJECT } }).generation, 4);
  assert.equal(registry.get('ws-1:debug', { scope: { level: 'project', projectKey: PROJECT } }).generation, 3, '新代次不继承给其它通道');
});

test('DOT-004-B: window re-open/attach after explicit close gets fresh session identity and never revives closed session', async (t) => {
  const { debugTools, call, dispatcher } = makeHarness({ now: () => T0 });
  try {
    const first = await call('debug.session', { ...OPEN_ARGS, requestId: 'window-open-1' });
    assert.equal(first.ok, true, JSON.stringify(first));
    const firstId = first.value.session.sessionId;
    const firstGen = first.value.session.generation;
    const closed = await call('debug.session', { action: 'close', sessionId: firstId, generation: firstGen, reason: 'window-detach-explicit-close' });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    // 旧会话迟到命令/旧窗口关闭动作不能复活或误报成功。
    const lateCmd = await call('debug.control', { action: 'capture', sessionId: firstId, generation: firstGen, requestId: 'late-after-close' });
    assert.equal(lateCmd.ok, false);
    assert.equal(lateCmd.executed, false);
    const reopened = await call('debug.session', { ...OPEN_ARGS, requestId: 'window-open-2' });
    assert.equal(reopened.ok, true, JSON.stringify(reopened));
    assert.notEqual(reopened.value.session.sessionId, firstId, '重开窗口附着到后端时必须获得新会话身份，不复用已关闭记录');
    assert.notEqual(reopened.value.session.generation, firstGen);
    // 公开 sessions.close 不能关闭 Host 独占的 debug 会话（Host 只接受专用 debug.session close）。
    // 窗口退出/断线重连仅查询 state（只读附着），不调用 close，后端会话继续存在。
    const attached = await call('debug.session', { action: 'state', sessionId: reopened.value.session.sessionId, generation: reopened.value.session.generation });
    assert.equal(attached.ok, true, '窗口重开后的只读附着不得销毁后端会话');
    const stateAfter = await call('debug.session', { action: 'state', sessionId: reopened.value.session.sessionId, generation: reopened.value.session.generation });
    assert.equal(stateAfter.ok, true, 'Host debug 会话不因公开窗口 sessions.close 销毁后端');
    await call('debug.session', { action: 'close', sessionId: reopened.value.session.sessionId, generation: reopened.value.session.generation });
  } finally {
    await debugTools.dispose();
  }
});

test('DOT-004: revocation after halt sent but before ACK still confirms ownership, restores once and delivers no data', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot004-ack-revoke-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const ready = join(workDir, 'halt-ready');
  const release = join(workDir, 'halt-release');
  const authorizer = createControlAuthorizer({ now: () => T0 });
  let adapterRef = null;
  const auditRows = [];
  const audit = { async recordBestEffort(row) { auditRows.push(row); } };
  const { debugTools, call } = makeHarness({
    now: () => T0,
    audit,
    controlAuthorizer: authorizer,
    adapterFactory: () => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: {
          ...process.env,
          FAKE_OPENOCD_MODE: 'halt-barrier',
          FAKE_HALT_READY_FILE: ready,
          FAKE_HALT_RELEASE_FILE: release,
        },
        expectedSerial: MAC, adapterSerial: MAC,
        requestTimeoutMs: 3000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adapterRef = raw;
      return {
        request: (request) => raw.request(request),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'dot004-ack-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const include = [{ kind: 'registers', names: ['pc'] }];
    const capturePromise = call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'dot004-ack-capture', include, maxPauseMs: 1500,
    });
    assert.equal(await waitForPath(ready, 5000), true, '必须命中 halt 已收但 ACK 未返回的确定性屏障');
    authorizer.revoke({ level: 'project', projectKey: PROJECT });
    await writeFile(release, '1');
    const result = await capturePromise;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'permission_denied', JSON.stringify(result));
    assert.equal(result.error.details.reason, 'capture-authorization-lost', JSON.stringify(result));
    assert.equal(result.before, 'running', JSON.stringify(result));
    assert.equal(result.after, 'running', JSON.stringify(result));
    assert.equal(result.haltedByUs, true, JSON.stringify(result));
    assert.equal(result.restore, 'resumed', JSON.stringify(result));
    assert.equal(result.ownership, 'owned', JSON.stringify(result));
    assert.equal(result.snapshotId, null, '撤权后不得交付采集数据');
    const log = adapterRef.output().stderr;
    assert.equal((log.match(/cmd resume/g) ?? []).length, 1, '仅恢复本次 owned halt 一次');
    assert.doesNotMatch(log, /cmd reg /, '撤权后禁止采集寄存器数据');
    assert.doesNotMatch(log, /cmd read_memory/, '撤权后禁止采集内存数据');
    assert.equal(authorizer.stats().ownedHalts, 0, '清理责任结束后释放');
  } finally {
    await debugTools.dispose();
  }
});

test('DOT-004: TTL expiry before halt ACK follows the same owned-halt cleanup path without data delivery', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot004-ack-ttl-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const ready = join(workDir, 'halt-ready');
  const release = join(workDir, 'halt-release');
  const clock = { value: T0 };
  const authorizer = createControlAuthorizer({ now: () => clock.value, ttlMs: 1000 });
  let adapterRef = null;
  const { debugTools, call } = makeHarness({
    now: () => clock.value,
    controlAuthorizer: authorizer,
    adapterFactory: () => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: {
          ...process.env,
          FAKE_OPENOCD_MODE: 'halt-barrier',
          FAKE_HALT_READY_FILE: ready,
          FAKE_HALT_RELEASE_FILE: release,
        },
        expectedSerial: MAC, adapterSerial: MAC,
        requestTimeoutMs: 3000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adapterRef = raw;
      return {
        request: (request) => raw.request(request),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'dot004-ttl-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const capturePromise = call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'dot004-ttl-capture',
      include: [{ kind: 'registers', names: ['pc'] }], maxPauseMs: 1500,
    });
    assert.equal(await waitForPath(ready, 5000), true, '必须命中 halt 已收但 ACK 未返回的确定性屏障');
    clock.value = T0 + 5000;
    await writeFile(release, '1');
    const result = await capturePromise;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.details.reason, 'capture-authorization-lost', JSON.stringify(result));
    assert.equal(result.after, 'running', JSON.stringify(result));
    assert.equal(result.haltedByUs, true, JSON.stringify(result));
    assert.equal(result.restore, 'resumed', JSON.stringify(result));
    const log = adapterRef.output().stderr;
    assert.equal((log.match(/cmd resume/g) ?? []).length, 1, 'TTL 到期后仍只恢复 owned halt 一次');
    assert.doesNotMatch(log, /cmd reg /);
    assert.doesNotMatch(log, /cmd read_memory/);
  } finally {
    await debugTools.dispose();
  }
});

test('DOT-004: late halt ACK after timeout keeps state unknown with warning and never resumes', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot004-late-ack-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const authorizer = createControlAuthorizer({ now: () => T0 });
  let adapterRef = null;
  const { debugTools, call } = makeHarness({
    now: () => T0,
    controlAuthorizer: authorizer,
    requestTimeoutMs: 100,
    adapterFactory: () => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: { ...process.env, FAKE_OPENOCD_MODE: 'late-halt', FAKE_LATE_MS: '800' },
        expectedSerial: MAC, adapterSerial: MAC,
        requestTimeoutMs: 100, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adapterRef = raw;
      return {
        request: (request) => raw.request(request),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'dot004-late-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const result = await call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'dot004-late-capture',
      include: [{ kind: 'registers', names: ['pc'] }], maxPauseMs: 80,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.after, 'unknown', JSON.stringify(result));
    assert.equal(result.restore, 'unknown', JSON.stringify(result));
    assert.equal(result.haltedByUs, false, JSON.stringify(result));
    assert.equal(result.warning, 'target-state-unknown', JSON.stringify(result));
    assert.equal(adapterRef.stats().targetStateUnknown, true);
    const log = adapterRef.output().stderr;
    assert.doesNotMatch(log, /cmd reg /, '迟到/超时回执不得继续读取');
    assert.doesNotMatch(log, /cmd resume/, '归属不明不得 resume');
    assert.equal(authorizer.stats().ownedHalts, 0);
  } finally {
    await debugTools.dispose();
  }
});

test('DOT-004: duplicate cleanup after revoked capture does not resume or read again', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot004-dup-cleanup-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const ready = join(workDir, 'halt-ready');
  const release = join(workDir, 'halt-release');
  const authorizer = createControlAuthorizer({ now: () => T0 });
  let adapterRef = null;
  const { debugTools, call } = makeHarness({
    now: () => T0,
    controlAuthorizer: authorizer,
    adapterFactory: () => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: {
          ...process.env,
          FAKE_OPENOCD_MODE: 'halt-barrier',
          FAKE_HALT_READY_FILE: ready,
          FAKE_HALT_RELEASE_FILE: release,
        },
        expectedSerial: MAC, adapterSerial: MAC,
        requestTimeoutMs: 3000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adapterRef = raw;
      return {
        request: (request) => raw.request(request),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'dot004-dup-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const capturePromise = call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'dot004-dup-capture',
      include: [{ kind: 'registers', names: ['pc'] }], maxPauseMs: 1500,
    });
    assert.equal(await waitForPath(ready, 5000), true, '必须命中 halt 在途屏障');
    authorizer.revoke({ level: 'project', projectKey: PROJECT });
    await writeFile(release, '1');
    const result = await capturePromise;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.restore, 'resumed', JSON.stringify(result));
    const logAfterCapture = adapterRef.output().stderr;
    assert.equal((logAfterCapture.match(/cmd resume/g) ?? []).length, 1, '首次清理仅 resume 一次');
    const closed = await call('debug.session', { action: 'close', sessionId, generation });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    await debugTools.dispose();
    const log = adapterRef.output().stderr;
    assert.equal((log.match(/cmd resume/g) ?? []).length, 1, '关闭/释放后的重复清理不得再次 resume');
    assert.doesNotMatch(log, /cmd reg /, '撤权后仍不得读取寄存器');
    assert.doesNotMatch(log, /cmd read_memory/, '撤权后仍不得读取内存');
    assert.equal(authorizer.stats().ownedHalts, 0);
  } finally {
    await debugTools.dispose();
  }
});

test('DOT-004: external breakpoint during halt-in-flight is never resumed even after revocation', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot004-ack-ext-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const ready = join(workDir, 'halt-ready');
  const release = join(workDir, 'halt-release');
  const authorizer = createControlAuthorizer({ now: () => T0 });
  let adapterRef = null;
  const { debugTools, call } = makeHarness({
    now: () => T0,
    controlAuthorizer: authorizer,
    adapterFactory: () => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: {
          ...process.env,
          FAKE_OPENOCD_MODE: 'halt-barrier',
          FAKE_HALT_READY_FILE: ready,
          FAKE_HALT_RELEASE_FILE: release,
          FAKE_HALT_BARRIER_EXTERNAL: '1',
        },
        expectedSerial: MAC, adapterSerial: MAC,
        requestTimeoutMs: 3000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      adapterRef = raw;
      return {
        request: (request) => raw.request(request),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
    },
  });
  try {
    const open = await call('debug.session', { action: 'open', requestId: 'dot004-ext-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const capturePromise = call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'dot004-ext-capture',
      include: [{ kind: 'registers', names: ['pc'] }], maxPauseMs: 1500,
    });
    assert.equal(await waitForPath(ready, 5000), true, '必须命中 halt 在途屏障');
    authorizer.revoke({ level: 'project', projectKey: PROJECT });
    await writeFile(release, '1');
    const result = await capturePromise;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.haltedByUs, false, JSON.stringify(result));
    assert.equal(result.ownership, 'external', JSON.stringify(result));
    assert.equal(result.restore, 'preserved', JSON.stringify(result));
    assert.equal(result.warning, 'stop-ownership-unconfirmed', JSON.stringify(result));
    const log = adapterRef.output().stderr;
    assert.doesNotMatch(log, /cmd resume/, '外部停止不得被恢复');
  } finally {
    await debugTools.dispose();
  }
});


/* ───────────────────────── DOT-005: resource-based bounded admission ───────────────────────── */

const DOT005_MACS = ['CC:68:C7:8D:B4:0C', 'CC:68:C7:8D:B4:0D', 'CC:68:C7:8D:B4:0E', 'CC:68:C7:8D:B4:0F'];
const dot005Probe = (mac, extra = {}) => ({
  probeRef: `usb-jtag:${mac}`,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${mac}`,
  serial: mac,
  serialNumber: mac,
  mac,
  present: true,
  recognized: true,
  ...extra,
});
const dot005Device = (mac) => `esp32s3:${mac}`;
const dot005OpenParams = (mac, requestId, extra = {}) => ({
  action: 'open',
  requestId,
  deviceRef: dot005Device(mac),
  probeRef: `usb-jtag:${mac}`,
  profileRef: 'esp32s3',
  ...extra,
});
const dot005OpenEvidence = (mac) => ({
  source: 'openocd',
  toolVersion: 'v0.12.0-esp32-20240318',
  mac,
  deviceId: dot005Device(mac),
  endpointLocator: `usb-jtag://303A:1001/${mac}`,
  targets: ['esp32s3.cpu0', 'esp32s3.cpu1'],
  cpu0Reachable: true,
  cpu0Examined: true,
  cpu1Examination: 'failed',
  resetCause: null,
  haltedDuringConnect: false,
  haltedPc: null,
  firmware: { sha256: 'ab'.repeat(32) },
});
function dot005StubAdapter(mac, { openImpl = null, closeImpl = null } = {}) {
  let closed = false;
  return {
    request({ method, signal } = {}) {
      if (method === 'open') {
        if (typeof openImpl === 'function') return openImpl({ mac, signal });
        return Promise.resolve({ ok: true, value: dot005OpenEvidence(mac) });
      }
      if (method === 'state') {
        return Promise.resolve({
          ok: true,
          value: { cores: [{ core: 0, state: 'running' }, { core: 1, state: 'unknown' }], firmware: { sha256: 'ab'.repeat(32) } },
        });
      }
      if (method === 'close') {
        closed = true;
        return Promise.resolve({ ok: true, value: { closed: true } });
      }
      return Promise.resolve({ ok: false, error: { code: 'device/unsupported', message: 'not implemented' } });
    },
    close() {
      closed = true;
      if (typeof closeImpl === 'function') return Promise.resolve(closeImpl());
      return Promise.resolve({ ok: true, value: { closed: true } });
    },
    stats: () => ({ processes: 0, timers: 0, listeners: 0, pending: 0, targetStateUnknown: false, closed }),
  };
}
async function dot005Dispose(debugTools) {
  try { await debugTools.dispose(); } catch { /* best effort */ }
}

test('DOT-005: contract removes fixed maxSessions and admission budget is configurable/resource-based', async () => {
  const contract = await import('../host/debug-tools-contract.js');
  assert.equal(Object.hasOwn(contract.DEBUG_LIMITS, 'maxSessions'), false, '契约不得保留固定会话台数上限');
  const admission = contract.DEBUG_RESOURCE_ADMISSION ?? {};
  assert.equal(Object.hasOwn(admission, 'maxSessions'), false);
  assert.equal(typeof admission.sessionBudgetEnv, 'string');
  assert.equal(typeof admission.portGroupBudgetEnv, 'string');
  assert.ok(Number.isInteger(admission.memoryBytesPerSession) && admission.memoryBytesPerSession > 0);
  const probes = DOT005_MACS.slice(0, 2).map((mac) => dot005Probe(mac));
  const h = makeHarness({
    enumerator: async () => probes,
    sessionBudget: 2,
    portGroupBudget: 2,
    adapterFactory: ({ expectedSerial }) => dot005StubAdapter(expectedSerial),
  });
  try {
    const stats = h.debugTools.stats();
    assert.equal(stats.admission?.sessionBudget?.limit, 2, JSON.stringify(stats.admission));
    assert.equal(stats.admission?.sessionBudget?.source, 'configured');
    assert.equal(stats.admission?.portGroupBudget?.limit, 2, JSON.stringify(stats.admission));
    assert.equal(stats.reservations, 0);
  } finally {
    await dot005Dispose(h.debugTools);
  }
});

test('DOT-005: three targets on independent probes and port groups open concurrently under available resources', async (t) => {
  const probes = DOT005_MACS.slice(0, 3).map((mac) => dot005Probe(mac, { portGroup: `hub-port-${mac.slice(-2)}` }));
  const spawned = [];
  const h = makeHarness({
    enumerator: async () => probes,
    sessionBudget: 3,
    portGroupBudget: 3,
    adapterFactory: ({ expectedSerial }) => {
      spawned.push(expectedSerial);
      return dot005StubAdapter(expectedSerial);
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const opened = await Promise.all(DOT005_MACS.slice(0, 3).map((mac, index) => h.call('debug.session', dot005OpenParams(mac, `dot005-three-open-${index}`))));
  for (const [index, result] of opened.entries()) {
    assert.equal(result.ok, true, `target ${index}: ${JSON.stringify(result)}`);
  }
  assert.equal(spawned.length, 3, '三个独立目标均在可用资源内 spawn 一次');
  assert.equal(h.debugTools.stats().sessions, 3);
  assert.equal(h.debugTools.stats().reservations, 3);
  for (const [index, result] of opened.entries()) {
    const closed = await h.call('debug.session', {
      action: 'close', sessionId: result.value.session.sessionId, generation: result.value.session.generation,
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }
  assert.equal(h.debugTools.stats().sessions, 0);
  assert.equal(h.debugTools.stats().reservations, 0, '全部释放后预占归还');
});

test('DOT-005: host budget exhaustion rejects the third open before spawn with retryable structured reason; release and retry succeeds', async (t) => {
  const probes = DOT005_MACS.slice(0, 3).map((mac) => dot005Probe(mac));
  const spawned = [];
  const h = makeHarness({
    enumerator: async () => probes,
    sessionBudget: 2,
    portGroupBudget: 2,
    adapterFactory: ({ expectedSerial }) => {
      spawned.push(expectedSerial);
      return dot005StubAdapter(expectedSerial);
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const first = await h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot005-cap-open-0'));
  const second = await h.call('debug.session', dot005OpenParams(DOT005_MACS[1], 'dot005-cap-open-1'));
  assert.equal(first.ok && second.ok, true, JSON.stringify({ first, second }));
  const paramsThird = dot005OpenParams(DOT005_MACS[2], 'dot005-cap-open-2');
  const third = await h.call('debug.session', paramsThird);
  assert.equal(third.ok, false, JSON.stringify(third));
  assert.equal(third.error?.code, 'busy', JSON.stringify(third));
  assert.equal(third.executed, false, JSON.stringify(third));
  assert.equal(third.error?.retryable, true, JSON.stringify(third));
  assert.equal(third.error?.details?.reason, 'resource-budget-exhausted', JSON.stringify(third.error));
  assert.equal(third.error?.details?.resource, 'host-session-budget', JSON.stringify(third.error));
  assert.equal(third.error?.details?.limit, 2, JSON.stringify(third.error));
  assert.equal(third.error?.details?.used, 2, JSON.stringify(third.error));
  assert.equal(spawned.length, 2, '容量耗尽时第三个目标不得 spawn 适配器/进程');
  const released = await h.call('debug.session', {
    action: 'close', sessionId: first.value.session.sessionId, generation: first.value.session.generation,
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(h.debugTools.stats().reservations, 1);
  const retried = await h.call('debug.session', paramsThird);
  assert.equal(retried.ok, true, `释放后同一 requestId 重试应成功：${JSON.stringify(retried)}`);
  assert.equal(spawned.length, 3);
  assert.equal(h.debugTools.stats().sessions, 2);
  assert.equal(h.debugTools.stats().reservations, 2);
  await h.call('debug.session', {
    action: 'close', sessionId: second.value.session.sessionId, generation: second.value.session.generation,
  });
  await h.call('debug.session', {
    action: 'close', sessionId: retried.value.session.sessionId, generation: retried.value.session.generation,
  });
});

test('DOT-005: probes sharing a port group are mutually exclusive while independent port groups run in parallel', async (t) => {
  const probes = [
    dot005Probe(DOT005_MACS[0], { portGroup: 'usb-hub-1-port-a' }),
    dot005Probe(DOT005_MACS[1], { portGroup: 'usb-hub-1-port-a' }),
    dot005Probe(DOT005_MACS[2], { portGroup: 'usb-hub-1-port-b' }),
  ];
  const spawned = [];
  const h = makeHarness({
    enumerator: async () => probes,
    sessionBudget: 3,
    portGroupBudget: 3,
    adapterFactory: ({ expectedSerial }) => {
      spawned.push(expectedSerial);
      return dot005StubAdapter(expectedSerial);
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const first = await h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot005-pg-open-0'));
  assert.equal(first.ok, true, JSON.stringify(first));
  const conflict = await h.call('debug.session', dot005OpenParams(DOT005_MACS[1], 'dot005-pg-open-1'));
  assert.equal(conflict.ok, false, JSON.stringify(conflict));
  assert.equal(conflict.error?.code, 'busy', JSON.stringify(conflict));
  assert.equal(conflict.executed, false, JSON.stringify(conflict));
  assert.equal(conflict.error?.details?.reason, 'port-group-in-use', JSON.stringify(conflict.error));
  assert.match(String(conflict.error?.details?.resource ?? ''), /portGroup:usb-hub-1-port-a/i);
  assert.equal(spawned.length, 1, '同端口组冲突不得 spawn 第二个适配器');
  const parallel = await h.call('debug.session', dot005OpenParams(DOT005_MACS[2], 'dot005-pg-open-2'));
  assert.equal(parallel.ok, true, `独立端口组可并行：${JSON.stringify(parallel)}`);
  assert.equal(spawned.length, 2);
  assert.equal(h.debugTools.stats().sessions, 2);
});

test('DOT-005: same target/probe in-flight open is mutually exclusive and rejects with zero extra spawn', async (t) => {
  const probes = [dot005Probe(DOT005_MACS[0])];
  let releaseOpen;
  const openGate = new Promise((resolve) => { releaseOpen = resolve; });
  let openStarted;
  const seenOpen = new Promise((resolve) => { openStarted = resolve; });
  const spawned = [];
  const h = makeHarness({
    enumerator: async () => probes,
    sessionBudget: 2,
    adapterFactory: ({ expectedSerial }) => {
      spawned.push(expectedSerial);
      return dot005StubAdapter(expectedSerial, {
        openImpl: async ({ mac }) => {
          openStarted();
          await openGate;
          return { ok: true, value: dot005OpenEvidence(mac) };
        },
      });
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const pending = h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot005-inflight-open-a'));
  await seenOpen;
  const conflicting = await h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot005-inflight-open-b'));
  assert.equal(conflicting.ok, false, JSON.stringify(conflicting));
  assert.equal(conflicting.error?.code, 'busy', JSON.stringify(conflicting));
  assert.equal(conflicting.executed, false, JSON.stringify(conflicting));
  assert.equal(conflicting.error?.retryable, true, JSON.stringify(conflicting));
  assert.ok(['open-in-flight', 'resource-in-use'].includes(conflicting.error?.details?.reason), JSON.stringify(conflicting.error));
  assert.equal(spawned.length, 1, '在途同目标/同探针拒绝不得再 spawn');
  releaseOpen();
  const opened = await pending;
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const second = await h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot005-inflight-open-c'));
  assert.equal(second.ok, false, JSON.stringify(second));
  assert.equal(second.error?.code, 'busy', JSON.stringify(second));
  assert.equal(spawned.length, 1, '活跃会话同目标/同探针拒绝不得再 spawn');
});

test('DOT-005: startup failure recycles reservation; close failure retains unknown occupancy and blocks budget reuse', async (t) => {
  const probes = DOT005_MACS.map((mac) => dot005Probe(mac));
  const spawned = [];
  let failClose = false;
  let failOpenMac = DOT005_MACS[0];
  const h = makeHarness({
    enumerator: async () => probes,
    sessionBudget: 1,
    portGroupBudget: 1,
    adapterFactory: ({ expectedSerial }) => {
      spawned.push(expectedSerial);
      if (expectedSerial === failOpenMac) {
        return dot005StubAdapter(expectedSerial, {
          openImpl: async () => ({ ok: false, error: { code: 'device/unsupported', message: 'open start failed' } }),
        });
      }
      return dot005StubAdapter(expectedSerial, {
        closeImpl: () => (failClose ? { ok: false, reason: 'close-failed' } : { ok: true, value: { closed: true } }),
      });
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const failedStart = await h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot005-failopen-0'));
  assert.equal(failedStart.ok, false, JSON.stringify(failedStart));
  assert.equal(failedStart.executed, true, JSON.stringify(failedStart));
  assert.equal(h.debugTools.stats().reservations, 0, '启动失败且硬件已关闭后预占必须回收');
  assert.equal(h.debugTools.stats().sessions, 0);
  const recovered = await h.call('debug.session', dot005OpenParams(DOT005_MACS[1], 'dot005-failopen-1'));
  assert.equal(recovered.ok, true, `回收后预算可复用：${JSON.stringify(recovered)}`);
  assert.equal(h.debugTools.stats().reservations, 1);
  failOpenMac = null;
  failClose = true;
  const closeFailed = await h.call('debug.session', {
    action: 'close', sessionId: recovered.value.session.sessionId, generation: recovered.value.session.generation,
  });
  assert.equal(closeFailed.ok, false, JSON.stringify(closeFailed));
  assert.equal(closeFailed.error?.code, 'state_unknown', JSON.stringify(closeFailed));
  assert.equal(closeFailed.isolated, true, JSON.stringify(closeFailed));
  assert.equal(h.debugTools.stats().sessions, 0);
  assert.equal(h.debugTools.stats().reservations, 1, '关闭失败/资源不明必须保留占用');
  assert.equal(h.debugTools.stats().reservationStates?.unknown, 1);
  const spawnedBefore = spawned.length;
  const blocked = await h.call('debug.session', dot005OpenParams(DOT005_MACS[2], 'dot005-failclose-2'));
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.error?.code, 'busy', JSON.stringify(blocked));
  assert.equal(blocked.error?.retryable, true, JSON.stringify(blocked));
  assert.equal(blocked.error?.details?.reason, 'resource-budget-exhausted', JSON.stringify(blocked.error));
  assert.equal(blocked.error?.details?.used, 1, JSON.stringify(blocked.error));
  assert.equal(blocked.error?.details?.unknown, 1, JSON.stringify(blocked.error));
  assert.equal(spawned.length, spawnedBefore, '资源不明保留占用期间不得 spawn 新会话');
});

test('DOT-005: concurrent cancel during open releases reservation so the next target opens under the same budget', async (t) => {
  const probes = DOT005_MACS.slice(0, 2).map((mac) => dot005Probe(mac));
  const spawned = [];
  let openStarted;
  const seenOpen = new Promise((resolve) => { openStarted = resolve; });
  const h = makeHarness({
    enumerator: async () => probes,
    sessionBudget: 1,
    portGroupBudget: 1,
    adapterFactory: ({ expectedSerial }) => {
      spawned.push(expectedSerial);
      return dot005StubAdapter(expectedSerial, {
        openImpl: ({ mac, signal }) => new Promise((resolve) => {
          openStarted();
          let settled = false;
          const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', onAbort);
            resolve(value);
          };
          const onAbort = () => finish({ ok: false, error: { code: 'device/aborted', message: 'open aborted by caller' } });
          if (signal?.aborted === true) { onAbort(); return; }
          signal?.addEventListener?.('abort', onAbort, { once: true });
          // 旧实现不向驱动传取消信号时，兜底在 150ms 后返回成功，便于在无修复版本上快速红灯而不是挂死。
          const timer = setTimeout(() => finish({ ok: true, value: dot005OpenEvidence(mac) }), 150);
        }),
      });
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const controller = new AbortController();
  const pending = h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot005-cancel-open'), {
    signal: controller.signal,
    operationId: 'dot005-cancel-open',
  });
  await seenOpen;
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.ok, false, JSON.stringify(cancelled));
  assert.equal(cancelled.error?.code, 'cancelled', JSON.stringify(cancelled));
  // DOT-006：open 已提交驱动后取消，不能再报未执行/false；真实执行事实保留且关闭确认后才归还容量。
  assert.equal(cancelled.executed, true, JSON.stringify(cancelled));
  assert.equal(cancelled.outcome, 'cancelled', JSON.stringify(cancelled));
  assert.equal(cancelled.error?.retryable, false, JSON.stringify(cancelled));
  assert.equal(cancelled.cleanup?.closed, true, JSON.stringify(cancelled));
  assert.equal(h.debugTools.stats().opening, false, '取消后不得残留 opening 预占');
  assert.equal(h.debugTools.stats().reservations, 0, '并发取消后必须归还预占');
  const next = await h.call('debug.session', dot005OpenParams(DOT005_MACS[1], 'dot005-cancel-next'));
  assert.equal(next.ok, true, `取消归还后下一目标应在同一预算内打开：${JSON.stringify(next)}`);
  assert.equal(spawned.length, 2);
  assert.equal(h.debugTools.stats().reservations, 1);
});


/* ───────────────────────── DOT-006: driver-submission boundary and cleanup honesty ───────────────────────── */

function dot006AuditSink() {
  const rows = [];
  return {
    rows,
    audit: {
      recordBestEffort(row) { rows.push(row); return row; },
    },
  };
}
async function dot006TempHome(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  return dir;
}
function dot006LedgerRow(home, requestId) {
  const file = join(home, 'debug-request-ledger.json');
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return (Array.isArray(parsed?.entries) ? parsed.entries : []).find((entry) => entry.requestId === requestId) ?? null;
  } catch {
    return null;
  }
}
function dot006AbortableOpen(mac, signal, onStarted) {
  onStarted?.();
  return new Promise((resolve) => {
    const fail = () => resolve({ ok: false, error: { code: 'session/aborted', message: 'open aborted by caller' } });
    if (signal?.aborted === true) { fail(); return; }
    signal?.addEventListener?.('abort', fail, { once: true });
  });
}
function dot006OpenAuditRow(rows, requestId) {
  return rows.filter((row) => row.action === 'debug.session' && row.details?.requestId === requestId).at(-1) ?? null;
}

test('DOT-006: pre-submit cancel reports not-executed with zero driver submission, audit and no unknown ledger', async (t) => {
  const home = await dot006TempHome(t, 'dot006-pre-cancel-');
  const { rows, audit } = dot006AuditSink();
  let releaseEnum;
  const enumGate = new Promise((resolve) => { releaseEnum = resolve; });
  let enumStarted;
  const enumSeen = new Promise((resolve) => { enumStarted = resolve; });
  let adapterFactories = 0;
  const h = makeHarness({
    home,
    audit,
    enumerator: async () => {
      enumStarted();
      await enumGate;
      return [dot005Probe(DOT005_MACS[0])];
    },
    adapterFactory: ({ expectedSerial }) => {
      adapterFactories += 1;
      return dot005StubAdapter(expectedSerial);
    },
  });
  try {
    const controller = new AbortController();
    const params = dot005OpenParams(DOT005_MACS[0], 'dot006-pre-cancel');
    const pending = h.call('debug.session', params, { signal: controller.signal, operationId: 'op-dot006-pre-cancel' });
    await enumSeen;
    controller.abort();
    releaseEnum();
    const result = await pending;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.code, 'cancelled', JSON.stringify(result));
    assert.equal(result.executed, false, JSON.stringify(result));
    assert.equal(result.error?.executed, false, JSON.stringify(result));
    assert.equal(result.outcome, 'not-executed', JSON.stringify(result));
    assert.equal(result.error?.retryable, true, JSON.stringify(result));
    assert.equal(result.cleanup?.noSideEffect, true, JSON.stringify(result));
    assert.equal(adapterFactories, 0, '提交前取消不得构造适配器/启动驱动');
    assert.equal(h.debugTools.stats().sessions, 0);
    assert.equal(h.debugTools.stats().reservations, 0);
    assert.equal(h.debugTools.stats().opening, false);
    const auditRow = dot006OpenAuditRow(rows, 'dot006-pre-cancel');
    assert.ok(auditRow !== null, JSON.stringify(rows));
    assert.equal(auditRow.outcome, 'blocked', JSON.stringify(auditRow));
    assert.equal(auditRow.code, 'cancelled', JSON.stringify(auditRow));
    assert.equal(auditRow.details?.executed, false, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.driverSubmitted, false, JSON.stringify(auditRow));
    assert.equal(dot006LedgerRow(home, 'dot006-pre-cancel'), null, '提交前确认无副作用不得留下未知台账');
    const replay = await h.call('debug.session', params);
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.executed, false, JSON.stringify(replay));
    assert.equal(adapterFactories, 0, '重复请求也不得启动驱动');
  } finally {
    await dot005Dispose(h.debugTools);
  }
});

test('DOT-006: post-submit cancel with confirmed close reports executed+cancelled, cleanup, releases capacity and never relaunches on replay', async (t) => {
  const home = await dot006TempHome(t, 'dot006-post-ok-');
  const { rows, audit } = dot006AuditSink();
  let openStarted;
  const openSeen = new Promise((resolve) => { openStarted = resolve; });
  let factories = 0;
  let openCalls = 0;
  let openMode = 'abort';
  const h = makeHarness({
    home,
    audit,
    enumerator: async () => [dot005Probe(DOT005_MACS[0])],
    adapterFactory: ({ expectedSerial }) => {
      factories += 1;
      return dot005StubAdapter(expectedSerial, {
        openImpl: ({ mac, signal }) => {
          openCalls += 1;
          if (openMode === 'abort') return dot006AbortableOpen(mac, signal, openStarted);
          return Promise.resolve({ ok: true, value: dot005OpenEvidence(mac) });
        },
        closeImpl: () => ({ ok: true, value: { closed: true } }),
      });
    },
  });
  try {
    const controller = new AbortController();
    const params = dot005OpenParams(DOT005_MACS[0], 'dot006-post-ok');
    const pending = h.call('debug.session', params, { signal: controller.signal, operationId: 'op-dot006-post-ok' });
    await openSeen;
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.code, 'cancelled', JSON.stringify(result));
    assert.equal(result.executed, true, '已提交驱动后取消必须保留真实执行事实');
    assert.equal(result.error?.executed, true, JSON.stringify(result));
    assert.equal(result.outcome, 'cancelled', JSON.stringify(result));
    assert.equal(result.error?.retryable, false, JSON.stringify(result));
    assert.equal(result.retryable, false, JSON.stringify(result));
    assert.equal(result.isolated, false, JSON.stringify(result));
    assert.equal(result.driverSubmitted, true, JSON.stringify(result));
    assert.equal(result.cleanup?.attempted, true, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.closed, true, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.ok, true, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.isolated, false, JSON.stringify(result.cleanup));
    assert.equal(result.error?.details?.cleanup?.closed, true, JSON.stringify(result.error));
    assert.equal(openCalls, 1, '驱动只提交一次');
    assert.equal(factories, 1);
    assert.equal(h.debugTools.stats().sessions, 0);
    assert.equal(h.debugTools.stats().reservations, 0, '关闭确认成功后才归还容量');
    assert.equal(h.debugTools.stats().reservationStates?.unknown, 0);
    const auditRow = dot006OpenAuditRow(rows, 'dot006-post-ok');
    assert.ok(auditRow !== null, JSON.stringify(rows));
    assert.equal(auditRow.outcome, 'failed', JSON.stringify(auditRow));
    assert.equal(auditRow.code, 'cancelled', JSON.stringify(auditRow));
    assert.equal(auditRow.details?.executed, true, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.driverSubmitted, true, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.cleanupClosed, true, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.isolated, false, JSON.stringify(auditRow));
    const ledger = dot006LedgerRow(home, 'dot006-post-ok');
    assert.ok(ledger !== null, '已提交后取消须保留幂等台账防止重放再启动');
    assert.equal(ledger.state, 'unknown', JSON.stringify(ledger));
    assert.equal(ledger.outcome, 'cancelled', JSON.stringify(ledger));
    assert.equal(ledger.executed, true, JSON.stringify(ledger));
    assert.equal(ledger.cleanup?.closed, true, JSON.stringify(ledger));
    const replay = await h.call('debug.session', params);
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.executed, true, JSON.stringify(replay));
    assert.equal(replay.outcome, 'cancelled', JSON.stringify(replay));
    assert.equal(openCalls, 1, '同 requestId 重放不得再次启动驱动');
    assert.equal(factories, 1, '同 requestId 重放不得再次构造适配器');
    openMode = 'success';
    const next = await h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot006-post-ok-new'));
    assert.equal(next.ok, true, `确认关闭后容量已归还，新请求可打开：${JSON.stringify(next)}`);
    assert.equal(openCalls, 2);
    assert.equal(factories, 2);
  } finally {
    await dot005Dispose(h.debugTools);
  }
});

test('DOT-006: post-submit cancel with close failure returns outcome unknown, isolated, retains capacity and blocks same target only', async (t) => {
  const home = await dot006TempHome(t, 'dot006-post-fail-');
  const { rows, audit } = dot006AuditSink();
  let openStarted;
  const openSeen = new Promise((resolve) => { openStarted = resolve; });
  let factories = 0;
  const openCounts = new Map();
  const h = makeHarness({
    home,
    audit,
    sessionBudget: 2,
    portGroupBudget: 2,
    enumerator: async () => [dot005Probe(DOT005_MACS[0], { portGroup: 'pg-a' }), dot005Probe(DOT005_MACS[1], { portGroup: 'pg-b' })],
    adapterFactory: ({ expectedSerial }) => {
      factories += 1;
      const isA = expectedSerial === DOT005_MACS[0];
      return dot005StubAdapter(expectedSerial, {
        openImpl: ({ mac, signal }) => {
          openCounts.set(mac, (openCounts.get(mac) ?? 0) + 1);
          if (isA) return dot006AbortableOpen(mac, signal, openStarted);
          return Promise.resolve({ ok: true, value: dot005OpenEvidence(mac) });
        },
        closeImpl: isA ? () => ({ ok: false, reason: 'close-failed' }) : undefined,
      });
    },
  });
  try {
    const controller = new AbortController();
    const params = dot005OpenParams(DOT005_MACS[0], 'dot006-post-fail');
    const pending = h.call('debug.session', params, { signal: controller.signal, operationId: 'op-dot006-post-fail' });
    await openSeen;
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, true, JSON.stringify(result));
    assert.equal(result.error?.executed, true, JSON.stringify(result));
    assert.equal(result.outcome, 'unknown', JSON.stringify(result));
    assert.equal(result.error?.retryable, false, JSON.stringify(result));
    assert.equal(result.retryable, false, JSON.stringify(result));
    assert.equal(result.isolated, true, JSON.stringify(result));
    assert.equal(result.restartRequired, true, JSON.stringify(result));
    assert.equal(result.cleanup?.attempted, true, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.closed, false, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.ok, false, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.isolated, true, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.reason, 'close-failed', JSON.stringify(result.cleanup));
    assert.equal(result.error?.details?.cleanup?.reason, 'close-failed', JSON.stringify(result.error));
    assert.equal(openCounts.get(DOT005_MACS[0]), 1);
    assert.equal(factories, 1);
    const stats = h.debugTools.stats();
    assert.equal(stats.sessions, 0);
    assert.equal(stats.reservations, 1, '关闭失败/结果不明必须继续保留唯一预占');
    assert.equal(stats.reservationStates?.unknown, 1);
    assert.equal(stats.reservationStates?.active, 0);
    assert.equal(stats.admission?.used, 1, '未知占用继续计入在用容量');
    const auditRow = dot006OpenAuditRow(rows, 'dot006-post-fail');
    assert.ok(auditRow !== null, JSON.stringify(rows));
    assert.equal(auditRow.outcome, 'failed', JSON.stringify(auditRow));
    assert.equal(auditRow.code, 'cancelled', JSON.stringify(auditRow));
    assert.equal(auditRow.details?.executed, true, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.cleanupClosed, false, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.cleanupReason, 'close-failed', JSON.stringify(auditRow));
    assert.equal(auditRow.details?.isolated, true, JSON.stringify(auditRow));
    const ledger = dot006LedgerRow(home, 'dot006-post-fail');
    assert.ok(ledger !== null, '关闭结果不明必须保留幂等台账');
    assert.equal(ledger.state, 'unknown', JSON.stringify(ledger));
    assert.equal(ledger.executed, true, JSON.stringify(ledger));
    assert.equal(ledger.isolated, true, JSON.stringify(ledger));
    assert.equal(ledger.cleanup?.closed, false, JSON.stringify(ledger));
    const replay = await h.call('debug.session', params);
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.executed, true, JSON.stringify(replay));
    assert.equal(replay.outcome, 'unknown', JSON.stringify(replay));
    assert.equal(replay.isolated, true, JSON.stringify(replay));
    assert.equal(openCounts.get(DOT005_MACS[0]), 1, '同 requestId 重放不得再次启动驱动');
    const sameTarget = await h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot006-post-fail-new'));
    assert.equal(sameTarget.ok, false, JSON.stringify(sameTarget));
    assert.equal(sameTarget.error?.code, 'busy', JSON.stringify(sameTarget));
    assert.equal(sameTarget.error?.details?.reason, 'resource-unknown', JSON.stringify(sameTarget.error));
    assert.equal(sameTarget.error?.retryable, false, JSON.stringify(sameTarget.error));
    assert.equal(openCounts.get(DOT005_MACS[0]), 1, '新请求不得抢占未知资源，也不得启动驱动');
    assert.equal(factories, 1);
    const independent = await h.call('debug.session', dot005OpenParams(DOT005_MACS[1], 'dot006-post-fail-independent'));
    assert.equal(independent.ok, true, `未知占用不得阻塞独立资源：${JSON.stringify(independent)}`);
    assert.equal(factories, 2);
    assert.equal(h.debugTools.stats().sessions, 1);
    assert.equal(h.debugTools.stats().reservations, 2);
    assert.equal(h.debugTools.stats().reservationStates?.unknown, 1);
  } finally {
    await dot005Dispose(h.debugTools);
  }
});

test('DOT-006: post-submit cancel with close timeout returns outcome unknown, isolated, timedOut cleanup and retains capacity', async (t) => {
  const home = await dot006TempHome(t, 'dot006-post-timeout-');
  const { rows, audit } = dot006AuditSink();
  let openStarted;
  const openSeen = new Promise((resolve) => { openStarted = resolve; });
  let factories = 0;
  let openCalls = 0;
  const h = makeHarness({
    home,
    audit,
    closeTimeoutMs: 100,
    enumerator: async () => [dot005Probe(DOT005_MACS[0])],
    adapterFactory: ({ expectedSerial }) => {
      factories += 1;
      return dot005StubAdapter(expectedSerial, {
        openImpl: ({ mac, signal }) => {
          openCalls += 1;
          return dot006AbortableOpen(mac, signal, openStarted);
        },
        closeImpl: () => new Promise(() => {}),
      });
    },
  });
  try {
    const controller = new AbortController();
    const params = dot005OpenParams(DOT005_MACS[0], 'dot006-post-timeout');
    const pending = h.call('debug.session', params, { signal: controller.signal, operationId: 'op-dot006-post-timeout' });
    await openSeen;
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, true, JSON.stringify(result));
    assert.equal(result.outcome, 'unknown', JSON.stringify(result));
    assert.equal(result.error?.retryable, false, JSON.stringify(result));
    assert.equal(result.retryable, false, JSON.stringify(result));
    assert.equal(result.isolated, true, JSON.stringify(result));
    assert.equal(result.cleanup?.closed, false, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.timedOut, true, JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.reason, 'close-timeout', JSON.stringify(result.cleanup));
    assert.equal(result.cleanup?.sessionState, 'isolated', JSON.stringify(result.cleanup));
    assert.equal(result.error?.details?.cleanup?.timedOut, true, JSON.stringify(result.error));
    assert.equal(openCalls, 1);
    assert.equal(factories, 1);
    const stats = h.debugTools.stats();
    assert.equal(stats.sessions, 0);
    assert.equal(stats.reservations, 1);
    assert.equal(stats.reservationStates?.unknown, 1);
    const auditRow = dot006OpenAuditRow(rows, 'dot006-post-timeout');
    assert.ok(auditRow !== null, JSON.stringify(rows));
    assert.equal(auditRow.details?.executed, true, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.cleanupClosed, false, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.cleanupTimedOut, true, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.cleanupReason, 'close-timeout', JSON.stringify(auditRow));
    assert.equal(auditRow.details?.isolated, true, JSON.stringify(auditRow));
    const ledger = dot006LedgerRow(home, 'dot006-post-timeout');
    assert.ok(ledger !== null, JSON.stringify(ledger));
    assert.equal(ledger.state, 'unknown', JSON.stringify(ledger));
    assert.equal(ledger.executed, true, JSON.stringify(ledger));
    assert.equal(ledger.isolated, true, JSON.stringify(ledger));
    assert.equal(ledger.cleanup?.timedOut, true, JSON.stringify(ledger.cleanup));
    const sameTarget = await h.call('debug.session', dot005OpenParams(DOT005_MACS[0], 'dot006-post-timeout-new'));
    assert.equal(sameTarget.ok, false, JSON.stringify(sameTarget));
    assert.equal(sameTarget.error?.code, 'busy', JSON.stringify(sameTarget));
    assert.equal(sameTarget.error?.details?.reason, 'resource-unknown', JSON.stringify(sameTarget.error));
    assert.equal(openCalls, 1, '超时隔离后新请求不得启动驱动');
    assert.equal(factories, 1);
  } finally {
    await dot005Dispose(h.debugTools);
  }
});

test('DOT-006: post-submit cancel with late open acknowledgement keeps executed fact, cleans up and prevents replay relaunch', async (t) => {
  const home = await dot006TempHome(t, 'dot006-late-ack-');
  const { rows, audit } = dot006AuditSink();
  let openStarted;
  const openSeen = new Promise((resolve) => { openStarted = resolve; });
  let releaseLate;
  const lateGate = new Promise((resolve) => { releaseLate = resolve; });
  let factories = 0;
  let openCalls = 0;
  const h = makeHarness({
    home,
    audit,
    enumerator: async () => [dot005Probe(DOT005_MACS[0])],
    adapterFactory: ({ expectedSerial }) => {
      factories += 1;
      return dot005StubAdapter(expectedSerial, {
        openImpl: async ({ mac }) => {
          openCalls += 1;
          openStarted();
          await lateGate;
          return { ok: true, value: dot005OpenEvidence(mac) };
        },
        closeImpl: () => ({ ok: true, value: { closed: true } }),
      });
    },
  });
  try {
    const controller = new AbortController();
    const params = dot005OpenParams(DOT005_MACS[0], 'dot006-late-ack');
    const pending = h.call('debug.session', params, { signal: controller.signal, operationId: 'op-dot006-late-ack' });
    await openSeen;
    controller.abort();
    await sleep(60);
    releaseLate();
    const result = await pending;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.code, 'cancelled', JSON.stringify(result));
    assert.equal(result.executed, true, '迟到确认仍属于已提交驱动，不得写成未执行');
    assert.equal(result.outcome, 'cancelled', JSON.stringify(result));
    assert.equal(result.error?.retryable, false, JSON.stringify(result));
    assert.equal(result.isolated, false, JSON.stringify(result));
    assert.equal(result.cleanup?.closed, true, JSON.stringify(result.cleanup));
    assert.equal(openCalls, 1);
    assert.equal(factories, 1);
    assert.equal(h.debugTools.stats().reservations, 0);
    const auditRow = dot006OpenAuditRow(rows, 'dot006-late-ack');
    assert.ok(auditRow !== null, JSON.stringify(rows));
    assert.equal(auditRow.details?.executed, true, JSON.stringify(auditRow));
    assert.equal(auditRow.details?.cleanupClosed, true, JSON.stringify(auditRow));
    const ledger = dot006LedgerRow(home, 'dot006-late-ack');
    assert.ok(ledger !== null, JSON.stringify(ledger));
    assert.equal(ledger.state, 'unknown', JSON.stringify(ledger));
    assert.equal(ledger.executed, true, JSON.stringify(ledger));
    const replay = await h.call('debug.session', params);
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.executed, true, JSON.stringify(replay));
    assert.equal(replay.outcome, 'cancelled', JSON.stringify(replay));
    assert.equal(openCalls, 1, '迟到确认后的同请求重放不得再次启动');
    assert.equal(factories, 1);
  } finally {
    await dot005Dispose(h.debugTools);
  }
});

/* ───────────────────────── ADV-002 F1/F2/F3 拔插离线证据 ───────────────────────── */

const adv002Probe = (present = true) => [{
  probeRef: PROBE_REF,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC,
  serialNumber: MAC,
  mac: MAC,
  present,
  recognized: true,
}];
const adv002ProbeWithMac = (mac, present = true) => [{
  probeRef: PROBE_REF,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${mac}`,
  serial: mac,
  serialNumber: mac,
  mac,
  present,
  recognized: true,
}];

test('ADV-002 F1: unplugged state refresh reports offline link and stale unknown cores with preserved observedAt; session stays open', async (t) => {
  let clock = T0;
  let probeMode = 'present';
  const h = makeHarness({
    now: () => clock,
    enumerator: async () => {
      if (probeMode === 'present') return adv002Probe(true);
      if (probeMode === 'unplugged') return adv002Probe(false);
      return [];
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;

  clock += 1000;
  const online = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(online.ok, true, JSON.stringify(online));
  assert.equal(online.value.link.state, 'online', JSON.stringify(online.value.link));
  const onlineCore0 = online.value.cores.find((core) => core.core === 0);
  assert.equal(onlineCore0.state, 'running', JSON.stringify(online));
  const observedBefore = onlineCore0.observedAt;
  assert.equal(observedBefore, clock, '在线刷新记录真实 observation 时间');

  const adapterRequestsBefore = h.created[0].count();
  probeMode = 'absent';
  clock += 2000;
  const offline = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(offline.ok, true, JSON.stringify(offline));
  assert.equal(offline.value.refreshed, true, JSON.stringify(offline));
  assert.equal(offline.value.stale, true, JSON.stringify(offline));
  assert.equal(offline.value.link.state, 'offline', JSON.stringify(offline.value.link));
  assert.equal(offline.value.link.reason, 'probe-missing', JSON.stringify(offline.value.link));
  assert.equal(offline.value.link.probePresent, false, JSON.stringify(offline.value.link));
  assert.equal(offline.value.link.source, 'system-enumeration', JSON.stringify(offline.value.link));
  assert.equal(offline.value.probe.link, 'offline', JSON.stringify(offline.value.probe));
  assert.equal(offline.value.probe.present, false, JSON.stringify(offline.value.probe));
  const offlineCore0 = offline.value.cores.find((core) => core.core === 0);
  assert.equal(offlineCore0.state, 'unknown', JSON.stringify(offlineCore0));
  assert.equal(offlineCore0.stale, true, JSON.stringify(offlineCore0));
  assert.equal(offlineCore0.observedAt, observedBefore, '保留上次观测时间，不冒充当前值');
  assert.equal(offlineCore0.lastKnownState, 'running', JSON.stringify(offlineCore0));
  assert.equal(h.created[0].count(), adapterRequestsBefore, '离线刷新不调用适配器读当前状态');
  assert.equal(offline.value.session.state, 'open', '离线不自动关闭会话');
  assert.equal(offline.value.session.cores[0].state, 'unknown', JSON.stringify(offline.value.session.cores));
  assert.equal(offline.value.session.cores[0].observedAt, observedBefore);
  const stats = h.debugTools.stats();
  assert.equal(stats.sessions, 1, '会话保留');
  assert.equal(stats.reservations, 1, '占用/锁未被自动释放或夺取');

  const cached = await h.call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(cached.ok, true, JSON.stringify(cached));
  assert.equal(cached.value.link.state, 'offline', JSON.stringify(cached.value.link));
  assert.equal(cached.value.cores[0].state, 'unknown');
  assert.equal(cached.value.cores[0].observedAt, observedBefore);

  const close = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.closed, true);
  assert.equal(h.debugTools.stats().sessions, 0, '离线会话仍可显式 close');
});

test('ADV-002 F1 follow-up: two consecutive offline refreshes keep lastKnownState and observedAt', async (t) => {
  let clock = T0;
  let probeMode = 'present';
  const h = makeHarness({
    now: () => clock,
    enumerator: async () => {
      if (probeMode === 'present') return adv002Probe(true);
      if (probeMode === 'absent') return [];
      return adv002Probe(false);
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;

  clock += 1000;
  const online = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(online.ok, true, JSON.stringify(online));
  assert.equal(online.value.link.state, 'online', JSON.stringify(online.value.link));
  const onlineCore0 = online.value.cores.find((core) => core.core === 0);
  assert.equal(onlineCore0.state, 'running', JSON.stringify(online));
  const observedBefore = onlineCore0.observedAt;
  assert.equal(observedBefore, clock, '在线刷新记录真实 observation 时间');
  const adapterRequestsBefore = h.created[0].count();

  probeMode = 'absent';
  clock += 2000;
  const firstOffline = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(firstOffline.ok, true, JSON.stringify(firstOffline));
  assert.equal(firstOffline.value.link.state, 'offline', JSON.stringify(firstOffline.value.link));
  const firstOfflineCore0 = firstOffline.value.cores.find((core) => core.core === 0);
  assert.equal(firstOfflineCore0.state, 'unknown', JSON.stringify(firstOfflineCore0));
  assert.equal(firstOfflineCore0.stale, true, JSON.stringify(firstOfflineCore0));
  assert.equal(firstOfflineCore0.observedAt, observedBefore, '第一次离线保留上次观测时间');
  assert.equal(firstOfflineCore0.lastKnownState, 'running', JSON.stringify(firstOfflineCore0));

  clock += 2000;
  const secondOffline = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(secondOffline.ok, true, JSON.stringify(secondOffline));
  assert.equal(secondOffline.value.refreshed, true, JSON.stringify(secondOffline));
  assert.equal(secondOffline.value.stale, true, JSON.stringify(secondOffline));
  assert.equal(secondOffline.value.link.state, 'offline', JSON.stringify(secondOffline.value.link));
  assert.equal(secondOffline.value.link.reason, 'probe-missing', JSON.stringify(secondOffline.value.link));
  const secondOfflineCore0 = secondOffline.value.cores.find((core) => core.core === 0);
  assert.equal(secondOfflineCore0.state, 'unknown', JSON.stringify(secondOfflineCore0));
  assert.equal(secondOfflineCore0.stale, true, JSON.stringify(secondOfflineCore0));
  assert.equal(secondOfflineCore0.reason, 'probe-missing', JSON.stringify(secondOfflineCore0));
  assert.equal(secondOfflineCore0.observedAt, observedBefore, '第二次离线仍保留真正上次观测时间，不冒充当前值');
  assert.equal(secondOfflineCore0.lastKnownState, 'running', JSON.stringify(secondOfflineCore0));
  assert.equal(secondOfflineCore0.offlineObservedAt, clock, JSON.stringify(secondOfflineCore0));
  assert.equal(secondOffline.value.session.cores[0].observedAt, observedBefore);
  assert.equal(secondOffline.value.session.cores[0].lastKnownState, 'running', JSON.stringify(secondOffline.value.session.cores));
  assert.equal(secondOffline.value.session.state, 'open', '连续离线刷新不自动关闭会话');
  assert.equal(h.created[0].count(), adapterRequestsBefore, '连续离线刷新不调用适配器读当前状态');
  assert.equal(h.debugTools.stats().sessions, 1, '会话保留');
  assert.equal(h.debugTools.stats().reservations, 1, '占用/锁未被自动释放或夺取');

  const close = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
});

test('ADV-002 rework 1: same-port board swap makes old session refresh report identity-changed offline without auto-close', async (t) => {
  let clock = T0;
  let currentProbe = adv002Probe(true);
  const swappedMac = 'AA:BB:CC:DD:EE:42';
  const h = makeHarness({ now: () => clock, enumerator: async () => currentProbe });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;

  clock += 1000;
  const online = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(online.ok, true, JSON.stringify(online));
  assert.equal(online.value.link.state, 'online', JSON.stringify(online.value.link));
  const observedBefore = online.value.cores.find((core) => core.core === 0).observedAt;
  const adapterRequestsBefore = h.created[0].count();

  // 同一模拟端口/probeRef 换成另一块板（枚举 MAC 变化），旧会话必须识别身份变化而非继续报旧板在线。
  currentProbe = adv002ProbeWithMac(swappedMac, true);
  clock += 1000;
  const swapped = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(swapped.ok, true, JSON.stringify(swapped));
  assert.equal(swapped.value.refreshed, true, JSON.stringify(swapped));
  assert.equal(swapped.value.stale, true, JSON.stringify(swapped));
  assert.equal(swapped.value.link.state, 'offline', JSON.stringify(swapped.value.link));
  assert.equal(swapped.value.link.reason, 'identity-changed', JSON.stringify(swapped.value.link));
  assert.equal(swapped.value.link.identityChanged, true, JSON.stringify(swapped.value.link));
  assert.equal(swapped.value.link.observedMac, swappedMac, JSON.stringify(swapped.value.link));
  assert.equal(swapped.value.probe.link, 'offline', JSON.stringify(swapped.value.probe));
  assert.equal(swapped.value.probe.reason, 'identity-changed', JSON.stringify(swapped.value.probe));
  assert.equal(swapped.value.target.online, false, JSON.stringify(swapped.value.target));
  for (const core of swapped.value.cores) {
    assert.equal(core.state, 'unknown', JSON.stringify(core));
    assert.equal(core.stale, true, JSON.stringify(core));
    assert.equal(core.reason, 'identity-changed', JSON.stringify(core));
    assert.equal(core.observedAt, observedBefore, '身份变化不冒充新观测，保留上次观测时间');
  }
  assert.equal(swapped.value.cores.find((core) => core.core === 0).lastKnownState, 'running');
  assert.equal(h.created[0].count(), adapterRequestsBefore, '身份变化离线刷新不调用适配器读旧板状态');
  assert.equal(swapped.value.session.state, 'open', '身份变化不自动关闭旧会话');
  assert.equal(h.debugTools.stats().sessions, 1);
  assert.equal(h.debugTools.stats().reservations, 1);

  const close = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  const rejectedSwapOpen = await h.call('debug.session', {
    ...OPEN_ARGS,
    requestId: 'adv002-swap-old-target-rejected',
  });
  assert.equal(rejectedSwapOpen.ok, false, JSON.stringify(rejectedSwapOpen));
  assert.equal(rejectedSwapOpen.error.code, 'permission_denied', JSON.stringify(rejectedSwapOpen.error));
  assert.equal(rejectedSwapOpen.error.details?.reason, 'device-mismatch', JSON.stringify(rejectedSwapOpen.error));
  assert.equal(h.created.length, 1, '旧目标对新板仍拒绝，不构造第二个适配器');
  assert.equal(h.debugTools.stats().sessions, 0);
  assert.equal(h.debugTools.stats().reservations, 0);
});

test('ADV-002 F2: offline open preflight rejects explicitly with probe status; busy keeps reference and offline facts', async (t) => {
  let probeMode = 'present';
  const h = makeHarness({
    enumerator: async () => {
      if (probeMode === 'present') return adv002Probe(true);
      if (probeMode === 'unplugged') return adv002Probe(false);
      return [];
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));

  probeMode = 'absent';
  const absentParams = { ...OPEN_ARGS, requestId: 'adv002-offline-absent' };
  const absentOpen = await h.call('debug.session', absentParams);
  assert.equal(absentOpen.ok, false, JSON.stringify(absentOpen));
  assert.equal(absentOpen.error.code, 'disconnected', JSON.stringify(absentOpen.error));
  assert.equal(absentOpen.error.details.reason, 'probe-missing', JSON.stringify(absentOpen.error));
  assert.equal(absentOpen.error.details.offline, true);
  assert.equal(absentOpen.error.details.probePresent, false);
  assert.equal(absentOpen.error.details.probeStatus.present, false);
  assert.equal(absentOpen.error.details.probeStatus.state, 'offline');
  assert.equal(absentOpen.error.executed, false);
  assert.equal(absentOpen.executed, false);
  assert.equal(absentOpen.outcome, 'not-executed');
  assert.equal(h.created.length, 0, '离线拒绝不构造适配器');
  assert.equal(h.debugTools.stats().reservations, 0, '离线拒绝无残留预占');

  // 同 requestId 在插回后允许重试（离线拒绝无副作用，不卡幂等缓存）。
  probeMode = 'present';
  const retried = await h.call('debug.session', absentParams);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const retriedId = retried.value.session.sessionId;
  const retriedGeneration = retried.value.session.generation;
  const closeRetried = await h.call('debug.session', { action: 'close', sessionId: retriedId, generation: retriedGeneration });
  assert.equal(closeRetried.ok, true, JSON.stringify(closeRetried));

  probeMode = 'unplugged';
  const unpluggedOpen = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'adv002-offline-unplugged' });
  assert.equal(unpluggedOpen.ok, false, JSON.stringify(unpluggedOpen));
  assert.equal(unpluggedOpen.error.code, 'disconnected', JSON.stringify(unpluggedOpen.error));
  assert.equal(unpluggedOpen.error.details.reason, 'device-unplugged', JSON.stringify(unpluggedOpen.error));
  assert.equal(unpluggedOpen.error.details.probeStatus.present, false);
  assert.equal(h.created.length, 1, 'present:false 同样在 spawn 前拒绝');

  probeMode = 'present';
  const live = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'adv002-open-live' });
  assert.equal(live.ok, true, JSON.stringify(live));
  const sessionId = live.value.session.sessionId;
  const generation = live.value.session.generation;
  assert.equal(h.created.length, 2);

  probeMode = 'unplugged';
  const busy = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'adv002-offline-busy' });
  assert.equal(busy.ok, false, JSON.stringify(busy));
  assert.equal(busy.error.code, 'busy', JSON.stringify(busy.error));
  assert.equal(busy.error.details.reason, 'resource-in-use', JSON.stringify(busy.error));
  assert.equal(busy.error.reference, sessionId, '既有互斥的 reference 保持原会话号');
  assert.equal(busy.error.details.offline, true, 'busy details 附离线事实');
  assert.equal(busy.error.details.offlineReason, 'device-unplugged', JSON.stringify(busy.error));
  assert.equal(busy.error.details.probeStatus.present, false, 'busy details 附 probe 状态');
  assert.equal(busy.error.details.probeStatus.state, 'offline');
  assert.equal(busy.error.executed, false);
  assert.equal(h.created.length, 2, '占用保护不放宽，不 spawn 第二个适配器');
  const state = await h.call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.value.session.state, 'open', '原会话保持占用并可查');

  const close = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
});

test('ADV-002 F1/F2 recovery: reinsert restores online refresh and explicit open works again', async (t) => {
  let clock = T0;
  let probeMode = 'present';
  const h = makeHarness({
    now: () => clock,
    enumerator: async () => {
      if (probeMode === 'present') return adv002Probe(true);
      if (probeMode === 'unplugged') return adv002Probe(false);
      return [];
    },
  });
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;

  clock += 1000;
  const online = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(online.ok, true, JSON.stringify(online));
  const observedOnline = online.value.cores[0].observedAt;

  probeMode = 'unplugged';
  clock += 1000;
  const offline = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(offline.ok, true, JSON.stringify(offline));
  assert.equal(offline.value.link.state, 'offline', JSON.stringify(offline.value.link));
  assert.equal(offline.value.link.reason, 'device-unplugged', JSON.stringify(offline.value.link));
  const offlineCore0 = offline.value.cores.find((core) => core.core === 0);
  const offlineCore1 = offline.value.cores.find((core) => core.core === 1);
  assert.equal(offlineCore0.state, 'unknown');
  assert.equal(offlineCore0.observedAt, observedOnline);
  assert.equal(offlineCore0.stale, true, JSON.stringify(offlineCore0));
  assert.equal(offlineCore1.state, 'unknown', JSON.stringify(offlineCore1));
  assert.equal(offlineCore1.stale, true, JSON.stringify(offlineCore1));
  assert.equal(offlineCore1.reason, 'device-unplugged', JSON.stringify(offlineCore1));
  assert.ok(Number.isFinite(offlineCore1.offlineObservedAt), JSON.stringify(offlineCore1));
  const offlineOpen = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'adv002-recovery-offline-open' });
  assert.equal(offlineOpen.ok, false, JSON.stringify(offlineOpen));
  assert.equal(offlineOpen.error.code, 'busy', JSON.stringify(offlineOpen.error));
  assert.equal(offlineOpen.error.reference, sessionId);
  assert.equal(offlineOpen.error.details.offline, true);

  probeMode = 'present';
  clock += 1000;
  const recovered = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.value.link.state, 'online', JSON.stringify(recovered.value.link));
  assert.equal(recovered.value.link.reason, null);
  assert.equal(recovered.value.link.probePresent, true);
  assert.equal(recovered.value.stale, false);
  const core0 = recovered.value.cores.find((core) => core.core === 0);
  const core1 = recovered.value.cores.find((core) => core.core === 1);
  assert.equal(core0.state, 'running', JSON.stringify(core0));
  assert.equal(core0.stale, undefined, JSON.stringify(core0));
  assert.equal(core0.offlineObservedAt, undefined, JSON.stringify(core0));
  assert.equal(core0.reason, undefined, JSON.stringify(core0));
  assert.equal(core0.observedAt, clock, '插回后刷新产生新的真实观测时间');
  assert.equal(core1.state, 'unknown', JSON.stringify(core1));
  assert.equal(core1.stale, undefined, '恢复在线后 CPU1 不保留 stale 离线标记', JSON.stringify(core1));
  assert.equal(core1.offlineObservedAt, undefined, '恢复在线后 CPU1 不保留旧 offlineObservedAt', JSON.stringify(core1));
  assert.notEqual(core1.reason, 'device-unplugged', JSON.stringify(core1));
  assert.notEqual(core1.reason, 'probe-missing', JSON.stringify(core1));
  assert.equal(core1.observedAt, clock, '恢复在线后双核观测时间一致更新');
  assert.equal(recovered.value.session.state, 'open');

  const close = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  const reopened = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'adv002-reopen-after-reinsert' });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.equal(h.created.length, 2, '插回后显式 open 恢复');
  const closeReopened = await h.call('debug.session', {
    action: 'close', sessionId: reopened.value.session.sessionId, generation: reopened.value.session.generation,
  });
  assert.equal(closeReopened.ok, true, JSON.stringify(closeReopened));
});

test('ADV-002 F3: halt before uses adapter precheck state and matches prior live inspect before', async (t) => {
  const h = makeHarness();
  t.after(() => h.debugTools.dispose().catch(() => {}));
  const open = await h.call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const inspect = await h.call('debug.inspect', {
    action: 'read', sessionId, generation,
    items: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(inspect.ok, false, JSON.stringify(inspect));
  assert.equal(inspect.error.code, 'needs_halt', JSON.stringify(inspect.error));
  assert.equal(inspect.error.details.before, 'running', JSON.stringify(inspect.error));
  const halt = await h.call('debug.control', {
    action: 'halt', sessionId, generation, requestId: 'adv002-halt-before',
  });
  assert.equal(halt.ok, true, JSON.stringify(halt));
  assert.equal(halt.value.before, inspect.error.details.before, 'halt.before 与上一步 inspect.before 一致');
  assert.equal(halt.value.before, 'running');
  assert.equal(halt.value.after, 'halted');
  const close = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
});
