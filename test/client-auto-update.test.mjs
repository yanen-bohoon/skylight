import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';

import {
  DEFAULT_CHANNEL,
  MANIFEST_SCHEMA_VERSION,
  UpdateError,
  assertFeedUrlAllowed,
  compareReleaseVersions,
  compareSemver,
  decodeEd25519Signature,
  manifestUrlForChannel,
  packageVersionsForManifest,
  parseSignedReleaseManifest,
  parseTrustedPublicKey,
  parseVersionFile,
  resolveChannel,
  selectWindowsAsset,
  validatePackageVersion,
  validateReleaseManifest,
} from '../app/update/contract.mjs';
import { extractZip } from '../app/update/archive.mjs';
import {
  PRODUCTION_UPDATE_CONFIG,
  PRODUCTION_UPDATE_FEED_URL,
  PRODUCTION_UPDATE_PUBLIC_KEY,
  isEmptyBuiltinUpdateConfig,
  loadBuiltinUpdateConfig,
  parseStrictJson,
  resolveUpdateConfigMode,
} from '../app/update/builtin-config.mjs';
import {
  applyStagedUpdate,
  canonicalizeTargetPath,
  checkForUpdate,
  loadUpdateConfig,
  recoverPendingUpdate,
  sameTargetPath,
} from '../app/update/engine.mjs';
import {
  acquireUpdateActivityLease,
  beginHostHardwareOperation,
  endHostHardwareOperation,
  forceUpdateActivityLease,
  handoffUpdateActivityLease,
  markUpdateActivityLease,
  readUpdateActivityLease,
  releaseUpdateActivityLease,
  takeoverUpdateActivityLease,
  updateActivityPaths,
  withUpdateActivityLock,
} from '../host/update-activity-lease.js';
import {
  CHECKSUMS_NAME as RELEASE_CHECKSUMS_NAME,
  MANIFEST_NAME as RELEASE_MANIFEST_NAME,
  MANIFEST_SIGNATURE_NAME as RELEASE_MANIFEST_SIGNATURE_NAME,
  allowedPublicAssets as releaseAllowedPublicAssets,
  buildReleaseNotes,
  createSignedReleaseArtifacts,
  packageAssetName as releasePackageAssetName,
  signReleaseWithoutPublish,
  stageReleaseBundle,
} from '../scripts/ci/release-automation.mjs';
import { MIN_EXE_BYTES, sha256Of, validateReleasePackage } from '../scripts/ci/validate-release-package.mjs';
import { actionHarness } from './action-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(ROOT, 'app', 'update', 'runner.mjs');
const SCRIPT_DIR = path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts', 'b7-package');
const EXE_NAME = '\u660e\u7a97.exe';
const SHA = 'a'.repeat(40);
const SOURCE_SHA_V2 = 'b'.repeat(40);

const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');

const origRealpathNative = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

function stripWinExtendedPrefix(rawPath) {
  const value = String(rawPath);
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

function canonicalFsPath(rawPath) {
  let current = path.resolve(stripWinExtendedPrefix(rawPath));
  const tail = [];
  for (;;) {
    try {
      let resolved = stripWinExtendedPrefix(origRealpathNative(current));
      if (tail.length > 0) resolved = path.join(resolved, ...tail.reverse());
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        const fallback = tail.length > 0 ? path.join(current, ...tail.reverse()) : current;
        return process.platform === 'win32' ? fallback.toLowerCase() : fallback;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function sameFsPath(left, right) {
  return canonicalFsPath(left) === canonicalFsPath(right);
}

const CHILD_CANONICAL_PATH_SRC = [
  'const _origRealpathNative = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;',
  'const _stripWinExt = (v) => { const s = String(v); if (s.startsWith("\\\\\\\\?\\\\UNC\\\\")) return "\\\\\\\\" + s.slice(8); if (s.startsWith("\\\\\\\\?\\\\")) return s.slice(4); return s; };',
  'const canonicalFsPath = (rawPath) => {',
  '  let cur = path.resolve(_stripWinExt(rawPath));',
  '  const tail = [];',
  '  for (;;) {',
  '    try {',
  '      let res = _stripWinExt(_origRealpathNative(cur));',
  '      if (tail.length > 0) res = path.join(res, ...tail.reverse());',
  '      return process.platform === "win32" ? res.toLowerCase() : res;',
  '    } catch {',
  '      const parent = path.dirname(cur);',
  '      if (parent === cur) {',
  '        const fb = tail.length > 0 ? path.join(cur, ...tail.reverse()) : cur;',
  '        return process.platform === "win32" ? fb.toLowerCase() : fb;',
  '      }',
  '      tail.push(path.basename(cur));',
  '      cur = parent;',
  '    }',
  '  }',
  '};',
].join('\n');

function tempDir(t, prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function write(root, relative, content) {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function parseJsonOutput(stdout) {
  const text = String(stdout).replace(/^\uFEFF/, '').trim();
  assert.ok(text !== '', `expected JSON output, got: ${JSON.stringify(stdout)}`);
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
    return JSON.parse(lines[lines.length - 1]);
  }
}

function testKeys() {
  return generateKeyPairSync('ed25519');
}

function publicKeyPem(keys) {
  return keys.publicKey.export({ format: 'pem', type: 'spki' }).toString();
}

function publicKeyRawBase64(keys) {
  const der = keys.publicKey.export({ format: 'der', type: 'spki' });
  return der.subarray(der.length - 32).toString('base64');
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function createZip(entries, { deflate = false } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = String(entry.name);
    const isDir = entry.dir === true || name.endsWith('/');
    const data = isDir ? Buffer.alloc(0) : Buffer.from(entry.data ?? '');
    const method = deflate && !isDir ? 8 : 0;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    const external = entry.externalAttrs ?? (isDir ? ((0o040755 << 16) >>> 0) : ((0o100644 << 16) >>> 0));
    central.writeUInt32LE(external >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += 30 + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function zipDirectory(dir, { deflate = true, rootName = 'package-root' } = {}) {
  const entries = [];
  const walk = (current, base) => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = base ? `${base}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`fixture package must not contain symlinks: ${rel}`);
      if (st.isDirectory()) {
        entries.push({ name: `${rel}/`, dir: true });
        walk(full, rel);
      } else {
        entries.push({ name: rel, data: readFileSync(full) });
      }
    }
  };
  walk(dir, rootName);
  return createZip(entries, { deflate });
}

function createPackage(root, name, { version, sourceHead = SHA, sourceDirty = 'false', exeBytes = null, extra = {} } = {}) {
  const pkg = path.join(root, name);
  mkdirSync(path.join(pkg, 'payload'), { recursive: true });
  for (const script of ['install.ps1', 'rollback.ps1', 'uninstall.ps1']) {
    copyFileSync(path.join(SCRIPT_DIR, script), path.join(pkg, script));
  }
  writeFileSync(path.join(pkg, 'payload', EXE_NAME), exeBytes ?? Buffer.from(`MZ-SKYLIGHT-${version}`));
  writeFileSync(
    path.join(pkg, 'payload', 'VERSION'),
    [
      'product=Skylight',
      `version=${version}`,
      `sourceHead=${sourceHead}`,
      `sourceDirty=${sourceDirty}`,
      'builtAt=2026-12-29T00:00:00.000Z',
      '',
    ].join('\n'),
  );
  for (const [relative, content] of Object.entries(extra)) {
    writeFileSync(path.join(pkg, 'payload', relative), content);
  }
  return pkg;
}

function createReleaseFixture({
  keys,
  packageDir,
  version = '0.6.0',
  sourceSha = SOURCE_SHA_V2,
  channel = 'stable',
  assetName = `skylight-${version}-windows-x64.zip`,
  mutateManifest = null,
}) {
  const assetBytes = zipDirectory(packageDir);
  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    version,
    sourceSha,
    channel,
    notes: `Skylight ${version}`,
    assets: [
      {
        name: assetName,
        sha256: sha256Hex(assetBytes),
        signature: sign(null, assetBytes, keys.privateKey).toString('base64'),
      },
    ],
  };
  if (typeof mutateManifest === 'function') mutateManifest(manifest);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const signatureBytes = sign(null, manifestBytes, keys.privateKey);
  return { manifest, manifestBytes, signatureBytes, assetBytes, assetName };
}

function startFeedServer(t, routes) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const body = routes[pathname];
    if (body === undefined || body === null) {
      res.writeHead(404, { connection: 'close' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': pathname.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      connection: 'close',
    });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => {
        server.closeAllConnections?.();
        server.close(done);
      }));
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function feedRoutes(fixture, basePath = '/feed', channel = 'stable') {
  return {
    [`${basePath}/${channel}/release-manifest.json`]: fixture.manifestBytes,
    [`${basePath}/${channel}/release-manifest.json.sig`]: fixture.signatureBytes,
    [`${basePath}/${channel}/${fixture.assetName}`]: fixture.assetBytes,
  };
}

function directConfig(storageRoot, { feedUrl, publicKey, channel = 'stable', testMode = true }) {
  return {
    storageRoot,
    updateRoot: path.join(storageRoot, 'update'),
    feedUrl,
    publicKey,
    channel,
    testMode,
  };
}

function writeInstalledVersion(installDir, version) {
  write(installDir, 'VERSION', `product=Skylight\nversion=${version}\nsourceHead=${SHA}\nsourceDirty=false\n`);
}

function snapshotTree(root) {
  const result = {};
  if (!existsSync(root)) return result;
  const walk = (dir, base) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = base ? `${base}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) result[rel] = { type: 'symlink', target: readlinkSync(full) };
      else if (st.isDirectory()) {
        result[rel] = { type: 'directory' };
        walk(full, rel);
      } else result[rel] = { type: 'file', base64: readFileSync(full).toString('base64') };
    }
  };
  walk(root, '');
  return result;
}

function findPowerShell() {
  if (process.platform !== 'win32') return null;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const full = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell.exe';
}

function runPowerShellFile(script, args = [], extraEnv = {}, timeoutMs = 120_000) {
  const powershell = findPowerShell();
  assert.ok(powershell !== null, 'PowerShell is required');
  return spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    env: { ...process.env, ...extraEnv },
  });
}

function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`timed out waiting for ${label}`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

function installFixturePackage(pkg, target) {
  const result = runPowerShellFile(path.join(pkg, 'install.ps1'), ['-Target', target, '-NoShortcuts']);
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  assert.equal(parseJsonOutput(result.stdout).ok, true);
}

function readInstallManifest(target) {
  return JSON.parse(readFileSync(path.join(target, 'install-manifest.json'), 'utf8'));
}

function runRunner(args, env) {
  const result = spawnSync(process.execPath, [RUNNER, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  return { ...result, json: result.stdout.trim() === '' ? null : parseJsonOutput(result.stdout) };
}

function runRunnerAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER, ...args], {
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => {
      try {
        resolve({ status, stdout, stderr, json: stdout.trim() === '' ? null : parseJsonOutput(stdout) });
      } catch (error) {
        reject(error);
      }
    });
  });
}

/** 隔离环境变量，避免宿主机上的 SKYLIGHT_UPDATE_* / SKYLIGHT_HOME 污染 CLI 子进程断言。 */
function cleanRunnerEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('SKYLIGHT_UPDATE_') || upper === 'SKYLIGHT_HOME' || upper === 'IO_WORKBENCH_HOME') continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function runRunnerAt(runnerPath, args, env = {}) {
  const result = spawnSync(process.execPath, [runnerPath, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: cleanRunnerEnv(env),
  });
  return { ...result, json: result.stdout.trim() === '' ? null : parseJsonOutput(result.stdout) };
}

/**
 * 构造隔离打包夹具：按正式 payload 布局复制 app/update 与 host，CLI 子进程只能解析到
 * 夹具内的随包 builtin-config.json，无法触碰仓库工作树里的占位文件。
 * `builtinConfig`：undefined 保留仓库占位；null 删除；字符串则写入指定损坏内容。
 */
function buildIsolatedUpdatePayload(t, { builtinConfig } = {}) {
  const root = tempDir(t, 'update-cli-payload-');
  const payload = path.join(root, 'payload');
  cpSync(path.join(ROOT, 'app', 'update'), path.join(payload, 'app', 'update'), { recursive: true });
  cpSync(path.join(ROOT, 'host'), path.join(payload, 'host'), { recursive: true });
  writeFileSync(path.join(payload, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  const builtinPath = path.join(payload, 'app', 'update', 'builtin-config.json');
  if (builtinConfig === null) unlinkSync(builtinPath);
  else if (typeof builtinConfig === 'string') writeFileSync(builtinPath, builtinConfig, 'utf8');
  return {
    root,
    payload,
    runner: path.join(payload, 'app', 'update', 'runner.mjs'),
    builtinPath,
  };
}

// ────────────────────────────── contract ──────────────────────────────

test('update contract: validates manifest schema, channel, assets and Ed25519 detached + asset signatures', () => {
  const keys = testKeys();
  const other = testKeys();
  const root = mkdtempSync(path.join(os.tmpdir(), 'update-contract-'));
  try {
    const pkg = createPackage(root, 'pkg', { version: '0.6.0', sourceHead: SOURCE_SHA_V2 });
    const fixture = createReleaseFixture({ keys, packageDir: pkg });

    const pemKey = parseTrustedPublicKey(publicKeyPem(keys));
    const rawKey = parseTrustedPublicKey(publicKeyRawBase64(keys));
    const escapedPemKey = parseTrustedPublicKey(publicKeyPem(keys).replace(/\n/g, '\\n'));
    const spkiDerBase64 = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const derKey = parseTrustedPublicKey(spkiDerBase64);
    assert.equal(escapedPemKey.asymmetricKeyType, 'ed25519');
    assert.equal(derKey.asymmetricKeyType, 'ed25519');
    assert.equal(fixture.signatureBytes.length, 64, 'detached manifest signature is raw 64-byte Ed25519');
    const parsed = parseSignedReleaseManifest(fixture.manifestBytes, fixture.signatureBytes, pemKey, { expectedChannel: 'stable' });
    assert.equal(
      parseSignedReleaseManifest(
        fixture.manifestBytes,
        Buffer.from(fixture.signatureBytes.toString('base64')),
        pemKey,
      ).version,
      '0.6.0',
      'base64 detached signature remains accepted for compatibility',
    );
    assert.equal(parsed.version, '0.6.0');
    assert.equal(parsed.channel, 'stable');
    assert.equal(parsed.sourceSha, SOURCE_SHA_V2);
    assert.equal(parseSignedReleaseManifest(fixture.manifestBytes, fixture.signatureBytes, rawKey).version, '0.6.0');
    assert.equal(selectWindowsAsset(parsed).name, fixture.assetName);

    const tampered = Buffer.from(fixture.manifestBytes);
    tampered[tampered.indexOf(Buffer.from('0.6.0'))] = '7'.charCodeAt(0);
    assert.throws(
      () => parseSignedReleaseManifest(tampered, fixture.signatureBytes, pemKey),
      (error) => error instanceof UpdateError && error.code === 'manifest-signature-invalid',
    );
    assert.throws(
      () => parseSignedReleaseManifest(fixture.manifestBytes, fixture.signatureBytes, parseTrustedPublicKey(publicKeyPem(other))),
      (error) => error instanceof UpdateError && error.code === 'manifest-signature-invalid',
    );
    assert.throws(
      () => parseSignedReleaseManifest(fixture.manifestBytes, 'not-base64', pemKey),
      (error) => error instanceof UpdateError && error.code === 'signature-invalid',
    );

    const invalidCases = [
      [{ schemaVersion: 2 }, 'manifest-schema-invalid'],
      [{ channel: 'beta' }, 'manifest-schema-invalid'],
      [{ sourceSha: 'xyz' }, 'manifest-schema-invalid'],
      [{ version: 'not-semver' }, 'manifest-schema-invalid'],
      [{ notes: 123 }, 'manifest-schema-invalid'],
      [{ assets: [] }, 'manifest-schema-invalid'],
      [{ assets: [{ name: '../evil.zip', sha256: '0'.repeat(64), signature: 'x' }] }, 'manifest-schema-invalid'],
      [{ assets: [{ name: 'a.zip', sha256: '0'.repeat(63), signature: 'x' }] }, 'manifest-schema-invalid'],
      [{ assets: [{ name: 'a.zip', sha256: '0'.repeat(64), signature: '' }] }, 'manifest-schema-invalid'],
    ];
    for (const [patch, code] of invalidCases) {
      const manifest = structuredClone(fixture.manifest);
      Object.assign(manifest, patch);
      assert.throws(
        () => validateReleaseManifest(manifest),
        (error) => error instanceof UpdateError && error.code === code,
        `expected ${code} for ${JSON.stringify(patch)}`,
      );
    }
    assert.throws(
      () => parseSignedReleaseManifest(fixture.manifestBytes, fixture.signatureBytes, pemKey, { expectedChannel: 'nightly' }),
      (error) => error instanceof UpdateError && error.code === 'channel-mismatch',
    );
    assert.throws(
      () => parseTrustedPublicKey(''),
      (error) => error instanceof UpdateError && error.code === 'trusted-public-key-invalid',
    );
    assert.throws(
      () => decodeEd25519Signature('AQID'),
      (error) => error instanceof UpdateError && error.code === 'signature-invalid',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('update contract: semver ordering, stable default, nightly opt-in and feed URL policy', () => {
  assert.equal(DEFAULT_CHANNEL, 'stable');
  assert.equal(resolveChannel(undefined), 'stable');
  assert.equal(resolveChannel(''), 'stable');
  assert.equal(resolveChannel('nightly'), 'nightly');
  assert.equal(resolveChannel(' Nightly '), 'nightly');
  assert.throws(() => resolveChannel('beta'), (error) => error instanceof UpdateError && error.code === 'channel-invalid');

  assert.equal(compareSemver('0.6.0', '0.5.0'), 1);
  assert.equal(compareSemver('0.5.0', '0.6.0'), -1);
  assert.equal(compareSemver('0.5.0', '0.5.0'), 0);
  assert.equal(compareSemver('0.6.0-nightly.2', '0.6.0-nightly.1'), 1);
  assert.equal(compareSemver('0.6.0', '0.6.0-nightly.9'), 1);
  assert.equal(compareSemver('0.6.0+build.1', '0.6.0+build.2'), 0);
  assert.throws(() => compareSemver('0.6', '0.5.0'), (error) => error instanceof UpdateError && error.code === 'version-invalid');

  const stableManifest = { version: '0.5.0', channel: 'stable' };
  const nightlyManifest = { version: '0.5.0-nightly.20261229', channel: 'nightly' };
  const nextNightly = { version: '0.5.0-nightly.20261230', channel: 'nightly' };
  // Same-version stable is idempotent; opt-in nightly may install over the same base version once.
  assert.equal(compareReleaseVersions(stableManifest, { version: '0.5.0', channel: 'stable' }), 0);
  assert.equal(compareReleaseVersions(nightlyManifest, { version: '0.5.0', channel: 'stable' }), 1);
  assert.equal(compareReleaseVersions(nightlyManifest, { version: '0.5.0', channel: null }), 1);
  // Once on nightly, only a newer nightly date (or higher core) updates; same nightly is idempotent; older date downgrades.
  assert.equal(compareReleaseVersions(nightlyManifest, { version: '0.5.0-nightly.20261229', channel: 'nightly' }), 0);
  assert.equal(compareReleaseVersions(nextNightly, { version: '0.5.0-nightly.20261229', channel: 'nightly' }), 1);
  assert.equal(compareReleaseVersions(nightlyManifest, { version: '0.5.0-nightly.20261230', channel: 'nightly' }), -1);
  // Switching back to stable same base is allowed (stable > same-base prerelease).
  assert.equal(compareReleaseVersions(stableManifest, { version: '0.5.0-nightly.20261229', channel: 'nightly' }), 1);
  assert.equal(compareReleaseVersions(stableManifest, { version: '0.5.0-nightly.20261229', channel: 'stable' }), 1);
  // Higher stable is not blocked by the nightly opt-in rule.
  assert.equal(compareReleaseVersions({ version: '0.4.0-nightly.20261229', channel: 'nightly' }, { version: '0.5.0', channel: 'stable' }), -1);

  assert.equal(manifestUrlForChannel('https://releases.example/feed', 'stable'), 'https://releases.example/feed/stable/release-manifest.json');
  assert.equal(manifestUrlForChannel('https://releases.example/{channel}/manifest', 'nightly'), 'https://releases.example/nightly/manifest');
  assert.equal(
    assertFeedUrlAllowed('https://releases.example/feed/stable/release-manifest.json', { testMode: false }).protocol,
    'https:',
  );
  assert.throws(
    () => assertFeedUrlAllowed('http://releases.example/feed', { testMode: false }),
    (error) => error instanceof UpdateError && error.code === 'feed-url-insecure',
  );
  assert.throws(
    () => assertFeedUrlAllowed('http://127.0.0.1:8080/feed', { testMode: false }),
    (error) => error instanceof UpdateError && error.code === 'feed-url-insecure',
  );
  assert.equal(
    assertFeedUrlAllowed('http://127.0.0.1:8080/feed', { testMode: true }).hostname,
    '127.0.0.1',
  );
  assert.throws(
    () => assertFeedUrlAllowed('http://192.168.1.2/feed', { testMode: true }),
    (error) => error instanceof UpdateError && error.code === 'feed-url-insecure',
  );
});

test('update contract: package VERSION rejects dirty/test packages and source or version mismatches', () => {
  const manifest = { version: '0.6.0', sourceSha: SOURCE_SHA_V2 };
  const good = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=false\n`;
  const parsed = parseVersionFile(good);
  assert.equal(parsed.version, '0.6.0');
  assert.equal(parsed.sourceDirty, 'false');
  assert.equal(validatePackageVersion({ versionText: good, manifest }).version, '0.6.0');

  // b7-build-release.ps1 的 PowerShell 布尔插值为 False/True；干净包兼容大小写，脏包仍拒绝。
  const powerShellClean = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=False\n`;
  assert.equal(validatePackageVersion({ versionText: powerShellClean, manifest }).version, '0.6.0');
  const powerShellDirty = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=True\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: powerShellDirty, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-release-dirty',
  );

  // 合法 False 大小写变体仍兼容（PowerShell 输出 False；大小写不敏感比较）。
  const powerShellLowerClean = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=false\n`;
  assert.equal(validatePackageVersion({ versionText: powerShellLowerClean, manifest }).version, '0.6.0');
  const powerShellMixedClean = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=fAlSe\n`;
  assert.equal(validatePackageVersion({ versionText: powerShellMixedClean, manifest }).version, '0.6.0');
  const powerShellUpperDirty = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=TRUE\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: powerShellUpperDirty, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-release-dirty',
  );

  // 重复字段必须拒绝（不能后写覆盖）：先脏后净与先净后脏两种顺序都失败关闭，
  // 与发布端 fetch-release-package 的重复键拒绝语义保持一致。
  const duplicateDirtyThenClean = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=True\nsourceDirty=False\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: duplicateDirtyThenClean, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-version-invalid',
  );
  const duplicateCleanThenDirty = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=False\nsourceDirty=True\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: duplicateCleanThenDirty, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-version-invalid',
  );
  assert.throws(
    () => parseVersionFile(duplicateDirtyThenClean),
    (error) => error instanceof UpdateError && error.code === 'package-version-invalid',
  );
  const duplicateVersion = `product=Skylight\nversion=0.6.0\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=false\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: duplicateVersion, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-version-invalid',
  );

  const dirty = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=true\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: dirty, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-release-dirty',
  );
  const missingDirty = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: missingDirty, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-release-dirty',
  );
  const wrongSource = `product=Skylight\nversion=0.6.0\nsourceHead=${'c'.repeat(40)}\nsourceDirty=false\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: wrongSource, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-source-mismatch',
  );
  const wrongVersion = `product=Skylight\nversion=0.6.1\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=false\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: wrongVersion, manifest }),
    (error) => error instanceof UpdateError && error.code === 'package-version-mismatch',
  );

  // item 259 nightly: manifest version is X.Y.Z-nightly.YYYYMMDD while payload/VERSION stays X.Y.Z.
  const nightlyManifest = { version: '0.6.0-nightly.20261229', sourceSha: SOURCE_SHA_V2, channel: 'nightly' };
  assert.deepEqual(packageVersionsForManifest(nightlyManifest), ['0.6.0-nightly.20261229', '0.6.0']);
  const nightlyBase = `product=Skylight\nversion=0.6.0\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=false\n`;
  assert.equal(validatePackageVersion({ versionText: nightlyBase, manifest: nightlyManifest }).version, '0.6.0');
  const nightlyExact = `product=Skylight\nversion=0.6.0-nightly.20261229\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=false\n`;
  assert.equal(validatePackageVersion({ versionText: nightlyExact, manifest: nightlyManifest }).version, '0.6.0-nightly.20261229');
  const nightlyWrongBase = `product=Skylight\nversion=0.6.1\nsourceHead=${SOURCE_SHA_V2}\nsourceDirty=false\n`;
  assert.throws(
    () => validatePackageVersion({ versionText: nightlyWrongBase, manifest: nightlyManifest }),
    (error) => error instanceof UpdateError && error.code === 'package-version-mismatch',
  );
  // Stable must still require exact equality even with a pre-release suffix.
  assert.throws(
    () => validatePackageVersion({ versionText: nightlyBase, manifest: { ...nightlyManifest, channel: 'stable', version: '0.6.0-nightly.20261229' } }),
    (error) => error instanceof UpdateError && error.code === 'package-version-mismatch',
  );
});

// ────────────────────────────── archive ──────────────────────────────

test('update archive: extracts safely and rejects traversal, absolute paths, symlinks and duplicates', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'update-archive-'));
  try {
    const goodZip = createZip([
      { name: 'install.ps1', data: 'Write-Output ok' },
      { name: 'payload/', dir: true },
      { name: 'payload/VERSION', data: 'version=0.6.0\n' },
    ], { deflate: true });
    const dest = path.join(root, 'good');
    const result = extractZip(goodZip, dest);
    assert.ok(result.entries.includes('install.ps1'));
    assert.equal(readFileSync(path.join(dest, 'payload', 'VERSION'), 'utf8'), 'version=0.6.0\n');

    for (const [entry, label] of [
      [{ name: '../evil.txt', data: 'bad' }, 'traversal'],
      [{ name: 'nested/../../evil.txt', data: 'bad' }, 'nested traversal'],
      [{ name: '/absolute.txt', data: 'bad' }, 'absolute'],
      [{ name: 'C:/windows.txt', data: 'bad' }, 'drive path'],
      [{ name: 'link', data: 'target', externalAttrs: (0o120777 << 16) >>> 0 }, 'symlink'],
      [{ name: 'dup.txt', data: 'one' }, 'duplicate'],
      [{ name: './dup.txt', data: 'two' }, 'duplicate normalized'],
    ]) {
      const entries = label.startsWith('duplicate') || label === 'duplicate normalized'
        ? [{ name: 'dup.txt', data: 'one' }, entry]
        : [entry];
      const zip = createZip(entries);
      const out = path.join(root, label.replace(/\s+/g, '-'));
      assert.throws(
        () => extractZip(zip, out),
        (error) => error instanceof UpdateError && error.code.startsWith('archive-'),
        `expected archive rejection for ${label}`,
      );
      assert.equal(existsSync(path.join(root, 'evil.txt')), false);
      assert.equal(existsSync(path.join(root, 'absolute.txt')), false);
      assert.equal(existsSync(path.join(root, 'windows.txt')), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ────────────────────────────── check / fail closed ──────────────────────────────

test('update check: missing trusted key or feed fails closed and reports unavailable', async (t) => {
  const keys = testKeys();
  const root = tempDir(t, 'update-check-');
  const storageRoot = path.join(root, 'storage');
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');
  const pkg = createPackage(root, 'pkg', { version: '0.6.0', sourceHead: SOURCE_SHA_V2 });
  const fixture = createReleaseFixture({ keys, packageDir: pkg });
  const base = await startFeedServer(t, feedRoutes(fixture));

  let fetchCalls = 0;
  const spyFetch = async (...args) => { fetchCalls += 1; return fetch(...args); };

  const noKey = await checkForUpdate({
    config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: '', channel: 'stable' }),
    installDir,
    fetchImpl: spyFetch,
  });
  assert.equal(noKey.ok, true);
  assert.equal(noKey.status, 'unavailable');
  assert.equal(noKey.reason, 'trusted-public-key-missing');
  assert.equal(fetchCalls, 0, 'missing key must not fetch anything');
  assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false);

  const noFeed = await checkForUpdate({
    config: directConfig(storageRoot, { feedUrl: '', publicKey: publicKeyPem(keys), channel: 'stable' }),
    installDir,
    fetchImpl: spyFetch,
  });
  assert.equal(noFeed.status, 'unavailable');
  assert.equal(noFeed.reason, 'feed-url-missing');
  assert.equal(fetchCalls, 0);

  const unreachable = await checkForUpdate({
    config: directConfig(root, { feedUrl: 'http://127.0.0.1:1/feed', publicKey: publicKeyPem(keys), channel: 'stable' }),
    installDir,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(unreachable.ok, true);
  assert.equal(unreachable.status, 'unavailable');
  assert.equal(unreachable.reason, 'feed-unreachable');
});

test('update check: bad signature, channel and asset hash/signature fail closed without staging or applying', async (t) => {
  const keys = testKeys();
  const other = testKeys();
  const root = tempDir(t, 'update-reject-');
  const pkg = createPackage(root, 'pkg', { version: '0.6.0', sourceHead: SOURCE_SHA_V2 });
  const fixture = createReleaseFixture({ keys, packageDir: pkg });

  // 1. Tampered detached manifest signature.
  {
    const storageRoot = path.join(root, 's-sig');
    const installDir = path.join(root, 'i-sig');
    writeInstalledVersion(installDir, '0.5.0');
    const tamperedRoutes = feedRoutes(fixture);
    const sigRoute = '/feed/stable/release-manifest.json.sig';
    tamperedRoutes[sigRoute] = sign(null, Buffer.from('other'), other.privateKey);
    const base = await startFeedServer(t, tamperedRoutes);
    const result = await checkForUpdate({
      config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys) }),
      installDir,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, 'manifest-signature-invalid');
    assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false);
    assert.equal(readdirSync(storageRoot, { withFileTypes: true }).some((entry) => entry.name.startsWith('stage-')), false);
  }

  // 2. Manifest channel mismatch (stable default refuses a nightly manifest).
  {
    const storageRoot = path.join(root, 's-channel');
    const installDir = path.join(root, 'i-channel');
    writeInstalledVersion(installDir, '0.5.0');
    const nightly = createReleaseFixture({ keys, packageDir: pkg, channel: 'nightly' });
    const base = await startFeedServer(t, feedRoutes(nightly, '/feed', 'stable'));
    const result = await checkForUpdate({
      config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys), channel: 'stable' }),
      installDir,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, 'channel-mismatch');
  }

  // 3. Asset SHA-256 mismatch.
  {
    const storageRoot = path.join(root, 's-hash');
    const installDir = path.join(root, 'i-hash');
    writeInstalledVersion(installDir, '0.5.0');
    const bad = createReleaseFixture({ keys, packageDir: pkg, mutateManifest: (manifest) => { manifest.assets[0].sha256 = '0'.repeat(64); } });
    const base = await startFeedServer(t, feedRoutes(bad));
    const result = await checkForUpdate({
      config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys) }),
      installDir,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, 'asset-sha256-mismatch');
    assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false);
  }

  // 4. Asset Ed25519 signature mismatch.
  {
    const storageRoot = path.join(root, 's-asset-sig');
    const installDir = path.join(root, 'i-asset-sig');
    writeInstalledVersion(installDir, '0.5.0');
    const bad = createReleaseFixture({ keys, packageDir: pkg, mutateManifest: (manifest) => { manifest.assets[0].signature = sign(null, Buffer.from('other'), other.privateKey).toString('base64'); } });
    const base = await startFeedServer(t, feedRoutes(bad));
    const result = await checkForUpdate({
      config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys) }),
      installDir,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, 'asset-signature-invalid');
    assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false);
  }

  // 5. Dirty/test package rejected by payload/VERSION sourceDirty.
  {
    const storageRoot = path.join(root, 's-dirty');
    const installDir = path.join(root, 'i-dirty');
    writeInstalledVersion(installDir, '0.5.0');
    const dirtyPkg = createPackage(root, 'dirty-pkg', { version: '0.6.0', sourceHead: SOURCE_SHA_V2, sourceDirty: 'true' });
    const dirty = createReleaseFixture({ keys, packageDir: dirtyPkg });
    const base = await startFeedServer(t, feedRoutes(dirty));
    const result = await checkForUpdate({
      config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys) }),
      installDir,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, 'package-release-dirty');
    assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false);
  }

  // 6. Archive traversal entry rejected.
  {
    const storageRoot = path.join(root, 's-zip');
    const installDir = path.join(root, 'i-zip');
    writeInstalledVersion(installDir, '0.5.0');
    const evilZip = createZip([
      { name: 'install.ps1', data: 'x' },
      { name: '../escape.txt', data: 'bad' },
    ]);
    const manifest = {
      schemaVersion: 1,
      version: '0.6.0',
      sourceSha: SOURCE_SHA_V2,
      channel: 'stable',
      notes: 'x',
      assets: [{ name: 'skylight-0.6.0-windows-x64.zip', sha256: sha256Hex(evilZip), signature: sign(null, evilZip, keys.privateKey).toString('base64') }],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const routes = feedRoutes({
      manifestBytes,
      signatureBytes: sign(null, manifestBytes, keys.privateKey),
      assetName: manifest.assets[0].name,
      assetBytes: evilZip,
    });
    const base = await startFeedServer(t, routes);
    const result = await checkForUpdate({
      config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys) }),
      installDir,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason, 'archive-unsafe-entry');
    assert.equal(existsSync(path.join(root, 'escape.txt')), false);
  }
});

test('update check: downloads and stages a verified release from an isolated fake source; up-to-date skips download', async (t) => {
  const keys = testKeys();
  const root = tempDir(t, 'update-stage-');
  const storageRoot = path.join(root, 'storage');
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');
  const pkg = createPackage(root, 'pkg', { version: '0.6.0', sourceHead: SOURCE_SHA_V2 });
  const fixture = createReleaseFixture({ keys, packageDir: pkg });
  const routes = feedRoutes(fixture);
  const base = await startFeedServer(t, routes);

  const result = await checkForUpdate({
    config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys), channel: 'stable' }),
    installDir,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'ready');
  assert.equal(result.version, '0.6.0');
  assert.equal(result.channel, 'stable');
  assert.equal(result.sourceSha, SOURCE_SHA_V2);
  assert.equal(result.asset.name, fixture.assetName);
  const staged = JSON.parse(readFileSync(path.join(storageRoot, 'update', 'staged.json'), 'utf8'));
  assert.equal(staged.version, '0.6.0');
  assert.equal(staged.channel, 'stable');
  assert.match(staged.stageDir, /^stage-/);
  assert.equal(existsSync(path.join(storageRoot, 'update', staged.stageDir, 'asset.bin')), true);
  assert.equal(existsSync(path.join(storageRoot, 'update', staged.stageDir, 'release-manifest.json')), true);
  assert.equal(existsSync(path.join(storageRoot, 'update', staged.stageDir, 'release-manifest.json.sig')), true);

  // Same installed version: up-to-date, no asset download.
  let assetFetches = 0;
  const countingFetch = async (url, init) => {
    if (String(url).endsWith('.zip')) assetFetches += 1;
    return fetch(url, init);
  };
  const upToDate = await checkForUpdate({
    config: directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys), channel: 'stable' }),
    installDir,
    currentVersion: '0.6.0',
    fetchImpl: countingFetch,
  });
  assert.equal(upToDate.ok, true);
  assert.equal(upToDate.status, 'up-to-date');
  assert.equal(assetFetches, 0, 'up-to-date must not download the package asset');

  // Nightly is opt-in: default stable rejects a nightly manifest, explicit nightly accepts it.
  const nightlyPkg = createPackage(root, 'pkg-nightly', { version: '0.6.0-nightly.1', sourceHead: SOURCE_SHA_V2 });
  const nightly = createReleaseFixture({ keys, packageDir: nightlyPkg, channel: 'nightly', version: '0.6.0-nightly.1' });
  const nightlyBase = await startFeedServer(t, {
    ...feedRoutes(nightly, '/feed', 'stable'),
    ...feedRoutes(nightly, '/feed', 'nightly'),
  });
  const refused = await checkForUpdate({
    config: directConfig(path.join(root, 's-default'), { feedUrl: `${nightlyBase}/feed`, publicKey: publicKeyPem(keys), channel: 'stable' }),
    installDir: installDir,
  });
  assert.equal(refused.status, 'rejected');
  assert.equal(refused.reason, 'channel-mismatch');
  const accepted = await checkForUpdate({
    config: directConfig(path.join(root, 's-nightly'), { feedUrl: `${nightlyBase}/feed`, publicKey: publicKeyPem(keys), channel: 'nightly' }),
    installDir,
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.status, 'ready');
  assert.equal(accepted.channel, 'nightly');

  // Same-base nightly package (item 259: payload/VERSION=0.5.0, manifest=0.5.0-nightly.20261229)
  // must pass package validation and be selected over an installed stable 0.5.0.
  const sameBasePkg = createPackage(root, 'pkg-nightly-same-base', { version: '0.5.0', sourceHead: SOURCE_SHA_V2 });
  const sameBase = createReleaseFixture({
    keys,
    packageDir: sameBasePkg,
    channel: 'nightly',
    version: '0.5.0-nightly.20261229',
  });
  const sameBaseFeed = await startFeedServer(t, feedRoutes(sameBase, '/feed', 'nightly'));
  const sameBaseInstall = path.join(root, 'install-same-base');
  writeInstalledVersion(sameBaseInstall, '0.5.0');
  const sameBaseResult = await checkForUpdate({
    config: directConfig(path.join(root, 's-nightly-same-base'), {
      feedUrl: `${sameBaseFeed}/feed`,
      publicKey: publicKeyPem(keys),
      channel: 'nightly',
    }),
    installDir: sameBaseInstall,
  });
  assert.equal(sameBaseResult.ok, true, JSON.stringify(sameBaseResult));
  assert.equal(sameBaseResult.status, 'ready');
  assert.equal(sameBaseResult.version, '0.5.0-nightly.20261229');
});

// ────────────────────────────── apply policy ──────────────────────────────

test('update apply: busy/deferred guard, tampered staging and unmanaged install never execute install', async (t) => {
  const keys = testKeys();
  const root = tempDir(t, 'update-apply-');
  const storageRoot = path.join(root, 'storage');
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');
  const pkg = createPackage(root, 'pkg', { version: '0.6.0', sourceHead: SOURCE_SHA_V2 });
  const fixture = createReleaseFixture({ keys, packageDir: pkg });
  const base = await startFeedServer(t, feedRoutes(fixture));
  const config = directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys), channel: 'stable' });
  const staged = await checkForUpdate({ config, installDir });
  assert.equal(staged.status, 'ready', JSON.stringify(staged));

  const calls = [];
  const fakeRun = (args) => { calls.push(args); return { status: 0, stdout: '{"ok":true}', stderr: '' }; };

  const deferred = await applyStagedUpdate({ config, installDir, idle: false, runPowerShell: fakeRun, platform: 'win32' });
  assert.equal(deferred.ok, true);
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.reason, 'deferred-activity-busy');
  assert.equal(calls.length, 0, 'busy state must defer without executing scripts');
  assert.equal(readFileSync(path.join(installDir, 'VERSION'), 'utf8').includes('version=0.5.0'), true);

  // Tamper with the staged asset: apply must re-verify and refuse before running scripts.
  const stagedMeta = JSON.parse(readFileSync(path.join(storageRoot, 'update', 'staged.json'), 'utf8'));
  writeFileSync(path.join(storageRoot, 'update', stagedMeta.stageDir, 'asset.bin'), Buffer.from('tampered'));
  const tampered = await applyStagedUpdate({ config, installDir, idle: true, runPowerShell: fakeRun, platform: 'win32' });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.status, 'rejected');
  assert.equal(tampered.reason, 'asset-sha256-mismatch');
  assert.equal(calls.length, 0, 'tampered staged asset must not run install');

  // Re-stage, then refuse an install directory that is not a managed installation.
  const restaged = await checkForUpdate({ config, installDir });
  assert.equal(restaged.status, 'ready');
  const unmanaged = path.join(root, 'unmanaged');
  write(unmanaged, 'notes.txt', 'do-not-touch');
  const refused = await applyStagedUpdate({ config, installDir: unmanaged, idle: true, runPowerShell: fakeRun, platform: 'win32' });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'rejected');
  assert.equal(refused.reason, 'install-not-managed');
  assert.equal(calls.length, 0);
  assert.equal(readFileSync(path.join(unmanaged, 'notes.txt'), 'utf8'), 'do-not-touch');

  // Missing key fails closed even with a staged update.
  const noKey = await applyStagedUpdate({
    config: { ...config, publicKey: '' },
    installDir,
    idle: true,
    runPowerShell: fakeRun,
    platform: 'win32',
  });
  assert.equal(noKey.ok, true);
  assert.equal(noKey.status, 'unavailable');
  assert.equal(noKey.reason, 'trusted-public-key-missing');
  assert.equal(calls.length, 0);
});

test('update runner CLI: reports unavailable without config/key and nothing-staged on apply', (t) => {
  const root = tempDir(t, 'update-cli-');
  const storageRoot = path.join(root, 'storage');
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');
  const env = { SKYLIGHT_HOME: storageRoot, SKYLIGHT_UPDATE_TEST_MODE: '1' };

  const noKey = runRunner(['--mode', 'check', '--install-dir', installDir], env);
  assert.equal(noKey.status, 0, noKey.stderr);
  assert.equal(noKey.json.ok, true);
  assert.equal(noKey.json.status, 'unavailable');
  assert.equal(noKey.json.reason, 'trusted-public-key-missing');

  write(storageRoot, 'update/config.json', '{not-json');
  const badConfig = runRunner(['--mode', 'check', '--install-dir', installDir], env);
  assert.equal(badConfig.status, 0, badConfig.stderr);
  assert.equal(badConfig.json.status, 'unavailable');
  assert.equal(badConfig.json.reason, 'invalid-update-config');

  const keys = testKeys();
  write(storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: 'https://releases.example/feed',
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }));
  const nothing = runRunner(['--mode', 'apply', '--install-dir', installDir, '--idle'], env);
  assert.equal(nothing.status, 0, nothing.stderr);
  assert.equal(nothing.json.status, 'nothing-staged');
});

test('update config: default channel stable, nightly opt-in, and env/key parsing', (t) => {
  const keys = testKeys();
  const root = tempDir(t, 'update-config-');
  const env = { SKYLIGHT_HOME: root };
  const defaults = loadUpdateConfig({ env });
  assert.equal(defaults.channel, 'stable');
  assert.equal(defaults.publicKey, '');
  assert.equal(defaults.feedUrl, '');

  write(root, 'update/config.json', JSON.stringify({
    feedUrl: 'https://releases.example/feed',
    publicKey: publicKeyPem(keys),
    channel: 'nightly',
  }));
  const loaded = loadUpdateConfig({ env });
  assert.equal(loaded.channel, 'nightly');
  assert.equal(loaded.feedUrl, 'https://releases.example/feed');
  assert.equal(loaded.publicKey.includes('BEGIN PUBLIC KEY'), true);

  const override = loadUpdateConfig({ env: { ...env, SKYLIGHT_UPDATE_CHANNEL: 'stable' } });
  assert.equal(override.channel, 'stable');
  assert.throws(
    () => loadUpdateConfig({ env: { ...env, SKYLIGHT_UPDATE_CHANNEL: 'beta' } }),
    (error) => error instanceof UpdateError && error.code === 'channel-invalid',
  );
  write(root, 'update/config.json', JSON.stringify({ feedUrl: 'https://releases.example/feed', publicKey: publicKeyPem(keys), channel: 'beta' }));
  assert.throws(
    () => loadUpdateConfig({ env }),
    (error) => error instanceof UpdateError && error.code === 'channel-invalid',
  );
});

// ────────────────────────────── built-in update config (read-only) ──────────────────────────────

const B7_SCRIPT_DIR = path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts');
const B7_UPDATE_CONFIG_SCRIPT = path.join(B7_SCRIPT_DIR, 'b7-update-config.ps1');
const B7_BUILD_SCRIPT = path.join(B7_SCRIPT_DIR, 'b7-build-release.ps1');
// 凭据 URL 夹具按片段拼接，避免在源码里出现完整凭据 URL 字面量。
const CREDENTIAL_FEED_FIXTURE = 'https://' + 'u' + ':' + 'p' + '@' + 'updates.example.invalid/feed';

function fakeRouteFetch(routes, requests = null) {
  return async (url) => {
    const textUrl = String(url);
    if (requests !== null) requests.push(textUrl);
    const pathname = new URL(textUrl).pathname;
    const body = routes[pathname];
    if (body === undefined || body === null) {
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(body.length) : null) },
      arrayBuffer: async () => body,
    };
  };
}

function cleanBuildEnv(extra = {}) {
  const env = { ...process.env };
  delete env.SKYLIGHT_BUILD_UPDATE_FEED_URL;
  delete env.SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY;
  return { ...env, ...extra };
}

function listReleaseFixtureFiles(root, base = root, out = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const relative = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) listReleaseFixtureFiles(full, base, out);
    else out.push(relative);
  }
  return out.sort();
}

function fakePeBuffer() {
  const buffer = Buffer.alloc(MIN_EXE_BYTES);
  buffer.write('MZ', 0, 'ascii');
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write('PE\0\0', 0x80, 'ascii');
  buffer.writeUInt16LE(0x8664, 0x80 + 4);
  buffer.writeUInt16LE(0x20b, 0x80 + 24);
  buffer.writeUInt16LE(2, 0x80 + 24 + 68);
  return buffer;
}

/** 用真实仓库树构造最小可校验正式包夹具，联测 validate-release-package 与 parser。 */
function buildReleaseValidatorFixture(t) {
  const dir = tempDir(t, 'update-builtin-validator-');
  const packageRoot = path.join(dir, 'pkg');
  const payload = path.join(packageRoot, 'payload');
  const repoPkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  mkdirSync(payload, { recursive: true });
  cpSync(path.join(ROOT, 'app'), path.join(payload, 'app'), { recursive: true });
  cpSync(path.join(ROOT, 'host'), path.join(payload, 'host'), { recursive: true });
  cpSync(path.join(ROOT, 'mcp'), path.join(payload, 'mcp'), { recursive: true });
  mkdirSync(path.join(payload, 'scripts'), { recursive: true });
  copyFileSync(path.join(ROOT, 'scripts', 'serial-cli.mjs'), path.join(payload, 'scripts', 'serial-cli.mjs'));
  mkdirSync(path.join(payload, 'icon'), { recursive: true });
  copyFileSync(path.join(ROOT, 'build', 'icon.ico'), path.join(payload, 'icon', 'icon.ico'));
  copyFileSync(path.join(ROOT, 'icon.svg'), path.join(payload, 'icon', 'icon.svg'));
  for (const installer of ['install.ps1', 'uninstall.ps1', 'rollback.ps1']) {
    copyFileSync(
      path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts', 'b7-package', installer),
      path.join(packageRoot, installer),
    );
  }
  writeFileSync(path.join(payload, EXE_NAME), fakePeBuffer());
  const nodeBytes = Buffer.from('FAKE-NODE-RUNTIME');
  const licenseBytes = Buffer.from('FAKE-NODE-LICENSE');
  mkdirSync(path.join(payload, 'runtime'), { recursive: true });
  writeFileSync(path.join(payload, 'runtime', 'node.exe'), nodeBytes);
  writeFileSync(path.join(payload, 'runtime', 'LICENSE'), licenseBytes);
  writeFileSync(path.join(payload, 'package.json'), JSON.stringify({
    name: repoPkg.name,
    version: repoPkg.version,
    private: true,
    productName: repoPkg.productName,
    type: 'module',
    main: 'app/main.mjs',
    dependencies: repoPkg.dependencies,
  }, null, 2));
  const nodeSha = sha256Of(nodeBytes);
  const licenseSha = sha256Of(licenseBytes);
  const sourceHead = 'a'.repeat(40);
  writeFileSync(path.join(payload, 'VERSION'), [
    'product=Skylight',
    `version=${repoPkg.version}`,
    `sourceHead=${sourceHead}`,
    'sourceDirty=false',
    'nodeVersion=v24.15.0',
    `nodeExeSha256=${nodeSha}`,
    `nodeLicenseSha256=${licenseSha}`,
    '',
  ].join('\n'));
  for (const [name] of Object.entries(repoPkg.dependencies)) {
    const lockedVersion = lock.packages?.[`node_modules/${name}`]?.version;
    assert.equal(typeof lockedVersion, 'string', `package-lock 缺少生产依赖 ${name}`);
    write(payload, `node_modules/${name}/package.json`, JSON.stringify({ name, version: lockedVersion }));
  }
  for (const relative of [
    'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
    'node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/@serialport+bindings-cpp.node',
    'node_modules/cpu-features/build/Release/cpufeatures.node',
    'node_modules/ssh2/lib/protocol/crypto/build/Release/sshcrypto.node',
  ]) {
    write(payload, relative, 'native');
  }
  for (let index = 0; index < 4; index += 1) {
    write(payload, `node_modules/extra-${index}/index.js`, `export default ${index};\n`);
  }
  const files = listReleaseFixtureFiles(packageRoot);
  const entries = files.map((relative) => {
    const bytes = readFileSync(path.join(packageRoot, relative));
    return { path: relative, bytes: bytes.length, sha256: sha256Of(bytes) };
  });
  const exe = entries.find((entry) => entry.path === `payload/${EXE_NAME}`);
  const manifest = {
    product: 'Skylight',
    version: repoPkg.version,
    packageName: `明窗 ${repoPkg.version} 正式包`,
    builtAt: '2026-12-30T00:00:00.000Z',
    sourceHead,
    sourceDirty: false,
    nodeVersion: 'v24.15.0',
    nodeExeSha256: nodeSha,
    nodeLicenseSha256: licenseSha,
    exeName: EXE_NAME,
    exeSha256: exe?.sha256 ?? null,
    files: entries,
    fileCount: entries.length,
    totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
  };
  writeFileSync(path.join(packageRoot, 'package-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { packageRoot, manifest, nodeSha, licenseSha, sourceHead, repoPkg };
}

function validateFixture(fixture) {
  return validateReleasePackage(fixture.packageRoot, {
    repoRoot: ROOT,
    expectedVersion: fixture.repoPkg.version,
    expectedHead: fixture.sourceHead,
    expectedNodeSha256: fixture.nodeSha,
    expectedLicenseSha256: fixture.licenseSha,
    buildResult: {
      ok: true,
      fileCount: fixture.manifest.fileCount,
      totalBytes: fixture.manifest.totalBytes,
      exeSha256: fixture.manifest.exeSha256,
      sourceHead: fixture.sourceHead,
    },
  });
}

test('update builtin config: production placeholders stay empty, read-only and fail closed when missing', async (t) => {
  const keys = testKeys();
  const keyPem = publicKeyPem(keys);
  const root = tempDir(t, 'update-builtin-defaults-');
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');

  assert.equal(PRODUCTION_UPDATE_FEED_URL, '');
  assert.equal(PRODUCTION_UPDATE_PUBLIC_KEY, '');
  assert.deepEqual(PRODUCTION_UPDATE_CONFIG, { schemaVersion: 1, feedUrl: '', publicKey: '' });
  assert.equal(Object.isFrozen(PRODUCTION_UPDATE_CONFIG), true);

  const placeholderRaw = readFileSync(path.join(ROOT, 'app', 'update', 'builtin-config.json'), 'utf8');
  const placeholderParsed = parseStrictJson(placeholderRaw, { label: '内置更新配置' });
  assert.deepEqual(placeholderParsed, { schemaVersion: 1, feedUrl: '', publicKey: '' });
  assert.equal(placeholderRaw.includes('PRIVATE KEY'), false, '仓库默认值不得包含任何私钥材料');
  assert.equal(placeholderRaw.includes('https://'), false, '仓库默认值不得内置生产 feed URL');

  const defaults = loadBuiltinUpdateConfig({});
  assert.deepEqual({ ...defaults }, { feedUrl: '', publicKey: '', channel: 'stable' });
  assert.equal(Object.isFrozen(defaults), true);
  const missingBuiltinPath = path.join(root, 'missing-builtin.json');
  assert.throws(
    () => loadBuiltinUpdateConfig({ path: missingBuiltinPath }),
    (error) => error instanceof UpdateError
      && error.code === 'invalid-update-config'
      && /内置更新配置缺失/.test(error.message),
    '生产模式（默认）缺失内置配置必须 fail-closed',
  );
  for (const mode of ['development', 'rehearsal']) {
    assert.deepEqual({ ...loadBuiltinUpdateConfig({ path: missingBuiltinPath, mode }) }, {
      feedUrl: '',
      publicKey: '',
      channel: 'stable',
    });
  }

  const cleanStorage = path.join(root, 'clean-storage');
  const cleanConfig = loadUpdateConfig({ env: { SKYLIGHT_HOME: cleanStorage } });
  assert.equal(cleanConfig.feedUrl, '');
  assert.equal(cleanConfig.publicKey, '');
  assert.equal(cleanConfig.channel, 'stable');
  assert.equal(cleanConfig.testMode, false);
  assert.equal(Object.isFrozen(cleanConfig), true);
  const missingKey = await checkForUpdate({ config: cleanConfig, installDir });
  assert.equal(missingKey.ok, true);
  assert.equal(missingKey.status, 'unavailable');
  assert.equal(missingKey.reason, 'trusted-public-key-missing');

  const keyOnlyPath = path.join(root, 'key-only.json');
  writeFileSync(keyOnlyPath, JSON.stringify({ schemaVersion: 1, feedUrl: '', publicKey: keyPem }), 'utf8');
  const keyOnlyConfig = loadUpdateConfig({
    env: { SKYLIGHT_HOME: path.join(root, 'key-only-storage') },
    builtinConfigPath: keyOnlyPath,
  });
  const missingFeed = await checkForUpdate({ config: keyOnlyConfig, installDir });
  assert.equal(missingFeed.status, 'unavailable');
  assert.equal(missingFeed.reason, 'feed-url-missing');

  const feedOnlyPath = path.join(root, 'feed-only.json');
  writeFileSync(
    feedOnlyPath,
    JSON.stringify({ schemaVersion: 1, feedUrl: 'https://updates.example.invalid/feed', publicKey: '' }),
    'utf8',
  );
  const feedOnlyConfig = loadUpdateConfig({
    env: { SKYLIGHT_HOME: path.join(root, 'feed-only-storage') },
    builtinConfigPath: feedOnlyPath,
  });
  const missingKeyFromBuiltin = await checkForUpdate({ config: feedOnlyConfig, installDir });
  assert.equal(missingKeyFromBuiltin.status, 'unavailable');
  assert.equal(missingKeyFromBuiltin.reason, 'trusted-public-key-missing');

  // 运行配置 HTTP feed 仍在 check 阶段 fail-closed；内置配置中的非 HTTPS feed 在读取时直接拒绝。
  write(root, 'runtime-insecure-storage/update/config.json', JSON.stringify({
    feedUrl: 'http://updates.example.invalid/feed',
    publicKey: keyPem,
  }));
  const insecureRuntimeConfig = loadUpdateConfig({ env: { SKYLIGHT_HOME: path.join(root, 'runtime-insecure-storage') } });
  let fetchCalls = 0;
  const insecureRuntime = await checkForUpdate({
    config: insecureRuntimeConfig,
    installDir,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('must not fetch insecure feed');
    },
  });
  assert.equal(insecureRuntime.status, 'unavailable');
  assert.equal(insecureRuntime.reason, 'feed-url-insecure');
  assert.equal(fetchCalls, 0, '非 HTTPS feed 必须在发起任何请求前 fail-closed');

  const insecurePath = path.join(root, 'insecure-feed.json');
  writeFileSync(
    insecurePath,
    JSON.stringify({ schemaVersion: 1, feedUrl: 'http://updates.example.invalid/feed', publicKey: keyPem }),
    'utf8',
  );
  assert.throws(
    () => loadUpdateConfig({
      env: { SKYLIGHT_HOME: path.join(root, 'insecure-storage') },
      builtinConfigPath: insecurePath,
    }),
    (error) => error instanceof UpdateError && error.code === 'invalid-update-config',
  );

  const invalidBuiltinCases = [
    ['not-json', '{not-json'],
    ['non-object', '[]'],
    ['missing-schema', JSON.stringify({ feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem })],
    ['schema-version', JSON.stringify({ schemaVersion: 2, feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem })],
    ['unknown-field', JSON.stringify({ schemaVersion: 1, feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem, extra: true })],
    ['test-mode', JSON.stringify({ schemaVersion: 1, feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem, testMode: true })],
    ['non-string-feed', JSON.stringify({ schemaVersion: 1, feedUrl: 123, publicKey: keyPem })],
    ['non-string-key', JSON.stringify({ schemaVersion: 1, feedUrl: 'https://updates.example.invalid/feed', publicKey: 456 })],
    ['feed-no-host', JSON.stringify({ schemaVersion: 1, feedUrl: 'https:///feed', publicKey: keyPem })],
    ['feed-credentials', JSON.stringify({ schemaVersion: 1, feedUrl: CREDENTIAL_FEED_FIXTURE, publicKey: keyPem })],
    ['feed-http', JSON.stringify({ schemaVersion: 1, feedUrl: 'http://updates.example.invalid/feed', publicKey: keyPem })],
    ['key-invalid', JSON.stringify({ schemaVersion: 1, feedUrl: 'https://updates.example.invalid/feed', publicKey: 'not-a-public-key' })],
  ];
  for (const [label, text] of invalidBuiltinCases) {
    const invalidPath = path.join(root, `invalid-builtin-${label}.json`);
    writeFileSync(invalidPath, text, 'utf8');
    assert.throws(
      () => loadBuiltinUpdateConfig({ path: invalidPath }),
      (error) => error instanceof UpdateError && error.code === 'invalid-update-config',
      `内置配置 ${label} 必须 fail-closed`,
    );
  }
});

test('update config boundary: non-empty builtin trust root is immutable; runtime env/file only fill empty placeholder', (t) => {
  const keysBuiltin = testKeys();
  const keysFile = testKeys();
  const keysEnv = testKeys();
  const root = tempDir(t, 'update-builtin-boundary-');
  const storageRoot = path.join(root, 'storage');
  const builtinPath = path.join(root, 'builtin-config.json');
  writeFileSync(builtinPath, JSON.stringify({
    schemaVersion: 1,
    feedUrl: 'https://builtin.example.invalid/feed',
    publicKey: publicKeyPem(keysBuiltin),
    channel: 'stable',
  }), 'utf8');
  const envBase = { SKYLIGHT_HOME: storageRoot };

  const builtinOnly = loadUpdateConfig({ env: envBase, builtinConfigPath: builtinPath });
  assert.equal(builtinOnly.feedUrl, 'https://builtin.example.invalid/feed');
  assert.equal(builtinOnly.publicKey, publicKeyPem(keysBuiltin).trim());
  assert.equal(builtinOnly.channel, 'stable');

  const injected = {
    schemaVersion: 1,
    feedUrl: 'https://injected.example.invalid/feed',
    publicKey: publicKeyPem(keysEnv),
    channel: 'nightly',
  };
  const viaInjected = loadUpdateConfig({ env: envBase, builtinConfig: injected });
  assert.equal(viaInjected.feedUrl, 'https://injected.example.invalid/feed');
  assert.equal(viaInjected.publicKey, publicKeyPem(keysEnv).trim());
  assert.equal(viaInjected.channel, 'nightly');
  injected.feedUrl = 'https://mutated.example.invalid/feed';
  assert.equal(viaInjected.feedUrl, 'https://injected.example.invalid/feed', '注入后不得被调用方后续修改');

  // 内置信任根非空时，运行配置与 SKYLIGHT_UPDATE_* 只能影响通道，不能替换 feed/publicKey。
  write(storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: 'https://file.example.invalid/feed',
    publicKey: publicKeyPem(keysFile),
    channel: 'nightly',
  }));
  const locked = loadUpdateConfig({
    env: {
      ...envBase,
      SKYLIGHT_UPDATE_FEED_URL: 'https://env.example.invalid/feed',
      SKYLIGHT_UPDATE_PUBLIC_KEY: publicKeyPem(keysEnv),
    },
    builtinConfigPath: builtinPath,
  });
  assert.equal(locked.feedUrl, 'https://builtin.example.invalid/feed');
  assert.equal(locked.publicKey, publicKeyPem(keysBuiltin).trim());
  assert.equal(locked.channel, 'nightly', '通道仍可由运行配置选择');
  const lockedEnvChannel = loadUpdateConfig({
    env: { ...envBase, SKYLIGHT_UPDATE_CHANNEL: 'stable' },
    builtinConfigPath: builtinPath,
  });
  assert.equal(lockedEnvChannel.channel, 'stable');

  // 内置仅配置一项时同样锁定整组信任根：运行期不得补齐缺失的另一项。
  const partialPath = path.join(root, 'partial-builtin.json');
  writeFileSync(partialPath, JSON.stringify({
    schemaVersion: 1,
    feedUrl: 'https://builtin.example.invalid/feed',
    publicKey: '',
  }), 'utf8');
  const partial = loadUpdateConfig({
    env: { ...envBase, SKYLIGHT_UPDATE_PUBLIC_KEY: publicKeyPem(keysEnv) },
    builtinConfigPath: partialPath,
  });
  assert.equal(partial.publicKey, '');
  assert.equal(partial.feedUrl, 'https://builtin.example.invalid/feed');

  // 内置占位为空时保留开发/演练回退：环境变量 > 运行配置 JSON > 空占位。
  // 缺失的内置配置文件在生产模式 fail-closed，仅显式 development/rehearsal 允许回退。
  const missingBuiltin = path.join(root, 'missing-builtin.json');
  write(storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: 'https://file.example.invalid/feed',
    publicKey: publicKeyPem(keysFile),
    channel: 'nightly',
  }));
  assert.throws(
    () => loadUpdateConfig({ env: envBase, builtinConfigPath: missingBuiltin }),
    (error) => error instanceof UpdateError
      && error.code === 'invalid-update-config'
      && /内置更新配置缺失/.test(error.message),
    '生产模式缺失内置配置不得回退到运行配置',
  );
  for (const mode of ['development', 'rehearsal']) {
    const runtimeFile = loadUpdateConfig({ env: envBase, builtinConfigPath: missingBuiltin, mode });
    assert.equal(runtimeFile.feedUrl, 'https://file.example.invalid/feed');
    assert.equal(runtimeFile.publicKey, publicKeyPem(keysFile).trim());
    assert.equal(runtimeFile.channel, 'nightly');
  }
  const runtimeEnv = loadUpdateConfig({
    env: {
      ...envBase,
      SKYLIGHT_UPDATE_FEED_URL: 'https://env.example.invalid/feed',
      SKYLIGHT_UPDATE_PUBLIC_KEY: publicKeyPem(keysEnv),
      SKYLIGHT_UPDATE_CHANNEL: 'stable',
    },
    builtinConfigPath: missingBuiltin,
    mode: 'development',
  });
  assert.equal(runtimeEnv.feedUrl, 'https://env.example.invalid/feed');
  assert.equal(runtimeEnv.publicKey, publicKeyPem(keysEnv).trim());
  assert.equal(runtimeEnv.channel, 'stable');
});

test('update builtin config: production fails closed on missing/damaged config; only explicit development/rehearsal may fall back to empty placeholder', (t) => {
  const keys = testKeys();
  const keyPem = publicKeyPem(keys);
  const root = tempDir(t, 'update-builtin-failclosed-');
  const storageRoot = path.join(root, 'storage');
  const missingBuiltin = path.join(root, 'missing-builtin.json');
  const repoPlaceholder = path.join(ROOT, 'app', 'update', 'builtin-config.json');
  const runtimeConfigPath = path.join(storageRoot, 'update', 'config.json');
  write(storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: 'https://runtime.example.invalid/feed',
    publicKey: keyPem,
  }));

  // 空占位判定：仅当 feed 与公钥均为空时才算空占位；空白字段按 trim 后为空。
  assert.equal(resolveUpdateConfigMode(undefined), 'production');
  assert.equal(resolveUpdateConfigMode('production'), 'production');
  assert.equal(resolveUpdateConfigMode('development'), 'development');
  assert.equal(resolveUpdateConfigMode('rehearsal'), 'rehearsal');
  for (const badMode of ['', 'dev', 'Development', 'test', 1, {}]) {
    assert.throws(
      () => loadBuiltinUpdateConfig({ path: repoPlaceholder, mode: badMode }),
      (error) => error instanceof UpdateError && error.code === 'invalid-update-config',
      `非法模式 ${JSON.stringify(badMode)} 必须拒绝`,
    );
    assert.throws(
      () => loadUpdateConfig({ env: { SKYLIGHT_HOME: storageRoot }, builtinConfigPath: repoPlaceholder, mode: badMode }),
      (error) => error instanceof UpdateError && error.code === 'invalid-update-config',
    );
  }
  const placeholder = loadBuiltinUpdateConfig({ path: repoPlaceholder });
  assert.equal(isEmptyBuiltinUpdateConfig(placeholder), true);
  assert.equal(isEmptyBuiltinUpdateConfig({ feedUrl: '', publicKey: '', channel: 'nightly' }), true);
  assert.equal(isEmptyBuiltinUpdateConfig({ feedUrl: 'https://x.example.invalid/feed', publicKey: '' }), false);
  assert.equal(isEmptyBuiltinUpdateConfig({ feedUrl: '', publicKey: keyPem }), false);
  assert.equal(isEmptyBuiltinUpdateConfig(null), false);
  assert.equal(isEmptyBuiltinUpdateConfig([]), false);
  const whitespacePlaceholder = path.join(root, 'whitespace-placeholder.json');
  writeFileSync(whitespacePlaceholder, JSON.stringify({
    schemaVersion: 1,
    feedUrl: '   ',
    publicKey: '\t ',
  }), 'utf8');
  const normalizedWhitespace = loadBuiltinUpdateConfig({ path: whitespacePlaceholder });
  assert.equal(isEmptyBuiltinUpdateConfig(normalizedWhitespace), true);

  // 合法空占位文件在生产模式下仍是空占位（允许运行配置回退），与“缺失”明确区分。
  const withPlaceholder = loadUpdateConfig({ env: { SKYLIGHT_HOME: storageRoot }, builtinConfigPath: repoPlaceholder });
  assert.equal(withPlaceholder.feedUrl, 'https://runtime.example.invalid/feed');
  assert.equal(withPlaceholder.publicKey, keyPem.trim());

  // 生产模式（默认/显式）缺失随包内置配置一律 fail-closed，即使运行配置或环境变量齐全。
  assert.throws(
    () => loadBuiltinUpdateConfig({ path: missingBuiltin }),
    (error) => error instanceof UpdateError
      && error.code === 'invalid-update-config'
      && /内置更新配置缺失/.test(error.message),
  );
  for (const mode of [undefined, 'production']) {
    const options = mode === undefined ? {} : { mode };
    assert.throws(
      () => loadBuiltinUpdateConfig({ path: missingBuiltin, ...options }),
      (error) => error instanceof UpdateError && error.code === 'invalid-update-config' && /内置更新配置缺失/.test(error.message),
      `生产模式 ${String(mode)} 缺失内置配置必须拒绝`,
    );
    assert.throws(
      () => loadUpdateConfig({
        env: {
          SKYLIGHT_HOME: storageRoot,
          SKYLIGHT_UPDATE_FEED_URL: 'https://env.example.invalid/feed',
          SKYLIGHT_UPDATE_PUBLIC_KEY: keyPem,
        },
        builtinConfigPath: missingBuiltin,
        ...options,
      }),
      (error) => error instanceof UpdateError && error.code === 'invalid-update-config' && /内置更新配置缺失/.test(error.message),
      `生产模式 ${String(mode)} 缺失内置配置不得回退到运行配置/环境变量`,
    );
  }

  // 仅显式开发/演练模式允许缺失时回退为空占位，并保留运行配置回退。
  for (const mode of ['development', 'rehearsal']) {
    const fallback = loadBuiltinUpdateConfig({ path: missingBuiltin, mode });
    assert.deepEqual({ ...fallback }, { feedUrl: '', publicKey: '', channel: 'stable' });
    assert.equal(isEmptyBuiltinUpdateConfig(fallback), true);
    assert.equal(Object.isFrozen(fallback), true);
    const config = loadUpdateConfig({
      env: { SKYLIGHT_HOME: storageRoot },
      builtinConfigPath: missingBuiltin,
      mode,
    });
    assert.equal(config.feedUrl, 'https://runtime.example.invalid/feed');
    assert.equal(config.publicKey, keyPem.trim());
    assert.equal(config.channel, 'stable');
  }

  // 已存在但损坏（空文件、非法/截断 JSON、结构非法、重复键等）在任意模式下都 fail-closed，
  // 开发/演练模式也不得把损坏配置当成空占位回退。
  const damagedCases = [
    ['empty-file', ''],
    ['truncated-json', '{"schemaVersion":1,"feedUrl":"https://updates.example.invalid/feed",'],
    ['not-json', '{not-json'],
    ['non-object-array', '[]'],
    ['non-object-null', 'null'],
    ['duplicate-keys', `{"schemaVersion":1,"feedUrl":"https://a.example.invalid/feed","feedUrl":"https://b.example.invalid/feed","publicKey":${JSON.stringify(keyPem)}}`],
    ['missing-schema', JSON.stringify({ feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem })],
    ['wrong-schema', JSON.stringify({ schemaVersion: 2, feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem })],
    ['non-string-feed', JSON.stringify({ schemaVersion: 1, feedUrl: 123, publicKey: keyPem })],
    ['invalid-key', JSON.stringify({ schemaVersion: 1, feedUrl: 'https://updates.example.invalid/feed', publicKey: 'not-a-public-key' })],
  ];
  for (const [label, text] of damagedCases) {
    const damagedPath = path.join(root, `damaged-${label}.json`);
    writeFileSync(damagedPath, text, 'utf8');
    for (const mode of [undefined, 'production', 'development', 'rehearsal']) {
      const options = mode === undefined ? {} : { mode };
      assert.throws(
        () => loadBuiltinUpdateConfig({ path: damagedPath, ...options }),
        (error) => error instanceof UpdateError && error.code === 'invalid-update-config',
        `损坏内置配置 ${label} 在模式 ${String(mode)} 下必须 fail-closed`,
      );
      assert.throws(
        () => loadUpdateConfig({
          env: { SKYLIGHT_HOME: storageRoot },
          builtinConfigPath: damagedPath,
          ...options,
        }),
        (error) => error instanceof UpdateError && error.code === 'invalid-update-config',
        `检测到损坏内置配置 ${label} 时不得回退运行配置（模式 ${String(mode)}）`,
      );
    }
  }

  // 路径错误只有 lstat 报 ENOENT 才算缺失；EACCES/ENOTDIR/断链（lstat 成功但读取报
  // ENOENT）在任意模式下都 fail-closed，显式开发/演练也不得回退空占位。
  const validPlaceholderPath = path.join(root, 'valid-placeholder.json');
  writeFileSync(validPlaceholderPath, JSON.stringify({
    schemaVersion: 1,
    feedUrl: '',
    publicKey: '',
  }), 'utf8');
  const assertPathErrorRejected = (label, pathUnderTest, messagePattern) => {
    for (const mode of [undefined, 'production', 'development', 'rehearsal']) {
      const options = mode === undefined ? {} : { mode };
      assert.throws(
        () => loadBuiltinUpdateConfig({ path: pathUnderTest, ...options }),
        (error) => error instanceof UpdateError
          && error.code === 'invalid-update-config'
          && messagePattern.test(error.message),
        `${label} 在模式 ${String(mode)} 下读取内置配置必须 fail-closed`,
      );
      assert.throws(
        () => loadUpdateConfig({
          env: { SKYLIGHT_HOME: storageRoot },
          builtinConfigPath: pathUnderTest,
          ...options,
        }),
        (error) => error instanceof UpdateError
          && error.code === 'invalid-update-config'
          && messagePattern.test(error.message),
        `${label} 在模式 ${String(mode)} 下不得回退运行配置`,
      );
    }
  };

  // EACCES：lstat 与 read 两个阶段都覆盖（注入跨平台可复现，POSIX 另测真实权限）。
  withPatchedFs((wrap) => {
    wrap('lstatSync', (orig, p, ...rest) => {
      if (String(p) === validPlaceholderPath) {
        const error = new Error('EACCES: permission denied, lstat');
        error.code = 'EACCES';
        throw error;
      }
      return orig(p, ...rest);
    });
  }, () => {
    assertPathErrorRejected('EACCES(lstat)', validPlaceholderPath, /内置更新配置路径不可访问/);
  });
  withPatchedFs((wrap) => {
    wrap('readFileSync', (orig, p, ...rest) => {
      if (String(p) === validPlaceholderPath) {
        const error = new Error('EACCES: permission denied, open');
        error.code = 'EACCES';
        throw error;
      }
      return orig(p, ...rest);
    });
  }, () => {
    assertPathErrorRejected('EACCES(read)', validPlaceholderPath, /内置更新配置读取失败/);
  });
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const eaccesPath = path.join(root, 'eacces-builtin.json');
    writeFileSync(eaccesPath, JSON.stringify({ schemaVersion: 1, feedUrl: '', publicKey: '' }), 'utf8');
    chmodSync(eaccesPath, 0o000);
    try {
      let realReadCode = null;
      try {
        readFileSync(eaccesPath, 'utf8');
      } catch (error) {
        realReadCode = error?.code ?? null;
      }
      if (realReadCode === 'EACCES') {
        assertPathErrorRejected('EACCES(real)', eaccesPath, /内置更新配置读取失败/);
      }
    } finally {
      chmodSync(eaccesPath, 0o600);
    }
  }

  // ENOTDIR：注入 lstat ENOTDIR 跨平台必测；POSIX 真实路径组件再测（Windows 内核把该类
  // 路径折叠为 ENOENT，无法以真实路径构造 ENOTDIR）。
  withPatchedFs((wrap) => {
    wrap('lstatSync', (orig, p, ...rest) => {
      if (String(p) === validPlaceholderPath) {
        const error = new Error('ENOTDIR: not a directory, lstat');
        error.code = 'ENOTDIR';
        throw error;
      }
      return orig(p, ...rest);
    });
  }, () => {
    assertPathErrorRejected('ENOTDIR(lstat)', validPlaceholderPath, /内置更新配置路径不可访问/);
  });
  const notDirFile = path.join(root, 'not-a-directory');
  writeFileSync(notDirFile, 'regular file, not a directory', 'utf8');
  const notDirPath = path.join(notDirFile, 'builtin-config.json');
  let realNotDirCode = null;
  try {
    lstatSync(notDirPath);
  } catch (error) {
    realNotDirCode = error?.code ?? null;
  }
  if (realNotDirCode === 'ENOTDIR') {
    assertPathErrorRejected('ENOTDIR(real)', notDirPath, /内置更新配置路径不可访问/);
  }

  // 断链符号链接：lstat 成功（链接本身存在）但 read 报 ENOENT，不得当作缺失回退。
  const danglingTarget = path.join(root, 'missing-symlink-target.json');
  const danglingLink = path.join(root, 'dangling-builtin.json');
  let danglingCreated = false;
  try {
    symlinkSync(danglingTarget, danglingLink, 'file');
    danglingCreated = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'UNKNOWN'].includes(error?.code)) throw error;
  }
  if (danglingCreated) {
    assert.equal(lstatSync(danglingLink).isSymbolicLink(), true, '断链夹具必须仍是符号链接');
    let danglingReadCode = null;
    try {
      readFileSync(danglingLink, 'utf8');
    } catch (error) {
      danglingReadCode = error?.code ?? null;
    }
    if (danglingReadCode === 'ENOENT') {
      assertPathErrorRejected('断链符号链接(real)', danglingLink, /内置更新配置读取失败/);
    }
  }
  // 断链/竞态模拟：lstat 能看到路径，但读取报 ENOENT，必须拒绝而非回退缺失。
  withPatchedFs((wrap) => {
    wrap('readFileSync', (orig, p, ...rest) => {
      if (String(p) === validPlaceholderPath) {
        const error = new Error('ENOENT: no such file or directory, open');
        error.code = 'ENOENT';
        throw error;
      }
      return orig(p, ...rest);
    });
  }, () => {
    assertPathErrorRejected('断链或删除竞态(read ENOENT after lstat)', validPlaceholderPath, /内置更新配置读取失败/);
  });
  assert.equal(loadBuiltinUpdateConfig({ path: validPlaceholderPath }).feedUrl, '', '补丁恢复后有效占位仍可正常读取');

  // 显式测试注入对象仍可在生产模式提供信任根，不依赖随包文件存在。
  const injected = loadUpdateConfig({
    env: { SKYLIGHT_HOME: storageRoot },
    builtinConfigPath: missingBuiltin,
    builtinConfig: {
      schemaVersion: 1,
      feedUrl: 'https://injected.example.invalid/feed',
      publicKey: keyPem,
    },
  });
  assert.equal(injected.feedUrl, 'https://injected.example.invalid/feed');
  assert.equal(injected.publicKey, keyPem.trim());
  assert.equal(readFileSync(runtimeConfigPath, 'utf8').includes('runtime.example.invalid'), true);
});

test('update config: duplicate keys in runtime and builtin JSON are rejected fail-closed', (t) => {
  const keys = testKeys();
  const keyPem = publicKeyPem(keys);
  const root = tempDir(t, 'update-config-duplicates-');
  const storageRoot = path.join(root, 'storage');
  const configPath = path.join(storageRoot, 'update', 'config.json');
  const builtinPath = path.join(root, 'builtin-config.json');

  write(root, 'storage/update/config.json', `{"feedUrl":"https://one.example.invalid/feed","feedUrl":"https://two.example.invalid/feed","publicKey":${JSON.stringify(keyPem)}}`);
  assert.throws(
    () => loadUpdateConfig({ env: { SKYLIGHT_HOME: storageRoot } }),
    (error) => error instanceof UpdateError
      && error.code === 'invalid-update-config'
      && /重复键/.test(error.message)
      && error.details === null,
  );
  assert.throws(
    () => loadUpdateConfig({
      env: {
        SKYLIGHT_HOME: storageRoot,
        SKYLIGHT_UPDATE_FEED_URL: 'https://env.example.invalid/feed',
        SKYLIGHT_UPDATE_PUBLIC_KEY: keyPem,
      },
    }),
    (error) => error instanceof UpdateError && error.code === 'invalid-update-config' && /重复键/.test(error.message),
    '环境变量覆盖不得掩盖运行配置中的重复键',
  );

  writeFileSync(configPath, `{"feedUrl":"https://one.example.invalid/feed","publicKey":${JSON.stringify(keyPem)},"publicKey":${JSON.stringify(keyPem)}}`, 'utf8');
  assert.throws(
    () => loadUpdateConfig({ env: { SKYLIGHT_HOME: storageRoot } }),
    (error) => error instanceof UpdateError && error.code === 'invalid-update-config' && /重复键/.test(error.message),
  );

  writeFileSync(configPath, JSON.stringify({ feedUrl: 'https://file.example.invalid/feed', publicKey: keyPem }), 'utf8');
  writeFileSync(builtinPath, `{"feedUrl":"https://a.example.invalid/feed","feedUrl":"https://b.example.invalid/feed","publicKey":${JSON.stringify(keyPem)}}`, 'utf8');
  const beforeBuiltin = readFileSync(builtinPath, 'utf8');
  const beforeRuntime = readFileSync(configPath, 'utf8');
  assert.throws(
    () => loadUpdateConfig({ env: { SKYLIGHT_HOME: storageRoot }, builtinConfigPath: builtinPath }),
    (error) => error instanceof UpdateError && error.code === 'invalid-update-config' && /重复键/.test(error.message),
    '内置配置重复键必须 fail-closed，不得被运行配置覆盖',
  );
  assert.equal(readFileSync(builtinPath, 'utf8'), beforeBuiltin, '内置配置只读，不得被改写');
  assert.equal(readFileSync(configPath, 'utf8'), beforeRuntime, '读取失败不得改写运行配置');

  assert.throws(
    () => parseStrictJson('{"outer":{"feedUrl":"a","feedUrl":"b"}}'),
    (error) => error instanceof UpdateError && error.code === 'invalid-update-config' && /重复键/.test(error.message),
  );
  assert.throws(
    () => parseStrictJson('{"feedUrl":1,"\\u0066eedUrl":2}'),
    (error) => error instanceof UpdateError && error.code === 'invalid-update-config' && /重复键/.test(error.message),
    '转义后等价的键也必须按重复键拒绝',
  );
  assert.deepEqual(parseStrictJson('{"feedUrl":"https://same.example.invalid/feed","publicKey":"same"}'), {
    feedUrl: 'https://same.example.invalid/feed',
    publicKey: 'same',
  });

  const runtimeInvalidCases = [
    ['test-mode', JSON.stringify({ feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem, testMode: true })],
    ['non-string-feed', JSON.stringify({ feedUrl: 123, publicKey: keyPem })],
    ['non-string-channel', JSON.stringify({ feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem, channel: 7 })],
    ['schema-version', JSON.stringify({ schemaVersion: 2, feedUrl: 'https://updates.example.invalid/feed', publicKey: keyPem })],
  ];
  for (const [label, text] of runtimeInvalidCases) {
    writeFileSync(configPath, text, 'utf8');
    assert.throws(
      () => loadUpdateConfig({ env: { SKYLIGHT_HOME: storageRoot } }),
      (error) => error instanceof UpdateError && error.code === 'invalid-update-config',
      `运行配置 ${label} 必须 fail-closed`,
    );
  }
});

test('update runner CLI (item 314): default production rejects missing/damaged bundled config without executing update', (t) => {
  const keys = testKeys();
  const keyPem = publicKeyPem(keys);
  const scenarios = [
    {
      label: 'missing-builtin',
      builtinConfig: null,
      detailPattern: /内置更新配置缺失/,
      expectMissing: true,
    },
    {
      label: 'damaged-malformed-json',
      builtinConfig: '{"schemaVersion":1,"feedUrl":"https://updates.example.invalid/feed",',
      detailPattern: /内置更新配置解析失败/,
      expectMissing: false,
    },
    {
      label: 'damaged-invalid-schema-key',
      builtinConfig: JSON.stringify({
        schemaVersion: 1,
        feedUrl: 'https://updates.example.invalid/feed',
        publicKey: 'not-a-public-key',
      }),
      detailPattern: /内置更新配置.*publicKey/,
      expectMissing: false,
    },
  ];
  for (const { label, builtinConfig, detailPattern, expectMissing } of scenarios) {
    const { root, runner } = buildIsolatedUpdatePayload(t, { builtinConfig });
    const storageRoot = path.join(root, 'storage');
    write(storageRoot, 'update/config.json', JSON.stringify({
      feedUrl: 'https://runtime.example.invalid/feed',
      publicKey: keyPem,
      channel: 'nightly',
    }));
    const installDir = path.join(root, 'install');
    writeInstalledVersion(installDir, '0.5.0');
    write(installDir, 'user-data.txt', 'keep-me');
    const beforeInstall = snapshotTree(installDir);
    const beforeStorage = snapshotTree(storageRoot);
    const env = { SKYLIGHT_HOME: storageRoot, SKYLIGHT_UPDATE_TEST_MODE: '1' };

    for (const mode of [undefined, 'production']) {
      const args = ['--mode', 'check', '--install-dir', installDir];
      if (mode !== undefined) args.push('--config-mode', mode);
      const check = runRunnerAt(runner, args, env);
      const context = `${label} mode=${String(mode)}`;
      assert.equal(check.status, 0, `${context}: ${check.stderr}`);
      assert.equal(check.json.ok, true, context);
      assert.equal(check.json.status, 'unavailable', context);
      assert.equal(check.json.reason, 'invalid-update-config', context);
      assert.equal(check.json.executed, false, `${context} must not execute update`);
      assert.match(check.json.detail ?? '', detailPattern, `${context} detail`);
      assert.doesNotMatch(check.json.detail ?? '', /runtime\.example\.invalid/, `${context} must not fall back to runtime config`);
      if (expectMissing) {
        assert.match(check.json.detail ?? '', /内置更新配置缺失/, `${context} 必须报告缺失`);
      } else {
        assert.doesNotMatch(check.json.detail ?? '', /内置更新配置缺失/, `${context} 损坏不得误判为缺失`);
      }
    }

    const apply = runRunnerAt(runner, ['--mode', 'apply', '--install-dir', installDir, '--idle'], env);
    assert.equal(apply.status, 0, `${label} apply: ${apply.stderr}`);
    assert.equal(apply.json.ok, true, `${label} apply`);
    assert.equal(apply.json.status, 'unavailable', `${label} apply`);
    assert.equal(apply.json.reason, 'invalid-update-config', `${label} apply`);
    assert.equal(apply.json.executed, false, `${label} apply must not execute update`);
    assert.match(apply.json.detail ?? '', detailPattern, `${label} apply detail`);
    assert.deepEqual(snapshotTree(installDir), beforeInstall, `${label} apply must not modify install dir`);
    assert.deepEqual(snapshotTree(storageRoot), beforeStorage, `${label} apply must not touch runtime config or write status`);
  }
});

test('update runner CLI (item 314): --config-mode reaches engine; development/rehearsal fall back only for truly missing bundled config', (t) => {
  const storageConfig = JSON.stringify({
    feedUrl: 'https://runtime.example.invalid/feed',
    channel: 'nightly',
  });

  // 缺失夹具：默认/显式 production 拒绝；显式 development/rehearsal 才回退空占位并继续读取运行配置。
  const missing = buildIsolatedUpdatePayload(t, { builtinConfig: null });
  const missingStorage = path.join(missing.root, 'storage');
  write(missingStorage, 'update/config.json', storageConfig);
  const missingInstall = path.join(missing.root, 'install');
  writeInstalledVersion(missingInstall, '0.5.0');
  write(missingInstall, 'user-data.txt', 'keep-me');
  const beforeMissingInstall = snapshotTree(missingInstall);
  const missingEnv = { SKYLIGHT_HOME: missingStorage };

  const defaultCheck = runRunnerAt(missing.runner, ['--mode', 'check', '--install-dir', missingInstall], missingEnv);
  assert.equal(defaultCheck.status, 0, defaultCheck.stderr);
  assert.equal(defaultCheck.json.status, 'unavailable');
  assert.equal(defaultCheck.json.reason, 'invalid-update-config');
  assert.match(defaultCheck.json.detail ?? '', /内置更新配置缺失/, '未传 --config-mode 必须按默认 production 拒绝');

  const explicitProduction = runRunnerAt(
    missing.runner,
    ['--mode', 'check', '--install-dir', missingInstall, '--config-mode', 'production'],
    missingEnv,
  );
  assert.equal(explicitProduction.status, 0, explicitProduction.stderr);
  assert.equal(explicitProduction.json.reason, 'invalid-update-config');
  assert.match(explicitProduction.json.detail ?? '', /内置更新配置缺失/, '显式 --config-mode production 必须拒绝缺失');

  for (const mode of ['development', 'rehearsal']) {
    const check = runRunnerAt(
      missing.runner,
      ['--mode', 'check', '--install-dir', missingInstall, '--config-mode', mode],
      missingEnv,
    );
    assert.equal(check.status, 0, `${mode} check: ${check.stderr}`);
    assert.equal(check.json.ok, true, mode);
    assert.equal(check.json.status, 'unavailable', mode);
    assert.equal(check.json.reason, 'trusted-public-key-missing', `${mode} 缺失必须回退空占位`);
    assert.equal(check.json.channel, 'nightly', `${mode} 回退后必须继续允许运行配置通道`);
    assert.equal(check.json.executed, false, mode);
    assert.doesNotMatch(check.json.detail ?? '', /内置更新配置缺失/, `${mode} 不得再报告内置配置缺失`);

    const apply = runRunnerAt(
      missing.runner,
      ['--mode', 'apply', '--install-dir', missingInstall, '--idle', '--config-mode', mode],
      missingEnv,
    );
    assert.equal(apply.status, 0, `${mode} apply: ${apply.stderr}`);
    assert.equal(apply.json.status, 'unavailable', `${mode} apply`);
    assert.equal(apply.json.reason, 'trusted-public-key-missing', `${mode} apply 缺失回退路径`);
    assert.equal(apply.json.channel, 'nightly', `${mode} apply 必须继续读取运行配置`);
    assert.equal(apply.json.executed, false, `${mode} apply must not execute update`);
    assert.deepEqual(snapshotTree(missingInstall), beforeMissingInstall, `${mode} apply must not modify install dir`);
  }

  // 损坏夹具：显式 development/rehearsal 仍必须 fail-closed，不得回退空占位或运行配置。
  const damagedScenarios = [
    ['malformed-json', '{"schemaVersion":1,"feedUrl":"https://updates.example.invalid/feed",', /内置更新配置解析失败/],
    ['missing-schema-version', '{"feedUrl":"https://updates.example.invalid/feed"}', /内置更新配置/],
  ];
  for (const [label, builtinConfig, detailPattern] of damagedScenarios) {
    const damaged = buildIsolatedUpdatePayload(t, { builtinConfig });
    const damagedStorage = path.join(damaged.root, 'storage');
    write(damagedStorage, 'update/config.json', storageConfig);
    const damagedInstall = path.join(damaged.root, 'install');
    writeInstalledVersion(damagedInstall, '0.5.0');
    write(damagedInstall, 'user-data.txt', 'keep-me');
    const beforeInstall = snapshotTree(damagedInstall);
    const beforeStorage = snapshotTree(damagedStorage);
    const env = { SKYLIGHT_HOME: damagedStorage };
    for (const mode of ['development', 'rehearsal']) {
      const check = runRunnerAt(
        damaged.runner,
        ['--mode', 'check', '--install-dir', damagedInstall, '--config-mode', mode],
        env,
      );
      const context = `${label} mode=${mode}`;
      assert.equal(check.status, 0, `${context}: ${check.stderr}`);
      assert.equal(check.json.ok, true, context);
      assert.equal(check.json.status, 'unavailable', context);
      assert.equal(check.json.reason, 'invalid-update-config', `${context} 损坏不得回退`);
      assert.equal(check.json.executed, false, context);
      assert.match(check.json.detail ?? '', detailPattern, `${context} detail`);
      assert.doesNotMatch(check.json.detail ?? '', /内置更新配置缺失/, `${context} 损坏不得误判为缺失`);

      const apply = runRunnerAt(
        damaged.runner,
        ['--mode', 'apply', '--install-dir', damagedInstall, '--idle', '--config-mode', mode],
        env,
      );
      assert.equal(apply.status, 0, `${context} apply: ${apply.stderr}`);
      assert.equal(apply.json.status, 'unavailable', `${context} apply`);
      assert.equal(apply.json.reason, 'invalid-update-config', `${context} apply 损坏不得回退`);
      assert.equal(apply.json.executed, false, `${context} apply must not execute update`);
      assert.match(apply.json.detail ?? '', detailPattern, `${context} apply detail`);
      assert.deepEqual(snapshotTree(damagedInstall), beforeInstall, `${context} apply must not modify install dir`);
      assert.deepEqual(snapshotTree(damagedStorage), beforeStorage, `${context} apply must not touch storage`);
    }
  }

  // 正例：随包占位完整时，三种显式模式都正常加载并走到可信公钥缺失。
  const intact = buildIsolatedUpdatePayload(t);
  const intactStorage = path.join(intact.root, 'storage');
  const intactInstall = path.join(intact.root, 'install');
  writeInstalledVersion(intactInstall, '0.5.0');
  for (const mode of ['production', 'development', 'rehearsal']) {
    const check = runRunnerAt(
      intact.runner,
      ['--mode', 'check', '--install-dir', intactInstall, '--config-mode', mode],
      { SKYLIGHT_HOME: intactStorage },
    );
    assert.equal(check.status, 0, `${mode} intact: ${check.stderr}`);
    assert.equal(check.json.ok, true, `${mode} intact`);
    assert.equal(check.json.status, 'unavailable', `${mode} intact`);
    assert.equal(check.json.reason, 'trusted-public-key-missing', `${mode} intact`);
    assert.equal(check.json.executed, false, `${mode} intact`);
  }
});

test('update runner CLI (item 314): rejects unsupported --config-mode values without executing update', (t) => {
  const { root, runner } = buildIsolatedUpdatePayload(t);
  const storageRoot = path.join(root, 'storage');
  write(storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: 'https://runtime.example.invalid/feed',
    channel: 'nightly',
  }));
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');
  write(installDir, 'user-data.txt', 'keep-me');
  const beforeInstall = snapshotTree(installDir);
  const env = { SKYLIGHT_HOME: storageRoot };

  for (const badMode of ['', 'dev', 'Development', 'test', 'production ']) {
    const check = runRunnerAt(
      runner,
      ['--mode', 'check', '--install-dir', installDir, '--config-mode', badMode],
      env,
    );
    const context = `check mode=${JSON.stringify(badMode)}`;
    assert.equal(check.status, 0, `${context}: ${check.stderr}`);
    assert.equal(check.json.ok, true, context);
    assert.equal(check.json.status, 'unavailable', context);
    assert.equal(check.json.reason, 'invalid-update-config', context);
    assert.equal(check.json.executed, false, context);
    assert.match(check.json.detail ?? '', /不支持的内置更新配置模式/, `${context} 必须拒绝非法模式`);
  }
  const apply = runRunnerAt(
    runner,
    ['--mode', 'apply', '--install-dir', installDir, '--idle', '--config-mode', 'invalid'],
    env,
  );
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(apply.json.status, 'unavailable');
  assert.equal(apply.json.reason, 'invalid-update-config');
  assert.equal(apply.json.executed, false);
  assert.match(apply.json.detail ?? '', /不支持的内置更新配置模式/);
  assert.deepEqual(snapshotTree(installDir), beforeInstall, '非法模式不得修改安装目录');
});

test('update builtin config: stable/nightly channels stay isolated for an HTTPS placeholder feed', async (t) => {
  const keys = testKeys();
  const root = tempDir(t, 'update-builtin-channels-');
  const builtinPath = path.join(root, 'builtin-config.json');
  writeFileSync(builtinPath, JSON.stringify({
    schemaVersion: 1,
    feedUrl: 'https://updates.example.invalid/feed',
    publicKey: publicKeyPem(keys),
  }), 'utf8');

  const stableInstall = path.join(root, 'install-stable');
  const nightlyInstall = path.join(root, 'install-nightly');
  writeInstalledVersion(stableInstall, '0.5.0');
  writeInstalledVersion(nightlyInstall, '0.5.0');
  const stablePkg = createPackage(root, 'pkg-stable', { version: '0.6.0', sourceHead: SOURCE_SHA_V2 });
  const nightlyPkg = createPackage(root, 'pkg-nightly', { version: '0.6.0', sourceHead: SOURCE_SHA_V2 });
  const stableFixture = createReleaseFixture({
    keys,
    packageDir: stablePkg,
    version: '0.6.0',
    sourceSha: SOURCE_SHA_V2,
    channel: 'stable',
  });
  const nightlyFixture = createReleaseFixture({
    keys,
    packageDir: nightlyPkg,
    version: '0.6.0-nightly.20261230',
    sourceSha: SOURCE_SHA_V2,
    channel: 'nightly',
  });
  const routes = {
    ...feedRoutes(stableFixture, '/feed', 'stable'),
    ...feedRoutes(nightlyFixture, '/feed', 'nightly'),
  };

  const stableConfig = loadUpdateConfig({
    env: { SKYLIGHT_HOME: path.join(root, 'storage-stable') },
    builtinConfigPath: builtinPath,
  });
  assert.equal(stableConfig.testMode, false);
  assert.equal(stableConfig.channel, 'stable');
  const stableRequests = [];
  const stableResult = await checkForUpdate({
    config: stableConfig,
    installDir: stableInstall,
    fetchImpl: fakeRouteFetch(routes, stableRequests),
  });
  assert.equal(stableResult.ok, true, JSON.stringify(stableResult));
  assert.equal(stableResult.status, 'ready', JSON.stringify(stableResult));
  assert.equal(stableResult.version, '0.6.0');
  assert.equal(stableResult.channel, 'stable');
  assert.ok(stableRequests.length >= 3);
  assert.equal(
    stableRequests.every((url) => url.startsWith('https://updates.example.invalid/feed/stable/')),
    true,
    `stable 通道只能访问 stable URL：${stableRequests.join(', ')}`,
  );
  assert.equal(stableRequests.some((url) => url.includes('/nightly/')), false);

  const nightlyConfig = loadUpdateConfig({
    env: {
      SKYLIGHT_HOME: path.join(root, 'storage-nightly'),
      SKYLIGHT_UPDATE_CHANNEL: 'nightly',
    },
    builtinConfigPath: builtinPath,
  });
  const nightlyRequests = [];
  const nightlyResult = await checkForUpdate({
    config: nightlyConfig,
    installDir: nightlyInstall,
    fetchImpl: fakeRouteFetch(routes, nightlyRequests),
  });
  assert.equal(nightlyResult.ok, true, JSON.stringify(nightlyResult));
  assert.equal(nightlyResult.status, 'ready', JSON.stringify(nightlyResult));
  assert.equal(nightlyResult.version, '0.6.0-nightly.20261230');
  assert.equal(nightlyResult.channel, 'nightly');
  assert.ok(nightlyRequests.length >= 3);
  assert.equal(
    nightlyRequests.every((url) => url.startsWith('https://updates.example.invalid/feed/nightly/')),
    true,
    `nightly 通道只能访问 nightly URL：${nightlyRequests.join(', ')}`,
  );
  assert.equal(nightlyRequests.some((url) => url.includes('/stable/')), false);

  // 默认 stable 请求源误投 nightly 清单时必须拒绝（反之亦然），不得暂存或执行。
  const wrongChannelInstall = path.join(root, 'install-wrong-channel');
  writeInstalledVersion(wrongChannelInstall, '0.5.0');
  const crossRoutes = {
    ...feedRoutes(nightlyFixture, '/feed', 'stable'),
  };
  const wrongChannelRequests = [];
  const crossStable = await checkForUpdate({
    config: loadUpdateConfig({
      env: { SKYLIGHT_HOME: path.join(root, 'storage-cross-stable') },
      builtinConfigPath: builtinPath,
    }),
    installDir: wrongChannelInstall,
    fetchImpl: fakeRouteFetch(crossRoutes, wrongChannelRequests),
  });
  assert.equal(crossStable.ok, false);
  assert.equal(crossStable.status, 'rejected');
  assert.equal(crossStable.reason, 'channel-mismatch');
  assert.equal(wrongChannelRequests.some((url) => url.endsWith('.zip')), false, '通道不匹配不得下载附件');
  assert.equal(existsSync(path.join(root, 'storage-cross-stable', 'update', 'staged.json')), false);

  const crossNightlyRequests = [];
  const crossNightly = await checkForUpdate({
    config: loadUpdateConfig({
      env: {
        SKYLIGHT_HOME: path.join(root, 'storage-cross-nightly'),
        SKYLIGHT_UPDATE_CHANNEL: 'nightly',
      },
      builtinConfigPath: builtinPath,
    }),
    installDir: wrongChannelInstall,
    fetchImpl: fakeRouteFetch({ ...feedRoutes(stableFixture, '/feed', 'nightly') }, crossNightlyRequests),
  });
  assert.equal(crossNightly.ok, false);
  assert.equal(crossNightly.status, 'rejected');
  assert.equal(crossNightly.reason, 'channel-mismatch');
  assert.equal(crossNightlyRequests.some((url) => url.endsWith('.zip')), false);
});

test('update builtin config: staged downgrade against a newer managed install is refused without executing scripts', async (t) => {
  const keys = testKeys();
  const root = tempDir(t, 'update-builtin-downgrade-');
  const storageRoot = path.join(root, 'storage');
  const builtinPath = path.join(root, 'builtin-config.json');
  writeFileSync(builtinPath, JSON.stringify({
    schemaVersion: 1,
    feedUrl: 'https://updates.example.invalid/feed',
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }), 'utf8');
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');
  const pkg = createPackage(root, 'pkg-0.6.0', { version: '0.6.0', sourceHead: SOURCE_SHA_V2 });
  const fixture = createReleaseFixture({
    keys,
    packageDir: pkg,
    version: '0.6.0',
    sourceSha: SOURCE_SHA_V2,
    channel: 'stable',
  });
  const config = loadUpdateConfig({
    env: { SKYLIGHT_HOME: storageRoot },
    builtinConfigPath: builtinPath,
  });
  const staged = await checkForUpdate({
    config,
    installDir,
    fetchImpl: fakeRouteFetch(feedRoutes(fixture, '/feed', 'stable')),
  });
  assert.equal(staged.status, 'ready', JSON.stringify(staged));
  assert.equal(staged.version, '0.6.0');

  const newerManagedTarget = path.join(root, 'managed-0.7.0');
  writeManagedTarget(newerManagedTarget, { installId: '1'.repeat(32), version: '0.7.0' });
  const calls = [];
  const result = await applyStagedUpdate({
    config,
    installDir: newerManagedTarget,
    idle: true,
    platform: 'win32',
    runPowerShell: (args) => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    },
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason, 'downgrade-refused');
  assert.equal(result.currentVersion, '0.7.0');
  assert.equal(result.version, '0.6.0');
  assert.equal(result.executed, false);
  assert.equal(calls.length, 0, '降级拒绝不得执行 install/rollback 脚本');
});

test('packaging: b7 formal release forbids built-in update config injection and matches parser/validator', { skip: process.platform === 'win32' ? false : 'PowerShell packaging regression is Windows-only' }, (t) => {
  const powershell = findPowerShell();
  assert.ok(powershell !== null, 'PowerShell is required');
  const keys = testKeys();
  const repoPlaceholderPath = path.join(ROOT, 'app', 'update', 'builtin-config.json');
  const repoPlaceholder = readFileSync(repoPlaceholderPath);
  const validFeed = 'https://updates.example.invalid/feed';
  const keyPem = publicKeyPem(keys);
  const cases = [
    ['none', {}, true],
    ['feed-only', { SKYLIGHT_BUILD_UPDATE_FEED_URL: validFeed }, false],
    ['key-only', { SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY: keyPem }, false],
    ['both', { SKYLIGHT_BUILD_UPDATE_FEED_URL: validFeed, SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY: keyPem }, false],
    ['invalid-no-host', { SKYLIGHT_BUILD_UPDATE_FEED_URL: 'https://', SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY: keyPem }, false],
    ['invalid-credentials', { SKYLIGHT_BUILD_UPDATE_FEED_URL: CREDENTIAL_FEED_FIXTURE, SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY: keyPem }, false],
    ['invalid-key', { SKYLIGHT_BUILD_UPDATE_FEED_URL: validFeed, SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY: 'not-a-public-key' }, false],
  ];
  for (const [label, envExtra, expectOk] of cases) {
    const payloadRoot = path.join(tempDir(t, `b7-update-${label}-`), 'payload');
    mkdirSync(path.join(payloadRoot, 'app', 'update'), { recursive: true });
    copyFileSync(repoPlaceholderPath, path.join(payloadRoot, 'app', 'update', 'builtin-config.json'));
    const result = spawnSync(
      powershell,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', B7_UPDATE_CONFIG_SCRIPT, '-PayloadRoot', payloadRoot],
      { encoding: 'utf8', windowsHide: true, env: cleanBuildEnv(envExtra) },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    const payloadConfig = path.join(payloadRoot, 'app', 'update', 'builtin-config.json');
    if (expectOk) {
      assert.equal(result.status, 0, output);
      assert.equal(readFileSync(payloadConfig).equals(repoPlaceholder), true, '默认路径必须逐字节保留仓库占位');
      const parsed = loadBuiltinUpdateConfig({ path: payloadConfig });
      assert.deepEqual({ ...parsed }, { feedUrl: '', publicKey: '', channel: 'stable' });
      const fixture = buildReleaseValidatorFixture(t);
      const validation = validateFixture(fixture);
      assert.equal(validation.ok, true, validation.violations.join('\n'));
    } else {
      assert.notEqual(result.status, 0, `${label} 必须 fail-fast`);
      assert.match(output, /build-time update config injection is forbidden in formal release builds/, `${label} 缺少 fail-fast 说明`);
      assert.equal(readFileSync(payloadConfig).equals(repoPlaceholder), true, `${label} 不得改写占位文件`);
    }
  }

  // b7-build-release.ps1 本体也在构建前执行同一 fail-fast 检查。
  const b7 = spawnSync(
    powershell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', B7_BUILD_SCRIPT, '-OutRoot', tempDir(t, 'b7-inject-out-'), '-SkipBuild'],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: cleanBuildEnv({
        SKYLIGHT_BUILD_UPDATE_FEED_URL: validFeed,
        SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY: keyPem,
      }),
    },
  );
  assert.notEqual(b7.status, 0, 'b7 正式构建必须拒绝注入');
  assert.match(`${b7.stdout}\n${b7.stderr}`, /build-time update config injection is forbidden in formal release builds/);

  // 证明正式链禁止注入的原因：注入后的 payload 会被 validator 逐字节拒绝。
  const injectedFixture = buildReleaseValidatorFixture(t);
  writeFileSync(
    path.join(injectedFixture.packageRoot, 'payload', 'app', 'update', 'builtin-config.json'),
    `${JSON.stringify({ schemaVersion: 1, feedUrl: validFeed, publicKey: keyPem }, null, 2)}\n`,
    'utf8',
  );
  const rejected = validateFixture(injectedFixture);
  assert.equal(rejected.ok, false);
  assert.ok(
    rejected.violations.some((line) => line.includes('payload/app/update/builtin-config.json: 内容与仓库不一致')),
    rejected.violations.join('\n'),
  );
});

// ────────────────────────────── isolated rehearsal (Windows PowerShell scripts) ──────────────────────────────

function setupWindowsRehearsal(t, { keys, version = '0.6.0', packageVersion = version, sourceSha = SOURCE_SHA_V2, channel = 'stable' }) {
  const workspace = tempDir(t, 'update-rehearsal-');
  const storageRoot = path.join(workspace, 'storage');
  const target = path.join(workspace, 'install', 'app');
  const v1Pkg = createPackage(workspace, 'pkg-v1', {
    version: '0.5.0',
    sourceHead: SHA,
    exeBytes: Buffer.from('MZ-SKYLIGHT-V1-OLD'),
    extra: { 'old-only.txt': 'old-version-file' },
  });
  installFixturePackage(v1Pkg, target);
  const installedBefore = snapshotTree(target);
  write(storageRoot, 'ssh/profiles.json', JSON.stringify({ version: 1, profiles: [{ id: 'keep-me' }] }));
  write(storageRoot, 'logs/serial-archive.ndjson', '{"round":"keep-history"}\n');
  write(storageRoot, 'shell.layout', '{"sidebar_open":true}\n');
  const userDataBefore = snapshotTree(storageRoot);

  const v2Pkg = createPackage(workspace, 'pkg-v2', {
    version: packageVersion,
    sourceHead: sourceSha,
    exeBytes: Buffer.from('MZ-SKYLIGHT-V2-NEW'),
    extra: { 'new-only.txt': 'new-version-file' },
  });
  const fixture = createReleaseFixture({ keys, packageDir: v2Pkg, version, sourceSha, channel });
  const configPath = path.join(storageRoot, 'update', 'config.json');
  const config = directConfig(storageRoot, { feedUrl: '', publicKey: publicKeyPem(keys), channel, testMode: true });
  return { workspace, storageRoot, target, installedBefore, userDataBefore, fixture, configPath, config };
}

test('update rehearsal (Windows): isolated upgrade succeeds and preserves user config and history', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  const env = setupWindowsRehearsal(t, { keys });
  const base = await startFeedServer(t, feedRoutes(env.fixture));
  write(env.storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }));
  const runnerEnv = {
    SKYLIGHT_HOME: env.storageRoot,
    SKYLIGHT_UPDATE_CONFIG: env.configPath,
    SKYLIGHT_UPDATE_TEST_MODE: '1',
  };

  const check = await runRunnerAsync(['--mode', 'check', '--install-dir', env.target, '--channel', 'stable'], runnerEnv);
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  assert.equal(check.json.ok, true);
  assert.equal(check.json.status, 'ready', JSON.stringify(check.json));
  assert.deepEqual(snapshotTree(env.target), env.installedBefore, 'staging must not touch the installed tree');

  const busy = await runRunnerAsync(['--mode', 'apply', '--install-dir', env.target], runnerEnv);
  assert.equal(busy.status, 0, `${busy.stdout}\n${busy.stderr}`);
  assert.equal(busy.json.status, 'deferred');
  assert.deepEqual(snapshotTree(env.target), env.installedBefore, 'busy/deferred apply must not touch the installed tree');

  const apply = await runRunnerAsync(['--mode', 'apply', '--install-dir', env.target, '--idle'], runnerEnv);
  assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
  assert.equal(apply.json.ok, true);
  assert.equal(apply.json.status, 'applied');
  assert.equal(apply.json.version, '0.6.0');
  assert.equal(apply.json.previousVersion, '0.5.0');
  assert.equal(readFileSync(path.join(env.target, 'VERSION'), 'utf8').includes('version=0.6.0'), true);
  assert.equal(readFileSync(path.join(env.target, EXE_NAME), 'utf8'), 'MZ-SKYLIGHT-V2-NEW');
  assert.equal(readFileSync(path.join(env.target, 'new-only.txt'), 'utf8'), 'new-version-file');
  assert.equal(existsSync(path.join(env.target, 'old-only.txt')), false);
  const manifest = readInstallManifest(env.target);
  assert.equal(manifest.version, '0.6.0');
  assert.ok(manifest.backup && existsSync(manifest.backup), 'existing install.ps1 -Force backup must exist');
  assert.equal(readFileSync(path.join(manifest.backup, 'tree', EXE_NAME), 'utf8'), 'MZ-SKYLIGHT-V1-OLD');
  assert.deepEqual(snapshotTree(path.join(env.storageRoot, 'ssh')), {
    'profiles.json': { type: 'file', base64: env.userDataBefore['ssh/profiles.json'].base64 },
  });
  assert.equal(readFileSync(path.join(env.storageRoot, 'logs', 'serial-archive.ndjson'), 'utf8'), '{"round":"keep-history"}\n');
  assert.equal(readFileSync(path.join(env.storageRoot, 'shell.layout'), 'utf8'), '{"sidebar_open":true}\n');
  const stagedAfter = existsSync(path.join(env.storageRoot, 'update', 'staged.json'));
  assert.equal(stagedAfter, false, 'successful apply removes the staged update marker');
});

test('update rehearsal (Windows): post-install failure restores previous version through rollback.ps1', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  const env = setupWindowsRehearsal(t, { keys });
  const base = await startFeedServer(t, feedRoutes(env.fixture));
  write(env.storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }));
  const envVars = {
    ...process.env,
    SKYLIGHT_HOME: env.storageRoot,
    SKYLIGHT_UPDATE_CONFIG: env.configPath,
    SKYLIGHT_UPDATE_TEST_MODE: '1',
  };
  const config = loadUpdateConfig({ env: envVars });
  const staged = await checkForUpdate({ config, installDir: env.target });
  assert.equal(staged.status, 'ready', JSON.stringify(staged));

  const result = await applyStagedUpdate({
    config,
    installDir: env.target,
    idle: true,
    hooks: {
      afterInstall: () => {
        // Simulate a broken post-install state: corrupt the installed manifest version so the
        // updater's post-install verification must fail and roll back using the real rollback.ps1.
        const manifestPath = path.join(env.target, 'install-manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        manifest.version = '9.9.9-broken';
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'rolled-back', JSON.stringify(result));
  assert.equal(result.rollbackInvoked, true);
  assert.equal(result.restored, true);
  assert.equal(result.restoredVersion, '0.5.0');
  assert.deepEqual(snapshotTree(env.target), env.installedBefore, 'rollback must restore the previous install byte-for-byte');
  assert.equal(readFileSync(path.join(env.storageRoot, 'logs', 'serial-archive.ndjson'), 'utf8'), '{"round":"keep-history"}\n');
  assert.equal(readFileSync(path.join(env.storageRoot, 'shell.layout'), 'utf8'), '{"sidebar_open":true}\n');
  assert.equal(readFileSync(path.join(env.storageRoot, 'ssh', 'profiles.json'), 'utf8'), JSON.stringify({ version: 1, profiles: [{ id: 'keep-me' }] }));
  const leftovers = readdirSync(path.dirname(env.target)).filter((name) => name.includes('.rune-backup-') || name.includes('.rune-rollback-current-'));
  assert.deepEqual(leftovers, [], 'rollback must clean its own backup container');
});


test('update rehearsal (Windows): interrupted install at backup-ready/target-created/mid-copy auto-rolls back through transaction and preserves user data', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  const env = setupWindowsRehearsal(t, { keys });
  const base = await startFeedServer(t, feedRoutes(env.fixture));
  write(env.storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }));
  const envVars = {
    ...process.env,
    SKYLIGHT_HOME: env.storageRoot,
    SKYLIGHT_UPDATE_CONFIG: env.configPath,
    SKYLIGHT_UPDATE_TEST_MODE: '1',
  };
  const config = loadUpdateConfig({ env: envVars });
  for (const abortAt of ['backup-ready', 'target-created', 'mid-copy']) {
    const staged = await checkForUpdate({ config, installDir: env.target });
    assert.equal(staged.status, 'ready', `${abortAt}: ${JSON.stringify(staged)}`);
    const result = await applyStagedUpdate({
      config,
      installDir: env.target,
      idle: true,
      runPowerShell: ({ script, args, timeoutMs }) => runPowerShellFile(
        script,
        args,
        { SKYLIGHT_TEST_INSTALL_ABORT_AT: abortAt },
        timeoutMs,
      ),
    });
    assert.equal(result.ok, false, `${abortAt}: ${JSON.stringify(result)}`);
    assert.equal(result.status, 'rolled-back', `${abortAt}: ${JSON.stringify(result)}`);
    assert.equal(result.rollbackInvoked, true, `${abortAt}: rollback must be invoked`);
    assert.equal(result.restored, true, `${abortAt}: old tree must be restored`);
    assert.equal(result.restoredVersion, '0.5.0', `${abortAt}: ${JSON.stringify(result)}`);
    assert.deepEqual(snapshotTree(env.target), env.installedBefore, `${abortAt}: old tree must match byte-for-byte`);
    assert.equal(existsSync(path.join(env.storageRoot, 'update', 'update-transaction.json')), false, `${abortAt}: transaction must be cleared`);
    assert.equal(existsSync(path.join(env.storageRoot, 'update', 'recovery-rollback.ps1')), false, `${abortAt}: recovery rollback copy must be cleared`);
    assert.equal(existsSync(path.join(env.storageRoot, 'update', 'activity-lease.json')), false, `${abortAt}: activity lease must be released after rollback`);
    assert.equal(existsSync(path.join(env.storageRoot, 'update', 'host-hardware-active.json')), false);
    const leftovers = readdirSync(path.dirname(env.target)).filter((name) => name.includes('.rune-backup-') || name.includes('.rune-rollback-current-'));
    assert.deepEqual(leftovers, [], `${abortAt}: rollback must clean its backup container`);
    assert.equal(readFileSync(path.join(env.storageRoot, 'logs', 'serial-archive.ndjson'), 'utf8'), '{"round":"keep-history"}\n');
    assert.equal(readFileSync(path.join(env.storageRoot, 'shell.layout'), 'utf8'), '{"sidebar_open":true}\n');
    assert.equal(readFileSync(path.join(env.storageRoot, 'ssh', 'profiles.json'), 'utf8'), JSON.stringify({ version: 1, profiles: [{ id: 'keep-me' }] }));
  }
});

test('update rehearsal (Windows): restart entry recovers an interrupted transaction with target missing/partial and completes an installed one', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  // 1) Crash with transaction left behind and partial target: check entry must restore old tree.
  const env = setupWindowsRehearsal(t, { keys });
  const base = await startFeedServer(t, feedRoutes(env.fixture));
  write(env.storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }));
  const envVars = {
    ...process.env,
    SKYLIGHT_HOME: env.storageRoot,
    SKYLIGHT_UPDATE_CONFIG: env.configPath,
    SKYLIGHT_UPDATE_TEST_MODE: '1',
  };
  const config = loadUpdateConfig({ env: envVars });
  const txPath = path.join(env.storageRoot, 'update', 'update-transaction.json');
  const aborted = runPowerShellFile(
    path.join(env.workspace, 'pkg-v2', 'install.ps1'),
    ['-Target', env.target, '-Force', '-NoShortcuts', '-Transaction', txPath, '-ReleaseVersion', '0.6.0', '-ReleaseChannel', 'stable', '-SourceSha', SOURCE_SHA_V2],
    { SKYLIGHT_TEST_INSTALL_ABORT_AT: 'mid-copy' },
  );
  assert.equal(aborted.status, 97, `${aborted.stdout}\n${aborted.stderr}`);
  assert.equal(existsSync(txPath), true, 'aborted install must leave a durable transaction');
  assert.notDeepEqual(snapshotTree(env.target), env.installedBefore, 'aborted mid-copy target must be partial');
  const recovered = await checkForUpdate({ config, installDir: env.target });
  assert.equal(recovered.status, 'rolled-back', JSON.stringify(recovered));
  assert.equal(recovered.recovered, true, JSON.stringify(recovered));
  assert.equal(recovered.restored, true, JSON.stringify(recovered));
  assert.equal(recovered.rollbackInvoked, true, JSON.stringify(recovered));
  assert.deepEqual(snapshotTree(env.target), env.installedBefore, 'restart recovery must restore old tree byte-for-byte');
  assert.equal(existsSync(txPath), false);
  assert.equal(existsSync(path.join(env.storageRoot, 'update', 'activity-lease.json')), false);
  assert.equal(readFileSync(path.join(env.storageRoot, 'ssh', 'profiles.json'), 'utf8'), JSON.stringify({ version: 1, profiles: [{ id: 'keep-me' }] }));

  // 2) Crash after install script committed but before engine mirror/cleanup: check entry completes the transaction.
  const env2 = setupWindowsRehearsal(t, { keys });
  const base2 = await startFeedServer(t, feedRoutes(env2.fixture));
  write(env2.storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: `${base2}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }));
  const config2 = loadUpdateConfig({
    env: {
      ...process.env,
      SKYLIGHT_HOME: env2.storageRoot,
      SKYLIGHT_UPDATE_CONFIG: env2.configPath,
      SKYLIGHT_UPDATE_TEST_MODE: '1',
    },
  });
  const txPath2 = path.join(env2.storageRoot, 'update', 'update-transaction.json');
  const committed = runPowerShellFile(
    path.join(env2.workspace, 'pkg-v2', 'install.ps1'),
    ['-Target', env2.target, '-Force', '-NoShortcuts', '-Transaction', txPath2, '-ReleaseVersion', '0.6.0', '-ReleaseChannel', 'stable', '-SourceSha', SOURCE_SHA_V2],
  );
  assert.equal(committed.status, 0, `${committed.stdout}\n${committed.stderr}`);
  assert.equal(existsSync(txPath2), true);
  assert.equal(existsSync(path.join(env2.target, 'update-release.json')), true);
  assert.equal(existsSync(path.join(env2.storageRoot, 'update', 'installed-release.json')), false);
  const completed = await checkForUpdate({ config: config2, installDir: env2.target });
  assert.equal(completed.status, 'applied', JSON.stringify(completed));
  assert.equal(completed.recovered, true, JSON.stringify(completed));
  assert.equal(completed.version, '0.6.0');
  assert.equal(existsSync(txPath2), false, 'completed recovery must clean the transaction');
  assert.equal(existsSync(path.join(env2.storageRoot, 'update', 'activity-lease.json')), false);
  const mirror = JSON.parse(readFileSync(path.join(env2.storageRoot, 'update', 'installed-release.json'), 'utf8'));
  assert.equal(mirror.version, '0.6.0');
  assert.equal(mirror.channel, 'stable');
  assert.equal(mirror.sourceSha, SOURCE_SHA_V2);

  // 3) Target completely missing (backup-ready abort) + alternate Windows path spelling (case/slashes/..): must still recover.
  const env3 = setupWindowsRehearsal(t, { keys });
  const txPath3 = path.join(env3.storageRoot, 'update', 'update-transaction.json');
  const abortedMissing = runPowerShellFile(
    path.join(env3.workspace, 'pkg-v2', 'install.ps1'),
    ['-Target', env3.target, '-Force', '-NoShortcuts', '-Transaction', txPath3, '-ReleaseVersion', '0.6.0', '-ReleaseChannel', 'stable', '-SourceSha', SOURCE_SHA_V2],
    { SKYLIGHT_TEST_INSTALL_ABORT_AT: 'backup-ready' },
  );
  assert.equal(abortedMissing.status, 97, `${abortedMissing.stdout}\n${abortedMissing.stderr}`);
  assert.equal(existsSync(env3.target), false, 'backup-ready abort leaves target missing');
  const altTargetSpelling = `${path.join(path.dirname(env3.target), 'app', '..', 'APP').replace(/\\/g, '/')}/`;
  const recoveredAlt = await recoverPendingUpdate({
    updateRoot: path.join(env3.storageRoot, 'update'),
    installDir: altTargetSpelling,
  });
  assert.equal(recoveredAlt.status, 'rolled-back', JSON.stringify(recoveredAlt));
  assert.equal(recoveredAlt.recovered, true);
  assert.equal(recoveredAlt.restored, true);
  assert.deepEqual(snapshotTree(env3.target), env3.installedBefore, 'missing target recovered through alternate spelling');
  assert.equal(existsSync(txPath3), false);

  // 4) Cross-target transaction must still be rejected without invoking rollback or touching either directory.
  const env4 = setupWindowsRehearsal(t, { keys });
  const otherTarget = path.join(env4.workspace, 'other-install', 'app');
  mkdirSync(otherTarget, { recursive: true });
  const txPath4 = path.join(env4.storageRoot, 'update', 'update-transaction.json');
  const abortedOther = runPowerShellFile(
    path.join(env4.workspace, 'pkg-v2', 'install.ps1'),
    ['-Target', env4.target, '-Force', '-NoShortcuts', '-Transaction', txPath4, '-ReleaseVersion', '0.6.0', '-ReleaseChannel', 'stable', '-SourceSha', SOURCE_SHA_V2],
    { SKYLIGHT_TEST_INSTALL_ABORT_AT: 'backup-ready' },
  );
  assert.equal(abortedOther.status, 97, `${abortedOther.stdout}\n${abortedOther.stderr}`);
  const mismatch = await recoverPendingUpdate({
    updateRoot: path.join(env4.storageRoot, 'update'),
    installDir: otherTarget,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 'rollback-failed');
  assert.equal(mismatch.reason, 'update-transaction-target-mismatch');
  assert.equal(mismatch.rollbackInvoked, false);
  assert.equal(mismatch.restored, false);
  assert.equal(existsSync(txPath4), true, 'cross-target rejection must preserve the original transaction');
  // Cleanup env4 via the true target.
  const recoveredReal = await recoverPendingUpdate({
    updateRoot: path.join(env4.storageRoot, 'update'),
    installDir: env4.target,
  });
  assert.equal(recoveredReal.status, 'rolled-back', JSON.stringify(recoveredReal));
  assert.equal(recoveredReal.restored, true);
});

test('update transaction target canonicalization: handles Windows case/slash/8.3 short paths while rejecting cross-target and junction aliases', (t) => {
  const root = tempDir(t, 'update-canon-');
  const installDir = path.join(root, 'install', 'app');
  mkdirSync(installDir, { recursive: true });

  // Equivalent spellings (slashes, trailing slash, dot segments, and Windows case).
  const dotted = path.join(root, 'install', '.', 'sub', '..', 'app');
  assert.equal(sameTargetPath(installDir, dotted), true);
  assert.equal(sameTargetPath(installDir, `${installDir}${path.sep}`), true);
  assert.equal(
    sameTargetPath('C:\\Users\\runneradmin\\AppData\\Local\\Temp\\app', 'c:/users/RUNNERADMIN/AppData/Local/Temp/sub/../app/', { platform: 'win32' }),
    true,
  );
  assert.equal(
    sameTargetPath('C:\\Users\\runneradmin\\AppData\\Local\\Temp\\app-a', 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\app-b', { platform: 'win32' }),
    false,
  );

  // Real Windows 8.3 short path expansion for a missing target leaf (CI runner RUNNER~1 <-> runneradmin equivalent).
  if (process.platform === 'win32' && existsSync('C:\\PROGRA~1')) {
    const expanded = realpathSync.native('C:\\PROGRA~1');
    if (expanded.toLowerCase() !== 'c:\\progra~1') {
      const shortMissing = 'C:\\PROGRA~1\\skylight-missing-parent\\install\\app';
      const longMissing = `${expanded}\\skylight-missing-parent\\install\\app`;
      assert.equal(sameTargetPath(shortMissing, longMissing), true, `${canonicalizeTargetPath(shortMissing)} vs ${canonicalizeTargetPath(longMissing)}`);
      assert.equal(sameTargetPath(shortMissing, `${expanded}\\skylight-missing-parent\\install\\other`), false);
    }
  }

  // Symlink/junction alias pointing to installDir must NOT match installDir.
  const aliasDir = path.join(root, 'alias-app');
  symlinkSync(installDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(sameTargetPath(installDir, aliasDir), false, 'symlink/junction alias must not match real target');
});

test('update activity lease: delayed install blocks Host flash/debug with the shared reason until completion', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  const env = setupWindowsRehearsal(t, { keys });
  const base = await startFeedServer(t, feedRoutes(env.fixture));
  write(env.storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }));
  const envVars = {
    ...process.env,
    SKYLIGHT_HOME: env.storageRoot,
    SKYLIGHT_UPDATE_CONFIG: env.configPath,
    SKYLIGHT_UPDATE_TEST_MODE: '1',
  };
  const config = loadUpdateConfig({ env: envVars });
  const staged = await checkForUpdate({ config, installDir: env.target });
  assert.equal(staged.status, 'ready', JSON.stringify(staged));
  const paths = updateActivityPaths(env.storageRoot);
  // 旧操作经真实 Host 分派器尚未结算时，即使空闲标志为真也必须延后；结算后才允许安装。
  let releaseInFlightFlash;
  let flashEnteredResolve;
  const flashEntered = new Promise((resolve) => { flashEnteredResolve = resolve; });
  const delayedHarness = actionHarness({
    services: {
      flash: {
        execute: async () => {
          flashEnteredResolve();
          await new Promise((resolve) => { releaseInFlightFlash = resolve; });
          return { ok: true, value: { action: 'probe', executed: false, outcome: 'not-executed' } };
        },
      },
    },
    updateActivity: paths,
  });
  const projectKey = 'C:/work/update-gate';
  const delayedToken = delayedHarness.tokenForProject(projectKey, 'cli');
  const inFlightFlashPromise = delayedHarness.call(
    'serial.flash',
    { action: 'probe', devSessionId: 's1' },
    { token: delayedToken },
  );
  const entered = await Promise.race([
    flashEntered.then(() => ({ entered: true })),
    inFlightFlashPromise.then((early) => ({ entered: false, early })),
  ]);
  assert.equal(entered.entered, true, `expected serial.flash to enter service: ${JSON.stringify(entered.early)}`);
  const deferredByOld = await applyStagedUpdate({ config, installDir: env.target, idle: true });
  assert.equal(deferredByOld.ok, true, JSON.stringify(deferredByOld));
  assert.equal(deferredByOld.status, 'deferred', JSON.stringify(deferredByOld));
  assert.equal(deferredByOld.reason, 'host-operation-in-progress');
  assert.deepEqual(snapshotTree(env.target), env.installedBefore, 'deferred apply must not touch target');
  assert.equal(existsSync(paths.leaseFile), false, 'deferred apply must not keep a lease');
  releaseInFlightFlash();
  const settledFlash = await inFlightFlashPromise;
  assert.equal(settledFlash.ok, true, JSON.stringify(settledFlash));
  assert.equal(existsSync(paths.activeFile), false, 'settled dispatcher operation must clear active ledger');
  const harness = actionHarness({ services: {}, updateActivity: paths });
  const cliToken = harness.tokenForProject(projectKey, 'cli');
  const mcpToken = harness.tokenForProject(projectKey, 'mcp');
  const flashCall = () => harness.call('serial.flash', { action: 'probe', devSessionId: 's1' }, { token: cliToken });
  const writeCall = () => harness.call('serial.write', { devSessionId: 's1', data: 'aGk=', encoding: 'base64' }, { token: cliToken });
  const readCall = () => harness.call('serial.read', { devSessionId: 's1' }, { token: cliToken });
  const debugCall = () => harness.dispatcher.dispatchDebug(
    {
      action: 'debug.control',
      params: { projectKey, action: 'halt' },
      client: { kind: 'mcp', pid: 1 },
    },
    { token: mcpToken },
  );
  const applyPromise = runRunnerAsync(
    ['--mode', 'apply', '--install-dir', env.target, '--idle'],
    {
      ...envVars,
      SKYLIGHT_TEST_INSTALL_PAUSE_AT: 'backup-ready',
      SKYLIGHT_TEST_INSTALL_PAUSE_MS: '3000',
    },
  );
  await waitFor(() => existsSync(paths.leaseFile), 8000, 'activity lease');
  const lease = JSON.parse(readFileSync(paths.leaseFile, 'utf8'));
  assert.equal(lease.state, 'applying');
  const blockedFlash = await flashCall();
  assert.equal(blockedFlash.ok, false, JSON.stringify(blockedFlash));
  assert.equal(blockedFlash.error.code, 'device/busy', JSON.stringify(blockedFlash));
  assert.equal(blockedFlash.error.details.reason, 'update-in-progress');
  for (const blocked of [await writeCall(), await readCall()]) {
    assert.equal(blocked.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.error.code, 'device/busy', JSON.stringify(blocked));
    assert.equal(blocked.error.details.reason, 'update-in-progress');
  }
  const blockedDebug = await debugCall();
  assert.equal(blockedDebug.ok, false, JSON.stringify(blockedDebug));
  assert.equal(blockedDebug.error.code, 'device/busy', JSON.stringify(blockedDebug));
  assert.equal(blockedDebug.error.details.reason, 'update-in-progress');
  assert.equal(existsSync(paths.activeFile), false, 'blocked operations must not enter the active ledger');
  const applied = await applyPromise;
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  assert.equal(applied.json.status, 'applied', JSON.stringify(applied.json));
  assert.equal(existsSync(paths.leaseFile), false, 'lease must be released after apply completes');
  const afterFlash = await flashCall();
  assert.notEqual(afterFlash.error?.details?.reason, 'update-in-progress', JSON.stringify(afterFlash));
  const afterDebug = await debugCall();
  assert.notEqual(afterDebug.error?.details?.reason, 'update-in-progress', JSON.stringify(afterDebug));
});

test('update activity gate: in-flight hardware operation defers lease acquisition and corrupt lease fails closed', (t) => {
  const workspace = tempDir(t, 'update-gate-');
  const paths = updateActivityPaths(path.join(workspace, 'storage'));
  const active = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(active.allowed, true);
  const deferred = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(deferred.ok, false);
  assert.equal(deferred.reason, 'host-operation-in-progress');
  assert.equal(deferred.active.length, 1);
  endHostHardwareOperation(paths, active.token);
  assert.equal(existsSync(paths.activeFile), false, 'settling the last operation clears the active ledger');
  const acquired = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(acquired.ok, true);
  const gateBlocked = beginHostHardwareOperation(paths, 'serial.write');
  assert.equal(gateBlocked.allowed, false);
  assert.equal(gateBlocked.reason, 'update-in-progress');
  const released = releaseUpdateActivityLease(paths, { ownerId: acquired.ownerId });
  assert.equal(released.released, true);
  writeFileSync(paths.leaseFile, '{not-json', 'utf8');
  const corruptAcquire = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(corruptAcquire.ok, false);
  assert.equal(corruptAcquire.reason, 'update-lease-invalid');
  const corruptGate = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(corruptGate.allowed, false);
  assert.equal(corruptGate.reason, 'update-lease-invalid');
});

test('update rehearsal (Windows nightly): release record mirror failure still detects up-to-date after restart and repairs when writable', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  const version = '0.6.0-nightly.20261229';
  // 与 #63 nightly 发布包一致：payload/VERSION 保持基础版本 0.6.0，精确 nightly 版本只落在安装树 update-release.json 与镜像记录。
  const env = setupWindowsRehearsal(t, { keys, version, packageVersion: '0.6.0', channel: 'nightly' });
  const base = await startFeedServer(t, feedRoutes(env.fixture, '/feed', 'nightly'));
  write(env.storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'nightly',
  }));
  const envVars = {
    ...process.env,
    SKYLIGHT_HOME: env.storageRoot,
    SKYLIGHT_UPDATE_CONFIG: env.configPath,
    SKYLIGHT_UPDATE_TEST_MODE: '1',
  };
  const config = loadUpdateConfig({ env: envVars });
  const staged = await checkForUpdate({ config, installDir: env.target, channel: 'nightly' });
  assert.equal(staged.status, 'ready', JSON.stringify(staged));
  const mirrorPath = path.join(env.storageRoot, 'update', 'installed-release.json');
  mkdirSync(mirrorPath, { recursive: true });
  const applied = await applyStagedUpdate({ config, installDir: env.target, idle: true, channel: 'nightly' });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.mirrorPersisted, false, JSON.stringify(applied));
  assert.equal(applied.warning, 'release-record-mirror-failed');
  const installedVersionText = readFileSync(path.join(env.target, 'VERSION'), 'utf8');
  assert.equal(installedVersionText.includes('version=0.6.0'), true);
  assert.equal(installedVersionText.includes('0.6.0-nightly.20261229'), false, 'payload VERSION keeps base version 0.6.0');
  const treeRelease = JSON.parse(readFileSync(path.join(env.target, 'update-release.json'), 'utf8'));
  assert.equal(treeRelease.version, version);
  assert.equal(treeRelease.channel, 'nightly');
  assert.equal(treeRelease.sourceSha, SOURCE_SHA_V2);
  assert.equal(treeRelease.installId, readInstallManifest(env.target).installId);
  const runnerEnv = {
    SKYLIGHT_HOME: env.storageRoot,
    SKYLIGHT_UPDATE_CONFIG: env.configPath,
    SKYLIGHT_UPDATE_TEST_MODE: '1',
  };
  const check1 = await runRunnerAsync(['--mode', 'check', '--install-dir', env.target, '--channel', 'nightly'], runnerEnv);
  assert.equal(check1.status, 0, `${check1.stdout}\n${check1.stderr}`);
  assert.equal(check1.json.status, 'up-to-date', JSON.stringify(check1.json));
  assert.equal(check1.json.currentVersion, version, JSON.stringify(check1.json));
  rmdirSync(mirrorPath);
  const check2 = await runRunnerAsync(['--mode', 'check', '--install-dir', env.target, '--channel', 'nightly'], runnerEnv);
  assert.equal(check2.status, 0, `${check2.stdout}\n${check2.stderr}`);
  assert.equal(check2.json.status, 'up-to-date', JSON.stringify(check2.json));
  const repaired = JSON.parse(readFileSync(mirrorPath, 'utf8'));
  assert.equal(repaired.version, version);
  assert.equal(repaired.channel, 'nightly');
  assert.equal(repaired.sourceSha, SOURCE_SHA_V2);
});

test('update contract (#63 alignment): release directory layout serves stable/nightly manifests with raw 64-byte sig and clean defaults stay disabled', async (t) => {
  const keys = testKeys();
  const root = tempDir(t, 'update-pr63-layout-');
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');

  // 干净安装默认不带假公钥或测试源，必须显式保持不可用。
  const cleanStorage = path.join(root, 'clean-storage');
  const cleanConfig = loadUpdateConfig({ env: { SKYLIGHT_HOME: cleanStorage } });
  assert.equal(cleanConfig.feedUrl, '');
  assert.equal(cleanConfig.publicKey, '');
  assert.equal(cleanConfig.channel, 'stable');
  assert.equal(cleanConfig.testMode, false);
  const cleanCheck = await checkForUpdate({ config: cleanConfig, installDir });
  assert.equal(cleanCheck.ok, true);
  assert.equal(cleanCheck.status, 'unavailable');
  assert.equal(cleanCheck.reason, 'trusted-public-key-missing');

  // 按 PR #63 白名单目录布局落盘：skylight-<version>-windows-x64.zip + release-manifest.json + release-manifest.json.sig + SHA256SUMS.txt。
  const feedRoot = path.join(root, 'feed-dir');
  const writeChannelDir = (channel, version, packageVersion) => {
    const pkg = createPackage(root, `pkg-${channel}`, { version: packageVersion, sourceHead: SOURCE_SHA_V2 });
    const fixture = createReleaseFixture({ keys, packageDir: pkg, version, sourceSha: SOURCE_SHA_V2, channel });
    const dir = path.join(feedRoot, channel);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, fixture.assetName), fixture.assetBytes);
    writeFileSync(path.join(dir, 'release-manifest.json'), fixture.manifestBytes);
    writeFileSync(path.join(dir, 'release-manifest.json.sig'), fixture.signatureBytes);
    const sums = [
      `${sha256Hex(fixture.assetBytes)}  ${fixture.assetName}`,
      `${sha256Hex(fixture.manifestBytes)}  release-manifest.json`,
      `${sha256Hex(fixture.signatureBytes)}  release-manifest.json.sig`,
      '',
    ].join('\n');
    writeFileSync(path.join(dir, 'SHA256SUMS.txt'), sums, 'utf8');
    return fixture;
  };
  const stableFixture = writeChannelDir('stable', '0.6.0', '0.6.0');
  const nightlyFixture = writeChannelDir('nightly', '0.6.0-nightly.20261229', '0.6.0');
  assert.equal(stableFixture.signatureBytes.length, 64);
  assert.equal(nightlyFixture.signatureBytes.length, 64);

  // 直接从真实磁盘目录提供静态路由，验证客户端与 #63 产物目录契约一致。
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname.replace(/^\/+/, '');
    const full = path.resolve(feedRoot, pathname);
    if (!full.startsWith(`${path.resolve(feedRoot)}${path.sep}`) || !existsSync(full)) {
      res.writeHead(404, { connection: 'close' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': full.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      connection: 'close',
    });
    res.end(readFileSync(full));
  });
  const base = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => {
        server.closeAllConnections?.();
        server.close(done);
      }));
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });

  const stableCheck = await checkForUpdate({
    config: directConfig(path.join(root, 's-stable'), { feedUrl: base, publicKey: publicKeyPem(keys), channel: 'stable' }),
    installDir,
  });
  assert.equal(stableCheck.ok, true, JSON.stringify(stableCheck));
  assert.equal(stableCheck.status, 'ready');
  assert.equal(stableCheck.version, '0.6.0');
  assert.equal(stableCheck.asset.name, 'skylight-0.6.0-windows-x64.zip');

  const nightlyCheck = await checkForUpdate({
    config: directConfig(path.join(root, 's-nightly'), { feedUrl: base, publicKey: publicKeyPem(keys), channel: 'nightly' }),
    installDir,
  });
  assert.equal(nightlyCheck.ok, true, JSON.stringify(nightlyCheck));
  assert.equal(nightlyCheck.status, 'ready');
  assert.equal(nightlyCheck.version, '0.6.0-nightly.20261229');
  assert.equal(nightlyCheck.asset.name, 'skylight-0.6.0-nightly.20261229-windows-x64.zip');
});

function createB7StylePackage(root, name, { version, sourceHead, exeBytes = null }) {
  const pkg = path.join(root, name);
  mkdirSync(path.join(pkg, 'payload'), { recursive: true });
  for (const script of ['install.ps1', 'rollback.ps1', 'uninstall.ps1']) {
    copyFileSync(path.join(SCRIPT_DIR, script), path.join(pkg, script));
  }
  const bytes = exeBytes ?? Buffer.from(`MZ-SKYLIGHT-${version}`);
  writeFileSync(path.join(pkg, 'payload', EXE_NAME), bytes);
  // 与 b7-build-release.ps1 的真实输出一致：PowerShell 布尔值插值为 "False"，不是小写 false。
  const versionText = [
    'product=Skylight',
    `version=${version}`,
    `sourceHead=${sourceHead}`,
    'sourceDirty=False',
    'builtAt=2026-12-30T00:00:00.000Z',
    '',
  ].join('\n');
  writeFileSync(path.join(pkg, 'payload', 'VERSION'), versionText);
  writeFileSync(path.join(pkg, 'package-manifest.json'), JSON.stringify({
    product: 'Skylight',
    version,
    sourceHead,
    sourceDirty: false,
    files: [
      { path: 'payload/VERSION', bytes: Buffer.byteLength(versionText), sha256: sha256Hex(Buffer.from(versionText)) },
      { path: `payload/${EXE_NAME}`, bytes: bytes.length, sha256: sha256Hex(bytes) },
    ],
    fileCount: 2,
    totalBytes: Buffer.byteLength(versionText) + bytes.length,
  }, null, 2));
  return pkg;
}

function stageSignedReleaseFixture(t, keys, {
  workspace,
  channel,
  version,
  packageVersion = '0.6.0',
  sourceHead = SOURCE_SHA_V2,
  exeBytes = null,
  releasePrefix,
  notesCommit,
}) {
  const releaseRoot = path.join(workspace, `${releasePrefix}-${channel}`);
  mkdirSync(releaseRoot, { recursive: true });
  const pkgRoot = createB7StylePackage(releaseRoot, `pkg-${channel}-${version}`, {
    version: packageVersion,
    sourceHead,
    exeBytes,
  });
  const packageResult = {
    ok: true,
    branch: 'main',
    workflow: 'main-push-ci.yml',
    headSha: sourceHead,
    runId: '52228414005',
    attempt: 1,
    runAttempt: 1,
    expiresAt: '2099-01-01T00:00:00Z',
    validatedSourceHead: sourceHead,
    sourceDirty: false,
    packageRoot: pkgRoot,
    validation: { status: 0, output: 'release package ok' },
  };
  const nightlyMatch = /^(.+)-nightly\.(\d{8})$/.exec(version);
  const tag = channel === 'nightly'
    ? `nightly-${nightlyMatch[2]}-${sourceHead}`
    : `v${version}`;
  const releaseName = channel === 'nightly' ? `Skylight Nightly ${version}` : `Skylight ${version}`;
  const prerelease = channel === 'nightly';
  const bundleDir = path.join(releaseRoot, 'bundle');
  const metadata = stageReleaseBundle({
    packageResult,
    outDir: bundleDir,
    version,
    sourceSha: sourceHead,
    channel,
    tag,
    releaseName,
    prerelease,
    notes: buildReleaseNotes({
      channel,
      version,
      sourceSha: sourceHead,
      commits: [notesCommit],
      previousSha: null,
    }),
    packageVersion,
    verifiedAt: new Date().toISOString(),
  });
  return {
    pkgRoot,
    bundleDir,
    assetsDir: path.join(releaseRoot, 'assets'),
    metadata,
    signingKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKey: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
}

function buildSignedRelease(t, keys, options) {
  const { pkgRoot, bundleDir, assetsDir, metadata, signingKey, publicKey } = stageSignedReleaseFixture(t, keys, {
    ...options,
    releasePrefix: 'release',
    notesCommit: 'test: signed release e2e',
  });
  const artifacts = createSignedReleaseArtifacts({
    metadata,
    bundleDir,
    outDir: assetsDir,
    signingKey,
    publicKey,
  });
  return { pkgRoot, bundleDir, assetsDir, metadata, artifacts };
}

function releaseFeedRoutes(assetsDir, basePath = '/feed', channel = 'stable') {
  const routes = {};
  for (const name of readdirSync(assetsDir)) {
    routes[`${basePath}/${channel}/${name}`] = readFileSync(path.join(assetsDir, name));
  }
  return routes;
}

function buildRehearsalSignedRelease(t, keys, options) {
  const { pkgRoot, bundleDir, assetsDir, metadata, signingKey, publicKey } = stageSignedReleaseFixture(t, keys, {
    ...options,
    releasePrefix: 'rehearsal-release',
    notesCommit: 'test: sign-without-publish rehearsal',
  });
  const result = signReleaseWithoutPublish({
    metadata,
    bundleDir,
    outDir: assetsDir,
    signingKey,
    publicKey,
    rehearsal: true,
  });
  return { pkgRoot, bundleDir, assetsDir, metadata, result };
}

test('update e2e acceptance: release-automation signed stable/nightly artifacts are discovered and staged (real b7 VERSION casing)', async (t) => {
  const keys = testKeys();
  const root = tempDir(t, 'update-e2e-feed-');
  const stable = buildSignedRelease(t, keys, {
    workspace: root,
    channel: 'stable',
    version: '0.6.0',
    packageVersion: '0.6.0',
  });
  const nightly = buildSignedRelease(t, keys, {
    workspace: root,
    channel: 'nightly',
    version: '0.6.0-nightly.20261230',
    packageVersion: '0.6.0',
  });

  // 发布端产物白名单、原始 64 字节分离签名与真实 PowerShell VERSION 大小写。
  assert.deepEqual(readdirSync(stable.assetsDir).sort(), [...releaseAllowedPublicAssets('0.6.0')].sort());
  assert.equal(
    readFileSync(path.join(stable.assetsDir, RELEASE_MANIFEST_SIGNATURE_NAME)).length,
    64,
  );
  assert.equal(readFileSync(path.join(stable.assetsDir, RELEASE_CHECKSUMS_NAME), 'utf8').trim().split('\n').length, 3);
  assert.match(readFileSync(path.join(stable.pkgRoot, 'payload', 'VERSION'), 'utf8'), /^sourceDirty=False$/m);

  const base = await startFeedServer(t, {
    ...releaseFeedRoutes(stable.assetsDir, '/feed', 'stable'),
    ...releaseFeedRoutes(nightly.assetsDir, '/feed', 'nightly'),
  });
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');

  const stableCheck = await checkForUpdate({
    config: directConfig(path.join(root, 'storage-stable'), {
      feedUrl: `${base}/feed`,
      publicKey: publicKeyPem(keys),
      channel: 'stable',
    }),
    installDir,
  });
  assert.equal(stableCheck.ok, true, JSON.stringify(stableCheck));
  assert.equal(stableCheck.status, 'ready', JSON.stringify(stableCheck));
  assert.equal(stableCheck.version, '0.6.0');
  assert.equal(stableCheck.channel, 'stable');
  assert.equal(stableCheck.asset.name, releasePackageAssetName('0.6.0'));
  assert.equal(stableCheck.asset.sha256, stable.metadata.packageAsset.sha256);
  const stableStaged = JSON.parse(readFileSync(path.join(root, 'storage-stable', 'update', 'staged.json'), 'utf8'));
  assert.equal(stableStaged.version, '0.6.0');
  assert.equal(stableStaged.channel, 'stable');

  const nightlyCheck = await checkForUpdate({
    config: directConfig(path.join(root, 'storage-nightly'), {
      feedUrl: `${base}/feed`,
      publicKey: publicKeyPem(keys),
      channel: 'nightly',
    }),
    installDir,
  });
  assert.equal(nightlyCheck.ok, true, JSON.stringify(nightlyCheck));
  assert.equal(nightlyCheck.status, 'ready', JSON.stringify(nightlyCheck));
  assert.equal(nightlyCheck.version, '0.6.0-nightly.20261230');
  assert.equal(nightlyCheck.channel, 'nightly');
  assert.equal(nightlyCheck.asset.name, releasePackageAssetName('0.6.0-nightly.20261230'));
  assert.equal(nightlyCheck.asset.sha256, nightly.metadata.packageAsset.sha256);
  const nightlyStaged = JSON.parse(readFileSync(path.join(root, 'storage-nightly', 'update', 'staged.json'), 'utf8'));
  assert.equal(nightlyStaged.version, '0.6.0-nightly.20261230');
  assert.equal(nightlyStaged.channel, 'nightly');

  // 默认稳定通道拒绝同源 nightly 清单（显式 opt-in 才切换），避免误收夜间包。
  const stableSeesNightlyOnly = await checkForUpdate({
    config: directConfig(path.join(root, 'storage-mismatch'), {
      feedUrl: `${base}/feed`,
      publicKey: publicKeyPem(keys),
      channel: 'stable',
    }),
    installDir,
    fetchImpl: async (url, init) => {
      const rewritten = String(url).replace('/feed/stable/', '/feed/nightly/');
      return fetch(rewritten, init);
    },
  });
  assert.equal(stableSeesNightlyOnly.status, 'rejected');
  assert.equal(stableSeesNightlyOnly.reason, 'channel-mismatch');
});

test('update e2e acceptance (Windows): release-automation signed stable/nightly artifacts apply in isolation and preserve user data', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  for (const spec of [
    { channel: 'stable', version: '0.6.0', packageVersion: '0.6.0' },
    { channel: 'nightly', version: '0.6.0-nightly.20261230', packageVersion: '0.6.0' },
  ]) {
    const workspace = path.join(tempDir(t, `update-e2e-apply-${spec.channel}-`), 'root');
    mkdirSync(workspace, { recursive: true });
    const release = buildSignedRelease(t, keys, {
      workspace,
      channel: spec.channel,
      version: spec.version,
      packageVersion: spec.packageVersion,
      sourceHead: SOURCE_SHA_V2,
      exeBytes: Buffer.from(`MZ-B7-${spec.channel}-${spec.version}`),
    });
    const storageRoot = path.join(workspace, 'storage');
    const target = path.join(workspace, 'install', 'app');
    const oldPkg = createPackage(workspace, 'pkg-v1', {
      version: '0.5.0',
      sourceHead: SHA,
      exeBytes: Buffer.from('MZ-SKYLIGHT-V1-OLD'),
      extra: { 'old-only.txt': 'old-version-file' },
    });
    installFixturePackage(oldPkg, target);
    write(storageRoot, 'ssh/profiles.json', JSON.stringify({ version: 1, profiles: [{ id: `keep-${spec.channel}` }] }));
    write(storageRoot, 'logs/serial-archive.ndjson', '{"round":"keep-history"}\n');
    write(storageRoot, 'shell.layout', '{"sidebar_open":true}\n');

    const base = await startFeedServer(t, releaseFeedRoutes(release.assetsDir, '/feed', spec.channel));
    const configPath = path.join(storageRoot, 'update', 'config.json');
    write(storageRoot, 'update/config.json', JSON.stringify({
      feedUrl: `${base}/feed`,
      publicKey: publicKeyPem(keys),
      channel: spec.channel,
    }));
    const runnerEnv = {
      SKYLIGHT_HOME: storageRoot,
      SKYLIGHT_UPDATE_CONFIG: configPath,
      SKYLIGHT_UPDATE_TEST_MODE: '1',
    };

    const check = await runRunnerAsync(
      ['--mode', 'check', '--install-dir', target, '--channel', spec.channel],
      runnerEnv,
    );
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
    assert.equal(check.json.ok, true, JSON.stringify(check.json));
    assert.equal(check.json.status, 'ready', JSON.stringify(check.json));
    assert.equal(check.json.version, spec.version);

    const apply = await runRunnerAsync(
      ['--mode', 'apply', '--install-dir', target, '--idle', '--channel', spec.channel],
      runnerEnv,
    );
    assert.equal(apply.status, 0, `${apply.stdout}\n${apply.stderr}`);
    assert.equal(apply.json.ok, true, JSON.stringify(apply.json));
    assert.equal(apply.json.status, 'applied', JSON.stringify(apply.json));
    assert.equal(apply.json.version, spec.version);
    assert.equal(apply.json.channel, spec.channel);
    assert.equal(apply.json.previousVersion, '0.5.0');

    assert.equal(
      readFileSync(path.join(target, 'VERSION'), 'utf8').includes(`version=${spec.packageVersion}`),
      true,
    );
    assert.equal(
      readFileSync(path.join(target, EXE_NAME), 'utf8'),
      `MZ-B7-${spec.channel}-${spec.version}`,
    );
    assert.equal(existsSync(path.join(target, 'old-only.txt')), false);
    const treeRelease = JSON.parse(readFileSync(path.join(target, 'update-release.json'), 'utf8'));
    assert.equal(treeRelease.version, spec.version);
    assert.equal(treeRelease.channel, spec.channel);
    assert.equal(treeRelease.sourceSha, SOURCE_SHA_V2);

    assert.equal(
      readFileSync(path.join(storageRoot, 'ssh', 'profiles.json'), 'utf8'),
      JSON.stringify({ version: 1, profiles: [{ id: `keep-${spec.channel}` }] }),
    );
    assert.equal(readFileSync(path.join(storageRoot, 'logs', 'serial-archive.ndjson'), 'utf8'), '{"round":"keep-history"}\n');
    assert.equal(readFileSync(path.join(storageRoot, 'shell.layout'), 'utf8'), '{"sidebar_open":true}\n');
    assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false);
  }
});

test('update e2e acceptance (sign-without-publish): 受控本机源拒绝错误公钥/篡改/通道错配且不暂存', async (t) => {
  const keys = testKeys();
  const wrongKeys = testKeys();
  const root = tempDir(t, 'update-rehearsal-feed-');
  const stable = buildRehearsalSignedRelease(t, keys, {
    workspace: root,
    channel: 'stable',
    version: '0.6.0',
    packageVersion: '0.6.0',
  });
  const nightly = buildRehearsalSignedRelease(t, keys, {
    workspace: root,
    channel: 'nightly',
    version: '0.6.0-nightly.20261230',
    packageVersion: '0.6.0',
  });
  for (const [entry, version] of [[stable, '0.6.0'], [nightly, '0.6.0-nightly.20261230']]) {
    assert.equal(entry.result.mode, 'sign-without-publish');
    assert.equal(entry.result.published, false);
    assert.equal(entry.result.rehearsal, true);
    assert.equal(entry.result.version, version);
    assert.deepEqual(readdirSync(entry.assetsDir).sort(), [...releaseAllowedPublicAssets(version)].sort());
  }

  const stableManifest = readFileSync(path.join(stable.assetsDir, RELEASE_MANIFEST_NAME));
  const stableManifestSig = readFileSync(path.join(stable.assetsDir, RELEASE_MANIFEST_SIGNATURE_NAME));
  const stableZipName = releasePackageAssetName('0.6.0');
  const stableZip = readFileSync(path.join(stable.assetsDir, stableZipName));
  const nightlyRoutes = releaseFeedRoutes(nightly.assetsDir, '/nightly-only', 'nightly');
  const nightlyAsStableRoutes = {};
  for (const [route, body] of Object.entries(nightlyRoutes)) {
    nightlyAsStableRoutes[route.replace('/nightly-only/nightly/', '/nightly-only/stable/')] = body;
  }
  const base = await startFeedServer(t, {
    ...releaseFeedRoutes(stable.assetsDir, '/feed', 'stable'),
    ...releaseFeedRoutes(nightly.assetsDir, '/feed', 'nightly'),
    '/tamper-manifest/stable/release-manifest.json': Buffer.concat([stableManifest, Buffer.from(' ')]),
    '/tamper-manifest/stable/release-manifest.json.sig': stableManifestSig,
    [`/tamper-manifest/stable/${stableZipName}`]: stableZip,
    '/tamper-asset/stable/release-manifest.json': stableManifest,
    '/tamper-asset/stable/release-manifest.json.sig': stableManifestSig,
    [`/tamper-asset/stable/${stableZipName}`]: Buffer.concat([stableZip, Buffer.from('tamper')]),
    ...nightlyAsStableRoutes,
  });
  const installDir = path.join(root, 'install');
  writeInstalledVersion(installDir, '0.5.0');

  const stableCheck = await checkForUpdate({
    config: directConfig(path.join(root, 'storage-stable'), {
      feedUrl: `${base}/feed`,
      publicKey: publicKeyPem(keys),
      channel: 'stable',
    }),
    installDir,
  });
  assert.equal(stableCheck.ok, true, JSON.stringify(stableCheck));
  assert.equal(stableCheck.status, 'ready', JSON.stringify(stableCheck));
  assert.equal(stableCheck.version, '0.6.0');
  const stableStaged = JSON.parse(readFileSync(path.join(root, 'storage-stable', 'update', 'staged.json'), 'utf8'));
  assert.equal(stableStaged.channel, 'stable');
  assert.equal(typeof stableStaged.keyFingerprint, 'string');

  const nightlyCheck = await checkForUpdate({
    config: directConfig(path.join(root, 'storage-nightly'), {
      feedUrl: `${base}/feed`,
      publicKey: publicKeyPem(keys),
      channel: 'nightly',
    }),
    installDir,
  });
  assert.equal(nightlyCheck.ok, true, JSON.stringify(nightlyCheck));
  assert.equal(nightlyCheck.status, 'ready', JSON.stringify(nightlyCheck));
  assert.equal(nightlyCheck.version, '0.6.0-nightly.20261230');
  assert.equal(nightlyCheck.channel, 'nightly');

  const rejectionCases = [
    {
      label: 'wrong-public-key',
      storage: 'storage-wrong-key',
      feedUrl: `${base}/feed`,
      publicKey: publicKeyPem(wrongKeys),
      channel: 'stable',
      reason: 'manifest-signature-invalid',
    },
    {
      label: 'tampered-manifest',
      storage: 'storage-tamper-manifest',
      feedUrl: `${base}/tamper-manifest`,
      publicKey: publicKeyPem(keys),
      channel: 'stable',
      reason: 'manifest-signature-invalid',
    },
    {
      label: 'tampered-asset',
      storage: 'storage-tamper-asset',
      feedUrl: `${base}/tamper-asset`,
      publicKey: publicKeyPem(keys),
      channel: 'stable',
      reason: 'asset-sha256-mismatch',
    },
    {
      label: 'stable-sees-nightly-only',
      storage: 'storage-nightly-only',
      feedUrl: `${base}/nightly-only`,
      publicKey: publicKeyPem(keys),
      channel: 'stable',
      reason: 'channel-mismatch',
    },
  ];
  for (const item of rejectionCases) {
    const storageRoot = path.join(root, item.storage);
    const result = await checkForUpdate({
      config: directConfig(storageRoot, {
        feedUrl: item.feedUrl,
        publicKey: item.publicKey,
        channel: item.channel,
      }),
      installDir,
    });
    assert.equal(result.ok, false, `${item.label}: ${JSON.stringify(result)}`);
    assert.equal(result.status, 'rejected', item.label);
    assert.equal(result.reason, item.reason, item.label);
    assert.equal(result.executed, false, item.label);
    assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false, item.label);
    const updateRoot = path.join(storageRoot, 'update');
    if (existsSync(updateRoot)) {
      assert.deepEqual(
        readdirSync(updateRoot).filter((name) => name.startsWith('stage-')),
        [],
        `${item.label}: 拒绝时不得残留 stage 目录`,
      );
    }
  }
});

test('update e2e acceptance (sign-without-publish Windows): 空闲门延后、装后失败回滚并保留用户数据', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  const workspace = path.join(tempDir(t, 'update-rehearsal-win-'), 'root');
  mkdirSync(workspace, { recursive: true });
  const release = buildRehearsalSignedRelease(t, keys, {
    workspace,
    channel: 'stable',
    version: '0.6.0',
    packageVersion: '0.6.0',
    sourceHead: SOURCE_SHA_V2,
    exeBytes: Buffer.from('MZ-REHEARSAL-0.6.0'),
  });
  const storageRoot = path.join(workspace, 'storage');
  const target = path.join(workspace, 'install', 'app');
  const oldPkg = createPackage(workspace, 'pkg-v1', {
    version: '0.5.0',
    sourceHead: SHA,
    exeBytes: Buffer.from('MZ-SKYLIGHT-V1-OLD'),
    extra: { 'old-only.txt': 'old-version-file' },
  });
  installFixturePackage(oldPkg, target);
  write(storageRoot, 'ssh/profiles.json', JSON.stringify({ version: 1, profiles: [{ id: 'keep-rehearsal' }] }));
  write(storageRoot, 'logs/serial-archive.ndjson', '{"round":"keep-history"}\n');
  write(storageRoot, 'shell.layout', '{"sidebar_open":true}\n');

  const base = await startFeedServer(t, releaseFeedRoutes(release.assetsDir, '/feed', 'stable'));
  const config = directConfig(storageRoot, {
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  });
  const check = await checkForUpdate({ config, installDir: target });
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.equal(check.status, 'ready', JSON.stringify(check));
  assert.equal(check.version, '0.6.0');

  const deferred = await applyStagedUpdate({ config, installDir: target, idle: false });
  assert.equal(deferred.ok, true, JSON.stringify(deferred));
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.reason, 'deferred-activity-busy');
  assert.equal(deferred.executed, false);
  assert.equal(readFileSync(path.join(target, 'VERSION'), 'utf8').includes('version=0.5.0'), true);
  assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), true);

  const rolledBack = await applyStagedUpdate({
    config,
    installDir: target,
    idle: true,
    hooks: {
      afterInstall() {
        throw new Error('injected post-install rehearsal failure');
      },
    },
  });
  assert.equal(rolledBack.ok, false, JSON.stringify(rolledBack));
  assert.equal(rolledBack.status, 'rolled-back', JSON.stringify(rolledBack));
  assert.equal(rolledBack.rollbackInvoked, true);
  assert.equal(rolledBack.restored, true);
  assert.equal(rolledBack.restoredVersion, '0.5.0');
  assert.equal(readFileSync(path.join(target, 'VERSION'), 'utf8').includes('version=0.5.0'), true);
  assert.equal(readFileSync(path.join(target, EXE_NAME), 'utf8'), 'MZ-SKYLIGHT-V1-OLD');
  assert.equal(readFileSync(path.join(target, 'old-only.txt'), 'utf8'), 'old-version-file');
  assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false);
  assert.equal(existsSync(path.join(storageRoot, 'update', 'update-transaction.json')), false);

  const recheck = await checkForUpdate({ config, installDir: target });
  assert.equal(recheck.ok, true, JSON.stringify(recheck));
  assert.equal(recheck.status, 'ready', JSON.stringify(recheck));
  const applied = await applyStagedUpdate({ config, installDir: target, idle: true });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.version, '0.6.0');
  assert.equal(applied.previousVersion, '0.5.0');
  assert.equal(readFileSync(path.join(target, 'VERSION'), 'utf8').includes('version=0.6.0'), true);
  assert.equal(readFileSync(path.join(target, EXE_NAME), 'utf8'), 'MZ-REHEARSAL-0.6.0');
  assert.equal(readFileSync(path.join(storageRoot, 'ssh', 'profiles.json'), 'utf8'), JSON.stringify({ version: 1, profiles: [{ id: 'keep-rehearsal' }] }));
  assert.equal(readFileSync(path.join(storageRoot, 'logs', 'serial-archive.ndjson'), 'utf8'), '{"round":"keep-history"}\n');
  assert.equal(readFileSync(path.join(storageRoot, 'shell.layout'), 'utf8'), '{"sidebar_open":true}\n');
  assert.equal(existsSync(path.join(storageRoot, 'update', 'staged.json')), false);
});

async function spawnLeaseHolder(t, storageRoot, record = {}) {
  const leaseModuleUrl = pathToFileURL(path.join(ROOT, 'host', 'update-activity-lease.js')).href;
  const script = [
    `import { acquireUpdateActivityLease, updateActivityPaths } from ${JSON.stringify(leaseModuleUrl)};`,
    'const paths = updateActivityPaths(process.argv[1]);',
    'const extra = JSON.parse(process.argv[2] ?? "{}");',
    'const res = acquireUpdateActivityLease(paths, { state: "applying", source: "child-holder", ...extra });',
    'process.stdout.write(`${JSON.stringify({ ok: res.ok, ownerId: res.ownerId ?? null, pid: process.pid })}\\n`);',
    'process.stdin.resume();',
    'process.stdin.on("end", () => process.exit(0));',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, storageRoot, JSON.stringify(record)], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  t.after(async () => {
    if (!exited) {
      try { child.kill(); } catch { /* ignore */ }
      await exitPromise;
    }
  });
  const ready = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const nl = stdout.indexOf('\n');
      if (nl >= 0) {
        try {
          resolve(JSON.parse(stdout.slice(0, nl).trim()));
        } catch (error) {
          reject(new Error(`invalid child output: ${stdout} / ${stderr}: ${error.message}`));
        }
      }
    });
    child.once('exit', (code) => {
      if (!stdout.includes('\n')) reject(new Error(`child exited early (${code}): ${stderr}`));
    });
  });
  return {
    pid: child.pid,
    ready,
    stop: async () => {
      if (!exited) {
        child.stdin.end();
        await exitPromise;
      }
    },
  };
}

test('update activity lease ownership: live owner cannot be taken over, dead owner can, and stale owner cannot mutate or release new lease', async (t) => {
  const workspace = tempDir(t, 'update-lease-owner-');
  const storageRoot = path.join(workspace, 'storage');
  const paths = updateActivityPaths(storageRoot);

  // 1) Cross-process live owner must not be taken over.
  const holder = await spawnLeaseHolder(t, storageRoot);
  assert.equal(holder.ready.ok, true, JSON.stringify(holder.ready));
  assert.equal(typeof holder.ready.ownerId, 'string', 'lease acquisition must issue a non-empty ownerId');
  assert.ok(holder.ready.ownerId.length > 0);

  const liveTakeover = takeoverUpdateActivityLease(paths, { state: 'recovering', source: 'challenger' });
  assert.equal(liveTakeover.ok, false, 'alive lease owner must not be taken over');
  assert.equal(liveTakeover.reason, 'update-in-progress');
  const afterBlocked = readUpdateActivityLease(paths);
  assert.equal(afterBlocked.active, true);
  assert.equal(afterBlocked.record.pid, holder.pid);
  assert.equal(afterBlocked.record.ownerId, holder.ready.ownerId);
  assert.equal(afterBlocked.record.state, 'applying');

  // 2) Once the previous owner process exits, recovery takeover succeeds with a fresh ownerId.
  await holder.stop();
  const deadTakeover = takeoverUpdateActivityLease(paths, { state: 'recovering', source: 'recovery-b' });
  assert.equal(deadTakeover.ok, true, JSON.stringify(deadTakeover));
  assert.equal(typeof deadTakeover.ownerId, 'string');
  assert.notEqual(deadTakeover.ownerId, holder.ready.ownerId);
  const afterTakeover = readUpdateActivityLease(paths);
  assert.equal(afterTakeover.active, true);
  assert.equal(afterTakeover.record.pid, process.pid);
  assert.equal(afterTakeover.record.ownerId, deadTakeover.ownerId);
  assert.equal(afterTakeover.record.state, 'recovering');

  // 3) Stale owner (or missing ownerId) cannot mutate or release the newer lease.
  const staleMark = markUpdateActivityLease(paths, 'rolling-back', { stale: true }, { ownerId: holder.ready.ownerId });
  assert.equal(staleMark, false, 'stale owner must not mutate new lease');
  assert.equal(readUpdateActivityLease(paths).record.state, 'recovering');

  const staleRelease = releaseUpdateActivityLease(paths, { ownerId: holder.ready.ownerId });
  assert.equal(staleRelease?.released, false, 'stale owner must not release new lease');
  assert.equal(existsSync(paths.leaseFile), true, 'new lease file must survive stale release');
  assert.equal(readUpdateActivityLease(paths).record.ownerId, deadTakeover.ownerId);

  const unownedRelease = releaseUpdateActivityLease(paths);
  assert.equal(unownedRelease?.released, false, 'unowned release must fail closed');
  assert.equal(existsSync(paths.leaseFile), true, 'new lease file must survive unowned release');

  // Host hardware gate must stay blocked while the new lease is intact.
  const blockedOp = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(blockedOp.allowed, false);
  assert.equal(blockedOp.reason, 'update-in-progress');

  // Same-process live owner cannot be taken over unless explicitly handed off for recovery.
  const sameProcTakeover = takeoverUpdateActivityLease(paths, { state: 'recovering', source: 'same-proc-challenger' });
  assert.equal(sameProcTakeover.ok, false, 'same-process active owner must not be taken over');
  assert.equal(sameProcTakeover.reason, 'update-in-progress');

  // Handed-off lease keeps Host and normal acquire blocked, while allowing one recovery takeover.
  assert.equal(markUpdateActivityLease(paths, 'rolling-back', { handoff: true }, { ownerId: deadTakeover.ownerId }), true);
  assert.equal(readUpdateActivityLease(paths).record.state, 'rolling-back');
  assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false);
  assert.equal(acquireUpdateActivityLease(paths, { state: 'applying' }).ok, false);
  const handoffTakeover = takeoverUpdateActivityLease(paths, { state: 'recovering', source: 'handoff-recovery' });
  assert.equal(handoffTakeover.ok, true, JSON.stringify(handoffTakeover));
  assert.notEqual(handoffTakeover.ownerId, deadTakeover.ownerId);
  assert.equal(takeoverUpdateActivityLease(paths, { state: 'recovering', source: 'third-challenger' }).ok, false);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: deadTakeover.ownerId }).released, false);

  // Current owner can mutate and release its own lease.
  assert.equal(markUpdateActivityLease(paths, 'rolling-back', {}, { ownerId: handoffTakeover.ownerId }), true);
  assert.equal(readUpdateActivityLease(paths).record.state, 'rolling-back');
  const realRelease = releaseUpdateActivityLease(paths, { ownerId: handoffTakeover.ownerId });
  assert.equal(realRelease?.released, true);
  assert.equal(existsSync(paths.leaseFile), false);

  // Corrupt lease fails closed on takeover as well.
  writeFileSync(paths.leaseFile, '{broken-json', 'utf8');
  const corruptTakeover = takeoverUpdateActivityLease(paths, { state: 'recovering' });
  assert.equal(corruptTakeover.ok, false);
  assert.equal(corruptTakeover.reason, 'update-lease-invalid');
  rmSync(paths.leaseFile, { force: true });

  // API boundary 1: injected isProcessAlive probe must ONLY treat strict `false` as dead.
  const seeded = acquireUpdateActivityLease(paths, { state: 'applying', pid: 424242 });
  assert.equal(seeded.ok, true);
  for (const probeValue of [null, undefined, 0, '', true, {}]) {
    const res = takeoverUpdateActivityLease(paths, { state: 'recovering' }, { isProcessAlive: () => probeValue });
    assert.equal(res.ok, false, `probe returning ${String(probeValue)} must fail closed`);
    assert.equal(res.reason, 'update-in-progress');
  }
  const throwingProbe = takeoverUpdateActivityLease(
    paths,
    { state: 'recovering' },
    { isProcessAlive: () => { throw new Error('probe-boom'); } },
  );
  assert.equal(throwingProbe.ok, false);
  assert.equal(throwingProbe.reason, 'update-in-progress');
  const strictDead = takeoverUpdateActivityLease(paths, { state: 'recovering' }, { isProcessAlive: () => false });
  assert.equal(strictDead.ok, true, JSON.stringify(strictDead));
  assert.notEqual(strictDead.ownerId, seeded.ownerId);

  // API boundary 2: passing back old record (with old ownerId) on same-PID handoff must mint a brand-new ownerId.
  const beforeHandoff = readUpdateActivityLease(paths).record;
  assert.equal(markUpdateActivityLease(paths, 'rolling-back', { handoff: true }, { ownerId: beforeHandoff.ownerId }), true);
  const handoffReuseAttempt = takeoverUpdateActivityLease(paths, { ...beforeHandoff });
  assert.equal(handoffReuseAttempt.ok, true, JSON.stringify(handoffReuseAttempt));
  assert.notEqual(handoffReuseAttempt.ownerId, beforeHandoff.ownerId, 'takeover must never reuse caller-supplied ownerId');
  assert.equal(readUpdateActivityLease(paths).record.ownerId, handoffReuseAttempt.ownerId);
  assert.equal(
    releaseUpdateActivityLease(paths, { ownerId: beforeHandoff.ownerId }).released,
    false,
    'old ownerId must not release newly minted lease after handoff',
  );
  assert.equal(existsSync(paths.leaseFile), true);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: handoffReuseAttempt.ownerId }).released, true);

  // Acquire also ignores caller-supplied ownerId and always issues a fresh identity.
  const freshAcquire = acquireUpdateActivityLease(paths, { ...beforeHandoff, state: 'applying' });
  assert.equal(freshAcquire.ok, true);
  assert.notEqual(freshAcquire.ownerId, beforeHandoff.ownerId);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: freshAcquire.ownerId }).released, true);
});

test('update rehearsal (Windows): dual-coordinator concurrency protects alive apply and recovery leases from takeover and stale release', { skip: process.platform === 'win32' ? false : 'PowerShell install/rollback rehearsal is Windows-only' }, async (t) => {
  const keys = testKeys();
  const env = setupWindowsRehearsal(t, { keys });
  const base = await startFeedServer(t, feedRoutes(env.fixture));
  write(env.storageRoot, 'update/config.json', JSON.stringify({
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
  }));
  const envVars = {
    ...process.env,
    SKYLIGHT_HOME: env.storageRoot,
    SKYLIGHT_UPDATE_CONFIG: env.configPath,
    SKYLIGHT_UPDATE_TEST_MODE: '1',
  };
  const config = loadUpdateConfig({ env: envVars });
  const staged = await checkForUpdate({ config, installDir: env.target });
  assert.equal(staged.status, 'ready', JSON.stringify(staged));

  const updateRoot = path.join(env.storageRoot, 'update');
  const paths = updateActivityPaths(env.storageRoot);
  const txPath = path.join(updateRoot, 'update-transaction.json');

  // Coordinator A starts applying and pauses right after writing update-transaction.json at backup-ready.
  const applyPromise = runRunnerAsync(
    ['--mode', 'apply', '--install-dir', env.target, '--idle'],
    {
      ...envVars,
      SKYLIGHT_TEST_INSTALL_PAUSE_AT: 'backup-ready',
      SKYLIGHT_TEST_INSTALL_PAUSE_MS: '3000',
    },
  );
  t.after(async () => { await applyPromise.catch(() => {}); });
  await waitFor(() => existsSync(paths.leaseFile) && existsSync(txPath), 8000, 'active apply lease and transaction');
  const leaseDuringApply = readUpdateActivityLease(paths);
  assert.equal(leaseDuringApply.active, true);
  assert.equal(leaseDuringApply.record.state, 'applying');
  assert.equal(typeof leaseDuringApply.record.ownerId, 'string');

  // Coordinator B concurrently invokes recoverPendingUpdate, checkForUpdate, and applyStagedUpdate:
  // none of them may take over Coordinator A's live lease, roll back the in-flight install, or clear staging.
  const concurrentRecover = await recoverPendingUpdate({ updateRoot, installDir: env.target });
  assert.equal(concurrentRecover.ok, true, JSON.stringify(concurrentRecover));
  assert.equal(concurrentRecover.status, 'deferred', JSON.stringify(concurrentRecover));
  assert.equal(concurrentRecover.reason, 'update-in-progress', JSON.stringify(concurrentRecover));
  assert.equal(concurrentRecover.executed, false);

  const concurrentCheck = await checkForUpdate({ config, installDir: env.target });
  assert.equal(concurrentCheck.ok, true, JSON.stringify(concurrentCheck));
  assert.equal(concurrentCheck.status, 'deferred', JSON.stringify(concurrentCheck));
  assert.equal(concurrentCheck.reason, 'update-in-progress', JSON.stringify(concurrentCheck));

  const concurrentApply = await applyStagedUpdate({ config, installDir: env.target, idle: true });
  assert.equal(concurrentApply.ok, true, JSON.stringify(concurrentApply));
  assert.equal(concurrentApply.status, 'deferred', JSON.stringify(concurrentApply));
  assert.equal(concurrentApply.reason, 'update-in-progress', JSON.stringify(concurrentApply));

  const leaseStillA = readUpdateActivityLease(paths);
  assert.equal(leaseStillA.active, true, 'Coordinator A lease must still be active');
  assert.equal(leaseStillA.record.ownerId, leaseDuringApply.record.ownerId, 'Coordinator A ownerId must not be overwritten');
  assert.equal(leaseStillA.record.pid, leaseDuringApply.record.pid, 'Coordinator A pid must not be overwritten');
  assert.equal(existsSync(path.join(updateRoot, 'staged.json')), true, 'deferred check must preserve staged.json for active apply');

  // Coordinator A finishes upgrading cleanly and releases its own lease.
  const applied = await applyPromise;
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  assert.equal(applied.json.status, 'applied', JSON.stringify(applied.json));
  assert.equal(applied.json.version, '0.6.0');
  assert.equal(existsSync(paths.leaseFile), false, 'Coordinator A must release its own lease upon completion');
  assert.equal(existsSync(txPath), false);

  // Dead-owner recovery + concurrent second recovery coordinator + stale release protection.
  const env2 = setupWindowsRehearsal(t, { keys });
  const updateRoot2 = path.join(env2.storageRoot, 'update');
  const paths2 = updateActivityPaths(env2.storageRoot);
  const txPath2 = path.join(updateRoot2, 'update-transaction.json');
  const aborted = runPowerShellFile(
    path.join(env2.workspace, 'pkg-v2', 'install.ps1'),
    ['-Target', env2.target, '-Force', '-NoShortcuts', '-Transaction', txPath2, '-ReleaseVersion', '0.6.0', '-ReleaseChannel', 'stable', '-SourceSha', SOURCE_SHA_V2],
    { SKYLIGHT_TEST_INSTALL_ABORT_AT: 'mid-copy' },
  );
  assert.equal(aborted.status, 97, `${aborted.stdout}\n${aborted.stderr}`);

  // Create a lease owned by a real process that subsequently exits (simulating crashed old coordinator).
  const crashedHolder = await spawnLeaseHolder(t, env2.storageRoot, { target: env2.target });
  assert.equal(crashedHolder.ready.ok, true);
  await crashedHolder.stop();

  // Recovery 1 takes over the dead owner's lease, fails rollback, and hands off the lease while keeping Host blocked.
  let recovery1OwnerId = null;
  const failedRecovery = await recoverPendingUpdate({
    updateRoot: updateRoot2,
    installDir: env2.target,
    runPowerShell: () => {
      const lease = readUpdateActivityLease(paths2);
      assert.equal(lease.active, true);
      assert.equal(lease.record.state, 'rolling-back');
      assert.notEqual(lease.record.ownerId, crashedHolder.ready.ownerId);
      recovery1OwnerId = lease.record.ownerId;
      return { status: 1, stdout: '', stderr: 'simulated rollback failure' };
    },
  });
  assert.equal(failedRecovery.ok, false, JSON.stringify(failedRecovery));
  assert.equal(failedRecovery.status, 'rollback-failed', JSON.stringify(failedRecovery));
  assert.equal(existsSync(paths2.leaseFile), true, 'failed recovery must keep lease active to block Host');
  assert.equal(readUpdateActivityLease(paths2).record.handoff, true, 'failed recovery must mark lease for recovery handoff');
  assert.equal(beginHostHardwareOperation(paths2, 'serial.flash').allowed, false, 'Host must stay blocked after failed recovery');
  assert.equal(releaseUpdateActivityLease(paths2, { ownerId: crashedHolder.ready.ownerId }).released, false);

  // Recovery 2 (same process) takes over the handed-off lease, blocks concurrent takeover and stale releases, and succeeds.
  let rollbackCalls = 0;
  let innerConcurrent = null;
  let staleReleaseFromCrashed = null;
  let staleReleaseFromRecovery1 = null;
  let recovery2OwnerId = null;
  const recovered = await recoverPendingUpdate({
    updateRoot: updateRoot2,
    installDir: env2.target,
    runPowerShell: ({ script, args, timeoutMs }) => {
      rollbackCalls += 1;
      const currentLease = readUpdateActivityLease(paths2);
      assert.equal(currentLease.active, true);
      assert.equal(currentLease.record.state, 'rolling-back');
      assert.notEqual(currentLease.record.ownerId, crashedHolder.ready.ownerId);
      assert.notEqual(currentLease.record.ownerId, recovery1OwnerId);
      assert.notEqual(currentLease.record.handoff, true);
      recovery2OwnerId = currentLease.record.ownerId;

      // Stale releases with older ownerIds must NOT drop the active recovery lease.
      staleReleaseFromCrashed = releaseUpdateActivityLease(paths2, { ownerId: crashedHolder.ready.ownerId });
      staleReleaseFromRecovery1 = releaseUpdateActivityLease(paths2, { ownerId: recovery1OwnerId });
      assert.equal(existsSync(paths2.leaseFile), true, 'stale releases must not remove active recovery lease');

      // Concurrent takeover attempt by a third recovery coordinator while rollback is running must fail.
      innerConcurrent = takeoverUpdateActivityLease(paths2, { state: 'recovering', source: 'third-recovery' });
      assert.equal(innerConcurrent.ok, false);
      assert.equal(innerConcurrent.reason, 'update-in-progress');
      assert.equal(readUpdateActivityLease(paths2).record.ownerId, recovery2OwnerId);

      return runPowerShellFile(script, args, {}, timeoutMs);
    },
  });
  assert.equal(rollbackCalls, 1);
  assert.equal(staleReleaseFromCrashed?.released, false);
  assert.equal(staleReleaseFromRecovery1?.released, false);
  assert.equal(recovered.status, 'rolled-back', JSON.stringify(recovered));
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.restored, true);
  assert.deepEqual(snapshotTree(env2.target), env2.installedBefore, 'dead-owner recovery must restore old tree byte-for-byte');
  assert.equal(existsSync(txPath2), false);
  assert.equal(existsSync(paths2.leaseFile), false, 'recovery owner must release its own lease when done');
});

function withPatchedFs(patcher, fn) {
  const req = createRequire(import.meta.url);
  const cjsFs = req('node:fs');
  const originals = {};
  const restore = () => {
    for (const [key, value] of Object.entries(originals)) cjsFs[key] = value;
    syncBuiltinESMExports();
  };
  const wrap = (name, impl) => {
    if (!(name in originals)) originals[name] = cjsFs[name];
    cjsFs[name] = (...args) => impl(originals[name], ...args);
  };
  try {
    patcher(wrap);
    syncBuiltinESMExports();
    const out = fn({ restore });
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (error) {
    restore();
    throw error;
  }
}

function makeFixtureTransaction(workspace, storageRoot, target, { state = 'copying', oldInstallId = '1'.repeat(32), newInstallId = '2'.repeat(32) } = {}) {
  const sourcePkg = path.join(workspace, 'mock-pkg');
  mkdirSync(sourcePkg, { recursive: true });
  writeFileSync(path.join(sourcePkg, 'rollback.ps1'), '# mock rollback\n', 'utf8');
  const backupDir = path.join(workspace, 'mock-backup');
  mkdirSync(backupDir, { recursive: true });
  const txPath = path.join(storageRoot, 'update', 'update-transaction.json');
  mkdirSync(path.dirname(txPath), { recursive: true });
  const tx = {
    schemaVersion: 1,
    product: 'Skylight',
    target,
    oldVersion: '0.5.0',
    newVersion: '0.6.0',
    newChannel: 'stable',
    sourceSha: SOURCE_SHA_V2,
    oldInstallId,
    newInstallId,
    backup: backupDir,
    sourcePackage: sourcePkg,
    treeIdentity: 'mock-tree',
    backupContainerIdentity: 'mock-backup',
    state,
  };
  writeFileSync(txPath, `${JSON.stringify(tx, null, 2)}\n`, 'utf8');
  return { txPath, tx };
}

function writeManagedTarget(target, { installId = '1'.repeat(32), version = '0.5.0' } = {}) {
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, EXE_NAME), `MZ-${version}`, 'utf8');
  writeFileSync(path.join(target, 'VERSION'), `version=${version}\n`, 'utf8');
  writeFileSync(path.join(target, 'install-manifest.json'), JSON.stringify({
    schemaVersion: 2,
    product: 'Skylight',
    installId,
    version,
    backup: null,
  }, null, 2), 'utf8');
}
function writeInstalledReleaseTarget(target, {
  installId,
  version,
  channel = 'stable',
  sourceSha = SOURCE_SHA_V2,
  backup = null,
}) {
  writeManagedTarget(target, { installId, version });
  if (backup !== null) {
    mkdirSync(backup, { recursive: true });
    const manifestPath = path.join(target, 'install-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.backup = backup;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  }
  write(target, 'update-release.json', JSON.stringify({
    schemaVersion: 1,
    product: 'Skylight',
    version,
    channel,
    sourceSha,
    installId,
  }, null, 2));
}

async function setupStagedApplyFixture(t, prefix) {
  const keys = testKeys();
  const workspace = tempDir(t, prefix);
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const target = path.join(workspace, 'install', 'app');
  const oldId = '1'.repeat(32);
  const newId = '2'.repeat(32);
  writeManagedTarget(target, { installId: oldId, version: '0.5.0' });
  const pkg = createPackage(workspace, 'pkg-v2', {
    version: '0.6.0',
    sourceHead: SOURCE_SHA_V2,
    exeBytes: Buffer.from('MZ-SKYLIGHT-V2-NEW'),
  });
  const fixture = createReleaseFixture({
    keys,
    packageDir: pkg,
    version: '0.6.0',
    sourceSha: SOURCE_SHA_V2,
    channel: 'stable',
  });
  const base = await startFeedServer(t, feedRoutes(fixture));
  const config = directConfig(storageRoot, {
    feedUrl: `${base}/feed`,
    publicKey: publicKeyPem(keys),
    channel: 'stable',
    testMode: true,
  });
  const staged = await checkForUpdate({ config, installDir: target });
  assert.equal(staged.status, 'ready', JSON.stringify(staged));
  return {
    workspace,
    storageRoot,
    updateRoot,
    target,
    oldId,
    newId,
    config,
    paths: updateActivityPaths(storageRoot),
  };
}

function stagedInstallPowerShell(env) {
  return ({ script }) => {
    if (path.basename(script).toLowerCase() === 'install.ps1') {
      writeInstalledReleaseTarget(env.target, {
        installId: env.newId,
        version: '0.6.0',
        channel: 'stable',
        sourceSha: SOURCE_SHA_V2,
        backup: path.join(env.workspace, 'backup-v1'),
      });
    }
    return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };
}

function injectLeaseUnlinkEperm(paths, onInject = () => {}) {
  return (wrap) => {
    let injected = false;
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injected && sameFsPath(targetPath, paths.leaseFile)) {
        injected = true;
        onInject();
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
  };
}

test('update recovery fault injection: post-takeover non-ENOENT stat/read error keeps Host blocked and supports retry', async (t) => {
  const workspace = tempDir(t, 'update-tx-stat-eacces-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const target = path.join(workspace, 'install', 'app');
  const paths = updateActivityPaths(storageRoot);
  const { txPath } = makeFixtureTransaction(workspace, storageRoot, target);
  // Target is partial (missing manifest) so recovery must run rollback.
  mkdirSync(target, { recursive: true });

  const deadHolder = await spawnLeaseHolder(t, storageRoot, { target });
  assert.equal(deadHolder.ready.ok, true);
  await deadHolder.stop();

  // 1) Inject EACCES on statSync(txPath) right after takeover writes activity-lease.json.
  let injectedStatErr = false;
  let takeoverSeen = false;
  const blockedResult = await withPatchedFs((wrap) => {
    wrap('renameSync', (orig, from, to) => {
      const res = orig(from, to);
      if (sameFsPath(to, paths.leaseFile)) takeoverSeen = true;
      return res;
    });
    wrap('statSync', (orig, targetPath, ...rest) => {
      if (takeoverSeen && !injectedStatErr && sameFsPath(targetPath, txPath)) {
        injectedStatErr = true;
        const err = new Error('EACCES: permission denied, stat');
        err.code = 'EACCES';
        throw err;
      }
      return orig(targetPath, ...rest);
    });
  }, () => recoverPendingUpdate({
    updateRoot,
    installDir: target,
    platform: 'win32',
    runPowerShell: () => { throw new Error('rollback should not run when tx stat failed'); },
  }));

  assert.equal(injectedStatErr, true, 'must inject EACCES on post-takeover tx stat');
  assert.notEqual(blockedResult, null, 'non-ENOENT stat error must not return null');
  assert.equal(blockedResult.ok, false);
  assert.equal(blockedResult.status, 'rollback-failed');
  assert.equal(blockedResult.reason, 'update-transaction-invalid');
  assert.equal(existsSync(txPath), true, 'transaction must remain on disk');
  assert.equal(existsSync(paths.leaseFile), true, 'activity lease must remain active to block Host');
  const hostGate = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(hostGate.allowed, false, 'Host hardware operation must stay blocked after non-ENOENT tx stat error');
  assert.equal(hostGate.reason, 'update-in-progress');

  // 2) Inject second-read ENOENT after statSync succeeds: must still retain gate and hand off for retry.
  let postStatCount = 0;
  let injectedSecondReadNull = false;
  let secondTakeoverSeen = false;
  const emptyReadResult = await withPatchedFs((wrap) => {
    wrap('renameSync', (orig, from, to) => {
      const res = orig(from, to);
      if (sameFsPath(to, paths.leaseFile)) secondTakeoverSeen = true;
      return res;
    });
    wrap('statSync', (orig, targetPath, ...rest) => {
      if (secondTakeoverSeen && sameFsPath(targetPath, txPath)) {
        postStatCount += 1;
      }
      return orig(targetPath, ...rest);
    });
    wrap('readFileSync', (orig, targetPath, ...rest) => {
      if (secondTakeoverSeen && postStatCount >= 1 && !injectedSecondReadNull && sameFsPath(targetPath, txPath)) {
        injectedSecondReadNull = true;
        const err = new Error('ENOENT: transient read race');
        err.code = 'ENOENT';
        throw err;
      }
      return orig(targetPath, ...rest);
    });
  }, () => recoverPendingUpdate({
    updateRoot,
    installDir: target,
    platform: 'win32',
    runPowerShell: () => { throw new Error('rollback should not run when second tx read returned null'); },
  }));

  assert.equal(injectedSecondReadNull, true);
  assert.notEqual(emptyReadResult, null, 'second read returning null must not release gate or return null');
  assert.equal(emptyReadResult.status, 'rollback-failed');
  assert.equal(existsSync(paths.leaseFile), true, 'lease must remain active after empty second read');
  assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false);

  // 3) Retry in same process after faults clear must take over handed-off lease and recover cleanly.
  let rollbackCalls = 0;
  const retried = await recoverPendingUpdate({
    updateRoot,
    installDir: target,
    platform: 'win32',
    runPowerShell: () => {
      rollbackCalls += 1;
      writeManagedTarget(target, { installId: '1'.repeat(32), version: '0.5.0' });
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    },
  });
  assert.equal(rollbackCalls, 1);
  assert.equal(retried.status, 'rolled-back', JSON.stringify(retried));
  assert.equal(retried.restored, true);
  assert.equal(existsSync(txPath), false);
  assert.equal(existsSync(paths.leaseFile), false);

  // 4) Abnormal file type (directory at txPath after takeover) must keep Host blocked and not return null.
  const wsDir = tempDir(t, 'update-tx-dir-');
  const sDir = path.join(wsDir, 'storage');
  const uDir = path.join(sDir, 'update');
  const tDir = path.join(wsDir, 'install', 'app');
  const pDir = updateActivityPaths(sDir);
  const { txPath: txDirPath } = makeFixtureTransaction(wsDir, sDir, tDir);
  let replacedWithDir = false;
  const dirResult = await withPatchedFs((wrap) => {
    wrap('renameSync', (orig, from, to) => {
      const res = orig(from, to);
      if (!replacedWithDir && sameFsPath(to, pDir.leaseFile)) {
        replacedWithDir = true;
        rmSync(txDirPath, { force: true });
        mkdirSync(txDirPath);
      }
      return res;
    });
  }, () => recoverPendingUpdate({
    updateRoot: uDir,
    installDir: tDir,
    platform: 'win32',
  }));
  assert.equal(replacedWithDir, true);
  assert.notEqual(dirResult, null);
  assert.equal(dirResult.status, 'rollback-failed');
  assert.equal(existsSync(pDir.leaseFile), true);
  assert.equal(beginHostHardwareOperation(pDir, 'serial.flash').allowed, false);
});

test('update recovery fault injection: transient EPERM on rolling-back lease rename distinguishes write failure and allows same-process retry', async (t) => {
  for (const persistentDuringFirstCall of [false, true]) {
    const workspace = tempDir(t, `update-lease-eperm-${persistentDuringFirstCall ? 'persist' : 'once'}-`);
    const storageRoot = path.join(workspace, 'storage');
    const updateRoot = path.join(storageRoot, 'update');
    const target = path.join(workspace, 'install', 'app');
    const paths = updateActivityPaths(storageRoot);
    const { txPath } = makeFixtureTransaction(workspace, storageRoot, target);
    mkdirSync(target, { recursive: true });

    const deadHolder = await spawnLeaseHolder(t, storageRoot, { target });
    assert.equal(deadHolder.ready.ok, true);
    await deadHolder.stop();

    let leaseRenames = 0;
    let injectedEperm = 0;
    let rollbackCalls = 0;
    const first = await withPatchedFs((wrap) => {
      wrap('renameSync', (orig, from, to) => {
        if (sameFsPath(to, paths.leaseFile)) {
          leaseRenames += 1;
          if (leaseRenames === 2 || (persistentDuringFirstCall && leaseRenames >= 2)) {
            injectedEperm += 1;
            const err = new Error('EPERM: operation not permitted, rename');
            err.code = 'EPERM';
            throw err;
          }
        }
        return orig(from, to);
      });
    }, () => recoverPendingUpdate({
      updateRoot,
      installDir: target,
      platform: 'win32',
      runPowerShell: () => {
        rollbackCalls += 1;
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    }));

    assert.ok(injectedEperm >= 1, 'must inject EPERM on second lease rename');
    assert.equal(rollbackCalls, 0, 'rollback must not run when marking rolling-back failed');
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.status, 'deferred', JSON.stringify(first));
    assert.equal(first.reason, 'update-lease-write-failed', JSON.stringify(first));
    assert.equal(existsSync(paths.leaseFile), true, 'lease must remain on disk to block Host');
    assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false);

    // After fault clears, same process retries and executes rollback once.
    const second = await recoverPendingUpdate({
      updateRoot,
      installDir: target,
      platform: 'win32',
      runPowerShell: () => {
        rollbackCalls += 1;
        writeManagedTarget(target, { installId: '1'.repeat(32), version: '0.5.0' });
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      },
    });
    assert.equal(rollbackCalls, 1, `same-process retry must run rollback once (persistent=${persistentDuringFirstCall})`);
    assert.equal(second.status, 'rolled-back', JSON.stringify(second));
    assert.equal(second.restored, true);
    assert.equal(existsSync(txPath), false);
    assert.equal(existsSync(paths.leaseFile), false);
  }
});

test('update recovery dual-process lock pause (>5s stale timeout): real lock and default PID probe prevent overlapping rollbacks', async (t) => {
  const workspace = tempDir(t, 'update-lock-pause-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const target = path.join(workspace, 'install', 'app');
  const paths = updateActivityPaths(storageRoot);
  const { txPath } = makeFixtureTransaction(workspace, storageRoot, target);
  mkdirSync(target, { recursive: true });
  const rollbackLog = path.join(workspace, 'rollback-events.ndjson');

  // Dead owner leaves an abandoned lease (real exited child process).
  const deadHolder = await spawnLeaseHolder(t, storageRoot, { target });
  assert.equal(deadHolder.ready.ok, true);
  await deadHolder.stop();

  const engineUrl = pathToFileURL(path.join(ROOT, 'app', 'update', 'engine.mjs')).href;
  const workerScript = [
    'import { createRequire, syncBuiltinESMExports } from "node:module";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const [name, storageRoot, target, rollbackLog, pauseMsRaw] = process.argv.slice(1);',
    'const pauseMs = Number(pauseMsRaw);',
    CHILD_CANONICAL_PATH_SRC,
    'const leaseFile = canonicalFsPath(path.resolve(storageRoot, "update", "activity-lease.json"));',
    'const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);',
    'if (pauseMs > 0) {',
    '  const req = createRequire(import.meta.url);',
    '  const cjsFs = req("node:fs");',
    '  const origRename = cjsFs.renameSync;',
    '  let paused = false;',
    '  cjsFs.renameSync = (from, to) => {',
    '    if (!paused && canonicalFsPath(to) === leaseFile) {',
    '      paused = true;',
    '      process.stdout.write(`${JSON.stringify({ event: "paused", name, pid: process.pid, at: Date.now() })}\\n`);',
    '      sleep(pauseMs);',
    '    }',
    '    return origRename(from, to);',
    '  };',
    '  syncBuiltinESMExports();',
    '}',
    `const { recoverPendingUpdate } = await import(${JSON.stringify(engineUrl)});`,
    'const result = await recoverPendingUpdate({',
    '  updateRoot: path.join(storageRoot, "update"),',
    '  installDir: target,',
    '  platform: "win32",',
    '  runPowerShell: () => {',
    '    const startedAt = Date.now();',
    '    sleep(300);',
    '    fs.mkdirSync(target, { recursive: true });',
    '    fs.writeFileSync(path.join(target, "\\u660e\\u7a97.exe"), "MZ-0.5.0", "utf8");',
    '    fs.writeFileSync(path.join(target, "VERSION"), "version=0.5.0\\n", "utf8");',
    '    fs.writeFileSync(path.join(target, "install-manifest.json"), JSON.stringify({ schemaVersion: 2, product: "Skylight", installId: "1".repeat(32), version: "0.5.0", backup: null }), "utf8");',
    '    const finishedAt = Date.now();',
    '    fs.appendFileSync(rollbackLog, `${JSON.stringify({ name, pid: process.pid, startedAt, finishedAt })}\\n`);',
    '    return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };',
    '  },',
    '});',
    'process.stdout.write(`${JSON.stringify({ event: "done", name, pid: process.pid, result })}\\n`);',
  ].join('\n');

  const spawnWorker = (name, pauseMs) => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', workerScript, name, storageRoot, target, rollbackLog, String(pauseMs)],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const lines = [];
    let stderr = '';
    let pauseResolved = false;
    let pauseResolve;
    let pauseReject;
    const pausedPromise = new Promise((resolve, reject) => {
      pauseResolve = resolve;
      pauseReject = reject;
    });
    pausedPromise.catch(() => {});
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        lines.push(parsed);
        if (parsed.event === 'paused' && !pauseResolved) {
          pauseResolved = true;
          pauseResolve(parsed);
        }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    const donePromise = new Promise((resolve, reject) => {
      child.once('exit', (code) => {
        if (!pauseResolved) {
          pauseResolved = true;
          pauseReject(new Error(`worker ${name} exited (${code}) before emitting paused: ${stderr}`));
        }
        if (code !== 0) {
          reject(new Error(`worker ${name} exited ${code}: ${stderr}`));
          return;
        }
        const done = lines.find((entry) => entry.event === 'done');
        resolve({ code, stderr, done, lines });
      });
    });
    t.after(async () => {
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* ignore */ }
      }
      await donePromise.catch(() => {});
    });
    return { child, pausedPromise, donePromise };
  };

  // Process A pauses 6.4s (> UPDATE_LEASE_STALE_LOCK_MS = 5s) before its first lease rename.
  const workerA = spawnWorker('A', 6400);
  await workerA.pausedPromise;
  // Wait 5.2s so the lock directory age strictly exceeds UPDATE_LEASE_STALE_LOCK_MS, then launch Process B.
  await new Promise((resolve) => setTimeout(resolve, 5200));
  const workerB = spawnWorker('B', 0);

  const [resA, resB] = await Promise.all([workerA.donePromise, workerB.donePromise]);
  const events = existsSync(rollbackLog)
    ? readFileSync(rollbackLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    : [];
  assert.equal(events.length, 1, `exactly one process may execute rollback, got: ${JSON.stringify({ events, A: resA.done?.result, B: resB.done?.result })}`);
  assert.equal(events[0].name, 'A', 'live paused lock holder A must remain the sole winner');
  assert.equal(resA.done.result.status, 'rolled-back', JSON.stringify(resA.done.result));
  assert.equal(resA.done.result.restored, true);
  assert.equal(resB.done.result.status, 'deferred', JSON.stringify(resB.done.result));
  assert.equal(resB.done.result.executed, false);
  assert.equal(existsSync(txPath), false);
  assert.equal(existsSync(paths.leaseFile), false);
  assert.equal(existsSync(paths.lockDir), false);

  // Fencing check: if an old holder's lock is replaced by a successor before commit,
  // the displaced holder must fail with update-lease-lock-lost, must not overwrite the lease,
  // and its finally cleanup must not delete the successor's lock.
  const fencePaths = updateActivityPaths(path.join(tempDir(t, 'update-lock-fence-'), 'storage'));
  const successorOwnerFile = path.join(fencePaths.lockDir, 'owner-successor-token.json');
  let swappedLock = false;
  assert.throws(
    () => withPatchedFs((wrap) => {
      wrap('closeSync', (orig, fd) => {
        const res = orig(fd);
        if (!swappedLock && existsSync(fencePaths.lockDir)) {
          const entries = readdirSync(fencePaths.lockDir);
          const ownerEntry = entries.find((entry) => entry.startsWith('owner-') && entry.endsWith('.json'));
          const tempLease = readdirSync(fencePaths.directory).find((entry) => entry.startsWith('activity-lease.json.tmp-'));
          if (ownerEntry && tempLease) {
            swappedLock = true;
            rmSync(path.join(fencePaths.lockDir, ownerEntry), { force: true });
            writeFileSync(successorOwnerFile, JSON.stringify({ pid: process.pid, lockToken: 'successor-token' }));
          }
        }
        return res;
      });
    }, () => takeoverUpdateActivityLease(fencePaths, { state: 'recovering', source: 'displaced-holder' })),
    (error) => error?.code === 'update-lease-lock-lost',
  );
  assert.equal(swappedLock, true);
  assert.equal(existsSync(fencePaths.leaseFile), false, 'displaced holder must not commit activity-lease.json');
  assert.equal(existsSync(successorOwnerFile), true, 'displaced holder cleanup must not delete successor lock file');
  rmSync(fencePaths.lockDir, { recursive: true, force: true });
});

test('update apply ownership loss and mark failure: stops rollback and preserves transaction/stage/successor lease', async (t) => {
  const keys = testKeys();
  // Case A: B takes over via forceUpdateActivityLease before A's install fails -> A must NOT rollback or delete tx/stage/lease.
  const workspace = tempDir(t, 'update-apply-lost-owner-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const target = path.join(workspace, 'install', 'app');
  writeManagedTarget(target, { installId: '1'.repeat(32), version: '0.5.0' });
  const v2Pkg = createPackage(workspace, 'pkg-v2', {
    version: '0.6.0',
    sourceHead: SOURCE_SHA_V2,
    exeBytes: Buffer.from('MZ-SKYLIGHT-V2-NEW'),
  });
  const fixture = createReleaseFixture({ keys, packageDir: v2Pkg, version: '0.6.0', sourceSha: SOURCE_SHA_V2, channel: 'stable' });
  const base = await startFeedServer(t, feedRoutes(fixture));
  const config = directConfig(storageRoot, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys), channel: 'stable', testMode: true });
  const staged = await checkForUpdate({ config, installDir: target });
  assert.equal(staged.status, 'ready', JSON.stringify(staged));

  const paths = updateActivityPaths(storageRoot);
  const txPath = path.join(updateRoot, 'update-transaction.json');
  let rollbackCalls = 0;
  let successorOwnerId = null;
  const lostResult = await applyStagedUpdate({
    config,
    installDir: target,
    idle: true,
    platform: 'win32',
    runPowerShell: ({ script }) => {
      if (path.basename(script).toLowerCase() === 'install.ps1') {
        // Simulate partial install + transaction written, then Coordinator B forces takeover before install fails.
        makeFixtureTransaction(workspace, storageRoot, target, { state: 'copying' });
        rmSync(path.join(target, 'install-manifest.json'), { force: true });
        forceUpdateActivityLease(paths, { state: 'recovering', source: 'coordinator-b' });
        successorOwnerId = readUpdateActivityLease(paths).record.ownerId;
        return { status: 1, stdout: '', stderr: 'simulated install abort' };
      }
      rollbackCalls += 1;
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    },
  });

  assert.equal(rollbackCalls, 0, 'displaced coordinator must never run rollback.ps1');
  assert.equal(lostResult.ok, false, JSON.stringify(lostResult));
  assert.equal(lostResult.status, 'rollback-failed', JSON.stringify(lostResult));
  assert.equal(lostResult.reason, 'update-lease-lost', JSON.stringify(lostResult));
  assert.equal(lostResult.rollbackInvoked, false);
  assert.equal(lostResult.restored, false);
  assert.equal(existsSync(txPath), true, 'displaced coordinator must not delete transaction');
  assert.equal(existsSync(path.join(updateRoot, 'staged.json')), true, 'displaced coordinator must not delete staged.json');
  assert.equal(existsSync(paths.leaseFile), true, 'displaced coordinator must not release successor lease');
  assert.equal(readUpdateActivityLease(paths).record.ownerId, successorOwnerId);

  // Case B: markUpdateActivityLease throws EPERM during apply failure while A still owns lease -> stops rollback, keeps gate, allows same-process recovery retry.
  const ws2 = tempDir(t, 'update-apply-mark-eperm-');
  const sr2 = path.join(ws2, 'storage');
  const ur2 = path.join(sr2, 'update');
  const target2 = path.join(ws2, 'install', 'app');
  writeManagedTarget(target2, { installId: '1'.repeat(32), version: '0.5.0' });
  const config2 = directConfig(sr2, { feedUrl: `${base}/feed`, publicKey: publicKeyPem(keys), channel: 'stable', testMode: true });
  const staged2 = await checkForUpdate({ config: config2, installDir: target2 });
  assert.equal(staged2.status, 'ready', JSON.stringify(staged2));

  const paths2 = updateActivityPaths(sr2);
  const txPath2 = path.join(ur2, 'update-transaction.json');
  let rollbackCalls2 = 0;
  let leaseRenames2 = 0;
  const markFailResult = await withPatchedFs((wrap) => {
    wrap('renameSync', (orig, from, to) => {
      if (sameFsPath(to, paths2.leaseFile)) {
        leaseRenames2 += 1;
        if (leaseRenames2 >= 2) {
          const err = new Error('EPERM: operation not permitted, rename');
          err.code = 'EPERM';
          throw err;
        }
      }
      return orig(from, to);
    });
  }, () => applyStagedUpdate({
    config: config2,
    installDir: target2,
    idle: true,
    platform: 'win32',
    runPowerShell: ({ script }) => {
      if (path.basename(script).toLowerCase() === 'install.ps1') {
        makeFixtureTransaction(ws2, sr2, target2, { state: 'copying' });
        rmSync(path.join(target2, 'install-manifest.json'), { force: true });
        return { status: 1, stdout: '', stderr: 'simulated install abort' };
      }
      rollbackCalls2 += 1;
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    },
  }));

  assert.equal(rollbackCalls2, 0, 'apply must stop rollback when markUpdateActivityLease throws');
  assert.equal(markFailResult.ok, false, JSON.stringify(markFailResult));
  assert.equal(markFailResult.status, 'rollback-failed', JSON.stringify(markFailResult));
  assert.equal(markFailResult.reason, 'update-lease-write-failed', JSON.stringify(markFailResult));
  assert.equal(markFailResult.rollbackInvoked, false);
  assert.equal(existsSync(txPath2), true, 'apply must not delete transaction when mark failed');
  assert.equal(existsSync(paths2.leaseFile), true, 'apply must retain lease when mark failed');
  assert.equal(beginHostHardwareOperation(paths2, 'serial.flash').allowed, false);

  // After EPERM clears, same-process recoverPendingUpdate can take over the handed-off lease and recover.
  const recovered2 = await recoverPendingUpdate({
    updateRoot: ur2,
    installDir: target2,
    platform: 'win32',
    runPowerShell: () => {
      rollbackCalls2 += 1;
      writeManagedTarget(target2, { installId: '1'.repeat(32), version: '0.5.0' });
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    },
  });
  assert.equal(rollbackCalls2, 1);
  assert.equal(recovered2.status, 'rolled-back', JSON.stringify(recovered2));
  assert.equal(recovered2.restored, true);
  assert.equal(existsSync(txPath2), false);
  assert.equal(existsSync(paths2.leaseFile), false);
});

test('update lock atomic publish (dual-process >5s pause at mkdir/publish): strictly one side succeeds for acquire-vs-host and takeover-vs-takeover', async (t) => {
  const leaseModuleUrl = pathToFileURL(path.join(ROOT, 'host', 'update-activity-lease.js')).href;

  // Helper that spawns an independent Node process running one lease/gate action with optional >5s pause
  // at either the lock mkdir stage or immediately after lockDir rename publish.
  const spawnGateProc = (storageRoot, action, { pauseAt = 'none', pauseMs = 0, holdAfterMs = 0 } = {}) => {
    const script = [
      'import fs from "node:fs";',
      'import { createRequire, syncBuiltinESMExports } from "node:module";',
      'import path from "node:path";',
      'const [storageRoot, action, pauseAt, pauseMsRaw, holdAfterMsRaw] = process.argv.slice(1);',
      'const pauseMs = Number(pauseMsRaw);',
      'const holdAfterMs = Number(holdAfterMsRaw);',
      CHILD_CANONICAL_PATH_SRC,
      'const lockDir = canonicalFsPath(path.resolve(storageRoot, "update", "activity-lease.json.lock"));',
      'const lockParent = path.dirname(lockDir);',
      'const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);',
      'if (pauseMs > 0 && pauseAt !== "none") {',
      '  const req = createRequire(import.meta.url);',
      '  const cjsFs = req("node:fs");',
      '  let paused = false;',
      '  if (pauseAt === "mkdir") {',
      '    const origMkdir = cjsFs.mkdirSync;',
      '    cjsFs.mkdirSync = (targetPath, opts) => {',
      '      const res = origMkdir(targetPath, opts);',
      '      const resolved = canonicalFsPath(targetPath);',
      '      const isLockMkdir = resolved === lockDir || (path.dirname(resolved) === lockParent && path.basename(resolved).startsWith(".activity-lease.json.lock.stage-"));',
      '      if (!paused && isLockMkdir) {',
      '        paused = true;',
      '        process.stdout.write(`${JSON.stringify({ event: "paused", pid: process.pid, action, pauseAt })}\\n`);',
      '        sleep(pauseMs);',
      '      }',
      '      return res;',
      '    };',
      '  } else if (pauseAt === "publish") {',
      '    const origRename = cjsFs.renameSync;',
      '    cjsFs.renameSync = (from, to) => {',
      '      const res = origRename(from, to);',
      '      if (!paused && canonicalFsPath(to) === lockDir) {',
      '        paused = true;',
      '        process.stdout.write(`${JSON.stringify({ event: "paused", pid: process.pid, action, pauseAt })}\\n`);',
      '        sleep(pauseMs);',
      '      }',
      '      return res;',
      '    };',
      '  }',
      '  syncBuiltinESMExports();',
      '}',
      `const mod = await import(${JSON.stringify(leaseModuleUrl)});`,
      'const paths = mod.updateActivityPaths(storageRoot);',
      'let outcome;',
      'try {',
      '  if (action === "acquire") outcome = mod.acquireUpdateActivityLease(paths, { state: "applying", source: "proc-acquire" });',
      '  else if (action === "host") outcome = mod.beginHostHardwareOperation(paths, "serial.flash");',
      '  else if (action === "takeover") outcome = mod.takeoverUpdateActivityLease(paths, { state: "recovering", source: `proc-${process.pid}` });',
      '  else throw new Error(`unknown action ${action}`);',
      '} catch (error) {',
      '  outcome = { ok: false, allowed: false, thrown: error?.code ?? error?.message ?? String(error) };',
      '}',
      'process.stdout.write(`${JSON.stringify({ event: "result", pid: process.pid, action, outcome })}\\n`);',
      'if (holdAfterMs > 0) sleep(holdAfterMs);',
    ].join('\n');

    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', script, storageRoot, action, pauseAt, String(pauseMs), String(holdAfterMs)],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let pausedSettled = false;
    let resultSettled = false;
    let pausedResolve;
    let pausedReject;
    let resultResolve;
    let resultReject;
    const pausedPromise = new Promise((resolve, reject) => {
      pausedResolve = resolve;
      pausedReject = reject;
    });
    const resultPromise = new Promise((resolve, reject) => {
      resultResolve = resolve;
      resultReject = reject;
    });
    pausedPromise.catch(() => {});
    resultPromise.catch(() => {});
    let stderr = '';
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.event === 'paused' && !pausedSettled) {
          pausedSettled = true;
          pausedResolve(msg);
        }
        if (msg.event === 'result' && !resultSettled) {
          resultSettled = true;
          resultResolve(msg);
        }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    const exitPromise = new Promise((resolve, reject) => {
      child.once('exit', (code) => {
        if (!pausedSettled) {
          pausedSettled = true;
          pausedReject(new Error(`gate proc (${action}/${pauseAt}) exited (${code}) before emitting paused: ${stderr}`));
        }
        if (!resultSettled) {
          resultSettled = true;
          resultReject(new Error(`gate proc (${action}/${pauseAt}) exited (${code}) before emitting result: ${stderr}`));
        }
        if (code !== 0) reject(new Error(`gate proc (${action}/${pauseAt}) exited ${code}: ${stderr}`));
        else resolve({ code, stderr });
      });
    });
    t.after(async () => {
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* ignore */ }
      }
      await exitPromise.catch(() => {});
    });
    return { child, pausedPromise, resultPromise, exitPromise };
  };

  // Run all three dual-process >5s races in parallel to keep wall-clock time ~6s total.
  const wsGateMkdir = tempDir(t, 'update-lock-gate-mkdir-');
  const srGateMkdir = path.join(wsGateMkdir, 'storage');
  const pathsGateMkdir = updateActivityPaths(srGateMkdir);

  const wsGatePublish = tempDir(t, 'update-lock-gate-publish-');
  const srGatePublish = path.join(wsGatePublish, 'storage');
  const pathsGatePublish = updateActivityPaths(srGatePublish);

  const wsTakeoverMkdir = tempDir(t, 'update-lock-takeover-mkdir-');
  const srTakeoverMkdir = path.join(wsTakeoverMkdir, 'storage');
  const pathsTakeoverMkdir = updateActivityPaths(srTakeoverMkdir);
  const deadOwner = await spawnLeaseHolder(t, srTakeoverMkdir);
  assert.equal(deadOwner.ready.ok, true);
  await deadOwner.stop();

  const procA1 = spawnGateProc(srGateMkdir, 'acquire', { pauseAt: 'mkdir', pauseMs: 5600 });
  const procA2 = spawnGateProc(srGatePublish, 'acquire', { pauseAt: 'publish', pauseMs: 5600 });
  const procA3 = spawnGateProc(srTakeoverMkdir, 'takeover', { pauseAt: 'mkdir', pauseMs: 5600, holdAfterMs: 1200 });

  await Promise.all([procA1.pausedPromise, procA2.pausedPromise, procA3.pausedPromise]);
  // Wait 5.25s (> UPDATE_LEASE_STALE_LOCK_MS = 5000ms) before starting challenger B processes.
  await new Promise((resolve) => setTimeout(resolve, 5250));

  const procB1 = spawnGateProc(srGateMkdir, 'host', { holdAfterMs: 1500 });
  const procB2 = spawnGateProc(srGatePublish, 'host');
  const procB3 = spawnGateProc(srTakeoverMkdir, 'takeover', { holdAfterMs: 1500 });

  const [rA1, rB1, rA2, rB2, rA3, rB3] = await Promise.all([
    procA1.resultPromise,
    procB1.resultPromise,
    procA2.resultPromise,
    procB2.resultPromise,
    procA3.resultPromise,
    procB3.resultPromise,
  ]);
  await Promise.all([
    procA1.exitPromise, procB1.exitPromise,
    procA2.exitPromise, procB2.exitPromise,
    procA3.exitPromise, procB3.exitPromise,
  ]);

  // 1) acquire vs host (mkdir pause >5s): strictly one succeeds, never both.
  assert.equal(
    (rA1.outcome.ok === true ? 1 : 0) + (rB1.outcome.allowed === true ? 1 : 0),
    1,
    `acquire-vs-host (mkdir pause) must allow exactly one winner: A=${JSON.stringify(rA1)} B=${JSON.stringify(rB1)}`,
  );
  assert.equal(existsSync(pathsGateMkdir.lockDir), false);

  // 2) acquire vs host (post-publish pause >5s): A holds live published lock, B must not enter.
  assert.equal(rA2.outcome.ok, true, JSON.stringify(rA2));
  assert.notEqual(rB2.outcome.allowed, true, JSON.stringify(rB2));
  assert.equal(existsSync(pathsGatePublish.activeFile), false);
  assert.equal(existsSync(pathsGatePublish.lockDir), false);

  // 3) takeover vs takeover (mkdir pause >5s): strictly one succeeds, never both.
  assert.equal(
    (rA3.outcome.ok === true ? 1 : 0) + (rB3.outcome.ok === true ? 1 : 0),
    1,
    `takeover-vs-takeover (mkdir pause) must allow exactly one winner: A=${JSON.stringify(rA3)} B=${JSON.stringify(rB3)}`,
  );
  const winner3 = rA3.outcome.ok === true ? rA3 : rB3;
  const finalLease3 = readUpdateActivityLease(pathsTakeoverMkdir);
  assert.equal(finalLease3.active, true);
  assert.equal(finalLease3.record.ownerId, winner3.outcome.ownerId);
  assert.equal(existsSync(pathsTakeoverMkdir.lockDir), false);

  // 4) Co-existing second owner file in lockDir must be rejected by commit fencing.
  const coexistPaths = updateActivityPaths(path.join(tempDir(t, 'update-lock-coexist-'), 'storage'));
  const intruderFile = path.join(coexistPaths.lockDir, 'owner-intruder.json');
  let injectedIntruder = false;
  assert.throws(
    () => withPatchedFs((wrap) => {
      wrap('closeSync', (orig, fd) => {
        const res = orig(fd);
        if (!injectedIntruder && existsSync(coexistPaths.lockDir)) {
          const tempLease = readdirSync(coexistPaths.directory).find((entry) => entry.startsWith('activity-lease.json.tmp-'));
          if (tempLease) {
            injectedIntruder = true;
            writeFileSync(intruderFile, JSON.stringify({ pid: process.pid, lockToken: 'intruder' }));
          }
        }
        return res;
      });
    }, () => acquireUpdateActivityLease(coexistPaths, { state: 'applying' })),
    (error) => error?.code === 'update-lease-lock-lost',
  );
  assert.equal(injectedIntruder, true);
  assert.equal(existsSync(coexistPaths.leaseFile), false, 'commit must abort when a second owner file coexists in lockDir');
  assert.equal(existsSync(intruderFile), true, 'cleanup must not delete the coexisting owner file');
  rmSync(coexistPaths.lockDir, { recursive: true, force: true });
});

test('update recovery self-cleanup: handed-off recovering lease clears cleanly on retry when transaction is truly absent, without false release', async (t) => {
  const workspace = tempDir(t, 'update-handoff-self-clean-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const target = path.join(workspace, 'install', 'app');
  const otherTarget = path.join(workspace, 'install', 'other-app');
  mkdirSync(target, { recursive: true });
  mkdirSync(otherTarget, { recursive: true });
  const paths = updateActivityPaths(storageRoot);
  const { txPath } = makeFixtureTransaction(workspace, storageRoot, target);

  const deadHolder = await spawnLeaseHolder(t, storageRoot, { target });
  assert.equal(deadHolder.ready.ok, true);
  await deadHolder.stop();

  // 1) Replicate postProbe succeeding, followed by real unlinkSync(txPath) before readUpdateTransaction reads it.
  let takeoverSeen = false;
  let unlinkedAfterPostProbe = false;
  let rollbackCalls = 0;
  const first = await withPatchedFs((wrap) => {
    wrap('renameSync', (orig, from, to) => {
      const res = orig(from, to);
      if (sameFsPath(to, paths.leaseFile)) takeoverSeen = true;
      return res;
    });
    wrap('statSync', (orig, targetPath, ...rest) => {
      const res = orig(targetPath, ...rest);
      if (takeoverSeen && !unlinkedAfterPostProbe && sameFsPath(targetPath, txPath)) {
        unlinkedAfterPostProbe = true;
        unlinkSync(txPath);
      }
      return res;
    });
  }, () => recoverPendingUpdate({
    updateRoot,
    installDir: target,
    platform: 'win32',
    runPowerShell: () => {
      rollbackCalls += 1;
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    },
  }));

  assert.equal(unlinkedAfterPostProbe, true);
  assert.equal(rollbackCalls, 0);
  assert.equal(existsSync(txPath), false, 'transaction was really unlinked');
  assert.equal(first.ok, false, JSON.stringify(first));
  assert.equal(first.status, 'rollback-failed', JSON.stringify(first));
  assert.equal(first.reason, 'update-transaction-invalid');
  const leaseAfterFirst = readUpdateActivityLease(paths);
  assert.equal(leaseAfterFirst.active, true);
  assert.equal(leaseAfterFirst.record.state, 'recovering');
  assert.equal(leaseAfterFirst.record.handoff, true);
  assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false, 'Host remains blocked after ambiguous first read');

  // 2) Negative guard: another target must NOT clear this target's handed-off lease.
  const otherRetry = await recoverPendingUpdate({ updateRoot, installDir: otherTarget, platform: 'win32' });
  assert.equal(otherRetry, null);
  assert.equal(existsSync(paths.leaseFile), true, 'unrelated target must not self-clean another target lease');

  // 3) Negative guard: non-ENOENT stat error during self-cleanup confirmation must retain gate (no false release).
  let statCount = 0;
  let injectedConfirmEacces = false;
  const eaccesConfirm = await withPatchedFs((wrap) => {
    wrap('statSync', (orig, targetPath, ...rest) => {
      if (sameFsPath(targetPath, txPath)) {
        statCount += 1;
        // Initial probe + lock-internal transaction recheck precede the post-takeover confirmation probe.
        if (statCount === 3) {
          injectedConfirmEacces = true;
          const err = new Error('EACCES: permission denied, stat');
          err.code = 'EACCES';
          throw err;
        }
      }
      return orig(targetPath, ...rest);
    });
  }, () => recoverPendingUpdate({ updateRoot, installDir: target, platform: 'win32' }));
  assert.equal(injectedConfirmEacces, true);
  assert.notEqual(eaccesConfirm, null);
  assert.equal(eaccesConfirm.status, 'rollback-failed');
  assert.equal(existsSync(paths.leaseFile), true, 'confirm-probe EACCES must keep lease active');
  assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false);

  // 4) Retry with transaction genuinely absent (ENOENT): self-cleans handed-off lease and unblocks Host.
  const second = await recoverPendingUpdate({ updateRoot, installDir: target, platform: 'win32' });
  assert.equal(second, null, 'confirmed missing tx retry must return null after self-cleaning handed-off lease');
  assert.equal(existsSync(paths.leaseFile), false, 'handed-off lease must be self-cleaned');
  const hostAfter = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(hostAfter.allowed, true, 'Host must be unblocked after handed-off lease self-cleans');
  endHostHardwareOperation(paths, hostAfter.token);

  // 5) Negative guard: an active non-handed-off applying lease without a tx file yet must NEVER be self-cleaned.
  const activeApply = acquireUpdateActivityLease(paths, { state: 'applying', target });
  assert.equal(activeApply.ok, true);
  const duringActiveApply = await recoverPendingUpdate({ updateRoot, installDir: target, platform: 'win32' });
  assert.equal(duringActiveApply, null);
  assert.equal(existsSync(paths.leaseFile), true, 'active applying lease must not be self-cleaned');
  assert.equal(readUpdateActivityLease(paths).record.ownerId, activeApply.ownerId);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: activeApply.ownerId }).released, true);
});

test('update recovery release failure (P2-1): unlink EPERM during self-clean or postProbe-ENOENT returns deferred, preserves handoff, and retries cleanly', async (t) => {
  // Case A: self-cleanup release throws EPERM on unlinkSync(leaseFile).
  const ws1 = tempDir(t, 'update-selfclean-unlink-eperm-');
  const sr1 = path.join(ws1, 'storage');
  const ur1 = path.join(sr1, 'update');
  const target1 = path.join(ws1, 'install', 'app');
  mkdirSync(target1, { recursive: true });
  const paths1 = updateActivityPaths(sr1);

  const acq = acquireUpdateActivityLease(paths1, { state: 'applying', target: target1 });
  assert.equal(acq.ok, true);
  assert.equal(markUpdateActivityLease(paths1, 'recovering', { handoff: true }, { ownerId: acq.ownerId }), true);

  let injectedEperm1 = false;
  const first1 = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injectedEperm1 && sameFsPath(targetPath, paths1.leaseFile)) {
        injectedEperm1 = true;
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
  }, () => recoverPendingUpdate({ updateRoot: ur1, installDir: target1, platform: 'win32' }));

  assert.equal(injectedEperm1, true);
  assert.notEqual(first1, null, 'release EPERM must not silently return null');
  assert.equal(first1.ok, true, JSON.stringify(first1));
  assert.equal(first1.status, 'deferred', JSON.stringify(first1));
  assert.equal(first1.reason, 'update-lease-release-failed', JSON.stringify(first1));
  const leaseAfterFail1 = readUpdateActivityLease(paths1);
  assert.equal(leaseAfterFail1.active, true);
  assert.equal(leaseAfterFail1.record.state, 'recovering');
  assert.equal(leaseAfterFail1.record.handoff, true, 'failed self-clean release must restore handoff:true');
  assert.notEqual(leaseAfterFail1.record.ownerId, acq.ownerId);
  assert.equal(beginHostHardwareOperation(paths1, 'serial.flash').allowed, false);

  // Retry after EPERM clears must self-clean and unblock Host.
  const retry1 = await recoverPendingUpdate({ updateRoot: ur1, installDir: target1, platform: 'win32' });
  assert.equal(retry1, null, 'retry after release EPERM must self-clean and return null');
  assert.equal(existsSync(paths1.leaseFile), false);
  const host1 = beginHostHardwareOperation(paths1, 'serial.flash');
  assert.equal(host1.allowed, true);
  endHostHardwareOperation(paths1, host1.token);

  // Case B: postProbe observes ENOENT after takeover, then release throws EPERM on unlinkSync(leaseFile).
  const ws2 = tempDir(t, 'update-postprobe-unlink-eperm-');
  const sr2 = path.join(ws2, 'storage');
  const ur2 = path.join(sr2, 'update');
  const target2 = path.join(ws2, 'install', 'app');
  mkdirSync(target2, { recursive: true });
  const paths2 = updateActivityPaths(sr2);
  const { txPath: txPath2 } = makeFixtureTransaction(ws2, sr2, target2);

  let takeoverDone = false;
  let injectedEperm2 = false;
  const first2 = await withPatchedFs((wrap) => {
    wrap('renameSync', (orig, from, to) => {
      const res = orig(from, to);
      if (!takeoverDone && sameFsPath(to, paths2.leaseFile)) {
        takeoverDone = true;
        // Simulate previous coordinator finishing and removing tx right before postProbe.
        unlinkSync(txPath2);
      }
      return res;
    });
    wrap('unlinkSync', (orig, targetPath) => {
      if (takeoverDone && !injectedEperm2 && sameFsPath(targetPath, paths2.leaseFile)) {
        injectedEperm2 = true;
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
  }, () => recoverPendingUpdate({ updateRoot: ur2, installDir: target2, platform: 'win32' }));

  assert.equal(takeoverDone, true);
  assert.equal(injectedEperm2, true);
  assert.notEqual(first2, null, 'postProbe-ENOENT release EPERM must not silently return null');
  assert.equal(first2.status, 'deferred', JSON.stringify(first2));
  assert.equal(first2.reason, 'update-lease-release-failed', JSON.stringify(first2));
  const leaseAfterFail2 = readUpdateActivityLease(paths2);
  assert.equal(leaseAfterFail2.active, true);
  assert.equal(leaseAfterFail2.record.state, 'recovering');
  assert.equal(leaseAfterFail2.record.handoff, true, 'postProbe-ENOENT release failure must write handoff:true');
  assert.equal(beginHostHardwareOperation(paths2, 'serial.flash').allowed, false);

  const retry2 = await recoverPendingUpdate({ updateRoot: ur2, installDir: target2, platform: 'win32' });
  assert.equal(retry2, null);
  assert.equal(existsSync(paths2.leaseFile), false);
  const host2 = beginHostHardwareOperation(paths2, 'serial.flash');
  assert.equal(host2.allowed, true);
  endHostHardwareOperation(paths2, host2.token);
});

test('update release diagnostics (item 280): applied recovery exposes leaseReleasePending with reason and next recovery self-cleans', async (t) => {
  const workspace = tempDir(t, 'update-release-applied-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const target = path.join(workspace, 'install', 'app');
  const paths = updateActivityPaths(storageRoot);
  const oldId = '1'.repeat(32);
  const newId = '2'.repeat(32);
  makeFixtureTransaction(workspace, storageRoot, target, {
    state: 'installed',
    oldInstallId: oldId,
    newInstallId: newId,
  });
  writeInstalledReleaseTarget(target, { installId: newId, version: '0.6.0' });
  const config = directConfig(storageRoot, { feedUrl: '', publicKey: '', channel: 'stable' });

  let injected = false;
  const result = await withPatchedFs(injectLeaseUnlinkEperm(paths, () => { injected = true; }), () => applyStagedUpdate({
    config,
    installDir: target,
    idle: true,
    platform: 'win32',
  }));

  assert.equal(injected, true);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.recovered, true);
  assert.equal(result.version, '0.6.0');
  assert.equal(result.executed, true);
  assert.equal(result.leaseReleasePending, true, JSON.stringify(result));
  assert.equal(result.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(result));
  assert.match(String(result.leaseReleaseDetail), /EPERM/);
  assert.equal(result.leaseReleaseHandoffPersisted, true, JSON.stringify(result));
  const status = JSON.parse(readFileSync(path.join(updateRoot, 'status.json'), 'utf8'));
  assert.equal(status.status, 'applied', JSON.stringify(status));
  assert.equal(status.leaseReleasePending, true, JSON.stringify(status));
  assert.equal(status.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(status));
  assert.equal(existsSync(path.join(updateRoot, 'update-transaction.json')), false, 'completed transaction must stay removed');
  const lease = readUpdateActivityLease(paths);
  assert.equal(lease.active, true);
  assert.equal(lease.record.state, 'recovering');
  assert.equal(lease.record.handoff, true, 'failed release must persist handoff for next recovery');
  assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false, 'Host stays blocked until lease is released');

  const retry = await recoverPendingUpdate({ updateRoot, installDir: target, platform: 'win32' });
  assert.equal(retry, null, 'next recovery must self-clean the handed-off lease');
  assert.equal(existsSync(paths.leaseFile), false);
  const host = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(host.allowed, true);
  endHostHardwareOperation(paths, host.token);
});

test('update release diagnostics (item 280): rolled-back recovery (old tree and rollback script) reports leaseReleasePending with reason', async (t) => {
  const oldId = '1'.repeat(32);
  const newId = '2'.repeat(32);

  // Case A: target still at old installId -> alreadyOld rolled-back branch.
  const wsA = tempDir(t, 'update-release-rolled-back-old-');
  const srA = path.join(wsA, 'storage');
  const urA = path.join(srA, 'update');
  const targetA = path.join(wsA, 'install', 'app');
  const pathsA = updateActivityPaths(srA);
  makeFixtureTransaction(wsA, srA, targetA, { oldInstallId: oldId, newInstallId: newId });
  writeManagedTarget(targetA, { installId: oldId, version: '0.5.0' });
  const configA = directConfig(srA, { feedUrl: '', publicKey: '', channel: 'stable' });
  let injectedA = false;
  const resultA = await withPatchedFs(injectLeaseUnlinkEperm(pathsA, () => { injectedA = true; }), () => applyStagedUpdate({
    config: configA,
    installDir: targetA,
    idle: true,
    platform: 'win32',
  }));
  assert.equal(injectedA, true);
  assert.equal(resultA.ok, false, JSON.stringify(resultA));
  assert.equal(resultA.status, 'rolled-back', JSON.stringify(resultA));
  assert.equal(resultA.reason, 'update-recovered-old-tree', JSON.stringify(resultA));
  assert.equal(resultA.recovered, true);
  assert.equal(resultA.restored, true);
  assert.equal(resultA.leaseReleasePending, true, JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseHandoffPersisted, true, JSON.stringify(resultA));
  const statusA = JSON.parse(readFileSync(path.join(urA, 'status.json'), 'utf8'));
  assert.equal(statusA.status, 'rolled-back', JSON.stringify(statusA));
  assert.equal(statusA.leaseReleasePending, true, JSON.stringify(statusA));
  assert.equal(statusA.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(statusA));
  assert.equal(readUpdateActivityLease(pathsA).record.handoff, true);
  assert.equal(beginHostHardwareOperation(pathsA, 'serial.flash').allowed, false);
  assert.equal(await recoverPendingUpdate({ updateRoot: urA, installDir: targetA, platform: 'win32' }), null);
  assert.equal(existsSync(pathsA.leaseFile), false);
  const hostA = beginHostHardwareOperation(pathsA, 'serial.flash');
  assert.equal(hostA.allowed, true);
  endHostHardwareOperation(pathsA, hostA.token);

  // Case B: partial target restored by rollback script -> rolled-back branch after rollback.
  const wsB = tempDir(t, 'update-release-rolled-back-script-');
  const srB = path.join(wsB, 'storage');
  const urB = path.join(srB, 'update');
  const targetB = path.join(wsB, 'install', 'app');
  const pathsB = updateActivityPaths(srB);
  makeFixtureTransaction(wsB, srB, targetB, { oldInstallId: oldId, newInstallId: newId });
  mkdirSync(targetB, { recursive: true });
  const configB = directConfig(srB, { feedUrl: '', publicKey: '', channel: 'stable' });
  let injectedB = false;
  let rollbackCalls = 0;
  const resultB = await withPatchedFs(injectLeaseUnlinkEperm(pathsB, () => { injectedB = true; }), () => applyStagedUpdate({
    config: configB,
    installDir: targetB,
    idle: true,
    platform: 'win32',
    runPowerShell: ({ script }) => {
      assert.equal(path.basename(script).toLowerCase(), 'rollback.ps1');
      rollbackCalls += 1;
      writeManagedTarget(targetB, { installId: oldId, version: '0.5.0' });
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    },
  }));
  assert.equal(injectedB, true);
  assert.equal(rollbackCalls, 1);
  assert.equal(resultB.ok, false, JSON.stringify(resultB));
  assert.equal(resultB.status, 'rolled-back', JSON.stringify(resultB));
  assert.equal(resultB.reason, 'update-transaction-recovered', JSON.stringify(resultB));
  assert.equal(resultB.rollbackInvoked, true);
  assert.equal(resultB.restored, true);
  assert.equal(resultB.leaseReleasePending, true, JSON.stringify(resultB));
  assert.equal(resultB.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(resultB));
  assert.equal(resultB.leaseReleaseHandoffPersisted, true, JSON.stringify(resultB));
  const statusB = JSON.parse(readFileSync(path.join(urB, 'status.json'), 'utf8'));
  assert.equal(statusB.status, 'rolled-back', JSON.stringify(statusB));
  assert.equal(statusB.leaseReleasePending, true, JSON.stringify(statusB));
  assert.equal(statusB.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(statusB));
  assert.equal(readUpdateActivityLease(pathsB).record.handoff, true);
  assert.equal(beginHostHardwareOperation(pathsB, 'serial.flash').allowed, false);
  assert.equal(await recoverPendingUpdate({ updateRoot: urB, installDir: targetB, platform: 'win32' }), null);
  assert.equal(existsSync(pathsB.leaseFile), false);
  const hostB = beginHostHardwareOperation(pathsB, 'serial.flash');
  assert.equal(hostB.allowed, true);
  endHostHardwareOperation(pathsB, hostB.token);
});

test('update release diagnostics (item 280): apply finally preserves applied result/status and exposes leaseReleasePending', async (t) => {
  const env = await setupStagedApplyFixture(t, 'update-release-apply-');
  let injected = false;
  const result = await withPatchedFs(injectLeaseUnlinkEperm(env.paths, () => { injected = true; }), () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));

  assert.equal(injected, true);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.version, '0.6.0');
  assert.equal(result.previousVersion, '0.5.0');
  assert.equal(result.installId, env.newId);
  assert.equal(result.executed, true);
  assert.equal(result.recordPersisted, true);
  assert.equal(result.leaseReleasePending, true, JSON.stringify(result));
  assert.equal(result.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(result));
  assert.match(String(result.leaseReleaseDetail), /EPERM/);
  assert.equal(result.leaseReleaseHandoffPersisted, true, JSON.stringify(result));
  assert.equal(readFileSync(path.join(env.target, 'VERSION'), 'utf8').includes('version=0.6.0'), true, 'applied install tree must be preserved');
  const status = JSON.parse(readFileSync(path.join(env.updateRoot, 'status.json'), 'utf8'));
  assert.equal(status.status, 'applied', JSON.stringify(status));
  assert.equal(status.version, '0.6.0');
  assert.equal(status.leaseReleasePending, true, JSON.stringify(status));
  assert.equal(status.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(status));
  const lease = readUpdateActivityLease(env.paths);
  assert.equal(lease.active, true);
  assert.equal(lease.record.state, 'recovering');
  assert.equal(lease.record.handoff, true);
  assert.equal(beginHostHardwareOperation(env.paths, 'serial.flash').allowed, false);

  assert.equal(await recoverPendingUpdate({ updateRoot: env.updateRoot, installDir: env.target, platform: 'win32' }), null);
  assert.equal(existsSync(env.paths.leaseFile), false);
  const host = beginHostHardwareOperation(env.paths, 'serial.flash');
  assert.equal(host.allowed, true);
  endHostHardwareOperation(env.paths, host.token);
});

test('update release diagnostics (item 280): release and handoff persistence both failing keeps applied result with diagnostics and same-process recovery unblocks', async (t) => {
  const env = await setupStagedApplyFixture(t, 'update-release-apply-dual-fail-');
  let injectedUnlink = false;
  let injectedRename = false;
  let leaseRenames = 0;
  const result = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injectedUnlink && sameFsPath(targetPath, env.paths.leaseFile)) {
        injectedUnlink = true;
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
    wrap('renameSync', (orig, from, to) => {
      if (sameFsPath(to, env.paths.leaseFile)) {
        leaseRenames += 1;
        if (!injectedRename && leaseRenames >= 2) {
          injectedRename = true;
          const err = new Error('EPERM: operation not permitted, rename');
          err.code = 'EPERM';
          throw err;
        }
      }
      return orig(from, to);
    });
  }, () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));

  assert.equal(injectedUnlink, true);
  assert.equal(injectedRename, true, `must inject handoff persistence rename failure; renames=${leaseRenames}`);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.version, '0.6.0');
  assert.equal(result.executed, true);
  assert.equal(result.leaseReleasePending, true, JSON.stringify(result));
  assert.equal(result.leaseReleaseReason, 'update-lease-release-failed', JSON.stringify(result));
  assert.match(String(result.leaseReleaseDetail), /EPERM/);
  assert.equal(result.leaseReleaseHandoffPersisted, false, JSON.stringify(result));
  assert.notEqual(result.leaseReleaseHandoffReason, null);
  const status = JSON.parse(readFileSync(path.join(env.updateRoot, 'status.json'), 'utf8'));
  assert.equal(status.status, 'applied', JSON.stringify(status));
  assert.equal(status.leaseReleasePending, true, JSON.stringify(status));
  assert.equal(status.leaseReleaseHandoffPersisted, false, JSON.stringify(status));
  assert.equal(readFileSync(path.join(env.target, 'VERSION'), 'utf8').includes('version=0.6.0'), true);

  const blockedLease = readUpdateActivityLease(env.paths);
  assert.equal(blockedLease.active, true);
  assert.equal(blockedLease.record.state, 'applying', 'handoff persistence failure leaves disk state unchanged');
  assert.notEqual(blockedLease.record.handoff, true, 'handoff flag must not be persisted when rename failed');
  assert.equal(beginHostHardwareOperation(env.paths, 'serial.flash').allowed, false);

  // Same-process retry after transient faults clear must still recognize in-process handoff and self-clean.
  const retry = await recoverPendingUpdate({ updateRoot: env.updateRoot, installDir: env.target, platform: 'win32' });
  assert.equal(retry, null, 'same-process recovery must self-clean lease even when handoff persistence failed');
  assert.equal(existsSync(env.paths.leaseFile), false);
  const host = beginHostHardwareOperation(env.paths, 'serial.flash');
  assert.equal(host.allowed, true);
  endHostHardwareOperation(env.paths, host.token);
});

test('update release diagnostics (item 280 rework): apply persists applied terminal status before lease release and supplements pending diagnostics after', async (t) => {
  const env = await setupStagedApplyFixture(t, 'update-release-status-order-');
  let statusDuringRelease = null;
  let injected = false;
  const result = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injected && sameFsPath(targetPath, env.paths.leaseFile)) {
        injected = true;
        statusDuringRelease = JSON.parse(readFileSync(path.join(env.updateRoot, 'status.json'), 'utf8'));
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
  }, () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));

  assert.equal(injected, true);
  assert.notEqual(statusDuringRelease, null);
  assert.equal(statusDuringRelease.ok, true, JSON.stringify(statusDuringRelease));
  assert.equal(statusDuringRelease.status, 'applied', 'business terminal status must be durable before lease release');
  assert.equal(statusDuringRelease.version, '0.6.0', JSON.stringify(statusDuringRelease));
  assert.equal(statusDuringRelease.executed, true, JSON.stringify(statusDuringRelease));
  assert.notEqual(statusDuringRelease.leaseReleasePending, true, 'pending diagnostics are only known after release');
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.leaseReleasePending, true, JSON.stringify(result));
  assert.equal(result.leaseReleaseOutcome, 'pendingForCaller', JSON.stringify(result));
  const finalStatus = JSON.parse(readFileSync(path.join(env.updateRoot, 'status.json'), 'utf8'));
  assert.equal(finalStatus.status, 'applied', JSON.stringify(finalStatus));
  assert.equal(finalStatus.executed, true, JSON.stringify(finalStatus));
  assert.equal(finalStatus.leaseReleasePending, true, JSON.stringify(finalStatus));
  assert.equal(finalStatus.leaseReleaseOutcome, 'pendingForCaller', JSON.stringify(finalStatus));
});

test('update release diagnostics (item 280 rework): lease deleted despite release error reports confirmedAbsent and no pending', async (t) => {
  const env = await setupStagedApplyFixture(t, 'update-release-gone-');
  let injected = false;
  const result = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injected && sameFsPath(targetPath, env.paths.leaseFile)) {
        injected = true;
        orig(targetPath);
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
  }, () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));

  assert.equal(injected, true);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.leaseReleasePending, false, JSON.stringify(result));
  assert.equal(result.leaseReleaseOutcome, 'confirmedAbsent', JSON.stringify(result));
  assert.equal(result.leaseReleaseReason, undefined, JSON.stringify(result));
  const status = JSON.parse(readFileSync(path.join(env.updateRoot, 'status.json'), 'utf8'));
  assert.equal(status.status, 'applied', JSON.stringify(status));
  assert.equal(status.executed, true, JSON.stringify(status));
  assert.equal(status.leaseReleasePending, false, JSON.stringify(status));
  assert.equal(status.leaseReleaseOutcome, 'confirmedAbsent', JSON.stringify(status));
  assert.equal(existsSync(env.paths.leaseFile), false, 'lease file is actually gone');
  const host = beginHostHardwareOperation(env.paths, 'serial.flash');
  assert.equal(host.allowed, true, 'Host must not be blocked by a non-existent lease');
  endHostHardwareOperation(env.paths, host.token);
});

test('update release diagnostics (item 280 rework): lease replaced by successor reports lostToOtherOwner and preserves successor lease', async (t) => {
  const env = await setupStagedApplyFixture(t, 'update-release-successor-');
  const txPath = path.join(env.updateRoot, 'update-transaction.json');
  const successorOwnerId = 'successor-owner-id';
  let replaced = false;
  const result = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!replaced && sameFsPath(targetPath, txPath)) {
        try {
          orig(targetPath);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        writeFileSync(env.paths.leaseFile, `${JSON.stringify({
          schemaVersion: 1,
          product: 'Skylight',
          state: 'recovering',
          ownerId: successorOwnerId,
          pid: process.pid,
          target: env.target,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }, null, 2)}\n`, 'utf8');
        replaced = true;
        return undefined;
      }
      return orig(targetPath);
    });
  }, () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));

  assert.equal(replaced, true);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.leaseReleasePending, false, JSON.stringify(result));
  assert.equal(result.leaseReleaseOutcome, 'lostToOtherOwner', JSON.stringify(result));
  assert.equal(result.leaseReleaseLost, true, JSON.stringify(result));
  assert.equal(result.leaseReleaseReason, 'update-lease-lost', JSON.stringify(result));
  const status = JSON.parse(readFileSync(path.join(env.updateRoot, 'status.json'), 'utf8'));
  assert.equal(status.status, 'applied', JSON.stringify(status));
  assert.equal(status.leaseReleasePending, false, JSON.stringify(status));
  assert.equal(status.leaseReleaseOutcome, 'lostToOtherOwner', JSON.stringify(status));
  assert.equal(status.leaseReleaseLost, true, JSON.stringify(status));
  const lease = readUpdateActivityLease(env.paths);
  assert.equal(lease.active, true);
  assert.equal(lease.record.ownerId, successorOwnerId, 'successor lease must be preserved');
  assert.equal(lease.record.state, 'recovering');
  assert.notEqual(lease.record.handoff, true, 'old owner must not modify successor lease');
  assert.equal(beginHostHardwareOperation(env.paths, 'serial.flash').allowed, false, 'successor lease must remain protected');
});

test('update release diagnostics (item 280 rework): handoff short write is looped to a valid lease, while incomplete writes abort rename and recover same-process', async (t) => {
  // Case A: partial writeSync (half per call) is looped to completion; handoff persisted with valid JSON.
  const envA = await setupStagedApplyFixture(t, 'update-release-short-write-ok-');
  let shortWrites = 0;
  let injectedUnlinkA = false;
  const resultA = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injectedUnlinkA && sameFsPath(targetPath, envA.paths.leaseFile)) {
        injectedUnlinkA = true;
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
    wrap('writeSync', (orig, fd, buffer, offset, length) => {
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8');
      const off = Number.isInteger(offset) ? offset : 0;
      const len = Number.isInteger(length) ? length : buf.length - off;
      if (len > 1) {
        shortWrites += 1;
        return orig(fd, buf, off, Math.max(1, Math.floor(len / 2)));
      }
      return orig(fd, buf, off, len);
    });
  }, () => applyStagedUpdate({
    config: envA.config,
    installDir: envA.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(envA),
  }));

  assert.equal(injectedUnlinkA, true);
  assert.ok(shortWrites >= 2, `must exercise repeated short writes, got ${shortWrites}`);
  assert.equal(resultA.status, 'applied', JSON.stringify(resultA));
  assert.equal(resultA.leaseReleasePending, true, JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseHandoffPersisted, true, JSON.stringify(resultA));
  const leaseA = readUpdateActivityLease(envA.paths);
  assert.equal(leaseA.active, true);
  assert.equal(leaseA.reason, 'update-in-progress', 'handoff lease must be complete valid JSON');
  assert.notEqual(leaseA.record, null);
  assert.equal(leaseA.record.state, 'recovering');
  assert.equal(leaseA.record.handoff, true);

  // Case B: writeSync reports success without writing complete bytes -> post-write verification aborts rename;
  // engine reports handoff not persisted, old lease stays valid (not invalid), and same-process recovery unblocks.
  const envB = await setupStagedApplyFixture(t, 'update-release-short-write-fail-');
  let injectedUnlinkB = false;
  let injectedShortWriteB = false;
  let handedOffRenamesB = 0;
  const resultB = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injectedUnlinkB && sameFsPath(targetPath, envB.paths.leaseFile)) {
        injectedUnlinkB = true;
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
    wrap('writeSync', (orig, fd, buffer, offset, length) => {
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8');
      const off = Number.isInteger(offset) ? offset : 0;
      const len = Number.isInteger(length) ? length : buf.length - off;
      const text = buf.subarray(off, off + len).toString('utf8');
      if (!injectedShortWriteB && text.includes('"handoff": true')) {
        injectedShortWriteB = true;
        orig(fd, buf, off, Math.max(1, Math.floor(len / 2)));
        return len;
      }
      return orig(fd, buf, off, len);
    });
    wrap('renameSync', (orig, from, to) => {
      if (injectedShortWriteB && sameFsPath(to, envB.paths.leaseFile)) {
        handedOffRenamesB += 1;
      }
      return orig(from, to);
    });
  }, () => applyStagedUpdate({
    config: envB.config,
    installDir: envB.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(envB),
  }));

  assert.equal(injectedUnlinkB, true);
  assert.equal(injectedShortWriteB, true);
  assert.equal(handedOffRenamesB, 0, 'incomplete write must never be renamed onto the lease path');
  assert.equal(resultB.status, 'applied', JSON.stringify(resultB));
  assert.equal(resultB.leaseReleasePending, true, JSON.stringify(resultB));
  assert.equal(resultB.leaseReleaseHandoffPersisted, false, JSON.stringify(resultB));
  assert.equal(resultB.leaseReleaseHandoffReason, 'update-lease-write-failed', JSON.stringify(resultB));
  const statusB = JSON.parse(readFileSync(path.join(envB.updateRoot, 'status.json'), 'utf8'));
  assert.equal(statusB.status, 'applied', JSON.stringify(statusB));
  assert.equal(statusB.leaseReleaseHandoffPersisted, false, JSON.stringify(statusB));
  const leaseB = readUpdateActivityLease(envB.paths);
  assert.equal(leaseB.active, true);
  assert.equal(leaseB.reason, 'update-in-progress', 'previous applying lease must stay complete and valid');
  assert.equal(leaseB.record.state, 'applying');
  assert.notEqual(leaseB.record.handoff, true);
  const hostAfterFail = beginHostHardwareOperation(envB.paths, 'serial.flash');
  assert.equal(hostAfterFail.allowed, false);
  assert.equal(hostAfterFail.reason, 'update-in-progress', 'Host must not see update-lease-invalid');
  const retry = await recoverPendingUpdate({ updateRoot: envB.updateRoot, installDir: envB.target, platform: 'win32' });
  assert.equal(retry, null, 'same-process recovery must self-clean after in-process handoff fallback');
  assert.equal(existsSync(envB.paths.leaseFile), false);
  const hostB = beginHostHardwareOperation(envB.paths, 'serial.flash');
  assert.equal(hostB.allowed, true);
  endHostHardwareOperation(envB.paths, hostB.token);
});

test('update lease write (item 280 rework): partial writes complete, open rejection and post-write verification failure abort rename and keep prior lease valid', (t) => {
  const setup = (prefix) => {
    const workspace = tempDir(t, prefix);
    const paths = updateActivityPaths(path.join(workspace, 'storage'));
    const acquired = acquireUpdateActivityLease(paths, { state: 'applying' });
    assert.equal(acquired.ok, true, JSON.stringify(acquired));
    return { workspace, paths, ownerId: acquired.ownerId };
  };

  // Partial writes across multiple writeSync calls are looped to full content.
  {
    const { paths, ownerId } = setup('update-lease-pipe-partial-');
    let shortCalls = 0;
    const handoff = withPatchedFs((wrap) => {
      wrap('writeSync', (orig, fd, buffer, offset, length) => {
        const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8');
        const off = Number.isInteger(offset) ? offset : 0;
        const len = Number.isInteger(length) ? length : buf.length - off;
        if (len > 1) {
          shortCalls += 1;
          return orig(fd, buf, off, Math.max(1, Math.floor(len / 2)));
        }
        return orig(fd, buf, off, len);
      });
    }, () => handoffUpdateActivityLease(paths, 'recovering', {}, { ownerId }));
    assert.ok(shortCalls >= 2, `must observe repeated short writes, got ${shortCalls}`);
    assert.equal(handoff.persisted, true, JSON.stringify(handoff));
    const lease = readUpdateActivityLease(paths);
    assert.equal(lease.active, true);
    assert.equal(lease.reason, 'update-in-progress');
    assert.equal(lease.record.handoff, true);
    assert.equal(lease.record.state, 'recovering');
    assert.equal(releaseUpdateActivityLease(paths, { ownerId }).released, true);
  }

  const failureVariants = ['open-rejected', 'write-zero', 'post-write-mismatch'];
  for (const variant of failureVariants) {
    const { paths, ownerId } = setup(`update-lease-pipe-${variant}-`);
    const beforeText = readFileSync(paths.leaseFile, 'utf8');
    let injected = false;
    let renameAttempts = 0;
    const handoff = withPatchedFs((wrap) => {
      if (variant === 'open-rejected') {
        wrap('openSync', (orig, targetPath, ...rest) => {
          if (!injected && path.basename(String(targetPath)).startsWith('activity-lease.json.tmp-')) {
            injected = true;
            const err = new Error('EACCES: permission denied, open');
            err.code = 'EACCES';
            throw err;
          }
          return orig(targetPath, ...rest);
        });
      } else {
        wrap('writeSync', (orig, fd, buffer, offset, length) => {
          const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8');
          const off = Number.isInteger(offset) ? offset : 0;
          const len = Number.isInteger(length) ? length : buf.length - off;
          const text = buf.subarray(off, off + len).toString('utf8');
          if (!injected && text.includes('"handoff": true')) {
            injected = true;
            if (variant === 'write-zero') return 0;
            orig(fd, buf, off, Math.max(1, Math.floor(len / 2)));
            return len;
          }
          return orig(fd, buf, off, len);
        });
      }
      wrap('renameSync', (orig, from, to) => {
        if (!injected || sameFsPath(to, paths.leaseFile)) {
          if (injected && sameFsPath(to, paths.leaseFile)) renameAttempts += 1;
        }
        return orig(from, to);
      });
    }, () => handoffUpdateActivityLease(paths, 'recovering', {}, { ownerId }));
    assert.equal(injected, true, `${variant}: injection must fire`);
    assert.equal(renameAttempts, 0, `${variant}: incomplete content must not be renamed onto lease path`);
    assert.equal(handoff.persisted, false, `${variant}: ${JSON.stringify(handoff)}`);
    assert.equal(handoff.reason, 'write-failed', `${variant}: ${JSON.stringify(handoff)}`);
    assert.equal(readFileSync(paths.leaseFile, 'utf8'), beforeText, `${variant}: prior valid lease must stay untouched`);
    const lease = readUpdateActivityLease(paths);
    assert.equal(lease.active, true);
    assert.equal(lease.reason, 'update-in-progress', `${variant}: lease must not become invalid`);
    assert.equal(lease.record.state, 'applying');
    assert.notEqual(lease.record.handoff, true);
    const leftovers = readdirSync(paths.directory).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(leftovers, [], `${variant}: failed temp file must be cleaned up`);
    assert.equal(releaseUpdateActivityLease(paths, { ownerId }).released, true);
  }
});

test('update release diagnostics (item 280 re-review): lease swapped or removed before handoff lock reports lost/absent without pending', async (t) => {
  const oldId = '1'.repeat(32);
  const newId = '2'.repeat(32);

  // Case A: after release failure, another owner replaces lease before handoff lock is acquired.
  const envA = await setupStagedApplyFixture(t, 'update-release-handoff-swap-');
  const successorOwnerId = 'successor-before-handoff';
  let unlinkInjectedA = false;
  let releaseFailedA = false;
  let swappedA = false;
  const resultA = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!unlinkInjectedA && sameFsPath(targetPath, envA.paths.leaseFile)) {
        unlinkInjectedA = true;
        releaseFailedA = true;
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
    wrap('renameSync', (orig, from, to) => {
      if (releaseFailedA && !swappedA && sameFsPath(to, envA.paths.lockDir)) {
        swappedA = true;
        writeFileSync(envA.paths.leaseFile, `${JSON.stringify({
          schemaVersion: 1,
          product: 'Skylight',
          state: 'recovering',
          ownerId: successorOwnerId,
          pid: process.pid,
          target: envA.target,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }, null, 2)}\n`, 'utf8');
      }
      return orig(from, to);
    });
  }, () => applyStagedUpdate({
    config: envA.config,
    installDir: envA.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(envA),
  }));

  assert.equal(unlinkInjectedA, true);
  assert.equal(swappedA, true, 'must swap lease after release failure before handoff lock publish');
  assert.equal(resultA.status, 'applied', JSON.stringify(resultA));
  assert.equal(resultA.executed, true);
  assert.equal(resultA.leaseReleasePending, false, JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseOutcome, 'lostToOtherOwner', JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseLost, true, JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseReason, 'update-lease-lost', JSON.stringify(resultA));
  const statusA = JSON.parse(readFileSync(path.join(envA.updateRoot, 'status.json'), 'utf8'));
  assert.equal(statusA.status, 'applied', JSON.stringify(statusA));
  assert.equal(statusA.leaseReleasePending, false, JSON.stringify(statusA));
  assert.equal(statusA.leaseReleaseOutcome, 'lostToOtherOwner', JSON.stringify(statusA));
  const leaseA = readUpdateActivityLease(envA.paths);
  assert.equal(leaseA.active, true);
  assert.equal(leaseA.record.ownerId, successorOwnerId, 'successor lease must remain untouched');
  assert.equal(leaseA.record.state, 'recovering');
  assert.notEqual(leaseA.record.handoff, true, 'failed old owner must not mark successor handoff');
  assert.equal(beginHostHardwareOperation(envA.paths, 'serial.flash').allowed, false);

  // Case B: lease disappears after release failure before handoff lock read.
  const envB = await setupStagedApplyFixture(t, 'update-release-handoff-absent-');
  let unlinkInjectedB = false;
  let releaseFailedB = false;
  let removedB = false;
  const resultB = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!unlinkInjectedB && sameFsPath(targetPath, envB.paths.leaseFile)) {
        unlinkInjectedB = true;
        releaseFailedB = true;
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
    wrap('renameSync', (orig, from, to) => {
      if (releaseFailedB && !removedB && sameFsPath(to, envB.paths.lockDir)) {
        removedB = true;
        unlinkSync(envB.paths.leaseFile);
      }
      return orig(from, to);
    });
  }, () => applyStagedUpdate({
    config: envB.config,
    installDir: envB.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(envB),
  }));

  assert.equal(unlinkInjectedB, true);
  assert.equal(removedB, true, 'must remove lease after release failure before handoff lock publish');
  assert.equal(resultB.status, 'applied', JSON.stringify(resultB));
  assert.equal(resultB.leaseReleasePending, false, JSON.stringify(resultB));
  assert.equal(resultB.leaseReleaseOutcome, 'confirmedAbsent', JSON.stringify(resultB));
  assert.equal(resultB.leaseReleaseReason, undefined, JSON.stringify(resultB));
  const statusB = JSON.parse(readFileSync(path.join(envB.updateRoot, 'status.json'), 'utf8'));
  assert.equal(statusB.status, 'applied', JSON.stringify(statusB));
  assert.equal(statusB.leaseReleasePending, false, JSON.stringify(statusB));
  assert.equal(statusB.leaseReleaseOutcome, 'confirmedAbsent', JSON.stringify(statusB));
  assert.equal(existsSync(envB.paths.leaseFile), false);
  const hostB = beginHostHardwareOperation(envB.paths, 'serial.flash');
  assert.equal(hostB.allowed, true);
  endHostHardwareOperation(envB.paths, hostB.token);
});

test('update release diagnostics (item 280 re-review): release recheck read failure is unconfirmed not lost, and readable retry self-cleans only matching operation lease', async (t) => {
  // Case A: unlink fails EPERM, then handoff lock read of lease fails once with EACCES.
  const envA = await setupStagedApplyFixture(t, 'update-release-read-eacces-');
  let injectedUnlinkA = false;
  let releaseFailedA = false;
  let recheckReadFailedA = false;
  const resultA = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injectedUnlinkA && sameFsPath(targetPath, envA.paths.leaseFile)) {
        injectedUnlinkA = true;
        releaseFailedA = true;
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
    wrap('readFileSync', (orig, targetPath, ...rest) => {
      if (releaseFailedA && !recheckReadFailedA
        && sameFsPath(targetPath, envA.paths.leaseFile)
        && existsSync(envA.paths.leaseFile)) {
        recheckReadFailedA = true;
        const err = new Error('EACCES: permission denied, open');
        err.code = 'EACCES';
        throw err;
      }
      return orig(targetPath, ...rest);
    });
  }, () => applyStagedUpdate({
    config: envA.config,
    installDir: envA.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(envA),
  }));

  assert.equal(injectedUnlinkA, true);
  assert.equal(recheckReadFailedA, true, 'must fail the post-release-failure recheck read once');
  assert.equal(resultA.status, 'applied', JSON.stringify(resultA));
  assert.equal(resultA.executed, true);
  assert.equal(resultA.leaseReleasePending, false, JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseOutcome, 'ownershipUnconfirmed', JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseUnconfirmed, true, JSON.stringify(resultA));
  assert.equal(resultA.leaseReleaseReason, 'update-lease-unreadable', JSON.stringify(resultA));
  const statusA = JSON.parse(readFileSync(path.join(envA.updateRoot, 'status.json'), 'utf8'));
  assert.equal(statusA.status, 'applied', JSON.stringify(statusA));
  assert.equal(statusA.leaseReleaseOutcome, 'ownershipUnconfirmed', JSON.stringify(statusA));
  const blockedA = beginHostHardwareOperation(envA.paths, 'serial.flash');
  assert.equal(blockedA.allowed, false, 'unreadable recheck must keep fail-closed block');
  assert.equal(blockedA.reason, 'update-in-progress');
  const leaseBeforeRetryA = readUpdateActivityLease(envA.paths);
  assert.equal(leaseBeforeRetryA.record.ownerId.length > 0, true);
  // Reads recover: same-process recovery verifies ownerId/pid/target matches this operation and self-cleans.
  assert.equal(await recoverPendingUpdate({ updateRoot: envA.updateRoot, installDir: envA.target, platform: 'win32' }), null);
  assert.equal(existsSync(envA.paths.leaseFile), false, 'verified legacy lease must self-clean after reads recover');
  const hostA = beginHostHardwareOperation(envA.paths, 'serial.flash');
  assert.equal(hostA.allowed, true);
  endHostHardwareOperation(envA.paths, hostA.token);

  // Case B: first two lease reads after transaction removal fail EACCES; later readable cleanup must clear.
  const envB = await setupStagedApplyFixture(t, 'update-release-read-twice-');
  const txPathB = path.join(envB.updateRoot, 'update-transaction.json');
  let txRemovedB = false;
  let leaseReadsB = 0;
  const resultB = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!txRemovedB && sameFsPath(targetPath, txPathB)) {
        txRemovedB = true;
      }
      return orig(targetPath);
    });
    wrap('readFileSync', (orig, targetPath, ...rest) => {
      if (txRemovedB && sameFsPath(targetPath, envB.paths.leaseFile) && existsSync(envB.paths.leaseFile)) {
        leaseReadsB += 1;
        if (leaseReadsB <= 2) {
          const err = new Error('EACCES: permission denied, open');
          err.code = 'EACCES';
          throw err;
        }
      }
      return orig(targetPath, ...rest);
    });
  }, () => applyStagedUpdate({
    config: envB.config,
    installDir: envB.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(envB),
  }));

  assert.equal(txRemovedB, true);
  assert.equal(leaseReadsB, 2, 'must exercise both pre-handoff read failures after transaction removal');
  assert.equal(resultB.status, 'applied', JSON.stringify(resultB));
  assert.equal(resultB.leaseReleasePending, false, JSON.stringify(resultB));
  assert.equal(resultB.leaseReleaseOutcome, 'ownershipUnconfirmed', JSON.stringify(resultB));
  assert.equal(resultB.leaseReleaseUnconfirmed, true, JSON.stringify(resultB));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(await recoverPendingUpdate({ updateRoot: envB.updateRoot, installDir: envB.target, platform: 'win32' }), null);
  }
  assert.equal(existsSync(envB.paths.leaseFile), false, 'readable retry must self-clean verified operation lease');
  const hostB = beginHostHardwareOperation(envB.paths, 'serial.flash');
  assert.equal(hostB.allowed, true);
  endHostHardwareOperation(envB.paths, hostB.token);
});

test('update release diagnostics (item 280 re-review): corrupt lease record is unconfirmed (not lost), keeps block and is not treated as absent', async (t) => {
  const env = await setupStagedApplyFixture(t, 'update-release-corrupt-');
  const txPath = path.join(env.updateRoot, 'update-transaction.json');
  let corrupted = false;
  const result = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!corrupted && sameFsPath(targetPath, txPath)) {
        corrupted = true;
        writeFileSync(env.paths.leaseFile, '{not-valid-json', 'utf8');
      }
      return orig(targetPath);
    });
  }, () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));

  assert.equal(corrupted, true);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.leaseReleasePending, false, JSON.stringify(result));
  assert.equal(result.leaseReleaseOutcome, 'ownershipUnconfirmed', JSON.stringify(result));
  assert.equal(result.leaseReleaseUnconfirmed, true, JSON.stringify(result));
  assert.equal(result.leaseReleaseReason, 'update-lease-invalid', JSON.stringify(result));
  const status = JSON.parse(readFileSync(path.join(env.updateRoot, 'status.json'), 'utf8'));
  assert.equal(status.status, 'applied', JSON.stringify(status));
  assert.equal(status.leaseReleaseOutcome, 'ownershipUnconfirmed', JSON.stringify(status));
  assert.equal(readFileSync(env.paths.leaseFile, 'utf8'), '{not-valid-json', 'corrupt lease must not be touched');
  const blocked = beginHostHardwareOperation(env.paths, 'serial.flash');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'update-lease-invalid');
  assert.equal(await recoverPendingUpdate({ updateRoot: env.updateRoot, installDir: env.target, platform: 'win32' }), null);
  assert.equal(readFileSync(env.paths.leaseFile, 'utf8'), '{not-valid-json', 'unconfirmed corrupt lease must stay fail-closed');
});

test('update release diagnostics (item 280 re-review): pending release owner registry never takes over a new owner lease', async (t) => {
  const env = await setupStagedApplyFixture(t, 'update-release-isolation-');
  const txPath = path.join(env.updateRoot, 'update-transaction.json');
  let txRemoved = false;
  let leaseReads = 0;
  const result = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!txRemoved && sameFsPath(targetPath, txPath)) {
        txRemoved = true;
      }
      return orig(targetPath);
    });
    wrap('readFileSync', (orig, targetPath, ...rest) => {
      if (txRemoved && sameFsPath(targetPath, env.paths.leaseFile) && existsSync(env.paths.leaseFile)) {
        leaseReads += 1;
        if (leaseReads <= 2) {
          const err = new Error('EACCES: permission denied, open');
          err.code = 'EACCES';
          throw err;
        }
      }
      return orig(targetPath, ...rest);
    });
  }, () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));
  assert.equal(txRemoved, true);
  assert.equal(leaseReads, 2);
  assert.equal(result.leaseReleaseOutcome, 'ownershipUnconfirmed', JSON.stringify(result));
  assert.equal(existsSync(env.paths.leaseFile), true, 'operation lease remains after unconfirmed release');

  const newOwnerId = 'new-owner-isolation';
  writeFileSync(env.paths.leaseFile, `${JSON.stringify({
    schemaVersion: 1,
    product: 'Skylight',
    state: 'applying',
    ownerId: newOwnerId,
    pid: process.pid,
    target: env.target,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8');
  const beforeText = readFileSync(env.paths.leaseFile, 'utf8');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(await recoverPendingUpdate({ updateRoot: env.updateRoot, installDir: env.target, platform: 'win32' }), null);
  }
  assert.equal(readFileSync(env.paths.leaseFile, 'utf8'), beforeText, 'recovery must preserve unrelated new owner lease');
  const blocked = beginHostHardwareOperation(env.paths, 'serial.flash');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'update-in-progress');
  assert.equal(readUpdateActivityLease(env.paths).record.ownerId, newOwnerId);
  assert.equal(releaseUpdateActivityLease(env.paths, { ownerId: newOwnerId }).released, true);
});

test('update recovery crash-after-tx (P2-2) and stale stage sweep (P3): dead non-handoff orphan lease self-cleans while unknown/alive probes stay blocked', async (t) => {
  const workspace = tempDir(t, 'update-crash-after-tx-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const target = path.join(workspace, 'install', 'app');
  const paths = updateActivityPaths(storageRoot);
  // Target is already at oldInstallId so recoverPendingUpdate takes the alreadyOld path.
  writeManagedTarget(target, { installId: '1'.repeat(32), version: '0.5.0' });
  const { txPath } = makeFixtureTransaction(workspace, storageRoot, target, {
    oldInstallId: '1'.repeat(32),
    newInstallId: '2'.repeat(32),
  });

  // Spawn a real child process that runs recoverPendingUpdate and exits(86) right after removeTransaction,
  // right before unlinkSync(activity-lease.json).
  const engineUrl = pathToFileURL(path.join(ROOT, 'app', 'update', 'engine.mjs')).href;
  const crashScript = [
    'import fs from "node:fs";',
    'import { createRequire, syncBuiltinESMExports } from "node:module";',
    'import path from "node:path";',
    'const [storageRoot, target] = process.argv.slice(1);',
    CHILD_CANONICAL_PATH_SRC,
    'const leaseFile = canonicalFsPath(path.resolve(storageRoot, "update", "activity-lease.json"));',
    'const req = createRequire(import.meta.url);',
    'const cjsFs = req("node:fs");',
    'const origUnlink = cjsFs.unlinkSync;',
    'cjsFs.unlinkSync = (p) => {',
    '  if (canonicalFsPath(p) === leaseFile) process.exit(86);',
    '  return origUnlink(p);',
    '};',
    'syncBuiltinESMExports();',
    `const { recoverPendingUpdate } = await import(${JSON.stringify(engineUrl)});`,
    'await recoverPendingUpdate({ updateRoot: path.join(storageRoot, "update"), installDir: target, platform: "win32" });',
  ].join('\n');

  const crashProc = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', crashScript, storageRoot, target],
    { encoding: 'utf8' },
  );
  assert.equal(crashProc.status, 86, `expected injected crash exit 86, got ${crashProc.status}: ${crashProc.stderr}`);
  assert.equal(existsSync(txPath), false, 'tx was removed before crash');
  assert.equal(existsSync(paths.leaseFile), true, 'orphan non-handoff lease left behind after crash');
  const orphan = readUpdateActivityLease(paths);
  assert.equal(orphan.active, true);
  assert.equal(orphan.record.state, 'recovering');
  assert.notEqual(orphan.record.handoff, true);
  assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false, 'Host blocked while orphan lease exists');

  // Negative guards: non-false / unknown / throwing PID probes must NOT clean the orphan lease.
  for (const probeValue of [null, undefined, true, 0, '']) {
    const blocked = await recoverPendingUpdate({
      updateRoot,
      installDir: target,
      platform: 'win32',
      isProcessAlive: () => probeValue,
    });
    assert.equal(blocked, null);
    assert.equal(existsSync(paths.leaseFile), true, `probe returning ${String(probeValue)} must not clean orphan lease`);
  }
  const throwingBlocked = await recoverPendingUpdate({
    updateRoot,
    installDir: target,
    platform: 'win32',
    isProcessAlive: () => { throw new Error('probe-error'); },
  });
  assert.equal(throwingBlocked, null);
  assert.equal(existsSync(paths.leaseFile), true, 'throwing PID probe must not clean orphan lease');

  // Default real PID probe confirms crashed child exited (ESRCH -> strict false) and atomically self-cleans orphan lease.
  const cleaned = await recoverPendingUpdate({ updateRoot, installDir: target, platform: 'win32' });
  assert.equal(cleaned, null);
  assert.equal(existsSync(paths.leaseFile), false, 'dead-owner orphan lease must be self-cleaned');
  const hostAfter = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(hostAfter.allowed, true, 'Host must be unblocked after dead-owner orphan lease self-cleans');
  endHostHardwareOperation(paths, hostAfter.token);

  // Also verify dead-owner applying orphan lease (crash after removeTransaction in applyStagedUpdate) self-cleans.
  const deadApplyHolder = await spawnLeaseHolder(t, storageRoot);
  assert.equal(deadApplyHolder.ready.ok, true);
  // Stamp target onto the dead applying lease (as applyStagedUpdate does) before killing holder.
  const deadApplyRecord = readUpdateActivityLease(paths).record;
  writeFileSync(paths.leaseFile, `${JSON.stringify({ ...deadApplyRecord, target }, null, 2)}\n`, 'utf8');
  await deadApplyHolder.stop();
  const cleanedApply = await recoverPendingUpdate({ updateRoot, installDir: target, platform: 'win32' });
  assert.equal(cleanedApply, null);
  assert.equal(existsSync(paths.leaseFile), false, 'dead applying orphan lease must be self-cleaned');

  // P3: stale abandoned .stage-<deadPid>-<seq>-<uuid> dirs are swept after age > UPDATE_LEASE_STALE_LOCK_MS,
  // while live-PID stage dirs, junctions, symlinks, arbitrary files, and stat->unlink swapped junctions are NEVER unlinked.
  const deadToken1 = `${deadApplyHolder.pid}-99-11111111-1111-4111-8111-111111111111`;
  const deadToken2 = `${deadApplyHolder.pid}-100-22222222-2222-4222-8222-222222222222`;
  const liveToken = `${process.pid}-101-33333333-3333-4333-8333-333333333333`;
  const deadStageWithFile = path.join(updateRoot, `.activity-lease.json.lock.stage-${deadToken1}`);
  const deadStageEmpty = path.join(updateRoot, `.activity-lease.json.lock.stage-${deadToken2}`);
  const liveStageOld = path.join(updateRoot, `.activity-lease.json.lock.stage-${liveToken}`);
  mkdirSync(deadStageWithFile, { recursive: true });
  writeFileSync(
    path.join(deadStageWithFile, `owner-${deadToken1}.json`),
    JSON.stringify({ pid: deadApplyHolder.pid, lockToken: deadToken1 }),
  );
  mkdirSync(deadStageEmpty, { recursive: true });
  mkdirSync(liveStageOld, { recursive: true });
  const oldTime = new Date(Date.now() - 10_000);
  for (const dir of [deadStageWithFile, deadStageEmpty, liveStageOld]) {
    utimesSync(dir, oldTime, oldTime);
  }
  const trigger = acquireUpdateActivityLease(paths, { state: 'applying', target });
  assert.equal(trigger.ok, true);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: trigger.ownerId }).released, true);
  assert.equal(existsSync(deadStageWithFile), false, 'expired dead-PID stage dir with exact owner file must be swept');
  assert.equal(existsSync(deadStageEmpty), false, 'expired dead-PID empty stage dir must be swept');
  assert.equal(existsSync(liveStageOld), true, 'live-PID stage dir must never be swept even when aged >5s');
  rmSync(liveStageOld, { recursive: true, force: true });

  // P1 security guard 1: Windows junction (or POSIX dir symlink) named like a dead stage dir pointing to an outside victim dir
  // must NEVER be followed or have any victim files deleted.
  const victimDir = path.join(workspace, 'outside-victim');
  mkdirSync(victimDir, { recursive: true });
  const junctionToken = `${deadApplyHolder.pid}-77-44444444-4444-4444-8444-444444444444`;
  const victimSentinel = path.join(victimDir, 'sentinel.txt');
  const victimMatchingOwner = path.join(victimDir, `owner-${junctionToken}.json`);
  writeFileSync(victimSentinel, 'keep-outside-file', 'utf8');
  writeFileSync(victimMatchingOwner, JSON.stringify({ pid: deadApplyHolder.pid, lockToken: junctionToken }), 'utf8');
  utimesSync(victimDir, oldTime, oldTime);

  const junctionStagePath = path.join(updateRoot, `.activity-lease.json.lock.stage-${junctionToken}`);
  symlinkSync(victimDir, junctionStagePath, process.platform === 'win32' ? 'junction' : 'dir');

  // P1 security guard 2: real dead stage dir containing arbitrary/extra files must NOT unlink anything.
  const extraToken = `${deadApplyHolder.pid}-78-55555555-5555-4555-8555-555555555555`;
  const extraStageDir = path.join(updateRoot, `.activity-lease.json.lock.stage-${extraToken}`);
  mkdirSync(extraStageDir, { recursive: true });
  const extraSentinel = path.join(extraStageDir, 'sentinel.txt');
  const extraOwner = path.join(extraStageDir, `owner-${extraToken}.json`);
  writeFileSync(extraSentinel, 'do-not-delete', 'utf8');
  writeFileSync(extraOwner, JSON.stringify({ pid: deadApplyHolder.pid, lockToken: extraToken }), 'utf8');
  utimesSync(extraStageDir, oldTime, oldTime);

  // P1 security guard 3: non-matching directory name / non-v4 UUID must NOT be swept.
  const oddStageDir = path.join(updateRoot, `.activity-lease.json.lock.stage-${deadApplyHolder.pid}-79-not-a-uuid`);
  mkdirSync(oddStageDir, { recursive: true });
  const oddFile = path.join(oddStageDir, 'anything.txt');
  writeFileSync(oddFile, 'keep-me', 'utf8');
  utimesSync(oddStageDir, oldTime, oldTime);

  const nonV4Token = `${deadApplyHolder.pid}-79-55555555-5555-1555-8555-555555555555`;
  const nonV4StageDir = path.join(updateRoot, `.activity-lease.json.lock.stage-${nonV4Token}`);
  mkdirSync(nonV4StageDir, { recursive: true });
  const nonV4Owner = path.join(nonV4StageDir, `owner-${nonV4Token}.json`);
  writeFileSync(nonV4Owner, JSON.stringify({ pid: deadApplyHolder.pid, lockToken: nonV4Token }), 'utf8');
  utimesSync(nonV4StageDir, oldTime, oldTime);

  // P1 security guard 4 (when OS permits file/dir symlinks): symlinked owner file inside a real dead stage dir
  // pointing outside must NOT be unlinked, and dir symlink must NOT be followed.
  let fileSymlinkStageDir = null;
  let fileSymlinkVictim = null;
  const symToken = `${deadApplyHolder.pid}-80-66666666-6666-4666-8666-666666666666`;
  try {
    fileSymlinkVictim = path.join(workspace, 'symlink-victim.txt');
    writeFileSync(fileSymlinkVictim, JSON.stringify({ pid: deadApplyHolder.pid, lockToken: symToken }), 'utf8');
    fileSymlinkStageDir = path.join(updateRoot, `.activity-lease.json.lock.stage-${symToken}`);
    mkdirSync(fileSymlinkStageDir, { recursive: true });
    symlinkSync(fileSymlinkVictim, path.join(fileSymlinkStageDir, `owner-${symToken}.json`), 'file');
    utimesSync(fileSymlinkStageDir, oldTime, oldTime);
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
    if (fileSymlinkStageDir) rmSync(fileSymlinkStageDir, { recursive: true, force: true });
    fileSymlinkStageDir = null;
  }

  const triggerSec = acquireUpdateActivityLease(paths, { state: 'applying', target });
  assert.equal(triggerSec.ok, true);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: triggerSec.ownerId }).released, true);

  assert.equal(lstatSync(junctionStagePath).isSymbolicLink(), true, 'junction/symlink stage entry must remain untouched');
  assert.equal(existsSync(victimSentinel), true, 'victim sentinel.txt must survive junction sweep attempt');
  assert.equal(existsSync(victimMatchingOwner), true, 'victim matching owner file must survive junction sweep attempt');
  assert.equal(existsSync(extraSentinel), true, 'extra sentinel file in stage dir must not be unlinked');
  assert.equal(existsSync(extraOwner), true, 'stage dir with extra files must be skipped completely');
  assert.equal(existsSync(oddFile), true, 'non-UUID stage dir must be skipped completely');
  assert.equal(existsSync(nonV4Owner), true, 'non-v4 UUID stage dir must be skipped completely');
  if (fileSymlinkStageDir !== null) {
    assert.equal(existsSync(fileSymlinkVictim), true, 'file symlink target outside update dir must survive');
    assert.equal(lstatSync(path.join(fileSymlinkStageDir, `owner-${symToken}.json`)).isSymbolicLink(), true);
  }

  // P1-1 race guard: swapping lockDir to a junction to outside victim right after readdirSync in tryEvictStaleLock
  // must NEVER delete victim/secret.txt (handle-based final-path & dir-handle verification rejects it).
  const evictWs = tempDir(t, 'update-evict-swap-');
  const evictPaths = updateActivityPaths(path.join(evictWs, 'storage'));
  const evictVictim = path.join(evictWs, 'evict-victim');
  const evictSaved = path.join(evictWs, 'saved-lock');
  mkdirSync(evictVictim, { recursive: true });
  const evictVictimSecret = path.join(evictVictim, 'secret.txt');
  writeFileSync(evictVictimSecret, 'keep-evict-victim', 'utf8');
  utimesSync(evictVictimSecret, oldTime, oldTime);
  mkdirSync(evictPaths.lockDir, { recursive: true });
  const evictLockSecret = path.join(evictPaths.lockDir, 'secret.txt');
  writeFileSync(evictLockSecret, 'stale-lock-entry', 'utf8');
  utimesSync(evictLockSecret, oldTime, oldTime);
  utimesSync(evictPaths.lockDir, oldTime, oldTime);

  let evictSwapped = false;
  assert.throws(
    () => withPatchedFs((wrap) => {
      wrap('readdirSync', (orig, dirPath, ...rest) => {
        const res = orig(dirPath, ...rest);
        if (!evictSwapped && sameFsPath(dirPath, evictPaths.lockDir)) {
          evictSwapped = true;
          renameSync(evictPaths.lockDir, evictSaved);
          symlinkSync(evictVictim, evictPaths.lockDir, process.platform === 'win32' ? 'junction' : 'dir');
        }
        return res;
      });
    }, () => acquireUpdateActivityLease(evictPaths, { state: 'applying', target })),
    (error) => error?.code === 'update-lease-lock-busy',
  );
  assert.equal(evictSwapped, true, 'must inject lockDir junction swap during tryEvictStaleLock');
  assert.equal(existsSync(evictVictimSecret), true, 'victim secret.txt must survive tryEvictStaleLock junction swap');
  assert.equal(existsSync(path.join(evictSaved, 'secret.txt')), true);
  try { unlinkSync(evictPaths.lockDir); } catch {
    try { rmdirSync(evictPaths.lockDir); } catch { /* ignore */ }
  }

  // P1-2 race guard: attempting to swap stageDir to a junction right after readdirSync during sweepStaleStagedLockDirs
  // is blocked on Windows by the pinned non-share-delete dir handle (and rejected by handle verification everywhere).
  const raceVictim = path.join(workspace, 'race-victim');
  mkdirSync(raceVictim, { recursive: true });
  const raceToken = `${deadApplyHolder.pid}-81-77777777-7777-4777-8777-777777777777`;
  const raceVictimOwner = path.join(raceVictim, `owner-${raceToken}.json`);
  const raceVictimSentinel = path.join(raceVictim, 'sentinel.txt');
  writeFileSync(raceVictimOwner, JSON.stringify({ pid: deadApplyHolder.pid, lockToken: raceToken }), 'utf8');
  writeFileSync(raceVictimSentinel, 'must-not-be-deleted', 'utf8');

  const raceStageDir = path.join(updateRoot, `.activity-lease.json.lock.stage-${raceToken}`);
  mkdirSync(raceStageDir, { recursive: true });
  writeFileSync(
    path.join(raceStageDir, `owner-${raceToken}.json`),
    JSON.stringify({ pid: deadApplyHolder.pid, lockToken: raceToken }),
    'utf8',
  );
  utimesSync(raceStageDir, oldTime, oldTime);

  let raceSwapAttempted = false;
  let raceSwapBlockedCode = null;
  withPatchedFs((wrap) => {
    wrap('readdirSync', (orig, dirPath, ...rest) => {
      const res = orig(dirPath, ...rest);
      if (!raceSwapAttempted && sameFsPath(dirPath, raceStageDir)) {
        raceSwapAttempted = true;
        try {
          renameSync(raceStageDir, path.join(workspace, 'moved-race-stage'));
          symlinkSync(raceVictim, raceStageDir, process.platform === 'win32' ? 'junction' : 'dir');
        } catch (error) {
          raceSwapBlockedCode = error?.code ?? 'blocked';
        }
      }
      return res;
    });
  }, () => {
    const triggerRace = acquireUpdateActivityLease(paths, { state: 'applying', target });
    assert.equal(triggerRace.ok, true);
    assert.equal(releaseUpdateActivityLease(paths, { ownerId: triggerRace.ownerId }).released, true);
  });

  assert.equal(raceSwapAttempted, true, 'must attempt stageDir swap during sweepStaleStagedLockDirs');
  if (process.platform === 'win32') {
    assert.ok(raceSwapBlockedCode !== null, 'Windows pinned dir handle without FILE_SHARE_DELETE must block stageDir swap');
  }
  assert.equal(existsSync(raceVictimSentinel), true, 'race victim sentinel must survive sweep swap attempt');
  assert.equal(existsSync(raceVictimOwner), true, 'race victim matching owner file must survive sweep swap attempt');

  // P2-2 race guard: cleanupStagedLockDir on failed acquireLock must NEVER follow a junction or mismatched dir identity.
  const cleanWs = tempDir(t, 'update-cleanup-stage-swap-');
  const cleanPaths = updateActivityPaths(path.join(cleanWs, 'storage'));
  const cleanVictim = path.join(cleanWs, 'clean-victim');
  mkdirSync(cleanVictim, { recursive: true });
  const cleanVictimSentinel = path.join(cleanVictim, 'sentinel.txt');
  writeFileSync(cleanVictimSentinel, 'keep-clean-victim', 'utf8');
  let capturedVictimOwner = null;
  let swappedOwnStage = false;
  let ownStagePath = null;
  assert.throws(
    () => withPatchedFs((wrap) => {
      wrap('renameSync', (orig, from, to) => {
        if (!swappedOwnStage
          && sameFsPath(to, cleanPaths.lockDir)
          && path.basename(String(from)).startsWith('.activity-lease.json.lock.stage-')) {
          swappedOwnStage = true;
          ownStagePath = String(from);
          const token = path.basename(ownStagePath).slice('.activity-lease.json.lock.stage-'.length);
          capturedVictimOwner = path.join(cleanVictim, `owner-${token}.json`);
          writeFileSync(capturedVictimOwner, JSON.stringify({ pid: process.pid, lockToken: token }), 'utf8');
          rmSync(ownStagePath, { recursive: true, force: true });
          symlinkSync(cleanVictim, ownStagePath, process.platform === 'win32' ? 'junction' : 'dir');
          const err = new Error('EIO: simulated publish failure');
          err.code = 'EIO';
          throw err;
        }
        return orig(from, to);
      });
    }, () => acquireUpdateActivityLease(cleanPaths, { state: 'applying', target })),
    (error) => error?.code === 'EIO',
  );
  assert.equal(swappedOwnStage, true);
  assert.equal(existsSync(cleanVictimSentinel), true, 'cleanupStagedLockDir must not touch victim sentinel');
  assert.equal(existsSync(capturedVictimOwner), true, 'cleanupStagedLockDir must not delete victim owner file via junction');
  assert.equal(lstatSync(ownStagePath).isSymbolicLink(), true, 'cleanupStagedLockDir must not unlink junction');

  // P2-2b: replacing own stagedDir with a different real directory must also be rejected by directory identity check.
  const cleanWs2 = tempDir(t, 'update-cleanup-stage-realdir-');
  const cleanPaths2 = updateActivityPaths(path.join(cleanWs2, 'storage'));
  let swappedRealDir = false;
  let realSwapOwner = null;
  assert.throws(
    () => withPatchedFs((wrap) => {
      wrap('renameSync', (orig, from, to) => {
        if (!swappedRealDir
          && sameFsPath(to, cleanPaths2.lockDir)
          && path.basename(String(from)).startsWith('.activity-lease.json.lock.stage-')) {
          swappedRealDir = true;
          const stageP = String(from);
          const token = path.basename(stageP).slice('.activity-lease.json.lock.stage-'.length);
          const replacement = path.join(cleanWs2, 'replacement-real-dir');
          mkdirSync(replacement, { recursive: true });
          realSwapOwner = path.join(stageP, `owner-${token}.json`);
          writeFileSync(path.join(replacement, `owner-${token}.json`), JSON.stringify({ pid: process.pid, lockToken: token }), 'utf8');
          rmSync(stageP, { recursive: true, force: true });
          orig(replacement, stageP);
          const err = new Error('EIO: simulated publish failure');
          err.code = 'EIO';
          throw err;
        }
        return orig(from, to);
      });
    }, () => acquireUpdateActivityLease(cleanPaths2, { state: 'applying', target })),
    (error) => error?.code === 'EIO',
  );
  assert.equal(swappedRealDir, true);
  assert.equal(existsSync(realSwapOwner), true, 'cleanupStagedLockDir must not delete owner file inside a replaced real directory');

  // Clean up test fixtures before tempDir teardown.
  for (const linkPath of [junctionStagePath, raceStageDir, ownStagePath]) {
    if (!linkPath) continue;
    try { unlinkSync(linkPath); } catch {
      try { rmdirSync(linkPath); } catch { /* ignore */ }
    }
  }
});

test('update lock release contention (P1): concurrent open owner handle cannot leave an empty lockDir and fresh empty lockDir self-heals', (t) => {
  const workspace = tempDir(t, 'update-release-contention-');
  const paths = updateActivityPaths(path.join(workspace, 'storage'));

  const acquired = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));

  let injected = false;
  let heldFd = null;
  let releaseResult = null;
  withPatchedFs((wrap) => {
    wrap('readFileSync', (orig, targetPath, ...rest) => {
      const res = orig(targetPath, ...rest);
      if (!injected && sameFsPath(targetPath, paths.leaseFile)) {
        injected = true;
        const entries = readdirSync(paths.lockDir);
        assert.equal(entries.length, 1, 'published lockDir must contain exactly one owner entry');
        heldFd = openSync(path.join(paths.lockDir, entries[0]), 'r');
      }
      return res;
    });
  }, () => {
    releaseResult = releaseUpdateActivityLease(paths, { ownerId: acquired.ownerId });
  });

  assert.equal(injected, true, 'must hold a competing owner handle while releaseLock runs');
  assert.notEqual(heldFd, null);
  assert.equal(releaseResult.released, true, JSON.stringify(releaseResult));
  assert.equal(existsSync(paths.lockDir), false, 'lockDir must be unlinked while the competing owner handle is still open');
  closeSync(heldFd);
  assert.equal(existsSync(paths.lockDir), false, 'closing the competing handle must not reveal an empty lockDir');

  const immediatelyAfter = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(immediatelyAfter.ok, true, `immediate re-acquire must not fail busy: ${JSON.stringify(immediatelyAfter)}`);
  assert.equal(immediatelyAfter.reason, null);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: immediatelyAfter.ownerId }).released, true);

  // A fresh empty lockDir can only be a release tail/crash artifact (stage+rename never publishes empty lockDir),
  // so acquisition must self-heal immediately instead of throwing update-lease-lock-busy until the 5s stale timeout.
  mkdirSync(paths.lockDir, { recursive: true });
  const healed = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(healed.ok, true, `fresh empty lockDir must self-heal immediately: ${JSON.stringify(healed)}`);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: healed.ownerId }).released, true);
  assert.equal(existsSync(paths.lockDir), false);
});

test('update lock six-process race (P1): each acquire/takeover round has one live winner and all losers return update-in-progress, never lock-busy or empty lockDir', async (t) => {
  const leaseModuleUrl = pathToFileURL(path.join(ROOT, 'host', 'update-activity-lease.js')).href;
  const script = [
    'import fs from "node:fs";',
    'const [modUrl, storageRoot, action, barrierPath, donePath] = process.argv.slice(1);',
    'const mod = await import(modUrl);',
    'const paths = mod.updateActivityPaths(storageRoot);',
    'const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);',
    'const barrierDeadline = Date.now() + 30000;',
    'while (!fs.existsSync(barrierPath) && Date.now() < barrierDeadline) sleep(2);',
    'let outcome;',
    'try {',
    '  if (action === "acquire") outcome = mod.acquireUpdateActivityLease(paths, { state: "applying" });',
    '  else outcome = mod.takeoverUpdateActivityLease(paths, { state: "recovering" });',
    '} catch (error) {',
    '  outcome = { ok: false, thrown: error?.code ?? error?.message ?? String(error) };',
    '}',
    'process.stdout.write(`${JSON.stringify({ ok: outcome?.ok === true, reason: outcome?.reason ?? null, thrown: outcome?.thrown ?? null, ownerId: outcome?.ownerId ?? null })}\\n`);',
    'const doneDeadline = Date.now() + 30000;',
    'while (!fs.existsSync(donePath) && Date.now() < doneDeadline) sleep(2);',
    'if (outcome?.ok && action === "acquire") {',
    '  try { mod.releaseUpdateActivityLease(paths, { ownerId: outcome.ownerId }); } catch { /* ignore */ }',
    '}',
  ].join('\n');

  const runRound = async (storageRoot, action, roundIndex) => {
    const barrierPath = path.join(workspaceRoot(storageRoot), `.barrier-${action}-${roundIndex}`);
    const donePath = path.join(workspaceRoot(storageRoot), `.done-${action}-${roundIndex}`);
    const procs = [];
    for (let index = 0; index < 6; index += 1) {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', script, leaseModuleUrl, storageRoot, action, barrierPath, donePath],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let resolved = false;
      let stdout = '';
      let stderr = '';
      const resultPromise = new Promise((resolve, reject) => {
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          const nl = stdout.indexOf('\n');
          if (!resolved && nl >= 0) {
            resolved = true;
            try {
              resolve(JSON.parse(stdout.slice(0, nl).trim()));
            } catch (error) {
              reject(new Error(`invalid race output: ${stdout} / ${stderr}: ${error.message}`));
            }
          }
        });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
        child.once('exit', (code) => {
          if (!resolved) reject(new Error(`race process exited early (${code}): ${stderr}`));
        });
      });
      const exitPromise = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
      t.after(async () => {
        if (child.exitCode === null) {
          try { child.kill(); } catch { /* ignore */ }
        }
        await exitPromise.catch(() => {});
      });
      procs.push({ child, resultPromise, exitPromise });
    }
    writeFileSync(barrierPath, 'go');
    let results;
    try {
      results = await Promise.all(procs.map((proc) => proc.resultPromise));
    } finally {
      writeFileSync(donePath, 'done');
    }
    await Promise.all(procs.map((proc) => proc.exitPromise));
    return results;
  };

  const workspaceRoot = (storageRoot) => path.dirname(storageRoot);

  for (const action of ['acquire', 'takeover']) {
    for (let round = 0; round < 3; round += 1) {
      const workspace = tempDir(t, `update-six-race-${action}-${round}-`);
      const storageRoot = path.join(workspace, 'storage');
      const paths = updateActivityPaths(storageRoot);
      const results = await runRound(storageRoot, action, round);
      const winners = results.filter((result) => result.ok === true);
      assert.equal(winners.length, 1, `${action} round ${round} must have exactly one winner: ${JSON.stringify(results)}`);
      const losers = results.filter((result) => result.ok !== true);
      for (const loser of losers) {
        assert.equal(loser.thrown, null, `${action} round ${round} must not throw: ${JSON.stringify(results)}`);
        assert.equal(loser.reason, 'update-in-progress', `${action} round ${round} loser must see update-in-progress: ${JSON.stringify(results)}`);
      }
      assert.equal(existsSync(paths.lockDir), false, `${action} round ${round} must not leave lockDir behind`);
      if (action === 'acquire') {
        assert.equal(existsSync(paths.leaseFile), false, 'acquire winner must release its lease when done');
      }
    }
  }
});

test('update stage owner write (P2): symlink or hardlink at the exact stage owner path never overwrites an external victim file', (t) => {
  const victimContent = 'external-victim-must-survive';
  const modes = ['symlink-before-open', 'hardlink-before-open', 'symlink-after-identity', 'hardlink-after-identity'];
  for (const mode of modes) {
    const workspace = tempDir(t, `update-stage-owner-${mode}-`);
    const storageRoot = path.join(workspace, 'storage');
    const updateRoot = path.join(storageRoot, 'update');
    const paths = updateActivityPaths(storageRoot);
    const victim = path.join(workspace, 'victim.txt');
    writeFileSync(victim, victimContent, 'utf8');
    const samePath = sameFsPath;
    let injected = false;
    let skipped = false;
    const stageOwnerPath = (stageDir) => {
      const base = path.basename(String(stageDir));
      const token = base.slice('.activity-lease.json.lock.stage-'.length);
      return path.join(String(stageDir), `owner-${token}.json`);
    };
    const createVictimLink = (ownerPath) => {
      try {
        if (mode.startsWith('symlink')) symlinkSync(victim, ownerPath, 'file');
        else linkSync(victim, ownerPath);
        return true;
      } catch (error) {
        if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS' || error?.code === 'ENOTSUP') {
          skipped = true;
          return false;
        }
        throw error;
      }
    };
    const beforeOpen = mode.endsWith('before-open');
    let acquireError = null;
    let acquireResult = null;
    try {
      withPatchedFs((wrap) => {
        if (beforeOpen) {
          wrap('mkdirSync', (orig, targetPath, options) => {
            const res = orig(targetPath, options);
            const base = path.basename(String(targetPath));
            if (!injected && base.startsWith('.activity-lease.json.lock.stage-')) {
              injected = true;
              const stageDir = path.resolve(String(targetPath));
              const replacement = path.join(workspace, 'replacement-stage');
              mkdirSync(replacement, { recursive: true });
              if (!createVictimLink(stageOwnerPath(replacement))) {
                rmSync(replacement, { recursive: true, force: true });
                return res;
              }
              renameSync(stageDir, path.join(workspace, 'moved-stage'));
              renameSync(replacement, stageDir);
            }
            return res;
          });
        } else {
          wrap('readdirSync', (orig, targetPath, ...rest) => {
            const res = orig(targetPath, ...rest);
            const base = path.basename(String(targetPath));
            if (!injected
              && base.startsWith('.activity-lease.json.lock.stage-')
              && samePath(path.dirname(String(targetPath)), updateRoot)) {
              injected = true;
              createVictimLink(stageOwnerPath(targetPath));
            }
            return res;
          });
        }
      }, () => {
        acquireResult = acquireUpdateActivityLease(paths, { state: 'applying' });
      });
    } catch (error) {
      acquireError = error;
    }

    assert.equal(injected, true, `${mode}: injection must fire`);
    if (skipped) {
      assert.equal(readFileSync(victim, 'utf8'), victimContent, `${mode}: skipped link attempt must not overwrite victim`);
      if (acquireResult?.ok) releaseUpdateActivityLease(paths, { ownerId: acquireResult.ownerId });
      continue;
    }
    assert.notEqual(acquireError, null, `${mode}: malicious stage owner path must abort acquisition: ${JSON.stringify(acquireResult)}`);
    assert.equal(readFileSync(victim, 'utf8'), victimContent, `${mode}: victim file must never be overwritten`);
    assert.equal(existsSync(paths.leaseFile), false, `${mode}: failed acquisition must not publish lease`);
    assert.equal(existsSync(paths.lockDir), false, `${mode}: failed acquisition must not publish lockDir`);
  }
});

test('update lock parent pinning (P2): junction swap of lockParent during sweep or commit is blocked or aborts without touching an external victim', (t) => {
  const samePath = sameFsPath;
  for (const injectPoint of ['sweep', 'commit']) {
    const workspace = tempDir(t, `update-parent-pin-${injectPoint}-`);
    const storageRoot = path.join(workspace, 'storage');
    const paths = updateActivityPaths(storageRoot);
    const updateRoot = paths.directory;
    mkdirSync(updateRoot, { recursive: true });
    const victimParent = path.join(workspace, 'victim-parent');
    const victimLock = path.join(victimParent, 'activity-lease.json.lock');
    mkdirSync(victimLock, { recursive: true });
    const victimSecret = path.join(victimParent, 'secret.txt');
    const victimOwner = path.join(victimLock, 'owner-dead.json');
    writeFileSync(victimSecret, 'victim-secret', 'utf8');
    writeFileSync(victimOwner, JSON.stringify({ pid: 999999, lockToken: 'dead-owner' }), 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(victimSecret, oldTime, oldTime);
    utimesSync(victimOwner, oldTime, oldTime);
    utimesSync(victimLock, oldTime, oldTime);

    let swapAttempted = false;
    let swapSucceeded = false;
    let swapError = null;
    const attemptSwap = () => {
      swapAttempted = true;
      try {
        renameSync(updateRoot, `${updateRoot}-moved`);
        symlinkSync(victimParent, updateRoot, process.platform === 'win32' ? 'junction' : 'dir');
        swapSucceeded = true;
      } catch (error) {
        swapError = error?.code ?? error?.message ?? 'swap-failed';
      }
    };
    let acquireResult = null;
    let acquireError = null;
    try {
      withPatchedFs((wrap) => {
        if (injectPoint === 'sweep') {
          wrap('readdirSync', (orig, targetPath, ...rest) => {
            const res = orig(targetPath, ...rest);
            if (!swapAttempted && samePath(targetPath, updateRoot)) attemptSwap();
            return res;
          });
        } else {
          wrap('writeSync', (orig, fd, ...rest) => {
            const res = orig(fd, ...rest);
            if (!swapAttempted && existsSync(paths.lockDir)) attemptSwap();
            return res;
          });
        }
      }, () => {
        acquireResult = acquireUpdateActivityLease(paths, { state: 'applying' });
      });
    } catch (error) {
      acquireError = error;
    }

    assert.equal(swapAttempted, true, `${injectPoint}: parent swap injection must fire`);
    if (swapSucceeded) {
      assert.notEqual(acquireError, null, `${injectPoint}: parent swap must abort acquisition instead of redirecting into victim`);
      assert.ok(
        ['update-lease-parent-changed', 'update-lease-parent-invalid', 'update-lease-lock-lost'].includes(acquireError?.code),
        `${injectPoint}: unexpected abort code ${acquireError?.code}: ${acquireError?.message}`,
      );
    } else {
      assert.notEqual(swapError, null, `${injectPoint}: expected pinned parent handle to block swap`);
      assert.equal(acquireResult?.ok, true, `${injectPoint}: acquisition must still succeed in original parent: ${JSON.stringify(acquireResult)}`);
      assert.equal(releaseUpdateActivityLease(paths, { ownerId: acquireResult.ownerId }).released, true);
    }
    assert.equal(existsSync(victimSecret), true, `${injectPoint}: victim secret.txt must survive`);
    assert.equal(existsSync(victimOwner), true, `${injectPoint}: victim dead owner file must survive`);
    assert.equal(existsSync(victimLock), true, `${injectPoint}: victim lock dir must survive`);
    assert.equal(existsSync(path.join(victimParent, 'activity-lease.json')), false, `${injectPoint}: lease must never be written into victim parent`);
    if (swapSucceeded) {
      try { unlinkSync(updateRoot); } catch {
        try { rmdirSync(updateRoot); } catch { /* ignore */ }
      }
    }
  }
});

test('update handle backend fail-closed (P2): missing koffi or native init/call failure refuses lock, release and Host operations without leaving lockDir or stage dirs', (t) => {
  const specs = ['missing', 'load-throws', 'func-setup-throws', 'call-throws'];
  const childScript = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const [modUrl, storageRoot] = process.argv.slice(1);',
    'const mod = await import(modUrl);',
    'const paths = mod.updateActivityPaths(storageRoot);',
    'const out = [];',
    'const run = (label, fn) => {',
    '  try { out.push({ label, result: fn() }); }',
    '  catch (error) { out.push({ label, error: error?.code ?? error?.message ?? String(error), message: error?.message ?? null }); }',
    '};',
    'run("acquire1", () => mod.acquireUpdateActivityLease(paths, { state: "applying" }));',
    'run("acquire2", () => mod.acquireUpdateActivityLease(paths, { state: "applying" }));',
    'run("release", () => mod.releaseUpdateActivityLease(paths, { ownerId: "missing-owner" }));',
    'run("host", () => mod.beginHostHardwareOperation(paths, "serial.flash"));',
    'const dir = path.join(storageRoot, "update");',
    'out.push({ entries: fs.existsSync(dir) ? fs.readdirSync(dir) : null });',
    'process.stdout.write(`${JSON.stringify(out)}\\n`);',
  ].join('\n');

  for (const spec of specs) {
    const workspace = tempDir(t, `update-handle-fs-${spec}-`);
    const hostDir = path.join(workspace, 'host');
    mkdirSync(hostDir, { recursive: true });
    const hostFile = path.join(hostDir, 'update-activity-lease.js');
    copyFileSync(path.join(ROOT, 'host', 'update-activity-lease.js'), hostFile);
    writeFileSync(path.join(workspace, 'package.json'), '{"type":"module"}\n', 'utf8');
    const nodeModules = path.join(workspace, 'node_modules');
    mkdirSync(nodeModules, { recursive: true });
    if (spec !== 'missing') {
      const koffiDir = path.join(nodeModules, 'koffi');
      mkdirSync(koffiDir, { recursive: true });
      writeFileSync(
        path.join(koffiDir, 'package.json'),
        `${JSON.stringify({ name: 'koffi', version: '3.4.0', main: 'index.cjs' })}\n`,
        'utf8',
      );
      let fakeBody;
      if (spec === 'load-throws') {
        fakeBody = "module.exports = { load() { throw new Error('mock koffi load failure'); } };\n";
      } else if (spec === 'func-setup-throws') {
        fakeBody = "module.exports = { load() { return { get func() { throw new Error('mock koffi func setup failure'); } }; } };\n";
      } else {
        fakeBody = "module.exports = { load() { return { func() { return function () { const err = new Error('EIO: mock native call failure'); err.code = 'EIO'; throw err; }; } }; } };\n";
      }
      writeFileSync(path.join(koffiDir, 'index.cjs'), fakeBody, 'utf8');
    }
    const storageRoot = path.join(workspace, 'storage');
    const modUrl = pathToFileURL(hostFile).href;
    const proc = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', childScript, modUrl, storageRoot],
      { encoding: 'utf8' },
    );
    assert.equal(proc.status, 0, `${spec}: child failed: ${proc.stderr}`);
    const parsed = parseJsonOutput(proc.stdout);
    const attempts = parsed.filter((entry) => typeof entry.label === 'string');
    assert.equal(attempts.length, 4, `${spec}: expected four fail-closed attempts`);
    for (const attempt of attempts) {
      assert.ok(attempt.error, `${spec} ${attempt.label} must fail closed, got ${JSON.stringify(attempt)}`);
      if (spec !== 'call-throws') {
        assert.equal(attempt.error, 'update-lease-handle-fs-unavailable', `${spec} ${attempt.label}: ${JSON.stringify(attempt)}`);
      }
    }
    const state = parsed.find((entry) => Object.prototype.hasOwnProperty.call(entry, 'entries'));
    assert.ok(state !== undefined, `${spec}: missing directory state`);
    assert.ok(
      state.entries === null || state.entries.length === 0,
      `${spec}: failed attempts must not leave lockDir, lease or stage dirs: ${JSON.stringify(state.entries)}`,
    );
  }
});

test('update lock publish identity (P3): lockDir swapped immediately after rename is rejected as update-lease-lock-lost', (t) => {
  const workspace = tempDir(t, 'update-post-rename-swap-');
  const paths = updateActivityPaths(path.join(workspace, 'storage'));
  const savedLock = path.join(workspace, 'saved-lock');
  let swapped = false;
  let acquireError = null;
  try {
    withPatchedFs((wrap) => {
      wrap('renameSync', (orig, from, to) => {
        const res = orig(from, to);
        if (!swapped && sameFsPath(to, paths.lockDir)) {
          swapped = true;
          const entries = readdirSync(String(to));
          orig(String(to), savedLock);
          mkdirSync(String(to));
          for (const entry of entries) {
            copyFileSync(path.join(savedLock, entry), path.join(String(to), entry));
          }
        }
        return res;
      });
    }, () => acquireUpdateActivityLease(paths, { state: 'applying' }));
  } catch (error) {
    acquireError = error;
  }
  assert.equal(swapped, true, 'must replace lockDir immediately after rename publish');
  assert.equal(acquireError?.code, 'update-lease-lock-lost', `expected lock-lost, got ${acquireError?.code}: ${acquireError?.message}`);
  assert.equal(acquireError?.lockDirCleanup?.ok, true, JSON.stringify(acquireError?.lockDirCleanup));
  assert.equal(acquireError?.lockDirCleanup?.cleaned, 'directory');
  assert.equal(existsSync(paths.lockDir), false, 'replacement lockDir must be cleaned after lock-lost');
  assert.equal(existsSync(paths.leaseFile), false, 'rejected publish must not write the lease');
  assert.equal(existsSync(savedLock), true, 'original staged lockDir was displaced by the injected swap');
  const recovered = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(recovered.ok, true, `next acquire after lock-lost cleanup must not stay busy: ${JSON.stringify(recovered)}`);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: recovered.ownerId }).released, true);
});

test('update lock long paths (P2): 259/260 owner path boundary and long UNC paths acquire/release without MAX_PATH failure', (t) => {
  const workspace = tempDir(t, 'update-long-path-');
  const acquireOnce = (storageRoot) => {
    const paths = updateActivityPaths(storageRoot);
    let observedOwnerLen = null;
    let result = null;
    let error = null;
    try {
      withPatchedFs((wrap) => {
        wrap('renameSync', (orig, from, to) => {
          const res = orig(from, to);
          if (observedOwnerLen === null
            && path.basename(String(to)) === 'activity-lease.json.lock'
            && path.basename(String(from)).startsWith('.activity-lease.json.lock.stage-')) {
            try {
              const entries = readdirSync(String(to));
              if (entries.length > 0) observedOwnerLen = path.join(String(to), entries[0]).length;
            } catch { /* observe best-effort */ }
          }
          return res;
        });
      }, () => {
        result = acquireUpdateActivityLease(paths, { state: 'applying' });
      });
    } catch (caught) {
      error = caught;
    }
    assert.equal(error, null, `acquire threw at storage length ${storageRoot.length}: ${error?.code ?? error?.message}`);
    assert.equal(result?.ok, true, `acquire failed at storage length ${storageRoot.length}: ${JSON.stringify(result)}`);
    assert.equal(releaseUpdateActivityLease(paths, { ownerId: result.ownerId }).released, true);
    assert.equal(existsSync(paths.lockDir), false);
    assert.notEqual(observedOwnerLen, null, 'must observe published owner path length');
    return observedOwnerLen;
  };

  let deep = path.join(workspace, 'd');
  while (deep.length < 110) deep = path.join(deep, 'deepsegmentabcdefghij');
  mkdirSync(deep, { recursive: true });
  const observedLengths = [];
  const pidLen = String(process.pid).length;
  let pad = Math.max(1, 259 - deep.length - 84 - pidLen - 2);
  for (let attempt = 0; attempt < 16 && !(observedLengths.includes(259) && observedLengths.includes(260)); attempt += 1) {
    const storageRoot = path.join(deep, 's'.repeat(pad));
    const ownerLen = acquireOnce(storageRoot);
    observedLengths.push(ownerLen);
    try { rmSync(storageRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
    if (ownerLen < 259) pad += 259 - ownerLen;
    else if (ownerLen > 260) pad -= ownerLen - 260;
    else if (ownerLen === 259) pad += 1;
    else pad -= 1;
    if (pad < 1) pad = 1;
  }
  assert.ok(
    observedLengths.includes(259) && observedLengths.includes(260),
    `must exercise both 259 and 260 owner path lengths, observed: ${JSON.stringify(observedLengths)}`,
  );

  const driveMatch = /^([A-Za-z]):\\(.*)$/.exec(workspace);
  if (driveMatch === null) {
    t.diagnostic('skipping long UNC regression: workspace is not on a drive-letter path');
    return;
  }
  const drive = driveMatch[1].toUpperCase();
  const adminShareRoot = `\\\\localhost\\${drive}$\\`;
  if (!existsSync(adminShareRoot)) {
    t.diagnostic(`skipping long UNC regression: admin share ${adminShareRoot} is unavailable`);
    return;
  }
  let localDeep = path.join(workspace, 'u');
  while (localDeep.length < 230) localDeep = path.join(localDeep, 'uncsegmentabcdefghij');
  mkdirSync(localDeep, { recursive: true });
  const uncDeep = localDeep.replace(/^([A-Za-z]):\\/, (_, letter) => `\\\\localhost\\${letter.toUpperCase()}$\\`);
  for (let uncPad = 1; uncPad <= 3; uncPad += 1) {
    const storageName = 'u'.repeat(uncPad);
    const uncStorage = path.join(uncDeep, storageName);
    const ownerLen = acquireOnce(uncStorage);
    assert.ok(ownerLen > 260, `long UNC owner path must exceed MAX_PATH: ${ownerLen}`);
    try { rmSync(path.join(localDeep, storageName), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

test('update lock release failure after commit (P2): non-share-DELETE owner handle preserves result/ownerId and recovers without stuck lockDir or lease', { skip: process.platform !== 'win32' ? 'Windows share-mode semantics only' : false }, (t) => {
  const req = createRequire(import.meta.url);
  const koffiMod = req('koffi');
  const koffi = koffiMod?.default ?? koffiMod;
  const kernel32 = koffi.load('kernel32.dll');
  const CreateFileW = kernel32.func('__stdcall', 'CreateFileW', 'void*', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']);
  const CloseHandle = kernel32.func('__stdcall', 'CloseHandle', 'bool', ['void*']);
  const invalidHandleAddr = process.arch === 'ia32' ? 0xffffffffn : 0xffffffffffffffffn;
  const workspace = tempDir(t, 'update-nonshare-release-');
  const paths = updateActivityPaths(path.join(workspace, 'storage'));
  let heldHandle = null;
  let heldPath = null;
  t.after(() => {
    if (heldHandle !== null) {
      try { CloseHandle(heldHandle); } catch { /* ignore */ }
      heldHandle = null;
    }
  });

  let first = null;
  let firstError = null;
  try {
    withPatchedFs((wrap) => {
      wrap('writeSync', (orig, fd, ...rest) => {
        const res = orig(fd, ...rest);
        if (heldHandle === null && existsSync(paths.lockDir)) {
          const ownerEntry = readdirSync(paths.lockDir).find(
            (entry) => entry.startsWith('owner-') && entry.endsWith('.json'),
          );
          if (ownerEntry) {
            heldPath = path.join(paths.lockDir, ownerEntry);
            const handle = CreateFileW(`\\\\?\\${path.resolve(heldPath)}`, 0x80000000, 0x1, null, 3, 0, null);
            if (handle !== null && handle !== undefined) {
              const addr = BigInt(koffi.address(handle));
              if (addr !== 0n && addr !== invalidHandleAddr) heldHandle = handle;
            }
          }
        }
        return res;
      });
    }, () => {
      first = acquireUpdateActivityLease(paths, { state: 'applying' });
    });
  } catch (error) {
    firstError = error;
  }
  assert.equal(firstError, null, `release failure must not throw away committed result: ${firstError?.code ?? firstError?.message}`);
  assert.notEqual(heldHandle, null, `must hold owner file without FILE_SHARE_DELETE: ${heldPath}`);
  assert.equal(first?.ok, true, JSON.stringify(first));
  assert.equal(typeof first?.ownerId, 'string');
  assert.ok(first.ownerId.length > 0);
  assert.equal(first.lockReleasePending, true, 'committed result must expose pending lock release diagnostics');
  assert.equal(first.lockReleaseError?.code, 'update-lease-lock-release-failed');
  assert.equal(existsSync(paths.lockDir), true, 'lockDir remains until external non-share handle closes');
  const leaseAfterFirst = readUpdateActivityLease(paths);
  assert.equal(leaseAfterFirst.active, true);
  assert.equal(leaseAfterFirst.record?.ownerId, first.ownerId, 'committed lease owns the returned ownerId');

  CloseHandle(heldHandle);
  heldHandle = null;
  const second = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(second.ok, false, JSON.stringify(second));
  assert.equal(second.reason, 'update-in-progress', `next acquire must recover abandoned lockDir: ${JSON.stringify(second)}`);
  assert.equal(existsSync(paths.lockDir), false, 'abandoned lockDir must be cleaned on recovery');
  const host = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(host.allowed, false, JSON.stringify(host));
  assert.equal(host.reason, 'update-in-progress', `Host must not be stuck lock-busy: ${JSON.stringify(host)}`);
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: first.ownerId }).released, true);
  assert.equal(existsSync(paths.leaseFile), false);
  assert.equal(existsSync(paths.lockDir), false);
  const third = acquireUpdateActivityLease(paths, { state: 'applying' });
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.equal(releaseUpdateActivityLease(paths, { ownerId: third.ownerId }).released, true);
});

test('update lock publish cleanup (P3): identity loss or extra entries stay fail-closed, report cleanup and recover on next acquire', (t) => {
  const variants = ['stage-swap-dir', 'stage-junction', 'owner-symlink', 'owner-mismatch', 'extra-file', 'extra-dir', 'extra-owner'];
  const stagePrefix = '.activity-lease.json.lock.stage-';
  const cleanVariants = new Set(['stage-swap-dir', 'stage-junction', 'owner-symlink']);
  for (const variant of variants) {
    const workspace = tempDir(t, `update-publish-cleanup-${variant}-`);
    const paths = updateActivityPaths(path.join(workspace, 'storage'));
    const victimDir = path.join(workspace, 'victim-dir');
    const victimSentinel = path.join(victimDir, 'sentinel.txt');
    const victimFile = path.join(workspace, 'victim.txt');
    mkdirSync(victimDir, { recursive: true });
    writeFileSync(victimFile, 'KEEP-VICTIM', 'utf8');
    writeFileSync(victimSentinel, 'KEEP-VICTIM', 'utf8');
    let injected = false;
    let skipped = false;
    let acquireResult = null;
    let acquireError = null;
    try {
      withPatchedFs((wrap) => {
        wrap('renameSync', (orig, from, to) => {
          const fromStr = String(from);
          const toStr = String(to);
          if (!injected
            && path.basename(toStr) === 'activity-lease.json.lock'
            && path.basename(fromStr).startsWith(stagePrefix)) {
            injected = true;
            const token = path.basename(fromStr).slice(stagePrefix.length);
            const ownerPath = path.join(fromStr, `owner-${token}.json`);
            if (variant === 'stage-swap-dir') {
              renameSync(fromStr, `${fromStr}-saved`);
              mkdirSync(fromStr);
            } else if (variant === 'stage-junction') {
              renameSync(fromStr, `${fromStr}-saved`);
              symlinkSync(victimDir, fromStr, process.platform === 'win32' ? 'junction' : 'dir');
            } else if (variant === 'owner-symlink') {
              const probeLink = path.join(workspace, 'symlink-probe');
              try {
                symlinkSync(victimFile, probeLink, 'file');
                unlinkSync(probeLink);
              } catch (error) {
                if (error?.code === 'EPERM' || error?.code === 'EACCES') {
                  skipped = true;
                  return orig(from, to);
                }
                throw error;
              }
              unlinkSync(ownerPath);
              symlinkSync(victimFile, ownerPath, 'file');
            } else if (variant === 'owner-mismatch') {
              const parsed = JSON.parse(readFileSync(ownerPath, 'utf8'));
              writeFileSync(ownerPath, JSON.stringify({ ...parsed, lockToken: 'wrong-token' }), 'utf8');
            } else if (variant === 'extra-file') {
              writeFileSync(path.join(fromStr, 'extra.txt'), 'EXTRA-CONTENT', 'utf8');
            } else if (variant === 'extra-dir') {
              mkdirSync(path.join(fromStr, 'extra-dir'));
            } else if (variant === 'extra-owner') {
              writeFileSync(path.join(fromStr, 'owner-intruder.json'), JSON.stringify({ pid: 999999, lockToken: 'intruder' }), 'utf8');
            }
          }
          return orig(from, to);
        });
      }, () => {
        acquireResult = acquireUpdateActivityLease(paths, { state: 'applying' });
      });
    } catch (error) {
      acquireError = error;
    }
    assert.equal(injected, true, `${variant}: publish mutation must inject`);
    if (skipped) {
      if (acquireResult?.ok) releaseUpdateActivityLease(paths, { ownerId: acquireResult.ownerId });
      assert.equal(readFileSync(victimFile, 'utf8'), 'KEEP-VICTIM');
      assert.equal(readFileSync(victimSentinel, 'utf8'), 'KEEP-VICTIM');
      continue;
    }
    assert.equal(acquireResult, null, `${variant}: publish rejection must throw: ${JSON.stringify(acquireResult)}`);
    assert.equal(acquireError?.code, 'update-lease-lock-lost', `${variant}: expected lock-lost, got ${acquireError?.code}: ${acquireError?.message}`);
    assert.ok(acquireError?.lockDirCleanup, `${variant}: lock-lost must report explicit cleanup result`);
    assert.equal(existsSync(paths.leaseFile), false, `${variant}: lock-lost must not commit lease`);
    assert.equal(readFileSync(victimFile, 'utf8'), 'KEEP-VICTIM', `${variant}: victim file must survive`);
    assert.equal(readFileSync(victimSentinel, 'utf8'), 'KEEP-VICTIM', `${variant}: victim sentinel must survive`);
    if (cleanVariants.has(variant)) {
      assert.equal(acquireError.lockDirCleanup.ok, true, `${variant}: ${JSON.stringify(acquireError.lockDirCleanup)}`);
      assert.equal(
        acquireError.lockDirCleanup.cleaned,
        variant === 'stage-junction' ? 'reparse-link' : 'directory',
        `${variant}: unexpected cleanup mode`,
      );
      assert.equal(existsSync(paths.lockDir), false, `${variant}: lockDir must be cleaned immediately`);
    } else {
      assert.equal(acquireError.lockDirCleanup.ok, false, `${variant}: ${JSON.stringify(acquireError.lockDirCleanup)}`);
      assert.equal(acquireError.lockDirCleanup.residual, true, `${variant}: residual must be reported`);
      assert.equal(acquireError.lockDirCleanup.reason, 'lock-dir-not-empty', `${variant}: unexpected residual reason`);
      assert.equal(existsSync(paths.lockDir), true, `${variant}: unknown extra entries must stay fail-closed until recovery`);
    }

    const recovered = acquireUpdateActivityLease(paths, { state: 'applying' });
    assert.equal(recovered.ok, true, `${variant}: next acquire must recover quarantine and not stay busy: ${JSON.stringify(recovered)}`);
    assert.equal(releaseUpdateActivityLease(paths, { ownerId: recovered.ownerId }).released, true);
    assert.equal(existsSync(paths.lockDir), false, `${variant}: lockDir must be gone after recovery and release`);
    if (!cleanVariants.has(variant)) {
      const quarantined = readdirSync(paths.directory).filter(
        (entry) => entry.startsWith('.activity-lease.json.lock.abandoned-'),
      );
      assert.ok(quarantined.length >= 1, `${variant}: residual lockDir must be quarantined explicitly`);
      const quarantineDir = path.join(paths.directory, quarantined[0]);
      if (variant === 'extra-file') {
        assert.equal(readFileSync(path.join(quarantineDir, 'extra.txt'), 'utf8'), 'EXTRA-CONTENT');
      } else if (variant === 'extra-dir') {
        assert.equal(lstatSync(path.join(quarantineDir, 'extra-dir')).isDirectory(), true);
      } else if (variant === 'extra-owner') {
        assert.equal(existsSync(path.join(quarantineDir, 'owner-intruder.json')), true);
      } else if (variant === 'owner-mismatch') {
        assert.equal(existsSync(path.join(quarantineDir, 'owner-mismatch-probe.json')), false);
        assert.ok(
          readdirSync(quarantineDir).some((entry) => entry.startsWith('owner-') && entry.endsWith('.json')),
          'mismatched owner entry must be preserved in quarantine',
        );
      }
    }
  }
});

test('update lock abandoned recovery (P1 dual-process): retry after abandoned lock never quarantines or bypasses another live process Host or lease lock', async (t) => {
  const leaseModuleUrl = pathToFileURL(path.join(ROOT, 'host', 'update-activity-lease.js')).href;

  const triggerAbandonedExtra = (paths) => {
    let injected = false;
    let firstError = null;
    try {
      withPatchedFs((wrap) => {
        wrap('readdirSync', (orig, dir, ...rest) => {
          const res = orig(dir, ...rest);
          const dirStr = String(dir);
          if (!injected
            && res.length === 0
            && path.basename(dirStr).startsWith('.activity-lease.json.lock.stage-')
            && sameFsPath(path.dirname(dirStr), paths.directory)) {
            injected = true;
            writeFileSync(path.join(dirStr, 'extra.txt'), 'intruder-extra', 'utf8');
          }
          return res;
        });
      }, () => {
        acquireUpdateActivityLease(paths, { state: 'applying' });
      });
    } catch (error) {
      firstError = error;
    }
    assert.equal(injected, true, 'must inject extra.txt into stage dir');
    assert.equal(firstError?.code, 'update-lease-lock-lost', JSON.stringify(firstError));
    assert.equal(firstError?.lockDirCleanup?.residual, true);
    assert.deepEqual(readdirSync(paths.lockDir), ['extra.txt']);
    const aged = new Date(Date.now() - 12_000);
    utimesSync(path.join(paths.lockDir, 'extra.txt'), aged, aged);
  };

  const runDualProcessScenario = async (kind) => {
    const workspace = tempDir(t, `update-abandoned-dual-${kind}-`);
    const storageRoot = path.join(workspace, 'storage');
    const paths = updateActivityPaths(storageRoot);
    triggerAbandonedExtra(paths);

    const readyFile = path.join(workspace, 'q-ready');
    const releaseBarrier = path.join(workspace, 'p-done');
    const childScript = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const [storageRoot, readyFile, releaseBarrier, kind] = process.argv.slice(1);
      const mod = await import(${JSON.stringify(leaseModuleUrl)});
      const p = mod.updateActivityPaths(storageRoot);
      ${CHILD_CANONICAL_PATH_SRC}
      const targetFile = canonicalFsPath(kind === 'host' ? p.activeFile : p.leaseFile);
      const origRename = fs.renameSync;
      let intercepted = false;
      fs.renameSync = (from, to) => {
        if (!intercepted && canonicalFsPath(to) === targetFile) {
          intercepted = true;
          fs.writeFileSync(readyFile, String(process.pid), 'utf8');
          const cell = new Int32Array(new SharedArrayBuffer(4));
          const deadline = Date.now() + 15000;
          while (!fs.existsSync(releaseBarrier) && Date.now() < deadline) Atomics.wait(cell, 0, 0, 5);
        }
        return origRename(from, to);
      };
      syncBuiltinESMExports();
      try {
        if (kind === 'host') {
          const res = mod.beginHostHardwareOperation(p, 'serial.flash');
          console.log(JSON.stringify({
            allowed: res?.allowed === true,
            token: res?.token ?? null,
            lockReleasePending: res?.lockReleasePending === true,
            thrown: null,
          }));
        } else {
          const res = mod.acquireUpdateActivityLease(p, { state: 'applying' });
          console.log(JSON.stringify({
            ok: res?.ok === true,
            ownerId: res?.ownerId ?? null,
            lockReleasePending: res?.lockReleasePending === true,
            thrown: null,
          }));
        }
      } catch (error) {
        console.log(JSON.stringify({ thrown: error?.code ?? error?.message ?? String(error) }));
      }
    `;

    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', childScript, storageRoot, readyFile, releaseBarrier, kind],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let childOut = '';
    let childErr = '';
    child.stdout.on('data', (chunk) => { childOut += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { childErr += chunk.toString('utf8'); });
    let childExited = false;
    let childExitCode = null;
    const childExit = new Promise((resolve) => child.on('exit', (code) => {
      childExited = true;
      childExitCode = code;
      resolve(code);
    }));
    t.after(() => {
      try { writeFileSync(releaseBarrier, 'cleanup', 'utf8'); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    });

    const waitDeadline = Date.now() + 10_000;
    while (!existsSync(readyFile) && !childExited && Date.now() < waitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      existsSync(readyFile),
      true,
      `${kind}: child Q must enter critical section (exited=${childExited}, code=${childExitCode}, out=${childOut}, stderr=${childErr})`,
    );
    const qLockBefore = lstatSync(paths.lockDir, { bigint: true });
    const qEntriesBefore = readdirSync(paths.lockDir);
    assert.equal(qEntriesBefore.length, 1, `${kind}: Q must hold its own single owner file`);
    assert.ok(qEntriesBefore[0].startsWith('owner-') && qEntriesBefore[0].endsWith('.json'));

    let pResult = null;
    let pError = null;
    try {
      pResult = acquireUpdateActivityLease(paths, { state: kind === 'host' ? 'applying' : 'recovering' });
    } catch (error) {
      pError = error;
    }

    const qLockAfterPRetry = existsSync(paths.lockDir) ? lstatSync(paths.lockDir, { bigint: true }) : null;
    const qEntriesAfterPRetry = existsSync(paths.lockDir) ? readdirSync(paths.lockDir) : null;
    const quarantinesDuringHold = readdirSync(paths.directory).filter((entry) => entry.includes('.abandoned-'));

    writeFileSync(releaseBarrier, '1', 'utf8');
    await childExit;

    assert.equal(childErr.trim(), '', `${kind}: child stderr must be empty: ${childErr}`);
    const qResult = JSON.parse(childOut.trim().split(/\r?\n/).pop());

    assert.equal(pResult, null, `${kind}: P retry must not succeed while Q holds active lock: ${JSON.stringify(pResult)}`);
    assert.equal(pError?.code, 'update-lease-lock-busy', `${kind}: P retry must fail busy, got ${pError?.code}: ${pError?.message}`);
    assert.deepEqual(quarantinesDuringHold, [], `${kind}: P retry must never quarantine Q active lockDir`);
    assert.notEqual(qLockAfterPRetry, null, `${kind}: Q lockDir must still exist after P retry`);
    assert.equal(qLockAfterPRetry.dev, qLockBefore.dev, `${kind}: Q lockDir dev must stay unchanged`);
    assert.equal(qLockAfterPRetry.ino, qLockBefore.ino, `${kind}: Q lockDir ino must stay unchanged`);
    assert.deepEqual(qEntriesAfterPRetry, qEntriesBefore, `${kind}: Q lockDir entries must stay unchanged`);
    assert.deepEqual(
      readdirSync(paths.directory).filter((entry) => entry.includes('.abandoned-')),
      [],
      `${kind}: no abandoned quarantine dir may be created`,
    );
    assert.equal(qResult.thrown, null, `${kind}: Q must complete without error: ${JSON.stringify(qResult)}`);
    assert.equal(qResult.lockReleasePending, false, `${kind}: Q must release its own lock cleanly`);
    assert.equal(existsSync(paths.lockDir), false, `${kind}: Q lockDir must be cleanly released after Q exits`);

    if (kind === 'host') {
      assert.equal(qResult.allowed, true, JSON.stringify(qResult));
      assert.equal(existsSync(paths.leaseFile), false, 'P must not have committed a lease while Host Q held the lock');
      const ledger = JSON.parse(readFileSync(paths.activeFile, 'utf8'));
      assert.equal(ledger.operations.length, 1);
      assert.equal(ledger.operations[0].token, qResult.token);
      const pAfterQ = acquireUpdateActivityLease(paths, { state: 'applying' });
      assert.equal(pAfterQ.ok, false);
      assert.equal(pAfterQ.reason, 'host-operation-in-progress');
      endHostHardwareOperation(paths, qResult.token);
    } else {
      assert.equal(qResult.ok, true, JSON.stringify(qResult));
      const diskLease = readUpdateActivityLease(paths);
      assert.equal(diskLease.active, true);
      assert.equal(diskLease.record?.ownerId, qResult.ownerId, 'disk lease must belong to Q');
      assert.equal(diskLease.record?.state, 'applying');
      const pAfterQ = acquireUpdateActivityLease(paths, { state: 'recovering' });
      assert.equal(pAfterQ.ok, false);
      assert.equal(pAfterQ.reason, 'update-in-progress');
      assert.equal(releaseUpdateActivityLease(paths, { ownerId: qResult.ownerId }).released, true);
    }
  };

  await runDualProcessScenario('host');
  await runDualProcessScenario('lease');
});

test('update lock abandoned recovery strict binding (P1): dev/ino, entries, ownerName or owner JSON mismatch keeps current lock untouched while exact match recovers', (t) => {
  // 1) Cross-platform publish-lost residual: mutating entry content or adding a live owner prevents quarantine; exact match recovers.
  for (const mode of ['mutate-extra', 'add-live-owner', 'exact-match']) {
    const workspace = tempDir(t, `update-abandoned-publish-${mode}-`);
    const paths = updateActivityPaths(path.join(workspace, 'storage'));
    let injected = false;
    assert.throws(
      () => withPatchedFs((wrap) => {
        wrap('readdirSync', (orig, dir, ...rest) => {
          const res = orig(dir, ...rest);
          const dirStr = String(dir);
          if (!injected
            && res.length === 0
            && path.basename(dirStr).startsWith('.activity-lease.json.lock.stage-')
            && sameFsPath(path.dirname(dirStr), paths.directory)) {
            injected = true;
            writeFileSync(path.join(dirStr, 'extra.txt'), 'ORIGINAL-EXTRA', 'utf8');
          }
          return res;
        });
      }, () => acquireUpdateActivityLease(paths, { state: 'applying' })),
      (error) => error?.code === 'update-lease-lock-lost',
    );
    assert.equal(injected, true);
    const lockBefore = lstatSync(paths.lockDir, { bigint: true });

    if (mode === 'mutate-extra') {
      writeFileSync(path.join(paths.lockDir, 'extra.txt'), 'MUTATED-EXTRA', 'utf8');
    } else if (mode === 'add-live-owner') {
      writeFileSync(
        path.join(paths.lockDir, 'owner-live-other.json'),
        JSON.stringify({ pid: process.pid, lockToken: 'live-other-token' }),
        'utf8',
      );
    }

    if (mode === 'exact-match') {
      const recovered = acquireUpdateActivityLease(paths, { state: 'applying' });
      assert.equal(recovered.ok, true, JSON.stringify(recovered));
      assert.equal(releaseUpdateActivityLease(paths, { ownerId: recovered.ownerId }).released, true);
      const quarantines = readdirSync(paths.directory).filter((entry) => entry.includes('.abandoned-'));
      assert.equal(quarantines.length, 1);
      assert.equal(readFileSync(path.join(paths.directory, quarantines[0], 'extra.txt'), 'utf8'), 'ORIGINAL-EXTRA');
    } else {
      assert.throws(
        () => acquireUpdateActivityLease(paths, { state: 'applying' }),
        (error) => error?.code === 'update-lease-lock-busy',
      );
      assert.deepEqual(
        readdirSync(paths.directory).filter((entry) => entry.includes('.abandoned-')),
        [],
        `${mode}: mismatched residual lock must not be quarantined`,
      );
      assert.equal(existsSync(paths.lockDir), true, `${mode}: current lockDir must stay intact`);
      const lockAfter = lstatSync(paths.lockDir, { bigint: true });
      assert.equal(lockAfter.dev, lockBefore.dev);
      assert.equal(lockAfter.ino, lockBefore.ino);
    }
  }

  if (process.platform !== 'win32') return;

  // 2) Windows non-share-DELETE release failure: verify dev/ino, ownerName, and owner JSON/token mismatch keep current lock untouched,
  //    while an unchanged abandoned lock recovers cleanly without quarantine.
  const req = createRequire(import.meta.url);
  const koffiMod = req('koffi');
  const koffi = koffiMod?.default ?? koffiMod;
  const kernel32 = koffi.load('kernel32.dll');
  const CreateFileW = kernel32.func('__stdcall', 'CreateFileW', 'void*', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']);
  const CloseHandle = kernel32.func('__stdcall', 'CloseHandle', 'bool', ['void*']);
  const invalidHandleAddr = process.arch === 'ia32' ? 0xffffffffn : 0xffffffffffffffffn;

  for (const variant of ['dev-ino-swap', 'owner-name-swap', 'owner-token-tamper', 'exact-match']) {
    const workspace = tempDir(t, `update-abandoned-release-${variant}-`);
    const paths = updateActivityPaths(path.join(workspace, 'storage'));
    let heldHandle = null;
    let ownerName = null;
    t.after(() => {
      if (heldHandle !== null) {
        try { CloseHandle(heldHandle); } catch { /* ignore */ }
        heldHandle = null;
      }
    });

    const first = withPatchedFs((wrap) => {
      wrap('writeSync', (orig, fd, ...rest) => {
        const res = orig(fd, ...rest);
        if (heldHandle === null && existsSync(paths.lockDir)) {
          const entry = readdirSync(paths.lockDir).find((name) => name.startsWith('owner-') && name.endsWith('.json'));
          if (entry) {
            ownerName = entry;
            const handle = CreateFileW(`\\\\?\\${path.resolve(path.join(paths.lockDir, entry))}`, 0x80000000, 0x1, null, 3, 0, null);
            if (handle !== null && handle !== undefined) {
              const addr = BigInt(koffi.address(handle));
              if (addr !== 0n && addr !== invalidHandleAddr) heldHandle = handle;
            }
          }
        }
        return res;
      });
    }, () => acquireUpdateActivityLease(paths, { state: 'applying' }));

    assert.equal(first.ok, true, `${variant}: ${JSON.stringify(first)}`);
    assert.equal(first.lockReleasePending, true);
    assert.notEqual(heldHandle, null);
    assert.notEqual(ownerName, null);
    CloseHandle(heldHandle);
    heldHandle = null;

    const origOwnerPath = path.join(paths.lockDir, ownerName);
    const origOwnerText = readFileSync(origOwnerPath, 'utf8');

    if (variant === 'dev-ino-swap') {
      const displaced = path.join(workspace, 'displaced-old-lock');
      renameSync(paths.lockDir, displaced);
      mkdirSync(paths.lockDir);
      writeFileSync(path.join(paths.lockDir, ownerName), origOwnerText, 'utf8');
    } else if (variant === 'owner-name-swap') {
      unlinkSync(origOwnerPath);
      writeFileSync(
        path.join(paths.lockDir, 'owner-different-holder.json'),
        JSON.stringify({ pid: process.pid, lockToken: 'different-holder-token' }),
        'utf8',
      );
    } else if (variant === 'owner-token-tamper') {
      const parsed = JSON.parse(origOwnerText);
      writeFileSync(origOwnerPath, JSON.stringify({ ...parsed, lockToken: 'tampered-token' }), 'utf8');
    }

    const expectedLockStat = lstatSync(paths.lockDir, { bigint: true });
    const expectedEntries = readdirSync(paths.lockDir).sort();

    if (variant === 'exact-match') {
      const second = acquireUpdateActivityLease(paths, { state: 'applying' });
      assert.equal(second.ok, false);
      assert.equal(second.reason, 'update-in-progress');
      assert.equal(existsSync(paths.lockDir), false, 'exact-match must cleanly delete abandoned lockDir');
      assert.deepEqual(readdirSync(paths.directory).filter((entry) => entry.includes('.abandoned-')), []);
      assert.equal(releaseUpdateActivityLease(paths, { ownerId: first.ownerId }).released, true);
    } else {
      assert.throws(
        () => acquireUpdateActivityLease(paths, { state: 'applying' }),
        (error) => error?.code === 'update-lease-lock-busy',
        `${variant}: mismatched lock must stay untouched and fail busy`,
      );
      assert.equal(existsSync(paths.lockDir), true, `${variant}: lockDir must remain intact`);
      const afterStat = lstatSync(paths.lockDir, { bigint: true });
      assert.equal(afterStat.dev, expectedLockStat.dev, `${variant}: lockDir dev must not change`);
      assert.equal(afterStat.ino, expectedLockStat.ino, `${variant}: lockDir ino must not change`);
      assert.deepEqual(readdirSync(paths.lockDir).sort(), expectedEntries, `${variant}: lockDir entries must remain intact`);
      assert.deepEqual(
        readdirSync(paths.directory).filter((entry) => entry.includes('.abandoned-')),
        [],
        `${variant}: must never quarantine mismatched lockDir`,
      );
    }
  }
});

test('update release diagnostics (item 280 round 3): recovery checks original lease identity and transaction condition inside lock before self-clean', async (t) => {
  for (const handedOff of [true, false]) {
    for (const withTx of [false, true]) {
      const workspace = tempDir(t, `round3-identity-${handedOff ? 'handoff' : 'active'}-${withTx ? 'tx' : 'notx'}-`);
      const storageRoot = path.join(workspace, 'storage');
      const updateRoot = path.join(storageRoot, 'update');
      mkdirSync(updateRoot, { recursive: true });
      const paths = updateActivityPaths(storageRoot);
      const targetA = path.join(workspace, 'install', 'a');
      const targetB = path.join(workspace, 'install', 'b');
      const txPath = path.join(updateRoot, 'update-transaction.json');

      const acquiredA = acquireUpdateActivityLease(paths, { state: 'applying', target: targetA });
      assert.equal(acquiredA.ok, true, JSON.stringify(acquiredA));
      const handoffA = handoffUpdateActivityLease(paths, 'recovering', { target: targetA }, { ownerId: acquiredA.ownerId });
      assert.equal(handoffA.handedOff, true, JSON.stringify(handoffA));

      const txText = `${JSON.stringify({
        schemaVersion: 1,
        product: 'Skylight',
        target: targetB,
        oldVersion: '0.5.0',
        newVersion: '0.7.0',
        newChannel: 'stable',
        sourceSha: SOURCE_SHA_V2,
        oldInstallId: '1'.repeat(32),
        newInstallId: '7'.repeat(32),
        backup: path.join(workspace, 'backup-b'),
        sourcePackage: path.join(workspace, 'pkg-b'),
        treeIdentity: 'tree-b',
        backupContainerIdentity: 'backup-b',
        state: 'installed',
      }, null, 2)}\n`;
      let raced = false;
      let leaseB = null;
      let expectedLeaseText = null;
      let expectedTxText = null;
      const result = await withPatchedFs((wrap) => {
        wrap('readFileSync', (orig, filePath, ...rest) => {
          const value = orig(filePath, ...rest);
          if (!raced && sameFsPath(filePath, paths.leaseFile)) {
            raced = true;
            const cleanup = releaseUpdateActivityLease(paths, acquiredA.ownerId);
            assert.equal(cleanup.released, true, JSON.stringify(cleanup));
            leaseB = acquireUpdateActivityLease(paths, { state: 'applying', target: targetB });
            assert.equal(leaseB.ok, true, JSON.stringify(leaseB));
            if (handedOff) {
              const handed = handoffUpdateActivityLease(paths, 'recovering', { target: targetB }, { ownerId: leaseB.ownerId });
              assert.equal(handed.handedOff, true, JSON.stringify(handed));
            }
            if (withTx) {
              writeFileSync(txPath, txText, 'utf8');
              expectedTxText = readFileSync(txPath, 'utf8');
            }
            expectedLeaseText = readFileSync(paths.leaseFile, 'utf8');
          }
          return value;
        });
      }, () => recoverPendingUpdate({ updateRoot, installDir: targetA, platform: 'win32' }));

      assert.equal(raced, true, 'race injection must have run during recovery lease read');
      assert.equal(result.status, 'deferred', JSON.stringify(result));
      assert.equal(result.reason, 'update-lease-changed', JSON.stringify(result));
      assert.equal(result.pendingRecovery, true, JSON.stringify(result));
      assert.equal(readFileSync(paths.leaseFile, 'utf8'), expectedLeaseText, 'other target lease bytes must remain unchanged');
      const current = readUpdateActivityLease(paths);
      assert.equal(current.active, true);
      assert.equal(current.record.ownerId, leaseB.ownerId);
      assert.equal(current.record.target, targetB);
      assert.equal(current.record.handoff === true, handedOff);
      if (withTx) {
        assert.equal(readFileSync(txPath, 'utf8'), expectedTxText, 'other target transaction bytes must remain unchanged');
      } else {
        assert.equal(existsSync(txPath), false);
      }
      assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false, 'other target lease must remain protected');
    }
  }

  // Same lease identity but transaction reappears before the self-clean takeover: the lock-internal
  // transaction recheck must defer without rewriting the lease.
  const workspace = tempDir(t, 'round3-identity-tx-reappeared-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  mkdirSync(updateRoot, { recursive: true });
  const paths = updateActivityPaths(storageRoot);
  const target = path.join(workspace, 'install', 'app');
  const txPath = path.join(updateRoot, 'update-transaction.json');
  const acquired = acquireUpdateActivityLease(paths, { state: 'applying', target });
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  const handed = handoffUpdateActivityLease(paths, 'recovering', { target }, { ownerId: acquired.ownerId });
  assert.equal(handed.handedOff, true, JSON.stringify(handed));
  const originalLeaseText = readFileSync(paths.leaseFile, 'utf8');
  const txText = `${JSON.stringify({
    schemaVersion: 1,
    product: 'Skylight',
    target,
    oldVersion: '0.5.0',
    newVersion: '0.7.0',
    newChannel: 'stable',
    sourceSha: SOURCE_SHA_V2,
    oldInstallId: '1'.repeat(32),
    newInstallId: '7'.repeat(32),
    backup: path.join(workspace, 'backup'),
    sourcePackage: path.join(workspace, 'pkg'),
    treeIdentity: 'tree',
    backupContainerIdentity: 'backup-container',
    state: 'installed',
  }, null, 2)}\n`;
  let injected = false;
  const rechecked = await withPatchedFs((wrap) => {
    wrap('readFileSync', (orig, filePath, ...rest) => {
      const value = orig(filePath, ...rest);
      if (!injected && sameFsPath(filePath, paths.leaseFile)) {
        injected = true;
        writeFileSync(txPath, txText, 'utf8');
      }
      return value;
    });
  }, () => recoverPendingUpdate({ updateRoot, installDir: target, platform: 'win32' }));
  assert.equal(injected, true);
  assert.equal(rechecked.status, 'deferred', JSON.stringify(rechecked));
  assert.equal(rechecked.reason, 'update-transaction-changed', JSON.stringify(rechecked));
  assert.equal(rechecked.pendingRecovery, true, JSON.stringify(rechecked));
  assert.equal(readFileSync(paths.leaseFile, 'utf8'), originalLeaseText, 'lease must not be taken over or handed off when transaction reappears');
  assert.equal(readFileSync(txPath, 'utf8'), txText);
});

test('update release diagnostics (item 280 round 3): old diagnostic supplement never overwrites successor subprocess rolled-back status', async (t) => {
  const env = await setupStagedApplyFixture(t, 'round3-status-successor-');
  const statusPath = path.join(env.updateRoot, 'status.json');
  const txPath = path.join(env.updateRoot, 'update-transaction.json');
  const engineUrl = pathToFileURL(path.join(ROOT, 'app', 'update', 'engine.mjs')).href;
  const childScript = [
    `import { applyStagedUpdate } from ${JSON.stringify(engineUrl)};`,
    `const config = ${JSON.stringify({
      storageRoot: env.storageRoot,
      updateRoot: env.updateRoot,
      feedUrl: '',
      publicKey: '',
      channel: 'stable',
      testMode: true,
    })};`,
    'const result = await applyStagedUpdate({',
    `  config,`,
    `  installDir: ${JSON.stringify(env.target)},`,
    '  idle: true,',
    "  platform: 'win32',",
    '});',
    'console.log(JSON.stringify(result));',
  ].join('\n');
  let injected = false;
  let childResult = null;
  let statusBeforeSuccessor = null;
  let successorStatusText = null;
  let successorStatus = null;
  const result = await withPatchedFs((wrap) => {
    wrap('writeFileSync', (orig, filePath, ...rest) => {
      if (!injected && typeof filePath === 'string'
        && path.basename(filePath).startsWith('status.json.supplement-')) {
        injected = true;
        statusBeforeSuccessor = JSON.parse(readFileSync(statusPath, 'utf8'));
        assert.equal(statusBeforeSuccessor.status, 'applied', JSON.stringify(statusBeforeSuccessor));
        assert.equal(typeof statusBeforeSuccessor.operationId, 'string');
        writeFileSync(txPath, `${JSON.stringify({
          schemaVersion: 1,
          product: 'Skylight',
          target: env.target,
          oldVersion: '0.6.0',
          newVersion: '0.7.0',
          newChannel: 'stable',
          sourceSha: SOURCE_SHA_V2,
          oldInstallId: env.newId,
          newInstallId: '7'.repeat(32),
          backup: path.join(env.workspace, 'backup-v1'),
          sourcePackage: path.join(env.workspace, 'mock-pkg-070'),
          treeIdentity: 'mock-tree-070',
          backupContainerIdentity: 'mock-backup-070',
          state: 'installed',
        }, null, 2)}\n`, 'utf8');
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 30_000,
          cwd: ROOT,
        });
        assert.equal(child.status, 0, `successor subprocess failed: ${child.stderr ?? ''}`);
        childResult = JSON.parse(String(child.stdout ?? '').trim());
        assert.equal(childResult.status, 'rolled-back', JSON.stringify(childResult));
        assert.equal(childResult.reason, 'update-recovered-old-tree', JSON.stringify(childResult));
        successorStatusText = readFileSync(statusPath, 'utf8');
        successorStatus = JSON.parse(successorStatusText);
        assert.equal(successorStatus.status, 'rolled-back', JSON.stringify(successorStatus));
        assert.equal(successorStatus.reason, 'update-recovered-old-tree', JSON.stringify(successorStatus));
        assert.equal(typeof successorStatus.operationId, 'string');
        assert.notEqual(successorStatus.operationId, statusBeforeSuccessor.operationId, 'successor must persist its own operation id');
      }
      return orig(filePath, ...rest);
    });
  }, () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));

  assert.equal(injected, true, 'supplement write must have paused for the successor subprocess');
  assert.notEqual(successorStatusText, null);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(result.executed, true, JSON.stringify(result));
  assert.equal(result.leaseReleaseOutcome, 'released', JSON.stringify(result));
  assert.equal(result.statusPersisted, true, JSON.stringify(result));
  assert.equal(result.statusSupplementPersisted, false, JSON.stringify(result));
  assert.equal(result.statusSkipReason, 'successor-operation', JSON.stringify(result));
  assert.equal(result.statusWriteError, undefined, JSON.stringify(result));
  assert.equal(readFileSync(statusPath, 'utf8'), successorStatusText, 'old supplement must not overwrite successor rolled-back status');
  const finalStatus = JSON.parse(readFileSync(statusPath, 'utf8'));
  assert.equal(finalStatus.status, 'rolled-back');
  assert.equal(finalStatus.reason, 'update-recovered-old-tree');
  assert.equal(finalStatus.operationId, successorStatus.operationId);
  assert.equal(finalStatus.recordedAt, successorStatus.recordedAt);
  assert.equal(existsSync(txPath), false, 'successor recovery removed its own transaction');
});

test('update release diagnostics (item 280 round 4): main transaction recovery refuses cross-target handed-off lease and target/pending snapshots bind cleanup', async (t) => {
  for (const handedOff of [true, false]) {
    const workspace = tempDir(t, `round4-main-tx-cross-target-${handedOff ? 'handoff' : 'active'}-`);
    const storageRoot = path.join(workspace, 'storage');
    const updateRoot = path.join(storageRoot, 'update');
    const targetA = path.join(workspace, 'install', 'a');
    const targetB = path.join(workspace, 'install', 'b');
    const oldId = '1'.repeat(32);
    const newId = '2'.repeat(32);
    writeManagedTarget(targetA, { installId: oldId, version: '0.5.0' });
    const paths = updateActivityPaths(storageRoot);
    const { txPath } = makeFixtureTransaction(workspace, storageRoot, targetA, {
      state: 'copying',
      oldInstallId: oldId,
      newInstallId: newId,
    });
    const leaseB = acquireUpdateActivityLease(paths, { state: 'applying', target: targetB, pid: process.pid });
    assert.equal(leaseB.ok, true, JSON.stringify(leaseB));
    if (handedOff) {
      const handed = handoffUpdateActivityLease(paths, 'recovering', { target: targetB }, { ownerId: leaseB.ownerId });
      assert.equal(handed.handedOff, true, JSON.stringify(handed));
    }
    const leaseText = readFileSync(paths.leaseFile, 'utf8');
    const txText = readFileSync(txPath, 'utf8');
    const result = await recoverPendingUpdate({
      updateRoot,
      installDir: targetA,
      platform: 'win32',
      isProcessAlive: () => true,
      runPowerShell: () => { throw new Error('cross-target recovery must not run rollback'); },
    });
    assert.notEqual(result, null, 'cross-target lease takeover must not silently return null');
    assert.equal(result.status, 'deferred', JSON.stringify(result));
    assert.equal(result.reason, 'update-lease-target-mismatch', JSON.stringify(result));
    assert.equal(result.recovered, false, JSON.stringify(result));
    assert.equal(result.pendingRecovery, true, JSON.stringify(result));
    assert.equal(readFileSync(paths.leaseFile, 'utf8'), leaseText, 'other-target lease bytes must remain unchanged');
    assert.equal(readFileSync(txPath, 'utf8'), txText, 'cross-target transaction must remain untouched');
    assert.equal(readUpdateActivityLease(paths).record.target, targetB);
    assert.equal(readUpdateActivityLease(paths).record.handoff === true, handedOff);
    assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false, 'other-target lease must stay protected');
  }

  // P2-3: pending release snapshot must bind original target/pid; mutations before first recovery read must not clean.
  for (const variant of ['target-change', 'pid-handoff-removed']) {
    const env = await setupStagedApplyFixture(t, `round4-pending-snapshot-${variant}-`);
    const txPath = path.join(env.updateRoot, 'update-transaction.json');
    let txRemoved = false;
    let leaseReads = 0;
    const result = await withPatchedFs((wrap) => {
      wrap('unlinkSync', (orig, targetPath) => {
        if (!txRemoved && sameFsPath(targetPath, txPath)) txRemoved = true;
        return orig(targetPath);
      });
      wrap('readFileSync', (orig, targetPath, ...rest) => {
        if (txRemoved && sameFsPath(targetPath, env.paths.leaseFile) && existsSync(env.paths.leaseFile)) {
          leaseReads += 1;
          if (leaseReads <= 2) {
            const err = new Error('EACCES: permission denied, open');
            err.code = 'EACCES';
            throw err;
          }
        }
        return orig(targetPath, ...rest);
      });
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(result.leaseReleaseOutcome, 'ownershipUnconfirmed', JSON.stringify(result));
    assert.equal(txRemoved, true);
    assert.equal(leaseReads, 2);
    const original = readUpdateActivityLease(env.paths).record;
    const targetB = path.join(env.workspace, 'install', 'other-app');
    mkdirSync(targetB, { recursive: true });
    if (variant === 'target-change') {
      assert.equal(
        markUpdateActivityLease(env.paths, 'applying', { target: targetB }, { ownerId: original.ownerId }),
        true,
      );
    } else {
      const mutated = {
        ...original,
        state: 'applying',
        target: targetB,
        pid: 999999,
        updatedAt: new Date().toISOString(),
      };
      delete mutated.handoff;
      writeFileSync(env.paths.leaseFile, `${JSON.stringify(mutated, null, 2)}\n`, 'utf8');
    }
    const mutatedText = readFileSync(env.paths.leaseFile, 'utf8');
    const recovery = await recoverPendingUpdate({
      updateRoot: env.updateRoot,
      installDir: targetB,
      platform: 'win32',
      isProcessAlive: () => false,
    });
    assert.notEqual(recovery, null, `${variant}: mutated pending lease must not silently return null`);
    assert.equal(recovery.status, 'deferred', `${variant}: ${JSON.stringify(recovery)}`);
    assert.equal(recovery.reason, 'update-lease-changed', `${variant}: ${JSON.stringify(recovery)}`);
    assert.equal(recovery.pendingRecovery, true, `${variant}: ${JSON.stringify(recovery)}`);
    assert.equal(readFileSync(env.paths.leaseFile, 'utf8'), mutatedText, `${variant}: mutated lease must remain untouched`);
    assert.equal(beginHostHardwareOperation(env.paths, 'serial.flash').allowed, false, `${variant}: Host must stay blocked`);
    assert.equal(readUpdateActivityLease(env.paths).record.ownerId, original.ownerId);
  }
});

test('update release diagnostics (item 280 round 4): single transient main status write failure is repaired under lock while successor status stays protected', async (t) => {
  for (const mode of ['rename', 'write']) {
    const env = await setupStagedApplyFixture(t, `round4-status-transient-${mode}-`);
    const statusPath = path.join(env.updateRoot, 'status.json');
    const initialStatus = JSON.parse(readFileSync(statusPath, 'utf8'));
    let injected = false;
    const result = await withPatchedFs((wrap) => {
      if (mode === 'rename') {
        wrap('renameSync', (orig, from, to) => {
          if (!injected && sameFsPath(to, statusPath)) {
            injected = true;
            const err = new Error('EACCES: permission denied, rename');
            err.code = 'EACCES';
            throw err;
          }
          return orig(from, to);
        });
      } else {
        wrap('writeFileSync', (orig, targetPath, ...rest) => {
          if (!injected && typeof targetPath === 'string'
            && sameFsPath(path.dirname(targetPath), env.updateRoot)
            && path.basename(targetPath).startsWith('status.json.tmp-')) {
            injected = true;
            const err = new Error('EACCES: permission denied, open');
            err.code = 'EACCES';
            throw err;
          }
          return orig(targetPath, ...rest);
        });
      }
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(injected, true, `${mode}: first terminal status write must have failed once`);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(result.executed, true, JSON.stringify(result));
    assert.equal(result.statusPersisted, true, `${mode}: repaired business status must be persisted`);
    assert.equal(result.statusSupplementPersisted, true, `${mode}: repaired lease supplement must be persisted`);
    assert.equal(result.statusInitialWriteError, 'EACCES', `${mode}: first write root cause must be retained`);
    assert.equal(result.statusSkipReason, undefined, `${mode}: repaired write must not report a skip`);
    const finalStatus = JSON.parse(readFileSync(statusPath, 'utf8'));
    assert.equal(finalStatus.status, 'applied', `${mode}: transient failure must not leave ready status`);
    assert.equal(finalStatus.executed, true, `${mode}: ${JSON.stringify(finalStatus)}`);
    assert.equal(finalStatus.version, '0.6.0', `${mode}: ${JSON.stringify(finalStatus)}`);
    assert.equal(finalStatus.currentVersion, '0.6.0', `${mode}: ${JSON.stringify(finalStatus)}`);
    assert.equal(finalStatus.leaseReleaseOutcome, 'released', `${mode}: ${JSON.stringify(finalStatus)}`);
    assert.equal(typeof finalStatus.operationId, 'string', `${mode}: applied status must be written by this operation`);
    assert.notEqual(finalStatus.recordedAt, initialStatus.recordedAt, `${mode}: status must be rewritten`);
    const leftovers = readdirSync(env.updateRoot)
      .filter((name) => name.startsWith('status.json.tmp-') || name.startsWith('status.json.supplement-'));
    assert.deepEqual(leftovers, [], `${mode}: failed status temp files must be cleaned`);
  }

  // A successor that appears after the first write failure with a different operationId must be preserved.
  const protectedEnv = await setupStagedApplyFixture(t, 'round4-status-repair-protected-');
  const protectedStatusPath = path.join(protectedEnv.updateRoot, 'status.json');
  const protectedText = `${JSON.stringify({
    status: 'rolled-back',
    executed: false,
    operationId: 'successor-operation-id',
    recordedAt: '2026-12-29T00:00:00.000Z',
  }, null, 2)}\n`;
  let protectedInjected = false;
  const protectedResult = await withPatchedFs((wrap) => {
    wrap('renameSync', (orig, from, to) => {
      if (!protectedInjected && sameFsPath(to, protectedStatusPath)) {
        protectedInjected = true;
        writeFileSync(protectedStatusPath, protectedText, 'utf8');
        const err = new Error('EACCES: permission denied, rename');
        err.code = 'EACCES';
        throw err;
      }
      return orig(from, to);
    });
  }, () => applyStagedUpdate({
    config: protectedEnv.config,
    installDir: protectedEnv.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(protectedEnv),
  }));
  assert.equal(protectedInjected, true);
  assert.equal(protectedResult.status, 'applied', JSON.stringify(protectedResult));
  assert.equal(protectedResult.statusPersisted, false, JSON.stringify(protectedResult));
  assert.equal(protectedResult.statusSupplementPersisted, false, JSON.stringify(protectedResult));
  assert.equal(protectedResult.statusSkipReason, 'successor-operation', JSON.stringify(protectedResult));
  assert.equal(protectedResult.statusInitialWriteError, 'EACCES', JSON.stringify(protectedResult));
  assert.equal(protectedResult.statusWriteError, 'EACCES', JSON.stringify(protectedResult));
  assert.equal(readFileSync(protectedStatusPath, 'utf8'), protectedText, 'different non-empty operationId status must be preserved');

  // P3-3: successor reusing the same operationId but different document content must not be overwritten.
  const reusedEnv = await setupStagedApplyFixture(t, 'round4-status-reused-uuid-');
  const reusedStatusPath = path.join(reusedEnv.updateRoot, 'status.json');
  let reusedInjected = false;
  let reusedText = null;
  const reusedResult = await withPatchedFs((wrap) => {
    wrap('writeFileSync', (orig, targetPath, ...rest) => {
      if (!reusedInjected && typeof targetPath === 'string'
        && sameFsPath(path.dirname(targetPath), reusedEnv.updateRoot)
        && path.basename(targetPath).startsWith('status.json.supplement-')) {
        reusedInjected = true;
        const current = JSON.parse(readFileSync(reusedStatusPath, 'utf8'));
        reusedText = `${JSON.stringify({
          ...current,
          status: 'rolled-back',
          reason: 'successor-reused-uuid',
          recordedAt: '2026-12-29T01:02:03.004Z',
        }, null, 2)}\n`;
        orig(reusedStatusPath, reusedText, 'utf8');
      }
      return orig(targetPath, ...rest);
    });
  }, () => applyStagedUpdate({
    config: reusedEnv.config,
    installDir: reusedEnv.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(reusedEnv),
  }));
  assert.equal(reusedInjected, true);
  assert.equal(reusedResult.status, 'applied', JSON.stringify(reusedResult));
  assert.equal(reusedResult.statusPersisted, true, JSON.stringify(reusedResult));
  assert.equal(reusedResult.statusSupplementPersisted, false, JSON.stringify(reusedResult));
  assert.equal(reusedResult.statusSkipReason, 'status-digest-mismatch', JSON.stringify(reusedResult));
  assert.equal(reusedResult.statusWriteError, undefined, JSON.stringify(reusedResult));
  assert.equal(readFileSync(reusedStatusPath, 'utf8'), reusedText, 'reused operationId must not allow overwrite of successor status document');
});

test('update release diagnostics (item 280 round 4): invalid ownerId lease is unconfirmed not lost and deleted-before-EPERM release confirms absence', async (t) => {
  for (const ownerId of [undefined, '', 42, { value: 'bad' }]) {
    const env = await setupStagedApplyFixture(t, `round4-invalid-owner-${String(ownerId)}-`);
    const txPath = path.join(env.updateRoot, 'update-transaction.json');
    let corrupted = false;
    const result = await withPatchedFs((wrap) => {
      wrap('unlinkSync', (orig, targetPath) => {
        if (!corrupted && sameFsPath(targetPath, txPath)) {
          corrupted = true;
          const record = {
            schemaVersion: 1,
            product: 'Skylight',
            state: 'applying',
            pid: process.pid,
            target: env.target,
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          if (ownerId !== undefined) record.ownerId = ownerId;
          writeFileSync(env.paths.leaseFile, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
        }
        return orig(targetPath);
      });
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(corrupted, true);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(result.leaseReleaseOutcome, 'ownershipUnconfirmed', `${String(ownerId)}: ${JSON.stringify(result)}`);
    assert.equal(result.leaseReleaseUnconfirmed, true, `${String(ownerId)}: ${JSON.stringify(result)}`);
    assert.notEqual(result.leaseReleaseLost, true);
    assert.equal(beginHostHardwareOperation(env.paths, 'serial.flash').allowed, false);
  }

  // P3-6: lease unlinked before EPERM is thrown must be confirmed absent and return null.
  const workspace = tempDir(t, 'round4-selfclean-unlink-then-eperm-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const target = path.join(workspace, 'install', 'app');
  mkdirSync(target, { recursive: true });
  const paths = updateActivityPaths(storageRoot);
  const acquired = acquireUpdateActivityLease(paths, { state: 'applying', target });
  assert.equal(acquired.ok, true);
  assert.equal(markUpdateActivityLease(paths, 'recovering', { handoff: true }, { ownerId: acquired.ownerId }), true);
  let injected = false;
  const cleanup = await withPatchedFs((wrap) => {
    wrap('unlinkSync', (orig, targetPath) => {
      if (!injected && sameFsPath(targetPath, paths.leaseFile)) {
        injected = true;
        orig(targetPath);
        const err = new Error('EPERM: operation not permitted, unlink');
        err.code = 'EPERM';
        throw err;
      }
      return orig(targetPath);
    });
  }, () => recoverPendingUpdate({ updateRoot, installDir: target, platform: 'win32' }));
  assert.equal(injected, true);
  assert.equal(cleanup, null, 'confirmed absent lease after unlink-EPERM must cleanly return null');
  assert.equal(existsSync(paths.leaseFile), false);
  assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, true);
});

test('update release diagnostics (item 280 round 5): invalid or missing target leases are never taken over by target-scoped recovery', async (t) => {
  for (const variant of ['missing', 'empty', 'whitespace', 'object']) {
    const workspace = tempDir(t, `round5-invalid-target-${variant}-`);
    const storageRoot = path.join(workspace, 'storage');
    const updateRoot = path.join(storageRoot, 'update');
    const targetA = path.join(workspace, 'install', 'a');
    const targetB = path.join(workspace, 'install', 'b');
    const oldId = '1'.repeat(32);
    const newId = '2'.repeat(32);
    writeManagedTarget(targetA, { installId: oldId, version: '0.5.0' });
    const paths = updateActivityPaths(storageRoot);
    const { txPath } = makeFixtureTransaction(workspace, storageRoot, targetA, {
      state: 'copying',
      oldInstallId: oldId,
      newInstallId: newId,
    });
    const leaseB = acquireUpdateActivityLease(paths, { state: 'applying', target: targetB, pid: process.pid });
    assert.equal(leaseB.ok, true, JSON.stringify(leaseB));
    const handed = handoffUpdateActivityLease(paths, 'recovering', { target: targetB }, { ownerId: leaseB.ownerId });
    assert.equal(handed.handedOff, true, JSON.stringify(handed));
    const record = JSON.parse(readFileSync(paths.leaseFile, 'utf8'));
    if (variant === 'missing') delete record.target;
    else if (variant === 'empty') record.target = '';
    else if (variant === 'whitespace') record.target = '   ';
    else record.target = { path: targetB };
    writeFileSync(paths.leaseFile, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    const leaseText = readFileSync(paths.leaseFile, 'utf8');
    const txText = readFileSync(txPath, 'utf8');
    const result = await recoverPendingUpdate({
      updateRoot,
      installDir: targetA,
      platform: 'win32',
      isProcessAlive: () => true,
      runPowerShell: () => { throw new Error('invalid-target recovery must not run rollback'); },
    });
    assert.notEqual(result, null, `${variant}: invalid target lease must not silently return null`);
    assert.equal(result.status, 'deferred', `${variant}: ${JSON.stringify(result)}`);
    assert.ok(
      result.reason === 'update-lease-invalid' || result.reason === 'update-lease-target-mismatch',
      `${variant}: ${JSON.stringify(result)}`,
    );
    assert.equal(result.recovered, false, `${variant}: ${JSON.stringify(result)}`);
    assert.equal(readFileSync(paths.leaseFile, 'utf8'), leaseText, `${variant}: lease bytes must remain unchanged`);
    assert.equal(readFileSync(txPath, 'utf8'), txText, `${variant}: transaction must remain untouched`);
    assert.equal(beginHostHardwareOperation(paths, 'serial.flash').allowed, false, `${variant}: Host must stay blocked`);
  }

  // Public acquire without target is still a valid blocking gate, but target-scoped takeover must fail closed.
  const workspace = tempDir(t, 'round5-targetless-acquire-handoff-');
  const storageRoot = path.join(workspace, 'storage');
  const updateRoot = path.join(storageRoot, 'update');
  const targetA = path.join(workspace, 'install', 'a');
  const oldId = '1'.repeat(32);
  const newId = '2'.repeat(32);
  writeManagedTarget(targetA, { installId: oldId, version: '0.5.0' });
  const paths = updateActivityPaths(storageRoot);
  const { txPath } = makeFixtureTransaction(workspace, storageRoot, targetA, {
    state: 'copying',
    oldInstallId: oldId,
    newInstallId: newId,
  });
  const leaseB = acquireUpdateActivityLease(paths, { state: 'applying', pid: process.pid });
  assert.equal(leaseB.ok, true, JSON.stringify(leaseB));
  assert.equal(Object.prototype.hasOwnProperty.call(readUpdateActivityLease(paths).record, 'target'), false);
  const handed = handoffUpdateActivityLease(paths, 'recovering', {}, { ownerId: leaseB.ownerId });
  assert.equal(handed.handedOff, true, JSON.stringify(handed));
  const leaseText = readFileSync(paths.leaseFile, 'utf8');
  const direct = takeoverUpdateActivityLease(paths, { state: 'recovering', target: targetA });
  assert.equal(direct.ok, false, JSON.stringify(direct));
  assert.equal(direct.reason, 'update-lease-invalid', JSON.stringify(direct));
  assert.equal(readFileSync(paths.leaseFile, 'utf8'), leaseText);
  const txText = readFileSync(txPath, 'utf8');
  const result = await recoverPendingUpdate({
    updateRoot,
    installDir: targetA,
    platform: 'win32',
    isProcessAlive: () => true,
    runPowerShell: () => { throw new Error('targetless handoff must not run rollback'); },
  });
  assert.notEqual(result, null);
  assert.equal(result.status, 'deferred', JSON.stringify(result));
  assert.equal(result.reason, 'update-lease-invalid', JSON.stringify(result));
  assert.equal(readFileSync(paths.leaseFile, 'utf8'), leaseText, 'targetless acquired lease bytes must remain unchanged');
  assert.equal(readFileSync(txPath, 'utf8'), txText, 'transaction must remain untouched');
  assert.equal(existsSync(txPath), true);
  const blocked = beginHostHardwareOperation(paths, 'serial.flash');
  assert.equal(blocked.allowed, false, 'targetless lease must keep Host blocked');
  assert.equal(blocked.reason, 'update-in-progress');
});

test('update release diagnostics (item 280 round 5): transient first status write failure repairs over unchanged previous completed status and protects successors', async (t) => {
  const previousOperationId = '11111111-1111-4111-8111-111111111111';
  const previousText = `${JSON.stringify({
    ok: true,
    status: 'applied',
    version: '0.5.0',
    currentVersion: '0.5.0',
    executed: true,
    operationId: previousOperationId,
    recordedAt: '2026-01-02T03:04:05.006Z',
  }, null, 2)}\n`;
  for (const mode of ['rename', 'write']) {
    const env = await setupStagedApplyFixture(t, `round5-status-previous-completed-${mode}-`);
    const statusPath = path.join(env.updateRoot, 'status.json');
    writeFileSync(statusPath, previousText, 'utf8');
    let injected = false;
    const result = await withPatchedFs((wrap) => {
      if (mode === 'rename') {
        wrap('renameSync', (orig, from, to) => {
          if (!injected && sameFsPath(to, statusPath)) {
            injected = true;
            const err = new Error('EACCES: permission denied, rename');
            err.code = 'EACCES';
            throw err;
          }
          return orig(from, to);
        });
      } else {
        wrap('writeFileSync', (orig, targetPath, ...rest) => {
          if (!injected && typeof targetPath === 'string'
            && sameFsPath(path.dirname(targetPath), env.updateRoot)
            && path.basename(targetPath).startsWith('status.json.tmp-')) {
            injected = true;
            const err = new Error('EACCES: permission denied, open');
            err.code = 'EACCES';
            throw err;
          }
          return orig(targetPath, ...rest);
        });
      }
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(injected, true, `${mode}: first terminal status write must fail once`);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(result.executed, true, JSON.stringify(result));
    const finalStatus = JSON.parse(readFileSync(statusPath, 'utf8'));
    assert.equal(finalStatus.status, 'applied', `${mode}: ${JSON.stringify(finalStatus)}`);
    assert.equal(finalStatus.version, '0.6.0', `${mode}: ${JSON.stringify(finalStatus)}`);
    assert.equal(finalStatus.currentVersion, '0.6.0', `${mode}: ${JSON.stringify(finalStatus)}`);
    assert.equal(finalStatus.executed, true, `${mode}: ${JSON.stringify(finalStatus)}`);
    assert.notEqual(finalStatus.operationId, previousOperationId, `${mode}: status must belong to new operation`);
    assert.notEqual(finalStatus.recordedAt, '2026-01-02T03:04:05.006Z', `${mode}: status must be rewritten`);
    const leftovers = readdirSync(env.updateRoot)
      .filter((name) => name.startsWith('status.json.tmp-') || name.startsWith('status.json.supplement-'));
    assert.deepEqual(leftovers, [], `${mode}: temp files must be cleaned`);
  }

  // P3-A: a successor reusing the failed operation's UUID but with a different digest must be preserved.
  const env = await setupStagedApplyFixture(t, 'round5-status-same-uuid-after-failure-');
  const statusPath = path.join(env.updateRoot, 'status.json');
  let injected = false;
  let successorText = null;
  const result = await withPatchedFs((wrap) => {
    wrap('renameSync', (orig, from, to) => {
      if (!injected && sameFsPath(to, statusPath)) {
        injected = true;
        const attempted = JSON.parse(readFileSync(String(from), 'utf8'));
        successorText = `${JSON.stringify({
          ok: false,
          status: 'rolled-back',
          version: '0.7.0',
          currentVersion: '0.5.0',
          executed: true,
          reason: 'update-recovered-old-tree',
          operationId: attempted.operationId,
          recordedAt: '2000-01-01T00:00:00.000Z',
        }, null, 2)}\n`;
        writeFileSync(statusPath, successorText, 'utf8');
        const err = new Error('EACCES: permission denied, rename');
        err.code = 'EACCES';
        throw err;
      }
      return orig(from, to);
    });
  }, () => applyStagedUpdate({
    config: env.config,
    installDir: env.target,
    idle: true,
    platform: 'win32',
    runPowerShell: stagedInstallPowerShell(env),
  }));
  assert.equal(injected, true);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(readFileSync(statusPath, 'utf8'), successorText, 'same-UUID successor with different digest must be preserved');
});

test('update release diagnostics (item 280 round 5): status lock busy surfaces statusPersisted diagnostic on recovery result', async (t) => {
  const env = await setupStagedApplyFixture(t, 'round5-status-lock-busy-');
  const txPath = path.join(env.updateRoot, 'update-transaction.json');
  const engineUrl = pathToFileURL(path.join(ROOT, 'app', 'update', 'engine.mjs')).href;
  writeFileSync(txPath, `${JSON.stringify({
    schemaVersion: 1,
    product: 'Skylight',
    target: env.target,
    oldVersion: '0.5.0',
    newVersion: '0.7.0',
    newChannel: 'stable',
    sourceSha: SOURCE_SHA_V2,
    oldInstallId: env.oldId,
    newInstallId: '7'.repeat(32),
    backup: path.join(env.workspace, 'backup-v1'),
    sourcePackage: path.join(env.workspace, 'mock-pkg-070'),
    treeIdentity: 'mock-tree-070',
    backupContainerIdentity: 'mock-backup-070',
    state: 'installed',
  }, null, 2)}\n`, 'utf8');
  const childScript = [
    `import { applyStagedUpdate } from ${JSON.stringify(engineUrl)};`,
    `const config = ${JSON.stringify({
      storageRoot: env.storageRoot,
      updateRoot: env.updateRoot,
      feedUrl: '',
      publicKey: '',
      channel: 'stable',
      testMode: true,
    })};`,
    'const result = await applyStagedUpdate({',
    '  config,',
    `  installDir: ${JSON.stringify(env.target)},`,
    '  idle: true,',
    "  platform: 'win32',",
    '});',
    'console.log(JSON.stringify(result));',
  ].join('\n');
  let childResult = null;
  withUpdateActivityLock({ lockDir: path.join(env.updateRoot, 'status.json.lock') }, () => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
      cwd: ROOT,
    });
    assert.equal(child.status, 0, `child failed: ${child.stderr ?? ''}`);
    childResult = JSON.parse(String(child.stdout ?? '').trim());
  });
  assert.equal(childResult.status, 'rolled-back', JSON.stringify(childResult));
  assert.equal(childResult.reason, 'update-recovered-old-tree', JSON.stringify(childResult));
  assert.equal(childResult.executed, true, JSON.stringify(childResult));
  assert.equal(childResult.statusPersisted, false, JSON.stringify(childResult));
  assert.equal(childResult.statusWriteError, 'update-lease-lock-busy', JSON.stringify(childResult));
  assert.equal(childResult.statusInitialWriteError, 'update-lease-lock-busy', JSON.stringify(childResult));
});

test('update release diagnostics (item 287): protective status skips report skipReason and preserve first write failure root cause', async (t) => {
  // A: initial write fails with lease lock busy and a successor appears; root cause must survive the protective skip.
  {
    const env = await setupStagedApplyFixture(t, 'item287-root-cause-successor-');
    const statusPath = path.join(env.updateRoot, 'status.json');
    const successorText = `${JSON.stringify({
      ok: false,
      status: 'rolled-back',
      reason: 'successor-took-over',
      executed: true,
      operationId: 'successor-item-287',
      recordedAt: '2026-01-01T00:00:00.000Z',
    }, null, 2)}\n`;
    let injected = false;
    const result = await withPatchedFs((wrap) => {
      wrap('renameSync', (orig, from, to) => {
        if (!injected && sameFsPath(to, statusPath)) {
          injected = true;
          writeFileSync(statusPath, successorText, 'utf8');
          const err = new Error('update lease lock busy');
          err.code = 'update-lease-lock-busy';
          throw err;
        }
        return orig(from, to);
      });
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(injected, true);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(result.statusPersisted, false, JSON.stringify(result));
    assert.equal(result.statusSupplementPersisted, false, JSON.stringify(result));
    assert.equal(result.statusSkipReason, 'successor-operation', JSON.stringify(result));
    assert.equal(result.statusWriteError, 'update-lease-lock-busy', JSON.stringify(result));
    assert.equal(result.statusInitialWriteError, 'update-lease-lock-busy', JSON.stringify(result));
    assert.equal(readFileSync(statusPath, 'utf8'), successorText, 'successor status must be preserved');
  }

  // B: unreadable current status is a protective skip, not a write failure.
  {
    const env = await setupStagedApplyFixture(t, 'item287-unreadable-');
    const statusPath = path.join(env.updateRoot, 'status.json');
    const corruptText = '{not-json\n';
    let injected = false;
    const result = await withPatchedFs((wrap) => {
      wrap('writeFileSync', (orig, targetPath, ...rest) => {
        if (!injected && typeof targetPath === 'string'
          && sameFsPath(path.dirname(targetPath), env.updateRoot)
          && path.basename(targetPath).startsWith('status.json.supplement-')) {
          injected = true;
          writeFileSync(statusPath, corruptText, 'utf8');
        }
        return orig(targetPath, ...rest);
      });
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(injected, true);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(result.statusPersisted, true, JSON.stringify(result));
    assert.equal(result.statusSupplementPersisted, false, JSON.stringify(result));
    assert.equal(result.statusSkipReason, 'status-unreadable', JSON.stringify(result));
    assert.equal(result.statusWriteError, undefined, JSON.stringify(result));
    assert.equal(readFileSync(statusPath, 'utf8'), corruptText, 'unreadable status must not be overwritten');
  }

  // C: baseline unavailable (captured baseline unreadable) skips repair and retains the first failure code.
  {
    const env = await setupStagedApplyFixture(t, 'item287-baseline-unavailable-');
    const statusPath = path.join(env.updateRoot, 'status.json');
    const previousText = readFileSync(statusPath, 'utf8');
    let readInjected = false;
    let renameInjected = false;
    const result = await withPatchedFs((wrap) => {
      wrap('readFileSync', (orig, targetPath, ...rest) => {
        if (!readInjected && typeof targetPath === 'string' && sameFsPath(targetPath, statusPath)) {
          readInjected = true;
          const err = new Error('EACCES: permission denied, read');
          err.code = 'EACCES';
          throw err;
        }
        return orig(targetPath, ...rest);
      });
      wrap('renameSync', (orig, from, to) => {
        if (!renameInjected && sameFsPath(to, statusPath)) {
          renameInjected = true;
          const err = new Error('EACCES: permission denied, rename');
          err.code = 'EACCES';
          throw err;
        }
        return orig(from, to);
      });
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(readInjected, true);
    assert.equal(renameInjected, true);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(result.statusPersisted, false, JSON.stringify(result));
    assert.equal(result.statusSupplementPersisted, false, JSON.stringify(result));
    assert.equal(result.statusSkipReason, 'baseline-unavailable', JSON.stringify(result));
    assert.equal(result.statusWriteError, 'EACCES', JSON.stringify(result));
    assert.equal(result.statusInitialWriteError, 'EACCES', JSON.stringify(result));
    assert.equal(readFileSync(statusPath, 'utf8'), previousText, 'unavailable baseline must keep prior status');
  }

  // D: baseline changed to a different document skips repair and preserves the successor document.
  {
    const env = await setupStagedApplyFixture(t, 'item287-baseline-changed-');
    const statusPath = path.join(env.updateRoot, 'status.json');
    const replacementText = `${JSON.stringify({
      ok: true,
      status: 'ready',
      reason: 'replacement-before-repair',
      executed: false,
      recordedAt: '2026-02-02T00:00:00.000Z',
    }, null, 2)}\n`;
    let injected = false;
    const result = await withPatchedFs((wrap) => {
      wrap('renameSync', (orig, from, to) => {
        if (!injected && sameFsPath(to, statusPath)) {
          injected = true;
          writeFileSync(statusPath, replacementText, 'utf8');
          const err = new Error('EACCES: permission denied, rename');
          err.code = 'EACCES';
          throw err;
        }
        return orig(from, to);
      });
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(injected, true);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(result.statusPersisted, false, JSON.stringify(result));
    assert.equal(result.statusSupplementPersisted, false, JSON.stringify(result));
    assert.equal(result.statusSkipReason, 'baseline-changed', JSON.stringify(result));
    assert.equal(result.statusWriteError, 'EACCES', JSON.stringify(result));
    assert.equal(result.statusInitialWriteError, 'EACCES', JSON.stringify(result));
    assert.equal(readFileSync(statusPath, 'utf8'), replacementText, 'changed baseline document must be preserved');
  }

  // E: an actual supplement write failure is reported as a write error, not a protective skip.
  {
    const env = await setupStagedApplyFixture(t, 'item287-supplement-write-failure-');
    const statusPath = path.join(env.updateRoot, 'status.json');
    let injected = false;
    const result = await withPatchedFs((wrap) => {
      wrap('writeFileSync', (orig, targetPath, ...rest) => {
        if (!injected && typeof targetPath === 'string'
          && sameFsPath(path.dirname(targetPath), env.updateRoot)
          && path.basename(targetPath).startsWith('status.json.supplement-')) {
          injected = true;
          const err = new Error('EACCES: permission denied, open');
          err.code = 'EACCES';
          throw err;
        }
        return orig(targetPath, ...rest);
      });
    }, () => applyStagedUpdate({
      config: env.config,
      installDir: env.target,
      idle: true,
      platform: 'win32',
      runPowerShell: stagedInstallPowerShell(env),
    }));
    assert.equal(injected, true);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.equal(result.leaseReleaseOutcome, 'released', JSON.stringify(result));
    assert.equal(result.statusPersisted, true, JSON.stringify(result));
    assert.equal(result.statusSupplementPersisted, false, JSON.stringify(result));
    assert.equal(result.statusSkipReason, undefined, JSON.stringify(result));
    assert.equal(result.statusWriteError, 'EACCES', JSON.stringify(result));
    assert.equal(result.statusSupplementWriteError, 'EACCES', JSON.stringify(result));
    assert.equal(result.statusInitialWriteError, undefined, JSON.stringify(result));
    const finalStatus = JSON.parse(readFileSync(statusPath, 'utf8'));
    assert.equal(finalStatus.status, 'applied', JSON.stringify(finalStatus));
    assert.equal(finalStatus.executed, true, JSON.stringify(finalStatus));
    assert.equal(finalStatus.leaseReleaseOutcome, undefined, JSON.stringify(finalStatus));
    const leftovers = readdirSync(env.updateRoot)
      .filter((name) => name.startsWith('status.json.supplement-'));
    assert.deepEqual(leftovers, [], 'failed supplement temp file must be cleaned');
  }
});
