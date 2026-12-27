/**
 * DOT-008：仅启动器持有的受限设备访问能力，经真实 `app/main.mjs` 启动入口注入 Host，
 * 绑定项目/设备/版本；项目文件、请求参数、枚举结果、项目令牌、root shell 都不能自行赋权。
 *
 * 全部走真实 `createMainHost` 组合根 + 真实 `createHostServices`（空库起步，不直接预写
 * registry）；只把 OpenOCD/串口传输/探针枚举换成离线夹具；不接真机、不开窗。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMainHost } from '../app/main.mjs';
import { createHostServices } from '../app/services.mjs';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import {
  LAUNCHER_DEVICE_ACCESS_GET,
  LAUNCHER_DEVICE_ACCESS_SET,
} from '../host/launcher-capability.js';
import { TOKEN_HEADER } from '../host/protocol.js';
import { accessRefFromProbe } from './device-access-fixture.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const MAC_A = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'AA:BB:CC:DD:EE:0B';
const PROJECT_A = 'dot8-project-a';
const PROJECT_B = 'dot8-project-b';
const PROBE_A = `usb-jtag:${MAC_A}`;
const PROBE_B = `usb-jtag:${MAC_B}`;
const CLOCK0 = 1_900_000_000_000;
const rawAdapters = new Set();

const token43 = (seed) => Buffer.alloc(32, seed).toString('base64url');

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

const accessRefA = () => accessRefFromProbe(jtagProbe(MAC_A));
const accessRefB = () => accessRefFromProbe(jtagProbe(MAC_B));

const openParams = (mac, probeRef, requestId) => ({
  action: 'open',
  deviceRef: `esp32s3:${mac}`,
  probeRef,
  profileRef: 'esp32s3',
  requestId,
});

function capabilityOf({
  token,
  projectKey = PROJECT_A,
  devices = [accessRefA()],
  expectedRevision = 0,
  issuedAt = CLOCK0 - 1_000,
  expiresAt = CLOCK0 + 60_000,
  version = 1,
} = {}) {
  return { version, token, projectKey, devices, expectedRevision, issuedAt, expiresAt };
}

function fakeSerialTransport() {
  const closeListener = () => {};
  return {
    async open() {}, async close() {}, async write() { return { bytesWritten: 1 }; },
    async setSignals() {}, onData() { return () => {}; }, onError() { return () => {}; },
    onClose() { return closeListener; }, async hardReset() { return { applied: true }; },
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

async function startMainHost(t, {
  workDir,
  clock = { value: CLOCK0 },
  capability = undefined,
  capabilityInEnv = false,
  rootToken = token43(71),
} = {}) {
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const dataDir = join(workDir, 'data');
  const logsDir = join(workDir, 'logs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  const adapterState = { created: 0 };
  let seenEnv = null;
  const env = {
    SKYLIGHT_HOME: home,
    ...(capabilityInEnv && capability !== undefined
      ? { SKYLIGHT_LAUNCHER_CAPABILITY: JSON.stringify(capability) }
      : {}),
  };
  const host = await createMainHost({
    directory: join(workDir, 'host'),
    dataDir,
    logsDir,
    env,
    ...(capability !== undefined && !capabilityInEnv ? { launcherCapability: capability } : {}),
    token: rootToken,
    now: () => clock.value,
    acquire: async () => ({ ok: true, mode: 'spawn' }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    launcherMigration: null,
    storageMigration: null,
    warn: () => {},
    services: (options) => {
      seenEnv = options.env;
      assert.equal(typeof options.env.SKYLIGHT_LAUNCHER_CAPABILITY, 'undefined',
        '启动器能力原始秘密不得下传给服务/驱动');
      return createHostServices({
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
        catalog: {
          async list() { return []; },
          async discover() { return []; },
          dispose() {},
        },
        transportFactory: () => fakeSerialTransport(),
        debugAdapterFactory: createAdapterFactory(adapterState),
        debugEnumerateProbes: async () => [jtagProbe(MAC_A), jtagProbe(MAC_B)],
      });
    },
  });
  t.after(async () => { await host.dispose().catch(() => {}); });
  const callDebug = (token, projectKey, action, params = {}) => host.dispatcher.dispatchDebug(
    { action, params: { projectKey, ...params }, client: { kind: 'mcp', pid: 1 } },
    { token },
  );
  const callLauncher = (token, action, params = {}) => host.dispatcher.dispatchLauncher(
    { action, params },
    { token },
  );
  return {
    host, dataDir, home, adapterState, clock, callDebug, callLauncher,
    rootToken,
    seenEnv: () => seenEnv,
  };
}

const debugError = (result, code, reason = undefined) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, code, JSON.stringify(result.error));
  if (reason !== undefined) assert.equal(result.error.details?.reason, reason, JSON.stringify(result.error));
};

test('DOT-008: 启动器受限能力经真实启动入口授权同项目首连；项目/root 不能自赋权或越界', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot8-launcher-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const launcherToken = token43(11);
  const clock = { value: CLOCK0 };
  const capability = capabilityOf({ token: launcherToken });
  const dataDir = join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  assert.equal(existsSync(join(dataDir, 'device-access.json')), false, '空库启动前不得预写访问表');

  const h = await startMainHost(t, { workDir, clock, capability, capabilityInEnv: true });
  assert.equal(h.host.state, 'running');
  assert.equal(existsSync(join(dataDir, 'device-access.json')), true, '访问表由真实启动接线写入');
  assert.equal(JSON.stringify(h.host.launcher ?? {}).includes(launcherToken), false, 'Host 对外对象不得暴露启动器令牌');
  const registeredA = h.host.clients.register({ kind: 'mcp', projectKey: PROJECT_A });
  const registeredB = h.host.clients.register({ kind: 'mcp', projectKey: PROJECT_B });

  // 启动器令牌读取自己的绑定（真实 dispatcher 启动器面）。
  const got = await h.callLauncher(launcherToken, LAUNCHER_DEVICE_ACCESS_GET);
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.value.projectKey, PROJECT_A);
  assert.equal(got.value.revision, 1);
  assert.equal(got.value.devices.length, 1);
  assert.equal(got.value.devices[0].deviceId, `esp32s3:${MAC_A}`);

  // 同项目公开 Debug 首连：经真实访问表投影并启动驱动。
  const opened = await h.callDebug(registeredA.token, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot8-open-a'));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(h.adapterState.created, 1);
  const closed = await h.callDebug(registeredA.token, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: opened.value.session.sessionId, generation: opened.value.session.generation,
  });
  assert.equal(closed.ok, true, JSON.stringify(closed));

  // 跨项目项目令牌零驱动。
  const cross = await h.callDebug(registeredB.token, PROJECT_B, 'debug.session', openParams(MAC_A, PROBE_A, 'dot8-open-b'));
  debugError(cross, 'permission_denied', 'device-not-authorized');
  assert.equal(h.adapterState.created, 1, '跨项目不得构造驱动');

  // 项目令牌、root shell 都不能调用启动器能力面；启动器令牌也不能冒充公开动作身份。
  const projectLauncher = await h.callLauncher(registeredA.token, LAUNCHER_DEVICE_ACCESS_GET);
  debugError(projectLauncher, 'host/unauthorized');
  const rootLauncher = await h.callLauncher(h.host.clients.rootToken, LAUNCHER_DEVICE_ACCESS_GET);
  debugError(rootLauncher, 'host/unauthorized');
  const launcherPublic = await h.host.dispatcher.dispatch(
    { action: 'sessions.list', params: { projectKey: PROJECT_A }, client: { kind: 'cli', pid: 1 } },
    { token: launcherToken },
  );
  debugError(launcherPublic, 'host/unauthorized');

  // 启动器能力不能突破绑定项目/设备范围，版本冲突结构化拒绝。
  const wrongProject = await h.callLauncher(launcherToken, LAUNCHER_DEVICE_ACCESS_GET, { projectKey: PROJECT_B });
  debugError(wrongProject, 'session/scope-required', 'launcher-project-mismatch');
  const outOfScope = await h.callLauncher(launcherToken, LAUNCHER_DEVICE_ACCESS_SET, {
    devices: [accessRefB()], expectedRevision: 1,
  });
  debugError(outOfScope, 'host/unauthorized', 'launcher-device-out-of-scope');
  const stale = await h.callLauncher(launcherToken, LAUNCHER_DEVICE_ACCESS_SET, {
    devices: [accessRefA()], expectedRevision: 0,
  });
  debugError(stale, 'device/stale', 'access-revision-mismatch');
  assert.equal(stale.error.details?.revision, 1);
  assert.equal(got.value.devices.length, 1, '越界/冲突失败不得改写访问表');

  // 显式撤销立即生效：空集合写入后同项目 open 零新驱动。
  const revoked = await h.callLauncher(launcherToken, LAUNCHER_DEVICE_ACCESS_SET, {
    devices: [], expectedRevision: 1,
  });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(revoked.value.revision, 2);
  assert.equal(revoked.value.devices.length, 0);
  const deniedAfterRevoke = await h.callDebug(registeredA.token, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot8-after-revoke'));
  debugError(deniedAfterRevoke, 'permission_denied', 'device-not-authorized');
  assert.equal(h.adapterState.created, 1, '显式撤销后不得再启动新驱动');

  // 启动器能力过期后结构化拒绝。
  clock.value = capability.expiresAt + 1;
  const expired = await h.callLauncher(launcherToken, LAUNCHER_DEVICE_ACCESS_GET);
  debugError(expired, 'host/unauthorized', 'launcher-capability-expired');
});

test('DOT-008: 无启动器输入保留已有有效绑定；撤销后重启不复活；过期/陈旧/非法输入结构化拒绝', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'dot8-restart-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const launcherToken = token43(12);
  const capability = capabilityOf({ token: launcherToken });
  const rootToken = token43(72);

  // ① 首次启动：启动器能力写入访问表，公开 Debug 可首连。
  const first = await startMainHost(t, { workDir, capability, rootToken });
  const regA1 = first.host.clients.register({ kind: 'mcp', projectKey: PROJECT_A });
  const open1 = await first.callDebug(regA1.token, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot8-restart-open1'));
  assert.equal(open1.ok, true, JSON.stringify(open1));
  assert.equal(first.adapterState.created, 1);
  await first.callDebug(regA1.token, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: open1.value.session.sessionId, generation: open1.value.session.generation,
  });
  await first.host.dispose();
  const persisted = JSON.parse(await readFile(join(workDir, 'data', 'device-access.json'), 'utf8'));
  assert.equal(persisted.projects[PROJECT_A].revision, 1);
  assert.equal(persisted.projects[PROJECT_A].devices.length, 1);
  assert.equal(JSON.stringify(persisted).includes(launcherToken), false, '启动器令牌绝不落盘');

  // ② 无启动器输入重启：不覆盖已有有效绑定，同项目仍可首连。
  const second = await startMainHost(t, { workDir, clock: { value: CLOCK0 + 1000 }, rootToken });
  assert.equal(second.host.state, 'running');
  const regA2 = second.host.clients.register({ kind: 'mcp', projectKey: PROJECT_A });
  const open2 = await second.callDebug(regA2.token, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot8-restart-open2'));
  assert.equal(open2.ok, true, JSON.stringify(open2));
  assert.equal(second.adapterState.created, 1);
  await second.callDebug(regA2.token, PROJECT_A, 'debug.session', {
    action: 'close', devSessionId: open2.value.session.sessionId, generation: open2.value.session.generation,
  });

  await second.host.dispose();

  // ③ 启动器更新已绑定范围（同 refs，expectedRevision=1 -> revision 2），再用显式空集合撤销到 revision 3。
  const third = await startMainHost(t, {
    workDir, clock: { value: CLOCK0 + 2000 }, rootToken,
    capability: { ...capability, expectedRevision: 1 },
  });
  const revoked = await third.callLauncher(launcherToken, LAUNCHER_DEVICE_ACCESS_SET, {
    devices: [], expectedRevision: 2,
  });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(revoked.value.revision, 3);
  await third.host.dispose();

  // ④ 撤销后无输入重启不复活。
  const fourth = await startMainHost(t, { workDir, clock: { value: CLOCK0 + 3000 }, rootToken });
  const regA4 = fourth.host.clients.register({ kind: 'mcp', projectKey: PROJECT_A });
  const denied = await fourth.callDebug(regA4.token, PROJECT_A, 'debug.session', openParams(MAC_A, PROBE_A, 'dot8-restart-revoked'));
  debugError(denied, 'permission_denied', 'device-not-authorized');
  assert.equal(fourth.adapterState.created, 0, '撤销后重启不得复活或构造驱动');
  await fourth.host.dispose();

  // ⑤ 陈旧 capability（expectedRevision=0）重启被结构化拒绝，且不覆盖已撤销表。
  await assert.rejects(
    () => startMainHost(t, { workDir, capability, rootToken }),
    (error) => error?.code === 'device/stale' && error?.details?.reason === 'access-revision-mismatch'
      && error?.details?.revision === 3,
  );
  const afterStale = JSON.parse(await readFile(join(workDir, 'data', 'device-access.json'), 'utf8'));
  assert.equal(afterStale.projects[PROJECT_A].revision, 3);
  assert.deepEqual(afterStale.projects[PROJECT_A].devices, []);

  // ⑥ 过期/不可验证信封在启动前拒绝，返回结构化原因。
  await assert.rejects(
    () => startMainHost(t, {
      workDir,
      capability: capabilityOf({ token: token43(13), expiresAt: CLOCK0 - 500 }),
      rootToken,
    }),
    (error) => error?.code === 'host/unauthorized' && error?.details?.reason === 'launcher-capability-expired',
  );
  await assert.rejects(
    () => startMainHost(t, {
      workDir,
      capability: { ...capabilityOf({ token: token43(14) }), extra: 'not-allowed' },
      rootToken,
    }),
    (error) => error?.code === 'session/validation-failed' && error?.details?.reason === 'launcher-capability-invalid',
  );
  await assert.rejects(
    () => startMainHost(t, {
      workDir,
      capability: { ...capabilityOf({ token: token43(18) }), token: 'not-a-token' },
      rootToken,
    }),
    (error) => error?.code === 'host/unauthorized' && error?.details?.reason === 'launcher-capability-token-invalid',
  );
  await assert.rejects(
    () => startMainHost(t, {
      workDir,
      capability: { ...capabilityOf({ token: token43(19) }), version: 2 },
      rootToken,
    }),
    (error) => error?.code === 'session/validation-failed'
      && error?.details?.reason === 'launcher-capability-version-unsupported',
  );
  await assert.rejects(
    () => startMainHost(t, {
      workDir,
      capability: { ...capabilityOf({ token: token43(20) }), devices: [{ deviceId: `esp32s3:${MAC_A}`, target: { kind: 'esp32s3', mac: MAC_A } }] },
      rootToken,
    }),
    (error) => error?.code === 'session/validation-failed'
      && error?.details?.reason === 'launcher-capability-device-ref-invalid',
  );
});

/* ───────────────────────── 真实 app/main.mjs 进程入口 ───────────────────────── */

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function isolatedEnv(home) {
  return {
    ...process.env,
    SKYLIGHT_HOME: home,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
}

function startChild(t, { env }) {
  const child = spawn(process.execPath, [join(ROOT, 'app', 'main.mjs'), '--shell=never'], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return { child, tail: () => stderr };
}

function waitExit(child, timeoutMs = 15_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`child did not exit in ${timeoutMs}ms`)), timeoutMs);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolvePromise({ code, signal }); });
  });
}

