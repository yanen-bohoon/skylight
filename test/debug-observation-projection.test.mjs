/**
 * PR-A debug 会话观测投影：
 *
 * - 生产装配（真 debug-tool-service + 假 OpenOCD 进程 + 真 SessionRegistry/SerialLogService）
 *   打开 debug 会话后，sessions.list 与 /events sessions.reset 共用同一份观测数据源，
 *   增列 debugSessions 并合入 sessions 中同一条 debug 行（sessionId/deviceRef/probeRef/
 *   state/generation/cpu halt/link/占用/持有 agent）；
 * - 关闭后从 sessions.list 与 sessions.reset 消失；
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
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { ClientRegistry } from '../host/client-registry.js';
import { HostEvents } from '../host/host-events.js';
import { GLOBAL_SCOPE, resolveScope } from '../host/project-scope.js';
import { observeSessionsWithDebug } from '../host/session-observation.js';
import { actionHarness, ROOT_TOKEN } from './action-harness.mjs';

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

async function createObservedHost(t) {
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
  const sessions = new SerialLogService({ registry, now });
  const devices = createDeviceService({ now });
  const controlAuthorizer = createControlAuthorizer({ now });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN, now });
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
        FAKE_OPENOCD_MODE: 'normal',
        FAKE_OPENOCD_MAC: expectedSerial,
      },
      expectedSerial,
      adapterSerial: expectedSerial,
      requestTimeoutMs: 2000,
      startupTimeoutMs: 5000,
      connectTimeoutMs: 1500,
      connectionLogSettleMs: 100,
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
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    env,
    now,
    registry,
    clientRegistry: clients,
    controlAuthorizer,
    enumerateProbes: async () => [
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
  const debug = (action, projectKey, params = {}, token = tokenA) => harness.dispatcher.dispatchDebug(
    {
      action: 'debug.session',
      params: { projectKey, action, ...params },
      client: { kind: 'mcp', pid: 1 },
    },
    { token },
  );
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
  t.after(async () => {
    await debugTools.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
  });
  return {
    workDir, home, registry, sessions, debugTools, harness, events,
    clients, tokenA, tokenB, tokenC, call, debug,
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
