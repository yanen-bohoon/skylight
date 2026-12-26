/**
 * G4 返工边界回归（针对独立评审 3 项阻断与非阻断观察，全部走生产 createHostServices +
 * 模拟驱动 + 真实动作分派器）：
 *
 * ① debug Operation 四轴：真实 halt 回 device/outcome-unknown（映射 state_unknown、
 *    error.executed=true）与 hang-halt 超时（timeout），operationOf 必须落
 *    outcome:'unknown'、phase:'unknown'、executed:true（非 null）、retryable:false，
 *    绝不记 failed，也不自动重跑（同 operationId 重放只返回同一结果）；
 * ② trace 源绑定串口自己的 Channel 身份与串口权威 generation：真实串口拔线后串口先推进
 *    代次再发 waiting-device，trace 必须置 sourceLost/stopReason:'source-lost'；重连后
 *    新代次行（NEW-GEN-LINE）绝不进入旧 trace；
 * ③ debug 登记进共享注册表后不被公开 sessions.close 误关：sessions.close 明确拒绝并
 *    引导 debug.session close，不返回 closed:true；专用 close 清理断点/trace 台账并
 *    摘除注册表，随后再次 open 不报 busy/session-limit；subscribe/subscribeChannel 与
 *    WS 流订阅 debug 都给出明确错误（session/validation-failed / close 1008），不抛 TypeError；
 * ④ 烧录授权源单一性：调试门关（默认）只读隔离 debug-grants.json / SKYLIGHT_DEBUG_GRANTS
 *    且不装 debug.approval；调试门开只读人类审批台账 debug-approvals.json（不混源回落环境变量，
 *    撤销立即失效），测试全程不额外打开调试门（仅在临时子环境用例里验证门开语义）。
 *
 * 不接真机、不烧录、不安装、不做窗口交互。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { resolveScope } from '../host/project-scope.js';
import { CHANNEL_STREAM_PATH, registerChannelStream } from '../host/stream.js';
import { ACTION_NAMES } from '../host/protocol.js';
import { actionHarness } from './action-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const ROOT_TOKEN = Buffer.alloc(32, 11).toString('base64url');
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:1C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const PROJECT = 'g4-rework-project';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });

const debugProbe = Object.freeze({
  probeRef: PROBE_REF,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC,
  serialNumber: MAC,
  mac: MAC,
  present: true,
  recognized: true,
});

const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(20);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const grantFor = (overrides = {}) => ({
  id: 'g-rework-main',
  projectKey: PROJECT,
  deviceId: DEVICE,
  actions: ['connect', 'open', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'],
  scope: 'device',
  expiresAt: T0 + 60_000,
  ...overrides,
});

class PushSerialTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
  }
  async open() { this.opened = true; this.closed = false; }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeListener?.();
  }
  async write() { return { bytesWritten: 1 }; }
  async setSignals() {}
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  deviceWrite(text) { this.dataListener?.(Buffer.from(text, 'utf8')); }
  deviceClose() { this.closeListener?.(); }
}

/**
 * 组合生产 createHostServices：同时挂串口假传输与 OpenOCD 假驱动；调试门仅在显式
 * debugGate: true 时开启（默认关，不擅自开调试门）。
 */
