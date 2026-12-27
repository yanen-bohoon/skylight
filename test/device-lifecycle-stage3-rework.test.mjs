/**
 * 明窗设备生命周期 第三阶段返工第 1 轮正式回归（fdf774a 复审 B1–B4 + 非阻断项）。
 *
 * 阻断项 B1–B4 全部走生产组合根 createHostServices + 真实 HTTP /mcp + /rpc + stdio 代理，
 * 只使用隔离替身（fake transport、in-memory catalog、fake cp.spawn、虚拟时钟），
 * 不安装、不打开真实串口、不执行真实 esptool、不等待真实深睡。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
import { createHostLink, createStdioServer } from '../mcp/proxy.mjs';
import { PROTOCOL_VERSION, DEV_SESSION_MODEL_VERSION } from '../host/protocol.js';
import { SerialSession } from '../host/serial-session.js';
import { DeviceTimelineStore, TIMELINE_DOCUMENT_VERSION } from '../host/device-timeline.js';
import { DeviceEvidenceService, isBootEvidenceLine } from '../host/device-evidence.js';

const PROJECT = 'proj-stage3-rework';
const ROOT_TOKEN = Buffer.alloc(32, 23).toString('base64url');
const BIN = Buffer.from([0xe9, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70]);
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const pnp = (id, port) => ({ path: port, pnpId: id });
const iso = (ms) => new Date(ms).toISOString();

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
  emitData(data) { this.dataListener?.(data); }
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
  onOpen = null,
} = {}) {
  const workDir = dir ?? await mkdtemp(path.join(tmpdir(), 's3-rework-'));
  const sharedClock = clock ?? { value: 1_800_500_000_000 };
  const portCatalog = catalog ?? createCatalog(initialPorts);
  const transports = [];
  const spawnCalls = [];
  const stack = {
    dir: workDir,
    catalog: portCatalog,
    clock: sharedClock,
    transports,
    spawnCalls,
    hangWriteFlash: false,
    stopped: false,
    onOpenEmit: null,
    onOpenError: null,
  };
  const transportFactory = () => {
    const transport = new FakeTransport({
      onSetSignals: (current, signal) => (
        onSetSignals !== null
          ? onSetSignals(current, signal, stack)
          : (signal.rts === true ? current.emitData('I (10) boot: RX ready\r\n') : undefined)
      ),
      onOpen: async (current) => {
        if (stack.onOpenEmit !== null) {
          const data = stack.onOpenEmit;
          stack.onOpenEmit = null;
          current.emitData(data);
        }
        if (stack.onOpenError !== null) {
          const error = stack.onOpenError;
          stack.onOpenError = null;
          throw error;
        }
        await onOpen?.(current, stack);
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
    const hang = list.includes('write_flash') && stack.hangWriteFlash;
    if (hang) stack.hangWriteFlash = false;
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() { if (hang) queueMicrotask(() => child.emit('close', null)); },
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
      pipe: `\\\\.\\pipe\\s3-rework-stdio-${randomUUID()}`,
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

async function emitBootAndWait(stack, deviceId = 'A', text = 'I (10) boot: RX ready\r\n', afterSeq = -1) {
  const transport = stack.latestTransport();
  assert.ok(transport !== null, 'an open transport is required');
  transport.emitData(text);
  return await waitUntil(async () => {
    const events = await stack.timelineEvents(deviceId);
    return events.find((event) => event.kind === 'boot' && event.seq > afterSeq) ?? null;
  }, 3000, 'boot event');
}

/* ───────────────────────── B1：唤醒 vs 烧录/复位/迁移 ───────────────────────── */

test('R1-01 B1 普通烧录挂起恢复、resetAfter hard、独立 reset、COM7→COM9 迁移均不增加 wakeups / 不产 missing-offline；flash→reset→boot 顺序与 bootEpoch/flashId 关联正确', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r1-01-'));
  const firmwarePath = path.join(dir, 'fw.bin');
  await writeFile(firmwarePath, BIN);
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7')] });
  await cleanupDir(t, dir);
  const { id, session } = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  await emitBootAndWait(stack, 'A');

  const before = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(before.cycles.wakeups, 0, '首次连接无设备侧深睡证据不得计 wakeups');
  assert.equal(before.cycles.complete, 0);
  assert.deepEqual(before.events.map((event) => event.kind), ['online', 'boot']);
  const firstOnline = before.events.find((event) => event.kind === 'online');
  assert.equal(firstOnline.bootEpoch, 1);

  // 1) 普通 flash（无 reset）：suspend/resume 不得产生新 online / wakeup / bootEpoch 或伪周期。
  const plain = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'flash', devSessionId: id, firmwarePath, offset: '0x10000', expectedChip: 'esp32s3',
    sha256: sha256(BIN), timeoutMs: 5000,
  });
  assert.equal(plain.payload.ok, true, JSON.stringify(plain));
  assert.equal(plain.payload.outcome, 'succeeded');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'flash'), 3000, 'flash event');
  const afterPlain = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(afterPlain.events.filter((event) => event.kind === 'online').length, 1, '普通烧录挂起恢复不产生新 online');
  assert.equal(afterPlain.cycles.wakeups, 0, '普通烧录不增加 wakeups');
  assert.equal(afterPlain.events.find((event) => event.kind === 'online').bootEpoch, 1, '普通烧录不推进 bootEpoch');
  assert.equal(afterPlain.cycles.items.some((item) => item.reason === 'missing-offline'), false, '不得造 missing-offline 伪周期');

  // 2) flash + resetAfter:hard：顺序 flash → reset → boot；reset 是 bootEpoch 边界但不算深睡唤醒。
  const withReset = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'flash', devSessionId: id, firmwarePath, offset: '0x10000', expectedChip: 'esp32s3',
    sha256: sha256(BIN), timeoutMs: 5000, resetAfter: 'hard', bootLogMs: 80, resetTimeoutMs: 1000,
  });
  assert.equal(withReset.payload.ok, true, JSON.stringify(withReset));
  assert.equal(withReset.payload.outcome, 'succeeded');
  await waitUntil(async () => {
    const events = await stack.timelineEvents('A');
    return events.filter((event) => event.kind === 'flash').length >= 2 && events.some((event) => event.kind === 'reset');
  }, 3000, 'second flash and reset event');
  const afterReset = await stack.report(PROJECT, { stableId: 'A' });
  const resetEvent = afterReset.events.find((event) => event.kind === 'reset');
  assert.ok(resetEvent, '应记录 reset 事件');
  assert.equal(resetEvent.bootEpoch, 2, 'reset 启动对应新 bootEpoch（1 → 2，只 +1）');
  assert.equal(resetEvent.flashId, withReset.payload.flashId, 'reset 事件关联 flashId');
  const resetFlash = afterReset.events.find((event) => event.kind === 'flash' && event.flashId === withReset.payload.flashId);
  assert.ok(resetFlash && resetFlash.seq < resetEvent.seq, '顺序应为 flash 在 reset 之前');
  const postResetBoot = afterReset.events.find((event) => event.kind === 'boot' && event.seq > resetEvent.seq);
  assert.ok(postResetBoot, '复位后应有 boot 事件');
  assert.equal(postResetBoot.bootEpoch, resetEvent.bootEpoch, '复位后 boot 与 reset 共享同一 bootEpoch');
  assert.equal(postResetBoot.validity, 'observed');
  assert.equal(afterReset.cycles.wakeups, 0, '烧录复位不增加深睡 wakeups');
  assert.equal(afterReset.cycles.items.some((item) => item.reason === 'missing-offline'), false);
  const resetBoundary = afterReset.cycles.items.find((item) => item.reason === 'reset-boundary');
  assert.ok(resetBoundary, '复位边界应收束前段为 reset-boundary 不完整段');
  assert.equal(resetBoundary.complete, false);

  // 3) 独立 reset：同样不增加 wakeups，bootEpoch 继续单次推进，boot 与 reset 共享 epoch。
  const standalone = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'reset', devSessionId: id, bootLogMs: 80, resetTimeoutMs: 1000,
  });
  assert.equal(standalone.isError, undefined, JSON.stringify(standalone));
  assert.equal(standalone.payload.ok, true, JSON.stringify(standalone));
  assert.equal(standalone.payload.reset.applied, true);
  assert.equal(standalone.payload.bootLog.complete, true);
  await waitUntil(async () => (await stack.timelineEvents('A')).filter((event) => event.kind === 'reset').length >= 2, 3000, 'second reset event');
  const afterStandalone = await stack.report(PROJECT, { stableId: 'A' });
  const resets = afterStandalone.events.filter((event) => event.kind === 'reset');
  assert.equal(resets.length, 2);
  assert.equal(resets[1].bootEpoch, 3, '独立 reset 再推进一次 bootEpoch（2 → 3）');
  assert.match(String(resets[1].flashId), /^reset-/, '独立 reset 事件携带 reset 关联 id');
  const postStandaloneBoot = afterStandalone.events.find((event) => event.kind === 'boot' && event.seq > resets[1].seq);
  assert.ok(postStandaloneBoot && postStandaloneBoot.bootEpoch === 3, '独立复位后 boot 沿用 reset 的 bootEpoch');
  assert.equal(afterStandalone.cycles.wakeups, 0, '独立复位不增加深睡 wakeups');

  // 4) 物理掉线后 COM7→COM9 USB 重枚举/端口迁移：只记 migrated，不追加 wakeup online。
  const transport = stack.latestTransport();
  assert.ok(transport !== null);
  transport.emitClose();
  await waitUntil(() => session.getState() === 'waiting-device', 3000, 'waiting-device');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'offline'), 3000, 'offline event');
  stack.catalog.ports = [pnp('A', 'COM9')];
  await waitUntil(() => session.getState() === 'connected'
    && String(session.getInfo().path).toUpperCase() === 'COM9', 5000, 'migrated to COM9');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'migrated'), 3000, 'migrated event');
  const afterMigrate = await stack.report(PROJECT, { stableId: 'A' });
  const migrated = afterMigrate.events.find((event) => event.kind === 'migrated');
  assert.ok(migrated);
  assert.equal(migrated.details?.wakeup, false, '迁移事件显式标 wakeup:false');
  assert.equal(afterMigrate.events.filter((event) => event.kind === 'online').length, 1, '迁移不额外追加 wakeup online');
  assert.equal(afterMigrate.cycles.wakeups, 0, 'USB 重枚举/迁移（无设备侧深睡证据）不增加 deep-sleep wakeups');
  assert.equal(afterMigrate.cycles.complete, 0, '无设备侧深睡证据的迁移不产生 complete 周期');
  assert.equal(afterMigrate.cycles.items.some((item) => item.reason === 'missing-offline'), false);
});

