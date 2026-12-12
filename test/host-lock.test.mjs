import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION } from '../host/protocol.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { SessionRegistry } from '../host/session-registry.js';
import { HostEvents } from '../host/host-events.js';
import { discoveryFileName, probeHostHealth, resolveLockPaths } from '../app/announce.mjs';
import { acquireInstance, buildHostSpawn, HELLO_RETRY_COUNT, helloPayload as helloResponse } from '../app/lock.mjs';
import { waitForHost, readDiscovery } from '../app/launch.mjs';
import { requiresNamedPipe } from './host-lock-pipe-sandbox.mjs';
import {
  SHUTDOWN_TIMEOUT_CODE,
  createHostShutdown,
  createMainHost,
  drainSessions,
} from '../app/main.mjs';

/**
 * U5 契约 §4.3：单实例（管道即锁）、L1–L5 启动序列、S1–S5 关闭状态机。
 *
 * 只替换"外部世界"：管道用真的命名管道服务器（`net.createServer().listen(pipe)`，干净关闭
 * 会删掉管道文件），时钟用假钟（60s 到点要能一秒跑到），spawn 用假进程。被测逻辑零打桩。
 */

/** 43 字符 base64url：发现文件里那把 root token 的形状（§4.1）。 */
const token43 = (seed = 1) => Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + seed) & 0xff))
  .toString('base64url');

function fixture() {
  const clock = {
    now: 1_000_000,
    advance(ms) { this.now += ms; },
  };
  return { now: () => clock.now, clock, warnings: [], warn(message) { this.warnings.push(message); } };
}

/** 真命名管道 + 一个按契约回答 hello 的假主机。 */
function listenPipe({ pipePath, answer }) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      let buffered = '';
      socket.on('data', (chunk) => {
        buffered += chunk.toString('utf8');
        const at = buffered.indexOf('\n');
        if (at < 0) return;
        const request = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        let reply = null;
        try {
          reply = answer(JSON.parse(request));
        } catch {
          reply = null;
        }
        if (reply !== null && reply !== undefined) socket.write(`${JSON.stringify(reply)}\n`);
      });
    });
    server.once('error', reject);
    server.listen(pipePath, () => resolve({
      server,
      close: () => new Promise((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
    }));
  });
}

/** 在管道上跑一次真 hello；没有心跳时返回 null（L1 的"无应答"）。 */
async function helloOn(pipe) {
  const socket = net.createConnection(pipe);
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.write(`${JSON.stringify({ v: 1, op: 'hello' })}\n`);
    const line = await new Promise((resolve, reject) => {
      let buffered = '';
      const timer = setTimeout(() => resolve(''), 1500);
      socket.on('data', (chunk) => {
        buffered += chunk.toString('utf8');
        const at = buffered.indexOf('\n');
        if (at >= 0) {
          clearTimeout(timer);
          resolve(buffered.slice(0, at));
        }
      });
      socket.once('error', () => {
        clearTimeout(timer);
        reject(new Error('socket'));
      });
    });
    return line === '' ? null : JSON.parse(line);
  } catch {
    return null;
  } finally {
    socket.destroy();
  }
}

/**
 * 一个"不在我们管道上"的假主机 `/health`。`pid` 就是这部假时钟里"谁在服务"。
 *
 * U5 的启动器只认 /health 的三种公开语义（probeHostHealth 的三态）：alive = 端点应了且
 * 报了 pid；dead = 没有端点在听；unknown = 问了没回、拿不到证据。
 */
async function fakeHealth(t, { pid = null } = {}) {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', () => {
      const body = pid === null ? '{"ok":false}' : JSON.stringify({ ok: true, pid, protocol: PROTOCOL_VERSION });
      socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, probe: () => probeHostHealth(`http://127.0.0.1:${server.address().port}`) };
}

/** 假子进程：`exited` 只在给定退出码时结算（真主机会一直活着）。 */
function fakeChild({ exitCode = null, health = null } = {}) {
  const stderr = Object.assign(new EventEmitter(), { text: '', setEncoding() { return this; } });
  return {
    pid: 4242,
    stdout: new EventEmitter(),
    stderr,
    health,
    exited: exitCode === null ? new Promise(() => {}) : Promise.resolve({ code: exitCode, signal: null }),
  };
}

