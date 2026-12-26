import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { TOKEN_HEADER } from '../host/protocol.js';

/**
 * U39：`app/main.mjs` 的**真实进程入口**。
 *
 * 既有用例都在进程内 import `createMainHost`，生产路径却是把 `app/main.mjs` 当入口文件
 * spawn（`app/lock.mjs` 的 `buildHostSpawn`）。这里只起真子进程、打真 HTTP：入口缺失时
 * 这些用例必须红，补上后才绿。代理冒烟也放在本文件：两条用例各自用独立的临时 homedir，
 * 管道名（按 homedir 哈希）与发现目录互不相干，串行跑不会互抢。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_DIRECTORY = 'skylight';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** 独立临时目录：同时当 SKYLIGHT_HOME、HOME、TMPDIR，测试之间/与真桌面端之间零共享。 */
async function tempHome(t, label) {
  const home = await mkdtemp(path.join(tmpdir(), `u39-${label}-`));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function isolatedEnv(home) {
  return {
    ...process.env,
    // 发现文件与 host.lock.json 落这里（app/announce.mjs 的 SKYLIGHT_HOME 覆盖）。
    SKYLIGHT_HOME: home,
    // 管道名与 SSH/日志目录按 homedir 算（app/announce.mjs、host/ssh-storage.js），
    // 一起指到临时目录：不写用户真实档案，也不和真桌面端抢同一条管道。
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    // U40：代理路径的主机会在 ready 后自动拉壳。测试不能让一次 npm test 在桌面开窗口，
    // 也不能留下没人收的 Electron 进程——自动拉起由 scripts/smoke-shell.mjs 专门验证。
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
}

/** 起一个真子进程；stderr 留尾部，失败信息里能直接看见它为什么没起来。 */
function startChild(t, { file, args = [], env, cwd = ROOT }) {
  const child = spawn(process.execPath, [file, ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return { child, tail: () => stderr };
}

function waitExit(child, timeoutMs = 15_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`子进程 ${timeoutMs}ms 内没有退出`)), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

/** 轮询代替固定 sleep；超时把子进程 stderr 尾部带进错误。 */
async function waitFor(check, { label, timeoutMs = 10_000, intervalMs = 50, tail = () => '' }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = null;
    try {
      value = await check();
    } catch {
      value = null;
    }
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) {
      const stderr = tail();
      throw new Error(`${label} 超时（${timeoutMs}ms）${stderr === '' ? '' : `\n子进程 stderr 尾部：\n${stderr}`}`);
    }
    await sleep(intervalMs);
  }
}

/** 发现目录里那份 `host-<pid>-<token8>.json`；半截文件/目录还没建都算"还没有"。 */
async function discoveryIn(home) {
  const directory = path.join(home, HOST_DIRECTORY);
  let names;
  try {
    names = await readdir(directory);
  } catch {
    return null;
  }
  const name = names.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name === undefined) return null;
  const file = path.join(directory, name);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && typeof parsed.url === 'string'
      ? { file, ...parsed }
      : null;
  } catch {
    return null;
  }
}

async function getHealth(url) {
  const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
  return { status: response.status, body: await response.json() };
}

async function rpc(url, token, body) {
  const response = await fetch(`${url}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, body: await response.json() };
}

/** 按行读代理 stdout 的 JSON-RPC 应答（诊断只许走 stderr，所以这里不吞非 JSON 行）。 */
function jsonLines(stream) {
  const queue = [];
  const waiters = [];
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (line.trim() === '') return;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const waiter = waiters.shift();
    if (waiter === undefined) queue.push(value);
    else waiter(value);
  });
  return {
    next(timeoutMs = 15_000) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待代理应答超时（${timeoutMs}ms）`)), timeoutMs);
        waiters.push((value) => { clearTimeout(timer); resolve(value); });
      });
    },
  };
}

test('entry: 真 `node app/main.mjs --shell=never` 发通告、答 /health 与 /rpc，host.shutdown 后自然退出 0', { timeout: 30_000 }, async (t) => {
  const home = await tempHome(t, 'entry');
  const { child, tail } = startChild(t, {
    file: 'app/main.mjs',
    args: ['--shell=never'],
    env: isolatedEnv(home),
  });

  const discovery = await waitFor(() => discoveryIn(home), { label: '发现文件', tail });
  assert.equal(discovery.v, 1);
  assert.equal(discovery.pid, child.pid, '发现文件里的 pid 必须是真子进程自己');
  assert.match(discovery.url, /^http:\/\/127\.0\.0\.1:\d+$/, '只看回环地址');
  assert.match(discovery.token, /^[A-Za-z0-9_-]{43}$/, 'root token 是 43 字符 base64url');
  assert.ok(Number.isInteger(discovery.protocol), '发现文件必须带 protocol');

  const health = await getHealth(discovery.url);
  assert.equal(health.status, 200);
  assert.deepEqual(
    { ok: health.body.ok, pid: health.body.pid, protocol: health.body.protocol },
    { ok: true, pid: child.pid, protocol: discovery.protocol },
  );

  const status = await rpc(discovery.url, discovery.token, {
    action: 'host.status',
    params: {},
    client: { kind: 'shell' },
  });
  assert.equal(status.status, 200);
  assert.equal(status.body.ok, true);
  assert.equal(status.body.value.host.state, 'running');
  // U40：`--shell=never` 的主机没有起窗能力，壳三字段如实为空（没有偷偷拉起一个 Electron）。
  assert.deepEqual(status.body.value.host.shell, { attached: false, pid: null, windowOpen: false });

  const shutdown = await rpc(discovery.url, discovery.token, {
    action: 'host.shutdown',
    params: { reason: 'test' },
    client: { kind: 'shell' },
  });
  assert.equal(shutdown.status, 200);
  assert.equal(shutdown.body.ok, true);
  assert.equal(shutdown.body.value.accepted, true);

  const result = await waitExit(child);
  assert.equal(result.signal, null, `主机必须自然退出，不允许被信号杀掉；stderr：\n${tail()}`);
  assert.equal(result.code, 0, `host.shutdown 后退出码必须是 0；stderr：\n${tail()}`);
  assert.equal(existsSync(discovery.file), false, '正常退出清发现文件');
  assert.equal(existsSync(path.join(home, HOST_DIRECTORY, 'host.lock.json')), false, '正常退出清 host.lock.json');
});

