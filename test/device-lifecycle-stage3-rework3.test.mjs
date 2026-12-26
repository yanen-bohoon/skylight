/**
 * 明窗设备生命周期 第三阶段返工第 3 轮正式回归（270927b 复审）。
 *
 * 覆盖：
 * - 重连 transport.open() 窗口到达的 ROM 深睡横幅（同端口 COM7 与跨端口 COM7→COM9）；
 * - 重连 setSignals({dtr:false,rts:false}) 阶段到达的 ROM 横幅；
 * - 证据层重连窗口兜底：即使数据帧先于 connected 帧到达也不落旧 epoch 重复 wake-boot；
 * - deriveTimelineCycles 纯函数对「wake-boot 先于紧邻 online/migrated 落盘」的持久化序列兜底，
 *   且不跨两次独立断线（T4）偷接证据；
 * - 重连首次 open 失败（access-denied，open 内吐出 ROM 横幅）后第二次成功：失败代次暂存行不残留、不重复。
 *
 * 全部走生产组合根 createHostServices + 真实 HTTP /mcp + 持久化时间线 + serial_raw_read / serial_read 回读，
 * 仅使用隔离替身（fake transport、in-memory catalog、fake cp.spawn、注入虚拟时钟），不接真机。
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
import { DeviceEvidenceService, deriveTimelineCycles } from '../host/device-evidence.js';
import * as face from '../host/mcp-face.js';

const PROJECT = 'proj-stage3-rework3';
const ROOT_TOKEN = Buffer.alloc(32, 31).toString('base64url');
const pnp = (id, port) => ({ path: port, pnpId: id });

const BOOT_BANNER = 'ESP-ROM:esp32s3-20210327\r\nrst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\nI (10) boot: ready\r\n';
const SLEEP_ENTER = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds\r\n';
const WAKE_ROM_LINE = 'rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)';
const WAKE_BANNER = `ESP-ROM:esp32s3-20210327\r\n${WAKE_ROM_LINE}\r\nI (15) boot: ready after deep sleep\r\n`;

class FakeTransport {
  constructor({ onOpen = null, onSetSignals = null } = {}) {
    this.opened = false;
    this.closed = false;
    this.sent = [];
    this.signals = [];
    this.dataListener = null;
    this.closeListener = null;
    this.onOpen = onOpen;
    this.onSetSignals = onSetSignals;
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
  async setSignals(signal) {
    this.signals.push(signal);
    await this.onSetSignals?.(this, signal);
  }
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

async function createStack(t, { initialPorts = [], clock = null, onOpen = null, onSetSignals = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 's3-r3-'));
  const sharedClock = clock ?? { value: 1_800_000_000_000 };
  const catalog = createCatalog(initialPorts);
  const transports = [];
  const root = createHostServices({
    env: {},
    dataDir: path.join(dir, 'data'),
    logsDir: path.join(dir, 'logs'),
    warn: () => {},
    catalog,
    transportFactory: () => {
      const transport = new FakeTransport({
        onOpen: onOpen ? (current) => onOpen(current, stack) : null,
        onSetSignals: onSetSignals ? (current, signal) => onSetSignals(current, signal, stack) : null,
      });
      transports.push(transport);
      return transport;
    },
    now: () => sharedClock.value,
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root, now: () => sharedClock.value });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokens = new Map();
  const stack = {
    dir,
    catalog,
    clock: sharedClock,
    transports,
    root,
    host,
    baseUrl,
    latestTransport: () => {
      const open = transports.filter((entry) => entry.opened && !entry.closed);
      return open[open.length - 1] ?? null;
    },
    callMcp: async (name, params = {}) => {
      const projectKey = params.project ?? PROJECT;
      if (!tokens.has(projectKey)) tokens.set(projectKey, clients.register({ kind: 'mcp', projectKey }).token);
      const response = await fetch(`${baseUrl}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(tokens.get(projectKey))}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name, arguments: { project: projectKey, ...params } },
        }),
      });
      const body = await response.json();
      return {
        isError: body.result?.isError === true ? true : undefined,
        payload: JSON.parse(body.result.content[0].text),
      };
    },
    openSession: async ({ portPath = 'COM7', stableId } = {}) => {
      const opened = await stack.callMcp('serial_open', { port: portPath, stableId, baudRate: 115200 });
      assert.equal(opened.isError, undefined, JSON.stringify(opened));
      assert.equal(opened.payload.ok, true, JSON.stringify(opened));
      const id = opened.payload.session.id;
      const session = root.sessions.getSession(id, { scope: resolveScope({ level: 'project', projectKey: PROJECT }) });
      await waitUntil(() => session.getState() === 'connected', 5000, `session ${stableId} connected`);
      return { id, session };
    },
    events: async (stableId) => (await root.timeline.query({ projectKey: PROJECT, deviceId: stableId })).events,
    stop: async () => {
      await host.close();
      await root.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
  t.after(stack.stop);
  return stack;
}

/** 共用的 sleep-enter → offline → 300s 推进前段。 */
async function driveIntoDeepSleep(stack, stableId, session) {
  const firstTransport = stack.latestTransport();
  firstTransport.emitData(BOOT_BANNER);
  await waitUntil(async () => (await stack.events(stableId)).some((e) => e.kind === 'boot'), 3000, 'initial boot');
  firstTransport.emitData(SLEEP_ENTER);
  await waitUntil(async () => (await stack.events(stableId)).some((e) => e.kind === 'sleep-enter'), 3000, 'sleep-enter');
  stack.catalog.ports = [];
  firstTransport.emitClose();
  await waitUntil(() => session.getState() === 'waiting-device', 3000, 'waiting-device');
  const offline = await waitUntil(async () => {
    const offlineEvent = (await stack.events(stableId)).find((e) => e.kind === 'offline');
    return offlineEvent ?? null;
  }, 3000, 'offline event');
  assert.equal(offline.details?.physicalSleep, true);
  stack.clock.value += 300_000;
}

