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

import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { createSerialEventSource } from '../host/debug-event-source.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { resolveScope } from '../host/project-scope.js';
import { actionHarness } from './action-harness.mjs';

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
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const harness = actionHarness({ services: root, clients, now: () => clock.value });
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
  const approve = (grant, options = {}) => harness.callShell('debug.approval', {
    projectKey: options.projectKey ?? PROJECT_A,
    decision: 'approve',
    grant,
  });
  t.after(async () => {
    await root.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
  });
  return { workDir, home, clock, registry, root, harness, clients, tokenA, tokenB, callDebug, approve, adapterState };
}

const openParams = (grantRef, requestId = 'g4-open-1') => ({
  action: 'open',
  deviceRef: DEVICE,
  probeRef: PROBE_REF,
  profileRef: 'esp32s3',
  requestId,
  ...grantRef === undefined ? {} : { grantRef },
});

test('G4 debug 生产入口：授权拒绝早于适配器；grant 不扩大令牌作用域；过期拒绝；通道真实注册/投影/关闭摘除', async (t) => {
  const h = await createDebugHost(t);

  // 人类旁观不自动授权：项目令牌/非人类不能写审批台账。
  const nonHuman = await h.harness.callShell('debug.approval', {
    projectKey: PROJECT_A, decision: 'approve', grant: grantFor(),
  }, { token: h.tokenA });
  assert.equal(nonHuman.ok, false);
  assert.equal(nonHuman.error.code, 'host/unauthorized');
  assert.equal(existsSync(join(h.home, 'debug-approvals.json')), false, '非人类审批不得落盘授权');

  // 无审批 grant 的 open：在创建适配器/启动任何进程前拒绝。
  const noGrant = await h.callDebug('debug.session', openParams('g-open', 'g4-open-no-grant'));
  assert.equal(noGrant.ok, false);
  assert.equal(noGrant.error.code, 'permission_denied');
  assert.equal(noGrant.error.details.reason, 'grant-not-found');
  assert.equal(h.adapterState.created, 0, '授权拒绝必须早于适配器创建');

  // grant 绑定设备/动作/影响/有效期；任一不匹配均拒绝。
  assert.equal((await h.approve(grantFor({ id: 'g-other-device', deviceId: 'esp32s3:11:22:33:44:55:66' }))).ok, true);
  const wrongDevice = await h.callDebug('debug.session', openParams('g-other-device', 'g4-open-wrong-device'));
  assert.equal(wrongDevice.error.details.reason, 'grant-device-mismatch');
  assert.equal(h.adapterState.created, 0);

  assert.equal((await h.approve(grantFor({ id: 'g-action', actions: ['inspect'] }))).ok, true);
  const wrongAction = await h.callDebug('debug.session', openParams('g-action', 'g4-open-wrong-action'));
  assert.equal(wrongAction.error.details.reason, 'grant-action-mismatch');

  assert.equal((await h.approve(grantFor({ id: 'g-impact', actions: ['connect'], impact: ['read'] }))).ok, true);
  const wrongImpact = await h.callDebug('debug.session', openParams('g-impact', 'g4-open-wrong-impact'));
  assert.equal(wrongImpact.error.details.reason, 'grant-impact-mismatch');
  assert.equal(h.adapterState.created, 0);

  assert.equal((await h.approve(grantFor({ id: 'g-open' }))).ok, true);

  // grant 不能扩大令牌作用域：项目 B 令牌 + 项目 A 的 grant（即使 device 相同）拒绝。
  const projectBWithGrantA = await h.callDebug('debug.session', openParams('g-open', 'g4-open-project-b'), {
    projectKey: PROJECT_B, token: h.tokenB,
  });
  assert.equal(projectBWithGrantA.ok, false);
  assert.equal(projectBWithGrantA.error.code, 'permission_denied');
  assert.equal(projectBWithGrantA.error.details.reason, 'grant-project-mismatch');
  assert.equal(h.adapterState.created, 0);

  // 令牌与 projectKey 提示不一致也拒绝。
  const tokenBHintA = await h.callDebug('debug.session', openParams('g-open', 'g4-open-token-b'), {
    projectKey: PROJECT_A, token: h.tokenB,
  });
  assert.equal(tokenBHintA.error.code, 'session/scope-required');
  assert.equal(h.adapterState.created, 0);

  // 授权过期：时钟推进超过 expiresAt 后拒绝。
  h.clock.value = T0 + 120_000;
  const expired = await h.callDebug('debug.session', openParams('g-open', 'g4-open-expired'));
  assert.equal(expired.error.details.reason, 'grant-expired');
  assert.equal(h.adapterState.created, 0);
  h.clock.value = T0;

  // 有效授权 → 适配器启动，会话登记进共享 SessionRegistry/DevSession 与只读投影。
  const opened = await h.callDebug('debug.session', openParams('g-open', 'g4-open-ok'), { operationId: 'op-g4-debug-open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(h.adapterState.created, 1);
  const session = opened.value.session;
  assert.equal(session.devSessionId, session.sessionId);
  assert.equal(session.channelId, `${session.sessionId}:debug`);
  assert.equal(typeof session.generation, 'number');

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

  // Operation 投影：debug 动作也带唯一 operationId/授权范围/影响/取消策略/阶段。
  const openOp = h.harness.dispatcher.operationOf('op-g4-debug-open');
  assert.equal(openOp.operationId, 'op-g4-debug-open');
  assert.equal(openOp.projectKey, PROJECT_A);
  assert.equal(openOp.devSessionId, session.devSessionId);
  assert.equal(openOp.channelId, session.channelId);
  assert.equal(openOp.generation, session.generation);
  assert.equal(openOp.actor, 'agent');
  assert.equal(openOp.authorization.grantId, 'g-open');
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

  // close 成功：共享注册表/DevSessionIndex/投影同步摘除。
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
  assert.equal((await h.approve(grantFor({ id: 'g-lock' }))).ok, true);
  const opened = await h.callDebug('debug.session', openParams('g-lock', 'g4-lock-open'));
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
  assert.equal((await h.approve(grantFor({ id: 'g-target' }))).ok, true);
  const opened = await h.callDebug('debug.session', openParams('g-target', 'g4-target-open'));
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
  const harness = actionHarness({ services: root, clients, now: () => clock.value });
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
    assert.equal(result.error.code, 'session/scope-required');
    assert.equal(result.error.details.reason, reason);
    assert.equal(typeof result.operationId, 'string', '拒绝结果也带唯一 operationId');
  };

  // ① 缺 grantRef（显式危险动作）
  const missing = await h.flash(base, { operationId: 'op-g4-missing' });
  assertDenied(missing, 'grant-missing');
  assert.equal(h.calls.length, 0, '缺授权不得进入工具执行');

  // ② grantRef 不在授权源
  h.setGrants([validGrant({ deviceId: h.bindingA.targetDeviceId })]);
  const notFound = await h.flash({ ...base, grantRef: 'nope' });
  assertDenied(notFound, 'grant-not-found');

  // ③ 过期
  h.setGrants([validGrant({ id: 'g-expired', deviceId: h.bindingA.targetDeviceId, expiresAt: T0 - 1 })]);
  const expired = await h.flash({ ...base, grantRef: 'g-expired' });
  assertDenied(expired, 'grant-expired');

  // ④ grant 不能扩大令牌作用域：项目 B 会话 + 项目 A 的 grant → project-mismatch；
  //    项目 A 令牌访问项目 B 会话 → 绑定不可见（binding-unavailable），绝不跨项目放行。
  h.setGrants([validGrant({ id: 'g-a', projectKey: PROJECT_A, deviceId: h.bindingA.targetDeviceId })]);
  const crossProject = await h.flash({ action: 'erase', devSessionId: h.sessionB, grantRef: 'g-a' }, {
    projectKey: PROJECT_B, token: h.tokenB,
  });
  assertDenied(crossProject, 'grant-project-mismatch');
  const crossBinding = await h.flash({ action: 'erase', devSessionId: h.sessionB, grantRef: 'g-a' });
  assertDenied(crossBinding, 'binding-unavailable');

  // ⑤ 错设备（同名项目、非该会话 targetDeviceId）
  h.setGrants([validGrant({ id: 'g-wrong-device', deviceId: 'serial-device:other-device' })]);
  const wrongDevice = await h.flash({ ...base, grantRef: 'g-wrong-device' });
  assertDenied(wrongDevice, 'grant-device-mismatch');

  // ⑥ 错动作
  h.setGrants([validGrant({ id: 'g-wrong-action', deviceId: h.bindingA.targetDeviceId, actions: ['flash'] })]);
  const wrongAction = await h.flash({ ...base, grantRef: 'g-wrong-action' });
  assertDenied(wrongAction, 'grant-action-mismatch');

  // ⑦ 错影响
  h.setGrants([validGrant({ id: 'g-wrong-impact', deviceId: h.bindingA.targetDeviceId, impact: ['read'] })]);
  const wrongImpact = await h.flash({ ...base, grantRef: 'g-wrong-impact' });
  assertDenied(wrongImpact, 'grant-impact-mismatch');

  // ⑧ resetAfter:"hard" 需要 write+reset 双影响：只有 write 的授权不得执行烧录
  h.setGrants([validGrant({ id: 'g-write-only', deviceId: h.bindingA.targetDeviceId, actions: ['flash'], impact: ['write'] })]);
  const resetNeed = await h.flash({
    action: 'flash', devSessionId: h.sessionA, firmwarePath: 'C:\\fw.bin', offset: '0x10000',
    resetAfter: 'hard', grantRef: 'g-write-only',
  });
  assertDenied(resetNeed, 'grant-impact-mismatch');

  // ⑨ 令牌双校验：root/global 令牌即使带有效 grant 也不能执行烧录（必须项目级令牌）。
  const rootTokenWithGrant = await h.harness.call('serial.flash', {
    projectKey: PROJECT_A, ...base, grantRef: 'g-a',
  }, { token: h.harness.clients.rootToken });
  assertDenied(rootTokenWithGrant, 'token-scope-required');

  assert.equal(h.calls.length, 0, '以上所有拒绝均不得调用烧录工具/启动进程');

  // 拒绝审计：HostAuditLog 落 blocked 行 + 白名单 grantResult/reason（不含宿主路径）。
  await h.root.audit.ensureWritable();
  const auditDoc = JSON.parse(readFileSync(join(h.dataDir, 'host-audit.json'), 'utf8'));
  const blocked = auditDoc.entries.filter((entry) => entry.action === 'serial.flash' && entry.outcome === 'blocked');
  assert.ok(blocked.length >= 8, `预期多次拒绝都有审计，实际 ${blocked.length}`);
  assert.ok(blocked.some((entry) => entry.details.grantResult === 'grant-missing' && entry.details.reason === 'flash-grant-missing'));
  assert.ok(blocked.every((entry) => entry.code === 'session/scope-required'));
  assert.ok(blocked.some((entry) => entry.details.grantId === 'g-expired' && entry.details.grantResult === 'grant-expired'));
  assert.equal(JSON.stringify(blocked).includes(h.workDir), false);

  // 拒绝操作的 Operation 投影仍完整且为 failed。
  const deniedOp = h.harness.dispatcher.operationOf('op-g4-missing');
  assert.equal(deniedOp.operationId, 'op-g4-missing');
  assert.equal(deniedOp.projectKey, PROJECT_A);
  assert.equal(deniedOp.devSessionId, h.sessionA);
  assert.equal(deniedOp.channelId, h.bindingA.channelId);
  assert.equal(deniedOp.generation, h.bindingA.generation);
  assert.equal(deniedOp.phase, 'failed');
  assert.equal(deniedOp.result.ok, false);
  assert.equal(deniedOp.result.code, 'session/scope-required');
  assert.equal(deniedOp.cancelPolicy.releaseLeaseOnCancel, false);
});

test('G4 flash Operation：成功授权写入授权字段/四轴/唯一 operationId；unknown 结果不自动重试且可投影', async (t) => {
  const h = await createFlashHost(t);
  h.setGrants([validGrant({ deviceId: h.bindingA.targetDeviceId })]);

  // 成功授权：操作层双重校验通过，grantRef/projectKey/scope/agent 不下传工具层。
  const ok = await h.flash({
    action: 'erase', devSessionId: h.sessionA, grantRef: 'g-flash-ok',
  }, { operationId: 'op-g4-ok' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.operationId, 'op-g4-ok');
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].params.grantRef, undefined, 'grantRef 只用于授权，不下传工具');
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
  assert.deepEqual(okOp.resources, [
    `dev-session:${h.sessionA}`,
    `channel:${h.bindingA.channelId}`,
    'action:serial.flash',
  ]);
  assert.equal(okOp.authorization.scope.level, 'project');
  assert.equal(okOp.authorization.scope.projectKey, PROJECT_A);
  assert.deepEqual(okOp.authorization.impact, ['write']);
  assert.equal(okOp.authorization.grantId, 'g-flash-ok');
  assert.equal(okOp.authorization.expiresAt, T0 + 60_000);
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

  // 调用方未给 operationId：Host 生成唯一 operationId，并可从 operationOf 查询最近投影。
  const generatedA = await h.flash({ action: 'erase', devSessionId: h.sessionA, grantRef: 'g-flash-ok' });
  const generatedB = await h.flash({ action: 'erase', devSessionId: h.sessionA, grantRef: 'g-flash-ok' });
  assert.equal(typeof generatedA.operationId, 'string');
  assert.equal(typeof generatedB.operationId, 'string');
  assert.notEqual(generatedA.operationId, generatedB.operationId);
  const generatedOp = h.harness.dispatcher.operationOf(generatedA.operationId);
  assert.equal(generatedOp.operationId, generatedA.operationId);
  assert.equal(generatedOp.phase, 'succeeded');
  assert.equal(h.harness.dispatcher.operationStats().retained, 1, '无量请求号的瞬时操作不计入重放保留');

  // unknown 结果：原样保留，不自动重试；同 operationId 重放同一结果，不重跑。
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
    action: 'flash', devSessionId: h.sessionA, firmwarePath: 'C:\\fw.bin', offset: '0x10000', grantRef: 'g-flash-ok',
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
    action: 'flash', devSessionId: h.sessionA, firmwarePath: 'C:\\fw.bin', offset: '0x10000', grantRef: 'g-flash-ok',
  }, { operationId: 'op-g4-unknown' });
  assert.deepEqual(replay, unknown);
  assert.equal(unknownCalls, 1, 'unknown 结果绝不自动重发');
});
