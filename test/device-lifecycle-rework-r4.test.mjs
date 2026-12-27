/**
 * 设备生命周期阶段一返工第 4 轮回归测试。
 *
 * 把专家第三轮复审（cd6611d）留下的三条影响人与 Agent 的主流程固化为仓库内
 * 回归：全部走 `createHostServices` 生产目录（真实 `SerialPort.list` 替身 + 真实
 * 会话）与真实入口（MCP HTTP、/rpc），只在边界替换串口枚举、串口传输与子进程。
 * 不接真机、不真实烧录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { SerialPort } from 'serialport';

import { resolveScope } from '../host/project-scope.js';
import { createHostServices } from '../app/services.mjs';
import { installFlashGrantFixture } from './flash-grant-fixture.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import * as protocol from '../host/protocol.js';
import * as face from '../host/mcp-face.js';

const PROJECT = 'C:/fake/project';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const ROOT_TOKEN = Buffer.alloc(32, 7).toString('base64url');

const pnpRow = (stableId = 'A', path = 'COM7') => ({ path, pnpId: stableId });
const serialRow = (serialNumber = 'A', path = 'COM7') => ({ path, serialNumber });

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.sent = [];
    this.closeListener = null;
  }

  async open() { this.opened = true; }
  async close() {
    this.closed = true;
    this.closeListener?.();
  }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  onError() { return () => {}; }
  onData() { return () => {}; }
  async write(data) { this.sent.push(String(data)); }
  async setSignals() {}
  emitClose() { this.closeListener?.(); }
}

function installSerialPortList(t, initial = []) {
  const original = SerialPort.list;
  const holder = {
    ports: initial,
    scans: [],
    error: null,
    impl: async () => {
      holder.scans.push(Date.now());
      if (holder.error !== null) throw holder.error;
      return holder.ports;
    },
  };
  SerialPort.list = (...args) => holder.impl(...args);
  t.after(() => { SerialPort.list = original; });
  return holder;
}

function installSpawnStub(t) {
  const original = cp.spawn;
  const holder = {
    calls: [],
    onCommand: null,
    reset() { holder.calls = []; holder.onCommand = null; },
  };
  cp.spawn = (_command, args = []) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() {},
    });
    const list = [...args];
    const action = list.find((value) => ['chip_id', 'erase_flash', 'write_flash'].includes(value)) ?? null;
    const portIndex = list.indexOf('--port');
    holder.calls.push({ action, port: portIndex >= 0 ? list[portIndex + 1] : null, args: list });
    queueMicrotask(() => {
      let outcome = {};
      try {
        outcome = holder.onCommand?.(action, list) ?? {};
      } finally {
        const stdout = typeof outcome.stdout === 'string' && outcome.stdout !== ''
          ? outcome.stdout
          : (action === 'chip_id' ? 'Chip is ESP32-S3\nFlash size: 4MB\n' : '');
        if (stdout !== '') child.stdout.emit('data', stdout);
        if (typeof outcome.stderr === 'string' && outcome.stderr !== '') child.stderr.emit('data', outcome.stderr);
        child.emit('close', outcome.exitCode === undefined ? 0 : outcome.exitCode);
      }
    });
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    cp.spawn = original;
    syncBuiltinESMExports();
  });
  return holder;
}

async function createHarness(t, { initialPorts = [] } = {}) {
  const ports = installSerialPortList(t, initialPorts);
  const spawn = installSpawnStub(t);
  const transports = [];
  const dir = await mkdtemp(path.join(tmpdir(), 'r4-lifecycle-'));
  const firmwarePath = path.join(dir, 'fake.bin');
  await writeFile(firmwarePath, Buffer.alloc(8));
  const root = createHostServices({
    dataDir: path.join(dir, 'data'),
    logsDir: path.join(dir, 'logs'),
    env: {},
    warn: () => {},
    transportFactory: () => {
      const transport = new FakeTransport();
      transports.push(transport);
      return transport;
    },
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const url = `http://127.0.0.1:${port}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(granted.token)}`;
  const rpcUrl = `http://127.0.0.1:${port}${protocol.ENDPOINTS.RPC}`;
  t.after(async () => {
    await host.close();
    await root.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const grantFixture = installFlashGrantFixture(root, { projectKey: PROJECT });
  const call = async (name, params = {}) => {
    const prepared = name === 'serial_flash' ? grantFixture.prepareFlashParams(params, PROJECT) : params;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { project: PROJECT, ...prepared } },
      }),
    });
    const body = await response.json();
    return grantFixture.recordSession(JSON.parse(body.result.content[0].text), PROJECT);
  };
  const callRpc = async (action, params = {}, token = ROOT_TOKEN) => {
    const prepared = action === 'serial.flash' ? grantFixture.prepareFlashParams(params, PROJECT) : params;
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [protocol.TOKEN_HEADER]: token },
      body: JSON.stringify({ action, params: prepared, client: { kind: 'shell', pid: 42 } }),
    });
    return grantFixture.recordSession(await response.json(), PROJECT);
  };
  return { root, ports, spawn, transports, call, callRpc, firmwarePath };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await wait(5);
  }
}

async function waitState(session, state, timeoutMs = 3000) {
  await waitFor(() => session.getState() === state, timeoutMs);
}

/* 读写与烧录：命令结束复位。 */

