/**
 * R5b 重跑：「仅显示最近 N 行」提示改成只在控制台输出（上次块定位串写错，导致整个
 * sheets.js 语法坏掉、13 条 UI 用例全红——那是无效证据）。这次用**整块精确替换**。
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const REPO = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const FILE = 'client-src/ui/sheets.js';
const TESTS = ['test/log-viewer.test.mjs', 'test/log-viewer-ui.test.mjs'];
const target = `${REPO}/${FILE}`;

const FIND = [
  '      view.coverageLimited === true',
  '        ? h(\'p\', {',
  "          className: 'dsl-log-viewer-warning',",
  "          'data-dsl-log-viewer-coverage': 'true',",
  '        }, t(\'logViewerCoverageLimited\', {',
  '          kept: view.residentLimit,',
  '          dropped: view.droppedOldest,',
  '        }))',
  '        : null,',
].join('\n');

const REPLACE = [
  '      view.coverageLimited === true',
  '        ? (console.log(\'coverage\', view.droppedOldest), null)',
  '        : null,',
].join('\n');

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
const run = (command, args) => spawnSync(command, args, { cwd: REPO, stdio: 'inherit' }).status ?? 1;

const before = sha(target);
const original = fs.readFileSync(target, 'utf8');
const hits = original.split(FIND).length - 1;
console.log(`=== R5b(重跑) 注入点出现 ${hits} 次 ===`);
if (hits !== 1) process.exit(2);
fs.writeFileSync(target, original.replace(FIND, REPLACE), 'utf8');
try {
  run('node', ['scripts/build-client.mjs']);
  console.log(`### R5b 变异后源码 SHA ${sha(target)}`);
  run('node', ['--test', '--test-isolation=none', ...TESTS]);
} finally {
  fs.writeFileSync(target, original, 'utf8');
  run('node', ['scripts/build-client.mjs']);
}
console.log(`### R5b 还原 same=${sha(target) === before}`);
console.log(`### client.js SHA ${sha(`${REPO}/client.js`)}`);
