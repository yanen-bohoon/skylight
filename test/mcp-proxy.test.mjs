import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { discoveryFileName } from '../app/announce.mjs';
import { TOOLS, mcpErrorCode } from '../host/mcp-face.js';
import { PROTOCOL_VERSION, TOKEN_HEADER } from '../host/protocol.js';
import { createHostLink, createStdioServer, probeLiveHost, resolveAgent, resolveProject } from '../mcp/proxy.mjs';

/**
 * U20：stdio 代理；U22：代理身份与项目级令牌。
 *
 * 只换“外部世界”：管道 hello、/health 探针、spawn 与时钟是假的；发现文件是真文件，
 * `/client/register` 与 `/rpc` 打的是真 HTTP（假主机自己按 §4.1 判令牌）。工具表一律来自
 * `host/mcp-face.js`——本文件不写第二份工具清单，只按名字调用（G2 的另一面：测试也不该替
 * 代理记得工具表）。
 */

const token43 = (seed = 1) => Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + seed) & 0xff))
  .toString('base64url');

const HOST_PID = 4242;

/** 发现文件里的 root token（主机每次运行一把；测试里固定，好让假主机认得它）。 */
const ROOT_TOKEN = token43(9);

/**
 * 真 HTTP 假主机：`/health`、`/client/register` 与 `/rpc` 都按 §4.1 的信封作答。
 *
 * 令牌面照主机的规则：`/client/register` 只认 root token 并当场发一把**项目级令牌**，`/rpc`
 * 只认发出去的那把（拿 root token 直连会被拒——U22 要的正是这条）。`restart()` 是主机重启的
 * 替身：root token 换掉、已发的项目级令牌全部失效（§4.1）。
 */
async function startFakeHost(t, { pid = HOST_PID, rootToken = ROOT_TOKEN } = {}) {
  const health = { pid, state: 'running', protocol: PROTOCOL_VERSION };
  const actions = [];
  const registers = [];
  const issued = [];
  const expired = new Set();
  let root = rootToken;

  const send = (response, status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const unauthorized = (response) => send(response, 401, {
    ok: false, error: { code: 'host/unauthorized', message: 'token is missing, unknown, or revoked' },
  });
  /** 读完请求体再答（信封要求 body 是 JSON 对象）。 */
  const onBody = (request, done) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      done(body);
    });
  };

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/health') {
      send(response, 200, { ok: true, startedAt: 1, version: '0.0.0-test', ...health });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/client/register') {
      onBody(request, (body) => {
        const token = request.headers[TOKEN_HEADER];
        registers.push({ token, body });
        if (body === null || token !== root || expired.has(token)) return unauthorized(response);
        const projectToken = token43(20 + issued.length);
        issued.push(projectToken);
        send(response, 200, {
          clientId: issued.length,
          token: projectToken,
          scope: { level: 'project', projectKey: body.project },
        });
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/rpc') {
      onBody(request, (body) => {
        const token = request.headers[TOKEN_HEADER];
        actions.push({ action: body?.action, params: body?.params, token, client: body?.client });
        if (body === null) {
          send(response, 400, { ok: false, error: { code: 'session/validation-failed', message: 'bad json' } });
          return;
        }
        if (!issued.includes(token) || expired.has(token)) return unauthorized(response);
        send(response, 200, answerFor(body));
      });
      return;
    }
    send(response, 404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    url,
    health,
    actions,
    registers,
    issued,
    /** 主机重启的替身：换一把 root token，已发的项目级令牌全部失效（§4.1）。 */
    restart(nextRoot = token43(31)) {
      expired.add(root);
      for (const token of issued) expired.add(token);
      root = nextRoot;
      return nextRoot;
    },
  };
}

/** 假主机对三种用到的动作的契约回答。 */
function answerFor({ action, params }) {
  if (action === 'host.status') {
    return {
      ok: true,
      value: {
        host: { state: 'running', pid: HOST_PID, startedAt: 1, protocol: PROTOCOL_VERSION, version: '0.0.0-test', shell: {} },
        sessions: [],
      },
    };
  }
  if (action === 'sessions.list') return { ok: true, value: { projectKey: null, sessions: [] } };
  if (action === 'serial.open') return { ok: true, value: { sessionId: 'serial-1', path: params.path, baudRate: params.baudRate } };
  return { ok: true, value: {} };
}

