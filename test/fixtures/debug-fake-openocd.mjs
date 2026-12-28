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
 *   version-mismatch / crash-on-open / hang-halt / late-halt / halt-barrier / halt-error /
 *   reg-error / malformed-reg / oversize / no-shutdown / child /
 *   race-probe / race-probe-default / split-race-probe / split-race-out-of-order /
 *   split-race-conflict / split-race-missing / split-race-watchpoint / split-race-fault /
 *   split-race-reset / split-race-chunked / split-race-stdout /
 *   external-stop-precheck / reset-during-capture / fault-during-capture /
 *   restop-during-read / disconnect-on-read / remove-fail / remove-still-listed /
 *   bp-hit-delayed / bp-hit-delayed-pc-fail / watchpoint-halt-delayed /
 *   crash-during-settle / link-drop-settle / orphan-grandchild /
 *   cpu0-ocd-id-decoy / cpu1-exam-failed-only /
 *   cpu1-ocd-id-split / cpu1-ocd-id-single-nonzero /
 *   flash-error / flash-verify-fail / flash-verify-missing / flash-empty-return / flash-stale-verify / flash-hang / flash-noisy（Flash 命令边界夹具）
 *
 * 其它 env：FAKE_OPENOCD_MAC、FAKE_OPENOCD_VERSION、FAKE_OPENOCD_DELAY_MS、
 *          FAKE_EXAMINE_DELAY_MS、FAKE_LATE_MS、FAKE_LATE_LOGS_MS、FAKE_OPENOCD_PC/PS/A1、
 *          FAKE_SETTLE_FAIL_MS（crash-during-settle/link-drop-settle 在 targets 后多少 ms 触发，默认 100）、
 *          FAKE_HALT_READY_FILE / FAKE_HALT_RELEASE_FILE / FAKE_HALT_BARRIER_EXTERNAL（halt-barrier 确定性屏障）、
 *          FAKE_REMOVE_FAIL_ONCE_ADDRESS（指定地址的首次 rbp 失败一次）、
 *          FAKE_DELAYED_HALT_PC（bp-hit-delayed 延迟停机时使用的 PC）。
 */

import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import net from 'node:net';

const mode = process.env.FAKE_OPENOCD_MODE ?? 'normal';
const mac = process.env.FAKE_OPENOCD_MAC ?? 'CC:68:C7:8D:B4:0C';
const version = process.env.FAKE_OPENOCD_VERSION ?? 'v0.12.0-esp32-20240318';
const delayMs = Number(process.env.FAKE_OPENOCD_DELAY_MS ?? 0) || 0;
const lateMs = Number(process.env.FAKE_LATE_MS ?? 500) || 500;
const examDelayMs = Number(process.env.FAKE_EXAMINE_DELAY_MS ?? 0) || 0;
const lateLogsMs = Number(process.env.FAKE_LATE_LOGS_MS ?? 300) || 300;
const removeFailOnceAddress = (process.env.FAKE_REMOVE_FAIL_ONCE_ADDRESS ?? '').trim().toLowerCase();
const delayedHaltPc = (process.env.FAKE_DELAYED_HALT_PC ?? '').trim().toLowerCase();
let removeFailOnceUsed = false;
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
let adapterSerial = null;
for (let index = 0; index + 1 < argv.length; index += 1) {
  if (argv[index] === '-c' && argv[index + 1].startsWith('adapter serial ')) {
    adapterSerial = argv[index + 1].slice('adapter serial '.length).trim();
  }
}
if (adapterSerial !== null && adapterSerial.toLowerCase() !== mac.toLowerCase()) {
  say(`Error: no device found for adapter serial ${adapterSerial}`);
  process.exit(10);
}

