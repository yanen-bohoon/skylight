import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLIENT_REGIONS } from '../scripts/build-client.mjs';
import {
  CLIENT_BUILD_TIMEOUT_MS,
  clientBuildCommand,
  createDevHotReload,
  devHotReloadEnabled,
  devHotReloadTargets,
  runClientBuild,
  startDevHotReload,
} from '../shell/dev-hot-reload.mjs';

/**
 * item 82：开发期热加载的启用条件、监听集、防抖重建、构建超时与刷新边界。
 *
 * 这里只换外部世界（fs.watch / 子进程 / 窗口 / 时钟走注入），watcher 的判定逻辑不复制：
 * 真跑一次 `npm run dev` 的窗口级验收由任务报告里的实机记录承担。
 */

const tick = (ms = 120) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await tick(10);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

/** 假 fs.watch：每个 target 一个可触发的句柄，close() 记在 closed 上。 */
function fakeWatch() {
  const handles = [];
  const watch = (target, options, listener) => {
    const handle = new EventEmitter();
    handle.target = target;
    handle.options = options;
    handle.listener = listener;
    handle.closed = false;
    handle.close = () => { handle.closed = true; };
    handles.push(handle);
    return handle;
  };
  return { watch, handles };
}

/** 假壳窗口：形状与 `shell/main.mjs` 的 `shell.window()` 一致（外层 isAlive + 内层 webContents）。 */
function liveWindow({ destroyed = false } = {}) {
  const state = { reloads: 0 };
  const value = {
    window: {
      webContents: {
        isDestroyed: () => destroyed,
        reloadIgnoringCache: () => { state.reloads += 1; },
      },
    },
  };
  return { state, value };
}

function hotReload(overrides = {}) {
  const fake = fakeWatch();
  const logs = [];
  const warns = [];
  const dev = createDevHotReload({
    root: path.resolve('dev-hot-reload-test-repo'),
    watch: fake.watch,
    debounceMs: 10,
    resolveWindow: () => null,
    build: async () => ({ ok: true, stdout: 'client.js rebuilt: lib/i18n' }),
    log: (message) => logs.push(message),
    warn: (message) => warns.push(message),
    ...overrides,
  });
  return { fake, logs, warns, dev };
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = 0;
  child.kill = () => { child.killed += 1; };
  return child;
}

test('dev-hot-reload: 只有未打包且带 --dev 才启用', () => {
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs', '--dev'], isPackaged: false }), true);
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs', '--dev'], isPackaged: true }), false);
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs'], isPackaged: false }), false);
  // 假 electron / 未提供 isPackaged 不启用：缺省不能当成"开发版"。
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs', '--dev'] }), false);
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs', '--dev'], isPackaged: undefined }), false);
});

test('dev-hot-reload: 监听 client-src/ 递归与全部构建输入文件', () => {
  const root = path.resolve('repo-root');
  const targets = devHotReloadTargets(root);
  const relative = targets.files.map((file) => path.relative(root, file).split(path.sep).join('/'));

  assert.equal(targets.directories.length, 1);
  assert.equal(path.basename(targets.directories[0]), 'client-src');
  for (const required of [
    'shell/window.html',
    'shell/theme.js',
    'shell/host.mjs',
    'shell/tokens.mjs',
    'host/stream-paths.js',
    'host/protocol.js',
    'host/terminal-keys.js',
    'host/project-scope.js',
  ]) {
    assert.ok(relative.includes(required), `监听集缺少构建输入 ${required}：${relative.join(', ')}`);
  }
  const regionInputs = CLIENT_REGIONS
    .map((region) => region.file)
    .filter((file) => !file.startsWith('client-src/'));
  assert.ok(regionInputs.length >= 5, 'CLIENT_REGIONS 里应当有 client-src 之外的构建输入');
  for (const file of regionInputs) {
    assert.ok(relative.includes(file), `CLIENT_REGIONS 的 ${file} 没被监听`);
  }
  assert.equal(new Set(relative).size, relative.length, '监听文件不重复');

  const { fake, dev } = hotReload({ root });
  assert.equal(fake.handles.length, 1 + targets.files.length, '一条目录 + 全部源文件');
  assert.deepEqual(fake.handles[0].options, { recursive: true }, 'client-src 必须递归');
  for (const handle of fake.handles.slice(1)) {
    assert.equal(handle.options.recursive, undefined, '单文件监听不带 recursive');
  }
  dev.close();
});

