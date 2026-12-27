/**
 * 深睡/重连离线可重放随机序列测试（含 ADV-005 有界资源回归）。
 *
 * 全部离线：真实 `SerialSession` + 进程内假传输/假目录，不接真机、不烧录、不开窗。
 * 覆盖：深睡恢复（设备日志→掉线→缺席发现→同口/换口唤醒→新代次与旧代次隔离）、
 * 断线重连（close/error 掉线、迁移、缺席扫描、瞬时打开失败重试）、换代
 * （stale 回调/写入/configure 重开/烧录挂起恢复/身份冲突失效/终态关闭）、
 * 故障注入（目录解析 throw/null/ambiguous、open/setSignals 失败、传输关闭
 * reject/pending、缺席超时），以及 ADV-005 长期反复重连下 retired 条目数量、
 * 内存滞留与锁扫描耗时（`getTransportReleaseState()`，物理锁回收路径的扫描）
 * 的有界资源回归。
 *
 * 失败输出始终携带可重放种子：
 *   SLEEP_RECONNECT_ID=P1 SLEEP_RECONNECT_SEED=<seed> SLEEP_RECONNECT_CASE=<caseIndex> \
 *     SLEEP_RECONNECT_TIER=pr node --test --test-isolation=none test/sleep-reconnect-sequence.test.mjs
 * 单种子重放必须同时给 ID/SEED/CASE，且 caseIndex/seed 必须与原固定种子表逐项一致；
 * 未命中的性质测试明确 skip，不冒充通过。
 *
 * 分层（同一份测试代码，按环境变量选择种子数）：
 *   - 快速 PR 层（默认）：P1..P4 每性质 8 seeds，P5 4 seeds，共 36 个种子用例；
 *   - 夜间压力层：SLEEP_RECONNECT_TIER=nightly（每性质 6 倍）；
 *   - 发布前长测层：SLEEP_RECONNECT_TIER=release（每性质 24 倍）。
 * 场景完全由 (propertyId, caseIndex, seed) 的确定性 PRNG 决定，单种子重放与批量一致；
 * caseIndex 始终是固定种子表中的原始下标。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SerialSession } from '../host/serial-session.js';

const TEST_FILE = 'test/sleep-reconnect-sequence.test.mjs';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SEED_ENV = 'SLEEP_RECONNECT_SEED';
const CASE_ENV = 'SLEEP_RECONNECT_CASE';
const ID_ENV = 'SLEEP_RECONNECT_ID';
const TIER_ENV = 'SLEEP_RECONNECT_TIER';
const MASK32 = 0xffffffff;

const PROPERTIES = Object.freeze({
  P1: 8, // 深睡恢复：睡眠日志/掉线/缺席发现/同口与换口唤醒/旧代次隔离
  P2: 8, // 断线重连：error/close 掉线、路径迁移、瞬时打开/信号失败重试
  P3: 8, // 换代与失效：stale 回调与写入、configure 重开、烧录挂起恢复、身份冲突
  P4: 8, // 故障注入：解析 throw/null/ambiguous、open/setSignals 失败、close reject/pending、缺席超时
  P5: 4, // ADV-005：长期反复重连下 retired 条目/锁扫描耗时/内存有界
});
const PROPERTY_IDS = Object.freeze(Object.keys(PROPERTIES));
const TIER_FACTORS = Object.freeze({ pr: 1, nightly: 6, release: 24 });

// ADV-005 预算：修复前 1000 次错误掉线重连会累积 1021 条已关闭 retired 条目，
// 每条额外滞留约 425 B 堆内存，锁扫描随条目线性增长；终态清理后有界。
const RETIRED_BUDGET = Object.freeze({
  maxRetainedEntries: 2,
  maxScanAverageMs: 1,
  maxHeapBytesPerReconnect: 2048,
  memoryCycles: 100,
});

const PATHS = Object.freeze(['COM7', 'COM9', 'COM11']);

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
  if (!Object.hasOwn(TIER_FACTORS, raw)) {
    throw new Error(`${TIER_ENV} 必须是 ${Object.keys(TIER_FACTORS).join('/')} 之一，收到 ${JSON.stringify(raw)}`);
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
  const count = PROPERTIES[propertyId] * TIER_FACTORS[TIER];
  const base = fnv1a32(`sleep-reconnect/${propertyId}/${TIER}`);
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

/* ───────────────────────── 离线假传输 / 会话夹具 ───────────────────────── */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(predicate, label, timeoutMs = 3000) {
  const started = performance.now();
  let spins = 0;
  while (!predicate()) {
    if (performance.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    // 同步微任务/下一 tick 能完成的状态迁移不白等系统定时器（Windows 最小粒度 ~15ms）。
    if (spins < 200) {
      await new Promise((resolve) => { setImmediate(resolve); });
      spins += 1;
    } else {
      await sleep(1);
    }
  }
}

function errorWithCode(code, message) {
  return Object.assign(new Error(message), { code });
}

function snapshotTexts(session) {
  return session.getSnapshot().lines.map((line) => line.text);
}

function stateFrames(frames, fromIndex = 0) {
  return frames.slice(fromIndex).filter((frame) => frame.type === 'state');
}

function countText(session, text) {
  return snapshotTexts(session).filter((line) => line === text).length;
}

class SequenceTransport {
  constructor({ path, plan, onEvent, index, options }) {
    this.path = path;
    this.plan = plan;
    this.onEvent = onEvent;
    this.index = index;
    this.options = options;
    this.isOpen = false;
    this.openCalls = 0;
    this.closeCalls = 0;
    this.setSignalsCalls = 0;
    this.writes = [];
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.everDataListener = null;
    this.everErrorListener = null;
    this.everCloseListener = null;
  }

  #record(type, extra = {}) {
    this.onEvent?.({ type, index: this.index, path: this.path, ...extra });
  }

  async open() {
    this.openCalls += 1;
    this.#record('open');
    if (this.plan.openGate !== undefined) await this.plan.openGate.promise;
    if (this.plan.openError !== undefined) {
      this.isOpen = false;
      throw this.plan.openError;
    }
    this.isOpen = true;
    for (const line of this.plan.openBanner ?? []) {
      this.dataListener?.(Buffer.from(`${line}\n`, 'utf8'));
    }
  }

  async setSignals(signals) {
    this.setSignalsCalls += 1;
    this.#record('setSignals', { signals });
    if (this.plan.setSignalsError !== undefined) throw this.plan.setSignalsError;
  }

  async close() {
    this.closeCalls += 1;
    this.#record('close');
    const mode = this.plan.closeMode ?? 'ok';
    if (mode === 'reject') {
      throw this.plan.closeError ?? errorWithCode('session/close-failed', 'injected close failure');
    }
    if (mode === 'pending') {
      if (this.plan.closeGate !== undefined) await this.plan.closeGate.promise;
      if (this.plan.closeRejectOnRelease === true) {
        if (this.plan.closeLeaveOpen !== true) this.isOpen = false;
        throw this.plan.closeError ?? errorWithCode('session/close-failed', 'injected delayed close failure');
      }
      if (this.plan.closeLeaveOpen !== true) this.isOpen = false;
      return;
    }
    if (mode === 'hang') {
      if (this.plan.closeGate !== undefined) await this.plan.closeGate.promise;
      if (this.plan.closeLeaveOpen !== true) this.isOpen = false;
      return;
    }
    this.isOpen = false;
  }

  async write(data) {
    this.#record('write');
    if (this.plan.writeError !== undefined) throw this.plan.writeError;
    const buffer = Buffer.from(data);
    this.writes.push(buffer);
    return { bytesWritten: buffer.length };
  }

  onData(listener) {
    this.dataListener = listener;
    this.everDataListener = listener;
    if (this.plan.leakyListeners === true) return () => {};
    return () => { if (this.dataListener === listener) this.dataListener = null; };
  }

  onError(listener) {
    this.errorListener = listener;
    this.everErrorListener = listener;
    if (this.plan.leakyListeners === true) return () => {};
    return () => { if (this.errorListener === listener) this.errorListener = null; };
  }

  onClose(listener) {
    this.closeListener = listener;
    this.everCloseListener = listener;
    if (this.plan.leakyListeners === true) return () => {};
    return () => { if (this.closeListener === listener) this.closeListener = null; };
  }

  emitData(text) {
    this.dataListener?.(Buffer.from(text, 'utf8'));
  }

  emitError(error = new Error('device unplugged')) {
    this.errorListener?.(error);
  }

  emitClose() {
    this.isOpen = false;
    this.closeListener?.();
  }

  emitLateData(text) {
    this.everDataListener?.(Buffer.from(text, 'utf8'));
  }

  emitLateError(error = new Error('late stale transport error')) {
    this.everErrorListener?.(error);
  }

  emitLateClose() {
    this.isOpen = false;
    this.everCloseListener?.();
  }
}

