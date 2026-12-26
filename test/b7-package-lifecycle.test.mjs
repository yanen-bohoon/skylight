import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_DIR = path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts', 'b7-package');
const EXE_NAME = '\u660e\u7a97.exe';
const LNK_NAME = '\u660e\u7a97.lnk';
const BACKUP_MARKER = '.skylight-backup.json';
const BACKUP_TREE = 'tree';
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only';

function findPowerShell() {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const full = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return existsSync(full) ? full : 'powershell.exe';
  }
  return null;
}

function runPowerShellFile(script, args = [], extraEnv = {}) {
  const ps = findPowerShell();
  assert.ok(ps !== null, 'PowerShell is required for B7 package lifecycle tests');
  return spawnSync(
    ps,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...extraEnv } },
  );
}

function runPowerShellCommand(command, extraEnv = {}) {
  const ps = findPowerShell();
  assert.ok(ps !== null, 'PowerShell is required for B7 package lifecycle tests');
  return spawnSync(
    ps,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...extraEnv } },
  );
}

function parseJson(stdout) {
  return JSON.parse(String(stdout).replace(/^\uFEFF/, '').trim());
}

function canonicalPath(value) {
  return realpathSync.native(value).toLowerCase();
}

function createWorkspace(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'skylight-b7-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return root;
}

function createPackage(root) {
  const pkg = path.join(root, 'pkg');
  const payload = path.join(pkg, 'payload');
  mkdirSync(payload, { recursive: true });
  for (const name of ['install.ps1', 'uninstall.ps1', 'rollback.ps1']) {
    copyFileSync(path.join(SCRIPT_DIR, name), path.join(pkg, name));
  }
  writeFileSync(path.join(payload, EXE_NAME), Buffer.from('MZ-DUMMY-PAYLOAD'));
  writeFileSync(path.join(payload, 'VERSION'), 'version=0.5.0\n');
  return pkg;
}

function installPackage(pkg, target, { force = false, noShortcuts = true, desktop = '', startMenu = '', backup = false } = {}) {
  const args = ['-Target', target];
  if (force) args.push('-Force');
  if (backup) args.push('-Backup');
  if (noShortcuts) args.push('-NoShortcuts');
  if (desktop) args.push('-DesktopShortcutDir', desktop);
  if (startMenu) args.push('-StartMenuShortcutDir', startMenu);
  return runPowerShellFile(path.join(pkg, 'install.ps1'), args);
}

function readManifest(target) {
  return JSON.parse(readFileSync(path.join(target, 'install-manifest.json'), 'utf8'));
}

function writeManifest(target, manifest) {
  writeFileSync(path.join(target, 'install-manifest.json'), JSON.stringify(manifest, null, 2));
}

function backupTree(backup) {
  return path.join(backup, BACKUP_TREE);
}

function backupMarker(backup) {
  return path.join(backup, BACKUP_MARKER);
}

function listBackupSiblings(dir, leaf) {
  return readdirSync(dir).filter((name) => name.startsWith(`${leaf}.rune-backup-`));
}

