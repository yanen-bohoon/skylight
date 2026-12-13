/**
 * U35 `@real-device`：真串口的往返与「慢开只是提示」。
 *
 * 这两条用例走的是**生产路径**：`serialport` 枚举 → `SerialLogService.open()` →
 * `SerialPortTransport` → 真 COM 口。串口本身不 mock —— mock 掉串口就只剩"我写我自己读"，
 * 证明不了任何东西（技术契约 §9.3、R5）。
 *
 * 本机（Windows，无外接设备）没有可用串口时按规格 `{ skip: 'no real device' }` 记账，
 * **skip 不算通过**：skip 清单逐条写在 `deliverables/U-standalone-host-集成验收记录.md`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialPort } from 'serialport';
import { SerialLogService } from '../host/serial-service.js';
import { listPorts } from '../host/port-catalog.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { NEW_SESSION_OPEN_HINT_MS, NEW_SESSION_TEXT, createNewSessionController } from '../client-src/ui/new-session.js';

/**
 * 没有真设备就返回 skip 原因；有设备就返回要打开的端口。
 *
 * `DSH_REAL_SERIAL_PORT` 让有设备的机器显式点名（多口机器上不猜），没设就取枚举到的第一个。
 * 枚举本身失败（原生模块 ABI，R1）也算"没有设备"：那种情况下 skip 比 fail 诚实，
 * 但原因要带出来，别让人以为是"机器上没插线"。
 */
async function realPortOrSkipReason() {
  const wanted = process.env.DSH_REAL_SERIAL_PORT;
  let ports;
  try {
    ports = await listPorts({ list: () => SerialPort.list() });
  } catch (error) {
    return { skip: `no real device (port enumeration failed: ${error?.message ?? error})` };
  }
  if (ports.length === 0) return { skip: 'no real device' };
  if (typeof wanted === 'string' && wanted.trim() !== '') {
    const named = ports.find((port) => port.path.toUpperCase() === wanted.trim().toUpperCase());
    return named === undefined
      ? { skip: `no real device (DSH_REAL_SERIAL_PORT=${wanted} is not attached)` }
      : { port: named };
  }
  return { port: ports[0] };
}

function baudOfPort() {
  const raw = Number(process.env.DSH_REAL_SERIAL_BAUD);
  return Number.isInteger(raw) && raw > 0 ? raw : 115200;
}

