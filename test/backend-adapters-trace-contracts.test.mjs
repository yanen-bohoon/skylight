import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  FLASH_BACKEND_CAPABILITIES,
  FLASH_BACKEND_IDS,
  assertFlashBackendAdapter,
  createFlashBackendAdapter,
  createFlashBackendRegistry as createAdapterRegistry,
  flashBackendAdapterProblem,
  flashBackendCapabilityProblem,
} from '../host/flash-backend-adapter.js';
import {
  createFlashBackendRegistry,
  flashBackendProblem,
  normalizeFlashBackendRequest,
} from '../host/flash-backend-contract.js';
import {
  DEBUG_BACKEND_CAPABILITIES,
  DEBUG_BACKEND_IDS,
  DEBUG_BACKEND_METHODS,
  assertDebugBackendAdapter,
  createDebugBackendAdapter,
  createOpenOcdDebugBackendAdapter,
  debugBackendAdapterProblem,
  debugBackendCapabilityProblem,
} from '../host/debug-backend-adapter.js';
import {
  DEBUG_OPENOCD_BOARD_CONFIG,
  DEBUG_OPENOCD_EXPECTED_VERSION,
  DEBUG_OPENOCD_SOURCE,
  buildOpenOcdArgs,
  createOpenOcdAdapter,
  openOcdScriptsDirFor,
  tclScriptFor,
} from '../host/debug-openocd-adapter.js';
import { createSerialEventSource, serialTraceEventOf } from '../host/debug-event-source.js';
import {
  TRACE_EVENT_SOURCE_IDS,
  TRACE_EVENT_SOURCE_INTERFACE,
  assertTraceEventSource,
  normalizeTraceSourceEvent,
  traceEventSourceProblem,
  traceSourceLostFailure,
  traceTimeoutFailure,
} from '../host/trace-event-source-contract.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const MAC = 'CC:68:C7:8D:B4:0C';
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
});

test('FlashBackendAdapter 契约：薄门面沿用既有 flash-backend-contract 注册表与能力', () => {
  assert.equal(createAdapterRegistry, createFlashBackendRegistry, '不得另起平行注册表');
  assert.equal(flashBackendAdapterProblem, flashBackendProblem);
  assert.deepEqual([...FLASH_BACKEND_IDS], ['esptool', 'openocd', 'openocd-jtag']);
  assert.equal(Object.isFrozen(FLASH_BACKEND_CAPABILITIES.esptool), true);

  const openocd = createFlashBackendAdapter({
    id: 'openocd',
    transport: 'swd',
    capabilities: {
      id: 'openocd',
      transport: 'swd',
      actions: ['probe', 'plan', 'flash', 'erase', 'reset'],
      formats: ['bin'],
    },
    execute: async () => ({ ok: true }),
  });
  assert.equal(Object.isFrozen(openocd), true);
  assert.equal(Object.isFrozen(openocd.capabilities.actions), true);
  assert.equal(Object.isFrozen(openocd.capabilities.formats), true);
  assert.equal(assertFlashBackendAdapter(openocd), openocd);
  assert.equal(flashBackendAdapterProblem(openocd), null);

  const esptool = createFlashBackendAdapter({
    id: 'esptool',
    transport: 'serial',
    capabilities: {
      id: 'esptool',
      transport: 'serial',
      actions: ['probe', 'plan', 'flash', 'erase', 'reset'],
      formats: ['bin', 'elf'],
    },
    execute: async () => ({ ok: true }),
  });
  assert.equal(flashBackendAdapterProblem(esptool), null);
  assert.throws(() => createFlashBackendAdapter({ ...openocd, execute: null }), /execute must be a function/);
  assert.throws(() => assertFlashBackendAdapter({ ...openocd, transport: 'serial' }), /transport/);

  assert.equal(flashBackendCapabilityProblem('openocd', { action: 'probe', format: 'bin' }), null);
  assert.equal(flashBackendCapabilityProblem('esptool', { action: 'flash', format: 'elf' }), null);
  const unsupportedAction = flashBackendCapabilityProblem('openocd', { action: 'history' });
  assert.equal(unsupportedAction.ok, false);
  assert.equal(unsupportedAction.code, 'flash/unsupported');
  assert.equal(unsupportedAction.reason, 'backend-unsupported-capability');
  assert.equal(unsupportedAction.details.legacyReason, 'action-unsupported');
  const unsupportedFormat = flashBackendCapabilityProblem('openocd', { format: 'elf' });
  assert.equal(unsupportedFormat.reason, 'backend-unsupported-capability');
  assert.equal(unsupportedFormat.details.capability, 'format');
  assert.equal(flashBackendCapabilityProblem('missing').reason, 'backend-unavailable');

  const registry = createAdapterRegistry([openocd]);
  assert.equal(registry.resolve({ backend: 'openocd' }).backend, openocd);
  assert.equal(registry.resolve({ backend: 'missing' }).error.details.reason, 'backend-unavailable');
  assert.equal(normalizeFlashBackendRequest({ action: 'probe', backend: 'openocd' }).ok, true);
});

