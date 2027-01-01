#!/usr/bin/env node
/**
 * 非 ESP 的通用 SWD 假 OpenOCD（离线测试夹具，不连接真实探针/目标）。
 *
 * 启动参数契约与真实 OpenOCD SWD 选择一致：
 *   -f interface/cmsis-dap.cfg
 *   [-c "adapter serial <serial>"]
 *   -c "transport select swd"
 *   -f target/stm32f4x.cfg
 * 默认目标是 ARM Cortex-M 的 stm32f4x.cpu；接口/目标配置文件可由环境变量
 * FAKE_SWD_EXPECT_INTERFACE / FAKE_SWD_EXPECT_TARGET / FAKE_SWD_TARGET_NAME 覆盖，
 * 用于验证配置可实际选择而不是写死 ESP32-S3 JTAG。
 *
 * 模式：normal / wrong-transport / no-serial / no-dpidr / serial-mismatch /
 * target-missing / target-multi / target-duplicate / dap-fail / dap-empty /
 * chip-id-mismatch / chip-id-read-fail / chip-id-missing / chip-id-malformed / chip-id-zero /
 * flash-error / flash-verify-fail / flash-verify-missing / flash-verify-wrong-count /
 * flash-hang / flash-noisy / flash-stale-verify / erase-error / reset-fail /
 * fault-missing-reg / fault-partial / fault-partial-multi / fault-partial-overlap-last / fault-malformed / fault-all-missing /
 * fault-nonfault-reg-fail / fault-partial-mixed / fault-target-not-examined /
 * fault-partial-noisy / fault-permission / fault-timeout / fault-syntax /
 * no-shutdown / bind-fail
 */
import { existsSync, statSync } from 'node:fs';
import net from 'node:net';

const mode = process.env.FAKE_OPENOCD_MODE ?? process.env.FAKE_SWD_MODE ?? 'normal';
const version = process.env.FAKE_OPENOCD_VERSION ?? 'v0.12.0-esp32-20240318';
const serial = process.env.FAKE_SWD_LOG_SERIAL ?? 'SN-SWD-0001';
const expectedInterface = process.env.FAKE_SWD_EXPECT_INTERFACE ?? 'interface/cmsis-dap.cfg';
const expectedTarget = process.env.FAKE_SWD_EXPECT_TARGET ?? 'target/stm32f4x.cfg';
const targetName = process.env.FAKE_SWD_TARGET_NAME ?? 'stm32f4x.cpu';
const chipIdcode = process.env.FAKE_SWD_CHIP_IDCODE ?? '0x10036413';
const identityRegister = process.env.FAKE_SWD_IDENTITY_REGISTER ?? '0xe0042000';
const optrRegister = '0x40022040';
const uidBase = 0x0bfa0700;
const optrWord = process.env.FAKE_SWD_OPTR ?? '0x000000aa';
const uidWords = (process.env.FAKE_SWD_UID ?? '0x01234567,0x89abcdef,0x01234567')
  .split(/[,\s]+/).filter(Boolean).map((word) => word.toLowerCase());
const FRAME = '\x1a';
const say = (line) => process.stderr.write(`${line}\n`);

