/**
 * 明窗设备生命周期 第三阶段返工第 4 轮正式回归（788bab6 复审）。
 *
 * 覆盖：
 * - B-R3-1：会话在深睡离线后 serial_close（session-closed 观测边界），再以同一稳定身份重开新会话，
 *   新会话 open() 窗口的 ROM 深睡横幅不得跨 session-closed 确认旧周期；新会话 boot/wake-boot 归新
 *   bootEpoch/sessionId 且排在 online/migrated(ep2) 之后，同端口与跨端口一致；
 * - 新会话 open 窗口只有普通 boot 时新 boot 不丢、旧周期不 complete；
 * - 同会话离线重连（不 serial_close）保持 wakeups:1/complete:1（不回归第 3 轮）；
 * - deriveTimelineCycles 反例：sleep-enter 清理 pendingOfflineWake/awaitingWake、session-closed 边界收口；
 * - 初次 serial_open({waitForDeviceMs}) 内部重试：失败尝试的 BOOT/SLEEP 不泄漏进最终时间线，
 *   失败尝试含 SLEEP 时成功尝试自身 SLEEP 仍正常记录。
 *
 * 全部走生产组合根 createHostServices + 真实 HTTP /mcp + 持久化时间线 + serial_raw_read / serial_read 回读，
 * 仅使用隔离替身（fake transport、in-memory catalog、虚拟时钟），不接真机。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { resolveScope } from '../host/project-scope.js';
import * as protocol from '../host/protocol.js';
import { deriveTimelineCycles } from '../host/device-evidence.js';

const PROJECT = 'proj-stage3-rework4';
const ROOT_TOKEN = Buffer.alloc(32, 41).toString('base64url');
const pnp = (id, port) => ({ path: port, pnpId: id });

const BOOT_BANNER = 'ESP-ROM:esp32s3-20210327\r\nrst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\nI (10) boot: ready\r\n';
const SLEEP_ENTER = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds\r\n';
const WAKE_ROM_LINE = 'rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)';
const WAKE_BANNER = `ESP-ROM:esp32s3-20210327\r\n${WAKE_ROM_LINE}\r\nI (15) boot: ready after deep sleep\r\n`;

class FakeTransport {
  constructor({ onOpen = null } = {}) {
    this.opened = false;
    this.closed = false;
    this.sent = [];
    this.signals = [];
    this.dataListener = null;
    this.closeListener = null;
    this.onOpen = onOpen;
  }
  async open() {
    this.opened = true;
    await this.onOpen?.(this);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeListener?.();
  }
  onClose(listener) { this.closeListener = listener; return () => { if (this.closeListener === listener) this.closeListener = null; }; }
  onError() { return () => {}; }
  onData(listener) { this.dataListener = listener; return () => { if (this.dataListener === listener) this.dataListener = null; }; }
  async write(data) { this.sent.push(String(data)); }
  async setSignals(signal) { this.signals.push(signal); }
  emitData(text) { this.dataListener?.(text); }
  emitClose() {
    this.closed = true;
    const listener = this.closeListener;
    this.closeListener = null;
    listener?.();
  }
}

function createCatalog(initial = []) {
  return {
    ports: initial.map((port) => ({ ...port })),
    async list() { return this.ports; },
  };
}

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await wait(10);
  }
}

async function createStack(t, { initialPorts = [], onOpen = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r4-'));
  const clock = { value: 1_800_000_000_000 };
  const catalog = createCatalog(initialPorts);
  const transports = [];
  const root = createHostServices({
    env: {},
    dataDir: path.join(dir, 'data'),
    logsDir: path.join(dir, 'logs'),
    warn: () => {},
    catalog,
    transportFactory: () => {
      const transport = new FakeTransport({ onOpen: onOpen ? (current) => onOpen(current, stack) : null });
      transports.push(transport);
      return transport;
    },
    now: () => clock.value,
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root, now: () => clock.value });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokens = new Map();
  const stack = {
    dir,
    catalog,
    clock,
    transports,
    root,
    latestTransport: () => {
      const open = transports.filter((entry) => entry.opened && !entry.closed);
      return open[open.length - 1] ?? null;
    },
    callMcp: async (name, params = {}) => {
      if (!tokens.has(PROJECT)) tokens.set(PROJECT, clients.register({ kind: 'mcp', projectKey: PROJECT }).token);
      const response = await fetch(`${baseUrl}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(tokens.get(PROJECT))}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name, arguments: { project: PROJECT, ...params } },
        }),
      });
      const body = await response.json();
      return {
        isError: body.result?.isError === true ? true : undefined,
        payload: JSON.parse(body.result.content[0].text),
      };
    },
    openSession: async ({ portPath = 'COM7', stableId, ...rest } = {}) => {
      const opened = await stack.callMcp('serial_open', { port: portPath, stableId, baudRate: 115200, ...rest });
      assert.equal(opened.isError, undefined, JSON.stringify(opened));
      assert.equal(opened.payload.ok, true, JSON.stringify(opened));
      const id = opened.payload.session.id;
      const session = root.sessions.getSession(id, { scope: resolveScope({ level: 'project', projectKey: PROJECT }) });
      await waitUntil(() => session.getState() === 'connected', 5000, `session ${stableId} connected`);
      return { id, session };
    },
    events: async (stableId) => (await root.timeline.query({ projectKey: PROJECT, deviceId: stableId })).events,
    report: async (stableId) => (await stack.callMcp('serial_status', { stableId })).payload,
    stop: async () => {
      await host.close();
      await root.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
  t.after(stack.stop);
  return stack;
}

/** 走到 sleep-enter → offline（physicalSleep:true）前段。 */
async function driveIntoDeepSleep(stack, stableId, session) {
  const transport = stack.latestTransport();
  transport.emitData(BOOT_BANNER);
  await waitUntil(async () => (await stack.events(stableId)).some((e) => e.kind === 'boot'), 3000, 'initial boot');
  transport.emitData(SLEEP_ENTER);
  await waitUntil(async () => (await stack.events(stableId)).some((e) => e.kind === 'sleep-enter'), 3000, 'sleep-enter');
  stack.catalog.ports = [];
  transport.emitClose();
  await waitUntil(() => session.getState() === 'waiting-device', 3000, 'waiting-device');
  const offline = await waitUntil(async () => (await stack.events(stableId)).find((e) => e.kind === 'offline') ?? null, 3000, 'offline event');
  assert.equal(offline.details?.physicalSleep, true);
  stack.clock.value += 300_000;
}

