#!/usr/bin/env node
/**
 * PR 基线差异治理检查 CLI。
 * 用法：node scripts/ci/check-governance.mjs --base <sha> --head <sha> [--repo <path>] [--json]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, checkGovernance } from './repository-governance.mjs';

function main() {
  const args = process.argv.slice(2);
  const options = { repoRoot: ROOT, base: null, head: null, json: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--repo') options.repoRoot = path.resolve(args[++index] ?? '.');
    else if (arg === '--base') options.base = args[++index] ?? null;
    else if (arg === '--head') options.head = args[++index] ?? null;
    else if (arg === '--json') options.json = true;
    else {
      console.error(`repository-governance: 未知参数 ${arg}`);
      process.exit(2);
    }
  }
  if (!options.base || !options.head) {
    console.error('repository-governance: 必须提供 --base <sha> --head <sha>（缺参数不得静默跳过）');
    process.exit(2);
  }
  let result;
  try {
    result = checkGovernance(options);
  } catch (error) {
    console.error(`repository-governance: 检查异常：${error.message}`);
    process.exit(2);
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    console.log(`repository-governance ok: ${result.filesChecked} changed file(s) checked`);
  } else {
    console.error(`repository-governance FAILED: ${result.violations.length} violation(s)`);
    for (const violation of result.violations) {
      console.error(`- ${violation.rule}: ${violation.path} (${violation.detail})`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
