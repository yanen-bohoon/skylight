/**
 * 明窗 Debug 五工具 整改 R3 离线回归（S2 拆分停止原因 + S6 未知台账保留）。
 *
 * 只用假 OpenOCD 进程 + 隔离 SKYLIGHT_HOME；不接真机、不跑真实 OpenOCD/COM19、
 * 不签发真实 grant、不启动生产 Host。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { actionHarness } from './action-harness.mjs';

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
const OPEN_ARGS = Object.freeze({
  action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3', requestId: 'open-r3',
});
const DEFAULT_GRANT = Object.freeze({
  id: 'g-r3-all', projectKey: PROJECT, deviceId: DEVICE,
  actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'], scope: 'device', issuedAt: T0, expiresAt: T0 + 24 * 60 * 60 * 1000,
});
const includeRegs = [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }];
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const tempDirs = [];
const adapters = new Set();

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'skylight-debug-r3-'));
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
      request(requestOptions) { requests += 1; return adapter.request(requestOptions); },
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

function makeHarness({
  home = null, mode = 'normal', now = () => T0, requestTimeoutMs = 500, adapterFactory = null,
} = {}) {
  const isolated = home ?? tempHome();
  const env = {
    SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: isolated, SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  const devices = createDeviceService({ now });
  const created = [];
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    env,
    now,
    grants: [DEFAULT_GRANT],
    elfs: null,
    enumerateProbes: defaultProbeEnumerator,
    requestTimeoutMs,
    closeTimeoutMs: 500,
    adapterFactory: adapterFactory ?? ((adapterOptions) => {
      const fake = fakeAdapter(mode, adapterOptions);
      created.push(fake);
      return fake.adapter;
    }),
  });
  const harness = actionHarness({ services: { devices, debugTools }, now });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const call = (action, params = {}, options = {}) => {
    const needGrant = params.grantRef === undefined && (
      (action === 'debug.session' && params.action === 'open')
      || action === 'debug.control'
      || action === 'debug.inspect'
      || (action === 'debug.trace' && params.action === 'start')
      || (action === 'debug.experiment' && params.action === 'start')
    );
    return harness.dispatcher.dispatchDebug(
      {
        action,
        params: { projectKey: PROJECT, ...needGrant ? { grantRef: DEFAULT_GRANT.id } : {}, ...withDevSessionId(params) },
        client: { kind: 'mcp', pid: 1 },
      },
      {
        token: options.token ?? token,
        ...options.operationId === undefined ? {} : { operationId: options.operationId },
        ...options.signal === undefined ? {} : { signal: options.signal },
      },
    );
  };
  return { debugTools, devices, created, home: isolated, call };
}

async function openSession(harness, extra = {}) {
  const opened = await harness.call('debug.session', { ...OPEN_ARGS, ...extra });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return {
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    runId: opened.value.session.runId,
  };
}

async function closeSession(harness, opened) {
  const closed = await harness.call('debug.session', {
    action: 'close', sessionId: opened.sessionId, generation: opened.generation,
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
}

function ledgerOf(home) {
  const file = join(home, 'debug-request-ledger.json');
  if (!existsSync(file)) return { v: 1, entries: [] };
  return JSON.parse(readFileSync(file, 'utf8'));
}

function ledgerRow(home, requestId) {
  return ledgerOf(home).entries.find((entry) => entry.requestId === requestId) ?? null;
}

/* ───────────────────────── S2：拆分/冲突/跨分块停止原因 ───────────────────────── */

const S2_CASES = [
  ['race-probe-default', 'external-default-single-line', 'breakpoint', 'external'],
  ['split-race-probe', 'split-external-default', 'breakpoint', 'external'],
  ['split-race-out-of-order', 'out-of-order-reason-line', 'breakpoint', 'external'],
  ['split-race-watchpoint', 'split-watchpoint-default', 'watchpoint', 'external'],
  ['split-race-fault', 'split-fault-default', 'fault', 'external'],
  ['split-race-reset', 'split-reset-default', 'reset', 'external'],
  ['split-race-conflict', 'conflicting-reasons', 'conflict', 'unconfirmed'],
  ['split-race-missing', 'missing-reason', 'unknown', 'unconfirmed'],
  ['split-race-chunked', 'chunked-lines', 'breakpoint', 'external'],
  ['split-race-stdout', 'stdout-stderr-split', 'breakpoint', 'external'],
];

