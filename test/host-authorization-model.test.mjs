/**
 * PR #9「宿主连接即授权 / 撤权」离线可重放模型检查。
 *
 * 以 main 上的真实 ClientRegistry / ControlAuthorizer / DeviceClaimStore / PhysicalPortLock /
 * SessionRegistry / generationVerdict 与真实 debug-tool-service 为被测对象；驱动只替换成
 * 进程内离线假适配器（不接真机、不烧录、不开窗、不启动 OpenOCD），并用独立预期与假适配器
 * 调用日志核对真实执行次数与顺序。
 *
 * 失败输出始终携带可重放种子：
 *   HOST_AUTH_MODEL_ID=P1 HOST_AUTH_MODEL_SEED=<seed> HOST_AUTH_MODEL_CASE=<caseIndex> \
 *     node --test --test-isolation=none test/host-authorization-model.test.mjs
 * 单种子重放必须同时给 ID/SEED/CASE，且 caseIndex/seed 必须与原固定种子表逐项一致；
 * 未命中的性质测试明确 skip，不冒充通过。
 *
 * 分层（同一份测试代码，按环境变量选择种子数）：
 *   - 快速 PR 层（默认）：P1..P5 每性质 16 seeds，P6 8 seeds，共 88 个种子用例；
 *   - 夜间压力层：HOST_AUTH_MODEL_TIER=nightly（每性质 96 seeds，P6 48 seeds）；
 *   - 发布前长测层：HOST_AUTH_MODEL_TIER=release（每性质 384 seeds，P6 192 seeds）。
 * 场景完全由 (propertyId, caseIndex, seed) 的确定性 PRNG 决定，单种子重放与批量一致；
 * caseIndex 始终是固定种子表中的原始下标。
 *
 * 覆盖边界：授权/撤权、跨项目与调用身份、连接换代与失效、故障/重放幂等、物理端口互斥。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ClientRegistry } from '../host/client-registry.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { createDeviceClaimStore } from '../host/device-claim-store.js';
import { PhysicalPortLock, physicalPortResourceKeys } from '../host/physical-port-lock.js';
import { ACTION_IMPACTS, GRANT_IMPACTS } from '../host/host-policy.js';
import { resolveScope } from '../host/project-scope.js';
import { generationVerdict } from '../host/devsession-contract.js';
import { SessionRegistry } from '../host/session-registry.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createDeviceService } from '../host/device-service.js';
import { createActionDispatcher } from '../host/actions.js';

const TEST_FILE = 'test/host-authorization-model.test.mjs';
const SEED_ENV = 'HOST_AUTH_MODEL_SEED';
const CASE_ENV = 'HOST_AUTH_MODEL_CASE';
const ID_ENV = 'HOST_AUTH_MODEL_ID';
const TIER_ENV = 'HOST_AUTH_MODEL_TIER';
const MASK32 = 0xffffffff;

const PROPERTIES = Object.freeze({
  P1: 16, // 授权/撤权边界：令牌撤销、项目/主体撤权、TTL、非法动作/影响、撤销注入、物理端口锁
  P2: 16, // 跨项目与调用身份：作用域隔离、自报字段、同项目不同/相同主体
  P3: 16, // 连接换代与失效：generation/换板/关闭重连/主动撤销/重启/令牌吊销
  P4: 16, // 故障与写失败：存储读写异常、损坏文档 fail-closed、写失败读回/原始存储/冷启动、并发异时写
  P5: 16, // 重放幂等：同号同参/异参/在途/撤权后回放，全部核对真实驱动执行次数
  P6: 8,  // 物理互斥：持锁二次 acquire、别名重叠区间、释放后重占、旧 token 迟到释放
});
const PROPERTY_IDS = Object.freeze(Object.keys(PROPERTIES));
const TIER_FACTORS = Object.freeze({ pr: 1, nightly: 6, release: 24 });

const PROJECT_A = 'model-proj-a';
const PROJECT_B = 'model-proj-b';
const PROJECT_C = 'model-proj-c';
const MAC_A = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'AA:BB:CC:DD:EE:0B';
const DEVICE_A = `esp32s3:${MAC_A}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const PROBE_A = `usb-jtag:${MAC_A}`;
const PROBE_B = `usb-jtag:${MAC_B}`;
const LOCATOR_A = `usb-jtag://303A:1001/${MAC_A}`;
const LOCATOR_B = `usb-jtag://303A:1001/${MAC_B}`;
const SCOPE_A = resolveScope({ level: 'project', projectKey: PROJECT_A });
const SCOPE_B = resolveScope({ level: 'project', projectKey: PROJECT_B });
const SCOPE_C = resolveScope({ level: 'project', projectKey: PROJECT_C });
const GLOBAL_SCOPE = resolveScope({ level: 'global' });
const T0 = 1_760_000_000_000;
const TTL_MS = 60_000;
const OWNER_KINDS = Object.freeze(['mcp', 'cli']);
const FAULT_MODES = Object.freeze(['none', 'read-throw', 'write-throw', 'corrupt-document', 'partial-write']);
const PATH_ALIAS_VARIANTS = Object.freeze(['COM7', 'com7', '\\\\.\\COM7', '\\\\?\\COM7']);
const PNP_ID = 'USB\\VID_303A&PID_1001\\P6-0';
const PNP_ID_LOWER = 'usb\\vid_303a&pid_1001\\p6-0';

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
  const base = fnv1a32(`pr9-host-auth/${propertyId}/${TIER}`);
  return Array.from({ length: count }, (_, index) => mix32((base ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0));
}

function replayCommand(propertyId, seed, caseIndex) {
  return `${ID_ENV}=${propertyId} ${SEED_ENV}=${seed} ${CASE_ENV}=${caseIndex} ${TIER_ENV}=${TIER} `
    + `node --test --test-isolation=none ${TEST_FILE}`;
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
      // 单种子重放是独立进程，服务实例的序号/操作号从 1 重新分配；归一化这些易变编号后，
      // 批跑与重放的首错文本才能逐字对照（场景种子/原始 caseIndex 保持不变）。
      const stableMessage = original.message
        .replace(/\bop-\d+-\d+\b/g, 'op-<instance>-<seq>')
        .replace(/\bdbg-\d+\b/g, 'dbg-<seq>')
        .replace(/\brun-\d+\b/g, 'run-<seq>')
        .replace(/\bstop-\d+\b/g, 'stop-<seq>');
      const wrapped = new Error(
        `[${propertyId}][tier=${TIER}][seed=${seed}][caseIndex=${caseIndex}] ${stableMessage}\n`
        + `replay: ${replayCommand(propertyId, seed, caseIndex)}`,
        { cause: original },
      );
      wrapped.seed = seed;
      wrapped.propertyId = propertyId;
      wrapped.caseIndex = caseIndex;
      wrapped.stack = `${wrapped.name}: ${wrapped.message}\n${original.stack ?? ''}`;
      throw wrapped;
    }
    if (SEED_OVERRIDE !== null) replayTargetCaseRuns += 1;
  }
}

async function withHome(prefix, body) {
  const home = await mkdtemp(join(tmpdir(), `skylight-${prefix}-`));
  try {
    return await body(home);
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

/** 虚拟主机时钟：所有过期/代次判定都读它，无真实等待。 */
function createClock(start = T0) {
  const state = { now: start, generation: 1, epoch: 1 };
  return {
    state,
    now: () => state.now,
    advance: (deltaMs) => { state.now += deltaMs; },
    nextGeneration: () => { state.generation += 1; return state.generation; },
    nextEpoch: () => { state.epoch += 1; return state.epoch; },
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fixedRootToken(salt = 17) {
  return Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + salt) & 0xff))
    .toString('base64url');
}

function probeFor(mac, { probeRef = `usb-jtag:${mac}`, locator = `usb-jtag://303A:1001/${mac}`,
  kind = 'usb-jtag', serialNumber = mac, vendorId = '303A', productId = '1001', stableId = null,
  present = true } = {}) {
  return {
    probeRef, kind, locator, serial: serialNumber, serialNumber,
    vendorId, productId, mac, present,
    ...(stableId === null ? {} : { stableId }),
  };
}

function openParams(deviceRef = DEVICE_A, probeRef = PROBE_A, requestId, extra = {}) {
  return { action: 'open', requestId, deviceRef, probeRef, profileRef: 'esp32s3', ...extra };
}

function closeParams(sessionId, generation) {
  return { action: 'close', devSessionId: sessionId, generation };
}

function haltParams(sessionId, generation, requestId, extra = {}) {
  return { action: 'halt', devSessionId: sessionId, generation, requestId, ...extra };
}

/** 可注入故障的内存文档存储：支持读写抛错、部分写、损坏文档，并记录读写次数。 */
function createFaultDocumentStore(initial = undefined) {
  const state = {
    text: initial === undefined ? null : JSON.stringify(initial),
    mode: 'none',
    failWrites: 0,
    reads: 0,
    writes: 0,
  };
  return {
    state,
    arm(mode, count = 1) {
      state.mode = mode;
      state.failWrites = count;
    },
    async read() {
      state.reads += 1;
      if (state.mode === 'read-throw' && state.failWrites > 0) {
        state.failWrites -= 1;
        throw new Error('injected read failure');
      }
      if (state.mode === 'corrupt-document') {
        return { version: 999, projects: 'not-an-object' };
      }
      if (state.text === null) return undefined;
      return JSON.parse(state.text);
    },
    async write(value) {
      state.writes += 1;
      if (state.mode === 'write-throw' && state.failWrites > 0) {
        state.failWrites -= 1;
        throw new Error('injected write failure');
      }
      const text = JSON.stringify(value);
      if (state.mode === 'partial-write' && state.failWrites > 0) {
        state.failWrites -= 1;
        state.text = text.slice(0, Math.max(1, Math.floor(text.length / 2)));
        throw new Error('injected partial write');
      }
      state.text = text;
    },
  };
}

/** 可控写屏障文档存储：用于并发异时写入的串行化/屏障验证。 */
function createBarrierDocumentStore() {
  const state = { text: null, writes: 0, writeLog: [], holdFirst: false };
  const entered = createDeferred();
  const release = createDeferred();
  return {
    state,
    firstWriteEntered: entered.promise,
    holdFirstWrite() { state.holdFirst = true; },
    releaseFirstWrite() { release.resolve(); },
    async read() {
      if (state.text === null) return undefined;
      return JSON.parse(state.text);
    },
    async write(value) {
      state.writes += 1;
      const claim = value?.projects?.[PROJECT_A]?.[DEVICE_A] ?? null;
      state.writeLog.push({
        firstClaimedAt: claim?.firstClaimedAt ?? null,
        lastSeenAt: claim?.lastSeenAt ?? null,
      });
      if (state.holdFirst && state.writes === 1) {
        entered.resolve();
        await release.promise;
      }
      state.text = JSON.stringify(value);
    },
  };
}