test('R1-02 B1 正向对照：设备侧深睡日志 + 离线 + DEEPSLEEP_RESET 计真实唤醒；session-closed 是观测边界不算完整周期', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r1-02-'));
  const clock = { value: 1_800_510_000_000 };
  const catalog = createCatalog([pnp('A', 'COM7'), pnp('B', 'COM8')]);
  const stack = await createStack(t, { dir, catalog, clock });
  await cleanupDir(t, dir);

  // A：设备侧深睡证据（Entering deep sleep 日志 → 物理离线 → 300s → DEEPSLEEP_RESET 启动）→
  //    首次连接不计唤醒；这次真实深睡唤醒计 1 次、bootEpoch 递增、首周期完整。
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  await emitBootAndWait(stack, 'A', 'I (1) boot: RX ready\r\n');
  const transportA = stack.latestTransport();
  transportA.emitData('I (2900) deep_sleep: Entering deep sleep for 300 seconds\r\n');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'sleep-enter'), 3000, 'A sleep-enter');
  transportA.emitClose();
  await waitUntil(() => a.session.getState() === 'waiting-device', 3000, 'A waiting-device');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'offline'), 3000, 'A offline');
  catalog.ports = [pnp('B', 'COM8')];
  clock.value += 300_000;
  catalog.ports = [pnp('A', 'COM7'), pnp('B', 'COM8')];
  await waitUntil(() => a.session.getState() === 'connected', 5000, 'A wake connected');
  stack.latestTransport().emitData('ESP-ROM:esp32s3-20210327\r\nrst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\nI (10) boot: RX ready after sleep\r\n');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'wake-boot'), 3000, 'A wake-boot');
  const reportA = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(reportA.cycles.wakeups, 1, '首次连接不计；设备侧 sleep-enter + 离线 + wake-boot 计 1 次真实深睡唤醒');
  const onlinesA = reportA.events.filter((event) => event.kind === 'online');
  assert.equal(onlinesA.length, 2);
  assert.deepEqual(onlinesA.map((event) => event.bootEpoch), [1, 2]);
  assert.equal(reportA.cycles.complete, 1, '带设备侧证据且启动日志完整的睡眠周期 complete:true');
  assert.equal(reportA.cycles.items[0].complete, true);
  assert.equal(reportA.cycles.items[0].wakeupConfirmed, true);
  assert.equal(reportA.cycles.items[0].sleepEnterEvidenceRefs.length > 0, true);
  assert.equal(reportA.cycles.items[0].wakeBootEvidenceRefs.length > 0, true);
  assert.equal(reportA.events.find((event) => event.kind === 'offline').details?.physicalSleep, true, '有 sleep-enter 证据的离线标 physicalSleep:true');
  assert.equal(reportA.cycles.items.at(-1).open, true, '保持在线的最新周期如实标 open 而不是 missing-offline');
  assert.equal(reportA.cycles.items.some((item) => item.reason === 'missing-offline'), false);

  // B：仅人为 serial_close（无设备侧深睡证据）→ 观测边界，不算完整周期、不计唤醒。
  const b = await stack.openSession({ portPath: 'COM8', stableId: 'B' });
  await emitBootAndWait(stack, 'B', 'I (1) boot: RX ready\r\n');
  const closed = await stack.callMcp(PROJECT, 'serial_close', { devSessionId: b.id });
  assert.equal(closed.payload.ok, true, JSON.stringify(closed));
  await waitUntil(async () => (await stack.timelineEvents('B')).some((event) => event.kind === 'session-closed'), 3000, 'session-closed');
  const reportB = await stack.report(PROJECT, { stableId: 'B' });
  assert.equal(reportB.cycles.wakeups, 0, '无设备侧深睡证据不计唤醒');
  assert.equal(reportB.cycles.complete, 0, 'session-closed 观测边界不得算完整睡眠周期');
  const itemB = reportB.cycles.items[0];
  assert.equal(itemB.complete, false);
  assert.equal(itemB.observationBoundary, true);
  assert.equal(itemB.reason, 'session-closed');
  assert.equal(itemB.offlineAt, null);
  assert.equal(reportB.cycles.items.some((item) => item.reason === 'missing-offline'), false);
});