function createHarness({
  seed,
  caseIndex,
  initialPath = 'COM7',
  options = {},
} = {}) {
  const events = [];
  const created = [];
  const plans = [];
  const gates = [];
  const resolver = { mode: 'ok', path: initialPath, calls: 0 };
  let current = null;
  let nextIndex = 0;

  const resolvePort = async () => {
    resolver.calls += 1;
    if (resolver.mode === 'throw') throw new Error('injected catalog failure');
    if (resolver.mode === 'ambiguous') {
      return { ambiguous: true, matches: [{ path: 'COM7' }, { path: 'COM8' }] };
    }
    if (resolver.mode === 'null') return null;
    return { path: resolver.path };
  };

  const session = new SerialSession({
    id: `sleep-reconnect-${caseIndex}-${seed}`,
    path: '',
    stableId: options.stableId ?? 'USB\\VID_303A&PID_1001\\SLEEP-RECONNECT',
    baudRate: 115200,
    kind: 'native',
    reconnectDelaysMs: [1],
    waitForDeviceMs: 0,
    maxLines: options.maxLines ?? 10000,
    maxBytes: options.maxBytes ?? 4 * 1024 * 1024,
    absenceTimeoutMs: options.absenceTimeoutMs ?? 0,
    writeTimeoutMs: options.writeTimeoutMs ?? 500,
    resolvePort,
    transportFactory: (factoryOptions) => {
      const plan = plans.shift() ?? {};
      for (const gate of [plan.openGate, plan.closeGate]) {
        if (gate !== undefined) gates.push(gate);
      }
      const transport = new SequenceTransport({
        path: factoryOptions.path,
        plan,
        onEvent: (event) => events.push(event),
        index: nextIndex,
        options: factoryOptions,
      });
      nextIndex += 1;
      created.push(transport);
      current = transport;
      return transport;
    },
  });

  const frames = [];
  const unsubscribe = session.subscribe((frame) => frames.push(frame));

  const enqueuePlan = (plan = {}) => {
    plans.push(plan);
    return plan;
  };

  const releasePendingGates = () => {
    for (const gate of gates.splice(0)) {
      try { gate.resolve(); } catch { /* already settled */ }
    }
  };

  const dispose = async () => {
    releasePendingGates();
    try { await session.close(); } catch { /* scenario failure may already have closed/failed it */ }
    unsubscribe?.();
  };

  return {
    session,
    resolver,
    events,
    created,
    frames,
    plans,
    enqueuePlan,
    releasePendingGates,
    dispose,
    get current() { return current; },
  };
}

function queueTransportFailure(h, index) {
  if (index % 2 === 0) {
    h.enqueuePlan({ openError: errorWithCode('port/open-failed', `injected open failure ${index}`) });
  } else {
    h.enqueuePlan({ setSignalsError: errorWithCode('port/configure-failed', `injected setSignals failure ${index}`) });
  }
}

/**
 * 设备重新出现并等待成功后放行：先排队若干失败尝试，再排一个带 openGate 的成功传输。
 * 返回 `{ gate, baselineCreated, successIndex }`，调用方可在放行前断言代次未变。
 */
async function prepareWake(h, {
  targetPath,
  failedAttempts,
  failureOffset = 0,
  openBanner = [],
  leakyListeners = true,
} = {}) {
  h.resolver.mode = 'ok';
  h.resolver.path = targetPath;
  const baselineCreated = h.created.length;
  for (let index = 0; index < failedAttempts; index += 1) {
    queueTransportFailure(h, index + failureOffset);
  }
  const gate = deferred();
  h.enqueuePlan({ openGate: gate, openBanner, leakyListeners });
  await waitFor(
    () => h.created.length === baselineCreated + failedAttempts + 1,
    'success transport pending open gate',
  );
  return { gate, baselineCreated };
}

function pickOtherPath(rng, previous) {
  const candidates = PATHS.filter((path) => path !== previous);
  return rng.pick(candidates);
}

async function causeLoss(h, kind) {
  const transport = h.current;
  if (kind === 'error') transport.emitError(new Error('device unplugged'));
  else if (kind === 'close') transport.emitClose();
  else throw new Error(`unknown loss kind ${kind}`);
  await waitFor(() => h.session.getState() === 'waiting-device', `${kind} loss -> waiting-device`);
  return transport;
}

function measureReleaseScanMs(session, iterations = 64) {
  for (let warm = 0; warm < 8; warm += 1) session.getTransportReleaseState();
  const started = performance.now();
  for (let index = 0; index < iterations; index += 1) session.getTransportReleaseState();
  return (performance.now() - started) / iterations;
}

/* ───────────────────────── P1 深睡恢复 ───────────────────────── */

