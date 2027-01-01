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
import { CORE_PAGE_TOOLS_BYTES, MAX_PAGE_TOOLS_BYTES } from '../host/mcp-catalog.js';
import { PROTOCOL_VERSION, DEV_SESSION_MODEL_VERSION, TOKEN_HEADER } from '../host/protocol.js';
import { createHostLink, createStdioServer, probeLiveHost, resolveAgent, projectOf } from '../mcp/proxy.mjs';
import * as proxyModule from '../mcp/proxy.mjs';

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
async function startFakeHost(t, { pid = HOST_PID, rootToken = ROOT_TOKEN, registerGate = null } = {}) {
  const health = { pid, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION };
  const actions = [];
  const mcpCalls = [];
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
        void (async () => {
          const token = request.headers[TOKEN_HEADER];
          registers.push({ token, body });
          if (body === null || token !== root || expired.has(token)) {
            unauthorized(response);
            return;
          }
          // §5.4.3：kind:'mcp' 必须显式给合法项目键（缺省不再落 uncategorized）。
          if (body.kind === 'mcp' && (typeof body.project !== 'string' || body.project.trim() === '')) {
            send(response, 400, {
              ok: false,
              error: { code: 'session/validation-failed', message: 'projectKey must be a non-empty string' },
            });
            return;
          }
          if (typeof registerGate === 'function') await registerGate(body);
          const projectToken = token43(20 + issued.length);
          issued.push(projectToken);
          send(response, 200, {
            clientId: issued.length,
            token: projectToken,
            scope: { level: 'project', projectKey: typeof body.project === 'string' ? body.project.trim() : body.project },
          });
        })();
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/mcp') {
      onBody(request, (body) => {
        const token = request.headers[TOKEN_HEADER];
        mcpCalls.push({ body, token });
        if (!issued.includes(token) || expired.has(token)) return unauthorized(response);
        const id = body?.id;
        const text = JSON.stringify({ ok: true, tool: body?.params?.name, probes: [] });
        send(response, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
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
    mcpCalls,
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
        host: { state: 'running', pid: HOST_PID, startedAt: 1, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION, version: '0.0.0-test', shell: {} },
        sessions: [],
      },
    };
  }
  if (action === 'sessions.list') return { ok: true, value: { projectKey: null, sessions: [] } };
  if (action === 'serial.open') return { ok: true, value: { sessionId: 'serial-1', path: params.path, baudRate: params.baudRate } };
  return { ok: true, value: {} };
}

/** 一份真落盘的发现文件（§3.7 的 `host-<pid>-<token8>.json`）。 */
function writeDiscovery(directory, { url, pid = HOST_PID, token = ROOT_TOKEN, protocol = PROTOCOL_VERSION, devSessionModelVersion = DEV_SESSION_MODEL_VERSION } = {}) {
  const file = path.join(directory, discoveryFileName(pid, token));
  writeFileSync(file, JSON.stringify({ v: 1, pid, url, token, startedAt: 1, protocol, devSessionModelVersion }), 'utf8');
  return file;
}