for (const [mode, label, stopReason, ownership] of S2_CASES) {
  test(`R3 S2 ${label}: explicit external/default stop reason is not claimed; no reg/resume; preserved+warning`, async () => {
    const h = makeHarness({ mode });
    try {
      const opened = await openSession(h);
      const requestId = `r3-s2-${mode}`;
      const capture = await h.call('debug.control', {
        action: 'capture', sessionId: opened.sessionId, generation: opened.generation,
        requestId, include: includeRegs,
      });
      const log = h.created[0].log();
      assert.equal(capture.ok, false, JSON.stringify(capture));
      assert.equal(capture.error.code, 'state_unknown', JSON.stringify(capture));
      assert.equal(capture.error.details.reason, 'stop-ownership-unconfirmed');
      assert.equal(capture.error.details.stopReason, stopReason, JSON.stringify(capture.error.details));
      assert.equal(capture.ownership, ownership);
      assert.equal(capture.haltedByUs, false);
      assert.equal(capture.after, 'halted', '保留外部/未知停止现场');
      assert.equal(capture.restore, 'preserved');
      assert.equal(capture.captureStatus, 'not_started');
      assert.equal(capture.warning, 'stop-ownership-unconfirmed');
      assert.doesNotMatch(log, /\[fake\] cmd resume/, '外部/冲突/未知停止绝不能被本次操作 resume');
      assert.doesNotMatch(log, /\[fake\] cmd reg /, '归属未确认时不继续采集');
      const state = await h.call('debug.session', { action: 'state', sessionId: opened.sessionId, generation: opened.generation });
      assert.equal(state.ok, true, JSON.stringify(state));
      assert.equal(state.value.cores[0].state, 'halted', '保留现场');
      await closeSession(h, opened);
    } finally {
      await h.debugTools.dispose();
    }
  });
}

/* ───────────────────────── S6：未知台账保留与重启对账 ───────────────────────── */

test('R3 S6: restore_failed/after:unknown survives clean restart; same id reconciles before hardware; other ids still run', async () => {
  const home = tempHome();
  const h1 = makeHarness({ home, mode: 'hang-read', requestTimeoutMs: 300 });
  const opened1 = await openSession(h1);
  const params = {
    action: 'capture', sessionId: opened1.sessionId, generation: opened1.generation,
    requestId: 'r3-restore-failed', maxPauseMs: 800, include: includeRegs,
  };
  const first = await h1.call('debug.control', params);
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.equal(first.error.code, 'restore_failed', JSON.stringify(first));
  assert.equal(first.after, 'unknown');
  assert.equal(first.restore, 'unverified');
  const row = ledgerRow(home, 'r3-restore-failed');
  assert.ok(row !== null, JSON.stringify(ledgerOf(home)));
  assert.equal(row.state, 'unknown');
  assert.equal(row.outcome, 'restore_failed');
  assert.ok(typeof row.reference === 'string' && row.reference !== '', '保留可复查引用');
  assert.equal(row.restore, 'unverified');
  assert.equal(row.after, 'unknown');
  await h1.debugTools.dispose();

  const h2 = makeHarness({ home, mode: 'normal' });
  const opened2 = await openSession(h2);
  const adapter = h2.created[0];
  const before = adapter.count();
  const retried = await h2.call('debug.control', {
    ...params, sessionId: opened2.sessionId, generation: opened2.generation,
  });
  assert.equal(retried.ok, false, JSON.stringify(retried));
  assert.equal(retried.error.code, 'state_unknown');
  assert.equal(retried.error.details.reason, 'operation-reconciliation-required');
  assert.equal(retried.error.details.previousState, 'unknown');
  assert.equal(retried.error.details.outcome, 'restore_failed');
  assert.equal(adapter.count(), before, '重启后的未确认请求不得新增硬件请求');

  const conflict = await h2.call('debug.control', {
    ...params, sessionId: opened2.sessionId, generation: opened2.generation, maxPauseMs: 900,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'request_conflict', JSON.stringify(conflict));
  assert.equal(adapter.count(), before, '同号异参冲突同样不得触碰硬件');

  const other = await h2.call('debug.control', {
    action: 'capture', sessionId: opened2.sessionId, generation: opened2.generation,
    requestId: 'r3-after-unknown-other', include: includeRegs,
  });
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.ok(adapter.count() > before, '不同请求号不得被未知台账误拦');
  await closeSession(h2, opened2);
  await h2.debugTools.dispose();
});

for (const [mode, label] of [
  ['hang-read', 'read-timeout'],
  ['hang-resume', 'restore-timeout'],
  ['disconnect-on-read', 'disconnect'],
]) {
  test(`R3 S6 ${label}: unknown capture result retained and reconciled after restart without hardware`, async () => {
    const home = tempHome();
    const h1 = makeHarness({ home, mode, requestTimeoutMs: 300 });
    const opened1 = await openSession(h1);
    const params = {
      action: 'capture', sessionId: opened1.sessionId, generation: opened1.generation,
      requestId: `r3-s6-${mode}`, maxPauseMs: 800, include: includeRegs,
    };
    const first = await h1.call('debug.control', params);
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.error.code, 'restore_failed', JSON.stringify(first));
    const row = ledgerRow(home, `r3-s6-${mode}`);
    assert.ok(row !== null, JSON.stringify(ledgerOf(home)));
    assert.equal(row.state, 'unknown');
    assert.equal(row.outcome, 'restore_failed');
    await h1.debugTools.dispose();

    const h2 = makeHarness({ home, mode: 'normal' });
    const opened2 = await openSession(h2);
    const adapter = h2.created[0];
    const before = adapter.count();
    const retried = await h2.call('debug.control', {
      ...params, sessionId: opened2.sessionId, generation: opened2.generation,
    });
    assert.equal(retried.ok, false);
    assert.equal(retried.error.code, 'state_unknown');
    assert.equal(retried.error.details.reason, 'operation-reconciliation-required');
    assert.equal(adapter.count(), before);
    await closeSession(h2, opened2);
    await h2.debugTools.dispose();
  });
}

