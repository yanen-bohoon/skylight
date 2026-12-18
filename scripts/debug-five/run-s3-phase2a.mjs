#!/usr/bin/env node
/**
 * Phase 2A：真实 ESP32-S3（CC:68:C7:8D:B4:0C）五工具 A2–A4/A7–A8 取证。
 *
 * 只调用真实 Host 的 /mcp（五工具）与壳 /rpc（devices.state），使用真实 ESP-IDF
 * OpenOCD + USB-JTAG；不 flash/load/写内存、不写 eFuse/安全配置、不 reset 其他设备。
 * 断点/观察点只用 hardware 槽并在 close 前移除；reset/step 按 grant 授权执行。
 *
 * 用法（Windows 口径）：
 *   "C:\Program Files\nodejs\node.exe" scripts\debug-five\run-s3-phase2a.mjs
 *   ... --out deliverables\evidence\debug-five\phase2a\run-<id>
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import net from 'node:net';
import { writeGrantsFile } from '../../host/debug-grants.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const rawArgs = process.argv.slice(2);
const outIndex = rawArgs.indexOf('--out');
const OUT = resolve(outIndex >= 0 && rawArgs[outIndex + 1] !== undefined
  ? rawArgs[outIndex + 1]
  : join(ROOT, 'deliverables', 'evidence', 'debug-five', 'phase2a'));
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const SERIAL_SCRIPT = join(ROOT, 'scripts', 'debug-d0', 's1-serial-observe.ps1');
const TOOL = process.env.SKYLIGHT_OPENOCD_PATH
  || 'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\bin\\openocd.exe';
const SCRIPTS = process.env.SKYLIGHT_OPENOCD_SCRIPTS
  || 'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\share\\openocd\\scripts';
const ELF = join(ROOT, 'deliverables', 'evidence', 'debug-d0', 's3', 's2', 'owner-receiver.elf');
const PROJECT = 'debug-five-phase2a';
const COM = 'COM19';
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const EXPECTED_TOOL_SHA = '46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878';
const OPEN_ID = 'op-2a-open';
const CAP_ID = 'op-2a-capture';
const RESET_ID = 'op-2a-reset';
const STEP_ID = 'op-2a-step';
const BP_ID = 'op-2a-bp';
const WP_ID = 'op-2a-wp';
const CLOSE_ID = 'op-2a-close';
const GRANT_ID = 'g-phase2a';

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const evidence = { version: 1, date: new Date().toISOString(), project: PROJECT, device: DEVICE, com: COM, tool: TOOL, steps: [], checks: [] };
let host = null;
let mcpToken = null;
let grantIssued = null;
let opened = null;
let serialPre = null;
let serialPost = null;
const failures = [];

function check(name, ok, detail = null) {
  const row = { name, ok: ok === true, ...detail === null ? {} : { detail } };
  evidence.checks.push(row);
  if (!row.ok) failures.push(row);
  console.log(`${row.ok ? 'OK' : 'FAIL'} ${name}${detail === null ? '' : ` ${JSON.stringify(detail).slice(0, 300)}`}`);
  return row.ok;
}

function step(name, value) {
  evidence.steps.push({ name, at: new Date().toISOString(), ...value });
}

function sha256(buffer) { return createHash('sha256').update(buffer).digest('hex'); }
function textOf(value) { return typeof value === 'string' && value.trim() !== '' ? value.trim() : null; }

async function waitFor(predicate, label, timeoutMs = 30_000, intervalMs = 50) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function discover(directory) {
  const entries = await readdir(directory).catch(() => []);
  const name = entries.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name === undefined) return null;
  const file = join(directory, name);
  const parsed = JSON.parse(await readFile(file, 'utf8'));
  return typeof parsed?.url === 'string' && typeof parsed?.token === 'string'
    ? { name, file, url: parsed.url, token: parsed.token, pid: parsed.pid }
    : null;
}

function hostEnv(home) {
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
    SKYLIGHT_DEBUG_ELFS: JSON.stringify({ receiver: ELF }),
  };
  for (const key of ['SKYLIGHT_DEBUG_SIM', 'SKYLIGHT_OPENOCD_PREFIX_ARGS', 'SKYLIGHT_DEBUG_GRANTS', 'FAKE_OPENOCD_MODE']) delete env[key];
  return env;
}

async function startHost(home) {
  const child = spawn(process.execPath, [join(ROOT, 'app', 'main.mjs'), '--shell=never'], {
    cwd: ROOT,
    env: hostEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-128 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-128 * 1024); });
  const discovery = await waitFor(() => discover(join(home, 'skylight')), 'host discovery', 30_000).catch((error) => {
    throw new Error(`${error.message}\nstdout: ${logs.stdout}\nstderr: ${logs.stderr}`);
  });
  await waitFor(async () => {
    try { return (await fetch(`${discovery.url}/health`)).ok; } catch { return false; }
  }, 'host health', 10_000);
  return { child, logs, discovery, home };
}

async function stopHost(run) {
  if (run === null) return null;
  let shutdown = null;
  try {
    shutdown = await rpc({ action: 'host.shutdown', params: {} }, { timeoutMs: 10_000 });
  } catch (error) {
    shutdown = { error: error instanceof Error ? error.message : String(error) };
  }
  let exit = run.child.exitCode;
  if (exit === null) {
    exit = await Promise.race([
      new Promise((resolveExit) => run.child.once('exit', (code) => resolveExit(code))),
      sleep(10_000).then(() => 'timeout'),
    ]);
    if (exit === 'timeout') {
      spawnSync('taskkill', ['/PID', String(run.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8_000 });
      exit = run.child.exitCode;
    }
  }
  return { shutdown, exit };
}

async function rpc(body, { token = null, operationId = null, timeoutMs = 20_000 } = {}) {
  const headers = { 'content-type': 'application/json', 'x-skylight-token': token ?? host.discovery.token };
  if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
  const response = await fetch(`${host.discovery.url}/rpc`, {
    method: 'POST', headers, body: JSON.stringify({ ...body, client: { kind: 'shell', pid: process.pid } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response.json();
}

async function registerMcp() {
  const response = await fetch(`${host.discovery.url}/client/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-skylight-token': host.discovery.token },
    body: JSON.stringify({ kind: 'mcp', project: PROJECT, pid: process.pid }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json();
  if (typeof body?.token !== 'string') throw new Error(`register mcp failed: ${JSON.stringify(body)}`);
  mcpToken = body.token;
  return body;
}

let mcpSeq = 0;
async function mcpCall(toolName, args, { operationId = null, timeoutMs = 30_000 } = {}) {
  mcpSeq += 1;
  const headers = { 'content-type': 'application/json', 'x-skylight-token': mcpToken };
  if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
  const response = await fetch(`${host.discovery.url}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: mcpSeq, method: 'tools/call', params: { name: toolName, arguments: args } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json();
  if (payload?.error !== undefined) return { ok: false, error: { code: 'mcp-protocol', message: payload.error.message ?? 'mcp error', details: payload.error } };
  const text = payload?.result?.content?.[0]?.text;
  if (typeof text !== 'string') return { ok: false, error: { code: 'mcp-shape', message: 'no content' } };
  const parsed = JSON.parse(text);
  if (parsed !== null && typeof parsed === 'object' && parsed.ok === true) {
    const { ok, ...value } = parsed;
    return { ok: true, value };
  }
  return parsed;
}

function psJson(script, { timeoutMs = 15_000 } = {}) {
  const result = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: timeoutMs,
  });
  if (result.status !== 0) throw new Error(`powershell failed: ${result.stderr || result.stdout}`);
  const text = result.stdout.trim();
  return text === '' ? null : JSON.parse(text);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

/** 真实 Electron 窗口：只读既有 [data-sh-device-summary]；不加卡、不轮询。 */
async function startWindowSmoke(home) {
  let electronPath = null;
  try { electronPath = require('electron'); } catch { return { status: 'skipped', reason: 'electron missing' }; }
  if (typeof electronPath !== 'string' || !existsSync(electronPath)) return { status: 'skipped', reason: 'electron dist missing' };
  const port = await freePort();
  const child = spawn(electronPath, [
    join(ROOT, 'shell', 'main.mjs'),
    `--user-data-dir=${join(home, 'ud')}`,
    `--remote-debugging-port=${port}`,
    '--no-sandbox',
    '--disable-gpu',
  ], { cwd: ROOT, env: hostEnv(home), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-32 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-32 * 1024); });
  const result = { status: 'starting', port, pid: child.pid, logs };
  let socket = null;
  let sequence = 0;
  const call = (method, params = {}) => new Promise((resolveCall, rejectCall) => {
    const id = ++sequence;
    const onMessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id !== id) return;
      socket.removeEventListener('message', onMessage);
      if (message.error) rejectCall(new Error(message.error.message));
      else resolveCall(message.result);
    };
    socket.addEventListener('message', onMessage);
    socket.send(JSON.stringify({ id, method, params }));
  });
  try {
    const target = await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
        const targets = await response.json();
        return targets.find((entry) => entry.type === 'page' && String(entry.url).includes('window.html'))
          ?? targets.find((entry) => entry.type === 'page') ?? null;
      } catch { return null; }
    }, 'electron CDP target', 35_000);
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      socket.addEventListener('open', resolveOpen, { once: true });
      socket.addEventListener('error', rejectOpen, { once: true });
    });
    await call('Page.enable');
    await call('Runtime.enable');
    result.status = 'ready';
    const read = async () => (await call('Runtime.evaluate', {
      expression: `(() => {
        const slot = document.querySelector('[data-sh-device-summary]');
        const text = slot ? slot.innerText : '';
        return { hasSlot: slot !== null, text, body: document.body.innerText.slice(0, 4000) };
      })()`, returnByValue: true,
    })).result?.value ?? { hasSlot: false, text: '', body: '' };
    let value = await read();
    if (!value.hasSlot || !String(value.text).includes('op-2a-capture')) {
      const refresh = await call('Runtime.evaluate', {
        expression: `(() => { const b = document.querySelector('[data-sh-device-refresh]'); if (b) { b.click(); return true; } return false; })()`,
        returnByValue: true,
      });
      result.refreshClicked = refresh?.result?.value === true;
      await sleep(1200);
      value = await read();
    }
    if (!String(value.text).includes('op-2a-capture')) {
      await call('Page.reload', { ignoreCache: true });
      await sleep(1500);
      value = await read();
    }
    result.hasSlot = value.hasSlot === true;
    result.text = String(value.text ?? '').slice(0, 4000);
    result.body = String(value.body ?? '').slice(0, 4000);
    result.showsDevice = result.text.includes(MAC);
    result.operationIdVisible = result.text.includes('op-2a-capture');
    result.coreStateVisible = /core=running/.test(result.text);
    result.restoreVisible = /restore=resumed/.test(result.text);
    result.sourceRealVisible = /source=real/.test(result.text);
    return result;
  } catch (error) {
    result.status = 'failed';
    result.reason = error instanceof Error ? error.message : String(error);
    return result;
  } finally {
    try { socket?.close(); } catch {}
    child.kill('SIGTERM');
    const exited = await Promise.race([
      new Promise((resolveExit) => child.once('exit', resolveExit)),
      sleep(5000).then(() => 'timeout'),
    ]);
    if (exited === 'timeout' || child.exitCode === null) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 8000 });
    }
    result.exit = child.exitCode;
  }
}