/** 深睡离线后显式 serial_close，等 session-closed 观测边界落盘。 */
async function closeClosedSession(stack, stableId, session) {
  const closed = await stack.callMcp('serial_close', { devSessionId: session.id });
  assert.equal(closed.payload?.ok, true, JSON.stringify(closed));
  await waitUntil(async () => (await stack.events(stableId)).some((e) => e.kind === 'session-closed'), 3000, 'session-closed');
}

/** wake-boot 证据引用必须能按 raw.byteOffset 与 log.offsetBytes 精确回读 DEEPSLEEP_RESET 行。 */
async function assertWakeReadback(stack, wake) {
  const logRef = wake.evidenceRefs?.find((ref) => ref.kind === 'log');
  const rawRef = wake.evidenceRefs?.find((ref) => ref.kind === 'raw');
  assert.ok(logRef && rawRef, JSON.stringify(wake.evidenceRefs));
  assert.ok(Number.isInteger(rawRef.byteOffset) && Number.isInteger(logRef.offsetBytes), JSON.stringify(wake.evidenceRefs));
  const raw = await stack.callMcp('serial_raw_read', { devSessionId: rawRef.sessionId, byteOffset: rawRef.byteOffset, maxBytes: 120 });
  assert.equal(raw.isError, undefined, JSON.stringify(raw));
  const rawText = Buffer.from(raw.payload.bytes, 'base64').toString('utf8');
  assert.equal(rawText.split(/\r?\n/)[0], WAKE_ROM_LINE, 'raw byteOffset 必须精确回读 ROM 复位原因行');
  const arch = await waitUntil(async () => {
    const res = await stack.callMcp('serial_read', { devSessionId: logRef.sessionId, offsetBytes: logRef.offsetBytes, maxBytes: 512 });
    if (res.isError) return null;
    const decoded = Buffer.from(res.payload.bytes, 'base64').toString('utf8');
    const rows = decoded.trim().split('\n').map((line) => JSON.parse(line));
    return rows.some((row) => row.x.replace(/\r?\n$/, '') === WAKE_ROM_LINE) ? rows : null;
  }, 3000, 'archive readback by offsetBytes');
  assert.equal(arch[0].x.replace(/\r?\n$/, ''), WAKE_ROM_LINE, 'log.offsetBytes 必须精确指向该 wake-boot 行');
}