/** 一份真落盘的发现文件（§3.7 的 `host-<pid>-<token8>.json`）。 */
function writeDiscovery(directory, { url, pid = HOST_PID, token = ROOT_TOKEN, protocol = PROTOCOL_VERSION } = {}) {
  const file = path.join(directory, discoveryFileName(pid, token));
  writeFileSync(file, JSON.stringify({ v: 1, pid, url, token, startedAt: 1, protocol }), 'utf8');
  return file;
}

/** 管道 hello 的应答（L1）：说 running 并指向发现文件。 */
const helloFor = (discoveryFile, { pid = HOST_PID } = {}) => ({
  v: 1, op: 'hello', ok: true, pid, state: 'running', protocol: PROTOCOL_VERSION, startedAt: 1, discoveryFile,
});

const aliveHealth = () => async () => ({ state: 'alive', pid: HOST_PID });

/**
 * 进程替身：`exitCode` 走“拿到手就已经死了”的同步路径；`exit` 走真事件路径（能带
 * stderr 尾行）。两者都不需要真的 spawn，测试因此毫秒级。
 */
function fakeChild({ exitCode = null, exit = null, stderrText = null } = {}) {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.exitCode = Number.isInteger(exitCode) ? exitCode : null;
  if (exit !== null) {
    setImmediate(() => {
      if (stderrText !== null) child.stderr.emit('data', stderrText);
      child.emit('exit', exit, null);
      child.emit('close', exit, null);
    });
  }
  return child;
}

function linkFor({ directory, hello, spawn, probeHealth, settle, now, sleep, warn = () => {}, ...identity }) {
  return createHostLink({
    directory,
    pipe: '\\\\.\\pipe\\u20-proxy-test',
    lockFile: path.join(directory, 'host.lock.json'),
    hello,
    readLock: async () => ({ value: undefined }),
    probeHealth: probeHealth ?? aliveHealth(),
    ...(spawn === undefined ? {} : { spawn }),
    ...(settle === undefined ? {} : { settle }),
    ...(now === undefined ? {} : { now }),
    ...(sleep === undefined ? {} : { sleep }),
    ...identity,
    warn,
  });
}

/** 按行读 stdio 的服务端输出。 */
function lineReader(stream) {
  const inbox = [];
  const waiters = [];
  const lines = [];
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      lines.push(line);
      inbox.push(JSON.parse(line));
      for (const resolve of waiters.splice(0)) resolve();
    }
  });
  return {
    lines,
    get pending() { return inbox.length; },
    async next() {
      while (inbox.length === 0) await new Promise((resolve) => waiters.push(resolve));
      return inbox.shift();
    },
  };
}

function collect(stream) {
  let text = '';
  stream.setEncoding?.('utf8');
  stream.on('data', (chunk) => { text += chunk; });
  return () => text;
}

const toolCall = (id, name, args = {}) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
});

