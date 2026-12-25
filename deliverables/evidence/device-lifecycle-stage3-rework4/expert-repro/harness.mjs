/**
 * 第三阶段复审 / 阻断项复现公共夹具。
 *
 * 只读使用 vendace worktree（fdf774a）的生产入口 createHostServices + /mcp + /rpc，
 * 用 fake transport / in-memory catalog / fake cp.spawn / 虚拟时钟；不接真机、不安装、不改产品。
 *
 * 仓库根目录解析顺序：
 *   1) 命令行第一个参数（node repro/b1-wake-boot.mjs <repo>）
 *   2) 环境变量 STAGE3_REPO
 *   3) Windows 默认路径 C:\Users\Administrator\orca\workspaces\dsh-io-workbench\vendace
 */
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

export const DEFAULT_REPO = 'C:\\Users\\Administrator\\orca\\workspaces\\dsh-io-workbench\\vendace';
export const ROOT_TOKEN = Buffer.alloc(32, 11).toString('base64url');

export function resolveRepoRoot() {
  const arg = process.argv[2];
  const fromArg = typeof arg === 'string' && arg.trim() !== '' && !arg.startsWith('--') ? arg : null;
  return path.resolve(fromArg ?? process.env.STAGE3_REPO ?? DEFAULT_REPO);
}

async function importFromRepo(relativePath) {
  const repo = resolveRepoRoot();
  const target = path.join(repo, relativePath);
  return await import(pathToFileURL(target).href);
}

export async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await wait(10);
  }
}

export class FakeTransport {
  constructor({ onSetSignals = null, onOpen = null } = {}) {
    this.opened = false;
    this.closed = false;
    this.sent = [];
    this.signals = [];
    this.dataListener = null;
    this.closeListener = null;
    this.onSetSignals = onSetSignals;
    this.onOpen = onOpen;
  }
  async open() {
    this.opened = true;
    await this.onOpen?.(this);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeListener?.();
  }
  onClose(listener) {
    this.closeListener = listener;
    return () => { if (this.closeListener === listener) this.closeListener = null; };
  }
  onError() { return () => {}; }
  onData(listener) {
    this.dataListener = listener;
    return () => { if (this.dataListener === listener) this.dataListener = null; };
  }
  async write(data) { this.sent.push(String(data)); }
  async setSignals(signal) {
    this.signals.push(signal);
    await this.onSetSignals?.(this, signal);
  }
  emitData(text) { this.dataListener?.(text); }
  emitClose() {
    this.closed = true;
    const listener = this.closeListener;
    this.closeListener = null;
    listener?.();
  }
}

export async function createStack({
  initialPorts = [],
  clock = { value: 1_800_000_000_000 },
  onSetSignals = null,
  onOpen = null,
  timelineOptions = undefined,
} = {}) {
  const [
    { createHostServices },
    { ClientRegistry },
    { createActionDispatcher },
    { createHostServer },
    { resolveScope },
    protocol,
  ] = await Promise.all([
    importFromRepo('app/services.mjs'),
    importFromRepo('host/client-registry.js'),
    importFromRepo('host/actions.js'),
    importFromRepo('host/host-server.js'),
    importFromRepo('host/project-scope.js'),
    importFromRepo('host/protocol.js'),
  ]);
  const dir = await mkdtemp(path.join(tmpdir(), 'stage3-review-'));
  const catalog = {
    ports: initialPorts.map((port) => ({ ...port })),
    scans: 0,
    async list() { this.scans += 1; return this.ports; },
  };
  const transports = [];
  const stack = {
    dir,
    catalog,
    clock,
    transports,
    scopeFor: (projectKey) => resolveScope({ level: 'project', projectKey }),
    latestTransport: () => {
      const open = transports.filter((entry) => entry.opened && !entry.closed);
      return open[open.length - 1] ?? null;
    },
  };
  const root = createHostServices({
    env: {},
    dataDir: path.join(dir, 'data'),
    logsDir: path.join(dir, 'logs'),
    warn: () => {},
    catalog,
    transportFactory: () => {
      const transport = new FakeTransport({ onSetSignals, onOpen });
      transports.push(transport);
      return transport;
    },
    now: () => clock.value,
    timelineOptions,
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root, now: () => clock.value });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokens = new Map();
  const originalSpawn = cp.spawn;
  let spawnPatched = false;

  stack.root = root;
  stack.host = host;
  stack.baseUrl = baseUrl;
  stack.tokenFor = (projectKey) => {
    if (!tokens.has(projectKey)) {
      const granted = clients.register({ kind: 'mcp', projectKey });
      tokens.set(projectKey, granted.token);
    }
    return tokens.get(projectKey);
  };
  stack.callMcp = async (projectKey, name, params = {}) => {
    const token = stack.tokenFor(projectKey);
    const response = await fetch(`${baseUrl}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { project: projectKey, ...params } },
      }),
    });
    const body = await response.json();
    return {
      isError: body.result?.isError === true ? true : undefined,
      payload: JSON.parse(body.result.content[0].text),
    };
  };
  stack.callRpc = async (action, params = {}, token = ROOT_TOKEN) => {
    const response = await fetch(`${baseUrl}${protocol.ENDPOINTS.RPC}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [protocol.TOKEN_HEADER]: token },
      body: JSON.stringify({ action, params, client: { kind: 'shell', pid: 42 } }),
    });
    return response.json();
  };
  stack.session = (id, projectKey) => root.sessions.getSession(id, { scope: stack.scopeFor(projectKey) });
  stack.openSession = async ({ projectKey, portPath = 'COM7', stableId = 'A', baudRate = 115200 } = {}) => {
    const opened = await stack.callMcp(projectKey, 'serial_open', { port: portPath, stableId, baudRate });
    if (opened.payload?.ok !== true) throw new Error(`serial_open failed: ${JSON.stringify(opened)}`);
    const id = opened.payload.session.id;
    const session = stack.session(id, projectKey);
    await waitUntil(() => session.getState() === 'connected', 5000, `session ${stableId} connected`);
    return { id, session };
  };
  stack.installSpawnMock = () => {
    if (spawnPatched) return;
    spawnPatched = true;
    stack.spawnCalls = [];
    cp.spawn = (_command, args = []) => {
      const list = [...args];
      stack.spawnCalls.push(list);
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill() { queueMicrotask(() => child.emit('close', null)); },
      });
      queueMicrotask(() => {
        if (list.includes('chip_id')) child.stdout.emit('data', 'Chip is ESP32-S3\n');
        if (list.includes('write_flash')) child.stdout.emit('data', 'Wrote\nHash of data verified.\n');
        child.emit('close', 0);
      });
      return child;
    };
    syncBuiltinESMExports();
  };
  stack.stop = async () => {
    if (stack.stopped) return;
    stack.stopped = true;
    if (spawnPatched) {
      cp.spawn = originalSpawn;
      syncBuiltinESMExports();
    }
    await host.close();
    await root.dispose();
    await rm(dir, { recursive: true, force: true });
  };
  return stack;
}
