import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION, DEV_SESSION_MODEL_VERSION, TIMEOUTS } from '../host/protocol.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { CHANNEL_ROLE, SessionRegistry } from '../host/session-registry.js';
import { HostEvents } from '../host/host-events.js';
import { ROOT_SHELL_IDENTITY } from '../host/client-identity.js';
import { discoveryFileName, probeHostHealth, resolveLockPaths } from '../app/announce.mjs';
import { acquireInstance, buildHostSpawn, HELLO_RETRY_COUNT, helloOnPipe, helloPayload as helloResponse, watchChild } from '../app/lock.mjs';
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
      const body = pid === null ? '{"ok":false}' : JSON.stringify({ ok: true, pid, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION });
      socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, probe: () => probeHostHealth(`http://127.0.0.1:${server.address().port}`) };
}

/**
 * 假子进程：只长成真 `ChildProcess` 的样子——`exit` / `close` 事件 + `stderr.on('data')`，
 * **没有** `exited` / `stderr.text`（那两个在真 ChildProcess 上本来就是 undefined，评审 B1/B2）。
 * 不退出（默认）就一直活着；给定 `exitCode` 时在下一拍发 `exit` 与 `close`。
 */
function fakeChild({ exitCode = null, health = null, emitOn = 'timer', exitDelayMs = 5 } = {}) {
  const stderr = Object.assign(new EventEmitter(), {
    setEncoding() { return this; },
    write(text) { this.emit('data', text); },
  });
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr, health });
  // 真 ChildProcess 永远有 'error' 监听者；普通 EventEmitter 没有时会直接 throw。
  child.on('error', () => {});
  if (exitCode !== null) {
    // 真子进程的退出总是晚于订阅：默认给 5ms，同步场景由用例自己控制时机。
    const fire = () => {
      child.exitCode = exitCode; // 真 ChildProcess 也是退出之后才有这个字段
      child.emit('exit', exitCode, null);
    };
    // 'manual'：不自动退出（用例自己决定要不要它活着）。
    if (emitOn === 'timer') setTimeout(fire, exitDelayMs);
  }
  return child;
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

