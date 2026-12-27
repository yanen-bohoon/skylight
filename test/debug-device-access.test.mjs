/**
 * DOT-007 P0：Host 项目设备访问表（允许集合）与物理资源占用分开判定，
 * 复用 item195 `host/physical-port-lock.js`（同一资源键/同一互斥实现）做跨角色端口锁。
 *
 * 全部走真实 `createHostServices`（空数据目录起步），只把 OpenOCD/串口传输/探针枚举
 * 换成离线夹具；不接真机、不开窗、不跑真 OpenOCD。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { resolveClientIdentity } from '../host/client-identity.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { actionHarness } from './action-harness.mjs';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const ROOT_TOKEN = Buffer.alloc(32, 23).toString('base64url');
const T0 = 1_760_000_000_000;
const MAC_A = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'AA:BB:CC:DD:EE:0B';
const PROJECT_A = 'dot7-project-a';
const PROJECT_B = 'dot7-project-b';
const PROJECT_C = 'dot7-project-c';
const DEVICE_A = `esp32s3:${MAC_A}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const PROBE_A = `usb-jtag:${MAC_A}`;
const PROBE_B = `usb-jtag:${MAC_B}`;

const tempDirs = [];
const rawAdapters = new Set();
after(async () => {
  for (const raw of rawAdapters) await raw.close().catch(() => {});
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

const jtagProbe = (mac) => ({
  probeRef: `usb-jtag:${mac}`,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${mac}`,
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

/** 受信设备引用：目标身份 + 探针身份（多字段绑定，非裸 MAC/COM/探针序列号）。 */
const accessRef = (mac, { probeRef = `usb-jtag:${mac}`, kind = 'usb-jtag', locator = `usb-jtag://303A:1001/${mac}`, serialNumber = mac } = {}) => ({
  deviceId: `esp32s3:${mac}`,
  target: { kind: 'esp32s3', mac },
  probe: { probeRef, kind, locator, serialNumber },
});

const openParams = (mac, probeRef, requestId) => ({
  action: 'open',
  deviceRef: `esp32s3:${mac}`,
  probeRef,
  profileRef: 'esp32s3',
  requestId,
});

function fakeSerialTransport() {
  let closed = false;
  const closeListener = () => {};
  return {
    async open() {},
    async close() { closed = true; closeListener(); },
    async write() { return { bytesWritten: 1 }; },
    async setSignals() {},
    onData() { return () => {}; },
    onError() { return () => {}; },
    onClose() { return closeListener; },
    async hardReset() { return { applied: true }; },
    get closed() { return closed; },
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
      env: { ...process.env, FAKE_OPENOCD_MODE: 'normal', FAKE_OPENOCD_MAC: mac },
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
    return {
      request: (request) => raw.request(request),
      close: () => raw.close(),
      stats: () => raw.stats(),
      output: () => raw.output(),
      diagnostics: () => raw.diagnostics(),
    };
  };
}

