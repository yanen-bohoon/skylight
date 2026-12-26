#!/usr/bin/env node
/**
 * 测试削弱守卫：检查 PR 基线差异里测试是否被删除、改名删除用例、无理由 skip、
 * 减少/弱化断言、.only 聚焦，或删除受保护守卫文件。
 *
 * 用法：
 *   node scripts/ci/check-test-integrity.mjs --base <sha> --head <sha> [--repo <path>] [--json]
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { declaredTestTitles, loadRequirementsMap } from './requirements-map.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PROTECTED_GUARD_PATHS = Object.freeze([
  'scripts/ci/check-test-integrity.mjs',
  'test/test-integrity.test.mjs',
  'scripts/ci/requirements-map.mjs',
  'scripts/ci/requirements-map.json',
  'test/requirements-traceability.test.mjs',
  'scripts/ci/check-requirements.mjs',
  'scripts/ci/repository-governance.mjs',
  'scripts/ci/check-governance.mjs',
  'test/repository-governance.test.mjs',
  'scripts/security/scan-secrets.mjs',
  'test/secret-scan.test.mjs',
  'scripts/ci/classify-failures.mjs',
  'test/failure-classification.test.mjs',
  'scripts/perf/resource-baseline.mjs',
  'scripts/perf/baseline.json',
  'scripts/ci/validate-release-package.mjs',
  'test/release-package-validator.test.mjs',
  '.github/workflows/pr-ci.yml',
]);

const ASSERTION_RE = /\bassert\s*\.\s*(ok|equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notDeepEqual|match|doesNotMatch|rejects|throws|fail|ifError)\s*\(|\bassert\s*\(/g;
const STRONG_ASSERTIONS = new Set([
  'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'notEqual', 'notDeepEqual',
  'match', 'doesNotMatch', 'rejects', 'throws',
]);
const WEAK_ASSERTION_PATTERNS = [
  /assert\.ok\(\s*true\s*\)/,
  /assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\(\s*([^,]+?)\s*,\s*\1\s*[,)]/,
];

function countAssertions(source) {
  let total = 0;
  let strong = 0;
  for (const match of String(source).matchAll(ASSERTION_RE)) {
    total += 1;
    if (match[1] !== undefined && STRONG_ASSERTIONS.has(match[1])) strong += 1;
  }
  return { total, strong };
}

function addedLinesOf(diffText) {
  const lines = [];
  for (const line of String(diffText ?? '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) lines.push(line.slice(1));
  }
  return lines;
}

function isSkipLine(line) {
  if (/\b(?:test|it|describe)\.(?:skip|todo)\s*\(/.test(line)) return { kind: 'unconditional' };
  if (/\bskip\s*:\s*true\b/.test(line)) return { kind: 'unconditional' };
  if (/\bt\.skip\s*\(\s*\)/.test(line)) return { kind: 'unconditional' };
  const conditional = /\bskip\s*:\s*(?!false\b)([^,}]+)/.exec(line);
  if (conditional !== null) {
    const expression = conditional[1];
    const reasoned = /\?/.test(expression)
      && (/(['"`])[^'"`]{3,}\1/.test(expression) || /\bSKIP_[A-Z0-9_]+\b/.test(expression) || /\bREASON_[A-Z0-9_]+\b/.test(expression));
    return { kind: reasoned ? 'reasoned' : 'unconditional' };
  }
  if (/\bt\.skip\s*\(\s*(['"`])[^'"`]{3,}\1/.test(line)) return { kind: 'reasoned' };
  return null;
}

export const INTEGRITY_RULES = Object.freeze([
  {
    id: 'deleted-test-file',
    check({ base, head, file }) {
      if (base !== null && head === null) return [{ rule: 'deleted-test-file', file, detail: '测试文件被删除' }];
      return [];
    },
  },
  {
    id: 'removed-test',
    check({ base, head, file }) {
      if (base === null || head === null) return [];
      const baseTitles = declaredTestTitles(base);
      const headTitles = declaredTestTitles(head);
      return [...baseTitles]
        .filter((title) => !headTitles.has(title))
        .map((title) => ({ rule: 'removed-test', file, detail: `测试用例被删除/改名: ${title}` }));
    },
  },
  {
    id: 'new-skip',
    check({ file, addedLines, mandatoryFile }) {
      const violations = [];
      for (const line of addedLines) {
        const skip = isSkipLine(line);
        if (skip === null) continue;
        if (mandatoryFile) {
          violations.push({ rule: 'mandatory-test-skip', file, detail: '必跑需求映射测试被新增 skip/todo' });
        } else if (skip.kind === 'unconditional') {
          violations.push({ rule: 'new-skip', file, detail: '新增无理由 skip/todo' });
        }
      }
      return violations;
    },
  },
  {
    id: 'focused-test',
    check({ file, addedLines }) {
      return addedLines
        .filter((line) => /\b(?:test|it|describe)\.only\s*\(/.test(line))
        .map(() => ({ rule: 'focused-test', file, detail: '新增 .only 会静默跳过其他测试' }));
    },
  },
  {
    id: 'removed-assertion',
    check({ base, head, file }) {
      if (base === null || head === null) return [];
      const before = countAssertions(base);
      const after = countAssertions(head);
      if (after.total < before.total) {
        return [{ rule: 'removed-assertion', file, detail: `断言数减少 ${before.total} -> ${after.total}` }];
      }
      return [];
    },
  },
  {
    id: 'weakened-assertion',
    check({ base, head, file, addedLines }) {
      const violations = [];
      if (base !== null && head !== null) {
        const before = countAssertions(base);
        const after = countAssertions(head);
        if (after.strong < before.strong) {
          violations.push({ rule: 'weakened-assertion', file, detail: `强断言减少 ${before.strong} -> ${after.strong}` });
        }
      }
      for (const line of addedLines) {
        if (WEAK_ASSERTION_PATTERNS.some((pattern) => pattern.test(line))) {
          violations.push({ rule: 'weakened-assertion', file, detail: '新增恒真/自比较断言' });
        }
      }
      return violations;
    },
  },
]);

/** 校验单个测试文件的 base/head 内容对。可传入规则子集用于变异红证。 */
export function evaluateFilePair({
  file,
  base,
  head,
  addedLines,
  mandatoryFile = false,
  rules = INTEGRITY_RULES,
}) {
  // head 中的 test-integrity-waiver 评论不具备自授权效力：所有规则结果一律返回。
  // 例外必须走基线预批准的外部流程，不允许在本 PR 内自我豁免。
  const all = [];
  for (const rule of rules) {
    const found = rule.check({ file, base, head, addedLines, mandatoryFile });
    for (const violation of found) all.push({ ...violation, rule: violation.rule ?? rule.id });
  }
  return all;
}

