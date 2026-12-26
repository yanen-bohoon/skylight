/**
 * 设备生命周期阶段一返工第 2 轮回归测试。
 *
 * 把专家复审脚本（check/extra/prod/more）的场景固化到仓库内：关键路径走
 * `createHostServices` 的生产目录接线（真实 `SerialPort.list` 替身 + 真实会话），
 * 其余身份/异步/关闭场景走注入目录的真实服务。所有外部调用均为记录参数的替身，
 * 不接真机、不真实烧录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { SerialPort } from 'serialport';

import { SerialLogService } from '../host/serial-service.js';
import { createSerialFlashTool } from '../host/flash-tool.js';
import { GLOBAL_SCOPE as GLOBAL, resolveScope } from '../host/project-scope.js';
import { createHostServices } from '../app/services.mjs';
import { FLASH_PARAMETERS } from '../host/flash-parameters.js';
import * as face from '../host/mcp-face.js';
import { fileURLToPath } from 'node:url';

const PROJECT = 'C:/fake/project';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const BASE = {
  projectKey: PROJECT,
  scope: SCOPE,
  path: 'COM7',
  baudRate: 115200,
  reconnectDelaysMs: [10],
};

const row = (stableId = 'A', path = 'COM7') => ({ path, stableId, pnpId: stableId });

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.sent = [];
    this.closeListener = null;
    this.setSignalsGate = null;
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
  async setSignals() {
    if (this.setSignalsGate !== null) await this.setSignalsGate;
  }
  emitClose() { this.closeListener?.(); }
}

function makeTransportFactory(transports) {
  return () => {
    const transport = new FakeTransport();
    transports.push(transport);
    return transport;
  };
}

async function waitFor(predicate, timeoutMs = 1200) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await wait(2);
  }
}

/** 生产目录测试：替换 serialport 的枚举函数，测试结束恢复。 */
function installSerialPortList(t, initial = []) {
  const original = SerialPort.list;
  const holder = { ports: initial, scans: [], error: null, impl: null };
  holder.impl = async () => {
    holder.scans.push(Date.now());
    if (holder.error !== null) throw holder.error;
    return holder.ports;
  };
  SerialPort.list = (...args) => holder.impl(...args);
  t.after(() => { SerialPort.list = original; });
  return holder;
}

