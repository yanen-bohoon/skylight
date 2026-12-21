/**
 * v1.3 item 130：明窗 Debug 只读观测界面（过程记录 + 只读现场）的离线回归。
 *
 * 只消费 Host 已有只读反馈（devices.state.recent.feedback），不调用任何 debug.*；
 * 缺数据的现场（源码/变量/寄存器位域/复验明细）如实显示缺口，不造假。
 * 隔离测试用真 debugTools + 假 OpenOCD 子进程验证：窗口读通道不能创建调试会话，
 * 授权 Agent 仍可发起并让窗口观察。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createElement as h, findAll, flattenText } from './client-harness.mjs';
import {
  PANE_DEBUG_RECORD_LIMIT,
  PaneDebugStatusModel,
  paneDebugRecordKeyOf,
  paneDebugRecordOf,
  paneDebugStopStateOf,
} from '../client-src/model/device-status-model.js';
import { renderPaneDebugRecords, renderPaneDebugStatus } from '../client-src/ui/device-status.js';
import { translateZh } from '../client-src/lib/i18n.js';
import { RESET_EVENT_NAME } from '../host/protocol.js';
import { createPreloadKernel } from '../shell/preload-kernel.mjs';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { actionHarness } from './action-harness.mjs';

const T0 = 1_760_000_000_000;
const ROOT = new URL('..', import.meta.url);
const read = (file) => readFileSync(new URL(file, ROOT), 'utf8');
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeout = 3000, step = 10 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`waitFor: 等待超时（${timeout}ms）`);
    await tick(step);
  }
}

/* ───────────────────────── 夹具 ───────────────────────── */

const TX_DEVICE = Object.freeze({
  deviceId: 'dev-tx',
  projectKey: 'dsh-io-workbench',
  alias: 'LoRa 发送板',
  binding: 'confirmed',
  control: { allowed: true, code: null, reason: null },
  endpoints: [{
    kind: 'serial',
    locator: 'COM18',
    binding: 'confirmed',
    present: true,
    deviceId: 'dev-tx',
    bindingEvidence: [{ kind: 'pnp', value: 'PNP-TX' }, { kind: 'session-port', value: 'COM18' }],
  }],
  candidates: [],
  history: [],
  axes: {
    interface: { value: 'online', source: 'fixture', observedAt: T0, ttlMs: 30_000, validUntil: T0 + 30_000, unavailableReason: null, lastObservation: null },
    probe: { value: 'available', source: 'fixture', observedAt: T0, ttlMs: 30_000, validUntil: T0 + 30_000, unavailableReason: null, lastObservation: null },
    target: { value: 'reachable', source: 'fixture', observedAt: T0, ttlMs: 30_000, validUntil: T0 + 30_000, unavailableReason: null, lastObservation: null },
    cpu: { value: 'running', source: 'fixture', observedAt: T0, ttlMs: 30_000, validUntil: T0 + 30_000, unavailableReason: null, lastObservation: null },
    firmware: { value: 'unknown', source: 'fixture', observedAt: T0, ttlMs: 30_000, validUntil: T0 + 30_000, unavailableReason: null, lastObservation: null },
    occupancy: { value: 'idle', source: 'fixture', observedAt: T0, ttlMs: 30_000, validUntil: T0 + 30_000, unavailableReason: null, lastObservation: null },
  },
  capturedAt: T0,
});

const S1 = Object.freeze({ id: 's1', transport: 'serial', terminal: false, path: 'COM18', stableId: 'PNP-TX' });

const captureFeedback = (overrides = {}) => {
  const observedAt = overrides.observedAt ?? T0 + 1000;
  const base = {
    text: '[dbg] op=op-cap-01 · action=debug.control.capture · phase=succeeded · core=running · restore=resumed · session=dbg-1 · source=real',
    hostTime: observedAt,
    observedAt,
    source: 'debug',
    sessionId: 'dbg-1',
    operationId: 'op-cap-01',
    action: 'debug.control.capture',
    phase: 'succeeded',
    coreState: 'running',
    restore: 'resumed',
    snapshotId: 'snap-01',
    snapshotState: 'available',
    snapshotExpiresAt: observedAt + 600_000,
    expired: false,
    expiredReason: null,
    stale: false,
    staleReason: null,
    captureStatus: 'complete',
    before: 'running',
    after: 'running',
    stopId: 'stop-01',
    error: null,
    warning: null,
    evidenceRef: {
      kind: 'snapshot',
      snapshotId: 'snap-01',
      sessionId: 'dbg-1',
      operationId: 'op-cap-01',
      capturedAt: observedAt,
      observedAt,
      expiresAt: observedAt + 600_000,
      expired: false,
    },
    result: {
      operationId: 'op-cap-01',
      action: 'debug.control.capture',
      phase: 'succeeded',
      coreState: 'running',
      restore: 'resumed',
      snapshotId: 'snap-01',
      snapshotState: 'available',
      expired: false,
      observedAt,
      hostTime: observedAt,
      stale: false,
      captureStatus: 'complete',
      before: 'running',
      after: 'running',
      stopId: 'stop-01',
      source: 'real',
      simulated: false,
      sessionId: 'dbg-1',
      generation: 1,
      runId: 'run-1',
    },
  };
  const merged = { ...base, ...overrides };
  if (overrides.result === undefined) {
    merged.result = { ...base.result, ...overrides };
  }
  return merged;
};

const closeFeedback = (overrides = {}) => {
  const observedAt = overrides.observedAt ?? T0 + 5000;
  const base = {
    text: '[dbg] op=op-close-01 · action=debug.session.close · phase=succeeded · core=running · restore=resumed · session=dbg-1 · source=real',
    hostTime: observedAt,
    observedAt,
    source: 'debug',
    sessionId: 'dbg-1',
    operationId: 'op-close-01',
    action: 'debug.session.close',
    phase: 'succeeded',
    coreState: 'running',
    restore: 'resumed',
    snapshotId: null,
    snapshotState: 'none',
    expired: false,
    stale: false,
    captureStatus: null,
    before: null,
    after: null,
    stopId: null,
    error: null,
    warning: null,
    evidenceRef: { kind: 'operation', operationId: 'op-close-01', sessionId: 'dbg-1', observedAt },
    result: {
      operationId: 'op-close-01',
      action: 'debug.session.close',
      phase: 'succeeded',
      coreState: 'running',
      restore: 'resumed',
      snapshotId: null,
      snapshotState: 'none',
      expired: false,
      observedAt,
      hostTime: observedAt,
      stale: false,
      source: 'real',
      simulated: false,
      sessionId: 'dbg-1',
      generation: 1,
      runId: 'run-1',
    },
    ...overrides,
  };
  const merged = { ...base, ...overrides };
  if (overrides.result === undefined) merged.result = { ...base.result, ...overrides };
  return merged;
};

/** v1.3 B1 的窗口侧快照摘要夹具（形状与 host/debug-tool-service.js 的 snapshotExcerpt 同口径）。 */
const snapshotExcerptFixture = (snapshotId = 'snap-01', overrides = {}) => ({
  available: true,
  snapshotId,
  capturedAt: T0 + 1000,
  expiresAt: T0 + 601_000,
  captureStatus: 'complete',
  completeness: 'complete',
  consistency: { capturedWhileHalted: true, dmaOrOtherCoreMayWrite: true },
  runId: 'run-1',
  staleRun: false,
  stopId: 'stop-01',
  source: {
    captured: true,
    pc: '0x42015a2b',
    pcRegister: 'pc',
    symbol: { name: 'app_main', address: '0x42015a00', offset: 0x2b, size: 0x100, type: 'FUNC', containsPc: true },
    symbolStatus: 'ok',
    elf: { ref: 'receiver', sha256: 'ab'.repeat(32), match: { verified: false } },
    line: { available: false, reason: 'no-line-table', note: 'fixture' },
    context: null,
  },
  variables: {
    captured: true,
    total: 1,
    truncated: false,
    reason: null,
    items: [{ status: 'ok', name: 'rx_count', frame: 0, address: '0x3fcdb1a0', size: 4, value: '0x2a', symbolMatch: null }],
  },
  tasks: { captured: false, total: 0, reason: 'not-requested', items: [] },
  registers: {
    captured: true,
    total: 2,
    truncated: false,
    reason: null,
    items: [{ name: 'pc', value: '0x42015a2b' }, { name: 'ps', value: '0x00060920' }],
  },
  memory: [{ address: '0x3fcdb1a0', length: 4, capturedBytes: 4, bytes: ['0x2a', '0x00', '0x00', '0x00'], truncated: false }],
  stack: null,
  stop: { stopId: 'stop-01', matched: true, reason: 'capture', at: T0 + 1000, source: 'capture-precheck' },
  missing: [],
  missingTotal: 0,
  budgetExhausted: false,
  elapsedMs: 12,
  limits: {},
  ...overrides,
});

function paneRpc(getFeedback, getOperations = () => null) {
  const calls = [];
  const rpc = async (action, params) => {
    calls.push({ action, params });
    if (action === 'devices.list') return { ok: true, value: { devices: [TX_DEVICE] } };
    if (action === 'devices.state') {
      const feedback = getFeedback();
      const operations = getOperations();
      return {
        ok: true,
        value: {
          deviceId: params.deviceId,
          recent: feedback === null && operations === null
            ? null
            : {
              feedback,
              evidenceRef: feedback?.evidenceRef ?? null,
              capturedAt: T0,
              ...operations === null ? {} : {
                debugOperations: { operations, truncated: false, limit: 16 },
              },
            },
        },
      };
    }
    return { ok: false, error: { code: 'x', message: action } };
  };
  return { rpc, calls };
}