test('R4 读写与烧录：命令结束设备复位（erase/write 退出码 0）保留已执行结果并报告会话恢复', async (t) => {
  const h = await createHarness(t, { initialPorts: [] });
  h.ports.ports = [pnpRow('A', 'COM7')];
  const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = opened.session.id;
  const session = h.root.sessions.getSession(id, { scope: SCOPE });
  await waitState(session, 'connected');

  const runs = [
    { action: 'erase', from: 'COM7', to: 'COM9', command: 'erase_flash', stdout: 'Erasing flash\n' },
    { action: 'flash', from: 'COM9', to: 'COM10', command: 'write_flash', stdout: 'Wrote firmware\n' },
  ];
  for (const run of runs) {
    h.ports.ports = [pnpRow('A', run.from)];
    assert.equal(session.getState(), 'connected');
    assert.equal(session.getInfo().path, run.from);
    const transportBefore = h.transports.at(-1);
    h.spawn.reset();
    h.spawn.onCommand = (action) => {
      if (action !== run.command) return {};
      // 命令正常退出 0，但设备在结束时复位离线，随后同一身份在另一个端口回来。
      h.ports.ports = [];
      setTimeout(() => { h.ports.ports = [pnpRow('A', run.to)]; }, 120);
      return { stdout: run.stdout };
    };
    const result = await h.call('serial_flash', {
      devSessionId: id,
      action: run.action,
      expectedChip: 'esp32-s3',
      waitForDeviceMs: 3000,
      ...run.action === 'flash' ? { firmwarePath: h.firmwarePath, offset: '0x10000' } : {},
    });
    assert.equal(result.ok, true, `${run.action}: ${JSON.stringify(result)}`);
    assert.equal(result.executed, true, `${run.action}: 已执行`);
    assert.equal(result.exitCode, 0, `${run.action}: 保留退出码`);
    assert.match(result.stdout, new RegExp(run.stdout.trim().split(' ')[0]), `${run.action}: 保留输出`);
    assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', run.command]);
    assert.equal(result.sessionRecovery.recovered, true, `${run.action}: 会话恢复`, JSON.stringify(result.sessionRecovery));
    assert.equal(result.sessionRecovery.pending, false);
    assert.equal(result.sessionRecovery.state, 'connected');
    assert.equal(result.sessionRecovery.path, run.to);
    assert.equal(result.sessionRecovery.reason, 'auto-recovered');
    assert.equal(session.getState(), 'connected');
    assert.equal(session.getInfo().id, id, `${run.action}: 复位后保留会话 id`);
    assert.equal(session.getInfo().path, run.to, `${run.action}: 复位后跟随新端口`);
    assert.equal(transportBefore.sent.length, 0);
    assert.equal(transportBefore.closed, true, `${run.action}: 旧传输已释放`);
  }
});