/* ───────────────────────── B2：EvidenceRef.rawByteOffset ───────────────────────── */

test('R2-01 B2 rawByteOffset 为行首原始 RX 字节偏移：同帧多行/跨帧断行/多字节 UTF-8 均可按 serial_raw_read(byteOffset) 取回该行', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r2-01-'));
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7'), pnp('B', 'COM8'), pnp('C', 'COM9')] });
  await cleanupDir(t, dir);

  // A：同一帧内 boot 行位于多行 + 多字节 UTF-8 之后 → rawByteOffset 必须是 boot 行起始字节偏移，不是帧尾。
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  const prefixA = 'alpha-1\r\n中文-αβ😀\r\n';
  const frameA = `${prefixA}I (1) boot: RX ready\r\ntail\r\n`;
  const transportA = stack.latestTransport();
  transportA.emitData(frameA);
  const bootA = await waitUntil(async () => (await stack.timelineEvents('A')).find((event) => event.kind === 'boot') ?? null, 3000, 'A boot');
  const logRefA = bootA.evidenceRefs.find((ref) => ref.kind === 'log');
  const rawRefA = bootA.evidenceRefs.find((ref) => ref.kind === 'raw');
  assert.ok(logRefA && rawRefA, 'boot 需要 log/raw 两条单形状引用');
  const expectedA = Buffer.byteLength(prefixA, 'utf8');
  const totalA = Buffer.byteLength(frameA, 'utf8');
  assert.equal(rawRefA.byteOffset, expectedA, `A raw byteOffset 应为行首字节偏移 ${expectedA}（帧总长 ${totalA}）`);
  assert.notEqual(rawRefA.byteOffset, totalA, 'raw byteOffset 不得是帧尾/文件总长');
  assert.equal(Number.isInteger(logRefA.offsetBytes) && logRefA.offsetBytes >= 0, true);
  assert.equal(Number.isInteger(logRefA.lineCursor) && logRefA.lineCursor >= 1, true);
  const rawA = await stack.callMcp(PROJECT, 'serial_raw_read', { devSessionId: a.id, byteOffset: rawRefA.byteOffset, maxBytes: 128 });
  assert.equal(rawA.isError, undefined, JSON.stringify(rawA));
  const rawAText = Buffer.from(rawA.payload.bytes, 'base64').toString('utf8');
  assert.ok(rawAText.startsWith('I (1) boot: RX ready'), `A 按 raw byteOffset 读回应以该行开头: ${JSON.stringify(rawAText)}`);
  assert.match(rawAText, /tail/, '从行首偏移读到该行及其后续字节');

  // B：跨帧断行 + UTF-8 码点跨帧切分（Buffer 级切块）→ rawByteOffset 仍精确到行首源字节。
  const b = await stack.openSession({ portPath: 'COM8', stableId: 'B' });
  const prefixB = '预置-中文\r\n';
  const fullB = Buffer.from(`${prefixB}I (1) boot: RX ready after split\r\n`, 'utf8');
  const transportB = stack.latestTransport();
  const cuts = [2, 8, 15, 24, 31, fullB.length];
  let previous = 0;
  for (const cut of cuts) {
    transportB.emitData(fullB.subarray(previous, cut));
    previous = cut;
    await wait(8);
  }
  const bootB = await waitUntil(async () => (await stack.timelineEvents('B')).find((event) => event.kind === 'boot') ?? null, 3000, 'B boot');
  const rawRefB = bootB.evidenceRefs.find((ref) => ref.kind === 'raw');
  const expectedB = Buffer.byteLength(prefixB, 'utf8');
  assert.equal(rawRefB.byteOffset, expectedB, `B raw byteOffset 应为 ${expectedB}（跨帧/多字节均按源字节计）`);
  const rawB = await stack.callMcp(PROJECT, 'serial_raw_read', { devSessionId: b.id, byteOffset: rawRefB.byteOffset, maxBytes: 128 });
  assert.equal(rawB.isError, undefined, JSON.stringify(rawB));
  const rawBText = Buffer.from(rawB.payload.bytes, 'base64').toString('utf8');
  assert.ok(rawBText.startsWith('I (1) boot: RX ready after split'), `B 读回内容应以该行开头: ${JSON.stringify(rawBText)}`);
  const rawBAll = await stack.callMcp(PROJECT, 'serial_raw_read', { devSessionId: b.id, byteOffset: 0, maxBytes: 1024 });
  const rawBAllBuffer = Buffer.from(rawBAll.payload.bytes, 'base64');
  assert.equal(rawBAllBuffer.equals(fullB), true, 'B raw.bin 完整保留全部跨帧字节（含多字节字符）');

  // C：boot 行为首行（偏移 0），后跟多行 → 读回以 boot 行开头且包含后续字节（非空）。
  const c = await stack.openSession({ portPath: 'COM9', stableId: 'C' });
  const transportC = stack.latestTransport();
  transportC.emitData('I (1) boot: RX ready\r\n中文尾行\r\n');
  const bootC = await waitUntil(async () => (await stack.timelineEvents('C')).find((event) => event.kind === 'boot') ?? null, 3000, 'C boot');
  const rawRefC = bootC.evidenceRefs.find((ref) => ref.kind === 'raw');
  assert.equal(rawRefC.byteOffset, 0);
  const rawC = await stack.callMcp(PROJECT, 'serial_raw_read', { devSessionId: c.id, byteOffset: rawRefC.byteOffset, maxBytes: 128 });
  const rawCText = Buffer.from(rawC.payload.bytes, 'base64').toString('utf8');
  assert.ok(rawCText.startsWith('I (1) boot: RX ready'), 'C 按 rawByteOffset=0 读回以 boot 行开头');
  assert.ok(rawCText.includes('中文尾行'), 'C 读回包含同一帧后续行');

  // 归档路径：log evidenceRef.offsetBytes 读回的归档内容仍需包含该 boot 行。
  const archiveA = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: a.id, offsetBytes: logRefA.offsetBytes, maxBytes: 4096 });
  assert.equal(archiveA.isError, undefined, JSON.stringify(archiveA));
  const archiveTextA = Buffer.from(archiveA.payload.bytes, 'base64').toString('utf8');
  assert.match(archiveTextA, /RX ready/);
});

/* ───────────────────────── B3：截断启动日志 gap/unverified ───────────────────────── */