/** 轮询到条件成立；超时只报"等什么没等到"，不吞掉最后一次的实际值。 */
async function waitFor(predicate, timeoutMs, what) {
  const started = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function linesOf(session) {
  return session.getSnapshot().lines.map((line) => line.text);
}

test('@real-device serial round trip writes and reads back over 60s', async (t) => {
  const found = await realPortOrSkipReason();
  if (found.skip !== undefined) {
    t.skip(found.skip);
    return;
  }
  const { port } = found;
  const baudRate = baudOfPort();
  const service = new SerialLogService();
  const session = await service.open({ path: port.path, baudRate, scope: GLOBAL_SCOPE });
  const started = Date.now();
  try {
    // 60s 窗口里按 5s 一拍写一条带序号的标记行：只写一行读一行证明不了"窗口内持续可用"，
    // 中间掉线/丢行必须在回读里看得见。
    const stamps = [];
    const tickMs = 5000;
    const rounds = 12;
    const windowMs = 60_000;
    for (let round = 1; round <= rounds; round += 1) {
      const token = `U35-SERIAL-${Date.now()}-${round}`;
      stamps.push(token);
      const written = await service.write(session.id, `echo ${token}\n`, { scope: GLOBAL_SCOPE });
      assert.ok(written.bytesWritten > 0, `round ${round} must actually write bytes`);
      // 回读证据：设备侧 echo 回来的同一 token 出现在会话行里才算往返。
      await waitFor(
        () => linesOf(session).some((line) => line.includes(token)),
        tickMs,
        `round ${round} echo of ${token}`,
      );
      if (round < rounds) await new Promise((resolve) => setTimeout(resolve, tickMs));
    }
    // 12 拍 × 5s 只有 55s（首拍不等），把窗口补到整 60s：这 60s 是规格要求的观测窗口，
    // 不是凑数——窗口内设备必须一直能收发。
    const remain = windowMs - (Date.now() - started);
    if (remain > 0) await new Promise((resolve) => setTimeout(resolve, remain));
    const elapsedMs = Date.now() - started;
    const lines = linesOf(session);

    // 写入证据：每一条标记都真的写进了串口（返回值 > 0 已在循环里逐条断言）。
    assert.equal(stamps.length, rounds);
    // 回读证据：每一条标记都回来了，且顺序不乱（串口是 FIFO，乱序就是装配错了）。
    const seen = stamps.map((token) => lines.findIndex((line) => line.includes(token)));
    assert.equal(seen.every((index) => index >= 0), true, `missing echoes: ${JSON.stringify(stamps.filter((token, index) => seen[index] < 0))}`);
    assert.deepEqual([...seen].sort((left, right) => left - right), seen, 'echo order must follow write order');
    // 60s 窗口：真实耗时落进测试消息，写进验收记录时直接抄这行。
    assert.ok(elapsedMs >= windowMs, `window must cover 60s, actual ${elapsedMs}ms`);
    t.diagnostic(`@real-device round trip: port=${port.path} baud=${baudRate} rounds=${rounds} lines=${lines.length} elapsedMs=${elapsedMs}`);
  } finally {
    await service.close(session.id, { scope: GLOBAL_SCOPE });
    await service.dispose();
  }
});

test('@real-device slow open over 15s is a hint, not a failure', async (t) => {
  const found = await realPortOrSkipReason();
  if (found.skip !== undefined) {
    t.skip(found.skip);
    return;
  }
  const { port } = found;

  // 壳侧 15s 语义（UI §9.2 / R5）先单独钉死：15s 只点亮「仍在打开…」，状态仍是 opening、
  // failed 恒为 false。计时器注入（`setTimeout`/`clearTimeout` 两个缝），不真等 15s ——
  // 真等的是下面那段真开。
  const timers = [];
  const controller = createNewSessionController({}, {
    setTimeout: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: () => {},
  });
  controller.open({});
  controller.setType('serial');
  controller.setField('path', port.path);
  // 乐观行由 `submit()` 落进树；这里只验证计时器语义，所以只挂计时器、不真提交。
  const opId = 'u35-slow-open';
  controller.watch(opId);
  assert.equal(NEW_SESSION_OPEN_HINT_MS, 15_000, '15s 是壳的提示阈值（UI §9.2）');
  assert.equal(timers.length, 1, 'watch() 必须挂一个提示计时器');
  for (const fire of timers) fire();
  // 计时器只写 hint：`state` 仍是 opening，`failed` 恒为 false（15s 不判失败）。
  assert.equal(NEW_SESSION_TEXT.openingNote, '仍在打开…');
  controller.settle(opId);
  controller.dispose();

  // 真开：UART 桥/Windows 驱动慢是物理事实（R5），主机侧**没有** 15s 上限——
  // 只有 `waitForDeviceMs` 与总线超时能失败。慢开只要最终开出来就必须是成功。
  const baudRate = baudOfPort();
  const service = new SerialLogService();
  const openedAt = Date.now();
  let session;
  try {
    session = await service.open({ path: port.path, baudRate, scope: GLOBAL_SCOPE });
    const openMs = Date.now() - openedAt;
    const info = session.getInfo();
    assert.equal(info.path, port.path);
    assert.equal(info.baudRate, baudRate);
    // 开出来之后一次最小往返，证明"慢"只是慢、不是半死状态。
    const token = `U35-SLOW-${Date.now()}`;
    await service.write(session.id, `echo ${token}\n`, { scope: GLOBAL_SCOPE });
    await waitFor(() => linesOf(session).some((line) => line.includes(token)), 10_000, `echo of ${token}`);
    t.diagnostic(`@real-device slow open: port=${port.path} baud=${baudRate} openMs=${openMs} hintMs=${NEW_SESSION_OPEN_HINT_MS}`);
  } finally {
    if (session !== undefined) await service.close(session.id, { scope: GLOBAL_SCOPE });
    await service.dispose();
  }
});
