import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ClientRegistry, PROJECT_TOKEN_IDLE_TTL_MS } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostLiveness } from '../host/host-liveness.js';
import { createHostServer } from '../host/host-server.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createDeviceService } from '../host/device-service.js';
import { createHostLink } from '../mcp/proxy.mjs';
import { DEV_SESSION_MODEL_VERSION, PROTOCOL_VERSION, TOKEN_HEADER } from '../host/protocol.js';

/**
 * ADV-003 P2（独立于 item 204）：MCP 正常退出 / 本地令牌 LRU 淘汰后的 Host 回收。
 *
 * 修复前：MCP proxy 正常退出或本地 LRU 淘汰令牌时从不通知 Host，`/client/register` 留下的
 * 注册记录（项目级令牌）和发现选择会随起停次数 / 项目数持续累积，只有显式 revoke 才回收；
 * 本地 LRU 上限 32 只约束进程内缓存，管不住 Host 侧注册数。
 *
 * 修复后：proxy 在 dispose 与 LRU 淘汰时用自己持有的项目级令牌调用 `POST /client/revoke`
 *（可信注册生命周期），Host 经唯一授权点注销并通知两个既有观察者：debug 服务回收该
 * clientId 的发现选择（保留 discoveryEpoch 与换板身份复核），liveness 只清该 clientId 的
 * 占用条目；其他活跃客户端（含同 pid 的其他项目令牌）与在途操作不受影响。
 *
 * 全程离线：临时 homedir / 临时 Host / 假探针，不接真机、不触碰已安装 Host。
 * 旧代码基线（无 `/client/revoke`）下用例 1–2 均红；旧版本 PR HEAD `a5711699` 下用例 3–6 均红
 * （断流后 forget 丢注册导致 EOF 0 次注销；位移后先 revoke 后 RPC；重复 dispose 提前注销在途
 * 33 条；暂扣注册响应时 dispose 提前返回导致 0 次注销）；旧 HEAD `6b9d7269` 下用例 7–11 均红
 * （EOF 与首次注销重叠只试 2 次成功 0；重复断流按 2+3+…+7 重扫历史失败注册；持续失败并发 8
 * 且无每条尝试上限；70 条失败记录被重扫 2485 次；挂起注销使 dispose 超过 15s 不返回）。
 * 旧 HEAD `c3f18f58` 下用例 12–16 均红（健康 Host 70 项 EOF 只尝试 64 次、6 条从未首次注销；
 * 直接 dispose 等在途 3150ms 后预算已耗尽 0 次注销；HTTP 200 ok=true/value.revoked=false 被
 * 当作完成；注入 client 同名回包同理；忽略期限的注入替身实际并发 8）。旧 HEAD `8e0cdf9f` 下
 * 用例 17–20 均红（HTTP 与注入 client 缺 value 的裸 ok:true 被当作成功仅 1 次尝试；100 项中
 * 4 笔在途首试被计入 64 失败积压上限导致仅 96 条成功、0–3 号残留；关闭预算耗尽后映射未清理）。
 * 用例 3–20 逐条注册按事件序列断言尝试/成功次数与顺序，避免用 Map 以 token 为键覆盖重复记录。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_DIRECTORY = 'skylight';
const TOKEN_LENGTH = 43;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** 独立临时目录：同时当 SKYLIGHT_HOME、HOME、TMPDIR，和真实桌面端零共享。 */
async function tempHome(t, label) {
  const home = await mkdtemp(path.join(tmpdir(), `adv003-${label}-`));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function isolatedEnv(home) {
  return {
    ...process.env,
    SKYLIGHT_HOME: home,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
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

async function waitFor(check, { label, timeoutMs = 10_000, intervalMs = 30, tail = () => '' }) {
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
  try {
    const parsed = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
    return parsed !== null && typeof parsed === 'object' && typeof parsed.url === 'string'
      ? { file: path.join(directory, name), ...parsed }
      : null;
  } catch {
    return null;
  }
}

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
    const index = waiters.findIndex((waiter) => waiter.predicate(value));
    if (index === -1) {
      queue.push(value);
      return;
    }
    const waiter = waiters.splice(index, 1)[0];
    clearTimeout(waiter.timer);
    waiter.resolve(value);
  });
  return {
    next(timeoutMs = 20_000, predicate = () => true) {
      const index = queue.findIndex(predicate);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          reject(new Error(`等待代理应答超时（${timeoutMs}ms）`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

function startHost(t, home) {
  const child = spawn(process.execPath, [path.join(ROOT, 'app/main.mjs'), '--shell=never'], {
    cwd: ROOT,
    env: isolatedEnv(home),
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

function startProxy(t, { url, rootToken, hostPid, env }) {
  const child = spawn(
    process.execPath,
    ['mcp/proxy.mjs', '--url', url, '--root-token', rootToken, '--pid', String(hostPid)],
    { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const lines = jsonLines(child.stdout);
  let nextId = 0;
  async function call(name, args) {
    nextId += 1;
    const id = nextId;
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    })}\n`);
    const answer = await lines.next(20_000, (message) => message?.id === id);
    assert.equal(answer.id, id, `代理应答号不匹配：${JSON.stringify(answer)}`);
    assert.equal(answer.error, undefined, `代理回了 JSON-RPC 错误：${JSON.stringify(answer.error)}`);
    return {
      result: answer.result,
      payload: JSON.parse(answer.result.content[0].text),
    };
  }
  return { child, call, tail: () => stderr };
}

/** 主机侧真实 HTTP：root 调 /rpc，或用项目级令牌直接调 /mcp（验证令牌是否仍被接受）。 */
async function hostRpc(url, token, body) {
  const response = await fetch(`${url}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, body: await response.json() };
}

async function hostMcp(url, token, name, args, id = 1) {
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(5000),
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const content = body?.result?.content;
  let payload = null;
  if (Array.isArray(content) && typeof content[0]?.text === 'string') {
    try {
      payload = JSON.parse(content[0].text);
    } catch {
      payload = null;
    }
  }
  return { status: response.status, body, payload };
}

async function hostOccupancy(url, rootToken) {
  const status = await hostRpc(url, rootToken, {
    action: 'host.status',
    params: {},
    client: { kind: 'shell' },
  });
  assert.equal(status.status, 200, `host.status 应回 200：${JSON.stringify(status.body)}`);
  assert.equal(status.body.ok, true, `host.status 应 ok：${JSON.stringify(status.body)}`);
  const occupancy = status.body.value?.host?.occupancy;
  assert.ok(occupancy !== null && typeof occupancy === 'object', `host.status 缺少 occupancy：${JSON.stringify(status.body)}`);
  return occupancy;
}

/** 记录型转发器：放在真 proxy 与真 Host 之间，捕获注册令牌 / 注销请求，不改变协议行为。 */
function createRecordingForwarder(upstreamUrl) {
  const records = {
    registrations: [],
    revocations: [],
    revocationsByToken: new Map(),
  };
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const headers = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (name === 'host' || name === 'connection' || name === 'content-length') continue;
      if (typeof value === 'string') headers[name] = value;
    }
    let upstream;
    try {
      upstream = await fetch(`${upstreamUrl}${request.url}`, {
        method: request.method,
        headers,
        body: raw.length > 0 ? raw : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      response.writeHead(502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error: { code: 'test/forwarder', message: String(error) } }));
      return;
    }
    const answer = Buffer.from(await upstream.arrayBuffer());
    let parsed = null;
    try {
      parsed = JSON.parse(answer.toString('utf8'));
    } catch {
      parsed = null;
    }
    if (request.url === '/client/register' && upstream.status === 200 && typeof parsed?.token === 'string') {
      let project = null;
      try {
        const requestBody = JSON.parse(raw.toString('utf8'));
        project = requestBody?.project ?? requestBody?.projectKey ?? null;
      } catch {
        project = null;
      }
      records.registrations.push({ token: parsed.token, clientId: parsed.clientId, project });
    }
    if (request.url === '/client/revoke') {
      const token = request.headers[TOKEN_HEADER];
      const entry = { token, status: upstream.status, body: parsed, at: Date.now() };
      records.revocations.push(entry);
      if (typeof token === 'string') records.revocationsByToken.set(token, entry);
    }
    response.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
    });
    response.end(answer);
  });
  return {
    records,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

const tokenForSeed = (seed) => Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + seed) & 0xff))
  .toString('base64url');

/**
 * 可定向断流的转发器：放在真实 stdio proxy 与真实 HTTP Host 之间；`armMcpDrop()` 后下一条
 * `/mcp` 请求在转发给 Host 之前直接断开连接（Host 保持在线），并记录注册/注销请求。
 */
function createDropGateway(upstreamUrl, {
  failFirstRevokes = 0,
  revokeFailDelayMs = 0,
  revokeDelayMs = 0,
  fakeNotRevokedFirst = 0,
  fakeBareOkFirst = 0,
  holdRevokesCount = 0,
} = {}) {
  const records = { registers: [], revocations: [], revokeAttempts: [], mcpDrops: 0, events: [] };
  const revokeWaiters = [];
  let dropNextMcp = false;
  let resolveHeldRevokes = null;
  const heldRevokesGate = new Promise((resolve) => { resolveHeldRevokes = resolve; });
  const notifyRevokeWaiters = () => {
    for (let index = revokeWaiters.length - 1; index >= 0; index -= 1) {
      if (records.revokeAttempts.length < revokeWaiters[index].count) continue;
      const waiter = revokeWaiters.splice(index, 1)[0];
      waiter.resolve();
    }
  };
  const server = http.createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/mcp' && dropNextMcp) {
      dropNextMcp = false;
      records.mcpDrops += 1;
      request.resume();
      request.socket.destroy();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const headers = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (name === 'host' || name === 'connection' || name === 'content-length') continue;
      if (typeof value === 'string') headers[name] = value;
    }
    let revokeAttempt = null;
    if (request.method === 'POST' && request.url === '/client/revoke') {
      revokeAttempt = { token: request.headers[TOKEN_HEADER], outcome: 'pending' };
      records.revokeAttempts.push(revokeAttempt);
      const attemptNumber = records.revokeAttempts.length;
      records.events.push({ type: 'revoke-attempt', token: revokeAttempt.token, seq: records.events.length });
      notifyRevokeWaiters();
      if (attemptNumber <= failFirstRevokes) {
        await new Promise((resolve) => { setTimeout(resolve, revokeFailDelayMs); });
        // 转发前断开：本次注销失败（模拟瞬时故障），后续请求正常放行。
        revokeAttempt.outcome = 'failed-before-forward';
        response.destroy();
        request.socket.destroy();
        return;
      }
      if (attemptNumber <= fakeNotRevokedFirst) {
        // 仅注入替身行为：HTTP 200 + ok:true 但 value.revoked:false，表示主机未确认释放。
        revokeAttempt.outcome = 'fake-not-revoked';
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, value: { revoked: false } }));
        return;
      }
      if (attemptNumber <= fakeBareOkFirst) {
        // 缺 value 的裸 ok:true：没有任何确认释放凭据，同样必须按未确认处理。
        revokeAttempt.outcome = 'fake-bare-ok';
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      if (holdRevokesCount > 0 && attemptNumber <= failFirstRevokes + holdRevokesCount) {
        revokeAttempt.outcome = 'held';
        revokeAttempt.held = true;
        await heldRevokesGate;
        revokeAttempt.outcome = 'released';
      }
      if (revokeDelayMs > 0) await new Promise((resolve) => { setTimeout(resolve, revokeDelayMs); });
    }
    let upstream;
    try {
      upstream = await fetch(`${upstreamUrl}${request.url}`, {
        method: request.method,
        headers,
        body: raw.length > 0 ? raw : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      response.writeHead(502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error: { code: 'test/gateway', message: String(error) } }));
      return;
    }
    const answer = Buffer.from(await upstream.arrayBuffer());
    let parsed = null;
    try {
      parsed = JSON.parse(answer.toString('utf8'));
    } catch {
      parsed = null;
    }
    if (request.url === '/client/register' && upstream.status === 200 && typeof parsed?.token === 'string') {
      let project = null;
      try {
        const requestBody = JSON.parse(raw.toString('utf8'));
        project = requestBody?.project ?? requestBody?.projectKey ?? null;
      } catch {
        project = null;
      }
      records.registers.push({ token: parsed.token, clientId: parsed.clientId, project });
    }
    if (request.url === '/client/revoke') {
      if (revokeAttempt !== null) revokeAttempt.outcome = 'forwarded';
      records.revocations.push({
        token: request.headers[TOKEN_HEADER],
        status: upstream.status,
        body: parsed,
      });
    }
    if (request.url === '/mcp') {
      records.events.push({
        type: 'mcp-response',
        token: request.headers[TOKEN_HEADER],
        seq: records.events.length,
      });
    }
    response.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
    });
    response.end(answer);
  });
  return {
    records,
    armMcpDrop() { dropNextMcp = true; },
    releaseHeldRevokes() { resolveHeldRevokes(); },
    waitForRevokeAttempts(count) {
      if (records.revokeAttempts.length >= count) return Promise.resolve();
      return new Promise((resolve) => { revokeWaiters.push({ count, resolve }); });
    },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

/** 可计量注销调度的替身：记录每次 revoke 尝试、成功标记、并发峰值，可切换失败/延迟/挂起。 */
function schedulingMock({
  failRevokes = () => false,
  revokeDelayMs = 0,
  hangRevoke = false,
  manualRevoke = false,
  dropProject = () => false,
  tokenBase = 500,
} = {}) {
  const events = [];
  const pendingRevokes = [];
  let issued = 0;
  let active = 0;
  let maxActive = 0;
  const client = {
    async register({ url, project }) {
      issued += 1;
      const token = tokenForSeed(tokenBase + issued);
      events.push({ type: 'register', token, project, url, seq: events.length });
      return { ok: true, token, scope: { level: 'project', projectKey: project } };
    },
    async mcp({ url, token }, toolName, params) {
      const project = params.project ?? params.projectKey;
      const dropped = dropProject(project);
      events.push({ type: 'mcp', token, project, url, ok: !dropped, seq: events.length });
      return dropped
        ? { kind: 'unreachable' }
        : { kind: 'response', result: { ok: true, value: {} } };
    },
    async rpc({ url, token }, action, params) {
      events.push({ type: 'rpc', token, project: params.projectKey, action, url, seq: events.length });
      return { kind: 'response', result: { ok: true, value: { sessions: [] } } };
    },
    async revoke({ url, token }) {
      active += 1;
      if (active > maxActive) maxActive = active;
      const ok = hangRevoke ? false : !failRevokes(token);
      events.push({ type: 'revoke', token, url, ok, seq: events.length });
      try {
        if (manualRevoke) {
          return await new Promise((resolve) => { pendingRevokes.push({ token, url, resolve }); });
        }
        if (hangRevoke) return await new Promise(() => {});
        if (revokeDelayMs > 0) await new Promise((resolve) => { setTimeout(resolve, revokeDelayMs); });
        return ok ? { ok: true, revoked: true } : { ok: false };
      } finally {
        active -= 1;
      }
    },
  };
  return { client, events, pendingRevokes, maxActive: () => maxActive };
}

/** 进程内直连替身 link：跳过发现/拉起，注入 client 或 fetchImpl 精确控制注册/调用/注销时序。 */
function injectedLink(options) {
  const link = createHostLink({
    directory: tmpdir(),
    pipe: '\\\\.\\pipe\\adv003-injected-test',
    lockFile: path.join(tmpdir(), 'adv003-injected-test.lock'),
    argv: [],
    env: {},
    warn: () => {},
    ...options,
  });
  assert.equal(link.primeLink({
    url: 'http://127.0.0.1:9',
    token: tokenForSeed(91),
    pid: 4242,
  }), true);
  return link;
}

/**
 * 第五轮失败积压上限时序场景：真隔离 Host + 转发器 + 顺序 probes 触发 LRU 淘汰。
 * 前 `failFirst` 笔注销在转发前失败；随后 `hold` 笔首试暂扣到 `dispose()` 后放行并恢复转发，
 * 其余首次/补试均转发成功。返回逐注册尝试/成功与实际 Host 残留。
 */
async function runR5BacklogScenario(t, { total, failFirst, hold = 0 }) {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base, { failFirstRevokes: failFirst, holdRevokesCount: hold });
  const gatewayUrl = await gateway.listen();
  const link = createHostLink({
    directory: host.home,
    argv: [],
    env: isolatedEnv(host.home),
    warn: () => {},
  });
  assert.equal(link.primeLink({ url: gatewayUrl, token: host.rootToken, pid: process.pid }), true);
  try {
    const projects = Array.from({ length: total }, (_, index) => `adv003-r5-cap-${String(index).padStart(3, '0')}`);
    for (const project of projects) {
      const result = await link.callTool('debug_session', { project, action: 'probes' });
      assert.equal(result.ok, true, JSON.stringify(result.error));
    }
    if (hold > 0) {
      await gateway.waitForRevokeAttempts(failFirst + hold);
      assert.equal(
        gateway.records.revokeAttempts.filter((entry) => entry.outcome === 'held').length,
        hold,
        '随后 4 笔首试应处于暂扣在途状态',
      );
      assert.equal(
        gateway.records.revokeAttempts.length,
        failFirst + hold,
        '暂扣期间并发槽位占满，其余首试仍在等待',
      );
    }
    const disposePromise = link.dispose();
    if (hold > 0) {
      await sleep(20);
      gateway.releaseHeldRevokes();
    }
    await disposePromise;
    const regs = gateway.records.registers;
    assert.equal(regs.length, total, '每个项目各注册一次');
    const perReg = regs.map((reg) => {
      const attempts = gateway.records.revokeAttempts.filter((entry) => entry.token === reg.token);
      const successes = gateway.records.revocations.filter((entry) => entry.token === reg.token);
      return { reg, attempts, successes };
    });
    const unconfirmed = perReg.filter((entry) => entry.successes.length === 0).map((entry) => entry.reg.project);
    return {
      perReg,
      unconfirmed,
      residualClients: host.liveness.snapshot().clients.length,
      residualSelections: host.debugTools.stats().discoveredSelections,
      stats: typeof link.revocationStats === 'function' ? link.revocationStats() : null,
    };
  } finally {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  }
}