test('dev-hot-reload: 同一轮多个事件只重建一次，成功后刷新窗口，close 释放全部 watcher', async () => {
  const live = liveWindow();
  const builds = [];
  const { fake, dev } = hotReload({
    resolveWindow: () => live.value,
    build: async () => {
      builds.push(1);
      return { ok: true, stdout: 'client.js rebuilt: lib/i18n' };
    },
  });

  // 一次保存常同时报 rename + change；连打三个文件也只算一轮。
  fake.handles[0].listener('rename', 'ui/panel.js');
  fake.handles[0].listener('change', 'ui/panel.js');
  fake.handles[1].listener('change', 'window.html');
  await tick();

  assert.equal(builds.length, 1, '防抖后只构建一次');
  assert.equal(live.state.reloads, 1, '构建成功后刷新一次');
  assert.ok(fake.handles.every((handle) => handle.closed === false));

  dev.close();
  assert.ok(fake.handles.every((handle) => handle.closed === true), 'close() 关闭每一条 watcher');
});

test('dev-hot-reload: 构建失败只打印错误，不刷新窗口', async () => {
  const live = liveWindow();
  const { fake, warns, dev } = hotReload({
    resolveWindow: () => live.value,
    build: async () => ({ ok: false, code: 1, stderr: 'seam violation: ui/panel reads hand-written name' }),
  });

  fake.handles[0].listener('change', 'ui/panel.js');
  await tick();

  assert.equal(live.state.reloads, 0, '构建失败不许刷新');
  assert.ok(
    warns.some((message) => message.includes('构建失败') && message.includes('seam violation')),
    `失败原因必须可见：${warns.join(' / ')}`,
  );
  dev.close();
});

test('dev-hot-reload: 窗口已关或 webContents 已销毁时跳过刷新且不抛', async () => {
  const destroyed = hotReload({
    resolveWindow: () => ({
      window: { webContents: { isDestroyed: () => true, reloadIgnoringCache: () => { throw new Error('must not reload'); } } },
    }),
  });
  destroyed.fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await tick();
  assert.ok(destroyed.logs.some((message) => message.includes('跳过刷新')), destroyed.logs.join(' / '));
  destroyed.dev.close();

  const gone = hotReload({ resolveWindow: () => null });
  gone.fake.handles[0].listener('change', 'shell/host.mjs');
  await tick();
  assert.ok(gone.logs.some((message) => message.includes('跳过刷新')), gone.logs.join(' / '));
  gone.dev.close();
});

test('dev-hot-reload: wrapper isAlive() === false 时跳过刷新', async () => {
  const { fake, logs, dev } = hotReload({
    resolveWindow: () => ({
      isAlive: () => false,
      window: {
        webContents: {
          isDestroyed: () => false,
          reloadIgnoringCache: () => { throw new Error('must not reload'); },
        },
      },
    }),
  });
  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await tick();
  assert.ok(logs.some((message) => message.includes('跳过刷新')), logs.join(' / '));
  dev.close();
});

test('dev-hot-reload: resolveWindow 抛错只警告不炸', async () => {
  const { fake, warns, dev } = hotReload({
    resolveWindow: () => { throw new Error('窗口句柄已失效'); },
  });
  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await tick();
  assert.ok(
    warns.some((message) => message.includes('取窗口失败') && message.includes('窗口句柄已失效')),
    warns.join(' / '),
  );
  dev.close();
});

test('dev-hot-reload: reloadIgnoringCache 抛错只警告不炸', async () => {
  const { fake, warns, dev } = hotReload({
    resolveWindow: () => ({
      window: {
        webContents: {
          isDestroyed: () => false,
          reloadIgnoringCache: () => { throw new Error('reload boom'); },
        },
      },
    }),
  });
  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await tick();
  assert.ok(
    warns.some((message) => message.includes('刷新窗口失败') && message.includes('reload boom')),
    warns.join(' / '),
  );
  dev.close();
});

test('dev-hot-reload: watcher 的 error 事件只警告，不带走进程', () => {
  const { fake, warns, dev } = hotReload();
  assert.doesNotThrow(() => fake.handles[0].emit('error', new Error('EPERM watch')));
  assert.ok(
    warns.some((message) => message.includes('监听失败') && message.includes('EPERM watch')),
    warns.join(' / '),
  );
  dev.close();
});

test('dev-hot-reload: close 后到达的事件不再构建', async () => {
  const builds = [];
  const { fake, dev } = hotReload({
    build: async () => {
      builds.push(1);
      return { ok: true, stdout: '' };
    },
  });

  fake.handles[0].listener('change', 'ui/panel.js');
  dev.close();
  await tick();
  assert.equal(builds.length, 0, '待执行的防抖构建必须随 close 一起取消');
});

