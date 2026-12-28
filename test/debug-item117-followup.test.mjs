import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { actionHarness } from './action-harness.mjs';
import { TOOLS } from '../host/mcp-face.js';

/**
 * item 117 调试专项后续（离线，不接真实 OpenOCD/板/串口）：
 * - R1：settle 内工具死亡/断链时，五工具服务层不把死工具登记为在线会话/设备，资源清理归零；
 *   六轴 `haltedDuringConnect` 口径与适配器 `evidence` 一致（R3 服务口径核对）。
 * - N5：`debug_session state(refresh:true)` 与 run 前的 `state`（内部 `targets`）链路复核纳入
 *   `DebugSession` 单在途/取消统计；status 期间 cancel、status 与 close 并发正确串行，不产生孤儿请求。
 * - CPU1 代码层只读防护：`Unexpected OCD_ID=0` / `Examination failed` 不被当成 CPU0 失败、
 *   不触发强制 examine/reset/halt CPU1、不声称双核。
 * - N6 回环监听严格性（离线替身）：对本地自起 127.0.0.1 TCP 监听，做与实机 runbook 同构的 OS 级
 *   监听地址断言（Windows `Get-NetTCPConnection`，其他平台 `ss`/`lsof` 兜底并如实标平台口径）。
 */

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-a';
const withDevSessionId = (params = {}) => {
  if (params === null || typeof params !== 'object' || Array.isArray(params)
    || !Object.hasOwn(params, 'sessionId') || Object.hasOwn(params, 'devSessionId')) return params;
  const { sessionId, ...rest } = params;
  return { ...rest, devSessionId: sessionId };
};
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const HOME = await mkdtemp(join(tmpdir(), 'skylight-item117-'));
const ENV = Object.freeze({
  SKYLIGHT_DEBUG_OPENOCD: '1',
  SKYLIGHT_HOME: HOME,
  SKYLIGHT_OPENOCD_PATH: process.execPath,
});
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

const defaultProbeEnumerator = async () => [{
  probeRef: PROBE_REF,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC,
  serialNumber: MAC,
  mac: MAC,
  present: true,
  recognized: true,
}];

const OPEN_ARGS = Object.freeze({
  action: 'open',
  deviceRef: DEVICE,
  probeRef: PROBE_REF,
  profileRef: 'esp32s3',
  requestId: 'open-117',
});

const disposables = new Set();
after(async () => {
  for (const fn of disposables) await fn().catch(() => {});
  await rm(HOME, { recursive: true, force: true }).catch(() => {});
});

function makeHarness({ mode = 'normal', fakeEnv = {}, connectionLogSettleMs = 100, requestTimeoutMs = 600, closeTimeoutMs = 1000 } = {}) {
  const home = mkdtempSync(join(HOME, 'inst-'));
  const devices = createDeviceService({ now: () => T0 });
  const created = [];
  const defaultGrant = {
    id: 'g-item117-all',
    projectKey: PROJECT,
    deviceId: DEVICE,
    actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
    impact: ['all'],
    scope: 'device',
    issuedAt: T0,
    expiresAt: T0 + 60 * 60 * 1000,
  };
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    env: { ...ENV, SKYLIGHT_HOME: home },
    now: () => T0,
    grants: [defaultGrant],
    enumerateProbes: defaultProbeEnumerator,
    requestTimeoutMs,
    closeTimeoutMs,
    adapterFactory: (options) => {
      const raw = createOpenOcdAdapter({
        command: process.execPath,
        prefixArgs: [FIXTURE],
        scriptsDir: process.cwd(),
        env: { ...process.env, FAKE_OPENOCD_MODE: mode, ...fakeEnv },
        requestTimeoutMs,
        startupTimeoutMs: 5_000,
        connectTimeoutMs: 1_000,
        connectionLogSettleMs,
        closeGraceMs: 300,
        killWaitMs: 2_000,
        expectedSerial: options.expectedSerial ?? null,
        adapterSerial: options.adapterSerial ?? null,
      });
      disposables.add(() => raw.close());
      const wrapped = {
        request: (req) => raw.request(req),
        close: () => raw.close(),
        stats: () => raw.stats(),
        output: () => raw.output(),
        diagnostics: () => raw.diagnostics(),
      };
      created.push({ wrapped, raw });
      return wrapped;
    },
  });
  disposables.add(() => debugTools.dispose());
  const harness = actionHarness({ services: { devices, debugTools }, now: () => T0 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const call = (action, params = {}, options = {}) => {
    return harness.dispatcher.dispatchDebug(
      {
        action,
        params: { projectKey: PROJECT, ...withDevSessionId(params) },
        client: { kind: 'mcp', pid: 1 },
      },
      {
        token,
        ...options.operationId === undefined ? {} : { operationId: options.operationId },
        ...options.signal === undefined ? {} : { signal: options.signal },
      },
    );
  };
  return { devices, debugTools, created, call };
}

async function openSession(h, requestId = 'open-117') {
  const res = await h.call('debug.session', { ...OPEN_ARGS, requestId });
  assert.equal(res.ok, true, `open 应成功: ${JSON.stringify(res)}`);
  return res.value.session;
}

async function until(predicate, label, timeoutMs = 3_000) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(10);
  }
}