/* ───────────────── 用例 1：进程内真 HTTP Host（可信注销生命周期 / 发现选择 / 身份复核） ───────────────── */

const FIXED_T0 = 1_760_000_000_000;
const MAC_OLD = 'CC:68:C7:8D:B4:0C';
const MAC_NEW = 'DD:68:C7:8D:B4:1D';
const R4_PROBE = {
  probeRef: 'usb-serial:COM20',
  kind: 'usb-serial-function',
  locator: 'COM20',
  mac: MAC_OLD,
  serialNumber: MAC_OLD,
  present: true,
  recognized: true,
};

/** 第四轮回归用的隔离 HTTP Host：假探针可控放行/延迟，所有状态都在本进程与临时 home 内。 */
async function createR4Host(t, { enumerateProbes, seed = 131, clock = { value: FIXED_T0 } } = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'adv003-r4-host-'));
  const rootToken = tokenForSeed(seed);
  const now = () => clock.value;
  const clients = new ClientRegistry({ rootToken, now });
  const liveness = createHostLiveness({ isProcessAlive: () => true, now });
  const devices = createDeviceService({ now });
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    clientRegistry: clients,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now,
    enumerateProbes: enumerateProbes ?? (async () => [{ ...R4_PROBE }]),
    adapterFactory: () => {
      throw new Error('adapter factory must not be reached in r4 probes-only tests');
    },
  });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { devices, debugTools },
    now,
  });
  const server = createHostServer({
    dispatcher,
    clientRegistry: clients,
    liveness,
    now,
    version: '0.0.0-adv003',
    log: () => {},
  });
  const port = await server.listen();
  return {
    home,
    rootToken,
    clients,
    liveness,
    debugTools,
    server,
    clock,
    base: `http://127.0.0.1:${port}`,
    async close() {
      await server.close().catch(() => {});
      await debugTools.dispose().catch(() => {});
      await rm(home, { recursive: true, force: true });
    },
  };
}

test('ADV-003: 项目令牌自注销回收发现选择与占用，存活选择/在途操作/换板身份复核不受影响', async (t) => {
  // 不先注册 rm：debugTools.dispose() 会回写台账，必须 close/dispose 完再删临时目录。
  const home = await mkdtemp(path.join(tmpdir(), 'adv003-lifecycle-'));
  const rootToken = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 17 + 11) & 0xff)).toString('base64url');
  assert.equal(rootToken.length, TOKEN_LENGTH);

  const clients = new ClientRegistry({ rootToken, now: () => FIXED_T0 });
  // 进程永远"活着"：占用只能靠可信 clientId 注销回收，不能靠 pid 探活误判绿灯。
  const liveness = createHostLiveness({ isProcessAlive: () => true, now: () => FIXED_T0 });
  const devices = createDeviceService({ now: () => FIXED_T0 });
  let currentProbe = {
    probeRef: 'usb-serial:COM20',
    kind: 'usb-serial-function',
    locator: 'COM20',
    mac: MAC_OLD,
    serialNumber: MAC_OLD,
    present: true,
    recognized: true,
  };
  let enumerateGate = null;
  let enumerateEntered = null;
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    clientRegistry: clients,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => FIXED_T0,
    enumerateProbes: async () => {
      if (typeof enumerateEntered === 'function') enumerateEntered();
      if (enumerateGate !== null) await enumerateGate;
      return [{ ...currentProbe }];
    },
    adapterFactory: () => {
      throw new Error('adapter factory must not be reached for identity-changed probes');
    },
  });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { devices, debugTools },
    now: () => FIXED_T0,
  });
  const server = createHostServer({
    dispatcher,
    clientRegistry: clients,
    liveness,
    now: () => FIXED_T0,
    version: '0.0.0-adv003',
    log: () => {},
  });
  const port = await server.listen();
  t.after(async () => {
    await server.close();
    await debugTools.dispose().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  const project = 'adv003-project';

  const register = async (agent) => {
    const response = await fetch(`${base}/client/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: rootToken },
      body: JSON.stringify({ kind: 'mcp', projectKey: project, agent, pid: 4242 }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    assert.equal(response.status, 200, `注册失败：${JSON.stringify(body)}`);
    assert.equal(typeof body.token, 'string');
    assert.equal(body.token.length, TOKEN_LENGTH);
    assert.ok(Number.isInteger(body.clientId));
    return body;
  };
  const revoke = async (token) => {
    const response = await fetch(`${base}/client/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.json() };
  };
  const probes = async (token) => {
    const called = await hostMcp(base, token, 'debug_session', { project, action: 'probes' });
    assert.equal(called.status, 200, `probes 应回 200：${JSON.stringify(called.body)}`);
    assert.ok(called.payload !== null, `probes 回包不是 JSON：${JSON.stringify(called.body)}`);
    return called.payload;
  };
  const open = async (token, requestId, deviceRef) => {
    const called = await hostMcp(base, token, 'debug_session', {
      project,
      action: 'open',
      requestId,
      deviceRef,
      probeRef: 'usb-serial:COM20',
      profileRef: 'esp32s3',
    });
    assert.equal(called.status, 200, `open 应回 200：${JSON.stringify(called.body)}`);
    assert.ok(called.payload !== null, `open 回包不是 JSON：${JSON.stringify(called.body)}`);
    return called.payload;
  };
  const selections = () => debugTools.stats().discoveredSelections;
  const occupancyClients = () => liveness.snapshot().clients;

  // ① 端点鉴权边界：未知令牌 401；root token 不是项目级令牌，不得经此端点注销（400）。
  const unknown = await revoke('not-a-real-token');
  assert.equal(unknown.status, 401);
  assert.equal(unknown.body.ok, false);
  assert.equal(unknown.body.error.code, 'host/unauthorized');
  const viaRoot = await revoke(rootToken);
  assert.equal(viaRoot.status, 400);
  assert.equal(viaRoot.body.ok, false);
  assert.equal(viaRoot.body.error.code, 'session/validation-failed');
  assert.equal(clients.scopeOf(rootToken).level, 'global', 'root token 不能被 /client/revoke 注销');

  // ② 反复注册 → 发现（建立发现选择）→ 正常自注销：每次都必须回收干净，不随轮次累积。
  const cycles = 8;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const registered = await register(`agent-cycle-${cycle}`);
    const probed = await probes(registered.token);
    assert.equal(probed.ok, true, `cycle ${cycle} probes 失败：${JSON.stringify(probed)}`);
    assert.equal(probed.enumeration.matched, 1);
    assert.equal(probed.enumeration.authorized, 1);
    assert.equal(selections(), 1, `cycle ${cycle}: 发现后应有 1 条选择`);
    assert.equal(occupancyClients().length, 1, `cycle ${cycle}: 注册后应有 1 个占用客户端`);

    const revoked = await revoke(registered.token);
    assert.equal(revoked.status, 200, `cycle ${cycle} 注销失败：${JSON.stringify(revoked.body)}`);
    assert.deepEqual(revoked.body, { ok: true, value: { revoked: true } });
    assert.throws(() => clients.scopeOf(registered.token), (error) => error?.code === 'host/unauthorized');
    assert.equal(selections(), 0, `cycle ${cycle}: 注销后不得滞留发现选择，实际 ${selections()}`);
    assert.equal(occupancyClients().length, 0,
      `cycle ${cycle}: 注销后不得滞留占用（进程探活恒真，只能来自可信 clientId 回收），实际 ${occupancyClients().length}`);

    const afterRevoke = await hostMcp(base, registered.token, 'debug_session', { project, action: 'probes' });
    assert.equal(afterRevoke.status, 401, '注销后的令牌必须被 /mcp 拒绝');
    assert.equal(afterRevoke.body.error?.code, 'host/unauthorized');
  }
  const repeatedRevoke = await revoke(rootToken);
  assert.equal(repeatedRevoke.status, 400);

  // ③ 存活客户端 + 其他客户端在途操作：注销 C 只清 C 的选择与占用，不误伤 A（存活选择）与 B（在途枚举）。
  const liveA = await register('agent-live-a');
  const liveAProbed = await probes(liveA.token);
  assert.equal(liveAProbed.ok, true, JSON.stringify(liveAProbed));
  assert.equal(selections(), 1);

  const otherC = await register('agent-other-c');
  const otherCProbed = await probes(otherC.token);
  assert.equal(otherCProbed.ok, true, JSON.stringify(otherCProbed));
  assert.equal(selections(), 2);

  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  enumerateEntered = enteredResolve;
  enumerateGate = gate;
  const liveB = await register('agent-live-b');
  const inflightB = probes(liveB.token);
  await entered;
  liveness.operationBegin('adv003-op-b', { token: liveB.token, kind: 'mcp' });

  const revokedC = await revoke(otherC.token);
  assert.equal(revokedC.status, 200, JSON.stringify(revokedC.body));
  assert.equal(revokedC.body.value.revoked, true);
  assert.equal(selections(), 1, '注销 C 后只应保留 A 的选择，B 仍在飞尚未写入');
  const duringClients = occupancyClients();
  assert.equal(duringClients.length, 2, `应只剩 A、B 两个占用：${JSON.stringify(duringClients)}`);
  assert.ok(duringClients.some((client) => client.activeOps === 1), 'B 的在途操作不得被注销 C 清掉');
  assert.equal(duringClients.some((client) => client.clientId === otherC.clientId), false);

  releaseGate();
  enumerateEntered = null;
  enumerateGate = null;
  const liveBProbed = await inflightB;
  assert.equal(liveBProbed.ok, true, `B 的在途枚举必须正常完成：${JSON.stringify(liveBProbed)}`);
  assert.equal(liveBProbed.enumeration.matched, 1);
  assert.equal(selections(), 2, 'A 与 B 的发现选择都必须保留');
  liveness.operationEnd('adv003-op-b');
  assert.equal(occupancyClients().length, 2, 'A、B 仍活跃');
  assert.ok(clients.scopeOf(liveB.token).level === 'project');
  assert.equal(await hostMcp(base, liveB.token, 'debug_session', { project, action: 'probes' }).then((r) => r.status), 200);

  // ④ 换板身份复核仍生效：A 发现后探针物理身份变化，open 必须拒绝且不得回退。
  currentProbe = { ...currentProbe, mac: MAC_NEW, serialNumber: MAC_NEW };
  const rejected = await open(liveA.token, 'adv003-identity', `esp32s3:${MAC_NEW}`);
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.error?.details?.reason, 'probe-identity-changed');
  assert.equal(selections(), 2, '身份复核拒绝后存活选择仍保留，不得被误清');

  // ⑤ 回查成本量化：连续 miss 回扫只扫存活条目（A、B 共 2 条），不随历史注销轮次线性增长。
  const before = debugTools.stats().discoveryLookup;
  const lookups = 5;
  for (let index = 0; index < lookups; index += 1) {
    const miss = await open(liveA.token, `adv003-lookup-${index}`, `esp32s3:${MAC_NEW}`);
    assert.equal(miss.error?.details?.reason, 'probe-identity-changed');
  }
  const after = debugTools.stats().discoveryLookup;
  const deltaLookups = after.lookups - before.lookups;
  const deltaScanned = after.scannedEntries - before.scannedEntries;
  assert.ok(deltaLookups >= lookups, `应发生容量回查：${deltaLookups}`);
  const scansPerLookup = deltaScanned / deltaLookups;
  t.diagnostic(`ADV-003 in-process cycles=${cycles} discoveredSelections=${selections()}`
    + ` lookups=${deltaLookups} scannedEntries=${deltaScanned} scansPerLookup=${scansPerLookup.toFixed(2)}`);
  assert.ok(scansPerLookup <= 4, `回查扫描成本 ${scansPerLookup.toFixed(2)} 超过预算 4 条目/次`);

  // ⑥ 收尾：存活客户端正常自注销后选择与占用都归零。
  assert.equal((await revoke(liveA.token)).body.value.revoked, true);
  assert.equal(selections(), 1);
  assert.equal(occupancyClients().length, 1);
  assert.equal((await revoke(liveB.token)).body.value.revoked, true);
  assert.equal(selections(), 0);
  assert.equal(occupancyClients().length, 0);
});

/* ───────────────── 用例 2：真隔离 Host + 真 MCP proxy 进程（正常退出 / LRU 淘汰） ───────────────── */

