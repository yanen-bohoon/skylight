/**
 * 明窗 Debug 五工具 整改 R1 离线回归（S1/S2/S3/S4/S7/S8 + Standards 1）。
 *
 * 只用假 OpenOCD 进程 + 合成数据/可控注入；不接真机、不跑真实 OpenOCD/COM19。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import {
  evaluateGrant,
  normalizeGrant,
  readGrantsFile,
} from '../host/debug-grants.js';
import { actionHarness } from './action-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const GRANT_CLI = fileURLToPath(new URL('../scripts/debug-five/grant.mjs', import.meta.url));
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
const ENV = Object.freeze({
  SKYLIGHT_DEBUG_OPENOCD: '1',
  SKYLIGHT_OPENOCD_PATH: process.execPath,
});
const OPEN_ARGS = Object.freeze({
  action: 'open',
  deviceRef: DEVICE,
  probeRef: PROBE_REF,
  profileRef: 'esp32s3',
  requestId: 'open-r1',
});
const DEFAULT_GRANT = Object.freeze({
  id: 'g-r1-all',
  projectKey: PROJECT,
  deviceId: DEVICE,
  actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'],
  scope: 'device',
  issuedAt: T0,
  expiresAt: T0 + 60 * 60 * 1000,
});

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const adapters = new Set();
const tempDirs = [];
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'skylight-debug-five-rework-r1-harness-'));
  tempDirs.push(dir);
  return dir;
}
after(async () => {
  for (const adapter of adapters) await adapter.adapter.close().catch(() => {});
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

function fakeAdapter(mode, options = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: mode, ...(options.fakeEnv ?? {}) },
    requestTimeoutMs: options.requestTimeoutMs ?? 1000,
    expectedSerial: options.expectedSerial ?? null,
    adapterSerial: options.adapterSerial ?? options.expectedSerial ?? null,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 100,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add({ adapter });
  let requests = 0;
  const wrapped = {
    request(optionsForRequest) { requests += 1; return adapter.request(optionsForRequest); },
    close: () => adapter.close(),
    stats: () => adapter.stats(),
    output: () => adapter.output(),
    diagnostics: () => adapter.diagnostics(),
  };
  return {
    adapter: wrapped,
    raw: adapter,
    count: () => requests,
    log: () => adapter.output().stderr,
    output: () => adapter.output(),
    stats: () => adapter.stats(),
    diagnostics: () => adapter.diagnostics(),
    options,
  };
}

function makeHarness({
  enabled = true,
  mode = 'normal',
  now = () => T0,
  grants = undefined,
  elfs = null,
  serial = null,
  enumerator = null,
  audit = null,
  env = null,
  home = null,
  autoGrant = true,
  closeTimeoutMs = 500,
  fakeEnv = {},
  requestTimeoutMs = 300,
  adapterFactory = null,
} = {}) {
  const isolatedHome = home ?? tempHome();
  const effectiveEnv = env ?? { ...ENV, SKYLIGHT_HOME: isolatedHome };
  const devices = createDeviceService({ now });
  const created = [];
  const grantList = grants === undefined ? [DEFAULT_GRANT] : grants;
  const debugTools = createDebugToolService({
    enabled,
    devices,
    serial,
    audit,
    env: effectiveEnv,
    now,
    grants: grantList,
    elfs,
    enumerateProbes: enumerator ?? defaultProbeEnumerator,
    requestTimeoutMs,
    closeTimeoutMs,
    adapterFactory: adapterFactory ?? ((adapterOptions) => {
      const fake = fakeAdapter(mode, { ...adapterOptions, fakeEnv });
      created.push(fake);
      return fake.adapter;
    }),
  });
  const harness = actionHarness({ services: { devices, debugTools }, now });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const rawCall = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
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
    const needGrant = params.grantRef === undefined && (
      (action === 'debug.session' && params.action === 'open')
      || action === 'debug.control'
      || action === 'debug.inspect'
      || (action === 'debug.trace' && params.action === 'start')
      || (action === 'debug.experiment' && params.action === 'start')
    );
    return rawCall(action, needGrant && autoGrant ? { ...params, grantRef: DEFAULT_GRANT.id } : params, options);
  };
  return {
    devices, debugTools, created, call, rawCall, clients: harness.clients,
    dispatcher: harness.dispatcher, token, now,
  };
}

function experimentSerial() {
  const listeners = new Map();
  return {
    listeners,
    serial: {
      listSessions: ({ scope }) => (scope.projectKey === PROJECT ? [{ id: 'serial-1' }] : []),
      subscribe: (id, listener, { scope }) => {
        assert.equal(scope.projectKey, PROJECT);
        listeners.set(id, listener);
        return () => listeners.delete(id);
      },
    },
  };
}

async function openSession(harness, extra = {}) {
  const opened = await harness.call('debug.session', { ...OPEN_ARGS, ...extra });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return {
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    runId: opened.value.session.runId,
    opened,
  };
}

const includeRegs = [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }];

/* ───────────────────────── S1 ───────────────────────── */

