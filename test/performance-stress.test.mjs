/**
 * item 204：性能压测分层（PR 快速层 / 夜间压力层 / 发布前长测层，失败种子可重放）。
 *
 * 全部离线（临时目录 / 进程内假探针 / 假适配器），不接真机、不烧录、不开窗。
 * 覆盖：
 *   - ADV-006：持久会话 10 万 / 100 万操作快照容量量化（快照字节、幂等索引字节、
 *     压缩耗时、重启耗时），核对 item 201 证据与容量预警阈值；当前 10 万显式操作
 *     幂等索引低于 64 MiB 预算，不预先收敛索引；1M 整份快照边界复用 item 201 证据，
 *     不预改分段快照。
 *   - ADV-003：发现选择缓存重复注册/注销下的缓存增长与回查扫描成本量化，验证
 *     随可信客户端注销回收后有界（不清除存活选择、不绕过身份复核）。
 *     实测 2000 轮注册/发现/注销：修复前注销后滞留 2000 条，存活客户端回查每次扫 2001 条；
 *     随注销回收后滞留 0 条，回查每次只扫 1 条。
 *   - ADV-005：终态清理与有界资源回归已由 item 203（test/sleep-reconnect-sequence.test.mjs）
 *     落地，本文件不重复实现，仅在报告复用其证据。
 *
 * 确定性种子与分层（同一份测试代码，按环境变量选择规模）：
 *   - `SKYLIGHT_PERF_ID=P1|P2|P3|P4`、`SKYLIGHT_PERF_SEED=<uint32>`、`SKYLIGHT_PERF_CASE=<caseIndex>`
 *     单种子重放必须同时给 ID/SEED/CASE，且 caseIndex/seed 必须与固定种子表逐项一致；
 *     失败输出携带完整 replay 命令。
 *   - 快速 PR 层（默认，`SKYLIGHT_PERF_TIER=pr`）：各性质小规模，随 `npm test` 进 PR CI；
 *   - 夜间压力层：`SKYLIGHT_PERF_TIER=nightly`（100k 级快照与 2000 次发现缓存循环）；
 *   - 发布前长测层：`SKYLIGHT_PERF_TIER=release`（100 万 state 操作快照 + 10000 次循环）。
 * 场景完全由 (propertyId, caseIndex, seed, tier) 的确定性 PRNG 决定，单种子重放与批量一致。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  PERSISTENT_CAPACITY_BUDGET,
  PersistentSessionStore,
  persistentSessionFilePath,
} from '../host/persistent-session-store.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createActionDispatcher } from '../host/actions.js';
import { ProjectRegistry } from '../host/project-registry.js';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';

const TEST_FILE = 'test/performance-stress.test.mjs';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ID_ENV = 'SKYLIGHT_PERF_ID';
const SEED_ENV = 'SKYLIGHT_PERF_SEED';
const CASE_ENV = 'SKYLIGHT_PERF_CASE';
const TIER_ENV = 'SKYLIGHT_PERF_TIER';
const MASK32 = 0xffffffff;

const PROPERTIES = Object.freeze({
  P1: 1, // ADV-006：10 万级 state 显式操作快照/索引字节、压缩、重启
  P2: 1, // ADV-006：10 万级 open/end 显式操作快照/索引字节、压缩、重启
  P3: 1, // ADV-006：100 万级 state 隐式操作（release 长测）容量与预警阈值
  P4: 2, // ADV-003：重复注册/注销发现选择缓存增长与回查成本有界
});
const PROPERTY_IDS = Object.freeze(Object.keys(PROPERTIES));

const TIER_WORKLOADS = Object.freeze({
  pr: Object.freeze({ P1StateOps: 10_000, P2OpenEndOps: 2_000, P3StateOps: 10_000, P4Cycles: 200 }),
  nightly: Object.freeze({ P1StateOps: 100_000, P2OpenEndOps: 100_000, P3StateOps: 100_000, P4Cycles: 2_000 }),
  release: Object.freeze({ P1StateOps: 100_000, P2OpenEndOps: 100_000, P3StateOps: 1_000_000, P4Cycles: 10_000 }),
});

// item 201 运行预算：压缩/重启 < 30s，10 万显式索引 < 64 MiB；Node 单字符串天花板 512 MiB。
const PERF_BUDGET = Object.freeze({
  compactionMaxMs: 30_000,
  restartMaxMs: 30_000,
  operationIndexBudgetBytes: PERSISTENT_CAPACITY_BUDGET.operationIndexCriticalBytes,
  snapshotCeilingBytes: PERSISTENT_CAPACITY_BUDGET.snapshotCeilingBytes,
  snapshotWarnBytes: PERSISTENT_CAPACITY_BUDGET.snapshotWarnBytes,
  snapshotCriticalBytes: PERSISTENT_CAPACITY_BUDGET.snapshotCriticalBytes,
  maxDiscoveryScansPerLookup: 4,
});

const PROJECT = 'perf-stress-project';
const NOOP_FSYNC = Object.freeze({ fsyncSync() {} });

/* ───────────────────────── 确定性种子 / 失败重放 ───────────────────────── */

function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function mix32(value) {
  let x = value >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function parseUint32Env(name, raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return null;
  const parsed = /^0x[0-9a-f]+$/i.test(text)
    ? Number.parseInt(text.slice(2), 16)
    : /^[0-9]+$/.test(text) ? Number.parseInt(text, 10) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MASK32) {
    throw new Error(`${name} 必须是 0..0xFFFFFFFF 的整数，收到 ${JSON.stringify(raw)}`);
  }
  return parsed >>> 0;
}

function readTier() {
  const raw = String(process.env[TIER_ENV] ?? 'pr').trim();
  if (!Object.hasOwn(TIER_WORKLOADS, raw)) {
    throw new Error(`${TIER_ENV} 必须是 ${Object.keys(TIER_WORKLOADS).join('/')} 之一，收到 ${JSON.stringify(raw)}`);
  }
  return raw;
}

function readPropertyId() {
  const raw = String(process.env[ID_ENV] ?? '').trim();
  if (raw === '') return null;
  if (!Object.hasOwn(PROPERTIES, raw)) {
    throw new Error(`${ID_ENV} 必须是 ${PROPERTY_IDS.join('/')} 之一，收到 ${JSON.stringify(raw)}`);
  }
  return raw;
}

