// 隔离 fixture Host + 模拟串口持续负载（只读原型联调/性能采样用；不是产品代码）。
//
// 负载配置持久化在仓库内（默认 scripts/runtime-perf/runtime-perf.longline.config.json，
// 900 行/s × 1000 字符/行 = 1002 B/行含 CRLF）；本脚本直接引用该文件，不复制临时配置，
// 并把配置 SHA256、首/中/尾行样本、累计字节、实际吞吐与采样时间窗写入 --stats-out。
//
// 启动方式（Windows Node）：
//   node host-fixture-load.mjs --home D:\skylight-retest-round-r3-load --instance r3-fixture \
//     --rate 900 --duration 0 --stats-out D:\rune-r3-work\load.json
// 输出 DISCOVERY/URL/SESSION 行；Ctrl+C 或杀进程时尽量优雅 stop。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPT_DIR, '..', '..', '..');
const { loadConfig, inputLine } = await import(pathToFileURL(join(REPO, 'scripts', 'runtime-perf', 'common.mjs')).href);

const ELECTRON = join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const FIXTURE = join(REPO, 'scripts', 'runtime-perf', 'fixture.mjs');
const DEFAULT_CONFIG = join(REPO, 'scripts', 'runtime-perf', 'runtime-perf.longline.config.json');
const SNAPSHOT = 'D:\\rune-ref-snapshot';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const HOME = resolve(arg('home', 'D:\\skylight-retest-round-r3-load'));
const INSTANCE = arg('instance', 'r3-fixture');
const RATE = Number(arg('rate', '900'));
const DURATION = Number(arg('duration', '0')); // 0 = 一直喂到被杀
const INITIAL = Number(arg('initial', '1000'));
const SESSION_NAME = arg('name', 'log viewport simulated serial');
const PROJECT = 'baseline-main';
const SNAPSHOT_ROOT = resolve(arg('snapshot', SNAPSHOT));
const CONFIG_PATH = resolve(arg('config', DEFAULT_CONFIG));
const STATS_OUT = arg('stats-out', '');

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const configBytes = readFileSync(CONFIG_PATH);
const configHash = sha256(configBytes);
const { config } = loadConfig(CONFIG_PATH);
const LINE_BYTES = config.input.lineBytes;
const sampleLine = id => inputLine(config, id);

mkdirSync(HOME, { recursive: true });
const marker = JSON.parse(readFileSync(join(SNAPSHOT_ROOT, '.baseline-source.json'), 'utf8'));