test('ADV-003: 真隔离 Host 与真 MCP proxy——正常退出与令牌 LRU 淘汰按可信注销回收，其他代理不受影响', { timeout: 90_000 }, async (t) => {
  const home = await tempHome(t, 'e2e');
  const host = startHost(t, home);
  const discovery = await waitFor(() => discoveryIn(home), { label: '隔离 Host 发现文件', tail: host.tail });
  assert.equal(discovery.pid, host.child.pid);
  const health = await fetch(`${discovery.url}/health`, { signal: AbortSignal.timeout(2000) });
  assert.equal(health.status, 200);
  const forwarder = createRecordingForwarder(discovery.url);
  const forwarderUrl = await forwarder.listen();
  t.after(async () => {
    await forwarder.close();
    try {
      host.child.kill('SIGKILL');
    } catch {
      // 已经退了。
    }
  });
  const env = isolatedEnv(home);
  const direct = (token, project) => hostMcp(discovery.url, token, 'serial_list', { project });

  // ① 反复起停（正常 stdin EOF → dispose）：每轮注册的令牌必须被 Host 注销，占用回到 0。
  const exitCycles = 3;
  for (let cycle = 0; cycle < exitCycles; cycle += 1) {
    const project = `adv003-exit-${cycle}`;
    const before = forwarder.records.registrations.length;
    const proxy = startProxy(t, {
      url: forwarderUrl,
      rootToken: discovery.token,
      hostPid: host.child.pid,
      env,
    });
    const called = await proxy.call('serial_list', { project });
    assert.equal(called.payload.ok, true, `cycle ${cycle} 代理调用失败：${JSON.stringify(called.payload)}`);
    assert.equal(forwarder.records.registrations.length, before + 1);
    const registered = forwarder.records.registrations[before];
    assert.equal(registered.project, project);
    assert.equal(registered.token.length, TOKEN_LENGTH);
    const beforeExit = await direct(registered.token, project);
    assert.equal(beforeExit.status, 200, '退出前令牌应仍有效');

    proxy.child.stdin.end();
    const exited = await waitExit(proxy.child);
    assert.equal(exited.signal, null, `代理应自然退出；stderr：\n${proxy.tail()}`);
    assert.equal(exited.code, 0, `代理正常退出码应为 0；stderr：\n${proxy.tail()}`);

    const revocation = forwarder.records.revocationsByToken.get(registered.token);
    assert.ok(revocation !== undefined, `cycle ${cycle}: 正常退出必须调用 /client/revoke`);
    assert.equal(revocation.status, 200);
    assert.deepEqual(revocation.body, { ok: true, value: { revoked: true } });
    const afterExit = await direct(registered.token, project);
    assert.equal(afterExit.status, 401, `cycle ${cycle}: 正常退出后令牌必须失效，实际 ${afterExit.status}`);
    assert.equal(afterExit.body.error?.code, 'host/unauthorized');
    await waitFor(async () => ((await hostOccupancy(discovery.url, discovery.token)).clients.length === 0 ? true : null), {
      label: `cycle ${cycle} 退出后占用归零`,
      tail: host.tail,
    });
  }

  // ② 存活代理 B：A 连续 36 个项目触发本地 LRU（上限 32）淘汰 4 把旧令牌，B 全程不受影响。
  const liveProjectB = 'adv003-live-b';
  const beforeB = forwarder.records.registrations.length;
  const proxyB = startProxy(t, {
    url: forwarderUrl,
    rootToken: discovery.token,
    hostPid: host.child.pid,
    env,
  });
  const calledB = await proxyB.call('serial_list', { project: liveProjectB });
  assert.equal(calledB.payload.ok, true, JSON.stringify(calledB.payload));
  assert.equal(forwarder.records.registrations.length, beforeB + 1);
  const regB = forwarder.records.registrations[beforeB];

  const beforeA = forwarder.records.registrations.length;
  const proxyA = startProxy(t, {
    url: forwarderUrl,
    rootToken: discovery.token,
    hostPid: host.child.pid,
    env,
  });
  const projects = 36;
  const lruLimit = 32;
  for (let index = 0; index < projects; index += 1) {
    const project = `adv003-lru-${index}`;
    const called = await proxyA.call('serial_list', { project });
    assert.equal(called.payload.ok, true, `project ${index} 调用失败：${JSON.stringify(called.payload)}`);
    assert.equal(forwarder.records.registrations.length, beforeA + index + 1);
    assert.equal(forwarder.records.registrations[beforeA + index].project, project);
  }
  const registeredA = forwarder.records.registrations.slice(beforeA, beforeA + projects);
  assert.equal(new Set(registeredA.map((entry) => entry.token)).size, projects, '每个项目应各自注册一把令牌');
  assert.equal(new Set(registeredA.map((entry) => entry.clientId)).size, projects);
  assert.equal(registeredA.every((entry) => entry.token.length === TOKEN_LENGTH), true);
  const evicted = registeredA.slice(0, projects - lruLimit);
  const kept = registeredA.slice(projects - lruLimit);

  await waitFor(() => (evicted.every((entry) => forwarder.records.revocationsByToken.get(entry.token)?.body?.ok === true)
    ? true
    : null), { label: 'LRU 淘汰令牌注销', tail: proxyA.tail });
  for (const entry of evicted) {
    const revocation = forwarder.records.revocationsByToken.get(entry.token);
    assert.equal(revocation.status, 200);
    assert.equal(revocation.body.value.revoked, true);
    const rejected = await direct(entry.token, entry.project);
    assert.equal(rejected.status, 401, `LRU 淘汰的令牌必须失效（${entry.project}）`);
  }
  for (const entry of kept) {
    const accepted = await direct(entry.token, entry.project);
    assert.equal(accepted.status, 200, `仍在 LRU 缓存内的令牌必须有效（${entry.project}）`);
    assert.equal(accepted.payload?.ok, true);
  }

  // B 的令牌、调用与占用条目不因 A 的淘汰被误清，且 B 在 A 淘汰后仍可继续调用。
  assert.equal(forwarder.records.revocationsByToken.has(regB.token), false, '不得注销其他活跃代理的令牌');
  const acceptedB = await direct(regB.token, liveProjectB);
  assert.equal(acceptedB.status, 200);
  assert.equal(acceptedB.payload?.ok, true);
  const calledBAgain = await proxyB.call('serial_list', { project: liveProjectB });
  assert.equal(calledBAgain.payload.ok, true, JSON.stringify(calledBAgain.payload));
  assert.equal(forwarder.records.registrations.length, beforeA + projects, 'B 应复用已缓存令牌，不重复注册');

  // 占用量化：修复后只有 32（A 的 LRU 缓存）+ 1（B）= 33；修复前是 38（36+1 全滞留 + 死 pid 尚未巡检的 1）。
  const occupancy = await hostOccupancy(discovery.url, discovery.token);
  assert.equal(occupancy.clients.length, lruLimit + 1,
    `占用应被 LRU 淘汰约束为 ${lruLimit + 1}，实际 ${occupancy.clients.length}：${JSON.stringify(occupancy.clients)}`);
  assert.ok(occupancy.clients.every((client) => client.kind === 'mcp'));

  // ③ A 正常退出：剩余 32 把令牌一并注销，B 仍有效；随后 B 退出，全部归零。
  proxyA.child.stdin.end();
  const exitedA = await waitExit(proxyA.child);
  assert.equal(exitedA.signal, null, `代理 A 应自然退出；stderr：\n${proxyA.tail()}`);
  assert.equal(exitedA.code, 0, `代理 A 退出码应为 0；stderr：\n${proxyA.tail()}`);
  await waitFor(() => (kept.every((entry) => forwarder.records.revocationsByToken.get(entry.token)?.body?.ok === true)
    ? true
    : null), { label: 'A 退出后剩余令牌注销', tail: proxyA.tail });
  for (const entry of [...evicted, ...kept]) {
    const rejected = await direct(entry.token, entry.project);
    assert.equal(rejected.status, 401, `A 退出后其全部令牌必须失效（${entry.project}）`);
  }
  assert.equal((await direct(regB.token, liveProjectB)).status, 200, 'A 退出不得注销 B 的令牌');
  assert.equal((await proxyB.call('serial_list', { project: liveProjectB })).payload.ok, true);
  await waitFor(async () => ((await hostOccupancy(discovery.url, discovery.token)).clients.length === 1 ? true : null), {
    label: 'A 退出后只剩 B 占用',
    tail: host.tail,
  });

  proxyB.child.stdin.end();
  const exitedB = await waitExit(proxyB.child);
  assert.equal(exitedB.signal, null, `代理 B 应自然退出；stderr：\n${proxyB.tail()}`);
  assert.equal(exitedB.code, 0, `代理 B 退出码应为 0；stderr：\n${proxyB.tail()}`);
  const revocationB = forwarder.records.revocationsByToken.get(regB.token);
  assert.ok(revocationB !== undefined, 'B 正常退出必须注销自己的令牌');
  assert.equal(revocationB.body.value.revoked, true);
  assert.equal((await direct(regB.token, liveProjectB)).status, 401, 'B 退出后令牌必须失效');
  await waitFor(async () => ((await hostOccupancy(discovery.url, discovery.token)).clients.length === 0 ? true : null), {
    label: '全部退出后占用归零',
    tail: host.tail,
  });

  // 全量核对：本次测试经代理注册的每一把令牌都有且仅有一次成功注销记录。
  const allTokens = [
    ...forwarder.records.registrations.map((entry) => entry.token),
  ];
  assert.equal(new Set(allTokens).size, allTokens.length, '每把令牌唯一');
  assert.equal(allTokens.length, exitCycles + 1 + projects);
  for (const token of allTokens) {
    const revocation = forwarder.records.revocationsByToken.get(token);
    assert.ok(revocation !== undefined, `令牌 ${token.slice(0, 8)}… 缺少注销记录`);
    assert.equal(revocation.body?.value?.revoked, true);
  }
  t.diagnostic(`ADV-003 e2e exitCycles=${exitCycles} projects=${projects} lruLimit=${lruLimit}`
    + ` registrations=${allTokens.length} revocations=${forwarder.records.revocations.length}`
    + ` occupancyAfterLru=${lruLimit + 1}`);

  // 关闭隔离 Host：全部客户端已注销，独占停止必须成功并自然退出 0。
  const shutdown = await hostRpc(discovery.url, discovery.token, {
    action: 'host.shutdown',
    params: { reason: 'adv003-test' },
    client: { kind: 'shell' },
  });
  assert.equal(shutdown.status, 200);
  assert.equal(shutdown.body.ok, true, `隔离 Host 关闭失败：${JSON.stringify(shutdown.body)}`);
  const hostExit = await waitExit(host.child);
  assert.equal(hostExit.signal, null, `Host 应自然退出；stderr：\n${host.tail()}`);
  assert.equal(hostExit.code, 0, `Host 退出码应为 0；stderr：\n${host.tail()}`);
});

/* ───────────────── 用例 3：真实 stdio proxy 单次 /mcp 断流后正常 EOF 仍回收本进程注册 ───────────────── */

test('ADV-003: 真实 stdio proxy 单次 /mcp 断流后正常 EOF 仍按原 Host 归属回收注册与其他客户端不受影响', { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'adv003-drop-'));
  const rootToken = tokenForSeed(41);
  const clients = new ClientRegistry({ rootToken, now: () => FIXED_T0 });
  const liveness = createHostLiveness({ isProcessAlive: () => true, now: () => FIXED_T0 });
  const devices = createDeviceService({ now: () => FIXED_T0 });
  const currentProbe = {
    probeRef: 'usb-serial:COM20',
    kind: 'usb-serial-function',
    locator: 'COM20',
    mac: MAC_OLD,
    serialNumber: MAC_OLD,
    present: true,
    recognized: true,
  };
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    clientRegistry: clients,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => FIXED_T0,
    enumerateProbes: async () => [{ ...currentProbe }],
    adapterFactory: () => {
      throw new Error('adapter factory must not be reached for probes-only drop test');
    },
  });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { devices, debugTools },
    now: () => FIXED_T0,
  });
  const server = createHostServer({
    dispatcher,
    clientRegistry: clients,
    liveness,
    now: () => FIXED_T0,
    version: '0.0.0-adv003',
    log: () => {},
  });
  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  const gateway = createDropGateway(base);
  const gatewayUrl = await gateway.listen();
  const proxy = startProxy(t, {
    url: gatewayUrl,
    rootToken,
    hostPid: process.pid,
    env: isolatedEnv(home),
  });
  t.after(async () => {
    await gateway.close().catch(() => {});
    await server.close().catch(() => {});
    await debugTools.dispose().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  // A/B 用不同项目：同一 stdio proxy 的项目令牌会缓存复用，B 必须再注册一次才能验证“注册成功”。
  const projectA = 'adv003-drop-a';
  const projectB = 'adv003-drop-b';
  const projectC = 'adv003-drop-c';
  const probes = (token, project) => hostMcp(base, token, 'debug_session', { project, action: 'probes' });

  // A 经真实 stdio proxy 完成 probes：注册 1 次，Host 产生 1 条发现选择与 1 条占用。
  const calledA = await proxy.call('debug_session', { project: projectA, action: 'probes' });
  assert.equal(calledA.payload.ok, true, JSON.stringify(calledA.payload));
  assert.equal(gateway.records.registers.length, 1);
  const regA = gateway.records.registers[0];
  assert.equal(debugTools.stats().discoveredSelections, 1);
  assert.equal(liveness.snapshot().clients.length, 1);

  // 另一个活跃客户端 C 直接注册并完成 probes：后续 A/B 回收不得触碰它。
  const registerC = await fetch(`${base}/client/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: rootToken },
    body: JSON.stringify({ kind: 'mcp', projectKey: projectC, agent: 'agent-live-c', pid: 4243 }),
    signal: AbortSignal.timeout(5000),
  });
  const bodyC = await registerC.json();
  assert.equal(registerC.status, 200, JSON.stringify(bodyC));
  const tokenC = bodyC.token;
  const cProbe = await probes(tokenC, projectC);
  assert.equal(cProbe.status, 200, JSON.stringify(cProbe.body));
  assert.equal(cProbe.payload?.ok, true, JSON.stringify(cProbe.payload));
  assert.equal(debugTools.stats().discoveredSelections, 2);
  assert.equal(liveness.snapshot().clients.length, 2);

  // B 经真实 stdio proxy：注册成功，但仅在转发 B 的 /mcp 请求前断开连接（Host 保持在线）。
  gateway.armMcpDrop();
  const calledB = await proxy.call('debug_session', { project: projectB, action: 'probes' });
  assert.equal(calledB.payload.ok, false, `B 断流后应回失败信封：${JSON.stringify(calledB.payload)}`);
  assert.equal(gateway.records.mcpDrops, 1);
  assert.equal(gateway.records.registers.length, 2, 'A、B 各注册一次');
  const regB = gateway.records.registers[1];
  assert.notEqual(regA.token, regB.token);

  // 断流只作废连接（forget），不得清掉注册归属：A/B 在原 Host 可访问时被有界回收，C 不受影响。
  await waitFor(() => (gateway.records.revocations.length === 2 ? true : null), {
    label: '断流后 A/B 注销',
    tail: proxy.tail,
  });
  await waitFor(() => (liveness.snapshot().clients.length === 1 ? true : null), {
    label: '断流后只剩活跃客户端 C 占用',
  });
  for (const reg of [regA, regB]) {
    const mine = gateway.records.revocations.filter((entry) => entry.token === reg.token);
    assert.equal(mine.length, 1, `${reg.project}: 每条注册恰好一次注销`);
    assert.equal(mine[0].status, 200);
    assert.deepEqual(mine[0].body, { ok: true, value: { revoked: true } });
    assert.equal((await probes(reg.token, reg.project)).status, 401, '已回收令牌必须被 Host 拒绝');
  }
  assert.equal(clients.scopeOf(tokenC).level, 'project', '其他活跃客户端 C 不受影响');
  assert.equal(debugTools.stats().discoveredSelections, 1, '只剩 C 的发现选择');
  assert.equal(gateway.records.revocations.some((entry) => entry.token === tokenC), false);

  // 随后 EOF 正常退出（退出码 0）：不得重复注销、不得留下本进程注册。
  proxy.child.stdin.end();
  const exited = await waitExit(proxy.child);
  assert.equal(exited.signal, null, `proxy 应自然退出；stderr：\n${proxy.tail()}`);
  assert.equal(exited.code, 0, `proxy 正常退出码应为 0；stderr：\n${proxy.tail()}`);
  assert.equal(gateway.records.registers.length, 2);
  assert.equal(gateway.records.revocations.length, 2, 'EOF 收尾不得重复注销已回收的注册');
  assert.equal(debugTools.stats().discoveredSelections, 1);
  assert.equal(liveness.snapshot().clients.length, 1);
  assert.equal((await probes(tokenC, projectC)).status, 200, 'EOF 后其他活跃客户端仍可用');
  assert.equal((await probes(regA.token, projectA)).status, 401);
  assert.equal((await probes(regB.token, projectB)).status, 401);

  // 收尾：显式注销活跃客户端 C，Host 恢复全空。
  const revokeC = await fetch(`${base}/client/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: tokenC },
    body: '{}',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(revokeC.status, 200);
  assert.deepEqual(await revokeC.json(), { ok: true, value: { revoked: true } });
  assert.equal(debugTools.stats().discoveredSelections, 0);
  assert.equal(liveness.snapshot().clients.length, 0);
});

/* ───────────────── 用例 4：并发立即注册 + LRU 淘汰的逐注册顺序 ───────────────── */