/* ───────────────────────── B-R3-1：session-closed 后新会话 open 窗口唤醒跨会话不误计 ───────────────────────── */

test('R4-01 session-closed 后新会话 open 窗口 ROM 深睡横幅：同端口 COM7 与跨端口 COM7→COM9 均 wakeups:0/complete:0，新会话 boot/wake-boot 归 ep2/新 sessionId 且排在段开启事件之后', async (t) => {
  for (const targetPort of ['COM7', 'COM9']) {
    let inject = false;
    const stableId = `USB\\VID_303A&PID_1001\\SN-R4-CROSS-${targetPort}`;
    const stack = await createStack(t, {
      initialPorts: [pnp(stableId, 'COM7')],
      onOpen: (transport) => { if (inject) transport.emitData(WAKE_BANNER); },
    });
    const { session: s1, id: id1 } = await stack.openSession({ portPath: 'COM7', stableId });
    await driveIntoDeepSleep(stack, stableId, s1);
    await closeClosedSession(stack, stableId, s1);

    inject = true;
    stack.catalog.ports = [pnp(stableId, targetPort)];
    const { session: s2, id: id2 } = await stack.openSession({ portPath: targetPort, stableId });
    await waitUntil(async () => (await stack.events(stableId)).filter((e) => e.kind === 'wake-boot').length === 1, 3000, `wake-boot ${targetPort}`);
    await waitUntil(async () => (await stack.events(stableId)).filter((e) => e.kind === 'boot').length === 2, 3000, `new session boot ${targetPort}`);

    const report = await stack.report(stableId);
    const shape = report.events.map((e) => `${e.seq}:${e.kind}(ep${e.bootEpoch},sid=${e.sessionId})`).join(' → ');
    assert.equal(report.cycles.wakeups, 0, `跨 session-closed 不得确认旧周期唤醒: ${shape}`);
    assert.equal(report.cycles.complete, 0, `跨 session-closed 不得产生完整周期: ${shape}`);
    assert.equal(report.cycles.items.some((item) => item.complete === true), false, shape);

    const oldItem = report.cycles.items[0];
    assert.equal(oldItem.bootEpoch, 1, shape);
    assert.equal(oldItem.complete, false, shape);
    assert.equal(oldItem.wakeupConfirmed, false, shape);
    assert.equal(oldItem.observationBoundary, false, '旧周期由物理 offline 闭合，不是 session-closed 观测边界闭合');
    assert.equal(oldItem.reason, 'missing-wake-boot-evidence', shape);
    assert.equal(report.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'missing-wake-boot-evidence'), true);

    const events = report.events;
    const closed = events.find((e) => e.kind === 'session-closed');
    assert.ok(closed && closed.bootEpoch === 1 && closed.sessionId === id1, shape);
    const segKind = targetPort === 'COM7' ? 'online' : 'migrated';
    const segStart = events.find((e) => e.kind === segKind && e.bootEpoch === 2);
    assert.ok(segStart && segStart.sessionId === id2, `新会话应开启 ${segKind}(ep2,s2): ${shape}`);
    assert.ok(segStart.seq > closed.seq, `新段开启必须晚于 session-closed: ${shape}`);

    const wakeBoots = events.filter((e) => e.kind === 'wake-boot');
    assert.equal(wakeBoots.length, 1, '只能有一条 wake-boot');
    const wake = wakeBoots[0];
    assert.equal(wake.bootEpoch, 2, 'wake-boot 必须落新 bootEpoch=2');
    assert.equal(wake.sessionId, id2, 'wake-boot 必须归新会话');
    assert.ok(wake.seq > segStart.seq, 'wake-boot 必须排在新段开启事件之后');
    assert.equal(wake.port.toUpperCase(), targetPort, 'wake-boot 端口为新端口');

    const boots = events.filter((e) => e.kind === 'boot');
    assert.equal(boots.length, 2, '旧会话与新会话 boot 各一条（新会话 boot 不被旧 bootRecordedForEpoch 吞掉）');
    assert.equal(boots[0].bootEpoch, 1);
    assert.equal(boots[1].bootEpoch, 2);
    assert.equal(boots[1].sessionId, id2);
    assert.ok(boots[1].seq > segStart.seq, '新会话 boot 必须排在新段开启事件之后');

    await assertWakeReadback(stack, wake);

    const newItem = report.cycles.items.at(-1);
    assert.equal(newItem.bootEpoch, 2, shape);
    assert.equal(newItem.complete, false, '新会话首个周期只有未配对的 wake-boot，不计唤醒/不完整');
    assert.equal(newItem.wakeupConfirmed, false, shape);
    assert.equal(newItem.wakeBootUnpaired, true, shape);
    assert.equal(s2.id, id2);
  }
});