test('R3-01 B3 截断/省略启动日志（无 dropped 帧）必须落 gap/unverified，boot 不得 observed，受影响周期 complete:false', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r3-01-'));
  const MANY = Array.from({ length: 260 }, (_, index) => `I (${index}) boot: line-${index} payload`).join('\r\n') + '\r\n';
  const stack = await createStack(t, {
    dir,
    initialPorts: [pnp('A', 'COM7')],
    onSetSignals: async (transport, signal) => {
      if (signal.rts === true) transport.emitData(MANY);
    },
  });
  await cleanupDir(t, dir);
  const { id } = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  await emitBootAndWait(stack, 'A', 'I (1) boot: RX ready\r\n');

  const reset = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'reset', devSessionId: id, bootLogMs: 80, resetTimeoutMs: 1000,
  });
  assert.equal(reset.isError, undefined, JSON.stringify(reset));
  assert.equal(reset.payload.ok, true, JSON.stringify(reset));
  const bootLog = reset.payload.bootLog;
  assert.ok(bootLog, 'reset 应返回 bootLog');
  assert.equal(bootLog.truncated, true, '260 行超过 200 行上限应标 truncated');
  assert.ok(bootLog.omittedLines >= 60, `omittedLines 应 >= 60，实际 ${bootLog.omittedLines}`);
  assert.equal(bootLog.lineCount, 200);
  assert.equal(bootLog.gap, true, '截断/省略行必须置 gap');
  assert.equal(bootLog.complete, false, 'bootLog.complete=false');
  assert.equal(bootLog.lost, false, '此场景无 dropped 帧，缺口来自截断本身');

  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'gap' && event.reason === 'boot-log-gap'), 3000, 'boot-log-gap event');
  const report = await stack.report(PROJECT, { stableId: 'A' });
  const unverifiedBoot = report.events.find((event) => event.kind === 'boot' && event.validity === 'unverified');
  assert.ok(unverifiedBoot, '截断启动日志对应的 boot 事件必须标 unverified，不得冒充 observed');
  assert.equal(unverifiedBoot.bootEpoch, 2, 'unverified boot 属于 reset 后的新 bootEpoch');
  assert.equal(unverifiedBoot.reason, 'boot-log-truncated');
  assert.equal(unverifiedBoot.details?.truncated, true);
  assert.equal(unverifiedBoot.details?.omittedLines, bootLog.omittedLines);
  assert.equal(report.events.find((event) => event.kind === 'boot' && event.bootEpoch === 2)?.validity, 'unverified',
    '该 bootEpoch 不得出现 observed boot');
  const gap = report.gaps.find((entry) => entry.reason === 'boot-log-gap');
  assert.ok(gap, '时间线必须记录 boot-log-gap');
  assert.equal(gap.open, false);
  assert.equal(report.unverified.some((entry) => entry.kind === 'gap' && entry.reason === 'boot-log-gap'), true);
  assert.equal(report.unverified.some((entry) => entry.kind === 'boot' && entry.seq === unverifiedBoot.seq), true);
  assert.equal(report.events.find((event) => event.kind === 'gap' && event.reason === 'boot-log-gap')?.details?.truncated, true);

  const closed = await stack.callMcp(PROJECT, 'serial_close', { devSessionId: id });
  assert.equal(closed.payload.ok, true, JSON.stringify(closed));
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'session-closed'), 3000, 'session-closed');
  const afterClose = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(afterClose.cycles.items.some((item) => item.complete === true), false, '受影响周期不得计为完整');
  assert.equal(afterClose.cycles.complete, 0, '截断启动日志周期不计入 cycles.complete');
});

test('R3-02 B3 正向对照：完整启动日志 + 设备侧深睡证据（sleep-enter/offline/DEEPSLEEP_RESET）仍形成 complete:true 周期', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r3-02-'));
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7')] });
  await cleanupDir(t, dir);
  const { id, session } = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  await emitBootAndWait(stack, 'A', 'I (1) boot: RX ready\r\n');
  const transport = stack.latestTransport();
  transport.emitData('I (2900) deep_sleep: Entering deep sleep for 300 seconds\r\n');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'sleep-enter'), 3000, 'sleep-enter');
  transport.emitClose();
  await waitUntil(() => session.getState() === 'waiting-device', 3000, 'waiting-device');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'offline'), 3000, 'offline');
  // 只有设备侧 sleep-enter 与离线、还没有 wake-boot 时不得计唤醒或 complete。
  const beforeWake = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(beforeWake.cycles.wakeups, 0, '缺 wake-boot 时尚未确认唤醒');
  assert.equal(beforeWake.cycles.complete, 0, '缺 wake-boot 的周期不得完整');
  assert.equal(beforeWake.cycles.items[0].reason, 'missing-wake-boot-evidence');
  assert.equal(beforeWake.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'missing-wake-boot-evidence'), true);
  // 同端口重新上线并观测到 DEEPSLEEP_RESET：确认唤醒，周期 complete。
  stack.catalog.ports = [];
  stack.clock.value += 300_000;
  stack.catalog.ports = [pnp('A', 'COM7')];
  await waitUntil(() => session.getState() === 'connected', 5000, 'wake connected');
  stack.latestTransport().emitData('ESP-ROM:esp32s3-20210327\r\nrst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\n');
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'wake-boot'), 3000, 'wake-boot');
  const beforeClose = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(beforeClose.cycles.wakeups, 1);
  assert.equal(beforeClose.cycles.complete, 1, '完整 boot + 设备侧深睡证据 + 真实离线闭合周期计 complete');
  assert.equal(beforeClose.cycles.items[0].complete, true);
  assert.equal(beforeClose.cycles.items[0].boot, true);
  assert.equal(beforeClose.cycles.items[0].wakeupConfirmed, true);
  assert.notEqual(beforeClose.cycles.items[0].offlineAt, null);
  const closed = await stack.callMcp(PROJECT, 'serial_close', { devSessionId: id });
  assert.equal(closed.payload.ok, true, JSON.stringify(closed));
  const afterClose = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(afterClose.cycles.complete, 1, '已由物理 offline 闭合的完整周期不因 session-closed 被抹去');
});

/* ───────────────────────── B4：open 期间启动日志进入时间线 ───────────────────────── */