function snapshotTree(root) {
  const result = {};
  if (!existsSync(root)) return result;
  const walk = (dir, relBase) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = relBase ? `${relBase}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        result[rel] = { type: 'symlink', target: readlinkSync(full) };
      } else if (st.isDirectory()) {
        result[rel] = { type: 'directory' };
        walk(full, rel);
      } else {
        result[rel] = { type: 'file', data: readFileSync(full).toString('base64') };
      }
    }
  };
  walk(root, '');
  return result;
}

function assertTreeUnchanged(root, snapshot, label) {
  assert.deepEqual(snapshotTree(root), snapshot, label);
}

function createFileSymlink(linkPath, targetPath) {
  const result = spawnSync('cmd.exe', ['/d', '/c', 'mklink', linkPath, targetPath], { encoding: 'utf8', windowsHide: true });
  return { ok: result.status === 0, output: `${result.stdout}\n${result.stderr}` };
}

function createJunctionOrSkip(t, linkPath, targetPath, label) {
  const result = spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', linkPath, targetPath], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    t.skip(`junction creation unavailable (${label}): ${result.stdout}${result.stderr}`);
    return false;
  }
  t.after(() => {
    spawnSync('cmd.exe', ['/d', '/c', 'rmdir', linkPath], { encoding: 'utf8', windowsHide: true });
  });
  return true;
}

function assertCurrentIntact(target, sentinelName, sentinelContent) {
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), true, 'current install manifest must remain');
  assert.equal(existsSync(path.join(target, EXE_NAME)), true, 'current install payload must remain');
  assert.equal(readFileSync(path.join(target, sentinelName), 'utf8'), sentinelContent, 'current install sentinel must remain intact');
}

test('b7 install/uninstall: manifest records bounded ownership metadata and removes only owned shortcuts', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const desktop = path.join(root, 'desktop');
  const startMenu = path.join(root, 'programs');

  const installed = installPackage(pkg, target, { desktop, startMenu, noShortcuts: false });
  assert.equal(installed.status, 0, `install failed:\n${installed.stdout}\n${installed.stderr}`);
  const installResult = parseJson(installed.stdout);
  assert.equal(installResult.ok, true);
  assert.match(installResult.installId, /^[0-9a-f]{32}$/);
  const manifest = readManifest(target);
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.product, 'Skylight');
  assert.equal(manifest.installId, installResult.installId);
  assert.equal(canonicalPath(manifest.target), canonicalPath(target));
  assert.equal(manifest.shortcuts.length, 2);
  for (const shortcut of manifest.shortcuts) {
    assert.equal(shortcut.kind, 'skylight-shortcut');
    assert.equal(shortcut.installId, manifest.installId);
    assert.equal(path.basename(shortcut.path), LNK_NAME);
    assert.equal(canonicalPath(shortcut.targetPath), canonicalPath(path.join(target, EXE_NAME)));
    assert.match(shortcut.sha256, /^[0-9a-f]{64}$/);
    assert.equal(existsSync(shortcut.path), true);
  }

  const uninstalled = runPowerShellFile(path.join(pkg, 'uninstall.ps1'), ['-Target', target]);
  assert.equal(uninstalled.status, 0, `uninstall failed:\n${uninstalled.stdout}\n${uninstalled.stderr}`);
  const uninstallResult = parseJson(uninstalled.stdout);
  assert.equal(uninstallResult.ok, true);
  assert.equal(uninstallResult.removed, true);
  assert.equal(uninstallResult.shortcutsRemoved.length, 2);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(path.join(desktop, LNK_NAME)), false);
  assert.equal(existsSync(path.join(startMenu, LNK_NAME)), false);
});

test('b7 uninstall: tampered manifest backup, shortcut metadata, and reparse backup fail closed', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const desktop = path.join(root, 'desktop');
  const startMenu = path.join(root, 'programs');
  const victim = path.join(root, 'victim');
  mkdirSync(victim, { recursive: true });
  const victimSentinel = path.join(victim, 'keep.txt');
  writeFileSync(victimSentinel, 'keep-me');
  const currentSentinel = path.join(target, 'current.txt');
  writeFileSync(path.join(root, 'old.txt'), 'old');

  const installed = installPackage(pkg, target, { desktop, startMenu, noShortcuts: false });
  assert.equal(installed.status, 0, `install failed:\n${installed.stdout}\n${installed.stderr}`);
  writeFileSync(currentSentinel, 'current');
  const originalManifest = readManifest(target);

  // 1. backup field points at an arbitrary existing directory outside the install ownership.
  const escaped = structuredClone(originalManifest);
  escaped.backup = victim;
  writeManifest(target, escaped);
  let result = runPowerShellFile(path.join(pkg, 'uninstall.ps1'), ['-Target', target, '-PurgeBackup']);
  assert.notEqual(result.status, 0, 'external backup path must be rejected');
  assert.equal(readFileSync(victimSentinel, 'utf8'), 'keep-me');
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  writeManifest(target, originalManifest);

  // 2. legacy/unknown shortcut metadata must not be trusted for deletion.
  const shortcutPath = path.join(desktop, LNK_NAME);
  const shortcutBytes = readFileSync(shortcutPath);
  const forgedShortcut = structuredClone(originalManifest);
  forgedShortcut.shortcuts = [victimSentinel];
  writeManifest(target, forgedShortcut);
  result = runPowerShellFile(path.join(pkg, 'uninstall.ps1'), ['-Target', target]);
  assert.notEqual(result.status, 0, 'unknown shortcut metadata must fail closed');
  assert.equal(existsSync(victimSentinel), true);
  assert.equal(existsSync(shortcutPath), true);
  writeManifest(target, originalManifest);

  // 3. a shortcut whose content changed after install is no longer provably Skylight-owned.
  writeFileSync(shortcutPath, Buffer.concat([shortcutBytes, Buffer.from('tampered')]));
  result = runPowerShellFile(path.join(pkg, 'uninstall.ps1'), ['-Target', target]);
  assert.notEqual(result.status, 0, 'modified shortcut must fail closed');
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  writeFileSync(shortcutPath, shortcutBytes);
  writeManifest(target, originalManifest);

  // 4. a reparse-point backup sibling must not be accepted as an owned backup.
  const junctionPath = `${target}.rune-backup-junction`;
  const made = spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', junctionPath, victim], { encoding: 'utf8', windowsHide: true });
  if (made.status === 0) {
    t.after(() => spawnSync('cmd.exe', ['/d', '/c', 'rmdir', junctionPath], { encoding: 'utf8', windowsHide: true }));
    const junctionManifest = structuredClone(originalManifest);
    junctionManifest.backup = junctionPath;
    writeManifest(target, junctionManifest);
    result = runPowerShellFile(path.join(pkg, 'uninstall.ps1'), ['-Target', target, '-PurgeBackup']);
    assert.notEqual(result.status, 0, 'reparse backup must be rejected');
    assert.equal(readFileSync(victimSentinel, 'utf8'), 'keep-me');
    assert.equal(existsSync(path.join(target, EXE_NAME)), true);
    writeManifest(target, originalManifest);
  }

  assert.equal(readFileSync(currentSentinel, 'utf8'), 'current');
  assert.equal(existsSync(shortcutPath), true);
});

test('b7 rollback: rejects same, ancestor, descendant, external, renamed, and foreign-owned backups without touching current data', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  let result = installPackage(pkg, target, { force: true, backup: true });
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  const currentSentinel = path.join(target, 'current.txt');
  writeFileSync(currentSentinel, 'current-version');
  const manifest = readManifest(target);
  const backup = manifest.backup;
  assert.ok(backup && existsSync(backup), 'install with -Force -Backup must create a backup');
  const backupSentinel = path.join(backupTree(backup), 'old.txt');
  assert.equal(readFileSync(backupSentinel, 'utf8'), 'old-version');

  const victim = path.join(root, 'victim');
  mkdirSync(victim, { recursive: true });
  writeFileSync(path.join(victim, 'keep.txt'), 'keep');
  const descendant = path.join(target, 'nested');
  mkdirSync(descendant, { recursive: true });

  const wrongPaths = [
    target,
    path.dirname(target),
    descendant,
    victim,
    `${target}.rune-backup-forged`,
    `${target}.rune-backup-20000101-000000-deadbeef`,
  ];
  mkdirSync(`${target}.rune-backup-forged`, { recursive: true });
  writeFileSync(path.join(`${target}.rune-backup-forged`, 'old.txt'), 'forged');
  for (const wrong of wrongPaths) {
    result = runPowerShellFile(path.join(pkg, 'rollback.ps1'), ['-Target', target, '-Backup', wrong]);
    assert.notEqual(result.status, 0, `rollback must reject backup path: ${wrong}`);
    assertCurrentIntact(target, 'current.txt', 'current-version');
    assert.equal(existsSync(backup), true, 'valid backup must not be moved on rejection');
  }

  // A validly named sibling backup owned by another install must also be rejected.
  const otherTarget = path.join(root, 'other');
  mkdirSync(otherTarget, { recursive: true });
  writeFileSync(path.join(otherTarget, 'old.txt'), 'other-old');
  result = installPackage(pkg, otherTarget, { force: true, backup: true });
  assert.equal(result.status, 0);
  const otherBackup = readManifest(otherTarget).backup;
  result = runPowerShellFile(path.join(pkg, 'rollback.ps1'), ['-Target', target, '-Backup', otherBackup]);
  assert.notEqual(result.status, 0, 'backup from another installation must be rejected');
  assertCurrentIntact(target, 'current.txt', 'current-version');
  assert.equal(existsSync(path.join(backupTree(otherBackup), 'old.txt')), true);

  // Tampered manifest backup metadata must fail closed when no explicit backup is given.
  const tampered = structuredClone(manifest);
  tampered.backup = victim;
  writeManifest(target, tampered);
  result = runPowerShellFile(path.join(pkg, 'rollback.ps1'), ['-Target', target]);
  assert.notEqual(result.status, 0, 'tampered manifest backup must be rejected');
  assertCurrentIntact(target, 'current.txt', 'current-version');
  assert.equal(readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'keep');
});

test('b7 install -Force: rejects old tree containing a plain reserved backup marker before mutation', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'keep.txt'), 'old-keep');
  writeFileSync(path.join(target, BACKUP_MARKER), 'ORIGINAL-RESERVED-PLAIN-BYTES');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const before = snapshotTree(target);

  const result = installPackage(pkg, target, { force: true, backup: true });
  assert.notEqual(result.status, 0, 'reserved backup marker name in old tree must be rejected');
  assert.match(`${result.stdout}\n${result.stderr}`, /reserved|backup marker/i);
  assertTreeUnchanged(target, before, 'old tree bytes must not be modified');
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.deepEqual(listBackupSiblings(root, 'app'), [], 'no backup container may be left behind');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
});

test('b7 install -Force: rejects old tree reserved-name file symlink without writing through it', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const externalSentinel = path.join(root, 'external-sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'keep.txt'), 'old-keep');
  const made = createFileSymlink(path.join(target, BACKUP_MARKER), externalSentinel);
  if (!made.ok) {
    t.skip(`file symlink creation unavailable: ${made.output.trim()}`);
    return;
  }
  const before = snapshotTree(target);

  const result = installPackage(pkg, target, { force: true, backup: true });
  assert.notEqual(result.status, 0, 'reserved-name file symlink in old tree must be rejected');
  assertTreeUnchanged(target, before, 'old tree and symlink must not be modified');
  assert.equal(lstatSync(path.join(target, BACKUP_MARKER)).isSymbolicLink(), true);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
});

test('b7 install -Force: rejects old tree reserved-name dangling symlink without mutating its target', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const externalDir = path.join(root, 'external');
  mkdirSync(externalDir, { recursive: true });
  const danglingTarget = path.join(externalDir, 'must-not-be-created.txt');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'keep.txt'), 'old-keep');
  const made = createFileSymlink(path.join(target, BACKUP_MARKER), danglingTarget);
  if (!made.ok) {
    t.skip(`file symlink creation unavailable: ${made.output.trim()}`);
    return;
  }
  const before = snapshotTree(target);
  const externalBefore = readdirSync(externalDir).sort();

  const result = installPackage(pkg, target, { force: true, backup: true });
  assert.notEqual(result.status, 0, 'reserved-name dangling symlink in old tree must be rejected');
  assertTreeUnchanged(target, before, 'old tree and dangling symlink must not be modified');
  assert.equal(lstatSync(path.join(target, BACKUP_MARKER)).isSymbolicLink(), true);
  assert.equal(existsSync(danglingTarget), false, 'dangling symlink target must not be created');
  assert.deepEqual(readdirSync(externalDir).sort(), externalBefore);
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
});

test('b7 install -Force: rejects target path with an ancestor junction before mutation', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const realRoot = path.join(root, 'real');
  const realApp = path.join(realRoot, 'nested', 'app');
  mkdirSync(realApp, { recursive: true });
  writeFileSync(path.join(realApp, 'keep.txt'), 'old-keep');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const junctionPath = path.join(root, 'linked');
  if (!createJunctionOrSkip(t, junctionPath, realRoot, 'ancestor junction')) return;
  const target = path.join(junctionPath, 'nested', 'app');
  const before = snapshotTree(realApp);

  const result = installPackage(pkg, target, { force: true });
  assert.notEqual(result.status, 0, 'ancestor junction must be rejected');
  assert.match(`${result.stdout}\n${result.stderr}`, /reparse|junction/i);
  assertTreeUnchanged(realApp, before, 'old tree bytes must not be modified');
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.equal(existsSync(path.join(realApp, 'install-manifest.json')), false);
  assert.deepEqual(listBackupSiblings(path.dirname(realApp), 'app'), []);
});

test('b7 install -Force: a failure after moving the old tree restores it and cleans only its own container', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'keep.txt'), 'old-keep');
  mkdirSync(path.join(target, 'nested'), { recursive: true });
  writeFileSync(path.join(target, 'nested', 'data.bin'), Buffer.from([0, 1, 2, 255]));
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const before = snapshotTree(target);

  const command = [
    '$ErrorActionPreference = "Stop"',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-committed.json") { throw "simulated post-move copy failure" }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -Backup -NoShortcuts',
  ].join('\n');
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
  });
  assert.notEqual(result.status, 0, 'simulated copy failure must fail install');
  assert.match(`${result.stdout}\n${result.stderr}`, /simulated post-move copy failure/);
  assertTreeUnchanged(target, before, 'old tree must be restored byte-for-byte');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.deepEqual(listBackupSiblings(root, 'app'), [], 'install-owned container must be cleaned after restore');
});

test('b7 install -Force/rollback: backup uses the fixed container layout and rollback restores old bytes', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const desktop = path.join(root, 'desktop');
  const startMenu = path.join(root, 'programs');
  mkdirSync(path.join(target, 'nested'), { recursive: true });
  writeFileSync(path.join(target, 'keep.txt'), 'old-version');
  writeFileSync(path.join(target, 'nested', 'data.bin'), Buffer.from([0, 1, 2, 255]));
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const oldSnapshot = snapshotTree(target);

  let result = installPackage(pkg, target, { force: true, backup: true, desktop, startMenu, noShortcuts: false });
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  const manifest = readManifest(target);
  const backup = manifest.backup;
  const shortcutPaths = manifest.shortcuts.map((entry) => entry.path);
  assert.ok(backup && existsSync(backup));
  assert.deepEqual(readdirSync(backup).sort(), [BACKUP_MARKER, BACKUP_TREE]);
  assert.equal(lstatSync(backupMarker(backup)).isFile(), true);
  assert.equal(lstatSync(backupMarker(backup)).isSymbolicLink(), false);
  assertTreeUnchanged(backupTree(backup), oldSnapshot, 'old tree must be moved intact into the fixed child');
  assert.equal(existsSync(path.join(backupTree(backup), BACKUP_MARKER)), false);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');

  result = runPowerShellFile(path.join(pkg, 'rollback.ps1'), ['-Target', target]);
  assert.equal(result.status, 0, `rollback failed:\n${result.stdout}\n${result.stderr}`);
  const rollbackResult = parseJson(result.stdout);
  assert.equal(rollbackResult.ok, true);
  assert.equal(rollbackResult.restored, true);
  assert.equal(rollbackResult.previousInstallRemoved, true);
  assertTreeUnchanged(target, oldSnapshot, 'rollback must restore old tree bytes unchanged');
  assert.equal(existsSync(backup), false);
  assert.equal(existsSync(backupMarker(backup)), false);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  for (const shortcut of shortcutPaths) assert.equal(existsSync(shortcut), false);
  const leftovers = readdirSync(root).filter((name) => name.includes('.rune-rollback-current-'));
  assert.deepEqual(leftovers, []);
});

test('b7 rollback: a failed backup restore restores current data and preserves the complete backup', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  let result = installPackage(pkg, target, { force: true, backup: true });
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  const currentSentinel = path.join(target, 'current.txt');
  writeFileSync(currentSentinel, 'current-version');
  const manifest = readManifest(target);
  const backup = manifest.backup;
  assert.ok(backup && existsSync(backup));
  const backupTreeSnap = snapshotTree(backupTree(backup));
  const heldFile = path.join(backupTree(backup), 'old.txt');
  assert.equal(readFileSync(heldFile, 'utf8'), 'old-version');

  const command = [
    '$ErrorActionPreference = "Stop"',
    '$fs = [IO.File]::Open($env:SKYLIGHT_TEST_HELD, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
    '$code = 0',
    'try { & $env:SKYLIGHT_TEST_ROLLBACK -Target $env:SKYLIGHT_TEST_TARGET -Backup $env:SKYLIGHT_TEST_BACKUP } catch { [Console]::Error.WriteLine($_.Exception.Message); $code = 1 } finally { $fs.Dispose() }',
    'exit $code',
  ].join('\n');
  result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_HELD: heldFile,
    SKYLIGHT_TEST_ROLLBACK: path.join(pkg, 'rollback.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_BACKUP: backup,
  });
  assert.notEqual(result.status, 0, 'blocked backup restore must fail rollback');
  assert.match(`${result.stdout}\n${result.stderr}`, /rollback failed/i);
  assertCurrentIntact(target, 'current.txt', 'current-version');
  assert.equal(existsSync(backupMarker(backup)), true);
  assert.deepEqual(snapshotTree(backupTree(backup)), backupTreeSnap, 'complete backup tree must remain');
  const leftovers = readdirSync(root).filter((name) => name.includes('.rune-rollback-current-'));
  assert.deepEqual(leftovers, []);
});

test('b7 install -Force: a copy failure after the new target is replaced preserves replacement data and the complete backup', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const oldSnapshot = snapshotTree(target);

  const command = [
    '$ErrorActionPreference = "Stop"',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-committed.json") {',
    '    $t = $env:SKYLIGHT_TEST_TARGET',
    '    if (Test-Path -LiteralPath $t) { Remove-Item -LiteralPath $t -Recurse -Force }',
    '    New-Item -ItemType Directory -Path $t -Force | Out-Null',
    '    Set-Content -LiteralPath (Join-Path $t "foreign-sentinel.txt") -Value "REPLACEMENT-DATA" -NoNewline',
    '    throw "simulated copy failure after target replacement"',
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -Backup -NoShortcuts',
  ].join('\n');
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
  });
  assert.notEqual(result.status, 0, 'simulated copy failure after replacement must fail install');
  assert.match(`${result.stdout}\n${result.stderr}`, /simulated copy failure after target replacement/);
  assert.equal(readFileSync(path.join(target, 'foreign-sentinel.txt'), 'utf8'), 'REPLACEMENT-DATA', 'replacement target data must be preserved');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
  const backups = listBackupSiblings(root, 'app');
  assert.equal(backups.length, 1, 'complete backup container must be preserved when the target was replaced');
  const backup = path.join(root, backups[0]);
  assert.deepEqual(readdirSync(backup).sort(), [BACKUP_MARKER, BACKUP_TREE]);
  assertTreeUnchanged(backupTree(backup), oldSnapshot, 'complete old tree backup must remain byte-for-byte');
});

test('b7 install: first install creates missing multi-level parent directories exclusively', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'apps', 'skylight', 'current');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');

  let result = installPackage(pkg, target);
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  const installResult = parseJson(result.stdout);
  assert.equal(installResult.ok, true);
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');

  result = runPowerShellFile(path.join(pkg, 'uninstall.ps1'), ['-Target', target]);
  assert.equal(result.status, 0, `uninstall failed:\n${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(target), false);
});