const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  RETEST_CONFIG_PATH: CONFIG_PATH,
  RETEST_SNAPSHOT_ROOT: SNAPSHOT_ROOT,
  RETEST_EXPECT_LABEL: marker.label,
  RETEST_EXPECT_COMMIT: marker.commit,
  RETEST_EXPECT_TREE: marker.tree,
  RETEST_EXPECT_ARCHIVE_SHA256: marker.archiveSha256,
  RETEST_INSTANCE: INSTANCE,
  SKYLIGHT_HOME: HOME,
  LOCALAPPDATA: join(HOME, 'localappdata'),
  APPDATA: join(HOME, 'appdata'),
  TEMP: join(HOME, 'temp'),
  TMP: join(HOME, 'temp'),
};
for (const key of ['LOCALAPPDATA', 'APPDATA', 'TEMP']) mkdirSync(env[key], { recursive: true });
const host = spawn(ELECTRON, [FIXTURE], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
host.stdout.on('data', d => process.stdout.write(`[fixture] ${d}`));
host.stderr.on('data', d => process.stderr.write(`[fixture] ${d}`));

const ready = await new Promise((resolvePromise, reject) => {
  const timer = setTimeout(() => reject(new Error('fixture ready timeout')), 30000);
  host.on('message', msg => { if (msg?.ready) { clearTimeout(timer); resolvePromise(msg); } });
  host.on('exit', code => { clearTimeout(timer); reject(new Error(`fixture exited ${code}`)); });
});
// 隔离标记：仅用于 Rune 只读接入校验（工具/实例/目录/pid），不改变 Host 行为。
const markerBody = {
  tool: 'host-isolated.ps1',
  instance: INSTANCE,
  hostHome: realpathSync(HOME).replace(/\\/g, '\\'),
  hostEntry: join(REPO, 'app', 'main.mjs'),
  pid: ready.pid,
  startedAt: new Date().toISOString(),
};
writeFileSync(join(HOME, '.host-isolated.json'), JSON.stringify(markerBody));
const discovery = findDiscovery(HOME);
console.log(`DISCOVERY ${discovery}`);
console.log(`URL ${ready.url}`);
console.log(`CONFIG ${CONFIG_PATH} sha256=${configHash} lineBytes=${LINE_BYTES} fillerLength=${config.input.fillerLength}`);

async function rpc(action, params) {
  const response = await fetch(new URL('/rpc', ready.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-skylight-token': ready.token },
    body: JSON.stringify({ action, params, client: { kind: 'shell' } }),
  });
  const text = await response.text();
  const json = JSON.parse(text);
  if (!response.ok || json.ok !== true) throw new Error(`${action} failed: ${text.slice(0, 300)}`);
  return json.value;
}

const opened = await rpc('serial.open', { path: 'BENCH-SIMULATED', baudRate: 921600, projectKey: PROJECT, name: SESSION_NAME });
const sessionId = opened.session.id;
console.log(`SESSION ${sessionId}`);

let nextId = 0;
let commandId = 10;
const feedRecords = [];
const sendFeed = count => new Promise((resolvePromise, reject) => {
  const id = commandId++;
  const first = nextId;
  const listener = msg => {
    if (msg?.id !== id) return;
    host.off('message', listener);
    if (msg.error) reject(new Error(msg.error));
    else {
      nextId += count;
      const value = msg.value;
      feedRecords.push({
        commandId: id, first, count,
        injectedBytes: value?.injectedBytes ?? null,
        deliveredBytes: value?.deliveredBytes ?? null,
        startedAt: value?.startedAt ?? null,
        endedAt: value?.endedAt ?? null,
      });
      resolvePromise(value);
    }
  };
  host.on('message', listener);
  host.send({ id, command: 'feed', count, first, delay: 0 });
});
let deliveredBytesTotal = 0;
const feed = async count => {
  const value = await sendFeed(count);
  // 以 Host 模拟 Device 实际投递字节为准；缺省回退注入字节。
  deliveredBytesTotal += Number(value?.deliveredBytes ?? value?.injectedBytes ?? 0);
  return value;
};

if (INITIAL > 0) {
  await feed(INITIAL);
  console.log(`FED ${INITIAL}`);
}

const started = Date.now();
const streamStartId = nextId;
let streamWallStart = started;
let streamWallEnd = started;
while (DURATION === 0 || Date.now() - started < DURATION * 1000) {
  const target = streamStartId + Math.floor(((Date.now() - started) / 1000) * RATE);
  const need = target - nextId;
  if (need > 0) await feed(Math.min(need, 240));
  await new Promise(resolvePromise => setTimeout(resolvePromise, 33));
}
streamWallEnd = Date.now();
if (DURATION === 0) {
  // 被外部终止时没有明确结束点；仍记录当前窗口。
  streamWallEnd = Date.now();
}

const streamLines = nextId - streamStartId;
const streamWallMs = Math.max(1, streamWallEnd - streamWallStart);
const streamBytesDeliveredReported = feedRecords
  .filter(row => row.first >= streamStartId)
  .reduce((sum, row) => sum + Number(row.deliveredBytes ?? row.injectedBytes ?? 0), 0);
const streamBytesGenerated = streamLines * LINE_BYTES;
const totalLines = nextId;
const totalGeneratedBytes = totalLines * LINE_BYTES;
const midId = Math.floor(totalLines / 2);
const stats = {
  schema: 'skylight-r3-load/1',
  startedAt: new Date(started).toISOString(),
  finishedAt: new Date(streamWallEnd).toISOString(),
  config: { path: CONFIG_PATH, sha256: configHash, input: config.input },
  snapshot: { root: SNAPSHOT_ROOT, label: marker.label, commit: marker.commit, tree: marker.tree },
  home: HOME,
  instance: INSTANCE,
  host: { pid: ready.pid, url: ready.url, version: ready.version ?? null },
  session: { id: sessionId, name: SESSION_NAME, project: PROJECT, path: 'BENCH-SIMULATED' },
  initial: { lines: INITIAL, bytes: INITIAL * LINE_BYTES },
  stream: {
    linesPerSecondTarget: RATE,
    windowStartEpochMs: streamWallStart,
    windowEndEpochMs: streamWallEnd,
    windowMs: streamWallMs,
    linesGenerated: streamLines,
    bytesGenerated: streamBytesGenerated,
    bytesDeliveredReported: streamBytesDeliveredReported,
    linesPerSecondActual: Number((streamLines / (streamWallMs / 1000)).toFixed(3)),
    bytesPerSecondActual: Number((streamBytesGenerated / (streamWallMs / 1000)).toFixed(1)),
    deliveredNote: 'bytesDeliveredReported 为 feed 响应 returned deliveredBytes 之和；Host 串口缓冲暂停时 pending 恢复发生在 feed 命令之外，故可滞后；吞吐按生成行×lineBytes 计。',
  },
  total: {
    lines: totalLines,
    bytesGenerated: totalGeneratedBytes,
    bytesDeliveredReported: deliveredBytesTotal,
    deliveredMatchesGenerated: deliveredBytesTotal === totalGeneratedBytes,
    match: totalGeneratedBytes === totalLines * LINE_BYTES,
  },
  lineSamples: {
    first: sampleLine(0),
    mid: sampleLine(midId),
    last: sampleLine(Math.max(0, totalLines - 1)),
    firstId: 0,
    midId,
    lastId: Math.max(0, totalLines - 1),
    firstSha256: sha256(Buffer.from(sampleLine(0))),
    midSha256: sha256(Buffer.from(sampleLine(midId))),
    lastSha256: sha256(Buffer.from(sampleLine(Math.max(0, totalLines - 1)))),
  },
  feedBatches: feedRecords.length,
  feedBatchesSha256: sha256(Buffer.from(JSON.stringify(feedRecords))),
  statsNote: 'lineSamples 由同一持久化配置的 common.mjs inputLine 生成；每批实际字节来自 Host feed 响应的 deliveredBytes。',
};
if (STATS_OUT !== '') {
  writeFileSync(STATS_OUT, `${JSON.stringify(stats, null, 2)}\n`);
  console.log(`STATS ${STATS_OUT}`);
}
console.log(`DONE fed=${nextId} streamLines=${streamLines} actual=${stats.stream.linesPerSecondActual}/s ${stats.stream.bytesPerSecondActual} B/s`);
try { host.send({ id: 999, command: 'stop' }); } catch {}
setTimeout(() => { try { host.kill(); } catch {} process.exit(0); }, 1500);

function findDiscovery(home) {
  const dir = join(home, 'skylight');
  for (const name of readdirSync(dir)) {
    if (name.startsWith('host-') && name.endsWith('.json')) return join(dir, name);
  }
  throw new Error(`no discovery in ${dir}`);
}
