import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createMainHost } from '../app/main.mjs';
import { TOKEN_HEADER } from '../host/protocol.js';
import { tail } from '../scripts/serial-cli.mjs';

/**
 * item 84：本机 CLI 换宿主。
 *
 * 真独立主机（真子进程 `app/main.mjs` / 真 `createMainHost`：真 HTTP、真动作面、真鉴权、
 * 真发现文件、真 `/serialLog/stream`）+ 真 CLI 子进程，全部落在临时 SKYLIGHT_HOME/HOME
 * 里：不碰真实 `%LOCALAPPDATA%\skylight`、真实命名管道、真实串口/SSH、真实 `~/.dsh`。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'serial-cli.mjs');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(check, { label, timeoutMs = 15_000, intervalMs = 50, tailText = () => '' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = null;
    try {
      value = await check();
    } catch {
      value = null;
    }
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) {
      throw new Error(`${label} 超时（${timeoutMs}ms）${tailText() === '' ? '' : `\n${tailText()}`}`);
    }
    await sleep(intervalMs);
  }
}

function tempHome(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `serial-cli-standalone-${label}-`));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'skylight'), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    home,
    prefs: path.join(dir, 'launcher.json'),
    tmp: path.join(dir, 'tmp'),
  };
}

/** 隔离 env：SKYLIGHT_HOME/HOME/各平台状态目录与临时目录全指到 tempHome。 */
function isolatedEnv(space) {
  fs.mkdirSync(space.tmp, { recursive: true });
  return {
    ...process.env,
    SKYLIGHT_HOME: space.home,
    HOME: space.home,
    USERPROFILE: space.home,
    LOCALAPPDATA: path.join(space.dir, 'localappdata'),
    XDG_STATE_HOME: path.join(space.dir, 'state'),
    XDG_RUNTIME_DIR: path.join(space.dir, 'runtime'),
    TEMP: space.tmp,
    TMP: space.tmp,
    TMPDIR: space.tmp,
    APPDATA: path.join(space.dir, 'appdata'),
    IO_WORKBENCH_SHELL_SPAWN: 'never',
    DSH_SERIAL_CLI_DISCOVERY_FILE: '',
    DSH_SERIAL_LAUNCHER_PREFS: space.prefs,
    DSH_SERIAL_CLI_URL: '',
    DSH_SERIAL_CLI_TOKEN: '',
    DSH_SERIAL_APP_PATH: '',
    DSH_SERIAL_CLI_LAUNCHER: '',
  };
}

function spawnCli(space, args, extra = {}) {
  const id = randomUUID();
  const stdoutFile = path.join(space.dir, `${id}.stdout`);
  const stderrFile = path.join(space.dir, `${id}.stderr`);
  const stdout = fs.openSync(stdoutFile, 'w');
  const stderr = fs.openSync(stderrFile, 'w');
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env: { ...isolatedEnv(space), ...extra },
    stdio: ['ignore', stdout, stderr],
    windowsHide: true,
  });
  const result = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => {
      fs.closeSync(stdout);
      fs.closeSync(stderr);
      resolve({
        code,
        stdout: fs.readFileSync(stdoutFile, 'utf8').trim(),
        stderr: fs.readFileSync(stderrFile, 'utf8').trim(),
      });
    });
  });
  return { child, result };
}

async function runCli(space, args, extra = {}) {
  const { result } = spawnCli(space, args, extra);
  return await result;
}

function hostDiscoveryFile(space) {
  const directory = path.join(space.home, 'skylight');
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch {
    return null;
  }
  const name = names.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name === undefined) return null;
  const file = path.join(directory, name);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && typeof parsed.url === 'string'
      ? { file, ...parsed }
      : null;
  } catch {
    return null;
  }
}

