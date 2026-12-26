import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CATEGORIES,
  classifyFailures,
  loadKnownBaselines,
  parseTestFailures,
  redactSecrets,
} from '../scripts/ci/classify-failures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts/ci/classify-failures.mjs');

function specLog(blocks) {
  return blocks.map((block) => [
    `test at ${block.file}:${block.line}:1`,
    `✖ ${block.title} (12.3ms)`,
    `  AssertionError [ERR_ASSERTION]: ${block.message}`,
    '',
  ].join('\n')).join('\n');
}

test('失败分类：基线（WSL .p4.sock）、网络、需求歧义、新增各自归类', () => {
  const log = specLog([
    {
      title: 'createMainHost: 隔离实例照常拿锁，但跳过存储根/launcher 迁移',
      file: 'test/host-isolation.test.mjs', line: 240,
      message: "The input did not match /\\.p4$/; actual '/tmp/skylight.p4.sock'",
    },
    {
      title: 'ssh connect times out',
      file: 'test/ssh-connect.test.mjs', line: 12,
      message: 'connect ECONNRESET registry.npmjs.org',
    },
    {
      title: 'requirements map check',
      file: 'test/requirements-traceability.test.mjs', line: 8,
      message: '缺少核心需求映射 REQ-DEBUG-A1',
    },
    {
      title: 'new behavior broke',
      file: 'test/host-contract.test.mjs', line: 99,
      message: 'expected 2 but got 3',
    },
  ]);
  const parsed = parseTestFailures(log);
  assert.equal(parsed.length, 4);
  assert.ok(parsed.every((failure) => typeof failure.file === 'string'));
  const result = classifyFailures(log, { baselines: loadKnownBaselines() });
  assert.deepEqual(result.counts, { baseline: 1, network: 1, flaky: 0, 'requirement-ambiguity': 1, new: 1 });
  assert.equal(result.total, 4);
  assert.equal(result.actionable, 2);
  assert.equal(result.failures.find((item) => item.category === 'baseline').baselineId, 'wsl-p4-sock-path');
  assert.equal(result.failures.find((item) => item.category === 'network').file, 'test/ssh-connect.test.mjs');
  assert.equal(result.failures.find((item) => item.category === 'requirement-ambiguity').line, 8);
  assert.equal(result.failures.find((item) => item.category === 'new').test, 'new behavior broke');
  for (const category of CATEGORIES) assert.ok(category in result.counts);
});

test('偶发检测：重跑通过归为 flaky，重跑仍失败归为 new（可复现）', () => {
  const log = specLog([{
    title: 'flaky candidate',
    file: 'test/flaky.test.mjs', line: 5,
    message: 'expected 1 but got 2',
  }]);
  const passedOnRerun = classifyFailures(log, { baselines: [], rerun: () => true });
  assert.equal(passedOnRerun.counts.flaky, 1);
  assert.equal(passedOnRerun.actionable, 0);
  assert.equal(passedOnRerun.failures[0].rerunPassed, true);

  const reproduced = classifyFailures(log, { baselines: [], rerun: () => false });
  assert.equal(reproduced.counts.new, 1);
  assert.equal(reproduced.actionable, 1);
  assert.equal(reproduced.failures[0].rerunPassed, false);
});

test('TAP 报告器失败也能解析，skip 不计失败', () => {
  const log = [
    'TAP version 13',
    'ok 1 - passing',
    'ok 2 - skipped # SKIP not on this platform',
    'not ok 3 - broken tap test',
    '  ---',
    '  error: boom',
    '  ...',
    '1..3',
    '# tests 3',
    '# fail 1',
  ].join('\n');
  const parsed = parseTestFailures(log);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].test, 'broken tap test');
  assert.match(parsed[0].message, /boom/);
});

test('分类摘要脱敏：不打印失败原文里的 token、私钥块、口令或带凭据 URL', () => {
  const fakeKey = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----'].join(' ');
  const fakeToken = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  const fakePassword = ['password', '=', '"Sup3rSecretValue99"'].join(' ');
  const log = specLog([{
    title: 'secret leak failure',
    file: 'test/example.test.mjs', line: 1,
    message: `${fakeKey}\n${fakeToken}\n${fakePassword}\nhttps://user:pass123@example.invalid/x`,
  }]);
  const result = classifyFailures(log, { baselines: [] });
  const rendered = JSON.stringify(result);
  for (const secret of [fakeToken, 'Sup3rSecretValue99', 'pass123', fakeKey]) {
    assert.equal(rendered.includes(secret), false, '摘要不得回显秘密原文');
  }
  const redacted = redactSecrets(`token ${fakeToken} ${fakeKey} ${fakePassword}`);
  assert.equal(redacted.includes(fakeToken), false);
  assert.equal(redacted.includes(fakeKey), false);
  assert.equal(redacted.includes('Sup3rSecretValue99'), false);
  assert.match(redacted, /REDACTED/);
});

test('CLI：只含基线失败时非阻塞退出 0；存在新增失败退出 1；输出不回显秘密', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'failure-triage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baselineLog = path.join(dir, 'baseline.log');
  writeFileSync(baselineLog, specLog([{
    title: 'createMainHost: 隔离实例照常拿锁，但跳过存储根/launcher 迁移',
    file: 'test/host-isolation.test.mjs', line: 240,
    message: "actual '/tmp/skylight.p4.sock'",
  }]));
  const baselineRun = spawnSync(process.execPath, [CLI, '--log', baselineLog, '--json'], { encoding: 'utf8' });
  assert.equal(baselineRun.status, 0, baselineRun.stderr);
  assert.match(baselineRun.stdout, /"baseline": 1/);

  const newLog = path.join(dir, 'new.log');
  const fakeToken = ['ghp', '_', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'].join('');
  writeFileSync(newLog, specLog([{
    title: 'new failure', file: 'test/new.test.mjs', line: 3, message: `token ${fakeToken}`,
  }]));
  const newRun = spawnSync(process.execPath, [CLI, '--log', newLog], { encoding: 'utf8' });
  assert.equal(newRun.status, 1);
  assert.equal(newRun.stdout.includes(fakeToken), false);
  assert.equal(newRun.stderr.includes(fakeToken), false);
  assert.match(newRun.stdout, /\[new\]/);
});
