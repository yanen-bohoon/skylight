/**
 * P2 口径定点确认：独立实测脚本（与开发者 evidence4 不同源，自带断言）。
 * 用法：node p2verify.mjs <repoRoot> <scratchDir>
 * 只往 scratchDir 写盘；仓库源码只读。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(process.argv[2] ?? '.');
const scratch = path.resolve(process.argv[3] ?? path.join(os.tmpdir(), 'dsh-p2verify-scratch'));
const load = (rel) => import(pathToFileURL(path.join(repo, rel)).href);

const { SerialSession } = await load('host/serial-session.js');
const { SerialLogArchive, resolveLogArchiveSettings } = await load('host/log-archive.js');

const FIXED_NOW = Date.parse('2025-03-10T08:00:00.000Z');
const out = [];
const log = (line = '') => { out.push(line); console.log(line); };
const results = [];

function check(id, ok, detail) {
  results.push({ id, ok, detail });
  log(`  [${ok ? 'PASS' : 'FAIL'}] ${id}${detail ? ` — ${detail}` : ''}`);
}

function fresh(label) {
  const dir = path.join(scratch, label);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

class FakeTransport {
  constructor() { this.dataListener = null; this.paused = false; }
  async open() {}
  async close() {}
  async write() { return { bytesWritten: 0 }; }
  async setSignals() {}
  pauseReading() { this.paused = true; return true; }
  resumeReading() { this.paused = false; }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError() { return () => {}; }
  onClose() { return () => {}; }
  emitData(text) { this.dataListener?.(Buffer.from(text, 'utf8')); }
}

function baseLogFs() {
  return {
    mkdir: (t, o) => fsp.mkdir(t, o),
    chmod: (t, m) => fsp.chmod(t, m),
    readdir: (t) => fsp.readdir(t),
    stat: (t) => fsp.stat(t),
    lstat: (t) => fsp.lstat(t),
    realpath: (t) => Promise.resolve(fs.realpathSync.native(t)),
    rm: (t, o) => fsp.rm(t, o),
    readFile: (t, o) => fsp.readFile(t, o),
    writeFile: (t, d, o) => fsp.writeFile(t, d, o),
    rename: (a, b) => fsp.rename(a, b),
    open: (t, f, m) => fsp.open(t, f, m),
    exists: (t) => fs.existsSync(t),
  };
}

function wrapWrites(fileSystem, makeWrite) {
  const open = fileSystem.open;
  return {
    ...fileSystem,
    open: async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'write') return makeWrite((...args) => object.write(...args));
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
}

const stuckFs = () => wrapWrites(baseLogFs(), () => () => new Promise(() => {}));

async function attach(archive, session, { sessionId, projectKey }) {
  const writer = await archive.openSession({
    sessionId, projectKey, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: FIXED_NOW,
    onBackpressure: (stalled) => {
      if (stalled === true) session.holdReading('log-persist');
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

// ============ P2-1 场景 A：目标消失 ============
log('=== P2-1 场景 A：目标消失（2 行落盘 → 删目录 → 再写 1 行）===');
{
  const dir = fresh('p21-a');
  const archive = new SerialLogArchive({ directory: dir, now: () => FIXED_NOW, compressOnClose: false });
  const transport = new FakeTransport();
  const session = new SerialSession({ id: 'serial-log-1', path: 'COM18', baudRate: 115200, transport });
  await session.open();
  const writer = await attach(archive, session, { sessionId: 'serial-log-1', projectKey: 'proj-p21a' });
  transport.emitData('one\ntwo\n');
  await writer.flush();
  const before = writer.stats();
  fs.rmSync(writer.directory, { recursive: true, force: true });
  transport.emitData('three\n');
  session.flushPendingData();
  const p = session.getPersistenceStats();
  const w = writer.stats();
  log(`  写入器（删目录前）：linesAccepted=${before.linesAccepted} linesPersisted=${before.linesPersisted} linesLost=${before.linesLost}`);
  log(`  session.rejectedLines = ${p.rejectedLines}`);
  log(`  writer.linesLost      = ${w.linesLost}`);
  log(`  session.droppedLines  = ${session.getStats().droppedLines}`);
  log(`  writer.linesRejected  = ${w.linesRejected}  writer.linesAccepted=${w.linesAccepted} writer.linesPersisted=${w.linesPersisted}`);
  check('P2-1A session.rejectedLines === 1', p.rejectedLines === 1, `实际 ${p.rejectedLines}`);
  check('P2-1A writer.linesLost === 1', w.linesLost === 1, `实际 ${w.linesLost}`);
  check('P2-1A 两侧相等', p.rejectedLines === w.linesLost, `${p.rejectedLines} vs ${w.linesLost}`);
  check('P2-1A droppedLines === 1', session.getStats().droppedLines === 1, `实际 ${session.getStats().droppedLines}`);
  await session.close();
  writer.dispose();
}

// ============ P2-1 场景 B：队列溢出 ============
log('');
log('=== P2-1 场景 B：队列溢出（写永不返回，灌到 8 MiB 硬上限）===');
{
  const dir = fresh('p21-b');
  const archive = new SerialLogArchive({
    directory: dir, now: () => FIXED_NOW, fileSystem: stuckFs(), drainTimeoutMs: 1000, compressOnClose: false,
  });
  const transport = new FakeTransport();
  const session = new SerialSession({ id: 'serial-log-1', path: 'COM18', baudRate: 115200, transport });
  await session.open();
  const writer = await attach(archive, session, { sessionId: 'serial-log-1', projectKey: 'proj-p21b' });
  let rounds = 0;
  let rejectedBatch = 0;
  for (; rounds < 80; rounds += 1) {
    let chunk = '';
    for (let index = 0; index < 2000; index += 1) chunk += `fill-${rounds}-${index}-${'q'.repeat(60)}\n`;
    transport.emitData(chunk);
    if (writer.stats().linesRejected > 0) { rejectedBatch = 2000; break; }
  }
  // 溢出之后继续灌 3 批，验证「后续批次由会话侧补记」也一致（此时总数不再是 78000）
  for (let extra = 0; extra < 3; extra += 1) {
    let chunk = '';
    for (let index = 0; index < 2000; index += 1) chunk += `tail-${extra}-${index}-${'q'.repeat(60)}\n`;
    transport.emitData(chunk);
  }
  const p = session.getPersistenceStats();
  const w = writer.stats();
  log(`  灌了 ${rounds + 1} 批后：`);
  log(`  session.rejectedLines = ${p.rejectedLines}`);
  log(`  writer.linesLost      = ${w.linesLost}`);
  log(`  writer.linesRejected  = ${w.linesRejected}`);
  log(`  writer.linesAccepted  = ${w.linesAccepted}  writer.linesPersisted=${w.linesPersisted}`);
  log(`  session.droppedLines  = ${session.getStats().droppedLines}`);
  check('P2-1B 首批触发溢出', rejectedBatch === 2000, `rejectedBatch=${rejectedBatch}`);
  check('P2-1B session.rejectedLines === writer.linesLost', p.rejectedLines === w.linesLost, `${p.rejectedLines} vs ${w.linesLost}`);
  // 78000 = 39 批 × 2000；含 3 批后续时总额 84000，两侧仍须相等
  check('P2-1B 首批时两侧都是 78000', p.rejectedLines - 3 * 2000 === 78000 && w.linesLost - 3 * 2000 === 78000, `${p.rejectedLines - 6000} / ${w.linesLost - 6000}`);
  check('P2-1B 含后续批次时两侧仍相等（84000）', p.rejectedLines === 84000 && w.linesLost === 84000, `${p.rejectedLines} / ${w.linesLost}`);
  await session.close();
  writer.dispose();
}

// ============ P2-2 flush 超时 details ============
log('');
log('=== P2-2 flush 超时 details（3 行，写永不返回，drainTimeoutMs=1000）===');
{
  const dir = fresh('p22');
  const archive = new SerialLogArchive({
    directory: dir, now: () => FIXED_NOW, fileSystem: stuckFs(), drainTimeoutMs: 1000, compressOnClose: false,
  });
  const writer = await archive.openSession({
    sessionId: 'stuck-2', projectKey: 'proj-p22', kind: 'serial', createdAt: FIXED_NOW,
  });
  writer.appendLines([
    { text: 'never-1', hostTime: FIXED_NOW },
    { text: 'never-2', hostTime: FIXED_NOW },
    { text: 'never-3', hostTime: FIXED_NOW },
  ]);
  const started = Date.now();
  const error = await writer.flush().then(() => null, (thrown) => thrown);
  const elapsed = Date.now() - started;
  const details = error?.details ?? {};
  log(`  error.code = ${error?.code}`);
  log(`  details = ${JSON.stringify(details)}`);
  log(`  Object.keys(details) = ${JSON.stringify(Object.keys(details))}`);
  log(`  实际耗时 = ${elapsed} ms   writer.linesLost = ${writer.stats().linesLost}`);
  check('P2-2 code === logs/drain-timeout', error?.code === 'logs/drain-timeout', String(error?.code));
  check('P2-2 details.pendingLines === 3', details.pendingLines === 3, String(details.pendingLines));
  check('P2-2 details.linesLost === 3', details.linesLost === 3, String(details.linesLost));
  check('P2-2 pendingLines === linesLost', details.pendingLines === details.linesLost);
  check('P2-2 details.queuedLines === undefined', details.queuedLines === undefined, String(details.queuedLines));
  check('P2-2 details.drainTimeoutMs === 1000', details.drainTimeoutMs === 1000, String(details.drainTimeoutMs));
  check('P2-2 键集合正好三个', JSON.stringify(Object.keys(details).sort()) === JSON.stringify(['drainTimeoutMs', 'linesLost', 'pendingLines']), JSON.stringify(Object.keys(details).sort()));
  check('P2-2 writer.linesLost === 3', writer.stats().linesLost === 3, String(writer.stats().linesLost));
  check('P2-2 耗时 >= 1000 且 < 3000', elapsed >= 1000 && elapsed < 3000, `${elapsed} ms`);
  writer.dispose();
}

// ============ P2-3 小页 ============
log('');
log('=== P2-3 小页（maxBytes=16，两行各 200 B 文本）===');
{
  const dir = fresh('p23');
  const archive = new SerialLogArchive({ directory: dir, now: () => FIXED_NOW, compressOnClose: false });
  const writer = await archive.openSession({
    sessionId: 'short-page', projectKey: 'proj-p23', kind: 'serial', createdAt: FIXED_NOW,
  });
  const firstText = 'A'.repeat(200);
  const secondText = 'B'.repeat(200);
  writer.appendLines([
    { text: firstText, hostTime: FIXED_NOW },
    { text: secondText, hostTime: FIXED_NOW },
  ]);
  await writer.close();
  const filePath = path.join(writer.directory, 'lines.ndjson');
  const raw = fs.readFileSync(filePath);
  const rawLines = raw.toString('utf8').split('\n');
  const line1 = Buffer.from(`${rawLines[0]}\n`, 'utf8');
  const line2 = Buffer.from(`${rawLines[1]}\n`, 'utf8');
  log(`  磁盘文件总字节 = ${raw.length}  第 1 行 = ${line1.length} B  第 2 行 = ${line2.length} B`);
  const page1 = await archive.read({ projectKey: 'proj-p23', sessionId: 'short-page', offsetBytes: 0, maxBytes: 16 });
  const bytes1 = Buffer.from(page1.bytes, 'base64');
  log(`  maxBytes=16 → 返回 ${bytes1.length} B  nextOffsetBytes=${page1.nextOffsetBytes}  eof=${page1.eof}  badLines=${page1.badLines}`);
  check('P2-3 第一页 === 第一整行（逐字节）', bytes1.equals(line1), `${bytes1.length} B`);
  check('P2-3 第一页 238 B', bytes1.length === 238, `${bytes1.length} B`);
  check('P2-3 nextOffsetBytes === 238', page1.nextOffsetBytes === 238, String(page1.nextOffsetBytes));
  check('P2-3 不是 64 KiB（< 1024）', bytes1.length < 1024, `${bytes1.length} B`);
  check('P2-3 第一页 eof === false', page1.eof === false, String(page1.eof));
  const page2 = await archive.read({ projectKey: 'proj-p23', sessionId: 'short-page', offsetBytes: page1.nextOffsetBytes, maxBytes: 16 });
  const bytes2 = Buffer.from(page2.bytes, 'base64');
  log(`  第二页 → ${bytes2.length} B  eof=${page2.eof}`);
  check('P2-3 第二页 === 第二整行', bytes2.equals(line2), `${bytes2.length} B`);
  check('P2-3 第二页 238 B', bytes2.length === 238, `${bytes2.length} B`);
  check('P2-3 第二页 eof === true', page2.eof === true, String(page2.eof));
  // 边界：maxBytes=1、单行文件
  const page0 = await archive.read({ projectKey: 'proj-p23', sessionId: 'short-page', offsetBytes: 0, maxBytes: 1 });
  check('P2-3 maxBytes=1 也只返回一整行', Buffer.from(page0.bytes, 'base64').equals(line1));
}

// ============ 五件回归 ============
log('');
log('=== 回归 1：默认设置 ===');
{
  const dir = fresh('reg-settings');
  const archive = new SerialLogArchive({ directory: dir });
  const settings = {
    retentionDays: archive.retentionDays,
    fsyncIntervalMs: archive.fsyncIntervalMs,
    maxProjectBytes: archive.maxProjectBytes,
    compressOnClose: archive.compressOnClose,
    pruneIntervalMs: archive.pruneIntervalMs,
  };
  // drainTimeoutMs 没有实例 getter，用「超时是否真按 5000ms 走」从外部观测（回归 3 用 800ms 显式覆盖）
  const drainDefault = resolveLogArchiveSettings({}).drainTimeoutMs;
  const resolved = resolveLogArchiveSettings({});
  log(`  archive 实例默认值 = ${JSON.stringify(settings)}`);
  log(`  resolveLogArchiveSettings() = ${JSON.stringify(resolved)}`);
  const want = {
    retentionDays: 3, fsyncIntervalMs: 1000, maxProjectBytes: 2147483648,
    compressOnClose: true, pruneIntervalMs: 3600000, drainTimeoutMs: 5000,
  };
  const keys = Object.keys(want);
  log(`  drainTimeoutMs（无实例 getter，用 resolveLogArchiveSettings 空环境观测）= ${drainDefault}`);
  check('默认值五项逐项相等（实例 getter）', ['retentionDays', 'fsyncIntervalMs', 'maxProjectBytes', 'compressOnClose', 'pruneIntervalMs'].every((k) => settings?.[k] === want[k]), JSON.stringify(settings));
  check('默认值六项逐项相等（resolveLogArchiveSettings 空环境）', keys.every((k) => resolved?.[k] === want[k]), JSON.stringify(resolved));
  check('drainTimeoutMs 默认 5000', drainDefault === 5000, String(drainDefault));
  archive.dispose?.();
}

log('');
log('=== 回归 2：prune/read 的 projectKey 作用域（RPC 无上下文 / 伪造 projectKey）===');
{
  const { createSerialLogRpcHandler, SERIAL_LOG_ROUTES } = await load('host/rpc.js');
  const dir = fresh('reg-scope');
  const archive = new SerialLogArchive({ directory: dir, now: () => FIXED_NOW, compressOnClose: false });
  const writer = await archive.openSession({
    sessionId: 'scope-1', projectKey: 'proj-real', kind: 'serial', createdAt: FIXED_NOW - 10 * 86400000,
  });
  writer.appendLines([{ text: 'scoped line', hostTime: FIXED_NOW - 10 * 86400000 }]);
  await writer.close();
  const projectDir = archive.projectDirectory('proj-real');
  const snapshot = () => fs.readdirSync(projectDir).sort().join(',');
  const before = snapshot();
  // 两种 Host 上下文：完全无 scope 解析器（无上下文）；解析器存在但推不出项目（伪造 key 场景）
  const noScope = createSerialLogRpcHandler({ catalog: { list: async () => [] }, archive, resolveCallerScope: null });
  const forged = createSerialLogRpcHandler({ catalog: { list: async () => [] }, archive, resolveCallerScope: () => undefined });
  const cases = [
    ['无上下文 prune（无 resolver）', noScope, 'logs/prune', { days: 0, maxBytes: 0 }],
    ['伪造 projectKey prune', noScope, 'logs/prune', { projectKey: 'proj-real', days: 0, maxBytes: 0 }],
    ['伪造 projectKey prune（resolver 推不出）', forged, 'logs/prune', { projectKey: 'proj-real', days: 0, maxBytes: 0 }],
    ['无上下文 read（无 resolver）', noScope, 'logs/read', { sessionId: 'scope-1' }],
    ['伪造 projectKey read', noScope, 'logs/read', { projectKey: 'proj-real', sessionId: 'scope-1' }],
    ['伪造 projectKey read（resolver 推不出）', forged, 'logs/read', { projectKey: 'proj-real', sessionId: 'scope-1' }],
    ['dshSessionId 但推不出项目', forged, 'logs/prune', { dshSessionId: 'dsh-x', days: 0, maxBytes: 0 }],
  ];
  for (const [name, handler, route, payload] of cases) {
    const reply = await handler(route, payload);
    log(`  ${name}: ${JSON.stringify(reply).slice(0, 220)}`);
    check(`作用域：${name} 被拒`, reply?.ok === false, JSON.stringify(reply).slice(0, 160));
  }
  check('作用域：目标目录原封不动', snapshot() === before, `${before} → ${snapshot()}`);
  archive.dispose?.();
}

log('');
log('=== 回归 3：drain-timeout 仍可触发（close 路径）===');
{
  const dir = fresh('reg-drain');
  // drainTimeoutMs 下限是 MIN_DRAIN_TIMEOUT_MS=1000，传更小会被钳到 1000
  const archive = new SerialLogArchive({
    directory: dir, now: () => FIXED_NOW, fileSystem: stuckFs(), drainTimeoutMs: 1000, compressOnClose: false,
  });
  let failure = null;
  const writer = await archive.openSession({
    sessionId: 'drain-1', projectKey: 'proj-drain', kind: 'serial', createdAt: FIXED_NOW,
    onFailure: (f) => { failure = f; },
  });
  writer.appendLines([{ text: 'x1', hostTime: FIXED_NOW }, { text: 'x2', hostTime: FIXED_NOW }]);
  const started = Date.now();
  await writer.close();
  const elapsed = Date.now() - started;
  log(`  onFailure = ${JSON.stringify(failure)}  耗时 = ${elapsed} ms  drainTimedOut=${writer.stats().drainTimedOut}`);
  check('回归：close 触发 logs/drain-timeout', failure?.code === 'logs/drain-timeout', String(failure?.code));
  check('回归：drainTimedOut 标记为 true', writer.stats().drainTimedOut === true, String(writer.stats().drainTimedOut));
  check('回归：close 有界（1000ms 配置，实测 < 4000ms）', elapsed >= 1000 && elapsed < 4000, `${elapsed} ms`);
  writer.dispose();
}

log('');
log('=== 回归 4：写队列硬上限仍拒绝，且只告警一次 ===');
{
  const dir = fresh('reg-queue');
  const archive = new SerialLogArchive({
    directory: dir, now: () => FIXED_NOW, fileSystem: stuckFs(), drainTimeoutMs: 500, compressOnClose: false,
  });
  const failures = [];
  const writer = await archive.openSession({
    sessionId: 'queue-1', projectKey: 'proj-queue', kind: 'serial', createdAt: FIXED_NOW,
    onFailure: (f) => failures.push(f),
  });
  // 8 MiB 硬上限 / 每行约 160 B → 需要 ~53k 行；灌 80 轮 × 2000 = 160k 行确保跨过上限
  for (let round = 0; round < 80; round += 1) {
    const lines = [];
    for (let index = 0; index < 2000; index += 1) lines.push({ text: `q-${round}-${index}-${'q'.repeat(60)}`, hostTime: FIXED_NOW });
    writer.appendLines(lines);
  }
  const s = writer.stats();
  const overflow = failures.filter((f) => f.code === 'logs/queue-overflow');
  log(`  failures = ${failures.map((f) => f.code).join(',')}`);
  log(`  linesAccepted=${s.linesAccepted} linesRejected=${s.linesRejected} linesLost=${s.linesLost} queuedBytes=${s.queuedBytes}`);
  check('回归：队列上限真的拒绝（linesRejected > 0）', s.linesRejected > 0, String(s.linesRejected));
  check('回归：overflow 告警只发一次', overflow.length === 1, `发了 ${overflow.length} 次`);
  // 溢出告警里的 lostLines 是「发出那一刻」的快照；之后被拒的行不再上报（只告警一次），
  // 所以拿它跟「现在的」stats.linesLost 比必然不等。要看的是「告警值与它自己那一刻的账对得上」。
  const snapshotLost = overflow[0]?.lostLines;
  log(`  告警快照 lostLines = ${snapshotLost}；之后又拒了 ${s.linesRejected - 2000} 行（不再上报，符合「只告警一次」）`);
  check('回归：告警快照 + 后续被拒行 = 当前 linesLost', snapshotLost + (s.linesRejected - 2000) === s.linesLost, `${snapshotLost} + ${s.linesRejected - 2000} vs ${s.linesLost}`);
  writer.dispose();
}

log('');
log('=== 回归 5：坏行分页（未压缩 / 压缩 两条路径逐字节相等）===');
{
  const dir = fresh('reg-badline');
  const now = FIXED_NOW;
  // 手工造 20 条好行 + 2 条坏行（一条非法 JSON，一条合法 JSON 但缺 x）
  const makeRows = () => {
    const rows = [];
    for (let index = 0; index < 20; index += 1) {
      rows.push(JSON.stringify({ t: now, s: 'rx', x: `row-${index}-${'z'.repeat(40)}\n` }));
      if (index === 5) rows.push('{ not json at all');
      if (index === 12) rows.push(JSON.stringify({ t: now, s: 'rx' }));
    }
    return `${rows.join('\n')}\n`;
  };
  const plainDir = path.join(dir, 'plain');
  const gzDir = path.join(dir, 'gz');
  const readAll = async (archive) => {
    const pages = [];
    let offset = 0;
    let bad = 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const page = await archive.read({ projectKey: 'proj-bad', sessionId: 'bad-1', offsetBytes: offset, maxBytes: 300 });
      const bytes = Buffer.from(page.bytes, 'base64');
      pages.push(bytes);
      bad += page.badLines;
      offset = page.nextOffsetBytes;
      if (page.eof) break;
    }
    return { bytes: Buffer.concat(pages), badLines: bad };
  };
  const archives = {};
  for (const [key, root, compress] of [['plain', plainDir, false], ['gz', gzDir, true]]) {
    const archive = new SerialLogArchive({ directory: root, now: () => now, compressOnClose: compress });
    const writer = await archive.openSession({ sessionId: 'bad-1', projectKey: 'proj-bad', kind: 'serial', createdAt: now });
    await writer.flush();
    // 绕过 appendLines 直接写盘，才能造出坏行
    fs.writeFileSync(path.join(writer.directory, 'lines.ndjson'), makeRows());
    // 收尾压缩只在 archive.closeSession() 里发生，直接 writer.close() 不会压缩
    await archive.closeSession('bad-1');
    archives[key] = archive;
  }
  const plain = await readAll(archives.plain);
  const gz = await readAll(archives.gz);
  const gzFile = path.join(archives.gz.projectDirectory('proj-bad'), 'bad-1');
  log(`  压缩目录内容 = ${fs.readdirSync(gzFile).sort().join(',')}`);
  log(`  未压缩：${plain.bytes.length} B  badLines=${plain.badLines}`);
  log(`  压缩：  ${gz.bytes.length} B  badLines=${gz.badLines}`);
  check('回归：压缩路径确实产出 .gz', fs.readdirSync(gzFile).some((n) => n.endsWith('.gz')), fs.readdirSync(gzFile).join(','));
  check('回归：两条路径逐字节相等', plain.bytes.equals(gz.bytes));
  check('回归：两条路径坏行计数相等且为 2', plain.badLines === gz.badLines && plain.badLines === 2, `${plain.badLines} / ${gz.badLines}`);
  check('回归：好行全部保留（20 条）', plain.bytes.toString('utf8').split('\n').filter((l) => l.startsWith('{')).length >= 20, String(plain.bytes.toString('utf8').split('\n').length));
  archives.plain.dispose?.();
  archives.gz.dispose?.();
}

log('');
const failed = results.filter((r) => !r.ok);
log(`=== 汇总：${results.length - failed.length}/${results.length} 通过，失败 ${failed.length} ===`);
if (failed.length > 0) for (const f of failed) log(`  FAIL ${f.id} — ${f.detail ?? ''}`);
fs.writeFileSync(path.join(scratch, 'p2verify-output.txt'), `${out.join('\n')}\n`, 'utf8');
process.exit(failed.length === 0 ? 0 : 1);
