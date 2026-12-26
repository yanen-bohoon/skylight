/**
 * 设备生命周期阶段一返工隔离测试（P0/P1/P2 逐项）。
 * 全部走测试替身与隔离 Host，不接真机、不开窗。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { createSerialFlashTool } from '../host/flash-tool.js';
import { GLOBAL_SCOPE as GLOBAL, resolveScope } from '../host/project-scope.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import * as face from '../host/mcp-face.js';
import * as protocol from '../host/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + 7) & 0xff)).toString('base64url');

const PROJECT_A = 'C:/work/lifecycle-a';
const PROJECT_B = 'C:/work/lifecycle-b';
const scopeOf = (projectKey) => resolveScope({ level: 'project', projectKey });

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.closeCalls = 0;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.writes = [];
    this.closeGate = null;
    this.setSignalsGate = null;
    this.pendingWrite = null;
  }

  async open() { this.opened = true; }
  async close() {
    this.closeCalls += 1;
    if (this.closeGate !== null) await this.closeGate;
    this.closed = true;
    this.closeListener?.();
  }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  async setSignals() {
    if (this.setSignalsGate !== null) await this.setSignalsGate;
  }
  write(data) {
    if (this.pendingWrite !== null) {
      const { promise, resolve, reject } = this.pendingWrite;
      this.pendingWrite = null;
      this.writes.push(data);
      return promise.then(() => { resolve?.(); return { bytesWritten: data.length }; }, reject);
    }
    this.writes.push(data);
    return Promise.resolve({ bytesWritten: data.length });
  }
  emitData(chunk) { this.dataListener?.(chunk); }
  emitError(error) { this.errorListener?.(error); }
  emitClose() { this.closeListener?.(); }
}

function createHarness({ ports = [], discoveryScanIntervalMs = 0, transportFactory = null } = {}) {
  const state = { ports };
  const transports = [];
  let catalogCalls = 0;
  const service = new SerialLogService({
    discoveryScanIntervalMs,
    catalog: {
      list: async () => { catalogCalls += 1; return state.ports; },
    },
    transportFactory: () => {
      const transport = transportFactory === null ? new FakeTransport() : transportFactory();
      transports.push(transport);
      return transport;
    },
  });
  return { service, transports, state, catalogCalls: () => catalogCalls };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function settle(ms = 25) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function flashToolFor(service, calls, { onRun = null } = {}) {
  return createSerialFlashTool({
    service,
    processRunner: async (command, args, options) => {
      calls.push({ command, args, options });
      if (onRun !== null) await onRun(command, args, options);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
  });
}

/* P0-1：可信作用域 + 显式 sessionId + 端口/身份一致，启动进程前拒绝一切冲突。 */
test('P0-1 烧录只认可信项目作用域与显式 sessionId，exec 顶层 projectKey 不能越权', async () => {
  const { service } = createHarness({
    ports: [
      { path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\A' },
      { path: 'COM2', stableId: 'USB\\VID_303A&PID_1001\\B' },
    ],
  });
  const a = await service.open({ path: 'COM1', baudRate: 115200, projectKey: PROJECT_A });
  const b = await service.open({ path: 'COM2', baudRate: 115200, projectKey: PROJECT_B });
  const idA = a.getInfo().id;
  const idB = b.getInfo().id;
  const calls = [];
  const tool = flashToolFor(service, calls);
  const scopeA = scopeOf(PROJECT_A);
  const scopeB = scopeOf(PROJECT_B);

  // 顶层 projectKey 伪造为 B：仍按令牌作用域 A 解析，烧到 A 的 COM1。
  const ok = await tool.execute({ action: 'erase', devSessionId: idA }, { scope: scopeA, projectKey: PROJECT_B });
  assert.equal(ok.ok, true, JSON.stringify(ok.error));
  assert.equal(ok.port, 'COM1');
  assert.equal(ok.sessionId, idA);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[calls[0].args.indexOf('--port') + 1], 'COM1');

  // 跨项目 id：在启动任何进程前拒绝。
  calls.length = 0;
  const cross = await tool.execute({ action: 'erase', devSessionId: idB }, { scope: scopeA });
  assert.equal(cross.ok, false);
  assert.equal(cross.error.code, 'session/not-found');
  assert.equal(calls.length, 0, '跨项目目标不得启动 esptool');

  // 缺显式 sessionId：禁止默认最新会话。
  const missing = await tool.execute({ action: 'erase' }, { scope: scopeA });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'flash/session-required');
  assert.equal(calls.length, 0);

  // 端口与显式会话不一致：启动前拒绝。
  const mismatch = await tool.execute({ action: 'erase', devSessionId: idA, portPath: 'COM2' }, { scope: scopeA });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'flash/port-mismatch');
  assert.equal(calls.length, 0);

  // 参数携带作用域字段：拒绝。
  const spoof = await tool.execute({ action: 'erase', devSessionId: idA, projectKey: PROJECT_B }, { scope: scopeA });
  assert.equal(spoof.ok, false);
  assert.equal(spoof.error.code, 'flash/invalid-plan');
  assert.equal(calls.length, 0);

  await service.dispose();
});

