import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import {
  ChannelArchiveWriter,
  resolveLogArchiveDirectory,
} from '../host/log-archive.js';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { registerChannelStream, CHANNEL_STREAM_PATH } from '../host/stream.js';
import { CHANNEL_STREAM_PATH as PROTOCOL_STREAM_PATH } from '../host/protocol.js';
import {
  createChannelEvidenceRef,
  evidenceRefProblem,
} from '../host/devsession-contract.js';
import { DeviceTimelineStore } from '../host/device-timeline.js';
import { HostEvents } from '../host/host-events.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createHostServer } from '../host/host-server.js';
import { ENDPOINTS, TOKEN_QUERY } from '../host/protocol.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';

const ROOT = resolvePath(fileURLToPath(new URL('..', import.meta.url)));

function waitFor(predicate, timeoutMs, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) resolve();
        else if (Date.now() >= deadline) reject(new Error(`timeout: ${label}`));
        else setTimeout(tick, 10);
      } catch (error) {
        reject(error);
      }
    };
    tick();
  });
}

class PushTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
  }

  async open() { this.opened = true; }
  async close() { this.closed = true; this.closeListener?.(); }
  async write() { return { bytesWritten: 0 }; }
  async setSignals() {}
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  deviceWrite(chunk) { this.dataListener?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')); }
}

class FakeSocket {
  constructor() { this.writes = []; this.destroyed = false; this.closeHandlers = []; }
  write(text) { this.writes.push(text); }
  once(event, handler) { if (event === 'close') this.closeHandlers.push(handler); }
  destroy() { this.destroyed = true; for (const handler of this.closeHandlers.splice(0)) handler(); }
}

class FakeWebSocket {
  constructor() { this.sent = []; this.options = []; this.closeCalls = []; this.handlers = new Map(); this.bufferedAmount = 0; }
  on(event, handler) {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }
  send(payload, options) { this.sent.push(payload); this.options.push(options); }
  close(code, reason) { this.closeCalls.push({ code, reason }); }
  emit(event) { for (const handler of this.handlers.get(event) ?? []) handler(); }
}

class FakeWebSocketServer {
  static instances = [];
  constructor(options) { this.options = options; this.closed = false; this.lastSocket = null; FakeWebSocketServer.instances.push(this); }
  handleUpgrade(request, socket, head, callback) {
    this.upgrade = { request, socket, head };
    const ws = new FakeWebSocket();
    this.lastSocket = ws;
    callback(ws);
  }
  close() { this.closed = true; }
}

function openChannelStream({ service, url, scopeOfRequest }) {
  FakeWebSocketServer.instances.length = 0;
  const routes = [];
  const cleanup = registerChannelStream({
    webServer: {
      registerUpgrade(route) {
        routes.push(route);
        return () => {};
      },
    },
    connection: { admitConnection: () => ({ peer: { id: 'peer' }, release: () => {} }) },
    service,
    WebSocketServer: FakeWebSocketServer,
    scopeOfRequest: scopeOfRequest ?? (() => GLOBAL_SCOPE),
    flushPollMs: 5,
  });
  const socket = new FakeSocket();
  const promise = routes[0].handler({ url }, socket, Buffer.alloc(0));
  return { cleanup, route: routes[0], socket, promise, ws: () => FakeWebSocketServer.instances.at(-1)?.lastSocket ?? null };
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function walkFiles(dir) {
  const out = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push(full);
    }
  };
  visit(dir);
  return out;
}