function openEvidenceOf(mac) {
  return {
    source: 'openocd',
    toolVersion: 'v0.12.0-offline-model',
    mac,
    deviceId: `esp32s3:${mac}`,
    endpointLocator: `usb-jtag://303A:1001/${mac}`,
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

/**
 * 离线假驱动与调用日志：每个适配器实例、每个 request(method) 都按序记录，
 * 测试用独立预期核对「成功执行次数/顺序」，不读取被测对象自报的 executed 字段当唯一证据。
 */
function createOfflineDriver() {
  const state = {
    adapterCreations: 0,
    adapterCloses: 0,
    requests: [],
    gates: new Map(),
  };
  const handleGate = async (method) => {
    const queue = state.gates.get(method);
    if (!queue || queue.length === 0) return;
    const gate = queue.shift();
    gate.entered.resolve();
    await gate.release.promise;
  };
  const block = (method) => {
    const gate = { entered: createDeferred(), release: createDeferred(), triggered: false };
    const queue = state.gates.get(method) ?? [];
    queue.push(gate);
    state.gates.set(method, queue);
    return {
      entered: gate.entered.promise,
      release: () => gate.release.resolve(),
      isTriggered: () => gate.triggered === true,
    };
  };
  const factory = ({ expectedSerial } = {}) => {
    state.adapterCreations += 1;
    const adapterId = state.adapterCreations;
    const mac = expectedSerial;
    return {
      async request({ method, params } = {}) {
        state.requests.push({ adapterId, method, params });
        const queue = state.gates.get(method);
        if (queue && queue.length > 0) queue[0].triggered = true;
        await handleGate(method);
        if (method === 'open') return { ok: true, value: openEvidenceOf(mac) };
        if (method === 'state') {
          return {
            ok: true,
            value: {
              cores: [{ core: 0, state: 'running' }, { core: 1, state: 'unknown' }],
              firmware: { sha256: 'ab'.repeat(32) },
            },
          };
        }
        if (method === 'halt') return { ok: true, value: { changed: true } };
        if (method === 'resume') return { ok: true, value: { changed: true, state: 'running' } };
        if (method === 'reset') return { ok: true, value: { changed: true, state: 'running' } };
        if (method === 'close') return { ok: true, value: { closed: true } };
        return {
          ok: false,
          error: { code: 'device/unsupported', message: `离线假驱动不实现 ${method}` },
        };
      },
      async close() {
        state.adapterCloses += 1;
        return { ok: true, value: { closed: true } };
      },
      stats: () => ({ processes: 0, timers: 0, listeners: 0, pending: 0, targetStateUnknown: false }),
    };
  };
  const snapshot = () => ({
    adapterCreations: state.adapterCreations,
    adapterCloses: state.adapterCloses,
    requests: state.requests.map((entry) => ({ ...entry })),
    methods: state.requests.map((entry) => entry.method),
  });
  return {
    state,
    block,
    factory,
    snapshot,
    methods: () => state.requests.map((entry) => entry.method),
    count: (method) => state.requests.filter((entry) => entry.method === method).length,
  };
}

function spyAuthorizer(real, onAuthorize = null) {
  const methods = ['authorize', 'revoke', 'isRevoked', 'isExpired', 'stats',
    'canRegisterOwnedHalt', 'registerOwnedHalt', 'hasOwnedHalt', 'releaseOwnedHalt'];
  const spy = {};
  for (const method of methods) {
    spy[method] = (...args) => {
      if (method === 'authorize' && onAuthorize !== null) onAuthorize(args[0]);
      return real[method](...args);
    };
  }
  return spy;
}

function createHostHarness({
  home,
  clock = createClock(),
  probes = [probeFor(MAC_A), probeFor(MAC_B)],
  documentStore = createFaultDocumentStore(),
  claimStore = createDeviceClaimStore({ documentStore, now: clock.now }),
  authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS }),
  physicalPortLock = new PhysicalPortLock(),
  sessionRegistry = null,
  audit = null,
  driver = createOfflineDriver(),
  adapterFactory = null,
  clientSalt = 17,
} = {}) {
  const clients = new ClientRegistry({ rootToken: fixedRootToken(clientSalt), now: clock.now });
  const devices = createDeviceService({ now: clock.now });
  const enumerateProbes = typeof probes === 'function' ? probes : async () => probes;
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    audit,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: clock.now,
    enumerateProbes,
    deviceClaims: claimStore,
    physicalPortLock,
    ...(sessionRegistry === null ? {} : { registry: sessionRegistry }),
    adapterFactory: adapterFactory ?? ((options) => driver.factory(options)),
    requestTimeoutMs: 300,
    closeTimeoutMs: 500,
    openTimeoutMs: 2000,
  });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { devices, debugTools },
    now: clock.now,
    controlAuthorizer: authorizer,
  });
  const register = (kind = 'mcp', projectKey = PROJECT_A, agent = 'agent') =>
    clients.register({ kind, projectKey, agent });
  const call = (token, projectKey, action, params = {}, options = {}) => dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey, ...params },
      client: { kind: 'mcp', pid: 1, ...(options.client ?? {}) },
    },
    { token, ...(options.operationId === undefined ? {} : { operationId: options.operationId }) },
  );
  return {
    clients, authorizer, devices, debugTools, dispatcher, documentStore, claimStore,
    physicalPortLock, sessionRegistry, driver, call, register,
    dispose: () => debugTools.dispose(),
  };
}

/** P6 的确定性调度器：不依赖真实 timer，只控制并发任务推进顺序。 */
function createSeededScheduler(rng) {
  const waiters = [];
  const trace = [];
  return {
    hold(label) {
      const deferred = createDeferred();
      waiters.push({ label, resolve: deferred.resolve });
      trace.push(`wait:${label}`);
      return deferred.promise;
    },
    async run(tasks) {
      let remaining = tasks.length;
      const wrapped = tasks.map((task) => (async () => {
        try { return { ok: true, value: await task() }; } catch (error) { return { ok: false, error }; } finally { remaining -= 1; }
      })());
      let idle = 0;
      while (remaining > 0) {
        await new Promise((resolve) => setImmediate(resolve));
        if (remaining <= 0) break;
        if (waiters.length === 0) {
          idle += 1;
          if (idle > 200) throw new Error('确定性调度器卡住');
          continue;
        }
        idle = 0;
        const index = Math.min(waiters.length - 1, Math.floor(rng.next() * waiters.length));
        const [chosen] = waiters.splice(index, 1);
        trace.push(`go:${chosen.label}`);
        chosen.resolve();
      }
      return { values: await Promise.all(wrapped), trace };
    },
  };
}

/* ───────────────────────── P1 授权/撤权边界 ───────────────────────── */

