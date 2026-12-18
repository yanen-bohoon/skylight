#!/usr/bin/env node
/**
 * D4 假 OpenOCD（测试夹具，不是产品代码，也不是真实工具）。
 *
 * 它启动一个真实的子进程与真实的 `127.0.0.1` TCP 监听，按 OpenOCD 的 Tcl RPC 口径
 * 用 0x1A 分帧，验证适配器的启动参数、端口解析、Tcl 命令序列、超时/畸形/超长响应、
 * 崩溃与关闭回收。它不连接任何真实探针/串口/板，不写文件。
 *
 * 模式由 `FAKE_OPENOCD_MODE` 选择（默认 normal）：
 *   normal / slow / bind-fail / exit-before-port / no-port / no-examine / no-serial /
 *   no-connect-halt / version-mismatch / crash-on-open / hang-halt / late-halt /
 *   halt-error / reg-error / malformed-reg / oversize / no-shutdown / child
 *
 * 其它 env：FAKE_OPENOCD_MAC、FAKE_OPENOCD_VERSION、FAKE_OPENOCD_DELAY_MS、
 *          FAKE_LATE_MS、FAKE_OPENOCD_PC/PS/A1。
 */

import { spawn } from 'node:child_process';
import net from 'node:net';

const mode = process.env.FAKE_OPENOCD_MODE ?? 'normal';
const mac = process.env.FAKE_OPENOCD_MAC ?? 'CC:68:C7:8D:B4:0C';
const version = process.env.FAKE_OPENOCD_VERSION ?? 'v0.12.0-esp32-20240318';
const delayMs = Number(process.env.FAKE_OPENOCD_DELAY_MS ?? 0) || 0;
const lateMs = Number(process.env.FAKE_LATE_MS ?? 500) || 500;
const examDelayMs = Number(process.env.FAKE_EXAMINE_DELAY_MS ?? 0) || 0;
const lateLogsMs = Number(process.env.FAKE_LATE_LOGS_MS ?? 300) || 300;
const FRAME = '\x1a';
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const say = (line) => process.stderr.write(`${line}\n`);

/* ── 启动参数契约：适配器必须用数组传这些精确值 ── */
const argv = process.argv.slice(2);
const required = [
  ['-s', null],
  ['-c', 'gdb_port disabled'],
  ['-c', 'telnet_port disabled'],
  ['-c', 'tcl_port 0'],
  ['-c', 'bindto 127.0.0.1'],
  ['-f', 'board/esp32s3-builtin.cfg'],
];
const problems = [];
for (const [flag, value] of required) {
  if (value === null) {
    const index = argv.indexOf(flag);
    if (index < 0 || argv[index + 1] === undefined || argv[index + 1] === '') problems.push(`${flag} <dir>`);
    continue;
  }
  let found = false;
  for (let index = 0; index + 1 < argv.length; index += 1) {
    if (argv[index] === flag && argv[index + 1] === value) found = true;
  }
  if (!found) problems.push(`${flag} ${value}`);
}
if (!process.env.FAKE_OPENOCD_ALLOW_MISSING_ARGS && problems.length > 0) {
  say(`Error: fake-openocd arguments invalid: missing ${problems.join(' | ')}`);
  process.exit(9);
}

say(`Open On-Chip Debugger ${version} (2024-03-18-18:26) (fake)`);
say('Licensed under GNU GPL v2');

if (mode === 'bind-fail') {
  say('Error: couldn\'t bind tcp server to port 4444');
  process.exit(1);
}
if (mode === 'exit-before-port') {
  if (mode !== 'no-serial') say(`Info : esp_usb_jtag: serial (${mac})`);
  say('Error: fake exit before tcl port');
  process.exit(4);
}
if (mode !== 'no-serial') say(`Info : esp_usb_jtag: serial (${mac})`);
say('Info : esp_usb_jtag: Device found. Base speed 40000KHz, div range 1 to 255');
say('Info : JTAG tap: esp32s3.cpu0 tap/device found: 0x120034e5');

let examined = false;
let connectLogged = false;
let resolveExamined = null;
const examinedPromise = new Promise((resolve) => { resolveExamined = resolve; });

function printConnectLogs() {
  if (mode === 'no-connect-halt') return;
  say('Info : [esp32s3.cpu0] Target halted, PC=0x42015A50, debug_reason=00000000');
  say('Info : [esp32s3.cpu0] Reset cause (21) - (USB UART reset)');
}

