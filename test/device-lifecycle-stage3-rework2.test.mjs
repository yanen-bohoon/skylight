/**
 * 明窗设备生命周期 第三阶段返工第 2 轮正式回归（7757078 复审 6 项阻断）。
 *
 * 覆盖设备侧深睡证据模型（sleep-enter + offline + wake-boot）、普通拔插/迁移/烧录复位不计唤醒、
 * 跨端口迁移不吞唤醒、catalog gap 区间覆盖、flashesTruncated 真实上限；
 * 全部走生产组合根 createHostServices + 真实 HTTP /mcp + /rpc，
 * 只使用隔离替身（fake transport、in-memory catalog、fake cp.spawn、虚拟时钟），不接真机。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';

import { createHostServices } from '../app/services.mjs';
import { installFlashGrantFixture } from './flash-grant-fixture.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { resolveScope } from '../host/project-scope.js';
import { discoveryFileName } from '../app/announce.mjs';
import * as protocol from '../host/protocol.js';
import { createHostLink, createStdioServer } from '../mcp/proxy.mjs';
import { PROTOCOL_VERSION, DEV_SESSION_MODEL_VERSION } from '../host/protocol.js';
import { FlashRecordStore } from '../host/flash-records.js';
import { DeviceEvidenceService, isSleepEnterEvidenceLine, isWakeBootEvidenceLine } from '../host/device-evidence.js';
import * as face from '../host/mcp-face.js';

const PROJECT = 'proj-stage3-rework2';
const ROOT_TOKEN = Buffer.alloc(32, 29).toString('base64url');
const BIN = Buffer.from([0xe9, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70]);
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const pnp = (id, port) => ({ path: port, pnpId: id });
const iso = (ms) => new Date(ms).toISOString();

const SLEEP_ENTER = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds\r\n';
const POWERON_BANNER = 'ESP-ROM:esp32s3-20210327\r\nrst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\n';
const WAKE_BANNER = 'ESP-ROM:esp32s3-20210327\r\nrst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\nI (10) boot: wakeup from deep sleep\r\n';

class FakeTransport {
  constructor({ onSetSignals = null, onOpen = null } = {}) {
    this.opened = false;
    this.closed = false;
    this.sent = [];
    this.signals = [];
    this.dataListener = null;
    this.closeListener = null;
    this.onSetSignals = onSetSignals;
    this.onOpen = onOpen;
  }
  async open() {
    this.opened = true;
    await this.onOpen?.(this);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeListener?.();
  }
  onClose(listener) { this.closeListener = listener; return () => { if (this.closeListener === listener) this.closeListener = null; }; }
  onError() { return () => {}; }
  onData(listener) { this.dataListener = listener; return () => { if (this.dataListener === listener) this.dataListener = null; }; }
  async write(data) { this.sent.push(String(data)); }
  async setSignals(signal) {
    this.signals.push(signal);
    await this.onSetSignals?.(this, signal);
  }
  emitData(text) { this.dataListener?.(text); }
  emitClose() {
    this.closed = true;
    const listener = this.closeListener;
    this.closeListener = null;
    listener?.();
  }
}

function createCatalog(initial = []) {
  return {
    ports: initial.map((port) => ({ ...port })),
    scans: 0,
    fail: false,
    async list() {
      this.scans += 1;
      if (this.fail) throw Object.assign(new Error('catalog scan failed'), { code: 'catalog/scan-failed' });
      return this.ports;
    },
  };
}

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await wait(10);
  }
}

async function createStack(t, {
  dir = null,
  catalog = null,
  initialPorts = [],
  clock = null,
  onSetSignals = null,
} = {}) {
  const workDir = dir ?? await mkdtemp(path.join(tmpdir(), 's3-r2-'));
  const sharedClock = clock ?? { value: 1_800_700_000_000 };
  const portCatalog = catalog ?? createCatalog(initialPorts);
  const transports = [];
  const spawnCalls = [];
  const stack = {
    dir: workDir,
    catalog: portCatalog,
    clock: sharedClock,
    transports,
    spawnCalls,
    stopped: false,
  };
  const transportFactory = () => {
    const transport = new FakeTransport({
      onSetSignals: (current, signal) => (
        onSetSignals !== null
          ? onSetSignals(current, signal, stack)
          : (signal.rts === true ? current.emitData('I (10) boot: RX ready\r\n') : undefined)
      ),
    });
    transports.push(transport);
    return transport;
  };
  const root = createHostServices({
    env: {},
    dataDir: path.join(workDir, 'data'),
    logsDir: path.join(workDir, 'logs'),
    warn: () => {},
    catalog: portCatalog,
    transportFactory,
    now: () => sharedClock.value,
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const tokens = new Map();
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: root,
    now: () => sharedClock.value,
  });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  stack.root = root;
  stack.dispatcher = dispatcher;
  stack.host = host;
  stack.baseUrl = baseUrl;
  const grantFixture = installFlashGrantFixture(root, { projectKey: PROJECT });

  const originalSpawn = cp.spawn;
  cp.spawn = (_command, args = []) => {
    const list = [...args];
    spawnCalls.push(list);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() { queueMicrotask(() => child.emit('close', null)); },
    });
    queueMicrotask(() => {
      if (list.includes('chip_id')) child.stdout.emit('data', 'Chip is ESP32-S3\nFlash size: 4MB\n');
      if (list.includes('write_flash')) child.stdout.emit('data', 'Wrote\nHash of data verified.\n');
      child.emit('close', 0);
    });
    return child;
  };
  syncBuiltinESMExports();

  stack.tokenFor = (projectKey) => {
    if (!tokens.has(projectKey)) {
      const granted = clients.register({ kind: 'mcp', projectKey });
      tokens.set(projectKey, granted.token);
    }
    return tokens.get(projectKey);
  };
  stack.callMcp = async (projectKey, name, params = {}) => {
    const token = stack.tokenFor(projectKey);
    const prepared = name === 'serial_flash' ? grantFixture.prepareFlashParams(params, projectKey) : params;
    const response = await fetch(`${baseUrl}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: { project: projectKey, ...prepared } },
      }),
    });
    const body = await response.json();
    const payload = grantFixture.recordSession(JSON.parse(body.result.content[0].text), projectKey);
    return {
      isError: body.result?.isError === true ? true : undefined,
      payload,
    };
  };
  stack.callRpc = async (action, params = {}, token = ROOT_TOKEN) => {
    const projectKey = typeof params?.projectKey === 'string' && params.projectKey !== '' ? params.projectKey : PROJECT;
    const prepared = action === 'serial.flash' ? grantFixture.prepareFlashParams(params, projectKey) : params;
    const response = await fetch(`${baseUrl}${protocol.ENDPOINTS.RPC}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [protocol.TOKEN_HEADER]: token },
      body: JSON.stringify({ action, params: prepared, client: { kind: 'shell', pid: 42 } }),
    });
    return grantFixture.recordSession(await response.json(), projectKey);
  };
  stack.callStdio = async (projectKey, name, params = {}) => {
    const hostPid = process.pid;
    const discoveryFile = path.join(workDir, discoveryFileName(hostPid, ROOT_TOKEN));
    writeFileSync(discoveryFile, JSON.stringify({
      v: 1, pid: hostPid, url: baseUrl, token: ROOT_TOKEN, startedAt: 1, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
    }));
    const link = createHostLink({
      directory: workDir,
      pipe: `\\\\.\\pipe\\s3-r2-stdio-${randomUUID()}`,
      lockFile: path.join(workDir, 'host.lock.json'),
      hello: async () => ({ v: 1, op: 'hello', ok: true, pid: hostPid, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION, startedAt: 1, discoveryFile }),
      readLock: async () => ({ value: undefined }),
      probeHealth: async (url) => {
        const response = await fetch(`${url}${protocol.ENDPOINTS.HEALTH}`);
        const body = await response.json();
        return { state: 'alive', pid: body.pid };
      },
      probeLive: async () => ({ alive: true, pid: hostPid, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION, state: 'running' }),
      spawn: () => { throw new Error('host already running'); },
      argv: [],
      env: {},
      warn: () => {},
    });
    const input = new PassThrough();
    const output = new PassThrough();
    createStdioServer({ host: link, input, output, stderr: new PassThrough() });
    const inbox = [];
    const waiters = [];
    let buffer = '';
    output.setEncoding('utf8');
    output.on('data', (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line === '') continue;
        inbox.push(JSON.parse(line));
        for (const resolve of waiters.splice(0)) resolve();
      }
    });
    const next = async () => {
      while (inbox.length === 0) await new Promise((resolve) => waiters.push(resolve));
      return inbox.shift();
    };
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
    await next();
    input.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name, arguments: { project: projectKey, ...params } },
    })}\n`);
    const line = await next();
    input.end?.();
    return {
      isError: line.result?.isError === true ? true : undefined,
      payload: JSON.parse(line.result.content[0].text),
    };
  };
  stack.scopeFor = (projectKey = PROJECT) => resolveScope({ level: 'project', projectKey });
  stack.session = (id, projectKey = PROJECT) => root.sessions.getSession(id, { scope: stack.scopeFor(projectKey) });
  stack.latestTransport = () => {
    const open = transports.filter((entry) => entry.opened && !entry.closed);
    return open[open.length - 1] ?? null;
  };
  stack.openSession = async ({
    projectKey = PROJECT,
    portPath = 'COM7',
    stableId = 'A',
    baudRate = 115200,
  } = {}) => {
    const opened = await stack.callMcp(projectKey, 'serial_open', { port: portPath, stableId, baudRate });
    assert.equal(opened.isError, undefined, JSON.stringify(opened));
    assert.equal(opened.payload.ok, true, JSON.stringify(opened));
    const id = opened.payload.session.id;
    const session = stack.session(id, projectKey);
    await waitUntil(() => session.getState() === 'connected', 5000, `session ${stableId} connected`);
    return { id, session, opened };
  };
  stack.report = async (projectKey, params = {}) => {
    const res = await stack.callMcp(projectKey, 'serial_status', params);
    assert.equal(res.isError, undefined, JSON.stringify(res));
    assert.equal(res.payload.ok, true, JSON.stringify(res));
    return res.payload;
  };
  stack.timelineEvents = async (deviceId = 'A', projectKey = PROJECT) => {
    const query = await root.timeline.query({ projectKey, deviceId, now: sharedClock.value });
    return query.events;
  };
  stack.stop = async () => {
    if (stack.stopped) return;
    stack.stopped = true;
    cp.spawn = originalSpawn;
    syncBuiltinESMExports();
    await host.close();
    await root.dispose();
  };
  t.after(async () => { await stack.stop(); });
  return stack;
}

async function cleanupDir(t, dir) {
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
}

async function waitEvent(stack, deviceId, predicate, label = 'event') {
  return await waitUntil(async () => {
    const events = await stack.timelineEvents(deviceId);
    return events.find(predicate) ?? null;
  }, 4000, label);
}

/* ───────────────────────── 阻断 1/2：首次连接与无证据拔插/迁移 ───────────────────────── */

