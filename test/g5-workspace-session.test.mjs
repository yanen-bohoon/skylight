/**
 * G5 补充验收：Rune 单卡工作区（统一会话）
 *
 * - 同一工作区卡片关联 SSH 构建机（executionHost）+ 串口目标板（targetDevice）+ Debug 旁观
 *   （role:'debug'）+ 烧录与证据（flash record / timeline / audit / archive evidenceRef）同卡；
 * - 某通道断线/关闭不牵连其他通道（SSH 断不影响串口采集；debug 断开不杀串口会话）；
 * - 重开后游标/归档 evidenceRef 解析一致；关闭的会话/工作区不可复活；
 * - 项目隔离与未授权错误码不漂移。
 *
 * 只走生产组合根与隔离替身（假串口/假 SSH PTY/模拟 OpenOCD/假 esptool 进程）；不接真机、不烧录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex, evidenceRefProblem } from '../host/devsession-contract.js';
import { resolveScope } from '../host/project-scope.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';
import { installFlashGrantFixture } from './flash-grant-fixture.mjs';
import { actionHarness } from './action-harness.mjs';
import { seedHostDeviceAccess } from './device-access-fixture.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const ROOT_TOKEN = Buffer.alloc(32, 9).toString('base64url');
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const BOARD = `esp32s3:${MAC}`;
const DEVICE_ID = 'G5DEV01';
const PROBE_REF = `usb-jtag:${MAC}`;
const PROJECT = 'g5-card-project';
const PROJECT_B = 'g5-card-other';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const FIRMWARE = Buffer.from('g5-firmware-image');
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
  emitClose() { this.closed = true; this.closeListener?.(); }
}

function createCatalog() {
  return { ports: [{ path: 'COM7', pnpId: DEVICE_ID }], async list() { return this.ports; } };
}

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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

function flashProcessRunner() {
  return async (_command, args) => {
    if (args.includes('chip_id')) return { exitCode: 0, stdout: 'Chip is ESP32-S3 (QFN56) (revision v0.2)\n', stderr: '' };
    if (args.includes('write_flash')) return { exitCode: 0, stdout: 'Wrote 16 bytes\nHash of data verified.\n', stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

async function createCardStack(t) {
  const workDir = mkdtempSync(join(tmpdir(), 'g5-card-'));
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const clock = { value: T0 };
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  const serialTransports = [];
  const sshFake = createFakeTerminalTransportFactory();
  const rawAdapters = new Set();
  const adapterState = { created: 0 };
  const adapterFactory = () => {
    adapterState.created += 1;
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
    catalog: createCatalog(),
    transportFactory: () => {
      const transport = new FakeSerialTransport();
      serialTransports.push(transport);
      return transport;
    },
    sshTransportFactory: sshFake.factory,
    registry,
    debugAdapterFactory: adapterFactory,
    debugEnumerateProbes: async () => [{
      probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
      serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
    }],
    flashToolOptions: { processRunner: flashProcessRunner(), fileSystem: flashFileSystem },
  });
  await seedHostDeviceAccess(root, PROJECT, [{
    probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
    serial: MAC, serialNumber: MAC, mac: MAC,
  }]);
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const harness = actionHarness({ services: root, clients, now: () => clock.value });
  const token = clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const tokenB = clients.register({ kind: 'mcp', projectKey: PROJECT_B }).token;
  const grantFixture = installFlashGrantFixture(root, { projectKey: PROJECT });
  t.after(async () => {
    await root.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  });
  const call = (action, params = {}, { token: useToken = token, client = { kind: 'shell', pid: 42 } } = {}) => harness.dispatcher.dispatch(
    { action, params: { projectKey: PROJECT, ...params }, client },
    { token: useToken },
  );
  const callDebug = (action, params = {}, { token: useToken = token, operationId } = {}) => harness.dispatcher.dispatchDebug(
    { action, params: { projectKey: PROJECT, ...params }, client: { kind: 'mcp', pid: 71 } },
    { token: useToken, ...(operationId === undefined ? {} : { operationId }) },
  );
  return { workDir, home, clock, registry, root, clients, token, tokenB, harness, call, callDebug, serialTransports, sshFake, adapterState, grantFixture };
}

const debugGrant = (overrides = {}) => ({
  id: 'g5-card-grant',
  projectKey: PROJECT,
  deviceId: BOARD,
  actions: ['connect', 'open', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'],
  scope: 'device',
  expiresAt: T0 + 600_000,
  ...overrides,
});

function buildRefsFromArchive(archive, meta, workspaceId, source) {
  const refs = [];
  const base = {
    archiveId: meta.archiveId, channelId: meta.channelId, sessionId: meta.sessionId, source,
    projectKey: meta.projectKey, devSessionId: workspaceId, generation: meta.generation ?? 0,
  };
  return { base, refs };
}

test('G5 单卡工作区：SSH 构建机 + 串口目标板 + Debug 旁观 + 烧录与证据同卡关联；通道断线/关闭互不牵连', async (t) => {
  const s = await createCardStack(t);

  // ① 串口目标板：显式强目标身份 BOARD（已确认板卡身份）。
  const openedSerial = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, targetDeviceId: BOARD });
  assert.equal(openedSerial.ok, true, JSON.stringify(openedSerial));
  const serialId = openedSerial.value.session.id;
  const workspaceId = openedSerial.value.session.devSessionId;
  assert.equal(workspaceId, serialId);
  const serialSession = s.root.sessions.getSession(serialId, { scope: SCOPE });
  await waitUntil(() => serialSession.getState() === 'connected', 3000, 'serial connected');
  let serialTransport = s.serialTransports.at(-1);

  // ② SSH 构建机：显式挂入同一工作区，与串口通道各自保留身份（executionHostId vs targetDeviceId）。
  const openedSsh = await s.call('ssh.open', {
    host: 'build.internal', user: 'dev', port: 2222, workspaceDevSessionId: workspaceId,
  });
  assert.equal(openedSsh.ok, true, JSON.stringify(openedSsh));
  const sshId = openedSsh.value.session.id;
  assert.notEqual(sshId, serialId);
  assert.equal(openedSsh.value.session.devSessionId, workspaceId);
  assert.equal(typeof openedSsh.value.session.executionHostId, 'string');
  assert.equal(openedSsh.value.session.targetDeviceId, null);
  const sshTransport = s.sshFake.transports.at(-1);
  sshTransport.afterWrite = (buffer, current) => {
    const text = buffer.toString('utf8');
    if (text.includes('g5sent')) current.emitData(Buffer.from('build-ok\r\n__DSH_EXEC_g5sent_0__\r\n', 'utf8'));
    else current.emitData(Buffer.from('dev@build:~$ ', 'utf8'));
  };
  sshTransport.emitData('dev@build:~$ ');
  await waitUntil(() => s.root.sessions.getSshTerminalSession(sshId, { scope: SCOPE }) !== null, 3000, 'ssh visible');

  // ③ Debug 旁观：同卡挂到串口工作区（显式 workspaceDevSessionId），设备身份与目标板一致。
  const openedDebug = await s.callDebug('debug.session', {
    action: 'open', deviceRef: BOARD, probeRef: PROBE_REF, profileRef: 'esp32s3',
    requestId: 'g5-card-open-1', workspaceDevSessionId: workspaceId,
  }, { operationId: 'op-g5-debug-open' });
  assert.equal(openedDebug.ok, true, JSON.stringify(openedDebug));
  const debugSession = openedDebug.value.session;
  const debugSessionId = debugSession.sessionId;
  assert.equal(debugSession.devSessionId, workspaceId, 'debug 通道归属同一工作区');
  assert.equal(debugSession.channelId, `${debugSessionId}:debug`);
  assert.equal(s.registry.get(debugSession.channelId, { scope: SCOPE })?.role, 'debug');
  // 跨项目对 debug 通道：令牌/项目键不同一律 permission_denied（不因同卡放宽）。
  const debugCross = await s.callDebug('debug.session', { action: 'close', devSessionId: debugSessionId, projectKey: PROJECT_B }, { token: s.tokenB });
  assert.equal(debugCross.ok, false);
  assert.equal(debugCross.error.code, 'permission_denied');
  assert.equal(s.registry.get(debugSession.channelId, { scope: SCOPE })?.role, 'debug', '跨项目拒绝不得关闭调试通道');

  // 单一工作区卡片：sessions.list({groupByWorkspace:true}) 只出现一张卡，三个通道各自可定位。
  const listed = await s.call('sessions.list', { groupByWorkspace: true });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.value.workspaces.length, 1, JSON.stringify(listed.value.workspaces));
  const card = listed.value.workspaces[0];
  assert.equal(card.devSessionId, workspaceId);
  assert.equal(card.targetDeviceId, BOARD);
  assert.ok(card.executionHostIds.includes(openedSsh.value.session.executionHostId), 'executionHostIds 含 SSH 构建机');
  assert.equal(card.channels.find((c) => c.role === 'ssh').executionHostId, openedSsh.value.session.executionHostId);
  assert.deepEqual(card.channels.map((c) => c.role).sort(), ['debug', 'serial', 'ssh']);
  assert.equal(card.channels.find((c) => c.role === 'serial').targetDeviceId, BOARD);
  assert.equal(card.channels.find((c) => c.role === 'debug').channelId, debugSession.channelId);
  assert.equal(card.channels.find((c) => c.role === 'ssh').sessionId, sshId);

  // ④ 串口采集 + 烧录 + 证据同卡：emit boot 行 → timeline 事件与归档 evidenceRef。
  serialTransport.emitData('ESP-ROM:esp32s3-20210327\r\nI (120) boot: G5 card serial line\r\n');
  await waitUntil(async () => {
    const q = await s.root.timeline.query({ projectKey: PROJECT, deviceId: DEVICE_ID, now: s.clock.value });
    return q.events.some((event) => event.kind === 'boot');
  }, 3000, 'boot event');
  const flash = await s.call('serial.flash', {
    action: 'flash', devSessionId: serialId, firmwarePath: 'C:\\fw\\g5.bin', offset: '0x10000',
    expectedChip: 'esp32s3', sha256: FIRMWARE_SHA,
    timeoutMs: 8000,
  });
  assert.equal(flash.ok, true, JSON.stringify(flash));
  await waitUntil(() => serialSession.getState() === 'connected', 3000, 'serial recovered after flash');
  serialTransport = s.serialTransports.at(-1);
  const flashRefs = flash.evidenceRefs ?? flash.value?.evidenceRefs;
  assert.ok(Array.isArray(flashRefs) && flashRefs.length > 0, `flash 结果带统一 evidenceRef: ${JSON.stringify(flash)}`);
  for (const ref of flashRefs) assert.equal(evidenceRefProblem(ref), null);
  // B4：FlashRecord 的 evidenceRef 必须是真实非零长归档区间，带 generation/targetDeviceId，不是零长空摘要占位。
  const flashRef = flashRefs.find((ref) => ref.kind === 'log') ?? flashRefs[0];
  assert.equal(Number.isInteger(flashRef.length) && flashRef.length > 0, true, `evidenceRef 不得为零长占位: ${JSON.stringify(flashRef)}`);
  assert.match(flashRef.sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(flashRef.sha256, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(flashRef.targetDeviceId, BOARD);
  assert.equal(Number.isInteger(flashRef.generation), true, 'Flash evidenceRef 必须带 generation');
  const flashMeta = (await s.root.logs.archive.readSessionMeta({ projectKey: PROJECT, sessionId: serialId })).meta;
  assert.equal(flashRef.archiveId, flashMeta.archiveId);
  assert.equal(flashRef.generation, flashMeta.generation);
  const flashIndex = await s.root.logs.archive.rebuildIndex({ projectKey: PROJECT, sessionId: serialId });
  const flashEntry = flashIndex.lines.entries.find((entry) =>
    entry.lineCursor === flashRef.lineCursor && entry.offsetBytes === flashRef.offsetBytes
    && entry.length === flashRef.length && entry.sha256 === flashRef.sha256);
  assert.ok(flashEntry, 'Flash evidenceRef 的 offset/length/sha256 必须匹配真实归档行');
  const resolvedFlashRef = await s.root.logs.archive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: flashRef });
  assert.equal(resolvedFlashRef.digestVerified, true);
  assert.equal(resolvedFlashRef.length, flashRef.length);
  assert.ok(Buffer.from(resolvedFlashRef.bytes, 'base64').length > 0);

  // FlashRecord 与 timeline flash 事件同卡关联，evidenceRef 与 flash 结果一致。
  const flashRecords = JSON.parse(readFileSync(join(s.workDir, 'data', 'flash-records.json'), 'utf8')).records;
  assert.equal(flashRecords.length, 1);
  assert.equal(flashRecords[0].flashId, flash.flashId);
  assert.equal(flashRecords[0].sessionId, serialId);
  assert.equal(flashRecords[0].deviceKey.deviceId, DEVICE_ID);
  assert.deepEqual(flashRecords[0].evidenceRefs, flashRefs);
  const timelineDoc = JSON.parse(readFileSync(join(s.workDir, 'data', 'device-timeline.json'), 'utf8'));
  const flashEvent = timelineDoc.devices.find((d) => d.deviceId === DEVICE_ID)?.events.find((e) => e.kind === 'flash');
  assert.ok(flashEvent, 'timeline 必须有 flash 事件');
  assert.equal(flashEvent.flashId, flash.flashId);

  // 同卡归档证据可只读定位（log + raw），且回放结果来自同一工作区通道。
  const resolvedLog = await s.root.logs.archive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: flashRefs.find((r) => r.kind === 'log') });
  assert.equal(resolvedLog.digestVerified, true);
  assert.equal(resolvedLog.channelId, `${serialId}:serial`);
  const rawRef = flashRefs.find((r) => r.kind === 'raw');
  if (rawRef) {
    const resolvedRaw = await s.root.logs.archive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: rawRef });
    assert.equal(resolvedRaw.digestVerified, true);
  }
  assert.equal(existsSync(join(s.workDir, 'data', 'terminal-archives.json')), false);
  assert.equal(existsSync(join(s.workDir, 'logs', 'terminal-archives.json')), false);

  // ⑤ 通道断线/关闭互不牵连：
  //  SSH 关闭 → 串口继续采集；Debug 断开 → 串口会话仍存活并继续采集；串口断开 → SSH exec 仍可用。
  const closedSsh = await s.call('sessions.close', { devSessionId: sshId });
  assert.equal(closedSsh.ok, true, JSON.stringify(closedSsh));
  assert.equal(s.root.sessions.getSshTerminalSession(sshId, { scope: SCOPE }), null, 'SSH 通道已摘除');
  assert.notEqual(s.root.sessions.getSession(serialId, { scope: SCOPE }), null, 'SSH 断不关串口会话');
  assert.equal(s.registry.devSessionIndex.devSession(workspaceId)?.state !== 'closed', true, '工作区不因单通道关闭而关闭');

  const linesBefore = serialSession.getSnapshot().lines.length;
  serialTransport.emitData('I (200) app: after ssh closed\r\n');
  await waitUntil(() => serialSession.getSnapshot().lines.some((line) => line.text.includes('after ssh closed')), 3000, 'serial still collecting');
  assert.ok(serialSession.getSnapshot().lines.length > linesBefore);

  const closedDebug = await s.callDebug('debug.session', { action: 'close', devSessionId: debugSessionId, generation: debugSession.generation, reason: 'g5-card-close' }, { operationId: 'op-g5-debug-close' });
  assert.equal(closedDebug.ok, true, JSON.stringify(closedDebug));
  assert.equal(s.registry.get(debugSession.channelId, { scope: SCOPE }), null, 'debug 通道已摘除');
  assert.notEqual(s.root.sessions.getSession(serialId, { scope: SCOPE }), null, 'debug 断开不杀串口会话');
  assert.equal(serialSession.getState(), 'connected');
  serialTransport.emitData('I (300) app: after debug closed\r\n');
  await waitUntil(() => serialSession.getSnapshot().lines.some((line) => line.text.includes('after debug closed')), 3000, 'serial collecting after debug close');

  // 串口断线/关闭期间，SSH 通道仍独立可用（重开 SSH 新通道验证其对串口状态无依赖）。
  serialTransport.emitClose();
  await waitUntil(() => serialSession.getState() !== 'connected', 3000, 'serial disconnected');
  const sshAgain = await s.call('ssh.open', { host: 'build.internal', user: 'dev', port: 2222 });
  assert.equal(sshAgain.ok, true, JSON.stringify(sshAgain));
  const sshTransport2 = s.sshFake.transports.at(-1);
  sshTransport2.afterWrite = (buffer, current) => {
    if (buffer.toString('utf8').includes('g5indep')) current.emitData(Buffer.from('isolated-ok\r\n__DSH_EXEC_g5indep_0__\r\n', 'utf8'));
  };
  const exec = await s.call('ssh.exec', { devSessionId: sshAgain.value.session.id, command: 'make -j4', sentinel: 'g5indep', timeoutMs: 3000 });
  assert.equal(exec.ok, true, JSON.stringify(exec));
  assert.match(exec.value.stdout, /isolated-ok/);

  // ⑥ 项目隔离与未授权错误码不漂移（不因同卡改动放宽）。
  const crossRead = await s.call('sessions.get', { devSessionId: serialId, projectKey: PROJECT_B }, { token: s.tokenB });
  assert.equal(crossRead.ok, false);
  assert.equal(crossRead.error.code, 'session/not-found');
  const crossClose = await s.call('sessions.close', { devSessionId: serialId, projectKey: PROJECT_B }, { token: s.tokenB });
  assert.equal(crossClose.ok, false);
  assert.equal(crossClose.error.code, 'session/not-found');
  const wrongScopeHint = await s.call('ssh.open', { host: 'h', user: 'u', projectKey: PROJECT }, { token: s.tokenB });
  assert.equal(wrongScopeHint.ok, false);
  assert.equal(wrongScopeHint.error.code, 'session/scope-required', '令牌项目与提示不一致仍是越权码');
  const badProject = await s.call('serial.open', { path: 'COM7', projectKey: 'uncategorized' }, { token: ROOT_TOKEN, client: { kind: 'shell', pid: 1 } });
  assert.equal(badProject.ok, false);
  assert.equal(badProject.error.code, 'session/validation-failed');

  // ⑦ 关闭工作区的最后一条通道后：工作区 closed，不可复活。
  const lastClose = await s.call('sessions.close', { devSessionId: serialId });
  assert.equal(lastClose.ok, true, JSON.stringify(lastClose));
  assert.equal(s.registry.get(serialId, { scope: SCOPE }), null);
  assert.equal(s.registry.devSessionIndex.devSession(workspaceId)?.state, 'closed');
  const revive = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, workspaceDevSessionId: workspaceId, targetDeviceId: BOARD });
  assert.equal(revive.ok, false, '已关闭工作区不可复活');
  assert.equal(revive.error.code, 'session/validation-failed');
});

test('G5 重开后游标/归档 evidenceRef 解析一致；串口会话游标单调续读', async (t) => {
  const s = await createCardStack(t);
  const opened = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, targetDeviceId: BOARD });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = opened.value.session.id;
  const workspaceId = opened.value.session.devSessionId;
  const session = s.root.sessions.getSession(id, { scope: SCOPE });
  await waitUntil(() => session.getState() === 'connected', 3000, 'serial connected');
  const transport = s.serialTransports.at(-1);
  transport.emitData('boot line one\r\nboot line two\r\n');
  await waitUntil(() => session.getSnapshot().lines.length >= 2, 3000, 'two lines');

  const firstRead = await s.call('serial.read', { devSessionId: id, cursor: 1, waitMs: 0 });
  assert.equal(firstRead.ok, true, JSON.stringify(firstRead));
  assert.equal(firstRead.value.lineCount, 2);
  assert.deepEqual(firstRead.value.events.map((e) => e.text), ['boot line one', 'boot line two']);
  const cursorAfter = firstRead.value.nextCursor;
  assert.equal(cursorAfter, 3);
  const again = await s.call('serial.read', { devSessionId: id, cursor: cursorAfter, waitMs: 0 });
  assert.equal(again.ok, true);
  assert.equal(again.value.lineCount, 0, '游标处无重复旧行');
  transport.emitData('third line\r\n');
  await waitUntil(() => session.getSnapshot().lines.length >= 3, 3000, 'third line');
  const third = await s.call('serial.read', { devSessionId: id, cursor: cursorAfter, waitMs: 300 });
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.equal(third.value.lineCount, 1);
  assert.match(third.value.events[0].text, /third line/);
  assert.equal(third.value.nextCursor, cursorAfter + 1);

  // 归档 evidenceRef：从落盘归档重建 ref，关闭会话后用全新 archive reader（模拟主机重启）解析一致。
  await waitUntil(async () => {
    const idx = await s.root.logs.archive.rebuildIndex({ projectKey: PROJECT, sessionId: id, maxEntries: 10 });
    return idx.lines.entries.length >= 3;
  }, 3000, 'archive lines flushed');
  const idx = await s.root.logs.archive.rebuildIndex({ projectKey: PROJECT, sessionId: id, maxEntries: 10 });
  const meta = (await s.root.logs.archive.readSessionMeta({ projectKey: PROJECT, sessionId: id })).meta;
  const { createChannelEvidenceRef } = await import('../host/devsession-contract.js');
  const lineRefs = idx.lines.entries.slice(0, 3).map((row, index) => createChannelEvidenceRef({
    kind: 'log', archiveId: meta.archiveId, channelId: meta.channelId, sessionId: meta.sessionId, source: 'serial',
    projectKey: PROJECT, devSessionId: workspaceId, targetDeviceId: BOARD,
    generation: meta.generation ?? 0, lineCursor: index + 1, offsetBytes: row.offsetBytes, length: row.length,
    sha256: row.sha256, at: s.clock.value,
  }));
  assert.equal(lineRefs.length, 3);
  for (const ref of lineRefs) assert.equal(evidenceRefProblem(ref), null);

  const resolvedBefore = [];
  for (const ref of lineRefs) {
    const resolved = await s.root.logs.archive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: ref });
    assert.equal(resolved.digestVerified, true);
    resolvedBefore.push(resolved.bytes);
  }
  const closed = await s.call('sessions.close', { devSessionId: id });
  assert.equal(closed.ok, true);

  // 重开（同一工作区 id 已 closed，不能复活；新会话新 id，新 reader 解析旧 refs 字节完全一致）。
  const { ChannelArchiveWriter } = await import('../host/log-archive.js');
  const freshArchive = new ChannelArchiveWriter({ directory: join(s.workDir, 'logs'), rawEnabled: false, compressOnClose: false });
  try {
    for (let i = 0; i < lineRefs.length; i += 1) {
      const resolved = await freshArchive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: lineRefs[i] });
      assert.equal(resolved.digestVerified, true);
      assert.equal(resolved.bytes, resolvedBefore[i], `第 ${i + 1} 行重开后字节一致`);
    }
    assert.equal(JSON.parse(Buffer.from(resolvedBefore[0], 'base64').toString('utf8')).x, 'boot line one\n');
  } finally {
    freshArchive.dispose();
  }
  const retry = await s.call('sessions.retry', { devSessionId: id });
  assert.equal(retry.ok, false);
  assert.equal(retry.error.code, 'session/not-found', 'closed 会话不可复活');
});

test('G5 B3: closing primary serial keeps workspace active while SSH remains; same-target reopen rejected without second workspace', async (t) => {
  const s = await createCardStack(t);
  const opened = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, targetDeviceId: BOARD });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const serialId = opened.value.session.id;
  const workspaceId = opened.value.session.devSessionId;
  const serialSession = s.root.sessions.getSession(serialId, { scope: SCOPE });
  await waitUntil(() => serialSession.getState() === 'connected', 3000, 'serial connected');

  const sshOpened = await s.call('ssh.open', {
    host: 'build.internal', user: 'dev', port: 2222, workspaceDevSessionId: workspaceId,
  });
  assert.equal(sshOpened.ok, true, JSON.stringify(sshOpened));
  const sshId = sshOpened.value.session.id;
  assert.equal(s.registry.devSessionIndex.devSession(workspaceId).state, 'active');

  // 关闭主串口通道时 SSH 仍开着：工作区不得被写成 closing/closed，目标占用不得提前释放。
  const closedSerial = await s.call('sessions.close', { devSessionId: serialId });
  assert.equal(closedSerial.ok, true, JSON.stringify(closedSerial));
  assert.equal(s.registry.get(serialId, { scope: SCOPE }), null, '串口通道已关闭');
  assert.notEqual(s.registry.get(sshId, { scope: SCOPE }), null, 'SSH 通道仍存活');
  assert.equal(s.root.sessions.getSshTerminalSession(sshId, { scope: SCOPE }) !== null, true);
  assert.equal(s.registry.devSessionIndex.devSession(workspaceId).state, 'active',
    '关闭一个通道不得在仍有其他 active 通道时把工作区改成 closing/closed');

  const listedBefore = await s.call('sessions.list', { groupByWorkspace: true });
  assert.equal(listedBefore.ok, true, JSON.stringify(listedBefore));
  assert.equal(listedBefore.value.workspaces.length, 1, JSON.stringify(listedBefore.value.workspaces));
  assert.equal(listedBefore.value.workspaces[0].devSessionId, workspaceId);
  assert.deepEqual(listedBefore.value.workspaces[0].channels.map((channel) => channel.role), ['ssh']);

  // 同 targetDeviceId 已有 active 工作区：新开必须被拒绝，且不得产生第二个工作区。
  const duplicate = await s.call('serial.open', {
    path: 'COM8', stableId: 'G5OTHER01', baudRate: 115200, targetDeviceId: BOARD,
  });
  assert.equal(duplicate.ok, false, `U8 同目标不得再开第二个工作区: ${JSON.stringify(duplicate)}`);
  assert.equal(duplicate.error.code, 'session/conflict');
  const listedAfter = await s.call('sessions.list', { groupByWorkspace: true });
  assert.equal(listedAfter.ok, true, JSON.stringify(listedAfter));
  assert.equal(listedAfter.value.workspaces.length, 1, '拒绝后仍只有一张工作区卡片');
  assert.equal(listedAfter.value.workspaces[0].devSessionId, workspaceId);
  assert.equal(listedAfter.value.workspaces[0].channels.some((channel) => channel.role === 'serial'), false);
});

test('G5 B3: cross-project or unknown workspaceDevSessionId is rejected for serial.open/ssh.open and never masked by reuse', async (t) => {
  const s = await createCardStack(t);
  const opened = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, targetDeviceId: BOARD });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const serialId = opened.value.session.id;
  const serialSession = s.root.sessions.getSession(serialId, { scope: SCOPE });
  await waitUntil(() => serialSession.getState() === 'connected', 3000, 'serial connected');

  // 同项目但 workspaceDevSessionId 不存在：即使同 port/stableId 可复用，也必须先拒绝而不是被复用分支掩盖。
  const reuseWrong = await s.call('serial.open', {
    path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, workspaceDevSessionId: 'missing-workspace',
  });
  assert.equal(reuseWrong.ok, false);
  assert.equal(reuseWrong.error.code, 'session/validation-failed');

  // 跨项目 workspaceDevSessionId（PROJECT_B 令牌指向 PROJECT 的串口工作区）。
  const crossSerial = await s.call('serial.open', {
    path: 'COM9', stableId: 'G5OTHER02', baudRate: 115200, workspaceDevSessionId: serialId, projectKey: PROJECT_B,
  }, { token: s.tokenB });
  assert.equal(crossSerial.ok, false);
  assert.equal(crossSerial.error.code, 'session/validation-failed');

  const unknownSerial = await s.call('serial.open', {
    path: 'COM9', stableId: 'G5OTHER02', baudRate: 115200, workspaceDevSessionId: 'missing-workspace',
  });
  assert.equal(unknownSerial.ok, false);
  assert.equal(unknownSerial.error.code, 'session/validation-failed');

  const unknownSsh = await s.call('ssh.open', {
    host: 'build.internal', user: 'dev', workspaceDevSessionId: 'missing-workspace',
  });
  assert.equal(unknownSsh.ok, false);
  assert.equal(unknownSsh.error.code, 'ssh/validation-failed');

  const crossSsh = await s.call('ssh.open', {
    host: 'build.internal', user: 'dev', workspaceDevSessionId: serialId, projectKey: PROJECT_B,
  }, { token: s.tokenB });
  assert.equal(crossSsh.ok, false);
  assert.equal(crossSsh.error.code, 'ssh/validation-failed');

  // 负例都不产生新会话：仍只有最初那张串口工作区。
  const listed = await s.call('sessions.list', { groupByWorkspace: true });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.value.workspaces.length, 1);
  assert.equal(listed.value.workspaces[0].devSessionId, serialId);
  assert.deepEqual(listed.value.workspaces[0].channels.map((channel) => channel.role), ['serial']);
});

// 零人工审批契约补充断言（与上方生产行为契约同源）
test('zero-approval invariant: schema carries no human grantRef or pending-approval channel', async () => {
  const { TOOLS } = await import('../host/mcp-face.js');
  assert.equal('grantRef' in TOOLS[0].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
});