test('R4 读写与烧录：执行后枚举失败保留已执行结果，执行前枚举失败仍为未执行 device/unverified', async (t) => {
  const h = await createHarness(t, { initialPorts: [pnpRow('A', 'COM7')] });
  const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = opened.session.id;
  const session = h.root.sessions.getSession(id, { scope: SCOPE });
  await waitState(session, 'connected');

  // ① 已经调用过 erase_flash 且退出 0，之后目录枚举失败：不能改成「未执行 / 已中止」。
  h.spawn.reset();
  h.spawn.onCommand = (action) => {
    if (action === 'erase_flash') {
      h.ports.error = new Error('enum failed');
      return { stdout: 'Erase complete\n' };
    }
    return {};
  };
  const erased = await h.call('serial_flash', {
    devSessionId: id, action: 'erase', expectedChip: 'esp32-s3',
  });
  assert.equal(erased.ok, true, JSON.stringify(erased));
  assert.equal(erased.error, undefined, '不得把已执行说成中止/未执行');
  assert.equal(erased.executed, true);
  assert.equal(erased.exitCode, 0);
  assert.match(erased.stdout, /Erase complete/);
  assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', 'erase_flash']);
  assert.equal(erased.sessionRecovery.recovered, false);
  assert.equal(erased.sessionRecovery.pending, true);
  assert.equal(erased.sessionRecovery.state, 'waiting-device');
  assert.equal(erased.sessionRecovery.reason, 'catalog-scan-failed');
  assert.equal(session.getState(), 'waiting-device');

  // 目录恢复后同一身份唯一，会话自动重连；无需重跑命令。
  h.ports.error = null;
  h.ports.ports = [pnpRow('A', 'COM9')];
  await session.waitForOnline({ timeoutMs: 3000 });
  assert.equal(session.getState(), 'connected');
  assert.equal(session.getInfo().path, 'COM9');

  // ② 执行前检查阶段枚举失败：进程只跑了 chip_id，结果明确 executed:false + device/unverified。
  h.spawn.reset();
  h.spawn.onCommand = (action) => {
    if (action === 'chip_id') h.ports.error = new Error('enum failed');
    return {};
  };
  const blocked = await h.call('serial_flash', {
    devSessionId: id, action: 'erase', expectedChip: 'esp32-s3',
  });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.error.code, 'device/unverified');
  assert.equal(blocked.error.details?.reason, 'catalog-scan-failed');
  assert.equal(blocked.executed, false, '执行前拒绝必须明确未执行');
  assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id']);
  assert.equal(session.getState(), 'waiting-device');
});

test('R4 读写与烧录：工具非零退出保留 executed/exitCode 与恢复信息，不自动重试', async (t) => {
  const h = await createHarness(t, { initialPorts: [pnpRow('A', 'COM7')] });
  const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = opened.session.id;
  const session = h.root.sessions.getSession(id, { scope: SCOPE });
  await waitState(session, 'connected');
  h.spawn.reset();
  h.spawn.onCommand = (action) => {
    if (action !== 'erase_flash') return {};
    return {
      exitCode: 1,
      stderr: 'A fatal error occurred: Failed to connect to ESP32: Device disconnected',
    };
  };
  const result = await h.call('serial_flash', {
    devSessionId: id, action: 'erase', expectedChip: 'esp32-s3',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'flash/device-lost');
  assert.equal(result.executed, true);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /Device disconnected/);
  assert.equal(result.sessionRecovery.recovered, false);
  assert.equal(result.sessionRecovery.pending, true);
  assert.equal(result.sessionRecovery.state, 'waiting-device');
  assert.equal(result.sessionRecovery.reason, 'device-lost');
  assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', 'erase_flash'],
    '已执行过的擦除不得自动重试');
  await wait(60);
  assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', 'erase_flash'],
    '结果不确定时不得自动重发擦写命令');
});

/* 复用/读写与烧录：原始 PnP 身份贯通。 */

