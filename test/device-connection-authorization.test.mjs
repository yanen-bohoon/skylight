/**
 * PR #9 授权契约：宿主可信连接 + 项目令牌作用域即授权；无项目设备白名单/启动器二次授权层。
 *
 * 全部走真实 `createHostServices` / `createMainHost` 组合根和真实令牌注册表，只把
 * OpenOCD/串口传输/探针枚举换成离线夹具；不接真机、不开窗、不跑真实 OpenOCD。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostServices } from '../app/services.mjs';
import { createMainHost } from '../app/main.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { createHostServer } from '../host/host-server.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { actionHarness } from './action-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const ROOT_TOKEN = Buffer.alloc(32, 23).toString('base64url');
const OTHER_ROOT_TOKEN = Buffer.alloc(32, 29).toString('base64url');
const T0 = 1_760_000_000_000;
const MAC_A = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'AA:BB:CC:DD:EE:0B';
const PROJECT_A = 'contract-project-a';
const PROJECT_B = 'contract-project-b';
const DEVICE_A = `esp32s3:${MAC_A}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const PROBE_A = `usb-jtag:${MAC_A}`;
const REMOVED_ACCESS_FILE = ['device', 'access'].join('-') + '.json';
const REMOVED_LAUNCHER_ENV = ['SKYLIGHT', 'LAUNCHER', 'CAPABILITY'].join('_');
const REMOVED_HANDLES = ['handles', 'Launcher'].join('');
const REMOVED_DISPATCH = ['dispatch', 'Launcher'].join('');

const tempDirs = [];
const rawAdapters = new Set();
after(async () => {
  for (const raw of rawAdapters) await raw.close().catch(() => {});
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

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

const serialProbe = (path, mac) => ({
  probeRef: `usb-serial:${path}`,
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

const openParams = (mac, probeRef, requestId) => ({
  action: 'open',
  deviceRef: `esp32s3:${mac}`,
  probeRef,
  profileRef: 'esp32s3',
  requestId,
});

const captureParams = (sessionId, generation, requestId) => ({
  action: 'capture',
  devSessionId: sessionId,
  generation,
  requestId,
  include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
});

function fakeSerialTransport() {
  return {
    async open() {}, async close() {}, async write() { return { bytesWritten: 1 }; },
    async setSignals() {}, onData() { return () => {}; }, onError() { return () => {}; },
    onClose() { return () => {}; }, async hardReset() { return { applied: true }; },
  };
}

function createAdapterFactory(state) {
  return (options) => {
    state.created += 1;
    const mac = options.expectedSerial ?? MAC_A;
    const raw = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: {
        ...process.env,
        FAKE_OPENOCD_MODE: state.mode ?? 'normal',
        FAKE_OPENOCD_MAC: mac,
        ...(state.extraEnv ?? {}),
      },
      expectedSerial: options.expectedSerial ?? mac,
      adapterSerial: options.adapterSerial ?? mac,
      requestTimeoutMs: 2000,
      startupTimeoutMs: 5000,
      connectTimeoutMs: 1500,
      connectionLogSettleMs: 100,
      closeGraceMs: 300,
      killWaitMs: 2000,
    });
    rawAdapters.add(raw);
    state.adapters.push(raw);
    return {
      request: (request) => raw.request(request),
      close: () => raw.close(),
      stats: () => raw.stats(),
      output: () => raw.output(),
      diagnostics: () => raw.diagnostics(),
    };
  };
}

async function waitForFile(pathToWait, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(pathToWait)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${pathToWait}`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

function commandCount(stderr, name) {
  const pattern = new RegExp(`\\[fake\\] cmd ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `, 'g');
  return (stderr.match(pattern) ?? []).length;
}

const scopeOf = (projectKey) => ({ level: 'project', projectKey });

async function createConnectionHost(t, {
  workDir = null,
  probes = [jtagProbe(MAC_A)],
  portRows = [{
    path: 'COM7',
    pnpId: 'USB\\VID_303A&PID_1001\\CONTRACT',
    serialNumber: MAC_A,
    stableId: 'USB\\VID_303A&PID_1001\\CONTRACT',
  }],
  enumerator = null,
  registry = null,
  adapterMode = 'normal',
  adapterEnv = {},
} = {}) {
  const dir = workDir ?? await mkdtemp(join(tmpdir(), 'contract-auth-'));
  if (workDir === null) tempDirs.push(dir);
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const dataDir = join(dir, 'data');
  const logsDir = join(dir, 'logs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  const clock = { value: T0 };
  const resolvedAdapterEnv = typeof adapterEnv === 'function' ? adapterEnv(dir) : adapterEnv;
  const adapterState = { created: 0, adapters: [], mode: adapterMode, extraEnv: resolvedAdapterEnv };
  const probeList = [...probes];
  const root = createHostServices({
    env: {
      SKYLIGHT_HOME: home,
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    dataDir,
    logsDir,
    warn: () => {},
    now: () => clock.value,
    ...(registry === null ? {} : { registry }),
    catalog: {
      async list() { return portRows.map((row) => ({ ...row })); },
      async discover() { return portRows.map((row) => ({ ...row })); },
      dispose() {},
    },
    transportFactory: () => fakeSerialTransport(),
    debugAdapterFactory: createAdapterFactory(adapterState),
    debugEnumerateProbes: enumerator ?? (async () => probeList.map((probe) => ({ ...probe }))),
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const regA = clients.register({ kind: 'mcp', projectKey: PROJECT_A });
  const regB = clients.register({ kind: 'mcp', projectKey: PROJECT_B });
  const harness = actionHarness({
    services: root,
    clients,
    now: () => clock.value,
    controlAuthorizer: root.controlAuthorizer,
  });
  const callDebug = (token, projectKey, action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
    { action, params: { projectKey, ...params }, client: { kind: 'mcp', pid: 1 } },
    { token, ...(options.operationId === undefined ? {} : { operationId: options.operationId }) },
  );
  const callPublic = (token, action, params = {}) => harness.dispatcher.dispatch(
    { action, params, client: { kind: 'cli', pid: 1 } },
    { token },
  );
  t.after(async () => {
    await root.dispose().catch(() => {});
  });
  return {
    dir, home, dataDir, logsDir, clock, root, clients, harness,
    tokenA: regA.token, tokenB: regB.token,
    callDebug, callPublic, adapterState, probeList,
  };
}

const claimsDocOf = async (dataDir) => JSON.parse(await readFile(join(dataDir, 'device-claims.json'), 'utf8'));

test('CONTRACT-1: 宿主连接即授权——空库首连成功并按稳定设备身份持久认领（仅归属/时间线，不作授权门）', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'contract-claim-'));
  tempDirs.push(workDir);
  const h = await createConnectionHost(t, { workDir });
  assert.equal(existsSync(join(h.dataDir, REMOVED_ACCESS_FILE)), false, '不得再存在二次设备白名单文件');

  const opened = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-first-open'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(h.adapterState.created, 1);
  const state = h.root.devices.deviceState({ scope: scopeOf(PROJECT_A), deviceId: DEVICE_A });
  assert.equal(state.binding, 'confirmed');

  const doc = await claimsDocOf(h.dataDir);
  const claim = doc.projects?.[PROJECT_A]?.[DEVICE_A];
  assert.ok(claim, '首次连接必须持久化项目下的稳定设备认领');
  assert.equal(claim.deviceId, DEVICE_A);
  assert.equal(claim.stableIdentity, MAC_A);
  assert.equal(claim.projectKey, PROJECT_A);
  assert.equal(JSON.stringify(doc).includes(h.tokenA), false, '认领文档不保存令牌');
  const firstClaimedAt = claim.firstClaimedAt;

  const closed = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: opened.value.session.sessionId, generation: opened.value.session.generation,
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  await h.root.dispose();

  const restarted = await createConnectionHost(t, { workDir });
  const reopened = await restarted.callDebug(restarted.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-reopen'));
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.equal(restarted.adapterState.created, 1);
  const afterDoc = await claimsDocOf(restarted.dataDir);
  assert.equal(afterDoc.projects?.[PROJECT_A]?.[DEVICE_A]?.firstClaimedAt, firstClaimedAt, '重启重连不重建/覆盖原认领');
  assert.equal(afterDoc.projects?.[PROJECT_A]?.[DEVICE_A]?.endpoints?.length, 1);
  await restarted.callDebug(restarted.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: reopened.value.session.sessionId, generation: reopened.value.session.generation,
  });
});

test('CONTRACT-2: 同宿主跨项目可交互但共享物理互斥；跨宿主令牌拒绝且零驱动零泄露', async (t) => {
  const h = await createConnectionHost(t);
  const openedA = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-x-a'));
  assert.equal(openedA.ok, true, JSON.stringify(openedA));
  assert.equal(h.adapterState.created, 1);

  const busyB = await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-x-b-busy'));
  assert.equal(busyB.ok, false, JSON.stringify(busyB));
  assert.equal(busyB.error.code, 'busy', JSON.stringify(busyB));
  assert.equal(h.adapterState.created, 1, '同宿主跨项目不得绕过物理互斥');
  assert.equal(JSON.stringify(busyB).includes(PROJECT_A), false, '冲突不得泄露其他项目/持有者');

  const closedA = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: openedA.value.session.sessionId, generation: openedA.value.session.generation,
  });
  assert.equal(closedA.ok, true, JSON.stringify(closedA));

  const openedB = await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-x-b-ok'));
  assert.equal(openedB.ok, true, JSON.stringify(openedB));
  assert.equal(h.adapterState.created, 2, '同宿主、不同项目令牌在资源释放后可连接同一物理设备');
  const doc = await claimsDocOf(h.dataDir);
  assert.ok(doc.projects?.[PROJECT_A]?.[DEVICE_A]);
  assert.ok(doc.projects?.[PROJECT_B]?.[DEVICE_A], '跨项目连接只建立自身项目归属，不作全局独占授权门');
  await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', {
    action: 'close', devSessionId: openedB.value.session.sessionId, generation: openedB.value.session.generation,
  });

  // 跨宿主：另一个 Host 的令牌在本 Host 一律未授权，零驱动且不回显设备/项目细节。
  const other = await createConnectionHost(t);
  const foreign = await other.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-foreign'));
  assert.equal(foreign.ok, false, JSON.stringify(foreign));
  assert.equal(foreign.error.code, 'host/unauthorized', JSON.stringify(foreign));
  assert.equal(other.adapterState.created, 0);
  assert.deepEqual(other.root.devices.listDevices({ scope: scopeOf(PROJECT_A) }).devices, []);
  assert.equal(existsSync(join(other.dataDir, 'device-claims.json')), false, '未授权连接不得写入任何认领');
  for (const secret of [MAC_A, PROBE_A, PROJECT_A, h.tokenA]) {
    assert.equal(JSON.stringify(foreign).includes(secret), false, '未授权响应不得泄露连接/设备细节');
  }
});

test('CONTRACT-3: 令牌吊销/连接凭据失效即失去控制；重启不复活旧控制权', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'contract-revoke-'));
  tempDirs.push(workDir);
  const h = await createConnectionHost(t, { workDir });
  const opened = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-revoke-open'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sid = opened.value.session.sessionId;
  const gen = opened.value.session.generation;
  const raw = h.adapterState.adapters[0];
  const before = raw.stats().commands;

  assert.equal(h.clients.revoke(h.tokenA), true);
  const capture = await h.callDebug(h.tokenA, PROJECT_A, 'debug.control', captureParams(sid, gen, 'contract-revoke-capture'));
  assert.equal(capture.ok, false, JSON.stringify(capture));
  assert.equal(capture.error.code, 'host/unauthorized', JSON.stringify(capture));
  const halt = await h.callDebug(h.tokenA, PROJECT_A, 'debug.control', {
    action: 'halt', devSessionId: sid, generation: gen, requestId: 'contract-revoke-halt',
  });
  assert.equal(halt.ok, false, JSON.stringify(halt));
  assert.equal(halt.error.code, 'host/unauthorized', JSON.stringify(halt));
  assert.equal(raw.stats().commands, before, '撤权后不得再向驱动发送任何命令');
  await h.root.dispose();

  const restarted = await createConnectionHost(t, { workDir });
  const oldToken = await restarted.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-revoke-restart'));
  assert.equal(oldToken.ok, false, JSON.stringify(oldToken));
  assert.equal(oldToken.error.code, 'host/unauthorized', JSON.stringify(oldToken));
  assert.equal(restarted.adapterState.created, 0, '重启后旧令牌不得复活控制权并启动驱动');
  assert.ok((await claimsDocOf(restarted.dataDir)).projects?.[PROJECT_A]?.[DEVICE_A], '认领持久化不等于授权复活');
});

test('CONTRACT-4: DOT-007 活体撤权与最终提交前身份/代次/锁复核保留（无访问表）', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'contract-mid-'));
  tempDirs.push(dir);
  const readyFile = join(dir, 'halt-ready');
  const releaseFile = join(dir, 'halt-release');
  const h = await createConnectionHost(t, {
    workDir: dir,
    adapterMode: 'halt-barrier',
    adapterEnv: { FAKE_HALT_READY_FILE: readyFile, FAKE_HALT_RELEASE_FILE: releaseFile },
  });
  const opened = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-mid-open'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sid = opened.value.session.sessionId;
  const gen = opened.value.session.generation;
  const raw = h.adapterState.adapters[0];
  const beforeLog = raw.output().stderr;
  const regsBefore = commandCount(beforeLog, 'reg pc') + commandCount(beforeLog, 'reg ps') + commandCount(beforeLog, 'reg a1');
  const resumeBefore = commandCount(beforeLog, 'resume');

  const pending = h.callDebug(h.tokenA, PROJECT_A, 'debug.control', captureParams(sid, gen, 'contract-mid-capture'));
  await waitForFile(readyFile);
  assert.equal(h.clients.revoke(h.tokenA), true);
  writeFileSync(releaseFile, String(Date.now()));
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'permission_denied', JSON.stringify(result.error));
  assert.equal(result.error.details?.reason, 'capture-authorization-lost', JSON.stringify(result.error));
  const afterLog = raw.output().stderr;
  const regsAfter = commandCount(afterLog, 'reg pc') + commandCount(afterLog, 'reg ps') + commandCount(afterLog, 'reg a1');
  assert.equal(regsAfter, regsBefore, '撤权后 capture 不得继续读取寄存器');
  assert.ok(commandCount(afterLog, 'resume') > resumeBefore, '仍须完成本次 owned-halt 清理恢复');
});

test('CONTRACT-4b: 最终新鲜枚举期间令牌撤销/探针身份变化均在驱动前零驱动拒绝', async (t) => {
  let enumerations = 0;
  const h = await createConnectionHost(t, {
    enumerator: async () => {
      enumerations += 1;
      const probe = jtagProbe(MAC_A);
      if (enumerations === 2) h.clients.revoke(h.tokenA);
      return [probe];
    },
  });
  const revoked = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-final-revoke'));
  assert.ok(enumerations >= 2, '必须发生最终提交前新鲜枚举');
  assert.equal(revoked.ok, false, JSON.stringify(revoked));
  assert.equal(revoked.error.code, 'permission_denied', JSON.stringify(revoked.error));
  assert.equal(revoked.error.executed, false);
  assert.equal(revoked.error.details?.reason, 'authorization-revoked', JSON.stringify(revoked.error));
  assert.equal(h.adapterState.created, 0);

  let probeEnumerations = 0;
  const changed = await createConnectionHost(t, {
    enumerator: async () => {
      probeEnumerations += 1;
      if (probeEnumerations >= 2) {
        return [jtagProbe(MAC_A, { locator: 'usb-jtag://303A:1001/CHANGED' })];
      }
      return [jtagProbe(MAC_A)];
    },
  });
  const denied = await changed.callDebug(changed.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-final-probe'));
  assert.ok(probeEnumerations >= 2);
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.equal(denied.error.code, 'permission_denied', JSON.stringify(denied.error));
  assert.equal(denied.error.executed, false);
  assert.equal(denied.error.details?.reason, 'probe-identity-changed', JSON.stringify(denied.error));
  assert.equal(changed.adapterState.created, 0, '探针身份变化必须在构造驱动前拒绝');
});

test('CONTRACT-5a: 工作区代次在驱动提交前推进 -> stale_session 拒绝且零驱动', async (t) => {
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  let mutated = false;
  const h = await createConnectionHost(t, {
    registry,
    enumerator: async () => {
      if (!mutated) {
        mutated = true;
        registry.advanceChannelGeneration('ws-contract', 2, { scope: scopeOf(PROJECT_A) });
      }
      return [jtagProbe(MAC_A)];
    },
  });
  registry.add({
    devSessionId: 'ws-contract',
    channelId: 'ws-contract:serial',
    role: 'serial',
    projectKey: PROJECT_A,
    generation: 1,
    state: 'active',
    session: { getInfo: () => ({ id: 'ws-contract' }) },
    meta: { projectKey: PROJECT_A },
  });
  const raced = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    ...openParams(MAC_A, PROBE_A, 'contract-workspace-gen'),
    workspaceDevSessionId: 'ws-contract',
  });
  assert.equal(mutated, true, '必须实际推进工作区通道代次');
  assert.equal(raced.ok, false, JSON.stringify(raced));
  assert.equal(raced.error.code, 'stale_session', JSON.stringify(raced.error));
  assert.equal(raced.error.executed, false);
  assert.equal(raced.error.details?.reason, 'workspace-generation-changed', JSON.stringify(raced.error));
  assert.equal(h.adapterState.created, 0, '工作区代次变化必须在驱动提交前拒绝');
});

test('CONTRACT-5: 工作区代次/并发互斥/跨角色物理端口锁不退化', async (t) => {
  const genHost = await createConnectionHost(t);
  // 并发 open 同一物理目标只允许一个驱动。
  const [first, second] = await Promise.all([
    genHost.callDebug(genHost.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-concurrent-a')),
    genHost.callDebug(genHost.tokenB, PROJECT_B, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-concurrent-b')),
  ]);
  const okList = [first, second].filter((entry) => entry.ok === true);
  const busyList = [first, second].filter((entry) => entry.ok === false && entry.error?.code === 'busy');
  assert.equal(okList.length, 1, JSON.stringify([first, second]));
  assert.equal(busyList.length, 1, JSON.stringify([first, second]));
  assert.equal(genHost.adapterState.created, 1);
  const winner = first.ok ? first : second;
  const winnerToken = first.ok ? genHost.tokenA : genHost.tokenB;
  const winnerProject = first.ok ? PROJECT_A : PROJECT_B;
  await genHost.callDebug(winnerToken, winnerProject, 'debug.session', {
    action: 'close', devSessionId: winner.value.session.sessionId, generation: winner.value.session.generation,
  });

  // 串口/调试跨角色共享物理端口锁（含别名）。
  const serialHost = await createConnectionHost(t, { probes: [serialProbe('COM7', MAC_A)] });
  const serialOpen = await serialHost.callPublic(serialHost.tokenA, 'serial.open', { projectKey: PROJECT_A, path: 'COM7', baudRate: 115200 });
  assert.equal(serialOpen.ok, true, JSON.stringify(serialOpen));
  const debugBusy = await serialHost.callDebug(serialHost.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, 'usb-serial:COM7', 'contract-cross-busy'));
  assert.equal(debugBusy.ok, false, JSON.stringify(debugBusy));
  assert.equal(debugBusy.error.code, 'busy');
  assert.equal(serialHost.adapterState.created, 0);
  await serialHost.callPublic(serialHost.tokenA, 'sessions.close', { projectKey: PROJECT_A, devSessionId: serialOpen.value.session.id });
  const debugOpen = await serialHost.callDebug(serialHost.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, 'usb-serial:COM7', 'contract-cross-ok'));
  assert.equal(debugOpen.ok, true, JSON.stringify(debugOpen));
  const aliasBusy = await serialHost.callPublic(serialHost.tokenB, 'serial.open', { projectKey: PROJECT_B, path: '\\\\.\\COM7', baudRate: 115200 });
  assert.equal(aliasBusy.ok, false, JSON.stringify(aliasBusy));
  assert.equal(aliasBusy.error.code, 'port/busy');
  await serialHost.callDebug(serialHost.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: debugOpen.value.session.sessionId, generation: debugOpen.value.session.generation,
  });
});

test('CONTRACT-6: 换板/身份变化视为新对象并返回结构化错误，旧认领不被覆盖；成功重连才登记首连', async (t) => {
  const h = await createConnectionHost(t, { probes: [jtagProbe(MAC_A)] });
  // 初始只枚举设备 A。
  const first = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-swap-a'));
  assert.equal(first.ok, true, JSON.stringify(first));
  await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: first.value.session.sessionId, generation: first.value.session.generation,
  });
  const before = await claimsDocOf(h.dataDir);
  assert.ok(before.projects?.[PROJECT_A]?.[DEVICE_A]);
  const claimA = before.projects[PROJECT_A][DEVICE_A];

  // 同探针标识上出现新的稳定设备身份（MAC_B），应视为新对象并返回结构化 identity-changed。
  h.probeList.splice(0, h.probeList.length, jtagProbe(MAC_B, { probeRef: PROBE_A }));
  const changed = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_B, PROBE_A, 'contract-swap-b-1'));
  assert.equal(changed.ok, false, JSON.stringify(changed));
  assert.equal(changed.error.code, 'permission_denied', JSON.stringify(changed.error));
  assert.equal(changed.error.details?.reason, 'identity-changed', JSON.stringify(changed.error));
  assert.equal(changed.error.details?.previousDeviceId, DEVICE_A);
  assert.equal(changed.error.details?.deviceId, DEVICE_B);
  assert.equal(h.adapterState.created, 1, 'identity-changed 必须早于驱动提交且不得产生二次连接');
  const after = await claimsDocOf(h.dataDir);
  assert.ok(after.projects?.[PROJECT_A]?.[DEVICE_A], '旧设备认领不得被覆盖/删除');
  assert.deepEqual(after.projects[PROJECT_A][DEVICE_A], claimA, '旧认领内容不得被预检改写');
  assert.equal(Object.hasOwn(after.projects?.[PROJECT_A] ?? {}, DEVICE_B), false,
    '换板预检被拒不得登记首次连接认领');
  const pending = Array.isArray(after.pending)
    ? after.pending.find((entry) => entry.projectKey === PROJECT_A
      && entry.deviceId === DEVICE_B && entry.probeRef === PROBE_A) ?? null
    : null;
  assert.ok(pending, '换板预检必须留下 observed/pending 证据');
  assert.equal(pending.status, 'pending');
  assert.equal(pending.observed, true);
  assert.equal(pending.source, 'host:identity-precheck');
  assert.equal(Object.hasOwn(pending, 'firstClaimedAt'), false, '预检不得写 firstClaimedAt');
  assert.equal(JSON.stringify(pending).includes('host:first-connect'), false, '预检不得冒充首次连接');

  // 显式重试作为新对象连接，只有实际 open 成功后才登记首次连接。
  const retry = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_B, PROBE_A, 'contract-swap-b-2'));
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(h.adapterState.created, 2);
  assert.equal(retry.value.session.deviceId, DEVICE_B);
  const claimed = await claimsDocOf(h.dataDir);
  const claimB = claimed.projects?.[PROJECT_A]?.[DEVICE_B];
  assert.ok(claimB, '实际 open 成功后才建立首次连接认领');
  assert.equal(claimB.stableIdentity, MAC_B);
  assert.equal(typeof claimB.firstClaimedAt, 'number');
  assert.equal(claimB.identityEvidence?.[0]?.source, 'host:first-connect');
  assert.equal((claimed.pending ?? []).some((entry) => entry.projectKey === PROJECT_A
    && entry.deviceId === DEVICE_B), false, '成功认领后必须消费 pending 预检证据');
  await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: retry.value.session.sessionId, generation: retry.value.session.generation,
  });
});

test('CONTRACT-6b: 换板预检被拒且无二次连接，只记 observed/pending 不登记首次连接', async (t) => {
  const h = await createConnectionHost(t, { probes: [jtagProbe(MAC_A)] });
  const first = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-swap-only-a'));
  assert.equal(first.ok, true, JSON.stringify(first));
  await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: first.value.session.sessionId, generation: first.value.session.generation,
  });
  const before = await claimsDocOf(h.dataDir);
  const claimA = before.projects?.[PROJECT_A]?.[DEVICE_A];
  assert.ok(claimA);

  h.probeList.splice(0, h.probeList.length, jtagProbe(MAC_B, { probeRef: PROBE_A }));
  const changed = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_B, PROBE_A, 'contract-swap-only-b'));
  assert.equal(changed.ok, false, JSON.stringify(changed));
  assert.equal(changed.error.code, 'permission_denied', JSON.stringify(changed.error));
  assert.equal(changed.error.details?.reason, 'identity-changed');
  assert.equal(h.adapterState.created, 1, '被拒的换板预检不得创建第二次驱动连接');
  assert.equal(h.adapterState.adapters.length, 1, '被拒的换板预检不得留下第二个适配器');

  const after = await claimsDocOf(h.dataDir);
  assert.deepEqual(after.projects?.[PROJECT_A]?.[DEVICE_A], claimA, '旧认领保持原样');
  assert.equal(Object.hasOwn(after.projects?.[PROJECT_A] ?? {}, DEVICE_B), false,
    '未发生实际 open 成功时不得写新设备首次连接认领');
  const pending = Array.isArray(after.pending)
    ? after.pending.find((entry) => entry.projectKey === PROJECT_A
      && entry.deviceId === DEVICE_B && entry.probeRef === PROBE_A) ?? null
    : null;
  assert.ok(pending, '被拒换板必须只留下 observed/pending 预检证据');
  assert.equal(pending.status, 'pending');
  assert.equal(pending.observed, true);
  assert.equal(pending.source, 'host:identity-precheck');
  assert.equal(Object.hasOwn(pending, 'firstClaimedAt'), false);
  assert.equal(JSON.stringify(pending).includes('host:first-connect'), false);
  const projected = h.root.devices.listDevices({ scope: scopeOf(PROJECT_A) }).devices;
  assert.equal(projected.some((device) => device.deviceId === DEVICE_B), false,
    '没有二次连接时不得投影新设备');
});

test('CONTRACT-7: 未授权连接零驱动且不泄露；请求参数/枚举/历史不能自行授权；启动器面不再存在', async (t) => {
  const h = await createConnectionHost(t, {
    probes: [jtagProbe(MAC_A), jtagProbe(MAC_B)],
  });
  assert.equal(h.harness.dispatcher[REMOVED_HANDLES], undefined, '启动器专用面必须已删除');
  assert.equal(h.harness.dispatcher[REMOVED_DISPATCH], undefined, '启动器专用分派必须已删除');

  const host = createHostServer({ dispatcher: h.harness.dispatcher, clientRegistry: h.clients });
  const port = await host.listen();
  host.setState?.('running');
  t.after(() => host.close().catch(() => {}));
  const foreign = new ClientRegistry({ rootToken: OTHER_ROOT_TOKEN });
  const foreignToken = foreign.register({ kind: 'mcp', projectKey: PROJECT_A }).token;
  const before = h.adapterState.created;
  const callMcp = async (token) => fetch(`http://127.0.0.1:${port}/mcp?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'debug_session', arguments: { project: PROJECT_A, ...openParams(MAC_A, PROBE_A, 'contract-unauth') } },
    }),
  });
  const response = await callMcp(foreignToken);
  const body = await response.json();
  assert.equal(response.status, 401, JSON.stringify(body));
  assert.equal(body.error?.code, 'host/unauthorized', JSON.stringify(body));
  assert.equal(h.adapterState.created, before, '未授权连接不得启动驱动');
  for (const secret of [MAC_A, PROBE_A, PROJECT_A]) {
    assert.equal(JSON.stringify(body).includes(secret), false, '未授权响应不得泄露设备/项目信息');
  }
  assert.equal(existsSync(join(h.dataDir, 'device-claims.json')), false, '只有合法连接成功后才可能产生认领');

  // 合法项目令牌可首连；请求体自报 projectKey/scope 不能替未授权令牌赋权。
  const opened = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'contract-auth-ok'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(h.adapterState.created, before + 1);
  const forged = await h.callDebug(h.tokenB, PROJECT_A, 'debug.session', {
    ...openParams(MAC_A, PROBE_A, 'contract-hint-conflict'),
  });
  assert.equal(forged.ok, false, JSON.stringify(forged));
  assert.equal(forged.error.code, 'session/scope-required');
  assert.equal(h.adapterState.created, before + 1);

  // 合法令牌枚举全部探针，不再按项目白名单过滤。
  const probes = await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', { action: 'probes' });
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.probes.length, 2);
  assert.equal(probes.value.enumeration.authorized, 2);
  assert.equal(probes.value.enumeration.unauthorized, 0);
});

test('CONTRACT-8: 真 app/main.mjs 忽略遗留启动器能力环境变量；无白名单文件；连接令牌可首连', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'contract-main-'));
  tempDirs.push(workDir);
  const home = join(workDir, 'home');
  const dataDir = join(workDir, 'data');
  const logsDir = join(workDir, 'logs');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  const adapterState = { created: 0, adapters: [], mode: 'normal', extraEnv: {} };
  let services = null;
  const host = await createMainHost({
    directory: join(workDir, 'host'),
    dataDir,
    logsDir,
    env: {
      SKYLIGHT_HOME: home,
      [REMOVED_LAUNCHER_ENV]: JSON.stringify({ version: 1, token: Buffer.alloc(32, 7).toString('base64url') }),
    },
    token: ROOT_TOKEN,
    now: () => T0,
    acquire: async () => ({ ok: true, mode: 'spawn' }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    launcherMigration: null,
    storageMigration: null,
    warn: () => {},
    services: (options) => {
      services = createHostServices({
        env: {
          ...options.env,
          SKYLIGHT_HOME: home,
          SKYLIGHT_DEBUG_OPENOCD: '1',
          SKYLIGHT_OPENOCD_PATH: process.execPath,
        },
        dataDir: options.dataDir,
        logsDir: options.logsDir,
        now: options.now,
        warn: options.warn,
        catalog: { async list() { return []; }, async discover() { return []; }, dispose() {} },
        transportFactory: () => fakeSerialTransport(),
        debugAdapterFactory: createAdapterFactory(adapterState),
        debugEnumerateProbes: async () => [jtagProbe(MAC_A)],
      });
      return services;
    },
  });
  t.after(() => host.dispose().catch(() => {}));
  assert.equal(host.state, 'running');
  assert.equal(host.launcher, undefined, 'Host 不再解析/暴露启动器能力');
  assert.equal(existsSync(join(dataDir, REMOVED_ACCESS_FILE)), false);
  const reg = host.clients.register({ kind: 'mcp', projectKey: PROJECT_A });
  const opened = await host.dispatcher.dispatchDebug(
    { action: 'debug.session', params: { projectKey: PROJECT_A, ...openParams(MAC_A, PROBE_A, 'contract-main-open') }, client: { kind: 'mcp', pid: 1 } },
    { token: reg.token },
  );
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(adapterState.created, 1);
  await host.dispatcher.dispatchDebug(
    { action: 'debug.session', params: { projectKey: PROJECT_A, action: 'close', devSessionId: opened.value.session.sessionId, generation: opened.value.session.generation }, client: { kind: 'mcp', pid: 1 } },
    { token: reg.token },
  );
});