test('ADV-003: 36 个项目并发立即注册触发 LRU 时，每条注册先完成 RPC 再恰好注销一次', async (t) => {
  const events = [];
  let issued = 0;
  const projects = Array.from({ length: 36 }, (_, index) => `adv003-burst-${index}`);
  const client = {
    async register({ url, project }) {
      issued += 1;
      const token = tokenForSeed(100 + issued);
      events.push({ type: 'register', token, project, url, seq: events.length });
      return { ok: true, token, scope: { level: 'project', projectKey: project } };
    },
    async rpc({ url, token }, action, params) {
      events.push({ type: 'rpc', token, project: params.projectKey, action, url, seq: events.length });
      return { kind: 'response', result: { ok: true, value: { sessions: [] } } };
    },
    async mcp({ url, token }, toolName, params) {
      events.push({ type: 'mcp', token, project: params.projectKey, toolName, url, seq: events.length });
      return { kind: 'response', result: { ok: true, value: {} } };
    },
    async revoke({ url, token }) {
      events.push({ type: 'revoke', token, url, seq: events.length });
      return { ok: true, revoked: true };
    },
  };
  const link = injectedLink({ client });
  const results = await Promise.all(projects.map((project) => link.callTool('serial_list', { project })));
  assert.equal(results.every((result) => result.ok === true), true, JSON.stringify(results.find((result) => result.ok !== true)));

  const regs = events.filter((event) => event.type === 'register');
  const rpcs = events.filter((event) => event.type === 'rpc');
  const revokes = events.filter((event) => event.type === 'revoke');
  assert.equal(regs.length, 36);
  assert.equal(rpcs.length, 36);
  assert.equal(new Set(regs.map((event) => event.token)).size, 36, '每笔注册令牌唯一');
  assert.equal(revokes.length, 4, `并发 36 项目只应淘汰最旧 4 把，实际 revoke ${revokes.length}`);

  // 逐条注册核对：恰好一次 RPC；被淘汰的 4 条各恰好一次注销且晚于自己的 RPC。
  for (const reg of regs) {
    const mineReg = regs.filter((event) => event.token === reg.token);
    const mineRpc = rpcs.filter((event) => event.token === reg.token);
    const mineRevoke = revokes.filter((event) => event.token === reg.token);
    assert.equal(mineReg.length, 1, `${reg.project}: 注册记录不应被覆盖`);
    assert.equal(mineRpc.length, 1, `${reg.project}: RPC 次数`);
    assert.ok(mineRpc[0].seq > reg.seq, `${reg.project}: RPC 必须在注册之后`);
    if (mineRevoke.length > 0) {
      assert.equal(mineRevoke.length, 1, `${reg.project}: 淘汰注销次数`);
      assert.ok(mineRevoke[0].seq > mineRpc[0].seq, `${reg.project}: 不得先 revoke 后 RPC`);
    }
  }
  const evictedProjects = revokes
    .map((event) => regs.find((reg) => reg.token === event.token).project)
    .sort();
  assert.deepEqual(evictedProjects, projects.slice(0, 4).sort(), 'LRU 应淘汰最早注册的 4 个项目');

  // 重复 dispose 共享同一收尾过程：剩余 32 条补注销一次、不重复注销任何一条。
  const d1 = link.dispose();
  const d2 = link.dispose();
  await Promise.all([d1, d2, link.dispose()]);
  assert.equal(d1, d2, '重复 dispose 必须返回同一次收尾 Promise');
  const finalRevokes = events.filter((event) => event.type === 'revoke');
  assert.equal(finalRevokes.length, 36);
  for (const reg of regs) {
    const mineRevoke = finalRevokes.filter((event) => event.token === reg.token);
    const mineRpc = rpcs.filter((event) => event.token === reg.token);
    assert.equal(mineRevoke.length, 1, `${reg.project}: 全部收尾后注销必须恰好一次`);
    assert.ok(mineRevoke[0].seq > mineRpc[0].seq, `${reg.project}: 注销必须在 RPC 之后`);
  }
});

/* ───────────────── 用例 5：共享注册在飞 + 32 项目 + 重复 dispose ───────────────── */

test('ADV-003: 共享注册在飞 + 32 项目 + 重复 dispose——在途结束前不注销，之后每条恰好一次', async (t) => {
  const events = [];
  let issued = 0;
  let releaseShared;
  const sharedGate = new Promise((resolve) => { releaseShared = resolve; });
  const sharedProject = 'adv003-shared';
  const client = {
    async register({ url, project }) {
      issued += 1;
      const token = tokenForSeed(200 + issued);
      events.push({ type: 'register', token, project, url, seq: events.length });
      return { ok: true, token, scope: { level: 'project', projectKey: project } };
    },
    async mcp({ url, token }, toolName, params) {
      const project = params.project ?? params.projectKey;
      events.push({ type: 'mcp', token, project, toolName, url, seq: events.length });
      if (project === sharedProject) await sharedGate;
      return { kind: 'response', result: { ok: true, value: {} } };
    },
    async rpc({ url, token }, action, params) {
      events.push({ type: 'rpc', token, project: params.projectKey, action, url, seq: events.length });
      return { kind: 'response', result: { ok: true, value: { sessions: [] } } };
    },
    async revoke({ url, token }) {
      events.push({ type: 'revoke', token, url, seq: events.length });
      return { ok: true, revoked: true };
    },
  };
  const link = injectedLink({ client });
  const sharedA = link.callTool('debug_session', { project: sharedProject, action: 'probes' });
  const sharedB = link.callTool('debug_session', { project: sharedProject, action: 'probes' });
  await waitFor(() => {
    const calls = events.filter((event) => event.type === 'mcp' && event.project === sharedProject).length;
    return calls === 2 ? true : null;
  }, { label: '两个共享调用进入在飞枚举' });
  const sharedToken = events.find((event) => event.type === 'register').token;
  assert.equal(events.filter((event) => event.type === 'register').length, 1, '同项目共享一次注册');

  const others = Array.from({ length: 32 }, (_, index) => `adv003-other-${index}`);
  const otherResults = await Promise.all(others.map((project) => link.callTool('serial_list', { project })));
  assert.equal(otherResults.every((result) => result.ok === true), true);
  assert.equal(events.filter((event) => event.type === 'register').length, 33);
  assert.equal(events.filter((event) => event.type === 'rpc').length, 32);
  assert.equal(events.filter((event) => event.type === 'revoke').length, 0, '请求放行前不得提前注销');

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseShared();
  };
  const d1 = link.dispose();
  const d2 = link.dispose();
  try {
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    assert.equal(events.filter((event) => event.type === 'revoke').length, 0,
      'dispose 等待在途期间不得提前注销任何注册');
    let sharedSettled = false;
    Promise.all([sharedA, sharedB]).then(() => { sharedSettled = true; });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    assert.equal(sharedSettled, false, '放行前共享请求不得被提前结束');

    const marker = events.length;
    events.push({ type: 'release', seq: events.length });
    release();
    const [aResult, bResult] = await Promise.all([sharedA, sharedB]);
    assert.equal(aResult.ok, true, JSON.stringify(aResult.error));
    assert.equal(bResult.ok, true, JSON.stringify(bResult.error));
    await Promise.all([d1, d2]);
    assert.equal(d1, d2, '重复 dispose 必须返回同一次收尾 Promise');

    const regs = events.filter((event) => event.type === 'register');
    const revokes = events.filter((event) => event.type === 'revoke');
    assert.equal(regs.length, 33);
    assert.equal(new Set(regs.map((event) => event.token)).size, 33, '每笔注册令牌唯一');
    assert.equal(revokes.length, 33, '关闭收尾每条注册恰好注销一次');
    for (const reg of regs) {
      const mineReg = regs.filter((event) => event.token === reg.token);
      assert.equal(mineReg.length, 1);
      const mineRevoke = revokes.filter((event) => event.token === reg.token);
      assert.equal(mineRevoke.length, 1, `${reg.project}: 注销恰好一次`);
      assert.ok(mineRevoke[0].seq > marker, `${reg.project}: 注销必须在在途放行之后`);
      const uses = events.filter((event) => (event.type === 'mcp' || event.type === 'rpc') && event.token === reg.token);
      if (reg.token === sharedToken) {
        assert.equal(uses.length, 2, '共享注册承载两次在飞调用');
        assert.ok(mineRevoke[0].seq > Math.max(...uses.map((event) => event.seq)));
      } else {
        assert.equal(uses.length, 1, '每个项目各一次调用');
        assert.ok(mineRevoke[0].seq > uses[0].seq);
      }
    }
    await link.dispose();
    assert.equal(events.filter((event) => event.type === 'revoke').length, 33, '再次 dispose 不得重复注销');
  } finally {
    release();
    await Promise.allSettled([sharedA, sharedB]);
  }
});

/* ───────────────── 用例 6：fetchImpl 暂扣已完成的注册响应 + 重复 dispose ───────────────── */

