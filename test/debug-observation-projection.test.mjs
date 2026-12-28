/**
 * PR-A debug 会话观测投影：
 *
 * - 生产装配（真 debug-tool-service + 假 OpenOCD 进程 + 真 SessionRegistry/SerialLogService）
 *   打开 debug 会话后，sessions.list 与 /events sessions.reset 共用同一份观测数据源，
 *   增列 debugSessions 并合入 sessions 中同一条 debug 行（sessionId/deviceRef/probeRef/
 *   state/generation/cpu halt/link/占用/持有 agent）；
 * - 关闭后从 sessions.list 与 sessions.reset 消失；
 * - 断链/进程崩溃后投影按真实 link/进程证据标 offline/stale（对齐 PR #30 F1 字段口径）；
 * - debug open/close/状态变更发布 session.* 观测事件，已连接窗口重拉后实时增删行；
 * - /events since 重连回放对非 reset 帧复用与 live 相同的 frameVisibleTo 过滤，跨项目不泄露；
 * - open 初始化先发 session.opened 再允许 state 事件，不把初始化 state 误认控制事件；
 * - 挂总线首次重插/换回原板 refresh 原子更新 link 与双核，不残留 offline/stale；
 * - 组合回归覆盖挂总线拔插/换板/项目 since 重连回放（debug/串口/SSH closed）。
 * - 项目令牌只看到本项目 debug 会话（global 才列全部），且投影不含宿主路径/探针定位器；
 * - 替身 debug 服务与旧桩：没有观测接口时保持旧形状；有接口时同步过滤并合成只读行。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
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
import { createHostServer } from '../host/host-server.js';
import { ENDPOINTS, TOKEN_QUERY } from '../host/protocol.js';
import { GLOBAL_SCOPE, resolveScope } from '../host/project-scope.js';
import { observeSessionsWithDebug } from '../host/session-observation.js';
import { actionHarness, ROOT_TOKEN } from './action-harness.mjs';
import { WebSocket } from 'ws';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const T0 = 1_760_000_000_000;
const PROJECT_A = 'obs-project-a';
const PROJECT_B = 'obs-project-b';
const PROJECT_C = 'obs-project-c';
const MAC_A = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'CC:68:C7:8D:B4:0D';
const DEVICE_A = `esp32s3:${MAC_A}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const PROBE_A = `usb-jtag:${MAC_A}`;
const PROBE_B = `usb-jtag:${MAC_B}`;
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

async function createObservedHost(t, { adapterMode = 'normal', settleFailMs = null, connectSettleMs = 100, probeSource = null } = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'debug-observation-'));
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
    sshIdFactory: () => `obs-ssh-${++sshSeq}`,
  });
  const devices = createDeviceService({ now });
  const controlAuthorizer = createControlAuthorizer({ now });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN, now });
  const rawAdapters = new Set();
  const adapters = [];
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
    const adapter = {
      request: (request) => raw.request(request),
      close: () => raw.close(),
      stats: () => raw.stats(),
      output: () => raw.output(),
      diagnostics: () => raw.diagnostics(),
    };
    adapters.push(adapter);
    return adapter;
  };
  let debugTools = null;
  const snapshotOf = (scope) => {
    let listed = [];
    try {
      listed = sessions.listSessions({ scope });
    } catch {
      listed = [];
    }
    const observed = observeSessionsWithDebug(listed, debugTools, scope);
    return {
      sessions: observed.sessions,
      ...observed.debugSessions === null ? {} : { debugSessions: observed.debugSessions },
      projectKey: scope.level === 'project' ? scope.projectKey : null,
    };
  };
  const events = new HostEvents({ now, snapshot: snapshotOf });
  sessions.setEvents(events);
  debugTools = createDebugToolService({
    enabled: true,
    devices,
    env,
    now,
    registry,
    clientRegistry: clients,
    controlAuthorizer,
    events,
    enumerateProbes: typeof probeSource === 'function'
      ? probeSource
      : async () => [
        probeOf(MAC_A, PROBE_A),
        probeOf(MAC_B, PROBE_B),
      ],
    adapterFactory,
    requestTimeoutMs: 2000,
    openTimeoutMs: 8000,
    closeTimeoutMs: 500,
  });
  const harness = actionHarness({
    services: { sessions, debugTools, devices },
    clients,
    now,
    controlAuthorizer,
  });
  const tokenA = clients.register({ kind: 'mcp', projectKey: PROJECT_A, agent: 'agent-alpha' }).token;
  const tokenB = clients.register({ kind: 'mcp', projectKey: PROJECT_B, agent: 'agent-beta' }).token;
  const tokenC = clients.register({ kind: 'mcp', projectKey: PROJECT_C, agent: 'agent-gamma' }).token;
  const call = (action, params = {}, token = ROOT_TOKEN) => harness.call(action, params, { token });
  const debugAction = (toolAction, projectKey, params = {}, token = tokenA) => harness.dispatcher.dispatchDebug(
    {
      action: toolAction,
      params: { projectKey, ...params },
      client: { kind: 'mcp', pid: 1 },
    },
    { token },
  );
  const debug = (action, projectKey, params = {}, token = tokenA) => debugAction(
    'debug.session',
    projectKey,
    { action, ...params },
    token,
  );
  t.after(async () => {
    await debugTools.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
  });
  return {
    workDir, home, registry, sessions, debugTools, harness, events,
    clients, tokenA, tokenB, tokenC, call, debug, debugAction, rawAdapters, adapters,
  };
}

const obsFields = (entry, expected, agent) => {
  assert.equal(entry.sessionId, expected.sessionId);
  assert.equal(entry.devSessionId, expected.sessionId);
  assert.equal(entry.channelId, expected.channelId);
  assert.equal(entry.deviceRef, expected.deviceRef);
  assert.equal(entry.probeRef, expected.probeRef);
  assert.equal(entry.state, 'open');
  assert.equal(entry.generation, expected.generation);
  assert.equal(typeof entry.cpu?.state, 'string');
  assert.equal(entry.cpu.halted, entry.cpuHalted);
  assert.equal(typeof entry.cpu.halted, 'boolean');
  assert.equal(entry.link?.state, 'online');
  assert.equal(entry.occupancy, 'busy');
  assert.equal(entry.agent, agent);
  assert.equal(entry.owner?.actor, 'agent');
  assert.equal(entry.owner?.agent, agent);
  assert.equal(typeof entry.openedAt, 'number');
};

test('sessions.list 与 /events sessions.reset 共用观测投影：open 出现、关闭消失、跨项目脱敏', async (t) => {
  const h = await createObservedHost(t);
  const openA = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'obs-open-a',
  }, h.tokenA);
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const openB = await h.debug('open', PROJECT_B, {
    deviceRef: DEVICE_B, probeRef: PROBE_B, profileRef: 'esp32s3', requestId: 'obs-open-b',
  }, h.tokenB);
  assert.equal(openB.ok, true, JSON.stringify(openB));
  const sessionA = openA.value.session;
  const sessionB = openB.value.session;
  const expectedA = { ...sessionA, deviceRef: DEVICE_A, probeRef: PROBE_A };
  const expectedB = { ...sessionB, deviceRef: DEVICE_B, probeRef: PROBE_B };

  // global：两个项目的 debug 会话都在 sessions.list（debugSessions + 合入 sessions 行）。
  const globalListed = await h.call('sessions.list');
  assert.equal(globalListed.ok, true, JSON.stringify(globalListed));
  assert.equal(globalListed.value.projectKey, null);
  const globalDebug = globalListed.value.debugSessions;
  assert.deepEqual(
    globalDebug.map((entry) => entry.sessionId).sort(),
    [sessionA.sessionId, sessionB.sessionId].sort(),
  );
  const obsA = globalDebug.find((entry) => entry.sessionId === sessionA.sessionId);
  const obsB = globalDebug.find((entry) => entry.sessionId === sessionB.sessionId);
  obsFields(obsA, expectedA, 'agent-alpha');
  obsFields(obsB, expectedB, 'agent-beta');
  assert.equal('path' in obsA, false, '观测投影不含宿主路径字段');
  const serialized = JSON.stringify(globalListed.value);
  assert.equal(serialized.includes(h.workDir), false, '观测投影不含工作目录/宿主路径');
  assert.equal(serialized.includes('usb-jtag://'), false, '观测投影不含探针定位器');
  for (const expected of [expectedA, expectedB]) {
    const row = globalListed.value.sessions.find((entry) => entry.id === expected.sessionId);
    assert.ok(row, `合入 sessions 的 debug 行必须存在：${expected.sessionId}`);
    assert.equal(row.sessionType, 'debug');
    assert.equal(row.source, 'debug');
    assert.equal(row.deviceRef, expected.deviceRef);
    assert.equal(row.probeRef, expected.probeRef);
    assert.equal(row.state, 'open');
    assert.equal(row.generation, expected.generation);
    assert.equal(row.cpu.halted, row.cpuHalted);
    assert.equal(row.link.state, 'online');
    assert.equal(row.occupancy, 'busy');
    assert.equal(row.agent, expected === expectedA ? 'agent-alpha' : 'agent-beta');
    assert.equal('path' in row, false, '合入行也不得凭空出现宿主路径');
  }

  // 项目令牌：只看见本项目 debug 会话；无会话项目 C 得到空数组而非别人的条目。
  const listedA = await h.call('sessions.list', { projectKey: PROJECT_A }, h.tokenA);
  assert.equal(listedA.ok, true, JSON.stringify(listedA));
  assert.equal(listedA.value.projectKey, PROJECT_A);
  assert.deepEqual(listedA.value.debugSessions.map((entry) => entry.sessionId), [sessionA.sessionId]);
  assert.deepEqual(
    listedA.value.sessions.filter((entry) => entry.sessionType === 'debug').map((entry) => entry.id),
    [sessionA.sessionId],
  );
  const listedB = await h.call('sessions.list', { projectKey: PROJECT_B }, h.tokenB);
  assert.equal(listedB.ok, true, JSON.stringify(listedB));
  assert.equal(listedB.value.projectKey, PROJECT_B);
  assert.deepEqual(listedB.value.debugSessions.map((entry) => entry.sessionId), [sessionB.sessionId]);
  assert.deepEqual(
    listedB.value.sessions.filter((entry) => entry.sessionType === 'debug').map((entry) => entry.id),
    [sessionB.sessionId],
  );
  const listedC = await h.call('sessions.list', { projectKey: PROJECT_C }, h.tokenC);
  assert.equal(listedC.ok, true, JSON.stringify(listedC));
  assert.equal(listedC.value.projectKey, PROJECT_C);
  assert.deepEqual(listedC.value.debugSessions, []);
  assert.equal(listedC.value.sessions.some((entry) => entry.sessionType === 'debug'), false);

  // /events sessions.reset：首帧与 sessions.list 同一份数据源、同样按 scope 过滤。
  const [resetGlobal] = h.events.subscribe({ scope: GLOBAL_SCOPE });
  assert.equal(resetGlobal.type, 'sessions.reset');
  assert.equal(resetGlobal.data.projectKey, null);
  assert.deepEqual(
    resetGlobal.data.debugSessions.map((entry) => entry.sessionId).sort(),
    [sessionA.sessionId, sessionB.sessionId].sort(),
  );
  obsFields(resetGlobal.data.debugSessions.find((entry) => entry.sessionId === sessionA.sessionId), expectedA, 'agent-alpha');
  assert.deepEqual(
    resetGlobal.data.sessions.filter((entry) => entry.sessionType === 'debug').map((entry) => entry.id).sort(),
    [sessionA.sessionId, sessionB.sessionId].sort(),
  );
  assert.equal(JSON.stringify(resetGlobal.data).includes(h.workDir), false);
  const scopeA = h.clients.scopeOf(h.tokenA);
  const [resetA] = h.events.subscribe({ scope: scopeA });
  assert.equal(resetA.data.projectKey, PROJECT_A);
  assert.deepEqual(resetA.data.debugSessions.map((entry) => entry.sessionId), [sessionA.sessionId]);
  assert.deepEqual(
    resetA.data.sessions.filter((entry) => entry.sessionType === 'debug').map((entry) => entry.id),
    [sessionA.sessionId],
  );
  const [resetC] = h.events.subscribe({ scope: h.clients.scopeOf(h.tokenC) });
  assert.deepEqual(resetC.data.debugSessions, []);
  assert.equal(resetC.data.sessions.some((entry) => entry.sessionType === 'debug'), false);

  // 关闭 A：sessions.list 与 sessions.reset 里 A 同时消失，B 仍在。
  const closedA = await h.debug('close', PROJECT_A, {
    devSessionId: sessionA.devSessionId, generation: sessionA.generation, reason: 'obs-close-a',
  }, h.tokenA);
  assert.equal(closedA.ok, true, JSON.stringify(closedA));
  const afterCloseList = await h.call('sessions.list');
  assert.equal(afterCloseList.ok, true, JSON.stringify(afterCloseList));
  assert.deepEqual(afterCloseList.value.debugSessions.map((entry) => entry.sessionId), [sessionB.sessionId]);
  assert.equal(afterCloseList.value.sessions.some((entry) => entry.id === sessionA.sessionId), false);
  assert.equal(afterCloseList.value.sessions.some((entry) => entry.id === sessionB.sessionId), true);
  const [resetAfterClose] = h.events.subscribe({ scope: GLOBAL_SCOPE });
  assert.deepEqual(resetAfterClose.data.debugSessions.map((entry) => entry.sessionId), [sessionB.sessionId]);
  assert.equal(resetAfterClose.data.sessions.some((entry) => entry.id === sessionA.sessionId), false);

  // 关闭 B：列表与 reset 都不再出现任何 debug 会话。
  const closedB = await h.debug('close', PROJECT_B, {
    devSessionId: sessionB.devSessionId, generation: sessionB.generation, reason: 'obs-close-b',
  }, h.tokenB);
  assert.equal(closedB.ok, true, JSON.stringify(closedB));
  const emptyList = await h.call('sessions.list');
  assert.equal(emptyList.ok, true, JSON.stringify(emptyList));
  assert.deepEqual(emptyList.value.debugSessions, []);
  assert.equal(emptyList.value.sessions.some((entry) => entry.sessionType === 'debug'), false);
  const [resetEmpty] = h.events.subscribe({ scope: GLOBAL_SCOPE });
  assert.deepEqual(resetEmpty.data.debugSessions, []);
  assert.equal(resetEmpty.data.sessions.some((entry) => entry.sessionType === 'debug'), false);
});

test('替身 debug 服务：观测接口缺失保持旧形状；有接口时按 scope 过滤并合成只读行', () => {
  const base = [{ id: 'serial-1', sessionType: 'serial', project: PROJECT_A, state: 'open' }];
  const legacy = observeSessionsWithDebug(base, {}, resolveScope({ level: 'project', projectKey: PROJECT_A }));
  assert.equal(legacy.debugSessions, null);
  assert.equal(legacy.sessions, base, '无观测接口时原样返回 sessions，旧测试严格形状不变');

  const observationA = {
    sessionId: 'dbg-os-1',
    devSessionId: 'dbg-os-1',
    channelId: 'dbg-os-1:debug',
    projectKey: PROJECT_A,
    deviceRef: DEVICE_A,
    probeRef: PROBE_A,
    state: 'open',
    generation: 2,
    cpu: { state: 'halted', halted: true, source: 'openocd', observedAt: T0 },
    cpuHalted: true,
    link: { state: 'online', source: 'openocd' },
    occupancy: 'busy',
    agent: 'agent-alpha',
    owner: { actor: 'agent', kind: 'cli', agent: 'agent-alpha' },
    openedAt: T0,
    observedAt: T0,
  };
  const observationB = {
    ...observationA,
    sessionId: 'dbg-os-2',
    devSessionId: 'dbg-os-2',
    channelId: 'dbg-os-2:debug',
    projectKey: PROJECT_B,
    deviceRef: DEVICE_B,
    probeRef: PROBE_B,
    agent: 'agent-beta',
    owner: { actor: 'agent', kind: 'cli', agent: 'agent-beta' },
  };
  const stub = {
    listSessionObservations({ scope }) {
      assert.ok(scope && (scope.level === 'global' || scope.level === 'project'));
      return [observationA, observationB];
    },
  };
  const scopedA = observeSessionsWithDebug(base, stub, resolveScope({ level: 'project', projectKey: PROJECT_A }));
  assert.deepEqual(scopedA.debugSessions.map((entry) => entry.sessionId), ['dbg-os-1']);
  assert.equal(scopedA.sessions.some((entry) => entry.id === 'serial-1'), true);
  const synthesized = scopedA.sessions.find((entry) => entry.id === 'dbg-os-1');
  assert.ok(synthesized, 'Registry 缺席时也要补出只读 debug 行');
  assert.equal(synthesized.sessionType, 'debug');
  assert.equal(synthesized.source, 'debug');
  assert.equal(synthesized.deviceRef, DEVICE_A);
  assert.equal(synthesized.probeRef, PROBE_A);
  assert.equal(synthesized.state, 'open');
  assert.equal(synthesized.generation, 2);
  assert.deepEqual(synthesized.cpu, observationA.cpu);
  assert.equal(synthesized.cpuHalted, true);
  assert.deepEqual(synthesized.link, observationA.link);
  assert.equal(synthesized.occupancy, 'busy');
  assert.equal(synthesized.agent, 'agent-alpha');
  assert.equal(synthesized.active, false);
  assert.equal(synthesized.unread, false);
  assert.equal('path' in synthesized, false);
  assert.equal(scopedA.sessions.some((entry) => entry.id === 'dbg-os-2'), false, '项目 A 看不到项目 B');

  const scopedB = observeSessionsWithDebug([], stub, resolveScope({ level: 'project', projectKey: PROJECT_B }));
  assert.deepEqual(scopedB.debugSessions.map((entry) => entry.sessionId), ['dbg-os-2']);
  assert.deepEqual(scopedB.sessions.map((entry) => entry.id), ['dbg-os-2']);

  const global = observeSessionsWithDebug([], stub, GLOBAL_SCOPE);
  assert.deepEqual(global.debugSessions.map((entry) => entry.sessionId), ['dbg-os-1', 'dbg-os-2']);
  assert.deepEqual(global.sessions.map((entry) => entry.id), ['dbg-os-1', 'dbg-os-2']);
});

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

const waitUntil = async (predicate, { timeoutMs = 4000, intervalMs = 25, label = 'condition' } = {}) => {
  const startedAt = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(intervalMs);
  }
};

const findDebugRow = (listed, sessionId) => {
  const observation = listed.value.debugSessions.find((entry) => entry.sessionId === sessionId);
  const row = listed.value.sessions.find((entry) => entry.id === sessionId);
  assert.ok(observation, `missing debug observation ${sessionId}`);
  assert.ok(row, `missing merged debug row ${sessionId}`);
  return { observation, row, reset: null };
};

test('断链/进程崩溃后观测投影离线且 stale（对齐 PR #30 F1 证据口径）', async (t) => {
  for (const scenario of [
    // 进程退出时 OS 可能先关闭 Tcl socket，适配器锁存的 linkFailed=tcl-link-closed 是同一离线证据；
    // 断链例进程随后也被适配器回收，两者都以真实 link/进程 evidence 判 offline/stale。
    { mode: 'crash-during-settle', reason: 'tcl-link-closed', adapterOffline: (stats) => stats.processes === 0 },
    { mode: 'link-drop-settle', reason: 'tcl-link-closed', adapterOffline: (stats) => stats.linkFailed === 'tcl-link-closed' },
  ]) {
    const h = await createObservedHost(t, {
      adapterMode: scenario.mode,
      settleFailMs: 850,
      connectSettleMs: 100,
    });
    const opened = await h.debug('open', PROJECT_A, {
      deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: `obs-${scenario.mode}`,
    }, h.tokenA);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const session = opened.value.session;

    // 打开在 100ms settle 后成功；850ms 时注入故障；1400ms 时必须已被适配器观测到。
    await sleep(1400);
    const stats = [...h.rawAdapters][0].stats();
    assert.equal(scenario.adapterOffline(stats), true, `${scenario.mode} fixture did not trip: ${JSON.stringify(stats)}`);

    const listed = await h.call('sessions.list');
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const { observation, row } = findDebugRow(listed, session.sessionId);
    for (const [label, entry] of [['debugSessions', observation], ['sessions row', row]]) {
      assert.equal(entry.state, 'open', `${scenario.mode} ${label} 不自动关闭会话`);
      assert.equal(entry.stale, true, `${scenario.mode} ${label} 必须标 stale`);
      assert.equal(entry.link?.state, 'offline', `${scenario.mode} ${label} link 必须离线: ${JSON.stringify(entry.link)}`);
      assert.equal(entry.link?.reason, scenario.reason, `${scenario.mode} ${label} reason`);
      assert.equal(entry.link?.source, 'openocd', `${scenario.mode} ${label} source`);
      assert.equal(entry.cpu?.state, 'unknown', `${scenario.mode} ${label} cpu 必须 stale/unknown`);
      assert.equal(entry.cpu?.stale, true, `${scenario.mode} ${label} cpu.stale`);
      assert.equal(entry.cpu?.reason, scenario.reason, `${scenario.mode} ${label} cpu.reason`);
      assert.equal(entry.cpuHalted, false, `${scenario.mode} ${label} 不得冒充 halted`);
      assert.equal(typeof entry.cpu?.observedAt, 'number', `${scenario.mode} ${label} 保留上次观测时间`);
    }

    const [reset] = h.events.subscribe({ scope: GLOBAL_SCOPE });
    const resetObservation = reset.data.debugSessions.find((entry) => entry.sessionId === session.sessionId);
    const resetRow = reset.data.sessions.find((entry) => entry.id === session.sessionId);
    assert.equal(resetObservation?.link?.state, 'offline', `${scenario.mode} reset debugSessions 离线`);
    assert.equal(resetObservation?.link?.reason, scenario.reason, `${scenario.mode} reset reason`);
    assert.equal(resetObservation?.stale, true, `${scenario.mode} reset stale`);
    assert.equal(resetObservation?.cpu?.stale, true, `${scenario.mode} reset cpu stale`);
    assert.equal(resetRow?.link?.state, 'offline', `${scenario.mode} reset sessions 行离线`);
    assert.equal(resetRow?.stale, true, `${scenario.mode} reset sessions 行 stale`);

    const closed = await h.debug('close', PROJECT_A, {
      devSessionId: session.devSessionId, generation: session.generation, reason: 'obs-offline-close',
    }, h.tokenA);
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }
});

test('适配器看门狗：真实崩溃/断链无需 sessions.list/reset 即推送 offline/stale（旧红新绿）', async (t) => {
  for (const scenario of [
    { mode: 'crash-during-settle', reason: 'tcl-link-closed' },
    { mode: 'link-drop-settle', reason: 'tcl-link-closed' },
  ]) {
    const h = await createObservedHost(t, {
      adapterMode: scenario.mode,
      settleFailMs: 850,
      connectSettleMs: 100,
    });
    const stateFrames = [];
    const unsubscribe = h.events.onFrame((frame) => {
      if (frame.type === 'session.state') stateFrames.push(frame);
    });
    t.after(() => unsubscribe());
    const opened = await h.debug('open', PROJECT_A, {
      deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: `obs-watchdog-${scenario.mode}`,
    }, h.tokenA);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const session = opened.value.session;

    // 模拟已连接窗口：不调用 sessions.list / /events reset，只等看门狗主动发离线状态帧。
    const offlineFrame = await waitUntil(() => stateFrames.find((frame) => (
      frame.data.session?.id === session.sessionId
      && frame.data.session?.link?.state === 'offline'
    )), { timeoutMs: 6000, label: `${scenario.mode} watchdog offline session.state` });
    const projected = offlineFrame.data.session;
    assert.equal(offlineFrame.data.cause, scenario.reason, `${scenario.mode} cause`);
    assert.equal(projected.state, 'open', `${scenario.mode} 不自动关闭会话`);
    assert.equal(projected.presence, 'offline', `${scenario.mode} presence`);
    assert.equal(projected.link?.state, 'offline', `${scenario.mode} link 离线`);
    assert.equal(projected.link?.reason, scenario.reason, `${scenario.mode} link reason`);
    assert.equal(projected.link?.source, 'openocd', `${scenario.mode} link source`);
    assert.equal(projected.stale, true, `${scenario.mode} stale`);
    assert.equal(projected.cpu?.state, 'unknown', `${scenario.mode} cpu unknown`);
    assert.equal(projected.cpu?.stale, true, `${scenario.mode} cpu stale`);
    assert.equal(projected.cpu?.reason, scenario.reason, `${scenario.mode} cpu reason`);
    assert.equal(projected.cpuHalted, false, `${scenario.mode} 不得冒充 halted`);

    // 窗口收到事件后重拉 sessions.list：与看门狗帧同一份 offline/stale 投影。
    const listed = await h.call('sessions.list');
    assert.equal(listed.ok, true, JSON.stringify(listed));
    const { observation, row } = findDebugRow(listed, session.sessionId);
    for (const [label, entry] of [['debugSessions', observation], ['sessions row', row]]) {
      assert.equal(entry.state, 'open', `${scenario.mode} ${label} 保持 open`);
      assert.equal(entry.stale, true, `${scenario.mode} ${label} stale`);
      assert.equal(entry.link?.state, 'offline', `${scenario.mode} ${label} link 离线`);
      assert.equal(entry.link?.reason, scenario.reason, `${scenario.mode} ${label} reason`);
      assert.equal(entry.cpu?.state, 'unknown', `${scenario.mode} ${label} cpu unknown`);
      assert.equal(entry.cpu?.stale, true, `${scenario.mode} ${label} cpu stale`);
      assert.equal(entry.cpuHalted, false, `${scenario.mode} ${label} 不得冒充 halted`);
    }

    // 看门狗按签名去重：同一离线状态不重复推送。
    const offlineFramesForSession = () => stateFrames.filter((frame) => (
      frame.data.session?.id === session.sessionId && frame.data.session?.link?.state === 'offline'
    )).length;
    assert.equal(offlineFramesForSession(), 1, `${scenario.mode} 离线帧只推一次`);
    const countAfterOffline = stateFrames.length;
    await sleep(250);
    assert.equal(stateFrames.length, countAfterOffline, `${scenario.mode} 无重复状态帧`);

    // 关闭后看门狗停止，不再为已移除会话推送状态帧。
    const closed = await h.debug('close', PROJECT_A, {
      devSessionId: session.devSessionId, generation: session.generation, reason: `obs-watchdog-close-${scenario.mode}`,
    }, h.tokenA);
    assert.equal(closed.ok, true, JSON.stringify(closed));
    const countAfterClose = stateFrames.length;
    await sleep(250);
    assert.equal(stateFrames.length, countAfterClose, `${scenario.mode} 关闭后看门狗不再发帧`);
  }
});

test('适配器看门狗：人工 halt/resume 预检先记录离线后下一轮补推恰好一帧（tick 顺序回归）', async (t) => {
  const h = await createObservedHost(t);
  // 只接管 setInterval，用 tick 确定性控制看门狗轮询顺序；适配器/子进程仍走真实异步。
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());
  const stateFrames = [];
  const unsubscribe = h.events.onFrame((frame) => {
    if (frame.type === 'session.state') stateFrames.push(frame);
  });
  t.after(() => unsubscribe());

  const opened = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'obs-preflight-open',
  }, h.tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  const takeOver = (op, requestId) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId: session.sessionId, generation: session.generation, requestId,
  });
  const acquired = await takeOver('acquire', 'obs-preflight-acquire');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  // 断链：适配器只暴露真实离线证据，不先走看门狗 tick，也不查 sessions.list/reset。
  const adapter = h.adapters.at(-1);
  assert.ok(adapter, '会话已装配适配器');
  adapter.stats = () => ({ processes: 0, failed: true, linkFailed: 'tcl-link-closed' });
  stateFrames.length = 0;

  const offlineFramesForSession = () => stateFrames.filter((frame) => (
    frame.data.session?.id === session.sessionId && frame.data.session?.link?.state === 'offline'
  ));

  // 断链后、下一轮 tick 前，人工控制预检先调 linkEvidenceOf：先把 offline/stale 写进 record 并直接
  // 返回 disconnected，不发布 session.state；随后 resume 预检命中已记录离线，同样不发布。
  for (const [op, requestId] of [['halt', 'obs-preflight-halt'], ['resume', 'obs-preflight-resume']]) {
    const denied = await takeOver(op, requestId);
    assert.equal(denied.ok, false, `${op}: ${JSON.stringify(denied)}`);
    assert.equal(denied.error.code, 'disconnected', `${op} preflight code`);
    assert.equal(denied.error.details.reason, 'link-offline', `${op} preflight reason`);
    assert.equal(offlineFramesForSession().length, 0, `${op} 预检阶段不得发离线帧`);
  }

  // 下一轮 tick 必须按“待发布状态 vs 已送达签名”补发恰好一帧 offline/stale。
  t.mock.timers.tick(100);
  const offlineFrames = offlineFramesForSession();
  assert.equal(offlineFrames.length, 1, '下一轮看门狗补推恰好一帧离线状态');
  const frame = offlineFrames[0];
  const projected = frame.data.session;
  assert.equal(frame.data.cause, 'tcl-link-closed');
  assert.equal(projected.state, 'open', '不自动关闭会话');
  assert.equal(projected.presence, 'offline', 'presence');
  assert.equal(projected.link?.state, 'offline', 'link 离线');
  assert.equal(projected.link?.reason, 'tcl-link-closed', 'link reason');
  assert.equal(projected.link?.source, 'openocd', 'link source');
  assert.equal(projected.stale, true, 'stale');
  assert.equal(projected.cpu?.state, 'unknown', 'cpu unknown');
  assert.equal(projected.cpu?.stale, true, 'cpu stale');
  assert.equal(projected.cpu?.reason, 'tcl-link-closed', 'cpu reason');
  assert.equal(projected.cpuHalted, false, '不得冒充 halted');
  assert.equal(stateFrames.length, 1, '离线状态只有一帧');

  // 继续轮询同一离线状态不重复推送。
  for (let i = 0; i < 5; i += 1) t.mock.timers.tick(100);
  assert.equal(offlineFramesForSession().length, 1, '继续轮询不重复推送离线帧');
  assert.equal(stateFrames.length, 1, '无额外状态帧');

  const closed = await takeOver('close', 'obs-preflight-close');
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const countAfterClose = stateFrames.length;
  t.mock.timers.tick(500);
  assert.equal(stateFrames.length, countAfterClose, '关闭后看门狗停止');
});

test('适配器看门狗：发布失败不推进已发签名，下一轮重试补推', async (t) => {
  const h = await createObservedHost(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());
  const stateFrames = [];
  const unsubscribe = h.events.onFrame((frame) => {
    if (frame.type === 'session.state') stateFrames.push(frame);
  });
  t.after(() => unsubscribe());

  const opened = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'obs-retry-open',
  }, h.tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  const adapter = h.adapters.at(-1);
  adapter.stats = () => ({ processes: 0, failed: true, linkFailed: 'tcl-link-closed' });
  stateFrames.length = 0;

  // 第一次发布抛错被吞掉：不推进 lastEventSignature，下一轮 tick 再补发。
  const originalPublish = h.events.publish;
  h.events.publish = () => { throw new Error('injected publish failure'); };
  t.mock.timers.tick(100);
  assert.equal(stateFrames.length, 0, '发布失败当轮没有送达帧');
  h.events.publish = originalPublish;
  t.mock.timers.tick(100);
  const offlineFrames = stateFrames.filter((frame) => (
    frame.data.session?.id === session.sessionId && frame.data.session?.link?.state === 'offline'
  ));
  assert.equal(offlineFrames.length, 1, '失败后的下一轮重试补推一帧');
  assert.equal(offlineFrames[0].data.cause, 'tcl-link-closed');
  t.mock.timers.tick(100);
  assert.equal(stateFrames.length, 1, '补推成功后再轮询不重复');

  const closed = await h.debug('close', PROJECT_A, {
    devSessionId: session.devSessionId, generation: session.generation, reason: 'obs-retry-close',
  }, h.tokenA);
  assert.equal(closed.ok, true, JSON.stringify(closed));
});

test('已连接窗口：debug open/close/状态变更事件驱动实时增删行（旧红新绿）', async (t) => {
  const h = await createObservedHost(t);
  const windowState = { frames: [], listed: null, pending: [] };
  const unsubscribe = h.events.onFrame((frame) => {
    windowState.frames.push(frame);
    if (frame.type === 'session.opened' || frame.type === 'session.closed' || frame.type === 'session.state') {
      // 与 Rune host_source.rs 相同：任一 session.* 事件触发 sessions.list 重拉。
      windowState.pending.push(h.call('sessions.list').then((listed) => {
        windowState.listed = listed;
      }));
    }
  });
  t.after(() => unsubscribe());
  const [initial] = h.events.subscribe({ scope: GLOBAL_SCOPE });
  windowState.listed = { ok: true, value: initial.data };
  assert.equal(initial.data.sessions.some((entry) => entry.sessionType === 'debug'), false);

  const flushWindow = async () => {
    const pending = windowState.pending.splice(0);
    await Promise.all(pending);
    assert.equal(windowState.listed.ok, true, JSON.stringify(windowState.listed));
  };

  const opened = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'obs-window-open',
  }, h.tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  assert.ok(
    windowState.frames.some((frame) => frame.type === 'session.opened' && frame.data.session?.id === session.sessionId),
    `open 必须发 session.opened: ${JSON.stringify(windowState.frames.map((frame) => frame.type))}`,
  );
  assert.deepEqual(
    windowState.frames.map((frame) => frame.type),
    ['session.opened'],
    'open 初始化只发 session.opened，updateCore 不得抢在 opened 前发 state',
  );
  await flushWindow();
  const afterOpen = windowState.listed.value.sessions.find((entry) => entry.id === session.sessionId);
  assert.ok(afterOpen, '已连窗口在 debug open 后应出现该行');
  assert.equal(afterOpen.sessionType, 'debug');
  assert.equal(windowState.listed.value.debugSessions.some((entry) => entry.sessionId === session.sessionId), true);

  // 状态变更：halt/resume 后发 session.state，窗口重拉看到最新 cpu 状态。
  const action = afterOpen.cpu?.state === 'running' ? 'halt' : 'resume';
  const control = await h.debugAction('debug.control', PROJECT_A, {
    action,
    devSessionId: session.devSessionId,
    generation: session.generation,
    requestId: `obs-window-${action}`,
  }, h.tokenA);
  assert.equal(control.ok, true, JSON.stringify(control));
  assert.ok(
    windowState.frames.some((frame) => frame.type === 'session.state' && frame.data.session?.id === session.sessionId),
    `状态变更必须发 session.state: ${JSON.stringify(windowState.frames.map((frame) => frame.type))}`,
  );
  await flushWindow();
  const afterState = windowState.listed.value.sessions.find((entry) => entry.id === session.sessionId);
  assert.equal(afterState.cpu?.state, control.value.after ?? (action === 'halt' ? 'halted' : 'running'));

  const closed = await h.debug('close', PROJECT_A, {
    devSessionId: session.devSessionId, generation: session.generation, reason: 'obs-window-close',
  }, h.tokenA);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const closedFrame = windowState.frames.find((frame) => frame.type === 'session.closed' && frame.data.id === session.sessionId);
  assert.ok(closedFrame, `close 必须发 session.closed: ${JSON.stringify(windowState.frames.map((frame) => frame.type))}`);
  assert.equal(closedFrame.data.projectKey, PROJECT_A, '关闭帧保留项目归属供项目级订阅过滤');
  await flushWindow();
  assert.equal(windowState.listed.value.sessions.some((entry) => entry.id === session.sessionId), false, '已连窗口在 debug close 后应移除该行');
  assert.equal(windowState.listed.value.debugSessions.some((entry) => entry.sessionId === session.sessionId), false);
});


test('跨项目 since 重连回放复用作用域过滤：B 不得收到 A 的 debug 帧（旧红新绿）', async (t) => {
  const h = await createObservedHost(t);
  const host = createHostServer({
    clientRegistry: h.clients,
    events: h.events,
    service: h.sessions,
    port: 0,
  });
  t.after(async () => {
    await host.close().catch(() => {});
  });
  const port = await host.listen();
  // 先入一条不属于任何注册会话的哨兵帧，使 since 落在回放环范围内（floor=1）；
  // 作用域过滤会把哨兵和 A 项目帧一起挡在项目 B 之外。
  h.events.publish('session.unread', { id: 'replay-seed-outside-registry', unread: false });
  const since = h.events.head;

  const opened = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'obs-replay-open',
  }, h.tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  const listed = await h.call('sessions.list');
  const row = listed.value.sessions.find((entry) => entry.id === session.sessionId);
  const firstAction = row?.cpu?.state === 'running' ? 'halt' : 'resume';
  const secondAction = firstAction === 'halt' ? 'resume' : 'halt';
  for (const [index, action] of [firstAction, secondAction].entries()) {
    const control = await h.debugAction('debug.control', PROJECT_A, {
      action,
      devSessionId: session.devSessionId,
      generation: session.generation,
      requestId: `obs-replay-${action}-${index}`,
    }, h.tokenA);
    assert.equal(control.ok, true, `${action} failed: ${JSON.stringify(control)}`);
  }
  const closed = await h.debug('close', PROJECT_A, {
    devSessionId: session.devSessionId, generation: session.generation, reason: 'obs-replay-close',
  }, h.tokenA);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.ok(h.events.head > since, 'A 的事件已入环，回放窗口必须覆盖');

  const collectReplay = (token, replaySince) => new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${encodeURIComponent(token)}&since=${replaySince}`,
    );
    const frames = [];
    let timer = null;
    const finish = () => {
      if (timer !== null) clearTimeout(timer);
      try { ws.terminate(); } catch { /* closed */ }
      resolve(frames);
    };
    ws.on('message', (raw) => {
      frames.push(JSON.parse(String(raw)));
      if (timer === null) timer = setTimeout(finish, 150);
    });
    ws.on('error', (error) => {
      if (timer !== null) clearTimeout(timer);
      reject(error);
    });
  });

  // 项目 B 带 since 重连：reset 后不得收到任何 A 项目的 debug 回放帧。
  const framesB = await collectReplay(h.tokenB, since);
  assert.equal(framesB[0]?.type, 'sessions.reset', `B 首帧必须 reset: ${JSON.stringify(framesB.map((f) => f.type))}`);
  assert.equal(framesB.length, 1, `B 不得收到 A 的回放帧: ${JSON.stringify(framesB.map((f) => `${f.seq}:${f.type}`))}`);
  assert.equal(framesB[0].data.debugSessions.some((entry) => entry.sessionId === session.sessionId), false);
  assert.equal(framesB[0].data.sessions.some((entry) => entry.id === session.sessionId), false);
  const leakedB = JSON.stringify(framesB);
  for (const secret of [session.sessionId, MAC_A, PROBE_A, 'agent-alpha', PROJECT_A]) {
    assert.equal(leakedB.includes(secret), false, `B 的 reset/回放不得泄露 ${secret}`);
  }

  // 项目 A 带同一 since 重连：应收到自己的 open/state/closed 回放，证明过滤不是一刀切。
  const framesA = await collectReplay(h.tokenA, since);
  assert.equal(framesA[0]?.type, 'sessions.reset');
  const replayA = framesA.filter((frame) => frame.type !== 'sessions.reset');
  const typesA = replayA.map((frame) => frame.type);
  assert.ok(typesA.includes('session.opened'), `A 应收到 session.opened 回放: ${JSON.stringify(typesA)}`);
  assert.ok(typesA.includes('session.state'), `A 应收到 session.state 回放: ${JSON.stringify(typesA)}`);
  assert.ok(typesA.includes('session.closed'), `A 应收到 session.closed 回放: ${JSON.stringify(typesA)}`);
  assert.equal(replayA.every((frame) => frame.seq > since), true, '回放帧 seq 必须在 since 之后');
  const openedReplay = replayA.find((frame) => frame.type === 'session.opened');
  assert.equal(openedReplay.data.session.id, session.sessionId);
  const closedReplay = replayA.find((frame) => frame.type === 'session.closed');
  assert.equal(closedReplay.data.id, session.sessionId);
});