async function createDot7Host(t, {
  workDir = null,
  probes = [jtagProbe(MAC_A)],
  portRows = [{
    path: 'COM7',
    pnpId: 'USB\\VID_303A&PID_1001\\DOT7',
    serialNumber: MAC_A,
    stableId: 'USB\\VID_303A&PID_1001\\DOT7',
  }],
  enumerator = null,
  registry = null,
} = {}) {
  const dir = workDir ?? await mkdtemp(join(tmpdir(), 'dot7-'));
  if (workDir === null) tempDirs.push(dir);
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const dataDir = join(dir, 'data');
  const logsDir = join(dir, 'logs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  const clock = { value: T0 };
  const adapterState = { created: 0 };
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
  const regC = clients.register({ kind: 'mcp', projectKey: PROJECT_C });
  const harness = actionHarness({
    services: root,
    clients,
    now: () => clock.value,
    controlAuthorizer: root.controlAuthorizer,
  });
  const trustedIdentity = resolveClientIdentity({
    scope: { level: 'global' },
    record: null,
    claimedKind: 'shell',
  });
  const rootCliIdentity = resolveClientIdentity({
    scope: { level: 'global' },
    record: null,
    claimedKind: 'cli',
  });
  const projectIdentity = (reg) => resolveClientIdentity({
    scope: { level: 'project', projectKey: reg.record.projectKey },
    record: reg.record,
    claimedKind: 'mcp',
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
    tokenA: regA.token, tokenB: regB.token, tokenC: regC.token,
    trustedIdentity, rootCliIdentity,
    identityA: projectIdentity(regA),
    identityB: projectIdentity(regB),
    callDebug, callPublic, adapterState, probeList,
  };
}

async function setAccess(h, projectKey, refs, expectedRevision) {
  assert.equal(typeof h.root.deviceAccess?.setProjectDeviceAccess, 'function',
    'createHostServices 必须装配 Host 私有设备访问表受信入口');
  return h.root.deviceAccess.setProjectDeviceAccess(projectKey, refs, expectedRevision, h.trustedIdentity);
}

const readAccess = async (h, projectKey) => h.root.deviceAccess.getProjectDeviceAccess(projectKey, h.trustedIdentity);

test('DOT-007: 空库无受信设备范围拒绝首次 open（零驱动、无自动占有），受信 root+shell 可配置并按版本生效', async (t) => {
  const h = await createDot7Host(t);
  assert.equal(typeof h.root.deviceAccess?.setProjectDeviceAccess, 'function');

  const denied = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-empty'));
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.equal(denied.error.code, 'permission_denied');
  assert.equal(denied.error.executed, false);
  assert.equal(denied.error.details?.reason, 'device-not-authorized');
  assert.equal(h.adapterState.created, 0, '空表/未绑定设备不得启动驱动');
  assert.deepEqual(h.root.devices.listDevices({ scope: { level: 'project', projectKey: PROJECT_A } }).devices, [],
    '首次 open 不得自动占有/登记设备');

  // 调用方身份来自 Host 认证上下文：项目令牌、root+cli 都不能写访问表。
  await assert.rejects(
    () => h.root.deviceAccess.setProjectDeviceAccess(PROJECT_A, [accessRef(MAC_A)], 0, h.identityA),
    (error) => error?.code === 'host/unauthorized' && error?.details?.reason === 'trusted-host-context-required',
  );
  await assert.rejects(
    () => h.root.deviceAccess.setProjectDeviceAccess(PROJECT_A, [accessRef(MAC_A)], 0, h.rootCliIdentity),
    (error) => error?.code === 'host/unauthorized',
  );

  // 裸 MAC / COM / 探针序列号单独都不足，必须在入表前结构化拒绝。
  for (const bad of [
    MAC_A,
    'COM7',
    { deviceId: DEVICE_A, mac: MAC_A },
    { deviceId: DEVICE_A, target: { kind: 'esp32s3', mac: MAC_A }, probe: { serialNumber: MAC_A } },
    { deviceId: DEVICE_A, target: { kind: 'esp32s3', mac: MAC_A }, probe: { locator: 'COM7', serialNumber: MAC_A } },
    { deviceId: DEVICE_A, target: { kind: 'esp32s3', mac: MAC_A }, probe: { probeRef: PROBE_A, kind: 'usb-jtag', locator: 'COM7' } },
  ]) {
    await assert.rejects(
      () => h.root.deviceAccess.setProjectDeviceAccess(PROJECT_A, [bad], 0, h.trustedIdentity),
      (error) => error?.code === 'session/validation-failed',
      `应拒绝不完整设备引用：${JSON.stringify(bad)}`,
    );
  }

  const set = await setAccess(h, PROJECT_A, [accessRef(MAC_A)], 0);
  assert.equal(set.revision, 1);
  assert.equal(set.devices.length, 1);
  const snapshot = await readAccess(h, PROJECT_A);
  assert.equal(snapshot.revision, 1);

  const opened = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-first'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(h.adapterState.created, 1);
  const state = h.root.devices.deviceState({ scope: { level: 'project', projectKey: PROJECT_A }, deviceId: DEVICE_A });
  assert.equal(state.binding, 'confirmed', '运行时投影来自受信访问表');
  const closed = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: opened.value.session.sessionId, generation: opened.value.session.generation,
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const afterClose = await readAccess(h, PROJECT_A);
  assert.equal(afterClose.revision, 1, 'close 只释放占用，不改访问表');
  assert.equal(afterClose.devices.length, 1);
});

test('DOT-007: 访问表持久化跨重启，撤销空集合重启后仍拒绝', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot7-restart-'));
  tempDirs.push(workDir);
  const first = await createDot7Host(t, { workDir });
  await setAccess(first, PROJECT_A, [accessRef(MAC_A)], 0);
  await first.root.dispose();

  const restarted = await createDot7Host(t, { workDir });
  const opened = await restarted.callDebug(restarted.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-restart-open'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(restarted.adapterState.created, 1);
  await restarted.callDebug(restarted.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: opened.value.session.sessionId, generation: opened.value.session.generation,
  });
  const beforeRevoke = await readAccess(restarted, PROJECT_A);
  assert.equal(beforeRevoke.revision, 1);
  const revoked = await setAccess(restarted, PROJECT_A, [], beforeRevoke.revision);
  assert.equal(revoked.revision, 2);
  assert.equal(revoked.devices.length, 0);
  await assert.rejects(
    () => setAccess(restarted, PROJECT_A, [accessRef(MAC_A)], 1),
    (error) => error?.code === 'device/stale' && error?.details?.reason === 'access-revision-mismatch',
  );
  const denied = await restarted.callDebug(restarted.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-revoked'));
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.equal(denied.error.code, 'permission_denied');
  assert.equal(denied.error.details?.reason, 'device-not-authorized');
  assert.equal(restarted.adapterState.created, 1, '撤销后不得再启动新驱动');
  await restarted.root.dispose();

  const afterRevokeRestart = await createDot7Host(t, { workDir });
  const deniedAgain = await afterRevokeRestart.callDebug(
    afterRevokeRestart.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-revoked-restart'),
  );
  assert.equal(deniedAgain.ok, false, JSON.stringify(deniedAgain));
  assert.equal(deniedAgain.error.code, 'permission_denied');
  assert.equal(afterRevokeRestart.adapterState.created, 0);
});

test('DOT-007: 双项目隔离——B 用自身合法令牌访问 A 空闲已绑定目标被拒、零驱动且不改归属', async (t) => {
  const h = await createDot7Host(t);
  await setAccess(h, PROJECT_A, [accessRef(MAC_A)], 0);

  const probesB = await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', { action: 'probes' });
  assert.equal(probesB.ok, true, JSON.stringify(probesB));
  assert.deepEqual(probesB.value.probes, [], '枚举按允许集合过滤，B 看不到 A 的探针');
  assert.equal(JSON.stringify(probesB.value).includes(PROBE_A), false, '不得泄露 A 的探针/绑定细节');
  assert.equal(JSON.stringify(probesB.value).includes(MAC_A), false, '不得泄露 A 的 MAC/设备细节');

  const deniedB = await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-b-foreign'));
  assert.equal(deniedB.ok, false, JSON.stringify(deniedB));
  assert.equal(deniedB.error.code, 'permission_denied');
  assert.equal(deniedB.error.executed, false);
  assert.equal(deniedB.error.details?.reason, 'device-not-authorized');
  assert.equal(deniedB.error.details?.projectKey, undefined, '越权拒绝不泄露项目绑定细节');
  assert.equal(h.adapterState.created, 0);

  // A 的归属未被 B 的越权尝试改动：A 仍可打开。
  const openedA = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-a-own'));
  assert.equal(openedA.ok, true, JSON.stringify(openedA));
  assert.equal(h.adapterState.created, 1);
  await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: openedA.value.session.sessionId, generation: openedA.value.session.generation,
  });

  // 同一设备显式分配给多个项目：允许共享配置，锁只约束当前冲突，关闭后另一项目可使用。
  await setAccess(h, PROJECT_B, [accessRef(MAC_A)], 0);
  const openedA2 = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-share-a'));
  assert.equal(openedA2.ok, true, JSON.stringify(openedA2));
  const busyB = await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-share-b-busy'));
  assert.equal(busyB.ok, false, JSON.stringify(busyB));
  assert.equal(busyB.error.code, 'busy', '已授权但资源冲突才报 busy');
  assert.equal(h.adapterState.created, 2);
  await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: openedA2.value.session.sessionId, generation: openedA2.value.session.generation,
  });
  const openedB = await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-share-b-ok'));
  assert.equal(openedB.ok, true, JSON.stringify(openedB));
  assert.equal(h.adapterState.created, 3);
  await h.callDebug(h.tokenB, PROJECT_B, 'debug.session', {
    action: 'close', devSessionId: openedB.value.session.sessionId, generation: openedB.value.session.generation,
  });
});