test('dev-hot-reload: 构建中再次变更只排队补跑一轮，活动构建峰值 1', async () => {
  const live = liveWindow();
  let active = 0;
  let peak = 0;
  const builds = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const { fake, dev } = hotReload({
    resolveWindow: () => live.value,
    build: async () => {
      active += 1;
      peak = Math.max(peak, active);
      const round = builds.length;
      builds.push(round);
      if (round === 0) await firstGate;
      active -= 1;
      return { ok: true, stdout: `round ${round}` };
    },
  });

  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await waitFor(() => builds.length === 1);
  // 活动构建期间来两次独立的保存事件：都只记一次 queued，结束后恰好补一轮。
  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await tick(30);
  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await tick(30);
  assert.equal(builds.length, 1, '构建未结束时绝不并发第二轮');
  assert.equal(peak, 1, '活动构建峰值始终是 1');

  releaseFirst();
  await waitFor(() => builds.length === 2);
  await tick(40);
  assert.equal(builds.length, 2, '结束后恰好补跑一轮');
  assert.equal(peak, 1, '活动构建峰值始终是 1');
  assert.equal(live.state.reloads, 2, '两轮成功构建各刷新一次');
  dev.close();
});

test('dev-hot-reload: startDevHotReload 按启用条件返回 null 或 watcher', () => {
  const fake = fakeWatch();
  const base = {
    watch: fake.watch,
    resolveWindow: () => null,
    log: () => {},
    warn: () => {},
  };

  assert.equal(startDevHotReload({ argv: ['electron', '--dev'], isPackaged: true, ...base }), null);
  assert.equal(startDevHotReload({ argv: ['electron'], isPackaged: false, ...base }), null);
  assert.equal(fake.handles.length, 0, '不启用时一条 watcher 都不建');

  const dev = startDevHotReload({ argv: ['electron', '--dev'], isPackaged: false, ...base });
  assert.notEqual(dev, null);
  assert.equal(fake.handles.length, 1 + devHotReloadTargets().files.length);
  dev.close();
});

test('dev-hot-reload: watcher 在 shell.launch() 之前启动（启动期间的保存不丢）', () => {
  const source = fs.readFileSync(new URL('../shell/main.mjs', import.meta.url), 'utf8');
  const watcherAt = source.indexOf('const devHotReload = startDevHotReload({');
  // 注释里也会提到 `await shell.launch()`；只认行首真正执行的语句。
  const launch = /^\s*await shell\.launch\(\)/m.exec(source);
  assert.ok(watcherAt >= 0, 'main.mjs 必须启动 dev watcher');
  assert.notEqual(launch, null, 'main.mjs 必须有 shell.launch()');
  assert.ok(watcherAt < launch.index, 'startDevHotReload 必须排在 await shell.launch() 之前');
});

test('dev-hot-reload: 构建命令优先真 node，直接跑 Electron 时加 ELECTRON_RUN_AS_NODE', () => {
  const electron = { versions: { electron: '44.12.2' }, execPath: 'electron.exe', npmNodeExecPath: '' };
  const viaElectron = clientBuildCommand(electron);
  assert.equal(viaElectron.command, 'electron.exe');
  assert.equal(viaElectron.env.ELECTRON_RUN_AS_NODE, '1');

  const viaNpm = clientBuildCommand({ ...electron, npmNodeExecPath: 'node.exe' });
  assert.equal(viaNpm.command, 'node.exe', 'npm 启动时用 npm_node_execpath 指向的真 node');
  assert.equal(viaNpm.env, process.env, '真 node 下不改写 env');

  const plain = clientBuildCommand({ versions: {}, execPath: 'node', npmNodeExecPath: '' });
  assert.equal(plain.command, 'node');
  assert.equal(plain.env, process.env);
});

test('dev-hot-reload: runClientBuild 收好 stdout/stderr 与退出码，成功后校验产物', async () => {
  const calls = [];
  const validations = [];
  const child = fakeChild();
  const promise = runClientBuild({
    root: path.resolve('build-root'),
    versions: {},
    execPath: 'node',
    npmNodeExecPath: '',
    spawnProcess: (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    },
    validateClient: async (options) => {
      validations.push(options);
      return { ok: true };
    },
  });

  child.stdout.emit('data', 'client.js rebuilt: lib/i18n\n');
  child.stderr.emit('data', 'a warning\n');
  child.emit('close', 0, null);
  const result = await promise;

  assert.equal(result.ok, true);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /rebuilt: lib\/i18n/);
  assert.match(result.stderr, /a warning/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'node');
  assert.equal(path.basename(calls[0].args[0]), 'build-client.mjs');
  assert.equal(calls[0].options.cwd, path.resolve('build-root'));
  assert.equal(validations.length, 1, '构建成功后必须校验产物');
  assert.equal(validations[0].clientPath, path.join(path.resolve('build-root'), 'client.js'));
});

