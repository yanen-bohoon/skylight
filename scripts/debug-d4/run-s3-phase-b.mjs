#!/usr/bin/env node
/**
 * D4 Phase B：ESP32-S3 真实端到端（OpenOCD → Host → dev MCP → 窗口）。
 *
 * 与 Phase A 的 `run-d4-e2e.mjs` 相同的隔离形状，但使用**真实 ESP-IDF OpenOCD**、真实
 * USB-JTAG 探针与真实 S3 板；不设 `SKYLIGHT_OPENOCD_PREFIX_ARGS`（假工具接缝）。
 *
 * 只做 runbook §12 允许的操作：OpenOCD `init`/`targets`/短 `halt`/读 `pc/ps/a1`/`resume`/
 * `shutdown`。不 reset、不 flash/load、不写内存、不设断点、不写 eFuse、不强制 CPU1。
 * 不承诺无扰：连接可能造成一次 reset/halt，必须如实记录。
 *
 * 前置（任一不满足即停止，不盲目重试）：PnP/驱动、无其他 OpenOCD/调试器/稳定版 Host、
 * 真工具版本+哈希+5 脚本一致、三条隔离门、COM19 在 OpenOCD 前可打开并已关闭。
 *
 * 用法（Windows 口径）：
 *   "C:\Program Files\nodejs\node.exe" scripts/debug-d4/run-s3-phase-b.mjs
 *   ... --out deliverables\evidence\debug-s3-phase-b\after-fix   # 另存一次运行，不覆盖旧证据
 * 只跑 Host/MCP（不开窗）：加 --no-window
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { debugOpenOcdGateProblem } from '../../host/debug-openocd-service.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rawArgs = process.argv.slice(2);
const outIndex = rawArgs.indexOf('--out');
const OUT = outIndex >= 0 && rawArgs[outIndex + 1] !== undefined
  ? resolve(rawArgs[outIndex + 1])
  : resolve(ROOT, 'deliverables', 'evidence', 'debug-s3-phase-b');
const DEV_MCP = resolve(ROOT, 'scripts', 'debug-d4', 'dev-mcp-openocd.mjs');
const SERIAL_SCRIPT = resolve(ROOT, 'scripts', 'debug-d0', 's1-serial-observe.ps1');
const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const args = new Set(outIndex >= 0
  ? rawArgs.filter((value, index) => index !== outIndex && index !== outIndex + 1)
  : rawArgs);
const argValue = (name, fallback = null) => {
  const index = rawArgs.indexOf(name);
  return index >= 0 && rawArgs[index + 1] !== undefined ? rawArgs[index + 1] : fallback;
};
// 现场演示模式（test-only）：可见窗口、指定位置/尺寸、run 后保持 session 打开一段时间再 close。
const DEMO = rawArgs.includes('--demo');
const holdRaw = Number(argValue('--hold-ms', DEMO ? '600000' : '0'));
const HOLD_MS = Number.isFinite(holdRaw) && holdRaw > 0 ? Math.floor(holdRaw) : 0;
const WINDOW_RECT = (() => {
  const raw = argValue('--window-rect', DEMO ? '240,70,1440,900' : null);
  if (raw === null) return null;
  const parts = String(raw).split(',').map((value) => Number(value.trim()));
  return parts.length === 4 && parts.every((value) => Number.isFinite(value))
    ? { x: parts[0], y: parts[1], width: parts[2], height: parts[3] }
    : null;
})();
const WINDOW_BEFORE_OPEN = DEMO || rawArgs.includes('--window-before-open');
const FOREGROUND = DEMO || rawArgs.includes('--foreground');
if (argValue('--window-rect', null) !== null && WINDOW_RECT === null) {
  throw new Error('--window-rect 需要 x,y,width,height 四个数字');
}
const WITH_WINDOW = process.platform === 'win32' && !args.has('--no-window');
const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

const PROJECT = 'debug-s3-phase-b';
const COM = 'COM19';
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const ENDPOINT_LOCATOR = `usb-jtag://303A:1001/${MAC}`;
const OPEN_ID = 'op-d4-real-open';
const RUN_ID = 'op-d4-real-run';
const CLOSE_ID = 'op-d4-real-close';

const TOOL = process.env.SKYLIGHT_OPENOCD_PATH
  || 'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\bin\\openocd.exe';
const SCRIPTS = process.env.SKYLIGHT_OPENOCD_SCRIPTS
  || join(dirname(dirname(TOOL)), 'share', 'openocd', 'scripts');
const EXPECTED_VERSION = 'v0.12.0-esp32-20240318';
const EXPECTED_TOOL = {
  bytes: 4131328,
  sha256: '46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878',
};
const EXPECTED_SCRIPTS = {
  'board/esp32s3-builtin.cfg': { bytes: 411, sha256: '62f5bb4f81cf28455bab48d158227c3f4f280dcaab0838e0472c4249e7696611' },
  'interface/esp_usb_jtag.cfg': { bytes: 213, sha256: '3e67427070e6cc2b8a66db24f9e1b4aa871de2df6f6bb6ea0471fbe922fcd645' },
  'target/esp32s3.cfg': { bytes: 2105, sha256: 'e0fdfb026acd3153e7a323110ec50acb9bfed420317bd58cc21418cc6757c385' },
  'target/esp_common.cfg': { bytes: 16880, sha256: '1602a5b9dc1c32bf155b6fd356e93b104dbf19ad58c07a226131cf191e758451' },
  'target/xtensa-core-esp32s3.cfg': { bytes: 8143, sha256: 'dd8efa7799d0523073acc4b7ee8ad65624627912e3b26cf942a2e912f9a6962c' },
};

const logLines = [];
const say = (line) => {
  const text = typeof line === 'string' ? line : JSON.stringify(line);
  logLines.push(text);
  console.log(text);
};

async function waitFor(predicate, label, timeoutMs = 25_000, intervalMs = 25) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

async function discover(directory) {
  const entries = await readdir(directory).catch(() => []);
  const name = entries.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name === undefined) return null;
  const file = join(directory, name);
  const parsed = JSON.parse(await readFile(file, 'utf8'));
  if (typeof parsed?.url !== 'string' || typeof parsed?.token !== 'string') return null;
  // token 只留在内存；证据只记 url/pid/文件名。
  return { name, file, url: parsed.url, token: parsed.token, pid: parsed.pid };
}

function makeHostEnv(home) {
  const env = {
    ...process.env,
    SKYLIGHT_HOME: home,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'localappdata'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
    IO_WORKBENCH_SHELL_SPAWN: 'never',
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_OPENOCD_PATH: TOOL,
    SKYLIGHT_OPENOCD_SCRIPTS: SCRIPTS,
  };
  for (const key of [
    'SKYLIGHT_DEBUG_SIM',
    'SKYLIGHT_OPENOCD_PREFIX_ARGS',
    'FAKE_OPENOCD_MODE',
    'FAKE_OPENOCD_MAC',
    'FAKE_OPENOCD_DELAY_MS',
    'FAKE_OPENOCD_EXAMINE_DELAY_MS',
    'FAKE_OPENOCD_LATE_LOGS_MS',
  ]) delete env[key];
  return env;
}

function spawnHost(home) {
  const child = spawn(process.execPath, [join(ROOT, 'app', 'main.mjs'), '--shell=never'], {
    cwd: ROOT,
    env: makeHostEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-128 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-128 * 1024); });
  return { child, logs };
}

async function rpc(discovery, body, { operationId = null, timeoutMs = 20_000 } = {}) {
  const headers = { 'content-type': 'application/json', 'x-skylight-token': discovery.token };
  if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
  const response = await fetch(`${discovery.url}/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, client: { kind: 'shell', pid: process.pid } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, body: await response.json() };
}

async function startHost(home) {
  const host = spawnHost(home);
  const discovery = await waitFor(() => discover(join(home, 'skylight')), 'host discovery file').catch((error) => {
    throw new Error(`${error.message}\nhost stdout: ${host.logs.stdout}\nhost stderr: ${host.logs.stderr}`);
  });
  await waitFor(async () => {
    try {
      const response = await fetch(`${discovery.url}/health`);
      return response.ok;
    } catch {
      return false;
    }
  }, 'host /health');
  return { ...host, discovery };
}

async function stopHost(host) {
  let shutdown = null;
  try {
    shutdown = await rpc(host.discovery, { action: 'host.shutdown', params: {} }, { timeoutMs: 8000 });
  } catch (error) {
    shutdown = { error: error instanceof Error ? error.message : String(error) };
  }
  let exit = host.child.exitCode;
  if (exit === null) {
    const exited = await Promise.race([
      new Promise((resolveExit) => host.child.once('exit', (code) => resolveExit(code))),
      sleep(10_000).then(() => 'timeout'),
    ]);
    if (exited === 'timeout') {
      spawnSync('taskkill', ['/PID', String(host.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8_000 });
      await Promise.race([
        new Promise((resolveExit) => host.child.once('exit', resolveExit)),
        sleep(5_000),
      ]);
      exit = host.child.exitCode;
    } else {
      exit = exited;
    }
  }
  return { exit, shutdown, killed: exit === null };
}

/** 隔离 dev MCP：stdio JSON-RPC，只把 dev-only debug 工具转发到真实 Host 的 /rpc。 */
async function startDevMcp(home) {
  const child = spawn(process.execPath, [DEV_MCP], {
    cwd: ROOT,
    env: makeHostEnv(home),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const state = { pending: new Map(), exchanges: [], stderr: '', stdout: '', nextId: 0, exited: null };
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    state.stdout = (state.stdout + chunk).slice(-64 * 1024);
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (line === '') continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const pending = state.pending.get(message.id);
      if (pending === undefined) continue;
      state.pending.delete(message.id);
      pending.record.response = message;
      pending.resolve(message);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { state.stderr = (state.stderr + chunk).slice(-64 * 1024); });
  await new Promise((resolveSpawn, rejectSpawn) => {
    child.once('spawn', resolveSpawn);
    child.once('error', rejectSpawn);
  });
  child.once('exit', (code, signal) => {
    state.exited = { code, signal, stderr: state.stderr };
    for (const pending of state.pending.values()) {
      pending.record.error = `dev mcp exited ${String(code)}/${String(signal)}: ${state.stderr.slice(-2000)}`;
      pending.resolve({ jsonrpc: '2.0', id: null, error: { code: -32000, message: pending.record.error } });
    }
    state.pending.clear();
  });

  function send(method, params = {}, { timeoutMs = 120_000 } = {}) {
    if (state.exited !== null) {
      return Promise.reject(new Error(`dev mcp already exited ${String(state.exited.code)}: ${String(state.exited.stderr ?? '').slice(-2000)}`));
    }
    const id = ++state.nextId;
    const request = { jsonrpc: '2.0', id, method, params };
    const record = { request, response: null };
    state.exchanges.push(record);
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        record.error = 'timeout';
        rejectSend(new Error(`dev mcp ${method} timed out`));
      }, timeoutMs);
      state.pending.set(id, {
        record,
        resolve: (message) => { clearTimeout(timer); resolveSend(message); },
      });
      child.stdin.write(`${JSON.stringify(request)}\n`);
      child.stdin.on('error', () => {});
    });
  }

  async function callDebug(debugArgs) {
    const message = await send('tools/call', { name: 'debug', arguments: debugArgs });
    const payload = message?.result?.structuredContent
      ?? JSON.parse(message?.result?.content?.[0]?.text ?? '{}');
    return { message, payload };
  }

  async function close() {
    try { child.stdin.end(); } catch { /* already closed */ }
    try { child.kill('SIGTERM'); } catch { /* already exited */ }
    await Promise.race([
      new Promise((resolveExit) => child.once('exit', resolveExit)),
      sleep(3000),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }

  let initialized = null;
  let listed = null;
  try {
    initialized = await send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'skylight-debug-s3-phase-b', version: '1.0.0' },
    });
    listed = await send('tools/list', {});
  } catch (error) {
    state.initializeError = error instanceof Error ? error.message : String(error);
  }
  return { child, state, initialized, listed, send, callDebug, close };
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

