import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  FLASH_BACKEND_CAPABILITIES,
  FLASH_BACKEND_IDS,
  createFlashBackendRegistry,
  normalizeFlashBackendRequest,
} from '../host/flash-backend-contract.js';
import { createFlashCapability } from '../host/flash-capability.js';
import {
  DEBUG_BACKEND_IDS,
  createDebugBackendAdapter,
  createOpenOcdDebugBackendAdapter,
} from '../host/debug-backend-adapter.js';
import {
  DEBUG_OPENOCD_BOARD_CONFIG,
  DEBUG_OPENOCD_EXPECTED_VERSION,
  DEBUG_OPENOCD_METHODS,
  DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  DEBUG_OPENOCD_PROFILE_SWD,
  DEBUG_OPENOCD_SOURCE,
  DEBUG_OPENOCD_SWD_TARGET_CHIP,
  DEBUG_OPENOCD_SWD_TRANSPORT,
  buildOpenOcdArgs,
  createOpenOcdAdapter,
  openOcdScriptsDirFor,
  tclScriptFor,
} from '../host/debug-openocd-adapter.js';
import { createSerialEventSource, serialTraceEventOf } from '../host/debug-event-source.js';
import {
  assignTraceEventSeq,
  traceSourceLostStateOf,
} from '../host/trace-event-source-contract.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { actionHarness } from './action-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const MAC = 'CC:68:C7:8D:B4:0C';
const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
});

function makeFakeOpenOcd(options = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: 'normal', FAKE_OPENOCD_MAC: options.expectedSerial ?? MAC },
    expectedSerial: options.expectedSerial ?? MAC,
    adapterSerial: options.adapterSerial ?? options.expectedSerial ?? MAC,
    requestTimeoutMs: 1000,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 50,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add(adapter);
  return {
    request: (request) => adapter.request(request),
    close: () => adapter.close(),
    stats: () => adapter.stats(),
    output: () => adapter.output(),
    diagnostics: () => adapter.diagnostics(),
  };
}

