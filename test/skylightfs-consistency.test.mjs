import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_DIR = path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts', 'b7-package');
const SCRIPT_NAMES = ['install.ps1', 'rollback.ps1', 'uninstall.ps1'];
const FS_HELPER_HEADER = 'function Ensure-FsHelper {';
const HERE_STRING_END = "\n'@\n}\n";

function firstMismatchLine(left, right) {
  const leftLines = left.split('\n');
  const rightLines = right.split('\n');
  let index = 0;
  while (index < leftLines.length && index < rightLines.length && leftLines[index] === rightLines[index]) index += 1;
  return {
    line: index + 1,
    left: leftLines[index] ?? '<missing>',
    right: rightLines[index] ?? '<missing>',
  };
}

function extractFsHelper(source, name) {
  const start = source.indexOf(FS_HELPER_HEADER);
  assert.notEqual(start, -1, `${name} 缺少 Ensure-FsHelper`);
  assert.equal(
    source.indexOf(FS_HELPER_HEADER, start + FS_HELPER_HEADER.length),
    -1,
    `${name} 存在多个 Ensure-FsHelper 定义`,
  );
  const end = source.indexOf(HERE_STRING_END, start);
  assert.notEqual(end, -1, `${name} 的 Ensure-FsHelper 缺少 C# here-string 结束标记`);
  const block = source.slice(start, end + HERE_STRING_END.length);
  assert.match(block, /public static class SkylightFs \{/, `${name} 内嵌片段缺少 SkylightFs 类`);
  assert.match(block, /public sealed class SkylightDirGuard : IDisposable \{/, `${name} 内嵌片段缺少 SkylightDirGuard`);
  assert.equal(
    (source.match(/public static class SkylightFs \{/g) ?? []).length,
    1,
    `${name} 存在多个 SkylightFs 类定义`,
  );
  return block;
}

test('SkylightFs embedded helper stays identical across b7-package install/rollback/uninstall', () => {
  const blocks = new Map();
  for (const name of SCRIPT_NAMES) {
    const source = readFileSync(path.join(SCRIPT_DIR, name), 'utf8');
    blocks.set(name, extractFsHelper(source, name));
  }
  const referenceName = SCRIPT_NAMES[0];
  const reference = blocks.get(referenceName);
  assert.ok(reference.length > 0, `${referenceName} 的 Ensure-FsHelper 为空`);
  for (const name of SCRIPT_NAMES.slice(1)) {
    const candidate = blocks.get(name);
    if (candidate !== reference) {
      const mismatch = firstMismatchLine(reference, candidate);
      assert.fail(
        `SkylightFs 内嵌片段漂移：${name} 与 ${referenceName} 在片段第 ${mismatch.line} 行不一致`
        + `（${JSON.stringify(candidate === '' ? '<empty>' : mismatch.right)} != ${JSON.stringify(mismatch.left)}）`,
      );
    }
    assert.equal(candidate, reference, `${name} 的 SkylightFs 内嵌片段必须与 ${referenceName} 完全一致`);
  }
});
