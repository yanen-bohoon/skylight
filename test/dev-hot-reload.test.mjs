import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  clientBuildCommand,
  createDevHotReload,
  devHotReloadEnabled,
  devHotReloadTargets,
  runClientBuild,
  startDevHotReload,
} from '../shell/dev-hot-reload.mjs';

/**
 * item 82：开发期热加载的启用条件、监听集、防抖重建与刷新边界。
 *
 * 这里只换外部世界（fs.watch / 子进程 / 窗口 / 时钟走注入），watcher 的判定逻辑不复制：
 * 真跑一次 `npm run dev` 的窗口级验收由任务报告里的实机记录承担。
 */

const tick = (ms = 120) => new Promise((resolve) => { setTimeout(resolve, ms); });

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

test('dev-hot-reload: 只有未打包且带 --dev 才启用', () => {
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs', '--dev'], isPackaged: false }), true);
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs', '--dev'], isPackaged: true }), false);
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs'], isPackaged: false }), false);
  // 假 electron / 未提供 isPackaged 不启用：缺省不能当成"开发版"。
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs', '--dev'] }), false);
  assert.equal(devHotReloadEnabled({ argv: ['electron', 'shell/main.mjs', '--dev'], isPackaged: undefined }), false);
});

test('dev-hot-reload: 监听 client-src/ 递归与三个壳源文件', () => {
  const targets = devHotReloadTargets(path.resolve('repo-root'));

  assert.equal(targets.directories.length, 1);
  assert.equal(path.basename(targets.directories[0]), 'client-src');
  assert.deepEqual(
    targets.files.map((file) => path.basename(file)),
    ['window.html', 'theme.js', 'host.mjs'],
  );

  const { fake, dev } = hotReload();
  assert.equal(fake.handles.length, 4, '一条目录 + 三个文件');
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
  gone.fake.handles[3].listener('change', 'shell/host.mjs');
  await tick();
  assert.ok(gone.logs.some((message) => message.includes('跳过刷新')), gone.logs.join(' / '));
  gone.dev.close();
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
  assert.equal(fake.handles.length, 4);
  dev.close();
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

test('dev-hot-reload: runClientBuild 收好 stdout/stderr 与退出码', async () => {
  const calls = [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const promise = runClientBuild({
    root: path.resolve('build-root'),
    versions: {},
    execPath: 'node',
    npmNodeExecPath: '',
    spawnProcess: (command, args, options) => {
      calls.push({ command, args, options });
      return child;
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
});

test('dev-hot-reload: runClientBuild 把非零退出码与 spawn 失败都当失败', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const failing = runClientBuild({
    versions: {},
    spawnProcess: () => child,
  });
  child.stderr.emit('data', 'seam violation\n');
  child.emit('close', 1, null);
  const failed = await failing;
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /seam violation/);

  const thrown = await runClientBuild({
    versions: {},
    spawnProcess: () => { throw new Error('spawn EPERM'); },
  });
  assert.equal(thrown.ok, false);
  assert.match(thrown.message, /spawn EPERM/);
});