test('R4-02 session-closed 后新会话 open 窗口只有普通 boot（无 wake-boot）：新 boot 不丢、旧周期不 complete、wakeups:0', async (t) => {
  let mode = 'none';
  const stableId = 'USB\\VID_302A&PID_1001\\SN-R4-BOOTONLY';
  const stack = await createStack(t, {
    initialPorts: [pnp(stableId, 'COM7')],
    onOpen: (transport) => { if (mode === 'boot') transport.emitData(BOOT_BANNER); },
  });
  const { session: s1, id: id1 } = await stack.openSession({ portPath: 'COM7', stableId });
  await driveIntoDeepSleep(stack, stableId, s1);
  await closeClosedSession(stack, stableId, s1);

  mode = 'boot';
  stack.catalog.ports = [pnp(stableId, 'COM7')];
  const { id: id2 } = await stack.openSession({ portPath: 'COM7', stableId });
  await waitUntil(async () => (await stack.events(stableId)).filter((e) => e.kind === 'boot').length === 2, 3000, 'new session boot');
  const report = await stack.report(stableId);
  const shape = report.events.map((e) => `${e.seq}:${e.kind}(ep${e.bootEpoch},sid=${e.sessionId})`).join(' → ');
  assert.equal(report.cycles.wakeups, 0, shape);
  assert.equal(report.cycles.complete, 0, shape);
  assert.equal(report.cycles.items[0].complete, false, shape);
  assert.equal(report.cycles.items[0].reason, 'missing-wake-boot-evidence', shape);
  assert.equal(report.events.some((e) => e.kind === 'sleep-enter' && e.bootEpoch === 2), false, '新会话未进入深睡，不得出现 sleep-enter');
  const boots = report.events.filter((e) => e.kind === 'boot');
  assert.equal(boots.length, 2, shape);
  assert.equal(boots[1].bootEpoch, 2, shape);
  assert.equal(boots[1].sessionId, id2, shape);
  assert.equal(boots[0].sessionId, id1, shape);
  assert.equal(report.events.some((e) => e.kind === 'wake-boot'), false, shape);
});

