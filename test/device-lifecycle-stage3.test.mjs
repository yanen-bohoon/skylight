/**
 * 明窗设备生命周期 第三阶段（跨周期证据）验收测试 S3-01..S3-07。
 *
 * 使用生产组合根 createHostServices、真实 HTTP /mcp、stdio 代理、shell /rpc、
 * 持久化文档槽位与隔离替身（fake transport、in-memory catalog、fake cp.spawn、注入虚拟时钟）。
 * 不接真机、不打开真实串口、不执行真实 esptool、不等待真实 300s。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import * as face from '../host/mcp-face.js';
import { createHostLink, createStdioServer } from '../mcp/proxy.mjs';
import { PROTOCOL_VERSION, DEV_SESSION_MODEL_VERSION } from '../host/protocol.js';

const PROJECT = 'proj-stage3';
const PROJECT_B = 'proj-stage3-b';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const ROOT_TOKEN = Buffer.alloc(32, 11).toString('base64url');
const BIN = Buffer.from([0xe9, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70]);
const BIN2 = Buffer.from([0xe9, 0x99, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33]);
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const pnp = (id, port) => ({ path: port, pnpId: id });
const iso = (value) => new Date(value).toISOString();

class FakeTransport {
  constructor({ onSetSignals = null } = {}) {
    this.opened = false;
    this.closed = false;
    this.sent = [];
    this.signals = [];
    this.dataListener = null;
    this.closeListener = null;
    this.onSetSignals = onSetSignals;
  }
  async open() { this.opened = true; }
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
    ports: initial,
    scans: 0,
    async list() {
      this.scans += 1;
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
  timelineOptions = undefined,
} = {}) {
  const workDir = dir ?? await mkdtemp(path.join(tmpdir(), 's3-stage3-'));
  const sharedClock = clock ?? { value: Date.now() };
  const portCatalog = catalog ?? createCatalog(initialPorts);
  const transports = [];
  const spawnCalls = [];
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const tokens = new Map();
  // presence 轮询由测试显式 tick：真实 500ms 定时器会在只读/等待窗口内插入
  // 与待测动作无关的目录扫描，让扫描计数断言变成时序竞态。
  const presenceTimers = [];
  const presenceScheduler = {
    setInterval: (callback, intervalMs) => {
      const timer = { callback, intervalMs, active: true, unref() { return timer; } };
      presenceTimers.push(timer);
      return timer;
    },
    clearInterval: (timer) => {
      if (timer !== null && typeof timer === 'object') timer.active = false;
    },
  };
  const stack = {
    dir: workDir,
    catalog: portCatalog,
    clock: sharedClock,
    transports,
    spawnCalls,
    clients,
    hangWriteFlash: false,
    stopped: false,
  };
  const transportFactory = () => {
    const transport = new FakeTransport({
      onSetSignals: (current, signal) => {
        if (signal.rts === true) current.emitData('I (10) boot: RX ready\r\n');
      },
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
    timelineOptions,
    presenceScheduler,
  });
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
    const hang = list.includes('write_flash') && stack.hangWriteFlash;
    if (hang) stack.hangWriteFlash = false;
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() {
        if (hang) queueMicrotask(() => child.emit('close', null));
      },
    });
    if (!hang) {
      queueMicrotask(() => {
        if (list.includes('chip_id')) child.stdout.emit('data', 'Chip is ESP32-S3\nFlash size: 4MB\n');
        if (list.includes('write_flash')) child.stdout.emit('data', 'Wrote\nHash of data verified.\n');
        child.emit('close', 0);
      });
    }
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
      pipe: '\\\\.\\pipe\\s3-proxy-test',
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
    assert.equal(opened.payload.ok, true, JSON.stringify(opened));
    const id = opened.payload.session.id;
    const session = stack.session(id, projectKey);
    await waitUntil(() => session.getState() === 'connected', 5000, `session ${stableId} connected`);
    return { id, session };
  };
  stack.tickPresence = async () => {
    for (const timer of presenceTimers.filter((entry) => entry.active)) {
      await timer.callback();
    }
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
  t.after(async () => {
    await stack.stop();
  });
  return stack;
}

async function cleanupDir(t, dir) {
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
}

async function emitBootAndWait(stack, projectKey = PROJECT, deviceId = 'A', text = 'I (10) boot: RX ready\r\n', afterSeq = -1) {
  const transport = stack.latestTransport();
  assert.ok(transport !== null, 'an open transport is required');
  transport.emitData(text);
  return await waitUntil(async () => {
    const events = await stack.timelineEvents(deviceId, projectKey);
    const boot = events.find((event) => event.kind === 'boot' && event.seq > afterSeq);
    return boot ?? null;
  }, 3000, 'boot event');
}

test('S3-01 长休眠跨周期：300s 深睡 × 3s 在线 × 4 次设备侧证据唤醒 → wakeups:4、cycles.complete:3、逐条可回溯行/字节证据', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-01-'));
  const clock = { value: 1_800_000_000_000 };
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7')], clock });
  await cleanupDir(t, dir);
  const { id, session } = await stack.openSession({ portPath: 'COM7', stableId: 'A' });

  const SLEEP_ENTER = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds\r\n';
  const WAKE_BANNER = 'ESP-ROM:esp32s3-20210327\r\nrst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\n';

  // 首次连接只作为观测起点（无设备侧深睡/唤醒日志，不计 wakeups；本段也没有观测到启动日志，
  // 因此周期 1 为 boot-log-missing 不完整段，这正是 complete 需要完整启动日志证据的含义）。
  const initial = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(initial.cycles.wakeups, 0, '首次连接无设备侧证据不得计 wakeups');
  assert.equal(initial.cycles.complete, 0);
  let lastSeq = -1;

  // 4 次真实深睡→唤醒：每次都有设备侧进入深睡日志 + 物理离线 + 300s + DEEPSLEEP_RESET 启动证据。
  for (let wake = 1; wake <= 4; wake += 1) {
    const current = stack.latestTransport();
    assert.ok(current !== null);
    current.emitData(SLEEP_ENTER);
    const sleepEvent = await waitUntil(async () => {
      const events = await stack.timelineEvents('A');
      return events.find((event) => event.kind === 'sleep-enter' && event.seq > lastSeq) ?? null;
    }, 3000, `sleep-enter ${wake}`);
    assert.equal(sleepEvent.validity, 'observed');
    lastSeq = sleepEvent.seq;
    clock.value += 3000; // 3s 在线窗口

    // 先让端口消失，避免等待 offline 落盘时提前重连。
    stack.catalog.ports = [];
    current.emitClose();
    await waitUntil(() => session.getState() === 'waiting-device', 3000, 'waiting-device after power loss');
    const offline = await waitUntil(async () => {
      const events = await stack.timelineEvents('A');
      return events.find((event) => event.kind === 'offline' && event.seq > lastSeq) ?? null;
    }, 3000, `offline event ${wake}`);
    assert.equal(offline.details?.physicalSleep, true, '观测到设备侧进入深睡日志的离线才标 physicalSleep:true');
    lastSeq = offline.seq;

    clock.value += 300_000; // 模拟 300s 深睡：虚拟时钟直接推进，不等待真实时间。
    stack.catalog.ports = [pnp('A', 'COM7')];
    await waitUntil(() => session.getState() === 'connected', 5000, `wake ${wake} connected`);
    // 等本次重连的 online 事件先落盘后再发唤醒横幅，保证时钟推进与在线事件 at 的时间顺序确定（不再偶发平行数组错位）。
    const onlineEvent = await waitUntil(async () => {
      const events = await stack.timelineEvents('A');
      return events.find((event) => event.kind === 'online' && event.seq > lastSeq) ?? null;
    }, 3000, `online event ${wake}`);
    assert.equal(Date.parse(onlineEvent.at) - Date.parse(offline.at), 300_000,
      `第 ${wake} 次重连 online(${onlineEvent.at}) - offline(${offline.at}) 应恰好为深睡推进的 300s`);
    lastSeq = onlineEvent.seq;
    stack.latestTransport().emitData(`${WAKE_BANNER}I (${wake * 10}) boot: RX ready\r\n`);
    const wakeBoot = await waitUntil(async () => {
      const events = await stack.timelineEvents('A');
      return events.find((event) => event.kind === 'wake-boot' && event.seq > lastSeq) ?? null;
    }, 3000, `wake-boot ${wake}`);
    assert.equal(wakeBoot.validity, 'observed');
    lastSeq = wakeBoot.seq;
    clock.value += 3000; // 3s 在线窗口
  }

  // 4 次唤醒计 4 次；周期 2/3/4 具备完整启动日志并闭合（3 个完整周期）；周期 1 缺启动日志不完整，
  // 第 5 段（第 4 次唤醒后）保持在线未闭合。
  const report = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(report.device.deviceId, 'A');
  assert.equal(report.cycles.wakeups, 4);
  assert.equal(report.cycles.complete, 3);
  assert.equal(report.cycles.gaps, 0);
  assert.equal(report.cycles.incomplete, 2);
  assert.equal(report.cycles.items.length, 5);

  const events = report.events;
  const bootEvents = events.filter((event) => event.kind === 'boot');
  assert.equal(bootEvents.length, 4);
  for (const boot of bootEvents) {
    assert.equal(boot.validity, 'observed');
    assert.equal(boot.evidenceRefs.length >= 1, true);
    const ref = boot.evidenceRefs.find((item) => item.kind === 'log');
    assert.ok(ref, 'boot 需要 log evidenceRef');
    assert.equal(ref.sessionId, id);
    assert.equal(Number.isInteger(ref.lineCursor) && ref.lineCursor >= 1, true, 'boot 行游标可回溯');
    assert.equal(Number.isInteger(ref.offsetBytes) && ref.offsetBytes >= 0, true, 'boot 字节偏移可回溯');
  }
  const sleepEvents = events.filter((event) => event.kind === 'sleep-enter');
  assert.equal(sleepEvents.length, 4);
  for (const sleep of sleepEvents) {
    assert.equal(sleep.validity, 'observed');
    assert.equal(sleep.evidenceRefs.length >= 1, true);
    const logRef = sleep.evidenceRefs.find((item) => item.kind === 'log');
    const rawRef = sleep.evidenceRefs.find((item) => item.kind === 'raw');
    assert.ok(logRef && rawRef, 'sleep 需要 log/raw evidenceRef');
    assert.equal(logRef.sessionId, id);
    assert.equal(Number.isInteger(logRef.lineCursor) && logRef.lineCursor >= 1, true);
    assert.equal(Number.isInteger(logRef.offsetBytes) && logRef.offsetBytes >= 0, true);
    assert.equal(Number.isInteger(rawRef.byteOffset) && rawRef.byteOffset >= 0, true);
  }
  const wakeEvents = events.filter((event) => event.kind === 'wake-boot');
  assert.equal(wakeEvents.length, 4);
  for (const wake of wakeEvents) {
    assert.equal(wake.validity, 'observed');
    assert.equal(wake.evidenceRefs.length >= 1, true);
    const rawRef = wake.evidenceRefs.find((item) => item.kind === 'raw');
    assert.ok(rawRef, 'wake 需要 raw evidenceRef');
    assert.equal(rawRef.sessionId, id);
    assert.equal(Number.isInteger(rawRef.byteOffset) && rawRef.byteOffset >= 0, true);
  }
  // 设备侧证据可回溯到原始行/字节：按 sleep-enter / wake-boot raw ref 读回 raw.bin 内容。
  const sleepRef = sleepEvents[0].evidenceRefs.find((item) => item.kind === 'raw');
  const sleepRaw = await stack.callMcp(PROJECT, 'serial_raw_read', { devSessionId: id, byteOffset: sleepRef.byteOffset, maxBytes: 128 });
  assert.equal(sleepRaw.payload.ok, true);
  assert.ok(Buffer.from(sleepRaw.payload.bytes, 'base64').toString('utf8').startsWith('I (2900) deep_sleep: Entering deep sleep'), 'sleep-enter 行可按 raw byteOffset 回读');
  const wakeRef = wakeEvents[0].evidenceRefs.find((item) => item.kind === 'raw');
  const wakeRaw = await stack.callMcp(PROJECT, 'serial_raw_read', { devSessionId: id, byteOffset: wakeRef.byteOffset, maxBytes: 128 });
  assert.equal(wakeRaw.payload.ok, true);
  assert.ok(Buffer.from(wakeRaw.payload.bytes, 'base64').toString('utf8').startsWith('rst:0x5 (DEEPSLEEP_RESET)'), 'wake-boot 行可按 raw byteOffset 回读');

  const completed = report.cycles.items.filter((item) => item.complete);
  assert.equal(completed.length, 3);
  for (const cycle of completed) {
    assert.equal(cycle.boot, true);
    assert.equal(cycle.offlineAt !== null, true);
    assert.equal(cycle.wakeupConfirmed, true);
    assert.equal(cycle.sleepEnterEvidenceRefs.length > 0, true, '完整周期带 sleep-enter 证据引用');
    assert.equal(cycle.wakeBootEvidenceRefs.length > 0, true, '完整周期带 wake-boot 证据引用');
    assert.equal(cycle.evidenceRefs.length > 0, true);
  }
  assert.equal(report.cycles.items[0].complete, false);
  assert.equal(report.cycles.items[0].reason, 'boot-log-missing', '首次在线段缺少启动日志，不得计为完整周期');
  assert.equal(report.cycles.items[4].open, true, '第 4 次唤醒后保持在线如实标 open');
  assert.equal(report.unverified.some((entry) => entry.kind === 'boot-cycle' && entry.reason === 'boot-log-missing'), true);

  // 深睡 300s：按 seq 顺序把每个 offline 与紧随其后的在线段开启事件（online/migrated）配对，间隔恰为 300000ms（虚拟时钟）。
  const sleepPairEvents = events.filter((event) => event.kind === 'offline' || event.kind === 'online' || event.kind === 'migrated');
  assert.deepEqual(sleepPairEvents.map((event) => event.kind),
    ['online', 'offline', 'online', 'offline', 'online', 'offline', 'online', 'offline', 'online']);
  const sleeps = [];
  for (let index = 1; index < sleepPairEvents.length; index += 2) {
    const offline = sleepPairEvents[index];
    const nextOnline = sleepPairEvents[index + 1];
    assert.equal(offline.kind, 'offline');
    assert.equal(nextOnline?.kind === 'online' || nextOnline?.kind === 'migrated', true);
    assert.equal(offline.sessionId, nextOnline.sessionId);
    assert.ok(Date.parse(nextOnline.at) >= Date.parse(offline.at));
    sleeps.push(Date.parse(nextOnline.at) - Date.parse(offline.at));
  }
  assert.deepEqual(sleeps, [300_000, 300_000, 300_000, 300_000], `深睡间隔 ${JSON.stringify(sleeps)}`);
  assert.equal(report.truncated, false);
  assert.equal(report.expired, false);
});

test('S3-02 上下文变化恢复：按 project+stableId/time/sinceSeq 只取新增；过期/截断显式且 Host 重启后可读', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-02-'));
  const clock = { value: 1_800_100_000_000 };
  const catalog = createCatalog([pnp('A', 'COM7')]);
  const timelineOptions = { retentionMs: 60_000 };

  const first = await createStack(t, { dir, catalog, clock, timelineOptions });
  const opened1 = await first.openSession({ portPath: 'COM7', stableId: 'A' });
  await emitBootAndWait(first, PROJECT, 'A');
  const closed1 = await first.callMcp(PROJECT, 'serial_close', { devSessionId: opened1.id });
  assert.equal(closed1.payload.ok, true, JSON.stringify(closed1));
  const baseline = await first.report(PROJECT, { stableId: 'A' });
  const baselineSeq = baseline.newestSeq;
  const oldSeqs = baseline.events.map((event) => event.seq);
  assert.equal(oldSeqs.length >= 3, true, '首轮至少 online/boot/session-closed');
  await first.stop();

  // 上下文变化 + 超过保留期：旧事件过期，只保留新会话事件。
  clock.value += 120_000;
  const second = await createStack(t, { dir, catalog, clock, timelineOptions });
  const opened2 = await second.openSession({ portPath: 'COM7', stableId: 'A' });
  const newBoot = await emitBootAndWait(second, PROJECT, 'A');
  const newOnline = (await second.timelineEvents('A')).filter((event) => event.kind === 'online').at(-1);
  const closed2 = await second.callMcp(PROJECT, 'serial_close', { devSessionId: opened2.id });
  assert.equal(closed2.payload.ok, true, JSON.stringify(closed2));

  const incremental = await second.report(PROJECT, { stableId: 'A', sinceSeq: baselineSeq });
  assert.equal(incremental.expired, true, '保留期过期必须显式标记');
  assert.equal(incremental.truncated, true, 'sinceSeq 落在已过期区间必须标记截断');
  assert.equal(incremental.events.length > 0, true);
  assert.equal(incremental.events.every((event) => event.seq > baselineSeq), true, '只返回新增');
  assert.equal(incremental.events.some((event) => oldSeqs.includes(event.seq)), false, '旧周期事件不重复出现');
  assert.equal(incremental.earliestSeq > baselineSeq, true, '给出最早可用游标');
  assert.equal(incremental.expiredThroughSeq >= Math.max(...oldSeqs), true);
  assert.ok(incremental.events.some((event) => event.seq === newBoot.seq));
  assert.equal(incremental.events.some((event) => event.seq <= baselineSeq), false);

  // 时间过滤（from/to）也只返回窗口内新事件。
  const fromIso = newOnline?.at ?? incremental.events[0].at;
  const timeWindow = await second.report(PROJECT, {
    stableId: 'A',
    from: fromIso,
    to: iso(clock.value + 1),
    sinceSeq: baselineSeq,
  });
  assert.equal(timeWindow.events.every((event) => Date.parse(event.at) >= Date.parse(fromIso)), true);
  assert.equal(timeWindow.events.every((event) => event.seq > baselineSeq), true);
  const retainedSeqs = incremental.events.map((event) => event.seq);
  await second.stop();

  // Host 重启重建：过期标记与保留事件仍可读，旧数据不会伪装成新。
  const third = await createStack(t, { dir, catalog, clock, timelineOptions });
  await cleanupDir(t, dir);
  const afterRestart = await third.report(PROJECT, { stableId: 'A' });
  assert.equal(afterRestart.expired, true);
  assert.equal(afterRestart.earliestSeq > baselineSeq, true);
  assert.deepEqual(afterRestart.events.map((event) => event.seq), retainedSeqs);
  assert.equal(afterRestart.events.some((event) => oldSeqs.includes(event.seq)), false);
  const afterRestartSince = await third.report(PROJECT, { stableId: 'A', sinceSeq: baselineSeq });
  assert.equal(afterRestartSince.truncated, true);
  assert.equal(afterRestartSince.events.some((event) => event.seq <= baselineSeq), false);
});

test('S3-03 掉电 + COM7→COM9 迁移 + 烧录 + 启动日志串入同一时间线；不同设备不合并，冲突记 ambiguous', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-03-'));
  const firmwarePath = path.join(dir, 'fw.bin');
  await writeFile(firmwarePath, BIN);
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7'), pnp('B', 'COM8')] });
  await cleanupDir(t, dir);
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  const transportA = stack.latestTransport();
  await emitBootAndWait(stack, PROJECT, 'A');
  const b = await stack.openSession({ portPath: 'COM8', stableId: 'B' });
  await emitBootAndWait(stack, PROJECT, 'B');
  assert.notEqual(a.id, b.id);

  // 掉电 → 离线事件。
  transportA.emitClose();
  await waitUntil(() => a.session.getState() === 'waiting-device', 3000, 'A waiting-device');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'offline'), 3000, 'A offline');

  // 换端口重枚举 COM7 → COM9：同一会话 id，时间线记 migrated + online。
  stack.catalog.ports = [pnp('A', 'COM9'), pnp('B', 'COM8')];
  await waitUntil(() => a.session.getState() === 'connected'
    && String(a.session.getInfo().path).toUpperCase() === 'COM9', 5000, 'A migrated to COM9');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'migrated'), 3000, 'A migrated event');
  await emitBootAndWait(stack, PROJECT, 'A', 'I (20) boot: RX ready after migration\r\n');

  // 烧录（阶段二动作）+ resetAfter hard + 启动日志。
  const flashed = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'flash', devSessionId: a.id, firmwarePath, offset: '0x10000', expectedChip: 'esp32s3',
    sha256: sha256(BIN), resetAfter: 'hard', resetTimeoutMs: 1000, bootLogMs: 80, timeoutMs: 5000,
  });
  assert.equal(flashed.payload.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.payload.outcome, 'succeeded');

  const reportA = await stack.report(PROJECT, { stableId: 'A' });
  const kinds = new Set(reportA.events.map((event) => event.kind));
  for (const kind of ['offline', 'migrated', 'online', 'boot', 'flash', 'reset']) {
    assert.equal(kinds.has(kind), true, `A 时间线缺 ${kind}: ${JSON.stringify([...kinds])}`);
  }
  const migrated = reportA.events.find((event) => event.kind === 'migrated');
  assert.equal(String(migrated.fromPort).toUpperCase(), 'COM7');
  assert.equal(String(migrated.toPort).toUpperCase(), 'COM9');
  const flashEvent = reportA.events.find((event) => event.kind === 'flash');
  assert.equal(flashEvent.flashId, flashed.payload.flashId);
  assert.equal(flashEvent.firmwareSha256, sha256(BIN));
  assert.equal(reportA.flashes.some((record) => record.flashId === flashed.payload.flashId), true);
  assert.equal(reportA.events.every((event) => event.sessionId === null || event.sessionId === a.id), true, 'A 时间线不串入 B 的会话');
  assert.equal(reportA.events.some((event) => event.kind === 'boot' && event.seq > flashEvent.seq - 50), true);

  const reportB = await stack.report(PROJECT, { stableId: 'B' });
  assert.equal(reportB.events.length > 0, true);
  assert.equal(reportB.events.every((event) => event.sessionId === b.id), true, 'B 时间线不含 A 的事件');
  assert.equal(reportB.events.some((event) => event.kind === 'flash' || event.kind === 'migrated'), false);
  assert.equal(reportB.flashes.length, 0);

  // 同身份多路径冲突：不接管、不合并，记 ambiguous，周期不完整，列入 unverified。
  stack.catalog.ports = [pnp('A', 'COM9'), pnp('A', 'COM10'), pnp('B', 'COM8')];
  await stack.tickPresence();
  await waitUntil(() => a.session.getState() === 'ambiguous', 5000, 'A ambiguous');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'ambiguous'), 3000, 'A ambiguous event');
  const conflicted = await stack.report(PROJECT, { stableId: 'A' });
  const ambiguous = conflicted.events.find((event) => event.kind === 'ambiguous');
  assert.equal(ambiguous.validity, 'ambiguous');
  assert.equal(conflicted.unverified.some((entry) => entry.kind === 'ambiguous' && entry.verified === false), true);
  assert.equal(conflicted.device.deviceId, 'A');
  assert.equal(conflicted.events.every((event) => event.sessionId === null || event.sessionId === a.id), true);
  assert.equal(conflicted.cycles.items.some((item) => item.complete === false), true);
  const reportBAfter = await stack.report(PROJECT, { stableId: 'B' });
  assert.equal(reportBAfter.events.some((event) => event.kind === 'ambiguous'), false, 'B 不受 A 冲突影响');
});

test('S3-04 关键字等待：行游标/上下文/断线续等/丢行缺口/超时/游标过期正确，且不建会话不写设备；按 EvidenceRef 取回归档', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-04-'));
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7'), pnp('C', 'COM11')] });
  await cleanupDir(t, dir);
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  const sessionCount = stack.root.sessions.listSessions({ scope: SCOPE }).length;
  const scansBefore = stack.catalog.scans;

  const transportA = stack.latestTransport();
  transportA.emitData('I (1) boot: RX ready\r\nalpha-1\r\nbeta-line\r\n');
  await waitUntil(async () => {
    const read = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: a.id, include: 'events' });
    return read.payload.lineCount >= 3 ? read : null;
  }, 3000, 'lines buffered');

  const hit = await stack.callMcp(PROJECT, 'serial_wait', {
    devSessionId: a.id, event: 'line', match: { contains: 'beta-line' }, afterCursor: 0, timeoutMs: 500,
  });
  assert.equal(hit.isError, undefined, JSON.stringify(hit));
  assert.equal(hit.payload.status, 'line');
  assert.equal(hit.payload.line.text, 'beta-line');
  assert.equal(Number.isInteger(hit.payload.line.cursor) && hit.payload.line.cursor >= 3, true);
  assert.match(hit.payload.line.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(hit.payload.line.source, 'device');
  assert.equal(hit.payload.line.truncated, false);
  assert.equal(hit.payload.session.id, a.id);
  assert.equal(Array.isArray(hit.payload.gaps), true);
  assert.equal(stack.root.sessions.listSessions({ scope: SCOPE }).length, sessionCount, '等待不创建会话');
  assert.equal(transportA.sent.length, 0, '等待不写设备');
  assert.equal(stack.catalog.scans, scansBefore, '等待不触发目录扫描');

  // 未来行等待：emit 后命中并返回游标。
  const futurePending = stack.callMcp(PROJECT, 'serial_wait', {
    devSessionId: a.id, event: 'line', match: { contains: 'GAMMA-42' }, afterCursor: hit.payload.line.cursor, timeoutMs: 2000,
  });
  await wait(40);
  stack.latestTransport().emitData('GAMMA-42 ready\r\n');
  const future = await futurePending;
  assert.equal(future.isError, undefined, JSON.stringify(future));
  assert.equal(future.payload.status, 'line');
  assert.equal(future.payload.line.text, 'GAMMA-42 ready');
  assert.equal(future.payload.line.cursor > hit.payload.line.cursor, true);

  // 断线/重连期间继续等待同一游标：同一会话 id，不新建会话。
  const reconnectPending = stack.callMcp(PROJECT, 'serial_wait', {
    devSessionId: a.id, event: 'line', match: { contains: 'AFTER-RECONNECT' }, afterCursor: future.payload.line.cursor, timeoutMs: 5000,
  });
  await wait(50);
  stack.latestTransport().emitClose();
  await waitUntil(() => a.session.getState() === 'waiting-device', 3000, 'A waiting-device');
  await waitUntil(() => a.session.getState() === 'connected', 5000, 'A reconnected');
  stack.latestTransport().emitData('AFTER-RECONNECT line\r\n');
  const resumed = await reconnectPending;
  assert.equal(resumed.isError, undefined, JSON.stringify(resumed));
  assert.equal(resumed.payload.status, 'line');
  assert.equal(resumed.payload.line.text, 'AFTER-RECONNECT line');
  assert.equal(resumed.payload.line.cursor > future.payload.line.cursor, true);
  assert.equal(resumed.payload.session.id, a.id);
  assert.equal(stack.root.sessions.listSessions({ scope: SCOPE }).length, sessionCount, '重连等待不新建会话');

  // 超时是正常结局（不是错误），带 gaps 数组。
  const timedOut = await stack.callMcp(PROJECT, 'serial_wait', {
    devSessionId: a.id, event: 'line', match: { contains: 'NEVER-APPEARS' }, afterCursor: resumed.payload.line.cursor, timeoutMs: 60,
  });
  assert.equal(timedOut.isError, undefined, JSON.stringify(timedOut));
  assert.equal(timedOut.payload.status, 'timeout');
  assert.equal(timedOut.payload.timeout, true);
  assert.equal(Array.isArray(timedOut.payload.gaps), true);

  // 旧保留窗口：游标过期错误 + 到达匹配行时标注丢行缺口（已归档/真丢分账）。
  const projectToken = stack.tokenFor(PROJECT);
  const openedC = await stack.callRpc('serial.open', {
    path: 'COM11', stableId: 'C', baudRate: 115200, maxLines: 2, projectKey: PROJECT,
  }, projectToken);
  assert.equal(openedC.ok, true, JSON.stringify(openedC));
  const cId = openedC.value?.session?.id ?? openedC.session?.id;
  const c = stack.session(cId);
  await waitUntil(() => c.getState() === 'connected', 3000, 'C connected');
  stack.latestTransport().emitData('L1\r\nL2\r\nL3\r\nL4\r\nL5\r\n');
  await waitUntil(async () => {
    const read = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: cId });
    return read.payload.totalLines >= 5 ? read : null;
  }, 3000, 'C lines buffered');

  const expired = await stack.callMcp(PROJECT, 'serial_wait', {
    devSessionId: cId, event: 'line', match: { contains: 'L5' }, afterCursor: 0, timeoutMs: 200,
  });
  assert.equal(expired.isError, true);
  assert.equal(expired.payload.error.code, 'session/cursor-expired');
  assert.equal(expired.payload.error.details.oldestCursor >= 3, true);

  const gapPending = stack.callMcp(PROJECT, 'serial_wait', {
    devSessionId: cId, event: 'line', match: { contains: 'L8' }, afterCursor: 3, timeoutMs: 2000,
  });
  await wait(40);
  stack.latestTransport().emitData('L6\r\nL7\r\nL8\r\n');
  const gapHit = await gapPending;
  assert.equal(gapHit.isError, undefined, JSON.stringify(gapHit));
  assert.equal(gapHit.payload.status, 'line');
  assert.equal(gapHit.payload.line.text, 'L8');
  const gap = gapHit.payload.gaps.find((entry) => entry.reason === 'dropped-lines');
  assert.ok(gap, `缺少 dropped-lines 缺口标注: ${JSON.stringify(gapHit.payload.gaps)}`);
  assert.equal(gap.fromCursor, 4);
  assert.equal(gap.toCursor, 6);
  assert.equal(gap.archivedLines >= 1 || gap.lostLines >= 0, true);
  assert.equal(gap.lostLines, 0, '被挤出但已归档的行不计真丢');

  // 无效参数：line 等待缺 match、match 配非 line 事件在 MCP 与 RPC 都被拒。
  const badLine = await stack.callMcp(PROJECT, 'serial_wait', { devSessionId: a.id, event: 'line' });
  assert.equal(badLine.isError, true);
  assert.equal(badLine.payload.error.code, 'tool/invalid-arguments');
  const badRpc = await stack.callRpc('serial.wait', {
    devSessionId: a.id, event: 'line', projectKey: PROJECT,
  }, projectToken);
  assert.equal(badRpc.ok, false);
  assert.equal(badRpc.error.code, 'session/validation-failed');

  // 按 EvidenceRef 取回归档行/字节：log 引用的 offsetBytes 与 raw 引用的 byteOffset。
  const report = await stack.report(PROJECT, { stableId: 'A' });
  const bootEvent = report.events.find((event) => event.kind === 'boot');
  assert.ok(bootEvent, '缺少 boot 事件');
  const ref = bootEvent.evidenceRefs.find((item) => item.kind === 'log');
  const rawRef = bootEvent.evidenceRefs.find((item) => item.kind === 'raw');
  assert.ok(ref && rawRef, 'boot 需要 log/raw evidenceRef');
  assert.equal(Number.isInteger(ref.lineCursor) && ref.lineCursor >= 1, true);
  assert.equal(Number.isInteger(ref.offsetBytes) && ref.offsetBytes >= 0, true);
  assert.equal(Number.isInteger(rawRef.byteOffset) && rawRef.byteOffset >= 0, true);
  const closed = await stack.callMcp(PROJECT, 'serial_close', { devSessionId: a.id });
  assert.equal(closed.payload.ok, true, JSON.stringify(closed));
  await waitUntil(async () => {
    const page = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: a.id, offsetBytes: ref.offsetBytes });
    return page.isError === undefined && page.payload.ok === true ? page : null;
  }, 4000, 'archive lines readable at offsetBytes');
  const archived = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: a.id, offsetBytes: ref.offsetBytes });
  const decoded = Buffer.from(archived.payload.bytes, 'base64').toString('utf8');
  assert.match(decoded, /RX ready/);
  const rpcRead = await stack.callRpc('serial.read', {
    devSessionId: a.id, offsetBytes: ref.offsetBytes, projectKey: PROJECT,
  }, projectToken);
  assert.equal(rpcRead.ok, true, JSON.stringify(rpcRead));
  assert.equal(rpcRead.value.bytes, archived.payload.bytes, 'MCP 与 RPC 归档读取一致');
  const rawAll = await stack.callMcp(PROJECT, 'serial_raw_read', { devSessionId: a.id, byteOffset: 0, maxBytes: 256 });
  assert.equal(rawAll.isError, undefined, JSON.stringify(rawAll));
  assert.equal(rawAll.payload.ok, true);
  assert.equal(typeof rawAll.payload.bytes === 'string' && rawAll.payload.bytes.length > 0, true, '原始字节可按偏移取回');
  // B2：raw evidenceRef.byteOffset 是该行原始 RX 字节起始偏移；按它取回的内容必须以该行文本开头。
  const rawAtRef = await stack.callMcp(PROJECT, 'serial_raw_read', {
    devSessionId: a.id, byteOffset: rawRef.byteOffset, maxBytes: 256,
  });
  assert.equal(rawAtRef.isError, undefined, JSON.stringify(rawAtRef));
  assert.equal(rawAtRef.payload.ok, true);
  const rawAtRefText = Buffer.from(rawAtRef.payload.bytes, 'base64').toString('utf8');
  assert.ok(rawAtRefText.startsWith('I (1) boot: RX ready'), `按 raw byteOffset 读回应以 boot 行开头: ${JSON.stringify(rawAtRefText)}`);
});

test('S3-05 多设备关联观察：≤8 设备独立时间线、项目隔离无串扰、超限如实拒绝', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-05-'));
  const stack = await createStack(t, {
    dir,
    initialPorts: [pnp('A', 'COM7'), pnp('B', 'COM8'), pnp('C', 'COM9')],
  });
  await cleanupDir(t, dir);
  const a = await stack.openSession({ projectKey: PROJECT, portPath: 'COM7', stableId: 'A' });
  const transportA = stack.latestTransport();
  const b = await stack.openSession({ projectKey: PROJECT, portPath: 'COM8', stableId: 'B' });
  const transportB = stack.latestTransport();
  const c = await stack.openSession({ projectKey: PROJECT_B, portPath: 'COM9', stableId: 'C' });
  const transportC = stack.latestTransport();
  transportA.emitData('I (1) boot: RX ready ALPHA-ONLY\r\n');
  transportB.emitData('I (2) boot: RX ready BETA-ONLY\r\n');
  transportC.emitData('I (3) boot: RX ready GAMMA-ONLY\r\n');
  await waitUntil(async () => (await stack.timelineEvents('A', PROJECT)).some((event) => event.kind === 'boot'), 3000, 'A boot');
  await waitUntil(async () => (await stack.timelineEvents('B', PROJECT)).some((event) => event.kind === 'boot'), 3000, 'B boot');
  await waitUntil(async () => (await stack.timelineEvents('C', PROJECT_B)).some((event) => event.kind === 'boot'), 3000, 'C boot');

  const multi = await stack.report(PROJECT, { stableIds: ['A', 'B'] });
  assert.equal(Array.isArray(multi.devices), true);
  assert.equal(multi.devices.length, 2);
  const byId = new Map(multi.devices.map((entry) => [entry.device.deviceId, entry]));
  assert.equal(byId.get('A').events.every((event) => event.sessionId === null || event.sessionId === a.id), true);
  assert.equal(byId.get('B').events.every((event) => event.sessionId === null || event.sessionId === b.id), true);
  assert.equal(byId.get('A').events.some((event) => event.sessionId === b.id), false);
  assert.equal(byId.get('B').events.some((event) => event.sessionId === a.id), false);
  assert.equal(byId.get('A').device.projectKey, PROJECT);
  assert.equal(byId.get('B').device.projectKey, PROJECT);

  // 项目隔离：项目 B 查询 A 拿不到项目 A 的时间线；查询 C 只看到 C。
  const crossProject = await stack.report(PROJECT_B, { stableId: 'A' });
  assert.equal(crossProject.events.length, 0);
  assert.equal(crossProject.device.projectKey, PROJECT_B);
  const reportC = await stack.report(PROJECT_B, { stableId: 'C' });
  assert.equal(reportC.events.length > 0, true);
  assert.equal(reportC.events.every((event) => event.sessionId === c.id), true);
  const mixedFromP1 = await stack.report(PROJECT, { stableIds: ['A', 'C'] });
  const cInP1 = mixedFromP1.devices.find((entry) => entry.device.deviceId === 'C');
  assert.equal(cInP1.events.length, 0, '项目 A 查询不得泄露项目 B 的 C 时间线');

  // 相关观察无串扰：按显式 devSessionId 等待行，各自看到自己的关键字。
  const waitA = await stack.callMcp(PROJECT, 'serial_wait', {
    devSessionId: a.id, event: 'line', match: { contains: 'ALPHA-ONLY' }, afterCursor: 0, timeoutMs: 300,
  });
  assert.equal(waitA.isError, undefined, JSON.stringify(waitA));
  assert.equal(waitA.payload.line.text.includes('ALPHA-ONLY'), true);
  const waitBTime = await stack.callMcp(PROJECT, 'serial_wait', {
    devSessionId: b.id, event: 'line', match: { contains: 'ALPHA-ONLY' }, afterCursor: 0, timeoutMs: 60,
  });
  assert.equal(waitBTime.payload.status, 'timeout', 'B 不应看到 A 的行');

  // stdio 代理：serial_status 多设备报告字段完整透传。
  const stdio = await stack.callStdio(PROJECT, 'serial_status', { stableIds: ['A', 'B'] });
  assert.equal(stdio.isError, undefined, JSON.stringify(stdio));
  assert.equal(stdio.payload.ok, true);
  assert.equal(stdio.payload.devices.length, 2);
  assert.deepEqual(stdio.payload.devices.map((entry) => entry.device.deviceId).sort(), ['A', 'B']);

  // shell RPC 同一 host.status 动作返回同样多设备报告；project 令牌隔离。
  const projectToken = stack.tokenFor(PROJECT);
  const rpcMulti = await stack.callRpc('host.status', {
    stableIds: ['A', 'B'], projectKey: PROJECT,
  }, projectToken);
  assert.equal(rpcMulti.ok, true, JSON.stringify(rpcMulti));
  assert.equal(rpcMulti.value.devices.length, 2);

  // 8 台允许；9 台超限在 MCP 与 RPC 都如实拒绝（不静默截断/不静默跨项目）。
  const eight = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8'];
  const maxRes = await stack.callMcp(PROJECT, 'serial_status', { stableIds: eight });
  assert.equal(maxRes.isError, undefined, JSON.stringify(maxRes));
  assert.equal(maxRes.payload.devices.length, 8);
  const nine = [...eight, 'D9'];
  const overMcp = await stack.callMcp(PROJECT, 'serial_status', { stableIds: nine });
  assert.equal(overMcp.isError, true);
  assert.equal(overMcp.payload.error.code, 'tool/invalid-arguments');
  const overRpc = await stack.callRpc('host.status', {
    stableIds: nine, projectKey: PROJECT,
  }, projectToken);
  assert.equal(overRpc.ok, false);
  assert.equal(overRpc.error.code, 'session/validation-failed');
  // COM 不能当设备身份。
  const comAsId = await stack.callMcp(PROJECT, 'serial_status', { stableId: 'COM7' });
  assert.equal(comAsId.isError, true);
  assert.equal(comAsId.payload.error.code, 'session/validation-failed');
});

test('S3-06 固件指纹与烧录历史：同 SHA 多次保留、不同 SHA 区分、unknown 保留且不计成功并列 unverified', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-06-'));
  const fw1 = path.join(dir, 'same-a.bin');
  const fw2 = path.join(dir, 'other.bin');
  await writeFile(fw1, BIN);
  await writeFile(fw2, BIN2);
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7')] });
  await cleanupDir(t, dir);
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  const flashOnce = async (firmwarePath, buffer, extra = {}) => {
    const res = await stack.callMcp(PROJECT, 'serial_flash', {
      action: 'flash', devSessionId: a.id, firmwarePath, offset: '0x10000', expectedChip: 'esp32s3',
      sha256: sha256(buffer), timeoutMs: 5000, ...extra,
    });
    await waitUntil(() => a.session.getState() === 'connected', 5000, 'session recovered after flash');
    return res;
  };

  const first = await flashOnce(fw1, BIN);
  assert.equal(first.payload.ok, true, JSON.stringify(first));
  assert.equal(first.payload.outcome, 'succeeded');
  const second = await flashOnce(fw1, BIN);
  assert.equal(second.payload.ok, true, JSON.stringify(second));
  assert.notEqual(second.payload.flashId, first.payload.flashId);
  const third = await flashOnce(fw2, BIN2);
  assert.equal(third.payload.ok, true, JSON.stringify(third));

  // 结果不确定（执行中超时）：executed:true / outcome:"unknown"，保留记录、不自动重试。
  stack.hangWriteFlash = true;
  const unknown = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'flash', devSessionId: a.id, firmwarePath: fw1, offset: '0x10000', expectedChip: 'esp32s3',
    sha256: sha256(BIN), timeoutMs: 25,
  });
  assert.equal(unknown.isError, true, '超时以错误信封返回，但执行事实必须保留');
  assert.equal(unknown.payload.error.code, 'flash/timeout');
  assert.equal(unknown.payload.executed, true);
  assert.equal(unknown.payload.outcome, 'unknown');
  assert.deepEqual(unknown.payload.retry, { auto: false });
  const unknownFlashId = unknown.payload.flashId;
  assert.equal(typeof unknownFlashId, 'string');

  const history = await stack.callMcp(PROJECT, 'serial_flash', { action: 'history', devSessionId: a.id });
  assert.equal(history.payload.ok, true, JSON.stringify(history));
  assert.equal(history.payload.records.length, 4);
  const records = history.payload.records;
  const sameSha = records.filter((record) => record.firmware?.imageSha256 === sha256(BIN) && record.outcome === 'succeeded');
  assert.equal(sameSha.length, 2, '同一 SHA 多次烧录保留多条');
  assert.equal(new Set(sameSha.map((record) => record.flashId)).size, 2);
  assert.equal(records.some((record) => record.firmware?.imageSha256 === sha256(BIN2)), true, '不同 SHA 必须区分');
  const unknownRecord = records.find((record) => record.flashId === unknownFlashId);
  assert.equal(unknownRecord.outcome, 'unknown');
  assert.equal(unknownRecord.executed, true);
  assert.equal(history.payload.retry.auto, false);

  const report = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(report.flashes.length, 4);
  assert.equal(report.firmware.length, 4);
  const sameFirmware = report.firmware.filter((entry) => entry.imageSha256 === sha256(BIN) && entry.flashId !== unknownFlashId);
  assert.equal(sameFirmware.length, 2);
  assert.equal(new Set(sameFirmware.map((entry) => entry.flashId)).size, 2);
  assert.equal(sameFirmware.every((entry) => entry.verified === true), true);
  assert.equal(report.firmware.some((entry) => entry.imageSha256 === sha256(BIN2) && entry.verified === true), true);
  const unknownFirmware = report.firmware.find((entry) => entry.flashId === unknownFlashId);
  assert.equal(unknownFirmware.outcome, 'unknown');
  assert.equal(unknownFirmware.verified, false, 'unknown 不得计为通过');

  const unknownEvent = report.events.find((event) => event.kind === 'flash' && event.flashId === unknownFlashId);
  assert.ok(unknownEvent, 'unknown 烧录必须进入时间线');
  assert.equal(unknownEvent.outcome, 'unknown');
  assert.equal(unknownEvent.validity, 'unverified');
  const unverified = report.unverified.find((entry) => entry.kind === 'flash' && entry.flashId === unknownFlashId);
  assert.ok(unverified, `unverified 缺少 unknown 烧录: ${JSON.stringify(report.unverified)}`);
  assert.equal(unverified.verified, false);
  assert.equal(unverified.outcome, 'unknown');
  assert.equal(unverified.reasons.includes('flash-outcome-unknown'), true);
  assert.equal(report.unverified.some((entry) => entry.kind === 'flash' && entry.flashId !== unknownFlashId), false);

  // 留出时间确认没有自动重试：四次烧录只发生四次 write_flash。
  const writesBefore = stack.spawnCalls.filter((args) => args.includes('write_flash')).length;
  assert.equal(writesBefore, 4);
  await wait(150);
  assert.equal(stack.spawnCalls.filter((args) => args.includes('write_flash')).length, 4, 'unknown 后禁止自动重试');
});

test('S3-07 阶段二 unknown 进入时间线后禁止自动重试端到端闭环；Host 重启后时间线仍可读；旧开关/预算/只读零请求', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-07-'));
  const fw = path.join(dir, 'app.bin');
  await writeFile(fw, BIN);
  const catalog = createCatalog([pnp('A', 'COM7')]);
  const clock = { value: 1_800_200_000_000 };
  const first = await createStack(t, { dir, catalog, clock, timelineOptions: { retentionMs: 600_000 } });
  const a = await first.openSession({ portPath: 'COM7', stableId: 'A' });
  await emitBootAndWait(first, PROJECT, 'A');

  first.hangWriteFlash = true;
  const unknown = await first.callMcp(PROJECT, 'serial_flash', {
    action: 'flash', devSessionId: a.id, firmwarePath: fw, offset: '0x10000', expectedChip: 'esp32s3',
    sha256: sha256(BIN), timeoutMs: 25,
  });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.payload.outcome, 'unknown');
  assert.deepEqual(unknown.payload.retry, { auto: false });
  const flashId = unknown.payload.flashId;
  await wait(200);
  assert.equal(first.spawnCalls.filter((args) => args.includes('write_flash')).length, 1, 'unknown 后不得自动重试');

  const beforeReport = {
    spawns: first.spawnCalls.length,
    scans: catalog.scans,
    transports: first.transports.length,
    sessions: first.root.sessions.listSessions({ scope: SCOPE }).length,
  };
  const live = await first.report(PROJECT, { stableId: 'A' });
  assert.equal(live.events.some((event) => event.kind === 'flash' && event.flashId === flashId && event.outcome === 'unknown' && event.validity === 'unverified'), true);
  assert.equal(live.unverified.some((entry) => entry.kind === 'flash' && entry.flashId === flashId && entry.verified === false), true);
  assert.equal(first.spawnCalls.length, beforeReport.spawns, '只读报告零外部进程');
  assert.equal(catalog.scans, beforeReport.scans, '只读报告零目录扫描/设备请求');
  assert.equal(first.transports.length, beforeReport.transports, '只读报告零传输创建');
  assert.equal(first.root.sessions.listSessions({ scope: SCOPE }).length, beforeReport.sessions);
  assert.equal(first.spawnCalls.filter((args) => args.includes('write_flash')).length, 1);

  // 旧开关在 MCP 与 RPC 继续被拒。
  for (const legacy of ['presencePolicy', 'autoReconnect']) {
    const viaMcp = await first.callMcp(PROJECT, 'serial_open', { port: 'COM7', baudRate: 115200, [legacy]: true });
    assert.equal(viaMcp.isError, true);
    assert.equal(viaMcp.payload.error.code, 'tool/invalid-arguments');
    assert.match(viaMcp.payload.error.message, new RegExp(`${legacy} is no longer supported`));
    const viaRpc = await first.callRpc('serial.open', {
      path: 'COM7', baudRate: 115200, stableId: 'Z', [legacy]: true, projectKey: PROJECT,
    }, first.tokenFor(PROJECT));
    assert.equal(viaRpc.ok, false);
    assert.match(viaRpc.error.message, new RegExp(`${legacy} is no longer supported`));
  }

  // 18 KB 预算实测 + 17 工具不增。
  const toolsBytes = Buffer.byteLength(JSON.stringify(face.TOOLS), 'utf8');
  assert.ok(toolsBytes <= 18432, `TOOLS ${toolsBytes} > 18432`);
  assert.equal(face.TOOLS.length, 17);

  // Host 重启重建：同一 dataDir/logsDir 重新装配，时间线/烧录记录/unknown 仍可读，且重启后零重试。
  await first.stop();
  const second = await createStack(t, { dir, catalog, clock, timelineOptions: { retentionMs: 600_000 } });
  await cleanupDir(t, dir);
  const scansBeforeRestartReport = catalog.scans;
  const afterRestart = await second.callStdio(PROJECT, 'serial_status', { stableId: 'A' });
  assert.equal(afterRestart.isError, undefined, JSON.stringify(afterRestart));
  assert.equal(afterRestart.payload.ok, true);
  assert.equal(afterRestart.payload.device.deviceId, 'A');
  assert.equal(afterRestart.payload.events.some((event) => event.kind === 'flash' && event.flashId === flashId && event.outcome === 'unknown'), true);
  assert.equal(afterRestart.payload.flashes.some((record) => record.flashId === flashId && record.outcome === 'unknown'), true);
  assert.equal(afterRestart.payload.unverified.some((entry) => entry.kind === 'flash' && entry.flashId === flashId && entry.verified === false), true);
  assert.equal(afterRestart.payload.firmware.some((entry) => entry.flashId === flashId && entry.verified === false), true);
  assert.equal(second.spawnCalls.length, 0, '重启后不得自动重试');
  assert.equal(catalog.scans, scansBeforeRestartReport, '重启后只读报告不扫描目录');
});
