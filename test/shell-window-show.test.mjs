import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TIMEOUTS } from '../host/protocol.js';
import { createMainHost, spawnShellProcess, PRODUCT_SHELL_EXECUTABLE } from '../app/main.mjs';
import { buildHostSpawn } from '../app/lock.mjs';

/**
 * U40：主机侧的 `--shell=auto` 接线与 `host.window.show`（§4.3 M7、§4.4 A）。
 *
 * 这里走**真实的** `createMainHost`：锁、发现文件、动作分发、30s 去抖与失败码都是生产实现；
 * 只换外部世界（HTTP 服务器、壳状态、spawn、时钟）。壳状态用真实 `host.status` 的
 * `host.shell` 三字段形状，所以断言的是主机真正读到的那个来源。
 */

function fakeClock(start = 1_000_000) {
  const state = { at: start };
  return {
    now: () => state.at,
    advance(ms) { state.at += Math.max(0, ms); },
  };
}

/** 只回答 `bindings.hostStatus` 的 HTTP 服务器替身：`shell` 三字段由一个可变对象提供。 */
function fakeServer(shellState) {
  return () => ({
    bindings: {
      hostStatus: () => ({
        state: 'running',
        pid: process.pid,
        startedAt: 1,
        version: '0.0.0-u40',
        shell: { ...shellState() },
      }),
    },
    attach() {},
    async listen() { return 0; },
    url: 'http://127.0.0.1:1',
    async close() {},
  });
}

async function startHost(t, {
  shellMode = 'auto',
  shellState = () => ({ attached: false, pid: null, windowOpen: false }),
  spawnShell,
  env = {},
  now = Date.now,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'u40-window-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const spawns = [];
  const host = await createMainHost({
    directory: root,
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
    shellMode,
    env,
    now,
    services: null,
    migrate: async () => ({ skipped: true, warnings: [] }),
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    createServer: fakeServer(shellState),
    spawnShell: spawnShell ?? (async (options) => { spawns.push(options); return {}; }),
    warn: () => {},
  });
  t.after(() => host.dispose());
  return { host, spawns, root };
}

const dispatch = (host, action) => host.dispatcher.dispatch(
  { action, params: {}, client: { kind: 'shell' } },
  { token: host.token },
);

test('auto: 主机 ready 后 spawn 壳一次；30s 内去抖；attached 时跳过', async (t) => {
  const clock = fakeClock();
  const shell = { attached: false, pid: null, windowOpen: false };
  const { host, spawns } = await startHost(t, { now: clock.now, shellState: () => shell });

  // ready 之后那一次：spawned:true。`shellLaunch` 是组合根留下的、测试可等的那个 promise。
  const launched = await host.shellLaunch;
  assert.equal(launched.ok, true);
  assert.equal(launched.value.spawned, true, '首次 spawn 成功必须回 spawned:true');
  assert.equal(spawns.length, 1, 'ready 后只 spawn 一次（§4.3 M7）');

  // 30s 内：不再 spawn。
  const soon = await dispatch(host, 'host.window.show');
  assert.equal(soon.ok, true);
  assert.equal(soon.value.spawned, false, '30s 内重复调用只回 spawned:false（去抖）');
  assert.equal(soon.value.attached, false);
  // §4.4 A 返回列的字面语义：去抖期只是 `spawned:false`，`open` 仍为 true（§4.3 只钉 spawned）。
  assert.equal(soon.value.open, true, '§4.4 A：去抖期 open 仍为 true');
  assert.equal(spawns.length, 1);

  // 30s 边界：`at - lastSpawnAt < 30s` 才是去抖窗口；满 30s 起允许再 spawn（与 U24 相同口径）。
  clock.advance(TIMEOUTS.WINDOW_SPAWN_DEBOUNCE_MS - 1);
  assert.equal((await dispatch(host, 'host.window.show')).value.spawned, false, '29.999s 仍在窗口内');
  clock.advance(1);
  const later = await dispatch(host, 'host.window.show');
  assert.equal(later.value.spawned, true, '满 30s 允许再 spawn 一次');
  assert.equal(spawns.length, 2);

  // 已 attached：不 spawn，回 `{open:true,spawned:false,attached:true}`（壳自己置前）。
  clock.advance(TIMEOUTS.WINDOW_SPAWN_DEBOUNCE_MS + 1);
  Object.assign(shell, { attached: true, pid: 4321, windowOpen: true });
  const attached = await dispatch(host, 'host.window.show');
  assert.equal(attached.ok, true);
  assert.deepEqual(
    { open: attached.value.open, spawned: attached.value.spawned, attached: attached.value.attached },
    { open: true, spawned: false, attached: true },
  );
  assert.equal(spawns.length, 2, 'attached 时绝不再 spawn');
});

test('auto: 已 attached 或 windowOpen 的主机在 ready 时跳过 spawn', async (t) => {
  for (const shell of [
    { attached: true, pid: 11, windowOpen: true },
    // 契约的跳过条件是 attached **或** windowOpen；只有 windowOpen 也不许再拉一个壳。
    { attached: false, pid: null, windowOpen: true },
  ]) {
    const { host, spawns } = await startHost(t, { shellState: () => shell });
    const launched = await host.shellLaunch;
    assert.equal(launched.ok, true);
    assert.equal(launched.value.spawned, false, `${JSON.stringify(shell)} 必须跳过`);
    assert.equal(spawns.length, 0);
    await host.dispose();
  }
});

test('auto: spawn 失败 → host/shell-failed（不是静默的 spawned:false）', async (t) => {
  const clock = fakeClock();
  let attempts = 0;
  const { host } = await startHost(t, {
    now: clock.now,
    spawnShell: async () => { attempts += 1; throw new Error('no electron here'); },
  });

  const launched = await host.shellLaunch;
  assert.equal(launched.ok, false, 'ready 后那一次失败要如实带错误信封');
  assert.equal(launched.error.code, 'host/shell-failed');
  assert.equal(attempts, 1);

  // 失败也算一次 spawn：30s 内不重试，过了窗口再点才允许再试一次。
  assert.equal((await dispatch(host, 'host.window.show')).value.spawned, false);
  assert.equal(attempts, 1, '去抖期不重试刚失败的拉起');
  clock.advance(TIMEOUTS.WINDOW_SPAWN_DEBOUNCE_MS + 1);
  const failed = await dispatch(host, 'host.window.show');
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'host/shell-failed', 'spawn 失败 → host/shell-failed（§4.4 A）');
  assert.equal(attempts, 2);
});

