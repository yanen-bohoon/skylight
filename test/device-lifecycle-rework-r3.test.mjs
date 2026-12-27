/**
 * 设备生命周期阶段一返工第 3 轮回归测试。
 *
 * 把专家第三轮复审脚本（r49 的 mcpCase / mcpConflict / new / mcp / check）的场景
 * 固化为仓库内测试：全部走 `createHostServices` 生产目录（真实 `SerialPort.list`
 * 替身 + 真实会话）与真实 MCP HTTP 分派（ClientRegistry → 动作分派器 → 工具 →
 * 持久会话），只在边界替换串口枚举、串口传输与子进程。不接真机、不真实烧录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { SerialPort } from 'serialport';

import { createPortCatalog } from '../host/port-catalog.js';
import { GLOBAL_SCOPE as GLOBAL, resolveScope } from '../host/project-scope.js';
import { createHostServices } from '../app/services.mjs';
import { installFlashGrantFixture } from './flash-grant-fixture.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import * as protocol from '../host/protocol.js';

const PROJECT = 'C:/fake/project';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const BASE = {
  projectKey: PROJECT,
  scope: SCOPE,
  path: 'COM7',
  baudRate: 115200,
  reconnectDelaysMs: [10],
};

const pnpRow = (stableId = 'A', path = 'COM7') => ({ path, stableId, pnpId: stableId });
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
      try {
        holder.onCommand?.(action, list);
      } finally {
        child.stdout.emit('data', 'Chip is ESP32-S3\nFlash size: 4MB\n');
        child.emit('close', 0);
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

async function createMcpHarness(t, { initialPorts = [] } = {}) {
  const ports = installSerialPortList(t, initialPorts);
  const spawn = installSpawnStub(t);
  const transports = [];
  const dir = await mkdtemp(path.join(tmpdir(), 'r3-lifecycle-'));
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
  const clients = new ClientRegistry({ rootToken: Buffer.alloc(32, 7).toString('base64url') });
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const url = `http://127.0.0.1:${port}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(granted.token)}`;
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
  return { root, ports, spawn, transports, call, firmwarePath, dir };
}

async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await wait(5);
  }
}

async function waitState(session, state, timeoutMs = 1500) {
  await waitFor(() => session.getState() === state, timeoutMs);
}

const probeOnly = (calls) => {
  assert.equal(calls.length, 1, `只允许 chip_id 探测，实际：${JSON.stringify(calls)}`);
  assert.equal(calls[0].action, 'chip_id');
};

/* P0：同端口 A/a（序列号）两种顺序都必须保留冲突，不擦写、不写入。 */

test('R3 P0 生产目录+MCP：序列号 A/a 同端口两种顺序都拒绝擦除且零写入', async (t) => {
  const h = await createMcpHarness(t);
  for (const order of [['A', 'a'], ['a', 'A']]) {
    h.spawn.reset();
    h.ports.ports = [];
    const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const id = opened.session.id;
    const session = h.root.sessions.getSession(id, { scope: SCOPE });
    assert.equal(session.getState(), 'waiting-device');

    h.ports.ports = [serialRow('A', 'COM9')];
    await session.waitForOnline({ timeoutMs: 2000 });
    assert.equal(session.getState(), 'connected');
    assert.equal(session.getInfo().path, 'COM9');
    const transportCount = h.transports.length;

    h.spawn.onCommand = (action) => {
      if (action === 'chip_id') h.ports.ports = order.map((value) => serialRow(value, 'COM9'));
    };
    const erased = await h.call('serial_flash', {
      devSessionId: id, action: 'erase', expectedChip: 'esp32-s3',
    });
    assert.equal(erased.ok, false, JSON.stringify(order));
    assert.equal(erased.error.code, 'device/ambiguous', JSON.stringify(order));
    probeOnly(h.spawn.calls);
    assert.equal(session.getState(), 'ambiguous', JSON.stringify(order));
    assert.equal(h.transports.length, transportCount, '冲突不得创建新传输');
    assert.equal(h.transports.at(-1).sent.length, 0, '冲突期间不得写入');

    const write = await h.call('serial_write', { devSessionId: id, text: 'abc' });
    assert.equal(write.ok, false, JSON.stringify(order));
    assert.equal(write.error.code, 'device/ambiguous');
    assert.equal(h.transports.at(-1).sent.length, 0);

    const closed = await h.call('serial_close', { devSessionId: id });
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }
});

/* P0：PnP 大小写（不区分大小写）冲突——同端口两种顺序与跨端口都阻断。 */