function makeTraceHarness(serial) {
  const home = mkdtempSync(path.join(tmpdir(), 'skylight-trace-contract-'));
  const devices = createDeviceService({ now: () => T0 });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => T0,
    grants: [{
      id: 'g-trace-contract',
      projectKey: PROJECT,
      deviceId: `esp32s3:${MAC}`,
      actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
      impact: ['all'],
      scope: 'device',
      issuedAt: T0,
      expiresAt: T0 + 60 * 60 * 1000,
    }],
    enumerateProbes: async () => [{
      probeRef: `usb-jtag:${MAC}`,
      kind: 'usb-jtag',
      locator: `usb-jtag://303A:1001/${MAC}`,
      serial: MAC,
      serialNumber: MAC,
      mac: MAC,
      present: true,
      recognized: true,
    }],
    adapterFactory: makeFakeOpenOcd,
    requestTimeoutMs: 500,
    closeTimeoutMs: 500,
  });
  const harness = actionHarness({ services: { devices, debugTools }, now: () => T0 });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const call = (action, params = {}) => harness.dispatcher.dispatchDebug(
    { action, params: { projectKey: PROJECT, ...params }, client: { kind: 'mcp', pid: 1 } },
    { token },
  );
  return {
    debugTools,
    call,
    dispose: async () => {
      await debugTools.dispose().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test('Flash 契约生产入口：沿用 flash-backend-contract 注册表，能力/格式限制走既有错误语义', async () => {
  assert.equal(Object.isFrozen(FLASH_BACKEND_CAPABILITIES.esptool), true);
  assert.deepEqual([...FLASH_BACKEND_IDS], ['esptool', 'openocd', 'openocd-jtag']);
  assert.equal(normalizeFlashBackendRequest({ action: 'probe', backend: 'esptool' }).ok, true);
  const backendEntry = {
    id: 'esptool', transport: 'serial',
    capabilities: { id: 'esptool', transport: 'serial', actions: ['probe'], formats: ['bin'] },
    execute: async () => ({ ok: true }),
  };
  assert.throws(() => createFlashBackendRegistry([backendEntry, { ...backendEntry }]), /already registered/);

  const records = {
    list: async () => ({ records: [], total: 0, truncated: false }),
    appendBestEffort: async () => {},
  };
  const backend = {
    id: 'esptool',
    transport: 'serial',
    capabilities: { id: 'esptool', transport: 'serial', actions: ['probe'], formats: ['bin'] },
    execute: async (request) => ({
      ok: true,
      action: request.action,
      backend: request.backend,
      transport: request.transport,
      executed: false,
      submitted: false,
      exitCode: 0,
      verification: 'skipped',
      device: 'online',
      processesStarted: 0,
      outcome: 'not-executed',
    }),
  };
  const capability = createFlashCapability({
    backends: [backend],
    records,
    now: () => T0,
  });
  const scope = { level: 'project', projectKey: 'test-project' };
  const beforeHardware = async () => ({ ok: true });
  const probed = await capability.execute({ action: 'probe', backend: 'esptool' }, { scope, beforeHardware });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.backend, 'esptool');
  assert.equal(probed.retry.auto, false);

  const unsupportedAction = await capability.execute(
    { action: 'flash', backend: 'esptool', firmwarePath: 'C:\\firmware.bin', offset: '0x10000' },
    { scope, beforeHardware },
  );
  assert.equal(unsupportedAction.ok, false, JSON.stringify(unsupportedAction));
  assert.equal(unsupportedAction.error.code, 'flash/unsupported');
  assert.equal(unsupportedAction.error.details.reason, 'action-unsupported');

  const unsupportedFormat = await capability.execute(
    { action: 'probe', backend: 'esptool', format: 'elf' },
    { scope, beforeHardware },
  );
  assert.equal(unsupportedFormat.ok, false, JSON.stringify(unsupportedFormat));
  assert.equal(unsupportedFormat.error.details.reason, 'format-unsupported');

  const missingBackend = await capability.execute(
    { action: 'probe', backend: 'missing' },
    { scope, beforeHardware },
  );
  assert.equal(missingBackend.ok, false, JSON.stringify(missingBackend));
  assert.equal(missingBackend.error.code, 'flash/unsupported');
  assert.equal(missingBackend.error.details.reason, 'backend-unavailable');
});

test('DebugBackendAdapter 契约：方法集合来自真实适配器，能力按实际 profile/transport 参数化', async () => {
  assert.deepEqual([...DEBUG_BACKEND_IDS], ['openocd']);
  assert.equal(Object.isFrozen(DEBUG_OPENOCD_METHODS), true);
  for (const method of ['open', 'state', 'capture', 'live-read', 'halt', 'resume', 'step', 'reset', 'breakpoint-set', 'watchpoint-remove', 'flash-program', 'flash-erase']) {
    assert.equal(DEBUG_OPENOCD_METHODS.includes(method), true, method);
  }

  const calls = [];
  const raw = {
    request: async (input) => { calls.push(input); return { ok: true, value: { method: input.method } }; },
    close: async () => ({ ok: true }),
    stats: () => ({ timers: 0, listeners: 0, processes: 0, pending: 0 }),
  };
  const facade = createDebugBackendAdapter({
    id: 'openocd',
    adapter: raw,
    capabilities: { profile: 'swd', transport: 'swd', targetChip: 'stm32f4x', methods: DEBUG_OPENOCD_METHODS },
  });
  assert.equal(facade.id, 'openocd');
  assert.equal(Object.isFrozen(facade), true);
  assert.equal(facade.protocol, undefined, '通用层不得写死探针协议');
  assert.equal(facade.profileRef, undefined, '通用层不得写死目标 profile');
  assert.equal(facade.capabilities.profile, 'swd');
  assert.equal(facade.capabilities.transport, 'swd');
  assert.equal(facade.capabilities.targetChip, 'stm32f4x');
  assert.deepEqual(facade.capabilities.methods, DEBUG_OPENOCD_METHODS);
  assert.equal(await facade.request({ method: 'open' }).then((reply) => reply.ok), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(facade.stats(), { timers: 0, listeners: 0, processes: 0, pending: 0 });
  assert.equal((await facade.close()).ok, true);

  await facade.request({ method: 'unknown-method' });
  assert.equal(calls.length, 2, '默认保持底层适配器既有未知方法行为');

  const strictCalls = [];
  const strict = createDebugBackendAdapter({
    id: 'openocd',
    adapter: {
      request: async (input) => { strictCalls.push(input); return { ok: true }; },
      close: async () => ({ ok: true }),
    },
    capabilities: { methods: ['open', 'state'] },
    enforceCapabilities: true,
  });
  const rejected = await strict.request({ method: 'halt' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'device/unsupported');
  assert.equal(rejected.error.details.reason, 'backend-unsupported-capability');
  assert.equal(strictCalls.length, 0);
  assert.throws(() => createDebugBackendAdapter({ id: 'stlink', adapter: raw }), /unsupported debug backend/);
  assert.throws(() => createDebugBackendAdapter({ id: 'openocd', adapter: { request() {}, close: null } }), /close must be a function/);

  const esp32Adapter = createOpenOcdDebugBackendAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    profile: DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  });
  adapters.add(esp32Adapter);
  assert.equal(esp32Adapter.capabilities.profile, DEBUG_OPENOCD_PROFILE_ESP32_JTAG);
  assert.equal(esp32Adapter.capabilities.transport, 'jtag');
  assert.equal(esp32Adapter.capabilities.targetChip, 'esp32s3');
  const unsupported = await esp32Adapter.request({ method: 'arbitrary-command' });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error.code, 'device/unsupported');
  assert.equal(unsupported.error.details.reason, 'backend-unsupported-capability');

  const swdAdapter = createOpenOcdDebugBackendAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    profile: DEBUG_OPENOCD_PROFILE_SWD,
  });
  adapters.add(swdAdapter);
  assert.equal(swdAdapter.capabilities.profile, DEBUG_OPENOCD_PROFILE_SWD);
  assert.equal(swdAdapter.capabilities.transport, DEBUG_OPENOCD_SWD_TRANSPORT);
  assert.equal(swdAdapter.capabilities.targetChip, DEBUG_OPENOCD_SWD_TARGET_CHIP);
  assert.equal(swdAdapter.protocol, undefined);
  assert.equal(swdAdapter.profileRef, undefined);
});