test('R4-03 同会话离线重连（不 serial_close）保留 wakeups:1/complete:1 且 wake-boot 归新 epoch（不回退第 3 轮）', async (t) => {
  let inject = false;
  const stableId = 'USB\\VID_303A&PID_1001\\SN-R4-SAME-SESSION';
  const stack = await createStack(t, {
    initialPorts: [pnp(stableId, 'COM7')],
    onOpen: (transport) => { if (inject) transport.emitData(WAKE_BANNER); },
  });
  const { session, id } = await stack.openSession({ portPath: 'COM7', stableId });
  await driveIntoDeepSleep(stack, stableId, session);
  inject = true;
  stack.catalog.ports = [pnp(stableId, 'COM7')];
  await waitUntil(() => session.getState() === 'connected' && stack.latestTransport()?.signals.length > 0, 5000, 'reconnected');
  await waitUntil(async () => (await stack.events(stableId)).filter((e) => e.kind === 'wake-boot').length === 1, 3000, 'wake-boot');
  const report = await stack.report(stableId);
  const shape = report.events.map((e) => `${e.seq}:${e.kind}(ep${e.bootEpoch},sid=${e.sessionId})`).join(' → ');
  assert.equal(report.cycles.wakeups, 1, shape);
  assert.equal(report.cycles.complete, 1, shape);
  const wake = report.events.find((e) => e.kind === 'wake-boot');
  assert.equal(wake.bootEpoch, 2, shape);
  assert.equal(wake.sessionId, id, shape);
  assert.equal(report.events.some((e) => e.kind === 'session-closed'), false, shape);
  await assertWakeReadback(stack, wake);
});

/* ───────────────────────── 纯函数 deriveTimelineCycles 反例（5.1 与 session-closed 边界） ───────────────────────── */

const ref = (n, sessionId = 's1') => {
  const at = 1_800_000_000_000 + n * 1000;
  const base = {
    archiveId: 'arc_test_rework4',
    channelId: `${sessionId}:serial`,
    sessionId,
    source: 'serial',
    at,
  };
  return [
    { kind: 'log', ...base, lineCursor: n, offsetBytes: n * 40, length: 40, sha256: 'f'.repeat(64) },
    { kind: 'raw', ...base, byteOffset: n * 30, length: 30, sha256: '2'.repeat(64) },
  ];
};
const atIso = (n) => new Date(1_800_000_000_000 + n * 1000).toISOString();
const baseSleepCycle = () => [
  { seq: 1, kind: 'online', at: atIso(0), bootEpoch: 1, details: { wakeup: false }, evidenceRefs: ref(1) },
  { seq: 2, kind: 'boot', at: atIso(1), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(2) },
  { seq: 3, kind: 'sleep-enter', at: atIso(2), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(3) },
  { seq: 4, kind: 'offline', at: atIso(3), bootEpoch: 1, details: { physicalSleep: true }, evidenceRefs: ref(4) },
];
const ev = (seq, kind, extra = {}) => ({ seq, kind, at: atIso(seq + 10), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(seq), ...extra });

