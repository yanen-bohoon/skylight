/**
 * 第四轮（P2 口径瑕疵）实测脚本（不随包发布）。
 * 用法：node _evidence4.mjs <logsDir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { SerialSession } from './host/serial-session.js';
import { SerialLogArchive } from './host/log-archive.js';

const root = process.argv[2] ?? path.join(process.env.TEMP ?? '.', 'dsh-evidence4');
const now = Date.now();
const log = (...args) => console.log(...args);

function fresh(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

class FakeTransport {
  constructor() { this.dataListener = null; }
  async open() {}
  async close() {}
  async write() { return { bytesWritten: 0 }; }
  async setSignals() {}
  pauseReading() { return true; }
  resumeReading() {}
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError() { return () => {}; }
  onClose() { return () => {}; }
  emitData(text) { this.dataListener?.(Buffer.from(text, 'utf8')); }
}

function stuckFs() {
  return {
    mkdir: (target, options) => fsp.mkdir(target, options),
    chmod: (target, mode) => fsp.chmod(target, mode),
    readdir: (target) => fsp.readdir(target),
    stat: (target) => fsp.stat(target),
    lstat: (target) => fsp.lstat(target),
    realpath: (target) => Promise.resolve(fs.realpathSync.native(target)),
    rm: (target, options) => fsp.rm(target, options),
    readFile: (target, options) => fsp.readFile(target, options),
    writeFile: (target, data, options) => fsp.writeFile(target, data, options),
    rename: (from, to) => fsp.rename(from, to),
    exists: (target) => fs.existsSync(target),
    open: async (target, flags, mode) => {
      const handle = await fsp.open(target, flags, mode);
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'write') return () => new Promise(() => {});
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
}

async function attach(archive, session, { sessionId, projectKey }) {
  const writer = await archive.openSession({
    sessionId,
    projectKey,
    kind: 'serial',
    path: 'COM18',
    baudRate: 115200,
    createdAt: now,
    onBackpressure: (stalled) => {
      if (stalled) session.holdReading('log-persist');
      else session.releaseReading('log-persist');
    },
    onFailure: (failure) => session.notePersistFailure(failure, failure?.lostLines ?? 0),
  });
  session.setLinePersister({
    appendLines: (lines) => writer.appendLines(lines),
    stats: () => writer.stats(),
  });
  return writer;
}

async function main() {
  fresh(root);
  log('logs dir =', root);

  // ---- 1) 总账一致：目标消失 ----
  log('--- 总账一致（目标消失）---');
  const archiveA = new SerialLogArchive({ directory: root, compressOnClose: false });
  const transportA = new FakeTransport();
  const sessionA = new SerialSession({ id: 'serial-log-1', path: 'COM18', baudRate: 115200, transport: transportA });
  await sessionA.open();
  const writerA = await attach(archiveA, sessionA, { sessionId: 'serial-log-1', projectKey: 'ev-ledger-target' });
  transportA.emitData('one\ntwo\n');
  await writerA.flush();
  fs.rmSync(writerA.directory, { recursive: true, force: true });
  transportA.emitData('three\n');
  sessionA.flushPendingData();
  log('session.rejectedLines =', sessionA.getPersistenceStats().rejectedLines,
    ' writer.linesLost =', writerA.stats().linesLost,
    ' session.droppedLines =', sessionA.getStats().droppedLines,
    ' 相等 =', sessionA.getPersistenceStats().rejectedLines === writerA.stats().linesLost);
  await sessionA.close();
  writerA.dispose();

  // ---- 2) 总账一致：队列溢出 ----
  log('--- 总账一致（队列溢出）---');
  const archiveB = new SerialLogArchive({
    directory: root,
    fileSystem: stuckFs(),
    drainTimeoutMs: 1000,
    compressOnClose: false,
  });
  const transportB = new FakeTransport();
  const sessionB = new SerialSession({ id: 'serial-log-1', path: 'COM18', baudRate: 115200, transport: transportB });
  await sessionB.open();
  const writerB = await attach(archiveB, sessionB, { sessionId: 'serial-log-1', projectKey: 'ev-ledger-overflow' });
  let rounds = 0;
  for (; rounds < 80; rounds += 1) {
    let chunk = '';
    for (let index = 0; index < 2000; index += 1) chunk += `fill-${rounds}-${index}-${'q'.repeat(60)}\n`;
    transportB.emitData(chunk);
    if (writerB.stats().linesRejected > 0) break;
  }
  const statsB = writerB.stats();
  log('灌了', rounds + 1, '批后：session.rejectedLines =', sessionB.getPersistenceStats().rejectedLines,
    ' writer.linesLost =', statsB.linesLost,
    ' writer.linesRejected =', statsB.linesRejected,
    ' 相等 =', sessionB.getPersistenceStats().rejectedLines === statsB.linesLost);
  await sessionB.close();
  writerB.dispose();

  // ---- 3) flush 超时 details ----
  log('--- flush 超时 details ---');
  const archiveC = new SerialLogArchive({
    directory: root,
    fileSystem: stuckFs(),
    drainTimeoutMs: 1000,
    compressOnClose: false,
  });
  const writerC = await archiveC.openSession({ sessionId: 'stuck-c', projectKey: 'ev-timeout', kind: 'serial' });
  writerC.appendLines([
    { text: 'never-1', hostTime: now },
    { text: 'never-2', hostTime: now },
    { text: 'never-3', hostTime: now },
  ]);
  const started = Date.now();
  const error = await writerC.flush().then(() => null, (thrown) => thrown);
  log('error.code =', error?.code, ' details =', JSON.stringify(error?.details),
    ' 耗时 =', Date.now() - started, 'ms  writer.linesLost =', writerC.stats().linesLost);
  writerC.dispose();

  // ---- 4) 小页 ----
  log('--- 小页（maxBytes=16，一行 200 B）---');
  const archiveD = new SerialLogArchive({ directory: root, compressOnClose: false });
  const writerD = await archiveD.openSession({ sessionId: 'short-d', projectKey: 'ev-short', kind: 'serial' });
  writerD.appendLines([
    { text: 'A'.repeat(200), hostTime: now },
    { text: 'B'.repeat(200), hostTime: now },
  ]);
  await writerD.close();
  const firstLineBytes = fs.readFileSync(writerD.filePath, 'utf8').split('\n')[0].length + 1;
  const pageD = await archiveD.read({ projectKey: 'ev-short', sessionId: 'short-d', offsetBytes: 0, maxBytes: 16 });
  const pageBytes = Buffer.from(pageD.bytes, 'base64');
  log('maxBytes=16 返回字节 =', pageBytes.length, ' 一行字节 =', firstLineBytes,
    ' 等于一行 =', pageBytes.length === firstLineBytes,
    ' nextOffsetBytes =', pageD.nextOffsetBytes,
    ' 是否 64 KiB =', pageBytes.length >= 65536);
  const secondD = await archiveD.read({
    projectKey: 'ev-short',
    sessionId: 'short-d',
    offsetBytes: pageD.nextOffsetBytes,
    maxBytes: 16,
  });
  log('第二页字节 =', Buffer.from(secondD.bytes, 'base64').length, ' eof =', secondD.eof);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