test('P1: 深睡恢复随机序列——睡眠日志/掉线/缺席发现/换口或同口唤醒/新代次隔离旧传输', async (t) => {
  if (skipUnlessSelected(t, 'P1')) return;
  await runProperty('P1', async ({ seed, caseIndex, rng }) => {
    const h = createHarness({ seed, caseIndex, initialPath: 'COM7' });
    try {
      h.enqueuePlan({ leakyListeners: true });
      await h.session.open();
      assert.equal(h.session.getState(), 'connected');
      let generation = 1;
      let expectedAttempts = 1;
      assert.equal(h.session.getGeneration(), generation);
      assert.equal(h.session.getAttempt(), expectedAttempts);

      const initialTransport = h.current;
      initialTransport.emitData('I (1) boot: RX ready\n');
      await waitFor(() => snapshotTexts(h.session).includes('I (1) boot: RX ready'), 'initial rx line');

      let lastPath = 'COM7';
      let offlineCount = 0;
      let onlineCount = 0;
      const cycles = 1 + rng.int(1, 2);

      for (let cycle = 0; cycle < cycles; cycle += 1) {
        const transport = h.current;
        const frameStart = h.frames.length;
        const sleepLine = `I (${2900 + cycle}) deep_sleep: Entering deep sleep for 300 seconds`;
        const dataLine = `device-cycle-${cycle}-before-sleep`;
        transport.emitData(`${sleepLine}\n`);
        transport.emitData(`${dataLine}\n`);
        await waitFor(() => {
          const texts = snapshotTexts(h.session);
          return texts.includes(sleepLine) && texts.includes(dataLine);
        }, 'sleep declaration line retained');

        const lossKind = rng.chance(0.5) ? 'error' : 'close';
        const oldTransport = await causeLoss(h, lossKind);
        const oldWritesBefore = oldTransport.writes.length;
        const staleGeneration = generation;
        generation += 1;
        offlineCount += 1;
        await waitFor(
          () => countText(h.session, '设备离线，等待重新出现') === offlineCount,
          'offline workflow event',
        );
        assert.equal(h.session.getState(), 'waiting-device');
        let info = h.session.getInfo();
        assert.equal(info.generation, generation);
        assert.equal(info.path, lastPath, '掉线后保留原路径直到重新解析成功');
        assert.equal(info.state, 'waiting-device');
        assert.equal(typeof info.offlineSince, 'number');
        assert.equal(typeof info.lastSeen, 'number');
        assert.equal(info.reconnectAttempt, 0);
        assert.deepEqual(h.session.getChannelAxes(), {
          state: 'open', reachability: 'offline', interfacePresence: 'offline', generation,
        });

        // 缺席期：目录为空 / 抛错都只是发现扫描，不推进代次也不增加连接尝试。
        h.resolver.mode = rng.chance(0.5) ? 'null' : 'throw';
        const callsAtLoss = h.resolver.calls;
        await waitFor(() => h.resolver.calls >= callsAtLoss + 2, 'absent discovery scans');
        assert.equal(h.session.getState(), 'waiting-device');
        assert.equal(h.session.getGeneration(), generation, '发现扫描不得推进代次');
        assert.equal(h.session.getInfo().reconnectAttempt, 0, '发现扫描不算连接尝试');
        assert.equal(await h.session.write('AT').then(() => 'wrote', (error) => error.code), 'device/offline');
        h.session.appendWorkflowEvent('still-subscribed-during-deep-sleep', 'event');
        assert.equal(
          h.frames.some((frame) => frame.type === 'data'
            && frame.lines.some((line) => line.text === 'still-subscribed-during-deep-sleep')),
          true,
          '掉线/深睡期间订阅者必须继续收帧',
        );

        // 唤醒：同口或换口 + 若干失败尝试（打开失败/setSignals失败）+ 成功唤醒横幅。
        const targetPath = rng.chance(0.45) ? lastPath : pickOtherPath(rng, lastPath);
        const failedAttempts = rng.int(0, 2);
        const wakeBanner = [
          'ESP-ROM:esp32s3-20210327',
          'rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)',
          'I (15) boot: wake up from deep sleep',
        ];
        const { gate } = await prepareWake(h, {
          targetPath,
          failedAttempts,
          failureOffset: cycle,
          openBanner: wakeBanner,
          leakyListeners: true,
        });
        assert.equal(h.session.getState(), 'waiting-device', '成功传输 open gate 前仍等待设备');
        assert.equal(h.session.getGeneration(), generation, '失败尝试不得推进代次');
        assert.equal(h.session.getInfo().reconnectAttempt, failedAttempts + 1);
        assert.equal(h.session.getAttempt(), expectedAttempts + failedAttempts + 1);
        gate.resolve();
        await waitFor(() => h.session.getState() === 'connected', 'deep sleep wake reconnect');
        generation += 1;
        expectedAttempts += failedAttempts + 1;
        onlineCount += 1;

        info = h.session.getInfo();
        assert.equal(info.generation, generation);
        assert.equal(info.path, targetPath);
        assert.equal(info.state, 'connected');
        assert.equal(info.offlineSince, null);
        assert.equal(info.reconnectAttempt, failedAttempts + 1);
        assert.equal(typeof info.lastSeen, 'number');
        assert.deepEqual(h.session.getChannelAxes(), {
          state: 'open', reachability: 'online', interfacePresence: 'online', generation,
        });
        const states = stateFrames(h.frames, frameStart);
        assert.deepEqual(
          states.map((frame) => frame.state),
          ['waiting-device', 'connected'],
          '深睡掉线到唤醒只允许 waiting-device → connected，不得出现终态帧',
        );
        assert.equal(states.at(-1).generation, generation);
        assert.equal(states.at(-1).path, targetPath);

        const texts = snapshotTexts(h.session);
        assert.ok(texts.includes(sleepLine), '深睡日志必须在重连后保留');
        assert.ok(texts.includes(dataLine), '掉线前设备行必须保留');
        for (const line of wakeBanner) assert.ok(texts.includes(line), `唤醒启动证据行必须保留：${line}`);
        const onlineLine = `设备重新上线，路径 ${lastPath} → ${targetPath}`;
        assert.ok(texts.includes(onlineLine), `缺少上线迁移事件：${onlineLine}`);
        assert.equal(
          snapshotTexts(h.session).filter((line) => line.startsWith('设备重新上线，路径 ')).length,
          onlineCount,
          '每次恢复只允许一条上线迁移事件',
        );

        // 旧代次传输迟到回调一律丢弃：数据不落缓冲、错误/关闭不触发状态迁移。
        oldTransport.emitLateData(`stale-after-wake-${cycle}`);
        oldTransport.emitLateError(new Error(`stale-error-${cycle}`));
        oldTransport.emitLateClose();
        await sleep(2);
        assert.equal(h.session.getState(), 'connected');
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(snapshotTexts(h.session).includes(`stale-after-wake-${cycle}`), false);
        assert.equal(countText(h.session, '设备离线，等待重新出现'), offlineCount);

        // 旧代次写入必须拒绝，新代次写入落到新传输。
        assert.equal(
          await h.session.write('stale-write', { generation: staleGeneration })
            .then(() => 'wrote', (error) => error.code),
          'device/offline',
        );
        const nextTransport = h.current;
        const written = await h.session.write('AT', { generation });
        assert.equal(written.bytesWritten, 2);
        assert.equal(nextTransport.writes.length, 1);
        assert.equal(oldTransport.writes.length, oldWritesBefore, '旧传输不得再收到新代次写入');
        const afterWriteLine = `device-cycle-${cycle}-after-wake`;
        nextTransport.emitData(`${afterWriteLine}\n`);
        await waitFor(() => snapshotTexts(h.session).includes(afterWriteLine), 'post-wake rx line');
        assert.equal(h.session.getGeneration(), generation);

        lastPath = targetPath;
      }

      const frameStart = h.frames.length;
      const finalTransport = h.current;
      const finalGeneration = generation;
      await h.session.close();
      assert.equal(h.session.getState(), 'disconnected');
      assert.equal(h.session.getGeneration(), finalGeneration + 1);
      const terminalFrames = stateFrames(h.frames, frameStart);
      assert.equal(terminalFrames.at(-1).state, 'disconnected');
      assert.equal(terminalFrames.at(-1).generation, finalGeneration + 1);
      const release = h.session.getTransportReleaseState();
      assert.equal(release.released, true);
      assert.equal(release.retired, 0, '正常确认关闭后不得滞留 retired 条目');
      await assert.rejects(() => h.session.open(), (error) => error.code === 'session/closed');
      finalTransport.emitLateData('late-after-close');
      finalTransport.emitLateError(new Error('late-after-close'));
      assert.equal(snapshotTexts(h.session).includes('late-after-close'), false);
      assert.equal(h.session.getState(), 'disconnected');
      assert.equal(h.session.getGeneration(), finalGeneration + 1);
    } finally {
      await h.dispose();
    }
  });
});

/* ───────────────────────── P2 断线重连 ───────────────────────── */

