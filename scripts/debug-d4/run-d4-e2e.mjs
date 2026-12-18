#!/usr/bin/env node
/**
 * D4 Phase A 无板验收（一条命令复跑）：
 *   隔离 SKYLIGHT_HOME → 真实 Host → 真实 dev MCP（stdio）→ OpenOCD 服务/适配器
 *   → **假 OpenOCD**（真实子进程 + 真实 127.0.0.1 Tcl socket）→ 既有设备摘要/窗口。
 *
 * 验证同一 operation id 的 open/run/state/read/close；运行中与关闭后的进程/监听采样；
 * 默认关闭的第二个 Host；公开 MCP/动作面不变。**不接板、不运行真实 OpenOCD
 * init/examine/reset、不枚举 USB/COM、不改驱动。**
 *
 * 安全边界：
 * - 只在 `os.tmpdir()` 下建临时 `SKYLIGHT_HOME`，重定向 HOME/APPDATA/LOCALAPPDATA/TEMP；
 * - 假工具路径 = 当前 node.exe + 假 OpenOCD 夹具（数组参数，不经 shell）；
 * - 窗口只在 Windows 上尝试；失败时如实记 `window.status`，不冒充通过；
 * - 只 kill 本脚本 spawn 的 Host/dev MCP/Electron/假工具进程。
 *
 * 用法（Windows 口径，推荐）：
 *   "C:\Program Files\nodejs\node.exe" scripts/debug-d4/run-d4-e2e.mjs
 * 只跑 Host/MCP（不开窗）：
 *   node scripts/debug-d4/run-d4-e2e.mjs --no-window
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { TOOLS } from '../../host/mcp-face.js';
import { ACTION_LIST } from '../../host/protocol.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = resolve(ROOT, 'deliverables', 'evidence', 'debug-d4');
const FIXTURE = resolve(ROOT, 'test', 'fixtures', 'debug-fake-openocd.mjs');
const DEV_MCP = resolve(ROOT, 'scripts', 'debug-d4', 'dev-mcp-openocd.mjs');
const args = new Set(process.argv.slice(2));
const WITH_WINDOW = process.platform === 'win32' && !args.has('--no-window');
const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const PROJECT = 'debug-d4';
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const ENDPOINT_LOCATOR = `usb-jtag://303A:1001/${MAC}`;
const logLines = [];
const say = (line) => {
  const text = typeof line === 'string' ? line : JSON.stringify(line);
  logLines.push(text);
  console.log(text);
};

async function waitFor(predicate, label, timeoutMs = 25_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(25);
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
  return { name, file, url: parsed.url, token: parsed.token, pid: parsed.pid };
}

function makeHostEnv(home, { enabled, scriptsDir }) {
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
  };
  for (const key of [
    'SKYLIGHT_DEBUG_SIM',
    'SKYLIGHT_DEBUG_OPENOCD',
    'SKYLIGHT_OPENOCD_PATH',
    'SKYLIGHT_OPENOCD_SCRIPTS',
    'SKYLIGHT_OPENOCD_PREFIX_ARGS',
    'FAKE_OPENOCD_MODE',
    'FAKE_OPENOCD_MAC',
    'FAKE_OPENOCD_DELAY_MS',
  ]) delete env[key];
  if (enabled) {
    Object.assign(env, {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_OPENOCD_PATH: process.execPath,
      SKYLIGHT_OPENOCD_SCRIPTS: scriptsDir,
      // 测试专用接缝：数组形式的前缀参数，直接指向假 OpenOCD 夹具（不经 shell）。
      SKYLIGHT_OPENOCD_PREFIX_ARGS: JSON.stringify([FIXTURE]),
      FAKE_OPENOCD_MODE: 'normal',
      FAKE_OPENOCD_MAC: MAC,
      // 让 probe 的 6 个 Tcl 命令有可观察窗口；仍远低于超时/关闭预算。
      FAKE_OPENOCD_DELAY_MS: '250',
    });
  }
  return env;
}

function spawnHost(home, options) {
  const child = spawn(process.execPath, [join(ROOT, 'app', 'main.mjs'), '--shell=never'], {
    cwd: ROOT,
    env: makeHostEnv(home, options),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-64 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-64 * 1024); });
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

async function startHost(home, options) {
  const host = spawnHost(home, options);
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
  try {
    await rpc(host.discovery, { action: 'host.shutdown', params: {} }, { timeoutMs: 5000 });
  } catch {
    // 关闭请求失败也要回收自己 spawn 的进程。
  }
  if (host.child.exitCode !== null) return { exit: host.child.exitCode };
  const exited = await Promise.race([
    new Promise((resolveExit) => host.child.once('exit', (code) => resolveExit(code))),
    sleep(10_000).then(() => 'timeout'),
  ]);
  if (exited === 'timeout') {
    host.child.kill('SIGKILL');
    await new Promise((resolveExit) => host.child.once('exit', resolveExit));
  }
  return { exit: exited };
}

/** 隔离 dev MCP：stdio JSON-RPC，只把 dev-only debug 工具转发到真实 Host 的 /rpc。 */
async function startDevMcp(home, options) {
  const child = spawn(process.execPath, [DEV_MCP], {
    cwd: ROOT,
    env: makeHostEnv(home, options),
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

  const initialized = await send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'skylight-debug-d4-e2e', version: '1.0.0' },
  });
  const listed = await send('tools/list', {});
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