const SEED_OVERRIDE = parseUint32Env(SEED_ENV, process.env[SEED_ENV]);
const CASE_OVERRIDE = (() => {
  const raw = String(process.env[CASE_ENV] ?? '').trim();
  if (raw === '') return null;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${CASE_ENV} 必须是非负整数，收到 ${JSON.stringify(raw)}`);
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${CASE_ENV} 超出安全整数范围`);
  return parsed;
})();
const PROPERTY_OVERRIDE = readPropertyId();
const TIER = readTier();
const WORKLOAD = TIER_WORKLOADS[TIER];

if ((SEED_OVERRIDE === null) !== (CASE_OVERRIDE === null)) {
  throw new Error(`${SEED_ENV} 与 ${CASE_ENV} 必须成对提供`);
}
if (SEED_OVERRIDE !== null && PROPERTY_OVERRIDE === null) {
  throw new Error(`单种子重放必须同时提供 ${ID_ENV}、${SEED_ENV} 与 ${CASE_ENV}`);
}
if (CASE_OVERRIDE !== null && PROPERTY_OVERRIDE === null) {
  throw new Error(`${CASE_ENV} 重放必须同时提供 ${ID_ENV}`);
}

function fixedSeedsFor(propertyId) {
  const count = PROPERTIES[propertyId];
  const base = fnv1a32(`performance-stress/${propertyId}/${TIER}`);
  return Array.from({ length: count }, (_, index) => mix32((base ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0));
}

function replayCommand(propertyId, seed, caseIndex) {
  return `${ID_ENV}=${propertyId} ${SEED_ENV}=${seed} ${CASE_ENV}=${caseIndex} ${TIER_ENV}=${TIER} `
    + `node --test --test-isolation=none ${TEST_FILE}`;
}

function formatReplayFailure(propertyId, seed, caseIndex, message) {
  return `[${propertyId}][tier=${TIER}][seed=${seed}][caseIndex=${caseIndex}] ${message}\n`
    + `replay: ${replayCommand(propertyId, seed, caseIndex)}`;
}

function createRng(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => {
      assert.equal(Number.isInteger(min) && Number.isInteger(max) && max >= min, true, `bad rng range ${min}..${max}`);
      return min + Math.floor(next() * (max - min + 1));
    },
    chance: (probability) => next() < probability,
    pick: (list) => list[Math.floor(next() * list.length)],
  };
}

let replayTargetExecutedCount = 0;
let replayTargetCaseRuns = 0;
after(() => {
  if (SEED_OVERRIDE === null && PROPERTY_OVERRIDE === null) return;
  assert.equal(replayTargetExecutedCount, 1,
    `显式重放目标未执行：${ID_ENV}=${PROPERTY_OVERRIDE ?? '<all>'} ${SEED_ENV}=${SEED_OVERRIDE ?? '<all>'} `
    + `${CASE_ENV}=${CASE_OVERRIDE ?? '<all>'} ${TIER_ENV}=${TIER}`);
  if (SEED_OVERRIDE !== null) {
    assert.equal(replayTargetCaseRuns, 1,
      `单种子目标未执行到完成：${replayCommand(PROPERTY_OVERRIDE, SEED_OVERRIDE, CASE_OVERRIDE)}`);
  }
});

function skipUnlessSelected(t, propertyId) {
  if (PROPERTY_OVERRIDE !== null && PROPERTY_OVERRIDE !== propertyId) {
    t.skip(`仅运行显式目标 ${PROPERTY_OVERRIDE}`);
    return true;
  }
  return false;
}

async function runProperty(propertyId, body) {
  if (PROPERTY_OVERRIDE !== null && PROPERTY_OVERRIDE !== propertyId) return;
  let cases;
  if (SEED_OVERRIDE !== null) {
    const table = fixedSeedsFor(propertyId);
    assert.equal(CASE_OVERRIDE < table.length, true,
      `${CASE_ENV}=${CASE_OVERRIDE} 超出 ${propertyId}/${TIER} 种子表长度 ${table.length}`);
    assert.equal(table[CASE_OVERRIDE], SEED_OVERRIDE,
      `${SEED_ENV}=${SEED_OVERRIDE} 与 ${propertyId}/${TIER} 在 ${CASE_ENV}=${CASE_OVERRIDE} 的固定种子 `
      + `${table[CASE_OVERRIDE]} 不一致；拒绝静默换场景`);
    cases = [{ caseIndex: CASE_OVERRIDE, seed: SEED_OVERRIDE }];
  } else {
    cases = fixedSeedsFor(propertyId).map((seed, caseIndex) => ({ caseIndex, seed }));
  }
  if (PROPERTY_OVERRIDE === propertyId) replayTargetExecutedCount += 1;
  for (const { seed, caseIndex } of cases) {
    const rng = createRng(seed);
    try {
      await body({ propertyId, seed, caseIndex, rng, tier: TIER });
    } catch (error) {
      const original = error instanceof Error ? error : new Error(String(error));
      const wrapped = new Error(formatReplayFailure(propertyId, seed, caseIndex, original.message), { cause: original });
      wrapped.seed = seed;
      wrapped.propertyId = propertyId;
      wrapped.caseIndex = caseIndex;
      wrapped.stack = `${wrapped.name}: ${wrapped.message}\n${original.stack ?? ''}`;
      throw wrapped;
    }
    if (SEED_OVERRIDE !== null) replayTargetCaseRuns += 1;
  }
}

/* ───────────────────────── ADV-006 快照容量量化 ───────────────────────── */

function tickNow(start = 6_000_000_000_000) {
  let tick = start;
  return () => (tick += 1);
}

function withTempRoot(prefix, body) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * 执行快照容量压测：写入 -> 显式压缩 -> 重启恢复，并记录字节/延迟。
 * 与 item 201 同口径：只替换 fsyncSync 为 no-op 隔离物理磁盘延迟，其余真实文件读写与原子替换。
 */
