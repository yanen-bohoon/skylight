#!/usr/bin/env node
/**
 * 需求 ↔ 可执行端到端验收测试映射检查。
 *
 * 用法：
 *   node scripts/ci/check-requirements.mjs             # 只校验映射结构与测试声明
 *   node scripts/ci/check-requirements.mjs --run       # 另外实际运行映射测试并要求非 skip 通过
 *   node scripts/ci/check-requirements.mjs --json
 */
import {
  loadRequirementsMap,
  runAcceptanceTests,
  validateRequirementsMap,
} from './requirements-map.mjs';

const args = process.argv.slice(2);
const json = args.includes('--json');
const run = args.includes('--run');

let map;
try {
  map = loadRequirementsMap();
} catch (error) {
  console.error(`requirements: 无法读取映射表：${error.message}`);
  process.exit(2);
}

const validation = validateRequirementsMap(map);
const violations = [...validation.violations];
let execution = null;
if (run && violations.length === 0) {
  execution = runAcceptanceTests(map);
  violations.push(...execution.violations);
}

const summary = {
  requirements: validation.requirements.length,
  acceptanceLinks: validation.requirements.reduce((count, entry) => count + (entry.acceptance?.length ?? 0), 0),
  ranTests: run,
  filesRun: execution?.filesRun ?? 0,
  testsVerified: execution?.testsVerified ?? 0,
  ok: violations.length === 0,
  violations,
};

if (json) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} else if (violations.length === 0) {
  console.log(
    `requirements ok: ${summary.requirements} requirements, ${summary.acceptanceLinks} acceptance links`
    + `${run ? `, ${summary.testsVerified} tests executed in ${summary.filesRun} files` : ' (structure only)'}`,
  );
} else {
  console.error(`requirements FAILED: ${violations.length} violation(s)`);
  for (const violation of violations) console.error(`- ${violation}`);
}
process.exit(violations.length === 0 ? 0 : 1);
