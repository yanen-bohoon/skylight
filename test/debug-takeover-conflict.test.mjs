/**
 * item 243 PR-1b：跨传输写拦截 / 设备级接管冲突面回归测试。
 *
 * 覆盖：
 * 1. shell.debug.takeover 活跃接管期间，拦截 Agent 对同一物理设备的 serial.write、
 *    serial.flash（flash/erase/reset/probe）、serial.open、sessions.close/retry、
 *    关联同设备的 ssh.write/ssh.exec/ssh.interrupt/ssh.resize/ssh.open、以及对同设备
 *    新开 debug_session open；返回明确的接管冲突错误码与结构化原因；
 * 2. 不阻断只读观测（host.status / sessions.list / sessions.get / serial.read /
 *    serial.snapshot / serial.flash(plan/history/dryRun) / ssh.snapshot / ssh.read /
 *    debug_session(state/probes/capabilities) / debug_inspect(read) / debug_control(plan)）；
 * 3. 多板隔离：仅锁冲突物理设备，另一块板的串口/烧录/SSH/调试采集与控制及无关 SSH 主机均不受影响；
 * 4. 间接关联（workspaceDevSessionId、Windows 复合设备 PnP 接口、probeRef 别名）均准确命中；
 * 5. 跨项目冲突拦截且严格脱敏（不泄露持有者项目/会话/handoffId/测点）；
 * 6. 交还清理失败时冲突拦截保持有效；显式 release 交还后立即解除冲突拦截且不自动恢复 CPU；
 *    会话关闭/代次切换后旧接管不留残余冲突；
 * 7. serial.flash 在进入驱动前（beforeHardware）二次复核接管冲突（TOCTOU 拦截）；
 * 8. 不改动 shellActions 精确清单断言。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { createDeviceService } from '../host/device-service.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { createSerialFlashTool } from '../host/flash-tool.js';
import { createFlashRecordStore } from '../host/flash-records.js';
import { createPortCatalog } from '../host/port-catalog.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortStream } from '@serialport/stream';
import { SerialPortTransport } from '../host/serial-transport.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { SshConnectService } from '../host/ssh-connect.js';
import { SshCommandGuard } from '../host/ssh-command-guard.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { ClientRegistry } from '../host/client-registry.js';
import { HostEvents } from '../host/host-events.js';
import { HostAuditLog } from '../host/host-audit.js';
import { observeSessionsWithDebug } from '../host/session-observation.js';
import { actionHarness, ROOT_TOKEN } from './action-harness.mjs';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const T0 = 1_760_100_000_000;
const PROJECT_A = 'takeover-conflict-a';
const PROJECT_B = 'takeover-conflict-b';
const MAC_A = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'CC:68:C7:8D:B4:0D';
const DEVICE_A = `esp32s3:${MAC_A}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const PROBE_A = `usb-jtag:${MAC_A}`;
const PROBE_B = `usb-jtag:${MAC_B}`;
const FIRMWARE_BYTES = Buffer.from('ESP32S3-FAKE-FIRMWARE-IMAGE-FOR-PR1B');
const FIRMWARE_SHA = createHash('sha256').update(FIRMWARE_BYTES).digest('hex');

const probeOf = (mac, probeRef, extra = {}) => ({
  probeRef,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${mac}`,
  serial: mac,
  serialNumber: mac,
  mac,
  present: true,
  recognized: true,
  ...extra,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`waitUntil timed out: ${label}`);
}
const tempDirs = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

class DelayedWriteSerialPort {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.isOpen = false;
    this.handlers = new Map();
    this.written = [];
    this.callbacks = [];
    this.setCalls = [];
    DelayedWriteSerialPort.instances.push(this);
  }

  on(event, handler) {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  off(event, handler) {
    const handlers = this.handlers.get(event) ?? [];
    this.handlers.set(event, handlers.filter((entry) => entry !== handler));
  }

  open(callback) {
    this.isOpen = true;
    callback(null);
  }

  set(options, callback) {
    this.setCalls.push(options);
    callback(null);
  }

  write(data, callback) {
    this.written.push(data);
    this.callbacks.push(callback);
    return true;
  }

  flush(callback) {
    callback(null);
  }

  close(callback) {
    this.isOpen = false;
    callback(null);
    for (const handler of [...(this.handlers.get('close') ?? [])]) handler();
  }

  completeWrite(error = null) {
    const callback = this.callbacks.shift();
    assert.equal(typeof callback, 'function', 'delayed write callback must exist');
    callback(error);
  }
}

class SpySerialTransport {
  constructor() {
    this.opened = false;
    this.openCalls = 0;
    this.closed = false;
    this.writes = [];
    this.writeHook = null;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
  }

  async open() {
    this.openCalls += 1;
    this.opened = true;
  }
  async close() { this.closed = true; this.closeListener?.(); }
  async write(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const text = buf.toString('utf8');
    this.writes.push(text);
    if (typeof this.writeHook === 'function') await this.writeHook(text);
    return { bytesWritten: buf.byteLength };
  }
  async setSignals() {}
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  emitLine(line) { this.dataListener?.(Buffer.from(`${line}\n`, 'utf8')); }
}

async function createConflictHost(t, {
  probes = [probeOf(MAC_A, PROBE_A), probeOf(MAC_B, PROBE_B)],
  catalogPorts = [
    { path: 'COM10', pnpId: 'USB\\VID_10C4&PID_EA60\\UART-BOARD-A', serialNumber: 'UART-BOARD-A', kind: 'uart', chip: 'esp32s3' },
    { path: 'COM11', pnpId: 'USB\\VID_10C4&PID_EA60\\UART-BOARD-B', serialNumber: 'UART-BOARD-B', kind: 'uart', chip: 'esp32s3' },
  ],
  removeFailOnceAddress = null,
  onReadFirmware = null,
  onCatalogList = null,
  withCommandGuard = false,
  serialTransportFactory = null,
} = {}) {
  const workDir = await mkdtemp(join(tmpdir(), 'debug-takeover-conflict-'));
  tempDirs.push(workDir);
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const firmwarePath = join(workDir, 'app.bin');
  await writeFile(firmwarePath, FIRMWARE_BYTES);

  const env = {
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: home,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  const clock = { value: T0 };
  const now = () => clock.value;
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  const physicalPortLock = new PhysicalPortLock();
  const catalog = createPortCatalog({
    list: async () => {
      if (typeof onCatalogList === 'function') await onCatalogList();
      const rows = typeof catalogPorts === 'function' ? catalogPorts() : catalogPorts;
      return rows.map((port) => ({ ...port }));
    },
    minIntervalMs: 0,
    now,
  });

  const serialTransports = new Map();
  const sshFake = createFakeTerminalTransportFactory();
  let sshSeq = 0;
  const sessions = new SerialLogService({
    catalog,
    registry,
    physicalPortLock,
    now,
    createSession: (options) => {
      const transport = typeof serialTransportFactory === 'function'
        ? serialTransportFactory(options)
        : new SpySerialTransport();
      serialTransports.set(options.id, transport);
      return new SerialSession({ ...options, transport });
    },
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      now,
      humanIdleMs: 10,
      transportFactory: sshFake.factory,
    }),
    sshIdFactory: () => `conflict-ssh-${++sshSeq}`,
  });
  if (withCommandGuard) {
    sessions.setCommandGuard(new SshCommandGuard({ file: join(workDir, 'guard.json') }));
  }

  const ssh = new SshConnectService({
    keyStore: { withPrivateKey: async (_id, fn) => fn('fake-key') },
    hostKeyVerifier: { verify: async () => ({ ok: true }) },
    sessionCreator: sessions,
  });

  const flashRunnerCalls = [];
  const flashRunner = async (command, args) => {
    flashRunnerCalls.push({ command, args });
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: cc:68:c7:8d:b4:0c\nFlash size: 4MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: 'Hash of data verified.\n', stderr: '' };
  };
  let flashRecordsDoc = { version: 1, records: [] };
  const flashRecords = createFlashRecordStore({
    documentStore: {
      read: async () => flashRecordsDoc,
      write: async (doc) => { flashRecordsDoc = doc; },
    },
  });
  const baseFs = await import('node:fs/promises');
  const flashFs = onReadFirmware === null
    ? undefined
    : {
      stat: (p) => baseFs.stat(p),
      readFile: async (p) => {
        await onReadFirmware(p);
        return baseFs.readFile(p);
      },
      writeFile: (p, d) => baseFs.writeFile(p, d),
      mkdir: (p, o) => baseFs.mkdir(p, o),
      readdir: (p) => baseFs.readdir(p),
      unlink: (p) => baseFs.unlink(p),
    };
  const flash = createSerialFlashTool({
    service: sessions,
    now,
    records: flashRecords,
    processRunner: flashRunner,
    resolveEsptool: async () => ({ command: 'esptool', args: [], version: '4.7.0', supportsVerify: true }),
    ...(flashFs === undefined ? {} : { fileSystem: flashFs }),
  });

  const devices = createDeviceService({ now });
  const controlAuthorizer = createControlAuthorizer({ now });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN, now });
  const auditDocument = { version: 1, entries: [] };
  const audit = new HostAuditLog({
    documentStore: {
      read: async () => auditDocument,
      write: async (value) => {
        auditDocument.version = value.version;
        auditDocument.entries = value.entries;
      },
    },
    now,
  });

  const rawAdapters = new Set();
  const adapterFactory = (options) => {
    const expectedSerial = options?.expectedSerial ?? MAC_A;
    const raw = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: {
        ...process.env,
        ...env,
        FAKE_OPENOCD_MODE: 'normal',
        FAKE_OPENOCD_MAC: expectedSerial,
        ...(removeFailOnceAddress === null ? {} : { FAKE_REMOVE_FAIL_ONCE_ADDRESS: String(removeFailOnceAddress) }),
      },
      expectedSerial,
      adapterSerial: expectedSerial,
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

  let debugTools = null;
  const snapshotOf = (scope) => {
    let listed = [];
    try { listed = sessions.listSessions({ scope }); } catch { listed = []; }
    const observed = observeSessionsWithDebug(listed, debugTools, scope);
    return {
      sessions: observed.sessions,
      ...(observed.debugSessions === null ? {} : { debugSessions: observed.debugSessions }),
      projectKey: scope.level === 'project' ? scope.projectKey : null,
    };
  };
  const events = new HostEvents({ now, snapshot: snapshotOf });
  sessions.setEvents(events);
  debugTools = createDebugToolService({
    enabled: true,
    devices,
    serial: sessions,
    env,
    now,
    registry,
    physicalPortLock,
    clientRegistry: clients,
    controlAuthorizer,
    audit,
    events,
    enumerateProbes: async () => (typeof probes === 'function' ? probes() : probes),
    adapterFactory,
    requestTimeoutMs: 2000,
    openTimeoutMs: 8000,
    closeTimeoutMs: 500,
    sessionBudget: 4,
    portGroupBudget: 4,
  });

  const actionServices = { sessions, ssh, flash, debugTools, devices, audit, catalog };
  const harness = actionHarness({
    services: actionServices,
    clients,
    now,
    controlAuthorizer,
  });

  const tokenA = clients.register({ kind: 'mcp', projectKey: PROJECT_A, agent: 'agent-alpha' }).token;
  const tokenB = clients.register({ kind: 'mcp', projectKey: PROJECT_B, agent: 'agent-beta' }).token;

  const agentCall = (action, params = {}, { token = tokenA, projectKey = PROJECT_A, kind = 'mcp' } = {}) =>
    harness.dispatcher.dispatch(
      { action, params: { projectKey, ...params }, client: { kind, pid: 101 } },
      { token },
    );

  const humanCall = (action, params = {}) =>
    harness.dispatcher.dispatch(
      { action, params, client: { kind: 'shell', pid: 1 } },
      { token: ROOT_TOKEN },
    );

  const debug = (toolAction, params = {}, { token = tokenA, projectKey = PROJECT_A } = {}) =>
    harness.dispatcher.dispatchDebug(
      { action: toolAction, params: { projectKey, ...params }, client: { kind: 'mcp', pid: 101 } },
      { token },
    );

  const takeover = (op, sessionId, generation, requestId, extra = {}, projectKey = PROJECT_A) =>
    harness.callShell('shell.debug.takeover', {
      projectKey, op, sessionId, generation, requestId, ...extra,
    });

  const openSsh = async (params = {}, { token = tokenA, projectKey = PROJECT_A } = {}) => {
    const opened = await agentCall('ssh.open', {
      host: '192.168.1.50', user: 'dev', password: 'pw', ...params,
    }, { token, projectKey });
    assert.equal(opened.ok, true, `ssh.open failed: ${JSON.stringify(opened)}`);
    const transport = sshFake.transports[sshFake.transports.length - 1];
    return { session: opened.value.session, transport };
  };

  const openSerial = async (params = {}, { token = tokenA, projectKey = PROJECT_A } = {}) => {
    const opened = await agentCall('serial.open', params, { token, projectKey });
    assert.equal(opened.ok, true, `serial.open failed: ${JSON.stringify(opened)}`);
    const id = opened.value.session.id;
    return { session: opened.value.session, transport: serialTransports.get(id) };
  };

  const auditEntries = async () => {
    await sleep(10);
    return auditDocument.entries.slice();
  };

  t.after(async () => {
    await debugTools.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
    await sessions.dispose().catch(() => {});
  });

  return {
    workDir, firmwarePath, clock, sessions, ssh, flash, debugTools, actionServices, harness, clients,
    physicalPortLock,
    tokenA, tokenB, flashRunnerCalls, serialTransports, sshFake,
    agentCall, humanCall, debug, takeover, openSerial, openSsh, auditEntries,
  };
}

test('PR-1b 跨传输写拦截：活跃接管阻断同设备 serial/flash/SSH/新开 debug，放行只读观测，显式交还后立即解除且不自动恢复 CPU', async (t) => {
  const h = await createConflictHost(t);

  // 打开 Board A 的串口会话、同卡 SSH 通道（workspaceDevSessionId + targetDeviceId 关联同设备）与调试会话。
  const serialA = await h.openSerial({
    path: 'COM10',
    baudRate: 115200,
    targetDeviceId: DEVICE_A,
  });
  serialA.transport.emitLine('boot: ready');
  const sshA = await h.openSsh({
    workspaceDevSessionId: serialA.session.id,
    targetDeviceId: DEVICE_A,
  });
  const dbgOpen = await h.debug('debug.session', {
    action: 'open',
    deviceRef: DEVICE_A,
    probeRef: PROBE_A,
    profileRef: 'esp32s3',
    requestId: 'open-a-1',
  });
  assert.equal(dbgOpen.ok, true, JSON.stringify(dbgOpen));
  const dbgA = dbgOpen.value.session;

  // 接管前：Agent 串口写入与 SSH 写入正常。
  const preSerialWrite = await h.agentCall('serial.write', {
    devSessionId: serialA.session.id,
    data: 'ping\n',
  });
  assert.equal(preSerialWrite.ok, true, JSON.stringify(preSerialWrite));
  assert.deepEqual(serialA.transport.writes, ['ping\n']);

  const preSshWrite = await h.agentCall('ssh.write', {
    devSessionId: sshA.session.id,
    data: 'echo pre\n',
  });
  assert.equal(preSshWrite.ok, true, JSON.stringify(preSshWrite));
  const sshWritesBeforeTakeover = sshA.transport.writes.length;

  // 人工显式接管 Board A 的调试会话并显式暂停 CPU。
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'tk-acq-1', {
    handoffId: 'handoff-a-1',
    measurementPoint: 'TP_VDD',
    measurementIntent: 'measure ripple',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const haltedByHuman = await h.takeover('halt', dbgA.sessionId, dbgA.generation, 'tk-halt-1');
  assert.equal(haltedByHuman.ok, true, JSON.stringify(haltedByHuman));
  assert.equal(haltedByHuman.value.observation.cpu.state, 'halted');

  // 1) Agent serial.write 被拒（device/busy + session-taken-over + 冲突面元数据），传输零写入。
  const blockedSerialWrite = await h.agentCall('serial.write', {
    devSessionId: serialA.session.id,
    data: 'agent-blocked\n',
  });
  assert.equal(blockedSerialWrite.ok, false, JSON.stringify(blockedSerialWrite));
  assert.equal(blockedSerialWrite.error.code, 'device/busy');
  assert.equal(blockedSerialWrite.error.details.reason, 'session-taken-over');
  assert.equal(blockedSerialWrite.error.details.conflictScope, 'device');
  assert.equal(blockedSerialWrite.error.details.projectKey, PROJECT_A);
  assert.equal(blockedSerialWrite.error.details.deviceId, DEVICE_A);
  assert.equal(blockedSerialWrite.error.details.sessionId, dbgA.sessionId);
  assert.equal(blockedSerialWrite.error.details.generation, dbgA.generation);
  assert.equal(blockedSerialWrite.error.details.handoffId, 'handoff-a-1');
  assert.equal(blockedSerialWrite.error.details.takeover.active, true);
  assert.deepEqual(serialA.transport.writes, ['ping\n'], '被拦截的串口写不得触达传输层');

  // 2) Agent serial.flash（flash/erase/reset/probe）全部被拒，esptool 零调用。
  for (const [label, flashParams] of [
    ['flash', { action: 'flash', devSessionId: serialA.session.id, firmwarePath: h.firmwarePath, offset: '0x10000', sha256: FIRMWARE_SHA }],
    ['erase', { action: 'erase', devSessionId: serialA.session.id }],
    ['reset', { action: 'reset', devSessionId: serialA.session.id }],
    ['probe', { action: 'probe', devSessionId: serialA.session.id }],
  ]) {
    const blockedFlash = await h.agentCall('serial.flash', flashParams);
    assert.equal(blockedFlash.ok, false, `${label}: ${JSON.stringify(blockedFlash)}`);
    assert.equal(blockedFlash.error.code, 'device/busy', `${label}: ${JSON.stringify(blockedFlash)}`);
    assert.equal(blockedFlash.error.details.reason, 'session-taken-over', label);
    assert.equal(blockedFlash.error.details.deviceId, DEVICE_A, label);
    assert.equal(blockedFlash.error.details.sessionId, dbgA.sessionId, label);
    assert.equal(blockedFlash.error.details.generation, dbgA.generation, label);
    assert.equal(blockedFlash.executed, false, label);
    assert.equal(blockedFlash.outcome, 'not-executed', label);
  }
  assert.equal(h.flashRunnerCalls.length, 0, '接管期间 esptool 不得被拉起');

  // 3) Agent SSH 写/控制（ssh.write / ssh.exec / ssh.interrupt / ssh.resize）被拒，传输零新增写入。
  const blockedSshWrite = await h.agentCall('ssh.write', {
    devSessionId: sshA.session.id,
    data: 'reboot\n',
  });
  assert.equal(blockedSshWrite.ok, false, JSON.stringify(blockedSshWrite));
  assert.equal(blockedSshWrite.error.code, 'device/busy');
  assert.equal(blockedSshWrite.error.details.reason, 'session-taken-over');
  assert.equal(blockedSshWrite.error.details.deviceId, DEVICE_A);

  const blockedSshExec = await h.agentCall('ssh.exec', {
    devSessionId: sshA.session.id,
    command: 'ls',
    timeoutMs: 1000,
  });
  assert.equal(blockedSshExec.ok, false, JSON.stringify(blockedSshExec));
  assert.equal(blockedSshExec.error.code, 'device/busy');
  assert.equal(blockedSshExec.error.details.reason, 'session-taken-over');

  const blockedSshInterrupt = await h.agentCall('ssh.interrupt', {
    devSessionId: sshA.session.id,
  });
  assert.equal(blockedSshInterrupt.ok, false, JSON.stringify(blockedSshInterrupt));
  assert.equal(blockedSshInterrupt.error.code, 'device/busy');
  assert.equal(blockedSshInterrupt.error.details.reason, 'session-taken-over');

  const blockedSshResize = await h.agentCall('ssh.resize', {
    devSessionId: sshA.session.id,
    cols: 120,
    rows: 40,
  });
  assert.equal(blockedSshResize.ok, false, JSON.stringify(blockedSshResize));
  assert.equal(blockedSshResize.error.code, 'device/busy');
  assert.equal(blockedSshResize.error.details.reason, 'session-taken-over');
  assert.equal(sshA.transport.writes.length, sshWritesBeforeTakeover, '被拦截的 SSH 写/控制不得触达传输层');

  // 4) Agent 对同设备新开调试会话（debug_session open）被拒且明确报接管冲突。
  const blockedDebugOpen = await h.debug('debug.session', {
    action: 'open',
    deviceRef: DEVICE_A,
    probeRef: PROBE_A,
    profileRef: 'esp32s3',
    requestId: 'open-a-2-blocked',
  });
  assert.equal(blockedDebugOpen.ok, false, JSON.stringify(blockedDebugOpen));
  assert.equal(blockedDebugOpen.error.code, 'busy');
  assert.equal(blockedDebugOpen.error.details.reason, 'session-taken-over');
  assert.equal(blockedDebugOpen.error.details.conflictScope, 'device');
  assert.equal(blockedDebugOpen.error.details.projectKey, PROJECT_A);
  assert.equal(blockedDebugOpen.error.details.deviceId, DEVICE_A);
  assert.equal(blockedDebugOpen.error.details.sessionId, dbgA.sessionId);
  assert.equal(blockedDebugOpen.error.details.generation, dbgA.generation);
  assert.equal(blockedDebugOpen.executed, false);

  // 5) Agent 对同设备 serial.open / sessions.close 被拒。
  const blockedSerialOpen = await h.agentCall('serial.open', {
    path: 'COM99',
    baudRate: 115200,
    targetDeviceId: DEVICE_A,
  });
  assert.equal(blockedSerialOpen.ok, false, JSON.stringify(blockedSerialOpen));
  assert.equal(blockedSerialOpen.error.code, 'device/busy');
  assert.equal(blockedSerialOpen.error.details.reason, 'session-taken-over');

  const blockedCloseSerial = await h.agentCall('sessions.close', {
    devSessionId: serialA.session.id,
  });
  assert.equal(blockedCloseSerial.ok, false, JSON.stringify(blockedCloseSerial));
  assert.equal(blockedCloseSerial.error.code, 'device/busy');
  assert.equal(blockedCloseSerial.error.details.reason, 'session-taken-over');

  // 6) 只读观测全部放行：status / sessions.list / sessions.get / serial.read / serial.snapshot /
  //    serial.flash(plan/history/dryRun) / ssh.snapshot / ssh.read / debug.state / debug.probes /
  //    debug.capabilities / debug.control(plan)。
  assert.equal((await h.agentCall('host.status')).ok, true);
  assert.equal((await h.agentCall('sessions.list')).ok, true);
  assert.equal((await h.agentCall('sessions.get', { devSessionId: serialA.session.id })).ok, true);
  assert.equal((await h.agentCall('serial.read', { devSessionId: serialA.session.id })).ok, true);
  assert.equal((await h.agentCall('serial.snapshot', { devSessionId: serialA.session.id })).ok, true);
  const flashPlan = await h.agentCall('serial.flash', {
    action: 'plan',
    devSessionId: serialA.session.id,
    firmwarePath: h.firmwarePath,
    offset: '0x10000',
    sha256: FIRMWARE_SHA,
  });
  assert.equal(flashPlan.ok, true, `flash plan should be read-only: ${JSON.stringify(flashPlan)}`);
  const flashDryRun = await h.agentCall('serial.flash', {
    action: 'flash',
    dryRun: true,
    devSessionId: serialA.session.id,
    firmwarePath: h.firmwarePath,
    offset: '0x10000',
    sha256: FIRMWARE_SHA,
  });
  assert.equal(flashDryRun.ok, true, `flash dryRun should be read-only: ${JSON.stringify(flashDryRun)}`);
  assert.equal((await h.agentCall('serial.flash', { action: 'history' })).ok, true);
  assert.equal((await h.agentCall('ssh.snapshot', { devSessionId: sshA.session.id })).ok, true);
  assert.equal((await h.agentCall('ssh.read', { devSessionId: sshA.session.id })).ok, true);
  assert.equal((await h.debug('debug.session', { action: 'state', devSessionId: dbgA.sessionId })).ok, true);
  assert.equal((await h.debug('debug.session', { action: 'probes' })).ok, true);
  assert.equal((await h.debug('debug.session', { action: 'capabilities' })).ok, true);
  assert.equal((await h.debug('debug.control', { action: 'plan', devSessionId: dbgA.sessionId })).ok, true);

  // 7) 人类壳终端输入（verified root+shell）不受 Agent 接管写拦截影响。
  const humanSerialWrite = await h.humanCall('serial.write', {
    devSessionId: serialA.session.id,
    data: 'human-ok\n',
  });
  assert.equal(humanSerialWrite.ok, true, JSON.stringify(humanSerialWrite));
  assert.deepEqual(serialA.transport.writes, ['ping\n', 'human-ok\n']);

  const humanSshWrite = await h.humanCall('ssh.write', {
    devSessionId: sshA.session.id,
    data: 'whoami\n',
  });
  assert.equal(humanSshWrite.ok, true, JSON.stringify(humanSshWrite));
  // 等待 SSH 人类输入仲裁保持窗口（10ms）过期：此时仍在调试接管期内，Agent SSH 写仍应因 session-taken-over 被拒。
  await sleep(30);
  const stillBlockedSsh = await h.agentCall('ssh.write', {
    devSessionId: sshA.session.id,
    data: 'still-blocked-ssh\n',
  });
  assert.equal(stillBlockedSsh.ok, false, JSON.stringify(stillBlockedSsh));
  assert.equal(stillBlockedSsh.error.code, 'device/busy');
  assert.equal(stillBlockedSsh.error.details.reason, 'session-taken-over');

  // 8) 审计记录落盘了拦截记录且未泄露写入明文。
  const blockedAudits = (await h.auditEntries()).filter(
    (entry) => entry.outcome === 'blocked' && entry.details?.reason === 'session-taken-over',
  );
  assert.ok(blockedAudits.length >= 4, `应记录跨传输接管拦截审计，收到 ${blockedAudits.length}`);
  assert.equal(JSON.stringify(blockedAudits).includes('agent-blocked'), false, '审计不得记录串口写入内容');
  assert.equal(JSON.stringify(blockedAudits).includes('reboot'), false, '审计不得记录 SSH 写入内容');

  // 9) 显式 release 交还后：立即解除拦截，且 CPU 仍保持 halted（绝不自动恢复 CPU）。
  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'tk-rel-1', {
    handoffId: 'handoff-a-1',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.value.takeoverActive, false);
  assert.equal(released.value.observation.cpu.state, 'halted', '显式交还不得自动恢复 CPU');

  const postSerialWrite = await h.agentCall('serial.write', {
    devSessionId: serialA.session.id,
    data: 'after-release\n',
  });
  assert.equal(postSerialWrite.ok, true, JSON.stringify(postSerialWrite));
  assert.equal(serialA.transport.writes.includes('after-release\n'), true);

  const postFlashProbe = await h.agentCall('serial.flash', {
    action: 'probe',
    devSessionId: serialA.session.id,
  });
  assert.equal(postFlashProbe.ok, true, JSON.stringify(postFlashProbe));
  assert.ok(h.flashRunnerCalls.length >= 1, '交还后烧录探测可正常执行');

  const postSshWrite = await h.agentCall('ssh.write', {
    devSessionId: sshA.session.id,
    data: 'echo ok\n',
  });
  assert.equal(postSshWrite.ok, true, JSON.stringify(postSshWrite));

  const postSshInterrupt = await h.agentCall('ssh.interrupt', {
    devSessionId: sshA.session.id,
  });
  assert.equal(postSshInterrupt.ok, true, JSON.stringify(postSshInterrupt));

  // 交还后原调试会话仍打开，此时再开第二条调试会话应走普通 resource-in-use 而非 session-taken-over。
  const openWhileStillOpen = await h.debug('debug.session', {
    action: 'open',
    deviceRef: DEVICE_A,
    probeRef: PROBE_A,
    profileRef: 'esp32s3',
    requestId: 'open-a-2-blocked',
  });
  assert.equal(openWhileStillOpen.ok, false);
  assert.equal(openWhileStillOpen.error.code, 'busy');
  assert.notEqual(openWhileStillOpen.error.details.reason, 'session-taken-over');

  // 关闭原调试会话后，复用之前因接管被拒的 requestId 重新打开也应成功。
  const closedDbg = await h.debug('debug.session', {
    action: 'close',
    devSessionId: dbgA.sessionId,
  });
  assert.equal(closedDbg.ok, true, JSON.stringify(closedDbg));
  const reopened = await h.debug('debug.session', {
    action: 'open',
    deviceRef: DEVICE_A,
    probeRef: PROBE_A,
    profileRef: 'esp32s3',
    requestId: 'open-a-2-blocked',
  });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
});

test('PR-1b 多板隔离：仅锁 Board A 冲突面，Board B 串口/烧录/SSH/调试与无关 SSH 主机全部不受影响', async (t) => {
  const h = await createConflictHost(t);

  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const serialB = await h.openSerial({ path: 'COM11', baudRate: 115200, targetDeviceId: DEVICE_B });
  const sshA = await h.openSsh({ workspaceDevSessionId: serialA.session.id, targetDeviceId: DEVICE_A });
  const sshB = await h.openSsh({ workspaceDevSessionId: serialB.session.id, targetDeviceId: DEVICE_B });
  const sshUnrelated = await h.openSsh({ host: '192.168.1.99', user: 'ops', password: 'pw' });

  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'multi-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'multi-acq-a');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  // Board A 被拦截。
  const blockedA = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'blocked-a\n' });
  assert.equal(blockedA.ok, false);
  assert.equal(blockedA.error.code, 'device/busy');
  assert.equal(blockedA.error.details.reason, 'session-taken-over');

  const blockedSshA = await h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'blocked\n' });
  assert.equal(blockedSshA.ok, false);
  assert.equal(blockedSshA.error.details.reason, 'session-taken-over');

  // Board B 全部操作放行：串口写、烧录探测、SSH 写、新开调试会话与调试控制。
  const writeB = await h.agentCall('serial.write', { devSessionId: serialB.session.id, data: 'hello-b\n' });
  assert.equal(writeB.ok, true, JSON.stringify(writeB));
  assert.deepEqual(serialB.transport.writes, ['hello-b\n']);

  const flashB = await h.agentCall('serial.flash', { action: 'probe', devSessionId: serialB.session.id });
  assert.equal(flashB.ok, true, JSON.stringify(flashB));
  assert.equal(h.flashRunnerCalls.length, 1);

  const sshWriteB = await h.agentCall('ssh.write', { devSessionId: sshB.session.id, data: 'echo b\n' });
  assert.equal(sshWriteB.ok, true, JSON.stringify(sshWriteB));

  const openB = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_B, probeRef: PROBE_B, profileRef: 'esp32s3', requestId: 'multi-open-b',
  });
  assert.equal(openB.ok, true, JSON.stringify(openB));
  const dbgB = openB.value.session;

  const resumeB = await h.debug('debug.control', {
    action: 'resume', devSessionId: dbgB.sessionId, requestId: 'multi-resume-b',
  });
  assert.equal(resumeB.ok, true, JSON.stringify(resumeB));

  // 无关联设备的普通 SSH 主机完全不受影响。
  const sshUnrelatedWrite = await h.agentCall('ssh.write', {
    devSessionId: sshUnrelated.session.id,
    data: 'uname -a\n',
  });
  assert.equal(sshUnrelatedWrite.ok, true, JSON.stringify(sshUnrelatedWrite));
});

test('PR-1b 间接设备归属关联：workspaceDevSessionId、复合 PnP 接口身份与 probeRef 别名均命中接管冲突面', async (t) => {
  const compositeMi00 = 'USB\\VID_303A&PID_1001&MI_00\\COMP-BOARD-A';
  const compositeParent = 'USB\\VID_303A&PID_1001\\COMP-PARENT-A';
  let activeProbeList = [
    probeOf(MAC_A, PROBE_A, {
      parentPnpId: compositeParent,
      serialInterfaceId: compositeMi00,
    }),
    probeOf(MAC_B, PROBE_B),
  ];
  const h = await createConflictHost(t, {
    probes: () => activeProbeList,
    catalogPorts: [
      { path: 'COM12', kind: 'uart', chip: 'esp32s3' },
      { path: 'COM13', pnpId: compositeMi00, serialNumber: 'COMP-SN-A', kind: 'usb-serial', chip: 'esp32s3' },
    ],
  });

  // 1) 无显式 targetDeviceId 的串口会话 sW，通过 workspaceDevSessionId 与调试会话 + SSH 会话同卡绑定。
  const serialW = await h.openSerial({ path: 'COM12', baudRate: 115200 });
  const sshW = await h.openSsh({ workspaceDevSessionId: serialW.session.id });

  const openA = await h.debug('debug.session', {
    action: 'open',
    deviceRef: DEVICE_A,
    probeRef: PROBE_A,
    profileRef: 'esp32s3',
    workspaceDevSessionId: serialW.session.id,
    requestId: 'indirect-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'indirect-acq-a');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  // 同 workspace 的 serial.write 与 ssh.write 被拒。
  const blockedW = await h.agentCall('serial.write', { devSessionId: serialW.session.id, data: 'w\n' });
  assert.equal(blockedW.ok, false, JSON.stringify(blockedW));
  assert.equal(blockedW.error.code, 'device/busy');
  assert.equal(blockedW.error.details.reason, 'session-taken-over');

  const blockedSshW = await h.agentCall('ssh.write', { devSessionId: sshW.session.id, data: 'w\n' });
  assert.equal(blockedSshW.ok, false, JSON.stringify(blockedSshW));
  assert.equal(blockedSshW.error.code, 'device/busy');
  assert.equal(blockedSshW.error.details.reason, 'session-taken-over');

  // 通过 Windows 复合设备 PnP 接口（MI_00）关联到同一块板的 serial.open 被拒并明确报 session-taken-over（而非普通 port/busy）。
  const blockedP = await h.agentCall('serial.open', {
    path: 'COM13',
    baudRate: 115200,
    stableId: compositeMi00,
  });
  assert.equal(blockedP.ok, false, JSON.stringify(blockedP));
  assert.equal(blockedP.error.code, 'device/busy');
  assert.equal(blockedP.error.details.reason, 'session-taken-over');

  // 即使不传 stableId 仅按 COM13 路径打开，也可经端口目录补齐复合 PnP 身份命中接管冲突面。
  const blockedPByPathOnly = await h.agentCall('serial.open', {
    path: 'COM13',
    baudRate: 115200,
  });
  assert.equal(blockedPByPathOnly.ok, false, JSON.stringify(blockedPByPathOnly));
  assert.equal(blockedPByPathOnly.error.code, 'device/busy');
  assert.equal(blockedPByPathOnly.error.details.reason, 'session-taken-over');

  // 切换枚举返回同一块板的 usb-serial:COM7 别名探针，新开 debug_session 仍命中接管冲突面。
  activeProbeList = [
    {
      ...probeOf(MAC_A, 'usb-serial:COM7'),
      kind: 'usb-serial-function',
      locator: 'COM7',
      parentPnpId: compositeParent,
      serialInterfaceId: compositeMi00,
    },
    probeOf(MAC_B, PROBE_B),
  ];
  const blockedAliasOpen = await h.debug('debug.session', {
    action: 'open',
    deviceRef: DEVICE_A,
    probeRef: 'usb-serial:COM7',
    profileRef: 'esp32s3',
    requestId: 'indirect-alias-open',
  });
  assert.equal(blockedAliasOpen.ok, false, JSON.stringify(blockedAliasOpen));
  assert.equal(blockedAliasOpen.error.code, 'busy');
  assert.equal(blockedAliasOpen.error.details.reason, 'session-taken-over');
});

test('PR-1b 跨项目脱敏 + 交还失败保持拦截 + 关闭换代清除旧冲突', async (t) => {
  const h = await createConflictHost(t, { removeFailOnceAddress: '0x40375500' });

  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });

  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'xproj-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const secretHandoff = 'handoff-secret-project-a';
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'xproj-acq-a', {
    handoffId: secretHandoff,
    measurementPoint: 'SECRET_TP_9',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  // 1) 跨项目 debug_session open 被拒且不泄露 Project A 的项目名/会话/handoffId/测点。
  const crossOpen = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'xproj-open-b',
  }, { token: h.tokenB, projectKey: PROJECT_B });
  assert.equal(crossOpen.ok, false, JSON.stringify(crossOpen));
  assert.equal(crossOpen.error.code, 'busy');
  assert.equal(crossOpen.error.details.reason, 'session-taken-over');
  assert.equal(crossOpen.error.details.crossProject, true);
  const crossOpenJson = JSON.stringify(crossOpen);
  for (const secret of [PROJECT_A, dbgA.sessionId, secretHandoff, 'SECRET_TP_9']) {
    assert.equal(crossOpenJson.includes(secret), false, `跨项目 debug open 不得泄露 ${secret}: ${crossOpenJson}`);
  }

  // 2) 跨项目 serial.open / ssh.open 显式指向同物理设备也被拒且严格脱敏。
  const crossSerialOpen = await h.agentCall('serial.open', {
    path: 'COM98',
    baudRate: 115200,
    targetDeviceId: DEVICE_A,
  }, { token: h.tokenB, projectKey: PROJECT_B });
  assert.equal(crossSerialOpen.ok, false, JSON.stringify(crossSerialOpen));
  assert.equal(crossSerialOpen.error.code, 'device/busy');
  assert.equal(crossSerialOpen.error.details.reason, 'session-taken-over');
  assert.equal(crossSerialOpen.error.details.crossProject, true);
  const crossSerialJson = JSON.stringify(crossSerialOpen);
  for (const secret of [PROJECT_A, dbgA.sessionId, secretHandoff, 'SECRET_TP_9']) {
    assert.equal(crossSerialJson.includes(secret), false, `跨项目 serial.open 拦截不得泄露 ${secret}: ${crossSerialJson}`);
  }

  const crossSshOpen = await h.agentCall('ssh.open', {
    host: '192.168.1.51',
    user: 'dev',
    password: 'pw',
    targetDeviceId: DEVICE_A,
  }, { token: h.tokenB, projectKey: PROJECT_B });
  assert.equal(crossSshOpen.ok, false, JSON.stringify(crossSshOpen));
  assert.equal(crossSshOpen.error.code, 'device/busy');
  assert.equal(crossSshOpen.error.details.reason, 'session-taken-over');
  assert.equal(crossSshOpen.error.details.crossProject, true);
  const crossSshJson = JSON.stringify(crossSshOpen);
  for (const secret of [PROJECT_A, dbgA.sessionId, secretHandoff, 'SECRET_TP_9']) {
    assert.equal(crossSshJson.includes(secret), false, `跨项目 ssh.open 拦截不得泄露 ${secret}: ${crossSshJson}`);
  }

  // 3) 设置临时断点后首次 release 清理失败：接管仍保持有效，串口写继续被拦截。
  const setTemp = await h.takeover('breakpoint_temp_set', dbgA.sessionId, dbgA.generation, 'xproj-bp-1', {
    address: '0x40375500',
  });
  assert.equal(setTemp.ok, true, JSON.stringify(setTemp));

  const failedRelease = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'xproj-rel-fail', {
    handoffId: secretHandoff,
  });
  assert.equal(failedRelease.ok, false, JSON.stringify(failedRelease));
  assert.equal(failedRelease.error.code, 'state_unknown');

  const stillBlocked = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'still-blocked\n' });
  assert.equal(stillBlocked.ok, false);
  assert.equal(stillBlocked.error.code, 'device/busy');
  assert.equal(stillBlocked.error.details.reason, 'session-taken-over');

  // 重试 release 成功后，立即解除拦截。
  const retryRelease = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'xproj-rel-ok', {
    handoffId: secretHandoff,
  });
  assert.equal(retryRelease.ok, true, JSON.stringify(retryRelease));

  const unblocked = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'unblocked\n' });
  assert.equal(unblocked.ok, true, JSON.stringify(unblocked));

  // 4) 再次接管后直接关闭调试会话并重开新代次（未接管），旧代次接管不残留冲突。
  const acq2 = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'xproj-acq-2');
  assert.equal(acq2.ok, true);
  const closedByTakeover = await h.takeover('close', dbgA.sessionId, dbgA.generation, 'xproj-close-2');
  assert.equal(closedByTakeover.ok, true, JSON.stringify(closedByTakeover));

  const openGen2 = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'xproj-open-gen2',
  });
  assert.equal(openGen2.ok, true, JSON.stringify(openGen2));
  assert.equal(openGen2.value.session.generation, dbgA.generation + 1);

  const gen2Write = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'gen2-ok\n' });
  assert.equal(gen2Write.ok, true, JSON.stringify(gen2Write));
});

test('PR-1b 烧录 TOCTOU 守卫：serial.flash 读取固件期间若人工接管，beforeHardware 在启动 esptool 前阻断', async (t) => {
  let injectTakeover = null;
  const h = await createConflictHost(t, {
    onReadFirmware: async () => {
      if (typeof injectTakeover === 'function') {
        const fn = injectTakeover;
        injectTakeover = null;
        await fn();
      }
    },
  });

  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'toctou-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  // 在 flash-tool 读取固件文件期间切入人工接管。
  injectTakeover = async () => {
    const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'toctou-acq-1');
    assert.equal(acquired.ok, true, JSON.stringify(acquired));
  };

  const flashed = await h.agentCall('serial.flash', {
    action: 'flash',
    devSessionId: serialA.session.id,
    firmwarePath: h.firmwarePath,
    offset: '0x10000',
    sha256: FIRMWARE_SHA,
  });
  assert.equal(flashed.ok, false, JSON.stringify(flashed));
  assert.equal(flashed.error.code, 'device/busy');
  assert.equal(flashed.error.details.reason, 'session-taken-over');
  assert.equal(flashed.executed, false);
  assert.equal(flashed.outcome, 'not-executed');
  assert.equal(h.flashRunnerCalls.length, 0, 'TOCTOU 拦截后不得启动 esptool');
});

test('PR-1b P1 回归-1 串口排队写 TOCTOU：首笔挂起时第二笔入队后人工接管，出队前同步复核阻断第二笔且零发送', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const serialB = await h.openSerial({ path: 'COM11', baudRate: 115200, targetDeviceId: DEVICE_B });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'p1-ser-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  serialA.transport.writeHook = async (text) => {
    if (text === 'one\n') {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
  };

  // 首笔进入 transport.write 挂起，第二笔进入 SerialLogService 写队列等待。
  const firstPending = h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'one\n' });
  await firstStarted.promise;
  const secondPending = h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'two\n' });
  await sleep(15);

  // 第二笔已在队列中等待时人工完成接管，随后放行首笔。
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'p1-ser-acq-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  releaseFirst.resolve();

  const [firstResult, secondResult] = await Promise.all([firstPending, secondPending]);
  assert.equal(firstResult.ok, true, `已交给驱动的首笔正常完成: ${JSON.stringify(firstResult)}`);
  assert.equal(secondResult.ok, false, `排队的第二笔必须在出队提交前被接管复核拦截: ${JSON.stringify(secondResult)}`);
  assert.equal(secondResult.error.code, 'device/busy');
  assert.equal(secondResult.error.details.reason, 'session-taken-over');
  assert.equal(secondResult.error.details.deviceId, DEVICE_A);
  assert.equal(secondResult.error.details.sessionId, dbgA.sessionId);
  assert.equal(secondResult.error.details.generation, dbgA.generation);
  assert.deepEqual(serialA.transport.writes, ['one\n'], '第二笔必须零发送');

  const blockedAudits = (await h.auditEntries()).filter(
    (entry) => entry.action === 'serial.write' && entry.outcome === 'blocked'
      && entry.code === 'device/busy' && entry.details?.reason === 'session-taken-over',
  );
  assert.ok(blockedAudits.length >= 1, '排队的第二笔被拦截后必须落 blocked 审计');

  // 接管期间人类输入与异板写入均放行。
  assert.equal((await h.humanCall('serial.write', { devSessionId: serialA.session.id, data: 'human\n' })).ok, true);
  assert.equal((await h.agentCall('serial.write', { devSessionId: serialB.session.id, data: 'board-b\n' })).ok, true);

  // 显式交还后新请求立即可用。
  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'p1-ser-rel-1');
  assert.equal(released.ok, true, JSON.stringify(released));
  const afterRelease = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'three\n' });
  assert.equal(afterRelease.ok, true, JSON.stringify(afterRelease));
  assert.deepEqual(serialA.transport.writes, ['one\n', 'human\n', 'three\n']);
});

test('PR-1b P1 回归-2 SSH 仲裁排队写 TOCTOU：首笔挂起时第二笔 ssh.write 与 ssh.exec 进仲裁后人工接管，获租约后零发送', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const serialB = await h.openSerial({ path: 'COM11', baudRate: 115200, targetDeviceId: DEVICE_B });
  const sshA = await h.openSsh({ workspaceDevSessionId: serialA.session.id, targetDeviceId: DEVICE_A });
  const sshB = await h.openSsh({ workspaceDevSessionId: serialB.session.id, targetDeviceId: DEVICE_B });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'p1-ssh-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const origWrite = sshA.transport.write.bind(sshA.transport);
  sshA.transport.write = async (data) => {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    if (text === 'ssh-one\n') {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
    return origWrite(data);
  };

  // 首笔占住仲裁并在 transport.write 挂起，第二笔 ssh.write 与第三笔 ssh.exec 在仲裁队列等待。
  const firstPending = h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'ssh-one\n' });
  await firstStarted.promise;
  const secondPending = h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'ssh-two\n' });
  const execPending = h.agentCall('ssh.exec', { devSessionId: sshA.session.id, command: 'echo ssh-three', timeoutMs: 1000 });
  await sleep(15);

  // 接管成功后放行首笔。
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'p1-ssh-acq-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  releaseFirst.resolve();

  const [firstResult, secondResult, execResult] = await Promise.all([firstPending, secondPending, execPending]);
  assert.equal(firstResult.ok, true, `首笔 SSH 写正常完成: ${JSON.stringify(firstResult)}`);
  assert.equal(secondResult.ok, false, `排队的第二笔 ssh.write 必须被拦截: ${JSON.stringify(secondResult)}`);
  assert.equal(secondResult.error.code, 'device/busy');
  assert.equal(secondResult.error.details.reason, 'session-taken-over');
  assert.equal(secondResult.error.details.deviceId, DEVICE_A);
  assert.equal(execResult.ok, false, `排队的 ssh.exec 必须被拦截: ${JSON.stringify(execResult)}`);
  assert.equal(execResult.error.code, 'device/busy');
  assert.equal(execResult.error.details.reason, 'session-taken-over');

  const sentText = sshA.transport.writes.map((chunk) => Buffer.from(chunk).toString('utf8')).join('');
  assert.equal(sentText.includes('ssh-one\n'), true);
  assert.equal(sentText.includes('ssh-two'), false, `第二笔 ssh.write 必须零发送，收到: ${JSON.stringify(sentText)}`);
  assert.equal(sentText.includes('ssh-three'), false, `排队的 ssh.exec 必须零发送，收到: ${JSON.stringify(sentText)}`);

  const blockedAudits = (await h.auditEntries()).filter(
    (entry) => (entry.action === 'ssh.write' || entry.action === 'ssh.exec')
      && entry.outcome === 'blocked' && entry.code === 'device/busy'
      && entry.details?.reason === 'session-taken-over',
  );
  assert.equal(blockedAudits.length, 2, `排队的 ssh.write 与 ssh.exec 均须记 blocked 审计，实际 ${blockedAudits.length}`);

  // 接管期间人类 SSH 输入与异板 SSH 写入放行。
  assert.equal((await h.humanCall('ssh.write', { devSessionId: sshA.session.id, data: 'human-ssh\n' })).ok, true);
  assert.equal((await h.agentCall('ssh.write', { devSessionId: sshB.session.id, data: 'board-b-ssh\n' })).ok, true);
  await sleep(30);

  // 显式交还后新 SSH 请求立即可用（证明仲裁租约未死锁）。
  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'p1-ssh-rel-1');
  assert.equal(released.ok, true, JSON.stringify(released));
  const afterRelease = await h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'ssh-four\n' });
  assert.equal(afterRelease.ok, true, JSON.stringify(afterRelease));
});

test('PR-1b P1 回归-3 同工作区串口枚举后打开 TOCTOU：目录枚举挂起期间人工接管，恢复后零打开且清理占位', async (t) => {
  let discoverGate = null;
  let discoverEntered = null;
  const h = await createConflictHost(t, {
    onCatalogList: async () => {
      if (discoverEntered !== null) {
        const enter = discoverEntered;
        discoverEntered = null;
        enter.resolve();
      }
      if (discoverGate !== null) {
        const gate = discoverGate;
        discoverGate = null;
        await gate.promise;
      }
    },
  });

  // 先打开 Board A 调试会话（此时未接管）。
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'p1-open-dbg-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  // 带同设备 + 同工作区发起 serial.open，在 SerialLogService 目录枚举处挂起。
  discoverEntered = Promise.withResolvers();
  discoverGate = Promise.withResolvers();
  const enteredPromise = discoverEntered.promise;
  const gateToRelease = discoverGate;
  const openSerialPending = h.agentCall('serial.open', {
    path: 'COM10',
    baudRate: 115200,
    targetDeviceId: DEVICE_A,
    workspaceDevSessionId: dbgA.sessionId,
  });
  await enteredPromise;

  // 目录枚举挂起期间人工接管 Board A，然后恢复枚举。
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'p1-open-acq-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  gateToRelease.resolve();

  const openSerialResult = await openSerialPending;
  assert.equal(openSerialResult.ok, false, `枚举结束后必须在打开前被接管复核拦截: ${JSON.stringify(openSerialResult)}`);
  assert.equal(openSerialResult.error.code, 'device/busy');
  assert.equal(openSerialResult.error.details.reason, 'session-taken-over');
  assert.equal(openSerialResult.error.details.deviceId, DEVICE_A);
  assert.equal(openSerialResult.error.details.sessionId, dbgA.sessionId);
  assert.equal(openSerialResult.error.details.generation, dbgA.generation);

  // 串口 transport 必须零打开，且失败不残留会话或物理端口占位。
  for (const transport of h.serialTransports.values()) {
    assert.equal(transport.opened, false, '被接管拦截的 serial.open 不得打开底层串口 transport');
  }
  const listedDuringTakeover = await h.agentCall('sessions.list');
  assert.equal(listedDuringTakeover.ok, true);
  assert.equal(
    listedDuringTakeover.value.sessions.filter((entry) => entry.sessionType === 'serial').length,
    0,
    '被拦截的 serial.open 不得在注册表残留串口会话',
  );

  const blockedAudits = (await h.auditEntries()).filter(
    (entry) => entry.action === 'serial.open' && entry.outcome === 'blocked'
      && entry.code === 'device/busy' && entry.details?.reason === 'session-taken-over',
  );
  assert.ok(blockedAudits.length >= 1, '枚举后被拦截的 serial.open 必须记录 blocked 审计');

  // 接管期间异板 Board B 串口打开不受影响。
  const openBoardB = await h.agentCall('serial.open', {
    path: 'COM11',
    baudRate: 115200,
    targetDeviceId: DEVICE_B,
  });
  assert.equal(openBoardB.ok, true, JSON.stringify(openBoardB));

  // 显式交还后同工作区再次打开 COM10 成功（证明之前失败未残留任何占位或锁）。
  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'p1-open-rel-1');
  assert.equal(released.ok, true, JSON.stringify(released));
  const reopenedSerialA = await h.agentCall('serial.open', {
    path: 'COM10',
    baudRate: 115200,
    targetDeviceId: DEVICE_A,
    workspaceDevSessionId: dbgA.sessionId,
  });
  assert.equal(reopenedSerialA.ok, true, `交还后应能正常打开串口且无残留占位: ${JSON.stringify(reopenedSerialA)}`);
});

test('PR-1b P1-1a 回归：serial.open 会话内部第二次目录枚举期间接管，transport.open 前同步复核零打开并清理占位', async (t) => {
  let listCount = 0;
  let secondDiscoverEntered = null;
  let secondDiscoverGate = null;
  const h = await createConflictHost(t, {
    onCatalogList: async () => {
      listCount += 1;
      if (listCount === 2 && secondDiscoverEntered !== null) {
        const entered = secondDiscoverEntered;
        secondDiscoverEntered = null;
        entered.resolve();
        const gate = secondDiscoverGate;
        secondDiscoverGate = null;
        await gate.promise;
      }
    },
  });

  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'p1-1a-dbg-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  // 第一次目录枚举在 SerialLogService.#openOnce 放行，第二次在 SerialSession.open()->#resolveTarget 处挂起。
  secondDiscoverEntered = Promise.withResolvers();
  secondDiscoverGate = Promise.withResolvers();
  const enteredPromise = secondDiscoverEntered.promise;
  const gateToRelease = secondDiscoverGate;

  const openSerialPending = h.agentCall('serial.open', {
    path: 'COM10',
    baudRate: 115200,
    targetDeviceId: DEVICE_A,
    workspaceDevSessionId: dbgA.sessionId,
  });
  await enteredPromise;

  // 在会话内部第二次目录枚举期间人工接管，再放行枚举。
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'p1-1a-acq-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  gateToRelease.resolve();

  const openSerialResult = await openSerialPending;
  assert.equal(openSerialResult.ok, false, `第二次枚举后 transport.open 前必须被接管复核拦截: ${JSON.stringify(openSerialResult)}`);
  assert.equal(openSerialResult.error.code, 'device/busy');
  assert.equal(openSerialResult.error.details.reason, 'session-taken-over');
  assert.equal(openSerialResult.error.details.deviceId, DEVICE_A);
  assert.equal(openSerialResult.error.details.sessionId, dbgA.sessionId);
  assert.equal(openSerialResult.error.details.generation, dbgA.generation);

  for (const transport of h.serialTransports.values()) {
    assert.equal(transport.openCalls, 0, '被接管拦截的 serial.open 必须零 transport.open');
    assert.equal(transport.opened, false);
  }
  const listed = await h.agentCall('sessions.list');
  assert.equal(listed.ok, true);
  assert.equal(
    listed.value.sessions.filter((entry) => entry.sessionType === 'serial').length,
    0,
    '失败后不得残留串口会话或占位',
  );
  const blockedAudits = (await h.auditEntries()).filter(
    (entry) => entry.action === 'serial.open' && entry.outcome === 'blocked'
      && entry.code === 'device/busy' && entry.details?.reason === 'session-taken-over',
  );
  assert.ok(blockedAudits.length >= 1, '必须记录 blocked 审计');

  // 交还后同工作区重新打开 COM10 正常成功（确认无残留锁/占位）。
  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'p1-1a-rel-1');
  assert.equal(released.ok, true, JSON.stringify(released));
  const reopened = await h.agentCall('serial.open', {
    path: 'COM10',
    baudRate: 115200,
    targetDeviceId: DEVICE_A,
    workspaceDevSessionId: dbgA.sessionId,
  });
  assert.equal(reopened.ok, true, `交还后应可正常打开串口: ${JSON.stringify(reopened)}`);
});

test('PR-1b P1-1b 回归：sessions.retry 在 error 后重试目录枚举期间接管，零 transport.open、保留 error、交还后可重试', async (t) => {
  const defaultPorts = [
    { path: 'COM10', pnpId: 'USB\\VID_10C4&PID_EA60\\UART-BOARD-A', serialNumber: 'UART-BOARD-A', kind: 'uart', chip: 'esp32s3' },
    { path: 'COM11', pnpId: 'USB\\VID_10C4&PID_EA60\\UART-BOARD-B', serialNumber: 'UART-BOARD-B', kind: 'uart', chip: 'esp32s3' },
  ];
  let currentPorts = defaultPorts;
  let retryDiscoverEntered = null;
  let retryDiscoverGate = null;
  const h = await createConflictHost(t, {
    catalogPorts: () => currentPorts,
    onCatalogList: async () => {
      if (retryDiscoverEntered !== null) {
        const entered = retryDiscoverEntered;
        retryDiscoverEntered = null;
        entered.resolve();
        const gate = retryDiscoverGate;
        retryDiscoverGate = null;
        await gate.promise;
      }
    },
  });

  // 打开短 absenceTimeoutMs 串口会话与同板调试会话。
  const serialA = await h.openSerial({
    path: 'COM10',
    baudRate: 115200,
    targetDeviceId: DEVICE_A,
    absenceTimeoutMs: 30,
    reconnectDelaysMs: [10],
  });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'p1-1b-dbg-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  // 触发设备离线并等待短 absenceTimeoutMs 将串口会话置入 error 态。
  currentPorts = [defaultPorts[1]];
  serialA.transport.errorListener?.(new Error('device unplugged'));
  for (let i = 0; i < 40; i += 1) {
    const info = await h.agentCall('sessions.get', { devSessionId: serialA.session.id });
    if (info.ok && info.value.session.state === 'error') break;
    await sleep(15);
  }
  const beforeRetry = await h.agentCall('sessions.get', { devSessionId: serialA.session.id });
  assert.equal(beforeRetry.ok, true);
  assert.equal(beforeRetry.value.session.state, 'error', `串口会话应处于 error 态: ${JSON.stringify(beforeRetry)}`);

  // 设备恢复在线，在 sessions.retry 的目录枚举处挂起并切入人工接管。
  currentPorts = defaultPorts;
  const openCallsBeforeRetry = serialA.transport.openCalls;
  retryDiscoverEntered = Promise.withResolvers();
  retryDiscoverGate = Promise.withResolvers();
  const enteredPromise = retryDiscoverEntered.promise;
  const gateToRelease = retryDiscoverGate;

  const retryPending = h.agentCall('sessions.retry', { devSessionId: serialA.session.id });
  await enteredPromise;

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'p1-1b-acq-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  gateToRelease.resolve();

  const retryResult = await retryPending;
  assert.equal(retryResult.ok, false, `retry 在枚举后 transport.open 前必须被接管复核拦截: ${JSON.stringify(retryResult)}`);
  assert.equal(retryResult.error.code, 'device/busy');
  assert.equal(retryResult.error.details.reason, 'session-taken-over');
  assert.equal(retryResult.error.details.deviceId, DEVICE_A);
  assert.equal(retryResult.error.details.sessionId, dbgA.sessionId);
  assert.equal(retryResult.error.details.generation, dbgA.generation);
  assert.equal(serialA.transport.openCalls, openCallsBeforeRetry, '被拦截的 sessions.retry 必须零新增 transport.open');

  // 被拦截后会话必须保留在 error 态（不卡在 opening 也不丢失），且记录 blocked 审计。
  const afterBlockedRetry = await h.agentCall('sessions.get', { devSessionId: serialA.session.id });
  assert.equal(afterBlockedRetry.ok, true);
  assert.equal(afterBlockedRetry.value.session.state, 'error', '被接管拦截的 retry 必须保留 error 态');
  const blockedAudits = (await h.auditEntries()).filter(
    (entry) => entry.action === 'sessions.retry' && entry.outcome === 'blocked'
      && entry.code === 'device/busy' && entry.details?.reason === 'session-taken-over',
  );
  assert.ok(blockedAudits.length >= 1, '被拦截的 sessions.retry 必须记录 blocked 审计');

  // 显式交还后再次 sessions.retry 成功恢复到 open 态。
  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'p1-1b-rel-1');
  assert.equal(released.ok, true, JSON.stringify(released));
  const retryAfterRelease = await h.agentCall('sessions.retry', { devSessionId: serialA.session.id });
  assert.equal(retryAfterRelease.ok, true, `交还后 sessions.retry 应正常成功: ${JSON.stringify(retryAfterRelease)}`);
  assert.equal(retryAfterRelease.value.session.state, 'open');
  assert.equal(serialA.transport.openCalls, openCallsBeforeRetry + 1);
});

test('PR-1b P1-2 回归：启用 SshCommandGuard 时，ssh.exec 外部复核与延后写入间完成接管，rm -rf / 不得发 0x03 且报接管冲突', async (t) => {
  const h = await createConflictHost(t, { withCommandGuard: true });
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const sshA = await h.openSsh({ workspaceDevSessionId: serialA.session.id, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'p1-2-dbg-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const sshSession = h.sessions.getSshTerminalSession(sshA.session.id, {
    scope: { level: 'project', projectKey: PROJECT_A },
  });
  assert.ok(sshSession !== null);

  // 在 exec 外部复核（terminal-wait:551）与延后 session.write 之间确定性切入接管并等接管生效。
  const writesBefore = sshA.transport.writes.length;
  const origSessionWrite = sshSession.write.bind(sshSession);
  let injected = false;
  sshSession.write = async (data, options) => {
    if (!injected) {
      injected = true;
      const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'p1-2-acq-1');
      assert.equal(acquired.ok, true, JSON.stringify(acquired));
      assert.equal(h.debugTools.hasActiveTakeover(), true);
    }
    return origSessionWrite(data, options);
  };

  const execResult = await h.agentCall('ssh.exec', {
    devSessionId: sshA.session.id,
    command: 'rm -rf /',
    timeoutMs: 1000,
  });

  assert.equal(execResult.ok, false, JSON.stringify(execResult));
  assert.equal(execResult.error.code, 'device/busy', `接管生效后必须返回 device/busy 而非 terminal/command-blocked: ${JSON.stringify(execResult)}`);
  assert.equal(execResult.error.details.reason, 'session-taken-over');
  assert.equal(execResult.error.details.deviceId, DEVICE_A);
  assert.equal(execResult.error.details.sessionId, dbgA.sessionId);
  assert.equal(execResult.error.details.generation, dbgA.generation);
  assert.equal(sshA.transport.writes.length, writesBefore, '接管生效后命令守卫分支不得向传输发送 0x03 或任何字节');

  const blockedAudits = (await h.auditEntries()).filter(
    (entry) => entry.action === 'ssh.exec' && entry.outcome === 'blocked'
      && entry.code === 'device/busy' && entry.details?.reason === 'session-taken-over',
  );
  assert.ok(blockedAudits.length >= 1, '被接管拦截的 ssh.exec 必须记录 blocked 审计');
});

async function debugObservationOf(h, sessionId) {
  const listed = await h.agentCall('sessions.list');
  assert.equal(listed.ok, true, JSON.stringify(listed));
  return listed.value.debugSessions.find((entry) => entry.sessionId === sessionId) ?? null;
}

test('item 253 静稳可观测（串口）：接管时首笔在途不得显示已静稳，结算后转静稳，拦截与多板隔离保持', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const serialB = await h.openSerial({ path: 'COM11', baudRate: 115200, targetDeviceId: DEVICE_B });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-ser-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  // 异板首笔同样在途：只影响异板自身，不得混入 Board A 的接管静稳判断。
  const bStarted = Promise.withResolvers();
  const bRelease = Promise.withResolvers();
  serialB.transport.writeHook = async (text) => {
    if (text === 'b-one\n') {
      bStarted.resolve();
      await bRelease.promise;
    }
  };
  const bPending = h.agentCall('serial.write', { devSessionId: serialB.session.id, data: 'b-one\n' });
  await bStarted.promise;

  // Board A 首笔进入 transport.write 挂起（已接受未结算）。
  const aStarted = Promise.withResolvers();
  const aRelease = Promise.withResolvers();
  serialA.transport.writeHook = async (text) => {
    if (text === 'a-one\n') {
      aStarted.resolve();
      await aRelease.promise;
    }
  };
  const aPending = h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'a-one\n' });
  await aStarted.promise;

  // 接管时已有首笔操作在途：接管成功，但观测必须如实暴露待完成操作，不得显示静稳。
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-ser-acq-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.equal(acquired.value.observation.takeover.acceptedOperations.state, 'pending');
  assert.equal(acquired.value.takeover.acceptedOperations.state, 'pending');
  assert.equal(acquired.value.observation.takeover.settled, false);

  const observedDuring = await debugObservationOf(h, dbgA.sessionId);
  assert.ok(observedDuring !== null);
  assert.equal(observedDuring.takeover.active, true);
  assert.equal(observedDuring.takeover.settled, false);
  assert.equal(observedDuring.takeover.acceptedOperations.state, 'pending');
  assert.equal(observedDuring.takeover.acceptedOperations.settled, false);
  assert.equal(observedDuring.takeover.acceptedOperations.pending, 1, '只计 Board A 本板在途，不混入 Board B');
  assert.equal(observedDuring.takeover.acceptedOperations.unsettled.length, 1);
  assert.equal(observedDuring.takeover.acceptedOperations.unsettled[0].kind, 'serial.write');
  assert.equal(observedDuring.takeover.acceptedOperations.source, 'host-accepted-operation-ledger');
  assert.ok(Number.isFinite(observedDuring.takeover.acceptedOperations.observedAt));
  assert.equal(observedDuring.takeover.acceptedOperations.observedAt > 0, true);

  // 同一接管不放行新的冲突写入（零发送）；异板写入不受影响。
  const blocked = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'a-blocked\n' });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.error.code, 'device/busy');
  assert.equal(blocked.error.details.reason, 'session-taken-over');
  assert.equal(serialA.transport.writes.includes('a-blocked\n'), false, '接管期间新的冲突写入不得发送');
  assert.equal(serialA.transport.writes.includes('a-one\n'), true, '已提交的首笔操作保留自然完成，不强制取消');

  // 首笔正常结算后转为静稳（全部结算且有新鲜可核验证据）。
  aRelease.resolve();
  const aResult = await aPending;
  assert.equal(aResult.ok, true, JSON.stringify(aResult));
  const observedSettled = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(observedSettled.takeover.settled, true);
  assert.equal(observedSettled.takeover.acceptedOperations.state, 'settled');
  assert.equal(observedSettled.takeover.acceptedOperations.settled, true);
  assert.equal(observedSettled.takeover.acceptedOperations.pending, 0);
  assert.deepEqual(observedSettled.takeover.acceptedOperations.unsettled, []);
  assert.equal(observedSettled.takeover.acceptedOperations.source, 'host-accepted-operation-ledger');
  assert.ok(Number.isFinite(observedSettled.takeover.acceptedOperations.observedAt));
  assert.equal(observedSettled.stale, false);
  assert.equal(observedSettled.link.state, 'online');

  // Board B 的在途操作仍不受 Board A 接管/静稳影响，且自然完成。
  assert.equal(serialB.transport.writes.includes('b-one\n'), true);
  bRelease.resolve();
  const bResult = await bPending;
  assert.equal(bResult.ok, true, JSON.stringify(bResult));

  // 观测陈旧时即使台账无待办也不得报静稳。
  h.clock.value += 6_000;
  const observedStale = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(observedStale.stale, true);
  assert.equal(observedStale.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observedStale.takeover.acceptedOperations.settled, null);
  assert.notEqual(observedStale.takeover.settled, true);

  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-ser-rel-1');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 253 静稳可观测（SSH）：首笔 SSH 写在途不得显示已静稳，本地流接受后仍未证实且新写入仍被拦截', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const sshA = await h.openSsh({ workspaceDevSessionId: serialA.session.id, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-ssh-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const origWrite = sshA.transport.write.bind(sshA.transport);
  sshA.transport.write = async (data) => {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    if (text === 'ssh-one\n') {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
    return origWrite(data);
  };

  const firstPending = h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'ssh-one\n' });
  await firstStarted.promise;

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-ssh-acq-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const observedDuring = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(observedDuring.takeover.settled, false);
  assert.equal(observedDuring.takeover.acceptedOperations.state, 'pending');
  assert.equal(observedDuring.takeover.acceptedOperations.pending, 1);
  assert.equal(observedDuring.takeover.acceptedOperations.unsettled[0].kind, 'ssh.write');

  // 同一接管不放行新的冲突 SSH 写入。
  const blocked = await h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'ssh-blocked\n' });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.error.code, 'device/busy');
  assert.equal(blocked.error.details.reason, 'session-taken-over');

  releaseFirst.resolve();
  const firstResult = await firstPending;
  assert.equal(firstResult.ok, true, JSON.stringify(firstResult));
  const sentText = sshA.transport.writes.map((chunk) => Buffer.from(chunk).toString('utf8')).join('');
  assert.equal(sentText.includes('ssh-one\n'), true);
  assert.equal(sentText.includes('ssh-blocked'), false);

  // 同一接管仍拦截新的冲突写入（本地流已接受，但远端执行尚未证实）。
  const blockedAfterLocal = await h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'ssh-blocked-2\n' });
  assert.equal(blockedAfterLocal.ok, false, JSON.stringify(blockedAfterLocal));
  assert.equal(blockedAfterLocal.error.code, 'device/busy');

  // SSH PTY 的 stream.write 回调只证明本地流接受，不代表远端命令已结束：保持未证实，不得静稳。
  const observedAfterLocal = await debugObservationOf(h, dbgA.sessionId);
  assert.notEqual(observedAfterLocal.takeover.settled, true);
  assert.notEqual(observedAfterLocal.takeover.acceptedOperations.state, 'settled');
  assert.equal(observedAfterLocal.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observedAfterLocal.takeover.acceptedOperations.settled, null);
  assert.equal(observedAfterLocal.takeover.acceptedOperations.pending, 1);
  assert.equal(observedAfterLocal.takeover.acceptedOperations.unsettled[0].kind, 'ssh.write');
  assert.equal(observedAfterLocal.takeover.acceptedOperations.unsettled[0].phase, 'unconfirmed');
  assert.equal(observedAfterLocal.takeover.acceptedOperations.unsettled[0].evidence, 'local-stream-accepted');
  assert.equal(observedAfterLocal.takeover.acceptedOperations.reason, 'device-execution-unverified');
});

test('item 253 P1 静稳可观测（生产 SerialPortTransport）：驱动写回调未返回前不得静稳，回调成功后转静稳', async (t) => {
  DelayedWriteSerialPort.instances.length = 0;
  const h = await createConflictHost(t, {
    serialTransportFactory: (options) => new SerialPortTransport({
      path: options.path,
      baudRate: options.baudRate ?? 115200,
      SerialPortClass: DelayedWriteSerialPort,
    }),
  });
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-prod-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;
  const portA = DelayedWriteSerialPort.instances.find((port) => port.options.path === 'COM10');
  assert.ok(portA, 'production SerialPortTransport must create the fake port');

  // 生产 transport 在驱动回调前就返回 bytesWritten，动作也返回成功；台账不得因此销账。
  const firstWrite = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'prod-one\n' });
  assert.equal(firstWrite.ok, true, JSON.stringify(firstWrite));
  assert.equal(firstWrite.value.bytesWritten, 9);
  assert.equal(portA.callbacks.length, 1, 'driver write callback must still be pending');

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-prod-acq-1');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.notEqual(acquired.value.takeover.settled, true);
  assert.notEqual(acquired.value.takeover.acceptedOperations.state, 'settled');

  const observedPending = await debugObservationOf(h, dbgA.sessionId);
  assert.notEqual(observedPending.takeover.settled, true);
  assert.notEqual(observedPending.takeover.acceptedOperations.state, 'settled');
  assert.equal(observedPending.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observedPending.takeover.acceptedOperations.settled, null);
  assert.equal(observedPending.takeover.acceptedOperations.pending, 1);
  assert.equal(observedPending.takeover.acceptedOperations.unsettled[0].kind, 'serial.write');
  assert.equal(observedPending.takeover.acceptedOperations.unsettled[0].phase, 'awaiting-transport');
  assert.equal(observedPending.takeover.acceptedOperations.unsettled[0].evidence, 'local-request');
  assert.equal(observedPending.takeover.acceptedOperations.reason, 'transport-confirmation-pending');

  // 接管仍然阻断新的冲突写入，且不触达底层端口。
  const blocked = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'prod-blocked\n' });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.error.code, 'device/busy');
  assert.equal(portA.written.length, 1, 'blocked write must not reach the port');

  // 只有驱动写回调成功确认后，操作才结算，观测才允许显示已静稳。
  portA.completeWrite(null);
  await sleep(0);
  const observedSettled = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(observedSettled.takeover.settled, true);
  assert.equal(observedSettled.takeover.acceptedOperations.state, 'settled');
  assert.equal(observedSettled.takeover.acceptedOperations.settled, true);
  assert.equal(observedSettled.takeover.acceptedOperations.evidence, 'transport-confirmed');
  assert.equal(observedSettled.takeover.acceptedOperations.pending, 0);
  assert.deepEqual(observedSettled.takeover.acceptedOperations.unsettled, []);
  assert.equal(observedSettled.link.state, 'online');
  assert.equal(observedSettled.stale, false);

  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-prod-rel-1');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 253 P1 静稳可观测（生产 SerialPortTransport 回调晚失败）：失败后不得显示已静稳', async (t) => {
  DelayedWriteSerialPort.instances.length = 0;
  const h = await createConflictHost(t, {
    serialTransportFactory: (options) => new SerialPortTransport({
      path: options.path,
      baudRate: options.baudRate ?? 115200,
      SerialPortClass: DelayedWriteSerialPort,
    }),
  });
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-prod-fail-open',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;
  const portA = DelayedWriteSerialPort.instances.find((port) => port.options.path === 'COM10');

  const write = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'late-fail\n' });
  assert.equal(write.ok, true, JSON.stringify(write));
  assert.equal(portA.callbacks.length, 1);

  // 驱动在动作返回后才报告写失败：会话仍在线新鲜，但台账必须保留失败证据，不得报静稳。
  portA.completeWrite(new Error('driver write failed late'));
  await sleep(0);

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-prod-fail-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const observed = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(observed.link.state, 'online');
  assert.equal(observed.stale, false);
  assert.notEqual(observed.takeover.settled, true);
  assert.notEqual(observed.takeover.acceptedOperations.state, 'settled');
  assert.equal(observed.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observed.takeover.acceptedOperations.settled, null);
  assert.equal(observed.takeover.acceptedOperations.pending, 1);
  assert.equal(observed.takeover.acceptedOperations.unsettled[0].kind, 'serial.write');
  assert.equal(observed.takeover.acceptedOperations.unsettled[0].phase, 'failed');
  assert.equal(observed.takeover.acceptedOperations.unsettled[0].evidence, 'transport-failed');
  assert.equal(observed.takeover.acceptedOperations.reason, 'session/write-failed');

  const blocked = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'after-fail\n' });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.error.code, 'device/busy');
  assert.equal(portA.written.length, 1);

  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-prod-fail-rel');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 253 P1 静稳可观测（SSH 长命令）：命令提交后仍执行不得静稳，哨兵返回后才静稳', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const sshA = await h.openSsh({ workspaceDevSessionId: serialA.session.id, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-ssh-exec-open',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const execPending = h.agentCall('ssh.exec', {
    devSessionId: sshA.session.id,
    command: 'sleep 30',
    sentinel: 'item253ok',
    timeoutMs: 5000,
  });
  await waitUntil(() => sshA.transport.writtenText().includes('sleep 30'), 'ssh.exec command submitted to transport');

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-ssh-exec-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const observedRunning = await debugObservationOf(h, dbgA.sessionId);
  assert.notEqual(observedRunning.takeover.settled, true);
  assert.equal(observedRunning.takeover.acceptedOperations.state, 'pending');
  assert.equal(observedRunning.takeover.acceptedOperations.pending, 1);
  assert.equal(observedRunning.takeover.acceptedOperations.unsettled[0].kind, 'ssh.exec');
  assert.equal(observedRunning.takeover.acceptedOperations.unsettled[0].phase, 'active');

  const blocked = await h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'blocked-during-exec\n' });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.error.code, 'device/busy');

  // 远端命令看到完成哨兵并回到提示符后，动作成功且设备执行完成证据成立。
  sshA.transport.emitData('output line\r\n__DSH_EXEC_item253ok_0__\r\n');
  const execResult = await execPending;
  assert.equal(execResult.ok, true, JSON.stringify(execResult));
  assert.equal(execResult.value.completion, 'sentinel');

  const observedSettled = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(observedSettled.takeover.settled, true);
  assert.equal(observedSettled.takeover.acceptedOperations.state, 'settled');
  assert.equal(observedSettled.takeover.acceptedOperations.evidence, 'device-executed');
  assert.equal(observedSettled.takeover.acceptedOperations.pending, 0);
  assert.deepEqual(observedSettled.takeover.acceptedOperations.unsettled, []);

  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-ssh-exec-rel');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 253 P1 静稳可观测（SSH 长命令超时）：动作超时后远端命令仍可能执行，不得销账报静稳', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const sshA = await h.openSsh({ workspaceDevSessionId: serialA.session.id, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-ssh-timeout-open',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const execPending = h.agentCall('ssh.exec', {
    devSessionId: sshA.session.id,
    command: 'sleep 300',
    sentinel: 'item253to',
    timeoutMs: 150,
  });
  await waitUntil(() => sshA.transport.writtenText().includes('sleep 300'), 'ssh.exec command submitted to transport');

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-ssh-timeout-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const execResult = await execPending;
  assert.equal(execResult.ok, false, JSON.stringify(execResult));
  assert.equal(execResult.error.code, 'ssh/exec-timeout');

  // 超时只代表 Host 不再等待；远端命令可能仍在执行，观测必须保持未证实而不是静稳。
  const observedAfterTimeout = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(observedAfterTimeout.link.state, 'online');
  assert.equal(observedAfterTimeout.stale, false);
  assert.notEqual(observedAfterTimeout.takeover.settled, true);
  assert.equal(observedAfterTimeout.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observedAfterTimeout.takeover.acceptedOperations.settled, null);
  assert.equal(observedAfterTimeout.takeover.acceptedOperations.pending, 1);
  assert.equal(observedAfterTimeout.takeover.acceptedOperations.unsettled[0].kind, 'ssh.exec');
  assert.equal(observedAfterTimeout.takeover.acceptedOperations.unsettled[0].phase, 'failed');
  assert.equal(observedAfterTimeout.takeover.acceptedOperations.reason, 'ssh/exec-timeout');

  const blocked = await h.agentCall('ssh.write', { devSessionId: sshA.session.id, data: 'after-timeout\n' });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.error.code, 'device/busy');

  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-ssh-timeout-rel');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 253 P1 台账溢出缺口：无关设备 1024 条未确认操作不得让 A 设备的旧失败证据变回已静稳', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const serialB = await h.openSerial({ path: 'COM11', baudRate: 115200, targetDeviceId: DEVICE_B });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-overflow-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-overflow-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  const targetA = { projectKey: PROJECT_A, targetDeviceId: DEVICE_A, sessionId: serialA.session.id };
  const failedA = h.debugTools.trackAcceptedOperation(targetA, {
    kind: 'serial.write', action: 'serial.write', sessionId: serialA.session.id,
  });
  assert.ok(failedA !== null && typeof failedA === 'object');
  failedA.fail('driver-write-failed', 'transport-failed');

  const beforeOverflow = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(beforeOverflow.takeover.acceptedOperations.state, 'unknown');
  assert.equal(beforeOverflow.takeover.acceptedOperations.settled, null);
  assert.equal(beforeOverflow.takeover.acceptedOperations.pending, 1);
  assert.equal(beforeOverflow.takeover.acceptedOperations.reason, 'driver-write-failed');

  // 无关设备 B 持续新增未确认记录，超过 1024 条上限后会把 A 的旧记录挤出数组。
  const targetB = { projectKey: PROJECT_B, targetDeviceId: DEVICE_B, sessionId: serialB.session.id };
  for (let index = 0; index < 1024; index += 1) {
    const operationB = h.debugTools.trackAcceptedOperation(targetB, {
      kind: 'serial.write', action: 'serial.write', sessionId: serialB.session.id,
    });
    assert.ok(operationB !== null && typeof operationB === 'object', `B operation ${index} tracked`);
    operationB.unconfirm('device-execution-unverified', 'local-stream-accepted');
  }

  // 旧记录被淘汰后不得无证据转回 settled：受影响设备 A 必须因持久缺口保持 unknown。
  const afterOverflow = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(afterOverflow.link.state, 'online');
  assert.equal(afterOverflow.stale, false);
  assert.notEqual(afterOverflow.takeover.settled, true);
  assert.notEqual(afterOverflow.takeover.acceptedOperations.state, 'settled');
  assert.equal(afterOverflow.takeover.acceptedOperations.state, 'unknown');
  assert.equal(afterOverflow.takeover.acceptedOperations.settled, null);
  assert.equal(afterOverflow.takeover.acceptedOperations.pending, 0);
  assert.equal(afterOverflow.takeover.acceptedOperations.reason, 'accepted-operation-ledger-overflow');
  assert.equal(afterOverflow.takeover.acceptedOperations.gap.reason, 'accepted-operation-ledger-overflow');
  assert.equal(afterOverflow.takeover.acceptedOperations.gap.scope, 'target');
  assert.ok(afterOverflow.takeover.acceptedOperations.gap.count >= 1);

  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-overflow-rel');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 253 P1 台账溢出缺口：并发 1025 条同设备在途记录淘汰最旧项后仍保持 unknown', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-concurrent-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;
  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-concurrent-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  const targetA = { projectKey: PROJECT_A, targetDeviceId: DEVICE_A, sessionId: serialA.session.id };
  const handles = [];
  for (let index = 0; index < 1025; index += 1) {
    const operation = h.debugTools.trackAcceptedOperation(targetA, {
      kind: 'serial.write', action: 'serial.write', sessionId: serialA.session.id,
    });
    assert.ok(operation !== null && typeof operation === 'object', `A operation ${index} tracked`);
    handles.push(operation);
  }
  assert.equal(handles.length, 1025);

  // 仍在途记录被淘汰不能被当作已结算：缺口命中后仍是 unknown，而不是 settled。
  const observed = await debugObservationOf(h, dbgA.sessionId);
  assert.notEqual(observed.takeover.settled, true);
  assert.equal(observed.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observed.takeover.acceptedOperations.settled, null);
  assert.equal(observed.takeover.acceptedOperations.pending, 1024, '有界台账只保留 1024 条记录');
  assert.equal(observed.takeover.acceptedOperations.reason, 'accepted-operation-ledger-overflow');
  assert.equal(observed.takeover.acceptedOperations.gap.scope, 'target');

  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-concurrent-rel');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 253 P1 台账记账异常与未知范围留缺口，不得显示已静稳', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-errtrack-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  // trackAcceptedOperation 抛错时 beginAcceptedOperation 必须留下同类设备缺口。
  const originalDebugTools = h.actionServices.debugTools;
  h.actionServices.debugTools = {
    ...originalDebugTools,
    trackAcceptedOperation: () => { throw new Error('ledger write unavailable'); },
  };
  const write = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'ledger-gap\n' });
  assert.equal(write.ok, true, JSON.stringify(write));
  h.actionServices.debugTools = originalDebugTools;

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-errtrack-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const observed = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(observed.link.state, 'online');
  assert.equal(observed.stale, false);
  assert.notEqual(observed.takeover.settled, true);
  assert.equal(observed.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observed.takeover.acceptedOperations.settled, null);
  assert.equal(observed.takeover.acceptedOperations.pending, 0);
  assert.equal(observed.takeover.acceptedOperations.reason, 'accepted-operation-ledger-write-failed');
  assert.equal(observed.takeover.acceptedOperations.gap.scope, 'target');
  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-errtrack-rel');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 253 P1 台账未知目标范围留全局缺口，不得显示已静稳', async (t) => {
  const h = await createConflictHost(t);
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i253-unknown-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  // 无法定位受影响设备的记账请求必须留下全局未知缺口而非静默忽略。
  assert.equal(h.debugTools.trackAcceptedOperation({}, { kind: 'serial.write', action: 'serial.write' }), null);

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i253-unknown-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const observed = await debugObservationOf(h, dbgA.sessionId);
  assert.notEqual(observed.takeover.settled, true);
  assert.equal(observed.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observed.takeover.acceptedOperations.settled, null);
  assert.equal(observed.takeover.acceptedOperations.reason, 'accepted-operation-ledger-target-unknown');
  assert.equal(observed.takeover.acceptedOperations.gap.scope, 'global');
  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i253-unknown-rel');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 258: 生产 SerialPortTransport 待确认上限溢出后保持未知，迟到回调不得误报静稳', async (t) => {
  DelayedWriteSerialPort.instances.length = 0;
  const h = await createConflictHost(t, {
    serialTransportFactory: (options) => new SerialPortTransport({
      path: options.path,
      baudRate: options.baudRate ?? 115200,
      SerialPortClass: DelayedWriteSerialPort,
    }),
  });
  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i258-overflow-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;
  const portA = DelayedWriteSerialPort.instances.find((port) => port.options.path === 'COM10');
  assert.ok(portA, 'production SerialPortTransport must create the fake port');

  // 513 笔均低于上层 acceptedOperations 的 1024 上限，先触发 SerialPortTransport 自身 512 独立上限溢出。
  for (let i = 0; i < 513; i += 1) {
    const write = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'x' });
    assert.equal(write.ok, true, JSON.stringify(write));
  }
  assert.equal(portA.callbacks.length, 513);

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i258-overflow-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const observedOverflow = await debugObservationOf(h, dbgA.sessionId);
  assert.notEqual(observedOverflow.takeover.settled, true);
  assert.equal(observedOverflow.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observedOverflow.takeover.acceptedOperations.settled, null);
  assert.equal(observedOverflow.takeover.acceptedOperations.reason, 'session/write-unconfirmed');

  // 全部驱动写回调（含被淘汰的第 1 笔迟到回调）事后成功返回，仍不得抹掉未知风险状态。
  while (portA.callbacks.length > 0) portA.completeWrite(null);
  await sleep(0);

  const observedAfterLateCallbacks = await debugObservationOf(h, dbgA.sessionId);
  assert.notEqual(observedAfterLateCallbacks.takeover.settled, true);
  assert.equal(observedAfterLateCallbacks.takeover.acceptedOperations.state, 'unknown');
  assert.equal(observedAfterLateCallbacks.takeover.acceptedOperations.settled, null);
  assert.equal(observedAfterLateCallbacks.takeover.acceptedOperations.pending, 1);
  assert.equal(observedAfterLateCallbacks.takeover.acceptedOperations.unsettled[0].phase, 'failed');
  assert.equal(observedAfterLateCallbacks.takeover.acceptedOperations.unsettled[0].evidence, 'transport-failed');
  assert.equal(observedAfterLateCallbacks.takeover.acceptedOperations.reason, 'session/write-unconfirmed');

  const released = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i258-overflow-rel');
  assert.equal(released.ok, true, JSON.stringify(released));
});

test('item 273 P1: 背压未提交拒写（单次/1025连续/满账本）不污染接管账本，已提交失败仍保留未知', async (t) => {
  function createStreamBinding() {
    const pendingWrites = [];
    let writeCalls = 0;
    return {
      pendingWrites,
      get writeCalls() {
        return writeCalls;
      },
      async open() {
        return {
          isOpen: true,
          async close() {},
          async read() {
            return new Promise(() => {});
          },
          write(buffer) {
            writeCalls += 1;
            return new Promise((resolve, reject) => {
              pendingWrites.push({ buffer, resolve, reject });
            });
          },
          async update() {},
          async set() {},
          async get() {
            return { cts: false, dsr: false, dcd: false };
          },
          async flush() {},
          async drain() {},
        };
      },
    };
  }

  const bindingA = createStreamBinding();
  const bindingB = createStreamBinding();
  let portA = null;
  let portB = null;
  const h = await createConflictHost(t, {
    serialTransportFactory: (options) => {
      if (options.path === 'COM10') {
        return new SerialPortTransport({
          path: options.path,
          baudRate: options.baudRate ?? 115200,
          portFactory: (portOptions) => {
            portA = new SerialPortStream({ ...portOptions, binding: bindingA });
            return portA;
          },
        });
      }
      return new SerialPortTransport({
        path: options.path,
        baudRate: options.baudRate ?? 115200,
        maxPendingWrites: 1024,
        maxInFlightWrites: 1024,
        portFactory: (portOptions) => {
          portB = new SerialPortStream({ ...portOptions, binding: bindingB });
          return portB;
        },
      });
    },
  });

  const serialA = await h.openSerial({ path: 'COM10', baudRate: 115200, targetDeviceId: DEVICE_A });
  const serialB = await h.openSerial({ path: 'COM11', baudRate: 115200, targetDeviceId: DEVICE_B });
  const openA = await h.debug('debug.session', {
    action: 'open', deviceRef: DEVICE_A, probeRef: PROBE_A, profileRef: 'esp32s3', requestId: 'i273-bp-open-a',
  });
  assert.equal(openA.ok, true, JSON.stringify(openA));
  const dbgA = openA.value.session;

  const chunk4k = 'A'.repeat(4096);
  for (let i = 0; i < 16; i += 1) {
    const write = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: chunk4k });
    assert.equal(write.ok, true, JSON.stringify(write));
  }
  assert.equal(bindingA.writeCalls, 1);
  assert.equal(portA.writableNeedDrain, true);

  // 单次背压拒写 + 连续 1025 次拒写：均必须保留 DriverBackpressure / submitted=false 且不进入接管账本。
  for (let i = 0; i < 1026; i += 1) {
    const rejected = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: chunk4k });
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.error?.code, 'session/write-failed');
    assert.equal(rejected.error?.details?.cause, 'DriverBackpressure');
    assert.equal(rejected.error?.details?.limitKind, 'stream-high-watermark');
    assert.equal(rejected.error?.details?.submitted, false);
  }
  assert.equal(bindingA.writeCalls, 1);

  // 在 Board B 上再挂满 1008 笔真实已接受操作（16 + 1008 = 1024，acceptedOperations 恰好满账本）。
  for (let i = 0; i < 1008; i += 1) {
    const write = await h.agentCall('serial.write', { devSessionId: serialB.session.id, data: 'b' });
    assert.equal(write.ok, true, JSON.stringify(write));
  }
  assert.ok(portB);

  // 满账本下再次触发 Board A 背压拒写：不得挤掉任何已接受操作，也不得产生账本溢出缺口。
  const rejectedAtFull = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: chunk4k });
  assert.equal(rejectedAtFull.ok, false, JSON.stringify(rejectedAtFull));
  assert.equal(rejectedAtFull.error?.code, 'session/write-failed');
  assert.equal(rejectedAtFull.error?.details?.cause, 'DriverBackpressure');
  assert.equal(rejectedAtFull.error?.details?.submitted, false);

  // 排空 A 与 B 全部真实已提交写入。
  while (bindingA.pendingWrites.length > 0) {
    bindingA.pendingWrites.shift().resolve();
    await sleep(0);
  }
  while (bindingB.pendingWrites.length > 0) {
    bindingB.pendingWrites.shift().resolve();
    await sleep(0);
  }
  await sleep(0);

  // 确认下一笔正常写入可成功并使 Board A 回到 settled=true、pending=0、无溢出缺口。
  const nextWrite = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'ok' });
  assert.equal(nextWrite.ok, true, JSON.stringify(nextWrite));
  bindingA.pendingWrites.shift().resolve();
  await sleep(0);

  const acquired = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i273-bp-acq');
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const settledObs = await debugObservationOf(h, dbgA.sessionId);
  assert.equal(settledObs.takeover.settled, true, JSON.stringify(settledObs.takeover));
  assert.equal(settledObs.takeover.acceptedOperations.state, 'settled');
  assert.equal(settledObs.takeover.acceptedOperations.pending, 0);
  assert.equal(settledObs.takeover.acceptedOperations.gap, undefined);

  const released1 = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i273-bp-rel-1');
  assert.equal(released1.ok, true, JSON.stringify(released1));

  // 对照：实际已提交给驱动后再失败，仍必须保持 unknown / pending=1。
  const failingWrite = await h.agentCall('serial.write', { devSessionId: serialA.session.id, data: 'boom' });
  assert.equal(failingWrite.ok, true, JSON.stringify(failingWrite));
  bindingA.pendingWrites.shift().reject(new Error('driver write failed after submit'));
  await sleep(0);

  const acquired2 = await h.takeover('acquire', dbgA.sessionId, dbgA.generation, 'i273-bp-acq-2');
  assert.equal(acquired2.ok, true, JSON.stringify(acquired2));
  const failedObs = await debugObservationOf(h, dbgA.sessionId);
  assert.notEqual(failedObs.takeover.settled, true);
  assert.equal(failedObs.takeover.acceptedOperations.state, 'unknown');
  assert.equal(failedObs.takeover.acceptedOperations.settled, null);
  assert.equal(failedObs.takeover.acceptedOperations.pending, 1);
  assert.equal(failedObs.takeover.acceptedOperations.unsettled[0].phase, 'failed');
  assert.equal(failedObs.takeover.acceptedOperations.unsettled[0].evidence, 'transport-failed');

  const released2 = await h.takeover('release', dbgA.sessionId, dbgA.generation, 'i273-bp-rel-2');
  assert.equal(released2.ok, true, JSON.stringify(released2));
});

test('PR-1b 契约不漂移：shellActions 精确清单保持不变', () => {
  const { dispatcher } = actionHarness();
  assert.deepEqual(dispatcher.shellActions(), [
    'shell.ports',
    'devices.list',
    'devices.state',
    'projects.list',
    'projects.create',
    'projects.delete',
    'projects.rename',
    'serial.configure',
    'shell.ssh.profiles',
    'shell.ssh.guard',
    'sessions.persistent.rounds',
    'sessions.persistent.timeline',
    'sessions.persistent.topic.create',
    'shell.debug.takeover',
  ]);
});
