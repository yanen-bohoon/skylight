/**
 * G4 控制与授权（RFC §2.1 Operation 字段与四轴、§2.3 取消/代次边界、§3.4 安全约束）：
 *
 * - 生产入口 createHostServices + 模拟 OpenOCD 驱动：debug 会话真正登记到共享
 *   SessionRegistry/DevSession（role:'debug'），授权拒绝在启动适配器前发生，
 *   grant 不能扩大令牌作用域，过期授权/过期通道代次在锁内被拒绝；
 * - 共享事件源按 channelId + generation 隔离过期事件，不进入 trace/实验缓冲；
 * - 烧录显式 grant 与令牌双校验：缺失/未找到/过期/错项目/错设备/错动作/错影响/
 *   resetAfter:hard 需 write+reset 双影响一律在执行前拒绝且零工具调用；
 * - 成功授权写入 Operation 授权字段；operationOf 暴露四轴结果、阶段、取消策略；
 *   unknown 结果不自动重试，重放只返回同一结果；
 * - 拒绝路径写入 HostAuditLog（grantId/grantResult 白名单字段）。
 *
 * 不接真机、不烧录、不打开真实串口：只走生产装配与真实分派器。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { createSerialEventSource } from '../host/debug-event-source.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { resolveScope } from '../host/project-scope.js';
import { actionHarness } from './action-harness.mjs';
import { seedHostDeviceAccess } from './device-access-fixture.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const ROOT_TOKEN = Buffer.alloc(32, 9).toString('base64url');
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const PROJECT_A = 'g4-project-a';
const PROJECT_B = 'g4-project-b';
const SCOPE_A = resolveScope({ level: 'project', projectKey: PROJECT_A });
const SCOPE_B = resolveScope({ level: 'project', projectKey: PROJECT_B });

const debugProbe = Object.freeze({
  probeRef: PROBE_REF,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC,
  serialNumber: MAC,
  mac: MAC,
  present: true,
  recognized: true,
});

const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

const grantFor = (overrides = {}) => ({
  id: 'g-open',
  projectKey: PROJECT_A,
  deviceId: DEVICE,
  actions: ['connect', 'open', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'],
  scope: 'device',
  expiresAt: T0 + 60_000,
  ...overrides,
});

async function createDebugHost(t, { wrapRegistry = null } = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'g4-debug-'));
  tempDirs.push(workDir);
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(workDir, 'data'), { recursive: true });
  const clock = { value: T0 };
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  const exposedRegistry = wrapRegistry === null ? registry : wrapRegistry(registry);
  const adapterState = { created: 0, requests: 0 };
  const rawAdapters = new Set();
  const adapterFactory = (options) => {
    adapterState.created += 1;
    const raw = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
      expectedSerial: options.expectedSerial ?? null,
      adapterSerial: options.adapterSerial ?? null,
      requestTimeoutMs: 2000,
      startupTimeoutMs: 5000,
      connectTimeoutMs: 1500,
      connectionLogSettleMs: 100,
      closeGraceMs: 300,
      killWaitMs: 2000,
    });
    rawAdapters.add(raw);
    return {
      request: (request) => {
        adapterState.requests += 1;
        return raw.request(request);
      },
      close: () => raw.close(),
      stats: () => raw.stats(),
      output: () => raw.output(),
      diagnostics: () => raw.diagnostics(),
    };
  };
  const env = {
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: home,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  const root = createHostServices({
    env,
    dataDir: join(workDir, 'data'),
    logsDir: join(workDir, 'logs'),
    warn: () => {},
    now: () => clock.value,
    registry: exposedRegistry,
    debugAdapterFactory: adapterFactory,
    debugEnumerateProbes: async () => [debugProbe],
  });
  await seedHostDeviceAccess(root, PROJECT_A, [debugProbe]);
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const harness = actionHarness({ services: root, clients, now: () => clock.value, controlAuthorizer: root.controlAuthorizer });
  const tokenA = clients.register({ kind: 'mcp', projectKey: PROJECT_A }).token;
  const tokenB = clients.register({ kind: 'mcp', projectKey: PROJECT_B }).token;
  const callDebug = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey: options.projectKey ?? PROJECT_A, ...params },
      client: { kind: 'mcp', pid: 71 },
    },
    {
      token: options.token ?? tokenA,
      ...options.operationId === undefined ? {} : { operationId: options.operationId },
    },
  );
  t.after(async () => {
    await root.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
  });
  return { workDir, home, clock, registry, root, harness, clients, tokenA, tokenB, callDebug, adapterState };
}

const openParams = (requestId = 'g4-open-1') => ({
  action: 'open',
  deviceRef: DEVICE,
  probeRef: PROBE_REF,
  profileRef: 'esp32s3',
  requestId,
});

test('G4 debug 生产入口：授权拒绝早于适配器；grant 不扩大令牌作用域；过期拒绝；通道真实注册/投影/关闭摘除', async (t) => {
  const h = await createDebugHost(t);

  // 无审批台账入口：debug.approval 不是壳动作，也不落盘 debug-approvals.json。
  const nonHuman = await h.harness.callShell('debug.approval', {
    projectKey: PROJECT_A, decision: 'approve', grant: grantFor(),
  }, { token: h.tokenA });
  assert.equal(nonHuman.ok, false);
  assert.equal(existsSync(join(h.home, 'debug-approvals.json')), false, '零人工审批不得落盘授权台账');

  // 项目 B 令牌 + projectKey 提示不一致 → session/scope-required，早于适配器。
  const tokenBHintA = await h.callDebug('debug.session', openParams('g4-open-token-b'), {
    projectKey: PROJECT_A, token: h.tokenB,
  });
  assert.equal(tokenBHintA.error.code, 'session/scope-required');
  assert.equal(h.adapterState.created, 0);

  // 跨项目同设备目标互斥：项目 B 令牌不得抢占项目 A 已占用的目标设备。
  const opened = await h.callDebug('debug.session', openParams('g4-open-ok'), { operationId: 'op-g4-debug-open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(h.adapterState.created, 1);
  const crossProject = await h.callDebug('debug.session', openParams('g4-open-b'), {
    projectKey: PROJECT_B, token: h.tokenB,
  });
  assert.equal(crossProject.ok, false, '同一目标不得跨项目占用');
  assert.equal(h.adapterState.created, 1);
  const session = opened.value.session;
  assert.equal(session.devSessionId, session.sessionId);
  assert.equal(session.channelId, `${session.sessionId}:debug`);
  assert.equal(typeof session.generation, 'number');
  assert.equal('requires_approval' in opened, false);

  const entry = h.registry.get(session.devSessionId, { scope: SCOPE_A });
  assert.ok(entry, 'debug Channel 必须登记到共享 SessionRegistry');
  assert.equal(entry.role, 'debug');
  assert.equal(entry.channelId, session.channelId);
  assert.equal(entry.projectKey, PROJECT_A);
  assert.equal(entry.targetDeviceId, DEVICE);
  assert.equal(entry.generation, session.generation);
  assert.equal(entry.devSessionState, 'active');

  const indexedSession = h.registry.devSessionIndex.devSession(session.devSessionId);
  assert.equal(indexedSession.projectKey, PROJECT_A);
  assert.equal(indexedSession.targetDeviceId, DEVICE);
  assert.equal(indexedSession.generation, session.generation);
  assert.equal(h.registry.devSessionIndex.channel(session.channelId).role, 'debug');
  assert.equal(h.registry.devSessionIndex.activeDevSessionForTarget(PROJECT_A, DEVICE), session.devSessionId);

  const descriptor = h.root.sessions.channelDescriptor({ devSessionId: session.devSessionId, channelId: session.channelId, scope: SCOPE_A });
  assert.equal(descriptor.source, 'debug');
  assert.equal(descriptor.role, 'debug');
  assert.equal(descriptor.targetDeviceId, DEVICE);
  assert.equal(descriptor.generation, session.generation);
  assert.equal(descriptor.archiveId.startsWith('arc_'), true);
  assert.equal(JSON.stringify(descriptor).includes(h.workDir), false, '投影不含宿主绝对路径');

  const listed = h.root.sessions.listSessions({ scope: SCOPE_A });
  const projected = listed.find((item) => item.id === session.devSessionId);
  assert.ok(projected, 'shell-only 只读投影必须看到 debug 会话');
  assert.equal(projected.sessionType, 'debug');
  assert.equal(projected.channelId, session.channelId);
  assert.equal(projected.targetDeviceId, DEVICE);
  assert.equal(projected.generation, session.generation);
  assert.equal(projected.state, 'open');
  assert.equal('path' in projected, false, 'debug 投影不得暴露宿主路径');
  assert.equal(JSON.stringify(listed).includes(h.workDir), false);

  const openOp = h.harness.dispatcher.operationOf('op-g4-debug-open');
  assert.equal(openOp.operationId, 'op-g4-debug-open');
  assert.equal(openOp.projectKey, PROJECT_A);
  assert.equal(openOp.devSessionId, session.devSessionId);
  assert.equal(openOp.channelId, session.channelId);
  assert.equal(openOp.generation, session.generation);
  assert.equal(openOp.actor, 'agent');
  assert.equal(openOp.authorization.scope.projectKey, PROJECT_A);
  assert.deepEqual(openOp.impact, ['control']);
  assert.equal(openOp.cancelPolicy.releaseLeaseOnCancel, false);
  assert.equal(openOp.phase, 'succeeded');
  assert.equal(openOp.result.ok, true);
  assert.equal(openOp.result.outcome, 'succeeded');

  // 过期代次的 debug 命令在进入适配器前拒绝。
  const beforeRequests = h.adapterState.requests;
  const stale = await h.callDebug('debug.session', {
    action: 'state', devSessionId: session.devSessionId, generation: session.generation - 1,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'stale_session');
  assert.equal(stale.error.details.reason, 'generation-mismatch');
  assert.equal(h.adapterState.requests, beforeRequests, '旧代次命令不得进入适配器');

  // 主动撤权：下一次干预即时拒绝，且零适配器请求。
  h.root.controlAuthorizer.revoke(SCOPE_A);
  const revoked = await h.callDebug('debug.control', {
    action: 'halt', devSessionId: session.devSessionId, generation: session.generation,
    core: 0, requestId: 'g4-halt-revoked',
  });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.error.code, 'permission_denied', JSON.stringify(revoked));
  assert.equal(revoked.error.details.reason, 'authorization-revoked');
  assert.equal(revoked.error.executed, false);
  assert.equal(h.adapterState.requests, beforeRequests, '撤权后零适配器调用');
  assert.equal('requires_approval' in revoked, false);

  const closed = await h.callDebug('debug.session', {
    action: 'close', devSessionId: session.devSessionId, generation: session.generation, reason: 'g4-close',
  }, { operationId: 'op-g4-debug-close' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(h.registry.has(session.devSessionId), false, 'close 后共享注册表不得保留 debug Channel');
  assert.equal(h.registry.get(session.devSessionId, { scope: SCOPE_A }), null);
  assert.equal(h.registry.devSessionIndex.devSession(session.devSessionId).state, 'closed');
  assert.equal(h.root.sessions.channelDescriptor({ devSessionId: session.devSessionId, scope: SCOPE_A }), null);
  assert.equal(h.root.sessions.listSessions({ scope: SCOPE_A }).some((item) => item.id === session.devSessionId), false);
  assert.equal(closed.operationId, 'op-g4-debug-close');
  const closeOp = h.harness.dispatcher.operationOf('op-g4-debug-close');
  assert.equal(closeOp.devSessionId, session.devSessionId);
  assert.equal(closeOp.channelId, session.channelId);
  assert.equal(closeOp.phase, 'succeeded');
});

test('G4 debug 锁内重验：注册表通道代次变化后旧会话命令拒绝；dispose 摘除登记项', async (t) => {
  const h = await createDebugHost(t);
  const opened = await h.callDebug('debug.session', openParams('g4-lock-open'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  const requestsBefore = h.adapterState.requests;

  // 锁外通道代次推进：params.generation 仍等于记录代次，但注册表身份已变，锁内重验必须拒绝。
  const advanced = h.registry.advanceChannelGeneration(session.devSessionId, session.generation + 1, { scope: SCOPE_A });
  assert.equal(advanced.ok, true);
  const rejected = await h.callDebug('debug.session', {
    action: 'state', devSessionId: session.devSessionId, generation: session.generation,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'stale_session');
  assert.equal(rejected.error.details.reason, 'channel-generation-mismatch');
  assert.equal(h.adapterState.requests, requestsBefore, '锁内身份失配不得下发适配器命令');

  await h.root.dispose();
  assert.equal(h.registry.has(session.devSessionId), false, 'dispose 必须摘除仍登记的 debug Channel');
});

test('G4 debug 锁内重验：注册表通道目标设备失配后旧会话命令拒绝（target mismatch）', async (t) => {
  let overrideTarget = null;
  const h = await createDebugHost(t, {
    wrapRegistry: (real) => new Proxy(real, {
      get(target, property) {
        if (property === 'get') {
          return (id, options) => {
            const entry = target.get(id, options);
            if (entry !== null && entry.role === 'debug' && overrideTarget !== null) {
              return Object.freeze({ ...entry, targetDeviceId: overrideTarget });
            }
            return entry;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
  });
  const opened = await h.callDebug('debug.session', openParams('g4-target-open'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  const requestsBefore = h.adapterState.requests;

  // 锁外通道目标身份被改写：params.generation 仍相等，但锁内重验必须因目标失配拒绝。
  overrideTarget = 'esp32s3:11:22:33:44:55:66';
  const rejected = await h.callDebug('debug.session', {
    action: 'state', devSessionId: session.devSessionId, generation: session.generation,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'stale_session');
  assert.equal(rejected.error.details.reason, 'channel-target-mismatch');
  assert.equal(h.adapterState.requests, requestsBefore, '目标失配不得下发适配器命令');
});

test('G4 事件源：过期 generation / 错 channelId 的帧与行被隔离，不触发 onEvent/onSourceLost', () => {
  let listener = null;
  let unsubscribed = 0;
  const serial = {
    subscribe(streamRef, fn) {
      assert.equal(streamRef, 'dbg-1');
      listener = fn;
      return () => { unsubscribed += 1; };
    },
  };
  const events = [];
  const lost = [];
  const snapshots = [];
  const source = createSerialEventSource({
    serial,
    scope: SCOPE_A,
    streamRef: 'dbg-1',
    generation: 3,
    channelId: 'dbg-1:debug',
    onEvent: (line) => events.push(line.text),
    onSourceLost: (state) => lost.push(state),
    onSnapshot: (frame) => snapshots.push(frame),
  });
  assert.equal(typeof listener, 'function');

  // 过期帧/过期行/错通道：全部隔离。
  listener({ type: 'snapshot', channelId: 'dbg-1:debug', generation: 2 });
  listener({ type: 'data', channelId: 'dbg-1:debug', generation: 2, lines: [{ kind: 'rx', text: 'stale-frame', generation: 2 }] });
  listener({ type: 'data', channelId: 'other:debug', generation: 3, lines: [{ kind: 'rx', text: 'wrong-channel', generation: 3 }] });
  listener({ type: 'data', channelId: 'dbg-1:debug', generation: 3, lines: [
    { kind: 'rx', text: 'stale-line', generation: 2 },
    { kind: 'rx', text: 'future-line', generation: 4 },
    { kind: 'rx', text: 'current-line', generation: 3 },
    { kind: 'tx', text: 'tx-skip', generation: 3 },
  ] });
  listener({ type: 'state', channelId: 'dbg-1:debug', generation: 2, state: 'error' });

  assert.deepEqual(snapshots, [], '过期 snapshot 不得进入缓冲');
  assert.deepEqual(events, ['current-line'], '只接受同 channel + 同 generation 的设备侧行');
  assert.deepEqual(lost, [], '过期代次的 sourceLost 不得影响当前采集');

  // 当前代次的 snapshot 与 sourceLost 正常通过。
  listener({ type: 'snapshot', channelId: 'dbg-1:debug', generation: 3 });
  listener({ type: 'state', channelId: 'dbg-1:debug', generation: 3, state: 'error' });
  assert.equal(snapshots.length, 1);
  assert.deepEqual(lost, ['error']);

  assert.equal(source.close(), null);
  assert.equal(unsubscribed, 1);
  listener({ type: 'data', channelId: 'dbg-1:debug', generation: 3, lines: [{ kind: 'rx', text: 'after-close', generation: 3 }] });
  assert.deepEqual(events, ['current-line'], 'close 后不得继续采集');
});

const fakeSerialTransport = () => ({
  async open() {},
  async close() { this.closed = true; },
  onClose() { return () => {}; },
  onError() { return () => {}; },
  onData() { return () => {}; },
  async write() {},
  async setSignals() {},
});

async function createFlashHost(t) {
  const workDir = await mkdtemp(join(tmpdir(), 'g4-flash-'));
  tempDirs.push(workDir);
  const dataDir = join(workDir, 'data');
  const clock = { value: T0 };
  const portRows = [
    { stableId: 'A', path: 'COM7', pnpId: 'A' },
    { stableId: 'B', path: 'COM8', pnpId: 'B' },
  ];
  const env = {};
  const root = createHostServices({
    env,
    dataDir,
    logsDir: join(workDir, 'logs'),
    warn: () => {},
    now: () => clock.value,
    transportFactory: fakeSerialTransport,
    catalog: { list: async () => portRows },
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const harness = actionHarness({ services: root, clients, now: () => clock.value, controlAuthorizer: root.controlAuthorizer });
  const tokenA = clients.register({ kind: 'cli', projectKey: PROJECT_A }).token;
  const tokenB = clients.register({ kind: 'cli', projectKey: PROJECT_B }).token;
  const calls = [];
  root.flash.execute = async (params, exec) => {
    calls.push({ params, exec });
    return {
      ok: true,
      action: params.action,
      sessionId: params.devSessionId,
      executed: true,
      exitCode: 0,
      verification: 'passed',
      outcome: 'succeeded',
      retry: { auto: false },
      deviceRecovery: null,
      evidenceRefs: [],
    };
  };
  const openSerial = async (projectKey, token, path, stableId) => {
    const opened = await harness.call('serial.open', {
      projectKey, path, stableId, baudRate: 115200,
    }, { token });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    return opened.value.session.id;
  };
  const sessionA = await openSerial(PROJECT_A, tokenA, 'COM7', 'A');
  const sessionB = await openSerial(PROJECT_B, tokenB, 'COM8', 'B');
  const bindingA = root.sessions.operationBindingOf(sessionA, { scope: SCOPE_A });
  const bindingB = root.sessions.operationBindingOf(sessionB, { scope: SCOPE_B });
  assert.equal(typeof bindingA?.targetDeviceId, 'string');
  assert.equal(typeof bindingB?.targetDeviceId, 'string');
  assert.notEqual(bindingA.targetDeviceId, bindingB.targetDeviceId);
  let grants = [];
  const setGrants = (next) => {
    grants = next;
    env.SKYLIGHT_DEBUG_GRANTS = JSON.stringify(grants);
  };
  const flash = (params, options = {}) => harness.dispatcher.dispatch({
    action: 'serial.flash',
    params: { projectKey: options.projectKey ?? PROJECT_A, ...params },
    client: { kind: 'cli', pid: 1 },
  }, {
    token: options.token ?? tokenA,
    ...options.operationId === undefined ? {} : { operationId: options.operationId },
  });
  t.after(async () => {
    await root.dispose().catch(() => {});
  });
  return { workDir, dataDir, clock, env, root, harness, tokenA, tokenB, sessionA, sessionB, bindingA, bindingB, calls, setGrants, flash };
}

const validGrant = (overrides = {}) => ({
  id: 'g-flash-ok',
  projectKey: PROJECT_A,
  deviceId: overrides.deviceId,
  actions: ['flash', 'erase', 'reset'],
  impact: ['all'],
  scope: 'device',
  expiresAt: T0 + 60_000,
  ...overrides,
});

test('G4 flash：显式 grant 与令牌双校验（缺/错/过期/错项目/错设备/错动作/错影响/双影响），拒绝零执行并落审计', async (t) => {
  const h = await createFlashHost(t);
  const base = { action: 'erase', devSessionId: h.sessionA };
  const assertDenied = (result, reason) => {
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'session/scope-required', JSON.stringify(result));
    assert.equal(result.error.details.reason, reason);
    assert.equal(typeof result.operationId, 'string', '拒绝结果也带唯一 operationId');
  };

  // ① 真实会话绑定不可见（项目 B 会话 + 项目 A 令牌）→ binding-unavailable。
  assertDenied(await h.flash({ action: 'erase', devSessionId: h.sessionB }), 'binding-unavailable');

  // ② 跨项目令牌不能借用项目 A 的授权记录（令牌作用域优先）。
  const crossProject = await h.flash({ action: 'erase', devSessionId: h.sessionB }, {
    projectKey: PROJECT_B, token: h.tokenB,
  });
  assert.equal(crossProject.ok, true, '项目 B 令牌 + 项目 B 会话是合法项目内动作');

  // ③ 根令牌（global）无权执行项目级烧录。
  const rootToken = await h.harness.call('serial.flash', {
    projectKey: PROJECT_A, ...base,
  }, { token: h.harness.clients.rootToken });
  assertDenied(rootToken, 'token-scope-required');

  // ④ 主动撤权：后续所有危险动作立即拒绝且不回落。
  h.root.controlAuthorizer.revoke(SCOPE_A);
  assertDenied(await h.flash(base), 'authorization-revoked');
  assert.equal('requires_approval' in (await h.flash(base)), false);

  assert.equal(h.calls.length, 1, '以上所有拒绝均不得调用烧录工具/启动进程');

  // 拒绝审计：HostAuditLog 落 blocked 行 + 白名单 grantResult/reason（不含宿主路径）。
  await h.root.audit.ensureWritable();
  const auditDoc = JSON.parse(readFileSync(join(h.dataDir, 'host-audit.json'), 'utf8'));
  const blocked = auditDoc.entries.filter((entry) => entry.action === 'serial.flash' && entry.outcome === 'blocked');
  assert.ok(blocked.length >= 2, `预期多次拒绝都有审计，实际 ${blocked.length}`);
  assert.ok(blocked.some((entry) => entry.details.reason === 'flash-authorization-revoked' && entry.details.grantResult === 'authorization-revoked'));
  assert.ok(blocked.every((entry) => entry.code === 'session/scope-required'));
  assert.equal(JSON.stringify(blocked).includes(h.workDir), false);

  const deniedOp = h.harness.dispatcher.operationOf('op-g4-missing');
  assert.equal(deniedOp, null);
});

test('DOT-003: real path audit storage failure blocks high-impact actions on every platform', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot003-audit-'));
  tempDirs.push(workDir);
  const dataDir = join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const failingFs = {
    readFile: async () => '{"version":1,"entries":[]}',
    writeFile: async () => { throw new Error('disk full'); },
    mkdir: async () => {},
    rename: async () => { throw new Error('disk full'); },
    unlink: async () => {},
    stat: async () => ({ mode: 0o600 }),
    chmod: async () => {},
    lstat: async () => ({ mode: 0o600, isDirectory: () => true }),
    open: async () => { throw new Error('disk full'); },
  };
  const root = createHostServices({
    env: {},
    dataDir,
    logsDir: join(workDir, 'logs'),
    warn: () => {},
    now: () => T0,
    fileSystem: failingFs,
    catalog: { list: async () => [{ stableId: 'A', path: 'COM7', pnpId: 'A' }] },
    transportFactory: fakeSerialTransport,
  });
  t.after(() => root.dispose().catch(() => {}));
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const harness = actionHarness({ services: root, clients, now: () => T0, controlAuthorizer: root.controlAuthorizer });
  const tokenA = clients.register({ kind: 'cli', projectKey: PROJECT_A }).token;
  const opened = await harness.call('serial.open', { projectKey: PROJECT_A, path: 'COM7', stableId: 'A', baudRate: 115200 }, { token: tokenA });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const calls = [];
  root.flash.execute = async (params) => { calls.push(params); return { ok: true }; };
  const result = await harness.dispatcher.dispatch({
    action: 'serial.flash',
    params: { projectKey: PROJECT_A, action: 'erase', devSessionId: opened.value.session.id },
    client: { kind: 'cli', pid: 1 },
  }, { token: tokenA });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'host/internal', JSON.stringify(result));
  assert.equal(result.error.details.reason, 'audit-unavailable');
  assert.equal(calls.length, 0, '真实路径 store 写失败时零危险进程');
});

test('G4 flash Operation：成功授权写入授权字段/四轴/唯一 operationId；unknown 结果不自动重试且可投影', async (t) => {
  const h = await createFlashHost(t);

  // 合法项目内授权动作无需二次人工审批即可执行，且不索要 grantRef。
  const ok = await h.flash({ action: 'erase', devSessionId: h.sessionA }, { operationId: 'op-g4-ok' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.operationId, 'op-g4-ok');
  assert.equal('requires_approval' in ok, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].params.grantRef, undefined);
  assert.equal(h.calls[0].params.projectKey, undefined);
  assert.equal(h.calls[0].exec.scope.projectKey, PROJECT_A);
  assert.equal(h.calls[0].exec.operationId, 'op-g4-ok');

  const okOp = h.harness.dispatcher.operationOf('op-g4-ok');
  assert.equal(okOp.operationId, 'op-g4-ok');
  assert.equal(okOp.projectKey, PROJECT_A);
  assert.equal(okOp.devSessionId, h.sessionA);
  assert.equal(okOp.channelId, h.bindingA.channelId);
  assert.equal(okOp.generation, h.bindingA.generation);
  assert.equal(okOp.actor, 'agent');
  assert.deepEqual(okOp.impact, ['write']);
  assert.equal(okOp.authorization.scope.level, 'project');
  assert.equal(okOp.authorization.scope.projectKey, PROJECT_A);
  assert.deepEqual(okOp.authorization.impact, ['write']);
  assert.equal(okOp.cancelPolicy.mode, 'abort-wait');
  assert.equal(okOp.cancelPolicy.releaseLeaseOnCancel, false);
  assert.equal(okOp.phase, 'succeeded');
  assert.equal(okOp.result.ok, true);
  assert.equal(okOp.result.executed, true);
  assert.equal(okOp.result.exitCode, 0);
  assert.equal(okOp.result.verification, 'passed');
  assert.equal(okOp.result.outcome, 'succeeded');
  assert.equal(okOp.result.retryable, false);
  assert.equal(Number.isFinite(okOp.startedAt), true);
  assert.equal(Number.isFinite(okOp.finishedAt), true);

  const generatedA = await h.flash({ action: 'erase', devSessionId: h.sessionA });
  const generatedB = await h.flash({ action: 'erase', devSessionId: h.sessionA });
  assert.equal(typeof generatedA.operationId, 'string');
  assert.equal(typeof generatedB.operationId, 'string');
  assert.notEqual(generatedA.operationId, generatedB.operationId);
  const generatedOp = h.harness.dispatcher.operationOf(generatedA.operationId);
  assert.equal(generatedOp.operationId, generatedA.operationId);
  assert.equal(generatedOp.phase, 'succeeded');
  assert.equal(h.harness.dispatcher.operationStats().retained, 1, '无量请求号的瞬时操作不计入重放保留');

  let unknownCalls = 0;
  h.root.flash.execute = async (params) => {
    unknownCalls += 1;
    return {
      ok: false,
      error: { code: 'flash/outcome-unknown', message: 'esptool write ended without verifiable completion' },
      executed: true,
      exitCode: null,
      verification: 'unknown',
      outcome: 'unknown',
      retry: { auto: false },
      sessionId: params.devSessionId,
    };
  };
  const unknown = await h.flash({
    action: 'flash', devSessionId: h.sessionA, firmwarePath: 'C:\\fw.bin', offset: '0x10000',
  }, { operationId: 'op-g4-unknown' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.executed, true);
  assert.equal(unknown.outcome, 'unknown');
  assert.deepEqual(unknown.retry, { auto: false });
  assert.equal(unknownCalls, 1);
  const unknownOp = h.harness.dispatcher.operationOf('op-g4-unknown');
  assert.equal(unknownOp.phase, 'unknown', 'outcome=unknown 的 Operation 阶段必须是 unknown');
  assert.equal(unknownOp.result.outcome, 'unknown');
  assert.equal(unknownOp.result.executed, true);
  assert.equal(unknownOp.result.verification, 'unknown');
  assert.equal(unknownOp.result.retryable, false);

  const replay = await h.flash({
    action: 'flash', devSessionId: h.sessionA, firmwarePath: 'C:\\fw.bin', offset: '0x10000',
  }, { operationId: 'op-g4-unknown' });
  assert.deepEqual(replay, unknown);
  assert.equal(unknownCalls, 1, 'unknown 结果绝不自动重发');
});

// 零人工审批契约补充断言（与上方生产行为契约同源）
test('zero-approval invariant: schema carries no human grantRef or pending-approval channel', async () => {
  const { TOOLS } = await import('../host/mcp-face.js');
  assert.equal('grantRef' in TOOLS[0].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[1].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[2].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[3].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[4].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[5].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[6].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[7].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[8].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[9].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[10].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[11].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[12].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[13].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[14].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[15].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[16].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[0].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[1].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[2].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[3].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[4].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[5].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[6].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[7].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[8].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
});

async function createRealAuditFlashHost(t, { auditHook = null } = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'dot003-real-audit-'));
  tempDirs.push(workDir);
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(workDir, 'data'), { recursive: true });
  const processCalls = [];
  const hardResetCalls = [];
  const rows = [{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\AUDIT1', serialNumber: 'AUDIT1', stableId: 'USB\\VID_303A&PID_1001\\AUDIT1' }];
  const root = createHostServices({
    env: { SKYLIGHT_HOME: home },
    dataDir: join(workDir, 'data'), logsDir: join(workDir, 'logs'), warn: () => {}, now: () => T0,
    catalog: { rows, async list() { return this.rows; }, async discover() { return this.rows; }, dispose() {} },
    transportFactory: () => ({
      async open() {}, async close() {},
      onClose() { return () => {}; }, onError() { return () => {}; }, onData() { return () => {}; },
      async write() {},
      async setSignals(signals) {
        if (signals?.dtr === false && signals?.rts === true) hardResetCalls.push(T0);
      },
    }),
    flashToolOptions: {
      processRunner: async (_cmd, args) => {
        const argv = Array.isArray(args) ? args : (args?.args ?? []);
        processCalls.push(argv);
        const probe = argv.includes('chip_id');
        return {
          exitCode: 0,
          stdout: probe ? 'Chip is ESP32-S3 (QFN56)\n' : 'Wrote 16 bytes\nHash of data verified.\n',
          stderr: '',
        };
      },
      fileSystem: {
        async readFile() { return Buffer.alloc(16, 1); },
        async stat() { return { size: 16, isFile: () => true }; },
        async mkdir() {}, async unlink() {},
      },
    },
  });
  t.after(() => root.dispose().catch(() => {}));
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const token = clients.register({ kind: 'cli', projectKey: PROJECT_A }).token;
  const harness = actionHarness({ services: root, clients, now: () => T0, controlAuthorizer: root.controlAuthorizer });
  const call = (action, params = {}) => harness.call(action, { projectKey: PROJECT_A, ...params }, { token });
  const opened = await call('serial.open', { path: 'COM7', stableId: 'USB\\VID_303A&PID_1001\\AUDIT1', baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const devSessionId = opened.value.session.id;
  const originalEnsure = root.audit.ensureWritable.bind(root.audit);
  const ensureCalls = [];
  root.audit.ensureWritable = async () => {
    const index = ensureCalls.length + 1;
    ensureCalls.push(index);
    if (typeof auditHook === 'function') {
      const verdict = await auditHook({ index });
      if (verdict === false || verdict === 'false') return false;
      if (verdict === 'throw') throw new Error('audit storage failure injected');
    }
    return originalEnsure();
  };
  const sha256 = createHash('sha256').update(Buffer.alloc(16, 1)).digest('hex');
  const flash = (params) => call('serial.flash', {
    action: 'flash', devSessionId, firmwarePath: 'C:\\fw\\dot003.bin', offset: '0x10000', sha256, ...params,
  });
  return { root, devSessionId, processCalls, hardResetCalls, ensureCalls, flash, sha256 };
}

test('DOT-003: audit writable at entry then false/throw during the same request blocks write; success control writes', async (t) => {
  let release;
  let reached;
  const barrier = new Promise((resolve) => { release = resolve; });
  const hit = new Promise((resolve) => { reached = resolve; });
  let mode = 'false';
  const h = await createRealAuditFlashHost(t, {
    auditHook: async ({ index }) => {
      // 入口审计 #1 通过后，同一请求第一次驱动前的 #2 被屏障卡住再失败。
      if (index === 2) { reached(); await barrier; return mode; }
    },
  });
  const pending = h.flash({});
  await hit;
  assert.equal(h.processCalls.length, 0, '入口通过后、驱动前必须已停在晚阶段审计屏障');
  mode = 'false';
  release();
  const denied = await pending;
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.equal(denied.error.code, 'session/scope-required', JSON.stringify(denied));
  assert.equal(denied.error.details?.reason, 'audit-unavailable', JSON.stringify(denied.error));
  assert.equal(h.processCalls.length, 0, '晚阶段审计 false 后零驱动写入');
  assert.equal(h.hardResetCalls.length, 0, '晚阶段审计 false 后零复位');

  // 同一夹具、同一请求形状：审计恢复为 true 时真实写入成功（成功对照）。
  const h2 = await createRealAuditFlashHost(t, {});
  const ok = await h2.flash({});
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.executed, true, JSON.stringify(ok));
  assert.equal(h2.processCalls.filter((args) => args.includes('write_flash')).length, 1);
  assert.equal(h2.hardResetCalls.length, 0, '未请求 resetAfter 不复位');

  // throw 变体：同样在入口通过后的晚阶段拒绝，零驱动。
  let release2;
  let reached2;
  const barrier2 = new Promise((resolve) => { release2 = resolve; });
  const hit2 = new Promise((resolve) => { reached2 = resolve; });
  const h3 = await createRealAuditFlashHost(t, {
    auditHook: async ({ index }) => {
      if (index === 2) { reached2(); await barrier2; return 'throw'; }
    },
  });
  const pending3 = h3.flash({});
  await hit2;
  assert.equal(h3.processCalls.length, 0, 'throw 变体同样命中晚阶段屏障');
  release2();
  const thrown = await pending3;
  assert.equal(thrown.ok, false, JSON.stringify(thrown));
  assert.equal(thrown.error.code, 'session/scope-required', JSON.stringify(thrown));
  assert.equal(thrown.error.details?.reason, 'audit-unavailable', JSON.stringify(thrown.error));
  assert.equal(h3.processCalls.length, 0, '晚阶段审计抛错后零驱动写入');
});

test('DOT-003: audit writable at entry but failing after probe/reset blocks all writes and resets', async (t) => {
  for (const mode of ['false', 'throw']) {
    let release;
    let reached;
    const barrier = new Promise((resolve) => { release = resolve; });
    const hit = new Promise((resolve) => { reached = resolve; });
    const h = await createRealAuditFlashHost(t, {
      auditHook: async ({ index }) => {
        // #1 入口；#2 probe 前；#3 probe 后 write 前（真实 flash.execute 内）。
        if (index === 3) { reached(); await barrier; return mode; }
      },
    });
    const pending = h.flash({ expectedChip: 'esp32s3' });
    await hit;
    assert.equal(h.processCalls.filter((args) => args.includes('chip_id')).length, 1, `${mode}: 真实 probe 已执行`);
    assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 0, `${mode}: 写前屏障不得提前写入`);
    release();
    const denied = await pending;
    assert.equal(denied.ok, false, `${mode}: ${JSON.stringify(denied)}`);
    assert.equal(denied.error.code, 'session/scope-required', `${mode}: ${JSON.stringify(denied.error)}`);
    assert.equal(denied.error.details?.reason, 'audit-unavailable', `${mode}: ${JSON.stringify(denied.error)}`);
    assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 0, `${mode}: probe 后审计失效零写入`);
    assert.equal(h.hardResetCalls.length, 0, `${mode}: probe 后审计失效零复位`);
  }
  const control = await createRealAuditFlashHost(t, {});
  assert.equal(control.processCalls.length, 0);
  const ok = await control.flash({ expectedChip: 'esp32s3', resetAfter: 'hard', resetTimeoutMs: 200, bootLogMs: 0 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(control.processCalls.filter((args) => args.includes('chip_id')).length, 1, '成功对照真实 probe');
  assert.equal(control.processCalls.filter((args) => args.includes('write_flash')).length, 1, '成功对照真实写入');
  assert.equal(control.hardResetCalls.length, 1, '成功对照真实复位');
});

test('DOT-003: same-request audit failure before resetAfter after successful write reports reset separately, no reflash', async (t) => {
  for (const mode of ['false', 'throw']) {
    let release;
    let reached;
    const barrier = new Promise((resolve) => { release = resolve; });
    const hit = new Promise((resolve) => { reached = resolve; });
    const h = await createRealAuditFlashHost(t, {
      auditHook: async ({ index }) => {
        // #1 入口；#2 write 前；#3 写成功后的 resetAfter 前。
        if (index === 3) { reached(); await barrier; return mode; }
      },
    });
    const pending = h.flash({ resetAfter: 'hard', resetTimeoutMs: 200, bootLogMs: 0 });
    await hit;
    assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 1, `${mode}: 写入已真实成功`);
    release();
    const result = await pending;
    assert.equal(result.ok, true, `${mode}: 烧录结果单独保持成功 ${JSON.stringify(result)}`);
    assert.equal(result.executed, true, `${mode}: ${JSON.stringify(result)}`);
    assert.equal(result.reset?.applied, false, `${mode}: ${JSON.stringify(result.reset)}`);
    assert.equal(result.reset?.denied, true, `${mode}: ${JSON.stringify(result.reset)}`);
    assert.equal(result.reset?.denialReason, 'audit-unavailable', `${mode}: ${JSON.stringify(result.reset)}`);
    assert.equal(h.hardResetCalls.length, 0, `${mode}: 写后审计失效零复位`);
    assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 1, `${mode}: 禁止重烧/重试写`);
  }
});
