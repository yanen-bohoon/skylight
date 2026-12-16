/**
 * 第二轮复核 · 自写变异脚本（不复用开发脚本）。
 *
 * 每条变异只在**指定的源码文件**里替换一次（发现 0 次或多次直接报错），改完重建
 * client.js 再跑守门用例，最后写回原文并复算 SHA256。R4b/R5b 是「把提示改成只在
 * 控制台输出」的版本（任务要求覆盖这一形态）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const REPO = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const TESTS = ['test/log-viewer.test.mjs', 'test/log-viewer-ui.test.mjs'];

const MUTATIONS = [
  {
    id: 'R1', label: '必改1：prune 不再下发 days',
    file: 'client-src/model/history-browser-model.js',
    find: '        Number.isInteger(requestedDays) ? { dryRun: false, days: requestedDays } : { dryRun: false },',
    replace: '        { dryRun: false },',
    expect: 'A4 设 0 / A4 设 1 / 设 7 优先',
  },
  {
    id: 'R2', label: '必改1：readRetentionDays 改成constant 3',
    file: 'client-src/model/serial-log-model.js',
    find: '        const value = this.#settings.logRetentionDays;\n        return Number.isInteger(value) ? value : null;',
    replace: '        return 3;',
    expect: 'A4 设 0 / A4 设 1',
  },
  {
    id: 'R3', label: '必改1：没有设置源时猜默认 3（不再「不下发」）',
    file: 'client-src/model/history-browser-model.js',
    find: '    if (this.#readRetentionDaysSource === null) return null;',
    replace: '    if (this.#readRetentionDaysSource === null) return 3;',
    expect: '客户端没有猜天数',
  },
  {
    id: 'R4', label: '必改2：删掉「过滤只作用于已加载的页」提示',
    file: 'client-src/ui/sheets.js',
    find: "      view.filterActive === true\n        ? h('p', {",
    replace: "      false && view.filterActive === true\n        ? h('p', {",
    expect: '过滤生效时必须提示',
  },
  {
    id: 'R5', label: '必改2：删掉「仅显示最近 N 行」覆盖提示',
    file: 'client-src/ui/sheets.js',
    find: "      view.coverageLimited === true\n        ? h('p', {",
    replace: "      false && view.coverageLimited === true\n        ? h('p', {",
    expect: '撞到 40000 行上限时必须提示',
  },
  {
    id: 'R4b', label: '必改2：过滤提示改成只在控制台输出',
    file: 'client-src/ui/sheets.js',
    find: "        }, t('logViewerFilterScope', { lines: view.loadedLines }))",
    replace: "        }, (console.log('filter-scope', view.loadedLines), null))",
    expect: '过滤生效时必须提示',
  },
  {
    id: 'R5b', label: '必改2：覆盖提示改成只在控制台输出',
    file: 'client-src/ui/sheets.js',
    expect: '撞到 40000 行上限时必须提示',
    // `}))` 在文件里不唯一，用 anchor 方式把 coverage 块整体替换。
    findBlock: {
      start: "      view.coverageLimited === true\n        ? h('p', {",
      end: "        }))",
    },
  },
  {
    id: 'R6', label: '必改3：崩溃残留重新算进「过期删除」',
    file: 'client-src/model/history-browser-model.js',
    find: '        ? Math.max(0, value.deleted - value.evicted - value.crashed)',
    replace: '        ? Math.max(0, value.deleted - value.evicted)',
    expect: 'prune 提示按删除原因分开报',
  },
  {
    id: 'R6b', label: '必改3：容量淘汰重新算进「过期删除」',
    file: 'client-src/model/history-browser-model.js',
    find: '        ? Math.max(0, value.deleted - value.evicted - value.crashed)',
    replace: '        ? Math.max(0, value.deleted - value.crashed)',
    expect: 'prune 提示按删除原因分开报',
  },
  {
    id: 'R7', label: '必改3：台账把崩溃残留记成保留期到期',
    file: 'client-src/model/history-browser-model.js',
    find: '        if (crash > 0) {',
    replace: '        if (false) {',
    expect: '删除原因分三类',
  },
  {
    id: 'R8', label: '必改3：台账不落盘',
    file: 'client-src/model/history-browser-model.js',
    find: "    this.#deletedLedger = deletedLedger !== null && typeof deletedLedger === 'object' ? deletedLedger : null;",
    replace: '    this.#deletedLedger = null;',
    expect: '跨刷新仍分得清',
  },
  {
    id: 'R9', label: '必改3：「无记录」被写成「无文件」',
    file: 'client-src/model/history-browser-model.js',
    find: "      state: 'unrecorded', bytes: 0, fileKind: null, directoryName: key, closedAt: null, reason: null,",
    replace: "      state: 'none', bytes: 0, fileKind: null, directoryName: key, closedAt: null, reason: null,",
    expect: '两条「无记录」用例',
  },
  {
    id: 'R10', label: '必改3：「已删除」被写成「无文件」',
    file: 'client-src/model/history-browser-model.js',
    find: "        state: 'deleted',\n        bytes: Number.isFinite(ledger.bytes) ? ledger.bytes : 0,",
    replace: "        state: 'none',\n        bytes: Number.isFinite(ledger.bytes) ? ledger.bytes : 0,",
    expect: '跨刷新仍分得清',
  },
];

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}
function run(command, args) {
  const result = spawnSync(command, args, { cwd: REPO, stdio: 'inherit', shell: false });
  return result.status ?? 1;
}
const FILES = [...new Set(MUTATIONS.map(m => m.file))].concat('client.js');
const before = Object.fromEntries(FILES.map(f => [f, sha(path.join(REPO, f))]));

console.log('=== BEFORE SHA256 ===');
for (const [file, hash] of Object.entries(before)) console.log(`  ${file} = ${hash}`);

console.log('\n=== 未变异基跑（守门用例应为全绿） ===');
const baselineStatus = run('node', ['--test', '--test-isolation=none', ...TESTS]);

for (const mutation of MUTATIONS) {
  const target = path.join(REPO, mutation.file);
  const original = fs.readFileSync(target, 'utf8');
  let mutated;
  if (mutation.find) {
    const hits = original.split(mutation.find).length - 1;
    if (hits !== 1) {
      console.log(`\n### ${mutation.id} 注入点出现 ${hits} 次（要求恰好 1 次），跳过`);
      continue;
    }
    mutated = original.replace(mutation.find, mutation.replace);
  } else {
    const { start, end } = mutation.findBlock;
    const from = original.indexOf(start);
    const to = original.indexOf(end, from);
    if (from < 0 || to < 0) {
      console.log(`\n### ${mutation.id} 块定位失败，跳过`);
      continue;
    }
    const block = original.slice(from, to + end.length);
    mutated = original.replace(block, `      view.coverageLimited === true\n        ? h('p', {\n          className: 'dsl-log-viewer-warning',\n          'data-dsl-log-viewer-coverage': 'true',\n        }, (console.log('coverage', view.droppedOldest), null))\n        : null,`);
  }
  fs.writeFileSync(target, mutated, 'utf8');
  try {
    run('node', ['scripts/build-client.mjs']);
    console.log(`\n### ${mutation.id} ${mutation.label} → 源码 SHA ${sha(target)}`);
    run('node', ['--test', '--test-isolation=none', ...TESTS]);
  } finally {
    fs.writeFileSync(target, original, 'utf8');
    run('node', ['scripts/build-client.mjs']);
  }
  const restored = sha(target) === before[mutation.file] ? 'same=true' : 'MISMATCH';
  console.log(`### ${mutation.id} 还原 ${mutation.file} ${restored}`);
}

console.log('\n=== AFTER SHA256（还原核对） ===');
let allSame = true;
for (const file of FILES) {
  const now = sha(path.join(REPO, file));
  const same = now === before[file];
  if (!same) allSame = false;
  console.log(`  ${file} same=${same} ${now}`);
}
console.log(`\nBASELINE_STATUS=${baselineStatus}`);
console.log(`ALL_RESTORED=${allSame}`);
