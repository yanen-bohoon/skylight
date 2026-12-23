#!/usr/bin/env node
/**
 * B6 两轮 E2E 调度（Windows Node）：
 * - 隔离 Host：`b6-fixture-host.mjs`（真实 createMainHost + 真实 /rpc//mcp，假 OpenOCD/串口传输）；
 * - Rune 正式入口：`rune-skylight-prototype.exe`，只设 `SKYLIGHT_HOME`，不设 SKYLIGHT_SOURCE/--scene/--instance；
 * - 四场景：Agent 未发起 / 全程无人点击 / 对话停止 / 结束后查看；
 * - round2 额外：跨最近 16 条窗口（旧现场滑出后仍展开、到期下一拍撤回）、双窗隔离、历史/归档、失效引用。
 *
 * 输入驱动说明：窗口内的点击由 Rune `--window-script` 按控件 key 驱动（测试工具，不是应用开关）；
 * 所有 Agent 调试动作都经真实 `/mcp` JSON-RPC 发出，和 Rune 窗口共享同一个 Host 运行时。
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROTOTYPE = resolve(SCRIPT_DIR, '..');
const ROOT = resolve(PROTOTYPE, '..', '..');
const FIXTURE_HOST = join(SCRIPT_DIR, 'b6-fixture-host.mjs');
const SHOT_PS = join(SCRIPT_DIR, 'b6-shot.ps1');
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const RUNE_EXE = 'D:\\rune-target\\debug\\rune-skylight-prototype.exe';
const PROJECT = 'rune-b6';
const MAC = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'D4:11:22:33:44:55';
const DEVICE_A = `esp32s3:${MAC}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const SSH_SESSION = 'ssh-fixture-1';
const GRANT_A = 'g-b6-a';
const GRANT_B = 'g-b6-b';
const SESSION_A = 'serial-log-1';
const SESSION_B = 'serial-log-2';

const args = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const round = Number(argOf('--round', '1'));
const outRoot = argOf('--out', join(PROTOTYPE, 'evidence', 'b6'));
const keepHome = args.includes('--keep-home');
const runeExe = argOf('--exe', RUNE_EXE);
if (round !== 1 && round !== 2) {
  process.stderr.write('用法：node b6-e2e.mjs --round 1|2 [--out DIR] [--keep-home]\n');
  process.exit(2);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const now = () => Date.now();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const roundDir = join(outRoot, `round${round}`);
mkdirSync(roundDir, { recursive: true });
const home = `D:\\rune-b6\\run-r${round}-${stamp}`;
for (const name of ['tmp', 'appdata', 'localappdata', 'skylight']) mkdirSync(join(home, name), { recursive: true });

const checks = [];
function check(name, condition, details = null) {
  checks.push({ name, ok: condition === true, details: condition === true ? null : details });
  if (condition !== true) process.stderr.write(`[b6-e2e] CHECK FAILED: ${name}${details === null ? '' : ` ${JSON.stringify(details).slice(0, 600)}`}\n`);
  return condition === true;
}
function requireCheck(name, condition, details = null) {
  if (!check(name, condition, details)) throw new Error(`check failed: ${name}`);
}

function runeEnv() {
  const env = {
    ...process.env,
    SKYLIGHT_HOME: home,
    // 管道名按 Node os.homedir()（Windows: USERPROFILE）取哈希；夹具 Host 的 USERPROFILE
    // 在隔离 home 下，Rune 必须用同一个值，否则会误判 Host 未启动并报 host/already-running。
    USERPROFILE: home,
    HOME: home,
  };
  for (const key of ['SKYLIGHT_SOURCE', 'SKYLIGHT_INSTANCE', 'SKYLIGHT_DISCOVERY', 'SKYLIGHT_DEBUG_SIM', 'SKYLIGHT_PERF_FEED']) delete env[key];
  return env;
}
function hostEnv() {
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
    SKYLIGHT_OPENOCD_PATH: process.execPath,
    SKYLIGHT_OPENOCD_SCRIPTS: ROOT,
    B6_PROJECT: PROJECT,
    B6_MAC: MAC,
    B6_MAC_B: MAC_B,
  };
  for (const key of ['SKYLIGHT_SOURCE', 'SKYLIGHT_INSTANCE', 'SKYLIGHT_DISCOVERY', 'SKYLIGHT_DEBUG_SIM', 'SKYLIGHT_DEBUG_GRANTS', 'SKYLIGHT_OPENOCD_PREFIX_ARGS']) delete env[key];
  return env;
}

function spawnLogged(command, commandArgs, options, outFile, errFile) {
  const out = openSync(outFile, 'a');
  const err = openSync(errFile, 'a');
  const child = spawn(command, commandArgs, { ...options, stdio: ['ignore', out, err] });
  closeSync(out);
  closeSync(err);
  return child;
}

async function waitForFixture(timeoutMs = 30000) {
  const infoPath = join(home, 'b6-fixture.json');
  const started = now();
  while (now() - started < timeoutMs) {
    try {
      const info = JSON.parse(readFileSync(infoPath, 'utf8'));
      if (typeof info.url === 'string' && typeof info.controlUrl === 'string') {
        const response = await fetch(`${info.controlUrl}/stats`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return info;
      }
    } catch { /* not ready */ }
    await sleep(100);
  }
  throw new Error(`fixture host not ready; home=${home}`);
}