test('S1: open requires connect/control grant before spawn; no grant/read-only/wrong probe/device/ambiguous reject', async () => {
  const h = makeHarness({ autoGrant: false });
  const deny = (result, code, reason) => {
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, code);
    assert.equal(result.error.executed, false);
    if (reason !== undefined) assert.equal(result.error.details?.reason, reason);
  };

  // openWithoutGrant 反例：无 grant 时 spawned=0、无 halt/reset。
  const noGrant = await h.call('debug.session', { ...OPEN_ARGS, requestId: 's1-no-grant' });
  deny(noGrant, 'permission_denied', 'grant-missing');
  assert.equal(h.created.length, 0, '无 grant 不得构造/启动适配器');
  assert.equal(h.debugTools.stats().sessions, 0);

  // 仅有只读 grant 也不能连接（连接可能暂停/复位，属 control 影响）。
  const readOnly = makeHarness({
    autoGrant: false,
    grants: [{
      id: 'g-read', projectKey: PROJECT, deviceId: DEVICE, actions: ['connect', 'inspect'],
      impact: ['read'], scope: 'device', expiresAt: T0 + 60_000,
    }],
  });
  const readDenied = await readOnly.call('debug.session', { ...OPEN_ARGS, requestId: 's1-read-only', grantRef: 'g-read' });
  deny(readDenied, 'permission_denied', 'grant-impact-mismatch');
  assert.equal(readOnly.created.length, 0, '只读 grant 不得 spawn');

  // 错误 deviceRef / 错误 probeRef 在 spawn 前拒绝。
  const wrongDevice = await h.call('debug.session', {
    ...OPEN_ARGS, requestId: 's1-wrong-device', grantRef: DEFAULT_GRANT.id, deviceRef: 'esp32s3:00:00:00:00:00:00',
  });
  deny(wrongDevice, 'permission_denied', 'device-mismatch');
  assert.equal(h.created.length, 0);

  const wrongProbe = await h.call('debug.session', {
    ...OPEN_ARGS, requestId: 's1-wrong-probe', grantRef: DEFAULT_GRANT.id, probeRef: 'usb-jtag:missing',
  });
  deny(wrongProbe, 'permission_denied', 'probe-ref-not-found');
  assert.equal(h.created.length, 0);

  // 身份无法无损确认（枚举项没有 MAC/序列）与目标/引用不唯一均拒绝。
  const unverified = makeHarness({
    autoGrant: false,
    enumerator: async () => [{ probeRef: PROBE_REF, kind: 'usb-jtag', locator: 'opaque' }],
  });
  const unverifiedResult = await unverified.call('debug.session', { ...OPEN_ARGS, requestId: 's1-unverified', grantRef: DEFAULT_GRANT.id });
  deny(unverifiedResult, 'permission_denied', 'probe-identity-unverified');
  assert.equal(unverified.created.length, 0);

  const ambiguousRef = makeHarness({
    autoGrant: false,
    enumerator: async () => [
      ...(await defaultProbeEnumerator()),
      ...(await defaultProbeEnumerator()),
    ],
  });
  const ambiguousResult = await ambiguousRef.call('debug.session', { ...OPEN_ARGS, requestId: 's1-ambiguous-ref', grantRef: DEFAULT_GRANT.id });
  deny(ambiguousResult, 'permission_denied', 'probe-ref-ambiguous');
  assert.equal(ambiguousRef.created.length, 0);

  const ambiguousTarget = makeHarness({
    autoGrant: false,
    enumerator: async () => [
      ...(await defaultProbeEnumerator()),
      { probeRef: 'usb-jtag-clone', kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`, serial: MAC, mac: MAC },
    ],
  });
  const ambiguousTargetResult = await ambiguousTarget.call('debug.session', { ...OPEN_ARGS, requestId: 's1-ambiguous-target', grantRef: DEFAULT_GRANT.id });
  deny(ambiguousTargetResult, 'permission_denied', 'target-ambiguous');
  assert.equal(ambiguousTarget.created.length, 0);

  // 物理探针与预期不一致：适配器用 adapter serial 在 examination/目标命令前被假工具拒绝。
  const wrongPhysical = makeHarness({ fakeEnv: { FAKE_OPENOCD_MAC: 'AA:BB:CC:DD:EE:FF' } });
  const wrongPhysicalResult = await wrongPhysical.call('debug.session', OPEN_ARGS);
  assert.equal(wrongPhysicalResult.ok, false, JSON.stringify(wrongPhysicalResult));
  assert.equal(wrongPhysicalResult.error.code, 'unsupported');
  assert.equal(wrongPhysicalResult.error.details.reason, 'probe-not-found');
  assert.doesNotMatch(wrongPhysical.created[0].log(), /\[fake\] cmd targets/, '错误物理探针不得接受任何目标命令');
  await wrongPhysical.debugTools.dispose();

  // 成功路径：probeRef 真正变成 adapter serial 选择参数，物理探针被选中后才连接。
  const ok = makeHarness();
  const opened = await ok.call('debug.session', OPEN_ARGS);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(ok.created.length, 1);
  assert.equal(opened.value.probe.probeRef, PROBE_REF);
  assert.equal(opened.value.probe.serial, MAC);
  assert.equal(opened.value.probe.selectedBy, 'adapter-serial');
  assert.equal(opened.value.probe.verified, true);
  const args = ok.created[0].adapter.diagnostics().args;
  assert.ok(args.includes(`adapter serial ${MAC}`), `adapter args 缺少物理探针选择：${JSON.stringify(args)}`);
  assert.ok(ok.created[0].count() > 0);
  await ok.call('debug.session', { action: 'close', sessionId: opened.value.session.sessionId, generation: opened.value.session.generation });
  await ok.debugTools.dispose();
  await h.debugTools.dispose();
  await readOnly.debugTools.dispose();
  await unverified.debugTools.dispose();
  await ambiguousRef.debugTools.dispose();
  await ambiguousTarget.debugTools.dispose();
});

/* ───────────────────────── S2 ───────────────────────── */

test('S2 race-probe: external breakpoint wins stop before halt -> no resume, ownership preserved', async () => {
  const h = makeHarness({ mode: 'race-probe' });
  const { sessionId, generation } = await openSession(h);
  const capture = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'race-cap', include: includeRegs,
  });
  assert.equal(capture.ok, false, JSON.stringify(capture));
  assert.equal(capture.error.code, 'state_unknown');
  assert.equal(capture.error.details.reason, 'stop-ownership-unconfirmed');
  assert.equal(capture.captureStatus, 'not_started');
  assert.equal(capture.capture, 'not_started');
  assert.equal(capture.ownership, 'external');
  assert.equal(capture.haltedByUs, false);
  assert.equal(capture.after, 'halted');
  assert.equal(capture.restore, 'preserved');
  assert.equal(capture.warning, 'stop-ownership-unconfirmed');
  const log = h.created[0].adapter.output().stderr;
  assert.match(log, /\[fake\] cmd halt/);
  assert.doesNotMatch(log, /\[fake\] cmd resume/, '外部停止绝不能被本次操作 resume');
  assert.doesNotMatch(log, /\[fake\] cmd reg pc/, '归属未确认时不继续采集');
  const state = await h.call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(state.ok, true);
  assert.equal(state.value.cores[0].state, 'halted', '保留外部断点现场');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

test('S2 external stop between precheck and halt is not adopted as our halt', async () => {
  const h = makeHarness({ mode: 'external-stop-precheck' });
  const { sessionId, generation } = await openSession(h);
  const capture = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'precheck-race', include: includeRegs,
  });
  assert.equal(capture.ok, false, JSON.stringify(capture));
  assert.equal(capture.error.details.reason, 'stop-ownership-unconfirmed');
  assert.equal(capture.ownership, 'external');
  assert.equal(capture.warning, 'stop-ownership-unconfirmed');
  assert.equal(capture.after, 'halted');
  assert.doesNotMatch(h.created[0].adapter.output().stderr, /\[fake\] cmd resume/);
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

for (const [mode, label] of [['reset-during-capture', 'reset'], ['fault-during-capture', 'fault']]) {
  test(`S2 ${label} during capture: cleanup recheck sees new stop -> no resume, restore_failed top-level`, async () => {
    const h = makeHarness({ mode });
    const { sessionId, generation } = await openSession(h);
    const capture = await h.call('debug.control', {
      action: 'capture', sessionId, generation, requestId: `during-${label}`, include: includeRegs,
    });
    assert.equal(capture.ok, false, JSON.stringify(capture));
    assert.equal(capture.error.code, 'restore_failed');
    assert.equal(capture.restoreFailed, true);
    assert.equal(capture.restore, 'unverified');
    assert.equal(capture.warning, 'stop-ownership-lost');
    assert.equal(capture.after, 'halted', '保留外部复位/故障停止现场');
    const log = h.created[0].adapter.output().stderr;
    assert.match(log, /\[fake\] cmd halt/);
    assert.doesNotMatch(log, /\[fake\] cmd resume/, '归属已变化时禁止恢复外部停止');
    await h.call('debug.session', { action: 'close', sessionId, generation });
    await h.debugTools.dispose();
  });
}

test('S2 live read compares stop identity: re-stop during read rejected as stale_stop', async () => {
  const h = makeHarness({ mode: 'restop-during-read' });
  const { sessionId, generation } = await openSession(h);
  const halt = await h.call('debug.control', {
    action: 'halt', sessionId, generation, requestId: 'halt-restop', core: 0,
  });
  assert.equal(halt.ok, true, JSON.stringify(halt));
  const live = await h.call('debug.inspect', {
    action: 'read', sessionId, generation,
    stopId: halt.value.stopId,
    items: [{ kind: 'registers', names: ['pc', 'ps'] }],
  });
  assert.equal(live.ok, false, JSON.stringify(live));
  assert.equal(live.error.code, 'stale_stop');
  assert.equal(live.error.details.reason, 'stale-stop');
  const state = await h.call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(state.value.cores[0].state, 'halted');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

test('S2 pre-existing manual halt is not adopted or resumed by capture', async () => {
  const h = makeHarness();
  const { sessionId, generation } = await openSession(h);
  const halt = await h.call('debug.control', {
    action: 'halt', sessionId, generation, requestId: 'pre-halt', core: 0,
  });
  assert.equal(halt.ok, true, JSON.stringify(halt));
  const logBefore = h.created[0].log().length;
  const capture = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'pre-halted-cap', include: includeRegs,
  });
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.equal(capture.value.before, 'halted');
  assert.equal(capture.value.after, 'halted');
  assert.equal(capture.value.haltedByUs, false);
  assert.equal(capture.value.restore.status, 'not_needed');
  assert.equal(capture.value.ownership, 'pre-existing');
  assert.doesNotMatch(h.created[0].log().slice(logBefore), /\[fake\] cmd resume/, '原本已停不得恢复');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

/* ───────────────────────── S3 ───────────────────────── */

test('S3 reset rotates runId; old plan/control stale; old snapshot stays readable marked stale', async () => {
  const { serial } = experimentSerial();
  const h = makeHarness({ serial });
  const { sessionId, generation, runId: oldRunId } = await openSession(h);
  const capture = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'old-cap', runId: oldRunId, include: includeRegs,
  });
  assert.equal(capture.ok, true, JSON.stringify(capture));
  const oldSnapshotId = capture.value.snapshotId;
  const plan = await h.call('debug.experiment', {
    action: 'plan', sessionId, generation,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX' },
    collect: [{ kind: 'event_interval_ms' }],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 3, timeoutMs: 30_000,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.value.runId, oldRunId);

  const reset = await h.call('debug.control', {
    action: 'reset', sessionId, generation, requestId: 'reset-r1', resetType: 'halt',
  });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.notEqual(reset.value.runId, oldRunId, 'reset 后必须创建新 runId');
  assert.equal(reset.value.previousRunId, oldRunId);
  assert.equal(reset.value.stalePlans, 1);
  const newRunId = reset.value.runId;
  const state = await h.call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(state.value.session.runId, newRunId);

  // reset 后带旧 run 的 capture / control 拒绝（触碰硬件前）。
  const adapter = h.created[0];
  const before = adapter.count();
  const oldCapture = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'old-cap-2', runId: oldRunId, include: includeRegs,
  });
  assert.equal(oldCapture.ok, false, JSON.stringify(oldCapture));
  assert.equal(oldCapture.error.code, 'stale_session');
  assert.equal(oldCapture.error.details.reason, 'run-mismatch');
  assert.equal(adapter.count(), before, '旧 run capture 不触碰硬件');
  const oldHalt = await h.call('debug.control', {
    action: 'halt', sessionId, generation, requestId: 'old-halt', runId: oldRunId, core: 0,
  });
  assert.equal(oldHalt.ok, false, JSON.stringify(oldHalt));
  assert.equal(oldHalt.error.code, 'stale_session');
  assert.equal(oldHalt.error.details.reason, 'run-mismatch');
  assert.equal(adapter.count(), before, '旧 run 控制不触碰硬件');

  // 旧实验计划 start 必须 stale。
  const oldStart = await h.call('debug.experiment', {
    action: 'start', planId: plan.value.planId, sessionId, generation, requestId: 'r1-old-start',
  });
  assert.equal(oldStart.ok, false, JSON.stringify(oldStart));
  assert.equal(oldStart.error.code, 'stale_session');
  assert.equal(oldStart.error.details.reason, 'run-mismatch');
  const oldPlanStatus = await h.call('debug.experiment', { action: 'status', planId: plan.value.planId });
  assert.equal(oldPlanStatus.value.state, 'stale');

  // 历史快照仍可读，但明确标旧 run、不能当当前运行控制凭据。
  const snapshotRead = await h.call('debug.inspect', {
    action: 'read', snapshotId: oldSnapshotId,
    items: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(snapshotRead.ok, true, JSON.stringify(snapshotRead));
  assert.equal(snapshotRead.value.runId, oldRunId);
  assert.equal(snapshotRead.value.currentRunId, newRunId);
  assert.equal(snapshotRead.value.staleRun, true);
  assert.equal(snapshotRead.value.historicalOnly, true);
  assert.equal(snapshotRead.value.items[0].status, 'ok');

  // 新 run 可继续正常 capture。
  const fresh = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'new-cap', runId: newRunId, include: includeRegs,
  });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

/* ───────────────────────── S4 ───────────────────────── */

test('S4 maxBytes/maxItems pre-pause rejection and actual adapter budget enforcement', async () => {
  const h = makeHarness();
  const { sessionId, generation } = await openSession(h);
  const adapter = h.created[0];
  const before = adapter.count();
  const logBefore = adapter.output().stderr.length;

  const smallBytes = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cap-maxbytes-4',
    maxBytes: 4, include: includeRegs,
  });
  assert.equal(smallBytes.ok, false, JSON.stringify(smallBytes));
  assert.equal(smallBytes.error.code, 'invalid_argument');
  assert.equal(smallBytes.error.details.reason, 'capture-budget-exceeded');
  assert.equal(smallBytes.error.details.requiredBytes, 12);
  assert.equal(smallBytes.error.details.maxBytes, 4);
  assert.equal(smallBytes.captureStatus, 'not_started');
  assert.equal(smallBytes.error.executed, false);
  assert.equal(adapter.count(), before, '预算超限在暂停前拒绝，不发硬件命令');
  assert.doesNotMatch(adapter.output().stderr.slice(logBefore), /\[fake\] cmd halt/);

  const smallItems = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cap-maxitems-2',
    maxItems: 2, include: includeRegs,
  });
  assert.equal(smallItems.ok, false, JSON.stringify(smallItems));
  assert.equal(smallItems.error.details.reason, 'capture-budget-exceeded');
  assert.equal(smallItems.error.details.requiredItems, 3);
  assert.equal(adapter.count(), before);

  // 12 字节恰好放行。
  const exact = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cap-exact-12', maxBytes: 12, include: includeRegs,
  });
  assert.equal(exact.ok, true, JSON.stringify(exact));
  assert.equal(exact.value.capture, 'complete');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();

  // 适配器自身实际执行 maxItems：3 个必需寄存器只允许 1 个 -> partial，不报 complete。
  const direct = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
    requestTimeoutMs: 1000,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 100,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add({ adapter: direct });
  const opened = await direct.request({ id: 'direct-open', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const capped = await direct.request({
    id: 'direct-cap', method: 'capture', operationId: 'op-direct-cap',
    params: { core: 0, registers: ['pc', 'ps', 'a1'], memory: [], pauseBudgetMs: 1000, maxItems: 1, maxBytes: 4, requiredItemCount: 3 },
    timeoutMs: 2000,
  });
  assert.equal(capped.ok, false, JSON.stringify(capped));
  assert.equal(capped.error.details.captureStatus, 'partial');
  assert.equal(Object.keys(capped.error.details.capture.registers).length, 1);
  assert.ok(capped.error.details.capture.budgetExhausted === true);
  assert.ok(capped.error.details.capture.missing.length >= 2);
  await direct.close();
});

for (const [mode, label, requestId] of [
  ['hang-read', 'read timeout', 'hang-cap'],
  ['disconnect-on-read', 'disconnect on read', 'disc-cap'],
]) {
  test(`S4 ${label}: not complete, no blind resume, top-level restore_failed + unknown`, async () => {
    const h = makeHarness({ mode });
    const { sessionId, generation } = await openSession(h);
    const capture = await h.call('debug.control', {
      action: 'capture', sessionId, generation, requestId, maxPauseMs: 120, include: includeRegs,
    });
    assert.equal(capture.ok, false, JSON.stringify(capture));
    assert.equal(capture.error.code, 'restore_failed');
    assert.notEqual(capture.capture, 'complete');
    assert.equal(capture.captureStatus, 'failed');
    assert.equal(capture.restore, 'unverified');
    assert.equal(capture.restoreFailed, true);
    assert.equal(capture.after, 'unknown');
    assert.equal(capture.snapshotId, null, '读取失败不得生成 complete 快照');
    assert.ok(capture.missing.some((item) => item.kind === 'register'), '缺失项保留');
    const log = h.created[0].adapter.output().stderr;
    assert.doesNotMatch(log, /\[fake\] cmd resume/, '链路失效/超时后禁止盲 resume');
    await h.call('debug.session', { action: 'close', sessionId, generation });
    await h.debugTools.dispose();
  });
}

test('S4 cancel during capture: not complete, restore_failed top-level, no blind resume', async () => {
  const h = makeHarness({ mode: 'hang-read' });
  const { sessionId, generation } = await openSession(h);
  const controller = new AbortController();
  const promise = h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cancel-cap', maxPauseMs: 1200, include: includeRegs,
  }, { signal: controller.signal });
  const started = Date.now();
  while (!/\[fake\] cmd reg pc/.test(h.created[0].log())) {
    if (Date.now() - started > 3000) throw new Error('timeout waiting in-flight capture');
    await sleep(10);
  }
  controller.abort();
  const capture = await promise;
  assert.equal(capture.ok, false, JSON.stringify(capture));
  assert.equal(capture.error.code, 'restore_failed');
  assert.notEqual(capture.capture, 'complete');
  assert.equal(capture.restore, 'unverified');
  assert.equal(capture.restoreFailed, true);
  assert.equal(capture.after, 'unknown');
  assert.doesNotMatch(h.created[0].log(), /\[fake\] cmd resume/, '取消后链路不可用不得盲 resume');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

test('S3 confirmed firmware change on state refresh also rotates runId', async () => {
  let firmware = 'fw-1';
  const stubAdapterFactory = () => ({
    request({ method }) {
      if (method === 'open') {
        return Promise.resolve({
          ok: true,
          value: {
            source: 'openocd',
            toolVersion: 'v0.12.0-esp32-20240318',
            mac: MAC,
            deviceId: DEVICE,
            endpointLocator: `usb-jtag://303A:1001/${MAC}`,
            targets: ['esp32s3.cpu0', 'esp32s3.cpu1'],
            cpu0Reachable: true,
            cpu0Examined: true,
            cpu1Examination: 'failed',
            resetCause: null,
            haltedDuringConnect: false,
            haltedPc: null,
            firmware: { sha256: firmware },
          },
        });
      }
      if (method === 'state') {
        return Promise.resolve({
          ok: true,
          value: {
            cores: [{ core: 0, state: 'running' }, { core: 1, state: 'unknown' }],
            firmware: { sha256: firmware },
          },
        });
      }
      if (method === 'close') return Promise.resolve({ ok: true, value: { closed: true } });
      return Promise.resolve({ ok: false, error: { code: 'device/unsupported', message: 'not implemented' } });
    },
    close: () => Promise.resolve({ ok: true, value: { closed: true } }),
    stats: () => ({ processes: 0, timers: 0, listeners: 0, pending: 0, targetStateUnknown: false }),
  });
  const h = makeHarness({ adapterFactory: stubAdapterFactory });
  const { sessionId, generation, runId: firstRun } = await openSession(h);
  const firstState = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(firstState.ok, true, JSON.stringify(firstState));
  assert.equal(firstState.value.session.runId, firstRun);
  firmware = 'fw-2';
  const secondState = await h.call('debug.session', { action: 'state', sessionId, generation, refresh: true });
  assert.equal(secondState.ok, true, JSON.stringify(secondState));
  assert.notEqual(secondState.value.session.runId, firstRun, '已证实固件变化后创建新 runId');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

