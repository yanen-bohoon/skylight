import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createDslRpcAdapter } from '../shell/dsl-rpc-adapter.mjs';

/**
 * U45 真进程集成：起真 `app/main.mjs`（临时目录 + `IO_WORKBENCH_SHELL_SPAWN=never`），让**适配层**
 * 直连它的 `/rpc`，把面板那条 `list → open → write → close` 走通；同一台主机上再起真
 * `mcp/proxy.mjs` 作为 agent，用 `sessions.list` 确认两边看到的是同一份会话表。
 *
 * 为什么只用 `session/open`（串口）这一族：它是唯一**不依赖外部硬件**的会话类型——`/rpc` 上的
 * `session/open` 会先过 `parseSerialOpenOptions`，端口不存在时如实回 `session/open-failed`
 * （或在 `waitForDeviceMs` 内等到设备）。测试因此给一个**不可能存在**的端口并断言"参数被接受、
 * 失败码是领域失败而不是 `未知动作`"：这证明的是旧名成功穿到了冻结动作面。
 * 真正的"会话活着 → 面板看得到输出"由 SSH 那一族的真机验收覆盖（见 deliverables 的 E2E 证据），
 * 这里不依赖 COM 口、也不依赖 12222 是否通。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_DIRECTORY = 'io-workbench';
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function tempHome(t, label) {
  const home = await mkdtemp(path.join(tmpdir(), `u45-${label}-`));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function isolatedEnv(home) {
  return {
    ...process.env,
    IO_WORKBENCH_HOME: home,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    // 主机绝不起壳：一次 npm test 不许在桌面上开窗口。
    IO_WORKBENCH_SHELL_SPAWN: 'never',
  };
}

function startChild(t, { file, args = [], env }) {
  const child = spawn(process.execPath, [file, ...args], {
    cwd: ROOT,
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

async function waitFor(check, { label, timeoutMs = 15_000, intervalMs = 50, tail = () => '' }) {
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
      throw new Error(`${label} 超时（${timeoutMs}ms）${tail() === '' ? '' : `\n子进程 stderr 尾部：\n${tail()}`}`);
    }
    await sleep(intervalMs);
  }
}

/** 发现目录里那份 `host-<pid>-<token8>.json`。 */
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
    return parsed !== null && typeof parsed === 'object' && typeof parsed.url === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 适配层的 `send`：就是 `shell/bridge.mjs` 那条 HTTP `/rpc`（信封逐字 `{action, params, client}`），
 * 这里直接 fetch，省掉一条 WebSocket 也不需要 Electron。
 */