test('R4-04 纯函数 deriveTimelineCycles：sleep-enter 清空 pendingOfflineWake 是活代码；session-closed 前后序均不得确认旧周期；正向仍 1/1', () => {
  // 5.1 反例：wake-boot 之后、online 之前插入 sleep-enter 必须清空暂存并收口 awaitingWake → 0/0。
  const sleepEnterBetween = [
    ...baseSleepCycle(),
    ev(5, 'wake-boot'),
    ev(6, 'sleep-enter'),
    { ...ev(7, 'online'), bootEpoch: 2 },
    { ...ev(8, 'boot'), bootEpoch: 2 },
  ];
  const c1 = deriveTimelineCycles(sleepEnterBetween, []);
  assert.equal(c1.wakeups, 0, JSON.stringify(c1.items.map((i) => [i.complete, i.reason])));
  assert.equal(c1.complete, 0);
  assert.equal(c1.items[0].wakeupConfirmed, false);
  assert.equal(c1.items[0].reason, 'missing-wake-boot-evidence');

  // 专家 5.1 原序列：wake-boot → sleep-enter → online → boot 不得确认前周期。
  const literal = [
    { seq: 1, kind: 'online', at: atIso(0), bootEpoch: 1, evidenceRefs: ref(1) },
    { seq: 2, kind: 'boot', at: atIso(1), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(2) },
    { seq: 3, kind: 'sleep-enter', at: atIso(2), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(3) },
    { seq: 4, kind: 'offline', at: atIso(3), bootEpoch: 1, details: { physicalSleep: true }, evidenceRefs: ref(4) },
    ev(5, 'wake-boot'),
    ev(6, 'sleep-enter'),
    { ...ev(7, 'online'), bootEpoch: 2 },
    { ...ev(8, 'boot'), bootEpoch: 2 },
  ];
  const cLiteral = deriveTimelineCycles(literal, []);
  assert.equal(cLiteral.wakeups, 0);
  assert.equal(cLiteral.complete, 0);
  assert.equal(cLiteral.items[0].complete, false);
  assert.equal(cLiteral.items[0].wakeupConfirmed, false);

  // session-closed 在 wake-boot 之前：边界收口 awaitingWake，后续 online 不得确认旧周期。
  const closedBeforeWake = [
    ...baseSleepCycle(),
    ev(5, 'session-closed'),
    ev(6, 'wake-boot'),
    { ...ev(7, 'online'), bootEpoch: 2 },
    { ...ev(8, 'boot'), bootEpoch: 2 },
  ];
  const cClosedBefore = deriveTimelineCycles(closedBeforeWake, []);
  assert.equal(cClosedBefore.wakeups, 0);
  assert.equal(cClosedBefore.complete, 0);
  assert.equal(cClosedBefore.items[0].complete, false);
  assert.equal(cClosedBefore.items[0].wakeupConfirmed, false);
  assert.equal(cClosedBefore.items[0].reason, 'missing-wake-boot-evidence');

  // session-closed 在 wake-boot 之后：同样不得把暂存 wake-boot 偷接到下一段。
  const closedAfterWake = [
    ...baseSleepCycle(),
    ev(5, 'wake-boot'),
    ev(6, 'session-closed'),
    { ...ev(7, 'online'), bootEpoch: 2 },
    { ...ev(8, 'boot'), bootEpoch: 2 },
  ];
  const cClosedAfter = deriveTimelineCycles(closedAfterWake, []);
  assert.equal(cClosedAfter.wakeups, 0);
  assert.equal(cClosedAfter.complete, 0);
  assert.equal(cClosedAfter.items[0].complete, false);

  // 正向不回退：紧邻 offline 的 wake-boot + online/migrated(ep2) + boot(ep2) 仍确认 1 次。
  for (const reopenKind of ['online', 'migrated']) {
    const positive = [
      ...baseSleepCycle(),
      ev(5, 'wake-boot'),
      { ...ev(6, reopenKind), bootEpoch: 2, details: reopenKind === 'migrated' ? { wakeup: false, connection: 'reconnect' } : { wakeup: false } },
      { ...ev(7, 'boot'), bootEpoch: 2 },
    ];
    const c = deriveTimelineCycles(positive, []);
    assert.equal(c.wakeups, 1, reopenKind);
    assert.equal(c.complete, 1, reopenKind);
    assert.equal(c.items[0].complete, true, reopenKind);
  }
});

/* ───────────────────────── 非阻断 5.2：初开 waitForDeviceMs 重试失败尝试不泄漏 ───────────────────────── */

