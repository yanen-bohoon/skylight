#!/usr/bin/env node
/**
 * item 27 返工三（优先序 / 0 与负数文案）的守门变异脚本。
 *
 * 用法（工作区根目录）：
 *   node deliverables/evidence/log-viewer-item27-rework3-mutations.mjs
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const FILES = ['host/log-archive.js', 'client-src/ui/sheets.js', 'client.js'];
const sha = relative => createHash('sha256').update(readFileSync(path.join(repo, relative))).digest('hex').toUpperCase();

const MUTATIONS = [
  {
    id: 'R3-P1',
    name: '优先序：把 retention 判定后置（所有已收尾都留到容量层）',
    file: 'host/log-archive.js',
    from: '        if (ageMs <= closedCutoffMs) {',
    to: '        if (true) {',
    test: 'test/log-persist.test.mjs',
    expect: 'prune 优先序',
  },
  {
    id: 'R3-D1',
    name: '0/负数文案：改回把配置值拼进「按 N 天保留」',
    file: 'client-src/ui/sheets.js',
    from: '    : (days <= 0',
    to: '    : (false',
    test: 'test/log-viewer-ui.test.mjs',
    expect: '保留天数 0/负数',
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
  const scratch = mkdtempSync(path.join(repo, '.rework3-mutation-'));
  const logFile = path.join(scratch, 'test.log');
  const build = `"${process.execPath}" scripts/build-client.mjs >> "${logFile}" 2>&1`;
  const runner = path.join(scratch, 'run.bat');
  const restore = path.join(scratch, 'restore.bat');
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
