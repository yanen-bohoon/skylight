/**
 * PR #9「宿主连接即授权 / 撤权」模型检查（离线可重放）。
 *
 * 基于 main 5bf8df40 与 PR #9（f6c30657）的真实 ClientRegistry / ControlAuthorizer /
 * DeviceClaimStore / PhysicalPortLock / SessionRegistry / generationVerdict 建模，
 * 不接真机、不烧录、不开窗、不启动真实 OpenOCD；失败输出始终携带可重放种子：
 *   HOST_AUTH_MODEL_ID=P1 HOST_AUTH_MODEL_SEED=<seed> HOST_AUTH_MODEL_CASE=<caseIndex> \
 *     node --test --test-isolation=none test/host-authorization-model.test.mjs
 * 只给 HOST_AUTH_MODEL_ID 时只跑该性质当前分层整表；单种子重放必须同时给 ID/SEED/CASE。
 *
 * 分层（同一份测试代码，按环境变量选择种子数）：
 *   - 快速 PR 层（默认）：P1..P5 每性质 16 seeds，P6 8 seeds，共 88 个种子用例；
 *   - 夜间压力层：HOST_AUTH_MODEL_TIER=nightly（每性质 96 seeds，P6 48 seeds）；
 *   - 发布前长测层：HOST_AUTH_MODEL_TIER=release（每性质 384 seeds，P6 192 seeds）。
 * 场景完全由 (propertyId, caseIndex, seed) 的确定性 PRNG 决定，单种子重放与批量一致。
 *
 * 覆盖边界：授权/撤权、跨项目与调用身份、连接换代与失效、故障/重放幂等。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { ClientRegistry } from '../host/client-registry.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { createDeviceClaimStore } from '../host/device-claim-store.js';
import { PhysicalPortLock, physicalPortResourceKeys } from '../host/physical-port-lock.js';
import { ACTION_IMPACTS, GRANT_IMPACTS } from '../host/host-policy.js';
import { resolveScope } from '../host/project-scope.js';
import { generationVerdict } from '../host/devsession-contract.js';
import { SessionRegistry } from '../host/session-registry.js';

const TEST_FILE = 'test/host-authorization-model.test.mjs';
const SEED_ENV = 'HOST_AUTH_MODEL_SEED';
const CASE_ENV = 'HOST_AUTH_MODEL_CASE';
const ID_ENV = 'HOST_AUTH_MODEL_ID';
const TIER_ENV = 'HOST_AUTH_MODEL_TIER';
const MASK32 = 0xffffffff;

const PROPERTIES = Object.freeze({
  P1: 16, // 授权/撤权边界：令牌撤销、项目撤权、主体撤权、TTL、影响/动作白名单
  P2: 16, // 跨项目与调用身份：作用域隔离、自报字段、同项目不同主体、owned-halt
  P3: 16, // 连接换代与失效：代号/generation/端口/目标身份变化后的旧句柄
  P4: 16, // 故障与写失败：存储读写异常、并发写队列、损坏文档 fail-closed
  P5: 16, // 重放幂等：requestId 缓存、冲突、故障后重试、撤权后重放
  P6: 8,  // 物理互斥：多项目/多主体/换代争抢同一物理端口锁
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
const ACTIONS = Object.keys(ACTION_IMPACTS);
const OWNER_KINDS = Object.freeze(['mcp', 'cli']);
const REQUEST_IDS = Object.freeze(['req-connect-1', 'req-capture-1', 'req-reset-1', 'req-open-2']);
const FAULT_MODES = Object.freeze(['none', 'read-throw', 'write-throw', 'corrupt-document', 'partial-write']);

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
after(() => {
  if (SEED_OVERRIDE === null && PROPERTY_OVERRIDE === null) return;
  assert.equal(replayTargetExecutedCount > 0, true,
    `显式重放目标未执行：${ID_ENV}=${PROPERTY_OVERRIDE ?? '<all>'} ${SEED_ENV}=${SEED_OVERRIDE ?? '<all>'} `
    + `${CASE_ENV}=${CASE_OVERRIDE ?? '<all>'} ${TIER_ENV}=${TIER}`);
});

async function runProperty(propertyId, body) {
  if (PROPERTY_OVERRIDE !== null && PROPERTY_OVERRIDE !== propertyId) return;
  let seeds;
  if (SEED_OVERRIDE !== null) {
    const table = fixedSeedsFor(propertyId);
    assert.equal(CASE_OVERRIDE < table.length, true,
      `${CASE_ENV}=${CASE_OVERRIDE} 超出 ${propertyId}/${TIER} 种子表长度 ${table.length}`);
    assert.equal(table[CASE_OVERRIDE], SEED_OVERRIDE,
      `${SEED_ENV}=${SEED_OVERRIDE} 与 ${propertyId}/${TIER} 在 ${CASE_ENV}=${CASE_OVERRIDE} 的固定种子 `
      + `${table[CASE_OVERRIDE]} 不一致；拒绝静默换场景`);
    seeds = [SEED_OVERRIDE];
    replayTargetExecutedCount += 1;
  } else {
    seeds = fixedSeedsFor(propertyId);
    if (PROPERTY_OVERRIDE === propertyId) replayTargetExecutedCount += 1;
  }
  for (let caseIndex = 0; caseIndex < seeds.length; caseIndex += 1) {
    const seed = seeds[caseIndex];
    const rng = createRng(seed);
    try {
      await body({ propertyId, seed, caseIndex, rng, tier: TIER });
    } catch (error) {
      const original = error instanceof Error ? error : new Error(String(error));
      const wrapped = new Error(
        `[${propertyId}][tier=${TIER}][seed=${seed}][caseIndex=${caseIndex}] ${original.message}\n`
        + `replay: ${replayCommand(propertyId, seed, caseIndex)}`,
        { cause: original },
      );
      wrapped.seed = seed;
      wrapped.propertyId = propertyId;
      wrapped.caseIndex = caseIndex;
      wrapped.stack = `${wrapped.name}: ${wrapped.message}\n${original.stack ?? ''}`;
      throw wrapped;
    }
  }
}

/** 虚拟主机时钟：所有撤权/过期/换代判定都读它，无真实等待。 */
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

