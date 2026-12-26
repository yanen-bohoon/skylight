import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INTEGRITY_RULES,
  checkTestIntegrity,
  evaluateFilePair,
  mandatoryTitlesFromMap,
} from '../scripts/ci/check-test-integrity.mjs';
import { loadRequirementsMap } from '../scripts/ci/requirements-map.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts/ci/check-test-integrity.mjs');

function runGit(repo, args) {
  const run = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

function makeRepo(t) {
  const repo = mkdtempSync(path.join(tmpdir(), 'test-integrity-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  runGit(repo, ['init', '-q']);
  runGit(repo, ['config', 'user.email', 'ci@example.invalid']);
  runGit(repo, ['config', 'user.name', 'CI']);
  return repo;
}

function commit(repo, files, message) {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(repo, relative);
    if (content === null) {
      rmSync(full, { force: true });
    } else {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
  }
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-q', '-m', message]);
  return runGit(repo, ['rev-parse', 'HEAD']);
}

const BASE_TEST = [
  "import { test } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "test('first behavior', () => { assert.equal(1 + 1, 2); });",
  "test('second behavior', () => { assert" + ".deepEqual([1], [1]); });",
].join('\n') + '\n';

function checkPair(repo, base, head, options = {}) {
  return checkTestIntegrity({ repoRoot: repo, base, head, mandatoryTests: new Map(), ...options });
}

test('正常代码/测试新增与追加通过；不误伤新用例', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'test/stable.test.mjs': BASE_TEST }, 'base');
  const head = commit(repo, {
    'test/stable.test.mjs': `${BASE_TEST}test('third behavior', () => { assert.equal(2 + 2, 4); });\n`,
    'test/new-suite.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('new', () => { assert.ok(true === true); });\n",
  }, 'head');
  const result = checkPair(repo, base, head);
  assert.deepEqual(result.violations, []);
  assert.equal(result.filesChecked, 2);
});

test('删除测试文件、删除/改名测试用例都会红', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'test/stable.test.mjs': BASE_TEST }, 'base');

  const deleted = commit(repo, { 'test/stable.test.mjs': null }, 'delete file');
  assert.ok(checkPair(repo, base, deleted).violations.some((item) => item.rule === 'deleted-test-file'));

  const renamed = commit(repo, {
    'test/stable.test.mjs': BASE_TEST.replace('second behavior', 'renamed behavior'),
  }, 'rename test');
  assert.ok(checkPair(repo, base, renamed).violations.some((item) => item.rule === 'removed-test'));
});

test('新增无理由 skip/todo、必跑映射测试 skip、.only 都会红；有条件且带理由的 skip 不误伤', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'test/stable.test.mjs': BASE_TEST }, 'base');

  const skipped = commit(repo, {
    'test/stable.test.mjs': `${BASE_TEST}test${'.skip'}('skipped', () => { assert.ok(1); });\n`,
  }, 'skip');
  assert.ok(checkPair(repo, base, skipped).violations.some((item) => item.rule === 'new-skip'));

  const skippedTrue = commit(repo, {
    'test/stable.test.mjs': `${BASE_TEST}test('conditional', { ${'skip'}: ${'true'} }, () => { assert.ok(1); });\n`,
  }, 'skip true');
  assert.ok(checkPair(repo, base, skippedTrue).violations.some((item) => item.rule === 'new-skip'));

  const mandatory = mandatoryTitlesFromMap(loadRequirementsMap());
  const mandatoryRepo = makeRepo(t);
  const mandatoryBase = commit(mandatoryRepo, {
    'test/debug-five-tools.test.mjs': BASE_TEST,
  }, 'base');
  const mandatoryHead = commit(mandatoryRepo, {
    'test/debug-five-tools.test.mjs': `${BASE_TEST}test('mandatory extra', { skip: process.platform !== 'win32' ? 'Windows only' : false }, () => { assert.ok(1); });\n`,
  }, 'mandatory skip');
  const mandatoryResult = checkTestIntegrity({
    repoRoot: mandatoryRepo, base: mandatoryBase, head: mandatoryHead, mandatoryTests: mandatory,
  });
  assert.ok(mandatoryResult.violations.some((item) => item.rule === 'mandatory-test-skip'));

  const reasoned = commit(repo, {
    'test/stable.test.mjs': `${BASE_TEST}test('platform only', { skip: process.platform !== 'win32' ? 'Windows only' : false }, () => { assert.ok(1); });\n`,
  }, 'reasoned skip');
  assert.deepEqual(checkPair(repo, base, reasoned).violations, []);

  const focused = commit(repo, {
    'test/stable.test.mjs': BASE_TEST.replace("test('first behavior'", "test" + ".only('first behavior'"),
  }, 'only');
  assert.ok(checkPair(repo, base, focused).violations.some((item) => item.rule === 'focused-test'));
});