async function rpc(discovery, body) {
  const response = await fetch(`${discovery.url}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: discovery.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, body: await response.json() };
}

async function shutdownHost(discovery) {
  const response = await rpc(discovery, {
    action: 'host.shutdown',
    params: { reason: 'test' },
    client: { kind: 'shell', pid: process.pid },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true, JSON.stringify(response.body));
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/**
 * 假 `/rpc` 宿主（B2-N1）：只回 `/health` 与 `/rpc`，记下每个请求的信封与 token 头。
 * 不碰真主机、真串口/SSH，也不读写真 `%LOCALAPPDATA%`——发现文件写在临时 SKYLIGHT_HOME 里。
 */
async function startFakeRpcHost(t) {
  const requests = [];
  const state = { reply: null };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/health') {
      json(200, { ok: true, pid: process.pid, state: 'running', protocol: 3, devSessionModelVersion: 1 });
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/rpc') {
      json(404, { ok: false, error: { code: 'host/not-found', message: `no ${url.pathname}` } });
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const envelope = JSON.parse(body);
      requests.push({ envelope, token: req.headers['x-skylight-token'] });
      const answer = state.reply === null ? { ok: true, value: {} } : state.reply(envelope);
      json(200, answer);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    state,
  };
}

/** 写一份独立主机发现文件（`host-<pid>-<token8>.json`），让 CLI 判活到假宿主。 */
function writeFakeDiscovery(space, url, token = 'fake-token') {
  const directory = path.join(space.home, 'skylight');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `host-${process.pid}-faketokn.json`);
  fs.writeFileSync(file, JSON.stringify({ v: 1, pid: process.pid, url, token, protocol: 3, devSessionModelVersion: 1 }), 'utf8');
  return file;
}

function killPid(pid) {
  if (!Number.isInteger(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // 已经退了。
  }
}

// ---------------------------------------------------------------------------
// 真子进程：`node app/main.mjs --shell=never` + 真 CLI
// ---------------------------------------------------------------------------

test('standalone host: 真 app/main.mjs 子进程——CLI host status / status / host open 全链路', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'child');
  const env = isolatedEnv(space);
  const child = spawn(process.execPath, [path.join(ROOT, 'app', 'main.mjs'), '--shell=never'], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
    windowsHide: true,
  });
  let hostPid = child.pid;
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });

  const discovery = await waitFor(() => hostDiscoveryFile(space), { label: '主机发现文件' });
  hostPid = discovery.pid;
  assert.equal(discovery.pid, child.pid);
  assert.equal(discovery.v, 1);
  assert.match(discovery.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(discovery.token, /^[A-Za-z0-9_-]{43}$/);

  const hostStatus = await runCli(space, ['host', 'status']);
  assert.equal(hostStatus.code, 0, hostStatus.stderr);
  assert.deepEqual(JSON.parse(hostStatus.stdout), {
    ok: true,
    host: { running: true, url: discovery.url, pid: child.pid },
  });

  const status = await runCli(space, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), { ok: true, action: 'status', sessions: [] });

  const open = await runCli(space, ['host', 'open']);
  assert.equal(open.code, 0, open.stderr);
  assert.equal(JSON.parse(open.stdout).already, true);

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  await shutdownHost(discovery);
  const result = await exited;
  assert.equal(result.signal, null);
  assert.equal(result.code, 0);
  assert.equal(fs.existsSync(discovery.file), false, '正常退出清发现文件');
  void hostPid;
});

test('standalone host: CLI host open 自动拉起真 Skylight 独立主机（不碰 DSH 桌面）', { timeout: 45_000 }, async (t) => {
  const space = tempHome(t, 'autolaunch');
  let spawnedPid = null;
  t.after(() => killPid(spawnedPid));

  const opened = await runCli(space, ['host', 'open', '--wait', '20']);
  assert.equal(opened.code, 0, `${opened.stdout}\n${opened.stderr}`);
  const body = JSON.parse(opened.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.launched, true);
  assert.equal(typeof body.host.url, 'string');
  assert.ok(Number.isInteger(body.host.pid));
  spawnedPid = body.host.pid;

  const discovery = await waitFor(() => hostDiscoveryFile(space), { label: '拉起后的发现文件' });
  assert.equal(discovery.pid, body.host.pid);
  assert.equal(discovery.url, body.host.url);
  assert.equal(processAlive(discovery.pid), true);

  const status = await runCli(space, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), { ok: true, action: 'status', sessions: [] });

  await shutdownHost(discovery);
  await waitFor(() => (processAlive(discovery.pid) ? null : true), { label: '拉起的主机退出', timeoutMs: 10_000 });
  await waitFor(() => (fs.existsSync(discovery.file) ? null : true), { label: '发现文件清理', timeoutMs: 5000 });
  spawnedPid = null;
});

// ---------------------------------------------------------------------------
// 进程内真主机（真 HTTP/动作面/流）+ 假串口服务：open/read/write/close/tail
// ---------------------------------------------------------------------------

function createFakeSerialService() {
  const sessions = new Map();
  const openCalls = [];
  const writes = [];
  let next = 0;
  let subscriberCount = 0;
  const subscriberWaiters = [];

  const makeSession = (id, options) => {
    const record = { id, path: options.path, baudRate: options.baudRate, state: 'open', lines: [] };
    const listeners = new Set();
    const session = {
      id,
      getInfo: () => ({ id, path: record.path, baudRate: record.baudRate, state: record.state }),
      getState: () => record.state,
      getSnapshot: () => ({ lines: record.lines.map((line) => ({ ...line })) }),
      getStats: () => ({
        totalBytes: 0,
        totalLines: record.lines.length,
        currentBufferLines: record.lines.length,
        currentBufferBytes: 0,
        droppedLines: 0,
        archivedLines: 0,
      }),
      subscribe(listener) {
        listeners.add(listener);
        subscriberCount += 1;
        for (const resolve of subscriberWaiters.splice(0)) resolve();
        listener({
          type: 'snapshot',
          session: { id, path: record.path, baudRate: record.baudRate },
          lines: record.lines.map((line) => ({ ...line })),
          droppedLines: 0,
          archivedLines: 0,
        });
        return () => {
          if (listeners.delete(listener)) subscriberCount -= 1;
        };
      },
      async write(data) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        writes.push({ id, bytes });
        return { bytesWritten: bytes.length };
      },
      async close() {
        record.state = 'closed';
        for (const listener of [...listeners]) listener({ type: 'state', state: 'disconnected' });
      },
      emitLine(text) {
        const line = { text, hostTime: Date.now() };
        record.lines.push(line);
        for (const listener of [...listeners]) listener({ type: 'data', lines: [{ ...line }] });
      },
    };
    sessions.set(id, { id, record, session });
    return session;
  };

  const service = {
    openCalls,
    writes,
    listSessions: () => [...sessions.values()].map(({ id, record }) => ({
      id,
      sessionType: 'serial',
      name: record.path,
      project: 'uncategorized',
      agent: null,
      openedBy: 'agent',
      openedAt: 1,
      state: record.state,
      presence: 'online',
      active: false,
      unread: false,
      path: record.path,
      baudRate: record.baudRate,
    })),
    getSession: (id) => sessions.get(id)?.session ?? null,
    async open(options) {
      openCalls.push(options);
      const id = `serial-${++next}`;
      return makeSession(id, options);
    },
    async close(id) {
      const entry = sessions.get(id);
      if (entry === undefined) return false;
      await entry.session.close();
      sessions.delete(id);
      return true;
    },
    async write(id, data) {
      const entry = sessions.get(id);
      if (entry === undefined) return false;
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
      writes.push({ id, bytes });
      return { bytesWritten: bytes.length };
    },
    subscribe(sessionId, listener, { scope } = {}) {
      const entry = sessions.get(sessionId);
      if (entry === undefined) {
        const error = new Error(`No active session ${sessionId}`);
        error.code = 'session/not-found';
        throw error;
      }
      return entry.session.subscribe(listener);
    },
    appendLine(id, text) {
      sessions.get(id)?.record.lines.push({ text, hostTime: Date.now() });
    },
    emitLine(id, text) {
      sessions.get(id)?.session.emitLine(text);
    },
    get subscriberCount() {
      return subscriberCount;
    },
    nextSubscriber() {
      if (subscriberCount > 0) return Promise.resolve();
      return new Promise((resolve) => subscriberWaiters.push(resolve));
    },
    dispose: async () => {},
  };
  return service;
}

async function startFakeHost(t, space, service) {
  const host = await createMainHost({
    directory: path.join(space.home, 'skylight'),
    dataDir: path.join(space.home, 'data'),
    logsDir: path.join(space.home, 'logs'),
    shellMode: 'never',
    services: () => ({ sessions: service, unavailable: [], dispose: async () => {} }),
    migrate: null,
    storageMigration: null,
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
    listen: async ({ url }) => ({ url, close: async () => {} }),
    warn: () => {},
  });
  t.after(() => host.dispose());
  return host;
}

test('standalone host: status/open/read/write/close 全链路经真 CLI 与真主机动作面', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'flow');
  const service = createFakeSerialService();
  await startFakeHost(t, space, service);

  const status = await runCli(space, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), { ok: true, action: 'status', sessions: [] });

  const opened = await runCli(space, [
    'open', '--port', 'COM18', '--baud', '115200', '--project-key', 'project-a',
    '--data-bits', '7', '--parity', 'even', '--stop-bits', '2',
  ]);
  assert.equal(opened.code, 0, opened.stderr);
  const openBody = JSON.parse(opened.stdout);
  assert.equal(openBody.ok, true);
  assert.equal(openBody.action, 'open');
  assert.equal(openBody.session.path, 'COM18');
  const sessionId = openBody.session.id;
  assert.equal(service.openCalls.length, 1);
  assert.equal(service.openCalls[0].path, 'COM18');
  assert.equal(service.openCalls[0].dataBits, 7);
  assert.equal(service.openCalls[0].parity, 'even');
  assert.equal(service.openCalls[0].stopBits, 2);
  assert.equal(service.openCalls[0].channel, 'cli');
  assert.equal(service.openCalls[0].projectKey, 'project-a');

  const written = await runCli(space, ['write', '--session', sessionId, '--data', 'AT\r\n']);
  assert.equal(written.code, 0, written.stderr);
  const writeBody = JSON.parse(written.stdout);
  assert.equal(writeBody.ok, true);
  assert.equal(writeBody.action, 'write');
  assert.equal(writeBody.bytesWritten, 4);
  assert.equal(service.writes.length, 1);
  assert.equal(service.writes[0].bytes.toString('utf8'), 'AT\r\n');

  service.appendLine(sessionId, '\u001b[32mRX_ALIVE\u001b[0m');
  service.appendLine(sessionId, 'plain line');
  const read = await runCli(space, ['read', '--session', sessionId, '--limit', '5']);
  assert.equal(read.code, 0, read.stderr);
  const readBody = JSON.parse(read.stdout);
  assert.equal(readBody.ok, true);
  assert.equal(readBody.action, 'read');
  assert.equal(readBody.totalLines, 2);
  assert.deepEqual(readBody.lines.map((line) => line.text), ['RX_ALIVE', 'plain line'], 'CLI read 去掉 ANSI');

  const closed = await runCli(space, ['close', '--session', sessionId]);
  assert.equal(closed.code, 0, closed.stderr);
  assert.deepEqual(JSON.parse(closed.stdout), {
    ok: true,
    action: 'close',
    sessionId,
    closed: true,
  });

  const afterClose = await runCli(space, ['read', '--session', sessionId]);
  assert.equal(afterClose.code, 1);
  assert.equal(JSON.parse(afterClose.stdout).error.code, 'session/not-found');
});

test('standalone host: tail 订阅 /serialLog/stream 匹配新行、忽略 snapshot、命中后关流', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'tail');
  const service = createFakeSerialService();
  await startFakeHost(t, space, service);
  const opened = JSON.parse((await runCli(space, ['open', '--port', 'COM18', '--project-key', 'project-a'])).stdout);
  const sessionId = opened.session.id;
  // 订阅前的旧行在 snapshot 里：旧 CLI 语义只匹配订阅后的新行。
  service.appendLine(sessionId, 'RX_MATCH old-before-tail');

  const { result } = spawnCli(space, [
    'tail', '--session', sessionId, '--pattern', 'RX_MATCH', '--timeout', '5000', '--max', '1',
  ]);
  await waitFor(() => service.subscriberCount > 0, { label: 'tail 订阅 /serialLog/stream' });
  service.emitLine(sessionId, 'noise before match');
  service.emitLine(sessionId, '\u001b[33mRX_MATCH 1\u001b[0m');
  const tailed = await result;
  assert.equal(tailed.code, 0, `${tailed.stdout}\n${tailed.stderr}`);
  assert.equal(tailed.stdout, 'RX_MATCH 1');
  await waitFor(() => (service.subscriberCount === 0 ? true : null), { label: 'tail 命中后关流' });
});

test('standalone host: tail 超时无命中退出码 2，并关闭流', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'tail-timeout');
  const service = createFakeSerialService();
  await startFakeHost(t, space, service);
  const opened = JSON.parse((await runCli(space, ['open', '--port', 'COM18', '--project-key', 'project-a'])).stdout);
  const sessionId = opened.session.id;

  const { result } = spawnCli(space, [
    'tail', '--session', sessionId, '--pattern', 'NEVER', '--timeout', '200', '--max', '1',
  ]);
  await waitFor(() => service.subscriberCount > 0, { label: 'tail 订阅' });
  const tailed = await result;
  assert.equal(tailed.code, 2, `${tailed.stdout}\n${tailed.stderr}`);
  assert.equal(tailed.stdout, '');
  await waitFor(() => (service.subscriberCount === 0 ? true : null), { label: 'tail 超时后关流' });
});

test('standalone host: tail 会话不存在输出 session/not-found、退出码 1', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'tail-missing');
  const service = createFakeSerialService();
  await startFakeHost(t, space, service);

  const tailed = await runCli(space, [
    'tail', '--session', 'serial-404', '--pattern', 'X', '--timeout', '2000',
  ]);
  assert.equal(tailed.code, 1, `${tailed.stdout}\n${tailed.stderr}`);
  const body = JSON.parse(tailed.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'session/not-found');
});

test('standalone host: tail 令牌不对时走 401 信封、退出码 1，不挂住', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'tail-auth');
  const service = createFakeSerialService();
  const host = await startFakeHost(t, space, service);

  const tailed = await runCli(space, [
    'tail', '--session', 'serial-1', '--pattern', 'X', '--timeout', '2000',
  ], {
    DSH_SERIAL_CLI_DISCOVERY_FILE: '',
    DSH_SERIAL_CLI_URL: host.url,
    DSH_SERIAL_CLI_TOKEN: 'wrong-token',
  });
  assert.equal(tailed.code, 1, `${tailed.stdout}\n${tailed.stderr}`);
  const body = JSON.parse(tailed.stdout);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'host/unauthorized');
});

test('standalone host: 鉴权失败与参数失败按主机错误信封输出、退出码 1', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'errors');
  const service = createFakeSerialService();
  const host = await startFakeHost(t, space, service);

  const badToken = await runCli(space, ['status'], {
    DSH_SERIAL_CLI_DISCOVERY_FILE: '',
    DSH_SERIAL_CLI_URL: host.url,
    DSH_SERIAL_CLI_TOKEN: 'wrong-token',
  });
  assert.equal(badToken.code, 1);
  const unauthorized = JSON.parse(badToken.stdout);
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.error.code, 'host/unauthorized');

  const invalid = await runCli(space, ['open', '--port', 'COM18', '--data-bits', '9']);
  assert.equal(invalid.code, 1);
  const validation = JSON.parse(invalid.stdout);
  assert.equal(validation.ok, false);
  assert.equal(validation.error.code, 'session/validation-failed');
});

// ---------------------------------------------------------------------------
// ssh-open / flash 映射回归：假 /rpc 宿主 + 真 CLI 子进程（评审 N1）
// ---------------------------------------------------------------------------

test('standalone host: ssh-open 映射 ssh.open 参数并保持成功/失败外形与退出码', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'ssh-open');
  const host = await startFakeRpcHost(t);
  writeFakeDiscovery(space, host.url, 'tok-ssh');

  host.state.reply = () => ({
    ok: true,
    value: {
      session: {
        id: 'ssh-1', transport: 'ssh', host: '10.0.0.40', user: 'root', port: 2222,
        label: 'root@10.0.0.40', state: 'connected',
      },
    },
  });
  const opened = await runCli(space, [
    'ssh-open', '--host', '10.0.0.40', '--user', 'root', '--port', '2222',
    '--identity-file', 'C:\\keys\\id_ed25519', '--profile', 'profile-managed',
    '--project-key', 'project-a',
  ]);
  assert.equal(opened.code, 0, opened.stderr);
  assert.equal(host.requests.length, 1);
  assert.equal(host.requests[0].token, 'tok-ssh', '走 x-skylight-token 鉴权');
  assert.equal(host.requests[0].envelope.action, 'ssh.open');
  assert.equal(host.requests[0].envelope.client.kind, 'cli');
  // 卡片的契约：host/user/port/identityFile/profileId/projectKey 逐字段映射（没给 password 就不发）。
  assert.deepEqual(host.requests[0].envelope.params, {
    host: '10.0.0.40',
    user: 'root',
    port: 2222,
    identityFile: 'C:\\keys\\id_ed25519',
    profileId: 'profile-managed',
    projectKey: 'project-a',
  });
  assert.deepEqual(JSON.parse(opened.stdout), {
    ok: true,
    action: 'ssh-open',
    session: {
      id: 'ssh-1', transport: 'ssh', host: '10.0.0.40', user: 'root', port: 2222,
      label: 'root@10.0.0.40', state: 'connected',
    },
  });

  // 失败：主机错误信封原样输出，退出码 1。
  host.state.reply = () => ({
    ok: false,
    error: { code: 'session/validation-failed', message: 'identityFile is not allowed with a managed profile' },
  });
  const failed = await runCli(space, [
    'ssh-open', '--host', '10.0.0.40', '--user', 'root', '--port', '2222',
    '--identity-file', 'C:\\keys\\id_ed25519', '--profile', 'profile-managed',
  ]);
  assert.equal(failed.code, 1, failed.stderr);
  assert.deepEqual(JSON.parse(failed.stdout), {
    ok: false,
    error: { code: 'session/validation-failed', message: 'identityFile is not allowed with a managed profile' },
  });
  assert.equal(host.requests[1].envelope.action, 'ssh.open');
  assert.equal('projectKey' in host.requests[1].envelope.params, false, '没给 --project-key 就不塞 projectKey');
});

test('standalone host: flash 原样透传 --json 对象并保持成功/失败外形与退出码', { timeout: 40_000 }, async (t) => {
  const space = tempHome(t, 'flash');
  const host = await startFakeRpcHost(t);
  writeFakeDiscovery(space, host.url, 'tok-flash');

  const argsObject = { port: 'COM18', firmware: 'fw.bin', baud: 921600, erase: true };
  host.state.reply = () => ({ ok: true, value: { flashed: true, bytes: 1024 } });
  const flashed = await runCli(space, ['flash', '--json', JSON.stringify(argsObject)]);
  assert.equal(flashed.code, 0, flashed.stderr);
  assert.equal(host.requests.length, 1);
  assert.equal(host.requests[0].token, 'tok-flash');
  assert.equal(host.requests[0].envelope.action, 'serial.flash');
  assert.deepEqual(host.requests[0].envelope.params, argsObject, '--json 原对象直传 serial.flash params');
  assert.deepEqual(JSON.parse(flashed.stdout), {
    ok: true,
    action: 'flash',
    result: { ok: true, value: { flashed: true, bytes: 1024 } },
  });

  // 失败：外层外形仍是 {ok:false, action:'flash', result}，退出码 1。
  host.state.reply = () => ({ ok: false, error: { code: 'serial/flash-failed', message: 'no bootloader response' } });
  const failed = await runCli(space, ['flash', '--json', '{"port":"COM18"}']);
  assert.equal(failed.code, 1, failed.stderr);
  assert.deepEqual(host.requests[1].envelope.params, { port: 'COM18' });
  assert.deepEqual(JSON.parse(failed.stdout), {
    ok: false,
    action: 'flash',
    result: { ok: false, error: { code: 'serial/flash-failed', message: 'no bootloader response' } },
  });
});

// ---------------------------------------------------------------------------
// tail 单测：帧解析、URL/鉴权与关闭（假 WebSocket，不真连）
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static last = null;

  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.listeners = new Map();
    this.readyState = 1;
    this.closed = false;
    FakeWebSocket.last = this;
  }

  on(event, listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  once(event, listener) {
    const wrapped = (...args) => {
      this.off(event, wrapped);
      listener(...args);
    };
    return this.on(event, wrapped);
  }

  off(event, listener) {
    const list = this.listeners.get(event) ?? [];
    this.listeners.set(event, list.filter((entry) => entry !== listener));
  }

  emit(event, ...args) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', 1000, '');
  }

  terminate() {
    this.closed = true;
    this.readyState = 3;
  }
}

test('tail 单测: 帧解析、流地址/鉴权查询串与命中后关闭', async () => {
  const printed = [];
  const promise = tail(
    { url: 'http://127.0.0.1:4321', token: 'tok-123' },
    { session: 'serial-1', pattern: 'RX_\\d+', mode: 'regex', timeout: '5000', max: '1' },
    { WebSocketImpl: FakeWebSocket, print: (line) => printed.push(line) },
  );
  const ws = FakeWebSocket.last;
  const url = new URL(ws.url);
  assert.equal(url.protocol, 'ws:');
  assert.equal(url.pathname, '/serialLog/stream');
  assert.equal(url.searchParams.get('devSessionId'), 'serial-1');
  assert.equal(url.searchParams.get('token'), 'tok-123');
  // 宿主接受 TCP 但永不完成升级时，tail 不许无限挂住（N7：ws 默认无握手超时）。
  assert.equal(ws.options?.handshakeTimeout, 10_000, 'tail 的 WebSocket 必须带 handshakeTimeout');

  ws.emit('open');
  ws.emit('message', JSON.stringify({ type: 'snapshot', lines: [{ text: 'RX_99 old' }] }));
  ws.emit('message', JSON.stringify({ type: 'stats', lines: [{ text: 'RX_1' }] }));
  assert.deepEqual(printed, [], 'snapshot/stats 不参与匹配');
  ws.emit('message', JSON.stringify({ type: 'data', lines: [{ text: 'noise' }, { text: '\u001b[32mRX_42\u001b[0m' }] }));

  assert.equal(await promise, 0);
  assert.deepEqual(printed, ['RX_42']);
  assert.equal(ws.closed, true, '命中 max 后关流');
});

test('tail 单测: 超时无命中返回 2 并关流；会话不存在返回 1', async () => {
  const printed = [];
  const timeoutPromise = tail(
    { url: 'http://127.0.0.1:4321', token: 'tok' },
    { session: 'serial-1', pattern: 'NEVER', timeout: '20', max: '1' },
    { WebSocketImpl: FakeWebSocket, print: (line) => printed.push(line) },
  );
  const timeoutWs = FakeWebSocket.last;
  timeoutWs.emit('open');
  assert.equal(await timeoutPromise, 2);
  assert.equal(timeoutWs.closed, true);
  assert.deepEqual(printed, []);

  const missingPromise = tail(
    { url: 'http://127.0.0.1:4321', token: 'tok' },
    { session: 'serial-404', pattern: 'X', timeout: '5000' },
    { WebSocketImpl: FakeWebSocket, print: (line) => printed.push(line) },
  );
  const missingWs = FakeWebSocket.last;
  missingWs.emit('open');
  missingWs.emit('close', 1008, 'session not found');
  assert.equal(await missingPromise, 1);
  const body = JSON.parse(printed.at(-1));
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'session/not-found');
});