/* ───────────────────────── S7 ───────────────────────── */

test('S7 grants: explicit impact validation, no TypeError, expiry boundary', () => {
  const missing = normalizeGrant({
    id: 'g-missing', projectKey: PROJECT, deviceId: DEVICE, actions: ['capture'], expiresAt: T0 + 60_000,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'grant-impact-required');
  for (const [impact, reason] of [
    [[], 'grant-impact-invalid'],
    [['nope'], 'grant-impact-invalid'],
    ['capture', 'grant-impact-invalid'],
    [[1], 'grant-impact-invalid'],
  ]) {
    const result = normalizeGrant({
      id: 'g-bad', projectKey: PROJECT, deviceId: DEVICE, actions: ['capture'], impact, expiresAt: T0 + 60_000,
    });
    assert.equal(result.ok, false, JSON.stringify(impact));
    assert.equal(result.reason, reason);
  }
  // 畸形/缺省 impact 在 evaluate 里明确拒绝，不抛 TypeError。
  assert.deepEqual(evaluateGrant({
    id: 'x', projectKey: PROJECT, deviceId: DEVICE, actions: ['capture'], scope: 'device', expiresAt: T0 + 60_000,
  }, { projectKey: PROJECT, deviceId: DEVICE, action: 'capture', impact: 'capture', now: T0 }), {
    ok: false, reason: 'grant-impact-missing',
  });
  const okGrant = normalizeGrant({
    id: 'g-ok', projectKey: PROJECT, deviceId: DEVICE, actions: ['capture'],
    impact: ['capture'], scope: 'device', expiresAt: T0 + 60_000,
  });
  assert.equal(okGrant.ok, true);
  assert.deepEqual(okGrant.grant.impact, ['capture']);
  assert.deepEqual(evaluateGrant(okGrant.grant, {
    projectKey: PROJECT, deviceId: DEVICE, action: 'capture', impact: 'capture', now: T0 + 60_000,
  }), { ok: true }, 'expiresAt 边界（相等）仍有效');
  assert.deepEqual(evaluateGrant(okGrant.grant, {
    projectKey: PROJECT, deviceId: DEVICE, action: 'capture', impact: 'capture', now: T0 + 60_001,
  }), { ok: false, reason: 'grant-expired' });
  for (const [override, reason] of [
    [{ projectKey: 'other' }, 'grant-project-mismatch'],
    [{ deviceId: 'esp32s3:00:00:00:00:00:00' }, 'grant-device-mismatch'],
    [{ action: 'reset' }, 'grant-action-mismatch'],
    [{ impact: 'control' }, 'grant-impact-mismatch'],
  ]) {
    const result = evaluateGrant(okGrant.grant, {
      projectKey: PROJECT, deviceId: DEVICE, action: 'capture', impact: 'capture', now: T0, ...override,
    });
    assert.equal(result.ok, false, JSON.stringify(override));
    assert.equal(result.reason, reason);
  }
});

test('S7 CLI default issue→active service evaluate works; revoke applies before next intervention without restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'skylight-grants-r1-'));
  const env = { ...process.env, SKYLIGHT_HOME: home };
  const run = (args) => spawnSync(process.execPath, [GRANT_CLI, ...args], {
    encoding: 'utf8', env, timeout: 10_000,
  });
  const serviceEnv = {
    ...ENV,
    SKYLIGHT_HOME: home,
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  try {
    // CLI 默认不传 --impact：必须显式绑定为 all，而不是缺字段。
    const issued = run(['issue', '--home', home, '--project', PROJECT, '--device', DEVICE, '--actions', 'connect,capture', '--id', 'g-cli-r1', '--ttl-ms', '600000']);
    assert.equal(issued.status, 0, issued.stderr);
    const issueBody = JSON.parse(issued.stdout);
    assert.equal(issueBody.ok, true);
    assert.deepEqual(issueBody.grant.impact, ['all']);
    assert.deepEqual(readGrantsFile(home).map((grant) => grant.id), ['g-cli-r1']);

    const badImpact = run(['issue', '--home', home, '--project', PROJECT, '--device', DEVICE, '--actions', 'capture', '--impact', 'nope']);
    assert.notEqual(badImpact.status, 0);

    const h = makeHarness({ grants: null, env: serviceEnv, autoGrant: false });
    const open = await h.call('debug.session', { ...OPEN_ARGS, grantRef: 'g-cli-r1' });
    assert.equal(open.ok, true, JSON.stringify(open));
    const { sessionId, generation } = { sessionId: open.value.session.sessionId, generation: open.value.session.generation };
    const capture = await h.call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'cli-cap-1', grantRef: 'g-cli-r1', include: includeRegs,
    });
    assert.equal(capture.ok, true, JSON.stringify(capture));
    const adapter = h.created[0];
    const beforeRevoke = adapter.count();

    // 活动 Host 无需重启：CLI revoke 文件后，下一次干预前重新加载即生效。
    const revoked = run(['revoke', '--home', home, '--id', 'g-cli-r1']);
    assert.equal(revoked.status, 0, revoked.stderr);
    assert.deepEqual(readGrantsFile(home), []);
    const denied = await h.call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'cli-cap-2', grantRef: 'g-cli-r1', include: includeRegs,
    });
    assert.equal(denied.ok, false, JSON.stringify(denied));
    assert.equal(denied.error.code, 'permission_denied');
    assert.equal(denied.error.details.reason, 'grant-not-found');
    assert.equal(denied.error.executed, false);
    assert.equal(adapter.count(), beforeRevoke, '撤销后下一次干预不得触碰硬件');
    await h.call('debug.session', { action: 'close', sessionId, generation });
    await h.debugTools.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('S7 cleanup grant: persisted wide impact [all]/[capture,control] rejected at use; zero commands after main grant expiry', async () => {
  for (const [label, impact] of [['all', ['all']], ['mixed', ['capture', 'control']]]) {
    let clock = T0;
    const main = { ...DEFAULT_GRANT, id: 'g-main', expiresAt: T0 + 5000 };
    const cleanup = {
      id: 'clean-' + label, projectKey: PROJECT, deviceId: DEVICE,
      actions: ['cleanup'], impact, scope: 'device', issuedAt: T0, expiresAt: T0 + 60_000,
    };
    const h = makeHarness({
      now: () => clock, grants: [main, cleanup],
      fakeEnv: { FAKE_DELAY_COMMAND: 'halt' }, requestTimeoutMs: 1000,
    });
    const { sessionId, generation } = await openSession(h, { grantRef: main.id });
    const pending = h.call('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'wide-clean-' + label,
      grantRef: main.id, cleanupGrantRef: cleanup.id, include: includeRegs, maxPauseMs: 800,
    });
    const deadline = Date.now() + 3000;
    while (!/\[fake\] cmd halt/.test(h.created[0].log()) && Date.now() < deadline) await sleep(2);
    assert.match(h.created[0].log(), /\[fake\] cmd halt/);
    clock = T0 + 6000;
    const result = await pending;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'permission_denied');
    assert.equal(result.error.details.reason, 'capture-authorization-lost');
    assert.equal(result.error.details.warning, 'manual-intervention-required');
    assert.equal(result.after, 'unknown');
    assert.equal(result.restore, 'preserved');
    const log = h.created[0].log();
    assert.doesNotMatch(log, /\[fake\] cmd reg /, '宽清理授权不得读寄存器');
    assert.doesNotMatch(log, /\[fake\] cmd resume/, '宽清理授权不得恢复现场');
    const afterHalt = log.split(/\[fake\] cmd halt/).pop();
    assert.doesNotMatch(afterHalt, /\[fake\] cmd esp32s3\.cpu0 curstate/, '宽清理授权不得再发状态核对命令');
    await h.call('debug.session', { action: 'close', sessionId, generation });
    await h.debugTools.dispose();
  }
});