say(`Open On-Chip Debugger ${version} (2024-03-18-18:26) (fake)`);
say('Licensed under GNU GPL v2');
if (mode === 'flash-stale-verify') say('** Verify OK **');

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
    if (mode === 'cpu1-ocd-id-split') {
      // item 227 复审：OCD_ID 字段被块边界切开，必须等字段终止后再判定零值。
      // 先把 cpu0 Examination succeed 放到第二块之后，避免 targets 日志插进半行中间。
      const value = process.env.FAKE_OCD_ID_VALUE ?? '00000001';
      process.stderr.write(`Warn : [esp32s3.cpu1] Unexpected OCD_ID = ${value.slice(0, 4)}`);
      setTimeout(() => {
        process.stderr.write(`${value.slice(4)}\n`);
        say('Error: [esp32s3.cpu1] Examination failed');
        say('Info : [esp32s3.cpu0] Examination succeed');
        examined = true;
        resolveExamined();
      }, 40);
      return;
    }
    say('Info : [esp32s3.cpu0] Examination succeed');
    if (mode === 'cpu1-ocd-id-single-nonzero') {
      say('Warn : [esp32s3.cpu1] Unexpected OCD_ID = 00000001');
      say('Error: [esp32s3.cpu1] Examination failed');
      examined = true;
      resolveExamined();
      return;
    }
    if (mode === 'cpu0-ocd-id-decoy') {
      // item 227 回归：其他 target 的 Unexpected OCD_ID 不得被当成 CPU1 失败（CPU1 没有日志）。
      say('Warn : [esp32s3.cpu0] Unexpected OCD_ID = 00000000');
    } else if (mode === 'cpu1-exam-failed-only') {
      // 只有 Examination failed、没有 OCD_ID=0 形态：不得附 cpu1NotStartedHint。
      say('Error: [esp32s3.cpu1] Examination failed');
    } else {
      say('Warn : [esp32s3.cpu1] Unexpected OCD_ID = 00000000');
      say('Error: [esp32s3.cpu1] Examination failed');
    }
    examined = true;
    resolveExamined();
  }, examDelayMs);
}

let halted = mode === 'initially-halted';
let delayedBpHitPending = false;
let delayedWatchpointPending = false;
const scheduleDelayedBpHit = () => {
  if (delayedBpHitPending || breakpoints.size === 0) return;
  delayedBpHitPending = true;
  setTimeout(() => {
    delayedBpHitPending = false;
    halted = true;
    pcValue = delayedHaltPc !== '' ? delayedHaltPc : [...breakpoints][0];
    say(`Info : [esp32s3.cpu0] Target halted due to breakpoint, PC=${pcValue}`);
  }, 30);
};
const scheduleDelayedWatchpointHalt = () => {
  if (delayedWatchpointPending) return;
  delayedWatchpointPending = true;
  setTimeout(() => {
    delayedWatchpointPending = false;
    halted = true;
    say(`Info : [esp32s3.cpu0] Target halted due to watchpoint, PC=${pcValue}`);
  }, 30);
};
let targetsCalls = 0;
const targetsDelayFrom = Math.max(1, Number(process.env.FAKE_TARGETS_DELAY_FROM ?? 1) || 1);
const targetsDelayMs = Number(process.env.FAKE_TARGETS_DELAY_MS ?? 0) || 0;
let currentTarget = 'esp32s3.cpu1';
let pcValue = process.env.FAKE_OPENOCD_PC ?? '0x42015a2b';
let injected = false;
const externalPc = process.env.FAKE_OPENOCD_EXT_PC ?? '0x42015a2b';
const breakpoints = new Set();
const watchpoints = new Map();
let grandchild = null;
if (mode === 'child') {
  grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  say(`Info : fake child pid=${grandchild.pid}`);
}

const openSockets = new Set();
const server = net.createServer((socket) => {
  openSockets.add(socket);
  socket.once('close', () => openSockets.delete(socket));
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

/**
 * 按 esp_common.cfg `proc program_esp {filename args}` 的真实参数语法解析：
 * 只有字面 verify/reset/exit/compress/no_clock_boost/restore_clock/encrypt 是选项，
 * 其余每个词（包括 1/0）都会覆盖 address；verify 只为字面 verify 打开。
 * 双引号 Tcl word 按反斜杠转义还原。
 */
function tokenizeTclWords(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) break;
    if (text[index] === '"') {
      index += 1;
      let value = '';
      while (index < text.length && text[index] !== '"') {
        if (text[index] === '\\' && index + 1 < text.length) {
          value += text[index + 1];
          index += 2;
        } else {
          value += text[index];
          index += 1;
        }
      }
      if (text[index] !== '"') return null;
      index += 1;
      tokens.push(value);
    } else {
      let value = '';
      while (index < text.length && !/\s/.test(text[index])) {
        if (text[index] === '\\' && index + 1 < text.length) {
          value += text[index + 1];
          index += 2;
        } else {
          value += text[index];
          index += 1;
        }
      }
      tokens.push(value);
    }
  }
  return tokens;
}

