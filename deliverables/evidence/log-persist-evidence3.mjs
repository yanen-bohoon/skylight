/**
 * 第三轮（owner 定值 + P1-5/6/7）实测脚本（不随包发布）。
 * 用法：node _evidence3.mjs <logsDir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import {
  SerialLogArchive,
  DEFAULT_MAX_PROJECT_BYTES,
  MAX_PERSIST_QUEUE_BYTES,
  resolveLogArchiveSettings,
} from './host/log-archive.js';
import { createSerialLogRpcHandler } from './host/rpc.js';

const root = process.argv[2] ?? path.join(process.env.TEMP ?? '.', 'dsh-evidence3');
const DAY = 86400000;
const now = Date.now();
const log = (...args) => console.log(...args);

function fresh(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

async function seed(archive, { sessionId, projectKey, ageDays = 0, lines = 3, text = null }) {
  const writer = await archive.openSession({
    sessionId,
    projectKey,
    kind: 'serial',
    path: 'COM18',
    baudRate: 115200,
    createdAt: now - ageDays * DAY,
  });
  for (let index = 0; index < lines; index += 1) {
    writer.appendLines([{ text: text === null ? `${sessionId}-${index}` : text(index), hostTime: now - ageDays * DAY }]);
  }
  await writer.close();
  if (ageDays > 0) {
    const metaPath = path.join(writer.directory, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    fs.writeFileSync(metaPath, `${JSON.stringify({ ...meta, closedAt: now - ageDays * DAY })}\n`);
    const when = new Date(now - ageDays * DAY);
    await fsp.utimes(writer.directory, when, when);
  }
  return writer.directory;
}

function dirBytes(dir) {
  return fs.readdirSync(dir)
    .filter((name) => fs.statSync(path.join(dir, name)).isFile())
    .map((name) => ({ name, bytes: fs.statSync(path.join(dir, name)).size }));
}

function totalOf(dir) {
  return dirBytes(dir).reduce((sum, file) => sum + file.bytes, 0);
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

async function main() {
  fresh(root);
  log('logs dir =', root);

  // ---- 0) 默认值 ----
  const settings = resolveLogArchiveSettings({});
  log('--- 默认值 ---');
  log(JSON.stringify(settings));
  log('DEFAULT_MAX_PROJECT_BYTES =', DEFAULT_MAX_PROJECT_BYTES, `(=${(DEFAULT_MAX_PROJECT_BYTES / 1024 ** 3).toFixed(2)} GiB)`);
  log('MAX_PERSIST_QUEUE_BYTES =', MAX_PERSIST_QUEUE_BYTES);
  log('别名 env DSH_SERIAL_LOG_PROJECT_MAX_BYTES 也认 =',
    resolveLogArchiveSettings({ DSH_SERIAL_LOG_PROJECT_MAX_BYTES: '1024' }).maxProjectBytes);

  // ---- 1) 2 GiB 怎么计量 ----
  log('--- 2 GiB 计量口径 ---');
  const measure = new SerialLogArchive({ directory: root, compressOnClose: true });
  // 走 closeSession 才会收尾压缩；seed() 用的是 writer.close()，不会压缩。
  const closedWriter = await measure.openSession({
    sessionId: 'm-closed',
    projectKey: 'ev-measure',
    kind: 'serial',
    createdAt: now,
  });
  closedWriter.appendLines(Array.from({ length: 2000 }, (_, index) => ({
    text: `I (${index}) wifi: state: run -> init (${index % 7}), rssi ${-40 - (index % 30)} dBm`,
    hostTime: now,
  })));
  await closedWriter.flush();
  const uncompressedBytes = fs.statSync(closedWriter.filePath).size;
  await measure.closeSession('m-closed');
  const closed = closedWriter.directory;
  const live = await measure.openSession({ sessionId: 'm-live', projectKey: 'ev-measure', kind: 'serial' });
  live.appendLines(Array.from({ length: 200 }, (_, index) => ({ text: `live-${index}`, hostTime: now })));
  await live.flush();
  const projectDir = measure.projectDirectory('ev-measure');
  const foreign = path.join(projectDir, 'not-ours');
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, 'other.bin'), Buffer.alloc(4096, 1));
  log('压缩前的体积 =', uncompressedBytes, '  压缩后的会话目录文件 =', JSON.stringify(dirBytes(closed)));
  log('进行中的会话目录文件 =', JSON.stringify(dirBytes(live.directory)));
  log('项目目录里的「别人家」目录（不计入、不会被删）=', JSON.stringify(dirBytes(foreign)));
  const pruneMeasure = await measure.prune({ projectKey: 'ev-measure', days: 30, dryRun: true });
  log('prune 统计的 projectBytes =', pruneMeasure.projectBytes,
    '= 本模块两个会话目录之和 =', totalOf(closed) + totalOf(live.directory));
  log('（所以：只算本项目下本模块创建会话目录里的直接文件，按磁盘实际大小——压缩后就是压缩后大小）');
  await measure.closeSession('m-live');

  // ---- 2) 两层淘汰：先触发者 ----
  log('--- 两层（3 天 + 2 GiB）谁先触发 ---');
  const two = new SerialLogArchive({ directory: root, compressOnClose: false });
  const aOld = await seed(two, { sessionId: 'a-old', projectKey: 'ev-two', ageDays: 5, lines: 4 });
  const aFresh = await seed(two, { sessionId: 'a-fresh', projectKey: 'ev-two', ageDays: 1, lines: 4 });
  const scenarioA = await two.prune({ projectKey: 'ev-two', days: 3, maxBytes: DEFAULT_MAX_PROJECT_BYTES });
  log('场景 A（都没超容量，有一个 5 天前）→', JSON.stringify({
    deleted: scenarioA.deleted, evicted: scenarioA.evicted, keptRetained: scenarioA.keptRetained,
  }), '4 天前那个还在 =', fs.existsSync(aOld), '1 天前那个还在 =', fs.existsSync(aFresh));

  const b1 = await seed(two, { sessionId: 'b-2d', projectKey: 'ev-two', ageDays: 2, lines: 8 });
  const b2 = await seed(two, { sessionId: 'b-1d', projectKey: 'ev-two', ageDays: 1, lines: 8 });
  const totalBytes = totalOf(aFresh) + totalOf(b1) + totalOf(b2);
  const scenarioB = await two.prune({ projectKey: 'ev-two', days: 3, maxBytes: totalBytes - totalOf(b1) });
  log('场景 B（都在 3 天内，容量不够）→', JSON.stringify({
    deleted: scenarioB.deleted, evicted: scenarioB.evicted, projectBytes: scenarioB.projectBytes,
    capacityBytes: scenarioB.capacityBytes,
  }), '最旧的 b-2d 被淘汰 =', !fs.existsSync(b1), '更新的 b-1d 还在 =', fs.existsSync(b2));

  const cOld = await seed(two, { sessionId: 'c-30d', projectKey: 'ev-two', ageDays: 30, lines: 8 });
  const daysOff = await two.prune({ projectKey: 'ev-two', days: 0 });
  const capacityOn = await two.prune({ projectKey: 'ev-two', days: 0, maxBytes: 1 });
  log('场景 C（days=0）→ 按天删 =', daysOff.deleted, '；容量仍生效 → evicted =', capacityOn.evicted,
    '，30 天前那个还在吗 =', fs.existsSync(cOld));

  // ---- 3) 坏行计数（P1-7）----
  log('--- 坏行（P1-7）---');
  const bad = new SerialLogArchive({ directory: root, compressOnClose: false });
  const badDir = await seed(bad, { sessionId: 'bad-1', projectKey: 'ev-bad', lines: 20 });
  const badFile = path.join(badDir, 'lines.ndjson');
  const rows = fs.readFileSync(badFile, 'utf8').split('\n');
  rows.pop();
  rows.splice(10, 0, '{"t":1,"s":"rx","x":"torn\0garbage');
  fs.writeFileSync(badFile, `${rows.join('\n')}\n`);
  let offset = 0;
  let badLines = 0;
  let pages = 0;
  const good = [];
  for (;;) {
    const page = await bad.read({ projectKey: 'ev-bad', sessionId: 'bad-1', offsetBytes: offset, maxBytes: 256 });
    badLines += page.badLines;
    good.push(Buffer.from(page.bytes, 'base64'));
    offset = page.nextOffsetBytes;
    pages += 1;
    if (page.eof) break;
  }
  const goodText = Buffer.concat(good).toString('utf8');
  log('badLines =', badLines, '页数 =', pages, '好行 =', goodText.split('\n').filter((row) => row !== '').length,
    '返回字节 =', goodText.length, '文件字节 =', fs.statSync(badFile).size,
    '前后行都在 =', goodText.includes('bad-1-9') && goodText.includes('bad-1-10'));

  // ---- 4) 排空超时与队列硬上限（P1-5）----
  log('--- 排空超时 + 队列硬上限（P1-5）---');
  const stuck = new SerialLogArchive({
    directory: root,
    fileSystem: stuckFs(),
    drainTimeoutMs: 1000,
    compressOnClose: false,
  });
  const slow = await stuck.openSession({ sessionId: 'stuck-1', projectKey: 'ev-stuck', kind: 'serial' });
  slow.appendLines([{ text: 'never-written', hostTime: now }]);
  const started = Date.now();
  const flushError = await slow.flush().then(() => null, (error) => error);
  log('flush 超时 =', flushError?.code, '耗时 =', Date.now() - started, 'ms', 'linesLost =', slow.stats().linesLost);
  const closedStats = await stuck.closeSession('stuck-1');
  log('close 结果：drainTimedOut =', closedStats.drainTimedOut, 'failed.code =', closedStats.failed?.code,
    'linesLost =', closedStats.linesLost);

  const overflow = [];
  const capped = await new SerialLogArchive({
    directory: root,
    fileSystem: stuckFs(),
    drainTimeoutMs: 1000,
    compressOnClose: false,
  }).openSession({
    sessionId: 'cap-1',
    projectKey: 'ev-cap3',
    kind: 'serial',
    onFailure: (failure) => overflow.push(failure),
  });
  let rejected = 0;
  let rounds = 0;
  while (rejected === 0 && rounds < 80) {
    rounds += 1;
    rejected = capped.appendLines(Array.from({ length: 2000 }, (_, index) => ({
      text: `fill-${rounds}-${index}-${'q'.repeat(60)}`,
      hostTime: now,
    }))).rejected;
  }
  const capStats = capped.stats();
  log('队列到顶：rejected =', rejected, 'queuedBytes =', capStats.queuedBytes, '≤ maxQueuedBytes =', capStats.maxQueuedBytes,
    'linesLost =', capStats.linesLost, '溢出告警条数 =', overflow.filter((item) => item.code === 'logs/queue-overflow').length);
  capped.dispose();

  // ---- 5) 作用域（P1-6）----
  log('--- 作用域（P1-6）---');
  const scoped = new SerialLogArchive({ directory: root, compressOnClose: false });
  const scopedDir = await seed(scoped, { sessionId: 's-1', projectKey: 'ev-real', ageDays: 6 });
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => [] },
    logArchive: scoped,
    resolveCallerScope: (id) => (id === 'dsh-real' ? 'ev-real' : null),
  });
  for (const [label, payload] of [
    ['没有 dshSessionId', { sessionId: 's-1', projectKey: 'ev-real' }],
    ['伪造 projectKey', { dshSessionId: 'dsh-real', projectKey: 'someone-elses-project' }],
    ['推不出项目', { dshSessionId: 'dsh-nobody' }],
  ]) {
    const result = await handler('logs/prune', payload);
    log(`${label} ->`, result.ok, result.error?.code, JSON.stringify(result.error?.details ?? null));
  }
  log('目录还在 =', fs.existsSync(scopedDir));

  // ---- 6) README 里「崩溃最多丢最近 1 秒」原文 ----
  log('--- README 原文（崩溃最多丢最近 1 秒）---');
  const readme = fs.readFileSync('README.md', 'utf8').split('\n');
  for (const line of readme) {
    if (line.includes('崩溃最多丢最近 1 秒') || line.includes('logDrainTimeoutMs') || line.includes('logMaxProjectBytes')) {
      log(line.trim().slice(0, 200));
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
