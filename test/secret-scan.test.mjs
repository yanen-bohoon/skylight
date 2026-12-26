import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isArtifactPath,
  scanFiles,
  scanPrePush,
  scanRange,
  scanText,
} from '../scripts/security/scan-secrets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts/security/scan-secrets.mjs');

const fakePrivateKey = [
  ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' '),
  'MIIEowIBAAKCAQEAfake',
  ['-----END', 'RSA PRIVATE', 'KEY-----'].join(' '),
].join('\n');
const fakeToken = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
const fakePassword = ['password', '=', '"Sup3rSecretValue99"'].join(' ');
const fakeUrl = ['https://', 'alice', ':', 's3cr3tPass', '@', 'example.invalid', '/repo'].join('');

test('私钥块、token、凭据赋值、带凭据 URL 命中，输出只有规则名+文件:行号', () => {
  const text = [fakePrivateKey, fakeToken, fakePassword, fakeUrl].join('\n');
  const findings = scanText(text, { file: 'src/config.mjs' });
  const rules = new Set(findings.map((item) => item.rule));
  assert.ok(rules.has('private-key-block'));
  assert.ok(rules.has('token-pattern'));
  assert.ok(rules.has('credential-assignment'));
  assert.ok(rules.has('credential-url'));
  for (const finding of findings) {
    assert.deepEqual(Object.keys(finding).sort(), ['file', 'line', 'rule']);
  }
  const serialized = JSON.stringify(findings);
  for (const secret of ['Sup3rSecretValue99', 's3cr3tPass', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8', 'BEGIN RSA']) {
    assert.equal(serialized.includes(secret), false, 'finding 不得包含秘密原文');
  }
});

test('设备序列号/COM 路径/主机名/用户路径只在日志/归档/配置范围命中，源码与测试不误报', () => {
  const logText = [
    'port COM7 opened',
    'SN: ABC12345678',
    'hostname=build-box-01',
    'path=C:\\Users\\alice\\project\\firmware.bin',
  ].join('\n');
  const artifact = scanText(logText, { file: 'logs/serial.log' });
  const artifactRules = new Set(artifact.map((item) => item.rule));
  assert.ok(artifactRules.has('com-path'));
  assert.ok(artifactRules.has('device-serial'));
  assert.ok(artifactRules.has('hostname'));
  assert.ok(artifactRules.has('user-path-leak'));

  assert.equal(isArtifactPath('logs/serial.log'), true);
  assert.equal(isArtifactPath('deliverables/evidence/run.txt'), true);
  assert.equal(isArtifactPath('config/device.env'), true);
  assert.equal(isArtifactPath('test/serial.test.mjs'), false);
  assert.equal(isArtifactPath('host/serial-session.js'), false);

  const code = scanText(logText, { file: 'host/serial-session.js' });
  assert.deepEqual(code, [], '源码文件不应命中 artifact 作用域的硬件/路径规则');
});

test('真实清理后的样本不误报：占位符、环境变量引用、普通文档与测试文本', () => {
  const clean = [
    'const password = process.env.SKYLIGHT_PASSWORD;',
    'const apiKey = "example-placeholder";',
    'const token = "REDACTED";',
    '// This document mentions COM ports and serial devices only conceptually.',
    'test("opens COM7", () => {});',
  ].join('\n');
  assert.deepEqual(scanText(clean, { file: 'src/app.mjs' }), []);
  assert.deepEqual(scanText('product docs only: use COM port list via API', { file: 'docs/guide.md' }), []);

  const tempDir = mkdtempSync(path.join(tmpdir(), 'secret-clean-'));
  try {
    writeFileSync(path.join(tempDir, 'clean.log'), 'INFO started\nINFO stopped\n');
    assert.deepEqual(scanFiles(tempDir, ['clean.log']), []);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function runGit(repo, args) {
  const run = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

function makeRepo(t) {
  const repo = mkdtempSync(path.join(tmpdir(), 'secret-scan-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  runGit(repo, ['init', '-q']);
  runGit(repo, ['config', 'user.email', 'ci@example.invalid']);
  runGit(repo, ['config', 'user.name', 'CI']);
  return repo;
}

function commit(repo, files, message) {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(repo, relative);
    if (content === null) rmSync(full, { force: true });
    else {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
  }
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-q', '-m', message]);
  return runGit(repo, ['rev-parse', 'HEAD']);
}

test('CLI range/staged/files/pre-push 命中非零退出，只输出规则名+文件:行号且不回显秘密', (t) => {
  const repo = makeRepo(t);
  const cleanBase = commit(repo, { 'src/app.mjs': 'export const ok = true;\n' }, 'clean');
  const secretContent = `${fakeToken}\nCOM7\nSN: ABC12345678\n`;
  const bad = commit(repo, { 'logs/device.log': secretContent }, 'secret');

  const range = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', cleanBase, '--head', bad], { encoding: 'utf8' });
  assert.equal(range.status, 1);
  assert.match(range.stderr, /token-pattern: logs\/device\.log:1/);
  assert.match(range.stderr, /com-path: logs\/device\.log:2/);
  for (const secret of [fakeToken, 'ABC12345678']) {
    assert.equal(range.stdout.includes(secret), false);
    assert.equal(range.stderr.includes(secret), false);
  }

  const cleanRange = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', cleanBase, '--head', cleanBase], { encoding: 'utf8' });
  assert.equal(cleanRange.status, 0);

  const stagedFile = path.join(repo, 'logs/staged.log');
  writeFileSync(stagedFile, `${fakePassword}\n`);
  runGit(repo, ['add', 'logs/staged.log']);
  const staged = spawnSync(process.execPath, [CLI, '--repo', repo, '--staged'], { encoding: 'utf8' });
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /credential-assignment: logs\/staged\.log:1/);
  assert.equal(staged.stderr.includes('Sup3rSecretValue99'), false);

  const byFiles = spawnSync(process.execPath, [CLI, '--repo', repo, '--files', 'logs/device.log'], { encoding: 'utf8' });
  assert.equal(byFiles.status, 1);

  const prePush = spawnSync(
    process.execPath,
    [CLI, '--repo', repo, '--pre-push'],
    { encoding: 'utf8', input: `refs/heads/feature ${bad} refs/heads/main ${cleanBase}\n` },
  );
  assert.equal(prePush.status, 1);
  assert.match(prePush.stderr, /token-pattern: logs\/device\.log:1/);

  const noMode = spawnSync(process.execPath, [CLI, '--repo', repo], { encoding: 'utf8' });
  assert.equal(noMode.status, 2);
});

test('新增后删除的历史提交与分支更新仍命中，最终 diff 干净也不放过；不回显秘密', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'src/app.mjs': 'export const ok = true;\n' }, 'base');
  commit(repo, { 'logs/device.log': `${fakeToken}\n` }, 'add secret');
  const removed = commit(repo, { 'logs/device.log': null }, 'remove secret');
  const clean = commit(repo, { 'src/other.mjs': 'export const other = 1;\n' }, 'clean follow-up');

  for (const head of [removed, clean]) {
    const findings = scanRange({ repoRoot: repo, base, head });
    assert.ok(findings.some((item) => item.rule === 'token-pattern' && item.file === 'logs/device.log'));
    const cli = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', base, '--head', head], { encoding: 'utf8' });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /token-pattern: logs\/device\.log:1/);
    assert.equal(cli.stderr.includes(fakeToken), false);
    assert.equal(cli.stdout.includes(fakeToken), false);
  }

  const prePush = scanPrePush({
    repoRoot: repo,
    input: `refs/heads/feature ${clean} refs/heads/feature ${base}\n`,
  });
  assert.ok(prePush.some((item) => item.rule === 'token-pattern' && item.file === 'logs/device.log'));
  const prePushCli = spawnSync(
    process.execPath,
    [CLI, '--repo', repo, '--pre-push'],
    { encoding: 'utf8', input: `refs/heads/feature ${removed} refs/heads/feature ${base}\n` },
  );
  assert.equal(prePushCli.status, 1);
  assert.equal(prePushCli.stderr.includes(fakeToken), false);

  const cleanOnly = commit(repo, { 'src/clean.mjs': 'export const clean = true;\n' }, 'clean');
  const cleanRange = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', removed, '--head', cleanOnly], { encoding: 'utf8' });
  assert.equal(cleanRange.status, 0, cleanRange.stderr);
});

test('合并基线与改名进入敏感路径：远端分支前进后只扫新提交，但改名到日志路径仍命中', (t) => {
  const repo = makeRepo(t);
  const root = commit(repo, { 'src/app.mjs': 'export const ok = true;\n' }, 'root');
  runGit(repo, ['checkout', '-q', '-b', 'feature']);
  const moved = commit(repo, {
    'src/app.mjs': null,
    'logs/device.log': 'SN: ABC12345678\n',
  }, 'rename into artifact path');
  runGit(repo, ['checkout', '-q', '-']);
  // 目标分支并发前进新增干净文件：merge-base→head 只应包含 feature 提交。
  const advanced = commit(repo, { 'src/base-only.mjs': 'export const base = 1;\n' }, 'base advance');
  const findings = scanRange({ repoRoot: repo, base: advanced, head: moved });
  assert.ok(findings.some((item) => item.rule === 'device-serial' && item.file === 'logs/device.log'));

  const cleanRepo = makeRepo(t);
  const cleanBase = commit(cleanRepo, { 'src/app.mjs': 'export const ok = true;\n' }, 'base');
  const cleanHead = commit(cleanRepo, { 'src/clean.mjs': 'export const clean = true;\n' }, 'clean');
  assert.deepEqual(scanRange({ repoRoot: cleanRepo, base: cleanBase, head: cleanHead }), []);
  void root;
});
