import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GOVERNANCE_RULES,
  MAX_EXCEPTION_BYTES,
  WORKFLOW_BASE_EXPR,
  WORKFLOW_HEAD_EXPR,
  classifyChange,
  checkGovernance,
  workflowWiringViolations,
} from '../scripts/ci/repository-governance.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts/ci/check-governance.mjs');
const sha256 = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

const agentDoc = [
  ['#', 'AGENTS.md'].join(' '),
  'You are an AI coding agent; follow these rules.',
  'Always read the repository rules before editing.',
].join('\n') + '\n';
const skillDoc = [
  '---',
  'name: demo-skill',
  'description: demo skill',
  'allowed-tools: read',
  '---',
  '# Demo Skill',
  '## Instructions',
  'Do the thing.',
].join('\n') + '\n';
const ruleDoc = [
  '---',
  'globs: "**/*"',
  'alwaysApply: true',
  '---',
  '# Rules',
  '- MUST read',
  '- NEVER skip',
].join('\n') + '\n';
const reportDoc = [
  '# 评审报告',
  '',
  '未验边界：真实设备未接。',
  '改动清单：示例。',
  '验证结果：通过。',
].join('\n') + '\n';
const productDoc = [
  '# MCP 工具面：API 参考',
  '',
  '| 工具 | 说明 |',
  '| --- | --- |',
  '| serial_status | 查询状态 |',
  '',
  '```js',
  'await callTool("serial_status", { project });',
  '```',
].join('\n') + '\n';
const workflow = [
  'name: PR CI',
  'on:',
  '  push:',
  '    branches: [main]',
  '  pull_request:',
  '    branches: [main]',
  'permissions:',
  '  contents: read',
  'jobs:',
  '  node-product-regression:',
  '    runs-on: windows-latest',
  '    steps:',
  '      - name: Check whitespace diff',
  '        shell: bash',
  '        run: |',
  '          set -euo pipefail',
  `          git diff --check "${WORKFLOW_BASE_EXPR}" "${WORKFLOW_HEAD_EXPR}" -- . ':(exclude)deliverables'`,
  '  repository-governance:',
  '    runs-on: windows-latest',
  '    permissions:',
  '      contents: read',
  '    steps:',
  '      - name: Check repository governance',
  '        shell: bash',
  '        run: |',
  '          set -euo pipefail',
  '          test -s scripts/ci/check-governance.mjs',
  '          node scripts/ci/check-governance.mjs \\',
  `            --base "${WORKFLOW_BASE_EXPR}" \\`,
  `            --head "${WORKFLOW_HEAD_EXPR}"`,
  '      - name: Check test integrity',
  '        shell: bash',
  '        run: |',
  '          set -euo pipefail',
  '          test -s scripts/ci/check-test-integrity.mjs',
  '          node scripts/ci/check-test-integrity.mjs \\',
  `            --base "${WORKFLOW_BASE_EXPR}" \\`,
  `            --head "${WORKFLOW_HEAD_EXPR}"`,
  '      - name: Scan secrets',
  '        shell: bash',
  '        run: |',
  '          set -euo pipefail',
  '          test -s scripts/security/scan-secrets.mjs',
  '          node scripts/security/scan-secrets.mjs \\',
  `            --base "${WORKFLOW_BASE_EXPR}" \\`,
  `            --head "${WORKFLOW_HEAD_EXPR}"`,
  '      - name: Run governance tests',
  '        shell: bash',
  '        run: |',
  '          set -euo pipefail',
  '          node --test --test-isolation=none \\',
  '            test/repository-governance.test.mjs \\',
  '            test/test-integrity.test.mjs \\',
  '            test/secret-scan.test.mjs \\',
  '            test/failure-classification.test.mjs \\',
  '            test/requirements-traceability.test.mjs',
].join('\n') + '\n';

