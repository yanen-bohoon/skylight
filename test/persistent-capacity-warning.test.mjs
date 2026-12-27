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
import { mkdtempSync, rmSync, statSync } from 'node:fs';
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
  const probePath = join(root, 'probe', 'persistent-sessions.json');
  const probe = new PersistentSessionStore({ filePath: probePath, now: tickNow(), fileSystem: noopFsync });
  openEndRound(probe, 0);
  const journalBytes = probe.getStatus().capacity.journalBytes;
  assert.ok(journalBytes > 0, `写入后 journal 字节可观测：${journalBytes}`);
  // 阈值：journal warn = floor(threshold * 0.75)，取略高于 journalBytes 的 compactThreshold 使本次只预警不触发自动压缩。
  const compactThresholdBytes = Math.ceil(journalBytes / PERSISTENT_CAPACITY_BUDGET.journalWarnRatio);
  assert.ok(compactThresholdBytes > journalBytes, 'compactThreshold 必须高于当前 journal 以停留在预警前');

  const warnPath = join(root, 'warn', 'persistent-sessions.json');
  const warnStore = new PersistentSessionStore({
    filePath: warnPath,
    now: tickNow(),
    fileSystem: noopFsync,
    compactThresholdBytes,
  });
  openEndRound(warnStore, 0);
  const warnStatus = warnStore.getStatus();
  assert.equal(warnStatus.capacity.journalBytes, journalBytes);
  assert.equal(warnStatus.capacity.journalBytes, statSync(`${warnPath}.journal`).size, '预警样本写入应实际落盘');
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
  const degradedPath = join(root, 'degraded', 'persistent-sessions.json');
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
  assert.equal(degradedStatus.capacity.journalBytes, statSync(`${degradedPath}.journal`).size, '降级样本写入应实际落盘');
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