test('P0-1 全局/会话级作用域不能直接烧录', async () => {
  const { service } = createHarness({ ports: [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\A' }] });
  const a = await service.open({ path: 'COM1', baudRate: 115200, projectKey: PROJECT_A });
  const calls = [];
  const tool = flashToolFor(service, calls);
  const result = await tool.execute({ action: 'erase', devSessionId: a.getInfo().id }, { scope: GLOBAL });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/scope-required');
  assert.equal(calls.length, 0);
  await service.dispose();
});

/* P0-2：等待/挂起/每次外部调用前复核身份，换设备后绝不写/擦。 */
test('P0-2 等待期间设备迁移到 COM9：erase 跟随同一强身份，不碰其他端口', async () => {
  const { service, state } = createHarness({
    ports: [{ path: 'COM2', stableId: 'USB\\VID_303A&PID_1001\\B' }],
  });
  const a = await service.open({
    path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\A',
    baudRate: 115200, waitForDeviceMs: 0, reconnectDelaysMs: [10], projectKey: PROJECT_A,
  });
  const idA = a.getInfo().id;
  assert.equal(a.getState(), 'waiting-device');
  await service.open({ path: 'COM2', stableId: 'USB\\VID_303A&PID_1001\\B', baudRate: 115200, projectKey: PROJECT_B });
  const calls = [];
  const tool = flashToolFor(service, calls);

  const pending = tool.execute({ action: 'erase', devSessionId: idA, waitForDeviceMs: 1000 }, { scope: scopeOf(PROJECT_A) });
  await settle(25);
  state.ports = [
    { path: 'COM2', stableId: 'USB\\VID_303A&PID_1001\\B' },
    { path: 'COM9', stableId: 'USB\\VID_303A&PID_1001\\A' },
  ];
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.port, 'COM9');
  assert.equal(a.getInfo().path, 'COM9');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[calls[0].args.indexOf('--port') + 1], 'COM9');
  assert.ok(!calls[0].args.includes('COM2'), '绝不擦到同项目的另一台设备');
  await service.dispose();
});

test('P0-2 芯片探测后同一端口换成另一台设备：中止擦除，不再启动 esptool', async () => {
  const { service, state } = createHarness({
    ports: [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\A' }],
  });
  const a = await service.open({ path: 'COM1', baudRate: 115200, projectKey: PROJECT_A });
  const id = a.getInfo().id;
  const calls = [];
  let swapped = false;
  const tool = createSerialFlashTool({
    service,
    processRunner: async (command, args) => {
      calls.push({ command, args });
      if (args.includes('chip_id') && !swapped) {
        swapped = true;
        state.ports = [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\NEW' }];
        return { exitCode: 0, stdout: 'Chip is ESP32-S3\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
  });

  const result = await tool.execute({
    action: 'erase', devSessionId: id, expectedChip: 'esp32-s3',
  }, { scope: scopeOf(PROJECT_A) });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/ambiguous');
  assert.equal(calls.length, 1, '只跑了 chip_id 探测，换设备后不再执行 erase_flash');
  assert.ok(calls[0].args.includes('chip_id'));
  assert.ok(!calls.some((call) => call.args.includes('erase_flash')));
  await service.dispose();
});

test('P0-2 烧录窗口内同一路径出现新身份：identity() 立刻作废且不 resume', async () => {
  const { service, state, transports } = createHarness({
    ports: [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\A' }],
  });
  const a = await service.open({ path: 'COM1', baudRate: 115200, projectKey: PROJECT_A });
  const id = a.getInfo().id;
  const planned = { ...service.operationBindingOf(id, { scope: scopeOf(PROJECT_A) }), planDigest: 'plan-p0-2-identity' };
  let observed = 'not-called';
  const result = await service.withFlashSuspended('erase', async (flash) => {
    state.ports = [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\NEW' }];
    observed = await flash.identity();
    return { ok: true };
  }, { scope: scopeOf(PROJECT_A), sessionId: id, identity: a.getIdentity(), planned, currentPlanDigest: planned.planDigest });
  assert.equal(observed, null, '目录确认同路径换设备后窗口身份不再可信');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/ambiguous');
  assert.equal(a.getState(), 'ambiguous', '已关闭/替换的会话不得被恢复成 connected，退出挂起进入歧义等待人工处理');
  assert.equal(transports.length, 1, '没有为恢复再开新传输');
  await service.dispose();
});

/* P1-1：历史复用、弱身份与并发创建。 */
test('P1-1 纯路径身份不自动接管其他端口；同端口换设备不复用旧会话', async () => {
  const { service, state, catalogCalls } = createHarness({ ports: [{ path: 'COM1' }] });
  const first = await service.open({ path: 'COM1', baudRate: 115200, projectKey: PROJECT_A });
  const firstId = first.getInfo().id;

  state.ports = [{ path: 'COM2' }];
  const second = await service.open({ path: 'COM2', baudRate: 115200, projectKey: PROJECT_A });
  assert.notEqual(second.getInfo().id, firstId, '纯路径会话不按 lastPath 迁移接管 COM2');

  // COM1 换成带强身份的另一台设备：请求 COM1 必须重查目录且不复用旧会话。
  state.ports = [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\NEW' }];
  const before = catalogCalls();
  await assert.rejects(
    service.open({ path: 'COM1', baudRate: 115200, projectKey: PROJECT_A }),
    (error) => error.code === 'session/already-active' || error.code === 'device/ambiguous',
  );
  assert.ok(catalogCalls() > before, '复用判断必须基于新的一轮目录扫描');
  assert.equal(service.listSessions({ scope: GLOBAL }).filter((s) => s.path === 'COM1').length, 1);
  await service.dispose();
});

test('P1-1 无身份路径会话遇到新设备：不自动接管，进入 ambiguous', async () => {
  const { service, transports, state, catalogCalls } = createHarness({ ports: [{ path: 'COM99' }] });
  const session = await service.open({ path: 'COM99', baudRate: 115200, reconnectDelaysMs: [10], projectKey: PROJECT_A });
  assert.equal(session.getState(), 'connected');
  const before = catalogCalls();
  state.ports = [{ path: 'COM99', stableId: 'USB\\VID_303A&PID_1001\\NEW' }];
  transports[0].emitClose();
  await waitFor(() => session.getState() === 'ambiguous');
  assert.ok(catalogCalls() > before, '重连前必须重新扫描目录');
  assert.equal(transports.length, 1, '没有为替换设备建立新连接');
  await service.dispose();
});

test('P1-1 并发创建同一端口只产出一个会话', async () => {
  const { service, transports } = createHarness({
    ports: [{ path: 'COM9', stableId: 'USB\\VID_303A&PID_1001\\CONCURRENT' }],
  });
  const [a, b, c] = await Promise.all([
    service.open({ path: 'COM9', stableId: 'USB\\VID_303A&PID_1001\\CONCURRENT', baudRate: 115200, projectKey: PROJECT_A }),
    service.open({ path: 'COM9', stableId: 'USB\\VID_303A&PID_1001\\CONCURRENT', baudRate: 115200, projectKey: PROJECT_A }),
    service.open({ path: 'COM9', stableId: 'USB\\VID_303A&PID_1001\\CONCURRENT', baudRate: 115200, projectKey: PROJECT_A }),
  ]);
  assert.equal(a.getInfo().id, b.getInfo().id);
  assert.equal(b.getInfo().id, c.getInfo().id);
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 1);
  assert.equal(transports.length, 1);
  await service.dispose();
});

test('P1-1 正在关闭的会话不会被新 open 复用', async () => {
  const { service, transports } = createHarness({
    ports: [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\CLOSING' }],
  });
  const session = await service.open({
    path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\CLOSING', baudRate: 115200, projectKey: PROJECT_A,
  });
  const id = session.getInfo().id;
  let releaseClose;
  transports[0].closeGate = new Promise((resolve) => { releaseClose = resolve; });
  const closing = service.close(id, { scope: GLOBAL });
  await settle(5);
  const outcome = await service.open({
    path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\CLOSING', baudRate: 115200, projectKey: PROJECT_A,
  }).then((opened) => ({ opened }), (error) => ({ error }));
  if (outcome.opened !== undefined) {
    assert.notEqual(outcome.opened.getInfo().id, id, 'closing 会话不得被复用');
  } else {
    assert.ok(['session/already-active', 'device/ambiguous'].includes(outcome.error.code), outcome.error.code);
  }
  releaseClose();
  await closing;
  await service.dispose();
});

/* P1-2：关闭后不复活、不泄漏传输、无迟到事件。 */
test('P1-2 烧录窗口内关闭会话：不 resume、不泄漏传输', async () => {
  const { service, transports } = createHarness({
    ports: [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\CLOSE-IN-WINDOW' }],
  });
  const session = await service.open({ path: 'COM1', baudRate: 115200, projectKey: PROJECT_A });
  const id = session.getInfo().id;
  const planned = { ...service.operationBindingOf(id, { scope: scopeOf(PROJECT_A) }), planDigest: 'plan-p1-2-close' };
  const result = await service.withFlashSuspended('erase', async () => {
    await service.close(id, { scope: GLOBAL });
    return { ok: true };
  }, { scope: scopeOf(PROJECT_A), sessionId: id, identity: session.getIdentity(), planned, currentPlanDigest: planned.planDigest });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/ambiguous');
  assert.equal(session.getState(), 'disconnected');
  assert.equal(transports.length, 1, '窗口结束后没有重开传输');
  assert.equal(service.getSession(id, { scope: GLOBAL }), null);
  await service.dispose();
});

test('P1-2 setSignals 挂起时关闭会话：open 拒绝且没有迟到 connected 事件', async () => {
  let releaseSignals;
  const transport = new FakeTransport();
  transport.setSignalsGate = new Promise((resolve) => { releaseSignals = resolve; });
  const session = new SerialSession({ id: 'close-during-signals', path: 'COM1', baudRate: 115200, transport });
  const states = [];
  session.subscribe((frame) => { if (frame.type === 'state') states.push(frame.state); });
  const opening = session.open();
  await settle(5);
  await session.close();
  releaseSignals();
  await assert.rejects(opening, (error) => error.code === 'session/closed');
  assert.ok(!states.includes('connected'), `不得发出迟到 connected：${states.join(',')}`);
  assert.equal(session.getState(), 'disconnected');
  assert.equal(transport.closed, true);
});

test('P1-2 枚举/打开阶段关闭会话：open 拒绝且没有迟到 connected 事件', async () => {
  const transport = new FakeTransport();
  let releaseOpen;
  transport.open = () => new Promise((resolve) => { releaseOpen = resolve; });
  const session = new SerialSession({ id: 'close-during-open', path: 'COM1', baudRate: 115200, transport });
  const states = [];
  session.subscribe((frame) => { if (frame.type === 'state') states.push(frame.state); });
  const opening = session.open();
  await settle(5);
  const closing = session.close();
  releaseOpen();
  await assert.rejects(opening, (error) => error.code === 'session/closed');
  await closing;
  assert.ok(!states.includes('connected'), `不得发出迟到 connected：${states.join(',')}`);
  assert.equal(session.getState(), 'disconnected');
  assert.equal(transport.closed, true);
});

/* P1-3：离线写入不排队，旧连接积压写入不重放到新传输。 */
test('P1-3 离线写入立即拒绝；旧连接挂起写入不重放到新连接', async () => {
  const { service, transports, state } = createHarness({
    ports: [{ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\WRITE' }],
  });
  const session = await service.open({
    path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\WRITE', baudRate: 115200, reconnectDelaysMs: [10], projectKey: PROJECT_A,
  });
  const id = session.getInfo().id;
  assert.equal(session.getState(), 'connected');

  let rejectWrite;
  const pendingWrite = new Promise((resolve, reject) => { rejectWrite = reject; });
  transports[0].pendingWrite = { promise: pendingWrite, resolve: null, reject: null };
  const first = service.write(id, 'OLD\n', { scope: GLOBAL });
  await settle(5);
  assert.equal(transports[0].writes.length, 1, '第一笔写入已进入旧传输');
  assert.equal(transports[0].pendingWrite, null);

  // 设备掉线：会话进入等待；第二笔写入立即拒绝，不排在旧写入后面。
  transports[0].emitClose();
  await waitFor(() => session.getState() === 'waiting-device');
  const started = Date.now();
  await assert.rejects(
    service.write(id, 'SECOND\n', { scope: GLOBAL }),
    (error) => error.code === 'device/offline',
  );
  assert.ok(Date.now() - started < 100, '离线写入立即失败，不等待旧队列');

  // 设备在另一端口恢复，旧连接的挂起写入此时才结束。
  state.ports = [{ path: 'COM7', stableId: 'USB\\VID_303A&PID_1001\\WRITE' }];
  await waitFor(() => session.getState() === 'connected');
  assert.equal(transports.length, 2);
  rejectWrite(new Error('old transport gone'));
  await assert.rejects(first, (error) => error.code === 'device/offline' || error.code === 'session/write-failed');
  await settle(10);
  assert.equal(transports[1].writes.length, 0, '旧连接的积压写入不得重放到新传输');

  const ok = await service.write(id, 'NEW\n', { scope: GLOBAL });
  assert.equal(ok.bytesWritten, 4);
  assert.equal(transports[1].writes.length, 1);
  assert.equal(String(transports[1].writes[0]), 'NEW\n');
  await service.dispose();
});

/* P2：共享发现扫描合并、最小间隔、有界调用、dispose 后停止。 */
test('P2 共享发现扫描：并发合并、最小间隔有界、dispose 后停止', async () => {
  const interval = 60;
  const { service, state, catalogCalls } = createHarness({
    ports: [],
    discoveryScanIntervalMs: interval,
  });
  const openings = [
    service.open({ path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\D1', baudRate: 115200, waitForDeviceMs: 0, reconnectDelaysMs: [10], projectKey: PROJECT_A }),
    service.open({ path: 'COM2', stableId: 'USB\\VID_303A&PID_1001\\D2', baudRate: 115200, waitForDeviceMs: 0, reconnectDelaysMs: [10], projectKey: PROJECT_A }),
    service.open({ path: 'COM3', stableId: 'USB\\VID_303A&PID_1001\\D3', baudRate: 115200, waitForDeviceMs: 0, reconnectDelaysMs: [10], projectKey: PROJECT_A }),
  ];
  const openedAt = Date.now();
  await Promise.all(openings);
  assert.ok(Date.now() - openedAt >= 40, '后续 fresh 复核等待最小间隔，而不是各自立刻扫描');
  assert.equal(catalogCalls(), 2, '三个并发打开合并到同一轮首扫 + 同一轮 fresh 复核');

  // 三个离线会话每 10ms 重连，但 60ms 内不会放大目录枚举。
  await settle(25);
  assert.equal(catalogCalls(), 2, '最小间隔内不得再次扫描');

  await settle(55); // 总计约 150ms：最多再多一轮合并扫描
  assert.ok(catalogCalls() <= 3, `合并扫描调用次数有界，实际 ${catalogCalls()}`);

  await settle(140); // 总计约 290ms：约 4–5 轮
  const beforeDispose = catalogCalls();
  assert.ok(beforeDispose <= 6, `重连期间目录扫描次数有界，实际 ${beforeDispose}`);

  await service.dispose();
  await settle(120);
  assert.equal(catalogCalls(), beforeDispose, 'dispose 后不再触发目录扫描');
  assert.equal(state.ports.length, 0);
});


/* 真实 MCP 分派（/mcp HTTP → 动作分派器 → 烧录工具 → 持久会话）与 Rune 契约。 */
test('MCP 真分派：serial_flash 只按令牌项目解析显式 devSessionId，跨项目/缺 id 被拒', async (t) => {
  const { service } = createHarness({
    ports: [
      { path: 'COM1', stableId: 'USB\\VID_303A&PID_1001\\MCP-A' },
      { path: 'COM2', stableId: 'USB\\VID_303A&PID_1001\\MCP-B' },
    ],
  });
  const a = await service.open({ path: 'COM1', baudRate: 115200, projectKey: PROJECT_A });
  const b = await service.open({ path: 'COM2', baudRate: 115200, projectKey: PROJECT_B });
  const idA = a.getInfo().id;
  const idB = b.getInfo().id;
  const calls = [];
  const tool = flashToolFor(service, calls);
  const audits = [];
  const clients = new ClientRegistry({ rootToken: MCP_ROOT_TOKEN });
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT_A });
  const bindingA = service.operationBindingOf(idA, { scope: scopeOf(PROJECT_A) });
  const grants = [{
    id: 'g-rework-a', projectKey: PROJECT_A, deviceId: bindingA.targetDeviceId,
    actions: ['flash', 'erase', 'reset'], impact: ['all'], scope: 'device',
    expiresAt: Date.now() + 600_000,
  }];
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: {
      sessions: service,
      flash: tool,
      flashGrants: () => grants,
      audit: { recordBestEffort: async (row) => { audits.push(row); } },
    },
  });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  t.after(async () => {
    await host.close();
    await service.dispose();
  });
  const url = `http://127.0.0.1:${port}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(granted.token)}`;
  const callTool = async (name, args) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await response.json();
    return { body, payload: body.result === undefined ? null : JSON.parse(body.result.content[0].text) };
  };

  const ok = await callTool('serial_flash', { project: PROJECT_A, action: 'erase', devSessionId: idA, grantRef: 'g-rework-a' });
  assert.equal(ok.payload.ok, true, JSON.stringify(ok.payload));
  assert.equal(ok.payload.port, 'COM1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[calls[0].args.indexOf('--port') + 1], 'COM1');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].sessionId, idA, '审计绑定实际烧录的会话');
  assert.equal(audits[0].project, PROJECT_A);

  // 项目令牌 A 请求项目 B：授权点拒绝，不触碰会话/工具。
  const crossProject = await callTool('serial_flash', { project: PROJECT_B, action: 'erase', devSessionId: idA, grantRef: 'g-rework-a' });
  assert.equal(crossProject.body.result.isError, true);
  assert.equal(crossProject.payload.error.code, 'session/scope-required');
  assert.equal(calls.length, 1);

  // 显式 sessionId 指向另一个项目的会话：动作/工具层拒绝，不启动 esptool。
  // G4：授权前先按令牌作用域解析真实绑定；跨项目绑定不可见，按显式授权拒绝，零执行。
  const crossSession = await callTool('serial_flash', { project: PROJECT_A, action: 'erase', devSessionId: idB, grantRef: 'g-rework-a' });
  assert.equal(crossSession.body.result.isError, true);
  assert.equal(crossSession.payload.error.code, 'session/scope-required');
  assert.equal(crossSession.payload.error.details.reason, 'binding-unavailable');
  assert.equal(calls.length, 1);
  assert.equal(audits.length, 2, '失败且未绑定目标时审计记动作名，不冒充已绑定会话');
  assert.equal(audits[1].sessionId, 'serial.flash');

  // 缺显式目标：erase 的逐 action 参数契约要求 devSessionId，工具层直接拒绝，
  // 不接受 stableId+portPath 离线预备，也绝不隐式选择默认/最新会话。
  const missingId = await callTool('serial_flash', { project: PROJECT_A, action: 'erase' });
  assert.equal(missingId.body.result.isError, true);
  assert.equal(missingId.payload.error.code, 'tool/invalid-arguments');
  assert.match(missingId.payload.error.message, /devSessionId/);
  assert.equal(calls.length, 1);

  // 旧开关通过 MCP 输入：工具参数层明确拒绝。
  for (const legacy of ['autoReconnect', 'presencePolicy']) {
    const legacyCall = await callTool('serial_open', { project: PROJECT_A, port: 'COM1', baudRate: 115200, [legacy]: true });
    assert.equal(legacyCall.body.result.isError, true, `${legacy} 必须被拒绝`);
    assert.equal(legacyCall.payload.error.code, 'tool/invalid-arguments');
    assert.match(legacyCall.payload.error.message, new RegExp(`${legacy} is no longer supported`));
  }
});

test('Rune 契约：创建/详情/请求不再发送 presencePolicy/strict/intermittent/autoReconnect', {
  skip: !existsSync(path.join(ROOT, 'deliverables/rune-prototype/app/src/main.rs')) && 'Rune 源码只在 split/c-rune-ci 层提供',
}, () => {
  const read = (name) => readFileSync(path.join(ROOT, 'deliverables/rune-prototype/app/src', name), 'utf8');
  const files = ['display.rs', 'host_source.rs', 'main.rs', 'observe.rs', 'serial.rs'];
  const codeToken = /(?:presencePolicy|autoReconnect|intermittent|strict)\s*[:=]|"(?:presencePolicy|autoReconnect|intermittent|strict)"/;
  for (const name of files) {
    const source = read(name);
    const offenders = source.split('\n')
      .map((line, index) => ({ line, index: index + 1 }))
      .filter(({ line }) => !line.trim().startsWith('//') && codeToken.test(line));
    assert.deepEqual(offenders, [], `${name} 仍有旧开关代码：${offenders.map((o) => o.index).join(',')}`);
  }
  const display = read('display.rs');
  for (const field of ['path', 'kind', 'baudRate', 'dataBits', 'parity', 'stopBits', 'flow', 'stableId']) {
    assert.ok(display.includes(`"${field}"`), `Rune serial_open 请求必须带 ${field}`);
  }
  // MCP 参数校验同样拒绝旧开关。
  const openTool = face.TOOLS.find((tool) => tool.name === 'serial_open');
  for (const legacy of ['autoReconnect', 'presencePolicy']) {
    const problem = face.toolArgumentProblem(openTool, { project: PROJECT_A, port: 'COM1', [legacy]: true });
    assert.ok(problem !== null && problem !== undefined, `${legacy} 必须被 MCP 面拒绝`);
  }
  const schema = openTool.inputSchema;
  assert.equal(Object.hasOwn(schema.properties ?? {}, 'autoReconnect'), false);
  assert.equal(Object.hasOwn(schema.properties ?? {}, 'presencePolicy'), false);
});