test('P1: 授权/撤权边界——真实服务与离线驱动核对撤权/TTL/非法动作影响/提交前撤权', async (t) => {
  if (skipUnlessSelected(t, 'P1')) return;
  await withHome('host-auth-p1', async (home) => {
    await runProperty('P1', async ({ seed, caseIndex, rng }) => {
      const mode = caseIndex % 8;
      const clock = createClock();
      const kind = rng.pick(OWNER_KINDS);
      const tag = `p1-${seed}-${caseIndex}`;

      if (mode === 0) {
        // 令牌撤销立即生效：已成功连接过也必须在下次动作前拒绝，零新驱动。
        const host = createHostHarness({ home, clock });
        try {
          const rec = host.register(kind, PROJECT_A, `agent-${seed}-0`);
          const first = await host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-first`));
          assert.equal(first.ok, true, JSON.stringify(first));
          assert.deepEqual(host.driver.methods(), ['open']);
          assert.equal(host.driver.snapshot().adapterCreations, 1);
          const sid = first.value.session.sessionId;
          const gen = first.value.session.generation;
          const closed = await host.call(rec.token, PROJECT_A, 'debug.session', closeParams(sid, gen));
          assert.equal(closed.ok, true, JSON.stringify(closed));
          const claimBefore = await host.claimStore.get(PROJECT_A, DEVICE_A);
          assert.ok(claimBefore, '首次成功连接应建立认领');
          host.clients.revoke(rec.token);
          const before = host.driver.snapshot();
          const denied = await host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-after-revoke`));
          assert.equal(denied.ok, false, JSON.stringify(denied));
          assert.equal(denied.error?.code, 'host/unauthorized', JSON.stringify(denied));
          assert.deepEqual(host.driver.snapshot(), before, '令牌撤销后不得创建适配器或发送驱动请求');
          assert.deepEqual(await host.claimStore.get(PROJECT_A, DEVICE_A), claimBefore);
        } finally {
          await host.dispose();
        }
        return;
      }

      if (mode === 1) {
        // Host 主动撤权：按主体与整项目两种边界都固定覆盖，跨项目不串扰。
        const host = createHostHarness({ home, clock });
        try {
          const recA = host.register(kind, PROJECT_A, `agent-${seed}-a`);
          const recA2 = host.register(kind, PROJECT_A, `agent-${seed}-a2`);
          const recB = host.register(kind, PROJECT_B, `agent-${seed}-b`);
          const openA = await host.call(recA.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-a`));
          assert.equal(openA.ok, true, JSON.stringify(openA));
          await host.call(recA.token, PROJECT_A, 'debug.session', closeParams(openA.value.session.sessionId, openA.value.session.generation));
          host.authorizer.revoke(SCOPE_A, recA.record, recA.clientId);
          const snapSubject = host.driver.snapshot();
          const deniedA = await host.call(recA.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-a-denied`));
          assert.equal(deniedA.ok, false, JSON.stringify(deniedA));
          assert.equal(deniedA.error?.code, 'permission_denied', JSON.stringify(deniedA));
          assert.equal(deniedA.error?.details?.reason, 'authorization-revoked', JSON.stringify(deniedA));
          assert.equal(deniedA.executed, false);
          assert.deepEqual(host.driver.snapshot(), snapSubject, '主体撤权后旧主体零驱动');

          const openA2 = await host.call(recA2.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-a2`));
          assert.equal(openA2.ok, true, JSON.stringify(openA2));
          assert.deepEqual(host.driver.methods(), ['open', 'open']);
          assert.equal(host.driver.snapshot().adapterCreations, 2);
          await host.call(recA2.token, PROJECT_A, 'debug.session', closeParams(openA2.value.session.sessionId, openA2.value.session.generation));

          host.authorizer.revoke(SCOPE_A, null, null);
          const snapProject = host.driver.snapshot();
          const deniedA2 = await host.call(recA2.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-a2-denied`));
          assert.equal(deniedA2.ok, false, JSON.stringify(deniedA2));
          assert.equal(deniedA2.error?.details?.reason, 'authorization-revoked', JSON.stringify(deniedA2));
          assert.equal(deniedA2.executed, false);
          assert.deepEqual(host.driver.snapshot(), snapProject, '整项目撤权后同项目其他主体零驱动');

          const openB = await host.call(recB.token, PROJECT_B, 'debug.session', openParams(DEVICE_B, PROBE_B, `${tag}-b`));
          assert.equal(openB.ok, true, JSON.stringify(openB));
          assert.deepEqual(host.driver.methods(), ['open', 'open', 'open']);
          await host.call(recB.token, PROJECT_B, 'debug.session', closeParams(openB.value.session.sessionId, openB.value.session.generation));
          host.authorizer.revoke(SCOPE_B, null, null);
          const snapB = host.driver.snapshot();
          const deniedB = await host.call(recB.token, PROJECT_B, 'debug.session', openParams(DEVICE_B, PROBE_B, `${tag}-b-denied`));
          assert.equal(deniedB.ok, false, JSON.stringify(deniedB));
          assert.equal(deniedB.error?.details?.reason, 'authorization-revoked', JSON.stringify(deniedB));
          assert.equal(deniedB.executed, false);
          assert.deepEqual(host.driver.snapshot(), snapB, '整项目撤权不得跨项目放行');
        } finally {
          await host.dispose();
        }
        return;
      }

      if (mode === 2) {
        // TTL 过期：时钟单调推进越过有效期后必须拒绝，旧 grant 不复活。
        const host = createHostHarness({ home, clock });
        try {
          const rec = host.register(kind, PROJECT_A, `agent-${seed}-2`);
          const first = await host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-ttl-first`));
          assert.equal(first.ok, true, JSON.stringify(first));
          await host.call(rec.token, PROJECT_A, 'debug.session', closeParams(first.value.session.sessionId, first.value.session.generation));
          clock.advance(TTL_MS + rng.int(1, 5000));
          const before = host.driver.snapshot();
          const expired = await host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-ttl-expired`));
          assert.equal(expired.ok, false, JSON.stringify(expired));
          assert.equal(expired.error?.code, 'permission_denied', JSON.stringify(expired));
          assert.equal(expired.error?.details?.reason, 'grant-expired', JSON.stringify(expired));
          assert.equal(expired.executed, false);
          assert.deepEqual(host.driver.snapshot(), before, 'TTL 过期后不得创建新适配器/驱动');
          const direct = host.authorizer.authorize({
            scope: SCOPE_A, record: rec.record, clientId: rec.clientId,
            deviceId: DEVICE_A, action: 'connect', impacts: ['control'],
          });
          assert.equal(direct.ok, false, JSON.stringify(direct));
          assert.equal(direct.reason, 'grant-expired', JSON.stringify(direct));
        } finally {
          await host.dispose();
        }
        return;
      }

      if (mode === 3) {
        // 非法动作/影响直接交给生产授权器判断：未知动作、词表外影响、动作不允许的影响组合都拒绝。
        const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
        const record = Object.freeze({
          kind, projectKey: PROJECT_A, agent: `agent-${seed}-3`, pid: null, createdAt: T0,
        });
        const base = { scope: SCOPE_A, record, clientId: 1, deviceId: DEVICE_A };
        const unknown = authorizer.authorize({ ...base, action: `action.forged-${seed}`, impacts: ['control'] });
        assert.equal(unknown.ok, false, JSON.stringify(unknown));
        assert.equal(unknown.reason, 'grant-action-mismatch', JSON.stringify(unknown));
        const forgedImpact = authorizer.authorize({ ...base, action: 'connect', impacts: [`forged-impact-${seed}`] });
        assert.equal(forgedImpact.ok, false, JSON.stringify(forgedImpact));
        assert.equal(forgedImpact.reason, 'grant-impact-mismatch', JSON.stringify(forgedImpact));
        for (const [action, allowed] of Object.entries(ACTION_IMPACTS)) {
          const ok = authorizer.authorize({ ...base, action, impacts: [allowed[0]] });
          assert.equal(ok.ok, true, `${action}: ${JSON.stringify(ok)}`);
          const disallowed = GRANT_IMPACTS.find((impact) => !allowed.includes(impact));
          assert.notEqual(disallowed, undefined, `动作 ${action} 必须有词表外影响用于负向验证`);
          const bad = authorizer.authorize({ ...base, action, impacts: [disallowed] });
          assert.equal(bad.ok, false, `${action}/${disallowed}: ${JSON.stringify(bad)}`);
          assert.equal(bad.reason, 'grant-impact-mismatch', `${action}/${disallowed}: ${JSON.stringify(bad)}`);
        }
        return;
      }

      if (mode === 4) {
        // owned-halt：撤权后不得新登记，但撤权前登记的清理责任仍可查询/释放。
        const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
        const record = Object.freeze({
          kind, projectKey: PROJECT_A, agent: `agent-${seed}-4`, pid: null, createdAt: T0,
        });
        const args = { scope: SCOPE_A, record, clientId: 1, deviceId: DEVICE_A };
        assert.equal(authorizer.canRegisterOwnedHalt(args), true);
        const halt = authorizer.registerOwnedHalt(args);
        assert.ok(halt, '撤权前应允许登记 owned-halt');
        assert.equal(authorizer.hasOwnedHalt(args), true);
        authorizer.revoke(SCOPE_A, record, 1);
        assert.equal(authorizer.canRegisterOwnedHalt(args), false, '撤权后不得再登记 owned-halt');
        assert.equal(authorizer.hasOwnedHalt(args), true, '既定清理责任不因撤权消失');
        assert.equal(authorizer.releaseOwnedHalt(args), true);
        assert.equal(authorizer.hasOwnedHalt(args), false);
        const denied = authorizer.authorize({ ...args, action: 'connect', impacts: ['control'] });
        assert.equal(denied.ok, false, JSON.stringify(denied));
        assert.equal(denied.reason, 'authorization-revoked', JSON.stringify(denied));
        return;
      }

      if (mode === 5) {
        // 非项目作用域（global / session / root 令牌）一律不得授权。
        const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
        const record = Object.freeze({
          kind, projectKey: PROJECT_A, agent: `agent-${seed}-5`, pid: null, createdAt: T0,
        });
        const badScopes = [
          GLOBAL_SCOPE,
          resolveScope({ level: 'session', sessionId: `sess-${seed}` }),
        ];
        for (const badScope of badScopes) {
          const bad = authorizer.authorize({
            scope: badScope, record, clientId: 1, deviceId: DEVICE_A, action: 'connect', impacts: ['control'],
          });
          assert.equal(bad.ok, false, JSON.stringify(bad));
          assert.equal(bad.reason, 'token-scope-required', JSON.stringify(bad));
        }
        const host = createHostHarness({ home, clock });
        try {
          const rootCli = await host.call(
            host.clients.rootToken, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-root-cli`),
            { client: { kind: 'cli' } },
          );
          assert.equal(rootCli.ok, false, JSON.stringify(rootCli));
          assert.equal(rootCli.error?.code, 'permission_denied', JSON.stringify(rootCli));
          assert.equal(rootCli.error?.details?.reason, 'token-scope-required', JSON.stringify(rootCli));
          const rootMcp = await host.call(
            host.clients.rootToken, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-root-mcp`),
            { client: { kind: 'mcp' } },
          );
          assert.equal(rootMcp.ok, false, JSON.stringify(rootMcp));
          assert.equal(rootMcp.error?.code, 'session/scope-required', JSON.stringify(rootMcp));
          assert.deepEqual(host.driver.methods(), []);
          assert.equal(host.driver.snapshot().adapterCreations, 0);
        } finally {
          await host.dispose();
        }
        return;
      }

      if (mode === 6) {
        // 首次授权通过后、最终提交前注入撤权：必须零驱动执行、零适配器、零认领。
        const realAuthorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
        let authCalls = 0;
        const authorizer = spyAuthorizer(realAuthorizer, () => { authCalls += 1; });
        const documentStore = createFaultDocumentStore();
        const realClaims = createDeviceClaimStore({ documentStore, now: clock.now });
        const revokeTarget = { record: null };
        let checks = 0;
        let authCallsAtRevoke = 0;
        const claimsProxy = {
          async checkProbeIdentity(request) {
            checks += 1;
            const result = await realClaims.checkProbeIdentity(request);
            if (checks === 2) {
              authCallsAtRevoke = authCalls;
              authorizer.revoke(SCOPE_A, revokeTarget.record.record, revokeTarget.record.clientId);
            }
            return result;
          },
          claimDevice: (request) => realClaims.claimDevice(request),
          get: (...args) => realClaims.get(...args),
          list: (...args) => realClaims.list(...args),
          snapshot: () => realClaims.snapshot(),
          flush: () => realClaims.flush(),
        };
        const host = createHostHarness({ home, clock, documentStore, claimStore: claimsProxy, authorizer });
        try {
          const rec = host.register(kind, PROJECT_A, `agent-${seed}-6`);
          revokeTarget.record = rec;
          const failed = await host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-revoke-open`));
          assert.equal(failed.ok, false, JSON.stringify(failed));
          assert.equal(failed.error?.code, 'permission_denied', JSON.stringify(failed));
          assert.equal(failed.error?.details?.reason, 'authorization-revoked', JSON.stringify(failed));
          assert.equal(failed.executed, false);
          assert.equal(checks, 2, '首次授权与探针/认领预检后、提交前触发第二次认领复核');
          assert.ok(authCallsAtRevoke > 0, '撤权注入必须发生在首次授权通过之后');
          assert.equal(authorizer.isRevoked(SCOPE_A, rec.record, rec.clientId), true);
          assert.deepEqual(host.driver.methods(), [], '提交前撤权后不得创建适配器或调用驱动');
          assert.equal(host.driver.snapshot().adapterCreations, 0);
          assert.equal(await realClaims.get(PROJECT_A, DEVICE_A), null, '提交前撤权不得建立首连认领');
        } finally {
          await host.dispose();
        }
        return;
      }

      // mode === 7：在 requireGrant 首次授权与活体核验之后、最终同步复核处注入撤权，零驱动执行。
      const realAuthorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
      let haltAuthCalls = 0;
      const authorizer = spyAuthorizer(realAuthorizer, (request) => {
        if (request?.action !== 'halt') return;
        haltAuthCalls += 1;
        if (haltAuthCalls === 4) {
          realAuthorizer.revoke(request.scope, request.record, request.clientId);
        }
      });
      const host = createHostHarness({ home, clock, authorizer });
      try {
        const rec = host.register(kind, PROJECT_A, `agent-${seed}-7`);
        const opened = await host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-halt-open`));
        assert.equal(opened.ok, true, JSON.stringify(opened));
        assert.deepEqual(host.driver.methods(), ['open']);
        const sid = opened.value.session.sessionId;
        const gen = opened.value.session.generation;
        const before = host.driver.snapshot();
        const denied = await host.call(rec.token, PROJECT_A, 'debug.control', haltParams(sid, gen, `${tag}-halt`));
        assert.equal(denied.ok, false, JSON.stringify(denied));
        assert.equal(denied.error?.code, 'permission_denied', JSON.stringify(denied));
        assert.equal(denied.error?.details?.reason, 'authorization-revoked', JSON.stringify(denied));
        assert.match(String(denied.error?.message ?? ''), /最终复核/, '必须走最终统一复核拒绝路径');
        assert.equal(denied.executed, false);
        assert.equal(haltAuthCalls, 4, '最终复核必须在首次授权与活体核验后触发撤权判定');
        assert.deepEqual(host.driver.snapshot(), before, '最终复核撤权后零驱动执行');
        assert.deepEqual(host.driver.methods(), ['open']);
        assert.ok(realAuthorizer.stats().revokedSubjects >= 1);
      } finally {
        await host.dispose();
      }
    });
  });
});

/* ───────────────────────── P2 跨项目与调用身份 ───────────────────────── */