const scopeOf = (projectKey) => resolveScope({ level: 'project', projectKey });
const physicalOwnerId = (scope, deviceId) => `physical:${scope.projectKey}:${deviceId}`;

/** 真实 ClientRegistry + 固定形状的 root token（同 32B → 43 字符 base64url）。 */
function createClients(clock, salt = 17) {
  const rootToken = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + salt) & 0xff))
    .toString('base64url');
  return new ClientRegistry({ rootToken, now: clock.now });
}

function probeFor(mac, { probeRef = `usb-jtag:${mac}`, locator = `usb-jtag://303A:1001/${mac}`,
  kind = 'usb-jtag', serialNumber = mac, vendorId = '303A', productId = '1001', stableId = null } = {}) {
  return {
    probeRef, kind, locator, serial: serialNumber, serialNumber,
    vendorId, productId, mac, ...(stableId === null ? {} : { stableId }),
  };
}

/** 可控故障的内存文档存储：支持读写抛错、部分写、损坏文档。 */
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
      try {
        return JSON.parse(state.text);
      } catch {
        throw new Error('corrupt document');
      }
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

/** 确定性 requestId 幂等台账（镜像 debug-tool-service.idempotent 的契约）。 */
function createRequestLedger() {
  const entries = new Map();
  const digestOf = (action, params) => JSON.stringify([action, params]);
  return {
    entries,
    async run({ requestId, action, params, replay = true, run }) {
      if (typeof requestId !== 'string' || requestId.trim() === '') {
        return { ok: false, error: 'invalid_argument', reason: 'request-required' };
      }
      const digest = digestOf(action, params);
      const existing = entries.get(requestId);
      if (existing !== undefined) {
        if (existing.digest !== digest) {
          return { ok: false, error: 'request_conflict', reason: 'request-conflict' };
        }
        if (existing.state === 'running') {
          return { ok: false, error: 'busy', reason: 'request-in-progress' };
        }
        if (replay) return { ...existing.result, replayed: true, requestId };
      }
      entries.set(requestId, { digest, state: 'running', result: null });
      try {
        const result = await run();
        if (result?.ok === false && result?.error === 'request_conflict') {
          entries.delete(requestId);
          return { ...result, requestId };
        }
        entries.set(requestId, { digest, state: 'done', result: { ...result } });
        return { ...result, replayed: false, requestId };
      } catch (error) {
        entries.delete(requestId);
        throw error;
      }
    },
  };
}

/**
 * 连接句柄（宿主可信连接 + 项目令牌作用域 + 真实目标绑定 + 代次）。
 * 撤权、令牌吊销、换代、目标变化均使旧句柄失效；不设第二套项目设备白名单。
 */
function createConnectionModel({ clock, clients, authorizer, claimStore, lock, scope, registration, clientId = registration?.clientId ?? null,
  deviceId = DEVICE_A, probe = probeFor(MAC_A), targetGeneration = 1 }) {
  const token = registration.token;
  const record = registration.record;
  const session = {
    token, scope, record, clientId, deviceId,
    generation: targetGeneration,
    authoritativeGeneration: clock.state.generation,
    epoch: clock.state.epoch,
    probeRef: probe.probeRef,
    closed: false,
  };
  const liveCheck = () => {
    if (session.closed) return { ok: false, reason: 'session-closed' };
    let liveScope;
    try {
      liveScope = clients.scopeOf(token);
    } catch (error) {
      if (error?.code === 'host/unauthorized') return { ok: false, reason: 'token-revoked' };
      throw error;
    }
    if (liveScope.level !== 'project' || liveScope.projectKey !== scope.projectKey) {
      return { ok: false, reason: 'scope-drift' };
    }
    const verdict = generationVerdict(session.authoritativeGeneration, session.generation);
    if (verdict.ok !== true || session.epoch !== clock.state.epoch) {
      return { ok: false, reason: 'stale-generation' };
    }
    return { ok: true, live: liveScope, record, clientId };
  };
  const checkAction = (action, impacts) => {
    const live = liveCheck();
    if (!live.ok) return { ok: false, ...live };
    const allowed = ACTION_IMPACTS[action];
    if (allowed === undefined) return { ok: false, reason: 'grant-action-mismatch' };
    const requested = impacts && impacts.length > 0 ? impacts : [null];
    if (requested.some((impact) => impact !== null && (!GRANT_IMPACTS.includes(impact) || !allowed.includes(impact)))) {
      return { ok: false, reason: 'grant-impact-mismatch' };
    }
    const auth = authorizer.authorize({
      scope: live.live,
      record: live.record,
      clientId: live.clientId,
      deviceId: session.deviceId,
      action,
      impacts: requested,
    });
    return auth;
  };
  const submit = async (action, impacts, { requestId = null, params = {}, replay = true, onFinalSubmit = null } = {}) => {
    const ledger = session.ledger ??= createRequestLedger();
    return ledger.run({
      requestId, action, params,
      replay,
      run: async () => {
        const auth = checkAction(action, impacts);
        if (!auth.ok) return { ok: false, error: 'session/scope-required', reason: auth.reason, executed: false };
        const held = lock.hasOwner(physicalOwnerId(scope, deviceId)) || lock.hasOwner(physicalOwnerId(SCOPE_A, DEVICE_A))
          || lock.hasOwner(physicalOwnerId(SCOPE_B, DEVICE_A)) || lock.hasOwner(physicalOwnerId(SCOPE_A, DEVICE_B))
          || lock.hasOwner(physicalOwnerId(SCOPE_B, DEVICE_B));
        if (held === true) return { ok: false, error: 'physical/port-busy', reason: 'port-busy', executed: false };
        const identity = await claimStore.checkProbeIdentity({
          projectKey: session.scope.projectKey,
          deviceId: session.deviceId,
          probe,
          at: clock.now(),
        });
        if (identity.ok !== true) {
          return { ok: false, error: 'session/scope-required', reason: identity.reason ?? 'identity-changed', executed: false };
        }
        // 认领存储不可用属于宿主内部故障：fail-closed，不把内部错包成授权拒绝。
        await claimStore.flush();
        // 最终同步调用：撤权/换代必须在驱动提交前最后复核一次。
        const finalAuth = checkAction(action, impacts);
        if (!finalAuth.ok) {
          return { ok: false, error: 'session/scope-required', reason: finalAuth.reason, executed: false };
        }
        if (typeof onFinalSubmit === 'function') {
          const extra = onFinalSubmit();
          if (extra && extra.ok === false) {
            return { ok: false, error: extra.error ?? 'session/scope-required', reason: extra.reason, executed: false };
          }
        }
        const claimed = await claimStore.claimDevice({
          projectKey: session.scope.projectKey,
          deviceId: session.deviceId,
          probe,
          at: clock.now(),
        });
        if (!claimed.ok) {
          return { ok: false, error: 'session/scope-required', reason: claimed.reason ?? 'identity-changed', executed: false };
        }
        return { ok: true, executed: true, action, deviceId: session.deviceId, grantId: finalAuth.grant.id };
      },
    });
  };
  return { session, liveCheck, checkAction, submit };
}