test('R4-05 初次 serial_open({waitForDeviceMs}) 首试吐 BOOT+SLEEP 后抛 access-denied、二试成功只吐 BOOT：最终时间线无失败 sleep-enter，随后物理离线 physicalSleep:false', async (t) => {
  let attempts = 0;
  const stableId = 'USB\\VID_303A&PID_1001\\SN-R4-INIT-RETRY-NOSLEEP';
  const stack = await createStack(t, {
    initialPorts: [pnp(stableId, 'COM7')],
    onOpen: async (transport) => {
      attempts += 1;
      if (attempts === 1) {
        transport.emitData(BOOT_BANNER + SLEEP_ENTER);
        throw Object.assign(new Error('access denied'), { code: 'port/access-denied' });
      }
      transport.emitData(BOOT_BANNER);
    },
  });
  const opened = await stack.callMcp('serial_open', { port: 'COM7', stableId, baudRate: 115200, waitForDeviceMs: 1200 });
  assert.equal(opened.isError, undefined, JSON.stringify(opened));
  assert.equal(opened.payload.ok, true, JSON.stringify(opened));
  assert.equal(attempts, 2, '应经历首试失败与二试成功');
  const session = stack.root.sessions.getSession(opened.payload.session.id, { scope: resolveScope({ level: 'project', projectKey: PROJECT }) });
  await waitUntil(() => session.getState() === 'connected', 3000, 'connected after retry');
  await wait(400);
  const events = await stack.events(stableId);
  assert.deepEqual(events.map((e) => e.kind), ['online', 'boot'], '失败尝试 BOOT+SLEEP 不得泄漏，只有成功尝试的 boot');
  assert.equal(events.filter((e) => e.kind === 'boot').length, 1);
  assert.equal(events[0].bootEpoch, 1);
  assert.equal(events[1].bootEpoch, 1);
  const report = await stack.report(stableId);
  assert.equal(report.cycles.wakeups, 0);
  assert.equal(report.cycles.complete, 0);
  // 随后物理离线：成功会话从未观测到 sleep-enter → physicalSleep 必须 false，不误计深睡/唤醒。
  stack.catalog.ports = [];
  stack.latestTransport().emitClose();
  await waitUntil(() => session.getState() === 'waiting-device', 3000, 'waiting-device');
  const offline = await waitUntil(async () => (await stack.events(stableId)).find((e) => e.kind === 'offline') ?? null, 3000, 'offline');
  assert.equal(offline.details?.physicalSleep, false, '失败尝试的 sleep-enter 不得污染成功会话的 physicalSleep');
  assert.equal((await stack.report(stableId)).cycles.wakeups, 0);
});

test('R4-06 初次 serial_open({waitForDeviceMs}) 首试失败吐 BOOT+SLEEP、二试成功也吐 BOOT+SLEEP：成功尝试的 sleep-enter 仍正常记录且仅一条，离线 physicalSleep:true', async (t) => {
  let attempts = 0;
  const stableId = 'USB\\VID_303A&PID_1001\\SN-R4-INIT-RETRY-SLEEP';
  const stack = await createStack(t, {
    initialPorts: [pnp(stableId, 'COM7')],
    onOpen: async (transport) => {
      attempts += 1;
      if (attempts === 1) {
        transport.emitData(BOOT_BANNER + SLEEP_ENTER);
        throw Object.assign(new Error('access denied'), { code: 'port/access-denied' });
      }
      transport.emitData(BOOT_BANNER + SLEEP_ENTER);
    },
  });
  const opened = await stack.callMcp('serial_open', { port: 'COM7', stableId, baudRate: 115200, waitForDeviceMs: 1200 });
  assert.equal(opened.isError, undefined, JSON.stringify(opened));
  assert.equal(opened.payload.ok, true, JSON.stringify(opened));
  assert.equal(attempts, 2);
  const session = stack.root.sessions.getSession(opened.payload.session.id, { scope: resolveScope({ level: 'project', projectKey: PROJECT }) });
  await waitUntil(() => session.getState() === 'connected', 3000, 'connected after retry');
  await waitUntil(async () => (await stack.events(stableId)).some((e) => e.kind === 'sleep-enter'), 3000, 'success sleep-enter');
  await wait(200);
  const events = await stack.events(stableId);
  assert.deepEqual(events.map((e) => e.kind), ['online', 'boot', 'sleep-enter'], '只有成功尝试的一组 boot+sleep-enter，无重复');
  assert.equal(events.filter((e) => e.kind === 'boot').length, 1);
  assert.equal(events.filter((e) => e.kind === 'sleep-enter').length, 1);
  const report = await stack.report(stableId);
  assert.equal(report.cycles.wakeups, 0);
  assert.equal(report.cycles.complete, 0);
  stack.catalog.ports = [];
  stack.latestTransport().emitClose();
  await waitUntil(() => session.getState() === 'waiting-device', 3000, 'waiting-device');
  const offline = await waitUntil(async () => (await stack.events(stableId)).find((e) => e.kind === 'offline') ?? null, 3000, 'offline');
  assert.equal(offline.details?.physicalSleep, true, '成功尝试自身观测到的 sleep-enter 应正常标 physicalSleep:true');
  assert.equal((await stack.report(stableId)).cycles.wakeups, 0, '无 wake-boot 仍不计唤醒');
});
