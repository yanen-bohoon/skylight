#!/usr/bin/env node
/**
 * 启用仓库自带的 Git 钩子（把 core.hooksPath 指向 .githooks）。
 * 推送前会自动执行 scripts/security/scan-secrets.mjs --pre-push。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hook = path.join(root, '.githooks', 'pre-push');
if (!existsSync(hook)) {
  console.error(`hooks: 缺少 ${hook}`);
  process.exit(1);
}
const run = spawnSync('git', ['-C', root, 'config', 'core.hooksPath', '.githooks'], { encoding: 'utf8' });
if (run.error !== undefined && run.error !== null) {
  console.error(`hooks: 无法运行 git：${run.error.message}`);
  process.exit(1);
}
if (run.status !== 0) {
  console.error(`hooks: 设置 core.hooksPath 失败：${String(run.stderr).trim()}`);
  process.exit(1);
}
console.log('hooks: core.hooksPath=.githooks（pre-push 将运行 secret scan）');
