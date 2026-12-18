#!/usr/bin/env node
/**
 * 变异红证（D1/D2）：对生产实现做 7 处受控破坏（含评审 N1–N4），确认新增用例真的会变红，然后恢复。
 * 每处只动一个字符串；恢复失败会保留 `.mutbak` 并以非 0 退出，避免把破坏留在工作区。
 *
 * 不碰冻结动作表、MCP 守卫、设备模型或既有测试。
 */

import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'deliverables', 'evidence', 'debug-d1');

const MUTATIONS = [
  {
    name: 'M1 close-does-not-close-adapter',
    file: 'host/debug-session.js',
    from: '        const closed = await this.#waitFor(Promise.resolve().then(() => this.#adapter.close()), remaining());',
    to: '        const closed = { timedOut: false, value: { ok: true } }; // mutation: skip adapter.close()',
    tests: ['test/debug-session.test.mjs'],
  },
  {
    name: 'M2 late-frame-settles-first-pending',
    file: 'host/debug-process-adapter.js',
    from: '    const id = String(frame.id);',
    to: '    const id = pending.size > 0 ? [...pending.keys()][0] : String(frame.id);',
    tests: ['test/debug-process-adapter.test.mjs'],
  },
  {
    name: 'M3 close-skips-idle-axes',
    file: 'host/debug-service.js',
    from: '      idleAxes(scope, deviceId);',
    to: '      void idleAxes;',
    tests: ['test/debug-service.test.mjs'],
  },
  {
    name: 'M4 N1 open-failure-keeps-busy-axes',
    file: 'host/debug-service.js',
    from: "      clearAxes(scope, deviceId, 'open-failed');",
    to: '      void clearAxes;',
    tests: ['test/debug-service.test.mjs'],
  },
  {
    name: 'M5 N2 state-refreshes-axes',
    file: 'host/debug-service.js',
    from: "      // N2：state 只读已有快照（含 TTL/stale），不在这里重新观测；刷新发生在\n      // open/run 的迁移点与 run 的进度回调上。\n      return {",
    to: "      // N2：state 只读已有快照（含 TTL/stale），不在这里重新观测；刷新发生在\n      // open/run 的迁移点与 run 的进度回调上。\n      prepareAxes(scope, deviceId);\n      return {",
    tests: ['test/debug-service.test.mjs'],
  },
  {
    name: 'M6 N3 close-timeout-claims-closed',
    file: 'host/debug-session.js',
    from: '        return { ok: false, closed: false, isolated: true, reason: failureReason, summary: this.summary() };',
    to: '        return { ok: true, closed: true, isolated: false, reason: failureReason, summary: this.summary() };',
    tests: ['test/debug-session.test.mjs'],
  },
  {
    name: 'M7 N4 reused-request-id-allowed',
    file: 'host/debug-process-adapter.js',
    from: "    if (settledIds.has(requestId)) {\n      // N4：同 id 复用会让旧晚到帧和新响应无法区分；已结算的 id 必须换新。\n      return failure('session/validation-failed', `调试请求号 ${requestId} 已结算，不能复用`, { details: { reason: 'request-id-reused', requestId } });\n    }",
    to: '    // mutation: reused request id allowed\n    void settledIds;',
    tests: ['test/debug-process-adapter.test.mjs'],
  },
];

function restoreAll() {
  let restored = true;
  for (const mutation of MUTATIONS) {
    const file = join(ROOT, mutation.file);
    const backup = `${file}.mutbak`;
    if (!existsSync(backup)) continue;
    copyFileSync(backup, file);
    rmSync(backup);
    if (readFileSync(file, 'utf8').includes(mutation.to)) restored = false;
  }
  return restored;
}

const results = [];
let originalGreen = false;
let restoreOk = true;
try {
  const baseline = spawnSync(process.execPath, ['--test', '--test-isolation=none', ...new Set(MUTATIONS.flatMap((item) => item.tests))], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  originalGreen = baseline.status === 0;
  for (const mutation of MUTATIONS) {
    const file = join(ROOT, mutation.file);
    const backup = `${file}.mutbak`;
    copyFileSync(file, backup);
    const source = readFileSync(file, 'utf8');
    if (source.split(mutation.from).length - 1 !== 1) {
      throw new Error(`${mutation.name}: expected exactly one occurrence in ${mutation.file}`);
    }
    writeFileSync(file, source.replace(mutation.from, mutation.to));
    const run = spawnSync(process.execPath, ['--test', '--test-isolation=none', ...mutation.tests], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    });
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    results.push({
      name: mutation.name,
      file: mutation.file,
      expected: 'red',
      exitCode: run.status,
      red: run.status !== 0,
      failing: output.split('\n').filter((line) => line.startsWith('✖') || line.includes('AssertionError')).slice(0, 8),
      outputTail: output.slice(-3000),
    });
    copyFileSync(backup, file);
    rmSync(backup);
  }
} finally {
  restoreOk = restoreAll();
  if (!restoreOk) {
    results.push({ name: 'restore', expected: 'clean', red: false, outputTail: 'restore failed' });
  }
}

const report = {
  schema: 'skylight-debug-d1-mutations/1',
  generatedAt: new Date().toISOString(),
  originalGreen,
  restored: restoreOk,
  mutations: results,
  allRed: results.filter((row) => row.name !== 'restore').every((row) => row.red === true) && results.every((row) => row.name !== 'restore'),
};
await import('node:fs/promises').then(({ writeFile }) => writeFile(join(OUT, 'mutations.json'), `${JSON.stringify(report, null, 2)}\n`));
writeFileSync(join(OUT, 'mutations.txt'), `${results.map((row) => `== ${row.name} ==\nexit=${row.exitCode}\n${row.outputTail}\n`).join('\n')}\n`);
console.log(JSON.stringify({ originalGreen: report.originalGreen, restored: report.restored, allRed: report.allRed, names: results.map((row) => `${row.name}:${row.red ? 'red' : 'GREEN'}`) }));
process.exitCode = report.originalGreen && report.restored && report.allRed ? 0 : 1;
