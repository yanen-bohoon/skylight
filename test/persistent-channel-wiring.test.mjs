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
  const token = clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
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
  return { dir, home, clock, registry, root, harness, token, call, callDebug, callShell, cards, serialTransports, adapterFactory, dispose };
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