function measureSnapshotWorkload({ root, label, mode, operations, seed }) {
  const filePath = persistentSessionFilePath({ logsDir: join(root, label) });
  const now = tickNow();
  const store = new PersistentSessionStore({
    filePath,
    now,
    fileSystem: NOOP_FSYNC,
    compactThresholdBytes: 64 * 1024 * 1024,
  });
  const objectKey = `serial:stable:PERF-${seed}`;
  const display = { path: 'COM18', baudRate: 115200, topic: `perf-${seed}` };
  const operator = { actor: 'agent', kind: 'tool', agent: `perf-agent-${seed}` };
  const writtenStarted = performance.now();
  let runtimeSessionId = null;
  let devSessionId = null;
  let roundId = null;
  if (mode === 'state-explicit') {
    const opened = store.openRound({
      projectKey: PROJECT, objectKey, role: 'serial',
      runtimeSessionId: `rt-${seed}`, channelId: `rt-${seed}:serial`,
      display, operator, operationId: `open-${seed}`, at: now(),
    });
    runtimeSessionId = `rt-${seed}`;
    devSessionId = opened.devSessionId;
    roundId = opened.roundId;
    for (let index = 0; index < operations; index += 1) {
      const connected = index % 2 === 0;
      const result = store.onRuntimeState({
        runtimeSessionId,
        roundId,
        state: connected ? 'connected' : 'reconnecting',
        generation: index + 1,
        at: now(),
        operationId: `state-${seed}-${index}`,
      });
      assert.equal(result.accepted, true, `state op ${index} 必须被受理`);
    }
    const ended = store.endRound({
      devSessionId,
      roundId,
      runtimeSessionId,
      actor: operator.actor,
      kind: operator.kind,
      agent: operator.agent,
      reason: 'closed',
      operationId: `end-${seed}`,
      at: now(),
    });
    assert.equal(ended.ok, true, 'state 轮次封轮必须成功');
  } else if (mode === 'state-implicit') {
    const opened = store.openRound({
      projectKey: PROJECT, objectKey, role: 'serial',
      runtimeSessionId: `rt-${seed}`, channelId: `rt-${seed}:serial`,
      display, operator, operationId: `open-${seed}`, at: now(),
    });
    runtimeSessionId = `rt-${seed}`;
    devSessionId = opened.devSessionId;
    roundId = opened.roundId;
    for (let index = 0; index < operations; index += 1) {
      const connected = index % 2 === 0;
      const result = store.onRuntimeState({
        runtimeSessionId,
        roundId,
        state: connected ? 'connected' : 'reconnecting',
        generation: index + 1,
        at: now(),
      });
      assert.equal(result.accepted, true, `state op ${index} 必须被受理`);
    }
    const ended = store.endRound({
      devSessionId,
      roundId,
      runtimeSessionId,
      actor: operator.actor,
      kind: operator.kind,
      agent: operator.agent,
      reason: 'closed',
      at: now(),
    });
    assert.equal(ended.ok, true, 'state 隐式轮次封轮必须成功');
  } else if (mode === 'openend-explicit') {
    const rounds = operations / 2;
    for (let index = 0; index < rounds; index += 1) {
      const opened = store.openRound({
        projectKey: PROJECT, objectKey, role: 'serial',
        runtimeSessionId: `rt-${seed}-${index}`, channelId: `rt-${seed}-${index}:serial`,
        display, operator, operationId: `open-${seed}-${index}`, at: now(),
      });
      const ended = store.endRound({
        devSessionId: opened.devSessionId,
        roundId: opened.roundId,
        runtimeSessionId: `rt-${seed}-${index}`,
        actor: operator.actor,
        kind: operator.kind,
        agent: operator.agent,
        reason: 'closed',
        operationId: `end-${seed}-${index}`,
        at: now(),
      });
      assert.equal(ended.ok, true, `round ${index} 必须封轮`);
      devSessionId = opened.devSessionId;
      roundId = opened.roundId;
    }
  } else {
    throw new Error(`unknown workload mode ${mode}`);
  }
  const writtenMs = performance.now() - writtenStarted;
  assert.equal(store.isDegraded, false, `写入后不得降级：${JSON.stringify(store.getStatus())}`);
  const seqBeforeCompact = store.getStatus().sequence;

  const compactStarted = performance.now();
  const compacted = store.compact();
  const compactMs = performance.now() - compactStarted;
  assert.equal(compacted, true, '显式压缩应成功');
  assert.equal(store.isDegraded, false, `压缩后不得降级：${JSON.stringify(store.getStatus())}`);
  const snapshotBytes = statSync(filePath).size;

  const restartStarted = performance.now();
  const restarted = new PersistentSessionStore({ filePath, now: tickNow(), fileSystem: NOOP_FSYNC });
  const restartMs = performance.now() - restartStarted;
  assert.equal(restarted.isDegraded, false, `重启加载不得降级：${JSON.stringify(restarted.getStatus())}`);
  assert.equal(restarted.getStatus().sequence, seqBeforeCompact, '重启后提交序号保持一致');

  const document = JSON.parse(readFileSync(filePath, 'utf8'));
  const operationsIndex = Array.isArray(document.operations) ? document.operations : [];
  // 与 item 201 和 store 容量口径一致：幂等索引字节按快照 operations 紧凑数组计算。
  const indexBytes = operationsIndex.length === 0
    ? 0
    : Buffer.byteLength(JSON.stringify(operationsIndex), 'utf8');
  const capacity = restarted.getStatus().capacity;
  assert.equal(capacity.snapshotBytes, snapshotBytes, '重启后容量状态读取同一快照字节');
  assert.equal(capacity.operationIndexEntries, operationsIndex.length);
  assert.equal(capacity.operationIndexBytes, indexBytes, '容量索引字节应与快照索引记录一致');
  assert.ok(devSessionId !== null && roundId !== null, '应至少存在一轮持久会话');

  // 按场景与种子独立推导预期工作量，不依赖被测实现自行汇报的计数：
  // - state 显式/隐式：1 轮 open + operations 次 state + 1 次 end；
  //   显式索引 = open + operations + end 条，隐式索引仅 open/end 两条；
  // - open/end 显式：operations/2 轮 × (open + end)，索引同为 operations 条。
  const rounds = mode === 'openend-explicit' ? operations / 2 : 1;
  const expectedSequence = mode === 'openend-explicit' ? operations : operations + 2;
  const expectedIndexEntries = mode === 'state-implicit' ? 2
    : (mode === 'openend-explicit' ? operations : operations + 2);
  // 每个 state 变更产生一条有效事件，与是否登记显式幂等键无关。
  const expectedEvents = mode === 'openend-explicit' ? operations : operations + 2;
  assert.equal(document.seq, expectedSequence,
    `${label}: 快照序号应等于独立推导的提交次数 ${expectedSequence}，实测 ${document.seq}`);
  assert.equal(store.getStatus().sequence, expectedSequence,
    `${label}: 压缩前序号应等于 ${expectedSequence}`);
  assert.equal(restarted.getStatus().sequence, expectedSequence,
    `${label}: 重启后序号应等于 ${expectedSequence}`);
  assert.equal(operationsIndex.length, expectedIndexEntries,
    `${label}: 幂等索引条目应等于 ${expectedIndexEntries}，实测 ${operationsIndex.length}`);
  const snapshotSessions = Array.isArray(document.sessions) ? document.sessions : [];
  assert.equal(snapshotSessions.length, 1, `${label}: 同对象单会话承载全部轮次`);
  const snapshotRounds = snapshotSessions.reduce(
    (total, session) => total + (Array.isArray(session.rounds) ? session.rounds.length : 0), 0,
  );
  assert.equal(snapshotRounds, rounds, `${label}: 快照轮次数应为 ${rounds}`);
  const snapshotEvents = snapshotSessions.reduce(
    (total, session) => total + (Array.isArray(session.rounds)
      ? session.rounds.reduce((acc, round) => acc + (Array.isArray(round.events) ? round.events.length : 0), 0)
      : 0),
    0,
  );
  assert.equal(snapshotEvents, expectedEvents,
    `${label}: 快照有效事件数应等于 ${expectedEvents}，实测 ${snapshotEvents}`);
  // 重启后核对走摘要/分页读口，避免百万级长测全量 clone 事件放大内存。
  const restartedSummaries = restarted.listSummaries({ scope: null });
  assert.equal(restartedSummaries.length, 1, `${label}: 重启后会话数应为 1`);
  assert.equal(restartedSummaries[0].roundCount, rounds, `${label}: 重启后轮次数应为 ${rounds}`);
  let restartedRounds = 0;
  let restartedEvents = 0;
  for (let offset = 0; ; offset += 200) {
    const page = restarted.getRoundsPage(devSessionId, { scope: null, offset, limit: 200 });
    assert.ok(page !== null, `${label}: 重启后轮次分页应可读`);
    restartedRounds += page.rounds.length;
    restartedEvents += page.rounds.reduce((total, round) => total + round.eventCount, 0);
    if (offset + page.rounds.length >= page.total) break;
  }
  assert.equal(restartedRounds, rounds, `${label}: 重启后分页轮次数应为 ${rounds}`);
  assert.equal(restartedEvents, expectedEvents,
    `${label}: 重启后有效事件数应等于 ${expectedEvents}，实测 ${restartedEvents}`);
  const latestPage = restarted.getRoundsPage(devSessionId, { scope: null, offset: 0, limit: 1 });
  assert.equal(latestPage.rounds[0]?.roundId, roundId, `${label}: 重启后最新轮次（目标轮次）应可读`);
  assert.equal(latestPage.rounds[0]?.eventCount,
    mode === 'openend-explicit' ? 2 : operations + 2,
    `${label}: 目标轮次事件数必须与实际写入操作数一致`);

  return {
    writtenMs,
    compactMs,
    restartMs,
    snapshotBytes,
    indexBytes,
    indexEntries: operationsIndex.length,
    sequence: expectedSequence,
    events: expectedEvents,
    capacity,
  };
}