async function control(info, path, body = null) {
  const response = await fetch(`${info.controlUrl}${path}`, {
    method: body === null ? 'GET' : 'POST',
    headers: body === null ? undefined : { 'content-type': 'application/json' },
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`control ${path} HTTP ${response.status}`);
  return response.json();
}

async function rpc(info, action, params = {}) {
  const response = await fetch(`${info.url}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-skylight-token': info.token },
    body: JSON.stringify({ action, params, client: { kind: 'shell', pid: process.pid } }),
    signal: AbortSignal.timeout(20000),
  });
  return response.json();
}

class McpDriver {
  constructor(info) {
    this.info = info;
    this.token = null;
    this.logPath = join(roundDir, 'mcp.log');
  }
  async register() {
    const response = await fetch(`${this.info.url}/client/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-skylight-token': this.info.token },
      body: JSON.stringify({ kind: 'mcp', project: PROJECT, pid: process.pid }),
      signal: AbortSignal.timeout(10000),
    });
    const body = await response.json();
    if (typeof body?.token !== 'string') throw new Error(`MCP register failed: ${JSON.stringify(body)}`);
    this.token = body.token;
    return this.token;
  }
  async call(tool, toolArgs, { operationId = null, timeoutMs = 30000 } = {}) {
    const headers = { 'content-type': 'application/json', 'x-skylight-token': this.token };
    if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
    const response = await fetch(`${this.info.url}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: toolArgs } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const envelope = await response.json();
    const text = envelope?.result?.content?.[0]?.text;
    const parsed = typeof text === 'string' ? JSON.parse(text) : envelope;
    let result;
    if (parsed?.ok === true) {
      const { ok, ...value } = parsed;
      result = { ok: true, value };
    } else {
      result = parsed;
    }
    writeFileSync(this.logPath, `${JSON.stringify({
      at: now(), tool, args: toolArgs, operationId, ok: result?.ok === true,
      error: result?.ok === false ? result.error : null,
      result: result?.ok === true ? result.value : null,
    })}\n`, { flag: 'a' });
    return result;
  }
}

const debugCall = (driver, tool, toolArgs, options) => driver.call(tool, toolArgs, options);
const controlArgs = (base) => ({ project: PROJECT, ...base });

function readActions() {
  const path = join(home, 'actions.log');
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter((row) => row !== null);
  } catch { return []; }
}
const shellActions = (rows) => rows.filter((row) => row.entry === 'shell');
const debugActions = (rows) => rows.filter((row) => row.entry === 'debug');
const actionNames = (rows) => [...new Set(rows.map((row) => row.action))].sort();
const hardwareAction = (action) => typeof action === 'string'
  && (action.startsWith('debug.')
    || action.startsWith('serial.')
    || action === 'ssh.open' || action === 'ssh.write' || action === 'ssh.exec'
    || action === 'ssh.snapshot' || action === 'ssh.read' || action === 'ssh.wait'
    || action === 'ssh.interrupt' || action === 'ssh.resize');

function shot(processId, label) {
  const path = join(roundDir, `${label}.png`);
  const result = spawnSync(POWERSHELL, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SHOT_PS,
    '-ProcessId', String(processId), '-Out', path,
  ], { encoding: 'utf8', timeout: 60000 });
  if (result.status !== 0 || !String(result.stdout ?? '').includes('B6_SHOT')) {
    throw new Error(`screenshot ${label} failed: ${result.stdout}\n${result.stderr}`);
  }
  appendFileSync(join(roundDir, 'screenshots.log'), `${label} ${String(result.stdout).trim().replace(/\r?\n/g, ' | ')}\n`, 'utf8');
  return path;
}
function closeWindow(processId) {
  try {
    spawnSync(POWERSHELL, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SHOT_PS,
      '-ProcessId', String(processId), '-Close',
    ], { encoding: 'utf8', timeout: 30000 });
  } catch { /* best effort */ }
}

const startedAt = now();
let fixture = null;
let fixtureInfo = null;
let rune = null;
let runeScript = null;
const evidence = { round, startedAt, home, checks, screenshots: {}, actions: {}, mcp: {}, host: {}, rune: {} };

function writeWindowScript(name, actions) {
  const path = join(roundDir, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(actions, null, 2)}\n`, 'utf8');
  return path;
}