async function waitFor(check, { label, timeoutMs = 10_000, tail = () => '' }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = null;
    try { value = await check(); } catch { value = null; }
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`${label} timeout (${timeoutMs}ms)\n${tail()}`);
    }
    await sleep(30);
  }
}

async function discoveryIn(home) {
  const directory = join(home, 'skylight');
  let names;
  try { names = await readdir(directory); } catch { return null; }
  const name = names.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name === undefined) return null;
  try {
    const parsed = JSON.parse(await readFile(join(directory, name), 'utf8'));
    return parsed !== null && typeof parsed === 'object' && typeof parsed.url === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

async function rpc(url, token, body) {
  const response = await fetch(`${url}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, body: await response.json() };
}

test('DOT-008 process entry: 真 app/main.mjs 读取启动器能力环境注入，经 /rpc 启动器面读写并拒绝 root shell', { timeout: 35_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dot8-entry-'));
  t.after(() => rm(home, { recursive: true, force: true }).catch(() => {}));
  const launcherToken = token43(15);
  const realNow = Date.now();
  const capability = capabilityOf({
    token: launcherToken,
    issuedAt: realNow - 1_000,
    expiresAt: realNow + 60_000,
  });
  const { child, tail } = startChild(t, {
    env: { ...isolatedEnv(home), SKYLIGHT_LAUNCHER_CAPABILITY: JSON.stringify(capability) },
  });
  const discovery = await waitFor(() => discoveryIn(home), { label: 'discovery', tail });
  const launcherGet = await rpc(discovery.url, launcherToken, {
    action: LAUNCHER_DEVICE_ACCESS_GET, params: {}, client: { kind: 'cli' },
  });
  assert.equal(launcherGet.status, 200, JSON.stringify(launcherGet.body));
  assert.equal(launcherGet.body.ok, true, JSON.stringify(launcherGet.body));
  assert.equal(launcherGet.body.value.projectKey, PROJECT_A);
  assert.equal(launcherGet.body.value.revision, 1);
  assert.equal(launcherGet.body.value.devices.length, 1);

  // root shell 令牌不能借道启动器能力面。
  const rootTry = await rpc(discovery.url, discovery.token, {
    action: LAUNCHER_DEVICE_ACCESS_GET, params: {}, client: { kind: 'shell' },
  });
  assert.equal(rootTry.body.ok, false, JSON.stringify(rootTry.body));
  assert.equal(rootTry.body.error.code, 'host/unauthorized');

  const revoked = await rpc(discovery.url, launcherToken, {
    action: LAUNCHER_DEVICE_ACCESS_SET, params: { devices: [], expectedRevision: 1 }, client: { kind: 'cli' },
  });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.ok, true, JSON.stringify(revoked.body));
  assert.equal(revoked.body.value.revision, 2);
  assert.equal(revoked.body.value.devices.length, 0);

  const shutdown = await rpc(discovery.url, discovery.token, {
    action: 'host.shutdown', params: { reason: 'dot8-test' }, client: { kind: 'shell' },
  });
  assert.equal(shutdown.body.ok, true, JSON.stringify(shutdown.body));
  const exited = await waitExit(child);
  assert.equal(exited.code, 0, `stderr:\n${tail()}`);
});

test('DOT-008 process entry: 过期启动器能力在启动前结构化拒绝并退出 1，不发布发现文件', { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dot8-entry-expired-'));
  t.after(() => rm(home, { recursive: true, force: true }).catch(() => {}));
  const expired = capabilityOf({
    token: token43(16),
    issuedAt: CLOCK0 - 60_000,
    expiresAt: CLOCK0 - 1_000,
  });
  // 使用真实当前时间使信封过期（createMainHost 默认 Date.now）。
  const now = Date.now();
  expired.issuedAt = now - 60_000;
  expired.expiresAt = now - 1_000;
  const { child, tail } = startChild(t, {
    env: { ...isolatedEnv(home), SKYLIGHT_LAUNCHER_CAPABILITY: JSON.stringify(expired) },
  });
  const exited = await waitExit(child);
  assert.equal(exited.code, 1, `stderr:\n${tail()}`);
  assert.match(tail(), /launcher-capability-expired/, `stderr 必须带结构化原因：\n${tail()}`);
  assert.equal(await discoveryIn(home), null, '拒绝启动不得发布发现文件');
});
