import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REQUIRED_FILES } from '../scripts/ci/required-files.mjs';
import { checkRequiredFiles } from '../scripts/ci/check-required-files.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK_SCRIPT = path.join(ROOT, 'scripts', 'ci', 'check-required-files.mjs');

function materialize(root) {
  for (const relative of REQUIRED_FILES) {
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, 'fixture\n', 'utf8');
  }
}

test('CI required-file gate: single protected manifest is used by workflow and real repo passes', () => {
  assert.ok(REQUIRED_FILES.length > 0);
  assert.deepEqual(checkRequiredFiles({ root: ROOT }), { ok: true, missing: [] });
  const workflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'pr-ci.yml'), 'utf8');
  assert.match(workflow, /node scripts\/ci\/check-required-files\.mjs/);
  const protectedRequired = [
    'test/encoding.test.mjs',
    'test/manifest.test.mjs',
    'test/client-registry.test.mjs',
    'test/host-lock.test.mjs',
    'test/device-lifecycle-rework.test.mjs',
  ];
  for (const file of protectedRequired) {
    assert.ok(REQUIRED_FILES.includes(file), `受保护清单必须保留 ${file}`);
  }
});

test('CI required-file gate: emptying or deleting any single protected file fails closed', (t) => {
  const temp = mkdtempSync(path.join(tmpdir(), 'ci-required-files-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  materialize(temp);
  assert.deepEqual(checkRequiredFiles({ root: temp }), { ok: true, missing: [] });

  for (const relative of REQUIRED_FILES) {
    const full = path.join(temp, relative);
    const original = readFileSync(full);

    writeFileSync(full, '', 'utf8');
    const emptied = checkRequiredFiles({ root: temp });
    assert.equal(emptied.ok, false, `删空 ${relative} 必须被门禁拒绝`);
    assert.deepEqual(emptied.missing, [relative], `删空 ${relative} 只应报告它自己`);

    unlinkSync(full);
    const deleted = checkRequiredFiles({ root: temp });
    assert.equal(deleted.ok, false, `删除 ${relative} 必须被门禁拒绝`);
    assert.deepEqual(deleted.missing, [relative], `删除 ${relative} 只应报告它自己`);

    writeFileSync(full, original);
  }

  const sample = REQUIRED_FILES[0];
  writeFileSync(path.join(temp, sample), '', 'utf8');
  const cli = spawnSync(process.execPath, [CHECK_SCRIPT, temp], { encoding: 'utf8', windowsHide: true });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stderr, new RegExp(sample.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});