test('b7 install: a missing-parent install still rejects an ancestor junction before creating directories', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const realRoot = path.join(root, 'real');
  mkdirSync(realRoot, { recursive: true });
  const junctionPath = path.join(root, 'linked');
  if (!createJunctionOrSkip(t, junctionPath, realRoot, 'missing-parent ancestor junction')) return;
  const target = path.join(junctionPath, 'new', 'nested', 'app');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');

  const result = installPackage(pkg, target);
  assert.notEqual(result.status, 0, 'ancestor junction must be rejected');
  assert.match(`${result.stdout}\n${result.stderr}`, /reparse|junction/i);
  assert.equal(existsSync(path.join(realRoot, 'new')), false, 'no directory may be created through the junction');
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
});

test('b7 uninstall -PurgeBackup: removes only the validated backup container layout', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  let result = installPackage(pkg, target, { force: true, backup: true });
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  const backup = readManifest(target).backup;
  assert.ok(backup && existsSync(backup));
  result = runPowerShellFile(path.join(pkg, 'uninstall.ps1'), ['-Target', target, '-PurgeBackup']);
  assert.equal(result.status, 0, `uninstall failed:\n${result.stdout}\n${result.stderr}`);
  const parsed = parseJson(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.removed, true);
  assert.equal(parsed.backupPurged, true);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(backup), false);
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
});