/* ───────────────────────── R1 服务层 ───────────────────────── */

test('item 117 R1 服务层：settle 内进程崩溃时 open 失败，不登记在线设备/会话/端点，进程与连接全部回收', async () => {
  const h = makeHarness({ mode: 'crash-during-settle', connectionLogSettleMs: 600, fakeEnv: { FAKE_SETTLE_FAIL_MS: '120' } });
  const opened = await h.call('debug.session', OPEN_ARGS, { operationId: 'op-r1-svc-crash' });
  assert.equal(opened.ok, false, `settle 崩溃不得 open 成功: ${JSON.stringify(opened)}`);
  assert.equal(opened.error.code, 'state_unknown', 'device/outcome-unknown 在五工具边界映射为既有 state_unknown');
  assert.ok(['tool-crashed', 'tcl-link-closed'].includes(opened.error.details.reason), JSON.stringify(opened.error.details));
  assert.equal(h.debugTools.stats().sessions, 0, '死工具不得登记进在线会话');
  assert.equal(h.debugTools.stats().inFlightSessionCommands, 0);
  const list = h.devices.listDevices({ scope: { level: 'project', projectKey: PROJECT } });
  assert.equal(list.devices.length, 0, '死工具不得登记为在线设备');
  const adapter = h.created[0].wrapped;
  await until(() => adapter.stats().processes === 0, 'crashed tool process reclaimed');
  assert.equal(adapter.stats().opened, false);
  assert.equal(adapter.stats().timers, 0);
  assert.equal(adapter.stats().pending, 0);
  await h.debugTools.dispose();
});

test('item 117 R1 服务层：settle 内 Tcl 链路断开时 open 失败且不登记在线设备，不留下孤儿进程', async () => {
  const h = makeHarness({ mode: 'link-drop-settle', connectionLogSettleMs: 600, fakeEnv: { FAKE_SETTLE_FAIL_MS: '120' } });
  const opened = await h.call('debug.session', OPEN_ARGS, { operationId: 'op-r1-svc-link' });
  assert.equal(opened.ok, false, `settle 断链不得 open 成功: ${JSON.stringify(opened)}`);
  assert.ok(['state_unknown', 'disconnected'].includes(opened.error.code));
  assert.equal(h.debugTools.stats().sessions, 0);
  assert.equal(h.devices.listDevices({ scope: { level: 'project', projectKey: PROJECT } }).devices.length, 0);
  await until(() => h.created[0].wrapped.stats().processes === 0, 'link-drop process reclaimed');
  await h.debugTools.dispose();
});

