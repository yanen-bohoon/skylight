#!/usr/bin/env node
/**
 * Phase 2B：真实 ESP32-S3 的 debug_trace（serial_event）与 debug_experiment（周期 RX ready）。
 *
 * 不 reset/flash/写内存；只打开真实 COM19 串口会话与真实 OpenOCD 调试会话，观察接收机
 * 已有的周期输出。先确认无其他 OpenOCD/Host/串口占用；关闭后重新打开 COM19 核接收机。
 * RTT/SWO 只做能力声明探测并记录 unsupported/unknown，不伪造事件。
 *
 * 用法（Windows 口径）：
 *   "C:\Program Files\nodejs\node.exe" scripts\debug-five\run-s3-phase2b.mjs --out <dir>
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { writeGrantsFile } from '../../host/debug-grants.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const rawArgs = process.argv.slice(2);
const outIndex = rawArgs.indexOf('--out');
const OUT = resolve(outIndex >= 0 && rawArgs[outIndex + 1] !== undefined
  ? rawArgs[outIndex + 1]
  : join(ROOT, 'deliverables', 'evidence', 'debug-five', 'phase2b'));
const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const SERIAL_SCRIPT = join(ROOT, 'scripts', 'debug-d0', 's1-serial-observe.ps1');
const TOOL = process.env.SKYLIGHT_OPENOCD_PATH
  || 'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\bin\\openocd.exe';
const SCRIPTS = process.env.SKYLIGHT_OPENOCD_SCRIPTS
  || 'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\share\\openocd\\scripts';
const ELF = join(ROOT, 'deliverables', 'evidence', 'debug-d0', 's3', 's2', 'owner-receiver.elf');
const PROJECT = 'debug-five-phase2b';
const COM = 'COM19';
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const EXPECTED_TOOL_SHA = '46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878';
const GRANT_ID = 'g-phase2b';

const evidence = { version: 1, phase: '2B', date: new Date().toISOString(), project: PROJECT, device: DEVICE, checks: [], steps: [], failures: [] };
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
let host = null;
let mcpToken = null;
let serialSessionId = null;
let debugSessionId = null;
let debugGeneration = null;

function check(name, ok, detail = null) {
  const row = { name, ok: ok === true, ...detail === null ? {} : { detail } };
  evidence.checks.push(row);
  if (!row.ok) evidence.failures.push(row);
  console.log(`${row.ok ? 'OK' : 'FAIL'} ${name}${detail === null ? '' : ` ${JSON.stringify(detail).slice(0, 300)}`}`);
  return row.ok;
}
const step = (name, value) => { evidence.steps.push({ name, at: new Date().toISOString(), ...value }); };
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const summarize = (value) => {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  const out = Array.isArray(value) ? value.slice(0, 8) : { ...value };
  for (const key of ['text', 'stdout', 'stderr']) if (typeof out[key] === 'string' && out[key].length > 800) out[key] = `${out[key].slice(0, 800)}…`;
  return out;
};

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
  const parsed = JSON.parse(await readFile(join(directory, name), 'utf8'));
  return typeof parsed?.url === 'string' && typeof parsed?.token === 'string' ? { ...parsed, name } : null;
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
    cwd: ROOT, env: hostEnv(home), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-64 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-64 * 1024); });
  const discovery = await waitFor(() => discover(join(home, 'skylight')), 'host discovery', 30_000).catch((error) => {
    throw new Error(`${error.message}\nstdout: ${logs.stdout}\nstderr: ${logs.stderr}`);
  });
  await waitFor(async () => { try { return (await fetch(`${discovery.url}/health`)).ok; } catch { return false; } }, 'host health', 10_000);
  return { child, logs, discovery, home };
}

async function stopHost(run) {
  if (run === null) return null;
  let shutdown = null;
  try { shutdown = await rpc({ action: 'host.shutdown', params: {} }, { timeoutMs: 10_000 }); } catch (error) { shutdown = { error: String(error) }; }
  let exit = run.child.exitCode;
  if (exit === null) {
    exit = await Promise.race([new Promise((done) => run.child.once('exit', done)), sleep(10_000).then(() => 'timeout')]);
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

let mcpSeq = 0;
async function mcpCall(toolName, args, { operationId = null, timeoutMs = 30_000 } = {}) {
  const headers = { 'content-type': 'application/json', 'x-skylight-token': mcpToken };
  if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
  const response = await fetch(`${host.discovery.url}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: ++mcpSeq, method: 'tools/call', params: { name: toolName, arguments: args } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json();
  if (payload?.error !== undefined) return { ok: false, error: { code: 'mcp-protocol', message: payload.error.message ?? 'mcp error' } };
  const text = payload?.result?.content?.[0]?.text;
  if (typeof text !== 'string') return { ok: false, error: { code: 'mcp-shape', message: 'no content' } };
  const parsed = JSON.parse(text);
  if (parsed !== null && typeof parsed === 'object' && parsed.ok === true) {
    const { ok, ...value } = parsed;
    return { ok: true, value };
  }
  return parsed;
}

async function registerMcp() {
  const response = await fetch(`${host.discovery.url}/client/register`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-skylight-token': host.discovery.token },
    body: JSON.stringify({ kind: 'mcp', project: PROJECT, pid: process.pid }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json();
  if (typeof body?.token !== 'string') throw new Error(`register mcp failed: ${JSON.stringify(body)}`);
  mcpToken = body.token;
  return body;
}

function psJson(script, { timeoutMs = 15_000 } = {}) {
  const result = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  const text = result.stdout.trim();
  return text === '' ? null : JSON.parse(text);
}
async function processSnapshot() {
  try {
    const value = psJson("Get-Process | Where-Object { $_.ProcessName -match 'openocd|electron|skylight' } | Select-Object Id,ProcessName,Path | ConvertTo-Json -Compress", { timeoutMs: 10_000 });
    if (value === null) return [];
    return Array.isArray(value) ? value : [value];
  } catch { return []; }
}
async function pnpSnapshot() {
  return psJson("Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like '*VID_303A&PID_1001*' } | Select-Object Status,Class,FriendlyName,InstanceId,Service | ConvertTo-Json -Compress", { timeoutMs: 15_000 });
}
async function serialCapture(path, seconds, label) {
  const result = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SERIAL_SCRIPT, '-Port', COM, '-Seconds', String(seconds), '-Out', path], { encoding: 'utf8', windowsHide: true, timeout: (seconds + 30) * 1000 });
  const text = await readFile(path, 'utf8').catch(() => '');
  return { label, file: path, exit: result.status, opened: /^# OPEN /m.test(text), openFailed: (text.match(/^# OPEN_FAILED /gm) ?? []).length, disconnected: (text.match(/^# DISCONNECT /gm) ?? []).length, rxReady: (text.match(/RX ready/g) ?? []).length, bytes: text.length, text };
}
function tcpProbe(port) {
  return new Promise((done) => {
    if (!Number.isInteger(port)) { done('no-port'); return; }
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => { try { socket.destroy(); } catch {} done(value); };
    socket.setTimeout(1_000);
    socket.once('connect', () => finish('open'));
    socket.once('timeout', () => finish('timeout'));
    socket.once('error', (error) => finish(error?.code ?? 'error'));
  });
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error?.code !== 'ESRCH'; } }

async function traceEvents(traceId, after = 0, limit = 256) {
  return mcpCall('debug_trace', { project: PROJECT, action: 'read', traceId, after, limit });
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const home = await mkdtemp(join(tmpdir(), 'skylight-2b-'));
  console.log('OUT', OUT, 'HOME', home);
  try {
    const pnp = await pnpSnapshot();
    evidence.preflight = { pnp, processes: await processSnapshot() };
    check('COM19/MI_00/PnP present', Array.isArray(pnp) && pnp.some((row) => /^USB\\VID_303A&PID_1001&MI_00/.test(row.InstanceId ?? '')));
    check('MI_02 present', Array.isArray(pnp) && pnp.some((row) => /MI_02/.test(row.InstanceId ?? '') && row.Status === 'OK'));
    check('no other openocd/electron/skylight process', (await processSnapshot()).length === 0);
    const toolBytes = readFileSync(TOOL);
    check('real tool hash', sha256(toolBytes) === EXPECTED_TOOL_SHA && toolBytes.length === 4_131_328, { bytes: toolBytes.length, sha256: sha256(toolBytes) });
    const pre = await serialCapture(join(OUT, 'serial-pre.txt'), 6, 'pre');
    check('serial COM19 pre/open + RX ready', pre.opened && pre.rxReady >= 1, { opened: pre.opened, rxReady: pre.rxReady });
    await writeFile(join(OUT, 'serial-pre.txt'), pre.text, 'utf8');

    const now = Date.now();
    const grant = {
      id: GRANT_ID, projectKey: PROJECT, deviceId: DEVICE,
      actions: ['trace', 'experiment', 'inspect', 'capture', 'halt', 'resume'],
      impact: ['all'], scope: 'device', issuedAt: now, expiresAt: now + 2 * 60 * 60 * 1000,
    };
    const written = writeGrantsFile(home, [grant]);
    evidence.grant = { ...written, grant };
    check('grant config file written', written.count === 1);

    host = await startHost(home);
    const registration = await registerMcp();
    evidence.host = { pid: host.child.pid, url: host.discovery.url, home, mcpClientId: registration.clientId };
    check('MCP project token registered', typeof mcpToken === 'string');

    const open = await mcpCall('debug_session', {
      project: PROJECT, action: 'open', deviceRef: DEVICE, probeRef: 'openocd', profileRef: 'esp32s3',
      requestId: 'req-2b-open', elfRef: 'receiver',
    }, { operationId: 'op-2b-open', timeoutMs: 40_000 });
    step('debug-open', summarize(open));
    check('debug session open', open.ok === true, open.ok === false ? open.error : null);
    if (open.ok !== true) throw new Error(`debug open failed: ${JSON.stringify(open.error)}`);
    debugSessionId = open.value.session.sessionId;
    debugGeneration = open.value.session.generation;
    const runtime = open.value.runtime ?? {};
    evidence.debug = { sessionId: debugSessionId, generation: debugGeneration, pid: runtime.pid, tclPort: runtime.tclPort, target: open.value.target };
    if (open.value.pauseImpact?.haltedDuringConnect === true) {
      const resumed = await mcpCall('debug_control', { project: PROJECT, action: 'resume', sessionId: debugSessionId, generation: debugGeneration, requestId: 'req-2b-resume', grantRef: GRANT_ID });
      step('resume-after-connect-halt', summarize(resumed));
    }

    const serialOpen = await mcpCall('serial_open', { project: PROJECT, port: COM, baudRate: 115200, name: 'phase2b-rx' });
    step('serial-open', summarize(serialOpen));
    check('serial COM19 opened through Host session', serialOpen.ok === true, serialOpen.ok === false ? serialOpen.error : null);
    if (serialOpen.ok !== true) throw new Error(`serial open failed: ${JSON.stringify(serialOpen.error)}`);
    serialSessionId = serialOpen.value.session?.id ?? serialOpen.value.session?.sessionId ?? serialOpen.value.sessionId;
    check('serial session id returned', typeof serialSessionId === 'string');

    const caps = await mcpCall('debug_session', { project: PROJECT, action: 'capabilities', sessionId: debugSessionId, generation: debugGeneration });
    step('capabilities', summarize(caps));
    const traceSources = caps.value?.traceSources ?? [];
    check('trace source capability table present', traceSources.some((item) => item.source === 'serial_event' && item.status === 'available'));
    check('SWO explicitly unsupported on S3', traceSources.some((item) => item.source === 'swo' && item.status === 'unsupported'));
    check('RTT is unsupported/unknown, not faked', traceSources.some((item) => item.source === 'rtt' && ['unsupported', 'unknown'].includes(item.status)));
    const rttStart = await mcpCall('debug_trace', { project: PROJECT, action: 'start', sessionId: debugSessionId, generation: debugGeneration, requestId: 'req-2b-rtt', grantRef: GRANT_ID, source: 'rtt', streamRef: serialSessionId });
    const swoStart = await mcpCall('debug_trace', { project: PROJECT, action: 'start', sessionId: debugSessionId, generation: debugGeneration, requestId: 'req-2b-swo', grantRef: GRANT_ID, source: 'swo', streamRef: serialSessionId });
    step('rtt-start', summarize(rttStart));
    step('swo-start', summarize(swoStart));
    check('RTT/SWO start explicitly rejected', rttStart.ok === false && ['unsupported', 'unknown'].includes(rttStart.error?.code) && swoStart.ok === false && ['unsupported', 'unknown'].includes(swoStart.error?.code));

    // A5 真实 serial_event：接收机周期 RX ready；先观察事件，再双读者/停后回读。
    const traceStart = await mcpCall('debug_trace', {
      project: PROJECT, action: 'start', sessionId: debugSessionId, generation: debugGeneration,
      requestId: 'req-2b-trace', grantRef: GRANT_ID, source: 'serial_event', streamRef: serialSessionId,
      filter: { contains: 'RX ready' }, durationMs: 60_000, maxEvents: 64,
    }, { operationId: 'op-2b-trace' });
    step('trace-start', summarize(traceStart));
    check('serial_event trace start', traceStart.ok === true, traceStart.ok === false ? traceStart.error : null);
    if (traceStart.ok !== true) throw new Error(`trace start failed: ${JSON.stringify(traceStart.error)}`);
    const traceId = traceStart.value.traceId;
    await waitFor(async () => {
      const status = await mcpCall('debug_trace', { project: PROJECT, action: 'status', traceId });
      return status.ok === true && status.value?.produced >= 3;
    }, 'three real RX ready events', 35_000);
    const status = await mcpCall('debug_trace', { project: PROJECT, action: 'status', traceId });
    step('trace-status-before-stop', summarize(status));
    const readA = await traceEvents(traceId, 0, 16);
    const firstCursor = readA.value?.nextCursor ?? 1;
    const readB = await traceEvents(traceId, 0, 1);
    const readC = await traceEvents(traceId, readB.value?.nextCursor ?? 0, 8);
    const stopped = await mcpCall('debug_trace', { project: PROJECT, action: 'stop', traceId });
    const afterStop = await traceEvents(traceId, 0, 16);
    const stoppedAgain = await mcpCall('debug_trace', { project: PROJECT, action: 'stop', traceId });
    evidence.trace = {
      traceId, status: status.value, readA: readA.value, readB: readB.value, readC: readC.value,
      stopped: stopped.value, afterStop: afterStop.value, stoppedAgain: stoppedAgain.value,
    };
    check('real trace reads events', readA.ok === true && Array.isArray(readA.value?.events) && readA.value.events.length >= 3);
    check('two independent readers use cursors', readB.ok === true && readC.ok === true && readC.value.events[0].seq > (readB.value.events[0]?.seq ?? 0));
    check('stop idempotent and post-stop read retains records', stopped.ok === true && afterStop.ok === true && afterStop.value.events.length >= readA.value.events.length && stoppedAgain.value.alreadyStopped === true);
    const intervals = readA.value.events.slice(1).map((event, index) => event.hostTime - readA.value.events[index].hostTime);
    evidence.trace.intervalsMs = intervals;
    check('real event record has host timestamps and per-source sequence', readA.value.events.every((event) => Number.isFinite(event.hostTime) && Number.isInteger(event.seq)));

    // A6 真实 experiment：同一周期 RX ready，先建立基准，再采集 4 个事件形成 3 个间隔。
    const plan = await mcpCall('debug_experiment', {
      project: PROJECT, action: 'plan', sessionId: debugSessionId, generation: debugGeneration,
      trigger: { source: 'serial_event', streamRef: serialSessionId, contains: 'RX ready', gapThresholdMs: 15_000 },
      collect: [{ kind: 'event_interval_ms' }],
      compare: { metric: 'event_interval_ms', op: 'gt', threshold: 10_000 },
      repeat: 3, timeoutMs: 30_000, onGap: 'invalidate',
    });
    step('experiment-plan', summarize(plan));
    check('experiment plan ok', plan.ok === true, plan.ok === false ? plan.error : null);
    if (plan.ok !== true) throw new Error(`experiment plan failed: ${JSON.stringify(plan.error)}`);
    const expStart = await mcpCall('debug_experiment', {
      project: PROJECT, action: 'start', planId: plan.value.planId, sessionId: debugSessionId, generation: debugGeneration,
      grantRef: GRANT_ID, requestId: 'req-2b-experiment',
    }, { operationId: 'op-2b-experiment' });
    step('experiment-start', summarize(expStart));
    check('experiment start/armed', expStart.ok === true && expStart.value?.state === 'armed', expStart.ok === false ? expStart.error : null);
    if (expStart.ok !== true) throw new Error(`experiment start failed: ${JSON.stringify(expStart.error)}`);
    await waitFor(async () => {
      const status = await mcpCall('debug_experiment', { project: PROJECT, action: 'status', planId: plan.value.planId });
      return status.ok === true && ['completed', 'timed_out', 'failed'].includes(status.value?.state);
    }, 'experiment terminal', 40_000);
    const expStatus = await mcpCall('debug_experiment', { project: PROJECT, action: 'status', planId: plan.value.planId });
    const expResult = await mcpCall('debug_experiment', { project: PROJECT, action: 'result', planId: plan.value.planId });
    evidence.experiment = { plan: plan.value, start: expStart.value, status: expStatus.value, result: expResult.value };
    check('experiment reaches terminal state', expStatus.ok === true && ['completed', 'timed_out', 'failed'].includes(expStatus.value?.state));
    check('experiment result has samples and host-observed clock', expResult.ok === true && ['completed', 'failed', 'timed_out'].includes(expResult.value?.result?.state) && expResult.value.result.clock === 'host-observed');
    if (expResult.ok === true) {
      check('experiment samples came from real repeated events', expResult.value.result.counts.events >= 2);
      check('experiment reports interval stats', Number.isFinite(expResult.value.result.stats.meanMs) && expResult.value.result.counts.valid >= 1);
    }

    // 关闭顺序：先停 experiment/trace，再关串口和调试会话；close 也应清理任何自有采集。
    await mcpCall('debug_session', { project: PROJECT, action: 'close', sessionId: debugSessionId, generation: debugGeneration, reason: 'phase2b' }, { operationId: 'op-2b-close' });
    const serialClose = await mcpCall('serial_close', { project: PROJECT, sessionId: serialSessionId });
    step('serial-close', summarize(serialClose));
    check('serial session closed', serialClose.ok === true);
    await sleep(500);
    const post = await serialCapture(join(OUT, 'serial-post.txt'), 6, 'post');
    check('serial COM19 post/open + RX ready', post.opened && post.rxReady >= 1, { opened: post.opened, rxReady: post.rxReady });
    await writeFile(join(OUT, 'serial-post.txt'), post.text, 'utf8');
    evidence.serial = { pre: summarize(pre), post: summarize(post) };
    const after = await processSnapshot();
    const tcpAfter = await tcpProbe(runtime.tclPort);
    evidence.cleanup = { processes: after, tcpAfter, pidAlive: runtime.pid ? pidAlive(runtime.pid) : null };
    check('no own OpenOCD/electron process after close', after.length === 0, after);
    check('Tcl port refused after close', tcpAfter !== 'open', { tcpPort: runtime.tclPort, tcpAfter });

    const stoppedHost = await stopHost(host);
    evidence.hostShutdown = stoppedHost;
    host = null;
    await sleep(300);
    const finalProcesses = await processSnapshot();
    check('host stopped and no process residue', finalProcesses.length === 0, finalProcesses);

    evidence.ok = evidence.failures.length === 0;
    await writeFile(join(OUT, 's3-phase2b.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`EVIDENCE ${join(OUT, 's3-phase2b.json')} ok=${evidence.ok} failures=${evidence.failures.length}`);
    if (!evidence.ok) process.exitCode = 1;
  } catch (error) {
    evidence.ok = false;
    evidence.fatal = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
    evidence.failures = evidence.failures ?? [];
    evidence.processesAtFailure = await processSnapshot().catch(() => null);
    await writeFile(join(OUT, 's3-phase2b.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8').catch(() => {});
    console.error(evidence.fatal);
    if (host !== null) await stopHost(host).catch(() => {});
    process.exitCode = 1;
  }
}

await main();