function runGit(repo, args) {
  const run = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

function makeRepo(t) {
  const repo = mkdtempSync(path.join(tmpdir(), 'repo-governance-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  runGit(repo, ['init', '-q']);
  runGit(repo, ['config', 'user.email', 'ci@example.invalid']);
  runGit(repo, ['config', 'user.name', 'CI']);
  return repo;
}

function commit(repo, files, message) {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(repo, relative);
    if (content === null) rmSync(full, { force: true });
    else {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
  }
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-q', '-m', message]);
  return runGit(repo, ['rev-parse', 'HEAD']);
}

function check(repo, base, head) {
  return checkGovernance({ repoRoot: repo, base, head });
}

function hasRule(result, rule, file) {
  return result.violations.some((item) => item.rule === rule && (file === undefined || item.path === file));
}

test('正常可执行代码/测试/CI/许可证/授权产品文档变更通过', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, {
    'docs/MCP-TOOLS.md': productDoc,
    '.github/workflows/pr-ci.yml': workflow,
  }, 'base');
  const head = commit(repo, {
    'src/feature.mjs': 'export const feature = () => 42;\n',
    'test/feature.test.mjs': "import { test } from 'node:test';\ntest('feature', () => {});\n",
    'LICENSE': 'MIT License\n',
    'docs/MCP-TOOLS.md': `${productDoc}\n## serial_status\n\nReturns host status.\n`,
    '.github/workflows/pr-ci.yml': `${workflow}# unchanged governance wiring\n`,
  }, 'allowed changes');
  const result = check(repo, base, head);
  assert.deepEqual(result.violations, []);
  assert.equal(result.semanticReview, 'existing-dot-review');
});

test('默认拦截智能体指令、技能、规则、规范散文、交付报告与调试/日志产物', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'src/base.mjs': 'export const base = 1;\n' }, 'base');
  const head = commit(repo, {
    'AGENTS.md': agentDoc,
    'CLAUDE.md': agentDoc,
    '.cursorrules': 'Always do the thing.\n',
    '.cursor/rules/always.mdc': ruleDoc,
    '.github/copilot-instructions.md': agentDoc,
    'skills/demo/SKILL.md': skillDoc,
    'rules/team.md': ruleDoc,
    'specs/new-contract.md': '# 新规范\n\n这是规范散文。\n',
    'deliverables/评审报告.md': reportDoc,
    'logs/debug.log': 'one line\n',
    'tmp/out.txt': 'temp output\n',
    'deliverables/evidence/run.txt': 'evidence output\n',
    'docs/plain-notes.md': 'Just some plain explanation prose without product API details.\n',
  }, 'blocked');
  const result = check(repo, base, head);
  assert.ok(hasRule(result, 'agent-instructions', 'AGENTS.md'));
  assert.ok(hasRule(result, 'agent-instructions', 'CLAUDE.md'));
  assert.ok(hasRule(result, 'agent-instructions', '.cursorrules'));
  assert.ok(hasRule(result, 'agent-instructions', '.github/copilot-instructions.md'));
  assert.ok(hasRule(result, 'skills', 'skills/demo/SKILL.md'));
  assert.ok(hasRule(result, 'rule-files', 'rules/team.md'));
  assert.ok(hasRule(result, 'spec-prose', 'specs/new-contract.md'));
  assert.ok(hasRule(result, 'delivery-report', 'deliverables/评审报告.md'));
  assert.ok(hasRule(result, 'debug-log-artifacts', 'logs/debug.log'));
  assert.ok(hasRule(result, 'debug-log-artifacts', 'tmp/out.txt'));
  assert.ok(hasRule(result, 'debug-log-artifacts', 'deliverables/evidence/run.txt'));
  assert.ok(hasRule(result, 'spec-prose', 'docs/plain-notes.md'));
});

test('改名绕过会红：AGENTS.md/技能/规范改名到普通路径仍按内容与旧路径拦截', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, {
    'AGENTS.md': agentDoc,
    'skills/demo/SKILL.md': skillDoc,
    'specs/old.md': '# 旧规范\n\n规范内容。\n',
  }, 'base');
  const head = commit(repo, {
    'AGENTS.md': null,
    'docs/notes.md': agentDoc,
    'skills/demo/SKILL.md': null,
    'docs/skill-guide.md': skillDoc,
    'specs/old.md': null,
    'docs/old-spec.md': '# 旧规范\n\n规范内容。\n',
  }, 'rename bypass');
  const result = check(repo, base, head);
  assert.ok(hasRule(result, 'agent-instructions', 'docs/notes.md'));
  assert.ok(hasRule(result, 'skills', 'docs/skill-guide.md'));
  assert.ok(hasRule(result, 'spec-prose', 'docs/old-spec.md'));
});