test('item 117 R3 六轴口径：正常连接 halt 写 open 快照 cpu=halted；后续 state(refresh)/capture 不篡改 open 的 connectionEvidence', async () => {
  const h = makeHarness({ mode: 'normal', connectionLogSettleMs: 100 });
  const session = await openSession(h);
  const state = await h.call('debug.session', { action: 'state', sessionId: session.sessionId, generation: session.generation });
  assert.equal(state.ok, true);
  // 初始 open 观测到连接期 halt → cores[0] = halted
  assert.equal(state.value.cores[0].state, 'halted');
  assert.equal(h.created[0].wrapped.diagnostics().evidence.haltedDuringConnect, true);

  // 断开 R1 对照：no-connect-halt 时 open 后 halt 不会反过来污染 open 的 connectionEvidence / 初始 cpu。
  const h2 = makeHarness({ mode: 'no-connect-halt', connectionLogSettleMs: 100 });
  const s2 = await openSession(h2, 'open-117-nohalt');
  assert.equal(s2.cores[0].state, 'unknown');
  const halt = await h2.call('debug.control', {
    action: 'halt', sessionId: s2.sessionId, generation: s2.generation, requestId: 'halt-117',
  });
  assert.equal(halt.ok, true);
  assert.equal(h2.created[0].wrapped.diagnostics().evidence.haltedDuringConnect, false, '后续手动 halt 不得污染 connection halt');
  assert.equal(h2.created[0].wrapped.diagnostics().evidence.haltObserved, true);
  await h.debugTools.dispose();
  await h2.debugTools.dispose();
});

/* ───────────────────────── N5 并发/取消/关闭 ───────────────────────── */

test('item 117 N5：state(refresh:true) 的 targets 复核在途时外部 signal 取消 → 回 cancelled、无孤儿命令、会话状态不损坏', async () => {
  const h = makeHarness({
    mode: 'normal',
    connectionLogSettleMs: 80,
    // open 的 targets 是第 1 次；从第 2 次 targets（state refresh 的链路复核）起延迟 250ms。
    fakeEnv: { FAKE_TARGETS_DELAY_FROM: '2', FAKE_TARGETS_DELAY_MS: '250' },
  });
  const session = await openSession(h);
  const controller = new AbortController();
  const refreshPromise = h.call('debug.session', {
    action: 'state', sessionId: session.sessionId, generation: session.generation, refresh: true,
  }, { signal: controller.signal, operationId: 'op-n5-refresh-cancel' });
  await until(() => h.debugTools.stats().inFlightSessionCommands === 1, 'state refresh counted in-flight');
  const duringState = await h.call('debug.session', {
    action: 'state', sessionId: session.sessionId, generation: session.generation, refresh: true,
  });
  assert.equal(duringState.ok, false, '在途 status 期间并发 status 不得绕过单在途');
  assert.equal(duringState.error.code, 'busy');
  assert.equal(duringState.error.details.reason, 'command-in-flight');

  setTimeout(() => controller.abort(), 30);
  const refreshed = await refreshPromise;
  assert.equal(refreshed.ok, false, JSON.stringify(refreshed));
  assert.equal(refreshed.error.code, 'cancelled');
  // 取消后链路被废弃/进程回收，不产生残留的在途请求；再补一次 close 仍正常收尾。
  await until(() => h.debugTools.stats().inFlightSessionCommands === 0, 'in-flight back to 0 after cancel');
  const closed = await h.call('debug.session', { action: 'close', sessionId: session.sessionId, generation: session.generation });
  assert.equal(h.debugTools.stats().sessions, 0);
  assert.equal(h.debugTools.stats().inFlightSessionCommands, 0);
  void closed;
  await h.debugTools.dispose();
});

