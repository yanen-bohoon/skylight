#!/usr/bin/env node
/**
 * R3 变异/负例证据：在临时副本里逐条回退 S2/S6 修复点，确认 R3 回归测试变红。
 * 只操作临时目录与假 OpenOCD/隔离 HOME，不碰真实设备/工作区之外的文件。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const TMP = mkdtempSync(join(tmpdir(), 'skylight-r3-mutations-'));
const COPY_DIRS = ['host', 'test', 'scripts', 'specs', 'app', 'mcp', 'locale', 'client-src'];
const MUTATIONS = [
  {
    id: 'M1-S2-default-overrides-explicit', item: 'S2', file: 'host/debug-openocd-adapter.js',
    old: "  function decideStopReason(evidence) {\n    const reasons = [...evidence.reasons];\n    if (reasons.length > 1) return { reason: 'conflict', provisional: false };",
    new: "  function decideStopReason(evidence) {\n    const reasons = [...evidence.reasons];\n    if (evidence.genericDefault === true) return { reason: 'debug-request', provisional: false };\n    if (reasons.length > 1) return { reason: 'conflict', provisional: false };",
  },
  {
    id: 'M2-S2-conflict-first-reason', item: 'S2', file: 'host/debug-openocd-adapter.js',
    old: "    const reasons = [...evidence.reasons];\n    if (reasons.length > 1) return { reason: 'conflict', provisional: false };",
    new: "    const reasons = [...evidence.reasons];\n    if (reasons.length > 1) return { reason: reasons[0], provisional: false };",
  },
  {
    id: 'M3-S6-delete-unknown-after-return', item: 'S6', file: 'host/debug-tool-service.js',
    old: "    const outcome = ledgerOutcomeOf(result);\n    if (outcome.retain) {",
    new: "    const outcome = ledgerOutcomeOf(result);\n    if (false && outcome.retain) {",
  },
  {
    id: 'M4-S6-swallow-ledger-persist-failure', item: 'S6', file: 'host/debug-tool-service.js',
    old: "    const registered = persistRequestLedger();\n    if (registered.ok !== true) {",
    new: "    const registered = persistRequestLedger();\n    if (false && registered.ok !== true) {",
  },
  {
    id: 'M5-S6-ignore-restart-ledger', item: 'S6', file: 'host/debug-tool-service.js',
    old: "    for (const [key, entry] of loaded) ledgerEntries.set(key, entry);",
    new: "    for (const [key, entry] of loaded) { void key; void entry; }",
  },
  {
    id: 'M6-S6-dispose-deletes-unresolved', item: 'S6', file: 'host/debug-tool-service.js',
    old: "    for (const [key, entry] of [...ledgerEntries.entries()]) {\n      if (entry.state === 'running') {",
    new: "    for (const [key, entry] of [...ledgerEntries.entries()]) {\n      if (true) {\n        ledgerEntries.delete(key);\n        continue;\n      }\n      if (entry.state === 'running') {",
  },
];

function prepareCopy() {
  const dir = join(TMP, 'repo');
  mkdirSync(dir, { recursive: true });
  for (const name of COPY_DIRS) {
    const from = join(ROOT, name);
    if (existsSync(from)) cpSync(from, join(dir, name), { recursive: true });
  }
  cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  const modules = join(ROOT, 'node_modules');
  if (existsSync(modules)) symlinkSync(modules, join(dir, 'node_modules'), 'dir');
  return dir;
}

function apply(dir, mutation) {
  const file = join(dir, mutation.file);
  const source = readFileSync(file, 'utf8');
  const occurrences = source.split(mutation.old).length - 1;
  if (occurrences !== 1) throw new Error(`${mutation.id}: expected 1 occurrence, got ${occurrences}`);
  writeFileSync(file, source.replace(mutation.old, mutation.new));
}

function restore(dir, mutation) {
  const file = join(dir, mutation.file);
  const source = readFileSync(file, 'utf8');
  const occurrences = source.split(mutation.new).length - 1;
  if (occurrences !== 1) throw new Error(`${mutation.id}: restore expected 1 occurrence, got ${occurrences}`);
  writeFileSync(file, source.replace(mutation.new, mutation.old));
}

function runSuite(dir) {
  const run = spawnSync(process.execPath, ['--test', '--test-isolation=none', 'test/debug-five-rework-r3.test.mjs'], {
    cwd: dir, encoding: 'utf8', timeout: 300_000,
  });
  const output = `${run.stdout}\n${run.stderr}`;
  const failedTests = [...output.matchAll(/✖ ([^\n(]+)\(/g)].map((match) => match[1].trim());
  return { exitCode: run.status, passed: run.status === 0, failedTests, outputTail: output.slice(-2000) };
}

const results = [];
try {
  const dir = prepareCopy();
  const baseline = runSuite(dir);
  results.push({
    id: 'M0-baseline-unmutated', item: 'control', expected: 'pass',
    exitCode: baseline.exitCode, passed: baseline.passed,
    ...(baseline.passed ? {} : { outputTail: baseline.outputTail }),
  });
  for (const mutation of MUTATIONS) {
    apply(dir, mutation);
    const run = runSuite(dir);
    restore(dir, mutation);
    results.push({
      id: mutation.id, item: mutation.item, expected: 'fail',
      exitCode: run.exitCode, passed: run.exitCode !== 0 && run.failedTests.length > 0,
      failedTests: run.failedTests,
      ...(run.exitCode !== 0 && run.failedTests.length > 0 ? {} : { outputTail: run.outputTail }),
    });
  }
} finally {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
const ok = results.every((row) => row.passed);
console.log(JSON.stringify({ ok, results }, null, 2));
process.exit(ok ? 0 : 1);