test('P2: 断线重连随机序列——error/close 掉线、同口与换口迁移、瞬时打开失败重试与计数', async (t) => {
  if (skipUnlessSelected(t, 'P2')) return;
  await runProperty('P2', async ({ seed, caseIndex, rng }) => {
    const h = createHarness({ seed, caseIndex, initialPath: 'COM7' });
    try {
      h.enqueuePlan({ leakyListeners: true });
      await h.session.open();
      let generation = 1;
      let expectedAttempts = 1;
      let lastPath = 'COM7';
      let offlineCount = 0;
      let onlineCount = 0;
      const cycles = 2 + rng.int(0, 1);

      for (let cycle = 0; cycle < cycles; cycle += 1) {
        const transport = h.current;
        const frameStart = h.frames.length;
        const keepLine = `reconnect-keep-${cycle}`;
        transport.emitData(`${keepLine}\n`);
        await waitFor(() => snapshotTexts(h.session).includes(keepLine), 'pre-loss line');

        const lossKind = rng.chance(0.5) ? 'error' : 'close';
        const oldTransport = await causeLoss(h, lossKind);
        const staleGeneration = generation;
        generation += 1;
        offlineCount += 1;
        await waitFor(
          () => countText(h.session, '设备离线，等待重新出现') === offlineCount,
          'offline workflow event',
        );
        let info = h.session.getInfo();
        assert.equal(info.path, lastPath);
        assert.equal(info.generation, generation);
        assert.equal(info.reconnectAttempt, 0);
        assert.equal(typeof info.offlineSince, 'number');
        assert.equal(h.session.getState(), 'waiting-device');

        if (rng.chance(0.6)) {
          h.resolver.mode = rng.chance(0.5) ? 'null' : 'throw';
          const callsAtLoss = h.resolver.calls;
          const extraScans = rng.int(1, 3);
          await waitFor(() => h.resolver.calls >= callsAtLoss + extraScans, 'absent reconnect scans');
          assert.equal(h.session.getState(), 'waiting-device');
          assert.equal(h.session.getGeneration(), generation);
          assert.equal(h.session.getInfo().reconnectAttempt, 0);
        }

        const migrate = cycle % 2 === 1 || rng.chance(0.35);
        const targetPath = migrate ? pickOtherPath(rng, lastPath) : lastPath;
        const failedAttempts = rng.int(0, 2);
        const { gate } = await prepareWake(h, {
          targetPath,
          failedAttempts,
          failureOffset: cycle + 1,
          leakyListeners: true,
        });
        assert.equal(h.session.getState(), 'waiting-device');
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(h.session.getInfo().reconnectAttempt, failedAttempts + 1);
        assert.equal(h.session.getAttempt(), expectedAttempts + failedAttempts + 1);
        gate.resolve();
        await waitFor(() => h.session.getState() === 'connected', 'reconnect after disconnect');
        generation += 1;
        expectedAttempts += failedAttempts + 1;
        onlineCount += 1;

        info = h.session.getInfo();
        assert.equal(info.generation, generation);
        assert.equal(info.path, targetPath, migrate ? '换口后必须更新路径' : '同口重连路径不变');
        assert.equal(info.offlineSince, null);
        assert.equal(info.reconnectAttempt, failedAttempts + 1);
        const states = stateFrames(h.frames, frameStart);
        assert.deepEqual(states.map((frame) => frame.state), ['waiting-device', 'connected']);
        assert.equal(states.at(-1).generation, generation);
        assert.equal(states.at(-1).path, targetPath);

        const texts = snapshotTexts(h.session);
        assert.ok(texts.includes(keepLine));
        assert.ok(texts.includes(`设备重新上线，路径 ${lastPath} → ${targetPath}`));
        assert.equal(
          snapshotTexts(h.session).filter((line) => line.startsWith('设备重新上线，路径 ')).length,
          onlineCount,
          '每次恢复只允许一条上线迁移事件',
        );

        oldTransport.emitLateData(`stale-reconnect-${cycle}`);
        oldTransport.emitLateError(new Error('late old error'));
        oldTransport.emitLateClose();
        await sleep(1);
        assert.equal(h.session.getState(), 'connected');
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(snapshotTexts(h.session).includes(`stale-reconnect-${cycle}`), false);

        assert.equal(
          await h.session.write('old-gen', { generation: staleGeneration })
            .then(() => 'wrote', (error) => error.code),
          'device/offline',
        );
        const currentTransport = h.current;
        await h.session.write(`cycle-${cycle}`, { generation });
        assert.equal(currentTransport.writes.length, 1);
        lastPath = targetPath;
      }

      const finalGeneration = generation;
      await h.session.close();
      assert.equal(h.session.getState(), 'disconnected');
      assert.equal(h.session.getGeneration(), finalGeneration + 1);
      assert.equal(h.session.getTransportReleaseState().retired, 0);
    } finally {
      await h.dispose();
    }
  });
});

/* ───────────────────────── P3 换代与失效 ───────────────────────── */