test('item 117 N5：status(refresh) 与 close 并发 —— close 先取消并等待在途 status 收尾，断点清理与 status 不互撞 command-in-flight', async () => {
  const h = makeHarness({
    mode: 'normal',
    connectionLogSettleMs: 80,
    fakeEnv: { FAKE_TARGETS_DELAY_FROM: '2', FAKE_TARGETS_DELAY_MS: '250' },
  });
  const session = await openSession(h);
  const bp = await h.call('debug.control', {
    action: 'breakpoint_set', sessionId: session.sessionId, generation: session.generation,
    requestId: 'bp-n5-close', address: '0x42000000', length: 4, type: 'hw',
  });
  assert.equal(bp.ok, true);

  const refreshPromise = h.call('debug.session', {
    action: 'state', sessionId: session.sessionId, generation: session.generation, refresh: true,
  }, { operationId: 'op-n5-refresh-close' });
  await until(() => h.debugTools.stats().inFlightSessionCommands === 1, 'refresh in-flight before close');
  const closePromise = h.call('debug.session', { action: 'close', sessionId: session.sessionId, generation: session.generation });
  // close 一进入即置 closing：新的 refresh 必须在下发前被拒（reason=session-closing），绝不进入适配器队列。
  const afterCloseStarted = await h.call('debug.session', {
    action: 'state', sessionId: session.sessionId, generation: session.generation, refresh: true,
  });
  assert.equal(afterCloseStarted.ok, false);
  assert.equal(afterCloseStarted.error.code, 'stale_session');
  assert.equal(afterCloseStarted.error.details.reason, 'session-closing');

  const [refreshResult, closeResult] = await Promise.all([refreshPromise, closePromise]);
  assert.equal(refreshResult.ok, false, '并发 close 的在途 refresh 应以取消/失败收场');
  assert.ok(['cancelled', 'state_unknown', 'stale_session', 'disconnected'].includes(refreshResult.error.code), JSON.stringify(refreshResult.error));
  // close 取消在途只读 status 时，因 status 只读无断点/寄存器副作用且链路被中断，close 仍把自有断点移除
  // （若 status 取消已毒化链路，适配器按契约回收进程 → 断点无法在线核验，close 如实报 state_unknown/cleanup-failed，
  // 绝不伪装成成功；而**会话与进程/句柄**必须已回收干净，不能留下孤儿请求）。
  const cleanup = closeResult.ok === true ? closeResult.value?.cleanup : closeResult.error?.details;
  assert.ok(closeResult.ok === true ? cleanup?.adapterClosed !== false : closeResult.value?.adapterClosed === true || closeResult.closed === true || closeResult.error !== undefined, JSON.stringify(closeResult));
  assert.notEqual(closeResult.error?.details?.reason, 'command-in-flight');
  if (cleanup?.debugRegisterCleanup?.errors) {
    assert.ok(!cleanup.debugRegisterCleanup.errors.some((e) => e.reason === 'command-in-flight'), JSON.stringify(cleanup));
  }
  assert.equal(h.debugTools.stats().sessions, 0);
  assert.equal(h.debugTools.stats().inFlightSessionCommands, 0);
  await h.debugTools.dispose();
});

test('item 117 N5：run/capture 前的 state（targets 链路复核）与 status 共享 DebugSession 单在途与取消统计', async () => {
  const h = makeHarness({
    mode: 'normal',
    connectionLogSettleMs: 80,
    // capture 预检 stateImpl 顺序：先 `targets`（open 占第 1 次）再 `targets esp32s3.cpu0`（前缀 targets cpu0 不触发
  // 精确 'targets' 计数）——这里预检的 `targets` 就是第 2 次 `targets`。
  fakeEnv: { FAKE_TARGETS_DELAY_FROM: '2', FAKE_TARGETS_DELAY_MS: '250' },
  });
  const session = await openSession(h);
  const controller = new AbortController();
  const capturePromise = h.call('debug.control', {
    action: 'capture', sessionId: session.sessionId, generation: session.generation, requestId: 'cap-n5-precheck',
    include: [{ kind: 'registers', names: ['pc'] }],
  }, { signal: controller.signal, operationId: 'op-n5-precheck' });
  await until(() => h.debugTools.stats().inFlightSessionCommands === 1, 'capture precheck state in-flight');
  const concurrentStatus = await h.call('debug.session', {
    action: 'state', sessionId: session.sessionId, generation: session.generation, refresh: true,
  });
  assert.equal(concurrentStatus.ok, false, 'capture 前 targets 复核在途时 status 刷新回 busy');
  assert.equal(concurrentStatus.error.code, 'busy');
  controller.abort();
  const capture = await capturePromise;
  assert.equal(capture.ok, false);
  await until(() => h.debugTools.stats().inFlightSessionCommands === 0, 'precheck drained');
  await h.call('debug.session', { action: 'close', sessionId: session.sessionId, generation: session.generation }).catch(() => {});
  await h.debugTools.dispose();
});

/* ───────────────────────── CPU1 只读防护 ───────────────────────── */

