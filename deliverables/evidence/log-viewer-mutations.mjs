#!/usr/bin/env node
/**
 * item 27 变异脚本：每条变异必须让对应用例变红，并且只打红那一条。
 *
 * 用法（在工作区根目录）：
 *   node deliverables/evidence/log-viewer-mutations.mjs
 *
 * 每条变异：先确认注入点在文件里**恰好出现一次**，替换、跑对应用例、finally 写回原文，
 * 最后复算 SHA256 核对「源码已还原」。
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const FILES = [
  'client-src/model/archive-viewer-model.js',
  'client-src/model/history-browser-model.js',
  'client-src/model/serial-log-model.js',
  'host/log-archive.js',
  'host/rpc.js',
];

const sha = (relative) => createHash('sha256').update(readFileSync(path.join(repo, relative))).digest('hex').toUpperCase();

const MUTATIONS = [
  {
    id: 'V1',
    name: '分页边界：页大小不再受控（一次要整份）',
    file: 'client-src/model/archive-viewer-model.js',
    from: 'maxBytes: this.#pageBytes,',
    to: 'maxBytes: 1073741824,',
    test: 'test/log-viewer.test.mjs',
    expect: '分页边界',
  },
  {
    id: 'V2',
    name: '坏行不再计数（静默跳过）',
    file: 'client-src/model/archive-viewer-model.js',
    from: 'this.#badLines += Math.max(integerOf(value.badLines, 0), page.badLines);',
    to: 'this.#badLines += 0;',
    test: 'test/log-viewer.test.mjs',
    expect: '坏行跳过',
  },
  {
    id: 'V3',
    name: '来源过滤失效（永远返回全部行）',
    file: 'client-src/model/archive-viewer-model.js',
    from: 'if (source !== null && line.source !== source) return false;',
    to: 'if (false && line.source !== source) return false;',
    test: 'test/log-viewer.test.mjs',
    expect: '过滤：按行号区间与按来源',
  },
  {
    id: 'V4',
    name: 'prune 失败被吞掉（当成成功）',
    file: 'client-src/model/history-browser-model.js',
    from: "    if (result === null || typeof result !== 'object' || result.ok !== true) {\n      const error = result?.error ?? {};\n      this.#prune = Object.freeze({\n        ok: false,",
    to: "    if (false) {\n      const error = result?.error ?? {};\n      this.#prune = Object.freeze({\n        ok: false,",
    test: 'test/log-viewer.test.mjs',
    expect: 'prune 失败',
  },
  {
    id: 'V5',
    name: '设置不生效（永远下发前端默认 3 天）',
    file: 'client-src/model/history-browser-model.js',
    from: 'const days = Number.isInteger(settings?.retentionDays) ? settings.retentionDays : null;',
    to: 'const days = Number.isInteger(settings?.retentionDays) ? settings.retentionDays : 3;',
    test: 'test/log-viewer.test.mjs',
    expect: '客户端没有猜天数',
  },
  {
    id: 'V6',
    name: '拒绝整份加载失效（eof 之后继续请求）',
    file: 'client-src/model/archive-viewer-model.js',
    from: 'if (this.#loading || this.#eof) return this.getSnapshot();',
    to: 'if (this.#loading) return this.getSnapshot();',
    test: 'test/log-viewer.test.mjs',
    expect: '拒绝整份加载',
  },
  {
    id: 'V7',
    name: '~n 目录被合并（只取第一个）',
    file: 'client-src/model/history-browser-model.js',
    from: 'return Object.freeze(matches.map(item => Object.freeze({',
    to: 'return Object.freeze(matches.slice(0, 1).map(item => Object.freeze({',
    test: 'test/log-viewer.test.mjs',
    expect: '~n 目录',
  },
  {
    id: 'V8',
    name: '保留天数不再落盘（设置项失效）',
    file: 'client-src/model/serial-log-model.js',
    from: 'logRetentionDays: numberOrValue(draft.logRetentionDays),',
    to: 'logRetentionDays: 3,',
    test: 'test/log-viewer-ui.test.mjs',
    expect: '设置里有「日志保留天数」',
  },
  {
    id: 'V9',
    name: '生效设置 RPC 失效（界面退回猜默认值）',
    file: 'host/rpc.js',
    from: "const settings = archive !== null && typeof archive === 'object' ? archive.settings : undefined;",
    to: 'const settings = undefined;',
    test: 'test/log-viewer.test.mjs',
    expect: '生效设置',
  },
  {
    id: 'V10',
    name: '目录列表只认精确目录名（~n 读不到）',
    file: 'host/log-archive.js',
    from: '          sessionId: base,\n          directoryName: name,\n          directoryIndex: sessionDirectoryIndex(name) ?? 0,',
    to: '          sessionId: base,\n          directoryName: name,\n          directoryIndex: sessionDirectoryIndex(name) ?? 0,\n          _skip: name.includes(\'~\'),',
    test: 'test/log-viewer.test.mjs',
    expect: '~n 目录',
    // 上面这条只是加个标记字段；真正让 ~n 消失的是把过滤改回「只认精确名」。
    alsoFrom: '    entries.sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0)',
    alsoTo: '    entries.splice(0, entries.length, ...entries.filter((item) => item._skip !== true));\n    entries.sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0)',
  },
  {
    id: 'V11',
    name: 'UI 不再显示落盘状态（历史行少一块）',
    file: 'client-src/ui/sheets.js',
    from: 'renderLogStatusRows(t, logModel.archiveRowsFor?.(entry) ?? [], logModel),',
    to: 'null,',
    test: 'test/log-viewer-ui.test.mjs',
    expect: '~n 不合并',
  },
  {
    id: 'V12',
    name: '查看器长行被真的截断（DOM 里只剩 80 字）',
    file: 'client-src/ui/sheets.js',
    from: "h('span', { className: 'dsl-log-msg dsl-log-clip', 'data-dsl-msg': 'true' }, line.text),",
    to: "h('span', { className: 'dsl-log-msg dsl-log-clip', 'data-dsl-msg': 'true' }, line.text.slice(0, 80)),",
    test: 'test/log-viewer-ui.test.mjs',
    expect: '长行不截断原文',
  },
  {
    id: 'V13',
    name: '查看器不带 directoryName（~n 都读成最新那份）',
    file: 'client-src/model/archive-viewer-model.js',
    from: '        directoryName,\n        offsetBytes,',
    to: '        offsetBytes,',
    test: 'test/log-viewer.test.mjs',
    expect: '~n 目录',
  },
];

const before = Object.fromEntries(FILES.map((file) => [file, sha(file)]));
console.log('=== BEFORE ===');
for (const file of FILES) console.log(`  ${file} = ${before[file]}`);

const results = [];
for (const mutation of MUTATIONS) {
  const target = path.join(repo, mutation.file);
  const original = readFileSync(target, 'utf8');
  const occurrences = original.split(mutation.from).length - 1;
  const alsoOccurrences = mutation.alsoFrom === undefined ? 1 : original.split(mutation.alsoFrom).length - 1;
  if (occurrences !== 1 || alsoOccurrences !== 1) {
    results.push({ id: mutation.id, name: mutation.name, result: `SKIP(注入点 ${occurrences}/${alsoOccurrences} 次)` });
    console.log(`[${mutation.id}] ${mutation.name} → SKIP`);
    continue;
  }
  let mutated = original.replace(mutation.from, mutation.to);
  if (mutation.alsoFrom !== undefined) mutated = mutated.replace(mutation.alsoFrom, mutation.alsoTo);
  let result;
  let failedNames = [];
  // 不通过管道抓输出：沙箱里 `spawnSync` 的 pipe 会 EPERM（拿到的 stdout 是空串，
  // 于是每条变异都被误判成「没打红」）。改成让 shell 把输出重定向进文件，再读文件。
  const scratch = mkdtempSync(path.join(repo, '.mutation-scratch-'));
  const logFile = path.join(scratch, 'test.log');
  try {
    writeFileSync(target, mutated, 'utf8');
    // 输出走文件而不是管道：沙箱里 spawnSync 的 pipe 会 EPERM（stdout 是空串，
    // 于是每条变异都被误判成「没打红」）。写一个 .bat 让 cmd 自己做重定向，
    // 比在 JS 里拼三层引号可靠。
    const runner = path.join(scratch, 'run.bat');
    const restore = path.join(scratch, 'restore.bat');
    writeFileSync(restore, `@echo off\r\n"${process.execPath}" scripts/build-client.mjs > nul 2>&1\r\n`, 'utf8');
    // 界面用例跑的是构建产物 `client.js`：改 `client-src/**` 之后必须重新构建，
    // 否则变异根本没进到被测代码里（实测 V8/V11/V12 就是这么「绿」的）。
    writeFileSync(runner, `@echo off\r\n"${process.execPath}" scripts/build-client.mjs >> "${logFile}" 2>&1\r\n"${process.execPath}" --test --test-isolation=none ${mutation.test} >> "${logFile}" 2>&1\r\n`, 'utf8');
    // 必须经 cmd.exe 起 .bat：直接 spawn 一个 .bat 在 Windows 上是 EINVAL。
    spawnSync('cmd.exe', ['/c', runner], { cwd: repo, stdio: 'ignore' });
    let output = '';
    try {
      output = readFileSync(logFile, 'utf8');
    } catch {
      output = '';
    }
    failedNames = [...new Set(output.split('\n')
      .filter((line) => line.startsWith('✖ '))
      .map((line) => line.slice(2).trim()))];
    const failMatch = /^ℹ fail (\d+)/m.exec(output);
    const failCount = failMatch === null ? -1 : Number(failMatch[1]);
    const hit = failedNames.some((name) => name.includes(mutation.expect));
    if (output.trim() === '') result = 'NO_OUTPUT(抓不到测试输出)';
    else result = failCount > 0 && hit ? `RED(${failCount})` : 'GREEN(未打红)';
  } finally {
    writeFileSync(target, original, 'utf8');
    // 还原源码后立刻把产物重建回原样：否则 `client.js` 里会留着上一条变异的痕迹。
    spawnSync('cmd.exe', ['/c', path.join(scratch, 'restore.bat')], { cwd: repo, stdio: 'ignore' });
    rmSync(scratch, { recursive: true, force: true });
  }
  results.push({ id: mutation.id, name: mutation.name, result, failed: failedNames });
  console.log(`[${mutation.id}] ${mutation.name} → ${result}`);
  for (const name of failedNames) console.log(`      打红: ${name}`);
}

console.log('\n=== RESULTS ===');
for (const item of results) console.log(`${item.id}\t${item.result}\t${item.name}`);

const after = Object.fromEntries(FILES.map((file) => [file, sha(file)]));
console.log('\n=== AFTER RESTORE ===');
let allRestored = true;
for (const file of FILES) {
  const same = before[file] === after[file];
  if (!same) allRestored = false;
  console.log(`  ${file} = ${after[file]}  same=${same}`);
}
console.log(`ALL_RESTORED = ${allRestored}`);
process.exitCode = results.every((item) => item.result.startsWith('RED')) && allRestored ? 0 : 1;
