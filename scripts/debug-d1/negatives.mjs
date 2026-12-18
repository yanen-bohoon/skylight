#!/usr/bin/env node
/**
 * D3 模拟异常负例：对真实证据做受控变异，校验器必须逐条拒绝（模拟冒充实机、
 * 关闭后残留、operation id 断裂、token 泄漏、第 13 个工具未批准却写成通过、
 * 真实工具未验却标成已验）。原件必须仍然通过。
 *
 * 这是"负例能失败"的证据：如果校验器被削弱，本脚本会以非 0 退出并逐条列出漏网项。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAll } from './evidence-checks.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'deliverables', 'evidence', 'debug-d1');
const clone = (value) => JSON.parse(JSON.stringify(value));
const readJson = async (name) => JSON.parse(await readFile(join(OUT, name), 'utf8'));

const e2e = await readJson('d1-e2e.json');
const resource = await readJson('resource-3state.json');
const budget = await readJson('mcp-budget-13.json');
const originals = { e2e: clone(e2e), resource: clone(resource), budget: clone(budget) };

const cases = [
  { name: 'simulated-as-real', apply: (v) => { v.e2e.realDeviceVerified = true; } },
  { name: 'axis-source-faked', apply: (v) => { v.e2e.existingSummary.axes.target.source = 'probe'; } },
  { name: 'leftover-timer', apply: (v) => { v.e2e.statsAfterClose.timers = 1; } },
  { name: 'default-off-session', apply: (v) => { v.e2e.disabledStats.sessions = 1; } },
  { name: 'operation-id-mismatch', apply: (v) => { v.e2e.run.operationId = 'op-other'; } },
  { name: 'token-leak', apply: (v) => { v.e2e.rootToken = 'should-never-be-here'; } },
  { name: 'cursor-lost', apply: (v) => { v.e2e.cursor.operationIds = []; } },
  { name: 'window-claims-without-device', apply: (v) => { v.e2e.window.showsSimulatedDevice = false; } },
  { name: 'closed-leftover-process', apply: (v) => { v.resource.closed60s.stats.processes = 1; } },
  { name: 'close-wait-not-60s', apply: (v) => { v.resource.method.closeWaitMs = 1000; } },
  { name: 'real-tool-claimed', apply: (v) => { v.resource.realToolProcessVerified = true; } },
  { name: 'thirteenth-tool', apply: (v) => { v.budget.toolCount = 13; } },
  { name: 'budget-passed-without-approval', apply: (v) => { v.budget.conclusion.publicMcpItemPassed = true; } },
  { name: 'public-actions-grew', apply: (v) => { v.budget.publicActionCount = 42; } },
  { name: 'leftover-pending', apply: (v) => { v.e2e.statsAfterClose.pending = 1; } },
  { name: 'mcp-cross-surface-lost', apply: (v) => { v.e2e.crossSurface.mcpVisible = false; } },
  { name: 'window-operation-id-lost', apply: (v) => { v.e2e.window.operationIdVisible = false; } },
  { name: 'window-failed', apply: (v) => { v.e2e.window.status = 'failed'; } },
  { name: 'dev-mcp-ungated', apply: (v) => { v.e2e.devMcpDisabledExit.exit = 0; } },
  { name: 'public-face-grew', apply: (v) => { v.e2e.publicFace.unchanged = false; } },
  { name: 'mcp-tools-many', apply: (v) => { v.e2e.mcp.toolCount = 2; } },
];

const original = validateAll(originals);
const results = [];
for (const item of cases) {
  const mutated = clone(originals);
  item.apply(mutated);
  const verdict = validateAll(mutated);
  results.push({
    name: item.name,
    expected: 'rejected',
    rejected: verdict.ok === false,
    problems: verdict.problems,
  });
}

const missed = results.filter((row) => row.rejected !== true).map((row) => row.name);
const report = {
  schema: 'skylight-debug-d1-negatives/1',
  generatedAt: new Date().toISOString(),
  original: { ok: original.ok, problems: original.problems, warnings: original.warnings },
  cases: results,
  allRejected: missed.length === 0,
  missed,
};
await writeFile(join(OUT, 'negatives.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ originalOk: original.ok, allRejected: report.allRejected, missed }));
process.exitCode = original.ok === true && report.allRejected ? 0 : 1;
