import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  REQUIRED_REQUIREMENT_IDS,
  ROOT,
  loadRequirementsMap,
  runAcceptanceTests,
  validateRequirementsMap,
} from '../scripts/ci/requirements-map.mjs';

const map = loadRequirementsMap();

const cloneMap = () => JSON.parse(JSON.stringify(map));

test('需求映射表结构完整：核心需求无缺项、来源锚点存在、验收测试真实声明', () => {
  const { violations, requirements } = validateRequirementsMap(map);
  assert.deepEqual(violations, []);
  assert.equal(requirements.length, REQUIRED_REQUIREMENT_IDS.length);
  for (const required of REQUIRED_REQUIREMENT_IDS) {
    assert.ok(requirements.some((entry) => entry.id === required), `缺少核心需求映射 ${required}`);
  }
});

test('缺映射会红：删除任一核心需求条目即报缺项', () => {
  const mutated = cloneMap();
  mutated.requirements = mutated.requirements.filter((entry) => entry.id !== 'REQ-DEBUG-A1');
  const { violations } = validateRequirementsMap(mutated);
  assert.ok(violations.some((line) => line.includes('缺少核心需求映射 REQ-DEBUG-A1')), violations.join('\n'));
});

test('失效链接会红：不存在的测试文件、改名的测试标题、失效的需求来源锚点都拒绝', () => {
  const missingFile = cloneMap();
  missingFile.requirements[0].acceptance[0].file = 'test/does-not-exist.test.mjs';
  assert.ok(
    validateRequirementsMap(missingFile).violations.some((line) => line.includes('验收测试文件不存在')),
  );

  const missingTitle = cloneMap();
  missingTitle.requirements[0].acceptance[0].test = 'renamed acceptance test that no longer exists';
  assert.ok(
    validateRequirementsMap(missingTitle).violations.some((line) => line.includes('中找不到验收测试')),
  );

  const missingSource = cloneMap();
  missingSource.requirements[0].source.marker = '| A999 |';
  assert.ok(
    validateRequirementsMap(missingSource).violations.some((line) => line.includes('不含锚点')),
  );

  const emptyAcceptance = cloneMap();
  emptyAcceptance.requirements[0].acceptance = [];
  assert.ok(
    validateRequirementsMap(emptyAcceptance).violations.some((line) => line.includes('缺少可执行验收映射')),
  );
});

test('需求来源文档确实在仓库里存在且不是空壳', () => {
  for (const entry of map.requirements) {
    const file = path.join(ROOT, entry.source.file);
    assert.ok(existsSync(file), `${entry.id} 来源不存在 ${entry.source.file}`);
    assert.ok(readFileSync(file, 'utf8').includes(entry.source.marker), `${entry.id} 锚点缺失`);
  }
});

test('运行阶段：映射测试 skip、失败、缺失、进程非零退出都不会被当作通过', () => {
  const one = {
    schema: 1,
    requirements: [{
      id: 'REQ-DEMO',
      title: 'demo',
      source: { file: 'specs/debug-five-tools-contract.md', marker: '| A1 |' },
      acceptance: [{ file: 'test/demo.test.mjs', test: 'demo acceptance' }],
    }],
  };
  const fakeRun = (stdout, status = 0, error = null) => () => ({ stdout, status, error });
  const green = runAcceptanceTests(one, {
    root: ROOT,
    spawnSyncImpl: fakeRun('ok 1 - demo acceptance\n# pass 1\n'),
  });
  assert.deepEqual(green.violations, []);
  assert.equal(green.testsVerified, 1);

  const skipped = runAcceptanceTests(one, {
    root: ROOT,
    spawnSyncImpl: fakeRun('ok 1 - demo acceptance # SKIP not available\n'),
  });
  assert.ok(skipped.violations.some((line) => line.includes('被跳过')));

  const failed = runAcceptanceTests(one, {
    root: ROOT,
    spawnSyncImpl: fakeRun('not ok 1 - demo acceptance\n', 1),
  });
  assert.ok(failed.violations.some((line) => line.includes('退出码 1')));
  assert.ok(failed.violations.some((line) => line.includes('验收测试失败')));

  const absent = runAcceptanceTests(one, {
    root: ROOT,
    spawnSyncImpl: fakeRun('ok 1 - something else\n'),
  });
  assert.ok(absent.violations.some((line) => line.includes('未执行验收测试')));

  const crashed = runAcceptanceTests(one, {
    root: ROOT,
    spawnSyncImpl: fakeRun('', null, Object.assign(new Error('spawn failed'), { code: 'EPERM' })),
  });
  assert.ok(crashed.violations.some((line) => line.includes('测试进程无法启动')));
});