test('P3: 换代与失效随机序列——stale 回调/写入、configure 重开、烧录挂起恢复与身份冲突', async (t) => {
  if (skipUnlessSelected(t, 'P3')) return;
  await runProperty('P3', async ({ seed, caseIndex, rng }) => {
    const variant = caseIndex % 4;
    const h = createHarness({ seed, caseIndex, initialPath: 'COM7' });
    try {
      h.enqueuePlan({ leakyListeners: true });
      await h.session.open();
      assert.equal(h.session.getState(), 'connected');
      assert.equal(h.session.getGeneration(), 1);
      h.current.emitData('before-generation-change\n');
      await waitFor(() => snapshotTexts(h.session).includes('before-generation-change'), 'seed line');

      if (variant === 0) {
        // 多次掉线重连期间，旧代次迟到数据/错误/关闭与旧代次写入一律失效。
        let generation = 1;
        let lastPath = 'COM7';
        const cycles = 1 + rng.int(0, 1);
        for (let cycle = 0; cycle < cycles; cycle += 1) {
          const staleTransport = h.current;
          const staleGeneration = generation;
          const frameStart = h.frames.length;
          await causeLoss(h, rng.chance(0.5) ? 'error' : 'close');
          generation += 1;
          h.resolver.mode = 'null';
          // 等待期迟到回调也不得制造额外迁移/代次。
          staleTransport.emitLateData(`stale-waiting-${cycle}`);
          staleTransport.emitLateError(new Error('late waiting error'));
          staleTransport.emitLateClose();
          await sleep(1);
          assert.equal(h.session.getState(), 'waiting-device');
          assert.equal(h.session.getGeneration(), generation);
          assert.equal(snapshotTexts(h.session).includes(`stale-waiting-${cycle}`), false);

          const targetPath = cycle % 2 === 0 ? pickOtherPath(rng, lastPath) : lastPath;
          const { gate } = await prepareWake(h, {
            targetPath,
            failedAttempts: rng.int(0, 1),
            failureOffset: cycle,
            leakyListeners: true,
          });
          gate.resolve();
          await waitFor(() => h.session.getState() === 'connected', 'variant0 reconnect');
          generation += 1;
          assert.equal(h.session.getGeneration(), generation);
          assert.equal(h.session.getInfo().path, targetPath);
          const states = stateFrames(h.frames, frameStart);
          assert.deepEqual(states.map((frame) => frame.state), ['waiting-device', 'connected']);
          assert.equal(states.at(-1).generation, generation);
          assert.equal(
            await h.session.write('stale', { generation: staleGeneration })
              .then(() => 'wrote', (error) => error.code),
            'device/offline',
          );
          await h.session.write('fresh', { generation });
          assert.equal(h.current.writes.length, 1);
          lastPath = targetPath;
        }
        await h.session.close();
        assert.equal(h.session.getGeneration(), generation + 1);
        assert.equal(h.session.getState(), 'disconnected');
        return;
      }

      if (variant === 1) {
        // configure 修改 framing 受控重开：代次 +2，旧传输关闭，新传输拿到新参数。
        const oldTransport = h.current;
        const oldGeneration = h.session.getGeneration();
        const nextParity = rng.pick(['even', 'odd']);
        const frameStart = h.frames.length;
        const info = await h.session.configure({ parity: nextParity });
        const generation = oldGeneration + 2;
        assert.equal(info.state, 'connected');
        assert.equal(info.parity, nextParity);
        assert.equal(info.generation, generation);
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(h.created.length, 2);
        const newTransport = h.current;
        assert.notEqual(newTransport, oldTransport);
        assert.equal(newTransport.options.parity, nextParity);
        assert.equal(newTransport.isOpen, true);
        assert.equal(oldTransport.closeCalls, 1);
        assert.equal(oldTransport.isOpen, false);
        const states = stateFrames(h.frames, frameStart).map((frame) => frame.state);
        assert.deepEqual(states, ['reconnecting', 'connected']);
        assert.equal(stateFrames(h.frames, frameStart).at(-1).generation, generation);
        assert.equal(snapshotTexts(h.session).includes('before-generation-change'), true);
        assert.equal(h.session.getTransportReleaseState().released, true);

        oldTransport.emitLateData('stale-after-configure');
        oldTransport.emitLateError(new Error('late after configure'));
        await sleep(1);
        assert.equal(h.session.getState(), 'connected');
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(snapshotTexts(h.session).includes('stale-after-configure'), false);
        assert.equal(
          await h.session.write('stale', { generation: oldGeneration })
            .then(() => 'wrote', (error) => error.code),
          'device/offline',
        );
        await h.session.write('configured', { generation });
        assert.equal(newTransport.writes.length, 1);
        await h.session.close();
        assert.equal(h.session.getGeneration(), generation + 1);
        assert.equal(h.session.getState(), 'disconnected');
        return;
      }

      if (variant === 2) {
        // 烧录挂起/恢复：挂起与恢复各推进一次代次；恢复可迁移到新端口，旧代次仍失效。
        const oldTransport = h.current;
        await h.session.suspendForFlash();
        assert.equal(h.session.getState(), 'flashing');
        let generation = 2;
        assert.equal(h.session.getGeneration(), generation);
        assert.deepEqual(h.session.getChannelAxes(), {
          state: 'suspended', reachability: 'unknown', interfacePresence: 'suspended', generation,
        });
        assert.equal(
          await h.session.write('while-flashing').then(() => 'wrote', (error) => error.code),
          'session/not-connected',
        );
        oldTransport.emitLateData('stale-while-flashing');
        await sleep(1);
        assert.equal(snapshotTexts(h.session).includes('stale-while-flashing'), false);

        const targetPath = rng.chance(0.5) ? 'COM7' : pickOtherPath(rng, 'COM7');
        h.resolver.mode = 'ok';
        h.resolver.path = targetPath;
        await h.session.resumeAfterFlash();
        generation += 1;
        assert.equal(h.session.getState(), 'connected');
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(h.session.getInfo().path, targetPath);
        assert.equal(h.created.length, 2);
        assert.equal(h.current.options.path, targetPath);
        assert.equal(oldTransport.closeCalls, 1);
        assert.equal(snapshotTexts(h.session).includes('before-generation-change'), true);
        assert.equal(
          await h.session.write('stale', { generation: 1 }).then(() => 'wrote', (error) => error.code),
          'device/offline',
        );
        await h.session.write('after-resume', { generation });
        assert.equal(h.current.writes.length, 1);

        // 恢复后再经历一次掉线重连，代次继续按 掉线+1 / 成功连接+1 推进。
        const resumedTransport = h.current;
        resumedTransport.emitError(new Error('device lost after resume'));
        await waitFor(() => h.session.getState() === 'waiting-device', 'loss after resume');
        generation += 1;
        const { gate } = await prepareWake(h, {
          targetPath,
          failedAttempts: rng.int(0, 1),
          failureOffset: 2,
          leakyListeners: true,
        });
        assert.equal(h.session.getGeneration(), generation);
        gate.resolve();
        await waitFor(() => h.session.getState() === 'connected', 'reconnect after resume');
        generation += 1;
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(h.session.getInfo().path, targetPath);
        await h.session.close();
        assert.equal(h.session.getGeneration(), generation + 1);
        assert.equal(h.session.getState(), 'disconnected');
        return;
      }

      // variant === 3：身份冲突立刻撤销可写连接并进入 ambiguous，停止自动发现，旧传输失效。
      const oldTransport = h.current;
      const callsBefore = h.resolver.calls;
      const state = await h.session.noteIdentityConflict(
        '设备身份或端口出现冲突，已撤销连接',
        { matches: [{ path: 'COM7' }, { path: 'COM9' }] },
      );
      assert.equal(state, 'ambiguous');
      // noteIdentityConflict 先撤销旧代次，再进入 ambiguous 边界：代次共推进两次。
      let generation = 3;
      assert.equal(h.session.getGeneration(), generation);
      assert.deepEqual(h.session.getChannelAxes(), {
        state: 'open', reachability: 'ambiguous', interfacePresence: 'ambiguous', generation,
      });
      assert.equal(await h.session.write('x').then(() => 'wrote', (error) => error.code), 'device/ambiguous');
      oldTransport.emitLateData('stale-in-ambiguous');
      oldTransport.emitLateError(new Error('late ambiguous error'));
      oldTransport.emitLateClose();
      await sleep(10);
      assert.equal(h.session.getState(), 'ambiguous');
      assert.equal(h.session.getGeneration(), generation);
      assert.equal(h.resolver.calls, callsBefore, 'ambiguous 后不得继续自动发现');
      assert.equal(snapshotTexts(h.session).includes('stale-in-ambiguous'), false);
      await waitFor(() => h.session.getTransportReleaseState().released === true, 'conflict retired close released');
      assert.equal(h.session.getTransportReleaseState().retired, 0);
      await h.session.close();
      generation += 1;
      assert.equal(h.session.getState(), 'disconnected');
      assert.equal(h.session.getGeneration(), generation);
      await assert.rejects(() => h.session.open(), (error) => error.code === 'session/closed');
    } finally {
      await h.dispose();
    }
  });
});

/* ───────────────────────── P4 故障注入 ───────────────────────── */