test('R4 复用/读写与烧录：真实 PnP 仅按 stableId 打开/离线迁移/等待/烧录统一大写身份，序列号保留大小写', async (t) => {
  const rawPnp = 'USB\\VID_303A&PID_1001\\a1b2c3';
  const canonical = rawPnp.toUpperCase();
  const board = (portPath) => ({
    path: portPath, pnpId: rawPnp, serialNumber: 'a1b2c3', vendorId: '303A', productId: '1001',
  });
  const h = await createHarness(t, { initialPorts: [board('COM7')] });

  // ① Rune 路径经 /rpc 打开（大写 PnP），Agent 在同项目用等价小写 PnP 再开必须复用同一会话；
  //    serial_wait 以显式 devSessionId 等待同一身份，烧录也不再误报 ambiguous。
  const rpcOpen = await h.callRpc('serial.open', {
    path: 'COM7', kind: 'native', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none',
    stableId: canonical, projectKey: PROJECT, name: 'test',
  });
  assert.equal(rpcOpen.ok, true, JSON.stringify(rpcOpen));
  const firstId = rpcOpen.value.session.id;
  const first = h.root.sessions.getSession(firstId, { scope: SCOPE });
  await waitState(first, 'connected');
  assert.equal(first.getInfo().stableId, canonical);
  const same = await h.call('serial_open', { stableId: rawPnp.toLowerCase(), baudRate: 115200 });
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.session.id, firstId, '等价小写 PnP 必须复用同一会话');
  const waited = await h.call('serial_wait', { devSessionId: firstId, event: 'online', timeoutMs: 1000 });
  assert.equal(waited.ok, true, JSON.stringify(waited));
  const writeRpc = await h.callRpc('serial.write', { devSessionId: firstId, encoding: 'utf8', data: 'abc' });
  assert.equal(writeRpc.ok, true, JSON.stringify(writeRpc));
  assert.equal(h.transports.at(-1).sent.at(-1), 'abc');
  h.spawn.reset();
  const erased = await h.call('serial_flash', { devSessionId: firstId, action: 'erase', expectedChip: 'esp32-s3' });
  assert.equal(erased.ok, true, JSON.stringify(erased));
  assert.equal(erased.executed, true);
  assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', 'erase_flash']);
  assert.equal(h.spawn.calls[0].port, 'COM7');
  assert.equal(first.getState(), 'connected');
  assert.equal((await h.call('serial_close', { devSessionId: firstId })).ok, true);

  // ② 仅给小写 PnP stableId（不给端口）在线打开：统一绑成目录规范大写身份。
  h.ports.ports = [board('COM7')];
  const byId = await h.call('serial_open', { stableId: rawPnp, baudRate: 115200 });
  assert.equal(byId.ok, true, JSON.stringify(byId));
  const byIdSession = h.root.sessions.getSession(byId.session.id, { scope: SCOPE });
  await waitState(byIdSession, 'connected');
  assert.equal(byIdSession.getInfo().stableId, canonical);
  assert.equal(byIdSession.getInfo().path, 'COM7');
  const byIdSame = await h.call('serial_open', { port: 'COM7', stableId: canonical, baudRate: 115200 });
  assert.equal(byIdSame.ok, true, JSON.stringify(byIdSame));
  assert.equal(byIdSame.session.id, byId.session.id, '大写 PnP+端口必须复用同一会话');
  h.spawn.reset();
  const erasedById = await h.call('serial_flash', { devSessionId: byId.session.id, action: 'erase', expectedChip: 'esp32-s3' });
  assert.equal(erasedById.ok, true, JSON.stringify(erasedById));
  assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', 'erase_flash']);
  assert.equal((await h.call('serial_close', { devSessionId: byId.session.id })).ok, true);

  // ③ 离线创建（端口 COM7 暂不在目录）后设备在 COM9 上线：等待成功并按同一大写身份烧录。
  h.ports.ports = [];
  const offline = await h.call('serial_open', { port: 'COM7', stableId: rawPnp, baudRate: 115200 });
  assert.equal(offline.ok, true, JSON.stringify(offline));
  assert.equal(offline.session.presence, 'offline');
  const offlineId = offline.session.id;
  const offlineSession = h.root.sessions.getSession(offlineId, { scope: SCOPE });
  assert.equal(offlineSession.getState(), 'waiting-device');
  h.ports.ports = [board('COM9')];
  const onlineWait = await h.call('serial_wait', { devSessionId: offlineId, event: 'online', timeoutMs: 3000 });
  assert.equal(onlineWait.ok, true, JSON.stringify(onlineWait));
  assert.equal(offlineSession.getState(), 'connected');
  assert.equal(offlineSession.getInfo().path, 'COM9');
  assert.equal(offlineSession.getInfo().stableId, canonical);
  h.spawn.reset();
  const erasedOffline = await h.call('serial_flash', { devSessionId: offlineId, action: 'erase', expectedChip: 'esp32-s3' });
  assert.equal(erasedOffline.ok, true, JSON.stringify(erasedOffline));
  assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', 'erase_flash']);
  for (const entry of h.spawn.calls) assert.equal(entry.port, 'COM9');
  assert.equal((await h.call('serial_close', { devSessionId: offlineId })).ok, true);

  // ④ 序列号来源保持大小写敏感：AbC 与 abc 不是同一身份，不匹配等待也不复用。
  h.ports.ports = [serialRow('AbC', 'COM7')];
  const serialOpen = await h.call('serial_open', { port: 'COM7', stableId: 'AbC', baudRate: 115200 });
  assert.equal(serialOpen.ok, true, JSON.stringify(serialOpen));
  const serialId = serialOpen.session.id;
  const serialSession = h.root.sessions.getSession(serialId, { scope: SCOPE });
  await waitState(serialSession, 'connected');
  assert.equal(serialSession.getInfo().stableId, 'AbC');
  const wrongWait = await h.call('serial_wait', { stableId: 'abc', event: 'online', timeoutMs: 100 });
  assert.equal(wrongWait.ok, false, JSON.stringify(wrongWait));
  assert.equal(wrongWait.error.code, 'tool/invalid-arguments', 'stableId 不能选会话，等待必须显式 devSessionId');
  const wrongOpen = await h.call('serial_open', { port: 'COM7', stableId: 'abc', baudRate: 115200 });
  assert.equal(wrongOpen.ok, false, JSON.stringify(wrongOpen));
  assert.equal(wrongOpen.error.code, 'device/ambiguous');
  assert.notEqual(wrongOpen.session?.id, serialId);
  assert.equal((await h.call('serial_close', { devSessionId: serialId })).ok, true);
});

