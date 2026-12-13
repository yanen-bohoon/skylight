import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TIMEOUTS } from '../host/protocol.js';
import { createShellBridge, createCloseRouter, createShellHost, createWindowShow, eventsQuery, shellModeFrom, WINDOW_ROUTES } from '../shell/main.mjs';

/**
 * U24 冻结契约 a00db21：壳主进程（`shell/main.mjs`）的启动、去抖、事件查询串与关闭路由。
 *
 * 被测逻辑零打桩：启动序列走**真的** `app/lock.mjs` / `app/launch.mjs`（壳不许复制启动
 * 逻辑，测试也不许把它换成"看起来一样"的副本）；只换外部世界——管道 hello、/health、窗口
 * 与时钟是假的，发现文件是真文件（真的 `readDiscovery` 去读）。
 */

const token43 = (seed = 1) => Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + seed) & 0xff))
  .toString('base64url');

/** 假钟：30s / 60s 必须毫秒级跑完。 */
function fakeClock(start = 1_000_000) {
  const state = { at: start };
  return {
    now: () => state.at,
    advance(ms) { state.at += Math.max(0, ms); },
    sleep: async (ms) => { state.at += Math.max(0, ms); },
  };
}

/** 按 §4.1 作答的 /health：`{ok:true, pid}`。 */
const healthAlive = () => async () => ({ state: 'alive', pid: 4242 });

/** 一份真落盘的发现文件（§3.7 `host-<pid>-<token8>.json`），只写一次。 */
const DISCOVERY_DIR = mkdtempSync(join(tmpdir(), 'u24-shell-'));
const DISCOVERY_FILE = join(DISCOVERY_DIR, 'host-4242-abc.json');
writeFileSync(DISCOVERY_FILE, JSON.stringify({ v: 1, url: 'http://127.0.0.1:4711', token: token43() }), 'utf8');

/** 真 `app/lock.mjs` 的 L1：管道上有一个说 running 的主机。 */
const helloRunning = async () => ({
  v: 1, op: 'hello', ok: true, pid: 4242, state: 'running', protocol: 2, startedAt: 1, discoveryFile: DISCOVERY_FILE,
});

function shellHost(overrides = {}) {
  const clock = fakeClock();
  const spawnShell = [];
  const host = createShellHost({
    now: clock.now,
    sleep: clock.sleep,
    pipe: '\\\\.\\pipe\\u24-test',
    lockFile: join(DISCOVERY_DIR, 'host.lock.json'),
    hello: helloRunning,
    readLock: async () => ({ value: undefined }),
    probeHealth: healthAlive(),
    spawnShell: async (options) => {
      spawnShell.push(options);
      const window = { options, shown: 0, show() { this.shown += 1; }, close() {}, isAlive: () => true };
      return window;
    },
    warn: () => {},
    ...overrides,
  });
  return { clock, spawnShell, host };
}