test('OpenOCD 适配器 characterization：外部参数、板级配置、版本固定与幂等关闭不变', async () => {
  assert.equal(DEBUG_OPENOCD_SOURCE, 'openocd');
  assert.equal(DEBUG_OPENOCD_BOARD_CONFIG, 'board/esp32s3-builtin.cfg');
  assert.equal(DEBUG_OPENOCD_EXPECTED_VERSION, 'v0.12.0-esp32-20240318');
  const openocdRoot = path.resolve('openocd-root-fixture');
  const openocdBinary = path.join(openocdRoot, 'bin', process.platform === 'win32' ? 'openocd.exe' : 'openocd');
  assert.equal(
    openOcdScriptsDirFor(openocdBinary),
    path.join(openocdRoot, 'share', 'openocd', 'scripts'),
  );
  assert.deepEqual(buildOpenOcdArgs({ scriptsDir: '/opt/scripts', adapterSerial: MAC }), [
    '-s', '/opt/scripts',
    '-c', 'gdb_port disabled',
    '-c', 'telnet_port disabled',
    '-c', 'tcl_port 0',
    '-c', 'bindto 127.0.0.1',
    '-c', `adapter serial ${MAC}`,
    '-f', 'board/esp32s3-builtin.cfg',
  ]);
  assert.equal(
    tclScriptFor('regs'),
    'if {[catch {regs} __skylight_err]} {set __skylight_ret "##SKYLIGHT-ERR:$__skylight_err"} else {set __skylight_ret "##SKYLIGHT-OK:$__skylight_err"}',
  );
  assert.throws(() => buildOpenOcdArgs({ scriptsDir: '' }), /scriptsDir/);

  const options = {
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 50,
    closeGraceMs: 300,
    killWaitMs: 2000,
  };
  const adapter = createOpenOcdDebugBackendAdapter(options);
  adapters.add(adapter);
  assert.equal(adapter.id, 'openocd');
  assert.equal(adapter.capabilities.methods.includes('open'), true);
  const opened = await adapter.request({ id: 'char-open', operationId: 'op-char-open', method: 'open' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.value.mac, MAC);
  assert.equal(opened.value.cpu0Examined, true);
  const state = await adapter.request({ id: 'char-state', operationId: 'op-char-state', method: 'state' });
  assert.equal(state.ok, true, JSON.stringify(state));
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const closedAgain = await adapter.close();
  assert.equal(closedAgain.ok, true, JSON.stringify(closedAgain));
  assert.equal(adapter.stats().processes, 0);
  assert.equal(adapter.stats().timers, 0);
});

test('OpenOCD 适配器 characterization：启动超时结构化失败并回收进程/计时器', async () => {
  const adapter = createOpenOcdDebugBackendAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: 'no-port' },
    startupTimeoutMs: 150,
    connectTimeoutMs: 100,
    closeGraceMs: 100,
    killWaitMs: 2000,
  });
  adapters.add(adapter);
  const failed = await adapter.request({ id: 'timeout-open', operationId: 'op-timeout', method: 'open' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'device/outcome-unknown');
  assert.equal(failed.error.details.reason, 'tcl-port-timeout');
  assert.equal(failed.error.details.operationId, 'op-timeout');
  const closed = await adapter.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(adapter.stats().processes, 0);
  assert.equal(adapter.stats().timers, 0);
});

