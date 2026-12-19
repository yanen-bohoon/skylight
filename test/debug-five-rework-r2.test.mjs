/**
 * 明窗 Debug 五工具 整改 R2 离线回归（S5/S6/S9/S10/S11/S12/S13）。
 *
 * 只用假 OpenOCD 进程 + 合成串口/数据/可控注入；不接真机、不跑真实 OpenOCD/COM19、
 * 不签发真实 grant、不启动生产 Host。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { DEBUG_LIMITS, DEBUG_ACTIONS } from '../host/debug-tools-contract.js';
import { summarizeExperiment, intervalsFromEvents } from '../host/debug-experiment-math.js';
import { TOOLS, TOOL_NAMES, toolArgumentProblem } from '../host/mcp-face.js';
import { actionHarness } from './action-harness.mjs';
import { createElement as h, findAll, flattenText } from './client-harness.mjs';
import { renderPaneDebugStatus } from '../client-src/ui/device-status.js';
import { translateZh } from '../client-src/lib/i18n.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const OPEN_ARGS = Object.freeze({
  action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3', requestId: 'open-r2',
});
const DEFAULT_GRANT = Object.freeze({
  id: 'g-r2-all', projectKey: PROJECT, deviceId: DEVICE,
  actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'], scope: 'device', issuedAt: T0, expiresAt: T0 + 24 * 60 * 60 * 1000,
});
const includeRegs = [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }];
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const tempDirs = [];
const adapters = new Set();
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'skylight-debug-r2-'));
  tempDirs.push(dir);
  return dir;
}
after(async () => {
  for (const adapter of adapters) await adapter.adapter.close().catch(() => {});
  for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});
const defaultProbeEnumerator = async () => [{
  probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
}];
function fakeAdapter(mode, options = {}) {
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
  adapters.add({ adapter });
  let requests = 0;
  return {
    adapter: {
      request(opts) { requests += 1; return adapter.request(opts); },
      close: () => adapter.close(),
      stats: () => adapter.stats(),
      output: () => adapter.output(),
      diagnostics: () => adapter.diagnostics(),
    },
    raw: adapter,
    count: () => requests,
    log: () => adapter.output().stderr,
  };
}
function makeHarness({ enabled = true, mode = 'normal', now = () => T0, grants = undefined, serial = null, audit = null, home = null, autoGrant = true, adapterFactory = null } = {}) {
  const isolated = home ?? tempHome();
  const env = {
    SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: isolated, SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  const devices = createDeviceService({ now });
  const created = [];
  const debugTools = createDebugToolService({
    enabled,
    devices,
    serial,
    audit,
    env,
    now,
    grants: grants === undefined ? [DEFAULT_GRANT] : grants,
    elfs: null,
    enumerateProbes: defaultProbeEnumerator,
    requestTimeoutMs: 500,
    closeTimeoutMs: 500,
    adapterFactory: adapterFactory ?? ((adapterOptions) => {
      const fake = fakeAdapter(mode, adapterOptions);
      created.push(fake);
      return fake.adapter;
    }),
  });
  const harness = actionHarness({ services: { devices, debugTools }, now });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const makeCall = (tok) => async (action, params = {}, options = {}) => {
    const needGrant = params.grantRef === undefined && (
      (action === 'debug.session' && params.action === 'open')
      || action === 'debug.control'
      || action === 'debug.inspect'
      || (action === 'debug.trace' && params.action === 'start')
      || (action === 'debug.experiment' && params.action === 'start')
    );
    return harness.dispatcher.dispatchDebug(
      { action, params: { projectKey: PROJECT, ...(needGrant && autoGrant ? { grantRef: DEFAULT_GRANT.id } : {}), ...params }, client: { kind: 'mcp', pid: 1 } },
      {
        token: options.token ?? tok,
        ...options.operationId === undefined ? {} : { operationId: options.operationId },
        ...options.signal === undefined ? {} : { signal: options.signal },
      },
    );
  };
  return {
    debugTools, devices, created, clients: harness.clients, dispatcher: harness.dispatcher,
    token, home: isolated, env, call: makeCall(token), rawCall: makeCall(token),
    callWithToken: makeCall, registerToken: () => harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token,
  };
}
function serialFake({ ids = ['serial-1'], unsubscribe = null, onSubscribe = null } = {}) {
  const listeners = new Map();
  return {
    listeners,
    serial: {
      listSessions: ({ scope }) => (scope.projectKey === PROJECT ? ids.map((id) => ({ id })) : []),
      subscribe: (id, listener, { scope }) => {
        assert.equal(scope.projectKey, PROJECT);
        listeners.set(id, listener);
        if (typeof onSubscribe === 'function') onSubscribe(id);
        return () => {
          if (typeof unsubscribe === 'function') unsubscribe(id);
          listeners.delete(id);
        };
      },
    },
  };
}
async function openSession(h, extra = {}) {
  const opened = await h.call('debug.session', { ...OPEN_ARGS, ...extra });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return {
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    runId: opened.value.session.runId,
    opened,
  };
}
async function planExperiment(h, sessionId, generation, extra = {}) {
  const plan = await h.call('debug.experiment', {
    action: 'plan', sessionId, generation,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX' },
    collect: [{ kind: 'event_interval_ms' }],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 2, timeoutMs: 30_000,
    ...extra,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  return plan.value;
}

/* ───────────────────────── S5 ───────────────────────── */

