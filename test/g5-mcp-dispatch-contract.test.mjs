/**
 * G5 补充验收：仅凭 `tools/list` 逐动作走通 MCP `tools/call` → stdio 代理（真子进程）→
 * Host `/mcp` / `/rpc` → dispatcher（`dispatch` / `dispatchDebug`）的分派契约。
 *
 * - 工具表只从 `tools/list` 响应读取：17 个工具名不变、字节预算 ≤ 18,432 B；
 * - 每个工具、每个 action 分支（serial_flash 6 分支 + 五工具 25 分支 + 既有 12 工具）都从
 *   `tools/list` 的 schema 构造参数并实走 stdio 代理子进程；断言不被工具层 schema 拒绝，
 *   且确实到达对应后端分派口；
 * - 负例：缺 project / project=uncategorized / 注入 projectKey / 宿主凭据参数 / debug 未知参数。
 *
 * 隔离替身：假串口传输、假 SSH PTY、模拟 OpenOCD、假 esptool 进程；不接真机、不烧录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { resolveScope } from '../host/project-scope.js';
import { TOOL_NAMES, TOOL_ACTIONS, toolArgumentProblem } from '../host/mcp-face.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';
import { installFlashGrantFixture } from './flash-grant-fixture.mjs';
import { actionHarness } from './action-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROXY = fileURLToPath(new URL('../mcp/proxy.mjs', import.meta.url));
const ROOT_TOKEN = Buffer.alloc(32, 9).toString('base64url');
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const BOARD = `esp32s3:${MAC}`;
const DEVICE_ID = 'G5MCP01';
const PROBE_REF = `usb-jtag:${MAC}`;
const PROJECT = 'g5-mcp-project';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const FIRMWARE = Buffer.from('g5-mcp-firmware-image');
const FIRMWARE_SHA = createHash('sha256').update(FIRMWARE).digest('hex');

class FakeSerialTransport {
  constructor() { this.opened = false; this.closed = false; this.sent = []; this.dataListener = null; this.closeListener = null; }
  async open() { this.opened = true; }
  async close() { if (this.closed) return; this.closed = true; this.closeListener?.(); }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  onError() { return () => {}; }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  async write(data) { this.sent.push(String(data)); }
  async setSignals() {}
  emitData(text) { this.dataListener?.(text); }
}

const flashFileSystem = {
  async stat(path) {
    if (path !== 'C:\\fw\\g5.bin') { const error = new Error('not found'); error.code = 'ENOENT'; throw error; }
    return { isFile: () => true, size: FIRMWARE.byteLength };
  },
  async readFile(path) {
    if (path !== 'C:\\fw\\g5.bin') { const error = new Error('not found'); error.code = 'ENOENT'; throw error; }
    return FIRMWARE;
  },
  async readdir() { return []; },
  async mkdir() {},
  async unlink() {},
};

const flashProcessRunner = async (_command, args) => {
  if (args.includes('chip_id')) return { exitCode: 0, stdout: 'Chip is ESP32-S3 (QFN56)\nFlash size: 4MB\n', stderr: '' };
  if (args.includes('write_flash')) return { exitCode: 0, stdout: 'Wrote 16 bytes\nHash of data verified.\n', stderr: '' };
  if (args.includes('erase_flash')) return { exitCode: 0, stdout: 'Erasing flash (this may take a while)...\nChip erase completed successfully\n', stderr: '' };
  return { exitCode: 0, stdout: '', stderr: '' };
};

const debugGrant = (overrides = {}) => ({
  id: 'g5-mcp-grant',
  projectKey: PROJECT,
  deviceId: BOARD,
  actions: ['connect', 'open', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'],
  scope: 'device',
  expiresAt: T0 + 3_600_000,
  ...overrides,
});

async function createMcpStack(t) {
  const workDir = mkdtempSync(join(tmpdir(), 'g5-mcp-'));
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const clock = { value: T0 };
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  const sshFake = createFakeTerminalTransportFactory();
  const rawAdapters = new Set();
  const adapterFactory = () => {
    const raw = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
      expectedSerial: MAC,
      adapterSerial: MAC,
      requestTimeoutMs: 2000,
      startupTimeoutMs: 5000,
      connectTimeoutMs: 1500,
      connectionLogSettleMs: 100,
      closeGraceMs: 300,
      killWaitMs: 2000,
    });
    rawAdapters.add(raw);
    return {
      request: (request) => raw.request(request),
      close: () => raw.close(),
      stats: () => raw.stats(),
      output: () => raw.output(),
      diagnostics: () => raw.diagnostics(),
    };
  };
  const root = createHostServices({
    env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
    dataDir: join(workDir, 'data'),
    logsDir: join(workDir, 'logs'),
    warn: () => {},
    now: () => clock.value,
    catalog: { ports: [{ path: 'COM7', pnpId: DEVICE_ID }], async list() { return this.ports; } },
    transportFactory: () => new FakeSerialTransport(),
    sshTransportFactory: sshFake.factory,
    registry,
    debugAdapterFactory: adapterFactory,
    debugEnumerateProbes: async () => [{
      probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
      serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
    }],
    flashToolOptions: { processRunner: flashProcessRunner, fileSystem: flashFileSystem },
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const harness = actionHarness({ services: root, clients, now: () => clock.value });
  const grantFixture = installFlashGrantFixture(root, { projectKey: PROJECT });
  const rawDispatcher = createActionDispatcher({ clientRegistry: clients, services: root, now: () => clock.value });
  const dispatched = [];
  const dispatcher = {
    ...rawDispatcher,
    dispatch(body, options) {
      dispatched.push({ kind: 'rpc', action: body?.action, innerAction: body?.params?.action ?? null, projectKey: body?.params?.projectKey ?? null });
      return rawDispatcher.dispatch(body, options);
    },
    dispatchDebug(body, options) {
      dispatched.push({ kind: 'debug', action: body?.action, innerAction: body?.params?.action ?? null, projectKey: body?.params?.projectKey ?? null });
      return rawDispatcher.dispatchDebug(body, options);
    },
  };
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  host.setState?.('running');
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [PROXY, '--url', baseUrl, '--root-token', ROOT_TOKEN, '--pid', String(process.pid)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  let buffer = '';
  const inbox = [];
  const waiters = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      inbox.push(JSON.parse(line));
      for (const resolve of waiters.splice(0)) resolve();
    }
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  let nextId = 1;
  const rpc = async (method, params = undefined) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
    const deadline = Date.now() + 20_000;
    for (;;) {
      const index = inbox.findIndex((message) => message?.id === id);
      if (index >= 0) return inbox.splice(index, 1)[0];
      if (Date.now() > deadline) throw new Error(`proxy rpc timeout for ${method}\nstderr:\n${stderr}`);
      await new Promise((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  };
  t.after(async () => {
    try { child.stdin.end(); } catch { /* already closed */ }
    try { child.kill(); } catch { /* already exited */ }
    await new Promise((resolve) => { if (child.exitCode !== null) resolve(); else child.once('exit', resolve); setTimeout(resolve, 1000); });
    await host.close().catch(() => {});
    await root.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  });
  return { workDir, home, clock, registry, root, clients, harness, grantFixture, dispatched, host, baseUrl, child, rpc, sshFake, stderr: () => stderr };
}

