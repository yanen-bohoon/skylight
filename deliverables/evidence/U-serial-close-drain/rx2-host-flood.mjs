/**
 * 接收侧实验 2（临时脚本）：设备持续高速灌数据时，Host 的接收链路表现如何，
 * 以及在这种状态下调 session/close，时间花在哪。
 *
 * 用真实 SerialLogService / SerialSession / SerialPortTransport，只把最底层
 * SerialPort 换成「按线速率持续吐包」的替身（64 字节包，USB CDC 的真实节奏）。
 * 订阅端额外做一次 JSON.stringify，等价于 stream.js 里 ws.send 前的序列化开销。
 */
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortTransport } from '../host/serial-transport.js';

const BAUD = 115200;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;

function createFloodPort({ bytesPerSecond, closeMode = 'cancel-close' }) {
  const t0 = Date.now();
  const port = {
    isOpen: true,
    port: { fd: 1234, isOpen: true },
    handlers: new Map(),
    bytesFed: 0,
    closeCalledAt: null,
    destroyCalledAt: null,
    closedAt: null,
    on(event, handler) {
      const list = port.handlers.get(event) ?? [];
      list.push(handler);
      port.handlers.set(event, list);
    },
    once(event, handler) {
      const wrapper = (...args) => {
        port.off(event, wrapper);
        handler(...args);
      };
      port.on(event, wrapper);
    },
    off(event, handler) {
      port.handlers.set(event, (port.handlers.get(event) ?? []).filter((entry) => entry !== handler));
    },
    emit(event, ...args) {
      for (const handler of [...(port.handlers.get(event) ?? [])]) handler(...args);
    },
    open(callback) { queueMicrotask(() => callback(null)); },
    set(_options, callback) { queueMicrotask(() => callback(null)); },
    write(_data, callback) { if (typeof callback === 'function') queueMicrotask(() => callback(null)); return true; },
    close(callback) {
      port.closeCalledAt = now();
      if (closeMode === 'hang') return;
      queueMicrotask(() => {
        port.closedAt = now();
        if (typeof callback === 'function') callback(null);
        port.emit('close');
      });
    },
    destroy() {
      port.destroyCalledAt = now();
      queueMicrotask(() => port.emit('close'));
      return port;
    },
  };

  // 按 5ms 一拍推包，包数按速率换算；每包 64 字节，与 USB CDC 一致
  const packetsPerTick = Math.max(1, Math.round(bytesPerSecond / 64 / 200));
  const packetBody = `${'x'.repeat(41)}\n`; // 42 字节正文，其余补成 64
  const packet = Buffer.from(packetBody.padEnd(64, 'y'), 'utf8');
  const pump = setInterval(() => {
    for (let index = 0; index < packetsPerTick; index += 1) {
      port.bytesFed += packet.length;
      port.emit('data', packet);
    }
  }, 5);
  pump.unref?.();
  port.stop = () => clearInterval(pump);
  port.elapsedMs = () => Date.now() - t0;
  return port;
}