test('R3 S6 halt timeout is retained with unknown/partial marker and reconciled after restart', async () => {
  const home = tempHome();
  const h1 = makeHarness({ home, mode: 'hang-halt', requestTimeoutMs: 250 });
  const opened1 = await openSession(h1);
  const params = {
    action: 'halt', sessionId: opened1.sessionId, generation: opened1.generation,
    requestId: 'r3-halt-timeout', core: 0,
  };
  const first = await h1.call('debug.control', params);
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.equal(first.error.code, 'timeout', JSON.stringify(first));
  const row = ledgerRow(home, 'r3-halt-timeout');
  assert.ok(row !== null, JSON.stringify(ledgerOf(home)));
  assert.equal(row.state, 'unknown');
  assert.equal(row.outcome, 'timeout');
  await h1.debugTools.dispose();

  const h2 = makeHarness({ home, mode: 'normal' });
  const opened2 = await openSession(h2);
  const adapter = h2.created[0];
  const before = adapter.count();
  const retried = await h2.call('debug.control', {
    ...params, sessionId: opened2.sessionId, generation: opened2.generation,
  });
  assert.equal(retried.ok, false);
  assert.equal(retried.error.code, 'state_unknown');
  assert.equal(retried.error.details.reason, 'operation-reconciliation-required');
  assert.equal(retried.error.details.outcome, 'timeout');
  assert.equal(adapter.count(), before);
  await closeSession(h2, opened2);
  await h2.debugTools.dispose();
});

test('R3 S6 caller cancellation after halt is retained and reconciled after restart', async () => {
  const home = tempHome();
  const h1 = makeHarness({ home, mode: 'hang-read', requestTimeoutMs: 2000 });
  const opened1 = await openSession(h1);
  const controller = new AbortController();
  const pending = h1.call('debug.control', {
    action: 'capture', sessionId: opened1.sessionId, generation: opened1.generation,
    requestId: 'r3-cancel', maxPauseMs: 2000, include: includeRegs,
  }, { signal: controller.signal });
  const deadline = Date.now() + 4000;
  while (!/\[fake\] cmd reg pc/.test(h1.created[0]?.log() ?? '')) {
    if (Date.now() > deadline) throw new Error('timeout waiting in-flight capture');
    await sleep(10);
  }
  controller.abort();
  const first = await pending;
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.ok(['cancelled', 'restore_failed'].includes(first.error.code), JSON.stringify(first));
  const row = ledgerRow(home, 'r3-cancel');
  assert.ok(row !== null, JSON.stringify(ledgerOf(home)));
  assert.equal(row.state, 'unknown');
  await h1.debugTools.dispose();

  const h2 = makeHarness({ home, mode: 'normal' });
  const opened2 = await openSession(h2);
  const adapter = h2.created[0];
  const before = adapter.count();
  const retried = await h2.call('debug.control', {
    action: 'capture', sessionId: opened2.sessionId, generation: opened2.generation,
    requestId: 'r3-cancel', maxPauseMs: 2000, include: includeRegs,
  });
  assert.equal(retried.ok, false);
  assert.equal(retried.error.code, 'state_unknown');
  assert.equal(retried.error.details.reason, 'operation-reconciliation-required');
  assert.equal(adapter.count(), before);
  await closeSession(h2, opened2);
  await h2.debugTools.dispose();
});