test('launch: --shell=never never spawns a shell, --shell=auto spawns once after ready', async () => {
  // 只认两个值（§4.3「只认一个壳开关」）：别的一律装配期报错，不静默当成 auto。
  assert.equal(shellModeFrom(['electron', '.']), 'auto', '默认 auto（§4.3 末句）');
  assert.equal(shellModeFrom(['electron', '.', '--shell=never']), 'never');
  assert.throws(() => shellModeFrom(['electron', '.', '--shell=sometimes']), /--shell=never\|auto/);

  const never = shellHost({ argv: ['electron', '.', '--shell=never'] });
  const neverRun = await never.host.launch();
  assert.equal(neverRun.ok, true);
  assert.equal(neverRun.mode, 'attach', '主机已在跑：附着，不启动第二个（L1）');
  assert.equal(never.spawnShell.length, 0, '--shell=never 永不 spawn 壳（§4.3）');
  assert.equal(never.host.shellState().attached, false);

  const auto = shellHost({ argv: ['electron', '.', '--shell=auto'] });
  const autoRun = await auto.host.launch();
  assert.equal(autoRun.ok, true);
  assert.equal(auto.spawnShell.length, 1, '--shell=auto：主机 ready 之后 spawn 一次（§4.3 M7）');
  // 壳拉主机必须写 `--shell=never`（§4.3 L3），否则主机 ready 后会自己再 spawn 一个壳。
  assert.equal(auto.spawnShell[0].shellMode, 'never', '壳用 --shell=never 拉主机，避免双壳');
  assert.equal(auto.host.shellState().attached, true);
  assert.equal(auto.host.shellState().pid, 4242, 'shell.pid 是主机 pid（§4.3 host/shell{attached,pid,windowOpen}）');

  const again = await auto.host.launch();
  assert.equal(again.ok, true);
  assert.equal(again.mode, 'attach');
  assert.equal(auto.spawnShell.length, 1, 'shell.attached=true 时跳过（§4.3）');

  // 第二个调用者（agent 代理 / CLI）在**新的**主进程里起壳时，主机报 shell.attached=true：
  // 这时绝不 spawn 第二个壳（§4.3 M7）。
  const unattached = shellHost({ argv: ['agent', '--shell=auto'] });
  unattached.host.setHostShellState({ attached: true, pid: 4242, windowOpen: true });
  const skipped = await unattached.host.launch();
  assert.equal(skipped.ok, true);
  assert.equal(skipped.shell, 'skipped', 'shell.attached=true 时跳过（§4.3）');
  assert.equal(unattached.spawnShell.length, 0);

  const open = shellHost({ argv: ['agent', '--shell=auto'] });
  open.host.setHostShellState({ attached: false, pid: 4242, windowOpen: true });
  const windowed = await open.host.launch();
  // `windowOpen` 是壳**报给**主机的状态：拿它判"窗口已开"会让每个新主进程都以为已有窗口，
  // 一个窗口都起不来。所以这里必须 spawn 一次，而不是被 `windowOpen:true` 骗过去。
  assert.equal(windowed.shell, 'spawned', 'windowOpen 是壳报的，不是开窗的依据');
  assert.equal(open.spawnShell.length, 1);
});

test('launch: window.show within 30s returns spawned false', async () => {
  const clock = fakeClock();
  const calls = [];
  const windowShow = createWindowShow({
    now: clock.now,
    sleep: clock.sleep,
    shellState: () => ({ attached: false, pid: null, windowOpen: false }),
    spawnShell: async () => {
      calls.push(clock.now());
      return { window: {}, show() {}, close() {}, isAlive: () => true };
    },
    warn: () => {},
  });

  const first = await windowShow.show();
  assert.equal(first.ok, true);
  assert.equal(first.value.spawned, true, '首次调用 spawn 一次');
  assert.equal(calls.length, 1);
  assert.equal(TIMEOUTS.WINDOW_SPAWN_DEBOUNCE_MS, 30_000, '去抖时长逐字来自 host/protocol.js');

  clock.advance(1_000);
  const soon = await windowShow.show();
  assert.equal(soon.value.spawned, false, '30s 内只回 spawned:false（§4.3 去抖）');
  assert.equal(soon.value.open, undefined, '回的是 host/shell{attached,pid,windowOpen}，没有第二个状态字段');
  while (clock.now() - calls[0] < 29_000) {
    clock.advance(1_000);
    assert.equal((await windowShow.show()).value.spawned, false, '整个 30s 窗口里一直是 false');
  }
  assert.equal(calls.length, 1);

  clock.advance(1_500);
  assert.equal((await windowShow.show()).value.spawned, true, '超过 30s 才允许再 spawn 一次');
  assert.equal(calls.length, 2);

  // 已 attached：不 spawn，只回 `{open,spawned,attached}`（主机不遥控窗口）。
  const attached = createWindowShow({
    now: clock.now,
    shellState: () => ({ attached: true, pid: 7, windowOpen: true }),
    spawnShell: async () => { throw new Error('attached 时不许 spawn 壳'); },
    warn: () => {},
  });
  const answer = await attached.show();
  assert.equal(answer.value.spawned, false);
  assert.equal(answer.value.attached, true);

  // spawn 失败 → `host/shell-failed`（§4.3 表末行），不是静默的 spawned:false。
  const failed = await createWindowShow({
    now: clock.now,
    shellState: () => ({ attached: false, pid: null, windowOpen: false }),
    spawnShell: async () => { throw new Error('no electron here'); },
    warn: () => {},
  }).show();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'host/shell-failed');

  // 走完整启动序列：窗口确实被建出来（假 BrowserWindow 记到 created 里）。
  const windows = [];
  const host = shellHost({
    argv: ['electron', '.', '--shell=auto'],
    spawnShell: async (options) => {
      const window = { options, shown: 0, show() { this.shown += 1; }, close() {}, isAlive: () => true };
      windows.push(window);
      return window;
    },
  });
  await host.host.launch();
  assert.equal(windows.length, 1);
  assert.equal(windows[0].shown, 1, '开窗之后置前一次');
});