async function run({ bytesPerSecond, seconds = 2, closeMode = 'cancel-close', stopFloodBeforeClose = false }) {
  const port = createFloodPort({ bytesPerSecond, closeMode });
  const transportTiming = { start: null, end: null };
  const factory = (options) => {
    const transport = new SerialPortTransport({
      ...options,
      portFactory: () => port,
    });
    const originalClose = transport.close.bind(transport);
    transport.close = async () => {
      transportTiming.start = now();
      try {
        return await originalClose();
      } finally {
        transportTiming.end = now();
      }
    };
    return transport;
  };

  const service = new SerialLogService({
    createSession: (options) => new SerialSession({ ...options, transportFactory: factory }),
  });
  const session = await service.open({ path: 'COM18', baudRate: BAUD });

  const frames = { count: 0, lines: 0, bytes: 0, maxBytes: 0, maxLines: 0, stringifyMs: 0, atClose: null };
  let closing = false;
  const unsubscribe = service.subscribe(session.id, (frame) => {
    if (frame.type !== 'data') return;
    const started = process.hrtime.bigint();
    JSON.stringify(frame); // 等价于 stream.js 的 ws.send(JSON.stringify(frame))
    frames.stringifyMs += Number(process.hrtime.bigint() - started) / 1e6;
    if (frame.type === 'data') {
      frames.count += 1;
      frames.lines += frame.lines.length;
      const bytes = Buffer.byteLength(JSON.stringify(frame));
      frames.bytes += bytes;
      frames.maxBytes = Math.max(frames.maxBytes, bytes);
      frames.maxLines = Math.max(frames.maxLines, frame.lines.length);
      if (closing && frames.atClose === null) frames.atClose = { lines: frame.lines.length, bytes };
    }
  });

  const cpuStart = process.cpuUsage();
  const wallStart = Date.now();
  await sleep(seconds * 1000);
  if (stopFloodBeforeClose) port.stop();
  const wallMs = Date.now() - wallStart;
  const cpu = process.cpuUsage(cpuStart);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  const stats = session.getStats();

  closing = true;
  const closeStart = now();
  let closeError = null;
  try {
    await service.close(session.id);
  } catch (error) {
    closeError = `${error.code ?? error.name}: ${error.message}`;
  }
  const closeMs = Number((now() - closeStart).toFixed(2));
  unsubscribe();
  port.stop();

  return {
    targetMbPerSecond: Number((bytesPerSecond / 1024 / 1024).toFixed(2)),
    seconds,
    stopFloodBeforeClose,
    closeMode,
    fedMb: Number((port.bytesFed / 1024 / 1024).toFixed(2)),
    rxBufferLines: stats.currentBufferLines,
    rxDroppedLines: stats.droppedLines,
    dataFrames: frames.count,
    framesPerSecond: Number((frames.count / (wallMs / 1000)).toFixed(1)),
    linesPerFrameAvg: frames.count === 0 ? 0 : Math.round(frames.lines / frames.count),
    maxLinesPerFrame: frames.maxLines,
    wireMbPerSecond: Number((frames.bytes / 1024 / 1024 / (wallMs / 1000)).toFixed(2)),
    maxFrameBytes: frames.maxBytes,
    stringifyCpuMsPerSecond: Number((frames.stringifyMs / (wallMs / 1000)).toFixed(1)),
    hostCpuPercent: Number(((cpuMs / wallMs) * 100).toFixed(1)),
    close: {
      totalMs: closeMs,
      transportCloseMs: transportTiming.start === null ? null : Number((transportTiming.end - transportTiming.start).toFixed(2)),
      residualMs: transportTiming.start === null ? null : Number((transportTiming.start - closeStart).toFixed(2)),
      error: closeError,
      firstFrameAfterCloseCalled: frames.atClose,
    },
    port: {
      closeCalledAt: port.closeCalledAt === null ? null : Number(port.closeCalledAt.toFixed(2)),
      destroyCalledAt: port.destroyCalledAt === null ? null : Number(port.destroyCalledAt.toFixed(2)),
      closedAt: port.closedAt === null ? null : Number(port.closedAt.toFixed(2)),
    },
  };
}

const results = [];
results.push(await run({ bytesPerSecond: 0.65 * 1024 * 1024, seconds: 2 }));
console.log(JSON.stringify(results[results.length - 1]));
results.push(await run({ bytesPerSecond: 2.7 * 1024 * 1024, seconds: 2 }));
console.log(JSON.stringify(results[results.length - 1]));
results.push(await run({ bytesPerSecond: 8 * 1024 * 1024, seconds: 2 }));
console.log(JSON.stringify(results[results.length - 1]));
// 对照组：先停掉洪水再关，看「关闭那一刻的洪水」到底占多少时间
results.push(await run({ bytesPerSecond: 8 * 1024 * 1024, seconds: 2, stopFloodBeforeClose: true }));
console.log(JSON.stringify(results[results.length - 1]));

console.log('\n=== summary ===');
console.log(JSON.stringify(results, null, 2));