function assertSnapshotBudgets(metrics, label, { expectIndexUnderBudget = true } = {}) {
  assert.ok(metrics.compactMs < PERF_BUDGET.compactionMaxMs,
    `${label}: 压缩耗时 ${metrics.compactMs.toFixed(1)}ms 超过 ${PERF_BUDGET.compactionMaxMs}ms`);
  assert.ok(metrics.restartMs < PERF_BUDGET.restartMaxMs,
    `${label}: 重启耗时 ${metrics.restartMs.toFixed(1)}ms 超过 ${PERF_BUDGET.restartMaxMs}ms`);
  assert.ok(metrics.snapshotBytes < PERF_BUDGET.snapshotCeilingBytes,
    `${label}: 快照字节 ${metrics.snapshotBytes} 达到 Node 单字符串天花板 ${PERF_BUDGET.snapshotCeilingBytes}`);
  assert.ok(metrics.indexBytes < PERF_BUDGET.operationIndexBudgetBytes,
    `${label}: 幂等索引字节 ${metrics.indexBytes} 超过 item 201 预算 ${PERF_BUDGET.operationIndexBudgetBytes}`);
  if (expectIndexUnderBudget) {
    assert.ok(metrics.indexBytes < PERSISTENT_CAPACITY_BUDGET.operationIndexWarnBytes,
      `${label}: 幂等索引应低于 48 MiB 预警阈值，实测 ${metrics.indexBytes}`);
  }
}

function snapshotDiagnostic(label, metrics, tier) {
  return `${label} tier=${tier} snapshotBytes=${metrics.snapshotBytes} indexBytes=${metrics.indexBytes}`
    + ` indexEntries=${metrics.indexEntries} seq=${metrics.sequence} events=${metrics.events}`
    + ` compactMs=${metrics.compactMs.toFixed(1)}`
    + ` restartMs=${metrics.restartMs.toFixed(1)} capacity=${metrics.capacity.level}`;
}

/* ───────────────────────── P1/P2/P3 ADV-006 ───────────────────────── */

test('P1: ADV-006 state 显式操作快照容量——10 万级字节/幂等索引/压缩/重启在预算内', async (t) => {
  if (skipUnlessSelected(t, 'P1')) return;
  await runProperty('P1', async ({ seed, tier }) => {
    const operations = WORKLOAD.P1StateOps;
    t.diagnostic(`P1 seed=${seed} tier=${tier} state-explicit ops=${operations}`);
    withTempRoot('skylight-perf-p1-', (root) => {
      const metrics = measureSnapshotWorkload({
        root, label: `p1-${seed}`, mode: 'state-explicit', operations, seed,
      });
      t.diagnostic(snapshotDiagnostic('P1', metrics, tier));
      assertSnapshotBudgets(metrics, 'P1');
      assert.equal(metrics.capacity.level, 'ok', `P1 容量应无预警：${JSON.stringify(metrics.capacity)}`);
      assert.equal(metrics.capacity.warnings.length, 0);
      assert.equal(metrics.capacity.expectedRuntimeCycle.operations, 100_000);
      // 10 万显式操作幂等索引远低于预算，按 item 201 口径不预先收敛索引/分段快照。
      assert.ok(metrics.snapshotBytes < PERF_BUDGET.snapshotWarnBytes,
        `P1 10 万级显式快照应低于预警阈值 ${PERF_BUDGET.snapshotWarnBytes}，实测 ${metrics.snapshotBytes}`);
    });
  });
});

test('P2: ADV-006 open/end 显式操作快照容量——10 万级字节/幂等索引/压缩/重启在预算内', async (t) => {
  if (skipUnlessSelected(t, 'P2')) return;
  await runProperty('P2', async ({ seed, tier }) => {
    const operations = WORKLOAD.P2OpenEndOps;
    t.diagnostic(`P2 seed=${seed} tier=${tier} openend-explicit ops=${operations}`);
    withTempRoot('skylight-perf-p2-', (root) => {
      const metrics = measureSnapshotWorkload({
        root, label: `p2-${seed}`, mode: 'openend-explicit', operations, seed,
      });
      t.diagnostic(snapshotDiagnostic('P2', metrics, tier));
      assertSnapshotBudgets(metrics, 'P2');
      assert.equal(metrics.capacity.level, 'ok', `P2 容量应无预警：${JSON.stringify(metrics.capacity)}`);
      assert.equal(metrics.capacity.warnings.length, 0);
      assert.ok(metrics.snapshotBytes < PERF_BUDGET.snapshotWarnBytes,
        `P2 10 万级 open/end 快照应低于预警阈值 ${PERF_BUDGET.snapshotWarnBytes}，实测 ${metrics.snapshotBytes}`);
    });
  });
});

