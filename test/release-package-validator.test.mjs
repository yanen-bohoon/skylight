import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_EXE_BYTES,
  sha256Of,
  validateReleasePackage,
} from '../scripts/ci/validate-release-package.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALIDATOR = path.join(ROOT, 'scripts/ci/validate-release-package.mjs');
const PROD_DEPS = Object.freeze({
  koffi: '^3.4.0',
  serialport: '^13.0.0',
  ssh2: '^1.17.0',
  ws: '^8.23.1',
});
const LOCK_VERSIONS = Object.freeze({
  koffi: '3.4.0',
  serialport: '13.0.0',
  ssh2: '1.17.0',
  ws: '8.23.1',
});

function write(root, relative, content) {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function listFiles(root, base = root, out = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const relative = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) listFiles(full, base, out);
    else out.push(relative);
  }
  return out.sort();
}

function fakePe() {
  const buffer = Buffer.alloc(MIN_EXE_BYTES);
  buffer.write('MZ', 0, 'ascii');
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write('PE\0\0', 0x80, 'ascii');
  buffer.writeUInt16LE(0x8664, 0x80 + 4);
  buffer.writeUInt16LE(0x20b, 0x80 + 24);
  buffer.writeUInt16LE(2, 0x80 + 24 + 68);
  return buffer;
}

function buildFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-validator-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const pkgRoot = path.join(dir, 'release', '明窗 0.5.0 正式包');
  const packageRoot = pkgRoot;
  const payload = path.join(packageRoot, 'payload');

  write(repo, 'package.json', JSON.stringify({ name: '@local/skylight', version: '0.5.0', dependencies: PROD_DEPS }));
  write(repo, 'package-lock.json', JSON.stringify({
    name: '@local/skylight',
    version: '0.5.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: '@local/skylight', version: '0.5.0', dependencies: PROD_DEPS },
      ...Object.fromEntries(Object.entries(LOCK_VERSIONS).map(([name, version]) => [`node_modules/${name}`, { version }])),
    },
  }));
  write(repo, 'app/main.mjs', '// app\n');
  write(repo, 'host/actions.js', 'export const value = 1;\n');
  write(repo, 'mcp/proxy.mjs', '// proxy\n');
  write(repo, 'scripts/serial-cli.mjs', '// cli\n');
  write(repo, 'build/icon.ico', Buffer.from('ICO-FAKE'));
  write(repo, 'icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  for (const installer of ['install.ps1', 'uninstall.ps1', 'rollback.ps1']) {
    write(repo, `deliverables/rune-prototype/scripts/b7-package/${installer}`, `# ${installer}\n`);
  }

  write(pkgRoot, 'payload/明窗.exe', fakePe());
  write(pkgRoot, 'payload/runtime/node.exe', 'FAKE-NODE-RUNTIME');
  write(pkgRoot, 'payload/runtime/LICENSE', 'FAKE-NODE-LICENSE');
  write(pkgRoot, 'payload/app/main.mjs', '// app\n');
  write(pkgRoot, 'payload/host/actions.js', 'export const value = 1;\n');
  write(pkgRoot, 'payload/mcp/proxy.mjs', '// proxy\n');
  write(pkgRoot, 'payload/scripts/serial-cli.mjs', '// cli\n');
  write(pkgRoot, 'payload/icon/icon.ico', Buffer.from('ICO-FAKE'));
  write(pkgRoot, 'payload/icon/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  for (const installer of ['install.ps1', 'uninstall.ps1', 'rollback.ps1']) {
    write(pkgRoot, installer, `# ${installer}\n`);
  }
  write(pkgRoot, 'payload/package.json', JSON.stringify({
    name: '@local/skylight', version: '0.5.0', private: true, productName: 'Skylight',
    type: 'module', main: 'app/main.mjs', dependencies: PROD_DEPS,
  }));
  const nodeSha = sha256Of(Buffer.from('FAKE-NODE-RUNTIME'));
  const licenseSha = sha256Of(Buffer.from('FAKE-NODE-LICENSE'));
  write(pkgRoot, 'payload/VERSION', [
    'product=Skylight',
    'version=0.5.0',
    'sourceHead=' + 'a'.repeat(40),
    'nodeVersion=v24.15.0',
    `nodeExeSha256=${nodeSha}`,
    `nodeLicenseSha256=${licenseSha}`,
  ].join('\n') + '\n');

  for (let index = 0; index < 8; index += 1) write(pkgRoot, `payload/node_modules/pkg${index}/index.js`, `export default ${index};\n`);
  for (const [name, version] of Object.entries(LOCK_VERSIONS)) {
    write(pkgRoot, `payload/node_modules/${name}/package.json`, JSON.stringify({ name, version }));
  }
  write(pkgRoot, 'payload/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node', 'native-koffi');
  write(pkgRoot, 'payload/node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/@serialport+bindings-cpp.node', 'native-serialport');
  write(pkgRoot, 'payload/node_modules/cpu-features/build/Release/cpufeatures.node', 'native-cpu');
  write(pkgRoot, 'payload/node_modules/ssh2/lib/protocol/crypto/build/Release/sshcrypto.node', 'native-ssh');

  const manifest = writeManifest(pkgRoot, { nodeSha, licenseSha });
  return {
    dir, repo, packageRoot, manifest, nodeSha, licenseSha,
    options: {
      repoRoot: repo,
      expectedVersion: '0.5.0',
      expectedHead: 'a'.repeat(40),
      expectedNodeSha256: nodeSha,
      expectedLicenseSha256: licenseSha,
    },
  };
}