async function createReworkHost(t, { debugGate = true, openocdMode = 'normal', requestTimeoutMs = 1200, flashExecute = null } = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'g4-rework-'));
  tempDirs.push(workDir);
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const clock = { value: T0 };
  const portState = {
    rows: [{ path: 'COM9', pnpId: 'USB\\VID_303A&PID_1001\\REWORK1', serialNumber: 'REWORK1', stableId: 'USB\\VID_303A&PID_1001\\REWORK1' }],
  };
  const transports = [];
  const rawAdapters = new Set();
  const adapterState = { created: 0, requests: 0, haltCalls: 0 };

  const adapterFactory = (options) => {
    adapterState.created += 1;
    const raw = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: { ...process.env, FAKE_OPENOCD_MODE: openocdMode, FAKE_OPENOCD_MAC: MAC },
      expectedSerial: options.expectedSerial ?? null,
      adapterSerial: options.adapterSerial ?? null,
      requestTimeoutMs: options.requestTimeoutMs ?? requestTimeoutMs,
      startupTimeoutMs: 5000,
      connectTimeoutMs: 1500,
      connectionLogSettleMs: 100,
      closeGraceMs: 300,
      killWaitMs: 2000,
    });
    rawAdapters.add(raw);
    return {
      request: (request) => {
        adapterState.requests += 1;
        if (request?.method === 'halt') adapterState.haltCalls += 1;
        return raw.request(request);
      },
      close: () => raw.close(),
      stats: () => raw.stats(),
      output: () => raw.output(),
      diagnostics: () => raw.diagnostics(),
    };
  };

  const env = {
    SKYLIGHT_HOME: home,
    ...(debugGate ? { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_OPENOCD_PATH: process.execPath } : {}),
  };
  const root = createHostServices({
    env,
    dataDir: join(workDir, 'data'),
    logsDir: join(workDir, 'logs'),
    warn: () => {},
    now: () => clock.value,
    catalog: {
      list: async () => portState.rows.map((row) => ({ ...row })),
      discover: async () => portState.rows.map((row) => ({ ...row })),
      dispose() {},
    },
    transportFactory: () => {
      const transport = new PushSerialTransport();
      transports.push(transport);
      return transport;
    },
    debugAdapterFactory: adapterFactory,
    debugEnumerateProbes: async () => [debugProbe],
  });
  if (flashExecute !== null) root.flash.execute = flashExecute;

  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const harness = actionHarness({ services: root, clients, now: () => clock.value });
  const token = clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const cliToken = clients.register({ kind: 'cli', projectKey: PROJECT }).token;
  const callDebug = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey: PROJECT, ...params },
      client: { kind: 'mcp', pid: 71 },
    },
    {
      token: options.token ?? token,
      ...options.operationId === undefined ? {} : { operationId: options.operationId },
    },
  );
  const approve = (grant, decision = 'approve') => harness.callShell('debug.approval', {
    projectKey: PROJECT, decision, grant,
  });
  const closeDebug = (devSessionId) => callDebug('debug.session', { action: 'close', devSessionId });

  t.after(async () => {
    await root.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
  });

  return {
    workDir, home, env, clock, portState, transports, adapterState,
    root, harness, clients, token, cliToken,
    callDebug, approve, closeDebug,
  };
}

const openDebugSession = async (h, suffix) => {
  assert.equal((await h.approve(grantFor({ id: `g-${suffix}` }))).ok, true);
  const opened = await h.callDebug('debug.session', {
    action: 'open',
    deviceRef: DEVICE,
    probeRef: PROBE_REF,
    profileRef: 'esp32s3',
    requestId: `req-open-${suffix}`,
    grantRef: `g-${suffix}`,
  }, { operationId: `op-open-${suffix}` });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return opened.value.session;
};

