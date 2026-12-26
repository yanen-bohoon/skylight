/**
 * 阶段一「五类场景 + 共享轻量设备发现」端到端矩阵（全部走测试替身 / 隔离 Host，不接真机）。
 *
 * 场景：
 *  1. 无上下文：尚无历史身份/项目上下文时，按路径或 stableId 建单一持久会话；
 *     身份不明或冲突时禁止自动接管或烧录。
 *  2. 常在线拔插：在线会话遭遇拔插（传输层断开）保留 ID 与日志，自动恢复。
 *  3. 间歇重连：设备缺席时离线可读写历史、发送立即报错、等待与烧录各自独立超时。
 *  4. 端口换设备：同一稳定身份迁移到新 COM，同一会话 ID 复用；不同身份占用同一端口报冲突。
 *  5. 关闭后不重连：主动 close 停止重连，即使设备随后再现也不回连。
 *
 * 另覆盖：有限有界设备上下线发现记录（按需查询，不持续高频扫描）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SerialLogService } from '../host/serial-service.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';
import { GLOBAL_SCOPE as GLOBAL } from '../host/project-scope.js';

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.writes = [];
  }

  async open() { this.opened = true; }
  async close() { this.closed = true; this.closeListener?.(); }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  async setSignals() {}
  async write(data) { this.writes.push(data); return { bytesWritten: data.length }; }
  emitData(chunk) { this.dataListener?.(chunk); }
  emitError(error) { this.errorListener?.(error); }
  emitClose() { this.closeListener?.(); }
}

function createHarness({ ports = [], now } = {}) {
  const state = { ports };
  const transports = [];
  let catalogCalls = 0;
  const service = new SerialLogService({
    now,
    catalog: {
      list: async () => { catalogCalls += 1; return state.ports; },
    },
    transportFactory: () => {
      const transport = new FakeTransport();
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
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

async function settle(ms = 30) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

test('场景 1 无上下文：无历史身份可按路径建会话；身份冲突时拒绝自动接管', async () => {
  const { service, state } = createHarness({
    ports: [{ path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\A' }],
  });
  const session = await service.open({
    path: 'COM18',
    baudRate: 115200,
    projectKey: 'test-project',
    waitForDeviceMs: 0,
    reconnectDelaysMs: [10],
  });
  assert.equal(session.getState(), 'connected');
  assert.equal(session.getInfo().stableId, 'USB\\VID_303A&PID_1001\\A');

  // 同一端口换成另一台设备（身份冲突）：禁止静默顶替原会话。
  state.ports = [{ path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\B' }];
  await assert.rejects(
    service.open({ path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\B', waitForDeviceMs: 0, projectKey: 'test-project' }),
    (error) => error.code === 'device/ambiguous',
  );
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 1, '冲突时没有创建第二个会话');
  await service.dispose();
});

test('场景 2 常在线拔插：掉线保留会话 ID 与日志并自动恢复', async () => {
  const { service, transports, state } = createHarness({
    ports: [{ path: 'COM7', stableId: 'USB\\VID_303A&PID_1001\\ONLINE' }],
  });
  const session = await service.open({
    path: 'COM7', stableId: 'USB\\VID_303A&PID_1001\\ONLINE',
    baudRate: 115200, reconnectDelaysMs: [10], projectKey: 'test-project',
  });
  const id = session.getInfo().id;
  transports[0].emitData(Buffer.from('boot line\n'));
  await waitFor(() => session.getSnapshot().lines.some(line => line.text === 'boot line'));

  transports[0].emitClose();
  await waitFor(() => session.getState() === 'waiting-device');
  assert.equal(session.getInfo().id, id, '掉线保留会话 ID');
  assert.equal(service.getSession(id, { scope: GLOBAL }), session);
  assert.ok(session.getSnapshot().lines.some(line => line.text === 'boot line'), '掉线保留日志');
  await assert.rejects(service.write(id, 'AT\n', { scope: GLOBAL }), error => error.code === 'device/offline');
  assert.equal(transports[0].writes.length, 0, '离线发送不缓存、不落传输层');

  // 设备重新上线：自动恢复同一会话，无需重新 open。
  await waitFor(() => session.getState() === 'connected');
  assert.equal(session.getInfo().id, id);
  assert.equal(transports.length, 2);
  assert.ok(session.getSnapshot().lines.some(line => line.text === 'boot line'));
  await service.dispose();
});

test('场景 3 间歇重连：离线读历史、立即写错、wait 与 flash 各自独立超时', async () => {
  const { service, transports } = createHarness({ ports: [] });
  const session = await service.open({
    path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\INTERMITTENT',
    baudRate: 115200, waitForDeviceMs: 0, reconnectDelaysMs: [1000], projectKey: 'test-project',
  });
  const id = session.getInfo().id;
  session.appendWorkflowEvent('retained while offline', 'event');

  const listed = service.listSessions({ scope: GLOBAL })[0];
  assert.equal(listed.state, 'open');
  assert.equal(listed.presence, 'offline');
  const snapshot = session.getSnapshot();
  assert.ok(snapshot.lines.some(line => line.text === 'retained while offline'), '离线可读历史');

  const started = Date.now();
  await assert.rejects(service.write(id, 'AT\n', { scope: GLOBAL }), error => error.code === 'device/offline');
  assert.ok(Date.now() - started < 200, '离线发送立即报错，不排队也不等待超时');
  assert.equal(transports.length, 0);

  // serial.wait 与 serial.flash 是两个彼此独立的有界超时，不共享计时器。
  const waitResult = await session.waitForPresence({ event: 'online', timeoutMs: 20 });
  assert.equal(waitResult.status, 'timeout');
  assert.equal(waitResult.timeout, true);
  assert.equal(waitResult.presence, 'offline');

  // 同一离线会话的烧录等待走独立超时（waitForDeviceMs），两者计时互不干扰。
  const flashTool = createSerialFlashTool({
    service: {
      findSerialSession: ({ sessionId } = {}) => (sessionId === id ? session : null),
      appendWorkflowEvent: () => {},
      withFlashSuspended: async (_label, work, { sessionId } = {}) => {
        if (sessionId !== id) throw Object.assign(new Error('session/not-found'), { code: 'session/not-found' });
        return work({
          output: () => {}, event: () => {}, markDeviceLost: () => {},
          identity: async () => session.getIdentity(),
        });
      },
    },
    processRunner: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    fileSystem: {
      async stat() { return { isFile: () => true, size: 1 }; },
      async readFile() { return Buffer.from([0xe9, 0x01, 0x02, 0x03]); },
    },
    resolveEsptool: () => 'esptool.py',
  });
  const flashResult = await flashTool.execute({
    action: 'flash', devSessionId: id, firmwarePath: 'C:\\firmware.bin', offset: '0x10000', waitForDeviceMs: 20,
  }, { scope: { level: 'project', projectKey: 'test-project' } });
  assert.equal(flashResult.ok, false);
  assert.equal(flashResult.error.code, 'device/timeout');
  assert.equal(transports.length, 0, '两次超时都没有打开任何串口');
  await service.dispose();
});

test('场景 4 端口换设备：同一稳定身份迁移到新 COM 复用同一会话', async () => {
  const { service, transports, state } = createHarness({
    ports: [{ path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\MIGRATE' }],
  });
  const session = await service.open({
    path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\MIGRATE',
    baudRate: 115200, reconnectDelaysMs: [10], projectKey: 'test-project',
  });
  const id = session.getInfo().id;
  session.appendWorkflowEvent('before migration', 'event');

  state.ports = [{ path: 'COM21', stableId: 'USB\\VID_303A&PID_1001\\MIGRATE' }];
  transports[0].emitClose();
  await waitFor(() => session.getState() === 'connected');
  assert.equal(session.getInfo().id, id, '端口迁移后复用原会话 ID');
  assert.equal(session.getInfo().path, 'COM21');
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 1);
  assert.ok(session.getSnapshot().lines.some(line => line.text === 'before migration'));
  await service.dispose();
});

test('场景 5 关闭后不重连：主动 close 停止所有恢复尝试', async () => {
  const { service, transports, state } = createHarness({ ports: [] });
  const session = await service.open({
    path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\CLOSED',
    baudRate: 115200, reconnectDelaysMs: [10], projectKey: 'test-project',
  });
  const id = session.getInfo().id;
  await service.close(id, { scope: GLOBAL });
  assert.equal(session.getState(), 'disconnected');
  assert.equal(service.getSession(id, { scope: GLOBAL }), null);

  state.ports = [{ path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\CLOSED' }];
  await settle(60);
  assert.equal(transports.length, 0, '关闭后设备再现也不自动回连');

  // 显式重新 open 才会建立新会话。
  const reopened = await service.open({
    path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\CLOSED', baudRate: 115200, projectKey: 'test-project',
  });
  assert.notEqual(reopened.getInfo().id, id);
  assert.equal(reopened.getState(), 'connected');
  await service.dispose();
});

test('共享轻量设备发现：有限有界记录上下线规律，按需查询而不持续扫描', async () => {
  let clock = 1000;
  const { service, state, catalogCalls } = createHarness({
    ports: [{ path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\LEDGER' }],
    now: () => clock,
  });

  assert.equal(service.getDiscoveryHistory('USB\\VID_303A&PID_1001\\LEDGER'), null, '未查询前不预扫描');


  // 按需触发一次目录查询：记录一次上线。
  clock += 100;
  await service.open({
    path: 'COM18', stableId: 'USB\\VID_303A&PID_1001\\LEDGER', baudRate: 115200, projectKey: 'test-project',
  });
  const first = service.getDiscoveryHistory('USB\\VID_303A&PID_1001\\LEDGER');
  assert.equal(first.appearances, 1);
  assert.equal(first.lastPath, 'COM18');

  // 离线 + 端口迁移：下一次按需查询结算出一次离线和一次新路径上线。
  clock += 100;
  state.ports = [];
  await waitFor(() => service.getDiscoveryHistory('USB\\VID_303A&PID_1001\\LEDGER')?.disappearances === 1, 1500);
  clock += 100;
  state.ports = [{ path: 'COM23', stableId: 'USB\\VID_303A&PID_1001\\LEDGER' }];
  await waitFor(() => service.getDiscoveryHistory('USB\\VID_303A&PID_1001\\LEDGER')?.appearances === 2, 1500);
  const ledger = service.getDiscoveryHistory('USB\\VID_303A&PID_1001\\LEDGER');
  assert.equal(ledger.disappearances, 1);
  assert.equal(ledger.appearances, 2);
  assert.equal(ledger.lastPath, 'COM23');
  assert.deepEqual(ledger.transitions.map(entry => entry.present), [true, false, true]);
  assert.equal(service.listDiscoveryHistory().length, 1);
  assert.equal(ledger.transitions.length <= 64, true, '记录条数有界');
  await service.dispose();
});