test('R2-01 首次连接不计唤醒；2s 同 COM 普通拔插与换 COM 迁移无设备侧深睡证据时 physicalSleep:false、wakeups:0、complete:0 且列 unverified', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r2-01-'));
  const clock = { value: 1_800_700_100_000 };
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7'), pnp('B', 'COM8')], clock });
  await cleanupDir(t, dir);

  // A：首次连接 + POWERON 启动；无任何设备侧深睡/唤醒证据。
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  stack.latestTransport().emitData(`${POWERON_BANNER}I (1) boot: RX ready\r\n`);
  await waitEvent(stack, 'A', (event) => event.kind === 'boot');
  const initial = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(initial.cycles.wakeups, 0, '首次连接（即使有 POWERON_RESET 启动）不得计 wakeups');
  assert.equal(initial.cycles.complete, 0);
  assert.deepEqual(initial.events.map((event) => event.kind), ['online', 'boot']);

  // 2s 拔插（同 COM7，无深睡日志）→ 不计唤醒、不标 physicalSleep、不 complete，列 unverified。
  stack.latestTransport().emitClose();
  await waitUntil(() => a.session.getState() === 'waiting-device', 3000, 'A waiting-device');
  await waitEvent(stack, 'A', (event) => event.kind === 'offline');
  clock.value += 2000;
  await waitUntil(() => a.session.getState() === 'connected', 5000, 'A reconnected same COM');
  const afterUnplug = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(afterUnplug.cycles.wakeups, 0, '普通拔插不得增加 wakeups');
  assert.equal(afterUnplug.cycles.complete, 0, '普通拔插不得产生 complete 周期');
  const offlineA = afterUnplug.events.find((event) => event.kind === 'offline');
  assert.equal(offlineA.details?.physicalSleep, false, '无设备侧深睡证据时 physicalSleep 必须为 false');
  assert.equal(afterUnplug.cycles.items[0].complete, false);
  assert.equal(afterUnplug.cycles.items[0].reason, 'no-deep-sleep-evidence');
  assert.equal(afterUnplug.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'no-deep-sleep-evidence'), true);
  assert.ok(afterUnplug.unverified.length > 0);

  // B：普通换口 COM8→COM10（无深睡证据）→ 记 migrated，不计唤醒、不 complete。
  const b = await stack.openSession({ portPath: 'COM8', stableId: 'B' });
  stack.latestTransport().emitData('I (1) boot: RX ready\r\n');
  await waitEvent(stack, 'B', (event) => event.kind === 'boot');
  stack.latestTransport().emitClose();
  await waitUntil(() => b.session.getState() === 'waiting-device', 3000, 'B waiting-device');
  await waitEvent(stack, 'B', (event) => event.kind === 'offline');
  stack.catalog.ports = [pnp('A', 'COM7'), pnp('B', 'COM10')];
  await waitUntil(() => b.session.getState() === 'connected'
    && String(b.session.getInfo().path).toUpperCase() === 'COM10', 5000, 'B migrated to COM10');
  await waitEvent(stack, 'B', (event) => event.kind === 'migrated');
  stack.latestTransport().emitData('I (2) boot: RX ready after port change\r\n');
  await waitUntil(async () => (await stack.timelineEvents('B')).filter((event) => event.kind === 'boot').length >= 2, 3000, 'B second boot');
  const reportB = await stack.report(PROJECT, { stableId: 'B' });
  assert.equal(reportB.cycles.wakeups, 0, '无证据换口迁移不得增加 wakeups');
  assert.equal(reportB.cycles.complete, 0, '无证据换口迁移不得产生 complete 周期');
  assert.equal(reportB.events.find((event) => event.kind === 'offline').details?.physicalSleep, false);
  assert.equal(reportB.events.some((event) => event.kind === 'migrated'), true);
  assert.equal(reportB.cycles.items.every((item) => item.complete === false), true);
});