test('ADV-003: 注册响应被暂扣时重复 dispose 共享收尾，放行后请求完成且晚到注册注销一次', async (t) => {
  const events = [];
  let issued = 0;
  let releaseRegister;
  let registerHeld = false;
  const registerGate = new Promise((resolve) => { releaseRegister = resolve; });
  const project = 'adv003-held';
  const mockFetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    const tokenHeader = init.headers?.[TOKEN_HEADER];
    if (pathname === '/client/register') {
      const body = JSON.parse(String(init.body));
      issued += 1;
      const token = tokenForSeed(300 + issued);
      events.push({ type: 'register', token, project: body.project, url, seq: events.length });
      // 响应已经由“Host”完成，但暂扣到放行才交回代理（模拟注册在关闭期间晚到）。
      const response = new Response(JSON.stringify({
        clientId: 1,
        token,
        scope: { level: 'project', projectKey: body.project },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
      registerHeld = true;
      await registerGate;
      events.push({ type: 'register-delivered', token, seq: events.length });
      return response;
    }
    if (pathname === '/rpc') {
      const body = JSON.parse(String(init.body));
      events.push({ type: 'rpc', token: tokenHeader, project: body.params?.projectKey, action: body.action, url, seq: events.length });
      return new Response(JSON.stringify({ ok: true, value: { sessions: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (pathname === '/client/revoke') {
      events.push({ type: 'revoke', token: tokenHeader, url, seq: events.length });
      return new Response(JSON.stringify({ ok: true, value: { revoked: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: false, error: { code: 'host/not-found', message: 'not found' } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };
  const link = injectedLink({ fetchImpl: mockFetch, closeGlobalDispatcher: false });
  const first = link.callTool('serial_list', { project });
  const second = link.callTool('serial_list', { project });
  await waitFor(() => (events.filter((event) => event.type === 'register').length === 1 ? true : null), {
    label: '注册请求已发出并被暂扣',
  });
  assert.equal(registerHeld, true);
  assert.equal(events.filter((event) => event.type === 'rpc').length, 0);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseRegister();
  };
  const d1 = link.dispose();
  const d2 = link.dispose();
  try {
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    assert.equal(events.filter((event) => event.type === 'revoke').length, 0,
      '注册响应尚未放行前不得注销或关闭连接池');
    events.push({ type: 'release', seq: events.length });
    release();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.ok, true, JSON.stringify(r1.error));
    assert.equal(r2.ok, true, JSON.stringify(r2.error));
    await Promise.all([d1, d2]);

    const regs = events.filter((event) => event.type === 'register');
    const delivered = events.filter((event) => event.type === 'register-delivered');
    const rpcs = events.filter((event) => event.type === 'rpc');
    const revokes = events.filter((event) => event.type === 'revoke');
    assert.equal(regs.length, 1, '两个请求共享一次注册');
    assert.equal(delivered.length, 1);
    assert.equal(rpcs.length, 2);
    assert.equal(revokes.length, 1, '晚到注册必须在关闭收尾中恰好注销一次');
    assert.equal(rpcs.every((event) => event.token === regs[0].token), true);
    assert.equal(revokes[0].token, regs[0].token);
    assert.ok(revokes[0].seq > Math.max(...rpcs.map((event) => event.seq)), '注销必须在两个请求完成之后');
    assert.ok(revokes[0].seq > delivered[0].seq);
    assert.equal(d1, d2, '重复 dispose 必须返回同一次收尾 Promise');
    await link.dispose();
    assert.equal(events.filter((event) => event.type === 'revoke').length, 1, '再次 dispose 不得重复注销');
  } finally {
    release();
    await Promise.allSettled([first, second]);
  }
});

/* ───────────────── 用例 7：EOF 与首次注销重叠（同步信号触发，无固定延时） ───────────────── */

test('ADV-003: EOF 与首次注销重叠时关闭等待在途结果并在剩余预算补试成功', { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'adv003-overlap-'));
  const rootToken = tokenForSeed(61);
  const clients = new ClientRegistry({ rootToken, now: () => FIXED_T0 });
  const liveness = createHostLiveness({ isProcessAlive: () => true, now: () => FIXED_T0 });
  const devices = createDeviceService({ now: () => FIXED_T0 });
  const currentProbe = {
    probeRef: 'usb-serial:COM20',
    kind: 'usb-serial-function',
    locator: 'COM20',
    mac: MAC_OLD,
    serialNumber: MAC_OLD,
    present: true,
    recognized: true,
  };
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    clientRegistry: clients,
    env: {
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: home,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    },
    now: () => FIXED_T0,
    enumerateProbes: async () => [{ ...currentProbe }],
    adapterFactory: () => {
      throw new Error('adapter factory must not be reached for probes-only overlap test');
    },
  });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { devices, debugTools },
    now: () => FIXED_T0,
  });
  const server = createHostServer({
    dispatcher,
    clientRegistry: clients,
    liveness,
    now: () => FIXED_T0,
    version: '0.0.0-adv003',
    log: () => {},
  });
  const port = await server.listen();
  const base = `http://127.0.0.1:${port}`;
  // 前两笔 /client/revoke 延迟 400ms 后断开（瞬时故障），后续请求正常放行。
  const gateway = createDropGateway(base, { failFirstRevokes: 2, revokeFailDelayMs: 400 });
  const gatewayUrl = await gateway.listen();
  const proxy = startProxy(t, {
    url: gatewayUrl,
    rootToken,
    hostPid: process.pid,
    env: isolatedEnv(home),
  });
  t.after(async () => {
    await gateway.close().catch(() => {});
    await server.close().catch(() => {});
    await debugTools.dispose().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  const projectA = 'adv003-overlap-a';
  const projectB = 'adv003-overlap-b';
  const projectC = 'adv003-overlap-c';
  const probes = (token, project) => hostMcp(base, token, 'debug_session', { project, action: 'probes' });

  const calledA = await proxy.call('debug_session', { project: projectA, action: 'probes' });
  assert.equal(calledA.payload.ok, true, JSON.stringify(calledA.payload));
  const registerC = await fetch(`${base}/client/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: rootToken },
    body: JSON.stringify({ kind: 'mcp', projectKey: projectC, agent: 'agent-live-c', pid: 4244 }),
    signal: AbortSignal.timeout(5000),
  });
  const bodyC = await registerC.json();
  assert.equal(registerC.status, 200, JSON.stringify(bodyC));
  const tokenC = bodyC.token;
  assert.equal((await probes(tokenC, projectC)).status, 200);

  // 同步信号：收到前两笔 /client/revoke 即发 EOF，不做固定延时。
  const bothInitialRevokesInFlight = gateway.waitForRevokeAttempts(2);
  gateway.armMcpDrop();
  const calledB = await proxy.call('debug_session', { project: projectB, action: 'probes' });
  assert.equal(calledB.payload.ok, false, `B 断流后应回失败信封：${JSON.stringify(calledB.payload)}`);
  await bothInitialRevokesInFlight;
  assert.equal(gateway.records.revokeAttempts.length, 2);
  assert.equal(gateway.records.revocations.length, 0, '前两笔注销在转发前被延迟/断开，尚未产生成功');
  proxy.child.stdin.end();
  const exited = await waitExit(proxy.child, 15_000);
  assert.equal(exited.signal, null, `proxy 应自然退出；stderr：\n${proxy.tail()}`);
  assert.equal(exited.code, 0, `proxy 正常退出码应为 0；stderr：\n${proxy.tail()}`);

  // 首次两笔失败后，关闭过程等待在途结果并在剩余预算内补试两笔：共 4 次尝试、2 次成功。
  assert.equal(gateway.records.revokeAttempts.length, 4, '应为首次 2 笔失败 + 关闭补试 2 笔');
  assert.equal(gateway.records.revokeAttempts.filter((attempt) => attempt.outcome === 'failed-before-forward').length, 2);
  assert.equal(gateway.records.revocations.length, 2, '补试两笔均应成功');
  const regs = gateway.records.registers;
  assert.equal(regs.length, 2);
  for (const reg of regs) {
    const mineAttempts = gateway.records.revokeAttempts.filter((attempt) => attempt.token === reg.token);
    const mineSuccesses = gateway.records.revocations.filter((entry) => entry.token === reg.token);
    assert.equal(mineAttempts.length, 2, `${reg.project}: 尝试次数`);
    assert.equal(mineSuccesses.length, 1, `${reg.project}: 成功次数`);
    assert.equal(mineSuccesses[0].status, 200);
    assert.deepEqual(mineSuccesses[0].body, { ok: true, value: { revoked: true } });
  }
  assert.equal(liveness.snapshot().clients.length, 1, '只剩活跃客户端 C');
  assert.equal(debugTools.stats().discoveredSelections, 1, '只剩 C 的发现选择');
  assert.equal(clients.scopeOf(tokenC).level, 'project', '其他活跃客户端 C 不受影响');
  assert.equal((await probes(tokenC, projectC)).status, 200);
  assert.equal((await probes(regs[0].token, projectA)).status, 401);
  assert.equal((await probes(regs[1].token, projectB)).status, 401);

  const revokeC = await fetch(`${base}/client/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: tokenC },
    body: '{}',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(revokeC.status, 200);
  await revokeC.json();
  assert.equal(liveness.snapshot().clients.length, 0);
  assert.equal(debugTools.stats().discoveredSelections, 0);
});

/* ───────────────── 用例 8：重复断流不重扫历史失败记录，恢复后关闭补试成功一次 ───────────────── */

test('ADV-003: 重复断流不重扫历史失败注册——每条累计尝试有界，恢复后关闭补试成功一次', async (t) => {
  const events = [];
  let issued = 0;
  let failRevokes = true;
  const hostUrl = 'http://127.0.0.1:9';
  const rootToken = tokenForSeed(92);
  const client = {
    async register({ url, project }) {
      issued += 1;
      const token = tokenForSeed(400 + issued);
      events.push({ type: 'register', token, project, url, seq: events.length });
      return { ok: true, token, scope: { level: 'project', projectKey: project } };
    },
    async mcp({ url, token }, toolName, params) {
      const project = params.project ?? params.projectKey;
      const dropped = project.startsWith('drop-');
      events.push({ type: 'mcp', token, project, url, ok: !dropped, seq: events.length });
      return dropped ? { kind: 'unreachable' } : { kind: 'response', result: { ok: true, value: {} } };
    },
    async rpc({ url, token }, action, params) {
      events.push({ type: 'rpc', token, project: params.projectKey, action, url, seq: events.length });
      return { kind: 'response', result: { ok: true, value: { sessions: [] } } };
    },
    async revoke({ url, token }) {
      const ok = !failRevokes;
      events.push({ type: 'revoke', token, url, ok, seq: events.length });
      return ok ? { ok: true, revoked: true } : { ok: false };
    },
  };
  const link = injectedLink({ client });
  const prime = () => {
    assert.equal(link.primeLink({ url: hostUrl, token: rootToken, pid: 4242 }), true);
  };
  prime();
  const okCall = await link.callTool('debug_session', { project: 'ok-0', action: 'probes' });
  assert.equal(okCall.ok, true, JSON.stringify(okCall.error));
  // 6 轮断流：首轮退役 2 条（ok-0 + drop-0），后续每轮新增 1 条，共 7 条注册。
  for (let round = 0; round < 6; round += 1) {
    if (round > 0) prime();
    const result = await link.callTool('debug_session', { project: `drop-${round}`, action: 'probes' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'host-not-running');
    const revokeEvents = events.filter((event) => event.type === 'revoke');
    assert.equal(revokeEvents.length, 2 + round, `round ${round}: 只有新退役记录尝试一次，不重扫历史`);
  }
  const regs = events.filter((event) => event.type === 'register');
  assert.equal(regs.length, 7);
  assert.equal(new Set(regs.map((event) => event.token)).size, 7);
  for (const reg of regs) {
    const mine = events.filter((event) => event.type === 'revoke' && event.token === reg.token);
    assert.equal(mine.length, 1, `${reg.project}: 断流阶段只首试一次`);
    assert.equal(mine[0].ok, false);
    assert.equal(mine[0].url, hostUrl, '保留原 Host 归属');
  }
  assert.equal(events.filter((event) => event.type === 'revoke').length, 7, '历史失败记录不随轮次反复全量重试');

  failRevokes = false;
  const recoverAt = events.length;
  events.push({ type: 'recover', seq: events.length });
  const d1 = link.dispose();
  const d2 = link.dispose();
  await Promise.all([d1, d2]);
  assert.equal(d1, d2);
  const revokes = events.filter((event) => event.type === 'revoke');
  assert.equal(revokes.length, 14, '恢复后关闭补试 7 条，每条总尝试 2 次');
  assert.equal(revokes.filter((event) => event.ok === true).length, 7, '每条注册确认成功一次');
  for (const reg of regs) {
    const mine = revokes.filter((event) => event.token === reg.token);
    assert.equal(mine.length, 2, `${reg.project}: 累计尝试次数有界`);
    assert.equal(mine[0].ok, false);
    assert.ok(mine[0].seq < recoverAt, `${reg.project}: 首试应在恢复前`);
    assert.equal(mine[1].ok, true);
    assert.ok(mine[1].seq > recoverAt, `${reg.project}: 补试成功应在恢复后`);
    assert.equal(mine[1].url, hostUrl, '补试仍指向原 Host URL');
  }
  await link.dispose();
  assert.equal(events.filter((event) => event.type === 'revoke').length, 14, '重复 dispose 不重复注销');
});

/* ───────────────── 用例 9：注销调度上限（并发 / 累计尝试 / 持续故障有限退出） ───────────────── */

test('ADV-003: 持续失败时每条注册最多尝试 3 次、并发不超过 4、未确认释放不计成功且关闭有限退出', async (t) => {
  const mock = schedulingMock({ failRevokes: () => true, revokeDelayMs: 10, tokenBase: 600 });
  const link = injectedLink({ client: mock.client });
  const projects = Array.from({ length: 8 }, (_, index) => `adv003-cap-${index}`);
  const results = await Promise.all(projects.map((project) => link.callTool('debug_session', { project, action: 'probes' })));
  assert.equal(results.every((result) => result.ok === true), true);
  assert.equal(mock.events.filter((event) => event.type === 'revoke').length, 0);

  const startedAt = Date.now();
  const d1 = link.dispose();
  const d2 = link.dispose();
  await Promise.all([d1, d2]);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(d1, d2);
  assert.ok(elapsedMs < 2500, `持续失败关闭应在有限时间退出，实际 ${elapsedMs}ms`);
  assert.ok(mock.maxActive() <= 4, `并发注销不得超过 4，实际 ${mock.maxActive()}`);
  assert.equal(mock.maxActive(), 4, '并发应达到上限 4（不是串行/无界）');
  const revokes = mock.events.filter((event) => event.type === 'revoke');
  assert.equal(revokes.length, 24, '8 条注册 × 每条累计尝试上限 3 次');
  assert.equal(revokes.filter((event) => event.ok === true).length, 0);
  for (const reg of mock.events.filter((event) => event.type === 'register')) {
    const mine = revokes.filter((event) => event.token === reg.token);
    assert.equal(mine.length, 3, `${reg.project}: 每条注册累计尝试上限 3`);
    assert.equal(mine.every((event) => event.ok === false), true, `${reg.project}: 未确认释放不得计为成功`);
  }
  await link.dispose();
  assert.equal(mock.events.filter((event) => event.type === 'revoke').length, 24, '再次 dispose 不追加尝试');
});

test('ADV-003: 待处理注销记录超过上限时停止追踪最旧记录，恢复后关闭只补试保留范围内注册', async (t) => {
  let fail = true;
  const mock = schedulingMock({
    failRevokes: () => fail,
    dropProject: (project) => project.startsWith('adv003-pending-'),
    tokenBase: 700,
  });
  const link = injectedLink({ client: mock.client });
  const hostUrl = 'http://127.0.0.1:9';
  const rootToken = tokenForSeed(93);
  const rounds = 70;
  for (let round = 0; round < rounds; round += 1) {
    assert.equal(link.primeLink({ url: hostUrl, token: rootToken, pid: 4242 }), true);
    const result = await link.callTool('debug_session', { project: `adv003-pending-${round}`, action: 'probes' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'host-not-running');
  }
  const initialRevokes = mock.events.filter((event) => event.type === 'revoke');
  assert.equal(initialRevokes.length, rounds, '断流期间每条新注册只首试一次，不重扫历史');
  assert.equal(initialRevokes.every((event) => event.ok === false), true);

  fail = false;
  const recoverAt = mock.events.length;
  mock.events.push({ type: 'recover', seq: mock.events.length });
  await link.dispose();
  const revokes = mock.events.filter((event) => event.type === 'revoke');
  const successes = revokes.filter((event) => event.ok === true);
  assert.equal(successes.length, 64, '待处理记录上限 64：只补试并成功保留范围内的 64 条');
  assert.ok(successes.length <= 64);
  assert.equal(successes.every((event) => event.seq > recoverAt), true);
  assert.equal(revokes.length, rounds + 64, '被丢弃的最旧 6 条不再重试，保留记录各补试一次');
  assert.equal(revokes.every((event) => event.url === hostUrl), true, '所有尝试保留原 Host URL');
});

test('ADV-003: 注销请求挂起时关闭预算内有限退出，未确认释放不计成功', { timeout: 15_000 }, async (t) => {
  const mock = schedulingMock({ hangRevoke: true, tokenBase: 800 });
  const link = injectedLink({ client: mock.client });
  const results = await Promise.all([
    link.callTool('debug_session', { project: 'adv003-hang-0', action: 'probes' }),
    link.callTool('debug_session', { project: 'adv003-hang-1', action: 'probes' }),
  ]);
  assert.equal(results.every((result) => result.ok === true), true);
  const startedAt = Date.now();
  await link.dispose();
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs >= 1000, `应等待在途尝试到预算约束，实际 ${elapsedMs}ms`);
  assert.ok(elapsedMs <= 4500, `挂起注销也应在关闭预算内退出，实际 ${elapsedMs}ms`);
  const revokes = mock.events.filter((event) => event.type === 'revoke');
  assert.equal(revokes.filter((event) => event.ok === true).length, 0);
  for (const reg of mock.events.filter((event) => event.type === 'register')) {
    const mine = revokes.filter((event) => event.token === reg.token);
    assert.ok(mine.length >= 1 && mine.length <= 3, `${reg.project}: 尝试次数应在 1..3，实际 ${mine.length}`);
    assert.equal(mine.every((event) => event.ok === false), true);
  }
});

/* ───────────────── 第四轮：健康 EOF 首次注销 / 在途等待与注销预算分离 / 语义与并发边界 ───────────────── */

test('ADV-003: 健康 Host 正常 EOF 并发 70 项目全部首次注销一次且注册与选择清零', { timeout: 40_000 }, async (t) => {
  const projects = Array.from({ length: 70 }, (_, index) => `adv003-r4-eof-${String(index).padStart(2, '0')}`);
  let armBarrier = false;
  let entered = 0;
  let releaseBarrier = null;
  let resolveAllEntered = null;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  const allEntered = new Promise((resolve) => { resolveAllEntered = resolve; });
  const host = await createR4Host(t, {
    enumerateProbes: async () => {
      if (armBarrier) {
        entered += 1;
        if (entered === projects.length) resolveAllEntered();
        await barrier;
      }
      return [{ ...R4_PROBE }];
    },
  });
  const gateway = createDropGateway(host.base, { revokeDelayMs: 100 });
  const gatewayUrl = await gateway.listen();
  const proxy = startProxy(t, {
    url: gatewayUrl,
    rootToken: host.rootToken,
    hostPid: process.pid,
    env: isolatedEnv(host.home),
  });
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });

  const projectC = 'adv003-r4-eof-live-c';
  const registerC = await fetch(`${host.base}/client/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: host.rootToken },
    body: JSON.stringify({ kind: 'mcp', projectKey: projectC, agent: 'agent-live-c', pid: 4344 }),
    signal: AbortSignal.timeout(5000),
  });
  const bodyC = await registerC.json();
  assert.equal(registerC.status, 200, JSON.stringify(bodyC));
  const tokenC = bodyC.token;
  assert.equal((await hostMcp(host.base, tokenC, 'debug_session', { project: projectC, action: 'probes' })).status, 200);

  armBarrier = true;
  const callsPromise = Promise.all(projects.map((project) => (
    proxy.call('debug_session', { project, action: 'probes' })
  )));
  await allEntered;
  assert.equal(entered, projects.length, '70 个并发 probe 应全部进入枚举');
  assert.equal(gateway.records.registers.length, projects.length, '进入枚举前 70 个项目均已注册');
  proxy.child.stdin.end();
  armBarrier = false;
  releaseBarrier();
  const results = await callsPromise;
  for (const result of results) assert.equal(result.payload.ok, true, JSON.stringify(result.payload));

  const exited = await waitExit(proxy.child, 20_000);
  assert.equal(exited.signal, null, `proxy 应自然退出；stderr：\n${proxy.tail()}`);
  assert.equal(exited.code, 0, `proxy 正常退出码应为 0；stderr：\n${proxy.tail()}`);

  const regs = gateway.records.registers;
  assert.equal(regs.length, projects.length, '70 个项目各注册一次');
  assert.deepEqual(
    [...regs.map((entry) => entry.project)].sort(),
    [...projects].sort(),
    '注册项目与并发 probes 完全对应',
  );
  assert.equal(gateway.records.revokeAttempts.length, projects.length, '70 条首次注销都必须尝试，不得被 64 上限淘汰');
  assert.equal(gateway.records.revocations.length, projects.length, '70 条注销均确认成功');
  for (const reg of regs) {
    const attempts = gateway.records.revokeAttempts.filter((entry) => entry.token === reg.token);
    const successes = gateway.records.revocations.filter((entry) => entry.token === reg.token);
    assert.equal(attempts.length, 1, `${reg.project}: 恰好首次注销一次`);
    assert.equal(attempts[0].outcome, 'forwarded');
    assert.equal(successes.length, 1, `${reg.project}: 恰好成功一次`);
    assert.equal(successes[0].status, 200);
    assert.deepEqual(successes[0].body, { ok: true, value: { revoked: true } });
    const mcpEvents = gateway.records.events.filter((event) => event.type === 'mcp-response' && event.token === reg.token);
    const revokeEvents = gateway.records.events.filter((event) => event.type === 'revoke-attempt' && event.token === reg.token);
    assert.equal(mcpEvents.length, 1, `${reg.project}: 最后一次调用已结束`);
    assert.equal(revokeEvents.length, 1);
    assert.ok(revokeEvents[0].seq > mcpEvents[0].seq, `${reg.project}: 注销必须晚于最后一次调用结束`);
    assert.equal((await hostMcp(host.base, reg.token, 'debug_session', { project: reg.project, action: 'probes' })).status, 401);
  }
  assert.equal(host.liveness.snapshot().clients.length, 1, '只剩其他活跃客户端 C');
  assert.equal(host.debugTools.stats().discoveredSelections, 1, '只剩 C 的发现选择');
  assert.equal(host.clients.scopeOf(tokenC).level, 'project', '其他活跃客户端 C 不受影响');
  assert.equal((await hostMcp(host.base, tokenC, 'debug_session', { project: projectC, action: 'probes' })).status, 200);

  const revokeC = await fetch(`${host.base}/client/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: tokenC },
    body: '{}',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(revokeC.status, 200);
  await revokeC.json();
  assert.equal(host.liveness.snapshot().clients.length, 0);
  assert.equal(host.debugTools.stats().discoveredSelections, 0);
});

test('ADV-003: 直接 dispose 等待 3150ms 在途调用后仍享有完整注销预算并首次注销成功', { timeout: 30_000 }, async (t) => {
  let markEntered = null;
  let releaseProbe = null;
  const entered = new Promise((resolve) => { markEntered = resolve; });
  const probeGate = new Promise((resolve) => { releaseProbe = resolve; });
  const host = await createR4Host(t, {
    enumerateProbes: async () => {
      markEntered();
      await probeGate;
      return [{ ...R4_PROBE }];
    },
  });
  const forwarder = createRecordingForwarder(host.base);
  const forwarderUrl = await forwarder.listen();
  const link = createHostLink({
    directory: host.home,
    argv: [],
    env: isolatedEnv(host.home),
    warn: () => {},
  });
  t.after(async () => {
    await forwarder.close().catch(() => {});
    await host.close().catch(() => {});
  });
  assert.equal(link.primeLink({ url: forwarderUrl, token: host.rootToken, pid: process.pid }), true);

  const startedAt = Date.now();
  const callPromise = link.callTool('debug_session', { project: 'adv003-r4-late', action: 'probes' });
  await entered;
  const disposePromise = link.dispose();
  await sleep(3150);
  releaseProbe();
  const callResult = await callPromise;
  const callFinishedAt = Date.now();
  assert.equal(callResult.ok, true, JSON.stringify(callResult.error));
  await disposePromise;

  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs >= 3150, `应等待在途枚举完成，实际 ${elapsedMs}ms`);
  assert.equal(forwarder.records.registrations.length, 1);
  const revokes = forwarder.records.revocations;
  assert.equal(revokes.length, 1, '晚完成的调用仍必须有首次注销机会');
  assert.equal(revokes[0].status, 200);
  assert.deepEqual(revokes[0].body, { ok: true, value: { revoked: true } });
  assert.ok(revokes[0].at >= callFinishedAt, '不得提前注销，必须晚于在途调用收尾');
  const token = forwarder.records.registrations[0].token;
  assert.equal(host.liveness.snapshot().clients.length, 0, '注册与活跃记录应清零');
  assert.equal(host.debugTools.stats().discoveredSelections, 0, '发现选择应清零');
  assert.equal((await hostMcp(host.base, token, 'debug_session', { project: 'adv003-r4-late', action: 'probes' })).status, 401);
});

test('ADV-003: HTTP 200 ok=true 但 value.revoked=false 不计成功，关闭在预算内补试并清零', { timeout: 20_000 }, async (t) => {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base, { fakeNotRevokedFirst: 1 });
  const gatewayUrl = await gateway.listen();
  const link = createHostLink({
    directory: host.home,
    argv: [],
    env: isolatedEnv(host.home),
    warn: () => {},
  });
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  assert.equal(link.primeLink({ url: gatewayUrl, token: host.rootToken, pid: 4242 }), true);
  const result = await link.callTool('debug_session', { project: 'adv003-r4-not-revoked', action: 'probes' });
  assert.equal(result.ok, true, JSON.stringify(result.error));

  await link.dispose();
  const attempts = gateway.records.revokeAttempts;
  assert.equal(attempts.length, 2, 'value.revoked=false 不得当作完成，应在关闭预算内补试一次');
  assert.equal(attempts[0].outcome, 'fake-not-revoked');
  assert.equal(attempts[1].outcome, 'forwarded');
  assert.equal(gateway.records.revocations.length, 1);
  assert.equal(gateway.records.revocations[0].status, 200);
  assert.deepEqual(gateway.records.revocations[0].body, { ok: true, value: { revoked: true } });
  const token = gateway.records.registers[0].token;
  assert.equal(host.liveness.snapshot().clients.length, 0);
  assert.equal(host.debugTools.stats().discoveredSelections, 0);
  assert.equal((await hostMcp(host.base, token, 'debug_session', { project: 'adv003-r4-not-revoked', action: 'probes' })).status, 401);
});

test('ADV-003: 注入 client 返回 ok=true 但 value.revoked=false 也不计成功并补试', { timeout: 10_000 }, async (t) => {
  const revokes = [];
  const client = {
    async register({ url, project }) {
      return { ok: true, token: tokenForSeed(950), scope: { level: 'project', projectKey: project }, url };
    },
    async mcp() {
      return { kind: 'response', result: { ok: true, value: {} } };
    },
    async rpc() {
      return { kind: 'response', result: { ok: true, value: { sessions: [] } } };
    },
    async revoke({ url, token }) {
      revokes.push({ url, token });
      return revokes.length === 1
        ? { ok: true, value: { revoked: false } }
        : { ok: true, value: { revoked: true } };
    },
  };
  const link = injectedLink({ client });
  const result = await link.callTool('debug_session', { project: 'adv003-r4-injected-false', action: 'probes' });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  await link.dispose();
  assert.equal(revokes.length, 2, 'value.revoked=false 必须保留记录并在关闭预算内补试');
  assert.equal(revokes[1].url, revokes[0].url, '补试保留原 Host 归属');
  await link.dispose();
  assert.equal(revokes.length, 2, '成功后不再重复注销');
});

test('ADV-003: 忽略期限的注入注销请求仍受真实并发上限 4 约束', { timeout: 15_000 }, async (t) => {
  const mock = schedulingMock({ failRevokes: () => true, revokeDelayMs: 2200, tokenBase: 900 });
  const link = injectedLink({ client: mock.client });
  const projects = Array.from({ length: 8 }, (_, index) => `adv003-r4-raw-${index}`);
  const results = await Promise.all(projects.map((project) => (
    link.callTool('debug_session', { project, action: 'probes' })
  )));
  assert.equal(results.every((result) => result.ok === true), true);

  const startedAt = Date.now();
  await link.dispose();
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs <= 4500, `应在关闭预算内有限退出，实际 ${elapsedMs}ms`);
  assert.ok(mock.maxActive() <= 4, `忽略期限的底层请求也不得超过并发 4，实际 ${mock.maxActive()}`);
  assert.equal(mock.maxActive(), 4, '应达到并发上限 4 而不是串行');
  const revokes = mock.events.filter((event) => event.type === 'revoke');
  assert.equal(revokes.filter((event) => event.ok === true).length, 0);
  for (const reg of mock.events.filter((event) => event.type === 'register')) {
    const mine = revokes.filter((event) => event.token === reg.token);
    assert.ok(mine.length >= 1 && mine.length <= 3, `${reg.project}: 累计尝试应有界，实际 ${mine.length}`);
    assert.equal(mine.every((event) => event.ok === false), true);
  }
});

test('ADV-003: HTTP 200 但缺 value 的裸 ok:true 不算确认，关闭预算内补试成功', { timeout: 20_000 }, async (t) => {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base, { fakeBareOkFirst: 1 });
  const gatewayUrl = await gateway.listen();
  const link = createHostLink({
    directory: host.home,
    argv: [],
    env: isolatedEnv(host.home),
    warn: () => {},
  });
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  assert.equal(link.primeLink({ url: gatewayUrl, token: host.rootToken, pid: 4242 }), true);
  const result = await link.callTool('debug_session', { project: 'adv003-r5-http-bare', action: 'probes' });
  assert.equal(result.ok, true, JSON.stringify(result.error));

  await link.dispose();
  const attempts = gateway.records.revokeAttempts;
  assert.equal(attempts.length, 2, '缺 value 的 ok:true 不得当作完成，应在关闭预算内补试一次');
  assert.equal(attempts[0].outcome, 'fake-bare-ok');
  assert.equal(attempts[1].outcome, 'forwarded');
  assert.equal(gateway.records.revocations.length, 1);
  assert.deepEqual(gateway.records.revocations[0].body, { ok: true, value: { revoked: true } });
  const token = gateway.records.registers[0].token;
  assert.equal(host.liveness.snapshot().clients.length, 0);
  assert.equal(host.debugTools.stats().discoveredSelections, 0);
  assert.equal((await hostMcp(host.base, token, 'debug_session', { project: 'adv003-r5-http-bare', action: 'probes' })).status, 401);
});

test('ADV-003: 注入 client 返回缺 value 的裸 ok:true 也不计成功并补试', { timeout: 10_000 }, async (t) => {
  const revokes = [];
  const client = {
    async register({ project }) {
      return { ok: true, token: tokenForSeed(960), scope: { level: 'project', projectKey: project } };
    },
    async mcp() {
      return { kind: 'response', result: { ok: true, value: {} } };
    },
    async rpc() {
      return { kind: 'response', result: { ok: true, value: { sessions: [] } } };
    },
    async revoke({ url, token }) {
      revokes.push({ url, token });
      return revokes.length === 1 ? { ok: true } : { ok: true, revoked: true };
    },
  };
  const link = injectedLink({ client });
  const result = await link.callTool('debug_session', { project: 'adv003-r5-injected-bare', action: 'probes' });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  await link.dispose();
  assert.equal(revokes.length, 2, '裸 ok:true 必须保留记录并在关闭预算内补试');
  assert.equal(revokes[1].url, revokes[0].url, '补试保留原 Host 归属');
  await link.dispose();
  assert.equal(revokes.length, 2, '获得 revoked:true 后不再重复注销');
});

test('ADV-003: 失败积压上限只统计已结算失败——100 项含 4 笔在途首试全清，对照 96/64 与 102/70', { timeout: 60_000 }, async (t) => {
  const timing = await runR5BacklogScenario(t, { total: 100, failFirst: 64, hold: 4 });
  assert.equal(timing.perReg.every((entry) => entry.attempts.length >= 1), true, '100 条都必须完成首次尝试');
  assert.equal(
    timing.perReg.filter((entry) => entry.successes.length === 1).length,
    100,
    '100 条最终各成功注销一次（不得提前停止追踪 0–3 号）',
  );
  const timingTwoAttempts = timing.perReg.filter((entry) => entry.attempts.length === 2);
  const timingHeld = timing.perReg.filter((entry) => entry.attempts.some((attempt) => attempt.held === true));
  const timingSingle = timing.perReg.filter((entry) => entry.attempts.length === 1);
  assert.equal(timingTwoAttempts.length, 64, '前 64 条失败记录各补试一次');
  assert.equal(timingTwoAttempts.every((entry) => (
    entry.attempts[0].outcome === 'failed-before-forward'
    && entry.attempts[1].outcome === 'forwarded'
  )), true);
  assert.equal(timingHeld.length, 4, '4 笔暂扣在途首试放行后成功');
  assert.equal(timingHeld.every((entry) => entry.attempts.length === 1), true, '在途首试不得被提前丢弃重试');
  assert.equal(timingSingle.length, 36, '4 笔暂扣 + 32 笔缓存收尾首试');
  assert.deepEqual(timing.unconfirmed, [], '最早 0–3 号不得被误停止追踪');
  assert.equal(timing.residualClients, 0, '100 项注册与活跃记录清零');
  assert.equal(timing.residualSelections, 0, '100 项发现选择清零');
  assert.deepEqual(
    { tracked: timing.stats.tracked, queued: timing.stats.queued, cached: timing.stats.cached },
    { tracked: 0, queued: 0, cached: 0 },
  );

  const exact = await runR5BacklogScenario(t, { total: 96, failFirst: 64 });
  assert.equal(exact.perReg.every((entry) => entry.successes.length === 1), true);
  assert.equal(exact.perReg.filter((entry) => entry.attempts.length === 2).length, 64);
  assert.equal(exact.perReg.filter((entry) => entry.attempts.length === 1).length, 32);
  assert.deepEqual(exact.unconfirmed, []);
  assert.equal(exact.residualClients, 0);
  assert.equal(exact.residualSelections, 0);

  const boundary = await runR5BacklogScenario(t, { total: 102, failFirst: 70 });
  const boundarySuccessCount = boundary.perReg.filter((entry) => entry.successes.length === 1).length;
  assert.equal(boundarySuccessCount, 96, '失败上限 64：保留范围内 96 条成功');
  assert.equal(boundary.perReg.filter((entry) => entry.attempts.length === 2 && entry.successes.length === 1).length, 64);
  assert.equal(boundary.perReg.filter((entry) => entry.attempts.length === 1 && entry.successes.length === 0).length, 6, '最旧 6 条失败记录停止追踪');
  assert.equal(boundary.perReg.filter((entry) => entry.attempts.length === 1 && entry.successes.length === 1).length, 32);
  assert.equal(boundary.unconfirmed.length, 6);
  assert.equal(boundary.residualClients, 6, '102/70 为失败上限设计边界：残留 6 条活跃记录');
  assert.equal(boundary.residualSelections, 6, '102/70 为失败上限设计边界：残留 6 条选择');
});

test('ADV-003: 注入 client 已兑现 timedOut:true 与普通失败同口径补试/计数', { timeout: 20_000 }, async () => {
  const projects = Array.from({ length: 102 }, (_, index) => `adv003-r6-timedout-${String(index).padStart(3, '0')}`);

  async function runScenario(failureResult) {
    let issued = 0;
    let revokeCalls = 0;
    const revokes = [];
    const client = {
      async register({ project }) {
        issued += 1;
        return {
          ok: true,
          token: tokenForSeed(1200 + issued),
          scope: { level: 'project', projectKey: project },
        };
      },
      async mcp() {
        return { kind: 'response', result: { ok: true, value: {} } };
      },
      async rpc() {
        return { kind: 'response', result: { ok: true, value: { sessions: [] } } };
      },
      async revoke({ token }) {
        revokeCalls += 1;
        if (revokeCalls <= 70) {
          revokes.push({ token, ok: false });
          return { ...failureResult };
        }
        revokes.push({ token, ok: true });
        return { ok: true, revoked: true };
      },
    };
    const link = injectedLink({ client });
    for (const project of projects) {
      const result = await link.callTool('debug_session', { project, action: 'probes' });
      assert.equal(result.ok, true, JSON.stringify(result.error));
    }
    await waitFor(() => {
      const stats = link.revocationStats();
      return stats.active === 0 && stats.queued === 0 ? stats : null;
    }, { label: '70 次首试失败全部结算' });
    const beforeDispose = link.revocationStats();
    await link.dispose();
    const afterDispose = link.revocationStats();
    const byToken = new Map();
    for (const entry of revokes) {
      const bucket = byToken.get(entry.token) ?? { attempts: 0, successes: 0 };
      bucket.attempts += 1;
      if (entry.ok) bucket.successes += 1;
      byToken.set(entry.token, bucket);
    }
    const perReg = [...byToken.values()];
    return {
      beforeDispose,
      afterDispose,
      totalAttempts: revokes.length,
      successCount: revokes.filter((entry) => entry.ok).length,
      retriedOnceThenSucceeded: perReg.filter((entry) => entry.attempts === 2 && entry.successes === 1).length,
      firstAttemptSucceeded: perReg.filter((entry) => entry.attempts === 1 && entry.successes === 1).length,
      neverRetried: perReg.filter((entry) => entry.attempts === 1 && entry.successes === 0).length,
    };
  }

  const expected = {
    beforeDispose: { tracked: 96, queued: 0, active: 0, cached: 32 },
    afterDispose: { tracked: 0, queued: 0, active: 0, cached: 0 },
    totalAttempts: 166,
    successCount: 96,
    retriedOnceThenSucceeded: 64,
    firstAttemptSucceeded: 32,
    neverRetried: 6,
  };
  assert.deepEqual(await runScenario({ ok: false }), expected, '普通失败对照');
  assert.deepEqual(
    await runScenario({ ok: false, timedOut: true }),
    expected,
    '注入 client 已兑现 timedOut:true 必须与普通失败同样计入已结算失败并按上限补试',
  );
});

test('ADV-003: 关闭预算耗尽后释放未确认注册映射引用，迟到兑现后归零', { timeout: 20_000 }, async (t) => {
  const mock = schedulingMock({ manualRevoke: true, tokenBase: 1100 });
  const link = injectedLink({ client: mock.client });
  const projects = Array.from({ length: 100 }, (_, index) => `adv003-r5-hang-${index}`);
  for (const project of projects) {
    const result = await link.callTool('debug_session', { project, action: 'probes' });
    assert.equal(result.ok, true, JSON.stringify(result.error));
  }
  assert.equal(mock.pendingRevokes.length, 4, '并发上限 4 笔首试在途挂起');
  assert.equal(typeof link.revocationStats, 'function', '应提供关闭收尾诊断计数');
  assert.equal(link.revocationStats().tracked, 100, '关闭前仍跟踪全部 100 条注册');

  const startedAt = Date.now();
  await link.dispose();
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs >= 2500 && elapsedMs <= 4500, `关闭预算内有限退出，实际 ${elapsedMs}ms`);
  const afterDispose = link.revocationStats();
  assert.equal(afterDispose.queued, 0, '关闭完成时队列引用清零');
  assert.equal(afterDispose.tracked, 0, '关闭完成时释放 registrations 映射引用');
  assert.equal(afterDispose.cached, 0, '关闭完成时释放项目缓存引用');
  assert.equal(afterDispose.active, 4, '4 笔底层挂起请求尚未兑现');

  for (const pending of mock.pendingRevokes) pending.resolve({ ok: true, revoked: true });
  await waitFor(() => (link.revocationStats().active === 0 ? true : null), { label: '迟到 4 笔兑现归零' });
  const afterLate = link.revocationStats();
  assert.deepEqual(
    { tracked: afterLate.tracked, queued: afterLate.queued, active: afterLate.active, cached: afterLate.cached },
    { tracked: 0, queued: 0, active: 0, cached: 0 },
  );
});