test('S5: trace exclusive-after cursor reads 1,2,3 with limit=1; empty read keeps position; repeat page same; two readers independent', async () => {
  const sf = serialFake();
  const h = makeHarness({ serial: sf.serial });
  const { sessionId, generation } = await openSession(h);
  const started = await h.call('debug.trace', {
    action: 'start', sessionId, generation, requestId: 's5-trace',
    source: 'serial_event', streamRef: 'serial-1', maxEvents: 32, durationMs: 60_000,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const traceId = started.value.traceId;
  const listener = sf.listeners.get('serial-1');
  // 空读：保持消费位置 0，不跳到 1。
  const empty = await h.call('debug.trace', { action: 'read', traceId, after: 0, limit: 1 });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.value.events, []);
  assert.equal(empty.value.nextCursor, 0, '空读保持已有消费位置');
  for (const seq of [1, 2, 3]) {
    listener({ type: 'data', lines: [{ text: `RX ${seq}`, hostTime: T0 + seq * 1000, seq }] });
  }
  const page1 = await h.call('debug.trace', { action: 'read', traceId, after: 0, limit: 1 });
  assert.deepEqual(page1.value.events.map((e) => e.seq), [1]);
  assert.equal(page1.value.nextCursor, 1, 'nextCursor 是最后已交付 seq（exclusive-after）');
  const page2 = await h.call('debug.trace', { action: 'read', traceId, after: page1.value.nextCursor, limit: 1 });
  assert.deepEqual(page2.value.events.map((e) => e.seq), [2], '回传 nextCursor 后不漏 seq2');
  assert.equal(page2.value.nextCursor, 2);
  const page3 = await h.call('debug.trace', { action: 'read', traceId, after: page2.value.nextCursor, limit: 1 });
  assert.deepEqual(page3.value.events.map((e) => e.seq), [3]);
  assert.equal(page3.value.nextCursor, 3);
  const repeat = await h.call('debug.trace', { action: 'read', traceId, after: 1, limit: 1 });
  assert.deepEqual(repeat.value.events.map((e) => e.seq), [2], '同一 after 重放同页，调用方按 seq 去重');
  // 两个独立读者各自游标。
  const readerA = await h.call('debug.trace', { action: 'read', traceId, after: 0, limit: 9 });
  const readerB = await h.call('debug.trace', { action: 'read', traceId, after: 2, limit: 9 });
  assert.deepEqual(readerA.value.events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(readerB.value.events.map((e) => e.seq), [3]);
  const status = await h.call('debug.trace', { action: 'status', traceId });
  assert.equal(status.value.nextCursor, 3, 'status 终止游标同样是最后 seq');
  assert.equal(status.note ?? status.value.cursorSemantics.includes('exclusive-after'), true);

  // 空读后新增首事件不能被跳过。
  const sf2 = serialFake();
  const h2 = makeHarness({ serial: sf2.serial });
  const opened2 = await openSession(h2);
  const started2 = await h2.call('debug.trace', {
    action: 'start', sessionId: opened2.sessionId, generation: opened2.generation,
    requestId: 's5-empty-then-event', source: 'serial_event', streamRef: 'serial-1', maxEvents: 16, durationMs: 60_000,
  });
  const empty2 = await h2.call('debug.trace', { action: 'read', traceId: started2.value.traceId, after: 0, limit: 4 });
  assert.equal(empty2.value.nextCursor, 0);
  sf2.listeners.get('serial-1')({ type: 'data', lines: [{ text: 'RX first', hostTime: T0 + 1, seq: 1 }] });
  const first = await h2.call('debug.trace', { action: 'read', traceId: started2.value.traceId, after: empty2.value.nextCursor, limit: 4 });
  assert.deepEqual(first.value.events.map((e) => e.seq), [1], '空读后新增首事件不漏');

  // 历史 2B JSON 反例：readB(nextCursor=2) 回传后 readC 首条 seq=3 漏 seq2；新语义下 after=1 得 2。
  const historical = JSON.parse(readFileSync('deliverables/evidence/debug-five/phase2b/run-final/s3-phase2b.json', 'utf8'));
  const readB = historical.steps.find((s) => s.name === 'trace-readB')?.value ?? historical.trace?.readB ?? null;
  const readC = historical.trace?.readC ?? null;
  assert.ok(readC !== null && Array.isArray(readC.events), '历史 2B JSON 仍包含双读者反例');
  assert.equal(readC.events[0].seq, 3, '历史证据暴露 1→3 反例');
  const fixed = await h.call('debug.trace', { action: 'read', traceId, after: 1, limit: 1 });
  assert.equal(fixed.value.events[0].seq, 2);
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h2.call('debug.session', { action: 'close', sessionId: opened2.sessionId, generation: opened2.generation });
  await h.debugTools.dispose();
  await h2.debugTools.dispose();
});

/* ───────────────────────── S6 ───────────────────────── */

test('S6: trace/experiment start retries return original operation; conflict on params; source/plan not re-executed', async () => {
  const sf = serialFake();
  const h = makeHarness({ serial: sf.serial });
  const { sessionId, generation } = await openSession(h);
  let subscribeCount = 0;
  sf.serial.subscribe = (id, listener, { scope }) => {
    subscribeCount += 1;
    sf.listeners.set(id, listener);
    return () => sf.listeners.delete(id);
  };
  const traceParams = {
    action: 'start', sessionId, generation, requestId: 's6-trace-retry',
    source: 'serial_event', streamRef: 'serial-1', maxEvents: 16, durationMs: 60_000,
  };
  const first = await h.call('debug.trace', traceParams);
  assert.equal(first.ok, true, JSON.stringify(first));
  const retry = await h.call('debug.trace', traceParams);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.value.traceId, first.value.traceId, '同号同参数返回原 trace');
  assert.equal(subscribeCount, 1, '重试不得再订阅/重复执行');
  const conflict = await h.call('debug.trace', { ...traceParams, maxEvents: 32 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'request_conflict');
  assert.equal(subscribeCount, 1);

  const plan = await planExperiment(h, sessionId, generation);
  let expSubscribeCount = 0;
  const originalSubscribe = sf.serial.subscribe;
  sf.serial.subscribe = (id, listener, opts) => {
    expSubscribeCount += 1;
    return originalSubscribe(id, listener, opts);
  };
  const startParams = { action: 'start', planId: plan.planId, sessionId, generation, requestId: 's6-exp-retry' };
  const expStart = await h.call('debug.experiment', startParams);
  assert.equal(expStart.ok, true, JSON.stringify(expStart));
  const expRetry = await h.call('debug.experiment', startParams);
  assert.equal(expRetry.ok, true, JSON.stringify(expRetry));
  assert.equal(expRetry.value.experimentId, expStart.value.experimentId, '同号同参数返回原 experiment');
  assert.equal(expSubscribeCount, 1, '实验 start 重试不得重复订阅');
  const expConflict = await h.call('debug.experiment', { ...startParams, planId: plan.planId, requestId: 's6-exp-retry' }, { operationId: undefined });
  // 不同参数同号：planId identical but digest same; use a second plan with same requestId to test conflict.
  void expConflict;
  const plan2 = await planExperiment(h, sessionId, generation, { repeat: 3 });
  const expDiff = await h.call('debug.experiment', { action: 'start', planId: plan2.planId, sessionId, generation, requestId: 's6-exp-retry' });
  assert.equal(expDiff.ok, false);
  assert.equal(expDiff.error.code, 'request_conflict');

  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

test('S6: idempotency cache isolated by trusted principal (two project tokens same requestId)', async () => {
  const sf = serialFake({ ids: ['serial-1', 'serial-2'] });
  const h = makeHarness({ serial: sf.serial });
  const { sessionId, generation } = await openSession(h);
  const tokenB = h.registerToken();
  const callB = h.callWithToken(tokenB);
  const paramsA = {
    action: 'start', sessionId, generation, requestId: 's6-shared-id',
    source: 'serial_event', streamRef: 'serial-1', maxEvents: 16, durationMs: 60_000,
  };
  const fromA = await h.call('debug.trace', paramsA);
  assert.equal(fromA.ok, true, JSON.stringify(fromA));
  const paramsB = { ...paramsA, streamRef: 'serial-2' };
  const fromB = await callB('debug.trace', paramsB);
  assert.equal(fromB.ok, true, JSON.stringify(fromB));
  assert.notEqual(fromB.value.traceId, fromA.value.traceId, '不同主体同 requestId 不可命中对方缓存');
  assert.equal(sf.listeners.size, 2, '两个主体各自建立自己的 trace');
  // 同主体同号不同参数冲突。
  const conflictA = await h.call('debug.trace', { ...paramsA, maxEvents: 32 });
  assert.equal(conflictA.ok, false);
  assert.equal(conflictA.error.code, 'request_conflict');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

test('S6: restart reconciliation marks in-flight ledger unknown and refuses auto-replay before hardware', async () => {
  const home = tempHome();
  const h1 = makeHarness({ home, mode: 'hang-read' });
  const opened1 = await openSession(h1);
  const controller = new AbortController();
  const pending = h1.call('debug.control', {
    action: 'capture', sessionId: opened1.sessionId, generation: opened1.generation,
    requestId: 's6-restart-cap', maxPauseMs: 1200, include: includeRegs,
  }, { signal: controller.signal });
  const deadline = Date.now() + 4000;
  while (!/cmd reg pc/.test(h1.created[0]?.log() ?? '')) {
    if (Date.now() > deadline) throw new Error('timeout waiting in-flight capture');
    await sleep(10);
  }
  // 先确认台账记录了在途项，再模拟新进程/新服务实例。
  const ledgerFile = join(home, 'debug-request-ledger.json');
  const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'));
  assert.ok(ledger.entries.some((entry) => entry.requestId === 's6-restart-cap' && entry.state === 'running'));
  // A live owner excludes a second instance. Restore the crash image only
  // after shutdown, so the restarted service reads the original running row.
  controller.abort();
  const firstResult = await pending;
  assert.equal(firstResult.ok, false);
  await h1.call('debug.session', { action: 'close', sessionId: opened1.sessionId, generation: opened1.generation });
  await h1.debugTools.dispose();
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  const h2 = makeHarness({ home, mode: 'normal' });
  const opened2 = await openSession(h2);
  const adapter2 = h2.created[0];
  const before = adapter2.count();
  const retried = await h2.call('debug.control', {
    action: 'capture', sessionId: opened2.sessionId, generation: opened2.generation,
    requestId: 's6-restart-cap', maxPauseMs: 1200, include: includeRegs,
  });
  assert.equal(retried.ok, false, JSON.stringify(retried));
  assert.equal(retried.error.code, 'state_unknown');
  assert.equal(retried.error.details.reason, 'operation-reconciliation-required');
  assert.equal(adapter2.count(), before, '重启后的未确认请求不得自动重放/触碰硬件');
  await h2.call('debug.session', { action: 'close', sessionId: opened2.sessionId, generation: opened2.generation });
  await h2.debugTools.dispose();
});

/* ───────────────────────── S9 ───────────────────────── */

test('S9: final-event gap with onGap fail -> failed/gap_failed/audit failed (never completed+gap_failed+success); passed=valid-abnormal', async () => {
  const auditRows = [];
  const audit = { recordBestEffort(row) { auditRows.push(row); return row; } };
  const sf = serialFake();
  const h = makeHarness({ serial: sf.serial, audit });
  const { sessionId, generation } = await openSession(h);
  const plan = await planExperiment(h, sessionId, generation, { onGap: 'fail', repeat: 2 });
  const started = await h.call('debug.experiment', { action: 'start', planId: plan.planId, sessionId, generation, requestId: 's9-gap-fail' });
  assert.equal(started.ok, true, JSON.stringify(started));
  const listener = sf.listeners.get('serial-1');
  listener({ type: 'data', lines: [
    { text: 'RX', hostTime: T0, seq: 1 },
    { text: 'RX', hostTime: T0 + 1000, seq: 2 },
    { text: 'RX', hostTime: T0 + 2000, seq: 4 },
  ] });
  const status = await h.call('debug.experiment', { action: 'status', planId: plan.planId });
  assert.equal(status.value.state, 'failed', '最后一条触发缺口先判 onGap，不再报 completed');
  const result = await h.call('debug.experiment', { action: 'result', planId: plan.planId });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.result.state, 'failed');
  assert.equal(result.value.result.reason, 'gap_failed');
  assert.equal(result.value.result.verdict, 'gap_failed');
  assert.equal(result.value.result.pass, false);
  assert.equal(result.value.result.counts.valid, 1);
  assert.equal(result.value.result.counts.invalid, 1);
  assert.equal(result.value.result.counts.abnormal, 0);
  assert.equal(result.value.result.counts.passed, 1, 'passed = valid - abnormal');
  const auditRow = auditRows.filter((row) => row.action === 'debug.experiment' && row.details?.reason === 'experiment-failed').at(-1);
  assert.ok(auditRow !== undefined, JSON.stringify(auditRows.slice(-5)));
  assert.notEqual(auditRow.outcome, 'succeeded', '缺口失败不得记审计成功');
  assert.equal(auditRow.code, 'state_unknown');
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();

  const math = summarizeExperiment({
    events: [0, 1000, 2000, 4500, 5500, 6500].map((hostTime, i) => ({ hostTime, seq: i + 1 })),
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
  });
  assert.equal(math.validCount, 5);
  assert.equal(math.abnormalCount, 1);
  assert.equal(math.passedCount, 4);
  assert.equal(math.pass, false);
});

test('S9: monotonic clock preferred; wall rollback marked invalid (never clamped to 0); clock label matches', async () => {
  const rollback = intervalsFromEvents([
    { hostTime: 1000, seq: 1 },
    { hostTime: 500, seq: 2 },
  ]);
  assert.equal(rollback[0].valid, false);
  assert.equal(rollback[0].deltaMs, null, '墙钟回拨不得夹成 0');
  assert.equal(rollback[0].invalidReason, 'clock-rollback');
  const mono = summarizeExperiment({
    events: [0, 1000, 2000, 4500, 5500, 6500].map((hostMonotonic, i) => ({
      hostTime: 9_999_999_999, hostMonotonic, seq: i + 1,
    })),
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
  });
  assert.equal(mono.clock, 'host-monotonic');
  assert.equal(mono.meanMs, 1300);
  assert.equal(mono.abnormal[0].index, 3);
  const wall = summarizeExperiment({
    events: [{ hostTime: 5, seq: 1 }, { hostTime: 4, seq: 2 }],
    compare: { op: 'gt', threshold: 1 }, onGap: 'fail',
  });
  assert.equal(wall.clock, 'host-observed');
  assert.equal(wall.invalid[0].invalidReason, 'clock-rollback');

  const sf = serialFake();
  const h = makeHarness({ serial: sf.serial });
  const { sessionId, generation } = await openSession(h);
  const plan = await planExperiment(h, sessionId, generation, { repeat: 2 });
  const started = await h.call('debug.experiment', { action: 'start', planId: plan.planId, sessionId, generation, requestId: 's9-mono-exp' });
  assert.equal(started.ok, true, JSON.stringify(started));
  const listener = sf.listeners.get('serial-1');
  for (const [i, hostMonotonic] of [0, 1000, 2000].entries()) {
    listener({ type: 'data', lines: [{ text: 'RX', hostTime: 123, hostMonotonic, seq: i + 1 }] });
  }
  const result = await h.call('debug.experiment', { action: 'result', planId: plan.planId });
  assert.equal(result.value.result.clock, 'host-monotonic');
  assert.equal(result.value.result.stats.meanMs, 1000);
  assert.ok(result.value.result.events.every((event) => event.clock === 'host-monotonic'));
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

test('S9: late events after terminal update counts without rewriting samples; timeout/cancel retain samples', async () => {
  const sf = serialFake();
  const h = makeHarness({ serial: sf.serial });
  const { sessionId, generation } = await openSession(h);
  const plan = await planExperiment(h, sessionId, generation, { repeat: 2 });
  const started = await h.call('debug.experiment', { action: 'start', planId: plan.planId, sessionId, generation, requestId: 's9-late-exp' });
  const listener = sf.listeners.get('serial-1');
  // 同帧：3 条必需事件 + 1 条迟到 + 1 条重复迟到。
  listener({ type: 'data', lines: [
    { text: 'RX', hostTime: T0, seq: 1 },
    { text: 'RX', hostTime: T0 + 1000, seq: 2 },
    { text: 'RX', hostTime: T0 + 2000, seq: 3 },
    { text: 'RX', hostTime: T0 + 3000, seq: 4 },
    { text: 'RX', hostTime: T0 + 4000, seq: 4 },
  ] });
  const result = await h.call('debug.experiment', { action: 'result', planId: plan.planId });
  assert.equal(result.value.result.state, 'completed');
  assert.equal(result.value.result.counts.events, 3, '迟到事件不增添样本');
  assert.equal(result.value.result.counts.valid, 2);
  assert.equal(result.value.result.counts.lateEvents, 2, '迟到事件计数同步到已发布结果');
  assert.equal(result.value.result.counts.lateDuplicates, 1);
  assert.equal(result.value.result.lateAudit.windowMs, DEBUG_LIMITS.experimentLateAuditWindowMs);
  assert.equal(result.value.result.lateAudit.received, 2);
  assert.equal(result.value.result.lateAudit.countedInResult, true);

  // 取消：保留已有样本，释放订阅，不再开下一轮。
  const sfCancel = serialFake();
  const hCancel = makeHarness({ serial: sfCancel.serial });
  const openedCancel = await openSession(hCancel);
  const planCancel = await planExperiment(hCancel, openedCancel.sessionId, openedCancel.generation, { repeat: 5 });
  await hCancel.call('debug.experiment', { action: 'start', planId: planCancel.planId, sessionId: openedCancel.sessionId, generation: openedCancel.generation, requestId: 's9-cancel' });
  sfCancel.listeners.get('serial-1')({ type: 'data', lines: [{ text: 'RX', hostTime: T0, seq: 1 }, { text: 'RX', hostTime: T0 + 500, seq: 2 }] });
  const cancelled = await hCancel.call('debug.experiment', { action: 'cancel', planId: planCancel.planId });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(cancelled.value.state, 'cancelled');
  assert.equal(cancelled.value.noNextRound, true);
  assert.equal(cancelled.value.terminal, true);
  assert.equal(cancelled.value.cleaning, false);
  assert.equal(sfCancel.listeners.has('serial-1'), false);
  assert.equal(cancelled.value.result.counts.events, 2);
  assert.equal(cancelled.value.result.counts.valid, 1);

  // 超时：保留已有样本，state timed_out。
  const sfTimeout = serialFake();
  const hTimeout = makeHarness({ serial: sfTimeout.serial });
  const openedTimeout = await openSession(hTimeout);
  const planTimeout = await planExperiment(hTimeout, openedTimeout.sessionId, openedTimeout.generation, { repeat: 5, timeoutMs: 1000 });
  await hTimeout.call('debug.experiment', { action: 'start', planId: planTimeout.planId, sessionId: openedTimeout.sessionId, generation: openedTimeout.generation, requestId: 's9-timeout' });
  sfTimeout.listeners.get('serial-1')({ type: 'data', lines: [{ text: 'RX', hostTime: T0, seq: 1 }, { text: 'RX', hostTime: T0 + 500, seq: 2 }] });
  await sleep(1100);
  const timed = await hTimeout.call('debug.experiment', { action: 'result', planId: planTimeout.planId });
  assert.equal(timed.value.result.state, 'timed_out');
  assert.equal(timed.value.result.samplesRetainedOnTimeout, 2);
  assert.equal(timed.value.result.counts.valid, 1);

  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
  await hCancel.call('debug.session', { action: 'close', sessionId: openedCancel.sessionId, generation: openedCancel.generation });
  await hCancel.debugTools.dispose();
  await hTimeout.call('debug.session', { action: 'close', sessionId: openedTimeout.sessionId, generation: openedTimeout.generation });
  await hTimeout.debugTools.dispose();
});

test('S9: unsubscribe failure keeps cleaning/cleanup error and audit failure (trace and experiment)', async () => {
  const auditRows = [];
  const audit = { recordBestEffort(row) { auditRows.push(row); return row; } };
  const sf = serialFake({ unsubscribe: () => { throw new Error('unsub-boom'); } });
  const h = makeHarness({ serial: sf.serial, audit });
  const { sessionId, generation } = await openSession(h);
  const plan = await planExperiment(h, sessionId, generation, { repeat: 1 });
  const started = await h.call('debug.experiment', { action: 'start', planId: plan.planId, sessionId, generation, requestId: 's9-release-fail' });
  assert.equal(started.ok, true, JSON.stringify(started));
  sf.listeners.get('serial-1')({ type: 'data', lines: [{ text: 'RX', hostTime: T0, seq: 1 }, { text: 'RX', hostTime: T0 + 500, seq: 2 }] });
  const result = await h.call('debug.experiment', { action: 'result', planId: plan.planId });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.result.state, 'completed');
  assert.equal(result.value.result.cleaning, true, '释放失败保留 cleaning');
  assert.equal(result.value.result.cleanup.ok, false);
  assert.match(result.value.result.cleanupError, /unsub-boom/);
  assert.equal(result.value.result.cleanup.retained, true);
  const status = await h.call('debug.experiment', { action: 'status', planId: plan.planId });
  assert.equal(status.value.cleaning, true);
  assert.match(status.value.cleanupError, /unsub-boom/);
  const failedAudit = auditRows.filter((row) => row.action === 'debug.experiment' && row.details?.reason === 'experiment-cleanup-failed').at(-1);
  assert.ok(failedAudit !== undefined);
  assert.equal(failedAudit.outcome, 'failed');
  assert.equal(failedAudit.code, 'state_unknown');

  // trace stop 释放失败同样保留清理错误。
  const sfTrace = serialFake({ unsubscribe: () => { throw new Error('trace-unsub-boom'); } });
  const hTrace = makeHarness({ serial: sfTrace.serial });
  const openedTrace = await openSession(hTrace);
  const traceStart = await hTrace.call('debug.trace', {
    action: 'start', sessionId: openedTrace.sessionId, generation: openedTrace.generation, requestId: 's9-trace-fail',
    source: 'serial_event', streamRef: 'serial-1', maxEvents: 16, durationMs: 60_000,
  });
  assert.equal(traceStart.ok, true);
  const stopped = await hTrace.call('debug.trace', { action: 'stop', traceId: traceStart.value.traceId });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.cleaning, true);
  assert.equal(stopped.value.cleanup.ok, false);
  assert.match(stopped.value.cleanup.unsubscribeError, /trace-unsub-boom/);
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
  await hTrace.call('debug.session', { action: 'close', sessionId: openedTrace.sessionId, generation: openedTrace.generation });
  await hTrace.debugTools.dispose();
});

/* ───────────────────────── S10 ───────────────────────── */

test('S10: maxTracesPerSession=2 rejects third active trace; different streams; stop frees slot', async () => {
  const sf = serialFake({ ids: ['serial-1', 'serial-2', 'serial-3'] });
  const h = makeHarness({ serial: sf.serial });
  const { sessionId, generation } = await openSession(h);
  const startOn = (streamRef, requestId) => h.call('debug.trace', {
    action: 'start', sessionId, generation, requestId, source: 'serial_event', streamRef,
    maxEvents: 16, durationMs: 60_000,
  });
  const one = await startOn('serial-1', 's10-t1');
  const two = await startOn('serial-2', 's10-t2');
  assert.equal(one.ok && two.ok, true);
  const three = await startOn('serial-3', 's10-t3');
  assert.equal(three.ok, false, JSON.stringify(three));
  assert.equal(three.error.code, 'busy');
  assert.equal(three.error.details.reason, 'trace-limit');
  assert.equal(three.error.details.limit, DEBUG_LIMITS.maxTracesPerSession);
  let stats = h.debugTools.stats();
  assert.equal(stats.traces, 2);
  assert.equal(stats.activeTimers, 2);
  assert.equal(sf.listeners.size, 2);
  const stopped = await h.call('debug.trace', { action: 'stop', traceId: one.value.traceId });
  assert.equal(stopped.ok, true);
  const four = await startOn('serial-3', 's10-t4');
  assert.equal(four.ok, true, JSON.stringify(four));
  stats = h.debugTools.stats();
  assert.equal(stats.traces, 2);
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

test('S10: retained history TTL expiry -> expired; thousands start/stop and plan expire capped by bytes/counts; dispose clears', async () => {
  let clock = T0;
  const sf = serialFake();
  const h = makeHarness({ serial: sf.serial, now: () => clock });
  const { sessionId, generation } = await openSession(h);
  const started = await h.call('debug.trace', {
    action: 'start', sessionId, generation, requestId: 's10-ttl', source: 'serial_event', streamRef: 'serial-1',
    maxEvents: 16, durationMs: 60_000,
  });
  assert.equal(started.ok, true);
  sf.listeners.get('serial-1')({ type: 'data', lines: [{ text: 'RX', hostTime: T0, seq: 1 }] });
  await h.call('debug.trace', { action: 'stop', traceId: started.value.traceId });
  const inTtl = await h.call('debug.trace', { action: 'read', traceId: started.value.traceId, after: 0, limit: 4 });
  assert.equal(inTtl.ok, true, '保留期内可读');
  assert.equal(inTtl.value.events.length, 1);

  // 连续数千次 start/stop：历史条数与字节封顶，活动定时器/订阅归零。
  const sfLoop = serialFake();
  const hLoop = makeHarness({ serial: sfLoop.serial, now: () => T0 });
  const loopOpen = await openSession(hLoop);
  for (let i = 0; i < 2000; i += 1) {
    const t = await hLoop.call('debug.trace', {
      action: 'start', sessionId: loopOpen.sessionId, generation: loopOpen.generation,
      requestId: `s10-loop-${i}`, source: 'serial_event', streamRef: 'serial-1', maxEvents: 4, durationMs: 60_000,
    });
    assert.equal(t.ok, true, `trace start ${i}: ${JSON.stringify(t)}`);
    sfLoop.listeners.get('serial-1')?.({ type: 'data', lines: [{ text: `RX ${i}`, hostTime: T0 + i, seq: i + 1 }] });
    const stop = await hLoop.call('debug.trace', { action: 'stop', traceId: t.value.traceId });
    assert.equal(stop.ok, true);
  }
  let loopStats = hLoop.debugTools.stats();
  assert.ok(loopStats.totalTraces <= DEBUG_LIMITS.maxRetainedTraces, JSON.stringify(loopStats));
  assert.ok(loopStats.historyBytes <= DEBUG_LIMITS.maxHistoryBytes, JSON.stringify(loopStats));
  assert.equal(loopStats.traces, 0);
  assert.equal(loopStats.activeTimers, 0);
  assert.equal(sfLoop.listeners.size, 0);

  // 连续 plan/expire 同样封顶；过期后 start 仍明确 expired。
  for (let i = 0; i < 300; i += 1) {
    clock = T0 + i * 10_000;
    const plan = await h.call('debug.experiment', {
      action: 'plan', sessionId, generation,
      trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX' },
      collect: [{ kind: 'event_interval_ms' }],
      compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
      repeat: 1, timeoutMs: 1000,
    });
    assert.equal(plan.ok, true, JSON.stringify(plan));
    clock += DEBUG_LIMITS.planTtlMs + 1;
    const expired = await h.call('debug.experiment', { action: 'start', planId: plan.value.planId, sessionId, generation, requestId: `s10-plan-start-${i}` });
    assert.equal(expired.ok, false);
    assert.equal(expired.error.code, 'expired');
  }
  const planStats = h.debugTools.stats();
  assert.ok(planStats.plans <= DEBUG_LIMITS.maxRetainedPlans, JSON.stringify(planStats));
  assert.ok(planStats.historyBytes <= DEBUG_LIMITS.maxHistoryBytes, JSON.stringify(planStats));
  // 超过 TTL 的 trace 淘汰后读为 expired。
  clock = T0 + DEBUG_LIMITS.traceRetentionMs + 1;
  const afterTtl = await h.call('debug.trace', { action: 'read', traceId: started.value.traceId, after: 0, limit: 4 });
  assert.equal(afterTtl.ok, false);
  assert.equal(afterTtl.error.code, 'expired');
  const ttlStats = h.debugTools.stats();
  assert.equal(ttlStats.totalTraces, 0);

  await hLoop.call('debug.session', { action: 'close', sessionId: loopOpen.sessionId, generation: loopOpen.generation });
  await hLoop.debugTools.dispose();
  const disposedStats = hLoop.debugTools.stats();
  assert.equal(disposedStats.totalTraces, 0);
  assert.equal(disposedStats.plans, 0);
  assert.equal(disposedStats.totalExperiments, 0);
  assert.equal(disposedStats.historyBytes, 0);
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

/* ───────────────────────── S11 ───────────────────────── */

test('S11: feedback returns structured op/snapshot/evidence + real observedAt; stale/expired separate from view.stale', async () => {
  let clock = T0;
  const h = makeHarness({ now: () => clock });
  const { sessionId, generation } = await openSession(h);
  const capture = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 's11-cap', include: includeRegs,
  }, { operationId: 'op-r2-capture' });
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.equal(capture.value.operationId, 'op-r2-capture');
  const state1 = await h.call('debug.session', { action: 'state', sessionId, generation });
  void state1;
  const feedback1 = h.debugTools.feedbackFor({ projectKey: PROJECT, deviceId: DEVICE, now: clock });
  assert.equal(feedback1.operationId, 'op-r2-capture');
  assert.equal(feedback1.snapshotId, capture.value.snapshotId);
  assert.equal(feedback1.observedAt, capture.value.observedAt, '窗口/反馈与 MCP 同一真实 observedAt');
  assert.equal(feedback1.hostTime, capture.value.observedAt);
  assert.equal(feedback1.result.restore, 'resumed');
  assert.equal(feedback1.result.coreState, 'running');
  assert.equal(feedback1.result.snapshotId, capture.value.snapshotId);
  assert.equal(feedback1.evidenceRef.kind, 'snapshot');
  assert.equal(feedback1.evidenceRef.snapshotId, capture.value.snapshotId);
  assert.equal(feedback1.expired, false);

  // 查询时间前进但未过期：observedAt/hostTime 不重新取 now；超过 5s 标 stale 而 observedAt 不变。
  clock = T0 + 200;
  const feedback2 = h.debugTools.feedbackFor({ projectKey: PROJECT, deviceId: DEVICE, now: clock });
  assert.equal(feedback2.observedAt, feedback1.observedAt, '旧结果查询不重取 now');
  assert.equal(feedback2.hostTime, feedback1.hostTime);
  assert.equal(feedback2.stale, false);
  clock = T0 + 10_000;
  const feedback3 = h.debugTools.feedbackFor({ projectKey: PROJECT, deviceId: DEVICE, now: clock });
  assert.equal(feedback3.stale, true);
  assert.equal(feedback3.observedAt, feedback1.observedAt);
  assert.equal(feedback3.expired, false, 'stale 标注不等于证据过期');

  // 快照 TTL 过期：按快照存储裁决 expired/snapshotState，不借 view.stale。
  clock = T0 + DEBUG_LIMITS.snapshotTtlMs + 1;
  const feedbackExpired = h.debugTools.feedbackFor({ projectKey: PROJECT, deviceId: DEVICE, now: clock });
  assert.equal(feedbackExpired.expired, true);
  assert.equal(feedbackExpired.snapshotState, 'expired');
  assert.equal(feedbackExpired.expiredReason, 'snapshot-expired');
  assert.equal(feedbackExpired.evidenceRef.expired, true);
  assert.equal(feedbackExpired.observedAt, feedback1.observedAt);

  // 历史与当前：再做一次操作后反馈更新操作号，旧 snapshot 仍可按 id 读。
  clock = T0 + 100;
  const halt = await h.call('debug.control', {
    action: 'halt', sessionId, generation, requestId: 's11-halt',
  }, { operationId: 'op-r2-halt' });
  assert.equal(halt.ok, true, JSON.stringify(halt));
  const feedbackHalt = h.debugTools.feedbackFor({ projectKey: PROJECT, deviceId: DEVICE, now: clock });
  assert.equal(feedbackHalt.operationId, 'op-r2-halt');
  assert.equal(feedbackHalt.snapshotId, null);
  const oldSnapshot = await h.call('debug.inspect', { action: 'read', snapshotId: capture.value.snapshotId, items: [{ kind: 'registers', names: ['pc'] }] });
  assert.equal(oldSnapshot.ok, true, JSON.stringify(oldSnapshot));
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

test('S11: UI renders operation id separately, full observedAt, expired/stale tags, expandable full result and evidence ref', () => {
  const longText = '[dbg] op=op-long-0123456789 · action=debug.control.capture · phase=succeeded · core=running · restore=resumed · session=dbg-1 · source=real · extra-detail-for-expansion';
  const observedAt = T0 + 1234;
  const feedback = {
    text: longText,
    fullText: `${longText} FULL-EXPANDED-BODY`,
    hostTime: observedAt,
    observedAt,
    source: 'debug',
    sessionId: 'dbg-1',
    operationId: 'op-long-0123456789',
    action: 'debug.control.capture',
    phase: 'succeeded',
    coreState: 'running',
    restore: 'resumed',
    snapshotId: 'snap-9',
    snapshotState: 'expired',
    expired: true,
    expiredReason: 'snapshot-expired',
    stale: true,
    staleReason: 'observed-older-than-5s',
    captureStatus: 'complete',
    evidenceRef: { kind: 'snapshot', snapshotId: 'snap-9', sessionId: 'dbg-1', expired: true, reason: 'snapshot-expired' },
    result: {
      operationId: 'op-long-0123456789', action: 'debug.control.capture', phase: 'succeeded',
      coreState: 'running', restore: 'resumed', snapshotId: 'snap-9', snapshotState: 'expired',
      expired: true, expiredReason: 'snapshot-expired', observedAt, hostTime: observedAt,
      stale: true, staleReason: 'observed-older-than-5s', captureStatus: 'complete',
      source: 'real', simulated: false,
    },
  };
  // A7 选择器随信息搬迁到所属 pane：`[data-sh-device-summary]` 现在是单会话细节块。
  const { chip, hint } = renderPaneDebugStatus(h, {
    sessionId: 's1', deviceId: DEVICE, active: true, kind: null,
    feedback, evidenceRef: feedback.evidenceRef, stale: true, expired: true,
  }, { t: translateZh });
  assert.ok(chip, '调试反馈必须渲染到所属会话的细节块');
  assert.equal(hint, null, '成功 capture 只保留标题行「调试中」，不额外占行');
  const tree = chip;
  const text = flattenText(tree);
  const opNode = findAll(tree, (node) => node?.props?.['data-sh-device-operation-id'] === 'op-long-0123456789');
  assert.ok(opNode.length >= 1, 'operation id 独立渲染，不被 52ch 截断隐藏');
  const observedNode = findAll(tree, (node) => node?.props?.['data-sh-device-feedback-observed-at'] === String(observedAt));
  assert.ok(observedNode.length >= 1, '显示真实 observedAt');
  const expiredNode = findAll(tree, (node) => node?.props?.['data-sh-device-feedback-expired'] === 'true');
  assert.ok(expiredNode.length >= 1, '过期按反馈/快照裁决显示，不依赖 view.stale');
  assert.ok(text.includes('snapshotId=snap-9') || text.includes('快照：snap-9'), '显示 snapshotId');
  assert.ok(text.includes('snapshot · snapshotId=snap-9'), '显示 evidenceRef');
  const details = findAll(tree, (node) => node?.props?.['data-sh-device-feedback-details'] === 'true');
  assert.equal(details.length, 1, '可展开详情（原生 details：键盘/点击可展开）');
  assert.equal(details[0].type, 'details');
  assert.equal(details[0].props['data-sh-device-summary'], 'true');
  assert.equal(details[0].props['data-dsh-debug-session'], 's1');
  const summary = findAll(details[0], (node) => node?.type === 'summary');
  assert.ok(summary.length >= 1);
  const full = findAll(details[0], (node) => node?.props?.['data-sh-device-feedback-full'] === 'true');
  assert.equal(full.length, 1);
  const fullText = flattenText(details[0]);
  assert.ok(fullText.includes('FULL-EXPANDED-BODY'), '展开包含长摘要全文');
  for (const needle of ['operationId=op-long-0123456789', 'snapshotId=snap-9', 'expired=true', 'stale=true', 'observedAt=' + observedAt, 'core=running', 'restore=resumed', 'source=real', 'evidenceRef=']) {
    assert.ok(fullText.includes(needle), `完整结果缺 ${needle}`);
  }
  // 反馈本身未过期/stale 时不能冒充证据过期/失效。
  const freshFeedback = {
    text: 'sensor ok', hostTime: T0 + 1, observedAt: T0 + 1, source: 'debug', sessionId: 'dbg-1',
    operationId: 'op-fresh', stale: false, expired: false,
    evidenceRef: { kind: 'operation', operationId: 'op-fresh', sessionId: 'dbg-1', observedAt: T0 + 1 },
  };
  const plain = renderPaneDebugStatus(h, {
    sessionId: 's1', active: true, kind: null, feedback: freshFeedback,
    evidenceRef: freshFeedback.evidenceRef, stale: false, expired: false,
  }, { t: translateZh });
  assert.equal(findAll(plain.chip, (node) => node?.props?.['data-sh-device-feedback-expired'] === 'true').length, 0);
  assert.equal(findAll(plain.chip, (node) => node?.props?.['data-sh-device-feedback-stale'] === 'true').length, 0);
  const plainFeedbackNodes = findAll(plain.chip, (node) => node?.props?.['data-sh-device-feedback-source'] !== undefined);
  assert.ok(plainFeedbackNodes.length >= 1);
});

/* ───────────────────────── S12 ───────────────────────── */

test('S12: nested schemas discoverable/validated before resources; 12KB guard; capabilities list shapes', async () => {
  const bytes = Buffer.byteLength(JSON.stringify(TOOLS));
  assert.ok(bytes <= 12288, `TOOLS ${bytes} > 12288`);
  const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
  const inspectItems = byName.get('debug_inspect').inputSchema.properties.items;
  assert.equal(inspectItems.type, 'array');
  assert.equal(inspectItems.maxItems, 32);
  assert.equal(inspectItems.items.required[0], 'kind');
  for (const key of ['kind', 'core', 'names', 'address', 'length', 'depth', 'name', 'frame']) {
    assert.ok(Object.hasOwn(inspectItems.items.properties, key), `items missing ${key}`);
  }
  assert.deepEqual(inspectItems.items.properties.kind.enum, ['registers', 'memory', 'stack', 'fault', 'variable', 'tasks']);
  assert.deepEqual(inspectItems.items.properties.core.enum, [0, 1]);
  assert.equal(inspectItems.items.properties.names.minItems, 1);
  assert.equal(inspectItems.items.properties.names.maxItems, 16);
  assert.equal(inspectItems.items.properties.length.minimum, 1);
  assert.equal(inspectItems.items.properties.length.maximum, 256);
  const include = byName.get('debug_control').inputSchema.properties.include;
  assert.equal(include.maxItems, 24);
  assert.ok(include.items.required.includes('kind'));
  const filter = byName.get('debug_trace').inputSchema.properties.filter;
  assert.deepEqual(filter.required, ['contains']);
  assert.equal(filter.properties.contains.maxLength, 128);
  const trigger = byName.get('debug_experiment').inputSchema.properties.trigger;
  assert.deepEqual(trigger.required, ['source', 'streamRef', 'contains']);
  assert.deepEqual(trigger.properties.source.enum, ['serial_event']);
  assert.equal(trigger.properties.gapThresholdMs.maximum, 600000);
  const collect = byName.get('debug_experiment').inputSchema.properties.collect;
  assert.deepEqual(collect.items.properties.kind.enum, ['event_interval_ms', 'capture', 'snapshot']);
  assert.ok(collect.items.required.includes('kind'));
  const compare = byName.get('debug_experiment').inputSchema.properties.compare;
  assert.deepEqual(compare.required, ['metric', 'op', 'threshold']);
  assert.deepEqual(compare.properties.op.enum, ['gt', 'gte', 'lt', 'lte', 'eq']);
  assert.equal(byName.get('debug_experiment').description.includes('generation:1'), true);
  assert.equal(byName.get('debug_experiment').description.includes('contains'), true);

  // 按示例构造五工具合法参数与边界参数。
  const validArgs = {
    debug_session: [
      { project: PROJECT, action: 'probes' },
      { project: PROJECT, action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3', requestId: 'q1' },
    ],
    debug_inspect: [
      { project: PROJECT, action: 'read', snapshotId: 'snap-1', items: [{ kind: 'registers', core: 0, names: ['pc', 'ps', 'a1'] }] },
      { project: PROJECT, action: 'read', snapshotId: 'snap-1', items: [{ kind: 'memory', address: '0x3fc88000', length: 256 }, { kind: 'stack', depth: 16 }, { kind: 'variable', name: 'x', frame: 16 }] },
    ],
    debug_control: [
      { project: PROJECT, action: 'plan', sessionId: 'dbg-1', generation: 1 },
      { project: PROJECT, action: 'capture', sessionId: 'dbg-1', generation: 1, requestId: 'q7', core: 0, include: [{ kind: 'registers', names: ['pc'] }, { kind: 'stack', depth: 8 }], maxPauseMs: 5000, maxItems: 32, maxBytes: 4096 },
      { project: PROJECT, action: 'breakpoint_set', sessionId: 'dbg-1', generation: 1, requestId: 'q8', address: '0x42000000', length: 4, type: 'hw' },
    ],
    debug_trace: [
      { project: PROJECT, action: 'start', sessionId: 'dbg-1', generation: 1, requestId: 'q9', source: 'serial_event', streamRef: 's1', filter: { contains: 'RX' }, durationMs: 600000, maxEvents: 4096 },
      { project: PROJECT, action: 'read', traceId: 'trace-1', after: 0, limit: 512 },
    ],
    debug_experiment: [
      { project: PROJECT, action: 'plan', sessionId: 'dbg-1', generation: 1, trigger: { source: 'serial_event', streamRef: 's1', contains: 'RX ready', gapThresholdMs: 1000 }, collect: [{ kind: 'event_interval_ms' }], compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 }, repeat: 100, timeoutMs: 600000, onGap: 'fail' },
      { project: PROJECT, action: 'start', planId: 'plan-1', sessionId: 'dbg-1', generation: 1, requestId: 'q10' },
    ],
  };
  for (const [name, cases] of Object.entries(validArgs)) {
    const tool = byName.get(name);
    for (const args of cases) {
      assert.equal(toolArgumentProblem(tool, args), null, `${name} valid rejected: ${JSON.stringify(args)} => ${toolArgumentProblem(tool, args)}`);
    }
  }
  const invalidCases = [
    ['debug_inspect', { project: PROJECT, action: 'read', items: [{ kind: 'bogus' }] }],
    ['debug_inspect', { project: PROJECT, action: 'read', items: [{ names: ['pc'] }] }],
    ['debug_inspect', { project: PROJECT, action: 'read', items: [{ kind: 'registers', names: [] }] }],
    ['debug_inspect', { project: PROJECT, action: 'read', items: [{ kind: 'registers', core: 2, names: ['pc'] }] }],
    ['debug_inspect', { project: PROJECT, action: 'read', items: [{ kind: 'memory', address: '0x3fc88000', length: 999 }] }],
    ['debug_inspect', { project: PROJECT, action: 'read', items: [{ kind: 'variable', frame: -1 }] }],
    ['debug_control', { project: PROJECT, action: 'capture', include: [{ kind: 'memory', length: 999, address: '0x3fc88000' }] }],
    ['debug_control', { project: PROJECT, action: 'capture', include: [{}] }],
    ['debug_control', { project: PROJECT, action: 'capture', maxBytes: 2 }],
    ['debug_control', { project: PROJECT, action: 'capture', core: 9 }],
    ['debug_trace', { project: PROJECT, action: 'start', filter: { contains: '' } }],
    ['debug_trace', { project: PROJECT, action: 'start', filter: {} }],
    ['debug_trace', { project: PROJECT, action: 'start', maxEvents: 3 }],
    ['debug_trace', { project: PROJECT, action: 'start', durationMs: 999 }],
    ['debug_trace', { project: PROJECT, action: 'read', after: -1 }],
    ['debug_experiment', { project: PROJECT, action: 'plan', trigger: { source: 'serial_event', streamRef: 's1' } }],
    ['debug_experiment', { project: PROJECT, action: 'plan', trigger: { source: 'rtt', streamRef: 's1', contains: 'RX' } }],
    ['debug_experiment', { project: PROJECT, action: 'plan', collect: [] }],
    ['debug_experiment', { project: PROJECT, action: 'plan', collect: [{ kind: 'script' }] }],
    ['debug_experiment', { project: PROJECT, action: 'plan', compare: { metric: 'event_interval_ms', op: 'ne', threshold: 1 } }],
    ['debug_experiment', { project: PROJECT, action: 'plan', repeat: 0 }],
    ['debug_experiment', { project: PROJECT, action: 'plan', timeoutMs: 999 }],
  ];
  for (const [name, args] of invalidCases) {
    const problem = toolArgumentProblem(byName.get(name), args);
    assert.notEqual(problem, null, `${name} invalid accepted: ${JSON.stringify(args)}`);
  }

  // 工具层在资源/主机动作之前拒绝：/mcp 路径只走 toolArgumentProblem。
  const sf = serialFake();
  const h = makeHarness({ serial: sf.serial });
  const { sessionId, generation } = await openSession(h);
  const capability = await h.call('debug.session', { action: 'capabilities', sessionId, generation });
  assert.equal(capability.ok, true, JSON.stringify(capability));
  assert.deepEqual(capability.value.parameters.trigger.required, ['source', 'streamRef', 'contains']);
  assert.deepEqual(capability.value.parameters.compare.properties.op.enum, ['gt', 'gte', 'lt', 'lte', 'eq']);
  assert.deepEqual(capability.value.parameters.items.properties.kind.enum, ['registers', 'memory', 'stack', 'fault', 'variable', 'tasks']);
  await h.call('debug.session', { action: 'close', sessionId, generation });
  await h.debugTools.dispose();
});

/* ───────────────────────── S13 ───────────────────────── */

test('S13: offline resource evidence includes offline close+owned bp/wp cleanup; real hardware 60s remains unverified', () => {
  assert.equal(existsSync('scripts/debug-five/resources-r2.mjs'), true, '资源采样模板脚本存在');
  assert.equal(existsSync('scripts/debug-five/run-r2-window.mjs'), true, '真实 Electron 窗口证据脚本存在');
  const reportPath = 'deliverables/U-调试专项-五工具-整改R2.md';
  const resourcePath = 'deliverables/evidence/debug-five/rework-r2/resources.json';
  const report = readFileSync(reportPath, 'utf8');
  const resource = JSON.parse(readFileSync(resourcePath, 'utf8'));
  assert.ok(report.includes('未验') && report.includes('离线'));
  const states = new Set((resource.samples ?? []).map((row) => row.state));
  for (const state of ['disabled', 'idle', 'trace', 'experiment', 'close+60s']) {
    assert.ok(states.has(state), `resource template missing state ${state}`);
  }
  for (const row of resource.samples ?? []) {
    assert.equal(typeof row.hostTree?.workingSetBytes, 'number', `${row.state} missing tree RSS`);
    assert.equal(typeof row.hostTree?.processes, 'number');
    assert.ok(row.service && typeof row.service.listeners === 'number');
    assert.ok(row.service && typeof row.service.subscriptions === 'number');
    assert.ok(row.service && row.service.buffers !== null && typeof row.service.buffers === 'object'
      && typeof row.service.buffers.total === 'number');
    assert.ok(row.service && typeof row.service.loss === 'object');
  }
  assert.equal(resource.realHardwareClose60s.status, 'unverified');
  assert.equal(resource.closeOwnedBreakpoints.offlineEvidence, 'rework-r1 tests + rework-r2');
});