test('断言减少、恒真/自比较弱化断言都会红', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'test/stable.test.mjs': BASE_TEST }, 'base');
  const removed = commit(repo, {
    'test/stable.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('first behavior', () => { assert.equal(1 + 1, 2); });",
      "test('second behavior', () => { });",
    ].join('\n') + '\n',
  }, 'remove assertion');
  assert.ok(checkPair(repo, base, removed).violations.some((item) => item.rule === 'removed-assertion'));

  const weakened = commit(repo, {
    'test/stable.test.mjs': BASE_TEST.replace("assert" + ".deepEqual([1], [1])", "assert" + ".ok(" + "true)"),
  }, 'weaken assertion');
  assert.ok(checkPair(repo, base, weakened).violations.some((item) => item.rule === 'weakened-assertion'));

  const selfEqual = commit(repo, {
    'test/stable.test.mjs': `${BASE_TEST}test('self', () => { const value = 1; ${'assert'}.${'equal'}(value, value); });\n`,
  }, 'self equal');
  assert.ok(checkPair(repo, base, selfEqual).violations.some((item) => item.rule === 'weakened-assertion'));
});

test('删除受保护守卫文件/移动改名都会红；head 内 inline waiver 不能自授权绕过', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, {
    'test/stable.test.mjs': BASE_TEST,
    'scripts/ci/check-test-integrity.mjs': '// guard\n',
  }, 'base');

  const deletedGuard = commit(repo, {
    'scripts/ci/check-test-integrity.mjs': null,
  }, 'delete guard');
  assert.ok(checkPair(repo, base, deletedGuard).violations.some((item) => item.rule === 'deleted-guard-file'));

  const movedRepo = makeRepo(t);
  const movedBase = commit(movedRepo, {
    'test/stable.test.mjs': BASE_TEST,
    'scripts/ci/check-test-integrity.mjs': '// guard\n',
  }, 'base');
  const moved = commit(movedRepo, {
    'scripts/ci/check-test-integrity.mjs': null,
    'scripts/ci/check-test-integrity-copy.mjs': '// guard\n',
  }, 'move guard');
  assert.ok(checkPair(movedRepo, movedBase, moved).violations.some((item) => item.rule === 'moved-guard-file'));

  const waivedRepo = makeRepo(t);
  const waivedBase = commit(waivedRepo, {
    'test/stable.test.mjs': BASE_TEST,
    'scripts/ci/check-test-integrity.mjs': '// guard\n',
  }, 'base');
  const waived = commit(waivedRepo, {
    'test/stable.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      '// test-integrity-waiver: moved to another suite in follow-up PR',
      "test('first behavior', () => { });",
      "test('second behavior', () => { assert" + ".deepEqual([1], [1]); });",
    ].join('\n') + '\n',
  }, 'waiver cannot weaken');
  const waivedResult = checkPair(waivedRepo, waivedBase, waived);
  assert.ok(waivedResult.violations.some((item) => item.rule === 'removed-assertion'));
  assert.ok(waivedResult.violations.some((item) => item.rule === 'weakened-assertion'));

  const mandatory = mandatoryTitlesFromMap(loadRequirementsMap());
  const mandatoryRepo = makeRepo(t);
  const mandatoryBase = commit(mandatoryRepo, {
    'test/debug-five-tools.test.mjs': BASE_TEST,
  }, 'base');
  const mandatoryWaived = commit(mandatoryRepo, {
    'test/debug-five-tools.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      '// test-integrity-waiver: 自授权应被拒绝',
      "test('first behavior', () => { assert.equal(1 + 1, 2); });",
      "test('second behavior', () => { assert" + ".deepEqual([1], [1]); });",
      "test('mandatory waived', { skip: process.platform !== 'win32' ? 'Windows only' : false }, () => { assert.ok(1); });",
    ].join('\n') + '\n',
  }, 'mandatory waiver');
  const mandatoryResult = checkTestIntegrity({
    repoRoot: mandatoryRepo, base: mandatoryBase, head: mandatoryWaived, mandatoryTests: mandatory,
  });
  assert.ok(mandatoryResult.violations.some((item) => item.rule === 'mandatory-test-skip'));

  const waivedDelete = commit(waivedRepo, { 'test/stable.test.mjs': null }, 'delete test file');
  assert.ok(checkPair(waivedRepo, waivedBase, waivedDelete).violations.some((item) => item.rule === 'deleted-test-file'));
});

