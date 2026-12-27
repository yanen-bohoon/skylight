/**
 * item 201：会话故障恢复（阶段 1）可重放测试。
 *
 * 全部离线替身（临时目录 / 假串口传输 / 假目录），不接真机、不烧录、不开窗。
 * 覆盖：崩溃/重启中断轮封存与恢复、journal 短写/部分写/fsync 失败冻结、
 * transport 关闭失败/quarantine、断线换代与重连、pending seals、
 * 按显式操作身份重试幂等（旧日志按序号回放不猜重）。
 *
 * 确定性种子：每个性质使用固定种子表与 mulberry32；失败信息打印种子与重放命令：
 *   SKYLIGHT_SESSION_FAULT_SEED=<seed> node --test --test-isolation=none test/session-fault-recovery.test.mjs
 * 默认快速层 36 个种子（P1=6/P2=6/P3=10/P4=8/P5=6）；压力/长测层可扩大每性质种子数：
 *   SKYLIGHT_SESSION_FAULT_SEED_COUNT=<n> node --test --test-isolation=none test/session-fault-recovery.test.mjs
 * 场景由 seed 本身决定（不按种子数组下标选场景），单种子重放与批量运行一致。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PersistentSessionError,
  PersistentSessionStore,
  persistentSessionFilePath,
} from '../host/persistent-session-store.js';
import { SerialLogService } from '../host/serial-service.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { GLOBAL_SCOPE as GLOBAL, resolveScope } from '../host/project-scope.js';

const TEST_FILE = 'test/session-fault-recovery.test.mjs';
const SEED_ENV = 'SKYLIGHT_SESSION_FAULT_SEED';
const COUNT_ENV = 'SKYLIGHT_SESSION_FAULT_SEED_COUNT';
const MASK32 = 0xffffffff;
const DEFAULT_SEED_COUNTS = Object.freeze({
  P1: 6,
  P2: 6,
  P3: 10,
  P4: 8,
  P5: 6,
});
const PROJECT_A = 'item201-proj-a';
const PROJECT_B = 'item201-proj-b';
const BOARD_A = 'USB\\VID_303A&PID_1001\\ITEM201-A';
const BOARD_B = 'USB\\VID_303A&PID_1001\\ITEM201-B';
const OPEN_OPERATOR = Object.freeze({ actor: 'agent', kind: 'tool', agent: 'codex' });
const scopeOf = (projectKey) => resolveScope({ level: 'project', projectKey });

/* ---- 确定性种子 / 失败重放 ---- */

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

const SEED_OVERRIDE = parseUint32Env(SEED_ENV, process.env[SEED_ENV]);

function countOverride() {
  const raw = process.env[COUNT_ENV];
  if (raw === undefined || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new Error(`${COUNT_ENV} 必须是正整数，收到 ${JSON.stringify(raw)}`);
  }
  return Number.parseInt(trimmed, 10);
}

const SEED_COUNT_OVERRIDE = countOverride();

function seedsFor(propertyId) {
  if (SEED_OVERRIDE !== null) return [SEED_OVERRIDE];
  const count = SEED_COUNT_OVERRIDE ?? DEFAULT_SEED_COUNTS[propertyId];
  assert.equal(Number.isInteger(count) && count > 0, true, `missing seed count for ${propertyId}`);
  const base = fnv1a32(`item201/${propertyId}`);
  return Array.from({ length: count }, (_, index) => mix32((base ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0));
}

function replayCommand(seed) {
  return `${SEED_ENV}=${seed} node --test --test-isolation=none ${TEST_FILE}`;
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
  const int = (min, max) => {
    assert.equal(Number.isInteger(min) && Number.isInteger(max) && max >= min, true, `bad rng range ${min}..${max}`);
    return min + Math.floor(next() * (max - min + 1));
  };
  const chance = (probability) => next() < probability;
  const pick = (list) => list[int(0, list.length - 1)];
  return { next, int, chance, pick };
}

async function runProperty(propertyId, body) {
  const seeds = seedsFor(propertyId);
  for (const seed of seeds) {
    const rng = createRng(seed);
    try {
      await body({ propertyId, seed, rng });
    } catch (error) {
      const original = error instanceof Error ? error : new Error(String(error));
      const wrapped = new Error(
        `[${propertyId}][${SEED_ENV}=${seed}] ${original.message}\nreplay: ${replayCommand(seed)}`,
        { cause: original },
      );
      wrapped.seed = seed;
      wrapped.propertyId = propertyId;
      wrapped.stack = `${wrapped.name}: ${wrapped.message}\n${original.stack ?? ''}`;
      throw wrapped;
    }
  }
}

async function runWithRoot(prefix, body) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function readJournalLines(journalPath) {
  if (!nodeFs.existsSync(journalPath)) return [];
  const text = nodeFs.readFileSync(journalPath, 'utf8');
  const raw = text.split('\n');
  if (text.endsWith('\n')) raw.pop();
  return raw.filter((line) => line !== '').map((line) => JSON.parse(line));
}

function assertContinuousJournal(journalPath, startSeq) {
  const lines = readJournalLines(journalPath);
  assert.equal(lines.length >= 1, true, 'journal 至少包含一条完整记录');
  assert.equal(lines[0].seq, startSeq, 'journal 首条序号紧接快照序号');
  for (let index = 1; index < lines.length; index += 1) {
    assert.equal(lines[index].seq, lines[index - 1].seq + 1, 'journal 序号连续且不复用');
  }
  assert.equal(nodeFs.readFileSync(journalPath, 'utf8').endsWith('\n'), true, '完整记录必须以换行结束');
  return lines;
}

/* ---- 故障注入文件系统 ---- */

function createFaultFs({ snapshotPath, journalPath }) {
  const counts = {
    journalOpens: 0,
    journalWrites: 0,
    journalFsyncs: 0,
    journalCloses: 0,
    journalUnlinks: 0,
    snapshotTemps: 0,
    renameAttempts: 0,
    tempUnlinks: 0,
    targetUnlinks: 0,
  };
  const fdPaths = new Map();
  const state = { journalFault: null };
  const isJournal = (target) => String(target) === journalPath;
  const isTemp = (target) => String(target).includes('.tmp-');
  const armed = (mode) => state.journalFault !== null && state.journalFault.armed === true
    && state.journalFault.mode === mode;
  const consume = () => { state.journalFault.armed = false; };
  const fs = {
    existsSync: (target) => nodeFs.existsSync(target),
    mkdirSync: (...args) => nodeFs.mkdirSync(...args),
    readFileSync: (target, ...args) => nodeFs.readFileSync(target, ...args),
    openSync(target, flags, mode) {
      if (isJournal(target)) {
        counts.journalOpens += 1;
        if (armed('open-fail')) {
          consume();
          const error = new Error('injected EIO on journal open');
          error.code = 'EIO';
          throw error;
        }
      }
      if (isTemp(target)) counts.snapshotTemps += 1;
      const fd = nodeFs.openSync(target, flags, mode);
      fdPaths.set(fd, String(target));
      return fd;
    },
    writeSync(fd, buffer, offset, length, position) {
      const target = fdPaths.get(fd);
      const journal = isJournal(target);
      if (journal && state.journalFault !== null && state.journalFault.armed === true) {
        const mode = state.journalFault.mode;
        if (mode === 'short-write' || mode === 'json-mid' || mode === 'before-newline') {
          consume();
          const prefix = mode === 'before-newline'
            ? Math.max(0, length - 1)
            : Math.max(1, Math.floor(length / 2));
          counts.journalWrites += 1;
          if (mode === 'short-write') {
            return nodeFs.writeSync(fd, buffer, offset, prefix, position);
          }
          if (prefix > 0) nodeFs.writeSync(fd, buffer, offset, prefix, position);
          const error = new Error(`injected EIO at ${mode} on journal write`);
          error.code = 'EIO';
          throw error;
        }
      }
      const written = nodeFs.writeSync(fd, buffer, offset, length, position);
      if (journal) counts.journalWrites += 1;
      return written;
    },
    fsyncSync(fd) {
      const target = fdPaths.get(fd);
      const journal = isJournal(target);
      if (journal) {
        counts.journalFsyncs += 1;
        if (armed('fsync-fail')) {
          consume();
          const error = new Error('injected EIO on journal fsync');
          error.code = 'EIO';
          throw error;
        }
      }
      return nodeFs.fsyncSync(fd);
    },
    closeSync(fd) {
      const target = fdPaths.get(fd);
      const journal = isJournal(target);
      if (journal) {
        counts.journalCloses += 1;
        if (armed('close-fail')) {
          consume();
          fdPaths.delete(fd);
          try { nodeFs.closeSync(fd); } catch { /* 句柄状态未知，模拟关闭失败 */ }
          const error = new Error('injected EIO on journal close');
          error.code = 'EIO';
          throw error;
        }
      }
      fdPaths.delete(fd);
      return nodeFs.closeSync(fd);
    },
    renameSync(from, to) {
      counts.renameAttempts += 1;
      return nodeFs.renameSync(from, to);
    },
    unlinkSync(target) {
      if (isJournal(target)) counts.journalUnlinks += 1;
      else if (target === snapshotPath) counts.targetUnlinks += 1;
      else counts.tempUnlinks += 1;
      return nodeFs.unlinkSync(target);
    },
  };
  return { fs, counts, state };
}

function assertFrozen(store, disk, { snapshotPath, journalPath, faultSnapshot, faultJournal, sampleRound }) {
  assert.equal(store.isDegraded, true);
  const countsBefore = { ...disk.counts };
  const expectDegraded = (error) => error instanceof PersistentSessionError
    && error.code === 'session/persistent-degraded'
    && error.details?.degraded === true;
  assert.throws(() => store.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-frozen-retry',
    operationKey: 'frozen-retry',
    at: 1,
  }), expectDegraded, '冻结后重试写入必须拒绝');
  assert.throws(() => store.compact(), expectDegraded, '冻结后压缩必须拒绝');
  assert.throws(() => store.markArchivePruned({
    projectKey: PROJECT_A,
    removed: [{ directoryName: 'frozen-archive', reason: 'retention' }],
  }), expectDegraded, '冻结后清理/缺口标记必须拒绝');
  if (sampleRound !== null) {
    assert.throws(() => store.endRound({
      devSessionId: sampleRound.devSessionId,
      roundId: sampleRound.roundId,
      runtimeSessionId: sampleRound.runtimeSessionId,
      actor: 'human',
      kind: 'panel',
      reason: 'closed',
      at: 2,
    }), expectDegraded, '冻结后补封轮必须拒绝');
  }
  assert.equal(nodeFs.readFileSync(snapshotPath).equals(faultSnapshot), true, '冻结期快照原件字节不变');
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true, '冻结期 journal 原件字节不变');
  assert.deepEqual(disk.counts, countsBefore, '冻结期不得再发生任何写/同步/关闭/重命名/清理');
}

