import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflowWiringViolations } from '../scripts/ci/repository-governance.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PR_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'pr-ci.yml');
const PUSH_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'main-push-ci.yml');

const PR_BASE_EXPR = '${{ github.event.pull_request.base.sha }}';
const PR_HEAD_EXPR = '${{ github.event.pull_request.head.sha }}';
const ALL_ZERO_SHA = '0'.repeat(40);
const PUSH_BASE_EXPR = `\${{ github.event.before != '${ALL_ZERO_SHA}' && github.event.before || format('{0}^', github.sha) }}`;
const PUSH_HEAD_EXPR = '${{ github.sha }}';

function readWorkflow(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function topLevelSection(source, name) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line === `${name}:`);
  assert.notEqual(start, -1, `缺少顶层 ${name}: 段`);
  const body = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === '' || /^\s/.test(line)) body.push(line);
    else break;
  }
  while (body.length > 0 && body[body.length - 1] === '') body.pop();
  return [`${name}:`, ...body].join('\n');
}

function normalizePushJobs(pushJobs) {
  let diffCount = 0;
  let baseCount = 0;
  let headCount = 0;
  let normalized = pushJobs.replace(
    `git diff --check "${PUSH_BASE_EXPR}" "${PUSH_HEAD_EXPR}"`,
    () => {
      diffCount += 1;
      return `git diff --check "${PR_BASE_EXPR}" "${PR_HEAD_EXPR}"`;
    },
  );
  normalized = normalized.replaceAll(`--base "${PUSH_BASE_EXPR}"`, () => {
    baseCount += 1;
    return `--base "${PR_BASE_EXPR}"`;
  });
  normalized = normalized.replaceAll(`--head "${PUSH_HEAD_EXPR}"`, () => {
    headCount += 1;
    return `--head "${PR_HEAD_EXPR}"`;
  });
  assert.equal(diffCount, 1, 'main-push-ci 必须恰好有一处 push base/head 的 git diff --check');
  assert.equal(baseCount, 3, 'main-push-ci 必须恰好有三处 push base 的治理命令');
  assert.equal(headCount, 3, 'main-push-ci 必须恰好有三处 push head 的治理命令');
  return normalized;
}

function extractRunStep(source, stepName) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `缺少步骤 ${stepName}`);
  const stepIndent = /^(\s*)/.exec(lines[start])[1].length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() !== '' && /^(\s*)/.exec(line)[1].length <= stepIndent) break;
    end += 1;
  }
  const stepLines = lines.slice(start + 1, end);
  const runIndex = stepLines.findIndex((line) => /^\s*run:\s*\|\s*$/.test(line));
  assert.notEqual(runIndex, -1, `步骤 ${stepName} 缺少 run: | 块`);
  const runIndent = /^(\s*)/.exec(stepLines[runIndex])[1].length;
  const body = [];
  for (let index = runIndex + 1; index < stepLines.length; index += 1) {
    const line = stepLines[index];
    if (line.trim() !== '' && /^(\s*)/.exec(line)[1].length <= runIndent) break;
    body.push(line);
  }
  const nonEmpty = body.filter((line) => line.trim() !== '');
  assert.ok(nonEmpty.length > 0, `步骤 ${stepName} 的 run 脚本为空`);
  const minIndent = Math.min(...nonEmpty.map((line) => /^(\s*)/.exec(line)[1].length));
  return body.map((line) => (line.trim() === '' ? '' : line.slice(minIndent))).join('\n');
}

function assertMirroredWorkflows(prSource, pushSource) {
  assert.equal(topLevelSection(pushSource, 'permissions'), topLevelSection(prSource, 'permissions'));
  assert.equal(topLevelSection(pushSource, 'env'), topLevelSection(prSource, 'env'));
  assert.equal(
    normalizePushJobs(topLevelSection(pushSource, 'jobs')),
    topLevelSection(prSource, 'jobs'),
    'main-push-ci 的 jobs/步骤必须与 pr-ci 完全一致，唯一允许差异是事件 base/head 表达式',
  );
}

function evaluateWorkflowExpression(expression, github) {
  const match = /^\$\{\{ (.*) \}\}$/.exec(expression);
  assert.ok(match, `工作流表达式格式非法: ${expression}`);
  const format = (template, ...args) => template.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]));
  return new Function('github', 'format', `return (${match[1]});`)(github, format);
}

test('触发范围隔离：pr-ci 仅 pull_request，main-push-ci 仅 push main，并发组互斥', () => {
  const pr = readWorkflow(PR_WORKFLOW);
  const push = readWorkflow(PUSH_WORKFLOW);
  assert.equal(
    topLevelSection(pr, 'on'),
    'on:\n  pull_request:\n    branches: [main, devsession-stage2, split/a-base, split/b-devsession]',
  );
  assert.equal(topLevelSection(push, 'on'), 'on:\n  push:\n    branches: [main]');
  const prConcurrency = topLevelSection(pr, 'concurrency');
  const pushConcurrency = topLevelSection(push, 'concurrency');
  assert.equal(
    prConcurrency,
    'concurrency:\n  group: pr-ci-${{ github.event.pull_request.number }}\n  cancel-in-progress: true',
  );
  assert.equal(
    pushConcurrency,
    'concurrency:\n  group: main-push-ci-${{ github.sha }}\n  cancel-in-progress: true',
  );
  const prGroup = /^  group: (.+)$/m.exec(prConcurrency)[1];
  const pushGroup = /^  group: (.+)$/m.exec(pushConcurrency)[1];
  assert.notEqual(prGroup, pushGroup);
  assert.ok(!pushGroup.includes('pull_request'));
  assert.ok(pushGroup.includes('github.sha'));
});