test('DOT-007: 串口/调试跨角色物理端口互斥（含端口别名），冲突只报 busy 不泄露持有者', async (t) => {
  const h = await createDot7Host(t, {
    probes: [serialProbe('COM7', MAC_A)],
  });
  const ref = accessRef(MAC_A, {
    probeRef: 'usb-serial:COM7', kind: 'usb-serial-function', locator: 'COM7', serialNumber: MAC_A,
  });
  await setAccess(h, PROJECT_A, [ref], 0);
  await setAccess(h, PROJECT_B, [ref], 0);

  const serialOpen = await h.callPublic(h.tokenA, 'serial.open', { projectKey: PROJECT_A, path: 'COM7', baudRate: 115200 });
  assert.equal(serialOpen.ok, true, JSON.stringify(serialOpen));
  const debugBusy = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, 'usb-serial:COM7', 'dot7-cross-debug-busy'));
  assert.equal(debugBusy.ok, false, JSON.stringify(debugBusy));
  assert.equal(debugBusy.error.code, 'busy');
  assert.equal(debugBusy.error.details?.reason, 'port-busy');
  assert.equal(h.adapterState.created, 0, '串口占用期间不得构造调试驱动');
  assert.equal(JSON.stringify(debugBusy).includes('serial-log'), false, '冲突不得泄露串口会话持有者');

  await h.callPublic(h.tokenA, 'sessions.close', { projectKey: PROJECT_A, devSessionId: serialOpen.value.session.id });
  const debugOpen = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, 'usb-serial:COM7', 'dot7-cross-debug-ok'));
  assert.equal(debugOpen.ok, true, JSON.stringify(debugOpen));
  assert.equal(h.adapterState.created, 1);

  // 端口别名：debug 持有 COM7 时，另一项目用 `\\.\COM7` 打开同一物理口得到 port/busy。
  const serialAliasBusy = await h.callPublic(h.tokenB, 'serial.open', { projectKey: PROJECT_B, path: '\\\\.\\COM7', baudRate: 115200 });
  assert.equal(serialAliasBusy.ok, false, JSON.stringify(serialAliasBusy));
  assert.equal(serialAliasBusy.error.code, 'port/busy');
  assert.equal(serialAliasBusy.error.details?.reason, 'port-busy');
  assert.equal(JSON.stringify(serialAliasBusy).includes('dot7'), false, '端口冲突不泄露项目/会话持有者');

  await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: debugOpen.value.session.sessionId, generation: debugOpen.value.session.generation,
  });
  const serialAliasOk = await h.callPublic(h.tokenB, 'serial.open', { projectKey: PROJECT_B, path: '\\\\.\\COM7', baudRate: 115200 });
  assert.equal(serialAliasOk.ok, true, JSON.stringify(serialAliasOk));
  await h.callPublic(h.tokenB, 'sessions.close', { projectKey: PROJECT_B, devSessionId: serialAliasOk.value.session.id });
});

