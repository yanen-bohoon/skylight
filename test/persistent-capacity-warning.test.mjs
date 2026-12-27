/**
 * item 204 / ADV-006：持久会话快照容量可观测预警语义回归。
 *
 * 复用 item 201 的 100k/1M 操作量化证据（host/persistent-session-store.js 顶部常量注释），
 * 本文件只验证容量状态/阈值/预警语义与 IPC 可观测性，不接真机、不烧录、不开窗。
 * 全部离线；临时目录由 t.after 清理。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PERSISTENT_CAPACITY_BUDGET,
  PersistentSessionStore,
  persistentSessionFilePath,
} from '../host/persistent-session-store.js';
import { actionHarness } from './action-harness.mjs';

const PROJECT = 'capacity-warning-project';
const OBJECT = 'serial:stable:BOARD-CAPACITY';
const noopFsync = Object.freeze({ fsyncSync() {} });

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'skylight-capacity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function tickNow(start = 5_000_000_000_000) {
  let tick = start;
  return () => (tick += 1);
}

function openEndRound(store, index) {
  const opened = store.openRound({
    projectKey: PROJECT,
    objectKey: OBJECT,
    role: 'serial',
    runtimeSessionId: `rt-cap-${index}`,
    channelId: `rt-cap-${index}:serial`,
    display: { path: 'COM18', baudRate: 115200 },
    operator: { actor: 'agent', kind: 'tool', agent: 'codex' },
    operationId: `cap-open-${index}`,
    at: index * 10 + 1,
  });
  const ended = store.endRound({
    devSessionId: opened.devSessionId,
    roundId: opened.roundId,
    runtimeSessionId: `rt-cap-${index}`,
    actor: 'agent',
    kind: 'tool',
    agent: 'codex',
    reason: 'closed',
    operationId: `cap-end-${index}`,
    at: index * 10 + 2,
  });
  assert.equal(ended.ok, true, `round ${index} end should succeed`);
  return opened;
}

test('ADV-006 默认容量预算与预期运行周期关联，新库容量状态为 ok 且字段完整', (t) => {
  // 预期运行周期：item 201 量化口径 10 万次操作；阈值不得越过 Node 单字符串 512 MiB 天花板。
  assert.equal(PERSISTENT_CAPACITY_BUDGET.expectedRuntimeCycleOperations, 100_000);
  assert.equal(PERSISTENT_CAPACITY_BUDGET.snapshotCeilingBytes, 512 * 1024 * 1024);
  assert.ok(PERSISTENT_CAPACITY_BUDGET.snapshotWarnBytes < PERSISTENT_CAPACITY_BUDGET.snapshotCriticalBytes);
  assert.ok(PERSISTENT_CAPACITY_BUDGET.snapshotCriticalBytes <= PERSISTENT_CAPACITY_BUDGET.snapshotCeilingBytes);
  assert.ok(PERSISTENT_CAPACITY_BUDGET.operationIndexWarnBytes < PERSISTENT_CAPACITY_BUDGET.operationIndexCriticalBytes);
  assert.equal(PERSISTENT_CAPACITY_BUDGET.operationIndexCriticalBytes, 64 * 1024 * 1024, '幂等索引预算沿用 item 201 的 64 MiB');
  assert.equal(PERSISTENT_CAPACITY_BUDGET.journalWarnRatio, 0.75);

  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const store = new PersistentSessionStore({ filePath, now: tickNow(), fileSystem: noopFsync });
  const status = store.getStatus();
  const capacity = status.capacity;
  assert.equal(capacity.level, 'ok');
  assert.equal(capacity.status, 'ok');
  assert.equal(capacity.degraded, false);
  assert.equal(capacity.snapshotBytes > 0, true, '初始化写入主快照后字节可观测');
  assert.equal(capacity.journalBytes, 0);
  assert.equal(capacity.operationIndexEntries, 0);
  assert.equal(capacity.operationIndexBytes, 0);
  assert.equal(capacity.warnings.length, 0);
  assert.deepEqual({ ...capacity.thresholds }, {
    snapshotCeilingBytes: PERSISTENT_CAPACITY_BUDGET.snapshotCeilingBytes,
    snapshotWarnBytes: PERSISTENT_CAPACITY_BUDGET.snapshotWarnBytes,
    snapshotCriticalBytes: PERSISTENT_CAPACITY_BUDGET.snapshotCriticalBytes,
    operationIndexWarnBytes: PERSISTENT_CAPACITY_BUDGET.operationIndexWarnBytes,
    operationIndexCriticalBytes: PERSISTENT_CAPACITY_BUDGET.operationIndexCriticalBytes,
    journalWarnBytes: 48 * 1024 * 1024,
    journalCriticalBytes: 64 * 1024 * 1024,
  });
  assert.equal(capacity.expectedRuntimeCycle.operations, 100_000);
  assert.match(capacity.expectedRuntimeCycle.basis, /item-201/);

  const memoryStore = new PersistentSessionStore({ filePath: null, now: tickNow(), fileSystem: noopFsync });
  const memoryCapacity = memoryStore.getStatus().capacity;
  assert.equal(memoryCapacity.level, 'ok');
  assert.equal(memoryCapacity.snapshotBytes, 0);
});

test('ADV-006 快照/幂等索引跨预警与严重阈值时给出可观测 warning/critical 且经 sessions.list 透出', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const base = new PersistentSessionStore({ filePath, now: tickNow(), fileSystem: noopFsync });
  for (let index = 0; index < 3; index += 1) openEndRound(base, index);
  assert.equal(base.compact(), true);
  const baseline = base.getStatus();
  const snapshotBytes = baseline.capacity.snapshotBytes;
  const indexBytes = baseline.capacity.operationIndexBytes;
  assert.ok(snapshotBytes > 200, `快照字节应可观测：${snapshotBytes}`);
  assert.equal(baseline.capacity.operationIndexEntries, 6, '3 轮 open/end 各登记显式幂等键');
  assert.ok(indexBytes > 0, '幂等索引字节应可观测');
  assert.equal(baseline.capacity.level, 'ok', '默认预算下小样本不误报');

  // 按实测值设置自定义阈值：重开同一快照即可确定性验证阈值边界语义。
  const warningStore = new PersistentSessionStore({
    filePath,
    now: tickNow(),
    fileSystem: noopFsync,
    capacityBudget: {
      snapshotWarnBytes: snapshotBytes,
      snapshotCriticalBytes: snapshotBytes + 1024,
      operationIndexWarnBytes: indexBytes,
      operationIndexCriticalBytes: indexBytes + 1024,
    },
  });
  const warningCapacity = warningStore.getStatus().capacity;
  assert.equal(warningStore.isDegraded, false);
  assert.equal(warningCapacity.snapshotBytes, snapshotBytes);
  assert.equal(warningCapacity.operationIndexBytes, indexBytes);
  assert.equal(warningCapacity.level, 'warning');
  assert.equal(warningCapacity.warnings.length, 2);
  const snapshotWarning = warningCapacity.warnings.find((item) => item.metric === 'snapshotBytes');
  const indexWarning = warningCapacity.warnings.find((item) => item.metric === 'operationIndexBytes');
  assert.equal(snapshotWarning?.level, 'warning');
  assert.equal(snapshotWarning?.actualBytes, snapshotBytes);
  assert.equal(snapshotWarning?.thresholdBytes, snapshotBytes);
  assert.equal(snapshotWarning?.expectedRuntimeCycleOperations, 100_000);
  assert.equal(snapshotWarning?.code, 'persistent-snapshot-capacity-warning');
  assert.equal(indexWarning?.level, 'warning');
  assert.equal(indexWarning?.actualBytes, indexBytes);
  assert.equal(indexWarning?.entries, 6);
  assert.equal(indexWarning?.code, 'persistent-operation-index-warning');
  assert.equal(warningCapacity.expectedRuntimeCycle.operations, 100_000);

  // 可观测面：sessions.list 的 persistentStorage 原样带出容量语义，不另藏字段。
  const actions = actionHarness({
    services: {
      sessions: {
        listSessions: () => [],
        listPersistentSessions: () => [],
        persistentStorageStatus: () => warningStore.getStatus(),
      },
    },
    now: tickNow(),
  });
  const token = actions.tokenForProject(PROJECT, 'cli');
  const listed = await actions.call('sessions.list', {}, { token });
  assert.equal(listed.ok, true);
  assert.equal(listed.value.persistentStorage.capacity.level, 'warning');
  assert.equal(listed.value.persistentStorage.capacity.warnings.length, 2);
  assert.equal(listed.value.persistentStorage.capacity.operationIndexEntries, 6);

  const criticalStore = new PersistentSessionStore({
    filePath,
    now: tickNow(),
    fileSystem: noopFsync,
    capacityBudget: {
      snapshotWarnBytes: 1,
      snapshotCriticalBytes: snapshotBytes,
      operationIndexWarnBytes: 1,
      operationIndexCriticalBytes: indexBytes,
    },
  });
  const criticalCapacity = criticalStore.getStatus().capacity;
  assert.equal(criticalCapacity.level, 'critical');
  assert.equal(criticalCapacity.status, 'critical');
  const snapshotCritical = criticalCapacity.warnings.find((item) => item.metric === 'snapshotBytes');
  const indexCritical = criticalCapacity.warnings.find((item) => item.metric === 'operationIndexBytes');
  assert.equal(snapshotCritical?.level, 'critical');
  assert.equal(snapshotCritical?.code, 'persistent-snapshot-capacity-critical');
  assert.equal(indexCritical?.level, 'critical');
  assert.equal(indexCritical?.code, 'persistent-operation-index-critical');
  assert.equal(criticalCapacity.warnings.some((item) => item.level === 'warning'), false, '超过严重阈值不再重复报 warning');
});

test('ADV-006 journal 预警随压缩复位；压缩失败降级时 journal 达到严重阈值', (t) => {
  const root = tempRoot(t);
  const probePath = persistentSessionFilePath({ logsDir: join(root, 'probe') });
  const probe = new PersistentSessionStore({ filePath: probePath, now: tickNow(), fileSystem: noopFsync });
  openEndRound(probe, 0);
  const journalBytes = probe.getStatus().capacity.journalBytes;
  assert.ok(journalBytes > 0, `写入后 journal 字节可观测：${journalBytes}`);
  // 阈值：journal warn = floor(threshold * 0.75)，取略高于 journalBytes 的 compactThreshold 使本次只预警不触发自动压缩。
  const compactThresholdBytes = Math.ceil(journalBytes / PERSISTENT_CAPACITY_BUDGET.journalWarnRatio);
  assert.ok(compactThresholdBytes > journalBytes, 'compactThreshold 必须高于当前 journal 以停留在预警前');

  const warnPath = persistentSessionFilePath({ logsDir: join(root, 'warn') });
  const warnStore = new PersistentSessionStore({
    filePath: warnPath,
    now: tickNow(),
    fileSystem: noopFsync,
    compactThresholdBytes,
  });
  openEndRound(warnStore, 0);
  const warnStatus = warnStore.getStatus();
  assert.equal(warnStatus.capacity.journalBytes, journalBytes);
  assert.equal(warnStatus.capacity.thresholds.journalCriticalBytes, compactThresholdBytes);
  assert.equal(warnStatus.capacity.thresholds.journalWarnBytes,
    Math.floor(compactThresholdBytes * PERSISTENT_CAPACITY_BUDGET.journalWarnRatio));
  const journalWarning = warnStatus.capacity.warnings.find((item) => item.metric === 'journalBytes');
  assert.equal(journalWarning?.level, 'warning');
  assert.equal(journalWarning?.code, 'persistent-journal-capacity-warning');
  assert.equal(journalWarning?.thresholdBytes, warnStatus.capacity.thresholds.journalWarnBytes);
  assert.equal(warnStore.isDegraded, false, '仅预警不降级');

  assert.equal(warnStore.compact(), true);
  const afterCompact = warnStore.getStatus();
  assert.equal(afterCompact.capacity.journalBytes, 0);
  assert.equal(afterCompact.capacity.warnings.some((item) => item.metric === 'journalBytes'), false, '压缩后 journal 预警复位');

  // 压缩失败降级：journal 已越过 critical 阈值仍保留，容量状态给出严重预警且保持不可写。
  let failRename = false;
  const faultFs = {
    fsyncSync() {},
    renameSync(from, to) {
      if (failRename) {
        const error = new Error('injected snapshot rename failure');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.renameSync(from, to);
    },
  };
  const degradedPath = persistentSessionFilePath({ logsDir: join(root, 'degraded') });
  const degradedStore = new PersistentSessionStore({
    filePath: degradedPath,
    now: tickNow(),
    fileSystem: faultFs,
    compactThresholdBytes: 1,
  });
  assert.equal(degradedStore.isDegraded, false);
  failRename = true;
  degradedStore.openRound({
    projectKey: PROJECT,
    objectKey: OBJECT,
    role: 'serial',
    runtimeSessionId: 'rt-degraded',
    operator: { actor: 'agent', kind: 'tool', agent: 'codex' },
    operationId: 'cap-degraded-open',
    at: 1,
  });
  const degradedStatus = degradedStore.getStatus();
  assert.equal(degradedStatus.status, 'degraded');
  assert.equal(degradedStatus.writable, false);
  assert.equal(degradedStatus.capacity.degraded, true);
  assert.equal(degradedStatus.capacity.level, 'critical');
  assert.equal(degradedStatus.capacity.warnings.some((item) => item.code === 'persistent-journal-capacity-critical'), true);
  assert.throws(() => degradedStore.compact(), (error) => error?.code === 'session/persistent-degraded');
});

test('ADV-006 容量预算配置校验与预期周期显式传递', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const store = new PersistentSessionStore({
    filePath,
    now: tickNow(),
    fileSystem: noopFsync,
    capacityBudget: { expectedRuntimeCycleOperations: 250_000 },
  });
  const capacity = store.getStatus().capacity;
  assert.equal(capacity.expectedRuntimeCycle.operations, 250_000);

  for (const bad of [
    'not-an-object',
    { snapshotWarnBytes: 0 },
    { snapshotWarnBytes: 10, snapshotCriticalBytes: 5 },
    { operationIndexWarnBytes: 10, operationIndexCriticalBytes: 5 },
    { journalWarnRatio: 0 },
    { journalWarnRatio: 1.5 },
    { expectedRuntimeCycleOperations: 0 },
    { snapshotCeilingBytes: 100, snapshotWarnBytes: 60, snapshotCriticalBytes: 120 },
  ]) {
    assert.throws(
      () => new PersistentSessionStore({ filePath: null, capacityBudget: bad }),
      TypeError,
      `非法 capacityBudget 必须拒绝：${JSON.stringify(bad)}`,
    );
  }
});