test('G4 返工①：真实 createHostServices+模拟驱动 halt 结果不确定（state_unknown/timeout）落 outcome/phase=unknown、executed=true，不自动重跑', async (t) => {
  const unknownHost = await createReworkHost(t, { openocdMode: 'state-unknown' });
  const session = await openDebugSession(unknownHost, 'unknown');
  const haltParams = { action: 'halt', devSessionId: session.sessionId, requestId: 'req-halt-unknown', grantRef: 'g-unknown' };
  const result = await unknownHost.callDebug('debug.control', haltParams, { operationId: 'op-halt-unknown' });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'state_unknown');
  assert.equal(result.error.executed, true);
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.executed, true);

  const op = unknownHost.harness.dispatcher.operationOf('op-halt-unknown');
  assert.ok(op, 'operationOf 必须能查到终态投影');
  assert.equal(op.phase, 'unknown', `结果不确定不得记 phase=${op.phase}，应为 unknown`);
  assert.equal(op.result.outcome, 'unknown', `结果不确定不得记 outcome=${op.result.outcome}`);
  assert.notEqual(op.result.outcome, 'failed');
  assert.equal(op.result.executed, true, 'debug error.executed=true 必须读出，不得丢成 null');
  assert.notEqual(op.result.executed, null);
  assert.equal(op.result.code, 'state_unknown');
  assert.equal(op.result.verification, 'unknown');
  assert.equal(op.result.retryable, false);

  const callsBefore = unknownHost.adapterState.haltCalls;
  assert.ok(callsBefore >= 1);
  const replay = await unknownHost.callDebug('debug.control', haltParams, { operationId: 'op-halt-unknown' });
  assert.deepEqual(replay, result);
  assert.equal(unknownHost.adapterState.haltCalls, callsBefore, 'unknown 操作重放不得重发 halt');

  // timeout：hang-halt 使适配器命令超期 → timeout 信封同样落 unknown（phase 不是 failed/cancelled）。
  const timeoutHost = await createReworkHost(t, { openocdMode: 'hang-halt', requestTimeoutMs: 250 });
  const timeoutSession = await openDebugSession(timeoutHost, 'timeout');
  const timeoutResult = await timeoutHost.callDebug('debug.control', {
    action: 'halt',
    devSessionId: timeoutSession.sessionId,
    requestId: 'req-halt-timeout',
    grantRef: 'g-timeout',
  }, { operationId: 'op-halt-timeout' });
  assert.equal(timeoutResult.ok, false, JSON.stringify(timeoutResult));
  assert.equal(timeoutResult.error.code, 'timeout', JSON.stringify(timeoutResult.error));
  assert.equal(timeoutResult.error.executed, true);
  const timeoutOp = timeoutHost.harness.dispatcher.operationOf('op-halt-timeout');
  assert.equal(timeoutOp.phase, 'unknown');
  assert.equal(timeoutOp.result.outcome, 'unknown');
  assert.equal(timeoutOp.result.executed, true);
  assert.equal(timeoutOp.result.code, 'timeout');
  assert.equal(timeoutOp.result.retryable, false);

  // 若 debug 失败信封未给 executed（executed 未知）：同样不得记 failed 或 executed:null 猜 failed。
  const bareUnknownHost = await createReworkHost(t);
  const bareSession = await openDebugSession(bareUnknownHost, 'bare');
  // 直接验证共享 operation 归一器对只有 code/无 executed 的不确定信封的兜底。
  const { createOperationRegistry } = await import('../host/operation-registry.js');
  const registry = createOperationRegistry();
  const started = registry.begin({ id: 'op-bare-uncertain', owner: 'test', digest: 'd', action: 'debug.control' });
  started.operation.settle({ ok: false, error: { code: 'device/outcome-unknown', message: 'lost reply' } });
  const bareOp = registry.operationOf('op-bare-uncertain');
  assert.equal(bareOp.result.outcome, 'unknown');
  assert.equal(bareOp.phase, 'unknown');
  assert.notEqual(bareOp.result.executed, null);
  const execUnknown = registry.begin({ id: 'op-exec-null', owner: 'test', digest: 'd', action: 'debug.control' });
  execUnknown.operation.settle({ ok: false, executed: null, error: { code: 'state_unknown', executed: null, message: 'unknown' } });
  assert.equal(registry.operationOf('op-exec-null').result.outcome, 'unknown');
  assert.equal(registry.operationOf('op-exec-null').result.executed, true);
  assert.equal(registry.operationOf('op-exec-null').phase, 'unknown');
  await bareUnknownHost.closeDebug(bareSession.sessionId);
});