function tryMapSubstDrive(rootDir) {
  for (const letter of ['Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z']) {
    const drive = `${letter}:`;
    const mapped = spawnSync('subst.exe', [drive, rootDir], { encoding: 'utf8', windowsHide: true });
    if (mapped.status === 0 && existsSync(`${drive}\\`)) return drive;
  }
  return null;
}

function runScriptFromDirectory(scriptPath, args, cwdPath) {
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const rendered = args.map((arg) => (arg.startsWith('-') ? arg : quote(arg))).join(' ');
  const command = `Set-Location -LiteralPath ${quote(cwdPath)}; & ${quote(scriptPath)} ${rendered}`;
  return runPowerShellCommand(command);
}

function cleanupMappedRoot(drive, rootDir) {
  if (drive !== null) {
    const root = `${drive}\\`;
    try {
      for (const name of readdirSync(root)) {
        if (name === 'elsewhere') continue;
        rmSync(path.join(root, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    } catch {
      // Best-effort cleanup before unmapping the temporary drive.
    }
    spawnSync('subst.exe', [drive, '/D'], { encoding: 'utf8', windowsHide: true });
  }
  try {
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Best-effort cleanup.
  }
}

test('b7 DOT-009: install/overwrite/rollback under a mapped drive root preserves the drive root parent', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'skylight-b7-drive-root-'));
  const mappedDir = path.join(root, 'drive-root');
  mkdirSync(mappedDir, { recursive: true });
  const drive = tryMapSubstDrive(mappedDir);
  t.after(() => cleanupMappedRoot(drive, root));
  if (drive === null) {
    t.skip('no free drive letter available for subst mapping');
    return;
  }
  const driveRoot = `${drive}\\`;
  const target = `${drive}\\Skylight`;
  const elsewhere = `${drive}\\elsewhere`;
  mkdirSync(elsewhere, { recursive: true });
  const pkg = createPackage(root);
  const installScript = path.join(pkg, 'install.ps1');
  const rollbackScript = path.join(pkg, 'rollback.ps1');
  const uninstallScript = path.join(pkg, 'uninstall.ps1');

  let result = runScriptFromDirectory(installScript, ['-Target', target, '-NoShortcuts'], elsewhere);
  assert.equal(result.status, 0, `install under drive root failed:\n${result.stdout}\n${result.stderr}`);
  assert.equal(parseJson(result.stdout).ok, true);
  writeFileSync(path.join(target, 'old-sentinel.txt'), 'drive-root-old');
  const oldSnapshot = snapshotTree(target);

  result = runScriptFromDirectory(installScript, ['-Target', target, '-Force', '-Backup', '-NoShortcuts'], elsewhere);
  assert.equal(result.status, 0, `forced overwrite under drive root failed:\n${result.stdout}\n${result.stderr}`);
  const manifest = readManifest(target);
  assert.equal(path.win32.dirname(manifest.target).toLowerCase(), driveRoot.toLowerCase());
  const backup = manifest.backup;
  assert.ok(backup, 'forced install with -Backup must record backup');
  assert.equal(path.win32.dirname(backup).toLowerCase(), driveRoot.toLowerCase(), 'backup must be a sibling directly under drive root');
  assert.deepEqual(listBackupSiblings(driveRoot, 'Skylight').length, 1);
  assert.deepEqual(listBackupSiblings(elsewhere, 'Skylight'), [], 'backup must not land in drive-relative current directory');
  assertTreeUnchanged(backupTree(backup), oldSnapshot, 'backup tree must contain the old payload unchanged');

  result = runScriptFromDirectory(rollbackScript, ['-Target', target], elsewhere);
  assert.equal(result.status, 0, `rollback under drive root failed:\n${result.stdout}\n${result.stderr}`);
  assert.equal(parseJson(result.stdout).restored, true);
  assertTreeUnchanged(target, oldSnapshot, 'rollback under drive root must restore old payload unchanged');
  assert.deepEqual(listBackupSiblings(driveRoot, 'Skylight'), []);

  result = runScriptFromDirectory(uninstallScript, ['-Target', target], elsewhere);
  assert.equal(result.status, 0, `uninstall under drive root failed:\n${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(target), false);

  result = runScriptFromDirectory(installScript, ['-Target', driveRoot, '-NoShortcuts'], elsewhere);
  assert.notEqual(result.status, 0, 'filesystem root itself must be refused');
  assert.match(`${result.stdout}\n${result.stderr}`, /filesystem root|drive root/i);
  assert.equal(existsSync(elsewhere), true);
});

test('b7 install -Force default: overwrites in place with zero backup directories and no stale files', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(path.join(target, 'stale-sub'), { recursive: true });
  writeFileSync(path.join(target, 'old-only.txt'), 'old-only-content');
  writeFileSync(path.join(target, 'stale-sub', 'nested.txt'), 'nested-old');
  writeFileSync(path.join(target, 'VERSION'), 'version=0.4.0\n');

  const first = installPackage(pkg, target, { force: true });
  assert.equal(first.status, 0, `first default -Force install failed:\n${first.stdout}\n${first.stderr}`);
  const firstResult = parseJson(first.stdout);
  assert.equal(firstResult.backup, null);
  assert.deepEqual(listBackupSiblings(root, 'app'), [], 'default -Force must create zero .rune-backup-* siblings');

  writeFileSync(path.join(target, 'leftover-after-first.txt'), 'leftover');
  const second = installPackage(pkg, target, { force: true });
  assert.equal(second.status, 0, `second default -Force install failed:\n${second.stdout}\n${second.stderr}`);
  const secondResult = parseJson(second.stdout);
  assert.equal(secondResult.backup, null);
  assert.equal(secondResult.ok, true);
  const manifest = readManifest(target);
  assert.equal(manifest.backup, null);
  assert.deepEqual(listBackupSiblings(root, 'app'), [], 'repeated default -Force must still create zero backups');
  assert.equal(existsSync(path.join(target, 'old-only.txt')), false, 'old version-only files must be replaced');
  assert.equal(existsSync(path.join(target, 'stale-sub')), false, 'old version-only directories must be removed');
  assert.equal(existsSync(path.join(target, 'leftover-after-first.txt')), false, 'stale files must not survive overwrite');
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.match(readFileSync(path.join(target, 'VERSION'), 'utf8'), /version=0\.5\.0/);
});

test('b7 install -Force default: clears reserved marker name and file symlinks without touching link targets', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'keep.txt'), 'old-keep');
  writeFileSync(path.join(target, BACKUP_MARKER), 'OLD-RESERVED-MARKER');
  const externalDir = path.join(root, 'external');
  mkdirSync(externalDir, { recursive: true });
  const externalSentinel = path.join(externalDir, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const linkPath = path.join(target, 'linked.txt');
  const made = createFileSymlink(linkPath, externalSentinel);
  if (!made.ok) {
    t.skip(`file symlink creation unavailable: ${made.output.trim()}`);
    return;
  }

  const result = installPackage(pkg, target, { force: true });
  assert.equal(result.status, 0, `default -Force with symlinks failed:\n${result.stdout}\n${result.stderr}`);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES', 'symlink target must never be written or deleted');
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
  assert.equal(existsSync(path.join(target, 'keep.txt')), false);
  assert.equal(existsSync(path.join(target, BACKUP_MARKER)), false, 'old reserved marker must be cleared');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), true);
});

test('b7 install -Force default: still rejects ancestor and target junctions before mutation', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const realRoot = path.join(root, 'real');
  const realApp = path.join(realRoot, 'app');
  mkdirSync(realApp, { recursive: true });
  writeFileSync(path.join(realApp, 'old.txt'), 'old-bytes');
  const linkedParent = path.join(root, 'linked-parent');
  if (!createJunctionOrSkip(t, linkedParent, realRoot, 'default -Force parent junction')) return;
  const viaParent = path.join(linkedParent, 'app');
  const resultViaParent = installPackage(pkg, viaParent, { force: true });
  assert.notEqual(resultViaParent.status, 0, 'ancestor junction must still be rejected without -Backup');
  assert.match(`${resultViaParent.stdout}\n${resultViaParent.stderr}`, /reparse|junction/i);

  const targetLink = path.join(root, 'app-link');
  if (!createJunctionOrSkip(t, targetLink, realApp, 'default -Force target junction')) return;
  const resultTargetLink = installPackage(pkg, targetLink, { force: true });
  assert.notEqual(resultTargetLink.status, 0, 'target junction must still be rejected without -Backup');
  assert.match(`${resultTargetLink.stdout}\n${resultTargetLink.stderr}`, /reparse|junction/i);
  assert.equal(readFileSync(path.join(realApp, 'old.txt'), 'utf8'), 'old-bytes');
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
  assert.deepEqual(listBackupSiblings(realRoot, 'app'), []);
});

test('b7 install -Force default: manifest without backup field works with uninstall and fails rollback cleanly', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const installed = installPackage(pkg, target, { force: true });
  assert.equal(installed.status, 0);
  const stripped = readManifest(target);
  delete stripped.backup;
  writeManifest(target, stripped);

  const rollback = runPowerShellFile(path.join(pkg, 'rollback.ps1'), ['-Target', target]);
  assert.notEqual(rollback.status, 0, 'rollback without any backup must not succeed');
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);

  const uninstalled = runPowerShellFile(path.join(pkg, 'uninstall.ps1'), ['-Target', target]);
  assert.equal(uninstalled.status, 0, `uninstall without backup field failed:\n${uninstalled.stdout}\n${uninstalled.stderr}`);
  assert.equal(existsSync(target), false);
});

test('b7 install -Force default: copy failure restores old tree and leaves zero transaction/backup siblings', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(path.join(target, 'nested'), { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  writeFileSync(path.join(target, 'nested', 'data.bin'), Buffer.from([0, 1, 2, 255]));
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const oldSnapshot = snapshotTree(target);

  const command = [
    '$ErrorActionPreference = "Stop"',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*rune-staging*") { throw "simulated default copy failure" }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -NoShortcuts',
  ].join('\n');
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
  });
  assert.notEqual(result.status, 0, 'simulated default copy failure must fail install');
  assert.match(`${result.stdout}\n${result.stderr}`, /simulated default copy failure/);
  assertTreeUnchanged(target, oldSnapshot, 'old tree must be restored byte-for-byte after default failure');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.deepEqual(listBackupSiblings(root, 'app'), [], 'no backup container left after default failure');
  assert.deepEqual(readdirSync(root).filter((name) => name.includes('.rune-transaction-')), [], 'no transaction container left after default failure');
});

test('b7 install -Force default: manifest write failure restores old tree with zero leftover transaction', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  writeFileSync(path.join(target, 'install-manifest.json'), '{"old":true}');
  const oldSnapshot = snapshotTree(target);

  const command = [
    '$ErrorActionPreference = "Stop"',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-manifest.json") { throw "simulated manifest write failure" }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -NoShortcuts',
  ].join('\n');
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
  });
  assert.notEqual(result.status, 0, 'simulated manifest failure must fail install');
  assert.match(`${result.stdout}\n${result.stderr}`, /simulated manifest write failure/);
  assertTreeUnchanged(target, oldSnapshot, 'old tree must be restored byte-for-byte after manifest failure');
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
  assert.deepEqual(readdirSync(root).filter((name) => name.includes('.rune-transaction-')), [], 'transaction container cleaned after manifest failure');
});

test('b7 install -Force default: target replacement race preserves both foreign target and complete old-version transaction', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const oldSnapshot = snapshotTree(target);
  const replacement = path.join(root, 'replacement');
  mkdirSync(replacement, { recursive: true });
  writeFileSync(path.join(replacement, 'keep.txt'), 'OTHER-PROCESS-DATA');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');

  const command = [
    '$ErrorActionPreference = "Stop"',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-committed.json") {',
    '    if ($env:SKYLIGHT_TEST_RACED -ne "1") {',
    '      $env:SKYLIGHT_TEST_RACED = "1"',
    '      $t = $env:SKYLIGHT_TEST_TARGET',
    '      if (Test-Path -LiteralPath $t) { Remove-Item -LiteralPath $t -Recurse -Force }',
    '      Move-Item -LiteralPath $env:SKYLIGHT_TEST_REPLACEMENT -Destination $t',
    '    }',
    '    throw "simulated post-replacement failure"',
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -NoShortcuts',
  ].join('\n');
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_REPLACEMENT: replacement,
    SKYLIGHT_TEST_RACED: '0',
  });
  assert.notEqual(result.status, 0, 'raced target must fail install');
  const racedOutput = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ');
  assert.match(racedOutput, /install target was replaced or created by another process/);
  assert.match(racedOutput, /recovery path:/);
  assert.equal(readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'OTHER-PROCESS-DATA', 'foreign replacement directory must not be deleted');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.deepEqual(snapshotTree(replacement), {}, 'replacement directory must have been moved into target');
  const transactions = readdirSync(root).filter((name) => name.includes('.rune-transaction-'));
  assert.equal(transactions.length, 1, 'complete old-version transaction must be preserved for recovery');
  assertTreeUnchanged(path.join(root, transactions[0], 'tree'), oldSnapshot, 'original old tree must remain complete in the preserved transaction');
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
});

test('b7 install without -Force: non-empty target is refused without deleting any content', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'late.txt'), 'LATE-DATA');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const before = snapshotTree(target);

  const result = installPackage(pkg, target);
  assert.notEqual(result.status, 0, 'non-empty target without -Force must be refused');
  assert.match(`${result.stdout}\n${result.stderr}`, /refusing to overwrite/);
  assertTreeUnchanged(target, before, 'target content must never be deleted without -Force');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
  assert.deepEqual(readdirSync(root).filter((name) => name.includes('.rune-transaction-')), []);
});

test('b7 install -Force default: nested junction inside old tree is not traversed on transaction cleanup', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const victim = path.join(root, 'victim');
  mkdirSync(victim, { recursive: true });
  const victimSentinel = path.join(victim, 'keep.txt');
  writeFileSync(victimSentinel, 'VICTIM-KEEP');
  mkdirSync(path.join(target, 'nested'), { recursive: true });
  writeFileSync(path.join(target, 'nested', 'old.txt'), 'old-version');
  const junctionPath = path.join(target, 'nested', 'linked');
  if (!createJunctionOrSkip(t, junctionPath, victim, 'nested old-tree junction')) return;

  const result = installPackage(pkg, target, { force: true });
  assert.equal(result.status, 0, `default -Force with nested junction must commit and refuse unsafe cleanup:\n${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stderr}`, /post-commit old-tree cleanup failed/);
  assert.equal(readFileSync(victimSentinel, 'utf8'), 'VICTIM-KEEP', 'junction target must never be written or deleted');
  assert.equal(existsSync(path.join(target, EXE_NAME)), true, 'new install must stay intact');
  assert.equal(existsSync(path.join(target, 'nested', 'linked')), false, 'junction must not be traversed or copied into new tree');
  assert.deepEqual(listBackupSiblings(root, 'app'), []);
  const transactions = findTransactionSibling(root, 'app');
  assert.equal(transactions.length, 1, 'transaction containing reparse point must be preserved with warning');
  assert.equal(existsSync(path.join(root, transactions[0], 'tree', 'nested', 'linked')), true, 'old reparse point must remain untouched in preserved transaction');
});

function installWithFault(pkg, target, faultCommand, extraEnv = {}) {
  const command = [
    '$ErrorActionPreference = "Stop"',
    faultCommand,
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -NoShortcuts',
  ].join('\n');
  return runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    ...extraEnv,
  });
}

function findTransactionSibling(root, leaf) {
  return readdirSync(root).filter((name) => name.startsWith(`${leaf}.rune-transaction-`));
}

test('b7 install -Force default: transaction root replaced by junction during cleanup refuses deletion and preserves both trees', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const oldSnapshot = snapshotTree(target);
  const victim = path.join(root, 'victim');
  mkdirSync(victim, { recursive: true });
  writeFileSync(path.join(victim, 'keep.txt'), 'EXTERNAL-SENTINEL-BYTES');

  const fault = [
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-committed.json") {',
    '    $tx = Get-ChildItem -LiteralPath $env:SKYLIGHT_TEST_ROOT -Force | Where-Object { $_.Name -like "app.rune-transaction-*" } | Select-Object -First 1',
    '    if ($tx) {',
    '      $oldTreePath = Join-Path $tx.FullName "tree"',
    '      Rename-Item -LiteralPath $oldTreePath -NewName "tree-moved"',
    '      cmd.exe /d /c mklink /J "$oldTreePath" $env:SKYLIGHT_TEST_VICTIM | Out-Null',
    '    }',
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
  ].join('\n');
  const result = installWithFault(pkg, target, fault, {
    SKYLIGHT_TEST_ROOT: root,
    SKYLIGHT_TEST_VICTIM: victim,
  });
  assert.equal(result.status, 0, `commit must succeed despite post-commit cleanup refusal:\n${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stderr}`, /post-commit old-tree cleanup failed/);
  assert.equal(parseJson(result.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true, 'committed new install must remain intact');
  assert.equal(readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  const transactions = findTransactionSibling(root, 'app');
  assert.equal(transactions.length, 1, 'unsafe transaction must be retained with warning');
  assertTreeUnchanged(path.join(root, transactions[0], 'tree-moved'), oldSnapshot, 'old tree must remain complete');
});

test('b7 install -Force default: nested transaction subtree replaced by foreign directory during cleanup refuses unsafe deletion', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(path.join(target, 'nested'), { recursive: true });
  writeFileSync(path.join(target, 'nested', 'old.txt'), 'old-version');
  const nestedSnapshot = snapshotTree(path.join(target, 'nested'));
  const victim = path.join(root, 'victim');
  mkdirSync(victim, { recursive: true });
  writeFileSync(path.join(victim, 'keep.txt'), 'EXTERNAL-SENTINEL-BYTES');

  const fault = [
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-committed.json") {',
    '    $tx = Get-ChildItem -LiteralPath $env:SKYLIGHT_TEST_ROOT -Force | Where-Object { $_.Name -like "app.rune-transaction-*" } | Select-Object -First 1',
    '    if ($tx) {',
    '      $nestedPath = Join-Path $tx.FullName "tree\\nested"',
    '      Rename-Item -LiteralPath $nestedPath -NewName "nested-moved"',
    '      New-Item -ItemType Directory -Path $nestedPath | Out-Null',
    '      Set-Content -LiteralPath (Join-Path $nestedPath "foreign.txt") -Value "FOREIGN-NEW-DATA" -NoNewline',
    '    }',
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
  ].join('\n');
  const result = installWithFault(pkg, target, fault, {
    SKYLIGHT_TEST_ROOT: root,
    SKYLIGHT_TEST_VICTIM: victim,
  });
  assert.equal(result.status, 0, `commit must succeed despite nested swap refusal:\n${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stderr}`, /post-commit old-tree cleanup failed/);
  assert.equal(parseJson(result.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.equal(readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  const transactions = findTransactionSibling(root, 'app');
  assert.equal(transactions.length, 1);
  assert.equal(readFileSync(path.join(root, transactions[0], 'tree', 'nested', 'foreign.txt'), 'utf8'), 'FOREIGN-NEW-DATA');
  assertTreeUnchanged(path.join(root, transactions[0], 'tree', 'nested-moved'), nestedSnapshot, 'old nested tree must remain complete');
});

test('b7 install -Force default: same-name leaf replacement after enumeration is refused without deleting foreign leaf', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const victim = path.join(root, 'victim');
  mkdirSync(victim, { recursive: true });
  writeFileSync(path.join(victim, 'keep.txt'), 'EXTERNAL-SENTINEL-BYTES');

  const fault = [
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-committed.json") {',
    '    $tx = Get-ChildItem -LiteralPath $env:SKYLIGHT_TEST_ROOT -Force | Where-Object { $_.Name -like "app.rune-transaction-*" } | Select-Object -First 1',
    '    if ($tx) {',
    '      $leaf = Join-Path $tx.FullName "tree\\old.txt"',
    '      Remove-Item -LiteralPath $leaf -Force',
    '      cmd.exe /d /c mklink $leaf $env:SKYLIGHT_TEST_VICTIM\\keep.txt | Out-Null',
    '    }',
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
  ].join('\n');
  const result = installWithFault(pkg, target, fault, {
    SKYLIGHT_TEST_ROOT: root,
    SKYLIGHT_TEST_VICTIM: victim,
  });
  assert.equal(result.status, 0, `commit must succeed despite leaf swap refusal:\n${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stderr}`, /post-commit old-tree cleanup failed/);
  assert.equal(parseJson(result.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.equal(readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.equal(findTransactionSibling(root, 'app').length, 1);
});

test('b7 install -Force default: partial old-tree deletion before cleanup failure keeps committed install and retains partial transaction', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'a-first.txt'), 'FIRST-DELETABLE');
  writeFileSync(path.join(target, 'zzz-locked.txt'), 'LOCKED-SECOND-BYTES');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const lockSignal = path.join(root, 'lock.signal');

  const command = [
    '$ErrorActionPreference = "Stop"',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-committed.json") {',
    '    $tx = Get-ChildItem -LiteralPath $env:SKYLIGHT_TEST_ROOT -Force | Where-Object { $_.Name -like "app.rune-transaction-*" } | Select-Object -First 1',
    '    if ($tx) {',
    '      $locked = Join-Path $tx.FullName "tree\\zzz-locked.txt"',
    '      if (Test-Path -LiteralPath $locked) {',
    '        $global:SkylightHold = [IO.File]::Open($locked, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
    '        Set-Content -LiteralPath $env:SKYLIGHT_TEST_LOCK_SIGNAL -Value "locked" -NoNewline',
    '      }',
    '    }',
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -NoShortcuts',
  ].join('\n');
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_ROOT: root,
    SKYLIGHT_TEST_LOCK_SIGNAL: lockSignal,
  });
  assert.equal(result.status, 0, `post-commit cleanup failure keeps committed install:\n${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(lockSignal), true, 'fault injection must reach the post-commit lock point');
  assert.match(`${result.stderr}`, /post-commit old-tree cleanup failed/);
  assert.equal(parseJson(result.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true, 'new install must remain intact');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), true);
  assert.equal(existsSync(path.join(target, '.skylight-install-committed.json')), true, 'commit marker must be persisted');
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  const transactions = findTransactionSibling(root, 'app');
  assert.equal(transactions.length, 1, 'partial old tree must be retained, not restored over new install');
  assert.equal(existsSync(path.join(root, transactions[0], 'tree', 'a-first.txt')), false, 'first old leaf must actually have been deleted');
  assert.equal(readFileSync(path.join(root, transactions[0], 'tree', 'zzz-locked.txt'), 'utf8'), 'LOCKED-SECOND-BYTES', 'locked old leaf must remain preserved');
  const retry = installPackage(pkg, target, { force: true });
  assert.equal(retry.status, 0, `retry after residual cleanup warning must succeed:\n${retry.stdout}\n${retry.stderr}`);
  assert.equal(parseJson(retry.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
});

function runPowerShellCommandAsync(command, extraEnv = {}) {
  const ps = findPowerShell();
  assert.ok(ps !== null, 'PowerShell is required for B7 package lifecycle tests');
  const child = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...extraEnv },
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => {
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  return { child, done };
}

async function waitForPath(filePath, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function findNamedEntries(root, targetName) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.name === targetName) found.push(full);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full);
    }
  };
  walk(root);
  return found;
}

