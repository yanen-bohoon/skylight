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
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { DEBUG_ACTION_LIST, DEBUG_TOOL_ACTIONS } from '../host/debug-tools-contract.js';
import { summarizeExperiment } from '../host/debug-experiment-math.js';
import { TOOL_NAMES, TOOLS, TOOL_ACTIONS } from '../host/mcp-face.js';
import { ACTION_LIST } from '../host/protocol.js';
import { actionHarness } from './action-harness.mjs';
import { createHostServer } from '../host/host-server.js';
import { ENDPOINTS } from '../host/protocol.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const HOME = join(tmpdir(), 'skylight-debug-five-tools');
const ENV = Object.freeze({
  SKYLIGHT_DEBUG_OPENOCD: '1',
  SKYLIGHT_HOME: HOME,
  SKYLIGHT_OPENOCD_PATH: process.execPath,
});
const OPEN_ARGS = Object.freeze({
  action: 'open',
  deviceRef: DEVICE,
  probeRef: 'openocd',
  profileRef: 'esp32s3',
  requestId: 'open-1',
});

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
});

function fakeAdapter(mode = 'normal', options = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: mode },
    requestTimeoutMs: options.requestTimeoutMs ?? 1000,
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

function makeHarness({ enabled = true, mode = 'normal', now = () => T0, grants = null, serial = null, enumerator = null, audit = null } = {}) {
  const devices = createDeviceService({ now });
  const created = [];
  const debugTools = createDebugToolService({
    enabled,
    devices,
    serial,
    audit,
    env: ENV,
    now,
    grants,
    enumerateProbes: enumerator,
    requestTimeoutMs: 300,
    closeTimeoutMs: 500,
    adapterFactory: () => {
      const fake = fakeAdapter(mode);
      created.push(fake);
      return fake.adapter;
    },
  });
  const harness = actionHarness({ services: { devices, debugTools }, now });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const call = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey: PROJECT, ...params },
      client: { kind: 'mcp', pid: 1 },
    },
    { token: options.token ?? token, ...options.operationId === undefined ? {} : { operationId: options.operationId } },
  );
  return {
    devices, debugTools, created, call, callShell: harness.callShell,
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
  assert.equal(ACTION_LIST.length, 41, '五个 debug 动作不挤进公开 41 动作');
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
  assert.equal(probes.value.probes.length, 1);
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
  const { debugTools, created, call } = makeHarness({
    now: () => clock,
    audit,
    grants: [{ id: 'g-reset', projectKey: PROJECT, deviceId: DEVICE, actions: ['reset'], expiresAt: T0 + 20 * 60_000 }],
  });
  const open = await call('debug.session', OPEN_ARGS);
  assert.equal(open.ok, true, JSON.stringify(open));
  const sessionId = open.value.session.sessionId;
  const generation = open.value.session.generation;
  const adapter = created[0];
  const before = adapter.count();

  const reset = await call('debug.control', { action: 'reset', sessionId, generation, core: 0 });
  assert.equal(reset.ok, false);
  assert.equal(reset.error.code, 'permission_denied');
  assert.equal(reset.error.executed, false);
  assert.equal(adapter.count(), before, '无权限 reset 不触碰硬件');

  const experiment = await call('debug.experiment', {
    action: 'plan',
    sessionId,
    generation,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX ready' },
    collect: [{ kind: 'capture' }],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 5,
    timeoutMs: 30000,
  });
  assert.equal(experiment.ok, false);
  assert.equal(experiment.error.code, 'permission_denied');
  assert.equal(experiment.error.executed, false);
  assert.equal(adapter.count(), before, '实验夹带未授权 capture 不触碰硬件');

  const wrongCore = await call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cap-core', core: 1,
    include: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(wrongCore.ok, false);
  assert.equal(wrongCore.error.code, 'unsupported');
  const badCore = await call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cap-core-9', core: 9,
    include: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(badCore.ok, false);
  assert.equal(badCore.error.code, 'invalid_argument');
  assert.equal(adapter.count(), before, '错误核不触碰硬件');

  const staleStop = await call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cap-stop', stopId: 'stop-999',
    include: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(staleStop.ok, false);
  assert.equal(staleStop.error.code, 'stale_stop');
  assert.equal(adapter.count(), before, '陈旧 stopId 不触碰硬件');

  const plan = await call('debug.experiment', {
    action: 'plan',
    sessionId,
    generation,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX ready' },
    collect: [{ kind: 'event_interval_ms' }],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 5,
    timeoutMs: 30000,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  clock = T0 + 10 * 60 * 1000;
  const expired = await call('debug.experiment', { action: 'start', planId: plan.value.planId, sessionId, generation });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'expired');
  assert.equal(expired.error.executed, false);
  assert.equal(adapter.count(), before, '过期计划不触碰硬件');

  // 授权的 reset 仍明确 not-implemented，而不是假成功。
  const authorizedReset = await call('debug.control', {
    action: 'reset', sessionId, generation, core: 0, grantRef: 'g-reset',
  });
  assert.equal(authorizedReset.ok, false);
  assert.equal(authorizedReset.error.code, 'unsupported');
  assert.equal(authorizedReset.error.details.reason, 'not-implemented');
  assert.equal(adapter.count(), before, '未实现的 reset 仍不触碰硬件');

  // 审计可追溯：拒绝发生在触碰硬件之前，且 details.reason 能说明是哪一条授权没过。
  const blockedRows = auditRows.filter((row) => row.action === 'debug.control' && row.outcome === 'blocked');
  assert.ok(blockedRows.length >= 1, 'A8 拒绝必须有审计行');
  assert.ok(blockedRows.some((row) => row.code === 'permission_denied'));
  assert.ok(blockedRows.some((row) => row.details?.reason === 'grant-required'));
  const experimentRows = auditRows.filter((row) => row.action === 'debug.experiment' && row.outcome === 'blocked');
  assert.ok(experimentRows.some((row) => row.details?.reason === 'capture-not-authorized'));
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
  } finally {
    await host.close();
    await debugTools.dispose();
  }
});