test('已有产品文档追加交付报告内容会红', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'docs/MCP-TOOLS.md': productDoc }, 'base');
  const head = commit(repo, {
    'docs/MCP-TOOLS.md': `${productDoc}\n${reportDoc}`,
  }, 'append report');
  const result = check(repo, base, head);
  assert.ok(hasRule(result, 'delivery-report', 'docs/MCP-TOOLS.md'));
});

test('合法例外：基线预登记清单未变、内容哈希/外部登记/盲评结论齐全时可放行', (t) => {
  const repo = makeRepo(t);
  const note = '# 需求说明\n\n简短常驻说明。\n';
  const manifest = {
    schema: 1,
    exceptions: [{
      path: 'specs/required-note.md',
      contentSha256: sha256(note),
      externalRegistrationId: 'REG-2026-001',
      blindReview: { reviewId: 'BR-2026-001', conclusion: 'approved' },
      reason: '不可自动化的最小常驻说明',
    }],
  };
  const base = commit(repo, { 'scripts/ci/governance-exceptions.json': `${JSON.stringify(manifest, null, 2)}\n` }, 'base');
  const head = commit(repo, { 'specs/required-note.md': note }, 'add pre-registered note');
  const result = check(repo, base, head);
  assert.deepEqual(result.violations, []);
});

test('PR 自证放行被拒：同一 PR 新增或修改例外清单不得绕过', (t) => {
  const note = '# 需求说明\n\n简短常驻说明。\n';
  const validEntry = {
    path: 'specs/required-note.md',
    contentSha256: sha256(note),
    externalRegistrationId: 'REG-2026-001',
    blindReview: { reviewId: 'BR-2026-001', conclusion: 'approved' },
    reason: '不可自动化的最小常驻说明',
  };

  const addedRepo = makeRepo(t);
  const base1 = commit(addedRepo, { 'src/base.mjs': 'export const base = 1;\n' }, 'base');
  const head1 = commit(addedRepo, {
    'scripts/ci/governance-exceptions.json': `${JSON.stringify({ schema: 1, exceptions: [validEntry] }, null, 2)}\n`,
    'specs/required-note.md': note,
  }, 'self certify');
  const added = check(addedRepo, base1, head1);
  assert.ok(hasRule(added, 'exception-manifest-tamper', 'scripts/ci/governance-exceptions.json'));
  assert.ok(hasRule(added, 'spec-prose', 'specs/required-note.md'));

  const modifiedRepo = makeRepo(t);
  const base2 = commit(modifiedRepo, {
    'scripts/ci/governance-exceptions.json': `${JSON.stringify({ schema: 1, exceptions: [] }, null, 2)}\n`,
  }, 'base');
  const head2 = commit(modifiedRepo, {
    'scripts/ci/governance-exceptions.json': `${JSON.stringify({ schema: 1, exceptions: [validEntry] }, null, 2)}\n`,
    'specs/required-note.md': note,
  }, 'modify manifest');
  const modified = check(modifiedRepo, base2, head2);
  assert.ok(hasRule(modified, 'exception-manifest-tamper', 'scripts/ci/governance-exceptions.json'));
  assert.ok(hasRule(modified, 'spec-prose', 'specs/required-note.md'));
});