function installStagingFaultCommand({ faultFile, faultBody, extraArgs = '' }) {
  return [
    '$ErrorActionPreference = "Stop"',
    'function global:Copy-Item {',
    '  param([string]$LiteralPath, [string]$Destination, [switch]$Recurse, [switch]$Force)',
    `  if (-not (Test-Path -LiteralPath $env:SKYLIGHT_TEST_FAULT_DONE)) {`,
    '    Set-Content -LiteralPath $env:SKYLIGHT_TEST_FAULT_DONE -Value "1" -NoNewline',
    faultBody.map((line) => `    ${line}`).join('\n'),
    '  }',
    '  Microsoft.PowerShell.Management\\Copy-Item -LiteralPath $LiteralPath -Destination $Destination -Recurse:$Recurse -Force:$Force',
    '}',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like $env:SKYLIGHT_TEST_FAULT_PATTERN -and -not (Test-Path -LiteralPath $env:SKYLIGHT_TEST_FAULT_DONE)) {',
    '    Set-Content -LiteralPath $env:SKYLIGHT_TEST_FAULT_DONE -Value "1" -NoNewline',
    faultBody.map((line) => `    ${line}`).join('\n'),
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    `& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET ${extraArgs}`,
  ].join('\n');
}

test('b7 DOT-003: two consecutive clean default overwrites leave zero transaction/state residue and no warning', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');

  const first = installPackage(pkg, target);
  assert.equal(first.status, 0, `first install failed:\n${first.stdout}\n${first.stderr}`);
  assert.doesNotMatch(`${first.stderr}`, /cleanup failed|warning/i, 'first install must not warn');
  const second = installPackage(pkg, target, { force: true });
  assert.equal(second.status, 0, `second default overwrite failed:\n${second.stdout}\n${second.stderr}`);
  assert.doesNotMatch(`${second.stderr}`, /cleanup failed|warning/i, 'second default overwrite must not warn');
  assert.equal(parseJson(second.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  const leftovers = readdirSync(root).filter((name) => name.includes('.rune-transaction-')
    || name.includes('.rune-staging-')
    || name.includes('.rune-backup-')
    || name.startsWith('.skylight-install-state-'));
  assert.deepEqual(leftovers, [], 'clean repeated overwrite must leave zero transaction, staging, state, or backup residue');
});

test('b7 DOT-004: non-Force refusal does not leave a blocking lock for a later Force install', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'keep.txt'), 'OLD-KEEP');
  const refused = installPackage(pkg, target);
  assert.notEqual(refused.status, 0, 'non-empty target without -Force must be refused');
  assert.match(`${refused.stdout}\n${refused.stderr}`, /refusing to overwrite/);
  const forced = installPackage(pkg, target, { force: true });
  assert.equal(forced.status, 0, `Force after non-Force refusal must succeed:\n${forced.stdout}\n${forced.stderr}`);
  assert.equal(parseJson(forced.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('.skylight-install-state-')), []);
});