test('R4-01 B4 会话 open 期间到达的启动日志进入时间线：online→boot 顺序、周期 boot:true、不重复、无 boot-log-missing', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r4-01-'));
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7'), pnp('B', 'COM8'), pnp('D', 'COM9')] });
  await cleanupDir(t, dir);

  // A：open() 在 resolve 前吐出单行 boot。
  stack.onOpenEmit = 'I (1) boot: RX ready\r\n';
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  const bootA = await waitUntil(async () => (await stack.timelineEvents('A')).find((event) => event.kind === 'boot') ?? null, 3000, 'A boot');
  const readA = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: a.id, include: 'both' });
  assert.equal(readA.isError, undefined, JSON.stringify(readA));
  assert.equal(readA.payload.totalLines >= 1, true);
  assert.match(readA.payload.text, /RX ready/, '行确实进入会话缓冲/归档');
  const reportA = await stack.report(PROJECT, { stableId: 'A' });
  assert.deepEqual(reportA.events.map((event) => event.kind), ['online', 'boot'], 'open 期间 boot 必须按 online→boot 进入时间线');
  const cycleA = reportA.cycles.items[0];
  assert.equal(cycleA.boot, true);
  assert.equal(cycleA.bootEpoch, 1);
  assert.equal(reportA.unverified.some((entry) => entry.kind === 'boot-cycle' && entry.reason === 'boot-log-missing'), false);
  const bootLogRefA = bootA.evidenceRefs.find((ref) => ref.kind === 'log');
  const bootRawRefA = bootA.evidenceRefs.find((ref) => ref.kind === 'raw');
  assert.equal(bootLogRefA.lineCursor, 1);
  assert.equal(bootRawRefA.byteOffset, 0);
  assert.equal(bootLogRefA.sessionId, a.id);

  // B：open 期间同一帧多行（boot 为第 2 行），open 后再来一行 boot → 同一 bootEpoch 只记一条，且按行首字节偏移引用。
  stack.onOpenEmit = 'noise-line\r\nI (2) boot: RX ready\r\nmore-after\r\n';
  const b = await stack.openSession({ portPath: 'COM8', stableId: 'B' });
  await waitUntil(async () => (await stack.timelineEvents('B')).some((event) => event.kind === 'boot'), 3000, 'B boot');
  stack.latestTransport().emitData('I (3) boot: duplicate boot line\r\n');
  await wait(40);
  const reportB = await stack.report(PROJECT, { stableId: 'B' });
  assert.deepEqual(reportB.events.map((event) => event.kind), ['online', 'boot'], '同一 bootEpoch 不重复记 boot');
  const bootB = reportB.events.find((event) => event.kind === 'boot');
  const bootLogRefB = bootB.evidenceRefs.find((ref) => ref.kind === 'log');
  const bootRawRefB = bootB.evidenceRefs.find((ref) => ref.kind === 'raw');
  assert.equal(bootLogRefB.lineCursor, 2);
  assert.equal(bootRawRefB.byteOffset, Buffer.byteLength('noise-line\r\n', 'utf8'));
  assert.equal(bootLogRefB.sessionId, b.id);
  assert.equal(reportB.cycles.items[0].boot, true);
  assert.equal(reportB.unverified.some((entry) => entry.kind === 'boot-cycle'), false);

  // C：open 失败且期间吐过 boot 行 → 下一会话的启动行不得被失败会话的缓存吞掉/冒充。
  stack.onOpenEmit = 'I (1) boot: RX ready from failed open\r\n';
  stack.onOpenError = Object.assign(new Error('access denied'), { code: 'port/access-denied' });
  const failed = await stack.callMcp(PROJECT, 'serial_open', { port: 'COM9', stableId: 'D', baudRate: 115200 });
  assert.equal(failed.isError, true, 'open 失败应返回错误');
  stack.onOpenEmit = 'I (1) boot: RX ready after retry\r\n';
  const reopened = await stack.openSession({ portPath: 'COM9', stableId: 'D' });
  const retryBoot = await waitUntil(async () => {
    const events = await stack.timelineEvents('D');
    return events.find((event) => event.kind === 'boot') ?? null;
  }, 3000, 'retry session boot event');
  const reportD = await stack.report(PROJECT, { stableId: 'D' });
  assert.deepEqual(reportD.events.map((event) => event.kind), ['online', 'boot'], '失败打开不留下 online/boot 事件');
  assert.equal(retryBoot.sessionId, reopened.id, '重试成功的会话 boot 必须进入时间线');
  assert.equal(retryBoot.evidenceRefs[0].sessionId, reopened.id);
  assert.equal(reportD.events.some((event) => event.sessionId !== null && event.sessionId !== reopened.id), false,
    '失败打开的启动行不得进入时间线');
  assert.equal(reportD.cycles.items[0].boot, true);
});

/* ───────────────────────── 非阻断：时间线存储 ───────────────────────── */

test('R5-01 非阻断#3 DeviceTimeline：损坏/版本不符报错且不覆盖；query 纯读不写盘；maxDevices 使用实例值', async () => {
  // 1) 损坏：读取报 ssh/storage-corrupt → append/query 均拒绝 timeline/corrupt，绝不写盘覆盖。
  const corruptWrites = [];
  const corrupt = new DeviceTimelineStore({
    documentStore: {
      read: async () => { throw Object.assign(new Error('corrupt'), { code: 'ssh/storage-corrupt' }); },
      write: async (doc) => { corruptWrites.push(doc); },
    },
    now: () => 1000,
  });
  await assert.rejects(
    corrupt.append('p', 'A', { kind: 'boot', at: 1000 }),
    (error) => error.code === 'timeline/corrupt',
  );
  await assert.rejects(
    corrupt.query({ projectKey: 'p', deviceId: 'A' }),
    (error) => error.code === 'timeline/corrupt',
  );
  assert.equal(corruptWrites.length, 0, '损坏文档不得被静默覆盖');

  // 2) 版本不符：保留原文档报 timeline/version-mismatch。
  const mismatchWrites = [];
  const mismatch = new DeviceTimelineStore({
    documentStore: {
      read: async () => ({ version: 99, nextSeq: 1, devices: [] }),
      write: async (doc) => { mismatchWrites.push(doc); },
    },
    now: () => 1000,
  });
  await assert.rejects(
    mismatch.append('p', 'A', { kind: 'boot', at: 1000 }),
    (error) => error.code === 'timeline/version-mismatch',
  );
  await assert.rejects(
    mismatch.query({ projectKey: 'p', deviceId: 'A' }),
    (error) => error.code === 'timeline/version-mismatch',
  );
  assert.equal(mismatchWrites.length, 0, '版本不符文档不得被静默覆盖');

  // 3) query 纯读：不写盘、不改内存元数据；保留期过滤在视图完成，真正 prune 只在下一次 append 写盘时发生。
  let stored = undefined;
  let writes = 0;
  const clock = { value: 1000 };
  const store = new DeviceTimelineStore({
    documentStore: {
      read: async () => (stored === undefined ? undefined : JSON.parse(JSON.stringify(stored))),
      write: async (doc) => { writes += 1; stored = JSON.parse(JSON.stringify(doc)); },
    },
    now: () => clock.value,
    retentionMs: 5000,
  });
  clock.value = 1000;
  await store.append('p', 'A', { kind: 'online', at: 1000 });
  clock.value = 6000;
  await store.append('p', 'A', { kind: 'boot', at: 6000 });
  const writesBeforeQuery = writes;
  const snapshotBeforeQuery = JSON.stringify(stored);
  clock.value = 10000;
  const queried = await store.query({ projectKey: 'p', deviceId: 'A', now: 10000 });
  assert.equal(writes, writesBeforeQuery, 'query 不得写盘');
  assert.equal(JSON.stringify(stored), snapshotBeforeQuery, 'query 不得改动持久化文档');
  assert.equal(queried.events.length, 1);
  assert.equal(queried.events[0].seq, 2);
  assert.equal(queried.earliestSeq, 2);
  assert.equal(queried.expired, false, 'query 不 mutate expiredCount/expiredThroughSeq 元数据');
  assert.equal(queried.expiredThroughSeq, null);
  clock.value = 10000;
  await store.append('p', 'B', { kind: 'boot', at: 10000 });
  assert.equal(writes, writesBeforeQuery + 1, 'append 才写盘');
  const entryA = stored.devices.find((entry) => entry.deviceId === 'A');
  assert.equal(entryA.events.length, 1, 'append 写盘时执行保留期 prune');
  assert.equal(entryA.expiredThroughSeq, 1);
  assert.equal(entryA.expiredCount, 1);

  // 4) maxDevices 使用实例值：旧 evictedDevices 历史按实例上限裁剪，新增设备淘汰后也不超实例上限。
  const docMax = {
    version: TIMELINE_DOCUMENT_VERSION,
    nextSeq: 10,
    devices: [
      { projectKey: 'p', deviceId: 'A', bootEpoch: 0, expiredThroughSeq: null, expiredCount: 0, updatedAt: 1, events: [] },
      { projectKey: 'p', deviceId: 'B', bootEpoch: 0, expiredThroughSeq: null, expiredCount: 0, updatedAt: 2, events: [] },
    ],
    evictedDevices: ['E1', 'E2', 'E3', 'E4', 'E5'].map((id) => ({
      projectKey: 'p', deviceId: id, expiredThroughSeq: null, expiredCount: 0,
    })),
  };
  let maxDevicesDoc = docMax;
  const maxStore = new DeviceTimelineStore({
    documentStore: {
      read: async () => JSON.parse(JSON.stringify(maxDevicesDoc)),
      write: async (doc) => { maxDevicesDoc = JSON.parse(JSON.stringify(doc)); },
    },
    now: () => 20,
    maxDevices: 2,
  });
  await maxStore.append('p', 'C', { kind: 'boot', at: 20 });
  assert.equal(maxDevicesDoc.devices.length, 2, '实例 maxDevices=2 生效');
  assert.equal(maxDevicesDoc.devices.some((entry) => entry.deviceId === 'C'), true);
  assert.equal(maxDevicesDoc.devices.some((entry) => entry.deviceId === 'A'), false, '最旧设备 A 被淘汰');
  assert.equal(maxDevicesDoc.evictedDevices.length, 2, 'evictedDevices 截断使用实例 maxDevices 而非全局常量');
});