/* ---- 串口替身 ---- */

class FaultTransport {
  constructor(path = 'COM18') {
    this.path = path;
    this.opened = false;
    this.closed = false;
    this.isOpen = false;
    this.openCalls = 0;
    this.closeCalls = 0;
    this.closeMode = 'ok';
    this.closeGate = null;
    this.closeStarted = null;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.writes = [];
  }

  async open() {
    this.openCalls += 1;
    this.opened = true;
    this.isOpen = true;
  }

  async close() {
    this.closeCalls += 1;
    this.closeStarted?.resolve?.();
    if (this.closeGate !== null) await this.closeGate.promise;
    if (this.closeMode === 'fail') {
      const error = new Error('injected transport close failure');
      error.code = 'session/close-failed';
      throw error;
    }
    if (this.closeMode === 'hang') return new Promise(() => {});
    this.isOpen = false;
    this.closed = true;
    this.closeListener?.();
  }

  onData(listener) { this.dataListener = listener; return () => { if (this.dataListener === listener) this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { if (this.errorListener === listener) this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { if (this.closeListener === listener) this.closeListener = null; }; }
  async setSignals() {}
  async write(data) { this.writes.push(data); return { bytesWritten: data.length }; }
  emitData(chunk) { this.dataListener?.(chunk); }
  emitError(error) { this.errorListener?.(error); }
  emitClose() { this.closeListener?.(); }
}

function createSerialHarness({ store = undefined, lock = undefined, ports = [{ path: 'COM18', pnpId: BOARD_A }], now } = {}) {
  const state = { ports };
  const transports = [];
  const clock = typeof now === 'function' ? now : (() => { let value = 500_000; return () => (value += 10); })();
  const persistent = store ?? new PersistentSessionStore({ filePath: null, now: clock });
  const physicalPortLock = lock ?? new PhysicalPortLock();
  const service = new SerialLogService({
    now: clock,
    persistentSessions: persistent,
    physicalPortLock,
    catalog: {
      list: async () => state.ports,
      discover: async () => state.ports,
      verify: async () => state.ports,
    },
    transportFactory: (transportOptions = {}) => {
      const transport = new FaultTransport(transportOptions.path ?? 'COM18');
      transports.push(transport);
      return transport;
    },
  });
  return { service, store: persistent, lock: physicalPortLock, transports, state, clock };
}

function openSerial(service, overrides = {}) {
  return service.open({
    path: 'COM18',
    baudRate: 115200,
    projectKey: PROJECT_A,
    waitForDeviceMs: 0,
    reconnectDelaysMs: [5],
    ...overrides,
  });
}

function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (value) { resolve(value); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error('timed out waiting for condition')); return; }
      setTimeout(tick, 5);
    };
    tick();
  });
}

