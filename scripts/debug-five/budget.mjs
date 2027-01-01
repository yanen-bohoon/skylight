#!/usr/bin/env node
/**
 * 12 KB 预算测量（v2.0 §7）。
 *
 * 统计口径与守卫一致：`JSON.stringify(TOOLS)` 的 UTF-8 字节；同时给出每个工具的
 * schema 字节与 description 字符数，便于评审看出压缩空间在哪里。
 *
 * 用法：
 *   node scripts/debug-five/budget.mjs            # 打印
 *   node scripts/debug-five/budget.mjs --json     # 机器可读
 */

import { TOOLS, TOOL_NAMES } from '../../host/mcp-face.js';
import {
  DEFAULT_DEPLOYMENT_POLICY,
  measureCatalogPages,
} from '../../host/mcp-catalog.js';

const LIMIT = 18 * 1024;
const FIXED_NOW = 1_760_000_000_000;
const ALL_POLICY = Object.freeze({
  benchList: true,
  benchResolve: true,
  benchBind: true,
  power: true,
  logic: true,
});
const baseline = 11_791; // 本期前 12 工具实测（U-批次清理-MCP工具描述压缩-自测记录.md）

const rows = TOOLS.map((tool) => {
  const full = Buffer.byteLength(JSON.stringify(tool));
  return {
    name: tool.name,
    descriptionChars: tool.description.length,
    descriptionBytes: Buffer.byteLength(tool.description),
    schemaBytes: full - Buffer.byteLength(tool.description),
    totalBytes: full,
  };
});
const total = Buffer.byteLength(JSON.stringify(TOOLS));
const longest = rows.reduce((max, row) => (row.descriptionChars > max.descriptionChars ? row : max), rows[0]);
const allPolicyPages = measureCatalogPages({ policy: ALL_POLICY, now: FIXED_NOW });
const defaultPolicyPages = measureCatalogPages({ policy: DEFAULT_DEPLOYMENT_POLICY, now: FIXED_NOW });
const catalogPages = [...allPolicyPages, ...defaultPolicyPages];
const maxResultBytes = Math.max(...catalogPages.map((page) => page.fullResultBytes));
const maxResponseBytes = Math.max(...catalogPages.map((page) => page.fullResponseBytes));
const maxPageToolsBytes = Math.max(...catalogPages.map((page) => page.toolsBytes));
const report = {
  tools: TOOLS.length,
  names: [...TOOL_NAMES],
  limitBytes: LIMIT,
  baselineBytes: baseline,
  totalBytes: total,
  marginBytes: LIMIT - total,
  deltaFromBaseline: total - baseline,
  maxResultBytes,
  maxResponseBytes,
  maxPageToolsBytes,
  fullResultWithinLimit: maxResultBytes <= LIMIT && maxResponseBytes <= LIMIT && maxPageToolsBytes <= LIMIT,
  catalogPages: allPolicyPages,
  defaultCatalogPages: defaultPolicyPages,
  longestDescription: longest,
  rows,
};

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  console.log(`tools=${report.tools} bytes=${report.totalBytes} limit=${LIMIT} margin=${report.marginBytes} baseline=${baseline} delta=${report.deltaFromBaseline >= 0 ? '+' : ''}${report.deltaFromBaseline}`);
  console.log(`catalogFullResult=${report.maxResultBytes <= LIMIT} maxResultBytes=${report.maxResultBytes} maxResponseBytes=${report.maxResponseBytes} maxPageToolsBytes=${report.maxPageToolsBytes} limit=${LIMIT}`);
  console.log(`longest=${longest.name}:${longest.descriptionChars} chars`);
  for (const row of rows) {
    console.log(`${row.name}\tdesc=${row.descriptionChars}\tschema=${row.schemaBytes}\ttotal=${row.totalBytes}`);
  }
}