/** 校验恰好一条 wake-boot、其 epoch 归属新段、且 ref 可经 raw/归档精确回读到 DEEPSLEEP_RESET 行。 */
async function assertSingleWakeEvidence(stack, { stableId, expectedEpoch, expectedPort, expectedSessionId }) {
  const report = (await stack.callMcp('serial_status', { stableId })).payload;
  assert.equal(report.cycles.wakeups, 1, JSON.stringify(report.events.map((e) => `${e.seq}:${e.kind}(ep${e.bootEpoch})`)));
  assert.equal(report.cycles.complete, 1);

  const events = report.events;
  const offlineIdx = events.findIndex((e) => e.kind === 'offline');
  const wakeBoots = events.filter((e) => e.kind === 'wake-boot');
  assert.equal(wakeBoots.length, 1, '只能有一条 wake-boot，不得重复');
  const wake = wakeBoots[0];
  const wakeIdx = events.indexOf(wake);
  assert.ok(wakeIdx > offlineIdx, 'wake-boot 必须排在 offline 之后');
  assert.equal(wake.bootEpoch, expectedEpoch, 'wake-boot 必须落在新 bootEpoch 下');
  assert.equal(wake.port.toUpperCase(), expectedPort.toUpperCase());
  assert.equal(wake.sessionId, expectedSessionId);

  // 在新段开启事件（online/migrated，epoch=expectedEpoch）之后落盘。
  const segStartSeq = Math.max(...events.filter((e) => (e.kind === 'online' || e.kind === 'migrated') && e.bootEpoch === expectedEpoch).map((e) => e.seq));
  assert.ok(wake.seq > segStartSeq, `wake-boot seq(${wake.seq}) 应大于新段开启 seq(${segStartSeq})`);

  const boots = events.filter((e) => e.kind === 'boot');
  assert.equal(boots.length, 2, '初始 boot 与新段 boot 各一条');
  assert.equal(boots[1].bootEpoch, expectedEpoch);
  assert.ok(boots[1].seq > segStartSeq, '新段 boot 也落在新段开启事件之后');

  const logRef = wake.evidenceRefs.find((item) => item.kind === 'log');
  const rawRef = wake.evidenceRefs.find((item) => item.kind === 'raw');
  assert.ok(logRef && rawRef && Number.isInteger(rawRef.byteOffset) && Number.isInteger(logRef.offsetBytes));

  // serial_raw_read(byteOffset: rawRef.byteOffset) 回读原始行。
  const raw = await stack.callMcp('serial_raw_read', { devSessionId: rawRef.sessionId, byteOffset: rawRef.byteOffset, maxBytes: 120 });
  assert.equal(raw.isError, undefined, JSON.stringify(raw));
  const rawText = Buffer.from(raw.payload.bytes, 'base64').toString('utf8');
  assert.equal(rawText.split(/\r?\n/)[0], WAKE_ROM_LINE, 'raw byteOffset 必须精确回读 ROM 复位原因行');

  // serial_read(offsetBytes: logRef.offsetBytes) 回读归档行（lines.ndjson 的 x 字段为原始行文本）。
  const arch = await waitUntil(async () => {
    const res = await stack.callMcp('serial_read', { devSessionId: logRef.sessionId, offsetBytes: logRef.offsetBytes, maxBytes: 512 });
    if (res.isError) return null;
    const decoded = Buffer.from(res.payload.bytes, 'base64').toString('utf8');
    const rows = decoded.trim().split('\n').map((line) => JSON.parse(line));
    return rows.some((row) => row.x.replace(/\r?\n$/, '') === WAKE_ROM_LINE) ? rows : null;
  }, 3000, 'archive readback by offsetBytes');
  assert.equal(arch[0].x.replace(/\r?\n$/, ''), WAKE_ROM_LINE, 'offsetBytes 必须精确指向该 wake-boot 行');

  return { report, wake };
}