function parseProgramEspCommand(inner) {
  const match = /^program_esp(?:\s+([\s\S]*))?$/.exec(inner.trim());
  if (match === null || match[1] === undefined) return null;
  const tokens = tokenizeTclWords(match[1]);
  if (tokens === null || tokens.length === 0) return null;
  const imagePath = tokens[0];
  if (imagePath === '') return null;
  const args = tokens.slice(1);
  let verify = false;
  let addressToken = null;
  for (const arg of args) {
    if (arg === 'verify') verify = true;
    else if (arg === 'reset' || arg === 'exit' || arg === 'compress'
      || arg === 'no_clock_boost' || arg === 'restore_clock' || arg === 'encrypt') {
      // 其余官方选项对 flash 地址/校验语义无影响，按官方分支识别避免误当 address。
    } else {
      addressToken = arg;
    }
  }
  let offset = null;
  if (addressToken !== null) {
    const offsetNumber = /^0x[0-9a-fA-F]+$/.test(addressToken)
      ? Number.parseInt(addressToken.slice(2), 16)
      : (/^\d+$/.test(addressToken) ? Number.parseInt(addressToken, 10) : Number.NaN);
    if (!Number.isSafeInteger(offsetNumber) || offsetNumber < 0) return null;
    offset = `0x${offsetNumber.toString(16)}`;
  }
  return {
    imagePath,
    args,
    verify,
    addressToken,
    offset,
  };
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
  const cpu0 = currentTarget === 'esp32s3.cpu0';
  const targetsTable = () => [
    '    TargetName         Type       Endian TapName            State       ',
    '--  ------------------ ---------- ------ ------------------ ------------',
    ` 0${currentTarget === 'esp32s3.cpu0' ? '*' : ' '} esp32s3.cpu0       esp32s3    little esp32s3.cpu0       ${halted ? 'halted' : 'running'}`,
    ` 1${currentTarget === 'esp32s3.cpu1' ? '*' : ' '} esp32s3.cpu1       esp32s3    little esp32s3.cpu1       ${halted ? 'halted' : 'running'}`,
  ].join('\n');
  if (inner === 'targets') {
    targetsCalls += 1;
    await examinedPromise;
    if (targetsDelayMs > 0 && targetsCalls >= targetsDelayFrom) await sleep(targetsDelayMs);
    // crash-during-settle / link-drop-settle 默认不在 targets 时打 halt/Reset cause，
    // 避免 settle 因“证据已齐”提前退出而错过故障注入窗口（R1 回归需要死在 settle 里）。
    if (connectLogged !== true && mode !== 'crash-during-settle' && mode !== 'link-drop-settle' && mode !== 'orphan-grandchild') {
      connectLogged = true;
      if (mode === 'late-connection-logs') setTimeout(printConnectLogs, lateLogsMs);
      else printConnectLogs();
    }
    if (mode === 'oversize') return { ok: true, value: 'x'.repeat(70 * 1024) };
    return { ok: true, value: targetsTable() };
  }
  if (inner === 'targets esp32s3.cpu0') {
    await examinedPromise;
    currentTarget = 'esp32s3.cpu0';
    return { ok: true, value: '' };
  }
  if (inner === 'esp32s3.cpu0 curstate') {
    if (mode === 'state-unknown') return { ok: true, value: 'unknown' };
    // bp-hit-delayed：目标若已在运行且设置了断点，轮询期间也会在 30ms 后命中。
    if ((mode === 'bp-hit-delayed' || mode === 'bp-hit-delayed-pc-fail') && !halted) {
      scheduleDelayedBpHit();
    }
    // watchpoint-halt-delayed：观察点触发后停在默认 PC（故意不对应任何断点地址）。
    if (mode === 'watchpoint-halt-delayed' && !halted && watchpoints.size > 0) {
      scheduleDelayedWatchpointHalt();
    }
    return { ok: true, value: halted ? 'halted' : 'running' };
  }
  if (inner.startsWith('read_memory ')) {
    if (!cpu0 || !halted) return { ok: false, error: 'Target not halted' };
    if (!injected && mode === 'fault-during-capture') {
      injected = true;
      halted = true;
      pcValue = '0x42000010';
      say(`Info : [esp32s3.cpu0] Target halted due to fault, PC=${pcValue}`);
      await sleep(15);
    }
    if (mode === 'hang-read') return new Promise(() => {});
    const [, address, widthText, countText] = /^read_memory (0x[0-9a-fA-F]+) (\d+) (\d+)$/.exec(inner) ?? [];
    const width = Number(widthText);
    const count = Number(countText);
    if (address === undefined || width !== 32 || !Number.isInteger(count) || count <= 0) {
      return { ok: false, error: 'invalid read_memory arguments' };
    }
    // 合成数据只用于测试夹具：按字返回可预测的地址派生值，不读真实内存。
    const base = Number.parseInt(address.slice(2), 16);
    const words = [];
    for (let index = 0; index < count; index += 1) {
      words.push(`0x${((base + index * 4) >>> 0).toString(16).padStart(8, '0')}`);
    }
    return { ok: true, value: words.join(' ') };
  }
  if (inner === 'halt') {
    if (!cpu0) return { ok: false, error: '' };
    if (mode === 'hang-halt') return new Promise(() => {});
    if (mode === 'halt-error') return { ok: false, error: 'Target not examined yet' };
    if (mode === 'late-halt') await sleep(lateMs);
    if (mode === 'halt-barrier') {
      // 确定性屏障：halt 已被假 OpenOCD 收到但 ACK 尚未返回，测试可在此期间撤权/推进 TTL。
      const readyFile = process.env.FAKE_HALT_READY_FILE;
      const releaseFile = process.env.FAKE_HALT_RELEASE_FILE;
      if (typeof readyFile === 'string' && readyFile !== '') writeFileSync(readyFile, String(Date.now()));
      if (typeof releaseFile === 'string' && releaseFile !== '') {
        const waitDeadline = Date.now() + 15000;
        while (!existsSync(releaseFile) && Date.now() < waitDeadline) await sleep(5);
      }
      if (process.env.FAKE_HALT_BARRIER_EXTERNAL === '1') {
        // 外部断点在 halt 在途期间接管停止：不得认领为本次 owned halt。
        halted = true;
        pcValue = externalPc;
        say(`Info : [esp32s3.cpu0] Target halted due to breakpoint, PC=${pcValue}`);
        await sleep(15);
        return { ok: true, value: '' };
      }
    }
    if (mode === 'race-probe') {
      // 外部断点在本次 halt 处理前抢先停止：只记录外部停止原因，不记录本次 debug-request。
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] Target halted due to breakpoint, PC=${pcValue}`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'race-probe-default') {
      // 单行同时带明确外部原因与通用 debug_reason=00000000：外部原因必须优先。
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] Target halted due to breakpoint, PC=${pcValue}, debug_reason=00000000`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-probe') {
      // 原因行与停止行拆分，停止行只带 debug_reason 默认值。
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] halted due to breakpoint`);
      say(`Info : [esp32s3.cpu0] Target halted, PC=${pcValue}, debug_reason=00000000`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-out-of-order') {
      // 乱序：停止行先到，原因行紧随其后。
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] Target halted, PC=${pcValue}, debug_reason=00000000`);
      await sleep(5);
      say(`Info : [esp32s3.cpu0] halted due to breakpoint`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-conflict') {
      // 原因冲突：原因行 breakpoint 与停止行 reset 冲突，不得认领停止。
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] halted due to breakpoint`);
      say(`Info : [esp32s3.cpu0] Target halted due to reset, PC=${pcValue}, debug_reason=00000000`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-missing') {
      // 原因缺失：只有停止行，没有任何原因或 debug_reason。
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] Target halted, PC=${pcValue}`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-watchpoint') {
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] halted due to watchpoint`);
      say(`Info : [esp32s3.cpu0] Target halted, PC=${pcValue}, debug_reason=00000000`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-fault') {
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] halted due to fault`);
      say(`Info : [esp32s3.cpu0] Target halted, PC=${pcValue}, debug_reason=00000000`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-reset') {
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] halted due to reset`);
      say(`Info : [esp32s3.cpu0] Target halted, PC=${pcValue}, debug_reason=00000000`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-chunked') {
      // 跨分块：两行与行内都跨多次 stderr 写入。
      halted = true;
      pcValue = externalPc;
      process.stderr.write('Info : [esp32s3.cpu0] halted due to ');
      await sleep(10);
      process.stderr.write('breakpoint\n');
      await sleep(10);
      process.stderr.write('Info : [esp32s3.cpu0] Target halted, PC=');
      await sleep(10);
      process.stderr.write(`${pcValue}, debug_reason=00000000\n`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'split-race-stdout') {
      // 跨 stdout/stderr：原因行走 stdout，停止行跨 stderr 分块。
      halted = true;
      pcValue = externalPc;
      process.stdout.write('Info : [esp32s3.cpu0] halted due to breakpoint\n');
      await sleep(15);
      process.stderr.write('Info : [esp32s3.cpu0] Target halted, PC=');
      await sleep(10);
      process.stderr.write(`${pcValue}, debug_reason=00000000\n`);
      await sleep(15);
      return { ok: true, value: '' };
    }
    if (mode === 'external-stop-precheck') {
      await sleep(60);
      if (halted) return { ok: true, value: '' };
    }
    if (!halted) {
      halted = true;
      say(`Info : [esp32s3.cpu0] Target halted due to debug-request, PC=${pcValue}`);
      await sleep(8);
    }
    return { ok: true, value: '' };
  }
  if (inner === 'resume') {
    if (!cpu0) return { ok: false, error: '' };
    if (mode === 'initially-halted') {
      say('Info : UNEXPECTED_RESUME_IN_INITIALLY_HALTED');
      return { ok: false, error: 'unexpected resume in initially-halted mode' };
    }
    if (mode === 'hang-resume') return new Promise(() => {});
    if (mode === 'bp-hit' && breakpoints.size > 0) {
      halted = true;
      pcValue = [...breakpoints][0];
      say(`Info : [esp32s3.cpu0] Target halted due to breakpoint, PC=${pcValue}`);
      await sleep(8);
      return { ok: true, value: '' };
    }
    if ((mode === 'bp-hit-delayed' || mode === 'bp-hit-delayed-pc-fail') && breakpoints.size > 0) {
      // 真实硬件语义：resume 立即返回 running，稍后才在断点处 halt。
      halted = false;
      say('Info : [esp32s3.cpu0] Target resumed');
      scheduleDelayedBpHit();
      return { ok: true, value: '' };
    }
    if (mode === 'watchpoint-halt-delayed') {
      // 观察点触发：resume 后稍晚 halt，但当前 PC 不对应任何断点。
      halted = false;
      say('Info : [esp32s3.cpu0] Target resumed');
      scheduleDelayedWatchpointHalt();
      return { ok: true, value: '' };
    }
    halted = false;
    say('Info : [esp32s3.cpu0] Target resumed');
    return { ok: true, value: '' };
  }
  if (inner === 'step') {
    if (!cpu0 || !halted) return { ok: false, error: 'Target not halted' };
    if (mode === 'step-fail') return { ok: false, error: 'step failed' };
    const next = Number.parseInt(pcValue.slice(2), 16) + 4;
    pcValue = `0x${(next >>> 0).toString(16)}`;
    return { ok: true, value: '' };
  }
  if (inner.startsWith('reset')) {
    const resetType = inner.trim().split(/\s+/)[1] ?? '';
    if (!['halt', 'run', 'init'].includes(resetType)) return { ok: false, error: 'invalid reset mode' };
    if (mode === 'reset-fail') return { ok: false, error: 'reset failed' };
    halted = resetType !== 'run';
    if (resetType !== 'run') pcValue = '0x40000400';
    return { ok: true, value: '' };
  }
  if (inner === 'bp') {
    if (breakpoints.size === 0) return { ok: true, value: '' };
    return {
      ok: true,
      value: [...breakpoints].map((address) => `Hardware breakpoint(IVA): addr=${address}, len=0x4, num=0`).join('\n'),
    };
  }
  if (inner.startsWith('bp ')) {
    if (!cpu0) return { ok: false, error: '' };
    if (mode === 'bp-full') return { ok: false, error: 'Can not find free hw breakpoint' };
    const [, address, lengthText, kind] = /^bp (0x[0-9a-fA-F]+) (\d+) (\S+)$/.exec(inner) ?? [];
    if (address === undefined || kind !== 'hw') return { ok: false, error: 'length option value not valid' };
    if (breakpoints.has(address.toLowerCase())) return { ok: false, error: 'breakpoint already set' };
    breakpoints.add(address.toLowerCase());
    return { ok: true, value: `breakpoint set at ${address}` };
  }
  if (inner.startsWith('rbp ')) {
    if (!cpu0) return { ok: false, error: '' };
    const address = inner.slice(4).trim().toLowerCase();
    if (mode === 'remove-fail' && breakpoints.has(address)) return { ok: false, error: 'failed to remove breakpoint (fake)' };
    if (mode === 'remove-still-listed' && breakpoints.has(address)) return { ok: true, value: '' };
    if (removeFailOnceAddress !== '' && address === removeFailOnceAddress
      && breakpoints.has(address) && !removeFailOnceUsed) {
      removeFailOnceUsed = true;
      return { ok: false, error: 'failed to remove breakpoint once (fake)' };
    }
    if (!breakpoints.delete(address)) return { ok: false, error: `Error during removal of breakpoint at address ${address}` };
    return { ok: true, value: '' };
  }
  if (inner === 'wp') {
    if (watchpoints.size === 0) return { ok: true, value: '' };
    return {
      ok: true,
      value: [...watchpoints.entries()].map(([address, info]) => `address: ${address}, len: 0x0000000${info.length}, r/w/a: ${info.access}, value: 0x00000000, mask: 0xffffffffffffffff`).join('\n'),
    };
  }
  if (inner.startsWith('wp ')) {
    if (!cpu0) return { ok: false, error: '' };
    if (mode === 'wp-full' || watchpoints.size >= 2) return { ok: false, error: 'Hardware resource already used.' };
    const [, address, lengthText, access] = /^wp (0x[0-9a-fA-F]+) (\d+) ([rwa])$/.exec(inner) ?? [];
    if (address === undefined) return { ok: false, error: 'invalid watchpoint arguments' };
    watchpoints.set(address.toLowerCase(), { length: Number(lengthText), access });
    return { ok: true, value: '' };
  }
  if (inner.startsWith('rwp ')) {
    if (!cpu0) return { ok: false, error: '' };
    const address = inner.slice(4).trim().toLowerCase();
    if (mode === 'remove-fail' && watchpoints.has(address)) return { ok: false, error: 'failed to remove watchpoint (fake)' };
    if (mode === 'remove-still-listed' && watchpoints.has(address)) return { ok: true, value: '' };
    if (!watchpoints.delete(address)) return { ok: false, error: `Error during removal of watchpoint at address ${address}` };
    return { ok: true, value: '' };
  }
  if (inner.startsWith('reg ')) {
    if (!cpu0 || !halted) return { ok: false, error: 'Target not examined yet' };
    // 在指定文件门闩等待（用于两个真实调试会话交错测试中的确定性并发窗口）。
    const regReady = process.env.FAKE_REG_READY_FILE;
    const regRelease = process.env.FAKE_REG_RELEASE_FILE;
    if (typeof process.env.FAKE_REG_ENABLE_FILE === 'string' && existsSync(process.env.FAKE_REG_ENABLE_FILE) && typeof regReady === 'string' && regReady !== '' && typeof regRelease === 'string' && regRelease !== '' && !existsSync(regReady)) {
      writeFileSync(regReady, String(Date.now()));
      const until = Date.now() + 8000;
      while (!existsSync(regRelease) && Date.now() < until) await sleep(5);
    }
    const extStopFile = process.env.FAKE_EXT_STOP_FILE;
    if (!injected && typeof extStopFile === 'string' && extStopFile !== '' && existsSync(extStopFile)) {
      injected = true;
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] Target halted due to breakpoint, PC=${pcValue}`);
    }
    if (!injected && mode === 'reset-during-capture' && inner === 'reg ps') {
      injected = true;
      halted = true;
      pcValue = '0x40000400';
      say('Info : [esp32s3.cpu0] Reset cause (3) - (Software core reset)');
      say(`Info : [esp32s3.cpu0] Target halted due to reset, PC=${pcValue}`);
      await sleep(15);
    }
    if (!injected && mode === 'fault-during-capture' && inner === 'reg a1') {
      injected = true;
      halted = true;
      pcValue = '0x42000010';
      say(`Info : [esp32s3.cpu0] Target halted due to fault, PC=${pcValue}`);
      await sleep(15);
    }
    if (!injected && mode === 'restop-during-read' && inner === 'reg ps') {
      injected = true;
      halted = true;
      pcValue = '0x42000020';
      say(`Info : [esp32s3.cpu0] Target halted due to breakpoint, PC=${pcValue}`);
      await sleep(15);
    }
    if (mode === 'reg-error' && inner === 'reg ps') return { ok: false, error: 'register ps unavailable' };
    if ((mode === 'bp-hit-delayed-pc-fail' || mode === 'reg-pc-fail') && inner === 'reg pc') {
      return { ok: false, error: 'register pc unavailable (fake)' };
    }
    if (mode === 'hang-read' && inner === 'reg pc') return new Promise(() => {});
    const name = inner.slice(4);
    const values = {
      pc: pcValue,
      ps: process.env.FAKE_OPENOCD_PS ?? '0x00060920',
      a1: process.env.FAKE_OPENOCD_A1 ?? '0x3fcdb1a0',
      a0: '0x82012883',
      a15: '0x00fdfefb',
      epc1: '0x42015210',
      exccause: '0x00000000',
      excvaddr: '0x00000000',
    };
    if (!Object.hasOwn(values, name)) return { ok: false, error: `register ${name} not found in current target` };
    return { ok: true, value: `${name} (/32): ${values[name]}` };
  }
  if (inner.startsWith('program_esp')) {
    const parsed = parseProgramEspCommand(inner);
    if (parsed === null || parsed.offset === null) return { ok: false, error: 'invalid program_esp arguments' };
    // 官方 program_esp 用 echo 输出进度到 OpenOCD 日志（stderr），最终裸 return 返回空串。
    say(`** program_esp input args <${parsed.args.join(' ')}> **`);
    say(`Info : [fake] program_esp address=${parsed.offset} verify=${parsed.verify ? 1 : 0}`);
    if (mode === 'flash-hang') return new Promise(() => {});
    if (mode === 'flash-empty-return') return { ok: true, value: '' };
    say('** Programming Started **');
    if (mode === 'flash-error') return { ok: false, error: '** Programming Failed **' };
    say('** Programming Finished in 1 ms **');
    if (parsed.verify) {
      say('** Verify Started **');
      if (mode === 'flash-verify-fail') return { ok: false, error: '** Verify Failed **' };
      if (mode === 'flash-verify-missing' || mode === 'flash-stale-verify') return { ok: true, value: '' };
      if (mode === 'flash-noisy') {
        process.stdout.write(`noise-output-${'o'.repeat(12000)}-TAIL-MARKER\n`);
        process.stderr.write(`noise-error-${'e'.repeat(12000)}-TAIL-MARKER\n`);
        return { ok: true, value: '' };
      }
      say('** Verify OK **');
    } else if (mode === 'flash-noisy') {
      process.stdout.write(`noise-output-${'o'.repeat(12000)}-TAIL-MARKER\n`);
      process.stderr.write(`noise-error-${'e'.repeat(12000)}-TAIL-MARKER\n`);
    }
    return { ok: true, value: '' };
  }
  if (inner.startsWith('flash erase_address')) {
    const match = /^flash erase_address (0x[0-9a-fA-F]+|\d+) (0x[0-9a-fA-F]+|\d+)$/.exec(inner);
    if (match === null) return { ok: false, error: 'invalid flash erase_address arguments' };
    if (mode === 'flash-hang') return new Promise(() => {});
    if (mode === 'flash-error') return { ok: false, error: 'flash erase failed (fake)' };
    return {
      ok: true,
      value: `** Erasing flash **\nerase_address offset=${match[1]} size=${match[2]}\n** Erase Finished **`,
    };
  }
  return { ok: false, error: `invalid command name "${inner}"` };
}