function shellCall(discovery, action, params) {
  return rpc(discovery, { action, params }, {});
}

async function runEnabledScenario(home, options, evidence) {
  say('[D4] starting isolated host with fake OpenOCD');
  const host = await startHost(home, options);
  evidence.host = {
    pid: host.discovery.pid,
    discoveryFile: host.discovery.name,
    url: host.discovery.url,
    skylightHome: home,
    fakeTool: true,
  };
  const call = (body) => rpc(host.discovery, body);
  const rpcExchanges = [];
  const rpcRecord = async (name, body) => {
    const result = await call(body);
    rpcExchanges.push({ name, request: body, response: result });
    return result;
  };
  const statsRpc = () => rpcRecord('debug.openocd stats', {
    action: 'debug.openocd', params: { command: 'stats', projectKey: PROJECT },
  });
  const deviceStateRpc = async (name) => {
    const result = await rpcRecord(name, { action: 'devices.state', params: { deviceId: DEVICE } });
    return result.body?.value ?? null;
  };
  let mcp = null;
  try {
    mcp = await startDevMcp(home, options);
    const tools = mcp.listed?.result?.tools ?? [];
    evidence.mcp = {
      serverName: mcp.initialized?.result?.serverInfo?.name ?? null,
      serverVersion: mcp.initialized?.result?.serverInfo?.version ?? null,
      toolCount: tools.length,
      toolNames: tools.map((tool) => tool.name),
      action: 'debug.openocd',
      gate: 'SKYLIGHT_DEBUG_OPENOCD=1 && isolated SKYLIGHT_HOME && explicit SKYLIGHT_OPENOCD_PATH',
      notProductSurface: 'stdio dev server under scripts/debug-d4; host/mcp-face.js TOOLS/ACTION_LIST unchanged',
    };
    if (tools.length !== 1 || tools[0]?.name !== 'debug') throw new Error('dev MCP did not expose exactly one debug tool');
    say('[D4] dev MCP initialized with one dev-only debug tool');

    const open = await mcp.callDebug({ command: 'open', projectKey: PROJECT, operationId: 'op-d4-open-1' });
    const openResult = open.payload?.result;
    if (openResult?.ok !== true) throw new Error(`MCP open failed: ${JSON.stringify(open.payload)}`);
    const openValue = openResult.value;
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
    for (const required of ['gdb_port disabled', 'telnet_port disabled', 'tcl_port 0', 'bindto 127.0.0.1', 'board/esp32s3-builtin.cfg']) {
      if (!(evidence.open.runtime?.args ?? []).includes(required)) throw new Error(`OpenOCD args lost ${required}`);
    }
    if (evidence.open.deviceId !== DEVICE || evidence.open.mac !== MAC) throw new Error('open identity is not the fake MAC');
    if (evidence.open.endpointLocator !== ENDPOINT_LOCATOR) throw new Error('endpoint locator differs');
    if (evidence.open.axisSources.occupancy !== 'openocd') throw new Error('axes are not marked openocd');
    if (evidence.open.serialRelation.unified !== false) throw new Error('debug endpoint claims serial unification');
    const startupLog = String(evidence.open.runtime?.logTail ?? '');
    const examAt = startupLog.indexOf('[esp32s3.cpu0] Examination succeed');
    const targetsAt = startupLog.indexOf('[fake] cmd targets examined=1');
    evidence.open.startupLogOrder = {
      examBeforeTargets: examAt >= 0 && targetsAt > examAt,
      targetsBeforeExam: startupLog.includes('[fake] cmd targets examined=0'),
      connectLogsLatched: evidence.open.connectionEvidence?.haltedDuringConnect === true,
    };
    if (evidence.open.startup?.waitedForExam !== true) throw new Error('open did not wait for CPU0 examination');
    if (evidence.open.connectionEvidence?.cpu0Examined !== true) throw new Error('startup evidence lacks CPU0 examination');
    if (evidence.open.startupLogOrder.examBeforeTargets !== true || evidence.open.startupLogOrder.targetsBeforeExam !== false) {
      throw new Error(`fake log order is not real: ${JSON.stringify(evidence.open.startupLogOrder)}`);
    }
    if (evidence.open.connectionEvidence?.haltedDuringConnect !== true
      || evidence.open.connectionEvidence?.resetCause?.code !== 21
      || evidence.open.connectionEvidence?.haltedPc !== '0x42015a50') {
      throw new Error(`connection logs were not latched: ${JSON.stringify(evidence.open.connectionEvidence)}`);
    }

    await deviceStateRpc('devices.state (after open)');

    const runOperationId = 'op-d4-run-1';
    const runMcpPromise = mcp.callDebug({
      command: 'run', projectKey: PROJECT, deviceId: DEVICE, operationId: runOperationId,
    });
    const timeline = [];
    let hostState = null;
    let lastPhase = '';
    await waitFor(async () => {
      hostState = await call({
        action: 'debug.openocd',
        params: { command: 'state', projectKey: PROJECT, deviceId: DEVICE },
      });
      const summary = hostState.body?.value?.summary;
      if (summary?.command?.operationId === runOperationId) {
        const phase = summary.command.state;
        if (phase !== lastPhase) {
          lastPhase = phase;
          timeline.push({ at: Date.now(), phase, operationId: summary.command.operationId });
        }
        return phase === 'running';
      }
      return false;
    }, 'host RPC sees the run operation id');
    rpcExchanges.push({
      name: 'debug.openocd state (during run, Host /rpc)',
      request: { action: 'debug.openocd', params: { command: 'state', projectKey: PROJECT, deviceId: DEVICE } },
      response: hostState,
    });
    evidence.progress = timeline;

    const duringStats = await statsRpc();
    evidence.runtimeDuringRun = {
      stats: duringStats.body?.value ?? null,
      tcpPortOpen: await tcpProbe(evidence.open.tclPort),
      pidAlive: pidAlive(evidence.open.pid),
    };
    if (evidence.runtimeDuringRun.stats?.processes !== 1) throw new Error('expected exactly one OpenOCD process during run');
    if (evidence.runtimeDuringRun.stats?.listeners < 1) throw new Error('expected a live Tcl listener during run');

    const duringState = await deviceStateRpc('devices.state (during run)');
    evidence.feedbackDuringRun = {
      text: duringState?.recent?.feedback?.text ?? null,
      operationIdVisible: String(duringState?.recent?.feedback?.text ?? '').includes(runOperationId),
      phase: duringState?.recent?.feedback?.phase ?? null,
      source: duringState?.recent?.feedback?.source ?? null,
    };
    if (evidence.feedbackDuringRun.operationIdVisible !== true) throw new Error('existing summary lost the run operation id during run');

    if (WITH_WINDOW && evidence.window === undefined) {
      // 既有摘要按 alias/MAC 显示设备，不出现内部 deviceId；窗口证据用 MAC 定位。
      evidence.window = await captureWindow(home, options, MAC, runOperationId);
    }

    const runMcp = await runMcpPromise;
    const runResult = runMcp.payload?.result;
    if (runResult?.ok !== true) throw new Error(`MCP run failed: ${JSON.stringify(runMcp.payload)}`);
    evidence.run = {
      operationId: runMcp.payload.operationId,
      halted: runResult.value.halted,
      resumed: runResult.value.resumed,
      registers: runResult.value.registers,
      targetStateUnknown: runResult.value.targetStateUnknown,
      cpu1Examination: runResult.value.cpu1Examination,
      dualCoreClaim: false,
      via: 'dev-mcp',
    };
    if (evidence.run.operationId !== runOperationId) throw new Error('run operation id differs');
    if (evidence.run.resumed !== true) throw new Error('probe did not resume');

    const state = await mcp.callDebug({ command: 'state', projectKey: PROJECT, deviceId: DEVICE });
    const stateSummary = state.payload?.result?.value?.summary;
    evidence.stateAfterRun = {
      commandOperationId: stateSummary?.command?.operationId ?? null,
      commandState: stateSummary?.command?.state ?? null,
      progress: stateSummary?.progress ?? null,
      isolated: stateSummary?.isolated ?? null,
      restartRequired: stateSummary?.restartRequired ?? null,
    };
    if (evidence.stateAfterRun.commandOperationId !== runOperationId) throw new Error('state lost the run operation id');

    const read = await mcp.callDebug({ command: 'read', projectKey: PROJECT, deviceId: DEVICE, cursor: 0 });
    const readValue = read.payload?.result?.value;
    evidence.cursor = {
      nextCursor: readValue?.nextCursor ?? null,
      phases: (readValue?.entries ?? []).map((entry) => entry.phase),
      operationIds: [...new Set((readValue?.entries ?? []).map((entry) => entry.operationId).filter(Boolean))],
    };
    if (!evidence.cursor.operationIds.includes(runOperationId)) throw new Error('cursor lost the run operation id');

    const close = await mcp.callDebug({
      command: 'close', projectKey: PROJECT, deviceId: DEVICE, operationId: 'op-d4-close-1',
    });
    const closeResult = close.payload?.result;
    if (closeResult?.ok !== true) throw new Error(`MCP close failed: ${JSON.stringify(close.payload)}`);
    const afterStats = await statsRpc();
    const afterCloseState = await deviceStateRpc('devices.state (after close)');
    evidence.close = {
      closed: closeResult.value.closed,
      summaryState: closeResult.value.summary?.state ?? null,
      targetState: closeResult.value.targetState,
      occupancy: closeResult.value.occupancy,
      restartRequired: closeResult.value.restartRequired,
      statsAfterClose: afterStats.body?.value ?? null,
      pid: evidence.open.pid,
      pidAliveAfterClose: pidAlive(evidence.open.pid),
      tcpPort: evidence.open.tclPort,
      tcpPortAfterClose: await tcpProbe(evidence.open.tclPort),
      deviceAxesAfterClose: Object.fromEntries(Object.entries(afterCloseState?.axes ?? {}).map(([axis, view]) => [axis, { value: view.value, reason: view.unavailableReason ?? null }])),
      feedbackAfterClose: afterCloseState?.recent?.feedback?.text ?? null,
    };
    const stats = evidence.close.statsAfterClose;
    for (const key of ['sessions', 'timers', 'listeners', 'processes', 'pending', 'stranded']) {
      if (stats?.[key] !== 0) throw new Error(`resource ${key} not released: ${JSON.stringify(stats)}`);
    }
    if (evidence.close.pidAliveAfterClose !== false) throw new Error('fake OpenOCD pid is still alive after close');
    if (evidence.close.tcpPortAfterClose === 'open') throw new Error('Tcl port still accepts connections after close');
    if (evidence.close.deviceAxesAfterClose?.occupancy?.value !== 'idle') throw new Error('occupancy was not set to idle');
    if (!String(evidence.close.feedbackAfterClose ?? '').includes(runOperationId)) throw new Error('summary lost the operation id after close');

    evidence.crossSurface = {
      operationId: runOperationId,
      hostRpcVisible: evidence.progress.some((row) => row.operationId === runOperationId),
      mcpVisible: evidence.stateAfterRun.commandOperationId === runOperationId,
      windowVisible: evidence.window?.operationIdVisible === true,
      windowRequested: WITH_WINDOW,
    };
    if (evidence.crossSurface.hostRpcVisible !== true || evidence.crossSurface.mcpVisible !== true) {
      throw new Error(`cross-surface operation id missing: ${JSON.stringify(evidence.crossSurface)}`);
    }
    evidence.mcp.exchanges = undefined;
    evidence.mcp.rawExchangeFile = 'd4-mcp-exchange.json';
    evidence.hostLogs = host.logs;
    await writeFile(join(OUT, 'd4-mcp-exchange.json'), `${JSON.stringify({
      schema: 'skylight-debug-d4-mcp-exchange/1',
      generatedAt: new Date().toISOString(),
      operationId: runOperationId,
      devMcp: mcp.state.exchanges,
      hostRpc: rpcExchanges,
    }, null, 2)}\n`);
  } finally {
    if (mcp !== null) {
      evidence.mcp.stderr = mcp.state.stderr;
      await mcp.close();
    }
    evidence.hostExit = await stopHost(host);
  }
}