async function productionHost(t, transportFactory = undefined) {
  const dir = await mkdtemp(path.join(tmpdir(), 'r2-lifecycle-'));
  const root = createHostServices({
    dataDir: path.join(dir, 'data'),
    logsDir: path.join(dir, 'logs'),
    env: {},
    warn: () => {},
    ...(transportFactory === undefined ? {} : { transportFactory }),
  });
  t.after(async () => {
    await root.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return root;
}

function localService(t, portsRef, transports) {
  const service = new SerialLogService({
    catalog: { list: async () => portsRef.ports },
    discoveryScanIntervalMs: 0,
    transportFactory: makeTransportFactory(transports),
  });
  t.after(() => service.dispose());
  return service;
}

function flashToolFor(service, calls, { onRun = null, onResolve = null, readFile = null } = {}) {
  let resolves = 0;
  return createSerialFlashTool({
    service,
    processRunner: async (command, args) => {
      calls.push({ command, args: [...args] });
      if (onRun !== null) await onRun(command, args);
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\n', stderr: '' };
    },
    fileSystem: {
      async stat() { return { isFile: () => true, size: 8 }; },
      async readFile(filePath) {
        if (readFile !== null) await readFile(filePath);
        return Buffer.from('firmware');
      },
    },
    resolveEsptool: async () => {
      resolves += 1;
      if (onResolve !== null) return onResolve(resolves);
      return { command: 'stub', args: [] };
    },
    now: () => 1000,
  });
}

const probeOnly = (calls) => {
  assert.equal(calls.length, 1, `只允许 chip_id 探测，实际：${JSON.stringify(calls)}`);
  assert.ok(calls[0].args.includes('chip_id'));
  assert.ok(!calls.some((call) => call.args.includes('erase_flash') || call.args.includes('write_flash')));
};

/* P0-1：生产目录新鲜度。 */

test('R2 P0-1 生产目录：探测后枚举全部抛错时，旧缓存不得放行擦除', async (t) => {
  const ports = installSerialPortList(t, [row('A')]);
  const transports = [];
  const root = await productionHost(t, makeTransportFactory(transports));
  const session = await root.sessions.open(BASE);
  assert.equal(session.getState(), 'connected');
  const calls = [];
  const tool = flashToolFor(root.sessions, calls, {
    onRun: async (_command, args) => {
      if (args.includes('chip_id')) {
        ports.ports = [row('B')];
        ports.error = new Error('scan failed');
      }
    },
  });
  const result = await tool.execute({
    action: 'erase', sessionId: session.getInfo().id, expectedChip: 'esp32-s3',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  // 枚举异常与真实身份歧义分开：暂时无法验证身份报 device/unverified，
  // 会话落到 waiting-device（目录恢复后按唯一性判据自动重连），不是 ambiguous。
  assert.equal(result.error.code, 'device/unverified');
  probeOnly(calls);
  assert.equal(session.getState(), 'waiting-device', '不得停留在 flashing，也不得进入身份歧义');
  assert.ok(ports.scans.length >= 3, '执行前检查必须触发新的目录扫描');
  // 枚举恢复但目录上已是强身份 B：不得用旧缓存把 B 当成 A 自动连上。
  ports.error = null;
  await wait(320);
  assert.equal(session.getState(), 'waiting-device', '身份 A 不在目录里时不得连接到 B');
  assert.equal(transports.at(-1).sent.length, 0);
});

test('R2 P0-1 生产目录：检查点前已在飞的扫描（返回旧快照）不得当成新鲜结果', async (t) => {
  const ports = installSerialPortList(t, [row('A')]);
  const transports = [];
  const root = await productionHost(t, makeTransportFactory(transports));
  const session = await root.sessions.open(BASE);
  const calls = [];
  const tool = flashToolFor(root.sessions, calls, {
    onRun: async (_command, args) => {
      if (!args.includes('chip_id')) return;
      await wait(270); // 越过生产目录 250ms 节流窗口，让下一次 list 真正起一轮扫描
      const ready = Promise.withResolvers();
      let stale = true;
      ports.impl = async () => {
        ports.scans.push(Date.now());
        if (stale) {
          stale = false;
          const snapshot = ports.ports; // A 的旧快照
          ready.resolve();
          await wait(60);
          return snapshot;
        }
        return ports.ports; // 检查点之后的新扫描看到 B
      };
      void root.catalog.list();
      await ready.promise;
      ports.ports = [row('B')];
    },
  });
  const result = await tool.execute({
    action: 'erase', sessionId: session.getInfo().id, expectedChip: 'esp32-s3',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/ambiguous');
  probeOnly(calls);
  assert.equal(session.getState(), 'ambiguous');
});

/* P0-2：身份不确定/冲突时破坏性调用为零，且退出 flashing。 */

test('R2 P0-2 强身份换成强 B / 降级为纯路径 / 同身份多路径：只探测不擦写', async (t) => {
  const cases = [
    { name: 'swap', after: [row('B')], state: 'ambiguous' },
    { name: 'degrade', after: [row('COM7')], state: 'ambiguous' },
    { name: 'duplicate-identity', after: [row('A'), row('A', 'COM8')], state: 'ambiguous' },
  ];
  for (const item of cases) {
    const ref = { ports: [row('A')] };
    const transports = [];
    const service = localService(t, ref, transports);
    const session = await service.open(BASE);
    const id = session.getInfo().id;
    const calls = [];
    const tool = flashToolFor(service, calls, {
      onRun: async (_command, args) => {
        if (args.includes('chip_id')) ref.ports = item.after;
      },
    });
    const result = await tool.execute({
      action: 'erase', sessionId: id, expectedChip: 'esp32-s3',
    }, { scope: SCOPE });
    assert.equal(result.ok, false, item.name);
    assert.equal(result.error.code, 'device/ambiguous', item.name);
    probeOnly(calls);
    assert.equal(session.getState(), item.state, item.name);
    assert.notEqual(session.getState(), 'flashing', item.name);
    await service.dispose();
  }
});

test('R2 P0-2 弱身份（仅路径）在探测前拒绝，零进程调用', async (t) => {
  const ref = { ports: [row('COM7')] };
  const transports = [];
  const service = localService(t, ref, transports);
  const session = await service.open(BASE);
  const calls = [];
  const tool = flashToolFor(service, calls);
  const result = await tool.execute({
    action: 'erase', sessionId: session.getInfo().id, expectedChip: 'esp32-s3',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/ambiguous');
  assert.equal(calls.length, 0, '弱身份不得启动任何 esptool 进程');
  assert.notEqual(session.getState(), 'flashing');
  await service.dispose();
});

test('R2 P0-2 生产目录：同 COM7 出现 A/B 两个身份时保留冲突并阻断写', async (t) => {
  const ports = installSerialPortList(t, [row('A')]);
  const transports = [];
  const root = await productionHost(t, makeTransportFactory(transports));
  const session = await root.sessions.open(BASE);
  const calls = [];
  const tool = flashToolFor(root.sessions, calls, {
    onRun: async (_command, args) => {
      if (args.includes('write_flash') || args.includes('erase_flash')) return;
      ports.ports = [row('A'), row('B')];
    },
  });
  const result = await tool.execute({
    action: 'flash', sessionId: session.getInfo().id, firmwarePath: 'x.bin',
    offset: '0x10000', expectedChip: 'esp32-s3',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/ambiguous');
  assert.ok(calls.length === 1 && calls[0].args.includes('chip_id'), '只允许探测，不得 write_flash');
  assert.ok(!calls.some((call) => call.args.includes('write_flash')));
  assert.equal(session.getState(), 'ambiguous');
});

test('R2 P0-2 探测中目录为空 / 会话被关闭：只探测不擦写，退出 flashing 并可恢复', async (t) => {
  for (const mode of ['missing', 'close']) {
    const ref = { ports: [row('A')] };
    const transports = [];
    const service = localService(t, ref, transports);
    const session = await service.open(BASE);
    const id = session.getInfo().id;
    const calls = [];
    let disrupted = false;
    const tool = flashToolFor(service, calls, {
      onRun: async (_command, args) => {
        if (!args.includes('chip_id') || disrupted) return;
        disrupted = true;
        if (mode === 'close') await service.close(id, { scope: GLOBAL });
        else ref.ports = [];
      },
    });
    const result = await tool.execute({
      action: 'erase', sessionId: id, expectedChip: 'esp32-s3',
    }, { scope: SCOPE });
    assert.equal(result.ok, false, mode);
    assert.equal(result.error.code, 'device/ambiguous', mode);
    probeOnly(calls);
    assert.notEqual(session.getState(), 'flashing', mode);
    if (mode === 'missing') {
      assert.equal(session.getState(), 'waiting-device');
      ref.ports = [row('A')];
      await waitFor(() => session.getState() === 'connected');
      const retry = await tool.execute({
        action: 'erase', sessionId: id, expectedChip: 'esp32-s3',
      }, { scope: SCOPE });
      assert.equal(retry.ok, true, JSON.stringify(retry.error));
      assert.ok(calls.some((call) => call.args.includes('erase_flash')));
    } else {
      assert.equal(session.getState(), 'disconnected');
      assert.equal(transports[0].closed, true);
    }
    await service.dispose();
  }
});

/* P0-3：异步准备完成后的重核与代次契约。 */

test('R2 P0-3 工具解析期间换 B：解析完成后重核，零进程调用', async (t) => {
  const ref = { ports: [row('A')] };
  const transports = [];
  const service = localService(t, ref, transports);
  const session = await service.open(BASE);
  const calls = [];
  const tool = flashToolFor(service, calls, {
    onResolve: async (count) => {
      if (count === 2) {
        await wait(1);
        ref.ports = [row('B')];
      }
      return { command: 'stub', args: [] };
    },
  });
  const result = await tool.execute({
    action: 'erase', sessionId: session.getInfo().id, expectedChip: 'esp32-s3',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/ambiguous');
  assert.equal(calls.length, 0, '异步解析后才换设备，不得把 chip_id 发给 B');
  assert.equal(session.getState(), 'ambiguous');
});

test('R2 P0-3 读取固件期间同身份重连（generation 1→3）：不得写 flash', async (t) => {
  const ref = { ports: [row('A')] };
  const transports = [];
  const service = localService(t, ref, transports);
  const session = await service.open(BASE);
  const id = session.getInfo().id;
  const calls = [];
  const before = session.getGeneration();
  let after = before;
  const tool = flashToolFor(service, calls, {
    readFile: async () => {
      transports[0].emitClose();
      await wait(45);
      after = session.getGeneration();
    },
  });
  const result = await tool.execute({
    action: 'flash', sessionId: id, firmwarePath: 'x.bin', offset: '0x10000',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  assert.ok(after > before, `代次必须前进：${before} → ${after}`);
  assert.ok(after >= before + 2, '挂起与重连各推进代次，不能复用旧连接');
  assert.equal(result.error.code, 'device/ambiguous');
  assert.equal(calls.length, 0, '同身份重连后的新连接也不得承接旧烧录窗口');
  assert.equal(session.getState(), 'connected');
});

test('R2 P0-3 plan 读取固件期间关闭会话：plan 不得成功', async (t) => {
  const ref = { ports: [row('A')] };
  const transports = [];
  const service = localService(t, ref, transports);
  const session = await service.open(BASE);
  const id = session.getInfo().id;
  const calls = [];
  const tool = flashToolFor(service, calls, {
    readFile: async () => { await service.close(id, { scope: GLOBAL }); },
  });
  const result = await tool.execute({
    action: 'plan', sessionId: id, firmwarePath: 'x.bin', offset: '0x10000',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0);
  assert.equal(session.getState(), 'disconnected');
  assert.equal(service.getSession(id, { scope: GLOBAL }), null);
});

/* P0-4：可信作用域先验证再归一化。 */

test('R2 P0-4 缺省/坏 level/空 exec/跨项目直调全部拒绝，零进程调用', async (t) => {
  const ref = { ports: [row('A')] };
  const transports = [];
  const service = localService(t, ref, transports);
  const session = await service.open(BASE);
  const id = session.getInfo().id;
  const calls = [];
  const tool = flashToolFor(service, calls);
  const args = { action: 'flash', sessionId: id, firmwarePath: 'x.bin', offset: '0x10000' };
  const contexts = [
    [{}, 'session/scope-required'],
    [{ projectKey: PROJECT }, 'session/scope-required'],
    [{ scope: { level: 'bad' } }, 'session/scope-required'],
    [{ scope: { level: 'project' } }, 'session/scope-required'],
    [{ scope: { level: 'project', projectKey: '' } }, 'session/scope-required'],
    [{ scope: GLOBAL }, 'session/scope-required'],
    [{ scope: resolveScope({ level: 'project', projectKey: 'C:/other' }), projectKey: PROJECT }, 'session/not-found'],
  ];
  for (const [ctx, code] of contexts) {
    const result = await tool.execute(args, ctx);
    assert.equal(result.ok, false, JSON.stringify(ctx));
    assert.equal(result.error.code, code, JSON.stringify(ctx));
    assert.equal(calls.length, 0, JSON.stringify(ctx));
  }
});

/* P1：关闭/销毁每个等待点复核并收尾。 */

test('R2 P1 日志归档 openSession 阻塞时关闭：open 拒绝且不泄漏传输', async (t) => {
  const ref = { ports: [row('A')] };
  const transports = [];
  const service = localService(t, ref, transports);
  const gate = Promise.withResolvers();
  const ready = Promise.withResolvers();
  service.setLogArchive({
    async openSession({ sessionId }) {
      ready.resolve(sessionId);
      await gate.promise;
      return { appendLines() {}, stats() { return {}; } };
    },
    async closeSession() {},
  });
  const pending = service.open(BASE);
  const id = await ready.promise;
  assert.equal(await service.close(id, { scope: GLOBAL }), true);
  gate.resolve();
  await assert.rejects(pending, (error) => error.code === 'session/closed');
  assert.equal(service.getSession(id, { scope: GLOBAL }), null);
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 0);
  assert.equal(transports.length, 0, '关闭后的迟到 open 不得建立传输');
  await service.dispose();
});

test('R2 P1 首次目录枚举挂起时 dispose：返回后不得新开 connected 会话', async (t) => {
  const transports = [];
  const ready = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const service = new SerialLogService({
    catalog: { list: async () => { ready.resolve(); return gate.promise; } },
    discoveryScanIntervalMs: 0,
    transportFactory: makeTransportFactory(transports),
  });
  const pending = service.open(BASE);
  await ready.promise;
  await service.dispose();
  gate.resolve([]);
  await assert.rejects(pending, (error) => error.code === 'session/closed');
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 0);
  assert.equal(transports.length, 0);
  assert.equal(transports.some((transport) => transport.opened || !transport.closed), false);
});

test('R2 P1 重连 setSignals 中关闭：放行后 disconnected 且传输已关闭', async (t) => {
  const ref = { ports: [] };
  const transports = [];
  const service = new SerialLogService({
    catalog: { list: async () => ref.ports },
    discoveryScanIntervalMs: 0,
    transportFactory: () => {
      const transport = new FakeTransport();
      transport.setSignalsGate = new Promise((resolve) => { transport.releaseSignals = resolve; });
      transports.push(transport);
      return transport;
    },
  });
  const session = await service.open({ ...BASE, stableId: 'A' });
  const id = session.getInfo().id;
  assert.equal(session.getState(), 'waiting-device');
  ref.ports = [row('A', 'COM9')];
  await waitFor(() => transports.length === 1 && transports[0].opened);
  await wait(5); // 让 open 进入 setSignals 等待
  await service.close(id, { scope: GLOBAL });
  transports[0].releaseSignals();
  await wait(30);
  assert.equal(session.getState(), 'disconnected');
  assert.equal(transports[0].closed, true);
  assert.equal(service.getSession(id, { scope: GLOBAL }), null);
  await service.dispose();
});

/* P1：并发创建与离线身份。 */

test('R2 P1 COM7 / COM7+A / 仅 A 并发打开都复用同一会话', async (t) => {
  for (const extra of [{}, { stableId: 'A' }, { stableId: 'A', path: undefined }]) {
    const ref = { ports: [row('A')] };
    const transports = [];
    const service = localService(t, ref, transports);
    const [first, second] = await Promise.all([
      service.open(BASE),
      service.open({ ...BASE, ...extra }),
    ]);
    assert.equal(first.getInfo().id, second.getInfo().id, JSON.stringify(extra));
    assert.equal(service.listSessions({ scope: GLOBAL }).length, 1, JSON.stringify(extra));
    assert.equal(transports.length, 1, JSON.stringify(extra));
    await service.dispose();
  }
});

test('R2 P1 未列出的纯路径也装解析器：后续出现强 B 不得自动 connected', async (t) => {
  const ref = { ports: [] };
  const transports = [];
  const service = localService(t, ref, transports);
  const session = await service.open(BASE);
  const id = session.getInfo().id;
  assert.equal(session.getState(), 'waiting-device');
  await assert.rejects(service.write(id, 'first', { scope: SCOPE }), (error) => error.code === 'device/offline');

  ref.ports = [row('B')];
  await waitFor(() => session.getState() === 'ambiguous');
  assert.notEqual(session.getState(), 'connected');
  assert.equal(transports.length, 0, '强 B 不得接管无身份路径会话');
  assert.equal(transports.some((transport) => transport.sent.length > 0), false);
  await service.dispose();
});

test('R2 P1 显式强 A 离线创建后迁移 COM9，会话 id 不变', async (t) => {
  const ref = { ports: [] };
  const transports = [];
  const service = localService(t, ref, transports);
  const session = await service.open({ ...BASE, stableId: 'A' });
  const id = session.getInfo().id;
  assert.equal(session.getState(), 'waiting-device');
  ref.ports = [row('A', 'COM9')];
  await waitFor(() => session.getState() === 'connected');
  assert.equal(session.getInfo().id, id);
  assert.equal(session.getInfo().path, 'COM9');
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 1);
  assert.equal(transports.length, 1);
  await service.dispose();
});

test('R2 P1 同工具并发擦除：只进入一次执行器，另一次 flash/port-busy', async (t) => {
  const ref = { ports: [row('A')] };
  const transports = [];
  const service = localService(t, ref, transports);
  const session = await service.open(BASE);
  const id = session.getInfo().id;
  const gate = Promise.withResolvers();
  const ready = Promise.withResolvers();
  let runs = 0;
  const tool = createSerialFlashTool({
    service,
    processRunner: async () => {
      runs += 1;
      ready.resolve();
      await gate.promise;
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    resolveEsptool: async () => ({ command: 'stub', args: [] }),
  });
  const run = () => tool.execute({ action: 'erase', sessionId: id }, { scope: SCOPE });
  const first = run();
  await ready.promise;
  const second = run();
  await wait(10);
  assert.equal(runs, 1, '同一工具同时只允许一个烧录进程');
  gate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true, JSON.stringify(firstResult.error));
  assert.equal(secondResult.ok, false);
  assert.equal(secondResult.error.code, 'flash/port-busy');
  await service.dispose();
});

/* P2：生产目录 discover/异常回退/去重/节流。 */

test('R2 P2 生产目录：去重只折叠完全相同项，保留同路径冲突', async (t) => {
  const ports = installSerialPortList(t, [row('A'), row('A'), row('B')]);
  const root = await productionHost(t);
  const listed = await root.catalog.list();
  assert.equal(listed.length, 2, '完全相同的 A 折叠，冲突的 B 必须保留');
  assert.deepEqual(listed.map((port) => port.stableId).sort(), ['A', 'B']);

  // 冲突行交给真实 open：同端口多身份必须拒绝，不能任选其一。
  await assert.rejects(
    root.sessions.open(BASE),
    (error) => error.code === 'device/ambiguous',
  );
});

test('R2 P2 生产目录：list 错误回退空列表且不刷新缓存，discover/verify 错误阻断', async (t) => {
  const ports = installSerialPortList(t, [row('A')]);
  const root = await productionHost(t);
  const first = await root.catalog.list();
  assert.equal(first.length, 1);
  await wait(270);

  ports.error = new Error('scan failed');
  assert.deepEqual(await root.catalog.list(), [], '读口失败回退空列表');
  await assert.rejects(root.catalog.verify(), /scan failed/);
  await assert.rejects(root.catalog.discover(), /scan failed/);

  // 错误没有刷新 lastAt/lastPorts：恢复后下一次 discover 立刻拿到新结果 B。
  ports.error = null;
  ports.ports = [row('B')];
  const discovered = await root.catalog.discover();
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].stableId, 'B');
});

test('R2 P2 生产目录：两波各 25 个并发 list 只触发两次底层枚举', async (t) => {
  const ports = installSerialPortList(t, [row('A')]);
  const root = await productionHost(t);
  await Promise.all(Array.from({ length: 25 }, () => root.catalog.list()));
  assert.equal(ports.scans.length, 1, '第一波并发合并为一轮扫描');
  await wait(280);
  await Promise.all(Array.from({ length: 25 }, () => root.catalog.list()));
  assert.equal(ports.scans.length, 2, '第二波越过节流窗口后只再扫一轮');
});

test('R2 P2 生产目录：打开时枚举异常降级离线保留会话，恢复后自动重连', async (t) => {
  const ports = installSerialPortList(t, [row('A')]);
  ports.error = new Error('scan failed');
  const transports = [];
  const root = await productionHost(t, makeTransportFactory(transports));
  const session = await root.sessions.open({ ...BASE, stableId: 'A' });
  assert.equal(session.getState(), 'waiting-device');
  assert.equal(root.sessions.listSessions({ scope: GLOBAL }).length, 1);
  assert.equal(transports.length, 0);

  ports.error = null;
  await waitFor(() => session.getState() === 'connected');
  assert.equal(session.getInfo().path, 'COM7');
  assert.equal(transports.length, 1);
});


/* 契约与文档：sessionId 必填标记、MCP 描述和文档示例一致。 */

test('R2 契约与文档：serial_flash 显式目标（sessionId 或 stableId+portPath），示例不再缺目标', () => {
  assert.ok(FLASH_PARAMETERS.required.includes('action'));
  assert.equal(FLASH_PARAMETERS.required.includes('sessionId'), false, '第二阶段支持无会话时 stableId+portPath 离线预备');
  const flash = face.TOOLS.find((tool) => tool.name === 'serial_flash');
  assert.ok(flash.inputSchema.required.includes('action'));
  assert.match(flash.description, /sessionId or/);

  const docsPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs/MCP-TOOLS.md');
  const docs = readFileSync(docsPath, 'utf8');
  const start = docs.indexOf('### serial_flash');
  const end = docs.indexOf('### serial_wait', start);
  assert.ok(start >= 0 && end > start, '文档必须包含 serial_flash 小节');
  const section = docs.slice(start, end);
  assert.match(section, /\| `sessionId` \| string \| 否 \|/, '参数表必须标记 sessionId 可选（可用 stableId+portPath）');
  const examples = [...section.matchAll(/serial_flash\(\{[^\n]*\}\)/g)].map((match) => match[0]);
  assert.ok(examples.length >= 2, '文档应保留 serial_flash 示例');
  for (const example of examples) {
    assert.match(example, /"sessionId"\s*:/, `示例缺少 sessionId：${example}`);
  }
});