test('b7 DOT-004: recoverable copy failure releases lock so a retry succeeds', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const oldSnapshot = snapshotTree(target);
  const faultDone = path.join(root, 'fault.done');
  const command = installStagingFaultCommand({
    faultFile: '*rune-staging*',
    faultBody: ['throw "simulated staging copy failure"'],
    extraArgs: '-Force -NoShortcuts',
  });
  const failed = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_FAULT_DONE: faultDone,
    SKYLIGHT_TEST_FAULT_PATTERN: '*rune-staging*',
  });
  assert.notEqual(failed.status, 0, 'first install with injected failure must fail');
  assert.match(`${failed.stdout}\n${failed.stderr}`, /simulated staging copy failure/);
  assertTreeUnchanged(target, oldSnapshot, 'old tree must stay complete after pre-commit failure');
  const retried = installPackage(pkg, target, { force: true });
  assert.equal(retried.status, 0, `retry after rollback must succeed:\n${retried.stdout}\n${retried.stderr}`);
  assert.equal(parseJson(retried.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.deepEqual(readdirSync(root).filter((name) => name.includes('.rune-staging-') || name.includes('.rune-transaction-') || name.startsWith('.skylight-install-state-')), []);
});

test('b7 DOT-004: same normalized target is mutually exclusive while same-parent different targets do not block', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, async (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const targetA = path.join(root, 'appA');
  const targetB = path.join(root, 'appB');
  mkdirSync(targetA, { recursive: true });
  writeFileSync(path.join(targetA, 'old.txt'), 'old-a');
  mkdirSync(targetB, { recursive: true });
  writeFileSync(path.join(targetB, 'old.txt'), 'old-b');
  const signal = path.join(root, 'holding.signal');
  const faultDone = path.join(root, 'hold.done');
  const holdCommand = installStagingFaultCommand({
    faultFile: '*rune-staging*',
    faultBody: [
      'Set-Content -LiteralPath $env:SKYLIGHT_TEST_SIGNAL -Value "holding" -NoNewline',
      'Start-Sleep -Milliseconds 2500',
    ],
    extraArgs: '-Force -NoShortcuts',
  });
  const first = runPowerShellCommandAsync(holdCommand, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: targetA,
    SKYLIGHT_TEST_FAULT_DONE: faultDone,
    SKYLIGHT_TEST_FAULT_PATTERN: '*rune-staging*',
    SKYLIGHT_TEST_SIGNAL: signal,
  });
  assert.equal(await waitForPath(signal), true, 'first install must reach held staging point');
  const busy = installPackage(pkg, targetA, { force: true });
  assert.notEqual(busy.status, 0, 'same normalized target must be rejected while first install runs');
  assert.match(`${busy.stdout}\n${busy.stderr}`, /another install operation is in progress/);
  const other = installPackage(pkg, targetB, { force: true });
  assert.equal(other.status, 0, `different target under same parent must not be blocked:\n${other.stdout}\n${other.stderr}`);
  assert.equal(parseJson(other.stdout).ok, true);
  const firstResult = await first.done;
  assert.equal(firstResult.status, 0, `first held install must complete:\n${firstResult.stdout}\n${firstResult.stderr}`);
  const third = installPackage(pkg, targetA, { force: true });
  assert.equal(third.status, 0, `lock must be released after first completes:\n${third.stdout}\n${third.stderr}`);
});