test('P4: 故障注入随机序列——初始打开/重连失败重试、ambiguous、关闭失败滞留与缺席超时', async (t) => {
  if (skipUnlessSelected(t, 'P4')) return;
  await runProperty('P4', async ({ seed, caseIndex, rng }) => {
    const variant = caseIndex % 4;
    if (variant === 3) {
      const h = createHarness({ seed, caseIndex, initialPath: 'COM7', options: { absenceTimeoutMs: 20 } });
      try {
        h.enqueuePlan();
        await h.session.open();
        assert.equal(h.session.getState(), 'connected');
        h.current.emitData('kept-before-absence-timeout\n');
        await waitFor(() => snapshotTexts(h.session).includes('kept-before-absence-timeout'), 'pre-timeout line');
        const oldTransport = h.current;
        const callsBefore = h.resolver.calls;
        h.resolver.mode = 'null';
        await causeLoss(h, 'error');
        const generation = 2;
        assert.equal(h.session.getGeneration(), generation);
        await waitFor(() => h.session.getState() === 'error', 'absence timeout error state', 2000);
        assert.equal(h.session.getGeneration(), generation, '缺席超时只落 error，不推进代次');
        const info = h.session.getInfo();
        assert.equal(info.state, 'error');
        assert.equal(typeof info.offlineSince, 'number');
        assert.equal(typeof info.lastSeen, 'number');
        assert.deepEqual(h.session.getChannelAxes(), {
          state: 'error', reachability: 'offline', interfacePresence: 'offline', generation,
        });
        const lastState = stateFrames(h.frames).at(-1);
        assert.equal(lastState.state, 'error');
        assert.equal(lastState.code, 'device/timeout');
        assert.ok(snapshotTexts(h.session).includes('kept-before-absence-timeout'), '超时后日志必须保留');
        const callsAtError = h.resolver.calls;
        assert.ok(callsAtError >= callsBefore);
        await sleep(15);
        assert.equal(h.resolver.calls, callsAtError, '缺席超时后不再继续扫描');
        assert.equal(
          await h.session.write('AT').then(() => 'wrote', (error) => error.code),
          'session/not-connected',
        );
        oldTransport.emitLateError(new Error('late timeout error'));
        assert.equal(h.session.getState(), 'error');
        await h.session.close();
        assert.equal(h.session.getState(), 'disconnected');
        assert.equal(h.session.getGeneration(), generation + 1);
        return;
      } finally {
        await h.dispose();
      }
    }

    if (variant === 2) {
      const closeFaultKind = ((caseIndex >> 2) % 2 === 0) ? 'reject' : 'pending';
      const closeGate = deferred();
      const initialPlan = closeFaultKind === 'reject'
        ? { closeMode: 'reject', closeError: errorWithCode('session/close-failed', 'injected close failure') }
        : { closeMode: 'pending', closeGate };
      const h = createHarness({ seed, caseIndex, initialPath: 'COM7' });
      try {
        h.enqueuePlan(initialPlan);
        await h.session.open();
        assert.equal(h.session.getState(), 'connected');
        const oldTransport = h.current;
        h.resolver.mode = 'null';
        await causeLoss(h, 'error');
        await sleep(1);
        const waitingGeneration = 2;
        assert.equal(h.session.getGeneration(), waitingGeneration);
        assert.equal(h.session.getState(), 'waiting-device');
        let release = h.session.getTransportReleaseState();
        assert.equal(release.released, false);
        assert.equal(release.failed, closeFaultKind === 'reject');
        assert.equal(release.pending, closeFaultKind === 'pending');
        assert.equal(release.retired, 1, '关闭未确认的旧句柄必须保留在 retired 中');
        assert.equal(oldTransport.isOpen, true, '未确认关闭时驱动句柄仍被占用');

        if (closeFaultKind === 'reject') {
          // 驱动随后交还句柄：确认释放后终态条目立即删除，锁扫描恢复。
          oldTransport.isOpen = false;
          release = h.session.getTransportReleaseState();
          assert.equal(release.released, true);
          assert.equal(release.failed, false);
          assert.equal(release.pending, false);
          assert.equal(release.retired, 0, '确认释放的 retired 条目必须删除');
        } else {
          // pending 期间可正常重连，但旧句柄未确认前锁仍不得视为已释放；放行后删除。
          h.resolver.mode = 'ok';
          h.resolver.path = rng.chance(0.5) ? 'COM7' : pickOtherPath(rng, 'COM7');
          h.enqueuePlan({ leakyListeners: true });
          await waitFor(() => h.session.getState() === 'connected', 'reconnect while old close pending');
          assert.equal(h.session.getState(), 'connected');
          assert.equal(h.session.getGeneration(), waitingGeneration + 1);
          release = h.session.getTransportReleaseState();
          assert.equal(release.released, false, '旧句柄未确认关闭前不得报告已释放');
          assert.equal(release.pending, true);
          assert.equal(release.retired, 1);
          oldTransport.emitLateData('stale-pending-close-old');
          assert.equal(snapshotTexts(h.session).includes('stale-pending-close-old'), false);
          closeGate.resolve();
          await waitFor(() => h.session.getTransportReleaseState().released === true, 'pending close released');
          release = h.session.getTransportReleaseState();
          assert.equal(release.pending, false);
          assert.equal(release.retired, 0, '关闭终态后 pending 条目必须删除');
          assert.equal(h.session.getState(), 'connected');
        }

        // 确认释放后重连路径正常，最终显式关闭干净。
        if (closeFaultKind === 'reject') {
          const targetPath = rng.chance(0.5) ? 'COM7' : pickOtherPath(rng, 'COM7');
          const { gate } = await prepareWake(h, {
            targetPath,
            failedAttempts: 0,
            leakyListeners: true,
          });
          gate.resolve();
          await waitFor(() => h.session.getState() === 'connected', 'reconnect after close failure released');
          assert.equal(h.session.getGeneration(), waitingGeneration + 1);
        }
        const finalGeneration = h.session.getGeneration();
        await h.session.close();
        assert.equal(h.session.getState(), 'disconnected');
        assert.equal(h.session.getGeneration(), finalGeneration + 1);
        assert.equal(h.session.getTransportReleaseState().retired, 0);
        return;
      } finally {
        closeGate.resolve();
        await h.dispose();
      }
    }

    if (variant === 1) {
      const h = createHarness({ seed, caseIndex, initialPath: 'COM7' });
      try {
        h.enqueuePlan({ leakyListeners: true });
        await h.session.open();
        assert.equal(h.session.getState(), 'connected');
        h.current.emitData('before-ambiguous\n');
        await waitFor(() => snapshotTexts(h.session).includes('before-ambiguous'), 'pre-ambiguous line');
        const oldTransport = h.current;
        await causeLoss(h, rng.chance(0.5) ? 'error' : 'close');
        const waitingGeneration = 2;
        assert.equal(h.session.getGeneration(), waitingGeneration);
        const waiter = h.session.waitForOnline({ timeoutMs: 1500 });
        waiter.catch(() => {});
        h.resolver.mode = 'ambiguous';
        await waitFor(() => h.session.getState() === 'ambiguous', 'reconnect ambiguous');
        const generation = waitingGeneration + 1;
        assert.equal(h.session.getGeneration(), generation);
        await assert.rejects(waiter, (error) => error.code === 'device/ambiguous');
        assert.deepEqual(h.session.getChannelAxes(), {
          state: 'open', reachability: 'ambiguous', interfacePresence: 'ambiguous', generation,
        });
        const callsAtAmbiguous = h.resolver.calls;
        await sleep(10);
        assert.equal(h.resolver.calls, callsAtAmbiguous, 'ambiguous 后停止自动发现');
        assert.equal(h.session.getState(), 'ambiguous');
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(
          await h.session.write('AT').then(() => 'wrote', (error) => error.code),
          'device/ambiguous',
        );
        oldTransport.emitLateData('stale-ambiguous-data');
        oldTransport.emitLateError(new Error('late ambiguous'));
        assert.equal(snapshotTexts(h.session).includes('stale-ambiguous-data'), false);
        const texts = snapshotTexts(h.session);
        assert.ok(texts.some((line) => line.includes('COM7') && line.includes('COM8')), 'ambiguous 事件需列出冲突端口');
        assert.equal(snapshotTexts(h.session).includes('before-ambiguous'), true);
        await h.session.close();
        assert.equal(h.session.getState(), 'disconnected');
        assert.equal(h.session.getGeneration(), generation + 1);
        return;
      } finally {
        await h.dispose();
      }
    }

    // variant === 0：初始打开失败 → 自动恢复；掉线后目录 throw/null 与 open/setSignals 失败重试。
    const h = createHarness({ seed, caseIndex, initialPath: 'COM7' });
    try {
      h.enqueuePlan({ openError: errorWithCode('port/open-failed', 'injected initial open failure') });
      const initialGate = deferred();
      h.enqueuePlan({ openGate: initialGate, leakyListeners: true });
      await h.session.open();
      assert.equal(h.session.getState(), 'waiting-device');
      const initialWaitingGeneration = 1;
      assert.equal(h.session.getGeneration(), initialWaitingGeneration);
      await waitFor(() => h.created.length === 2, 'initial failed open followed by presence attempt');
      assert.equal(h.session.getState(), 'waiting-device');
      assert.equal(h.session.getGeneration(), initialWaitingGeneration);
      assert.equal(h.session.getInfo().reconnectAttempt, 1);
      assert.equal(h.session.getAttempt(), 2, '初始打开尝试 + 第一次自动恢复尝试');
      initialGate.resolve();
      await waitFor(() => h.session.getState() === 'connected', 'initial open recovery');
      let generation = 2;
      let expectedAttempts = 2;
      assert.equal(h.session.getGeneration(), generation);
      h.current.emitData('after-initial-open-recovery\n');
      await waitFor(() => snapshotTexts(h.session).includes('after-initial-open-recovery'), 'post initial recovery line');

      const oldTransport = h.current;
      await causeLoss(h, rng.chance(0.5) ? 'error' : 'close');
      generation += 1;
      assert.equal(h.session.getGeneration(), generation, '掉线推进一次代次');
      assert.equal(h.session.getState(), 'waiting-device');
      h.resolver.mode = rng.pick(['throw', 'null']);
      const callsAtLoss = h.resolver.calls;
      await waitFor(() => h.resolver.calls >= callsAtLoss + 2, 'resolver fault retries');
      assert.equal(h.session.getState(), 'waiting-device');
      assert.equal(h.session.getGeneration(), generation);
      assert.equal(h.session.getInfo().reconnectAttempt, 0, '目录解析失败不算连接尝试');

      const targetPath = rng.chance(0.5) ? 'COM7' : pickOtherPath(rng, 'COM7');
      const failedAttempts = rng.int(1, 2);
      const { gate } = await prepareWake(h, {
        targetPath,
        failedAttempts,
        failureOffset: caseIndex,
        leakyListeners: true,
      });
      assert.equal(h.session.getState(), 'waiting-device');
      assert.equal(h.session.getGeneration(), generation, 'open/setSignals 失败不推进代次');
      assert.equal(h.session.getInfo().reconnectAttempt, failedAttempts + 1);
      assert.equal(h.session.getAttempt(), expectedAttempts + failedAttempts + 1);
      gate.resolve();
      await waitFor(() => h.session.getState() === 'connected', 'recovery after injected faults');
      generation += 1;
      expectedAttempts += failedAttempts + 1;
      assert.equal(h.session.getGeneration(), generation);
      assert.equal(h.session.getInfo().path, targetPath);
      oldTransport.emitLateData('stale-after-faults');
      await sleep(1);
      assert.equal(snapshotTexts(h.session).includes('stale-after-faults'), false);
      await h.session.write('ok', { generation });
      assert.equal(h.current.writes.length, 1);
      await h.session.close();
      assert.equal(h.session.getState(), 'disconnected');
      assert.equal(h.session.getGeneration(), generation + 1);
    } finally {
      await h.dispose();
    }
  });
});

