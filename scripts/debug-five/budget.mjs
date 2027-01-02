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
  JSONRPC_ENVELOPE_BASE_BYTES,
  MAX_PAGE_RESULT_BYTES,
  MAX_PAGE_TOOLS_BYTES,
  MAX_STANDARD_RESPONSE_BYTES,
  STDIO_LINE_DELIMITER_BYTES,
  measureCatalogPages,
} from '../../host/mcp-catalog.js';

const LIMIT = MAX_PAGE_TOOLS_BYTES;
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
const extensionPages = allPolicyPages.filter((page) => page.moduleId !== 'core');
const maxPageToolsBytes = Math.max(...catalogPages.map((page) => page.toolsBytes));
const maxResultBytes = Math.max(...catalogPages.map((page) => page.fullResultBytes));
const maxStandardResponseBytes = Math.max(...catalogPages.map((page) => page.standardResponseBytes));
const maxExtensionResponseBytes = Math.max(...extensionPages.map((page) => page.standardResponseBytes));
const defaultCoreResultBytes = defaultPolicyPages[0].fullResultBytes;
const report = {
  tools: TOOLS.length,
  names: [...TOOL_NAMES],
  limitBytes: LIMIT,
  resultLimitBytes: MAX_PAGE_RESULT_BYTES,
  standardResponseLimitBytes: MAX_STANDARD_RESPONSE_BYTES,
  jsonRpcEnvelopeBaseBytes: JSONRPC_ENVELOPE_BASE_BYTES,
  stdioDelimiterBytes: STDIO_LINE_DELIMITER_BYTES,
  baselineBytes: baseline,
  totalBytes: total,
  marginBytes: LIMIT - total,
  deltaFromBaseline: total - baseline,
  maxPageToolsBytes,
  defaultCoreResultBytes,
  maxResultBytes,
  maxStandardResponseBytes,
  maxExtensionResponseBytes,
  withinBudget: total <= LIMIT
    && maxPageToolsBytes <= LIMIT
    && defaultCoreResultBytes <= LIMIT
    && maxResultBytes <= MAX_PAGE_RESULT_BYTES
    && maxStandardResponseBytes <= MAX_STANDARD_RESPONSE_BYTES
    && maxExtensionResponseBytes <= LIMIT,
  catalogPages: allPolicyPages,
  defaultCatalogPages: defaultPolicyPages,
  longestDescription: longest,
  rows,
};

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  console.log(`tools=${report.tools} bytes=${report.totalBytes} limit=${LIMIT} margin=${report.marginBytes} baseline=${baseline} delta=${report.deltaFromBaseline >= 0 ? '+' : ''}${report.deltaFromBaseline}`);
  console.log(`catalogWithinBudget=${report.withinBudget} maxPageToolsBytes=${report.maxPageToolsBytes}/${LIMIT} defaultCoreResultBytes=${report.defaultCoreResultBytes}/${LIMIT} maxResultBytes=${report.maxResultBytes}/${MAX_PAGE_RESULT_BYTES} maxStandardResponseBytes=${report.maxStandardResponseBytes}/${MAX_STANDARD_RESPONSE_BYTES} maxExtensionResponseBytes=${report.maxExtensionResponseBytes}/${LIMIT}`);
  console.log(`longest=${longest.name}:${longest.descriptionChars} chars`);
  for (const row of rows) {
    console.log(`${row.name}\tdesc=${row.descriptionChars}\tschema=${row.schemaBytes}\ttotal=${row.totalBytes}`);
  }
}