test('P2: 跨项目与调用身份——自报字段无效、同 kind 换主体/同 agent 重注册隔离、跨项目认领与会话', async (t) => {
  if (skipUnlessSelected(t, 'P2')) return;
  await withHome('host-auth-p2', async (home) => {
    await runProperty('P2', async ({ seed, caseIndex, rng }) => {
      const clock = createClock();
      const kind = rng.pick(OWNER_KINDS);
      const host = createHostHarness({ home, clock, probes: [probeFor(MAC_A), probeFor(MAC_B)] });
      try {
        const clients = host.clients;
        const recA = clients.register({ kind, projectKey: PROJECT_A, agent: `agent-${seed}-a` });
        const recA2 = clients.register({ kind, projectKey: PROJECT_A, agent: `agent-${seed}-a2` });
        const recSame = clients.register({ kind, projectKey: PROJECT_A, agent: recA.record.agent });
        const recB = clients.register({ kind, projectKey: PROJECT_B, agent: `agent-${seed}-b` });
        assert.equal(recA2.record.kind, kind, '对照主体必须保持 kind 相同');
        assert.equal(recSame.record.kind, kind, '同 agent 重注册必须保持 kind 相同');
        assert.notEqual(recA2.clientId, recA.clientId);
        assert.notEqual(recSame.clientId, recA.clientId);

        // 请求体自报 project/agent/full/grantRef 均不改变令牌定死的作用域与登记主体。
        const forgedGrantRef = rng.pick(['forged', 'manual-approval', 'signed-ticket']);
        const forgedHint = { scope: SCOPE_A, projectKey: PROJECT_A, agent: 'root', full: true, grantRef: forgedGrantRef };
        const trusted = clients.authorize(recA.token, forgedHint);
        assert.equal(trusted.scope.level, 'project');
        assert.equal(trusted.scope.projectKey, PROJECT_A);
        assert.equal(trusted.record.agent, recA.record.agent, '自报 agent 不得覆盖令牌登记主体');
        assert.equal(trusted.record.kind, kind);
        assert.equal(trusted.clientId, recA.clientId);
        assert.equal('full' in trusted.record, false, '自报 full 不得进入可信记录');
        assert.equal('grantRef' in trusted.record, false, '自报 grantRef 不得进入可信记录');

        const directAuth = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
        const directGrant = directAuth.authorize({
          scope: trusted.scope, record: trusted.record, clientId: trusted.clientId,
          deviceId: DEVICE_A, action: 'connect', impacts: ['control'],
        });
        assert.equal(directGrant.ok, true, JSON.stringify(directGrant));
        assert.equal(directGrant.grant.projectKey, PROJECT_A);
        assert.equal(directGrant.grant.deviceId, DEVICE_A);

        // 自报跨项目/global/session 作用域与令牌绑定冲突时必须拒绝。
        for (const hint of [
          { scope: GLOBAL_SCOPE },
          { scope: SCOPE_B },
          { scope: resolveScope({ level: 'session', sessionId: `sess-${seed}` }) },
          { projectKey: PROJECT_C },
        ]) {
          assert.throws(() => clients.authorize(recA.token, hint),
            (error) => error?.code === 'session/scope-required',
            `伪造作用域提示必须拒绝：${JSON.stringify(hint)}`);
        }
        assert.equal(clients.scopeOf(recA.token).projectKey, PROJECT_A, 'scopeOf 只认令牌登记项目');

        // 跨项目会话身份隔离：devSessionId / targetDeviceId 不允许跨项目复用。
        const registry = new SessionRegistry();
        const devSessionId = `model-p2-${seed}-${caseIndex}-a`;
        const registered = registry.add({
          devSessionId, role: 'debug', projectKey: PROJECT_A, targetDeviceId: DEVICE_A,
          generation: 1, state: 'active', session: {},
        });
        assert.equal(registered.projectKey, PROJECT_A);
        assert.throws(
          () => registry.add({
            devSessionId: `${devSessionId}-b`, role: 'debug', projectKey: PROJECT_B, targetDeviceId: DEVICE_A,
            generation: 1, state: 'active', session: {},
          }),
          /belongs to another project/,
          '同一物理目标设备不得被另一项目登记',
        );
        assert.equal(registry.remove(devSessionId), true);
        assert.throws(
          () => registry.add({
            devSessionId, role: 'debug', projectKey: PROJECT_B, targetDeviceId: null,
            generation: 1, state: 'active', session: {},
          }),
          /belongs to another project/,
          '已终态 devSessionId 归属不得被另一项目复用',
        );

        const tag = `p2-${seed}-${caseIndex}`;
        const mode = caseIndex % 3;
        if (mode === 0) {
          // 跨项目认领隔离：A 项目首连不变成 B 项目授权/归属。
          const openA = await host.call(recA.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-claim-a`));
          assert.equal(openA.ok, true, JSON.stringify(openA));
          const claimA = await host.claimStore.get(PROJECT_A, DEVICE_A);
          assert.ok(claimA, 'A 项目应记录首连认领');
          assert.equal(claimA.firstClaimedAt, T0);
          assert.equal(await host.claimStore.get(PROJECT_B, DEVICE_A), null, 'B 项目不得继承 A 的认领');
          const closedA = await host.call(recA.token, PROJECT_A, 'debug.session', closeParams(openA.value.session.sessionId, openA.value.session.generation));
          assert.equal(closedA.ok, true, JSON.stringify(closedA));
          assert.equal(host.driver.snapshot().adapterCreations, 1);

          const openB = await host.call(recB.token, PROJECT_B, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-claim-b`));
          assert.equal(openB.ok, true, JSON.stringify(openB));
          const claimB = await host.claimStore.get(PROJECT_B, DEVICE_A);
          assert.ok(claimB);
          assert.equal(claimB.projectKey, PROJECT_B);
          assert.equal(claimB.firstClaimedAt, T0);
          assert.equal((await host.claimStore.get(PROJECT_A, DEVICE_A)).firstClaimedAt, claimA.firstClaimedAt,
            'A 的首次认领时间不得被跨项目连接改写');
          assert.deepEqual(host.driver.methods(), ['open', 'open']);
          assert.equal(host.driver.snapshot().adapterCreations, 2);
          await host.call(recB.token, PROJECT_B, 'debug.session', closeParams(openB.value.session.sessionId, openB.value.session.generation));

          const snap = host.driver.snapshot();
          const wrongHint = await host.call(recB.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-wrong-hint`));
          assert.equal(wrongHint.ok, false, JSON.stringify(wrongHint));
          assert.equal(wrongHint.error?.code, 'session/scope-required', JSON.stringify(wrongHint));
          assert.deepEqual(host.driver.snapshot(), snap, '跨项目作用域提示必须在驱动前拒绝');
          return;
        }

        if (mode === 1) {
          // 同 kind、不同 agent：一个被撤权，另一个同 kind 主体仍可操作；同 agent 重注册仍属同一被撤主体。
          const openA = await host.call(recA.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-subj-a`));
          assert.equal(openA.ok, true, JSON.stringify(openA));
          await host.call(recA.token, PROJECT_A, 'debug.session', closeParams(openA.value.session.sessionId, openA.value.session.generation));
          host.authorizer.revoke(SCOPE_A, recA.record, recA.clientId);
          const snapDenied = host.driver.snapshot();

          const deniedA = await host.call(recA.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-subj-a-denied`));
          assert.equal(deniedA.ok, false, JSON.stringify(deniedA));
          assert.equal(deniedA.error?.details?.reason, 'authorization-revoked', JSON.stringify(deniedA));
          assert.equal(deniedA.executed, false);
          assert.deepEqual(host.driver.snapshot(), snapDenied, '被撤主体不得驱动');

          const openA2 = await host.call(recA2.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-subj-a2`));
          assert.equal(openA2.ok, true, JSON.stringify(openA2));
          assert.deepEqual(host.driver.methods(), ['open', 'open'], '同 kind 不同 agent 主体不受影响');
          assert.equal(host.driver.snapshot().adapterCreations, 2);
          await host.call(recA2.token, PROJECT_A, 'debug.session', closeParams(openA2.value.session.sessionId, openA2.value.session.generation));

          const snapSame = host.driver.snapshot();
          const deniedSame = await host.call(recSame.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-subj-same-denied`));
          assert.equal(deniedSame.ok, false, JSON.stringify(deniedSame));
          assert.equal(deniedSame.error?.details?.reason, 'authorization-revoked', JSON.stringify(deniedSame));
          assert.equal(deniedSame.executed, false);
          assert.deepEqual(host.driver.snapshot(), snapSame, '同 agent 重注册仍是同一被撤主体');
          return;
        }

        // mode === 2：跨项目提示拒绝 + 另一项目独立连接/认领。
        const openA = await host.call(recA.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-x-a`));
        assert.equal(openA.ok, true, JSON.stringify(openA));
        const claimA = await host.claimStore.get(PROJECT_A, DEVICE_A);
        assert.ok(claimA);
        await host.call(recA.token, PROJECT_A, 'debug.session', closeParams(openA.value.session.sessionId, openA.value.session.generation));
        const snapWrong = host.driver.snapshot();
        const wrongProject = await host.call(recA.token, PROJECT_B, 'debug.session', openParams(DEVICE_B, PROBE_B, `${tag}-x-wrong`));
        assert.equal(wrongProject.ok, false, JSON.stringify(wrongProject));
        assert.equal(wrongProject.error?.code, 'session/scope-required', JSON.stringify(wrongProject));
        assert.deepEqual(host.driver.snapshot(), snapWrong, '自报另一项目不得创建适配器/驱动');

        const openB = await host.call(recB.token, PROJECT_B, 'debug.session', openParams(DEVICE_B, PROBE_B, `${tag}-x-b`));
        assert.equal(openB.ok, true, JSON.stringify(openB));
        const claimB = await host.claimStore.get(PROJECT_B, DEVICE_B);
        assert.ok(claimB);
        assert.equal(claimB.projectKey, PROJECT_B);
        assert.equal((await host.claimStore.get(PROJECT_A, DEVICE_A)).firstClaimedAt, claimA.firstClaimedAt);
        assert.deepEqual(host.driver.methods(), ['open', 'open']);
        assert.equal(host.driver.snapshot().adapterCreations, 2);
        await host.call(recB.token, PROJECT_B, 'debug.session', closeParams(openB.value.session.sessionId, openB.value.session.generation));
      } finally {
        await host.dispose();
      }
    });
  });
});

/* ───────────────────────── P3 连接换代与失效 ───────────────────────── */