/** 管道 hello 的应答（L1）：说 running 并指向发现文件。 */
const helloFor = (discoveryFile, { pid = HOST_PID } = {}) => ({
  v: 1, op: 'hello', ok: true, pid, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION, startedAt: 1, discoveryFile,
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
    // 不把测试进程的 argv/env 漏进代理解析：只有用例显式传入的才算。
    argv: [],
    env: {},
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

const sleepMs = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** 条件轮询（带超时上限）：不假设负载下的固定等待时长。 */
async function waitForCondition(predicate, { label, timeoutMs = 10_000, intervalMs = 5 }) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`waitForCondition 超时（${timeoutMs}ms）：${label}`);
    await sleepMs(intervalMs);
  }
}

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
  assert.equal(init.result.serverInfo.version, '0.3.0', 'SERVER_INFO 从 mcp-face 来');

  input.write(`${JSON.stringify(toolCall(2, 'serial_list', { project: 'C:/work/demo' }))}\n`);
  const listed = await client.next();
  assert.equal(listed.id, 2);
  assert.deepEqual(JSON.parse(listed.result.content[0].text), { ok: true, sessions: [] });
  assert.deepEqual(seen, [{ name: 'serial_list', args: { project: 'C:/work/demo' } }]);

  // 参数错由工具层直接拒：不落主机。缺显式 project 与缺业务字段都算。
  input.write(`${JSON.stringify(toolCall(3, 'serial_write', { devSessionId: 'serial-1' }))}\n`);
  const rejected = await client.next();
  assert.equal(rejected.result.isError, true);
  const rejectedPayload = JSON.parse(rejected.result.content[0].text);
  assert.equal(rejectedPayload.error.code, 'tool/invalid-arguments');
  assert.match(rejectedPayload.error.message, /missing required argument project/);
  assert.equal(seen.length, 1, '参数错不落主机');

  input.write(`${JSON.stringify(toolCall(4, 'serial_write', { project: 'C:/work/demo', devSessionId: 'serial-1' }))}\n`);
  const missingText = await client.next();
  assert.equal(missingText.result.isError, true);
  assert.match(JSON.parse(missingText.result.content[0].text).error.message, /missing required argument text/);
  assert.equal(seen.length, 1, '带 project 的参数错同样不落主机');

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
  // 工具名与 inputSchema 逐字就是 mcp-face 的唯一一份；目录页只压缩描述以守住 18432 B。
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name));
  assert.deepEqual(listed.result.tools.map((tool) => tool.inputSchema), TOOLS.map((tool) => tool.inputSchema));
  assert.equal(Buffer.byteLength(JSON.stringify(listed.result.tools), 'utf8'), CORE_PAGE_TOOLS_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(listed.result.tools), 'utf8') <= MAX_PAGE_TOOLS_BYTES);
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), [
    'serial_status', 'serial_list', 'serial_open', 'serial_write', 'serial_read', 'serial_close',
    'ssh_open', 'ssh_exec', 'ssh_close', 'serial_flash', 'serial_wait', 'serial_raw_read',
    'debug_session', 'debug_inspect', 'debug_control', 'debug_trace', 'debug_experiment',
  ]);

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  const initialized = await client.next();
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initialized.result.serverInfo, { name: 'skylight', version: '0.3.0' });
  assert.match(initialized.result.instructions, /host-launch-failed/);
  assert.match(initialized.result.instructions, /explicit project/i);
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

  const first = await link.callTool('serial_list', { project: 'C:/work/demo' });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const second = await link.callTool('serial_list', { project: 'C:/work/demo' });
  assert.equal(second.ok, true, JSON.stringify(second.error));

  assert.deepEqual(spawns, [], '主机已经在跑：附着，不启动第二个（L1）');
  assert.deepEqual(host.actions.map((entry) => entry.action), ['sessions.list', 'sessions.list']);
  // U22（§4.1 K3）：注册一次换出项目级令牌，之后每个 /rpc 都带它，root token 不再出现在请求头上。
  assert.equal(host.registers.length, 1, '/client/register 只调一次（不每调用注册）');
  assert.equal(host.registers[0].token, rootToken, '注册本身用的是发现文件里的 root token');
  assert.equal(host.registers[0].body.kind, 'mcp');
  assert.equal(host.registers[0].body.project, 'C:/work/demo', '显式 project 作为注册项目键');
  assert.equal(host.registers[0].body.pid, process.pid);
  const [projectToken] = host.issued;
  assert.notEqual(projectToken, rootToken, '换出的令牌不是 root token');
  assert.deepEqual(host.actions.map((entry) => entry.token), [projectToken, projectToken], '/rpc 带的是项目级令牌');
  assert.ok(host.actions.every((entry) => entry.token !== rootToken), 'root token 绝不用在 /rpc');
  assert.deepEqual(host.actions.map((entry) => entry.params.projectKey), ['C:/work/demo', 'C:/work/demo']);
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

  const first = await link.callTool('serial_list', { project: 'C:/work/demo' });
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'host-not-running');
  assert.match(first.error.message, /owner/);

  const second = await link.callTool('serial_list', { project: 'C:/work/demo' });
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

  const result = await link.callTool('serial_list', { project: 'C:/work/demo' });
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
  const first = link.callTool('serial_list', { project: 'C:/work/demo' });
  const second = link.callTool('serial_status', { project: 'C:/work/demo' });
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

  const result = await link.callTool('serial_status', { project: 'C:/work/demo' });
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

  const result = await link.callTool('serial_list', { project: 'C:/work/demo' });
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
  assert.equal((await link.callTool('serial_list', { project: 'C:/work/demo' })).ok, true);
  assert.equal(host.actions.filter((entry) => entry.action === 'host.status').length, 0);

  const healthy = await link.callTool('serial_status', { project: 'C:/work/demo' });
  assert.deepEqual(healthy, { ok: true, value: { host: { running: true }, sessions: [] } });
  assert.equal(host.actions.filter((entry) => entry.action === 'host.status').length, 1);
  assert.equal(
    host.actions.find((entry) => entry.action === 'host.status').params.projectKey,
    'C:/work/demo',
    'serial_status 也把显式 project 作为 projectKey 提示送进 host.status',
  );

  // 进程还在、端口也通，但 /health 的 protocol 不对：不许报 running。
  host.health.protocol = PROTOCOL_VERSION + 1;
  const staleProtocol = await link.callTool('serial_status', { project: 'C:/work/demo' });
  assert.equal(staleProtocol.ok, false);
  assert.equal(staleProtocol.error.code, 'host-not-running');
  host.health.protocol = PROTOCOL_VERSION;

  // /health 的 devSessionModelVersion 不对：同样不许报 running（B3）。
  host.health.devSessionModelVersion = DEV_SESSION_MODEL_VERSION + 1;
  const staleModel = await link.callTool('serial_status', { project: 'C:/work/demo' });
  assert.equal(staleModel.ok, false);
  assert.equal(staleModel.error.code, 'host-not-running');
  host.health.devSessionModelVersion = DEV_SESSION_MODEL_VERSION;

  // 端口答的 pid 不是发现文件里那一个：同样不许报 running。
  host.health.pid = HOST_PID + 1;
  const wrongPid = await link.callTool('serial_status', { project: 'C:/work/demo' });
  assert.equal(wrongPid.ok, false);
  assert.equal(wrongPid.error.code, 'host-not-running');

  assert.equal(host.actions.filter((entry) => entry.action === 'host.status').length, 1, '探活失败不落 host.status');
});