test('缺证与篡改被拒：缺外部登记/盲评、哈希不符、超极简上限、非适用类别都不能放行', (t) => {
  const note = '# 需求说明\n\n简短常驻说明。\n';

  const missingEvidence = (entry) => {
    const repo = makeRepo(t);
    const manifest = { schema: 1, exceptions: [entry] };
    const base = commit(repo, { 'scripts/ci/governance-exceptions.json': `${JSON.stringify(manifest)}\n` }, 'base');
    const head = commit(repo, { 'specs/required-note.md': note }, 'add note');
    return check(repo, base, head);
  };

  const missingRegistration = missingEvidence({
    path: 'specs/required-note.md', contentSha256: sha256(note),
    blindReview: { reviewId: 'BR-1', conclusion: 'approved' }, reason: 'minimal note',
  });
  assert.ok(hasRule(missingRegistration, 'exception-missing-evidence', 'specs/required-note.md'));
  assert.ok(hasRule(missingRegistration, 'spec-prose', 'specs/required-note.md'));

  const missingBlind = missingEvidence({
    path: 'specs/required-note.md', contentSha256: sha256(note),
    externalRegistrationId: 'REG-2026-001', reason: 'minimal note',
  });
  assert.ok(hasRule(missingBlind, 'exception-missing-evidence', 'specs/required-note.md'));
  assert.ok(hasRule(missingBlind, 'spec-prose', 'specs/required-note.md'));

  const mismatch = missingEvidence({
    path: 'specs/required-note.md', contentSha256: sha256('different content'),
    externalRegistrationId: 'REG-2026-001',
    blindReview: { reviewId: 'BR-1', conclusion: 'approved' }, reason: 'minimal note',
  });
  assert.ok(hasRule(mismatch, 'exception-hash-mismatch', 'specs/required-note.md'));
  assert.ok(hasRule(mismatch, 'spec-prose', 'specs/required-note.md'));

  const huge = `${'x'.repeat(MAX_EXCEPTION_BYTES + 100)}\n`;
  const repo = makeRepo(t);
  const manifest = {
    schema: 1,
    exceptions: [{
      path: 'specs/required-note.md', contentSha256: sha256(huge),
      externalRegistrationId: 'REG-2026-001',
      blindReview: { reviewId: 'BR-1', conclusion: 'approved' }, reason: 'minimal note',
    }],
  };
  const base = commit(repo, { 'scripts/ci/governance-exceptions.json': `${JSON.stringify(manifest)}\n` }, 'base');
  const head = commit(repo, { 'specs/required-note.md': huge }, 'huge note');
  const tooBig = check(repo, base, head);
  assert.ok(hasRule(tooBig, 'exception-not-minimal', 'specs/required-note.md'));
  assert.ok(hasRule(tooBig, 'spec-prose', 'specs/required-note.md'));

  const logRepo = makeRepo(t);
  const logContent = 'debug line\n';
  const logManifest = {
    schema: 1,
    exceptions: [{
      path: 'logs/debug.log', contentSha256: sha256(logContent),
      externalRegistrationId: 'REG-2026-001',
      blindReview: { reviewId: 'BR-1', conclusion: 'approved' }, reason: 'minimal log',
    }],
  };
  const logBase = commit(logRepo, { 'scripts/ci/governance-exceptions.json': `${JSON.stringify(logManifest)}\n` }, 'base');
  const logHead = commit(logRepo, { 'logs/debug.log': logContent }, 'log');
  const ineligible = check(logRepo, logBase, logHead);
  assert.ok(hasRule(ineligible, 'debug-log-artifacts', 'logs/debug.log'));
});

test('删除历史违规文件直接允许；改名绕过仍红；受保护治理守卫移动会红', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, {
    'AGENTS.md': agentDoc,
    'skills/demo/SKILL.md': skillDoc,
    'rules/team.md': ruleDoc,
    'specs/legacy.md': '# 旧规范\n\n规范内容。\n',
    'logs/old.log': 'old line\n',
  }, 'base');
  const deleted = commit(repo, {
    'AGENTS.md': null,
    'skills/demo/SKILL.md': null,
    'rules/team.md': null,
    'specs/legacy.md': null,
    'logs/old.log': null,
  }, 'delete legacy');
  assert.deepEqual(check(repo, base, deleted).violations, []);

  const moveRepo = makeRepo(t);
  const moveBase = commit(moveRepo, {
    'scripts/ci/check-governance.mjs': '// guard\n',
  }, 'base');
  const moved = commit(moveRepo, {
    'scripts/ci/check-governance.mjs': null,
    'scripts/ci/check-governance-copy.mjs': '// guard\n',
  }, 'move guard');
  assert.ok(hasRule(check(moveRepo, moveBase, moved), 'moved-guard-file', 'scripts/ci/check-governance.mjs'));
});