const argv = process.argv.slice(2);
const problems = [];
function hasPair(flag, value) {
  for (let index = 0; index + 1 < argv.length; index += 1) {
    if (argv[index] === flag && argv[index + 1] === value) return index;
  }
  return -1;
}
const requiredPairs = [
  ['-c', 'gdb_port disabled'],
  ['-c', 'telnet_port disabled'],
  ['-c', 'tcl_port 0'],
  ['-c', 'bindto 127.0.0.1'],
  ['-f', expectedInterface],
  ['-c', 'transport select swd'],
  ['-f', expectedTarget],
];
const positions = {};
for (const [flag, value] of requiredPairs) {
  const position = hasPair(flag, value);
  if (position < 0) problems.push(`${flag} ${value}`);
  else positions[value] = position;
}
if (argv.indexOf('-s') < 0 || argv[argv.indexOf('-s') + 1] === undefined || argv[argv.indexOf('-s') + 1] === '') {
  problems.push('-s <dir>');
}
if (hasPair('-f', 'board/esp32s3-builtin.cfg') >= 0) problems.push('ESP32-S3 JTAG board config is not SWD');
if (hasPair('-c', 'transport select jtag') >= 0) problems.push('JTAG transport is not SWD');
if (positions[expectedInterface] !== undefined && positions[`transport select swd`] !== undefined
  && positions[expectedInterface] > positions[`transport select swd`]) {
  problems.push('interface config must load before transport select swd');
}
if (positions[`transport select swd`] !== undefined && positions[expectedTarget] !== undefined
  && positions[`transport select swd`] > positions[expectedTarget]) {
  problems.push('transport select swd must run before target config');
}
if (!process.env.FAKE_SWD_ALLOW_BAD_ARGS && problems.length > 0) {
  say(`Error: fake SWD OpenOCD arguments invalid: ${problems.join(' | ')}`);
  process.exit(9);
}
let adapterSerial = null;
for (let index = 0; index + 1 < argv.length; index += 1) {
  if (argv[index] === '-c' && argv[index + 1].startsWith('adapter serial ')) {
    adapterSerial = argv[index + 1].slice('adapter serial '.length).trim();
  }
}
if (adapterSerial !== null && mode !== 'serial-mismatch' && adapterSerial !== serial) {
  say(`Error: no device found for adapter serial ${adapterSerial}`);
  process.exit(10);
}

say(`Open On-Chip Debugger ${version} (2024-03-18-18:26) (fake-swd)`);
say('Licensed under GNU GPL v2');
if (mode === 'flash-stale-verify') say('** Verify OK **');
say('Info : CMSIS-DAP: SWD supported');
say('Info : CMSIS-DAP: Interface Initialised (SWD)');
if (mode !== 'no-serial') say(`Info : CMSIS-DAP: Serial# = ${serial}`);
if (mode !== 'no-dpidr') say('Info : SWD DPIDR 0x2ba01477');
say(`Info : ${targetName}: hardware has 6 breakpoints, 4 watchpoints`);
if (mode === 'bind-fail') {
  say("Error: couldn't bind tcp server to port 4444");
  process.exit(1);
}

let halted = false;
let currentTarget = null;
let selectedAp = 0;
let writeCount = 0;
let verifyCount = 0;
let eraseCount = 0;

function writeRaw(socket, text) {
  try { socket.write(`${text}${FRAME}`); } catch { /* closed */ }
}

function parseWrapper(script) {
  const text = script.trim();
  const match = /^if \{\[catch \{([\s\S]*?)\} __skylight_err\]\} \{([\s\S]*?)\} else \{([\s\S]*?)\}$/.exec(text);
  if (match === null) return null;
  return { inner: match[1].trim(), errBranch: match[2].trim(), okBranch: match[3].trim() };
}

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
    if (!Object.hasOwn(variables, name)) return { ok: false, output: `can't read "${name}": no such variable` };
    out += variables[name];
  }
  return { ok: true, output: out };
}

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

function parseAddress(text) {
  if (/^0x[0-9a-fA-F]+$/.test(text)) return Number.parseInt(text.slice(2), 16);
  if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
  return Number.NaN;
}

