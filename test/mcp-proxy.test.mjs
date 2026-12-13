import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { discoveryFileName } from '../app/announce.mjs';
import { TOOLS, mcpErrorCode } from '../host/mcp-face.js';
import { PROTOCOL_VERSION, TOKEN_HEADER } from '../host/protocol.js';
import { createHostLink, createStdioServer, probeLiveHost } from '../mcp/proxy.mjs';

/**
 * U20：stdio 代理。
 *
 * 只换“外部世界”：管道 hello、/health 探针、spawn 与时钟是假的；发现文件是真文件，
 * `/rpc` 打的是真 HTTP。工具表一律来自 `host/mcp-face.js`——本文件不写第二份工具清单，
 * 只按名字调用（G2 的另一面：测试也不该替代理记得工具表）。
 */

const token43 = (seed = 1) => Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + seed) & 0xff))
  .toString('base64url');

const HOST_PID = 4242;

/** 真 HTTP 假主机：`/health` 与 `/rpc` 都按 §4.1 的信封作答。 */
async function startFakeHost(t, { pid = HOST_PID } = {}) {
  const health = { pid, state: 'running', protocol: PROTOCOL_VERSION };
  const actions = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, startedAt: 1, version: '0.0.0-test', ...health }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/rpc') {
      let raw = '';
      request.on('data', (chunk) => { raw += chunk; });
      request.on('end', () => {
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: { code: 'session/validation-failed', message: 'bad json' } }));
          return;
        }
        actions.push({ action: body.action, params: body.params, token: request.headers[TOKEN_HEADER], client: body.client });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(answerFor(body)));
      });
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url, health, actions };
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
function writeDiscovery(directory, { url, pid = HOST_PID, token = token43(9), protocol = PROTOCOL_VERSION } = {}) {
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

function linkFor({ directory, hello, spawn, probeHealth, settle, now, sleep, warn = () => {} }) {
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
  const token = token43(9);
  const discoveryFile = writeDiscovery(directory, { url: host.url, token });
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
  assert.deepEqual(host.actions.map((entry) => entry.token), [token, token], '/rpc 带的是发现文件里的令牌');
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