test('probe: /health protocol, devSessionModelVersion and pid are read from the body, not assumed', async () => {
  const body = (extra = {}) => async () => ({
    ok: true,
    async json() { return { ok: true, pid: 7, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION, state: 'running', ...extra }; },
  });
  const live = await probeLiveHost('http://127.0.0.1:1', { fetchImpl: body() });
  assert.deepEqual(live, {
    alive: true, pid: 7, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION, state: 'running',
  });
  // B3 负例：protocol 或 devSessionModelVersion 任一不匹配都不是 live（包括 999）。
  for (const drift of [{ protocol: 999 }, { protocol: PROTOCOL_VERSION - 1 }, { devSessionModelVersion: 999 }, { devSessionModelVersion: undefined }]) {
    const wrong = await probeLiveHost('http://127.0.0.1:1', { fetchImpl: body(drift) });
    assert.deepEqual(wrong, { alive: false }, `drift=${JSON.stringify(drift)}`);
  }
  const dead = await probeLiveHost('http://127.0.0.1:1', { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(dead, { alive: false });
});

test('discover: hello/discovery protocol or devSessionModelVersion drift is rejected before any RPC', async (t) => {
  const directory = await tempDir(t);
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url, devSessionModelVersion: 999 });
  const link = linkFor({ directory, hello: async () => helloFor(discoveryFile), spawn: () => fakeChild() });
  const result = await link.callTool('serial_list', { project: 'C:/work/demo' });
  assert.equal(result.ok, false, 'discovery model 版本漂移不得建立连接');
  assert.match(result.error.code, /^host-/);
  assert.equal(host.actions.length, 0, 'drift 不落任何主机动作');

  // hello 的 devSessionModelVersion 漂移同样在 waitForHost 就被拒（不探测 /health、不落 RPC）。
  const helloDrift = linkFor({
    directory,
    hello: async () => ({ ...helloFor(discoveryFile), devSessionModelVersion: 999 }),
    spawn: () => fakeChild(),
  });
  const drifted = await helloDrift.callTool('serial_list', { project: 'C:/work/demo' });
  assert.equal(drifted.ok, false);
  assert.match(drifted.error.code, /^host-/);
  assert.equal(host.actions.length, 0);
});