test('G3 串口 Channel：统一流按 devSessionId/channelId 关联，帧保留 source 身份，log/raw 引用可从归档回读且回放只读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'g3-serial-channel-'));
  const archive = new ChannelArchiveWriter({
    directory: join(dir, 'logs'),
    rawEnabled: true,
    fsyncIntervalMs: 50,
    compressOnClose: false,
    now: () => 1_800_000_000_000,
  });
  const transport = new PushTransport();
  let service = null;
  try {
    service = new SerialLogService({
      createSession: (options) => new SerialSession({ ...options, transport }),
      now: () => 1_800_000_000_000,
    });
    service.setLogArchive(archive);
    const lineEvents = [];
    service.onLine((event) => lineEvents.push(event));

    const session = await service.open({ projectKey: 'proj-a', path: 'COM7', baudRate: 115200 });
    const id = session.getInfo().id;
    assert.equal(typeof id, 'string');

    const stream = openChannelStream({ service, url: `${CHANNEL_STREAM_PATH}?devSessionId=${encodeURIComponent(id)}` });
    try {
      await stream.promise;
      const ws = stream.ws();
      assert.ok(ws, 'upgrade 应产生 WebSocket');
      const snapshot = JSON.parse(ws.sent[0]);
      assert.equal(snapshot.type, 'snapshot');
      assert.equal(snapshot.devSessionId, id);
      assert.equal(snapshot.channelId, `${id}:serial`);
      assert.equal(snapshot.source, 'serial');
      assert.equal(snapshot.projectKey, 'proj-a');
      assert.equal(typeof snapshot.endpointId, 'string');
      assert.equal('targetDeviceId' in snapshot, true);
      assert.equal('executionHostId' in snapshot, true);
      assert.equal(Number.isInteger(snapshot.generation), true);
      assert.equal(snapshot.generation, service.channelDescriptor({ devSessionId: id, scope: GLOBAL_SCOPE }).generation);

      transport.deviceWrite('boot: RX ready\r\nsecond line\r\n');
      await waitFor(() => lineEvents.length >= 2, 2000, 'serial line events');
      await waitFor(() => ws.sent.slice(1).some((payload) => {
        try { return JSON.parse(payload).type === 'data'; } catch { return false; }
      }), 2000, 'data frame');
      const dataFrame = ws.sent.map((payload) => JSON.parse(payload)).find((frame) => frame.type === 'data');
      assert.equal(dataFrame.devSessionId, id);
      assert.equal(dataFrame.channelId, `${id}:serial`);
      assert.equal(dataFrame.source, 'serial');
      assert.equal(dataFrame.projectKey, 'proj-a');
      assert.equal(dataFrame.lines.some((line) => line.text.includes('boot: RX ready')), true);
    } finally {
      stream.cleanup();
    }

    // Channel 过滤：channelId 不匹配 / 跨项目 scope 均不许升级。
    const wrongChannel = openChannelStream({
      service,
      url: `${CHANNEL_STREAM_PATH}?devSessionId=${encodeURIComponent(id)}&channelId=${encodeURIComponent(`${id}:ssh`)}`,
    });
    await wrongChannel.promise;
    assert.equal(wrongChannel.ws().closeCalls[0]?.code, 1008, 'channelId 不匹配必须拒绝');
    assert.equal(wrongChannel.socket.destroyed, false);
    wrongChannel.cleanup();

    const wrongScope = openChannelStream({
      service,
      url: `${CHANNEL_STREAM_PATH}?devSessionId=${encodeURIComponent(id)}`,
      scopeOfRequest: () => ({ level: 'project', projectKey: 'proj-b', dshSessionId: null }),
    });
    await wrongScope.promise;
    assert.equal(wrongScope.ws().closeCalls[0]?.code, 1008, '跨项目 scope 不得订阅串口流');
    wrongScope.cleanup();

    // 按 channelId 解析等价于按 devSessionId 解析，且 descriptor 带完整身份。
    const descriptor = service.channelDescriptor({ channelId: `${id}:serial`, scope: GLOBAL_SCOPE });
    assert.equal(descriptor.devSessionId, id);
    assert.equal(descriptor.channelId, `${id}:serial`);
    assert.equal(descriptor.source, 'serial');
    assert.equal(descriptor.projectKey, 'proj-a');
    assert.equal(typeof descriptor.endpointId, 'string');
    assert.equal(Number.isInteger(descriptor.generation), true);
    assert.equal(service.channelDescriptor({ devSessionId: id, channelId: 'other', scope: GLOBAL_SCOPE }), null);
    assert.equal(descriptor.archiveId, service.channelDescriptor({ devSessionId: id, scope: GLOBAL_SCOPE }).archiveId);

    // 观察①：只带 channelId 订阅时用描述符反查 devSessionId，不得因缺 devSessionId 关闭。
    const channelOnly = openChannelStream({
      service,
      url: `${CHANNEL_STREAM_PATH}?channelId=${encodeURIComponent(`${id}:serial`)}`,
    });
    try {
      await channelOnly.promise;
      const ws = channelOnly.ws();
      assert.ok(ws, 'channelId-only 订阅应成功升级');
      assert.equal(ws.closeCalls.length, 0, 'channelId 可解析时不得 close 1008');
      const snap = JSON.parse(ws.sent[0]);
      assert.equal(snap.type, 'snapshot');
      assert.equal(snap.devSessionId, id);
      assert.equal(snap.channelId, `${id}:serial`);
      assert.equal(snap.source, 'serial');
    } finally {
      channelOnly.cleanup();
    }

    const bootLine = lineEvents.find((event) => event.line?.text?.includes('boot: RX ready'));
    assert.ok(bootLine, '应捕获 boot 行事件');
    assert.equal(bootLine.sessionId, id);
    assert.equal(bootLine.devSessionId, id);
    assert.equal(bootLine.channelId, `${id}:serial`);
    assert.equal(bootLine.source, 'serial');
    assert.equal(bootLine.projectKey, 'proj-a');
    assert.match(bootLine.archiveId, /^arc_[0-9a-f]{32}$/);
    assert.equal(bootLine.archiveId, descriptor.archiveId, '时间线 archiveId 与 Channel 描述/归档 meta 一致');
    assert.equal(Number.isInteger(bootLine.offsetBytes), true);
    assert.equal(Number.isInteger(bootLine.lineLength), true);
    assert.equal(typeof bootLine.lineSha256, 'string');
    assert.equal(Number.isInteger(bootLine.rawOffset), true);
    assert.equal(Number.isInteger(bootLine.rawLength), true);
    assert.equal(typeof bootLine.rawSha256, 'string');
    assert.equal('rawByteOffset' in bootLine, false, '旧双形状 rawByteOffset 已删除');

    const logRef = createChannelEvidenceRef({
      kind: 'log',
      archiveId: bootLine.archiveId,
      channelId: bootLine.channelId,
      sessionId: id,
      source: 'serial',
      projectKey: 'proj-a',
      lineCursor: bootLine.lineCursor,
      offsetBytes: bootLine.offsetBytes,
      length: bootLine.lineLength,
      sha256: bootLine.lineSha256,
      at: 1_800_000_000_000,
    });
    const rawRef = createChannelEvidenceRef({
      kind: 'raw',
      archiveId: bootLine.archiveId,
      channelId: bootLine.channelId,
      sessionId: id,
      source: 'serial',
      projectKey: 'proj-a',
      byteOffset: bootLine.rawOffset,
      length: bootLine.rawLength,
      sha256: bootLine.rawSha256,
      at: 1_800_000_000_000,
    });
    assert.equal(evidenceRefProblem(logRef), null);
    assert.equal(evidenceRefProblem(rawRef), null);

    // 活跃态解析 log/raw 引用：摘要校验通过，字节内容就是该行。
    const resolvedLog = await archive.resolveEvidenceRef({ projectKey: 'proj-a', evidenceRef: logRef });
    assert.equal(resolvedLog.digestVerified, true);
    assert.match(Buffer.from(resolvedLog.bytes, 'base64').toString('utf8'), /boot: RX ready/);
    const resolvedRaw = await archive.resolveEvidenceRef({ projectKey: 'proj-a', evidenceRef: rawRef });
    assert.equal(resolvedRaw.digestVerified, true);
    assert.equal(Buffer.from(resolvedRaw.bytes, 'base64').toString('utf8'), 'boot: RX ready');

    // 关闭会话后，回放/分页/重建索引/证据解析全部只读：文件逐字节不变。
    assert.equal(await service.close(id, { scope: GLOBAL_SCOPE }), true);
    const files = walkFiles(join(dir, 'logs'));
    const before = new Map(files.map((file) => [file, sha256File(file)]));
    const page = await archive.read({ projectKey: 'proj-a', sessionId: id, offsetBytes: 0, maxBytes: 4096 });
    assert.equal(page.eof, true);
    const rebuilt = await archive.rebuildIndex({ projectKey: 'proj-a', sessionId: id });
    assert.equal(rebuilt.lines.entries.length, 2);
    assert.equal(rebuilt.lines.entries[0].lineCursor, 1);
    assert.equal(rebuilt.lines.entries[0].offsetBytes, bootLine.offsetBytes);
    assert.equal(rebuilt.lines.entries[0].length, bootLine.lineLength);
    assert.equal(rebuilt.lines.entries[0].sha256, bootLine.lineSha256);
    assert.equal(rebuilt.raw.available, true);
    assert.equal(rebuilt.raw.records.length >= 1, true);
    const rawPage = await archive.readRaw({ projectKey: 'proj-a', sessionId: id, byteOffset: 0, maxBytes: 64 });
    assert.equal(rawPage.ok, undefined);
    assert.equal(Buffer.from(rawPage.bytes, 'base64').toString('utf8').startsWith('boot: RX ready'), true);
    await archive.resolveEvidenceRef({ projectKey: 'proj-a', evidenceRef: logRef });
    await archive.resolveEvidenceRef({ projectKey: 'proj-a', evidenceRef: rawRef });
    const after = new Map(walkFiles(join(dir, 'logs')).map((file) => [file, sha256File(file)]));
    assert.deepEqual([...after.entries()].sort(), [...before.entries()].sort(), '回放/分页/索引重建/证据解析不得改写归档文件');

    // 归档可由新实例（不依赖内存映射）只读重建索引。
    const reader = new ChannelArchiveWriter({ directory: join(dir, 'logs'), rawEnabled: true, now: () => 1_800_000_000_000 });
    const rebuiltAgain = await reader.rebuildIndex({ projectKey: 'proj-a', sessionId: id });
    assert.deepEqual(rebuiltAgain.lines.entries, rebuilt.lines.entries);
  } finally {
    await service?.dispose?.().catch(() => {});
    archive.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('G3 SSH Channel：统一流身份、有界 raw 归档 lostBytes/gaps、归档视图与只读回放', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'g3-ssh-channel-'));
  const archive = new ChannelArchiveWriter({
    directory: join(dir, 'logs'),
    rawEnabled: true,
    rawMaxBytesPerSession: 16,
    fsyncIntervalMs: 50,
    compressOnClose: false,
    now: () => 1_800_000_000_000,
  });
  const fake = createFakeTerminalTransportFactory();
  let service = null;
  try {
    service = new SerialLogService({
      createSshTerminalSession: (options) => new SshTerminalSession({
        ...options,
        transportFactory: fake.factory,
      }),
      sshIdFactory: () => 'ssh-g3',
      now: () => 1_800_000_000_000,
    });
    service.setLogArchive(archive);
    const session = await service.openSshTerminal({
      host: 'buildbox.example',
      user: 'dev',
      port: 2222,
      cols: 100,
      rows: 30,
      origin: 'ai',
      projectKey: 'proj-a',
    });
    const id = session.id;
    const stream = openChannelStream({ service, url: `${CHANNEL_STREAM_PATH}?devSessionId=${encodeURIComponent(id)}` });
    try {
      await stream.promise;
      const ws = stream.ws();
      const ready = JSON.parse(ws.sent[0]);
      assert.equal(ready.type, 'ready');
      assert.equal(ready.devSessionId, id);
      assert.equal(ready.channelId, `${id}:ssh`);
      assert.equal(ready.source, 'ssh');
      assert.equal(ready.projectKey, 'proj-a');
      assert.equal(ready.endpointId.startsWith('ssh:'), true);
      assert.equal(Number.isInteger(ready.generation), true);
      assert.equal(ready.generation, service.channelDescriptor({ devSessionId: id, scope: GLOBAL_SCOPE }).generation);

      fake.transports[0].emitData('abc\r\ndef\r\n');
      const binaryFrames = () => ws.sent.filter((payload) => Buffer.isBuffer(payload));
      await waitFor(() => binaryFrames().length >= 1, 2000, 'ssh binary output frame');
      assert.equal(binaryFrames()[0].toString('utf8'), 'abc\r\ndef\r\n');
      // ready 之后、二进制输出之前允许有 JSON 屏幕快照帧，但每帧都必须带统一身份。
      for (const payload of ws.sent) {
        if (Buffer.isBuffer(payload)) continue;
        const frame = JSON.parse(payload);
        assert.equal(frame.devSessionId, id);
        assert.equal(frame.channelId, `${id}:ssh`);
        assert.equal(frame.source, 'ssh');
      }
      // 越过每会话 raw 上限：字节仍被接收（不暂停 SSH 读取），超限部分明确记 lostBytes/gaps。
      fake.transports[0].emitData(`${'x'.repeat(120)}\r\n`);
      await waitFor(() => session.getTranscriptLines().length >= 3, 2000, 'ssh transcript lines');
      assert.equal(session.getInfo().state, 'connected', 'raw 截断不得暂停/断开 SSH 会话');

      const view = await service.archiveSshTerminal(id);
      assert.equal(view.sessionId, id);
      assert.equal(view.source, 'ssh');
      assert.equal(view.origin, 'ai');
      assert.equal(view.projectKey, 'proj-a');
      assert.equal(view.lines.length >= 3, true);
      assert.equal(view.lostBytes > 0, true, 'raw 超限必须记 lostBytes');
      assert.equal(view.gaps.length > 0, true, 'raw 超限必须记 gaps');
      assert.equal('ansi' in view, false);
      assert.equal('identityFile' in view, false);
      assert.equal(JSON.stringify(view).includes(dir), false);
      assert.ok(view.evidenceRefs.some((ref) => ref.kind === 'log' && ref.source === 'ssh' && ref.channelId === `${id}:ssh`));
      for (const ref of view.evidenceRefs) assert.equal(evidenceRefProblem(ref), null);
      const rawMeta = JSON.parse(readFileSync(join(walkFiles(join(dir, 'logs')).find((file) => file.endsWith('raw.meta.json'))), 'utf8'));
      assert.equal(rawMeta.lostBytes > 0, true);
      assert.equal(rawMeta.streamBytes > rawMeta.persistedBytes, true);
      assert.equal(walkFiles(join(dir, 'logs')).some((file) => file.endsWith('terminal-archives.json')), false);
    } finally {
      stream.cleanup();
    }

    const wrong = openChannelStream({
      service,
      url: `${CHANNEL_STREAM_PATH}?devSessionId=${encodeURIComponent(id)}&channelId=${encodeURIComponent(`${id}:serial`)}`,
    });
    await wrong.promise;
    assert.equal(wrong.ws().closeCalls[0]?.code, 1008);
    wrong.cleanup();

    const endEvents = [];
    service.onSessionEnd((event) => endEvents.push(event));
    assert.equal(await service.close(id, { scope: GLOBAL_SCOPE }), true);
    const sshEnd = endEvents.find((event) => event.sessionId === id);
    assert.ok(sshEnd, 'SSH 关闭应触发 session-end 观测事件');
    assert.equal(sshEnd.source, 'ssh', 'SSH 事件 source 必须是 ssh，不能固定 serial');
    assert.equal(sshEnd.channelId, `${id}:ssh`);
    assert.equal(sshEnd.devSessionId, id);
    const closedView = await service.getSshTerminalArchive(id);
    assert.ok(closedView);
    assert.deepEqual(closedView.lines.slice(0, 2), ['abc', 'def']);
    assert.equal(closedView.lostBytes > 0, true);
    assert.equal(closedView.archiveId !== undefined, true);
    for (const ref of closedView.evidenceRefs) assert.equal(evidenceRefProblem(ref), null);

    const files = walkFiles(join(dir, 'logs'));
    const before = new Map(files.map((file) => [file, sha256File(file)]));
    const again = await service.getSshTerminalArchive(id);
    assert.deepEqual(again.lines, closedView.lines);
    await archive.rebuildIndex({ projectKey: 'proj-a', sessionId: id });
    const after = new Map(walkFiles(join(dir, 'logs')).map((file) => [file, sha256File(file)]));
    assert.deepEqual([...after.entries()].sort(), [...before.entries()].sort(), 'SSH 归档回放不得改写归档文件');
  } finally {
    await service?.dispose?.().catch(() => {});
    archive.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('G3 时间线只存索引/统一 evidenceRef：丢弃整屏 ANSI、原始字节、宿主绝对路径与旧双形状', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'g3-timeline-'));
  try {
    const store = new DeviceTimelineStore({ now: () => 1_800_000_000_000 });
    const logRef = createChannelEvidenceRef({
      kind: 'log',
      archiveId: 'arc_0123456789abcdef0123456789abcdef',
      channelId: 's1:serial',
      sessionId: 's1',
      source: 'serial',
      lineCursor: 3,
      offsetBytes: 100,
      length: 50,
      sha256: 'a'.repeat(64),
      at: 1_800_000_000_000,
    });
    const rawRef = createChannelEvidenceRef({
      kind: 'raw',
      archiveId: 'arc_0123456789abcdef0123456789abcdef',
      channelId: 's1:serial',
      sessionId: 's1',
      source: 'serial',
      byteOffset: 80,
      length: 40,
      sha256: 'b'.repeat(64),
      at: 1_800_000_000_000,
    });
    const appended = await store.append('proj-a', 'board-1', {
      kind: 'boot',
      at: 1_800_000_000_000,
      sessionId: 's1',
      port: 'COM7',
      reason: '\u001b[31mred\u001b[0m',
      evidenceRefs: [
        { kind: 'log', sessionId: 's1', offsetBytes: 1, rawByteOffset: 2 }, // 旧双形状：丢弃
        logRef,
        rawRef,
        { kind: 'raw', sessionId: 'C:\\Users\\a\\raw.bin', byteOffset: 0, length: 1, sha256: 'c'.repeat(64), archiveId: 'arc_x', channelId: 's1:serial' },
      ],
      details: {
        ansi: '\u001b[31mfull screen\u001b[0m',
        screen: 'screen',
        raw: 'raw-bytes',
        bytes: 'AAAA',
        chunk: 'chunk',
        path: 'C:\\Users\\a\\raw.bin',
        hostPath: '/home/a/raw.bin',
        note: '\u001b[32mgreen\u001b[0m',
        ok: 'kept',
        count: 2,
        flag: true,
      },
    });
    assert.ok(appended);
    const queried = await store.query({ projectKey: 'proj-a', deviceId: 'board-1' });
    assert.equal(queried.events.length, 1);
    const [event] = queried.events;
    assert.equal(event.reason ?? null, null, '含 ANSI 的字符串字段不得入库');
    assert.deepEqual(event.evidenceRefs.map((ref) => ref.kind), ['log', 'raw']);
    assert.equal(event.evidenceRefs[0].archiveId, logRef.archiveId);
    assert.equal(event.evidenceRefs[0].offsetBytes, 100);
    assert.equal('rawByteOffset' in event.evidenceRefs[0], false);
    assert.equal('offsetBytes' in event.evidenceRefs[1], false);
    assert.deepEqual(event.details, { ok: 'kept', count: 2, flag: true });
    const serialized = JSON.stringify(event);
    assert.equal(serialized.includes('\u001b'), false, '时间线不得存整屏 ANSI');
    assert.equal(serialized.includes('C:\\Users'), false, '时间线不得存宿主绝对路径');
    assert.equal(serialized.includes('/home/a'), false, '时间线不得存宿主绝对路径');
    assert.equal(serialized.includes('AAAA'), false, '时间线不得存原始字节/整屏内容');
    // 含宿主绝对路径的端口/原因字段同样丢弃。
    await store.append('proj-a', 'board-1', {
      kind: 'offline',
      at: 1_800_000_000_001,
      port: 'C:\\Users\\a\\COM7',
      reason: '/home/a/private.log',
      evidenceRefs: [],
    });
    await store.append('proj-a', 'board-1', {
      kind: 'gap',
      at: 1_800_000_000_002,
      port: '/dev/ttyUSB0',
      reason: 'raw/gap',
      evidenceRefs: [],
    });
    const second = await store.query({ projectKey: 'proj-a', deviceId: 'board-1' });
    const offline = second.events.find((item) => item.kind === 'offline');
    assert.equal(offline.port ?? null, null);
    assert.equal(offline.reason ?? null, null);
    const gap = second.events.find((item) => item.kind === 'gap');
    assert.equal(gap.port ?? null, null, 'Unix 宿主设备绝对路径不得进入时间线');
    assert.equal(gap.reason, 'raw/gap', '非路径诊断码仍保留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('G3 时间线读取旧文档：旧双形状 evidenceRef、ANSI、原始字节字段与宿主绝对路径载入即清洗', async () => {
  const legacyRef = createChannelEvidenceRef({
    kind: 'log',
    archiveId: 'arc_0123456789abcdef0123456789abcdef',
    channelId: 's1:serial',
    sessionId: 's1',
    source: 'serial',
    lineCursor: 7,
    offsetBytes: 20,
    length: 10,
    sha256: 'd'.repeat(64),
    at: 1_800_000_000_000,
  });
  const legacyDocument = {
    version: 1,
    nextSeq: 9,
    devices: [{
      projectKey: 'proj-a',
      deviceId: 'legacy-board',
      bootEpoch: 2,
      expiredThroughSeq: null,
      expiredCount: 0,
      updatedAt: 1_800_000_000_000,
      events: [{
        seq: 8,
        at: '2026-12-25T00:00:00.000Z',
        kind: 'boot',
        sessionId: 's1',
        port: '/dev/ttyUSB0',
        reason: '\u001b[31mred\u001b[0m',
        bootEpoch: 2,
        evidenceRefs: [
          { kind: 'log', sessionId: 's1', offsetBytes: 5, rawByteOffset: 9 },
          { ...legacyRef },
        ],
        details: { path: 'C:\\Users\\a\\raw.bin', ansi: '\u001b[31mscreen', bytes: 'AAAA', ok: 'kept' },
        legacyExtra: 'drop-me',
      }],
    }],
    evictedDevices: [],
  };
  const writes = [];
  const store = new DeviceTimelineStore({
    documentStore: {
      read: async () => JSON.parse(JSON.stringify(legacyDocument)),
      write: async (doc) => { writes.push(JSON.parse(JSON.stringify(doc))); },
    },
    now: () => 1_800_000_000_000,
  });
  const queried = await store.query({ projectKey: 'proj-a', deviceId: 'legacy-board' });
  assert.equal(queried.events.length, 1);
  const [event] = queried.events;
  assert.equal(event.seq, 8, '旧事件游标保留');
  assert.equal(event.bootEpoch, 2);
  assert.equal(event.port ?? null, null, '旧宿主设备路径载入即丢弃');
  assert.equal(event.reason ?? null, null, '旧 ANSI 字符串载入即丢弃');
  assert.deepEqual(event.details, { ok: 'kept' });
  assert.equal('legacyExtra' in event, false, '载入只保留白名单字段');
  assert.deepEqual(event.evidenceRefs.map((ref) => ref.kind), ['log'], '旧双形状引用丢弃，只留统一 log 引用');
  assert.equal('rawByteOffset' in event.evidenceRefs[0], false);
  assert.equal(JSON.stringify(event).includes('\u001b'), false);
  assert.equal(JSON.stringify(event).includes('C:\\Users'), false);
  assert.equal(JSON.stringify(event).includes('/dev/ttyUSB0'), false);
  assert.equal(writes.length, 0, 'query 纯读不写盘');
  // 下一次 append 落盘的是清洗后的文档。
  await store.append('proj-a', 'legacy-board', { kind: 'offline', at: 1_800_000_000_001 });
  assert.equal(writes.length, 1);
  assert.equal(JSON.stringify(writes[0]).includes('rawByteOffset'), false);
  assert.equal(JSON.stringify(writes[0]).includes('\u001b'), false);
  assert.equal(JSON.stringify(writes[0]).includes('/dev/ttyUSB0'), false);
});

test('G3 唯一写入者与旧路径删除：归档文件只由 log-archive.js 写，旧双流模块/terminal-archives.json 写入已删除', async () => {
  const hostFiles = readdirSync(join(ROOT, 'host')).filter((name) => name.endsWith('.js'));
  const writerCtorOffenders = [];
  const archivePathOffenders = [];
  for (const name of hostFiles) {
    const source = readFileSync(join(ROOT, 'host', name), 'utf8');
    if (name !== 'log-archive.js') {
      if (/new\s+SessionLogWriter\b/.test(source) || /new\s+RawLogWriter\b/.test(source)) {
        writerCtorOffenders.push(name);
      }
      if (/new\s+ChannelArchiveWriter\b/.test(source)) writerCtorOffenders.push(name);
    }
    if (/terminal-archives\.json/.test(source)) archivePathOffenders.push(name);
  }
  assert.deepEqual(writerCtorOffenders, [], '会话/raw 写入器只能在 host/log-archive.js 内构造（单写入源）');
  assert.equal(archivePathOffenders.includes('ssh-storage.js'), false);
  assert.equal(archivePathOffenders.includes('ssh-terminal-archive.js'), false, 'D4：SSH 归档不再写 terminal-archives.json');
  assert.equal(existsSync(join(ROOT, 'host', 'ssh-terminal-stream.js')), false, 'D3：旧 SSH 流模块已删除');
  const services = readFileSync(join(ROOT, 'app', 'services.mjs'), 'utf8');
  assert.equal(/SshTerminalArchiveStore|terminal-archives\.json/.test(services), false);
  assert.match(services, /new ChannelArchiveWriter\(/);
  const sshArchive = readFileSync(join(ROOT, 'host', 'ssh-terminal-archive.js'), 'utf8');
  assert.equal(/documentStore|SshTerminalArchiveStore/.test(sshArchive), false, 'SSH 归档视图不得有第二持久化存储');
  assert.equal(/\.write\s*\(/.test(sshArchive), false, 'SSH 归档视图必须只读');
  const streamPaths = readFileSync(join(ROOT, 'host', 'stream-paths.js'), 'utf8');
  assert.match(streamPaths, /CHANNEL_STREAM_PATH\s*=\s*'\/channel\/stream'/);
  assert.equal(/serialLog\/stream|serialLog\/ssh\/terminal\/stream|SERIAL_LOG_STREAM_PATH|SSH_TERMINAL_STREAM_PATH/.test(streamPaths), false);
  assert.equal(PROTOCOL_STREAM_PATH, CHANNEL_STREAM_PATH);

  // 阻断 1 防再漂：scripts 下全部 .mjs（含 scripts/debug-* 等子目录）不得再 import/new
  // 已删除的旧归档类名或旧流符号；只扫顶层会漏掉 debug 子目录里的脚本。
  const scriptsDir = join(ROOT, 'scripts');
  const scriptFiles = [];
  const walkScripts = (directory, relative) => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const nextRelative = relative === '' ? item.name : `${relative}/${item.name}`;
      if (item.isDirectory()) walkScripts(join(directory, item.name), nextRelative);
      else if (item.isFile() && item.name.endsWith('.mjs')) scriptFiles.push(nextRelative);
    }
  };
  walkScripts(scriptsDir, '');
  assert.ok(scriptFiles.some((name) => name.startsWith('debug-')), '递归扫描必须覆盖 scripts/debug-* 子目录');
  const scriptOffenders = [];
  for (const name of scriptFiles) {
    const source = readFileSync(join(scriptsDir, name), 'utf8');
    if (/\bSerialLogArchive(?:Error)?\b|\bSERIAL_LOG_STREAM_PATH\b|\bSSH_TERMINAL_STREAM_PATH\b|\bregisterSerialLogStream\b|\bregisterSshTerminalStream\b/.test(source)) {
      scriptOffenders.push(name);
    }
  }
  assert.deepEqual(scriptOffenders, [], 'scripts（递归含 scripts/debug-*）不得引用已删除的 SerialLogArchive/旧流符号');
  const benchSource = readFileSync(join(scriptsDir, 'bench-serial-read-backpressure.mjs'), 'utf8');
  assert.match(benchSource, /new ChannelArchiveWriter\(/);
});

test('G3 /events 阻断 2：真实服务+事件总线关闭会话，仅 channelId 订阅不得收到异 Channel 的 session.closed', async (t) => {
  const rootToken = Buffer.alloc(32, 7).toString('base64url');
  const clients = new ClientRegistry({ rootToken });
  const transports = [new PushTransport(), new PushTransport()];
  let transportIndex = 0;
  let service = null;
  let host = null;
  let ws = null;
  try {
    service = new SerialLogService({
      createSession: (options) => new SerialSession({ ...options, transport: transports[transportIndex++] }),
      now: () => 1_800_000_000_000,
    });
    const bus = new HostEvents({
      snapshot: () => ({ sessions: service.listSessions({ scope: GLOBAL_SCOPE }), projectKey: 'proj-a' }),
      now: () => 1_800_000_000_000,
    });
    service.setEvents(bus);
    const first = await service.open({ projectKey: 'proj-a', path: 'COM7', baudRate: 115200 });
    const second = await service.open({ projectKey: 'proj-a', path: 'COM8', baudRate: 115200 });
    const firstId = first.getInfo().id;
    const secondId = second.getInfo().id;
    const firstChannel = `${firstId}:serial`;
    const secondChannel = `${secondId}:serial`;

    host = createHostServer({ clientRegistry: clients, events: bus, service });
    const port = await host.listen();
    const frames = [];
    ws = new WebSocket(`ws://127.0.0.1:${port}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${rootToken}&channelId=${encodeURIComponent(firstChannel)}`);
    await new Promise((resolve, reject) => {
      ws.on('message', (raw) => {
        frames.push(JSON.parse(String(raw)));
        if (frames.length === 1) resolve();
      });
      ws.on('error', reject);
    });
    assert.equal(frames[0].type, 'sessions.reset');
    assert.deepEqual(frames[0].data.sessions.map((item) => item.id), [firstId], '首帧 reset 按 channelId 收窄');

    // 关闭另一个 Channel：发布前已从注册表移除，closed 帧必须自带稳定身份并被过滤掉。
    assert.equal(await service.close(secondId, { scope: GLOBAL_SCOPE }), true);
    await waitFor(() => bus.frames.some((frame) => frame.type === 'session.closed' && frame.data.id === secondId), 2000, 'second closed frame');
    const secondClosedFrame = bus.frames.find((frame) => frame.type === 'session.closed' && frame.data.id === secondId);
    assert.equal(secondClosedFrame.data.devSessionId, secondId);
    assert.equal(secondClosedFrame.data.channelId, secondChannel);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(frames.some((frame) => frame.type === 'session.closed'), false, '异 Channel 的 session.closed 不得送达');

    // 无 Channel 身份的 closed 帧不能证明匹配，同样不得放行。
    bus.publish('session.closed', { id: 'unknown-session', state: 'closed', closedAt: 1_800_000_000_001 });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(frames.some((frame) => frame.type === 'session.closed'), false, '身份未知的 session.closed 不得放行');

    // 关闭目标 Channel：带同一身份的 closed 帧必须送达。
    assert.equal(await service.close(firstId, { scope: GLOBAL_SCOPE }), true);
    await waitFor(() => frames.some((frame) => frame.type === 'session.closed' && frame.data.id === firstId), 2000, 'first closed frame');
    const firstClosed = frames.find((frame) => frame.type === 'session.closed');
    assert.equal(firstClosed.data.id, firstId);
    assert.equal(firstClosed.data.devSessionId, firstId);
    assert.equal(firstClosed.data.channelId, firstChannel);
    assert.equal(frames.filter((frame) => frame.type === 'session.closed').length, 1);
  } finally {
    ws?.close();
    await host?.close?.().catch(() => {});
    await service?.dispose?.().catch(() => {});
  }
});

test('G3 /events：保留首帧 sessions.reset/seq/环，按 devSessionId/channelId 过滤且帧形状不变', async (t) => {
  const rootToken = Buffer.alloc(32, 9).toString('base64url');
  const clients = new ClientRegistry({ rootToken });
  const sessions = [
    {
      id: 's1', devSessionId: 's1', channelId: 's1:serial', source: 'serial', project: 'proj-a',
      sessionType: 'serial', name: 'COM7 #1', state: 'open',
    },
    {
      id: 's2', devSessionId: 's2', channelId: 's2:ssh', source: 'ssh', project: 'proj-a',
      sessionType: 'ssh', name: 'dev@h:22 #1', state: 'open',
    },
  ];
  const bus = new HostEvents({ snapshot: () => ({ sessions, projectKey: null }) });
  const host = createHostServer({ clientRegistry: clients, events: bus, service: { subscribe() {} } });
  const port = await host.listen();
  t.after(() => host.close());
  assert.equal(host.upgradePaths().includes(CHANNEL_STREAM_PATH), true, '统一 Channel 流路由已挂载');
  assert.equal(host.upgradePaths().includes(ENDPOINTS.EVENTS), true);
  assert.equal(host.upgradePaths().includes('/serialLog/stream'), false, '旧串口流路由已删除');
  assert.equal(host.upgradePaths().includes('/serialLog/ssh/terminal/stream'), false, '旧 SSH 流路由已删除');

  const frames = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${rootToken}&devSessionId=s1&channelId=s1%3Aserial`);
  t.after(() => ws.close());
  await new Promise((resolve, reject) => {
    ws.on('message', (raw) => {
      frames.push(JSON.parse(String(raw)));
      if (frames.length === 1) resolve();
    });
    ws.on('error', reject);
  });
  assert.equal(frames[0].type, 'sessions.reset');
  assert.deepEqual(Object.keys(frames[0].data).sort(), ['head', 'projectKey', 'sessions']);
  assert.deepEqual(Object.keys(frames[0]).sort(), ['at', 'data', 'seq', 'type', 'v']);
  assert.deepEqual(frames[0].data.sessions.map((item) => item.id), ['s1']);

  bus.publish('session.opened', { session: sessions[1] });
  bus.publish('session.opened', { session: sessions[0] });
  bus.publish('host.state', { host: { state: 'running', pid: process.pid } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const opened = frames.filter((frame) => frame.type === 'session.opened');
  assert.equal(opened.length, 1, '只推目标 Channel 的帧');
  assert.equal(opened[0].data.session.id, 's1');
  assert.deepEqual(Object.keys(opened[0].data), ['session']);
  assert.equal(bus.head >= 3, true, 'seq 仍全局单调推进，过滤不影响序号');
});

test('G3 /events since 回放：同项目 serial/SSH closed 帧可达且跨项目隔离（旧红新绿）', async (t) => {
  const rootToken = Buffer.alloc(32, 11).toString('base64url');
  const clients = new ClientRegistry({ rootToken });
  const tokenA = clients.register({ kind: 'shell', projectKey: 'proj-a' }).token;
  const tokenB = clients.register({ kind: 'shell', projectKey: 'proj-b' }).token;
  const fake = createFakeTerminalTransportFactory();
  let sshSeq = 0;
  let service = null;
  let host = null;
  const sockets = [];
  try {
    service = new SerialLogService({
      createSession: (options) => new SerialSession({ ...options, transport: new PushTransport() }),
      createSshTerminalSession: (options) => new SshTerminalSession({
        ...options,
        transportFactory: fake.factory,
      }),
      sshIdFactory: () => `ssh-closed-${++sshSeq}`,
      now: () => 1_800_000_000_000,
    });
    const bus = new HostEvents({
      snapshot: () => ({ sessions: [], projectKey: null }),
      now: () => 1_800_000_000_000,
    });
    service.setEvents(bus);
    host = createHostServer({ clientRegistry: clients, events: bus, service });

    const serialA = await service.open({ projectKey: 'proj-a', path: 'COM7', baudRate: 115200 });
    const sshA = await service.openSshTerminal({
      host: 'buildbox-a.example', user: 'dev', port: 2222, cols: 100, rows: 30, origin: 'ai', projectKey: 'proj-a',
    });
    const sshB = await service.openSshTerminal({
      host: 'buildbox-b.example', user: 'dev', port: 2222, cols: 100, rows: 30, origin: 'ai', projectKey: 'proj-b',
    });
    const idSerialA = serialA.getInfo().id;
    const idSshA = sshA.getInfo().id;
    const idSshB = sshB.getInfo().id;
    for (const id of [idSerialA, idSshA, idSshB]) {
      assert.equal(await service.close(id, { scope: GLOBAL_SCOPE }), true);
    }
    await waitFor(
      () => bus.frames.filter((frame) => frame.type === 'session.closed').length === 3,
      2000,
      'three closed frames',
    );
    const closedFrames = bus.frames.filter((frame) => frame.type === 'session.closed');
    assert.equal(closedFrames.find((frame) => frame.data.id === idSerialA)?.data.projectKey, 'proj-a');
    assert.equal(closedFrames.find((frame) => frame.data.id === idSshA)?.data.projectKey, 'proj-a');
    assert.equal(closedFrames.find((frame) => frame.data.id === idSshB)?.data.projectKey, 'proj-b');

    const port = await host.listen();
    const collect = (token) => new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${encodeURIComponent(token)}&since=1`,
      );
      sockets.push(ws);
      const frames = [];
      let timer = null;
      const done = () => {
        if (timer !== null) clearTimeout(timer);
        resolve(frames);
      };
      ws.on('message', (raw) => {
        frames.push(JSON.parse(String(raw)));
        if (timer === null) timer = setTimeout(done, 150);
      });
      ws.on('error', reject);
    });

    const [framesRoot, framesA, framesB] = await Promise.all([
      collect(rootToken), collect(tokenA), collect(tokenB),
    ]);
    for (const frames of [framesRoot, framesA, framesB]) {
      assert.equal(frames[0]?.type, 'sessions.reset');
    }
    const closedIds = (frames) => frames
      .filter((frame) => frame.type === 'session.closed')
      .map((frame) => frame.data.id)
      .sort();
    assert.deepEqual(closedIds(framesRoot), [idSerialA, idSshA, idSshB].sort(), 'root 回放看到全部 closed');
    assert.deepEqual(closedIds(framesA), [idSerialA, idSshA].sort(), '项目 A 回放看到自有 serial/SSH closed');
    assert.deepEqual(closedIds(framesB), [idSshB].sort(), '项目 B 只看到自有 SSH closed，不能看到 A');
  } finally {
    for (const ws of sockets) {
      try { ws.terminate(); } catch { /* closed */ }
    }
    await host?.close?.().catch(() => {});
    await service?.dispose?.().catch(() => {});
  }
});