/* ───────────────────────── 生产组合根：open() 窗口横幅 ───────────────────────── */

test('R3-01 重连 transport.open() 内同步到达 ROM DEEPSLEEP_RESET：同端口 COM7 计 wakeups:1/complete:1、单条 wake-boot、新 epoch、refs 精确回读', async (t) => {
  let emitInOpen = false;
  const stableId = 'USB\\VID_303A&PID_1001\\SN-R3-SAME';
  const stack = await createStack(t, {
    initialPorts: [pnp(stableId, 'COM7')],
    onOpen: (transport) => { if (emitInOpen) transport.emitData(WAKE_BANNER); },
  });
  const { session, id } = await stack.openSession({ portPath: 'COM7', stableId });
  await driveIntoDeepSleep(stack, stableId, session);
  emitInOpen = true;
  stack.catalog.ports = [pnp(stableId, 'COM7')];
  await waitUntil(() => session.getState() === 'connected' && stack.latestTransport()?.signals.length > 0, 5000, 'reconnected');
  await waitUntil(async () => (await stack.events(stableId)).filter((e) => e.kind === 'wake-boot').length === 1, 3000, 'wake-boot written');
  await assertSingleWakeEvidence(stack, { stableId, expectedSessionId: id, expectedEpoch: 2, expectedPort: 'COM7' });
});

