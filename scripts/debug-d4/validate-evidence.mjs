#!/usr/bin/env node
/**
 * D4 证据校验（只读）：读取 `deliverables/evidence/debug-d4/` 下的 e2e、真工具只读检查
 * 与 dev MCP 交换文件，跑统一判据并写 `validation.json`。
 *
 * 任一硬判据失败 → 退出码 1。这里只校验证据自洽性与 Phase A 边界，不连接设备。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateD4All } from './evidence-checks.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'deliverables', 'evidence', 'debug-d4');

const readJson = async (name) => {
  try {
    return JSON.parse(await readFile(join(OUT, name), 'utf8'));
  } catch (error) {
    return { __readError: `${name}: ${error instanceof Error ? error.message : String(error)}` };
  }
};

const e2e = await readJson('d4-e2e.json');
const realTool = await readJson('real-tool-check.json');
const exchange = await readJson('d4-mcp-exchange.json');
const missing = [e2e, realTool, exchange].filter((value) => value?.__readError !== undefined);
const result = missing.length > 0
  ? { ok: false, parts: {}, problems: missing.map((value) => value.__readError), warnings: [] }
  : validateD4All({ e2e, realTool, exchange });

const report = {
  schema: 'skylight-debug-d4-validation/1',
  generatedAt: new Date().toISOString(),
  ok: result.ok,
  problems: result.problems,
  warnings: result.warnings,
  parts: result.parts,
  evidence: {
    e2e: { fakePass: e2e?.fakePass === true, window: e2e?.window?.status ?? null, operationId: e2e?.crossSurface?.operationId ?? null },
    realTool: { available: realTool?.available === true, version: realTool?.version?.actual ?? null, sha256: realTool?.sha256 ?? null },
    exchange: { devMcpEntries: exchange?.devMcp?.length ?? 0, hostRpcEntries: exchange?.hostRpc?.length ?? 0 },
  },
};
await writeFile(join(OUT, 'validation.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ok: report.ok, problems: report.problems, warnings: report.warnings }));
process.exitCode = report.ok ? 0 : 1;