function writeManifest(packageRoot, { nodeSha, licenseSha }) {
  const files = listFiles(packageRoot).filter((file) => file !== 'package-manifest.json');
  const entries = files.map((relative) => {
    const bytes = readFileSync(path.join(packageRoot, relative));
    return { path: relative, bytes: bytes.length, sha256: sha256Of(bytes) };
  });
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const exe = entries.find((entry) => entry.path === 'payload/明窗.exe');
  const manifest = {
    product: 'Skylight',
    version: '0.5.0',
    packageName: '明窗 0.5.0 正式包',
    builtAt: '2026-12-26T00:00:00.000Z',
    sourceHead: 'a'.repeat(40),
    sourceDirty: false,
    nodeVersion: 'v24.15.0',
    nodeExeSha256: nodeSha,
    nodeLicenseSha256: licenseSha,
    exeName: '明窗.exe',
    exeSha256: exe?.sha256 ?? null,
    files: entries,
    fileCount: entries.length,
    totalBytes,
  };
  writeFileSync(path.join(packageRoot, 'package-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

test('完整正式包通过资源完整性校验（manifest、PE、图标、源码树、runtime、node_modules）', (t) => {
  const fixture = buildFixture(t);
  const result = validateReleasePackage(fixture.packageRoot, {
    ...fixture.options,
    buildResult: {
      ok: true,
      packageRoot: fixture.packageRoot,
      fileCount: fixture.manifest.fileCount,
      totalBytes: fixture.manifest.totalBytes,
      exeSha256: fixture.manifest.exeSha256,
      sourceHead: 'a'.repeat(40),
    },
  });
  assert.deepEqual(result.violations, []);
  assert.equal(result.ok, true);
  assert.equal(result.summary.version, '0.5.0');
  assert.equal(result.summary.fileCount, fixture.manifest.fileCount);
});

test('资源被篡改或缺失会红：文件缺失、manifest 哈希不符、多余文件、图标与仓库不一致', (t) => {
  const missing = buildFixture(t);
  rmSync(path.join(missing.packageRoot, 'payload/host/actions.js'));
  assert.ok(
    validateReleasePackage(missing.packageRoot, missing.options).violations.some((line) => line.includes('actions.js')),
  );

  const tampered = buildFixture(t);
  write(tampered.packageRoot, 'payload/icon/icon.svg', '<svg>changed</svg>');
  const tamperedResult = validateReleasePackage(tampered.packageRoot, tampered.options);
  assert.ok(tamperedResult.violations.some((line) => line.includes('sha256 与 manifest 不一致')));
  assert.ok(tamperedResult.violations.some((line) => line.includes('icon.svg: 内容与仓库')));

  const extra = buildFixture(t);
  write(extra.packageRoot, 'payload/extra.txt', 'not in manifest');
  assert.ok(
    validateReleasePackage(extra.packageRoot, extra.options).violations.some((line) => line.includes('manifest 未列出')),
  );

  const repoDrift = buildFixture(t);
  write(repoDrift.repo, 'icon.svg', '<svg>repo changed</svg>');
  assert.ok(
    validateReleasePackage(repoDrift.packageRoot, repoDrift.options).violations.some((line) => line.includes('payload/icon/icon.svg')),
  );
});

test('二进制/资源/边界会红：PE subsystem 非 GUI、exe 过小、electron 回流、runtime 哈希不符', (t) => {
  const badSubsystem = buildFixture(t);
  const exePath = path.join(badSubsystem.packageRoot, 'payload/明窗.exe');
  const exe = fakePe();
  exe.writeUInt16LE(3, 0x80 + 24 + 68);
  writeFileSync(exePath, exe);
  writeManifest(badSubsystem.packageRoot, { nodeSha: badSubsystem.nodeSha, licenseSha: badSubsystem.licenseSha });
  assert.ok(
    validateReleasePackage(badSubsystem.packageRoot, badSubsystem.options).violations.some((line) => line.includes('subsystem=3')),
  );

  const tiny = buildFixture(t);
  const tinyExe = Buffer.alloc(32);
  tinyExe.write('MZ', 0, 'ascii');
  write(tiny.packageRoot, 'payload/明窗.exe', tinyExe);
  writeManifest(tiny.packageRoot, { nodeSha: tiny.nodeSha, licenseSha: tiny.licenseSha });
  assert.ok(
    validateReleasePackage(tiny.packageRoot, tiny.options).violations.some((line) => line.includes('体积')),
  );

  const electron = buildFixture(t);
  write(electron.packageRoot, 'payload/node_modules/electron/index.js', '// forbidden');
  writeManifest(electron.packageRoot, { nodeSha: electron.nodeSha, licenseSha: electron.licenseSha });
  assert.ok(
    validateReleasePackage(electron.packageRoot, electron.options).violations.some((line) => line.includes('electron')),
  );

  const badNode = buildFixture(t);
  write(badNode.packageRoot, 'payload/runtime/node.exe', 'WRONG-NODE');
  writeManifest(badNode.packageRoot, { nodeSha: badNode.nodeSha, licenseSha: badNode.licenseSha });
  assert.ok(
    validateReleasePackage(badNode.packageRoot, badNode.options).violations.some((line) => line.includes('固定发布口径')),
  );
});

test('构建结果与期望提交不一致会红', (t) => {
  const fixture = buildFixture(t);
  const result = validateReleasePackage(fixture.packageRoot, {
    ...fixture.options,
    buildResult: {
      ok: true,
      fileCount: fixture.manifest.fileCount,
      totalBytes: fixture.manifest.totalBytes,
      exeSha256: fixture.manifest.exeSha256,
      sourceHead: 'b'.repeat(40),
    },
  });
  assert.ok(result.violations.some((line) => line.includes('sourceHead')));
});

test('CLI 缺参数/缺构建结果/校验失败都非零退出，不静默跳过', (t) => {
  const fixture = buildFixture(t);
  const missingArgs = spawnSync(process.execPath, [VALIDATOR], { encoding: 'utf8' });
  assert.notEqual(missingArgs.status, 0);

  const missingBuild = spawnSync(process.execPath, [VALIDATOR, '--from-build-json', path.join(fixture.dir, 'missing.json')], { encoding: 'utf8' });
  assert.notEqual(missingBuild.status, 0);

  // 用默认固定 Node 哈希校验假包：必须红，不能悄悄放行。
  const mismatched = spawnSync(
    process.execPath,
    [VALIDATOR, fixture.packageRoot, '--repo', fixture.repo, '--expected-version', '0.5.0', '--expected-head', 'a'.repeat(40)],
    { encoding: 'utf8' },
  );
  assert.equal(mismatched.status, 1);
  assert.match(mismatched.stderr, /固定发布口径/);
});

test('DOT-006：VERSION sourceHead、生产依赖缺失/版本漂移、原生绑定缺失与依赖清单不符都会红（重算 manifest 也不能掩盖）', (t) => {
  const sourceHeadMismatch = buildFixture(t);
  const versionPath = path.join(sourceHeadMismatch.packageRoot, 'payload/VERSION');
  writeFileSync(versionPath, readFileSync(versionPath, 'utf8').replace(/sourceHead=.*/, `sourceHead=${'b'.repeat(40)}`));
  writeManifest(sourceHeadMismatch.packageRoot, { nodeSha: sourceHeadMismatch.nodeSha, licenseSha: sourceHeadMismatch.licenseSha });
  const sourceHeadResult = validateReleasePackage(sourceHeadMismatch.packageRoot, sourceHeadMismatch.options);
  assert.equal(sourceHeadResult.ok, false);
  assert.ok(sourceHeadResult.violations.some((line) => line.includes('payload/VERSION sourceHead')));

  for (const dependency of ['koffi', 'serialport']) {
    const missingDep = buildFixture(t);
    rmSync(path.join(missingDep.packageRoot, `payload/node_modules/${dependency}`), { recursive: true, force: true });
    writeManifest(missingDep.packageRoot, { nodeSha: missingDep.nodeSha, licenseSha: missingDep.licenseSha });
    const result = validateReleasePackage(missingDep.packageRoot, missingDep.options);
    assert.equal(result.ok, false);
    assert.ok(result.violations.some((line) => line.includes(`payload/node_modules/${dependency}`)));
  }

  const versionDrift = buildFixture(t);
  write(versionDrift.packageRoot, 'payload/node_modules/koffi/package.json', JSON.stringify({ name: 'koffi', version: '3.3.0' }));
  writeManifest(versionDrift.packageRoot, { nodeSha: versionDrift.nodeSha, licenseSha: versionDrift.licenseSha });
  assert.ok(validateReleasePackage(versionDrift.packageRoot, versionDrift.options).violations.some((line) => line.includes('版本 3.3.0 与锁定版本 3.4.0 不一致')));

  const missingNative = buildFixture(t);
  rmSync(path.join(missingNative.packageRoot, 'payload/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node'));
  writeManifest(missingNative.packageRoot, { nodeSha: missingNative.nodeSha, licenseSha: missingNative.licenseSha });
  assert.ok(validateReleasePackage(missingNative.packageRoot, missingNative.options).violations.some((line) => line.includes('缺少原生绑定 koffi')));

  const missingSerialNative = buildFixture(t);
  rmSync(path.join(missingSerialNative.packageRoot, 'payload/node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/@serialport+bindings-cpp.node'));
  writeManifest(missingSerialNative.packageRoot, { nodeSha: missingSerialNative.nodeSha, licenseSha: missingSerialNative.licenseSha });
  assert.ok(validateReleasePackage(missingSerialNative.packageRoot, missingSerialNative.options).violations.some((line) => line.includes('缺少原生绑定 serialport')));

  const depListDrift = buildFixture(t);
  const payloadPkgPath = path.join(depListDrift.packageRoot, 'payload/package.json');
  const payloadPkg = JSON.parse(readFileSync(payloadPkgPath, 'utf8'));
  delete payloadPkg.dependencies.ws;
  writeFileSync(payloadPkgPath, JSON.stringify(payloadPkg));
  writeManifest(depListDrift.packageRoot, { nodeSha: depListDrift.nodeSha, licenseSha: depListDrift.licenseSha });
  assert.ok(validateReleasePackage(depListDrift.packageRoot, depListDrift.options).violations.some((line) => line.includes('生产依赖清单')));

  const missingExeHash = buildFixture(t);
  const manifestPath = path.join(missingExeHash.packageRoot, 'package-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  delete manifest.exeSha256;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  assert.ok(validateReleasePackage(missingExeHash.packageRoot, missingExeHash.options).violations.some((line) => line.includes('manifest.exeSha256')));
});