test('ADV-006 日志整行写入后 fsync 失败：按实占容量预警而非报 0，重启前后一致', (t) => {
  const root = tempRoot(t);
  const filePath = join(root, 'journal-fsync', 'persistent-sessions.json');
  const journalPath = `${filePath}.journal`;
  const budget = {
    snapshotWarnBytes: 10_000_000,
    snapshotCriticalBytes: 20_000_000,
    operationIndexWarnBytes: 10_000_000,
    operationIndexCriticalBytes: 20_000_000,
  };
  let failFsync = false;
  // 初始化主快照本身约 48 B，取临界阈值高于初始化快照以验证故障增量才越界。
  const snapshotBudget = {
    ...budget,
    snapshotWarnBytes: 100,
    snapshotCriticalBytes: 200,
  };
  const faultFs = {
    fsyncSync() {
      if (failFsync) {
        const error = new Error('injected journal fsync failure');
        error.code = 'EIO';
        throw error;
      }
    },
    statSync: nodeFs.statSync,
  };
  const store = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: faultFs, compactThresholdBytes: 1, capacityBudget: snapshotBudget,
  });
  const beforeBytes = store.getStatus().capacity.journalBytes;
  assert.equal(beforeBytes, 0);

  failFsync = true;
  assert.throws(
    () => store.openRound({
      projectKey: PROJECT,
      objectKey: OBJECT,
      role: 'serial',
      runtimeSessionId: 'rt-journal-fsync',
      operator: { actor: 'agent', kind: 'tool', agent: 'codex' },
      operationId: 'cap-journal-fsync-open',
      at: 1,
    }),
    (error) => error?.code === 'session/persistent-save-failed' && error?.details?.reason === 'journal-sync-failed',
  );
  const actualJournalBytes = statSync(journalPath).size;
  assert.ok(actualJournalBytes > 0, '整行已实际写入日志文件');
  const degraded = store.getStatus();
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.capacity.degraded, true);
  assert.equal(degraded.capacity.level, 'critical', '故障后日志实占越过阈值必须为 critical，不得误报 ok');
  assert.equal(degraded.capacity.journalBytes, actualJournalBytes);
  assert.equal(degraded.capacity.uncertain, false);
  const critical = degraded.capacity.warnings.find((item) => item.code === 'persistent-journal-capacity-critical');
  assert.equal(critical?.level, 'critical');
  assert.equal(critical?.actualBytes, actualJournalBytes);
  assert.equal(critical?.thresholdBytes, 1);

  // 重启按原件恢复：完整日志行可回放，不复用序号；启动中断标记重写主快照并退役已覆盖日志，
  // 此时容量按新主文件实占反映，绝不把故障前的旧值继续当成健康结论。
  const restarted = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: noopFsync, compactThresholdBytes: 1, capacityBudget: snapshotBudget,
  });
  assert.equal(restarted.isDegraded, false);
  assert.equal(restarted.getStatus().sequence, 1, '完整日志行按序回放且未复用序号');
  assert.equal(restarted.getStatus().capacity.snapshotBytes, statSync(filePath).size);
  assert.equal(restarted.getStatus().capacity.journalBytes, 0, '重启退役已覆盖日志后 journal 归零');
  assert.equal(restarted.getStatus().capacity.level, 'critical');
  assert.ok(restarted.getStatus().capacity.warnings.some((item) => item.metric === 'snapshotBytes'));

  // 无法 stat 核实时必须明确标示不确定，不能继续把旧值当成健康值。
  const unknownFs = { fsyncSync: faultFs.fsyncSync, statSync() { throw new Error('stat unavailable'); } };
  const unknownStore = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: unknownFs, compactThresholdBytes: 1, capacityBudget: snapshotBudget,
  });
  assert.equal(unknownStore.isDegraded, false);
  failFsync = true;
  assert.throws(() => unknownStore.openRound({
    projectKey: PROJECT,
    objectKey: OBJECT,
    role: 'serial',
    runtimeSessionId: 'rt-journal-unknown',
    operator: { actor: 'agent', kind: 'tool', agent: 'codex' },
    operationId: 'cap-journal-unknown-open',
    at: 2,
  }));
  const unknownStatus = unknownStore.getStatus();
  assert.equal(unknownStatus.capacity.uncertain, true);
  assert.deepEqual([...unknownStatus.capacity.uncertainMetrics], ['journalBytes']);
  assert.equal(unknownStatus.capacity.level, 'critical', '主文件越界仍报 critical，且额外标示 journal 不确定');
  const unverified = unknownStatus.capacity.warnings.find((item) => item.code === 'persistent-capacity-unverified');
  assert.equal(unverified?.level, 'warning');
  assert.equal(unverified?.actualBytes, null);
});

test('ADV-006 快照 rename 后目标验读失败：按主文件实占预警而非旧值，重启前后一致', (t) => {
  const root = tempRoot(t);
  const filePath = join(root, 'snapshot-verify', 'persistent-sessions.json');
  const budget = {
    snapshotWarnBytes: 100,
    snapshotCriticalBytes: 200,
    operationIndexWarnBytes: 10_000_000,
    operationIndexCriticalBytes: 20_000_000,
  };
  let failTargetVerify = false;
  const faultFs = {
    fsyncSync() {},
    statSync: nodeFs.statSync,
    readFileSync(path, ...args) {
      if (failTargetVerify && path === filePath) {
        const error = new Error('injected target snapshot verify read failure');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.readFileSync(path, ...args);
    },
  };
  const store = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: faultFs, compactThresholdBytes: 1_000_000, capacityBudget: budget,
  });
  // 初始空快照约 48 B，低于阈值 100/200 B：故障前是健康 ok。
  const oldSnapshotBytes = statSync(filePath).size;
  assert.ok(oldSnapshotBytes < 100, `旧快照应低于预警阈值：${oldSnapshotBytes}`);
  assert.equal(store.getStatus().capacity.snapshotBytes, oldSnapshotBytes);
  assert.equal(store.getStatus().capacity.level, 'ok');

  openEndRound(store, 0);
  openEndRound(store, 1);
  assert.equal(store.getStatus().capacity.snapshotBytes, oldSnapshotBytes, '压缩前仍报告已验证旧快照字节');
  failTargetVerify = true;
  assert.throws(
    () => store.compact(),
    (error) => error?.code === 'session/persistent-save-failed' && error?.details?.cause === 'snapshot-verify-failed',
  );
  const actualSnapshotBytes = statSync(filePath).size;
  assert.ok(actualSnapshotBytes > 200, `rename 已替换主文件：${actualSnapshotBytes}`);
  const degraded = store.getStatus();
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.capacity.degraded, true);
  assert.equal(degraded.capacity.snapshotBytes, actualSnapshotBytes, '不得继续报旧快照字节');
  assert.equal(degraded.capacity.level, 'critical');
  assert.equal(degraded.capacity.uncertain, false);
  const critical = degraded.capacity.warnings.find((item) => item.code === 'persistent-snapshot-capacity-critical');
  assert.equal(critical?.level, 'critical');
  assert.equal(critical?.actualBytes, actualSnapshotBytes);
  assert.equal(critical?.thresholdBytes, 200);

  // 重启读回同一主文件：容量与降级恢复语义保持一致。
  const restarted = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: noopFsync, compactThresholdBytes: 1_000_000, capacityBudget: budget,
  });
  assert.equal(restarted.isDegraded, false);
  assert.equal(restarted.getStatus().capacity.snapshotBytes, actualSnapshotBytes);
  assert.equal(restarted.getStatus().capacity.level, 'critical');
  assert.ok(restarted.getStatus().capacity.warnings.some((item) => item.code === 'persistent-snapshot-capacity-critical'));
});