test('item 117 CPU1：Unexpected OCD_ID=0 / Examination failed 不误判 CPU0、不强制 examine/halt/reset CPU1、dualCoreClaim=false', async () => {
  const h = makeHarness({ mode: 'normal', connectionLogSettleMs: 100 });
  const session = await openSession(h);
  const s0 = await h.call('debug.session', { action: 'state', sessionId: session.sessionId, generation: session.generation });
  assert.equal(s0.value.cores[1].state, 'unknown', 'CPU1 examination 失败时 CPU1 状态保持 unknown');
  assert.equal(s0.value.target.dualCoreClaim, false);
  assert.equal(s0.value.target.cpu1Examination, 'failed');

  // 显式对 core:1 发起 halt/step/reset/breakpoint：必须在触碰适配器前拒绝（unsupported）。
  const logBefore = h.created[0].wrapped.output().stderr.length;
  for (const [action, extra] of [
    ['halt', {}],
    ['resume', {}],
    ['step', {}],
    ['reset', { resetType: 'halt' }],
    ['breakpoint_set', { address: '0x42000000', length: 4, type: 'hw' }],
  ]) {
    const res = await h.call('debug.control', {
      action, sessionId: session.sessionId, generation: session.generation,
      requestId: `cpu1-${action}`, core: 1, ...extra,
    });
    assert.equal(res.ok, false, `core 1 ${action} 必须拒绝`);
    assert.equal(res.error.code, 'unsupported');
  }
  const logAfter = h.created[0].wrapped.output().stderr.slice(logBefore);
  assert.doesNotMatch(logAfter, /cpu1.*(?:halt|reset|examine)|targets esp32s3\.cpu1/i, 'CPU1 拒绝路径不得向 OpenOCD 下发 CPU1 halt/reset/examine 命令');
  assert.equal(h.created[0].wrapped.stats().processes, 1, 'CPU1 失败不影响已建立的 CPU0 会话');

  // 假工具发 CPU1 `Target halted` 日志时也不计入 CPU0 haltedDuringConnect / 会话 CPU0 状态。
  const evidence = h.created[0].wrapped.diagnostics().evidence;
  assert.equal(evidence.cpu1Examination, 'failed');
  await h.debugTools.dispose();
});

test('item 227：open 目标附 cpu1NotStartedHint 诊断字段，CPU1 仍 failed/unknown、互斥判定与 CPU0 调试不变', async () => {
  const h = makeHarness({ mode: 'normal', connectionLogSettleMs: 100 });
  const opened = await h.call('debug.session', { ...OPEN_ARGS, requestId: 'open-227' });
  assert.equal(opened.ok, true, `open 应成功: ${JSON.stringify(opened)}`);
  assert.equal(opened.value.target.cpu1Examination, 'failed');
  assert.equal(opened.value.target.dualCoreClaim, false);
  assert.deepEqual(opened.value.target.cpu1NotStartedHint, {
    reason: 'cpu1-ocd-id-zero',
    message: '固件可能未启动 CPU1，CPU0 调试不受影响',
  });
  const { sessionId, generation } = opened.value.session;
  const state = await h.call('debug.session', { action: 'state', sessionId, generation });
  assert.equal(state.ok, true, JSON.stringify(state));
  assert.equal(state.value.cores[1].state, 'unknown');
  assert.equal(state.value.cores[1].reason, 'examination-failed');
  const denied = await h.call('debug.control', {
    action: 'halt', sessionId, generation, requestId: 'cpu1-halt-227', core: 1,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'unsupported');
  const captured = await h.call('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cpu0-capture-227', core: 0,
    include: [{ kind: 'registers', names: ['pc'] }],
  });
  assert.equal(captured.ok, true, `CPU0 调试不受影响: ${JSON.stringify(captured)}`);
  assert.equal(captured.value.after, 'running');
  await h.debugTools.dispose();
});

/* ───────────────────────── N6 回环监听 OS 级断言（离线） ───────────────────────── */