test('PR #30 协同：同口换板 state 刷新 offline/stale 同步到观测投影与 reset，且投影不泄露身份明细', async (t) => {
  let probes = [probeOf(MAC_A, PROBE_A), probeOf(MAC_B, PROBE_B)];
  const h = await createObservedHost(t, { probeSource: async () => probes });
  const opened = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'obs-swap-open',
  }, h.tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;

  const online = await h.debugAction('debug.session', PROJECT_A, {
    action: 'state', devSessionId: session.devSessionId, generation: session.generation, refresh: true,
  }, h.tokenA);
  assert.equal(online.ok, true, JSON.stringify(online));
  assert.equal(online.value.link.state, 'online', JSON.stringify(online.value.link));

  // PR #30 F1：同一 probeRef 换成另一块板（枚举 MAC 变化）→ 旧会话 refresh 必须 offline/stale。
  probes = [probeOf(MAC_B, PROBE_A)];
  const swapped = await h.debugAction('debug.session', PROJECT_A, {
    action: 'state', devSessionId: session.devSessionId, generation: session.generation, refresh: true,
  }, h.tokenA);
  assert.equal(swapped.ok, true, JSON.stringify(swapped));
  assert.equal(swapped.value.stale, true, JSON.stringify(swapped.value));
  assert.equal(swapped.value.link.state, 'offline', JSON.stringify(swapped.value.link));
  assert.equal(swapped.value.link.reason, 'identity-changed', JSON.stringify(swapped.value.link));
  assert.equal(swapped.value.link.source, 'system-enumeration', JSON.stringify(swapped.value.link));
  const swappedCore0 = swapped.value.cores.find((core) => core.core === 0);
  assert.equal(swappedCore0.state, 'unknown', JSON.stringify(swappedCore0));
  assert.equal(swappedCore0.stale, true, JSON.stringify(swappedCore0));
  assert.equal(swappedCore0.reason, 'identity-changed', JSON.stringify(swappedCore0));

  const listed = await h.call('sessions.list');
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const { observation, row } = findDebugRow(listed, session.sessionId);
  for (const [label, entry] of [['debugSessions', observation], ['sessions row', row]]) {
    assert.equal(entry.state, 'open', `${label} 换板离线不自动关闭`);
    assert.equal(entry.stale, true, `${label} 必须 stale`);
    assert.equal(entry.link?.state, 'offline', `${label} link 仍须离线: ${JSON.stringify(entry.link)}`);
    assert.equal(entry.link?.reason, 'identity-changed', `${label} link.reason`);
    assert.equal(entry.link?.source, 'system-enumeration', `${label} link.source`);
    assert.equal(entry.cpu?.state, 'unknown', `${label} cpu`);
    assert.equal(entry.cpu?.stale, true, `${label} cpu.stale`);
    assert.equal(entry.cpu?.reason, 'identity-changed', `${label} cpu.reason`);
    assert.equal(entry.cpuHalted, false, `${label} 不得冒充 halted`);
    // 7627–7643 白名单：观测投影不吃 #30 的 identityChanged/observedMac 明细。
    assert.equal(Object.hasOwn(entry.link ?? {}, 'observedMac'), false, `${label} 不得透传 observedMac`);
    assert.equal(Object.hasOwn(entry.link ?? {}, 'identityChanged'), false, `${label} 不得透传 identityChanged`);
  }
  assert.equal(JSON.stringify(listed.value).toLowerCase().includes(MAC_B.toLowerCase()), false, '观测投影不得泄露未授权/新板 MAC');

  const [reset] = h.events.subscribe({ scope: GLOBAL_SCOPE });
  const resetObservation = reset.data.debugSessions.find((entry) => entry.sessionId === session.sessionId);
  const resetRow = reset.data.sessions.find((entry) => entry.id === session.sessionId);
  for (const [label, entry] of [['reset debugSessions', resetObservation], ['reset sessions row', resetRow]]) {
    assert.equal(entry?.stale, true, `${label} 换板后 reset 必须 stale`);
    assert.equal(entry?.link?.state, 'offline', `${label} 换板后 reset link 离线`);
    assert.equal(entry?.link?.reason, 'identity-changed', `${label} 换板后 reset reason`);
    assert.equal(entry?.cpu?.stale, true, `${label} 换板后 reset cpu stale`);
    assert.equal(Object.hasOwn(entry?.link ?? {}, 'observedMac'), false, `${label} 不得透传 observedMac`);
    assert.equal(Object.hasOwn(entry?.link ?? {}, 'identityChanged'), false, `${label} 不得透传 identityChanged`);
  }

  const closed = await h.debug('close', PROJECT_A, {
    devSessionId: session.devSessionId, generation: session.generation, reason: 'obs-swap-close',
  }, h.tokenA);
  assert.equal(closed.ok, true, JSON.stringify(closed));
});