test('合法极简智能体指令/技能例外：基线预登记且证据齐全可放行；自证与缺证仍拒', (t) => {
  const instruction = '# AGENTS.md\n\n回答保持简短。\n';
  const manifest = {
    schema: 1,
    exceptions: [
      {
        path: 'AGENTS.md',
        contentSha256: sha256(instruction),
        externalRegistrationId: 'REG-2026-101',
        blindReview: { reviewId: 'BR-2026-101', conclusion: 'approved' },
        reason: '不可自动化的最小长期指令',
      },
      {
        path: 'skills/demo/SKILL.md',
        contentSha256: sha256(skillDoc),
        externalRegistrationId: 'REG-2026-102',
        blindReview: { reviewId: 'BR-2026-102', conclusion: 'approved' },
        reason: '不可自动化的最小技能定义',
      },
    ],
  };
  const repo = makeRepo(t);
  const base = commit(repo, { 'scripts/ci/governance-exceptions.json': `${JSON.stringify(manifest)}\n` }, 'base');
  const head = commit(repo, {
    'AGENTS.md': instruction,
    'skills/demo/SKILL.md': skillDoc,
  }, 'approved minimal guidance');
  assert.deepEqual(check(repo, base, head).violations, []);

  const selfRepo = makeRepo(t);
  const selfBase = commit(selfRepo, { 'src/base.mjs': 'export const base = 1;\n' }, 'base');
  const selfHead = commit(selfRepo, {
    'scripts/ci/governance-exceptions.json': `${JSON.stringify(manifest)}\n`,
    'AGENTS.md': instruction,
  }, 'self approve');
  assert.ok(hasRule(check(selfRepo, selfBase, selfHead), 'exception-manifest-tamper', 'scripts/ci/governance-exceptions.json'));
  assert.ok(hasRule(check(selfRepo, selfBase, selfHead), 'agent-instructions', 'AGENTS.md'));

  const missingRepo = makeRepo(t);
  const missingManifest = {
    schema: 1,
    exceptions: [{
      path: 'AGENTS.md', contentSha256: sha256(instruction),
      reason: '缺少外部预登记与盲评证据',
    }],
  };
  const missingBase = commit(missingRepo, { 'scripts/ci/governance-exceptions.json': `${JSON.stringify(missingManifest)}\n` }, 'base');
  const missingHead = commit(missingRepo, { 'AGENTS.md': instruction }, 'agent');
  assert.ok(hasRule(check(missingRepo, missingBase, missingHead), 'exception-missing-evidence', 'AGENTS.md'));
  assert.ok(hasRule(check(missingRepo, missingBase, missingHead), 'agent-instructions', 'AGENTS.md'));

  const tamperedRepo = makeRepo(t);
  const tamperedBase = commit(tamperedRepo, { 'scripts/ci/governance-exceptions.json': `${JSON.stringify({
    schema: 1,
    exceptions: [{ ...manifest.exceptions[0], contentSha256: sha256('different') }],
  })}\n` }, 'base');
  const tamperedHead = commit(tamperedRepo, { 'AGENTS.md': instruction }, 'agent');
  assert.ok(hasRule(check(tamperedRepo, tamperedBase, tamperedHead), 'exception-hash-mismatch', 'AGENTS.md'));
  assert.ok(hasRule(check(tamperedRepo, tamperedBase, tamperedHead), 'agent-instructions', 'AGENTS.md'));
});

test('受保护治理守卫自身修改需基线预批准例外，否则红', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, {
    'scripts/ci/check-test-integrity.mjs': '// guard v1\n',
  }, 'base');
  const modified = commit(repo, {
    'scripts/ci/check-test-integrity.mjs': '// guard v2\n',
  }, 'modify guard');
  assert.ok(hasRule(check(repo, base, modified), 'protected-guard-change', 'scripts/ci/check-test-integrity.mjs'));
});

