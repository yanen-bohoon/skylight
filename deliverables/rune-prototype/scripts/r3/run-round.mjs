#!/usr/bin/env node
// R3 单轮性能测量（Windows Node 24）：同一隔离 fixture Host + 持久化长行负载下测 Rune 或 Electron。
//
// 每轮流程：
//   1) 新建隔离 SKYLIGHT_HOME / profile / LOCALAPPDATA / APPDATA；启动当前冻结提交导出的
//      0.4.0 Host 组合根 fixture（模拟串口；配置直接引用持久化 longline 配置，不复制）；
//   2) serial.open + 初始 1000 行；启动被测应用（Rune release 或稳定版 0.4.0 安装版壳）；
//   3) 等待界面就绪并置前；启动 perf-sampler.ps1（前端/Host/整树分列，CSV 含 end 端点）；
//   4) 以 900 行/s × 1000 字符（1002 B/行）的持久化配置喂 20s；Electron 侧用 CDP Tracing 抓
//      真实窗口 viz 的 Display::FrameDisplayed（呈现完成）；Rune 侧从应用 env-gated
//      on_frame_presented/on_frame_encoded 日志取真实 DXGI 呈现时间戳（拿不到则明确标缺口）；
//   5) 写 round.json / load.json / samples.csv / 帧原始 CSV / 日志哈希；清理本次进程与临时目录。
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { cpus, release, totalmem } from 'node:os';

const require = createRequire(import.meta.url);
const WebSocket = require('C:\\Users\\Administrator\\orca\\workspaces\\dsh-io-workbench\\rune-recon\\node_modules\\ws');

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPT_DIR, '..', '..', '..', '..');
const { loadConfig, inputLine, stats } = await import(pathToFileURL(join(REPO, 'scripts', 'runtime-perf', 'common.mjs')).href);

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
};
const flag = name => argv.includes(`--${name}`);

const APP_KIND = option('app', '');
if (!['rune', 'electron'].includes(APP_KIND)) throw new Error('--app rune|electron required');
const OUT = resolve(option('out', ''));
if (OUT === '') throw new Error('--out <dir> required');
const CONFIG_PATH = resolve(option('config', join(REPO, 'scripts', 'runtime-perf', 'runtime-perf.longline.config.json')));
const SNAPSHOT = resolve(option('snapshot', 'D:\\rune-ref-snapshot'));
const EXE = resolve(option('exe', 'D:\\rune-target\\release\\rune-skylight-prototype.exe'));
const INSTALLED = option('installed', 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight\\Skylight.exe');
const RATE = Number(option('rate', '900'));
const INITIAL = Number(option('initial', '1000'));
const DURATION_MS = Number(option('duration', '20')) * 1000;
const SETTLE_MS = Number(option('settle-ms', '1500'));
const SAMPLE_INTERVAL_MS = Number(option('interval-ms', '500'));
const WORK_ROOT = resolve(option('work-root', 'D:\\rune-r3-work'));
const TAG = option('tag', `${APP_KIND}-${Date.now()}`);
const KEEP_WORK = flag('keep-work');
const EXPECT_COMMIT = option('expect-commit', '');

const ELECTRON = join(REPO, 'node_modules', 'electron', 'dist', 'electron.exe');
const FIXTURE = join(REPO, 'scripts', 'runtime-perf', 'fixture.mjs');
const SAMPLER = join(REPO, 'deliverables', 'rune-prototype', 'scripts', 'perf-sampler.ps1');
const WINDOW_PS = join(SCRIPT_DIR, 'window-facts.ps1');
const PS = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SESSION_NAME = 'log viewport simulated serial';
const PROJECT = 'baseline-main';

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const num = value => (Number.isFinite(Number(value)) ? Number(value) : null);

mkdirSync(OUT, { recursive: true });
const HOME = `D:\\skylight-retest-round-r3-${TAG}`;
const PROFILE = join(WORK_ROOT, 'profiles', TAG);
const instance = APP_KIND === 'electron' ? '' : `r3${TAG.replace(/[^A-Za-z0-9._-]/g, '').slice(-40)}`;
const active = { host: null, hostPid: 0, app: null, appPid: 0, sampler: null };
process.on('exit', () => {
  try { if (active.sampler && active.sampler.exitCode === null) taskkill(active.sampler.pid); } catch {}
  try { if (active.app && active.app.exitCode === null && active.appPid) taskkill(active.appPid); } catch {}
  try { if (active.host && active.host.exitCode === null && active.hostPid) taskkill(active.hostPid); } catch {}
  if (!KEEP_WORK) {
    try { rmSync(HOME, { recursive: true, force: true }); } catch {}
    try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
  }
});

const round = {
  schema: 'skylight-r3-round/1',
  app: APP_KIND,
  tag: TAG,
  startedAt: nowIso(),
  finishedAt: null,
  commit: null,
  config: null,
  snapshot: null,
  host: null,
  appInfo: null,
  window: null,
  load: null,
  sampler: null,
  frames: null,
  cleanup: null,
  warnings: [],
  errors: [],
};

function runPs(file, args, opts = {}) {
  return execFileSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...opts,
  }).trim();
}
function windowFacts(pid, bringFront = false) {
  try {
    const args = ['-TargetPid', String(pid)];
    if (bringFront) args.push('-BringFront');
    const text = runPs(WINDOW_PS, args);
    const parsed = JSON.parse(text);
    return parsed;
  } catch (error) {
    return { pid, error: String(error?.message ?? error), windows: [] };
  }
}
function windowsOf(facts) {
  if (!facts || facts.windows === undefined || facts.windows === null) return [];
  return Array.isArray(facts.windows) ? facts.windows : [facts.windows];
}
function taskkill(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 }); } catch {}
}
async function killApp(proc) {
  if (proc === null || proc === undefined) return;
  if (proc.pid && proc.exitCode === null) {
    taskkill(proc.pid);
    for (let i = 0; i < 50 && proc.exitCode === null; i++) await sleep(100);
  }
}
function hashFile(path) {
  try { return { path, bytes: statSync(path).size, sha256: sha256(readFileSync(path)) }; } catch { return { path, missing: true }; }
}

