/**
 * 现场只读验证脚本（给 owner / 修复者跑）：设备正在暴风灌数据时，走真实产品路径
 * 打开 → 接收 → 手动断开，把 close 的耗时摊平。
 *
 * 全程只读：不调用任何 write，不改 DTR/RTS（生产 open 参数就是 dtr:false, rts:false，
 * 不会复位设备）。它等价于面板里点一次「连接」→ 等一会 → 点「断开」。
 *
 * 用法：node rx5-现场只读验证.mjs COM18 115200 5000
 *       参数：端口 / 波特率 / 接收多少毫秒后断开
 *
 * 需要先关掉面板里对同一端口的会话（否则会 Access denied，那本身也是一条证据）。
 */
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortTransport } from '../host/serial-transport.js';

const PATH = process.argv[2] ?? 'COM18';
const BAUD = Number(process.argv[3] ?? 115200);
const LISTEN_MS = Number(process.argv[4] ?? 5000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const transportTiming = { closeStart: null, closeEnd: null };
const factory = (options) => {
  const transport = new SerialPortTransport(options);
  const originalClose = transport.close.bind(transport);
  transport.close = async () => {
    transportTiming.closeStart = Date.now();
    try {
      return await originalClose();
    } finally {
      transportTiming.closeEnd = Date.now();
    }
  };
  return transport;
};

const service = new SerialLogService({
  createSession: (options) => new SerialSession({ ...options, transportFactory: factory }),
});

const openStart = Date.now();
let session;
try {
  session = await service.open({ path: PATH, baudRate: BAUD });
} catch (error) {
  console.log(JSON.stringify({
    stage: 'open',
    error: `${error.code ?? error.name}: ${error.message}`,
    hint: '端口被别的进程占着（面板会话没关，或另一个实例在跑）。这条本身就是证据，记下来。',
  }, null, 2));
  process.exit(0);
}
const openMs = Date.now() - openStart;

const frames = { count: 0, lines: 0, bytes: 0, maxBytes: 0, maxLines: 0 };
const stateFrames = [];
const unsubscribe = service.subscribe(session.id, (frame) => {
  if (frame.type === 'data') {
    frames.count += 1;
    frames.lines += frame.lines.length;
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    frames.bytes += bytes;
    frames.maxBytes = Math.max(frames.maxBytes, bytes);
    frames.maxLines = Math.max(frames.maxLines, frame.lines.length);
  } else if (frame.type === 'state') {
    stateFrames.push({ state: frame.state, code: frame.code ?? null, message: frame.message ?? null });
  }
});

const listenStart = Date.now();
await sleep(LISTEN_MS);
const listenMs = Date.now() - listenStart;
const statsBeforeClose = session.getStats();

// 这就是面板「断开」走的路径
const closeStart = Date.now();
let closeError = null;
try {
  await service.close(session.id);
} catch (error) {
  closeError = `${error.code ?? error.name}: ${error.message}`;
}
const closeMs = Date.now() - closeStart;
unsubscribe();

// 端口句柄到底释放没有：用裸 serialport 再开一次
const { SerialPort } = await import('serialport');
const reopen = await new Promise((resolve) => {
  const port = new SerialPort({ path: PATH, baudRate: BAUD, autoOpen: false });
  const started = Date.now();
  port.open((error) => {
    if (error) {
      resolve({ ok: false, ms: Date.now() - started, error: error.message });
      return;
    }
    port.close(() => resolve({ ok: true, ms: Date.now() - started }));
  });
});

console.log(JSON.stringify({
  path: PATH,
  baudRate: BAUD,
  writes: 0,
  openMs,
  listenMs,
  rx: {
    dataFrames: frames.count,
    framesPerSecond: Number((frames.count / (listenMs / 1000)).toFixed(1)),
    linesPerFrameAvg: frames.count === 0 ? 0 : Math.round(frames.lines / frames.count),
    maxLinesPerFrame: frames.maxLines,
    wireMbPerSecond: Number((frames.bytes / 1024 / 1024 / (listenMs / 1000)).toFixed(2)),
    maxFrameBytes: frames.maxBytes,
    sessionTotalLines: statsBeforeClose.totalLines,
    sessionTotalBytes: statsBeforeClose.totalBytes,
    sessionDroppedLines: statsBeforeClose.droppedLines,
  },
  close: {
    totalMs: closeMs,
    transportCloseMs: transportTiming.closeStart === null ? null : transportTiming.closeEnd - transportTiming.closeStart,
    residualMs: transportTiming.closeStart === null ? null : transportTiming.closeStart - closeStart,
    error: closeError,
    lastStateFrames: stateFrames.slice(-3),
  },
  reopenAfterClose: reopen,
}, null, 2));
process.exit(0);
