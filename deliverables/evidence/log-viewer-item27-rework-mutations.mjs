#!/usr/bin/env node
/**
 * item 27 返工（必改 1/2/3）的守门变异脚本。
 *
 * 用法（工作区根目录）：
 *   node deliverables/evidence/log-viewer-item27-rework-mutations.mjs
 *
 * 每条变异：注入点必须**恰好出现一次**；替换 → 若改了 client-src 就先重建 client.js →
 * 跑指定用例 → finally 写回原字节并重建产物；最后复算全部文件 SHA256 核对「源码已还原」。
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const FILES = [
  'client-src/model/history-browser-model.js',
  'client-src/model/serial-log-model.js',
  'client-src/model/serial-log-deleted-ledger.js',
  'client-src/ui/sheets.js',
  'host/log-archive.js',
  'host/rpc.js',
  'client.js',
];

const sha = relative => createHash('sha256').update(readFileSync(path.join(repo, relative))).digest('hex').toUpperCase();

const MUTATIONS = [
  {
    id: 'R1',
    name: '必改1：prune 不再下发 days（Host 回落到构造值）',
    file: 'client-src/model/history-browser-model.js',
    from: '        Number.isInteger(requestedDays) ? { dryRun: false, days: requestedDays } : { dryRun: false },',
    to: '        { dryRun: false },',
    test: 'test/log-viewer.test.mjs',
    expect: 'A4 真实链路：界面设 0',
  },
  {
    id: 'R2',
    name: '必改1：读设置改成读默认值 3（设置项失去读者）',
    file: 'client-src/model/serial-log-model.js',
    from: '        const value = this.#settings.logRetentionDays;',
    to: '        const value = 3;',
    test: 'test/log-viewer.test.mjs',
    expect: 'A4 真实链路：界面设 0',
  },
  {
    id: 'R3',
    name: '必改1：没有设置源时猜一个默认 3（不再是「不下发 days」）',
    file: 'client-src/model/history-browser-model.js',
    from: '    if (this.#readRetentionDaysSource === null) return null;',
    to: '    if (this.#readRetentionDaysSource === null) return 3;',
    test: 'test/log-viewer.test.mjs',
    expect: '客户端没有猜天数',
  },
  {
    id: 'R4',
    name: '必改2：删掉「过滤只作用于已加载的页」提示',
    file: 'client-src/ui/sheets.js',
    from: "      view.filterActive === true\n        ? h('p', {",
    to: "      false && view.filterActive === true\n        ? h('p', {",
    test: 'test/log-viewer-ui.test.mjs',
    expect: '过滤生效时必须提示',
  },
  {
    id: 'R5',
    name: '必改2：删掉「仅显示最近 N 行」覆盖提示',
    file: 'client-src/ui/sheets.js',
    from: "      view.coverageLimited === true\n        ? h('p', {",
    to: "      false && view.coverageLimited === true\n        ? h('p', {",
    test: 'test/log-viewer-ui.test.mjs',
    expect: '撞到 40000 行上限时必须提示',
  },
  {
    id: 'R6',
    name: '必改3：崩溃残留重新算进「过期删除」',
    file: 'client-src/model/history-browser-model.js',
    from: '        ? Math.max(0, value.deleted - value.evicted - value.crashed)',
    to: '        ? Math.max(0, value.deleted - value.evicted)',
    test: 'test/log-viewer-ui.test.mjs',
    expect: '提示按删除原因分开报',
  },
  {
    id: 'R6b',
    name: '必改3：容量淘汰重新算进「过期删除」',
    file: 'client-src/model/history-browser-model.js',
    from: '        ? Math.max(0, value.deleted - value.evicted - value.crashed)',
    to: '        ? Math.max(0, value.deleted - value.crashed)',
    test: 'test/log-viewer-ui.test.mjs',
    expect: '提示按删除原因分开报',
  },
  {
    id: 'R7',
    name: '必改3：台账把崩溃残留记成保留期到期',
    file: 'client-src/model/history-browser-model.js',
    from: "        if (crash > 0) {\n          crash -= 1;\n          reason = 'crash';",
    to: "        if (false) {\n          crash -= 1;\n          reason = 'crash';",
    test: 'test/log-viewer.test.mjs',
    expect: '删除原因分三类',
  },
  {
    id: 'R8',
    name: '必改3：台账不落盘（刷新后已删除退回无记录）',
    file: 'client-src/model/serial-log-model.js',
    from: '    this.#deletedLedger = options.deletedLedger ?? new SerialLogDeletedLedger();',
    to: '    this.#deletedLedger = options.deletedLedger ?? null;',
    test: 'test/log-viewer-ui.test.mjs',
    expect: '跨刷新',
  },
  {
    id: 'R9',
    name: '必改3：「无记录」被写成「无文件」',
    file: 'client-src/model/history-browser-model.js',
    from: "    return Object.freeze({\n      state: 'unrecorded', bytes: 0, fileKind: null, directoryName: key, closedAt: null, reason: null,\n    });",
    to: "    return Object.freeze({\n      state: 'none', bytes: 0, fileKind: null, directoryName: key, closedAt: null, reason: null,\n    });",
    test: 'test/log-viewer-ui.test.mjs',
    expect: '没有落盘记录时显示',
  },
  {
    id: 'R10',
    name: '必改3：「已删除」被写成「无文件」',
    file: 'client-src/model/history-browser-model.js',
    from: "        state: 'deleted',\n        bytes: Number.isFinite(ledger.bytes) ? ledger.bytes : 0,",
    to: "        state: 'none',\n        bytes: Number.isFinite(ledger.bytes) ? ledger.bytes : 0,",
    test: 'test/log-viewer-ui.test.mjs',
    expect: '跨刷新',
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
  if (occurrences !== 1) {
    results.push({ id: mutation.id, name: mutation.name, result: `SKIP(注入点 ${occurrences} 次)`, failed: [] });
    console.log(`[${mutation.id}] ${mutation.name} → SKIP(注入点 ${occurrences} 次)`);
    continue;
  }
  const scratch = mkdtempSync(path.join(repo, '.rework-mutation-'));
  const logFile = path.join(scratch, 'test.log');
  const build = `"${process.execPath}" scripts/build-client.mjs >> "${logFile}" 2>&1`;
  const runner = path.join(scratch, 'run.bat');
  const restore = path.join(scratch, 'restore.bat');
  // 不通过管道抓输出（沙箱里 spawnSync 的 pipe 会 EPERM），让 cmd 重定向到文件。
  writeFileSync(runner, `@echo off\r\n${build}\r\n"${process.execPath}" --test --test-isolation=none ${mutation.test} >> "${logFile}" 2>&1\r\n`, 'utf8');
  writeFileSync(restore, `@echo off\r\n${build}\r\n`, 'utf8');
  let output = '';
  let failedNames = [];
  try {
    writeFileSync(target, original.replace(mutation.from, mutation.to), 'utf8');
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
