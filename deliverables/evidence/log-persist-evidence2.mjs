/**
 * 评审修复轮的实测脚本（不随包发布）：真实磁盘 + 真实第二个进程。
 * 用法：node _evidence2.mjs <logsDir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  SerialLogArchive,
  logSessionBaseName,
  projectScopeHash,
} from './host/log-archive.js';

const root = process.argv[2] ?? path.join(process.env.TEMP ?? '.', 'dsh-evidence2');
const DAY = 86400000;
const now = Date.now();
const log = (...args) => console.log(...args);

function fresh(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

async function seedClosed(archive, { sessionId, projectKey, ageDays = 0, lines = 1, text = null }) {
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

function bytesOf(dir) {
  return fs.readdirSync(dir)
    .filter((name) => fs.statSync(path.join(dir, name)).isFile())
    .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
}

async function main() {
  fresh(root);
  log('logs dir =', root);

  // ---- 1) ~n 解析 + 重启实例 ----
  const archive = new SerialLogArchive({ directory: root, compressOnClose: false });
  log('--- ~n 目录名 ---');
  for (const name of ['serial-log-1', 'serial-log-1~2', 'serial-log-1~10', 'serial-log-1~11', 'serial-log-1~1', '..']) {
    log(`logSessionBaseName(${JSON.stringify(name)}) =`, JSON.stringify(logSessionBaseName(name)));
  }
  const created = [];
  for (let run = 0; run < 11; run += 1) {
    const dir = await seedClosed(archive, { sessionId: 'serial-log-1', projectKey: 'ev-suffix' });
    created.push(path.basename(dir));
  }
  log('11 次重启产生的目录 =', created.join(', '));
  for (const name of created) {
    const metaPath = path.join(archive.projectDirectory('ev-suffix'), name, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    fs.writeFileSync(metaPath, `${JSON.stringify({ ...meta, closedAt: now - 10 * DAY })}\n`);
  }
  log('read(最新) 首行 =', Buffer.from((await archive.read({ projectKey: 'ev-suffix', sessionId: 'serial-log-1' })).bytes, 'base64')
    .toString('utf8').split('\n')[0]);
  const suffixPrune = await archive.prune({ projectKey: 'ev-suffix', days: 3 });
  log('prune(3 天前 11 个目录) =', JSON.stringify({
    scanned: suffixPrune.scanned,
    deleted: suffixPrune.deleted,
    errors: suffixPrune.errors.length,
  }));

  // ---- 2) 跨进程：真实第二个进程 prune 不删活动会话 ----
  log('--- 跨进程 ---');
  const live = await archive.openSession({ sessionId: 'live-1', projectKey: 'ev-x', kind: 'serial' });
  live.appendLines([{ text: 'still writing', hostTime: now }]);
  await live.flush();
  const mtimeBefore = fs.statSync(live.directory).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const mtimeAfter = fs.statSync(live.directory).mtimeMs;
  log('租约心跳刷新目录 mtime =', mtimeBefore !== mtimeAfter, `(${mtimeBefore} -> ${mtimeAfter})`);
  const lease = JSON.parse(fs.readFileSync(path.join(live.directory, '.writing'), 'utf8'));
  log('租约 =', JSON.stringify(lease), '本进程 pid =', process.pid);
  const old = new Date(now - 10 * DAY);
  await fsp.utimes(live.directory, old, old);
  const resultPath = path.join(root, 'child.json');
  const scriptPath = path.join(root, 'child.mjs');
  fs.writeFileSync(scriptPath, `import fs from 'node:fs';
import { SerialLogArchive } from ${JSON.stringify(pathToFileURL(path.resolve('host/log-archive.js')).href)};
const [logsDir, projectKey, days, resultPath] = process.argv.slice(2);
const archive = new SerialLogArchive({ directory: logsDir });
const summary = await archive.prune({ projectKey, days: Number(days), activeSessionIds: [] });
fs.writeFileSync(resultPath, JSON.stringify(summary));
`);
  const child = spawnSync(process.execPath, [scriptPath, root, 'ev-x', '3', resultPath], { stdio: 'ignore', timeout: 30000 });
  log('child exit =', child.status);
  log('child prune =', fs.readFileSync(resultPath, 'utf8'));
  log('活动目录还在 =', fs.existsSync(live.directory));
  const afterChild = live.appendLines([{ text: 'after child prune', hostTime: now }]);
  await live.flush();
  log('被 prune 之后再写 =', JSON.stringify(afterChild), 'stats.linesLost =', live.stats().linesLost);

  // ---- 2b) 目录被外部删掉 → 写入必须失败 ----
  fs.rmSync(live.directory, { recursive: true, force: true });
  const afterGone = live.appendLines([{ text: 'gone', hostTime: now }]);
  log('目录被外部删掉后 appendLines =', JSON.stringify(afterGone),
    'failed =', JSON.stringify(live.stats().failed),
    'linesLost =', live.stats().linesLost);
  await live.dispose();

  // ---- 3) 压缩比与分页读 ----
  log('--- 收尾压缩 ---');
  const compressed = new SerialLogArchive({ directory: root, compressOnClose: true });
  const espLike = (index) => `I (${100000 + index}) wifi: state: run -> init (${index % 7}), rssi ${-40 - (index % 30)} dBm, boot ${index % 3}`;
  const zipWriter = await compressed.openSession({
    sessionId: 'zip-1',
    projectKey: 'ev-zip',
    kind: 'serial',
    path: 'COM18',
    baudRate: 1000000,
    createdAt: now,
  });
  for (let index = 0; index < 100000; index += 1) {
    zipWriter.appendLines([{ text: espLike(index), hostTime: now + index }]);
  }
  await zipWriter.flush();
  const plainBytes = fs.statSync(zipWriter.filePath).size;
  await compressed.closeSession('zip-1');
  const gzPath = path.join(zipWriter.directory, 'lines.ndjson.gz');
  const gzBytes = fs.statSync(gzPath).size;
  const ratio = plainBytes / gzBytes;
  log('100k 行 ndjson =', plainBytes, 'B  压缩后 =', gzBytes, 'B  压缩比 =', ratio.toFixed(2));
  log('实测每行 =', (plainBytes / 100000).toFixed(2), 'B（这批 ESP-IDF 风格行正文约 62 B，ndjson 信封 37 B）');
  // 评审表：1 Mbaud、32 B 正文/行 → 3125 行/s、69 B/行 → 18.6 GB/天，days=3 实际删到第 4 天 ≈ 74.5 GB。
  const uncompressedGbPerDay = 18.6;
  log('1 Mbaud 单会话：未压缩 =', uncompressedGbPerDay, 'GB/天，4 天 ≈', (uncompressedGbPerDay * 4).toFixed(1),
    'GB；按实测压缩比 →', (uncompressedGbPerDay / ratio).toFixed(2), 'GB/天，4 天 ≈',
    (uncompressedGbPerDay / ratio * 4).toFixed(1), 'GB');
  let offset = 0;
  const chunks = [];
  for (;;) {
    const page = await compressed.read({ projectKey: 'ev-zip', sessionId: 'zip-1', offsetBytes: offset, maxBytes: 65536 });
    const part = Buffer.from(page.bytes, 'base64');
    chunks.push(part);
    offset += part.length;
    if (page.eof) break;
  }
  const joined = Buffer.concat(chunks);
  log('分页读总字节 =', joined.length, '（应等于', plainBytes, '）', '相等 =', joined.length === plainBytes);

  // ---- 4) 容量上限 ----
  log('--- 容量上限 ---');
  const capArchive = new SerialLogArchive({ directory: root, compressOnClose: false });
  const capDirs = {};
  for (const [sessionId, ageDays] of [['cap-3d', 3], ['cap-2d', 2], ['cap-1d', 1]]) {
    capDirs[sessionId] = await seedClosed(capArchive, { sessionId, projectKey: 'ev-cap', ageDays, lines: 5 });
  }
  const active = await capArchive.openSession({ sessionId: 'cap-active', projectKey: 'ev-cap', kind: 'serial' });
  active.appendLines(Array.from({ length: 8 }, (_, index) => ({ text: `active-${index}`, hostTime: now })));
  await active.flush();
  const totalBytes = Object.values(capDirs).reduce((sum, dir) => sum + bytesOf(dir), 0) + bytesOf(active.directory);
  const maxBytes = totalBytes - bytesOf(capDirs['cap-3d']);
  const capSummary = await capArchive.prune({ projectKey: 'ev-cap', days: 30, maxBytes });
  log('总量 =', totalBytes, '上限 =', maxBytes);
  log('prune(days=30, maxBytes) =', JSON.stringify({
    scanned: capSummary.scanned,
    deleted: capSummary.deleted,
    evicted: capSummary.evicted,
    projectBytes: capSummary.projectBytes,
    overCapacityBytes: capSummary.overCapacityBytes,
  }));
  log('最旧的被淘汰 =', !fs.existsSync(capDirs['cap-3d']), '次旧还在 =', fs.existsSync(capDirs['cap-2d']), '活动还在 =', fs.existsSync(active.directory));
  const tiny = await capArchive.prune({ projectKey: 'ev-cap', days: 30, maxBytes: 1 });
  log('上限=1 prune =', JSON.stringify({
    evicted: tiny.evicted,
    overCapacityBytes: tiny.overCapacityBytes,
    errors: tiny.errors.map((error) => error.code),
  }));
  await capArchive.closeSession('cap-active');

  // ---- 5) 定时清理（按项目扫描）----
  log('--- 定时清理 ---');
  const timerArchive = new SerialLogArchive({ directory: root, compressOnClose: false });
  await seedClosed(timerArchive, { sessionId: 't1', projectKey: 'ev-t1', ageDays: 9 });
  await seedClosed(timerArchive, { sessionId: 't2', projectKey: 'ev-t2', ageDays: 9 });
  const summaries = await timerArchive.pruneAllProjects({ days: 3 });
  log('pruneAllProjects 项目数 =', summaries.length,
    '合计删除 =', summaries.reduce((sum, item) => sum + item.deleted, 0));
  log('startPruneTimer =', timerArchive.startPruneTimer(), '重复启动 =', timerArchive.startPruneTimer());
  timerArchive.dispose();
  log('dispose 之后可以重新启动 =', timerArchive.startPruneTimer());
  timerArchive.stopPruneTimer();

  log('projects =', fs.readdirSync(root).filter((name) => /^[0-9a-f]{16}$/.test(name)).length,
    'ev-zip hash =', projectScopeHash('ev-zip'));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
