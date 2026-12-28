/**
 * PR-B：调试会话前端人工主动接管（`shell.debug.takeover`）。
 *
 * 覆盖：壳专用入口授权（root+shell only）、绑定 sessionId+generation、接管期间 Agent
 * 控制请求即时拒绝（busy + session-taken-over）而只读查询继续、人工暂停/恢复/交还、
 * 人工暂停后断开保持 manual_halt、代次变化/会话关闭后旧接管失效需重确认、离线/陈旧时
 * 暂停/恢复不可用、清理未确认如实返回 state_unknown、审计 actor=human。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { createDeviceService } from '../host/device-service.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { ClientRegistry } from '../host/client-registry.js';
import { HostEvents } from '../host/host-events.js';
import { HostAuditLog } from '../host/host-audit.js';
import { DRIVER_REGISTRY } from '../host/driver-catalog.js';
import { observeSessionsWithDebug } from '../host/session-observation.js';
import { PersistentSessionStore, persistentSessionFilePath } from '../host/persistent-session-store.js';
import { actionHarness, ROOT_TOKEN } from './action-harness.mjs';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const T0 = 1_760_000_000_000;
const PROJECT_A = 'takeover-project-a';
const PROJECT_B = 'takeover-project-b';
const MAC_A = 'CC:68:C7:8D:B4:0C';
const DEVICE_A = `esp32s3:${MAC_A}`;
const PROBE_A = `usb-jtag:${MAC_A}`;
const probeOf = (mac, probeRef) => ({
  probeRef,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${mac}`,
  serial: mac,
  serialNumber: mac,
  mac,
  present: true,
  recognized: true,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

class SerialPushTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
  }
  async open() { this.opened = true; }
  async close() { this.closed = true; this.closeListener?.(); }
  async write() { return { bytesWritten: 0 }; }
  async setSignals() {}
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
}

async function createTakeoverHost(t, {
  adapterMode = 'normal',
  settleFailMs = null,
  connectSettleMs = 100,
  withPersistent = false,
  removeFailOnceAddress = null,
  delayedHaltPc = null,
} = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'debug-takeover-'));
  tempDirs.push(workDir);
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const env = {
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: home,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  const clock = { value: T0 };
  const now = () => clock.value;
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  const sshFake = createFakeTerminalTransportFactory();
  let sshSeq = 0;
  const sessions = new SerialLogService({
    registry,
    now,
    createSession: (options) => new SerialSession({ ...options, transport: new SerialPushTransport() }),
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: sshFake.factory,
    }),
    sshIdFactory: () => `takeover-ssh-${++sshSeq}`,
  });
  const devices = createDeviceService({ now });
  const controlAuthorizer = createControlAuthorizer({ now });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN, now });
  const auditDocument = { version: 1, entries: [] };
  const audit = new HostAuditLog({
    documentStore: {
      read: async () => auditDocument,
      write: async (value) => {
        auditDocument.version = value.version;
        auditDocument.entries = value.entries;
      },
    },
    now,
  });
  const rawAdapters = new Set();
  const adapterFactory = (options) => {
    const expectedSerial = options?.expectedSerial ?? MAC_A;
    const raw = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: {
        ...process.env,
        ...env,
        FAKE_OPENOCD_MODE: adapterMode,
        FAKE_OPENOCD_MAC: expectedSerial,
        ...settleFailMs === null ? {} : { FAKE_SETTLE_FAIL_MS: String(settleFailMs) },
        ...removeFailOnceAddress === null ? {} : { FAKE_REMOVE_FAIL_ONCE_ADDRESS: String(removeFailOnceAddress) },
        ...delayedHaltPc === null ? {} : { FAKE_DELAYED_HALT_PC: String(delayedHaltPc) },
      },
      expectedSerial,
      adapterSerial: expectedSerial,
      requestTimeoutMs: 2000,
      startupTimeoutMs: 5000,
      connectTimeoutMs: 1500,
      connectionLogSettleMs: connectSettleMs,
      closeGraceMs: 300,
      killWaitMs: 2000,
    });
    rawAdapters.add(raw);
    return {
      request: (request) => raw.request(request),
      close: () => raw.close(),
      stats: () => raw.stats(),
      output: () => raw.output(),
      diagnostics: () => raw.diagnostics(),
    };
  };
  let debugTools = null;
  const snapshotOf = (scope) => {
    let listed = [];
    try { listed = sessions.listSessions({ scope }); } catch { listed = []; }
    const observed = observeSessionsWithDebug(listed, debugTools, scope);
    return {
      sessions: observed.sessions,
      ...observed.debugSessions === null ? {} : { debugSessions: observed.debugSessions },
      projectKey: scope.level === 'project' ? scope.projectKey : null,
    };
  };
  const events = new HostEvents({ now, snapshot: snapshotOf });
  sessions.setEvents(events);
  const persistentSessions = withPersistent
    ? new PersistentSessionStore({
      filePath: persistentSessionFilePath({ logsDir: join(workDir, 'logs') }),
      now,
    })
    : null;
  debugTools = createDebugToolService({
    enabled: true,
    devices,
    env,
    now,
    registry,
    clientRegistry: clients,
    controlAuthorizer,
    audit,
    events,
    persistentSessions,
    enumerateProbes: async () => [probeOf(MAC_A, PROBE_A)],
    adapterFactory,
    requestTimeoutMs: 2000,
    openTimeoutMs: 8000,
    closeTimeoutMs: 500,
  });
  const harness = actionHarness({
    services: { sessions, debugTools, devices, audit },
    clients,
    now,
    controlAuthorizer,
  });
  const tokenA = clients.register({ kind: 'mcp', projectKey: PROJECT_A, agent: 'agent-alpha' }).token;
  const tokenB = clients.register({ kind: 'mcp', projectKey: PROJECT_B, agent: 'agent-beta' }).token;
  const debug = (action, params = {}, token = tokenA) => harness.dispatcher.dispatchDebug(
    { action: 'debug.session', params: { projectKey: PROJECT_A, action, ...params }, client: { kind: 'mcp', pid: 1 } },
    { token },
  );
  const debugAction = (action, params = {}, token = tokenA) => harness.dispatcher.dispatchDebug(
    { action, params: { projectKey: PROJECT_A, ...params }, client: { kind: 'mcp', pid: 1 } },
    { token },
  );
  const takeover = (op, sessionId, generation, requestId, options = {}) => harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId,
  }, options);
  const observed = async (sessionId) => {
    const listed = await harness.call('sessions.list');
    return listed.value.debugSessions.find((entry) => entry.sessionId === sessionId) ?? null;
  };
  const auditEntries = async () => {
    await sleep(10);
    return auditDocument.entries.slice();
  };
  t.after(async () => {
    await debugTools.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
  });
  return {
    workDir, home, clock, events, sessions, debugTools, harness, clients, tokenA, tokenB, audit, persistentSessions,
    debug, debugAction, takeover, observed, auditEntries,
  };
}

async function openSession(h, requestId = 'takeover-open') {
  const opened = await h.debug('open', {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return opened.value.session;
}

test('PR-B 壳能力：shell.debug.takeover 仅 root+shell 可调用，绑定项目/会话/代次/requestId', async (t) => {
  const capability = DRIVER_REGISTRY.getCapability('shell.debug.takeover');
  assert.ok(capability !== null);
  assert.equal(capability.action, null);
  assert.deepEqual([...capability.entries], ['shell']);
  assert.deepEqual({ ...capability.requires }, { humanTerminalInput: true });

  const h = await createTakeoverHost(t);
  const session = await openSession(h);
  const base = {
    projectKey: PROJECT_A, op: 'acquire', sessionId: session.sessionId,
    generation: session.generation, requestId: 'auth-1',
  };
  // 项目令牌 / MCP 令牌 / root+cli 都不是人类壳身份：在处理器之前被统一拒绝。
  const projectToken = h.clients.register({ kind: 'cli', projectKey: PROJECT_A }).token;
  const mcpToken = h.clients.register({ kind: 'mcp', projectKey: PROJECT_A, agent: 'agent-x' }).token;
  for (const [label, options] of [
    ['project token', { token: projectToken }],
    ['mcp token', { token: mcpToken }],
    ['root cli', { client: { kind: 'cli' } }],
  ]) {
    const denied = await h.harness.callShell('shell.debug.takeover', base, options);
    assert.equal(denied.ok, false, label);
    assert.equal(denied.error.code, 'host/unauthorized', `${label}: ${JSON.stringify(denied)}`);
  }
  const unknownParam = await h.takeover('acquire', session.sessionId, session.generation, 'auth-unknown', {});
  const withExtra = await h.harness.callShell('shell.debug.takeover', {
    ...base, alive: true,
  });
  assert.equal(withExtra.ok, false, JSON.stringify(withExtra));
  assert.match(withExtra.error.message, /不支持的参数 alive/);
  assert.equal(unknownParam.ok, true, '默认 root+shell 可以进入处理器');

  const wrongProject = await h.harness.callShell('shell.debug.takeover', { ...base, projectKey: PROJECT_B, requestId: 'auth-2' });
  assert.equal(wrongProject.ok, false);
  assert.equal(wrongProject.error.code, 'permission_denied', '项目作用域不匹配时不触达其它项目会话');
  assert.equal(wrongProject.error.details.reason, 'session-project-mismatch');
  const wrongGeneration = await h.takeover('acquire', session.sessionId, session.generation + 1, 'auth-3');
  assert.equal(wrongGeneration.ok, false);
  assert.equal(wrongGeneration.error.code, 'stale_session');
  assert.equal(wrongGeneration.error.details.reason, 'takeover-stale');
  assert.equal((await h.observed(session.sessionId)).takeover.active, true, '错误代次不改变已确认接管');
});

test('PR-B 完整接管流：只读→接管→人工暂停/恢复→Agent 被拒只读继续→人工暂停后断开保持 manual_halt→旧接管失效', async (t) => {
  const h = await createTakeoverHost(t);
  const session = await openSession(h, 'flow-open');
  const { sessionId, generation } = session;

  const initial = await h.observed(sessionId);
  assert.equal(initial.takeover, null, '默认只读观测，无接管');
  // 假 OpenOCD 连接时把 CPU0 停在 halted（evidence haltedDuringConnect）；人工接管后可显式恢复。
  assert.equal(initial.cpu.state, 'halted');

  // 未接管时，人类壳入口也不能直接控制 CPU 或关闭会话。
  const haltBeforeTakeover = await h.takeover('halt', sessionId, generation, 'flow-halt-0');
  assert.equal(haltBeforeTakeover.ok, false);
  assert.equal(haltBeforeTakeover.error.code, 'permission_denied');
  assert.equal(haltBeforeTakeover.error.details.reason, 'takeover-required');
  const closeBeforeTakeover = await h.takeover('close', sessionId, generation, 'flow-close-0');
  assert.equal(closeBeforeTakeover.ok, false);
  assert.equal(closeBeforeTakeover.error.details.reason, 'takeover-required');

  // 显式接管：观测投影立刻带回 takeover（绑定 generation，owner/agent 保持原 Agent）。
  const acquired = await h.takeover('acquire', sessionId, generation, 'flow-takeover-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.equal(acquired.value.takeover.active, true);
  assert.equal(acquired.value.takeover.actor, 'human');
  assert.equal(acquired.value.takeover.kind, 'shell');
  assert.equal(acquired.value.takeover.generation, generation);
  const taken = await h.observed(sessionId);
  assert.equal(taken.takeover.active, true);
  assert.equal(taken.takeover.actor, 'human');
  assert.equal(taken.owner.actor, 'agent');
  assert.equal(taken.agent, 'agent-alpha');

  // 接管期间：Agent 的控制请求即时被拒（结构化 reason session-taken-over），只读查询继续。
  const agentHalt = await h.debugAction('debug.control', {
    action: 'halt', devSessionId: sessionId, generation, requestId: 'flow-agent-halt',
  });
  assert.equal(agentHalt.ok, false, JSON.stringify(agentHalt));
  assert.equal(agentHalt.error.code, 'busy');
  assert.equal(agentHalt.error.details.reason, 'session-taken-over');
  assert.equal(agentHalt.error.details.sessionId, sessionId);
  assert.equal(agentHalt.error.details.generation, generation);
  const agentClose = await h.debug('close', { devSessionId: sessionId, generation, reason: 'agent-close' });
  assert.equal(agentClose.ok, false, JSON.stringify(agentClose));
  assert.equal(agentClose.error.code, 'busy');
  assert.equal(agentClose.error.details.reason, 'session-taken-over');
  const agentCapture = await h.debugAction('debug.control', {
    action: 'capture', devSessionId: sessionId, generation, requestId: 'flow-agent-capture', include: ['cpu'],
  });
  assert.equal(agentCapture.error?.details?.reason, 'session-taken-over');
  const agentState = await h.debug('state', { devSessionId: sessionId, generation });
  assert.equal(agentState.ok, true, JSON.stringify(agentState));
  assert.equal(agentState.value.session?.takeover?.active, true);

  // 人工暂停：Host 确认后状态变为 halted；Agent 的 resume 仍被拒。
  const halted = await h.takeover('halt', sessionId, generation, 'flow-halt-1');
  assert.equal(halted.ok, true, JSON.stringify(halted));
  assert.equal(halted.value.after, 'halted');
  assert.equal(halted.value.observation.cpu.state, 'halted');
  assert.equal(halted.value.observation.takeover.active, true);
  const haltedObs = await h.observed(sessionId);
  assert.equal(haltedObs.cpu.halted, true);
  const agentResume = await h.debugAction('debug.control', {
    action: 'resume', devSessionId: sessionId, generation, requestId: 'flow-agent-resume',
  });
  assert.equal(agentResume.ok, false);
  assert.equal(agentResume.error.details.reason, 'session-taken-over');

  // 人工恢复运行：读回 running，接管保持。
  const resumed = await h.takeover('resume', sessionId, generation, 'flow-resume-1');
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.value.after, 'running');
  assert.equal(resumed.value.observation.cpu.state, 'running');
  assert.equal(resumed.value.observation.takeover.active, true);
  assert.equal((await h.observed(sessionId)).takeover.active, true);

  // 再次人工暂停后断开：保持 manual_halt（不自动 resume/reset）。
  const haltAgain = await h.takeover('halt', sessionId, generation, 'flow-halt-2');
  assert.equal(haltAgain.ok, true, JSON.stringify(haltAgain));
  const closed = await h.takeover('close', sessionId, generation, 'flow-close-1');
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.value.closed, true);
  assert.equal(closed.value.cleanup.manualPause, 'left_halted_manual');
  assert.equal(closed.value.finalCores[0].state, 'halted');
  assert.equal(await h.observed(sessionId), null, '关闭后从观测列表消失');
  const listed = await h.harness.call('sessions.list');
  assert.equal(listed.value.debugSessions.some((entry) => entry.sessionId === sessionId), false);
  assert.equal(listed.value.sessions.some((entry) => entry.id === sessionId), false);

  // 关闭后旧绑定不可用：必须重新打开并重新确认接管。
  const staleAfterClose = await h.takeover('halt', sessionId, generation, 'flow-stale-close');
  assert.equal(staleAfterClose.ok, false);
  assert.equal(staleAfterClose.error.code, 'stale_session');
  const reopened = await openSession(h, 'flow-reopen');
  assert.equal(reopened.generation > generation, true, '同一设备重新打开推进代次');
  const oldBinding = await h.takeover('acquire', reopened.sessionId, generation, 'flow-stale-gen');
  assert.equal(oldBinding.ok, false);
  assert.equal(oldBinding.error.code, 'stale_session');
  assert.equal(oldBinding.error.details.reason, 'takeover-stale');
  assert.equal((await h.observed(reopened.sessionId)).takeover, null, '新会话不继承旧接管');
  const reacquired = await h.takeover('acquire', reopened.sessionId, reopened.generation, 'flow-reacquire');
  assert.equal(reacquired.ok, true, JSON.stringify(reacquired));

  // 显式交还 Agent：只清控制权，不改变 CPU/会话；Agent 控制恢复可用。
  const released = await h.takeover('release', reopened.sessionId, reopened.generation, 'flow-release-1');
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.value.takeover, null);
  assert.equal((await h.observed(reopened.sessionId)).state, 'open');
  const agentHaltAfter = await h.debugAction('debug.control', {
    action: 'halt', devSessionId: reopened.sessionId, generation: reopened.generation, requestId: 'flow-agent-halt-2',
  });
  assert.equal(agentHaltAfter.ok, true, JSON.stringify(agentHaltAfter));
  const agentCloseAfter = await h.debug('close', {
    devSessionId: reopened.sessionId, generation: reopened.generation, reason: 'agent-close-after',
  });
  assert.equal(agentCloseAfter.ok, true, JSON.stringify(agentCloseAfter));

  // 审计：人工动作以 shell 身份落盘（HostAuditLog 归为 actor=human），Agent 拒绝也留痕。
  const entries = await h.auditEntries();
  const humanAudit = entries.filter((entry) => entry.action === 'debug.control' && entry.details?.reason === 'halt');
  assert.ok(humanAudit.some((entry) => entry.actor === 'human'), JSON.stringify(entries.slice(-12)));
  assert.ok(humanAudit.some((entry) => entry.clientKind === 'shell' && entry.outcome === 'succeeded'));
  assert.ok(entries.some((entry) => entry.action === 'debug.session' && entry.details?.reason === 'takeover-acquire' && entry.actor === 'human'));
  assert.ok(entries.some((entry) => entry.action === 'debug.control' && entry.outcome === 'blocked' && entry.code === 'busy' && entry.details?.reason === 'session-taken-over'));
});

test('PR-B 离线/清理失败：离线时暂停恢复不可用但可接管断开；清理未确认如实返回 state_unknown', async (t) => {
  // 离线：故障注入后链路离线、CPU 陈旧；人工暂停/恢复返回结构化拒绝，不能冒充成功。
  const offlineHost = await createTakeoverHost(t, { adapterMode: 'crash-during-settle', settleFailMs: 850 });
  const offlineSession = await openSession(offlineHost, 'offline-open');
  await sleep(1400);
  const offlineObs = await offlineHost.observed(offlineSession.sessionId);
  assert.equal(offlineObs.link.state, 'offline');
  assert.equal(offlineObs.stale, true);
  assert.equal(offlineObs.cpu.stale, true);
  const acquired = await offlineHost.takeover('acquire', offlineSession.sessionId, offlineSession.generation, 'offline-acquire');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const halted = await offlineHost.takeover('halt', offlineSession.sessionId, offlineSession.generation, 'offline-halt');
  assert.equal(halted.ok, false);
  assert.equal(halted.error.code, 'disconnected');
  assert.equal(halted.error.details.reason, 'link-offline');
  const resumed = await offlineHost.takeover('resume', offlineSession.sessionId, offlineSession.generation, 'offline-resume');
  assert.equal(resumed.ok, false);
  assert.equal(resumed.error.details.reason, 'link-offline');
  const closedOffline = await offlineHost.takeover('close', offlineSession.sessionId, offlineSession.generation, 'offline-close');
  assert.equal(closedOffline.ok, true, JSON.stringify(closedOffline));

  // 清理未确认：Agent 先设自有断点，人工接管后断开；移除核验失败 → state_unknown + 修复引用。
  const failureHost = await createTakeoverHost(t, { adapterMode: 'remove-fail' });
  const session = await openSession(failureHost, 'cleanup-open');
  const bp = await failureHost.debugAction('debug.control', {
    action: 'breakpoint_set', devSessionId: session.sessionId, generation: session.generation,
    requestId: 'cleanup-bp', address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(bp.ok, true, JSON.stringify(bp));
  const acquired2 = await failureHost.takeover('acquire', session.sessionId, session.generation, 'cleanup-acquire');
  assert.equal(acquired2.ok, true, JSON.stringify(acquired2));
  const failedClose = await failureHost.takeover('close', session.sessionId, session.generation, 'cleanup-close');
  assert.equal(failedClose.ok, false, JSON.stringify(failedClose));
  assert.equal(failedClose.error.code, 'state_unknown');
  assert.equal(failedClose.error.details.reason, 'debug-register-cleanup-failed');
  assert.equal(failedClose.finalStateUnknown, true);
  assert.equal(failedClose.repair.pendingBreakpoints.some((item) => item.handle === bp.value.handle), true);
  assert.equal(await failureHost.observed(session.sessionId), null, '清理失败会话已离开观测列表');
  const listed = await failureHost.harness.call('sessions.list');
  assert.equal(listed.value.debugSessions.some((entry) => entry.sessionId === session.sessionId), false);
});

test('PR-B 窗口重启幂等回归：复用旧 acquire requestId 只回旧成功但实际控制权仍在 Agent，新 requestId 才真正接管', async (t) => {
  const h = await createTakeoverHost(t);
  const session = await openSession(h, 'replay-open');
  const { sessionId, generation } = session;

  const first = await h.takeover('acquire', sessionId, generation, 'window-replay-acquire');
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal((await h.observed(sessionId)).takeover.actor, 'human');
  const released = await h.takeover('release', sessionId, generation, 'window-replay-release');
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal((await h.observed(sessionId)).takeover, null);

  // 旧窗口序号归零若复用首个 requestId，Host 幂等缓存会直接回旧成功；实际仍未接管。
  const staleReplay = await h.takeover('acquire', sessionId, generation, 'window-replay-acquire');
  assert.equal(staleReplay.ok, true, 'Host 幂等缓存应返回旧成功（复现跨窗口撞键风险）');
  assert.equal((await h.observed(sessionId)).takeover, null, '实际控制权仍在 Agent，接管未生效');
  const agentBefore = await h.debugAction('debug.control', {
    action: 'halt', devSessionId: sessionId, generation, requestId: 'window-replay-agent-before',
  });
  assert.equal(agentBefore.ok, true, '撞键后 Agent 仍可控制：证明旧 requestId 未恢复人工接管');

  // 跨窗口唯一的新 requestId 才会真正接管，并让 Agent 控制请求被结构化拒绝。
  const fresh = await h.takeover('acquire', sessionId, generation, 'window-replay-acquire-new-window');
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  const observed = await h.observed(sessionId);
  assert.equal(observed.takeover.active, true);
  assert.equal(observed.takeover.actor, 'human');
  assert.equal(observed.takeover.kind, 'shell');
  const agentAfter = await h.debugAction('debug.control', {
    action: 'resume', devSessionId: sessionId, generation, requestId: 'window-replay-agent-after',
  });
  assert.equal(agentAfter.ok, false);
  assert.equal(agentAfter.error.code, 'busy');
  assert.equal(agentAfter.error.details.reason, 'session-taken-over');
});

test('PR-B 持久记录：人工暂停/恢复的操作者记为 human/shell，不回退为开会话 Agent', async (t) => {
  const h = await createTakeoverHost(t, { withPersistent: true });
  const session = await openSession(h, 'persist-open');
  const { sessionId, generation } = session;

  const acquired = await h.takeover('acquire', sessionId, generation, 'persist-acquire');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const halted = await h.takeover('halt', sessionId, generation, 'persist-halt');
  assert.equal(halted.ok, true, JSON.stringify(halted));
  const resumed = await h.takeover('resume', sessionId, generation, 'persist-resume');
  assert.equal(resumed.ok, true, JSON.stringify(resumed));

  const summaries = h.persistentSessions.listSummaries();
  assert.equal(summaries.length, 1, JSON.stringify(summaries));
  assert.equal(summaries[0].projectKey, PROJECT_A);
  const operations = h.persistentSessions
    .listOperations(summaries[0].devSessionId, { limit: 50 }).operations;
  for (const kind of ['debug.control.halt', 'debug.control.resume']) {
    const matching = operations.filter((op) => op.kind === kind && op.state === 'succeeded');
    assert.ok(matching.length >= 1, `缺少 ${kind} 持久操作：${JSON.stringify(operations)}`);
    for (const op of matching) {
      assert.equal(op.actor, 'human', `${kind} actor 不得回退 Agent：${JSON.stringify(op)}`);
      assert.equal(op.actorKind, 'shell', `${kind} actorKind 应为 shell：${JSON.stringify(op)}`);
    }
  }
});

test('PR-1 item243：接管期临时断点/运行至断点/单步，交还清理临时断点并返回结构化交接摘要', async (t) => {
  const h = await createTakeoverHost(t, { adapterMode: 'bp-hit-delayed' });
  const session = await openSession(h, 'pr1-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1-${op}-${Math.random()}`, ...extra,
  });

  const acquired = await callTakeover('acquire', {
    requestId: 'pr1-acquire',
    handoffId: 'handoff-pr1-1',
    measurementPoint: 'PA1 / UART TX',
    measurementIntent: '抓一次按键触发后的 100ms 波形并测量低电平脉宽',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.equal(acquired.value.handoffId, 'handoff-pr1-1');
  assert.equal(acquired.value.measurementPoint, 'PA1 / UART TX');
  assert.equal(acquired.value.measurementIntent, '抓一次按键触发后的 100ms 波形并测量低电平脉宽');
  const acquiredObs = await h.observed(sessionId);
  assert.equal(acquiredObs.takeover.handoffId, 'handoff-pr1-1');
  assert.equal(acquiredObs.takeover.measurement.point, 'PA1 / UART TX');
  assert.equal(acquiredObs.takeover.measurement.intent, '抓一次按键触发后的 100ms 波形并测量低电平脉宽');

  // 接管后先暂停，建立稳定现场。
  const halted = await callTakeover('halt', { requestId: 'pr1-halt' });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  assert.equal(halted.value.after, 'halted');

  // 临时断点独立台账：不写入原有断点 Map，也不覆盖同地址原有断点。
  const tempBp = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1-temp-bp',
    address: '0x42000040',
    length: 4,
  });
  assert.equal(tempBp.ok, true, JSON.stringify(tempBp));
  assert.equal(tempBp.value.temporary, true);
  assert.match(tempBp.value.handle, /^tbp-/);
  assert.equal(tempBp.value.address, '0x42000040');
  const duplicateTempBp = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1-temp-bp-dup',
    address: '0x42000040',
    length: 4,
  });
  assert.equal(duplicateTempBp.ok, true, JSON.stringify(duplicateTempBp));
  assert.equal(duplicateTempBp.value.handle, tempBp.value.handle, '重复临时断点消息按地址去重');

  // 运行至断点：resume 先返回 running，Host 等待目标在断点处 halt 并读回 PC。
  const ran = await callTakeover('run_to_breakpoint', {
    requestId: 'pr1-run-to-bp',
    waitTimeoutMs: 1500,
  });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(ran.value.after, 'halted');
  assert.equal(ran.value.pc, '0x42000040');
  assert.equal(ran.value.stopReason, 'breakpoint_hit');
  assert.equal(ran.value.hit.handle, tempBp.value.handle);
  assert.equal(ran.value.hit.temporary, true);
  assert.match(ran.value.stopId, /^stop-/);

  // 单步保持 halted，不隐式 resume。
  const stepped = await callTakeover('step', { requestId: 'pr1-step' });
  assert.equal(stepped.ok, true, JSON.stringify(stepped));
  assert.equal(stepped.value.beforePc, '0x42000040');
  assert.equal(stepped.value.afterPc, '0x42000044');
  assert.equal(stepped.value.changed, true);
  assert.equal(stepped.value.after, 'halted');
  assert.equal(stepped.value.stopReason, 'step');
  assert.match(stepped.value.stopId, /^stop-/);

  // 显式交还：仅清本次临时断点，回读 CPU/PC/停止原因/断点差异，返回交接摘要。
  const released = await callTakeover('release', {
    requestId: 'pr1-release',
    handoffId: 'handoff-pr1-1',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.value.takeoverActive, false);
  assert.equal(released.value.takeover, null);
  assert.equal(released.value.handoffId, 'handoff-pr1-1');
  assert.equal(released.value.agentTaskNotified, false);
  assert.equal(released.value.imageUploaded, false);
  const handoff = released.value.handoff;
  assert.ok(handoff, JSON.stringify(released.value));
  assert.equal(handoff.handoffId, 'handoff-pr1-1');
  assert.equal(handoff.sessionId, sessionId);
  assert.equal(handoff.generation, generation);
  assert.equal(handoff.stopId, stepped.value.stopId);
  assert.equal(handoff.stopReason, 'step');
  assert.equal(handoff.pc, '0x42000044');
  assert.equal(handoff.cpu.state, 'halted');
  assert.equal(handoff.cpuState, 'halted');
  assert.equal(handoff.measurementPoint, 'PA1 / UART TX');
  assert.equal(handoff.measurementIntent, '抓一次按键触发后的 100ms 波形并测量低电平脉宽');
  assert.deepEqual(handoff.measurement, {
    point: 'PA1 / UART TX',
    intent: '抓一次按键触发后的 100ms 波形并测量低电平脉宽',
  });
  assert.equal(handoff.breakpointDiff.temporaryAdded.length, 1);
  assert.equal(handoff.breakpointDiff.temporaryAdded[0].handle, tempBp.value.handle);
  assert.equal(handoff.breakpointDiff.temporaryAdded[0].address, '0x42000040');
  assert.equal(handoff.breakpointDiff.temporaryRemoved.length, 1);
  assert.equal(handoff.breakpointDiff.temporaryRemoved[0].handle, tempBp.value.handle);
  assert.deepEqual(handoff.breakpointDiff.originalPreserved, []);
  assert.equal(handoff.breakpointDiff.remainingTemporary.length, 0);
  assert.equal(handoff.delivery.agentTaskNotified, false);
  assert.equal(handoff.delivery.imageUploaded, false);
  assert.equal(handoff.delivery.degradation, 'manual-paste-and-manual-continuation');
  assert.equal(handoff.delivery.manualPasteBackRequired, true);
  assert.equal(handoff.delivery.manualContinuationRequired, true);
  assert.equal(handoff.continuation.mode, 'manual');
  assert.equal(released.value.delivery.degradation, 'manual-paste-and-manual-continuation');

  // 继续分析不自动恢复 CPU：交还后仍保持 halted（等待一小段时间确认没有触发 resume）。
  await sleep(80);
  const afterRelease = await h.observed(sessionId);
  assert.equal(afterRelease.takeover, null);
  assert.equal(afterRelease.state, 'open');
  assert.equal(afterRelease.cpu.state, 'halted');
  assert.equal(afterRelease.cpu.halted, true);

  // 重复交还消息：同 requestId 与不同 requestId + 同 handoffId 都幂等返回同一交接摘要。
  const duplicateSameRequest = await h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op: 'release', sessionId, generation,
    requestId: 'pr1-release', handoffId: 'handoff-pr1-1',
  });
  assert.equal(duplicateSameRequest.ok, true, JSON.stringify(duplicateSameRequest));
  assert.equal(duplicateSameRequest.value.handoffId, 'handoff-pr1-1');
  assert.equal(duplicateSameRequest.value.handoff.stopId, handoff.stopId);
  const duplicateByHandoff = await callTakeover('release', {
    requestId: 'pr1-release-dup-message',
    handoffId: 'handoff-pr1-1',
  });
  assert.equal(duplicateByHandoff.ok, true, JSON.stringify(duplicateByHandoff));
  assert.equal(duplicateByHandoff.value.handoffId, 'handoff-pr1-1');
  assert.deepEqual(duplicateByHandoff.value.handoff, handoff, '同一 handoffId 重复消息不得生成新 stop/新交接');
});

test('PR-1 item243：临时断点不覆盖原有断点，交还保留原有断点；关闭会话也清理临时断点', async (t) => {
  const h = await createTakeoverHost(t);
  const session = await openSession(h, 'pr1-preserve-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1p-${op}-${Math.random()}`, ...extra,
  });

  const original = await h.debugAction('debug.control', {
    action: 'breakpoint_set', devSessionId: sessionId, generation,
    requestId: 'pr1p-original-bp', address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(original.ok, true, JSON.stringify(original));
  const acquired = await callTakeover('acquire', { requestId: 'pr1p-acquire', handoffId: 'handoff-pr1-preserve' });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  const temp = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1p-temp-bp', address: '0x42000040', length: 4,
  });
  assert.equal(temp.ok, true, JSON.stringify(temp));
  // 与原有断点同地址：拒绝而不是覆盖原有断点。
  const conflict = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1p-temp-conflict', address: '0x42000000', length: 4,
  });
  assert.equal(conflict.ok, false, JSON.stringify(conflict));
  assert.equal(conflict.error.code, 'busy');
  assert.equal(conflict.error.details.reason, 'breakpoint-exists');

  const released = await callTakeover('release', {
    requestId: 'pr1p-release', handoffId: 'handoff-pr1-preserve',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  const diff = released.value.handoff.breakpointDiff;
  assert.deepEqual(diff.originalPreserved.map((item) => ({ handle: item.handle, address: item.address })), [
    { handle: original.value.handle, address: '0x42000000' },
  ]);
  assert.deepEqual(diff.temporaryRemoved.map((item) => item.address), ['0x42000040']);
  assert.equal(diff.remainingTemporary.length, 0);

  // 原有断点在硬件/会话台账中仍存在且可移除；临时断点已从 OpenOCD 真正移除（同址可重新设置）。
  const removeOriginal = await h.debugAction('debug.control', {
    action: 'breakpoint_remove', devSessionId: sessionId, generation,
    requestId: 'pr1p-remove-original', handle: original.value.handle,
  });
  assert.equal(removeOriginal.ok, true, JSON.stringify(removeOriginal));
  const reuseTempAddress = await h.debugAction('debug.control', {
    action: 'breakpoint_set', devSessionId: sessionId, generation,
    requestId: 'pr1p-reuse-temp-address', address: '0x42000040', length: 4, type: 'hw',
  });
  assert.equal(reuseTempAddress.ok, true, JSON.stringify(reuseTempAddress));

  // 关闭会话也应清理接管期临时断点（不留给后续会话/设备）。
  const closeHost = await createTakeoverHost(t);
  const closeSession = await openSession(closeHost, 'pr1p-close-open');
  const closeTakeover = (op, extra = {}) => closeHost.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId: closeSession.sessionId,
    generation: closeSession.generation, requestId: `pr1pc-${op}-${Math.random()}`, ...extra,
  });
  const closeAcquired = await closeTakeover('acquire', { requestId: 'pr1pc-acquire' });
  assert.equal(closeAcquired.ok, true, JSON.stringify(closeAcquired));
  const closeTemp = await closeTakeover('breakpoint_temp_set', {
    requestId: 'pr1pc-temp-bp', address: '0x42000050', length: 4,
  });
  assert.equal(closeTemp.ok, true, JSON.stringify(closeTemp));
  const closed = await closeTakeover('close', { requestId: 'pr1pc-close' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.deepEqual(closed.value.cleanup.takeoverBreakpointsRemoved, [closeTemp.value.handle]);
  assert.equal(closed.value.cleanup.debugRegisterCleanup.ok, true);
});

test('PR-1 item243：交还清理失败如实 state_unknown 且保留接管；跨代次/错任务/错误 handoffId 拒绝', async (t) => {
  const failing = await createTakeoverHost(t, { adapterMode: 'remove-fail' });
  const session = await openSession(failing, 'pr1-fail-open');
  const failTakeover = (op, extra = {}) => failing.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId: session.sessionId,
    generation: session.generation, requestId: `pr1f-${op}-${Math.random()}`, ...extra,
  });
  const original = await failing.debugAction('debug.control', {
    action: 'breakpoint_set', devSessionId: session.sessionId, generation: session.generation,
    requestId: 'pr1f-original-bp', address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(original.ok, true, JSON.stringify(original));
  const failAcquired = await failTakeover('acquire', { requestId: 'pr1f-acquire', handoffId: 'handoff-pr1-fail' });
  assert.equal(failAcquired.ok, true, JSON.stringify(failAcquired));
  const failTemp = await failTakeover('breakpoint_temp_set', {
    requestId: 'pr1f-temp-bp', address: '0x42000040', length: 4,
  });
  assert.equal(failTemp.ok, true, JSON.stringify(failTemp));
  const failedRelease = await failTakeover('release', {
    requestId: 'pr1f-release', handoffId: 'handoff-pr1-fail',
  });
  assert.equal(failedRelease.ok, false, JSON.stringify(failedRelease));
  assert.equal(failedRelease.error.code, 'state_unknown');
  assert.equal(failedRelease.error.details.reason, 'takeover-cleanup-failed');
  assert.equal(
    failedRelease.error.details.pendingTemporaryBreakpoints.some((item) => item.handle === failTemp.value.handle),
    true,
  );
  assert.equal(
    failedRelease.error.details.cleanupErrors.some((item) => item.handle === failTemp.value.handle),
    true,
  );
  const stillTaken = await failing.observed(session.sessionId);
  assert.equal(stillTaken.takeover.active, true, '清理未确认不得交还控制权');

  const h = await createTakeoverHost(t);
  const first = await openSession(h, 'pr1-bind-open');
  const bindOp = (op, extra = {}, open = first) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId: open.sessionId, generation: open.generation,
    requestId: `pr1b-${op}-${Math.random()}`, ...extra,
  });
  const acquired = await bindOp('acquire', {
    requestId: 'pr1b-acquire', handoffId: 'handoff-pr1-bound',
    measurementPoint: 'TP1', measurementIntent: '测 3.3V 上电沿',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  // 重复接管消息（不同 requestId、同 handoffId/参数）幂等，不重置接管现场。
  const reacquireSame = await bindOp('acquire', {
    requestId: 'pr1b-acquire-dup', handoffId: 'handoff-pr1-bound',
    measurementPoint: 'TP1', measurementIntent: '测 3.3V 上电沿',
  });
  assert.equal(reacquireSame.ok, true, JSON.stringify(reacquireSame));
  assert.equal(reacquireSame.value.handoffId, 'handoff-pr1-bound');
  assert.equal((await h.observed(first.sessionId)).takeover.handoffId, 'handoff-pr1-bound');
  const conflictingAcquire = await bindOp('acquire', {
    requestId: 'pr1b-acquire-conflict', handoffId: 'handoff-pr1-other',
  });
  assert.equal(conflictingAcquire.ok, false, JSON.stringify(conflictingAcquire));
  assert.equal(conflictingAcquire.error.code, 'request_conflict');
  assert.equal(conflictingAcquire.error.details.reason, 'handoff-mismatch');

  // 交还时 handoffId 不匹配：拒绝，不清理也不释放。
  const wrongHandoff = await bindOp('release', {
    requestId: 'pr1b-release-wrong', handoffId: 'handoff-pr1-other',
  });
  assert.equal(wrongHandoff.ok, false, JSON.stringify(wrongHandoff));
  assert.equal(wrongHandoff.error.code, 'request_conflict');
  assert.equal(wrongHandoff.error.details.reason, 'handoff-mismatch');
  assert.equal((await h.observed(first.sessionId)).takeover.active, true);

  // 错项目：沿用项目作用域拒绝。
  const wrongProject = await h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_B, op: 'release', sessionId: first.sessionId,
    generation: first.generation, requestId: 'pr1b-wrong-project', handoffId: 'handoff-pr1-bound',
  });
  assert.equal(wrongProject.ok, false, JSON.stringify(wrongProject));
  assert.equal(wrongProject.error.code, 'permission_denied');

  const released = await bindOp('release', {
    requestId: 'pr1b-release', handoffId: 'handoff-pr1-bound',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  const agentClose = await h.debug('close', {
    devSessionId: first.sessionId, generation: first.generation, reason: 'pr1-bind-close',
  });
  assert.equal(agentClose.ok, true, JSON.stringify(agentClose));

  // 跨代次：重新打开后复用旧 handoffId（同请求消息迟到）必须拒绝。
  const reopened = await openSession(h, 'pr1-bind-reopen');
  assert.ok(reopened.generation > first.generation);
  const staleHandoff = await h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op: 'acquire', sessionId: reopened.sessionId,
    generation: reopened.generation, requestId: 'pr1b-stale-handoff', handoffId: 'handoff-pr1-bound',
  });
  assert.equal(staleHandoff.ok, false, JSON.stringify(staleHandoff));
  assert.equal(staleHandoff.error.code, 'stale_session');
  assert.equal(staleHandoff.error.details.reason, 'handoff-stale');
  // 旧 sessionId/generation 绑定同样拒绝。
  const staleBinding = await h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op: 'acquire', sessionId: first.sessionId,
    generation: first.generation, requestId: 'pr1b-stale-binding', handoffId: 'handoff-pr1-bound',
  });
  assert.equal(staleBinding.ok, false, JSON.stringify(staleBinding));
  assert.equal(staleBinding.error.code, 'stale_session');
});

test('PR-1 item243 复审 P1-1：运行中交还的本次 PC 为 null，旧单步 PC 仅单列标旧', async (t) => {
  const h = await createTakeoverHost(t, { adapterMode: 'normal' });
  const session = await openSession(h, 'pr1-pc-running-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1run-${op}-${Math.random()}`, ...extra,
  });

  const acquired = await callTakeover('acquire', {
    requestId: 'pr1run-acquire', handoffId: 'handoff-pr1-running',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const halted = await callTakeover('halt', { requestId: 'pr1run-halt' });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  const stepped = await callTakeover('step', { requestId: 'pr1run-step' });
  assert.equal(stepped.ok, true, JSON.stringify(stepped));
  assert.equal(stepped.value.after, 'halted');
  assert.match(stepped.value.afterPc, /^0x[0-9a-f]+$/);
  const resumed = await callTakeover('resume', { requestId: 'pr1run-resume' });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.value.after, 'running');

  // 目标运行中交还：本次回读状态为 running，没有本次 halted PC 读数。
  const released = await callTakeover('release', {
    requestId: 'pr1run-release', handoffId: 'handoff-pr1-running',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  const handoff = released.value.handoff;
  assert.equal(handoff.cpu.state, 'running');
  assert.equal(handoff.cpuState, 'running');
  assert.equal(handoff.pc, null, '运行中交还不得返回旧单步 PC 充当本次读数');
  assert.equal(released.value.pc, null);
  assert.equal(handoff.stopId, null);
  assert.equal(handoff.stopReason, null);
  assert.equal(handoff.stop.reason, null);
  assert.equal(handoff.stop.pc, null);
  assert.equal(handoff.hit, null);
  assert.equal(handoff.readback.ok, true);
  assert.equal(handoff.readback.source, 'openocd');
  assert.equal(handoff.readback.state, 'running');
  assert.equal(handoff.readback.pc, null);
  assert.equal(handoff.historicalPc.pc, stepped.value.afterPc);
  assert.equal(handoff.historicalPc.stale, true);
  assert.equal(handoff.historicalPc.superseded, false);
  assert.equal(handoff.historicalPc.reason, 'no-fresh-pc-readback');
  assert.equal(released.value.historicalPc.pc, stepped.value.afterPc);
  assert.equal(released.value.historicalPc.stale, true);

  // 交还不自动改变 CPU 状态：运行中交还后仍为 running。
  await sleep(70);
  const observed = await h.observed(sessionId);
  assert.equal(observed.takeover, null);
  assert.equal(observed.state, 'open');
  assert.equal(observed.cpu.state, 'running');
  assert.equal(observed.cpu.halted, false);
});

test('PR-1 item243 复审 P1-1：暂停但 reg pc 读取失败时本次 PC 为 null，不据历史 PC 推断断点命中', async (t) => {
  const h = await createTakeoverHost(t, { adapterMode: 'bp-hit-delayed-pc-fail' });
  const session = await openSession(h, 'pr1-pc-fail-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1pcf-${op}-${Math.random()}`, ...extra,
  });
  // 连接期证据给出的历史 PC；特意把临时断点放在该地址，验证不会拿历史 PC 冒充命中。
  const historicalPc = '0x42015a50';

  const acquired = await callTakeover('acquire', {
    requestId: 'pr1pcf-acquire', handoffId: 'handoff-pr1-pc-fail',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const temp = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1pcf-temp-bp', address: historicalPc, length: 4,
  });
  assert.equal(temp.ok, true, JSON.stringify(temp));
  const resumed = await callTakeover('resume', { requestId: 'pr1pcf-resume' });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.value.after, 'running');
  // 假 OpenOCD 稍后在临时断点处 halted，但 reg pc 读取失败。
  await sleep(120);

  const released = await callTakeover('release', {
    requestId: 'pr1pcf-release', handoffId: 'handoff-pr1-pc-fail',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  const handoff = released.value.handoff;
  assert.equal(handoff.cpu.state, 'halted');
  assert.equal(handoff.cpuState, 'halted');
  assert.equal(handoff.pc, null, 'reg pc 读取失败时本次 PC 必须为 null');
  assert.equal(released.value.pc, null);
  assert.equal(handoff.readback.ok, true);
  assert.equal(handoff.readback.source, 'openocd');
  assert.equal(handoff.readback.state, 'halted');
  assert.equal(handoff.readback.pc, null);
  assert.equal(handoff.readback.pcUnavailable, true);
  assert.equal(handoff.stopReason, 'halted', '不得用历史 PC 推断为 breakpoint_hit');
  assert.equal(handoff.stop.reason, 'halted');
  assert.equal(handoff.hit.reason, 'halted');
  assert.equal(handoff.hit.handle, undefined);
  assert.equal(handoff.stop.handle, undefined);
  assert.equal(handoff.historicalPc.pc, historicalPc);
  assert.equal(handoff.historicalPc.stale, true);
  assert.equal(handoff.historicalPc.superseded, false);
  assert.equal(handoff.breakpointDiff.temporaryRemoved.length, 1);
  assert.equal(handoff.breakpointDiff.temporaryRemoved[0].handle, temp.value.handle);
  assert.equal(handoff.breakpointDiff.remainingTemporary.length, 0);

  // 暂停态交还后保持 halted，不自动恢复。
  await sleep(70);
  const observed = await h.observed(sessionId);
  assert.equal(observed.takeover, null);
  assert.equal(observed.cpu.state, 'halted');
  assert.equal(observed.cpu.halted, true);
});

test('PR-1 item243 复审 P1-2：交还清理临时断点后回读仍保留清理前命中归属与真实停止原因', async (t) => {
  const h = await createTakeoverHost(t, { adapterMode: 'bp-hit-delayed' });
  const session = await openSession(h, 'pr1-stop-owner-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1so-${op}-${Math.random()}`, ...extra,
  });

  const acquired = await callTakeover('acquire', {
    requestId: 'pr1so-acquire', handoffId: 'handoff-pr1-stop-owner',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const halted = await callTakeover('halt', { requestId: 'pr1so-halt' });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  const stepped = await callTakeover('step', { requestId: 'pr1so-step' });
  assert.equal(stepped.ok, true, JSON.stringify(stepped));
  const temp = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1so-temp-bp', address: '0x42000040', length: 4,
  });
  assert.equal(temp.ok, true, JSON.stringify(temp));
  const resumed = await callTakeover('resume', { requestId: 'pr1so-resume' });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.value.after, 'running');
  // 假 OpenOCD 稍后在临时断点处命中；交还前没有额外的服务层状态轮询。
  await sleep(120);

  const released = await callTakeover('release', {
    requestId: 'pr1so-release', handoffId: 'handoff-pr1-stop-owner',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  const handoff = released.value.handoff;
  assert.equal(handoff.cpu.state, 'halted');
  assert.equal(handoff.pc, '0x42000040');
  assert.equal(handoff.stopReason, 'breakpoint_hit', '清理临时断点后不得退化成 halted');
  assert.match(handoff.stopId, /^stop-/);
  assert.equal(handoff.stop.stopId, handoff.stopId);
  assert.equal(handoff.stop.reason, 'breakpoint_hit');
  assert.equal(handoff.stop.pc, '0x42000040');
  assert.equal(handoff.stop.handle, temp.value.handle);
  assert.equal(handoff.stop.address, '0x42000040');
  assert.equal(handoff.stop.temporary, true);
  assert.equal(handoff.hit.reason, 'breakpoint_hit');
  assert.equal(handoff.hit.handle, temp.value.handle);
  assert.equal(handoff.hit.address, '0x42000040');
  assert.equal(handoff.hit.temporary, true);
  assert.equal(handoff.readback.ok, true);
  assert.equal(handoff.readback.state, 'halted');
  assert.equal(handoff.readback.pc, '0x42000040');
  assert.equal(handoff.breakpointDiff.temporaryRemoved.length, 1);
  assert.equal(handoff.breakpointDiff.temporaryRemoved[0].handle, temp.value.handle);
  assert.equal(handoff.breakpointDiff.remainingTemporary.length, 0);

  // 交还后保持 halted（未自动恢复 CPU），真实停止现场保留在状态/事件中。
  await sleep(80);
  const observed = await h.observed(sessionId);
  assert.equal(observed.takeover, null);
  assert.equal(observed.cpu.state, 'halted');
  assert.equal(observed.cpu.halted, true);
  const state = await h.debug('state', { devSessionId: sessionId, generation });
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.value.stop.reason, 'breakpoint_hit');
  const stopEvent = state.value.stopEvents.find((event) => event.stopId === handoff.stopId);
  assert.ok(stopEvent, JSON.stringify(state.value.stopEvents));
  assert.equal(stopEvent.reason, 'breakpoint_hit');
  assert.equal(stopEvent.handle, temp.value.handle);
  assert.equal(stopEvent.temporary, true);
});

test('PR-1 item243 复审 P1-3：run_to_breakpoint 指定地址仅确切命中算到达，提前停在别处或原因不确定不报成功', async (t) => {
  // 双断点：先设置 0x42000040，运行至 0x42000080 时会提前停在 0x42000040。
  const h = await createTakeoverHost(t, { adapterMode: 'bp-hit-delayed' });
  const session = await openSession(h, 'pr1-target-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1t-${op}-${Math.random()}`, ...extra,
  });
  const acquired = await callTakeover('acquire', {
    requestId: 'pr1t-acquire', handoffId: 'handoff-pr1-target',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const halted = await callTakeover('halt', { requestId: 'pr1t-halt' });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  const first = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1t-temp-first', address: '0x42000040', length: 4,
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const missed = await callTakeover('run_to_breakpoint', {
    requestId: 'pr1t-run-missed', address: '0x42000080', waitTimeoutMs: 1500,
  });
  assert.equal(missed.ok, false, JSON.stringify(missed));
  assert.equal(missed.error.code, 'state_unknown');
  assert.equal(missed.error.details.reason, 'run-to-breakpoint-target-missed');
  assert.equal(missed.error.details.reachedTarget, false);
  assert.equal(missed.error.details.pc, '0x42000040');
  assert.equal(missed.error.details.stopReason, 'breakpoint_hit');
  assert.match(missed.error.details.stopId, /^stop-/);
  assert.equal(missed.error.details.hit.reason, 'breakpoint_hit');
  assert.equal(missed.error.details.hit.handle, first.value.handle);
  assert.equal(missed.error.details.hit.address, '0x42000040');
  assert.equal(missed.error.details.target.address, '0x42000080');
  assert.match(missed.error.details.target.handle, /^tbp-/);
  assert.notEqual(missed.error.details.target.handle, first.value.handle);

  // 保留真实停机现场，不自动继续：等待后仍 halted，且停止事件记录提前命中的第一个断点。
  await sleep(70);
  const observedAfterMiss = await h.observed(sessionId);
  assert.equal(observedAfterMiss.takeover.active, true);
  assert.equal(observedAfterMiss.cpu.state, 'halted');
  assert.equal(observedAfterMiss.cpu.halted, true);
  const stateAfterMiss = await h.debug('state', { devSessionId: sessionId, generation });
  assert.equal(stateAfterMiss.ok, true, JSON.stringify(stateAfterMiss));
  const missedEvent = stateAfterMiss.value.stopEvents.find((event) => event.stopId === missed.error.details.stopId);
  assert.ok(missedEvent, JSON.stringify(stateAfterMiss.value.stopEvents));
  assert.equal(missedEvent.reason, 'breakpoint_hit');
  assert.equal(missedEvent.handle, first.value.handle);
  assert.equal(missedEvent.temporary, true);
  const released = await callTakeover('release', {
    requestId: 'pr1t-release', handoffId: 'handoff-pr1-target',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.deepEqual(
    released.value.handoff.breakpointDiff.temporaryRemoved.map((item) => item.address).sort(),
    ['0x42000040', '0x42000080'],
  );

  // 不确定停止原因（观察点触发但 PC 不匹配任何已知断点）不得算作到达断点。
  const uncertainHost = await createTakeoverHost(t, { adapterMode: 'watchpoint-halt-delayed' });
  const uncertainSession = await openSession(uncertainHost, 'pr1-wp-open');
  const uncertainId = uncertainSession.sessionId;
  const uncertainGen = uncertainSession.generation;
  const callUncertain = (op, extra = {}) => uncertainHost.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId: uncertainId, generation: uncertainGen,
    requestId: `pr1u-${op}-${Math.random()}`, ...extra,
  });
  const watchpoint = await uncertainHost.debugAction('debug.control', {
    action: 'watchpoint_set', devSessionId: uncertainId, generation: uncertainGen,
    requestId: 'pr1u-wp', address: '0x3fc88000', length: 4, access: 'w',
  });
  assert.equal(watchpoint.ok, true, JSON.stringify(watchpoint));
  const uncertainAcquired = await callUncertain('acquire', {
    requestId: 'pr1u-acquire', handoffId: 'handoff-pr1-uncertain',
  });
  assert.equal(uncertainAcquired.ok, true, JSON.stringify(uncertainAcquired));
  const uncertain = await callUncertain('run_to_breakpoint', {
    requestId: 'pr1u-run', address: '0x42000080', waitTimeoutMs: 1500,
  });
  assert.equal(uncertain.ok, false, JSON.stringify(uncertain));
  assert.equal(uncertain.error.code, 'state_unknown');
  assert.equal(uncertain.error.details.reason, 'run-to-breakpoint-unmatched-stop');
  assert.equal(uncertain.error.details.reachedTarget, false);
  assert.equal(uncertain.error.details.stopReason, 'watchpoint_or_halt');
  assert.equal(uncertain.error.details.hit.reason, 'watchpoint_or_halt');
  assert.equal(uncertain.error.details.target.address, '0x42000080');
  assert.equal(uncertain.error.details.pc, '0x42015a2b');
  await sleep(70);
  const uncertainObserved = await uncertainHost.observed(uncertainId);
  assert.equal(uncertainObserved.takeover.active, true);
  assert.equal(uncertainObserved.cpu.state, 'halted');
  const uncertainState = await uncertainHost.debug('state', { devSessionId: uncertainId, generation: uncertainGen });
  assert.equal(uncertainState.ok, true, JSON.stringify(uncertainState));
  const uncertainEvent = uncertainState.value.stopEvents.find((event) => event.stopId === uncertain.error.details.stopId);
  assert.ok(uncertainEvent, JSON.stringify(uncertainState.value.stopEvents));
  assert.equal(uncertainEvent.reason, 'watchpoint_or_halt');
});

test('PR-1 item243 复审2 P1：交还部分清理失败后同 handoffId 重试保留已命中临时断点归属', async (t) => {
  const h = await createTakeoverHost(t, {
    adapterMode: 'bp-hit-delayed',
    removeFailOnceAddress: '0x42000080',
  });
  const session = await openSession(h, 'pr1-r2-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1r2-${op}-${Math.random()}`, ...extra,
  });

  const acquired = await callTakeover('acquire', {
    requestId: 'pr1r2-acquire', handoffId: 'handoff-pr1-cleanup-retry',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const halted = await callTakeover('halt', { requestId: 'pr1r2-halt' });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  const stepped = await callTakeover('step', { requestId: 'pr1r2-step' });
  assert.equal(stepped.ok, true, JSON.stringify(stepped));
  const temp1 = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1r2-temp1', address: '0x42000040', length: 4,
  });
  assert.equal(temp1.ok, true, JSON.stringify(temp1));
  const temp2 = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1r2-temp2', address: '0x42000080', length: 4,
  });
  assert.equal(temp2.ok, true, JSON.stringify(temp2));
  assert.equal(temp1.value.handle, 'tbp-1');
  assert.equal(temp2.value.handle, 'tbp-2');
  const resumed = await callTakeover('resume', { requestId: 'pr1r2-resume' });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.value.after, 'running');
  // 等假 OpenOCD 在 tbp-1（0x42000040）处停机；期间不查状态。
  await sleep(120);

  // 首次交还：tbp-1 移除成功；tbp-2 仅第一次移除失败，交还中止在清理阶段。
  const firstRelease = await callTakeover('release', {
    requestId: 'pr1r2-release-first', handoffId: 'handoff-pr1-cleanup-retry',
  });
  assert.equal(firstRelease.ok, false, JSON.stringify(firstRelease));
  assert.equal(firstRelease.error.code, 'state_unknown');
  assert.equal(firstRelease.error.details.reason, 'takeover-cleanup-failed');
  assert.equal(firstRelease.error.details.pendingTemporaryBreakpoints.length, 1);
  assert.equal(firstRelease.error.details.pendingTemporaryBreakpoints[0].handle, temp2.value.handle);
  assert.equal(firstRelease.error.details.pendingTemporaryBreakpoints[0].address, '0x42000080');
  assert.equal(firstRelease.error.details.cleanupErrors.length, 1);
  assert.equal(firstRelease.error.details.cleanupErrors[0].handle, temp2.value.handle);
  const stillTaken = await h.observed(sessionId);
  assert.equal(stillTaken.takeover.active, true, '部分清理未完成不得交还控制权');

  // 重试：同一 handoffId、新 requestId；仅删除 pending 的 tbp-2，但停机归属仍保留 tbp-1。
  const retried = await callTakeover('release', {
    requestId: 'pr1r2-release-retry', handoffId: 'handoff-pr1-cleanup-retry',
  });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const handoff = retried.value.handoff;
  assert.equal(handoff.cpu.state, 'halted');
  assert.equal(handoff.pc, '0x42000040');
  assert.equal(handoff.stopReason, 'breakpoint_hit', '跨清理重试不得丢失已命中临时断点归属');
  assert.match(handoff.stopId, /^stop-/);
  assert.equal(handoff.stop.stopId, handoff.stopId);
  assert.equal(handoff.stop.reason, 'breakpoint_hit');
  assert.equal(handoff.stop.pc, '0x42000040');
  assert.equal(handoff.stop.handle, temp1.value.handle);
  assert.equal(handoff.stop.address, '0x42000040');
  assert.equal(handoff.stop.temporary, true);
  assert.equal(handoff.hit.reason, 'breakpoint_hit');
  assert.equal(handoff.hit.handle, temp1.value.handle);
  assert.equal(handoff.hit.address, '0x42000040');
  assert.equal(handoff.hit.temporary, true);
  assert.equal(handoff.breakpointDiff.temporaryAdded.length, 2);
  assert.equal(handoff.breakpointDiff.temporaryRemoved.length, 2);
  assert.equal(handoff.breakpointDiff.remainingTemporary.length, 0);
  assert.equal(handoff.breakpointDiff.counts.added, 2);
  assert.equal(handoff.breakpointDiff.counts.removed, 2);
  assert.equal(handoff.breakpointDiff.counts.remainingTemporary, 0);
  assert.deepEqual(
    handoff.breakpointDiff.temporaryRemoved.map((item) => item.handle).sort(),
    [temp1.value.handle, temp2.value.handle].sort(),
  );
  assert.deepEqual(
    handoff.breakpointDiff.temporaryAdded.map((item) => item.handle).sort(),
    [temp1.value.handle, temp2.value.handle].sort(),
  );

  // 交还后保持 halted，未自动继续；真实停止现场写入状态/事件。
  await sleep(80);
  const observed = await h.observed(sessionId);
  assert.equal(observed.takeover, null);
  assert.equal(observed.cpu.state, 'halted');
  assert.equal(observed.cpu.halted, true);
  const state = await h.debug('state', { devSessionId: sessionId, generation });
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.value.stop.reason, 'breakpoint_hit');
  const stopEvent = state.value.stopEvents.find((event) => event.stopId === handoff.stopId);
  assert.ok(stopEvent, JSON.stringify(state.value.stopEvents));
  assert.equal(stopEvent.reason, 'breakpoint_hit');
  assert.equal(stopEvent.handle, temp1.value.handle);
  assert.equal(stopEvent.address, '0x42000040');
  assert.equal(stopEvent.temporary, true);
});

test('PR-1 item243 复审2 防误归：部分清理失败后单步，重试交还不得把旧断点归给新现场', async (t) => {
  const h = await createTakeoverHost(t, {
    adapterMode: 'bp-hit-delayed',
    removeFailOnceAddress: '0x42000080',
  });
  const session = await openSession(h, 'pr1-r2step-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1r2s-${op}-${Math.random()}`, ...extra,
  });
  const acquired = await callTakeover('acquire', {
    requestId: 'pr1r2s-acquire', handoffId: 'handoff-pr1-cleanup-step',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.equal((await callTakeover('halt', { requestId: 'pr1r2s-halt' })).ok, true);
  assert.equal((await callTakeover('step', { requestId: 'pr1r2s-step-init' })).ok, true);
  const temp1 = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1r2s-temp1', address: '0x42000040', length: 4,
  });
  assert.equal(temp1.ok, true, JSON.stringify(temp1));
  const temp2 = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1r2s-temp2', address: '0x42000080', length: 4,
  });
  assert.equal(temp2.ok, true, JSON.stringify(temp2));
  assert.equal((await callTakeover('resume', { requestId: 'pr1r2s-resume' })).ok, true);
  await sleep(120);
  const firstRelease = await callTakeover('release', {
    requestId: 'pr1r2s-release-first', handoffId: 'handoff-pr1-cleanup-step',
  });
  assert.equal(firstRelease.ok, false, JSON.stringify(firstRelease));
  assert.equal(firstRelease.error.details.reason, 'takeover-cleanup-failed');

  // 期间发生单步：停机现场已变（旧归属失效），重试交还保留单步停止原因。
  const afterStep = await callTakeover('step', { requestId: 'pr1r2s-step-after' });
  assert.equal(afterStep.ok, true, JSON.stringify(afterStep));
  assert.equal(afterStep.value.beforePc, '0x42000040');
  assert.equal(afterStep.value.afterPc, '0x42000044');
  assert.equal(afterStep.value.stopReason, 'step');

  const retried = await callTakeover('release', {
    requestId: 'pr1r2s-release-retry', handoffId: 'handoff-pr1-cleanup-step',
  });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const handoff = retried.value.handoff;
  assert.equal(handoff.cpu.state, 'halted');
  assert.equal(handoff.pc, '0x42000044');
  assert.equal(handoff.stopReason, 'step', '单步后的新现场不得误归旧临时断点');
  assert.equal(handoff.stop.reason, 'step');
  assert.equal(handoff.hit.handle, undefined);
  assert.equal(handoff.stop.handle, undefined);
  assert.equal(handoff.breakpointDiff.temporaryAdded.length, 2);
  assert.equal(handoff.breakpointDiff.temporaryRemoved.length, 2);
  assert.equal(handoff.breakpointDiff.remainingTemporary.length, 0);
  await sleep(70);
  const observed = await h.observed(sessionId);
  assert.equal(observed.takeover, null);
  assert.equal(observed.cpu.state, 'halted');
  assert.equal(observed.cpu.halted, true);
});

test('PR-1 item243 复审2 防误归：部分清理失败后恢复并进入新停机，重试交还不得误归旧断点', async (t) => {
  const h = await createTakeoverHost(t, {
    adapterMode: 'bp-hit-delayed',
    removeFailOnceAddress: '0x42000080',
    delayedHaltPc: '0x42000040',
  });
  const session = await openSession(h, 'pr1-r2resume-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1r2r-${op}-${Math.random()}`, ...extra,
  });
  const acquired = await callTakeover('acquire', {
    requestId: 'pr1r2r-acquire', handoffId: 'handoff-pr1-cleanup-resume',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.equal((await callTakeover('halt', { requestId: 'pr1r2r-halt' })).ok, true);
  assert.equal((await callTakeover('step', { requestId: 'pr1r2r-step-init' })).ok, true);
  const temp1 = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1r2r-temp1', address: '0x42000040', length: 4,
  });
  assert.equal(temp1.ok, true, JSON.stringify(temp1));
  const temp2 = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1r2r-temp2', address: '0x42000080', length: 4,
  });
  assert.equal(temp2.ok, true, JSON.stringify(temp2));
  assert.equal((await callTakeover('resume', { requestId: 'pr1r2r-resume' })).ok, true);
  await sleep(120);
  const firstRelease = await callTakeover('release', {
    requestId: 'pr1r2r-release-first', handoffId: 'handoff-pr1-cleanup-resume',
  });
  assert.equal(firstRelease.ok, false, JSON.stringify(firstRelease));
  assert.equal(firstRelease.error.details.reason, 'takeover-cleanup-failed');
  assert.equal(firstRelease.error.details.pendingTemporaryBreakpoints.length, 1);
  assert.equal(firstRelease.error.details.pendingTemporaryBreakpoints[0].address, '0x42000080');

  // 恢复运行后进入新停机现场：假 OpenOCD 故意停在旧 tbp-1 地址（0x42000040），
  // 但 tbp-1 已移除且旧归属已失效，不得再认领为 tbp-1 命中。
  const resumedAfter = await callTakeover('resume', { requestId: 'pr1r2r-resume-after' });
  assert.equal(resumedAfter.ok, true, JSON.stringify(resumedAfter));
  assert.equal(resumedAfter.value.after, 'running');
  await sleep(120);

  const retried = await callTakeover('release', {
    requestId: 'pr1r2r-release-retry', handoffId: 'handoff-pr1-cleanup-resume',
  });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const handoff = retried.value.handoff;
  assert.equal(handoff.cpu.state, 'halted');
  assert.equal(handoff.pc, '0x42000040');
  assert.equal(handoff.stopReason, 'halted', '恢复后的新停机不得误归已移除的旧 tbp-1');
  assert.equal(handoff.stop.reason, 'halted');
  assert.equal(handoff.hit.reason, 'halted');
  assert.equal(handoff.hit.handle, undefined);
  assert.equal(handoff.stop.handle, undefined);
  assert.equal(handoff.breakpointDiff.temporaryAdded.length, 2);
  assert.equal(handoff.breakpointDiff.temporaryRemoved.length, 2);
  assert.equal(handoff.breakpointDiff.remainingTemporary.length, 0);
  await sleep(70);
  const observed = await h.observed(sessionId);
  assert.equal(observed.takeover, null);
  assert.equal(observed.cpu.state, 'halted');
  assert.equal(observed.cpu.halted, true);
});

test('PR-1 item243 复审3：部分清理失败后只读 state refresh 不改变最终交接结论且无重复删除', async (t) => {
  const h = await createTakeoverHost(t, {
    adapterMode: 'bp-hit-delayed',
    removeFailOnceAddress: '0x42000080',
  });
  const session = await openSession(h, 'pr1-r3-open');
  const { sessionId, generation } = session;
  const callTakeover = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId, generation, requestId: `pr1r3-${op}-${Math.random()}`, ...extra,
  });

  const acquired = await callTakeover('acquire', {
    requestId: 'pr1r3-acquire', handoffId: 'handoff-pr1-cleanup-refresh',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.equal((await callTakeover('halt', { requestId: 'pr1r3-halt' })).ok, true);
  assert.equal((await callTakeover('step', { requestId: 'pr1r3-step' })).ok, true);
  const temp1 = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1r3-temp1', address: '0x42000040', length: 4,
  });
  assert.equal(temp1.ok, true, JSON.stringify(temp1));
  const temp2 = await callTakeover('breakpoint_temp_set', {
    requestId: 'pr1r3-temp2', address: '0x42000080', length: 4,
  });
  assert.equal(temp2.ok, true, JSON.stringify(temp2));
  assert.equal(temp1.value.handle, 'tbp-1');
  assert.equal(temp2.value.handle, 'tbp-2');
  const resumed = await callTakeover('resume', { requestId: 'pr1r3-resume' });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.value.after, 'running');
  await sleep(120);

  const firstRelease = await callTakeover('release', {
    requestId: 'pr1r3-release-first', handoffId: 'handoff-pr1-cleanup-refresh',
  });
  assert.equal(firstRelease.ok, false, JSON.stringify(firstRelease));
  assert.equal(firstRelease.error.code, 'state_unknown');
  assert.equal(firstRelease.error.details.reason, 'takeover-cleanup-failed');
  assert.equal(firstRelease.error.details.pendingTemporaryBreakpoints.length, 1);
  assert.equal(firstRelease.error.details.pendingTemporaryBreakpoints[0].handle, temp2.value.handle);
  assert.equal(firstRelease.error.details.pendingTemporaryBreakpoints[0].address, '0x42000080');

  // 首次清理失败后，Agent 只读主动刷新：同一次停机首次被观测，仍须按清理前归属归因。
  const refreshed = await h.debug('state', {
    devSessionId: sessionId, generation, refresh: true,
  });
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
  const refreshStop = refreshed.value.stop;
  assert.ok(refreshStop, JSON.stringify(refreshed.value));
  assert.match(refreshStop.stopId, /^stop-/);
  assert.equal(refreshStop.reason, 'breakpoint_hit', '只读刷新不得把命中临时断点改成 halted');
  const refreshEvent = refreshed.value.stopEvents.find((event) => event.stopId === refreshStop.stopId);
  assert.ok(refreshEvent, JSON.stringify(refreshed.value.stopEvents));
  assert.equal(refreshEvent.reason, 'breakpoint_hit');
  assert.equal(refreshEvent.handle, temp1.value.handle);
  assert.equal(refreshEvent.address, '0x42000040');
  assert.equal(refreshEvent.temporary, true);
  const stillTaken = await h.observed(sessionId);
  assert.equal(stillTaken.takeover.active, true, '只读刷新不得释放接管');

  // 重试交还：仅删除仍 pending 的 tbp-2，刷新与最终交还的 stopId/原因/句柄一致。
  const retried = await callTakeover('release', {
    requestId: 'pr1r3-release-retry', handoffId: 'handoff-pr1-cleanup-refresh',
  });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const handoff = retried.value.handoff;
  assert.equal(handoff.cpu.state, 'halted');
  assert.equal(handoff.pc, '0x42000040');
  assert.equal(handoff.stopId, refreshStop.stopId, '刷新与最终交还必须保持同一 stopId');
  assert.equal(handoff.stop.stopId, refreshStop.stopId);
  assert.equal(handoff.stopReason, 'breakpoint_hit');
  assert.equal(handoff.stop.reason, 'breakpoint_hit');
  assert.equal(handoff.stop.handle, temp1.value.handle);
  assert.equal(handoff.stop.address, '0x42000040');
  assert.equal(handoff.stop.temporary, true);
  assert.equal(handoff.hit.reason, 'breakpoint_hit');
  assert.equal(handoff.hit.handle, temp1.value.handle);
  assert.equal(handoff.hit.address, '0x42000040');
  assert.equal(handoff.hit.temporary, true);
  assert.equal(handoff.breakpointDiff.temporaryAdded.length, 2);
  assert.equal(handoff.breakpointDiff.temporaryRemoved.length, 2);
  assert.equal(handoff.breakpointDiff.remainingTemporary.length, 0);
  assert.equal(handoff.breakpointDiff.counts.added, 2);
  assert.equal(handoff.breakpointDiff.counts.removed, 2);
  assert.equal(handoff.breakpointDiff.counts.remainingTemporary, 0);
  assert.deepEqual(
    handoff.breakpointDiff.temporaryRemoved.map((item) => item.handle).sort(),
    [temp1.value.handle, temp2.value.handle].sort(),
    '每个临时断点仅删除一次，不得重复删除',
  );

  // 交还后保持 halted，未自动继续。
  await sleep(80);
  const observed = await h.observed(sessionId);
  assert.equal(observed.takeover, null);
  assert.equal(observed.cpu.state, 'halted');
  assert.equal(observed.cpu.halted, true);
  const finalState = await h.debug('state', { devSessionId: sessionId, generation });
  assert.equal(finalState.ok, true, JSON.stringify(finalState));
  assert.equal(finalState.value.stop.stopId, refreshStop.stopId);
  assert.equal(finalState.value.stop.reason, 'breakpoint_hit');
});

test('item 247 持久状态补记：withPersistent + crash-during-settle 首次 error 抛错后连续三次 offline 观测恢复补记且不重复写入，实时帧不受阻不重复', async (t) => {
  // 场景 A：真实看门狗运行（与 debug-takeover 夹具默认一致）——首次 error 写入抛错后自动补记，
  // 随后连续三次 observed 均为 offline 且不重复写入，实时离线帧只发一次。
  {
    const h = await createTakeoverHost(t, {
      adapterMode: 'crash-during-settle',
      settleFailMs: 850,
      withPersistent: true,
    });
    const offlineFrames = [];
    const unsubscribe = h.events.onFrame((frame) => {
      if (frame.type === 'session.state' && frame.data.session?.link?.state === 'offline') {
        offlineFrames.push(frame);
      }
    });
    t.after(() => unsubscribe());

    const session = await openSession(h, 'persist-offline-live-open');
    let errorCalls = 0;
    const originalOnRuntimeState = h.persistentSessions.onRuntimeState.bind(h.persistentSessions);
    h.persistentSessions.onRuntimeState = (args) => {
      if (args?.state === 'error') {
        errorCalls += 1;
        if (errorCalls === 1) throw new Error('injected first persistent error write failure');
      }
      return originalOnRuntimeState(args);
    };

    await sleep(1400);
    const obs1 = await h.observed(session.sessionId);
    const obs2 = await h.observed(session.sessionId);
    const obs3 = await h.observed(session.sessionId);
    for (const [label, obs] of [['obs1', obs1], ['obs2', obs2], ['obs3', obs3]]) {
      assert.equal(obs?.link?.state, 'offline', `${label} 必须观测为 offline`);
      assert.equal(obs?.stale, true, `${label} 必须标 stale`);
    }

    const persisted = h.persistentSessions.list();
    assert.equal(persisted.length, 1);
    const round = persisted[0].rounds[0];
    assert.equal(errorCalls, 2, '首次失败后仅补记一次，成功后再观测不得重复写入');
    assert.equal(typeof round.disconnectedAt, 'number', '补记成功后持久轮次必须记录 disconnectedAt');
    assert.equal(round.events.filter((e) => e.kind === 'disconnected').length, 1, '断线事件只应落盘一次');
    assert.equal(
      offlineFrames.filter((frame) => frame.data.session?.id === session.sessionId).length,
      1,
      '实时离线帧不得被持久写入失败阻塞，也不得重复发送',
    );
    await sleep(250);
    await h.observed(session.sessionId);
    assert.equal(errorCalls, 2, '补记成功后后续看门狗与观测不得重复写入');
    assert.equal(
      offlineFrames.filter((frame) => frame.data.session?.id === session.sessionId).length,
      1,
      '补记成功后实时离线帧仍保持唯一',
    );
  }

  // 场景 B：精确验证连续三次 observed 驱动的“首错不阻帧 → 二次补记 → 三次去重”，以及非 accepted 返回也不提前推进去重。
  {
    const h = await createTakeoverHost(t, {
      adapterMode: 'crash-during-settle',
      settleFailMs: 850,
      withPersistent: true,
    });
    t.mock.timers.enable({ apis: ['setInterval'] });
    t.after(() => t.mock.timers.reset());
    const offlineFrames = [];
    const unsubscribe = h.events.onFrame((frame) => {
      if (frame.type === 'session.state' && frame.data.session?.link?.state === 'offline') {
        offlineFrames.push(frame);
      }
    });
    t.after(() => unsubscribe());

    const session = await openSession(h, 'persist-offline-obs-open');
    let errorCalls = 0;
    const originalOnRuntimeState = h.persistentSessions.onRuntimeState.bind(h.persistentSessions);
    h.persistentSessions.onRuntimeState = (args) => {
      if (args?.state === 'error') {
        errorCalls += 1;
        if (errorCalls === 1) throw new Error('injected first error write failure');
      }
      return originalOnRuntimeState(args);
    };

    await sleep(1400);
    const obs1 = await h.observed(session.sessionId);
    assert.equal(obs1?.link?.state, 'offline');
    assert.equal(errorCalls, 1, '首次 observed 触发一次持久写入并抛错');
    assert.equal(h.persistentSessions.list()[0].rounds[0].disconnectedAt, null, '首次抛错后尚未写入 disconnectedAt');
    assert.equal(
      offlineFrames.filter((frame) => frame.data.session?.id === session.sessionId).length,
      1,
      '首次持久写入抛错当轮，实时离线帧仍应立刻送达',
    );

    const obs2 = await h.observed(session.sessionId);
    assert.equal(obs2?.link?.state, 'offline');
    assert.equal(errorCalls, 2, '第二次相同 offline 观测必须恢复补记');
    const roundAfterSecond = h.persistentSessions.list()[0].rounds[0];
    assert.equal(typeof roundAfterSecond.disconnectedAt, 'number', '第二次观测补记后 disconnectedAt 必须落盘');
    assert.equal(roundAfterSecond.events.filter((e) => e.kind === 'disconnected').length, 1, '断线事件仅记录一次');
    assert.equal(
      offlineFrames.filter((frame) => frame.data.session?.id === session.sessionId).length,
      1,
      '第二次观测补记不得重复发送实时离线帧',
    );

    const obs3 = await h.observed(session.sessionId);
    assert.equal(obs3?.link?.state, 'offline');
    assert.equal(errorCalls, 2, '第三次相同 offline 观测已去重，不再重复写入');
    t.mock.timers.tick(500);
    assert.equal(errorCalls, 2, '后续看门狗轮询也不重复写入');
    assert.equal(
      offlineFrames.filter((frame) => frame.data.session?.id === session.sessionId).length,
      1,
      '后续轮询实时离线帧仍保持唯一',
    );
  }
});

test('item 247 持续故障退避：持久写入持续失败时不忙重试，退避窗口后恢复可补记且非 accepted 不推进去重', async (t) => {
  const h = await createTakeoverHost(t, {
    adapterMode: 'crash-during-settle',
    settleFailMs: 850,
    withPersistent: true,
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());
  const offlineFrames = [];
  const unsubscribe = h.events.onFrame((frame) => {
    if (frame.type === 'session.state' && frame.data.session?.link?.state === 'offline') {
      offlineFrames.push(frame);
    }
  });
  t.after(() => unsubscribe());

  const session = await openSession(h, 'persist-backoff-open');
  let errorCalls = 0;
  let failureMode = 'throw'; // 'throw' | 'reject' | 'ok'
  const originalOnRuntimeState = h.persistentSessions.onRuntimeState.bind(h.persistentSessions);
  h.persistentSessions.onRuntimeState = (args) => {
    if (args?.state === 'error') {
      errorCalls += 1;
      if (failureMode === 'throw') throw new Error('persistent storage unavailable');
      if (failureMode === 'reject') return { accepted: false, reason: 'storage-busy', stale: false };
    }
    return originalOnRuntimeState(args);
  };

  await sleep(1400);

  // 持续故障下连续 20 次高频 observed：必须触发节流/退避，不得每次观测都忙重试。
  for (let i = 0; i < 20; i += 1) {
    const obs = await h.observed(session.sessionId);
    assert.equal(obs?.link?.state, 'offline');
  }
  assert.ok(errorCalls <= 2, `高频观测下持续故障不得忙重试，实际写入尝试 ${errorCalls} 次`);
  assert.equal(h.persistentSessions.list()[0].rounds[0].disconnectedAt, null);
  assert.equal(
    offlineFrames.filter((frame) => frame.data.session?.id === session.sessionId).length,
    1,
    '持续持久故障期间实时离线帧不受阻且不重复',
  );

  // 模拟看门狗持续轮询 30 次（3000ms）：有界指数退避下重试次数显著低于轮询次数。
  const callsBeforeWatchdog = errorCalls;
  for (let i = 0; i < 30; i += 1) {
    h.clock.value += 100;
    t.mock.timers.tick(100);
  }
  const watchdogRetries = errorCalls - callsBeforeWatchdog;
  assert.ok(watchdogRetries >= 1 && watchdogRetries <= 5, `30 次看门狗轮询下应呈指数退避而非忙重试，实际重试 ${watchdogRetries} 次`);
  assert.equal(h.persistentSessions.list()[0].rounds[0].disconnectedAt, null);

  // 非抛错但 accepted=false 返回也不得推进去重状态；随后存储恢复，越过封顶退避窗口后必须成功补记。
  failureMode = 'reject';
  h.clock.value += 5_000;
  await h.observed(session.sessionId);
  assert.equal(h.persistentSessions.list()[0].rounds[0].disconnectedAt, null, 'accepted=false 不得视为落盘成功');

  const callsBeforeRecovery = errorCalls;
  failureMode = 'ok';
  h.clock.value += 5_000;
  const recovered = await h.observed(session.sessionId);
  assert.equal(recovered?.link?.state, 'offline');
  assert.equal(errorCalls, callsBeforeRecovery + 1, '存储恢复并越过退避窗口后应恰好补记一次');
  const finalRound = h.persistentSessions.list()[0].rounds[0];
  assert.equal(typeof finalRound.disconnectedAt, 'number', '恢复补记后 disconnectedAt 必须落盘');
  assert.equal(finalRound.events.filter((e) => e.kind === 'disconnected').length, 1, '恢复补记后仅记录一次断线事件');

  // 补记成功后彻底去重，后续高频观测与看门狗都不再写入。
  for (let i = 0; i < 5; i += 1) {
    h.clock.value += 1000;
    t.mock.timers.tick(1000);
    await h.observed(session.sessionId);
  }
  assert.equal(errorCalls, callsBeforeRecovery + 1, '补记成功后不再重复写入');
  assert.equal(
    offlineFrames.filter((frame) => frame.data.session?.id === session.sessionId).length,
    1,
    '全程实时离线帧仍只发送一次',
  );
});