/* ───────────────────────── S8 + Standards 1 ───────────────────────── */

test('S8/Standards1: concurrent close shares one verified cleanup; bp/wp removed and verified before shutdown', async () => {
  const h = makeHarness();
  const { sessionId, generation } = await openSession(h);
  const bp = await h.call('debug.control', {
    action: 'breakpoint_set', sessionId, generation, requestId: 's8-bp',
    address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(bp.ok, true, JSON.stringify(bp));
  const wp = await h.call('debug.control', {
    action: 'watchpoint_set', sessionId, generation, requestId: 's8-wp',
    address: '0x3fc88000', length: 4, access: 'w',
  });
  assert.equal(wp.ok, true, JSON.stringify(wp));
  const adapter = h.created[0];
  const logStart = adapter.output().stderr.length;

  const [first, second] = await Promise.all([
    h.call('debug.session', { action: 'close', sessionId, generation }),
    h.call('debug.session', { action: 'close', sessionId, generation }),
  ]);
  for (const result of [first, second]) {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.closed, true);
    assert.equal(result.value.finalStateUnknown, false);
    assert.equal(result.value.cleanup.debugRegisterCleanup.ok, true, JSON.stringify(result.value.cleanup));
    assert.deepEqual(result.value.cleanup.debugRegisterCleanup.errors, []);
    assert.deepEqual(result.value.cleanup.breakpointsRemoved, [bp.value.handle]);
    assert.deepEqual(result.value.cleanup.watchpointsRemoved, [wp.value.handle]);
    assert.equal(result.value.cleanup.inFlightDrained, true);
  }
  assert.deepEqual(first.value.cleanup, second.value.cleanup, '并发两次 close 必须得到同一份已核验清理结论');
  const slice = adapter.output().stderr.slice(logStart);
  const rbpAt = slice.indexOf('[fake] cmd rbp');
  const rwpAt = slice.indexOf('[fake] cmd rwp');
  const listBpAt = slice.indexOf('[fake] cmd bp');
  const listWpAt = slice.indexOf('[fake] cmd wp');
  const shutdownAt = slice.indexOf('shutdown command invoked');
  assert.ok(rbpAt >= 0 && rwpAt >= 0, slice);
  assert.ok(listBpAt > rbpAt && listWpAt > rwpAt, '移除后读取列表核验');
  assert.ok(shutdownAt > Math.max(rbpAt, rwpAt, listBpAt, listWpAt), '清理核验完成之后才 shutdown');
  assert.equal(adapter.adapter.stats().processes, 0);
  await h.debugTools.dispose();
});

test('S8 close during in-flight capture cancels/awaits before cleanup and never reports capture complete', async () => {
  const h = makeHarness({ mode: 'hang-read' });
  const { sessionId, generation } = await openSession(h);
  const adapter = h.created[0];
  const capturePromise = h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 's8-inflight', maxPauseMs: 1200, include: includeRegs,
  });
  const started = Date.now();
  while (!/\[fake\] cmd reg pc/.test(adapter.output().stderr)) {
    if (Date.now() - started > 3000) throw new Error('timeout waiting in-flight capture');
    await sleep(10);
  }
  const closePromise = h.call('debug.session', { action: 'close', sessionId, generation });
  const duringClose = await h.call('debug.control', {
    action: 'breakpoint_set', sessionId, generation, requestId: 'while-closing',
    address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(duringClose.ok, false, JSON.stringify(duringClose));
  assert.equal(duringClose.error.code, 'stale_session');
  assert.equal(duringClose.error.details.reason, 'session-closing');
  assert.doesNotMatch(adapter.log(), /\[fake\] cmd bp 0x42000000/, '关闭入口即停止新命令');
  const close = await closePromise;
  const capture = await capturePromise;
  assert.equal(capture.ok, false, JSON.stringify(capture));
  assert.equal(capture.error.code, 'restore_failed');
  assert.notEqual(capture.capture, 'complete');
  assert.equal(capture.restore, 'unverified');
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.cleanup.inFlightDrained, true);
  assert.equal(close.value.cleanup.debugRegisterCleanup.ok, true);
  assert.equal(close.value.finalStateUnknown, true, '在途采集恢复未确认时 close 不得宣称已知');
  assert.doesNotMatch(adapter.output().stderr, /\[fake\] cmd resume/, '取消/断链后不盲 resume');
  await h.debugTools.dispose();
});

