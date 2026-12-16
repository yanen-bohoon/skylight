/**
 * 接收侧实验 1（临时脚本，只读）：真实串口 COM18 上到底有没有数据在灌，
 * 以及「正在读的时候关端口」需要多久。
 *
 * 边界：只读，绝不 write。生产 open 参数（dtr/rts=false）不会复位设备。
 */
import { SerialPort } from 'serialport';
import { SerialPortTransport } from '../host/serial-transport.js';

const PATH = process.argv[2] ?? 'COM18';
const BAUD = Number(process.argv[3] ?? 115200);
const LISTEN_MS = Number(process.argv[4] ?? 2000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let log = null;
let port = null;
const transport = new SerialPortTransport({
  path: PATH,
  baudRate: BAUD,
  dtr: false,
  rts: false,
  portFactory: (options) => {
    port = new SerialPort(options);
    log = { closeCallMs: null, closeCallbackMs: null, closeEventMs: null, destroyMs: null, dataEvents: 0 };
    const startedAt = performance.now();
    const t = () => Number((performance.now() - startedAt).toFixed(1));
    const originalClose = port.close.bind(port);
    port.close = (callback, disconnectError) => {
      log.closeCallMs = t();
      return originalClose((error) => {
        log.closeCallbackMs = t();
        if (typeof callback === 'function') callback(error, disconnectError);
      }, disconnectError);
    };
    const originalDestroy = port.destroy.bind(port);
    port.destroy = (...args) => {
      log.destroyMs = t();
      return originalDestroy(...args);
    };
    port.on('close', () => { log.closeEventMs = t(); });
    port.on('error', () => {});
    return port;
  },
});

const openStart = performance.now();
await transport.open();
const openMs = Number((performance.now() - openStart).toFixed(1));

let bytes = 0;
let chunks = 0;
let maxChunk = 0;
let lines = 0;
const unsub = transport.onData((chunk) => {
  bytes += chunk.length;
  chunks += 1;
  maxChunk = Math.max(maxChunk, chunk.length);
  for (let index = 0; index < chunk.length; index += 1) if (chunk[index] === 0x0a) lines += 1;
});

const listenStart = performance.now();
await sleep(LISTEN_MS);
const listenMs = performance.now() - listenStart;

// 关键场景：读循环正挂着一个未完成的 ReadFileEx 时关端口
const closeStart = performance.now();
let closeError = null;
try {
  await transport.close();
} catch (error) {
  closeError = `${error.code ?? error.name}: ${error.message}`;
}
const closeMs = Number((performance.now() - closeStart).toFixed(1));
unsub();

// 句柄释放了吗
const second = new SerialPort({ path: PATH, baudRate: BAUD, autoOpen: false });
const reopen = await new Promise((resolve) => {
  const started = performance.now();
  second.open((error) => {
    if (error) {
      resolve({ ok: false, ms: Number((performance.now() - started).toFixed(1)), error: error.message });
      return;
    }
    second.close(() => resolve({ ok: true, ms: Number((performance.now() - started).toFixed(1)) }));
  });
});

console.log(JSON.stringify({
  path: PATH,
  baudRate: BAUD,
  writes: 0,
  openMs,
  listenMs: Math.round(listenMs),
  rx: {
    bytes,
    chunks,
    maxChunk,
    lines,
    bytesPerSecond: Math.round(bytes / (listenMs / 1000)),
    chunksPerSecond: Number((chunks / (listenMs / 1000)).toFixed(1)),
  },
  closeDuringRead: { closeMs, closeError, log },
  reopen,
}, null, 2));
process.exit(0);