/** 真实 Electron 窗口：只读 DOM 里的既有设备摘要，不改 UI、不加调试卡。 */
async function captureWindow(home, options, deviceLabel, expectedOperationId) {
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
  const env = makeHostEnv(home, options);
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
  const result = { status: 'failed', port, logs };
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
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      socket.addEventListener('open', resolveOpen, { once: true });
      socket.addEventListener('error', rejectOpen, { once: true });
    });
    let sequence = 0;
    const call = (method, params = {}) => new Promise((resolveCall, rejectCall) => {
      const id = ++sequence;
      const onMessage = (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.id !== id) return;
        socket.removeEventListener('message', onMessage);
        if (message.error) rejectCall(new Error(`${method}: ${message.error.message}`));
        else resolveCall(message.result);
      };
      socket.addEventListener('message', onMessage);
      socket.send(JSON.stringify({ id, method, params }));
    });
    await call('Page.enable');
    await call('Runtime.enable');
    const readSummary = async () => {
      const evaluation = await call('Runtime.evaluate', {
        expression: `(() => {
          const slot = document.querySelector('[data-sh-device-summary]');
          const text = slot ? slot.innerText : '';
          return { hasSlot: slot !== null, text, body: document.body.innerText.slice(0, 4000) };
        })()`,
        returnByValue: true,
      });
      return evaluation.result?.value ?? { hasSlot: false, text: '', body: '' };
    };
    const summary = await waitFor(async () => {
      const value = await readSummary();
      const hasDevice = value.hasSlot && value.text.includes(deviceLabel);
      const hasOperation = value.text.includes(expectedOperationId);
      return hasDevice && hasOperation ? value : null;
    }, 'existing device summary showing the OpenOCD device and operation id', 30_000).catch(async () => readSummary());
    result.hasDeviceSummary = summary.hasSlot === true;
    result.summaryText = String(summary.text ?? '').slice(0, 2000);
    result.showsOpenOcdDevice = result.summaryText.includes(deviceLabel);
    result.operationIdVisible = result.summaryText.includes(expectedOperationId);
    result.showsOpenOcdFeedback = /action=debug\.run/.test(result.summaryText) && /source=openocd/.test(result.summaryText);
    result.sourceLabelNote = 'client labels non-device feedback sources as "来源未验证"; text carries source=openocd';
    if (result.operationIdVisible !== true) {
      throw new Error(`window summary did not show operation id ${expectedOperationId}`);
    }
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(OUT, 'window-d4-device-summary.png'), Buffer.from(shot.data, 'base64'));
    result.screenshot = 'window-d4-device-summary.png';
    result.status = 'ok';
    socket.close();
  } catch (error) {
    result.reason = error instanceof Error ? error.message : String(error);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolveExit) => child.once('exit', resolveExit)),
      sleep(5000),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  return result;
}