test('R3-02 跨端口 COM7→COM9 重连 transport.open() 内同步到达 ROM DEEPSLEEP_RESET：migrated(ep2) 之后单条 wake-boot、计 1/1、refs 精确回读', async (t) => {
  let emitInOpen = false;
  const stableId = 'USB\\VID_303A&PID_1001\\SN-R3-CROSS';
  const stack = await createStack(t, {
    initialPorts: [pnp(stableId, 'COM7')],
    onOpen: (transport) => { if (emitInOpen) transport.emitData(WAKE_BANNER); },
  });
  const { session, id } = await stack.openSession({ portPath: 'COM7', stableId });
  await driveIntoDeepSleep(stack, stableId, session);
  emitInOpen = true;
  stack.catalog.ports = [pnp(stableId, 'COM9')];
  await waitUntil(() => session.getState() === 'connected'
    && String(session.getInfo().path).toUpperCase() === 'COM9'
    && stack.latestTransport()?.signals.length > 0, 5000, 'migrated connected');
  await waitUntil(async () => (await stack.events(stableId)).filter((e) => e.kind === 'wake-boot').length === 1, 3000, 'wake-boot written');
  const { report } = await assertSingleWakeEvidence(stack, { stableId, expectedSessionId: id, expectedEpoch: 2, expectedPort: 'COM9' });
  assert.equal(report.events.some((e) => e.kind === 'migrated' && e.bootEpoch === 2 && e.toPort.toUpperCase() === 'COM9'), true);
});

test('R3-03 重连 setSignals({dtr:false,rts:false}) 阶段到达 ROM 横幅：同端口与跨端口均 wakeups:1、complete:1、无重复 wake-boot', async (t) => {
  for (const target of ['COM7', 'COM9']) {
    let phase = 0;
    const signalsSeen = [];
    const stableId = `USB\\VID_303A&PID_1001\\SN-R3-SIG-${target}`;
    const stack = await createStack(t, {
      initialPorts: [pnp(stableId, 'COM7')],
      onSetSignals: (transport, signal) => {
        signalsSeen.push({ signal, state: transport.opened });
        if (phase === 1) {
          phase = 2;
          transport.emitData(WAKE_BANNER);
        }
      },
    });
    const { session, id } = await stack.openSession({ portPath: 'COM7', stableId });
    await driveIntoDeepSleep(stack, stableId, session);
    phase = 1;
    stack.catalog.ports = [pnp(stableId, target)];
    await waitUntil(() => phase === 2 && session.getState() === 'connected'
      && String(session.getInfo().path).toUpperCase() === target, 6000, `setSignals reconnect ${target}`);
    await waitUntil(async () => (await stack.events(stableId)).filter((e) => e.kind === 'wake-boot').length === 1, 3000, `wake-boot ${target}`);
    assert.ok(signalsSeen.some((entry) => entry.signal.dtr === false && entry.signal.rts === false));
    await assertSingleWakeEvidence(stack, { stableId, expectedSessionId: id, expectedEpoch: 2, expectedPort: target });
  }
});

/* ───────────────────────── 双保险之 #2：即使 data 先于 connected 到达也不落旧段 ───────────────────────── */