test('分支并发前进：只按 merge-base→head 检查，目标分支新增测试不算 PR 删除', (t) => {
  const repo = makeRepo(t);
  const root = commit(repo, {
    'test/stable.test.mjs': BASE_TEST,
    'src/app.mjs': 'export const base = 1;\n',
  }, 'root');
  runGit(repo, ['checkout', '-q', '-b', 'feature']);
  const featureHead = commit(repo, {
    'src/feature.mjs': 'export const feature = 1;\n',
  }, 'feature');
  runGit(repo, ['checkout', '-q', '-']);
  const advancedBase = commit(repo, {
    'test/base-only.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('base advance', () => { assert" + ".equal(1, 1); });\n",
    'test/stable.test.mjs': `${BASE_TEST}test('base added', () => { assert` + `.equal(2, 2); });\n`,
  }, 'base advance');
  const clean = checkTestIntegrity({ repoRoot: repo, base: advancedBase, head: featureHead, mandatoryTests: new Map() });
  assert.deepEqual(clean.violations, []);

  runGit(repo, ['checkout', '-q', 'feature']);
  const deleting = commit(repo, { 'test/stable.test.mjs': null }, 'feature deletes pre-existing test');
  const red = checkTestIntegrity({ repoRoot: repo, base: advancedBase, head: deleting, mandatoryTests: new Map() });
  assert.ok(red.violations.some((item) => item.rule === 'deleted-test-file'));
});

test('变异红证：移除任一条守卫规则，对应违规样本就会被放行（证明测试会红）', () => {
  const base = "test('old title', () => { assert.ok(1); });\n";
  const head = "test('new title', () => { assert.ok(1); });\n";
  const full = evaluateFilePair({ file: 'test/x.test.mjs', base, head, addedLines: [head.trim()] });
  assert.ok(full.some((item) => item.rule === 'removed-test'));
  const weakenedRules = INTEGRITY_RULES.filter((rule) => rule.id !== 'removed-test');
  const weakened = evaluateFilePair({ file: 'test/x.test.mjs', base, head, addedLines: [head.trim()], rules: weakenedRules });
  assert.deepEqual(weakened, [], '去掉 removed-test 规则后该样本会漏过，说明现有用例能抓住守卫削弱');
  for (const id of ['deleted-test-file', 'removed-test', 'new-skip', 'focused-test', 'removed-assertion', 'weakened-assertion']) {
    assert.ok(INTEGRITY_RULES.some((rule) => rule.id === id), `缺少守卫规则 ${id}`);
  }
});

test('CLI：必须显式传 base/head，违规非零退出，干净差异退出 0', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'test/stable.test.mjs': BASE_TEST }, 'base');
  const clean = commit(repo, { 'test/clean.test.mjs': "import { test } from 'node:test';\ntest('ok', () => {});\n" }, 'clean');
  const cleanRun = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', base, '--head', clean], { encoding: 'utf8' });
  assert.equal(cleanRun.status, 0, cleanRun.stderr);

  const missingArgs = spawnSync(process.execPath, [CLI, '--repo', repo], { encoding: 'utf8' });
  assert.equal(missingArgs.status, 2);

  const bad = commit(repo, { 'test/stable.test.mjs': null }, 'delete');
  const badRun = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', clean, '--head', bad], { encoding: 'utf8' });
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /deleted-test-file/);
});