async function handle(script, socket) {
  if (script === 'shutdown') {
    say('Info : shutdown command invoked (fake)');
    if (mode === 'no-shutdown' || mode === 'child' || mode === 'orphan-grandchild') return;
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
  if (mode === 'disconnect-on-read' && (inner.startsWith('reg ') || inner.startsWith('read_memory '))) {
    socket.destroy();
    setTimeout(() => process.exit(3), 20);
    return;
  }
  // N4：在 targets 回包前先脱离 spawn 一个独立孙进程并打印 pid，随后根进程在回包后退出。
  if (inner === 'targets' && mode === 'orphan-grandchild' && !connectLogged) {
    connectLogged = true;
    let orphanPid = null;
    if (process.platform === 'win32') {
      const { execFileSync } = await import('node:child_process');
      orphanPid = Number(execFileSync('powershell.exe', [
        '-NoProfile', '-Command',
        `(Start-Process -FilePath '${process.execPath}' -ArgumentList '-e','setTimeout(()=>{},60000)' -PassThru -WindowStyle Hidden).Id`,
      ], { encoding: 'utf8' }).trim());
    } else {
      const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
        stdio: 'ignore',
        detached: true,
      });
      orphan.unref();
      orphanPid = orphan.pid;
    }
    say(`Info : orphan grandchild pid=${orphanPid}`);
  }
  const result = await executeCommand(inner);
  if (inner === process.env.FAKE_DELAY_COMMAND) await sleep(150);
  const branch = result.ok ? wrapper.okBranch : wrapper.errBranch;
  const evaluated = evaluateSet(branch, { __skylight_err: result.ok ? result.value : result.error });
  writeRaw(socket, evaluated.output);
  // R1 故障注入必须在 targets 的回包真正写出之后再发生（settle 窗口起点）。
  if (inner === 'targets' && mode === 'crash-during-settle') {
    const failMs = Number(process.env.FAKE_SETTLE_FAIL_MS ?? 100) || 100;
    setTimeout(() => {
      say('Info : fake crashing during connection settle');
      process.exit(6);
    }, failMs);
  }
  if (inner === 'targets' && mode === 'link-drop-settle') {
    const failMs = Number(process.env.FAKE_SETTLE_FAIL_MS ?? 100) || 100;
    setTimeout(() => {
      say('Info : fake dropping Tcl link during connection settle');
      for (const openSocket of [...openSockets]) {
        try { openSocket.destroy(); } catch { /* closed */ }
      }
    }, failMs);
  }
  if (inner === 'targets' && mode === 'orphan-grandchild' && connectLogged) {
    connectLogged = 'done';
    setTimeout(() => process.exit(0), 80);
  }  if (mode === 'external-stop-precheck' && inner === 'esp32s3.cpu0 curstate'
    && !injected && !halted && result.ok === true && result.value === 'running') {
    injected = true;
    setTimeout(() => {
      halted = true;
      pcValue = externalPc;
      say(`Info : [esp32s3.cpu0] Target halted due to breakpoint, PC=${pcValue}`);
    }, 10);
  }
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
