/**
 * item 200：串口会话与 Debug 探针/OpenOCD 并发互斥的可重放测试。
 *
 * 所有夹具离线：串口用 FakeSerialSession / 测试传输替身，Debug 用内存适配器替身，
 * 不接真机、不烧录、不启动真实 OpenOCD、不开窗。
 *
 * 并发调度使用确定性种子（mulberry32）；默认跑多组固定种子，失败时在错误消息里打印
 * 种子与重放命令：`SKYLIGHT_SERIAL_DEBUG_SEED=<seed> node --test --test-isolation=none test/serial-debug-concurrency.test.mjs`。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createDeviceService } from '../host/device-service.js';
import { PhysicalPortLock, physicalPortResourceKeys } from '../host/physical-port-lock.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { actionHarness } from './action-harness.mjs';

const TEST_FILE = 'test/serial-debug-concurrency.test.mjs';
const SEED_ENV = 'SKYLIGHT_SERIAL_DEBUG_SEED';
const DEFAULT_SEEDS = Object.freeze([2001, 2002, 2003, 2004, 2005, 2006]);
const T0 = 1_760_000_000_000;

const PROJECT_A = 'C:/fake/project-a';
const PROJECT_B = 'C:/fake/project-b';
const PROJECT_C = 'C:/fake/project-c';
const MAC_A = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'CC:68:C7:8D:B4:0D';
const MAC_C = 'CC:68:C7:8D:B4:0E';
const DEVICE_A = `esp32s3:${MAC_A}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const DEVICE_C = `esp32s3:${MAC_C}`;
const PROBE_A = `usb-jtag:${MAC_A}`;
const PROBE_B = `usb-jtag:${MAC_B}`;
const PNP_A = 'USB\\VID_303A&PID_1001\\LOCK-A';
const PNP_B = 'USB\\VID_303A&PID_1001\\LOCK-B';
const scopeOf = (projectKey) => ({ level: 'project', projectKey });

const ROOT = await mkdtemp(join(tmpdir(), 'skylight-item200-'));
let worldSequence = 0;
after(async () => {
  await rm(ROOT, { recursive: true, force: true }).catch(() => {});
});

function homeDirForWorld(label = 'world') {
  const dir = join(ROOT, `${label}-${++worldSequence}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function seedsFor() {
  const raw = process.env[SEED_ENV];
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_SEEDS];
  const trimmed = raw.trim();
  if (!/^(0|[1-9][0-9]*)$/.test(trimmed) || Number(trimmed) > 0xffffffff) {
    throw new Error(`${SEED_ENV} 必须是 0..4294967295 的十进制整数，收到 ${JSON.stringify(raw)}`);
  }
  return [Number(trimmed) >>> 0];
}

function replayCommand(seed) {
  return `${SEED_ENV}=${seed} node --test --test-isolation=none ${TEST_FILE}`;
}

/**
 * 确定性并发调度器：每个需要让出执行权的点调用 `hold(label)`；调度器用种子随机选择
 * 下一个被放行的等待者，因此同一 seed 产生同一交错顺序，换 seed 覆盖其他交错。
 */
function createSeededScheduler(seed) {
  const next = mulberry32(seed);
  const waiters = [];
  const trace = [];
  let steps = 0;
  const hold = (label) => {
    const deferred = Promise.withResolvers();
    const waiter = { label, resolve: deferred.resolve };
    waiters.push(waiter);
    trace.push(`wait:${label}`);
    return deferred.promise;
  };
  const run = async (tasks) => {
    let remaining = tasks.length;
    const wrapped = tasks.map((task) => (async () => {
      try {
        return { ok: true, value: await task() };
      } catch (error) {
        return { ok: false, error };
      } finally {
        remaining -= 1;
      }
    })());
    let idle = 0;
    while (remaining > 0) {
      await new Promise((resolve) => setImmediate(resolve));
      if (remaining <= 0) break;
      if (waiters.length === 0) {
        idle += 1;
        if (idle > 200) {
          throw new Error(`seeded scheduler 卡住：剩余任务 ${remaining}，重放命令 ${replayCommand(seed)}`);
        }
        continue;
      }
      idle = 0;
      const index = Math.min(waiters.length - 1, Math.floor(next() * waiters.length));
      const [chosen] = waiters.splice(index, 1);
      trace.push(`go:${chosen.label}`);
      chosen.resolve();
      steps += 1;
      if (steps > 50_000) {
        throw new Error(`seeded scheduler 超过步数上限，重放命令 ${replayCommand(seed)}`);
      }
    }
    const settled = await Promise.all(wrapped);
    const failed = settled.find((entry) => !entry.ok);
    if (failed !== undefined) throw failed.error;
    return { values: settled.map((entry) => entry.value), trace };
  };
  return { seed, hold, run, trace };
}

async function runSeed(seed, body) {
  const scheduler = createSeededScheduler(seed);
  try {
    return await body(scheduler, seed);
  } catch (error) {
    const original = error instanceof Error ? error : new Error(String(error));
    const wrapped = new Error(`[${SEED_ENV}=${seed}] ${original.message}\nreplay: ${replayCommand(seed)}`);
    wrapped.seed = seed;
    wrapped.cause = original;
    wrapped.stack = `${wrapped.name}: ${wrapped.message}\n${original.stack ?? ''}`;
    throw wrapped;
  }
}

function assertNoLeak(serialized, secrets, label) {
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret === '') continue;
    assert.equal(
      serialized.includes(secret),
      false,
      `${label} 不得泄露 ${JSON.stringify(secret)}: ${serialized}`,
    );
  }
}

const jtagProbe = (mac, { probeRef = `usb-jtag:${mac}`, locator = `usb-jtag://303A:1001/${mac}` } = {}) => ({
  probeRef,
  kind: 'usb-jtag',
  locator,
  serial: mac,
  serialNumber: mac,
  mac,
  present: true,
  recognized: true,
});

const serialProbe = (path, mac, { probeRef = `usb-serial:${path}` } = {}) => ({
  probeRef,
  kind: 'usb-serial-function',
  locator: path,
  vendorId: '303A',
  productId: '1001',
  serial: mac,
  serialNumber: mac,
  mac,
  present: true,
  recognized: true,
});