test('DebugBackendAdapter 契约：OpenOCD 能力集合/方法校验/不透明命令拒绝', async () => {
  assert.deepEqual([...DEBUG_BACKEND_IDS], ['openocd']);
  assert.equal(Object.isFrozen(DEBUG_BACKEND_CAPABILITIES.openocd), true);
  assert.equal(DEBUG_BACKEND_CAPABILITIES.openocd.id, 'openocd');
  assert.equal(DEBUG_BACKEND_CAPABILITIES.openocd.protocol, 'esp-usb-jtag');
  for (const method of ['open', 'state', 'capture', 'live-read', 'halt', 'resume', 'step', 'reset', 'breakpoint-set', 'watchpoint-remove']) {
    assert.equal(DEBUG_BACKEND_METHODS.includes(method), true, method);
  }
  const unsupported = debugBackendCapabilityProblem('openocd', { method: 'rtt-start' });
  assert.equal(unsupported.code, 'device/unsupported');
  assert.equal(unsupported.details.reason, 'backend-unsupported-capability');
  assert.equal(debugBackendCapabilityProblem('openocd', { method: 'halt' }), null);
  assert.equal(debugBackendCapabilityProblem('stlink').details.reason, 'backend-unavailable');

  const calls = [];
  const raw = {
    request: async (input) => { calls.push(input); return { ok: true, value: { method: input.method } }; },
    close: async () => ({ ok: true }),
    stats: () => ({ timers: 0, listeners: 0, processes: 0, pending: 0 }),
  };
  assert.equal(debugBackendAdapterProblem(raw), null);
  assert.equal(assertDebugBackendAdapter(raw), raw);
  assert.match(String(debugBackendAdapterProblem(null)), /must be an object/);
  assert.match(String(debugBackendAdapterProblem({ request() {}, close: null })), /close must be a function/);
  assert.match(String(debugBackendAdapterProblem({ ...raw, stats: 1 })), /stats must be a function/);

  const facade = createDebugBackendAdapter({ id: 'openocd', adapter: raw });
  assert.equal(facade.id, 'openocd');
  assert.equal(facade.protocol, 'esp-usb-jtag');
  assert.equal(Object.isFrozen(facade), true);
  assert.equal(await facade.request({ method: 'open' }).then((reply) => reply.ok), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(facade.stats(), { timers: 0, listeners: 0, processes: 0, pending: 0 });
  assert.equal((await facade.close()).ok, true);

  // 默认保持既有适配器错误语义；显式能力集合下能力外方法不会到达底层。
  await facade.request({ method: 'unknown-method' });
  assert.equal(calls.length, 2);
  const strictCalls = [];
  const strict = createDebugBackendAdapter({
    id: 'openocd',
    adapter: {
      request: async (input) => { strictCalls.push(input); return { ok: true }; },
      close: async () => ({ ok: true }),
    },
    capabilities: { methods: ['open', 'state'] },
  });
  const rejected = await strict.request({ method: 'halt' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'device/unsupported');
  assert.equal(rejected.error.details.reason, 'backend-unsupported-capability');
  assert.equal(strictCalls.length, 0);
  assert.throws(() => createDebugBackendAdapter({ id: 'stlink', adapter: raw }), /unsupported debug backend/);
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

test('Trace 事件源契约：字节/序号/时间/断流状态，现有 serialTraceEventOf 输出不变', async () => {
  assert.deepEqual([...TRACE_EVENT_SOURCE_IDS], ['serial_event']);
  assert.deepEqual([...TRACE_EVENT_SOURCE_INTERFACE.eventFields], ['bytes', 'seq', 'hostTime', 'hostMonotonic', 'clock', 'sourceLost']);

  let receive = null;
  let unsubscribed = 0;
  const serial = {
    subscribe(streamRef, callback) {
      receive = callback;
      return () => { unsubscribed += 1; return 'unsubscribe-failed'; };
    },
  };
  const events = [];
  const snapshots = [];
  const lost = [];
  const source = createSerialEventSource({
    serial,
    scope: { level: 'project', projectKey: 'p' },
    streamRef: 'stream-1',
    onEvent: (line) => events.push(line),
    onSnapshot: (frame) => snapshots.push(frame),
    onSourceLost: (state) => lost.push(state),
  });
  assert.equal(traceEventSourceProblem(source), null);
  assert.equal(assertTraceEventSource(source), source);
  assert.equal(traceEventSourceProblem({ streamRef: 'x' }), 'trace event source.close must be a function');

  receive({ type: 'snapshot', lines: [{ seq: 7, text: 'old' }] });
  assert.equal(snapshots.length, 1);
  assert.equal(events.length, 0, 'snapshot 历史行不进入 trace');
  receive({ type: 'data', lines: [{ kind: 'tx', text: 'skip-tx' }, { source: 'agent', text: 'skip-agent' }, { source: 'flash', text: 'skip-flash' }] });
  assert.equal(events.length, 0);
  receive({ type: 'data', lines: [{ text: 'hello', hostTime: 1000, hostMonotonic: 2000 }] });
  assert.equal(events.length, 1);

  const existingEvent = serialTraceEventOf(events[0], {
    streamRef: 'stream-1',
    generation: 1,
    runId: 'run-1',
    evidenceRef: 'trace-1',
  });
  assert.deepEqual(Object.keys(existingEvent).sort(), [
    'clock', 'deviceTime', 'evidenceRef', 'generation', 'hostMonotonic', 'hostTime', 'runId', 'source', 'streamRef', 'text',
  ]);
  assert.equal(existingEvent.clock, 'host-monotonic');
  assert.equal(existingEvent.hostMonotonic, 2000);
  assert.equal('seq' in existingEvent, false, '序号仍由 trace 环形缓冲分配，既有输出不变');
  assert.equal('bytes' in existingEvent, false, '既有 debug_trace 输出不新增字段');

  const normalized = normalizeTraceSourceEvent(existingEvent, { seq: 1 });
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  assert.equal(normalized.value.seq, 1);
  assert.equal(normalized.value.bytes, Buffer.byteLength('hello', 'utf8'));
  assert.equal(normalized.value.hostTime, 1000);
  assert.equal(normalized.value.clock, 'host-monotonic');
  assert.equal(normalized.value.sourceLost, false);
  assert.equal(normalizeTraceSourceEvent({ text: 'x', hostTime: 1.5 }, { seq: 0 }).error.details.reason, 'trace-seq-invalid');
  assert.equal(normalizeTraceSourceEvent({ text: 'x', hostTime: Number.NaN }, { seq: 1 }).error.details.reason, 'trace-time-invalid');
  assert.equal(normalizeTraceSourceEvent({ text: 'x', hostTime: 1, clock: 'device' }, { seq: 1 }).error.details.reason, 'trace-clock-invalid');

  const loss = traceSourceLostFailure({ state: 'waiting-device', streamRef: 'stream-1' });
  assert.equal(loss.ok, false);
  assert.equal(loss.error.code, 'session/disconnected');
  assert.equal(loss.error.details.reason, 'transport-lost');
  const timeout = traceTimeoutFailure({ timeoutMs: 30_000, streamRef: 'stream-1' });
  assert.equal(timeout.error.details.reason, 'timeout');
  assert.equal(timeout.error.details.timeout, true);

  receive({ type: 'state', state: 'waiting-device' });
  assert.deepEqual(lost, ['waiting-device']);
  receive({ type: 'data', lines: [{ text: 'after-loss' }] });
  assert.equal(events.length, 1, '断流后不再接收事件');
  const cleanupError = source.close();
  assert.equal(cleanupError, 'unsubscribe-failed');
  assert.equal(unsubscribed, 1);
  assert.equal(source.close(), 'unsubscribe-failed');
  assert.equal(unsubscribed, 1, 'close 幂等，只取消订阅一次');
});
