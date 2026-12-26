/**
 * 自带 Host 占用 / 空闲 / 原子停止 / 重开复用 的自动化测试（验收 a–e）。
 *
 * 全部走真实 `createMainHost` + 真实 HTTP/WS 环回，不 mock 分派器。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { cleanupOwnHostFilesSync, createMainHost, installProcessSignalCleanup } from '../app/main.mjs';
import { createHostLiveness, defaultIsProcessAlive, IDLE_KEEP_ALIVE_MS, protectedWorkOf } from '../host/host-liveness.js';
import { ROOT_SHELL_IDENTITY } from '../host/client-identity.js';
import { CHANNEL_ROLE } from '../host/session-registry.js';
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
    idleKeepAliveMs: 0,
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
  return {
    host, directory, alive, rpc, register, shellEvents, waitIdleExit, cleanup,
    get clock() { return clock; },
    set clock(value) { clock = value; },
  };
}

/** 推进虚拟时钟并唤醒空闲巡检（巡检每 500ms 一次；这里直接触发事件总线）。 */
function advance(env, ms) {
  env.clock += ms;
  env.host.events.publish('host.state', { host: { state: 'running' } });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 直接发起一次 WS upgrade，返回握手状态码（101 表示连接成功）。 */
function wsUpgradeStatus(url) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url);
    const finish = (status) => {
      if (settled) return;
      settled = true;
      try { ws.terminate?.(); } catch { /* 已关闭 */ }
      resolve(status);
    };
    ws.once('open', () => finish(101));
    ws.once('unexpected-response', (_request, response) => {
      response.resume?.();
      finish(response.statusCode);
    });
    ws.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

async function waitFor(predicate, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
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
      devSessionId: 'slow-1',
      role: CHANNEL_ROLE.SERIAL,
      projectKey: 'project-a',
      session: { close: () => gate, getInfo: () => ({ id: 'slow-1', openedAt: 1 }) },
      meta: { projectKey: 'project-a', openedAt: 1 },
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
    idleKeepAliveMs: 100,
  });
  unit.touch('mcp-dead', { record: { kind: 'mcp', pid: 11 } });
  assert.equal(unit.snapshot().exclusive, false, '存活 MCP 占用');
  alive.delete(11);
  clock += 150;
  assert.equal(unit.snapshot().exclusive, true, '进程退出后残留登记不再算占用');
  assert.equal(unit.snapshot().idle, false, '进入无占用的第一拍才开始保活计时');
  clock += 99;
  assert.equal(unit.snapshot().idle, false, '保活期未满不得空闲退出');
  clock += 1;
  assert.equal(unit.snapshot().idle, true, '保活期满才可空闲退出');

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

test('liveness: 慢启动超过保活期后进入 running 从可服务起重新起算保活', () => {
  let clock = 1000;
  const unit = createHostLiveness({
    now: () => clock,
    isProcessAlive: () => true,
    idleKeepAliveMs: IDLE_KEEP_ALIVE_MS,
  });
  // 构造后 Host 慢启动（迁移/初始化）超过 45s 才进入 running。
  clock += 60_000;
  unit.markRunning();
  assert.equal(unit.snapshot().idle, false, '进入 running 的首拍不得立即空闲退出');
  clock += IDLE_KEEP_ALIVE_MS - 1;
  assert.equal(unit.snapshot().idle, false, '从可服务起保活窗口未满');
  clock += 1;
  assert.equal(unit.snapshot().idle, true, '从可服务起满 45s 才可空闲退出');
});

test('liveness: defaultIsProcessAlive handles current pid and dead pid', () => {
  assert.equal(defaultIsProcessAlive(process.pid), true);
  assert.equal(defaultIsProcessAlive(0), true, '未知 pid 保守算活着');
});