test('P3: ADV-006 state 隐式操作长测——100 万级快照字节/压缩/重启与容量预警阈值联动', async (t) => {
  if (skipUnlessSelected(t, 'P3')) return;
  await runProperty('P3', async ({ seed, tier }) => {
    const operations = WORKLOAD.P3StateOps;
    t.diagnostic(`P3 seed=${seed} tier=${tier} state-implicit ops=${operations}`);
    withTempRoot('skylight-perf-p3-', (root) => {
      const metrics = measureSnapshotWorkload({
        root, label: `p3-${seed}`, mode: 'state-implicit', operations, seed,
      });
      t.diagnostic(snapshotDiagnostic('P3', metrics, tier));
      assertSnapshotBudgets(metrics, 'P3');
      // 容量预警语义与实测字节一致：跨过 warn 阈值必须可见 warning，且不得误报 critical。
      const { capacity } = metrics;
      const snapshotWarning = capacity.warnings.find((item) =>
        item.metric === 'snapshotBytes' && item.code === 'persistent-snapshot-capacity-warning');
      if (metrics.snapshotBytes >= PERF_BUDGET.snapshotWarnBytes) {
        assert.equal(capacity.level, 'warning',
          `快照 ${metrics.snapshotBytes} B 越过预警阈值，容量级别应为 warning：${JSON.stringify(capacity)}`);
        assert.ok(snapshotWarning !== undefined, '快照预警必须可观测');
        assert.equal(snapshotWarning.expectedRuntimeCycleOperations, 100_000);
        assert.equal(snapshotWarning.thresholdBytes, PERF_BUDGET.snapshotWarnBytes);
        assert.equal(snapshotWarning.actualBytes, metrics.snapshotBytes);
      } else {
        assert.equal(capacity.level, 'ok', `未越过预警阈值应保持 ok：${JSON.stringify(capacity)}`);
        assert.equal(capacity.warnings.length, 0);
      }
      assert.ok(metrics.snapshotBytes < PERF_BUDGET.snapshotCriticalBytes,
        `P3 快照应低于严重阈值 ${PERF_BUDGET.snapshotCriticalBytes}，实测 ${metrics.snapshotBytes}`);
      if (tier === 'release') {
        // item 201：100 万 state 隐式快照约 336 MiB（352 MB），介于 warn 256 MiB 与 critical 384 MiB。
        assert.ok(metrics.snapshotBytes > PERF_BUDGET.snapshotWarnBytes,
          `100 万 state 隐式快照应跨过预警阈值，实测 ${metrics.snapshotBytes}`);
        assert.equal(capacity.level, 'warning');
      }
    });
  });
});

/* ───────────────────────── P4 ADV-003 ───────────────────────── */

const DEBUG_FIXTURE_T0 = 1_760_000_000_000;
const FIXED_MAC_OLD = 'CC:68:C7:8D:B4:0C';
const FIXED_MAC_NEW = 'DD:68:C7:8D:B4:1D';

function createDiscoveryHarness(seed) {
  const home = mkdtempSync(join(tmpdir(), 'skylight-perf-discovery-'));
  const clients = new ClientRegistry({
    rootToken: Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + seed) & 0xff)).toString('base64url'),
    now: () => DEBUG_FIXTURE_T0,
  });
  const projectKey = `${PROJECT}-${seed}`;
  let currentProbe = {
    probeRef: 'usb-serial:COM20',
    kind: 'usb-serial-function',
    locator: 'COM20',
    mac: FIXED_MAC_OLD,
    serialNumber: FIXED_MAC_OLD,
    present: true,
    recognized: true,
  };
  const devices = createDeviceService({ now: () => DEBUG_FIXTURE_T0 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    clientRegistry: clients,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => DEBUG_FIXTURE_T0,
    enumerateProbes: async () => [{ ...currentProbe }],
    adapterFactory: () => {
      throw new Error('adapter factory must not be reached for identity-changed probes');
    },
  });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { devices, debugTools },
    now: () => DEBUG_FIXTURE_T0,
  });
  const callDebug = (token, params) => dispatcher.dispatchDebug({
    action: 'debug.session',
    params: { projectKey, ...params },
    client: { kind: 'mcp', pid: 1 },
  }, { token });
  const setProbeMac = (mac) => {
    currentProbe = { ...currentProbe, mac, serialNumber: mac };
  };
  const dispose = async () => {
    await debugTools.dispose().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  };
  return { home, clients, projectKey, debugTools, callDebug, setProbeMac, dispose };
}