test('CI 接线按执行图校验：禁用 job、if/continue-on-error、echo/注释、改名、权限写与测试缺失都会红', (t) => {
  const variants = [
    ['disabled job if:false', workflow.replace('  repository-governance:\n', '  repository-governance:\n    if: false\n')],
    ['job continue-on-error', workflow.replace('  repository-governance:\n', '  repository-governance:\n    continue-on-error: true\n')],
    ['step if:false', workflow.replace('      - name: Check repository governance\n', '      - name: Check repository governance\n        if: false\n')],
    ['early exit 0', workflow.replace('          node scripts/ci/check-governance.mjs \\', '          exit 0\n          node scripts/ci/check-governance.mjs \\')],
    ['set +e', workflow.replace('          set -euo pipefail\n          test -s scripts/ci/check-governance.mjs', '          set +e\n          test -s scripts/ci/check-governance.mjs')],
    ['invalid base expression', workflow.replace(`--base "${WORKFLOW_BASE_EXPR}"`, '--base main')],
    ['push trigger with PR-only base expression', workflow.replaceAll(WORKFLOW_BASE_EXPR, () => '${{ github.event.pull_request.base.sha }}')],
    ['push base ignores github.event.before', workflow.replaceAll(WORKFLOW_BASE_EXPR, () => "${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || github.sha }}")],
    ['push base misses zero-before fallback', workflow.replaceAll(WORKFLOW_BASE_EXPR, () => "${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || github.event.before }}")],
    ['push base drops PR expression', workflow.replaceAll(WORKFLOW_BASE_EXPR, () => "${{ github.event.before != '0000000000000000000000000000000000000000' && github.event.before || format('{0}^', github.sha) }}")],
    ['push head misses github.sha', workflow.replaceAll(WORKFLOW_HEAD_EXPR, () => "${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.event.before }}")],
    ['whitespace diff binds PR-only refs', workflow.replace(`git diff --check "${WORKFLOW_BASE_EXPR}" "${WORKFLOW_HEAD_EXPR}"`, () => 'git diff --check "${{ github.event.pull_request.base.sha }}" "${{ github.event.pull_request.head.sha }}"')],
    ['missing whitespace diff step', workflow.replace(`      - name: Check whitespace diff\n        shell: bash\n        run: |\n          set -euo pipefail\n          git diff --check "${WORKFLOW_BASE_EXPR}" "${WORKFLOW_HEAD_EXPR}" -- . ':(exclude)deliverables'\n`, '')],
    ['echo masquerade', workflow.replace('node scripts/ci/check-governance.mjs', 'echo node scripts/ci/check-governance.mjs')],
    ['comment masquerade', workflow.replace('node scripts/ci/check-governance.mjs', '# node scripts/ci/check-governance.mjs')],
    ['masked exit', workflow.replace('node scripts/ci/check-governance.mjs', 'node scripts/ci/check-governance.mjs || true')],
    ['renamed script', workflow.replaceAll('scripts/ci/check-governance.mjs', 'scripts/ci/check-governance-renamed.mjs')],
    ['renamed job', workflow.replace('  repository-governance:', '  governance-disabled:')],
    ['write permission', workflow.replace('    permissions:\n      contents: read', '    permissions:\n      contents: write')],
    ['missing test in test step', workflow.replace('            test/secret-scan.test.mjs', '            test/other.test.mjs')],
    ['duplicate test in test step', workflow.replace('            test/secret-scan.test.mjs', '            test/secret-scan.test.mjs test/secret-scan.test.mjs')],
  ];
  for (const [label, headWorkflow] of variants) {
    const repo = makeRepo(t);
    const base = commit(repo, { '.github/workflows/pr-ci.yml': workflow }, 'base');
    const head = commit(repo, { '.github/workflows/pr-ci.yml': headWorkflow }, label);
    const result = check(repo, base, head);
    assert.ok(
      hasRule(result, 'governance-ci-wiring', '.github/workflows/pr-ci.yml'),
      `${label} 必须触发 governance-ci-wiring`,
    );
  }
});

function evaluateWorkflowExpression(expression, github) {
  const match = /^\$\{\{ (.*) \}\}$/.exec(expression);
  assert.ok(match, `工作流表达式格式非法: ${expression}`);
  const format = (template, ...args) => template.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]));
  return new Function('github', 'format', `return (${match[1]});`)(github, format);
}

