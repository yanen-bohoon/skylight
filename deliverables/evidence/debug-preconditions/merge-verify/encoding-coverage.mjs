// 证明编码守卫按 Windows 分批方式运行时，分批输入与合并后的 git ls-files -z 全集一致、
// 每批合并后的 Map 无遗漏无多余，且分批顺序与原始路径顺序完全一致。
import { registerHooks } from 'node:module';
import { spawnSync } from 'node:child_process';
import { readFileSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { after } from 'node:test';

const testUrl = new URL('../../../../test/encoding.test.mjs', import.meta.url);
const root = fileURLToPath(new URL('../../../../', import.meta.url));

function gitStdout(args) {
  const out = join(tmpdir(), `dsh-merge-verify-git-${process.pid}-${Math.random().toString(16).slice(2)}.bin`);
  const fd = openSync(out, 'w');
  const spawned = spawnSync('git', args, { cwd: root, stdio: ['ignore', fd, 'ignore'] });
  closeSync(fd);
  try {
    assert.equal(spawned.error, undefined, `git ${args[0]} 启动失败：${spawned.error?.code ?? ''}`);
    assert.equal(spawned.status, 0, `git ${args[0]} 退出码 ${spawned.status}`);
    return readFileSync(out);
  } finally {
    unlinkSync(out);
  }
}

const tracked = gitStdout(['ls-files', '-z']).toString('utf8').split('\0').filter(Boolean);
const trackedSet = new Set(tracked);

registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== testUrl.href) return result;
    const source = String(result.source).replace('function effectiveAttributes(patterns, paths) {',
      `function effectiveAttributes(patterns, paths) {
        if (paths.length > 80) {
          const all = new Map();
          const rec = globalThis.__encodingCoverage ??= { calls: [] };
          const call = {
            patterns: [...patterns],
            total: paths.length,
            batchSizes: [],
            batchPaths: [],
            batchKeys: [],
            inputPaths: [...paths],
          };
          rec.calls.push(call);
          for (let i = 0; i < paths.length; i += 80) {
            const slice = paths.slice(i, i + 80);
            call.batchSizes.push(slice.length);
            call.batchPaths.push(slice);
            for (const [file, attrs] of effectiveAttributes(patterns, slice)) all.set(file, attrs);
            call.batchKeys.push(all.size);
          }
          call.outputKeys = [...all.keys()];
          call.outputSize = all.size;
          return all;
        }`);
    return { ...result, source };
  },
});

after(() => {
  const rec = globalThis.__encodingCoverage;
  const calls = rec?.calls ?? [];
  const full = calls.find(call => call.total === tracked.length) ?? null;
  assert.ok(full, `未捕获到覆盖 git ls-files -z 全集的 effectiveAttributes 调用（tracked=${tracked.length}, calls=${JSON.stringify(calls.map(c => c.total))}）`);

  const flattened = full.batchPaths.flat();
  const orderMatches = full.inputPaths.length === tracked.length
    && full.inputPaths.every((file, index) => file === tracked[index]);
  const batchesMatchInput = flattened.length === full.inputPaths.length
    && flattened.every((file, index) => file === full.inputPaths[index]);
  const uniqueInput = new Set(full.inputPaths);
  const missing = tracked.filter(file => !full.outputKeys.includes(file));
  const extra = full.outputKeys.filter(file => !trackedSet.has(file));
  const runs = [];
  for (const size of full.batchSizes) {
    if (runs.length && runs.at(-1)[0] === size) runs.at(-1)[1] += 1;
    else runs.push([size, 1]);
  }
  const batchFormula = `${runs.map(([size, count]) => (count > 1 ? `${count}×${size}` : `${size}`)).join(' + ')} = ${full.batchSizes.reduce((sum, size) => sum + size, 0)}`;
  const summary = {
    trackedCount: tracked.length,
    calls: calls.length,
    fullCallPatterns: full.patterns,
    fullCallTotal: full.total,
    batchCount: full.batchSizes.length,
    batchSizes: full.batchSizes,
    batchFormula,
    uniqueInputCount: uniqueInput.size,
    inputMatchesTrackedOrder: orderMatches,
    flattenedBatchesMatchInput: batchesMatchInput,
    outputSize: full.outputSize,
    outputUnique: full.outputKeys.length === new Set(full.outputKeys).size,
    missingCount: missing.length,
    extraCount: extra.length,
    missingSample: missing.slice(0, 5),
    extraSample: extra.slice(0, 5),
    batchKeysLast: full.batchKeys.at(-1),
    allCovered: orderMatches && batchesMatchInput && uniqueInput.size === tracked.length
      && missing.length === 0 && extra.length === 0 && full.outputSize === tracked.length,
  };
  console.log(JSON.stringify(summary));
  if (!summary.allCovered) process.exitCode = 1;
  assert.equal(summary.allCovered, true, '分批文件集未完整覆盖 git ls-files -z 全集');
});

await import(testUrl.href);
