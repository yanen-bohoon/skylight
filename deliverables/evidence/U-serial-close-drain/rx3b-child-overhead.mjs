import { EventEmitter } from 'node:events';
import { ChildProcessSerialTransport } from '../host/serial-transport.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function makeWorker({ dataPerSecond = 0, exitDelayMs = 0 }) {
  const child = new EventEmitter();
  child.pid = 1; child.sent = [];
  let closed = false;
  const batchBytes = 64 * 1024;
  const payload = 'z'.repeat(batchBytes);
  let timer = null;
  if (dataPerSecond > 0) {
    const perTick = Math.max(1, Math.round(dataPerSecond / batchBytes / 62.5));
    timer = setInterval(() => { if (closed) return; for (let i = 0; i < perTick; i += 1) child.emit('message', { type: 'data', chunk: payload, encoding: 'utf8' }); }, 16);
    timer.unref?.();
  }
  child.send = (m) => {
    child.sent.push(m);
    if (m?.type === 'close') { closed = true; setTimeout(() => { child.emit('message', { type: 'closed' }); child.emit('exit', 0, null); child.emit('close', 0, null); if (timer) clearInterval(timer); }, exitDelayMs); }
    return true;
  };
  child.kill = () => { setTimeout(() => { child.emit('exit', null, 'SIGTERM'); child.emit('close', null, 'SIGTERM'); }, 20); return true; };
  child.stop = () => timer && clearInterval(timer);
  return child;
}
for (const cfg of [{ dataPerSecond: 0, label: 'no-flood' }, { dataPerSecond: 256 * 1024, label: '256KB/s' }, { dataPerSecond: 4 * 1024 * 1024, label: '4MB/s' }]) {
  const child = makeWorker({ dataPerSecond: cfg.dataPerSecond });
  const transport = new ChildProcessSerialTransport({ path: 'COM18', baudRate: 115200, forkImpl: () => child, workerPath: 'fake.js' });
  const p = transport.open();
  setTimeout(() => child.emit('message', { type: 'open' }), 5);
  await p;
  let bytes = 0; transport.onData((c) => { bytes += c.length; });
  await sleep(800);
  const t0 = Date.now();
  await transport.close();
  console.log(JSON.stringify({ label: cfg.label, closeMs: Date.now() - t0, mbReceived: Number((bytes/1048576).toFixed(2)) }));
  child.stop();
}
