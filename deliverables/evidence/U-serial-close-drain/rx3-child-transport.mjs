/**
 * 接收侧实验 3（临时脚本）：子进程传输（ChildProcessSerialTransport）在洪水下关闭要多久。
 *
 * 用真实 ChildProcessSerialTransport，只把 fork 换成假子进程：它会像 serial-worker
 * 一样通过 IPC 持续推 data（16ms / 64KB 批），并在收到 {type:'close'} 后按参数
 * 决定多久退出 / 是否退出。用于回答：关闭是不是要等一个被数据淹的 worker 退出。
 */
import { EventEmitter } from 'node:events';
import { ChildProcessSerialTransport } from '../host/serial-transport.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createFakeWorker({ exitAfterReceiveCloseMs = 0, neverExit = false, dataPerSecond = 4 * 1024 * 1024, stopFloodOnClose = true }) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.sent = [];
  let timer = null;
  let closed = false;

  const batchBytes = 64 * 1024;
  const intervalMs = 16;
  const batchesPerTick = Math.max(1, Math.round(dataPerSecond / batchBytes / (1000 / intervalMs)));
  const payload = 'z'.repeat(batchBytes);
  timer = setInterval(() => {
    if (closed && stopFloodOnClose) return;
    for (let index = 0; index < batchesPerTick; index += 1) {
      child.emit('message', { type: 'data', chunk: payload, encoding: 'utf8' });
    }
  }, intervalMs);
  timer.unref?.();

  child.send = (message) => {
    child.sent.push(message);
    if (message?.type === 'close') {
      closed = true;
      child.closeReceivedAt = Date.now();
      if (neverExit) return true;
      setTimeout(() => {
        child.emit('message', { type: 'closed' });
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
        clearInterval(timer);
      }, exitAfterReceiveCloseMs);
    }
    return true;
  };
  child.kill = () => {
    child.killed = true;
    child.killedAt = Date.now();
    // 真实 worker 被 SIGTERM/SIGKILL 后退出；这里模拟"杀得掉"
    setTimeout(() => {
      clearInterval(timer);
      child.emit('exit', null, 'SIGTERM');
      child.emit('close', null, 'SIGTERM');
    }, 20);
    return true;
  };
  child.stop = () => clearInterval(timer);
  return child;
}

async function run({ label, exitAfterReceiveCloseMs = 0, neverExit = false, dataPerSecond = 4 * 1024 * 1024, closeTimeoutMs = 1000, forceKillTimeoutMs = 4000 }) {
  const child = createFakeWorker({ exitAfterReceiveCloseMs, neverExit, dataPerSecond });
  const transport = new ChildProcessSerialTransport({
    path: 'COM18',
    baudRate: 115200,
    closeTimeoutMs,
    forceKillTimeoutMs,
    forkImpl: () => child,
    workerPath: 'fake-worker.js',
  });

  // transport.open() 等子进程回 {type:'open'}
  const openPromise = transport.open();
  setTimeout(() => child.emit('message', { type: 'open' }), 5);
  await openPromise;

  let bytes = 0;
  let chunks = 0;
  transport.onData((chunk) => {
    bytes += chunk.length;
    chunks += 1;
  });

  await sleep(800); // 让洪水把父进程喂起来

  const closeStart = Date.now();
  let closeError = null;
  try {
    await transport.close();
  } catch (error) {
    closeError = `${error.code ?? error.name}: ${error.message}`;
  }
  const closeMs = Date.now() - closeStart;
  child.stop();

  return {
    label,
    exitAfterReceiveCloseMs,
    neverExit,
    dataMbPerSecond: Number((dataPerSecond / 1024 / 1024).toFixed(2)),
    floodMbReceived: Number((bytes / 1024 / 1024).toFixed(2)),
    ipcMessagesReceived: chunks,
    closeMs,
    closeError,
    childKilled: child.killed === true,
    closeMessageSent: child.sent.some((message) => message.type === 'close'),
    closeWaitedOnExitMs: child.closeReceivedAt === undefined ? null : closeMs,
  };
}

console.log(JSON.stringify(await run({ label: 'worker-exits-immediately', exitAfterReceiveCloseMs: 0 })));
console.log(JSON.stringify(await run({ label: 'worker-exits-after-300ms', exitAfterReceiveCloseMs: 300 })));
console.log(JSON.stringify(await run({ label: 'worker-exits-after-1500ms', exitAfterReceiveCloseMs: 1500 })));
console.log(JSON.stringify(await run({ label: 'worker-never-exits', neverExit: true })));
console.log(JSON.stringify(await run({ label: 'worker-never-exits-idle-flood', neverExit: true, dataPerSecond: 64 * 1024 })));
