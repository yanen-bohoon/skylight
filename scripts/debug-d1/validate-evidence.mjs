#!/usr/bin/env node
/**
 * D1/D3 证据校验（只读）：读取 `deliverables/evidence/debug-d1/` 下的三份证据，
 * 跑 `evidence-checks.mjs` 的统一判据，并把结果写回 `validation.json`。
 * 任一硬判据失败 → 退出码 1；警告（例如窗口未打开）单列，不伪装成通过。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAll } from './evidence-checks.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'deliverables', 'evidence', 'debug-d1');

const readJson = async (name) => {
  try {
    return JSON.parse(await readFile(join(OUT, name), 'utf8'));
  } catch (error) {
    return { __readError: `${name}: ${error instanceof Error ? error.message : String(error)}` };
  }
};

const e2e = await readJson('d1-e2e.json');
const resource = await readJson('resource-3state.json');
const budget = await readJson('mcp-budget-13.json');
const problems = [];
for (const [name, value] of Object.entries({ e2e, resource, budget })) {
  if (value?.__readError !== undefined) problems.push(value.__readError);
}
const result = problems.length > 0
  ? { ok: false, parts: {}, problems, warnings: [] }
  : validateAll({ e2e, resource, budget });
const report = {
  schema: 'skylight-debug-d1-validation/1',
  generatedAt: new Date().toISOString(),
  ok: result.ok,
  problems: result.problems,
  warnings: result.warnings,
  parts: result.parts,
  evidence: {
    e2e: { simulatedPass: e2e?.simulatedPass === true, window: e2e?.window?.status ?? null },
    resource: { verdict: resource?.verdict ?? null },
    budget: { toolCount: budget?.toolCount ?? null, jsonBytes: budget?.baseline?.jsonBytes ?? null },
  },
};
await writeFile(join(OUT, 'validation.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ok: report.ok, problems: report.problems, warnings: report.warnings }));
process.exitCode = report.ok ? 0 : 1;