test('main-push-ci 与 pr-ci 逐 job/步骤一致：cache key、timeout、env、actions 版本、run 命令不得漂移', () => {
  const pr = readWorkflow(PR_WORKFLOW);
  const push = readWorkflow(PUSH_WORKFLOW);
  assertMirroredWorkflows(pr, push);
  assert.equal(push.split('github.event.pull_request').length - 1, 0, 'main-push-ci 不得残留 pull_request 表达式');
  assert.equal(push.split(PUSH_BASE_EXPR).length - 1, 4, 'push base 表达式应覆盖 1 处 whitespace + 3 处治理命令');
  assert.equal(pr.split('github.event.before').length - 1, 0, 'pr-ci 不得混入 push 事件表达式');
});

test('Run full test suite 形态：if 条件捕获 npm test 失败码，保留日志、缺失报错、分类器调用与原码退出', () => {
  const pr = readWorkflow(PR_WORKFLOW);
  const push = readWorkflow(PUSH_WORKFLOW);
  for (const [label, source] of [['pr-ci', pr], ['main-push-ci', push]]) {
    const script = extractRunStep(source, 'Run full test suite');
    assert.ok(script.includes('set -uo pipefail'), `${label}: 必须保留 set -uo pipefail`);
    assert.ok(
      script.includes('if npm test > "$log" 2>&1; then status=0; else status=$?; fi'),
      `${label}: npm test 必须在 if 条件内执行，避免 bash -e 提前退出`,
    );
    assert.equal(
      /(^|\n)\s*npm test > "\$log" 2>&1\s*\n\s*status=\$\?/.test(script),
      false,
      `${label}: 不得保留裸 npm test 后接 status=$? 的旧形态`,
    );
    assert.ok(script.includes('cat "$log"'), `${label}: 必须打印 npm test 日志`);
    assert.ok(
      script.includes('if [ ! -s scripts/ci/classify-failures.mjs ]; then'),
      `${label}: 必须保留 classifier 缺失检查`,
    );
    assert.ok(
      script.includes('echo "::error::failure classifier script missing; refusing to skip triage" >&2'),
      `${label}: 必须保留 classifier 缺失报错`,
    );
    assert.ok(
      script.includes('node scripts/ci/classify-failures.mjs --log "$log" --rerun || echo "::warning::failure triage reported actionable failures" >&2'),
      `${label}: 必须保留 classify-failures 调用与告警形态`,
    );
    assert.ok(script.includes('exit "$status"'), `${label}: 必须按 npm test 原失败码退出`);
  }
});

test('push 事件表达式求值：正常取 before/sha，全零 before 回退 github.sha^ 且 base/head 非空', () => {
  const sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const before = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const normalPush = { event_name: 'push', sha, event: { before } };
  assert.equal(evaluateWorkflowExpression(PUSH_BASE_EXPR, normalPush), before);
  assert.equal(evaluateWorkflowExpression(PUSH_HEAD_EXPR, normalPush), sha);

  const firstPush = { event_name: 'push', sha, event: { before: ALL_ZERO_SHA } };
  const firstBase = evaluateWorkflowExpression(PUSH_BASE_EXPR, firstPush);
  const firstHead = evaluateWorkflowExpression(PUSH_HEAD_EXPR, firstPush);
  assert.equal(firstBase, `${sha}^`);
  assert.equal(firstHead, sha);
  assert.ok(firstBase.length > 0);
  assert.ok(firstHead.length > 0);
});

test('漂移即红：修改 cache key、timeout、env、action 版本、run 命令或事件表达式都会失败', () => {
  const pr = readWorkflow(PR_WORKFLOW);
  const push = readWorkflow(PUSH_WORKFLOW);
  assertMirroredWorkflows(pr, push);
  const mutations = [
    ['cache key', push.replace('rune-release-target-${{ hashFiles(', 'rune-release-target-drift-${{ hashFiles(')],
    ['timeout', push.replace('timeout-minutes: 90', 'timeout-minutes: 91')],
    ['env', push.replace('DSH_REAL_SERIAL_PORT: __SKYLIGHT_CI_NO_DEVICE__', 'DSH_REAL_SERIAL_PORT: COM9')],
    ['action version', push.replace('actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020', 'actions/setup-node@0000000000000000000000000000000000000000')],
    ['run command', push.replace('npm run test:debug-five', 'npm test')],
    ['permissions', push.replace('permissions:\n  contents: read', 'permissions:\n  contents: write')],
    ['push base fallback', push.replace(PUSH_BASE_EXPR, () => '${{ github.event.before }}')],
    ['push head expression', push.replace(`--head "${PUSH_HEAD_EXPR}"`, () => '--head "${{ github.event.before }}"')],
  ];
  for (const [label, mutated] of mutations) {
    assert.notEqual(mutated, push, `变异 ${label} 未命中工作流文本`);
    assert.throws(
      () => assertMirroredWorkflows(pr, mutated),
      `变异 ${label} 必须触发工作流漂移失败`,
    );
  }
});

test('守卫核对：未改动的 workflowWiringViolations 不接受 workflow_call 包装形态，因此采用并行 job 退化方案', () => {
  const wrapper = [
    'name: PR CI',
    'on:',
    '  pull_request:',
    'jobs:',
    '  shared:',
    '    uses: ./.github/workflows/pr-ci-jobs.yml',
    '',
  ].join('\n');
  const violations = workflowWiringViolations(wrapper);
  assert.ok(
    violations.some((item) => item.rule === 'governance-ci-wiring'
      && item.detail.includes('缺少必跑 job repository-governance')),
    '未改动守卫应拒绝缺少 repository-governance 直接 job 的 workflow_call 包装形态',
  );
});
