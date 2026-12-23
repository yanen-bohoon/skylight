#!/usr/bin/env node
/**
 * R2 变异/负例证据：在临时副本里逐条回退 R2 修复点，确认 R2 回归测试变红。
 * 只操作临时目录与假 OpenOCD/隔离 HOME，不碰真实设备/工作区之外的文件。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const TMP = mkdtempSync(join(tmpdir(), 'skylight-r2-mutations-'));
const COPY_DIRS = ['host', 'test', 'scripts', 'specs', 'app', 'mcp', 'locale', 'client-src'];
const MUTATIONS = [
  {
    id: 'M1-S5-cursor-next', item: 'S5', file: 'host/debug-tool-service.js',
    old: "nextCursor: events.length > 0 ? events[events.length - 1].seq : after,",
    new: "nextCursor: events.length > 0 ? events[events.length - 1].seq + 1 : Math.max(after, trace.nextSeq + 1),",
  },
  {
    id: 'M2-S6-idempotent-cache', item: 'S6', file: 'host/debug-tool-service.js',
    old: "    const existing = requestCache.get(key);",
    new: "    const existing = undefined; void requestCache.get(key);",
  },
  {
    id: 'M3-S9-final-gap-order', item: 'S9', file: 'host/debug-tool-service.js',
    old: `    const invalid = experimentSamples(exp).filter((sample) => !sample.valid);
    if (exp.normalized.onGap === 'fail' && invalid.length > 0) {
      finalizeExperiment(exp, 'failed', 'gap_failed');
      return;
    }
    if (exp.events.length >= exp.normalized.requiredEvents) {
      finalizeExperiment(exp, 'completed', 'required-events');
    }`,
    new: `    if (exp.events.length >= exp.normalized.requiredEvents) {
      finalizeExperiment(exp, 'completed', 'required-events');
      return;
    }
    const invalid = experimentSamples(exp).filter((sample) => !sample. exemplifies.valid);
    if (exp.normalized.onGap === 'fail' && invalid.length > 0) {
      finalizeExperiment(exp, 'failed', 'gap_failed');
    }`,
  },
  {
    id: 'M4-S9-clock-rollback-clamp', item: 'S9', file: 'host/debug-experiment-math.js',
    old: "    const deltaMs = rawDelta !== null && !rollback ? rawDelta : null;",
    new: "    const deltaMs = rawDelta !== null ? Math.max(0, rawDelta) : null;",
  },
  {
    id: 'M5-S10-trace-limit', item: 'S10', file: 'host/debug-tool-service.js',
    old: "    if (activeForSession >= DEBUG_LIMITS.maxTracesPerSession) {",
    new: "    if (false && activeForSession >= DEBUG_LIMITS.maxTracesPerSession) {",
  },
  {
    id: 'M6-S10-history-evict', item: 'S10', file: 'host/debug-tool-service.js',
    old: "    const evictOldest = (rows, limit, kind) => {",
    new: "    const evictOldest = (rows, limit, kind) => { if (true) return;",
  },
  {
    id: 'M7-S11-observed-at-now', item: 'S11', file: 'host/debug-tool-service.js',
    old: "    const observedAt = Number.isFinite(detail.observedAt) ? detail.observedAt : (latest.lastAt ?? latest.openedAt);",
    new: "    const observedAt = queryNow;",
  },
  {
    id: 'M8-S12-nested-validation', item: 'S12', file: 'host/mcp-face.js',
    old: "    if (propertySchema.type === 'object' || propertySchema.type === 'array') {",
    new: "    if (false && (propertySchema.type === 'object' || propertySchema.type === 'array')) {",
  },
];
// fix a typo-safe mutation string (keep exact JS)
MUTATIONS[2].new = MUTATIONS[2].new.replace('sample !== sample. exemplifies.valid', 'sample.valid');

function prepareCopy() {
  const dir = join(TMP, 'repo');
  mkdirSync(dir, { recursive: true });
  for (const name of COPY_DIRS) {
    const from = join(ROOT, name);
    if (existsSync(from)) cpSync(from, join(dir, name), { recursive: true });
  }
  cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  cpSync(join(ROOT, 'client.js'), join(dir, 'client.js'));
  mkdirSync(join(dir, 'deliverables', 'evidence', 'debug-five', 'rework-r2'), { recursive: true });
  cpSync(join(ROOT, 'deliverables', 'U-调试专项-五工具-整改R2.md'), join(dir, 'deliverables', 'U-调试专项-五工具-整改R2.md'));
  cpSync(join(ROOT, 'deliverables', 'evidence', 'debug-five', 'rework-r2', 'resources.json'),
    join(dir, 'deliverables', 'evidence', 'debug-five', 'rework-r2', 'resources.json'));
  mkdirSync(join(dir, 'deliverables', 'evidence', 'debug-five', 'phase2b', 'run-final'), { recursive: true });
  cpSync(join(ROOT, 'deliverables', 'evidence', 'debug-five', 'phase2b', 'run-final', 's3-phase2b.json'),
    join(dir, 'deliverables', 'evidence', 'debug-five', 'phase2b', 'run-final', 's3-phase2b.json'));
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
  writeFileSync(file, source.replace(mutation.new, mutation.old));
}
const results = [];
try {
  const dir = prepareCopy();
  const baseline = spawnSync(process.execPath, ['--test', '--test-isolation=none', 'test/debug-five-rework-r2.test.mjs'], {
    cwd: dir, encoding: 'utf8', timeout: 180_000,
  });
  results.push({ id: 'M0-baseline-unmutated', item: 'control', expected: 'pass', exitCode: baseline.status, passed: baseline.status === 0,
    ...(baseline.status === 0 ? {} : { stderrTail: `${baseline.stdout}\n${baseline.stderr}`.slice(-1600) }) });
  for (const mutation of MUTATIONS) {
    apply(dir, mutation);
    const run = spawnSync(process.execPath, ['--test', '--test-isolation=none', 'test/debug-five-rework-r2.test.mjs'], {
      cwd: dir, encoding: 'utf8', timeout: 180_000,
    });
    restore(dir, mutation);
    const failedNames = [...`${run.stdout}\n${run.stderr}`.matchAll(/✖ ([^\n(]+)\(/g)].map((match) => match[1].trim());
    results.push({ id: mutation.id, item: mutation.item, expected: 'fail', exitCode: run.status, passed: run.status !== 0,
      failedTests: [...new Set(failedNames)].slice(0, 6) });
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
const allPassed = results.every((result) => result.passed);
process.stdout.write(`${JSON.stringify({ ok: allPassed, results }, null, 2)}\n`);
process.exit(allPassed ? 0 : 1);