/* ───────────────────────── 阻断 3/4：设备侧深睡证据模型（同口/跨口/反例） ───────────────────────── */

test('R2-02 sleep-enter + offline + DEEPSLEEP_RESET：同端口与跨端口迁移都计 1 次真实唤醒、周期 complete、证据引用可回溯；仅单侧证据不计唤醒并列 unverified', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r2-02-'));
  const clock = { value: 1_800_700_200_000 };
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7'), pnp('C', 'COM11')], clock });
  await cleanupDir(t, dir);

  for (const samePort of [true, false]) {
    const deviceId = samePort ? 'A' : 'C';
    const startPort = samePort ? 'COM7' : 'COM11';
    const nextPort = samePort ? 'COM7' : 'COM12';
    const opened = await stack.openSession({ portPath: startPort, stableId: deviceId });
    stack.latestTransport().emitData(`${POWERON_BANNER}I (10) boot: RX ready\r\n`);
    await waitEvent(stack, deviceId, (event) => event.kind === 'boot');
    stack.latestTransport().emitData(SLEEP_ENTER);
    const sleepEvent = await waitEvent(stack, deviceId, (event) => event.kind === 'sleep-enter', 'sleep-enter');
    assert.equal(sleepEvent.evidenceRefs.length >= 1, true);
    stack.latestTransport().emitClose();
    await waitUntil(() => opened.session.getState() === 'waiting-device', 3000, `${deviceId} waiting-device`);
    const offline = await waitEvent(stack, deviceId, (event) => event.kind === 'offline', `${deviceId} offline`);
    assert.equal(offline.details?.physicalSleep, true, '有 sleep-enter 证据的离线标 physicalSleep:true');
    clock.value += 300_000;
    if (!samePort) stack.catalog.ports = [pnp('A', 'COM7'), pnp('C', 'COM12')];
    await waitUntil(() => opened.session.getState() === 'connected'
      && String(opened.session.getInfo().path).toUpperCase() === nextPort, 5000, `${deviceId} wake on ${nextPort}`);
    stack.latestTransport().emitData(`${WAKE_BANNER}I (20) boot: RX ready\r\n`);
    const wakeEvent = await waitEvent(stack, deviceId, (event) => event.kind === 'wake-boot', `${deviceId} wake-boot`);
    const report = await stack.report(PROJECT, { stableId: deviceId });
    assert.equal(report.cycles.wakeups, 1, `${samePort ? '同端口' : '跨端口'}: 计 1 次真实深睡唤醒`);
    assert.equal(report.cycles.complete, 1, `${samePort ? '同端口' : '跨端口'}: 首周期 complete:true`);
    const first = report.cycles.items[0];
    assert.equal(first.complete, true);
    assert.equal(first.wakeupConfirmed, true);
    assert.equal(first.boot, true);
    assert.equal(first.sleepEnterEvidenceRefs.length > 0, true);
    assert.equal(first.wakeBootEvidenceRefs.length > 0, true);
    assert.equal(report.cycles.items.at(-1).open, true);
    if (!samePort) {
      const migrated = report.events.find((event) => event.kind === 'migrated');
      assert.ok(migrated, '跨端口迁移必须作为同一设备时间线的迁移事件保留');
      assert.equal(String(migrated.fromPort).toUpperCase(), 'COM11');
      assert.equal(String(migrated.toPort).toUpperCase(), 'COM12');
      assert.equal(migrated.details?.wakeup, false, '迁移事件本身不直接计醒，唤醒由同日时间线 wake-boot 证据推导');
    }
    // 证据引用可回溯：sleep-enter / wake-boot 的 log 引用按 offsetBytes、raw 引用按 byteOffset 读回原文。
    for (const [event, expected] of [
      [report.events.find((item) => item.kind === 'sleep-enter'), 'Entering deep sleep'],
      [wakeEvent, 'DEEPSLEEP_RESET'],
    ]) {
      const logRef = event.evidenceRefs.find((ref) => ref.kind === 'log');
      const rawRef = event.evidenceRefs.find((ref) => ref.kind === 'raw');
      assert.ok(logRef && rawRef, '需要 log/raw 两条单形状引用');
      assert.equal(logRef.sessionId, opened.id);
      assert.equal(Number.isInteger(logRef.lineCursor) && logRef.lineCursor >= 1, true);
      assert.equal(Number.isInteger(logRef.offsetBytes) && logRef.offsetBytes >= 0, true);
      assert.equal(Number.isInteger(rawRef.byteOffset) && rawRef.byteOffset >= 0, true);
      const raw = await stack.callMcp(PROJECT, 'serial_raw_read', { devSessionId: opened.id, byteOffset: rawRef.byteOffset, maxBytes: 160 });
      assert.equal(raw.payload.ok, true);
      assert.match(Buffer.from(raw.payload.bytes, 'base64').toString('utf8'), new RegExp(expected));
      const archive = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: opened.id, offsetBytes: logRef.offsetBytes, maxBytes: 4096 });
      assert.equal(archive.payload.ok, true);
      assert.match(Buffer.from(archive.payload.bytes, 'base64').toString('utf8'), new RegExp(expected));
    }
  }

  // 反例 1：只有 sleep-enter + offline，没有 wake-boot → 不计唤醒、不 complete，unverified 列 missing-wake-boot-evidence。
  stack.catalog.ports = [pnp('A', 'COM7'), pnp('C', 'COM12'), pnp('D', 'COM13')];
  const onlySleep = await stack.openSession({ portPath: 'COM13', stableId: 'D' });
  stack.latestTransport().emitData('I (1) boot: RX ready\r\n');
  await waitEvent(stack, 'D', (event) => event.kind === 'boot');
  stack.latestTransport().emitData(SLEEP_ENTER);
  await waitEvent(stack, 'D', (event) => event.kind === 'sleep-enter');
  stack.latestTransport().emitClose();
  await waitUntil(() => onlySleep.session.getState() === 'waiting-device', 3000, 'D waiting-device');
  await waitEvent(stack, 'D', (event) => event.kind === 'offline');
  await waitUntil(() => onlySleep.session.getState() === 'connected', 5000, 'D reconnected');
  stack.latestTransport().emitData('I (5) boot: RX ready (no reset cause)\r\n');
  await wait(150);
  const reportD = await stack.report(PROJECT, { stableId: 'D' });
  assert.equal(reportD.cycles.wakeups, 0, '只有 sleep-enter 无 wake-boot 不得计唤醒');
  assert.equal(reportD.cycles.complete, 0);
  assert.equal(reportD.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'missing-wake-boot-evidence'), true);

  // 反例 2：首次连接只有 wake-boot（DEEPSLEEP_RESET）而无 sleep-enter → 不计唤醒、不 complete，列 missing-sleep-enter-evidence。
  stack.catalog.ports = [pnp('A', 'COM7'), pnp('C', 'COM12'), pnp('D', 'COM13'), pnp('E', 'COM14')];
  await stack.openSession({ portPath: 'COM14', stableId: 'E' });
  stack.latestTransport().emitData(`${WAKE_BANNER}I (7) boot: RX ready\r\n`);
  await waitEvent(stack, 'E', (event) => event.kind === 'wake-boot');
  const reportE = await stack.report(PROJECT, { stableId: 'E' });
  assert.equal(reportE.cycles.wakeups, 0, '只有 wake-boot 无 sleep-enter 不得计唤醒');
  assert.equal(reportE.cycles.complete, 0);
  assert.equal(reportE.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'missing-sleep-enter-evidence'), true);
});