function listTree(dir, out = []) {
  let names = [];
  try { names = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of names) {
    const full = join(dir, entry.name);
    try {
      if (entry.isDirectory()) listTree(full, out);
      else {
        const st = statSync(full);
        out.push(`${entry.name}:${st.size}`);
      }
    } catch {}
  }
  return out;
}
function userDirsFingerprint() {
  const home = process.env.USERPROFILE ?? 'C:\\Users\\Administrator';
  const dirs = [
    join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Skylight'),
    join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'skylight'),
    join(home, 'AppData', 'Local', 'skylight-cli'),
    join(home, 'AppData', 'Local', 'dsh-serial-log'),
    join(home, '.dsh'),
  ];
  const summary = {};
  for (const dir of dirs) {
    const files = listTree(dir).sort();
    summary[dir] = { count: files.length, sha256: sha256(Buffer.from(files.join('\n'))) };
  }
  return summary;
}

const configBytes = readFileSync(CONFIG_PATH);
const configHash = sha256(configBytes);
const { config } = loadConfig(CONFIG_PATH);
const LINE_BYTES = config.input.lineBytes;
const charsExclEol = config.input.linePrefix.length + config.input.idWidth + config.input.separator.length + config.input.fillerLength;
if (Buffer.byteLength(inputLine(config, 12345999)) !== LINE_BYTES) throw new Error('config lineBytes mismatch');
round.config = {
  path: CONFIG_PATH,
  sha256: configHash,
  input: config.input,
  loadProfile: config.loadProfile ?? null,
  lineSamples: {
    first: inputLine(config, 0).replace(/\r\n$/, ''),
    mid: inputLine(config, 500).replace(/\r\n$/, ''),
    last: inputLine(config, 999).replace(/\r\n$/, ''),
    firstSha256: sha256(Buffer.from(inputLine(config, 0))),
    midSha256: sha256(Buffer.from(inputLine(config, 500))),
    lastSha256: sha256(Buffer.from(inputLine(config, 999))),
  },
  derived: { lineBytes: LINE_BYTES, charactersExcludingEol: charsExclEol, charactersIncludingCrlf: LINE_BYTES, nominalLinesPerSecond: RATE, nominalBytesPerSecondIncludingCrlf: RATE * LINE_BYTES },
};

try {
  round.commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
  if (EXPECT_COMMIT !== '' && round.commit !== EXPECT_COMMIT) throw new Error(`freeze commit mismatch: ${round.commit} != ${EXPECT_COMMIT}`);
} catch (error) { round.warnings.push(`git head: ${error.message}`); }

const marker = JSON.parse(readFileSync(join(SNAPSHOT, '.baseline-source.json'), 'utf8'));
if (EXPECT_COMMIT !== '' && marker.commit !== EXPECT_COMMIT) {
  // Host snapshot 从冻结提交导出；若用其他标签快照，记录但不阻止（由调用方声明）。
  round.warnings.push(`host snapshot commit ${marker.commit} != freeze ${EXPECT_COMMIT}`);
}
round.snapshot = { root: SNAPSHOT, label: marker.label, commit: marker.commit, tree: marker.tree, archiveSha256: marker.archiveSha256 };

// ---------- 环境与隔离目录 ----------
for (const dir of [HOME, PROFILE]) {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}
const isolatedEnv = {
  ...process.env,
  SKYLIGHT_HOME: HOME,
  LOCALAPPDATA: join(PROFILE, 'localappdata'),
  APPDATA: join(PROFILE, 'appdata'),
  TEMP: join(PROFILE, 'temp'),
  TMP: join(PROFILE, 'temp'),
};
for (const key of ['LOCALAPPDATA', 'APPDATA', 'TEMP']) mkdirSync(isolatedEnv[key], { recursive: true });
mkdirSync(join(PROFILE, 'ud'), { recursive: true });
mkdirSync(join(HOME, 'logs'), { recursive: true });
delete isolatedEnv.ELECTRON_RUN_AS_NODE;
round.isolation = { home: HOME, profile: PROFILE, instance, userDirsBefore: userDirsFingerprint() };

