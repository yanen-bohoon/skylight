// 「100 ms 放行」能顶多久：从第一段暂停开始，到消费者一直不读、发送缓冲顶到
// 8 MiB 兜底闸门为止的实测时间。
//
// 走的都是真代码：真 `SerialSession`、真 `SerialLogService`、真 `host/stream.js`
// 的水位闸门与 8 MiB 兜底；只有两件是替身——串口传输层（带 68 KiB 驱动缓冲的假
// 传输）和消费者（bufferedAmount 只涨不落）。
//
//   node deliverables/evidence/bench-8mib-gate.mjs --baud 5000000
//   node deliverables/evidence/bench-8mib-gate.mjs --baud 921600
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
};
const tree = path.resolve(fileURLToPath(new URL('../..', import.meta.url)), argOf('tree', '.'));
const baudRate = Number(argOf('baud', 5000000));
const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024;

const load = async (relative) => import(pathToFileURL(path.join(tree, relative)).href);
const { SerialSession } = await load('host/serial-session.js');
const { SerialLogService } = await load('host/serial-service.js');
const { registerSerialLogStream } = await load('host/stream.js');
const { PAUSED_READ_CAPACITY_BYTES, READ_BACKPRESSURE_HIGH_WATERMARK_BYTES, safeReadPauseMs } = await load('host/read-backpressure.js');

const rate = baudRate / 10;
const safeMs = safeReadPauseMs(baudRate);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const LINE_BYTES = 82;
const lineText = (index) => {
  const prefix = `L${index}`;
  return `${prefix}${'.'.repeat(Math.max(0, 80 - prefix.length))}`;
};

/** 假串口：暂停期间字节停在驱动缓冲里，满了就是真丢（与生产模型一致）。 */
class DriverTransport {
  constructor({ capacityBytes }) {
    this.capacityBytes = capacityBytes;
    this.opened = false;
    this.paused = false;
    this.pauseCount = 0;
    this.resumeCount = 0;
    this.pending = [];
    this.pendingBytes = 0;
    this.overflowBytes = 0;
    this.dataListener = null;
    this.closeListener = null;
  }
  async open() { this.opened = true; }
  async close() { this.opened = false; this.closeListener?.(); }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError() { return () => {}; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  async setSignals() {}
  async write(buffer) { return { bytesWritten: buffer.length }; }
  pauseReading() {
    if (!this.opened || this.paused) return false;
    this.paused = true;
    this.pauseCount += 1;
    return true;
  }
  resumeReading() {
    if (!this.paused) return;
    this.paused = false;
    this.resumeCount += 1;
    this.#pump();
  }
  deviceWrite(chunk) {
    const room = Math.max(0, this.capacityBytes - this.pendingBytes);
    const accepted = chunk.subarray(0, Math.min(room, chunk.length));
    if (accepted.length > 0) {
      this.pending.push(accepted);
      this.pendingBytes += accepted.length;
    }
    this.overflowBytes += chunk.length - accepted.length;
    this.#pump();
  }
  #pump() {
    if (this.paused || this.pendingBytes === 0) return;
    const all = Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    this.dataListener?.(all);
  }
}

class FakeWebSocket {
  constructor() {
    this.sent = 0;
    this.bytes = 0;
    this.bufferedAmount = 0;
    this.handlers = new Map();
  }
  on(event, handler) { this.handlers.set(event, [...this.handlers.get(event) ?? [], handler]); }
  send(payload) {
    this.sent += 1;
    this.bytes += Buffer.byteLength(payload, 'utf8');
    this.bufferedAmount += Buffer.byteLength(payload, 'utf8');
  }
  close() { for (const handler of this.handlers.get('close') ?? []) handler(); }
}

const routes = [];
const sockets = [];
class FakeWebSocketServer {
  constructor() { sockets.length = 0; }
  handleUpgrade(request, socket, head, callback) {
    const ws = new FakeWebSocket();
    sockets.push(ws);
    callback(ws);
  }
  close() {}
}

const transport = new DriverTransport({ capacityBytes: PAUSED_READ_CAPACITY_BYTES });
const service = new SerialLogService({
  catalog: { list: async () => [] },
  createSession: (options) => new SerialSession({ ...options, transport }),
});
const session = await service.open({ path: 'COM3', baudRate });
registerSerialLogStream({
  webServer: { registerUpgrade: (route) => { routes.push(route); return () => {}; } },
  connection: { admitConnection: () => ({ peer: { id: 'bench' }, release: () => {} }) },
  service,
  WebSocketServer: FakeWebSocketServer,
  watermarkPollMs: 20,
});
await routes[0].handler(
  { url: `/serialLog/stream?devSessionId=${session.id}` },
  { write() {}, once() {}, destroy() {} },
  Buffer.alloc(0),
);
const ws = sockets[0];

let lineIndex = 0;
const startedAt = Date.now();
let firstPauseAt = null;
let gateAt = null;
let batches = 0;
let lastPauseCount = 0;

while (Date.now() - startedAt < 240000) {
  const ideal = Math.floor((rate * (Date.now() - startedAt)) / 1000);
  while (lineIndex * LINE_BYTES < ideal) {
    const lines = Math.min(Math.max(1, Math.floor((ideal - lineIndex * LINE_BYTES) / LINE_BYTES)), 400);
    const text = Array.from({ length: lines }, (_, offset) => lineText(lineIndex + offset)).join('\r\n');
    transport.deviceWrite(Buffer.from(`${text}\r\n`, 'utf8'));
    lineIndex += lines;
  }
  session.flushPendingData();
  if (firstPauseAt === null && transport.paused) firstPauseAt = Date.now();
  if (transport.pauseCount !== lastPauseCount) {
    batches += transport.pauseCount - lastPauseCount;
    lastPauseCount = transport.pauseCount;
  }
  if (firstPauseAt !== null && ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
    gateAt = Date.now();
    break;
  }
  await sleep(20);
}

const report = {
  tree,
  baudRate,
  inputs: {
    bytesPerSecond: rate,
    driverCapacityBytes: PAUSED_READ_CAPACITY_BYTES,
    safePauseMs: safeMs,
    releaseWindowMs: 100,
    highWatermarkBytes: READ_BACKPRESSURE_HIGH_WATERMARK_BYTES,
    gateBytes: MAX_WS_BUFFERED_BYTES,
  },
  result: {
    msFromFirstPauseToGate: gateAt === null ? null : gateAt - firstPauseAt,
    secondsFromFirstPauseToGate: gateAt === null ? null : +((gateAt - firstPauseAt) / 1000).toFixed(2),
    hitGate: gateAt !== null,
    releaseBatches: batches,
    pauseCount: transport.pauseCount,
    resumeCount: transport.resumeCount,
    bufferedKiBAtGate: +(ws.bufferedAmount / 1024).toFixed(1),
    // 帧里带 JSON 开销（每行 82 B 串口字节 ≈ 117 B 帧字节），所以「进缓冲的字节」
    // 比「串口字节」多；两个口径都记下来，免得和按串口字节推算的数对不上。
    rawBytesWritten: lineIndex * LINE_BYTES,
    rawBytesPerBatch: batches > 0 ? Math.round((lineIndex * LINE_BYTES) / batches) : 0,
    frameBytesPerBatch: batches > 0 ? Math.round(ws.bytes / batches) : 0,
    framesSent: ws.sent,
    driverOverflowBytes: transport.overflowBytes,
  },
};

console.log(JSON.stringify(report, null, 2));
await session.close();