const tcpProbe = (port) => new Promise((resolveProbe) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const timer = setTimeout(() => { socket.destroy(); resolveProbe('timeout'); }, 1_500);
  socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolveProbe('open'); });
  socket.once('error', (error) => { clearTimeout(timer); resolveProbe(error?.code ?? 'error'); });
});

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function runProcess(command, argv, { timeoutMs = 60_000, env = process.env } = {}) {
  return new Promise((done) => {
    const child = spawn(command, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-256 * 1024); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-256 * 1024); });
    child.once('error', (error) => { clearTimeout(timer); done({ code: null, error: error?.message ?? String(error), stdout, stderr }); });
    child.once('close', (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
  });
}

async function psJson(script, { env = process.env } = {}) {
  const result = await runProcess(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { env });
  let json = null;
  try { json = JSON.parse(result.stdout.trim()); } catch { /* 原样保留 raw */ }
  return { ...result, json };
}

const PNP_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$out = [ordered]@{}
$out.timestamp = (Get-Date).ToUniversalTime().ToString('o')
$devs = @(Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like '*VID_303A&PID_1001*' })
$list = @()
foreach ($d in $devs) {
  $item = [ordered]@{ instanceId = [string]$d.InstanceId; status = [string]$d.Status; class = [string]$d.Class; friendlyName = [string]$d.FriendlyName; problem = [string]$d.Problem; service = [string]$d.Service; present = [bool]$d.Present }
  foreach ($k in @('DEVPKEY_Device_DriverInfPath','DEVPKEY_Device_DriverProvider','DEVPKEY_Device_DriverVersion','DEVPKEY_Device_DriverDesc')) {
    $p = Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName $k -ErrorAction SilentlyContinue
    $item[$k] = [string]$p.Data
  }
  $list += $item
}
$out.devices = $list
$ports = @(Get-PnpDevice -PresentOnly -Class Ports | Where-Object { $_.InstanceId -like '*VID_303A&PID_1001&MI_00*' })
$out.com19 = @($ports | ForEach-Object { [ordered]@{ instanceId = [string]$_.InstanceId; status = [string]$_.Status; present = [bool]$_.Present; problem = [string]$_.Problem; service = [string]$_.Service; friendlyName = [string]$_.FriendlyName } })
$out.fixedPortListeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in 3333,4444,6666 } | ForEach-Object { [ordered]@{ localAddress = [string]$_.LocalAddress; localPort = [int]$_.LocalPort; owningProcess = [int]$_.OwningProcess } })
$out | ConvertTo-Json -Depth 8 -Compress
`;

const PROCESS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$targetPid = 0
if ($env:OCD_PID -match '^\\d+$') { $targetPid = [int]$env:OCD_PID }
$ocd = @(Get-Process openocd -ErrorAction SilentlyContinue | ForEach-Object {
  $proc = $_
  $parent = $null
  try { $parent = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $proc.Id) -ErrorAction SilentlyContinue).ParentProcessId } catch { }
  [ordered]@{ id = [int]$proc.Id; name = [string]$proc.ProcessName; path = [string]$proc.Path; parentPid = $parent }
})
$electron = @(Get-Process electron -ErrorAction SilentlyContinue | ForEach-Object { [ordered]@{ id = [int]$_.Id; name = [string]$_.ProcessName; path = [string]$_.Path } })
$skylight = @(Get-Process skylight -ErrorAction SilentlyContinue | ForEach-Object { [ordered]@{ id = [int]$_.Id; name = [string]$_.ProcessName; path = [string]$_.Path } })
$listeners = @()
if ($targetPid -gt 0) {
  $listeners = @(Get-NetTCPConnection -State Listen -OwningProcess $targetPid -ErrorAction SilentlyContinue | ForEach-Object { [ordered]@{ localAddress = [string]$_.LocalAddress; localPort = [int]$_.LocalPort; owningProcess = [int]$_.OwningProcess } })
}
$fixed = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in 3333,4444,6666 } | ForEach-Object { [ordered]@{ localAddress = [string]$_.LocalAddress; localPort = [int]$_.LocalPort; owningProcess = [int]$_.OwningProcess } })
$out = [ordered]@{ timestamp = (Get-Date).ToUniversalTime().ToString('o'); targetPid = $targetPid; openocd = $ocd; electron = $electron; skylight = $skylight; listeners = $listeners; fixedPortListeners = $fixed }
$out | ConvertTo-Json -Depth 8 -Compress
`;

function processSnapshot(pid = null) {
  const env = { ...process.env };
  if (pid !== null) env.OCD_PID = String(pid);
  return psJson(PROCESS_SCRIPT, { env });
}