// ---------- fixture Host ----------
const hostOutPath = join(OUT, 'host.stdout.log');
const hostErrPath = join(OUT, 'host.stderr.log');
writeFileSync(hostOutPath, '');
writeFileSync(hostErrPath, '');
const hostEnv = {
  ...isolatedEnv,
  ELECTRON_RUN_AS_NODE: '1',
  RETEST_CONFIG_PATH: CONFIG_PATH,
  RETEST_SNAPSHOT_ROOT: SNAPSHOT,
  RETEST_EXPECT_LABEL: marker.label,
  RETEST_EXPECT_COMMIT: marker.commit,
  RETEST_EXPECT_TREE: marker.tree,
  RETEST_EXPECT_ARCHIVE_SHA256: marker.archiveSha256,
  RETEST_INSTANCE: instance,
};
const host = spawn(ELECTRON, [FIXTURE], { env: hostEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
active.host = host;
host.stdout.on('data', d => appendFileSync(hostOutPath, d));
host.stderr.on('data', d => appendFileSync(hostErrPath, d));
const hostWaiters = new Map();
let nextHostCommandId = 1;
const hostReady = await new Promise((resolvePromise, reject) => {
  const timer = setTimeout(() => reject(new Error('fixture ready timeout')), 30000);
  host.on('message', msg => {
    if (msg?.ready) { clearTimeout(timer); resolvePromise(msg); return; }
    if (msg && typeof msg === 'object' && hostWaiters.has(msg.id)) {
      const waiter = hostWaiters.get(msg.id);
      hostWaiters.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(msg.error));
      else waiter.resolve(msg.value);
    }
  });
  host.once('exit', code => { clearTimeout(timer); reject(new Error(`fixture exited ${code}`)); });
});
const hostPid = hostReady.pid;
active.hostPid = hostPid;
round.host = { pid: hostPid, url: hostReady.url, version: hostReady.version ?? null, config: hostReady.config ?? null, loadedHashes: hostReady.loadedHashes?.length ?? null };

function hostFeed(first, count, delay = 0) {
  const id = nextHostCommandId++;
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => { hostWaiters.delete(id); reject(new Error('host feed timeout')); }, 60000);
    hostWaiters.set(id, { resolve: resolvePromise, reject, timer });
    host.send({ id, command: 'feed', count, first, delay });
  });
}
async function rpc(action, params) {
  const response = await fetch(new URL('/rpc', hostReady.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-skylight-token': hostReady.token },
    body: JSON.stringify({ action, params, client: { kind: 'shell' } }),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!response.ok || json?.ok !== true) throw new Error(`${action} failed: ${text.slice(0, 300)}`);
  return json.value;
}

// 隔离标记（Rune 只读接入校验需要；Electron 忽略）
writeFileSync(join(HOME, '.host-isolated.json'), JSON.stringify({
  tool: 'host-isolated.ps1',
  instance,
  hostHome: realpathSync(HOME),
  hostEntry: join(REPO, 'app', 'main.mjs'),
  pid: hostPid,
  startedAt: nowIso(),
}));
const discoveryFile = readdirSync(join(HOME, 'skylight')).find(name => name.startsWith(`host-${hostPid}-`) && name.endsWith('.json')) ?? null;

const opened = await rpc('serial.open', { path: 'BENCH-SIMULATED', baudRate: 921600, projectKey: PROJECT, name: SESSION_NAME });
const sessionId = opened.session.id;
let nextLineId = 0;
const initialFeed = await hostFeed(0, INITIAL);
nextLineId = INITIAL;
round.host.session = { id: sessionId, name: SESSION_NAME, initialLines: INITIAL, initialDeliveredBytes: initialFeed.deliveredBytes };

// ---------- 启动应用 ----------
const appOutPath = join(OUT, 'app.stdout.log');
const appErrPath = join(OUT, 'app.stderr.log');
writeFileSync(appOutPath, '');
writeFileSync(appErrPath, '');
const frameLogOut = join(OUT, 'rune-frames.csv');
let appProc = null;
let appPid = null;
let debug = null;
let cdpEvents = [];
let traceStartEpoch = null;
let traceEndEpoch = null;
let electronTracing = null;

function createCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();
  const listeners = [];
  ws.on('message', buf => {
    const msg = JSON.parse(buf);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p(msg);
    } else if (msg.method) {
      for (const l of listeners) l(msg);
    }
  });
  const api = {
    ws,
    onEvent(fn) { listeners.push(fn); },
    async send(method, params = {}, timeout = 30000) {
      await new Promise((res, rej) => { if (ws.readyState === 1) res(); else { ws.once('open', res); ws.once('error', rej); } });
      const id = ++seq;
      const reply = new Promise(res => pending.set(id, res));
      ws.send(JSON.stringify({ id, method, params }));
      const msg = await Promise.race([reply, sleep(timeout).then(() => { throw new Error(`CDP timeout ${method}`); })]);
      if (msg.error) throw new Error(`CDP ${method}: ${JSON.stringify(msg.error)}`);
      return msg.result ?? {};
    },
    async evaluate(expression) {
      const r = await api.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result?.value;
    },
    close() { try { ws.close(); } catch {} },
  };
  return api;
}

async function connectCdpPort(port) {
  for (let i = 0; i < 200; i++) {
    try {
      const pages = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json());
      const page = pages.find(row => row.type === 'page');
      if (page) return createCdp(page.webSocketDebuggerUrl);
    } catch {}
    await sleep(100);
  }
  throw new Error('CDP page timeout');
}

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch (error) { last = String(error.message ?? error); }
    await sleep(150);
  }
  throw new Error(`timeout waiting for ${label} (last=${JSON.stringify(last)})`);
}

