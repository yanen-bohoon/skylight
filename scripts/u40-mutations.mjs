// U40 变异检查：起窗跳过 / 30s 去抖 / 拉起失败信封，各改一处 → 跑目标用例 → 还原。
// 目标用例是 `test/shell-window-show.test.mjs`（真实 createMainHost + 假 spawn）。
//
// 每条变异都包在 try/finally 里；Ctrl-C 先还原再退出。收尾用 SHA-256 对比，
// 证明源码是**逐字节**放回去的，而不是"看起来一样"。
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const APP = 'app/main.mjs';
const SHELL = 'shell/main.mjs';
const TARGET = 'test/shell-window-show.test.mjs';

const MUTATIONS = [
  {
    name: 'M1 起窗跳过：已 attached 也照样再拉一个窗口',
    file: APP,
    from: `      attached: () => {
        const state = readHostShellStatus();
        return state.attached === true || state.windowOpen === true;
      },`,
    to: `      attached: () => false, // MUT1：跳过条件被拿掉`,
    expect: 'auto: 已 attached 或 windowOpen 的主机在 ready 时跳过 spawn',
  },
  {
    name: 'M2 去抖：30s 内重复调用也 spawn',
    file: SHELL,
    from: '      if (lastSpawnAt !== null && at - lastSpawnAt < debounceMs) return answer(false);',
    to: '      // MUT2：30s 去抖被移除',
    expect: 'auto: 主机 ready 后 spawn 壳一次；30s 内去抖；attached 时跳过',
  },
  {
    name: 'M3 失败信封：spawn 失败被吞成成功',
    file: APP,
    from: `          const shown = await windowShow.show();
          if (shown.ok === false) return shown;`,
    to: `          const shown = await windowShow.show();
          // MUT3：失败信封被吞，冒充成功`,
    expect: 'auto: spawn 失败 → host/shell-failed（不是静默的 spawned:false）',
  },
];

const original = new Map([APP, SHELL].map((file) => [file, readFileSync(file, 'utf8')]));
const hash = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const originalHashes = new Map([...original].map(([file, text]) => [file, hash(text)]));

function restoreAll() {
  for (const [file, source] of original) {
    try {
      if (readFileSync(file, 'utf8') !== source) writeFileSync(file, source, 'utf8');
    } catch {
      // 还原失败不再抛：别盖掉原始错误。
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
  try {
    return execFileSync(process.execPath, ['--test', '--test-isolation=none', TARGET], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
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

const failedNames = (output) => [...new Set(
  [...output.matchAll(/[✖x] (auto: .+?) \(/gu)].map((match) => match[1]),
)];

const results = [];
try {
  for (const mutation of MUTATIONS) {
    const source = original.get(mutation.file);
    if (!source.includes(mutation.from)) {
      results.push({ name: mutation.name, verdict: 'ERROR: 变异锚点没找到', failed: [] });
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
    const names = failedNames(output);
    const caught = fail !== null && fail > 0 && names.includes(mutation.expect);
    results.push({
      name: mutation.name,
      verdict: caught ? `RED（fail=${fail}，目标用例被抓住）` : `GREEN!! 变异没被目标用例抓到（fail=${fail ?? '?'}）`,
      failed: names,
    });
  }

  const restored = runTarget();
  const restoredFail = readFail(restored);
  console.log('');
  for (const result of results) {
    console.log(`${result.name}: ${result.verdict}`);
    for (const name of result.failed) console.log(`   ✖ ${name}`);
  }
  const hashesNow = [...original.keys()].map((file) => `${file} ${hash(readFileSync(file, 'utf8')) === originalHashes.get(file) ? 'SHA-256 一致' : 'SHA-256 不一致!!'}`);
  console.log(`\n还原后：${restoredFail === 0 ? 'GREEN（0 fail）' : `仍红（fail=${restoredFail}）`}`);
  for (const line of hashesNow) console.log(`   ${line}`);
  process.exitCode = results.every((result) => result.verdict.startsWith('RED')) && restoredFail === 0
    && hashesNow.every((line) => line.endsWith('SHA-256 一致'))
    ? 0
    : 1;
} finally {
  restoreAll();
}