/* ───────────────────────── P5 ADV-005 有界资源 ───────────────────────── */

test('P5: ADV-005 长期反复重连——retired 条目数量与锁扫描耗时线性增长被终态清理截断', async (t) => {
  if (skipUnlessSelected(t, 'P5')) return;
  await runProperty('P5', async ({ seed, caseIndex, rng }) => {
    const h = createHarness({ seed, caseIndex, initialPath: 'COM7', options: { maxLines: 64 } });
    try {
      h.enqueuePlan({ leakyListeners: true });
      await h.session.open();
      let generation = 1;
      let path = 'COM7';
      const cycles = 28 + rng.int(0, 8);
      let maxRetired = 0;
      let maxScanMs = 0;

      for (let cycle = 0; cycle < cycles; cycle += 1) {
        const oldTransport = h.current;
        const lossKind = rng.chance(0.7) ? 'error' : 'close';
        await causeLoss(h, lossKind);
        generation += 1;
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(h.session.getState(), 'waiting-device');

        if (rng.chance(0.2)) path = pickOtherPath(rng, path);
        h.resolver.mode = 'ok';
        h.resolver.path = path;
        const failedAttempts = rng.chance(0.15) ? 1 : 0;
        for (let index = 0; index < failedAttempts; index += 1) {
          queueTransportFailure(h, cycle);
        }
        h.enqueuePlan({ leakyListeners: rng.chance(0.2) });
        await waitFor(() => h.session.getState() === 'connected', `long-run reconnect cycle ${cycle}`);
        generation += 1;
        assert.equal(h.session.getGeneration(), generation);
        assert.equal(h.session.getInfo().path, path);
        oldTransport.emitLateData(`stale-long-run-${cycle}`);
        if (cycle % 16 === 0) {
          assert.equal(snapshotTexts(h.session).includes(`stale-long-run-${cycle}`), false);
        }

        if (cycle % 8 === 0 || cycle === cycles - 1) {
          const release = h.session.getTransportReleaseState();
          assert.equal(release.released, true);
          assert.equal(release.pending, false);
          assert.equal(release.failed, false);
          maxRetired = Math.max(maxRetired, release.retired);
          assert.ok(
            release.retired <= RETIRED_BUDGET.maxRetainedEntries,
            `retired 条目必须保持有界，实际 ${release.retired}（预算 ${RETIRED_BUDGET.maxRetainedEntries}）`,
          );
          const scanMs = measureReleaseScanMs(h.session, 64);
          maxScanMs = Math.max(maxScanMs, scanMs);
          assert.ok(
            scanMs <= RETIRED_BUDGET.maxScanAverageMs,
            `锁扫描平均耗时 ${scanMs.toFixed(4)}ms 超过预算 ${RETIRED_BUDGET.maxScanAverageMs}ms`,
          );
        }
      }

      const release = h.session.getTransportReleaseState();
      assert.equal(release.retired, 0, `长期重连结束后已确认关闭的 retired 条目必须清空，实际 ${release.retired}`);
      assert.equal(maxRetired <= RETIRED_BUDGET.maxRetainedEntries, true);
      assert.equal(maxScanMs <= RETIRED_BUDGET.maxScanAverageMs, true);
      const generationBeforeClose = generation;
      await h.session.close();
      assert.equal(h.session.getState(), 'disconnected');
      assert.equal(h.session.getGeneration(), generationBeforeClose + 1);
      assert.equal(h.session.getTransportReleaseState().retired, 0);
    } finally {
      await h.dispose();
    }
  });
});

/* ───────────────────────── ADV-005 确定性回归 ───────────────────────── */

test('ADV-005: 待确认关闭的 retired 条目保留，关闭终态（确认交还句柄）后删除', async (t) => {
  const gateOne = deferred();
  const gateTwo = deferred();
  const h = createHarness({ seed: 1, caseIndex: 0, initialPath: 'COM7' });
  try {
    h.enqueuePlan({ closeMode: 'pending', closeGate: gateOne, leakyListeners: true });
    await h.session.open();
    assert.equal(h.session.getState(), 'connected');
    const firstTransport = h.current;
    h.resolver.mode = 'null';

    firstTransport.emitError(new Error('device unplugged (pending close 1)'));
    await waitFor(() => h.session.getState() === 'waiting-device', 'first loss waiting');
    await sleep(1);
    let release = h.session.getTransportReleaseState();
    assert.equal(release.released, false);
    assert.equal(release.pending, true);
    assert.equal(release.failed, false);
    assert.equal(release.retired, 1, '关闭未确认：只保留这一条待确认条目');
    assert.equal(firstTransport.isOpen, true);

    // 旧句柄未确认期间仍可重连，新传输正常写；待确认旧条目继续保留。
    h.resolver.mode = 'ok';
    h.resolver.path = 'COM9';
    h.enqueuePlan({ closeMode: 'pending', closeGate: gateTwo, leakyListeners: true });
    await waitFor(() => h.session.getState() === 'connected', 'reconnect with pending old close');
    assert.equal(h.session.getGeneration(), 3);
    assert.equal(h.session.getInfo().path, 'COM9');
    release = h.session.getTransportReleaseState();
    assert.equal(release.released, false, '仍有待确认关闭句柄时不得报告已释放');
    assert.equal(release.pending, true);
    assert.equal(release.retired, 1);
    const secondTransport = h.current;
    await h.session.write('new-generation', { generation: 3 });
    assert.equal(secondTransport.writes.length, 1);
    assert.equal(firstTransport.writes.length, 0);

    // 第二次掉线再淘汰一条待确认句柄：两条都保留，直到各自关闭终态。
    secondTransport.emitError(new Error('device unplugged (pending close 2)'));
    await waitFor(() => h.session.getState() === 'waiting-device', 'second loss waiting');
    await sleep(1);
    release = h.session.getTransportReleaseState();
    assert.equal(release.released, false);
    assert.equal(release.pending, true);
    assert.equal(release.retired, 2, '两个关闭均未确认时保留两条待确认条目');

    // 第一条关闭终于确认：只删除它，第二条继续保留。
    gateOne.resolve();
    await waitFor(() => firstTransport.isOpen === false, 'first pending close settled');
    await sleep(1);
    release = h.session.getTransportReleaseState();
    assert.equal(release.released, false);
    assert.equal(release.pending, true);
    assert.equal(release.retired, 1, '已确认关闭的条目必须删除，仅保留未确认条目');

    gateTwo.resolve();
    await waitFor(() => secondTransport.isOpen === false, 'second pending close settled');
    await waitFor(() => h.session.getTransportReleaseState().retired === 0, 'second retired entry pruned');
    release = h.session.getTransportReleaseState();
    assert.equal(release.released, true);
    assert.equal(release.pending, false);
    assert.equal(release.failed, false);
    assert.equal(release.retired, 0);

    await h.session.close();
    assert.equal(h.session.getState(), 'disconnected');
    assert.equal(h.session.getTransportReleaseState().retired, 0);
  } finally {
    gateOne.resolve();
    gateTwo.resolve();
    await h.dispose();
  }
});