const debugOpenParams = (requestId, { deviceRef = DEVICE_A, probeRef = PROBE_A, profileRef = 'esp32s3' } = {}) => ({
  action: 'open',
  deviceRef,
  probeRef,
  profileRef,
  requestId,
});

function openEvidence(mac, endpointLocator) {
  return {
    source: 'openocd',
    toolVersion: 'v0.12.0-esp32-20240318',
    mac,
    deviceId: `esp32s3:${mac}`,
    endpointLocator,
    targets: ['esp32s3.cpu0', 'esp32s3.cpu1'],
    cpu0Reachable: true,
    cpu0Examined: true,
    cpu1Examination: 'failed',
    resetCause: null,
    haltedDuringConnect: false,
    haltedPc: null,
    firmware: { sha256: 'ab'.repeat(32) },
  };
}

class FakeSerialSession {
  constructor(options, state) {
    this.options = options;
    this.state = state;
    this.linePersister = null;
    this.current = 'disconnected';
    this.closed = false;
    this.opened = false;
    this.released = false;
    this.closeCalls = 0;
  }

  async open() {
    this.state.openCalls += 1;
    if (this.state.onOpen !== null) await this.state.onOpen(this);
    if (this.state.openError !== null) throw this.state.openError;
    this.opened = true;
    this.current = 'connected';
    return this;
  }

  async close() {
    this.closeCalls += 1;
    this.state.closeCalls += 1;
    if (this.state.onClose !== null) await this.state.onClose(this);
    if (this.state.closeError !== null) throw this.state.closeError;
    this.closed = true;
    this.released = true;
    this.current = 'disconnected';
  }

  getTransportReleaseState() {
    return { released: this.released, pending: false, failed: !this.released };
  }

  setLinePersister(persister) { this.linePersister = persister; }
  noteDeviceLost() { return this.current; }
  getInfo() {
    return {
      id: this.options.id,
      path: this.options.path,
      baudRate: this.options.baudRate,
      ...(this.options.stableId === undefined ? {} : { stableId: this.options.stableId }),
    };
  }
  getState() { return this.current; }
  getGeneration() { return 1; }
  subscribe() { return () => {}; }
}

function makeWorld({
  ports = [{ path: 'COM7', pnpId: PNP_A, stableId: PNP_A, serialNumber: MAC_A }],
  onCatalog = null,
  serialOpenError = null,
  serialCloseError = null,
  onSerialOpen = null,
  onSerialClose = null,
  createSession = null,
  enumerate = null,
  onAdapterOpen = null,
  adapterOpenFailure = false,
  onAdapterClose = null,
  adapterCloseFailure = null,
} = {}) {
  const lock = new PhysicalPortLock();
  const serialState = {
    openCalls: 0,
    closeCalls: 0,
    created: [],
    openError: serialOpenError,
    closeError: serialCloseError,
    onOpen: onSerialOpen,
    onClose: onSerialClose,
  };
  const serial = new SerialLogService({
    catalog: {
      list: async () => {
        if (onCatalog !== null) await onCatalog();
        const rows = typeof ports === 'function' ? ports() : ports;
        return rows.map((port) => ({ ...port }));
      },
    },
    discoveryScanIntervalMs: 0,
    physicalPortLock: lock,
    createSession: (options) => {
      const session = createSession === null
        ? new FakeSerialSession(options, serialState)
        : createSession(options, serialState);
      serialState.created.push(session);
      return session;
    },
  });
  const home = homeDirForWorld('debug-world');
  const devices = createDeviceService({ now: () => T0 });
  const controlAuthorizer = createControlAuthorizer({ now: () => T0 });
  const debugState = {
    enumerateCalls: 0,
    adapterCreated: 0,
    adapterOpenCalls: 0,
    adapterCloseCalls: 0,
    adapters: [],
  };
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => T0,
    physicalPortLock: lock,
    controlAuthorizer,
    enumerateProbes: async (args) => {
      debugState.enumerateCalls += 1;
      if (enumerate !== null) return enumerate(args, debugState);
      return [jtagProbe(MAC_A)];
    },
    adapterFactory: (adapterOptions) => {
      debugState.adapterCreated += 1;
      const expectedSerial = adapterOptions.expectedSerial ?? adapterOptions.probe?.mac ?? MAC_A;
      const entry = { adapterOptions, expectedSerial };
      debugState.adapters.push(entry);
      return {
        async request({ method, signal } = {}) {
          if (method === 'open') {
            debugState.adapterOpenCalls += 1;
            if (onAdapterOpen !== null) await onAdapterOpen({ ...entry, signal });
            if (adapterOpenFailure === true) {
              return { ok: false, error: { code: 'device/unsupported', message: 'open start failed' } };
            }
            return {
              ok: true,
              value: openEvidence(
                expectedSerial,
                adapterOptions.probe?.locator ?? `usb-jtag://303A:1001/${expectedSerial}`,
              ),
            };
          }
          if (method === 'state') {
            return {
              ok: true,
              value: {
                cores: [{ core: 0, state: 'running' }, { core: 1, state: 'unknown' }],
                firmware: { sha256: 'ab'.repeat(32) },
              },
            };
          }
          if (method === 'close') return { ok: true, value: { closed: true } };
          return { ok: false, error: { code: 'device/unsupported', message: 'not implemented' } };
        },
        async close() {
          debugState.adapterCloseCalls += 1;
          if (onAdapterClose !== null) await onAdapterClose(entry);
          if (adapterCloseFailure !== null) return { ok: false, reason: adapterCloseFailure };
          return { ok: true, value: { closed: true } };
        },
        stats: () => ({ processes: 0, timers: 0, listeners: 0, pending: 0, targetStateUnknown: false }),
      };
    },
  });
  const h = actionHarness({
    services: { sessions: serial, devices, debugTools, controlAuthorizer },
    now: () => T0,
    controlAuthorizer,
  });
  const tokenCache = new Map();
  const tokenFor = (projectKey, kind = 'cli') => {
    const key = `${projectKey}\u0000${kind}`;
    if (!tokenCache.has(key)) tokenCache.set(key, h.tokenForProject(projectKey, kind));
    return tokenCache.get(key);
  };
  const callSerialOpen = (projectKey, params = {}) => h.call(
    'serial.open',
    { projectKey, path: 'COM7', baudRate: 115200, ...params },
    { token: tokenFor(projectKey, 'cli') },
  );
  const closeSerial = (projectKey, devSessionId) => h.call(
    'sessions.close',
    { projectKey, devSessionId },
    { token: tokenFor(projectKey, 'cli') },
  );
  const callDebug = (projectKey, params, options = {}) => h.dispatcher.dispatchDebug(
    {
      action: 'debug.session',
      params: { projectKey, ...params },
      client: { kind: 'mcp', pid: 1 },
    },
    {
      token: options.token ?? tokenFor(projectKey, 'mcp'),
      ...(options.operationId === undefined ? {} : { operationId: options.operationId }),
    },
  );
  const dispose = async () => {
    try { await debugTools.dispose(); } catch { /* best effort */ }
    try { await serial.dispose(); } catch { /* best effort */ }
  };
  return {
    lock, serial, service: serial, debugTools, devices, controlAuthorizer, h, clients: h.clients,
    serialState, debugState, tokenFor, callSerialOpen, closeSerial, callDebug, dispose,
  };
}