async function serialCapture(seconds, name) {
  const file = join(OUT, name);
  const result = await runProcess(PS_EXE, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', SERIAL_SCRIPT,
    '-Port', COM,
    '-Seconds', String(seconds),
    '-Out', file,
  ], { timeoutMs: (seconds + 30) * 1000 });
  const text = await readFile(file, 'utf8').catch(() => '');
  const rxReady = (text.match(/RX ready/g) ?? []).length;
  return {
    file: name,
    exit: result.code,
    opened: /^# OPEN /m.test(text),
    openFailed: (text.match(/^# OPEN_FAILED /gm) ?? []).length,
    disconnected: (text.match(/^# DISCONNECT /gm) ?? []).length,
    rxReady,
    bootLoaderLines: (text.match(/ESP-ROM|rst:0x|Loaded app from partition/g) ?? []).length,
    bytes: text.length,
    stderr: result.stderr.slice(-2000),
    text,
  };
}

/** 真实 Electron 窗口：只读既有设备摘要，不改 UI、不加调试卡。 */
async function startWindow(home) {
  let electronPath = null;
  try {
    electronPath = require('electron');
  } catch {
    return { status: 'skipped', reason: 'electron is not installed' };
  }
  if (typeof electronPath !== 'string' || !existsSync(electronPath)) {
    return { status: 'skipped', reason: 'electron dist missing' };
  }
  const port = await freePort();
  const env = makeHostEnv(home);
  delete env.SKYLIGHT_SHELL_NO_AUTOSTART;
  const child = spawn(electronPath, [
    join(ROOT, 'shell', 'main.mjs'),
    `--user-data-dir=${join(home, 'ud')}`,
    `--remote-debugging-port=${port}`,
    '--no-sandbox',
    '--disable-gpu',
  ], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-32 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-32 * 1024); });
  const control = {
    status: 'starting',
    port,
    pid: child.pid,
    logs,
    child,
    alive: () => child.exitCode === null,
    summaryText: '',
    summaryBody: '',
    operationIdVisible: false,
    showsDevice: false,
    hasDeviceSummary: false,
    screenshots: [],
    calls: 0,
  };
  let socket = null;
  let sequence = 0;
  const call = (method, params = {}) => new Promise((resolveCall, rejectCall) => {
    const id = ++sequence;
    control.calls += 1;
    const onMessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id !== id) return;
      socket.removeEventListener('message', onMessage);
      if (message.error) rejectCall(new Error(`${method}: ${message.error.message}`));
      else resolveCall(message.result);
    };
    socket.addEventListener('message', onMessage);
    socket.send(JSON.stringify({ id, method, params }));
  });
  try {
    const target = await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        const targets = await response.json();
        return targets.find((entry) => entry.type === 'page' && String(entry.url).includes('window.html'))
          ?? targets.find((entry) => entry.type === 'page') ?? null;
      } catch {
        return null;
      }
    }, 'electron CDP page target', 35_000);
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      socket.addEventListener('open', resolveOpen, { once: true });
      socket.addEventListener('error', rejectOpen, { once: true });
    });
    await call('Page.enable');
    await call('Runtime.enable');
    control.status = 'ready';
  } catch (error) {
    control.status = 'failed';
    control.reason = error instanceof Error ? error.message : String(error);
  }
  control.readSummary = async () => {
    if (socket === null) return { hasSlot: false, text: '', body: '' };
    const evaluation = await call('Runtime.evaluate', {
      expression: `(() => {
        const slot = document.querySelector('[data-sh-device-summary]');
        const text = slot ? slot.innerText : '';
        return { hasSlot: slot !== null, text, body: document.body.innerText.slice(0, 4000) };
      })()`,
      returnByValue: true,
    });
    const value = evaluation.result?.value ?? { hasSlot: false, text: '', body: '' };
    control.summaryText = String(value.text ?? '').slice(0, 4000);
    control.summaryBody = String(value.body ?? '').slice(0, 4000);
    control.hasDeviceSummary = value.hasSlot === true;
    control.showsDevice = control.summaryText.includes(MAC);
    return value;
  };
  control.waitForText = async (needle, label, timeoutMs = 30_000) => {
    const value = await waitFor(async () => {
      const summary = await control.readSummary();
      return summary.hasSlot === true && String(summary.text).includes(needle) ? summary : null;
    }, label, timeoutMs, 100).catch(async () => control.readSummary());
    control.summaryText = String(value?.text ?? '').slice(0, 4000);
    control.operationIdVisible = control.summaryText.includes(needle);
    return value;
  };
  // 产品没加轮询：窗口是既有摘要的读者。若首次快照不是目标 operation id，用既有“刷新设备投影”按钮再取一次。
  control.clickRefresh = async () => {
    const evaluation = await call('Runtime.evaluate', {
      expression: `(() => {
        const button = document.querySelector('[data-sh-device-refresh]');
        if (button === null) return { clicked: false, reason: 'missing' };
        button.click();
        return { clicked: true, text: String(button.innerText ?? '').slice(0, 80) };
      })()`,
      returnByValue: true,
    });
    return evaluation.result?.value ?? { clicked: false, reason: 'no-result' };
  };
  control.reload = async () => {
    await call('Page.reload', { ignoreCache: true });
    await sleep(1_000);
  };
  control.ensureText = async (needle, label, timeoutMs = 20_000) => {
    // 产品没有轮询：先点既有刷新按钮；若空态没有按钮，再重载页面强制拉一次 devices.state。
    let clicked = false;
    try {
      const refresh = await control.clickRefresh();
      clicked = refresh?.clicked === true;
    } catch { /* 下面按 missing 处理 */ }
    if (!clicked) {
      try { await control.reload(); } catch { /* 下面读取再看 */ }
    }
    await control.waitForText(needle, label, timeoutMs);
    if (control.operationIdVisible === true) return true;
    try { await control.reload(); } catch { /* 下面读取再看 */ }
    await control.waitForText(needle, `${label} (reload)`, timeoutMs);
    return control.operationIdVisible === true;
  };
  /** 把真实 Electron 窗口移到指定位置/尺寸并尝试前台显示；只读/操作窗口，不碰产品代码。 */
  control.placeWindow = async (rect) => {
    const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SkylightWin32 {
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@
$targetPid = ${control.pid}
$hwnd = [IntPtr]::Zero
$proc = $null
for ($i = 0; $i -lt 120; $i++) {
  $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
  if ($proc -ne $null -and $proc.MainWindowHandle -ne 0) { $hwnd = [IntPtr]$proc.MainWindowHandle; break }
  Start-Sleep -Milliseconds 100
}
if ($hwnd -eq [IntPtr]::Zero) {
  [ordered]@{ found = $false; pid = $targetPid; visible = $false; foreground = $false } | ConvertTo-Json -Compress
  exit 0
}
[void][SkylightWin32]::ShowWindow($hwnd, 9)
[void][SkylightWin32]::MoveWindow($hwnd, ${rect.x}, ${rect.y}, ${rect.width}, ${rect.height}, $true)
[void][SkylightWin32]::BringWindowToTop($hwnd)
try { $wshell = New-Object -ComObject WScript.Shell; [void]$wshell.AppActivate($targetPid) } catch { }
[void][SkylightWin32]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0001 -bor 0x0002)
[void][SkylightWin32]::SetForegroundWindow($hwnd)
[SkylightWin32]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
[void][SkylightWin32]::SetForegroundWindow($hwnd)
[SkylightWin32]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
[void][SkylightWin32]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x0001 -bor 0x0002)
Start-Sleep -Milliseconds 300
$rectOut = New-Object SkylightWin32+RECT
[void][SkylightWin32]::GetWindowRect($hwnd, [ref]$rectOut)
$fg = [SkylightWin32]::GetForegroundWindow()
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
[ordered]@{
  found = $true
  pid = $targetPid
  hwnd = [int64]$hwnd
  title = [string]$proc.MainWindowTitle
  visible = [bool][SkylightWin32]::IsWindowVisible($hwnd)
  iconic = [bool][SkylightWin32]::IsIconic($hwnd)
  foreground = ([int64]$fg -eq [int64]$hwnd)
  foregroundHandle = [int64]$fg
  rect = [ordered]@{ left = $rectOut.Left; top = $rectOut.Top; width = $rectOut.Right - $rectOut.Left; height = $rectOut.Bottom - $rectOut.Top }
  screen = [ordered]@{ width = $screen.Width; height = $screen.Height }
} | ConvertTo-Json -Depth 6 -Compress
`;
    const result = await psJson(script);
    if (result.json === null) {
      throw new Error(`window placement failed: ${(result.stderr || result.stdout).slice(-2000)}`);
    }
    return result.json;
  };
  /** 桌面级截图：证明窗口真的在屏幕上（不是只有 CDP 内容）。 */
  control.desktopScreenshot = async (name) => {
    const file = join(OUT, name);
    const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.X, $b.Y, 0, 0, $b.Size)
$bmp.Save('${file}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
'ok'
`;
    const result = await runProcess(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]);
    if (result.code !== 0) throw new Error(`desktop screenshot failed: ${(result.stderr || result.stdout).slice(-2000)}`);
    control.screenshots.push(name);
    return { file: name, bytes: existsSync(file) ? statSync(file).size : null };
  };
  control.screenshot = async (name) => {
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(OUT, name), Buffer.from(shot.data, 'base64'));
    control.screenshots.push(name);
    return name;
  };
  control.close = async () => {
    try { socket?.close(); } catch { /* already closed */ }
    child.kill('SIGTERM');
    const exited = await Promise.race([
      new Promise((resolveExit) => child.once('exit', resolveExit)),
      sleep(5000),
    ]);
    if (child.exitCode === null || exited === 'timeout') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8000 });
      await Promise.race([
        new Promise((resolveExit) => child.once('exit', resolveExit)),
        sleep(3000),
      ]);
    }
    control.exit = child.exitCode;
  };
  return control;
}

function makeEvidence() {
  return {
    schema: 'skylight-debug-s3-phase-b-e2e/1',
    phase: 'B',
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    workspace: ROOT,
    tool: {
      kind: 'real-openocd',
      command: TOOL,
      scriptsDir: SCRIPTS,
      expectedVersion: EXPECTED_VERSION,
      expectedBytes: EXPECTED_TOOL.bytes,
      expectedSha256: EXPECTED_TOOL.sha256,
      realOpenOcdExecuted: false,
      boardConnected: false,
      realDeviceVerified: false,
      note: 'Phase B 使用真实 ESP-IDF OpenOCD + 真实 USB-JTAG 探针/板；不设 SKYLIGHT_OPENOCD_PREFIX_ARGS。',
    },
    windowRequested: WITH_WINDOW,
    demo: {
      requested: DEMO,
      holdMs: HOLD_MS,
      windowRectRequested: WINDOW_RECT,
      windowBeforeOpen: WINDOW_BEFORE_OPEN,
      foregroundRequested: FOREGROUND,
      windowPlacement: null,
      desktopScreenshots: [],
      hold: null,
    },
    preflight: null,
    open: null,
    stateAfterOpen: null,
    run: null,
    stateAfterRun: null,
    read: null,
    window: null,
    close: null,
    crossSurface: null,
    serial: { pre: null, post: null },
    resources: { samples: [], summary: null },
    pnpPost: null,
    processesPost: null,
    host: null,
    hostExit: null,
    mcp: null,
    e2ePass: false,
    stopReason: null,
    logs: null,
    flags: {
      realOpenOcdExecuted: false,
      boardConnected: false,
      realDeviceVerified: false,
      fakeToolUsed: false,
    },
  };
}