function parseImageCommand(inner, { allowEraseFlags = false } = {}) {
  const tokens = tokenizeTclWords(inner);
  if (tokens === null || tokens.length < 4) return null;
  if (tokens[0] !== 'flash') return null;
  const verb = tokens[1];
  if (allowEraseFlags) {
    if (verb !== 'write_image') return null;
  } else if (verb !== 'verify_image') {
    return null;
  }
  let index = 2;
  if (allowEraseFlags) {
    while (index < tokens.length && (tokens[index] === 'erase' || tokens[index] === 'unlock')) index += 1;
  }
  const imagePath = tokens[index];
  const offsetText = tokens[index + 1];
  const format = tokens[index + 2];
  if (typeof imagePath !== 'string' || imagePath === '' || typeof offsetText !== 'string' || format !== 'bin') return null;
  if (tokens.length !== index + 3) return null;
  const offsetNumber = parseAddress(offsetText);
  if (!Number.isSafeInteger(offsetNumber) || offsetNumber < 0) return null;
  return { imagePath, offset: `0x${offsetNumber.toString(16)}`, format };
}

function parseEraseCommand(inner) {
  const tokens = tokenizeTclWords(inner);
  if (tokens === null || tokens.length < 4) return null;
  if (tokens[0] !== 'flash' || tokens[1] !== 'erase_address') return null;
  let index = 2;
  if (tokens[index] === 'unlock') index += 1;
  if (tokens.length !== index + 2) return null;
  const address = parseAddress(tokens[index]);
  const length = parseAddress(tokens[index + 1]);
  if (!Number.isSafeInteger(address) || address < 0 || !Number.isSafeInteger(length) || length <= 0) return null;
  return { address: `0x${address.toString(16)}`, length: `0x${length.toString(16)}` };
}

function fileSizeOf(path) {
  try { return statSync(path).size; } catch { return null; }
}