test('R3 P0 生产目录+MCP：PnP 大小写冲突两种顺序与跨端口均不接管、不擦写', async (t) => {
  const h = await createMcpHarness(t, { initialPorts: [pnpRow('A', 'COM7')] });
  const cases = [
    { name: 'same-port-Aa', after: [pnpRow('A', 'COM7'), pnpRow('a', 'COM7')] },
    { name: 'same-port-aA', after: [pnpRow('a', 'COM7'), pnpRow('A', 'COM7')] },
    { name: 'cross-port', after: [pnpRow('A', 'COM7'), pnpRow('a', 'COM8')] },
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
    const transportCount = h.transports.length;

    h.spawn.onCommand = (action) => {
      if (action === 'chip_id') h.ports.ports = item.after;
    };
    const erased = await h.call('serial_flash', {
      devSessionId: id, action: 'erase', expectedChip: 'esp32-s3',
    });
    assert.equal(erased.ok, false, item.name);
    assert.equal(erased.error.code, 'device/ambiguous', item.name);
    probeOnly(h.spawn.calls);
    assert.equal(session.getState(), 'ambiguous', item.name);
    assert.equal(h.transports.length, transportCount, `${item.name}: 冲突不得创建新传输`);
    assert.equal(transport.sent.length, 0, `${item.name}: 不得写入`);

    const closed = await h.call('serial_close', { devSessionId: id });
    assert.equal(closed.ok, true, item.name);
  }
});

/* P0：逐字段完全相同的重复枚举项折叠，正例迁移/写入/擦写/烧录正常。 */

test('R3 P0 生产目录+MCP：完全相同重复项折叠，迁移后写入、擦除与写入固件正常', async (t) => {
  const h = await createMcpHarness(t, { initialPorts: [] });
  for (const source of ['serialNumber', 'pnpId']) {
    const duplicateRows = (value, port) => source === 'serialNumber'
      ? [serialRow(value, port), serialRow(value, port)]
      : [pnpRow(value, port), pnpRow(value, port)];
    h.spawn.reset();
    h.ports.ports = duplicateRows('A', 'COM7');
    const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
    assert.equal(opened.ok, true, `${source}: ${JSON.stringify(opened)}`);
    const id = opened.session.id;
    const session = h.root.sessions.getSession(id, { scope: SCOPE });
    await waitState(session, 'connected');
    assert.equal(session.getInfo().path, 'COM7');

    h.ports.ports = duplicateRows('A', 'COM9');
    h.transports.at(-1).emitClose();
    await waitState(session, 'connected');
    await waitFor(() => session.getInfo().path === 'COM9');
    assert.equal(session.getInfo().id, id, `${source}: 迁移保留 id`);

    const written = await h.call('serial_write', { devSessionId: id, text: 'abc' });
    assert.equal(written.ok, true, `${source}: ${JSON.stringify(written)}`);
    assert.equal(written.bytesWritten, 3);
    assert.equal(h.transports.at(-1).sent.at(-1), 'abc');

    h.spawn.reset();
    h.spawn.onCommand = (action) => {
      if (action === 'chip_id') h.ports.ports = duplicateRows('A', 'COM9');
    };
    const erased = await h.call('serial_flash', {
      devSessionId: id, action: 'erase', expectedChip: 'esp32-s3',
    });
    assert.equal(erased.ok, true, `${source}: ${JSON.stringify(erased)}`);
    assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', 'erase_flash']);
    for (const entry of h.spawn.calls) assert.equal(entry.port, 'COM9', `${source}: 命中 COM9`);
    await waitState(session, 'connected');

    if (source === 'serialNumber') {
      h.spawn.reset();
      h.spawn.onCommand = (action) => {
        if (action === 'chip_id') h.ports.ports = duplicateRows('A', 'COM9');
      };
      const flashed = await h.call('serial_flash', {
        devSessionId: id, action: 'flash', firmwarePath: h.firmwarePath, offset: '0x10000', expectedChip: 'esp32-s3',
      });
      assert.equal(flashed.ok, true, JSON.stringify(flashed));
      assert.deepEqual(h.spawn.calls.map((entry) => entry.action), ['chip_id', 'write_flash']);
      for (const entry of h.spawn.calls) assert.equal(entry.port, 'COM9');
      await waitState(session, 'connected');
    }
    assert.equal(session.getInfo().id, id);
    const closed = await h.call('serial_close', { devSessionId: id });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    h.ports.ports = [];
  }
});

/* P1：身份与端口双向唯一——打开、离线恢复、断线重连、写与烧录共用同一判据。 */