test('b7 DOT-004: process exit during staging is recovered under the per-target lock on restart', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const faultDone = path.join(root, 'exit.done');
  const command = installStagingFaultCommand({
    faultFile: '*rune-staging*',
    faultBody: ['[Environment]::Exit(42)'],
    extraArgs: '-Force -NoShortcuts',
  });
  const crashed = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_FAULT_DONE: faultDone,
    SKYLIGHT_TEST_FAULT_PATTERN: '*rune-staging*',
  });
  assert.equal(crashed.status, 42, `injected process exit must terminate installer:\n${crashed.stdout}\n${crashed.stderr}`);
  assert.equal(readFileSync(path.join(target, 'old.txt'), 'utf8'), 'old-version', 'old tree must remain intact before restart');
  const recovered = installPackage(pkg, target, { force: true });
  assert.equal(recovered.status, 0, `restart after process exit must recover and install:\n${recovered.stdout}\n${recovered.stderr}`);
  assert.equal(parseJson(recovered.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.deepEqual(readdirSync(root).filter((name) => name.includes('.rune-staging-') || name.includes('.rune-transaction-') || name.startsWith('.skylight-install-state-')), [], 'restart recovery must leave no staging, transaction, or state residue');
});

test('b7 DOT-001: foreign leaf injected into the new root before manifest failure is preserved byte-for-byte', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const oldSnapshot = snapshotTree(target);
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const faultDone = path.join(root, 'manifest-fault.done');
  const command = installStagingFaultCommand({
    faultFile: '*install-manifest.json',
    faultBody: [
      'Set-Content -LiteralPath (Join-Path (Split-Path -Parent $ArgumentList[0]) "foreign-leaf.txt") -Value "FOREIGN-LEAF-BYTES" -NoNewline',
      'throw "simulated manifest write failure with foreign leaf"',
    ],
    extraArgs: '-Force -NoShortcuts',
  });
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_FAULT_DONE: faultDone,
    SKYLIGHT_TEST_FAULT_PATTERN: '*install-manifest.json',
  });
  assert.notEqual(result.status, 0, 'manifest failure with foreign leaf must fail install');
  assert.match(`${result.stdout}\n${result.stderr}`, /simulated manifest write failure with foreign leaf/);
  assertTreeUnchanged(target, oldSnapshot, 'old tree must remain complete byte-for-byte');
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  const foreignFiles = findNamedEntries(root, 'foreign-leaf.txt');
  assert.equal(foreignFiles.length, 1, 'foreign leaf must be preserved in the reported residual path, not deleted');
  assert.equal(readFileSync(foreignFiles[0], 'utf8'), 'FOREIGN-LEAF-BYTES', 'foreign leaf bytes must remain unchanged');
  assert.match(`${result.stdout}\n${result.stderr}`, /recovery path:/);
});