async function executeCommand(inner) {
  if (inner === 'transport select') {
    return { ok: true, value: mode === 'wrong-transport' ? 'jtag' : 'swd' };
  }
  if (inner === 'dap info') {
    if (currentTarget === null) return { ok: false, error: 'no target selected for dap info' };
    if (mode === 'dap-fail') return { ok: false, error: 'dap info failed (fake SWD)' };
    if (mode === 'dap-empty') return { ok: true, value: '' };
    return { ok: true, value: 'AP ID register 0x24770011\n    Type is MEM-AP AHB3\nMEM-AP BASE 0xe00ff003' };
  }
  if (inner.startsWith('dap apsel ')) {
    if (currentTarget === null) return { ok: false, error: 'no target selected for dap apsel' };
    const apNumber = inner.slice('dap apsel '.length).trim();
    if (!/^[0-1]$/.test(apNumber)) return { ok: false, error: `invalid AP number ${apNumber}` };
    if (mode === 'apsel-fail') return { ok: false, error: 'dap apsel failed (fake SWD)' };
    selectedAp = Number(apNumber);
    return { ok: true, value: '' };
  }
  if (inner.startsWith('read_memory ')) {
    if (currentTarget === null) return { ok: false, error: 'no target selected for read_memory' };
    const match = /^read_memory (0x[0-9a-fA-F]+) 32 ([0-9]+)$/.exec(inner);
    if (match === null) return { ok: false, error: 'invalid read_memory arguments' };
    const address = Number.parseInt(match[1].slice(2), 16) >>> 0;
    const count = Number.parseInt(match[2], 10);
    const parsedRegister = Number.parseInt(identityRegister, 16) >>> 0;
    if (address === parsedRegister && count === 1) {
      if (mode === 'chip-id-read-fail') {
        return { ok: false, error: `Failed to read memory at ${identityRegister} (fake SWD)` };
      }
      if (mode === 'chip-id-missing') return { ok: true, value: '' };
      if (mode === 'chip-id-malformed') return { ok: true, value: 'not-a-hex-word' };
      if (mode === 'chip-id-zero') return { ok: true, value: '0x00000000' };
      if (mode === 'chip-id-mismatch') {
        return { ok: true, value: process.env.FAKE_SWD_CHIP_IDCODE ?? '0x10036410' };
      }
      return { ok: true, value: chipIdcode };
    }
    if (address === Number.parseInt(optrRegister, 16) && count === 1) {
      if (mode === 'security-state-read-fail') return { ok: false, error: `Failed to read memory at ${optrRegister} (fake SWD)` };
      if (mode === 'security-state-malformed') return { ok: true, value: 'not-a-hex-word' };
      return { ok: true, value: optrWord };
    }
    if (address >= uidBase && address < uidBase + 12 && count === 1) {
      if (mode === 'uid-read-fail') return { ok: false, error: `Failed to read memory at ${match[1]} (fake SWD)` };
      return { ok: true, value: uidWords[(address - uidBase) / 4] ?? '0x00000000' };
    }
    if (address === uidBase && count === 3) {
      if (mode === 'uid-read-fail') return { ok: false, error: `Failed to read memory at ${uidBase} (fake SWD)` };
      if (mode === 'uid-missing') return { ok: true, value: '' };
      if (mode === 'uid-malformed') return { ok: true, value: '0x01234567' };
      if (mode === 'uid-zero') return { ok: true, value: '0x00000000 0x00000000 0x00000000' };
      if (mode === 'uid-extra-word') return { ok: true, value: `${uidWords.slice(0, 3).join(' ')} 0xdeadbeef` };
      if (mode === 'uid-address-echo') return { ok: true, value: `0x0bfa0700 ${uidWords.slice(0, 3).join(' ')}` };
      return { ok: true, value: uidWords.slice(0, 3).join(' ') };
    }
    if (Number.isSafeInteger(address) && count > 0 && count <= 1024) {
      const word = address >= 0x20000000 && address < 0x20100000 ? '0x20002000' : '0x00000000';
      return { ok: true, value: Array.from({ length: count }, () => word).join(' ') };
    }
    return { ok: false, error: `unexpected read_memory address ${match[1]} count ${count}` };
  }
  if (inner === 'targets') {
    const state = halted ? 'halted' : 'running';
    const row = (number, name, type) => ` ${number}${number === 0 ? '*' : ' '} ${name} ${type} little ${name} ${state}`;
    const header = '    TargetName         Type       Endian TapName            State\n--  ------------------ ---------- ------ ------------------ ------------';
    if (mode === 'target-missing') return { ok: true, value: `${header}\n${row(0, 'nrf52.cpu', 'cortex_m')}` };
    if (mode === 'target-multi') {
      return { ok: true, value: `${header}\n${row(0, 'cortex_m.cpu', 'cortex_m')}\n${row(1, 'nrf52.cpu', 'cortex_m')}` };
    }
    if (mode === 'target-duplicate') {
      return { ok: true, value: `${header}\n${row(0, targetName, 'cortex_m')}\n${row(1, targetName, 'cortex_m')}` };
    }
    return { ok: true, value: `${header}\n${row(0, targetName, 'cortex_m')}` };
  }
  if (inner.startsWith('targets ')) {
    const selected = inner.slice('targets '.length).trim();
    if (selected !== targetName) return { ok: false, error: `target ${selected} not found` };
    currentTarget = selected;
    return { ok: true, value: '' };
  }
  if (inner === `${targetName} curstate`) {
    return { ok: true, value: halted ? 'halted' : 'running' };
  }
  if (inner === 'halt') {
    if (currentTarget === null) return { ok: false, error: 'no target selected for halt' };
    halted = true;
    say(`Info : [${targetName}] Target halted due to debug-request, PC=0x08000000`);
    return { ok: true, value: '' };
  }
  if (inner === 'resume') {
    if (currentTarget === null) return { ok: false, error: 'no target selected for resume' };
    halted = false;
    return { ok: true, value: '' };
  }
  if (inner === 'step') {
    if (currentTarget === null) return { ok: false, error: 'no target selected for step' };
    halted = true;
    say(`Info : [${targetName}] Target halted due to debug-request, PC=0x08000004`);
    return { ok: true, value: '' };
  }
  if (inner.startsWith('reg ')) {
    if (currentTarget === null) return { ok: false, error: 'no target selected for reg' };
    const name = inner.slice('reg '.length).trim();
    // 按真实 OpenOCD Cortex-M 寄存器命名：xPSR（不是 psr）。
    const values = {
      pc: '0x08000000', lr: '0x08000101', sp: '0x20002000', xPSR: '0x01000000',
      ps: '0x00000000', a1: '0x20002000', a0: '0x00000000',
      // ARM Cortex-M fault registers（与 target profile registerSchema.faultRegisters 对齐）
      cfsr: '0x00000000', hfsr: '0x40000000', mmfar: '0x00000000', bfar: '0x00000000',
      dfsr: '0x00000000', sfsr: '0x00000000', sfar: '0x00000000',
    };
    for (let index = 0; index <= 12; index += 1) values[`r${index}`] = `0x${(0x20000000 + index * 4).toString(16)}`;
    const faultNames = new Set(['cfsr', 'hfsr', 'mmfar', 'bfar', 'dfsr', 'sfsr', 'sfar']);
    if (mode === 'fault-all-missing' && faultNames.has(name)) {
      return { ok: false, error: `invalid register ${name}` };
    }
    if (mode === 'fault-nonfault-reg-fail' && name === 'pc') {
      return { ok: false, error: `invalid register ${name}` };
    }
    if (mode === 'fault-partial-mixed' && (name === 'hfsr' || name === 'pc')) {
      return { ok: false, error: `invalid register ${name}` };
    }
    if (mode === 'fault-missing-reg' && name === 'cfsr') {
      return { ok: false, error: `invalid register ${name}` };
    }
    if (mode === 'fault-partial' && name === 'hfsr') {
      return { ok: false, error: `Failed to read register ${name} (fake SWD partial)` };
    }
    if (mode === 'fault-partial-multi' && (name === 'hfsr' || name === 'bfar')) {
      return { ok: false, error: `Failed to read register ${name} (fake SWD partial)` };
    }
    if (mode === 'fault-partial-overlap-last' && (name === 'cfsr' || name === 'hfsr')) {
      return { ok: false, error: `Failed to read register ${name} (fake SWD partial)` };
    }
    if (mode === 'fault-partial-noisy' && name === 'hfsr') {
      return { ok: false, error: `Failed to read register ${name}\n\tat C:\\Users\\secret\\probe.cfg and /home/secret/fw.elf \u001b[31mboom\u001b[0m\u0000   end` };
    }
    if (mode === 'fault-target-not-examined' && name === 'hfsr') {
      return { ok: false, error: `invalid register ${name}; target not examined` };
    }
    if (mode === 'fault-permission' && name === 'hfsr') {
      return { ok: false, error: `permission denied reading register ${name}; device not found` };
    }
    if (mode === 'fault-timeout' && name === 'hfsr') {
      return { ok: false, error: `timeout while reading register ${name}; target not found` };
    }
    if (mode === 'fault-syntax' && name === 'hfsr') {
      return { ok: false, error: `syntax error in register command; target not found` };
    }
    if (mode === 'fault-malformed' && name === 'bfar') {
      return { ok: true, value: 'not-a-register-value' };
    }
    if (!Object.hasOwn(values, name)) return { ok: false, error: `invalid register ${name}` };
    return { ok: true, value: values[name] };
  }
  if (inner.startsWith('flash write_image')) {
    const parsed = parseImageCommand(inner, { allowEraseFlags: true });
    if (parsed === null) return { ok: false, error: 'invalid flash write_image arguments' };
    if (currentTarget === null) return { ok: false, error: 'no target selected' };
    if (mode === 'flash-hang') return new Promise(() => {});
    if (mode === 'flash-error') return { ok: false, error: 'flash write_image failed (fake SWD)' };
    writeCount += 1;
    const size = fileSizeOf(parsed.imagePath);
    if (size === null) return { ok: false, error: `cannot open image ${parsed.imagePath}` };
    if (mode === 'flash-noisy') {
      process.stdout.write(`noise-output-${'o'.repeat(12000)}-TAIL-MARKER\n`);
      process.stderr.write(`noise-error-${'e'.repeat(12000)}-TAIL-MARKER\n`);
    }
    // 真实 OpenOCD 的 `flash write_image` 用 command_print 生成 Tcl 结果（非 echo 日志）。
    return { ok: true, value: `wrote ${size} bytes from file ${parsed.imagePath} in 0.001s (100.000 KiB/s)` };
  }
  if (inner.startsWith('flash verify_image')) {
    const parsed = parseImageCommand(inner, { allowEraseFlags: false });
    if (parsed === null) return { ok: false, error: 'invalid flash verify_image arguments' };
    if (currentTarget === null) return { ok: false, error: 'no target selected' };
    if (mode === 'flash-hang') return new Promise(() => {});
    if (mode === 'flash-verify-fail') return { ok: false, error: 'verify_image failed: mismatch in flash (fake SWD)' };
    verifyCount += 1;
    if (mode === 'flash-verify-missing' || mode === 'flash-stale-verify' || mode === 'flash-noisy') {
      return { ok: true, value: '' };
    }
    const size = fileSizeOf(parsed.imagePath);
    if (size === null) return { ok: false, error: `cannot open image ${parsed.imagePath}` };
    const verified = mode === 'flash-verify-wrong-count' ? Math.max(0, size - 1) : size;
    // 真实 OpenOCD 的 `flash verify_image` 用 command_print 返回 `verified N bytes ...` 作为 Tcl 结果。
    return { ok: true, value: `verified ${verified} bytes from file ${parsed.imagePath} in 0.002s (100.000 KiB/s)` };
  }
  if (inner.startsWith('flash erase_address')) {
    const parsed = parseEraseCommand(inner);
    if (parsed === null) return { ok: false, error: 'invalid flash erase_address arguments' };
    if (mode === 'flash-hang') return new Promise(() => {});
    if (mode === 'flash-error' || mode === 'erase-error') return { ok: false, error: 'flash erase failed (fake SWD)' };
    eraseCount += 1;
    say(`erase_address offset=${parsed.address} size=${parsed.length}`);
    return { ok: true, value: '' };
  }
  if (inner.startsWith('reset')) {
    const resetType = inner.trim().split(/\s+/)[1] ?? '';
    if (!['halt', 'run', 'init'].includes(resetType)) return { ok: false, error: 'invalid reset mode' };
    if (mode === 'reset-fail') return { ok: false, error: 'reset failed (fake SWD)' };
    halted = resetType !== 'run';
    return { ok: true, value: '' };
  }
  return { ok: false, error: `invalid command name "${inner}"` };
}

const openSockets = new Set();
const server = net.createServer((socket) => {
  openSockets.add(socket);
  socket.once('close', () => openSockets.delete(socket));
  socket.setNoDelay?.(true);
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

async function handle(script, socket) {
  if (script === 'shutdown') {
    say('Info : shutdown command invoked (fake-swd)');
    if (mode === 'no-shutdown') return;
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
  say(`Info : [fake-swd] cmd ${inner}`);
  const result = await executeCommand(inner);
  const branch = result.ok ? wrapper.okBranch : wrapper.errBranch;
  const evaluated = evaluateSet(branch, { __skylight_err: result.ok ? result.value : result.error });
  writeRaw(socket, evaluated.output);
}

server.on('error', (error) => {
  say(`Error: fake-swd server error ${error?.code ?? error?.message ?? error}`);
  process.exit(1);
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  say(`Info : [fake-swd] bind 127.0.0.1:${address.port}`);
  say(`Info : Listening on port ${address.port} for tcl connections`);
});

process.on('uncaughtException', (error) => {
  say(`Error: fake-swd uncaught ${error?.message ?? error}`);
  process.exit(7);
});
