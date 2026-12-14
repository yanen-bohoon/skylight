import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ensureElectron, npmOf } from '../scripts/ensure-electron.mjs';

/**
 * U58：ensure-electron 不只看 dist 存在，还要验版本。
 * 固定版本来自根 package.json；已装版本来自 node_modules/electron/package.json；
 * dist 实际版本来自 <包目录>/dist/version。三者对齐 + 二进制在，才算「已就绪」。
 */

/** 注入假依赖的运行器：filesJson / filesText / filesExist 由用例自由改写。 */
function makeWorld({
  pinnedVersion = '44.12.2',
  installedVersion = '44.12.2',
  distVersionText = '44.12.2',
  packageDirectory = 'C:\\repo\\node_modules\\electron',
  packageExists = true,
  binaryExists = true,
} = {}) {
  const calls = [];
  // 可变状态：重装/补装后由用例或 run 回调改写，模拟 install 的副作用。
  const state = { installedVersion, distVersionText, binaryExists };
  const result = ensureElectron({
    platform: 'win32',
    rootDirectory: 'C:\\repo',
    nodeExecutable: 'C:\\node.exe',
    pinnedVersion,
    electronPackageDirectory: () => (packageExists ? packageDirectory : null),
    readJson: (file) => {
      if (file.endsWith('electron\\package.json')) {
        return state.installedVersion === null ? null : { version: state.installedVersion };
      }
      return null;
    },
    readText: (file) => (file.endsWith('electron\\dist\\version') ? state.distVersionText : null),
    exists: (file) => file.endsWith('electron.exe') && state.binaryExists,
    run: (command, args) => {
      calls.push({ command, args });
      // 模拟成功安装的副作用：npm 重装换包版本但 dist 还没好；install.js 补齐 dist。
      if (command.endsWith('npm') || command.endsWith('npm.cmd')) {
        state.installedVersion = args.find((a) => a.startsWith('electron@'))?.slice('electron@'.length) ?? state.installedVersion;
        state.distVersionText = null;
        state.binaryExists = false;
      } else {
        state.distVersionText = state.installedVersion;
        state.binaryExists = true;
      }
      return { status: 0 };
    },
  });
  return { result, calls, state };
}

test('版本一致 + 二进制在 → 不调用安装，结果 ok', () => {
  const { result, calls } = makeWorld();
  assert.deepEqual(calls, []);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'ready');
});

test('dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过', () => {
  const { result, calls } = makeWorld({ distVersionText: null, binaryExists: false });
  assert.equal(calls.length, 1);
  assert.match(calls[0].command, /node(\.exe)?$/);
  assert.match(calls[0].args[0], /electron[\\/]install\.js$/);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'ready');
});

test('已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪', () => {
  const { result, calls } = makeWorld({ installedVersion: '45.7.0' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'ready');
  const npmCall = calls.find((c) => c.command.endsWith('npm') || c.command.endsWith('npm.cmd'));
  assert.ok(npmCall, '应调用 npm 重装');
  // win32 必须走 npm.cmd（Node 18.16+ 不再解析 .cmd，裸 'npm' 会 ENOENT）
  assert.equal(npmCall.command, npmOf('win32').command);
  assert.deepEqual(npmCall.args, ['install', '--no-save', '--ignore-scripts', 'electron@44.12.2']);
  // dist 也要跟着补（npm --ignore-scripts 不跑 postinstall，必须再走 install.js）
  const installJsCalls = calls.filter((c) => !c.command.endsWith('npm') && !c.command.endsWith('npm.cmd'));
  assert.equal(installJsCalls.length, 1);
});

test('重装后版本仍不对 → 结果失败，原因含实际版本与固定版本', () => {
  const world = {
    platform: 'win32',
    rootDirectory: 'C:\\repo',
    nodeExecutable: 'C:\\node.exe',
    pinnedVersion: '44.12.2',
    electronPackageDirectory: () => 'C:\\repo\\node_modules\\electron',
    readJson: (file) => (file.endsWith('electron\\package.json') ? { version: '45.7.0' } : null),
    readText: (file) => (file.endsWith('electron\\dist\\version') ? '45.7.0' : null),
    exists: () => true,
    run: () => ({ status: 0 }), // npm 表面成功，但版本纹丝不动
  };
  const result = ensureElectron(world);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /45\.7\.0/);
  assert.match(result.message, /44\.12\.2/);
});

test('node_modules/electron 缺失 → 「未安装…跳过」容忍分支，退出 0', () => {
  const { result, calls } = makeWorld({ packageExists: false });
  assert.deepEqual(calls, []);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'skipped');
  assert.match(result.message, /未安装/);
});

test('npm 启动失败（ENOENT）→ 结果失败，文案含命令与错误码，不误报成版本不对', () => {
  const calls = [];
  const result = ensureElectron({
    platform: 'win32',
    rootDirectory: 'C:\\repo',
    nodeExecutable: 'C:\\node.exe',
    pinnedVersion: '44.12.2',
    electronPackageDirectory: () => 'C:\\repo\\node_modules\\electron',
    readJson: (file) => (file.endsWith('electron\\package.json') ? { version: '45.7.0' } : null),
    readText: () => null,
    exists: () => false,
    run: (command, args) => {
      calls.push({ command, args });
      return { error: { code: 'ENOENT', message: 'spawn npm ENOENT' }, status: null };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /命令失败：npm\.cmd install --no-save --ignore-scripts electron@44\.12\.2/);
  assert.match(result.message, /ENOENT/);
  assert.doesNotMatch(result.message, /≠ 固定/);
  assert.equal(calls.length, 1);
});

// 真实子进程冒烟：注入式单测遮不住「Windows 上 spawnSync('npm') 直接 ENOENT」这类问题，
// 所以重装这条路必须有一条真启动 node 子进程的用例（仓库铁律：每个对外分支至少一条真实用例）。
test('真实子进程：假工程 + 假 npm.cmd 退出 1 → 子进程真起来、失败文案是命令失败而非版本不对', { skip: process.platform !== 'win32' }, () => {
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const tempRoot = mkdtempSync(join(tmpdir(), 'u58-smoke-'));
  try {
    // 假工程：固定 44.12.2，已装 45.7.0，无 dist → 必然触发重装分支。
    writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ devDependencies: { electron: '44.12.2' } }));
    const electronDir = join(tempRoot, 'node_modules', 'electron');
    mkdirSync(electronDir, { recursive: true });
    writeFileSync(join(electronDir, 'package.json'), JSON.stringify({ version: '45.7.0' }));
    // 假 npm.cmd：打印标记证明子进程真的起来了，然后退出 1。
    const binDir = join(tempRoot, 'bin');
    mkdirSync(binDir);
    writeFileSync(join(binDir, 'npm.cmd'), '@echo fake-npm-marker\r\nexit /b 1\r\n');
    const child = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'ensure-electron.mjs')], {
      cwd: tempRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir};${process.env.PATH}`,
        NODE_PATH: join(tempRoot, 'node_modules'),
      },
    });
    const output = `${child.stdout ?? ''}${child.stderr ?? ''}`;
    assert.equal(child.status, 1);
    assert.match(output, /fake-npm-marker/); // 不是 ENOENT，命令真的跑起来了
    assert.match(output, /命令失败：npm\.cmd install --no-save --ignore-scripts electron@44\.12\.2（退出码 1）/);
    assert.doesNotMatch(output, /重装失败：已装版本/); // 不能把「命令没跑起来」误报成「版本不对」
    assert.match(output, /请检查网络\/代理后重跑：node scripts\/ensure-electron\.mjs/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