/* ─────────────────────────── U22：身份解析与令牌 ─────────────────────────── */

test('identity: project comes only from the explicit tool argument (no flag/env/cwd fallback)', async (t) => {
  // projectOf：只读 args.project，trim 后用同一判据校验；旧来源一概不认。
  assert.equal(projectOf({ project: 'C:/work/a' }), 'C:/work/a');
  assert.equal(projectOf({ project: ' C:/work/a ' }), 'C:/work/a');
  assert.equal(projectOf({ project: 'C:\\work\\a' }), 'C:\\work\\a', '只 trim、不改写路径');
  assert.equal(projectOf({}), null);
  assert.equal(projectOf({ project: '   ' }), null);
  assert.equal(projectOf({ project: '__proto__' }), null);
  assert.equal(projectOf({ project: 'uncategorized' }), null);
  assert.equal(projectOf({ project: '  uncategorized  ' }), null);
  assert.equal(projectOf({ project: 'UNCategorized' }), 'UNCategorized', 'uncategorized 只按 trim 后逐字匹配');
  assert.equal(projectOf({ project: 'x'.repeat(513) }), null);
  assert.equal(projectOf({ project: 42 }), null);
  assert.equal(projectOf(null), null);
  assert.equal(projectOf([]), null);
  assert.equal(proxyModule.resolveProject, undefined, '旧的隐式 project 解析已移除');

  const directory = await tempDir(t, 'u22-project-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const hello = async () => helloFor(discoveryFile);
  const warnings = [];

  // 旧 --project 只告警并忽略；env/cwd 也不再兜底。
  const viaLegacyFlag = linkFor({
    directory,
    hello,
    argv: ['--project', 'C:/work/flag'],
    env: { DSH_IO_WORKBENCH_PROJECT: 'C:/work/env' },
    cwd: 'C:/work/cwd',
    warn: (message) => warnings.push(message),
  });
  assert.equal((await viaLegacyFlag.callTool('serial_list', { project: 'C:/work/explicit' })).ok, true);
  assert.equal(warnings.filter((m) => /忽略旧 --project/.test(m)).length, 1, '旧 --project 必须告警一次');
  assert.equal(host.registers.at(-1).body.project, 'C:/work/explicit', '注册项目键来自显式 project，不是 --project');

  // 只有 env/cwd 时也不构成项目来源：缺 project 直接 tool/invalid-arguments，不注册。
  const viaEnvCwd = linkFor({
    directory,
    hello,
    argv: [],
    env: { DSH_IO_WORKBENCH_PROJECT: 'C:/work/env' },
    cwd: 'C:/work/cwd',
    warn: (message) => warnings.push(message),
  });
  const missing = await viaEnvCwd.callTool('serial_list', {});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'tool/invalid-arguments');
  assert.equal(missing.error.message, 'missing required argument project');
  const blank = await viaEnvCwd.callTool('serial_list', { project: '   ' });
  assert.equal(blank.ok, false);
  assert.equal(blank.error.code, 'tool/invalid-arguments');
  assert.equal(blank.error.message, 'project: projectKey must be a non-empty string');
  assert.equal((await viaEnvCwd.callTool('serial_list', { project: ' C:/work/b ' })).ok, true);
  assert.deepEqual(
    host.registers.map((entry) => entry.body.project),
    ['C:/work/explicit', 'C:/work/b'],
    '注册时的 project 只来自显式工具参数（trim 后逐字）',
  );
  assert.equal(warnings.filter((m) => /忽略旧 --project/.test(m)).length, 1, 'env/cwd 不再产生告警或兜底');

  // 旧调用选项 project（createHostLink 的 project）同样只告警忽略。
  const legacyWarnings = [];
  const viaLegacyOption = linkFor({
    directory,
    hello,
    project: 'C:/work/legacy',
    warn: (message) => legacyWarnings.push(message),
  });
  assert.equal((await viaLegacyOption.callTool('serial_list', { project: 'C:/work/c' })).ok, true);
  assert.equal(legacyWarnings.filter((m) => /忽略旧 --project/.test(m)).length, 1);
  assert.equal(host.registers.at(-1).body.project, 'C:/work/c');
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
  await stdioCall(viaClientInfo, 'serial_list', { project: 'C:/work/a' }, { clientInfo });
  const viaFlag = linkFor({ directory, hello, argv: ['--agent-name', 'flag-agent'], env: { DSH_AGENT_NAME: 'env-agent' } });
  await stdioCall(viaFlag, 'serial_list', { project: 'C:/work/a' }, { clientInfo });
  const viaEnv = linkFor({ directory, hello, argv: [], env: { DSH_AGENT_NAME: 'env-agent' } });
  await stdioCall(viaEnv, 'serial_list', { project: 'C:/work/a' }, { clientInfo });

  assert.deepEqual(
    host.registers.map((entry) => entry.body.agent),
    ['mcp-agent', 'flag-agent', 'env-agent'],
    '注册时的 agent 按 flag > env > clientInfo.name',
  );
});