/* 复用/读写与烧录：已连接后目录冲突/换机。 */

test('R4 复用/读写与烧录：已连接后目录冲突/换机撤销旧连接，同身份迁移 COM8 后写入新端口', async (t) => {
  const h = await createHarness(t, { initialPorts: [] });
  const cases = [
    { name: 'samePort', after: [pnpRow('A', 'COM7'), pnpRow('B', 'COM7')] },
    { name: 'duplicate', after: [pnpRow('A', 'COM7'), pnpRow('A', 'COM8')] },
    { name: 'swapped', after: [pnpRow('B', 'COM7')] },
    { name: 'degrade', after: [{ path: 'COM7' }] },
  ];
  for (const item of cases) {
    h.spawn.reset();
    h.ports.ports = [pnpRow('A', 'COM7')];
    const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
    assert.equal(opened.ok, true, `${item.name}: ${JSON.stringify(opened)}`);
    const id = opened.session.id;
    const session = h.root.sessions.getSession(id, { scope: SCOPE });
    await waitState(session, 'connected');
    const transport = h.transports.at(-1);
    const scansBefore = h.ports.scans.length;
    h.ports.ports = item.after;
    // 沿用后台已有扫描：不要求每笔写都扫描，只要扫描发现后撤销可写状态。
    await waitState(session, 'ambiguous');
    assert.ok(h.ports.scans.length > scansBefore, `${item.name}: 应复用后台扫描`);
    assert.equal(session.getInfo().id, id);
    const write = await h.call('serial_write', { devSessionId: id, text: 'abc' });
    assert.equal(write.ok, false, `${item.name}: 冲突后普通写入必须拒绝`);
    assert.equal(write.error.code, 'device/ambiguous', item.name);
    assert.equal(transport.sent.length, 0, `${item.name}: 旧传输不得收到写入`);
    assert.equal(transport.closed, true, `${item.name}: 旧连接已撤销并关闭`);
    const reopened = await h.call('serial_open', { port: 'COM7', baudRate: 115200 });
    assert.equal(reopened.ok, false, `${item.name}: 目录冲突时重开不得返回旧 id`);
    if (item.name === 'samePort' || item.name === 'duplicate') {
      assert.equal(reopened.error.code, 'device/ambiguous', item.name);
    } else {
      assert.equal(reopened.error.code, 'session/already-active', item.name);
    }
    const closed = await h.call('serial_close', { devSessionId: id });
    assert.equal(closed.ok, true, `${item.name}: ${JSON.stringify(closed)}`);
  }

  // 同身份 A 从 COM7 迁到 COM8（旧口被 B 接替）：按既有规则迁移并写到新传输。
  h.ports.ports = [pnpRow('A', 'COM7')];
  const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = opened.session.id;
  const session = h.root.sessions.getSession(id, { scope: SCOPE });
  await waitState(session, 'connected');
  const oldTransport = h.transports.at(-1);
  const transportsBefore = h.transports.length;
  h.ports.ports = [pnpRow('B', 'COM7'), pnpRow('A', 'COM8')];
  await waitFor(() => session.getState() === 'connected' && session.getInfo().path === 'COM8');
  assert.equal(session.getInfo().id, id, '迁移保留会话 id');
  assert.ok(h.transports.length > transportsBefore, '迁移必须打开新端口传输');
  assert.equal(oldTransport.sent.length, 0, '旧端口传输不得收到写入');
  assert.equal(oldTransport.closed, true, '旧端口传输已释放');
  const write = await h.call('serial_write', { devSessionId: id, text: 'abc' });
  assert.equal(write.ok, true, JSON.stringify(write));
  assert.equal(write.bytesWritten, 3);
  const newTransport = h.transports.at(-1);
  assert.notEqual(newTransport, oldTransport);
  assert.equal(newTransport.sent.at(-1), 'abc', '写入进入确认后的新端口传输');
  assert.equal((await h.call('serial_close', { devSessionId: id })).ok, true);
});

