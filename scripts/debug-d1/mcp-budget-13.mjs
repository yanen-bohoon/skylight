#!/usr/bin/env node
/**
 * D1 的 MCP 预算测量：12 个工具 / JSON.stringify(TOOLS) ≤ 12,288 B 的冻结守卫下，
 * 第 13 个 `debug` 工具是否放得下（参数必须仍由 schema 校验）。
 *
 * 只 import 工具面定义并做字节计算，不改 `host/mcp-face.js`、不改守卫、不启动 Host。
 * 输出 `deliverables/evidence/debug-d1/mcp-budget-13.json` 与可读摘要。
 *
 * 判定口径写死：
 * 1. `full`：带 action 级参数声明（probe/open/state/read/cancel/close/run 与各自参数）；
 * 2. `action-only`：只有 `action` 枚举、没有 action 级参数——**不算通过**，违反
 *    "参数必须仍由 schema 校验"；
 * 3. 压缩实验只统计"可以从现有 12 条描述里省下的字节"，不把改写后的文案当既成事实。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TOOLS, TOOL_NAMES, TOOL_ACTIONS, withProject } from '../../host/mcp-face.js';
import { ACTION_LIST } from '../../host/protocol.js';

const BUDGET = 12 * 1024;
const OUT_DIR = resolve('deliverables/evidence/debug-d1');

const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const base = bytes(TOOLS);
const margin = BUDGET - base;

const actionParams = {
  action: { type: 'string', enum: ['probe', 'open', 'state', 'read', 'cancel', 'close', 'run'] },
  deviceId: { type: 'string' },
  endpointId: { type: 'string' },
  cursor: { type: 'integer' },
  maxEntries: { type: 'integer' },
  steps: { type: 'integer' },
  intervalMs: { type: 'integer' },
  reason: { type: 'string' },
};

function toolOf({ description, schema }) {
  return { name: 'debug', description, inputSchema: withProject(schema) };
}

const candidates = {
  'full-empty-description': toolOf({
    description: '',
    schema: { type: 'object', properties: { ...actionParams }, required: ['action'] },
  }),
  'full-240-char-description': toolOf({
    description: 'Debug one device through the Host session: probe candidates, open a session, read state/progress, cancel one operation, or close. Simulated only in this build; results carry source:"simulated". '.repeat(2).slice(0, 240),
    schema: { type: 'object', properties: { ...actionParams }, required: ['action'] },
  }),
  'full-15-char-description': toolOf({
    description: 'Simulated debug',
    schema: { type: 'object', properties: { ...actionParams }, required: ['action'] },
  }),
  'action-only-240-char-description': toolOf({
    description: 'Debug one device through the Host session: probe candidates, open a session, read state/progress, cancel one operation, or close. Simulated only in this build; results carry source:"simulated". '.repeat(2).slice(0, 240),
    schema: { type: 'object', properties: { action: actionParams.action }, required: ['action'] },
  }),
  'action-only-empty-description': toolOf({
    description: '',
    schema: { type: 'object', properties: { action: actionParams.action }, required: ['action'] },
  }),
};

const results = {};
for (const [name, tool] of Object.entries(candidates)) {
  const entryBytes = bytes(tool);
  const total = base + 1 + entryBytes; // 数组里多一个逗号
  results[name] = {
    entryBytes,
    totalBytes: total,
    fits: total <= BUDGET,
    overflowBytes: Math.max(0, total - BUDGET),
    requiredSavingsBytes: Math.max(0, total - BUDGET),
  };
}

// 压缩实验：只统计"删掉已有文案"能省多少，不改产品文案。
const exampleMatches = TOOLS.map((tool) => {
  const match = /Example:.*$/s.exec(tool.description);
  return { tool: tool.name, exampleChars: match === null ? 0 : match[0].length };
});
const exampleChars = exampleMatches.reduce((total, row) => total + row.exampleChars, 0);
const projectRequired = TOOLS.reduce((total, tool) => {
  const matches = tool.description.match(/project (?:is )?required/gi) ?? [];
  return total + matches.length;
}, 0);
const sessionIdSchemaUses = TOOLS.reduce((total, tool) => (
  total + (JSON.stringify(tool.inputSchema).match(/"Session id\."/g) ?? []).length
), 0);

const minimumViable = results['full-empty-description'];
const compression = {
  exampleClauseChars: exampleChars,
  repeatedProjectRequiredPhrases: projectRequired,
  sessionIdDescriptionRepeats: sessionIdSchemaUses,
  // 删除所有 Example 子句后的理论上限（字符≈UTF-8 字节，工具面文案是 ASCII）。
  afterDroppingExamplesBytes: base - exampleChars,
  afterDroppingExamplesTotalWithFull240: base - exampleChars + 1 + results['full-240-char-description'].entryBytes,
  note: '删 Example 会改动 12 条公开描述与既有描述断言，属于需评审的冻结面变更；本轮不实施。',
};

const report = {
  schema: 'skylight-debug-mcp-budget/1',
  generatedAt: new Date().toISOString(),
  budgetBytes: BUDGET,
  toolCount: TOOLS.length,
  toolNames: [...TOOL_NAMES],
  toolActionCount: Object.keys(TOOL_ACTIONS).length,
  publicActionCount: ACTION_LIST.length,
  baseline: {
    jsonBytes: base,
    marginBytes: margin,
    marginPercent: Number(((margin / BUDGET) * 100).toFixed(2)),
    descriptionChars: TOOLS.reduce((total, tool) => total + tool.description.length, 0),
    longestDescription: TOOLS.reduce((best, tool) => (
      tool.description.length > best.length ? { name: tool.name, length: tool.description.length } : best
    ), { name: null, length: 0 }),
  },
  candidates: results,
  minimumViable,
  compression,
  publicActionSurface: {
    currentCount: ACTION_LIST.length,
    requiredForMcpTool: '新增公开动作名并写进 ACTION_LIST / TOOL_ACTIONS；F7 装配期要求 mcp.tool 已存在且映射同一动作。',
    requiresFrozenContractReview: true,
  },
  conclusion: {
    fitsWithUsableDescription: results['full-240-char-description'].fits,
    fitsWithEmptyDescription: minimumViable.fits,
    fitsOnlyAtZeroMarginWith15Chars: results['full-15-char-description'].fits
      && results['full-15-char-description'].totalBytes === BUDGET,
    actionOnlyWouldFitButIsNotCompliant: results['action-only-empty-description'].fits,
    publicMcpItemPassed: false,
    reason: '带可用描述（240 字符）时超预算 227 B；只有 0–15 字符描述才在字节上贴边（15 字符恰好 12,288 B，零余量）。即便如此，第 13 个工具还必须新增公开动作名（ACTION_LIST 41→42）与 TOOL_ACTIONS 映射，属于待评审的冻结面扩展；本轮不实施，公开 MCP 项单列未通过。',
  },
};

mkdirSync(OUT_DIR, { recursive: true });
const out = resolve(OUT_DIR, 'mcp-budget-13.json');
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);

const summary = [
  '# D1 MCP 预算测量（第 13 个 debug 工具）',
  '',
  `- 生成时间：${report.generatedAt}`,
  `- 守卫：${BUDGET} B；当前 ${TOOLS.length} 个工具 = ${base} B；余量 ${margin} B（${report.baseline.marginPercent}%）`,
  `- 公开动作：${ACTION_LIST.length}（不变）`,
  '',
  '| 候选 | 条目 B | 总计 B | 放得下？ | 需再省 B |',
  '|---|---:|---:|---|---:|',
  ...Object.entries(results).map(([name, row]) => `| ${name} | ${row.entryBytes} | ${row.totalBytes} | ${row.fits ? '是' : '否'} | ${row.requiredSavingsBytes} |`),
  '',
  `- 空描述 + 完整 action 级 schema：${minimumViable.totalBytes} B（${minimumViable.fits ? '刚好放得下' : `超 ${minimumViable.overflowBytes} B`}）。`,
  `- 15 字符描述 + 完整 schema：${results['full-15-char-description'].totalBytes} B，零余量；240 字符描述则超 ${results['full-240-char-description'].overflowBytes} B。`,
  `- 现有 12 条描述里的 Example 子句合计 ${exampleChars} 字符；删掉它们能腾出空间，但会改动公开描述与既有断言，属于待评审的冻结面变更，本轮不实施。`,
  `- 第 13 个工具还需要新增公开动作名（ACTION_LIST 41→42）与 TOOL_ACTIONS 映射；F7 装配期不允许凭空加工具。`,
  `- 结论：公开 MCP 项未通过；` + '`sim.debug` 走壳专用内部入口完成闭环，12 个工具与 12 KB 守卫保持原样。',
  '',
].join('\n');
writeFileSync(resolve(OUT_DIR, 'mcp-budget-13.md'), summary);
console.log(JSON.stringify({ ok: true, out, baseline: base, margin, candidates: results, conclusion: report.conclusion }, null, 2));
