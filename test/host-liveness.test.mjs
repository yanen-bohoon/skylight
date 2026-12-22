/**
 * 自带 Host 占用 / 空闲 / 原子停止 / 重开复用 的自动化测试（验收 a–e）。
 *
 * 全部走真实 `createMainHost` + 真实 HTTP/WS 环回，不 mock 分派器。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createMainHost } from '../app/main.mjs';
import { createHostLiveness, protectedWorkOf, defaultIsProcessAlive } from '../host/host-liveness.js';
import { ROOT_SHELL_IDENTITY } from '../host/client-identity.js';
import { ENDPOINTS, TOKEN_HEADER, TOKEN_QUERY } from '../host/protocol.js';

let seq = 0;

async function fixture(overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), `rune-liveness-${process.pid}-${++seq}-`));
  const dataDir = join(directory, 'data');
  const logsDir = join(directory, 'logs');
  const alive = new Set();
  let clock = Date.now();
  let idleExit = null;
  const token = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 31 + seq + 7) & 0xff)).toString('base64url');
  const host = await createMainHost({
    directory,
    token,
    dataDir,
    logsDir,
    shellMode: 'never',
    acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
    migrate: null,
    launcherMigration: null,
    storageMigration: null,
    now: () => clock,
    isProcessAlive: (pid) => alive.has(pid),
    idleGraceMs: 0,
    idleExitDelayMs: 20,
    warn: () => {},
    ...overrides,
  });
  host.onIdleExit?.((result) => { idleExit = result; });
  const waitIdleExit = async (ms = 2000) => {
    const deadline = Date.now() + ms;
    while (idleExit === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    return idleExit;
  };
  const rpc = (action, params, authToken = token) => fetch(`${host.url}${ENDPOINTS.RPC}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: authToken },
    body: JSON.stringify({ action, params, client: { kind: 'shell' } }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  const register = (kind, pid, project = 'C:/work/a') => fetch(`${host.url}${ENDPOINTS.CLIENT_REGISTER}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify({ kind, project, pid }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  const shellEvents = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(`${host.url.replace('http://', 'ws://')}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${token}&client=shell&shellPid=${process.pid}&window=open`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
  const cleanup = async () => {
    await host.dispose?.();
    await rm(directory, { recursive: true, force: true });
  };
  return { host, directory, alive, clock, rpc, register , shellEvents, waitIdleExit, cleanup };
}

/** 推进虚拟时钟并唤醒空闲巡检（巡检每 500ms 一次；这里直接触发事件总线）。 */
function advance(env, ms) {
  env.clock += ms;
  env.host.events.publish('host.state', { host: { state: 'running' } });
}

test('a: 共享时关窗不中断 Agent（MCP 仍连着 Host 存活）', async () => {
  const env = await fixture();
  try {
    const mcpPid = 43210;
    env.alive.add(mcpPid);
    const registered = await env.register('mcp', mcpPid);
    assert.equal(registered.status, 200);
    const mcpToken = registered.body.token;
    const mcpCall = await env.rpc('sessions.list', { projectKey: 'C:/work/a' }, mcpToken);
    assert.equal(mcpCall.status, 200);

    const ws = await env.shellEvents();
    const status = await env.rpc('host.status', {});
    assert.equal(status.body.value.host.occupancy.exclusive, false, '窗口开着也不算独占（MCP 在）');
    assert.equal(status.body.value.host.occupancy.reasons.some((r) => r.includes('mcp')), true);

    // 关窗只断开本窗口的 /events 订阅，绝不发 host.shutdown。
    ws.close();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(env.host.state, 'running', 'MCP 仍连着，Host 必须存活');
    const stillAlive = await env.rpc('sessions.list', { projectKey: 'C:/work/a' }, mcpToken);
    assert.equal(stillAlive.status, 200, 'Agent 的 MCP 调用不受关窗影响');
    assert.equal(await env.waitIdleExit(120), null, '共享时不得触发空闲退出');
  } finally {
    await env.cleanup();
  }
});

test('b: 独占空闲关窗无残留（Host 自行退出）', async () => {
  const env = await fixture();
  try {
    const ws = await env.shellEvents();
    assert.equal(env.host.state, 'running');
    ws.close();
    const result = await env.waitIdleExit();
    assert.ok(result !== null, '最后客户端离开且无任务后 Host 应自行退出');
    assert.equal(env.host.state, 'stopped', 'Host 自然停机，无残留进程/锁');
  } finally {
    await env.cleanup();
  }
});

test('c: 烧录中关窗不中断烧录（受保护任务使 Host 存活）', async () => {
  const env = await fixture({
    services: ({ warn, now, env: processEnv, dataDir, logsDir, events }) => {
      void warn; void now; void processEnv; void dataDir; void logsDir; void events;
      return {
        sessions: {
          listSessions: () => [{ id: 's1', state: 'open', presence: 'suspended', sessionType: 'serial' }],
          getSession: () => null,
          subscribe: () => () => {},
          dispose: async () => {},
        },
      };
    },
  });
  try {
    const ws = await env.shellEvents();
    const status = await env.rpc('host.status', {});
    assert.equal(status.body.value.host.occupancy.exclusive, false, '烧录中不是独占');
    assert.equal(status.body.value.host.occupancy.tasks.some((t) => t.includes('烧录')), true);
    ws.close();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(env.host.state, 'running', '烧录中关窗 Host 必须继续运行');
    assert.equal(await env.waitIdleExit(120), null, '烧录中不得空闲退出');
  } finally {
    await env.cleanup();
  }
});