/* ───────────────────────── 阻断 2 延伸：烧录挂起/reset 不计唤醒 ───────────────────────── */

test('R2-03 烧录挂起恢复、resetAfter:hard 与独立 reset 不增加 wakeups，flash→reset→boot 的 flashId/bootEpoch 关联保持', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r2-03-'));
  const firmwarePath = path.join(dir, 'fw.bin');
  await writeFile(firmwarePath, BIN);
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7')] });
  await cleanupDir(t, dir);
  const { id, session } = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  stack.latestTransport().emitData('I (1) boot: RX ready\r\n');
  await waitEvent(stack, 'A', (event) => event.kind === 'boot');

  // 先建立一次真实深睡唤醒作为基线 wakeups=1，确保后续烧录动作“不增加”而非只是 0→0。
  stack.latestTransport().emitData(SLEEP_ENTER);
  await waitEvent(stack, 'A', (event) => event.kind === 'sleep-enter');
  stack.latestTransport().emitClose();
  await waitUntil(() => session.getState() === 'waiting-device', 3000, 'waiting-device');
  await waitEvent(stack, 'A', (event) => event.kind === 'offline');
  stack.catalog.ports = [];
  stack.clock.value += 300_000;
  stack.catalog.ports = [pnp('A', 'COM7')];
  await waitUntil(() => session.getState() === 'connected', 5000, 'wake connected');
  stack.latestTransport().emitData(`${WAKE_BANNER}I (2) boot: RX ready after wake\r\n`);
  await waitEvent(stack, 'A', (event) => event.kind === 'wake-boot');
  const baseline = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(baseline.cycles.wakeups, 1);
  assert.equal(baseline.cycles.complete, 1);
  const onlineBefore = baseline.events.filter((event) => event.kind === 'online').length;
  const lastEpochBefore = baseline.events.filter((event) => event.kind === 'online').at(-1).bootEpoch;

  // 1) 普通 flash（suspend/resume，无 reset）：不产生新 online、不增 wakeups、不推进 bootEpoch。
  const plain = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'flash', devSessionId: id, firmwarePath, offset: '0x10000', expectedChip: 'esp32s3',
    sha256: sha256(BIN), timeoutMs: 5000,
  });
  assert.equal(plain.payload.ok, true, JSON.stringify(plain));
  await waitEvent(stack, 'A', (event) => event.kind === 'flash');
  const afterPlain = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(afterPlain.cycles.wakeups, 1, '烧录挂起恢复不增加 wakeups');
  assert.equal(afterPlain.events.filter((event) => event.kind === 'online').length, onlineBefore, '烧录挂起恢复不产生新 online');
  assert.equal(afterPlain.events.filter((event) => event.kind === 'online').at(-1).bootEpoch, lastEpochBefore);

  // 2) resetAfter hard：flash<reset<boot 顺序，reset/boot 共享新 bootEpoch 与 flashId，wakeups 不变。
  const withReset = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'flash', devSessionId: id, firmwarePath, offset: '0x10000', expectedChip: 'esp32s3',
    sha256: sha256(BIN), timeoutMs: 5000, resetAfter: 'hard', bootLogMs: 80, resetTimeoutMs: 1000,
  });
  assert.equal(withReset.payload.ok, true, JSON.stringify(withReset));
  assert.equal(withReset.payload.outcome, 'succeeded');
  await waitUntil(async () => {
    const events = await stack.timelineEvents('A');
    return events.filter((event) => event.kind === 'flash').length >= 2 && events.some((event) => event.kind === 'reset');
  }, 3000, 'flash + reset');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'boot' && event.bootEpoch === lastEpochBefore + 1), 3000, 'reset boot');
  const afterReset = await stack.report(PROJECT, { stableId: 'A' });
  const resetEvent = afterReset.events.find((event) => event.kind === 'reset');
  assert.ok(resetEvent);
  assert.equal(resetEvent.flashId, withReset.payload.flashId);
  assert.equal(resetEvent.bootEpoch, lastEpochBefore + 1, 'reset 只推进一次 bootEpoch');
  const postResetBoot = afterReset.events.find((event) => event.kind === 'boot' && event.seq > resetEvent.seq);
  assert.ok(postResetBoot && postResetBoot.bootEpoch === resetEvent.bootEpoch, '复位后 boot 与 reset 共享 bootEpoch');
  assert.equal(afterReset.cycles.wakeups, 1, '烧录复位不增加 wakeups');

  // 3) 独立 reset：不增加 wakeups，bootEpoch 继续单次推进，携带 reset- 关联 id。
  const standalone = await stack.callMcp(PROJECT, 'serial_flash', { action: 'reset', devSessionId: id, bootLogMs: 80, resetTimeoutMs: 1000 });
  assert.equal(standalone.payload.ok, true, JSON.stringify(standalone));
  assert.equal(standalone.payload.reset.applied, true);
  await waitUntil(async () => (await stack.timelineEvents('A')).filter((event) => event.kind === 'reset').length >= 2, 3000, 'second reset');
  const afterStandalone = await stack.report(PROJECT, { stableId: 'A' });
  const resets = afterStandalone.events.filter((event) => event.kind === 'reset');
  assert.equal(resets[1].bootEpoch, resetEvent.bootEpoch + 1);
  assert.match(String(resets[1].flashId), /^reset-/);
  const postStandaloneBoot = afterStandalone.events.find((event) => event.kind === 'boot' && event.seq > resets[1].seq);
  assert.ok(postStandaloneBoot && postStandaloneBoot.bootEpoch === resets[1].bootEpoch);
  assert.equal(afterStandalone.cycles.wakeups, 1, '独立 reset 不增加 wakeups');
  assert.equal(afterStandalone.cycles.items.some((item) => item.reason === 'missing-offline'), false);
});