test('P4: ADV-003 发现选择缓存随客户端注销回收——重复注册/注销增长与回查扫描成本有界', async (t) => {
  if (skipUnlessSelected(t, 'P4')) return;
  await runProperty('P4', async ({ seed, caseIndex, tier }) => {
    const h = createDiscoveryHarness(seed);
    try {
      const baseAgent = `agent-${seed}-${caseIndex}`;
      const cycles = WORKLOAD.P4Cycles;
      // 重复注册/发现/注销：每一步都建立一条发现选择，注销后不得滞留。
      for (let cycle = 0; cycle < cycles; cycle += 1) {
        const registered = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: `${baseAgent}-${cycle}` });
        const probed = await h.callDebug(registered.token, { action: 'probes' });
        assert.equal(probed.ok, true, `cycle ${cycle} probes failed: ${JSON.stringify(probed)}`);
        assert.equal(probed.value.enumeration.matched, 1);
        assert.equal(probed.value.enumeration.authorized, 1);
        assert.equal(h.clients.revoke(registered.token), true);
        const stats = h.debugTools.stats();
        assert.equal(stats.discoveredSelections, 0,
          `cycle ${cycle}: 注销后不得滞留发现选择，实际 ${stats.discoveredSelections}`);
        if (cycle === cycles - 1) {
          assert.throws(() => h.clients.scopeOf(registered.token),
            (error) => error?.code === 'host/unauthorized', '撤销后的令牌必须拒绝');
        }
      }

      // 存活客户端的选择必须保留：先让 live 在缓存末尾建立选择，再验证其他客户端注销不影响它。
      const live = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: baseAgent });
      const liveProbed = await h.callDebug(live.token, { action: 'probes' });
      assert.equal(liveProbed.ok, true, JSON.stringify(liveProbed));
      assert.equal(h.debugTools.stats().discoveredSelections, 1);
      const other = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: `${baseAgent}-other` });
      const otherProbed = await h.callDebug(other.token, { action: 'probes' });
      assert.equal(otherProbed.ok, true, JSON.stringify(otherProbed));
      assert.equal(h.debugTools.stats().discoveredSelections, 2);
      assert.equal(otherProbed.value.probes[0].mac, FIXED_MAC_OLD);
      assert.equal(h.clients.revoke(other.token), true);
      assert.equal(h.debugTools.stats().discoveredSelections, 1, '注销其他客户端不得清除存活客户端选择');

      // 身份复核回归：活客户端发现后探针物理身份变化必须拒绝，且不得回退到首连放行。
      h.setProbeMac(FIXED_MAC_NEW);
      const rejected = await h.callDebug(live.token, {
        action: 'open',
        requestId: `p4-identity-${seed}`,
        deviceRef: `esp32s3:${FIXED_MAC_NEW}`,
        probeRef: 'usb-serial:COM20',
        profileRef: 'esp32s3',
      });
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.equal(rejected.error.code, 'permission_denied');
      assert.equal(rejected.error.details?.reason, 'probe-identity-changed');
      assert.equal(h.debugTools.stats().discoveredSelections, 1, '存活客户端选择在身份复核后仍保留');

      // 回查成本量化：直查 miss 时按前缀回扫，修复后只扫存活条目，不随历史注销次数线性增长。
      const beforeLookup = h.debugTools.stats().discoveryLookup;
      const lookups = 5;
      for (let index = 0; index < lookups; index += 1) {
        const result = await h.callDebug(live.token, {
          action: 'open',
          requestId: `p4-lookup-${seed}-${index}`,
          deviceRef: `esp32s3:${FIXED_MAC_NEW}`,
          probeRef: 'usb-serial:COM20',
          profileRef: 'esp32s3',
        });
        assert.equal(result.error?.details?.reason, 'probe-identity-changed');
      }
      const afterLookup = h.debugTools.stats().discoveryLookup;
      const deltaLookups = afterLookup.lookups - beforeLookup.lookups;
      const deltaScanned = afterLookup.scannedEntries - beforeLookup.scannedEntries;
      assert.ok(deltaLookups >= lookups, `应发生容量回查：${deltaLookups}`);
      const scansPerLookup = deltaScanned / deltaLookups;
      t.diagnostic(`P4 seed=${seed} caseIndex=${caseIndex} tier=${tier} cycles=${cycles}`
        + ` discoveredSelections=${h.debugTools.stats().discoveredSelections}`
        + ` lookups=${deltaLookups} scannedEntries=${deltaScanned} scansPerLookup=${scansPerLookup.toFixed(2)}`);
      assert.ok(scansPerLookup <= PERF_BUDGET.maxDiscoveryScansPerLookup,
        `回查扫描成本 ${scansPerLookup.toFixed(2)} 条目/次超过预算 ${PERF_BUDGET.maxDiscoveryScansPerLookup}`);

      // 新客户端（重新注册）仍经过身份复核：发现后换板必须拒绝，不能因回收而绕过。
      h.setProbeMac(FIXED_MAC_OLD);
      const fresh = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: `${baseAgent}-fresh` });
      const freshProbed = await h.callDebug(fresh.token, { action: 'probes' });
      assert.equal(freshProbed.ok, true, JSON.stringify(freshProbed));
      h.setProbeMac(FIXED_MAC_NEW);
      const freshRejected = await h.callDebug(fresh.token, {
        action: 'open',
        requestId: `p4-fresh-${seed}`,
        deviceRef: `esp32s3:${FIXED_MAC_NEW}`,
        probeRef: 'usb-serial:COM20',
        profileRef: 'esp32s3',
      });
      assert.equal(freshRejected.ok, false, JSON.stringify(freshRejected));
      assert.equal(freshRejected.error.details?.reason, 'probe-identity-changed');

      // root 轮换清空全部项目令牌时必须一并回收其选择。
      h.clients.rotateRootToken();
      assert.equal(h.debugTools.stats().discoveredSelections, 0, 'root 轮换清空项目令牌后选择缓存必须为空');
    } finally {
      await h.dispose();
    }
  });
});

/* ───────────────────────── 重放元测试 ───────────────────────── */

const RUN_REPLAY_META_TESTS = SEED_OVERRIDE === null && CASE_OVERRIDE === null && PROPERTY_OVERRIDE === null;

function registerReplayMetaTest(name, body) {
  if (RUN_REPLAY_META_TESTS) test(name, body);
}

function childEnv(overrides) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('SKYLIGHT_PERF_')) env[key] = value;
  }
  return { ...env, ...overrides };
}

function runReplayChild(envOverrides, testPattern = null) {
  const args = ['--test', '--test-isolation=none'];
  if (testPattern !== null) args.push(`--test-name-pattern=${testPattern}`);
  args.push(TEST_FILE);
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    env: childEnv(envOverrides),
  });
  return { result, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
}

registerReplayMetaTest('M1 replay 元测试：失败文本携带种子/层级与完整重放命令', () => {
  const seeds = fixedSeedsFor('P4');
  const text = formatReplayFailure('P4', seeds[0], 0, 'boom');
  assert.match(text, new RegExp(`\\[P4\\]\\[tier=${TIER}\\]\\[seed=${seeds[0]}\\]\\[caseIndex=0\\]`));
  assert.match(
    text,
    new RegExp(`replay: ${ID_ENV}=P4 ${SEED_ENV}=${seeds[0]} ${CASE_ENV}=0 ${TIER_ENV}=${TIER} `
      + `node --test --test-isolation=none test\\/performance-stress\\.test\\.mjs`),
  );
});

registerReplayMetaTest('M2 replay 元测试：单种子子进程重放同一性质并拒绝不在固定种子表的换场景', () => {
  const seeds = fixedSeedsFor('P4');
  const replay = runReplayChild({
    [ID_ENV]: 'P4',
    [SEED_ENV]: String(seeds[0]),
    [CASE_ENV]: '0',
    [TIER_ENV]: TIER,
  }, '^P4:');
  assert.equal(replay.result.status, 0, replay.output);
  assert.match(replay.output, /P4: ADV-003 发现选择缓存/);
  assert.doesNotMatch(replay.output, /P1: ADV-006[^\n]*\n\s*ok/, '非目标性质不得执行');

  const mismatch = runReplayChild({
    [ID_ENV]: 'P4',
    [SEED_ENV]: String((seeds[0] + 1) >>> 0),
    [CASE_ENV]: '0',
    [TIER_ENV]: TIER,
  }, '^P4:');
  assert.notEqual(mismatch.result.status, 0, '种子与固定种子表不一致必须拒绝而不是换场景');
  assert.match(mismatch.output, /拒绝静默换场景/);
});