/** 同步起一个回 `{ok:true,pid}` 的假 /health，返回它的 url（用完在文件结束前关掉）。 */
function subServer(pid) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${JSON.stringify({ ok: true, pid }).length}\r\nconnection: close\r\n\r\n${JSON.stringify({ ok: true, pid })}`);
  });
  server.once('error', () => {});
  const listening = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    listening,
    get url() { return `http://127.0.0.1:${server.address().port}`; },
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

/** 沙箱禁了管道客户端连接：这三条如实 skip，并把原因留在诊断里（被测代码一行不改）。 */
function skipPipe(t) {
  t.diagnostic('本进程连不上命名管道（沙箱禁止），这条用例需要真管道；在无沙箱环境（CI）里会跑');
  t.skip('named pipes are unavailable in this sandbox');
}

let instanceSeq = 0;

/**
 * 每个用例一条自己的管道名：同名命名管道一台机器上只能被监听一次，几个用例（或同机并行的
 * 别的卡）抢同一个名字只会互相 EADDRINUSE。生产默认 `instance` 为空 = 契约里那个名字。
 */
async function lockDir(t) {
  const root = await mkdtemp(join(tmpdir(), 'u5-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  instanceSeq += 1;
  return resolveLockPaths({ directory: root, instance: `u5-${process.pid}-${instanceSeq}` });
}

test('lock: a live hello means never spawn a second host', async (t) => {
  if (!(await requiresNamedPipe())) return skipPipe(t);
  const env = fixture();
  const paths = await lockDir(t);
  const owner = { pid: 777, state: 'running' };
  const pipe = await listenPipe({ pipePath: paths.pipe, answer: () => helloResponse(owner) });
  t.after(() => pipe.close());

  const result = await acquireInstance({
    ...paths,
    now: env.now,
    hello: helloOn,
    spawn: () => assert.fail('管道有 hello 就绝不启动第二个主机'),
    shellMode: 'never',
    warn: env.warn,
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'attach', '有 hello → 附着，不 spawn');
  assert.equal(result.pid, 777, '附着的是 hello 报的那个 pid');
  assert.equal(result.hello.state, 'running');
});

test('lock: pid dead is takeable after one hello retry', async (t) => {
  const env = fixture();
  const paths = await lockDir(t);
  // 锁主人（pid 9001）留下线索与发现文件后死了；管道上没有任何人。
  const oldDiscovery = join(paths.directory, 'host-9001-aaaa1111.json');
  const oldHealth = await fakeHealth(t, { pid: 9001 }); // 主人的端点还挂着，但回的 pid 不是锁主人的那个
  await writeFile(oldDiscovery, JSON.stringify({ v: 1, pid: 9001, url: oldHealth.url, token: token43(2) }));
  await writeFile(paths.lockFile, JSON.stringify({ v: 1, pid: 9001, pipe: paths.pipe, discoveryFile: oldDiscovery, startedAt: 1 }));

  const hellos = [];
  let spawned = 0;
  let childHealth = null;
  const result = await acquireInstance({
    ...paths,
    now: env.now,
    sleep: async (ms) => { env.clock.advance(ms); },
    hello: async (pipe) => { hellos.push(pipe); return null; },
    // 两个证据都指向"已死"：pid 不再存在，而主人发现文件指的 /health 报的是另一个 pid。
    isProcessAlive: () => false,
    // 主人那台端点报的是 8000；新主机（4242）的端点交给真探测器去问。
    probeHealth: async (url) => (url === oldHealth.url ? { state: 'alive', pid: 8000 } : probeHostHealth(url)),
    spawn: () => {
      spawned += 1;
      // 我们拉起的新主机（pid 4242）：它的 /health 三证在后一步真的打一次。
      const health = subServer(4242);
      childHealth = health;
      return fakeChild({ health: health });
    },
    shellMode: 'auto',
    settle: async ({ child }) => {
      await child.health.listening;
      return {
        ready: true,
        hello: { pid: 4242, state: 'running', protocol: PROTOCOL_VERSION },
        url: child.health.url,
        discoveryFile: join(paths.directory, 'host-4242-bbbb2222.json'),
      };
    },
    warn: env.warn,
  });
  assert.equal(result.ok, true, JSON.stringify(result.error ?? {}));
  assert.ok(hellos.length >= HELLO_RETRY_COUNT + 1, 'L1 一次 hello + 判死前重试一次（之后 L4 还会继续问）');
  assert.equal(spawned, 1, '拿到"已死"证据后才 spawn');
  assert.equal(result.mode, 'spawn');
  assert.equal(result.pid, 4242);
  assert.equal(result.takeover, true);
  await childHealth?.close();
});
test('lock: takeover needs all three conditions, else host/already-running', async (t) => {
  if (!(await requiresNamedPipe())) return skipPipe(t);
  const env = fixture();
  const base = {
    now: env.now,
    shellMode: 'never',
    warn: env.warn,
    // 启动器自己的 sleep 也走假钟：不去真等 100ms / 1.5s。
    sleep: async (ms) => { env.clock.advance(ms); },
  };

  // 条件 1 不满足：管道上有 hello（哪怕 pid 已死、线索可读，也绝不 spawn，只附着）。
  {
    const paths = await lockDir(t);

    const pipe = await listenPipe({ pipePath: paths.pipe, answer: () => helloResponse({ pid: 777, state: 'running' }) });
  assert.ok(pipe.server.listening, '假主机真的在听那条命名管道');
    t.after(() => pipe.close());
    const result = await acquireInstance({
      ...base,
      ...paths,
      hello: helloOn,
      isProcessAlive: () => false,
      probeHealth: async () => ({ state: 'dead' }),
      spawn: () => assert.fail('条件 1 不满足时不许 spawn'),
    });
    assert.equal(result.ok, true, '有人应答就附着，不启动第二个');
    assert.equal(result.mode, 'attach');
    assert.equal(result.pid, 777);
  }

  // 条件 2 不满足：管道说 running，但 /health 报的是另一个 pid——两条证据矛盾，取 /health。
  {
    const paths = await lockDir(t);
    const discoveryFile = join(paths.directory, 'host-9001-cccc3333.json');
    await writeFile(discoveryFile, JSON.stringify({ v: 1, pid: 9001, url: 'http://127.0.0.1:1', token: token43(6) }));
    await writeFile(paths.lockFile, JSON.stringify({ v: 1, pid: 9001, pipe: paths.pipe, discoveryFile, startedAt: 1 }));
    const health = await fakeHealth(t, { pid: 999 });
    const result = await acquireInstance({
      ...base,
      ...paths,
      hello: async () => helloResponse({ pid: 9001, state: 'running', discoveryFile }),
      isProcessAlive: () => true,
      probeHealth: health.probe,
      spawn: () => assert.fail('条件 2 不满足时不许 spawn'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'host/already-running');
    assert.equal(result.error.details.reason, 'health-pid-mismatch');
    assert.equal(existsSync(paths.lockFile), true, '不是我们的锁，不许删');
  }

  // 条件 3 不满足：host.lock.json 不可解析（读成"没有线索"= 不知道它是谁）。
  {
    const paths = await lockDir(t);
    const result = await acquireInstance({
      ...base,
      ...paths,
      hello: async () => null,
      isProcessAlive: () => false,
      probeHealth: async () => ({ state: 'dead' }),
      readLock: async () => ({ error: Object.assign(new Error('permission denied'), { code: 'EACCES' }) }),
      spawn: () => assert.fail('条件 3 不满足时不许 spawn'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'host/already-running');
  }

  // 三条件全满足才允许接管。
  {
    const paths = await lockDir(t);
    await writeFile(paths.lockFile, JSON.stringify({ v: 1, pid: 888, pipe: paths.pipe, discoveryFile: 'd', startedAt: 1 }));
    const health = await fakeHealth(t, { pid: 4321 });
    await writeFile(join(paths.directory, 'host-4321-dddd4444.json'), JSON.stringify({ v: 1, pid: 4321, url: health.url, token: token43(7) }));
    const result = await acquireInstance({
      ...base,
      ...paths,
      hello: async () => null,
      isProcessAlive: () => false,
      probeHealth: health.probe,
      spawn: () => fakeChild(),
      settle: async () => ({ ready: true, hello: { pid: 4321, state: 'running', protocol: PROTOCOL_VERSION }, url: health.url, discoveryFile: join(paths.directory, 'host-4321-dddd4444.json') }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'spawn');
    assert.equal(result.takeover, true);
  }
});

test('lock: hello never returns the token', async (t) => {
  if (!(await requiresNamedPipe())) return skipPipe(t);
  const env = fixture();
  const paths = await lockDir(t);
  const token = token43(3);
  const discoveryFile = join(paths.directory, 'host-777-a1b2c3d4.json');
  const pipe = await listenPipe({ pipePath: paths.pipe, answer: () => helloResponse({ pid: 777, state: 'running', discoveryFile }) });
  t.after(() => pipe.close());
  assert.equal(token.length, 43);

  // 主机侧：hello 回应只报"有一个主机、pid 是多少、通告文件在哪"。
  const serialized = JSON.stringify(helloResponse({ pid: 777, state: 'running', discoveryFile }));
  assert.equal(serialized.includes(token), false);
  assert.equal(/[A-Za-z0-9_-]{43,}/.test(serialized), false, '序列化 hello 回应里不许出现 43 字符令牌');

  // 启动器侧：附着时拿到的 hello 里也没有令牌。
  const acquired = await acquireInstance({
    ...paths,
    now: env.now,
    hello: helloOn,
    spawn: () => assert.fail('有 hello 不许 spawn'),
    shellMode: 'never',
    warn: env.warn,
  });
  assert.equal(acquired.ok, true);
  assert.equal(/[A-Za-z0-9_-]{43,}/.test(JSON.stringify(acquired.hello)), false, '附着的 hello 也不带 43 字符令牌');
  assert.match(acquired.hello.discoveryFile, /host-777-a1b2c3d4\.json$/, '只给"通告文件在哪"');
});

test('lock: spawn exit 2 means another instance won, attach instead', async (t) => {
  const env = fixture();
  const paths = await lockDir(t);
  let spawns = 0;
  let winner = null;
  const result = await acquireInstance({
    ...paths,
    now: env.now,
    // 第一次 hello（L1）、判死重试、以及 exit 2 之后的回附着都走这里：
    // 前者 null，exit 2 之后才看见赢家的 hello。
    hello: async () => (spawns === 0 ? null : winner),
    isProcessAlive: () => false,
    probeHealth: async () => ({ state: 'unknown' }),
    readLock: async () => ({ value: undefined }),
    spawn: () => {
      spawns += 1;
      const child = fakeChild({ exitCode: 2 });
      // 我们的子进程输给了另一个实例：它 exit 2，对方随即把管道监听起来了。
      winner = { v: 1, op: 'hello', ok: true, pid: 6666, state: 'running', protocol: PROTOCOL_VERSION };
      return child;
    },
    // 等就绪时只看到"子进程 exit 2 且没 ready"。
    settle: async () => ({ exited: true, code: 2, ready: false }),
    shellMode: 'auto',
    warn: env.warn,
  });
  assert.equal(result.ok, true);
  assert.equal(spawns, 1, 'exit 2 不再 spawn 第二个');
  assert.equal(result.mode, 'attach', 'exit 2 → 回 L1 附着到赢家');
  assert.equal(result.pid, 6666);
  assert.equal(result.attachedAfterExit2, true);
});

test('lock: 60s without ready is host/start-timeout', async (t) => {
  const env = fixture();
  const paths = await lockDir(t);
  const result = await acquireInstance({
    ...paths,
    now: env.now,
    hello: async () => null,
    isProcessAlive: () => false,
    probeHealth: async () => ({ state: 'unknown' }),
    readLock: async () => ({ value: undefined }),
    spawn: () => fakeChild(),
    shellMode: 'never',
    // 主机起来了但一直没 ready：每次轮询把假钟推进 100ms，直到越过 deadline。
    settle: async ({ deadline, sleep }) => {
      let polls = 0;
      while (env.now() < deadline) {
        polls += 1;
        agentAdvance(env.clock, 100);
        await sleep(0);
      }
      return { exited: false, ready: false, polls };
    },
    warn: env.warn,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'host/start-timeout');
  assert.equal(result.error.details.reason, 'timeout');
  assert.ok(env.now() >= 1_000_000 + 60_000, '60s 到点才报超时');
});

/** 让测试的假钟跟着被测逻辑的轮询走：只推进时钟，不改变 sleep 的语义。 */
function agentAdvance(clock, ms) {
  clock.advance(ms);
}

// ------------------------------------------------------------------ 关闭（S1–S5）

function sessionEntry({ id, openedAt, close }) {
  const session = {
    id,
    openedAt,
    state: 'open',
    async close() { return close === undefined ? undefined : close(); },
    async dispose() { return close === undefined ? undefined : close(); },
    // 会话自己的公开投影（§3.4）：关闭流程只能读它，不许直接改会话字段。
    getInfo() { return { id, state: this.state, openedAt }; },
  };
  return { id, kind: 'serial', session, meta: { projectKey: 'uncategorized' } };
}

function shutdownFixture({ entries = [], now = () => 1_000_000, warn = () => {} } = {}) {
  const registry = new SessionRegistry();
  for (const entry of entries) registry.add(entry);
  const events = new HostEvents({ now });
  const audit = [];
  const shutdown = createHostShutdown({
    registry,
    scope: GLOBAL_SCOPE,
    events,
    now,
    warn,
    recordAbandoned: (row) => audit.push(row),
  });
  return { registry, events, audit, shutdown };
}

const framesOf = (events) => events.frames.filter((frame) => frame.type === 'host.stopping' || frame.type === 'host.stopped');
const dataOf = (events, type) => events.frames.filter((frame) => frame.type === type).map((frame) => frame.data);

test('shutdown: S2 rejects agent clients with host/human-only', async () => {
  const env = fixture();
  const { shutdown, events } = shutdownFixture({ now: env.now });
  for (const kind of ['mcp', 'cli']) {
    const result = await shutdown.request({ kind, pid: 1 }, { reason: 'user' });
    assert.equal(result.ok, false, `${kind} 不许关主机`);
    assert.equal(result.error.code, 'host/human-only');
  }
  assert.equal(shutdown.stopping, false, '被拒的请求不许把主机推进 stopping');
  assert.equal(framesOf(events).length, 0);

  const accepted = await shutdown.request({ kind: 'shell', pid: 1 }, { reason: 'user' });
  assert.deepEqual(accepted, { ok: true, value: { accepted: true, total: 0 } });
  assert.equal(shutdown.stopping, true);
  const repeat = await shutdown.request({ kind: 'shell', pid: 1 });
  assert.equal(repeat.value.alreadyStopping, true, '重复调用不叠新增关闭（§4.4 A）');
  assert.equal(repeat.value.total, 0);
});

test('shutdown: sessions close in reverse openedAt order and E2 totals are monotone', async () => {
  const env = fixture();
  const closed = [];
  const close = (id) => async () => { closed.push(id); };
  const entries = [
    sessionEntry({ id: 'a', openedAt: 10, close: close('a') }),
    sessionEntry({ id: 'c', openedAt: 30, close: close('c') }),
    sessionEntry({ id: 'b', openedAt: 20, close: close('b') }),
  ];
  const { shutdown, events, registry } = shutdownFixture({ entries, now: env.now });
  await shutdown.request({ kind: 'shell', pid: 1 }, { reason: 'user' });
  const result = await shutdown.run();
  assert.equal(result.reason, 'shutdown');
  assert.deepEqual(closed, ['c', 'b', 'a'], '按 openedAt 逆序关会话');
  assert.equal(registry.size, 0);

  const stopping = dataOf(events, 'host.stopping');
  assert.deepEqual(stopping[0], { done: 0, total: 3, failed: 0 }, 'S2 先发 host.stopping{total}');
  assert.deepEqual(stopping.at(-1), { done: 3, total: 3, failed: 0 }, '最后一次带 done/total/failed');
  assert.equal(new Set(stopping.map((data) => data.total)).size, 1, 'total 全程不变');
  const dones = stopping.map((data) => data.done);
  assert.deepEqual(dones, [...dones].sort((left, right) => left - right), 'done 单调不减');

  const lifecycle = framesOf(events).map((frame) => frame.type);
  const expected = ['host.stopping', 'host.stopping', ...closed.map(() => 'host.stopping'), 'host.stopped'];
  assert.deepEqual(
    lifecycle,
    expected,
    'S2 一发一条 + drain 起手一条（同为 done:0）+ 每个会话一条，最后 host.stopped',
  );
  assert.equal(lifecycle.at(-1), 'host.stopped', '先发 host.stopped 再关 socket');
});

test('shutdown: 60s cap sends host.stopped{reason:\'shutdown-timeout\'} and still exits 0', async () => {
  const env = fixture();
  // openedAt 更早的 stuck 排在关闭队列末尾：慢会话不挡住别的会话，最后 60s 预算由它耗尽。
  const stuck = sessionEntry({ id: 'stuck', openedAt: 10 });
  const quick = sessionEntry({ id: 'quick', openedAt: 20 });
  const { shutdown, events, audit } = shutdownFixture({ entries: [stuck, quick], now: env.now });
  // 两个会话都真的卡死：close 永不返回。quick 先轮到，占掉整个 60s 预算；
  // 到点后 stuck 连尝试的机会都没有——最后一次 E2 是 done:0、total:2。
  stuck.session.close = () => new Promise(() => {});
  quick.session.close = () => new Promise(() => {});
  // 假钟：关闭卡在 60s 上限上，会话的公开状态不许被改写。
  const before = stuck.session.getInfo();
  const accepted = await shutdown.request({ kind: 'shell', pid: 1 }, { reason: '用户关窗口' });
  assert.deepEqual(accepted.value, { accepted: true, total: 2 }, 'S2：先报 total');
  assert.equal(shutdown.acceptsWrites, false, 'S2 之后拒绝新的 open');
  // 逆序关闭 → quick 先轮到并卡死，60s 到点后 stuck 直接算未关。
  const result = await shutdown.run({
    sleep: async (ms) => { env.clock.advance(ms); },
  });
  assert.equal(SHUTDOWN_TIMEOUT_CODE, 'shutdown-timeout');
  assert.equal(result.reason, 'shutdown-timeout');
  assert.equal(result.exitCode, 0, '60s 到点仍 exit 0');
  assert.deepEqual(stuck.session.getInfo(), before, '不改任何会话的公开状态（§4.3 M10/N11）');

  assert.deepEqual(dataOf(events, 'host.stopped').at(-1), { reason: 'shutdown-timeout' });
  assert.deepEqual(
    dataOf(events, 'host.stopping').at(-1),
    { done: 0, total: 2, failed: 0 },
    '未关会话数随最后一次 done/total/failed 给出（done 只数真关掉的）',
  );
  assert.equal(audit.length, 2, '两个未关会话各一行 abandoned');
  assert.deepEqual(audit.map((row) => row.sessionId), ['quick', 'stuck']);
  for (const row of audit) {
    assert.deepEqual(row, {
      at: env.now(),
      sessionId: row.sessionId,
      sessionType: 'serial',
      project: 'uncategorized',
      action: 'host.shutdown',
      outcome: 'abandoned',
      code: null,
    }, '未关会话写一行 abandoned（带 sessionId、code:null）');
  }
});

test('shutdown: a failing session counts as failed and never blocks the rest', async () => {
  const env = fixture();
  const closed = [];
  const entries = [
    sessionEntry({ id: 'a', openedAt: 10, close: async () => { closed.push('a'); } }),
    sessionEntry({ id: 'b', openedAt: 20, close: async () => { throw Object.assign(new Error('boom'), { code: 'session/close-failed' }); } }),
    sessionEntry({ id: 'c', openedAt: 30, close: async () => { closed.push('c'); } }),
  ];
  const warnings = [];
  const { shutdown, events } = shutdownFixture({ entries, now: env.now, warn: (m) => warnings.push(m) });
  await shutdown.request({ kind: 'shell', pid: 1 }, { reason: 'user' });
  const result = await shutdown.run();
  assert.equal(result.reason, 'shutdown');
  assert.deepEqual(closed, ['c', 'a'], '失败不阻断后续会话');
  // done 数的是"尝试过的会话"（成功 + 失败），未关的才不计入。
  assert.deepEqual(dataOf(events, 'host.stopping').at(-1), { done: 3, total: 3, failed: 1 });
  assert.equal(warnings.length, 1, '单会话失败记一条 warn');
});

test('shutdown: drain closes in reverse openedAt order within the cap', async () => {
  const env = fixture();
  const closed = [];
  const entries = ['a', 'b', 'c'].map((id, index) => sessionEntry({
    id,
    openedAt: (index + 1) * 10,
    close: async () => { closed.push(id); },
  }));
  const registry = new SessionRegistry();
  for (const entry of entries) registry.add(entry);
  const result = await drainSessions({
    entries,
    registry,
    events: new HostEvents({ now: env.now }),
    total: 3,
    deadline: env.now() + 60_000,
    now: env.now,
    warn: () => {},
  });
  assert.deepEqual(closed, ['c', 'b', 'a']);
  assert.deepEqual(result, { done: 3, failed: 0, abandoned: [] });
});

// ------------------------------------------------------- 组合根：迁移 → 锁 → 服务

async function mainRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'u5-main-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    directory: root,
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
    sshDir: join(root, 'data', 'ssh'),
  };
}

test('main: migration runs before the lock and before any route', async (t) => {
  const root = await mainRoot(t);
  const order = [];
  const host = await createMainHost({
    ...root,
    shellMode: 'never',
    migrate: async ({ dataDir }) => { order.push('migrate'); return { skipped: true, warnings: [], dataDir }; },
    acquire: async () => { order.push('lock'); return { ok: true, mode: 'spawn', pid: 1 }; },
    spawnShell: () => assert.fail('--shell=never 不许起壳'),
    listen: async () => ({ url: (await fakeHealth(t, { pid: process.pid })).url, close: async () => {} }),
    warn: () => {},
  });
  t.after(() => host.dispose());
  assert.deepEqual(order, ['migrate', 'lock'], '先跑 app/migrate.mjs 再拿锁');
  assert.equal(host.state, 'running');
  assert.equal(host.lock.state, 'bound', '锁是第一个绑上的东西：管道监听起来才算');
  assert.ok(host.registry instanceof SessionRegistry);
  assert.equal(host.serial, null, '服务留空占位');
  assert.equal(host.audit.enabled, false, '审计留空占位');
  assert.equal(typeof host.server?.close, 'function', '服务器是可关的占位（路由 U10 接）');
  assert.equal(typeof host.events.publish, 'function');
});

test('main: host.lock.json is a post-mortem clue only', async (t) => {
  const root = await mainRoot(t);
  const paths = resolveLockPaths({ directory: root.directory });
  const host = await createMainHost({
    ...root,
    shellMode: 'auto',
    migrate: async () => ({ skipped: true, warnings: [] }),
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: (await fakeHealth(t, { pid: process.pid })).url, close: async () => {} }),
    warn: () => {},
  });
  t.after(() => host.dispose());
  const lock = JSON.parse(readFileSync(paths.lockFile, 'utf8'));
  assert.deepEqual(Object.keys(lock).sort(), ['discoveryFile', 'pid', 'pipe', 'startedAt', 'v']);
  assert.equal(lock.v, 1);
  assert.equal(lock.pid, process.pid);
  assert.equal(lock.pipe, paths.pipe);
  assert.match(lock.discoveryFile, /host-\d+-[0-9a-z]+\.json$/, '线索里指向本进程那份发现文件');

  const emitted = [];
  const publish = host.events.publish.bind(host.events);
  // 记录"发 E3"与"关 socket"的先后：壳要靠 E3 关窗口（S5）。
  host.events.publish = (type, data) => { emitted.push(type); return publish(type, data); };
  const innerClose = host.server.close;
  let closedAt = null;
  host.server.close = async () => { closedAt = emitted.length; await innerClose(); };
  const result = await host.runShutdown({ kind: 'shell' }, { reason: 'user', sleep: async () => {} });
  assert.equal(result.exitCode, 0);
  assert.equal(existsSync(paths.lockFile), false, '正常退出删 host.lock.json');
  assert.equal(existsSync(lock.discoveryFile), false, '正常退出清发现文件');
  assert.equal(emitted.at(-1), 'host.stopped', '先发 host.stopped');
  assert.equal(closedAt, emitted.length, '再关 socket');
});

test('launch: discovery file carries the root token and a live /health', async (t) => {
  const root = await mainRoot(t);
  const paths = resolveLockPaths({ directory: root.directory });
  const token = token43(5);
  const host = await createMainHost({
    ...root,
    shellMode: 'never',
    migrate: async () => ({ skipped: true, warnings: [] }),
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    token,
    listen: async () => ({ url: 'http://127.0.0.1:45678', close: async () => {} }),
    warn: () => {},
  });
  t.after(() => host.dispose());

  // 发现文件名（§3.7）= `host-<pid>-<token8>.json`。
  const discoveryFile = join(root.directory, discoveryFileName(process.pid, token));

  // L5：读发现文件拿 url + root token（0600、原子写）。
  const discovery = await readDiscovery(discoveryFile, { attempts: 1, sleep: async () => {} });
  assert.equal(discovery.url, 'http://127.0.0.1:45678');
  assert.equal(discovery.token, token);
  assert.equal(discovery.pid, process.pid);
  assert.equal(discovery.protocol, PROTOCOL_VERSION);

  // hello 是主机自报的那一份（只有 pid/state/discoveryFile，没有令牌）。
  const hello = host.hello();
  assert.equal(hello.pid, process.pid);
  assert.equal(hello.state, 'running');
  assert.equal(hello.protocol, PROTOCOL_VERSION);
  assert.equal(hello.discoveryFile, discoveryFile);
  assert.equal(JSON.stringify(hello).includes(token), false);

  // /health 三证：真起一个回 `{ok:true,pid,protocol}` 的端点，pid 与 hello 一致才算 ready。
  const health = await fakeHealth(t, { pid: process.pid });
  const ready = await waitForHost({
    url: health.url,
    hello,
    mustRegister: true,
    discoveryFile,
    sleep: async () => {},
  });
  assert.equal(ready.ok, true, '/health 三证齐 + 发现文件在 → ready');
  assert.equal(ready.discovery.token, token, 'root token 只从发现文件拿（L5）');

  // 发现文件缺失但 /health 活着：等 1s 重读，仍缺 → host/start-failed（"起来了但没发通告"）。
  const missing = await waitForHost({
    url: health.url,
    hello,
    mustRegister: true,
    discoveryFile: join(root.directory, 'nope.json'),
    sleep: async () => {},
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'host/start-failed');
  assert.match(missing.error.message, /通告/);
});

test('launch: /health pid must match hello before the host is ready', async () => {
  const discovery = await mkdtemp(join(tmpdir(), 'u5-launch-')).then((dir) => join(dir, 'host.json'));
  try {
    const result = await waitForHost({
      url: 'http://127.0.0.1:1',
      hello: { pid: 101, state: 'running', protocol: PROTOCOL_VERSION },
      discoveryFile: discovery,
      sleep: async () => {},
      probeHealth: async () => ({ state: 'alive', pid: 202 }),
      readDiscovery: async () => ({ url: 'http://127.0.0.1:1', token: token43(9), pid: 202, protocol: PROTOCOL_VERSION }),
    });
    assert.equal(result.ok, false, 'pid 与 hello 不一致 → 不是同一个主机');
    assert.equal(result.error.code, 'host/start-failed');
    assert.equal(result.error.details.reason, 'pid-mismatch');
  } finally {
    await rm(join(discovery, '..'), { recursive: true, force: true });
  }
});

test('launch: buildHostSpawn hides the window and pins the shell switch', () => {
  const departures = [];
  const spawn = buildHostSpawn({
    platform: 'win32',
    entry: 'C:\\install\\app\\main.mjs',
    node: 'C:\\install\\node\\node.exe',
    spawn: (exec, args, options) => { departures.push({ exec, args, options }); return fakeChild(); },
  });
  const child = spawn({ shellMode: 'never', cwd: 'C:\\install' });
  assert.equal(child.pid, 4242);
  assert.deepEqual(departures[0].args, ['C:\\install\\app\\main.mjs', '--shell=never']);
  assert.equal(departures[0].options.detached, true, 'detached：宿主比启动器活得久');
  assert.equal(departures[0].options.windowsHide, true, '隐藏窗口：双击壳不许闪黑框');
  assert.equal(departures[0].options.cwd, 'C:\\install');
  assert.equal(departures[0].options.stdio[0], 'ignore');
  assert.throws(() => spawn({ shellMode: 'always' }), /--shell=never\|auto/);
});
