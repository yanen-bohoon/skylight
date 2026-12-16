#!/usr/bin/env node
/**
 * 评审自写的变异复跑（E 组）：4 条必红，且每条都自己核对注入点出现次数、
 * 自己跑用例、自己还原并复算 SHA256。不引用开发脚本的输出。
 *
 * 用法（工作区根目录）：node <本文件> [--only V1,V2]
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const FILES = [
  'client-src/model/archive-viewer-model.js',
  'client-src/model/history-browser-model.js',
  'host/log-archive.js',
  'host/rpc.js',
  'client-src/ui/sheets.js',
  'client.js',
];
const sha = (relative) => createHash('sha256').update(readFileSync(path.join(repo, relative))).digest('hex').toUpperCase();

const MUTATIONS = [
  {
    id: 'M1-分页边界',
    file: 'client-src/model/archive-viewer-model.js',
    from: 'maxBytes: this.#pageBytes,',
    to: 'maxBytes: 1073741824,',
    test: 'test/log-viewer.test.mjs',
    expect: '分页边界',
  },
  {
    id: 'M2-坏行',
    file: 'client-src/model/archive-viewer-model.js',
    from: 'this.#badLines += Math.max(integerOf(value.badLines, 0), page.badLines);',
    to: 'this.#badLines += 0;',
    test: 'test/log-viewer.test.mjs',
    expect: '坏行跳过',
  },
  {
    id: 'M3-来源过滤',
    file: 'client-src/model/archive-viewer-model.js',
    from: 'if (source !== null && line.source !== source) return false;',
    to: 'if (false && line.source !== source) return false;',
    test: 'test/log-viewer.test.mjs',
    expect: '过滤：按行号区间与按来源',
  },
  {
    id: 'M4-prune失败优先',
    // 与开发版 V4 不同：这里在「prune 失败」分支里伪造一条成功汇总，
    // 看用例是否能识破「失败被当成成功」。
    file: 'client-src/model/history-browser-model.js',
    from: "      this.#prune = Object.freeze({\n        ok: false,",
    to: "      this.#prune = Object.freeze({\n        ok: true,",
    test: 'test/log-viewer.test.mjs',
    expect: 'prune 失败',
  },
  {
    id: 'M5-UI失败提示',
    file: 'client-src/ui/sheets.js',
    from: "      'data-dsl-prune': 'failed',",
    to: "      'data-dsl-prune': 'done',",
    test: 'test/log-viewer-ui.test.mjs',
    expect: 'prune 失败',
  },
];

const before = Object.fromEntries(FILES.map((file) => [file, sha(file)]));
console.log('=== BEFORE SHA256 ===');
for (const file of FILES) console.log(`  ${file} = ${before[file]}`);

const only = process.argv.includes('--only')
  ? new Set((process.argv[process.argv.indexOf('--only') + 1] ?? '').split(',').map((item) => item.trim()).filter(Boolean))
  : null;

const results = [];
for (const mutation of MUTATIONS) {
  if (only !== null && ![...only].some((prefix) => mutation.id.startsWith(prefix))) continue;
  const target = path.join(repo, mutation.file);
  const original = readFileSync(target, 'utf8');
  const occurrences = original.split(mutation.from).length - 1;
  if (occurrences !== 1) {
    results.push({ id: mutation.id, verdict: `SKIP(注入点出现 ${occurrences} 次)` });
    console.log(`[${mutation.id}] SKIP 注入点出现 ${occurrences} 次`);
    continue;
  }
  const scratch = mkdtempSync(path.join(tmpdir(), 'item27-mut-'));
  const logFile = path.join(scratch, 'test.log');
  let verdict = '';
  let failedNames = [];
  try {
    writeFileSync(target, original.replace(mutation.from, mutation.to), 'utf8');
    const mutatedSha = sha(mutation.file);
    // 沙箱里 spawnSync 的 pipe 会 EPERM：用 .bat + cmd.exe 让 shell 自己重定向到文件。
    const runner = path.join(scratch, 'run.bat');
    const rebuild = mutation.file.startsWith('client-src') ? `"${process.execPath}" scripts/build-client.mjs >> "${logFile}" 2>&1\r\n` : '';
    writeFileSync(runner, `@echo off\r\n${rebuild}"${process.execPath}" --test --test-isolation=none ${mutation.test} >> "${logFile}" 2>&1\r\n`, 'utf8');
    spawnSync('cmd.exe', ['/c', runner], { cwd: repo, stdio: 'ignore' });
    const output = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    failedNames = [...new Set(output.split('\n').filter((line) => line.startsWith('✖ ')).map((line) => line.slice(2).trim()))];
    const failMatch = /^ℹ fail (\d+)/m.exec(output);
    const failCount = failMatch === null ? -1 : Number(failMatch[1]);
    const hit = failedNames.some((name) => name.includes(mutation.expect));
    verdict = output.trim() === '' ? 'NO_OUTPUT' : (failCount > 0 && hit ? `RED(${failCount})` : `GREEN(未打红，fail=${failCount})`);
    console.log(`[${mutation.id}] ${mutation.file} 变异后 SHA=${mutatedSha} → ${verdict}`);
    for (const name of failedNames) console.log(`    打红: ${name}`);
  } finally {
    writeFileSync(target, original, 'utf8');
    if (mutation.file.startsWith('client-src')) {
      spawnSync('cmd.exe', ['/c', `"${process.execPath}" scripts/build-client.mjs`], { cwd: repo, stdio: 'ignore' });
    }
    rmSync(scratch, { recursive: true, force: true });
  }
  results.push({ id: mutation.id, verdict, failed: failedNames });
}

console.log('\n=== AFTER SHA256（还原核对）===');
let restored = true;
for (const file of FILES) {
  const now = sha(file);
  const same = now === before[file];
  if (!same) restored = false;
  console.log(`  ${file} = ${now} same=${same}`);
}
console.log(`ALL_RESTORED = ${restored}`);
console.log('\n=== RESULTS ===');
for (const item of results) console.log(`${item.id}\t${item.verdict}`);
process.exitCode = restored && results.every((item) => item.verdict.startsWith('RED')) ? 0 : 1;