test('R3-04 DeviceEvidenceService 离线重连窗口兜底：#onLine 在 presence=offline 收到启动/深睡行先暂存，online 后在新 epoch 落盘且不重复；失败会话残留不带入后续段', async () => {
  const appended = [];
  let seq = 0;
  let fakeNow = 1_800_000_000_000;
  const timeline = {
    appendBestEffort: (_project, _device, event) => {
      seq += 1;
      appended.push({ ...event, seq });
      return Promise.resolve(event);
    },
  };
  const makeService = () => {
    // 用内存 sessions stub 捕获注册的回调直接驱动 #onLine/#onPresence。
    // 生产服务会先把已观测代次推进到 Channel 权威再发事件；stub 同样按事件代次维护权威表，
    // 避免把合法的重连代次误判成未来代次。
    let handlers = {};
    const authority = new Map();
    const bind = (fn) => (event) => {
      if (typeof event?.sessionId === 'string' && Number.isInteger(event?.generation)) {
        authority.set(event.sessionId, event.generation);
      }
      return fn(event);
    };
    const sessions = {
      onSessionOpened: (fn) => { handlers.opened = bind(fn); return () => {}; },
      onSessionPresence: (fn) => { handlers.presence = bind(fn); return () => {}; },
      onSessionEnd: (fn) => { handlers.end = bind(fn); return () => {}; },
      onLine: (fn) => { handlers.line = bind(fn); return () => {}; },
      onSessionGap: (fn) => { handlers.gap = bind(fn); return () => {}; },
      channelGenerationOf: (sessionId) => (authority.has(sessionId) ? authority.get(sessionId) : null),
    };
    const svc = new DeviceEvidenceService({ timeline, sessions, now: () => fakeNow });
    return { svc, handlers: () => handlers };
  };
  const pnpId = 'USB\\VID_303A&PID_1001\\SN-DIRECT';
  const base = { projectKey: PROJECT, stableId: pnpId, path: 'COM7' };
  const h = makeService();
  const emitLine = (sessionId, text, cursor, generation = 1) => h.handlers().line({
    ...base, sessionId, path: 'COM7', generation, line: { text, source: 'serial' },
    lineCursor: cursor, offsetBytes: cursor * 40, lineLength: 40, lineSha256: 'd'.repeat(64),
    rawOffset: cursor * 30, rawLength: 30, rawSha256: 'e'.repeat(64),
  });
  // 初始在线 + sleep-enter + offline（epoch 1）。
  h.handlers().presence({ ...base, sessionId: 's1', generation: 1, presence: 'online', state: 'connected' });
  emitLine('s1', 'ESP-ROM:esp32s3-20210327', 1);
  emitLine('s1', 'I (2900) deep_sleep: Entering deep sleep for 300 seconds', 2);
  fakeNow += 300_000;
  h.handlers().presence({ ...base, sessionId: 's1', generation: 2, presence: 'offline', state: 'waiting-device', lossCause: 'transport-closed' });

  // 重连 open 窗口：presence 仍 offline 时收到 ROM 横幅 + 启动行（先于 online 帧），不得落任何事件。
  const beforeCount = appended.length;
  emitLine('s1', 'ESP-ROM:esp32s3-20210327', 3, 3);
  emitLine('s1', WAKE_ROM_LINE, 4, 3);
  emitLine('s1', 'I (15) boot: ready after deep sleep', 5, 3);
  assert.equal(appended.length, beforeCount, 'offline 窗口暂存行不得提前写入旧 offline epoch');
  // 随后 online 落盘后，在新 epoch 2 下补 boot 与 wake-boot 各一条（重复 boot 行不双写）。
  h.handlers().presence({ ...base, sessionId: 's1', path: 'COM9', generation: 3, presence: 'online', state: 'connected' });
  const tail = appended.slice(beforeCount).map((e) => e.kind);
  assert.deepEqual(tail, ['migrated', 'boot', 'wake-boot'], `应只有 migrated→boot→wake-boot，实际 ${tail.join(',')}`);
  assert.equal(appended.at(-1).bootEpoch, 2);
  assert.equal(appended.at(-1).evidenceRefs.find((item) => item.kind === 'log').lineCursor, 4);

  // 失败 open：offline 后 sessionId='sBad' 写入 ROM 行但 open 失败（没有 online，直接又一次 offline/重连），
  // 随后成功会话 sessionId='s2' 正常上线 → 失败会话残留不得出现。
  h.handlers().presence({ ...base, sessionId: 's1', path: 'COM9', generation: 4, presence: 'offline', state: 'waiting-device', lossCause: 'transport-closed' });
  const failCount = appended.length;
  emitLine('sBad', WAKE_ROM_LINE, 1, 1);
  emitLine('sBad', 'ESP-ROM:esp32s3-20210327', 2, 1);
  // 失败重试再次触发 offline（不同 sessionId）或直接下一个会话上线。
  h.handlers().presence({ ...base, sessionId: 's2', path: 'COM7', generation: 5, presence: 'offline', state: 'connecting' });
  h.handlers().presence({ ...base, sessionId: 's2', path: 'COM7', generation: 5, presence: 'online', state: 'connected' });
  emitLine('s2', 'ESP-ROM:esp32s3-20210327', 1, 5);
  emitLine('s2', WAKE_ROM_LINE, 2, 5);
  await new Promise((r) => setImmediate(r));
  const afterFail = appended.slice(failCount);
  assert.equal(afterFail.filter((e) => e.sessionId === 'sBad').length, 0, '失败 open 的暂存行绝不能落盘');
  assert.deepEqual(afterFail.map((e) => e.kind), ['migrated', 'boot', 'wake-boot']);
});

