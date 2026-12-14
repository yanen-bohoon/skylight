#!/usr/bin/env node
/**
 * Electron 二进制的自愈安装（U40）。
 *
 * 为什么需要它：本机 2026-12-14 实测 `npm install` 完成后 electron 的 `dist/` 仍可能为空
 * （electron 42/43/44 都复现；39/40/41 正常）。npm 生命周期不可靠时，`npm start` 之前必须
 * 能自己补一次：dist 不在就调用 electron 自带的 `install.js`，装完再验一遍。
 *
 * electron 没装（生产安装 / 没装 devDependencies）时安静跳过——这不是错误。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

/** 每个平台的可执行文件位置（electron 包自己的约定）。 */
function binaryOf(packageDirectory) {
  if (process.platform === 'win32') return join(packageDirectory, 'dist', 'electron.exe');
  if (process.platform === 'darwin') return join(packageDirectory, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
  return join(packageDirectory, 'dist', 'electron');
}

/** 找 electron 包目录：优先 package.json（dist 缺失时 index.js 会抛），退到入口解析。 */
function electronPackageDirectory() {
  try {
    return dirname(require.resolve('electron/package.json'));
  } catch {
    try {
      return dirname(require.resolve('electron'));
    } catch {
      return null;
    }
  }
}

const packageDirectory = electronPackageDirectory();
if (packageDirectory === null) {
  console.log('[ensure-electron] electron 未安装（生产安装或缺 devDependencies），跳过');
  process.exit(0);
}

const binary = binaryOf(packageDirectory);
if (existsSync(binary)) {
  console.log(`[ensure-electron] 已就绪：${binary}`);
  process.exit(0);
}

console.log(`[ensure-electron] ${binary} 缺失，调用 electron/install.js 补齐…`);
const installed = spawnSync(process.execPath, [join(packageDirectory, 'install.js')], {
  cwd: packageDirectory,
  stdio: 'inherit',
});
if (installed.error !== undefined || installed.status !== 0 || !existsSync(binary)) {
  const reason = installed.error?.message ?? `install.js 退出码 ${installed.status}`;
  console.error(`[ensure-electron] 安装失败：${reason}`);
  console.error('[ensure-electron] 请检查网络/代理后重跑：node scripts/ensure-electron.mjs');
  process.exit(1);
}
console.log(`[ensure-electron] 完成：${binary}`);
