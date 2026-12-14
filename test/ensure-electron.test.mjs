import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureElectron } from '../scripts/ensure-electron.mjs';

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
      if (command === 'npm') {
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
  const npmCall = calls.find((c) => c.command === 'npm');
  assert.ok(npmCall, '应调用 npm 重装');
  assert.deepEqual(npmCall.args, ['install', '--no-save', '--ignore-scripts', 'electron@44.12.2']);
  // dist 也要跟着补（npm --ignore-scripts 不跑 postinstall，必须再走 install.js）
  const installJsCalls = calls.filter((c) => c.command !== 'npm');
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