test('ADV-005: 关闭失败且句柄仍被占用的条目保留失败态，句柄释放后删除', async (t) => {
  const h = createHarness({ seed: 2, caseIndex: 0, initialPath: 'COM7' });
  try {
    h.enqueuePlan({
      closeMode: 'reject',
      closeError: errorWithCode('session/close-failed', 'injected close failure'),
      leakyListeners: true,
    });
    await h.session.open();
    assert.equal(h.session.getState(), 'connected');
    const oldTransport = h.current;
    h.resolver.mode = 'null';
    oldTransport.emitError(new Error('device unplugged'));
    await waitFor(() => h.session.getState() === 'waiting-device', 'loss waiting');
    await sleep(1);
    let release = h.session.getTransportReleaseState();
    assert.equal(release.released, false);
    assert.equal(release.failed, true);
    assert.equal(release.pending, false);
    assert.equal(release.retired, 1, '关闭失败但句柄未交还：保留条目');
    assert.equal(oldTransport.isOpen, true);

    // 驱动事后交还句柄（isOpen=false）：锁扫描确认已释放并清掉终态条目。
    oldTransport.isOpen = false;
    release = h.session.getTransportReleaseState();
    assert.equal(release.released, true);
    assert.equal(release.failed, false);
    assert.equal(release.pending, false);
    assert.equal(release.retired, 0);

    await h.session.close();
    assert.equal(h.session.getState(), 'disconnected');
    assert.equal(h.session.getTransportReleaseState().retired, 0);
  } finally {
    await h.dispose();
  }
});

test('ADV-005: 长期反复重连后旧传输不滞留（子进程 --expose-gc 测量有界堆增长）', () => {
  const moduleUrl = pathToFileURL(join(ROOT, 'host/serial-session.js')).href;
  const cycles = RETIRED_BUDGET.memoryCycles;
  const script = `
import { performance } from 'node:perf_hooks';
const { SerialSession } = await import(process.env.SLEEP_RECONNECT_CHILD_MODULE);
class FakeTransport {
  constructor() {
    this.isOpen = false;
    this.errorListener = null;
    this.closeListener = null;
    this.dataListener = null;
    this.writes = [];
    this.heapPayload = new Array(512).fill(0x41414141);
  }
  async open() { this.isOpen = true; }
  async close() { this.isOpen = false; this.closeListener?.(); }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  async setSignals() {}
  async write(data) { return { bytesWritten: Buffer.byteLength(data) }; }
  emitError(error) { this.errorListener?.(error); }
}
async function waitFor(predicate) {
  const started = performance.now();
  while (!predicate()) {
    if (performance.now() - started > 5000) throw new Error('child wait timeout');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
let current = null;
let created = 0;
const session = new SerialSession({
  id: 'adv005-memory',
  path: 'COM7',
  baudRate: 115200,
  stableId: 'ADV005-MEMORY',
  reconnectDelaysMs: [0],
  maxLines: 16,
  maxBytes: 64 * 1024,
  resolvePort: async () => ({ path: 'COM7' }),
  transportFactory: () => {
    current = new FakeTransport();
    created += 1;
    return current;
  },
});
await session.open();
for (let index = 0; index < 30; index += 1) {
  current.emitError(new Error('warmup loss'));
  await waitFor(() => session.getState() === 'connected');
}
await new Promise((resolve) => setTimeout(resolve, 40));
global.gc();
await new Promise((resolve) => setTimeout(resolve, 5));
global.gc();
const before = process.memoryUsage().heapUsed;
for (let index = 0; index < ${cycles}; index += 1) {
  current.emitError(new Error('measured loss'));
  await waitFor(() => session.getState() === 'connected');
}
await new Promise((resolve) => setTimeout(resolve, 40));
global.gc();
await new Promise((resolve) => setTimeout(resolve, 5));
global.gc();
const after = process.memoryUsage().heapUsed;
const release = session.getTransportReleaseState();
console.log('ADV005_MEM ' + JSON.stringify({
  cycles: ${cycles},
  created,
  heapDeltaBytes: after - before,
  retired: release.retired,
  released: release.released,
}));
await session.close();
`;
  const run = spawnSync(
    process.execPath,
    ['--expose-gc', '--input-type=module', '-e', script],
    {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, SLEEP_RECONNECT_CHILD_MODULE: moduleUrl },
    },
  );
  assert.equal(run.status, 0, `ADV-005 memory child failed:\n${run.stdout}\n${run.stderr}`);
  const line = String(run.stdout ?? '').split(/\r?\n/).reverse().find((text) => text.startsWith('ADV005_MEM '));
  assert.ok(line, `missing ADV005_MEM output:\n${run.stdout}\n${run.stderr}`);
  const measured = JSON.parse(line.slice('ADV005_MEM '.length));
  assert.equal(measured.cycles, cycles);
  assert.ok(measured.created >= cycles, `expected >= ${cycles} transports, got ${measured.created}`);
  assert.equal(measured.retired, 0, '旧传输的 retired 条目必须清零，否则旧传输对象会被一直引用');
  assert.equal(measured.released, true);
  const perReconnect = measured.heapDeltaBytes / cycles;
  assert.ok(
    perReconnect <= RETIRED_BUDGET.maxHeapBytesPerReconnect,
    `每次重连滞留堆内存 ${perReconnect.toFixed(1)} B 超过预算 ${RETIRED_BUDGET.maxHeapBytesPerReconnect} B`
      + `（${cycles} 次重连共增长 ${measured.heapDeltaBytes} B）`,
  );
});

/* ───────────────────────── 重放元测试 ───────────────────────── */

const RUN_REPLAY_META_TESTS = SEED_OVERRIDE === null && CASE_OVERRIDE === null && PROPERTY_OVERRIDE === null;

function registerReplayMetaTest(name, body) {
  if (RUN_REPLAY_META_TESTS) test(name, body);
}

function childEnv(overrides) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('SLEEP_RECONNECT_')) env[key] = value;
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
    timeout: 120_000,
    env: childEnv(envOverrides),
  });
  return { result, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
}

registerReplayMetaTest('M1 replay 元测试：失败文本携带可重放种子与完整命令', () => {
  const seeds = fixedSeedsFor('P1');
  const text = formatReplayFailure('P1', seeds[0], 0, 'boom');
  assert.match(text, new RegExp(`\\[P1\\]\\[tier=${TIER}\\]\\[seed=${seeds[0]}\\]\\[caseIndex=0\\]`));
  assert.match(
    text,
    new RegExp(`replay: ${ID_ENV}=P1 ${SEED_ENV}=${seeds[0]} ${CASE_ENV}=0 ${TIER_ENV}=${TIER} `
      + `node --test --test-isolation=none test\\/sleep-reconnect-sequence\\.test\\.mjs`),
  );
});

registerReplayMetaTest('M2 replay 元测试：单种子子进程重放同一性质/索引并拒绝对不上种子表的静默换场景', () => {
  const seeds = fixedSeedsFor('P1');
  const replay = runReplayChild({
    [ID_ENV]: 'P1',
    [SEED_ENV]: String(seeds[0]),
    [CASE_ENV]: '0',
    [TIER_ENV]: TIER,
  }, '^P1:');
  assert.equal(replay.result.status, 0, replay.output);
  assert.match(replay.output, /P1: 深睡恢复随机序列/);
  assert.doesNotMatch(replay.output, /P2: 断线重连随机序列[^\n]*\n\s*ok/, '非目标性质不得执行');

  const mismatch = runReplayChild({
    [ID_ENV]: 'P1',
    [SEED_ENV]: String((seeds[0] + 1) >>> 0),
    [CASE_ENV]: '0',
    [TIER_ENV]: TIER,
  }, '^P1:');
  assert.notEqual(mismatch.result.status, 0, '种子与固定种子表不一致必须拒绝而不是换场景');
  assert.match(mismatch.output, /拒绝静默换场景/);

  const missingCase = runReplayChild({
    [ID_ENV]: 'P1',
    [SEED_ENV]: String(seeds[0]),
    [TIER_ENV]: TIER,
  }, '^P1:');
  assert.notEqual(missingCase.result.status, 0, '缺少 CASE 的显式重放必须拒绝');
  assert.match(missingCase.output, /必须成对提供/);
});