test('hello: a live answer means never spawn a second host', async (t) => {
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

test('takeover: dead pid is takeable after exactly one hello retry', async (t) => {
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
        hello: { pid: 4242, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION },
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
test('takeover: all three conditions or host/already-running', async (t) => {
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
    // 锁主人用本进程 pid：真实进程表里必然活着。只有注入的 isProcessAlive 真的生效才会判死；
    // 旧实现忽略注入、直接查真实 pid 888，Windows runner 上偶发存在 pid 888 时这条会瞬态变红。
    await writeFile(paths.lockFile, JSON.stringify({ v: 1, pid: process.pid, pipe: paths.pipe, discoveryFile: 'd', startedAt: 1 }));
    const health = await fakeHealth(t, { pid: 4321 });
    await writeFile(join(paths.directory, 'host-4321-dddd4444.json'), JSON.stringify({ v: 1, pid: 4321, url: health.url, token: token43(7) }));
    const result = await acquireInstance({
      ...base,
      ...paths,
      hello: async () => null,
      isProcessAlive: () => false,
      probeHealth: health.probe,
      spawn: () => fakeChild({ emitOn: 'never' }),
      settle: async () => ({ ready: true, hello: { pid: 4321, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION }, url: health.url, discoveryFile: join(paths.directory, 'host-4321-dddd4444.json') }),
    });
    assert.equal(result.ok, true, JSON.stringify(result.error ?? {}));
    assert.equal(result.mode, 'spawn');
    assert.equal(result.takeover, true);
  }
});

test('takeover: injected isProcessAlive decides pid death, not the real host pid', async (t) => {
  const env = fixture();
  const paths = await lockDir(t);
  const base = {
    now: env.now,
    // 判死重试也走假钟：不再真等 150ms，测试只依赖注入的同步原语。
    sleep: async (ms) => { env.clock.advance(ms); },
    shellMode: 'never',
    warn: env.warn,
  };
  const lockText = JSON.stringify({ v: 1, pid: process.pid, pipe: paths.pipe, discoveryFile: 'missing-discovery.json', startedAt: 1 });
  let spawned = 0;

  // 注入"活着"：真实 pid 是本进程，注入结果必须压过真实检查 → host/already-running。
  await writeFile(paths.lockFile, lockText);
  const alive = await acquireInstance({
    ...base,
    ...paths,
    hello: async () => null,
    isProcessAlive: () => true,
    probeHealth: async () => ({ state: 'dead' }),
    spawn: () => { spawned += 1; return fakeChild({ emitOn: 'never' }); },
    settle: async () => assert.fail('owner-alive 不许进入 settle'),
  });
  assert.equal(alive.ok, false);
  assert.equal(alive.error.code, 'host/already-running');
  assert.equal(alive.error.details.reason, 'owner-alive');
  assert.equal(existsSync(paths.lockFile), true, '不是我们的锁，不许删');
  assert.equal(spawned, 0, '主人活着时不许 spawn');

  // 注入"死了"：同样真实存活的 pid 必须按注入判死并接管——旧实现忽略注入会在这里稳定失败。
  const dead = await acquireInstance({
    ...base,
    ...paths,
    hello: async () => null,
    isProcessAlive: () => false,
    probeHealth: async () => ({ state: 'alive', pid: 4321 }),
    spawn: () => { spawned += 1; return fakeChild({ emitOn: 'never' }); },
    settle: async () => ({
      ready: true,
      hello: { pid: 4321, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION },
      url: 'http://127.0.0.1:1',
      discoveryFile: join(paths.directory, 'host-4321-dddd4444.json'),
    }),
  });
  assert.equal(dead.ok, true, JSON.stringify(dead.error ?? {}));
  assert.equal(dead.mode, 'spawn');
  assert.equal(dead.takeover, true);
  assert.equal(spawned, 1);
  assert.equal(existsSync(paths.lockFile), false, '接管前必须删掉旧 host.lock.json');
});

test('hello: never returns the token', async (t) => {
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

test('spawn: exit 2 means another instance won the lock, attach instead', async (t) => {
  const env = fixture();
  const paths = await lockDir(t);
  let spawns = 0;
  let winner = null;
  // 不注入 settle：走真实的 settleProcess（订阅真 ChildProcess 的 exit/close 事件）。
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
      // 我们的子进程输给了另一个实例：它 exit 2，对方随即把管道监听起来。
      winner = { v: 1, op: 'hello', ok: true, pid: 6666, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION };
      return fakeChild({ exitCode: 2 });
    },
    shellMode: 'auto',
    // 真轮询（100ms）只跑一拍就拿到 exit 2；不改时钟，免得证明不了"事件驱动"。
    warn: env.warn,
  });
  assert.equal(result.ok, true);
  assert.equal(spawns, 1, 'exit 2 不再 spawn 第二个');
  assert.equal(result.mode, 'attach', 'exit 2 → 回 L1 附着到赢家');
  assert.equal(result.pid, 6666);
  assert.equal(result.attachedAfterExit2, true);
});

test('lock: the child subscription sees exit and the stderr tail', async () => {
  // 只测订阅层：不碰 acquireInstance，先证明 watchChild 真的收到 exit 与 stderr。
  const child = fakeChild({ exitCode: 1 });
  const scope = watchChild(child);
  child.stderr.write('boot: starting\n');
  child.stderr.write('boot: cannot bind COM3\r\n');
  assert.deepEqual(await scope.exited, { code: 1, signal: null });
  assert.equal(scope.tail, 'boot: cannot bind COM3');
});

test('exit 1 is host/start-failed with the stderr tail', async (t) => {
  const paths = await lockDir(t);
  // 按协调者指示：exit 分支只认真子进程（评审 B1/B2 的真相在真 ChildProcess 上）。
  if (!(await spawnUsable())) return skipSpawn(t);
  const result = await acquireInstance({
    ...paths,
    hello: async () => null,
    isProcessAlive: () => false,
    probeHealth: async () => ({ state: 'unknown' }),
    readLock: async () => ({ value: undefined }),
    spawn: () => nodeSpawn(process.execPath, ['-e', 'process.stderr.write("boot: cannot bind COM3\\n"); process.exit(1)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }),
    shellMode: 'never',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'host/start-failed', 'exit 1 必须在 60s 之前就报 start-failed');
  assert.equal(result.error.details.reason, 'exit-1');
  assert.match(result.error.message, /主机进程初始化失败/);
  assert.match(result.error.message, /boot: cannot bind COM3$/, 'P12 要显示 stderr 的最后一行');
});

test('ready: 60s without ready is host/start-timeout', async (t) => {
  const env = fixture();
  const paths = await lockDir(t);
  const result = await acquireInstance({
    ...paths,
    now: env.now,
    hello: async () => null,
    isProcessAlive: () => false,
    probeHealth: async () => ({ state: 'unknown' }),
    readLock: async () => ({ value: undefined }),
    // 子进程一直活着、从不退出：默认 settleProcess 的预算只有真 sleep 能耗尽。
    spawn: () => fakeChild(),
    shellMode: 'never',
    // 假钟：每次 sleep 立即返回并推进 100ms，60s 预算因此很快烧完（不真等一分钟）。
    sleep: async (ms) => { env.clock.advance(ms); },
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

// ------------------------------------------------- 真实子进程（评审 B1/B2 回归）

/** 沙箱禁 spawn（EPERM）时如实 skip；这里是唯一允许提权跑的地方（报告写明口径）。 */
async function spawnUsable() {
  const probeChild = nodeSpawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
  const outcome = await new Promise((resolve) => {
    probeChild.once('error', (error) => resolve({ error }));
    probeChild.once('exit', (code) => resolve({ code }));
  });
  return !outcome.error;
}

function skipSpawn(t) {
  t.diagnostic('本进程不能 spawn 子进程（沙箱 EPERM），这条用例需要真子进程；无沙箱环境会跑');
  t.skip('child_process.spawn is unavailable in this sandbox');
}

/**
 * 恢复 L1–L3：管道无人应答、没有可解析的线索 → 直接 spawn。返回 acquireInstance 的参数。
 */
async function takeoverForSpawn(t, { spawnUser }) {
  const env = fixture();
  const paths = await lockDir(t);
  return {
    env,
    paths,
    args: {
      ...paths,
      now: env.now,
      hello: async () => null,
      // 真实接管：锁主人已死（pid 不存在），但没有可读线索——条件 3 满足后才会删文件再 spawn。
      isProcessAlive: () => false,
      probeHealth: async () => ({ state: 'unknown' }),
      spawn: spawnUser,
      shellMode: 'never',
      warn: env.warn,
    },
  };
}

test('lock: a real child that exits 1 becomes host/start-failed with its stderr tail', async (t) => {
  if (!(await spawnUsable())) return skipSpawn(t);
  const { env, args } = await takeoverForSpawn(t, {
    // 真 host 的形状：`main.mjs --shell=never` 这个位置换成一条 exit(1) 的 node 脚本。
    spawnUser: buildHostSpawn({
      entry: ['-e', 'process.stderr.write("real host: cannot bind COM3\\n"); process.exit(1)', '--'],
      spawn: (node, args_) => nodeSpawn(node, args_, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }),
    }),
  });
  const started = Date.now();
  const result = await acquireInstance(args);
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false, 'exit 1 不是 ready');
  assert.equal(result.error.code, 'host/start-failed', `真 exit 1 → host/start-failed，实际 ${result.error.code}`);
  assert.equal(result.error.details.reason, 'exit-1');
  assert.match(result.error.message, /real host: cannot bind COM3$/, 'stderr 尾行必须来自真实 stderr 流');
  t.diagnostic(`真 exit 1：${elapsed}ms → ${result.error.code} · ${result.error.message}`);
  assert.ok(elapsed < 5_000, `必须靠 exit 事件当场结算，而不是 60s 超时（实际 ${elapsed}ms）`);
  assert.ok(env.now() < 1_000_000 + 60_000, '时钟没有跑到 60s');
});

test('lock: a real child that exits 2 sends the launcher back to L1 to attach', async (t) => {
  // 赢家用**真命名管道**：监听起来（`listening` 事件）之后才算就绪，L1 的 hello 一定能拿到应答。
  // 不用固定 sleep 抢时序：赢家的"已就绪"是一个 Promise，hello 等的是它，不是时钟。
  if (!(await requiresNamedPipe())) return skipPipe(t);
  if (!(await spawnUsable())) return skipSpawn(t);
  let ourChildExited = false;
  const { env, args } = await takeoverForSpawn(t, {
    spawnUser: buildHostSpawn({
      entry: ['-e', 'process.exit(2)', '--'],
      spawn: (node, args_) => nodeSpawn(node, args_, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }),
    }),
  });
  const winner = { pid: 6464, state: 'running' };
  let startWinner = null;
  const winnerListening = new Promise((resolve) => { startWinner = resolve; });
  let winnerReady = null;
  const started = Date.now();
  const result = await acquireInstance({
    ...args,
    // 我们 spawn 的子进程一旦真退出，赢家立刻开始监听；监听完成的那个 Promise 交给 hello 等。
    spawn: (options) => {
      const child = args.spawn(options);
      child.once('exit', () => {
        ourChildExited = true;
        startWinner(winnerListeningFor(t, args.pipe, winner));
      });
      return child;
    },
    // 第一次（L1/判死重试）管道上没人；我们的子进程真 exit 2 之后，赢家把管道监听起来——
    // `exit 2` 分支里那次 hello 等的是"赢家 listening 了"，因此必然拿到应答，回 L1 附着。
    hello: async () => {
      if (!ourChildExited) return null;
      winnerReady ??= await winnerListening;
      return winnerReady === null ? null : helloOnPipe(args.pipe);
    },
  });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, true, JSON.stringify(result.error ?? {}));
  assert.equal(result.mode, 'attach', `真 exit 2 → 回 L1 附着，实际 ${result.mode}`);
  assert.equal(result.attachedAfterExit2, true);
  assert.equal(result.pid, winner.pid);
  t.diagnostic(`真 exit 2：${elapsed}ms → attach pid=${result.pid}`);
  assert.ok(elapsed < 5_000, `必须靠 exit 事件当场回 L1，而不是 60s 超时（实际 ${elapsed}ms）`);
  assert.ok(env.now() < 1_000_000 + 60_000, '时钟没有跑到 60s');
});

test('lock: spawn exit 2 rejects missing/mismatched hello versions, non-running state, and health pid mismatch', async (t) => {
  if (!(await requiresNamedPipe())) return skipPipe(t);
  const paths = await lockDir(t);
  const discoveryFile = join(paths.directory, 'host-6666-bbbb2222.json');
  const fullWinner = helloResponse({ pid: 6666, state: 'running', discoveryFile });
  const { protocol: _omitProtocol, ...withoutProtocol } = fullWinner;
  const { devSessionModelVersion: _omitModel, ...withoutModel } = fullWinner;

  const rejectionCases = [
    {
      name: 'exit 2 missing protocol',
      reply: withoutProtocol,
      code: 'host/protocol-mismatch',
      reason: 'protocol-mismatch',
      field: 'protocol',
      value: null,
      expected: PROTOCOL_VERSION,
      messagePattern: /缺少 protocol/,
    },
    {
      name: 'exit 2 missing devSessionModelVersion',
      reply: withoutModel,
      code: 'host/protocol-mismatch',
      reason: 'dev-session-model-mismatch',
      field: 'devSessionModelVersion',
      value: null,
      expected: DEV_SESSION_MODEL_VERSION,
      messagePattern: /缺少 devSessionModelVersion/,
    },
    {
      name: 'exit 2 explicit devSessionModelVersion mismatch',
      reply: { ...fullWinner, devSessionModelVersion: 9 },
      code: 'host/protocol-mismatch',
      reason: 'dev-session-model-mismatch',
      field: 'devSessionModelVersion',
      value: 9,
      expected: DEV_SESSION_MODEL_VERSION,
      messagePattern: new RegExp(`9.*${DEV_SESSION_MODEL_VERSION}`),
    },
    {
      name: 'exit 2 explicit protocol mismatch',
      reply: { ...fullWinner, protocol: PROTOCOL_VERSION + 1 },
      code: 'host/protocol-mismatch',
      reason: 'protocol-mismatch',
      field: 'protocol',
      value: PROTOCOL_VERSION + 1,
      expected: PROTOCOL_VERSION,
      messagePattern: new RegExp(`${PROTOCOL_VERSION + 1}.*${PROTOCOL_VERSION}`),
    },
    {
      name: 'exit 2 non-running hello state after starting poll',
      reply: { ...fullWinner, state: 'starting' },
      code: 'host/already-running',
      reason: 'not-running',
    },
  ];

  for (const item of rejectionCases) {
    let spawned = 0;
    let probed = 0;
    let childExited = false;
    const server = await listenPipe({ pipePath: paths.pipe, answer: () => item.reply });
    try {
      const result = await acquireInstance({
        ...paths,
        hello: async (pipe) => (childExited ? helloOnPipe(pipe) : null),
        isProcessAlive: () => false,
        probeHealth: async () => { probed += 1; return { state: 'alive', pid: 6666 }; },
        readLock: async () => ({ value: undefined }),
        sleep: async () => {},
        spawn: () => {
          spawned += 1;
          const child = fakeChild({ exitCode: 2, exitDelayMs: 5 });
          child.once('exit', () => { childExited = true; });
          return child;
        },
        shellMode: 'never',
      });
      assert.equal(result.ok, false, `${item.name}: must reject instead of attach`);
      assert.equal(result.mode, undefined, item.name);
      assert.equal(result.error.code, item.code, item.name);
      assert.equal(result.error.details.reason, item.reason, item.name);
      if (item.field !== undefined) {
        assert.equal(result.error.details[item.field], item.value, item.name);
        assert.equal(result.error.details.expected, item.expected, item.name);
        assert.match(result.error.message, item.messagePattern, item.name);
      }
      assert.equal(probed, 0, `${item.name}: must not probe /health`);
      assert.equal(spawned, 1, `${item.name}: must not respawn`);
    } finally {
      await server.close();
    }
  }

  // exit 2 + /health pid 与 hello 矛盾 → 拒绝（host/already-running / health-pid-mismatch）。
  await writeFile(discoveryFile, JSON.stringify({ v: 1, pid: 6666, url: 'http://127.0.0.1:1', token: token43(12), protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION }));
  const healthServer = await listenPipe({ pipePath: paths.pipe, answer: () => fullWinner });
  try {
    let childExited = false;
    let probed = 0;
    const result = await acquireInstance({
      ...paths,
      hello: async (pipe) => (childExited ? helloOnPipe(pipe) : null),
      isProcessAlive: () => false,
      probeHealth: async () => { probed += 1; return { state: 'alive', pid: 9999 }; },
      readLock: async () => ({ value: undefined }),
      sleep: async () => {},
      spawn: () => {
        const child = fakeChild({ exitCode: 2, exitDelayMs: 5 });
        child.once('exit', () => { childExited = true; });
        return child;
      },
      shellMode: 'never',
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'host/already-running');
    assert.equal(result.error.details.reason, 'health-pid-mismatch');
    assert.ok(probed >= 1, 'exit 2 必须经 /health 校验后才能 attach');
  } finally {
    await healthServer.close();
  }
});

test('lock: spawn exit 2 goes back to L1 and attaches to the winner that is listening', async (t) => {
  // 最小口径（假子进程，不需要 spawn 权限）：`watched.exited` 真结算成 code 2 之后，启动器必须
  // 回 L1 发 hello，而那条 hello 必须打到**已经在 listening** 的真管道上并拿到应答。
  if (!(await requiresNamedPipe())) return skipPipe(t);
  const paths = await lockDir(t);
  const winner = { pid: 6666, state: 'running' };
  // 赢家先起手，但**在我们 spawn 之后**才 listening 完成：L1 与判死重试都还看不到它，
  // exit 2 分支那次 hello 等的是"listening 了"这个 Promise，于是必然拿到应答。
  let listening = null;
  const hellosBeforeListening = [];
  const result = await acquireInstance({
    ...paths,
    hello: async (pipe) => {
      if (listening === null || listening.done !== true) {
        hellosBeforeListening.push(1);
        return null;
      }
      return helloOnPipe(pipe);
    },
    isProcessAlive: () => false,
    probeHealth: async () => ({ state: 'unknown' }),
    readLock: async () => ({ value: undefined }),
    spawn: () => {
      listening = { done: false };
      void winnerListeningFor(t, paths.pipe, winner).then(() => { listening.done = true; });
      // 子进程 20ms 后真发 exit 2（走生产 settleProcess，不注入）；赢家彼时多半还没 listening。
      return fakeChild({ exitCode: 2, exitDelayMs: 20 });
    },
    shellMode: 'never',
  });
  assert.equal(result.ok, true, JSON.stringify(result.error ?? {}));
  assert.equal(result.mode, 'attach', `exit 2 → attach，实际 ${result.mode}`);
  assert.equal(result.attachedAfterExit2, true);
  assert.equal(result.pid, winner.pid);
  assert.ok(hellosBeforeListening.length >= 1, 'L1 那次 hello 确实发生在赢家 listening 之前');
});

/**
 * 真命名管道上的"赢家"：`listenPipe` 的 `listening` 事件到了才算就绪（等于生产的 `/health` 应了）。
 * 返回的 Promise 在监听完成时结算成那条管道的 close 句柄；用例结束后由 `t.after` 关掉。
 */
async function winnerListeningFor(t, pipe, answer) {
  const started = await listenPipe({ pipePath: pipe, answer: () => helloResponse(answer) });
  t.after(() => started.close());
  return started;
}

test('lock: a fake child process takes the real subscription path and reports exit 1', async (t) => {
  // 把"注入 settle"那条改成**真实订阅路径**：不注入 settle，走生产 `settleProcess` + `watchChild`，
  // 事件由假 ChildProcess 真发出（`exit` 事件在下一次宏任务里来，晚于组合根的订阅）。
  // 时钟跟着轮询走：生产 `settleProcess` 的 60s 额度按传入的 `now` 刻度计（契约的时间口径）。
  const env = fixture();
  const child = fakeChild({ exitCode: 1, exitDelayMs: 5 });
  // 订阅数在挂监听那一刻计数（event 触发后 once 订阅会自动移除，事后数 listenerCount 会受调度影响）。
  let exitSubscriptions = 0;
  let closeSubscriptions = 0;
  const once = child.once.bind(child);
  child.once = (event, listener) => {
    if (event === 'exit') exitSubscriptions += 1;
    if (event === 'close') closeSubscriptions += 1;
    return once(event, listener);
  };
  const result = await acquireInstance({
    ...(await takeoverForSpawn(t, { spawnUser: () => child })).args,
    now: env.now,
    sleep: async (ms) => { env.clock.advance(ms); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'host/start-failed');
  assert.equal(result.error.details.reason, 'exit-1');
  assert.equal(exitSubscriptions, 1, '只挂一份 exit 订阅：没有双重订阅');
  assert.equal(closeSubscriptions, 1, '只挂一份 close 订阅');
});

test('lock: a child that emits nothing exits 1 with the stderr tail on the real path', async (t) => {
  // 真 stderr 流（ps1 → stdout 管道）也不注入 settle：证明 `watchChild` 的 `data` 攒尾行在
  // 生产路径上可用，且 P12 只显示最后一行。
  if (!(await spawnUsable())) return skipSpawn(t);
  const { args } = await takeoverForSpawn(t, {
    spawnUser: buildHostSpawn({
      entry: ['-e', 'process.stderr.write("line one\\nline two: cannot bind COM3\\n"); process.exit(1)', '--'],
      spawn: (node, args_) => nodeSpawn(node, args_, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }),
    }),
  });
  const started = Date.now();
  const result = await acquireInstance(args);
  const elapsed = Date.now() - started;
  assert.equal(result.error.code, 'host/start-failed', `实际 ${JSON.stringify(result)}`);
  assert.match(result.error.message, /line two: cannot bind COM3$/, '尾行是倒数第一行，不是整段 stderr');
  t.diagnostic(`真 stderr 尾行：${elapsed}ms → ${result.error.message}`);
  assert.ok(elapsed < 5_000);
});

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
  return { devSessionId: id, role: CHANNEL_ROLE.SERIAL, projectKey: 'project-a', session, meta: { projectKey: 'project-a' } };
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

test('shutdown: S2 requires verified human capability, otherwise host/human-only', async () => {
  const env = fixture();
  const { shutdown, events } = shutdownFixture({ now: env.now });
  for (const kind of ['mcp', 'cli']) {
    const result = await shutdown.request({ kind, pid: 1 }, { reason: 'user' });
    assert.equal(result.ok, false, `${kind} 不许关主机`);
    assert.equal(result.error.code, 'host/human-only');
  }
  // 自报 kind:'shell' 没有验证后的能力，同样不能关主机（F1）。
  const selfReported = await shutdown.request({ kind: 'shell', pid: 1 }, { reason: 'user' });
  assert.equal(selfReported.ok, false, '仅自报 shell 必须被拒');
  assert.equal(selfReported.error.code, 'host/human-only');
  assert.equal(shutdown.stopping, false, '被拒的请求不许把主机推进 stopping');
  assert.equal(framesOf(events).length, 0);

  const accepted = await shutdown.request(ROOT_SHELL_IDENTITY, { reason: 'user' });
  assert.deepEqual(accepted, { ok: true, value: { accepted: true, total: 0 } });
  assert.equal(shutdown.stopping, true);
  const repeat = await shutdown.request(ROOT_SHELL_IDENTITY);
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
  await shutdown.request(ROOT_SHELL_IDENTITY, { reason: 'user' });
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

test('shutdown: 60s cap sends reason shutdown-timeout, keeps public states unchanged, audits abandoned', async () => {
  const env = fixture();
  // openedAt 更早的 stuck 排在关闭队列末尾：慢会话不挡住别的会话，最后 60s 预算由它耗尽。
  const stuck = sessionEntry({ id: 'stuck', openedAt: 10 });
  const quick = sessionEntry({ id: 'quick', openedAt: 20 });
  const { shutdown, events, audit, registry } = shutdownFixture({ entries: [stuck, quick], now: env.now });
  // 两个会话都真的卡死：close 永不返回。quick 先轮到，占掉整个 60s 预算；
  // 到点后 stuck 连尝试的机会都没有——最后一次 E2 是 done:0、total:2。
  stuck.session.close = () => new Promise(() => {});
  quick.session.close = () => new Promise(() => {});
  // 假钟：关闭卡在 60s 上限上，会话的公开状态不许被改写。
  const before = stuck.session.getInfo();
  const quickBefore = quick.session.getInfo();
  const accepted = await shutdown.request(ROOT_SHELL_IDENTITY, { reason: '用户关窗口' });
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
  assert.deepEqual(quick.session.getInfo(), quickBefore, '未关的每个会话公开状态都不动（也不发明 closing→error）');
  // 公开状态面也一样：只有 E2/E3 两种事件，没有任何 session.* 迁移。
  assert.deepEqual(
    [...new Set(events.frames.map((frame) => frame.type))].sort(),
    ['host.stopped', 'host.stopping'],
    '超时路径不许发 session.error / session.state 之类的迁移',
  );

  assert.deepEqual(dataOf(events, 'host.stopped').at(-1), { reason: 'shutdown-timeout' });
  assert.deepEqual(
    dataOf(events, 'host.stopping').at(-1),
    { done: 0, total: 2, failed: 0 },
    '未关会话数随最后一次 done/total/failed 给出（done 只数真关掉的）',
  );
  assert.equal(registry.size, 2, '两个会话都留在注册表里：超时不是"关掉"');
  assert.equal(audit.length, 2, '两个未关会话各一行 abandoned');
  assert.deepEqual(audit.map((row) => row.sessionId), ['quick', 'stuck']);
  for (const row of audit) {
    assert.deepEqual(row, {
      at: env.now(),
      sessionId: row.sessionId,
      sessionType: 'serial',
      project: 'project-a',
      action: 'host.shutdown',
      outcome: 'abandoned',
      code: null,
    }, '未关会话写一行 abandoned（带 sessionId、code:null）');
  }
});

test('shutdown: a stalled session is given the whole S4 window before being abandoned', async () => {
  // 评审 §3.5：上一条用例用假钟证明"到点就收"，这一条用**真实**时钟证明卡死的会话真的
  // 拿到了 60s 时间窗（不是 0ms 就被判超时），随后按 M10/N11 收尾。
  const entries = [];
  const stalled = sessionEntry({ id: 'stalled', openedAt: 10 });
  stalled.session.close = () => new Promise(() => {}); // 永不返回
  entries.push(stalled);
  const registry = new SessionRegistry();
  for (const entry of entries) registry.add(entry);
  const events = new HostEvents({ now: Date.now });
  // 时间窗口本单元内部是 60s：注入一个"只数预算、不提前返回"的 drain 观察者不现实，
  // 所以这里直接断言真实时长落在 60s 上限附近的下界上——它必须 ≥ 59s 才被判超时。
  const audit = [];
  const shutdown = createHostShutdown({
    registry,
    scope: GLOBAL_SCOPE,
    events,
    now: Date.now,
    warn: () => {},
    recordAbandoned: (row) => audit.push(row),
  });
  await shutdown.request(ROOT_SHELL_IDENTITY, { reason: 'user' });
  const started = Date.now();
  const result = await shutdown.run({}); // 真实 sleep
  const elapsed = Date.now() - started;
  assert.equal(result.reason, 'shutdown-timeout');
  assert.ok(elapsed >= 59_000, `卡死会话必须拿到完整的 S4 时间窗，实际 ${elapsed}ms`);
  assert.deepEqual(audit.map((row) => row.sessionId), ['stalled']);
  assert.equal(result.exitCode, 0, '到点仍 exit 0');
  assert.deepEqual(stalled.session.getInfo(), { id: 'stalled', state: 'open', openedAt: 10 }, '公开状态不动');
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
  await shutdown.request(ROOT_SHELL_IDENTITY, { reason: 'user' });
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
    // U10：本用例只看启动顺序（迁移 → 锁 → 路由），服务装配由 host-composition 把关，
    // 这里显式不要服务（`null` 是测试的明确选择，不是生产的默认占位）。
    services: null,
    migrate: async ({ dataDir }) => { order.push('migrate'); return { skipped: true, warnings: [], dataDir }; },
    launcherMigration: null,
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
  assert.equal(host.serial, null, '本用例显式不装配服务');
  assert.equal(host.audit.enabled, false, '审计留空占位');
  assert.equal(typeof host.server?.close, 'function', '管道服务器可关');
  assert.equal(typeof host.events.publish, 'function');
});

test('lock file: deleted on normal exit, kept on crash, always parseable JSON', async (t) => {
  // 正常退出：`createMainHost` 的收尾删锁与发现文件。
  const root = await mainRoot(t);
  const paths = resolveLockPaths({ directory: root.directory });
  const host = await createMainHost({
    ...root,
    shellMode: 'auto',
    migrate: async () => ({ skipped: true, warnings: [] }),
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: (await fakeHealth(t, { pid: process.pid })).url, close: async () => {} }),
    // 本用例只看锁文件；auto 的 ready 后起壳由 U40 的专门用例验证，这里给空实现避免真开窗口。
    spawnShell: async () => ({}),
    warn: () => {},
  });
  t.after(() => host.dispose());
  // 锁文件是事后线索：`{v,pid,pipe,discoveryFile,startedAt}`，任何时候都能解析。
  const lock = JSON.parse(readFileSync(paths.lockFile, 'utf8'));
  assert.deepEqual(Object.keys(lock).sort(), ['discoveryFile', 'pid', 'pipe', 'startedAt', 'v']);
  assert.equal(lock.v, 1);
  assert.equal(lock.pid, process.pid);
  assert.equal(lock.pipe, paths.pipe);
  assert.match(lock.discoveryFile, /host-\d+-[0-9a-z]+\.json$/, '线索里指向本进程那份发现文件');
  const result = await host.runShutdown(ROOT_SHELL_IDENTITY, { reason: 'user', sleep: async () => {} });
  assert.equal(result.exitCode, 0);
  assert.equal(existsSync(paths.lockFile), false, '正常退出删 host.lock.json');
  assert.equal(existsSync(lock.discoveryFile), false, '正常退出清发现文件');

  // 崩溃（没有走任何收尾）：锁文件留着，且仍是可解析的 JSON——下一任接管靠它判死。
  if (!(await spawnUsable())) return skipSpawn(t);
  const crashLock = join(root.directory, 'crash.lock.json');
  const script = `import { writeLockFile } from ${JSON.stringify(new URL('../app/lock.mjs', import.meta.url).href)};
await writeLockFile(${JSON.stringify(crashLock)}, { pid: process.pid, pipe: 'crash-pipe', discoveryFile: 'crash.json', startedAt: 1 });
process.exit(7);`;
  const child = nodeSpawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 7, '崩溃用例的子进程以非零码退出（没有执行收尾）');
  const crashed = JSON.parse(readFileSync(crashLock, 'utf8'));
  assert.equal(crashed.v, 1);
  assert.equal(crashed.pipe, 'crash-pipe');
  assert.notEqual(crashed.pid, process.pid, '锁里是崩溃进程自己的 pid');
  assert.equal(typeof crashed.startedAt, 'number');
  if (process.platform !== 'win32') {
    const { statSync } = await import('node:fs');
    assert.equal(statSync(crashLock).mode & 0o777, 0o600, '锁文件 0600（同发现文件）');
  }
});

test('shutdown: S4 sends host/stopped before closing sockets and exits 0', async (t) => {
  const root = await mainRoot(t);
  const paths = resolveLockPaths({ directory: root.directory });
  const host = await createMainHost({
    ...root,
    shellMode: 'auto',
    migrate: async () => ({ skipped: true, warnings: [] }),
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: (await fakeHealth(t, { pid: process.pid })).url, close: async () => {} }),
    // auto 的 ready 后起壳不由本用例负责（U40 专门用例覆盖），别真开窗口。
    spawnShell: async () => ({}),
    warn: () => {},
  });
  t.after(() => host.dispose());
  const emitted = [];
  const publish = host.events.publish.bind(host.events);
  // 记录"发 E3"与"关 socket"的先后：壳要靠 E3 关窗口（S5）。
  host.events.publish = (type, data) => { emitted.push(type); return publish(type, data); };
  const innerClose = host.server.close;
  let closedAt = null;
  host.server.close = async () => { closedAt = emitted.length; await innerClose(); };
  const result = await host.runShutdown(ROOT_SHELL_IDENTITY, { reason: 'user', sleep: async () => {} });
  assert.equal(result.exitCode, 0);
  assert.equal(emitted.at(-1), 'host.stopped', '先发 host.stopped');
  assert.equal(closedAt, emitted.length, '再关 socket');
  assert.equal(existsSync(paths.lockFile), false);
});

test('ready: waiting means hello running plus /health same pid and protocol', async (t) => {
  // L3/L4：ready 三证缺一不可——hello.state='running'、/health 报同一个 pid、protocol 相同。
  const root = await mkdtemp(join(tmpdir(), 'u5-ready-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const token = token43(11);
  const health = await fakeHealth(t, { pid: 2468 });
  const discoveryFile = join(root, 'host-2468-eeee5555.json');
  await writeFile(discoveryFile, JSON.stringify({ v: 1, pid: 2468, url: health.url, token, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION }));
  const hello = { pid: 2468, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION };
  const base = { url: health.url, discoveryFile, mustRegister: true, sleep: async () => {} };

  const ready = await waitForHost({ ...base, hello });
  assert.equal(ready.ok, true, '/health 同 pid + hello running + protocol 相同 → ready');
  assert.equal(ready.discovery.token, token);

  // 缺证 1：hello 还没说 running。
  const starting = await waitForHost({ ...base, hello: { ...hello, state: 'starting' } });
  assert.equal(starting.ok, false);
  assert.equal(starting.error.details.reason, 'not-running');

  // 缺证 2：protocol 不是启动器要的那一版。
  const mismatched = await waitForHost({ ...base, hello: { ...hello, protocol: PROTOCOL_VERSION + 1 } });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.error.code, 'host/protocol-mismatch');
  assert.equal(mismatched.error.details.reason, 'protocol-mismatch');

  // 缺证 2b：hello 缺少 protocol 或 devSessionModelVersion 与显式不匹配保持同一拒绝分类。
  const { protocol: _droppedProtocol, ...helloWithoutProtocol } = hello;
  const missingProtocol = await waitForHost({ ...base, hello: helloWithoutProtocol });
  assert.equal(missingProtocol.ok, false);
  assert.equal(missingProtocol.error.code, 'host/protocol-mismatch');
  assert.equal(missingProtocol.error.details.reason, 'protocol-mismatch');
  assert.equal(missingProtocol.error.details.protocol, null);
  assert.equal(missingProtocol.error.details.expected, PROTOCOL_VERSION);
  assert.match(missingProtocol.error.message, /缺少 protocol/);

  const { devSessionModelVersion: _droppedModel, ...helloWithoutModel } = hello;
  const missingModel = await waitForHost({ ...base, hello: helloWithoutModel });
  assert.equal(missingModel.ok, false);
  assert.equal(missingModel.error.code, 'host/protocol-mismatch');
  assert.equal(missingModel.error.details.reason, 'dev-session-model-mismatch');
  assert.equal(missingModel.error.details.devSessionModelVersion, null);
  assert.equal(missingModel.error.details.expected, DEV_SESSION_MODEL_VERSION);
  assert.match(missingModel.error.message, /缺少 devSessionModelVersion/);

  // 缺证 3：/health 报的是另一个 pid（两个主机，不是一个）。
  const healthOther = await fakeHealth(t, { pid: 9753 });
  const otherPid = await waitForHost({ ...base, url: healthOther.url, hello });
  assert.equal(otherPid.ok, false);
  assert.equal(otherPid.error.details.reason, 'pid-mismatch');
});

test('hello: missing or mismatched protocol/devSessionModelVersion are rejected with host/protocol-mismatch', async (t) => {
  const paths = await lockDir(t);
  const fullHello = helloResponse({ pid: 4321, state: 'running', discoveryFile: join(paths.directory, 'host-4321-aaaa1111.json') });
  const { protocol: _omitProtocol, ...withoutProtocol } = fullHello;
  const { devSessionModelVersion: _omitModel, ...withoutModel } = fullHello;
  const cases = [
    {
      name: 'missing protocol',
      reply: withoutProtocol,
      reason: 'protocol-mismatch',
      field: 'protocol',
      value: null,
      expected: PROTOCOL_VERSION,
      messagePattern: /缺少 protocol/,
    },
    {
      name: 'missing devSessionModelVersion',
      reply: withoutModel,
      reason: 'dev-session-model-mismatch',
      field: 'devSessionModelVersion',
      value: null,
      expected: DEV_SESSION_MODEL_VERSION,
      messagePattern: /缺少 devSessionModelVersion/,
    },
    {
      name: 'explicit protocol mismatch',
      reply: { ...fullHello, protocol: PROTOCOL_VERSION + 1 },
      reason: 'protocol-mismatch',
      field: 'protocol',
      value: PROTOCOL_VERSION + 1,
      expected: PROTOCOL_VERSION,
      messagePattern: new RegExp(`${PROTOCOL_VERSION + 1}.*${PROTOCOL_VERSION}`),
    },
    {
      name: 'explicit devSessionModelVersion mismatch',
      reply: { ...fullHello, devSessionModelVersion: DEV_SESSION_MODEL_VERSION + 1 },
      reason: 'dev-session-model-mismatch',
      field: 'devSessionModelVersion',
      value: DEV_SESSION_MODEL_VERSION + 1,
      expected: DEV_SESSION_MODEL_VERSION,
      messagePattern: new RegExp(`${DEV_SESSION_MODEL_VERSION + 1}.*${DEV_SESSION_MODEL_VERSION}`),
    },
  ];

  for (const item of cases) {
    let probed = 0;
    let spawned = 0;
    const result = await acquireInstance({
      ...paths,
      hello: async () => item.reply,
      probeHealth: async () => { probed += 1; return { state: 'alive', pid: 4321 }; },
      readLock: async () => ({ value: undefined }),
      sleep: async () => {},
      spawn: () => { spawned += 1; assert.fail(`${item.name}: must not spawn`); },
    });
    assert.equal(result.ok, false, `${item.name}: must reject`);
    assert.equal(result.error.code, 'host/protocol-mismatch', item.name);
    assert.equal(result.error.details.reason, item.reason, item.name);
    assert.equal(result.error.details[item.field], item.value, item.name);
    assert.equal(result.error.details.expected, item.expected, item.name);
    assert.equal(result.error.details.pid, 4321, item.name);
    assert.equal(result.error.details.pipe, paths.pipe, item.name);
    assert.match(result.error.message, item.messagePattern, item.name);
    assert.equal(probed, 0, `${item.name}: must reject before /health`);
    assert.equal(spawned, 0, `${item.name}: must not spawn`);
  }

  // starting 轮询转 running 时缺失字段同样拒绝（覆盖 evaluateAnswer 轮询路径）。
  let calls = 0;
  let probed = 0;
  let spawned = 0;
  const startingThenMissing = await acquireInstance({
    ...paths,
    hello: async () => {
      calls += 1;
      return calls === 1 ? { ...fullHello, state: 'starting' } : withoutModel;
    },
    probeHealth: async () => { probed += 1; return { state: 'alive', pid: 4321 }; },
    readLock: async () => ({ value: undefined }),
    sleep: async () => {},
    spawn: () => { spawned += 1; assert.fail('starting->missing must not spawn'); },
  });
  assert.equal(startingThenMissing.ok, false);
  assert.equal(startingThenMissing.error.code, 'host/protocol-mismatch');
  assert.equal(startingThenMissing.error.details.reason, 'dev-session-model-mismatch');
  assert.equal(startingThenMissing.error.details.devSessionModelVersion, null);
  assert.equal(startingThenMissing.error.details.expected, DEV_SESSION_MODEL_VERSION);
  assert.match(startingThenMissing.error.message, /缺少 devSessionModelVersion/);
  assert.equal(probed, 0);
  assert.equal(spawned, 0);
});

test('launch: discovery file carries the root token and a live /health', async (t) => {
  const root = await mainRoot(t);
  const paths = resolveLockPaths({ directory: root.directory });
  const token = token43(5);
  const host = await createMainHost({
    ...root,
    shellMode: 'never',
    migrate: async () => ({ skipped: true, warnings: [] }),
    launcherMigration: null,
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
  const waits = [];
  const missing = await waitForHost({
    url: health.url,
    hello,
    mustRegister: true,
    discoveryFile: join(root.directory, 'nope.json'),
    sleep: async (ms) => { waits.push(ms); },
  });
  assert.deepEqual(waits, [TIMEOUTS.DISCOVERY_REREAD_MS], '缺失时按契约重读一次，间隔 1s（不是零延迟的两次读）');
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'host/start-failed');
  assert.match(missing.error.message, /通告/);
});

test('launch: /health pid must match hello before the host is ready', async () => {
  const discovery = await mkdtemp(join(tmpdir(), 'u5-launch-')).then((dir) => join(dir, 'host.json'));
  try {
    const result = await waitForHost({
      url: 'http://127.0.0.1:1',
      hello: { pid: 101, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION },
      discoveryFile: discovery,
      sleep: async () => {},
      probeHealth: async () => ({ state: 'alive', pid: 202 }),
      readDiscovery: async () => ({ url: 'http://127.0.0.1:1', token: token43(9), pid: 202, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION }),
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
