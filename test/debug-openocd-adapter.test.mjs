import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import {
  DEBUG_OPENOCD_RESPONSE_LIMIT_BYTES,
  DEBUG_OPENOCD_STARTUP_TIMEOUT_MS,
  buildOpenOcdArgs,
  createOpenOcdAdapter,
  tclScriptFor,
} from '../host/debug-openocd-adapter.js';
import { createDebugSession } from '../host/debug-session.js';
import { SERVICE_ERROR_PREFIXES } from '../host/operation-result.js';

/**
 * D4：真实子进程 + 真实 localhost socket 的假 OpenOCD。只验证适配器边界：
 * 启动参数、Tcl 端口解析、halt/reg/resume、超时/畸形/超长/崩溃/端口占用/关闭回收。
 * 不连接真实工具、探针、串口或板。
 */

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const isDomainCode = (code) => SERVICE_ERROR_PREFIXES.some((prefix) => code.startsWith(prefix));
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

const created = new Set();
after(async () => {
  // 失败断言也要收尾：否则假工具子进程会让测试进程一直存活。
  for (const adapter of created) await adapter.close().catch(() => {});
});

const adapterFor = (mode, { env: envOverride = {}, ...options } = {}) => {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: mode, ...envOverride },
    requestTimeoutMs: 1_000,
    startupTimeoutMs: 5_000,
    connectTimeoutMs: 1_000,
    closeGraceMs: 500,
    killWaitMs: 2_000,
    ...options,
  });
  created.add(adapter);
  return adapter;
};

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function until(predicate, label, timeoutMs = 3_000) {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

const connectResult = (port) => new Promise((resolve) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const timer = setTimeout(() => { socket.destroy(); resolve('timeout'); }, 1_500);
  socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve('open'); });
  socket.once('error', (error) => { clearTimeout(timer); resolve(error?.code ?? 'error'); });
});

test('D4 适配器：OpenOCD 参数用数组、Tcl 端口自动选择不是禁用、无会话时零进程', async () => {
  const args = buildOpenOcdArgs({ scriptsDir: 'C:\\Espressif\\openocd\\share\\openocd\\scripts' });
  assert.deepEqual(args.slice(0, 2), ['-s', 'C:\\Espressif\\openocd\\share\\openocd\\scripts']);
  for (const pair of [
    ['gdb_port disabled'],
    ['telnet_port disabled'],
    ['tcl_port 0'],
    ['bindto 127.0.0.1'],
  ]) {
    const index = args.indexOf(pair[0]);
    assert.ok(index > 0 && args[index - 1] === '-c', `缺少 -c ${pair[0]}`);
  }
  assert.equal(args[args.indexOf('-f') + 1], 'board/esp32s3-builtin.cfg');
  assert.equal(args.includes('shell'), false);

  const idle = adapterFor('normal');
  assert.deepEqual(
    { processes: idle.stats().processes, listeners: idle.stats().listeners, pending: idle.stats().pending, timers: idle.stats().timers },
    { processes: 0, listeners: 0, pending: 0, timers: 0 },
    '没有 open 时不得有进程/监听/在途/计时器',
  );
  const closed = await idle.close();
  assert.equal(closed.ok, true);
  assert.equal(idle.stats().processes, 0);
});

test('共享适配器：open 解析实际 Tcl 端口/MAC/targets；capture 完成 halt→reg→resume；close 归零且端口不再监听', async () => {
  const adapter = adapterFor('normal');
  const opened = await adapter.request({ id: 'open-1', operationId: 'op-d4-open', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.source, 'openocd');
  assert.equal(opened.value.toolVersion, 'v0.12.0-esp32-20240318');
  assert.equal(opened.value.mac, 'CC:68:C7:8D:B4:0C');
  assert.equal(opened.value.deviceId, 'esp32s3:CC:68:C7:8D:B4:0C');
  assert.equal(opened.value.endpointLocator, 'usb-jtag://303A:1001/CC:68:C7:8D:B4:0C');
  assert.equal(opened.value.cpu0Reachable, true);
  assert.equal(opened.value.cpu0Examined, true);
  assert.equal(opened.value.cpu1Examination, 'failed');
  assert.equal(opened.value.dualCoreClaim, false, 'CPU1 未确认，不声称双核');
  assert.deepEqual(opened.value.resetCause, { code: 21, text: 'USB UART reset' });
  assert.equal(opened.value.haltedDuringConnect, true);
  assert.equal(opened.value.haltedPc, '0x42015a50');
  assert.equal(opened.value.startup.waitedForExam, true);
  const startupLog = adapter.output().stderr;
  const examAt = startupLog.indexOf('[esp32s3.cpu0] Examination succeed');
  const targetsAt = startupLog.indexOf('[fake] cmd targets examined=1');
  assert.ok(examAt >= 0 && targetsAt > examAt, 'targets 必须在 examination 之后发送');
  assert.equal(startupLog.includes('cmd targets examined=0'), false, '适配器不得在 examination 前发 targets');
  assert.ok(Number.isInteger(opened.value.tclPort) && opened.value.tclPort > 0);
  assert.ok(Number.isInteger(opened.value.pid));
  assert.equal(adapter.stats().processes, 1);
  assert.equal(adapter.stats().listeners, 1);
  assert.equal(await connectResult(opened.value.tclPort), 'open', '运行中 Tcl 端口只在 127.0.0.1 上可连');

  const captured = await adapter.request({
    id: 'capture-1',
    operationId: 'op-d4-run',
    method: 'capture',
    params: { registers: ['pc', 'ps', 'a1'] },
  });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.equal(captured.value.before, 'running');
  assert.equal(captured.value.after, 'running');
  assert.equal(captured.value.restore, 'resumed');
  assert.equal(captured.value.captureStatus, 'complete');
  assert.deepEqual(captured.value.capture.registers, {
    pc: '0x42015a2b',
    ps: '0x00060920',
    a1: '0x3fcdb1a0',
  });
  assert.match(adapter.output().stderr, /\[fake\] cmd halt/);
  assert.match(adapter.output().stderr, /\[fake\] cmd reg pc/);
  assert.match(adapter.output().stderr, /\[fake\] cmd resume/);
  // v1.3：旧 D4 壳入口的 probe/status 专用方法已删除，五工具共享方法才可用。
  for (const legacyMethod of ['probe', 'status']) {
    const legacy = await adapter.request({ id: `${legacyMethod}-1`, operationId: `op-${legacyMethod}`, method: legacyMethod });
    assert.equal(legacy.ok, false);
    assert.equal(legacy.error.code, 'session/validation-failed');
    assert.equal(legacy.error.details.reason, 'unknown-method');
  }

  const pid = opened.value.pid;
  const port = opened.value.tclPort;
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.value.closed, true);
  assert.deepEqual(
    { processes: adapter.stats().processes, listeners: adapter.stats().listeners, pending: adapter.stats().pending, timers: adapter.stats().timers },
    { processes: 0, listeners: 0, pending: 0, timers: 0 },
  );
  await until(() => !pidAlive(pid), 'tool process exit');
  await until(async () => (await connectResult(port)) !== 'open', 'tcl listener gone');
});

