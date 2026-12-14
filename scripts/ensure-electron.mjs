#!/usr/bin/env node
/**
 * Electron 二进制的自愈安装（U40 → U58）。
 *
 * 为什么需要它：本机 2026-12-14 实测 `npm install` 完成后 electron 的 `dist/` 仍可能为空
 * （electron 42/43/44 都复现；39/40/41 正常）。npm 生命周期不可靠时，`npm start` 之前必须
 * 能自己补一次：dist 不在就调用 electron 自带的 `install.js`，装完再验一遍。
 *
 * U58：只看 dist 存在不够——node_modules 里可能是别的版本（45.7.0 会 0x80000003 崩溃，
 * 而 package.json 固定 44.12.2）。所以「版本对不对」也是前置条件：包版本与 dist/version
 * 都必须等于固定版本，否则重装/补装后复验。
 *
 * electron 没装（生产安装 / 没装 devDependencies）时安静跳过——这不是错误。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 每个平台的可执行文件位置（electron 包自己的约定）。 */
function binaryOf(platform, packageDirectory) {
  if (platform === 'win32') return join(packageDirectory, 'dist', 'electron.exe');
  if (platform === 'darwin') return join(packageDirectory, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
  return join(packageDirectory, 'dist', 'electron');
}

/**
 * 跨平台启动 npm。为什么单独收在这里：Node 18.16+ 出于安全不再解析 `.cmd`，
 * Windows 上 `spawnSync('npm', …)` 直接 ENOENT（重装这条路等于没实现），
 * 必须显式用 `npm.cmd` 且 `shell: true`；其它平台走 `npm` 不带 shell。
 */
export function npmOf(platform) {
  return platform === 'win32' ? { command: 'npm.cmd', shell: true } : { command: 'npm', shell: false };
}

/**
 * 核心判定，全部副作用经参数注入（U58 可测性重构）。
 * 返回 { ok, status, message }：ok=true 表示成功（含「未安装…跳过」容忍分支）或就绪；
 * ok=false 表示装不上，message 说明原因。
 */
export function ensureElectron({
  platform,
  rootDirectory,
  nodeExecutable,
  pinnedVersion,
  electronPackageDirectory,
  readJson,
  readText,
  exists,
  run,
}) {
  const packageDirectory = electronPackageDirectory();
  if (packageDirectory === null) {
    const message = '[ensure-electron] electron 未安装（生产安装或缺 devDependencies），跳过';
    console.log(message);
    return { ok: true, status: 'skipped', message };
  }

  const installedVersion = () => {
    const pkg = readJson(join(packageDirectory, 'package.json'));
    return pkg === null ? null : pkg.version;
  };
  const distVersion = () => {
    const text = readText(join(packageDirectory, 'dist', 'version'));
    return text === null ? null : text.trim();
  };
  const binary = binaryOf(platform, packageDirectory);
  const fail = (message) => {
    console.error(message);
    console.error('[ensure-electron] 请检查网络/代理后重跑：node scripts/ensure-electron.mjs');
    return { ok: false, status: 'failed', message };
  };
  // 命令没跑起来（ENOENT）或退出非 0 都算失败；描述里带命令与退出码/错误，
  // 免得把「命令没跑起来」误报成「版本不对」。
  const spawnFailureOf = (result) =>
    result.error !== undefined
      ? `错误 ${result.error.code ?? result.error.message ?? '未知'}`
      : `退出码 ${result.status}`;

  // 第一道：已装版本必须等于固定版本。dist 存在 ≠ 版本对（45.7.0 就是这么漏进来的）。
  if (pinnedVersion !== null && installedVersion() !== pinnedVersion) {
    const before = installedVersion();
    console.log(`[ensure-electron] 已装版本 ${before ?? '(缺失)'} ≠ 固定 ${pinnedVersion}，重装 electron@${pinnedVersion}…`);
    const npm = npmOf(platform);
    // --ignore-scripts：避免与 electron 自己的 postinstall 递归
    const args = ['install', '--no-save', '--ignore-scripts', `electron@${pinnedVersion}`];
    const spawned = run(npm.command, args, { cwd: rootDirectory, shell: npm.shell });
    if (spawned.error !== undefined || spawned.status !== 0) {
      return fail(`[ensure-electron] 命令失败：${npm.command} ${args.join(' ')}（${spawnFailureOf(spawned)}）`);
    }
    const after = installedVersion();
    if (after !== pinnedVersion) {
      return fail(`[ensure-electron] 重装失败：已装版本 ${after ?? '(缺失)'} ≠ 固定 ${pinnedVersion}`);
    }
  }

  // 第二道：包版本对了，dist 还可能是旧的/半装的。二进制与 dist/version 都要复验。
  const distOk = () => exists(binary) && (pinnedVersion === null || distVersion() === pinnedVersion);
  if (!distOk()) {
    console.log(`[ensure-electron] ${binary} 缺失或 dist/version 不符，调用 electron/install.js 补齐…`);
    const installArgs = [join(packageDirectory, 'install.js')];
    const spawned = run(nodeExecutable, installArgs, { cwd: packageDirectory });
    if (spawned.error !== undefined || spawned.status !== 0) {
      return fail(`[ensure-electron] 命令失败：${nodeExecutable} ${installArgs[0]}（${spawnFailureOf(spawned)}）`);
    }
    if (!distOk()) {
      return fail(
        `[ensure-electron] install.js 后复验失败：二进制${exists(binary) ? '在' : '缺失'}，` +
        `dist/version ${distVersion() ?? '(缺失)'} ≠ 固定 ${pinnedVersion}`,
      );
    }
  }

  const message = `[ensure-electron] 已就绪：${binary}`;
  console.log(message);
  return { ok: true, status: 'ready', message };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  // 固定版本读自 cwd 的 package.json，electron 也必须从 cwd 解析（createRequire 以
  // package.json 为锚点）：否则从脚本位置向上找会命中脚本所在仓库自己的 electron，
  // 与「要 ensure 的工程」对不上。
  const require = createRequire(join(process.cwd(), 'package.json'));

  /** 找 electron 包目录：优先 package.json（dist 缺失时 index.js 会抛），退到入口解析。 */
  const electronPackageDirectory = () => {
    try {
      return dirname(require.resolve('electron/package.json'));
    } catch {
      try {
        return dirname(require.resolve('electron'));
      } catch {
        return null;
      }
    }
  };

  const rootPackage = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  const pinnedVersion = rootPackage.devDependencies?.electron ?? rootPackage.dependencies?.electron ?? null;

  const result = ensureElectron({
    platform: process.platform,
    rootDirectory: process.cwd(),
    nodeExecutable: process.execPath,
    pinnedVersion,
    electronPackageDirectory,
    readJson: (file) => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    },
    readText: (file) => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return null;
      }
    },
    exists: existsSync,
    run: (command, args, options) => spawnSync(command, args, { ...options, stdio: 'inherit' }),
  });
  process.exit(result.ok ? 0 : 1);
}