test('R3 P1 生产目录+MCP：强身份恢复/离线/重连遇同端口另一身份都拒绝写入与烧录', async (t) => {
  const h = await createMcpHarness(t, { initialPorts: [] });

  // ① 打开时登记 COM7+A（空目录离线），目录随后出现 COM9+A、COM9+B：
  //    原会话不得 connected，普通写与烧录均拒绝。
  {
    h.spawn.reset();
    h.ports.ports = [];
    const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const id = opened.session.id;
    const session = h.root.sessions.getSession(id, { scope: SCOPE });
    assert.equal(session.getState(), 'waiting-device');
    h.ports.ports = [pnpRow('A', 'COM9'), pnpRow('B', 'COM9')];
    await waitState(session, 'ambiguous');
    assert.equal(h.transports.length, 0, '冲突不得创建传输');
    const write = await h.call('serial_write', { devSessionId: id, text: 'abc' });
    assert.equal(write.ok, false);
    assert.equal(write.error.code, 'device/ambiguous');
    assert.equal(h.transports.some((transport) => transport.sent.length > 0), false);
    const flash = await h.call('serial_flash', { devSessionId: id, action: 'erase', expectedChip: 'esp32-s3' });
    assert.equal(flash.ok, false);
    assert.equal(flash.error.code, 'device/ambiguous');
    assert.equal(h.spawn.calls.length, 0, '歧义会话不得启动任何 esptool 进程');
    await h.call('serial_close', { devSessionId: id });
  }

  // ② 无线索纯路径打开同一 COM 端口存在 A+B：打开即拒绝。
  {
    h.spawn.reset();
    h.ports.ports = [pnpRow('A', 'COM7'), pnpRow('B', 'COM7')];
    const opened = await h.call('serial_open', { stableId: 'A', baudRate: 115200 });
    assert.equal(opened.ok, false, JSON.stringify(opened));
    assert.equal(opened.error.code, 'device/ambiguous');
    assert.equal(h.transports.length, 0);
    assert.equal(h.root.sessions.listSessions({ scope: GLOBAL }).length, 0);
  }

  // ③ 强 A 离线创建后目录出现同端口 A+B：恢复不得建传输。
  {
    h.spawn.reset();
    h.ports.ports = [];
    const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const id = opened.session.id;
    const session = h.root.sessions.getSession(id, { scope: SCOPE });
    assert.equal(session.getState(), 'waiting-device');
    h.ports.ports = [pnpRow('A', 'COM7'), pnpRow('B', 'COM7')];
    await waitState(session, 'ambiguous');
    assert.equal(h.transports.length, 0);
    const write = await h.call('serial_write', { devSessionId: id, text: 'abc' });
    assert.equal(write.ok, false);
    assert.equal(write.error.code, 'device/ambiguous');
    await h.call('serial_close', { devSessionId: id });
  }

  // ④ 已连接会话断线重连时同端口出现 A+B：不得新建传输，写被拒。
  {
    h.spawn.reset();
    h.ports.ports = [pnpRow('A', 'COM7')];
    const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const id = opened.session.id;
    const session = h.root.sessions.getSession(id, { scope: SCOPE });
    await waitState(session, 'connected');
    assert.equal(h.transports.length, 1);
    h.transports[0].emitClose();
    h.ports.ports = [pnpRow('A', 'COM7'), pnpRow('B', 'COM7')];
    await waitState(session, 'ambiguous');
    assert.equal(h.transports.length, 1, '冲突重连不得打开新传输');
    assert.equal(h.transports[0].sent.length, 0);
    const write = await h.call('serial_write', { devSessionId: id, text: 'abc' });
    assert.equal(write.ok, false);
    assert.equal(write.error.code, 'device/ambiguous');
    const closed = await h.call('serial_close', { devSessionId: id });
    assert.equal(closed.ok, true, JSON.stringify(closed));
  }
});

/* P2：失败扫描节流——尝试时间与成功缓存分开，严格 verify 不复用旧缓存。 */

test('R3 P2 port-catalog：失败尝试也受限，成功缓存与严格 verify 分开', async (t) => {
  let ports = [{ path: 'COM7', pnpId: 'A' }];
  let fail = false;
  let scans = 0;
  const catalog = createPortCatalog({
    minIntervalMs: 80,
    list: async () => {
      scans += 1;
      if (fail) throw new Error('scan failed');
      return ports;
    },
  });
  t.after(() => catalog.dispose());

  const first = await catalog.list();
  assert.equal(first.length, 1);
  assert.equal(scans, 1);
  // 成功缓存窗口内 list 复用缓存，不触发枚举。
  assert.equal((await catalog.list()).length, 1);
  assert.equal(scans, 1);

  await wait(90);
  fail = true;
  assert.deepEqual(await catalog.list(), [], '失败回退空列表且不刷新缓存');
  assert.equal(scans, 2);
  // 紧接着的 list/discover 在失败尝试的节流窗口内不得再扫。
  assert.deepEqual(await catalog.list(), []);
  assert.equal(scans, 2);
  fail = false;
  ports = [{ path: 'COM9', pnpId: 'B' }];
  const discoverStarted = Date.now();
  const discovered = await catalog.discover();
  assert.deepEqual(discovered.map((port) => port.path), ['COM9'], 'discover 不得返回旧 A 缓存');
  assert.ok(Date.now() - discoverStarted >= 50, '失败后的下一次 discover 必须等待节流窗口');
  assert.equal(scans, 3);

  // verify 不复用刚成功的缓存，立即执行调用之后的新扫描。
  ports = [{ path: 'COM9', pnpId: 'C' }];
  const verified = await catalog.verify();
  assert.deepEqual(verified.map((port) => port.path), ['COM9']);
  assert.equal(verified[0].pnpId, 'C');
  assert.equal(scans, 4);
});