/** 真实顺序：先有 Tcl 监听，再有 init/examination；examination 可延迟。 */
function scheduleExamination() {
  setTimeout(() => {
    if (mode === 'no-examine') return;
    say('Info : [esp32s3.cpu0] Examination succeed');
    say('Warn : [esp32s3.cpu1] Unexpected OCD_ID = 00000000');
    say('Error: [esp32s3.cpu1] Examination failed');
    examined = true;
    resolveExamined();
  }, examDelayMs);
}

let halted = false;
let grandchild = null;
if (mode === 'child') {
  grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  say(`Info : fake child pid=${grandchild.pid}`);
}

const server = net.createServer((socket) => {
  socket.setNoDelay?.(true);
  if (mode === 'crash-on-open') {
    socket.on('error', () => {});
    socket.once('data', () => process.exit(3));
    return;
  }
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let end = buffer.indexOf(FRAME);
    while (end >= 0) {
      const script = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf(FRAME);
      void handle(script, socket);
    }
  });
  socket.on('error', () => {});
});

const respond = (socket, value) => {
  try { socket.write(`##SKYLIGHT-OK:${value}${FRAME}`); } catch { /* closed */ }
};
const respondError = (socket, message) => {
  try { socket.write(`##SKYLIGHT-ERR:${message}${FRAME}`); } catch { /* closed */ }
};

async function handle(script, socket) {
  if (script === 'shutdown') {
    say('Info : shutdown command invoked (fake)');
    if (mode === 'no-shutdown' || mode === 'child') return;
    try { socket.end(); } catch { /* closed */ }
    setTimeout(() => process.exit(0), 20);
    return;
  }
  const inner = /catch \{([\s\S]*?)\} __skylight_err/.exec(script)?.[1]?.trim() ?? '';
  say(`Info : [fake] cmd ${inner} examined=${examined ? 1 : 0}`);
  if (delayMs > 0) await sleep(delayMs);
  if (mode === 'oversize' && inner === 'targets') {
    await examinedPromise;
    try { socket.write(`##SKYLIGHT-OK:${'x'.repeat(70 * 1024)}${FRAME}`); } catch { /* closed */ }
    return;
  }
  if (inner === 'targets') {
    await examinedPromise;
    if (connectLogged !== true) {
      connectLogged = true;
      if (mode === 'late-connection-logs') setTimeout(printConnectLogs, lateLogsMs);
      else printConnectLogs();
    }
    respond(socket, 'esp32s3.cpu0 esp32s3.cpu1');
    return;
  }
  if (inner === 'targets esp32s3.cpu0') {
    await examinedPromise;
    respond(socket, 'esp32s3.cpu0');
    return;
  }
  if (inner === 'halt') {
    if (mode === 'hang-halt') return;
    if (mode === 'halt-error') {
      respondError(socket, 'Target not examined yet');
      return;
    }
    if (mode === 'late-halt') await sleep(lateMs);
    halted = true;
    respond(socket, '');
    return;
  }
  if (inner === 'reg pc' || inner === 'reg ps' || inner === 'reg a1') {
    if (mode === 'malformed-reg') {
      try { socket.write(`garbage-not-a-prefix${FRAME}`); } catch { /* closed */ }
      return;
    }
    if (!halted) {
      respondError(socket, 'Target not examined yet');
      return;
    }
    if (mode === 'reg-error' && inner === 'reg ps') {
      respondError(socket, 'register ps unavailable');
      return;
    }
    const name = inner.slice(4);
    const values = {
      pc: process.env.FAKE_OPENOCD_PC ?? '0x42015a2b',
      ps: process.env.FAKE_OPENOCD_PS ?? '0x00060920',
      a1: process.env.FAKE_OPENOCD_A1 ?? '0x3fcdb1a0',
    };
    respond(socket, `${name} (/32): ${values[name]}`);
    return;
  }
  if (inner === 'resume') {
    if (mode === 'hang-resume') return;
    halted = false;
    respond(socket, '');
    return;
  }
  respondError(socket, `invalid command name "${inner}"`);
}

server.on('error', (error) => {
  say(`Error: fake server error ${error?.code ?? error?.message ?? error}`);
  process.exit(1);
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  say(`Info : [fake] bind 127.0.0.1:${address.port}`);
  if (mode !== 'no-port') say(`Info : Listening on port ${address.port} for tcl connections`);
  scheduleExamination();
});

process.on('uncaughtException', (error) => {
  say(`Error: fake uncaught ${error?.message ?? error}`);
  process.exit(7);
});

// 让 grandchild 的引用不被 GC 掉；父进程被 taskkill/进程组回收时它也一起走。
if (grandchild !== null) grandchild.unref();