async function processSnapshot() {
  try {
    const value = psJson("Get-Process | Where-Object { $_.ProcessName -match 'openocd|electron|skylight' } | Select-Object Id,ProcessName,Path | ConvertTo-Json -Compress", { timeoutMs: 10_000 });
    if (value === null) return [];
    return Array.isArray(value) ? value : [value];
  } catch {
    return [];
  }
}

async function pnpSnapshot() {
  return psJson("Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like '*VID_303A&PID_1001*' } | Select-Object Status,Class,FriendlyName,InstanceId,Service | ConvertTo-Json -Compress", { timeoutMs: 15_000 });
}

async function serialCapture(path, seconds, label) {
  const result = spawnSync(PS, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SERIAL_SCRIPT,
    '-Port', COM, '-Seconds', String(seconds), '-Out', path,
  ], { encoding: 'utf8', windowsHide: true, timeout: (seconds + 30) * 1000 });
  const text = await readFile(path, 'utf8').catch(() => '');
  return {
    label, file: path, exit: result.status, opened: /^# OPEN /m.test(text),
    openFailed: (text.match(/^# OPEN_FAILED /gm) ?? []).length,
    disconnected: (text.match(/^# DISCONNECT /gm) ?? []).length,
    rxReady: (text.match(/RX ready/g) ?? []).length,
    bytes: text.length, text,
  };
}

function tcpProbe(port) {
  return new Promise((resolveProbe) => {
    if (!Number.isInteger(port)) { resolveProbe('no-port'); return; }
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value) => { try { socket.destroy(); } catch {} resolveProbe(value); };
    socket.setTimeout(1_000);
    socket.once('connect', () => done('open'));
    socket.once('timeout', () => done('timeout'));
    socket.once('error', (error) => done(error?.code ?? 'error'));
  });
}

function summarize(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  const out = Array.isArray(value) ? value.slice(0, 8) : { ...value };
  for (const key of ['text', 'stdout', 'stderr', 'bytes']) if (typeof out[key] === 'string' && out[key].length > 1000) out[key] = `${out[key].slice(0, 1000)}…`;
  return out;
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const home = await mkdtemp(join(tmpdir(), 'skylight-2a-'));
  console.log('OUT', OUT, 'HOME', home);
  try {
    // 0. 前置：设备、真实工具、进程/串口占用
    const pnp = await pnpSnapshot();
    evidence.preflight = { pnp, processes: await processSnapshot() };
    check('COM19/MI_00/PnP present', Array.isArray(pnp) && pnp.some((row) => /^USB\\VID_303A&PID_1001&MI_00/.test(row.InstanceId ?? '')));
    check('MI_02 present', Array.isArray(pnp) && pnp.some((row) => /MI_02/.test(row.InstanceId ?? '') && row.Status === 'OK'));
    const procs = evidence.preflight.processes;
    check('no other openocd/electron/skylight process', !Array.isArray(procs) || procs.length === 0, procs);
    const toolBytes = readFileSync(TOOL);
    check('real tool hash', sha256(toolBytes) === EXPECTED_TOOL_SHA && toolBytes.length === 4_131_328, { bytes: toolBytes.length, sha256: sha256(toolBytes) });
    for (const rel of ['board/esp32s3-builtin.cfg', 'interface/esp_usb_jtag.cfg', 'target/esp32s3.cfg']) {
      check(`script ${rel} present`, existsSync(join(SCRIPTS, rel)));
    }
    serialPre = await serialCapture(join(OUT, 'serial-pre.txt'), 3, 'pre');
    check('serial COM19 pre/open + RX ready', serialPre.opened && serialPre.rxReady >= 1, { opened: serialPre.opened, rxReady: serialPre.rxReady });
    await writeFile(join(OUT, 'serial-pre.txt'), serialPre.text, 'utf8');

    // 1. grant 配置（隔离 home 下的受控文件；不是请求体自称）
    const now = Date.now();
    grantIssued = {
      id: GRANT_ID, projectKey: PROJECT, deviceId: DEVICE,
      actions: ['capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
      impact: ['all'], scope: 'device', issuedAt: now, expiresAt: now + 2 * 60 * 60 * 1000,
    };
    const written = writeGrantsFile(home, [grantIssued]);
    evidence.grant = { ...written, grant: grantIssued };
    check('grant config file written', written.count === 1);

    // 2. Host + MCP token
    host = await startHost(home);
    evidence.host = { pid: host.child.pid, url: host.discovery.url, discovery: host.discovery.name, home, logs: summarize(host.logs) };
    const registration = await registerMcp();
    evidence.mcp = { clientId: registration.clientId, project: PROJECT };
    check('MCP project token registered', typeof mcpToken === 'string');

    // 3. probes：只读枚举，不启动 OpenOCD
    const probes = await mcpCall('debug_session', { project: PROJECT, action: 'probes' });
    step('probes', probes);
    check('debug_session.probes ok', probes.ok === true);
    check('probes did not start OpenOCD', (await processSnapshot().catch(() => [])).length === 0);

    // 4. open + state + capabilities
    const open = await mcpCall('debug_session', {
      project: PROJECT, action: 'open', deviceRef: DEVICE, probeRef: 'openocd', profileRef: 'esp32s3',
      requestId: 'req-2a-open', elfRef: 'receiver',
    }, { operationId: OPEN_ID, timeoutMs: 40_000 });
    opened = open;
    step('open', summarize(open));
    check('open ok', open.ok === true, open.ok === false ? open.error : null);
    if (open.ok !== true) throw new Error(`open failed: ${JSON.stringify(open.error)}`);
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const runtime = open.value.runtime ?? {};
    evidence.open = {
      sessionId, generation, runId: open.value.session.runId, pid: runtime.pid, tclPort: runtime.tclPort,
      target: open.value.target, pauseImpact: open.value.pauseImpact, elf: open.value.elf,
      axes: open.value.device?.axes,
    };
    check('open records real identity', open.value.target?.deviceId === DEVICE && open.value.target?.mac === MAC);
    check('open has no dual-core claim and records CPU1 examination truthfully', open.value.target?.dualCoreClaim === false && typeof open.value.target?.cpu1Examination === 'string');
    check('open ELF loaded unverified', open.value.elf?.match?.verified === false && open.value.elf?.symbolCount > 0);
    check('connection pause/reset truthfully recorded', open.value.pauseImpact !== undefined && open.value.pauseImpact.automaticResume === false);
    check('open process is real OpenOCD', typeof runtime.pid === 'number' && pidAlive(runtime.pid));
    const contention = await mcpCall('debug_session', {
      project: PROJECT, action: 'open', deviceRef: DEVICE, probeRef: 'openocd', profileRef: 'esp32s3',
      requestId: 'req-2a-open-contention',
    });
    step('open-contention', summarize(contention));
    check('A2 same-device contention returns busy before second OpenOCD', contention.ok === false && contention.error?.code === 'busy');
    const processesDuring = (await processSnapshot()).filter((row) => /openocd/i.test(row.ProcessName ?? ''));
    check('A2 contention did not start second OpenOCD', processesDuring.length === 1, processesDuring);

    const state0 = await mcpCall('debug_session', { project: PROJECT, action: 'state', sessionId, generation });
    step('state-after-open', summarize(state0));
    check('state after open ok', state0.ok === true);
    check('CPU1 state remains unknown (not operated)', state0.value?.cores?.[1]?.state === 'unknown');
    const caps = await mcpCall('debug_session', { project: PROJECT, action: 'capabilities', sessionId, generation });
    step('capabilities', summarize(caps));
    check('capabilities four dimensions', caps.ok === true && caps.value?.dimensions?.hardware !== undefined && caps.value?.dimensions?.callable !== undefined);
    if (open.value.pauseImpact?.haltedDuringConnect === true) {
      const resumed = await mcpCall('debug_control', { project: PROJECT, action: 'resume', sessionId, generation, requestId: 'req-2a-resume-open', grantRef: GRANT_ID });
      step('resume-after-connect-halt', summarize(resumed));
    }

    // 5. capture 运行→恢复；历史 snapshot inspect
    const capture = await mcpCall('debug_control', {
      project: PROJECT, action: 'capture', sessionId, generation, requestId: 'req-2a-capture',
      grantRef: GRANT_ID, maxPauseMs: 1500,
      include: [
        { kind: 'registers', names: ['pc', 'ps', 'a1'] },
        { kind: 'memory', address: '0x3fc8a190', length: 16 },
        { kind: 'stack', depth: 8 },
        { kind: 'fault' },
        { kind: 'variable', name: 'ESP_HAL_WAKE_LOCK_COUNT', frame: 0 },
        { kind: 'tasks' },
      ],
    }, { operationId: CAP_ID, timeoutMs: 20_000 });
    step('capture', summarize(capture));
    check('capture ok', capture.ok === true, capture.ok === false ? capture.error : null);
    if (capture.ok !== true) throw new Error(`capture failed: ${JSON.stringify(capture.error)}`);
    evidence.capture = summarize(capture);
    check('capture restores running core', capture.value.after === 'running' && capture.value.restore?.status === 'resumed');
    check('capture reports pause duration', Number.isFinite(capture.value.haltDurationMs) && capture.value.haltDurationMs >= 0);
    const snapshotId = capture.value.snapshotId;
    const inspect = await mcpCall('debug_inspect', {
      project: PROJECT, action: 'read', snapshotId,
      items: [
        { kind: 'registers', names: ['pc', 'ps', 'a1'] },
        { kind: 'memory', address: '0x3fc8a190', length: 16 },
        { kind: 'stack', depth: 8 },
        { kind: 'variable', name: 'ESP_HAL_WAKE_LOCK_COUNT', frame: 0 },
        { kind: 'tasks' },
        { kind: 'variable', name: 'not_in_elf', frame: 0 },
      ],
    });
    step('inspect-snapshot', summarize(inspect));
    check('inspect snapshot ok', inspect.ok === true);
    check('snapshot PC/PS/A1 read', inspect.value?.items?.[0]?.status === 'ok' && ['pc', 'ps', 'a1'].every((name) => Object.hasOwn(inspect.value.items[0].values, name)));
    check('ELF variable decoded unverified', inspect.value?.items?.[3]?.status === 'ok' && inspect.value.items[3].symbolMatch?.verified === false);
    check('uncaptured variable is not_captured', inspect.value?.items?.[5]?.status === 'not_captured');
    check('tasks absent from current firmware is not_captured', inspect.value?.items?.[4]?.status === 'not_captured');

    // 5b. 真实 Electron 窗口：既有设备摘要与 MCP 同一 capture operationId/core/restore/source
    const window = await startWindowSmoke(home);
    evidence.window = { status: window.status, reason: window.reason ?? null, hasSlot: window.hasSlot, showsDevice: window.showsDevice, operationIdVisible: window.operationIdVisible, coreStateVisible: window.coreStateVisible, restoreVisible: window.restoreVisible, sourceRealVisible: window.sourceRealVisible, text: window.text, body: window.body, logs: summarize(window.logs), port: window.port, pid: window.pid, exit: window.exit };
    check('window is ready with device summary', window.status === 'ready' && window.hasSlot === true);
    check('window shows same capture operationId', window.operationIdVisible === true, { text: window.text?.slice(0, 500) });
    check('window shows core/restore/source consistent with MCP', window.coreStateVisible === true && window.restoreVisible === true && window.sourceRealVisible === true);

    // 6. live read: running -> needs_halt; halt -> read; resume
    const liveRunning = await mcpCall('debug_inspect', { project: PROJECT, action: 'read', sessionId, generation, grantRef: GRANT_ID, items: [{ kind: 'registers', names: ['pc'] }] });
    step('live-read-running', summarize(liveRunning));
    check('live read on running core refuses needs_halt', liveRunning.ok === false && liveRunning.error?.code === 'needs_halt');
    const halt = await mcpCall('debug_control', { project: PROJECT, action: 'halt', sessionId, generation, requestId: 'req-2a-halt', grantRef: GRANT_ID });
    step('halt', summarize(halt));
    check('halt ok', halt.ok === true);
    const liveHalted = await mcpCall('debug_inspect', { project: PROJECT, action: 'read', sessionId, generation, grantRef: GRANT_ID, items: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }, { kind: 'fault' }] });
    step('live-read-halted', summarize(liveHalted));
    check('live read on halted core ok', liveHalted.ok === true && liveHalted.value?.items?.[0]?.status === 'ok');
    const resumeHalted = await mcpCall('debug_control', { project: PROJECT, action: 'resume', sessionId, generation, requestId: 'req-2a-resume-halted', grantRef: GRANT_ID });
    step('resume-halted-read', summarize(resumeHalted));
    check('resume after live read ok', resumeHalted.ok === true && resumeHalted.value?.after === 'running');

    // 7. reset halt -> state, then resume; step; breakpoint hit; watchpoint set/remove
    const reset = await mcpCall('debug_control', { project: PROJECT, action: 'reset', sessionId, generation, requestId: 'req-2a-reset', resetType: 'halt', expectedState: 'halted', grantRef: GRANT_ID }, { operationId: RESET_ID, timeoutMs: 30_000 });
    step('reset-halt', summarize(reset));
    check('reset halt ok and rebind evidence', reset.ok === true && reset.value?.after === 'halted' && reset.value?.rebind?.deviceId === DEVICE);
    check('reset has stopId/cross-core note', /^stop-/.test(reset.value?.stopId ?? '') && reset.value?.crossCore?.cpu1 === 'unknown');
    const resetState = await mcpCall('debug_session', { project: PROJECT, action: 'state', sessionId, generation });
    check('reset stopId event visible', resetState.value?.stopEvents?.some((event) => event.stopId === reset.value.stopId && event.reason === 'reset') === true);
    const resumeReset = await mcpCall('debug_control', { project: PROJECT, action: 'resume', sessionId, generation, requestId: 'req-2a-resume-reset', grantRef: GRANT_ID });
    check('resume after reset ok', resumeReset.ok === true);
    const haltStep = await mcpCall('debug_control', { project: PROJECT, action: 'halt', sessionId, generation, requestId: 'req-2a-halt-step', grantRef: GRANT_ID });
    check('halt before step ok', haltStep.ok === true);
    const stepReply = await mcpCall('debug_control', { project: PROJECT, action: 'step', sessionId, generation, requestId: 'req-2a-step', level: 'instruction', grantRef: GRANT_ID }, { operationId: STEP_ID });
    step('step', summarize(stepReply));
    check('instruction step ok with pc change', stepReply.ok === true && stepReply.value?.beforePc !== stepReply.value?.afterPc && /^stop-/.test(stepReply.value?.stopId ?? ''));
    const bpLength = Number.parseInt(String(stepReply.value?.afterPc ?? '0x0').slice(2), 16) % 4 === 0 ? 4 : 2;
    const bp = await mcpCall('debug_control', { project: PROJECT, action: 'breakpoint_set', sessionId, generation, requestId: 'req-2a-bp', address: stepReply.value.afterPc, length: bpLength, type: 'hw', grantRef: GRANT_ID }, { operationId: BP_ID });
    step('breakpoint-set', summarize(bp));
    check('hardware breakpoint set by handle', bp.ok === true && /^bp-/.test(bp.value?.handle ?? ''));
    // 硬件断点设在当前 halted PC，resume 后应在同址命中；随后读 state 产生带 stopId 的 hit 事件。
    const resumeForHit = await mcpCall('debug_control', { project: PROJECT, action: 'resume', sessionId, generation, requestId: 'req-2a-resume-hit', grantRef: GRANT_ID });
    step('resume-for-bp-hit', summarize(resumeForHit));
    await sleep(150);
    const hit = await mcpCall('debug_session', { project: PROJECT, action: 'state', sessionId, generation, refresh: true });
    step('state-after-bp', summarize(hit));
    const hitEvent = hit.ok === true ? (hit.value?.stopEvents ?? []).find((event) => event.reason === 'breakpoint_hit') : null;
    check('breakpoint hit stopId event', hitEvent !== undefined && /^stop-/.test(hitEvent.stopId ?? ''), { cores: hit.value?.cores, stopEvents: hit.value?.stopEvents });
    const bpRemove = await mcpCall('debug_control', { project: PROJECT, action: 'breakpoint_remove', sessionId, generation, requestId: 'req-2a-bp-remove', handle: bp.value?.handle, grantRef: GRANT_ID });
    check('breakpoint removed', bpRemove.ok === true);
    if (hit?.value?.cores?.[0]?.state === 'halted') {
      const resumeAfterHit = await mcpCall('debug_control', { project: PROJECT, action: 'resume', sessionId, generation, requestId: 'req-2a-resume-after-hit', grantRef: GRANT_ID });
      step('resume-after-bp-hit', summarize(resumeAfterHit));
    }
    const haltWp = await mcpCall('debug_control', { project: PROJECT, action: 'halt', sessionId, generation, requestId: 'req-2a-halt-wp', grantRef: GRANT_ID });
    check('halt before watchpoint ok', haltWp.ok === true);
    const wp = await mcpCall('debug_control', { project: PROJECT, action: 'watchpoint_set', sessionId, generation, requestId: 'req-2a-wp', address: '0x3fc8a190', length: 4, access: 'w', grantRef: GRANT_ID }, { operationId: WP_ID });
    step('watchpoint-set', summarize(wp));
    check('hardware watchpoint set by handle', wp.ok === true && /^wp-/.test(wp.value?.handle ?? ''));
    const wpRemove = await mcpCall('debug_control', { project: PROJECT, action: 'watchpoint_remove', sessionId, generation, requestId: 'req-2a-wp-remove', handle: wp.value?.handle, grantRef: GRANT_ID });
    check('watchpoint removed', wpRemove.ok === true);
    const resumeLast = await mcpCall('debug_control', { project: PROJECT, action: 'resume', sessionId, generation, requestId: 'req-2a-resume-last', grantRef: GRANT_ID });
    step('resume-last', summarize(resumeLast));
    const resetRun = await mcpCall('debug_control', { project: PROJECT, action: 'reset', sessionId, generation, requestId: 'req-2a-reset-run', resetType: 'run', grantRef: GRANT_ID });
    step('reset-run', summarize(resetRun));
    check('reset run ok and leaves CPU0 running', resetRun.ok === true && resetRun.value?.after === 'running');

    // 8. A8 授权/参数负例（全部在触碰硬件前；adapter 已 open，但动作不应发命令）
    const noGrantReset = await mcpCall('debug_control', { project: PROJECT, action: 'reset', sessionId, generation, requestId: 'req-2a-reset-denied', resetType: 'halt' });
    step('a8-reset-no-grant', summarize(noGrantReset));
    check('A8 no-grant reset denied', noGrantReset.ok === false && noGrantReset.error?.code === 'permission_denied' && noGrantReset.error?.details?.reason === 'grant-missing');
    const wrongCore = await mcpCall('debug_control', { project: PROJECT, action: 'capture', sessionId, generation, requestId: 'req-2a-core1', core: 1, include: [{ kind: 'registers', names: ['pc'] }], grantRef: GRANT_ID });
    check('A8 wrong core denied', wrongCore.ok === false && wrongCore.error?.code === 'unsupported');
    const staleStop = await mcpCall('debug_control', { project: PROJECT, action: 'capture', sessionId, generation, requestId: 'req-2a-stale-stop', stopId: 'stop-999', include: [{ kind: 'registers', names: ['pc'] }], grantRef: GRANT_ID });
    check('A8 stale stopId denied', staleStop.ok === false && staleStop.error?.code === 'stale_stop');
    const unsafe = await mcpCall('debug_control', { project: PROJECT, action: 'capture', sessionId, generation, requestId: 'req-2a-unsafe', include: [{ kind: 'memory', address: '0x50000000', length: 4 }], grantRef: GRANT_ID });
    check('A8 unsafe memory denied', unsafe.ok === false && unsafe.error?.code === 'unsafe_read');
    const expNoGrant = await mcpCall('debug_experiment', { project: PROJECT, action: 'plan', sessionId, generation, trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX' }, collect: [{ kind: 'capture' }], compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 }, repeat: 5, timeoutMs: 30000 });
    check('A8 experiment capture without grant denied', expNoGrant.ok === false && expNoGrant.error?.code === 'permission_denied');
    const bpNoGrant = await mcpCall('debug_control', { project: PROJECT, action: 'breakpoint_set', sessionId, generation, requestId: 'req-2a-bp-denied', address: '0x42000000', length: 4, type: 'hw' });
    check('A8 breakpoint without grant denied', bpNoGrant.ok === false && bpNoGrant.error?.code === 'permission_denied');

    // 9. close + process/port/serial cleanup
    const close = await mcpCall('debug_session', { project: PROJECT, action: 'close', sessionId, generation, reason: 'phase2a' }, { operationId: CLOSE_ID });
    step('close', summarize(close));
    check('close ok', close.ok === true, close.ok === false ? close.error : null);
    if (close.ok === true) {
      check('close reports final cores', Array.isArray(close.value.finalCores) && close.value.finalCores.length >= 1);
      check('close removes own debug registers', close.value.cleanup?.debugRegisterCleanup?.ok === true && close.value.cleanup?.breakpointsRemoved?.length === 0 && close.value.cleanup?.watchpointsRemoved?.length === 0);
    }
    await sleep(500);
    const afterClose = await processSnapshot();
    const tcpAfter = await tcpProbe(runtime.tclPort);
    evidence.cleanup = { processes: afterClose, tcpAfter, pidAlive: runtime.pid ? pidAlive(runtime.pid) : null };
    check('no own OpenOCD process after close', !Array.isArray(afterClose) || afterClose.length === 0, afterClose);
    check('Tcl port refused after close', tcpAfter !== 'open', { tcpPort: runtime.tclPort, tcpAfter });
    const stateClosed = await mcpCall('debug_session', { project: PROJECT, action: 'state', sessionId, generation });
    check('closed session is stale', stateClosed.ok === false && stateClosed.error?.code === 'stale_session');
    serialPost = await serialCapture(join(OUT, 'serial-post.txt'), 5, 'post');
    check('serial COM19 post/open and RX ready', serialPost.opened && serialPost.rxReady >= 1, { opened: serialPost.opened, rxReady: serialPost.rxReady });
    await writeFile(join(OUT, 'serial-post.txt'), serialPost.text, 'utf8');
    evidence.serial = { pre: summarize(serialPre), post: summarize(serialPost) };

    // 10. audit + feedback (窗口/MCP 同源)
    const auditFile = join(home, 'ssh', 'host-audit.json');
    const audit = await readFile(auditFile, 'utf8').catch(() => '');
    let auditEntries = [];
    try { auditEntries = JSON.parse(audit)?.entries ?? []; } catch { auditEntries = []; }
    evidence.audit = {
      file: auditFile,
      hasDebugRows: /"debug\.(session|inspect|control|trace|experiment)"/.test(audit),
      bytes: audit.length,
      operationIds: [...new Set(auditEntries.map((row) => row?.details?.operationId).filter((id) => typeof id === 'string'))],
      grantDenials: auditEntries.filter((row) => row?.outcome === 'blocked' && row?.code === 'permission_denied').map((row) => ({ action: row.action, reason: row?.details?.reason, grantResult: row?.details?.grantResult })),
      rows: auditEntries.slice(-16),
    };
    check('audit records debug actions', evidence.audit.hasDebugRows);
    check('audit carries capture operationId and grant denials', evidence.audit.operationIds.includes(CAP_ID) && evidence.audit.grantDenials.length >= 1, { operationIds: evidence.audit.operationIds, denials: evidence.audit.grantDenials });
    const feedback = await rpc({ action: 'devices.state', params: { deviceId: DEVICE } });
    evidence.feedback = summarize(feedback);
    check('devices.state recent.feedback exists', feedback.ok === true && typeof feedback.value?.recent?.feedback?.text === 'string');
    check('feedback carries real source', /source=real/.test(feedback.value?.recent?.feedback?.text ?? ''));

    // 11. host shutdown
    const stopped = await stopHost(host);
    evidence.hostShutdown = stopped;
    host = null;
    await sleep(300);
    const finalProcesses = await processSnapshot().catch(() => []);
    evidence.finalProcesses = finalProcesses;
    check('host stopped and no OpenOCD process', !Array.isArray(finalProcesses) || finalProcesses.length === 0, finalProcesses);

    evidence.ok = failures.length === 0;
    evidence.failures = failures;
    await writeFile(join(OUT, 's3-phase2a.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`EVIDENCE ${join(OUT, 's3-phase2a.json')} ok=${evidence.ok} failures=${failures.length}`);
    if (!evidence.ok) process.exitCode = 1;
  } catch (error) {
    evidence.ok = false;
    evidence.fatal = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
    evidence.failures = failures;
    evidence.processesAtFailure = await processSnapshot().catch(() => null);
    await writeFile(join(OUT, 's3-phase2a.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8').catch(() => {});
    console.error(evidence.fatal);
    if (host !== null) await stopHost(host).catch(() => {});
    process.exitCode = 1;
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code !== 'ESRCH'; }
}

await main();