test('R3 P2 生产目录：连续枚举失败时带 reconnectDelaysMs=[0] 的重连扫描受节流', async (t) => {
  const h = await createMcpHarness(t, { initialPorts: [] });
  h.ports.error = new Error('scan failed');
  const session = await h.root.sessions.open({ ...BASE, stableId: 'A', reconnectDelaysMs: [0] });
  assert.equal(session.getState(), 'waiting-device');
  await wait(320);
  const scans = [...h.ports.scans];
  assert.ok(scans.length >= 2 && scans.length <= 4, `枚举次数必须受节流限制，实际 ${scans.length}`);
  for (let index = 1; index < scans.length; index += 1) {
    assert.ok(scans[index] - scans[index - 1] >= 200,
      `相邻扫描间隔应受 250ms 节流约束：${scans.map((value) => value - scans[0]).join(',')}`);
  }
  // 目录恢复后自动重连到唯一身份。
  h.ports.error = null;
  h.ports.ports = [pnpRow('A', 'COM7')];
  await waitState(session, 'connected', 3000);
  await h.call('serial_close', { devSessionId: session.getInfo().id });
});

/* P2：暂时枚举失败（device/unverified）与真实歧义（ambiguous）区分及恢复入口。 */

test('R3 P2 生产目录+MCP：暂时枚举失败进入等待并自动恢复；真实歧义保持 ambiguous 且需显式关闭重开', async (t) => {
  const h = await createMcpHarness(t, { initialPorts: [pnpRow('A', 'COM7')] });
  const opened = await h.call('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = opened.session.id;
  const session = h.root.sessions.getSession(id, { scope: SCOPE });
  await waitState(session, 'connected');

  // ① 探测后目录持续抛错：立即中止（只有 chip_id），报 device/unverified，
  //    会话进入 waiting-device 而不是身份歧义；目录恢复且身份唯一后自动重连。
  h.spawn.reset();
  h.spawn.onCommand = (action) => {
    if (action === 'chip_id') h.ports.error = new Error('scan failed');
  };
  const failed = await h.call('serial_flash', {
    devSessionId: id, action: 'erase', expectedChip: 'esp32-s3',
  });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.equal(failed.error.code, 'device/unverified');
  assert.equal(failed.error.details?.reason, 'catalog-scan-failed');
  probeOnly(h.spawn.calls);
  assert.equal(session.getState(), 'waiting-device');

  h.spawn.onCommand = null;
  h.ports.error = null;
  h.ports.ports = [pnpRow('A', 'COM9')];
  await session.waitForOnline({ timeoutMs: 3000 });
  assert.equal(session.getState(), 'connected');
  assert.equal(session.getInfo().path, 'COM9');

  // ② 真实身份歧义：同端口出现 A+B，烧录中止于 chip_id，保持 ambiguous 不自动恢复。
  h.spawn.reset();
  h.spawn.onCommand = (action) => {
    if (action === 'chip_id') h.ports.ports = [pnpRow('A', 'COM9'), pnpRow('B', 'COM9')];
  };
  const conflicted = await h.call('serial_flash', {
    devSessionId: id, action: 'erase', expectedChip: 'esp32-s3',
  });
  assert.equal(conflicted.ok, false, JSON.stringify(conflicted));
  assert.equal(conflicted.error.code, 'device/ambiguous');
  probeOnly(h.spawn.calls);
  assert.equal(session.getState(), 'ambiguous');

  h.spawn.onCommand = null;
  h.ports.ports = [pnpRow('A', 'COM9')];
  await wait(350);
  assert.equal(session.getState(), 'ambiguous', '真实歧义不得自动恢复');
  assert.equal(await h.root.sessions.retry(id, { scope: SCOPE }), null, 'retry 只对 error 态有效');

  // ③ 人工恢复入口：排除冲突后 serial_close 再 serial_open 显式端口/身份。
  const closed = await h.call('serial_close', { devSessionId: id });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const reopened = await h.call('serial_open', { port: 'COM9', stableId: 'A', baudRate: 115200 });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.notEqual(reopened.session.id, id);
  const next = h.root.sessions.getSession(reopened.session.id, { scope: SCOPE });
  await waitState(next, 'connected');
  assert.equal(next.getInfo().path, 'COM9');
});