test('AUD-0453: 进行中的有界操作进入受保护任务；状态/停止控制本身不计入', async () => {
  let releaseList = null;
  const gate = new Promise((resolve) => { releaseList = resolve; });
  let entered = null;
  const enteredList = new Promise((resolve) => { entered = resolve; });
  const env = await fixture({
    services: () => ({
      sessions: {
        listSessions: () => [],
        getSession: () => null,
        subscribe: () => () => {},
        dispose: async () => {},
      },
      catalog: {
        list: async () => {
          entered();
          await gate;
          return [];
        },
      },
    }),
  });
  try {
    const baseline = await env.rpc('host.status', {});
    assert.equal(baseline.body.value.host.occupancy.exclusive, true, 'host.status 自身不算进行中的操作');
    assert.deepEqual(baseline.body.value.host.occupancy.tasks, []);

    const pending = env.rpc('shell.ports', {});
    await enteredList;
    const status = await env.rpc('host.status', {});
    const occupancy = status.body.value.host.occupancy;
    assert.equal(occupancy.exclusive, false, '有在飞操作时不是独占');
    assert.equal(occupancy.tasks.includes('有 1 个进行中的操作'), true, '操作数只算真正的业务操作');
    assert.equal(occupancy.reasons.some((reason) => reason.includes('进行中的操作')), true);

    const denied = await env.rpc('host.shutdown', { reason: 'menu' });
    assert.equal(denied.status, 400);
    assert.equal(denied.body.error.code, 'host/human-only', '进行中的操作使显式停止被原子拒绝');
    assert.match(denied.body.error.message, /进行中的操作/);
    assert.equal(env.host.state, 'running');
    await sleep(650);
    assert.equal(env.host.state, 'running', '进行中的操作阻止空闲退出（跨过巡检与去抖）');

    releaseList([]);
    const finished = await pending;
    assert.equal(finished.status, 200);
    const after = await env.rpc('host.status', {});
    assert.equal(after.body.value.host.occupancy.exclusive, true, '操作收尾后恢复独占');
    assert.deepEqual(after.body.value.host.occupancy.tasks, []);
  } finally {
    releaseList([]);
    await env.cleanup();
  }
});

test('AUD-0455: 非法/未知令牌的 /rpc 不产生幻影占用，Host 仍能空闲退出', async () => {
  const env = await fixture();
  try {
    const ws = await env.shellEvents();
    const badTokens = ['bad-token', 'A'.repeat(43)];
    for (const bad of badTokens) {
      const denied = await env.rpc('host.status', {}, bad);
      assert.equal(denied.status, 401, `非法令牌 ${bad.slice(0, 8)}… 必须 401`);
    }
    assert.equal(env.host.liveness.snapshot().clients.length, 0, '未授权调用不得留下占用');
    const status = await env.rpc('host.status', {});
    assert.equal(status.body.value.host.occupancy.exclusive, true, '非法令牌不影响独占判定');
    assert.deepEqual(status.body.value.host.occupancy.tasks, []);

    ws.close();
    const result = await env.waitIdleExit();
    assert.ok(result !== null, '没有幻影占用后最后客户端离开即可空闲退出');
    assert.equal(env.host.state, 'stopped');
  } finally {
    await env.cleanup();
  }
});