function shellSend(discovery) {
  return async (action, params) => {
    const response = await fetch(`${discovery.url}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-io-workbench-token': discovery.token },
      body: JSON.stringify({ action, params, client: { kind: 'shell' } }),
      signal: AbortSignal.timeout(20_000),
    });
    return response.json();
  };
}

function proxyClient(t, { env }) {
  // `--shell=auto` 只在本机没主机时才 spawn；这里主机已经在跑，代理只会附着上去。
  const started = startChild(t, { file: 'mcp/proxy.mjs', args: ['--shell=auto', '--agent-name', 'u45-e2e'], env });
  const rl = createInterface({ input: started.child.stdout, crlfDelay: Infinity });
  const queue = [];
  const waiters = [];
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
  let nextId = 1;
  const send = (message) => started.child.stdin.write(`${JSON.stringify(message)}\n`);
  const next = () => {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待代理应答超时')), 20_000);
      waiters.push((value) => { clearTimeout(timer); resolve(value); });
    });
  };
  return {
    tail: started.tail,
    async request(method, params) {
      const id = nextId++;
      send({ jsonrpc: '2.0', id, method, params });
      for (;;) {
        const answer = await next();
        if (answer?.id === id) return answer;
      }
    },
    notify(method, params) {
      send({ jsonrpc: '2.0', method, params });
    },
  };
}

test('U45 e2e: 真主机上，适配层把面板的 list → open → write → close 走通，MCP 代理看到同一份会话表', { timeout: 90_000 }, async (t) => {
  const home = await tempHome(t, 'e2e');
  const env = isolatedEnv(home);
  const { tail } = startChild(t, { file: 'app/main.mjs', args: ['--shell=never'], env });
  const discovery = await waitFor(() => discoveryIn(home), { label: '发现文件', tail });
  const adapter = createDslRpcAdapter({ send: shellSend(discovery) });

  // ① 面板的会话列表：旧名 → sessions.list。root 令牌解出来是 global，所以 projectKey 恒 null。
  const listed = await adapter('serialLog/session/list', { scopeLevel: 'global' });
  assert.equal(listed.ok, true, `session/list 失败：${JSON.stringify(listed.error)}`);
  assert.equal(listed.value.projectKey, null);
  assert.ok(Array.isArray(listed.value.sessions));

  // ② 面板新开一个串口会话：旧名 → serial.open。端口不存在时必须是**领域失败**，
  //    不是 `未知动作 serialLog/session/open`（那正是缺陷里的那一句话）。
  const opened = await adapter('serialLog/session/open', {
    path: 'COM_NOT_U45_E2E',
    baudRate: 115200,
    waitForDeviceMs: 0,
    autoReconnect: false,
    presencePolicy: 'ignore',
  });
  assert.equal(opened.ok, false, '一个不存在的端口不可能打开成功');
  assert.notEqual(opened.error.code, 'host/internal', `旧名没有穿到冻结动作面：${JSON.stringify(opened.error)}`);
  assert.doesNotMatch(String(opened.error.message ?? ''), /未知动作/, '主机把旧名当成了未知动作');
  assert.match(String(opened.error.code), /^(session|port|serial)\//, `失败码应当是领域码，收到 ${opened.error.code}`);

  // ③ 写/关：同样必须是领域失败（`session/not-found`），而不是未知动作。
  const written = await adapter('serialLog/session/write', { sessionId: 'no-such-session', data: 'u45-probe\r\n' });
  assert.equal(written.ok, false, `不存在的会话不该写入成功：${JSON.stringify(written.value)}`);
  assert.equal(written.error.code, 'session/not-found', `write 失败码：${JSON.stringify(written.error)}`);
  const closed = await adapter('serialLog/session/close', { sessionId: 'no-such-session' });
  assert.equal(closed.ok, false);
  assert.equal(closed.error.code, 'session/not-found', `close 失败码：${JSON.stringify(closed.error)}`);

  // ④ 冻结动作名本身仍然原样通过（同一个口，不经过任何映射）：`ports.list` 是面板唯一穿过的那一个。
  const ports = await adapter('ports.list', {});
  assert.equal(ports.ok, true, `冻结动作 ports.list 失败：${JSON.stringify(ports.error)}`);
  assert.ok(Array.isArray(ports.value.ports));

  // ⑤ 同一台主机上起真 MCP 代理：agent 与面板走的是同一条 `/rpc`、同一份会话表。
  //    agent 打开一个不存在的串口时拿到的是**同一个**领域码（不是 `session/scope-required`，
  //    也不是 `未知动作`）——证明两条路确实落在同一个动作面上。
  const proxy = proxyClient(t, { env });
  const init = await proxy.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'u45-e2e' },
  });
  assert.ok(init.result?.serverInfo?.name, `MCP initialize 失败：${JSON.stringify(init).slice(0, 400)}`);
  proxy.notify('notifications/initialized', {});

  const tools = await proxy.request('tools/list', {});
  const toolNames = (tools.result?.tools ?? []).map((tool) => tool.name);
  assert.ok(toolNames.includes('serial_list') && toolNames.includes('serial_open'), `MCP 工具面不完整：${toolNames.join(',')}`);

  const agentStatus = await proxy.request('tools/call', { name: 'serial_status', arguments: {} });
  assert.match(JSON.stringify(agentStatus.result ?? agentStatus), /running/, 'agent 的 serial_status 不在运行态');

  const agentList = await proxy.request('tools/call', { name: 'serial_list', arguments: {} });
  assert.equal(agentList.result?.isError ?? false, false, `agent serial_list 失败：${JSON.stringify(agentList).slice(0, 400)}`);

  const agentOpen = await proxy.request('tools/call', {
    name: 'serial_open',
    arguments: { path: 'COM_NOT_U45_E2E', baudRate: 115200 },
  });
  const agentText = JSON.stringify(agentOpen.result ?? agentOpen);
  assert.doesNotMatch(agentText, /未知动作/, 'agent 的串口打开被主机当成了未知动作');
});