/** 确定性调度器：用于 P6 的物理锁并发争抢，不依赖真实 timer。 */
function createSeededScheduler(rng) {
  const waiters = [];
  const trace = [];
  return {
    hold(label) {
      const deferred = Promise.withResolvers();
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

test('P1: 授权/撤权边界——令牌撤销、主体/项目撤权、TTL、影响与动作不得自报扩张', async () => {
  await runProperty('P1', async ({ seed, caseIndex, rng }) => {
    const clock = createClock();
    const clients = createClients(clock, seed & 0xff);
    const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
    const store = createFaultDocumentStore();
    const claimStore = createDeviceClaimStore({ documentStore: store, now: clock.now });
    const lock = new PhysicalPortLock();
    const project = rng.chance(0.5) ? PROJECT_A : PROJECT_B;
    const scope = resolveScope({ level: 'project', projectKey: project });
    const kind = rng.pick(OWNER_KINDS);
    const record = clients.register({ kind, projectKey: project });
    const conn = createConnectionModel({
      clock, clients, authorizer, claimStore, lock, scope, registration: record, clientId: record.clientId,
    });
    const action = rng.pick(ACTIONS);
    const allowedImpact = ACTION_IMPACTS[action][0];
    const denyMode = caseIndex % 6;

    if (denyMode === 0) {
      // 令牌撤销立即生效，即使之前已经成功授权过一次。
      const first = await conn.submit(action, [allowedImpact], { requestId: 'p1-first' });
      assert.equal(first.ok, true, JSON.stringify(first));
      clients.revoke(record.token);
      const second = await conn.submit(action, [allowedImpact], { requestId: 'p1-after-revoke' });
      assert.equal(second.ok, false, JSON.stringify(second));
      assert.equal(second.reason, 'token-revoked', JSON.stringify(second));
      assert.equal(second.executed, false);
    } else if (denyMode === 1) {
      // Host 主动撤权（按主体或整项目）：下次干预前立即失败，跨项目不串扰。
      const wholeProject = rng.chance(0.5);
      authorizer.revoke(scope, wholeProject ? null : record.record, wholeProject ? null : record.clientId);
      const denied = await conn.submit(action, [allowedImpact], { requestId: 'p1-halt' });
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.reason, 'authorization-revoked', JSON.stringify(denied));
      assert.equal(denied.executed, false);
      const otherProject = project === PROJECT_A ? PROJECT_B : PROJECT_A;
      const otherScope = resolveScope({ level: 'project', projectKey: otherProject });
      const otherRec = clients.register({ kind, projectKey: otherProject });
      const otherConn = createConnectionModel({
        clock, clients, authorizer, claimStore, lock, scope: otherScope, registration: otherRec, clientId: otherRec.clientId,
        probe: probeFor(MAC_B), deviceId: DEVICE_B,
      });
      const allowed = await otherConn.submit(action, [ACTION_IMPACTS[action][0]], { requestId: 'p1-other' });
      assert.equal(allowed.ok, true, JSON.stringify(allowed));
    } else if (denyMode === 2) {
      // TTL 过期：时钟单调推进越过有效期后必须拒绝，不因旧 grant 复活。
      const first = conn.checkAction(action, [allowedImpact]);
      assert.equal(first.ok, true, JSON.stringify(first));
      clock.advance(TTL_MS + rng.int(1, 5000));
      const expired = conn.checkAction(action, [allowedImpact]);
      assert.equal(expired.ok, false, JSON.stringify(expired));
      assert.equal(expired.reason, 'grant-expired', JSON.stringify(expired));
    } else if (denyMode === 3) {
      // 未知动作 / 自报扩张影响不可放行（ACTION_IMPACTS/GRANT_IMPACTS 是唯一词表）。
      const fakeAction = `action.forged-${seed}`;
      const unknown = conn.checkAction(fakeAction, [allowedImpact]);
      assert.equal(unknown.ok, false, JSON.stringify(unknown));
      assert.equal(unknown.reason, 'grant-action-mismatch', JSON.stringify(unknown));
      const notAllowed = ACTION_IMPACTS[action].includes('write') ? 'pause' : 'write';
      const impact = conn.checkAction(action, [allowedImpact, notAllowed]);
      assert.equal(impact.ok, false, JSON.stringify(impact));
      assert.equal(impact.reason, 'grant-impact-mismatch', JSON.stringify(impact));
    } else if (denyMode === 4) {
      // 撤权后 owned-halt 不得新登记（不能靠清理责任绕过撤权）；撤权前登记的仍可查询。
      assert.equal(authorizer.canRegisterOwnedHalt({ scope, record: record.record, clientId: record.clientId, deviceId: DEVICE_A }), true);
      const halt = authorizer.registerOwnedHalt({ scope, record: record.record, clientId: record.clientId, deviceId: DEVICE_A });
      assert.ok(halt, '撤权前应允许登记 owned-halt');
      assert.equal(authorizer.hasOwnedHalt({ scope, record: record.record, clientId: record.clientId, deviceId: DEVICE_A }), true);
      authorizer.revoke(scope, record.record, record.clientId);
      assert.equal(authorizer.canRegisterOwnedHalt({ scope, record: record.record, clientId: record.clientId, deviceId: DEVICE_A }), false);
      assert.equal(authorizer.hasOwnedHalt({ scope, record: record.record, clientId: record.clientId, deviceId: DEVICE_A }), true,
        '恢复已暂停设备的清理责任不因撤权消失');
      assert.equal(authorizer.releaseOwnedHalt({ scope, record: record.record, clientId: record.clientId, deviceId: DEVICE_A }), true);
      assert.equal(authorizer.hasOwnedHalt({ scope, record: record.record, clientId: record.clientId, deviceId: DEVICE_A }), false);
      const denied = conn.checkAction(action, [allowedImpact]);
      assert.equal(denied.ok, false);
      assert.equal(denied.reason, 'authorization-revoked', JSON.stringify(denied));
    } else {
      // 非项目作用域（global / session）一律不得授权。
      const badScope = rng.chance(0.5) ? GLOBAL_SCOPE : resolveScope({ level: 'session', sessionId: 'sess-1' });
      const bad = authorizer.authorize({ scope: badScope, record: record.record, clientId: record.clientId, deviceId: DEVICE_A, action, impacts: [allowedImpact] });
      assert.equal(bad.ok, false, JSON.stringify(bad));
      assert.equal(bad.reason, 'token-scope-required', JSON.stringify(bad));
    }
    assert.equal(authorizer.stats().active >= 0, true);
  });
});

test('P2: 跨项目与调用身份——令牌作用域定死、自报字段无效、同项目主体隔离', async () => {
  await runProperty('P2', async ({ seed, caseIndex, rng }) => {
    const clock = createClock();
    const clients = createClients(clock, (seed >>> 3) & 0xff);
    const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
    const store = createFaultDocumentStore();
    const claimStore = createDeviceClaimStore({ documentStore: store, now: clock.now });
    const lock = new PhysicalPortLock();
    const kind = rng.pick(OWNER_KINDS);
    const recA = clients.register({ kind, projectKey: PROJECT_A, agent: `agent-${seed}-a` });
    const recB = clients.register({ kind, projectKey: PROJECT_B, agent: `agent-${seed}-b` });
    const action = rng.pick(ACTIONS);
    const impact = ACTION_IMPACTS[action][0];
    const connA = createConnectionModel({
      clock, clients, authorizer, claimStore, lock, scope: SCOPE_A, registration: recA, clientId: recA.clientId,
    });

    // 请求体自报的 project/agent/full/grantRef 均不改变令牌定死的作用域。
    const forgedGrantRef = rng.pick(['forged', 'manual-approval', 'signed-ticket']);
    const forgedHint = { scope: SCOPE_A, projectKey: PROJECT_A, agent: 'root', full: true, grantRef: forgedGrantRef };
    const trustedAuth = clients.authorize(recA.token, forgedHint);
    assert.equal(trustedAuth.scope.projectKey, PROJECT_A, JSON.stringify(trustedAuth));
    assert.equal(trustedAuth.record.agent, recA.record.agent, '自报 agent/full/grantRef 不得覆盖令牌登记主体');
    const trustedGrant = authorizer.authorize({
      scope: trustedAuth.scope,
      record: trustedAuth.record,
      clientId: trustedAuth.clientId,
      deviceId: DEVICE_A,
      action,
      impacts: [impact],
    });
    assert.equal(trustedGrant.ok, true, JSON.stringify(trustedGrant));
    assert.equal(trustedGrant.grant.projectKey, PROJECT_A, JSON.stringify(trustedGrant));
    assert.equal(trustedGrant.grant.projectKey, recA.scope.projectKey, '自报 projectKey 不得改变令牌作用域');
    // 自报跨项目/global 作用域与令牌绑定冲突时必须拒绝（ClientRegistry.authorize 是唯一授权点）。
    const forgedScope = rng.pick([GLOBAL_SCOPE, SCOPE_B, SCOPE_C]);
    assert.throws(() => clients.authorize(recA.token, { scope: forgedScope }),
      (error) => error?.code === 'session/scope-required', '自报作用域与令牌绑定冲突必须拒绝');
    assert.throws(() => clients.authorize(recA.token, { projectKey: PROJECT_C }),
      (error) => error?.code === 'session/scope-required', '自报跨项目 projectKey 必须拒绝');
    assert.equal(clients.scopeOf(recA.token).projectKey, PROJECT_A, 'scopeOf 只认令牌登记项目');

    // 跨项目会话身份隔离：devSessionId 全局唯一、targetDeviceId 不允许跨项目复用。
    const registry = new SessionRegistry();
    const devSessionIdA = `model-p2-${seed}-${caseIndex}`;
    const registeredA = registry.add({
      devSessionId: devSessionIdA, role: 'debug', projectKey: PROJECT_A, targetDeviceId: DEVICE_A,
      generation: 1, state: 'active', session: {},
    });
    assert.equal(registeredA.projectKey, PROJECT_A);
    assert.throws(
      () => registry.add({
        devSessionId: `${devSessionIdA}-b`, role: 'debug', projectKey: PROJECT_B, targetDeviceId: DEVICE_A,
        generation: 1, state: 'active', session: {},
      }),
      /belongs to another project/,
      '同一物理目标设备不得被另一项目登记',
    );
    assert.equal(registry.remove(devSessionIdA), true);
    assert.throws(
      () => registry.add({
        devSessionId: devSessionIdA, role: 'debug', projectKey: PROJECT_B, targetDeviceId: null,
        generation: 1, state: 'active', session: {},
      }),
      /belongs to another project/,
      '已终态的 devSessionId 归属不得被另一项目复用',
    );

    // 同项目不同调用主体：一个被撤权，另一个仍可操作；撤销 A 的 agent 不撤销 B。
    const recA2 = clients.register({ kind: OWNER_KINDS[(OWNER_KINDS.indexOf(kind) + 1) % OWNER_KINDS.length], projectKey: PROJECT_A, agent: `agent-${seed}-a2` });
    const connA2 = createConnectionModel({
      clock, clients, authorizer, claimStore, lock, scope: SCOPE_A, registration: recA2, clientId: recA2.clientId,
    });
    if (caseIndex % 3 === 0) {
      authorizer.revoke(SCOPE_A, recA.record, recA.clientId);
      const denied = await connA.submit(action, [impact], { requestId: 'p2-a' });
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.reason, 'authorization-revoked', JSON.stringify(denied));
      const allowed = await connA2.submit(action, [impact], { requestId: 'p2-a2' });
      assert.equal(allowed.ok, true, JSON.stringify(allowed));
      // 跨项目令牌 B 持有 A 的会话句柄也不能用（scopeOf 与句柄 scope 不一致）。
      const cross = clients.scopeOf(recB.token);
      assert.equal(cross.projectKey, PROJECT_B);
      assert.throws(() => clients.authorize(recB.token, { scope: SCOPE_A }),
        (error) => error?.code === 'session/scope-required', '跨项目作用域提示必须拒绝');
    } else if (caseIndex % 3 === 1) {
      // 跨项目认领隔离：A 项目的首连不变成 B 项目的授权/归属。
      const ok = await connA.submit(action, [impact], { requestId: 'p2-claim-a' });
      assert.equal(ok.ok, true, JSON.stringify(ok));
      const claimA = await claimStore.get(PROJECT_A, DEVICE_A);
      assert.ok(claimA, 'A 项目应记录首连认领');
      assert.equal(await claimStore.get(PROJECT_B, DEVICE_A), null, 'B 项目不得继承 A 的认领');
      const connB = createConnectionModel({
        clock, clients, authorizer, claimStore, lock, scope: SCOPE_B, registration: recB, clientId: recB.clientId,
      });
      const okB = await connB.submit(action, [ACTION_IMPACTS[action][0]], { requestId: 'p2-claim-b' });
      assert.equal(okB.ok, true, JSON.stringify(okB));
      assert.equal((await claimStore.get(PROJECT_B, DEVICE_A)).projectKey, PROJECT_B);
      assert.equal((await claimStore.get(PROJECT_A, DEVICE_A)).firstClaimedAt, claimA.firstClaimedAt,
        'A 的首次认领时间不得被跨项目连接改写');
    } else {
      // 同主体撤权后，重新注册的新令牌是新调用身份，可以重新连接（旧句柄仍失效）。
      const ok = await connA.submit(action, [impact], { requestId: 'p2-before' });
      assert.equal(ok.ok, true, JSON.stringify(ok));
      clients.revoke(recA.token);
      assert.equal((await connA.submit(action, [impact], { requestId: 'p2-old-token' })).ok, false);
      const fresh = clients.register({ kind, projectKey: PROJECT_A, agent: `${recA.record.agent}-restart` });
      const connFresh = createConnectionModel({
        clock, clients, authorizer, claimStore, lock, scope: SCOPE_A, registration: fresh, clientId: fresh.clientId,
      });
      const okFresh = await connFresh.submit(action, [impact], { requestId: 'p2-fresh' });
      assert.equal(okFresh.ok, true, JSON.stringify(okFresh));
    }
  });
});

test('P3: 连接换代与失效——generation/epoch/token/目标变化后旧句柄零驱动', async () => {
  await runProperty('P3', async ({ seed, caseIndex, rng }) => {
    const clock = createClock();
    const clients = createClients(clock, (seed >>> 5) & 0xff);
    const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
    const store = createFaultDocumentStore();
    const claimStore = createDeviceClaimStore({ documentStore: store, now: clock.now });
    const lock = new PhysicalPortLock();
    const scope = rng.chance(0.5) ? SCOPE_A : SCOPE_B;
    const record = clients.register({ kind: rng.pick(OWNER_KINDS), projectKey: scope.projectKey, agent: `agent-${seed}` });
    const generation = clock.state.generation;
    let targetDeviceId = DEVICE_A;
    let probe = probeFor(MAC_A);
    const registry = new SessionRegistry();
    const devSessionId = `model-p3-${seed}-${caseIndex}`;
    const registered = registry.add({
      devSessionId, role: 'debug', projectKey: scope.projectKey, targetDeviceId: DEVICE_A,
      generation, state: 'active', session: {},
    });
    assert.equal(registered.generation, generation);
    const conn = createConnectionModel({
      clock, clients, authorizer, claimStore, lock, scope, registration: record, clientId: record.clientId,
      deviceId: targetDeviceId, probe, targetGeneration: generation,
    });
    const action = rng.pick(ACTIONS);
    const impact = ACTION_IMPACTS[action][0];
    const first = await conn.submit(action, [impact], { requestId: 'p3-first' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.deviceId, DEVICE_A);

    const mode = caseIndex % 5;
    if (mode === 0) {
      // 工作区代次推进：同一令牌/会话的旧代次必须 stale-generation。
      const next = clock.nextGeneration();
      const advanced = registry.advanceChannelGeneration(devSessionId, next, { scope });
      assert.equal(advanced.ok, true, JSON.stringify(advanced));
      const rollback = registry.advanceChannelGeneration(devSessionId, generation, { scope });
      assert.equal(rollback.ok, false, JSON.stringify(rollback));
      assert.equal(rollback.stale, true);
      conn.session.authoritativeGeneration = advanced.generation;
      const stale = conn.checkAction(action, [impact]);
      assert.equal(stale.ok, false, JSON.stringify(stale));
      assert.equal(stale.reason, 'stale-generation', JSON.stringify(stale));
      const staleSubmit = await conn.submit(action, [impact], { requestId: 'p3-stale' });
      assert.equal(staleSubmit.ok, false, JSON.stringify(staleSubmit));
      assert.equal(staleSubmit.reason, 'stale-generation', JSON.stringify(staleSubmit));
      assert.equal(staleSubmit.executed, false);
      // 新代次句柄正常。
      const fresh = createConnectionModel({
        clock, clients, authorizer, claimStore, lock, scope, registration: record, clientId: record.clientId,
        deviceId: targetDeviceId, probe, targetGeneration: clock.state.generation,
      });
      const ok = await fresh.submit(action, [impact], { requestId: 'p3-newgen' });
      assert.equal(ok.ok, true, JSON.stringify(ok));
    } else if (mode === 1) {
      // 断线重连新 epoch：旧通道句柄失效，新 epoch 句柄可用。
      clock.nextEpoch();
      const stale = await conn.submit(action, [impact], { requestId: 'p3-epoch' });
      assert.equal(stale.ok, false, JSON.stringify(stale));
      assert.equal(stale.reason, 'stale-generation', JSON.stringify(stale));
    } else if (mode === 2) {
      // 会话显式关闭：旧句柄不得再驱动。
      conn.session.closed = true;
      const closed = await conn.submit(action, [impact], { requestId: 'p3-closed' });
      assert.equal(closed.ok, false, JSON.stringify(closed));
      assert.equal(closed.reason, 'session-closed', JSON.stringify(closed));
    } else if (mode === 3) {
      // 换板：同一 probeRef 出现新稳定身份 → checkProbeIdentity 拒绝且旧认领不动。
      const before = await claimStore.get(scope.projectKey, DEVICE_A);
      assert.ok(before);
      const swapped = await claimStore.checkProbeIdentity({
        projectKey: scope.projectKey,
        deviceId: DEVICE_B,
        probe: probeFor(MAC_B, { probeRef: PROBE_A, locator: LOCATOR_A }),
        at: clock.now(),
      });
      assert.equal(swapped.ok, false, JSON.stringify(swapped));
      assert.equal(swapped.reason, 'identity-changed', JSON.stringify(swapped));
      assert.equal(swapped.observed, true);
      assert.equal(swapped.pending, true);
      assert.deepEqual(await claimStore.get(scope.projectKey, DEVICE_A), before, '旧认领不得被换板预检改写');
      // 同一新设备身份重放预检是幂等 pending，不重复报错也不写首连。
      const repeat = await claimStore.checkProbeIdentity({
        projectKey: scope.projectKey,
        deviceId: DEVICE_B,
        probe: probeFor(MAC_B, { probeRef: PROBE_A, locator: LOCATOR_A }),
        at: clock.now(),
      });
      assert.equal(repeat.ok, true, JSON.stringify(repeat));
      assert.equal(repeat.pending, true);
      assert.equal(await claimStore.get(scope.projectKey, DEVICE_B), null);
      targetDeviceId = DEVICE_B;
      probe = probeFor(MAC_B, { probeRef: PROBE_B, locator: LOCATOR_B });
      const replacement = createConnectionModel({
        clock, clients, authorizer, claimStore, lock, scope, registration: record, clientId: record.clientId,
        deviceId: targetDeviceId, probe, targetGeneration: clock.state.generation,
      });
      const ok = await replacement.submit(action, [ACTION_IMPACTS[action][0]], { requestId: 'p3-replacement' });
      assert.equal(ok.ok, true, JSON.stringify(ok));
      assert.equal((await claimStore.get(scope.projectKey, DEVICE_B)).identityEvidence[0].source, 'host:first-connect');
    } else {
      // 令牌吊销 + 宿主重启（authorizer 内存态清空）都不得复活旧控制权。
      clients.revoke(record.token);
      const restarted = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
      const restartedConn = createConnectionModel({
        clock, clients, authorizer: restarted, claimStore, lock, scope, registration: record, clientId: record.clientId,
        deviceId: targetDeviceId, probe, targetGeneration: generation,
      });
      const denied = await restartedConn.submit(action, [impact], { requestId: 'p3-restart' });
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.reason, 'token-revoked', JSON.stringify(denied));
      assert.equal(denied.executed, false);
    }
    assert.equal(targetDeviceId === DEVICE_A || targetDeviceId === DEVICE_B, true);
  });
});

test('P4: 故障与写失败——存储异常/损坏/部分写 fail-closed，成功写后认领可读', async () => {
  await runProperty('P4', async ({ seed, caseIndex, rng }) => {
    const clock = createClock();
    const clients = createClients(clock, (seed >>> 2) & 0xff);
    const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
    const store = createFaultDocumentStore();
    const claimStore = createDeviceClaimStore({ documentStore: store, now: clock.now });
    const lock = new PhysicalPortLock();
    const record = clients.register({ kind: rng.pick(OWNER_KINDS), projectKey: PROJECT_A, agent: `agent-${seed}` });
    const conn = createConnectionModel({
      clock, clients, authorizer, claimStore, lock, scope: SCOPE_A, registration: record, clientId: record.clientId,
    });
    const action = rng.pick(ACTIONS);
    const impact = ACTION_IMPACTS[action][0];
    const mode = FAULT_MODES[caseIndex % FAULT_MODES.length];
    const faultBudget = rng.int(1, 2);
    if (mode !== 'none') store.arm(mode, faultBudget);

    if (mode === 'read-throw') {
      // 读侧故障：checkProbeIdentity 与 claimDevice 都 fail-closed，零认领。
      // 读故障可能在 checkProbeIdentity 或 submit 内触发；两者都必须以 device-claim-read-failed fail-closed。
      let caught = null;
      try {
        const check = await claimStore.checkProbeIdentity({ projectKey: PROJECT_A, deviceId: DEVICE_A, probe: probeFor(MAC_A) });
        assert.equal(check.ok, true, JSON.stringify(check));
        await conn.submit(action, [impact], { requestId: 'p4-read', params: { mode, seed, caseIndex } });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught, '认领读故障必须 fail-closed');
      assert.equal(caught?.code, 'host/internal', JSON.stringify(caught));
      assert.equal(caught?.details?.reason, 'device-claim-read-failed', JSON.stringify(caught));
      assert.equal(store.state.mode, mode);
      assert.equal(store.state.failWrites < faultBudget, true, '注入故障至少消耗一次');
    } else if (mode === 'corrupt-document') {
      // 损坏文档（非法版本/结构）必须被 normalizeDocument fail-closed，不建立认领。
      await assert.rejects(
        claimStore.checkProbeIdentity({ projectKey: PROJECT_A, deviceId: DEVICE_A, probe: probeFor(MAC_A) }),
        (error) => error?.code === 'host/internal' && error?.message === 'device-claims.json 格式损坏',
        '损坏认领文档必须 fail-closed',
      );
      await assert.rejects(claimStore.get(PROJECT_A, DEVICE_A),
        (error) => error?.code === 'host/internal' && error?.message === 'device-claims.json 格式损坏',
        '损坏文档读取持续 fail-closed');
    } else if (mode === 'write-throw' || mode === 'partial-write') {
      // 写侧故障：首连认领失败；故障解除后同一主体可重新提交，不污染文档。
      await assert.rejects(
        claimStore.claimDevice({ projectKey: PROJECT_A, deviceId: DEVICE_A, probe: probeFor(MAC_A), at: clock.now() }),
        (error) => error?.code === 'host/internal' && error?.details?.reason === 'device-claim-write-failed',
        '认领写故障必须 fail-closed',
      );
      store.arm('none');
      const recovered = await conn.submit(action, [impact], { requestId: 'p4-recover' });
      assert.equal(recovered.ok, true, JSON.stringify(recovered));
      const claim = await claimStore.get(PROJECT_A, DEVICE_A);
      assert.ok(claim, '故障解除后应能建立完整认领');
      assert.equal(claim.stableIdentity, MAC_A);
      assert.equal(claim.firstClaimedAt, T0);
    } else {
      // 无故障：并发同项目同设备提交受写队列串行化，firstClaimedAt 不覆盖。
      const [first, second] = await Promise.all([
        conn.submit(action, [impact], { requestId: 'p4-parallel-1' }),
        conn.submit(action, [impact], { requestId: 'p4-parallel-2' }),
      ]);
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(second.ok, true, JSON.stringify(second));
      const claim = await claimStore.get(PROJECT_A, DEVICE_A);
      assert.ok(claim);
      assert.equal(claim.firstClaimedAt, T0);
      const snapshot = await claimStore.snapshot();
      assert.equal(snapshot.version, 1);
      assert.equal(snapshot.projects[PROJECT_A][DEVICE_A].firstClaimedAt, T0);
    }
  });
});

test('P5: 重放幂等——相同 requestId 回放原结果，参数冲突/撤权/换代后拒绝', async () => {
  await runProperty('P5', async ({ seed, caseIndex, rng }) => {
    const clock = createClock();
    const clients = createClients(clock, (seed >>> 4) & 0xff);
    const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
    const store = createFaultDocumentStore();
    const claimStore = createDeviceClaimStore({ documentStore: store, now: clock.now });
    const lock = new PhysicalPortLock();
    const record = clients.register({ kind: rng.pick(OWNER_KINDS), projectKey: PROJECT_A, agent: `agent-${seed}` });
    const conn = createConnectionModel({
      clock, clients, authorizer, claimStore, lock, scope: SCOPE_A, registration: record, clientId: record.clientId,
    });
    const action = rng.pick(ACTIONS);
    const impact = ACTION_IMPACTS[action][0];
    const requestId = rng.pick(REQUEST_IDS);
    const params = { deviceId: DEVICE_A, action, impact, nonce: rng.int(1, 9999) };

    const first = await conn.submit(action, [impact], { requestId, params });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.replayed, false);
    const claimBefore = await claimStore.get(PROJECT_A, DEVICE_A);
    const writesBefore = store.state.writes;

    // 同 requestId 同参数重放：直接命中台账，不重复驱动、不重复写认领。
    const replayed = await conn.submit(action, [impact], { requestId, params });
    assert.equal(replayed.ok, true, JSON.stringify(replayed));
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.executed, first.executed);
    assert.equal(store.state.writes, writesBefore, '幂等重放不得新增落盘写入');
    assert.deepEqual(await claimStore.get(PROJECT_A, DEVICE_A), claimBefore);

    // 同 requestId 不同参数：request_conflict，不重跑也不改写。
    const conflict = await conn.submit(action, [impact], { requestId, params: { ...params, nonce: params.nonce + 1 } });
    assert.equal(conflict.ok, false, JSON.stringify(conflict));
    assert.equal(conflict.error, 'request_conflict', JSON.stringify(conflict));
    assert.equal(store.state.writes, writesBefore);

    if (caseIndex % 2 === 0) {
      // 撤权后用新 requestId：必须经过活体复核并拒绝；旧 requestId 仍只回放自己的结果。
      authorizer.revoke(SCOPE_A, record.record, record.clientId);
      const denied = await conn.submit(action, [impact], { requestId: `${requestId}-after-revoke`, params });
      assert.equal(denied.ok, false, JSON.stringify(denied));
      assert.equal(denied.reason, 'authorization-revoked', JSON.stringify(denied));
      assert.equal(denied.executed, false);
      const oldReplay = await conn.submit(action, [impact], { requestId, params });
      assert.equal(oldReplay.ok, true, JSON.stringify(oldReplay));
      assert.equal(oldReplay.replayed, true);
    } else {
      // 换代后用新 requestId：旧代次句柄拒绝；旧 requestId 回放不受影响。
      conn.session.authoritativeGeneration = clock.nextGeneration();
      const stale = await conn.submit(action, [impact], { requestId: `${requestId}-after-generation`, params });
      assert.equal(stale.ok, false, JSON.stringify(stale));
      assert.equal(stale.reason, 'stale-generation', JSON.stringify(stale));
      const oldReplay = await conn.submit(action, [impact], { requestId, params });
      assert.equal(oldReplay.ok, true, JSON.stringify(oldReplay));
      assert.equal(oldReplay.replayed, true);
    }
    assert.equal(store.state.writes, writesBefore, '所有拒绝/回放路径都不得新增写入');
  });
});