test('DOT-007: 并发认领/换绑 revision 原子性，并发 open 同一授权目标只一个驱动', async (t) => {
  const h = await createDot7Host(t);
  const results = await Promise.allSettled([
    setAccess(h, PROJECT_C, [accessRef(MAC_A)], 0),
    setAccess(h, PROJECT_C, [accessRef(MAC_A)], 0),
  ]);
  const fulfilled = results.filter((entry) => entry.status === 'fulfilled');
  const rejected = results.filter((entry) => entry.status === 'rejected');
  assert.equal(fulfilled.length, 1, '同 expectedRevision 的并发配置只能有一个成功');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason?.code, 'device/stale');
  assert.equal(rejected[0].reason?.details?.reason, 'access-revision-mismatch');
  assert.equal((await readAccess(h, PROJECT_C)).revision, 1);

  await setAccess(h, PROJECT_A, [accessRef(MAC_A)], 0);
  await setAccess(h, PROJECT_B, [accessRef(MAC_A)], 0);
  const [first, second] = await Promise.all([
    h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-concurrent-a')),
    h.callDebug(h.tokenB, PROJECT_B, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-concurrent-b')),
  ]);
  const okCount = [first, second].filter((result) => result.ok === true).length;
  const busyCount = [first, second].filter((result) => result.ok === false && result.error?.code === 'busy').length;
  assert.equal(okCount, 1, `并发 open 只能一个成功：${JSON.stringify([first, second])}`);
  assert.equal(busyCount, 1, `失败方必须是 busy：${JSON.stringify([first, second])}`);
  assert.equal(h.adapterState.created, 1);
  const winner = first.ok ? first : second;
  const winnerToken = first.ok ? h.tokenA : h.tokenB;
  const winnerProject = first.ok ? PROJECT_A : PROJECT_B;
  await h.callDebug(winnerToken, winnerProject, 'debug.session', {
    action: 'close', devSessionId: winner.value.session.sessionId, generation: winner.value.session.generation,
  });
});