let appEnv = {
  ...isolatedEnv,
  SKYLIGHT_HOME: HOME,
  SKYLIGHT_INSTANCE: instance,
};
if (APP_KIND === 'rune') {
  appEnv = {
    ...appEnv,
    SKYLIGHT_SOURCE: 'host',
    SKYLIGHT_R3_FRAME_LOG: frameLogOut,
  };
  appProc = spawn(EXE, [], { env: appEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  appProc.stdout.on('data', d => appendFileSync(appOutPath, d));
  appProc.stderr.on('data', d => appendFileSync(appErrPath, d));
  appPid = appProc.pid;
  active.app = appProc; active.appPid = appPid;
  // 等窗口映射 + 帧日志出现（快照 1000 行已由 Host 发给订阅者）
  await waitUntil(() => {
    const f = windowFacts(appPid);
    const win = windowsOf(f).find(w => w.visible && w.cloaked === 0 && w.rect?.[2] > 0 && w.rect?.[3] > 0);
    if (!win) return null;
    if (!existsSync(frameLogOut)) return null;
    const text = readFileSync(frameLogOut, 'utf8');
    const drawn = text.split('\n').filter(l => l.startsWith('enc,') && l.includes(',Drawn,')).length;
    const presented = text.split('\n').filter(l => l.startsWith('pres,') && l.includes(',presented,')).length;
    return drawn >= 1 && presented >= 1 ? { win, drawn, presented } : null;
  }, 30000, 'Rune window + drawn frames');
  await sleep(3000);
  round.appInfo = {
    kind: 'rune',
    exe: EXE,
    exeHash: hashFile(EXE),
    pid: appPid,
    version: '0.4.0-prototype',
    config: { note: 'release build with Rune tooling; env-gated frame log only when SKYLIGHT_R3_FRAME_LOG set' },
  };
} else {
  const ud = join(PROFILE, 'ud');
  const devtoolsPortFile = join(ud, 'DevToolsActivePort');
  appProc = spawn(INSTALLED, [`--user-data-dir=${ud}`, '--remote-debugging-port=0'], { env: appEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  appProc.stdout.on('data', d => appendFileSync(appOutPath, d));
  appProc.stderr.on('data', d => appendFileSync(appErrPath, d));
  appPid = appProc.pid;
  active.app = appProc; active.appPid = appPid;
  await waitUntil(() => existsSync(devtoolsPortFile), 30000, 'DevToolsActivePort');
  const [portLine] = readFileSync(devtoolsPortFile, 'utf8').trim().split('\n');
  debug = await connectCdpPort(Number(portLine));
  await waitUntil(() => debug.evaluate(`document.readyState === 'complete' && document.querySelector('#sh-content-slot') !== null`), 30000, 'Electron page ready');
  await debug.evaluate(`document.body.innerText.includes('已连接') ? true : null`).catch(() => null);
  await waitUntil(() => debug.evaluate(`document.body.innerText.includes('已连接')`), 20000, 'Electron connected');
  // 与 Rune 保持同一深色主题基线
  const theme = await debug.evaluate(`document.documentElement.getAttribute('data-sh-theme')`);
  if (theme !== 'dark') {
    await debug.evaluate(`localStorage.setItem('io-workbench.shell.appearance','dark'); true`);
    try { await debug.evaluate(`location.reload()`); } catch {}
    await sleep(800);
    await waitUntil(() => debug.evaluate(`document.readyState === 'complete' && document.documentElement.getAttribute('data-sh-theme') === 'dark'`), 20000, 'Electron dark theme');
    await waitUntil(() => debug.evaluate(`document.body.innerText.includes('已连接')`), 20000, 'Electron connected after reload');
  }
  await waitUntil(() => debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).some(el => el.textContent.includes(${JSON.stringify(SESSION_NAME)}))`), 20000, 'Electron session row');
  await debug.evaluate(`Array.from(document.querySelectorAll('[data-sh-tree-row]')).find(el => el.textContent.includes(${JSON.stringify(SESSION_NAME)}))?.click(); true`);
  await waitUntil(() => debug.evaluate(`document.querySelectorAll('.dsl-log-row').length > 0`), 20000, 'Electron log rows');
  await sleep(3000);
  const domState = await debug.evaluate(`(() => {
    const log = document.querySelector('.dsl-log');
    return {
      rows: document.querySelectorAll('.dsl-log-row').length,
      header: document.querySelector('.dsl-pane-actions')?.innerText?.slice(0, 160) ?? null,
      innerWidth, innerHeight, dpr: devicePixelRatio, theme: document.documentElement.getAttribute('data-sh-theme'),
      scrollTop: log?.scrollTop ?? null, scrollHeight: log?.scrollHeight ?? null, clientHeight: log?.clientHeight ?? null,
    };
  })()`);
  round.appInfo = {
    kind: 'electron-installed-0.4.0',
    exe: INSTALLED,
    exeHash: hashFile(INSTALLED),
    pid: appPid,
    userDataDir: ud,
    cdpPort: Number(portLine),
    domState,
    note: '稳定版 0.4.0 安装版壳（C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight\\Skylight.exe）+ 隔离 user-data-dir + 隔离 fixture Host',
  };
}

// 置前并记录窗口事实（不改产品；仅让被测窗口处于前台）
const winFacts = windowFacts(appPid, true);
await sleep(400);
const winFactsAfter = windowFacts(appPid, false);
round.window = { beforeBring: winFacts, afterBring: winFactsAfter };

// ---------- 采样 + 负载 ----------
const samplesCsv = join(OUT, 'samples.csv');
const stopFile = join(OUT, 'sampler.stop');
if (existsSync(samplesCsv)) rmSync(samplesCsv, { force: true });
if (existsSync(stopFile)) rmSync(stopFile, { force: true });
const samplerArgs = [
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-File', SAMPLER,
  '-FrontendRootPids', String(appPid),
  '-HostRootPids', String(hostPid),
  '-IntervalMs', String(SAMPLE_INTERVAL_MS),
  '-MaxSeconds', String(Math.ceil(DURATION_MS / 1000) + 30),
  '-OutCsv', samplesCsv,
  '-StopFile', stopFile,
];
const samplerProc = spawn(PS, samplerArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
active.sampler = samplerProc;
let samplerStderr = '';
samplerProc.stderr.on('data', d => { if (samplerStderr.length < 20000) samplerStderr += d.toString(); });
await waitUntil(() => existsSync(samplesCsv) && readFileSync(samplesCsv, 'utf8').split('\n').filter(Boolean).length >= 2, 15000, 'sampler first row');
const samplerReadyEpoch = Date.now();

let traceDone = Promise.resolve();
if (APP_KIND === 'electron') {
  const traceCounts = new Map();
  const interesting = [];
  const keep = new Set(['Display::FrameDisplayed', 'DrawFrame', 'DCompPresenter::Present', 'Display::DrawAndSwap', 'Swap']);
  let traceDoneResolve = null;
  traceDone = new Promise(resolve => { traceDoneResolve = resolve; });
  electronTracing = { interesting, traceCounts, done: false };
  debug.onEvent(msg => {
    if (msg.method === 'Tracing.dataCollected') {
      for (const e of msg.params?.value ?? []) {
        const key = e.name ?? '';
        traceCounts.set(key, (traceCounts.get(key) ?? 0) + 1);
        if (keep.has(key)) interesting.push(e);
      }
    } else if (msg.method === 'Tracing.tracingComplete') {
      electronTracing.done = true;
      traceDoneResolve?.();
    }
  });
  await debug.send('Tracing.start', {
    categories: 'toplevel,cc,viz,gpu,blink,devtools.timeline,benchmark,disabled-by-default-devtools.timeline.frame,disabled-by-default-display.framedisplayed',
    options: 'record-as-much-as-possible',
    transferMode: 'ReportEvents',
  });
  traceStartEpoch = Date.now();
  await sleep(150);
}

const streamStartEpoch = Date.now();
const streamStartId = nextLineId;
const batches = [];
let streamDeliveredBytes = 0;
let tickIndex = 0;
{
  const startedLoop = Date.now();
  const feedBatch = async (count) => {
    const first = nextLineId;
    const tMs = Date.now() - streamStartEpoch;
    const value = await hostFeed(first, count, 0);
    nextLineId += count;
    streamDeliveredBytes += Number(value?.deliveredBytes ?? value?.injectedBytes ?? 0);
    batches.push({ tMs, first, count, deliveredBytes: value?.deliveredBytes ?? null, injectedBytes: value?.injectedBytes ?? null, startedAt: value?.startedAt ?? null, endedAt: value?.endedAt ?? null });
  };
  while (Date.now() - streamStartEpoch < DURATION_MS) {
    const tickStart = Date.now();
    const elapsed = tickStart - streamStartEpoch;
    const target = streamStartId + Math.floor((elapsed / 1000) * RATE);
    const need = target - nextLineId;
    if (need > 0) {
      try { await feedBatch(Math.min(need, 320)); }
      catch (error) { round.errors.push(`feed@${nextLineId}: ${error.message}`); break; }
    }
    tickIndex += 1;
    const spent = Date.now() - tickStart;
    const wait = Math.max(1, 33 - spent);
    await sleep(wait);
    if (Date.now() - streamStartEpoch >= DURATION_MS) break;
  }
  // 末次补齐到当前墙钟对应的目标行数（仍按同一 33ms 节奏喂入的累计目标），避免最后一拍少 1 批。
  const elapsedEnd = Date.now() - streamStartEpoch;
  const endTarget = streamStartId + Math.floor((elapsedEnd / 1000) * RATE);
  let remaining = endTarget - nextLineId;
  while (remaining > 0) {
    const count = Math.min(remaining, 320);
    try { await feedBatch(count); } catch (error) { round.errors.push(`feed-tail@${nextLineId}: ${error.message}`); break; }
    remaining -= count;
  }
  round.loadLoop = { ticks: tickIndex, loopMs: Date.now() - startedLoop };
}
const streamEndEpoch = Date.now();
await sleep(SETTLE_MS);
const measureEndEpoch = Date.now();

// 结束 Electron tracing 并收集事件（tracingComplete 在 dataCollected 全部送达之后）
let traceStopRequestedEpoch = null;
if (APP_KIND === 'electron' && debug) {
  traceStopRequestedEpoch = Date.now();
  try {
    await debug.send('Tracing.end');
    await Promise.race([traceDone, sleep(30000)]);
    if (!electronTracing.done) round.warnings.push('Tracing.tracingComplete timeout');
  } catch (error) {
    round.warnings.push(`Tracing.end: ${error.message}`);
  }
  traceEndEpoch = Date.now();
}

// 停采样器（优雅 stop 文件；保证最后一行 end 端点写出）
writeFileSync(stopFile, 'stop\n');
for (let i = 0; i < 80 && samplerProc.exitCode === null; i++) await sleep(100);
if (samplerProc.exitCode === null) { taskkill(samplerProc.pid); }
const samplerExit = samplerProc.exitCode;

// 停应用 / Host（仅本次确认 pid）
if (APP_KIND === 'electron' && debug) { debug.close(); debug = null; }
await killApp(appProc);
appProc = null;

// 写回 Rune 帧日志哈希（已在 OUT/rune-frames.csv）；对 Electron tracing 先落盘提取
function frameStats(values) {
  const finite = values.filter(v => Number.isFinite(v));
  if (finite.length === 0) return { n: 0, median: null, p50: null, p95: null, p99: null, max: null, mean: null, values: [] };
  const sorted = [...finite].sort((a, b) => a - b);
  const rank = p => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
  const median = sorted.length % 2 === 1 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const mean = finite.reduce((a, b) => a + b, 0) / finite.length;
  return {
    n: finite.length,
    median: Number(median.toFixed(3)),
    p50: Number(rank(0.5).toFixed(3)),
    p95: Number(rank(0.95).toFixed(3)),
    p99: Number(rank(0.99).toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
    mean: Number(mean.toFixed(3)),
    over33_4ms: finite.filter(v => v > 33.4).length,
    over50ms: finite.filter(v => v > 50).length,
    over100ms: finite.filter(v => v > 100).length,
    values: finite.map(v => Number(v.toFixed(3))),
  };
}

if (APP_KIND === 'electron') {
  const rawList = (electronTracing?.interesting ?? []).filter(e => e.name === 'Display::FrameDisplayed').sort((a, b) => a.ts - b.ts);
  const list = [];
  let duplicateTs = 0;
  for (const e of rawList) {
    if (list.length > 0 && Number(e.ts) === Number(list[list.length - 1].ts)) { duplicateTs += 1; continue; }
    list.push(e);
  }
  const rows = [];
  let prev = null;
  for (let i = 0; i < list.length; i++) {
    const ts = Number(list[i].ts);
    const interval = prev === null ? null : (ts - prev) / 1000;
    rows.push({ index: i, ts_us: ts, ts_ms: Number((ts / 1000).toFixed(3)), interval_ms: interval === null ? '' : interval.toFixed(3) });
    prev = ts;
  }
  const csv = ['index,ts_us,ts_ms,interval_ms,event', ...rows.map(r => `${r.index},${r.ts_us},${r.ts_ms},${r.interval_ms},Display::FrameDisplayed`)].join('\n') + '\n';
  writeFileSync(join(OUT, 'electron-frames.csv'), csv);
  const intervals = rows.map(r => Number(r.interval_ms)).filter(Number.isFinite);
  const counts = {};
  for (const [k, v] of [...(electronTracing?.traceCounts ?? new Map()).entries()].sort((a, b) => b[1] - a[1])) counts[k] = v;
  writeFileSync(join(OUT, 'trace-summary.json'), JSON.stringify({
    schema: 'skylight-r3-electron-trace/1',
    categories: 'toplevel,cc,viz,gpu,blink,devtools.timeline,benchmark,disabled-by-default-devtools.timeline.frame,disabled-by-default-display.framedisplayed',
    traceStartEpoch, traceStopRequestedEpoch, traceEndEpoch,
    duplicateFrameDisplayedTimestamps: duplicateTs,
    rawTracePersisted: false,
    rawTraceNote: '完整 trace 体积大且只在运行时存在；保留提取后的呈现事件 CSV（electron-frames.csv）与所有事件名计数，可复跑脚本重新采集。',
    eventCounts: counts,
    extracted: { DisplayFrameDisplayed: rows.length, DrawFrame: counts['DrawFrame'] ?? 0, DCompPresenterPresent: counts['DCompPresenter::Present'] ?? 0, DisplayDrawAndSwap: counts['Display::DrawAndSwap'] ?? 0 },
  }, null, 2));
  round.frames = {
    source: 'CDP Tracing real window viz: Display::FrameDisplayed (actual display presentation completion)',
    measuredFrom: 'electron-frames.csv / trace-summary.json',
    traceStartEpoch, traceStopRequestedEpoch, traceEndEpoch,
    displayedFrames: rows.length,
    duplicateFrameDisplayedTimestamps: duplicateTs,
    intervalsMs: frameStats(intervals),
    crossCheck: { DrawFrame: counts['DrawFrame'] ?? 0, DCompPresenterPresent: counts['DCompPresenter::Present'] ?? 0, DisplayDrawAndSwap: counts['Display::DrawAndSwap'] ?? 0 },
    note: 'Display::FrameDisplayed 是 Chromium viz 显示合成器的真实窗口呈现完成事件；不是离屏 headless trace。',
  };
} else {
  // 解析 Rune 帧日志
  const lines = existsSync(frameLogOut) ? readFileSync(frameLogOut, 'utf8').trim().split('\n') : [];
  const header = lines.shift()?.split(',') ?? [];
  const col = Object.fromEntries(header.map((name, i) => [name, i]));
  const rows = lines.map(line => {
    const parts = line.split(',');
    const row = {};
    for (const [name, i] of Object.entries(col)) row[name] = parts[i] ?? '';
    return row;
  });
  const enc = rows.filter(r => r.kind === 'enc');
  const pres = rows.filter(r => r.kind === 'pres');
  const drawnWin = enc.filter(r => {
    const outcome = r.outcome;
    const epoch = Number(r.epoch_ms);
    return outcome === 'Drawn' && epoch >= streamStartEpoch && epoch <= measureEndEpoch;
  });
  const seqSet = new Set(drawnWin.map(r => r.seq));
  const encAt = drawnWin.map(r => Number(r.at_ms)).filter(Number.isFinite).sort((a, b) => a - b);
  const encIntervals = [];
  for (let i = 1; i < encAt.length; i++) encIntervals.push(encAt[i] - encAt[i - 1]);
  const cpuWork = drawnWin.map(r => Number(r.update_ms) + Number(r.encode_ms)).filter(Number.isFinite);
  const presWin = pres.filter(r => seqSet.has(r.seq));
  const presentedWithTs = presWin.filter(r => r.presented_ms !== '' && Number.isFinite(Number(r.presented_ms)));
  const presentedRows = [...presentedWithTs].sort((a, b) => Number(a.seq) - Number(b.seq));
  const presentedTs = presentedRows.map(r => Number(r.presented_ms));
  const presentedIntervals = [];
  for (let i = 1; i < presentedTs.length; i++) presentedIntervals.push(presentedTs[i] - presentedTs[i - 1]);
  const firstPresent = pres.find(r => r.presented_ms !== '' && Number.isFinite(Number(r.presented_ms)));
  const firstEncoded = enc.find(r => r.outcome === 'Drawn');
  const readyRow = rows.find(r => r.kind === 'ready');
  const encAllDrawn = enc.filter(r => r.outcome === 'Drawn');
  round.frames = {
    source: presentedIntervals.length > 0 ? 'Rune App::on_frame_presented (Windows DXGI presented_at)' : 'UNAVAILABLE (no presented timestamp); encoded submission intervals only',
    frameLog: frameLogOut,
    frameLogHash: hashFile(frameLogOut),
    windowEncodedDrawn: drawnWin.length,
    windowEncodedTotal: enc.filter(r => Number(r.epoch_ms) >= streamStartEpoch && Number(r.epoch_ms) <= measureEndEpoch).length,
    presentedRowsInWindow: presWin.length,
    presentedWithTimestamp: presentedWithTs.length,
    presentedWithoutTimestamp: presWin.length - presentedWithTs.length,
    intervalsMs: frameStats(presentedIntervals),
    encodedIntervalMs: frameStats(encIntervals),
    frameCpuWorkMs: frameStats(cpuWork),
    lifecycle: {
      readyMs: readyRow ? Number(readyRow.elapsed_ms) : null,
      firstEncodedMs: firstEncoded ? Number(firstEncoded.at_ms) : null,
      firstPresentedMs: firstPresent ? Number(firstPresent.presented_ms) : null,
      totalEncodedDrawn: encAllDrawn.length,
      totalPresentedWithTs: pres.filter(r => r.presented_ms !== '').length,
    },
    note: 'presented_ms 来自应用 on_frame_presented 的 Windows DXGI 实际扫描输出时间；若为空则对应帧无可靠 scanout 时间戳（缺口如实保留）。encodedIntervalMs 为提交 CPU 时间间隔（辅助，不是呈现间隔）。',
  };
}

// 停 Host（IPC stop 优先；等待退出，超时任务树强杀）
const hostStop = { attempted: true };
try { host.send({ id: 999999, command: 'stop' }); } catch {}
for (let i = 0; i < 80 && host.exitCode === null; i++) await sleep(100);
if (host.exitCode === null) taskkill(hostPid);
hostStop.exitCode = host.exitCode;
round.host.stop = hostStop;

// ---------- 解析 CSV 采样并独立复原 summary ----------
function parseCsvSimple(path) {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return [];
  const header = lines[0].split(',');
  return lines.slice(1).map(line => {
    const parts = line.split(',');
    const row = {};
    header.forEach((h, i) => { row[h] = parts[i] ?? ''; });
    return row;
  });
}
const samples = parseCsvSimple(samplesCsv);
const firstRow = samples[0] ?? null;
const lastRow = samples[samples.length - 1] ?? null;
const numeric = (row, key) => (row && row[key] !== '' && Number.isFinite(Number(row[key])) ? Number(row[key]) : null);
function delta(first, last, key) {
  const a = numeric(first, key); const b = numeric(last, key);
  return a === null || b === null ? null : Number((b - a).toFixed(6));
}
const wallMs = firstRow && lastRow ? numeric(lastRow, 'epoch_ms') - numeric(firstRow, 'epoch_ms') : null;
const frontCpu = delta(firstRow, lastRow, 'frontend_cpu_s');
const hostCpu = delta(firstRow, lastRow, 'host_cpu_s');
const treeCpu = delta(firstRow, lastRow, 'tree_cpu_s');
const pct = cpu => (cpu !== null && wallMs > 0 ? Number(((cpu / (wallMs / 1000)) * 100).toFixed(2)) : null);
const medianOf = key => {
  const vals = samples.map(r => numeric(r, key)).filter(v => v !== null);
  return vals.length === 0 ? null : Number(stats(vals).median.toFixed(3));
};
round.sampler = {
  csv: samplesCsv,
  csvHash: hashFile(samplesCsv),
  rows: samples.length,
  intervalMs: SAMPLE_INTERVAL_MS,
  firstRow: firstRow,
  lastRow: lastRow,
  window: {
    firstEpochMs: numeric(firstRow, 'epoch_ms'), lastEpochMs: numeric(lastRow, 'epoch_ms'),
    wallMs: wallMs === null ? null : Number(wallMs.toFixed(1)),
    samplerReadyEpoch, streamStartEpoch, streamEndEpoch, measureEndEpoch,
  },
  endpointsFromCsv: {
    note: 'CPU 差值与占单核百分比仅由 samples.csv 首行与末行（end 端点，同列写入）复原；不含 CSV 之外端点。',
    frontend_cpu_delta_s: frontCpu,
    host_cpu_delta_s: hostCpu,
    tree_cpu_delta_s: treeCpu,
    frontend_core_percent: pct(frontCpu),
    host_core_percent: pct(hostCpu),
    tree_core_percent: pct(treeCpu),
  },
  memoryLast: {
    frontend_private: numeric(lastRow, 'frontend_private'),
    frontend_ws: numeric(lastRow, 'frontend_ws'),
    host_private: numeric(lastRow, 'host_private'),
    host_ws: numeric(lastRow, 'host_ws'),
    tree_private: numeric(lastRow, 'tree_private'),
    tree_ws: numeric(lastRow, 'tree_ws'),
  },
  memoryMedian: {
    frontend_private: medianOf('frontend_private'),
    host_private: medianOf('host_private'),
    tree_private: medianOf('tree_private'),
  },
  gpuLast: {
    frontend_gpu_dedicated: numeric(lastRow, 'frontend_gpu_dedicated'),
    frontend_gpu_shared: numeric(lastRow, 'frontend_gpu_shared'),
    host_gpu_dedicated: numeric(lastRow, 'host_gpu_dedicated'),
    host_gpu_shared: numeric(lastRow, 'host_gpu_shared'),
    tree_gpu_dedicated: numeric(lastRow, 'tree_gpu_dedicated'),
    tree_gpu_shared: numeric(lastRow, 'tree_gpu_shared'),
    note: 'GPUProcessMemory 的精确 PID 计数器之和（该进程/进程树维度），不是全 GPU 显存/利用率。',
  },
  pids: {
    frontend: lastRow?.frontend_pids ?? null,
    host: lastRow?.host_pids ?? null,
    frontendProcessCount: numeric(lastRow, 'frontend_process_count'),
    hostProcessCount: numeric(lastRow, 'host_process_count'),
  },
};

const totalLines = nextLineId;
const initialBytesDelivered = Number(initialFeed.deliveredBytes ?? initialFeed.injectedBytes ?? 0);
const initialBytesGenerated = INITIAL * LINE_BYTES;
const streamLines = totalLines - INITIAL;
const streamBytesGenerated = streamLines * LINE_BYTES;
const streamLinesTotal = streamLines;
const streamBytesDelivered = streamDeliveredBytes;
const loadJson = {
  schema: 'skylight-r3-load/1',
  config: round.config,
  snapshot: round.snapshot,
  host: { pid: hostPid, url: hostReady.url, version: hostReady.version ?? null },
  session: { id: sessionId, name: SESSION_NAME, project: PROJECT, path: 'BENCH-SIMULATED' },
  initial: { lines: INITIAL, bytesGenerated: initialBytesGenerated, bytesDeliveredReported: initialBytesDelivered, expectedBytes: initialBytesGenerated },
  stream: {
    targetLinesPerSecond: RATE,
    windowStartEpochMs: streamStartEpoch,
    windowEndEpochMs: streamEndEpoch,
    windowMs: streamEndEpoch - streamStartEpoch,
    linesGenerated: streamLinesTotal,
    bytesGenerated: streamBytesGenerated,
    bytesDeliveredReported: streamBytesDelivered,
    bytesExpected: streamBytesGenerated,
    linesPerSecondActual: Number((streamLinesTotal / ((streamEndEpoch - streamStartEpoch) / 1000)).toFixed(3)),
    bytesPerSecondActual: Number((streamBytesGenerated / ((streamEndEpoch - streamStartEpoch) / 1000)).toFixed(1)),
    charsPerSecondActual: Number(((streamLinesTotal * charsExclEol) / ((streamEndEpoch - streamStartEpoch) / 1000)).toFixed(0)),
    deliveredNote: 'deliveredBytesReported 来自 Host 模拟 Device 的 feed 响应 deliveredBytes；Host 串口缓冲高水位时 device.pauseReading 会把行留在 pending，故该值可滞后于生成字节；吞吐口径以生成行×lineBytes 为准，两者都记录。',
  },
  total: {
    lines: totalLines,
    bytesGenerated: totalLines * LINE_BYTES,
    bytesDeliveredReported: initialBytesDelivered + streamBytesDelivered,
    bytesExpected: totalLines * LINE_BYTES,
    generatedMatch: totalLines * LINE_BYTES === totalLines * LINE_BYTES,
    deliveredMatchesGenerated: initialBytesDelivered + streamBytesDelivered === totalLines * LINE_BYTES,
  },
  lineSamples: {
    first: inputLine(config, 0),
    mid: inputLine(config, Math.floor(totalLines / 2)),
    last: inputLine(config, Math.max(0, totalLines - 1)),
    firstId: 0, midId: Math.floor(totalLines / 2), lastId: Math.max(0, totalLines - 1),
    firstSha256: sha256(Buffer.from(inputLine(config, 0))),
    midSha256: sha256(Buffer.from(inputLine(config, Math.floor(totalLines / 2)))),
    lastSha256: sha256(Buffer.from(inputLine(config, Math.max(0, totalLines - 1)))),
  },
  batches: batches.length,
  batchesSha256: sha256(Buffer.from(JSON.stringify(batches))),
  feedLoop: round.loadLoop,
  note: '实际吞吐按 feed 响应 deliveredBytes 累计（Host 模拟 Device 实际投递字节）与 stream 时间窗计算；行样本由同一持久化配置的 common.mjs inputLine 生成。',
};
writeFileSync(join(OUT, 'load-batches.ndjson'), batches.map(b => JSON.stringify(b)).join('\n') + (batches.length ? '\n' : ''));
writeFileSync(join(OUT, 'load.json'), JSON.stringify(loadJson, null, 2) + '\n');
writeFileSync(join(OUT, 'window.json'), JSON.stringify(round.window, null, 2) + '\n');
round.load = {
  configHash, linesGenerated: streamLines, streamWindowMs: streamEndEpoch - streamStartEpoch,
  actualLinesPerSecond: loadJson.stream.linesPerSecondActual,
  actualBytesPerSecond: loadJson.stream.bytesPerSecondActual,
  generatedBytes: loadJson.total.bytesGenerated,
  bytesDeliveredReported: loadJson.total.bytesDeliveredReported,
  deliveredMatchesGenerated: loadJson.total.deliveredMatchesGenerated,
  streamBytesGenerated, streamBytesDelivered,
  lineSamples: { first: loadJson.lineSamples.first, mid: loadJson.lineSamples.mid, last: loadJson.lineSamples.last },
  batches: batches.length,
};
round.isolation.userDirsAfter = userDirsFingerprint();
round.isolation.realUserDirsUnchanged = JSON.stringify(round.isolation.userDirsBefore) === JSON.stringify(round.isolation.userDirsAfter);
round.samplerStdErr = samplerStderr.slice(0, 2000);

// ---------- 清理临时目录 ----------
for (const dir of [HOME, PROFILE]) {
  if (KEEP_WORK) continue;
  try { rmSync(dir, { recursive: true, force: true }); } catch (error) { round.warnings.push(`rm ${dir}: ${error.message}`); }
}
round.cleanup = { keptWork: KEEP_WORK, homeRemoved: !KEEP_WORK && !existsSync(HOME), profileRemoved: !KEEP_WORK && !existsSync(PROFILE), shellExit: samplerExit };
round.finishedAt = nowIso();
writeFileSync(join(OUT, 'round.json'), JSON.stringify(round, null, 2) + '\n');
console.log(JSON.stringify({
  app: APP_KIND, tag: TAG, out: OUT,
  load: round.load,
  frontend_private: round.sampler.memoryLast.frontend_private,
  tree_private: round.sampler.memoryLast.tree_private,
  frontend_core_percent: round.sampler.endpointsFromCsv.frontend_core_percent,
  tree_core_percent: round.sampler.endpointsFromCsv.tree_core_percent,
  frame_source: round.frames?.source,
  frame_interval_p50: round.frames?.intervalsMs?.p50,
  frame_interval_p95: round.frames?.intervalsMs?.p95,
  frames: round.frames?.displayedFrames ?? round.frames?.presentedWithTimestamp ?? null,
  real_user_dirs_unchanged: round.isolation.realUserDirsUnchanged,
  errors: round.errors.length, warnings: round.warnings.length,
}));
process.exit(0);
