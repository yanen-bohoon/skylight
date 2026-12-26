import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_DIR = path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts', 'b7-package');
const EXE_NAME = '\u660e\u7a97.exe';
const LNK_NAME = '\u660e\u7a97.lnk';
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

function installPackage(pkg, target, { force = false, noShortcuts = true, desktop = '', startMenu = '' } = {}) {
  const args = ['-Target', target];
  if (force) args.push('-Force');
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
  let result = installPackage(pkg, target, { force: true });
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  const currentSentinel = path.join(target, 'current.txt');
  writeFileSync(currentSentinel, 'current-version');
  const manifest = readManifest(target);
  const backup = manifest.backup;
  assert.ok(backup && existsSync(backup), 'install with -Force must create a backup');
  const backupSentinel = path.join(backup, 'old.txt');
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
  result = installPackage(pkg, otherTarget, { force: true });
  assert.equal(result.status, 0);
  const otherBackup = readManifest(otherTarget).backup;
  result = runPowerShellFile(path.join(pkg, 'rollback.ps1'), ['-Target', target, '-Backup', otherBackup]);
  assert.notEqual(result.status, 0, 'backup from another installation must be rejected');
  assertCurrentIntact(target, 'current.txt', 'current-version');
  assert.equal(existsSync(path.join(otherBackup, 'old.txt')), true);

  // Tampered manifest backup metadata must fail closed when no explicit backup is given.
  const tampered = structuredClone(manifest);
  tampered.backup = victim;
  writeManifest(target, tampered);
  result = runPowerShellFile(path.join(pkg, 'rollback.ps1'), ['-Target', target]);
  assert.notEqual(result.status, 0, 'tampered manifest backup must be rejected');
  assertCurrentIntact(target, 'current.txt', 'current-version');
  assert.equal(readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'keep');
});

test('b7 rollback: restores the previous tree and removes only the replacement afterward', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  const desktop = path.join(root, 'desktop');
  const startMenu = path.join(root, 'programs');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  let result = installPackage(pkg, target, { force: true, desktop, startMenu, noShortcuts: false });
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  const manifest = readManifest(target);
  const backup = manifest.backup;
  const shortcutPaths = manifest.shortcuts.map((entry) => entry.path);

  result = runPowerShellFile(path.join(pkg, 'rollback.ps1'), ['-Target', target]);
  assert.equal(result.status, 0, `rollback failed:\n${result.stdout}\n${result.stderr}`);
  const rollbackResult = parseJson(result.stdout);
  assert.equal(rollbackResult.ok, true);
  assert.equal(rollbackResult.restored, true);
  assert.equal(rollbackResult.previousInstallRemoved, true);
  assert.equal(readFileSync(path.join(target, 'old.txt'), 'utf8'), 'old-version');
  assert.equal(existsSync(path.join(target, EXE_NAME)), false);
  assert.equal(existsSync(path.join(target, 'install-manifest.json')), false);
  assert.equal(existsSync(backup), false);
  for (const shortcut of shortcutPaths) assert.equal(existsSync(shortcut), false);
  const leftovers = readdirSync(root).filter((name) => name.includes('.rune-rollback-current-'));
  assert.deepEqual(leftovers, []);
});

test('b7 rollback: a failed backup move restores the current installation intact', {
  skip: WINDOWS_ONLY,
}, (t) => {
  const root = createWorkspace(t);
  const pkg = createPackage(root);
  const target = path.join(root, 'app');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'old.txt'), 'old-version');
  let result = installPackage(pkg, target, { force: true });
  assert.equal(result.status, 0, `install failed:\n${result.stdout}\n${result.stderr}`);
  const currentSentinel = path.join(target, 'current.txt');
  writeFileSync(currentSentinel, 'current-version');
  const manifest = readManifest(target);
  const backup = manifest.backup;
  assert.ok(backup && existsSync(backup));

  const command = [
    'function global:Move-Item {',
    '  param([string]$LiteralPath, [string]$Destination)',
    "  if ($LiteralPath -eq $env:SKYLIGHT_TEST_FAIL_MOVE_FROM) { throw 'simulated move failure' }",
    '  Microsoft.PowerShell.Management\\Move-Item -LiteralPath $LiteralPath -Destination $Destination',
    '}',
    '& $env:SKYLIGHT_TEST_ROLLBACK -Target $env:SKYLIGHT_TEST_TARGET -Backup $env:SKYLIGHT_TEST_BACKUP',
  ].join('\n');
  result = runPowerShellCommand(command, {
    SKYLIGHT_TEST_FAIL_MOVE_FROM: backup,
    SKYLIGHT_TEST_ROLLBACK: path.join(pkg, 'rollback.ps1'),
    SKYLIGHT_TEST_TARGET: target,
    SKYLIGHT_TEST_BACKUP: backup,
  });
  assert.notEqual(result.status, 0, 'simulated move failure must fail rollback');
  assert.match(`${result.stdout}\n${result.stderr}`, /simulated move failure/);
  assertCurrentIntact(target, 'current.txt', 'current-version');
  assert.equal(readFileSync(path.join(backup, 'old.txt'), 'utf8'), 'old-version');
  assert.equal(existsSync(path.join(backup, '.skylight-backup.json')), true);
  const leftovers = readdirSync(root).filter((name) => name.includes('.rune-rollback-current-'));
  assert.deepEqual(leftovers, []);
});
