import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import {
  DEBUG_OPENOCD_RESPONSE_LIMIT_BYTES,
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

test('D4 适配器：open 解析实际 Tcl 端口/MAC/targets；probe 完成 halt→reg→resume；close 归零且端口不再监听', async () => {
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
  assert.ok(Number.isInteger(opened.value.tclPort) && opened.value.tclPort > 0);
  assert.ok(Number.isInteger(opened.value.pid));
  assert.equal(adapter.stats().processes, 1);
  assert.equal(adapter.stats().listeners, 1);
  assert.equal(await connectResult(opened.value.tclPort), 'open', '运行中 Tcl 端口只在 127.0.0.1 上可连');

  const probe = await adapter.request({ id: 'probe-1', operationId: 'op-d4-run', method: 'probe' });
  assert.equal(probe.ok, true, JSON.stringify(probe));
  assert.equal(probe.value.halted, true);
  assert.equal(probe.value.resumed, true);
  assert.deepEqual(probe.value.registers, {
    pc: '0x42015a2b',
    ps: '0x00060920',
    a1: '0x3fcdb1a0',
  });
  assert.match(adapter.output().stderr, /\[fake\] cmd halt/);
  assert.match(adapter.output().stderr, /\[fake\] cmd reg pc/);
  assert.match(adapter.output().stderr, /\[fake\] cmd resume/);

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

test('D4 适配器：halt 超时按统一期限终态返回，链路废弃、进程回收，晚到回应不会变成下一条的成功', async () => {
  const adapter = adapterFor('late-halt', { requestTimeoutMs: 80, env: { FAKE_LATE_MS: '500' } });
  const opened = await adapter.request({ id: 'open-late', operationId: 'op-late-open', method: 'open' });
  assert.equal(opened.ok, true);
  const pid = opened.value.pid;
  const probe = await adapter.request({ id: 'probe-late', operationId: 'op-late-run', method: 'probe', timeoutMs: 80 });
  assert.equal(probe.ok, false);
  assert.equal(probe.timeout, true);
  assert.equal(probe.error.code, 'session/aborted');
  assert.equal(isDomainCode(probe.error.code), true);
  assert.equal(probe.error.details.operationId, 'op-late-run');
  assert.equal(adapter.stats().targetStateUnknown, true, 'halt 在途超时，目标状态不能假装已知');
  await until(() => adapter.stats().processes === 0, 'tool killed after timeout');
  const after = await adapter.request({ id: 'after-late', operationId: 'op-after-late', method: 'status' });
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
  const badProbe = await bad.request({ id: 'probe-bad', operationId: 'op-bad', method: 'probe' });
  assert.equal(badProbe.ok, false);
  assert.equal(badProbe.error.code, 'device/outcome-unknown');
  assert.equal(badProbe.error.details.reason, 'tcl-unexpected-response');
  assert.equal(bad.stats().malformedResponses, 1);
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
  await missing.close();

  const version = adapterFor('version-mismatch', { env: { FAKE_OPENOCD_VERSION: 'v9.9.9-fake' } });
  const versionResult = await version.request({ id: 'version', method: 'open' });
  assert.equal(versionResult.ok, false);
  assert.equal(versionResult.error.code, 'device/unsupported');
  assert.equal(versionResult.error.details.reason, 'tool-version-mismatch');
  await until(() => version.stats().processes === 0, 'version-mismatch tool killed');
  await version.close();

  const noExamine = adapterFor('no-examine');
  const noExamineResult = await noExamine.request({ id: 'no-examine', method: 'open' });
  assert.equal(noExamineResult.ok, false);
  assert.equal(noExamineResult.error.code, 'device/target-absent');
  assert.equal(noExamineResult.error.details.reason, 'cpu0-not-examined');
  await until(() => noExamine.stats().processes === 0, 'no-examine tool killed');
  await noExamine.close();

  const noSerial = adapterFor('no-serial');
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

test('D4 与 D1 共用 DebugSession.execute：probe 在途 close 取消、cancel 两次幂等、关闭后归零', async () => {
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
  const running = session.execute({ method: 'probe', operationId: 'op-d4-exec', timeoutMs: 2_000 });
  await until(() => /\[fake\] cmd resume/.test(adapter.output().stderr) && adapter.stats().pending === 1, 'probe resume in flight');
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
  await until(() => adapter.stats().processes === 0, 'probe close killed process');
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