test('S8 dispose reuses business cleanup: removes/verifies bp/wp before shutdown', async () => {
  const h = makeHarness();
  const { sessionId, generation } = await openSession(h);
  const bp = await h.call('debug.control', {
    action: 'breakpoint_set', sessionId, generation, requestId: 'disp-bp',
    address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(bp.ok, true, JSON.stringify(bp));
  const wp = await h.call('debug.control', {
    action: 'watchpoint_set', sessionId, generation, requestId: 'disp-wp',
    address: '0x3fc88000', length: 4, access: 'w',
  });
  assert.equal(wp.ok, true, JSON.stringify(wp));
  const adapter = h.created[0];
  const logStart = adapter.output().stderr.length;
  const disposed = await h.debugTools.dispose();
  assert.equal(disposed.ok, true, JSON.stringify(disposed));
  assert.equal(disposed.sessions, 1);
  assert.equal(h.debugTools.stats().sessions, 0);
  const slice = adapter.output().stderr.slice(logStart);
  const rbpAt = slice.indexOf('[fake] cmd rbp');
  const rwpAt = slice.indexOf('[fake] cmd rwp');
  const shutdownAt = slice.indexOf('shutdown command invoked');
  assert.ok(rbpAt >= 0 && rwpAt >= 0, slice);
  assert.ok(shutdownAt > Math.max(rbpAt, rwpAt), 'dispose 不得绕过移除核验直接关闭进程');
  assert.equal(adapter.adapter.stats().processes, 0);
});

test('S8 remove failure: close/dispose report failure with repair reference, never success; still-listed likewise', async () => {
  for (const mode of ['remove-fail', 'remove-still-listed']) {
    const h = makeHarness({ mode });
    const { sessionId, generation } = await openSession(h);
    const bp = await h.call('debug.control', {
      action: 'breakpoint_set', sessionId, generation, requestId: `fail-bp-${mode}`,
      address: '0x42000000', length: 4, type: 'hw',
    });
    assert.equal(bp.ok, true, JSON.stringify(bp));
    const adapter = h.created[0];
    const logStart = adapter.output().stderr.length;
    const close = await h.call('debug.session', { action: 'close', sessionId, generation });
    assert.equal(close.ok, false, JSON.stringify(close));
    assert.equal(close.error.code, 'state_unknown');
    assert.equal(close.error.details.reason, 'debug-register-cleanup-failed');
    assert.equal(close.cleanup.debugRegisterCleanup.ok, false);
    assert.equal(close.cleanup.debugRegisterCleanup.errors.some((item) => item.kind === 'breakpoint' && item.handle === bp.value.handle), true);
    assert.equal(close.repair.pendingBreakpoints.some((item) => item.handle === bp.value.handle), true, '保留修复引用');
    assert.equal(close.finalStateUnknown, true);
    const slice = adapter.output().stderr.slice(logStart);
    assert.ok(slice.indexOf('shutdown command invoked') > slice.indexOf('[fake] cmd rbp'), '先尝试移除核验，再 shutdown');
    const repeated = await h.call('debug.session', { action: 'close', sessionId, generation });
    assert.equal(repeated.ok, false, '重复 close 不得把失败改写成成功');
    assert.equal(repeated.error.code, 'state_unknown');
    assert.equal(repeated.alreadyClosed, true);
    assert.equal(repeated.repair.pendingBreakpoints.some((item) => item.handle === bp.value.handle), true);
    await h.debugTools.dispose();
  }

  const disposeHarness = makeHarness({ mode: 'remove-fail' });
  const { sessionId, generation } = await openSession(disposeHarness);
  const bp = await disposeHarness.call('debug.control', {
    action: 'breakpoint_set', sessionId, generation, requestId: 'disp-fail-bp',
    address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(bp.ok, true, JSON.stringify(bp));
  const wp = await disposeHarness.call('debug.control', {
    action: 'watchpoint_set', sessionId, generation, requestId: 'disp-fail-wp',
    address: '0x3fc88000', length: 4, access: 'w',
  });
  assert.equal(wp.ok, true, JSON.stringify(wp));
  const disposed = await disposeHarness.debugTools.dispose();
  assert.equal(disposed.ok, false, JSON.stringify(disposed));
  assert.equal(disposed.failed, 1);
  const result = disposed.results[0];
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'state_unknown');
  assert.equal(result.repair.pendingBreakpoints.some((item) => item.handle === bp.value.handle), true);
  assert.equal(result.repair.pendingWatchpoints.some((item) => item.handle === wp.value.handle), true);
  assert.equal(disposeHarness.debugTools.stats().sessions, 0);
});

test('S8 repeated close after successful clean close is idempotent with same verified cleanup', async () => {
  const h = makeHarness();
  const { sessionId, generation } = await openSession(h);
  const close = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.value.cleanup.debugRegisterCleanup.ok, true);
  const again = await h.call('debug.session', { action: 'close', sessionId, generation });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.value.alreadyClosed, true);
  assert.equal(again.value.cleanup.debugRegisterCleanup.ok, true);
  await h.debugTools.dispose();
});