/* ───────────── item 252：Host 项目令牌空闲租约/TTL + 请求入口惰性清扫 ───────────── */

function r4Link(host, gatewayUrl) {
  const link = createHostLink({
    directory: host.home,
    argv: [],
    env: isolatedEnv(host.home),
    warn: () => {},
  });
  assert.equal(link.primeLink({ url: gatewayUrl, token: host.rootToken, pid: process.pid }), true);
  return link;
}

const retryUntil = (check, label, timeoutMs = 5000) => waitFor(() => (check() ? true : null), { label, timeoutMs });

/** 真实 Host + 网关的发现文件代理：hello 每次重读同一份发现文件，供过期重发现/重启重注册用例复用。 */
async function createDiscoveryFileLink(host, gatewayUrl, name) {
  const discoveryFile = path.join(host.home, `${name}-discovery.json`);
  const rewriteDiscovery = (token) => writeFile(discoveryFile, JSON.stringify({
    v: 1,
    pid: process.pid,
    url: gatewayUrl,
    token,
    startedAt: 1,
    protocol: PROTOCOL_VERSION,
    devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
  }), 'utf8');
  await rewriteDiscovery(host.rootToken);
  const hello = async () => ({
    v: 1,
    op: 'hello',
    ok: true,
    pid: process.pid,
    state: 'running',
    protocol: PROTOCOL_VERSION,
    devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
    startedAt: 1,
    discoveryFile,
  });
  const link = createHostLink({
    directory: host.home,
    pipe: `\\\\.\\pipe\\${name}`,
    lockFile: path.join(host.home, 'host.lock.json'),
    hello,
    argv: [],
    env: isolatedEnv(host.home),
    warn: () => {},
  });
  return { link, discoveryFile, rewriteDiscovery };
}

