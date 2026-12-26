// 慢显示消费者隔离实测：停读的 WebSocket 只影响自己的显示流，串口读取与归档完整。
//
// 走的都是真代码：真 `SerialSession`、真 `ChannelArchiveWriter`（行日志 + raw）、
// 真 `host/stream.js` 的每连接有界待发队列与合帧/裁剪记账。替身只有两件——
// 无流控连续推送的串口传输层（没有暂停读取接口）与用 `bufferedAmount` 表示
// 停读/恢复的 WebSocket 消费者。
//
//   node scripts/bench-serial-read-backpressure.mjs [lines] [lineChars]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SerialSession } from '../host/serial-session.js';
import { ChannelArchiveWriter } from '../host/log-archive.js';
import { attachLogPersister } from '../host/log-persister.js';
import {
  DISPLAY_PENDING_MAX_BYTES,
  DISPLAY_PENDING_MAX_LINES,
  DISPLAY_SOCKET_HIGH_WATERMARK_BYTES,
  registerChannelStream,
} from '../host/stream.js';
import { CHANNEL_STREAM_PATH } from '../host/stream-paths.js';

const TOTAL_LINES = Number(process.argv[2] ?? 30000);
const LINE_CHARS = Number(process.argv[3] ?? 80);
const LINES_PER_CHUNK = 500;
const STALL_BUFFERED_BYTES = 2 * 1024 * 1024;
const PROJECT = 'proj-perf-iso';
const SESSION_ID = 'perf-iso';
const NOW = Date.parse('2026-01-01T00:00:00.000Z');

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(5);
  }
  throw new Error(`等待超时：${label}`);
}

class PushTransport {
  constructor() {
    this.opened = false;
    this.deliveredChunks = 0;
    this.deliveredBytes = 0;
    this.dataListener = null;
  }

  async open() { this.opened = true; }
  async close() { this.opened = false; }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError() { return () => {}; }
  onClose() { return () => {}; }
  async write() { return { bytesWritten: 0 }; }
  async setSignals() {}

  deviceWrite(chunk) {
    this.deliveredChunks += 1;
    this.deliveredBytes += chunk.length;
    this.dataListener?.(chunk);
  }
}

class FakeSocket {
  constructor() { this.writeHandlers = []; this.destroyed = false; }
  write() {}
  once(event, handler) { if (event === 'close') this.writeHandlers.push(handler); }
  destroy() { this.destroyed = true; for (const handler of this.writeHandlers.splice(0)) handler(); }
}

class FakeWebSocket {
  constructor(bufferedAmount) {
    this.sent = [];
    this.bufferedAmount = bufferedAmount;
    this.handlers = new Map();
  }

  on(event, handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }

  send(payload) {
    this.sent.push(payload);
    this.bufferedAmount += Buffer.byteLength(payload, 'utf8');
  }

  close() { for (const handler of this.handlers.get('close') ?? []) handler(); }
}