test('item 227：cpu0 Unexpected OCD_ID 日志不得污染 cpu1Examination 判定', async () => {
  const adapter = adapterFor('cpu0-ocd-id-decoy', { connectionLogSettleMs: 100 });
  const opened = await adapter.request({ id: 'open-cpu0-decoy', operationId: 'op-cpu0-decoy', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.cpu1Examination, 'not-observed', 'cpu0 的 Unexpected OCD_ID 不得把 cpu1 判成 failed');
  assert.equal(opened.value.dualCoreClaim, false);
  assert.equal('cpu1NotStartedHint' in opened.value, false);
  const evidence = adapter.diagnostics().evidence;
  assert.equal(evidence.cpu1Examination, 'not-observed');
  assert.equal(evidence.cpu1OcdIdZero, false);
  await adapter.close();
});

test('item 227：open 在 cpu1 failed 且 OCD_ID=0 形态时附 cpu1NotStartedHint，判定与双核声明不变', async () => {
  const adapter = adapterFor('normal', { connectionLogSettleMs: 100 });
  const opened = await adapter.request({ id: 'open-cpu1-hint', operationId: 'op-cpu1-hint', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.cpu1Examination, 'failed');
  assert.equal(opened.value.dualCoreClaim, false);
  assert.deepEqual(opened.value.cpu1NotStartedHint, {
    reason: 'cpu1-ocd-id-zero',
    message: '固件可能未启动 CPU1，CPU0 调试不受影响',
  });
  assert.equal(opened.value.connectionEvidence.cpu1Examination, 'failed');
  assert.equal(adapter.diagnostics().evidence.cpu1OcdIdZero, true);
  await adapter.close();
});

test('item 227：CPU1 Examination failed 但无 OCD_ID=0 形态时不附 cpu1NotStartedHint', async () => {
  const adapter = adapterFor('cpu1-exam-failed-only', { connectionLogSettleMs: 100 });
  const opened = await adapter.request({ id: 'open-cpu1-failed-only', operationId: 'op-cpu1-failed-only', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.cpu1Examination, 'failed');
  assert.equal(opened.value.dualCoreClaim, false);
  assert.equal('cpu1NotStartedHint' in opened.value, false);
  assert.equal(adapter.diagnostics().evidence.cpu1OcdIdZero, false);
  await adapter.close();
});

test('item 227 复审：OCD_ID 字段分块为 0000+0001（非零）时不附 cpu1NotStartedHint', async () => {
  const adapter = adapterFor('cpu1-ocd-id-split', {
    connectionLogSettleMs: 100,
    env: { FAKE_OCD_ID_VALUE: '00000001' },
  });
  const opened = await adapter.request({ id: 'open-ocd-split-nonzero', operationId: 'op-ocd-split-nonzero', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.cpu1Examination, 'failed');
  assert.equal(opened.value.dualCoreClaim, false);
  assert.equal('cpu1NotStartedHint' in opened.value, false, '完整值 00000001 非零，不得在首块 0000 处误锁存');
  assert.equal(adapter.diagnostics().evidence.cpu1OcdIdZero, false);
  await adapter.close();
});

test('item 227 复审：OCD_ID 字段分块为 0000+0000（全零）时附 cpu1NotStartedHint', async () => {
  const adapter = adapterFor('cpu1-ocd-id-split', {
    connectionLogSettleMs: 100,
    env: { FAKE_OCD_ID_VALUE: '00000000' },
  });
  const opened = await adapter.request({ id: 'open-ocd-split-zero', operationId: 'op-ocd-split-zero', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.cpu1Examination, 'failed');
  assert.equal(opened.value.dualCoreClaim, false);
  assert.deepEqual(opened.value.cpu1NotStartedHint, {
    reason: 'cpu1-ocd-id-zero',
    message: '固件可能未启动 CPU1，CPU0 调试不受影响',
  });
  assert.equal(adapter.diagnostics().evidence.cpu1OcdIdZero, true);
  await adapter.close();
});

test('item 227 复审：单块非零 OCD_ID 不附 cpu1NotStartedHint', async () => {
  const adapter = adapterFor('cpu1-ocd-id-single-nonzero', { connectionLogSettleMs: 100 });
  const opened = await adapter.request({ id: 'open-ocd-single-nonzero', operationId: 'op-ocd-single-nonzero', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.cpu1Examination, 'failed');
  assert.equal(opened.value.dualCoreClaim, false);
  assert.equal('cpu1NotStartedHint' in opened.value, false);
  assert.equal(adapter.diagnostics().evidence.cpu1OcdIdZero, false);
  await adapter.close();
});

test('D4 适配器：halt 超时按统一期限终态返回，链路废弃、进程回收，晚到回应不会变成下一条的成功', async () => {
  const adapter = adapterFor('late-halt', { requestTimeoutMs: 80, env: { FAKE_LATE_MS: '500' } });
  const opened = await adapter.request({ id: 'open-late', operationId: 'op-late-open', method: 'open' });
  assert.equal(opened.ok, true);
  const pid = opened.value.pid;
  const capture = await adapter.request({
    id: 'capture-late',
    operationId: 'op-late-run',
    method: 'capture',
    params: { registers: ['pc'] },
    timeoutMs: 80,
  });
  assert.equal(capture.ok, false);
  assert.equal(capture.timeout, true);
  assert.equal(capture.error.code, 'session/aborted');
  assert.equal(isDomainCode(capture.error.code), true);
  assert.equal(capture.error.details.operationId, 'op-late-run');
  assert.equal(adapter.stats().targetStateUnknown, true, 'halt 在途超时，目标状态不能假装已知');
  await until(() => adapter.stats().processes === 0, 'tool killed after timeout');
  const after = await adapter.request({ id: 'after-late', operationId: 'op-after-late', method: 'state' });
  assert.equal(after.ok, false, '超时后的旧链接不能继续成功');
  assert.equal(isDomainCode(after.error.code), true);
  await sleep(600);
  assert.equal(adapter.stats().pending, 0);
  await adapter.close();
  await until(() => !pidAlive(pid), 'pid gone');
});

test('D4 适配器：畸形/超长响应映射到既有族并废弃链接', async () => {
  const bad = adapterFor('malformed-reg');
  const badOpen = await bad.request({ id: 'open-bad', method: 'open' });
  assert.equal(badOpen.ok, true);
  const badCapture = await bad.request({
    id: 'capture-bad', operationId: 'op-bad', method: 'capture', params: { registers: ['pc'] },
  });
  assert.equal(badCapture.ok, false);
  assert.equal(isDomainCode(badCapture.error.code), true);
  assert.equal(bad.stats().malformedResponses, 1);
  await until(() => bad.stats().processes === 0, '畸形响应废弃链路后进程回收');
  await bad.close();

  const oversize = adapterFor('oversize');
  const big = await oversize.request({ id: 'open-big', operationId: 'op-big', method: 'open' });
  assert.equal(big.ok, false);
  assert.equal(big.error.code, 'device/unsupported');
  assert.equal(big.error.details.reason, 'tcl-response-too-large');
  assert.equal(DEBUG_OPENOCD_RESPONSE_LIMIT_BYTES, 64 * 1024);
  await until(() => oversize.stats().processes === 0, 'oversize tool killed');
  await oversize.close();
});

test('D4 适配器：端口占用/工具缺失/版本不符/未 examine/无 MAC/无端口 都回既有族并清理进程', async () => {
  const busy = adapterFor('bind-fail');
  const busyResult = await busy.request({ id: 'busy', method: 'open' });
  assert.equal(busyResult.ok, false);
  assert.equal(busyResult.error.code, 'device/busy');
  assert.equal(busyResult.error.details.reason, 'tcl-port-busy');
  await busy.close();

  const missing = createOpenOcdAdapter({
    command: process.platform === 'win32' ? 'C:\\no-such-dir\\openocd.exe' : '/no-such-dir/openocd',
    scriptsDir: process.cwd(),
    startupTimeoutMs: 500,
    requestTimeoutMs: 300,
  });
  const missingResult = await missing.request({ id: 'missing', method: 'open' });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.error.code, 'device/unsupported');
  assert.equal(missingResult.error.details.reason, 'tool-missing');
  const missingClosed = await missing.close();
  assert.equal(missingClosed.ok, true, 'spawn 失败后 close 必须视为已退出');
  assert.equal(missing.stats().processes, 0);

  const version = adapterFor('version-mismatch', { env: { FAKE_OPENOCD_VERSION: 'v9.9.9-fake' } });
  const versionResult = await version.request({ id: 'version', method: 'open' });
  assert.equal(versionResult.ok, false);
  assert.equal(versionResult.error.code, 'device/unsupported');
  assert.equal(versionResult.error.details.reason, 'tool-version-mismatch');
  await until(() => version.stats().processes === 0, 'version-mismatch tool killed');
  await version.close();

  const noExamine = adapterFor('no-examine', { startupTimeoutMs: 300 });
  const noExamineResult = await noExamine.request({ id: 'no-examine', method: 'open' });
  assert.equal(noExamineResult.ok, false);
  assert.equal(noExamineResult.error.code, 'device/target-absent');
  assert.equal(noExamineResult.error.details.reason, 'cpu0-not-examined');
  await until(() => noExamine.stats().processes === 0, 'no-examine tool killed');
  await noExamine.close();

  const noSerial = adapterFor('no-serial', { startupTimeoutMs: 300 });
  const noSerialResult = await noSerial.request({ id: 'no-serial', method: 'open' });
  assert.equal(noSerialResult.ok, false);
  assert.equal(noSerialResult.error.code, 'device/outcome-unknown');
  assert.equal(noSerialResult.error.details.reason, 'identity-missing');
  await until(() => noSerial.stats().processes === 0, 'no-serial tool killed');
  await noSerial.close();

  const noPort = adapterFor('no-port', { startupTimeoutMs: 150 });
  const noPortResult = await noPort.request({ id: 'no-port', method: 'open' });
  assert.equal(noPortResult.ok, false);
  assert.equal(noPortResult.error.code, 'device/outcome-unknown');
  assert.equal(noPortResult.error.details.reason, 'tcl-port-timeout');
  await until(() => noPort.stats().processes === 0, 'no-port tool killed');
  await noPort.close();
});

test('D4 适配器 B1：真实启动顺序 port-before-examine 0/100/400ms 都要等 examination', async () => {
  for (const delay of [0, 100, 400]) {
    const adapter = adapterFor('port-before-examine', {
      env: { FAKE_EXAMINE_DELAY_MS: String(delay) },
      connectionLogSettleMs: 100,
    });
    const started = Date.now();
    const opened = await adapter.request({
      id: `open-pbe-${delay}`, operationId: `op-pbe-${delay}`, method: 'open',
    });
    const elapsed = Date.now() - started;
    assert.equal(opened.ok, true, `${delay}ms: ${JSON.stringify(opened)}`);
    assert.equal(opened.value.cpu0Examined, true);
    assert.equal(opened.value.startup.waitedForExam, true);
    assert.ok(opened.value.startup.waitMs >= delay - 10, `waitMs ${opened.value.startup.waitMs} < ${delay}`);
    assert.ok(elapsed >= delay - 10, `elapsed ${elapsed} < ${delay}`);
    const log = adapter.output().stderr;
    const examAt = log.indexOf('[esp32s3.cpu0] Examination succeed');
    const targetsAt = log.indexOf('[fake] cmd targets examined=1');
    assert.ok(examAt >= 0 && targetsAt > examAt, `${delay}ms: targets 必须在 examination 后\n${log.slice(-800)}`);
    assert.equal(log.includes('cmd targets examined=0'), false, `${delay}ms: targets 在 examination 前发出`);
    await adapter.close();
  }
});

test('D4 适配器 B1：examination 超过启动期限回 cpu0-not-examined 并清理', async () => {
  const adapter = adapterFor('port-before-examine', {
    startupTimeoutMs: 150,
    env: { FAKE_EXAMINE_DELAY_MS: '1000' },
  });
  const result = await adapter.request({ id: 'open-pbe-timeout', operationId: 'op-pbe-timeout', method: 'open' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/target-absent');
  assert.equal(result.error.details.reason, 'cpu0-not-examined');
  assert.equal(result.error.details.operationId, 'op-pbe-timeout');
  await until(() => adapter.stats().processes === 0, 'examination timeout tool killed');
  const closed = await adapter.close();
  assert.equal(closed.ok, true);
  assert.equal(adapter.stats().timers, 0);
});

test('D4 适配器 B2：targets 之后 300ms 的 halt/Reset cause 会被锁存', async () => {
  const adapter = adapterFor('late-connection-logs', {
    connectionLogSettleMs: 700,
    env: { FAKE_LATE_LOGS_MS: '300' },
  });
  const opened = await adapter.request({ id: 'open-late-logs', operationId: 'op-late-logs', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.haltedDuringConnect, true);
  assert.equal(opened.value.haltedPc, '0x42015a50');
  assert.deepEqual(opened.value.resetCause, { code: 21, text: 'USB UART reset' });
  assert.equal(opened.value.startup.connectionLogsObserved, true);
  assert.ok(opened.value.startup.connectionLogSettleMs >= 250, `settle ${opened.value.startup.connectionLogSettleMs}`);
  const log = adapter.output().stderr;
  const targetsAt = log.indexOf('[fake] cmd targets examined=1');
  const haltedAt = log.indexOf('Target halted');
  assert.ok(targetsAt >= 0 && haltedAt > targetsAt, 'halt 日志应在 targets 之后');
  await sleep(800);
  assert.equal(adapter.diagnostics().evidence.haltedDuringConnect, true, '锁存的 halt 证据不能被尾巴淘汰');
  assert.deepEqual(adapter.diagnostics().evidence.resetCause, { code: 21, text: 'USB UART reset' });
  await adapter.close();
});

test('D4 适配器 B2：settle 窗口之后到达的连接日志仍会被持续扫描锁存', async () => {
  const adapter = adapterFor('late-connection-logs', {
    connectionLogSettleMs: 100,
    env: { FAKE_LATE_LOGS_MS: '400' },
  });
  const opened = await adapter.request({ id: 'open-late-after-settle', operationId: 'op-late-after-settle', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.startup.connectionLogsObserved, false, '100ms settle 不应看到 400ms 的日志');
  assert.equal(opened.value.haltedDuringConnect, false);
  await sleep(700);
  const evidence = adapter.diagnostics().evidence;
  assert.equal(evidence.haltedDuringConnect, true, 'open 之后的连接日志必须持续扫描');
  assert.deepEqual(evidence.resetCause, { code: 21, text: 'USB UART reset' });
  assert.equal(evidence.haltedPc, '0x42015a50');
  await adapter.close();
});

test('D4 适配器 N7：crash-on-open 回 tool-crashed，close 视为已退出', async () => {
  const adapter = adapterFor('crash-on-open');
  const result = await adapter.request({ id: 'open-crash', operationId: 'op-open-crash', method: 'open' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  // 进程退出与 socket 关闭谁先到达由 OS 调度决定；两者都要如实归到既有族。
  assert.ok(
    ['tool-crashed', 'tcl-link-closed'].includes(result.error.details.reason),
    `unexpected crash reason: ${result.error.details.reason}`,
  );
  await until(() => adapter.stats().processes === 0, 'crash-on-open tool exited');
  const closed = await adapter.close();
  assert.equal(closed.ok, true);
});

test('D4 适配器 N7：no-connect-halt 不伪造 halt/Reset cause', async () => {
  const adapter = adapterFor('no-connect-halt', { connectionLogSettleMs: 100 });
  const opened = await adapter.request({ id: 'open-no-halt', operationId: 'op-open-no-halt', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.haltedDuringConnect, false);
  assert.equal(opened.value.haltedPc, null);
  assert.equal(opened.value.resetCause, null);
  assert.equal(opened.value.startup.connectionLogsObserved, false);
  await adapter.close();
});

test('D4 适配器：关闭不配合 shutdown 的工具仍有界回收；进程树（含孙进程）整棵回收且不误杀别的适配器', async () => {
  const stubborn = adapterFor('no-shutdown');
  const stubbornOpen = await stubborn.request({ id: 'open-stubborn', method: 'open' });
  assert.equal(stubbornOpen.ok, true);
  const stubbornPid = stubbornOpen.value.pid;
  const started = Date.now();
  const stubbornClose = await stubborn.close();
  const elapsed = Date.now() - started;
  assert.equal(stubbornClose.ok, true, JSON.stringify(stubbornClose));
  assert.ok(elapsed < 3_000, `close must be bounded, took ${elapsed}ms`);
  await until(() => !pidAlive(stubbornPid), 'stubborn pid gone');

  const tree = adapterFor('child');
  const other = adapterFor('normal');
  const treeOpen = await tree.request({ id: 'open-tree', method: 'open' });
  const otherOpen = await other.request({ id: 'open-other', method: 'open' });
  assert.equal(treeOpen.ok, true);
  assert.equal(otherOpen.ok, true);
  const childPid = Number(/fake child pid=(\d+)/.exec(tree.output().stderr)?.[1] ?? 0);
  assert.ok(childPid > 0, `fake child pid missing: ${tree.output().stderr.slice(-400)}`);
  await tree.close();
  try {
    await until(() => !pidAlive(treeOpen.value.pid), 'tree parent gone');
    await until(() => !pidAlive(childPid), 'tree grandchild gone');
    assert.equal(pidAlive(otherOpen.value.pid), true, '另一个适配器的进程不受影响');
  } finally {
    // 变异/失败时也别把孙进程留在机器上：断言先跑，清理只做收尾。
    if (pidAlive(childPid)) {
      try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  await other.close();
  await until(() => !pidAlive(otherOpen.value.pid), 'other pid gone');
});

test('D4 适配器：优雅退出后 Job 活跃计数瞬时滞留不得误走强杀/误报关闭超时', async () => {
  // 回归：Windows Job Object 在根进程刚退出时 ActiveProcesses 可能短暂仍返回 1。
  // 旧实现据此直接进入 forceKill（Windows 还会对已退出 pid spawn taskkill /T /F），
  // 高负载下 taskkill 启动耗时会拖过上层 500ms close 预算，日志表现为
  // inFlightDrained/runClosed=true 但 adapterClosed=false（close-timeout）。
  let activeChecks = 0;
  let terminated = 0;
  const tree = {
    async createForPid() { return { ok: true, active: true }; },
    async activeProcesses() {
      activeChecks += 1;
      return activeChecks === 1 ? 1 : 0;
    },
    async terminate() { terminated += 1; return true; },
    async disposeHandle() {},
    async isPidAlive() { return false; },
    stats() {
      return { jobActive: false, jobAssignedRootPid: null, jobHandleOpen: false, jobLastError: null };
    },
  };
  // 放大退出宽限/启动期限，避免高负载机器把夹具自身拖到超时而干扰“瞬时滞留”回归。
  const adapter = adapterFor('normal', {
    closeGraceMs: 5_000,
    startupTimeoutMs: 20_000,
    processTreeFactory: () => tree,
  });
  const opened = await adapter.request({ id: 'open-job-lag', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.ok(activeChecks >= 2, '必须先复核 Job 活跃计数再决定是否强杀');
  assert.equal(adapter.stats().kills, 0, '根进程已优雅退出时瞬时滞留不得计入强杀');
  assert.equal(terminated, 0, '瞬时滞留不是真实残留进程，不得 terminate Job');
});

test('PR #23 派生：Job terminate 等待期间晚到根退出事件不得再对已退出 pid spawn taskkill', async () => {
  // 回归：旧实现在 await processTree.terminate(1) 之前就固定了 knownExited；
  // 若等待期间根进程的 exit 事件才到达，仍会以已退出 pid spawn taskkill /T /F 白等。
  // 用 platform:'win32' + 真实假 OpenOCD（no-shutdown 不配合 shutdown）确定性触发该时序。
  const taskkills = [];
  let terminated = 0;
  let rootPid = null;
  let adapterRef = null;
  const tree = {
    async createForPid(pid) {
      rootPid = pid;
      return { ok: true, active: true };
    },
    async activeProcesses() { return 0; },
    async terminate() {
      terminated += 1;
      if (Number.isInteger(rootPid)) {
        try { process.kill(rootPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      await until(() => adapterRef.stats().processes === 0, 'root exit observed during Job terminate');
      return true;
    },
    async disposeHandle() {},
    async isPidAlive() { return false; },
    stats() {
      return { jobActive: false, jobAssignedRootPid: null, jobHandleOpen: false, jobLastError: null };
    },
  };
  const adapter = adapterFor('no-shutdown', {
    platform: 'win32',
    closeGraceMs: 50,
    killWaitMs: 500,
    processTreeFactory: () => tree,
    spawn: (cmd, args, options) => {
      if (cmd === 'taskkill') {
        taskkills.push(args);
        const killer = new EventEmitter();
        killer.kill = () => {};
        setImmediate(() => killer.emit('close', 0));
        return killer;
      }
      return nodeSpawn(cmd, args, options);
    },
  });
  adapterRef = adapter;
  const opened = await adapter.request({ id: 'open-forcekill-late-exit', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(terminated, 1, '根进程未退出时必须先 terminate Job');
  assert.equal(adapter.stats().kills, 1);
  assert.deepEqual(taskkills, [], '根退出事件在 terminate 等待期间已到达，不得再 spawn taskkill');
});

test('五工具共享 DebugSession.execute：capture 在途 close 取消、cancel 两次幂等、关闭后归零', async () => {
  const adapter = adapterFor('hang-resume');
  const session = createDebugSession({
    sessionId: 'd4-exec',
    projectKey: 'project-a',
    deviceId: 'esp32s3:CC:68:C7:8D:B4:0C',
    source: 'openocd',
    adapter,
    closeTimeoutMs: 3_000,
  });
  const opened = await adapter.request({ id: 'open-exec', method: 'open' });
  assert.equal(opened.ok, true);
  const pid = opened.value.pid;
  const running = session.execute({
    method: 'capture',
    params: { registers: ['pc'] },
    operationId: 'op-d4-exec',
    timeoutMs: 2_000,
  });
  await until(() => /\[fake\] cmd resume/.test(adapter.output().stderr) && adapter.stats().pending === 1, 'capture resume in flight');
  const first = session.cancel({ reason: 'caller', operationId: 'op-d4-exec' });
  const second = session.cancel({ reason: 'caller', operationId: 'op-d4-exec' });
  assert.equal(first.cancelled, true);
  assert.equal(second.cancelled, true);
  assert.equal(second.alreadyRequested, true, '第二次取消是幂等的');
  const terminal = await running;
  assert.equal(terminal.cancelled, true);
  assert.equal(terminal.error.details.operationId, 'op-d4-exec');
  const closed = await session.close({ reason: 'test' });
  assert.equal(closed.ok, true);
  assert.equal(session.summary().state, 'closed');
  assert.equal(adapter.stats().targetStateUnknown, true, 'resume 未确认时不能宣布目标状态已知');
  await until(() => adapter.stats().processes === 0, 'capture close killed process');
  await until(() => !pidAlive(pid), 'pid gone after close');
  assert.deepEqual(
    { timers: session.stats().timers, listeners: session.stats().listeners, pending: session.stats().pending },
    { timers: 0, listeners: 0, pending: 0 },
  );
  const phases = session.read({ cursor: 0 }).entries.map((entry) => entry.phase);
  assert.ok(phases.includes('cancel-requested'));
  assert.ok(phases.includes('cancelled'));
});

test('D4 Tcl 分帧：每个命令都以 0x1A 结尾，结果前缀固定', () => {
  const script = tclScriptFor('reg pc');
  assert.match(script, /catch \{reg pc\} __skylight_err/);
  assert.match(script, /##SKYLIGHT-OK:/);
  assert.match(script, /##SKYLIGHT-ERR:/);
  assert.equal(script.includes('\x1a'), false, '分帧字节由发送路径统一追加');
});

test('item 117 R1：crash-during-settle —— settle 窗口内工具退出回 tool-crashed，不登记 ok，资源清理归零', async () => {
  const adapter = adapterFor('crash-during-settle', {
    connectionLogSettleMs: 600,
    env: { FAKE_SETTLE_FAIL_MS: '120' },
  });
  const result = await adapter.request({ id: 'crash-settle', operationId: 'op-crash-settle', method: 'open' });
  assert.equal(result.ok, false, `settle 内崩溃不得返回 ok:true: ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.equal(result.error.details.reason, 'tool-crashed');
  assert.equal(result.error.details.operationId, 'op-crash-settle');
  await until(() => adapter.stats().processes === 0, 'crash-during-settle process gone');
  const pid = adapter.stats().pid;
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.deepEqual(
    { processes: adapter.stats().processes, listeners: adapter.stats().listeners, pending: adapter.stats().pending, timers: adapter.stats().timers },
    { processes: 0, listeners: 0, pending: 0, timers: 0 },
  );
  await until(() => !pidAlive(pid), 'crash-during-settle pid gone');
});

test('item 117 R1：link-drop-settle —— settle 窗口内 Tcl 断链回 tcl-link-closed，回收进程且不返回 ok:true', async () => {
  const adapter = adapterFor('link-drop-settle', {
    connectionLogSettleMs: 600,
    env: { FAKE_SETTLE_FAIL_MS: '120' },
  });
  const result = await adapter.request({ id: 'link-drop-settle', operationId: 'op-link-drop-settle', method: 'open' });
  assert.equal(result.ok, false, `settle 内断链不得返回 ok:true: ${JSON.stringify(result)}`);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.ok(['tcl-link-closed', 'tcl-link-failed', 'tool-crashed'].includes(result.error.details.reason), JSON.stringify(result.error.details));
  assert.equal(result.error.details.operationId, 'op-link-drop-settle');
  await until(() => adapter.stats().processes === 0, 'link-drop-settle tool killed');
  const closed = await adapter.close();
  assert.equal(closed.ok, true);
  assert.deepEqual(
    { processes: adapter.stats().processes, listeners: adapter.stats().listeners, pending: adapter.stats().pending, timers: adapter.stats().timers },
    { processes: 0, listeners: 0, pending: 0, timers: 0 },
  );
});

test('item 117 R1：open 返回前的零延时窗口复核也不漏掉 settle 刚结束时死亡的工具', async () => {
  const adapter = adapterFor('crash-during-settle', {
    connectionLogSettleMs: 150,
    env: { FAKE_SETTLE_FAIL_MS: '30' },
  });
  const result = await adapter.request({ id: 'early-crash-settle', operationId: 'op-early-crash', method: 'open' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  await adapter.close();
  assert.equal(adapter.stats().processes, 0);
});

test('item 117 R3：open 窗口内的连接 halt 锁存为 connection 证据，后续 capture/halt 的 halt 只记 haltObserved', async () => {
  const adapter = adapterFor('no-connect-halt', { connectionLogSettleMs: 100 });
  const opened = await adapter.request({ id: 'open-r3', operationId: 'op-open-r3', method: 'open' });
  assert.equal(opened.ok, true);
  assert.equal(opened.value.haltedDuringConnect, false, 'no-connect-halt 不应有连接期 halt');
  assert.equal(adapter.diagnostics().evidence.haltedDuringConnect, false);

  // open 之后：先发命令再打印 Target halted 日志 → 属于命令阶段 halt，不得写成 connection halt。
  const halted = await adapter.request({ id: 'halt-r3', method: 'halt' });
  assert.equal(halted.ok, true, JSON.stringify(halted));
  const evidence = adapter.diagnostics().evidence;
  assert.equal(evidence.haltedDuringConnect, false, '命令阶段 halt 不得污染 haltedDuringConnect');
  assert.equal(evidence.haltedPc, null, '命令阶段 halt 不得污染 connection haltedPc');
  assert.equal(evidence.haltObserved, true, '窗口后观测到的 halt 应记入 haltObserved');
  assert.equal(evidence.haltObservedPc, '0x42015a2b');
  await adapter.close();
});

test('item 117 R3：既有 B2 连接期晚到日志（未发 halt/capture 前）仍归连接期证据；服务层六轴口径一致', async () => {
  const adapter = adapterFor('late-connection-logs', {
    connectionLogSettleMs: 100,
    env: { FAKE_LATE_LOGS_MS: '350' },
  });
  const opened = await adapter.request({ id: 'open-b2', method: 'open' });
  assert.equal(opened.ok, true);
  assert.equal(opened.value.haltedDuringConnect, false, 'open 快照按 settle 窗口如实记 false（不伪造）');
  // 在没有任何命令发出前等到连接期日志（350ms）到达，仍属于连接期证据。
  await sleep(600);
  const evidence = adapter.diagnostics().evidence;
  assert.equal(evidence.haltedDuringConnect, true, '尚未执行 halt/capture 前到达的连接日志仍归 connection 证据');
  assert.equal(evidence.haltedPc, '0x42015a50');
  await adapter.close();
});

test('item 117 N4：Windows 父进程先退留下脱离孙进程（taskkill /T 失效场景）由 Job Object 整棵回收', { skip: process.platform !== 'win32' }, async () => {
  const adapter = adapterFor('orphan-grandchild', { closeGraceMs: 500 });
  const result = await adapter.request({ id: 'open-orphan-tree', method: 'open' });
  // 根进程在 open 的 settle 前（targets 后）优雅退出，留下脱离孙进程 → open 必须失败（R1），
  // 且清理路径仍要把 Job 里的脱离孙进程回收干净，不留孤儿。
  const orphanPid = Number(/orphan grandchild pid=(\d+)/.exec(adapter.output().stderr)?.[1] ?? 0);
  assert.ok(orphanPid > 0, `孤儿孙进程 pid 应已打印: ${adapter.output().stderr.slice(-500)}`);
  assert.equal(result.ok, false, `父进程退出后 open 不得 ok:true: ${JSON.stringify(result)}`);
  const jobApi = adapter.stats();
  assert.equal(jobApi.jobAssignedRootPid !== null, true, 'Windows 下应已把根进程放入 Job Object');
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  await until(async () => !(await pidReallyAlive(orphanPid)), `orphan grandchild ${orphanPid} reclaimed`, 5_000);
  assert.equal(adapter.stats().processes, 0);
  assert.equal(adapter.stats().jobHandleOpen, false);
});

test('item 117 N4 对照：未挂 Job 的脱离孙进程在父退出后确实存活，且可被显式回收', { skip: process.platform !== 'win32' }, async () => {
  // 独立直接起根进程（不经适配器），证明测试夹具的“父先退、脱离孙存活”前提成立，
  // 从而上面适配器用例的回收断言不是“孙本来就死了”的假阳性。
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [FIXTURE, '-s', process.cwd(), '-c', 'gdb_port disabled', '-c', 'telnet_port disabled', '-c', 'tcl_port 0', '-c', 'bindto 127.0.0.1', '-f', 'board/esp32s3-builtin.cfg'], {
    env: { ...process.env, FAKE_OPENOCD_MODE: 'orphan-grandchild' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d.toString(); });
  await until(() => /Listening on port (\d+) for tcl connections/.test(err), 'control orphan root listening');
  const port = Number(/Listening on port (\d+) for tcl connections/.exec(err)[1]);
  const sock = net.connect({ host: '127.0.0.1', port });
  sock.on('error', () => {});
  await new Promise((resolve) => sock.once('connect', resolve));
  sock.write(`${tclScriptFor('targets')}${'\x1a'}`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`orphan root did not exit\n${err}`)), 8000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
  try { sock.destroy(); } catch { /* closed */ }
  const orphanPid = Number(/orphan grandchild pid=(\d+)/.exec(err)?.[1] ?? 0);
  assert.ok(orphanPid > 0, err);
  await sleep(500);
  try {
    assert.equal(await pidReallyAlive(orphanPid), true, '未挂 Job 时脱离孙进程在父退出后仍存活');
  } finally {
    try { process.kill(orphanPid, 'SIGKILL'); } catch { /* ignore */ }
  }
  await until(async () => !(await pidReallyAlive(orphanPid)), 'manual cleanup of control orphan');
});

test('item 243 PR-1 适配器：resume waitForHalt 等待断点命中并回读 PC，step 保持 halted', async () => {
  const adapter = adapterFor('bp-hit-delayed');
  const opened = await adapter.request({ id: 'bp-open', operationId: 'op-bp-open', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const halted = await adapter.request({ id: 'bp-halt', operationId: 'op-bp-halt', method: 'halt' });
  assert.equal(halted.ok, true, JSON.stringify(halted));

  const first = await adapter.request({
    id: 'bp-first', operationId: 'op-bp-first', method: 'breakpoint-set',
    params: { address: '0x42000000', length: 4, type: 'hw' },
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.value.listed, true);
  const second = await adapter.request({
    id: 'bp-second', operationId: 'op-bp-second', method: 'breakpoint-set',
    params: { address: '0x42000040', length: 4, type: 'hw' },
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  const removedFirst = await adapter.request({
    id: 'bp-remove-first', operationId: 'op-bp-remove-first', method: 'breakpoint-remove',
    params: { address: '0x42000000' },
  });
  assert.equal(removedFirst.ok, true, JSON.stringify(removedFirst));
  assert.equal(removedFirst.value.stillListed, false);

  // 旧行为 resume 只确认 running；waitForHalt 必须等到目标在剩余断点处 halt 并读回 PC。
  const ran = await adapter.request({
    id: 'bp-run', operationId: 'op-bp-run', method: 'resume',
    params: { waitForHalt: true, waitTimeoutMs: 1000 },
  });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(ran.value.state, 'halted');
  assert.equal(ran.value.halted, true);
  assert.equal(ran.value.pc, '0x42000040');

  const stepped = await adapter.request({ id: 'bp-step', operationId: 'op-bp-step', method: 'step' });
  assert.equal(stepped.ok, true, JSON.stringify(stepped));
  assert.equal(stepped.value.beforePc, '0x42000040');
  assert.equal(stepped.value.afterPc, '0x42000044');
  assert.equal(stepped.value.state, 'halted');

  const removedSecond = await adapter.request({
    id: 'bp-remove-second', operationId: 'op-bp-remove-second', method: 'breakpoint-remove',
    params: { address: '0x42000040' },
  });
  assert.equal(removedSecond.ok, true, JSON.stringify(removedSecond));
  assert.equal(removedSecond.value.stillListed, false);
  await adapter.close();

  // 未命中且超时：结构化失败而不是冒充 running/halted。
  const idle = adapterFor('normal');
  const idleOpen = await idle.request({ id: 'bp-idle-open', operationId: 'op-bp-idle-open', method: 'open' });
  assert.equal(idleOpen.ok, true, JSON.stringify(idleOpen));
  const idleHalt = await idle.request({ id: 'bp-idle-halt', operationId: 'op-bp-idle-halt', method: 'halt' });
  assert.equal(idleHalt.ok, true, JSON.stringify(idleHalt));
  const timedOut = await idle.request({
    id: 'bp-idle-run', operationId: 'op-bp-idle-run', method: 'resume',
    params: { waitForHalt: true, waitTimeoutMs: 80 },
  });
  assert.equal(timedOut.ok, false, JSON.stringify(timedOut));
  assert.equal(timedOut.error.details.reason, 'run-to-breakpoint-timeout');
  await idle.close();
});

async function pidReallyAlive(pid) {
  if (process.platform !== 'win32') return pidAlive(pid);
  const { createWindowsJobApi } = await import('../host/debug-process-tree.js');
  const mod = await import('koffi');
  const api = createWindowsJobApi({ koffiModule: mod.default ?? mod });
  const h = api.OpenProcess(0x1000, false, pid);
  if (!h) return false;
  const buf = Buffer.alloc(4);
  const ok = api.GetExitCodeProcess(h, buf);
  api.CloseHandle(h);
  return ok === true && buf.readUInt32LE(0) === 259;
}


function createManualTimers() {
  let nextId = 1;
  const active = new Map();
  const armed = [];
  const setTimer = (fn, ms) => {
    const id = nextId;
    nextId += 1;
    active.set(id, { fn, ms });
    armed.push(ms);
    return id;
  };
  const clearTimer = (id) => { active.delete(id); };
  const activeOf = (ms) => [...active.entries()].filter(([, entry]) => entry.ms === ms);
  const take = (ms) => {
    const found = [...active.entries()].find(([, entry]) => entry.ms === ms);
    if (found === undefined) throw new Error(`没有 ${ms}ms 活动计时器`);
    active.delete(found[0]);
    return found[1];
  };
  return { setTimer, clearTimer, armed, active, activeOf, take };
}

function createManualChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

function manualStartupAdapter(timers, children, options = {}) {
  let currentChild = null;
  const tree = {
    async createForPid() { return { ok: true, active: true }; },
    async activeProcesses() { return 0; },
    async terminate() {
      // 模拟 Job 终止：根进程随后退出，让 failOpen/close 的回收路径确定性收尾。
      currentChild?.emit('exit', 0, null);
      return true;
    },
    async disposeHandle() {},
    async isPidAlive() { return false; },
    stats() {
      return { jobActive: false, jobAssignedRootPid: null, jobHandleOpen: false, jobLastError: null };
    },
  };
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [],
    scriptsDir: process.cwd(),
    platform: 'win32',
    spawn: (cmd) => {
      if (cmd === 'taskkill') {
        const killer = new EventEmitter();
        killer.kill = () => {};
        setImmediate(() => killer.emit('close', 0));
        return killer;
      }
      const child = createManualChild(2_000_000 + children.length + 1);
      children.push(child);
      currentChild = child;
      return child;
    },
    processTreeFactory: () => tree,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    startupTimeoutMs: 300,
    requestTimeoutMs: 1_000,
    connectTimeoutMs: 1_000,
    closeGraceMs: 0,
    killWaitMs: 0,
    ...options,
  });
  created.add(adapter);
  return adapter;
}

async function waitForManualSpawn(children) {
  for (let i = 0; i < 50 && children.length === 0; i += 1) await Promise.resolve();
  assert.equal(children.length, 1, 'spawn 必须被调用一次');
  return children[0];
}

const flushImmediate = () => new Promise((resolve) => setImmediate(resolve));

test('D4 适配器启动诊断：无输出兜底按实际生效的 launch 预算报告', async () => {
  const timers = createManualTimers();
  const children = [];
  const adapter = manualStartupAdapter(timers, children, { startupTimeoutMs: 300 });
  const resultPromise = adapter.request({ id: 'silent-open', operationId: 'op-silent', method: 'open' });
  const child = await waitForManualSpawn(children);
  assert.equal(DEBUG_OPENOCD_STARTUP_TIMEOUT_MS, 15_000);
  assert.deepEqual(timers.armed, [DEBUG_OPENOCD_STARTUP_TIMEOUT_MS], '无输出兜底使用实际生效预算');
  timers.take(DEBUG_OPENOCD_STARTUP_TIMEOUT_MS).fn();
  await flushImmediate();
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.equal(result.error.details.reason, 'tcl-port-timeout');
  assert.equal(result.error.details.stage, 'launch');
  assert.equal(result.error.details.timeoutMs, DEBUG_OPENOCD_STARTUP_TIMEOUT_MS, '诊断不得把 15000ms 报成 300ms');
  assert.equal(result.error.details.operationId, 'op-silent');
  assert.equal(adapter.stats().timers, 0);
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(adapter.stats().timers, 0);
  assert.equal(adapter.stats().processes, 0);
});

test('D4 适配器启动诊断：首块迟到只切换一次证据期限，后续输出不续期', async () => {
  const timers = createManualTimers();
  const children = [];
  const adapter = manualStartupAdapter(timers, children, { startupTimeoutMs: 300 });
  const resultPromise = adapter.request({ id: 'late-first', operationId: 'op-late-first', method: 'open' });
  const child = await waitForManualSpawn(children);
  assert.deepEqual(timers.armed, [DEBUG_OPENOCD_STARTUP_TIMEOUT_MS]);
  // 首块输出迟到到达（此前仍处于 launch 兜底阶段）：只切换一次到 300ms 证据期限。
  child.stderr.emit('data', 'Info : late first output\n');
  assert.deepEqual(timers.armed, [DEBUG_OPENOCD_STARTUP_TIMEOUT_MS, 300]);
  assert.equal(timers.activeOf(300).length, 1);
  assert.equal(adapter.stats().timers, 1);
  // 后续输出不得再续期或重装计时器。
  child.stderr.emit('data', 'Info : second line\n');
  child.stdout.emit('data', 'Info : third line\n');
  assert.deepEqual(timers.armed, [DEBUG_OPENOCD_STARTUP_TIMEOUT_MS, 300], '后续输出不得续期');
  assert.equal(timers.activeOf(300).length, 1);
  assert.equal(adapter.stats().timers, 1);
  timers.take(300).fn();
  await flushImmediate();
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.equal(result.error.details.reason, 'tcl-port-timeout');
  assert.equal(result.error.details.stage, 'evidence');
  assert.equal(result.error.details.timeoutMs, 300);
  assert.equal(adapter.stats().timers, 0);
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(adapter.stats().timers, 0);
  assert.equal(adapter.stats().processes, 0);
});

test('D4 适配器启动诊断：已到期回调延后裁决不得误结算新阶段', async () => {
  const timers = createManualTimers();
  const children = [];
  const adapter = manualStartupAdapter(timers, children, { startupTimeoutMs: 300 });
  let settled = null;
  const resultPromise = adapter.request({ id: 'stale-timeout', operationId: 'op-stale-timeout', method: 'open' });
  resultPromise.then((value) => { settled = value; });
  const child = await waitForManualSpawn(children);
  // launch 兜底到期只排队延后裁决；在它执行前首块输出到达并切换到 evidence 阶段。
  timers.take(DEBUG_OPENOCD_STARTUP_TIMEOUT_MS).fn();
  child.stderr.emit('data', 'Info : first output after launch expiry\n');
  assert.deepEqual(timers.armed, [DEBUG_OPENOCD_STARTUP_TIMEOUT_MS, 300]);
  assert.equal(timers.activeOf(300).length, 1);
  await flushImmediate();
  await Promise.resolve();
  assert.equal(settled, null, '旧 launch 到期回调不得误结算已切换的 evidence 阶段');
  assert.equal(adapter.stats().timers, 1);
  // 只有新的 evidence 计时器到期后才按 300ms 证据阶段报告。
  timers.take(300).fn();
  await flushImmediate();
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.equal(result.error.details.reason, 'tcl-port-timeout');
  assert.equal(result.error.details.stage, 'evidence');
  assert.equal(result.error.details.timeoutMs, 300);
  assert.deepEqual(timers.armed, [DEBUG_OPENOCD_STARTUP_TIMEOUT_MS, 300]);
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(adapter.stats().timers, 0);
  assert.equal(adapter.stats().processes, 0);
});