/* ───────────────────────── 模型：记录合并/阅读键/零调试调用 ───────────────────────── */

test('v1.3 记录模型：重复采样合并、按 operationId 更新、关闭后仍保留旧记录且只读', async () => {
  let current = captureFeedback({ operationId: 'op-1', phase: 'waiting', snapshotId: null, snapshotState: 'none', evidenceRef: { kind: 'operation', operationId: 'op-1', sessionId: 'dbg-1', observedAt: T0 + 1000 } });
  let operations = null;
  const { rpc, calls } = paneRpc(() => current, () => operations);
  const model = new PaneDebugStatusModel({
    rpc,
    getSessions: () => [S1],
    now: () => T0,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  await model.refresh();
  assert.deepEqual(model.getSnapshot().bySession.s1.records.map((record) => record.key), ['op:op-1']);
  assert.equal(model.getSnapshot().bySession.s1.active, true);
  assert.equal(model.getSnapshot().bySession.s1.records[0].phase, 'waiting');

  // 重复采样（同一 operationId/阶段）合并为一条，不重复追加。
  await model.refresh();
  assert.equal(model.getSnapshot().bySession.s1.records.length, 1, '重复采样合并');

  // 同一 operationId 的后续阶段更新到同一条记录。
  current = captureFeedback({ operationId: 'op-1', observedAt: T0 + 2000 });
  await model.refresh();
  const updated = model.getSnapshot().bySession.s1.records;
  assert.equal(updated.length, 1, '同一操作阶段推进不新增重复记录');
  assert.equal(updated[0].phase, 'succeeded');
  assert.equal(updated[0].feedback.snapshotId, 'snap-01');

  // 新操作追加；重复轮询不新增。
  current = closeFeedback({ observedAt: T0 + 5000 });
  await model.refresh();
  const afterClose = model.getSnapshot().bySession.s1;
  assert.deepEqual(afterClose.records.map((record) => record.key), ['op:op-1', 'op:op-close-01']);
  assert.equal(afterClose.active, false, 'close 后不再显示「调试中」');
  assert.equal(afterClose.feedback, null);
  assert.equal(afterClose.records[1].stop.state, 'cleanup-complete');
  await model.refresh();
  assert.equal(model.getSnapshot().bySession.s1.records.length, 2, '关闭后的重复读取仍合并');

  // Host 不再返回反馈（如历史缓存清理）时，窗口侧已观测记录仍保留。
  current = null;
  await model.refresh({ force: true });
  assert.equal(model.getSnapshot().bySession.s1.records.length, 2, '旧现场仍可回看');

  // N1/B1：Host 有界操作列表把轮询间完成的旧 capture 补进记录，并带上现场摘要。
  operations = [captureFeedback({
    operationId: 'op-old-cap-01',
    observedAt: T0 + 1500,
    snapshotExcerpt: snapshotExcerptFixture('snap-old-01'),
  })];
  await model.refresh({ force: true });
  const withOld = model.getSnapshot().bySession.s1.records.find((record) => record.operationId === 'op-old-cap-01');
  assert.ok(withOld, '有界操作列表补回遗漏的操作');
  assert.equal(withOld.snapshotExcerpt.available, true, '旧操作携带快照摘要');
  assert.equal(withOld.snapshotExcerpt.registers.items.find((item) => item.name === 'pc').value, '0x42015a2b');
  assert.equal(withOld.snapshotExcerpt.variables.items[0].value, '0x2a');
  // 同一操作再次投影（不带摘要）不会擦掉窗口已缓存的现场。
  operations = [captureFeedback({ operationId: 'op-old-cap-01', observedAt: T0 + 1500, snapshotExcerpt: null })];
  await model.refresh({ force: true });
  const kept = model.getSnapshot().bySession.s1.records.find((record) => record.operationId === 'op-old-cap-01');
  assert.equal(kept.snapshotExcerpt.available, true, '摘要缺失时保留已观测现场');

  // P1（专家复审返工）：首读为空、设备目录签名恒定；两次刷新之间独立完成一整轮 TX
  // （open → capture → 复验 → close），连续两轮，全程不 force、不点击、不重挂载。
  const naturalOpen = (n) => captureFeedback({
    operationId: `op-nat-open-${n}`,
    observedAt: T0 + 10_000 + n * 1000,
    action: 'debug.session.open',
    phase: 'waiting',
    snapshotId: null,
    snapshotState: 'none',
    evidenceRef: { kind: 'operation', operationId: `op-nat-open-${n}`, sessionId: 'dbg-1', observedAt: T0 + 10_000 + n * 1000 },
  });
  const naturalCapture = (n) => captureFeedback({
    operationId: `op-nat-cap-${n}`,
    observedAt: T0 + 10_300 + n * 1000,
    snapshotId: `snap-nat-${n}`,
    snapshotExcerpt: snapshotExcerptFixture(`snap-nat-${n}`),
    evidenceRef: { kind: 'snapshot', snapshotId: `snap-nat-${n}`, sessionId: 'dbg-1', operationId: `op-nat-cap-${n}`, observedAt: T0 + 10_300 + n * 1000, expiresAt: T0 + 610_300, expired: false },
  });
  const naturalExperiment = (n) => captureFeedback({
    operationId: `op-nat-exp-${n}`,
    observedAt: T0 + 10_600 + n * 1000,
    action: 'debug.experiment',
    phase: 'completed',
    snapshotId: null,
    snapshotState: 'none',
    experimentExcerpt: { available: true, experimentId: `experiment-nat-${n}`, state: 'completed', verdict: 'pass', pass: true },
    evidenceRef: { kind: 'operation', operationId: `op-nat-exp-${n}`, sessionId: 'dbg-1', observedAt: T0 + 10_600 + n * 1000 },
  });
  const naturalClose = (n) => closeFeedback({
    operationId: `op-nat-close-${n}`,
    observedAt: T0 + 10_900 + n * 1000,
  });
  const expiredOperations = (list) => list.map((operation) => (
    operation.snapshotId === null ? operation : {
      ...operation,
      snapshotState: 'expired',
      expired: true,
      expiredReason: 'snapshot-expired',
      snapshotExcerpt: { available: false, snapshotId: operation.snapshotId, state: 'expired', reason: 'snapshot-expired' },
    }
  ));
  const roundOne = [naturalOpen(1), naturalCapture(1), naturalExperiment(1), naturalClose(1)];
  const roundTwo = [naturalOpen(2), naturalCapture(2), naturalExperiment(2), naturalClose(2)];
  const naturalCalls = [];
  let hostRecent = null;
  let clock = T0;
  let tick;
  const naturalModel = new PaneDebugStatusModel({
    rpc: async (action) => {
      naturalCalls.push({ action });
      if (action === 'devices.list') return { ok: true, value: { devices: [TX_DEVICE] } };
      return { ok: true, value: { deviceId: 'dev-tx', recent: hostRecent } };
    },
    getSessions: () => [S1],
    now: () => clock,
    setInterval: (callback) => {
      assert.equal(tick, undefined, '只有一个发现定时器');
      tick = callback;
      return { unref() {} };
    },
    clearInterval: () => {},
  });
  const beat = async (history) => {
    const before = naturalCalls.length;
    if (history === null) {
      naturalModel.start();
    } else {
      const feedback = history.at(-1);
      const operations = history.slice(-16).reverse();
      hostRecent = {
        feedback, evidenceRef: feedback.evidenceRef, capturedAt: clock,
        debugOperations: { operations, total: history.length, truncated: history.length > 16, limit: 16 },
      };
      tick();
    }
    await new Promise((resolve) => setImmediate(resolve));
    const actions = naturalCalls.slice(before).map((call) => call.action);
    for (const action of actions) {
      assert.ok(action === 'devices.list' || action === 'devices.state', `意外调用 ${action}`);
    }
    assert.deepEqual(actions, ['devices.list', 'devices.state']);
    return naturalModel.getSnapshot().bySession.s1;
  };
  assert.equal((await beat(null)).records.length, 0, '首读为空');
  const first = await beat(roundOne);
  assert.deepEqual(first.records.map((record) => record.operationId),
    ['op-nat-open-1', 'op-nat-cap-1', 'op-nat-exp-1', 'op-nat-close-1']);
  assert.equal(first.active, false);
  assert.equal(first.records[3].stop.state, 'cleanup-complete');
  assert.equal((await beat(roundOne)).records.length, 4, '重复轮询按 operationId 去重');
  const two = [...roundOne, ...roundTwo];
  const stopping = await beat([...two.slice(0, -1), { ...naturalClose(2), phase: 'closing' }]);
  assert.equal(stopping.records.at(-1).stop.state, 'stopping');
  const done = await beat(two);
  assert.equal(done.records.length, 8);
  assert.equal(done.records.at(-1).stop.state, 'cleanup-complete');
  const captureOne = done.records.find((record) => record.operationId === 'op-nat-cap-1');
  assert.equal(captureOne.snapshotExcerpt.available, true);
  assert.equal(captureOne.snapshotExcerpt.registers.items.find((item) => item.name === 'pc').value, '0x42015a2b');
  const beforeReading = naturalCalls.length;
  naturalModel.toggleReadingRecord('s1', captureOne.key, true);
  assert.equal(naturalCalls.length, beforeReading);
  const twenty = [...two, ...[3, 4, 5].flatMap((n) =>
    [naturalOpen(n), naturalCapture(n), naturalExperiment(n), naturalClose(n)])];
  const full = await beat(twenty.slice(0, 17));
  assert.deepEqual([full.operationsTotal, full.operationsReturned, full.operationsTruncated], [17, 16, true]);
  assert.deepEqual([full.records.length, full.recordsTotal, full.recordsTruncated], [17, 17, false]);
  const render = (view) => renderPaneDebugRecords(h, view, { t: translateZh });
  assert.equal(findAll(render(full), (node) => node?.props?.['data-dsh-debug-records-truncated'] === 'true').length, 0);
  const live = await beat(twenty);
  assert.equal(live.records.length, 20);
  assert.equal(live.recordsTruncated, false);
  assert.equal(live.readingKey, captureOne.key);
  const liveScene = findAll(render(live), (node) => node?.props?.['data-dsh-debug-scene-operation-id'] === 'op-nat-cap-1')[0];
  assert.match(flattenText(liveScene), /0x42015a2b/);
  clock += 700_000;
  const expiredView = await beat(expiredOperations(twenty));
  assert.equal(expiredView.records.length, 20);
  assert.equal(expiredView.readingKey, captureOne.key);
  const expiredCapture = expiredView.records.find((record) => record.operationId === 'op-nat-cap-1');
  assert.equal(expiredCapture.snapshotExcerpt.available, false, '过期现场自动撤回正文');
  assert.equal(expiredCapture.snapshotExcerpt.state, 'expired');
  const expiredTree = renderPaneDebugRecords(h, expiredView, { t: translateZh });
  const expiredScene = findAll(expiredTree, (node) => node?.props?.['data-dsh-debug-scene-operation-id'] === 'op-nat-cap-1')[0];
  assert.equal(gapNode(expiredScene, 'registers').props['data-dsh-scene-gap-state'], 'expired');
  assert.equal(gapNode(expiredScene, 'variables').props['data-dsh-scene-gap-state'], 'expired');
  assert.equal(/0x[0-9a-f]{4,}/i.test(flattenText(expiredScene)), false, '过期后不再显示旧寄存器值');
  assert.equal(expiredCapture.feedback.snapshotState, 'expired');
  assert.equal(expiredCapture.evidenceRef.expired, true);
  assert.doesNotMatch(JSON.stringify(expiredCapture), /rx_count|0x42015a2b/);
  const gap = await beat([...expiredOperations(twenty), ...Array.from({ length: 18 }, (_, i) => naturalOpen(i + 6))]);
  assert.deepEqual([gap.records.length, gap.recordsTotal, gap.recordsTruncated], [36, 38, true]);
  assert.match(flattenText(render(gap)), /窗口已收录 36 条，共 38 条/);
  const beforeToggle = naturalCalls.length;
  naturalModel.toggleReadingRecord('s1', 'op:op-nat-cap-1', true);
  assert.equal(naturalCalls.length, beforeToggle, '展开旧现场零 Host 请求');
  const undated = naturalCapture(24);
  delete undated.snapshotExcerpt.expiresAt;
  delete undated.evidenceRef.expiresAt;
  await beat([undated]);
  const unknown = await beat(Array.from({ length: 16 }, (_, i) => naturalOpen(i + 25)));
  const uncertain = unknown.records.find((record) => record.operationId === undated.operationId);
  assert.equal(uncertain.snapshotExcerpt.state, 'unknown');
  assert.equal(uncertain.snapshotExcerpt.available, false);
  assert.match(flattenText(render(unknown)), /无法确认快照是否仍有效/);
  naturalModel.dispose();

  // 全程只有只读设备投影调用，零 debug.* / 写动作。
  for (const call of calls) {
    assert.ok(call.action === 'devices.list' || call.action === 'devices.state', `意外调用 ${call.action}`);
    assert.equal(call.action.startsWith('debug.'), false);
  }
  model.dispose();
});

test('v1.3 记录模型：阅读键只改本地状态，新事件不抢占、展开收起零 Host 请求', async () => {
  let current = captureFeedback({ operationId: 'op-read-1' });
  const { rpc, calls } = paneRpc(() => current);
  const model = new PaneDebugStatusModel({
    rpc,
    getSessions: () => [S1],
    now: () => T0,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  await model.refresh();
  const before = calls.length;
  model.toggleReadingRecord('s1', 'op:op-read-1', true);
  assert.equal(calls.length, before, '展开记录不得触发任何 Host 调用');
  assert.equal(model.getSnapshot().bySession.s1.readingKey, 'op:op-read-1');

  current = captureFeedback({
    operationId: 'op-read-2',
    observedAt: T0 + 3000,
    snapshotId: 'snap-02',
    evidenceRef: { kind: 'snapshot', snapshotId: 'snap-02', sessionId: 'dbg-1', operationId: 'op-read-2', observedAt: T0 + 3000, expiresAt: T0 + 603_000, expired: false },
  });
  await model.refresh();
  const view = model.getSnapshot().bySession.s1;
  assert.deepEqual(view.records.map((record) => record.key), ['op:op-read-1', 'op:op-read-2']);
  assert.equal(view.readingKey, 'op:op-read-1', '新事件到达不抢占正在阅读的旧记录');
  assert.equal(view.records[0].operationId, 'op-read-1', '旧记录内容未被新事件覆盖');
  assert.equal(calls.slice(before).some((call) => call.action !== 'devices.list' && call.action !== 'devices.state'), false,
    '刷新只走只读设备投影（list/state）');
  assert.ok(calls.slice(before).length >= 1 && calls.slice(before).length <= 2, '刷新最多一次 list + 一次 state');

  const mid = calls.length;
  model.toggleReadingRecord('s1', 'op:op-read-1', false);
  assert.equal(model.getSnapshot().bySession.s1.readingKey, null);
  assert.equal(calls.length, mid, '收起记录不得触发任何 Host 调用');
  assert.equal(calls.some((call) => call.action.startsWith('debug.')), false);
  model.dispose();
});

test('v1.3 记录模型：关闭窗口/浏览不改变调试状态，dispose 零请求，重开仍读到同一反馈', async () => {
  let current = captureFeedback({ operationId: 'op-close-win-1' });
  const { rpc, calls } = paneRpc(() => current);
  const model = new PaneDebugStatusModel({
    rpc,
    getSessions: () => [S1],
    now: () => T0,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  await model.refresh();
  const before = calls.length;
  model.dispose();
  await tick(30);
  assert.equal(calls.length, before, '关闭窗口/dispose 不得再发 Host 请求');
  assert.equal(calls.some((call) => call.action.startsWith('debug.')), false);

  // 「重开窗口」= 新模型从 Host 只读投影重新读；调试状态由 Host 决定，浏览/关闭不改它。
  const reopened = new PaneDebugStatusModel({
    rpc,
    getSessions: () => [S1],
    now: () => T0,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  await reopened.refresh();
  const view = reopened.getSnapshot().bySession.s1;
  assert.equal(view.active, true);
  assert.equal(view.feedback.operationId, 'op-close-win-1');
  assert.equal(calls.some((call) => call.action.startsWith('debug.')), false);
  reopened.dispose();
});

test('v1.3 记录键：无 operationId 时按动作/阶段/时间/快照/文本哈希区分，记录上限受控', () => {
  const noOp = captureFeedback({ operationId: null, action: 'debug.control.resume', result: { action: 'debug.control.resume', phase: 'succeeded', observedAt: T0 + 1 } });
  const key1 = paneDebugRecordKeyOf(noOp, noOp.evidenceRef);
  const key2 = paneDebugRecordKeyOf({ ...noOp, text: `${noOp.text} v2` }, noOp.evidenceRef);
  assert.equal(typeof key1, 'string');
  assert.notEqual(key1, key2, '无操作号时不同文本不能撞键');
  assert.equal(paneDebugRecordKeyOf(captureFeedback({ operationId: 'op-x' }), null), 'op:op-x');
  assert.equal(PANE_DEBUG_RECORD_LIMIT > 0, true);
  const record = paneDebugRecordOf(closeFeedback(), null, { deviceId: 'dev-tx', at: T0 });
  assert.equal(record.stop.state, 'cleanup-complete');
  assert.equal(record.active, false);
});

test('v1.3 停止三态：停止中 / 清理完成 / 恢复未确认 / 清理未确认 分开判定', () => {
  assert.equal(paneDebugStopStateOf(closeFeedback({ phase: 'closing' })).state, 'stopping');
  assert.equal(paneDebugStopStateOf(closeFeedback({ phase: 'stopping' })).state, 'stopping');
  assert.equal(paneDebugStopStateOf(closeFeedback({ phase: 'pending' })).state, 'stopping');
  assert.equal(paneDebugStopStateOf(closeFeedback({ phase: 'succeeded', coreState: 'running', restore: 'resumed' })).state, 'cleanup-complete');
  assert.equal(paneDebugStopStateOf(closeFeedback({ phase: 'succeeded', coreState: 'unknown', restore: 'unverified' })).state, 'restore-unverified');
  assert.equal(paneDebugStopStateOf(closeFeedback({ phase: 'succeeded', coreState: 'running', restore: 'unverified' })).state, 'restore-unverified');
  assert.equal(paneDebugStopStateOf(closeFeedback({ phase: 'failed', coreState: 'unknown' })).state, 'cleanup-failed');
  assert.equal(paneDebugStopStateOf(closeFeedback({ phase: null })).state, 'unknown');
  assert.equal(paneDebugStopStateOf(captureFeedback()), null, '非关闭记录不冒充停止状态');
  assert.equal(paneDebugStopStateOf({ ...closeFeedback(), source: 'device' }), null);
});

/* ───────────────────────── 渲染：只读现场与缺口 ───────────────────────── */

function recordView(feedback, extra = {}) {
  const record = paneDebugRecordOf(feedback, feedback?.evidenceRef ?? null, { deviceId: 'dev-tx', at: T0 });
  return {
    sessionId: 's1',
    deviceId: 'dev-tx',
    feedback: null,
    evidenceRef: null,
    active: false,
    kind: null,
    stale: false,
    expired: false,
    readError: null,
    records: record === null ? [] : [record],
    readingKey: record?.key ?? null,
    ...extra,
  };
}

function gapNode(tree, key) {
  return findAll(tree, (node) => node?.props?.['data-dsh-scene-gap'] === key)[0] ?? null;
}

function sceneField(tree, key) {
  return findAll(tree, (node) => node?.props?.['data-dsh-scene-field'] === key)[0] ?? null;
}

test('v1.3 只读现场：可用字段如实展示，源码/变量/寄存器/位域缺口写明「未采集/未提供」且不造假', () => {
  const view = recordView(captureFeedback());
  const tree = renderPaneDebugRecords(h, view, { t: translateZh, onToggleRecord: () => {} });
  assert.ok(tree, '有记录就渲染过程记录');
  assert.equal(tree.props['data-dsh-debug-records'], 'true');
  assert.equal(findAll(tree, (node) => node?.props?.['data-dsh-debug-record'] === 'true').length, 1);
  const record = findAll(tree, (node) => node?.props?.['data-dsh-debug-record'] === 'true')[0];
  assert.equal(record.props.open, true, '阅读键命中时展开');
  const scene = findAll(record, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.ok(scene);
  assert.equal(scene.props['data-dsh-debug-scene-operation-id'], 'op-cap-01');
  assert.equal(scene.props['data-dsh-debug-scene-session'], 'dbg-1');
  assert.equal(scene.props['data-dsh-debug-scene-generation'], '1');
  assert.equal(scene.props['data-dsh-debug-scene-snapshot-id'], 'snap-01');
  assert.equal(sceneField(scene, 'operation').props.children[1].props['data-dsh-scene-operation-id'], 'op-cap-01');
  assert.equal(sceneField(scene, 'session').props.children[1].props['data-dsh-scene-session'], 'dbg-1');
  assert.equal(sceneField(scene, 'generation').props.children[1].props['data-dsh-scene-generation'], '1');
  assert.equal(sceneField(scene, 'time').props.children[1].props['data-dsh-scene-observed-at'], String(T0 + 1000));
  assert.equal(sceneField(scene, 'core').props.children[1].props['data-dsh-scene-core'], 'running');
  assert.equal(sceneField(scene, 'completeness').props.children[1].props['data-dsh-scene-completeness'], 'complete');
  assert.equal(sceneField(scene, 'restore').props.children[1].props['data-dsh-scene-restore'], 'resumed');
  assert.equal(sceneField(scene, 'source').props.children[1].props['data-dsh-scene-source'], 'real');
  assert.equal(sceneField(scene, 'stop-reason').props.children[1].props['data-dsh-scene-stop-reason'], 'not-provided');
  assert.equal(sceneField(scene, 'stop-id').props.children[1].props['data-dsh-scene-stop-id'], 'stop-01');

  assert.equal(gapNode(scene, 'source-context').props['data-dsh-scene-gap-state'], 'not-captured');
  assert.equal(gapNode(scene, 'variables').props['data-dsh-scene-gap-state'], 'not-provided');
  assert.equal(gapNode(scene, 'registers').props['data-dsh-scene-gap-state'], 'not-provided');
  assert.equal(gapNode(scene, 'bitfields').props['data-dsh-scene-gap-state'], 'not-provided');
  const text = flattenText(scene);
  for (const needle of ['未采集', '未提供', 'MCP debug_inspect.read', '读取寄存器原值', '位域']) {
    assert.ok(text.includes(needle), `缺口文案缺 ${needle}`);
  }
  // 没有数据就不能出现编造的寄存器/变量值（例如 0x… 十六进制或变量名）。
  assert.equal(/0x[0-9a-f]{4,}/i.test(text), false, '不得伪造寄存器/变量十六进制值');
  assert.equal(text.includes('rx_count'), false, '不得伪造变量名');
  assert.equal(findAll(tree, (node) => node.type === 'button').length, 0, '只读现场没有停止/继续/读写寄存器/重试等动作按钮');

  // B1：同一记录带上 Host 只读快照摘要时，优先显示源码 PC/最近符号、变量/寄存器原值与停止原因；
  // 行号/上下文单独标「未采集」，不再和变量/寄存器混为一谈。
  const excerptView = recordView(captureFeedback({ snapshotExcerpt: snapshotExcerptFixture() }));
  const excerptTree = renderPaneDebugRecords(h, excerptView, { t: translateZh, onToggleRecord: () => {} });
  const excerptScene = findAll(excerptTree, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.equal(excerptScene.props['data-dsh-debug-scene-snapshot-excerpt'], 'available');
  assert.equal(gapNode(excerptScene, 'variables'), null, '有摘要时不再显示变量缺口');
  assert.equal(gapNode(excerptScene, 'registers'), null, '有摘要时不再显示寄存器缺口');
  assert.ok(gapNode(excerptScene, 'bitfields'), '位域定义仍如实标缺口');
  const registerPc = findAll(excerptScene, (node) => node?.props?.['data-dsh-scene-register'] === 'pc')[0];
  assert.equal(registerPc.props['data-dsh-scene-register-value'], '0x42015a2b', '寄存器原值来自快照摘要');
  const variable = findAll(excerptScene, (node) => node?.props?.['data-dsh-scene-variable'] === 'rx_count')[0];
  assert.equal(variable.props['data-dsh-scene-variable-value'], '0x2a', '变量值来自快照摘要');
  const sourcePc = findAll(excerptScene, (node) => node?.props?.['data-dsh-scene-source-pc'] !== undefined)[0];
  assert.equal(sourcePc.props['data-dsh-scene-source-pc'], '0x42015a2b');
  assert.equal(sourcePc.props['data-dsh-scene-source-symbol'], 'app_main');
  const sourceLine = findAll(excerptScene, (node) => node?.props?.['data-dsh-scene-source-line'] !== undefined)[0];
  assert.equal(sourceLine.props['data-dsh-scene-source-line'], 'not-captured', '行号/上下文单独标未采集');
  assert.ok(flattenText(excerptScene).includes('行号/上下文'), '行号缺口文案独立');
  assert.equal(sceneField(excerptScene, 'stop-reason').props.children[1].props['data-dsh-scene-stop-reason'], 'captured');
  assert.ok(flattenText(excerptScene).includes('capture'), '停止原因来自 Host 已有停止事件');
  assert.equal(findAll(excerptTree, (node) => node.type === 'button').length, 0, '有摘要也不出现人工调试按钮');

  // P2：集合级截断标签必须完整——变量/寄存器/任务/缺失各自写明「共 N、只显示前 M」。
  const truncatedView = recordView(captureFeedback({
    snapshotExcerpt: snapshotExcerptFixture('snap-trunc', {
      variables: {
        captured: true,
        total: 12,
        truncated: true,
        reason: null,
        items: [{ status: 'ok', name: 'rx_count', frame: 0, address: '0x3fcdb1a0', size: 4, value: '0x2a', symbolMatch: null }],
      },
      registers: {
        captured: true,
        total: 40,
        truncated: true,
        reason: null,
        items: [{ name: 'pc', value: '0x42015a2b' }],
      },
      tasks: {
        captured: true,
        total: 5,
        truncated: true,
        reason: null,
        items: [{ status: 'ok', currentTcbPointer: '0x3fcdb120', symbolMatch: null, note: null }],
      },
      missing: [{ kind: 'register', name: 'a2', reason: 'not-requested' }],
      missingTotal: 20,
    }),
  }));
  const truncatedScene = findAll(renderPaneDebugRecords(h, truncatedView, { t: translateZh }),
    (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.ok(findAll(truncatedScene, (node) => node?.props?.['data-dsh-scene-variables-truncated'] === 'true').length > 0,
    '变量集合截断要有提示');
  assert.ok(findAll(truncatedScene, (node) => node?.props?.['data-dsh-scene-registers-truncated'] === 'true').length > 0,
    '寄存器集合截断要有提示');
  assert.ok(findAll(truncatedScene, (node) => node?.props?.['data-dsh-scene-tasks-truncated'] === 'true').length > 0,
    '任务集合截断要有提示');
  assert.ok(findAll(truncatedScene, (node) => node?.props?.['data-dsh-scene-missing-truncated'] === 'true').length > 0,
    '缺失项集合截断要有提示');
  const truncatedText = flattenText(truncatedScene);
  for (const needle of ['共 12 个变量', '共 40 个寄存器', '共 5 个任务', '共 20 项缺失']) {
    assert.ok(truncatedText.includes(needle), `集合级省略文案缺「${needle}」`);
  }

  // 摘要明确 expired/evicted 时保留缺口文案，不把旧值冒充当前。
  const expiredView = recordView(captureFeedback({
    snapshotState: 'expired',
    expired: true,
    expiredReason: 'snapshot-expired',
    snapshotExcerpt: { available: false, snapshotId: 'snap-01', state: 'expired', reason: 'snapshot-expired' },
  }));
  const expiredTree = renderPaneDebugRecords(h, expiredView, { t: translateZh });
  const expiredScene = findAll(expiredTree, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.equal(gapNode(expiredScene, 'variables').props['data-dsh-scene-gap-state'], 'expired');
  assert.equal(gapNode(expiredScene, 'registers').props['data-dsh-scene-gap-state'], 'expired');
  assert.equal(/0x[0-9a-f]{4,}/i.test(flattenText(expiredScene)), false, '过期摘要不显示旧十六进制值');
});

test('v1.3 只读现场：快照过期/淘汰/无快照分别如实显示，实验复验列出条件/结果/异常缺口', () => {
  const expired = captureFeedback({
    snapshotState: 'expired', expired: true, expiredReason: 'snapshot-expired',
    evidenceRef: { kind: 'snapshot', snapshotId: 'snap-01', sessionId: 'dbg-1', operationId: 'op-cap-01', expired: true, reason: 'snapshot-expired' },
  });
  const expiredTree = renderPaneDebugRecords(h, recordView(expired), { t: translateZh });
  const expiredScene = findAll(expiredTree, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.equal(gapNode(expiredScene, 'variables').props['data-dsh-scene-gap-state'], 'expired');
  assert.equal(gapNode(expiredScene, 'registers').props['data-dsh-scene-gap-state'], 'expired');
  assert.ok(flattenText(expiredScene).includes('已过期'));
  assert.equal(expiredScene.props['data-dsh-debug-scene-expired'], 'true');

  const evicted = captureFeedback({
    snapshotState: 'evicted', expired: true, expiredReason: 'snapshot-not-found',
    evidenceRef: { kind: 'snapshot', snapshotId: 'snap-01', sessionId: 'dbg-1', operationId: 'op-cap-01', expired: true, reason: 'snapshot-not-found' },
  });
  const evictedScene = findAll(renderPaneDebugRecords(h, recordView(evicted), { t: translateZh }), (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.equal(gapNode(evictedScene, 'variables').props['data-dsh-scene-gap-state'], 'evicted');
  assert.ok(flattenText(evictedScene).includes('已淘汰'));

  const operationOnly = closeFeedback({ action: 'debug.control.halt', phase: 'succeeded', restore: 'none', coreState: 'halted', operationId: 'op-halt-01', evidenceRef: { kind: 'operation', operationId: 'op-halt-01', sessionId: 'dbg-1', observedAt: T0 } });
  const haltScene = findAll(renderPaneDebugRecords(h, recordView(operationOnly), { t: translateZh }), (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.equal(gapNode(haltScene, 'variables').props['data-dsh-scene-gap-state'], 'not-captured');
  assert.equal(gapNode(haltScene, 'registers').props['data-dsh-scene-gap-state'], 'not-captured');
  assert.ok(flattenText(haltScene).includes('本操作没有快照'));

  const experiment = closeFeedback({
    action: 'debug.experiment', phase: 'completed', restore: 'none', coreState: 'running',
    operationId: 'op-exp-01',
    evidenceRef: { kind: 'snapshot', snapshotId: 'snap-exp', sessionId: 'dbg-1', operationId: 'op-exp-01', observedAt: T0, expired: false },
    snapshotId: 'snap-exp', snapshotState: 'available',
  });
  const expTree = renderPaneDebugRecords(h, recordView(experiment), { t: translateZh });
  const expScene = findAll(expTree, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  for (const key of ['reverify-condition', 'reverify-result', 'reverify-anomaly']) {
    assert.equal(gapNode(expScene, key).props['data-dsh-scene-gap-state'], 'not-provided', `${key} 必须如实标未提供`);
  }
  assert.equal(gapNode(expScene, 'reverify-evidence').props['data-dsh-scene-gap-state'], 'provided');
  const expText = flattenText(expScene);
  assert.ok(expText.includes('phase=completed'));
  assert.equal(/\bpass=(true|false)\b/.test(expText), false, '不得伪造 verdict/pass');

  // B1：Host 带回实验摘要时列出条件、判定/计数与异常样本引用，不再显示复验缺口。
  const experimentWithResult = closeFeedback({
    action: 'debug.experiment', phase: 'completed', restore: 'none', coreState: 'running',
    operationId: 'op-exp-02',
    evidenceRef: { kind: 'operation', operationId: 'op-exp-02', sessionId: 'dbg-1', observedAt: T0 },
    experimentExcerpt: {
      available: true,
      experimentId: 'experiment-1',
      planId: 'plan-1',
      state: 'completed',
      verdict: 'abnormal',
      pass: false,
      conditions: {
        trigger: { source: 'serial_event', streamRef: 's1', contains: 'RX', gapThresholdMs: null },
        compare: { metric: 'event_interval_ms', op: 'gt', threshold: 1000 },
        repeat: 2,
        requiredEvents: 3,
        timeoutMs: 5000,
        onGap: 'invalidate',
      },
      counts: { events: 3, valid: 2, invalid: 0, abnormal: 1, passed: 1 },
      abnormal: { count: 1, samples: [{ ref: 'experiment:experiment-1#sample:2', index: 2, deltaMs: 1500 }] },
      invalid: { count: 0, samples: [] },
    },
  });
  const resultScene = findAll(renderPaneDebugRecords(h, recordView(experimentWithResult), { t: translateZh }),
    (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  for (const key of ['reverify-condition', 'reverify-result', 'reverify-anomaly']) {
    assert.equal(gapNode(resultScene, key), null, `${key} 有 Host 摘要时不再标缺口`);
  }
  const condition = findAll(resultScene, (node) => node?.props?.['data-dsh-scene-experiment-condition'] !== undefined)[0];
  assert.ok(condition.props['data-dsh-scene-experiment-condition'].includes('gt 1000'));
  const resultRow = findAll(resultScene, (node) => node?.props?.['data-dsh-scene-experiment-result'] !== undefined)[0];
  assert.equal(resultRow.props['data-dsh-scene-experiment-result'], 'abnormal|false');
  const abnormalRow = findAll(resultScene, (node) => node?.props?.['data-dsh-scene-experiment-abnormal'] !== undefined)[0];
  assert.equal(abnormalRow.props['data-dsh-scene-experiment-abnormal'], '1');
  assert.equal(abnormalRow.props['data-dsh-scene-experiment-sample-ref'], 'experiment:experiment-1#sample:2');
});

test('v1.3 过程记录：点击摘要只走本地回调；停止中/清理完成/恢复未确认在标题与现场分开显示', () => {
  const toggles = [];
  const stopping = closeFeedback({ phase: 'closing', coreState: 'unknown', restore: 'unknown', operationId: 'op-stop-01' });
  const stopTree = renderPaneDebugRecords(h, recordView(stopping, { readingKey: null }), {
    t: translateZh,
    onToggleRecord: (sessionId, key, open) => toggles.push({ sessionId, key, open }),
  });
  const record = findAll(stopTree, (node) => node?.props?.['data-dsh-debug-record'] === 'true')[0];
  assert.equal(record.props.open, false);
  record.props.onToggle({ currentTarget: { open: true } });
  assert.deepEqual(toggles, [{ sessionId: 's1', key: 'op:op-stop-01', open: true }]);
  const stopScene = findAll(record, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.equal(sceneField(stopScene, 'stop-state').props.children[1].props['data-dsh-scene-stop-state'], 'stopping');
  assert.ok(flattenText(stopScene).includes('停止中'));

  const hintFor = (feedback) => renderPaneDebugStatus(h, recordView(feedback), { t: translateZh });
  const stoppingHint = hintFor(stopping);
  assert.equal(stoppingHint.chip, null, '关闭/停止后不显示「调试中」');
  assert.equal(stoppingHint.hint.props['data-dsh-debug-hint'], 'stopping');
  assert.ok(flattenText(stoppingHint.hint).includes('停止中'));
  assert.equal(findAll(stoppingHint.hint, (node) => node.type === 'button').length, 0, '停止提示没有停止/恢复按钮');

  const complete = closeFeedback({ phase: 'succeeded', coreState: 'running', restore: 'resumed', operationId: 'op-close-02' });
  const completeResult = hintFor(complete);
  assert.equal(completeResult.chip, null);
  assert.equal(completeResult.hint, null, '清理完成且恢复已确认：正常收起');
  const completeScene = findAll(renderPaneDebugRecords(h, recordView(complete), { t: translateZh }), (node) => node?.props?.['data-dsh-debug-scene'] === 'true')[0];
  assert.equal(sceneField(completeScene, 'stop-state').props.children[1].props['data-dsh-scene-stop-state'], 'cleanup-complete');
  assert.ok(flattenText(completeScene).includes('清理完成'));

  const unverified = closeFeedback({ phase: 'succeeded', coreState: 'unknown', restore: 'unverified', operationId: 'op-close-03' });
  const unverifiedResult = hintFor(unverified);
  assert.equal(unverifiedResult.hint.props['data-dsh-debug-hint'], 'restore-unverified');
  const unverifiedText = flattenText(unverifiedResult.hint);
  assert.ok(unverifiedText.includes('恢复未确认'));
  assert.equal(unverifiedText.includes('已停止'), false, '未确认时不得显示已停止');
  assert.equal(findAll(unverifiedResult.hint, (node) => node.type === 'button').length, 0);

  const failed = closeFeedback({ phase: 'failed', coreState: 'unknown', operationId: 'op-close-04' });
  assert.equal(hintFor(failed).hint.props['data-dsh-debug-hint'], 'cleanup-failed');
  assert.ok(flattenText(hintFor(failed).hint).includes('清理未确认'));
});

/* ───────────────────────── 隔离：窗口读通道不能创建调试会话 ───────────────────────── */

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-a';
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const tempDirs = [];
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

function fakeAdapter(options = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
    requestTimeoutMs: 1000,
    expectedSerial: MAC,
    adapterSerial: MAC,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 100,
    closeGraceMs: 300,
    killWaitMs: 2000,
    ...options,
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

test('v1.3 隔离：窗口读通道不能创建调试会话；授权 Agent 可发起，窗口用 devices.state 观察同一反馈', async () => {
  const home = await mkdtemp(join(tmpdir(), 'skylight-v13-ro-'));
  tempDirs.push(home);
  const devices = createDeviceService({ now: () => T0 });
  devices.addDevice({
    projectKey: PROJECT,
    deviceId: DEVICE,
    alias: 'ESP32-S3 fixture',
    identityEvidence: [{ kind: 'device-identity', value: MAC, source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  const created = [];
  // 审计回调侧同 operationId 对照：Host 审计只记录不透明 id / 核号 / 阶段。
  const auditEntries = [];
  const audit = {
    recordBestEffort(entry) {
      auditEntries.push(entry);
      return null;
    },
  };
  const grant = {
    id: 'g-v13-ro', projectKey: PROJECT, deviceId: DEVICE,
    actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
    impact: ['all'], scope: 'device', issuedAt: T0, expiresAt: T0 + 60 * 60 * 1000,
  };
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: null,
    audit,
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    now: () => T0,
    grants: [grant],
    enumerateProbes: async () => [{
      probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
      serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
    }],
    requestTimeoutMs: 500,
    closeTimeoutMs: 500,
    adapterFactory: (adapterOptions) => {
      const fake = fakeAdapter(adapterOptions);
      created.push(fake);
      return fake.adapter;
    },
  });
  const harness = actionHarness({ services: { devices, debugTools }, now: () => T0 });
  const mcpToken = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  try {
    // 1) 窗口读通道（root+shell）：读设备投影不创建调试会话/适配器/进程。
    const idle = await harness.callShell('devices.state', { deviceId: DEVICE });
    assert.equal(idle.ok, true, JSON.stringify(idle));
    assert.equal(idle.value.recent?.feedback ?? null, null);
    assert.equal(debugTools.stats().sessions, 0);
    assert.equal(created.length, 0);

    // 窗口壳路径调用任何 debug.* 都在 Host 边界被拒（不触发适配器）。
    const deniedCalls = [
      ['debug.session', { action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3', requestId: 'win-1', grantRef: grant.id }],
      ['debug.control', { action: 'capture', sessionId: 's1', generation: 1, requestId: 'win-2', core: 0, include: [{ kind: 'registers', names: ['pc'] }], grantRef: grant.id }],
      ['debug.inspect', { action: 'read', snapshotId: 'snap-x', items: [{ kind: 'registers', names: ['pc'] }] }],
      ['debug.experiment', { action: 'plan', sessionId: 's1', generation: 1, trigger: { source: 'serial_event', streamRef: 's1', contains: 'RX' }, collect: [{ kind: 'event_interval_ms' }], compare: { metric: 'event_interval_ms', op: 'gt', threshold: 1000 }, repeat: 1, timeoutMs: 1000 }],
    ];
    for (const [action, params] of deniedCalls) {
      const denied = await harness.callShell(action, params);
      assert.equal(denied.ok, false, `${action} 必须被窗口壳路径拒绝`);
      assert.equal(denied.error.code, 'host/internal');
    }
    assert.equal(debugTools.stats().sessions, 0, '窗口读通道/壳路径不能创建调试会话');
    assert.equal(created.length, 0, '窗口读通道不能启动调试器进程');

    // 2) 授权 Agent（MCP 令牌）经 dispatchDebug 发起 open→capture，窗口只读同一份反馈。
    const dispatch = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
      { action, params: { projectKey: PROJECT, ...params }, client: { kind: 'mcp', pid: 1 } },
      { token: mcpToken, ...(options.operationId === undefined ? {} : { operationId: options.operationId }) },
    );
    const opened = await dispatch('debug.session', {
      action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3', requestId: 'agent-open-1', grantRef: grant.id,
    }, { operationId: 'op-agent-open' });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(created.length, 1, '授权 Agent 仍可发起调试');
    const sessionId = opened.value.session.sessionId;
    const generation = opened.value.session.generation;
    const captured = await dispatch('debug.control', {
      action: 'capture', sessionId, generation, requestId: 'agent-cap-1', core: 0,
      include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }], grantRef: grant.id,
    }, { operationId: 'op-agent-cap' });
    assert.equal(captured.ok, true, JSON.stringify(captured));
    const commandsBeforeWindowRead = created[0].count();
    // 窗口按会话端点匹配设备：夹具补一条与串口会话 COM18/PNP-TX 对应的只读端点。
    devices.addEndpoint({
      projectKey: PROJECT,
      endpointId: 'serial:PNP-TX',
      kind: 'serial',
      locator: 'COM18',
      generation: 1,
      binding: 'confirmed',
      deviceId: DEVICE,
      bindingEvidence: [{ kind: 'pnp', value: 'PNP-TX' }, { kind: 'session-port', value: 'COM18' }],
      present: true,
      observedAt: T0,
      source: 'test',
    });

    const observed = await harness.callShell('devices.state', { deviceId: DEVICE });
    assert.equal(observed.ok, true, JSON.stringify(observed));
    const feedback = observed.value.recent.feedback;
    assert.equal(feedback.source, 'debug');
    assert.equal(feedback.operationId, 'op-agent-cap');
    assert.equal(feedback.action, 'debug.control.capture');
    assert.equal(feedback.snapshotId, captured.value.snapshotId);
    assert.equal(feedback.evidenceRef.kind, 'snapshot');
    // UI / MCP / 审计回调三处对同一次取证使用同一个 operationId 与 snapshotId。
    assert.equal(captured.value.operationId, 'op-agent-cap');
    const captureAudit = auditEntries.find((entry) => entry.action === 'debug.control'
      && entry.details?.operationId === 'op-agent-cap');
    assert.ok(captureAudit, '审计回调必须有同 operationId 的 capture 审计');
    assert.equal(captureAudit.outcome, 'succeeded');
    assert.equal(captureAudit.details.snapshotId, captured.value.snapshotId);
    assert.equal(feedback.result.generation, generation, '反馈的代次与会话代次一致');
    assert.equal(feedback.result.sessionId, sessionId, '反馈的调试会话号与会话一致');
    assert.ok(auditEntries.some((entry) => entry.action === 'debug.session'
      && entry.details?.operationId === 'op-agent-open'), '审计回调保留 open 操作号');
    assert.equal(created[0].count(), commandsBeforeWindowRead, '窗口只读 devices.state 不向目标发调试命令');

    // B1：窗口只读反馈现在带 Host 已有快照的有界正文摘要（寄存器原值）。
    const excerpt = feedback.snapshotExcerpt;
    assert.equal(excerpt?.available, true, '窗口反馈携带快照摘要');
    assert.equal(excerpt.snapshotId, captured.value.snapshotId);
    const excerptPc = excerpt.registers.items.find((item) => item.name === 'pc');
    assert.equal(excerptPc?.value, '0x42015a2b', '寄存器原值来自 Host 快照');
    assert.equal(excerpt.source.pc, '0x42015a2b');
    assert.equal(excerpt.source.line.available, false, 'Host 无行表：行号单独标未采集');
    assert.equal(observed.value.recent.debugOperations.operations.some((operation) => operation.operationId === 'op-agent-open'), true,
      'N1：有界操作列表包含更早的 open');

    // 窗口模型消费同一反馈，只发 devices.list/state。
    const calls = [];
    const model = new PaneDebugStatusModel({
      rpc: async (action, params) => {
        calls.push({ action, params });
        if (action === 'devices.list') {
          return { ok: true, value: { devices: devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices } };
        }
        if (action === 'devices.state') return harness.callShell(action, params);
        return { ok: false, error: { code: 'x', message: action } };
      },
      getSessions: () => [{
        id: 's1', transport: 'serial', terminal: false, path: 'COM18', stableId: 'PNP-TX',
      }],
      now: () => T0,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
    });
    await model.refresh();
    const view = model.getSnapshot().bySession.s1;
    assert.equal(view.active, true);
    assert.equal(view.records.length, 2, '有界操作列表包含 open 与 capture');
    const captureRecord = view.records.find((record) => record.operationId === 'op-agent-cap');
    assert.ok(captureRecord);
    assert.equal(captureRecord.debugSessionId, sessionId);
    assert.equal(captureRecord.generation, generation);
    assert.equal(captureRecord.feedback.snapshotId, captured.value.snapshotId);
    assert.equal(captureRecord.feedback.result.generation, generation);
    assert.equal(captureRecord.snapshotExcerpt.available, true);
    assert.equal(calls.some((call) => call.action.startsWith('debug.')), false, '窗口模型零 debug.* 调用');

    // P2：再补 14 次 capture，让同一调试会话共有 17 次操作（open + 16 capture + close
    // 中环形只留最近 16 次），同时让快照摘要总量超过单次响应 16 KiB 预算。
    // 每次 capture 取 8 个寄存器 + 内存 + 栈，摘要体量与真实 v1.3 投影同阶。
    const bulkInclude = [
      { kind: 'registers', names: ['pc', 'ps', 'a1', 'a0', 'a15', 'epc1', 'exccause', 'excvaddr'] },
      { kind: 'memory', address: '0x3fcdb1a0', length: 16 },
      { kind: 'stack', depth: 4 },
    ];
    for (let index = 1; index <= 14; index += 1) {
      const extra = await dispatch('debug.control', {
        action: 'capture',
        sessionId,
        generation,
        requestId: `agent-cap-bulk-${index}`,
        core: 0,
        include: bulkInclude,
        grantRef: grant.id,
      }, { operationId: `op-agent-bulk-${index}` });
      assert.equal(extra.ok, true, JSON.stringify(extra));
    }

    const closed = await dispatch('debug.session', { action: 'close', sessionId, generation }, { operationId: 'op-agent-close' });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    const afterClose = await harness.callShell('devices.state', { deviceId: DEVICE });
    assert.equal(afterClose.value.recent.feedback.action, 'debug.session.close', '关闭后窗口仍可读到已有证据');

    // S3：结束后展开旧 capture 记录，仍能看到当次 capture 的寄存器原值（不是 gap）。
    await model.refresh({ force: true });
    const closedView = model.getSnapshot().bySession.s1;
    const oldCapture = closedView.records.find((record) => record.operationId === 'op-agent-cap');
    assert.ok(oldCapture, '关闭后旧 capture 记录仍在');
    assert.equal(oldCapture.snapshotExcerpt.available, true);
    const s3Tree = renderPaneDebugRecords(h, closedView, { t: translateZh, onToggleRecord: () => {} });
    const s3Scene = findAll(s3Tree, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')
      .find((node) => node?.props?.['data-dsh-debug-scene-operation-id'] === 'op-agent-cap');
    assert.ok(s3Scene);
    const s3Pc = findAll(s3Scene, (node) => node?.props?.['data-dsh-scene-register'] === 'pc')[0];
    assert.equal(s3Pc?.props?.['data-dsh-scene-register-value'], '0x42015a2b', 'S3 旧现场显示寄存器原值');
    assert.equal(findAll(s3Scene, (node) => node?.props?.['data-dsh-scene-gap'] === 'registers').length, 0, 'S3 不再显示寄存器缺口');
    assert.equal(calls.some((call) => call.action.startsWith('debug.')), false, '窗口模型零 debug.* 调用');
    model.dispose();

    // P2：17 次操作 + 超 16 KiB 摘要预算——Host 必须保留原总数/truncated 标记，
    // 壳投影不能丢 total；窗口/UI 显示集合级省略，不把截断后的 16 条当全集。
    const truncState = await harness.callShell('devices.state', { deviceId: DEVICE });
    const projectedOps = truncState.value.recent.debugOperations;
    assert.equal(truncState.ok, true, JSON.stringify(truncState));
    assert.equal(projectedOps.total, 17, 'Host 保留原操作总数（open + 16 capture + close - 环形其它）');
    assert.equal(projectedOps.operations.length, 16, '环形只返回最近 16 条');
    assert.equal(projectedOps.truncated, true, '单记录环形截断后 truncated 必须为 true');
    assert.equal(projectedOps.omitted, 1);
    assert.equal(projectedOps.operations.some((operation) => operation.operationId === 'op-agent-open'), false,
      '最旧的一条已被环形挤掉');
    assert.equal(projectedOps.operations.some((operation) => operation.operationId === 'op-agent-close'), true);
    const omittedOps = projectedOps.operations.filter((operation) => operation.excerptOmitted === true);
    assert.ok(omittedOps.length >= 1, '超 16 KiB 预算的旧操作只留元数据');
    assert.ok(omittedOps.every((operation) => operation.snapshotExcerpt === null && typeof operation.operationId === 'string'
      && typeof operation.snapshotId === 'string'), '预算省略仍保留 operationId/snapshotId 元数据');
    const includedExcerptBytes = projectedOps.operations.reduce((sum, operation) => (
      sum + (Number.isFinite(operation.snapshotExcerpt?.sizeBytes) ? operation.snapshotExcerpt.sizeBytes : 0)
    ), 0);
    assert.ok(includedExcerptBytes <= 16 * 1024, `随响应附带的摘要总量 ${includedExcerptBytes}B 不得超过 16 KiB`);

    // 新开窗口（模拟事后重开）只能拿到 16 条，但必须知道 Host 原始总数是 17。
    const reopenedCalls = [];
    const reopened = new PaneDebugStatusModel({
      rpc: async (action, params) => {
        reopenedCalls.push({ action, params });
        if (action === 'devices.list') {
          return { ok: true, value: { devices: devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices } };
        }
        if (action === 'devices.state') return harness.callShell(action, params);
        return { ok: false, error: { code: 'x', message: action } };
      },
      getSessions: () => [{
        id: 's1', transport: 'serial', terminal: false, path: 'COM18', stableId: 'PNP-TX',
      }],
      now: () => T0,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
    });
    await reopened.refresh();
    const truncView = reopened.getSnapshot().bySession.s1;
    assert.equal(truncView.records.length, 16);
    assert.equal(truncView.recordsTotal, 17);
    assert.equal(truncView.recordsTruncated, true);
    assert.equal(truncView.records.some((record) => record.operationId === 'op-agent-open'), false);
    const truncTree = renderPaneDebugRecords(h, truncView, { t: translateZh, onToggleRecord: () => {} });
    const truncNote = findAll(truncTree, (node) => node?.props?.['data-dsh-debug-records-truncated'] === 'true')[0];
    assert.ok(truncNote, 'UI 必须有集合级省略提示');
    assert.ok(flattenText(truncNote).includes('17'), '省略提示写明 Host 原总数');
    const omittedRecord = truncView.records.find((record) => record.excerptOmitted === true);
    assert.ok(omittedRecord, '窗口保留预算省略记录（含元数据）');
    assert.equal(omittedRecord.snapshotExcerpt, null);
    const omittedScene = findAll(truncTree, (node) => node?.props?.['data-dsh-debug-scene-operation-id'] === omittedRecord.operationId)[0];
    assert.ok(omittedScene, '省略记录仍可展开');
    const omittedGap = findAll(omittedScene, (node) => node?.props?.['data-dsh-scene-gap'] === 'variables')[0];
    assert.equal(omittedGap?.props?.['data-dsh-scene-gap-state'], 'omitted', '预算省略显示专门文案而不是笼统缺口');
    assert.ok(flattenText(omittedScene).includes('16 KiB'), '预算省略文案写明 16 KiB');
    assert.equal(reopenedCalls.some((call) => call.action.startsWith('debug.')), false, '窗口模型零 debug.* 调用');
    reopened.dispose();
    await debugTools.dispose();
  } finally {
    await debugTools.dispose().catch(() => {});
  }
});

/* ───────────────────────── 真挂载层（jsdom + React UMD + client.js） ───────────────────────── */

function fakeSocket() {
  const listeners = new Map();
  const of = (type) => {
    if (!listeners.has(type)) listeners.set(type, []);
    return listeners.get(type);
  };
  return {
    addEventListener(type, listener) { of(type).push(listener); },
    removeEventListener(type, listener) {
      const list = of(type);
      const at = list.indexOf(listener);
      if (at >= 0) list.splice(at, 1);
    },
    emit(frame) {
      for (const listener of [...of('message')]) listener({ data: JSON.stringify(frame) });
    },
    close() {},
  };
}

function fakeIpcFor(impl) {
  const handlers = new Map();
  const emit = (channel, message) => {
    for (const listener of handlers.get(channel) ?? []) listener({}, message);
  };
  return {
    on(channel, listener) { handlers.set(channel, [...(handlers.get(channel) ?? []), listener]); },
    removeListener(channel, listener) { handlers.set(channel, (handlers.get(channel) ?? []).filter((item) => item !== listener)); },
    send(channel, payload) {
      if (channel !== 'skylight:subscribe' || payload === null || typeof payload !== 'object') return;
      const stream = payload.kind === 'stream';
      const target = stream ? `skylight:stream:${payload.sessionId ?? ''}` : 'skylight:events';
      const connection = stream ? impl.stream(payload.sessionId) : impl.events();
      connection.socket.addEventListener('message', (frame) => emit(target, frame.data));
      connection.socket.addEventListener('close', (frame) => emit(target, { close: true, code: frame.code }));
    },
    invoke(_channel, action, params) { return impl.rpc(action, params); },
    emit,
  };
}

function mountReadonlyShell({ getFeedback, axesValue }) {
  const html = read('shell/window.html');
  const dom = new JSDOM(html, { url: 'http://shell.test/', runScripts: 'outside-only' });
  const { window } = dom;
  Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true });
  const calls = [];
  const eventSockets = [];
  const sessions = [{
    id: 's1', sessionType: 'serial', kind: 'bridge', name: 'LoRa 发送', project: 'dsh-io-workbench', projectKey: 'dsh-io-workbench',
    agent: 'Claude Code', openedBy: 'human', openedAt: T0 - 60_000, state: 'connected', active: true, unread: false,
    path: 'COM18', stableId: 'PNP-TX', baudRate: 115200,
  }];
  const impl = {
    async rpc(action, params) {
      const name = String(action);
      calls.push({ action: name, params: params ?? {} });
      if (name === 'sessions.list' || name.includes('session/list')) return { ok: true, value: { projectKey: 'dsh-io-workbench', sessions } };
      if (name.includes('session/current')) return { ok: true, value: { projectKey: 'dsh-io-workbench', session: null } };
      if (name === 'devices.list') {
        const axes = { ...TX_DEVICE.axes, occupancy: { ...TX_DEVICE.axes.occupancy, value: axesValue() } };
        return { ok: true, value: { projectKey: 'dsh-io-workbench', devices: [{ ...TX_DEVICE, axes }], unboundEndpoints: [], capturedAt: T0 } };
      }
      if (name === 'devices.state') {
        const feedback = getFeedback();
        return {
          ok: true,
          value: {
            deviceId: params.deviceId,
            axes: TX_DEVICE.axes,
            recent: feedback === null ? null : { feedback, evidenceRef: feedback.evidenceRef ?? null, capturedAt: T0 },
          },
        };
      }
      if (name === 'ports.list') return { ok: true, value: { ports: [] } };
      if (name === 'logs.sessions' || name.includes('logs/sessions')) return { ok: true, value: { sessions: [] } };
      if (name === 'logs.settings' || name.includes('logs/settings')) return { ok: true, value: { retentionDays: 7, fsyncIntervalMs: 2000, maxProjectBytes: 134217728 } };
      if (name === 'ssh.profiles.list') return { ok: true, value: { profiles: [] } };
      if (name === 'ssh.guard.get') return { ok: true, value: { guard: { enabled: { A: true, B: true, C: false, custom: false }, counts: { A: 0, B: 0, C: 0, custom: 0 }, rules: [], custom: [] } } };
      if (name === 'host.status') return { ok: true, value: { host: { state: 'running' }, sessions } };
      return { ok: true, value: {} };
    },
    events() { const socket = fakeSocket(); eventSockets.push(socket); return { socket, close() {} }; },
    stream() { const socket = fakeSocket(); return { socket, close() {} }; },
  };
  const ipc = fakeIpcFor(impl);
  window.skylight = createPreloadKernel(ipc);
  window.eval(read('shell/vendor/react.production.min.js'));
  window.eval(read('shell/vendor/react-dom.production.min.js'));
  window.eval(read('shell/host.mjs'));
  window.eval(read('client.js'));
  if (typeof window.__ioWorkbenchStart === 'function') window.__ioWorkbenchStart();
  return { dom, window, calls, eventSockets, sessions };
}

test('v1.3 真挂载层：新事件不抢占正在阅读的旧现场；展开/收起零 Host 请求；停止三态提示可见且无停止按钮', async () => {
  let feedback = captureFeedback({ operationId: 'op-mount-1', snapshotId: 'snap-m1', evidenceRef: { kind: 'snapshot', snapshotId: 'snap-m1', sessionId: 'dbg-1', operationId: 'op-mount-1', observedAt: T0 + 1000, expiresAt: T0 + 601_000, expired: false } });
  let axesTick = 0;
  const mounted = mountReadonlyShell({ getFeedback: () => feedback, axesValue: () => (axesTick % 2 === 0 ? 'idle' : 'busy') });
  const { window, dom, calls, eventSockets, sessions } = mounted;
  const document = window.document;
  try {
    await waitFor(() => eventSockets.length >= 1);
    eventSockets[0].emit({
      v: 1, seq: 1, at: 1, type: RESET_EVENT_NAME,
      data: { sessions, projectKey: null, head: 1 },
    });
    await waitFor(() => document.querySelector('[data-sh-tree-row="s:s1"]') !== null);
    document.querySelector('[data-sh-tree-row="s:s1"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await waitFor(() => document.querySelector('[data-dsl-pane="s1"]') !== null);
    await waitFor(() => document.querySelectorAll('[data-dsh-debug-record]').length === 1);
    await waitFor(() => document.querySelector('[data-dsh-debug-hint]') === null);

    const firstRecord = () => document.querySelector('[data-dsh-debug-record]');
    assert.equal(firstRecord().getAttribute('data-dsh-debug-record-key'), 'op:op-mount-1');
    assert.equal(firstRecord().open, false);
    assert.ok(document.querySelector('[data-sh-device-summary]'), '调试中标题行细节块仍在');

    // 展开旧记录：同步本地状态，零 Host 请求。
    const callsBeforeOpen = calls.length;
    firstRecord().querySelector('summary').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitFor(() => firstRecord().open === true);
    await tick(30);
    assert.equal(calls.length, callsBeforeOpen, '展开记录产生零 Host 请求');
    const openedScene = firstRecord().querySelector('[data-dsh-debug-scene]');
    assert.equal(openedScene.getAttribute('data-dsh-debug-scene-operation-id'), 'op-mount-1');
    const openedText = openedScene.textContent;
    assert.ok(openedText.includes('未采集'));
    assert.ok(openedText.includes('未提供'));
    assert.equal(/0x[0-9a-f]{4,}/i.test(openedText), false, '不得伪造寄存器/变量值');

    // 新事件到达（不同 operationId）：旧记录保持展开且内容仍是旧现场。
    feedback = captureFeedback({
      operationId: 'op-mount-2', observedAt: T0 + 4000, snapshotId: 'snap-m2',
      evidenceRef: { kind: 'snapshot', snapshotId: 'snap-m2', sessionId: 'dbg-1', operationId: 'op-mount-2', observedAt: T0 + 4000, expiresAt: T0 + 604_000, expired: false },
    });
    window.dispatchEvent(new window.Event('focus'));
    await waitFor(() => document.querySelectorAll('[data-dsh-debug-record]').length === 2);
    const records = Array.from(document.querySelectorAll('[data-dsh-debug-record]'));
    assert.equal(records[0].getAttribute('data-dsh-debug-record-key'), 'op:op-mount-1');
    assert.equal(records[0].open, true, '新事件不抢占正在阅读的旧记录');
    assert.ok(records[0].querySelector('[data-dsh-debug-scene]').textContent.includes('op-mount-1'));
    assert.equal(records[0].querySelector('[data-dsh-debug-scene]').getAttribute('data-dsh-debug-scene-snapshot-id'), 'snap-m1');
    assert.equal(records[1].getAttribute('data-dsh-debug-record-key'), 'op:op-mount-2');
    assert.equal(records[1].open, false, '新记录默认收起，不抢占阅读');

    // 收起旧记录同样零 Host 请求。
    const callsBeforeClose = calls.length;
    records[0].querySelector('summary').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await waitFor(() => document.querySelectorAll('[data-dsh-debug-record]')[0].open === false);
    await tick(30);
    assert.equal(calls.length, callsBeforeClose, '收起记录产生零 Host 请求');

    // 通过对话停止（模拟 Host 事件）：停止中 → 清理完成 → 恢复未确认。
    feedback = closeFeedback({ operationId: 'op-stop-mount', phase: 'closing', coreState: 'unknown', restore: 'unknown', observedAt: T0 + 6000 });
    window.dispatchEvent(new window.Event('focus'));
    await waitFor(() => document.querySelector('[data-dsh-debug-hint="stopping"]') !== null);
    assert.ok(document.querySelector('[data-dsh-debug-hint="stopping"]').textContent.includes('停止中'));
    assert.equal(document.querySelector('[data-sh-device-summary]'), null, '停止后不显示「调试中」');

    feedback = closeFeedback({ operationId: 'op-clean-mount', phase: 'succeeded', coreState: 'running', restore: 'resumed', observedAt: T0 + 7000 });
    axesTick += 1;
    window.dispatchEvent(new window.Event('focus'));
    await waitFor(() => document.querySelector('[data-dsh-debug-hint]') === null);
    await waitFor(() => document.querySelectorAll('[data-dsh-debug-record]').length === 4);
    assert.ok(document.querySelectorAll('[data-dsh-debug-record]')[3].textContent.includes('清理完成'));

    feedback = closeFeedback({ operationId: 'op-unverified-mount', phase: 'succeeded', coreState: 'unknown', restore: 'unverified', observedAt: T0 + 8000 });
    axesTick += 1;
    window.dispatchEvent(new window.Event('focus'));
    await waitFor(() => document.querySelector('[data-dsh-debug-hint="restore-unverified"]') !== null);
    const unverifiedHint = document.querySelector('[data-dsh-debug-hint="restore-unverified"]');
    assert.ok(unverifiedHint.textContent.includes('恢复未确认'));
    assert.equal(unverifiedHint.textContent.includes('已停止'), false);

    // 明窗无停止/继续/单步/读写寄存器/重试入口；全程零 debug.* 调用。
    const pane = document.querySelector('[data-dsl-pane="s1"]');
    for (const selector of ['[data-dsh-debug-records] [data-dsh-debug-record]', '[data-dsh-debug-records]', '[data-dsh-debug-hint]']) {
      for (const node of pane.querySelectorAll(`${selector} button`)) {
        const label = `${node.getAttribute('data-dsl-action') ?? ''} ${node.textContent ?? ''}`;
        assert.equal(/stop|停止|暂停|继续|单步|寄存器|breakpoint|retry|重试/i.test(label), false, `不得出现人工调试控制：${label}`);
      }
    }
    assert.equal(calls.some((call) => call.action.startsWith('debug.')), false, '窗口零 debug.* 调用');
    assert.equal(calls.some((call) => /serial\.write|serial\.read|logs\.read|serial\.raw\.read/.test(call.action)), false, '浏览记录不触发补读/写入');
  } finally {
    dom.window.close();
  }
});