async function preflight(evidence, home) {
  say('[S3-B] preflight: tool hash/version/scripts');
  const tool = {
    command: TOOL,
    exists: existsSync(TOOL),
    bytes: null,
    sha256: null,
    version: null,
    versionOk: false,
    versionMatches: false,
    scriptsDir: SCRIPTS,
    scripts: [],
  };
  if (!tool.exists) {
    tool.error = 'tool-missing';
  } else {
    tool.bytes = statSync(TOOL).size;
    tool.sha256 = sha256(TOOL);
    const version = spawnSync(TOOL, ['--version'], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
    tool.version = `${version.stdout ?? ''}${version.stderr ?? ''}`.trim().split(/\r?\n/)[0] ?? null;
    tool.versionExit = version.status;
    tool.versionOk = version.status === 0;
    tool.versionMatches = /Open On-Chip Debugger v0\.12\.0-esp32-20240318\b/.test(tool.version ?? '');
    for (const [relative, expected] of Object.entries(EXPECTED_SCRIPTS)) {
      const file = join(SCRIPTS, relative);
      const exists = existsSync(file);
      const actual = exists ? { bytes: statSync(file).size, sha256: sha256(file) } : null;
      tool.scripts.push({
        relative,
        exists,
        bytes: actual?.bytes ?? null,
        sha256: actual?.sha256 ?? null,
        expected,
        match: actual !== null && actual.bytes === expected.bytes && actual.sha256 === expected.sha256,
      });
    }
  }
  tool.hashMatch = tool.exists && tool.bytes === EXPECTED_TOOL.bytes && tool.sha256 === EXPECTED_TOOL.sha256;
  tool.scriptsMatch = tool.scripts.length === 5 && tool.scripts.every((row) => row.match);
  if (!(tool.exists && tool.hashMatch && tool.versionOk && tool.versionMatches && tool.scriptsMatch)) {
    throw new Error(`real tool preflight failed: ${JSON.stringify({
      exists: tool.exists, hashMatch: tool.hashMatch, version: tool.version,
      versionOk: tool.versionOk, versionMatches: tool.versionMatches, scriptsMatch: tool.scriptsMatch,
    })}`);
  }

  say('[S3-B] preflight: isolation gate');
  const env = makeHostEnv(home);
  const gateProblem = debugOpenOcdGateProblem(env);
  const isolation = {
    SKYLIGHT_HOME: home,
    SKYLIGHT_DEBUG_OPENOCD: env.SKYLIGHT_DEBUG_OPENOCD,
    SKYLIGHT_OPENOCD_PATH: env.SKYLIGHT_OPENOCD_PATH,
    SKYLIGHT_OPENOCD_SCRIPTS: env.SKYLIGHT_OPENOCD_SCRIPTS,
    SKYLIGHT_OPENOCD_PREFIX_ARGS: env.SKYLIGHT_OPENOCD_PREFIX_ARGS ?? null,
    SKYLIGHT_DEBUG_SIM: env.SKYLIGHT_DEBUG_SIM ?? null,
    HOME: env.HOME,
    APPDATA: env.APPDATA,
    LOCALAPPDATA: env.LOCALAPPDATA,
    TEMP: env.TEMP,
    IO_WORKBENCH_SHELL_SPAWN: env.IO_WORKBENCH_SHELL_SPAWN,
    gateProblem,
    enabled: gateProblem === null,
    homeIsRealUserRoot: gateProblem === 'SKYLIGHT_HOME 不能指向真实用户数据根',
  };
  if (gateProblem !== null) throw new Error(`isolation gate rejected: ${gateProblem}`);
  if (env.SKYLIGHT_OPENOCD_PREFIX_ARGS !== undefined) throw new Error('SKYLIGHT_OPENOCD_PREFIX_ARGS must not be set');
  if (env.SKYLIGHT_DEBUG_SIM !== undefined) throw new Error('SKYLIGHT_DEBUG_SIM must not be set');

  say('[S3-B] preflight: PnP');
  const pnp = await psJson(PNP_SCRIPT);
  await writeFile(join(OUT, 'pnp-preflight.txt'), `${pnp.stdout}\n${pnp.stderr ? `# stderr\n${pnp.stderr}\n` : ''}`);
  const devices = pnp.json?.devices ?? [];
  const composite = devices.filter((row) => /VID_303A&PID_1001\\CC:68:C7:8D:B4:0C$/i.test(String(row.instanceId)));
  const mi00 = devices.filter((row) => /MI_00/.test(String(row.instanceId)));
  const mi02 = devices.filter((row) => /MI_02/.test(String(row.instanceId)));
  const com19 = pnp.json?.com19 ?? [];
  const pnpOk = composite.length === 1
    && mi00.length === 1 && mi02.length === 1
    && composite[0]?.status === 'OK' && mi00[0]?.status === 'OK' && mi02[0]?.status === 'OK'
    && /oem37\.inf/i.test(String(mi02[0]?.DEVPKEY_Device_DriverInfPath))
    && /libwdi/i.test(String(mi02[0]?.DEVPKEY_Device_DriverProvider))
    && /WINUSB/i.test(String(mi02[0]?.service))
    && com19.length === 1 && com19[0]?.present === true && com19[0]?.status === 'OK'
    && /usbser/i.test(String(com19[0]?.service));
  if (!pnpOk) throw new Error(`PnP preflight failed: ${JSON.stringify({ composite: composite.length, mi00: mi00.length, mi02: mi02.length, com19 })}`);
  if ((pnp.json?.fixedPortListeners ?? []).length > 0) {
    throw new Error(`unexpected listeners on 3333/4444/6666: ${JSON.stringify(pnp.json.fixedPortListeners)}`);
  }

  say('[S3-B] preflight: processes');
  const procs = await processSnapshot(null);
  await writeFile(join(OUT, 'processes-preflight.txt'), `${procs.stdout}\n${procs.stderr ? `# stderr\n${procs.stderr}\n` : ''}`);
  const processJson = procs.json ?? {};
  const processOk = (processJson.openocd ?? []).length === 0
    && (processJson.electron ?? []).length === 0
    && (processJson.skylight ?? []).length === 0
    && (processJson.fixedPortListeners ?? []).length === 0;
  if (!processOk) {
    throw new Error(`process preflight failed (no process will be killed): ${JSON.stringify({
      openocd: processJson.openocd, electron: processJson.electron, skylight: processJson.skylight,
      fixedPortListeners: processJson.fixedPortListeners,
    })}`);
  }

  say('[S3-B] preflight: serial COM19 before OpenOCD');
  const serialPre = await serialCapture(6, 'serial-pre.txt');
  await writeFile(join(OUT, 'serial-pre.txt'), serialPre.text);
  if (!serialPre.opened) {
    throw new Error(`COM19 could not be opened before OpenOCD (another holder?): ${JSON.stringify(serialPre)}`);
  }
  await sleep(800);

  evidence.preflight = {
    at: new Date().toISOString(),
    tool,
    isolation,
    pnp: pnp.json,
    processes: processJson,
    serial: {
      file: serialPre.file,
      opened: serialPre.opened,
      openFailed: serialPre.openFailed,
      rxReady: serialPre.rxReady,
      disconnected: serialPre.disconnected,
      bootLoaderLines: serialPre.bootLoaderLines,
      note: 'OpenOCD 前打开/关闭 COM19；打开成功证明当时没有其他进程持有该端口。',
    },
    passed: true,
  };
  evidence.serial.pre = { ...evidence.preflight.serial };
  return { tool, serialPre };
}

async function collectHostRpc(discovery, action, params, operationId = null, timeoutMs = 20_000) {
  return rpc(discovery, { action, params }, { operationId, timeoutMs });
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const evidence = makeEvidence();
  const log = (line) => say(line);
  let home = null;
  let host = null;
  let mcp = null;
  let windowCtl = null;
  let openedPid = null;
  let openedPort = null;
  let openSucceeded = false;
  let runSucceeded = false;
  let closeSucceeded = false;
  const rpcExchanges = [];
  const samples = [];
  let sampleSeq = 0;

  const statsRpc = async (name = 'debug.openocd stats') => {
    const result = await collectHostRpc(host.discovery, 'debug.openocd', { command: 'stats', projectKey: PROJECT });
    rpcExchanges.push({ name, request: { action: 'debug.openocd', params: { command: 'stats', projectKey: PROJECT } }, response: result });
    return result.body?.value ?? null;
  };
  const deviceStateRpc = async (name) => {
    const result = await collectHostRpc(host.discovery, 'devices.state', { deviceId: DEVICE });
    rpcExchanges.push({ name, request: { action: 'devices.state', params: { deviceId: DEVICE } }, response: result });
    return result.body?.value ?? null;
  };
  const sample = async (phase, extra = {}) => {
    sampleSeq += 1;
    const stats = await statsRpc(`debug.openocd stats (${phase})`);
    const procs = await processSnapshot(openedPid);
    const row = {
      seq: sampleSeq,
      at: new Date().toISOString(),
      phase,
      serviceStats: stats,
      os: procs.json,
      pid: openedPid,
      pidAlive: openedPid === null ? null : pidAlive(openedPid),
      tcp: openedPort === null ? null : await tcpProbe(openedPort),
      ...extra,
    };
    samples.push(row);
    return row;
  };

  try {
    home = await mkdtemp(join(tmpdir(), 'skylight-s3-phase-b-'));
    for (const dir of [join(home, 'tmp'), join(home, 'appdata'), join(home, 'localappdata'), join(home, 'ud')]) {
      await mkdir(dir, { recursive: true });
    }
    evidence.isolatedHome = { path: home, createdAt: new Date().toISOString(), removedAt: null };
    log(`[S3-B] isolated home: ${home}`);

    const { tool } = await preflight(evidence, home);
    evidence.tool.bytes = tool.bytes;
    evidence.tool.sha256 = tool.sha256;
    evidence.tool.version = tool.version;
    log('[S3-B] preflight passed');

    log('[S3-B] starting isolated host (real OpenOCD enabled)');
    host = await startHost(home);
    evidence.host = {
      pid: host.discovery.pid,
      discoveryFile: host.discovery.name,
      url: host.discovery.url,
      skylightHome: home,
      realTool: true,
      tokenStored: false,
    };
    const beforeOpenSample = await sample('host-only-before-open');
    if ((beforeOpenSample.os?.openocd ?? []).length !== 0) {
      throw new Error(`OpenOCD appeared before open: ${JSON.stringify(beforeOpenSample.os.openocd)}`);
    }

    log('[S3-B] starting isolated dev MCP');
    mcp = await startDevMcp(home);
    if (mcp.state.initializeError !== undefined) throw new Error(`dev MCP initialize failed: ${mcp.state.initializeError}`);
    const tools = mcp.listed?.result?.tools ?? [];
    evidence.mcp = {
      serverName: mcp.initialized?.result?.serverInfo?.name ?? null,
      serverVersion: mcp.initialized?.result?.serverInfo?.version ?? null,
      toolCount: tools.length,
      toolNames: tools.map((entry) => entry.name),
      action: 'debug.openocd',
      gate: 'SKYLIGHT_DEBUG_OPENOCD=1 && isolated SKYLIGHT_HOME && explicit SKYLIGHT_OPENOCD_PATH',
      notProductSurface: 'stdio dev server under scripts/debug-d4; host/mcp-face.js TOOLS/ACTION_LIST unchanged',
    };
    if (tools.length !== 1 || tools[0]?.name !== 'debug') throw new Error('dev MCP did not expose exactly one debug tool');

    if (WITH_WINDOW && WINDOW_BEFORE_OPEN) {
      log('[S3-B] starting visible Electron window before open');
      windowCtl = await startWindow(home);
      evidence.window = {
        status: windowCtl.status,
        pid: windowCtl.pid,
        port: windowCtl.port,
        screenshots: [],
        note: '真实 Electron 窗口只读既有 devices.state.recent.feedback；不新增调试 DOM、不轮询。演示模式在 open 前启动窗口并置于前台。',
      };
      if (windowCtl.status !== 'ready') {
        throw new Error(`window failed to start: ${windowCtl.status} ${windowCtl.reason ?? ''}`);
      }
      if (WINDOW_RECT !== null) {
        const placement = await windowCtl.placeWindow(WINDOW_RECT);
        evidence.window.placement = placement;
        evidence.demo.windowPlacement = placement;
        log(`[S3-B] window placement ${JSON.stringify(placement)}`);
        if (placement?.found !== true || placement?.visible !== true) {
          throw new Error(`window handle/visibility failed: ${JSON.stringify(placement)}`);
        }
      }
      await windowCtl.readSummary();
      evidence.window.beforeOpen = {
        text: windowCtl.summaryText,
        body: windowCtl.summaryBody,
        hasDeviceSummary: windowCtl.hasDeviceSummary,
      };
      if (DEMO) {
        evidence.demo.desktopScreenshots.push(await windowCtl.desktopScreenshot('desktop-window-before-open.png'));
      }
    }

    log(`[S3-B] open via dev MCP (${OPEN_ID})`);
    const open = await mcp.callDebug({ command: 'open', projectKey: PROJECT, operationId: OPEN_ID });
    const openResult = open.payload?.result;
    if (openResult?.ok !== true) {
      const failureReason = openResult?.error?.details?.reason ?? null;
      // 粗略但保守的证据分级：工具确实启动/接板，不等于 e2e 通过，也不等于设备已验证。
      const toolRan = ['tool-version-mismatch', 'tool-exited-before-tcl-port', 'identity-missing',
        'cpu0-not-examined', 'cpu0-target-missing', 'probe-not-found'].includes(failureReason)
        || (typeof failureReason === 'string' && failureReason.startsWith('tcl-'));
      const reachedTcl = typeof failureReason === 'string' && failureReason.startsWith('tcl-');
      if (toolRan) {
        evidence.tool.realOpenOcdExecuted = true;
        evidence.flags.realOpenOcdExecuted = true;
      }
      if (reachedTcl) {
        // 适配器只有在版本/Tcl 端口/MAC/CPU0 Examination succeed 四条都到后才 connect 并发 targets；
        // 因此 Tcl 级失败证明启动门已通过、板子已连上。真实原始日志在失败路径未暴露，报告须注明是代码路径推断。
        evidence.tool.boardConnected = true;
        evidence.flags.boardConnected = true;
      }
      evidence.open = {
        operationId: open.payload?.operationId ?? null,
        result: openResult ?? open.payload,
        failureReason,
        toolRan,
        reachedTcl,
      };
      throw new Error(`MCP open failed: ${JSON.stringify(open.payload)}`);
    }
    const openValue = openResult.value;
    openSucceeded = true;
    openedPid = openValue.runtime?.pid ?? openValue.target?.pid ?? null;
    openedPort = openValue.runtime?.tclPort ?? openValue.target?.tclPort ?? null;
    evidence.tool.realOpenOcdExecuted = true;
    evidence.flags.realOpenOcdExecuted = true;
    evidence.open = {
      operationId: open.payload.operationId,
      source: openValue.source,
      simulated: openValue.simulated,
      deviceId: openValue.target.deviceId,
      mac: openValue.target.mac,
      endpointId: openValue.endpoint.endpointId,
      endpointLocator: openValue.endpoint.locator,
      binding: openValue.device.binding,
      toolVersion: openValue.target.toolVersion,
      tclPort: openValue.target.tclPort,
      pid: openValue.target.pid,
      cpu0Examined: openValue.target.cpu0Examined,
      cpu1Examination: openValue.target.cpu1Examination,
      dualCoreClaim: openValue.target.dualCoreClaim,
      resetCause: openValue.target.resetCause,
      haltedDuringConnect: openValue.target.haltedDuringConnect,
      haltedPc: openValue.target.haltedPc,
      serialRelation: openValue.target.serialRelation,
      runId: openValue.run.runId,
      runtime: openValue.runtime ?? null,
      startup: openValue.runtime?.startup ?? openValue.target.startup ?? null,
      connectionEvidence: openValue.runtime?.connectionEvidence ?? null,
      axes: Object.fromEntries(Object.entries(openValue.device.axes).map(([axis, view]) => [axis, view.value])),
      axisSources: Object.fromEntries(Object.entries(openValue.device.axes).map(([axis, view]) => [axis, view.source])),
    };
    const startupArgs = evidence.open.runtime?.args ?? [];
    for (const required of ['gdb_port disabled', 'telnet_port disabled', 'tcl_port 0', 'bindto 127.0.0.1', 'board/esp32s3-builtin.cfg']) {
      if (!startupArgs.includes(required)) throw new Error(`OpenOCD args lost ${required}`);
    }
    if (evidence.open.deviceId !== DEVICE || evidence.open.mac !== MAC) {
      throw new Error(`real identity mismatch: deviceId=${evidence.open.deviceId} mac=${evidence.open.mac} expected=${MAC}`);
    }
    if (evidence.open.endpointLocator !== ENDPOINT_LOCATOR) throw new Error(`endpoint locator differs: ${evidence.open.endpointLocator}`);
    if (!Array.isArray(openValue.target.targets) || !openValue.target.targets.includes('esp32s3.cpu0')) {
      throw new Error(`targets missing esp32s3.cpu0: ${JSON.stringify(openValue.target.targets)}`);
    }
    if (evidence.open.toolVersion !== EXPECTED_VERSION) throw new Error(`tool version differs: ${evidence.open.toolVersion}`);
    if (Object.values(evidence.open.axisSources).some((source) => source !== 'openocd')) {
      throw new Error(`axes are not all source=openocd: ${JSON.stringify(evidence.open.axisSources)}`);
    }
    if (evidence.open.serialRelation?.unified !== false) throw new Error('debug endpoint claims serial unification');
    if (evidence.open.startup?.waitedForExam !== true) throw new Error('open did not wait for CPU0 examination');
    if (!Number.isInteger(openedPid) || openedPid <= 0) throw new Error(`open returned invalid pid: ${String(openedPid)}`);
    if (!Number.isInteger(openedPort) || openedPort <= 0) throw new Error(`open returned invalid tclPort: ${String(openedPort)}`);
    evidence.tool.boardConnected = true;
    evidence.flags.boardConnected = true;
    await writeFile(join(OUT, 'openocd-log-tail.txt'), `${evidence.open.runtime?.logTail ?? ''}\n`);
    log(`[S3-B] open ok: mac=${MAC} pid=${openedPid} tclPort=${openedPort} cpu1=${evidence.open.cpu1Examination}`);

    const openSample = await sample('open-idle', { statsAtOpen: openValue.runtime ?? null });
    evidence.resources.open = openSample;
    const openProcs = openSample.os?.openocd ?? [];
    const openListeners = openSample.os?.listeners ?? [];
    if (openProcs.length !== 1 || openProcs[0]?.id !== openedPid) {
      throw new Error(`expected exactly one OpenOCD process during open: ${JSON.stringify(openProcs)}`);
    }
    if (openListeners.length < 1) throw new Error('no Tcl listener observed for the OpenOCD pid');
    if (openListeners.some((row) => row.localAddress !== '127.0.0.1')) {
      throw new Error(`OpenOCD listens on non-loopback address: ${JSON.stringify(openListeners)}`);
    }
    if (!openListeners.some((row) => row.localPort === openedPort)) {
      throw new Error(`Tcl port ${openedPort} not in pid listeners: ${JSON.stringify(openListeners)}`);
    }
    if (openListeners.some((row) => [3333, 4444, 6666].includes(row.localPort))) {
      throw new Error(`gdb/telnet-like listener present: ${JSON.stringify(openListeners)}`);
    }

    log('[S3-B] state via dev MCP after open');
    const stateOpen = await mcp.callDebug({ command: 'state', projectKey: PROJECT, deviceId: DEVICE });
    const stateOpenValue = stateOpen.payload?.result?.value;
    evidence.stateAfterOpen = {
      operationId: stateOpen.payload?.operationId ?? null,
      summary: stateOpenValue?.summary ?? null,
      axes: Object.fromEntries(Object.entries(stateOpenValue?.device?.axes ?? {}).map(([axis, view]) => [axis, view.value])),
      axisSources: Object.fromEntries(Object.entries(stateOpenValue?.device?.axes ?? {}).map(([axis, view]) => [axis, view.source])),
      target: stateOpenValue?.target ?? null,
      restartRequired: stateOpenValue?.restartRequired ?? null,
      recovery: stateOpenValue?.recovery ?? null,
    };
    if (evidence.stateAfterOpen.summary?.state !== 'open') throw new Error('session state is not open after open');
    if (evidence.stateAfterOpen.axes.occupancy !== 'busy') throw new Error('occupancy is not busy after open');
    if (Object.values(evidence.stateAfterOpen.axisSources).some((source) => source !== 'openocd')) {
      throw new Error(`state axes are not all source=openocd: ${JSON.stringify(evidence.stateAfterOpen.axisSources)}`);
    }
    await deviceStateRpc('devices.state (after open)');

    if (WITH_WINDOW && WINDOW_BEFORE_OPEN && windowCtl?.status === 'ready') {
      const shown = await windowCtl.ensureText(OPEN_ID, `window summary shows ${OPEN_ID}`, 20_000);
      evidence.window.afterOpen = {
        text: windowCtl.summaryText,
        body: windowCtl.summaryBody,
        hasDeviceSummary: windowCtl.hasDeviceSummary,
        showsDevice: windowCtl.showsDevice,
        operationIdVisible: windowCtl.operationIdVisible,
        showsOpenOcdFeedback: /action=debug\.open/.test(windowCtl.summaryText) && /source=openocd/.test(windowCtl.summaryText),
      };
      if (shown !== true) throw new Error(`window did not show ${OPEN_ID}`);
      await windowCtl.screenshot('window-s3-open.png');
      if (DEMO) {
        evidence.demo.desktopScreenshots.push(await windowCtl.desktopScreenshot('desktop-window-open.png'));
      }
    }

    log(`[S3-B] run via dev MCP (${RUN_ID})`);
    const runStartedAt = Date.now();
    const runMcpPromise = mcp.callDebug({ command: 'run', projectKey: PROJECT, deviceId: DEVICE, operationId: RUN_ID });
    let runDone = false;
    runMcpPromise.then(() => { runDone = true; }, () => { runDone = true; });
    const runInFlightSamplePromise = sample('run-issued');
    const timeline = [];
    let lastPhaseKey = '';
    const pollDeadline = Date.now() + 30_000;
    while (!runDone && Date.now() < pollDeadline) {
      const stateDuring = await collectHostRpc(host.discovery, 'debug.openocd', { command: 'state', projectKey: PROJECT, deviceId: DEVICE });
      const command = stateDuring.body?.value?.summary?.command ?? null;
      if (command !== null) {
        const key = `${String(command.operationId)}:${String(command.state)}:${String(command.step)}`;
        if (key !== lastPhaseKey) {
          lastPhaseKey = key;
          timeline.push({
            at: new Date().toISOString(),
            elapsedMs: Date.now() - runStartedAt,
            operationId: command.operationId ?? null,
            state: command.state ?? null,
            step: command.step ?? null,
            steps: command.steps ?? null,
          });
        }
      }
      if (mcp.state.exited !== null) break;
      await sleep(10);
    }
    const runMcp = await runMcpPromise;
    const runResult = runMcp.payload?.result;
    // 先做 run 后的 Host RPC/state/read/窗口刷新，避免采样 PowerShell 把窗口快照拖过 5s 轴 TTL；
    // 在途采样已经启动，稍后再收它的结果。
    // Host /rpc 面：即使 run 太快没被轮询捕捉，结束后立即再读一次摘要，仍以同一 operation id 为准。
    const postRunStateRpc = await collectHostRpc(host.discovery, 'debug.openocd', { command: 'state', projectKey: PROJECT, deviceId: DEVICE });
    rpcExchanges.push({
      name: 'debug.openocd state (after run, Host /rpc)',
      request: { action: 'debug.openocd', params: { command: 'state', projectKey: PROJECT, deviceId: DEVICE } },
      response: postRunStateRpc,
    });
    const postRunCommand = postRunStateRpc.body?.value?.summary?.command ?? null;
    if (postRunCommand?.operationId === RUN_ID) {
      timeline.push({
        at: new Date().toISOString(),
        elapsedMs: Date.now() - runStartedAt,
        operationId: postRunCommand.operationId,
        state: postRunCommand.state ?? null,
        step: postRunCommand.step ?? null,
        steps: postRunCommand.steps ?? null,
        via: 'host-rpc-after-run',
      });
    }
    if (runResult?.ok !== true) {
      evidence.run = { operationId: runMcp.payload?.operationId ?? null, result: runResult ?? runMcp.payload, timeline };
      throw new Error(`MCP run failed: ${JSON.stringify(runMcp.payload)}`);
    }
    runSucceeded = true;
    const runValue = runResult.value;
    evidence.run = {
      operationId: runMcp.payload.operationId,
      halted: runValue.halted,
      resumed: runValue.resumed,
      registers: runValue.registers,
      targetStateUnknown: runValue.targetStateUnknown,
      cpu1Examination: runValue.cpu1Examination,
      dualCoreClaim: false,
      resetCause: runValue.resetCause,
      haltedDuringConnect: runValue.haltedDuringConnect,
      haltedPc: runValue.haltedPc,
      deviceId: runValue.deviceId,
      sessionId: runValue.sessionId,
      timeline,
      durationMs: Date.now() - runStartedAt,
      via: 'dev-mcp',
    };
    if (evidence.run.operationId !== RUN_ID) throw new Error('run operation id differs');
    if (evidence.run.resumed !== true) throw new Error('probe did not resume CPU0');
    for (const register of ['pc', 'ps', 'a1']) {
      if (typeof evidence.run.registers?.[register] !== 'string' || !/^0x[0-9a-f]+$/.test(evidence.run.registers[register])) {
        throw new Error(`run did not return a valid ${register} register: ${JSON.stringify(evidence.run.registers)}`);
      }
    }
    log(`[S3-B] run ok: resumed=${evidence.run.resumed} pc=${evidence.run.registers?.pc}`);

    const stateRun = await mcp.callDebug({ command: 'state', projectKey: PROJECT, deviceId: DEVICE });
    const stateRunValue = stateRun.payload?.result?.value;
    evidence.stateAfterRun = {
      operationId: stateRun.payload?.operationId ?? null,
      commandOperationId: stateRunValue?.summary?.command?.operationId ?? null,
      commandState: stateRunValue?.summary?.command?.state ?? null,
      progress: stateRunValue?.summary?.progress ?? null,
      axes: Object.fromEntries(Object.entries(stateRunValue?.device?.axes ?? {}).map(([axis, view]) => [axis, view.value])),
      axisSources: Object.fromEntries(Object.entries(stateRunValue?.device?.axes ?? {}).map(([axis, view]) => [axis, view.source])),
      occupancy: stateRunValue?.device?.axes?.occupancy?.value ?? null,
    };
    if (evidence.stateAfterRun.commandOperationId !== RUN_ID) throw new Error('state lost the run operation id');
    if (evidence.stateAfterRun.axisSources.occupancy !== 'openocd') throw new Error('axes source drifted after run');

    const read = await mcp.callDebug({ command: 'read', projectKey: PROJECT, deviceId: DEVICE, cursor: 0 });
    const readValue = read.payload?.result?.value;
    evidence.read = {
      operationId: read.payload?.operationId ?? null,
      nextCursor: readValue?.nextCursor ?? null,
      earliestCursor: readValue?.earliestCursor ?? null,
      dropped: readValue?.dropped ?? null,
      phases: (readValue?.entries ?? []).map((entry) => entry.phase),
      operationIds: [...new Set((readValue?.entries ?? []).map((entry) => entry.operationId).filter(Boolean))],
      entries: readValue?.entries ?? [],
    };
    if (!evidence.read.operationIds.includes(RUN_ID)) throw new Error('cursor lost the run operation id');

    if (WITH_WINDOW) {
      if (!WINDOW_BEFORE_OPEN || windowCtl === null) {
        log('[S3-B] starting Electron window after run');
        windowCtl = await startWindow(home);
        evidence.window = {
          status: windowCtl.status,
          pid: windowCtl.pid,
          port: windowCtl.port,
          screenshots: [],
          note: '真实 Electron 窗口只读既有 devices.state.recent.feedback；不新增调试 DOM、不轮询。在 run 完成后启动窗口，使首次 devices.state 快照包含 run operation id；如未出现，用既有“刷新设备投影”按钮再取。',
        };
        if (windowCtl.status === 'ready' && WINDOW_RECT !== null) {
          const placement = await windowCtl.placeWindow(WINDOW_RECT);
          evidence.window.placement = placement;
          evidence.demo.windowPlacement = placement;
          log(`[S3-B] window placement ${JSON.stringify(placement)}`);
          if (placement?.found !== true || placement?.visible !== true) {
            throw new Error(`window handle/visibility failed: ${JSON.stringify(placement)}`);
          }
        }
      }
      if (windowCtl.status === 'ready') {
        const shown = await windowCtl.ensureText(RUN_ID, `window summary shows ${RUN_ID}`, 20_000);
        evidence.window.afterRun = {
          text: windowCtl.summaryText,
          body: windowCtl.summaryBody,
          hasDeviceSummary: windowCtl.hasDeviceSummary,
          showsDevice: windowCtl.showsDevice,
          operationIdVisible: windowCtl.operationIdVisible,
          showsOpenOcdFeedback: /action=debug\.run/.test(windowCtl.summaryText) && /source=openocd/.test(windowCtl.summaryText),
        };
        if (shown !== true) throw new Error(`window did not show ${RUN_ID}`);
        await windowCtl.screenshot('window-s3-device-summary.png');
        if (DEMO) {
          evidence.demo.desktopScreenshots.push(await windowCtl.desktopScreenshot('desktop-window-run.png'));
        }
      }
    }

    const inFlightSample = await runInFlightSamplePromise;
    inFlightSample.runSettledWhenSampled = runDone;
    evidence.resources.runIssued = inFlightSample;

    const runDoneSample = await sample('run-done');
    evidence.resources.runDone = runDoneSample;
    if ((runDoneSample.os?.openocd ?? []).length !== 1) throw new Error('OpenOCD process disappeared after run');

    if (HOLD_MS > 0) {
      const hold = {
        requestedMs: HOLD_MS,
        startedAt: new Date().toISOString(),
        samples: [],
        completed: false,
        interruptedBy: null,
      };
      evidence.demo.hold = hold;
      log(`[S3-B] holding debug session open for ${HOLD_MS} ms (target running; window visible)`);
      const holdStart = Date.now();
      while (Date.now() - holdStart < HOLD_MS) {
        const remaining = HOLD_MS - (Date.now() - holdStart);
        await sleep(Math.min(60_000, remaining));
        const elapsedMs = Date.now() - holdStart;
        const label = `${Math.round(elapsedMs / 1000)}s`;
        let serviceStats = null;
        let stateSummary = null;
        let rpcError = null;
        try {
          serviceStats = await statsRpc(`debug.openocd stats (hold ${label})`);
          const stateRpc = await collectHostRpc(host.discovery, 'debug.openocd', {
            command: 'state', projectKey: PROJECT, deviceId: DEVICE,
          });
          rpcExchanges.push({
            name: `debug.openocd state (hold ${label})`,
            request: { action: 'debug.openocd', params: { command: 'state', projectKey: PROJECT, deviceId: DEVICE } },
            response: stateRpc,
          });
          stateSummary = stateRpc.body?.value?.summary ?? null;
        } catch (error) {
          rpcError = error instanceof Error ? error.message : String(error);
        }
        const windowAlive = windowCtl === null ? null : windowCtl.alive();
        const hostAlive = host.child.exitCode === null;
        const row = {
          at: new Date().toISOString(),
          elapsedMs,
          serviceStats,
          sessionState: stateSummary?.state ?? null,
          commandOperationId: stateSummary?.command?.operationId ?? null,
          commandState: stateSummary?.command?.state ?? null,
          pidAlive: openedPid === null ? null : pidAlive(openedPid),
          tcp: openedPort === null ? null : await tcpProbe(openedPort),
          windowAlive,
          hostAlive,
          rpcError,
        };
        hold.samples.push(row);
        log(`[S3-B] hold ${label}: sessions=${row.serviceStats?.sessions ?? '-'} processes=${row.serviceStats?.processes ?? '-'} pending=${row.serviceStats?.pending ?? '-'} command=${row.commandState ?? '-'} pidAlive=${row.pidAlive} tcp=${row.tcp} windowAlive=${row.windowAlive} hostAlive=${row.hostAlive}${row.rpcError === null ? '' : ` rpcError=${row.rpcError}`}`);
        if (windowAlive === false) { hold.interruptedBy = 'window-closed'; break; }
        if (hostAlive !== true) { hold.interruptedBy = 'host-exited'; break; }
        if (rpcError !== null) { hold.interruptedBy = 'host-rpc-failed'; break; }
      }
      hold.endedAt = new Date().toISOString();
      hold.completed = hold.interruptedBy === null && Date.now() - holdStart >= HOLD_MS;
      if (windowCtl?.status === 'ready' && hold.completed) {
        await windowCtl.readSummary();
        evidence.window.holdEnd = {
          text: windowCtl.summaryText,
          body: windowCtl.summaryBody,
          hasDeviceSummary: windowCtl.hasDeviceSummary,
          showsDevice: windowCtl.showsDevice,
          operationIdVisible: windowCtl.summaryText.includes(RUN_ID),
        };
        await windowCtl.screenshot('window-s3-hold-end.png');
        evidence.demo.desktopScreenshots.push(await windowCtl.desktopScreenshot('desktop-window-hold-end.png'));
      }
      if (hold.interruptedBy !== null) {
        throw new Error(`demo hold interrupted: ${hold.interruptedBy}${hold.samples.at(-1)?.rpcError === null || hold.samples.at(-1)?.rpcError === undefined ? '' : ` (${hold.samples.at(-1).rpcError})`}`);
      }
      if (hold.completed !== true) throw new Error('demo hold did not complete');
      log('[S3-B] hold completed; closing debug session');
    }

    log(`[S3-B] close via dev MCP (${CLOSE_ID})`);
    const close = await mcp.callDebug({ command: 'close', projectKey: PROJECT, deviceId: DEVICE, operationId: CLOSE_ID });
    const closeResult = close.payload?.result;
    if (closeResult?.ok !== true) {
      evidence.close = { operationId: close.payload?.operationId ?? null, result: closeResult ?? close.payload };
      throw new Error(`MCP close failed: ${JSON.stringify(close.payload)}`);
    }
    closeSucceeded = true;
    const afterStats = await statsRpc('debug.openocd stats (after close)');
    const afterCloseState = await deviceStateRpc('devices.state (after close)');
    const closeSample = await sample('closed');
    evidence.close = {
      operationId: close.payload.operationId,
      closed: closeResult.value.closed,
      summaryState: closeResult.value.summary?.state ?? null,
      targetState: closeResult.value.targetState,
      occupancy: closeResult.value.occupancy,
      restartRequired: closeResult.value.restartRequired,
      recovery: closeResult.value.recovery ?? null,
      statsAfterClose: afterStats,
      pid: openedPid,
      pidAliveAfterClose: pidAlive(openedPid),
      tcpPort: openedPort,
      tcpPortAfterClose: await tcpProbe(openedPort),
      deviceAxesAfterClose: Object.fromEntries(Object.entries(afterCloseState?.axes ?? {}).map(([axis, view]) => [axis, { value: view.value, reason: view.unavailableReason ?? null, source: view.source }])),
      feedbackAfterClose: afterCloseState?.recent?.feedback?.text ?? null,
      os: closeSample.os,
    };
    for (const key of ['sessions', 'timers', 'listeners', 'processes', 'pending', 'stranded']) {
      if (afterStats?.[key] !== 0) throw new Error(`resource ${key} not released: ${JSON.stringify(afterStats)}`);
    }
    if (evidence.close.closed !== true) throw new Error('close did not report closed:true');
    if (evidence.close.pidAliveAfterClose !== false) throw new Error('OpenOCD pid is still alive after close');
    if (evidence.close.tcpPortAfterClose === 'open') throw new Error('Tcl port still accepts connections after close');
    if ((closeSample.os?.openocd ?? []).length !== 0) throw new Error(`OpenOCD process still listed after close: ${JSON.stringify(closeSample.os.openocd)}`);
    if (evidence.close.deviceAxesAfterClose?.occupancy?.value !== 'idle') throw new Error('occupancy was not set to idle');
    evidence.flags.realDeviceVerified = true;
    evidence.tool.realDeviceVerified = true;

    if (WITH_WINDOW && windowCtl?.status === 'ready') {
      await windowCtl.readSummary();
      evidence.window.afterClose = {
        text: windowCtl.summaryText,
        body: windowCtl.summaryBody,
        hasDeviceSummary: windowCtl.hasDeviceSummary,
        showsDevice: windowCtl.showsDevice,
      };
      await windowCtl.screenshot('window-s3-after-close.png');
    }

    evidence.crossSurface = {
      operationId: RUN_ID,
      hostRpcVisible: timeline.some((row) => row.operationId === RUN_ID),
      mcpVisible: evidence.stateAfterRun.commandOperationId === RUN_ID && evidence.read.operationIds.includes(RUN_ID),
      windowVisible: evidence.window?.afterRun?.operationIdVisible === true,
      windowRequested: WITH_WINDOW,
      windowStatus: evidence.window?.status ?? (WITH_WINDOW ? 'not-started' : 'disabled'),
    };
    if (evidence.crossSurface.hostRpcVisible !== true) throw new Error('Host RPC never observed the run operation id');
    if (evidence.crossSurface.mcpVisible !== true) throw new Error('dev MCP/state/read lost the run operation id');
    if (WITH_WINDOW && evidence.crossSurface.windowVisible !== true) {
      throw new Error(`window did not show the run operation id: ${JSON.stringify(evidence.window?.afterRun ?? evidence.window)}`);
    }
    log(`[S3-B] cross-surface ok: ${JSON.stringify(evidence.crossSurface)}`);
  } catch (error) {
    evidence.stopReason = error instanceof Error ? error.message : String(error);
    say(`[S3-B] STOPPED: ${evidence.stopReason}`);
  } finally {
    // 清理顺序：先关窗口（不再看摘要），再尽力 close 会话，再关 Host，最后只回收自己 spawn 的进程树。
    if (windowCtl !== null) {
      try { await windowCtl.close(); } catch { /* best effort */ }
      evidence.window = evidence.window ?? {};
      evidence.window.exit = windowCtl.exit ?? null;
      evidence.window.logs = windowCtl.logs;
    }
    if (mcp !== null) {
      if (openSucceeded && !closeSucceeded && host !== null) {
        try {
          const cleanupClose = await mcp.callDebug({ command: 'close', projectKey: PROJECT, deviceId: DEVICE, operationId: CLOSE_ID });
          evidence.cleanupClose = cleanupClose.payload?.result ?? cleanupClose.payload;
          if (cleanupClose.payload?.result?.ok === true) closeSucceeded = true;
        } catch (error) {
          evidence.cleanupCloseError = error instanceof Error ? error.message : String(error);
        }
      }
      evidence.mcp = evidence.mcp ?? {};
      evidence.mcp.stderr = mcp.state.stderr;
      await mcp.close();
      evidence.mcp.exit = mcp.state.exited;
    }
    if (host !== null) {
      evidence.hostExit = await stopHost(host);
      evidence.hostLogs = host.logs;
      await writeFile(join(OUT, 'host-stdout.txt'), host.logs.stdout);
      await writeFile(join(OUT, 'host-stderr.txt'), host.logs.stderr);
    }
    // 只回收自己 spawn 的 OpenOCD：记录过 pid，或父进程就是本脚本的 Host pid。
    const postHostProcs = await processSnapshot(openedPid).catch(() => ({ json: null }));
    const ocdList = postHostProcs.json?.openocd ?? [];
    const ownOcd = ocdList.filter((row) => row.id === openedPid
      || (host !== null && Number(row.parentPid) === host.child.pid));
    evidence.cleanup = {
      openocdAfterHostExit: ocdList,
      ownOpenocdKilled: [],
      note: '只按记录 pid 或父进程 pid 回收；不按映像名扫、不杀未知进程。',
    };
    for (const row of ownOcd) {
      const kill = spawnSync('taskkill', ['/PID', String(row.id), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8_000 });
      evidence.cleanup.ownOpenocdKilled.push({ pid: row.id, status: kill.status });
    }
    const postKillProcs = await processSnapshot(null).catch(() => ({ json: null }));
    evidence.processesPost = postKillProcs.json;

    // 串口恢复：重开 COM19，确认接收机在线；不刷写。
    log('[S3-B] post: reopening COM19');
    try {
      const serialPost = await serialCapture(12, 'serial-post.txt');
      await writeFile(join(OUT, 'serial-post.txt'), serialPost.text);
      evidence.serial.post = {
        file: serialPost.file,
        opened: serialPost.opened,
        openFailed: serialPost.openFailed,
        rxReady: serialPost.rxReady,
        disconnected: serialPost.disconnected,
        bootLoaderLines: serialPost.bootLoaderLines,
        bytes: serialPost.bytes,
        note: '关闭 OpenOCD 后重开 COM19 捕获 RX ready；不刷写、不 reset。',
      };
    } catch (error) {
      evidence.serial.post = { error: error instanceof Error ? error.message : String(error) };
    }
    const pnpPost = await psJson(PNP_SCRIPT).catch(() => ({ json: null }));
    evidence.pnpPost = pnpPost.json;
    await writeFile(join(OUT, 'pnp-post.txt'), `${pnpPost.stdout ?? ''}\n`);
    const postDevices = pnpPost.json?.devices ?? [];
    const postCom19 = pnpPost.json?.com19 ?? [];
    evidence.postChecks = {
      com19Present: postCom19.length === 1 && postCom19[0]?.present === true && postCom19[0]?.status === 'OK',
      compositeOk: postDevices.some((row) => /VID_303A&PID_1001\\CC:68:C7:8D:B4:0C$/i.test(String(row.instanceId)) && row.status === 'OK'),
      openocdProcesses: evidence.processesPost?.openocd ?? [],
      electronProcesses: evidence.processesPost?.electron ?? [],
      fixedPortListeners: evidence.processesPost?.fixedPortListeners ?? [],
    };

    evidence.resources.samples = samples;
    const openRows = samples.filter((row) => ['open-idle', 'run-issued', 'run-done'].includes(row.phase));
    const closedRows = samples.filter((row) => row.phase === 'closed');
    evidence.resources.summary = {
      openSamplePresent: openRows.length >= 3,
      closedSamplePresent: closedRows.length === 1,
      exactlyOneProcessWhileOpen: openRows.every((row) => (row.os?.openocd ?? []).length === 1
        && (row.os.openocd[0]?.id ?? null) === row.pid && row.pidAlive === true),
      listenerLoopbackOnly: openRows.every((row) => (row.os?.listeners ?? []).length >= 1
        && (row.os.listeners ?? []).every((item) => item.localAddress === '127.0.0.1')),
      tcpPortOpenWhileOpen: openRows.every((row) => row.tcp === 'open'),
      fixedPortsClosed: samples.every((row) => (row.os?.fixedPortListeners ?? []).length === 0),
      zeroRuntimeAfterClose: closedRows.every((row) => row.serviceStats !== null
        && row.serviceStats.sessions === 0 && row.serviceStats.timers === 0
        && row.serviceStats.listeners === 0 && row.serviceStats.processes === 0
        && row.serviceStats.pending === 0 && row.serviceStats.stranded === 0),
      pidGoneAfterClose: closedRows.every((row) => row.pidAlive === false),
      portClosedAfterClose: closedRows.every((row) => row.tcp !== 'open'),
      noOpenOcdAfterClose: (evidence.processesPost?.openocd ?? []).length === 0,
    };

    evidence.e2ePass = evidence.stopReason === null
      && evidence.flags.realOpenOcdExecuted === true
      && evidence.flags.boardConnected === true
      && evidence.flags.realDeviceVerified === true
      && runSucceeded === true
      && closeSucceeded === true
      && evidence.crossSurface?.hostRpcVisible === true
      && evidence.crossSurface?.mcpVisible === true
      && (WITH_WINDOW ? evidence.crossSurface?.windowVisible === true : true)
      && (DEMO
        ? evidence.demo?.hold?.completed === true
          && evidence.window?.placement?.visible === true
          && evidence.window?.beforeOpen !== undefined
          && evidence.window?.afterOpen?.operationIdVisible === true
          && evidence.window?.afterRun?.operationIdVisible === true
        : true)
      && evidence.serial.post?.opened === true
      && evidence.serial.post?.rxReady > 0
      && evidence.postChecks?.com19Present === true
      && Object.entries(evidence.resources.summary)
        .filter(([key]) => key !== 'openSamplePresent' && key !== 'closedSamplePresent')
        .every(([, value]) => value === true);
    if (evidence.e2ePass !== true) {
      const reasons = [];
      if (evidence.stopReason !== null) reasons.push(`stop: ${evidence.stopReason}`);
      if (evidence.serial.post?.opened !== true) reasons.push('COM19 did not reopen after close');
      if (!(evidence.serial.post?.rxReady > 0)) reasons.push('no RX ready observed after close');
      if (evidence.postChecks?.com19Present !== true) reasons.push('COM19 missing/not OK after close');
      const failedResource = Object.entries(evidence.resources.summary)
        .filter(([key]) => key !== 'openSamplePresent' && key !== 'closedSamplePresent')
        .filter(([, value]) => value !== true)
        .map(([key]) => key);
      if (failedResource.length > 0) reasons.push(`resource gates: ${failedResource.join(',')}`);
      evidence.e2eFailureReasons = reasons;
    }
    evidence.tool.realOpenOcdExecuted = evidence.flags.realOpenOcdExecuted;
    evidence.tool.boardConnected = evidence.flags.boardConnected;
    evidence.tool.realDeviceVerified = evidence.flags.realDeviceVerified;
    evidence.logs = logLines.join('\n');
    evidence.finishedAt = new Date().toISOString();
    await writeFile(join(OUT, 'port-process-sampling.ndjson'), `${samples.map((row) => JSON.stringify(row)).join('\n')}\n`);
    await writeFile(join(OUT, 'resource-sampling.json'), `${JSON.stringify({
      schema: 'skylight-debug-s3-phase-b-resource-sampling/1',
      generatedAt: new Date().toISOString(),
      samples: samples.length,
      summary: evidence.resources.summary,
      rows: samples,
    }, null, 2)}\n`);
    await writeFile(join(OUT, 'mcp-exchange.json'), `${JSON.stringify({
      schema: 'skylight-debug-s3-phase-b-mcp-exchange/1',
      generatedAt: new Date().toISOString(),
      operationIds: { open: OPEN_ID, run: RUN_ID, close: CLOSE_ID },
      devMcp: mcp?.state?.exchanges ?? [],
      hostRpc: rpcExchanges,
      tokenStored: false,
    }, null, 2)}\n`);
    if (windowCtl !== null) {
      evidence.window = evidence.window ?? {};
      evidence.window.screenshots = [...(windowCtl.screenshots ?? [])];
      evidence.window.logs = { stdout: windowCtl.logs?.stdout ?? '', stderr: windowCtl.logs?.stderr ?? '' };
      await writeFile(join(OUT, 'window-stdout.txt'), windowCtl.logs?.stdout ?? '');
      await writeFile(join(OUT, 'window-stderr.txt'), windowCtl.logs?.stderr ?? '');
    }
    if (mcp !== null) await writeFile(join(OUT, 'dev-mcp-stderr.txt'), mcp.state.stderr ?? '');
    await writeFile(join(OUT, 's3-e2e.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    await writeFile(join(OUT, 's3-e2e.log'), `${logLines.join('\n')}\n`);

    if (home !== null) {
      try {
        await rm(home, { recursive: true, force: true });
        evidence.isolatedHome.removedAt = new Date().toISOString();
      } catch (error) {
        evidence.isolatedHome.removeError = error instanceof Error ? error.message : String(error);
      }
      await writeFile(join(OUT, 's3-e2e.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    }
  }
  console.log(JSON.stringify({
    e2ePass: evidence.e2ePass,
    stopReason: evidence.stopReason,
    flags: evidence.flags,
    serial: evidence.serial,
    resources: evidence.resources?.summary ?? null,
    evidence: join(OUT, 's3-e2e.json'),
  }));
  process.exitCode = evidence.e2ePass ? 0 : 1;
}

await main();