async function runDisabledScenario(home, options, evidence) {
  say('[D4] starting isolated host (default off)');
  const host = await startHost(home, options);
  const call = (body) => rpc(host.discovery, body);
  try {
    const stats = await call({ action: 'debug.openocd', params: { command: 'stats', projectKey: PROJECT } });
    evidence.disabled = {
      stats: stats.body?.value ?? null,
      open: null,
      devices: null,
      devMcpExit: null,
    };
    if (stats.body?.value?.enabled !== false) throw new Error('default-off host reports enabled');
    for (const key of ['sessions', 'timers', 'listeners', 'processes', 'pending', 'stranded']) {
      if (stats.body?.value?.[key] !== 0) throw new Error(`default-off stats ${key} is not zero`);
    }
    const open = await call({ action: 'debug.openocd', params: { command: 'open', projectKey: PROJECT } });
    evidence.disabled.open = {
      ok: open.body?.ok ?? null,
      code: open.body?.error?.code ?? null,
      reason: open.body?.error?.details?.reason ?? null,
    };
    if (evidence.disabled.open.code !== 'device/unsupported') throw new Error('default-off open was not rejected');
    const devices = await call({ action: 'devices.list', params: {} });
    evidence.disabled.devices = (devices.body?.value?.devices ?? []).map((device) => device.deviceId);
    if (evidence.disabled.devices.length !== 0) throw new Error('default-off host registered a device');

    const gate = spawn(process.execPath, [DEV_MCP], {
      cwd: ROOT,
      env: makeHostEnv(home, options),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let gateStderr = '';
    gate.stderr.setEncoding('utf8');
    gate.stderr.on('data', (chunk) => { gateStderr = (gateStderr + chunk).slice(-2000); });
    const gateExit = await Promise.race([
      new Promise((resolveExit) => gate.once('exit', (code) => resolveExit(code))),
      sleep(5000).then(() => 'timeout'),
    ]);
    if (gateExit === 'timeout') gate.kill('SIGKILL');
    evidence.disabled.devMcpExit = { exit: gateExit, stderr: gateStderr };
    if (gateExit !== 2) throw new Error(`dev MCP was reachable with the gate off: ${JSON.stringify(evidence.disabled.devMcpExit)}`);
    evidence.disabled.hostLogs = host.logs;
  } finally {
    evidence.disabledHostExit = await stopHost(host);
  }
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const homeEnabled = await mkdtemp(join(tmpdir(), 'skylight-debug-d4-enabled-'));
  const homeDisabled = await mkdtemp(join(tmpdir(), 'skylight-debug-d4-disabled-'));
  for (const home of [homeEnabled, homeDisabled]) {
    await mkdir(join(home, 'tmp'), { recursive: true });
    await mkdir(join(home, 'appdata'), { recursive: true });
    await mkdir(join(home, 'localappdata'), { recursive: true });
    await mkdir(join(home, 'ud'), { recursive: true });
  }
  const scriptsDir = join(homeEnabled, 'ocd-scripts');
  await mkdir(join(scriptsDir, 'board'), { recursive: true });
  await writeFile(join(scriptsDir, 'board', 'esp32s3-builtin.cfg'), '# fake board config for Phase A e2e\n');
  const enabledOptions = { enabled: true, scriptsDir };
  const disabledOptions = { enabled: false, scriptsDir };
  const evidence = {
    schema: 'skylight-debug-d4-e2e/1',
    phase: 'A',
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    workspace: ROOT,
    fakeTool: {
      kind: 'fake-openocd',
      fixture: 'test/fixtures/debug-fake-openocd.mjs',
      mode: 'normal',
      mac: MAC,
      command: process.execPath,
      prefixArgs: [FIXTURE],
      realOpenOcdExecuted: false,
      boardConnected: false,
      note: 'real subprocess + real 127.0.0.1 Tcl socket; not the real tool and not a board',
    },
    realDeviceVerified: false,
    fakePass: false,
    windowRequested: WITH_WINDOW,
  };
  try {
    const toolsJson = JSON.stringify(TOOLS);
    evidence.publicFace = {
      toolCount: TOOLS.length,
      toolNames: TOOLS.map((tool) => tool.name),
      toolsJsonBytes: Buffer.byteLength(toolsJson),
      toolsGuardBytes: 12 * 1024,
      actionCount: ACTION_LIST.length,
      unchanged: TOOLS.length === 12 && Buffer.byteLength(toolsJson) <= 12 * 1024 && ACTION_LIST.length === 41,
    };
    if (evidence.publicFace.unchanged !== true) throw new Error('stable public MCP/action face changed');
    await runEnabledScenario(homeEnabled, enabledOptions, evidence);
    await runDisabledScenario(homeDisabled, disabledOptions, evidence);
    evidence.fakePass = true;
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    say(`[D4] FAILED: ${evidence.error}`);
  } finally {
    evidence.log = logLines.join('\n');
    await writeFile(join(OUT, 'd4-e2e.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    await writeFile(join(OUT, 'd4-e2e.log'), `${logLines.join('\n')}\n`);
    await rm(homeEnabled, { recursive: true, force: true });
    await rm(homeDisabled, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ ok: evidence.fakePass, evidence: join(OUT, 'd4-e2e.json') }));
  process.exitCode = evidence.fakePass ? 0 : 1;
}

await main();