test('identity: explicit project maps to projectKey; projectKey/agent/scope never reach /rpc', async (t) => {
  const directory = await tempDir(t, 'u22-args-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const warnings = [];
  const link = linkFor({
    directory,
    hello: async () => helloFor(discoveryFile),
    argv: ['--agent-name', 'u22-agent'],
    env: {},
    warn: (message) => warnings.push(message),
  });

  // 显式 project 由 rpcRequest 映射为 params.projectKey 提示（trim 后逐字）；
  // 自报的 projectKey/agent/scope 全部剥掉，身份只能由令牌与代理配置注入（§5.4.2）。
  const result = await link.callTool('serial_list', {
    project: ' C:/work/a ',
    projectKey: 'C:/work/evil',
    agent: 'someone-else',
    scope: { level: 'global' },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(host.actions[0].params, { projectKey: 'C:/work/a' }, '只有映射后的 projectKey 提示进 params');
  assert.equal(host.registers[0].body.project, 'C:/work/a', '注册项目键来自显式 project');
  assert.equal(host.registers[0].body.agent, 'u22-agent', 'agent 来自代理配置（--agent-name），不来自工具参数');
  assert.deepEqual(warnings, [], '没有旧 --project 时不应有告警');

  // 旧 createHostLink 选项 project 不覆盖工具参数里的显式 project。
  const legacyWarnings = [];
  const legacy = linkFor({
    directory,
    hello: async () => helloFor(discoveryFile),
    project: 'C:/work/legacy',
    warn: (message) => legacyWarnings.push(message),
  });
  const second = await legacy.callTool('serial_list', { project: 'C:/work/b' });
  assert.equal(second.ok, true, JSON.stringify(second.error));
  assert.equal(host.registers.at(-1).body.project, 'C:/work/b', '工具参数 project 才是注册项目键');
  assert.equal(legacyWarnings.filter((m) => /忽略旧 --project/.test(m)).length, 1);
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
  });
  const call = () => stdioCall(link, 'serial_list', { project: 'C:/work/a' });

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

test('tokens: one project-scoped token per project, cached across calls', async (t) => {
  const directory = await tempDir(t, 'v3-tokens-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const link = linkFor({ directory, hello: async () => helloFor(discoveryFile) });

  for (const project of ['C:/work/a', 'C:/work/a', 'C:/work/b', 'C:/work/a']) {
    const result = await link.callTool('serial_list', { project });
    assert.equal(result.ok, true, `${project}: ${JSON.stringify(result.error)}`);
  }

  assert.deepEqual(host.registers.map((entry) => entry.body.project), ['C:/work/a', 'C:/work/b'], '每个项目只注册一次');
  assert.equal(host.issued.length, 2, '两个项目各换一把令牌');
  const [tokenA, tokenB] = host.issued;
  assert.notEqual(tokenA, tokenB, '不同项目令牌互不相同');
  assert.deepEqual(host.actions.map((entry) => entry.token), [tokenA, tokenA, tokenB, tokenA]);
  assert.deepEqual(host.actions.map((entry) => entry.params.projectKey), ['C:/work/a', 'C:/work/a', 'C:/work/b', 'C:/work/a']);
  assert.ok(host.actions.every((entry) => entry.token !== ROOT_TOKEN), 'root token 绝不用在 /rpc');
});

test('tokens: concurrent calls for the same project share one in-flight registration', async (t) => {
  const directory = await tempDir(t, 'v3-concurrent-');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const host = await startFakeHost(t, { registerGate: () => gate });
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  // 注入调度延迟：旧实现固定等 30ms 后断言 registers.length===1 会读到 0（旧红）；
  // 新实现等到首次注册到达且两个调用都加入同一在飞注册再断言，不受调度延迟影响（新绿）。
  const link = linkFor({
    directory,
    hello: async () => {
      await sleepMs(100);
      return helloFor(discoveryFile);
    },
  });

  const first = link.callTool('serial_list', { project: 'C:/work/same' });
  const second = link.callTool('serial_list', { project: 'C:/work/same' });
  await waitForCondition(() => {
    if (host.registers.length > 1) return true;
    const stats = link.registrationStats();
    return host.registers.length === 1
      && stats.inFlight === 1
      && stats.waiters === 2;
  }, { label: '首次注册到达且两个 callTool 都加入同一在飞注册' });
  assert.equal(host.registers.length, 1, '同一项目的并发调用只发一次注册');
  release();
  const [left, right] = await Promise.all([first, second]);
  assert.equal(left.ok, true, JSON.stringify(left.error));
  assert.equal(right.ok, true, JSON.stringify(right.error));
  assert.equal(host.registers.length, 1, '挂起的注册完成后不再重复注册');
  assert.equal(host.actions.length, 2);
  assert.equal(host.actions[0].token, host.issued[0]);
  assert.equal(host.actions[1].token, host.issued[0]);
  assert.ok(host.actions.every((entry) => entry.token !== ROOT_TOKEN));
});

test('tokens: project token cache is LRU-capped at 32 entries', async (t) => {
  const directory = await tempDir(t, 'v3-lru-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const link = linkFor({ directory, hello: async () => helloFor(discoveryFile) });

  for (let index = 0; index < 33; index += 1) {
    const result = await link.callTool('serial_list', { project: `C:/work/p${index}` });
    assert.equal(result.ok, true, `p${index}: ${JSON.stringify(result.error)}`);
  }
  assert.equal(host.registers.length, 33);

  // p0 已被第 33 个项目挤出缓存：再次调用会重新注册。
  assert.equal((await link.callTool('serial_list', { project: 'C:/work/p0' })).ok, true);
  assert.equal(host.registers.length, 34, '最旧条目被淘汰后需重新注册');
  assert.equal(host.registers.at(-1).body.project, 'C:/work/p0');
  // p32 仍在缓存里：不产生新的注册。
  assert.equal((await link.callTool('serial_list', { project: 'C:/work/p32' })).ok, true);
  assert.equal(host.registers.length, 34, '仍被缓存的项目不再注册');
  assert.ok(host.actions.every((entry) => entry.token !== ROOT_TOKEN));
});

test('tokens: host restart clears the whole per-project cache and re-registers each project once', async (t) => {
  const directory = await tempDir(t, 'v3-restart-');
  const host = await startFakeHost(t);
  const firstFile = writeDiscovery(directory, { url: host.url });
  let currentFile = firstFile;
  const link = linkFor({ directory, hello: async () => helloFor(currentFile) });

  assert.equal((await link.callTool('serial_list', { project: 'C:/work/a' })).ok, true);
  assert.equal((await link.callTool('serial_list', { project: 'C:/work/b' })).ok, true);
  assert.equal(host.registers.length, 2);
  assert.deepEqual(host.actions.map((entry) => entry.token), host.issued.slice(0, 2));

  const newRoot = host.restart();
  rmSync(firstFile);
  currentFile = writeDiscovery(directory, { url: host.url, token: newRoot });

  // A 的旧令牌 401 → 清掉所有项目令牌、重读发现文件、重新注册 A 并重试一次成功。
  assert.equal((await link.callTool('serial_list', { project: 'C:/work/a' })).ok, true);
  assert.equal(host.registers.length, 3, '重启后 A 重注册一次');
  assert.equal(host.registers.at(-1).token, newRoot);
  assert.equal(host.registers.at(-1).body.project, 'C:/work/a');
  // B 的缓存也被清掉：下一次调用必须重新注册 B，而不是拿旧令牌硬撞。
  assert.equal((await link.callTool('serial_list', { project: 'C:/work/b' })).ok, true);
  assert.equal(host.registers.length, 4, 'B 同样重新注册一次');
  assert.equal(host.registers.at(-1).body.project, 'C:/work/b');
  assert.equal(host.actions.length, 5, 'A 被拒一次 + 成功，B 成功一次，加上重启前两次');
  assert.ok(host.actions.every((entry) => entry.token !== ROOT_TOKEN && entry.token !== newRoot), 'root token 从不上 /rpc');
  assert.ok(host.actions.every((entry) => host.issued.includes(entry.token)));
});

test('allowlist: --allow-project and SKYLIGHT_ALLOWED_PROJECTS gate projects before registration', async (t) => {
  const directory = await tempDir(t, 'v3-allow-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const link = linkFor({
    directory,
    hello: async () => helloFor(discoveryFile),
    argv: ['--allow-project', 'C:/work/a', '--allow-project=C:/work/b'],
    env: { SKYLIGHT_ALLOWED_PROJECTS: ' C:/work/c , C:/work/d ' },
  });

  for (const project of [' C:/work/a ', 'C:/work/b', 'C:/work/c', 'C:/work/d']) {
    const result = await link.callTool('serial_list', { project });
    assert.equal(result.ok, true, `${project}: ${JSON.stringify(result.error)}`);
  }
  assert.deepEqual(host.registers.map((entry) => entry.body.project), ['C:/work/a', 'C:/work/b', 'C:/work/c', 'C:/work/d']);
  assert.equal(host.actions.length, 4);

  const denied = await link.callTool('serial_list', { project: 'C:/work/e' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'session/scope-required');
  assert.match(denied.error.message, /allowlist/);
  assert.equal(host.registers.length, 4, '白名单拒绝发生在注册之前');
  assert.equal(host.actions.length, 4, '白名单拒绝发生在 /rpc 之前');

  // 缺 project 仍在白名单之前按工具参数校验拒掉。
  const missing = await link.callTool('serial_list', {});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'tool/invalid-arguments');
  assert.equal(missing.error.message, 'missing required argument project');

  // 显式选项 allowProjects 同样生效。
  const optionLink = linkFor({ directory, hello: async () => helloFor(discoveryFile), allowProjects: ['C:/work/opt'] });
  assert.equal((await optionLink.callTool('serial_list', { project: 'C:/work/opt' })).ok, true);
  const optionDenied = await optionLink.callTool('serial_list', { project: 'C:/work/x' });
  assert.equal(optionDenied.ok, false);
  assert.equal(optionDenied.error.code, 'session/scope-required');
  assert.equal(host.registers.length, 5);
});

test('allowlist: legacy DSH_IO_WORKBENCH_ALLOWED_PROJECTS is a fallback, new name wins', async (t) => {
  const directory = await tempDir(t, 'v3-allow-legacy-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });

  const legacyLink = linkFor({
    directory,
    hello: async () => helloFor(discoveryFile),
    env: { DSH_IO_WORKBENCH_ALLOWED_PROJECTS: ' C:/work/legacy ' },
  });
  assert.equal((await legacyLink.callTool('serial_list', { project: 'C:/work/legacy' })).ok, true);
  const legacyDenied = await legacyLink.callTool('serial_list', { project: 'C:/work/other' });
  assert.equal(legacyDenied.ok, false);
  assert.equal(legacyDenied.error.code, 'session/scope-required');

  // 新名已设置时旧名不再生效：只在旧名里的项目被拒，只在新名里的项目放行。
  const bothLink = linkFor({
    directory,
    hello: async () => helloFor(discoveryFile),
    env: {
      SKYLIGHT_ALLOWED_PROJECTS: 'C:/work/primary',
      DSH_IO_WORKBENCH_ALLOWED_PROJECTS: 'C:/work/legacy',
    },
  });
  assert.equal((await bothLink.callTool('serial_list', { project: 'C:/work/primary' })).ok, true);
  const oldIgnored = await bothLink.callTool('serial_list', { project: 'C:/work/legacy' });
  assert.equal(oldIgnored.ok, false);
  assert.equal(oldIgnored.error.code, 'session/scope-required');
  assert.deepEqual(host.registers.map((entry) => entry.body.project), ['C:/work/legacy', 'C:/work/primary']);
});

test('validation: callTool rejects missing/invalid project before touching the host', async (t) => {
  const directory = await tempDir(t, 'v3-invalid-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const link = linkFor({ directory, hello: async () => helloFor(discoveryFile) });

  const cases = [
    [{}, 'missing required argument project'],
    [{ project: null }, 'missing required argument project'],
    [{ project: '' }, 'project: projectKey must be a non-empty string'],
    [{ project: '   ' }, 'project: projectKey must be a non-empty string'],
    [{ project: 42 }, 'project: projectKey must be a non-empty string'],
    [{ project: '__proto__' }, 'project: projectKey is not allowed'],
    [{ project: 'uncategorized' }, 'project: projectKey is not allowed'],
    [{ project: '  uncategorized  ' }, 'project: projectKey is not allowed'],
    [{ project: 'x'.repeat(513) }, 'project: projectKey is too long'],
  ];
  for (const [args, message] of cases) {
    const result = await link.callTool('serial_list', args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error.code, 'tool/invalid-arguments', JSON.stringify(args));
    assert.equal(result.error.message, message, JSON.stringify(args));
  }
  const arrayArgs = await link.callTool('serial_list', []);
  assert.equal(arrayArgs.ok, false);
  assert.equal(arrayArgs.error.code, 'tool/invalid-arguments');
  assert.equal(host.registers.length, 0, '非法 project 不注册');
  assert.equal(host.actions.length, 0, '非法 project 不落 /rpc');
});


test('debug tools: stdio proxy routes debug.* to /mcp, never public /rpc', async (t) => {
  const directory = await tempDir(t, 'u22-debug-mcp-');
  const host = await startFakeHost(t);
  const discoveryFile = writeDiscovery(directory, { url: host.url });
  const link = linkFor({ directory, hello: async () => helloFor(discoveryFile) });
  const result = await link.callTool('debug_session', { project: 'C:/work/a', action: 'probes' });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.value.tool, 'debug_session');
  assert.equal(host.mcpCalls.length, 1, 'debug 工具只走 /mcp');
  assert.equal(host.mcpCalls[0].body?.method, 'tools/call');
  assert.equal(host.mcpCalls[0].body?.params?.name, 'debug_session');
  assert.equal(host.mcpCalls[0].body?.params?.arguments?.project, 'C:/work/a');
  assert.deepEqual(host.actions, [], 'debug 工具不得走公开 /rpc');
});