function git(repoRoot, args, { encoding = 'utf8' } = {}) {
  const run = spawnSync('git', ['-C', repoRoot, ...args], {
    encoding,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error !== undefined && run.error !== null) throw run.error;
  if (run.status !== 0) {
    throw new Error(`git ${args[0]} 失败 (${run.status}): ${String(run.stderr ?? '').trim().slice(0, 300)}`);
  }
  return run.stdout;
}

function listTestFiles(repoRoot, rev) {
  const out = git(repoRoot, ['ls-tree', '-r', '--name-only', rev, '--', 'test']);
  return out.split(/\r?\n/).filter((file) => /\.test\.mjs$/.test(file));
}

function showAt(repoRoot, rev, file) {
  try {
    return git(repoRoot, ['show', `${rev}:${file}`]);
  } catch {
    return null;
  }
}

export function resolveMergeBase(repoRoot, base, head) {
  const resolved = String(git(repoRoot, ['merge-base', base, head])).trim();
  if (resolved === '') throw new Error(`git merge-base 失败：${base} 与 ${head} 没有共同祖先`);
  return resolved;
}

function parseNameStatus(output) {
  const tokens = String(output).split('\0').filter((token, index, all) => !(token === '' && index === all.length - 1));
  const changes = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    if (status === '') continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[index++];
      const newPath = tokens[index++];
      changes.push({ status: code, oldPath, path: newPath });
    } else {
      changes.push({ status: code, oldPath: null, path: tokens[index++] });
    }
  }
  return changes;
}