test('never: --shell=never 不 spawn，host.window.show 保持 host/internal', async (t) => {
  const { host, spawns } = await startHost(t, {
    shellMode: 'never',
    spawnShell: () => assert.fail('--shell=never 不许起壳'),
  });
  assert.equal(host.shellLaunch, null, 'never 没有 ready 后那一次');
  const answer = await dispatch(host, 'host.window.show');
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, 'host/internal', '没有起窗能力 → host/internal（现状语义）');
  assert.equal(spawns.length, 0);
});

test('auto: IO_WORKBENCH_SHELL_SPAWN=never 让自动化跑测试时不起真窗口', async (t) => {
  const { host, spawns } = await startHost(t, {
    env: { IO_WORKBENCH_SHELL_SPAWN: 'never' },
    spawnShell: () => assert.fail('自动化开关打开时不许起壳'),
  });
  assert.equal(host.shellLaunch, null);
  assert.equal((await dispatch(host, 'host.window.show')).error.code, 'host/internal');
  assert.equal(spawns.length, 0);
});

test('host.status: shell 三字段来自 /events 的壳自报（attached/windowOpen）', async (t) => {
  const { host } = await startHost(t, {
    shellMode: 'never',
    shellState: () => ({ attached: true, pid: 9876, windowOpen: true }),
  });
  const answer = await dispatch(host, 'host.status');
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.value.host.shell, { attached: true, pid: 9876, windowOpen: true });
});