/* ───────────────── P4 在途发现回填竞态（确定性时序） ───────────────── */

function createSuspendedDiscoveryHarness(seed) {
  const home = mkdtempSync(join(tmpdir(), 'skylight-perf-discovery-race-'));
  const clients = new ClientRegistry({
    rootToken: Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + seed) & 0xff)).toString('base64url'),
    now: () => DEBUG_FIXTURE_T0,
  });
  const projectKey = `${PROJECT}-race-${seed}`;
  let releaseEnumeration;
  const enumerationGate = new Promise((resolve) => { releaseEnumeration = resolve; });
  let startedEnumeration;
  const enumerationStarted = new Promise((resolve) => { startedEnumeration = resolve; });
  let currentProbe = {
    probeRef: 'usb-serial:COM21',
    kind: 'usb-serial-function',
    locator: 'COM21',
    mac: FIXED_MAC_OLD,
    serialNumber: FIXED_MAC_OLD,
    present: true,
    recognized: true,
  };
  let holdNextEnumeration = true;
  const devices = createDeviceService({ now: () => DEBUG_FIXTURE_T0 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    clientRegistry: clients,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => DEBUG_FIXTURE_T0,
    enumerateProbes: async () => {
      // 捕获调用时刻的探针快照；只有首个（挂起的旧）请求等待放行，新请求立即完成。
      const snapshot = { ...currentProbe };
      if (holdNextEnumeration) {
        holdNextEnumeration = false;
        startedEnumeration();
        await enumerationGate;
      }
      return [snapshot];
    },
    adapterFactory: () => {
      throw new Error('adapter factory must not be reached for identity-changed probes');
    },
  });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { devices, debugTools },
    now: () => DEBUG_FIXTURE_T0,
  });
  const callDebug = (token, params) => dispatcher.dispatchDebug({
    action: 'debug.session',
    params: { projectKey, ...params },
    client: { kind: 'mcp', pid: 1 },
  }, { token });
  const dispose = async () => {
    releaseEnumeration();
    await debugTools.dispose().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  };
  return {
    home, clients, projectKey, debugTools, callDebug, dispose,
    enumerationStarted,
    releaseEnumeration: () => releaseEnumeration(),
    setProbeMac: (mac) => { currentProbe = { ...currentProbe, mac, serialNumber: mac }; },
  };
}

registerReplayMetaTest('P4-race: 挂起枚举先 revoke 再放行，旧请求不得回填选择缓存', async (t) => {
  const h = createSuspendedDiscoveryHarness(91001);
  try {
    const stale = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: 'race-stale' });
    const pending = h.callDebug(stale.token, { action: 'probes' });
    await h.enumerationStarted;
    assert.equal(h.clients.revoke(stale.token), true);
    assert.equal(h.debugTools.stats().discoveredSelections, 0);
    h.releaseEnumeration();
    const result = await pending;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(h.debugTools.stats().discoveredSelections, 0, '注销后放行的旧枚举不得从 0 回填到 1');
    assert.equal(h.debugTools.stats().discoveryLookup.staleWritebacksRejected, 1, '旧注册回填必须被拒绝并计数');
  } finally {
    await h.dispose();
  }
});

registerReplayMetaTest('P4-race: 挂起枚举先 dispose 再放行，旧请求不得回填选择缓存', async (t) => {
  const h = createSuspendedDiscoveryHarness(91002);
  try {
    const stale = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: 'race-dispose' });
    const pending = h.callDebug(stale.token, { action: 'probes' });
    await h.enumerationStarted;
    // 不撤销令牌：即使调用方注册仍然有效，服务已 dispose 也不得回填。
    await h.debugTools.dispose();
    assert.equal(h.debugTools.stats().discoveredSelections, 0);
    h.releaseEnumeration();
    const result = await pending;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(h.debugTools.stats().discoveredSelections, 0, '服务关闭后放行的旧枚举不得回填选择缓存');
    assert.equal(h.debugTools.stats().discoveryLookup.staleWritebacksRejected, 1);
  } finally {
    await h.dispose();
  }
});

registerReplayMetaTest('P4-race: root 轮换复用 clientId 1 后旧请求不得覆盖新选择且身份复核仍有效', async (t) => {
  const h = createSuspendedDiscoveryHarness(91003);
  try {
    const stale = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: 'race-old' });
    assert.equal(stale.clientId, 1);
    const pending = h.callDebug(stale.token, { action: 'probes' });
    await h.enumerationStarted;
    h.clients.rotateRootToken();
    assert.equal(h.debugTools.stats().discoveredSelections, 0);

    const fresh = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: 'race-new' });
    assert.equal(fresh.clientId, stale.clientId, '轮换后 clientId 会复用，不能仅凭 ID 判定同一注册');
    h.setProbeMac(FIXED_MAC_NEW);
    const freshProbed = await h.callDebug(fresh.token, { action: 'probes' });
    assert.equal(freshProbed.ok, true, JSON.stringify(freshProbed));
    assert.equal(freshProbed.value.probes[0].mac, FIXED_MAC_NEW);
    assert.equal(h.debugTools.stats().discoveredSelections, 1);

    // 放行旧请求（携带旧 MAC），不得回填或覆盖新调用方的新 MAC 选择。
    h.releaseEnumeration();
    const staleResult = await pending;
    assert.equal(staleResult.ok, true, JSON.stringify(staleResult));
    assert.equal(h.debugTools.stats().discoveredSelections, 1, '旧枚举不得把缓存从 1 变成 2');
    assert.equal(h.debugTools.stats().discoveryLookup.staleWritebacksRejected, 1);

    // 新调用方的选择值必须仍是新 MAC：当前探针若回到旧 MAC 必须拒绝，而不是匹配到旧请求回填的旧值。
    h.setProbeMac(FIXED_MAC_OLD);
    const oldValueRejected = await h.callDebug(fresh.token, {
      action: 'open',
      requestId: 'p4-race-old-overwrite',
      deviceRef: `esp32s3:${FIXED_MAC_OLD}`,
      probeRef: 'usb-serial:COM21',
      profileRef: 'esp32s3',
    });
    assert.equal(oldValueRejected.ok, false, JSON.stringify(oldValueRejected));
    assert.equal(oldValueRejected.error.details?.reason, 'probe-identity-changed',
      '旧请求不得把新选择覆盖回旧 MAC');

    // 存活调用方的身份复核仍有效：已确认的新 MAC 再换板必须拒绝。
    h.setProbeMac('EE:68:C7:8D:B4:3E');
    const rejected = await h.callDebug(fresh.token, {
      action: 'open',
      requestId: 'p4-race-identity',
      deviceRef: 'esp32s3:EE:68:C7:8D:B4:3E',
      probeRef: 'usb-serial:COM21',
      profileRef: 'esp32s3',
    });
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.error.details?.reason, 'probe-identity-changed');
    assert.equal(h.debugTools.stats().discoveredSelections, 1);
  } finally {
    await h.dispose();
  }
});

