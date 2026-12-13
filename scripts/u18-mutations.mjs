// U18 变异检查：每次改一处源码 → 跑目标用例 → 还原。三个变异都必须红。
// 用 Node 写文件（PowerShell 的 Set-Content 会把 UTF-8 中文写坏，变异本身反而先炸）。
//
// 每条变异都包在 try/finally 里：中途抛错、子进程超时、或 Ctrl-C 都要把源码放回去。
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const ACTIONS = 'host/actions.js';

const MUTATIONS = [
  {
    name: 'M1 root 缺 projectKey 时把 logs.prune 升成 global（清全部项目）',
    file: ACTIONS,
    from: `  const projectKey = projectKeyOf(ctx);
  return ok(await archive.prune({
    projectKey,`,
    to: `  const projectKey = projectKeyOf(ctx);
  if (ctx.scope.level === 'global' && ctx.params.projectKey === undefined) {
    // MUT1：缺省 projectKey 被读成"全部项目"
    const summaries = await archive.pruneAllProjects({
      ...ctx.params.days === undefined ? {} : { days: ctx.params.days },
      ...ctx.params.maxBytes === undefined ? {} : { maxBytes: ctx.params.maxBytes },
    });
    return ok(summaries[0] ?? {});
  }
  return ok(await archive.prune({
    projectKey,`,
  },
  {
    name: 'M2 把 SSH_PROFILE_ERROR_PREFIXES 当白名单收窄（profile-store-* 被改写成 profile-operation-failed）',
    file: ACTIONS,
    from: "const SSH_PROFILE_ERROR_PREFIXES = Object.freeze(['ssh/']);",
    // 陷阱一：把"快照分组"当成运行时白名单。`ssh/profile-store-corrupt` 不在清单里，
    // 于是落到 fallback `ssh/profile-operation-failed`——换码就是换因果关系。
    to: "const SSH_PROFILE_ERROR_PREFIXES = Object.freeze(['ssh/profile-not-found', 'ssh/profile-invalid', 'ssh/key-', 'ssh/bootstrap-', 'ssh/audit-']); // MUT2",
  },
  {
    name: 'M3 logs.settings 不包 {settings}（平板返回设置对象）',
    file: ACTIONS,
    from: '  return ok({ settings: { ...settings } });',
    to: '  return ok({ ...settings }); // MUT3',
  },
];

const TARGETS = ['test/host-contract.test.mjs', 'test/host-scope.test.mjs'];

const original = new Map([ACTIONS].map((file) => [file, readFileSync(file, 'utf8')]));
const results = [];

/** 把源码放回原样。幂等、且只在内容确实不同时才写（免得把所有文件的 mtime 都碰一遍）。 */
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

/**
 * 单次跑目标文件（有超时：变异可能留下悬挂的计时器，直接杀，不拖住整轮）。
 *
 * 注意：宿主要执行子进程，必须提升权限跑本脚本（沙箱会以 `spawn EPERM` 拦掉管道）。
 */
function runTargets() {
  const args = ['--test', '--test-isolation=none', ...TARGETS];
  try {
    return execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000 });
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
      output = runTargets();
    } finally {
      // 一条变异的任何出口（含子进程抛错）都必须先还原，再记结果。
      writeFileSync(mutation.file, source, 'utf8');
    }
    const fail = readFail(output);
    const failedNames = [...output.matchAll(/✖ (.+?) \(/gu)].map((match) => match[1]);
    results.push({
      name: mutation.name,
      verdict: fail !== null && fail > 0 ? `RED（fail=${fail}）` : 'GREEN!! 变异没被抓到',
      failedNames: [...new Set(failedNames)],
    });
  }

  // 还原后必须重新全绿（否则变异跑坏的是文件，不是行为）。
  const restored = runTargets();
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