test('CI 接线支持 main push 基线：PR 行为不变，push 使用 before/sha 且全零回退非空', (t) => {
  const prContext = {
    event_name: 'pull_request',
    sha: 'merge-sha',
    event: { pull_request: { base: { sha: 'pr-base' }, head: { sha: 'pr-head' } } },
  };
  assert.equal(evaluateWorkflowExpression(WORKFLOW_BASE_EXPR, prContext), 'pr-base');
  assert.equal(evaluateWorkflowExpression(WORKFLOW_HEAD_EXPR, prContext), 'pr-head');

  const pushContext = { event_name: 'push', sha: 'push-head', event: { before: 'push-before' } };
  assert.equal(evaluateWorkflowExpression(WORKFLOW_BASE_EXPR, pushContext), 'push-before');
  assert.equal(evaluateWorkflowExpression(WORKFLOW_HEAD_EXPR, pushContext), 'push-head');

  const firstPushContext = { event_name: 'push', sha: 'push-head', event: { before: '0'.repeat(40) } };
  const firstBase = evaluateWorkflowExpression(WORKFLOW_BASE_EXPR, firstPushContext);
  assert.equal(firstBase, 'push-head^');
  assert.ok(firstBase.length > 0);
  assert.equal(evaluateWorkflowExpression(WORKFLOW_HEAD_EXPR, firstPushContext), 'push-head');

  const actualWorkflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'pr-ci.yml'), 'utf8');
  assert.equal(actualWorkflow.split(`git diff --check "${WORKFLOW_BASE_EXPR}" "${WORKFLOW_HEAD_EXPR}"`).length - 1, 1);
  assert.equal(actualWorkflow.split(`--base "${WORKFLOW_BASE_EXPR}"`).length - 1, 3);
  assert.equal(actualWorkflow.split(`--head "${WORKFLOW_HEAD_EXPR}"`).length - 1, 3);
  assert.deepEqual(workflowWiringViolations(actualWorkflow), []);

  const repo = makeRepo(t);
  const legacy = workflow
    .replaceAll(WORKFLOW_BASE_EXPR, () => '${{ github.event.pull_request.base.sha }}')
    .replaceAll(WORKFLOW_HEAD_EXPR, () => '${{ github.event.pull_request.head.sha }}');
  const base = commit(repo, { '.github/workflows/pr-ci.yml': legacy }, 'PR-only baseline workflow');
  const head = commit(repo, { '.github/workflows/pr-ci.yml': workflow }, 'push-aware workflow');
  assert.deepEqual(check(repo, base, head).violations, []);
});

test('分支并发前进：治理只比较 merge-base→head，不把目标分支新增文本误判为 PR 变更', (t) => {
  const repo = makeRepo(t);
  const root = commit(repo, {
    'src/base.mjs': 'export const base = 1;\n',
    '.github/workflows/pr-ci.yml': workflow,
  }, 'root');
  runGit(repo, ['checkout', '-q', '-b', 'feature']);
  const featureHead = commit(repo, { 'src/feature.mjs': 'export const feature = 1;\n' }, 'feature');
  runGit(repo, ['checkout', '-q', '-']);
  const advancedBase = commit(repo, {
    'AGENTS.md': agentDoc,
    'specs/base-only.md': '# 规范\n\n目标分支新增说明。\n',
  }, 'base advance');
  assert.deepEqual(check(repo, advancedBase, featureHead).violations, []);

  runGit(repo, ['checkout', '-q', 'feature']);
  const badHead = commit(repo, { 'AGENTS.md': agentDoc }, 'feature adds agent doc');
  assert.ok(hasRule(check(repo, advancedBase, badHead), 'agent-instructions', 'AGENTS.md'));
});