function createFlashProcessRunner(queue = []) {
  const calls = [];
  const runner = async (command, args, options) => {
    calls.push({ command, args: [...args], options });
    if (queue.length > 0) return queue.shift();
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3 (revision v0.2)\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 8MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: 'Hash of data verified.\n', stderr: '' };
  };
  return { runner, calls, queue };
}

function createFlashService() {
  const events = [];
  let active = true;
  let suspended = false;
  const session = {
    getInfo: () => ({ id: 'session-1', path: 'COM7', baudRate: 115200, stableId: 'USB\\TEST\\STABLE1', state: 'connected', generation: 1 }),
    getIdentity: () => ({ id: 'session-1', path: 'COM7', stableId: 'USB\\TEST\\STABLE1', generation: 1, state: 'connected' }),
  };
  const service = {
    findSerialSession: ({ sessionId, scope } = {}) => {
      if (!active || sessionId !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return session;
    },
    operationBindingOf: (id, { scope } = {}) => {
      if (!active || id !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return { targetDeviceId: 'board-test', channelId: 'session-1:serial', generation: 1 };
    },
    isSuspended: () => suspended,
    async close() { active = false; return true; },
    appendWorkflowEvent(text, kind) { events.push(`workflow:${kind}:${text}`); },
    async withFlashSuspended(_label, work, { sessionId, identity } = {}) {
      if (sessionId !== 'session-1' || identity?.id !== 'session-1') throw Object.assign(new Error('session/not-found'), { code: 'session/not-found' });
      events.push('suspend');
      suspended = true;
      try {
        return await work({
          identity: async () => ({ ...session.getIdentity() }),
          output: (text) => events.push(`flash-output:${text}`),
          event: (text, kind) => events.push(`workflow:${kind}:${text}`),
          markDeviceLost: (reason) => events.push(`device-lost:${reason}`),
        });
      } finally {
        suspended = false;
        active = true;
        events.push('resume');
      }
    },
  };
  return { service, events };
}

function createEsptoolTool(overrides = {}) {
  const processRunner = createFlashProcessRunner();
  const { service, events } = createFlashService();
  const firmware = Buffer.from('firmware-image');
  const fileSystem = {
    async stat(path) {
      if (path !== 'C:\\firmware.bin') throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
      return { isFile: () => true, size: firmware.byteLength };
    },
    async readFile(path) {
      if (path !== 'C:\\firmware.bin') throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
      return firmware;
    },
  };
  const tool = createSerialFlashTool({
    service,
    processRunner: processRunner.runner,
    fileSystem,
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
    ...overrides,
  });
  return { tool, processRunner, events, firmware };
}
const FLASH_SCOPE = Object.freeze({ level: 'project', projectKey: 'test-project' });

test('esptool characterization：外部工具名/参数预览/输出解析/超时与缺工具错误码不变', async () => {
  const { tool, processRunner } = createEsptoolTool();
  const firmwareSha = createHash('sha256').update(Buffer.from('firmware-image')).digest('hex');

  const plan = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
    expectedChip: 'esp32s3',
  }, { scope: FLASH_SCOPE });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.sha256, firmwareSha);
  assert.equal(plan.commandPreview, 'python -m esptool --chip esp32s3 --port COM7 --baud 115200 write_flash 0x10000 C:\\firmware.bin');
  assert.equal(processRunner.calls.length, 0, 'plan 纯离线不启动 esptool');

  const probed = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.chip, 'ESP32-S3');
  assert.equal(probed.mac, 'aa:bb:cc:dd:ee:ff');
  assert.equal(probed.flashSize, '8MB');
  assert.equal(processRunner.calls[0].command, 'python');
  assert.deepEqual(processRunner.calls[0].args, ['-m', 'esptool', '--port', 'COM7', 'chip_id']);
  assert.equal(Number.isInteger(processRunner.calls[0].options?.timeoutMs), true);
  assert.equal(processRunner.calls[0].options.timeoutMs > 0, true);

  processRunner.queue.push({ exitCode: null, stdout: '', stderr: '', timedOut: true });
  const timedOut = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'flash/timeout');

  const missing = createEsptoolTool({ resolveEsptool: async () => null }).tool;
  const missingResult = await missing.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.error.code, 'flash/esptool-missing');
});

