#!/usr/bin/env node
/**
 * D1 无板闭环验收（一条命令复跑）：
 *   隔离 SKYLIGHT_HOME/临时数据目录 → 真实 Host → 模拟调试适配器 → 窗口/既有设备摘要。
 *
 * 验证同一 operation id 的发起、进度、取消、关闭与摘要；随后用第二个 Host 验证默认关闭
 * 时零会话/零计时器/零进程（`sim.debug stats`）且不会创建模拟设备。
 *
 * 安全边界：
 * - 只在 `os.tmpdir()` 下建临时 `SKYLIGHT_HOME`，并重定向 HOME/USERPROFILE/APPDATA/
 *   LOCALAPPDATA/TEMP，绝不读写用户真实数据根；
 * - 不连接稳定版 Host、不覆盖安装、不碰真实串口/探针/工具；
 * - 窗口只在 Windows 上尝试；失败时如实记 `window.status`，不冒充通过；
 * - 只 kill 本脚本 spawn 的 Host/Electron 进程。
 *
 * 用法（Windows 口径，推荐）：
 *   "C:\Program Files\nodejs\node.exe" scripts/debug-d1/run-d1-e2e.mjs
 * 只跑 Host（不开窗）：
 *   node scripts/debug-d1/run-d1-e2e.mjs --no-window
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
const OUT = resolve(ROOT, 'deliverables', 'evidence', 'debug-d1');
const args = new Set(process.argv.slice(2));
const WITH_WINDOW = process.platform === 'win32' && !args.has('--no-window');
const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const logLines = [];
const say = (line) => {
  const text = typeof line === 'string' ? line : JSON.stringify(line);
  logLines.push(text);
  console.log(text);
};

async function waitFor(predicate, label, timeoutMs = 20_000) {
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

function makeHostEnv(home, { enabled }) {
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
  if (enabled) env.SKYLIGHT_DEBUG_SIM = '1';
  else delete env.SKYLIGHT_DEBUG_SIM;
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

async function rpc(discovery, body, { operationId = null, deadlineAt = null, signal = null, timeoutMs = 15_000 } = {}) {
  const headers = { 'content-type': 'application/json', 'x-skylight-token': discovery.token };
  if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
  if (deadlineAt !== null) headers['x-skylight-deadline-at'] = String(deadlineAt);
  const response = await fetch(`${discovery.url}/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, client: { kind: 'shell', pid: process.pid } }),
    signal: signal ?? AbortSignal.timeout(timeoutMs),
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
async function startDevMcp(home) {
  const child = spawn(process.execPath, [join(ROOT, 'scripts', 'debug-d1', 'dev-mcp-server.mjs')], {
    cwd: ROOT,
    env: makeHostEnv(home, { enabled: true }),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const state = { pending: new Map(), exchanges: [], stderr: '', stdout: '', nextId: 0 };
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

  function send(method, params = {}, { timeoutMs = 120_000 } = {}) {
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

  async function callDebug(args) {
    const message = await send('tools/call', { name: 'debug', arguments: args });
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
    clientInfo: { name: 'skylight-debug-d1-e2e', version: '1.0.0' },
  });
  const listed = await send('tools/list', {});
  return { child, state, initialized, listed, send, callDebug, close };
}

async function runEnabledScenario(home, evidence) {
  say('[D1] starting isolated host (enabled)');
  const host = await startHost(home, { enabled: true });
  evidence.host = {
    pid: host.discovery.pid,
    discoveryFile: host.discovery.name,
    url: host.discovery.url,
    skylightHome: home,
    simulated: true,
  };
  const call = (body, options) => rpc(host.discovery, body, options);
  const rpcExchanges = [];
  const rpcRecord = async (name, body, options) => {
    const result = await call(body, options);
    rpcExchanges.push({ name, request: body, response: result });
    return result;
  };
  let mcp = null;
  try {
    mcp = await startDevMcp(home);
    const tools = mcp.listed?.result?.tools ?? [];
    evidence.mcp = {
      serverName: mcp.initialized?.result?.serverInfo?.name ?? null,
      serverVersion: mcp.initialized?.result?.serverInfo?.version ?? null,
      toolCount: tools.length,
      toolNames: tools.map((tool) => tool.name),
      isolatedGate: 'SKYLIGHT_DEBUG_SIM=1 && explicit SKYLIGHT_HOME',
      notProductSurface: 'stdio dev server under scripts/debug-d1; host/mcp-face.js TOOLS/ACTION_LIST unchanged',
    };
    if (tools.length !== 1 || tools[0]?.name !== 'debug') throw new Error('dev MCP did not expose exactly one debug tool');
    say('[D1] dev MCP initialized with one dev-only debug tool');

    const open = await mcp.callDebug({
      command: 'open', projectKey: 'debug-d1', deviceId: 'sim-board-1', operationId: 'op-d1-open-1',
    });
    const openResult = open.payload?.result;
    if (openResult?.ok !== true) throw new Error(`MCP open failed: ${JSON.stringify(open.payload)}`);
    evidence.open = {
      sessionId: openResult.value.summary.sessionId,
      runId: openResult.value.run.runId,
      endpointId: openResult.value.endpoint.endpointId,
      endpointGeneration: openResult.value.endpoint.generation,
      binding: openResult.value.device.binding,
      simulated: openResult.value.simulated,
      via: 'dev-mcp',
      operationId: open.payload.operationId ?? null,
    };

    // 既有摘要（窗口读同一份 devices.state）：六轴来源必须是 sim:debug。
    const summaryBefore = await rpcRecord('devices.state (before run)', {
      action: 'devices.state', params: { deviceId: 'sim-board-1' },
    });
    const axes = summaryBefore.body?.value?.axes ?? {};
    evidence.existingSummary = {
      binding: summaryBefore.body?.value?.binding ?? null,
      axes: Object.fromEntries(Object.entries(axes).map(([axis, view]) => [axis, { value: view.value, source: view.source }])),
      allSourcesSimulated: Object.values(axes).every((view) => view.source === 'sim:debug'),
    };
    if (evidence.existingSummary.allSourcesSimulated !== true) throw new Error('device axes are not marked simulated');

    // 同一 operation id 的 run 从隔离 MCP 发起；窗口捕获期间保持运行。
    const runOperationId = 'op-d1-e2e-run';
    const runMcpPromise = mcp.callDebug({
      command: 'run', projectKey: 'debug-d1', deviceId: 'sim-board-1', steps: 32, intervalMs: 1000,
      operationId: runOperationId,
    });
    const timeline = [];
    let hostState = null;
    let lastStep = -1;
    await waitFor(async () => {
      hostState = await call({
        action: 'sim.debug',
        params: { command: 'state', projectKey: 'debug-d1', deviceId: 'sim-board-1' },
      });
      const summary = hostState.body?.value?.summary;
      if (summary?.command?.operationId === runOperationId && summary.command.state === 'running') {
        const step = summary.progress?.step ?? 0;
        if (step !== lastStep) {
          lastStep = step;
          timeline.push({ at: Date.now(), step, operationId: summary.command.operationId });
        }
        return step >= 1;
      }
      return false;
    }, 'host RPC progress on the run operation id', 15_000);
    rpcExchanges.push({
      name: 'sim.debug state (during run, Host /rpc)',
      request: { action: 'sim.debug', params: { command: 'state', projectKey: 'debug-d1', deviceId: 'sim-board-1' } },
      response: hostState,
    });
    evidence.progress = timeline;

    const mcpState = await mcp.callDebug({
      command: 'state', projectKey: 'debug-d1', deviceId: 'sim-board-1', operationId: 'op-d1-state-1',
    });
    const mcpStateSummary = mcpState.payload?.result?.value?.summary;
    if (mcpStateSummary?.command?.operationId !== runOperationId) {
      throw new Error(`MCP state did not see the run operation id: ${JSON.stringify(mcpState.payload)}`);
    }

    // 窗口：既有设备摘要的 recent.feedback 行必须显示同一 operation id/动作/阶段/进度。
    if (WITH_WINDOW) {
      evidence.window = await captureWindow(home, host, 'sim-board-1', runOperationId);
    }

    const cancel = await mcp.callDebug({
      command: 'cancel', projectKey: 'debug-d1', deviceId: 'sim-board-1', operationId: 'op-d1-cancel-1',
    });
    const cancelInfo = cancel.payload?.result?.value?.cancel;
    if (cancelInfo?.operationId !== runOperationId) {
      throw new Error(`MCP cancel did not target the run operation id: ${JSON.stringify(cancel.payload)}`);
    }
    const runMcp = await runMcpPromise;
    const runResult = runMcp.payload?.result;
    evidence.run = {
      cancelled: runResult?.cancelled === true,
      code: runResult?.error?.code ?? null,
      operationId: runResult?.error?.details?.operationId ?? null,
      reason: runResult?.error?.details?.reason ?? null,
      via: 'dev-mcp',
    };
    if (evidence.run.cancelled !== true || evidence.run.operationId !== runOperationId) {
      throw new Error(`run was not cancelled with the same operation id: ${JSON.stringify(runMcp.payload)}`);
    }

    const read = await mcp.callDebug({
      command: 'read', projectKey: 'debug-d1', deviceId: 'sim-board-1', cursor: 0, operationId: 'op-d1-read-1',
    });
    const readEntries = read.payload?.result?.value?.entries ?? [];
    evidence.cursor = {
      nextCursor: read.payload?.result?.value?.nextCursor ?? null,
      phases: readEntries.map((entry) => entry.phase),
      operationIds: [...new Set(readEntries.map((entry) => entry.operationId).filter(Boolean))],
      via: 'dev-mcp',
    };
    if (evidence.cursor.operationIds.includes(runOperationId) !== true) throw new Error('MCP cursor lost the operation id');

    const closed = await mcp.callDebug({
      command: 'close', projectKey: 'debug-d1', deviceId: 'sim-board-1', operationId: 'op-d1-close-1',
    });
    const closedResult = closed.payload?.result;
    evidence.close = {
      closed: closedResult?.value?.closed === true,
      state: closedResult?.value?.summary?.state ?? null,
      simulated: closedResult?.value?.summary?.simulated === true,
      via: 'dev-mcp',
    };
    const stateAfter = await rpcRecord('sim.debug state (after close)', {
      action: 'sim.debug', params: { command: 'state', projectKey: 'debug-d1', deviceId: 'sim-board-1' },
    });
    evidence.afterClose = {
      state: stateAfter.body?.value?.summary?.state ?? null,
      occupancy: stateAfter.body?.value?.device?.axes?.occupancy?.value ?? null,
      occupancySource: stateAfter.body?.value?.device?.axes?.occupancy?.source ?? null,
    };
    const summaryAfter = await rpcRecord('devices.state (after close)', {
      action: 'devices.state', params: { deviceId: 'sim-board-1' },
    });
    evidence.windowSummaryAfterClose = {
      feedback: summaryAfter.body?.value?.recent?.feedback?.text ?? null,
      operationIdVisible: String(summaryAfter.body?.value?.recent?.feedback?.text ?? '').includes(runOperationId),
    };
    const stats = await rpcRecord('sim.debug stats (after close)', {
      action: 'sim.debug', params: { command: 'stats', projectKey: 'debug-d1' },
    });
    evidence.statsAfterClose = stats.body?.value ?? null;
    if (stats.body?.value?.timers !== 0 || stats.body?.value?.listeners !== 0
      || stats.body?.value?.processes !== 0 || stats.body?.value?.sessions !== 0) {
      throw new Error(`resources not released: ${JSON.stringify(stats.body?.value)}`);
    }

    const windowText = evidence.window?.summaryText ?? '';
    evidence.crossSurface = {
      operationId: runOperationId,
      hostRpcVisible: timeline.some((row) => row.operationId === runOperationId),
      mcpVisible: mcpStateSummary?.command?.operationId === runOperationId
        && runResult?.error?.details?.operationId === runOperationId,
      windowVisible: windowText.includes(runOperationId),
      windowRequested: WITH_WINDOW,
    };
    if (evidence.crossSurface.hostRpcVisible !== true || evidence.crossSurface.mcpVisible !== true) {
      throw new Error(`cross-surface operation id missing: ${JSON.stringify(evidence.crossSurface)}`);
    }
    evidence.mcp.exchanges = undefined;
    evidence.mcp.rawExchangeFile = 'd1-mcp-exchange.json';
    evidence.hostLogs = host.logs;
    await writeFile(join(OUT, 'd1-mcp-exchange.json'), `${JSON.stringify({
      schema: 'skylight-debug-d1-mcp-exchange/1',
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
async function captureWindow(home, host, deviceId, expectedOperationId = null) {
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
  const env = {
    ...makeHostEnv(home, { enabled: true }),
    SKYLIGHT_SHELL_NO_AUTOSTART: '',
  };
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
      const hasDevice = value.hasSlot && value.text.includes(deviceId);
      const hasOperation = expectedOperationId === null || value.text.includes(expectedOperationId);
      return hasDevice && hasOperation ? value : null;
    }, 'existing device summary showing the simulated device and operation id', 30_000).catch(async () => readSummary());
    result.hasDeviceSummary = summary.hasSlot === true;
    result.summaryText = String(summary.text ?? '').slice(0, 2000);
    result.showsSimulatedDevice = result.summaryText.includes(deviceId);
    result.operationIdVisible = expectedOperationId === null ? null : result.summaryText.includes(expectedOperationId);
    result.showsDebugFeedback = /action=debug\.run/.test(result.summaryText);
    if (expectedOperationId !== null && result.operationIdVisible !== true) {
      throw new Error(`window summary did not show operation id ${expectedOperationId}`);
    }
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(OUT, 'window-device-summary.png'), Buffer.from(shot.data, 'base64'));
    result.screenshot = 'window-device-summary.png';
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

async function runDisabledScenario(home, evidence) {
  say('[D1] starting isolated host (default off)');
  const host = await startHost(home, { enabled: false });
  const call = (body) => rpc(host.discovery, body);
  const steps = [];
  const record = async (name, promise) => {
    const result = await promise;
    steps.push({ name, status: result.status, body: result.body });
    say(`[D1-off] ${name} → ${result.status} ${result.body?.ok === true ? 'ok' : result.body?.error?.code ?? ''}`);
    return result;
  };
  try {
    const stats = await record('stats', call({ action: 'sim.debug', params: { command: 'stats', projectKey: 'debug-d1' } }));
    evidence.disabledStats = stats.body?.value ?? null;
    if (stats.body?.value?.enabled !== false || stats.body?.value?.sessions !== 0) {
      throw new Error(`default-off stats not zero: ${JSON.stringify(stats.body?.value)}`);
    }
    const probe = await record('probe', call({ action: 'sim.debug', params: { command: 'probe', projectKey: 'debug-d1' } }));
    evidence.disabledProbe = { ok: probe.body?.ok, code: probe.body?.error?.code ?? null, reason: probe.body?.error?.details?.reason ?? null };
    if (probe.body?.error?.code !== 'device/unsupported') throw new Error('default-off probe was not rejected');
    const devices = await record('devices.list', call({ action: 'devices.list', params: {} }));
    evidence.disabledDevices = devices.body?.value?.devices?.map((device) => device.deviceId) ?? [];
    if (evidence.disabledDevices.length !== 0) throw new Error('default-off host created simulated devices');
    const gate = spawn(process.execPath, [join(ROOT, 'scripts', 'debug-d1', 'dev-mcp-server.mjs')], {
      cwd: ROOT,
      env: makeHostEnv(home, { enabled: false }),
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
    evidence.devMcpDisabledExit = { exit: gateExit, stderr: gateStderr };
    if (gateExit !== 2) throw new Error(`dev MCP was reachable with the gate off: ${JSON.stringify(evidence.devMcpDisabledExit)}`);
    evidence.disabledSteps = steps.map((step) => ({ name: step.name, status: step.status, ok: step.body?.ok ?? null, code: step.body?.error?.code ?? null }));
    evidence.disabledHostLogs = host.logs;
  } finally {
    evidence.disabledHostExit = await stopHost(host);
  }
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const homeEnabled = await mkdtemp(join(tmpdir(), 'skylight-debug-d1-enabled-'));
  const homeDisabled = await mkdtemp(join(tmpdir(), 'skylight-debug-d1-disabled-'));
  for (const home of [homeEnabled, homeDisabled]) {
    await mkdir(join(home, 'tmp'), { recursive: true });
    await mkdir(join(home, 'appdata'), { recursive: true });
    await mkdir(join(home, 'localappdata'), { recursive: true });
    await mkdir(join(home, 'ud'), { recursive: true });
  }
  const evidence = {
    schema: 'skylight-debug-d1-e2e/1',
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    workspace: ROOT,
    simulatedPass: false,
    realDeviceVerified: false,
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
    await runEnabledScenario(homeEnabled, evidence);
    await runDisabledScenario(homeDisabled, evidence);
    evidence.simulatedPass = true;
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    say(`[D1] FAILED: ${evidence.error}`);
  } finally {
    evidence.log = logLines.join('\n');
    await writeFile(join(OUT, 'd1-e2e.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    await writeFile(join(OUT, 'd1-e2e.log'), `${logLines.join('\n')}\n`);
    await rm(homeEnabled, { recursive: true, force: true });
    await rm(homeDisabled, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ ok: evidence.simulatedPass, evidence: join(OUT, 'd1-e2e.json') }));
  process.exitCode = evidence.simulatedPass ? 0 : 1;
}

await main();