test('AUD-0458: 空闲退出受理时同样关上闸门，drain 期间新连接收到 409', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const env = await fixture();
  try {
    env.host.registry.add({
      devSessionId: 'idle-slow-1',
      role: CHANNEL_ROLE.SERIAL,
      projectKey: 'project-a',
      session: { close: () => gate, getInfo: () => ({ id: 'idle-slow-1', openedAt: 1 }) },
      meta: { projectKey: 'project-a', openedAt: 1 },
    });
    const ws = await env.shellEvents();
    ws.close();
    await waitFor(
      () => env.host.liveness.gateClosed === true && env.host.shutdown.stopping === true,
      'idle shutdown accepted',
    );
    assert.equal(env.host.state, 'running', '慢会话尚未关完，Host 仍在 drain');
    const lateRpc = await env.rpc('sessions.list', {});
    assert.equal(lateRpc.status, 409, '空闲退出受理后新 /rpc 返回 409');
    const lateRegister = await env.register('mcp', 777);
    assert.equal(lateRegister.status, 409, '空闲退出受理后新注册返回 409');
    const lateMcp = await fetch(`${env.host.url}${ENDPOINTS.MCP}?${TOKEN_QUERY}=${env.host.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(lateMcp.status, 409, '空闲退出受理后新 /mcp 返回 409');
    const lateEvents = await wsUpgradeStatus(
      `${env.host.url.replace('http://', 'ws://')}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${env.host.token}&client=shell`,
    );
    assert.equal(lateEvents, 409, '空闲退出受理后新 /events 返回 409');
    assert.equal(env.host.state, 'running');
  } finally {
    release();
    await env.cleanup();
  }
});

test('AUD-0456: 停止受理后项目级令牌的 /events 同样被闸门拒绝 409', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const env = await fixture();
  try {
    env.host.registry.add({
      devSessionId: 'project-events-slow-1',
      role: CHANNEL_ROLE.SERIAL,
      projectKey: 'project-a',
      session: { close: () => gate, getInfo: () => ({ id: 'project-events-slow-1', openedAt: 1 }) },
      meta: { projectKey: 'project-a', openedAt: 1 },
    });
    // pid 不在 alive 集合里：登记记录存在但进程已退出，不算占用，仍可用其令牌打 /events。
    const registered = await env.register('mcp', 987654);
    assert.equal(registered.status, 200);
    const accepted = await env.rpc('host.shutdown', { reason: 'menu' });
    assert.equal(accepted.status, 200);
    await waitFor(
      () => env.host.liveness.gateClosed === true && env.host.shutdown.stopping === true,
      'explicit shutdown accepted',
    );
    const projectEvents = await wsUpgradeStatus(
      `${env.host.url.replace('http://', 'ws://')}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${registered.body.token}&client=cli`,
    );
    assert.equal(projectEvents, 409, '项目级令牌 /events 不能绕过停止闸门');
    const rootEvents = await wsUpgradeStatus(
      `${env.host.url.replace('http://', 'ws://')}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${env.host.token}&client=shell`,
    );
    assert.equal(rootEvents, 409, 'root 令牌 /events 同样被拒绝');
    assert.equal(env.host.state, 'running');
  } finally {
    release();
    await env.cleanup();
  }
});

test('AUD-0468: 客户端进程退出后巡检比对占用签名并发布 host.state', async () => {
  const env = await fixture();
  try {
    const pid = 43211;
    env.alive.add(pid);
    const ws = await env.shellEvents();
    const frames = [];
    ws.on('message', (data) => {
      try {
        frames.push(JSON.parse(String(data)));
      } catch {
        // 非 JSON 帧忽略
      }
    });
    const registered = await env.register('mcp', pid);
    assert.equal(registered.status, 200);
    const before = await env.rpc('host.status', {});
    assert.equal(before.body.value.host.occupancy.exclusive, false, '活着的 MCP 占用 Host');

    const mark = frames.length;
    env.alive.delete(pid);
    await waitFor(
      () => frames.slice(mark).some((frame) => frame?.type === 'host.state'),
      'host.state after client process exit',
    );
    const after = await env.rpc('host.status', {});
    assert.equal(after.body.value.host.occupancy.exclusive, true, '进程退出后占用快照刷新为独占');
    assert.deepEqual(after.body.value.host.occupancy.reasons, []);
    ws.close();
    const result = await env.waitIdleExit();
    assert.ok(result !== null, '已退出的客户端不再阻止 Host 空闲退出');
  } finally {
    await env.cleanup();
  }
});

test('liveness: refresh 在客户端进程退出时通知变化，无变化不重复通知', () => {
  let clock = 1000;
  const alive = new Set([22]);
  const snapshots = [];
  const unit = createHostLiveness({
    now: () => clock,
    isProcessAlive: (pid) => alive.has(pid),
    idleKeepAliveMs: 0,
  });
  unit.onOccupancyChange(() => snapshots.push(unit.snapshot()));
  unit.touch('mcp-1', { record: { kind: 'mcp', pid: 22 } });
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].exclusive, false);
  alive.delete(22);
  clock += 100;
  assert.equal(unit.refresh(), true);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[1].exclusive, true);
  assert.equal(unit.refresh(), false, '签名无变化时不重复通知');
});


test('保活: 默认 45s 在 30–60s 区间；无客户端且无任务满保活才退出，期间重开窗口复用并取消退出', async () => {
  assert.ok(IDLE_KEEP_ALIVE_MS >= 30_000 && IDLE_KEEP_ALIVE_MS <= 60_000, '保活时长必须在 30–60s');
  assert.equal(IDLE_KEEP_ALIVE_MS, 45_000);
  const env = await fixture({ idleKeepAliveMs: IDLE_KEEP_ALIVE_MS });
  try {
    // 启动后无客户端：先观察占用起点，未满 45s 不退出。
    advance(env, 0);
    await sleep(30);
    advance(env, 30_000);
    await sleep(40);
    assert.equal(env.host.state, 'running', '保活 30s 内不得退出');
    assert.equal(await env.waitIdleExit(120), null);

    // 保活期内打开窗口：复用同一 Host，不关闸门，也不会收到 shutting-down。
    const first = await env.shellEvents();
    const firstStatus = await env.rpc('host.status', {});
    assert.equal(firstStatus.status, 200);
    assert.equal(env.host.liveness.gateClosed, false, '保活期重开不得关闸门');
    const pid = firstStatus.body.value.host.pid;
    advance(env, 60_000);
    await sleep(40);
    assert.equal(env.host.state, 'running', '窗口连着时即使超过保活期也不退出');
    first.close();
    await waitFor(() => env.host.http.bindings.hostStatus().shell.attached === false, 'first shell detached');
    advance(env, 0);

    // 关窗后重新计时：44s 仍不退出。
    advance(env, 44_000);
    await sleep(40);
    assert.equal(env.host.state, 'running', '关窗后未满 45s 不得退出');

    // 保活期内再次打开窗口：复用原 Host，计时清零。
    const second = await env.shellEvents();
    const secondStatus = await env.rpc('host.status', {});
    assert.equal(secondStatus.body.value.host.pid, pid, '保活期内重开复用同一 Host');
    assert.equal(env.host.liveness.gateClosed, false);
    second.close();
    await waitFor(() => env.host.http.bindings.hostStatus().shell.attached === false, 'second shell detached');
    advance(env, 0);
    advance(env, 44_000);
    await sleep(40);
    assert.equal(env.host.state, 'running', '重开后保活期重新计满 45s');

    // 满 45s 才自行退出并清理锁/发现文件。
    advance(env, 1_000);
    const result = await env.waitIdleExit();
    assert.ok(result !== null, '无客户端且无任务满 45s 后应退出');
    assert.equal(env.host.state, 'stopped');
    assert.equal(existsSync(env.host.paths.lockFile), false, '退出后锁已清理');
    assert.equal(existsSync(env.host.announcementFile), false, '退出后发现文件已清理');
  } finally {
    await env.cleanup();
  }
});

test('无主会话（含串口）不延长保活：到期退出并释放会话/端口/锁', async () => {
  let closed = 0;
  const env = await fixture({
    services: () => ({
      sessions: {
        listSessions: () => [{ id: 's-open', state: 'open', presence: 'online', sessionType: 'serial' }],
        getSession: () => null,
        subscribe: () => () => {},
        dispose: async () => {},
      },
    }),
  });
  try {
    env.host.registry.add({
      devSessionId: 's-open',
      role: CHANNEL_ROLE.SERIAL,
      projectKey: 'project-a',
      session: { close: async () => { closed += 1; }, getInfo: () => ({ id: 's-open', openedAt: 1 }) },
      meta: { projectKey: 'project-a', openedAt: 1 },
    });
    const ws = await env.shellEvents();
    const status = await env.rpc('host.status', {});
    assert.equal(status.body.value.host.occupancy.exclusive, true, '未挂起的人开会话不算受保护任务');
    assert.deepEqual(status.body.value.host.occupancy.tasks, []);
    ws.close();
    const result = await env.waitIdleExit();
    assert.ok(result !== null, '无主会话不得延长保活');
    assert.equal(closed, 1, '空闲退出时关闭无主会话以释放端口');
    assert.equal(env.host.state, 'stopped');
    assert.equal(existsSync(env.host.paths.lockFile), false, '锁已清理');
    assert.equal(existsSync(env.host.announcementFile), false, '发现文件已清理');
  } finally {
    await env.cleanup();
  }
});

test('进程信号/退出兜底：dispose 后退出，只删本进程的锁与发现文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), `rune-signal-${process.pid}-`));
  try {
    const lock = join(dir, 'host.lock.json');
    const foreign = join(dir, 'foreign.lock.json');
    const discovery = join(dir, `host-${process.pid}-abc.json`);
    const foreignDiscovery = join(dir, `host-${process.pid + 1}-def.json`);
    await writeFile(lock, JSON.stringify({ v: 1, pid: process.pid }));
    await writeFile(foreign, JSON.stringify({ v: 1, pid: process.pid + 1 }));
    await writeFile(discovery, '{}');
    await writeFile(foreignDiscovery, '{}');
    assert.deepEqual(
      cleanupOwnHostFilesSync({ lockFile: lock, announcementFile: discovery }),
      { removedLock: true, removedAnnouncement: true },
    );
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(discovery), false);
    assert.deepEqual(
      cleanupOwnHostFilesSync({ lockFile: foreign, announcementFile: foreignDiscovery }),
      { removedLock: false, removedAnnouncement: false },
      '别人的锁与发现文件不得删除',
    );
    assert.equal(existsSync(foreign), true);
    assert.equal(existsSync(foreignDiscovery), true, '其它 pid 的发现文件保留');

    // 信号兜底：重新写入本进程的文件，handler dispose 后同步清理自己的锁与发现文件。
    await writeFile(lock, JSON.stringify({ v: 1, pid: process.pid }));
    await writeFile(discovery, '{}');
    const listeners = new Map();
    const proc = {
      on(signal, fn) { listeners.set(signal, fn); },
      off(signal) { listeners.delete(signal); },
    };
    let disposed = 0;
    let exitCode = null;
    const off = installProcessSignalCleanup(
      { dispose: async () => { disposed += 1; }, paths: { lockFile: lock }, announcementFile: discovery },
      { proc, exit: (code) => { exitCode = code; } },
    );
    assert.ok(listeners.has('SIGTERM'));
    listeners.get('SIGTERM')();
    await sleep(20);
    assert.equal(disposed, 1, '收到信号先走正常 dispose');
    assert.equal(exitCode, 0, 'dispose 后退出');
    assert.equal(existsSync(lock), false, '信号兜底删除本进程锁');
    assert.equal(existsSync(discovery), false, '信号兜底删除本进程发现文件');
    assert.equal(existsSync(foreign), true, '信号兜底不删别人锁');
    assert.equal(existsSync(foreignDiscovery), true, '信号兜底不删别人发现文件');
    off();
    assert.equal(listeners.size, 0, '解绑信号监听');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