test('ADV-006 重启读文件与 stat 均失败：按可核实大小或不确定标示，恢复重启后与实占一致', (t) => {
  const root = tempRoot(t);
  const budget = {
    snapshotWarnBytes: 100,
    snapshotCriticalBytes: 200,
    operationIndexWarnBytes: 10_000_000,
    operationIndexCriticalBytes: 20_000_000,
  };

  // 故障 A：日志整行写入后 fsync 失败，随后保持 journal 读失败 + stat 不可用重启。
  const journalPath = join(root, 'restart-journal', 'persistent-sessions.json');
  const journalFile = `${journalPath}.journal`;
  let failFsync = false;
  let failJournalRead = false;
  let failStat = false;
  const journalFaultFs = {
    fsyncSync() {
      if (failFsync) {
        const error = new Error('injected journal fsync failure');
        error.code = 'EIO';
        throw error;
      }
    },
    statSync(path) {
      if (failStat) {
        const error = new Error('injected stat failure');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.statSync(path);
    },
    readFileSync(path, ...args) {
      if (failJournalRead && path === journalFile) {
        const error = new Error('injected journal read failure');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.readFileSync(path, ...args);
    },
  };
  const writer = new PersistentSessionStore({
    filePath: journalPath, now: tickNow(), fileSystem: journalFaultFs,
    compactThresholdBytes: 1, capacityBudget: budget,
  });
  failFsync = true;
  assert.throws(() => writer.openRound({
    projectKey: PROJECT, objectKey: OBJECT, role: 'serial',
    runtimeSessionId: 'rt-restart-journal',
    operator: { actor: 'agent', kind: 'tool', agent: 'codex' },
    operationId: 'cap-restart-journal-open', at: 1,
  }));
  const actualJournalBytes = statSync(journalFile).size;
  assert.ok(actualJournalBytes > 200, `日志实占应越过临界阈值：${actualJournalBytes}`);
  failJournalRead = true;
  failStat = true;
  const unreadable = new PersistentSessionStore({
    filePath: journalPath, now: tickNow(), fileSystem: journalFaultFs,
    compactThresholdBytes: 1, capacityBudget: budget,
  });
  const unreadableStatus = unreadable.getStatus();
  assert.equal(unreadableStatus.status, 'degraded');
  assert.equal(unreadableStatus.reason, 'journal-read-failed');
  assert.equal(unreadableStatus.capacity.uncertain, true, '读与 stat 均失败时必须标示不确定，不得报 ok');
  assert.ok(unreadableStatus.capacity.uncertainMetrics.includes('journalBytes'), '日志必须标示不确定');
  assert.equal(unreadableStatus.capacity.level, 'warning');
  assert.ok(unreadableStatus.capacity.warnings.some((item) => item.code === 'persistent-capacity-unverified'));
  failJournalRead = false;
  failStat = false;
  const recovered = new PersistentSessionStore({
    filePath: journalPath, now: tickNow(), fileSystem: noopFsync,
    compactThresholdBytes: 1, capacityBudget: budget,
  });
  assert.equal(recovered.isDegraded, false);
  assert.equal(recovered.getStatus().sequence, 1);
  assert.equal(recovered.getStatus().capacity.level, 'critical');
  assert.ok(recovered.getStatus().capacity.snapshotBytes > 200 || recovered.getStatus().capacity.journalBytes > 200,
    `恢复重启后按实际主快照/日志通报容量：${JSON.stringify(recovered.getStatus().capacity)}`);
  assert.ok(recovered.getStatus().capacity.warnings.some((item) =>
    item.code === 'persistent-journal-capacity-critical' || item.code === 'persistent-snapshot-capacity-critical'));

  // 故障 B：快照 rename 后目标验读失败，随后保持 snapshot 读失败 + stat 不可用重启。
  const snapshotPath = join(root, 'restart-snapshot', 'persistent-sessions.json');
  let failTargetVerify = false;
  let failSnapshotRead = false;
  const snapshotFaultFs = {
    fsyncSync() {},
    statSync(path) {
      if (failStat) {
        const error = new Error('injected stat failure');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.statSync(path);
    },
    readFileSync(path, ...args) {
      if ((failTargetVerify || failSnapshotRead) && path === snapshotPath) {
        const error = new Error('injected snapshot read failure');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.readFileSync(path, ...args);
    },
  };
  const snapshotWriter = new PersistentSessionStore({
    filePath: snapshotPath, now: tickNow(), fileSystem: snapshotFaultFs,
    compactThresholdBytes: 1_000_000, capacityBudget: budget,
  });
  openEndRound(snapshotWriter, 0);
  openEndRound(snapshotWriter, 1);
  failTargetVerify = true;
  assert.throws(() => snapshotWriter.compact());
  const actualSnapshotBytes = statSync(snapshotPath).size;
  assert.ok(actualSnapshotBytes > 200, `主快照实占应越过临界阈值：${actualSnapshotBytes}`);
  failSnapshotRead = true;
  failStat = true;
  const unreadableSnapshot = new PersistentSessionStore({
    filePath: snapshotPath, now: tickNow(), fileSystem: snapshotFaultFs,
    compactThresholdBytes: 1_000_000, capacityBudget: budget,
  });
  const snapshotStatus = unreadableSnapshot.getStatus();
  assert.equal(snapshotStatus.status, 'degraded');
  assert.equal(snapshotStatus.reason, 'snapshot-read-failed');
  assert.equal(snapshotStatus.capacity.uncertain, true, '主快照读与 stat 均失败时必须标示不确定');
  assert.ok(snapshotStatus.capacity.uncertainMetrics.includes('snapshotBytes'), '主快照必须标示不确定');
  assert.equal(snapshotStatus.capacity.level, 'warning');
  assert.ok(snapshotStatus.capacity.warnings.some((item) => item.code === 'persistent-capacity-unverified'));
  failSnapshotRead = false;
  failStat = false;
  const snapshotRecovered = new PersistentSessionStore({
    filePath: snapshotPath, now: tickNow(), fileSystem: noopFsync,
    compactThresholdBytes: 1_000_000, capacityBudget: budget,
  });
  assert.equal(snapshotRecovered.isDegraded, false);
  assert.equal(snapshotRecovered.getStatus().sequence, 4, '压缩由 open/end 与 journal 共同推进序号');
  assert.equal(snapshotRecovered.getStatus().capacity.snapshotBytes, actualSnapshotBytes);
  assert.equal(snapshotRecovered.getStatus().capacity.level, 'critical');

  // 正常首次启动（文件不存在）不得把 0 B 误报为不确定或告警。
  const freshPath = join(root, 'fresh', 'persistent-sessions.json');
  let failFreshStat = true;
  const freshFs = {
    fsyncSync() {},
    statSync(path) {
      if (failFreshStat) {
        const error = new Error('injected stat failure');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.statSync(path);
    },
  };
  const fresh = new PersistentSessionStore({
    filePath: freshPath, now: tickNow(), fileSystem: freshFs,
    compactThresholdBytes: 1, capacityBudget: budget,
  });
  failFreshStat = false;
  assert.equal(fresh.isDegraded, false);
  assert.equal(fresh.getStatus().capacity.level, 'ok');
  assert.equal(fresh.getStatus().capacity.uncertain, false);
  assert.equal(fresh.getStatus().capacity.warnings.length, 0);
});

test('ADV-006 existsSync 持续抛错：构造器不中断只读降级，双文件分别核实容量或标示不确定', (t) => {
  const root = tempRoot(t);
  const budget = {
    snapshotWarnBytes: 100,
    snapshotCriticalBytes: 200,
    operationIndexWarnBytes: 10_000_000,
    operationIndexCriticalBytes: 20_000_000,
  };
  const filePath = join(root, 'exists-fault', 'persistent-sessions.json');
  const journalPath = `${filePath}.journal`;
  // 先构建一份同时存在主快照与日志的库（快照 48 B、日志 1980 B）。
  const base = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: noopFsync,
    compactThresholdBytes: 1_000_000, capacityBudget: budget,
  });
  openEndRound(base, 0);
  openEndRound(base, 1);
  const snapshotBytes = statSync(filePath).size;
  const journalBytes = statSync(journalPath).size;
  assert.ok(snapshotBytes < 100, `主快照应低于预警阈值：${snapshotBytes}`);
  assert.ok(journalBytes > 200, `日志应越过临界阈值：${journalBytes}`);

  for (const target of ['snapshot', 'journal']) {
    for (const statAvailable of [true, false]) {
      let failStat = !statAvailable;
      const faultFs = {
        fsyncSync() {},
        statSync(path) {
          if (failStat) {
            const error = new Error('injected stat failure');
            error.code = 'EIO';
            throw error;
          }
          return nodeFs.statSync(path);
        },
        existsSync(path) {
          if ((target === 'snapshot' && path === filePath) || (target === 'journal' && path === journalPath)) {
            const error = new Error(`injected existsSync failure for ${target}`);
            error.code = 'EIO';
            throw error;
          }
          return nodeFs.existsSync(path);
        },
      };
      const store = new PersistentSessionStore({
        filePath, now: tickNow(), fileSystem: faultFs,
        compactThresholdBytes: 100, capacityBudget: budget,
      });
      // 构造器必须保持只读降级，不因诊断路径二次调用 existsSync 而抛出。
      assert.equal(store.isDegraded, true);
      assert.equal(store.getStatus().reason,
        target === 'snapshot' ? 'snapshot-read-failed' : 'journal-read-failed',
        '必须保留原始降级原因');
      const capacity = store.getStatus().capacity;
      assert.equal(capacity.degraded, true);
      if (statAvailable) {
        assert.equal(capacity.uncertain, false, `${target} existsSync 抛错但 stat 可用时不应标示不确定`);
        assert.equal(capacity.snapshotBytes, snapshotBytes);
        assert.equal(capacity.journalBytes, journalBytes);
        assert.equal(capacity.level, 'critical', '日志实占越过阈值必须 critical');
        assert.ok(capacity.warnings.some((item) => item.code === 'persistent-journal-capacity-critical'));
      } else {
        assert.equal(capacity.uncertain, true, `${target} existsSync 与 stat 均失败时必须标示不确定`);
        assert.equal(capacity.level, 'warning');
        assert.ok(capacity.warnings.some((item) => item.code === 'persistent-capacity-unverified'));
      }
    }
  }
});

test('ADV-006 启动快照读取失败提前返回时仍独立核实日志实占，正常新库不误报', (t) => {
  const root = tempRoot(t);
  const budget = {
    snapshotWarnBytes: 100,
    snapshotCriticalBytes: 200,
    operationIndexWarnBytes: 10_000_000,
    operationIndexCriticalBytes: 20_000_000,
  };
  const filePath = join(root, 'cross-fault', 'persistent-sessions.json');
  const journalPath = `${filePath}.journal`;
  const base = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: noopFsync,
    compactThresholdBytes: 1_000_000, capacityBudget: budget,
  });
  openEndRound(base, 0);
  openEndRound(base, 1);
  const snapshotBytes = statSync(filePath).size;
  const journalBytes = statSync(journalPath).size;
  assert.ok(snapshotBytes < 100, `主快照应低于预警阈值：${snapshotBytes}`);
  assert.ok(journalBytes > 200, `日志应越过临界阈值：${journalBytes}`);

  let failSnapshotRead = false;
  let failJournalRead = false;
  const faultFs = {
    fsyncSync() {},
    statSync: nodeFs.statSync,
    readFileSync(path, ...args) {
      if (failSnapshotRead && path === filePath) {
        const error = new Error('injected snapshot read failure');
        error.code = 'EIO';
        throw error;
      }
      if (failJournalRead && path === journalPath) {
        const error = new Error('injected journal read failure');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.readFileSync(path, ...args);
    },
  };

  // 仅快照读失败：不得掩盖仍可核实的日志 1980 B 超限。
  failSnapshotRead = true;
  const snapshotFailed = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: faultFs,
    compactThresholdBytes: 1, capacityBudget: budget,
  });
  assert.equal(snapshotFailed.getStatus().reason, 'snapshot-read-failed');
  assert.equal(snapshotFailed.getStatus().capacity.snapshotBytes, snapshotBytes);
  assert.equal(snapshotFailed.getStatus().capacity.journalBytes, journalBytes);
  assert.equal(snapshotFailed.getStatus().capacity.level, 'critical');
  assert.equal(snapshotFailed.getStatus().capacity.uncertain, false);
  assert.ok(snapshotFailed.getStatus().capacity.warnings.some((item) => item.code === 'persistent-journal-capacity-critical'));
  failSnapshotRead = false;

  // 仅日志读失败：不得掩盖已验证主快照字节。
  failJournalRead = true;
  const journalFailed = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: faultFs,
    compactThresholdBytes: 100, capacityBudget: budget,
  });
  assert.equal(journalFailed.getStatus().reason, 'journal-read-failed');
  assert.equal(journalFailed.getStatus().capacity.snapshotBytes, snapshotBytes);
  assert.equal(journalFailed.getStatus().capacity.journalBytes, journalBytes);
  assert.equal(journalFailed.getStatus().capacity.level, 'critical');
  assert.equal(journalFailed.getStatus().capacity.uncertain, false);
  assert.ok(journalFailed.getStatus().capacity.warnings.some((item) => item.code === 'persistent-journal-capacity-critical'));

  // 两文件同时读失败：两侧都按 stat 实占预警。
  failSnapshotRead = true;
  const bothFailed = new PersistentSessionStore({
    filePath, now: tickNow(), fileSystem: faultFs,
    compactThresholdBytes: 100, capacityBudget: budget,
  });
  assert.equal(bothFailed.getStatus().reason, 'snapshot-read-failed');
  assert.equal(bothFailed.getStatus().capacity.snapshotBytes, snapshotBytes);
  assert.equal(bothFailed.getStatus().capacity.journalBytes, journalBytes);
  assert.equal(bothFailed.getStatus().capacity.level, 'critical');
  assert.equal(bothFailed.getStatus().capacity.uncertain, false);
  failSnapshotRead = false;
  failJournalRead = false;

  // 正常新库（文件不存在）仍为 ok、不误报。
  const freshPath = join(root, 'cross-fresh', 'persistent-sessions.json');
  const fresh = new PersistentSessionStore({
    filePath: freshPath, now: tickNow(), fileSystem: noopFsync,
    compactThresholdBytes: 1, capacityBudget: budget,
  });
  assert.equal(fresh.isDegraded, false);
  assert.equal(fresh.getStatus().capacity.level, 'ok');
  assert.equal(fresh.getStatus().capacity.uncertain, false);
  assert.equal(fresh.getStatus().capacity.warnings.length, 0);
});