/* ───────────────────────── 阻断 5：catalog gap 覆盖周期 + dropped-lines ───────────────────────── */

test('R2-04 catalog 扫描失败 gap 覆盖离线周期：离线时与重连后周期均 incomplete/unverified，普通日志不提前闭合；dropped-lines gap 区间字段保留', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r2-04-'));
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7')] });
  await cleanupDir(t, dir);
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  stack.latestTransport().emitData('I (1) boot: RX ready\r\n');
  await waitEvent(stack, 'A', (event) => event.kind === 'boot');

  // 目录扫描失败 → open catalog gap。
  let catalogFail = true;
  stack.catalog.list = async () => {
    stack.catalog.scans += 1;
    if (catalogFail) throw new Error('scan failed');
    return stack.catalog.ports;
  };
  await waitUntil(async () => {
    const report = await stack.report(PROJECT, { stableId: 'A' });
    return report.gaps.some((gap) => gap.open === true && gap.reason === 'catalog-scan-failed');
  }, 6000, 'open catalog gap');
  // 普通日志行不得提前闭合 catalog gap（只由下一次成功扫描闭合）。
  stack.latestTransport().emitData('I (2) app: ordinary log during catalog failure\r\n');
  stack.latestTransport().emitData('I (3) boot: another boot line during failure\r\n');
  await wait(120);
  const duringOpen = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(duringOpen.gaps.some((gap) => gap.reason === 'catalog-scan-failed' && gap.open === true), true, '普通日志不提前闭合 catalog gap');
  assert.equal((await stack.timelineEvents('A')).some((event) => event.kind === 'gap' && event.reason === 'catalog-scan-failed'), false, 'gap 闭合事件只能在成功扫描后写入');

  // gap 覆盖期间物理离线：周期 1 必须 incomplete 并进入 unverified。
  stack.catalog.ports = [];
  stack.latestTransport().emitClose();
  await waitUntil(() => a.session.getState() === 'waiting-device', 3000, 'waiting-device');
  await waitEvent(stack, 'A', (event) => event.kind === 'offline');
  const rOffline = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(rOffline.cycles.items[0].complete, false, 'gap 覆盖期间的离线周期不得 complete');
  assert.equal(rOffline.cycles.items[0].gap, true);
  assert.equal(rOffline.cycles.items[0].reason, 'catalog-scan-failed');
  assert.equal(rOffline.unverified.some((entry) => entry.kind === 'gap' && entry.reason === 'catalog-scan-failed'), true);
  assert.equal(rOffline.cycles.complete, 0);

  // 下一次成功扫描闭合 gap，同端口重连并观测到普通启动行：被 gap 覆盖的周期 1 仍保持 incomplete/unverified。
  catalogFail = false;
  stack.catalog.ports = [pnp('A', 'COM7')];
  await waitUntil(() => a.session.getState() === 'connected', 8000, 'reconnect after scan recovery');
  stack.latestTransport().emitData('I (2) boot: RX ready after reconnect\r\n');
  await wait(250);
  const rAfter = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(rAfter.cycles.items[0].complete, false, '重连/gap 闭合后周期 1 仍不得 complete');
  assert.equal(rAfter.cycles.items[0].gap, true);
  const closedGap = rAfter.gaps.find((gap) => gap.reason === 'catalog-scan-failed' && gap.open === false);
  assert.ok(closedGap, '成功扫描后 catalog gap 闭合');
  assert.equal(Number.isInteger(closedGap.startSeq), true, 'gap 记录开始 seq 用于区间覆盖');
  assert.equal(rAfter.cycles.items[1]?.complete ?? false, false, '重连后的新周期不因旧 gap 被误判 complete，也不得凭无证据迁移/重连 complete');
  assert.equal(rAfter.cycles.wakeups, 0);

  // dropped-lines 时间线 gap：落盘失败/丢行统一记 reason dropped-lines，带区间字段与累计字段。
  stack.catalog.ports = [pnp('A', 'COM7'), pnp('B', 'COM8')];
  const b = await stack.openSession({ portPath: 'COM8', stableId: 'B' });
  b.session.notePersistFailure({ code: 'logs/queue-overflow', message: 'first burst' }, 10);
  const droppedEvent = await waitEvent(stack, 'B', (event) => event.kind === 'gap' && event.reason === 'dropped-lines', 'dropped-lines gap');
  assert.equal(droppedEvent.validity, 'unverified');
  assert.equal(droppedEvent.details?.count, 10);
  assert.equal(droppedEvent.details?.lostLines, 10);
  assert.equal(droppedEvent.details?.archivedLines, 0);
  assert.equal(droppedEvent.details?.lostLines + droppedEvent.details?.archivedLines, droppedEvent.details?.count);
  const reportB = await stack.report(PROJECT, { stableId: 'B' });
  assert.equal(reportB.gaps.some((gap) => gap.reason === 'dropped-lines'), true);
  assert.equal(reportB.unverified.some((entry) => entry.kind === 'gap' && entry.reason === 'dropped-lines'), true);
});