/* ───────────────────────── 非阻断：serial_read 默认/边界 + 错误码 ───────────────────────── */

test('R6-01 非阻断#4 serial_read 默认 maxBytes=8192（活跃与归档同口径）；MCP 负 sinceSeq/越界 maxBytes 报 tool/invalid-arguments', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r6-01-'));
  const stack = await createStack(t, { dir, initialPorts: [pnp('A', 'COM7'), pnp('B', 'COM8')] });
  await cleanupDir(t, dir);

  // 活跃行模式：超长单行默认按 8192 字节截断并标 truncated（旧行为无字节预算会返回全文）。
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  const longLine = 'A'.repeat(10000);
  stack.latestTransport().emitData(`${longLine}\r\n`);
  await waitUntil(async () => {
    const read = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: a.id, maxBytes: 1048576 });
    return read.payload.totalLines >= 1 ? read : null;
  }, 3000, 'A long line buffered');
  const activeDefault = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: a.id });
  assert.equal(activeDefault.isError, undefined, JSON.stringify(activeDefault));
  assert.equal(activeDefault.payload.lineCount, 1);
  assert.equal(Buffer.byteLength(activeDefault.payload.events[0].text, 'utf8'), 8192, '活跃模式默认 maxBytes=8192');
  assert.equal(activeDefault.payload.events[0].truncated, true);
  assert.equal(activeDefault.payload.text.length, 8192);

  // 归档行模式（offsetBytes）：多行日志默认分页不超过 8192 字节（旧行为归档默认 256KiB 会一次返回 20KB+）。
  const b = await stack.openSession({ portPath: 'COM8', stableId: 'B' });
  const lines = Array.from({ length: 20 }, (_, index) => `${String(index).padStart(3, '0')}-${'B'.repeat(1000)}`).join('\r\n') + '\r\n';
  stack.latestTransport().emitData(lines);
  await waitUntil(async () => {
    const read = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: b.id, maxBytes: 1048576 });
    return read.payload.totalLines >= 20 ? read : null;
  }, 3000, 'B lines buffered');
  const closedB = await stack.callMcp(PROJECT, 'serial_close', { devSessionId: b.id });
  assert.equal(closedB.payload.ok, true, JSON.stringify(closedB));
  await waitUntil(async () => {
    const page = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: b.id, offsetBytes: 0 });
    return page.isError === undefined && page.payload.ok === true ? page : null;
  }, 4000, 'archive readable');
  const archiveDefault = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: b.id, offsetBytes: 0 });
  assert.equal(archiveDefault.isError, undefined, JSON.stringify(archiveDefault));
  const archiveBytes = Buffer.from(archiveDefault.payload.bytes, 'base64');
  assert.ok(archiveBytes.length > 0 && archiveBytes.length <= 8192, `归档默认页应 ≤8192 字节，实际 ${archiveBytes.length}`);
  assert.ok(archiveBytes.length >= 1000, '至少返回一整行');
  assert.equal(archiveDefault.payload.eof, false, '还有后续页');
  const archiveAll = await stack.callMcp(PROJECT, 'serial_read', { devSessionId: b.id, offsetBytes: 0, maxBytes: 1048576 });
  assert.ok(Buffer.from(archiveAll.payload.bytes, 'base64').length > 8192, '显式大 maxBytes 可读更多');

  // MCP 工具层边界校验 → tool/invalid-arguments（不落到动作层 session/validation-failed）。
  const badCases = [
    ['serial_read', { devSessionId: a.id, maxBytes: 0 }, /maxBytes must be an integer between 1 and 1048576/],
    ['serial_read', { devSessionId: a.id, maxBytes: 1048577 }, /maxBytes must be an integer between 1 and 1048576/],
    ['serial_read', { devSessionId: a.id, maxBytes: 1.5 }, /maxBytes must be (?:integer|an integer between 1 and 1048576)/],
    ['serial_status', { stableId: 'A', sinceSeq: -1 }, /sinceSeq must be >= 0/],
    ['serial_status', { stableId: 'A', sinceCursor: -1 }, /sinceCursor must be >= 0/],
  ];
  for (const [name, params, pattern] of badCases) {
    const res = await stack.callMcp(PROJECT, name, params);
    assert.equal(res.isError, true, `${name} ${JSON.stringify(params)} 应被拒绝`);
    assert.equal(res.payload.error.code, 'tool/invalid-arguments', `${name} ${JSON.stringify(params)}: ${JSON.stringify(res.payload)}`);
    assert.match(res.payload.error.message, pattern);
  }
});

/* ───────────────────────── 非阻断：history 身份归一 + stdio/RPC ───────────────────────── */

test('R7-01 非阻断#5 serial_flash history 按显式 devSessionId 在 MCP/stdio/RPC 均命中同一记录，stableId 不再选会话', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r7-01-'));
  const firmwarePath = path.join(dir, 'fw.bin');
  await writeFile(firmwarePath, BIN);
  const UPPER_PNP = 'USB\\VID_303A&PID_1001\\5&1234&0&1';
  const LOWER_PNP = 'usb\\vid_303a&pid_1001\\5&1234&0&1';
  const stack = await createStack(t, { dir, initialPorts: [pnp(UPPER_PNP, 'COM7')] });
  await cleanupDir(t, dir);
  const { id, session } = await stack.openSession({ portPath: 'COM7', stableId: UPPER_PNP });
  const flashed = await stack.callMcp(PROJECT, 'serial_flash', {
    action: 'flash', devSessionId: id, firmwarePath, offset: '0x10000', expectedChip: 'esp32s3',
    sha256: sha256(BIN), timeoutMs: 5000,
  });
  assert.equal(flashed.payload.ok, true, JSON.stringify(flashed));
  await waitUntil(() => session.getState() === 'connected', 5000, 'session recovered');

  const viaMcp = await stack.callMcp(PROJECT, 'serial_flash', { action: 'history', devSessionId: id });
  assert.equal(viaMcp.isError, undefined, JSON.stringify(viaMcp));
  assert.equal(viaMcp.payload.ok, true, JSON.stringify(viaMcp));
  assert.equal(viaMcp.payload.records.length, 1, 'MCP 显式 devSessionId 应命中该记录的烧录历史');
  assert.equal(viaMcp.payload.records[0].flashId, flashed.payload.flashId);
  assert.equal(viaMcp.payload.sessionId, id);

  const viaStdio = await stack.callStdio(PROJECT, 'serial_flash', { action: 'history', devSessionId: id });
  assert.equal(viaStdio.isError, undefined, JSON.stringify(viaStdio));
  assert.equal(viaStdio.payload.ok, true, JSON.stringify(viaStdio));
  assert.equal(viaStdio.payload.records.length, 1, 'stdio 代理同样命中');
  assert.equal(viaStdio.payload.records[0].flashId, flashed.payload.flashId);
  assert.equal(viaStdio.payload.sessionId, id);

  const projectToken = stack.tokenFor(PROJECT);
  const viaRpc = await stack.callRpc('serial.flash', {
    action: 'history', devSessionId: id, projectKey: PROJECT,
  }, projectToken);
  assert.equal(viaRpc.ok, true, JSON.stringify(viaRpc));
  assert.equal(viaRpc.records.length, 1, 'RPC 同样命中');
  assert.equal(viaRpc.records[0].flashId, flashed.payload.flashId);
  assert.equal(viaRpc.sessionId, id);

  const legacySelector = await stack.callMcp(PROJECT, 'serial_flash', { action: 'history', stableId: LOWER_PNP });
  assert.equal(legacySelector.isError, true, 'serial_flash 入口不再接受 stableId 选会话');
  assert.equal(legacySelector.payload.error.code, 'flash/invalid-plan');
});