test('dev-hot-reload: 产物语法校验失败按构建失败返回', async () => {
  const child = fakeChild();
  const validations = [];
  const promise = runClientBuild({
    root: path.resolve('build-root'),
    versions: {},
    execPath: 'node',
    npmNodeExecPath: '',
    spawnProcess: () => child,
    validateClient: async (options) => {
      validations.push(options);
      return {
        ok: false,
        message: 'client.js 语法校验失败（退出码 1）',
        stderr: 'client.js:12\nSyntaxError: Unexpected token',
      };
    },
  });
  child.emit('close', 0, null);
  const result = await promise;

  assert.equal(result.ok, false, '退出码 0 但语法坏掉也必须算失败');
  assert.match(result.message, /语法校验失败/);
  assert.match(result.stderr, /SyntaxError/);
  assert.equal(validations.length, 1);
});

test('dev-hot-reload: 语法校验依赖抛错也按构建失败返回', async () => {
  const child = fakeChild();
  const promise = runClientBuild({
    versions: {},
    execPath: 'node',
    npmNodeExecPath: '',
    spawnProcess: () => child,
    validateClient: async () => { throw new Error('checker crashed'); },
  });
  child.emit('close', 0, null);
  const result = await promise;

  assert.equal(result.ok, false);
  assert.match(result.message, /语法校验失败.*checker crashed/);
});

test('dev-hot-reload: 默认语法校验用 node --check 识别重建产物的 SyntaxError', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-hot-reload-check-'));
  try {
    const clientPath = path.join(root, 'client.js');
    // 假子进程模拟"build 脚本退出码 0"；随后默认校验器真的跑 node --check。
    const runOnce = async (source) => {
      fs.writeFileSync(clientPath, source, 'utf8');
      const child = fakeChild();
      const promise = runClientBuild({
        root,
        versions: {},
        execPath: process.execPath,
        npmNodeExecPath: '',
        spawnProcess: () => child,
      });
      child.emit('close', 0, null);
      return promise;
    };

    const bad = await runOnce('function item82BrokenSyntax( {\n');
    assert.equal(bad.ok, false, '退出码 0 但产物语法坏掉必须判构建失败');
    assert.match(bad.message, /语法校验失败/);
    assert.match(bad.stderr, /SyntaxError/);

    const good = await runOnce('var item82Ok = 1;\n');
    assert.equal(good.ok, true, '语法正确的产物必须放行');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dev-hot-reload: 构建超时杀进程并按失败返回，不再校验产物', async () => {
  const children = [];
  const validations = [];
  const result = await runClientBuild({
    versions: {},
    execPath: 'node',
    npmNodeExecPath: '',
    timeoutMs: 25,
    spawnProcess: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
    validateClient: async () => {
      validations.push(1);
      return { ok: true };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.timedOut, undefined, '对外结果形状保持既有字段');
  assert.match(result.message, /构建超时（25ms）/);
  assert.equal(children.length, 1);
  assert.equal(children[0].killed, 1, '超时必须杀掉卡死的构建子进程');
  assert.equal(validations.length, 0, '超时的产物不参与语法校验');
  assert.equal(CLIENT_BUILD_TIMEOUT_MS, 30_000, '默认构建上限是 30s');
});

test('dev-hot-reload: 构建超时只警告不刷新，后续保存仍能再触发构建', async () => {
  const live = liveWindow();
  const children = [];
  const { fake, warns, dev } = hotReload({
    resolveWindow: () => live.value,
    build: (options) => runClientBuild({
      ...options,
      versions: {},
      execPath: 'node',
      npmNodeExecPath: '',
      timeoutMs: 25,
      spawnProcess: () => {
        const child = fakeChild();
        children.push(child);
        return child;
      },
      validateClient: async () => ({ ok: true }),
    }),
  });

  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await waitFor(() => warns.some((message) => message.includes('构建超时')));
  assert.equal(live.state.reloads, 0, '超时不算成功，不许刷新');
  assert.equal(children[0].killed, 1);

  // building 必须被复位：下一次保存还能起一轮，成功后正常刷新。
  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await waitFor(() => children.length === 2);
  children[1].emit('close', 0, null);
  await waitFor(() => live.state.reloads === 1);
  dev.close();
});

test('dev-hot-reload: close() 终止在飞构建子进程，且不算构建失败', async () => {
  const children = [];
  const { fake, warns, dev } = hotReload({
    build: (options) => runClientBuild({
      ...options,
      versions: {},
      execPath: 'node',
      npmNodeExecPath: '',
      spawnProcess: () => {
        const child = fakeChild();
        children.push(child);
        return child;
      },
      validateClient: async () => ({ ok: true }),
    }),
  });

  fake.handles[0].listener('change', 'client-src/ui/panel.js');
  await waitFor(() => children.length === 1);
  dev.close();

  assert.equal(children[0].killed, 1, 'close() 必须杀掉在飞构建');
  await tick(30);
  assert.equal(warns.length, 0, '主动关闭不是构建失败，不打警告');
});