test('挂总线首次重插 refresh 原子更新 link/双核后再发状态事件（旧红新绿）', async (t) => {
  let probes = [probeOf(MAC_A, PROBE_A)];
  const h = await createObservedHost(t, { probeSource: async () => probes });
  const frames = [];
  const unsubscribe = h.events.onFrame((frame) => frames.push(frame));
  t.after(() => unsubscribe());

  const opened = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'obs-replug-open',
  }, h.tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  const refresh = () => h.debugAction('debug.session', PROJECT_A, {
    action: 'state', devSessionId: session.devSessionId, generation: session.generation, refresh: true,
  }, h.tokenA);

  const baseline = await refresh();
  assert.equal(baseline.ok, true, JSON.stringify(baseline));
  assert.equal(baseline.value.link.state, 'online', JSON.stringify(baseline.value.link));

  // 挂总线拔掉设备：离线事实落盘。
  probes = [];
  const offline = await refresh();
  assert.equal(offline.ok, true, JSON.stringify(offline));
  assert.equal(offline.value.link.state, 'offline', JSON.stringify(offline.value.link));
  assert.equal(offline.value.stale, true, JSON.stringify(offline.value));
  const offlineCore0 = offline.value.cores.find((core) => core.core === 0);
  assert.equal(offlineCore0.state, 'unknown');
  assert.equal(offlineCore0.stale, true);

  // 挂总线首次重插：一次 refresh 必须原子完成 link + 双核恢复，不得被旧 offline 回写污染。
  probes = [probeOf(MAC_A, PROBE_A)];
  frames.length = 0;
  const replug = await refresh();
  assert.equal(replug.ok, true, JSON.stringify(replug));
  assert.equal(replug.value.link.state, 'online', JSON.stringify(replug.value.link));
  assert.equal(replug.value.stale, false, JSON.stringify(replug.value));
  const core0 = replug.value.cores.find((core) => core.core === 0);
  assert.notEqual(core0.state, 'unknown', `首次重插应恢复真实 CPU 状态: ${JSON.stringify(core0)}`);
  assert.notEqual(core0.stale, true, `首次重插不得残留 stale: ${JSON.stringify(core0)}`);
  assert.equal(Object.hasOwn(core0, 'reason'), false, `首次重插不得残留离线原因: ${JSON.stringify(core0)}`);

  const listed = await h.call('sessions.list');
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const { observation, row } = findDebugRow(listed, session.sessionId);
  for (const [label, entry] of [['debugSessions', observation], ['sessions row', row]]) {
    assert.equal(entry.stale, false, `${label} 首次重插 stale 必须清除`);
    assert.equal(entry.link?.state, 'online', `${label} 首次重插 link 在线`);
    assert.equal(entry.cpu?.state, core0.state, `${label} 首次重插 CPU 状态同步`);
    assert.notEqual(entry.cpu?.stale, true, `${label} 首次重插 CPU 不得残留 stale`);
    assert.equal(entry.cpu?.reason, undefined, `${label} 首次重插 CPU 不得残留 reason`);
  }
  const [reset] = h.events.subscribe({ scope: GLOBAL_SCOPE });
  const resetObservation = reset.data.debugSessions.find((entry) => entry.sessionId === session.sessionId);
  assert.equal(resetObservation?.stale, false);
  assert.equal(resetObservation?.link?.state, 'online');
  assert.equal(resetObservation?.cpu?.state, core0.state);
  assert.notEqual(resetObservation?.cpu?.stale, true);

  // 事件发布顺序：这次 refresh 期间发出的 state 帧都必须是恢复后的 online，不得先发中间 offline 帧。
  const stateFrames = frames.filter((frame) => frame.type === 'session.state' && frame.data.session?.id === session.sessionId);
  assert.equal(stateFrames.length >= 1, true, `首次重插必须发 session.state: ${JSON.stringify(frames.map((f) => f.type))}`);
  for (const frame of stateFrames) {
    const projected = frame.data.session;
    assert.equal(projected.link?.state, 'online', `事件不得先发中间离线态: ${JSON.stringify(projected)}`);
    assert.equal(projected.stale, false, JSON.stringify(projected));
    assert.equal(projected.cpu?.state, core0.state, JSON.stringify(projected));
    assert.notEqual(projected.cpu?.stale, true, JSON.stringify(projected));
  }

  const closed = await h.debug('close', PROJECT_A, {
    devSessionId: session.devSessionId, generation: session.generation, reason: 'obs-replug-close',
  }, h.tokenA);
  assert.equal(closed.ok, true, JSON.stringify(closed));
});


