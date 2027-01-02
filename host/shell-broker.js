import { fileURLToPath } from 'node:url';
import { launchProductShell } from './bench-shell-pipe.js';

// The broker has no other process launch path. The native launcher uses a job,
// an explicit handle list, a suspended identity check and a child-process ban.
const root = fileURLToPath(new URL('../', import.meta.url)).slice(0, -1);
const child = launchProductShell(root);
let closed = false;
let timer;
function close() {
  if (closed) return;
  closed = true;
  clearInterval(timer);
  const ok = child.dispose();
  process.exit(ok ? 0 : 1);
}
process.on('disconnect', close);
process.on('uncaughtException', close);
process.on('unhandledRejection', close);
const limit = 1024 * 1024;
function reader(stop) {
  let pending = Buffer.alloc(0);
  return () => {
    const bytes = child.readChunk(stop);
    if (!bytes) return;
    pending = Buffer.concat([pending, bytes]);
    while (pending.length >= 4) {
      const size = pending.readUInt32LE();
      if (!size || size > (stop ? 1024 : limit)) return close();
      if (pending.length < size + 4) break;
      const body = new TextDecoder('utf8', { fatal: true }).decode(pending.subarray(4, size + 4));
      pending = pending.subarray(size + 4);
      if (!process.send({ stop, body })) return close();
    }
  };
}
const urgent = reader(true);
const normal = reader(false);
let writing = Promise.resolve();
let queued = 0;
process.on('message', message => {
  if (message === null) return close();
  const data = Buffer.from(JSON.stringify(message));
  if (data.length > limit || ++queued > 16) return close();
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  writing = writing.then(() => child.send(Buffer.concat([header, data]))).then(() => { queued--; }).catch(close);
});
process.send({ pid: child.pid });
child.resume();
timer = setInterval(() => {
  if (child.status()) return close();
  urgent();
  if (!closed) normal();
}, 5);