test('P3: 连接换代与失效——代次/换板/关闭重连/主动撤销/重启/令牌吊销均尝试旧连接且零驱动', async (t) => {
  if (skipUnlessSelected(t, 'P3')) return;
  await withHome('host-auth-p3', async (home) => {
    await runProperty('P3', async ({ seed, caseIndex, rng }) => {
      const mode = caseIndex % 6;
      const clock = createClock();
      const kind = rng.pick(OWNER_KINDS);
      let probeList = [probeFor(MAC_A), probeFor(MAC_B)];
      const driver = createOfflineDriver();
      const registry = new SessionRegistry();
      const host = createHostHarness({ home, clock, probes: () => probeList, driver, sessionRegistry: registry });
      try {
        const rec = host.register(kind, PROJECT_A, `agent-${seed}`);
        const tag = `p3-${seed}-${caseIndex}`;
        const openWith = (rid, device = DEVICE_A, probe = PROBE_A) =>
          host.call(rec.token, PROJECT_A, 'debug.session', openParams(device, probe, `${tag}-${rid}`));
        const closeOpened = (opened) =>
          host.call(rec.token, PROJECT_A, 'debug.session', closeParams(opened.value.session.sessionId, opened.value.session.generation));

        if (mode === 0) {
          // 工作区代次推进：权威代次来自真实 SessionRegistry，旧代次句柄拒绝；回退拒绝；新代次新句柄可用。
          assert.deepEqual(generationVerdict(2, 1), { ok: false, reason: 'stale-generation', stale: true });
          assert.deepEqual(generationVerdict(1, 2), { ok: false, reason: 'future-generation', stale: false });
          assert.deepEqual(generationVerdict(2, 2), { ok: true, reason: null, stale: false });
          assert.equal(generationVerdict('x', 2).reason, 'invalid-generation');
          assert.equal(generationVerdict(2, -1).reason, 'invalid-generation');

          const opened = await openWith('gen-open');
          assert.equal(opened.ok, true, JSON.stringify(opened));
          const sid = opened.value.session.sessionId;
          const gen = opened.value.session.generation;
          assert.deepEqual(driver.methods(), ['open']);
          const authGen = registry.get(sid, { scope: SCOPE_A })?.generation;
          assert.equal(authGen, gen, '权威代次必须取自 SessionRegistry 而非测试手填');
          const advanced = registry.advanceChannelGeneration(sid, authGen + 1, { scope: SCOPE_A });
          assert.equal(advanced.ok, true, JSON.stringify(advanced));
          assert.equal(advanced.generation, authGen + 1);
          assert.equal(registry.get(sid, { scope: SCOPE_A }).generation, authGen + 1);
          const rollback = registry.advanceChannelGeneration(sid, gen, { scope: SCOPE_A });
          assert.equal(rollback.ok, false, JSON.stringify(rollback));
          assert.equal(rollback.stale, true, JSON.stringify(rollback));

          const snap = driver.snapshot();
          const stale = await host.call(rec.token, PROJECT_A, 'debug.control', haltParams(sid, gen, `${tag}-stale-halt`));
          assert.equal(stale.ok, false, JSON.stringify(stale));
          assert.equal(stale.error?.code, 'stale_session', JSON.stringify(stale));
          assert.equal(stale.error?.details?.reason, 'channel-generation-mismatch', JSON.stringify(stale));
          assert.equal(stale.executed, false);
          assert.deepEqual(driver.snapshot(), snap, '旧代次句柄不得驱动');
          assert.deepEqual(driver.methods(), ['open']);

          const closed = await closeOpened(opened);
          assert.equal(closed.ok, true, JSON.stringify(closed));
          const next = await openWith('gen-next');
          assert.equal(next.ok, true, JSON.stringify(next));
          assert.notEqual(next.value.session.sessionId, sid);
          assert.equal(next.value.session.generation, gen + 1);
          assert.deepEqual(driver.methods(), ['open', 'open'], '新代次必须使用新句柄真实执行');
          assert.equal((await host.claimStore.get(PROJECT_A, DEVICE_A)).firstClaimedAt, T0);
          await closeOpened(next);
          return;
        }

        if (mode === 1) {
          // 关闭会话后旧句柄彻底失效；重连必须拿到新句柄并真实执行一次。
          const opened = await openWith('close-open');
          assert.equal(opened.ok, true, JSON.stringify(opened));
          const sid = opened.value.session.sessionId;
          const gen = opened.value.session.generation;
          assert.equal((await closeOpened(opened)).ok, true);
          const snap = driver.snapshot();
          const oldHalt = await host.call(rec.token, PROJECT_A, 'debug.control', haltParams(sid, gen, `${tag}-old-halt`));
          assert.equal(oldHalt.ok, false, JSON.stringify(oldHalt));
          assert.equal(oldHalt.error?.code, 'stale_session', JSON.stringify(oldHalt));
          assert.equal(oldHalt.executed, false);
          assert.deepEqual(driver.snapshot(), snap, '关闭后的旧句柄不得驱动');
          assert.deepEqual(driver.methods(), ['open']);

          const next = await openWith('close-reconnect');
          assert.equal(next.ok, true, JSON.stringify(next));
          assert.notEqual(next.value.session.sessionId, sid);
          assert.ok(next.value.session.generation > gen);
          assert.deepEqual(driver.methods(), ['open', 'open'], '重连必须建立新句柄并真实执行');
          assert.equal(driver.snapshot().adapterCreations, 2);
          await closeOpened(next);
          return;
        }

        if (mode === 2) {
          // 换板：同一 probeRef 出现新稳定身份 → pending identity-changed，旧认领不动；替换后新设备正常建立认领。
          const opened = await openWith('swap-a', DEVICE_A, PROBE_A);
          assert.equal(opened.ok, true, JSON.stringify(opened));
          const sidA = opened.value.session.sessionId;
          const genA = opened.value.session.generation;
          const claimA = await host.claimStore.get(PROJECT_A, DEVICE_A);
          assert.ok(claimA);
          assert.equal(claimA.firstClaimedAt, T0);
          assert.equal((await closeOpened(opened)).ok, true);
          const snap = driver.snapshot();
          probeList = [probeFor(MAC_B, { probeRef: PROBE_A, locator: LOCATOR_A })];
          const swap = await openWith('swap-b', DEVICE_B, PROBE_A);
          assert.equal(swap.ok, false, JSON.stringify(swap));
          assert.equal(swap.error?.code, 'permission_denied', JSON.stringify(swap));
          assert.equal(swap.error?.details?.reason, 'identity-changed', JSON.stringify(swap));
          assert.equal(swap.error?.details?.observed, true, JSON.stringify(swap));
          assert.equal(swap.error?.details?.pending, true, JSON.stringify(swap));
          assert.equal(swap.executed, false);
          assert.deepEqual(driver.snapshot(), snap, '换板 pending 不得创建适配器/驱动');
          assert.deepEqual(await host.claimStore.get(PROJECT_A, DEVICE_A), claimA, '旧认领保持不动');
          assert.equal(await host.claimStore.get(PROJECT_A, DEVICE_B), null, '换板 pending 不得建立新认领');

          // 同一新设备身份重放预检是幂等 pending，不重复报错也不写首连。
          const repeat = await host.claimStore.checkProbeIdentity({
            projectKey: PROJECT_A, deviceId: DEVICE_B,
            probe: probeFor(MAC_B, { probeRef: PROBE_A, locator: LOCATOR_A }), at: clock.now(),
          });
          assert.equal(repeat.ok, true, JSON.stringify(repeat));
          assert.equal(repeat.pending, true, JSON.stringify(repeat));
          assert.equal(await host.claimStore.get(PROJECT_A, DEVICE_B), null);

          // 换板后尝试已关闭的旧句柄：必须拒绝且零驱动。
          const oldHalt = await host.call(rec.token, PROJECT_A, 'debug.control', haltParams(sidA, genA, `${tag}-swap-old-halt`));
          assert.equal(oldHalt.ok, false, JSON.stringify(oldHalt));
          assert.equal(oldHalt.error?.code, 'stale_session', JSON.stringify(oldHalt));
          assert.equal(oldHalt.executed, false);
          assert.deepEqual(driver.snapshot(), snap, '换板后旧句柄不得驱动');

          probeList = [probeFor(MAC_A), probeFor(MAC_B)];
          const replacement = await openWith('swap-replacement', DEVICE_B, PROBE_B);
          assert.equal(replacement.ok, true, JSON.stringify(replacement));
          assert.deepEqual(driver.methods(), ['open', 'open']);
          assert.equal(driver.snapshot().adapterCreations, 2);
          const claimB = await host.claimStore.get(PROJECT_A, DEVICE_B);
          assert.ok(claimB);
          assert.equal(claimB.identityEvidence[0].source, 'host:first-connect');
          assert.deepEqual(await host.claimStore.get(PROJECT_A, DEVICE_A), claimA, '新设备认领不得改写旧认领');
          await closeOpened(replacement);
          return;
        }

        if (mode === 3) {
          // 主动撤销（authorizer.revoke）：令牌仍有效，但旧连接句柄任何动作立即拒绝，零驱动。
          const opened = await openWith('revoke-open');
          assert.equal(opened.ok, true, JSON.stringify(opened));
          const sid = opened.value.session.sessionId;
          const gen = opened.value.session.generation;
          assert.equal(host.authorizer.isRevoked(SCOPE_A, rec.record, rec.clientId), false);
          assert.equal(host.clients.scopeOf(rec.token).projectKey, PROJECT_A, '主动撤销前/后令牌在注册表层仍有效');
          host.authorizer.revoke(SCOPE_A, rec.record, rec.clientId);
          assert.equal(host.authorizer.isRevoked(SCOPE_A, rec.record, rec.clientId), true);
          const snap = driver.snapshot();
          const denied = await host.call(rec.token, PROJECT_A, 'debug.control', haltParams(sid, gen, `${tag}-revoked-halt`));
          assert.equal(denied.ok, false, JSON.stringify(denied));
          assert.equal(denied.error?.code, 'permission_denied', JSON.stringify(denied));
          assert.equal(denied.error?.details?.reason, 'authorization-revoked', JSON.stringify(denied));
          assert.equal(denied.executed, false);
          assert.deepEqual(driver.snapshot(), snap, '主动撤销后旧连接不得驱动');
          assert.deepEqual(driver.methods(), ['open']);
          assert.equal(host.clients.scopeOf(rec.token).projectKey, PROJECT_A, '主动撤销不依赖令牌吊销');
          return;
        }

        if (mode === 4) {
          // 宿主重启：轮换 root token/清空项目令牌使旧连接失效；不由主动撤销造成。
          const opened = await openWith('restart-open');
          assert.equal(opened.ok, true, JSON.stringify(opened));
          const sid = opened.value.session.sessionId;
          const gen = opened.value.session.generation;
          const oldRoot = host.clients.rootToken;
          const newRoot = host.clients.rotateRootToken();
          assert.notEqual(newRoot, oldRoot);
          assert.equal(host.authorizer.isRevoked(SCOPE_A, rec.record, rec.clientId), false, '重启失效不是主动撤销');
          const snap = driver.snapshot();
          const deniedHalt = await host.call(rec.token, PROJECT_A, 'debug.control', haltParams(sid, gen, `${tag}-restart-halt`));
          assert.equal(deniedHalt.ok, false, JSON.stringify(deniedHalt));
          assert.equal(deniedHalt.error?.code, 'host/unauthorized', JSON.stringify(deniedHalt));
          assert.notEqual(deniedHalt.executed, true);
          const deniedOpen = await openWith('restart-new-open');
          assert.equal(deniedOpen.ok, false, JSON.stringify(deniedOpen));
          assert.equal(deniedOpen.error?.code, 'host/unauthorized', JSON.stringify(deniedOpen));
          assert.deepEqual(driver.snapshot(), snap, '宿主重启后旧连接/旧令牌零驱动');
          assert.deepEqual(driver.methods(), ['open']);
          return;
        }

        // mode === 5：显式令牌吊销，独立于宿主重启与主动撤销。
        const opened = await openWith('token-open');
        assert.equal(opened.ok, true, JSON.stringify(opened));
        const sid = opened.value.session.sessionId;
        const gen = opened.value.session.generation;
        assert.equal(host.clients.revoke(rec.token), true);
        assert.equal(host.authorizer.isRevoked(SCOPE_A, rec.record, rec.clientId), false);
        const snap = driver.snapshot();
        const deniedHalt = await host.call(rec.token, PROJECT_A, 'debug.control', haltParams(sid, gen, `${tag}-token-halt`));
        assert.equal(deniedHalt.ok, false, JSON.stringify(deniedHalt));
        assert.equal(deniedHalt.error?.code, 'host/unauthorized', JSON.stringify(deniedHalt));
        assert.notEqual(deniedHalt.executed, true);
        const deniedOpen = await openWith('token-new-open');
        assert.equal(deniedOpen.ok, false, JSON.stringify(deniedOpen));
        assert.equal(deniedOpen.error?.code, 'host/unauthorized', JSON.stringify(deniedOpen));
        assert.deepEqual(driver.snapshot(), snap, '令牌吊销后旧连接零驱动');
        assert.deepEqual(driver.methods(), ['open']);
      } finally {
        await host.dispose();
      }
    });
  });
});