const routes = [];
let createdSocket = null;
class FakeWebSocketServer {
  constructor() {}
  handleUpgrade(request, socket, head, callback) {
    createdSocket = new FakeWebSocket(STALL_BUFFERED_BYTES);
    callback(createdSocket);
  }
  close() {}
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bench-iso-'));
const archive = new ChannelArchiveWriter({
  directory,
  rawEnabled: true,
  fsyncIntervalMs: 50,
  compressOnClose: false,
  now: () => NOW,
});
const transport = new PushTransport();
const session = new SerialSession({
  id: SESSION_ID,
  path: 'COM18',
  baudRate: 921600,
  transport,
  maxLines: 100000,
  maxBytes: 64 * 1024 * 1024,
  statsIntervalMs: 60000,
});
let writer = null;
let failed = false;
try {
  writer = await attachLogPersister({
    archive,
    session,
    sessionId: SESSION_ID,
    projectKey: PROJECT,
    path: 'COM18',
    baudRate: 921600,
    createdAt: NOW,
    now: () => NOW,
  });
  await session.open();
  registerChannelStream({
    webServer: { registerUpgrade: (route) => { routes.push(route); return () => {}; } },
    connection: { admitConnection: () => ({ peer: { id: 'bench' }, release: () => {} }) },
    service: { subscribe: (sessionId, listener) => session.subscribe(listener) },
    WebSocketServer: FakeWebSocketServer,
    scopeOfRequest: () => ({ level: 'global', projectKey: null, dshSessionId: null }),
    flushPollMs: 5,
  });
  await routes[0].handler(
    { url: `${CHANNEL_STREAM_PATH}?devSessionId=${SESSION_ID}` },
    { write() {}, once() {}, destroy() {} },
    Buffer.alloc(0),
  );
  const ws = createdSocket;
  const peer = { pauseReading: transport.pauseReading, sessionHoldReading: session.holdReading };
  const baselineHeap = process.memoryUsage().heapUsed;
  const baselineBuffered = ws.bufferedAmount;

  const rawChunks = [];
  const expectedLines = [];
  let lineIndex = 0;
  while (lineIndex < TOTAL_LINES) {
    const count = Math.min(LINES_PER_CHUNK, TOTAL_LINES - lineIndex);
    const lines = [];
    for (let offset = 0; offset < count; offset += 1) {
      const text = `L${lineIndex + offset} ${'x'.repeat(Math.max(0, LINE_CHARS - String(lineIndex + offset).length - 2))}`.slice(0, LINE_CHARS);
      lines.push(text);
      expectedLines.push(text);
    }
    const raw = Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8');
    rawChunks.push(raw);
    transport.deviceWrite(raw);
    session.flushPendingData();
    lineIndex += count;
  }
  const rawInput = Buffer.concat(rawChunks);
  const statsAfterBurst = session.getStats();
  const heapAfterBurst = process.memoryUsage().heapUsed;

  await writer.flush();
  await waitFor(() => session.getRawStatus().persistedBytes === rawInput.length, 'raw 落盘');
  const persistence = session.getPersistenceStats();
  const rawStatus = session.getRawStatus();
  const rawFileBytes = fs.readFileSync(
    path.join(archive.projectDirectory(PROJECT), SESSION_ID, 'raw.bin'),
  ).equals(rawInput);
  const archivedLines = fs.readFileSync(writer.filePath, 'utf8').trimEnd().split('\n').map((row) => JSON.parse(row));

  // 消费者恢复：socket 发送缓冲清零，待发队列冲刷完（有界合帧）。
  ws.bufferedAmount = 0;
  await waitFor(() => ws.sent.length > 0, '显示队列冲刷', 2000);
  await sleep(80);
  const frames = ws.sent.map((payload) => JSON.parse(payload));
  const dataFrames = frames.filter((frame) => frame.type === 'data');
  const deliveredDisplayLines = dataFrames.reduce((sum, frame) => sum + frame.lines.length, 0);
  const maxDataFrameLines = dataFrames.reduce((max, frame) => Math.max(max, frame.lines.length), 0);
  const countedFrames = frames.filter((frame) => typeof frame.streamSeq === 'number');
  let clientGap = 0;
  let previous = null;
  for (const frame of countedFrames) {
    if (previous !== null && frame.streamSeq > previous.streamSeq) {
      clientGap += frame.streamLines - previous.streamLines - (frame.lines?.length ?? 0);
    }
    previous = frame;
  }
  const reportedDroppedLines = countedFrames.at(-1)?.streamDroppedLines ?? null;
  const reportedDroppedFrames = countedFrames.at(-1)?.streamDroppedFrames ?? null;

  const report = {
    inputs: {
      totalLines: TOTAL_LINES,
      lineChars: LINE_CHARS,
      linesPerChunk: LINES_PER_CHUNK,
      rawInputBytes: rawInput.length,
      displaySocketHighWatermarkBytes: DISPLAY_SOCKET_HIGH_WATERMARK_BYTES,
      displayPendingMaxLines: DISPLAY_PENDING_MAX_LINES,
      displayPendingMaxBytes: DISPLAY_PENDING_MAX_BYTES,
      stalledBufferedBytes: baselineBuffered,
    },
    acquisition: {
      transportDeliveredChunks: transport.deliveredChunks,
      transportDeliveredBytes: transport.deliveredBytes,
      sessionTotalLines: statsAfterBurst.totalLines,
      sessionTotalBytes: statsAfterBurst.totalBytes,
      sessionDroppedLines: statsAfterBurst.droppedLines,
      sessionArchivedLines: statsAfterBurst.archivedLines,
      noPauseApiOnTransport: peer.pauseReading === undefined,
      noHoldApiOnSession: peer.sessionHoldReading === undefined,
    },
    archive: {
      acceptedLines: persistence.acceptedLines,
      persistedLines: persistence.persistedLines,
      durableLines: persistence.durableLines,
      rejectedLines: persistence.rejectedLines,
      archivedFileLines: archivedLines.length,
      archivedFileMatchesSequence: archivedLines.length === expectedLines.length
        && archivedLines.every((row, index) => row.x === `${expectedLines[index]}\n`),
      rawStreamBytes: rawStatus.streamBytes,
      rawPersistedBytes: rawStatus.persistedBytes,
      rawLostBytes: rawStatus.lostBytes,
      rawGaps: rawStatus.gaps.length,
      rawFileMatchesInput: rawFileBytes,
    },
    display: {
      framesSent: frames.length,
      dataFrames: dataFrames.length,
      deliveredLines: deliveredDisplayLines,
      maxDataFrameLines,
      reportedDroppedLines,
      reportedDroppedFrames,
      clientComputedGap: clientGap,
      boundedByPendingLineCap: deliveredDisplayLines <= DISPLAY_PENDING_MAX_LINES,
      droppedExplicitlyAtCap: reportedDroppedLines === TOTAL_LINES - deliveredDisplayLines,
    },
    memory: {
      baselineHeapMB: +(baselineHeap / 1024 / 1024).toFixed(2),
      afterBurstHeapMB: +(heapAfterBurst / 1024 / 1024).toFixed(2),
      deltaHeapMB: +((heapAfterBurst - baselineHeap) / 1024 / 1024).toFixed(2),
      retainedSessionBufferBytes: statsAfterBurst.currentBufferBytes,
    },
  };
  console.log(JSON.stringify(report, null, 2));

  const checks = [
    ['串口读取从未被暂停（传输/会话无暂停入口）', report.acquisition.noPauseApiOnTransport && report.acquisition.noHoldApiOnSession],
    ['采集字节与行完整', transport.deliveredBytes === rawInput.length && statsAfterBurst.totalLines === TOTAL_LINES],
    ['归档行完整有序且 durable', persistence.acceptedLines === TOTAL_LINES && persistence.persistedLines === TOTAL_LINES
      && persistence.durableLines === TOTAL_LINES && persistence.rejectedLines === 0
      && report.archive.archivedFileMatchesSequence],
    ['raw 完整无缺口', rawStatus.persistedBytes === rawInput.length && rawStatus.lostBytes === 0
      && rawStatus.gaps.length === 0 && rawFileBytes],
    ['显示待发有界且缺口显式对账', deliveredDisplayLines >= 0 && deliveredDisplayLines <= DISPLAY_PENDING_MAX_LINES
      && reportedDroppedLines === TOTAL_LINES - deliveredDisplayLines
      && clientGap === reportedDroppedLines],
    ['显示丢弃不污染会话归档账本', statsAfterBurst.droppedLines === 0 && statsAfterBurst.archivedLines === 0],
  ];
  for (const [label, ok] of checks) {
    if (!ok) {
      console.error(`FAIL: ${label}`);
      failed = true;
    }
  }
  await session.close();
  await archive.closeSession(SESSION_ID);
} finally {
  archive.dispose();
  try { fs.rmSync(directory, { recursive: true, force: true }); } catch {}
}
if (failed) process.exitCode = 1;