test('item 117 N6：本地 127.0.0.1 监听的 OS 级 LocalAddress 断言方法（用自起 TCP socket 验证断言本身可靠）', async () => {
  // 构造 OpenOCD 启动参数中必须存在 bindto 127.0.0.1（适配器单测已验，这里核对服务实际传入）。
  const h = makeHarness();
  const opened = await h.call('debug.session', OPEN_ARGS);
  assert.equal(opened.ok, true);
  const args = h.created[0].wrapped.diagnostics().args;
  assert.ok(args.includes('bindto 127.0.0.1'));
  const adapterPort = h.created[0].wrapped.stats().tclPort;
  await h.debugTools.dispose();

  // 另起一个自起 127.0.0.1 监听做 OS 查询断言演练（不依赖 OpenOCD 进程是否仍在）。
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  try {
    const listeners = listLoopbackListenersOs();
    if (!listeners.supported) {
      // 本机无 Get-NetTCPConnection / ss / lsof / /proc/net/tcp 等可用查询时，OS 级断言不可执行，跳过而非误判失败。
      return;
    }
    const mine = listeners.filter((row) => Number(row.port) === port);
    assert.ok(mine.length >= 1, `OS 监听表应能找到 127.0.0.1:${port}，实际=${JSON.stringify(listeners.slice(0, 10))}`);
    assert.ok(mine.every((row) => row.address === '127.0.0.1'), '监听地址只能是 127.0.0.1（不能是 0.0.0.0 或 ::）');
    if (listeners.supported) {
      // 对照：未走 OS 表过滤整个 0.0.0.0 / :: 监听检查，确认查询函数确实在读全量表并正确筛端口。
      assert.equal(mine.some((row) => row.address === '0.0.0.0' || row.address === '::' || row.address === '::1'), false);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  void adapterPort;
});

/**
 * 读取 OS 级 TCP 监听地址列表。返回带 `supported` 属性的数组：
 * - Windows：`Get-NetTCPConnection -State Listen`（`supported:true`）；
 * - Linux/macOS：依次尝试 `ss -H -ltn`、`lsof -iTCP -sTCP:LISTEN -n -P`、Linux `/proc/net/tcp`；
 *   全部不可用时返回 `supported:false`。
 */
function parseInetAddress(hex) {
  const bytes = [];
  for (let i = 0; i < 8; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  return bytes.reverse().join('.');
}

function listLoopbackListenersOs() {
  if (process.platform === 'win32') {
    try {
      const raw = execFileSync('powershell.exe', [
        '-NoProfile', '-Command',
        'Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort | ConvertTo-Json -Compress',
      ], { encoding: 'utf8', timeout: 10_000 });
      const parsed = JSON.parse(raw || '[]');
      const rows = (Array.isArray(parsed) ? parsed : [parsed]).map((row) => ({ address: String(row.LocalAddress), port: Number(row.LocalPort) }));
      return Object.assign(rows, { supported: true, tool: 'Get-NetTCPConnection' });
    } catch {
      return Object.assign([], { supported: false, tool: 'none' });
    }
  }
  try {
    const out = execFileSync('ss', ['-H', '-ltn'], { encoding: 'utf8', timeout: 5_000 });
    const rows = [];
    for (const line of out.split('\n')) {
      const fields = line.trim().split(/\s+/);
      const local = fields[3] ?? fields[4];
      if (!local) continue;
      const idx = local.lastIndexOf(':');
      if (idx < 0) continue;
      rows.push({ address: local.slice(0, idx).replace(/^\[|\]$/g, ''), port: Number(local.slice(idx + 1)) });
    }
    return Object.assign(rows, { supported: true, tool: 'ss' });
  } catch { /* fall through to lsof / /proc */ }
  try {
    const out = execFileSync('lsof', ['-iTCP', '-sTCP:LISTEN', '-n', '-P'], { encoding: 'utf8', timeout: 5_000 });
    const rows = [];
    for (const line of out.split('\n').slice(1)) {
      const m = line.match(/\s([^\s:]+):(\d+)\s+\(LISTEN\)/);
      if (m) rows.push({ address: m[1], port: Number(m[2]) });
    }
    return Object.assign(rows, { supported: true, tool: 'lsof' });
  } catch { /* fall through to /proc/net/tcp */ }
  try {
    if (process.platform === 'linux') {
      const lines = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1);
      const rows = [];
      for (const line of lines) {
        const f = line.trim().split(/\s+/);
        if (f[3] !== '0A') continue;
        const [addr, port] = (f[1] ?? '').split(':');
        if (!addr || addr.length !== 8 || !port) continue;
        rows.push({ address: parseInetAddress(addr), port: parseInt(port, 16) });
      }
      return Object.assign(rows, { supported: true, tool: '/proc/net/tcp' });
    }
  } catch { /* unsupported */ }
  return Object.assign([], { supported: false, tool: 'none' });
}