/* ───────────────── P4 生产分发入口：源码目录发现 → 项目键连接 ───────────────── */

async function createProjectDirDiscoveryHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'skylight-perf-projectdir-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projects = new ProjectRegistry({
    documentStore: new JsonFileDocumentStore({ path: join(home, 'projects.json') }),
    now: () => DEBUG_FIXTURE_T0,
    legacyKeys: async () => [],
  });
  const created = await projects.create({ name: 'Sample', folders: ['C:/src/sample'] });
  const clients = new ClientRegistry({
    rootToken: Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 17 + 5) & 0xff)).toString('base64url'),
    now: () => DEBUG_FIXTURE_T0,
  });
  const projectKey = created.key;
  assert.equal(projectKey, 'Sample', '真实 ProjectRegistry 应注册 Sample 项目键');
  assert.equal(await projects.resolveProjectInput('C:/src/sample'), projectKey);
  let currentProbe = {
    probeRef: 'usb-serial:COM22',
    kind: 'usb-serial-function',
    locator: 'COM22',
    mac: FIXED_MAC_OLD,
    serialNumber: FIXED_MAC_OLD,
    present: true,
    recognized: true,
  };
  const adapterCalls = [];
  const devices = createDeviceService({ now: () => DEBUG_FIXTURE_T0 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    clientRegistry: clients,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => DEBUG_FIXTURE_T0,
    enumerateProbes: async () => [{ ...currentProbe }],
    adapterFactory: ({ target, probe }) => {
      adapterCalls.push({ target, probe });
      return {
        async request(command) {
          return {
            ok: true,
            value: command?.method === 'open'
              ? { mac: probe.mac, cpu0Examined: true, cpu0Reachable: true }
              : { output: 'ok' },
          };
        },
        async close() {},
        stats: () => ({}),
        output: () => '',
        diagnostics: () => ({}),
      };
    },
  });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { devices, debugTools, projects },
    now: () => DEBUG_FIXTURE_T0,
  });
  const callDebug = (token, params) => dispatcher.dispatchDebug({
    action: 'debug.session',
    params: { ...params },
    client: { kind: 'mcp', pid: 1 },
  }, { token });
  const dispose = async () => {
    await debugTools.dispose().catch(() => {});
  };
  return {
    clients, projectKey, debugTools, dispatcher, adapterCalls, callDebug, dispose,
    setProbeMac: (mac) => { currentProbe = { ...currentProbe, mac, serialNumber: mac }; },
    reservations: () => debugTools.stats().physicalPortReservations ?? debugTools.stats().reservations,
  };
}

registerReplayMetaTest('P4-projdir: 源码目录发现选择保留且同板以项目键连接成功', async (t) => {
  const h = await createProjectDirDiscoveryHarness(t);
  try {
    const registered = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: 'projdir-agent' });
    // 生产分发入口：用源码目录做项目提示，必须解析为 Sample 并保住发现选择。
    const probed = await h.callDebug(registered.token, { projectKey: 'C:/src/sample', action: 'probes' });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    assert.equal(probed.value.enumeration.authorized, 1, JSON.stringify(probed.value.enumeration));
    assert.equal(h.debugTools.stats().discoveredSelections, 1, '源码目录发现后必须保留选择');
    assert.equal(h.debugTools.stats().discoveryLookup.staleWritebacksRejected, 0, '不得误判为过期注册回填');

    // 同板改用项目键连接：应成功进入假适配器工厂并建立会话。
    const opened = await h.callDebug(registered.token, {
      projectKey: h.projectKey,
      action: 'open',
      requestId: 'projdir-open-same',
      deviceRef: `esp32s3:${FIXED_MAC_OLD}`,
      probeRef: 'usb-serial:COM22',
      profileRef: 'esp32s3',
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(h.adapterCalls.length, 1, '同板必须进入适配器工厂连接');
    assert.equal(h.debugTools.stats().discoveredSelections, 1);
  } finally {
    await h.dispose();
  }
});

registerReplayMetaTest('P4-projdir: 源码目录发现后换板以项目键连接，工厂调用前拒绝且无残留预占', async (t) => {
  const h = await createProjectDirDiscoveryHarness(t);
  try {
    const registered = h.clients.register({ kind: 'mcp', projectKey: h.projectKey, agent: 'projdir-swap' });
    const probed = await h.callDebug(registered.token, { projectKey: 'C:/src/sample', action: 'probes' });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    assert.equal(probed.value.enumeration.authorized, 1);
    assert.equal(h.debugTools.stats().discoveredSelections, 1, '源码目录发现后必须保留选择');
    assert.equal(h.debugTools.stats().discoveryLookup.staleWritebacksRejected, 0);

    h.setProbeMac(FIXED_MAC_NEW);
    const rejected = await h.callDebug(registered.token, {
      projectKey: h.projectKey,
      action: 'open',
      requestId: 'projdir-open-swap',
      deviceRef: `esp32s3:${FIXED_MAC_NEW}`,
      probeRef: 'usb-serial:COM22',
      profileRef: 'esp32s3',
    });
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.error.code, 'permission_denied', JSON.stringify(rejected));
    assert.equal(rejected.error.details?.reason, 'probe-identity-changed', JSON.stringify(rejected));
    assert.equal(h.adapterCalls.length, 0, '换板必须在适配器工厂调用前拒绝');
    assert.equal(h.debugTools.stats().discoveredSelections, 1, '存活选择必须保留用于身份复核');
    const reservations = h.debugTools.stats().reservationStates;
    assert.equal(reservations.total, 0, `换板拒绝后不得残留预占：${JSON.stringify(reservations)}`);
    assert.equal(reservations.active, 0);
    assert.equal(reservations.opening, 0);
    assert.equal(reservations.unknown, 0);
  } finally {
    await h.dispose();
  }
});
