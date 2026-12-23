import { EventEmitter } from 'node:events';
import { ChildProcessSerialTransport } from '../host/serial-transport.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function makeWorker() {
  const child = new EventEmitter();
  child.pid = 1; child.sent = []; child.trace = [];
  child.send = (m) => {
    child.sent.push(m);
    child.trace.push(['send', m?.type, Date.now()]);
    if (m?.type === 'close') setTimeout(() => { child.trace.push(['exit-emit', null, Date.now()]); child.emit('message', { type: 'closed' }); child.emit('exit', 0, null); child.emit('close', 0, null); }, 0);
    return true;
  };
  child.kill = (sig) => { child.trace.push(['kill', sig, Date.now()]); setTimeout(() => { child.emit('exit', null, sig); child.emit('close', null, sig); }, 20); return true; };
  return child;
}
for (const cfg of [{ label: 'default-forceKill', forceKill: undefined }, { label: 'noop-forceKill', forceKill: async () => {} }]) {
  const child = makeWorker();
  const t = new ChildProcessSerialTransport({ path: 'COM18', baudRate: 115200, forkImpl: () => child, workerPath: 'fake.js', forceKill: cfg.forceKill });
  const p = t.open(); setTimeout(() => child.emit('message', { type: 'open' }), 5); await p;
  await sleep(100);
  const t0 = Date.now();
  await t.close();
  const ms = Date.now() - t0;
  const rel = child.trace.map(([k, a, at]) => [k, a, at - t0]);
  console.log(JSON.stringify({ label: cfg.label, closeMs: ms, trace: rel }));
}