/* ───────────────────────── 非阻断：serial_wait 边界与区间账本 ───────────────────────── */

class DirectTransport {
  constructor({ onOpen = null } = {}) {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.closeListener = null;
    this.errorListener = null;
    this.onOpen = onOpen;
  }
  async open() { this.opened = true; await this.onOpen?.(this); }
  async close() { this.closed = true; this.closeListener?.(); }
  onData(listener) { this.dataListener = listener; return () => { if (this.dataListener === listener) this.dataListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { if (this.closeListener === listener) this.closeListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { if (this.errorListener === listener) this.errorListener = null; }; }
  async write(data) { return { bytesWritten: data.length }; }
  async setSignals() {}
  emitData(data) { this.dataListener?.(data); }
  emitClose() { this.closeListener?.(); }
}

async function waitDirect(predicate, timeoutMs = 2000, label = 'condition') {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await wait(5);
  }
}

async function captureRejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected promise to reject');
}

test('R8-01 非阻断#6 serial_wait line：ambiguous/aborted/error 先于 afterCursor 扫描拒绝；gaps 使用区间账本', async () => {
  // 1) ambiguous：即使 afterCursor 超大（正常会 validation-failed），也必须先报 device/ambiguous。
  const ambiguousSession = new SerialSession({
    id: 'r8-ambiguous',
    path: 'COM31',
    baudRate: 115200,
    transport: new DirectTransport(),
    resolvePort: async () => ({ ambiguous: true, matches: [{ path: 'COM31' }, { path: 'COM32' }] }),
  });
  const ambiguousOpenError = await captureRejection(ambiguousSession.open());
  assert.equal(ambiguousOpenError.code, 'device/ambiguous');
  const ambiguousWait = await captureRejection(ambiguousSession.waitForLine({ contains: 'X', afterCursor: 99999, timeoutMs: 50 }));
  assert.equal(ambiguousWait.code, 'device/ambiguous', 'ambiguous 先于 afterCursor 窗口校验');
  assert.equal(ambiguousSession.getState(), 'ambiguous');
  await ambiguousSession.close();

  // 2) signal.aborted：先于 afterCursor 校验报 session/aborted。
  const abortTransport = new DirectTransport();
  const abortSession = new SerialSession({ id: 'r8-abort', path: 'COM33', baudRate: 115200, transport: abortTransport });
  await abortSession.open();
  const aborted = await captureRejection(abortSession.waitForLine({
    contains: 'X', afterCursor: 99999, timeoutMs: 50, signal: AbortSignal.abort(),
  }));
  assert.equal(aborted.code, 'session/aborted');
  await abortSession.close();

  // 3) 持久 error 状态：先于 afterCursor 校验报会话错误，并带 session-error 状态详情。
  const errorTransport = new DirectTransport({
    onOpen: async () => { throw Object.assign(new Error('access denied'), { code: 'port/access-denied' }); },
  });
  const errorSession = new SerialSession({ id: 'r8-error', path: 'COM34', baudRate: 115200, transport: errorTransport });
  const openError = await captureRejection(errorSession.open());
  assert.equal(openError.code, 'port/access-denied');
  assert.equal(errorSession.getState(), 'error');
  const errorWait = await captureRejection(errorSession.waitForLine({ contains: 'X', afterCursor: 99999, timeoutMs: 50 }));
  assert.equal(errorWait.code, 'port/access-denied');
  assert.equal(errorWait.details?.status, 'session-error');
  assert.equal(errorWait.details?.state, 'error');
  await errorSession.close();

  // 4) gaps 区间账本：只统计 (afterCursor, firstSeq) 区间丢/归档去向，不把历史累计值冒充区间值。
  const gapTransport = new DirectTransport();
  const gapSession = new SerialSession({
    id: 'r8-gaps', path: 'COM35', baudRate: 115200, transport: gapTransport, maxLines: 2,
  });
  await gapSession.open();
  gapTransport.emitData('L1\r\nL2\r\nL3\r\nL4\r\nL5\r\n');
  await waitDirect(() => gapSession.getStats().totalLines >= 5 && gapSession.getStats().currentBufferLines <= 2, 2000, '5 lines buffered');
  const pending = gapSession.waitForLine({ contains: 'L8', afterCursor: 3, timeoutMs: 2000 });
  await wait(20);
  gapTransport.emitData('L6\r\nL7\r\nL8\r\n');
  const hit = await pending;
  assert.equal(hit.status, 'line');
  assert.equal(hit.line.text, 'L8');
  const gap = hit.gaps.find((entry) => entry.reason === 'dropped-lines');
  assert.ok(gap, `缺少 dropped-lines 区间缺口: ${JSON.stringify(hit.gaps)}`);
  assert.equal(gap.fromCursor, 4);
  assert.equal(gap.toCursor, 6);
  assert.equal(gap.count, 3);
  assert.equal(gap.archivedLines + gap.lostLines, gap.count, '区间账本 archived+lost 恒等于区间行数');
  assert.equal(gap.lostLines, 3, '无归档写入器时区间 3 行全部计入真丢（不是历史累计值）');
  assert.equal(gap.archivedLines, 0);
  await gapSession.close();
});

