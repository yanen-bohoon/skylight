// U41 变异检查：准入判断 / peer 第四参 / release 次数各改坏一次，目标用例必须红；
// 每次变异后都把源码按字节还原，最后再跑一遍确认全绿。
//
// 关键点与 scripts/u27-mutations.mjs 相同：用 Node 写文件（PowerShell 的
// Set-Content 会把 UTF-8 中文写坏），每条变异都包在 try/finally 里，收到
// SIGINT/SIGTERM 也先还原再退出。
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const STREAM = 'host/stream.js';
const FILES = [STREAM];
const TEST_FILES = ['test/stream.test.mjs', 'test/ssh-terminal-stream.test.mjs', 'test/dsh-030-compat.test.mjs'];

const MUTATIONS = [
  {
    name: 'M1 把「有没有 admitConnection」判断改坏（0.2.x 分支永不进入）',
    file: STREAM,
    from: "  if (typeof admit === 'function') {",
    to: '  if (false) { // MUT1',
  },
  {
    name: 'M2 把 peer 第四参判断改坏（0.3.x 分支永不进入）',
    file: STREAM,
    from: '  if (hasPeerArgument === true) return { release: null };',
    to: '  if (false) return { release: null }; // MUT2',
  },
  {
    name: 'M3 漏调 release（不挂到原始 socket 的 close 上）',
    file: STREAM,
    from: "    if (typeof socket.once === 'function') socket.once('close', release);",
    to: '    // MUT3：漏挂 socket close',
  },
  {
    name: 'M4 release 双调（去掉幂等守卫）',
    file: STREAM,
    from: '      if (released) return;',
    to: '      // MUT4：去掉幂等守卫',
  },
];

const original = new Map(FILES.map((file) => [file, readFileSync(file, 'utf8')]));
const results = [];

function restoreAll() {
  for (const [file, source] of original) {
    try {
      if (readFileSync(file, 'utf8') !== source) writeFileSync(file, source, 'utf8');
    } catch {
      // 还原失败不能再抛，否则会盖掉原始错误。
    }
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    restoreAll();
    process.exit(130);
  });
}

function runTarget() {
  const args = ['--test', '--test-isolation=none', ...TEST_FILES];
  try {
    return execFileSync(process.execPath, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 180_000,
    });
  } catch (error) {
    return `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
}

const readFail = (output) => {
  const match = /^\s*fail (\d+)$/mu.exec(output) ?? /\bfail (\d+)\s*$/mu.exec(output);
  if (match !== null) return Number(match[1]);
  return /SyntaxError|ERR_TEST_FAILURE/u.test(output) ? 1 : null;
};

try {
  for (const mutation of MUTATIONS) {
    const source = original.get(mutation.file);
    if (!source.includes(mutation.from)) {
      results.push({ name: mutation.name, verdict: 'ERROR: 变异锚点没找到', failedNames: [] });
      continue;
    }
    let output;
    try {
      writeFileSync(mutation.file, source.replace(mutation.from, mutation.to), 'utf8');
      output = runTarget();
    } finally {
      writeFileSync(mutation.file, source, 'utf8');
    }
    const fail = readFail(output);
    const failedNames = [...output.matchAll(/[✖x] (.+?) \(/gu)].map((match) => match[1]);
    results.push({
      name: mutation.name,
      verdict: fail !== null && fail > 0 ? `RED（fail=${fail}）` : 'GREEN!! 变异没被抓到',
      failedNames: [...new Set(failedNames)],
    });
  }

  const restored = runTarget();
  for (const result of results) {
    console.log(`\n${result.name}: ${result.verdict}`);
    for (const name of result.failedNames ?? []) console.log(`   ✖ ${name}`);
  }
  const restoredFail = readFail(restored);
  console.log(`\n还原后：${restoredFail === 0 ? 'GREEN（0 fail）' : `仍红（fail=${restoredFail}）`}`);

  const byteIdentical = FILES.every((file) => readFileSync(file, 'utf8') === original.get(file));
  console.log(`还原字节一致：${byteIdentical ? '是' : '否'}`);

  process.exitCode = results.every((result) => result.verdict.startsWith('RED'))
    && restoredFail === 0
    && byteIdentical ? 0 : 1;
} finally {
  restoreAll();
}