/* ───────────────────────── 阻断 5/回退：截断/省略启动日志 ───────────────────────── */

test('R2-05 截断/省略启动日志（行数上限与字符上限，均无 dropped 帧）落 gap/unverified，周期不得 complete（B3-1/B3-2 不回退）', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r2-05-'));
  const MANY = Array.from({ length: 260 }, (_, index) => `I (${index}) boot: line-${index} payload`).join('\r\n') + '\r\n';
  const BIG_CHARS = Array.from({ length: 60 }, (_, index) => `I (${index}) boot: ${'x'.repeat(400)}-${index}`).join('\r\n') + '\r\n';
  const stack = await createStack(t, {
    dir,
    initialPorts: [pnp('A', 'COM7'), pnp('B', 'COM8')],
    onSetSignals: async (transport, signal, current) => {
      if (signal.rts !== true) return;
      transport.emitData(current.mode === 'chars' ? BIG_CHARS : MANY);
    },
  });
  stack.mode = 'many';
  await cleanupDir(t, dir);

  // A：260 行超 200 行上限 → truncated/omittedLines/gap，boot unverified。
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  stack.latestTransport().emitData('I (1) boot: RX ready\r\n');
  await waitEvent(stack, 'A', (event) => event.kind === 'boot');
  const resetA = await stack.callMcp(PROJECT, 'serial_flash', { action: 'reset', devSessionId: a.id, bootLogMs: 100, resetTimeoutMs: 1000 });
  assert.equal(resetA.payload.ok, true, JSON.stringify(resetA));
  const bootLogA = resetA.payload.bootLog;
  assert.equal(bootLogA.truncated, true);
  assert.ok(bootLogA.omittedLines >= 60);
  assert.equal(bootLogA.gap, true);
  assert.equal(bootLogA.complete, false);
  assert.equal(bootLogA.lost, false);
  await waitEvent(stack, 'A', (event) => event.kind === 'gap' && event.reason === 'boot-log-gap', 'A boot-log-gap');
  const reportA = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(reportA.events.some((event) => event.kind === 'boot' && event.bootEpoch === 2 && event.validity === 'unverified'), true);
  assert.equal(reportA.events.some((event) => event.kind === 'boot' && event.bootEpoch === 2 && event.validity === 'observed'), false);
  assert.equal(reportA.gaps.some((gap) => gap.reason === 'boot-log-gap'), true);
  assert.equal(reportA.unverified.some((entry) => entry.kind === 'gap' && entry.reason === 'boot-log-gap'), true);
  assert.equal(reportA.cycles.items.some((item) => item.complete === true), false);
  assert.equal(reportA.cycles.complete, 0);

  // B：字符上限省略（60 长行 > 16KB，行数 < 200，无 dropped）→ 同样降级为 gap/unverified。
  stack.mode = 'chars';
  const b = await stack.openSession({ portPath: 'COM8', stableId: 'B' });
  stack.latestTransport().emitData('I (1) boot: RX ready\r\n');
  await waitEvent(stack, 'B', (event) => event.kind === 'boot');
  const resetB = await stack.callMcp(PROJECT, 'serial_flash', { action: 'reset', devSessionId: b.id, bootLogMs: 100, resetTimeoutMs: 1000 });
  assert.equal(resetB.payload.ok, true, JSON.stringify(resetB));
  const bootLogB = resetB.payload.bootLog;
  assert.ok(bootLogB.omittedLines > 0);
  assert.ok(bootLogB.lineCount < 200);
  assert.equal(bootLogB.lost, false);
  assert.equal(bootLogB.gap, true);
  assert.equal(bootLogB.complete, false);
  await waitEvent(stack, 'B', (event) => event.kind === 'gap' && event.reason === 'boot-log-gap', 'B boot-log-gap');
  const reportB = await stack.report(PROJECT, { stableId: 'B' });
  assert.equal(reportB.gaps.some((gap) => gap.reason === 'boot-log-gap'), true);
  assert.equal(reportB.cycles.complete, 0);
});