class LockTransport {
  constructor(path) {
    this.path = path;
    this.opened = false;
    this.closed = false;
    this.listeners = new Map();
  }
  async open() { this.opened = true; }
  async close() {
    this.closed = true;
    for (const listener of this.listeners.get('close') ?? []) listener();
  }
  onData(listener) { return this.#on('data', listener); }
  onError(listener) { return this.#on('error', listener); }
  onClose(listener) { return this.#on('close', listener); }
  #on(event, listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return () => this.listeners.set(event, (this.listeners.get(event) ?? []).filter((fn) => fn !== listener));
  }
  async setSignals() {}
  async write() { return { bytesWritten: 0 }; }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('item 200: seeded cross-role open races keep one physical-port owner, zero loser driver calls, and leak-free busy', async () => {
  for (const seed of seedsFor()) {
    await runSeed(seed, async (scheduler) => {
      const useSerialProbe = seed % 2 === 0;
      const probe = useSerialProbe
        ? serialProbe('COM7', MAC_A)
        : jtagProbe(MAC_A, { probeRef: PROBE_A });
      const requestIdDebug = `race-debug-${seed}`;
      let scheduling = true;
      const hold = async (label) => { if (scheduling) await scheduler.hold(label); };
      const world = makeWorld({
        onCatalog: async () => { await hold('serial:catalog'); },
        onSerialOpen: async () => { await hold('serial:driver-open'); },
        enumerate: async (_args, debugState) => {
          await hold(`debug:enumerate:${debugState.enumerateCalls}`);
          return [{ ...probe }];
        },
        onAdapterOpen: async () => { await hold('debug:adapter-open'); },
      });
      try {
        const { values } = await scheduler.run([
          async () => ({ kind: 'serial', result: await world.callSerialOpen(PROJECT_A, { path: 'com7', baudRate: 115200 }) }),
          async () => ({ kind: 'debug', result: await world.callDebug(PROJECT_B, debugOpenParams(requestIdDebug, { probeRef: probe.probeRef })) }),
        ]);
        scheduling = false;
        const serialOutcome = values.find((entry) => entry.kind === 'serial');
        const debugOutcome = values.find((entry) => entry.kind === 'debug');
        const winners = values.filter((entry) => entry.result.ok === true);
        assert.equal(winners.length, 1, JSON.stringify(values.map((entry) => entry.result)));
        const winner = winners[0];
        const loser = winner === serialOutcome ? debugOutcome : serialOutcome;
        if (winner === serialOutcome) {
          assert.equal(world.serialState.openCalls, 1, 'only the serial winner reaches driver open');
          assert.equal(world.serialState.created.length, 1);
          assert.equal(world.debugState.adapterCreated, 0, 'debug loser constructs zero adapters');
          assert.equal(world.debugState.adapterOpenCalls, 0);
          assert.equal(loser.result.error?.code, 'busy', JSON.stringify(loser.result));
          assert.equal(loser.result.error?.details?.reason, 'port-busy', JSON.stringify(loser.result));
          assertNoLeak(JSON.stringify(loser.result), [PROJECT_A, 'COM7', PNP_A, 'serial-log-1', requestIdDebug], 'debug busy');
        } else {
          assert.equal(world.debugState.adapterCreated, 1, 'only the debug winner constructs an adapter');
          assert.equal(world.debugState.adapterOpenCalls, 1);
          assert.equal(world.serialState.openCalls, 0, 'serial loser makes zero driver open calls');
          assert.equal(world.serialState.created.length, 0, 'serial loser constructs zero sessions');
          assert.equal(loser.result.error?.code, 'port/busy', JSON.stringify(loser.result));
          assert.equal(loser.result.error?.details?.reason, 'port-busy');
          const debugSessionId = winner.result.value.session.sessionId;
          assertNoLeak(JSON.stringify(loser.result), [PROJECT_B, debugSessionId, requestIdDebug, 'COM7', probe.probeRef], 'serial busy');
        }
        const winnerSerialId = winner === serialOutcome ? winner.result.value.session.id : null;
        const winnerDebug = winner === serialOutcome ? null : winner.result.value.session;
        if (winner === serialOutcome) {
          const closed = await world.closeSerial(PROJECT_A, winnerSerialId);
          assert.equal(closed.ok, true, JSON.stringify(closed));
          const reopened = await world.callDebug(PROJECT_C, debugOpenParams(`after-${seed}`, { probeRef: probe.probeRef }));
          assert.equal(reopened.ok, true, JSON.stringify(reopened));
          const debugSession = reopened.value.session;
          const closedDebug = await world.callDebug(PROJECT_C, {
            action: 'close', devSessionId: debugSession.sessionId, generation: debugSession.generation,
          });
          assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
        } else {
          const closedDebug = await world.callDebug(PROJECT_B, {
            action: 'close', devSessionId: winnerDebug.sessionId, generation: winnerDebug.generation,
          });
          assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
          const reopened = await world.callSerialOpen(PROJECT_C, { path: '\\\\.\\COM7', baudRate: 115200 });
          assert.equal(reopened.ok, true, JSON.stringify(reopened));
          const closedSerial = await world.closeSerial(PROJECT_C, reopened.value.session.id);
          assert.equal(closedSerial.ok, true, JSON.stringify(closedSerial));
        }
        const probeToken = world.lock.acquire(physicalPortResourceKeys({ path: 'COM7' }), { ownerId: 'post-race-probe' });
        assert.notEqual(probeToken, null, 'winner close must release every physical port key');
        assert.equal(world.lock.release('post-race-probe', probeToken), true);
      } finally {
        await world.dispose();
      }
    });
  }
});

test('item 200: seeded pre-submit revocation and probe identity change release lock with zero driver', async () => {
  for (const seed of seedsFor()) {
    await runSeed(seed, async (scheduler) => {
      for (const variant of ['token-revoke', 'authorizer-revoke', 'probe-change']) {
        let world = null;
        const stableProbe = jtagProbe(MAC_A);
        world = makeWorld({
          enumerate: async (_args, debugState) => {
            await scheduler.hold(`precheck:${variant}:${debugState.enumerateCalls}`);
            if (debugState.enumerateCalls === 2) {
              if (variant === 'token-revoke') {
                assert.equal(world.clients.revoke(world.tokenFor(PROJECT_A, 'mcp')), true);
              } else if (variant === 'authorizer-revoke') {
                world.controlAuthorizer.revoke(scopeOf(PROJECT_A));
              } else {
                return [jtagProbe(MAC_A, { locator: `usb-jtag://303A:1001/CHANGED-${seed}` })];
              }
            }
            return [{ ...stableProbe }];
          },
        });
        try {
          const requestId = `precheck-${variant}-${seed}`;
          const { values } = await scheduler.run([
            async () => world.callDebug(PROJECT_A, debugOpenParams(requestId, { probeRef: PROBE_A })),
          ]);
          const result = values[0];
          assert.equal(result.ok, false, JSON.stringify(result));
          assert.equal(result.error?.code, 'permission_denied', JSON.stringify(result));
          assert.equal(result.error?.executed, false, JSON.stringify(result));
          const expectedReason = variant === 'probe-change' ? 'probe-identity-changed' : 'authorization-revoked';
          assert.equal(result.error?.details?.reason, expectedReason, JSON.stringify(result.error));
          assert.equal(world.debugState.enumerateCalls >= 2, true, '必须完成最终新鲜枚举');
          assert.equal(world.debugState.adapterCreated, 0, '最终提交前拒绝必须零适配器');
          assert.equal(world.debugState.adapterOpenCalls, 0, '最终提交前拒绝必须零驱动 open');
          const stats = world.debugTools.stats();
          assert.equal(stats.reservations, 0, '提交前失败不得残留 pending 预占');
          assert.equal(stats.reservationStates.opening, 0);
          assert.equal(stats.reservationStates.unknown, 0);
          const serialAfter = await world.callSerialOpen(PROJECT_B, { path: 'COM7', baudRate: 115200 });
          assert.equal(serialAfter.ok, true, `失败后物理锁必须释放：${JSON.stringify(serialAfter)}`);
          assert.equal(serialAfter.value.session.id, 'serial-log-1');
          const closed = await world.closeSerial(PROJECT_B, serialAfter.value.session.id);
          assert.equal(closed.ok, true, JSON.stringify(closed));
        } finally {
          await world.dispose();
        }
      }
    });
  }
});

test('item 200: serial quarantine blocks debug across roles with zero driver and reaps only after confirmed release', async () => {
  for (const seed of seedsFor()) {
    await runSeed(seed, async (_scheduler) => {
      const openError = Object.assign(new Error('driver open failed'), { code: 'session/open-failed' });
      const closeError = Object.assign(new Error('driver close failed'), { code: 'session/close-failed' });
      const probe = seed % 2 === 0 ? jtagProbe(MAC_A, { probeRef: PROBE_A }) : serialProbe('COM7', MAC_A);
      const world = makeWorld({
        serialOpenError: openError,
        serialCloseError: closeError,
        enumerate: async () => [{ ...probe }],
      });
      try {
        const failed = await world.service.open({
          projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', baudRate: 115200,
        }).catch((error) => error);
        assert.ok(failed instanceof Error, 'open 必须失败');
        assert.equal(failed.code, 'session/open-failed');
        assert.equal(world.serialState.openCalls, 1);
        assert.equal(world.serialState.created.length, 1);
        const failedSession = world.serialState.created[0];
        const failedId = failedSession.getInfo().id;
        assert.equal(world.lock.isQuarantined(failedId), true, '未确认关闭的失败打开必须隔离物理锁');
        assert.equal(world.lock.keysOf(failedId).includes('path:COM7'), true);
        const debugBusy = await world.callDebug(PROJECT_C, debugOpenParams(`quarantine-debug-${seed}`, { probeRef: probe.probeRef }));
        assert.equal(debugBusy.ok, false, JSON.stringify(debugBusy));
        assert.equal(debugBusy.error?.code, 'busy', JSON.stringify(debugBusy));
        assert.equal(debugBusy.error?.details?.reason, 'port-busy', JSON.stringify(debugBusy.error));
        assert.equal(world.debugState.adapterCreated, 0, '隔离期间 debug 零适配器');
        assertNoLeak(JSON.stringify(debugBusy), [PROJECT_A, failedId, 'COM7', PNP_A], 'quarantine debug busy');
        const serialBusy = await world.service.open({
          projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'com7', baudRate: 115200,
        }).catch((error) => error);
        assert.ok(serialBusy instanceof Error);
        assert.equal(serialBusy.code, 'port/busy');
        assert.equal(serialBusy.details?.reason, 'port-busy');
        assertNoLeak(JSON.stringify({ code: serialBusy.code, message: serialBusy.message, details: serialBusy.details }), [PROJECT_A, failedId, 'COM7', PNP_A], 'quarantine serial busy');
        assert.equal(world.serialState.openCalls, 1, '隔离期间其他项目零驱动调用');
        assert.equal(world.serialState.created.length, 1);
        const debugStillBusy = await world.callDebug(PROJECT_B, debugOpenParams(`quarantine-still-${seed}`, { probeRef: probe.probeRef }));
        assert.equal(debugStillBusy.ok, false, JSON.stringify(debugStillBusy));
        assert.equal(debugStillBusy.error?.code, 'busy');
        assert.equal(world.debugState.adapterCreated, 0);

        failedSession.released = true;
        world.serialState.openError = null;
        world.serialState.closeError = null;
        assert.equal(world.lock.isQuarantined(failedId), true, '仅确认释放不足以绕过隔离，需服务复核阶段收束');
        const retried = await world.service.open({
          projectKey: PROJECT_C, scope: scopeOf(PROJECT_C), path: '\\\\.\\COM7', baudRate: 115200,
        });
        assert.equal(retried.getState(), 'connected');
        assert.equal(world.serialState.openCalls, 2);
        assert.equal(world.lock.isQuarantined(failedId), false, '确认释放后重试打开应收束隔离');
        assert.equal(world.lock.hasOwner(failedId), false);
        const retriedId = retried.getInfo().id;
        assert.equal(await world.service.close(retriedId, { scope: scopeOf(PROJECT_C) }), true);
        const debugOpen = await world.callDebug(PROJECT_B, debugOpenParams(`quarantine-ok-${seed}`, { probeRef: probe.probeRef }));
        assert.equal(debugOpen.ok, true, JSON.stringify(debugOpen));
        assert.equal(world.debugState.adapterCreated, 1);
        const debugSession = debugOpen.value.session;
        const closedDebug = await world.callDebug(PROJECT_B, {
          action: 'close', devSessionId: debugSession.sessionId, generation: debugSession.generation,
        });
        assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
      } finally {
        await world.dispose();
      }
    });
  }
});

test('item 200: serial explicit close failure quarantines owner until a retry confirms release', async () => {
  for (const seed of seedsFor()) {
    await runSeed(seed, async (_scheduler) => {
      const closeError = Object.assign(new Error('close failed'), { code: 'session/close-failed' });
      const world = makeWorld({ serialCloseError: closeError });
      try {
        const opened = await world.callSerialOpen(PROJECT_A, { path: 'COM7' });
        assert.equal(opened.ok, true, JSON.stringify(opened));
        const id = opened.value.session.id;
        const firstClose = await world.closeSerial(PROJECT_A, id);
        assert.equal(firstClose.ok, false, JSON.stringify(firstClose));
        assert.equal(firstClose.error?.code, 'session/close-failed', JSON.stringify(firstClose));
        assert.equal(world.lock.isQuarantined(id), true, '关闭失败且释放未确认必须隔离锁所有者');
        assert.equal(world.lock.keysOf(id).includes('path:COM7'), true);
        const debugBusy = await world.callDebug(PROJECT_B, debugOpenParams(`closefail-debug-${seed}`));
        assert.equal(debugBusy.ok, false, JSON.stringify(debugBusy));
        assert.equal(debugBusy.error?.code, 'busy', JSON.stringify(debugBusy));
        assert.equal(debugBusy.error?.details?.reason, 'port-busy');
        assert.equal(world.debugState.adapterCreated, 0);
        const serialBusy = await world.callSerialOpen(PROJECT_C, { path: 'COM7' });
        assert.equal(serialBusy.ok, false, JSON.stringify(serialBusy));
        assert.equal(serialBusy.error?.code, 'port/busy', JSON.stringify(serialBusy));
        assert.equal(world.serialState.openCalls, 1);
        assert.equal(world.serialState.created.length, 1);

        const failedSession = world.serialState.created[0];
        failedSession.released = true;
        world.serialState.closeError = null;
        const debugStillBusy = await world.callDebug(PROJECT_B, debugOpenParams(`closefail-still-${seed}`));
        assert.equal(debugStillBusy.ok, false, JSON.stringify(debugStillBusy));
        assert.equal(debugStillBusy.error?.code, 'busy');
        assert.equal(world.debugState.adapterCreated, 0);
        const retriedClose = await world.closeSerial(PROJECT_A, id);
        assert.equal(retriedClose.ok, true, JSON.stringify(retriedClose));
        assert.equal(world.lock.isQuarantined(id), false);
        assert.equal(world.lock.hasOwner(id), false);
        const debugOpen = await world.callDebug(PROJECT_B, debugOpenParams(`closefail-ok-${seed}`));
        assert.equal(debugOpen.ok, true, JSON.stringify(debugOpen));
        assert.equal(world.debugState.adapterCreated, 1);
        const debugSession = debugOpen.value.session;
        const closedDebug = await world.callDebug(PROJECT_B, {
          action: 'close', devSessionId: debugSession.sessionId, generation: debugSession.generation,
        });
        assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
      } finally {
        await world.dispose();
      }
    });
  }
});

test('item 200: serial dispose holds the physical lock until close confirms and isolates unresolved close', async () => {
  for (const seed of seedsFor()) {
    await runSeed(seed, async (_scheduler) => {
      const expectCloseFailure = seed % 2 === 1;
      const closeGate = Promise.withResolvers();
      const closeStarted = Promise.withResolvers();
      const closeError = Object.assign(new Error('close failed during dispose'), { code: 'session/close-failed' });
      const world = makeWorld({
        serialCloseError: expectCloseFailure ? closeError : null,
        onSerialClose: expectCloseFailure
          ? null
          : async () => {
            closeStarted.resolve();
            await closeGate.promise;
          },
      });
      let disposing = null;
      let gateResolved = false;
      try {
        const opened = await world.callSerialOpen(PROJECT_A, { path: 'COM7' });
        assert.equal(opened.ok, true, JSON.stringify(opened));
        const id = opened.value.session.id;
        disposing = world.serial.dispose();
        if (!expectCloseFailure) {
          await Promise.race([
            closeStarted.promise,
            disposing.then(() => { throw new Error('dispose finished before gated close started'); }),
          ]);
          assert.equal(world.lock.hasOwner(id), true, 'dispose 期间未确认关闭前锁必须仍归原所有者');
          assert.equal(world.lock.keysOf(id).includes('path:COM7'), true);
          const debugBusy = await world.callDebug(PROJECT_B, debugOpenParams(`dispose-busy-${seed}`));
          assert.equal(debugBusy.ok, false, JSON.stringify(debugBusy));
          assert.equal(debugBusy.error?.code, 'busy', JSON.stringify(debugBusy));
          assert.equal(debugBusy.error?.details?.reason, 'port-busy');
          assert.equal(world.debugState.adapterCreated, 0, '停服关闭期间 debug 不可越界启动适配器');
          closeGate.resolve();
          gateResolved = true;
          await disposing;
          assert.equal(world.lock.hasOwner(id), false, '确认关闭后释放本会话锁');
          assert.equal(world.lock.keysOf(id).length, 0);
          const debugOpen = await world.callDebug(PROJECT_B, debugOpenParams(`dispose-ok-${seed}`));
          assert.equal(debugOpen.ok, true, JSON.stringify(debugOpen));
          assert.equal(world.debugState.adapterCreated, 1);
          const debugSession = debugOpen.value.session;
          const closedDebug = await world.callDebug(PROJECT_B, {
            action: 'close', devSessionId: debugSession.sessionId, generation: debugSession.generation,
          });
          assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
        } else {
          await disposing;
          assert.equal(world.lock.isQuarantined(id), true, 'dispose 关闭失败必须隔离未确认释放的锁所有者');
          assert.equal(world.lock.keysOf(id).includes('path:COM7'), true);
          const debugBusy = await world.callDebug(PROJECT_B, debugOpenParams(`dispose-fail-${seed}`));
          assert.equal(debugBusy.ok, false, JSON.stringify(debugBusy));
          assert.equal(debugBusy.error?.code, 'busy', JSON.stringify(debugBusy));
          assert.equal(debugBusy.error?.details?.reason, 'port-busy');
          assert.equal(world.debugState.adapterCreated, 0, '未确认释放期间 debug 零适配器');
        }
      } finally {
        if (!gateResolved) closeGate.resolve();
        if (disposing !== null) await disposing.catch(() => {});
        await world.dispose();
      }
    });
  }
});

test('item 200: debug in-flight open keeps pending reservation and physical lock across serial without extra driver', async () => {
  for (const seed of seedsFor()) {
    await runSeed(seed, async (_scheduler) => {
      const openStarted = Promise.withResolvers();
      const openGate = Promise.withResolvers();
      const world = makeWorld({
        onAdapterOpen: async () => {
          openStarted.resolve();
          await openGate.promise;
        },
      });
      let gateResolved = false;
      try {
        const pending = world.callDebug(PROJECT_A, debugOpenParams(`inflight-${seed}`));
        await Promise.race([
          openStarted.promise,
          pending.then((result) => { throw new Error(`debug open 未到达驱动 open：${JSON.stringify(result)}`); }),
        ]);
        const statsWhileOpening = world.debugTools.stats();
        assert.equal(statsWhileOpening.reservations, 1);
        assert.equal(statsWhileOpening.reservationStates.opening, 1);
        assert.equal(statsWhileOpening.reservationStates.active, 0);
        assert.equal(statsWhileOpening.sessions, 0);
        assert.equal(world.debugState.adapterCreated, 1);
        assert.equal(world.debugState.adapterOpenCalls, 1);
        const serialBusy = await world.callSerialOpen(PROJECT_B, { path: 'COM7' });
        assert.equal(serialBusy.ok, false, JSON.stringify(serialBusy));
        assert.equal(serialBusy.error?.code, 'port/busy');
        assert.equal(serialBusy.error?.details?.reason, 'port-busy');
        assert.equal(world.serialState.openCalls, 0, '在途 debug 打开期间 serial 零驱动调用');
        assert.equal(world.serialState.created.length, 0);
        const secondDebug = await world.callDebug(PROJECT_B, debugOpenParams(`inflight-second-${seed}`));
        assert.equal(secondDebug.ok, false, JSON.stringify(secondDebug));
        assert.equal(secondDebug.error?.code, 'busy');
        assert.equal(secondDebug.error?.details?.reason, 'open-in-flight', JSON.stringify(secondDebug.error));
        assert.equal(world.debugState.adapterCreated, 1, '并发第二个 debug open 不得再造适配器');
        assert.equal(world.debugTools.stats().reservations, 1, '被拒的并发预占不得残留');
        assertNoLeak(JSON.stringify(secondDebug), [PROJECT_A, `inflight-${seed}`], 'pending debug busy');

        openGate.resolve();
        gateResolved = true;
        const opened = await pending;
        assert.equal(opened.ok, true, JSON.stringify(opened));
        const statsActive = world.debugTools.stats();
        assert.equal(statsActive.reservations, 1);
        assert.equal(statsActive.reservationStates.active, 1);
        assert.equal(statsActive.reservationStates.opening, 0);
        const serialStillBusy = await world.callSerialOpen(PROJECT_C, { path: 'com7' });
        assert.equal(serialStillBusy.ok, false, JSON.stringify(serialStillBusy));
        assert.equal(serialStillBusy.error?.code, 'port/busy');
        assert.equal(world.serialState.openCalls, 0, '活跃 debug 会话持有锁时 serial 零驱动调用');
        const session = opened.value.session;
        const closedDebug = await world.callDebug(PROJECT_A, {
          action: 'close', devSessionId: session.sessionId, generation: session.generation,
        });
        assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
        const serialAfter = await world.callSerialOpen(PROJECT_B, { path: 'COM7' });
        assert.equal(serialAfter.ok, true, JSON.stringify(serialAfter));
        assert.equal(world.serialState.openCalls, 1);
        const closedSerial = await world.closeSerial(PROJECT_B, serialAfter.value.session.id);
        assert.equal(closedSerial.ok, true, JSON.stringify(closedSerial));
      } finally {
        if (!gateResolved) openGate.resolve();
        await world.dispose();
      }
    });
  }
});

test('item 200: debug close failure retains unknown reservation and physical lock across serial; dispose releases unknown', async () => {
  for (const seed of seedsFor()) {
    await runSeed(seed, async (_scheduler) => {
      const world = makeWorld({ adapterCloseFailure: 'close-failed' });
      try {
        const opened = await world.callDebug(PROJECT_A, debugOpenParams(`closefail-open-${seed}`));
        assert.equal(opened.ok, true, JSON.stringify(opened));
        const session = opened.value.session;
        const closedDebug = await world.callDebug(PROJECT_A, {
          action: 'close', devSessionId: session.sessionId, generation: session.generation,
        });
        assert.equal(closedDebug.ok, false, JSON.stringify(closedDebug));
        assert.equal(closedDebug.error?.code, 'state_unknown', JSON.stringify(closedDebug));
        assert.equal(closedDebug.error?.details?.reason, 'close-failed', JSON.stringify(closedDebug.error));
        const stats = world.debugTools.stats();
        assert.equal(stats.sessions, 0);
        assert.equal(stats.reservations, 1);
        assert.equal(stats.reservationStates.unknown, 1);
        assert.equal(stats.reservationStates.active, 0);
        const serialBusy = await world.callSerialOpen(PROJECT_B, { path: 'COM7' });
        assert.equal(serialBusy.ok, false, JSON.stringify(serialBusy));
        assert.equal(serialBusy.error?.code, 'port/busy');
        assert.equal(serialBusy.error?.details?.reason, 'port-busy');
        assert.equal(world.serialState.openCalls, 0, 'debug 未确认关闭保留锁时 serial 零驱动调用');
        assert.equal(world.serialState.created.length, 0);
        const debugBusy = await world.callDebug(PROJECT_B, debugOpenParams(`closefail-second-${seed}`));
        assert.equal(debugBusy.ok, false, JSON.stringify(debugBusy));
        assert.equal(debugBusy.error?.code, 'busy');
        assert.equal(debugBusy.error?.details?.reason, 'resource-unknown', JSON.stringify(debugBusy.error));
        assert.equal(debugBusy.error?.details?.retained, true, JSON.stringify(debugBusy.error));
        assert.equal(world.debugState.adapterCreated, 1);
        assertNoLeak(JSON.stringify(debugBusy), [PROJECT_A, session.sessionId, `closefail-open-${seed}`], 'unknown reservation busy');
        await world.debugTools.dispose();
        const serialAfter = await world.callSerialOpen(PROJECT_B, { path: 'COM7' });
        assert.equal(serialAfter.ok, true, `teardown 后释放未知占用：${JSON.stringify(serialAfter)}`);
        assert.equal(world.serialState.openCalls, 1);
        const closedSerial = await world.closeSerial(PROJECT_B, serialAfter.value.session.id);
        assert.equal(closedSerial.ok, true, JSON.stringify(closedSerial));
      } finally {
        await world.dispose();
      }
    });
  }
});

test('item 200: seeded serial reconnect rekey is atomic against a debug occupant and retires old keys after release', async () => {
  for (const seed of seedsFor()) {
    await runSeed(seed, async (_scheduler) => {
      let ports = [
        { path: 'COM7', pnpId: PNP_A, stableId: PNP_A, serialNumber: MAC_A },
        { path: 'COM9', pnpId: PNP_B, stableId: PNP_B, serialNumber: MAC_B },
      ];
      let probes = [serialProbe('COM9', MAC_B)];
      const transports = [];
      let resolveAttempted = null;
      let moved = false;
      const world = makeWorld({
        ports: () => ports,
        onCatalog: async () => {
          if (moved && resolveAttempted !== null) resolveAttempted.resolve();
        },
        createSession: (options) => new SerialSession({
          ...options,
          transportFactory: (transportOptions) => {
            const transport = new LockTransport(transportOptions.path);
            transports.push(transport);
            return transport;
          },
        }),
        enumerate: async () => probes.map((probe) => ({ ...probe })),
      });
      try {
        const sessionA = await world.service.open({
          projectKey: PROJECT_A,
          scope: scopeOf(PROJECT_A),
          stableId: PNP_A,
          baudRate: 115200,
          reconnectDelaysMs: [5],
          waitForDeviceMs: 0,
        });
        assert.equal(sessionA.getState(), 'connected');
        assert.equal(sessionA.getInfo().path, 'COM7');
        assert.equal(transports.length, 1);
        const debugHoldingCom9 = await world.callDebug(PROJECT_B, debugOpenParams(`migrate-debug-${seed}`, {
          deviceRef: DEVICE_B, probeRef: 'usb-serial:COM9',
        }));
        assert.equal(debugHoldingCom9.ok, true, JSON.stringify(debugHoldingCom9));
        assert.equal(world.debugState.adapterCreated, 1);
        assert.equal(world.lock.keysOf('res-1').includes('path:COM9'), true);

        ports = [{ path: 'COM9', pnpId: PNP_A, stableId: PNP_A, serialNumber: MAC_A }];
        resolveAttempted = Promise.withResolvers();
        moved = true;
        await world.service.noteDeviceLost('moved', {
          sessionId: sessionA.getInfo().id, scope: scopeOf(PROJECT_A),
        });
        await resolveAttempted.promise;
        await new Promise((resolve) => setImmediate(resolve));
        await waitFor(() => sessionA.getState() === 'waiting-device');
        assert.equal(transports.length, 1, '目标被 debug 占用时不得触达新端口驱动');
        assert.equal(sessionA.getInfo().path, 'COM7');
        assert.equal(world.lock.keysOf(sessionA.getInfo().id).includes('path:COM7'), true);
        assert.equal(world.lock.keysOf(sessionA.getInfo().id).includes('path:COM9'), false);

        // Old COM7 key is still held while A waits on migration; debug cannot take it.
        const oldPortProbe = serialProbe('COM7', MAC_C);
        probes = [serialProbe('COM9', MAC_B), oldPortProbe];
        const debugOld = await world.callDebug(PROJECT_C, debugOpenParams(`migrate-old-${seed}`, {
          deviceRef: DEVICE_C, probeRef: oldPortProbe.probeRef,
        }));
        assert.equal(debugOld.ok, false, JSON.stringify(debugOld));
        assert.equal(debugOld.error?.code, 'busy', JSON.stringify(debugOld));
        assert.equal(debugOld.error?.details?.reason, 'port-busy', JSON.stringify(debugOld.error));
        assert.equal(world.debugState.adapterCreated, 1, '旧端口仍持有时不得启动第二个适配器');

        const closedDebug = await world.callDebug(PROJECT_B, {
          action: 'close',
          devSessionId: debugHoldingCom9.value.session.sessionId,
          generation: debugHoldingCom9.value.session.generation,
        });
        assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
        await waitFor(() => sessionA.getState() === 'connected' && sessionA.getInfo().path === 'COM9');
        assert.equal(transports.length, 2);
        assert.equal(transports[1].path, 'COM9');
        assert.equal(transports[1].opened, true);
        assert.equal(transports[0].closed, true);
        const migratedKeys = world.lock.keysOf(sessionA.getInfo().id);
        assert.equal(migratedKeys.includes('path:COM9'), true);
        assert.equal(migratedKeys.includes('path:COM7'), false, '旧 COM7 键仅在旧句柄确认释放后退役');
        assert.equal(world.lock.hasOwner('res-1'), false);

        ports = [
          { path: 'COM9', pnpId: PNP_A, stableId: PNP_A, serialNumber: MAC_A },
          { path: 'COM7', pnpId: PNP_B, stableId: PNP_B, serialNumber: MAC_B },
        ];
        const sessionB = await world.service.open({
          projectKey: PROJECT_B,
          scope: scopeOf(PROJECT_B),
          stableId: PNP_B,
          baudRate: 115200,
        });
        assert.equal(sessionB.getState(), 'connected');
        assert.equal(sessionB.getInfo().path, 'COM7');
        assert.equal(await world.service.close(sessionB.getInfo().id, { scope: scopeOf(PROJECT_B) }), true);
        assert.equal(await world.service.close(sessionA.getInfo().id, { scope: scopeOf(PROJECT_A) }), true);
      } finally {
        await world.dispose();
      }
    });
  }
});

test('item 200: PhysicalPortLock isolates owners across stale tokens, extend/retire, rekey and quarantine', () => {
  const lock = new PhysicalPortLock();
  const tokenA = lock.acquire(['path:COM7', 'id:OWNER-A'], { ownerId: 'owner-a', projectKey: PROJECT_A });
  assert.notEqual(tokenA, null);
  assert.equal(lock.acquire(['path:COM7'], { ownerId: 'owner-a-again' }), null);
  assert.equal(lock.acquire(['path:COM7'], { ownerId: 'owner-a' }), null, '重复 ownerId 不得覆盖原锁');

  const tokenB = lock.acquire(['path:COM9'], { ownerId: 'owner-b', projectKey: PROJECT_B });
  assert.notEqual(tokenB, null);
  assert.equal(lock.extend('owner-a', tokenA, ['path:COM9', 'id:OWNER-A']), false, '占用目标扩展必须整次失败');
  assert.deepEqual(lock.keysOf('owner-a').sort(), ['id:OWNER-A', 'path:COM7']);
  assert.equal(lock.extend('owner-a', tokenA, ['path:COM10']), true);
  assert.deepEqual(lock.keysOf('owner-a').sort(), ['id:OWNER-A', 'path:COM10', 'path:COM7']);
  assert.equal(lock.acquire(['path:COM10'], { ownerId: 'owner-x' }), null);
  assert.equal(lock.retire('owner-a', tokenA, ['path:COM9']), false, '未持有的键不能退役');
  assert.equal(lock.retire('owner-a', Symbol('stale'), ['path:COM7']), false);
  assert.equal(lock.retire('owner-a', tokenA, ['path:COM7']), true);
  const retiredProbe = lock.acquire(['path:COM7'], { ownerId: 'retired-probe' });
  assert.notEqual(retiredProbe, null, '退役后的旧键可被新所有者占用');
  assert.equal(lock.acquire(['id:OWNER-A'], { ownerId: 'owner-x' }), null, 'owner-a 仍持有 id 键');
  assert.equal(lock.acquire(['path:COM7'], { ownerId: 'owner-a' }), null, 'owner-a 仍持有其他键');
  assert.equal(lock.release('retired-probe', retiredProbe), true);
  assert.equal(lock.retire('owner-a', tokenA, ['path:COM10', 'id:OWNER-A']), true);
  assert.equal(lock.hasOwner('owner-a'), false);
  const tokenX = lock.acquire(['path:COM7', 'id:OWNER-A'], { ownerId: 'owner-x' });
  assert.notEqual(tokenX, null);

  const tokenQ = lock.acquire(['path:COM11'], { ownerId: 'owner-q', projectKey: PROJECT_C });
  assert.notEqual(tokenQ, null);
  assert.equal(lock.quarantine('owner-q', Symbol('stale')), false);
  assert.equal(lock.isQuarantined('owner-q'), false);
  assert.equal(lock.quarantine('owner-q', tokenQ), true);
  assert.equal(lock.isQuarantined('owner-q'), true);
  assert.equal(lock.release('owner-q', tokenQ), false);
  assert.equal(lock.release('owner-q'), false);
  assert.equal(lock.rekey('owner-q', tokenQ, ['path:COM12']), false);
  assert.equal(lock.extend('owner-q', tokenQ, ['path:COM12']), false);
  assert.equal(lock.retire('owner-q', tokenQ, ['path:COM11']), false);
  assert.equal(lock.releaseQuarantined('owner-q', Symbol('stale')), false);
  assert.equal(lock.acquire(['path:COM11'], { ownerId: 'owner-y' }), null, '隔离键仍阻止新所有者');
  assert.equal(lock.acquire(['path:COM11'], { ownerId: 'owner-q' }), null, '隔离 owner 不得重新占位');
  assert.equal(lock.releaseQuarantined('owner-q', tokenQ), true);
  assert.equal(lock.isQuarantined('owner-q'), false);
  assert.equal(lock.hasOwner('owner-q'), false);
  const tokenY = lock.acquire(['path:COM11'], { ownerId: 'owner-y' });
  assert.notEqual(tokenY, null);

  assert.equal(lock.rekey('owner-x', Symbol('stale'), ['path:COM12']), false);
  assert.equal(lock.rekey('owner-x', tokenX, ['path:COM11']), false, 'rekey 目标被占用必须原子失败');
  assert.deepEqual(lock.keysOf('owner-x').sort(), ['id:OWNER-A', 'path:COM7']);
  assert.equal(lock.rekey('owner-x', tokenX, ['path:COM7', 'id:OWNER-A', 'path:COM12']), true);
  assert.equal(lock.acquire(['path:COM12'], { ownerId: 'owner-z' }), null);

  lock.clear();
  assert.equal(lock.hasOwner('owner-x'), false);
  assert.equal(lock.hasOwner('owner-y'), false);
  assert.equal(lock.isQuarantined('owner-q'), false);
  const tokenZ = lock.acquire(['path:COM7', 'id:OWNER-A', 'path:COM11'], { ownerId: 'owner-z' });
  assert.notEqual(tokenZ, null);
  lock.clear();
});
