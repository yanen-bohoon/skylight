/**
 * 实验 2（临时脚本，只读）：对真实 ESP32（COM18, 303A:1001）测打开/关闭耗时。
 *
 * 边界：不向设备写任何字节。只做 open（生产代码本来就是 dtr/rts=false，不会
 * 复位芯片）→ 观察 → close，然后再用裸 serialport 打开一次，用来判断句柄是否
 * 真的被释放。
 */
import { SerialPort as RealSerialPort } from 'serialport';
import { SerialPortTransport } from '../host/serial-transport.js';

const PATH = process.argv[2] ?? 'COM18';
const BAUD = 115200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function instrument(port) {
  const log = {
    closeCallMs: null,
    closeCallbackMs: null,
    closeEventMs: null,
    destroyMs: null,
    dataEvents: 0,
    errorEvents: [],
  };
  const t0 = () => Number((performance.now() - startedAt).toFixed(1));
  const startedAt = performance.now();

  const originalClose = port.close.bind(port);
  port.close = (callback, disconnectError) => {
    log.closeCallMs = t0();
    return originalClose((error) => {
      log.closeCallbackMs = t0();
      if (typeof callback === 'function') callback(error, disconnectError);
    }, disconnectError);
  };
  const originalDestroy = port.destroy.bind(port);
  port.destroy = (...args) => {
    log.destroyMs = t0();
    return originalDestroy(...args);
  };
  port.on('close', () => {
    log.closeEventMs = t0();
  });
  port.on('data', () => {
    log.dataEvents += 1;
  });
  port.on('error', (error) => {
    log.errorEvents.push(String(error?.message ?? error));
    return undefined;
  });
  return log;
}

async function openAndClose(label) {
  let log = null;
  let port = null;
  const transport = new SerialPortTransport({
    path: PATH,
    baudRate: BAUD,
    dtr: false,
    rts: false,
    portFactory: (options) => {
      port = new RealSerialPort(options);
      log = instrument(port);
      return port;
    },
  });

  const openStart = performance.now();
  await transport.open();
  const openMs = Number((performance.now() - openStart).toFixed(1));
  const fd = port?.port?.fd ?? null;
  const isOpenAfterOpen = port?.isOpen ?? null;

  const closeStart = performance.now();
  let closeError = null;
  try {
    await transport.close();
  } catch (error) {
    closeError = `${error.code ?? error.name}: ${error.message}`;
  }
  const closeMs = Number((performance.now() - closeStart).toFixed(1));

  return {
    label,
    openMs,
    closeMs,
    closeError,
    fd,
    isOpenAfterOpen,
    streamPortGone: port?.port === undefined || port?.port === null,
    log,
  };
}

async function reopenCheck() {
  // 句柄是否真被释放：直接用裸 serialport 再开一次，不依赖产品代码。
  const raw = new RealSerialPort({ path: PATH, baudRate: BAUD, autoOpen: false });
  const started = performance.now();
  const result = await new Promise((resolve) => {
    raw.open((error) => resolve(error ? `error: ${error.message}` : 'ok'));
  });
  const ms = Number((performance.now() - started).toFixed(1));
  if (result === 'ok') {
    await new Promise((resolve) => raw.close(() => resolve()));
  } else {
    try {
      await new Promise((resolve) => raw.close(() => resolve()));
    } catch {
      // 打不开就没有可关的句柄。
    }
  }
  return { result, reopenMs: ms };
}

const portList = await RealSerialPort.list();
const target = portList.find((entry) => entry.path === PATH) ?? null;

const runs = [];
for (let index = 0; index < 3; index += 1) {
  // eslint-disable-next-line no-await-in-loop
  const run = await openAndClose(`run-${index + 1}`);
  // eslint-disable-next-line no-await-in-loop
  run.reopen = await reopenCheck();
  runs.push(run);
  await sleep(150);
}

console.log(JSON.stringify({
  platform: process.platform,
  nodeVersion: process.version,
  device: target,
  baudRate: BAUD,
  note: 'no bytes were written to the device in this experiment',
  runs,
}, null, 2));
