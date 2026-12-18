#!/usr/bin/env node
/**
 * 只读/短 halt 探测真实 OpenOCD Tcl 命令语法（Phase 2A 取证用）。
 * 仅执行 targets/状态查询/reg/read_memory/短 halt+resume/shutdown；不 reset、不写内存、不设断点。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';

const TOOL = process.env.SKYLIGHT_OPENOCD_PATH
  || 'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\bin\\openocd.exe';
const SCRIPTS = process.env.SKYLIGHT_OPENOCD_SCRIPTS
  || 'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\share\\openocd\\scripts';
const FRAME = '\x1a';
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

const child = spawn(TOOL, [
  '-s', SCRIPTS,
  '-c', 'gdb_port disabled',
  '-c', 'telnet_port disabled',
  '-c', 'tcl_port 0',
  '-c', 'bindto 127.0.0.1',
  '-f', 'board/esp32s3-builtin.cfg',
], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

let log = '';
let port = null;
let examined = false;
child.stdout.on('data', (d) => { log += d.toString('utf8'); });
child.stderr.on('data', (d) => {
  const text = d.toString('utf8');
  log += text;
  const match = /Listening on port (\d+) for tcl connections/.exec(log);
  if (match && port === null) port = Number(match[1]);
  if (/\[esp32s3\.cpu0\] Examination succeed/.test(log)) examined = true;
});
const started = Date.now();
while ((port === null || !examined) && Date.now() - started < 20_000) await sleep(50);
console.log('PORT', port, 'EXAMINED', examined);
if (port === null) { console.log(log.slice(-4000)); child.kill(); process.exit(1); }

const socket = net.connect({ host: '127.0.0.1', port });
await new Promise((resolve, reject) => {
  socket.once('connect', resolve);
  socket.once('error', reject);
});
socket.setEncoding('utf8');
let buffer = '';
const pending = [];
socket.on('data', (chunk) => {
  buffer += chunk;
  let end = buffer.indexOf(FRAME);
  while (end >= 0) {
    const reply = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    const waiter = pending.shift();
    if (waiter) waiter(reply);
    end = buffer.indexOf(FRAME);
  }
});
function raw(cmd) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${cmd}`)), 4000);
    pending.push((reply) => { clearTimeout(timer); resolve(reply); });
    socket.write(`${cmd}${FRAME}`);
  });
}
function wrapped(inner) {
  return `if {[catch {${inner}} __skylight_err]} {set __skylight_ret "##SKYLIGHT-ERR:$__skylight_err"} else {set __skylight_ret "##SKYLIGHT-OK:$__skylight_err"}`;
}
async function cmd(inner) {
  const reply = await raw(wrapped(inner));
  console.log(`CMD ${inner}\n  -> ${JSON.stringify(reply)}`);
  return reply;
}

await sleep(600);
await cmd('targets esp32s3.cpu0');
await cmd('halt');
for (let i = 0; i < 6; i += 1) await cmd(`bp 0x42015a${(0x40 + i * 4).toString(16)} 4 hw`);
await cmd('bp');
for (let i = 0; i < 6; i += 1) await cmd(`rbp 0x42015a${(0x40 + i * 4).toString(16)}`);
for (let i = 0; i < 4; i += 1) await cmd(`wp 0x3fcdb1${(0xa0 + i * 4).toString(16)} 4 w`);
await cmd('wp');
for (let i = 0; i < 4; i += 1) await cmd(`rwp 0x3fcdb1${(0xa0 + i * 4).toString(16)}`);
await cmd('resume');
await raw('shutdown');
socket.destroy();
await sleep(500);
try { child.kill(); } catch {}
console.log('DONE');
process.exit(0);