/* ───────────────────────── 双保险之 #3：纯函数 deriveTimelineCycles 兜底 ───────────────────────── */

const ref = (n, sessionId = 's1') => {
  const at = 1_800_000_000_000 + n * 1000;
  const base = {
    archiveId: 'arc_test_rework3',
    channelId: `${sessionId}:serial`,
    sessionId,
    source: 'serial',
    at,
  };
  return [
    {
      kind: 'log',
      ...base,
      lineCursor: n,
      offsetBytes: n * 40,
      length: 40,
      sha256: 'f'.repeat(64),
    },
    {
      kind: 'raw',
      ...base,
      byteOffset: n * 30,
      length: 30,
      sha256: '1'.repeat(64),
    },
  ];
};
const atIso = (n) => new Date(1_800_000_000_000 + n * 1000).toISOString();

test('R3-05 纯函数 deriveTimelineCycles：持久化 [offline(ep1), wake-boot(ep1), online/migrated(ep2), boot(ep2)] 确认 1 次唤醒 1 完整周期；online 与 migrated 两种形态均通过', () => {
  for (const reopenKind of ['online', 'migrated']) {
    const events = [
      { seq: 1, kind: 'online', at: atIso(0), bootEpoch: 1, details: { wakeup: false }, evidenceRefs: ref(1) },
      { seq: 2, kind: 'boot', at: atIso(1), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(2) },
      { seq: 3, kind: 'sleep-enter', at: atIso(2), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(3) },
      { seq: 4, kind: 'offline', at: atIso(3), bootEpoch: 1, details: { physicalSleep: true }, evidenceRefs: ref(4) },
      { seq: 5, kind: 'wake-boot', at: atIso(304), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(5) },
      { seq: 6, kind: reopenKind, at: atIso(305), port: 'COM9', bootEpoch: 2, details: { wakeup: false }, evidenceRefs: ref(6) },
      { seq: 7, kind: 'boot', at: atIso(306), bootEpoch: 2, validity: 'observed', evidenceRefs: ref(7) },
    ];
    const c = deriveTimelineCycles(events, []);
    assert.equal(c.wakeups, 1, reopenKind);
    assert.equal(c.complete, 1, reopenKind);
    assert.equal(c.items.length, 2);
    assert.equal(c.items[0].complete, true);
    assert.equal(c.items[0].wakeupConfirmed, true);
    assert.equal(c.items[0].wakeBootEvidenceRefs.length, 2, '每行证据展开为 log + raw 两条单形状引用');
    assert.equal(c.items[0].boot, true);
    assert.equal(c.items[1].boot, true);
    assert.equal(c.items[1].bootEpoch, 2);
  }
});