test('ADV-003 item252: 单轮 102/70 即时 residual=6 且令牌真实有效，推进时钟过 TTL 并触发清扫后 Host 各面清零', { timeout: 30_000 }, async (t) => {
  const projects = Array.from({ length: 102 }, (_, index) => `item252-boundary-${String(index).padStart(3, '0')}`);
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base, { failFirstRevokes: 70 });
  const gatewayUrl = await gateway.listen();
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  const link = r4Link(host, gatewayUrl);
  try {
    let peakHostClients = 0;
    let peakProxyCached = 0;
    for (const project of projects) {
      const result = await link.callTool('debug_session', { project, action: 'probes' });
      assert.equal(result.ok, true, `${project}: ${JSON.stringify(result.error)}`);
      peakHostClients = Math.max(peakHostClients, host.liveness.snapshot().clients.length);
      peakProxyCached = Math.max(peakProxyCached, link.revocationStats().cached);
    }
    // 尚未到 TTL 的持续注册峰值量测：Host 占用随活跃注册到 102，代理缓存仍受 LRU 32 约束。
    assert.equal(peakHostClients, 102, 'TTL 前持续注册的 Host 占用峰值为 102，不提前回收');
    assert.equal(peakProxyCached, 32, 'TTL 前持续注册的代理缓存峰值受既有 LRU 上限 32 约束');
    // 最后一次调用返回不等于异步首试注销已结算：有界等到 70 笔首试队列与在途请求全部收尾。
    await waitFor(() => {
      const stats = link.revocationStats();
      return stats.queued === 0
        && stats.active === 0
        && gateway.records.revokeAttempts.length === 70
        ? stats
        : null;
    }, { label: '102/70 首试注销全部结算', timeoutMs: 5000 });
    assert.equal(link.revocationStats().tracked, 96, '失败积压 64 + 缓存 32 保持既有边界');
    await link.dispose();
    assert.deepEqual(
      { tracked: link.revocationStats().tracked, queued: link.revocationStats().queued, cached: link.revocationStats().cached },
      { tracked: 0, queued: 0, cached: 0 },
    );
    // 既有设计边界：单次 102/70 dispose 即时残留 6（不加任何时钟推进）。
    assert.equal(host.liveness.snapshot().clients.length, 6, '单次 102/70 dispose 即时 residual=6');
    assert.equal(host.debugTools.stats().discoveredSelections, 6, '单次 102/70 dispose 即时选择残留=6');
    const validTokens = gateway.records.registers
      .filter((entry) => {
        try { host.clients.scopeOf(entry.token); return true; } catch { return false; }
      })
      .map((entry) => entry.token);
    assert.equal(validTokens.length, 6, '即时残留的 6 把令牌在 Host 仍真实有效');
    const sampleReg = gateway.records.registers.find((entry) => entry.token === validTokens[0]);
    const sampleAttempts = gateway.records.revokeAttempts.filter((attempt) => attempt.token === validTokens[0]);
    assert.equal(sampleAttempts.length, 1, '残留令牌只首试一次');
    assert.equal(sampleAttempts[0].outcome, 'failed-before-forward');
    assert.equal(gateway.records.revocations.some((entry) => entry.token === validTokens[0]), false, '从未成功注销');
    const directBefore = await hostMcp(host.base, validTokens[0], 'debug_session', { project: sampleReg.project, action: 'probes' });
    assert.equal(directBefore.status, 200, '残留令牌仍可被 Host 直接接受');
    assert.equal(directBefore.payload?.ok, true);

    // 推进时钟过空闲 TTL，再用普通请求入口触发惰性清扫（无需后台计时器/重启 Host）。
    host.clock.value += PROJECT_TOKEN_IDLE_TTL_MS + 1;
    const status = await hostRpc(host.base, host.rootToken, {
      action: 'host.status',
      params: {},
      client: { kind: 'shell' },
    });
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.ok, true);
    assert.equal(host.liveness.snapshot().clients.length, 0, '清扫后 liveness 占用归零');
    assert.equal(host.debugTools.stats().discoveredSelections, 0, '清扫后发现选择归零');
    for (const entry of gateway.records.registers) {
      assert.throws(() => host.clients.scopeOf(entry.token), (error) => error?.code === 'host/unauthorized',
        `${entry.project}: 过期令牌必须 host/unauthorized`);
    }
    const directAfter = await hostMcp(host.base, validTokens[0], 'debug_session', { project: sampleReg.project, action: 'probes' });
    assert.equal(directAfter.status, 401, '过期残留令牌直接 /mcp 必须 401');
    assert.equal(directAfter.body.error?.code, 'host/unauthorized');
    assert.deepEqual(host.clients.scopeOf(host.rootToken), { level: 'global' }, 'root token 不随项目令牌租约过期');
  } finally {
    await link.dispose().catch(() => {});
  }
});

test('ADV-003 item252: 持久 Host 重复 102/70 多轮，每轮过期清扫后不按轮增长', { timeout: 60_000 }, async (t) => {
  const host = await createR4Host(t);
  try {
    for (let round = 0; round < 3; round += 1) {
      const gateway = createDropGateway(host.base, { failFirstRevokes: 70 });
      const gatewayUrl = await gateway.listen();
      const link = r4Link(host, gatewayUrl);
      try {
        for (let index = 0; index < 102; index += 1) {
          const project = `item252-repeat-${round}-${String(index).padStart(3, '0')}`;
          const result = await link.callTool('debug_session', { project, action: 'probes' });
          assert.equal(result.ok, true, `${project}: ${JSON.stringify(result.error)}`);
        }
        await link.dispose();
        assert.equal(link.revocationStats().tracked, 0, `round ${round}: dispose 后本地映射清零`);
        assert.equal(host.liveness.snapshot().clients.length, 6, `round ${round}: 即时残留仍为 6，不得累积`);
        assert.equal(host.debugTools.stats().discoveredSelections, 6, `round ${round}: 选择残留仍为 6`);
        const validTokens = gateway.records.registers.filter((entry) => {
          try { host.clients.scopeOf(entry.token); return true; } catch { return false; }
        });
        assert.equal(validTokens.length, 6, `round ${round}: 仅本轮 6 把令牌有效`);

        host.clock.value += PROJECT_TOKEN_IDLE_TTL_MS + 1;
        const swept = await hostRpc(host.base, host.rootToken, {
          action: 'host.status',
          params: {},
          client: { kind: 'shell' },
        });
        assert.equal(swept.status, 200, JSON.stringify(swept.body));
        assert.equal(host.liveness.snapshot().clients.length, 0, `round ${round}: 过期后占用归零`);
        assert.equal(host.debugTools.stats().discoveredSelections, 0, `round ${round}: 过期后选择归零`);
        for (const entry of gateway.records.registers) {
          assert.throws(() => host.clients.scopeOf(entry.token), (error) => error?.code === 'host/unauthorized',
            `round ${round} ${entry.project}: 所有过期令牌都必须失效`);
        }
      } finally {
        await gateway.close().catch(() => {});
      }
    }
  } finally {
    await host.close();
  }
});

test('ADV-003 item252: 慢 forward（300ms）dispose 预算耗尽后推进时钟清扫归零', { timeout: 40_000 }, async (t) => {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base, { revokeDelayMs: 300 });
  const gatewayUrl = await gateway.listen();
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  const link = r4Link(host, gatewayUrl);
  for (let index = 0; index < 102; index += 1) {
    const project = `item252-slow-fwd-${String(index).padStart(3, '0')}`;
    const result = await link.callTool('debug_session', { project, action: 'probes' });
    assert.equal(result.ok, true, `${project}: ${JSON.stringify(result.error)}`);
  }
  await link.dispose();
  assert.equal(link.revocationStats().tracked, 0, 'dispose 已释放本地未确认记录');
  const residualClients = host.liveness.snapshot().clients.length;
  const residualSelections = host.debugTools.stats().discoveredSelections;
  assert.ok(residualClients > 0, `慢 forward + 3s 退出预算应留下未确认 Host 残留，实际 ${residualClients}`);
  assert.equal(residualSelections, residualClients, '选择残留与占用残留同源');
  const validTokens = gateway.records.registers
    .filter((entry) => {
      try { host.clients.scopeOf(entry.token); return true; } catch { return false; }
    })
    .map((entry) => entry.token);
  assert.equal(validTokens.length, residualClients, '残留必须对应 Host 真实有效令牌');
  const sampleReg = gateway.records.registers.find((entry) => entry.token === validTokens[0]);
  const before = await hostMcp(host.base, validTokens[0], 'debug_session', { project: sampleReg.project, action: 'probes' });
  assert.equal(before.status, 200);
  assert.equal(before.payload?.ok, true);

  host.clock.value += PROJECT_TOKEN_IDLE_TTL_MS + 1;
  const status = await hostRpc(host.base, host.rootToken, { action: 'host.status', params: {}, client: { kind: 'shell' } });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(host.liveness.snapshot().clients.length, 0, '过期后 liveness 占用归零');
  assert.equal(host.debugTools.stats().discoveredSelections, 0, '过期后发现选择归零');
  for (const entry of gateway.records.registers) {
    assert.throws(() => host.clients.scopeOf(entry.token), (error) => error?.code === 'host/unauthorized',
      `${entry.project}: 过期慢 forward 残留必须失效`);
  }
  const after = await hostMcp(host.base, validTokens[0], 'debug_session', { project: sampleReg.project, action: 'probes' });
  assert.equal(after.status, 401);
  await sleep(400);
});

test('ADV-003 item252: hold 注销 dispose 预算耗尽后推进时钟清扫归零', { timeout: 40_000 }, async (t) => {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base, { holdRevokesCount: 200 });
  const gatewayUrl = await gateway.listen();
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  const link = r4Link(host, gatewayUrl);
  for (let index = 0; index < 102; index += 1) {
    const project = `item252-hold-${String(index).padStart(3, '0')}`;
    const result = await link.callTool('debug_session', { project, action: 'probes' });
    assert.equal(result.ok, true, `${project}: ${JSON.stringify(result.error)}`);
  }
  await link.dispose();
  assert.equal(link.revocationStats().tracked, 0, 'dispose 已释放本地未确认记录');
  const residualClients = host.liveness.snapshot().clients.length;
  assert.ok(residualClients > 0, `hold 注销 + 3s 退出预算应留下未确认 Host 残留，实际 ${residualClients}`);
  assert.equal(host.debugTools.stats().discoveredSelections, residualClients);
  const firstValid = gateway.records.registers.find((entry) => {
    try { host.clients.scopeOf(entry.token); return true; } catch { return false; }
  });
  assert.ok(firstValid !== undefined, 'hold 残留令牌必须在 Host 真实有效');
  assert.equal((await hostMcp(host.base, firstValid.token, 'debug_session', { project: firstValid.project, action: 'probes' })).status, 200);

  host.clock.value += PROJECT_TOKEN_IDLE_TTL_MS + 1;
  const status = await hostRpc(host.base, host.rootToken, { action: 'host.status', params: {}, client: { kind: 'shell' } });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(host.liveness.snapshot().clients.length, 0, '过期后 liveness 占用归零');
  assert.equal(host.debugTools.stats().discoveredSelections, 0, '过期后发现选择归零');
  for (const entry of gateway.records.registers) {
    assert.throws(() => host.clients.scopeOf(entry.token), (error) => error?.code === 'host/unauthorized',
      `${entry.project}: 过期 hold 残留必须失效`);
  }
  assert.equal((await hostMcp(host.base, firstValid.token, 'debug_session', { project: firstValid.project, action: 'probes' })).status, 401);
});

test('ADV-003 item252: 活跃令牌持续使用刷新空闲租约不过期', { timeout: 20_000 }, async (t) => {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base);
  const gatewayUrl = await gateway.listen();
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  const link = r4Link(host, gatewayUrl);
  const project = 'item252-ttl-active';
  const first = await link.callTool('debug_session', { project, action: 'probes' });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(gateway.records.registers.length, 1);
  const token = gateway.records.registers[0].token;
  for (let index = 0; index < 4; index += 1) {
    host.clock.value += Math.floor(PROJECT_TOKEN_IDLE_TTL_MS / 2);
    const result = await link.callTool('debug_session', { project, action: 'probes' });
    assert.equal(result.ok, true, `第 ${index + 1} 次续期调用失败：${JSON.stringify(result.error)}`);
  }
  assert.equal(gateway.records.registers.length, 1, '活跃令牌不得被重新注册');
  assert.deepEqual(host.clients.scopeOf(token), { level: 'project', projectKey: project });
  assert.equal(host.liveness.snapshot().clients.length, 1);
  assert.equal(host.debugTools.stats().discoveredSelections, 1);
  await link.dispose();
  assert.equal(host.liveness.snapshot().clients.length, 0);
  assert.equal(host.debugTools.stats().discoveredSelections, 0);
});

