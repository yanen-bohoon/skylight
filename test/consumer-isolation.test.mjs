import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';

import { SerialSession } from '../host/serial-session.js';
import { ChannelArchiveWriter } from '../host/log-archive.js';
import { attachLogPersister } from '../host/log-persister.js';
import { registerChannelStream } from '../host/stream.js';
import { DISPLAY_PENDING_MAX_LINES } from '../host/stream.js';
import { MAX_PERSIST_QUEUE_BYTES } from '../host/log-archive.js';
import { RAW_QUEUE_MAX_BYTES, RAW_BIN_FILE } from '../host/raw-log.js';
import { runSerialRead, runSerialRawRead } from '../host/actions.js';

/**
 * P0 隔离：慢显示消费者 / 落盘积压只影响自己的有界缓冲，不反向暂停无流控串口采集，
 * 不影响归档与 Agent 读取；所有缺口都显式记账。
 */

const FIXED_NOW = Date.parse('2026-01-01T00:00:00.000Z');
const PROJECT = 'proj-isolation';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-iso-${label}-`));
}

function cleanup(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch {
    // 临时目录清不掉不影响用例结论。
  }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(predicate, label = 'condition', timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(5);
  }
  throw new Error(`等待超时：${label}`);
}

function baseLogFs() {
  return {
    mkdir: (target, options) => fsp.mkdir(target, options),
    chmod: (target, mode) => fsp.chmod(target, mode),
    readdir: (target) => fsp.readdir(target),
    stat: (target) => fsp.stat(target),
    lstat: (target) => fsp.lstat(target),
    realpath: (target) => Promise.resolve(fs.realpathSync.native(target)),
    rm: (target, options) => fsp.rm(target, options),
    readFile: (target, options) => fsp.readFile(target, options),
    writeFile: (target, data, options) => fsp.writeFile(target, data, options),
    truncate: (target, length) => fsp.truncate(target, length),
    rename: (from, to) => fsp.rename(from, to),
    open: (target, flags, mode) => fsp.open(target, flags, mode),
    exists: (target) => fs.existsSync(target),
  };
}

/** 只让指定文件的第一次 write 挂起，直到测试 release；其余路径照常。 */
function fsWithGatedWrite(fileName) {
  const base = baseLogFs();
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let armed = true;
  const fileSystem = {
    ...base,
    open: async (target, flags, mode) => {
      const handle = await base.open(target, flags, mode);
      if (path.basename(target) !== fileName) return handle;
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'write' && armed) {
            return async (...args) => {
              armed = false;
              await gate;
              return object.write(...args);
            };
          }
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
  return { fileSystem, release: () => releaseGate() };
}

/** 无流控推送的串口替身：永远同步交付字节，没有暂停读取口。 */
class PushTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.deliveredBytes = 0;
    this.deliveredChunks = 0;
  }

  async open() { this.opened = true; }

  async close() {
    this.closed = true;
    this.closeListener?.();
  }

  async write() { return { bytesWritten: 0 }; }

  async setSignals() {}

  onData(listener) {
    this.dataListener = listener;
    return () => { this.dataListener = null; };
  }

  onError(listener) {
    this.errorListener = listener;
    return () => { this.errorListener = null; };
  }

  onClose(listener) {
    this.closeListener = listener;
    return () => { this.closeListener = null; };
  }

  deviceWrite(chunk) {
    this.deliveredChunks += 1;
    this.deliveredBytes += chunk.length;
    this.dataListener?.(chunk);
  }
}

class FakeSocket {
  constructor() {
    this.writes = [];
    this.destroyed = false;
    this.closeHandlers = [];
  }

  write(text) { this.writes.push(text); }

  once(event, handler) {
    if (event === 'close') this.closeHandlers.push(handler);
  }

  destroy() {
    this.destroyed = true;
    for (const handler of this.closeHandlers.splice(0)) handler();
  }
}

class FakeWebSocket {
  constructor() {
    this.sent = [];
    this.handlers = new Map();
    this.bufferedAmount = 0;
  }

  on(event, handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  send(payload) { this.sent.push(payload); }

  close() {}

  emit(event) {
    for (const handler of this.handlers.get(event) ?? []) handler();
  }
}

class FakeWebSocketServer {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.lastSocket = null;
    FakeWebSocketServer.instances.push(this);
  }

  handleUpgrade(request, socket, head, callback) {
    const ws = new FakeWebSocket();
    this.lastSocket = ws;
    callback(ws);
  }

  close() {}
}

const GLOBAL_SCOPE = Object.freeze({ level: 'global', projectKey: null, dshSessionId: null });
const PROJECT_SCOPE = Object.freeze({ level: 'project', projectKey: PROJECT, dshSessionId: null });

async function openStreamTo(session) {
  const routes = [];
  FakeWebSocketServer.instances.length = 0;
  registerChannelStream({
    webServer: {
      registerUpgrade(route) {
        routes.push(route);
        return () => {};
      },
    },
    connection: {
      admitConnection: () => ({ peer: { id: 'test' }, release: () => {} }),
    },
    service: {
      subscribe(sessionId, listener, options) {
        assert.equal(sessionId, session.id);
        assert.deepEqual(options?.scope, GLOBAL_SCOPE);
        return session.subscribe(listener);
      },
    },
    WebSocketServer: FakeWebSocketServer,
    scopeOfRequest: () => GLOBAL_SCOPE,
    flushPollMs: 5,
  });
  const socket = new FakeSocket();
  await routes[0].handler({ url: `/channel/stream?devSessionId=${session.id}` }, socket, Buffer.alloc(0));
  return FakeWebSocketServer.instances.at(-1).lastSocket;
}

function actionContext({ session, archive, params = {}, action = 'serial.read' }) {
  return {
    action,
    params: { projectKey: PROJECT, devSessionId: session.id, ...params },
    scope: PROJECT_SCOPE,
    services: {
      sessions: {
        listSessions: () => [{ id: session.id, sessionType: 'serial' }],
        getSession: () => session,
      },
      logs: { archive },
    },
    now: () => FIXED_NOW,
  };
}

function memoryPersister({ accept = true } = {}) {
  const state = { rejected: 0, accepted: 0 };
  return {
    state,
    appendLines(lines) {
      if (accept) {
        state.accepted += lines.length;
        return { accepted: lines.length, rejected: 0 };
      }
      state.rejected += lines.length;
      return { accepted: 0, rejected: lines.length, reported: false };
    },
    stats() {
      return {
        linesAccepted: state.accepted,
        linesPersisted: accept ? state.accepted : 0,
        linesRejected: state.rejected,
      };
    },
  };
}

test('慢显示消费者隔离：无流控采集不暂停，归档行+raw完整，Agent读取完整，显示缺口只记在连接上', async () => {
  const directory = tempDir('display');
  const archive = new ChannelArchiveWriter({
    directory,
    rawEnabled: true,
    fsyncIntervalMs: 50,
    compressOnClose: false,
    now: () => FIXED_NOW,
  });
  const transport = new PushTransport();
  let writer = null;
  let session = null;
  let ws = null;
  try {
    session = new SerialSession({
      id: 'iso-display',
      path: 'COM18',
      baudRate: 921600,
      transport,
      maxLines: 100000,
      maxBytes: 64 * 1024 * 1024,
      statsIntervalMs: 50,
    });
    writer = await attachLogPersister({
      archive,
      session,
      sessionId: 'iso-display',
      projectKey: PROJECT,
      path: 'COM18',
      baudRate: 921600,
      createdAt: FIXED_NOW,
      now: () => FIXED_NOW,
    });
    await session.open();
    ws = await openStreamTo(session);
    assert.equal(ws.sent.length, 1, '订阅先送快照');
    assert.equal(transport.pauseReading, undefined, '传输层没有暂停读取接口');
    assert.equal(session.holdReading, undefined, '会话不再暴露按名暂停读取');

    // 消费者停摆：bufferedAmount 越过旧高水位（1 MiB），并且一直不排空。
    ws.bufferedAmount = 2 * 1024 * 1024;
    const chunks = 60;
    const linesPerChunk = 500;
    const rawChunks = [];
    const expectedLines = [];
    for (let chunk = 0; chunk < chunks; chunk += 1) {
      const lines = [];
      for (let index = 0; index < linesPerChunk; index += 1) {
        const text = `ISO${chunk}-${index}-${'x'.repeat(56)}`;
        expectedLines.push(text);
        lines.push(text);
      }
      const raw = Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8');
      rawChunks.push(raw);
      transport.deviceWrite(raw);
      session.flushPendingData();
    }
    const rawInput = Buffer.concat(rawChunks);
    const totalLines = chunks * linesPerChunk;

    // 无流控连续输入全部被采集：没有暂停、没有少读。
    assert.equal(transport.deliveredChunks, chunks);
    assert.equal(transport.deliveredBytes, rawInput.length);
    assert.equal(session.getStats().totalLines, totalLines);
    assert.equal(session.getStats().droppedLines, 0, '显示消费者慢不进入归档丢行总账');
    assert.equal(session.getStats().archivedLines, 0);

    // 落盘完整：accepted = persisted = durable，行与 raw 都完整有序。
    await writer.flush();
    const persistence = session.getPersistenceStats();
    assert.equal(persistence.acceptedLines, totalLines);
    assert.equal(persistence.persistedLines, totalLines);
    assert.equal(persistence.durableLines, totalLines);
    assert.equal(persistence.rejectedLines, 0);
    assert.equal(writer.stats().linesLost, 0);
    const linesText = fs.readFileSync(writer.filePath, 'utf8');
    const records = linesText.trimEnd().split('\n').map((row) => JSON.parse(row));
    assert.equal(records.length, totalLines);
    assert.equal(records[0].x, `${expectedLines[0]}\n`);
    assert.equal(records.at(-1).x, `${expectedLines.at(-1)}\n`);
    assert.equal(records.every((row, index) => row.x === `${expectedLines[index]}\n`), true, '归档逐行有序且完整');

    await waitFor(() => session.getRawStatus().persistedBytes === rawInput.length, 'raw 落盘');
    const rawStatus = session.getRawStatus();
    assert.equal(rawStatus.available, true);
    assert.equal(rawStatus.streamBytes, rawInput.length);
    assert.equal(rawStatus.persistedBytes, rawInput.length);
    assert.equal(rawStatus.lostBytes, 0);
    assert.deepEqual(rawStatus.gaps, []);
    const rawFile = path.join(writer.directory, RAW_BIN_FILE);
    assert.equal(fs.readFileSync(rawFile).equals(rawInput), true, 'raw 原始字节逐字节完整');

    // Agent 读取路径（serial_read / serial_wait / raw 读取 / tail 快照）拿完整数据。
    const read = await runSerialRead(actionContext({
      session,
      archive,
      params: { cursor: 1, maxLines: totalLines, maxBytes: 16 * 1024 * 1024 },
    }));
    assert.equal(read.ok, true);
    assert.equal(read.value.lineCount, totalLines);
    assert.equal(read.value.totalLines, totalLines);
    assert.equal(read.value.dropped, 0);
    assert.deepEqual(read.value.raw, rawStatus);
    const page = await runSerialRawRead(actionContext({
      session,
      archive,
      action: 'serial.raw.read',
      params: { maxBytes: 1024 * 1024 },
    }));
    assert.equal(page.ok, true);
    assert.equal(page.value.lostBytes, 0);
    assert.deepEqual(page.value.gaps, []);
    assert.equal(page.value.streamBytes, rawInput.length);
    assert.equal(Buffer.from(page.value.bytes, 'base64').equals(rawInput.subarray(0, page.value.byteLength)), true);
    const waited = await session.waitForPresence({ event: 'online', timeoutMs: 100 });
    assert.equal(waited.status, 'current');
    assert.equal(session.getSnapshot().lines.length, totalLines, 'tail 快照也完整');

    // 显示连接：停摆期间未发帧，恢复后只送出有界条数并显式报告缺口。
    assert.equal(ws.sent.length, 1, '停摆期间只保留有界待发队列，不往 socket 堆帧');
    ws.bufferedAmount = 0;
    await waitFor(() => ws.sent.length > 1, '显示待发队列冲刷', 2000);
    await sleep(50);
    const frames = ws.sent.map((payload) => JSON.parse(payload));
    const displayData = frames.filter((frame) => frame.type === 'data');
    const deliveredDisplayLines = displayData.reduce((sum, frame) => sum + frame.lines.length, 0);
    assert.ok(deliveredDisplayLines > 0);
    assert.ok(deliveredDisplayLines <= DISPLAY_PENDING_MAX_LINES, `显示待发有界（送出 ${deliveredDisplayLines} 行）`);
    assert.ok(deliveredDisplayLines < totalLines, '超过上限的旧显示行必须被裁剪');
    const expectedDisplayDropped = totalLines - deliveredDisplayLines;
    const lastCounted = [...frames].reverse().find((frame) => typeof frame.streamDroppedLines === 'number');
    assert.equal(lastCounted.streamLines, totalLines, '连接累计提供的行数完整');
    assert.equal(lastCounted.streamDroppedLines, expectedDisplayDropped, '显示丢弃显式计入连接账');
    let previous = frames[0];
    let gap = 0;
    for (const frame of displayData) {
      gap += frame.streamLines - previous.streamLines - frame.lines.length;
      previous = frame;
    }
    assert.equal(gap, expectedDisplayDropped, '客户端用累计计数可算出同一缺口');
    assert.equal(frames.some((frame) => frame.type === 'dropped'), false, '显示丢弃不伪装成归档丢失 dropped 帧');
    assert.equal(frames.every((frame) => frame.droppedLines === undefined || frame.droppedLines === 0), true);

    // 显示慢消费者的丢弃没有污染会话归档账本。
    assert.equal(session.getStats().droppedLines, 0);
    assert.equal(session.getStats().archivedLines, 0);

    await session.close();
    await writer.close();
    await archive.closeSession('iso-display');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('多订阅者/多会话隔离：一个慢 WS 连接不影响其他订阅者和其他会话', async () => {
  const directory = tempDir('multi-session');
  const archive = new ChannelArchiveWriter({
    directory,
    rawEnabled: false,
    compressOnClose: false,
    now: () => FIXED_NOW,
  });
  const transportA = new PushTransport();
  const transportB = new PushTransport();
  const sessionA = new SerialSession({
    id: 'iso-multi-a',
    path: 'COM18',
    baudRate: 921600,
    transport: transportA,
    maxLines: 100000,
    maxBytes: 64 * 1024 * 1024,
    statsIntervalMs: 60000,
  });
  const sessionB = new SerialSession({
    id: 'iso-multi-b',
    path: 'COM19',
    baudRate: 921600,
    transport: transportB,
    maxLines: 100000,
    maxBytes: 64 * 1024 * 1024,
    statsIntervalMs: 60000,
  });
  try {
    const writerA = await attachLogPersister({
      archive,
      session: sessionA,
      sessionId: sessionA.id,
      projectKey: PROJECT,
      path: 'COM18',
      baudRate: 921600,
      createdAt: FIXED_NOW,
      now: () => FIXED_NOW,
    });
    const writerB = await attachLogPersister({
      archive,
      session: sessionB,
      sessionId: sessionB.id,
      projectKey: PROJECT,
      path: 'COM19',
      baudRate: 921600,
      createdAt: FIXED_NOW,
      now: () => FIXED_NOW,
    });
    await sessionA.open();
    await sessionB.open();

    const sessionsById = new Map([[sessionA.id, sessionA], [sessionB.id, sessionB]]);
    const routes = [];
    const sockets = [];
    class MultiWebSocketServer {
      handleUpgrade(request, socket, head, callback) {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        callback(ws);
      }

      close() {}
    }
    registerChannelStream({
      webServer: { registerUpgrade(route) { routes.push(route); return () => {}; } },
      connection: { admitConnection: () => ({ peer: { id: 'multi' }, release: () => {} }) },
      service: {
        subscribe(sessionId, listener, options) {
          assert.deepEqual(options?.scope, GLOBAL_SCOPE);
          return sessionsById.get(sessionId).subscribe(listener);
        },
      },
      WebSocketServer: MultiWebSocketServer,
      scopeOfRequest: () => GLOBAL_SCOPE,
      flushPollMs: 5,
    });
    const openWs = async (sessionId) => {
      await routes[0].handler(
        { url: `/channel/stream?devSessionId=${sessionId}` },
        { write() {}, once() {}, destroy() {} },
        Buffer.alloc(0),
      );
      const ws = sockets.at(-1);
      assert.equal(ws.sent.length, 1, '每个连接先收到自己的快照');
      return ws;
    };
    const slowA = await openWs(sessionA.id);
    const fastA = await openWs(sessionA.id);
    const fastB = await openWs(sessionB.id);
    slowA.bufferedAmount = 2 * 1024 * 1024;

    const directA = [];
    const directB = [];
    sessionA.subscribe((frame) => {
      if (frame.type === 'data') for (const line of frame.lines) directA.push(line.text);
    });
    sessionB.subscribe((frame) => {
      if (frame.type === 'data') for (const line of frame.lines) directB.push(line.text);
    });
    const chunkOf = (tag, start, count) => {
      let text = '';
      for (let index = 0; index < count; index += 1) {
        text += `${tag}${String(start + index).padStart(5, '0')} ${'q'.repeat(48)}\n`;
      }
      return Buffer.from(text, 'utf8');
    };
    const chunksA = 24;
    const perChunkA = 500;
    for (let chunk = 0; chunk < chunksA; chunk += 1) {
      transportA.deviceWrite(chunkOf('A', chunk * perChunkA, perChunkA));
      sessionA.flushPendingData();
    }
    const chunksB = 4;
    const perChunkB = 500;
    for (let chunk = 0; chunk < chunksB; chunk += 1) {
      transportB.deviceWrite(chunkOf('B', chunk * perChunkB, perChunkB));
      sessionB.flushPendingData();
    }
    const totalA = chunksA * perChunkA;
    const totalB = chunksB * perChunkB;
    const dataTexts = (ws) => ws.sent
      .map((payload) => JSON.parse(payload))
      .filter((frame) => frame.type === 'data')
      .flatMap((frame) => frame.lines)
      .map((line) => line.text);
    const lastCounted = (ws) => ws.sent
      .map((payload) => JSON.parse(payload))
      .filter((frame) => typeof frame.streamSeq === 'number')
      .at(-1);

    // 同会话快连接、另一会话快连接、两路直接订阅者都完整收到，不被慢连接拖累。
    const fastALines = dataTexts(fastA);
    const fastBLines = dataTexts(fastB);
    assert.equal(fastALines.length, totalA, '同会话快连接收到全部 12000 行');
    assert.equal(fastBLines.length, totalB, '另一会话快连接收到全部 2000 行');
    assert.deepEqual(fastALines, directA, '同会话直接订阅者逐行一致');
    assert.deepEqual(fastBLines, directB, '另一会话直接订阅者逐行一致');
    assert.equal(fastALines[0].startsWith('A00000 '), true);
    assert.equal(fastALines.at(-1).startsWith('A11999 '), true);
    assert.equal(lastCounted(fastA).streamDroppedLines, 0);
    assert.equal(lastCounted(fastB).streamDroppedLines, 0);
    assert.equal(slowA.sent.length, 1, '慢连接停摆期间只发过快照，其余进入自己的有界队列');
    assert.equal(sessionA.getStats().totalLines, totalA);
    assert.equal(sessionB.getStats().totalLines, totalB);
    assert.equal(sessionA.getStats().droppedLines, 0);
    assert.equal(sessionB.getStats().droppedLines, 0);

    // 两个会话归档都完整；慢连接显示丢弃不进会话账本。
    await writerA.flush();
    await writerB.flush();
    const persistA = sessionA.getPersistenceStats();
    const persistB = sessionB.getPersistenceStats();
    assert.equal(persistA.acceptedLines, totalA);
    assert.equal(persistA.persistedLines, totalA);
    assert.equal(persistA.durableLines, totalA);
    assert.equal(persistA.rejectedLines, 0);
    assert.equal(persistB.acceptedLines, totalB);
    assert.equal(persistB.persistedLines, totalB);
    assert.equal(persistB.durableLines, totalB);
    assert.equal(persistB.rejectedLines, 0);

    // 慢连接恢复后仅冲刷有界待发量，缺口显式且与客户端累计算法一致。
    slowA.bufferedAmount = 0;
    await waitFor(() => slowA.sent.length > 1, '慢连接恢复冲刷', 2000);
    await sleep(40);
    const slowFrames = slowA.sent.map((payload) => JSON.parse(payload));
    const slowData = slowFrames.filter((frame) => frame.type === 'data');
    const slowLines = slowData.reduce((sum, frame) => sum + frame.lines.length, 0);
    assert.equal(slowLines, DISPLAY_PENDING_MAX_LINES, '恢复后只送出有界上限 8000 行');
    const slowLast = slowData.at(-1);
    assert.equal(slowLast.streamLines, totalA);
    assert.equal(slowLast.streamDroppedLines, totalA - slowLines);
    assert.equal(slowLast.streamDroppedControlFrames, 0);
    let previous = slowFrames[0];
    let clientGap = 0;
    for (const frame of slowData) {
      clientGap += frame.streamLines - previous.streamLines - frame.lines.length;
      previous = frame;
    }
    assert.equal(clientGap, totalA - slowLines, '慢连接客户端累计缺口与 Host 记账一致');
    assert.equal(sessionA.getStats().droppedLines, 0, '慢连接显示丢弃不污染会话归档账本');
    assert.equal(sessionA.getPersistenceStats().persistedLines, totalA);

    for (const ws of sockets) ws.emit('close');
    await sessionA.close();
    await sessionB.close();
    writerA.dispose();
    writerB.dispose();
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('落盘积压隔离：行写队列卡住时采集继续，队列有界、拒收与丢失显式上报，Agent 快照仍完整', async () => {
  const directory = tempDir('line-backlog');
  const { fileSystem, release } = fsWithGatedWrite('lines.ndjson');
  const archive = new ChannelArchiveWriter({
    directory,
    fileSystem,
    compressOnClose: false,
    now: () => FIXED_NOW,
  });
  const transport = new PushTransport();
  const droppedFrames = [];
  try {
    const session = new SerialSession({
      id: 'iso-line',
      path: 'COM18',
      baudRate: 921600,
      transport,
      maxLines: 100000,
      maxBytes: 64 * 1024 * 1024,
      statsIntervalMs: 60000,
    });
    const writer = await attachLogPersister({
      archive,
      session,
      sessionId: 'iso-line',
      projectKey: PROJECT,
      path: 'COM18',
      baudRate: 921600,
      createdAt: FIXED_NOW,
      now: () => FIXED_NOW,
    });
    await session.open();
    // 订阅只抓归档失败帧，同时保持会话有消费者；显示通道不是本用例关注点。
    session.subscribe((frame) => {
      if (frame.type === 'dropped') droppedFrames.push(frame);
    });

    const chunks = 16;
    const linesPerChunk = 1000;
    const lineBody = 'z'.repeat(560);
    for (let chunk = 0; chunk < chunks; chunk += 1) {
      let chunkText = '';
      for (let index = 0; index < linesPerChunk; index += 1) {
        chunkText += `B${chunk}-${index}-${lineBody}\n`;
      }
      transport.deviceWrite(Buffer.from(chunkText, 'utf8'));
      session.flushPendingData();
    }
    const totalLines = chunks * linesPerChunk;

    // 写队列有界；采集没有被暂停，步骤也没有卡在磁盘上。
    const writerStats = writer.stats();
    assert.ok(writerStats.linesRejected > 0, '8 MiB 队列装不下后明确拒收');
    assert.ok(writerStats.pendingLines > 0, '已接纳但未写出的 pending 单独可读');
    assert.equal(writerStats.pendingLines, writerStats.linesAccepted - writerStats.linesPersisted);
    assert.equal(writerStats.queuedBytes <= MAX_PERSIST_QUEUE_BYTES, true);
    assert.equal(writerStats.queuedBytes <= writerStats.maxQueuedBytes, true);
    assert.equal(transport.deliveredChunks, chunks, '所有输入都已交付会话');
    assert.equal(session.getStats().totalLines, totalLines, '串口读取一行没停');
    assert.equal(session.getStats().droppedLines > 0, true, '拒收的行显式进真丢总账');
    const persistenceDuring = session.getPersistenceStats();
    assert.equal(persistenceDuring.failure.code, 'logs/queue-overflow');
    // 溢出告警只把确认拒收计入会话永久丢失；accepted-pending 仍可写盘，不算丢。
    assert.equal(session.getStats().droppedLines, writerStats.linesRejected, '挂起期间会话真丢 = 已确认拒收');
    assert.equal(persistenceDuring.rejectedLines, writerStats.linesRejected, '诊断 rejectedLines 不含 pending');
    assert.equal(writerStats.linesLost, writerStats.pendingLines + writerStats.linesRejected);
    assert.ok(session.getStats().droppedLines < writerStats.linesLost, 'pending 不能被永久算成已丢');
    const dropped = droppedFrames.filter((frame) => frame.cause === 'persist-failed');
    assert.equal(dropped.length, 1, '第一次溢出显式上报 dropped 帧');
    assert.ok(dropped[0].count > 0);
    assert.equal(dropped[0].total, dropped[0].count, '第一次溢出时显式报出当时已丢行数');
    assert.equal(dropped[0].count <= writerStats.linesRejected, true, '告警只报当时已确认拒收量');
    assert.match(dropped[0].message, /继续排空落盘/);
    assert.doesNotMatch(dropped[0].message, /已停止写盘/);

    // Agent 读取不受落盘积压影响：会话环形缓冲里数据完整。
    const snapshot = session.getSnapshot();
    assert.equal(snapshot.lines.length, totalLines);
    assert.equal(snapshot.droppedLines, session.getStats().droppedLines);
    const read = await runSerialRead(actionContext({
      session,
      archive,
      params: { cursor: 1, maxLines: totalLines, maxBytes: 16 * 1024 * 1024 },
    }));
    assert.equal(read.ok, true);
    assert.equal(read.value.lineCount, totalLines);
    assert.equal(read.value.dropped, 0);

    // 磁盘恢复后：已收下的队列排空成 durable，拒收的仍是明确记账的丢失；
    // 会话/诊断最终总账必须与写入器一致，不能永久多报 pending 行。
    release();
    await writer.flush();
    const after = writer.stats();
    const persistenceAfter = session.getPersistenceStats();
    assert.equal(after.linesPersisted, after.linesAccepted);
    assert.equal(after.linesDurable, after.linesAccepted);
    assert.equal(after.pendingLines, 0);
    assert.equal(after.linesLost, after.linesRejected);
    assert.ok(after.linesRejected > 0);
    assert.equal(after.linesAccepted, 13000, '8 MiB 队列容纳 13 批共 13000 行');
    assert.equal(after.linesRejected, 3000, '其余 3 批共 3000 行明确拒收');
    assert.equal(session.getStats().droppedLines, after.linesRejected, '恢复后会话 droppedLines 只剩真实拒收');
    assert.equal(persistenceAfter.rejectedLines, after.linesRejected, '恢复后 persistence.rejectedLines 对齐');
    assert.equal(persistenceAfter.rejectedLines, session.getStats().droppedLines);
    assert.equal(persistenceAfter.persistedLines, persistenceAfter.acceptedLines, 'accepted 行全部已写盘');
    assert.equal(persistenceAfter.persistedLines, after.linesPersisted);
    assert.equal(persistenceAfter.durableLines, persistenceAfter.persistedLines);
    await session.close();
    writer.dispose();
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('队列溢出后恢复（B2 独立复现）：pending 变 durable 后会话/诊断总账回落为真实拒收', async () => {
  const directory = tempDir('overflow-recover');
  const { fileSystem, release } = fsWithGatedWrite('lines.ndjson');
  const archive = new ChannelArchiveWriter({
    directory,
    fileSystem,
    compressOnClose: false,
    now: () => FIXED_NOW,
  });
  const transport = new PushTransport();
  try {
    const session = new SerialSession({
      id: 'iso-overflow-recover',
      path: 'COM18',
      baudRate: 921600,
      transport,
      maxLines: 100000,
      maxBytes: 64 * 1024 * 1024,
      statsIntervalMs: 60000,
    });
    const writer = await attachLogPersister({
      archive,
      session,
      sessionId: 'iso-overflow-recover',
      projectKey: PROJECT,
      path: 'COM18',
      baudRate: 921600,
      createdAt: FIXED_NOW,
      now: () => FIXED_NOW,
    });
    await session.open();
    const frames = [];
    session.subscribe((frame) => { if (frame.type === 'dropped') frames.push(frame); });
    const lineBody = 'w'.repeat(560);
    for (let batch = 0; batch < 17; batch += 1) {
      let text = '';
      for (let index = 0; index < 1000; index += 1) text += `C${batch}-${index}-${lineBody}\n`;
      transport.deviceWrite(Buffer.from(text, 'utf8'));
      session.flushPendingData();
    }
    const hung = writer.stats();
    assert.equal(hung.linesAccepted, 13000);
    assert.equal(hung.linesRejected, 4000);
    assert.equal(hung.pendingLines, 13000);
    assert.equal(hung.linesLost, 17000, '挂起时 writer 风险口径=待写+已拒');
    assert.equal(session.getStats().droppedLines, 4000, '会话永久丢失只含已确认拒收 4000');
    assert.equal(session.getPersistenceStats().rejectedLines, 4000);
    assert.equal(session.getPersistenceStats().acceptedLines, 13000);
    assert.equal(session.getPersistenceStats().persistedLines, 0);
    assert.equal(frames.filter((frame) => frame.cause === 'persist-failed').length, 1);
    assert.equal(frames.find((frame) => frame.cause === 'persist-failed').count, 1000, '首次告警只报首批拒收');

    release();
    await writer.flush();
    const done = writer.stats();
    const diagnostics = session.getPersistenceStats();
    assert.equal(done.linesAccepted, 13000);
    assert.equal(done.linesPersisted, 13000);
    assert.equal(done.linesDurable, 13000);
    assert.equal(done.pendingLines, 0);
    assert.equal(done.linesRejected, 4000);
    assert.equal(done.linesLost, 4000);
    assert.equal(session.getStats().droppedLines, 4000, '13000 行 durable 后不得仍报 17000');
    assert.equal(session.getPersistenceStats().rejectedLines, 4000);
    assert.equal(diagnostics.persistedLines, diagnostics.acceptedLines);
    assert.equal(diagnostics.rejectedLines, done.linesRejected);
    assert.equal(session.getSnapshot().lines.length, 17000);
    assert.equal(fs.readFileSync(writer.filePath, 'utf8').trimEnd().split('\n').length, 13000);
    await session.close();
    writer.dispose();
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('落盘积压隔离：raw 写队列卡住时不暂停采集，队列有界、lostBytes/gaps 显式且流偏移自洽', async () => {
  const directory = tempDir('raw-backlog');
  const { fileSystem, release } = fsWithGatedWrite(RAW_BIN_FILE);
  const archive = new ChannelArchiveWriter({
    directory,
    rawEnabled: true,
    fileSystem,
    compressOnClose: false,
    now: () => FIXED_NOW,
  });
  const transport = new PushTransport();
  try {
    const session = new SerialSession({
      id: 'iso-raw',
      path: 'COM18',
      baudRate: 921600,
      transport,
      maxLines: 100000,
      maxBytes: 64 * 1024 * 1024,
      statsIntervalMs: 60000,
    });
    await archive.openSession({
      sessionId: 'iso-raw',
      projectKey: PROJECT,
      kind: 'serial',
      path: 'COM18',
      baudRate: 921600,
      createdAt: FIXED_NOW,
    });
    session.setRawPersister(archive.rawPersisterOf('iso-raw'));
    await session.open();

    const chunkSize = 64 * 1024;
    const chunks = 145; // 9.06 MiB > 8 MiB 硬上限
    const line = `${'r'.repeat(1023)}\n`; // 1024 B/行
    const oneChunk = Buffer.from(line.repeat(chunkSize / Buffer.byteLength(line)), 'utf8');
    for (let index = 0; index < chunks; index += 1) {
      transport.deviceWrite(oneChunk);
    }
    const totalBytes = chunks * oneChunk.length;

    const stats = session.getRawStatus();
    const writer = archive.rawPersisterOf('iso-raw');
    const rawStats = writer.stats();
    assert.equal(transport.deliveredBytes, totalBytes, 'raw 写慢时采集一个字节没停');
    assert.equal(rawStats.streamBytes, totalBytes);
    assert.equal(rawStats.queuedBytes <= RAW_QUEUE_MAX_BYTES, true, 'raw 写队列有界');
    assert.equal(rawStats.maxQueuedBytes, RAW_QUEUE_MAX_BYTES);
    assert.ok(rawStats.lostBytes > 0, '装不下的 raw 字节显式记丢失');
    assert.ok(rawStats.lostChunks > 0);
    assert.equal(rawStats.gaps.reduce((sum, gap) => sum + gap.bytes, 0), rawStats.lostBytes);
    assert.equal(rawStats.streamBytes, rawStats.persistedBytes + rawStats.queuedBytes + rawStats.lostBytes);
    assert.equal(stats.available, true);
    assert.equal(stats.lostBytes, rawStats.lostBytes);
    assert.equal(stats.streamBytes, totalBytes);
    assert.deepEqual(stats.gaps, rawStats.gaps);

    // 磁盘恢复后：已收下的字节全部落盘并 durable，缺口保持显式。
    release();
    await waitFor(() => session.getRawStatus().persistedBytes === totalBytes - rawStats.lostBytes, 'raw 排空', 8000);
    await waitFor(() => fs.statSync(path.join(archive.projectDirectory(PROJECT), 'iso-raw', RAW_BIN_FILE)).size === totalBytes - rawStats.lostBytes, 'raw 文件落盘', 8000);
    const drained = session.getRawStatus();
    assert.equal(drained.persistedBytes + drained.lostBytes, totalBytes);
    assert.deepEqual(drained.gaps, rawStats.gaps, '缺口位置与字节数在排空后保持不变');
    await session.close();
    await archive.closeSession('iso-raw');
    archive.dispose();
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('无流控连续输入：环形缓冲有界，每条丢失都在归档/真丢总账里', async () => {
  const transport = new PushTransport();

  const accepted = new SerialSession({
    id: 'iso-bounded-ok',
    path: 'COM18',
    baudRate: 921600,
    transport,
    maxLines: 100,
    maxBytes: 10 * 1024,
  });
  accepted.setLinePersister(memoryPersister({ accept: true }));
  await accepted.open();
  let chunk = '';
  for (let index = 0; index < 1000; index += 1) chunk += `bounded-${index}-${'p'.repeat(40)}\n`;
  transport.deviceWrite(Buffer.from(chunk, 'utf8'));
  const okStats = accepted.getStats();
  assert.ok(okStats.currentBufferLines <= 100);
  assert.ok(okStats.currentBufferBytes <= 10 * 1024);
  assert.equal(okStats.archivedLines + okStats.droppedLines, 900, '被挤出的每一行都在账上');
  assert.equal(okStats.droppedLines, 0, '已归档行不算真丢');
  assert.equal(okStats.archivedLines, 900);
  await accepted.close();

  const rejected = new SerialSession({
    id: 'iso-bounded-lost',
    path: 'COM18',
    baudRate: 921600,
    transport,
    maxLines: 100,
    maxBytes: 10 * 1024,
  });
  rejected.setLinePersister(memoryPersister({ accept: false }));
  await rejected.open();
  rejected.subscribe(() => {});
  transport.deviceWrite(Buffer.from(chunk, 'utf8'));
  const badStats = rejected.getStats();
  assert.ok(badStats.currentBufferLines <= 100);
  assert.equal(badStats.droppedLines, 1000, '落盘失败的行全部计入真丢且每条只记一次');
  assert.equal(badStats.archivedLines, 0);
  await rejected.close();
});