/* ───────────────────────── 阻断 6：flashesTruncated 真实上限语义 ───────────────────────── */

test('R2-06 >200 条 FlashRecord 时 flashes 截断到 200 且 flashesTruncated:true（MCP/stdio/RPC/服务直测）；evidenceRefs 512 截断标记保持；MCP 预算不超', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r2-06-'));
  const dataDir = path.join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  const records = Array.from({ length: 205 }, (_, index) => ({
    flashId: `f-${index}`,
    deviceKey: { projectKey: PROJECT, deviceId: 'A' },
    sessionId: 'sess-1',
    outcome: 'succeeded',
    verification: 'passed',
    executed: true,
    firmware: { format: 'bin', imageSha256: 'a'.repeat(64) },
    finishedAt: iso(1_800_000_000_000 + index * 1000),
    startedAt: iso(1_800_000_000_000 + index * 1000 - 100),
    evidenceRefs: [],
  }));
  await writeFile(path.join(dataDir, 'flash-records.json'), JSON.stringify({ version: 1, records }), 'utf8');
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7')] });
  await cleanupDir(t, dir);

  const viaMcp = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(viaMcp.flashes.length, 200, 'flashes 返回上限 200 条');
  assert.equal(viaMcp.flashesTruncated, true, '存储层有 205 条记录且返回被截断为 200 时 flashesTruncated 必须为 true');
  assert.equal(viaMcp.firmware.length, 200);
  assert.equal(viaMcp.evidenceRefsTruncated, false);

  const viaStdio = await stack.callStdio(PROJECT, 'serial_status', { stableId: 'A' });
  assert.equal(viaStdio.isError, undefined, JSON.stringify(viaStdio));
  assert.equal(viaStdio.payload.flashes.length, 200);
  assert.equal(viaStdio.payload.flashesTruncated, true);

  const projectToken = stack.tokenFor(PROJECT);
  const viaRpc = await stack.callRpc('host.status', { stableId: 'A', projectKey: PROJECT }, projectToken);
  assert.equal(viaRpc.ok, true, JSON.stringify(viaRpc));
  assert.equal(viaRpc.value.flashes.length, 200);
  assert.equal(viaRpc.value.flashesTruncated, true);

  // 服务直测（与 probe-nb7-limits 同口径）：205 条 FlashRecord + 800 条 evidenceRef → flashes 200/true、refs 512/true。
  const store = new FlashRecordStore({ maxRecords: 500 });
  for (const record of records) await store.append(record);
  const manyEvents = Array.from({ length: 200 }, (_, index) => ({
    seq: index + 1,
    at: iso(1_800_000_000_000 + index * 1000),
    kind: 'boot',
    sessionId: 's1',
    bootEpoch: 1,
    validity: 'observed',
    evidenceRefs: Array.from({ length: 4 }, (_, k) => ({
      kind: 'log',
      archiveId: 'arc_test_rework2',
      channelId: 's1:serial',
      sessionId: 's1',
      source: 'serial',
      at: 1_800_000_000_000 + index * 1000 + k,
      lineCursor: index * 10 + k,
      offsetBytes: index * 400 + k * 100,
      length: 40,
      sha256: 'c'.repeat(64),
    })),
  }));
  const evidence = new DeviceEvidenceService({
    timeline: {
      appendBestEffort: async () => null,
      flush: async () => {},
      newestSeq: async () => 200,
      listDevices: async () => [{ projectKey: PROJECT, deviceId: 'A' }],
      query: async () => ({ events: manyEvents, newestSeq: 200, earliestSeq: 1, expiredThroughSeq: null, expiredCount: 0, expired: false, truncated: false, known: true, bootEpoch: 1 }),
    },
    flashRecords: store,
    now: () => 1_800_010_000_000,
  });
  const direct = await evidence.report({ projectKey: PROJECT, deviceIds: ['A'] });
  assert.equal(direct.flashes.length, 200);
  assert.equal(direct.flashesTruncated, true);
  assert.equal(direct.evidenceRefs.length, 512);
  assert.equal(direct.evidenceRefsTruncated, true);

  // 证据判据反例/正例（sleep-enter/wake-boot 有界保守）。
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (2900) deep_sleep: Entering deep sleep for 300 seconds' }), true);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (10) app: Entering light sleep' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (10) app: boot: starting app task' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (2900) deep_sleep: Entering deep sleep', source: 'agent' }), false);
  assert.equal(isWakeBootEvidenceLine({ text: 'rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)' }), true);
  assert.equal(isWakeBootEvidenceLine({ text: 'I (10) boot: wakeup from deep sleep' }), true);
  assert.equal(isWakeBootEvidenceLine({ text: 'rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)' }), false);
  assert.equal(isWakeBootEvidenceLine({ text: 'I (10) boot: normal boot' }), false);
  assert.equal(isWakeBootEvidenceLine({ text: 'rst:0x5 (DEEPSLEEP_RESET)', kind: 'tx' }), false);

  // MCP 18 KB 预算与 17 工具名不增。
  const toolsBytes = Buffer.byteLength(JSON.stringify(face.TOOLS), 'utf8');
  assert.ok(toolsBytes <= 18432, `TOOLS ${toolsBytes} > 18432`);
  assert.equal(face.TOOLS.length, 17);
});