test('R3-06 纯函数 deriveTimelineCycles：不误接无关重连 —— T4 中间隔一次无证据断开/重连（sleep-enter→offline→online→offline→online→wake-boot 或跨两次 offline 的前序 wake-boot）均 wakeups:0', () => {
  // 专家 T4 时序：中间段有真实 online 开段并再次普通 offline，最后一段才到 DEEPSLEEP_RESET。
  const t4Events = [
    { seq: 1, kind: 'online', at: atIso(0), bootEpoch: 1, evidenceRefs: ref(1) },
    { seq: 2, kind: 'boot', at: atIso(1), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(2) },
    { seq: 3, kind: 'sleep-enter', at: atIso(2), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(3) },
    { seq: 4, kind: 'offline', at: atIso(3), bootEpoch: 1, details: { physicalSleep: true }, evidenceRefs: ref(4) },
    { seq: 5, kind: 'online', at: atIso(100), bootEpoch: 2, evidenceRefs: ref(5) },
    { seq: 6, kind: 'boot', at: atIso(101), bootEpoch: 2, validity: 'observed', evidenceRefs: ref(6) },
    { seq: 7, kind: 'offline', at: atIso(102), bootEpoch: 2, details: { physicalSleep: false }, evidenceRefs: ref(7) },
    { seq: 8, kind: 'online', at: atIso(200), bootEpoch: 3, evidenceRefs: ref(8) },
    { seq: 9, kind: 'boot', at: atIso(201), bootEpoch: 3, validity: 'observed', evidenceRefs: ref(9) },
    { seq: 10, kind: 'wake-boot', at: atIso(202), bootEpoch: 3, validity: 'observed', evidenceRefs: ref(10) },
  ];
  const c4 = deriveTimelineCycles(t4Events, []);
  assert.equal(c4.wakeups, 0);
  assert.equal(c4.complete, 0);
  assert.equal(c4.items[0].reason, 'missing-wake-boot-evidence');

  // 前序 wake-boot 与随后的 online 之间夹了一次无证据断开（额外 offline）→ 不跨两次断线偷接。
  const doubleOffline = [
    { seq: 1, kind: 'online', at: atIso(0), bootEpoch: 1, evidenceRefs: ref(1) },
    { seq: 2, kind: 'boot', at: atIso(1), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(2) },
    { seq: 3, kind: 'sleep-enter', at: atIso(2), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(3) },
    { seq: 4, kind: 'offline', at: atIso(3), bootEpoch: 1, details: { physicalSleep: true }, evidenceRefs: ref(4) },
    { seq: 5, kind: 'wake-boot', at: atIso(10), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(5) },
    { seq: 6, kind: 'offline', at: atIso(11), bootEpoch: 1, details: { physicalSleep: false }, evidenceRefs: ref(6) },
    { seq: 7, kind: 'online', at: atIso(12), bootEpoch: 2, evidenceRefs: ref(7) },
    { seq: 8, kind: 'boot', at: atIso(13), bootEpoch: 2, validity: 'observed', evidenceRefs: ref(8) },
  ];
  const cDouble = deriveTimelineCycles(doubleOffline, []);
  assert.equal(cDouble.wakeups, 0);
  assert.equal(cDouble.complete, 0);

  // 前序 wake-boot 后若先到了 reset 边界也不跨 reset 偷接。
  const resetBoundary = [
    { seq: 1, kind: 'online', at: atIso(0), bootEpoch: 1, evidenceRefs: ref(1) },
    { seq: 2, kind: 'boot', at: atIso(1), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(2) },
    { seq: 3, kind: 'sleep-enter', at: atIso(2), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(3) },
    { seq: 4, kind: 'offline', at: atIso(3), bootEpoch: 1, details: { physicalSleep: true }, evidenceRefs: ref(4) },
    { seq: 5, kind: 'wake-boot', at: atIso(10), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(5) },
    { seq: 6, kind: 'reset', at: atIso(11), bootEpoch: 1, evidenceRefs: ref(6) },
    { seq: 7, kind: 'online', at: atIso(12), bootEpoch: 2, evidenceRefs: ref(7) },
  ];
  const cReset = deriveTimelineCycles(resetBoundary, []);
  assert.equal(cReset.wakeups, 0);
  assert.equal(cReset.complete, 0);

  // 无前置 sleep-enter 的 offline 后出现前序 wake-boot（T2 无 sleep-enter 反例）仍不计 wakeups。
  const noSleep = [
    { seq: 1, kind: 'online', at: atIso(0), bootEpoch: 1, evidenceRefs: ref(1) },
    { seq: 2, kind: 'offline', at: atIso(1), bootEpoch: 1, details: { physicalSleep: false }, evidenceRefs: ref(2) },
    { seq: 3, kind: 'wake-boot', at: atIso(2), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(3) },
    { seq: 4, kind: 'online', at: atIso(3), bootEpoch: 2, evidenceRefs: ref(4) },
    { seq: 5, kind: 'boot', at: atIso(4), bootEpoch: 2, validity: 'observed', evidenceRefs: ref(5) },
  ];
  const cNoSleep = deriveTimelineCycles(noSleep, []);
  assert.equal(cNoSleep.wakeups, 0);
  assert.equal(cNoSleep.complete, 0);
});

