#!/usr/bin/env node
/**
 * R1 变异/负例证据：在临时副本里逐条回退 R1 的修复点，确认 R1 回归测试变红。
 * 只操作临时目录与假 OpenOCD，不碰真实设备/工作区之外的文件。
 */

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
const TMP = mkdtempSync(join(tmpdir(), 'skylight-r1-mutations-'));
const COPY_DIRS = ['host', 'test', 'scripts', 'specs', 'app', 'mcp', 'locale'];
const MUTATIONS = [
  {
    id: 'M1-S1-connect-grant',
    item: 'S1',
    file: 'host/debug-tool-service.js',
    old: `    const auth = requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_session,
      action: 'connect',
      deviceId: target.deviceId,
      impact: 'control',
      actionAliases: ['open'],
      impactAliases: ['connect'],
      requestId: params.requestId,
    });
    if (auth.failure !== undefined) return auth.failure;`,
    new: `    const auth = requireGrant(ctx, params, scope, {
      auditAction: DEBUG_TOOL_ACTIONS.debug_session,
      action: 'connect',
      deviceId: target.deviceId,
      impact: 'control',
      actionAliases: ['open'],
      impactAliases: ['connect'],
      requestId: params.requestId,
    });
    if (false && auth.failure !== undefined) return auth.failure;`,
  },
  {
    id: 'M2-S2-stop-ownership',
    item: 'S2',
    file: 'host/debug-openocd-adapter.js',
    old: "      const owned = afterHalt.ok === true && afterHalt.state === 'halted'\n        && !resetSeen && newStops === 1 && lastReason === 'debug-request';",
    new: "      const owned = afterHalt.ok === true && afterHalt.state === 'halted';\n      void resetSeen; void newStops; void lastReason;",
  },
  {
    id: 'M3-S3-reset-run-rotation',
    item: 'S3',
    file: 'host/debug-tool-service.js',
    old: "          rotation = rotateRun(record, 'reset');",
    new: "          rotation = { previousRunId: record.runId, stalePlans: 0, cancelledExperiments: [], run: null };",
  },
  {
    id: 'M4-S4-capture-budget-preflight',
    item: 'S4',
    file: 'host/debug-tool-service.js',
    old: "    if (plan.requiredItems > maxItems || plan.requiredBytes > maxBytes) {",
    new: "    if (false && (plan.requiredItems > maxItems || plan.requiredBytes > maxBytes)) {",
  },
  {
    id: 'M5-S7-grant-impact-required',
    item: 'S7',
    file: 'host/debug-grants.js',
    old: "  if (raw.impact === undefined || raw.impact === null) return { ok: false, reason: 'grant-impact-required' };",
    new: "  if (raw.impact === undefined || raw.impact === null) return { ok: true, grant: Object.freeze({ id, projectKey, deviceId, actions: [...raw.actions], scope: 'device', expiresAt: raw.expiresAt }) };",
  },
  {
    id: 'M6-S8-close-shared-promise',
    item: 'S8/Standards1',
    file: 'host/debug-tool-service.js',
    old: "    if (record.closePromise !== null && sessions.has(id)) return record.closePromise;",
    new: "    if (false && record.closePromise !== null && sessions.has(id)) return record.closePromise;",
  },
  {
    id: 'M7-S8-dispose-bypass-cleanup',
    item: 'S8',
    file: 'host/debug-tool-service.js',
    old: `      let pending = record.closePromise;
      if (pending === null) {
        record.closing = true;
        pending = performClose(ctx, { reason: 'host-shutdown' }, scope, record);
        record.closePromise = pending;
      }
      results.push(await pending);`,
    new: `      const bypassed = await record.session.close({ reason: 'host-shutdown' });
      results.push({ ok: bypassed?.ok === true, value: { cleanup: { bypassedDispose: true } } });`,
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
  applyInverse: {
    const file = join(dir, mutation.file);
    const source = readFileSync(file, 'utf8');
    writeFileSync(file, source.replace(mutation.new, mutation.old));
  }
}

const results = [];
try {
  const dir = prepareCopy();
  const baseline = spawnSync(process.execPath, ['--test', '--test-isolation=none', 'test/debug-five-rework-r1.test.mjs'], {
    cwd: dir, encoding: 'utf8', timeout: 120_000,
  });
  results.push({
    id: 'M0-baseline-unmutated',
    item: 'control',
    expected: 'pass',
    exitCode: baseline.status,
    passed: baseline.status === 0,
    ...baseline.status === 0 ? {} : { stderrTail: `${baseline.stdout}\n${baseline.stderr}`.slice(-1200) },
  });
  for (const mutation of MUTATIONS) {
    apply(dir, mutation);
    const run = spawnSync(process.execPath, ['--test', '--test-isolation=none', 'test/debug-five-rework-r1.test.mjs'], {
      cwd: dir, encoding: 'utf8', timeout: 120_000,
    });
    restore(dir, mutation);
    const failedNames = [...`${run.stdout}\n${run.stderr}`.matchAll(/✖ ([^\n(]+)\(/g)].map((match) => match[1].trim());
    results.push({
      id: mutation.id,
      item: mutation.item,
      expected: 'fail',
      exitCode: run.status,
      passed: run.status !== 0,
      failedTests: [...new Set(failedNames)].slice(0, 6),
    });
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
const allPassed = results.every((result) => result.passed);
process.stdout.write(`${JSON.stringify({ ok: allPassed, results }, null, 2)}\n`);
process.exit(allPassed ? 0 : 1);