test('DOT-007: 换绑竞态——枚举期间访问表 revision 变更，最终 pre-driver 重验拒绝且零驱动', async (t) => {
  let host = null;
  let mutated = false;
  const h = await createDot7Host(t, {
    enumerator: async () => {
      const probe = jtagProbe(MAC_A);
      if (!mutated && host?.root?.deviceAccess) {
        mutated = true;
        await setAccess(host, PROJECT_A, [], 1);
      }
      return [{ ...probe }];
    },
  });
  host = h;
  await setAccess(h, PROJECT_A, [accessRef(MAC_A)], 0);
  const raced = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-rebind-race'));
  assert.equal(mutated, true, '测试必须实际触发枚举期间的换绑');
  assert.equal(raced.ok, false, JSON.stringify(raced));
  assert.equal(raced.error.code, 'permission_denied');
  assert.equal(raced.error.executed, false);
  assert.ok(['binding-version-changed', 'device-not-authorized'].includes(raced.error.details?.reason), JSON.stringify(raced.error));
  assert.equal(h.adapterState.created, 0, '换绑竞态必须在驱动提交前拒绝');
  assert.equal((await readAccess(h, PROJECT_A)).revision, 2);
});

test('DOT-007: 工作区会话代次在驱动前推进 -> stale_session 拒绝且零驱动', async (t) => {
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  let mutated = false;
  const h = await createDot7Host(t, {
    registry,
    enumerator: async () => {
      const probe = jtagProbe(MAC_A);
      if (!mutated) {
        mutated = true;
        registry.advanceChannelGeneration('ws-dot7', 2, { scope: { level: 'project', projectKey: PROJECT_A } });
      }
      return [{ ...probe }];
    },
  });
  registry.add({
    devSessionId: 'ws-dot7',
    channelId: 'ws-dot7:serial',
    role: 'serial',
    projectKey: PROJECT_A,
    generation: 1,
    state: 'active',
    session: { getInfo: () => ({ id: 'ws-dot7' }) },
    meta: { projectKey: PROJECT_A },
  });
  await setAccess(h, PROJECT_A, [accessRef(MAC_A)], 0);
  const raced = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    ...openParams(MAC_A, PROBE_A, 'dot7-workspace-gen-race'),
    workspaceDevSessionId: 'ws-dot7',
  });
  assert.equal(mutated, true, '测试必须实际推进工作区通道代次');
  assert.equal(raced.ok, false, JSON.stringify(raced));
  assert.equal(raced.error.code, 'stale_session');
  assert.equal(raced.error.executed, false);
  assert.equal(raced.error.details?.reason, 'workspace-generation-changed');
  assert.equal(h.adapterState.created, 0, '工作区代次变化必须在驱动提交前拒绝');
});

test('DOT-007: 合法独立目标可并行；关闭后释放物理资源', async (t) => {
  const h = await createDot7Host(t, {
    probes: [jtagProbe(MAC_A), jtagProbe(MAC_B)],
  });
  await setAccess(h, PROJECT_A, [accessRef(MAC_A), accessRef(MAC_B)], 0);
  const [openA, openB] = await Promise.all([
    h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-par-a')),
    h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_B, PROBE_B, 'dot7-par-b')),
  ]);
  assert.equal(openA.ok, true, JSON.stringify(openA));
  assert.equal(openB.ok, true, JSON.stringify(openB));
  assert.equal(h.adapterState.created, 2);
  for (const opened of [openA, openB]) {
    const closed = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
      action: 'close', devSessionId: opened.value.session.sessionId, generation: opened.value.session.generation,
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }
  const reopen = await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot7-par-reopen'));
  assert.equal(reopen.ok, true, JSON.stringify(reopen), '关闭成功后同一物理资源可重新打开');
  await h.callDebug(h.tokenA, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: reopen.value.session.sessionId, generation: reopen.value.session.generation,
  });
});