function launchRune(scriptPath) {
  const out = join(roundDir, 'rune-out.log');
  const err = join(roundDir, 'rune-err.log');
  const child = spawnLogged(runeExe, ['--window-script', scriptPath], { cwd: ROOT, env: runeEnv() }, out, err);
  evidence.rune.pid = child.pid;
  evidence.rune.script = scriptPath;
  return child;
}

async function finishRune() {
  if (rune !== null) {
    closeWindow(rune.pid);
    const exited = await Promise.race([
      new Promise((done) => rune.once('exit', () => done(true))),
      sleep(15000).then(() => false),
    ]);
    evidence.rune.exited = exited;
    if (!exited) { try { rune.kill(); } catch { /* best effort */ } }
  }
}

async function stopFixture() {
  if (fixtureInfo !== null) {
    try { await control(fixtureInfo, '/shutdown', {}); } catch { /* best effort */ }
  }
  if (fixture !== null) {
    const exited = await Promise.race([
      new Promise((done) => fixture.once('exit', () => done(true))),
      sleep(8000).then(() => false),
    ]);
    if (!exited) { try { fixture.kill(); } catch { /* best effort */ } }
  }
}

function finishEvidence() {
  const actions = readActions();
  evidence.actions.total = actions.length;
  evidence.actions.byEntry = actions.reduce((acc, row) => {
    acc[row.entry] = (acc[row.entry] ?? 0) + 1;
    return acc;
  }, {});
  evidence.actions.names = actionNames(actions);
  evidence.actions.shellDebug = shellActions(actions).filter((row) => String(row.action).startsWith('debug.'));
  evidence.actions.shellHardware = shellActions(actions).filter((row) => hardwareAction(row.action));
  writeFileSync(join(roundDir, 'actions.log'), actions.map((row) => JSON.stringify(row)).join('\n') + (actions.length ? '\n' : ''), 'utf8');
  writeFileSync(join(roundDir, 'summary.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  try { writeFileSync(join(roundDir, 'fixture.json'), readFileSync(join(home, 'b6-fixture.json'))); } catch { /* fixture file */ }
  try { writeFileSync(join(roundDir, 'stats.json'), readFileSync(join(home, 'b6-stats.json'))); } catch { /* stats */ }
}

try {
  for (const name of ['rune-out.log', 'rune-err.log', 'mcp.log']) {
    try { writeFileSync(join(roundDir, name), ''); } catch { /* new file */ }
  }
  fixture = spawnLogged(process.execPath, [FIXTURE_HOST], { cwd: ROOT, env: hostEnv() }, join(roundDir, 'host-out.log'), join(roundDir, 'host-err.log'));
  evidence.fixturePid = fixture.pid;
  fixtureInfo = await waitForFixture();
  evidence.fixture = fixtureInfo;
  // 活动会话固定为 A；Rune 的 tab 顺序仍包含 A/B/SSH。
  const activated = await rpc(fixtureInfo, 'sessions.activate', { sessionId: SESSION_A });
  check('sessions.activate A ok', activated.ok === true, activated);

  if (round === 1) {
    const actions = [
      { t: 16.0, type: 'tap', key: `b6-chip-${SESSION_A}`, wait_s: 0.6 },
      { t: 16.8, type: 'tap', key: `b6-rec-${SESSION_A}-op-b6-r1-capture-a`, wait_s: 0.6 },
      { t: 26.0, type: 'tap', key: 'tree-history', wait_s: 0.6 },
      { t: 29.0, type: 'tap', key: `history-session-${SESSION_A}`, wait_s: 0.6 },
      { t: 36.0, type: 'tap', key: 'history-close', wait_s: 0.6 },
      { t: 55.0, type: 'tap', key: 'shutdown-quit' },
      { t: 63.0, type: 'tap', key: 'shutdown-p12-exit' },
    ];
    runeScript = writeWindowScript('round1-window', actions);
    rune = launchRune(runeScript);
    const t0 = now();
    const at = async (seconds) => { const wait = t0 + seconds * 1000 - now(); if (wait > 0) await sleep(wait); };

    await at(2.6);
    const idleActions = readActions();
    const idleStats = await control(fixtureInfo, '/stats');
    evidence.scenarios = evidence.scenarios ?? {};
    evidence.scenarios.agentIdle = {
      screenshot: shot(rune.pid, 'agent-idle'),
      debugCalls: debugActions(idleActions).length,
      adapterSpawns: idleStats.adapterSpawns,
      debugSessions: idleStats.stats?.sessions ?? null,
      shellActions: actionNames(shellActions(idleActions)),
    };
    check('agent idle: zero debug MCP calls', evidence.scenarios.agentIdle.debugCalls === 0);
    check('agent idle: zero debug session', (idleStats.stats?.sessions ?? 0) === 0);
    check('agent idle: zero adapter spawns', idleStats.adapterSpawns === 0);
    check('agent idle: window only device polls', shellActions(idleActions).every((row) => row.action === 'devices.list' || row.action === 'devices.state'));

    const mcp = new McpDriver(fixtureInfo);
    await mcp.register();
    evidence.mcp.tokenRegistered = true;
    const open = await debugCall(mcp, 'debug_session', controlArgs({
      action: 'open', deviceRef: DEVICE_A, probeRef: `usb-jtag:${MAC}`, profileRef: 'esp32s3',
      requestId: 'b6-r1-open-a', grantRef: GRANT_A,
    }), { operationId: 'b6-r1-open-a' });
    requireCheck('open A ok', open.ok === true, open);
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const capture = await debugCall(mcp, 'debug_control', controlArgs({
      action: 'capture', sessionId, generation, requestId: 'b6-r1-capture-a', core: 0,
      include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }], grantRef: GRANT_A,
    }), { operationId: 'b6-r1-capture-a' });
    requireCheck('capture A ok', capture.ok === true, capture);
    const snapshotId = capture.value.snapshotId;
    evidence.capture = {
      operationId: capture.value.operationId,
      snapshotId,
      observedAt: capture.value.observedAt,
      before: capture.value.before,
      after: capture.value.after,
      restore: capture.value.restore?.status,
      coreState: capture.value.coreState,
      registerPc: capture.value.snapshot?.registers?.pc ?? null,
    };
    const hostStateAfterCapture = await rpc(fixtureInfo, 'devices.state', { deviceId: DEVICE_A });
    evidence.host.afterCapture = {
      feedback: hostStateAfterCapture.value?.recent?.feedback?.text ?? null,
      snapshotState: hostStateAfterCapture.value?.recent?.feedback?.snapshotState ?? null,
      snapshotExpiresAt: hostStateAfterCapture.value?.recent?.feedback?.snapshotExpiresAt ?? null,
      operations: hostStateAfterCapture.value?.recent?.debugOperations?.total ?? null,
    };
    const inspectLive = await debugCall(mcp, 'debug_inspect', controlArgs({
      action: 'read', snapshotId, items: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
    }));
    check('same-source: Host snapshot readable while body available', inspectLive.ok === true, inspectLive);
    evidence.sameSource = {
      hostInspectOk: inspectLive.ok === true,
      hostRegisters: inspectLive.ok === true ? inspectLive.value?.items?.[0]?.values ?? null : null,
      windowScreenshot: null,
      windowRequestsDuringExpand: null,
    };

    await at(7.0);
    evidence.scenarios.noClick = {
      screenshot: shot(rune.pid, 'no-click'),
      shellActionsBeforeTaps: actionNames(shellActions(readActions())),
      debugCalls: debugActions(readActions()).length,
    };
    check('no-click: window made no debug calls', evidence.scenarios.noClick.debugCalls > 0 && shellActions(readActions()).every((row) => !String(row.action).startsWith('debug.')));

    await at(9.6);
    evidence.scenarios.conversationStop = {
      screenshot: shot(rune.pid, 'conversation-stop'),
      mcpCallsAtStop: readActions().filter((row) => row.entry === 'debug').length,
    };
    await sleep(1800);
    const mcpAfterStop = readActions().filter((row) => row.entry === 'debug').length;
    evidence.scenarios.conversationStop.mcpCallsAfterIdle = mcpAfterStop;
    check('conversation stop: no further Agent debug calls', mcpAfterStop === evidence.scenarios.conversationStop.mcpCallsAtStop);

    const close = await debugCall(mcp, 'debug_session', controlArgs({
      action: 'close', sessionId, generation, reason: 'b6-after-end',
    }), { operationId: 'b6-r1-close-a' });
    requireCheck('close A ok', close.ok === true, close);
    await at(13.5);
    evidence.scenarios.afterEndBeforeExpand = {
      screenshot: shot(rune.pid, 'after-end-before-expand'),
      debugCalls: debugActions(readActions()).length,
    };

    await at(18.4);
    evidence.scenarios.afterEndExpanded = {
      screenshot: shot(rune.pid, 'after-end-expanded'),
      windowRequests: shellActions(readActions()).filter((row) => row.at >= t0 + 15800 && row.at <= t0 + 18400).map((row) => row.action),
    };
    const expandRows = shellActions(readActions()).filter((row) => row.at >= t0 + 15800 && row.at <= t0 + 18400);
    evidence.sameSource.windowRequestsDuringExpand = expandRows.map((row) => row.action);
    evidence.sameSource.windowScreenshot = evidence.scenarios.afterEndExpanded.screenshot;
    check('same-source: expand caused no Host hardware/debug request', expandRows.every((row) => row.action === 'devices.list' || row.action === 'devices.state'));

    await at(30.5);
    evidence.scenarios.historyLog = {
      screenshot: shot(rune.pid, 'history-log'),
      windowActions: actionNames(shellActions(readActions()).filter((row) => row.at >= t0 + 25500 && row.at <= t0 + 30500)),
    };
    await at(33.5);
    evidence.scenarios.historyArchive = {
      screenshot: shot(rune.pid, 'history-archive'),
      windowActions: actionNames(shellActions(readActions()).filter((row) => row.at >= t0 + 25500 && row.at <= t0 + 33500)),
      rpcActions: actionNames(readActions().filter((row) => row.entry === 'rpc' && row.at >= t0 + 25500 && row.at <= t0 + 33500)),
    };
    const historyRows = readActions().filter((row) => row.at >= t0 + 25500 && row.at <= t0 + 34500);
    evidence.scenarios.historyArchive.viewerActions = actionNames(historyRows.filter((row) => row.entry === 'rpc' || row.entry === 'shell'));
    evidence.scenarios.historyArchive.hardwareActions = historyRows.filter((row) => hardwareAction(row.action)).map((row) => row.action);
    check('history: log viewer opened', evidence.scenarios.historyArchive.viewerActions.includes('logs.sessions')
      && evidence.scenarios.historyArchive.viewerActions.includes('logs.read'));
    check('history: zero hardware requests', evidence.scenarios.historyArchive.hardwareActions.length === 0);
    check('history: no shell debug.*', shellActions(historyRows).every((row) => !String(row.action).startsWith('debug.')));

    await at(36.2);
    evidence.scenarios.conversationStopFinal = { screenshot: shot(rune.pid, 'conversation-stop-final') };
    await at(37.0);
    await sleep(11000);
  } else {
    const actions = [
      { t: 5.0, type: 'tap', key: `b6-chip-${SESSION_A}`, wait_s: 0.6 },
      { t: 9.0, type: 'tap', key: `b6-rec-${SESSION_A}-op-b6-r2-capture-a`, wait_s: 0.6 },
      { t: 16.0, type: 'tap', key: 'layout-toggle', wait_s: 0.5 },
      { t: 33.0, type: 'tap', key: `tab-${SESSION_B}`, wait_s: 0.5 },
      { t: 34.0, type: 'tap', key: `b6-chip-${SESSION_B}`, wait_s: 0.5 },
      { t: 38.0, type: 'tap', key: `b6-rec-${SESSION_B}-op-b6-r2-capture-b`, wait_s: 0.5 },
      { t: 76.0, type: 'tap', key: 'tree-history', wait_s: 0.6 },
      { t: 79.0, type: 'tap', key: `history-session-${SESSION_B}`, wait_s: 0.6 },
      { t: 105.0, type: 'tap', key: 'shutdown-quit' },
      { t: 113.0, type: 'tap', key: 'shutdown-p12-exit' },
    ];
    runeScript = writeWindowScript('round2-window', actions);
    rune = launchRune(runeScript);
    const t0 = now();
    const at = async (seconds) => { const wait = t0 + seconds * 1000 - now(); if (wait > 0) await sleep(wait); };

    await at(2.6);
    const idleStats = await control(fixtureInfo, '/stats');
    evidence.scenarios = evidence.scenarios ?? {};
    evidence.scenarios.agentIdle = {
      screenshot: shot(rune.pid, 'agent-idle'),
      debugCalls: debugActions(readActions()).length,
      adapterSpawns: idleStats.adapterSpawns,
      debugSessions: idleStats.stats?.sessions ?? null,
    };
    check('agent idle round2: zero debug calls/session/adapter', evidence.scenarios.agentIdle.debugCalls === 0
      && (idleStats.stats?.sessions ?? 0) === 0 && idleStats.adapterSpawns === 0);

    // 让 capture 在真实时间 +60s 到期（Host 与窗口读的是同一份 expiresAt），
    // 给跨 16 条、双窗与历史/归档截图留出确定窗口。
    await control(fixtureInfo, '/clock', { offsetMs: -(10 * 60 * 1000 - 60_000) });
    const mcp = new McpDriver(fixtureInfo);
    await mcp.register();
    const openA = await debugCall(mcp, 'debug_session', controlArgs({
      action: 'open', deviceRef: DEVICE_A, probeRef: `usb-jtag:${MAC}`, profileRef: 'esp32s3',
      requestId: 'b6-r2-open-a', grantRef: GRANT_A,
    }), { operationId: 'b6-r2-open-a' });
    requireCheck('round2 open A ok', openA.ok === true, openA);
    const sessionA = openA.value.session.sessionId;
    const generationA = openA.value.session.generation;
    const captureA = await debugCall(mcp, 'debug_control', controlArgs({
      action: 'capture', sessionId: sessionA, generation: generationA, requestId: 'b6-r2-capture-a', core: 0,
      include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }], grantRef: GRANT_A,
    }), { operationId: 'b6-r2-capture-a' });
    requireCheck('round2 capture A ok', captureA.ok === true, captureA);
    const captureAId = captureA.value.operationId;
    const snapshotA = captureA.value.snapshotId;
    evidence.cross16 = {
      captureOperationId: captureAId,
      snapshotId: snapshotA,
      captureObservedAt: captureA.value.observedAt,
      captureExpiresAt: (await rpc(fixtureInfo, 'devices.state', { deviceId: DEVICE_A })).value?.recent?.feedback?.snapshotExpiresAt ?? null,
      operations: [],
    };

    // 窗口脚本先按记录 key 展开 capture A；随后灌 16 个非 capture 操作把它挤出 Host 窗口，
    // 窗口侧按记录标识固定展开，不随 Host 最近列表滑出而丢失。
    await at(15.0);
    for (let index = 0; index < 8; index += 1) {
      const halt = await debugCall(mcp, 'debug_control', controlArgs({
        action: 'halt', sessionId: sessionA, generation: generationA,
        requestId: `b6-r2-halt-${index}`, grantRef: GRANT_A,
      }));
      check(`round2 halt ${index} ok`, halt.ok === true, halt);
      const resume = await debugCall(mcp, 'debug_control', controlArgs({
        action: 'resume', sessionId: sessionA, generation: generationA,
        requestId: `b6-r2-resume-${index}`, grantRef: GRANT_A,
      }));
      check(`round2 resume ${index} ok`, resume.ok === true, resume);
    }
    await at(20.0);
    const closeA = await debugCall(mcp, 'debug_session', controlArgs({
      action: 'close', sessionId: sessionA, generation: generationA, reason: 'b6-cross16',
    }), { operationId: 'b6-r2-close-a' });
    requireCheck('round2 close A ok', closeA.ok === true, closeA);
    const stateA = await rpc(fixtureInfo, 'devices.state', { deviceId: DEVICE_A });
    const operationsA = stateA.value?.recent?.debugOperations?.operations ?? [];
    evidence.cross16.operationsTotal = stateA.value?.recent?.debugOperations?.total ?? null;
    evidence.cross16.operationsReturned = stateA.value?.recent?.debugOperations?.returned ?? operationsA.length;
    evidence.cross16.operationsTruncated = stateA.value?.recent?.debugOperations?.truncated ?? null;
    evidence.cross16.captureStillListed = operationsA.some((row) => row.operationId === captureAId);
    check('cross16: capture slid out of Host 16-op window', evidence.cross16.captureStillListed === false, evidence.cross16);
    check('cross16: Host reports truncated window', evidence.cross16.operationsTruncated === true, evidence.cross16);
    const inspectBefore = await debugCall(mcp, 'debug_inspect', controlArgs({
      action: 'read', snapshotId: snapshotA, items: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
    }));
    evidence.cross16.inspectBeforeExpiryOk = inspectBefore.ok === true;
    check('cross16: snapshot still readable before expiry', inspectBefore.ok === true, inspectBefore);

    // A 关闭后才开 B（Host maxSessions=1）；B 条/记录在窗口脚本点击前已轮询到位。
    await at(21.0);
    const openB = await debugCall(mcp, 'debug_session', controlArgs({
      action: 'open', deviceRef: DEVICE_B, probeRef: `usb-jtag:${MAC_B}`, profileRef: 'esp32s3',
      requestId: 'b6-r2-open-b', grantRef: GRANT_B,
    }), { operationId: 'b6-r2-open-b' });
    requireCheck('round2 open B ok', openB.ok === true, openB);
    const sessionB = openB.value.session.sessionId;
    const generationB = openB.value.session.generation;

    await at(30.0);
    const captureB = await debugCall(mcp, 'debug_control', controlArgs({
      action: 'capture', sessionId: sessionB, generation: generationB, requestId: 'b6-r2-capture-b', core: 0,
      include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }], grantRef: GRANT_B,
    }), { operationId: 'b6-r2-capture-b' });
    requireCheck('round2 capture B ok', captureB.ok === true, captureB);
    const closeB = await debugCall(mcp, 'debug_session', controlArgs({
      action: 'close', sessionId: sessionB, generation: generationB, reason: 'b6-dual-pane',
    }), { operationId: 'b6-r2-close-b' });
    requireCheck('round2 close B ok', closeB.ok === true, closeB);

    await at(42.0);
    evidence.scenarios.dualPane = {
      screenshot: shot(rune.pid, 'dual-pane'),
      windowDebugCalls: debugActions(readActions()).length,
      windowActions: actionNames(shellActions(readActions())),
    };
    check('dual-pane: window still zero debug calls', shellActions(readActions()).every((row) => !String(row.action).startsWith('debug.')));

    // 到期：窗口与 Host 同时越过同一个 expiresAt（窗口按本地时间比较 Host 的 expiresAt）。
    await at(67.0);
    await control(fixtureInfo, '/clock', { offsetMs: 0 });
    await at(70.0);
    evidence.scenarios.cross16Expired = {
      screenshot: shot(rune.pid, 'cross16-expired'),
      windowDebugCalls: debugActions(readActions()).length,
    };
    const inspectAfter = await debugCall(mcp, 'debug_inspect', controlArgs({
      action: 'read', snapshotId: snapshotA, items: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
    }));
    evidence.cross16.inspectAfterExpiry = inspectAfter;
    check('cross16: Host snapshot body expired after deadline', inspectAfter.ok === false,
      inspectAfter);
    check('cross16: expired window still zero debug calls', shellActions(readActions()).every((row) => !String(row.action).startsWith('debug.')));
    const stateAfter = await rpc(fixtureInfo, 'devices.state', { deviceId: DEVICE_A });
    evidence.cross16.references = {
      feedbackExpired: stateAfter.value?.recent?.feedback?.expired ?? null,
      snapshotState: stateAfter.value?.recent?.feedback?.snapshotState ?? null,
    };

    await at(78.0);
    evidence.scenarios.historyLog = {
      screenshot: shot(rune.pid, 'history-log'),
      windowActions: actionNames(shellActions(readActions()).filter((row) => row.at >= t0 + 75000)),
    };
    await at(83.0);
    evidence.scenarios.historyArchive = {
      screenshot: shot(rune.pid, 'history-archive'),
      windowActions: actionNames(shellActions(readActions()).filter((row) => row.at >= t0 + 75000)),
    };
    const historyRows = readActions().filter((row) => row.at >= t0 + 75000);
    const windowHistoryRows = historyRows.filter((row) => row.entry !== 'debug');
    evidence.scenarios.historyArchive.viewerActions = actionNames(historyRows.filter((row) => row.entry === 'rpc' || row.entry === 'shell'));
    evidence.scenarios.historyArchive.hardwareActions = windowHistoryRows.filter((row) => hardwareAction(row.action)).map((row) => row.action);
    check('round2 history: log viewer opened', evidence.scenarios.historyArchive.viewerActions.includes('logs.sessions')
      && evidence.scenarios.historyArchive.viewerActions.includes('logs.read'));
    check('round2 history: zero hardware requests', evidence.scenarios.historyArchive.hardwareActions.length === 0);
    await sleep(2500);
    await sleep(12000);
  }

  // 全局守卫（所有轮次）：窗口侧从未发生 debug.*，也从未打开串口/SSH/硬件动作。
  const allActions = readActions();
  const allShell = shellActions(allActions);
  evidence.zeroDebugAudit = {
    shellActions: actionNames(allShell),
    shellDebugCalls: allShell.filter((row) => String(row.action).startsWith('debug.')),
    hardwareShellCalls: allShell.filter((row) => hardwareAction(row.action)),
    debugEntryCalls: debugActions(allActions).length,
    adapterSpawns: (await control(fixtureInfo, '/stats')).adapterSpawns,
  };
  check('guard: window zero debug.* shell calls', evidence.zeroDebugAudit.shellDebugCalls.length === 0, evidence.zeroDebugAudit.shellDebugCalls);
  check('guard: window zero hardware shell calls', evidence.zeroDebugAudit.hardwareShellCalls.length === 0, evidence.zeroDebugAudit.hardwareShellCalls);
  const failed = checks.filter((row) => !row.ok);
  evidence.ok = failed.length === 0;
  evidence.finishedAt = now();
  evidence.durationMs = evidence.finishedAt - startedAt;
  finishEvidence();
  await finishRune();
  await stopFixture();
  evidence.rune.scriptDone = (() => {
    try {
      const out = readFileSync(join(roundDir, 'rune-out.log'), 'utf8');
      return out.includes('rune-script-done') && !out.includes('rune-script-error');
    } catch { return false; }
  })();
  check('window script driven all taps', evidence.rune.scriptDone === true);
  evidence.rune.out = (() => { try { return readFileSync(join(roundDir, 'rune-out.log'), 'utf8').slice(-8000); } catch { return ''; } })();
  evidence.rune.err = (() => { try { return readFileSync(join(roundDir, 'rune-err.log'), 'utf8').slice(-8000); } catch { return ''; } })();
  check('Rune logs no fatal error', !/panicked|thread 'main' panicked|ERROR/i.test(evidence.rune.out + evidence.rune.err));
  const failedAfter = checks.filter((row) => !row.ok);
  evidence.ok = failedAfter.length === 0;
  evidence.finishedAt = now();
  evidence.durationMs = evidence.finishedAt - startedAt;
  finishEvidence();
  if (keepHome || !evidence.ok) {
    evidence.homeKept = home;
    writeFileSync(join(roundDir, 'summary.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  } else {
    try { rmSync(home, { recursive: true, force: true }); } catch { /* temp home */ }
  }
  process.stdout.write(`B6_E2E round=${round} ok=${evidence.ok} checks=${checks.length} failed=${failedAfter.length} dir=${roundDir}\n`);
  process.exit(evidence.ok ? 0 : 1);
} catch (error) {
  evidence.fatal = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  evidence.ok = false;
  evidence.finishedAt = now();
  finishEvidence();
  await finishRune();
  await stopFixture();
  process.stderr.write(`B6_E2E round=${round} fatal: ${evidence.fatal}\n`);
  process.exit(1);
}