test('ADV-003 item252: 空闲过期后 proxy 经 host/unauthorized 自动重读发现并重注册成功', { timeout: 30_000 }, async (t) => {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base);
  const gatewayUrl = await gateway.listen();
  const discoveryFile = path.join(host.home, 'item252-discovery.json');
  await writeFile(discoveryFile, JSON.stringify({
    v: 1,
    pid: process.pid,
    url: gatewayUrl,
    token: host.rootToken,
    startedAt: 1,
    protocol: PROTOCOL_VERSION,
    devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
  }), 'utf8');
  const hello = async () => ({
    v: 1,
    op: 'hello',
    ok: true,
    pid: process.pid,
    state: 'running',
    protocol: PROTOCOL_VERSION,
    devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
    startedAt: 1,
    discoveryFile,
  });
  const link = createHostLink({
    directory: host.home,
    pipe: '\\\\.\\pipe\\item252-ttl-reregister',
    lockFile: path.join(host.home, 'host.lock.json'),
    hello,
    argv: [],
    env: isolatedEnv(host.home),
    warn: () => {},
  });
  t.after(async () => {
    await link.dispose().catch(() => {});
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  const project = 'item252-ttl-reregister';
  const first = await link.callTool('debug_session', { project, action: 'probes' });
  assert.equal(first.ok, true, `首次调用失败：${JSON.stringify(first.error)}`);
  assert.equal(gateway.records.registers.length, 1);
  const firstToken = gateway.records.registers[0].token;
  assert.equal(host.liveness.snapshot().clients.length, 1);
  assert.equal(host.debugTools.stats().discoveredSelections, 1);

  host.clock.value += PROJECT_TOKEN_IDLE_TTL_MS + 1;
  const second = await link.callTool('debug_session', { project, action: 'probes' });
  assert.equal(second.ok, true, `空闲过期后自动重注册失败：${JSON.stringify(second.error)}`);
  assert.equal(gateway.records.registers.length, 2, '过期后应经 host/unauthorized 自动重注册一次');
  const secondToken = gateway.records.registers[1].token;
  assert.notEqual(secondToken, firstToken);
  assert.throws(() => host.clients.scopeOf(firstToken), (error) => error?.code === 'host/unauthorized');
  assert.deepEqual(host.clients.scopeOf(secondToken), { level: 'project', projectKey: project });
  assert.equal(host.liveness.snapshot().clients.length, 1, '只剩重注册后的新占用');
  assert.equal(host.debugTools.stats().discoveredSelections, 1, '只剩重注册后的发现选择');
  const stale = await hostMcp(host.base, firstToken, 'debug_session', { project, action: 'probes' });
  assert.equal(stale.status, 401);
  assert.equal(stale.body.error?.code, 'host/unauthorized');
  const fresh = await hostMcp(host.base, secondToken, 'debug_session', { project, action: 'probes' });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.payload?.ok, true);

  await retryUntil(() => gateway.records.registers.length === 2, '重注册记录落盘');
  await link.dispose();
  assert.equal(host.liveness.snapshot().clients.length, 0);
  assert.equal(host.debugTools.stats().discoveredSelections, 0);
});

test('ADV-003 item252: 同代理双项目 A 空闲过期仅刷新 A，保留 B 的活跃令牌、在途请求与发现选择', { timeout: 30_000 }, async (t) => {
  let holdBProbe = false;
  let signalBEntered = null;
  let releaseBProbe = null;
  const bProbeGate = new Promise((resolve) => { releaseBProbe = resolve; });
  const host = await createR4Host(t, {
    enumerateProbes: async () => {
      if (holdBProbe) {
        holdBProbe = false;
        signalBEntered?.();
        await bProbeGate;
      }
      return [{ ...R4_PROBE }];
    },
  });
  const gateway = createDropGateway(host.base);
  const gatewayUrl = await gateway.listen();
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  const { link } = await createDiscoveryFileLink(host, gatewayUrl, 'item252-dual');
  let bInFlight = null;
  let releasedBProbe = false;
  const releaseBProbesOnce = () => {
    if (!releasedBProbe) {
      releasedBProbe = true;
      releaseBProbe();
    }
  };
  try {
    const projectA = 'item252-dual-A';
    const projectB = 'item252-dual-B';
    const firstA = await link.callTool('debug_session', { project: projectA, action: 'probes' });
    assert.equal(firstA.ok, true, JSON.stringify(firstA.error));
    host.clock.value += PROJECT_TOKEN_IDLE_TTL_MS - 100;
    const firstB = await link.callTool('debug_session', { project: projectB, action: 'probes' });
    assert.equal(firstB.ok, true, JSON.stringify(firstB.error));
    assert.equal(gateway.records.registers.length, 2);
    const tokenA1 = gateway.records.registers[0].token;
    const tokenB1 = gateway.records.registers[1].token;
    assert.equal(gateway.records.registers[0].project, projectA);
    assert.equal(gateway.records.registers[1].project, projectB);

    // 距 A 最近使用已过 TTL，而 B 刚用过 101ms：B 的在途调用必须保持且不得被注销。
    host.clock.value += 101;
    let enteredB = null;
    const bEntered = new Promise((resolve) => { enteredB = resolve; });
    signalBEntered = enteredB;
    holdBProbe = true;
    bInFlight = link.callTool('debug_session', { project: projectB, action: 'probes' });
    await bEntered;

    const secondA = await link.callTool('debug_session', { project: projectA, action: 'probes' });
    assert.equal(secondA.ok, true, JSON.stringify(secondA.error));
    assert.equal(gateway.records.registers.length, 3, '只有 A 重注册一次');
    const tokenA2 = gateway.records.registers[2].token;
    assert.equal(gateway.records.registers[2].project, projectA);
    assert.notEqual(tokenA2, tokenA1);
    assert.throws(() => host.clients.scopeOf(tokenA1), (error) => error?.code === 'host/unauthorized');
    assert.deepEqual(host.clients.scopeOf(tokenA2), { level: 'project', projectKey: projectA });
    assert.deepEqual(host.clients.scopeOf(tokenB1), { level: 'project', projectKey: projectB }, 'B 令牌必须仍然有效');
    assert.equal(
      gateway.records.events.filter((event) => event.type === 'mcp-response' && event.token === tokenB1).length,
      1,
      'B 的在途调用仍在 Host 处理中（首次 B 调用已完成）',
    );
    await retryUntil(() => {
      const stats = link.revocationStats();
      return gateway.records.revokeAttempts.some((attempt) => attempt.token === tokenA1)
        && stats.queued === 0
        && stats.active === 0
        && stats.tracked === 2
        && stats.cached === 2;
    }, 'A 过期令牌注销结算且 B 保持缓存');
    assert.equal(gateway.records.revokeAttempts.some((attempt) => attempt.token === tokenB1), false, 'B 不得被误注销');
    assert.equal(gateway.records.revocations.some((entry) => entry.token === tokenB1), false, 'Host 不得收到 B 注销');
    assert.equal(host.liveness.snapshot().clients.length, 2, 'A 新令牌与 B 活跃令牌占用均在');
    assert.equal(host.debugTools.stats().discoveredSelections, 2, 'A 新选择与 B 活跃选择均在');

    releaseBProbesOnce();
    const bResult = await bInFlight;
    assert.equal(bResult.ok, true, JSON.stringify(bResult.error));
    assert.equal(gateway.records.registers.length, 3, 'B 在途调用结束后仍使用原缓存令牌，不重注册');
    assert.equal(
      gateway.records.events.filter((event) => event.type === 'mcp-response' && event.token === tokenB1).length,
      2,
      'B 在途调用已完成且仍使用原令牌',
    );
    const thirdB = await link.callTool('debug_session', { project: projectB, action: 'probes' });
    assert.equal(thirdB.ok, true, JSON.stringify(thirdB.error));
    assert.equal(gateway.records.registers.length, 3, 'B 缓存保持命中');
    assert.equal(
      gateway.records.events.filter((event) => event.type === 'mcp-response' && event.token === tokenB1).length,
      3,
      'B 后续调用也未触发重注册',
    );
  } finally {
    releaseBProbesOnce();
    if (bInFlight !== null) await bInFlight.catch(() => {});
    await link.dispose().catch(() => {});
  }
});

test('ADV-003 item252: 同代理双项目并发过期各自只刷新自己的令牌，不互相误伤', { timeout: 30_000 }, async (t) => {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base);
  const gatewayUrl = await gateway.listen();
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  const { link } = await createDiscoveryFileLink(host, gatewayUrl, 'item252-concurrent');
  try {
    const projectA = 'item252-concurrent-A';
    const projectB = 'item252-concurrent-B';
    assert.equal((await link.callTool('debug_session', { project: projectA, action: 'probes' })).ok, true);
    assert.equal((await link.callTool('debug_session', { project: projectB, action: 'probes' })).ok, true);
    const tokenA1 = gateway.records.registers[0].token;
    const tokenB1 = gateway.records.registers[1].token;

    host.clock.value += PROJECT_TOKEN_IDLE_TTL_MS + 1;
    const [resultA, resultB] = await Promise.all([
      link.callTool('debug_session', { project: projectA, action: 'probes' }),
      link.callTool('debug_session', { project: projectB, action: 'probes' }),
    ]);
    assert.equal(resultA.ok, true, JSON.stringify(resultA.error));
    assert.equal(resultB.ok, true, JSON.stringify(resultB.error));
    const regsA = gateway.records.registers.filter((entry) => entry.project === projectA);
    const regsB = gateway.records.registers.filter((entry) => entry.project === projectB);
    assert.equal(regsA.length, 2, 'A 并发过期只重注册一次');
    assert.equal(regsB.length, 2, 'B 并发过期只重注册一次');
    const tokenA2 = regsA.at(-1).token;
    const tokenB2 = regsB.at(-1).token;
    assert.notEqual(tokenA2, tokenA1);
    assert.notEqual(tokenB2, tokenB1);
    assert.throws(() => host.clients.scopeOf(tokenA1), (error) => error?.code === 'host/unauthorized');
    assert.throws(() => host.clients.scopeOf(tokenB1), (error) => error?.code === 'host/unauthorized');
    assert.deepEqual(host.clients.scopeOf(tokenA2), { level: 'project', projectKey: projectA });
    assert.deepEqual(host.clients.scopeOf(tokenB2), { level: 'project', projectKey: projectB });
    assert.equal(host.liveness.snapshot().clients.length, 2, '并发过期后只有两把新令牌占用');
    assert.equal(host.debugTools.stats().discoveredSelections, 2, '并发过期后只有两个新选择');
    await retryUntil(() => {
      const stats = link.revocationStats();
      return stats.queued === 0 && stats.active === 0 && stats.tracked === 2 && stats.cached === 2;
    }, '并发过期旧令牌注销结算、两把新令牌仍在缓存');
    assert.equal(gateway.records.revokeAttempts.some((attempt) => attempt.token === tokenA2), false, 'A 新令牌不得被注销');
    assert.equal(gateway.records.revokeAttempts.some((attempt) => attempt.token === tokenB2), false, 'B 新令牌不得被注销');
    assert.equal(gateway.records.revocations.some((entry) => entry.token === tokenA2 || entry.token === tokenB2), false);
  } finally {
    await link.dispose().catch(() => {});
  }
});

test('ADV-003 item252: 真正 Host 重启（root 轮换清空全部令牌）仍清空整个代理缓存并各自重注册', { timeout: 30_000 }, async (t) => {
  const host = await createR4Host(t);
  const gateway = createDropGateway(host.base);
  const gatewayUrl = await gateway.listen();
  t.after(async () => {
    await gateway.close().catch(() => {});
    await host.close().catch(() => {});
  });
  const { link, rewriteDiscovery } = await createDiscoveryFileLink(host, gatewayUrl, 'item252-restart');
  try {
    const projectA = 'item252-restart-A';
    const projectB = 'item252-restart-B';
    assert.equal((await link.callTool('debug_session', { project: projectA, action: 'probes' })).ok, true);
    assert.equal((await link.callTool('debug_session', { project: projectB, action: 'probes' })).ok, true);
    const tokenA1 = gateway.records.registers[0].token;
    const tokenB1 = gateway.records.registers[1].token;
    assert.equal(gateway.records.events.filter((event) => event.type === 'mcp-response' && event.token === tokenB1).length, 1);

    // Host 重启语义：root token 换新并清空所有项目令牌；发现文件同步新 root。
    const newRoot = host.clients.rotateRootToken();
    await rewriteDiscovery(newRoot);
    assert.equal(host.liveness.snapshot().clients.length, 0, 'Host 重启清空全部占用');
    assert.equal(host.debugTools.stats().discoveredSelections, 0, 'Host 重启清空全部发现选择');

    const resultA = await link.callTool('debug_session', { project: projectA, action: 'probes' });
    assert.equal(resultA.ok, true, JSON.stringify(resultA.error));
    assert.equal(gateway.records.registers.length, 3, '重启后 A 重注册一次');
    assert.equal(gateway.records.registers[2].project, projectA);
    const tokenA2 = gateway.records.registers[2].token;

    const resultB = await link.callTool('debug_session', { project: projectB, action: 'probes' });
    assert.equal(resultB.ok, true, JSON.stringify(resultB.error));
    assert.equal(gateway.records.registers.length, 4, '重启后 B 也必须重注册，不能拿旧缓存硬撞');
    assert.equal(gateway.records.registers[3].project, projectB);
    const tokenB2 = gateway.records.registers[3].token;
    assert.notEqual(tokenA2, tokenA1);
    assert.notEqual(tokenB2, tokenB1);
    assert.equal(
      gateway.records.events.filter((event) => event.type === 'mcp-response' && event.token === tokenB1).length,
      1,
      'B 的旧令牌不得在重启后再发一次 /mcp',
    );
    assert.equal(
      gateway.records.events.filter((event) => event.type === 'mcp-response' && event.token === tokenB2).length,
      1,
      'B 直接用重注册后的新令牌调用',
    );
    assert.throws(() => host.clients.scopeOf(tokenA1), (error) => error?.code === 'host/unauthorized');
    assert.throws(() => host.clients.scopeOf(tokenB1), (error) => error?.code === 'host/unauthorized');
    assert.deepEqual(host.clients.scopeOf(tokenA2), { level: 'project', projectKey: projectA });
    assert.deepEqual(host.clients.scopeOf(tokenB2), { level: 'project', projectKey: projectB });
    assert.equal(host.liveness.snapshot().clients.length, 2);
    assert.equal(host.debugTools.stats().discoveredSelections, 2);
    await retryUntil(() => {
      const stats = link.revocationStats();
      return stats.queued === 0 && stats.active === 0 && stats.tracked === 2 && stats.cached === 2;
    }, '重启后旧注册注销结算且新令牌仍在缓存');
    assert.equal(gateway.records.revokeAttempts.some((attempt) => attempt.token === tokenA2), false);
    assert.equal(gateway.records.revokeAttempts.some((attempt) => attempt.token === tokenB2), false);

    // 再次真实重启，两个项目并发撞上 401：先处理重启的调用不得被后处理者再次 forget 误伤。
    const newRoot2 = host.clients.rotateRootToken();
    await rewriteDiscovery(newRoot2);
    const [concurrentA, concurrentB] = await Promise.all([
      link.callTool('debug_session', { project: projectA, action: 'probes' }),
      link.callTool('debug_session', { project: projectB, action: 'probes' }),
    ]);
    assert.equal(concurrentA.ok, true, JSON.stringify(concurrentA.error));
    assert.equal(concurrentB.ok, true, JSON.stringify(concurrentB.error));
    assert.equal(gateway.records.registers.length, 6, '并发重启后两个项目各重注册一次');
    const tokenA3 = gateway.records.registers.filter((entry) => entry.project === projectA).at(-1).token;
    const tokenB3 = gateway.records.registers.filter((entry) => entry.project === projectB).at(-1).token;
    assert.notEqual(tokenA3, tokenA2);
    assert.notEqual(tokenB3, tokenB2);
    assert.throws(() => host.clients.scopeOf(tokenA2), (error) => error?.code === 'host/unauthorized');
    assert.throws(() => host.clients.scopeOf(tokenB2), (error) => error?.code === 'host/unauthorized');
    assert.deepEqual(host.clients.scopeOf(tokenA3), { level: 'project', projectKey: projectA });
    assert.deepEqual(host.clients.scopeOf(tokenB3), { level: 'project', projectKey: projectB });
    assert.equal(host.liveness.snapshot().clients.length, 2, '并发重启后只有两把新令牌占用');
    assert.equal(host.debugTools.stats().discoveredSelections, 2, '并发重启后只有两个新选择');
    await retryUntil(() => {
      const stats = link.revocationStats();
      return stats.queued === 0 && stats.active === 0 && stats.tracked === 2 && stats.cached === 2;
    }, '并发重启后旧注册注销结算且两把新令牌仍在缓存');
    assert.equal(
      gateway.records.revokeAttempts.some((attempt) => attempt.token === tokenA3 || attempt.token === tokenB3),
      false,
      '并发重启不得把另一笔刚注册的新令牌注销',
    );
  } finally {
    await link.dispose().catch(() => {});
  }
});