test('删除守卫文件与弱化 CI 接线都会红', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, {
    'scripts/ci/check-governance.mjs': '// guard\n',
    '.github/workflows/pr-ci.yml': workflow,
  }, 'base');
  const deleted = commit(repo, { 'scripts/ci/check-governance.mjs': null }, 'delete guard');
  assert.ok(hasRule(check(repo, base, deleted), 'deleted-guard-file', 'scripts/ci/check-governance.mjs'));

  const weakenedRepo = makeRepo(t);
  const base2 = commit(weakenedRepo, { '.github/workflows/pr-ci.yml': workflow }, 'base');
  const head2 = commit(weakenedRepo, {
    '.github/workflows/pr-ci.yml': 'name: PR CI\njobs:\n  node-product-regression:\n    runs-on: windows-latest\n',
  }, 'weaken workflow');
  assert.ok(hasRule(check(weakenedRepo, base2, head2), 'governance-ci-wiring', '.github/workflows/pr-ci.yml'));
});

test('变异红证：移除规则后对应违规样本会被放行（证明测试会红）', () => {
  const agentChange = { status: 'A', oldPath: null, path: 'AGENTS.md', baseContent: null, headContent: agentDoc, addedLines: agentDoc.split('\n') };
  const full = classifyChange(agentChange);
  assert.ok(full.some((item) => item.rule === 'agent-instructions'));
  const withoutAgent = classifyChange(agentChange, {
    rules: GOVERNANCE_RULES.filter((rule) => rule.id !== 'agent-instructions'),
  });
  assert.equal(withoutAgent.some((item) => item.rule === 'agent-instructions'), false);
  const withoutAgentOrProse = classifyChange(agentChange, {
    rules: GOVERNANCE_RULES.filter((rule) => rule.id !== 'agent-instructions' && rule.id !== 'spec-prose'),
  });
  assert.deepEqual(withoutAgentOrProse, []);

  const reportChange = {
    status: 'M', oldPath: null, path: 'docs/MCP-TOOLS.md', baseContent: productDoc,
    headContent: `${productDoc}\n${reportDoc}`, addedLines: reportDoc.split('\n'),
  };
  const fullReport = classifyChange(reportChange);
  assert.ok(fullReport.some((item) => item.rule === 'delivery-report'));
  const withoutReport = classifyChange(reportChange, {
    rules: GOVERNANCE_RULES.filter((rule) => rule.id !== 'delivery-report'),
  });
  assert.equal(withoutReport.some((item) => item.rule === 'delivery-report'), false);
  const wiringChange = {
    status: 'M', oldPath: null, path: '.github/workflows/pr-ci.yml', baseContent: workflow,
    headContent: workflow.replace('node scripts/ci/check-governance.mjs', 'echo node scripts/ci/check-governance.mjs'),
    addedLines: ['echo node scripts/ci/check-governance.mjs'],
  };
  assert.ok(classifyChange(wiringChange).some((item) => item.rule === 'governance-ci-wiring'));
  const withoutWiring = classifyChange(wiringChange, {
    rules: GOVERNANCE_RULES.filter((rule) => rule.id !== 'governance-ci-wiring'),
  });
  assert.equal(withoutWiring.some((item) => item.rule === 'governance-ci-wiring'), false);
  for (const id of ['agent-instructions', 'skills', 'rule-files', 'delivery-report', 'spec-prose', 'debug-log-artifacts', 'governance-ci-wiring']) {
    assert.ok(GOVERNANCE_RULES.some((rule) => rule.id === id), `缺少治理规则 ${id}`);
  }
});

test('CLI：缺参数退出 2，违规退出 1，干净退出 0', (t) => {
  const repo = makeRepo(t);
  const base = commit(repo, { 'src/base.mjs': 'export const base = 1;\n' }, 'base');
  const clean = commit(repo, { 'src/feature.mjs': 'export const feature = 1;\n' }, 'clean');
  const cleanRun = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', base, '--head', clean], { encoding: 'utf8' });
  assert.equal(cleanRun.status, 0, cleanRun.stderr);

  const missing = spawnSync(process.execPath, [CLI, '--repo', repo], { encoding: 'utf8' });
  assert.equal(missing.status, 2);

  const bad = commit(repo, { 'AGENTS.md': agentDoc }, 'bad');
  const badRun = spawnSync(process.execPath, [CLI, '--repo', repo, '--base', clean, '--head', bad], { encoding: 'utf8' });
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /agent-instructions: AGENTS\.md/);
});