test('Trace 事件源生产入口：serial_event 输出形状不变，seq/断流状态由契约函数写入', async () => {
  let unsubscribed = 0;
  const listeners = new Map();
  const serial = {
    listSessions: ({ scope }) => (scope.projectKey === PROJECT ? [{ id: 'serial-1' }] : []),
    subscribe: (id, listener, { scope }) => {
      assert.equal(scope.projectKey, PROJECT);
      listeners.set(id, listener);
      return () => { unsubscribed += 1; return 'unsubscribe-failed'; };
    },
  };
  const harness = makeTraceHarness(serial);
  try {
    const open = await harness.call('debug.session', {
      action: 'open',
      requestId: 'trace-contract-open',
      deviceRef: `esp32s3:${MAC}`,
      probeRef: `usb-jtag:${MAC}`,
      profileRef: 'esp32s3',
    });
    assert.equal(open.ok, true, JSON.stringify(open));
    const sessionId = open.value.session.sessionId;
    const generation = open.value.session.generation;
    const started = await harness.call('debug.trace', {
      action: 'start', devSessionId: sessionId, generation, requestId: 'trace-contract-start',
      source: 'serial_event', streamRef: 'serial-1', maxEvents: 8, durationMs: 60_000,
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const listener = listeners.get('serial-1');
    listener({ type: 'data', lines: [{ text: 'hello', hostTime: 1000, hostMonotonic: 2000 }] });
    const read = await harness.call('debug.trace', {
      action: 'read', traceId: started.value.traceId, after: 0, limit: 8,
    });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.value.events.length, 1);
    const event = read.value.events[0];
    assert.deepEqual(Object.keys(event).sort(), [
      'clock', 'deviceTime', 'evidenceRef', 'generation', 'hostMonotonic', 'hostTime', 'runId', 'seq', 'source', 'streamRef', 'text',
    ]);
    assert.equal(event.seq, 1);
    assert.equal(event.clock, 'host-monotonic');
    assert.equal(event.hostTime, 1000);
    assert.equal(event.hostMonotonic, 2000);
    assert.equal(read.value.lost.sourceLost, 'unknown');

    listener({ type: 'state', state: 'waiting-device' });
    const status = await harness.call('debug.trace', { action: 'status', traceId: started.value.traceId });
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.value.state, 'stopped');
    assert.equal(status.value.stopReason, 'source-lost');
    assert.equal(status.value.lost.sourceLost, true);
    assert.equal(unsubscribed, 1);
  } finally {
    await harness.dispose();
  }

  const existingEvent = serialTraceEventOf({ text: 'hello', hostTime: 1000, hostMonotonic: 2000 }, {
    streamRef: 'stream-1', generation: 1, runId: 'run-1', evidenceRef: 'trace-1',
  });
  assert.deepEqual(Object.keys(existingEvent).sort(), [
    'clock', 'deviceTime', 'evidenceRef', 'generation', 'hostMonotonic', 'hostTime', 'runId', 'source', 'streamRef', 'text',
  ]);
  assert.equal('seq' in existingEvent, false);
  assert.equal('bytes' in existingEvent, false);
  assert.equal(assignTraceEventSeq(existingEvent, 3), existingEvent);
  assert.equal(existingEvent.seq, 3);
  assert.throws(() => assignTraceEventSeq(existingEvent, 0), /positive integer/);
  assert.equal(traceSourceLostStateOf({ sourceLost: true }), true);
  assert.equal(traceSourceLostStateOf({ sourceLost: false }), 'unknown');

  let received = 0;
  const source = createSerialEventSource({
    serial: { subscribe: () => () => { unsubscribed += 1; } },
    scope: { level: 'project', projectKey: 'p' },
    streamRef: 'stream-2',
    onEvent: () => { received += 1; },
  });
  assert.equal(typeof source.close, 'function');
  assert.equal(received, 0);
  assert.equal(source.close(), null);
  assert.equal(source.close(), null);
});
