import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
  markUpdateActivityLease,
  readUpdateActivityLease,
  releaseUpdateActivityLease,
  takeoverUpdateActivityLease,
  updateActivityPaths,
} from '../host/update-activity-lease.js';
import { actionHarness } from './action-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(ROOT, 'app', 'update', 'runner.mjs');
const SCRIPT_DIR = path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts', 'b7-package');
const EXE_NAME = '\u660e\u7a97.exe';
const SHA = 'a'.repeat(40);
const SOURCE_SHA_V2 = 'b'.repeat(40);

const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');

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

async function spawnLeaseHolder(t, storageRoot) {
  const leaseModuleUrl = pathToFileURL(path.join(ROOT, 'host', 'update-activity-lease.js')).href;
  const script = [
    `import { acquireUpdateActivityLease, updateActivityPaths } from ${JSON.stringify(leaseModuleUrl)};`,
    'const paths = updateActivityPaths(process.argv[1]);',
    'const res = acquireUpdateActivityLease(paths, { state: "applying", source: "child-holder" });',
    'process.stdout.write(`${JSON.stringify({ ok: res.ok, ownerId: res.ownerId ?? null, pid: process.pid })}\\n`);',
    'process.stdin.resume();',
    'process.stdin.on("end", () => process.exit(0));',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, storageRoot], {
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
  const crashedHolder = await spawnLeaseHolder(t, env2.storageRoot);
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
