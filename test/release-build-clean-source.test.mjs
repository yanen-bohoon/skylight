import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts', 'b7-build-release.ps1');

function findPowerShell() {
  if (process.platform !== 'win32') return null;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const full = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell.exe';
}

test('b7-build-release.ps1：Git 失败 fail-closed 且 RequireCleanSource 禁止与 SkipBuild 同用', (t) => {
  const powershell = findPowerShell();
  if (powershell === null) {
    t.skip('b7-build-release.ps1 PowerShell regression is Windows-only');
    return;
  }
  const temp = mkdtempSync(path.join(os.tmpdir(), 'b7-clean-source-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const combined = (result) => `${result.stdout}\n${result.stderr}`.replace(/\s+/g, ' ');
  const baseArgs = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
    '-OutRoot', temp, '-TargetDir', temp, '-NodeRuntime', temp, '-RuneSource', temp,
  ];

  const conflict = spawnSync(powershell, [...baseArgs, '-SkipBuild', '-RequireCleanSource'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(conflict.status, 0, 'RequireCleanSource 与 SkipBuild 同用必须失败');
  assert.match(
    combined(conflict),
    /-RequireCleanSource cannot be combined with -SkipBuild/,
  );

  const badGitDir = spawnSync(powershell, [...baseArgs, '-RequireCleanSource'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_DIR: path.join(temp, 'missing-git-dir') },
  });
  assert.notEqual(badGitDir.status, 0, 'git rev-parse 失败必须 fail-closed');
  assert.match(
    combined(badGitDir),
    /git rev-parse HEAD failed with exit code 128/,
  );

  const badIndex = spawnSync(powershell, [...baseArgs, '-RequireCleanSource'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_INDEX_FILE: temp },
  });
  assert.notEqual(badIndex.status, 0, 'git status 失败必须 fail-closed');
  assert.match(
    combined(badIndex),
    /git status failed with exit code 128/,
  );
});
