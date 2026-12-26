import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BASELINE_PATH,
  evaluateBaseline,
  loadBaseline,
  measureResourceBaseline,
} from '../scripts/perf/resource-baseline.mjs';

const baseline = loadBaseline();

test('资源性能基线文件存在且结构有效（数据文件，不是文档）', () => {
  assert.equal(baseline.schema, 1);
  assert.ok(baseline.metrics && typeof baseline.metrics === 'object');
  const names = Object.keys(baseline.metrics);
  assert.ok(names.length >= 20, `基线指标过少：${names.length}`);
  for (const name of [
    'mcp.toolsBytes', 'mcp.toolCount', 'startup.moduleImportMs',
    'stream.pendingMaxBytes', 'archive.maxPersistQueueBytes', 'raw.queueMaxBytes',
    'events.replayRingSize', 'audit.ringSize',
  ]) {
    assert.ok(name in baseline.metrics, `基线缺少指标 ${name}`);
  }
  for (const [name, spec] of Object.entries(baseline.metrics)) {
    assert.equal(typeof spec.baseline, 'number', `${name} baseline 必须是数值`);
    assert.equal(typeof spec.tolerance, 'number', `${name} tolerance 必须是数值`);
    assert.ok(spec.tolerance >= 0, `${name} tolerance 不能为负`);
    if (typeof spec.max === 'number') {
      assert.ok(spec.max <= spec.baseline + spec.tolerance, `${name} max 不得超过 baseline+tolerance`);
    }
  }
});

test('确定性测量不超基线阈值：MCP 预算、归档/队列上限、启动耗时全部在容忍范围内', async () => {
  const actual = await measureResourceBaseline();
  const result = evaluateBaseline(actual, baseline);
  assert.deepEqual(result.violations, []);
  assert.equal(result.checked, Object.keys(baseline.metrics).length);
  assert.ok(actual['mcp.toolsBytes'] <= 18432, 'MCP tools/list 仍须守住 18,432 B 预算');
  assert.ok(actual['mcp.toolCount'] === 17);
  assert.ok(actual['stream.pendingMaxBytes'] <= baseline.metrics['stream.pendingMaxBytes'].baseline);
  assert.ok(actual['archive.maxPersistQueueBytes'] <= baseline.metrics['archive.maxPersistQueueBytes'].baseline);
});

test('回归会红：任一指标超阈值、缺指标或基线未登记都产生 violation', async () => {
  const actual = await measureResourceBaseline();
  const overBudget = { ...actual, 'mcp.toolsBytes': 18433 };
  assert.ok(
    evaluateBaseline(overBudget, baseline).violations.some((line) => line.includes('mcp.toolsBytes')),
  );
  const overQueue = { ...actual, 'archive.maxPersistQueueBytes': 8 * 1024 * 1024 + 1 };
  assert.ok(
    evaluateBaseline(overQueue, baseline).violations.some((line) => line.includes('archive.maxPersistQueueBytes')),
  );
  const slowStartup = { ...actual, 'startup.moduleImportMs': 1_000_000 };
  assert.ok(
    evaluateBaseline(slowStartup, baseline).violations.some((line) => line.includes('startup.moduleImportMs')),
  );

  const missing = { ...actual };
  delete missing['stream.pendingMaxLines'];
  assert.ok(
    evaluateBaseline(missing, baseline).violations.some((line) => line.includes('缺少有效测量值')),
  );

  const extra = { ...actual, 'unregistered.metric': 1 };
  assert.ok(
    evaluateBaseline(extra, baseline).violations.some((line) => line.includes('未登记该指标')),
  );

  const exactChanged = { ...actual, 'mcp.toolCount': 18 };
  assert.ok(
    evaluateBaseline(exactChanged, baseline).violations.some((line) => line.includes('exact baseline')),
  );

  const badBaseline = { schema: 1, metrics: { 'mcp.toolsBytes': { baseline: 1, tolerance: 0, max: 5 } } };
  assert.ok(
    evaluateBaseline(actual, badBaseline).violations.some((line) => line.includes('max 5 超过 baseline+tolerance')),
  );
});

test('基线文件路径位于 scripts/perf/baseline.json 且是 JSON 数据', () => {
  assert.match(BASELINE_PATH.split(/[\\/]/).join('/'), /scripts\/perf\/baseline\.json$/);
});