const tempDir = async (t, prefix = 'u20-proxy-') => {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

/**
 * 一次真的 stdio 会话：`initialize`（可带 `clientInfo`）→ 一次 `tools/call`，回的是那次响应的载荷。
 *
 * 身份解析的线上证据要从这里过：`clientInfo.name` 只在 initialize 到得了代理。
 */
async function stdioCall(host, name, args = {}, { clientInfo = undefined } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  createStdioServer({ host, input, output, stderr: new PassThrough() });
  const client = lineReader(output);
  const params = { protocolVersion: '2025-06-18', ...clientInfo === undefined ? {} : { clientInfo } };
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params })}\n`);
  await client.next();
  input.write(`${JSON.stringify(toolCall(2, name, args))}\n`);
  const answered = await client.next();
  return JSON.parse(answered.result.content[0].text);
}

test('stdio: newline framing, stdout carries protocol messages only, diagnostics go to stderr', async () => {
  const seen = [];
  const host = {
    async callTool(name, args) {
      seen.push({ name, args });
      return { ok: true, value: { sessions: [] } };
    },
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  createStdioServer({ host, input, output, stderr });
  const client = lineReader(output);
  const diagnostics = collect(stderr);

  // 分帧：半行不许应答；补上换行才处理。
  const initialize = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' },
  });
  input.write(initialize.slice(0, 10));
  assert.equal(client.pending, 0, 'a partial line must not be answered');
  input.write(`${initialize.slice(10)}\n`);
  const init = await client.next();
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.serverInfo.version, '0.2.0', 'SERVER_INFO 从 mcp-face 来');

  input.write(`${JSON.stringify(toolCall(2, 'serial_list'))}\n`);
  const listed = await client.next();
  assert.equal(listed.id, 2);
  assert.deepEqual(JSON.parse(listed.result.content[0].text), { ok: true, sessions: [] });
  assert.deepEqual(seen, [{ name: 'serial_list', args: {} }]);

  // 参数错由工具层直接拒：不落主机。
  input.write(`${JSON.stringify(toolCall(3, 'serial_write', { sessionId: 'serial-1' }))}\n`);
  const rejected = await client.next();
  assert.equal(rejected.result.isError, true);
  assert.equal(JSON.parse(rejected.result.content[0].text).error.code, 'tool/invalid-arguments');
  assert.equal(seen.length, 1, '参数错不落主机');

  // 坏 JSON：协议回 -32700，诊断只进 stderr。
  input.write('not json\n');
  const garbage = await client.next();
  assert.equal(garbage.error.code, -32700);
  assert.match(diagnostics(), /不是 JSON/);

  // stdout 的每一行都是协议消息，诊断不在其中。
  assert.ok(client.lines.length >= 4);
  for (const line of client.lines) {
    const parsed = JSON.parse(line);
    assert.equal(parsed.jsonrpc, '2.0');
  }
  assert.ok(!client.lines.some((line) => line.includes('不是 JSON')));
});

test('stdio: tools/list and initialize are the host/mcp-face.js definitions', async () => {
  const host = { callTool: async () => ({ ok: true, value: {} }) };
  const input = new PassThrough();
  const output = new PassThrough();
  createStdioServer({ host, input, output, stderr: new PassThrough() });
  const client = lineReader(output);

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  const listed = await client.next();
  // 逐字就是那唯一一份：代理里没有第二张表（G2 / §9.1 第 8 条）。
  assert.deepEqual(listed.result.tools, TOOLS);
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), [
    'serial_status', 'serial_list', 'serial_open', 'serial_write', 'serial_read', 'serial_close',
    'ssh_open', 'ssh_exec', 'ssh_close',
  ]);

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  const initialized = await client.next();
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initialized.result.serverInfo, { name: 'dsh-pane-serial', version: '0.2.0' });
  assert.match(initialized.result.instructions, /host-launch-failed/);
});

test('stdio: notifications are absorbed and unknown request methods answer -32601', async () => {
  const host = { callTool: async () => ({ ok: true, value: {} }) };
  const input = new PassThrough();
  const output = new PassThrough();
  createStdioServer({ host, input, output, stderr: new PassThrough() });
  const client = lineReader(output);

  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })}\n`);
  assert.equal(client.pending, 0, '通知不回应');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'resources/list' })}\n`);
  const unknown = await client.next();
  assert.equal(unknown.id, 7);
  assert.equal(unknown.error.code, -32601);
  assert.equal(client.pending, 0, '通知没有补回包');
});

test('launch: connects to a running host and never spawns twice', async (t) => {
  const directory = await tempDir(t);
  const host = await startFakeHost(t);
  const rootToken = ROOT_TOKEN;
  const discoveryFile = writeDiscovery(directory, { url: host.url, token: rootToken });
  const spawns = [];
  const link = linkFor({
    directory,
    hello: async () => helloFor(discoveryFile),
    spawn: (options) => { spawns.push(options); return fakeChild(); },
  });

  const first = await link.callTool('serial_list', {});
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const second = await link.callTool('serial_list', {});
  assert.equal(second.ok, true, JSON.stringify(second.error));

  assert.deepEqual(spawns, [], '主机已经在跑：附着，不启动第二个（L1）');
  assert.deepEqual(host.actions.map((entry) => entry.action), ['sessions.list', 'sessions.list']);
  // U22（§4.1 K3）：注册一次换出项目级令牌，之后每个 /rpc 都带它，root token 不再出现在请求头上。
  assert.equal(host.registers.length, 1, '/client/register 只调一次（不每调用注册）');
  assert.equal(host.registers[0].token, rootToken, '注册本身用的是发现文件里的 root token');
  assert.equal(host.registers[0].body.kind, 'mcp');
  assert.equal(host.registers[0].body.pid, process.pid);
  const [projectToken] = host.issued;
  assert.notEqual(projectToken, rootToken, '换出的令牌不是 root token');
  assert.deepEqual(host.actions.map((entry) => entry.token), [projectToken, projectToken], '/rpc 带的是项目级令牌');
  assert.equal(link.launched(), false);
});

test('launch: one spawn attempt on the first failure, then host-not-running, no retry loop', async (t) => {
  const directory = await tempDir(t);
  const spawns = [];
  const link = linkFor({
    directory,
    hello: async () => null,
    // exit 2 = 另一个实例拿到锁，但它的管道没有应答：启动器回 host/not-running。
    spawn: (options) => { spawns.push(options.shellMode); return fakeChild({ exitCode: 2 }); },
  });

  const first = await link.callTool('serial_list', {});
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'host-not-running');
  assert.match(first.error.message, /owner/);

  const second = await link.callTool('serial_list', {});
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'host-not-running');

  assert.deepEqual(spawns, ['auto'], '只在第一次失败时 spawn 一次，且是 --shell=auto');
  assert.equal(link.launched(), true, '第二次调用不再拉起');
});

test('launch: proxy never calls host.window.show on the --shell=auto path', async (t) => {
  const directory = await tempDir(t);
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const spawns = [];
  const link = linkFor({
    directory,
    hello: async () => null, // 一开始没有主机，第一次调用必须拉起
    spawn: (options) => { spawns.push(options.shellMode); return fakeChild(); },
    // 主机 spawn 后 ready 的替身：hello 与发现文件都是真的，只有“等”被跳过。
    settle: async () => ({
      exited: false,
      ready: true,
      hello: helloFor(discoveryFile),
      url: host.url,
      discoveryFile,
    }),
  });

  const result = await link.callTool('serial_list', {});
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(spawns, ['auto'], '代理路径固定 --shell=auto（主机 ready 后自己 spawn 壳）');
  assert.deepEqual(host.actions.map((entry) => entry.action), ['sessions.list']);
  assert.ok(
    !host.actions.some((entry) => entry.action === 'host.window.show'),
    '代理不得调 host.window.show（N5：双壳竞态）',
  );
});

test('launch: concurrent first calls share the single spawn attempt', async (t) => {
  const directory = await tempDir(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let spawns = 0;
  const link = linkFor({
    directory,
    hello: async () => { await gate; return null; },
    spawn: () => { spawns += 1; return fakeChild({ exitCode: 2 }); },
  });

  // 两个调用同时发现“没有主机”：只能 spawn 一个。
  const first = link.callTool('serial_list', {});
  const second = link.callTool('serial_status', {});
  release();
  const [listed, status] = await Promise.all([first, second]);
  assert.equal(listed.ok, false);
  assert.equal(status.ok, false);
  assert.equal(spawns, 1, '并发调用共享同一次拉起（不许双 spawn）');
});

test('launch: host/start-failed becomes host-launch-failed with details and the stderr tail', async (t) => {
  const directory = await tempDir(t);
  const link = linkFor({
    directory,
    hello: async () => null,
    spawn: () => fakeChild({ exit: 1, stderrText: 'boot: cannot bind COM3\n' }),
  });

  const result = await link.callTool('serial_status', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, mcpErrorCode('host/start-failed'));
  assert.equal(result.error.code, 'host-launch-failed');
  assert.equal(result.error.details.reason, 'exit-1');
  assert.match(result.error.message, /已尝试启动主机但失败/);
  assert.match(result.error.message, /boot: cannot bind COM3$/, 'stderr 尾行必须带回给 agent');
  assert.ok(!JSON.stringify(result).includes('host/start-failed'), 'MCP 结果里永不出现主机面码');
});

test('launch: host/start-timeout becomes host-launch-failed with reason timeout', async (t) => {
  const directory = await tempDir(t);
  // 60s 预算不真等：等就绪的 settle 直接说“没退出也没就绪”，时钟每读一次就走到 deadline。
  let clock = 1_000_000;
  const link = linkFor({
    directory,
    hello: async () => null,
    spawn: () => fakeChild(), // 一直活着，从不 ready
    settle: async () => ({ exited: false, ready: false }),
    now: () => { const at = clock; clock += 60_000; return at; },
  });

  const result = await link.callTool('serial_list', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'host-launch-failed');
  assert.equal(result.error.details.reason, 'timeout');
  assert.ok(!JSON.stringify(result).includes('host/start-timeout'));
});

test('serial_status: probes /health for pid and protocol before reporting running', async (t) => {
  const directory = await tempDir(t);
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const link = linkFor({ directory, hello: async () => helloFor(discoveryFile), spawn: () => fakeChild() });

  // 先建立一次连接（也让 proxy 记住这一台主机）。
  assert.equal((await link.callTool('serial_list', {})).ok, true);
  assert.equal(host.actions.filter((entry) => entry.action === 'host.status').length, 0);

  const healthy = await link.callTool('serial_status', {});
  assert.deepEqual(healthy, { ok: true, value: { host: { running: true }, sessions: [] } });
  assert.equal(host.actions.filter((entry) => entry.action === 'host.status').length, 1);

  // 进程还在、端口也通，但 /health 的 protocol 不对：不许报 running。
  host.health.protocol = PROTOCOL_VERSION + 1;
  const staleProtocol = await link.callTool('serial_status', {});
  assert.equal(staleProtocol.ok, false);
  assert.equal(staleProtocol.error.code, 'host-not-running');
  host.health.protocol = PROTOCOL_VERSION;

  // 端口答的 pid 不是发现文件里那一个：同样不许报 running。
  host.health.pid = HOST_PID + 1;
  const wrongPid = await link.callTool('serial_status', {});
  assert.equal(wrongPid.ok, false);
  assert.equal(wrongPid.error.code, 'host-not-running');

  assert.equal(host.actions.filter((entry) => entry.action === 'host.status').length, 1, '探活失败不落 host.status');
});

test('probe: /health protocol and pid are read from the body, not assumed', async () => {
  const live = await probeLiveHost('http://127.0.0.1:1', { fetchImpl: async () => ({ ok: true, async json() { return { ok: true, pid: 7, protocol: 2, state: 'running' }; } }) });
  assert.deepEqual(live, { alive: true, pid: 7, protocol: 2, state: 'running' });
  const dead = await probeLiveHost('http://127.0.0.1:1', { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(dead, { alive: false });
});

/* ─────────────────────────── U22：身份解析与令牌 ─────────────────────────── */

test('identity: project resolution order is flag > env > cwd', async (t) => {
  // 纯解析：三档依序压过下一档；空白等于没给（空白项目键会把所有会话推进同一个桶）。
  assert.equal(resolveProject({ flag: 'C:/work/flag', env: { DSH_IO_WORKBENCH_PROJECT: 'C:/work/env' }, cwd: 'C:/work/cwd' }), 'C:/work/flag');
  assert.equal(resolveProject({ env: { DSH_IO_WORKBENCH_PROJECT: 'C:/work/env' }, cwd: 'C:/work/cwd' }), 'C:/work/env');
  assert.equal(resolveProject({ cwd: 'C:/work/cwd' }), 'C:/work/cwd');
  assert.equal(resolveProject({ flag: '   ', env: { DSH_IO_WORKBENCH_PROJECT: 'C:/work/env' }, cwd: 'C:/work/cwd' }), 'C:/work/env');
  // 只 trim、不改写路径：主机按逐字比较项目键（K3 第 2 条）。
  assert.equal(resolveProject({ flag: ' C:/work/flag ' }), 'C:/work/flag');

  // 线上：注册请求里的 `project` 就是这一档的值，代理不自己拼第二个键。
  const directory = await tempDir(t, 'u22-project-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const hello = async () => helloFor(discoveryFile);

  const viaFlag = linkFor({
    directory,
    hello,
    argv: ['--project', 'C:/work/flag'],
    env: { DSH_IO_WORKBENCH_PROJECT: 'C:/work/env' },
    cwd: 'C:/work/cwd',
  });
  assert.equal((await viaFlag.callTool('serial_list', {})).ok, true);
  const viaEnv = linkFor({ directory, hello, argv: [], env: { DSH_IO_WORKBENCH_PROJECT: 'C:/work/env' }, cwd: 'C:/work/cwd' });
  assert.equal((await viaEnv.callTool('serial_list', {})).ok, true);
  const viaCwd = linkFor({ directory, hello, argv: [], env: {}, cwd: 'C:/work/cwd' });
  assert.equal((await viaCwd.callTool('serial_list', {})).ok, true);

  assert.deepEqual(
    host.registers.map((entry) => entry.body.project),
    ['C:/work/flag', 'C:/work/env', 'C:/work/cwd'],
    '注册时的 project 按 flag > env > cwd',
  );
});

test('identity: agent resolution order is flag > env > clientInfo.name', async (t) => {
  // 纯解析：三档依序压过下一档；都没有就不带 agent（不编名字）。
  assert.equal(resolveAgent({ flag: 'flag-agent', env: { DSH_AGENT_NAME: 'env-agent' }, clientInfoName: 'mcp-agent' }), 'flag-agent');
  assert.equal(resolveAgent({ env: { DSH_AGENT_NAME: 'env-agent' }, clientInfoName: 'mcp-agent' }), 'env-agent');
  assert.equal(resolveAgent({ clientInfoName: 'mcp-agent' }), 'mcp-agent');
  assert.equal(resolveAgent({}), null);

  const directory = await tempDir(t, 'u22-agent-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const hello = async () => helloFor(discoveryFile);
  const clientInfo = { name: 'mcp-agent', version: '1.0.0' };

  // 第三档接的是 initialize 的 clientInfo.name（不是摆设），旗标与 env 各压它一次。
  const viaClientInfo = linkFor({ directory, hello, argv: [], env: {} });
  await stdioCall(viaClientInfo, 'serial_list', {}, { clientInfo });
  const viaFlag = linkFor({ directory, hello, argv: ['--agent-name', 'flag-agent'], env: { DSH_AGENT_NAME: 'env-agent' } });
  await stdioCall(viaFlag, 'serial_list', {}, { clientInfo });
  const viaEnv = linkFor({ directory, hello, argv: [], env: { DSH_AGENT_NAME: 'env-agent' } });
  await stdioCall(viaEnv, 'serial_list', {}, { clientInfo });

  assert.deepEqual(
    host.registers.map((entry) => entry.body.agent),
    ['mcp-agent', 'flag-agent', 'env-agent'],
    '注册时的 agent 按 flag > env > clientInfo.name',
  );
});

test('identity: tool args never carry project or agent', async (t) => {
  const directory = await tempDir(t, 'u22-args-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const link = linkFor({
    directory,
    hello: async () => helloFor(discoveryFile),
    project: 'C:/work/a',
    agent: 'u22',
  });

  // agent 塞什么身份字段都不该到 `/rpc` 的 params 里：身份由令牌注入（§4.7 K3）。
  const result = await link.callTool('serial_list', {
    project: 'C:/work/b',
    projectKey: 'C:/work/b',
    agent: 'someone-else',
    scope: { level: 'global' },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(host.actions[0].params, {}, '身份字段不进 params（放进去只会被主机判成越权）');
  assert.equal(host.registers[0].body.project, 'C:/work/a', '项目来自身份解析，不来自工具参数');
  assert.equal(host.registers[0].body.agent, 'u22', 'agent 来自身份解析，不来自工具参数');
});

test('identity: host/unauthorized re-reads the discovery file, re-registers and retries once', async (t) => {
  const directory = await tempDir(t, 'u22-unauthorized-');
  const host = await startFakeHost(t);
  const firstFile = writeDiscovery(directory, { url: host.url });
  let currentFile = firstFile;
  let hellos = 0;
  const link = linkFor({
    directory,
    hello: async () => { hellos += 1; return helloFor(currentFile); },
    project: 'C:/work/a',
  });
  const call = () => stdioCall(link, 'serial_list', {});

  assert.equal((await call()).ok, true);
  const [firstToken] = host.issued;
  assert.deepEqual(host.actions.map((entry) => entry.token), [firstToken], '先带注册换出的项目级令牌');

  // 主机重启：root token 换掉、旧项目级令牌全部失效（§4.1），发现文件换成新的那一份。
  const newRoot = host.restart();
  rmSync(firstFile);
  currentFile = writeDiscovery(directory, { url: host.url, token: newRoot });
  const hellosBefore = hellos;

  const recovered = await call();
  assert.equal(recovered.ok, true, JSON.stringify(recovered.error));
  assert.ok(hellos > hellosBefore, '令牌失效后要重读发现文件，不是拿缓存重试');
  assert.equal(host.registers.length, 2, '重注册一次，不是每调用注册');
  assert.equal(host.registers[1].token, newRoot, '重注册用的是新发现文件里的 root token');
  const tokens = host.actions.map((entry) => entry.token);
  assert.equal(tokens.length, 3, '一次被拒 + 一次成功');
  assert.equal(tokens[0], firstToken);
  assert.equal(tokens[1], firstToken, '第一次重试仍带旧令牌，被主机的 401 拒掉');
  assert.notEqual(tokens[2], firstToken);
  assert.ok(host.issued.includes(tokens[2]), '成功的第二次带的是重注册换出的新令牌');

  // 只重试一次：再重启一次但不换发现文件（root token 已是旧的），不许进重试循环。
  host.restart(token43(32));
  const stuck = await call();
  assert.equal(stuck.ok, false);
  assert.equal(stuck.error.code, 'host-unauthorized', '主机码 host/unauthorized 到 MCP 面换成 host-unauthorized（§4.7）');
  assert.equal(host.actions.length, 4, '只多一次 /rpc：重试上限是 1');
});