test('组合回归：挂总线拔插/换板 + 项目 since 重连回放（debug/串口/SSH closed）', async (t) => {
  let probes = [probeOf(MAC_A, PROBE_A)];
  const h = await createObservedHost(t, { probeSource: async () => probes });
  const host = createHostServer({
    clientRegistry: h.clients,
    events: h.events,
    service: h.sessions,
    port: 0,
  });
  t.after(async () => {
    await host.close().catch(() => {});
  });
  const port = await host.listen();
  const busFrames = [];
  const unsubscribe = h.events.onFrame((frame) => busFrames.push(frame));
  t.after(() => unsubscribe());

  // 哨兵帧占 floor=1，后续 since=1 能覆盖完整事件环；哨兵与跨项目帧均须被作用域过滤。
  h.events.publish('session.unread', { id: 'combo-replay-seed', unread: false });
  const since = h.events.head;

  const opened = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'combo-open',
  }, h.tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  const refresh = () => h.debugAction('debug.session', PROJECT_A, {
    action: 'state', devSessionId: session.devSessionId, generation: session.generation, refresh: true,
  }, h.tokenA);

  // 1) 挂总线拔插：offline 后首次 replug refresh 必须原子恢复 link/双核并只发 online 事件。
  probes = [];
  const offline = await refresh();
  assert.equal(offline.ok, true, JSON.stringify(offline));
  assert.equal(offline.value.link.state, 'offline');
  assert.equal(offline.value.stale, true);
  assert.equal(offline.value.cores.find((core) => core.core === 0).stale, true);

  probes = [probeOf(MAC_A, PROBE_A)];
  busFrames.length = 0;
  const replug = await refresh();
  assert.equal(replug.ok, true, JSON.stringify(replug));
  assert.equal(replug.value.link.state, 'online', JSON.stringify(replug.value.link));
  assert.equal(replug.value.stale, false, JSON.stringify(replug.value));
  const replugCore0 = replug.value.cores.find((core) => core.core === 0);
  assert.notEqual(replugCore0.state, 'unknown', JSON.stringify(replugCore0));
  assert.notEqual(replugCore0.stale, true, JSON.stringify(replugCore0));
  const replugStates = busFrames.filter((frame) => frame.type === 'session.state' && frame.data.session?.id === session.sessionId);
  assert.equal(replugStates.length >= 1, true, `首次重插应发 state: ${JSON.stringify(busFrames.map((f) => f.type))}`);
  for (const frame of replugStates) {
    assert.equal(frame.data.session.link?.state, 'online', JSON.stringify(frame.data.session));
    assert.equal(frame.data.session.stale, false, JSON.stringify(frame.data.session));
    assert.equal(frame.data.session.cpu?.state, replugCore0.state);
    assert.notEqual(frame.data.session.cpu?.stale, true);
  }

  // 2) 同口换板离线 → 换回原板首次 refresh 同样原子恢复在线。
  probes = [probeOf(MAC_B, PROBE_A)];
  const swapped = await refresh();
  assert.equal(swapped.ok, true, JSON.stringify(swapped));
  assert.equal(swapped.value.link.state, 'offline');
  assert.equal(swapped.value.link.reason, 'identity-changed');
  assert.equal(swapped.value.stale, true);
  const swappedListed = await h.call('sessions.list');
  const swappedRow = swappedListed.value.debugSessions.find((entry) => entry.sessionId === session.sessionId);
  assert.equal(swappedRow?.link?.reason, 'identity-changed');
  assert.equal(swappedRow?.cpu?.stale, true);

  probes = [probeOf(MAC_A, PROBE_A)];
  busFrames.length = 0;
  const back = await refresh();
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(back.value.link.state, 'online', JSON.stringify(back.value.link));
  assert.equal(back.value.stale, false, JSON.stringify(back.value));
  const backCore0 = back.value.cores.find((core) => core.core === 0);
  assert.notEqual(backCore0.state, 'unknown', JSON.stringify(backCore0));
  assert.notEqual(backCore0.stale, true, JSON.stringify(backCore0));
  const backStates = busFrames.filter((frame) => frame.type === 'session.state' && frame.data.session?.id === session.sessionId);
  assert.equal(backStates.length >= 1, true);
  for (const frame of backStates) {
    assert.equal(frame.data.session.link?.state, 'online', JSON.stringify(frame.data.session));
    assert.equal(frame.data.session.stale, false, JSON.stringify(frame.data.session));
    assert.equal(frame.data.session.cpu?.state, backCore0.state);
    assert.notEqual(frame.data.session.cpu?.stale, true);
  }

  // 3) 同总线追加串口/SSH 会话（A/B 各一组），关闭后连同 debug 关闭一起进入回放环。
  const serialA = await h.sessions.open({ projectKey: PROJECT_A, path: 'COM7', baudRate: 115200 });
  const serialB = await h.sessions.open({ projectKey: PROJECT_B, path: 'COM8', baudRate: 115200 });
  const sshA = await h.sessions.openSshTerminal({
    host: 'combo-a.example', user: 'dev', port: 2222, cols: 100, rows: 30, origin: 'ai', projectKey: PROJECT_A,
  });
  const sshB = await h.sessions.openSshTerminal({
    host: 'combo-b.example', user: 'dev', port: 2222, cols: 100, rows: 30, origin: 'ai', projectKey: PROJECT_B,
  });
  const closedIds = {
    debugA: session.sessionId,
    serialA: serialA.getInfo().id,
    serialB: serialB.getInfo().id,
    sshA: sshA.getInfo().id,
    sshB: sshB.getInfo().id,
  };
  for (const id of [closedIds.serialA, closedIds.serialB, closedIds.sshA, closedIds.sshB]) {
    assert.equal(await h.sessions.close(id, { scope: GLOBAL_SCOPE }), true);
  }
  const closedDebug = await h.debug('close', PROJECT_A, {
    devSessionId: session.devSessionId, generation: session.generation, reason: 'combo-close',
  }, h.tokenA);
  assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));

  const collectReplay = (token, replaySince) => new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${encodeURIComponent(token)}&since=${replaySince}`,
    );
    const frames = [];
    let timer = null;
    const finish = () => {
      if (timer !== null) clearTimeout(timer);
      try { ws.terminate(); } catch { /* closed */ }
      resolve(frames);
    };
    ws.on('message', (raw) => {
      frames.push(JSON.parse(String(raw)));
      if (timer === null) timer = setTimeout(finish, 150);
    });
    ws.on('error', reject);
  });
  const [rootFrames, aFrames, bFrames] = await Promise.all([
    collectReplay(ROOT_TOKEN, since),
    collectReplay(h.tokenA, since),
    collectReplay(h.tokenB, since),
  ]);
  for (const frames of [rootFrames, aFrames, bFrames]) {
    assert.equal(frames[0]?.type, 'sessions.reset');
  }
  const closedOf = (frames) => frames
    .filter((frame) => frame.type === 'session.closed')
    .map((frame) => frame.data.id)
    .sort();
  const aExpected = [closedIds.debugA, closedIds.serialA, closedIds.sshA].sort();
  const bExpected = [closedIds.serialB, closedIds.sshB].sort();
  assert.deepEqual(
    closedOf(rootFrames),
    [...aExpected, ...bExpected].sort(),
    'root 回放看到全部 debug/串口/SSH closed',
  );
  assert.deepEqual(closedOf(aFrames), aExpected, '项目 A 回放看到自有 debug/串口/SSH closed');
  assert.deepEqual(closedOf(bFrames), bExpected, '项目 B 回放只看到自有串口/SSH closed');

  const bBody = JSON.stringify(bFrames);
  for (const secret of [
    closedIds.debugA, closedIds.serialA, closedIds.sshA, MAC_A, MAC_B, PROBE_A, 'agent-alpha', PROJECT_A,
  ]) {
    assert.equal(bBody.includes(secret), false, `项目 B 回放不得泄露 A 的 ${secret}`);
  }
  assert.equal(
    bFrames.some((frame) => frame.type === 'session.opened' || frame.type === 'session.state'
      || frame.type === 'session.closed' || frame.type === 'sessions.reset'
      ? (frame.data?.session?.project === PROJECT_A || frame.data?.projectKey === PROJECT_A
        || frame.data?.id === closedIds.debugA)
      : false),
    false,
    '项目 B 回放不得含 A 项目 debug 事件',
  );
});

test('item 243 PR-1 观测：接管期临时断点/单步后交还，takeover 清空但 CPU 保持 halted，摘要标注未通知/未上传', async (t) => {
  const h = await createObservedHost(t);
  const opened = await h.debug('open', PROJECT_A, {
    deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'pr1-obs-open',
  }, h.tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const session = opened.value.session;
  const takeOver = (op, extra = {}) => h.harness.callShell('shell.debug.takeover', {
    projectKey: PROJECT_A, op, sessionId: session.sessionId, generation: session.generation,
    requestId: `pr1-obs-${op}-${Math.random()}`, ...extra,
  });

  const acquired = await takeOver('acquire', {
    requestId: 'pr1-obs-acquire', handoffId: 'handoff-obs-1',
    measurementPoint: 'TP2', measurementIntent: '测复位脚脉宽',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const listedTaken = await h.call('sessions.list', { projectKey: PROJECT_A }, h.tokenA);
  const rowTaken = listedTaken.value.debugSessions.find((entry) => entry.sessionId === session.sessionId);
  assert.equal(rowTaken.takeover.active, true);
  assert.equal(rowTaken.takeover.handoffId, 'handoff-obs-1');
  assert.equal(rowTaken.takeover.measurement.point, 'TP2');
  assert.equal(rowTaken.takeover.measurement.intent, '测复位脚脉宽');
  // 关窗/重拉观测不释放接管：只有显式 release 才交还控制权。
  const listedAgain = await h.call('sessions.list', { projectKey: PROJECT_A }, h.tokenA);
  const rowAgain = listedAgain.value.debugSessions.find((entry) => entry.sessionId === session.sessionId);
  assert.equal(rowAgain.takeover.active, true, '只读重拉观测不得隐式释放接管');
  assert.equal(rowAgain.takeover.handoffId, 'handoff-obs-1');

  const halted = await takeOver('halt', { requestId: 'pr1-obs-halt' });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  const tempBp = await takeOver('breakpoint_temp_set', {
    requestId: 'pr1-obs-temp-bp', address: '0x42000060', length: 4,
  });
  assert.equal(tempBp.ok, true, JSON.stringify(tempBp));
  const stepped = await takeOver('step', { requestId: 'pr1-obs-step' });
  assert.equal(stepped.ok, true, JSON.stringify(stepped));

  const released = await takeOver('release', {
    requestId: 'pr1-obs-release', handoffId: 'handoff-obs-1',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.value.handoff.delivery.agentTaskNotified, false);
  assert.equal(released.value.handoff.delivery.imageUploaded, false);
  assert.equal(released.value.handoff.delivery.manualContinuationRequired, true);

  const listed = await h.call('sessions.list', { projectKey: PROJECT_A }, h.tokenA);
  const row = listed.value.debugSessions.find((entry) => entry.sessionId === session.sessionId);
  assert.ok(row, '交还后会话仍在观测列表');
  assert.equal(row.takeover, null, '交还后 takeover 清空');
  assert.equal(row.state, 'open');
  assert.equal(row.cpu.state, 'halted', '继续分析不自动恢复 CPU');
  assert.equal(row.cpu.halted, true);
  // 临时断点已清理，不占用后续观测/会话。
  assert.equal(released.value.handoff.breakpointDiff.remainingTemporary.length, 0);
});