function waitForSignal(signalPromise, timeoutMs = 2000) {
  return Promise.race([
    signalPromise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for close to start')), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

function wrapStoreFailEndOnce(base, control) {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === 'endRound') {
        return (...args) => {
          control.endRoundCalls += 1;
          if (control.failEndOnce) {
            control.failEndOnce = false;
            throw new PersistentSessionError('session/persistent-save-failed', 'injected endRound failure', {
              cause: 'injected',
            });
          }
          return target.endRound(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/* ---- P1：崩溃/重启中断轮封存与恢复 ---- */

test('item 201 P1: 崩溃/重启中断轮封存与恢复、显式操作键重试幂等', async () => {
  await runProperty('P1', async ({ seed, rng }) => {
    await runWithRoot('skylight-item201-p1-', (root) => {
      const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
      let tick = 100_000 + seed * 10_000;
      const now = () => (tick += 1);
      const store = new PersistentSessionStore({ filePath, now });
      const objectKey = `serial:stable:${BOARD_A}`;
      const expected = [];
      const roundCount = rng.int(2, 5);
      let sessionId = null;
      for (let index = 0; index < roundCount; index += 1) {
        const runtimeSessionId = `rt-p1-${seed}-${index}`;
        const openOperationKey = `p1-open-${seed}-${index}`;
        const opened = store.openRound({
          projectKey: PROJECT_A,
          objectKey,
          role: 'serial',
          runtimeSessionId,
          operator: OPEN_OPERATOR,
          display: { name: 'COM18', path: 'COM18', baudRate: 115200 },
          at: now(),
          operationKey: openOperationKey,
        });
        sessionId = opened.devSessionId;
        const info = {
          roundId: opened.roundId,
          runtimeSessionId,
          openOperationKey,
          state: 'active',
          events: ['opened'],
          generation: 0,
        };
        if (rng.chance(0.55)) {
          const clientId = `client-${index}`;
          const attachKey = `p1-attach-${seed}-${index}`;
          const attached = store.attachRound({
            devSessionId: sessionId,
            actor: 'human',
            kind: 'shell',
            clientId,
            operationKey: attachKey,
            at: now(),
          });
          assert.equal(attached?.roundId, opened.roundId);
          info.events.push('attached');
          const attachRetry = store.attachRound({
            devSessionId: sessionId,
            actor: 'human',
            kind: 'shell',
            clientId,
            operationKey: attachKey,
            at: now(),
          });
          assert.equal(attachRetry?.deduplicated, true, '显式 attach 操作键重试幂等');
        }
        if (rng.chance(0.65)) {
          const disconnected = store.onRuntimeState({
            runtimeSessionId,
            roundId: opened.roundId,
            state: 'error',
            generation: 1,
            at: now(),
          });
          assert.equal(disconnected.accepted, true);
          assert.equal(disconnected.disconnected, true);
          info.events.push('disconnected');
          info.generation = 1;
          const reconnected = store.onRuntimeState({
            runtimeSessionId,
            roundId: opened.roundId,
            state: 'connected',
            generation: 2,
            at: now(),
          });
          assert.equal(reconnected.accepted, true);
          assert.equal(reconnected.reconnected, true);
          info.events.push('reconnected');
          info.generation = 2;
        }
        if (index < roundCount - 1 || rng.chance(0.4)) {
          const ended = store.endRound({
            devSessionId: sessionId,
            roundId: opened.roundId,
            runtimeSessionId,
            actor: 'human',
            kind: 'panel',
            reason: 'closed',
            at: now(),
          });
          assert.equal(ended.ok, true);
          info.state = 'closed';
          info.events.push('closed');
        }
        expected.push(info);
      }
      assert.equal(store.getSummary(sessionId, { scope: GLOBAL }).roundCount, expected.length);

      // 丢弃进程内实例，模拟 Host 崩溃后仅凭磁盘重启。
      const restarted = new PersistentSessionStore({ filePath, now });
      assert.equal(restarted.isDegraded, false);
      const summary = restarted.getSummary(sessionId, { scope: GLOBAL });
      assert.equal(summary.roundCount, expected.length);
      assert.equal(summary.activeRounds.length, 0, '重启后不得残留 active 轮');
      const rounds = restarted.get(sessionId, { scope: GLOBAL }).rounds;
      assert.equal(rounds.length, expected.length);
      for (let index = 0; index < expected.length; index += 1) {
        const want = expected[index];
        const got = rounds[index];
        assert.equal(got.roundId, want.roundId);
        const kinds = got.events.map((event) => event.kind);
        if (want.state === 'active') {
          assert.equal(got.state, 'interrupted', '未完成轮按 interrupted 封存');
          assert.equal(got.closeReason, 'host-restart');
          assert.equal(got.closedAt !== null, true);
          assert.equal(got.disconnectedAt, null);
          assert.deepEqual(kinds, [...want.events, 'interrupted']);
          assert.equal(got.events.at(-1).detail, 'host-restart');
          assert.equal(got.events.at(-1).generation, want.generation);
        } else {
          assert.equal(got.state, 'closed');
          assert.deepEqual(kinds, want.events);
        }
        assert.equal(got.events.every((event, eventIndex) => event.seq === eventIndex + 1), true);
      }

      // 二次重启：只补一次 interrupted，不重复事件。
      const second = new PersistentSessionStore({ filePath, now });
      assert.equal(second.isDegraded, false);
      const secondRounds = second.get(sessionId, { scope: GLOBAL }).rounds;
      assert.equal(secondRounds.length, expected.length);
      assert.deepEqual(
        secondRounds.map((round) => round.events.map((event) => event.kind)),
        rounds.map((round) => round.events.map((event) => event.kind)),
      );

      // 显式操作键在崩溃重启后仍幂等：同 open 不新增轮次/序号。
      const seqBeforeRetry = second.getStatus().sequence;
      const first = expected[0];
      const retriedOpen = second.openRound({
        projectKey: PROJECT_A,
        objectKey,
        role: 'serial',
        runtimeSessionId: first.runtimeSessionId,
        operator: OPEN_OPERATOR,
        at: now(),
        operationKey: first.openOperationKey,
      });
      assert.equal(retriedOpen.deduplicated, true);
      assert.equal(retriedOpen.roundId, first.roundId);
      assert.equal(second.getSummary(sessionId, { scope: GLOBAL }).roundCount, expected.length);
      assert.equal(second.getStatus().sequence, seqBeforeRetry);

      const closed = expected.find((item) => item.state === 'closed');
      if (closed !== undefined) {
        const retriedEnd = second.endRound({
          devSessionId: sessionId,
          roundId: closed.roundId,
          runtimeSessionId: closed.runtimeSessionId,
          actor: 'human',
          kind: 'panel',
          reason: 'closed',
          at: now(),
        });
        assert.equal(retriedEnd.ok, true);
        assert.equal(retriedEnd.deduplicated, true);
        const closedRound = second.getRoundContext(sessionId, closed.roundId, { scope: GLOBAL }).round;
        assert.equal(closedRound.events.filter((event) => event.kind === 'closed').length, 1);
      }

      const next = second.openRound({
        projectKey: PROJECT_A,
        objectKey,
        role: 'serial',
        runtimeSessionId: `rt-p1-next-${seed}`,
        operator: OPEN_OPERATOR,
        at: now(),
        operationKey: `p1-next-${seed}`,
      });
      assert.equal(second.endRound({
        devSessionId: sessionId,
        roundId: next.roundId,
        runtimeSessionId: `rt-p1-next-${seed}`,
        actor: 'human',
        kind: 'panel',
        reason: 'closed',
        at: now(),
      }).ok, true);
      const third = new PersistentSessionStore({ filePath, now });
      assert.equal(third.isDegraded, false);
      assert.equal(third.getSummary(sessionId, { scope: GLOBAL }).roundCount, expected.length + 1);
      assert.equal(
        new Set(third.get(sessionId, { scope: GLOBAL }).rounds.map((round) => round.roundId)).size,
        expected.length + 1,
      );
    });
  });
});

/* ---- P2：旧日志按序回放不猜重 + 显式操作身份重试幂等 ---- */

test('item 201 P2: 旧日志按序回放不猜重、显式操作身份重试幂等', async () => {
  await runProperty('P2', async ({ seed, rng }) => {
    await runWithRoot('skylight-item201-p2-', (root) => {
      const objectKey = `serial:stable:${BOARD_A}`;
      const legacyFile = persistentSessionFilePath({ logsDir: join(root, 'legacy', 'logs') });
      let tick = 200_000 + seed * 10_000;
      const now = () => (tick += 1);
      const legacyStore = new PersistentSessionStore({ filePath: legacyFile, now });
      const legacyRuntimeId = `rt-p2-legacy-${seed}`;
      const opened = legacyStore.openRound({
        projectKey: PROJECT_A,
        objectKey,
        role: 'serial',
        runtimeSessionId: legacyRuntimeId,
        operator: OPEN_OPERATOR,
        at: now(),
      });
      const userSessionId = opened.devSessionId;
      const expectedKinds = ['opened'];
      const expectedClients = [null];
      const fixedAttachAt = tick + 100;
      const attachCount = rng.int(2, 4);
      for (let index = 0; index < attachCount; index += 1) {
        legacyStore.attachRound({
          devSessionId: userSessionId,
          actor: 'human',
          kind: 'shell',
          clientId: `client-${index}`,
          at: fixedAttachAt,
        });
        expectedKinds.push('attached');
        expectedClients.push(`client-${index}`);
      }
      const cycles = rng.int(1, 3);
      for (let index = 0; index < cycles; index += 1) {
        const disconnected = legacyStore.onRuntimeState({
          runtimeSessionId: legacyRuntimeId,
          state: 'error',
          generation: 0,
          at: now(),
        });
        assert.equal(disconnected.disconnected, true);
        const reconnected = legacyStore.onRuntimeState({
          runtimeSessionId: legacyRuntimeId,
          state: 'connected',
          generation: 0,
          at: now(),
        });
        assert.equal(reconnected.reconnected, true);
        expectedKinds.push('disconnected', 'reconnected');
        expectedClients.push(null, null);
      }
      legacyStore.endRound({
        devSessionId: userSessionId,
        roundId: opened.roundId,
        runtimeSessionId: legacyRuntimeId,
        actor: 'human',
        kind: 'panel',
        reason: 'closed',
        at: now(),
      });
      expectedKinds.push('closed');
      expectedClients.push(null);

      // 抹掉全部 operationKey 并保留旧格式连续序号，模拟历史日志。
      const legacyJournalPath = `${legacyFile}.journal`;
      const rawEntries = readJournalLines(legacyJournalPath);
      assert.equal(rawEntries.length, expectedKinds.length);
      for (const entry of rawEntries) delete entry.operationKey;
      nodeFs.writeFileSync(legacyJournalPath, `${rawEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);

      const loaded = new PersistentSessionStore({ filePath: legacyFile, now });
      assert.equal(loaded.isDegraded, false, '旧日志不得被误判降级');
      assert.equal(loaded.getStatus().sequence, rawEntries.length, '旧记录序号全部消费');
      const legacyRound = loaded.getRoundContext(userSessionId, opened.roundId, { scope: GLOBAL }).round;
      assert.equal(legacyRound.state, 'closed');
      assert.equal(legacyRound.reconnects, cycles, '旧日志重复转换不得被内容键吞掉');
      assert.equal(legacyRound.disconnectedAt, null);
      assert.deepEqual(legacyRound.events.map((event) => event.kind), expectedKinds, '旧日志按序号逐条回放');
      assert.deepEqual(legacyRound.events.map((event) => event.clientId), expectedClients);
      assert.equal(legacyRound.events.every((event, index) => event.seq === index + 1), true);

      loaded.compact();
      assert.equal(nodeFs.existsSync(legacyJournalPath), false, '压缩后旧日志退役');
      const afterCompact = new PersistentSessionStore({ filePath: legacyFile, now });
      assert.equal(afterCompact.isDegraded, false);
      const compacted = afterCompact.getRoundContext(userSessionId, opened.roundId, { scope: GLOBAL }).round;
      assert.deepEqual(compacted.events.map((event) => event.kind), expectedKinds, '压缩并二次重启后逐条保留');
      assert.deepEqual(compacted.events.map((event) => event.clientId), expectedClients);
      assert.deepEqual(
        compacted.events.map((event) => event.seq),
        legacyRound.events.map((event) => event.seq),
      );

      // 显式操作身份：绑定项目/轮次/调用身份；同键换时间戳重试幂等，不同调用身份不互吞。
      const explicitFile = persistentSessionFilePath({ logsDir: join(root, 'explicit', 'logs') });
      const explicit = new PersistentSessionStore({ filePath: explicitFile, now });
      const explicitRuntime = `rt-p2-explicit-${seed}`;
      const explicitOpenKey = `p2-open-${seed}`;
      const openArgs = {
        projectKey: PROJECT_A,
        objectKey,
        role: 'serial',
        runtimeSessionId: explicitRuntime,
        operator: OPEN_OPERATOR,
        at: now(),
        operationKey: explicitOpenKey,
      };
      const firstOpen = explicit.openRound(openArgs);
      const seqAfterOpen = explicit.getStatus().sequence;
      const retriedOpen = explicit.openRound({ ...openArgs, at: now() + 50 });
      assert.equal(retriedOpen.deduplicated, true);
      assert.equal(retriedOpen.roundId, firstOpen.roundId);
      assert.equal(explicit.getStatus().sequence, seqAfterOpen);
      assert.equal(explicit.getSummary(firstOpen.devSessionId, { scope: GLOBAL }).roundCount, 1);

      const attachKey = `p2-attach-${seed}`;
      const attachBase = { devSessionId: firstOpen.devSessionId, actor: 'human', kind: 'shell', operationKey: attachKey };
      const firstAttach = explicit.attachRound({ ...attachBase, clientId: 'client-a', at: now() });
      assert.equal(firstAttach?.deduplicated, undefined);
      const retryAttach = explicit.attachRound({ ...attachBase, clientId: 'client-a', at: now() + 50 });
      assert.equal(retryAttach?.deduplicated, true);
      const otherCallerAttach = explicit.attachRound({ ...attachBase, clientId: 'client-b', at: now() });
      assert.equal(otherCallerAttach?.deduplicated, undefined);

      const stateOpId = `p2-state-${seed}-down`;
      const down = explicit.onRuntimeState({
        runtimeSessionId: explicitRuntime,
        roundId: firstOpen.roundId,
        state: 'error',
        generation: 1,
        operationId: stateOpId,
        at: now(),
      });
      assert.equal(down.disconnected, true);
      const downRetry = explicit.onRuntimeState({
        runtimeSessionId: explicitRuntime,
        roundId: firstOpen.roundId,
        state: 'error',
        generation: 1,
        operationId: stateOpId,
        at: now() + 50,
      });
      assert.equal(downRetry.duplicate, true);
      const up = explicit.onRuntimeState({
        runtimeSessionId: explicitRuntime,
        roundId: firstOpen.roundId,
        state: 'connected',
        generation: 2,
        operationId: `p2-state-${seed}-up`,
        at: now(),
      });
      assert.equal(up.reconnected, true);
      const upRetry = explicit.onRuntimeState({
        runtimeSessionId: explicitRuntime,
        roundId: firstOpen.roundId,
        state: 'connected',
        generation: 2,
        operationId: `p2-state-${seed}-up`,
        at: now() + 50,
      });
      assert.equal(upRetry.duplicate, true);

      const endArgs = {
        devSessionId: firstOpen.devSessionId,
        roundId: firstOpen.roundId,
        runtimeSessionId: explicitRuntime,
        actor: 'human',
        kind: 'panel',
        reason: 'closed',
        at: now(),
        operationKey: `p2-end-${seed}`,
      };
      const firstEnd = explicit.endRound(endArgs);
      assert.equal(firstEnd.ok, true);
      const retryEnd = explicit.endRound({ ...endArgs, at: now() + 50 });
      assert.equal(retryEnd.deduplicated, true);
      const round = explicit.getRoundContext(firstOpen.devSessionId, firstOpen.roundId, { scope: GLOBAL }).round;
      assert.equal(round.events.filter((event) => event.kind === 'attached').length, 2);
      assert.equal(round.events.filter((event) => event.kind === 'disconnected').length, 1);
      assert.equal(round.events.filter((event) => event.kind === 'reconnected').length, 1);
      assert.equal(round.events.filter((event) => event.kind === 'closed').length, 1);

      // 重启后同显式键重试仍幂等；换调用身份的同一键属于独立操作。
      const restarted = new PersistentSessionStore({ filePath: explicitFile, now });
      assert.equal(restarted.isDegraded, false);
      const seqBeforeRestartRetry = restarted.getStatus().sequence;
      const openAfterRestart = restarted.openRound({ ...openArgs, at: now() });
      assert.equal(openAfterRestart.deduplicated, true);
      assert.equal(openAfterRestart.roundId, firstOpen.roundId);
      const endAfterRestart = restarted.endRound({ ...endArgs, at: now() });
      assert.equal(endAfterRestart.deduplicated, true);
      assert.equal(restarted.getStatus().sequence, seqBeforeRestartRetry);
      const restartedRound = restarted.getRoundContext(firstOpen.devSessionId, firstOpen.roundId, { scope: GLOBAL }).round;
      assert.equal(restartedRound.events.filter((event) => event.kind === 'closed').length, 1);
      const differentCaller = restarted.openRound({
        ...openArgs,
        operator: { actor: 'human', kind: 'panel', agent: null },
        runtimeSessionId: `rt-p2-other-${seed}`,
        at: now(),
      });
      assert.equal(differentCaller.created, true);
      assert.notEqual(differentCaller.roundId, firstOpen.roundId, '不同调用身份不得被同一操作键互吞');
      assert.equal(restarted.getSummary(firstOpen.devSessionId, { scope: GLOBAL }).roundCount, 2);
    });
  });
});

/* ---- P3：journal 短写/部分写/fsync 失败冻结与恢复 ---- */

test('item 201 P3: journal 短写/部分写/fsync 失败冻结，重启恢复且不复用坏尾序号', async () => {
  await runProperty('P3', async ({ seed, rng }) => {
    await runWithRoot('skylight-item201-p3-', (root) => {
      const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
      const journalPath = `${filePath}.journal`;
      const disk = createFaultFs({ snapshotPath: filePath, journalPath });
      let tick = 300_000 + seed * 10_000;
      const now = () => (tick += 1);
      const store = new PersistentSessionStore({ filePath, now, fileSystem: disk.fs });
      const objectKey = `serial:stable:${BOARD_A}`;
      const archive = {
        sessionId: `archive-${seed}`,
        channelId: `archive-${seed}:serial`,
        archiveId: `archive-id-${seed}`,
        directoryName: `archive-dir-${seed}`,
      };
      const baseRounds = rng.int(2, 3);
      let sessionId = null;
      let active = null;
      for (let index = 0; index < baseRounds; index += 1) {
        const runtimeSessionId = `rt-p3-${seed}-${index}`;
        const opened = store.openRound({
          projectKey: PROJECT_A,
          objectKey,
          role: 'serial',
          runtimeSessionId,
          archive: index === baseRounds - 1 ? archive : null,
          operator: OPEN_OPERATOR,
          at: now(),
          operationKey: `p3-base-open-${seed}-${index}`,
        });
        sessionId = opened.devSessionId;
        if (index < baseRounds - 1) {
          assert.equal(store.endRound({
            devSessionId: sessionId,
            roundId: opened.roundId,
            runtimeSessionId,
            actor: 'human',
            kind: 'panel',
            reason: 'closed',
            at: now(),
          }).ok, true);
        } else {
          const round = store.getRoundContext(sessionId, opened.roundId, { scope: GLOBAL }).round;
          active = { roundId: opened.roundId, runtimeSessionId, generation: round.generation };
        }
      }
      assert.notEqual(active, null);
      const summaryBefore = store.getSummary(sessionId, { scope: GLOBAL });
      const roundsBefore = summaryBefore.roundCount;
      const seqBefore = store.getStatus().sequence;
      const beforeSnapshot = nodeFs.readFileSync(filePath);
      const beforeJournal = nodeFs.readFileSync(journalPath);

      const targetType = rng.pick(['open', 'attach', 'state', 'end', 'gap', 'topic']);
      const faultMode = rng.pick(['short-write', 'json-mid', 'before-newline', 'fsync-fail', 'open-fail', 'close-fail']);
      const faultTargets = {
        open: () => store.openRound({
          projectKey: PROJECT_A,
          objectKey,
          role: 'serial',
          runtimeSessionId: `rt-p3-fault-${seed}`,
          operator: OPEN_OPERATOR,
          at: now(),
          operationKey: `p3-fault-open-${seed}`,
        }),
        attach: () => store.attachRound({
          devSessionId: sessionId,
          actor: 'human',
          kind: 'shell',
          clientId: 'client-fault',
          operationKey: `p3-fault-attach-${seed}`,
          at: now(),
        }),
        state: () => store.onRuntimeState({
          runtimeSessionId: active.runtimeSessionId,
          roundId: active.roundId,
          state: 'error',
          generation: active.generation + 1,
          at: now(),
        }),
        end: () => store.endRound({
          devSessionId: sessionId,
          roundId: active.roundId,
          runtimeSessionId: active.runtimeSessionId,
          actor: 'human',
          kind: 'panel',
          reason: 'closed',
          at: now(),
        }),
        gap: () => store.markArchivePruned({
          projectKey: PROJECT_A,
          removed: [{ directoryName: archive.directoryName, reason: 'retention' }],
          at: now(),
        }),
        topic: () => store.createTopicSession({
          projectKey: PROJECT_A,
          objectKey,
          role: 'serial',
          name: `topic-${seed}`,
          topicId: `topic-${seed}`,
          at: now(),
          operationKey: `p3-fault-topic-${seed}`,
        }),
      };
      const entryTypeOfTarget = { open: 'open', attach: 'attach', state: 'state', end: 'end', gap: 'gap', topic: 'topic' };
      const expectedReason = faultMode === 'fsync-fail'
        ? 'journal-sync-failed'
        : (faultMode === 'close-fail' ? 'journal-close-failed' : 'journal-write-failed');
      const expectFailure = (error) => {
        assert.equal(error instanceof PersistentSessionError, true);
        assert.equal(error.code, 'session/persistent-save-failed');
        assert.equal(error.details?.degraded, true);
        assert.equal(error.details?.reason, expectedReason);
        assert.equal(error.details?.operation, entryTypeOfTarget[targetType]);
        return true;
      };
      disk.state.journalFault = { mode: faultMode, armed: true };
      assert.throws(() => faultTargets[targetType](), expectFailure, `${targetType}/${faultMode} 必须冻结并报错`);
      assert.equal(disk.state.journalFault.armed, false, '故障注入点已被消费');
      assert.equal(store.isDegraded, true);
      assert.equal(store.degraded?.reason, expectedReason);
      assert.equal(store.getStatus().sequence, seqBefore, '失败前不得发布新序号');
      assert.equal(store.getSummary(sessionId, { scope: GLOBAL }).roundCount, roundsBefore, '失败前不得发布内存状态');

      const faultSnapshot = nodeFs.readFileSync(filePath);
      const faultJournal = nodeFs.readFileSync(journalPath);
      assert.equal(faultSnapshot.equals(beforeSnapshot), true, '故障不得改写快照原件');
      assert.equal(faultJournal.subarray(0, beforeJournal.length).equals(beforeJournal), true, '故障前已确认前缀不变');
      const fullLineMode = faultMode === 'fsync-fail' || faultMode === 'close-fail';
      const tailMode = faultMode === 'short-write' || faultMode === 'json-mid' || faultMode === 'before-newline';
      if (faultMode === 'open-fail') {
        assert.equal(faultJournal.equals(beforeJournal), true, 'journal open 失败不得写入任何字节');
      } else if (fullLineMode) {
        assert.equal(faultJournal.length > beforeJournal.length, true, '完整行已写入但回包不明');
        assert.equal(faultJournal.at(-1) === 0x0a, true, '完整记录以换行结束');
        const added = faultJournal.subarray(beforeJournal.length).toString('utf8').trim();
        assert.equal(JSON.parse(added).t, entryTypeOfTarget[targetType]);
      } else {
        assert.equal(faultJournal.length > beforeJournal.length, true, '注入确实写入部分字节');
        assert.equal(faultJournal.at(-1) === 0x0a, false, '部分写尾部无换行，属可证未提交尾部');
      }
      assertFrozen(store, disk, {
        snapshotPath: filePath,
        journalPath,
        faultSnapshot,
        faultJournal,
        sampleRound: { devSessionId: sessionId, roundId: active.roundId, runtimeSessionId: active.runtimeSessionId },
      });

      const restarted = new PersistentSessionStore({ filePath, now });
      assert.equal(restarted.isDegraded, false);
      if (tailMode) {
        assert.equal(restarted.getStatus().journalTailUncommitted, true, '重启只隔离未提交尾部');
      } else {
        assert.equal(restarted.getStatus().journalTailUncommitted, false);
      }
      const defaultSummary = restarted.getSummary(sessionId, { scope: GLOBAL });
      const expectedRoundsAfterRestart = roundsBefore + (targetType === 'open' && fullLineMode ? 1 : 0);
      assert.equal(defaultSummary.roundCount, expectedRoundsAfterRestart, '重启后只保留已提交或完整回包不明记录');
      assert.equal(defaultSummary.activeRounds.length, 0);
      const activeBeforeAfter = restarted.getRoundContext(sessionId, active.roundId, { scope: GLOBAL }).round;
      if (fullLineMode && targetType === 'end') {
        assert.equal(activeBeforeAfter.state, 'closed');
        assert.equal(activeBeforeAfter.events.filter((event) => event.kind === 'closed').length, 1);
      } else {
        assert.equal(activeBeforeAfter.state, 'interrupted');
        assert.equal(activeBeforeAfter.events.filter((event) => event.kind === 'closed').length, 0);
        assert.equal(activeBeforeAfter.events.filter((event) => event.kind === 'interrupted').length, 1);
      }
      if (fullLineMode && targetType === 'open') {
        const addedRound = restarted.get(sessionId, { scope: GLOBAL }).rounds
          .find((round) => round.runtimeSessionId === `rt-p3-fault-${seed}`);
        assert.notEqual(addedRound, undefined, '完整 open 记录重启后恢复');
        assert.equal(addedRound.state, 'interrupted');
        const seqBeforeDedup = restarted.getStatus().sequence;
        const deduped = restarted.openRound({
          projectKey: PROJECT_A,
          objectKey,
          role: 'serial',
          runtimeSessionId: `rt-p3-fault-${seed}`,
          operator: OPEN_OPERATOR,
          at: now(),
          operationKey: `p3-fault-open-${seed}`,
        });
        assert.equal(deduped.deduplicated, true, '回包不明 open 重启后同操作键幂等');
        assert.equal(deduped.roundId, addedRound.roundId);
        assert.equal(restarted.getStatus().sequence, seqBeforeDedup);
      }
      if (fullLineMode && targetType === 'attach') {
        assert.equal(activeBeforeAfter.events.filter((event) => event.kind === 'attached').length, 1);
      }
      if (fullLineMode && targetType === 'state') {
        assert.equal(activeBeforeAfter.events.filter((event) => event.kind === 'disconnected').length, 1);
      }
      if (fullLineMode && targetType === 'gap') {
        assert.equal(activeBeforeAfter.gaps.filter((gap) => gap.reason === 'archive-pruned').length, 1);
        assert.equal(restarted.getSummary(sessionId, { scope: GLOBAL }).gapCount, 1);
        const retryMarked = restarted.markArchivePruned({
          projectKey: PROJECT_A,
          removed: [{ directoryName: archive.directoryName, reason: 'retention' }],
          at: now(),
        });
        assert.equal(retryMarked, 0, '补记缺口重试幂等');
      }
      if (targetType !== 'gap' || !fullLineMode) {
        assert.equal(activeBeforeAfter.gaps.length, 0, '失败/未提交 gap 不得混入历史');
      }
      if (fullLineMode && targetType === 'end') {
        const retriedEnd = restarted.endRound({
          devSessionId: sessionId,
          roundId: active.roundId,
          runtimeSessionId: active.runtimeSessionId,
          actor: 'human',
          kind: 'panel',
          reason: 'closed',
          at: now(),
        });
        assert.equal(retriedEnd.deduplicated, true, '回包不明 end 重启后幂等');
        assert.equal(
          restarted.getRoundContext(sessionId, active.roundId, { scope: GLOBAL })
            .round.events.filter((event) => event.kind === 'closed').length,
          1,
        );
      }
      if (fullLineMode && targetType === 'topic') {
        const topicSummary = restarted.listSummaries({ scope: GLOBAL })
          .find((item) => item.devSessionId !== sessionId && item.topicId === `topic-${seed}`);
        assert.notEqual(topicSummary, undefined, '完整 topic 记录重启后恢复');
        assert.equal(topicSummary.roundCount, 0);
        const again = restarted.createTopicSession({
          projectKey: PROJECT_A,
          objectKey,
          role: 'serial',
          name: `topic-${seed}`,
          topicId: `topic-${seed}`,
          at: now(),
          operationKey: `p3-fault-topic-${seed}`,
        });
        assert.equal(again.created, false);
      }
      if (!fullLineMode) {
        const topicSummary = restarted.listSummaries({ scope: GLOBAL })
          .find((item) => item.topicId === `topic-${seed}`);
        assert.equal(topicSummary, undefined, '失败 topic 不得混入历史');
      }

      // 恢复写入：先落盘验真覆盖已提交历史的新快照，跨过旧尾序号，再退役旧日志/续写。
      const recoveryRuntime = `rt-p3-recover-${seed}`;
      const recovery = restarted.openRound({
        projectKey: PROJECT_A,
        objectKey,
        role: 'serial',
        runtimeSessionId: recoveryRuntime,
        operator: OPEN_OPERATOR,
        at: now(),
        operationKey: `p3-recover-${seed}`,
      });
      assert.equal(recovery.created, true);
      const snapshotAfterRecovery = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
      if (tailMode) {
        assert.equal(snapshotAfterRecovery.seq >= seqBefore + 1, true, '新快照跨过损坏尾部已占用序号');
        assert.equal(snapshotAfterRecovery.sessions.find((item) => item.devSessionId === sessionId).rounds.length, roundsBefore);
      }
      assert.equal(nodeFs.existsSync(journalPath), true, '恢复写入后总有连续日志承接新快照');
      const lines = assertContinuousJournal(journalPath, snapshotAfterRecovery.seq + 1);
      assert.equal(lines.at(-1).round.roundId, recovery.roundId);
      if (!tailMode) {
        const snapshotHasFailure = snapshotAfterRecovery.sessions
          .some((item) => item.rounds.some((round) => round.runtimeSessionId === `rt-p3-fault-${seed}`));
        assert.equal(snapshotHasFailure, false, '失败记录不得写进已确认历史快照');
      }
      assert.equal(restarted.endRound({
        devSessionId: sessionId,
        roundId: recovery.roundId,
        runtimeSessionId: recoveryRuntime,
        actor: 'human',
        kind: 'panel',
        reason: 'closed',
        at: now(),
      }).ok, true);
      const finalStore = new PersistentSessionStore({ filePath, now });
      assert.equal(finalStore.isDegraded, false);
      const finalSummary = finalStore.getSummary(sessionId, { scope: GLOBAL });
      assert.equal(finalSummary.roundCount, expectedRoundsAfterRestart + 1);
      assert.equal(finalSummary.activeRounds.length, 0);
      const finalRounds = finalStore.get(sessionId, { scope: GLOBAL }).rounds;
      assert.equal(new Set(finalRounds.map((round) => round.roundId)).size, finalRounds.length, '重启后轮次不重');
      assert.equal(
        finalRounds.some((round) => round.runtimeSessionId === `rt-p3-fault-${seed}`),
        fullLineMode && targetType === 'open',
      );
    });
  });
});

/* ---- P4：transport 关闭失败/quarantine 与 pending seals ---- */

test('item 201 P4: transport 关闭失败/quarantine 与 pending seals 重试只补封轮', async () => {
  await runProperty('P4', async ({ seed, rng }) => {
    await runWithRoot('skylight-item201-p4-', async (root) => {
      const clock = (() => { let tick = 400_000 + seed * 10_000; return () => (tick += 1); })();
      const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
      const variant = seed % 2; // 由 seed 本身决定，重放不变
      if (variant === 0) {
        const store = new PersistentSessionStore({ filePath, now: clock });
        const h = createSerialHarness({ store, now: clock });
        let transport = null;
        let gate = null;
        let closePromise = null;
        let releaseCloseGate = () => {};
        let bodyFailed = false;
        let cleanupError = null;
        try {
          const session = await openSerial(h.service);
          const id = session.getInfo().id;
          transport = h.transports[0];
          const card = h.service.listPersistentSessions({ scope: GLOBAL })[0];
          transport.closeMode = 'fail';
          await assert.rejects(
            () => h.service.close(id, { scope: scopeOf(PROJECT_A) }),
            (error) => error?.code === 'session/close-failed',
            'transport 关闭失败不得报成功',
          );
          assert.equal(transport.closeCalls, 1);
          assert.equal(transport.isOpen, true, '关闭失败后句柄仍视为未释放');
          assert.equal(h.lock.isQuarantined(id), true, '未确认释放必须隔离物理锁');
          assert.equal(h.lock.keysOf(id).includes('path:COM18'), true);
          assert.equal(h.service.listSessions({ scope: scopeOf(PROJECT_A) }).length, 1);
          assert.equal(h.service.closingSessionIds.length, 0);
          assert.equal(store.getSummary(card.devSessionId, { scope: GLOBAL }).activeRounds.length, 1);
          const blockedAttempts = rng.int(1, 3);
          for (let index = 0; index < blockedAttempts; index += 1) {
            const alias = rng.pick(['com18', '\\\\.\\COM18', 'COM18']);
            await assert.rejects(
              () => h.service.open({
                path: alias,
                baudRate: 115200,
                projectKey: PROJECT_B,
                waitForDeviceMs: 0,
                reconnectDelaysMs: [5],
              }),
              (error) => error?.code === 'port/busy' && error?.details?.reason === 'port-busy',
              '隔离期间其他项目不得触碰驱动',
            );
          }
          assert.equal(h.transports.length, 1, '隔离期间零新增驱动打开');

          // 重试关闭在飞期间新的打开仍被隔离阻塞；确认释放后才解除。
          transport.closeMode = 'ok';
          gate = Promise.withResolvers();
          const started = Promise.withResolvers();
          transport.closeGate = gate;
          transport.closeStarted = started;
          releaseCloseGate = () => {
            if (transport !== null) transport.closeGate = null;
            gate.resolve();
          };
          closePromise = h.service.close(id, { scope: scopeOf(PROJECT_A) });
          await waitForSignal(started.promise);
          const during = await h.service.open({
            path: 'COM18',
            baudRate: 115200,
            projectKey: PROJECT_B,
            waitForDeviceMs: 0,
            reconnectDelaysMs: [5],
          }).then(() => ({ ok: true }), (error) => ({ ok: false, error }));
          assert.equal(during.ok, false, '关闭未确认前其他项目仍被阻塞');
          assert.equal(during.error?.code, 'port/busy');
          assert.equal(h.transports.length, 1);
          releaseCloseGate();
          assert.equal(await closePromise, true);
          assert.equal(transport.closeCalls, 2);
          assert.equal(transport.isOpen, false);
          assert.equal(h.lock.isQuarantined(id), false);
          assert.equal(h.lock.hasOwner(id), false);
          const closedCard = store.getSummary(card.devSessionId, { scope: GLOBAL });
          assert.equal(closedCard.activeRounds.length, 0);
          assert.equal(closedCard.latest.state, 'closed');
          const other = await openSerial(h.service, { projectKey: PROJECT_B });
          assert.equal(other.getState(), 'connected');
          assert.equal(h.transports.length, 2);
          assert.equal(await h.service.close(other.getInfo().id, { scope: scopeOf(PROJECT_B) }), true);
        } catch (error) {
          bodyFailed = true;
          throw error;
        } finally {
          // 无论断言是否失败都先放行在途 close，再等在途任务收尾，最后销毁；清理异常不得覆盖首错。
          releaseCloseGate();
          if (closePromise !== null) {
            try {
              await closePromise;
            } catch (error) {
              if (cleanupError === null) cleanupError = error;
            }
          }
          try {
            await h.service.dispose();
          } catch (error) {
            if (cleanupError === null) cleanupError = error;
          }
          if (!bodyFailed && cleanupError !== null) throw cleanupError;
        }
      } else {
        const base = new PersistentSessionStore({ filePath, now: clock });
        const control = { failEndOnce: true, endRoundCalls: 0 };
        const store = wrapStoreFailEndOnce(base, control);
        const h = createSerialHarness({ store, now: clock });
        try {
          const session = await openSerial(h.service);
          const id = session.getInfo().id;
          const transport = h.transports[0];
          const card = h.service.listPersistentSessions({ scope: GLOBAL })[0];
          await assert.rejects(
            () => h.service.close(id, { scope: scopeOf(PROJECT_A) }),
            (error) => error?.code === 'session/close-failed',
            '持久封轮失败必须回 close-failed',
          );
          assert.equal(control.endRoundCalls, 1);
          assert.equal(transport.closeCalls, 1, '硬件只关闭一次');
          assert.equal(transport.closed, true);
          assert.deepEqual(h.service.listSessions({ scope: GLOBAL }), []);
          assert.deepEqual(h.service.closingSessionIds, []);
          assert.equal(h.lock.hasOwner(id), false, '已确认硬件释放后物理锁释放');
          assert.equal(base.getSummary(card.devSessionId, { scope: GLOBAL }).activeRounds.length, 1);
          const pending = h.service.pendingPersistentCloseOf(id, { scope: scopeOf(PROJECT_A) });
          assert.notEqual(pending, null);
          assert.equal(pending.devSessionId, card.devSessionId);
          assert.equal(pending.roundId, card.activeRoundId);
          assert.equal(h.service.pendingPersistentCloseOf(id, { scope: scopeOf(PROJECT_B) }), null, '跨项目查询不泄露');
          assert.equal(await h.service.close(id, { scope: scopeOf(PROJECT_B) }), false, '跨项目补封被拒绝');
          assert.equal(control.endRoundCalls, 1);

          const second = await openSerial(h.service, { projectKey: PROJECT_A });
          const secondId = second.getInfo().id;
          assert.notEqual(secondId, id);
          const secondCard = h.service.listPersistentSessions({ scope: GLOBAL })[0];
          assert.equal(secondCard.activeRoundIds.length, 2, '旧轮待补封且新轮活跃');
          const closedOld = await h.service.close(id, { scope: scopeOf(PROJECT_A) });
          assert.equal(closedOld, true, '同项目重试只补封原轮');
          assert.equal(control.endRoundCalls, 2);
          assert.equal(transport.closeCalls, 1, '补封不得再次关闭硬件');
          assert.equal(second.getState(), 'connected');
          assert.equal(h.service.pendingPersistentCloseOf(id, { scope: scopeOf(PROJECT_A) }), null);
          const afterOld = base.getSummary(card.devSessionId, { scope: GLOBAL });
          assert.equal(afterOld.roundCount, 2);
          assert.equal(afterOld.activeRounds.length, 1);
          assert.equal(afterOld.activeRoundId, secondCard.activeRoundId, '补封旧轮不得污染新轮');
          assert.equal(await h.service.close(secondId, { scope: scopeOf(PROJECT_A) }), true);
          assert.equal(base.getSummary(card.devSessionId, { scope: GLOBAL }).activeRounds.length, 0);
          assert.equal(await h.service.close(id, { scope: scopeOf(PROJECT_A) }), false);
          assert.equal(control.endRoundCalls, 3);
        } finally {
          await h.service.dispose();
        }
      }
    });
  });
});

/* ---- P5：断线换代与重连 ---- */

test('item 201 P5: 断线换代与重连保持同一轮、旧代次/迟到事件隔离', async () => {
  await runProperty('P5', async ({ seed, rng }) => {
    await runWithRoot('skylight-item201-p5-', async (root) => {
      const clock = (() => { let tick = 500_000 + seed * 10_000; return () => (tick += 1); })();
      const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
      const store = new PersistentSessionStore({ filePath, now: clock });
      const ports = [{ path: 'COM18', stableId: BOARD_A }];
      const h = createSerialHarness({ store, now: clock, ports: [] });
      h.state.ports = ports;
      try {
        const session = await openSerial(h.service, { stableId: BOARD_A });
        const id = session.getInfo().id;
        const card = h.service.listPersistentSessions({ scope: GLOBAL })[0];
        const roundId = card.activeRoundId;
        const devSessionId = card.devSessionId;
        const cycles = rng.int(1, 3);
        for (let cycle = 0; cycle < cycles; cycle += 1) {
          const oldTransport = h.transports.at(-1);
          const beforeCount = h.transports.length;
          const newPath = `COM${19 + cycle}`;
          const migrateBeforeLoss = rng.chance(0.5);
          // 在旧传输换代前捕获真实回调：换代后直接调用，模拟已入队/迟到的旧传输事件。
          const oldLateCallbacks = {
            data: oldTransport.dataListener,
            error: oldTransport.errorListener,
            close: oldTransport.closeListener,
          };
          assert.equal(typeof oldLateCallbacks.data, 'function', '旧传输 data 回调已绑定');
          assert.equal(typeof oldLateCallbacks.error, 'function', '旧传输 error 回调已绑定');
          assert.equal(typeof oldLateCallbacks.close, 'function', '旧传输 close 回调已绑定');
          oldTransport.isOpen = false;
          if (migrateBeforeLoss) h.state.ports = [{ path: newPath, stableId: BOARD_A }];
          oldTransport.emitClose();
          if (!migrateBeforeLoss) {
            await waitFor(() => session.getState() === 'waiting-device');
            h.state.ports = [{ path: newPath, stableId: BOARD_A }];
          }
          await waitFor(() => h.transports.length > beforeCount && session.getState() === 'connected');
          const newTransport = h.transports.at(-1);
          assert.equal(newTransport.path, newPath);
          await waitFor(() => {
            const round = store.getRoundContext(devSessionId, roundId, { scope: GLOBAL }).round;
            return round.reconnects === cycle + 1 && round.generation === session.getGeneration();
          });
          const round = store.getRoundContext(devSessionId, roundId, { scope: GLOBAL }).round;
          assert.equal(round.state, 'active');
          assert.equal(round.reconnects, cycle + 1);
          assert.equal(round.events.filter((event) => event.kind === 'disconnected').length, cycle + 1);
          assert.equal(round.events.filter((event) => event.kind === 'reconnected').length, cycle + 1);
          assert.equal(round.events.filter((event) => event.kind === 'opened').length, 1);
          assert.equal(round.generation, session.getGeneration());
          assert.equal(h.service.listPersistentSessions({ scope: GLOBAL })[0].activeRoundId, roundId);

          // 旧传输/旧代次迟到事件不得污染新连接：先验证解绑后的 emit 为空操作，再调用已捕获旧回调。
          oldTransport.emitData(Buffer.from(`stale-${cycle}\n`));
          oldTransport.emitError(Object.assign(new Error('stale error'), { code: 'device/offline' }));
          oldTransport.emitClose();
          await new Promise((resolve) => setTimeout(resolve, 15));
          const generationAfterReconnect = session.getGeneration();
          const roundGenerationAfterReconnect = round.generation;
          oldLateCallbacks.data(Buffer.from(`stale-queued-${cycle}\n`));
          oldLateCallbacks.error(Object.assign(new Error('stale queued error'), { code: 'device/offline' }));
          oldLateCallbacks.close();
          await new Promise((resolve) => setTimeout(resolve, 15));
          assert.equal(
            session.getSnapshot().lines.some((line) => line.text === `stale-${cycle}` || line.text === `stale-queued-${cycle}`),
            false,
            '旧代次数据帧（含已入队迟到回调）必须丢弃',
          );
          assert.equal(session.getState(), 'connected');
          assert.equal(session.getGeneration(), generationAfterReconnect, '旧回调不得改写当前代次');
          const roundAfterLateCallbacks = store.getRoundContext(devSessionId, roundId, { scope: GLOBAL }).round;
          assert.equal(roundAfterLateCallbacks.reconnects, cycle + 1);
          assert.equal(roundAfterLateCallbacks.generation, roundGenerationAfterReconnect, '旧回调不得污染存储层代次');
        }

        // 直接向存储投递旧代次帧：必须拒绝为 stale，不新增事件或改代次。
        const current = store.getRoundContext(devSessionId, roundId, { scope: GLOBAL }).round;
        const stale = store.onRuntimeState({
          runtimeSessionId: current.runtimeSessionId,
          roundId,
          state: 'error',
          generation: Math.max(0, current.generation - 1),
          at: clock(),
        });
        assert.equal(stale.accepted, false);
        assert.equal(stale.reason, 'stale-generation');
        const duplicate = store.onRuntimeState({
          runtimeSessionId: current.runtimeSessionId,
          roundId,
          state: 'connected',
          generation: current.generation,
          at: clock(),
        });
        assert.equal(duplicate.accepted, true);
        assert.equal(duplicate.duplicate, true);
        assert.equal(store.getRoundContext(devSessionId, roundId, { scope: GLOBAL }).round.reconnects, cycles);

        // Host 重启：同一轮封存 interrupted，代次/重连历史保留，不重复补事件。
        const generationBeforeDispose = session.getGeneration();
        await h.service.dispose();
        const restarted = new PersistentSessionStore({ filePath, now: clock });
        assert.equal(restarted.isDegraded, false);
        const summary = restarted.getSummary(devSessionId, { scope: GLOBAL });
        assert.equal(summary.roundCount, 1);
        assert.equal(summary.activeRounds.length, 0);
        assert.equal(summary.latest.state, 'interrupted');
        assert.equal(summary.latest.closeReason, 'host-restart');
        const finalRound = restarted.getRoundContext(devSessionId, roundId, { scope: GLOBAL }).round;
        assert.equal(finalRound.reconnects, cycles);
        assert.equal(finalRound.generation, generationBeforeDispose);
        assert.equal(finalRound.events.filter((event) => event.kind === 'interrupted').length, 1);
        assert.equal(finalRound.events.filter((event) => event.kind === 'reconnected').length, cycles);
        const second = new PersistentSessionStore({ filePath, now: clock });
        assert.equal(second.isDegraded, false);
        assert.equal(
          second.getRoundContext(devSessionId, roundId, { scope: GLOBAL })
            .round.events.filter((event) => event.kind === 'interrupted').length,
          1,
          '再次重启不重复补 interrupted',
        );
      } finally {
        await h.service.dispose();
      }
    });
  });
});