test('spawn: 壳里拉主机带 ELECTRON_RUN_AS_NODE=1，普通 node 路径与 U39 逐字一致', () => {
  const seen = [];
  const spawn = buildHostSpawn({
    entry: 'C:\\install\\app\\main.mjs',
    node: 'C:\\install\\electron.exe',
    electronRunAsNode: true,
    spawn: (exec, args, options) => { seen.push({ exec, args, options }); return { pid: 1 }; },
  });
  const callerEnv = { PATH: 'C:\\Windows' };
  spawn({ shellMode: 'never', cwd: 'C:\\install', env: callerEnv });
  assert.equal(seen[0].exec, 'C:\\install\\electron.exe', '壳里用 electron.exe 跑主机');
  assert.equal(seen[0].options.env.ELECTRON_RUN_AS_NODE, '1', '按 Node 跑，不是第二个 Electron 应用');
  assert.equal(callerEnv.ELECTRON_RUN_AS_NODE, undefined, '不改写调用方的 env 对象');
  assert.deepEqual(seen[0].args, ['C:\\install\\app\\main.mjs', '--shell=never']);

  // 普通 node（代理/CLI 路径）：没有开关，参数与 U39 完全一致。
  const plain = buildHostSpawn({
    entry: 'C:\\install\\app\\main.mjs',
    node: 'C:\\node\\node.exe',
    electronRunAsNode: false,
    spawn: (exec, args, options) => { seen.push({ exec, args, options }); return { pid: 2 }; },
  });
  const plainEnv = { PATH: 'C:\\Windows' };
  plain({ shellMode: 'auto', cwd: 'C:\\install', env: plainEnv });
  assert.equal(seen[1].exec, 'C:\\node\\node.exe');
  assert.equal(seen[1].options.env, plainEnv, '普通 node 路径原样使用调用方 env');
  assert.equal(seen[1].options.env.ELECTRON_RUN_AS_NODE, undefined);
});


test('product layout: spawnShellProcess 直接启动安装根 明窗.exe，detached/无控制台/等 spawn', async () => {
  const seen = [];
  let spawnEvent = null;
  let unrefed = false;
  const fakeSpawn = (command, args, options) => {
    seen.push({ command, args, options });
    return {
      once(event, handler) {
        if (event === 'spawn') spawnEvent = handler;
      },
      unref() { unrefed = true; },
    };
  };
  const env = { PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' };
  const pending = spawnShellProcess({ spawn: fakeSpawn, env, exists: () => true });
  // spawn 事件到达前不能 resolve：主机必须等系统真的接受了这次启动。
  let settled = false;
  pending.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'spawn 事件前仍应等待');
  assert.equal(typeof spawnEvent, 'function');
  spawnEvent();
  await pending;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, PRODUCT_SHELL_EXECUTABLE);
  assert.ok(seen[0].command.endsWith('明窗.exe'), '应指向 app/ 的兄弟目录 明窗.exe');
  assert.deepEqual(seen[0].args, [], '产品布局不需要 electron 入口脚本参数');
  assert.equal(seen[0].options.detached, true);
  assert.equal(seen[0].options.stdio, 'ignore');
  assert.equal(seen[0].options.windowsHide, true, '产品壳无控制台');
  assert.equal(seen[0].options.env.ELECTRON_RUN_AS_NODE, undefined, '不把 Electron 的 Node 模式传给 Rune');
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1', '不改写调用方 env');
  assert.equal(unrefed, true);
});

test('product layout: spawn 失败要 reject（ENOENT/EACCES 不被吞成 spawned:true）', async () => {
  const fakeSpawn = () => ({
    once(event, handler) {
      if (event === 'error') setImmediate(() => handler(new Error('ENOENT')));
    },
    unref() {},
  });
  await assert.rejects(
    () => spawnShellProcess({ spawn: fakeSpawn, env: {}, exists: () => true }),
    /ENOENT/,
  );
});

test('dev layout: 无 明窗.exe 时保留 Electron 入口脚本回退；显式 executable 同旧路径', async () => {
  const seen = [];
  const fakeSpawn = (command, args, options) => {
    seen.push({ command, args, options });
    return {
      once(event, handler) { if (event === 'spawn') setImmediate(handler); },
      unref() {},
    };
  };
  await spawnShellProcess({ spawn: fakeSpawn, env: {}, executable: 'C:\\dev\\electron.exe', exists: () => false });
  assert.equal(seen[0].command, 'C:\\dev\\electron.exe');
  assert.equal(seen[0].args.length, 2);
  assert.ok(seen[0].args[0].endsWith('shell\\main.mjs') || seen[0].args[0].endsWith('shell/main.mjs'));
  assert.equal(seen[0].args[1], '--shell=auto');
  assert.equal(seen[0].options.windowsHide, undefined, '开发 Electron 路径保持原参数形状');
});