/* 契约与文档。 */

test('R4 契约与文档：serial_flash 分离 executed/exitCode/sessionRecovery，不再提示无条件重试', () => {
  const flash = face.TOOLS.find((tool) => tool.name === 'serial_flash');
  assert.match(flash.description, /executed/);
  assert.match(flash.description, /exitCode/);
  assert.match(flash.description, /sessionRecovery/);
  assert.match(flash.description, /no auto-retry/);

  // 失败信封保留已执行证据（与真实 MCP 输出一致）。
  const failed = JSON.parse(face.mcpResult({
    ok: false,
    error: { code: 'flash/device-lost', message: 'lost' },
    executed: true,
    exitCode: 1,
    sessionRecovery: { state: 'waiting-device', path: 'COM9', recovered: false, pending: true, autoRecover: true, reason: 'device-lost' },
  }, 'serial_flash').content[0].text);
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'flash/device-lost');
  assert.equal(failed.executed, true);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.sessionRecovery.pending, true);

  const docsPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs/MCP-TOOLS.md');
  const docs = readFileSync(docsPath, 'utf8');
  const start = docs.indexOf('### serial_flash');
  const end = docs.indexOf('### serial_wait', start);
  const section = docs.slice(start, end);
  assert.match(section, /executed/);
  assert.match(section, /sessionRecovery/);
  assert.match(section, /pending/);
  assert.match(section, /不得自动重试/);
  assert.doesNotMatch(section, /可直接重试烧录/);
  assert.match(section, /executed:false/);

  // 危险动作示例必须显式携带 grantRef（与动作层必填授权一致，不提供缺授权的口头示例）。
  const dangerousExamples = [...docs.matchAll(/serial_flash\(\{[^\n]*\}\)/g)]
    .map((match) => match[0])
    .filter((line) => /"action":\s*"(?:flash|erase|reset)"/.test(line));
  assert.ok(dangerousExamples.length >= 4, '文档必须保留 flash/reset 示例');
  for (const line of dangerousExamples) {
    assert.match(line, /"grantRef":\s*"[^"]+"/, `危险动作示例缺少必填 grantRef：${line}`);
  }
});
