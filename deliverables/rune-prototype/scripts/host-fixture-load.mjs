// 隔离 fixture Host + 模拟串口持续负载（只读原型联调/性能采样用；不是产品代码）。
//
// 启动方式（Windows Node）：
//   node host-fixture-load.mjs --home D:\skylight-retest-round-p4 --instance p4-fixture \
//     --rate 900 --duration 0
// 输出 DISCOVERY/URL/SESSION 行；Ctrl+C 或杀进程时尽量优雅 stop。
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = 'C:\\Users\\Administrator\\orca\\workspaces\\dsh-io-workbench\\rune-recon';
const ELECTRON = join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const FIXTURE = join(REPO, 'scripts', 'runtime-perf', 'fixture.mjs');
const SNAPSHOT = 'D:\\rune-ref-snapshot';
const BASE_CONFIG = join(REPO, 'scripts', 'runtime-perf', 'runtime-perf.config.json');

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const HOME = arg('home', 'D:\\skylight-retest-round-p4');
const INSTANCE = arg('instance', 'p4-fixture');
const RATE = Number(arg('rate', '900'));
const DURATION = Number(arg('duration', '0')); // 0 = 一直喂到被杀
const INITIAL = Number(arg('initial', '1000'));
const SESSION_NAME = arg('name', 'log viewport simulated serial');
const PROJECT = 'baseline-main';

mkdirSync(HOME, { recursive: true });
const marker = JSON.parse(readFileSync(join(SNAPSHOT, '.baseline-source.json'), 'utf8'));
const config = JSON.parse(readFileSync(BASE_CONFIG, 'utf8'));
const CONFIG = join(HOME, 'runtime-perf.json');
writeFileSync(CONFIG, JSON.stringify(config, null, 2));

const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: '1',
  RETEST_CONFIG_PATH: CONFIG,
  RETEST_SNAPSHOT_ROOT: SNAPSHOT,
  RETEST_EXPECT_LABEL: 'G',
  RETEST_EXPECT_COMMIT: marker.commit,
  RETEST_EXPECT_TREE: marker.tree,
  RETEST_EXPECT_ARCHIVE_SHA256: marker.archiveSha256,
  RETEST_INSTANCE: INSTANCE,
  SKYLIGHT_HOME: HOME,
};
const host = spawn(ELECTRON, [FIXTURE], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
host.stdout.on('data', d => process.stdout.write(`[fixture] ${d}`));
host.stderr.on('data', d => process.stderr.write(`[fixture] ${d}`));

const ready = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('fixture ready timeout')), 30000);
  host.on('message', msg => { if (msg?.ready) { clearTimeout(timer); resolve(msg); } });
  host.on('exit', code => { clearTimeout(timer); reject(new Error(`fixture exited ${code}`)); });
});
const discovery = findDiscovery(HOME);
console.log(`DISCOVERY ${discovery}`);
console.log(`URL ${ready.url}`);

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
const sendFeed = count => new Promise((resolve, reject) => {
  const id = commandId++;
  const listener = msg => {
    if (msg?.id !== id) return;
    host.off('message', listener);
    if (msg.error) reject(new Error(msg.error));
    else resolve(msg.value);
  };
  host.on('message', listener);
  host.send({ id, command: 'feed', count, first: nextId, delay: 0 });
  nextId += count;
});
if (INITIAL > 0) {
  await sendFeed(INITIAL);
  console.log(`FED ${INITIAL}`);
}

const started = Date.now();
while (DURATION === 0 || Date.now() - started < DURATION * 1000) {
  const target = INITIAL + Math.floor(((Date.now() - started) / 1000) * RATE);
  const need = target - nextId;
  if (need > 0) await sendFeed(Math.min(need, 240));
  await new Promise(resolve => setTimeout(resolve, 33));
}

console.log(`DONE fed=${nextId}`);
try { host.send({ id: 999, command: 'stop' }); } catch {}
setTimeout(() => { try { host.kill(); } catch {} process.exit(0); }, 1500);

function findDiscovery(home) {
  const dir = join(home, 'skylight');
  for (const name of readdirSync(dir)) {
    if (name.startsWith('host-') && name.endsWith('.json')) return join(dir, name);
  }
  throw new Error(`no discovery in ${dir}`);
}
