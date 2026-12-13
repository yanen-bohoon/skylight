// U27 变异检查：每次改一处源码 → 跑目标用例 → 还原。必须三次都红。
// 用 Node 写文件（PowerShell 的 Set-Content 会把 UTF-8 中文写坏，变异本身反而先炸）。
//
// 它直接改写 `client-src/ui/*.js`，所以**每一条变异都包在 try/finally 里**：中途抛错、
// 子进程超时、或 Ctrl-C 都要把源码放回去。进程被硬杀（SIGKILL）时 finally 跑不到，
// 兜底是一进进程就装 SIGINT/SIGTERM 处理器，先还原再退出。
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const RENAME = 'client-src/ui/rename.js';
const TREE = 'client-src/ui/tree.js';

const MUTATIONS = [
  {
    name: 'M1 去掉 3s 超时（提交后根本不排超时计时器）',
    file: RENAME,
    from: '      const timer = schedule.set(() => expire(sessionId, opId), RENAME_TIMEOUT_MS);\n      timers.set(sessionId, timer);',
    to: '      // MUT1：3s 超时被移除\n',
  },
  {
    name: 'M2 保存中不忽略第二次 Enter（不查 pending）',
    file: RENAME,
    from: '      if (snapshot.pending[sessionId] !== undefined) return null;',
    to: '      if (false) return null; // MUT2',
  },
  {
    name: 'M3 closing 会话可编辑',
    file: RENAME,
    from: "  return entry !== null && typeof entry === 'object' && textValue(entry.id) !== '' && entry.state !== 'closing';",
    to: "  return entry !== null && typeof entry === 'object' && textValue(entry.id) !== ''; // MUT3",
  },
];

const original = new Map([RENAME, TREE].map((file) => [file, readFileSync(file, 'utf8')]));
const results = [];

/**
 * 把源码放回原样。幂等、且只在内容确实不同时才写（免得把所有文件的 mtime 都碰一遍）。
 * 任何退出路径都走它一次。
 */
function restoreAll() {
  for (const [file, source] of original) {
    try {
      if (readFileSync(file, 'utf8') !== source) writeFileSync(file, source, 'utf8');
    } catch {
      // 还原失败也不能再抛：否则 finally 里一抛就把原始错误盖掉。
    }
  }
}

// Ctrl-C / kill：finally 跑不到，先还原再退出（硬杀 SIGKILL 无法拦截，另行说明）。
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    restoreAll();
    process.exit(130);
  });
}

/** 单次跑目标文件（有超时：变异可能留下悬挂的计时器，直接杀，不拖住整轮）。 */
function runTarget() {
  const args = ['--test', '--test-isolation=none', ...(process.env.U27_TEST_FILE ? [process.env.U27_TEST_FILE] : ['test/shell-rename.test.mjs'])];
  try {
    return execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  } catch (error) {
    return `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
}

/**
 * 读 node 测试摘要里的 `fail N`。
 *
 * 前缀那个 `ℹ` 是多字节字符，按字节/字符去归一化会把整行弄坏——所以只认**行内的**
 * `fail <n>`，不碰前缀。
 */
const readFail = (output) => {
  const match = /^\s*fail (\d+)$/mu.exec(output) ?? /\bfail (\d+)\s*$/mu.exec(output);
  if (match !== null) return Number(match[1]);
  // 变异把整份文件写坏时 node 只报一条语法错：那也算红。
  return /SyntaxError|ERR_TEST_FAILURE/u.test(output) ? 1 : null;
};

try {
  for (const mutation of MUTATIONS) {
    const source = original.get(mutation.file);
    if (!source.includes(mutation.from)) {
      results.push({ name: mutation.name, verdict: 'ERROR: 变异锚点没找到' });
      continue;
    }
    let output;
    try {
      writeFileSync(mutation.file, source.replace(mutation.from, mutation.to), 'utf8');
      output = runTarget();
    } finally {
      // 一条变异的任何出口（含子进程抛错）都必须先还原，再记结果。
      writeFileSync(mutation.file, source, 'utf8');
    }
    const fail = readFail(output);
    const failedNames = [...output.matchAll(/[✖x] (rename: .+?) \(/gu)].map((match) => match[1]);
    results.push({
      name: mutation.name,
      verdict: fail !== null && fail > 0 ? `RED（fail=${fail}）` : 'GREEN!! 变异没被抓到',
      failedNames: [...new Set(failedNames)],
    });
  }

  // 还原后必须重新全绿（否则变异跑坏的是文件，不是行为）。
  const restored = runTarget();
  for (const result of results) {
    console.log(`\n${result.name}: ${result.verdict}`);
    for (const name of result.failedNames ?? []) console.log(`   ✖ ${name}`);
  }
  const restoredFail = readFail(restored);
  console.log(`\n还原后：${restoredFail === 0 ? 'GREEN（0 fail）' : `仍红（fail=${restoredFail}）`}`);
  // 变异跑完必须回到全绿，否则说明脚本本身把源码写坏了（不是变异被抓住）。
  process.exitCode = results.every((result) => result.verdict.startsWith('RED')) && restoredFail === 0 ? 0 : 1;
} finally {
  restoreAll();
}