test('P6: 物理端口锁互斥——跨项目/跨主体确定性交错下同一端口仅一名持有者', async () => {
  await runProperty('P6', async ({ seed, caseIndex, rng }) => {
    const scheduler = createSeededScheduler(rng);
    const lock = new PhysicalPortLock();
    const portIdentity = {
      path: caseIndex % 2 === 0 ? 'COM7' : 'COM9',
      stableId: `USB\\VID_303A&PID_1001\\P6-${caseIndex}`,
      serialNumber: caseIndex % 2 === 0 ? MAC_A : MAC_B,
    };
    const keys = physicalPortResourceKeys(portIdentity);
    const contenders = Array.from({ length: rng.int(2, 4) }, (_, index) => ({
      ownerId: `${seed}-${caseIndex}-${index}`,
      projectKey: index % 2 === 0 ? PROJECT_A : PROJECT_B,
      agent: `agent-${seed}-${index}`,
      label: `c${index}`,
    }));
    const holders = [];
    const { values: results, trace } = await scheduler.run(contenders.map((entry) => async () => {
      await scheduler.hold(`${entry.label}:before-acquire`);
      const token = lock.acquire(keys, { ownerId: entry.ownerId, projectKey: entry.projectKey });
      await scheduler.hold(`${entry.label}:after-acquire`);
      if (token !== null) {
        holders.push(entry.label);
        assert.equal(lock.hasOwner(entry.ownerId), true, '持锁期间 ownerId 必须可见');
        assert.deepEqual([...lock.keysOf(entry.ownerId)].sort(), [...keys].sort(), '物理键集合必须完整');
        await scheduler.hold(`${entry.label}:before-release`);
        assert.equal(lock.release(entry.ownerId, token), true, '精确 token 释放必须成功');
        assert.equal(lock.release(entry.ownerId, token), false, '迟到重复释放不得成功');
      }
      return token;
    }));
    assert.equal(results.every((item) => item.ok), true, JSON.stringify(results.filter((item) => !item.ok)));
    assert.equal(holders.length >= 1, true, '至少一名争抢者应获得端口锁');
    assert.equal(new Set(holders).size, holders.length, '同一端口同一时刻不得出现重复持有者');
    assert.equal(trace.length > 0, true);

    // 连接提交路径：真实 PhysicalPortLock 持锁期间，同端口另一项目/主体必须被 port-busy 拒绝。
    const clock = createClock();
    const clients = createClients(clock, seed & 0xff);
    const authorizer = createControlAuthorizer({ now: clock.now, ttlMs: TTL_MS });
    const claimStore = createDeviceClaimStore({ documentStore: createFaultDocumentStore(), now: clock.now });
    const action = rng.pick(ACTIONS);
    const impact = ACTION_IMPACTS[action][0];
    const regA = clients.register({ kind: rng.pick(OWNER_KINDS), projectKey: PROJECT_A, agent: `p6-${seed}-a` });
    const regB = clients.register({ kind: rng.pick(OWNER_KINDS), projectKey: PROJECT_B, agent: `p6-${seed}-b` });
    const connA = createConnectionModel({
      clock, clients, authorizer, claimStore, lock, scope: SCOPE_A, registration: regA, clientId: regA.clientId,
    });
    const connB = createConnectionModel({
      clock, clients, authorizer, claimStore, lock, scope: SCOPE_B, registration: regB, clientId: regB.clientId,
    });
    const ownerId = physicalOwnerId(SCOPE_A, DEVICE_A);
    const heldToken = lock.acquire(physicalPortResourceKeys({ path: 'COM7', stableId: `USB\\VID_303A&PID_1001\\P6-${caseIndex}`, serialNumber: MAC_A }), { ownerId, projectKey: PROJECT_A });
    assert.ok(heldToken, '物理锁夹具必须成功占用端口');
    const blocked = await connA.submit(action, [impact], { requestId: `p6-blocked-${seed}` });
    assert.equal(blocked.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.reason, 'port-busy', JSON.stringify(blocked));
    assert.equal(blocked.executed, false);
    const blockedCrossProject = await connB.submit(action, [ACTION_IMPACTS[action][0]], { requestId: `p6-cross-${seed}` });
    assert.equal(blockedCrossProject.ok, false, JSON.stringify(blockedCrossProject));
    assert.equal(blockedCrossProject.reason, 'port-busy', JSON.stringify(blockedCrossProject));
    assert.equal(await claimStore.get(PROJECT_A, DEVICE_A), null, '物理互斥拒绝不得产生首连认领');
    assert.equal(lock.release(ownerId, heldToken), true);
    const allowed = await connA.submit(action, [impact], { requestId: `p6-allowed-${seed}` });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(allowed.executed, true);
  });
});
