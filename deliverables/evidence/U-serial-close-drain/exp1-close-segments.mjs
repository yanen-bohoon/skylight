/**
 * 实验 1（临时脚本）：在「大量写入进行中」调 session/close，分段计时。
 *
 * 用真实 SerialService + 真实 SerialSession + 真实 SerialPortTransport，
 * 只把最底层的 SerialPort 换成 FakeCdcPort（见 fake-cdc-port.mjs）。
 * 这样测到的是产品代码本身的分段耗时，替身只负责扮演驱动。
 */
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortTransport } from '../host/serial-transport.js';
import { FakeCdcPort } from './fake-cdc-port.mjs';

const BAUD = 115200;
const BYTES_PER_SECOND = BAUD / 10;
const HANDLE_WAIT_CAP_MS = 40000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHandleRelease(port, capMs) {
  const started = Date.now();
  while (port.handleReleasedAt === null && Date.now() - started < capMs) {
    await sleep(20);
  }
  return port.handleReleasedAt === null ? null : Date.now() - started;
}

async function run({ closeMode, backlogBytes, rxFloodBytes = 0 }) {
  let port = null;
  const transportTiming = { start: null, end: null };
  const factory = (options) => {
    const transport = new SerialPortTransport({
      ...options,
      portFactory: () => {
        port = new FakeCdcPort({ path: options.path, baudRate: BAUD, closeMode });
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
  const session = await service.open({ path: 'COM18', baudRate: BAUD });

  let writeMs = null;
  if (backlogBytes > 0) {
    const payload = Buffer.alloc(backlogBytes, 0x41); // 不含换行，避免 TX 行切分干扰计时
    const writeStart = Date.now();
    await service.write(session.id, payload);
    writeMs = Date.now() - writeStart;
    await sleep(300); // 让一部分字节进入"驱动在吐"的状态
  }

  let flushMs = 0;
  if (rxFloodBytes > 0) {
    // 制造一行未结束的接收数据，让 close() 的 #flush 处理一大批未成行的字节
    port.emit('data', Buffer.alloc(rxFloodBytes, 0x42));
    const flushStart = Date.now();
    session.flushPendingData();
    flushMs = Date.now() - flushStart;
  }

  const closeStart = Date.now();
  let closeError = null;
  try {
    await service.close(session.id);
  } catch (error) {
    closeError = `${error.code ?? error.name}: ${error.message}`;
  }
  const closeMs = Date.now() - closeStart;

  const pendingAtClose = port.pending;
  const handleReleaseMs = await waitForHandleRelease(port, HANDLE_WAIT_CAP_MS);

  return {
    closeMode,
    backlogBytes,
    rxFloodBytes,
    writeMs,
    flushMs,
    closeMs,
    sessionBookkeepingMs: transportTiming.start === null ? null : transportTiming.start - closeStart,
    transportCloseMs: transportTiming.start === null ? null : transportTiming.end - transportTiming.start,
    closeError,
    pendingBytesAtClose: pendingAtClose,
    physicalDrainRemainingMs: Math.round(pendingAtClose / BYTES_PER_SECOND * 1000),
    handleReleasedAfterMs: handleReleaseMs,
    port: port.timeline(closeStart),
  };
}

const plan = [
  { closeMode: 'cancel-close', backlogBytes: 0 },
  { closeMode: 'cancel-close', backlogBytes: 8 * 1024 },
  { closeMode: 'cancel-close', backlogBytes: 256 * 1024 },
  { closeMode: 'wait-tx', backlogBytes: 0 },
  { closeMode: 'wait-tx', backlogBytes: 8 * 1024 },
  { closeMode: 'wait-tx', backlogBytes: 64 * 1024 },
  { closeMode: 'hang', backlogBytes: 0 },
  { closeMode: 'hang', backlogBytes: 8 * 1024 },
  { closeMode: 'hang', backlogBytes: 64 * 1024 },
  { closeMode: 'cancel-close', backlogBytes: 0, rxFloodBytes: 256 * 1024 },
];

const results = [];
for (const item of plan) {
  // eslint-disable-next-line no-await-in-loop
  results.push(await run(item));
  console.log(JSON.stringify(results[results.length - 1]));
}

console.log('\n=== summary ===');
console.log(JSON.stringify({
  baudRate: BAUD,
  bytesPerSecond: BYTES_PER_SECOND,
  drainOf: {
    '8KiB': Math.round(8192 / BYTES_PER_SECOND * 1000),
    '64KiB': Math.round(65536 / BYTES_PER_SECOND * 1000),
    '256KiB': Math.round(262144 / BYTES_PER_SECOND * 1000),
  },
  results,
}, null, 2));