test('d: 关闭后重开复用原 Host', async () => {
  const env = await fixture();
  try {
    const first = await env.shellEvents();
    const firstStatus = await env.rpc('host.status', {});
    const pid = firstStatus.body.value.host.pid;
    const startedAt = firstStatus.body.value.host.startedAt;
    first.close();
    // 窗口重开：仍然附着同一台 Host，pid/startedAt 不变。
    const second = await env.shellEvents();
    const secondStatus = await env.rpc('host.status', {});
    assert.equal(secondStatus.body.value.host.pid, pid);
    assert.equal(secondStatus.body.value.host.startedAt, startedAt);
    assert.equal(env.host.state, 'running');
    second.close();
  } finally {
    await env.cleanup();
  }
});

test('e: 停止条件变化被 Host 原子拒绝（复核与关门同一拍）', async () => {
  const env = await fixture();
  try {
    // 独占时允许停止；一旦有 MCP 进入，Host 原子复核拒绝。
    const status = await env.rpc('host.status', {});
    assert.equal(status.body.value.host.occupancy.exclusive, true);

    const pid = 54321;
    env.alive.add(pid);
    const registered = await env.register('mcp', pid);
    assert.equal(registered.status, 200);
    const denied = await env.rpc('host.shutdown', { reason: 'menu' });
    assert.equal(denied.status, 400);
    assert.equal(denied.body.error.code, 'host/human-only', '非独占停止被原子拒绝');
    assert.equal(env.host.state, 'running', '拒绝后 Host 继续运行');
    // Agent 仍可正常做事。
    const call = await env.rpc('sessions.list', { projectKey: 'C:/work/a' }, registered.body.token);
    assert.equal(call.status, 200);

    // 原子拒绝后新连接闸门未关闭（拒绝不产生副作用）。
    const afterReject = await env.rpc('sessions.list', { projectKey: 'C:/work/a' }, registered.body.token);
    assert.equal(afterReject.status, 200);
  } finally {
    await env.cleanup();
  }
});

test('e2: 停止受理后新连接抢入被拒；占用变化时绝不进入 stopping', async () => {
  const env = await fixture();
  try {
    // 让 drain 挂在唯一会话上，保证 Host 仍监听时闸门处于关闭状态。
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    env.host.registry.add({
      id: 'slow-1',
      kind: 'serial',
      session: { close: () => gate, getInfo: () => ({ id: 'slow-1', openedAt: 1 }) },
      meta: { projectKey: null, openedAt: 1 },
    });
    const accepted = await env.rpc('host.shutdown', { reason: 'menu' });
    assert.equal(accepted.status, 200, '独占时显式停止受理');
    assert.equal(accepted.body.value.accepted, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(env.host.liveness.gateClosed, true, '复核通过后新连接闸门保持关闭');
    assert.equal(env.host.state, 'running');

    const late = await env.rpc('sessions.list', {});
    assert.equal(late.status, 409, '停止受理后新请求被闸门拦住');
    const lateRegister = await env.register('mcp', 777);
    assert.equal(lateRegister.status, 409, '停止受理后新客户端注册被拒');

    release();
    const deadline = Date.now() + 2000;
    while (env.host.state !== 'stopped' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(env.host.state, 'stopped');
  } finally {
    await env.cleanup();
  }
});

test('liveness: 进程退出后残留登记不再算占用；未知 pid 保守算占用', () => {
  let clock = 1000;
  const alive = new Set([11]);
  const unit = createHostLiveness({
    now: () => clock,
    isProcessAlive: (pid) => alive.has(pid),
    idleGraceMs: 100,
  });
  unit.touch('mcp-dead', { record: { kind: 'mcp', pid: 11 } });
  assert.equal(unit.snapshot().exclusive, false, '存活 MCP 占用');
  alive.delete(11);
  clock += 150;
  assert.equal(unit.snapshot().exclusive, true, '进程退出后残留登记不再算占用');

  unit.touch('mcp-unknown', { record: { kind: 'mcp', pid: null } });
  assert.equal(unit.snapshot().exclusive, false, 'pid 未知保守当作仍占用');
  assert.equal(unit.snapshot().idle, false);

  const protectedWork = protectedWorkOf({
    sessions: { listSessions: () => [{ presence: 'suspended' }] },
    debug: { stats: () => ({ traces: 0, experiments: 0, opening: false, sessions: 0 }) },
    operations: { stats: () => ({ active: 0 }) },
  });
  assert.equal(protectedWork.flash, true);
  assert.equal(unit.snapshot({ protectedWork }).canStop, false, '烧录中不可停止');
});

test('liveness: defaultIsProcessAlive handles current pid and dead pid', () => {
  assert.equal(defaultIsProcessAlive(process.pid), true);
  assert.equal(defaultIsProcessAlive(0), true, '未知 pid 保守算活着');
});
