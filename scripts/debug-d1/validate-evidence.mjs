#!/usr/bin/env node
/**
 * D1/D3 证据校验（只读）：读取 `deliverables/evidence/debug-d1/` 下的三份证据，
 * 跑 `evidence-checks.mjs` 的统一判据，并把结果写回 `validation.json`。
 * 任一硬判据失败 → 退出码 1；警告（例如窗口未打开）单列，不伪装成通过。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { D1_OPERATION_ID, validateAll } from './evidence-checks.mjs';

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

// B1：原始 MCP/RPC 交换文件必须存在，且带同一 operation id。
let exchange = null;
try {
  await access(join(OUT, 'd1-mcp-exchange.json'));
  exchange = JSON.parse(await readFile(join(OUT, 'd1-mcp-exchange.json'), 'utf8'));
  const text = JSON.stringify(exchange);
  if (!text.includes(D1_OPERATION_ID)) result.problems.push('d1-mcp-exchange.json lost the operation id');
  if (!Array.isArray(exchange.devMcp) || exchange.devMcp.length === 0) result.problems.push('d1-mcp-exchange.json has no dev MCP exchange');
  if (!Array.isArray(exchange.hostRpc) || exchange.hostRpc.length === 0) result.problems.push('d1-mcp-exchange.json has no Host RPC exchange');
} catch (error) {
  result.problems.push(`d1-mcp-exchange.json missing/unreadable: ${error instanceof Error ? error.message : String(error)}`);
}

// 真工具只读检查：executed 只能有 --version，且显式列出未执行项。
let realTool = null;
try {
  realTool = JSON.parse(await readFile(join(OUT, 'real-tool-check.json'), 'utf8'));
  const executed = Array.isArray(realTool.executed) ? realTool.executed : [];
  if (executed.length !== 1 || executed[0] !== '--version') result.problems.push('real-tool-check executed something other than --version');
  for (const name of ['init', 'examine', 'reset']) {
    if (!(realTool.notExecuted ?? []).includes(name)) result.problems.push(`real-tool-check notExecuted lost ${name}`);
  }
} catch (error) {
  result.problems.push(`real-tool-check.json missing/unreadable: ${error instanceof Error ? error.message : String(error)}`);
}

result.ok = result.ok && result.problems.length === 0;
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
