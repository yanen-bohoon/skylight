/**
 * 接收侧实验 2b（临时脚本）：关闭期间入站洪水还会不会继续被处理。
 *
 * 关键问题：`close()` 设了 `#closing` 之后，还在往里灌的 data 事件会不会继续
 * append / 发帧 / 拖住 transport.close()。
 *
 * 做法：让替身驱动的 close 故意慢（300ms / 永不返回），洪水全程不停，统计
 * 「close 开始之后」是否还有 data 帧到达订阅者。
 */
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortTransport } from '../host/serial-transport.js';
import { FakeCdcPort } from './fake-cdc-port.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run({ closeMode, label, closeDelayMs = 300, floodBytesPerSecond = 2 * 1024 * 1024, seconds = 1 }) {
  let port = null;
  const transportTiming = { start: null, end: null };
  const factory = (options) => {
    const transport = new SerialPortTransport({
      ...options,
      portFactory: () => {
        port = new FakeCdcPort({ path: options.path, baudRate: 115200, closeMode, closeDelayMs });
        return port;
      },
    });
    const originalClose = transport.close.bind(transport);
    transport.close = async () => {
      transportTiming.start = Date.now();
      try {
        return await originalClose();
      } finally {
        transportTiming.end = Date.now();
      }
    };
    return transport;
  };

  const service = new SerialLogService({
    createSession: (options) => new SerialSession({ ...options, transportFactory: factory }),
  });
  const session = await service.open({ path: 'COM18', baudRate: 115200 });

  const seen = { before: 0, during: 0, after: 0 };
  let phase = 'before';
  service.subscribe(session.id, (frame) => {
    if (frame.type !== 'data') return;
    seen[phase] += 1;
  });

  // 持续灌包（每 5ms 一批 64 字节包），直到 close 结束再停
  const packet = Buffer.from(`${'x'.repeat(41)}\n`.padEnd(64, 'y'), 'utf8');
  const packetsPerTick = Math.max(1, Math.round(floodBytesPerSecond / 64 / 200));
  const pump = setInterval(() => {
    if (port === null || port.closeCalledAt !== null) return; // 端口关了就不再灌（真实驱动也是读到 close 为止）
    for (let index = 0; index < packetsPerTick; index += 1) port.emit('data', packet);
  }, 5);

  await sleep(seconds * 1000);
  phase = 'during';
  const closeStart = Date.now();
  let closeError = null;
  try {
    await service.close(session.id);
  } catch (error) {
    closeError = `${error.code ?? error.name}: ${error.message}`;
  }
  const closeMs = Date.now() - closeStart;
  phase = 'after';
  clearInterval(pump);
  const linesAtEnd = session.getStats().totalLines;

  return {
    label,
    closeMode,
    floodBytesPerSecond,
    closeMs,
    transportCloseMs: transportTiming.start === null ? null : transportTiming.end - transportTiming.start,
    residualMs: transportTiming.start === null ? null : transportTiming.start - closeStart,
    closeError,
    dataFrames: seen,
    totalLinesReceived: linesAtEnd,
    port: {
      closeCalledAt: port?.closeCalledAt === null ? null : 'set',
      handleReleased: port?.handleReleasedAt !== null,
      pendingBytesAtEnd: port?.pending,
    },
  };
}

console.log(JSON.stringify(await run({ closeMode: 'delay', closeDelayMs: 300, label: 'driver-close-slow-300ms' })));
console.log(JSON.stringify(await run({ closeMode: 'hang', label: 'driver-close-never-returns' })));