test('R9-01 非阻断#2 目录枚举缺口只由下一次成功扫描闭合；dropped-lines 时间线 gap 记录区间值', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r9-01-'));
  const catalog = createCatalog([pnp('A', 'COM7'), pnp('D', 'COM8')]);
  const stack = await createStack(t, { dir, catalog });
  await cleanupDir(t, dir);
  const a = await stack.openSession({ portPath: 'COM7', stableId: 'A' });
  await emitBootAndWait(stack, 'A', 'I (1) boot: RX ready\r\n');

  // 1) 目录扫描失败 → presence 巡检记录 catalog-gap-start（open gap）。
  catalog.fail = true;
  await waitUntil(async () => {
    const report = await stack.report(PROJECT, { stableId: 'A' });
    return report.gaps.some((gap) => gap.reason === 'catalog-scan-failed' && gap.open === true);
  }, 5000, 'open catalog gap');
  // 任意日志行到达不得提前闭合 catalog gap。
  stack.latestTransport().emitData('I (2) boot: boot while scan failing\r\n');
  await wait(80);
  const reportWhileOpen = await stack.report(PROJECT, { stableId: 'A' });
  assert.equal(reportWhileOpen.gaps.some((gap) => gap.reason === 'catalog-scan-failed' && gap.open === true), true,
    '普通日志行不得提前闭合 catalog gap');
  assert.equal((await stack.timelineEvents('A')).some((event) => event.kind === 'gap' && event.reason === 'catalog-scan-failed'), false,
    'gap 事件只能在成功扫描闭合时写入时间线');
  // 下一次成功扫描 → 闭合为持久化 gap 事件。
  catalog.fail = false;
  await waitUntil(async () => (await stack.timelineEvents('A')).some((event) => event.kind === 'gap' && event.reason === 'catalog-scan-failed'), 5000, 'closed catalog gap');
  const reportClosed = await stack.report(PROJECT, { stableId: 'A' });
  const catalogGap = reportClosed.gaps.find((gap) => gap.reason === 'catalog-scan-failed');
  assert.ok(catalogGap && catalogGap.open === false, '成功扫描后 catalog gap 闭合');
  assert.equal(catalogGap.until >= catalogGap.at, true);

  // 2) dropped-lines 时间线 gap：区间字段与累计字段分开，区间值来自每会话基线差。
  const projectToken = stack.tokenFor(PROJECT);
  const openedD = await stack.callRpc('serial.open', {
    path: 'COM8', stableId: 'D', baudRate: 115200, maxLines: 2, projectKey: PROJECT,
  }, projectToken);
  assert.equal(openedD.ok, true, JSON.stringify(openedD));
  const dId = openedD.value?.session?.id ?? openedD.session?.id;
  const d = stack.session(dId);
  await waitUntil(() => d.getState() === 'connected', 3000, 'D connected');
  stack.latestTransport().emitData('M1\r\nM2\r\nM3\r\nM4\r\nM5\r\n');
  const gapEvent = await waitUntil(async () => {
    const events = await stack.timelineEvents('D');
    return events.find((event) => event.kind === 'gap' && event.reason === 'dropped-lines') ?? null;
  }, 3000, 'dropped-lines gap event');
  assert.equal(gapEvent.validity, 'unverified');
  assert.equal(gapEvent.details?.count, 3);
  assert.equal(gapEvent.details?.archivedLines, 3, '区间已归档行数为 3（本次挤出 3 行均已归档）');
  assert.equal(gapEvent.details?.lostLines, 0, '区间真丢 0');
  assert.equal(gapEvent.details?.cumulativeArchivedLines, 3);
  assert.equal(gapEvent.details?.cumulativeLostLines, 0);
  assert.equal(gapEvent.details.archivedLines + gapEvent.details.lostLines, gapEvent.details.count);
});

/* ───────────────────────── 非阻断：启动证据正则 + 报告截断标志 ───────────────────────── */

test('R10-01 非阻断#7 启动证据判据收紧：普通应用日志提及 boot:/ESP-IDF/rst 不算启动证据；报告带 evidenceRefs/flashes 截断标志', async () => {
  // 1) 启动证据正则：正向。
  const positives = [
    'I (1) boot: RX ready',
    'ESP-ROM:esp32s3-20210327',
    'rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)',
    'I (10) bootloader: custom loader line',
    'boot: starting app partition',
    'RX ready',
    'ESP-IDF v5.1.2-dirty',
  ];
  for (const text of positives) {
    assert.equal(isBootEvidenceLine({ text }), true, `应识别为启动证据: ${text}`);
  }
  // 反向：普通 ESP 应用日志（tag 非 boot/bootloader）正文提到 boot:/ESP-IDF/rst 也不得误判。
  const negatives = [
    'I (10) app: boot: starting app task',
    'W (5) app: boot: starting app task',
    'I (100) app: ESP-IDF v5.1 booted',
    'I (100) app: ESP-IDF ready',
    'app: boot: starting app task',
    'I (100) app: rst:0x1 reset reason logged',
    'I (5) wifi: ESP-ROM:x',
    'hello world',
    'the boot: entry point is here',
  ];
  for (const text of negatives) {
    assert.equal(isBootEvidenceLine({ text }), false, `不得误判为启动证据: ${text}`);
  }
  assert.equal(isBootEvidenceLine({ text: 'I (1) boot: RX ready', kind: 'tx' }), false, 'TX 行不算');
  assert.equal(isBootEvidenceLine({ text: 'I (1) boot: RX ready', source: 'agent' }), false, '工作流行不算');

  // 2) 报告截断标志：evidenceRefs > 512、flashes > 200 时显式置位并分别截断。
  const baseAt = Date.parse('2027-01-01T00:00:00.000Z');
  const events = Array.from({ length: 500 }, (_, index) => ({
    seq: index + 1,
    at: iso(baseAt + index * 1000),
    kind: 'boot',
    sessionId: 'sess-1',
    port: 'COM7',
    bootEpoch: 1,
    evidenceRefs: [
      {
        kind: 'log',
        archiveId: 'arc_test_rework',
        channelId: 'sess-1:serial',
        sessionId: 'sess-1',
        source: 'serial',
        lineCursor: index * 2 + 1,
        offsetBytes: index * 40,
        length: 20,
        sha256: 'a'.repeat(64),
        at: baseAt + index * 1000,
      },
      {
        kind: 'log',
        archiveId: 'arc_test_rework',
        channelId: 'sess-1:serial',
        sessionId: 'sess-1',
        source: 'serial',
        lineCursor: index * 2 + 2,
        offsetBytes: index * 40 + 20,
        length: 20,
        sha256: 'b'.repeat(64),
        at: baseAt + index * 1000,
      },
    ],
    validity: 'observed',
  }));
  const flashRecords = Array.from({ length: 201 }, (_, index) => ({
    flashId: `flash-${index}`,
    projectKey: 'p',
    deviceKey: { projectKey: 'p', deviceId: 'A' },
    sessionId: 'sess-1',
    outcome: 'succeeded',
    verification: 'passed',
    executed: true,
    firmware: { format: 'bin', imageSha256: 'a'.repeat(64) },
    evidenceRefs: [],
    finishedAt: iso(baseAt + index),
  }));
  const timeline = {
    appendBestEffort: async () => null,
    flush: async () => {},
    newestSeq: async () => 513,
    listDevices: async () => [{ projectKey: 'p', deviceId: 'A', updatedAt: baseAt }],
    query: async () => ({
      events,
      newestSeq: 513,
      earliestSeq: 1,
      expiredThroughSeq: null,
      expiredCount: 0,
      expired: false,
      truncated: false,
      known: true,
      bootEpoch: 1,
    }),
  };
  const flashStore = { list: async () => ({ records: flashRecords, total: 201, truncated: false }) };
  const evidence = new DeviceEvidenceService({ timeline, flashRecords: flashStore, now: () => baseAt + 1_000_000 });
  const report = await evidence.report({ projectKey: 'p', deviceIds: ['A'] });
  assert.equal(report.evidenceRefs.length, 512, 'evidenceRefs 上限 512');
  assert.equal(report.evidenceRefsTruncated, true);
  assert.equal(report.flashes.length, 200, 'flashes 上限 200');
  assert.equal(report.flashesTruncated, true);
});
