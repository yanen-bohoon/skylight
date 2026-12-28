/**
 * 明窗持久会话 PR-2：通道/驱动接线（Debug/烧录按已证实对象关联）。
 *
 * 约束：不接真机、不真实烧录、不打开窗口；全部走隔离临时目录、假串口传输、
 * 假 OpenOCD 夹具与假 esptool 进程。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { PersistentSessionStore, persistentSessionFilePath } from '../host/persistent-session-store.js';
import { resolveScope } from '../host/project-scope.js';
import { actionHarness } from './action-harness.mjs';

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const ROOT_TOKEN = Buffer.alloc(32, 11).toString('base64url');
const T0 = 1_770_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0D';
const BOARD = `esp32s3:${MAC}`;
const DEVICE_ID = 'PCHW-01';
const PROBE_REF = `usb-jtag:${MAC}`;
const PROJECT = 'persistent-channel-project';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const FIRMWARE = Buffer.from('persistent-channel-firmware');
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
    if (path !== 'C:\\fw\\channel.bin') { const error = new Error('not found'); error.code = 'ENOENT'; throw error; }
    return { isFile: () => true, size: FIRMWARE.byteLength };
  },
  async readFile(path) {
    if (path !== 'C:\\fw\\channel.bin') { const error = new Error('not found'); error.code = 'ENOENT'; throw error; }
    return FIRMWARE;
  },
  async readdir() { return []; },
  async mkdir() {},
  async unlink() {},
};

function flashProcessRunner() {
  return async (_command, args) => {
    if (args.includes('chip_id')) return { exitCode: 0, stdout: 'Chip is ESP32-S3 (QFN56) (revision v0.2)\nFlash size: 4MB\n', stderr: '' };
    if (args.includes('write_flash')) return { exitCode: 0, stdout: 'Wrote 16 bytes\nHash of data verified.\n', stderr: '' };
    if (args.includes('erase_flash')) return { exitCode: 0, stdout: 'Chip erase completed successfully\n', stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

async function waitUntil(predicate, timeoutMs = 4000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function createStack(t, { workDir = null } = {}) {
  const dir = workDir ?? mkdtempSync(join(tmpdir(), 'persistent-channel-'));
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const clock = { value: T0 };
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  const serialTransports = [];
  const rawAdapters = new Set();
  const adapterFactory = () => {
    const raw = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: { ...process.env, FAKE_OPENOCD_MODE: 'normal', FAKE_OPENOCD_MAC: MAC },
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
    dataDir: join(dir, 'data'),
    logsDir: join(dir, 'logs'),
    warn: () => {},
    now: () => clock.value,
    catalog: {
      ports: [{ path: 'COM7', pnpId: DEVICE_ID }],
      async list() { return this.ports; },
    },
    transportFactory: () => {
      const transport = new FakeSerialTransport();
      serialTransports.push(transport);
      return transport;
    },
    registry,
    debugAdapterFactory: adapterFactory,
    debugEnumerateProbes: async () => [{
      probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
      serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
    }],
    flashToolOptions: { processRunner: flashProcessRunner(), fileSystem: flashFileSystem },
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const harness = actionHarness({ services: root, clients, now: () => clock.value });
  const registered = clients.register({ kind: 'mcp', projectKey: PROJECT });
  const token = registered.token;
  const clientId = registered.clientId;
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await root.dispose().catch(() => {});
    for (const raw of rawAdapters) await raw.close().catch(() => {});
  };
  t.after(async () => {
    await dispose();
    if (workDir === null) rmSync(dir, { recursive: true, force: true });
  });
  const call = (action, params = {}) => harness.dispatcher.dispatch(
    { action, params: { projectKey: PROJECT, ...params }, client: { kind: 'shell', pid: 42 } },
    { token },
  );
  const callDebug = (action, params = {}, operationId = undefined) => harness.dispatcher.dispatchDebug(
    { action, params: { projectKey: PROJECT, ...params }, client: { kind: 'mcp', pid: 71 } },
    { token, ...(operationId === undefined ? {} : { operationId }) },
  );
  const cards = () => root.sessions.listPersistentSessions({ scope: SCOPE });
  const callShell = (action, params = {}) => harness.callShell(action, { projectKey: PROJECT, ...params });
  return {
    dir, home, clock, registry, root, harness, clients, token, clientId,
    call, callDebug, callShell, cards, serialTransports, adapterFactory, dispose,
  };
}

const openDebug = (stack, extra = {}) => stack.callDebug('debug.session', {
  action: 'open', deviceRef: BOARD, probeRef: PROBE_REF, profileRef: 'esp32s3',
  requestId: `req-${Math.random().toString(16).slice(2)}`, ...extra,
}, `op-${Math.random().toString(16).slice(2)}`);

test('PR-2: 已证实对象的 Debug 会话独立建持久卡/轮次，不强开串口；关闭只封本通道轮', async (t) => {
  const s = await createStack(t);
  const opened = await openDebug(s);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const debugId = opened.value.session.sessionId;
  const debugChannelId = opened.value.session.channelId;
  await waitUntil(() => s.cards().length === 1, 3000, 'debug persistent card');

  const [card] = s.cards();
  assert.equal(card.sessionType, 'debug');
  assert.equal(card.role, 'debug');
  assert.equal(card.targetDeviceId, BOARD);
  assert.equal(card.roundCount, 1);
  assert.equal(card.live, true, '打开中的 Debug 会话应叠加实时状态');
  assert.equal(card.liveSessionId, debugId);
  assert.equal(card.channelId, debugChannelId);
  assert.equal(s.serialTransports.length, 0, 'Debug 关联不得强开串口');

  const rounds = await s.callShell('sessions.persistent.rounds', { devSessionId: card.devSessionId });
  assert.equal(rounds.ok, true, JSON.stringify(rounds));
  assert.equal(rounds.value.rounds[0].role, 'debug');
  assert.equal(rounds.value.rounds[0].runtimeSessionId, debugId);

  const closed = await s.callDebug('debug.session', {
    action: 'close', devSessionId: debugId, generation: opened.value.session.generation, reason: 'test-close',
  }, 'op-debug-close-1');
  assert.equal(closed.ok, true, JSON.stringify(closed));

  const [after] = s.cards();
  assert.equal(after.devSessionId, card.devSessionId, '关闭 Debug 不删持久卡');
  assert.equal(after.roundCount, 1);
  assert.equal(after.live, false);
  assert.equal(after.presence, 'offline');
  const page = s.root.sessions.listPersistentSessionRounds(card.devSessionId, { scope: SCOPE, offset: 0, limit: 10 });
  assert.equal(page.rounds[0].state, 'closed');
  assert.equal(page.rounds[0].closeReason, 'test-close');
});

test('PR-2: 同设备串口 + Debug 共享唯一持久卡；窗口附着不增轮不销毁；旧关闭不封新轮', async (t) => {
  const s = await createStack(t);
  const serial = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, targetDeviceId: BOARD });
  assert.equal(serial.ok, true, JSON.stringify(serial));
  const serialId = serial.value.session.id;

  const first = await openDebug(s);
  assert.equal(first.ok, true, JSON.stringify(first));
  const firstId = first.value.session.sessionId;
  await waitUntil(() => s.cards().length === 1 && s.cards()[0].roundCount === 2, 3000, 'shared card two rounds');
  const [card] = s.cards();
  assert.equal(card.sessionType, 'serial', '同一已证实对象仍是一张卡');
  assert.equal(card.roundCount, 2);
  assert.deepEqual([...card.channelRoles].sort(), ['debug', 'serial']);

  // 窗口附着：只追加 attached 事件与操作者，不增轮、不关闭会话。
  const attached = s.root.sessions.attachPersistentSession(card.devSessionId, {
    scope: SCOPE, actor: 'human', kind: 'panel',
  });
  assert.ok(attached);
  assert.equal(s.cards()[0].roundCount, 2, '窗口附着不增轮');
  const debugStill = await s.callDebug('debug.session', { action: 'state', devSessionId: firstId });
  assert.equal(debugStill.ok, true, JSON.stringify(debugStill));

  // Debug 控制操作作为独立操作单列记录，不新开轮次。
  const halt = await s.callDebug('debug.control', {
    action: 'halt', devSessionId: firstId, generation: first.value.session.generation,
    requestId: 'pr2-halt-1', core: 0,
  }, 'op-pr2-debug-halt');
  assert.equal(halt.ok, true, JSON.stringify(halt));
  await waitUntil(() => s.cards()[0].operations.some((op) => op.kind === 'debug.control.halt'), 3000, 'debug halt operation');
  const cardWithOp = s.cards()[0];
  assert.equal(cardWithOp.roundCount, 2, 'Debug 控制操作不增轮');
  const haltOp = cardWithOp.operations.find((op) => op.kind === 'debug.control.halt');
  assert.equal(haltOp.state, 'succeeded');
  assert.equal(haltOp.role, 'debug');

  const closedFirst = await s.callDebug('debug.session', {
    action: 'close', devSessionId: firstId, generation: first.value.session.generation, reason: 'first-close',
  }, 'op-first-close');
  assert.equal(closedFirst.ok, true, JSON.stringify(closedFirst));
  assert.equal(s.cards()[0].roundCount, 2);
  assert.equal(s.cards()[0].live, true, '关闭 Debug 后串口轮仍在线');
  assert.equal(s.cards()[0].liveSessionId, serialId);

  const second = await openDebug(s);
  assert.equal(second.ok, true, JSON.stringify(second));
  const secondId = second.value.session.sessionId;
  await waitUntil(() => s.cards()[0].roundCount === 3, 3000, 'third round');
  const secondPage = s.root.sessions.listPersistentSessionRounds(card.devSessionId, { scope: SCOPE, offset: 0, limit: 10 });
  const secondRound = secondPage.rounds.find((round) => round.runtimeSessionId === secondId);
  assert.equal(secondRound.state, 'active');

  // 旧 Debug 的迟到关闭/旧代次状态绝不能封存或污染新轮。
  const staleClose = await s.callDebug('debug.session', {
    action: 'close', devSessionId: firstId, generation: first.value.session.generation,
  }, 'op-stale-close');
  assert.equal(staleClose.ok, true, '已关闭 id 重试保持幂等');
  const pageAfterStale = s.root.sessions.listPersistentSessionRounds(card.devSessionId, { scope: SCOPE, offset: 0, limit: 10 });
  const secondRoundAfter = pageAfterStale.rounds.find((round) => round.runtimeSessionId === secondId);
  assert.equal(secondRoundAfter.state, 'active', '旧关闭不得封存新轮');

  // 旧代次状态帧直接打 store 也必须被拒，不能污染新轮。
  const persistent = s.root.persistentSessions;
  assert.ok(persistent && typeof persistent.onRuntimeState === 'function');
  const stale = persistent.onRuntimeState({
    runtimeSessionId: secondId, roundId: secondRound.roundId,
    state: 'error', generation: Math.max(0, second.value.session.generation - 1), at: s.clock.value + 50,
  });
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'stale-generation');
  assert.equal(s.cards()[0].live, true);
});

test('PR-2: 烧录作为独立操作记录关联到当前持久会话，不增连接轮次，关闭/重启后摘要仍在', async (t) => {
  const s = await createStack(t);
  const serial = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, targetDeviceId: BOARD });
  assert.equal(serial.ok, true, JSON.stringify(serial));
  const serialId = serial.value.session.id;
  const session = s.root.sessions.getSession(serialId, { scope: SCOPE });
  await waitUntil(() => session.getState() === 'connected', 3000, 'serial connected');
  await waitUntil(() => s.cards().length === 1, 3000, 'serial persistent card');
  const card = s.cards()[0];

  const flash = await s.call('serial.flash', {
    action: 'flash', devSessionId: serialId, firmwarePath: 'C:\\fw\\channel.bin', offset: '0x10000',
    expectedChip: 'esp32s3', sha256: FIRMWARE_SHA, timeoutMs: 8000,
  });
  assert.equal(flash.ok, true, JSON.stringify(flash));
  await waitUntil(() => session.getState() === 'connected', 3000, 'serial recovered after flash');
  await waitUntil(() => s.cards()[0].operationCount === 1, 3000, 'flash persistent operation');

  const afterFlash = s.cards()[0];
  assert.equal(afterFlash.devSessionId, card.devSessionId);
  assert.equal(afterFlash.roundCount, 1, '烧录不得新增连接轮次');
  assert.equal(afterFlash.operationCount, 1);
  assert.equal(afterFlash.operations.length, 1);
  assert.equal(afterFlash.operations[0].kind, 'flash');
  assert.equal(afterFlash.operations[0].operationId, flash.flashId);
  assert.equal(afterFlash.operations[0].state, 'succeeded');
  assert.equal(afterFlash.operations[0].role, 'flash');

  const timeline = await s.root.sessions.readPersistentRoundTimeline(card.devSessionId, card.latestRoundId, { scope: SCOPE });
  assert.ok(timeline !== null);
  const flashEvent = timeline.events.items.find((event) => event.kind === 'flash');
  assert.ok(flashEvent, '时间线应保留独立烧录事件');
  assert.equal(flashEvent.operationId, flash.flashId);
  assert.ok(Array.isArray(timeline.operations) && timeline.operations.some((op) => op.operationId === flash.flashId));

  // 第二次独立烧录仍是独立操作，不新开轮次。
  const secondFlash = await s.call('serial.flash', {
    action: 'flash', devSessionId: serialId, firmwarePath: 'C:\\fw\\channel.bin', offset: '0x10000',
    expectedChip: 'esp32s3', sha256: FIRMWARE_SHA, timeoutMs: 8000,
  });
  assert.equal(secondFlash.ok, true, JSON.stringify(secondFlash));
  await waitUntil(() => s.cards()[0].operationCount === 2, 3000, 'second flash operation');
  const afterErase = s.cards()[0];
  assert.equal(afterErase.roundCount, 1);
  assert.deepEqual(afterErase.operations.map((op) => op.operationId).sort(), [flash.flashId, secondFlash.flashId].sort());

  const closed = await s.call('sessions.close', { devSessionId: serialId });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const offlineCard = s.cards()[0];
  assert.equal(offlineCard.devSessionId, card.devSessionId);
  assert.equal(offlineCard.roundCount, 1);
  assert.equal(offlineCard.operationCount, 2);
  assert.equal(offlineCard.live, false);

  // 重启后（同一主存储文件）摘要在、操作记录在、不重不丢。
  await s.dispose();
  const store = new PersistentSessionStore({
    filePath: persistentSessionFilePath({ logsDir: join(s.dir, 'logs') }),
    now: () => s.clock.value,
  });
  const summary = store.getSummary(card.devSessionId, { scope: SCOPE });
  assert.ok(summary !== null, '重启后持久卡仍在');
  assert.equal(summary.roundCount, 1);
  assert.equal(summary.operationCount, 2);
  assert.deepEqual(summary.operations.map((op) => op.operationId).sort(), [flash.flashId, secondFlash.flashId].sort());
});

test('PR-2: 重启中断封存 Debug 活跃轮；独立操作跨重启保留且同操作标识幂等不重复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'persistent-channel-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = persistentSessionFilePath({ logsDir: join(dir, 'logs') });
  const clock = { value: T0 };
  const store = new PersistentSessionStore({ filePath, now: () => clock.value });
  const identity = (await import('../host/persistent-session-store.js')).persistentDebugIdentity({ targetDeviceId: BOARD });
  const opened = store.openRound({
    projectKey: PROJECT,
    objectKey: identity.objectKey,
    identityKind: identity.identityKind,
    identityTrusted: identity.identityTrusted,
    role: 'debug',
    targetDeviceId: BOARD,
    runtimeSessionId: 'dbg-restart-1',
    channelId: 'dbg-restart-1:debug',
    generation: 1,
    operationKey: 'debug-open-restart-1',
    at: T0,
  });
  const operator = { actor: 'agent', kind: 'mcp', agent: 'worker-a', clientId: 7 };
  const recorded = store.recordOperation({
    devSessionId: opened.devSessionId,
    roundId: opened.roundId,
    runtimeSessionId: 'dbg-restart-1',
    kind: 'flash',
    role: 'flash',
    operationId: 'flash-restart-1',
    state: 'succeeded',
    at: T0 + 20,
    operator,
    detail: { action: 'flash', outcome: 'succeeded' },
    evidenceRefs: [{ kind: 'log', sessionId: 'serial-1' }],
  });
  assert.equal(recorded.ok, true);

  clock.value = T0 + 100;
  const restarted = new PersistentSessionStore({ filePath, now: () => clock.value });
  const summary = restarted.getSummary(opened.devSessionId, { scope: SCOPE });
  assert.ok(summary !== null);
  assert.equal(summary.latest.state, 'interrupted', '重启后未结束 Debug 轮必须标 interrupted');
  assert.equal(summary.latest.runtimeSessionId, 'dbg-restart-1');
  assert.equal(summary.operationCount, 1, '独立操作摘要跨重启保留');
  assert.equal(summary.operations[0].operationId, 'flash-restart-1');
  assert.equal(summary.operations[0].actor, 'agent');
  assert.equal(summary.operations[0].agent, 'worker-a');

  const duplicate = restarted.recordOperation({
    devSessionId: opened.devSessionId,
    roundId: opened.roundId,
    runtimeSessionId: 'dbg-restart-1',
    kind: 'flash',
    role: 'flash',
    operationId: 'flash-restart-1',
    state: 'succeeded',
    at: T0 + 200,
    operator,
    detail: { action: 'flash', outcome: 'succeeded' },
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.deduplicated, true, '同一显式操作标识重试不得重复记账');
  const afterDuplicate = restarted.getSummary(opened.devSessionId, { scope: SCOPE });
  assert.equal(afterDuplicate.operationCount, 1);
});

test('PR-2: 已证实对象身份辅助：同目标跨通道同键、不明身份隔离且不猜合并', async () => {
  const module = await import('../host/persistent-session-store.js');
  assert.equal(typeof module.persistentDebugIdentity, 'function');
  const serial = module.persistentSerialIdentity({ targetDeviceId: BOARD });
  const debug = module.persistentDebugIdentity({ targetDeviceId: BOARD });
  assert.equal(serial.identityTrusted, true);
  assert.equal(debug.identityTrusted, true);
  assert.equal(debug.objectKey, serial.objectKey, '同已证实对象跨通道共享同一对象键');
  const tempA = module.persistentDebugIdentity({});
  const tempB = module.persistentDebugIdentity({});
  assert.equal(tempA.identityTrusted, false);
  assert.notEqual(tempA.objectKey, tempB.objectKey, '不明身份使用独立临时键，不猜合并');
});

test('PR-36 #1a: 串口+Debug 共享卡保持串口运行时身份/通道类型与路径，Debug 观测独立保留', async (t) => {
  const s = await createStack(t);
  const serial = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, targetDeviceId: BOARD });
  assert.equal(serial.ok, true, JSON.stringify(serial));
  const serialId = serial.value.session.id;

  const opened = await openDebug(s);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const debugId = opened.value.session.sessionId;
  await waitUntil(() => s.cards().length === 1 && s.cards()[0].roundCount === 2, 3000, 'shared serial+debug card');

  const card = s.cards()[0];
  assert.equal(card.sessionType, 'serial', '共享卡不得把通道类型改成 Debug');
  assert.equal(card.role, 'serial');
  assert.equal(card.live, true);
  assert.equal(card.liveSessionId, serialId, 'liveSessionId 必须仍是串口运行期 id，不得被 Debug 覆盖');
  assert.equal(card.path, 'COM7', '串口卡保留 path');
  assert.equal(card.stableId, DEVICE_ID, '串口卡保留 stableId');
  assert.deepEqual([...card.channelRoles].sort(), ['debug', 'serial']);

  const debugObservation = s.root.debugTools.listSessionObservations({ scope: SCOPE })
    .find((row) => row.sessionId === debugId);
  assert.ok(debugObservation, 'Debug 观测行仍独立存在');
  assert.equal(debugObservation.deviceRef, BOARD);
  assert.equal(debugObservation.sessionId, debugId);
});

test('PR-36 #1b: 纯 Debug 持久卡向 Rust 投影提供完整 DebugSessionInfo 字段', async (t) => {
  const s = await createStack(t);
  const opened = await openDebug(s);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const debugId = opened.value.session.sessionId;
  await waitUntil(() => s.cards().length === 1, 3000, 'debug-only card');

  const [card] = s.cards();
  assert.equal(card.sessionType, 'debug');
  assert.equal(card.liveSessionId, debugId);
  assert.equal(card.sessionId, debugId, '供 Rust parse_debug_info 读取会话 id');
  assert.equal(card.deviceRef, BOARD, '供 Rust parse_debug_info 读取 deviceRef');
  assert.equal(card.deviceId, BOARD);
  assert.equal(card.probeRef, PROBE_REF);
  assert.equal(typeof card.cpu?.state, 'string', '供 Rust parse_debug_info 读取 CPU 投影');
  assert.equal(card.link?.state, 'online', '供 Rust parse_debug_info 读取链路投影');
  assert.equal(card.owner?.actor, 'agent', '供 Rust parse_debug_info 读取 owner');
  assert.ok(card.agent === null || typeof card.agent === 'string');
});

test('PR-37 集成：纯 Debug 持久卡与实时观测双层投影都携带 takeover，交还后同步清空', async (t) => {
  const s = await createStack(t);
  const opened = await openDebug(s);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const debugId = opened.value.session.sessionId;
  const generation = opened.value.session.generation;
  await waitUntil(() => s.cards().length === 1, 3000, 'debug-only card');
  const devSessionId = s.cards()[0].devSessionId;
  assert.equal(s.cards()[0].takeover, null, '未接管时持久卡 takeover 为空');

  const acquired = await s.callShell('shell.debug.takeover', {
    projectKey: PROJECT, op: 'acquire', sessionId: debugId, generation, requestId: 'pr37-takeover-acquire',
  });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const listed = await s.call('sessions.list');
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const debugRow = listed.value.debugSessions.find((row) => row.sessionId === debugId);
  assert.ok(debugRow, 'sessions.list 返回实时 debugSessions 行');
  assert.equal(debugRow.takeover?.active, true);
  assert.equal(debugRow.takeover?.generation, generation);
  assert.equal(debugRow.takeover?.actor, 'human');
  assert.equal(debugRow.takeover?.kind, 'shell');
  const card = listed.value.persistentSessions.find((row) => row.devSessionId === devSessionId);
  assert.ok(card, 'sessions.list 返回纯 Debug 持久卡');
  assert.equal(card.sessionType, 'debug');
  assert.equal(card.liveSessionId, debugId);
  assert.equal(card.sessionId, debugId);
  assert.deepEqual(card.takeover, debugRow.takeover, '持久卡投影必须携带与实时行一致的 takeover');
  assert.equal(card.takeover?.active, true);
  assert.equal(card.takeover?.generation, generation);

  const released = await s.callShell('shell.debug.takeover', {
    projectKey: PROJECT, op: 'release', sessionId: debugId, generation, requestId: 'pr37-takeover-release',
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  const listedAfter = await s.call('sessions.list');
  assert.equal(listedAfter.ok, true, JSON.stringify(listedAfter));
  const debugRowAfter = listedAfter.value.debugSessions.find((row) => row.sessionId === debugId);
  assert.ok(debugRowAfter);
  assert.equal(debugRowAfter.takeover, null, '交还后实时行 takeover 清空');
  const cardAfter = listedAfter.value.persistentSessions.find((row) => row.devSessionId === devSessionId);
  assert.ok(cardAfter);
  assert.equal(cardAfter.liveSessionId, debugId, '交还后持久身份与 liveSessionId 保留');
  assert.equal(cardAfter.takeover, null, '交还后持久卡 takeover 同步清空');
});

test('PR-36 #1c: 先关 Debug 再开串口后持久卡投影为串口身份且保留 path/stableId', async (t) => {
  const s = await createStack(t);
  const opened = await openDebug(s);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const debugId = opened.value.session.sessionId;
  await waitUntil(() => s.cards().length === 1, 3000, 'debug card before close');
  const devSessionId = s.cards()[0].devSessionId;

  const closed = await s.callDebug('debug.session', {
    action: 'close', devSessionId: debugId, generation: opened.value.session.generation, reason: 'review-close',
  }, 'op-pr36-debug-close');
  assert.equal(closed.ok, true, JSON.stringify(closed));

  const serial = await s.call('serial.open', { path: 'COM7', stableId: DEVICE_ID, baudRate: 115200, targetDeviceId: BOARD });
  assert.equal(serial.ok, true, JSON.stringify(serial));
  const serialId = serial.value.session.id;
  await waitUntil(() => {
    const [card] = s.cards();
    return card !== undefined && card.live && card.liveSessionId === serialId;
  }, 3000, 'serial live on same persistent card');

  const [card] = s.cards();
  assert.equal(card.devSessionId, devSessionId, '同一已证实对象持久卡');
  assert.equal(card.sessionType, 'serial');
  assert.equal(card.role, 'serial');
  assert.equal(card.liveSessionId, serialId);
  assert.equal(card.path, 'COM7', '先 Debug 后串口也必须投影串口 path');
  assert.equal(card.stableId, DEVICE_ID, '先 Debug 后串口也必须投影串口 stableId');
  assert.equal(card.roundCount, 2);
});

test('PR-36 #2: 跨调用方 Debug 控制/采集独立操作按实际调用方归因', async (t) => {
  const s = await createStack(t);
  const opened = await openDebug(s);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const debugId = opened.value.session.sessionId;
  const generation = opened.value.session.generation;
  await waitUntil(() => s.cards().length === 1, 3000, 'debug card');
  assert.equal(s.cards()[0].operations.length, 0);

  const second = s.clients.register({ kind: 'mcp', projectKey: PROJECT, agent: 'caller-two', pid: 72 });
  assert.notEqual(second.clientId, s.clientId);
  const dispatchSecond = (action, params, operationId) => s.harness.dispatcher.dispatchDebug(
    { action, params: { projectKey: PROJECT, ...params }, client: { kind: 'mcp', pid: 72 } },
    { token: second.token, operationId },
  );

  const halt = await dispatchSecond('debug.control', {
    action: 'halt', devSessionId: debugId, generation, requestId: 'pr36-cross-halt', core: 0,
  }, 'op-pr36-cross-halt');
  assert.equal(halt.ok, true, JSON.stringify(halt));
  await waitUntil(() => s.cards()[0].operations.some((op) => op.operationId === 'op-pr36-cross-halt'), 3000, 'cross-caller halt operation');
  const haltOp = s.cards()[0].operations.find((op) => op.operationId === 'op-pr36-cross-halt');
  assert.equal(haltOp.kind, 'debug.control.halt');
  assert.equal(haltOp.clientId, second.clientId, 'halt 必须归因实际调用方 client 2');
  assert.notEqual(haltOp.clientId, s.clientId, '不得沿用开会话者 client 1');
  assert.equal(haltOp.agent, 'caller-two');

  const capture = await dispatchSecond('debug.control', {
    action: 'capture', devSessionId: debugId, generation, requestId: 'pr36-cross-capture',
    maxPauseMs: 1000, include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }],
  }, 'op-pr36-cross-capture');
  assert.equal(capture.ok, true, JSON.stringify(capture));
  await waitUntil(() => s.cards()[0].operations.some((op) => op.operationId === 'op-pr36-cross-capture'), 3000, 'cross-caller capture operation');
  const captureOp = s.cards()[0].operations.find((op) => op.operationId === 'op-pr36-cross-capture');
  assert.equal(captureOp.kind, 'debug.control.capture');
  assert.equal(captureOp.clientId, second.clientId, 'capture 必须归因实际调用方 client 2');
  assert.equal(captureOp.agent, 'caller-two');
});

test('PR-36 #3: 独立操作事件 compact+重启后保留 operationId 与结果状态', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'persistent-review-compact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = persistentSessionFilePath({ logsDir: join(dir, 'logs') });
  const clock = { value: T0 };
  const store = new PersistentSessionStore({ filePath, now: () => clock.value });
  const opened = store.openRound({
    projectKey: PROJECT,
    objectKey: 'serial:target:review-compact',
    identityKind: 'serial-target',
    identityTrusted: true,
    role: 'serial',
    targetDeviceId: BOARD,
    runtimeSessionId: 'serial-compact-1',
    channelId: 'serial-compact-1:serial',
    generation: 1,
    operationKey: 'open-review-compact',
    at: T0,
  });
  assert.equal(typeof opened.devSessionId, 'string');
  assert.equal(typeof opened.roundId, 'string');
  const recorded = store.recordOperation({
    devSessionId: opened.devSessionId,
    roundId: opened.roundId,
    runtimeSessionId: 'serial-compact-1',
    kind: 'flash',
    role: 'flash',
    operationId: 'flash-review-compact-1',
    state: 'succeeded',
    at: T0 + 20,
    operator: { actor: 'agent', kind: 'mcp', agent: 'review', clientId: 9 },
    detail: { action: 'flash', outcome: 'succeeded' },
  });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  const before = store.getRoundContext(opened.devSessionId, opened.roundId, { scope: SCOPE }).round.events
    .find((event) => event.kind === 'flash' && event.operationId === 'flash-review-compact-1');
  assert.ok(before, 'compact 前 flash 事件存在');
  assert.equal(before.operationState, 'succeeded');

  assert.equal(store.compact(), true);
  const restarted = new PersistentSessionStore({ filePath, now: () => clock.value });
  const after = restarted.getRoundContext(opened.devSessionId, opened.roundId, { scope: SCOPE }).round.events
    .find((event) => event.kind === 'flash' && event.operationId === 'flash-review-compact-1');
  assert.ok(after, 'compact+重启后 flash 事件仍存在且可匹配 operationId');
  assert.equal(after.operationId, 'flash-review-compact-1');
  assert.equal(after.operationState, 'succeeded', '重启回放不得丢失独立操作结果状态');
});

test('PR-36 #4: 独立操作同 ID 跨 caller/轮/省略 runtimeSessionId 重试按完整键幂等取回', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'persistent-review-dedup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = persistentSessionFilePath({ logsDir: join(dir, 'logs') });
  const clock = { value: T0 };
  const store = new PersistentSessionStore({ filePath, now: () => clock.value });
  const first = store.openRound({
    projectKey: PROJECT,
    objectKey: 'serial:target:review-dedup',
    identityKind: 'serial-target',
    identityTrusted: true,
    role: 'serial',
    targetDeviceId: BOARD,
    runtimeSessionId: 'serial-review-1',
    channelId: 'serial-review-1:serial',
    generation: 1,
    operationKey: 'open-review-dedup-1',
    at: T0,
  });
  assert.equal(typeof first.devSessionId, 'string');
  assert.equal(typeof first.roundId, 'string');
  const callerOne = { actor: 'agent', kind: 'mcp', agent: 'client-one', clientId: 1 };
  const callerTwo = { actor: 'agent', kind: 'mcp', agent: 'client-two', clientId: 2 };
  const record = (overrides = {}) => store.recordOperation({
    devSessionId: first.devSessionId,
    roundId: first.roundId,
    runtimeSessionId: 'serial-review-1',
    kind: 'flash',
    role: 'flash',
    operationId: 'same-review-op',
    state: 'succeeded',
    at: T0 + 10,
    operator: callerOne,
    detail: { call: 'a' },
    ...overrides,
  });
  const a = record();
  const b = record({ operator: callerTwo, detail: { call: 'b' } });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(b.deduplicated, undefined, '跨 caller 同 ID 是独立操作，不得误去重');
  assert.equal(a.operation.actor, 'agent');

  const replayA = record();
  assert.equal(replayA.deduplicated, true);
  assert.equal(replayA.operation.clientId, 1, '同 caller 重试必须取回 client 1 的记录');
  assert.equal(replayA.operation.detail.call, 'a');
  const replayB = record({ operator: callerTwo, detail: { call: 'b' } });
  assert.equal(replayB.deduplicated, true);
  assert.equal(replayB.operation.clientId, 2, '同 caller 重试必须取回 client 2 的记录');
  assert.equal(replayB.operation.detail.call, 'b');

  // 第二轮同 session 同 ID：跨轮独立；回放第一轮仍取回第一轮记录。
  const ended = store.endRound({
    devSessionId: first.devSessionId,
    roundId: first.roundId,
    runtimeSessionId: 'serial-review-1',
    expectedGeneration: 1,
    reason: 'closed',
    at: T0 + 20,
  });
  assert.equal(ended.ok, true, JSON.stringify(ended));
  const second = store.openRound({
    projectKey: PROJECT,
    objectKey: 'serial:target:review-dedup',
    identityKind: 'serial-target',
    identityTrusted: true,
    role: 'serial',
    targetDeviceId: BOARD,
    runtimeSessionId: 'serial-review-2',
    channelId: 'serial-review-2:serial',
    generation: 2,
    operationKey: 'open-review-dedup-2',
    at: T0 + 30,
  });
  assert.equal(typeof second.roundId, 'string');
  assert.equal(second.devSessionId, first.devSessionId, '同对象第二轮沿用同一持久卡');
  const roundTwoOp = record({
    roundId: second.roundId,
    runtimeSessionId: 'serial-review-2',
    detail: { call: 'round-2' },
  });
  assert.equal(roundTwoOp.ok, true);
  assert.notEqual(roundTwoOp.roundId, first.roundId);
  const replayRoundOne = record();
  assert.equal(replayRoundOne.deduplicated, true);
  assert.equal(replayRoundOne.operation.roundId, first.roundId, '跨轮同 ID 回放不得返回另一轮记录');
  assert.equal(replayRoundOne.operation.detail.call, 'a');

  // 显式 runtimeSessionId 记录后，省略可推导 runtimeSessionId 的重试仍命中同一完整键。
  const explicitRuntime = record({
    roundId: second.roundId,
    runtimeSessionId: 'serial-review-2',
    operationId: 'omit-runtime-review-op',
    detail: { call: 'explicit-runtime' },
  });
  assert.equal(explicitRuntime.ok, true);
  const countBeforeOmitted = store.getSummary(first.devSessionId, { scope: SCOPE }).operationCount;
  const omittedRuntime = record({
    roundId: second.roundId,
    runtimeSessionId: undefined,
    operationId: 'omit-runtime-review-op',
    detail: { call: 'explicit-runtime' },
  });
  assert.equal(omittedRuntime.deduplicated, true, '省略可推导 runtimeSessionId 必须命中同一完整键');
  assert.equal(omittedRuntime.operation.runtimeSessionId, 'serial-review-2');
  assert.equal(store.getSummary(first.devSessionId, { scope: SCOPE }).operationCount, countBeforeOmitted, '重试不得把计数 +1');
  assert.equal(store.compact(), true, 'compact 后操作记录进入快照');

  const restarted = new PersistentSessionStore({ filePath, now: () => clock.value });
  const afterRestartA = restarted.recordOperation({
    devSessionId: first.devSessionId,
    roundId: first.roundId,
    runtimeSessionId: 'serial-review-1',
    kind: 'flash',
    role: 'flash',
    operationId: 'same-review-op',
    state: 'succeeded',
    at: T0 + 50,
    operator: callerOne,
    detail: { call: 'a' },
  });
  assert.equal(afterRestartA.deduplicated, true);
  assert.equal(afterRestartA.operation.clientId, 1, '重启后同 caller 同轮重试仍取回 client 1');
  assert.equal(afterRestartA.operation.roundId, first.roundId);
  assert.equal(afterRestartA.operation.detail.call, 'a');
  const afterRestartOmitted = restarted.recordOperation({
    devSessionId: first.devSessionId,
    roundId: second.roundId,
    kind: 'flash',
    role: 'flash',
    operationId: 'omit-runtime-review-op',
    state: 'succeeded',
    at: T0 + 60,
    operator: callerOne,
    detail: { call: 'explicit-runtime' },
  });
  assert.equal(afterRestartOmitted.deduplicated, true, '重启后省略 runtimeSessionId 仍幂等');
  assert.equal(afterRestartOmitted.operation.runtimeSessionId, 'serial-review-2');
  assert.equal(restarted.getSummary(first.devSessionId, { scope: SCOPE }).operationCount, countBeforeOmitted);
});