/* ───────────────────────── 失败 open 无残留（B4 不回退） ───────────────────────── */

test('R3-07 重连首次 open 抛 access-denied 且期间吐出 ROM 深睡横幅：失败代次行不残留不重复，第二次 open 成功后只记一组新 epoch boot/wake-boot 且计 1/1', async (t) => {
  let attempt = 0;
  const stableId = 'USB\\VID_303A&PID_1001\\SN-R3-FAILOPEN';
  const stack = await createStack(t, {
    initialPorts: [pnp(stableId, 'COM7')],
    onOpen: async (transport) => {
      attempt += 1;
      // 首次连接正常 open；重连阶段第 1 次尝试吐横幅后抛 access-denied，第 2 次重连尝试正常吐横幅成功。
      if (attempt === 2) {
        transport.emitData(WAKE_BANNER);
        throw Object.assign(new Error('access denied'), { code: 'port/access-denied' });
      }
      if (attempt === 3) transport.emitData(WAKE_BANNER);
    },
  });
  const { session, id } = await stack.openSession({ portPath: 'COM7', stableId });
  await driveIntoDeepSleep(stack, stableId, session);
  stack.catalog.ports = [pnp(stableId, 'COM7')];

  // 等第 3 次 transport（重连第 2 次 open 尝试）打开并成功 connected。
  await waitUntil(() => stack.transports.length >= 3 && attempt >= 3
    && session.getState() === 'connected' && stack.latestTransport()?.signals.length > 0, 8000, 'successful retry after access-denied');
  await waitUntil(async () => {
    const events = await stack.events(stableId);
    return events.filter((e) => e.kind === 'wake-boot').length >= 1
      && events.filter((e) => e.kind === 'boot').length >= 2;
  }, 3000, 'wake evidence after retry');

  const events = await stack.events(stableId);
  assert.equal(events.filter((e) => e.kind === 'wake-boot').length, 1, '失败 open 的 wake-boot 不得重复残留');
  assert.equal(events.filter((e) => e.kind === 'boot').length, 2, '初始 boot 与重连 boot 各一条');
  assert.equal(events.some((e) => e.kind === 'offline' && e.details?.physicalSleep === false && e.bootEpoch === 1 && events.filter((x) => x.kind === 'offline').indexOf(e) > 0), false,
    '重连 open 失败留在原离线窗口，不应伪造新段');

  await assertSingleWakeEvidence(stack, { stableId, expectedSessionId: id, expectedEpoch: 2, expectedPort: 'COM7' });
  assert.equal(session.id, id);
});

/* ───────────────────────── MCP 预算保持 ───────────────────────── */

test('R3-08 MCP TOOLS 字节预算不超 18,432 B 且工具数与工具名不增', () => {
  const bytes = Buffer.byteLength(JSON.stringify(face.TOOLS), 'utf8');
  assert.ok(bytes <= 18_432, `TOOLS ${bytes} > 18432`);
  assert.equal(face.TOOLS.length, 17);
  assert.deepEqual(face.TOOLS.map((tool) => tool.name), [...face.TOOL_NAMES]);
});