export function mandatoryTitlesFromMap(map) {
  const mandatory = new Map();
  for (const entry of map?.requirements ?? []) {
    for (const link of entry.acceptance ?? []) {
      if (!mandatory.has(link.file)) mandatory.set(link.file, new Set());
      mandatory.get(link.file).add(link.test);
    }
  }
  return mandatory;
}

export function checkTestIntegrity({
  repoRoot = ROOT,
  base,
  head,
  mandatoryTests = null,
  rules = INTEGRITY_RULES,
}) {
  if (!base || !head) throw new Error('必须提供 base 与 head 提交');
  const mandatory = mandatoryTests ?? mandatoryTitlesFromMap(loadRequirementsMap());
  const violations = [];
  // PR 只对 merge-base(base, head)→head 负责：目标分支并发前进时，
  // 不能把 base 新提交里新增的测试误判为 PR 删除。
  const compareBase = resolveMergeBase(repoRoot, base, head);
  const baseFiles = new Set(listTestFiles(repoRoot, compareBase));
  const headFiles = new Set(listTestFiles(repoRoot, head));
  const allFiles = [...new Set([...baseFiles, ...headFiles])].sort();

  for (const file of allFiles) {
    const baseContent = baseFiles.has(file) ? showAt(repoRoot, compareBase, file) : null;
    const headContent = headFiles.has(file) ? showAt(repoRoot, head, file) : null;
    let addedLines = [];
    if (baseContent !== null && headContent !== null) {
      addedLines = addedLinesOf(git(repoRoot, ['diff', '--unified=0', compareBase, head, '--', file]));
    } else if (headContent !== null) {
      addedLines = headContent.split(/\r?\n/);
    }
    const mandatoryFile = mandatory.has(file);
    violations.push(...evaluateFilePair({
      file,
      base: baseContent,
      head: headContent,
      addedLines,
      mandatoryFile,
      rules,
    }));
  }

  const statusChanges = parseNameStatus(git(repoRoot, ['diff', '--name-status', '-z', '-M', compareBase, head]));
  for (const change of statusChanges) {
    if (change.status === 'D' && PROTECTED_GUARD_PATHS.includes(change.path)) {
      violations.push({ rule: 'deleted-guard-file', file: change.path, detail: '受保护守卫/CI 文件被删除' });
    }
    if ((change.status === 'R' || change.status === 'C') && change.oldPath !== null
      && PROTECTED_GUARD_PATHS.includes(change.oldPath)) {
      violations.push({ rule: 'moved-guard-file', file: change.oldPath, detail: `受保护守卫/CI 文件被移动/改名到 ${change.path}` });
    }
  }
  return { ok: violations.length === 0, filesChecked: allFiles.length, violations };
}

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
      console.error(`test-integrity: 未知参数 ${arg}`);
      process.exit(2);
    }
  }
  if (!options.base || !options.head) {
    console.error('test-integrity: 必须提供 --base <sha> --head <sha>（缺参数不得静默跳过）');
    process.exit(2);
  }
  let result;
  try {
    result = checkTestIntegrity(options);
  } catch (error) {
    console.error(`test-integrity: 检查异常：${error.message}`);
    process.exit(2);
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    console.log(`test-integrity ok: ${result.filesChecked} test file(s) checked`);
  } else {
    console.error(`test-integrity FAILED: ${result.violations.length} violation(s)`);
    for (const violation of result.violations) {
      console.error(`- ${violation.rule}: ${violation.file} (${violation.detail})`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