test('R3 S6 adapter exception path is retained as unknown and reconciled after restart', async () => {
  const home = tempHome();
  const created = [];
  const adapterFactory = (adapterOptions) => {
    const fake = fakeAdapter('normal', adapterOptions);
    created.push(fake);
    return {
      request(requestOptions) {
        if (requestOptions?.method === 'capture') throw new Error('r3-adapter-threw');
        return fake.adapter.request(requestOptions);
      },
      close: () => fake.adapter.close(),
      stats: () => fake.adapter.stats(),
      output: () => fake.adapter.output(),
      diagnostics: () => fake.adapter.diagnostics(),
    };
  };
  const h1 = makeHarness({ home, adapterFactory });
  const opened1 = await openSession(h1);
  const params = {
    action: 'capture', sessionId: opened1.sessionId, generation: opened1.generation,
    requestId: 'r3-adapter-threw', include: includeRegs,
  };
  const first = await h1.call('debug.control', params);
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.equal(first.error.code, 'state_unknown', JSON.stringify(first));
  const row = ledgerRow(home, 'r3-adapter-threw');
  assert.ok(row !== null, JSON.stringify(ledgerOf(home)));
  assert.equal(row.state, 'unknown');
  assert.equal(row.outcome, 'exception');
  assert.equal(created[0].raw.output().stderr.includes('[fake] cmd resume'), false);
  await h1.debugTools.dispose();

  const h2 = makeHarness({ home, mode: 'normal' });
  const opened2 = await openSession(h2);
  const adapter = h2.created[0];
  const before = adapter.count();
  const retried = await h2.call('debug.control', {
    ...params, sessionId: opened2.sessionId, generation: opened2.generation,
  });
  assert.equal(retried.ok, false);
  assert.equal(retried.error.code, 'state_unknown');
  assert.equal(retried.error.details.reason, 'operation-reconciliation-required');
  assert.equal(retried.error.details.outcome, 'exception');
  assert.equal(adapter.count(), before);
  await closeSession(h2, opened2);
  await h2.debugTools.dispose();
});

test('R3 S6 ledger persist failure refuses before hardware and is not treated as registered', async () => {
  const home = tempHome();
  const h = makeHarness({ home, mode: 'normal' });
  const ledgerPath = join(home, 'debug-request-ledger.json');
  mkdirSync(ledgerPath);
  const refused = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'r3-ledger-write-fail' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, 'state_unknown');
  assert.equal(refused.error.details.reason, 'request-ledger-persist-failed');
  assert.equal(refused.error.details.isolated, true);
  assert.equal(refused.error.executed, false);
  assert.ok(typeof refused.error.details.persistError?.message === 'string');
  assert.equal(h.created.length, 0, '台账未持久化不得启动适配器/触碰硬件');
  assert.equal(h.debugTools.stats().ledgerEntries, 0, '未持久化不得当作已登记');
  assert.notEqual(h.debugTools.stats().ledgerPersistError, null);

  rmSync(ledgerPath, { recursive: true, force: true });
  const retried = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'r3-ledger-write-fail' });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  await h.debugTools.dispose();
});

test('R3 S6 deterministically completed requests are removed from the ledger and remain process-idempotent', async () => {
  const home = tempHome();
  const h = makeHarness({ home, mode: 'normal' });
  const opened = await openSession(h, { requestId: 'r3-clean-open' });
  const captureParams = {
    action: 'capture', sessionId: opened.sessionId, generation: opened.generation,
    requestId: 'r3-clean-cap', include: includeRegs,
  };
  const capture = await h.call('debug.control', captureParams);
  assert.equal(capture.ok, true, JSON.stringify(capture));
  assert.equal(ledgerRow(home, 'r3-clean-open'), null, '确定成功的 open 不留在不确定台账');
  assert.equal(ledgerRow(home, 'r3-clean-cap'), null, '确定成功的 capture 不留在不确定台账');
  assert.deepEqual(ledgerOf(home).entries, [], '无未决副作用时台账为空');

  const adapter = h.created[0];
  const before = adapter.count();
  const again = await h.call('debug.control', captureParams);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.value.snapshotId, capture.value.snapshotId, '同进程同号重试返回原结果');
  assert.equal(adapter.count(), before, '同进程同号重试不重复执行');
  await closeSession(h, opened);
  await h.debugTools.dispose();
  assert.deepEqual(ledgerOf(home).entries, [], 'dispose 不保留已确定完成的项');
});

test('R3 S6 corrupt ledger fails closed instead of treating unknown requests as absent', async () => {
  const home = tempHome();
  writeFileSync(join(home, 'debug-request-ledger.json'), '{not-json');
  const h = makeHarness({ home, mode: 'normal' });
  const opened = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'r3-corrupt-ledger' });
  assert.equal(opened.ok, false, JSON.stringify(opened));
  assert.equal(opened.error.code, 'state_unknown');
  assert.equal(opened.error.details.reason, 'request-ledger-unreadable');
  assert.equal(h.created.length, 0, '台账不可读时不得触碰硬件');
  assert.notEqual(h.debugTools.stats().ledgerLoadError, null);
  await h.debugTools.dispose();
});