test('events: shellPid and window are sent in the /events query', async () => {
  const live = { attached: true, pid: 8123, windowOpen: true };
  assert.deepEqual(
    eventsQuery({ shellState: () => live }),
    { shellPid: 8123, window: 'open' },
    '§4.1：`?shellPid=<pid>&window=open|hidden`',
  );
  live.windowOpen = false;
  assert.equal(eventsQuery({ shellState: () => live }).window, 'hidden');

  // 桥接只看 `{url, token}` 与 `(...query)`：把壳带过来的这三个键原样转给 `shell/bridge.mjs`。
  const seen = [];
  const bridge = {
    connect: () => ({
      rpc: async () => ({ ok: true, value: null }),
      events: (options) => { seen.push(options); return { socket: {} }; },
      stream: () => ({ socket: {} }),
    }),
  };
  const kernel = createShellBridge({ bridge, url: 'http://127.0.0.1:4711', token: token43() });
  const seam = kernel.connect({ url: 'http://127.0.0.1:4711', token: token43() });
  seam.events({ since: 0, query: eventsQuery({ shellState: () => ({ attached: true, pid: 4711, windowOpen: true }) }) });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].query, { shellPid: 4711, window: 'open' }, '查询串带着 shellPid 与 window 进桥接');
  assert.equal(seen[0].since, 0, '首次订阅从 since=0 开始（§4.8 启动序列第 5 步）');
});

test('close: window x routes to P6, never kills the process silently', async () => {
  // 无 agent 在用时直接关（§4.3 S1）：主进程不拦，也不去关主机——主机是独立进程。
  const idle = createCloseRouter({
    agentSessions: async () => 0,
    askNative: () => { throw new Error('无 agent 时不许弹窗'); },
    shutdownHost: async () => { throw new Error('无 agent 时不许关主机'); },
    warn: () => {},
  });
  assert.equal(await idle.route(), 'close');

  const asks = [];
  const choices = [];
  const busy = createCloseRouter({
    agentSessions: async () => 2,
    askNative: async (ask) => { asks.push(ask); return choices.shift(); },
    shutdownHost: async () => ({ ok: true, value: {} }),
    warn: () => {},
  });
  choices.push('cancel');
  assert.equal(await busy.route(), 'cancel', '有 agent 在用时三选一（§4.3 S1）');
  assert.deepEqual(asks[0].choiceSet, ['minimize', 'shutdown', 'cancel']);

  choices.push('minimize');
  assert.equal(await busy.route(), 'minimize', '收起：不改主机状态');

  // 人选了"连主机一起关"才进 S2 的前一步：U29 起这一步是渲染层的同一个 P6 确认，
  // 路由器只把决定交出去（不在这里卖 `client.kind`，也不在这里发 host.shutdown）。
  const shutdowns = [];
  const killing = createCloseRouter({
    agentSessions: async () => 1,
    askNative: async () => 'shutdown',
    shutdownHost: async (request) => { shutdowns.push(request); return true; },
    warn: () => {},
  });
  assert.equal(await killing.route(), 'shutdown');
  assert.deepEqual(shutdowns[0], { entry: 'window-close' }, '窗口 × 的「一起关」交给渲染层的 P6（与 ⏻ 同一个确认）');

  // 绝不静默杀进程：路由表里没有 kill 这种出口，壳里也没有任何杀进程的调用。
  const source = readFileSync(new URL('../shell/main.mjs', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/process\.kill\(/.test(source), 'shell/main.mjs must never kill a process');
  assert.ok(!/\.kill\s*\(/.test(source), 'no child.kill(): the host closes through host.shutdown, not a signal');
  assert.ok(!/taskkill|SIGKILL|SIGTERM/i.test(source), 'no platform kill command inside the shell');
  assert.deepEqual([...new Set(Object.values(WINDOW_ROUTES))].sort(), ['cancel', 'close', 'minimize', 'shutdown']);
});
