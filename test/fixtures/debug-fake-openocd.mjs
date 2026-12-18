#!/usr/bin/env node
/**
 * D4 假 OpenOCD（测试夹具，不是产品代码，也不是真实工具）。
 *
 * 它启动一个真实的子进程与真实的 `127.0.0.1` TCP 监听，按 OpenOCD 的 Tcl RPC 口径
 * 用 0x1A 分帧，**忠实执行适配器的 catch/set 包装语义**（不是只正则取内层命令）：
 * 成功结果来自 `__skylight_err`，成功分支引用未定义的 `$__skylight_ret` 会像真实 Tcl
 * 一样报 `can't read ...: no such variable`。它不连接任何真实探针/串口/板，不写文件。
 *
 * 模式由 `FAKE_OPENOCD_MODE` 选择（默认 normal）：
 *   normal / port-before-examine / late-connection-logs / slow / bind-fail /
 *   exit-before-port / no-port / no-examine / no-serial / no-connect-halt /
 *   version-mismatch / crash-on-open / hang-halt / late-halt / halt-error /
 *   reg-error / malformed-reg / oversize / no-shutdown / child
 *
 * 其它 env：FAKE_OPENOCD_MAC、FAKE_OPENOCD_VERSION、FAKE_OPENOCD_DELAY_MS、
 *          FAKE_EXAMINE_DELAY_MS、FAKE_LATE_MS、FAKE_LATE_LOGS_MS、FAKE_OPENOCD_PC/PS/A1。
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

const writeRaw = (socket, text) => {
  try { socket.write(`${text}${FRAME}`); } catch { /* closed */ }
};

/**
 * 忠实执行适配器的 Tcl 包装语义（不是只正则取内层命令）。
 *
 * 包装形状：
 *   if {[catch {<inner>} __skylight_err]} {set __skylight_ret "##SKYLIGHT-ERR:$__skylight_err"}
 *   else {set __skylight_ret "##SKYLIGHT-OK:$__skylight_err"}
 *
 * Tcl 的 `catch script resultVar` 在成功/失败时都把结果/错误写进 `__skylight_err`，
 * 从不创建 `__skylight_ret`。因此成功分支若错误地引用 `$__skylight_ret`，这里会像
 * 真实 Tcl 一样返回 `can't read "__skylight_ret": no such variable`，旧 bug 即变红。
 */
function parseWrapper(script) {
  const text = script.trim();
  const match = /^if \{\[catch \{([\s\S]*?)\} __skylight_err\]\} \{([\s\S]*?)\} else \{([\s\S]*?)\}$/.exec(text);
  if (match === null) return null;
  return { inner: match[1].trim(), errBranch: match[2].trim(), okBranch: match[3].trim() };
}

/** 执行 `set __skylight_ret "<pattern>"` 的变量替换；未定义变量按 Tcl 语义报错。 */
function evaluateSet(branch, variables) {
  const match = /^set __skylight_ret "([\s\S]*)"$/.exec(branch);
  if (match === null) return { ok: false, output: 'invalid command name in wrapper' };
  const pattern = match[1];
  let out = '';
  for (let index = 0; index < pattern.length;) {
    if (pattern[index] !== '$') {
      out += pattern[index];
      index += 1;
      continue;
    }
    let cursor = index + 1;
    let name = '';
    if (pattern[cursor] === '{') {
      const end = pattern.indexOf('}', cursor);
      if (end < 0) return { ok: false, output: 'unterminated variable name in wrapper' };
      name = pattern.slice(cursor + 1, end);
      index = end + 1;
    } else {
      while (cursor < pattern.length && /[A-Za-z0-9_]/.test(pattern[cursor])) {
        name += pattern[cursor];
        cursor += 1;
      }
      index = cursor;
    }
    if (name === '') {
      out += '$';
      continue;
    }
    if (!Object.hasOwn(variables, name)) {
      return { ok: false, output: `can't read "${name}": no such variable` };
    }
    out += variables[name];
  }
  return { ok: true, output: out };
}

