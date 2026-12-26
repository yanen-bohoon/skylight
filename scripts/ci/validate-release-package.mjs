#!/usr/bin/env node
/**
 * Rune Windows 正式包资源完整性校验（不安装、不发布、不签名）。
 *
 * 校验：
 * - package-manifest.json 覆盖包内每个文件（无遗漏/无多余），bytes/sha256 逐项匹配；
 * - 二进制：MZ/PE、x64/PE32+、GUI subsystem、体积下限、与 manifest 哈希一致；
 * - 随包 Node runtime 与 LICENSE 的 SHA-256 与固定发布口径一致；
 * - icon / app / host / mcp / serial-cli / 安装脚本与仓库当前内容逐文件一致；
 * - payload/package.json 与 VERSION 字段、生产 node_modules 边界（无 electron，含原生模块）。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const EXPECTED_NODE_SHA256 = '3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5';
export const EXPECTED_LICENSE_SHA256 = '8efdacdc1cfa3460aeb7fe98e3c54337b971d5da70e6eee292b73b981acb220c';
export const EXPECTED_EXE_NAME = '\u660e\u7a97.exe';
export const EXPECTED_PRODUCT_NAME = 'Skylight';
export const MIN_EXE_BYTES = 64 * 1024;
const MANIFEST_NAME = 'package-manifest.json';

export const sha256Of = (buffer) => createHash('sha256').update(buffer).digest('hex');

function listFiles(root, base = root, out = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const relative = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) listFiles(full, base, out);
    else out.push(relative);
  }
  return out.sort();
}

function peProblem(buffer) {
  if (buffer.length < 0x40 || buffer[0] !== 0x4d || buffer[1] !== 0x5a) return '不是 MZ 可执行文件';
  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset + 24 + 70 > buffer.length) return 'PE 头越界';
  if (buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') return '缺少 PE 签名';
  const machine = buffer.readUInt16LE(peOffset + 4);
  if (machine !== 0x8664) return `PE machine=${machine}，期望 x64 (0x8664)`;
  const optionalMagic = buffer.readUInt16LE(peOffset + 24);
  if (optionalMagic !== 0x20b) return `PE optional magic=0x${optionalMagic.toString(16)}，期望 PE32+ (0x20b)`;
  const subsystem = buffer.readUInt16LE(peOffset + 24 + 68);
  if (subsystem !== 2) return `PE subsystem=${subsystem}，release GUI 期望 2`;
  return null;
}

function safeRelative(value) {
  if (typeof value !== 'string' || value === '') return false;
  if (path.isAbsolute(value) || value.includes('\0')) return false;
  const normalized = value.split('\\').join('/');
  return !normalized.split('/').includes('..');
}

function compareTree(repoRoot, repoRelative, packageRoot, payloadRelative, violations) {
  const repoDir = path.join(repoRoot, repoRelative);
  const payloadDir = path.join(packageRoot, payloadRelative);
  if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) {
    violations.push(`repo 缺少目录 ${repoRelative}`);
    return;
  }
  if (!existsSync(payloadDir) || !statSync(payloadDir).isDirectory()) {
    violations.push(`payload 缺少目录 ${payloadRelative}`);
    return;
  }
  const repoFiles = listFiles(repoDir);
  const payloadFiles = listFiles(payloadDir);
  const repoSet = new Set(repoFiles);
  const payloadSet = new Set(payloadFiles);
  for (const file of repoFiles) {
    if (!payloadSet.has(file)) {
      violations.push(`${payloadRelative}/${file}: 与仓库不一致（payload 缺失）`);
      continue;
    }
    const repoHash = sha256Of(readFileSync(path.join(repoDir, file)));
    const payloadHash = sha256Of(readFileSync(path.join(payloadDir, file)));
    if (repoHash !== payloadHash) violations.push(`${payloadRelative}/${file}: 内容与仓库不一致`);
  }
  for (const file of payloadFiles) {
    if (!repoSet.has(file)) violations.push(`${payloadRelative}/${file}: 仓库中不存在（多余文件）`);
  }
}

function compareFile(repoRoot, repoRelative, packageRoot, payloadRelative, violations) {
  const repoFile = path.join(repoRoot, repoRelative);
  const payloadFile = path.join(packageRoot, payloadRelative);
  if (!existsSync(repoFile) || !statSync(repoFile).isFile()) {
    violations.push(`repo 缺少文件 ${repoRelative}`);
    return;
  }
  if (!existsSync(payloadFile) || !statSync(payloadFile).isFile()) {
    violations.push(`payload 缺少文件 ${payloadRelative}`);
    return;
  }
  if (sha256Of(readFileSync(repoFile)) !== sha256Of(readFileSync(payloadFile))) {
    violations.push(`${payloadRelative}: 内容与仓库 ${repoRelative} 不一致`);
  }
}

function validateProductionDependencies({ repoRoot, repoPkg, payloadPkg, packageRoot, violations }) {
  const modulesDir = path.join(packageRoot, 'payload/node_modules');
  const repoDeps = repoPkg.dependencies ?? {};
  const payloadDeps = payloadPkg !== null && typeof payloadPkg.dependencies === 'object' && payloadPkg.dependencies !== null
    ? payloadPkg.dependencies
    : {};
  const repoKeys = Object.keys(repoDeps).sort();
  const payloadKeys = Object.keys(payloadDeps).sort();
  if (JSON.stringify(repoKeys) !== JSON.stringify(payloadKeys)) {
    violations.push('payload/package.json 生产依赖清单与仓库 package.json 不一致');
  } else {
    for (const dependency of repoKeys) {
      if (repoDeps[dependency] !== payloadDeps[dependency]) {
        violations.push(`payload/package.json 依赖 ${dependency} 版本范围与仓库 package.json 不一致`);
      }
    }
  }

  let lock = null;
  const lockPath = path.join(repoRoot, 'package-lock.json');
  if (!existsSync(lockPath)) {
    violations.push('repo 缺少 package-lock.json');
  } else {
    try {
      lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    } catch (error) {
      violations.push(`package-lock.json 解析失败：${error.message}`);
    }
  }
  if (lock !== null) {
    const lockRootDeps = lock.packages?.['']?.dependencies ?? {};
    if (JSON.stringify(Object.keys(lockRootDeps).sort()) !== JSON.stringify(repoKeys)) {
      violations.push('package-lock.json 根生产依赖与仓库 package.json 不一致');
    }
    for (const dependency of repoKeys) {
      const locked = lock.packages?.[`node_modules/${dependency}`];
      if (locked === undefined || typeof locked.version !== 'string') {
        violations.push(`package-lock.json 缺少生产依赖 ${dependency}`);
        continue;
      }
      const installedManifest = path.join(modulesDir, dependency, 'package.json');
      if (!existsSync(installedManifest)) {
        violations.push(`payload/node_modules/${dependency}: 缺少生产依赖模块或 package.json`);
        continue;
      }
      try {
        const installed = JSON.parse(readFileSync(installedManifest, 'utf8'));
        if (installed.version !== locked.version) {
          violations.push(`payload/node_modules/${dependency}: 版本 ${installed.version} 与锁定版本 ${locked.version} 不一致`);
        }
      } catch (error) {
        violations.push(`payload/node_modules/${dependency}/package.json 解析失败：${error.message}`);
      }
    }
  }

  const requiredNative = [
    { label: 'koffi Windows 原生绑定', paths: ['@koromix/koffi-win32-x64/win32_x64/koffi.node'] },
    {
      label: 'serialport Windows 原生绑定',
      paths: [
        '@serialport/bindings-cpp/prebuilds/win32-x64/@serialport+bindings-cpp.node',
        '@serialport/bindings-cpp/build/Release/bindings.node',
      ],
    },
    { label: 'cpu-features 原生模块', paths: ['cpu-features/build/Release/cpufeatures.node'] },
    { label: 'ssh2 原生模块', paths: ['ssh2/lib/protocol/crypto/build/Release/sshcrypto.node'] },
  ];
  for (const binding of requiredNative) {
    if (!binding.paths.some((relative) => existsSync(path.join(modulesDir, relative)))) {
      violations.push(`缺少原生绑定 ${binding.label}: ${binding.paths.join(' 或 ')}`);
    }
  }
}

export function validateReleasePackage(packageRoot, {
  repoRoot = ROOT,
  expectedVersion = null,
  expectedHead = null,
  expectedNodeSha256 = EXPECTED_NODE_SHA256,
  expectedLicenseSha256 = EXPECTED_LICENSE_SHA256,
  buildResult = null,
} = {}) {
  const violations = [];
  const summary = {};
  if (!existsSync(packageRoot) || !statSync(packageRoot).isDirectory()) {
    return { ok: false, violations: [`packageRoot 不存在：${packageRoot}`], summary };
  }
  const repoPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const version = expectedVersion ?? repoPkg.version;
  summary.version = version;

  const manifestPath = path.join(packageRoot, MANIFEST_NAME);
  if (!existsSync(manifestPath)) return { ok: false, violations: ['缺少 package-manifest.json'], summary };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return { ok: false, violations: [`package-manifest.json 解析失败：${error.message}`], summary };
  }

  if (manifest.product !== EXPECTED_PRODUCT_NAME) violations.push(`manifest.product=${manifest.product}，期望 ${EXPECTED_PRODUCT_NAME}`);
  if (manifest.version !== version) violations.push(`manifest.version=${manifest.version}，期望 ${version}`);
  const expectedPackageName = `\u660e\u7a97 ${version} \u6b63\u5f0f\u5305`;
  if (manifest.packageName !== expectedPackageName) {
    violations.push(`manifest.packageName=${manifest.packageName}，期望 ${expectedPackageName}`);
  }
  if (manifest.exeName !== EXPECTED_EXE_NAME) violations.push(`manifest.exeName=${manifest.exeName}，期望 ${EXPECTED_EXE_NAME}`);
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    violations.push('manifest.files 必须是非空数组');
    return { ok: false, violations, summary };
  }

  // 1. 文件清单完整性与逐文件哈希
  const seen = new Set();
  let totalBytes = 0;
  for (const entry of manifest.files) {
    if (entry === null || typeof entry !== 'object' || !safeRelative(entry.path)) {
      violations.push(`manifest 文件项非法：${JSON.stringify(entry?.path ?? entry)}`);
      continue;
    }
    if (seen.has(entry.path)) violations.push(`manifest 重复路径 ${entry.path}`);
    seen.add(entry.path);
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) violations.push(`${entry.path}: bytes 非法`);
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      violations.push(`${entry.path}: sha256 非法`);
    }
    const full = path.join(packageRoot, entry.path);
    if (!existsSync(full) || !statSync(full).isFile()) {
      violations.push(`${entry.path}: manifest 列出但文件缺失`);
      continue;
    }
    const buffer = readFileSync(full);
    if (buffer.length !== entry.bytes) violations.push(`${entry.path}: bytes ${buffer.length} != manifest ${entry.bytes}`);
    if (sha256Of(buffer) !== entry.sha256) violations.push(`${entry.path}: sha256 与 manifest 不一致`);
    totalBytes += buffer.length;
  }
  if (manifest.fileCount !== manifest.files.length) {
    violations.push(`manifest.fileCount=${manifest.fileCount} != files.length=${manifest.files.length}`);
  }
  if (manifest.totalBytes !== totalBytes) {
    violations.push(`manifest.totalBytes=${manifest.totalBytes} != 实际合计 ${totalBytes}`);
  }
  const actualFiles = listFiles(packageRoot).filter((file) => file !== MANIFEST_NAME);
  for (const file of actualFiles) {
    if (!seen.has(file)) violations.push(`${file}: 包内存在但 manifest 未列出`);
  }
  summary.fileCount = manifest.files.length;
  summary.totalBytes = totalBytes;

  // 2. payload 可执行文件
  const exeRelative = `payload/${EXPECTED_EXE_NAME}`;
  const exePath = path.join(packageRoot, exeRelative);
  if (!existsSync(exePath)) {
    violations.push(`缺少可执行文件 ${exeRelative}`);
  } else {
    const exeBytes = readFileSync(exePath);
    const exeHash = sha256Of(exeBytes);
    if (exeHash !== manifest.exeSha256) violations.push(`manifest.exeSha256 与 ${exeRelative} 不一致`);
    if (exeBytes.length < MIN_EXE_BYTES) violations.push(`${exeRelative}: 体积 ${exeBytes.length} 小于下限 ${MIN_EXE_BYTES}`);
    const problem = peProblem(exeBytes);
    if (problem !== null) violations.push(`${exeRelative}: ${problem}`);
    summary.exeSha256 = exeHash;
    summary.exeBytes = exeBytes.length;
  }

  // 3. 随包 Node runtime 与 LICENSE
  const nodePath = path.join(packageRoot, 'payload/runtime/node.exe');
  const licensePath = path.join(packageRoot, 'payload/runtime/LICENSE');
  if (!existsSync(nodePath)) violations.push('缺少 payload/runtime/node.exe');
  else {
    const nodeHash = sha256Of(readFileSync(nodePath));
    if (nodeHash !== expectedNodeSha256) violations.push(`payload/runtime/node.exe sha256 与固定发布口径不一致`);
    if (manifest.nodeExeSha256 !== nodeHash) violations.push('manifest.nodeExeSha256 与 runtime/node.exe 不一致');
  }
  if (!existsSync(licensePath)) violations.push('缺少 payload/runtime/LICENSE');
  else {
    const licenseHash = sha256Of(readFileSync(licensePath));
    if (licenseHash !== expectedLicenseSha256) violations.push('payload/runtime/LICENSE sha256 与固定发布口径不一致');
    if (manifest.nodeLicenseSha256 !== licenseHash) violations.push('manifest.nodeLicenseSha256 与 runtime/LICENSE 不一致');
  }
  if (typeof manifest.nodeVersion !== 'string' || !/^v\d+\.\d+\.\d+$/.test(manifest.nodeVersion)) {
    violations.push(`manifest.nodeVersion 非法：${manifest.nodeVersion}`);
  }

  // 4. 与仓库资源一致性
  compareTree(repoRoot, 'app', packageRoot, 'payload/app', violations);
  compareTree(repoRoot, 'host', packageRoot, 'payload/host', violations);
  compareTree(repoRoot, 'mcp', packageRoot, 'payload/mcp', violations);
  compareFile(repoRoot, 'scripts/serial-cli.mjs', packageRoot, 'payload/scripts/serial-cli.mjs', violations);
  compareFile(repoRoot, 'build/icon.ico', packageRoot, 'payload/icon/icon.ico', violations);
  compareFile(repoRoot, 'icon.svg', packageRoot, 'payload/icon/icon.svg', violations);
  const installerNames = ['install', 'uninstall', 'rollback'].map((name) => [name, 'ps1'].join('.'));
  for (const installer of installerNames) {
    compareFile(
      repoRoot,
      `deliverables/rune-prototype/scripts/b7-package/${installer}`,
      packageRoot,
      installer,
      violations,
    );
  }

  // 5. payload/package.json、生产依赖与 VERSION
  const payloadPkgPath = path.join(packageRoot, 'payload/package.json');
  let payloadPkg = null;
  if (!existsSync(payloadPkgPath)) violations.push('缺少 payload/package.json');
  else {
    try {
      payloadPkg = JSON.parse(readFileSync(payloadPkgPath, 'utf8'));
      if (payloadPkg.name !== repoPkg.name) violations.push(`payload/package.json name=${payloadPkg.name} != ${repoPkg.name}`);
      if (payloadPkg.version !== version) violations.push(`payload/package.json version=${payloadPkg.version} != ${version}`);
      if (payloadPkg.type !== 'module') violations.push('payload/package.json type 必须为 module');
      if (payloadPkg.main !== 'app/main.mjs') violations.push(`payload/package.json main=${payloadPkg.main} != app/main.mjs`);
      if (payloadPkg.private !== true) violations.push('payload/package.json private 必须为 true');
      if (payloadPkg.devDependencies !== undefined) violations.push('payload/package.json 不得含 devDependencies');
    } catch (error) {
      violations.push(`payload/package.json 解析失败：${error.message}`);
    }
  }
  const modulesDir = path.join(packageRoot, 'payload/node_modules');
  validateProductionDependencies({ repoRoot, repoPkg, payloadPkg, packageRoot, violations });

  const versionPath = path.join(packageRoot, 'payload/VERSION');
  if (!existsSync(versionPath)) violations.push('缺少 payload/VERSION');
  else {
    const versionMap = new Map();
    const versionLines = readFileSync(versionPath, 'utf8').split(/\r?\n/);
    for (const rawLine of versionLines) {
      if (rawLine.trim() === '') continue;
      const separator = rawLine.indexOf('=');
      if (separator <= 0) {
        violations.push(`payload/VERSION 行格式非法：${rawLine.slice(0, 40)}`);
        continue;
      }
      const key = rawLine.slice(0, separator).trim();
      const value = rawLine.slice(separator + 1);
      if (versionMap.has(key)) violations.push(`payload/VERSION 字段重复：${key}`);
      versionMap.set(key, value);
    }
    const expectedVersionFields = {
      product: EXPECTED_PRODUCT_NAME,
      version,
      nodeVersion: manifest.nodeVersion,
      nodeExeSha256: manifest.nodeExeSha256,
      nodeLicenseSha256: manifest.nodeLicenseSha256,
      sourceHead: manifest.sourceHead,
    };
    for (const [key, expected] of Object.entries(expectedVersionFields)) {
      if (!versionMap.has(key)) {
        violations.push(`payload/VERSION 缺少 ${key}`);
      } else if (versionMap.get(key) !== expected) {
        violations.push(`payload/VERSION ${key}=${versionMap.get(key)} 与 manifest/期望值不一致`);
      }
    }
    if (expectedHead !== null && versionMap.get('sourceHead') !== expectedHead) {
      violations.push(`payload/VERSION sourceHead=${versionMap.get('sourceHead') ?? ''} 与期望提交 ${expectedHead} 不一致`);
    }
  }

  // 6. 生产 node_modules 边界
  if (!existsSync(modulesDir) || !statSync(modulesDir).isDirectory()) {
    violations.push('缺少 payload/node_modules');
  } else {
    for (const forbidden of ['electron', 'electron-builder']) {
      if (existsSync(path.join(modulesDir, forbidden))) violations.push(`生产 node_modules 不得包含 ${forbidden}`);
    }
    const topLevel = readdirSync(modulesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
    if (topLevel < 10) violations.push(`生产 node_modules 顶层目录过少 (${topLevel})`);
    summary.productionModules = topLevel;
  }

  // 7. 构建结果（b7-build.json）与 manifest 对齐
  if (buildResult !== null) {
    if (buildResult.ok !== true) violations.push('b7-build.json ok !== true');
    if (buildResult.fileCount !== manifest.fileCount) violations.push('b7-build.json fileCount 与 manifest 不一致');
    if (buildResult.totalBytes !== manifest.totalBytes) violations.push('b7-build.json totalBytes 与 manifest 不一致');
    if (buildResult.exeSha256 !== manifest.exeSha256) violations.push('b7-build.json exeSha256 与 manifest 不一致');
    if (buildResult.sourceHead !== manifest.sourceHead) violations.push('b7-build.json sourceHead 与 manifest 不一致');
    if (expectedHead !== null && buildResult.sourceHead !== expectedHead) {
      violations.push(`sourceHead=${buildResult.sourceHead} 与期望提交 ${expectedHead} 不一致`);
    }
  } else if (expectedHead !== null && manifest.sourceHead !== expectedHead) {
    violations.push(`manifest.sourceHead=${manifest.sourceHead} 与期望提交 ${expectedHead} 不一致`);
  }

  return { ok: violations.length === 0, violations, summary };
}

function parseArgs(argv) {
  const options = {
    packageRoot: null,
    fromBuildJson: null,
    repoRoot: ROOT,
    expectedVersion: null,
    expectedHead: null,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--from-build-json') options.fromBuildJson = argv[++index] ?? null;
    else if (arg === '--repo') options.repoRoot = path.resolve(argv[++index] ?? '.');
    else if (arg === '--expected-version') options.expectedVersion = argv[++index] ?? null;
    else if (arg === '--expected-head') options.expectedHead = argv[++index] ?? null;
    else if (arg === '--json') options.json = true;
    else if (!arg.startsWith('--') && options.packageRoot === null) options.packageRoot = arg;
    else throw new Error(`未知参数 ${arg}`);
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`release-package: ${error.message}`);
    process.exit(2);
  }
  let buildResult = null;
  if (options.fromBuildJson !== null) {
    if (!existsSync(options.fromBuildJson)) {
      console.error(`release-package: 缺少构建结果 ${options.fromBuildJson}`);
      process.exit(2);
    }
    buildResult = JSON.parse(readFileSync(options.fromBuildJson, 'utf8'));
    if (options.packageRoot === null) options.packageRoot = buildResult.packageRoot ?? null;
  }
  if (options.packageRoot === null) {
    console.error('release-package: 需要 <packageRoot> 或 --from-build-json <file>');
    process.exit(2);
  }
  const result = validateReleasePackage(options.packageRoot, {
    repoRoot: options.repoRoot,
    expectedVersion: options.expectedVersion,
    expectedHead: options.expectedHead,
    buildResult,
  });
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    console.log(`release package ok: files=${result.summary.fileCount} bytes=${result.summary.totalBytes} exe=${result.summary.exeBytes} B`);
  } else {
    console.error(`release package FAILED: ${result.violations.length} violation(s)`);
    for (const violation of result.violations) console.error(`- ${violation}`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