test('b7 DOT-001: foreign leaf injected during copy failure is preserved byte-for-byte with old version', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  writeFileSync(path.join(target, 'keep.bin'), Buffer.from([0, 1, 2, 3, 255]));
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const faultDone = path.join(root, 'copy-fault.done');
  const command = installStagingFaultCommand({
    faultFile: '*rune-staging*',
    faultBody: [
      'Set-Content -LiteralPath (Join-Path $env:SKYLIGHT_TEST_TARGET "foreign-during-copy.txt") -Value "FOREIGN-COPY-BYTES" -NoNewline',
      'throw "simulated copy failure with foreign leaf"',
    ],
    extraArgs: '-Force -NoShortcuts',
  });
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_FAULT_DONE: faultDone,
    SKYLIGHT_TEST_FAULT_PATTERN: '*rune-staging*',
  });
  assert.notEqual(result.status, 0, 'copy failure must fail install');
  assert.match(`${result.stdout}\n${result.stderr}`, /simulated copy failure with foreign leaf/);
  assert.equal(readFileSync(path.join(target, 'old.txt'), 'utf8'), 'old-version', 'old version files must remain intact');
  assert.deepEqual(readFileSync(path.join(target, 'keep.bin')), Buffer.from([0, 1, 2, 3, 255]));
  assert.equal(readFileSync(path.join(target, 'foreign-during-copy.txt'), 'utf8'), 'FOREIGN-COPY-BYTES', 'foreign leaf must remain byte-identical');
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
});

test('b7 DOT-002: committed cleanup fails on the second old-tree leaf after a real first deletion and never rolls back', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'a-first.txt'), 'FIRST-DELETABLE');
  writeFileSync(path.join(target, 'zzz-locked.txt'), 'LOCKED-SECOND-BYTES');
  const lockSignal = path.join(root, 'lock.signal');
  const command = [
    '$ErrorActionPreference = "Stop"',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*install-committed.json") {',
    '    $tx = Get-ChildItem -LiteralPath $env:SKYLIGHT_TEST_ROOT -Force | Where-Object { $_.Name -like "app.rune-transaction-*" } | Select-Object -First 1',
    '    if ($tx) {',
    '      $locked = Join-Path $tx.FullName "tree\\zzz-locked.txt"',
    '      if (Test-Path -LiteralPath $locked) {',
    '        $global:SkylightHold = [IO.File]::Open($locked, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)',
    '        Set-Content -LiteralPath $env:SKYLIGHT_TEST_LOCK_SIGNAL -Value "locked" -NoNewline',
    '      }',
    '    }',
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -NoShortcuts',
  ].join('\n');
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_ROOT: root,
    SKYLIGHT_TEST_LOCK_SIGNAL: lockSignal,
  });
  assert.equal(result.status, 0, `post-commit cleanup failure must not fail committed install:\n${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(lockSignal), true, 'fault injection must reach the post-commit lock point');
  assert.match(`${result.stderr}`, /post-commit old-tree cleanup failed/);
  assert.equal(parseJson(result.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true, 'new install executable must remain complete');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), true, 'new install manifest must remain complete');
  assert.equal(existsSync(path.join(target, '.skylight-install-committed.json')), true, 'commit marker must remain persisted');
  const transactions = findTransactionSibling(root, 'app');
  assert.equal(transactions.length, 1, 'partial old tree must be retained after mid-cleanup failure');
  const tree = path.join(root, transactions[0], 'tree');
  assert.equal(existsSync(path.join(tree, 'a-first.txt')), false, 'cleanup must have actually deleted the first leaf before failing');
  assert.equal(existsSync(path.join(tree, 'zzz-locked.txt')), true, 'locked second leaf must remain preserved');
  assert.equal(readFileSync(path.join(tree, 'zzz-locked.txt'), 'utf8'), 'LOCKED-SECOND-BYTES');
});


test('b7 DOT-004: a residual lock file name does not mean busy and is cleaned when the handle closes', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const key = createHash('sha256').update(target.toLowerCase()).digest('hex');
  const lockDir = path.join(os.tmpdir(), 'skylight-install-locks');
  mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `${key}.lock`);
  writeFileSync(lockPath, 'stale-residual-not-a-lock');
  const result = installPackage(pkg, target);
  assert.equal(result.status, 0, `residual lock file must not block install:\n${result.stdout}\n${result.stderr}`);
  assert.equal(parseJson(result.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.equal(existsSync(lockPath), false, 'exclusive lock handle cleanup must remove the residual lock file');
});

test('b7 DOT-002/004: process exit after commit marker keeps new install and restart recovery preserves old residual without rollback', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const command = [
    '$ErrorActionPreference = "Stop"',
    'function global:New-Object {',
    '  param([string]$TypeName, [object[]]$ArgumentList)',
    '  if ($TypeName -eq "System.IO.FileStream" -and $ArgumentList[0] -like "*.skylight-install-state-*.json" -and (Test-Path -LiteralPath (Join-Path $env:SKYLIGHT_TEST_TARGET ".skylight-install-committed.json"))) {',
    '    [Environment]::Exit(43)',
    '  }',
    '  Microsoft.PowerShell.Utility\\New-Object -TypeName $TypeName -ArgumentList $ArgumentList',
    '}',
    '& $env:SKYLIGHT_TEST_INSTALL -Target $env:SKYLIGHT_TEST_TARGET -Force -NoShortcuts',
  ].join('\n');
  const crashed = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
  });
  assert.equal(crashed.status, 43, `injected post-commit exit must terminate installer:\n${crashed.stdout}\n${crashed.stderr}`);
  assert.equal(existsSync(path.join(target, '.skylight-install-committed.json')), true, 'commit marker must be persistent before exit');
  assert.equal(existsSync(path.join(target, EXE_NAME)), true, 'committed new install must exist before restart');
  const firstTransactions = findTransactionSibling(root, 'app');
  assert.equal(firstTransactions.length, 1, 'old tree transaction must remain after post-commit process exit');
  assert.equal(readFileSync(path.join(root, firstTransactions[0], 'tree', 'old.txt'), 'utf8'), 'old-version');
  const recovered = installPackage(pkg, target, { force: true });
  assert.equal(recovered.status, 0, `restart after post-commit exit must recover and overwrite:\n${recovered.stdout}\n${recovered.stderr}`);
  assert.match(`${recovered.stderr}`, /post-commit old-tree cleanup deferred after restart/);
  assert.equal(parseJson(recovered.stdout).ok, true);
  assert.equal(existsSync(path.join(target, EXE_NAME)), true);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  const residualPath = path.join(root, firstTransactions[0], 'tree', 'old.txt');
  assert.equal(existsSync(residualPath), true, 'restart recovery must preserve the old residual without disk-snapshot deletion');
  assert.equal(readFileSync(residualPath, 'utf8'), 'old-version');
  assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('.skylight-install-state-')), [], 'pending state removed after recovery');
});

test('b7 DOT-001: foreign file added to the old tree during staging aborts before switch and preserves it', {
  skip: process.platform === 'win32' ? false : 'B7 package lifecycle scripts are Windows-only',
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  const externalSentinel = path.join(root, 'sentinel.txt');
  writeFileSync(externalSentinel, 'EXTERNAL-SENTINEL-BYTES');
  const faultDone = path.join(root, 'foreign.done');
  const command = installStagingFaultCommand({
    faultFile: '*rune-staging*',
    faultBody: [
      'Set-Content -LiteralPath (Join-Path $env:SKYLIGHT_TEST_TARGET "foreign-staging-window.txt") -Value "FOREIGN-WINDOW-BYTES" -NoNewline',
    ],
    extraArgs: '-Force -NoShortcuts',
  });
  const result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_INSTALL: path.join(pkg, 'install.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_FAULT_DONE: faultDone,
    SKYLIGHT_TEST_FAULT_PATTERN: '*rune-staging*',
  });
  assert.notEqual(result.status, 0, 'old tree modification during staging must fail install before switch');
  const output = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ');
  assert.match(output, /old install tree changed while staging/);
  assert.match(output, /recovery path:/);
  assert.equal(readFileSync(path.join(target, 'old.txt'), 'utf8'), 'old-version', 'old version must remain intact');
  assert.equal(readFileSync(path.join(target, 'foreign-staging-window.txt'), 'utf8'), 'FOREIGN-WINDOW-BYTES', 'foreign file must remain byte-identical');
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'EXTERNAL-SENTINEL-BYTES');
  assert.deepEqual(readdirSync(root).filter((name) => name.includes('.rune-transaction-') || name.includes('.rune-staging-') || name.startsWith('.skylight-install-state-')), [], 'failed pre-switch install must clean owned staging/state residue');
});