test('entry: 非法 --shell 值一行 stderr 说清合法值，退出码 1，不建任何运行时文件', { timeout: 15_000 }, async (t) => {
  const home = await tempHome(t, 'bad-switch');
  const { child, tail } = startChild(t, {
    file: 'app/main.mjs',
    args: ['--shell=bogus'],
    env: isolatedEnv(home),
  });

  const result = await waitExit(child);
  assert.equal(result.signal, null);
  assert.equal(result.code, 1, `非法开关必须退出 1；stderr：\n${tail()}`);
  const lines = tail().trim().split(/\r?\n/).filter((line) => line !== '');
  assert.equal(lines.length, 1, `只允许一行 stderr，实际 ${lines.length} 行：\n${tail()}`);
  assert.match(lines[0], /--shell=never\|auto/, `最后一行必须可读且点明合法值，实际：${lines[0]}`);
  assert.equal(await discoveryIn(home), null, '非法开关不许启动主机，也不许发通告');
});

test('proxy: mcp/proxy.mjs 冷启动拉起真主机，17 个工具、serial_status 报 host.running:true', { timeout: 40_000 }, async (t) => {
  const home = await tempHome(t, 'proxy');
  const { child, tail } = startChild(t, {
    file: 'mcp/proxy.mjs',
    env: isolatedEnv(home),
  });
  let hostPid = null;
  t.after(() => {
    if (hostPid === null) return;
    try {
      process.kill(hostPid, 0);
      process.kill(hostPid, 'SIGKILL');
    } catch {
      // 已经退了。
    }
  });

  const lines = jsonLines(child.stdout);
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'u39-proxy-test' } },
  });
  const initialized = await lines.next();
  assert.equal(initialized.id, 1);
  assert.equal(initialized.result.serverInfo.name, 'skylight');
  assert.equal(initialized.result.serverInfo.version, '0.3.0');

  send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listed = await lines.next();
  assert.equal(listed.id, 2);
  assert.deepEqual(
    listed.result.tools.map((tool) => tool.name).sort(),
    [
      'debug_control', 'debug_experiment', 'debug_inspect', 'debug_session', 'debug_trace',
      'serial_close', 'serial_flash', 'serial_list', 'serial_open', 'serial_raw_read', 'serial_read',
      'serial_status', 'serial_wait', 'serial_write', 'ssh_close', 'ssh_exec', 'ssh_open',
    ],
    '工具表只有 17 个（12 既有 + v2.0 五工具），且与 host/mcp-face.js 同名',
  );

  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'serial_status', arguments: { project: 'C:/work/u39-proxy' } },
  });
  const called = await lines.next(20_000);
  assert.equal(called.id, 3);
  assert.equal(called.result.isError, undefined, `serial_status 不该是错误回包：${JSON.stringify(called.result)}`);
  const payload = JSON.parse(called.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.host.running, true);

  // 冷启动的证据：代理按 app/launch.mjs 拉起的是一台独立、可在 /health 上验证的真主机。
  const discovery = await waitFor(() => discoveryIn(home), { label: '代理拉起的主机发现文件', tail });
  hostPid = discovery.pid;
  assert.notEqual(discovery.pid, child.pid, '主机是代理 spawn 的另一个进程');
  const health = await getHealth(discovery.url);
  assert.deepEqual({ ok: health.body.ok, pid: health.body.pid }, { ok: true, pid: discovery.pid });

  // 新语义：MCP 代理仍连着时不是独占，Host 原子复核拒绝显式停止。
  const rejected = await rpc(discovery.url, discovery.token, {
    action: 'host.shutdown',
    params: { reason: 'test' },
    client: { kind: 'shell' },
  });
  assert.equal(rejected.body.ok, false, 'MCP 仍连接时不得停止主机');
  assert.equal(rejected.body.error.code, 'host/human-only');
  assert.equal(existsSync(discovery.file), true, '拒绝后主机仍在运行');

  child.stdin.end();
  const result = await waitExit(child);
  assert.equal(result.code, 0, `代理在 stdin 结束后应正常退出；stderr：\n${tail()}`);

  const shutdown = await rpc(discovery.url, discovery.token, {
    action: 'host.shutdown',
    params: { reason: 'test' },
    client: { kind: 'shell' },
  });
  assert.equal(shutdown.body.ok, true, `独占后关主机失败：${JSON.stringify(shutdown.body)}`);
  await waitFor(() => (existsSync(discovery.file) ? null : true), { label: '主机发现文件清理', tail });
});
