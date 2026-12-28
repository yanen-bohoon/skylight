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

async function createTakeoverHost(t, { adapterMode = 'normal', settleFailMs = null, connectSettleMs = 100, withPersistent = false } = {}) {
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