/** 执行内层命令，返回 {ok,value|error}；挂起模式返回永不 resolve 的 Promise。 */
async function executeCommand(inner) {
  if (inner === 'targets') {
    await examinedPromise;
    if (connectLogged !== true) {
      connectLogged = true;
      if (mode === 'late-connection-logs') setTimeout(printConnectLogs, lateLogsMs);
      else printConnectLogs();
    }
    if (mode === 'oversize') return { ok: true, value: 'x'.repeat(70 * 1024) };
    return { ok: true, value: 'esp32s3.cpu0 esp32s3.cpu1' };
  }
  if (inner === 'targets esp32s3.cpu0') {
    await examinedPromise;
    return { ok: true, value: 'esp32s3.cpu0' };
  }
  if (inner === 'target-state esp32s3.cpu0') {
    if (mode === 'state-unknown') return { ok: true, value: 'unknown' };
    return { ok: true, value: halted ? 'halted' : 'running' };
  }
  if (inner.startsWith('read-memory ')) {
    if (!halted) return { ok: false, error: 'Target not halted' };
    const [, address, lengthText] = /^read-memory (0x[0-9a-fA-F]+) (\d+)$/.exec(inner) ?? [];
    const length = Number(lengthText);
    if (address === undefined || !Number.isInteger(length) || length <= 0) {
      return { ok: false, error: 'invalid read-memory arguments' };
    }
    // 合成数据只用于测试夹具：按字返回可预测的地址派生值，不读真实内存。
    const base = Number.parseInt(address.slice(2), 16);
    const words = [];
    for (let offset = 0; offset < length; offset += 4) {
      words.push(`0x${((base + offset) >>> 0).toString(16).padStart(8, '0')}`);
    }
    return { ok: true, value: words.join(' ') };
  }
  if (inner === 'halt') {
    if (mode === 'hang-halt') return new Promise(() => {});
    if (mode === 'halt-error') return { ok: false, error: 'Target not examined yet' };
    if (mode === 'late-halt') await sleep(lateMs);
    halted = true;
    return { ok: true, value: '' };
  }
  if (inner === 'reg pc' || inner === 'reg ps' || inner === 'reg a1') {
    if (!halted) return { ok: false, error: 'Target not examined yet' };
    if (mode === 'reg-error' && inner === 'reg ps') return { ok: false, error: 'register ps unavailable' };
    const name = inner.slice(4);
    const values = {
      pc: process.env.FAKE_OPENOCD_PC ?? '0x42015a2b',
      ps: process.env.FAKE_OPENOCD_PS ?? '0x00060920',
      a1: process.env.FAKE_OPENOCD_A1 ?? '0x3fcdb1a0',
    };
    return { ok: true, value: `${name} (/32): ${values[name]}` };
  }
  if (inner === 'resume') {
    if (mode === 'hang-resume') return new Promise(() => {});
    halted = false;
    return { ok: true, value: '' };
  }
  return { ok: false, error: `invalid command name "${inner}"` };
}

async function handle(script, socket) {
  if (script === 'shutdown') {
    say('Info : shutdown command invoked (fake)');
    if (mode === 'no-shutdown' || mode === 'child') return;
    try { socket.end(); } catch { /* closed */ }
    setTimeout(() => process.exit(0), 20);
    return;
  }
  const wrapper = parseWrapper(script);
  if (wrapper === null) {
    writeRaw(socket, 'invalid command name in wrapper');
    return;
  }
  const { inner } = wrapper;
  say(`Info : [fake] cmd ${inner} examined=${examined ? 1 : 0}`);
  if (delayMs > 0) await sleep(delayMs);
  if (mode === 'malformed-reg' && inner === 'reg pc') {
    // 故意注入畸形响应，验证适配器对非前缀响应的处理；不伪装成正常包装结果。
    writeRaw(socket, 'garbage-not-a-prefix');
    return;
  }
  const result = await executeCommand(inner);
  const branch = result.ok ? wrapper.okBranch : wrapper.errBranch;
  const evaluated = evaluateSet(branch, { __skylight_err: result.ok ? result.value : result.error });
  writeRaw(socket, evaluated.output);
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
