#!/usr/bin/env node
/**
 * item 27 返工二（必改 A / B）的守门变异脚本。
 *
 * 用法（工作区根目录）：
 *   node deliverables/evidence/log-viewer-item27-rework2-mutations.mjs
 *
 * 每条变异：注入点必须恰好出现一次（`all: true` 时允许出现多次、全部替换）→
 * 替换 → 若改了 client-src 先重建 client.js → 跑指定用例 → finally 写回原字节并重建；
 * 最后复算全部文件 SHA256 核对「源码已还原」。
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const FILES = [
  'client-src/model/serial-log-settings-store.js',
  'client-src/model/serial-log-model.js',
  'client-src/model/history-browser-model.js',
  'client-src/ui/sheets.js',
  'host/log-archive.js',
  'host/rpc.js',
  'client.js',
];

const sha = relative => createHash('sha256').update(readFileSync(path.join(repo, relative))).digest('hex').toUpperCase();

const MUTATIONS = [
  {
    id: 'R2-A1',
    name: '必改A：缺失/非法/读异常时改回下发前端默认 3',
    file: 'client-src/model/serial-log-model.js',
    from: "    if (this.#retentionSource() !== 'user') return null;",
    to: '    if (false) return null;',
    test: 'test/log-viewer.test.mjs',
    expect: 'storage 被清空时不下发 days',
  },
  {
    id: 'R2-A2',
    name: '必改A：设置框不再标「未设置/跟随 Host」',
    file: 'client-src/ui/sheets.js',
    from: "        retentionSourceOf(snapshot) === 'user'\n          ? null",
    to: "        true\n          ? null",
    test: 'test/log-viewer-ui.test.mjs',
    expect: '保留天数未设置时',
  },
  {
    id: 'R2-B1',
    name: '必改B：前端改回按汇总顺序猜原因',
    file: 'client-src/model/history-browser-model.js',
    from: "        const reason = hostReasons.has(name) ? hostReasons.get(name) : 'unknown';",
    to: "        const reason = prune.crashed > 0 ? 'crash-residue' : (prune.evicted > 0 ? 'capacity' : 'retention');",
    test: 'test/log-viewer.test.mjs',
    expect: '逐目录删除原因照抄 Host',
  },
  {
    id: 'R2-B2',
    name: '必改B：Host 把崩溃残留原因压成保留期（三类→一类）',
    file: 'host/log-archive.js',
    from: "reason: 'crash-residue'",
    to: "reason: 'retention'",
    all: true,
    test: 'test/log-persist.test.mjs',
    expect: 'prune 逐目录原因（removed）',
  },
  {
    id: 'R2-B3',
    name: '必改B：Host 的 removed 字段在 RPC 层被删掉',
    file: 'host/rpc.js',
    from: '          return { ok: true, value: summary };',
    to: '          const { removed: _removed, ...withoutRemoved } = summary;\n          return { ok: true, value: withoutRemoved };',
    test: 'test/log-viewer.test.mjs',
    expect: 'RPC 链路',
  },
];

const before = Object.fromEntries(FILES.map(file => [file, sha(file)]));
console.log('=== BEFORE (SHA256) ===');
for (const file of FILES) console.log(`  ${file} = ${before[file]}`);

const results = [];
for (const mutation of MUTATIONS) {
  const target = path.join(repo, mutation.file);
  const original = readFileSync(target, 'utf8');
  const occurrences = original.split(mutation.from).length - 1;
  const expected = mutation.all === true ? '>=1' : '1';
  if (occurrences < 1 || (mutation.all !== true && occurrences !== 1)) {
    results.push({ id: mutation.id, name: mutation.name, result: `SKIP(注入点 ${occurrences} 次，期望 ${expected})`, failed: [] });
    console.log(`[${mutation.id}] ${mutation.name} → SKIP(注入点 ${occurrences} 次)`);
    continue;
  }
  const scratch = mkdtempSync(path.join(repo, '.rework2-mutation-'));
  const logFile = path.join(scratch, 'test.log');
  const build = `"${process.execPath}" scripts/build-client.mjs >> "${logFile}" 2>&1`;
  const runner = path.join(scratch, 'run.bat');
  const restore = path.join(scratch, 'restore.bat');
  writeFileSync(runner, `@echo off\r\n${build}\r\n"${process.execPath}" --test --test-isolation=none ${mutation.test} >> "${logFile}" 2>&1\r\n`, 'utf8');
  writeFileSync(restore, `@echo off\r\n${build}\r\n`, 'utf8');
  let output = '';
  let failedNames = [];
  try {
    const mutated = mutation.all === true
      ? original.split(mutation.from).join(mutation.to)
      : original.replace(mutation.from, mutation.to);
    writeFileSync(target, mutated, 'utf8');
    spawnSync('cmd.exe', ['/c', runner], { cwd: repo, stdio: 'ignore' });
    try {
      output = readFileSync(logFile, 'utf8');
    } catch {
      output = '';
    }
    failedNames = [...new Set(output.split('\n')
      .filter(line => line.startsWith('✖ '))
      .map(line => line.slice(2).trim()))];
    const failMatch = /^ℹ fail (\d+)/m.exec(output);
    const failCount = failMatch === null ? -1 : Number(failMatch[1]);
    const hit = failedNames.some(name => name.includes(mutation.expect));
    if (output.trim() === '') {
      results.push({ id: mutation.id, name: mutation.name, result: 'NO_OUTPUT', failed: failedNames });
      console.log(`[${mutation.id}] ${mutation.name} → NO_OUTPUT`);
    } else {
      const result = failCount > 0 && hit ? `RED(${failCount})` : 'GREEN(未打红)';
      results.push({ id: mutation.id, name: mutation.name, result, failed: failedNames });
      console.log(`[${mutation.id}] ${mutation.name} → ${result}`);
      for (const name of failedNames) console.log(`      打红: ${name}`);
    }
  } finally {
    writeFileSync(target, original, 'utf8');
    spawnSync('cmd.exe', ['/c', restore], { cwd: repo, stdio: 'ignore' });
    rmSync(scratch, { recursive: true, force: true });
  }
}

console.log('\n=== RESULTS ===');
for (const item of results) console.log(`${item.id}\t${item.result}\t${item.name}`);

const after = Object.fromEntries(FILES.map(file => [file, sha(file)]));
console.log('\n=== AFTER RESTORE (SHA256) ===');
let allRestored = true;
for (const file of FILES) {
  const same = before[file] === after[file];
  if (!same) allRestored = false;
  console.log(`  ${file} = ${after[file]}  same=${same}`);
}
console.log(`ALL_RESTORED = ${allRestored}`);
process.exitCode = results.every(item => item.result.startsWith('RED')) && allRestored ? 0 : 1;