/* ───────────────────────── P4 故障与写失败 ───────────────────────── */

test('P4: 故障与写失败——fail-closed、解除故障前核对同实例/原始存储/冷启动、并发异时写屏障', async (t) => {
  if (skipUnlessSelected(t, 'P4')) return;
  await withHome('host-auth-p4', async (home) => {
    await runProperty('P4', async ({ seed, caseIndex, rng }) => {
      const mode = FAULT_MODES[caseIndex % FAULT_MODES.length];
      const clock = createClock();

      if (mode === 'none') {
        // 无故障并发写：不同时间 + 可控写屏障，确认写队列串行、firstClaimedAt 不被覆盖。
        const documentStore = createBarrierDocumentStore();
        const claimStore = createDeviceClaimStore({ documentStore, now: clock.now });
        const probe = probeFor(MAC_A);
        documentStore.holdFirstWrite();
        let p1Settled = false;
        const p1 = claimStore.claimDevice({
          projectKey: PROJECT_A, deviceId: DEVICE_A, probe, at: clock.now(),
        }).then((result) => { p1Settled = true; return result; });
        await documentStore.firstWriteEntered;
        assert.equal(documentStore.state.writes, 1);
        assert.equal(p1Settled, false, '第一笔写应被屏障挂住');
        clock.advance(5000);
        let p2Settled = false;
        const p2 = claimStore.claimDevice({
          projectKey: PROJECT_A, deviceId: DEVICE_A, probe, at: clock.now(),
        }).then((result) => { p2Settled = true; return result; });
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(documentStore.state.writes, 1, '第二笔异时写必须排队等待第一笔，不得并发进入存储');
        assert.equal(p2Settled, false);
        documentStore.releaseFirstWrite();
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.ok, true, JSON.stringify(r1));
        assert.equal(r1.created, true);
        assert.equal(r1.claim.firstClaimedAt, T0);
        assert.equal(r2.ok, true, JSON.stringify(r2));
        assert.equal(r2.created, false);
        assert.equal(r2.claim.firstClaimedAt, T0, '并发异时写不得覆盖首次认领时间');
        assert.equal(r2.claim.lastSeenAt, T0 + 5000);
        assert.equal(documentStore.state.writes, 2);
        assert.deepEqual(documentStore.state.writeLog, [
          { firstClaimedAt: T0, lastSeenAt: T0 },
          { firstClaimedAt: T0, lastSeenAt: T0 + 5000 },
        ]);
        const cold = createDeviceClaimStore({ documentStore, now: () => T0 + 6000 });
        const finalClaim = await cold.get(PROJECT_A, DEVICE_A);
        assert.ok(finalClaim);
        assert.equal(finalClaim.firstClaimedAt, T0);
        assert.equal(finalClaim.lastSeenAt, T0 + 5000);
        return;
      }

      const kind = rng.pick(OWNER_KINDS);
      const documentStore = createFaultDocumentStore();
      const claimStore = createDeviceClaimStore({ documentStore, now: clock.now });
      const host = createHostHarness({ home, clock, documentStore, claimStore });
      try {
        const rec = host.register(kind, PROJECT_A, `agent-${seed}`);
        const tag = `p4-${seed}-${caseIndex}`;
        const openWith = (rid) => host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-${rid}`));

        if (mode === 'read-throw') {
          // 读侧故障：服务在提交驱动前 fail-closed，零适配器/零驱动；恢复后可正常建立认领。
          documentStore.arm('read-throw', 1);
          const denied = await openWith('read');
          assert.equal(denied.ok, false, JSON.stringify(denied));
          assert.equal(denied.error?.code, 'permission_denied', JSON.stringify(denied));
          assert.equal(denied.error?.details?.reason, 'device-claim-read-failed', JSON.stringify(denied));
          assert.equal(denied.executed, false);
          assert.ok(documentStore.state.reads >= 1);
          assert.deepEqual(host.driver.methods(), [], '读故障不得创建适配器或驱动');
          assert.equal(host.driver.snapshot().adapterCreations, 0);

          documentStore.arm('read-throw', 1);
          await assert.rejects(
            claimStore.get(PROJECT_A, DEVICE_A),
            (error) => error?.code === 'host/internal' && error?.details?.reason === 'device-claim-read-failed',
            '读故障必须映射为 host/internal device-claim-read-failed',
          );
          assert.equal(await claimStore.get(PROJECT_A, DEVICE_A), null);
          documentStore.arm('none');
          const retry = await openWith('read-retry');
          assert.equal(retry.ok, true, JSON.stringify(retry));
          assert.deepEqual(host.driver.methods(), ['open']);
          const claim = await claimStore.get(PROJECT_A, DEVICE_A);
          assert.ok(claim);
          assert.equal(claim.firstClaimedAt, T0);
          assert.equal(claim.stableIdentity, MAC_A);
          await host.call(rec.token, PROJECT_A, 'debug.session', closeParams(retry.value.session.sessionId, retry.value.session.generation));
          return;
        }

        if (mode === 'corrupt-document') {
          // 损坏文档（非法版本/结构）必须被 normalizeDocument fail-closed，不建立认领。
          documentStore.arm('corrupt-document');
          const denied = await openWith('corrupt');
          assert.equal(denied.ok, false, JSON.stringify(denied));
          assert.equal(denied.error?.code, 'permission_denied', JSON.stringify(denied));
          assert.equal(denied.error?.details?.reason, 'device-claim-unavailable', JSON.stringify(denied));
          assert.equal(denied.executed, false);
          assert.deepEqual(host.driver.methods(), []);
          assert.equal(host.driver.snapshot().adapterCreations, 0);

          const corruptPredicate = (error) => error?.code === 'host/internal'
            && error?.message === 'device-claims.json 格式损坏';
          await assert.rejects(
            claimStore.checkProbeIdentity({ projectKey: PROJECT_A, deviceId: DEVICE_A, probe: probeFor(MAC_A) }),
            corruptPredicate, '损坏文档预检必须 fail-closed',
          );
          await assert.rejects(claimStore.get(PROJECT_A, DEVICE_A), corruptPredicate, '损坏文档读取持续 fail-closed');
          const cold = createDeviceClaimStore({ documentStore, now: clock.now });
          await assert.rejects(cold.get(PROJECT_A, DEVICE_A), corruptPredicate, '冷启动读取损坏文档同样 fail-closed');
          documentStore.arm('none');
          const retry = await openWith('corrupt-retry');
          assert.equal(retry.ok, true, JSON.stringify(retry));
          assert.deepEqual(host.driver.methods(), ['open']);
          const claim = await claimStore.get(PROJECT_A, DEVICE_A);
          assert.ok(claim);
          assert.equal(claim.firstClaimedAt, T0);
          await host.call(rec.token, PROJECT_A, 'debug.session', closeParams(retry.value.session.sessionId, retry.value.session.generation));
          return;
        }

        // write-throw / partial-write：驱动提交后认领写失败；解除故障前检查同实例读回、原始存储与冷启动。
        documentStore.arm(mode, 1);
        const failed = await openWith(`${mode}-fault`);
        assert.equal(failed.ok, false, JSON.stringify(failed));
        assert.equal(failed.error?.code, 'state_unknown', JSON.stringify(failed));
        assert.equal(failed.error?.details?.reason, 'device-claim-write-failed', JSON.stringify(failed));
        assert.equal(failed.executed, true);
        assert.deepEqual(host.driver.methods(), ['open'], '驱动提交发生在认领写失败之前，执行次数必须如实为 1');
        assert.equal(host.driver.snapshot().adapterCreations, 1);
        assert.ok(host.driver.snapshot().adapterCloses >= 1, '认领写失败后驱动必须被关闭清理');
        assert.equal(documentStore.state.mode, mode, '故障注入解除前先完成三路观测');
        assert.equal(documentStore.state.writes, 1);

        const readFailure = (error) => error?.code === 'host/internal'
          && error?.message === '设备认领存储不可用'
          && error?.details?.reason === 'device-claim-read-failed';

        // 同实例读回：写失败后缓存必须回到持久化存储（PR #22 修复），不得暴露未落盘认领；
        // partial-write 损坏必须与冷启动一致 fail-closed。
        if (mode === 'write-throw') {
          assert.equal(await claimStore.get(PROJECT_A, DEVICE_A), null,
            '写抛错后同实例读回必须为 null，不得返回未落盘认领');
        } else {
          await assert.rejects(
            claimStore.get(PROJECT_A, DEVICE_A),
            readFailure,
            '部分写损坏后同实例读回必须与冷启动一致 fail-closed',
          );
        }

        // 原始存储：写失败不得留下完整可读的认领文档。
        if (mode === 'write-throw') {
          assert.equal(documentStore.state.text, null, '写抛错不得留下任何持久化认领文本');
        } else {
          assert.equal(typeof documentStore.state.text, 'string');
          assert.ok(documentStore.state.text.length > 0);
          assert.throws(() => JSON.parse(documentStore.state.text), '部分写原始存储不得可解析为完整文档');
        }

        // 冷启动：全新 DeviceClaimStore 读取同一原始存储，不得读回失败写入的认领。
        const cold = createDeviceClaimStore({ documentStore, now: clock.now });
        if (mode === 'write-throw') {
          assert.equal(await cold.get(PROJECT_A, DEVICE_A), null, '冷启动不得读回写抛错的认领');
        } else {
          await assert.rejects(
            cold.get(PROJECT_A, DEVICE_A),
            readFailure,
            '冷启动读取部分写文档必须 fail-closed',
          );
        }

        // 解除故障后重试：partial-write 的损坏原文尚未修复时，必须先按持久化 fail-closed，
        // 不能凭旧缓存绕过损坏；显式恢复故障前最后成功持久化内容（本例空库 text=null）
        // 后重试才允许真实执行并建立完整持久认领；冷启动可读回首连时间。
        documentStore.arm('none');
        if (mode === 'partial-write') {
          const corruptRetry = await openWith(`${mode}-corrupt-retry`);
          assert.equal(corruptRetry.ok, false, JSON.stringify(corruptRetry));
          assert.equal(corruptRetry.error?.code, 'permission_denied', JSON.stringify(corruptRetry));
          assert.equal(corruptRetry.error?.details?.reason, 'device-claim-read-failed', JSON.stringify(corruptRetry));
          assert.equal(corruptRetry.executed, false, '损坏原文未修复时重试必须在驱动提交前拒绝执行');
          assert.deepEqual(host.driver.methods(), ['open'], '损坏原文未修复时重试不得新增驱动执行');
          assert.equal(host.driver.snapshot().adapterCreations, 1);
          assert.equal(documentStore.state.writes, 1, '损坏原文未修复时重试不得写入存储');
          documentStore.state.text = null;
        }
        const retry = await openWith(`${mode}-retry`);
        assert.equal(retry.ok, true, JSON.stringify(retry));
        assert.deepEqual(host.driver.methods(), ['open', 'open'], '故障恢复重试应真实执行第二次驱动');
        assert.equal(host.driver.snapshot().adapterCreations, 2);
        const persisted = JSON.parse(documentStore.state.text);
        assert.equal(persisted.version, 1);
        assert.equal(persisted.projects[PROJECT_A][DEVICE_A].firstClaimedAt, T0);
        assert.equal(persisted.projects[PROJECT_A][DEVICE_A].stableIdentity, MAC_A);
        const coldAfter = createDeviceClaimStore({ documentStore, now: clock.now });
        const after = await coldAfter.get(PROJECT_A, DEVICE_A);
        assert.ok(after);
        assert.equal(after.firstClaimedAt, T0);
        assert.equal(after.stableIdentity, MAC_A);
        const sameAfter = await claimStore.get(PROJECT_A, DEVICE_A);
        assert.ok(sameAfter);
        assert.equal(sameAfter.firstClaimedAt, T0);
        await host.call(rec.token, PROJECT_A, 'debug.session', closeParams(retry.value.session.sessionId, retry.value.session.generation));
      } finally {
        await host.dispose();
      }
    });
  });
});

/* ───────────────────────── P5 重放幂等 ───────────────────────── */

test('P5: 重放幂等——同号同参/异参/在途/撤权后重放全部核对真实驱动执行次数', async (t) => {
  if (skipUnlessSelected(t, 'P5')) return;
  await withHome('host-auth-p5', async (home) => {
    await runProperty('P5', async ({ seed, caseIndex, rng }) => {
      const clock = createClock();
      const kind = rng.pick(OWNER_KINDS);
      const driver = createOfflineDriver();
      const host = createHostHarness({ home, clock, driver, probes: [probeFor(MAC_A)] });
      try {
        const rec = host.register(kind, PROJECT_A, `agent-${seed}`);
        const tag = `p5-${seed}-${caseIndex}`;
        const ridOpen = `${tag}-open`;
        const ridHalt = `${tag}-halt`;
        const openCall = (extra = {}) => openParams(DEVICE_A, PROBE_A, ridOpen, extra);
        const freshOpen = (suffix) => openParams(DEVICE_A, PROBE_A, `${tag}-${suffix}`);
        const haltCall = (sid, gen, extra = {}) => haltParams(sid, gen, ridHalt, extra);

        // ① 在途 open：同号同参返回 in-progress，异参返回 request-conflict，均不得二次执行/二次建适配器。
        const openGate = driver.block('open');
        let openSettled = false;
        const openFirstP = host.call(rec.token, PROJECT_A, 'debug.session', openCall())
          .then((result) => { openSettled = true; return result; });
        await openGate.entered;
        assert.equal(driver.snapshot().adapterCreations, 1);
        assert.deepEqual(driver.methods(), ['open']);
        assert.equal(openSettled, false);
        const inflightSame = await host.call(rec.token, PROJECT_A, 'debug.session', openCall());
        assert.equal(inflightSame.ok, false, JSON.stringify(inflightSame));
        assert.equal(inflightSame.error?.code, 'busy', JSON.stringify(inflightSame));
        assert.equal(inflightSame.error?.details?.reason, 'request-in-progress', JSON.stringify(inflightSame));
        assert.equal(inflightSame.error?.retryable, true);
        assert.deepEqual(driver.methods(), ['open']);
        assert.equal(driver.snapshot().adapterCreations, 1);
        const inflightConflict = await host.call(
          rec.token, PROJECT_A, 'debug.session', openCall({ onClose: 'resume_if_host_paused' }),
        );
        assert.equal(inflightConflict.ok, false, JSON.stringify(inflightConflict));
        assert.equal(inflightConflict.error?.code, 'request_conflict', JSON.stringify(inflightConflict));
        assert.equal(inflightConflict.error?.details?.reason, 'request-conflict', JSON.stringify(inflightConflict));
        assert.deepEqual(driver.methods(), ['open']);
        assert.equal(openSettled, false);
        openGate.release();
        const openFirst = await openFirstP;
        assert.equal(openFirst.ok, true, JSON.stringify(openFirst));
        assert.equal(openFirst.executed, true);
        const sid = openFirst.value.session.sessionId;
        const gen = openFirst.value.session.generation;
        assert.deepEqual(driver.methods(), ['open']);
        assert.equal(driver.snapshot().adapterCreations, 1);
        const claimBefore = await host.claimStore.get(PROJECT_A, DEVICE_A);
        assert.ok(claimBefore);
        const writesBefore = host.documentStore.state.writes;

        // ② 同号同参重放：读旧结果（同 sessionId/operationId），不是再次执行。
        const replay = await host.call(rec.token, PROJECT_A, 'debug.session', openCall());
        assert.equal(replay.ok, true, JSON.stringify(replay));
        assert.equal(replay.executed, true);
        assert.equal(replay.value.session.sessionId, sid, '重放必须返回旧结果而非新会话');
        assert.equal(replay.value.operationId, openFirst.value.operationId);
        assert.deepEqual(driver.methods(), ['open'], '同号同参重放不得新增驱动执行');
        assert.equal(driver.snapshot().adapterCreations, 1);
        assert.equal(host.documentStore.state.writes, writesBefore, '同号同参重放不得新增认领写');
        assert.deepEqual(await host.claimStore.get(PROJECT_A, DEVICE_A), claimBefore);

        // ③ 同号异参（完成后）：request_conflict，不重跑也不写盘。
        const conflict = await host.call(
          rec.token, PROJECT_A, 'debug.session', openCall({ onClose: 'resume_if_host_paused' }),
        );
        assert.equal(conflict.ok, false, JSON.stringify(conflict));
        assert.equal(conflict.error?.code, 'request_conflict', JSON.stringify(conflict));
        assert.equal(conflict.error?.details?.reason, 'request-conflict', JSON.stringify(conflict));
        assert.deepEqual(driver.methods(), ['open']);
        assert.equal(driver.snapshot().adapterCreations, 1);
        assert.equal(host.documentStore.state.writes, writesBefore);

        // ④ 在途 halt：同号同参 busy、异参 conflict，真实 halt 请求只发出一次；完成后重放只读旧结果。
        const haltGate = driver.block('halt');
        let haltSettled = false;
        const haltFirstP = host.call(rec.token, PROJECT_A, 'debug.control', haltCall(sid, gen))
          .then((result) => { haltSettled = true; return result; });
        await haltGate.entered;
        assert.deepEqual(driver.methods(), ['open', 'halt']);
        assert.equal(haltSettled, false);
        const haltInflightSame = await host.call(rec.token, PROJECT_A, 'debug.control', haltCall(sid, gen));
        assert.equal(haltInflightSame.ok, false, JSON.stringify(haltInflightSame));
        assert.equal(haltInflightSame.error?.code, 'busy', JSON.stringify(haltInflightSame));
        assert.equal(haltInflightSame.error?.details?.reason, 'request-in-progress', JSON.stringify(haltInflightSame));
        assert.deepEqual(driver.methods(), ['open', 'halt']);
        const haltInflightConflict = await host.call(
          rec.token, PROJECT_A, 'debug.control', haltCall(sid, gen, { expectedState: 'unknown' }),
        );
        assert.equal(haltInflightConflict.ok, false, JSON.stringify(haltInflightConflict));
        assert.equal(haltInflightConflict.error?.code, 'request_conflict', JSON.stringify(haltInflightConflict));
        assert.equal(haltInflightConflict.error?.details?.reason, 'request-conflict', JSON.stringify(haltInflightConflict));
        assert.deepEqual(driver.methods(), ['open', 'halt']);
        assert.equal(haltSettled, false);
        haltGate.release();
        const haltFirst = await haltFirstP;
        assert.equal(haltFirst.ok, true, JSON.stringify(haltFirst));
        assert.deepEqual(driver.methods(), ['open', 'halt']);
        const haltReplay = await host.call(rec.token, PROJECT_A, 'debug.control', haltCall(sid, gen));
        assert.equal(haltReplay.ok, true, JSON.stringify(haltReplay));
        assert.equal(haltReplay.value.operationId, haltFirst.value.operationId);
        assert.equal(haltReplay.value.after, haltFirst.value.after);
        assert.deepEqual(driver.methods(), ['open', 'halt'], 'halt 同号重放不得再次驱动');
        const haltConflict = await host.call(
          rec.token, PROJECT_A, 'debug.control', haltCall(sid, gen, { expectedState: 'halted' }),
        );
        assert.equal(haltConflict.ok, false, JSON.stringify(haltConflict));
        assert.equal(haltConflict.error?.code, 'request_conflict', JSON.stringify(haltConflict));
        assert.equal(haltConflict.error?.details?.reason, 'request-conflict', JSON.stringify(haltConflict));
        assert.deepEqual(driver.methods(), ['open', 'halt']);
        assert.equal(driver.count('halt'), 1, '真实驱动 halt 执行次数必须恰为 1');

        // ⑤ 撤权后：新号拒绝且零执行；旧 open 号只回放缓存结果（绝不再次执行/写盘/改认领）。
        const closed = await host.call(rec.token, PROJECT_A, 'debug.session', closeParams(sid, gen));
        assert.equal(closed.ok, true, JSON.stringify(closed));
        const snapshotBeforeRevoke = driver.snapshot();
        const writesBeforeRevoke = host.documentStore.state.writes;
        const claimBeforeRevoke = await host.claimStore.get(PROJECT_A, DEVICE_A);
        const wholeProject = caseIndex % 2 === 0;
        host.authorizer.revoke(SCOPE_A, wholeProject ? null : rec.record, wholeProject ? null : rec.clientId);
        const newDenied = await host.call(rec.token, PROJECT_A, 'debug.session', freshOpen('after-revoke'));
        assert.equal(newDenied.ok, false, JSON.stringify(newDenied));
        assert.equal(newDenied.error?.code, 'permission_denied', JSON.stringify(newDenied));
        assert.equal(newDenied.error?.details?.reason, 'authorization-revoked', JSON.stringify(newDenied));
        assert.equal(newDenied.executed, false);
        assert.deepEqual(driver.methods(), snapshotBeforeRevoke.methods, '撤权后新号不得驱动');
        assert.equal(driver.snapshot().adapterCreations, snapshotBeforeRevoke.adapterCreations);

        const oldReplay = await host.call(rec.token, PROJECT_A, 'debug.session', openCall());
        assert.equal(oldReplay.ok, true, JSON.stringify(oldReplay));
        assert.equal(oldReplay.value.session.sessionId, sid, '撤权后旧号只回放旧结果');
        assert.deepEqual(driver.methods(), snapshotBeforeRevoke.methods, '撤权后旧号回放不得再次驱动');
        assert.equal(driver.snapshot().adapterCreations, snapshotBeforeRevoke.adapterCreations);
        assert.equal(host.documentStore.state.writes, writesBeforeRevoke, '撤权后所有拒绝/回放路径不得写盘');
        assert.deepEqual(await host.claimStore.get(PROJECT_A, DEVICE_A), claimBeforeRevoke);

        const oldHaltReplay = await host.call(rec.token, PROJECT_A, 'debug.control', haltCall(sid, gen));
        assert.equal(oldHaltReplay.ok, false, JSON.stringify(oldHaltReplay));
        assert.deepEqual(driver.methods(), snapshotBeforeRevoke.methods, '撤权后旧 halt 号也不得再次驱动');
      } finally {
        await host.dispose();
      }
    });
  });
});

/* ───────────────────────── P6 物理端口锁互斥 ───────────────────────── */

test('P6: 物理端口锁互斥——持锁二次 acquire、别名重叠区间、释放后重占与旧 token 迟到释放', async (t) => {
  if (skipUnlessSelected(t, 'P6')) return;
  await withHome('host-auth-p6', async (home) => {
    await runProperty('P6', async ({ seed, caseIndex, rng }) => {
      // 独立预期：所有路径别名都规范到同一物理键；强身份大小写/来源别名也归到同一键。
      for (const alias of PATH_ALIAS_VARIANTS) {
        assert.deepEqual(
          physicalPortResourceKeys({ path: alias }),
          ['path:COM7'],
          `端口别名 ${JSON.stringify(alias)} 必须规范到独立预期的 path:COM7`,
        );
      }
      const expectedStrong = [`id:${PNP_ID}`];
      assert.deepEqual(physicalPortResourceKeys({ stableId: PNP_ID_LOWER }), expectedStrong);
      assert.deepEqual(physicalPortResourceKeys({ catalogIdentity: { pnpId: PNP_ID_LOWER } }), expectedStrong);
      assert.deepEqual(physicalPortResourceKeys({ catalogIdentity: { stableId: PNP_ID } }), expectedStrong);

      // ① 持锁期间真实二次 acquire：路径别名/强身份别名都必须失败，独立活跃键集合核对重叠区间。
      const lock = new PhysicalPortLock();
      const holderKeys = physicalPortResourceKeys({
        path: PATH_ALIAS_VARIANTS[caseIndex % PATH_ALIAS_VARIANTS.length],
        stableId: PNP_ID_LOWER,
      });
      assert.deepEqual([...holderKeys].sort(), [...expectedStrong, 'path:COM7'].sort());
      const holderToken = lock.acquire(holderKeys, { ownerId: 'holder', projectKey: PROJECT_A });
      assert.ok(holderToken, '持有者必须成功占锁');
      const activeKeys = new Set(holderKeys);
      for (const [index, alias] of PATH_ALIAS_VARIANTS.entries()) {
        const keys = physicalPortResourceKeys({ path: alias });
        assert.deepEqual(keys, ['path:COM7']);
        const overlap = keys.filter((key) => activeKeys.has(key));
        assert.deepEqual(overlap, ['path:COM7'], '独立活跃键集合必须能观察到重叠区间');
        const token = lock.acquire(keys, { ownerId: `alias-path-${index}`, projectKey: PROJECT_B });
        assert.equal(token, null, `持锁期间别名 ${JSON.stringify(alias)} 二次 acquire 必须失败`);
        assert.equal(lock.hasOwner(`alias-path-${index}`), false);
      }
      const idAliasKeys = physicalPortResourceKeys({ catalogIdentity: { pnpId: PNP_ID_LOWER } });
      assert.deepEqual(idAliasKeys, expectedStrong);
      assert.deepEqual(idAliasKeys.filter((key) => activeKeys.has(key)), expectedStrong);
      assert.equal(lock.acquire(idAliasKeys, { ownerId: 'alias-id', projectKey: PROJECT_B }), null,
        '持锁期间强身份别名二次 acquire 必须失败');
      assert.equal(lock.acquire(holderKeys, { ownerId: 'holder', projectKey: PROJECT_A }), null,
        '同一 ownerId 持锁期间再次 acquire 必须失败');

      // 不同物理端口在持锁期间可独立取得，不误伤。
      const otherPortKeys = physicalPortResourceKeys({ path: 'COM9' });
      assert.deepEqual(otherPortKeys, ['path:COM9']);
      const otherToken = lock.acquire(otherPortKeys, { ownerId: 'other-port', projectKey: PROJECT_C });
      assert.ok(otherToken);
      assert.deepEqual([...lock.keysOf('other-port')], otherPortKeys);
      assert.equal(lock.release('other-port', otherToken), true);

      // ② 释放后重占：旧 token（同 ownerId）迟到释放不得释放新锁；新 token 仍精确持有。
      assert.equal(lock.release('holder', holderToken), true, '精确 token 释放必须成功');
      assert.equal(lock.release('holder', holderToken), false, '重复释放必须失败');
      for (const key of holderKeys) activeKeys.delete(key);
      const reacquiredToken = lock.acquire(physicalPortResourceKeys({ path: 'com7' }), {
        ownerId: 'holder', projectKey: PROJECT_B,
      });
      assert.ok(reacquiredToken, '释放后别名重占必须成功');
      assert.notEqual(reacquiredToken, holderToken);
      assert.deepEqual([...lock.keysOf('holder')], ['path:COM7']);
      assert.equal(lock.release('holder', holderToken), false, '旧 token 迟到释放不得释放新锁');
      assert.equal(lock.hasOwner('holder'), true, '旧 token 迟到释放后新锁必须仍在');
      assert.deepEqual([...lock.keysOf('holder')], ['path:COM7']);
      assert.equal(lock.acquire(physicalPortResourceKeys({ path: '\\\\.\\COM7' }), {
        ownerId: 'challenger-after-reacquire', projectKey: PROJECT_A,
      }), null, '新锁持有期间别名二次 acquire 仍必须失败');
      assert.equal(lock.release('holder', reacquiredToken), true);
      assert.equal(lock.hasOwner('holder'), false);

      // ③ 新持有者接管后，旧持有者旧 token 迟到释放不得影响新持有者。
      const newOwnerToken = lock.acquire(physicalPortResourceKeys({ path: 'COM7' }), {
        ownerId: 'new-owner', projectKey: PROJECT_B,
      });
      assert.ok(newOwnerToken);
      assert.equal(lock.release('holder', reacquiredToken), false, '旧持有者迟到释放不得释放新持有者');
      assert.equal(lock.hasOwner('new-owner'), true);
      assert.deepEqual([...lock.keysOf('new-owner')], ['path:COM7']);
      assert.equal(lock.release('new-owner', newOwnerToken), true);

      // ④ 确定性并发交错：独立区间集合检查任何时刻不得出现重叠持有。
      const scheduler = createSeededScheduler(rng);
      const contenders = Array.from({ length: rng.int(2, 4) }, (_, index) => ({
        ownerId: `${seed}-${caseIndex}-${index}`,
        label: `c${index}`,
        projectKey: index % 2 === 0 ? PROJECT_A : PROJECT_B,
        keys: physicalPortResourceKeys({
          path: PATH_ALIAS_VARIANTS[(caseIndex + index) % PATH_ALIAS_VARIANTS.length],
          ...(index % 2 === 0 ? { stableId: PNP_ID_LOWER } : {}),
        }),
      }));
      const intervals = [];
      const overlapViolations = [];
      const activeOverlap = (keys) => {
        for (const interval of intervals) {
          if (!interval.active) continue;
          const shared = keys.filter((key) => interval.keys.includes(key));
          if (shared.length > 0) return { owner: interval.label, shared };
        }
        return null;
      };
      const holders = [];
      const { values: results, trace } = await scheduler.run(contenders.map((entry) => async () => {
        await scheduler.hold(`${entry.label}:before-acquire`);
        const token = lock.acquire(entry.keys, { ownerId: entry.ownerId, projectKey: entry.projectKey });
        if (token !== null) {
          const overlap = activeOverlap(entry.keys);
          if (overlap !== null) overlapViolations.push({ label: entry.label, ...overlap });
          const interval = { label: entry.label, keys: [...entry.keys], active: true };
          intervals.push(interval);
          holders.push(entry.label);
          assert.equal(lock.hasOwner(entry.ownerId), true, '持锁期间 ownerId 必须可见');
          assert.deepEqual([...lock.keysOf(entry.ownerId)].sort(), [...entry.keys].sort(), '物理键集合必须完整');
          await scheduler.hold(`${entry.label}:after-acquire`);
          await scheduler.hold(`${entry.label}:before-release`);
          assert.equal(activeOverlap(entry.keys)?.owner ?? entry.label, entry.label, '释放前不得有其它重叠持有');
          assert.equal(lock.release(entry.ownerId, token), true, '精确 token 释放必须成功');
          interval.active = false;
          assert.equal(lock.release(entry.ownerId, token), false, '迟到重复释放不得成功');
          assert.equal(lock.hasOwner(entry.ownerId), false);
        } else {
          const blockedBy = activeOverlap(entry.keys);
          assert.notEqual(blockedBy, null, '拒绝 acquire 必须对应真实活跃重叠键');
          await scheduler.hold(`${entry.label}:after-acquire`);
        }
        return token;
      }));
      assert.equal(results.every((item) => item.ok), true, JSON.stringify(results.filter((item) => !item.ok)));
      assert.equal(trace.length > 0, true);
      assert.equal(holders.length >= 1, true, '至少一名争抢者应获得端口锁');
      assert.equal(new Set(holders).size, holders.length, '同一端口同一时刻不得出现重复持有者');
      assert.deepEqual(overlapViolations, [], `重叠区间出现并发持有：${JSON.stringify(overlapViolations)}`);
      assert.equal(intervals.every((interval) => interval.active === false), true, '所有持锁区间必须已释放');

      // ⑤ 真实服务路径：外部持锁期间 open 必须 port-busy 且零适配器/零认领；释放后真实重占并执行一次。
      const clock = createClock();
      const driver = createOfflineDriver();
      const host = createHostHarness({ home, clock, driver, physicalPortLock: lock, probes: [probeFor(MAC_A)] });
      try {
        const rec = host.register(OWNER_KINDS[caseIndex % OWNER_KINDS.length], PROJECT_A, `p6-${seed}`);
        const tag = `p6-${seed}-${caseIndex}`;
        const probeKeys = physicalPortResourceKeys({
          path: LOCATOR_A,
          effectiveStableId: MAC_A,
          catalogIdentity: { path: LOCATOR_A, serialNumber: MAC_A },
        });
        assert.deepEqual(
          [...probeKeys].sort(),
          [`id:${MAC_A}`, `path:USB-JTAG://303A:1001/${MAC_A}`].sort(),
          '探针物理键必须与独立预期一致',
        );
        const externalToken = lock.acquire(probeKeys, { ownerId: 'external-holder', projectKey: PROJECT_B });
        assert.ok(externalToken, '外部持有者必须先真实占用探针物理键');
        const blockedA = await host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-blocked-a`));
        assert.equal(blockedA.ok, false, JSON.stringify(blockedA));
        assert.equal(blockedA.error?.code, 'busy', JSON.stringify(blockedA));
        assert.equal(blockedA.error?.details?.reason, 'port-busy', JSON.stringify(blockedA));
        assert.equal(blockedA.executed, false);
        assert.deepEqual(driver.methods(), [], '物理端口被占用时不得创建适配器/驱动');
        assert.equal(driver.snapshot().adapterCreations, 0);
        assert.equal(await host.claimStore.get(PROJECT_A, DEVICE_A), null, '端口占用拒绝不得产生认领');
        assert.equal(lock.acquire(physicalPortResourceKeys({ path: `USB-JTAG://303A:1001/${MAC_A}` }), {
          ownerId: 'second-attempt', projectKey: PROJECT_A,
        }), null, '服务外部持锁期间真实二次 acquire 必须失败');

        assert.equal(lock.release('external-holder', externalToken), true);
        const allowed = await host.call(rec.token, PROJECT_A, 'debug.session', openParams(DEVICE_A, PROBE_A, `${tag}-allowed`));
        assert.equal(allowed.ok, true, JSON.stringify(allowed));
        assert.deepEqual(driver.methods(), ['open']);
        assert.equal(driver.snapshot().adapterCreations, 1);
        const claim = await host.claimStore.get(PROJECT_A, DEVICE_A);
        assert.ok(claim);
        assert.equal(claim.firstClaimedAt, T0);
        await host.call(rec.token, PROJECT_A, 'debug.session', closeParams(allowed.value.session.sessionId, allowed.value.session.generation));
      } finally {
        await host.dispose();
      }
    });
  });
});