test('G4 返工②：真实拔线重连后 trace 置 sourceLost，不丢 waiting-device 也不混入 NEW-GEN-LINE', async (t) => {
  const h = await createReworkHost(t);
  const serialOpened = await h.harness.call('serial.open', {
    projectKey: PROJECT, path: 'COM9', baudRate: 115200, reconnectDelaysMs: [20, 40],
  }, { token: h.cliToken, client: { kind: 'cli' } });
  assert.equal(serialOpened.ok, true, JSON.stringify(serialOpened));
  const serialId = serialOpened.value.session.id;
  const serialBinding = h.root.sessions.serialStreamDescriptor({ streamRef: serialId, scope: SCOPE });
  assert.ok(serialBinding, 'serialStreamDescriptor 必须解析串口 Channel');
  assert.equal(serialBinding.devSessionId, serialId);

  const debugSession = await openDebugSession(h, 'trace');
  const debugEntry = h.root.sessions.channelDescriptor({
    devSessionId: debugSession.sessionId, channelId: debugSession.channelId, scope: SCOPE,
  });
  assert.equal(typeof debugEntry.generation, 'number');
  assert.notEqual(serialBinding.channelId, debugSession.channelId);

  const started = await h.callDebug('debug.trace', {
    action: 'start',
    devSessionId: debugSession.sessionId,
    source: 'serial_event',
    streamRef: serialId,
    durationMs: 60_000,
    requestId: 'req-trace-start',
    grantRef: 'g-trace',
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const traceId = started.value.traceId;

  const firstTransport = h.transports[0];
  assert.ok(firstTransport?.opened, '第一个串口传输已打开');
  firstTransport.deviceWrite('BASE-LINE-1\r\n');
  await waitFor(async () => {
    const page = await h.callDebug('debug.trace', { action: 'read', traceId });
    return page.value.events.some((event) => event.text.includes('BASE-LINE-1'));
  }, 'initial serial line in trace');

  // 拔线：目录里去掉设备 + 触发传输 close；serial-session 先递增代次再发 waiting-device。
  h.portState.rows = [];
  firstTransport.deviceClose();
  await waitFor(async () => {
    const status = await h.callDebug('debug.trace', { action: 'status', traceId });
    return status.value.state === 'stopped';
  }, 'trace stopped on sourceLost');

  const status = await h.callDebug('debug.trace', { action: 'status', traceId });
  assert.equal(status.value.state, 'stopped');
  assert.equal(status.value.stopReason, 'source-lost');
  assert.equal(status.value.lost.sourceLost, true, 'waiting-device 不得被旧 debug 代次过滤掉');
  assert.equal(status.value.cleanup.ok, true, JSON.stringify(status.value.cleanup));

  // 重连：恢复目录行，等真实会话完成新代次连接。
  h.portState.rows = [{ path: 'COM9', pnpId: 'USB\\VID_303A&PID_1001\\REWORK1', serialNumber: 'REWORK1', stableId: 'USB\\VID_303A&PID_1001\\REWORK1' }];
  await waitFor(() => h.transports.length >= 2 && h.transports.at(-1).opened, 'reconnect transport opened');
  await waitFor(() => h.root.sessions.serialStreamDescriptor({ streamRef: serialId, scope: SCOPE })?.generation > serialBinding.generation, 'serial generation advanced after reconnect');
  const newTransport = h.transports.at(-1);
  const afterGen = h.root.sessions.serialStreamDescriptor({ streamRef: serialId, scope: SCOPE }).generation;
  assert.ok(afterGen > serialBinding.generation, `串口代次应推进：${afterGen} > ${serialBinding.generation}`);

  newTransport.deviceWrite('NEW-GEN-LINE\r\n');
  await wait(400);

  const page = await h.callDebug('debug.trace', { action: 'read', traceId });
  const texts = page.value.events.map((event) => event.text);
  assert.ok(texts.some((text) => text.includes('BASE-LINE-1')), JSON.stringify(texts));
  assert.ok(!texts.some((text) => text.includes('NEW-GEN-LINE')), `重连新代次行不得混入旧 trace：${JSON.stringify(texts)}`);
  assert.equal(page.value.lost.sourceLost, true);
  assert.equal(page.value.state, 'stopped');

  await h.closeDebug(debugSession.sessionId);
  const closeSerial = await h.harness.call('serial.close', { devSessionId: serialId }, { token: h.cliToken, client: { kind: 'cli' } });
  void closeSerial;
});

class FakeWebSocket {
  constructor() { this.closeCalls = []; this.sent = []; this.handlers = new Map(); this.bufferedAmount = 0; }
  on(event, handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  send(payload) { this.sent.push(payload); }
  close(code, reason) { this.closeCalls.push({ code, reason }); }
  emit(event) { for (const handler of this.handlers.get(event) ?? []) handler(); }
}

class FakeWebSocketServer {
  static last = null;
  constructor() { this.socket = null; FakeWebSocketServer.last = this; }
  handleUpgrade(_request, _socket, _head, callback) {
    this.socket = new FakeWebSocket();
    callback(this.socket);
  }
  close() {}
}

test('G4 返工③：公开 sessions.close 不误关 debug；专用 close 清理断点/trace 台账后可再 open；订阅/WS 报干净错误不 TypeError', async (t) => {
  const h = await createReworkHost(t);

  // 开一条真实串口用于挂 trace。
  const serialOpened = await h.harness.call('serial.open', {
    projectKey: PROJECT, path: 'COM9', baudRate: 115200,
  }, { token: h.cliToken, client: { kind: 'cli' } });
  assert.equal(serialOpened.ok, true);
  const serialId = serialOpened.value.session.id;

  const first = await openDebugSession(h, 'close-a');

  // 建一个自有断点与一条运行中的 trace（验证专用 close 台账清理）。
  const bp = await h.callDebug('debug.control', {
    action: 'breakpoint_set',
    devSessionId: first.sessionId,
    address: '0x40380000',
    length: 4,
    requestId: 'req-bp-1',
    grantRef: 'g-close-a',
  });
  assert.equal(bp.ok, true, JSON.stringify(bp));
  const trace = await h.callDebug('debug.trace', {
    action: 'start',
    devSessionId: first.sessionId,
    source: 'serial_event',
    streamRef: serialId,
    durationMs: 60_000,
    requestId: 'req-trace-close',
    grantRef: 'g-close-a',
  });
  assert.equal(trace.ok, true, JSON.stringify(trace));
  assert.equal(h.root.debugTools.stats().sessions, 1);
  assert.equal(h.root.debugTools.stats().activeTraces, 1);

  // 1) 公开 sessions.close：动作面明确拒绝 role:debug，不报 closed:true、不删注册表。
  const publicClose = await h.harness.call(ACTION_NAMES.SESSIONS[4], {
    projectKey: PROJECT, devSessionId: first.sessionId,
  });
  assert.equal(publicClose.ok, false, JSON.stringify(publicClose));
  assert.notEqual(publicClose.value?.closed, true);
  assert.equal(publicClose.error.code, 'session/validation-failed');
  assert.equal(publicClose.error.details.reason, 'debug-close-use-debug-session');
  assert.ok(h.root.sessions.channelDescriptor({ devSessionId: first.sessionId, scope: SCOPE }), '拒绝后 debug Channel 仍在');
  assert.equal(h.root.debugTools.stats().sessions, 1);
  assert.equal(h.root.debugTools.stats().activeTraces, 1);

  // 服务层直调 close 同样拒绝（防止内部绕开动作面误关）。
  await assert.rejects(
    () => h.root.sessions.close(first.sessionId, { scope: SCOPE }),
    (error) => {
      assert.notEqual(error, undefined);
      assert.equal(error instanceof TypeError, false, '不得抛裸 TypeError');
      assert.equal(error.code, 'session/validation-failed');
      assert.equal(error.details?.reason, 'debug-close-use-debug-session');
      return true;
    },
  );

  // 2) subscribe / subscribeChannel 对无 session.subscribe 的 debug Channel 给干净错误码。
  for (const call of [
    () => h.root.sessions.subscribe(first.sessionId, () => {}, { scope: SCOPE }),
    () => h.root.sessions.subscribeChannel(first.sessionId, () => {}, { scope: SCOPE }),
  ]) {
    assert.throws(call, (error) => {
      assert.equal(error instanceof TypeError, false, `不得抛 TypeError：${error.stack}`);
      assert.equal(error.code, 'session/validation-failed');
      assert.equal(error.details?.reason, 'channel-has-no-stream');
      return true;
    });
  }

  // 3) WS 流订阅 debug：返回明确关闭（1008），不抛 TypeError、不发 closed 业务事件。
  FakeWebSocketServer.last = null;
  const routes = [];
  const cleanupStream = registerChannelStream({
    webServer: { registerUpgrade(route) { routes.push(route); return () => {}; } },
    connection: { admitConnection: () => ({ peer: { id: 'p' }, release: () => {} }) },
    service: h.root.sessions,
    WebSocketServer: FakeWebSocketServer,
    scopeOfRequest: () => SCOPE,
    flushPollMs: 5,
  });
  try {
    assert.equal(routes.length, 1);
    const socket = { writes: [], destroy() {} };
    socket.write = (chunk) => socket.writes.push(chunk);
    const url = `${CHANNEL_STREAM_PATH}?devSessionId=${encodeURIComponent(first.sessionId)}&channelId=${encodeURIComponent(first.channelId)}`;
    await routes[0].handler({ url }, socket, Buffer.alloc(0));
    const ws = FakeWebSocketServer.last?.socket;
    assert.ok(ws, 'WebSocket 已建立');
    assert.deepEqual(ws.closeCalls, [{ code: 1008, reason: 'session not found' }]);
    assert.equal(ws.sent.length, 0);
  } finally {
    cleanupStream();
  }

  // 4) 专用 debug.session close：业务清理台账（断点移除、trace 停止、内部 sessions 移除、注册表摘除）。
  const closed = await h.closeDebug(first.sessionId);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.value.closed, true);
  assert.deepEqual(closed.value.cleanup.breakpointsRemoved, [bp.value.handle]);
  assert.deepEqual(closed.value.cleanup.tracesStopped, [trace.value.traceId]);
  assert.equal(closed.value.cleanup.debugRegisterCleanup.ok, true);
  assert.equal(h.root.debugTools.stats().sessions, 0);
  assert.equal(h.root.debugTools.stats().activeTraces, 0);
  assert.equal(h.root.sessions.channelDescriptor({ devSessionId: first.sessionId, scope: SCOPE }), null, '专用 close 后共享注册表条目已摘除');

  // 5) 再 open：不报 busy / session-limit。
  const second = await openDebugSession(h, 'close-b');
  assert.ok(second.sessionId !== first.sessionId);
  assert.equal(h.root.debugTools.stats().sessions, 1);
  assert.equal(await h.closeDebug(second.sessionId).then((r) => r.ok), true);
  await h.closeDebug(second.sessionId);
});

test('G4 返工④（非阻断观察）：烧录授权源按调试门状态单一来源——门关只读隔离 grants 文件/环境变量且不装 debug.approval；门开只读审批台账、撤销即失效且不混源回落', async (t) => {
  // 门关（默认）：不装 debug.approval，环境变量 grants 可读。
  const closedGate = await createReworkHost(t, { debugGate: false, flashExecute: async (params) => ({
    ok: true, action: params.action, executed: true, exitCode: 0, verification: 'passed', outcome: 'succeeded', retry: { auto: false },
  }) });
  assert.equal(closedGate.root.debugApproval, undefined, '调试门关时不得安装 debug.approval');
  const gateClosedRows = [{ path: 'COM9', pnpId: 'USB\\VID_303A&PID_1001\\REWORK1', serialNumber: 'REWORK1', stableId: 'USB\\VID_303A&PID_1001\\REWORK1' }];
  closedGate.portState.rows = gateClosedRows;
  const serialOpen = await closedGate.harness.call('serial.open', {
    projectKey: PROJECT, path: 'COM9', baudRate: 115200,
  }, { token: closedGate.cliToken, client: { kind: 'cli' } });
  assert.equal(serialOpen.ok, true);
  const serialId = serialOpen.value.session.id;
  const binding = closedGate.root.sessions.operationBindingOf(serialId, { scope: SCOPE });

  const envGrant = {
    id: 'g-env-flash', projectKey: PROJECT, deviceId: binding.targetDeviceId,
    actions: ['erase'], impact: ['write'], scope: 'device', expiresAt: T0 + 60_000,
  };
  closedGate.env.SKYLIGHT_DEBUG_GRANTS = JSON.stringify([envGrant]);
  const gateOffFlash = await closedGate.harness.call('serial.flash', {
    projectKey: PROJECT, action: 'erase', devSessionId: serialId, grantRef: 'g-env-flash',
  }, { token: closedGate.cliToken, client: { kind: 'cli' } });
  assert.equal(gateOffFlash.ok, true, JSON.stringify(gateOffFlash));

  // 门关时写 debug-approvals.json 也不被读（不混源）。
  writeFileSync(join(closedGate.home, 'debug-approvals.json'), JSON.stringify([{ ...envGrant, id: 'g-ledger-only' }]), 'utf8');
  const ledgerInGateOff = await closedGate.harness.call('serial.flash', {
    projectKey: PROJECT, action: 'erase', devSessionId: serialId, grantRef: 'g-ledger-only',
  }, { token: closedGate.cliToken, client: { kind: 'cli' } });
  assert.equal(ledgerInGateOff.ok, false);
  assert.equal(ledgerInGateOff.error.details.reason, 'grant-not-found');

  // 门开：只认人类审批台账；环境变量里的 grant 不被采信；审批签发后生效、撤销立即失效。
  const openGate = await createReworkHost(t, { debugGate: true, flashExecute: async (params) => ({
    ok: true, action: params.action, executed: true, exitCode: 0, verification: 'passed', outcome: 'succeeded', retry: { auto: false },
  }) });
  assert.equal(typeof openGate.root.debugApproval, 'function', '本用例显式在隔离临时环境开启调试门以验证台账源');
  const openSerial2 = await openGate.harness.call('serial.open', {
    projectKey: PROJECT, path: 'COM9', baudRate: 115200,
  }, { token: openGate.cliToken, client: { kind: 'cli' } });
  assert.equal(openSerial2.ok, true);
  const serialId2 = openSerial2.value.session.id;
  const binding2 = openGate.root.sessions.operationBindingOf(serialId2, { scope: SCOPE });

  const envOnlyGrant = { ...envGrant, id: 'g-env-ignored', deviceId: binding2.targetDeviceId };
  openGate.env.SKYLIGHT_DEBUG_GRANTS = JSON.stringify([envOnlyGrant]);
  const envInGateOn = await openGate.harness.call('serial.flash', {
    projectKey: PROJECT, action: 'erase', devSessionId: serialId2, grantRef: 'g-env-ignored',
  }, { token: openGate.cliToken, client: { kind: 'cli' } });
  assert.equal(envInGateOn.ok, false, '调试门开时不得回落采信环境变量里的 grant');
  assert.equal(envInGateOn.error.details.reason, 'grant-not-found');

  const flashLedgerGrant = {
    id: 'g-ledger-flash', projectKey: PROJECT, deviceId: binding2.targetDeviceId,
    actions: ['erase'], impact: ['write'], scope: 'device', expiresAt: T0 + 60_000,
  };
  assert.equal((await openGate.approve(flashLedgerGrant)).ok, true);
  const approvedFlash = await openGate.harness.call('serial.flash', {
    projectKey: PROJECT, action: 'erase', devSessionId: serialId2, grantRef: 'g-ledger-flash',
  }, { token: openGate.cliToken, client: { kind: 'cli' } });
  assert.equal(approvedFlash.ok, true, JSON.stringify(approvedFlash));

  assert.equal((await openGate.approve(flashLedgerGrant, 'revoke')).ok, true);
  const afterRevoke = await openGate.harness.call('serial.flash', {
    projectKey: PROJECT, action: 'erase', devSessionId: serialId2, grantRef: 'g-ledger-flash',
  }, { token: openGate.cliToken, client: { kind: 'cli' } });
  assert.equal(afterRevoke.ok, false, '撤销后授权立即失效，不回落其他源');
  assert.equal(afterRevoke.error.details.reason, 'grant-not-found');

});
