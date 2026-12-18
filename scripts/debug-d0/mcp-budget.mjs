#!/usr/bin/env node
/**
 * D0 只读审计：MCP 12 KB 预算与 debug 工具的假设性增量。
 *
 * 只 import 生产模块并序列化，不修改工具表、不启动 Host、不写任何文件。
 * 口径就是 `test/mcp-face.test.mjs` 的守卫：单条描述 ≤1200 字符，
 * `JSON.stringify(TOOLS)` ≤ 12 * 1024 字节（UTF-8）。
 *
 * 用法：node scripts/debug-d0/mcp-budget.mjs
 */

import { TOOLS, withProject } from '../../host/mcp-face.js';

const GUARD_BYTES = 12 * 1024;
const DESC_GUARD_CHARS = 1200;

const measure = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

const currentJson = JSON.stringify(TOOLS);
const currentBytes = measure(TOOLS);
const descriptions = TOOLS.map((tool) => ({
  name: tool.name,
  chars: tool.description.length,
  bytes: Buffer.byteLength(tool.description, 'utf8'),
}));
const longest = descriptions.reduce((best, item) => (item.chars > best.chars ? item : best), descriptions[0]);

/**
 * 旧稿 §5.2 的合并 schema 形状（12 个 action + 全部参数）。
 * 这是“按旧稿做第 13 个工具”的最小结构，不是候选实现；只用来量预算。
 */
const debugSchema = withProject({
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['probes', 'open', 'close', 'state', 'registers', 'memory', 'read', 'plan', 'halt', 'resume', 'reset', 'load'] },
    probeId: { type: 'string' },
    target: { type: 'string' },
    control: { type: 'string', enum: ['readonly', 'full'] },
    name: { type: 'string' },
    sessionId: { type: 'string' },
    names: { type: 'array', items: { type: 'string' } },
    include: { type: 'array', items: { type: 'string' } },
    address: { type: 'string' },
    length: { type: 'integer' },
    encoding: { type: 'string', enum: ['hex', 'base64'] },
    allowRunning: { type: 'boolean' },
    cursor: { type: 'integer' },
    maxBytes: { type: 'integer' },
    maxLines: { type: 'integer' },
    waitMs: { type: 'integer' },
    planAction: { type: 'string', enum: ['reset', 'load'] },
    mode: { type: 'string', enum: ['halt', 'run'] },
    elfPath: { type: 'string' },
    run: { type: 'boolean' },
    confirm: { type: 'boolean' },
    confirmToken: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['action'],
});

/** 仅有 action、没有 action 参数声明的“薄工具”：不是可用实现，只作为下界。 */
const actionOnlySchema = withProject({
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['probes', 'open', 'close', 'state', 'registers', 'memory', 'read', 'plan', 'halt', 'resume', 'reset', 'load'] },
  },
  required: ['action'],
});

const debugTool = (description) => ({ name: 'debug', description, inputSchema: debugSchema });
const hypothetical = {
  // 400 字符只是便于阅读；900/1200 是旧稿目标/硬上限，另列。
  desc400Bytes: measure(debugTool('x'.repeat(400))),
  desc900Bytes: measure(debugTool('x'.repeat(900))),
  desc1200Bytes: measure(debugTool('x'.repeat(1200))),
  emptyDescBytes: measure(debugTool('')),
  actionOnlyBytes: measure({ name: 'debug', description: '', inputSchema: actionOnlySchema }),
};

const totals = Object.fromEntries(Object.entries(hypothetical).map(([key, bytes]) => [key, currentBytes + bytes]));

process.stdout.write(`${JSON.stringify({
  generatedAt: new Date().toISOString(),
  method: {
    source: 'host/mcp-face.js TOOLS',
    serialization: 'JSON.stringify(TOOLS) as UTF-8 bytes',
    guard: 'test/mcp-face.test.mjs:423-437 (description <=1200 chars; JSON <=12*1024 bytes)',
  },
  current: {
    toolCount: TOOLS.length,
    jsonBytes: currentBytes,
    guardBytes: GUARD_BYTES,
    headroomBytes: GUARD_BYTES - currentBytes,
    headroomPct: Number((((GUARD_BYTES - currentBytes) / GUARD_BYTES) * 100).toFixed(2)),
    maxDescriptionChars: longest.chars,
    maxDescriptionBytes: longest.bytes,
    maxDescriptionTool: longest.name,
    descriptionGuardChars: DESC_GUARD_CHARS,
    totalDescriptionChars: descriptions.reduce((sum, item) => sum + item.chars, 0),
    totalSchemaBytes: TOOLS.reduce((sum, tool) => sum + measure(tool.inputSchema), 0),
  },
  descriptions: descriptions.sort((a, b) => b.chars - a.chars),
  hypotheticalDebugTool: {
    note: '假设性结构，不是候选实现；只用于证明 12 KB 余量是否够第 13 个工具',
    schemaBytes: measure(debugSchema),
    entries: hypothetical,
    totalsWithCurrentTools: totals,
    fitsGuard: Object.fromEntries(Object.entries(totals).map(([key, total]) => [key, total <= GUARD_BYTES])),
  },
}, null, 2)}\n`);