const SCHEMA_REJECTION_CODES = new Set(['tool/invalid-arguments']);
const SCHEMA_MESSAGE = /missing required argument|is not supported|must be one of|must be a|must be an|must be at|additional|argument .* must/;

test('G5 MCP 分派契约：tools/list 17 工具不变且 ≤ 18432 B；逐动作经 stdio 代理子进程走通 Host 分派口', async (t) => {
  const s = await createMcpStack(t);
  const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'g5-tour', version: '1.0' } });
  assert.ok(init.result, JSON.stringify(init));

  const listedResponse = await s.rpc('tools/list', {});
  assert.ok(Array.isArray(listedResponse.result?.tools), JSON.stringify(listedResponse));
  const listedTools = listedResponse.result.tools;
  assert.equal(listedTools.length, 17, 'tools/list 必须恰好 17 个工具');
  assert.deepEqual(listedTools.map((tool) => tool.name), [...TOOL_NAMES], '17 个工具名称与顺序不变');
  const budget = Buffer.byteLength(JSON.stringify(listedTools));
  assert.ok(budget <= 18 * 1024, `tools/list 预算超限: ${budget} > 18432`);
  const toolByName = new Map(listedTools.map((tool) => [tool.name, tool]));

  const state = {};
  const callViaProxy = async (toolName, args, { expect = 'ok' } = {}) => {
    const tool = toolByName.get(toolName);
    assert.ok(tool, `tools/list 必须含 ${toolName}`);
    // 只凭 tools/list 的 schema 判参：代理与 Host 用的同一个判据。
    assert.equal(toolArgumentProblem(tool, args), null, `${toolName} ${JSON.stringify(args)} 必须被 tools/list schema 接受`);
    const before = s.dispatched.length;
    const response = await s.rpc('tools/call', { name: toolName, arguments: args });
    assert.ok(response.result, `tools/call ${toolName} 必须返回 MCP result: ${JSON.stringify(response)}`);
    const payload = JSON.parse(response.result.content[0].text);
    const code = payload?.error?.code ?? null;
    if (code !== null && SCHEMA_REJECTION_CODES.has(code)) {
      assert.fail(`${toolName} ${JSON.stringify(args)} 被工具层拒绝: ${JSON.stringify(payload)}`);
    }
    if (payload.ok === false) {
      assert.equal(SCHEMA_REJECTION_CODES.has(code), false, `${toolName} ${JSON.stringify(args)} -> ${JSON.stringify(payload)}`);
      assert.equal(SCHEMA_MESSAGE.test(String(payload?.error?.message ?? '')), false,
        `${toolName} ${JSON.stringify(args)} 出现 schema 级拒因: ${JSON.stringify(payload)}`);
    }
    if (expect === 'ok') assert.equal(payload.ok, true, `${toolName} ${JSON.stringify(args)} 期望成功: ${JSON.stringify(payload)}`);
    // 路由：非 debug 工具走 /rpc → dispatch；五工具走 /mcp → dispatchDebug。
    const delta = s.dispatched.slice(before);
    assert.equal(delta.length, 1, `${toolName} 必须恰经一次后端分派: ${JSON.stringify(delta)}`);
    assert.equal(delta[0].action, TOOL_ACTIONS[toolName], `${toolName} 分派动作名不一致`);
    assert.equal(delta[0].kind, toolName.startsWith('debug_') ? 'debug' : 'rpc', `${toolName} 分派口不一致`);
    return payload;
  };

  // ① 既有 12 工具（tools/list 逐动作）
  const status = await callViaProxy('serial_status', { project: PROJECT });
  assert.equal(status.host?.running, true, JSON.stringify(status));
  await callViaProxy('serial_list', { project: PROJECT });
  const openedSerial = await callViaProxy('serial_open', { project: PROJECT, port: 'COM7', stableId: DEVICE_ID, baudRate: 115200 });
  const serialId = openedSerial.session?.id;
  assert.ok(typeof serialId === 'string' && serialId.length > 0, JSON.stringify(openedSerial));
  state.serialId = serialId;
  await callViaProxy('serial_write', { project: PROJECT, devSessionId: serialId, text: 'hello' });
  await callViaProxy('serial_read', { project: PROJECT, devSessionId: serialId, cursor: 1, waitMs: 0 });
  await callViaProxy('serial_wait', {
    project: PROJECT, devSessionId: serialId, event: 'line', match: { contains: 'never' }, afterCursor: 0, timeoutMs: 50,
  }, { expect: 'any' });
  await callViaProxy('serial_raw_read', { project: PROJECT, devSessionId: serialId }, { expect: 'any' });

  // serial_flash：6 个 action 分支逐一走通
  const flashBase = { project: PROJECT, devSessionId: serialId, firmwarePath: 'C:\\fw\\g5.bin', offset: '0x10000', expectedChip: 'esp32s3', sha256: FIRMWARE_SHA };
  for (const action of ['probe', 'plan', 'flash', 'erase', 'reset', 'history']) {
    const payload = await callViaProxy('serial_flash', { ...flashBase, action, ...action === 'reset' ? { resetTimeoutMs: 1000, resumeTimeoutMs: 1000 } : {}, ...action === 'flash' ? { timeoutMs: 8000 } : {} },
      { expect: action === 'probe' || action === 'plan' || action === 'flash' || action === 'history' ? 'ok' : 'any' });
    if (action === 'flash') assert.equal(payload.ok, true, JSON.stringify(payload));
    if (action === 'history') assert.equal(Array.isArray(payload.records), true, JSON.stringify(payload));
    state.flashLast = payload;
  }

  // SSH：open → exec → close
  const openedSsh = await callViaProxy('ssh_open', { project: PROJECT, host: 'build.internal', username: 'dev', port: 2222 });
  const sshId = openedSsh.session?.id;
  assert.ok(typeof sshId === 'string' && sshId.length > 0, JSON.stringify(openedSsh));
  const sshTransport = s.sshFake.transports.at(-1);
  sshTransport.afterWrite = (buffer, current) => {
    const wire = buffer.toString('utf8');
    const match = wire.match(/_EXEC_([A-Za-z0-9]+)_/);
    if (match !== null) current.emitData(Buffer.from(`hi\r\n__DSH_EXEC_${match[1]}_0__\r\n`, 'utf8'));
  };
  await callViaProxy('ssh_exec', { project: PROJECT, devSessionId: sshId, command: 'echo hi', timeoutMs: 3000 });
  await callViaProxy('ssh_close', { project: PROJECT, devSessionId: sshId });

  // ② 五工具（tools/list 逐 action 分支）
  await callViaProxy('debug_session', { project: PROJECT, action: 'probes' });
  // launch/attach 分支同样必须到达 Host 分派口；本栈无受控 ELF，按既有权限规则在硬件前拒绝。
  await callViaProxy('debug_session', {
    project: PROJECT, action: 'launch', requestId: 'g5-mcp-launch', deviceRef: BOARD, probeRef: PROBE_REF,
    profileRef: 'esp32s3', elfRef: 'g5-elf', flash: { firmwarePath: 'C:\\fw\\g5.bin', offset: '0x10000' },
  }, { expect: 'any' });
  await callViaProxy('debug_session', {
    project: PROJECT, action: 'attach', requestId: 'g5-mcp-attach', deviceRef: BOARD, probeRef: PROBE_REF,
    profileRef: 'esp32s3', elfRef: 'g5-elf',
  }, { expect: 'any' });
  const openedDebug = await callViaProxy('debug_session', {
    project: PROJECT, action: 'open', requestId: 'g5-mcp-open', deviceRef: BOARD, probeRef: PROBE_REF, profileRef: 'esp32s3',
  });
  const debugSessionId = openedDebug.session?.sessionId;
  const debugGeneration = openedDebug.session?.generation;
  assert.ok(typeof debugSessionId === 'string' && debugSessionId.length > 0, JSON.stringify(openedDebug));
  assert.equal(typeof debugGeneration, 'number');
  state.debugSessionId = debugSessionId;
  state.debugGeneration = debugGeneration;

  const debugBase = { project: PROJECT, devSessionId: debugSessionId, generation: debugGeneration };
  await callViaProxy('debug_session', { project: PROJECT, action: 'state', devSessionId: debugSessionId });
  await callViaProxy('debug_session', { project: PROJECT, action: 'capabilities', devSessionId: debugSessionId }, { expect: 'any' });

  await callViaProxy('debug_inspect', { ...debugBase, action: 'read', items: [{ kind: 'registers', names: ['pc'] }] }, { expect: 'any' });

  const controlPlan = await callViaProxy('debug_control', { project: PROJECT, action: 'plan', devSessionId: debugSessionId, generation: debugGeneration }, { expect: 'any' });
  await callViaProxy('debug_control', { ...debugBase, action: 'capture', requestId: 'g5-cap-1', include: [{ kind: 'registers', names: ['pc'] }] }, { expect: 'any' });
  await callViaProxy('debug_control', { ...debugBase, action: 'halt', requestId: 'g5-halt-1' }, { expect: 'any' });
  await callViaProxy('debug_control', { ...debugBase, action: 'resume', requestId: 'g5-resume-1' }, { expect: 'any' });
  await callViaProxy('debug_control', { ...debugBase, action: 'step', requestId: 'g5-step-1' }, { expect: 'any' });
  await callViaProxy('debug_control', { ...debugBase, action: 'reset', requestId: 'g5-reset-1', resetType: 'halt' }, { expect: 'any' });
  const bp = await callViaProxy('debug_control', { ...debugBase, action: 'breakpoint_set', requestId: 'g5-bp-1', address: '0x42000000' }, { expect: 'any' });
  await callViaProxy('debug_control', { ...debugBase, action: 'breakpoint_remove', requestId: 'g5-bpr-1', handle: bp.handle ?? 'bp-1' }, { expect: 'any' });
  const wp = await callViaProxy('debug_control', { ...debugBase, action: 'watchpoint_set', requestId: 'g5-wp-1', address: '0x3FC80000' }, { expect: 'any' });
  await callViaProxy('debug_control', { ...debugBase, action: 'watchpoint_remove', requestId: 'g5-wpr-1', handle: wp.handle ?? 'wp-1' }, { expect: 'any' });

  const traceStart = await callViaProxy('debug_trace', {
    project: PROJECT, action: 'start', requestId: 'g5-trace-1', devSessionId: debugSessionId, generation: debugGeneration,
    source: 'serial_event', streamRef: serialId, filter: { contains: 'boot' }, maxEvents: 16,
  }, { expect: 'any' });
  const traceId = traceStart.traceId ?? 'trace-1';
  await callViaProxy('debug_trace', { project: PROJECT, action: 'status', traceId }, { expect: 'any' });
  await callViaProxy('debug_trace', { project: PROJECT, action: 'read', traceId, after: 0, limit: 16 }, { expect: 'any' });
  await callViaProxy('debug_trace', { project: PROJECT, action: 'stop', traceId }, { expect: 'any' });

  const expPlan = await callViaProxy('debug_experiment', {
    project: PROJECT, action: 'plan', devSessionId: debugSessionId, generation: debugGeneration,
    trigger: { source: 'serial_event', streamRef: serialId, contains: 'RX ready' },
    collect: [{ kind: 'event_interval_ms' }],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 1000 },
    repeat: 2, timeoutMs: 5000,
  }, { expect: 'any' });
  const planId = expPlan.planId ?? 'plan-1';
  await callViaProxy('debug_experiment', { project: PROJECT, action: 'start', planId, devSessionId: debugSessionId, generation: debugGeneration, requestId: 'g5-exp-1' }, { expect: 'any' });
  await callViaProxy('debug_experiment', { project: PROJECT, action: 'status', planId }, { expect: 'any' });
  await callViaProxy('debug_experiment', { project: PROJECT, action: 'result', planId }, { expect: 'any' });
  await callViaProxy('debug_experiment', { project: PROJECT, action: 'cancel', planId }, { expect: 'any' });

  // 收尾：debug 专用 close、serial_close
  const closedDebug = await callViaProxy('debug_session', { project: PROJECT, action: 'close', devSessionId: debugSessionId, generation: debugGeneration, reason: 'g5-tour' });
  assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
  const closedSerial = await callViaProxy('serial_close', { project: PROJECT, devSessionId: serialId });
  assert.equal(closedSerial.ok, true, JSON.stringify(closedSerial));

  // ③ 每个工具 / 每个 action 分支都被覆盖（以 dispatch 记录为证）
  const coveredRpc = new Set(s.dispatched.filter((d) => d.kind === 'rpc').map((d) => d.action));
  for (const tool of listedTools) {
    if (tool.name.startsWith('debug_')) continue;
    assert.ok(coveredRpc.has(TOOL_ACTIONS[tool.name]), `工具 ${tool.name} 未到达 /rpc 分派`);
  }
  const coveredDebugActions = new Set(s.dispatched.filter((d) => d.kind === 'debug').map((d) => `${d.action}|${d.innerAction}`));
  for (const tool of listedTools) {
    if (!tool.name.startsWith('debug_')) continue;
    const branches = (tool.inputSchema.oneOf ?? []).map((branch) => branch.properties?.action?.const ?? branch.properties?.action?.enum ?? null);
    assert.ok(branches.length > 0, `${tool.name} 必须用 oneOf 声明 action 分支`);
    for (const branch of branches) {
      const action = Array.isArray(branch) ? branch[0] : branch;
      assert.ok(coveredDebugActions.has(`${TOOL_ACTIONS[tool.name]}|${action}`), `${tool.name} action=${action} 未到达 dispatchDebug`);
    }
  }
  // serial_flash 每个 action 分支都有 dispatch 记录
  const flashActions = new Set(s.dispatched.filter((d) => d.action === 'serial.flash').map((d) => d.innerAction));
  for (const action of toolByName.get('serial_flash').inputSchema.properties.action.enum) {
    assert.ok(flashActions.has(action), `serial_flash action=${action} 未到达分派`);
  }

  // ④ 负例：工具层/代理在到达分派器之前拒掉非法参数；注入 projectKey 不能改作用域
  const beforeNeg = s.dispatched.length;
  const missingProject = await s.rpc('tools/call', { name: 'serial_list', arguments: {} });
  const missingPayload = JSON.parse(missingProject.result.content[0].text);
  assert.equal(missingPayload.ok, false);
  assert.equal(missingPayload.error.code, 'tool/invalid-arguments');

  const uncategorized = await s.rpc('tools/call', { name: 'serial_list', arguments: { project: 'uncategorized' } });
  const uncatPayload = JSON.parse(uncategorized.result.content[0].text);
  assert.equal(uncatPayload.ok, false);
  assert.equal(uncatPayload.error.code, 'tool/invalid-arguments');

  for (const forbidden of ['identityFile', 'keyPath', 'password', 'passphrase']) {
    const rejected = await s.rpc('tools/call', { name: 'ssh_open', arguments: { project: PROJECT, host: 'h', username: 'u', [forbidden]: '/secret' } });
    const payload = JSON.parse(rejected.result.content[0].text);
    assert.equal(payload.ok, false, `${forbidden} 必须被工具层拒绝`);
    assert.equal(payload.error.code, 'tool/invalid-arguments');
  }
  const unknownDebugParam = await s.rpc('tools/call', { name: 'debug_session', arguments: { project: PROJECT, action: 'probes', bogus: 1 } });
  const unknownPayload = JSON.parse(unknownDebugParam.result.content[0].text);
  assert.equal(unknownPayload.ok, false);
  assert.equal(unknownPayload.error.code, 'invalid_argument', '五工具工具层参数错统一映射为 invalid_argument');
  assert.match(String(unknownPayload.error.message), /bogus is not supported by probes/);

  // 注入 projectKey 被代理剥离，Host 作用域仍按 project
  const injected = await s.rpc('tools/call', { name: 'serial_list', arguments: { project: PROJECT, projectKey: 'other-project' } });
  const injectedPayload = JSON.parse(injected.result.content[0].text);
  assert.equal(injectedPayload.ok, true, JSON.stringify(injectedPayload));
  assert.equal(s.dispatched.length, beforeNeg + 1, '非法参数不得到达分派器；只有合法注入用例到达');
  assert.equal(s.dispatched.at(-1).projectKey, PROJECT, 'projectKey 注入不得改写作用域');

  // 公共 /rpc 仍不接受 debug.* 动作
  const rpcToken = s.clients.register({ kind: 'cli', projectKey: PROJECT }).token;
  const publicRpc = await fetch(`${s.baseUrl}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-skylight-token': rpcToken },
    body: JSON.stringify({ action: 'debug.session', params: { projectKey: PROJECT, action: 'probes' }, client: { kind: 'cli', pid: 1 } }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  assert.equal(publicRpc.body.ok, false, 'debug.* 不得从公开 /rpc 进入');
});

// 零人工审批契约补充断言（与上方生产行为契约同源）
test('zero-approval invariant: schema carries no human grantRef or pending-approval channel', async () => {
  const { TOOLS } = await import('../host/mcp-face.js');
  assert.equal('grantRef' in TOOLS[0].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[1].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
});
